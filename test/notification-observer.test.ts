import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createMemoryConversationDirectory } from '../src/conversation-directory.js'
import { finalReviewStateKey } from '../src/final-review.js'
import type { FinalReviewRecord } from '../src/final-review.js'
import { detectNotificationEvents } from '../src/notification-events.js'
import type { NotificationBatchAdvanceState, NotificationTicketViewLike } from '../src/notification-events.js'
import {
  createNotificationObserver,
  installNotificationObserver,
  notifyBatchAdvanced,
  notifyFeatureChanged,
} from '../src/notification-observer.js'
import type { NotificationObserver, NotificationOrchestratorFailureRow } from '../src/notification-observer.js'
import { createNotificationPolicy } from '../src/notification-policy.js'
import type { NotificationPolicyTickResult } from '../src/notification-policy.js'
import { createNotificationSender } from '../src/notification-send.js'
import type { NotifyTransport, NotifyTransportMessage } from '../src/notification-transport.js'
import { NotificationStore, setWorkspaceSwitch, subscribe } from '../src/notification-store.js'
import { createNotifyOperations } from '../src/notify-operations.js'
import { workspaceRunStateKey } from '../src/workspace-run.js'
import type { WorkspaceRunRecord } from '../src/workspace-run.js'
import type { WorkspaceState } from '../src/workspace-store.js'

const SESSION = 'observer-main'
const CHAT = 'oc_observer_chat'
const THREAD = 'om_observer_thread'
const FEATURE = 'demo'
const NOW = Date.parse('2026-12-21T12:00:00.000Z')
const MINUTE = 60_000

function ticketView(overrides: Partial<NotificationTicketViewLike> = {}): NotificationTicketViewLike {
  return {
    id: '01-first',
    title: 'First ticket',
    execution: 'done',
    file: `.scratch/${FEATURE}/issues/01-first.md`,
    ...overrides,
  }
}

function runRecord(workspace: string, overrides: Partial<WorkspaceRunRecord> = {}): WorkspaceRunRecord {
  return {
    workspace,
    feature: FEATURE,
    planningSessionId: 'planning-main',
    status: 'completed',
    startedAt: '2026-12-21T11:00:00.000Z',
    updatedAt: '2026-12-21T11:30:00.000Z',
    maxConcurrent: 2,
    tasks: {},
    ...overrides,
  }
}

function reviewRecord(workspace: string, overrides: Partial<FinalReviewRecord> = {}): FinalReviewRecord {
  return {
    workspace,
    feature: FEATURE,
    reviewer: 'main-controller',
    reviewerKind: 'main-controller',
    verdict: 'pass',
    summary: 'the feature meets the spec',
    findings: [],
    findingTaskIds: [],
    reviewedTaskIds: ['01-first'],
    cycle: 1,
    recordedAt: '2026-12-21T11:20:00.000Z',
    file: `.scratch/${FEATURE}/reviews/main-controller.md`,
    referenceTaskId: '01-first',
    requestFingerprint: 'fingerprint-1',
    ...overrides,
  }
}

interface Harness {
  root: string
  workspace: string
  store: NotificationStore
  observer: NotificationObserver
  /** Build a fresh observer over the same durable state (a simulated Host restart). */
  restart: () => NotificationObserver
  tickets: NotificationTicketViewLike[]
  runs: Record<string, WorkspaceRunRecord>
  reviews: Record<string, FinalReviewRecord>
  failures: NotificationOrchestratorFailureRow[]
  sent: NotifyTransportMessage[]
  warnings: string[]
  setNow: (milliseconds: number) => void
  tick: (milliseconds?: number) => Promise<NotificationPolicyTickResult>
  subscribe: () => Promise<void>
  close: () => Promise<void>
}

async function harness(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'notification-observer-'))
  const workspace = join(root, 'workspace')
  await mkdir(join(workspace, '.scratch', FEATURE, 'issues'), { recursive: true })
  const directory = createMemoryConversationDirectory([{
    conversation: { chatId: CHAT, threadId: THREAD },
    sessionId: SESSION,
  }])
  const store = new NotificationStore(join(root, 'notifications.json'))
  let clock = NOW
  const sent: NotifyTransportMessage[] = []
  const warnings: string[] = []
  const transport: NotifyTransport = {
    name: 'recording',
    async send(message) {
      sent.push(message)
      return { delivered: true }
    },
  }
  const operations = createNotifyOperations({ store, directory, language: 'en', now: () => clock })
  const sender = createNotificationSender({
    store,
    operations,
    transport,
    language: 'en',
    warn: message => warnings.push(message),
  })
  const policy = createNotificationPolicy({
    store,
    operations,
    sender,
    now: () => clock,
    warn: message => warnings.push(message),
  })

  const h: Harness = {
    root,
    workspace,
    store,
    observer: undefined as unknown as NotificationObserver,
    restart: () => undefined as unknown as NotificationObserver,
    tickets: [ticketView()],
    runs: { [workspaceRunStateKey(workspace, FEATURE)]: runRecord(workspace) },
    reviews: { [finalReviewStateKey(workspace, FEATURE)]: reviewRecord(workspace) },
    failures: [],
    sent,
    warnings,
    setNow: (milliseconds) => {
      clock = milliseconds
    },
    tick: async (milliseconds) => await policy.tick({ now: milliseconds ?? clock }),
    subscribe: async () => {
      await store.run((state) => {
        setWorkspaceSwitch(state, { workspace, enabled: true, chatId: CHAT, threadId: THREAD })
        subscribe(state, { chatId: CHAT, threadId: THREAD, workspace, feature: FEATURE, by: 'human', at: new Date(NOW).toISOString() })
      })
    },
    close: async () => {
      await rm(root, { recursive: true, force: true })
    },
  }

  const makeObserver = (): NotificationObserver => createNotificationObserver({
    tasks: {
      async listForProjection() {
        return { tasks: h.tickets }
      },
    },
    runs: {
      async read() {
        return { version: 1, sessions: {}, runs: h.runs, leases: {} }
      },
    },
    reviews: {
      async read() {
        return { version: 1, reviews: h.reviews }
      },
    },
    workspaces: {
      async read() {
        return {
          version: 1,
          workspaces: {
            [workspace]: {
              root: workspace,
              title: 'Observer Workspace',
              initEligible: true,
              origin: 'created',
              createdAt: '2026-12-21T10:00:00.000Z',
              updatedAt: '2026-12-21T10:00:00.000Z',
            },
          },
        } satisfies WorkspaceState
      },
    },
    notifications: store,
    policy,
    failures: async () => h.failures,
    warn: message => warnings.push(message),
  })
  h.observer = makeObserver()
  h.restart = makeObserver
  return h
}

test('buildObservation assembles tickets, run, review and the orchestrator failure record', async () => {
  const h = await harness()
  try {
    h.tickets = [ticketView({
      execution: 'blocked',
      blockedCause: 'verification-failed',
      executionEntries: [
        { execution: 1, status: 'done', reference: 'integration:01-first' },
        { execution: 2, status: 'blocked', reference: 'verification:01-first', summary: 'verification failed' },
        { execution: 3, status: 'blocked', reference: 'verification:01-first', summary: 'verification failed again' },
      ],
    })]
    h.failures = [{
      workspace: h.workspace,
      feature: FEATURE,
      kind: 'model-error',
      message: 'the orchestrator crashed',
      at: '2026-12-21T11:40:00.000Z',
      grantId: 'grant-1',
      orchestrator: 'orch-1',
    }]

    const observation = await h.observer.buildObservation(h.workspace, FEATURE)

    assert.equal(observation.workspace, h.workspace)
    assert.equal(observation.feature, FEATURE)
    assert.equal(observation.tickets.length, 1)
    assert.equal(observation.tickets[0].id, '01-first')
    assert.equal(observation.tickets[0].title, 'First ticket')
    assert.equal(observation.tickets[0].execution, 'blocked')
    assert.equal(observation.tickets[0].blockedCause, 'verification-failed')
    assert.equal(observation.tickets[0].verificationFailures, 2)
    assert.equal(observation.tickets[0].verificationFailureSince, 2)
    assert.equal(observation.tickets[0].lastExecution, 3)
    assert.equal(observation.tickets[0].file, `.scratch/${FEATURE}/issues/01-first.md`)

    assert.equal(observation.run?.status, 'completed')
    assert.equal(observation.run?.updatedAt, '2026-12-21T11:30:00.000Z')
    assert.equal(observation.review?.verdict, 'pass')
    assert.equal(observation.review?.cycle, 1)
    assert.deepEqual(observation.review?.reviewedTaskIds, ['01-first'])
    assert.deepEqual(observation.orchestratorFailure, {
      kind: 'model-error',
      message: 'the orchestrator crashed',
      at: '2026-12-21T11:40:00.000Z',
      grantId: 'grant-1',
      orchestrator: 'orch-1',
    })

    const kinds = detectNotificationEvents(observation).map(event => event.kind).sort()
    assert.deepEqual(kinds, ['run.failed', 'run.orchestrator-failed'])
  } finally {
    await h.close()
  }
})

test('buildObservation omits facts that do not exist and carries a transient batchAdvance only when supplied', async () => {
  const h = await harness()
  try {
    h.runs = {}
    h.reviews = {}
    const batchAdvance: NotificationBatchAdvanceState = {
      batchId: 'batch-1',
      newlyPassed: [{ workspace: h.workspace, feature: FEATURE, reviewPassedAt: '2026-12-21T11:50:00.000Z' }],
    }
    const plain = await h.observer.buildObservation(h.workspace, FEATURE)
    assert.equal(plain.run, undefined)
    assert.equal(plain.review, undefined)
    assert.equal(plain.orchestratorFailure, undefined)
    assert.equal(plain.batchAdvance, undefined)

    const withBatch = await h.observer.buildObservation(h.workspace, FEATURE, { batchAdvance })
    assert.deepEqual(withBatch.batchAdvance, batchAdvance)
    const events = detectNotificationEvents(withBatch)
    assert.deepEqual(events.map(event => event.kind), ['batch.advanced'])
    assert.equal(events[0].stateVersion, `batch-advanced:batch-1:${FEATURE}@2026-12-21T11:50:00.000Z`)
  } finally {
    await h.close()
  }
})

test('observe submits detected events to the policy and the ten-minute window throttles run.completed', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const first = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(first.events.map(event => event.kind), ['run.completed'])
    assert.deepEqual(first.results.map(result => result.outcome), ['buffered'])
    assert.equal(h.sent.length, 0, 'run.completed waits for the coalescing window')

    const early = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(early.results.map(result => result.outcome), ['buffered'])
    assert.equal(early.results[0].buffered, 0, 'an already pending state version is not buffered again')

    const state = await h.store.read()
    assert.equal(state.pending.length, 1, 'a repeated observation never adds a second pending entry')

    const notYet = await h.tick(NOW + 9 * MINUTE)
    assert.equal(notYet.sent.length, 0, 'the window has not expired yet')
    assert.equal(h.sent.length, 0)
    const due = await h.tick(NOW + 10 * MINUTE)
    assert.equal(due.sent.length, 1, 'the window expires into one message')
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /overall review cycle 1 passed/u)

    const afterSend = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(afterSend.results.map(result => result.outcome), ['suppressed'])
    assert.equal(h.sent.length, 1, 'the sent state version is not re-sent')
  } finally {
    await h.close()
  }
})

test('an observer-built observation with done + dropped tickets and a pass review is run.completed', async () => {
  // The real progress-notify shape: tickets 01-05 and 07-12 are done, 06 is
  // dropped, and overall review cycle 7 passed over the eleven done ids.
  const h = await harness()
  try {
    await h.subscribe()
    const doneIds = ['01', '02', '03', '04', '05', '07', '08', '09', '10', '11', '12']
      .map(number => `${number}-ticket`)
    h.tickets = [
      ...doneIds.map(id => ticketView({ id, execution: 'done' })),
      ticketView({ id: '06-dropped', execution: 'dropped' }),
    ]
    h.reviews[finalReviewStateKey(h.workspace, FEATURE)] = reviewRecord(h.workspace, {
      cycle: 7,
      reviewedTaskIds: doneIds,
    })

    const observation = await h.observer.buildObservation(h.workspace, FEATURE)
    assert.equal(observation.tickets.length, 12, 'the observer still reports the dropped ticket')
    assert.equal(observation.tickets.find(candidate => candidate.id === '06-dropped')?.execution, 'dropped')
    assert.equal(observation.review?.cycle, 7)
    assert.deepEqual(observation.review?.reviewedTaskIds, doneIds)

    const events = detectNotificationEvents(observation)
    assert.deepEqual(events.map(event => event.kind), ['run.completed'])
    assert.equal(events[0].stateVersion, 'completed:review-7')
    assert.equal(events[0].review?.cycle, 7)
    assert.equal(events[0].tickets.length, 11)
    assert.ok(events[0].tickets.every(candidate => candidate.id !== '06-dropped'))

    const observed = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(observed.results.map(result => result.outcome), ['buffered'])
    assert.equal(h.sent.length, 0, 'run.completed still waits for the coalescing window')
    const due = await h.tick(NOW + 10 * MINUTE)
    assert.equal(due.sent.length, 1)
    assert.match(h.sent[0].text, /all 11 tickets of this feature are done and overall review cycle 7 passed/u)
    assert.doesNotMatch(h.sent[0].text, /06-dropped/u)
  } finally {
    await h.close()
  }
})

test('the first run silently seeds current state versions; restart stays quiet; a real change is submitted', async () => {
  const h = await harness()
  try {
    await h.subscribe()

    const first = await h.observer.reconcile()
    assert.equal(first.seeded, true)
    assert.equal(first.seededVersions, 1)
    assert.equal(first.submitted, 0)
    assert.equal(h.sent.length, 0, 'the baseline seed sends nothing')
    let state = await h.store.read()
    assert.deepEqual(state.lastSent, {
      [JSON.stringify([CHAT, h.workspace, FEATURE, 'run.completed'])]: 'completed:review-1',
    })
    assert.equal(state.pending.length, 0)

    // A Host restart re-reads the same durable state: the baseline is not new.
    const restarted = h.restart()
    const again = await restarted.reconcile()
    assert.equal(again.seeded, false)
    assert.equal(again.submitted, 0)
    assert.equal(again.seededVersions, 0)
    assert.equal(h.sent.length, 0)

    // A real change (a new overall-review cycle) is submitted on the next reconcile.
    h.reviews[finalReviewStateKey(h.workspace, FEATURE)] = reviewRecord(h.workspace, { cycle: 2 })
    const changed = await restarted.reconcile()
    assert.equal(changed.seeded, false)
    assert.equal(changed.submitted, 1)
    assert.deepEqual(changed.results.map(result => result.outcome), ['buffered'])
    assert.equal(h.sent.length, 0, 'the changed completion still waits for the coalescing window')

    state = await h.store.read()
    assert.equal(state.pending.length, 1)
    assert.equal(state.pending[0].eventKind, 'run.completed')
    assert.equal(state.pending[0].stateVersion, 'completed:review-2')
  } finally {
    await h.close()
  }
})

test('unsubscribed features never send, and the seed records no lastSent entry for them', async () => {
  const h = await harness()
  try {
    const seeded = await h.observer.reconcile()
    assert.equal(seeded.seeded, true)
    assert.equal(seeded.seededVersions, 0, 'no target means no state version is marked seen')
    assert.equal(h.sent.length, 0)
    assert.deepEqual((await h.store.read()).lastSent, {})

    const observed = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(observed.events.map(event => event.kind), ['run.completed'])
    assert.deepEqual(observed.results.map(result => result.outcome), ['suppressed'])
    assert.equal(observed.results[0].reason, 'no conversation subscribed to this feature')
    assert.equal(h.sent.length, 0)
  } finally {
    await h.close()
  }
})

test('batch.advanced is built from the transient newlyPassed and a repeated report does not resend', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    h.runs = {}
    h.reviews = {}
    const newlyPassed = [{
      workspace: h.workspace,
      feature: FEATURE,
      reviewPassedAt: '2026-12-21T11:50:00.000Z',
    }]
    const first = await h.observer.observeBatchAdvance({ batchId: 'batch-1', newlyPassed })
    assert.equal(first.length, 1)
    assert.deepEqual(first[0].events.map(event => event.kind), ['batch.advanced'])
    assert.equal(first[0].events[0].stateVersion, `batch-advanced:batch-1:${FEATURE}@2026-12-21T11:50:00.000Z`)
    assert.deepEqual(first[0].results.map(result => result.outcome), ['buffered'])

    // A duplicate advance reports an empty newlyPassed list: no event, no send.
    const repeated = await h.observer.observeBatchAdvance({ batchId: 'batch-1', newlyPassed: [] })
    assert.deepEqual(repeated, [])

    const due = await h.tick(NOW + 10 * MINUTE)
    assert.equal(due.sent.length, 1)
    assert.equal(h.sent.length, 1)

    // Even the same transient list replayed cannot pass the state-version dedupe.
    const replay = await h.observer.observeBatchAdvance({ batchId: 'batch-1', newlyPassed })
    assert.deepEqual(replay[0].results.map(result => result.outcome), ['suppressed'])
    assert.equal(h.sent.length, 1)
  } finally {
    await h.close()
  }
})

test('needs-human observation is submitted immediately, and the same state is suppressed', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    h.tickets = [ticketView({
      execution: 'blocked',
      executionEntries: [{ execution: 4, status: 'blocked', summary: 'the Worker stopped blocked' }],
    })]
    h.reviews = {}
    const first = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(first.events.map(event => event.kind), ['run.needs-human'])
    assert.equal(first.results[0].outcome, 'sent')
    assert.equal(h.sent.length, 1)

    const second = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(second.results.map(result => result.outcome), ['suppressed'])
    assert.equal(h.sent.length, 1)
  } finally {
    await h.close()
  }
})

test('an observer-built failed ticket is an immediate needs-human reminder with its failure reason', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    h.reviews = {}
    h.runs = {
      [workspaceRunStateKey(h.workspace, FEATURE)]: runRecord(h.workspace, {
        status: 'stopped',
        stopReason: 'no-progressable-work',
        stopMessage: 'ticket 51 failed with an invalid Worker Report and needs a person',
      }),
    }
    const failedWorkerReport = (execution: number, summary: string): NotificationTicketViewLike => ticketView({
      id: 'model-distillation-v2/51',
      title: 'Distil the loop',
      execution: 'failed',
      executionEntries: [{ execution, status: 'failed', summary }],
    })
    h.tickets = [failedWorkerReport(4, 'Invalid structured Report: Worker stopped with reason aborted.')]

    const first = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(first.events.map(event => event.kind), ['run.needs-human'])
    assert.equal(first.events[0].deferred, undefined, 'a failed ticket takes the immediate needs-human path')
    assert.deepEqual(first.events[0].tickets.map(candidate => candidate.id), ['model-distillation-v2/51'])
    assert.equal(first.events[0].stateVersion, 'needs-human:model-distillation-v2/51@failed#4')
    assert.equal(first.results[0].outcome, 'sent')
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /model-distillation-v2\/51/u)
    assert.match(h.sent[0].text, /Invalid structured Report: Worker stopped with reason aborted\./u)

    const again = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(again.results.map(result => result.outcome), ['suppressed'])
    assert.equal(h.sent.length, 1, 'the same failed ticket state is not re-sent')

    h.tickets = [failedWorkerReport(5, 'Worker stopped again')]
    const changed = await h.observer.observe(h.workspace, FEATURE)
    assert.notEqual(changed.events[0].stateVersion, first.events[0].stateVersion)
    assert.equal(changed.results[0].outcome, 'sent')
    assert.equal(h.sent.length, 2)
    assert.match(h.sent[1].text, /Worker stopped again/u)
  } finally {
    await h.close()
  }
})

test('an observer observation of 44 blocked plus 51 failed is one run.needs-human naming both', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    h.reviews = {}
    h.runs = {
      [workspaceRunStateKey(h.workspace, FEATURE)]: runRecord(h.workspace, {
        status: 'stopped',
        stopReason: 'no-progressable-work',
        stopMessage: '44 blocked and 51 failed both need a person',
      }),
    }
    h.tickets = [
      ticketView({
        id: 'model-distillation-v2/44',
        title: 'Blocked worker report',
        execution: 'blocked',
        executionEntries: [{ execution: 1, status: 'blocked', summary: 'the Worker reported blocked' }],
      }),
      ticketView({
        id: 'model-distillation-v2/51',
        title: 'Distil the loop',
        execution: 'failed',
        executionEntries: [{
          execution: 4,
          status: 'failed',
          summary: 'Invalid structured Report: Worker stopped with reason aborted.',
        }],
      }),
    ]

    const observed = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(observed.events.map(event => event.kind), ['run.needs-human'],
      'the blocked and the failed ticket share one event; neither adds a run.failed')
    assert.deepEqual(observed.events[0].tickets.map(candidate => candidate.id), [
      'model-distillation-v2/44',
      'model-distillation-v2/51',
    ])
    assert.equal(observed.results[0].outcome, 'sent')
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /model-distillation-v2\/44/u)
    assert.match(h.sent[0].text, /model-distillation-v2\/51/u)
    assert.match(h.sent[0].text, /Invalid structured Report: Worker stopped with reason aborted\./u)

    const again = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(again.results.map(result => result.outcome), ['suppressed'])
    assert.equal(h.sent.length, 1)
  } finally {
    await h.close()
  }
})

test('a blocked needs-human reminder is not re-sent when its draft set changes', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    h.reviews = {}
    const blocked = ticketView({
      id: '01-first',
      title: 'First ticket',
      execution: 'blocked',
      blockedCause: 'integration-conflict',
      executionEntries: [{ execution: 4, status: 'blocked', summary: 'merge conflict in src/a.ts' }],
    })
    h.tickets = [blocked, ticketView({ id: '02-draft', title: 'Draft follow-up', execution: 'draft' })]
    const first = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(first.events.map(event => event.kind), ['run.needs-human'])
    assert.equal(first.results[0].outcome, 'sent')
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /merge conflict \(integration-conflict\)/u)
    assert.match(h.sent[0].text, /merge conflict in src\/a\.ts/u)
    assert.match(h.sent[0].text, /requeue_integration/u)

    h.tickets = [blocked]
    const finalised = await h.observer.observe(h.workspace, FEATURE)
    assert.equal(finalised.events[0].stateVersion, first.events[0].stateVersion,
      'finalising the draft replays the same blocked state version')
    assert.deepEqual(finalised.results.map(result => result.outcome), ['suppressed'])
    assert.equal(h.sent.length, 1)

    h.tickets = [blocked, ticketView({ id: '03-draft', title: 'New draft', execution: 'draft' })]
    const added = await h.observer.observe(h.workspace, FEATURE)
    assert.equal(added.events[0].stateVersion, first.events[0].stateVersion)
    assert.deepEqual(added.results.map(result => result.outcome), ['suppressed'])
    assert.equal(h.sent.length, 1)

    h.tickets = [{
      ...blocked,
      executionEntries: [
        ...(blocked.executionEntries ?? []),
        { execution: 5, status: 'blocked', summary: 'still in conflict' },
      ],
    }]
    const changed = await h.observer.observe(h.workspace, FEATURE)
    assert.notEqual(changed.events[0].stateVersion, first.events[0].stateVersion,
      'a new execution entry is a different blocked state')
    assert.deepEqual(changed.results.map(result => result.outcome), ['sent'])
    assert.equal(h.sent.length, 2)
  } finally {
    await h.close()
  }
})

test('the installed observer is what the state-transition helpers call, and the disposer removes it', async () => {
  const calls: Array<{ workspace: string; feature: string }> = []
  const batchCalls: Array<{ batchId: string; newlyPassed: readonly unknown[] }> = []
  const observer = {
    async buildObservation() {
      throw new Error('not used')
    },
    async observe(workspace: string, feature: string) {
      calls.push({ workspace, feature })
      return { observation: { workspace, feature, tickets: [] }, events: [], results: [] }
    },
    async observeBatchAdvance(input: { batchId: string; newlyPassed: readonly unknown[] }) {
      batchCalls.push(input)
      return []
    },
    async reconcile() {
      return { seeded: false, seededVersions: 0, submitted: 0, results: [], errors: [] }
    },
  } as unknown as NotificationObserver
  const dispose = installNotificationObserver(observer)
  try {
    notifyFeatureChanged('/workspace/one', 'alpha')
    notifyFeatureChanged('/workspace/two', 'beta')
    await notifyBatchAdvanced({
      batchId: 'batch-1',
      newlyPassed: [{ workspace: '/workspace/one', feature: 'alpha' }],
    })
    assert.deepEqual(calls, [
      { workspace: '/workspace/one', feature: 'alpha' },
      { workspace: '/workspace/two', feature: 'beta' },
    ])
    assert.equal(batchCalls.length, 1)
    assert.equal(batchCalls[0].batchId, 'batch-1')
  } finally {
    dispose()
  }
  notifyFeatureChanged('/workspace/three', 'gamma')
  await notifyBatchAdvanced({
    batchId: 'batch-2',
    newlyPassed: [{ workspace: '/workspace/three', feature: 'gamma' }],
  })
  assert.equal(calls.length, 2, 'after the disposer the transition helpers are inert')
  assert.equal(batchCalls.length, 1)
})

test('observe detects review findings and draft tickets as one deferred needs-human event and dedupes it', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    h.tickets = [
      ticketView({ id: '01-first', execution: 'done' }),
      ticketView({ id: '02-draft', title: 'Draft follow-up', execution: 'draft' }),
    ]
    h.reviews[finalReviewStateKey(h.workspace, FEATURE)] = reviewRecord(h.workspace, {
      verdict: 'findings',
      findings: ['the follow-up is still a draft'],
      cycle: 3,
      reviewedTaskIds: ['01-first'],
    })
    h.runs[workspaceRunStateKey(h.workspace, FEATURE)] = runRecord(h.workspace, {
      status: 'needs-decision',
      stopReason: 'review-findings',
      stopMessage: 'the overall review recorded findings; a human decision is needed',
    })

    const first = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(first.events.map(event => event.kind), ['run.needs-human'])
    assert.equal(first.events[0].deferred, true, 'review findings and drafts use the coalescing window by day')
    assert.equal(first.events[0].review?.verdict, 'findings')
    assert.equal(first.events[0].review?.cycle, 3)
    assert.deepEqual(first.events[0].tickets.map(candidate => candidate.id), ['02-draft'])
    assert.match(first.events[0].stateVersion, /review@findings@cycle-3/u)
    assert.doesNotMatch(first.events[0].stateVersion, /02-draft@draft#0/u,
      'the draft set is context on the findings reminder, not its state version')
    assert.deepEqual(first.results.map(result => result.outcome), ['buffered'])
    assert.equal(h.sent.length, 0, 'the deferred needs-human state uses the coalescing window by day')

    let state = await h.store.read()
    assert.equal(state.pending.length, 1)
    assert.equal(state.pending[0].eventKind, 'run.needs-human')
    assert.equal(state.pending[0].stateVersion, first.events[0].stateVersion)
    assert.equal(state.pending[0].dueAt, new Date(NOW + 10 * MINUTE).toISOString())

    const repeated = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(repeated.results.map(result => result.outcome), ['buffered'])
    assert.equal(repeated.results[0].buffered, 0)
    state = await h.store.read()
    assert.equal(state.pending.length, 1, 'the same deferred needs-human state never buffers twice')

    const due = await h.tick(NOW + 10 * MINUTE)
    assert.equal(due.sent.length, 1)
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /02-draft/u)
    assert.match(h.sent[0].text, /Draft follow-up/u)

    const after = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(after.results.map(result => result.outcome), ['suppressed'])
    assert.equal(h.sent.length, 1, 'the sent state version is not re-sent')
  } finally {
    await h.close()
  }
})

test('review findings and draft tickets wait for the morning digest in quiet hours', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const night = Date.parse('2026-12-21T23:30:00+08:00')
    const morning = Date.parse('2026-12-22T08:00:00+08:00')
    h.setNow(night)
    h.tickets = [
      ticketView({ id: '01-first', execution: 'done' }),
      ticketView({ id: '02-draft', title: 'Draft follow-up', execution: 'draft' }),
    ]
    h.reviews[finalReviewStateKey(h.workspace, FEATURE)] = reviewRecord(h.workspace, {
      verdict: 'findings',
      findings: ['the follow-up is still a draft'],
      cycle: 3,
      reviewedTaskIds: ['01-first'],
    })
    h.runs[workspaceRunStateKey(h.workspace, FEATURE)] = runRecord(h.workspace, {
      status: 'needs-decision',
      stopReason: 'review-findings',
      stopMessage: 'the overall review recorded findings; a human decision is needed',
    })

    const observed = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(observed.events.map(event => event.kind), ['run.needs-human'])
    assert.equal(observed.events[0].deferred, true)
    assert.deepEqual(observed.results.map(result => result.outcome), ['buffered'])
    assert.equal(h.sent.length, 0, 'nothing is sent immediately during quiet hours')

    const waiting = await h.store.read()
    assert.equal(waiting.pending.length, 1)
    assert.ok(waiting.pending.every(entry => entry.reason === 'quiet-hours'))
    assert.equal(waiting.pending[0].dueAt, new Date(morning).toISOString())

    const early = await h.tick(morning - MINUTE)
    assert.equal(early.sent.length, 0)
    assert.equal(early.digests.length, 0)
    assert.equal(h.sent.length, 0, 'nothing goes out before digestAt')

    const due = await h.tick(morning)
    assert.equal(due.digests.length, 1, 'the waiting state goes out as exactly one morning digest')
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /folded into this single digest/u)
    assert.match(h.sent[0].text, /02-draft/u)
    assert.equal((await h.store.read()).pending.length, 0)

    const after = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(after.results.map(result => result.outcome), ['suppressed'])
    assert.equal(h.sent.length, 1, 'the digest sent state version is not re-sent')
  } finally {
    await h.close()
  }
})

test('finalising a draft before the window expires retracts its buffered deferred needs-human notification', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    h.tickets = [
      ticketView({ id: '01-first', execution: 'done' }),
      ticketView({ id: '02-draft', title: 'Draft follow-up', execution: 'draft' }),
    ]
    const first = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(first.events.map(event => event.kind), ['run.needs-human'])
    assert.equal(first.events[0].deferred, true)
    assert.equal((await h.store.read()).pending.length, 1)

    // The human finalises the draft before the ten-minute window is due.
    h.tickets = [
      ticketView({ id: '01-first', execution: 'done' }),
      ticketView({ id: '02-draft', title: 'Draft follow-up', execution: 'pending' }),
    ]
    const after = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(after.events, [], 'a finalised draft no longer produces a needs-human event')
    assert.equal((await h.store.read()).pending.length, 0, 'the buffered snapshot is retracted')

    const due = await h.tick(NOW + 10 * MINUTE)
    assert.equal(due.sent.length, 0)
    assert.equal(h.sent.length, 0, 'the finalised draft notification is never sent')
  } finally {
    await h.close()
  }
})

test('a changed draft replaces its buffered deferred needs-human snapshot with the new version', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    h.tickets = [
      ticketView({ id: '01-first', execution: 'done' }),
      ticketView({ id: '02-draft', title: 'Draft follow-up', execution: 'draft' }),
    ]
    const first = await h.observer.observe(h.workspace, FEATURE)
    const firstVersion = first.events[0].stateVersion

    h.tickets = [
      ticketView({ id: '01-first', execution: 'done' }),
      ticketView({ id: '02-draft', title: 'Draft follow-up (revised)', execution: 'draft' }),
    ]
    const changed = await h.observer.observe(h.workspace, FEATURE)
    assert.equal(changed.events.length, 1)
    assert.notEqual(changed.events[0].stateVersion, firstVersion)
    const pending = (await h.store.read()).pending
    assert.equal(pending.length, 1, 'the stale snapshot is replaced, not kept beside the new one')
    assert.equal(pending[0].stateVersion, changed.events[0].stateVersion)

    const due = await h.tick(NOW + 10 * MINUTE)
    assert.equal(due.sent.length, 1)
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /Draft follow-up \(revised\)/u)
  } finally {
    await h.close()
  }
})
