import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  IntegrationQueue,
  integrationQueueOutputTail,
  isIntegrationQueueTerminal,
} from '../src/integration-queue.js'
import type {
  IntegrationQueueClock,
  IntegrationQueueProgressReporter,
  IntegrationQueueRequest,
  IntegrationQueueRunnerOutcome,
  IntegrationQueueStatus,
  IntegrationQueueStallEvidence,
} from '../src/integration-queue.js'
import {
  RUN_PROGRESS_ACTIVITY_LIMIT,
  appendRunProgressActivity,
  emptyRunProgress,
} from '../src/workspace-run/plan.js'
import { createIntegrationQueue } from '../src/workspace-run/integration-queue.js'
import { createRunStateHelpers } from '../src/workspace-run/run-state.js'
import type { WorkspaceRunExecution } from '../src/workspace-run/run-state.js'
import type {
  ActiveRunControl,
  SettledDispatch,
  StopState,
  WorkspaceRunTaskPlan,
  WorkspaceRunTaskResult,
} from '../src/workspace-run/contracts.js'
import type { SchedulingWakeClock } from '../src/scheduling-wake.js'
import type { TaskView } from '../src/task-operations.js'

/** A manual clock: timers fire only when the test advances time. */
class FakeClock implements SchedulingWakeClock, IntegrationQueueClock {
  private time: number
  private nextId = 1
  private readonly timers = new Map<number, { at: number; handler: () => void }>()

  /** @param base - starting wall-clock time; stall tests pass `Date.now()`. */
  constructor(base = 0) {
    this.time = base
  }

  now(): number {
    return this.time
  }

  setTimeout(handler: () => void, ms: number): unknown {
    const id = this.nextId++
    this.timers.set(id, { at: this.time + ms, handler })
    return id
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number)
  }

  async advance(ms: number): Promise<void> {
    this.time += ms
    let fired = true
    while (fired) {
      fired = false
      for (const [id, timer] of [...this.timers.entries()].sort((left, right) => left[1].at - right[1].at)) {
        if (timer.at > this.time) continue
        this.timers.delete(id)
        timer.handler()
        fired = true
      }
      await settle()
    }
  }
}

/** Let pending promise callbacks run without advancing fake time. */
async function settle(): Promise<void> {
  for (let index = 0; index < 5; index += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}

/** Wait for a persisted request status, since the pump's store writes are async. */
async function waitForStatus(
  queue: IntegrationQueue,
  id: string,
  status: IntegrationQueueStatus,
): Promise<IntegrationQueueRequest> {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    const request = await queue.get(id)
    if (request?.status === status) return request
    await new Promise<void>(resolve => setTimeout(resolve, 5))
  }
  const request = await queue.get(id)
  assert.equal(request?.status, status, `request ${id} reaches ${status}`)
  return request!
}

/** A verification-blocked ticket the queue consumer records results for. */
function blockedTask(execution = 'blocked'): TaskView {
  return {
    id: 'demo/01',
    feature: 'demo',
    number: '01',
    title: 'Task 01',
    file: '.scratch/demo/issues/01-task.md',
    execution,
    worker: 'none',
    reportsSummary: 'none',
    blockedBy: '',
    blockers: [],
    unresolvedBlockers: [],
    executionEntries: [],
    externals: [],
    eligibility: 'not-pending',
    ready: false,
    reasons: [],
    errors: [],
    stage: 'person',
    waitsFor: 'blocked',
  }
}

interface RequestWaiter {
  resolve: (request: IntegrationQueueRequest) => void
  reject: (error: unknown) => void
  signal?: AbortSignal
}

/** A fake serial queue: requests stay `running` until the test completes them. */
class FakeQueue {
  readonly requests = new Map<string, IntegrationQueueRequest>()
  readonly waiters = new Map<string, RequestWaiter[]>()
  /** Every queue submission by kind; absorption must not add any. */
  readonly enqueued: string[] = []
  waitCalls = 0
  /** Process-local progress listeners registered by the run loop. */
  readonly progressListeners = new Set<(request: IntegrationQueueRequest) => void>()
  /** Queue position reported for the pending request, when it is queued. */
  position: { position: number; ahead: number } | undefined

  constructor(taskId: string) {
    this.requests.set('req-1', {
      id: 'req-1',
      kind: 'verify',
      workspace: '/ws',
      feature: 'demo',
      task: taskId,
      submitter: 's1',
      status: 'running',
      attempts: 1,
      result: null,
      createdAt: '2026-12-22T10:00:00.000Z',
      updatedAt: '2026-12-22T10:00:00.000Z',
    })
  }

  async enqueueVerify(): Promise<IntegrationQueueRequest> {
    this.enqueued.push('verify')
    throw new Error('absorption must not submit a verification request')
  }

  async enqueueCreateWorktree(): Promise<IntegrationQueueRequest> {
    this.enqueued.push('worktree')
    throw new Error('absorption must not submit a worktree request')
  }

  async enqueueIntegrate(): Promise<IntegrationQueueRequest> {
    this.enqueued.push('integrate')
    throw new Error('absorption must not submit an integration request')
  }

  async queueRequest(id: string): Promise<IntegrationQueueRequest | undefined> {
    return this.requests.get(id)
  }

  onQueueProgress(listener: (request: IntegrationQueueRequest) => void): () => void {
    this.progressListeners.add(listener)
    return () => this.progressListeners.delete(listener)
  }

  async queuePosition(): Promise<{ position: number; ahead: number } | undefined> {
    return this.position
  }

  /** Persist a stage/output update and notify the run loop like the real queue. */
  emitProgress(patch: Partial<IntegrationQueueRequest>): void {
    const current = this.requests.get('req-1')
    assert.ok(current)
    const next = { ...current, ...patch }
    this.requests.set('req-1', next)
    for (const listener of [...this.progressListeners]) listener(next)
  }

  async waitQueueRequest(id: string, signal?: AbortSignal): Promise<IntegrationQueueRequest> {
    this.waitCalls += 1
    const current = this.requests.get(id)
    if (current !== undefined && isIntegrationQueueTerminal(current.status)) return current
    return await new Promise<IntegrationQueueRequest>((resolve, reject) => {
      const list = this.waiters.get(id) ?? []
      list.push({ resolve, reject, ...(signal === undefined ? {} : { signal }) })
      this.waiters.set(id, list)
      signal?.addEventListener('abort', () => {
        reject(new Error('the queue wait was aborted'))
      }, { once: true })
    })
  }

  complete(id: string, status: IntegrationQueueStatus, payload?: unknown): void {
    const current = this.requests.get(id)
    assert.ok(current)
    const request: IntegrationQueueRequest = {
      ...current,
      status,
      ...(payload === undefined ? {} : { result: { outcome: 'passed', message: 'verification passed', payload } }),
    }
    this.requests.set(id, request)
    for (const waiter of this.waiters.get(id) ?? []) waiter.resolve(request)
    this.waiters.delete(id)
  }

  /** Cancel a request the way the real queue does: persist and wake its waiter. */
  cancel(id: string): void {
    const current = this.requests.get(id)
    assert.ok(current)
    const request: IntegrationQueueRequest = {
      ...current,
      status: 'cancelled',
      result: { outcome: 'cancelled', message: 'cancelled by a person' },
    }
    this.requests.set(id, request)
    for (const waiter of this.waiters.get(id) ?? []) waiter.resolve(request)
    this.waiters.delete(id)
  }

  /** A terminal verification result written back to the ticket. */
  completePassingVerification(id: string): void {
    const task = blockedTask('done')
    this.complete(id, 'done', {
      workspace: '/ws',
      feature: 'demo',
      taskId: task.id,
      outcome: 'passed',
      repos: [],
      verification: ['pnpm test'],
      unresolved: [],
      message: 'Post-integration verification passed.',
      task,
    })
  }
}

/** In-memory run store with one record; `run()` persists mutations in place. */
function fakeStore(key: string, grantId: string) {
  const record: Record<string, unknown> = {
    workspace: '/ws',
    feature: 'demo',
    grantId,
    owner: 's1',
    status: 'running',
    tasks: {},
  }
  const state = (): { runs: Record<string, Record<string, unknown>>; leases: Record<string, never> } => ({
    runs: { [key]: record },
    leases: {},
  })
  return {
    async read() {
      return state()
    },
    async run<T>(mutate: (current: ReturnType<typeof state>) => Promise<T> | T): Promise<T> {
      return await mutate(state())
    },
  }
}

/** In-memory repair ledger the run loop's host-role write lands in. */
function fakeRepairStore() {
  const state = { version: 1 as const, requests: {} as Record<string, Record<string, unknown>> }
  return {
    state,
    async read() {
      return state
    },
    async run<T>(mutate: (current: typeof state) => Promise<T> | T): Promise<T> {
      return await mutate(state)
    },
  }
}

/** Build one run execution whose only pending work is a verification request. */
function pendingVerificationRun() {
  const key = 'ws\u0000demo'
  const grantId = 'grant-1'
  const task = blockedTask()
  const queue = new FakeQueue(task.id)
  const runControl: ActiveRunControl = {
    workspace: '/ws',
    feature: 'demo',
    ownerSessionId: 's1',
    grantId,
    hardStop: new AbortController(),
    stopInterrupt: new AbortController(),
    runningWorkers: new Set<string>(),
    taskStops: new Map<string, AbortController>(),
    taskWorkers: new Map<string, string>(),
  }
  const progress = emptyRunProgress()
  progress.pending = [{ requestId: 'req-1', purpose: 'verify', taskId: task.id }]
  const repairs = fakeRepairStore()
  const run = {
    rt: {
      ctx: { logger: { warn: () => undefined } },
      repairRequests: repairs,
      tasks: {
        async readiness() {
          return { workspace: '/ws', feature: 'demo', tasks: [task], ready: [], ineligible: [] }
        },
        async read() {
          return { workspace: '/ws', feature: 'demo', task }
        },
      },
      store: fakeStore(key, grantId),
      integration: queue,
      context: { async append() { return { id: 'ctx-1' } } },
      verifyTiming: 'each',
      heartbeatIntervalMs: 1_000,
      blockedIntegrationWaits: new Set<string>(),
    },
    input: { agent: { id: 's1' }, plan: [] },
    agent: { id: 's1' },
    sessionId: 's1',
    root: '/ws',
    feature: 'demo',
    key,
    runGrantId: grantId,
    invocationSeq: 0,
    maxConcurrent: 3,
    orchestratorScope: undefined,
    lease: { release: async () => undefined },
    runControl,
    progress,
    taskResults: new Map<string, WorkspaceRunTaskResult>(),
    dispatchedTaskIds: [] as string[],
    completedTaskIds: [] as string[],
    stoppedTaskIds: [] as string[],
    contextRecordIds: [] as string[],
    attempts: new Map<string, number>([[task.id, 1]]),
    launched: new Set<string>(),
    inFlight: new Map<string, Promise<void>>(),
    settled: [] as SettledDispatch[],
    plans: new Map<string, WorkspaceRunTaskPlan>(),
    closeoutRepos: new Map<string, { repo: string; requirementPath: string; taskId: string }>(),
    pendingOps: progress.pending,
    integrationDue: new Set<string>(),
    warnings: [] as string[],
    verificationTaskIds: [task.id],
    closeoutVerifiedRepos: [] as string[],
    capacityWaits: new Map<string, string>(),
    stop: undefined as StopState | undefined,
  }
  const helpers = createRunStateHelpers(run as unknown as WorkspaceRunExecution)
  const queueOperations = createIntegrationQueue(
    run as unknown as WorkspaceRunExecution,
    helpers,
    { applyWorktreeRequest: async () => undefined } as never,
  )
  return { run, queue, queueOperations, repairs }
}

test('a ticket absorbed while waiting on verification is dispatched without touching the queue request', async () => {
  const { run, queue, queueOperations } = pendingVerificationRun()
  const clock = new FakeClock()
  let dispatched = 0
  const waiting = queueOperations.suspendOrWait({
    clock,
    async pollWake() {
      dispatched += 1
      return true
    },
  })
  await settle()
  await clock.advance(1_000)
  assert.equal(await waiting, 'continue', 'the wake continues the same run instead of suspending it')
  assert.equal(dispatched, 1, 'the newly finalised ticket was absorbed within the configured interval')
  assert.equal(queue.requests.get('req-1')?.status, 'running',
    'the queued verification was not interrupted or cancelled')
  assert.deepEqual(queue.enqueued, [], 'absorption submitted no duplicate queue request')

  // The verification finishes afterwards and its result is written back.
  queue.completePassingVerification('req-1')
  assert.equal(await queueOperations.applyPendingResults(), true)
  assert.equal(run.pendingOps.length, 0)
  assert.equal(run.taskResults.get('demo/01')?.outcome, 'integrated')
  assert.equal(run.taskResults.get('demo/01')?.execution, 'done',
    'the queued verification reached its own result; the ticket was not marked failed')
  assert.equal(run.taskResults.get('demo/01')?.message, 'Post-integration verification passed.')
  assert.deepEqual(run.completedTaskIds, ['demo/01'])
  assert.deepEqual(run.stoppedTaskIds, [], 'absorption recorded no failed/stopped ticket')
  assert.equal(run.stop, undefined, 'the verification result did not fail or stop the run')
})

test('no new ticket means no extra dispatch, no extra queue submission and no busy re-submission', async () => {
  const { run, queue, queueOperations } = pendingVerificationRun()
  const clock = new FakeClock()
  let polls = 0
  const waiting = queueOperations.suspendOrWait({
    clock,
    async pollWake() {
      polls += 1
      return false
    },
  })
  await settle()
  await clock.advance(1_000)
  await clock.advance(1_000)
  await clock.advance(1_000)
  assert.equal(polls, 3, 'the run re-reads the graph on its configured interval')
  assert.deepEqual(queue.enqueued, [], 'no dispatch means no queue submission')
  assert.equal(queue.waitCalls, 1, 'the run does not submit the pending request again')

  queue.completePassingVerification('req-1')
  assert.equal(await waiting, 'continue')
  assert.equal(await queueOperations.applyPendingResults(), true)
  assert.deepEqual(run.completedTaskIds, ['demo/01'])
  assert.equal(run.stop, undefined)
})

test('a stop interrupts the wait but leaves the in-flight verification running to its result', async () => {
  const { run, queue, queueOperations } = pendingVerificationRun()
  const clock = new FakeClock()
  const waiting = queueOperations.suspendOrWait({
    clock,
    async pollWake() {
      return false
    },
  })
  await settle()
  await clock.advance(1_000)
  run.runControl.stopInterrupt.abort()
  assert.equal(await waiting, 'stopped', 'a soft stop interrupts the blocked wait')
  assert.equal(queue.requests.get('req-1')?.status, 'running',
    'the in-flight verification is unaffected by the stop')

  // Its result still lands on the ticket when it finishes.
  queue.completePassingVerification('req-1')
  await settle()
  assert.equal(await queueOperations.applyPendingResults(), true)
  assert.equal(run.taskResults.get('demo/01')?.outcome, 'integrated')
  assert.deepEqual(run.completedTaskIds, ['demo/01'])
})

/** Run a queue test inside an isolated DSH data directory. */
async function withQueueHome<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), 'superagent-queue-'))
  process.env.DSH_HOME = home
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
}

test('a running queue item records its phase, refreshes the heartbeat on output and keeps a bounded tail', async () => {
  await withQueueHome(async () => {
    const workspace = '/workspace/queue-phase'
    let releaseGate!: () => void
    const gate = new Promise<void>((resolve) => { releaseGate = resolve })
    let reporter: IntegrationQueueProgressReporter | undefined
    const seen: string[] = []
    const queue = new IntegrationQueue({
      outputTailLines: 5,
      runner: async (request, progress) => {
        reporter = progress
        seen.push(`${request.task}:${request.phase ?? 'none'}`)
        await gate
        return { status: 'done', result: { outcome: 'passed', message: 'done' } }
      },
    })
    queue.onProgress(request => seen.push(`progress:${request.phase ?? 'none'}`))
    const { request } = await queue.submit({
      kind: 'integrate',
      workspace,
      feature: 'demo',
      task: 'demo/01',
      submitter: 'orchestrator-1',
    })
    let current = await waitForStatus(queue, request.id, 'running')
    assert.equal(current?.phase, 'preparing', 'a claimed request starts in preparing')
    assert.ok(current?.heartbeatAt !== undefined)
    assert.ok(current?.phaseAt !== undefined)
    assert.ok(reporter, 'the runner receives a progress reporter')

    const before = current?.heartbeatAt
    await reporter!({ phase: 'merging', detail: 'demo/01' })
    current = (await queue.get(request.id))!
    assert.equal(current?.phase, 'merging')
    assert.equal(current?.detail, 'demo/01')
    assert.notEqual(current?.heartbeatAt, before, 'a phase change refreshes the heartbeat')

    const lines = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`)
    await reporter!({ output: lines.join('\n') })
    current = (await queue.get(request.id))!
    assert.equal(current?.phase, 'merging', 'output alone does not change the stage')
    assert.equal(current?.outputTail, 'line 8\nline 9\nline 10\nline 11\nline 12',
      'only the configured number of trailing lines is kept')
    assert.equal(current?.outputTail?.split('\n').length, 5)
    assert.ok(seen.some(entry => entry === 'progress:merging'), 'the progress listener sees persisted stages')

    releaseGate()
    current = await waitForStatus(queue, request.id, 'done')
    assert.equal(current?.phase, 'done', 'a settled request keeps the terminal marker')
    assert.equal(isIntegrationQueueTerminal(current!.status), true)
    queue.stop()
  })
})

test('a queued request reports its 1-based position in the lane and no position while running', async () => {
  await withQueueHome(async () => {
    const workspace = '/workspace/queue-position'
    let releaseFirst!: () => void
    let releaseSecond!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve })
    let active = 0
    const queue = new IntegrationQueue({
      runner: async (request) => {
        active += 1
        if (request.task === 'demo/01') await firstGate
        if (request.task === 'demo/02') await secondGate
        active -= 1
        return { status: 'done', result: { outcome: 'passed', message: 'done' } }
      },
    })
    const first = await queue.submit({ kind: 'worktree', workspace, feature: 'demo', task: 'demo/01', submitter: 's1' })
    const second = await queue.submit({ kind: 'integrate', workspace, feature: 'demo', task: 'demo/02', submitter: 's1' })
    const third = await queue.submit({ kind: 'integrate', workspace, feature: 'demo', task: 'demo/03', submitter: 's1' })
    await waitForStatus(queue, first.request.id, 'running')
    assert.equal(active, 1, 'one lane consumer runs one request at a time')
    assert.equal(await queue.position(first.request.id), undefined, 'a running request has no queue position')
    assert.deepEqual(await queue.position(third.request.id), { position: 3, ahead: 2, lane: 'integration' })

    releaseFirst()
    await waitForStatus(queue, second.request.id, 'running')
    assert.deepEqual(await queue.position(third.request.id), { position: 2, ahead: 1, lane: 'integration' },
      'the position advances when the request ahead settles')
    releaseSecond()
    await waitForStatus(queue, third.request.id, 'done')
    queue.stop()
  })
})

test('the output tail helper bounds lines, drops blank tails and survives no output', () => {
  assert.equal(integrationQueueOutputTail('a\nb\nc\n', 2), 'b\nc')
  assert.equal(integrationQueueOutputTail('', 20), undefined)
  assert.equal(integrationQueueOutputTail('\n\n', 20), undefined)
  const long = `${'x'.repeat(900)}\nshort`
  assert.equal(integrationQueueOutputTail(long, 20), `${'x'.repeat(500)}\nshort`,
    'one pathological line cannot grow the queue file without limit')
})

test('queue progress is recorded on the run record as detailed, non-context lines', async () => {
  const { run, queue, queueOperations } = pendingVerificationRun()
  const clock = new FakeClock()
  const sessionAppends: string[] = []
  const sessionMessages: string[] = []
  // Any attempt to put progress into the Session is a contract violation.
  ;(run.agent as unknown as Record<string, unknown>).session = {
    append(type: string) { sessionAppends.push(type) },
  }
  ;(run.rt.ctx as unknown as Record<string, unknown>).subagents = {
    sendMessage() { sessionMessages.push('message') },
  }
  const waiting = queueOperations.suspendOrWait({ clock, async pollWake() { return false } })
  await settle()

  queue.emitProgress({ phase: 'verifying', detail: 'pnpm check', heartbeatAt: new Date().toISOString() })
  await settle()
  queue.emitProgress({ outputTail: '✓ 512 tests passed' })
  await settle()
  queue.position = { position: 2, ahead: 1 }
  await clock.advance(1_000)
  await settle()

  const activity = run.progress.activity ?? []
  const lines = activity.map(entry => entry.text)
  assert.ok(lines.some(line => /\[queue\] verify demo\/01 → verifying \(pnpm check\)/.test(line)),
    'the stage transition becomes one detailed entry')
  assert.ok(lines.some(line => /\[queue\] demo\/01 output: ✓ 512 tests passed/.test(line)),
    'the recent output line becomes one detailed entry')
  assert.ok(lines.some(line => /\[queue\] demo\/01 is at queue position 2/.test(line)),
    'the queue position becomes one detailed entry')
  assert.equal(activity.length <= 40, true, 'the detailed list is bounded')
  assert.deepEqual(sessionAppends, [], 'detailed progress never appends a Session event')
  assert.deepEqual(sessionMessages, [], 'detailed progress never sends a message')
  assert.deepEqual(queue.enqueued, [], 'recording progress submits no queue request')

  queue.completePassingVerification('req-1')
  assert.equal(await waiting, 'continue')
  assert.equal(await queueOperations.applyPendingResults(), true)
})

test('the detailed run progress list is bounded and drops an immediate duplicate', () => {
  const progress = emptyRunProgress()
  for (let index = 0; index < RUN_PROGRESS_ACTIVITY_LIMIT + 15; index += 1) {
    appendRunProgressActivity(progress, {
      at: new Date(index * 1_000).toISOString(),
      requestId: 'req-1',
      phase: 'verifying',
      text: `[queue] line ${index}`,
    })
  }
  assert.equal(progress.activity?.length, RUN_PROGRESS_ACTIVITY_LIMIT, 'the list keeps only the newest entries')
  assert.equal(progress.activity?.at(-1)?.text, `[queue] line ${RUN_PROGRESS_ACTIVITY_LIMIT + 14}`)

  const before = progress.activity?.length
  const appended = appendRunProgressActivity(progress, {
    at: new Date().toISOString(),
    requestId: 'req-1',
    phase: 'verifying',
    text: `[queue] line ${RUN_PROGRESS_ACTIVITY_LIMIT + 14}`,
  })
  assert.equal(appended, false, 'repeating the exact line is a no-op')
  assert.equal(progress.activity?.length, before)
})

/** A real-timer delay used to bound "wakes immediately" assertions. */
async function delay(ms: number): Promise<undefined> {
  await new Promise<void>(resolve => setTimeout(resolve, ms))
  return undefined
}

test('a verify request past 15 minutes turns stalled (not failed) and keeps its evidence', async () => {
  await withQueueHome(async () => {
    const clock = new FakeClock(Date.now())
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const queue = new IntegrationQueue({
      clock,
      stall: {
        verifyTimeoutMs: 15 * 60_000,
        heartbeatTimeoutMs: 3 * 60_000,
        checkIntervalMs: 1_000,
      },
      runner: async (_request, progress) => {
        await progress({
          phase: 'verifying',
          detail: 'pnpm check',
          output: 'line 1\nline 2\n✓ 512 tests passed',
        })
        await gate
        return { status: 'done', result: { outcome: 'passed', message: 'verification passed' } }
      },
    })
    const { request } = await queue.submit({
      kind: 'verify',
      workspace: '/ws/stall-duration',
      feature: 'demo',
      task: 'demo/01',
      submitter: 's1',
    })
    await waitForStatus(queue, request.id, 'running')
    await clock.advance(16 * 60_000)
    const stalled = await waitForStatus(queue, request.id, 'stalled')
    assert.equal(stalled.status, 'stalled', 'a request over its duration threshold is stalled')
    assert.notEqual(stalled.status, 'failed', 'stalled is a distinct terminal state, not a failure')
    assert.equal(isIntegrationQueueTerminal(stalled.status), true, 'a stalled request wakes its waiter')
    const evidence = stalled.stall
    assert.ok(evidence !== undefined, 'the stalled request keeps structured evidence')
    assert.equal(evidence.reasons.includes('duration'), true)
    assert.equal(evidence.thresholdMs, 15 * 60_000)
    assert.equal(evidence.heartbeatThresholdMs, 3 * 60_000)
    assert.equal(evidence.elapsedMs > evidence.thresholdMs, true)
    assert.equal(evidence.outputTail, 'line 1\nline 2\n✓ 512 tests passed')
    assert.equal(Number.isFinite(Date.parse(evidence.stalledAt)), true)

    // A late runner result must never overwrite the terminal stalled state.
    release()
    await settle()
    const after = await queue.get(request.id)
    assert.equal(after?.status, 'stalled', 'the runner result is dropped after a stall')
    assert.equal(after?.result, null)
    queue.stop()
  })
})

test('a stale heartbeat stalls a request even under its duration threshold', async () => {
  await withQueueHome(async () => {
    const clock = new FakeClock(Date.now())
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const queue = new IntegrationQueue({
      clock,
      stall: {
        integrateTimeoutMs: 5 * 60_000,
        heartbeatTimeoutMs: 3 * 60_000,
        checkIntervalMs: 1_000,
      },
      runner: async (_request, progress) => {
        // One heartbeat, then the consumer silently stops reporting.
        await progress({ phase: 'merging' })
        await gate
        return { status: 'done', result: { outcome: 'integrated', message: 'merged' } }
      },
    })
    const { request } = await queue.submit({
      kind: 'integrate',
      workspace: '/ws/stall-heartbeat',
      feature: 'demo',
      task: 'demo/01',
      submitter: 's1',
    })
    await waitForStatus(queue, request.id, 'running')
    await clock.advance(3 * 60_000 + 5_000)
    const stalled = await waitForStatus(queue, request.id, 'stalled')
    assert.equal(stalled.status, 'stalled')
    const evidence = stalled.stall
    assert.ok(evidence !== undefined)
    assert.deepEqual(evidence.reasons, ['heartbeat'], 'the heartbeat alone is enough to stall')
    assert.equal(evidence.elapsedMs < evidence.thresholdMs, true, 'the duration threshold was not reached')
    assert.equal(evidence.heartbeatAgeMs > evidence.heartbeatThresholdMs, true)
    release()
    // Let the settling write land before the test restores DSH_HOME; a late
    // write would otherwise land in the next test's queue file.
    await settle()
    queue.stop()
  })
})

test('cancelling a queued request removes it from the lane without running it', async () => {
  await withQueueHome(async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const seen: string[] = []
    const queue = new IntegrationQueue({
      runner: async (request) => {
        seen.push(request.task)
        await gate
        return { status: 'done', result: { outcome: 'integrated', message: 'merged' } }
      },
    })
    const first = await queue.submit({
      kind: 'integrate', workspace: '/ws/cancel-queued', feature: 'demo', task: 'demo/01', submitter: 's1',
    })
    const second = await queue.submit({
      kind: 'integrate', workspace: '/ws/cancel-queued', feature: 'demo', task: 'demo/02', submitter: 's1',
    })
    await waitForStatus(queue, first.request.id, 'running')
    assert.deepEqual(await queue.position(second.request.id), { position: 2, ahead: 1, lane: 'integration' })

    const result = await queue.cancel(second.request.id)
    assert.equal(result.cancelled, true)
    assert.equal(result.previousStatus, 'queued')
    assert.equal(result.terminated, false, 'a queued request has no process group')
    assert.equal(result.request.status, 'cancelled')
    assert.equal(result.request.result?.outcome, 'cancelled')
    assert.equal((await queue.position(second.request.id)), undefined, 'a cancelled request has no queue position')

    release()
    await waitForStatus(queue, first.request.id, 'done')
    assert.deepEqual(seen, ['demo/01'], 'the cancelled request never reached the runner')
    assert.equal((await queue.get(second.request.id))?.status, 'cancelled')
    await settle()
    queue.stop()
  })
})

test('cancelling a running request terminates its process group and wakes the waiter at once', async () => {
  await withQueueHome(async () => {
    const clock = new FakeClock(Date.now())
    let aborted = false
    let cancelHandlers = 0
    let observing!: () => void
    const observingSignal = new Promise<void>((resolve) => { observing = resolve })
    const terminal: string[] = []
    const queue = new IntegrationQueue({
      clock,
      stall: { verifyTimeoutMs: 15 * 60_000, heartbeatTimeoutMs: 3 * 60_000, checkIntervalMs: 60_000 },
      runner: async (_request, progress, control) => {
        await progress({ phase: 'verifying', detail: 'pnpm check' })
        control.onCancel(() => { cancelHandlers += 1 })
        const stopped = new Promise<IntegrationQueueRunnerOutcome>((resolve) => {
          control.signal.addEventListener('abort', () => {
            aborted = true
            resolve({ status: 'failed', result: { outcome: 'aborted', message: 'the process group was killed' } })
          }, { once: true })
        })
        observing()
        return await stopped
      },
    })
    queue.onTerminal(request => terminal.push(`${request.id}:${request.status}`))
    const { request } = await queue.submit({
      kind: 'verify', workspace: '/ws/cancel-running', feature: 'demo', task: 'demo/01', submitter: 's1',
    })
    await waitForStatus(queue, request.id, 'running')
    await observingSignal
    const waiting = queue.wait(request.id)
    const started = Date.now()
    const result = await queue.cancel(request.id, { reason: 'the verify looks dead' })
    assert.equal(result.cancelled, true)
    assert.equal(result.previousStatus, 'running')
    assert.equal(result.terminated, true, 'the live consumer was terminated')
    assert.equal(aborted, true, 'the runner observed the abort signal')
    assert.equal(cancelHandlers, 1, 'the registered terminator ran')

    const woken = await Promise.race([waiting, delay(2_000)])
    const elapsed = Date.now() - started
    assert.ok(woken !== undefined, 'the waiter woke instead of waiting for the 15 minute threshold')
    assert.equal(woken.status, 'cancelled')
    assert.equal(elapsed < 1_000, true, `the waiter woke within ${elapsed}ms, far below the 15 minute threshold`)
    assert.deepEqual(terminal, [`${request.id}:cancelled`])

    await settle()
    const after = await queue.get(request.id)
    assert.equal(after?.status, 'cancelled', 'the runner result never overwrites the cancelled state')
    assert.match(result.request.cancelReason ?? '', /verify looks dead/u)
    queue.stop()
  })
})

test('cancelling a stalled request terminates it and marks it cancelled', async () => {
  await withQueueHome(async () => {
    const clock = new FakeClock(Date.now())
    let aborted = false
    const queue = new IntegrationQueue({
      clock,
      stall: { worktreeTimeoutMs: 2 * 60_000, heartbeatTimeoutMs: 3 * 60_000, checkIntervalMs: 1_000 },
      runner: async (_request, _progress, control) => {
        return await new Promise((resolve) => {
          control.signal.addEventListener('abort', () => {
            aborted = true
            resolve({ status: 'failed', result: { outcome: 'aborted', message: 'killed' } })
          }, { once: true })
        })
      },
    })
    const { request } = await queue.submit({
      kind: 'worktree', workspace: '/ws/cancel-stalled', feature: 'demo', task: 'demo/01', submitter: 's1',
    })
    await waitForStatus(queue, request.id, 'running')
    await clock.advance(3 * 60_000)
    await waitForStatus(queue, request.id, 'stalled')
    const result = await queue.cancel(request.id)
    assert.equal(result.previousStatus, 'stalled')
    assert.equal(result.cancelled, true)
    assert.equal(result.terminated, true)
    assert.equal(aborted, true)
    assert.equal(result.request.status, 'cancelled')
    await settle()
    queue.stop()
  })
})

test('a stalled queue request stops the run with integration-queue-stalled and leaves the evidence', async () => {
  const { run, queue, queueOperations, repairs } = pendingVerificationRun()
  const evidence: IntegrationQueueStallEvidence = {
    reasons: ['duration', 'heartbeat'],
    requestId: 'req-1',
    kind: 'verify',
    task: 'demo/01',
    elapsedMs: 16 * 60_000,
    startedAt: '2026-12-22T10:00:00.000Z',
    heartbeatAt: '2026-12-22T10:12:55.000Z',
    heartbeatAgeMs: 3 * 60_000 + 5_000,
    thresholdMs: 15 * 60_000,
    heartbeatThresholdMs: 3 * 60_000,
    outputTail: '✓ 512 tests passed\n✖ 1 failing test: demo',
    stalledAt: '2026-12-22T10:16:00.000Z',
  }
  const current = queue.requests.get('req-1')
  assert.ok(current !== undefined)
  queue.requests.set('req-1', { ...current, status: 'stalled', stall: evidence })

  assert.equal(await queueOperations.applyPendingResults(), true)
  assert.equal(run.pendingOps.length, 0, 'the stalled request is reaped exactly once')
  assert.equal(run.stop?.reason, 'integration-queue-stalled')
  assert.notEqual(run.stop?.reason, 'integration-blocked', 'the stall reason is distinguishable')
  assert.equal(run.stop?.stall?.requestId, 'req-1')
  assert.match(run.stop?.message ?? '', /16m 0s elapsed \(threshold 15m 0s\)/u)
  assert.match(run.stop?.message ?? '', /last heartbeat 3m 5s ago \(heartbeat threshold 3m 0s\)/u)
  assert.match(run.stop?.message ?? '', /✖ 1 failing test: demo/u)
  assert.equal(run.stop?.taskId, 'demo/01')

  const lines = (run.progress.activity ?? []).map(entry => entry.text)
  assert.ok(lines.some(line => /\[queue\] verify demo\/01 stalled: 16m 0s elapsed/u.test(line)),
    'the detailed duration and threshold reach the run record activity')
  assert.ok(lines.some(line => /last heartbeat .*heartbeat threshold/u.test(line)),
    'the detailed heartbeat reaches the run record activity')
  assert.ok(lines.some(line => /recent output tail:\n✓ 512 tests passed/u.test(line)),
    'the detailed output tail reaches the run record activity')

  const repairsRecorded = Object.values(repairs.state.requests)
  assert.equal(repairsRecorded.length, 1, 'one structured repair request is left for the Domain Lead')
  const repair = repairsRecorded[0]!
  assert.equal(repair.kind, 'config')
  assert.equal(repair.status, 'open')
  assert.equal(repair.task, 'demo/01')
  assert.match(String(repair.evidence), /heartbeat threshold 3m 0s/u)
  assert.match(String(repair.evidence), /cancel-queue-request/u)
  assert.equal(run.taskResults.get('demo/01')?.outcome, 'integration-queue-stalled')
  assert.equal(run.taskResults.get('demo/01')?.execution, 'blocked')
  assert.equal(run.stoppedTaskIds.includes('demo/01'), true)
})

test('a cancelled pending request is reaped with no applied result and lets the run re-read the queue', async () => {
  const { run, queue, queueOperations } = pendingVerificationRun()
  const current = queue.requests.get('req-1')
  assert.ok(current !== undefined)
  queue.requests.set('req-1', {
    ...current,
    status: 'cancelled',
    result: { outcome: 'cancelled', message: 'cancelled by a person' },
  })
  assert.equal(await queueOperations.applyPendingResults(), true)
  assert.equal(run.pendingOps.length, 0)
  assert.equal(run.stop, undefined, 'a cancellation is not a run failure')
  assert.equal(run.taskResults.size, 0, 'no ticket result is invented for a cancelled request')
  assert.ok(run.warnings.some(line => /cancelled by a person/u.test(line)))
})

test('a run waiting on a queue request continues as soon as a person cancels it', async () => {
  const { run, queue, queueOperations } = pendingVerificationRun()
  const clock = new FakeClock()
  const waiting = queueOperations.suspendOrWait({ clock, async pollWake() { return false } })
  await settle()
  // The run is blocked in the long poll; cancelling wakes it without advancing
  // the fake clock (the stalled/verify threshold is not involved at all).
  const started = Date.now()
  queue.cancel('req-1')
  assert.equal(await waiting, 'continue')
  assert.equal(Date.now() - started < 1_000, true,
    'the run woke immediately instead of waiting for a timeout')
  assert.equal(await queueOperations.applyPendingResults(), true)
  assert.equal(run.pendingOps.length, 0)
  assert.equal(run.stop, undefined, 'a cancellation does not fail the run')
})

test('a cancel that lands after the watchdog stalled the request still reports the stall', async () => {
  const { run, queue, queueOperations, repairs } = pendingVerificationRun()
  const evidence: IntegrationQueueStallEvidence = {
    reasons: ['duration'],
    requestId: 'req-1',
    kind: 'verify',
    task: 'demo/01',
    elapsedMs: 16 * 60_000,
    startedAt: '2026-12-22T10:00:00.000Z',
    heartbeatAt: '2026-12-22T10:15:30.000Z',
    heartbeatAgeMs: 30_000,
    thresholdMs: 15 * 60_000,
    heartbeatThresholdMs: 3 * 60_000,
    stalledAt: '2026-12-22T10:16:00.000Z',
  }
  const current = queue.requests.get('req-1')
  assert.ok(current !== undefined)
  queue.requests.set('req-1', {
    ...current,
    status: 'cancelled',
    stall: evidence,
    result: { outcome: 'cancelled', message: 'cancelled by a person' },
  })
  assert.equal(await queueOperations.applyPendingResults(), true)
  assert.equal(run.stop?.reason, 'integration-queue-stalled',
    'a person cancelling fast never erases the stall the watchdog observed')
  assert.equal(run.stop?.stall?.requestId, 'req-1')
  assert.ok(run.warnings.some(line => /cancelled by a person/u.test(line)))
  assert.equal(Object.values(repairs.state.requests).length, 1,
    'the stall still leaves its config repair request')
})
