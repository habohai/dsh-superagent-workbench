import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  INTEGRATION_QUEUE_ERROR_LOG_LIMIT_BYTES,
  IntegrationQueue,
  IntegrationQueueStore,
  VERIFY_AGING_INTERVAL_MS,
  appendIntegrationQueueErrorLog,
  integrationQueueErrorLogPath,
  integrationQueueLane,
  integrationQueueOutputTail,
  isIntegrationQueueTerminal,
} from '../src/integration-queue.js'
import type {
  IntegrationQueueProgressReporter,
  IntegrationQueueRequest,
  IntegrationQueueState,
  IntegrationQueueStatus,
} from '../src/integration-queue.js'
import {
  RUN_PROGRESS_ACTIVITY_LIMIT,
  appendRunProgressActivity,
  emptyRunProgress,
} from '../src/workspace-run/plan.js'
import { createIntegrationQueue, isUnclaimedWorktreeRequest } from '../src/workspace-run/integration-queue.js'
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
import {
  stalledVerifyLockHolders,
  VERIFY_LOCK_HOST_ID,
  VerifyLockStalledError,
  VerifyLockStore,
  WorkspaceVerifyLock,
} from '../src/verify-lock.js'

/** A manual clock: timers fire only when the test advances time. */
class FakeClock implements SchedulingWakeClock {
  private time = 0
  private nextId = 1
  private readonly timers = new Map<number, { at: number; handler: () => void }>()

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

/** Build one run execution whose only pending work is a verification request. */
function pendingVerificationRun(overrides: { integration?: unknown; requestId?: string } = {}) {
  const key = 'ws\u0000demo'
  const grantId = 'grant-1'
  const task = blockedTask()
  const queue = new FakeQueue(task.id)
  const requestId = overrides.requestId ?? 'req-1'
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
  progress.pending = [{ requestId, purpose: 'verify', taskId: task.id }]
  const run = {
    rt: {
      ctx: { logger: { warn: () => undefined } },
      tasks: {
        async readiness() {
          return { workspace: '/ws', feature: 'demo', tasks: [task], ready: [], ineligible: [] }
        },
        async read() {
          return { workspace: '/ws', feature: 'demo', task }
        },
      },
      store: fakeStore(key, grantId),
      integration: (overrides.integration ?? queue) as never,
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
    dispatchedTaskIds: [],
    completedTaskIds: [],
    stoppedTaskIds: [],
    contextRecordIds: [],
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
    stop: undefined,
  }
  const helpers = createRunStateHelpers(run as unknown as WorkspaceRunExecution)
  const queueOperations = createIntegrationQueue(
    run as unknown as WorkspaceRunExecution,
    helpers,
    { applyWorktreeRequest: async () => undefined } as never,
  )
  return { run, queue, queueOperations }
}

/**
 * Build one run execution whose only work is a reviewed Task waiting for its
 * integration request, plus a fake queue that records every submission.
 * `autoFail` makes the first request terminal `failed` at submission time;
 * otherwise it starts `running` and `failRequest` marks it terminal later.
 */
function reviewedIntegrationRun(options: { autoFail?: boolean } = {}) {
  const key = 'ws\u0000demo'
  const grantId = 'grant-1'
  const task = blockedTask('review')
  const requests = new Map<string, IntegrationQueueRequest>()
  const submitted: IntegrationQueueRequest[] = []
  let nextRequest = 0
  const failure = {
    name: 'TaskIntegrationError',
    code: 'dirty-task-worktree',
    message: 'dirty-task-worktree: repository "repo-a" task worktree is not clean: leftover.txt',
  }
  const failedResult = { outcome: 'error', message: failure.message, failure }
  const integration = {
    async enqueueIntegrate(input: { task: string }): Promise<IntegrationQueueRequest> {
      nextRequest += 1
      const at = `2026-12-22T10:00:0${nextRequest}.000Z`
      const request: IntegrationQueueRequest = {
        id: `req-${nextRequest}`,
        kind: 'integrate',
        workspace: '/ws',
        feature: 'demo',
        task: input.task,
        submitter: 's1',
        status: options.autoFail === true ? 'failed' : 'running',
        attempts: 1,
        result: options.autoFail === true ? failedResult : null,
        createdAt: at,
        updatedAt: at,
      }
      requests.set(request.id, request)
      submitted.push(request)
      return request
    },
    async enqueueVerify(): Promise<IntegrationQueueRequest> {
      throw new Error('an integration-only fixture must not submit a verification request')
    },
    async enqueueCreateWorktree(): Promise<IntegrationQueueRequest> {
      throw new Error('an integration-only fixture must not submit a worktree request')
    },
    async queueRequest(id: string): Promise<IntegrationQueueRequest | undefined> {
      return requests.get(id)
    },
    async waitQueueRequest(): Promise<IntegrationQueueRequest> {
      throw new Error('an integration-only fixture does not block in the queue wait')
    },
    onQueueProgress(): () => void {
      return () => undefined
    },
  }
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
  const run = {
    rt: {
      ctx: { logger: { warn: () => undefined } },
      tasks: {
        async readiness() {
          return { workspace: '/ws', feature: 'demo', tasks: [task], ready: [], ineligible: [] }
        },
        async read() {
          return { workspace: '/ws', feature: 'demo', task }
        },
      },
      store: fakeStore(key, grantId),
      integration: integration as never,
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
    dispatchedTaskIds: [],
    completedTaskIds: [],
    stoppedTaskIds: [],
    contextRecordIds: [],
    attempts: new Map<string, number>([[task.id, 1]]),
    launched: new Set<string>(),
    inFlight: new Map<string, Promise<void>>(),
    settled: [] as SettledDispatch[],
    plans: new Map<string, WorkspaceRunTaskPlan>(),
    closeoutRepos: new Map<string, { repo: string; requirementPath: string; taskId: string }>(),
    pendingOps: progress.pending,
    integrationDue: new Set<string>([task.id]),
    warnings: [] as string[],
    verificationTaskIds: [],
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
  const failRequest = (id: string): void => {
    const request = requests.get(id)
    assert.ok(request)
    requests.set(id, { ...request, status: 'failed', result: failedResult })
  }
  return { run, queueOperations, submitted, failRequest }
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

/** One pending worktree / queue-request run fixture used by the stop-path tests. */
function pendingQueueRun(options: {
  request?: Partial<IntegrationQueueRequest>
  purpose?: 'worktree' | 'integrate' | 'verify'
} = {}) {
  const key = 'ws\u0000demo'
  const grantId = 'grant-1'
  const task = blockedTask('pending')
  const requestId = 'req-unclaimed'
  const state: IntegrationQueueRequest = {
    id: requestId,
    kind: 'worktree',
    workspace: '/ws',
    feature: 'demo',
    task: task.id,
    submitter: 's1',
    status: 'queued',
    attempts: 0,
    result: null,
    createdAt: '2026-12-22T10:00:00.000Z',
    updatedAt: '2026-12-22T10:00:00.000Z',
    ...options.request,
  }
  const waiters: Array<() => void> = []
  const ensured: string[] = []
  let waitCalls = 0
  const integration = {
    async queueRequest(id: string): Promise<IntegrationQueueRequest | undefined> {
      return id === requestId ? { ...state } : undefined
    },
    async waitQueueRequest(_id: string, signal?: AbortSignal): Promise<IntegrationQueueRequest> {
      waitCalls += 1
      if (isIntegrationQueueTerminal(state.status)) return { ...state }
      return await new Promise<IntegrationQueueRequest>((resolve, reject) => {
        waiters.push(() => resolve({ ...state }))
        signal?.addEventListener('abort', () => reject(new Error('the queue wait was aborted')), { once: true })
      })
    },
    onQueueProgress(): () => void {
      return () => undefined
    },
    async ensureQueueScheduled(id: string): Promise<void> {
      ensured.push(id)
    },
  }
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
  progress.pending = [{ requestId, purpose: options.purpose ?? 'worktree', taskId: task.id }]
  const store = fakeStore(key, grantId)
  const run = {
    rt: {
      ctx: { logger: { warn: () => undefined } },
      tasks: {
        async readiness() {
          return { workspace: '/ws', feature: 'demo', tasks: [task], ready: [], ineligible: [] }
        },
        async read() {
          return { workspace: '/ws', feature: 'demo', task }
        },
      },
      store,
      integration,
      context: { async append() { return { id: 'ctx-1' } } },
      verifyTiming: 'each',
      heartbeatIntervalMs: 1_000,
      blockedIntegrationWaits: new Set<string>(),
    },
    input: { agent: { id: 's1' }, plan: [], signal: undefined as AbortSignal | undefined },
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
    dispatchedTaskIds: [],
    completedTaskIds: [],
    stoppedTaskIds: [],
    contextRecordIds: [],
    attempts: new Map<string, number>([[task.id, 1]]),
    launched: new Set<string>(),
    inFlight: new Map<string, Promise<void>>(),
    settled: [] as SettledDispatch[],
    plans: new Map<string, WorkspaceRunTaskPlan>(),
    closeoutRepos: new Map<string, { repo: string; requirementPath: string; taskId: string }>(),
    pendingOps: progress.pending,
    integrationDue: new Set<string>(),
    warnings: [] as string[],
    verificationTaskIds: [],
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
  const complete = (status: IntegrationQueueStatus): void => {
    state.status = status
    for (const wake of waiters.splice(0)) wake()
  }
  return { run, queueOperations, state, ensured, complete, waitCalls: () => waitCalls }
}

test('isUnclaimedWorktreeRequest matches only a queued attempts-0 worktree request', () => {
  assert.equal(isUnclaimedWorktreeRequest({ purpose: 'worktree' }, { status: 'queued', attempts: 0 }), true)
  assert.equal(isUnclaimedWorktreeRequest({ purpose: 'worktree' }, { status: 'queued', attempts: 1 }), false,
    'a claimed worktree request is integration work the stop still waits for')
  assert.equal(isUnclaimedWorktreeRequest({ purpose: 'worktree' }, { status: 'running', attempts: 1 }), false)
  assert.equal(isUnclaimedWorktreeRequest({ purpose: 'integrate' }, { status: 'queued', attempts: 0 }), false,
    'a queued integrate request keeps its normal waiting semantics')
  assert.equal(isUnclaimedWorktreeRequest({ purpose: 'worktree' }, undefined), false)
})

test('a worker-timeout stop releases an unclaimed worktree wait instead of blocking in waiting-integration', async () => {
  const { run, queueOperations, ensured, waitCalls } = pendingQueueRun()
  run.stop = { reason: 'worker-timeout', taskId: 'demo/01', message: 'Worker timed out.' }

  const outcome = await queueOperations.suspendOrWait({
    clock: new FakeClock(),
    async pollWake() { return false },
  })
  assert.equal(outcome, 'continue', 'the stopped run does not enter the blocked wait; the loop breaks and finalizes')
  assert.equal(run.pendingOps.length, 0, 'the unclaimed worktree request is released from this run')
  assert.equal(waitCalls(), 0, 'the run does not wait for the unclaimed request terminal')
  assert.deepEqual(ensured, ['req-unclaimed'],
    'the lane consumer is re-armed without relying on the stopped run wait loop')
  assert.match(run.warnings.join(' '), /was still queued and unclaimed when the run stopped/u)
  assert.match(run.warnings.join(' '), /worker-timeout/u)
  assert.match(run.warnings.join(' '), /preserved/u)
  const record = (await run.rt.store.read()).runs['ws\u0000demo'] as { status?: string; progress?: { pending?: unknown[] } }
  assert.deepEqual(record.progress?.pending ?? [], [], 'the released request is not persisted as pending')
  assert.notEqual(record.status, 'waiting-integration', 'the stopped run never persists waiting-integration')
})

test('a running run still waits for a normal queued unclaimed worktree request and its wait tick self-heals the pump', async () => {
  const { run, queueOperations, ensured, complete, waitCalls } = pendingQueueRun()
  const clock = new FakeClock()
  const waiting = queueOperations.suspendOrWait({ clock, async pollWake() { return false } })
  await settle()
  assert.equal(run.pendingOps.length, 1, 'a normal queued worktree request is not released while the run is active')
  assert.equal(waitCalls(), 1, 'the run still waits for the queued worktree request')
  assert.deepEqual(ensured, [], 'nothing is re-armed before the first wait tick')
  await clock.advance(1_000)
  assert.deepEqual(ensured, ['req-unclaimed'],
    'the wait tick self-heals the lost pump for a normal queued worktree request')
  assert.equal(run.pendingOps.length, 1, 'the normal request was not released by the self-heal tick')
  complete('done')
  assert.equal(await waiting, 'continue', 'the terminal worktree request continues the ordinary run loop')
})

test('a stopped run still waits for a claimed worktree request and a queued integrate request', async () => {
  {
    const { run, queueOperations, ensured, complete } = pendingQueueRun({
      request: { status: 'running', attempts: 1 },
    })
    run.stop = { reason: 'worker-timeout', taskId: 'demo/01', message: 'Worker timed out.' }
    const clock = new FakeClock()
    const waiting = queueOperations.suspendOrWait({ clock, async pollWake() { return false } })
    await settle()
    assert.equal(run.pendingOps.length, 1, 'a claimed worktree request is kept')
    assert.deepEqual(ensured, [], 'no request was released')
    complete('done')
    assert.equal(await waiting, 'continue')
    assert.equal(run.pendingOps.length, 1, 'the terminal request is applied by the loop, not released early')
  }
  {
    const { run, queueOperations, ensured, waitCalls } = pendingQueueRun({
      purpose: 'integrate',
      request: { kind: 'integrate' },
    })
    run.stop = { reason: 'soft-stop', message: 'A human requested a soft stop.' }
    const abort = new AbortController()
    run.input.signal = abort.signal
    const clock = new FakeClock()
    const waiting = queueOperations.suspendOrWait({ clock, async pollWake() { return false } })
    await settle()
    assert.equal(run.pendingOps.length, 1, 'a queued integrate request is never released by the stop')
    assert.equal(waitCalls(), 1, 'the run keeps waiting for the integrate request')
    assert.deepEqual(ensured, [], 'the integrate request was not treated as an unclaimed worktree request')
    abort.abort()
    assert.equal(await waiting, 'suspended', 'the caller abort still returns the recoverable suspended state')
  }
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

/** Adapt a real IntegrationQueue to the operations slice the run loop waits on. */
function queueAdapter(queue: IntegrationQueue) {
  return {
    queueRequest: (id: string) => queue.get(id),
    queuePosition: async (id: string) => {
      const position = await queue.position(id)
      return position === undefined ? undefined : { position: position.position, ahead: position.ahead }
    },
    waitQueueRequest: (id: string, signal?: AbortSignal) =>
      queue.wait(id, signal === undefined ? {} : { signal }),
    onQueueProgress: (listener: (request: IntegrationQueueRequest) => void) => queue.onProgress(listener),
    ensureQueueScheduled: async (id: string) => {
      const request = await queue.get(id)
      if (request === undefined) return
      if (request.status !== 'queued' && request.status !== 'running') return
      await queue.ensureScheduled(request.workspace, integrationQueueLane(request.kind))
    },
  }
}

/** Seed one persisted request directly, bypassing submit() so no pump is created for it. */
async function seedQueuedRequest(
  workspace: string,
  patch: Partial<IntegrationQueueRequest> = {},
): Promise<IntegrationQueueRequest> {
  return await new IntegrationQueueStore().run((state) => {
    const at = new Date().toISOString()
    const request: IntegrationQueueRequest = {
      id: 'req-lost-pump',
      kind: 'integrate',
      workspace,
      feature: 'demo',
      task: 'demo/01',
      submitter: 's-seed',
      status: 'queued',
      attempts: 0,
      result: null,
      createdAt: at,
      updatedAt: at,
      ...patch,
    }
    state.workspaces[workspace] = { requests: [request] }
    return request
  })
}

/** A store whose second `run` call (the pump's claim write) fails once. */
class FailOnceClaimStore extends IntegrationQueueStore {
  private calls = 0
  override async run<T>(mutate: (state: IntegrationQueueState) => Promise<T> | T): Promise<T> {
    this.calls += 1
    if (this.calls === 2) throw new Error('injected queue state write failure')
    return await super.run(mutate)
  }
}

test('ensureScheduled picks up a queued request with no live pump, without running it twice', async () => {
  await withQueueHome(async () => {
    const workspace = '/workspace/ensure-scheduled'
    let runs = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const queue = new IntegrationQueue({
      runner: async () => {
        runs += 1
        await gate
        return { status: 'done', result: { outcome: 'passed', message: 'done' } }
      },
    })
    await queue.start()
    const seeded = await seedQueuedRequest(workspace)

    await queue.ensureScheduled(workspace, 'verify')
    await settle()
    assert.equal((await queue.get(seeded.id))?.status, 'queued',
      'a request of another lane does not wake the integration lane')

    await queue.ensureScheduled(workspace, 'integration')
    await waitForStatus(queue, seeded.id, 'running')
    assert.equal(runs, 1, 'the re-armed pump claims the queued request')

    // Idempotent while the pump is alive: no second consumer, no second claim.
    await queue.ensureScheduled(workspace, 'integration')
    await queue.ensureScheduled(workspace, 'integration')
    await settle()
    assert.equal(runs, 1)
    assert.equal((await queue.get(seeded.id))?.attempts, 1)

    release()
    const done = await waitForStatus(queue, seeded.id, 'done')
    assert.equal(done.attempts, 1, 'the request ran exactly once')
    assert.equal(runs, 1)
    await queue.ensureScheduled(workspace, 'integration')
    await settle()
    assert.equal(runs, 1, 'a terminal request is not scheduled again')
    queue.stop()
  })
})

test('the waiting-integration tick self-heals a queued request whose pump is gone', async () => {
  await withQueueHome(async () => {
    const realQueue = new IntegrationQueue({
      runner: async () => ({ status: 'done', result: { outcome: 'passed', message: 'passed' } }),
    })
    await realQueue.start()
    const seeded = await seedQueuedRequest('/ws', { id: 'req-self-heal' })
    const { run, queueOperations } = pendingVerificationRun({
      integration: queueAdapter(realQueue),
      requestId: seeded.id,
    })
    const abort = new AbortController()
    ;(run.input as { signal?: AbortSignal }).signal = abort.signal
    const clock = new FakeClock()
    const waiting = queueOperations.suspendOrWait({ clock, pollWake: async () => false })
    await settle()
    assert.equal((await realQueue.get(seeded.id))?.status, 'queued')
    assert.equal((await realQueue.get(seeded.id))?.attempts, 0,
      'no pump claims the request before the wait tick')

    await clock.advance(1_000)
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>((resolve) => {
      timeoutHandle = setTimeout(() => resolve('timeout'), 2_000)
    })
    const outcome = await Promise.race([waiting, timeout])
    clearTimeout(timeoutHandle)
    if (outcome === 'timeout') {
      abort.abort()
      await waiting
    }
    assert.equal(outcome, 'continue', 'the tick re-armed the lane consumer and the request went terminal')
    const settled = await realQueue.get(seeded.id)
    assert.equal(settled?.status, 'done')
    assert.equal(settled?.attempts, 1, 'the self-healed request was claimed exactly once')
    realQueue.stop()
  })
})

test('a pump exception is logged to the bounded data-dir log and ensureScheduled re-arms the consumer', async () => {
  await withQueueHome(async () => {
    const workspace = '/workspace/pump-exception'
    const warnings: string[] = []
    const queue = new IntegrationQueue({
      store: new FailOnceClaimStore(),
      log: (message) => { warnings.push(message) },
      runner: async () => ({ status: 'done', result: { outcome: 'passed', message: 'done' } }),
    })
    const { request } = await queue.submit({
      kind: 'integrate', workspace, feature: 'demo', task: 'demo/01', submitter: 's-pump-error',
    })
    await waitUntil(
      () => warnings.some(message => message.includes('integration queue consumer')),
      'the failed pump to be reported',
    )
    const failed = await queue.get(request.id)
    assert.equal(failed?.status, 'queued', 'the thrown claim leaves the request queued')
    assert.equal(failed?.attempts, 0)

    let logText = ''
    const deadline = Date.now() + 2_000
    while (Date.now() < deadline) {
      try {
        logText = await readFile(integrationQueueErrorLogPath(), 'utf8')
        if (logText.includes('injected queue state write failure')) break
      } catch {
        // The log is written asynchronously after the failure was reported.
      }
      await new Promise<void>(resolve => setTimeout(resolve, 5))
    }
    assert.match(logText, /integration queue consumer for \/workspace\/pump-exception stopped/u)
    assert.match(logText, /injected queue state write failure/u)

    await queue.ensureScheduled(workspace, 'integration')
    const done = await waitForStatus(queue, request.id, 'done')
    assert.equal(done.attempts, 1, 'the re-armed consumer claimed the request once')
    queue.stop()
  })
})

test('the consumer error log is bounded and keeps the newest record', async () => {
  await withQueueHome(async () => {
    for (let index = 0; index < 40; index += 1) {
      await appendIntegrationQueueErrorLog(`pump failure ${index} ${'x'.repeat(3_000)}`, new Error('boom'))
    }
    const logPath = integrationQueueErrorLogPath()
    const { size } = await stat(logPath)
    assert.ok(size <= INTEGRATION_QUEUE_ERROR_LOG_LIMIT_BYTES,
      `the log stays within ${INTEGRATION_QUEUE_ERROR_LOG_LIMIT_BYTES} bytes (was ${size})`)
    const text = await readFile(logPath, 'utf8')
    assert.match(text, /pump failure 39 /u, 'the newest record is kept')
    assert.equal(text.includes('pump failure 0 '), false, 'the oldest records were trimmed')
  })
})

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
  const stageEntry = activity.find(entry => /→ verifying \(pnpm check\)/.test(entry.text))
  assert.ok(stageEntry, 'the stage entry is recorded')
  assert.equal(stageEntry.kind, 'verify', 'the stage entry carries the queue kind for localization')
  assert.equal(stageEntry.task, 'demo/01', 'the stage entry carries its task')
  assert.equal(stageEntry.detail, 'pnpm check', 'the stage entry carries the stage detail')
  const outputEntry = activity.find(entry => / output: ✓ 512 tests passed/.test(entry.text))
  assert.ok(outputEntry, 'the output entry is recorded')
  assert.equal(outputEntry.task, 'demo/01')
  assert.equal(outputEntry.output, '✓ 512 tests passed', 'the output tail is structured, not only glued into text')
  const positionEntry = activity.find(entry => /is at queue position 2/.test(entry.text))
  assert.ok(positionEntry, 'the queue position entry is recorded')
  assert.equal(positionEntry.task, 'demo/01')
  assert.equal(positionEntry.position, 2)
  assert.equal(positionEntry.ahead, 1)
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


/** One persisted running queue request, the liveness anchor of a lock holder. */
function runningQueueRequest(
  workspace: string,
  id: string,
  kind: 'verify' | 'integrate' | 'worktree',
  task: string,
  heartbeatAt = new Date().toISOString(),
): IntegrationQueueRequest {
  const at = new Date().toISOString()
  return {
    id,
    kind,
    workspace,
    feature: 'demo',
    task,
    submitter: 'lock-test',
    status: 'running',
    attempts: 1,
    result: null,
    createdAt: at,
    updatedAt: at,
    startedAt: at,
    heartbeatAt,
  }
}

/** Wait for a real async condition (file-backed stores resolve off the fake clock). */
async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise<void>(resolve => setTimeout(resolve, 5))
  }
  assert.fail(`timed out waiting for ${label}`)
}

test('a merge waits for the verification read lock: fake-clock order, wait reason and shared reads', async () => {
  await withQueueHome(async () => {
    const workspace = '/workspace/verify-lock-wait'
    await new IntegrationQueueStore().run((state) => {
      state.workspaces[workspace] = {
        requests: [
          runningQueueRequest(workspace, 'req-verify-a', 'verify', 'demo/01'),
          runningQueueRequest(workspace, 'req-verify-b', 'verify', 'demo/03'),
          runningQueueRequest(workspace, 'req-merge', 'integrate', 'demo/02'),
        ],
      }
    })
    const lock = new WorkspaceVerifyLock()
    const clock = new FakeClock()
    const order: string[] = []
    const waits: string[] = []
    const verifyLease = await lock.acquireRead({
      workspace,
      requestId: 'req-verify-a',
      feature: 'demo',
      task: 'demo/01',
      heartbeatTimeoutMs: 60_000,
    })
    order.push('verify-locked')

    let merged = false
    const merge = lock.acquireWrite({
      workspace,
      requestId: 'req-merge',
      feature: 'demo',
      task: 'demo/02',
      heartbeatTimeoutMs: 60_000,
      clock,
      pollIntervalMs: 250,
      onWait: (wait) => { waits.push(wait.reason) },
    }).then((lease) => {
      merged = true
      order.push('merge-locked')
      return lease
    })
    await waitUntil(() => waits.length > 0, 'the merge wait report')
    assert.equal(merged, false, 'the merge never touches dev while a verification reads it')
    assert.deepEqual(waits, ['verify-in-progress'], 'the merge reports its readable wait reason')

    await clock.advance(250)
    await settle()
    assert.equal(merged, false, 'the merge keeps waiting while the verification heartbeat is live')
    await clock.advance(250)
    await settle()
    assert.equal(merged, false)

    // The read lock is shared: a second verification is not queued behind the
    // first one (and the merge still waits for both).
    const secondRead = await lock.acquireRead({
      workspace,
      requestId: 'req-verify-b',
      feature: 'demo',
      task: 'demo/03',
      heartbeatTimeoutMs: 60_000,
    })
    order.push('second-read-locked')
    assert.equal(merged, false)
    const midState = await new VerifyLockStore().read()
    assert.deepEqual(
      (midState.workspaces[workspace]?.readers ?? []).map(holder => holder.requestId).sort(),
      ['req-verify-a', 'req-verify-b'],
      'both verifications hold the shared read lock at once',
    )

    await secondRead.release()
    await verifyLease.release()
    order.push('verify-released')
    await clock.advance(250)
    const mergeLease = await merge
    assert.deepEqual(order, ['verify-locked', 'second-read-locked', 'verify-released', 'merge-locked'],
      'the merge only starts after the verification released the lock')
    assert.deepEqual(waits, ['verify-in-progress'], 'one wait report per distinct reason')
    const finalState = await new VerifyLockStore().read()
    assert.equal(finalState.workspaces[workspace]?.readers.length, 0)
    assert.equal(finalState.workspaces[workspace]?.writer?.requestId, 'req-merge')
    await mergeLease.release()
    assert.equal((await new VerifyLockStore().read()).workspaces[workspace], undefined,
      'releasing the last holder removes the Workspace lock entry')
  })
})

test('a vanished lock holder (Host restart) is reclaimed instead of deadlocking the next merge', async () => {
  await withQueueHome(async () => {
    const workspace = '/workspace/verify-lock-orphan'
    await new IntegrationQueueStore().run((state) => {
      state.workspaces[workspace] = {
        requests: [
          runningQueueRequest(workspace, 'req-merge', 'integrate', 'demo/02'),
          runningQueueRequest(workspace, 'req-merge-2', 'integrate', 'demo/03'),
        ],
      }
    })
    const old = new Date(Date.now() - 60_000).toISOString()
    await new VerifyLockStore().run((state) => {
      state.workspaces[workspace] = {
        readers: [{
          requestId: 'dead-host-verify',
          role: 'verify',
          feature: 'demo',
          task: 'demo/01',
          hostId: 'previous-host',
          acquiredAt: old,
          heartbeatAt: old,
          heartbeatTimeoutMs: 30_000,
        }],
      }
    })
    const lock = new WorkspaceVerifyLock()
    const write = await lock.acquireWrite({
      workspace,
      requestId: 'req-merge',
      feature: 'demo',
      task: 'demo/02',
      heartbeatTimeoutMs: 30_000,
    })
    const reclaimed = await new VerifyLockStore().read()
    assert.deepEqual(reclaimed.workspaces[workspace]?.readers, [],
      'a lock left by the previous Host is reclaimed, not a permanent deadlock')
    assert.equal(reclaimed.workspaces[workspace]?.writer?.requestId, 'req-merge')
    await write.release()

    // A holder of this Host whose queue request vanished is an orphan too.
    await new VerifyLockStore().run((state) => {
      state.workspaces[workspace] = {
        readers: [{
          requestId: 'vanished-request',
          role: 'verify',
          feature: 'demo',
          task: 'demo/01',
          hostId: VERIFY_LOCK_HOST_ID,
          acquiredAt: old,
          heartbeatAt: old,
          heartbeatTimeoutMs: 30_000,
        }],
      }
    })
    const second = await lock.acquireWrite({
      workspace,
      requestId: 'req-merge-2',
      feature: 'demo',
      task: 'demo/03',
      heartbeatTimeoutMs: 30_000,
    })
    assert.equal((await new VerifyLockStore().read()).workspaces[workspace]?.writer?.requestId, 'req-merge-2')
    await second.release()
  })
})

test('a lock held past its heartbeat timeout is judged stalled, not stolen, and surfaces for need_you', async () => {
  await withQueueHome(async () => {
    const workspace = '/workspace/verify-lock-stalled'
    const old = new Date(Date.now() - 60_000).toISOString()
    await new IntegrationQueueStore().run((state) => {
      state.workspaces[workspace] = {
        requests: [
          runningQueueRequest(workspace, 'req-verify-stale', 'verify', 'demo/01', old),
          runningQueueRequest(workspace, 'req-merge', 'integrate', 'demo/02'),
        ],
      }
    })
    await new VerifyLockStore().run((state) => {
      state.workspaces[workspace] = {
        readers: [{
          requestId: 'req-verify-stale',
          role: 'verify',
          feature: 'demo',
          task: 'demo/01',
          hostId: VERIFY_LOCK_HOST_ID,
          acquiredAt: old,
          heartbeatAt: old,
          heartbeatTimeoutMs: 1_000,
        }],
      }
    })
    const lock = new WorkspaceVerifyLock()
    await assert.rejects(
      lock.acquireWrite({
        workspace,
        requestId: 'req-merge',
        feature: 'demo',
        task: 'demo/02',
        heartbeatTimeoutMs: 1_000,
      }),
      (error: unknown) => error instanceof VerifyLockStalledError && /is stalled/u.test(error.message),
      'a stalled holder is reported, not silently reclaimed while its request is still running',
    )
    const locks = await new VerifyLockStore().read()
    assert.equal(locks.workspaces[workspace]?.readers[0]?.requestId, 'req-verify-stale',
      'the stalled lock stays in place for a person to inspect')
    const requests = (await new IntegrationQueueStore().read()).workspaces[workspace]?.requests ?? []
    assert.deepEqual(
      stalledVerifyLockHolders({ locks, requests, workspace }).map(holder => holder.requestId),
      ['req-verify-stale'],
      'the stalled holder is the derived need_you source',
    )
  })
})

test('verify requests for the same (workspace, repo, HEAD) share one command run; a late request joins it with its own result', async () => {
  await withQueueHome(async () => {
    const workspace = '/workspace/verify-shared-head'
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const leaders: string[] = []
    const followers: Array<{ task: string; leaderTask: unknown; leaderId: string }> = []
    const queue = new IntegrationQueue({
      verifyKeyResolver: target => (target.kind === 'verify' ? 'repo-a@head-1' : undefined),
      runner: async (request, _progress, context) => {
        if (context?.sharedVerification === undefined) {
          leaders.push(request.task)
          await gate
          return {
            status: 'done',
            result: {
              outcome: 'passed',
              message: `leader result for ${request.task}`,
              payload: { task: request.task, outcome: 'passed' },
            },
          }
        }
        followers.push({
          task: request.task,
          leaderTask: (context.sharedVerification.result.payload as { task?: string }).task,
          leaderId: context.sharedVerification.leaderId,
        })
        return {
          status: 'done',
          result: {
            outcome: 'passed',
            message: `shared result for ${request.task}`,
            payload: { task: request.task, outcome: 'passed' },
          },
        }
      },
    })
    await queue.start()
    const first = await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/01', submitter: 's-verify-coalesce',
    })
    await waitForStatus(queue, first.request.id, 'running')
    const second = await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/02', submitter: 's-verify-coalesce',
    })
    assert.equal(second.created, true, 'a different ticket still gets its own queue request record')
    assert.notEqual(second.request.id, first.request.id)
    const joined = await queue.get(second.request.id)
    assert.equal(joined?.status, 'running', 'the late request joins the running verification immediately')
    assert.equal(joined?.verifyLeader, first.request.id, 'the follower names the leader it joined')
    assert.equal(joined?.phase, 'waiting')
    assert.deepEqual(leaders, ['demo/01'], 'only the leader runs the verification command')
    assert.deepEqual(followers, [], 'the follower runner waits for the leader terminal result')

    release()
    const [one, two] = await Promise.all([
      waitForStatus(queue, first.request.id, 'done'),
      waitForStatus(queue, second.request.id, 'done'),
    ])
    assert.deepEqual(leaders, ['demo/01'], 'the verification command ran exactly once')
    assert.deepEqual(followers, [{ task: 'demo/02', leaderTask: 'demo/01', leaderId: first.request.id }],
      'the follower runner records its own ticket from the shared leader result')
    assert.equal(one.result?.message, 'leader result for demo/01')
    assert.equal(two.result?.message, 'shared result for demo/02', 'each ticket keeps its own result record')
    assert.equal((two.result?.payload as { task?: string }).task, 'demo/02')
    assert.equal(two.verifyLeader, first.request.id)
    assert.ok(two.finishedAt !== undefined)
    assert.equal(one.attempts, 1)
    assert.equal(two.attempts, 1)
  })
})

test('queued same-key verify requests join the leader when it is claimed', async () => {
  await withQueueHome(async () => {
    const workspace = '/workspace/verify-queued-same-key'
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const leaders: string[] = []
    const followers: string[] = []
    const queue = new IntegrationQueue({
      verifyKeyResolver: target => (target.task === 'demo/00' ? 'other@head-0' : 'repo-a@head-1'),
      runner: async (request, _progress, context) => {
        if (context?.sharedVerification === undefined) {
          leaders.push(request.task)
          if (request.task === 'demo/00') await gate
          return { status: 'done', result: { outcome: 'passed', message: `ran ${request.task}` } }
        }
        followers.push(request.task)
        return { status: 'done', result: { outcome: 'passed', message: `shared ${request.task}` } }
      },
    })
    await queue.start()
    const blocker = await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/00', submitter: 's-queued-followers',
    })
    await waitForStatus(queue, blocker.request.id, 'running')
    const first = await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/01', submitter: 's-queued-followers',
    })
    const second = await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/02', submitter: 's-queued-followers',
    })
    assert.equal((await queue.get(second.request.id))?.status, 'queued',
      'the same-key request waits while another Head is being verified')
    release()
    await waitForStatus(queue, blocker.request.id, 'done')
    const [one, two] = await Promise.all([
      waitForStatus(queue, first.request.id, 'done'),
      waitForStatus(queue, second.request.id, 'done'),
    ])
    assert.deepEqual(leaders, ['demo/00', 'demo/01'], 'the queued same-key request leads the shared run once')
    assert.deepEqual(followers, ['demo/02'])
    assert.equal(one.result?.message, 'ran demo/01')
    assert.equal(two.result?.message, 'shared demo/02')
    assert.equal(two.verifyLeader, first.request.id, 'the queued follower joined at claim time')
  })
})

test('verify requests at different HEADs do not share and a queued request is judged at its claim-time HEAD', async () => {
  await withQueueHome(async () => {
    const workspace = '/workspace/verify-different-head'
    let head = 'head-1'
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const leaders: string[] = []
    const followers: string[] = []
    const queue = new IntegrationQueue({
      verifyKeyResolver: target => (target.kind === 'verify' ? `repo-a@${head}` : undefined),
      runner: async (request, _progress, context) => {
        if (context?.sharedVerification === undefined) {
          leaders.push(`${request.task}:${request.verifyKey ?? ''}`)
          if (request.task === 'demo/01') await gate
          return { status: 'done', result: { outcome: 'passed', message: `ran ${request.task}` } }
        }
        followers.push(request.task)
        return { status: 'done', result: { outcome: 'passed', message: `shared ${request.task}` } }
      },
    })
    await queue.start()
    const first = await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/01', submitter: 's-different-head',
    })
    await waitForStatus(queue, first.request.id, 'running')
    head = 'head-2'
    const second = await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/02', submitter: 's-different-head',
    })
    assert.equal((await queue.get(second.request.id))?.status, 'queued',
      'a request for another HEAD never joins the running verification')
    release()
    const [one, two] = await Promise.all([
      waitForStatus(queue, first.request.id, 'done'),
      waitForStatus(queue, second.request.id, 'done'),
    ])
    assert.deepEqual(followers, [], 'different HEADs never share the result')
    assert.deepEqual(leaders, ['demo/01:repo-a@head-1', 'demo/02:repo-a@head-2'],
      'the queued request was re-judged at the current HEAD when it was claimed')
    assert.equal(one.result?.message, 'ran demo/01')
    assert.equal(two.result?.message, 'ran demo/02')
    assert.equal(two.verifyKey, 'repo-a@head-2')
    assert.equal(two.verifyLeader, undefined)
  })
})

test('a shared verification failure settles every attached ticket as blocked with its own failure result', async () => {
  await withQueueHome(async () => {
    const workspace = '/workspace/verify-shared-failure'
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const leaders: string[] = []
    const followers: string[] = []
    const queue = new IntegrationQueue({
      verifyKeyResolver: target => (target.kind === 'verify' ? 'repo-a@head-fail' : undefined),
      runner: async (request, _progress, context) => {
        if (context?.sharedVerification === undefined) {
          leaders.push(request.task)
          await gate
          return {
            status: 'blocked',
            result: { outcome: 'failed', message: `failed ${request.task}`, payload: { task: request.task, outcome: 'failed' } },
          }
        }
        const shared = context.sharedVerification.result
        followers.push(request.task)
        return {
          status: shared.outcome === 'failed' ? 'blocked' : 'done',
          result: {
            outcome: shared.outcome === 'failed' ? 'failed' : 'passed',
            message: `shared failure recorded for ${request.task}`,
            payload: { task: request.task, outcome: 'failed' },
          },
        }
      },
    })
    await queue.start()
    const first = await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/01', submitter: 's-shared-failure',
    })
    await waitForStatus(queue, first.request.id, 'running')
    const second = await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/02', submitter: 's-shared-failure',
    })
    release()
    const [one, two] = await Promise.all([
      waitForStatus(queue, first.request.id, 'blocked'),
      waitForStatus(queue, second.request.id, 'blocked'),
    ])
    assert.deepEqual(leaders, ['demo/01'])
    assert.deepEqual(followers, ['demo/02'], 'the leader failure is handed to the follower runner')
    assert.equal(one.result?.outcome, 'failed')
    assert.equal(two.result?.outcome, 'failed')
    assert.equal(two.result?.message, 'shared failure recorded for demo/02',
      'each sharing ticket gets its own blocked result record')
  })
})

test('a stopped host requeues a verify follower without its stale leader link', async () => {
  await withQueueHome(async () => {
    const workspace = '/workspace/verify-restart-follower'
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const seen: string[] = []
    const queue = new IntegrationQueue({
      verifyKeyResolver: target => (target.kind === 'verify' ? 'repo-a@head-restart' : undefined),
      runner: async (request, _progress, context) => {
        seen.push(`${request.task}:${context?.sharedVerification === undefined ? 'leader' : 'follower'}`)
        if (request.task === 'demo/01') await gate
        return { status: 'done', result: { outcome: 'passed', message: `ran ${request.task}` } }
      },
    })
    await queue.start()
    const first = await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/01', submitter: 's-restart-follower',
    })
    await waitForStatus(queue, first.request.id, 'running')
    const second = await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/02', submitter: 's-restart-follower',
    })
    assert.equal((await queue.get(second.request.id))?.verifyLeader, first.request.id)
    release()
    await waitForStatus(queue, first.request.id, 'done')
    await waitForStatus(queue, second.request.id, 'done')

    // Simulate a Host restart while a follower is still running: neither the
    // in-memory group nor the follower link survives, so it re-resolves its HEAD
    // and can lead a fresh shared run.
    const store = new IntegrationQueueStore()
    await store.run((state) => {
      const request = state.workspaces[workspace]!.requests.find(candidate => candidate.id === second.request.id)!
      request.status = 'running'
      request.verifyLeader = first.request.id
      request.verifyKey = 'repo-a@head-restart'
      request.result = null
      delete request.finishedAt
    })
    const seenAfterRestart: string[] = []
    const restarted = new IntegrationQueue({
      verifyKeyResolver: target => (target.kind === 'verify' ? 'repo-a@head-restart' : undefined),
      runner: async (request, _progress, context) => {
        seenAfterRestart.push(`${request.task}:${context?.sharedVerification === undefined ? 'leader' : 'follower'}`)
        return { status: 'done', result: { outcome: 'passed', message: `restarted ${request.task}` } }
      },
    })
    await restarted.start()
    const resumed = await waitForStatus(restarted, second.request.id, 'done')
    assert.equal(resumed.attempts, 2, 'the interrupted follower is attempted again after the restart')
    assert.equal(resumed.verifyLeader, undefined, 'the stale leader link is cleared on restart')
    assert.deepEqual(seenAfterRestart, ['demo/02:leader'], 'it leads its own shared run after the restart')
    queue.stop()
    restarted.stop()
    assert.ok(seen.includes('demo/02:follower'))
  })
})

test('the verify lane claims blocked-ticket retries before closeout and stays FIFO within one priority', async () => {
  await withQueueHome(async () => {
    const workspace = '/workspace/verify-priority'
    let nowMs = Date.UTC(2026, 11, 22, 10, 0, 0)
    const seen: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const queue = new IntegrationQueue({
      now: () => nowMs,
      runner: async (request) => {
        seen.push(request.task)
        if (seen.length === 1) await gate
        return { status: 'done', result: { outcome: 'passed', message: `done ${request.task}` } }
      },
    })
    await queue.start()
    const blocker = await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/00', submitter: 's-verify-priority',
    })
    await waitForStatus(queue, blocker.request.id, 'running')

    // Submitted in this order (all while demo/00 runs): closeout, retry,
    // closeout, retry. The retries (P0) must be claimed before the closeouts
    // (P1) even though the first closeout is older, and each level is FIFO.
    nowMs += 1_000
    const closeoutOne = await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/03', submitter: 's-verify-priority', closeout: true,
    })
    nowMs += 1_000
    const retryOne = await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/01', submitter: 's-verify-priority',
    })
    nowMs += 1_000
    const closeoutTwo = await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/04', submitter: 's-verify-priority', closeout: true,
    })
    nowMs += 1_000
    const retryTwo = await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/02', submitter: 's-verify-priority',
    })
    for (const submitted of [closeoutOne, retryOne, closeoutTwo, retryTwo]) {
      assert.equal((await queue.get(submitted.request.id))?.status, 'queued', 'the blocker holds the verify lane')
    }
    assert.deepEqual(await queue.position(retryOne.request.id), { position: 2, ahead: 1, lane: 'verify' },
      'the position follows the same aged-priority claim order')
    assert.deepEqual(await queue.position(closeoutOne.request.id), { position: 4, ahead: 3, lane: 'verify' })

    release()
    for (const submitted of [blocker, closeoutOne, retryOne, closeoutTwo, retryTwo]) {
      await waitForStatus(queue, submitted.request.id, 'done')
    }
    assert.deepEqual(seen, ['demo/00', 'demo/01', 'demo/02', 'demo/03', 'demo/04'],
      'P0 retries are claimed before the earlier P1 closeouts; same-level requests stay FIFO')
    queue.stop()
  })
})

test('a closeout that has not waited a full aging interval stays behind a fresh retry', async () => {
  await withQueueHome(async () => {
    const workspace = '/workspace/verify-aging-boundary'
    let nowMs = Date.UTC(2026, 11, 22, 10, 30, 0)
    const seen: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const queue = new IntegrationQueue({
      now: () => nowMs,
      runner: async (request) => {
        seen.push(request.task)
        if (seen.length === 1) await gate
        return { status: 'done', result: { outcome: 'passed', message: `done ${request.task}` } }
      },
    })
    await queue.start()
    const blocker = await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/00', submitter: 's-verify-aging',
    })
    await waitForStatus(queue, blocker.request.id, 'running')

    nowMs += 1_000
    const closeout = await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/03', submitter: 's-verify-aging', closeout: true,
    })
    const closeoutCreatedAt = nowMs
    // One millisecond short of a full aging interval: the closeout is still P1.
    nowMs = closeoutCreatedAt + VERIFY_AGING_INTERVAL_MS - 1
    const retry = await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/01', submitter: 's-verify-aging',
    })

    release()
    for (const submitted of [blocker, closeout, retry]) {
      await waitForStatus(queue, submitted.request.id, 'done')
    }
    assert.deepEqual(seen, ['demo/00', 'demo/01', 'demo/03'],
      'below the aging interval the closeout is still P1 and the fresh P0 retry is claimed first')
    queue.stop()
  })
})

test('waiting-time aging lets a long-waiting closeout rise above a fresh retry on a fake clock', async () => {
  await withQueueHome(async () => {
    const workspace = '/workspace/verify-aging'
    let nowMs = Date.UTC(2026, 11, 22, 11, 0, 0)
    const seen: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const queue = new IntegrationQueue({
      now: () => nowMs,
      runner: async (request) => {
        seen.push(request.task)
        if (seen.length === 1) await gate
        return { status: 'done', result: { outcome: 'passed', message: `done ${request.task}` } }
      },
    })
    await queue.start()
    const blocker = await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/00', submitter: 's-verify-aging',
    })
    await waitForStatus(queue, blocker.request.id, 'running')

    nowMs += 1_000
    const closeout = await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/03', submitter: 's-verify-aging', closeout: true,
    })
    const closeoutCreatedAt = nowMs
    // Exactly one full aging interval later the closeout's effective priority
    // reaches P0; the createdAt FIFO tie-break now puts it before the fresh retry.
    nowMs = closeoutCreatedAt + VERIFY_AGING_INTERVAL_MS
    const retry = await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/01', submitter: 's-verify-aging',
    })

    release()
    for (const submitted of [blocker, closeout, retry]) {
      await waitForStatus(queue, submitted.request.id, 'done')
    }
    assert.deepEqual(seen, ['demo/00', 'demo/03', 'demo/01'],
      'aging lets the long-waiting closeout rise above the fresh retry')
    queue.stop()
  })
})

test('the verify lane priority does not change the integration lane FIFO order', async () => {
  await withQueueHome(async () => {
    const workspace = '/workspace/verify-priority-integration'
    let nowMs = Date.UTC(2026, 11, 22, 11, 30, 0)
    const integrationSeen: string[] = []
    const verifySeen: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const queue = new IntegrationQueue({
      now: () => nowMs,
      runner: async (request) => {
        if (request.kind === 'verify') verifySeen.push(request.task)
        else {
          integrationSeen.push(`${request.kind}:${request.task}`)
          if (integrationSeen.length === 1) await gate
        }
        return { status: 'done', result: { outcome: 'passed', message: `done ${request.task}` } }
      },
    })
    await queue.start()
    const first = await queue.submit({
      kind: 'worktree', workspace, feature: 'demo', task: 'demo/01', submitter: 's-lane-order',
    })
    await waitForStatus(queue, first.request.id, 'running')

    // Both verify priorities are submitted while the integration lane is busy.
    await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/08', submitter: 's-lane-order', closeout: true,
    })
    await queue.submit({
      kind: 'verify', workspace, feature: 'demo', task: 'demo/09', submitter: 's-lane-order',
    })
    nowMs += 1_000
    const second = await queue.submit({
      kind: 'integrate', workspace, feature: 'demo', task: 'demo/02', submitter: 's-lane-order',
    })
    const third = await queue.submit({
      kind: 'worktree', workspace, feature: 'demo', task: 'demo/03', submitter: 's-lane-order',
    })
    const fourth = await queue.submit({
      kind: 'integrate', workspace, feature: 'demo', task: 'demo/04', submitter: 's-lane-order',
    })
    release()
    for (const submitted of [first, second, third, fourth]) {
      await waitForStatus(queue, submitted.request.id, 'done')
    }
    assert.deepEqual(integrationSeen,
      ['worktree:demo/01', 'integrate:demo/02', 'worktree:demo/03', 'integrate:demo/04'],
      'the integration lane keeps its strict submission-order FIFO regardless of verify priorities')
    assert.deepEqual([...verifySeen].sort(), ['demo/08', 'demo/09'], 'the verify lane still drains its own queued requests')
    queue.stop()
  })
})

test('an integrate failure stops the run after one request instead of requeueing the review ticket', async () => {
  const { run, queueOperations, submitted } = reviewedIntegrationRun({ autoFail: true })

  assert.equal(await queueOperations.integrateReviewed(), true, 'the reviewed Task starts its integration')
  assert.equal(submitted.length, 1)
  assert.equal(run.stop?.reason, 'integration-failed')
  assert.equal(run.stop?.taskId, 'demo/01')
  assert.match(run.stop?.message ?? '', /Task demo\/01 integration could not run: dirty-task-worktree/u)
  assert.match(run.stop?.message ?? '', /leftover\.txt/u)
  assert.equal(run.taskResults.get('demo/01')?.outcome, 'integration-error')
  assert.deepEqual(run.stoppedTaskIds, ['demo/01'])
  assert.equal(run.integrationDue.has('demo/01'), false,
    'submitting the integration consumed the one-shot integrationDue entitlement')

  assert.equal(await queueOperations.integrateReviewed(), false,
    'the failed integration must not be requeued through integrationDue while run.stop exists')
  assert.equal(submitted.length, 1, 'exactly one integrate request was sent')
  assert.equal(await queueOperations.integrateReviewed(), false)
  assert.equal(submitted.length, 1, 'no tight loop of repeated integrate requests')
})

test('a queued integrate that ends failed sets run.stop and is never resubmitted from the same review ticket', async () => {
  const { run, queueOperations, submitted, failRequest } = reviewedIntegrationRun()

  assert.equal(await queueOperations.integrateReviewed(), true)
  assert.equal(submitted.length, 1)
  assert.equal(run.stop, undefined, 'a running integration has not failed yet')
  assert.equal(run.pendingOps.length, 1)
  assert.equal(run.integrationDue.has('demo/01'), false, 'the submission already consumed the entitlement')

  failRequest('req-1')
  assert.equal(await queueOperations.applyPendingResults(), true, 'the terminal failed request is reaped')
  assert.equal(run.pendingOps.length, 0)
  const failedStop = run.stop as StopState | undefined
  assert.equal(failedStop?.reason, 'integration-failed')
  assert.match(failedStop?.message ?? '', /dirty-task-worktree/u)

  assert.equal(await queueOperations.integrateReviewed(), false)
  assert.equal(submitted.length, 1, 'the same review ticket is not requeued after the failed request')
})

test('a Worker that finished before a soft stop is still integrated once, then the stop blocks new integrations', async () => {
  const { run, queueOperations, submitted, failRequest } = reviewedIntegrationRun()
  run.stop = { reason: 'soft-stop', message: 'A human requested a soft stop.' }

  assert.equal(await queueOperations.integrateReviewed(), true,
    'the reviewed result of the allowed-to-finish Worker is integrated')
  assert.equal(submitted.length, 1)
  assert.equal(run.integrationDue.has('demo/01'), false, 'the one-shot entitlement is spent')

  failRequest('req-1')
  assert.equal(await queueOperations.applyPendingResults(), true)
  assert.equal(run.stop?.reason, 'soft-stop', 'the first recorded stop reason is kept')

  assert.equal(await queueOperations.integrateReviewed(), false,
    'the consumed entitlement cannot bypass the soft-stop filter again')
  assert.equal(submitted.length, 1)
})

test('a review ticket is not integrated after an unrelated run.stop without an integrationDue entitlement', async () => {
  const { run, queueOperations, submitted } = reviewedIntegrationRun()
  run.integrationDue.clear()
  run.stop = { reason: 'soft-stop', message: 'A human requested a soft stop.' }

  assert.equal(await queueOperations.integrateReviewed(), false)
  assert.equal(submitted.length, 0)
})
