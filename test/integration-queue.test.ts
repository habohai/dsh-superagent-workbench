import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isIntegrationQueueTerminal } from '../src/integration-queue.js'
import type { IntegrationQueueRequest, IntegrationQueueStatus } from '../src/integration-queue.js'
import { emptyRunProgress } from '../src/workspace-run/plan.js'
import { createIntegrationQueue } from '../src/workspace-run/integration-queue.js'
import { createRunStateHelpers } from '../src/workspace-run/run-state.js'
import type { WorkspaceRunExecution } from '../src/workspace-run/run-state.js'
import type {
  ActiveRunControl,
  SettledDispatch,
  WorkspaceRunTaskPlan,
  WorkspaceRunTaskResult,
} from '../src/workspace-run/contracts.js'
import type { SchedulingWakeClock } from '../src/scheduling-wake.js'
import type { TaskView } from '../src/task-operations.js'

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
  }
  const progress = emptyRunProgress()
  progress.pending = [{ requestId: 'req-1', purpose: 'verify', taskId: task.id }]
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
