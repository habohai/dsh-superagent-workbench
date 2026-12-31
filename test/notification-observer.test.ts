import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createMemoryConversationDirectory } from '../src/conversation-directory.js'
import { finalReviewStateKey } from '../src/final-review.js'
import type { FinalReviewRecord } from '../src/final-review.js'
import { DeliverySummaryStore } from '../src/delivery-notes.js'
import {
  HumanDecisionStore,
  authorizationDecisionInput,
  upsertAuthorizationDecision,
  upsertHumanDecision,
} from '../src/human-decisions.js'
import type { HumanDecisionRequest } from '../src/human-decisions.js'
import { detectNotificationEvents } from '../src/notification-events.js'
import type { NotificationTicketViewLike } from '../src/notification-events.js'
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
import { requestRepair, settleRepairRequest } from '../src/repair-requests.js'
import type { RepairRequest, RepairRequestState } from '../src/repair-requests.js'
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
  decisions: HumanDecisionStore
  deliverySummaries: DeliverySummaryStore
  /** Write one escalated human decision request for the current ticket. */
  escalate: (overrides?: Partial<HumanDecisionRequest>) => Promise<HumanDecisionRequest>
  /** Write one conversation question; it belongs to no ticket. */
  converse: (overrides?: Partial<HumanDecisionRequest>) => Promise<HumanDecisionRequest>
  observer: NotificationObserver
  /** Build a fresh observer over the same durable state (a simulated Host restart). */
  restart: () => NotificationObserver
  tickets: NotificationTicketViewLike[]
  runs: Record<string, WorkspaceRunRecord>
  reviews: Record<string, FinalReviewRecord>
  failures: NotificationOrchestratorFailureRow[]
  /** The durable repair-request ledger the observer reads. */
  repairs: RepairRequestState
  /** Record one major repair request with its written title + four lines. */
  recordRepair: (overrides?: Partial<RepairRequest>) => Promise<RepairRequest>
  /** Settle one recorded repair request as accepted. */
  settleRepair: (requestId: string) => Promise<RepairRequest>
  sent: NotifyTransportMessage[]
  warnings: string[]
  /** Feature names whose tickets were read through listForProjection, in call order. */
  ticketReads: string[]
  /** Retract calls the observer made, in call order, with both keep sets. */
  retracts: Array<{ workspace: string; feature: string; keep: string[]; keepFindings?: string[] }>
  /** What `authorizationDecision` answers, and the language it writes the four lines in. */
  authorization: { needed: boolean; language: 'en' | 'zh' }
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
  const decisions = new HumanDecisionStore(join(root, 'human-decisions.json'))
  const deliverySummaries = new DeliverySummaryStore(join(root, 'delivery-summaries.json'))
  // The Domain Lead's written delivery text; a completion without it is not a
  // deliverable message (human-friendly-notifications/04).
  await deliverySummaries.upsert({
    workspace,
    feature: FEATURE,
    title: '交付完成',
    summary: '把改动交付并验证通过。',
    by: SESSION,
    at: new Date(NOW).toISOString(),
  })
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
  const ticketReads: string[] = []
  const retracts: Array<{ workspace: string; feature: string; keep: string[]; keepFindings?: string[] }> = []
  const basePolicy = createNotificationPolicy({
    store,
    operations,
    sender,
    now: () => clock,
    warn: message => warnings.push(message),
  })
  const policy = {
    ...basePolicy,
    async submitAll(events: Parameters<typeof basePolicy.submitAll>[0]) {
      return await basePolicy.submitAll(events)
    },
    async retractDeferred(input: Parameters<typeof basePolicy.retractDeferred>[0]) {
      retracts.push({
        workspace: input.workspace,
        feature: input.feature,
        keep: [...input.keep],
        ...(input.keepFindings === undefined ? {} : { keepFindings: [...input.keepFindings] }),
      })
      return await basePolicy.retractDeferred(input)
    },
  }

  const h: Harness = {
    root,
    workspace,
    store,
    decisions,
    deliverySummaries,
    escalate: async (overrides = {}) => {
      const task = overrides.task ?? '01-first'
      const outcome = await decisions.run(state => upsertHumanDecision(state, {
        workspace,
        feature: FEATURE,
        task,
        title: overrides.title ?? 'Choose the write scope',
        decide: overrides.decide ?? 'Allow src/outside-scope.ts?',
        whyNow: overrides.whyNow ?? 'The ticket stopped because the write scope is too narrow.',
        recommendation: overrides.recommendation ?? 'Widen the write scope and rerun the ticket.',
        howToReply: overrides.howToReply ?? 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
        source: { kind: 'needs-decision', task },
        details: { execution: 'needs-decision' },
        at: new Date(NOW).toISOString(),
      }))
      return outcome.request
    },
    converse: async (overrides = {}) => {
      const topic = overrides.topic ?? 'open-repair-ticket'
      const outcome = await decisions.run(state => upsertHumanDecision(state, {
        workspace,
        feature: FEATURE,
        topic,
        title: overrides.title ?? 'Open a separate repair ticket?',
        decide: overrides.decide
          ?? 'Should this acceptance fix become its own repair ticket?',
        whyNow: overrides.whyNow
          ?? 'The repair would touch the integration script, outside this feature.',
        recommendation: overrides.recommendation
          ?? 'Open one repair ticket and keep this feature closed.',
        howToReply: overrides.howToReply ?? 'Reply 1 to open it / 2 to skip it / 3 to hold.',
        source: { kind: 'conversation', topic },
        ...(overrides.details === undefined ? {} : { details: overrides.details }),
        at: new Date(NOW).toISOString(),
      }))
      return outcome.request
    },
    observer: undefined as unknown as NotificationObserver,
    restart: () => undefined as unknown as NotificationObserver,
    tickets: [ticketView()],
    runs: { [workspaceRunStateKey(workspace, FEATURE)]: runRecord(workspace) },
    reviews: { [finalReviewStateKey(workspace, FEATURE)]: reviewRecord(workspace) },
    failures: [],
    repairs: { version: 1, requests: {} },
    recordRepair: async (overrides = {}) => {
      const outcome = requestRepair(h.repairs, {
        workspace,
        feature: FEATURE,
        task: '01-first',
        kind: 'authorization',
        risk: 'major',
        phenomenon: 'The requested change moves an authorization boundary (src/private/scope.ts).',
        evidence: '.scratch/demo/issues/01-first.md line 12: TypeError: undefined is not a function',
        suggestion: 'Ask the human before changing the boundary; see superagent_task.',
        human: {
          title: 'Allow the extra write scope',
          decide: 'May this repair touch code outside the ticket write scope?',
          whyNow: 'Without it the rerun is refused again.',
          recommendation: 'Widen this one scope, then let the Domain Lead close it.',
          howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
        },
        actor: { role: 'portfolio-controller', sessionId: 'controller-session' },
        ...overrides,
      })
      return outcome.request
    },
    settleRepair: async (requestId) => {
      const settled = settleRepairRequest(h.repairs, {
        id: requestId,
        status: 'accepted',
        actor: { role: 'workspace-planning', sessionId: 'planning-main' },
        workspaceMainSessionId: 'planning-main',
        resolution: 'Approved after the written request.',
      })
      return settled
    },
    sent,
    warnings,
    ticketReads,
    retracts,
    authorization: { needed: false, language: 'en' },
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
      async listForProjection(input) {
        h.ticketReads.push(input.feature)
        return { tasks: h.tickets }
      },
    },
    authorization: {
      async authorizationDecision(input) {
        if (!h.authorization.needed) return { needed: false }
        const outcome = await h.decisions.run(state => upsertAuthorizationDecision(state, {
          workspace: input.workspace,
          feature: input.feature,
          language: h.authorization.language,
          // The real TaskOperations passes each ready TaskView's id and title;
          // `details.scope` keeps only the id while the card names the title.
          ready: h.tickets.map(ticket => ({ id: ticket.id, title: ticket.title })),
          at: new Date(clock).toISOString(),
        }))
        return { needed: true, request: outcome.request }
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
    decisions,
    repairRequests: {
      async read() {
        return h.repairs
      },
    },
    deliverySummaries,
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
        { execution: 2, status: 'blocked', summary: 'verification failed' },
        { execution: 3, status: 'blocked', summary: 'verification failed again' },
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
    assert.deepEqual(kinds, ['run.orchestrator-failed'],
      'a blocked ticket and a verification streak are Domain-Lead-owned; only the orchestrator failure notifies')
  } finally {
    await h.close()
  }
})

test('buildObservation omits facts that do not exist', async () => {
  const h = await harness()
  try {
    h.runs = {}
    h.reviews = {}
    const plain = await h.observer.buildObservation(h.workspace, FEATURE)
    assert.equal(plain.run, undefined)
    assert.equal(plain.review, undefined)
    assert.equal(plain.orchestratorFailure, undefined)
    assert.deepEqual(detectNotificationEvents(plain), [])
  } finally {
    await h.close()
  }
})

test('observe submits a detected delivery at once and dedupes the state version', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const first = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(first.events.map(event => event.kind), ['run.completed'])
    assert.deepEqual(first.results.map(result => result.outcome), ['sent'])
    assert.equal(h.sent.length, 1, 'a delivery result is one message, not a window')
    assert.equal((await h.store.read()).pending.length, 0)

    const early = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(early.results.map(result => result.outcome), ['suppressed'])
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
    assert.deepEqual(events[0].tickets, [], 'a delivery result names no ticket')
    assert.deepEqual(events[0].delivery, { title: '交付完成', summary: '把改动交付并验证通过。' })

    const observed = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(observed.results.map(result => result.outcome), ['sent'])
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /^## 交付完成$/mu)
    assert.doesNotMatch(h.sent[0].text, /06-dropped|01-ticket|\.scratch\//u,
      'the delivery text never names a ticket or an internal path')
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
    assert.deepEqual(changed.results.map(result => result.outcome), ['sent'])
    assert.equal(h.sent.length, 1, 'a new delivery is one message of its own')

    state = await h.store.read()
    assert.equal(state.pending.length, 0)
    assert.equal(state.lastSent[JSON.stringify([CHAT, h.workspace, FEATURE, 'run.completed'])],
      'completed:review-2')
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

test('an escalated needs-decision request is sent immediately, and the same version is suppressed', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    h.tickets = [ticketView({
      execution: 'needs-decision',
      executionEntries: [{ execution: 4, status: 'needs-decision', summary: 'the change needs src/outside-scope.ts' }],
    })]
    h.reviews = {}
    h.runs = {}

    // The Worker-reported needs-decision ticket alone is silent.
    const silent = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(silent.events, [], 'a needs-decision report the DL handles itself is not a human message')
    assert.equal(h.sent.length, 0)

    const request = await h.escalate()
    const first = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(first.events.map(event => event.kind), ['run.needs-human'])
    assert.equal(first.events[0].deferred, undefined, 'an escalated request takes the immediate path')
    assert.equal(first.events[0].stateVersion, `needs-human:${request.id}@v1`)
    assert.equal(first.results[0].outcome, 'sent')
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /Choose the write scope/u)
    assert.match(h.sent[0].text, /Allow src\/outside-scope\.ts\?/u)
    assert.equal(h.sent[0].text.includes('the change needs src/outside-scope.ts'), false,
      'the Worker summary is not part of the human message')

    const second = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(second.results.map(result => result.outcome), ['suppressed'])
    assert.equal(h.sent.length, 1, 'the same request version is not re-sent')
  } finally {
    await h.close()
  }
})

test('a conversation question is sent once without any needs-decision ticket', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    h.reviews = {}
    h.runs = {}
    const ticketsBefore = h.tickets

    // A plain conversation question without the explicit entry is invisible:
    // only the written request can notify.
    const silent = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(silent.events, [])
    assert.equal(h.sent.length, 0)

    const request = await h.converse()
    assert.equal(request.task, undefined)
    assert.equal(request.source.kind, 'conversation')
    const first = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(first.events.map(event => event.kind), ['run.needs-human'])
    assert.equal(first.events[0].stateVersion, `needs-human:${request.id}@v1`)
    assert.equal(first.events[0].humanDecision?.sourceKind, 'conversation')
    assert.equal(first.events[0].humanDecision?.task, undefined)
    assert.equal(first.results[0].outcome, 'sent')
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /Open a separate repair ticket\?/u)
    assert.equal(h.sent[0].text.includes('01-first'), false, 'no ticket id appears in the question body')

    const replay = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(replay.results.map(result => result.outcome), ['suppressed'])
    assert.equal(h.sent.length, 1, 'the same request version is not re-sent')

    const updated = await h.converse({
      recommendation: 'Open two repair tickets, one per failing check.',
    })
    assert.equal(updated.id, request.id, 'the same topic keeps the request id')
    assert.equal(updated.version, 2)
    const next = await h.observer.observe(h.workspace, FEATURE)
    assert.equal(next.events[0].stateVersion, `needs-human:${request.id}@v2`)
    assert.deepEqual(next.results.map(result => result.outcome), ['sent'])
    assert.equal(h.sent.length, 2, 'a new written version notifies exactly once more')
    assert.deepEqual(h.tickets, ticketsBefore, 'no ticket state was changed by the question')
  } finally {
    await h.close()
  }
})

test('an observer-built blocked ticket produces no notification', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    h.reviews = {}
    h.runs = {}
    h.tickets = [ticketView({
      id: '44-blocked',
      execution: 'blocked',
      blockedCause: 'integration-conflict',
      executionEntries: [{ execution: 4, status: 'blocked', summary: 'merge conflict in src/a.ts' }],
    })]
    const observed = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(observed.events, [], 'a blocked ticket is the Domain Lead decision')
    assert.deepEqual(observed.results, [])
    assert.equal(h.sent.length, 0)
    assert.equal((await h.store.read()).pending.length, 0)
  } finally {
    await h.close()
  }
})

test('an observer-built failed Worker report produces only the run-stop milestone, not a ticket alarm', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    h.reviews = {}
    h.runs = {
      [workspaceRunStateKey(h.workspace, FEATURE)]: runRecord(h.workspace, {
        status: 'stopped',
        stopReason: 'no-progressable-work',
        stopMessage: 'ticket 51 failed with an invalid Worker Report',
      }),
    }
    h.tickets = [ticketView({
      id: 'model-distillation-v2/51',
      title: 'Distil the loop',
      execution: 'failed',
      executionEntries: [{ execution: 4, status: 'failed', summary: 'Invalid structured Report: Worker stopped with reason aborted.' }],
    })]
    const observed = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(observed.events.map(event => event.kind), ['run.lifecycle'],
      'a failed Worker report is the Domain Lead retry decision; only the run stop is a key milestone')
    assert.equal(observed.events[0].lifecycle?.phase, 'stopped')
    assert.equal(observed.events[0].lifecycle?.stopReason, 'no-progressable-work')
    assert.deepEqual(observed.events[0].tickets, [])
    assert.equal(observed.results[0].outcome, 'sent')
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /What happened:/u)
    assert.doesNotMatch(h.sent[0].text, /model-distillation-v2\/51/u,
      'no ticket id leaks into the milestone')
  } finally {
    await h.close()
  }
})

test('an observer observation of 44 blocked plus 51 failed sends one run-stop milestone, not ticket alarms', async () => {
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
        executionEntries: [{ execution: 4, status: 'failed', summary: 'Invalid structured Report: Worker stopped with reason aborted.' }],
      }),
    ]
    const observed = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(observed.events.map(event => event.kind), ['run.lifecycle'])
    assert.equal(observed.events.length, 1, 'one interrupt for the run, never one per ticket')
    assert.deepEqual(observed.results.map(result => result.outcome), ['sent'])
    assert.equal(h.sent.length, 1, 'the host stays silent about the Domain-Lead-owned tickets themselves')
    assert.doesNotMatch(h.sent[0].text, /model-distillation-v2\/44|model-distillation-v2\/51/u)
  } finally {
    await h.close()
  }
})

test('a decision reminder is not re-sent when its draft set changes; a new version is sent once', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    h.reviews = {}
    h.runs = {}
    const needsDecision = ticketView({
      id: '01-first',
      title: 'First ticket',
      execution: 'needs-decision',
      executionEntries: [{ execution: 4, status: 'needs-decision', summary: 'the change needs src/outside-scope.ts' }],
    })
    h.tickets = [needsDecision, ticketView({ id: '02-draft', title: 'Draft follow-up', execution: 'draft' })]
    const request = await h.escalate()
    const first = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(first.events.map(event => event.kind), ['run.needs-human'])
    assert.equal(first.results[0].outcome, 'sent')
    assert.equal(h.sent.length, 1)

    h.tickets = [needsDecision]
    const finalised = await h.observer.observe(h.workspace, FEATURE)
    assert.equal(finalised.events[0].stateVersion, first.events[0].stateVersion,
      'finalising an unrelated draft replays the same request version')
    assert.deepEqual(finalised.results.map(result => result.outcome), ['suppressed'])
    assert.equal(h.sent.length, 1)

    h.tickets = [needsDecision, ticketView({ id: '03-draft', title: 'New draft', execution: 'draft' })]
    const added = await h.observer.observe(h.workspace, FEATURE)
    assert.equal(added.events[0].stateVersion, first.events[0].stateVersion)
    assert.deepEqual(added.results.map(result => result.outcome), ['suppressed'])
    assert.equal(h.sent.length, 1)

    // The Domain Lead did not rewrite its own request: a new execution entry on
    // the ticket alone must not notify again.
    h.tickets = [{
      ...needsDecision,
      executionEntries: [
        ...(needsDecision.executionEntries ?? []),
        { execution: 5, status: 'needs-decision', summary: 'still waiting for the scope decision' },
      ],
    }]
    const unchanged = await h.observer.observe(h.workspace, FEATURE)
    assert.equal(unchanged.events[0].stateVersion, first.events[0].stateVersion,
      'the version is the written request, not the ticket execution history')
    assert.deepEqual(unchanged.results.map(result => result.outcome), ['suppressed'])

    const updated = await h.escalate({
      recommendation: 'Widen the write scope to src/outside-scope.ts and rerun this ticket.',
    })
    assert.equal(updated.id, request.id, 'the record id stays stable across an update')
    assert.equal(updated.version, 2, 'a rewritten human-facing line is a new version')
    const changed = await h.observer.observe(h.workspace, FEATURE)
    assert.equal(changed.events[0].stateVersion, `needs-human:${request.id}@v2`)
    assert.deepEqual(changed.results.map(result => result.outcome), ['sent'])
    assert.equal(h.sent.length, 2, 'a new version notifies exactly once more')
  } finally {
    await h.close()
  }
})

test('a batch advance re-observes the passed feature and emits no batch notification', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    h.runs = {}
    h.reviews = {}
    // One ticket still pending: the re-observation detects nothing, and the
    // batch advance itself is not an event.
    h.tickets = [ticketView({ execution: 'pending' })]
    const first = await h.observer.observeBatchAdvance({
      batchId: 'batch-1',
      newlyPassed: [{ workspace: h.workspace, feature: FEATURE, reviewPassedAt: '2026-12-21T11:50:00.000Z' }],
    })
    assert.equal(first.length, 1, 'the call site still gets one outcome per unique feature')
    assert.deepEqual(first[0].events, [], 'a batch advancing is not a human notification')
    assert.equal(h.sent.length, 0)
    assert.equal((await h.store.read()).pending.length, 0)

    // A delivery completion is still detected on the same transition.
    h.tickets = [ticketView({ execution: 'done' })]
    h.reviews[finalReviewStateKey(h.workspace, FEATURE)] = reviewRecord(h.workspace, { cycle: 2 })
    const completed = await h.observer.observeBatchAdvance({
      batchId: 'batch-1',
      newlyPassed: [{ workspace: h.workspace, feature: FEATURE, reviewPassedAt: '2026-12-21T11:55:00.000Z' }],
    })
    assert.deepEqual(completed[0].events.map(event => event.kind), ['run.completed'])
    assert.deepEqual(completed[0].results.map(result => result.outcome), ['sent'],
      'a delivery result is its own immediate message')

    const repeated = await h.observer.observeBatchAdvance({ batchId: 'batch-1', newlyPassed: [] })
    assert.deepEqual(repeated, [])
  } finally {
    await h.close()
  }
})

test('review findings send one immediate button-less interrupt and drafts still produce nothing', async () => {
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
      grantId: 'grant-run-1',
      stopReason: 'review-findings',
      stopMessage: 'the overall review recorded findings; the Domain Lead re-works them',
    })

    const observed = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(observed.events.map(event => event.kind), ['run.lifecycle'],
      'the findings conclusion and the run reaching needs-decision are one interrupt, not two')
    assert.equal(observed.events[0].lifecycle?.phase, 'findings')
    assert.equal(observed.events[0].lifecycle?.cycle, 3)
    assert.equal(observed.events[0].stateVersion, 'run-lifecycle:review:findings:cycle-3')
    assert.deepEqual(observed.events[0].tickets, [])
    assert.deepEqual(observed.results.map(result => result.outcome), ['sent'])
    assert.equal(h.sent.length, 1)
    const message = h.sent[0]!
    assert.match(message.text, /^## The overall review still has issues to address$/mu,
      'an event-first human title, never the raw findings token')
    assert.match(message.text, /^\*\*What happened:\*\* The overall review \(cycle 3\) found issues that still need to be addressed/mu)
    assert.match(message.text, /The Domain Lead is looking into these review issues first/u)
    assert.match(message.text, /separate decision card with the context will follow/u)
    assert.doesNotMatch(message.text, /\[Superagent|`review-findings`|`findings`/u,
      'no old prefix and no raw findings token appears in the human post')
    assert.equal(message.text.includes('"tag"'), false, 'the text fallback is plain Markdown, never card JSON')
    assert.equal(message.text.includes('"behaviors"'), false, 'no button callbacks')

    const card = message.card as {
      schema?: string
      config?: Record<string, unknown>
      header?: { template?: string; title?: { tag?: string; content?: string } }
      body?: {
        padding?: string
        elements?: Array<{
          tag?: string
          content?: string
          expanded?: boolean
          elements?: Array<{ tag?: string; content?: string }>
        }>
      }
    } | undefined
    assert.notEqual(card, undefined, 'the findings interrupt travels as a button-less display card')
    assert.equal(card?.schema, '2.0', 'the findings display card is Card 2.0')
    assert.deepEqual(card?.config, { update_multi: true, width_mode: 'default' })
    assert.equal(card?.header?.template, 'orange', 'interrupt cards use the reminder colour')
    assert.deepEqual(card?.header?.title, {
      tag: 'plain_text',
      content: 'The overall review still has issues to address',
    }, 'the card header uses the new human-readable findings title')
    const elements = card?.body?.elements ?? []
    const main = elements[0]
    assert.equal(main?.tag, 'markdown')
    assert.equal(main?.content, [
      '**What happened:** The overall review (cycle 3) found issues that still need to be addressed, so this work cannot be delivered yet.',
      '**Next:** The Domain Lead is looking into these review issues first (editing or adding tickets, or arranging the rework); if your decision is needed, a separate decision card with the context will follow.',
      '**Do you need to do anything:** Nothing is needed from you right now; if your decision is needed, a separate decision card with the context will follow.',
    ].join('\n'), 'the card body is the new human-readable What happened / Next / Do you need to do anything structure')
    assert.doesNotMatch(main?.content ?? '', /overall review findings|recorded findings|`review-findings`|`findings`/u,
      'the old wording and raw findings token never reach the card body')
    const panel = elements[1]
    assert.equal(panel?.tag, 'collapsible_panel', 'raw facts live only in the technical-details panel')
    assert.equal(panel?.expanded, false, 'the technical details stay collapsed by default')
    assert.match(JSON.stringify(panel), /Requirement identifier: `demo`/u)
    const serialized = JSON.stringify(card)
    for (const forbidden of ['"tag":"button"', '"type":"button"', '"tag":"action"', '"behaviors"', 'actionId', '"value"']) {
      assert.equal(serialized.includes(forbidden), false,
        `the findings display card carries no button, action or action value: ${forbidden}`)
    }
    assert.equal((await h.store.read()).pending.length, 0, 'an interrupt never enters the coalescing window')

    const ticked = await h.tick(NOW + 10 * MINUTE)
    assert.equal(ticked.sent.length, 0)
    assert.equal(h.sent.length, 1)
  } finally {
    await h.close()
  }
})

test('an escalated decision request now waits for the morning digest during quiet hours', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const night = Date.parse('2026-12-21T23:30:00+08:00')
    h.setNow(night)
    h.reviews = {}
    h.runs = {}
    h.tickets = [ticketView({
      id: '01-first',
      execution: 'needs-decision',
      executionEntries: [{ execution: 3, status: 'needs-decision', summary: 'choose the write scope' }],
    })]
    await h.escalate()

    const observed = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(observed.events.map(event => event.kind), ['run.needs-human'])
    assert.deepEqual(observed.results.map(result => result.outcome), ['buffered'],
      'the default allow list is empty: no kind bypasses quiet hours')
    assert.equal(h.sent.length, 0)
    const pending = (await h.store.read()).pending
    assert.equal(pending.length, 1)
    assert.equal(pending[0].reason, 'quiet-hours')
  } finally {
    await h.close()
  }
})

test('findings notify once per review cycle even without a run; restarts are silent, a new cycle notifies again and a pass is silent', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    h.tickets = [
      ticketView({ id: '01-first', execution: 'done' }),
      ticketView({ id: '02-draft', title: 'Draft follow-up', execution: 'draft' }),
    ]
    const reviewKey = finalReviewStateKey(h.workspace, FEATURE)
    h.reviews[reviewKey] = reviewRecord(h.workspace, {
      verdict: 'findings',
      cycle: 3,
      reviewedTaskIds: ['01-first'],
    })
    // No run record at all: the review conclusion itself is the authority.
    h.runs = {}
    const first = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(first.events.map(event => event.kind), ['run.lifecycle'])
    assert.equal(first.events[0]!.lifecycle?.phase, 'findings')
    assert.equal(first.events[0]!.stateVersion, 'run-lifecycle:review:findings:cycle-3')
    assert.deepEqual(first.events[0]!.tickets, [])
    assert.deepEqual(first.results.map(result => result.outcome), ['sent'])
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0]!.text, /^## The overall review still has issues to address$/mu)
    assert.match(h.sent[0]!.text, /^\*\*What happened:\*\* The overall review \(cycle 3\) found issues that still need to be addressed/mu)
    assert.equal((await h.store.read()).pending.length, 0)

    // Repeated observations and a Host restart re-derive the same version and
    // never send the same findings cycle again.
    const repeated = await h.restart().observe(h.workspace, FEATURE)
    assert.equal(repeated.events[0]!.stateVersion, 'run-lifecycle:review:findings:cycle-3')
    assert.deepEqual(repeated.results.map(result => result.outcome), ['suppressed'])
    assert.equal(h.sent.length, 1)
    assert.equal((await h.store.read()).pending.length, 0)

    // A new recorded findings cycle is a new interrupt.
    h.reviews[reviewKey] = reviewRecord(h.workspace, {
      verdict: 'findings',
      cycle: 5,
      reviewedTaskIds: ['01-first'],
    })
    const nextCycle = await h.observer.observe(h.workspace, FEATURE)
    assert.equal(nextCycle.events[0]!.lifecycle?.phase, 'findings')
    assert.equal(nextCycle.events[0]!.stateVersion, 'run-lifecycle:review:findings:cycle-5')
    assert.deepEqual(nextCycle.results.map(result => result.outcome), ['sent'])
    assert.equal(h.sent.length, 2)
    assert.match(h.sent[1]!.text, /^\*\*What happened:\*\* The overall review \(cycle 5\) found issues that still need to be addressed/mu)

    // A pass supersedes the findings conclusion: no findings interrupt, and
    // with unfinished tickets there is no delivery either.
    h.reviews[reviewKey] = reviewRecord(h.workspace, {
      verdict: 'pass',
      cycle: 6,
      reviewedTaskIds: ['01-first'],
    })
    const passed = await h.restart().observe(h.workspace, FEATURE)
    assert.deepEqual(passed.events, [], 'a pass never emits a findings interrupt')
    assert.deepEqual(passed.results, [])
    assert.equal(h.sent.length, 2)

    // Finalising the draft cannot resurrect a findings notification or queue one.
    h.tickets = [
      ticketView({ id: '01-first', execution: 'done' }),
      ticketView({ id: '02-draft', title: 'Draft follow-up', execution: 'pending' }),
    ]
    const after = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(after.events, [])
    assert.equal((await h.store.read()).pending.length, 0)
    const due = await h.tick(NOW + 10 * MINUTE)
    assert.equal(due.sent.length, 0)
    assert.equal(h.sent.length, 2)
  } finally {
    await h.close()
  }
})

test('observer keeps the current findings cycle buffered in quiet hours, retracts a superseded cycle and sends the current one once at dawn', async () => {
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
    h.runs = {}
    const reviewKey = finalReviewStateKey(h.workspace, FEATURE)
    h.reviews[reviewKey] = reviewRecord(h.workspace, {
      verdict: 'findings',
      findings: ['the follow-up is still a draft'],
      cycle: 3,
      reviewedTaskIds: ['01-first'],
    })

    const first = await h.observer.observe(h.workspace, FEATURE)
    assert.equal(first.events[0]!.lifecycle?.phase, 'findings')
    assert.equal(first.events[0]!.stateVersion, 'run-lifecycle:review:findings:cycle-3')
    assert.deepEqual(first.results.map(result => result.outcome), ['buffered'])
    assert.equal(h.sent.length, 0, 'quiet hours buffer the findings interrupt')
    assert.equal((await h.store.read()).pending[0]!.reason, 'quiet-hours')
    assert.deepEqual(h.retracts.at(-1), {
      workspace: h.workspace,
      feature: FEATURE,
      keep: [],
      keepFindings: ['run-lifecycle:review:findings:cycle-3'],
    }, 'the current findings cycle is in the keep set')

    // Replaying the same observation and cycle keeps the pending snapshot.
    const replay = await h.observer.observe(h.workspace, FEATURE)
    assert.equal(replay.events[0]!.stateVersion, 'run-lifecycle:review:findings:cycle-3')
    const kept = (await h.store.read()).pending
    assert.equal(kept.length, 1)
    assert.equal(kept[0]!.stateVersion, 'run-lifecycle:review:findings:cycle-3')
    assert.equal(kept[0]!.reason, 'quiet-hours')

    // A newer findings cycle supersedes the buffered snapshot of cycle 3.
    h.reviews[reviewKey] = reviewRecord(h.workspace, {
      verdict: 'findings',
      cycle: 4,
      reviewedTaskIds: ['01-first'],
    })
    const next = await h.observer.observe(h.workspace, FEATURE)
    assert.equal(next.events[0]!.stateVersion, 'run-lifecycle:review:findings:cycle-4')
    assert.deepEqual(h.retracts.at(-1)?.keepFindings, ['run-lifecycle:review:findings:cycle-4'])
    const superseded = (await h.store.read()).pending
    assert.deepEqual(superseded.map(entry => entry.stateVersion), ['run-lifecycle:review:findings:cycle-4'],
      'only the current findings cycle remains buffered')
    assert.equal(h.sent.length, 0, 'nothing leaves during quiet hours')

    const dawn = await h.tick(morning)
    assert.equal(dawn.digests.length, 1, 'the still-current findings cycle leaves in the morning digest')
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0]!.text, /^## Progress summary$/mu, 'the dawn digest is a human-readable summary')
    assert.match(h.sent[0]!.text, /The overall review \(cycle 4\) found issues that still need to be addressed/u)
    assert.doesNotMatch(h.sent[0]!.text, /cycle 3/u, 'the superseded findings snapshot is never sent')
    assert.doesNotMatch(h.sent[0]!.text, /folded|more event\(s\)|\[Superagent/u,
      'the digest no longer explains folding or internal counts')
    assert.match(h.sent[0]!.text, /^Nothing is needed from you right now\.$/mu,
      'a pure-noting digest says once that no action is needed')
    assert.deepEqual((await h.store.read()).pending, [])

    // The same cycle replayed after the digest is already sent stays silent.
    const afterDawn = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(afterDawn.results.map(result => result.outcome), ['suppressed'])
    assert.equal(h.sent.length, 1)
    const later = await h.tick(morning + 60 * MINUTE)
    assert.equal(later.sent.length + later.digests.length, 0)
    assert.equal(h.sent.length, 1, 'the current findings cycle is sent exactly once')
  } finally {
    await h.close()
  }
})

test('observer retracts buffered findings snapshots after a pass and after a run.completed delivery', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const night = Date.parse('2026-12-21T23:30:00+08:00')
    const morning = Date.parse('2026-12-22T08:00:00+08:00')
    const reviewKey = finalReviewStateKey(h.workspace, FEATURE)
    h.tickets = [ticketView({ id: '01-first', execution: 'done' })]
    h.runs = {}
    // No delivery text yet: a pass alone produces no run.completed delivery.
    await writeFile(h.deliverySummaries.path(), JSON.stringify({ version: 1, summaries: {} }), 'utf8')

    // Night: cycle 3 findings are buffered.
    h.setNow(night)
    h.reviews[reviewKey] = reviewRecord(h.workspace, {
      verdict: 'findings',
      cycle: 3,
      reviewedTaskIds: ['01-first'],
    })
    await h.observer.observe(h.workspace, FEATURE)
    let pending = (await h.store.read()).pending
    assert.equal(pending.length, 1)
    assert.equal(pending[0]!.stateVersion, 'run-lifecycle:review:findings:cycle-3')
    assert.equal(pending[0]!.reason, 'quiet-hours')

    // A pass without a delivery summary produces no event at all; the old
    // findings snapshot is retracted and the morning tick sends nothing.
    h.reviews[reviewKey] = reviewRecord(h.workspace, {
      verdict: 'pass',
      cycle: 4,
      reviewedTaskIds: ['01-first'],
    })
    const passed = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(passed.events, [], 'a pass without delivery text emits no event')
    assert.deepEqual(h.retracts.at(-1), {
      workspace: h.workspace,
      feature: FEATURE,
      keep: [],
      keepFindings: [],
    }, 'the pass leaves no current findings version to keep')
    pending = (await h.store.read()).pending
    assert.equal(pending.length, 0, 'the buffered findings snapshot is retracted by the pass observation')
    const quietDawn = await h.tick(morning)
    assert.equal(quietDawn.sent.length + quietDawn.digests.length, 0)
    assert.equal(h.sent.length, 0)

    // A fresh findings cycle is buffered again; the later pass with written
    // delivery text produces run.completed and retracts that stale snapshot on
    // the same observation.
    h.setNow(night)
    h.reviews[reviewKey] = reviewRecord(h.workspace, {
      verdict: 'findings',
      cycle: 5,
      reviewedTaskIds: ['01-first'],
    })
    await h.observer.observe(h.workspace, FEATURE)
    pending = (await h.store.read()).pending
    assert.deepEqual(pending.map(entry => entry.stateVersion), ['run-lifecycle:review:findings:cycle-5'])
    await h.deliverySummaries.upsert({
      workspace: h.workspace,
      feature: FEATURE,
      title: '交付完成',
      summary: '把改动交付并验证通过。',
      by: SESSION,
      at: new Date(NOW).toISOString(),
    })
    h.reviews[reviewKey] = reviewRecord(h.workspace, {
      verdict: 'pass',
      cycle: 6,
      reviewedTaskIds: ['01-first'],
    })
    const completed = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(completed.events.map(event => event.kind), ['run.completed'])
    assert.deepEqual(h.retracts.at(-1), {
      workspace: h.workspace,
      feature: FEATURE,
      keep: [],
      keepFindings: [],
    })
    pending = (await h.store.read()).pending
    assert.deepEqual(pending.map(entry => [entry.eventKind, entry.stateVersion, entry.reason]), [
      ['run.completed', 'completed:review-6', 'quiet-hours'],
    ], 'only the current delivery waits; the old findings snapshot is gone')
    assert.equal(h.sent.length, 0)

    const dawn = await h.tick(morning)
    assert.equal(dawn.sent.length, 1, 'the delivery leaves as its own three-line message')
    assert.equal(dawn.digests.length, 0)
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0]!.text, /交付完成/u)
    assert.doesNotMatch(h.sent[0]!.text, /overall review findings|recorded findings/u,
      'the superseded findings snapshot is never sent')
  } finally {
    await h.close()
  }
})

test('an open major repair request is one delivered four-line message, deduped by request version', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const request = await h.recordRepair()
    assert.equal(request.human?.version, 1)

    const observation = await h.observer.buildObservation(h.workspace, FEATURE)
    assert.deepEqual(observation.majorRepairRequests?.map(entry => entry.id), [request.id])
    assert.deepEqual(observation.tickets.map(ticket => ticket.id), ['01-first'],
      'no ticket fact is attached to the repair request')

    /** The delivered messages that carry the written repair request. */
    const repairMessages = (): NotifyTransportMessage[] => h.sent.filter(
      message => message.text.includes('Allow the extra write scope'),
    )

    const first = await h.observer.observe(h.workspace, FEATURE)
    const repairEvents = first.events.filter(event => event.majorRepair !== undefined)
    assert.equal(repairEvents.length, 1)
    assert.equal(repairEvents[0].stateVersion, `needs-human:repair:${request.id}@v1`)
    assert.equal(repairMessages().length, 1, 'the repair request is one message')
    assert.match(repairMessages()[0].text, /\*\*What you need to decide:\*\* May this repair touch code outside the ticket write scope\?/u)
    for (const technical of ['01-first', 'demo', '.scratch/', 'controller-session', 'TypeError', 'superagent_task']) {
      assert.equal(repairMessages()[0].text.includes(technical), false, `${technical} stays out of the message`)
    }

    const replay = await h.observer.observe(h.workspace, FEATURE)
    assert.equal(
      replay.results.filter(result => result.event.majorRepair !== undefined)
        .every(result => result.outcome === 'suppressed'),
      true,
      'the same request and version is not re-sent',
    )
    assert.equal(repairMessages().length, 1)

    // Re-writing the four lines is a new version and is sent exactly once more.
    await h.recordRepair({ human: { ...request.human!, recommendation: 'Widen it and rerun tonight.', version: 1 } })
    const updated = await h.observer.observe(h.workspace, FEATURE)
    assert.equal(updated.events.find(event => event.majorRepair !== undefined)?.stateVersion,
      `needs-human:repair:${request.id}@v2`)
    assert.equal(repairMessages().length, 2)
    await h.observer.observe(h.workspace, FEATURE)
    assert.equal(repairMessages().length, 2, 'the new version is sent once')
  } finally {
    await h.close()
  }
})

test('a settled repair request stops notifying and a routine request never starts', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    /** The delivered messages that carry a written repair request. */
    const repairMessages = (): NotifyTransportMessage[] => h.sent.filter(
      message => message.text.includes('Allow the extra write scope'),
    )
    const routine = await h.recordRepair({ task: '02-routine', risk: 'routine' })
    assert.equal(routine.risk, 'routine')
    const routineObservation = await h.observer.buildObservation(h.workspace, FEATURE)
    assert.equal(routineObservation.majorRepairRequests, undefined, 'a routine request is not a source')
    const before = await h.observer.observe(h.workspace, FEATURE)
    assert.equal(before.events.some(event => event.majorRepair !== undefined), false)
    assert.equal(repairMessages().length, 0, 'a routine request never notifies')

    const major = await h.recordRepair()
    await h.observer.observe(h.workspace, FEATURE)
    assert.equal(repairMessages().length, 1)

    await h.settleRepair(major.id)
    const afterSettle = await h.observer.observe(h.workspace, FEATURE)
    assert.equal(afterSettle.events.some(event => event.majorRepair?.id === major.id), false,
      'a settled request is not open and produces no event')
    assert.equal(repairMessages().length, 1, 'settling does not send a new message')
    assert.equal(
      (await h.observer.buildObservation(h.workspace, FEATURE)).majorRepairRequests,
      undefined,
    )

    // A missing written block records but never notifies, and no technical
    // excerpt is substituted for it.
    const silent = await h.recordRepair({ task: '03-silent', human: undefined })
    assert.equal(silent.human, undefined)
    assert.equal((await h.observer.observe(h.workspace, FEATURE)).events
      .some(event => event.majorRepair !== undefined), false)
    assert.equal(repairMessages().length, 1)
  } finally {
    await h.close()
  }
})

test('quiet hours hold a major repair request until the morning digest', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const request = await h.recordRepair()
    // 22:30 Asia/Shanghai is inside the default 22:00-08:00 quiet window.
    const night = Date.parse('2026-12-21T22:30:00+08:00')
    h.setNow(night)
    const observed = await h.observer.observe(h.workspace, FEATURE)
    const repairEvent = observed.events.find(event => event.majorRepair !== undefined)
    assert.ok(repairEvent)
    const submitted = observed.results.find(result => result.event.majorRepair !== undefined)
    assert.equal(submitted?.outcome, 'buffered')
    assert.equal(h.sent.length, 0, 'nothing is sent at night')
    const pending = (await h.store.read()).pending
    assert.equal(pending.filter(entry => entry.stateVersion === repairEvent.stateVersion).length, 1)
    assert.equal(pending.find(entry => entry.stateVersion === repairEvent.stateVersion)?.reason, 'quiet-hours')

    const morning = Date.parse('2026-12-22T08:00:00+08:00')
    await h.tick(morning)
    const repairMessages = h.sent.filter(message => message.text.includes('Allow the extra write scope'))
    assert.equal(repairMessages.length, 1, 'the digest carries the request once')
    assert.equal((await h.store.read()).pending.length, 0)
    assert.ok(Object.values((await h.store.read()).lastSent)
      .includes(`needs-human:repair:${request.id}@v1`))
  } finally {
    await h.close()
  }
})

/* -------------------------------------------------------------------------- */
/* The authorization source (human-friendly-notifications/05)                  */
/* -------------------------------------------------------------------------- */

/** One ready Task that makes the fixture feature need a run. */
function readyTicket(): NotificationTicketViewLike {
  return ticketView({
    id: '01-first',
    title: 'First ticket',
    execution: 'pending',
    file: `.scratch/${FEATURE}/issues/01-first.md`,
  })
}

/** A feature that needs a run and has no recorded authorization. */
function unauthorizedHarness(h: Harness): void {
  h.reviews = {}
  h.runs = {}
  h.tickets = [readyTicket()]
  h.authorization.needed = true
}

test('an unauthorized feature that needs a run sends one authorization decision card and records it once', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    unauthorizedHarness(h)

    const observed = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(observed.events.map(event => event.kind), ['run.needs-human'])
    assert.equal(observed.events[0].humanDecision?.source, 'authorization')
    assert.deepEqual(observed.results.map(result => result.outcome), ['sent'])
    assert.equal(h.sent.length, 1, 'one message, not a window or a digest')

    const text = h.sent[0].text
    assert.match(text, /^## “First ticket” needs a run — authorize\?$/mu, 'the heading names the first work')
    assert.match(text, /\*\*What you need to decide:\*\* Requirement “demo” has 1 piece of ready work that needs your authorization for this one run: “First ticket”\. Authorize it now\?/u,
      'the feature, ticket title and count are directly on the card')
    assert.match(text, /\*\*Why this needs you now:\*\* Requirement “demo” has no run authorization yet, so I cannot start\./u)
    assert.match(text, /\*\*My recommendation:\*\* My recommendation: authorize this one run so the listed ready work starts\./u)
    assert.match(text, /\*\*How you can reply:\*\* Tap "Act on the suggestion" to authorize this one run and start the listed ready work; tap "I have another idea" and nothing is authorized yet — I will wait for you to explain in the conversation what you want adjusted; tap "Leave it for now" and nothing runs yet, keeping the current state; if unsure, tap "See details" for the full list\./u)
    assert.equal(text.split('**Why this needs you now:**').length, 2, 'the body is written once')
    for (const technical of ['01-first', '.scratch/', '/tmp/', 'needs-decision', 'Worker', 'feishu', 'superagent_']) {
      assert.equal(text.includes(technical), false, `${technical} stays off the message`)
    }

    // The system wrote the request into the 02 ledger. The body names the
    // feature and the ready ticket's title; the row's ticket id stays detail
    // data only, listed in "see details".
    const stored = await h.decisions.read()
    const record = Object.values(stored.requests)[0]
    assert.ok(record, 'the authorization request is a durable human decision record')
    assert.equal(record.source.kind, 'authorization')
    assert.deepEqual(record.details?.scope, ['01-first'])
    assert.equal(record.title, '“First ticket” needs a run — authorize?')

    // Re-observing the same need is suppressed, and observing an authorized
    // feature produces no event at all.
    const replay = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(replay.results.map(result => result.outcome), ['suppressed'])
    assert.equal(h.sent.length, 1, 'the same request and version is never sent twice')

    h.authorization.needed = false
    const authorized = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(authorized.events, [], 'an effective authorization removes the ask')
    assert.equal(h.sent.length, 1, 'no new message after the authorization covers the feature')
  } finally {
    await h.close()
  }
})

test('a rewritten authorization request is one more message and then stays quiet again', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    unauthorizedHarness(h)
    assert.deepEqual((await h.observer.observe(h.workspace, FEATURE)).results.map(r => r.outcome), ['sent'])
    const firstVersion = h.sent.length
    assert.equal(firstVersion, 1)

    // A Host language switch rewrites the system text, so the record's version
    // moves once: exactly one new message, then silence for the new version.
    h.authorization.language = 'zh'
    const bumped = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(bumped.events.map(event => event.humanDecision?.version), [2])
    assert.deepEqual(bumped.results.map(result => result.outcome), ['sent'])
    assert.equal(h.sent.length, 2)
    assert.match(h.sent[1].text, /^## 「First ticket」需要运行，是否授权？$/mu)
    assert.match(h.sent[1].text, /需求「demo」有 1 项就绪工作，需要你授权这一次运行：「First ticket」/u)

    const replay = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(replay.results.map(result => result.outcome), ['suppressed'])
    assert.equal(h.sent.length, 2, 'a new version is sent once, never repeatedly')

    // A failed needed-flag read (the observer cannot answer) fails closed: the
    // stored record alone never produces a message.
    h.authorization.needed = false
    assert.deepEqual((await h.observer.observe(h.workspace, FEATURE)).events, [])
    assert.equal(h.sent.length, 2)
  } finally {
    await h.close()
  }
})

test('an authorization request stored with the fixed generic copy is upgraded once and resent once on the next observation', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    unauthorizedHarness(h)

    // Seed the ledger exactly as the previous Host wrote it: same id, version 1
    // and the context-free fixed copy.
    const seed = authorizationDecisionInput({
      workspace: h.workspace,
      feature: FEATURE,
      language: 'en',
      ready: [{ id: '01-first', title: 'First ticket' }],
      at: new Date(NOW).toISOString(),
    })
    const legacy = await h.decisions.run(state => upsertHumanDecision(state, {
      ...seed,
      title: 'A requirement needs a run — authorize?',
      decide: 'A requirement is ready and needs one run. Authorize it now?',
      whyNow: 'It has no run authorization yet, so I cannot start.',
      recommendation: 'My recommendation: authorize this one run so the ready work starts.',
      howToReply: 'Tap "Act on the suggestion" to authorize this one run; "I have another idea" to change the scope first; "Leave it for now" to hold.',
    }))
    assert.equal(legacy.request.version, 1)
    assert.equal(h.sent.length, 0, 'the old record alone never sends without an observation')

    // The next observation rewrites the contextual text: one version bump, one
    // new message carrying the concrete work and consequences.
    const upgraded = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(upgraded.events.map(event => event.humanDecision?.version), [2])
    assert.deepEqual(upgraded.results.map(result => result.outcome), ['sent'])
    assert.equal(h.sent.length, 1, 'the upgraded copy is sent once')
    const text = h.sent[0].text
    assert.match(text, /^## “First ticket” needs a run — authorize\?$/mu)
    assert.match(text, /Requirement “demo” has 1 piece of ready work that needs your authorization for this one run: “First ticket”\. Authorize it now\?/u)
    assert.match(text, /My recommendation: authorize this one run so the listed ready work starts\./u)
    assert.equal(text.includes('A requirement needs a run'), false, 'the fixed generic heading is gone')
    assert.equal(text.includes('to change the scope first'), false, 'the old misleading consequence is gone')
    const stored = Object.values((await h.decisions.read()).requests)[0]
    assert.ok(stored)
    assert.equal(stored.version, 2)
    assert.equal(stored.id, legacy.request.id, 'the id and therefore the detail link stay stable')
    assert.equal(stored.title, '“First ticket” needs a run — authorize?')

    // The next observation with unchanged work is silent and keeps version 2.
    const replay = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(replay.results.map(result => result.outcome), ['suppressed'])
    assert.equal(h.sent.length, 1, 'the upgraded version is never repeated')
    assert.equal(Object.values((await h.decisions.read()).requests)[0]?.version, 2)

    // Once the request is no longer needed it disappears as before.
    h.authorization.needed = false
    const noLongerNeeded = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(noLongerNeeded.events, [])
    assert.equal(h.sent.length, 1, 'an unneeded request sends nothing new')
    h.authorization.needed = true
    const back = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(back.results.map(result => result.outcome), ['suppressed'],
      'coming back with the same contextual copy still matches the stored version 2')
    assert.equal(h.sent.length, 1)
  } finally {
    await h.close()
  }
})

test('an authorization request waits for the morning digest during quiet hours and never auto-nags', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    unauthorizedHarness(h)
    const night = Date.parse('2026-12-21T23:30:00+08:00')
    h.setNow(night)

    const observed = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(observed.results.map(result => result.outcome), ['buffered'],
      'the default allow list is empty: authorization does not bypass quiet hours')
    assert.equal(h.sent.length, 0)
    const pending = (await h.store.read()).pending
    assert.equal(pending.length, 1)
    assert.equal(pending[0].reason, 'quiet-hours')

    // A second observation while held adds nothing to the buffer: the same
    // request and version is already waiting, so the morning digest still
    // carries it exactly once (no auto-nagging).
    const replay = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(replay.results.map(result => result.outcome), ['buffered'])
    assert.equal(replay.results[0].buffered, 0, 'the waiting entry is not duplicated')
    assert.equal((await h.store.read()).pending.length, 1)
    assert.equal(h.sent.length, 0)

    const morning = Date.parse('2026-12-22T08:05:00+08:00')
    const digest = await h.tick(morning)
    assert.equal(digest.sent.length + digest.digests.length, 1, 'the morning digest carries it once')
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /“First ticket” needs a run — authorize\?|「First ticket」需要运行，是否授权？/u)

    const later = await h.tick(morning + 30 * MINUTE)
    assert.equal(later.sent.length + later.digests.length, 0)
    assert.equal(h.sent.length, 1, 'nothing nags after the digest')
  } finally {
    await h.close()
  }
})

// --- feishu-human-loop/01: run lifecycle through the real observer/policy/sender ---

test('a run start is one windowed milestone; waiting states, repeats and a Host restart never resend it', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    h.reviews = {}
    h.tickets = [ticketView({ execution: 'pending' })]
    const key = workspaceRunStateKey(h.workspace, FEATURE)
    const startsAt = '2026-12-21T11:00:00.000Z'
    h.runs[key] = runRecord(h.workspace, { status: 'running', grantId: 'grant-run-1', startedAt: startsAt })

    const first = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(first.events.map(event => event.kind), ['run.lifecycle'])
    assert.equal(first.events[0]!.lifecycle?.phase, 'started')
    assert.equal(first.events[0]!.stateVersion, 'run-lifecycle:grant:grant-run-1:started')
    assert.deepEqual(first.events[0]!.tickets, [])
    assert.deepEqual(first.results.map(result => result.outcome), ['buffered'],
      'the start notice is pure progress on the coalescing-window path')
    assert.equal(h.sent.length, 0)
    let pending = (await h.store.read()).pending
    assert.equal(pending.length, 1)
    assert.equal(pending[0]!.reason, 'coalesce-window')
    assert.equal(pending[0]!.eventKind, 'run.lifecycle')
    assert.equal(pending[0]!.dueAt, new Date(NOW + 10 * MINUTE).toISOString())

    const repeated = await h.observer.observe(h.workspace, FEATURE)
    assert.equal(repeated.events[0]!.stateVersion, 'run-lifecycle:grant:grant-run-1:started')
    assert.equal(h.sent.length, 0)
    assert.equal((await h.store.read()).pending.length, 1, 'a repeated observation adds no second start')

    const restartedWhileRunning = await h.restart().observe(h.workspace, FEATURE)
    assert.equal(restartedWhileRunning.events[0]!.stateVersion, 'run-lifecycle:grant:grant-run-1:started')
    assert.equal((await h.store.read()).pending.length, 1, 'a Host restart while running adds no second start')
    assert.equal(h.sent.length, 0)

    for (const status of ['waiting-integration', 'waiting-review'] as const) {
      h.runs[key] = runRecord(h.workspace, { status, grantId: 'grant-run-1', startedAt: startsAt })
      const waiting = await h.observer.observe(h.workspace, FEATURE)
      assert.deepEqual(waiting.events, [], `${status} is not a milestone`)
      assert.deepEqual(waiting.results, [])
      assert.equal(h.sent.length, 0)
      assert.equal((await h.store.read()).pending.length, 1, 'the start stays buffered across wait transitions')
    }

    // Returning from waiting to running with the same run identity is the same
    // start state version, not a second start.
    h.runs[key] = runRecord(h.workspace, { status: 'running', grantId: 'grant-run-1', startedAt: startsAt })
    const resumed = await h.restart().observe(h.workspace, FEATURE)
    assert.equal(resumed.events[0]!.stateVersion, 'run-lifecycle:grant:grant-run-1:started')
    assert.equal((await h.store.read()).pending.length, 1)
    assert.equal(h.sent.length, 0)

    const due = await h.tick(NOW + 10 * MINUTE)
    assert.equal(due.sent.length, 1)
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0]!.text, /^## Work has started on a new request$/mu,
      'the windowed start is a human-readable progress post, never a raw run status')
    assert.match(h.sent[0]!.text, /^\*\*Now:\*\* The Domain Lead has started this work and will keep it moving\.$/mu)
    assert.match(h.sent[0]!.text, /^\*\*What you need to do:\*\* Nothing is needed from you right now\.$/mu)
    assert.doesNotMatch(h.sent[0]!.text, /\[Superagent|run started|What happened:|Domain Lead is handling it/u,
      'the start uses the Now / What you need to do / Next progress labels')
    assert.deepEqual((await h.store.read()).pending, [])

    const replayAfterSend = await h.restart().observe(h.workspace, FEATURE)
    assert.deepEqual(replayAfterSend.results.map(result => result.outcome), ['suppressed'])
    assert.equal(h.sent.length, 1, 'the delivered start version is never sent again')
  } finally {
    await h.close()
  }
})

test('a stopped run sends its interrupt at once while the buffered start of the same run still leaves once', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    h.reviews = {}
    h.tickets = [ticketView({ execution: 'failed' })]
    const key = workspaceRunStateKey(h.workspace, FEATURE)
    h.runs[key] = runRecord(h.workspace, { status: 'running', grantId: 'grant-run-2' })
    await h.observer.observe(h.workspace, FEATURE)
    assert.equal(h.sent.length, 0)

    h.runs[key] = runRecord(h.workspace, {
      status: 'stopped',
      grantId: 'grant-run-2',
      stopReason: 'no-progressable-work',
      stopMessage: 'ticket 01 failed and needs the Domain Lead',
    })
    const stopped = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(stopped.events.map(event => event.kind), ['run.lifecycle'])
    assert.equal(stopped.events[0]!.lifecycle?.phase, 'stopped')
    assert.equal(stopped.events[0]!.stateVersion, 'run-lifecycle:grant:grant-run-2:stopped')
    assert.deepEqual(stopped.results.map(result => result.outcome), ['sent'])
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0]!.text, /^## This work has paused for now$/mu,
      'an event-first human title, never a raw run status')
    assert.match(h.sent[0]!.text,
      /^\*\*What happened:\*\* There is no work that can move forward right now; it is waiting for other work to finish or for a free slot\.$/mu,
      'the known stop reason maps to a normal sentence')
    assert.match(h.sent[0]!.text, /^\*\*Next:\*\* The Domain Lead is looking into this stop first/mu)
    assert.match(h.sent[0]!.text, /separate decision card with the context will follow/u)
    assert.doesNotMatch(h.sent[0]!.text,
      /\[Superagent|no-progressable-work|ticket 01 failed and needs the Domain Lead|`stopped`/u,
      'the raw stop reason, raw Worker detail and state token stay out of the human post')
    const pendingAfterStop = (await h.store.read()).pending
    assert.equal(pendingAfterStop.length, 1, 'the earlier start remains buffered and is not overwritten')
    assert.equal(pendingAfterStop[0]!.stateVersion, 'run-lifecycle:grant:grant-run-2:started')

    const due = await h.tick(NOW + 10 * MINUTE)
    assert.equal(due.sent.length, 1)
    assert.equal(h.sent.length, 2, 'both the start and the stop are delivered, each once')
    assert.equal(h.sent.some(message => /Work has started on a new request/u.test(message.text)), true)
  } finally {
    await h.close()
  }
})

test('needs-decision is an immediate run interrupt and legacy startedAt-only records still dedupe by identity', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    h.reviews = {}
    h.tickets = [ticketView({ execution: 'needs-decision' })]
    const key = workspaceRunStateKey(h.workspace, FEATURE)
    h.runs[key] = runRecord(h.workspace, {
      status: 'needs-decision',
      stopReason: 'ticket-needs-decision',
      stopMessage: 'the Worker needs the Domain Lead to answer',
    })
    delete h.runs[key]!.grantId
    const observed = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(observed.events.map(event => event.kind), ['run.lifecycle'])
    assert.equal(observed.events[0]!.lifecycle?.phase, 'needs-decision')
    assert.equal(observed.events[0]!.stateVersion,
      'run-lifecycle:started:2026-12-21T11:00:00.000Z:needs-decision',
      'a legacy record without grantId falls back to startedAt')
    assert.deepEqual(observed.results.map(result => result.outcome), ['sent'])
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0]!.text, /^## Something needs your decision$/mu,
      'an event-first human title, never a raw run status')
    assert.match(h.sent[0]!.text,
      /^\*\*What happened:\*\* This work stopped partway through; the exact cause is still being checked\.$/mu,
      'the unknown stop reason uses a readable fallback that never echoes the raw token')
    assert.match(h.sent[0]!.text, /^\*\*Do you need to do anything:\*\* Yes, your decision is needed/mu)
    assert.doesNotMatch(h.sent[0]!.text,
      /\[Superagent|ticket-needs-decision|the Worker needs the Domain Lead to answer|`needs-decision`/u,
      'the raw stop reason, raw Worker detail and state token stay out of the human post')
    assert.equal((await h.store.read()).pending.length, 0)

    const replay = await h.restart().observe(h.workspace, FEATURE)
    assert.equal(replay.events[0]!.stateVersion,
      'run-lifecycle:started:2026-12-21T11:00:00.000Z:needs-decision')
    assert.deepEqual(replay.results.map(result => result.outcome), ['suppressed'])
    assert.equal(h.sent.length, 1, 'the legacy-run milestone is not sent twice after a restart')
  } finally {
    await h.close()
  }
})

test('a legacy run record with no identity is observed safely and produces no milestone or false alarm', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    h.reviews = {}
    h.tickets = [ticketView({ execution: 'blocked' })]
    const key = workspaceRunStateKey(h.workspace, FEATURE)
    h.runs[key] = runRecord(h.workspace, {
      status: 'stopped',
      stopReason: 'soft-stop',
      startedAt: '',
    })
    delete h.runs[key]!.grantId
    const observation = await h.observer.buildObservation(h.workspace, FEATURE)
    assert.equal(observation.run?.startedAt, undefined, 'blank identity fields are sanitized away')
    assert.equal(observation.run?.grantId, undefined)
    const observed = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(observed.events, [])
    assert.deepEqual(observed.results, [])
    assert.equal(h.sent.length, 0)
    assert.equal((await h.store.read()).pending.length, 0)
    assert.deepEqual(h.warnings, [])
  } finally {
    await h.close()
  }
})

test('an open orchestrator failure already expressing the stop suppresses the generic lifecycle interrupt', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    h.reviews = {}
    h.tickets = [ticketView({ execution: 'pending' })]
    const key = workspaceRunStateKey(h.workspace, FEATURE)
    h.runs[key] = runRecord(h.workspace, {
      status: 'stopped',
      grantId: 'grant-run-failed',
      stopReason: 'orchestrator-failed',
    })
    h.failures = [{
      workspace: h.workspace,
      feature: FEATURE,
      kind: 'model-error',
      message: 'the orchestrator crashed',
      at: '2026-12-21T11:40:00.000Z',
      grantId: 'grant-run-failed',
    }]
    const observed = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(observed.events.map(event => event.kind), ['run.orchestrator-failed'],
      'only the existing short alert is sent for the same terminal fact')
    assert.deepEqual(observed.results.map(result => result.outcome), ['sent'])
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0]!.text, /^## The automated work did not complete$/mu,
      'the orchestrator failure is a short human alert')
    assert.match(h.sent[0]!.text, /^\*\*What happened:\*\* The assistant hit a model error and could not continue\.$/mu,
      'the known failure kind maps to a normal sentence')
    assert.match(h.sent[0]!.text, /^\*\*What you need to do:\*\* Open "waiting for you"/mu)
    assert.doesNotMatch(h.sent[0]!.text,
      /\[Superagent|`model-error`|the orchestrator crashed|run stopped/u,
      'no raw failure token, raw Worker message or generic lifecycle interrupt appears')
  } finally {
    await h.close()
  }
})

/* -------------------------------------------------------------------------- */
/* archived-read-isolation/04: archive boundaries before any observation      */
/* -------------------------------------------------------------------------- */

/** Write one archived feature: the marker is the only archive truth. */
async function markArchived(
  workspace: string,
  feature: string,
  options: { liveTickets?: boolean } = {},
): Promise<void> {
  const directory = join(workspace, '.scratch', feature)
  if (options.liveTickets === true) {
    await mkdir(join(directory, 'issues'), { recursive: true })
    // A legacy marker-only archive keeps its live tickets next to the marker.
    await writeFile(
      join(directory, 'issues', '01-live.md'),
      '# 01: still readable on disk\n\n**Execution:** needs-decision\n**Worker:** none\n**Reports:** none\n',
      'utf8',
    )
  } else {
    await mkdir(directory, { recursive: true })
  }
  await writeFile(
    join(directory, '.archive.json'),
    JSON.stringify({
      archivedAt: '2026-12-20T00:00:00.000Z',
      archivedBy: 'observer-test',
      feature,
      workspace,
    }),
    'utf8',
  )
}

test('reconcile skips marker and legacy marker-only archives before reading tickets, seeding or retracting', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const archivedModern = 'archived-modern'
    const archivedLegacy = 'archived-legacy'
    await markArchived(h.workspace, archivedModern)
    await markArchived(h.workspace, archivedLegacy, { liveTickets: true })
    // Both would notify if they were observed: open orchestrator failures are
    // a non-delivery event that needs only the failure row and a subscribed target.
    h.failures = [archivedModern, archivedLegacy].map(feature => ({
      workspace: h.workspace,
      feature,
      kind: 'model-error' as const,
      message: 'the archived orchestrator crashed before archiving',
      at: '2026-12-21T11:40:00.000Z',
      grantId: `grant-${feature}`,
      orchestrator: `orch-${feature}`,
    }))
    await h.store.run((state) => {
      for (const feature of [archivedModern, archivedLegacy]) {
        subscribe(state, {
          chatId: CHAT,
          threadId: THREAD,
          workspace: h.workspace,
          feature,
          by: 'human',
          at: new Date(NOW).toISOString(),
        })
      }
    })
    h.ticketReads.length = 0
    h.retracts.length = 0

    const result = await h.observer.reconcile()

    assert.equal(result.seeded, true)
    assert.equal(result.seededVersions, 1, 'only the active feature contributes a baseline version')
    assert.equal(result.submitted, 0)
    assert.deepEqual(result.errors, [])
    assert.deepEqual(h.ticketReads, [FEATURE], 'tickets are read for the active feature only')
    assert.deepEqual(h.retracts.map(call => call.feature), [FEATURE],
      'retract runs for the active feature only')
    assert.equal(h.sent.length, 0, 'archived features never send')
    const state = await h.store.read()
    assert.deepEqual(Object.keys(state.lastSent), [
      JSON.stringify([CHAT, h.workspace, FEATURE, 'run.completed']),
    ], 'no archived feature seeds a lastSent version')
    assert.equal(state.pending.length, 0)
  } finally {
    await h.close()
  }
})

test('observe, buildObservation and observeBatchAdvance skip archived features before any observation work', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const archivedModern = 'archived-modern'
    const archivedLegacy = 'archived-legacy'
    await markArchived(h.workspace, archivedModern)
    await markArchived(h.workspace, archivedLegacy, { liveTickets: true })
    h.failures = [archivedModern, archivedLegacy].map(feature => ({
      workspace: h.workspace,
      feature,
      kind: 'model-error' as const,
      message: 'the archived orchestrator crashed before archiving',
      at: '2026-12-21T11:40:00.000Z',
      grantId: `grant-${feature}`,
      orchestrator: `orch-${feature}`,
    }))
    await h.store.run((state) => {
      for (const feature of [archivedModern, archivedLegacy]) {
        subscribe(state, {
          chatId: CHAT,
          threadId: THREAD,
          workspace: h.workspace,
          feature,
          by: 'human',
          at: new Date(NOW).toISOString(),
        })
      }
    })
    h.ticketReads.length = 0
    h.retracts.length = 0

    for (const feature of [archivedModern, archivedLegacy]) {
      const observed = await h.observer.observe(h.workspace, feature)
      assert.deepEqual(observed.observation, { workspace: h.workspace, feature, tickets: [] })
      assert.deepEqual(observed.events, [], `${feature}: no event is detected`)
      assert.deepEqual(observed.results, [], `${feature}: nothing is submitted`)
      assert.equal(observed.error, undefined)

      const built = await h.observer.buildObservation(h.workspace, feature)
      assert.deepEqual(built, { workspace: h.workspace, feature, tickets: [] },
        `${feature}: a direct observation carries no archived facts`)
    }
    assert.equal(h.ticketReads.length, 0, 'no archived feature reads its tickets')
    assert.equal(h.retracts.length, 0, 'no archived feature retracts or touches the policy')
    assert.equal(h.sent.length, 0)
    assert.deepEqual((await h.store.read()).lastSent, {}, 'no archived feature seeds a version')

    const outcomes = await h.observer.observeBatchAdvance({
      batchId: 'batch-archived',
      newlyPassed: [archivedModern, archivedLegacy].map(feature => ({
        workspace: h.workspace,
        feature,
        reviewPassedAt: '2026-12-21T11:50:00.000Z',
      })),
    })
    assert.equal(outcomes.length, 2)
    assert.equal(outcomes.every(outcome => outcome.events.length === 0 && outcome.results.length === 0), true)
    assert.equal(h.ticketReads.length, 0, 'a batch advance into an archived feature reads no tickets')
    assert.equal(h.retracts.length, 0, 'a batch advance into an archived feature never retracts')
    assert.equal(h.sent.length, 0)

    // The active feature keeps the full path: observe reads, detects and retracts.
    const active = await h.observer.observe(h.workspace, FEATURE)
    assert.deepEqual(active.events.map(event => event.kind), ['run.completed'])
    assert.deepEqual(active.results.map(result => result.outcome), ['sent'])
    assert.deepEqual(h.ticketReads, [FEATURE])
    assert.deepEqual(h.retracts.map(call => ({ feature: call.feature, keep: call.keep })), [
      { feature: FEATURE, keep: [] },
    ], 'an active observation still retracts stale deferred notifications')
    assert.equal(h.sent.length, 1)
  } finally {
    await h.close()
  }
})


/* ------------------------------------------------------------------------- *
 * Optional spec display title (notification-readability/01)
 * ------------------------------------------------------------------------- */

/** The real `.scratch/<feature>/spec.md` path of one harness workspace. */
function specPathOf(h: Harness): string {
  return join(h.workspace, '.scratch', FEATURE, 'spec.md')
}

test('observe reads the optional display title from the real feature spec.md header and carries it on events', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const spec = [
      '# demo',
      '',
      '**Display title:**   飞书通知更清楚，更像给人看的消息   ',
      '',
      'Status: draft',
      '',
      '**Depends on:** 无',
      '',
      '## Problem Statement',
      '',
      '**Display title:** 正文里的这一行不是标题',
      '',
    ].join('\n')
    await writeFile(specPathOf(h), spec, 'utf8')

    const observation = await h.observer.buildObservation(h.workspace, FEATURE)
    assert.equal(observation.displayTitle, '飞书通知更清楚，更像给人看的消息',
      'the observer carries the trimmed header title on the observation')

    const observed = await h.observer.observe(h.workspace, FEATURE)
    assert.equal(observed.error, undefined)
    assert.equal(observed.events.length, 1)
    const [event] = observed.events
    assert.equal(event!.kind, 'run.completed')
    assert.equal(event!.displayTitle, '飞书通知更清楚，更像给人看的消息',
      'the detected event carries the title on to the policy and renderer')
    assert.equal(event!.delivery?.title, '交付完成', 'the written delivery title stays untouched')
    assert.equal(event!.stateVersion, 'completed:review-1',
      'the display title does not enter the state version')
    assert.deepEqual(observed.results.map(result => result.outcome), ['sent'])
    assert.equal(h.sent.length, 1)
    assert.deepEqual(h.warnings, [], 'a readable spec header warns about nothing')
    assert.equal(await readFile(specPathOf(h), 'utf8'), spec,
      'reading the title never rewrites, trims or normalizes spec.md on disk')
  } finally {
    await h.close()
  }
})

test('a missing spec, a spec without the field and a blank or multi-line field keep displayTitle absent and notifications flowing', async () => {
  const variants: Array<[string, string | undefined]> = [
    ['no spec.md at all', undefined],
    ['a spec without the field', '# demo\n\nStatus: draft\n\n**Depends on:** 无\n\n## Problem Statement\n\nNothing yet.\n'],
    ['a spec with a blank display title', '# demo\n\n**Display title:**    \n\nStatus: draft\n\n## Problem Statement\n'],
    ['a spec whose title label is blank with a following line', '# demo\n\n**Display title:**\n飞书通知更清楚\n\nStatus: draft\n\n## Problem Statement\n'],
    ['a display title only in the body', '# demo\n\nStatus: draft\n\n## Problem Statement\n\n**Display title:** 正文里的行\n'],
  ]
  for (const [label, content] of variants) {
    const h = await harness()
    try {
      await h.subscribe()
      if (content !== undefined) await writeFile(specPathOf(h), content, 'utf8')

      const observation = await h.observer.buildObservation(h.workspace, FEATURE)
      assert.equal(Object.hasOwn(observation, 'displayTitle'), false,
        `${label}: the observation has no displayTitle property`)

      const observed = await h.observer.observe(h.workspace, FEATURE)
      assert.equal(observed.error, undefined, `${label}: observation still succeeds`)
      assert.equal(observed.events.length, 1, `${label}: the notification is still produced`)
      const [event] = observed.events
      assert.equal(event!.kind, 'run.completed', label)
      assert.equal(Object.hasOwn(event!, 'displayTitle'), false,
        `${label}: the event has no displayTitle property`)
      assert.equal(event!.delivery?.title, '交付完成', `${label}: the written delivery title is unchanged`)
      assert.equal(event!.stateVersion, 'completed:review-1',
        `${label}: the state version is exactly the title-less version`)
      assert.deepEqual(observed.results.map(result => result.outcome), ['sent'],
        `${label}: the notification is still sent`)
      assert.equal(h.sent.length, 1, `${label}: exactly one message`)
      assert.deepEqual(h.warnings, [], `${label}: an absent or blank title is silent`)

      if (content === undefined) {
        await assert.rejects(readFile(specPathOf(h), 'utf8'), { code: 'ENOENT' },
          `${label}: observing never creates a spec.md`)
      } else {
        assert.equal(await readFile(specPathOf(h), 'utf8'), content,
          `${label}: observing never edits spec.md`)
      }
    } finally {
      await h.close()
    }
  }
})

test('an unreadable spec.md only logs a readable warning; observation and sending continue without a display title', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    // A directory where the spec file would be makes readFile fail (EISDIR).
    await mkdir(specPathOf(h), { recursive: true })

    const observation = await h.observer.buildObservation(h.workspace, FEATURE)
    assert.equal(Object.hasOwn(observation, 'displayTitle'), false,
      'a read failure leaves the observation without a display title')
    assert.equal(observation.tickets.length, 1, 'all other facts are still observed')

    const observed = await h.observer.observe(h.workspace, FEATURE)
    assert.equal(observed.error, undefined, 'the read failure never fails observation or detection')
    assert.equal(observed.events.length, 1)
    const [event] = observed.events
    assert.equal(event!.kind, 'run.completed')
    assert.equal(Object.hasOwn(event!, 'displayTitle'), false)
    assert.equal(event!.delivery?.title, '交付完成')
    assert.equal(event!.stateVersion, 'completed:review-1')
    assert.deepEqual(observed.results.map(result => result.outcome), ['sent'],
      'the notification is still delivered despite the unreadable spec')
    assert.equal(h.sent.length, 1)

    const titleWarnings = h.warnings.filter(warning => warning.includes('display title'))
    assert.equal(titleWarnings.length, 2,
      'each observation (buildObservation, then observe) logs exactly one readable warning for the failed read')
    for (const warning of titleWarnings) {
      assert.match(warning, /reading the display title of feature demo failed/u)
      assert.match(warning, /observed without a display title/u)
    }
    assert.equal(h.warnings.length, titleWarnings.length,
      'the failed display-title read does not disturb any other part of observation or delivery')
  } finally {
    await h.close()
  }
})

test('displayTitle is display-only: changing or removing it keeps the state version, dedupe and notification count unchanged', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const specWith = (title: string): string => `# demo\n\n**Display title:** ${title}\n\nStatus: draft\n`

    await writeFile(specPathOf(h), specWith('第一版可读标题'), 'utf8')
    const first = await h.observer.observe(h.workspace, FEATURE)
    assert.equal(first.events.length, 1)
    assert.equal(first.events[0]!.displayTitle, '第一版可读标题')
    assert.equal(first.events[0]!.stateVersion, 'completed:review-1')
    assert.equal(h.sent.length, 1)

    // Editing the display title changes only the display hint: same version, no second message.
    await writeFile(specPathOf(h), specWith('第二版可读标题'), 'utf8')
    const second = await h.observer.observe(h.workspace, FEATURE)
    assert.equal(second.events.length, 1)
    assert.equal(second.events[0]!.displayTitle, '第二版可读标题')
    assert.equal(second.events[0]!.stateVersion, 'completed:review-1',
      'a different display title derives the exact same state version')
    assert.equal(h.sent.length, 1, 'a changed display title never sends an extra notification')

    // Removing the field changes only the display hint again: same version, still no second message.
    await writeFile(specPathOf(h), '# demo\n\nStatus: draft\n', 'utf8')
    const third = await h.observer.observe(h.workspace, FEATURE)
    assert.equal(third.events.length, 1)
    assert.equal(Object.hasOwn(third.events[0]!, 'displayTitle'), false)
    assert.equal(third.events[0]!.stateVersion, 'completed:review-1')
    assert.equal(third.events[0]!.delivery?.title, '交付完成')
    assert.equal(h.sent.length, 1, 'removing the display title never re-sends the notification')

    // A fresh observer over the same durable state (Host restart) stays silent as well.
    const restarted = h.restart()
    const fourth = await restarted.observe(h.workspace, FEATURE)
    assert.equal(fourth.events[0]!.stateVersion, 'completed:review-1')
    assert.equal(h.sent.length, 1, 'the title never affects dedupe across a restart')
    assert.deepEqual(h.warnings, [])
  } finally {
    await h.close()
  }
})
