import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  DraftFinalisationReminderStore,
  PLANNING_WAKEUP_ACTION,
  PLANNING_WAKEUP_DRAFT_CHECK_INTERVAL_MS,
  PLANNING_WAKEUP_FEATURE,
  PLANNING_WAKEUP_LANE_PREFIX,
  PLANNING_WAKEUP_NOTIFICATION_KIND,
  buildPlanningWakeupNotification,
  createPlanningWakeup,
  draftFinalisationReminderKey,
  planningWakeupScanAgent,
  planningWakeupStateVersion,
  withPlanningWakeupScanBinding,
} from '../src/planning-wakeup.js'
import type {
  PlanningWakeupDeps,
  PlanningWakeupItem,
  PlanningWakeupLiveRun,
  PlanningWakeupLiveTicket,
  PlanningWakeupTaskRow,
} from '../src/planning-wakeup.js'
import { buildSessionNotificationCard } from '../src/session-notifications.js'
import type { SessionNotificationCard, SessionNotificationDelivery } from '../src/session-notifications.js'
import {
  createTaskOperations,
  draftTicketContentVersion,
  scanDraftTickets,
} from '../src/task-operations.js'
import type { TaskPlanningSignal } from '../src/task-operations.js'
import type { NeedYouOwner } from '../src/task-stage.js'
import type { RepairRequest } from '../src/repair-requests.js'
import type { WorkspaceOperations } from '../src/workspace-operations.js'

const WORKSPACE = '/workspace/demo'
const SESSION = 'planning-session-1'
const NOW = new Date('2026-12-29T00:00:00.000Z')

const TICKET = `# 01: Build the widget

**What to build:** Build the widget.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** pending

- [ ] Build it
`

interface CardTicket {
  i: string
  f: string
  e: string
  w?: string
}

interface CardRequest {
  i: string
  f: string
  t: string
  k: string
  r: string
}

function deliveryCard(delivery: SessionNotificationDelivery): SessionNotificationCard {
  const card = JSON.parse(delivery.text) as SessionNotificationCard
  assert.deepEqual(card, delivery.card, 'the delivered text is exactly the built card')
  return card
}

function cardTickets(card: SessionNotificationCard): CardTicket[] {
  return card.a.tx as unknown as CardTicket[]
}

function cardRequests(card: SessionNotificationCard): CardRequest[] {
  return card.a.rq as unknown as CardRequest[]
}

function ticketRow(id: string, execution: string, extra: Partial<PlanningWakeupTaskRow> = {}): PlanningWakeupTaskRow {
  return {
    id,
    feature: id.split('/')[0] ?? 'demo',
    execution,
    waitsFor: execution === 'blocked' || execution === 'failed' ? 'blocked' : 'answer',
    rowKind: 'ticket',
    ...extra,
  }
}

function requestRecord(overrides: Partial<RepairRequest> = {}): RepairRequest {
  const id = overrides.id ?? 'request-1'
  return {
    id,
    workspace: WORKSPACE,
    feature: 'demo',
    task: 'demo/01',
    kind: 'ticket',
    risk: 'routine',
    status: 'open',
    phenomenon: 'The ticket contradicts the spec.',
    evidence: '.scratch/demo/issues/01-build-widget.md',
    suggestion: 'Reconcile them before dispatch.',
    createdAt: '2026-12-18T00:00:00.000Z',
    requestedBy: 'portfolio-controller',
    ...overrides,
  }
}

interface HarnessOptions {
  records?: { root: string; planningSessionId?: string }[]
  rows?: PlanningWakeupTaskRow[]
  requests?: RepairRequest[]
  /** Live ticket values: an entry overrides the scanned row, `null` means gone. */
  liveTickets?: Record<string, PlanningWakeupLiveTicket | null>
  /** Live run records by feature; absent means no run record exists. */
  liveRuns?: Record<string, PlanningWakeupLiveRun>
  busy?: boolean
  cold?: boolean
  debounceMs?: number
  /** Optional owner filter handed to createPlanningWakeup. */
  owner?: NeedYouOwner
  now?: () => Date
  /** Injectable draft check interval; existing tests keep it long by default. */
  draftCheckIntervalMs?: number
  /** Durable draft reminder journal; defaults to a unique temp file per harness. */
  draftReminderFile?: string
}

interface Harness {
  wakeup: ReturnType<typeof createPlanningWakeup>
  deliveries: SessionNotificationDelivery[]
  warnings: string[]
  rows: PlanningWakeupTaskRow[]
  requests: RepairRequest[]
  /** Every (workspace, feature, task) the wake re-read from a ticket file. */
  liveTicketReads: { workspace: string; feature: string; task: string }[]
  /** Every feature whose run record the wake re-read. */
  liveRunReads: { workspace: string; feature: string }[]
  /** The owner filter passed to every tasks.needYou scan. */
  needYouOwners: (NeedYouOwner | undefined)[]
  /** Durable draft reminder journal this harness reads and writes. */
  draftReminderFile: string
}

let reminderFileCounter = 0

/** Unique temp journal path for tests that do not model a shared restart file. */
function tempReminderFile(): string {
  reminderFileCounter += 1
  return join(tmpdir(), `planning-wakeup-reminders-${String(process.pid)}-${String(reminderFileCounter)}.json`)
}

function harness(options: HarnessOptions = {}): Harness {
  const deliveries: SessionNotificationDelivery[] = []
  const warnings: string[] = []
  const rows = options.rows ?? []
  const requests = options.requests ?? []
  const liveTicketReads: Harness['liveTicketReads'] = []
  const liveRunReads: Harness['liveRunReads'] = []
  const needYouOwners: (NeedYouOwner | undefined)[] = []
  const records = options.records ?? [{ root: WORKSPACE, planningSessionId: SESSION }]
  const draftReminderFile = options.draftReminderFile ?? tempReminderFile()
  const agent = { id: SESSION, status: options.busy === true ? 'running' : 'idle' } as unknown as Agent
  const deps: PlanningWakeupDeps = {
    workspaces: {
      async list() {
        return { workspaces: records }
      },
    },
    tasks: {
      async needYou(input) {
        // The scan Agent must always name the Workspace's own Domain Lead.
        assert.equal(String(input.agent.id), records[0]?.planningSessionId)
        assert.equal(input.workspace, records[0]?.root)
        needYouOwners.push(input.owner)
        return { tasks: rows }
      },
    },
    repairRequests: {
      async read() {
        return {
          version: 1,
          requests: Object.fromEntries(requests.map(request => [request.id, request])),
        }
      },
    },
    live: {
      async ticket(input) {
        liveTicketReads.push({ workspace: input.workspace, feature: input.feature, task: input.task })
        const overrides = options.liveTickets ?? {}
        if (Object.prototype.hasOwnProperty.call(overrides, input.task)) {
          return overrides[input.task] ?? undefined
        }
        // Default: the scanned row doubles as its own live value, so tests that
        // are not about staleness keep exercising the normal path.
        const row = rows.find(candidate => candidate.id === input.task)
        return row === undefined
          ? undefined
          : {
            execution: row.execution,
            ...(row.waitsFor === undefined ? {} : { waitsFor: row.waitsFor }),
          }
      },
      async run(input) {
        liveRunReads.push({ workspace: input.workspace, feature: input.feature })
        return options.liveRuns?.[input.feature]
      },
    },
    runtime: {
      agent: sessionId => (options.cold === true ? undefined : (sessionId === SESSION ? agent : undefined)),
      async deliver(delivery) {
        // The shared card layer builds the card; this harness stands in for
        // the Host's resolveAgent + Agent.followup seam.
        assert.equal(delivery.target.kind, 'agent')
        deliveries.push(delivery)
      },
      warn(message) {
        warnings.push(message)
      },
    },
    debounceMs: options.debounceMs ?? 20,
    now: options.now ?? (() => NOW),
    ...(options.owner === undefined ? {} : { owner: options.owner }),
    // Existing tests are not about the periodic check: keep it out of their way.
    draftCheckIntervalMs: options.draftCheckIntervalMs ?? 60_000,
    draftReminderStore: new DraftFinalisationReminderStore(draftReminderFile),
  }
  return {
    wakeup: createPlanningWakeup(deps),
    deliveries,
    warnings,
    rows,
    requests,
    liveTicketReads,
    liveRunReads,
    needYouOwners,
    draftReminderFile,
  }
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms))
}

/** Real temp Workspace root; each named feature gets a live unarchived directory. */
async function activeWorkspace(...features: string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'planning-wakeup-live-'))
  for (const feature of features) {
    await mkdir(join(root, '.scratch', feature), { recursive: true })
  }
  return root
}

async function writeTicket(root: string, number = '01'): Promise<string> {
  const directory = join(root, '.scratch', 'demo', 'issues')
  await mkdir(directory, { recursive: true })
  const path = join(directory, `${number}-build-widget.md`)
  await writeFile(path, TICKET.replace('# 01:', `# ${number}:`), 'utf8')
  return path
}

/** Real ticket file content in an explicit execution state (null omits the field). */
function draftTicketBody(
  number = '01',
  title = 'Build the widget',
  execution: 'draft' | 'pending' | null = 'draft',
): string {
  const executionLine = execution === null ? '' : `**Execution:** ${execution}\n\n`
  return `# ${number}: ${title}

**What to build:** ${title}.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

${executionLine}- [ ] Build it
`
}

/** Write one real ticket file directly to disk (no superagent_task call). */
async function writeDraftTicket(
  root: string,
  number = '01',
  options: { feature?: string; title?: string; execution?: 'draft' | 'pending' | null } = {},
): Promise<string> {
  const feature = options.feature ?? 'demo'
  const directory = join(root, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  const path = join(directory, `${number}-build-widget.md`)
  const execution = options.execution === undefined ? 'draft' : options.execution
  await writeFile(path, draftTicketBody(number, options.title ?? 'Build the widget', execution), 'utf8')
  return path
}

async function waitForAsync(predicate: () => Promise<boolean>, label: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

function fakeTaskOperations(root: string, signal: TaskPlanningSignal) {
  const ctx = { logger: { warn() {} } } as unknown as Context
  const workspace = {
    async requireBoundMain() {
      return { workspace: { root } }
    },
  } as unknown as WorkspaceOperations
  const agent = {
    session: { header: { id: 'planning-session-1', origin: 'normal' } },
  } as unknown as Agent
  return { operations: createTaskOperations(ctx, workspace, signal), agent }
}

test('set_execution moving a Task to blocked signals the wake-up once, after the write', async () => {
  const root = await mkdtemp(join(tmpdir(), 'planning-wakeup-blocked-'))
  const path = await writeTicket(root)
  const signals: Parameters<TaskPlanningSignal['taskStateChanged']>[0][] = []
  const { operations, agent } = fakeTaskOperations(root, {
    taskStateChanged(input) {
      signals.push(input)
    },
  })

  const running = await operations.setExecution({
    agent,
    feature: 'demo',
    task: '01',
    state: 'running',
    worker: 'worker-1',
  })
  assert.equal(running.changed, true)
  assert.deepEqual(signals, [], 'running is not a person state and never wakes the planner')

  const blocked = await operations.setExecution({
    agent,
    feature: 'demo',
    task: '01',
    state: 'blocked',
  })
  assert.equal(blocked.changed, true)
  assert.deepEqual(signals, [{
    workspace: root,
    feature: 'demo',
    task: 'demo/01',
    execution: 'blocked',
  }])
  const content = await readFile(path, 'utf8')
  assert.match(content, /\*\*Execution:\*\* blocked/u)
})

test('set_execution moving a Task to needs-decision signals once and other states stay silent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'planning-wakeup-decision-'))
  await writeTicket(root)
  const signals: Parameters<TaskPlanningSignal['taskStateChanged']>[0][] = []
  const { operations, agent } = fakeTaskOperations(root, {
    taskStateChanged(input) {
      signals.push(input)
    },
  })

  await operations.setExecution({ agent, feature: 'demo', task: '01', state: 'running', worker: 'worker-1' })
  await operations.setExecution({ agent, feature: 'demo', task: '01', state: 'needs-decision' })
  assert.deepEqual(signals, [{
    workspace: root,
    feature: 'demo',
    task: 'demo/01',
    execution: 'needs-decision',
  }])

  // failed is a person state too, but only blocked / needs-decision are wake
  // sources: no signal for the second Task.
  await writeTicket(root, '02')
  await operations.setExecution({ agent, feature: 'demo', task: '02', state: 'running', worker: 'worker-1' })
  await operations.setExecution({ agent, feature: 'demo', task: '02', state: 'failed' })
  assert.equal(signals.length, 1, 'failed is not a wake source')
})

test('append_report with a blocked or needs-decision status signals after the write, and an identical repeat stays silent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'planning-wakeup-report-'))
  await writeTicket(root)
  const signals: Parameters<TaskPlanningSignal['taskStateChanged']>[0][] = []
  const { operations, agent } = fakeTaskOperations(root, {
    taskStateChanged(input) {
      signals.push(input)
    },
  })
  await operations.setExecution({ agent, feature: 'demo', task: '01', state: 'running', worker: 'worker-1' })

  const report = {
    agent,
    feature: 'demo',
    task: '01',
    status: 'blocked' as const,
    worker: 'worker-1',
    summary: 'A merge conflict needs a person.',
  }
  await operations.appendReport(report)
  assert.deepEqual(signals, [{
    workspace: root,
    feature: 'demo',
    task: 'demo/01',
    execution: 'blocked',
  }])

  // The exact same Report is idempotent, so it must not wake the planner twice.
  await operations.appendReport(report)
  assert.equal(signals.length, 1)

  await operations.appendReport({ ...report, status: 'done', summary: 'Resolved by the Worker.' })
  assert.equal(signals.length, 1, 'a done Report never wakes the planner')
})

test('a change in the computed need_you set is delivered once as a compact Host notification card', async () => {
  const { wakeup, deliveries, rows } = harness()
  const first = await wakeup.scan()
  assert.deepEqual(first.delivered, [], 'an empty inventory never produces a wake')
  assert.equal(deliveries.length, 0)

  rows.push(ticketRow('demo/01', 'blocked'))
  const second = await wakeup.scan()
  assert.equal(deliveries.length, 1)
  assert.equal(second.delivered.length, 1)
  assert.equal(second.delivered[0]?.planningSessionId, SESSION)

  const delivery = deliveries[0]!
  assert.equal(delivery.target.sessionId, SESSION)
  assert.equal(delivery.target.kind, 'agent')
  const card = deliveryCard(delivery)
  assert.equal(card.v, 1)
  assert.equal(card.k, PLANNING_WAKEUP_NOTIFICATION_KIND)
  assert.equal(card.l, `${PLANNING_WAKEUP_LANE_PREFIX}${WORKSPACE}`)
  assert.equal(card.f, PLANNING_WAKEUP_FEATURE)
  assert.match(card.ver, /^[0-9a-f]{64}$/u)
  assert.equal(card.at, NOW.toISOString())
  assert.equal(card.p.length <= 160, true)
  assert.ok(card.c >= card.p.length)
  assert.match(card.p, /demo\/01 \(blocked, waiting for blocked\)/u)
  assert.match(card.n, /superagent_repair/u)
  assert.equal(card.r.t, 'superagent_repair')
  assert.equal(card.r.a, 'read')
  assert.equal(card.r.w, WORKSPACE)
  assert.deepEqual(cardTickets(card), [{ i: 'demo/01', f: 'demo', e: 'blocked', w: 'blocked' }])
  assert.deepEqual(cardRequests(card), [])
  assert.equal(JSON.stringify(card).includes('SUPERAGENT_REPAIR'), false,
    'the old protocol marker is gone from the model-facing text')
  assert.equal(JSON.stringify(card).includes('phenomenon'), false,
    'long request detail stays behind the read pointer')

  assert.deepEqual(second.delivered[0]?.items, [{
    kind: 'ticket',
    workspace: WORKSPACE,
    feature: 'demo',
    task: 'demo/01',
    execution: 'blocked',
    waitsFor: 'blocked',
  }])
  assert.equal(second.delivered[0]?.version, planningWakeupStateVersion(second.delivered[0]!.items))
  assert.equal(second.delivered[0]?.version, card.ver)
  assert.equal(second.delivered[0]?.capturedAt, card.at)
  assert.deepEqual(second.delivered[0]?.card, card)

  // The same inventory is not a change: no repeated delivery.
  await wakeup.scan()
  assert.equal(deliveries.length, 1)

  rows.push(ticketRow('demo/02', 'needs-decision'))
  await wakeup.scan()
  assert.equal(deliveries.length, 2, 'a genuinely changed set is delivered again')
  assert.equal(cardTickets(deliveryCard(deliveries[1]!)).length, 2)
})

test('several events inside the debounce window merge into exactly one notification card', async () => {
  const { wakeup, deliveries } = harness({
    rows: [
      ticketRow('demo/01', 'blocked'),
      ticketRow('demo/02', 'needs-decision'),
      ticketRow('demo/03', 'blocked'),
    ],
    debounceMs: 30,
  })
  wakeup.taskStateChanged({ workspace: WORKSPACE, feature: 'demo', task: 'demo/01', execution: 'blocked' })
  wakeup.taskStateChanged({ workspace: WORKSPACE, feature: 'demo', task: 'demo/02', execution: 'needs-decision' })
  wakeup.taskStateChanged({ workspace: WORKSPACE, feature: 'demo', task: 'demo/03', execution: 'blocked' })

  await waitFor(() => deliveries.length === 1, 'one merged wake')
  await sleep(80)
  assert.equal(deliveries.length, 1, 'the whole batch produces one card, not one per Task')
  assert.deepEqual(cardTickets(deliveryCard(deliveries[0]!)).map(ticket => ticket.i), [
    'demo/01',
    'demo/02',
    'demo/03',
  ])
})

test('a card reports the state read at card-generation time, not the state captured when the event fired', async () => {
  const root = await activeWorkspace('demo')
  const { wakeup, deliveries, rows, requests } = harness({
    records: [{ root, planningSessionId: SESSION }],
    rows: [ticketRow('demo/01', 'blocked')],
    requests: [requestRecord({ workspace: root })],
    // Long enough that only the explicit flush() below delivers the batch.
    debounceMs: 10_000,
  })

  // The events fire while the ticket is still blocked and the request is open.
  wakeup.taskStateChanged({ workspace: root, feature: 'demo', task: 'demo/01', execution: 'blocked' })
  wakeup.repairRequestRecorded({ workspace: root, requestId: 'request-1' })

  // Before the batch is flushed the ticket moves on and the request settles.
  // The event payload ("blocked") and the earlier open request are both stale.
  rows[0] = ticketRow('demo/01', 'needs-decision')
  requests[0] = requestRecord({ workspace: root, status: 'accepted' })

  const result = await wakeup.flush()
  assert.equal(deliveries.length, 1)
  assert.equal(result.delivered.length, 1)

  const delivery = deliveries[0]!
  const card = deliveryCard(delivery)
  assert.deepEqual(cardTickets(card), [{ i: 'demo/01', f: 'demo', e: 'needs-decision', w: 'answer' }])
  assert.deepEqual(cardRequests(card), [])
  assert.match(card.p, /demo\/01 \(needs-decision, waiting for answer\)/u)
  assert.match(card.p, /0 open repair request\(s\)/u)

  // The card carries the content version of exactly this live snapshot, so it
  // is comparable with a projection recomputed from the current state.
  assert.equal(card.ver, planningWakeupStateVersion(result.delivered[0]!.items))
  assert.match(card.ver, /^[0-9a-f]{64}$/u)
  assert.equal(result.delivered[0]?.version, card.ver)
  assert.equal(result.delivered[0]?.capturedAt, card.at)
  assert.equal(Number.isFinite(Date.parse(card.at)), true, 'the card says when the values were read')

  // Re-delivering the same wake stays idempotent: a repeated event and an
  // unchanged scan neither send another card nor change the version.
  wakeup.taskStateChanged({ workspace: root, feature: 'demo', task: 'demo/01', execution: 'blocked' })
  const repeated = await wakeup.flush()
  assert.deepEqual(repeated.delivered, [])
  assert.deepEqual((await wakeup.scan()).delivered, [])
  assert.equal(deliveries.length, 1, 'the same unchanged wake is never delivered twice')

  // When the state moves again, the card's version no longer matches the
  // current projection: a recipient can tell the earlier card is stale.
  rows[0] = ticketRow('demo/01', 'blocked')
  const currentItems: PlanningWakeupItem[] = [{
    kind: 'ticket',
    workspace: root,
    feature: 'demo',
    task: 'demo/01',
    execution: 'blocked',
    waitsFor: 'blocked',
  }]
  assert.notEqual(planningWakeupStateVersion(currentItems), card.ver)

  // The next event again carries a stale payload (needs-decision); the new
  // card still reports the live blocked state and a fresh version.
  wakeup.taskStateChanged({ workspace: root, feature: 'demo', task: 'demo/01', execution: 'needs-decision' })
  await wakeup.flush()
  assert.equal(deliveries.length, 2)
  const next = deliveryCard(deliveries[1]!)
  assert.equal(next.ver, planningWakeupStateVersion(currentItems))
  assert.notEqual(next.ver, card.ver)
  assert.deepEqual(cardTickets(next), [{ i: 'demo/01', f: 'demo', e: 'blocked', w: 'blocked' }])
})

test('the wake state version is a deterministic content fingerprint of the live state values', () => {
  const items: PlanningWakeupItem[] = [
    {
      kind: 'ticket',
      workspace: WORKSPACE,
      feature: 'demo',
      task: 'demo/01',
      execution: 'blocked',
      waitsFor: 'blocked',
    },
    {
      kind: 'request',
      workspace: WORKSPACE,
      feature: 'demo',
      task: 'demo/02',
      requestId: 'request-2',
      requestKind: 'ticket',
      risk: 'routine',
      status: 'open',
    },
  ]
  const ticket = items[0] as Extract<PlanningWakeupItem, { kind: 'ticket' }>
  const request = items[1] as Extract<PlanningWakeupItem, { kind: 'request' }>
  const version = planningWakeupStateVersion(items)
  assert.match(version, /^[0-9a-f]{64}$/u)
  assert.equal(planningWakeupStateVersion([...items].reverse()), version, 'the version is order-independent')
  assert.notEqual(
    planningWakeupStateVersion([{ ...ticket, execution: 'needs-decision', waitsFor: 'answer' }, request]),
    version,
    'a changed ticket state value changes the version',
  )
  assert.notEqual(
    planningWakeupStateVersion([ticket, { ...request, status: 'accepted' }]),
    version,
    'a changed request status changes the version',
  )
})

test('an empty inventory never produces a card even when an event fired', async () => {
  const { wakeup, deliveries } = harness()
  wakeup.taskStateChanged({ workspace: WORKSPACE, feature: 'demo', task: 'demo/01', execution: 'blocked' })
  const result = await wakeup.flush()
  await sleep(60)
  assert.deepEqual(result.delivered, [])
  assert.deepEqual(deliveries, [])
})

test('a wake drops a ticket that already terminated even when the scan still lists it', async () => {
  const { wakeup, deliveries, liveTicketReads } = harness({
    rows: [ticketRow('demo/01', 'blocked')],
    liveTickets: { 'demo/01': { execution: 'done', stage: 'ended' } },
  })
  wakeup.taskStateChanged({ workspace: WORKSPACE, feature: 'demo', task: 'demo/01', execution: 'blocked' })
  const result = await wakeup.flush()
  assert.deepEqual(result.delivered, [])
  assert.deepEqual(deliveries, [], 'an all-stale inventory sends no message at all')
  assert.deepEqual(
    liveTicketReads,
    [{ workspace: WORKSPACE, feature: 'demo', task: 'demo/01' }],
    'the decision re-read the ticket file instead of trusting the scanned row',
  )
})

test('a wake keeps only the entries that still need a person and carries their live values', async () => {
  const { wakeup, deliveries } = harness({
    rows: [ticketRow('demo/01', 'blocked'), ticketRow('demo/02', 'blocked')],
    liveTickets: {
      'demo/01': { execution: 'done', stage: 'ended' },
      'demo/02': { execution: 'needs-decision', waitsFor: 'answer', stage: 'person' },
    },
  })
  wakeup.taskStateChanged({ workspace: WORKSPACE, feature: 'demo', task: 'demo/01', execution: 'blocked' })
  const result = await wakeup.flush()
  assert.equal(deliveries.length, 1)
  assert.equal(result.delivered.length, 1)
  const card = deliveryCard(deliveries[0]!)
  assert.deepEqual(cardTickets(card), [{ i: 'demo/02', f: 'demo', e: 'needs-decision', w: 'answer' }],
    'the terminated ticket is gone and the live needs-decision value is delivered')
  assert.match(card.p, /demo\/02 \(needs-decision, waiting for answer\)/u)
  assert.doesNotMatch(card.p, /demo\/01/u)
})

test('settling the delivered entries sends nothing, and a newly blocked ticket is still delivered', async () => {
  const root = await activeWorkspace('demo')
  const { wakeup, deliveries, rows, requests } = harness({
    records: [{ root, planningSessionId: SESSION }],
    rows: [ticketRow('demo/01', 'blocked')],
    requests: [requestRecord({ workspace: root })],
  })
  wakeup.taskStateChanged({ workspace: root, feature: 'demo', task: 'demo/01', execution: 'blocked' })
  wakeup.repairRequestRecorded({ workspace: root, requestId: 'request-1' })
  await wakeup.flush()
  assert.equal(deliveries.length, 1)
  assert.deepEqual(cardTickets(deliveryCard(deliveries[0]!)), [
    { i: 'demo/01', f: 'demo', e: 'blocked', w: 'blocked' },
  ])
  assert.deepEqual(cardRequests(deliveryCard(deliveries[0]!)), [
    { i: 'request-1', f: 'demo', t: 'demo/01', k: 'ticket', r: 'routine' },
  ])

  // Everything the first card named is terminal now: the ticket is done and the
  // request is accepted. A new scan over the same stale snapshot must stay
  // silent instead of re-delivering the old inventory.
  rows[0] = ticketRow('demo/01', 'done')
  requests[0] = requestRecord({ workspace: root, status: 'accepted' })
  wakeup.taskStateChanged({ workspace: root, feature: 'demo', task: 'demo/01', execution: 'blocked' })
  const stale = await wakeup.flush()
  assert.deepEqual(stale.delivered, [])
  assert.equal(deliveries.length, 1, 'an all-stale wake is never delivered')

  // A genuinely new blocked ticket is a new inventory and is delivered alone.
  rows.push(ticketRow('demo/02', 'blocked'))
  wakeup.taskStateChanged({ workspace: root, feature: 'demo', task: 'demo/02', execution: 'blocked' })
  const fresh = await wakeup.flush()
  assert.equal(deliveries.length, 2)
  assert.equal(fresh.delivered.length, 1)
  assert.deepEqual(cardTickets(deliveryCard(deliveries[1]!)), [
    { i: 'demo/02', f: 'demo', e: 'blocked', w: 'blocked' },
  ])
  assert.deepEqual(cardRequests(deliveryCard(deliveries[1]!)), [], 'the settled request is gone from the card')
})

test('a run-derived row is delivered only while its run still needs a person', async () => {
  const runs: Record<string, PlanningWakeupLiveRun> = { demo: { status: 'running' } }
  const { wakeup, deliveries, liveRunReads } = harness({
    rows: [{
      id: 'run-dispatch-failed:demo',
      feature: 'demo',
      execution: 'failed',
      waitsFor: 'blocked',
      rowKind: 'derived',
    }],
    liveRuns: runs,
  })
  wakeup.taskStateChanged({ workspace: WORKSPACE, feature: 'demo', task: 'demo/01', execution: 'failed' })
  const stale = await wakeup.flush()
  assert.deepEqual(stale.delivered, [])
  assert.deepEqual(deliveries, [], 'a run that moved on does not derive a wake row')
  assert.deepEqual(liveRunReads, [{ workspace: WORKSPACE, feature: 'demo' }])

  runs.demo = { status: 'stopped', stopReason: 'dispatch-failed' }
  wakeup.taskStateChanged({ workspace: WORKSPACE, feature: 'demo', task: 'demo/01', execution: 'failed' })
  const fresh = await wakeup.flush()
  assert.equal(deliveries.length, 1)
  assert.equal(fresh.delivered.length, 1)
  assert.deepEqual(cardTickets(deliveryCard(deliveries[0]!)).map(ticket => ticket.i), [
    'run-dispatch-failed:demo',
  ])
})

test('a stale entry beside a live one keeps the wake idempotent across unchanged scans', async () => {
  const { wakeup, deliveries } = harness({
    rows: [ticketRow('demo/01', 'blocked'), ticketRow('demo/02', 'blocked')],
    liveTickets: { 'demo/01': { execution: 'done', stage: 'ended' } },
  })
  const first = await wakeup.scan()
  assert.equal(first.delivered.length, 1)
  assert.deepEqual(cardTickets(deliveryCard(deliveries[0]!)).map(ticket => ticket.i), ['demo/02'])

  const second = await wakeup.scan()
  assert.deepEqual(second.delivered, [], 'the same filtered inventory is not delivered twice')
  assert.equal(deliveries.length, 1)
})

test('a busy Domain Lead still receives the notification without interrupting the turn', async () => {
  const { wakeup, deliveries } = harness({
    rows: [ticketRow('demo/01', 'blocked')],
    busy: true,
  })
  wakeup.taskStateChanged({ workspace: WORKSPACE, feature: 'demo', task: 'demo/01', execution: 'blocked' })
  const result = await wakeup.flush()
  assert.equal(result.delivered.length, 1)
  assert.equal(result.delivered[0]?.busy, true)
  assert.equal(deliveries.length, 1)
  assert.equal(deliveries[0]?.target.kind, 'agent',
    'the shared layer queues a followup; it never steers the current turn')
})

test('an open repair request wakes the Domain Lead and a changed request count wakes it again', async () => {
  const root = await activeWorkspace('demo')
  const { wakeup, deliveries, requests } = harness({
    records: [{ root, planningSessionId: SESSION }],
  })
  wakeup.repairRequestRecorded({ workspace: root, requestId: 'request-1' })
  await wakeup.flush()
  assert.equal(deliveries.length, 0, 'a request that is not in the ledger is an empty inventory')

  requests.push(requestRecord({ workspace: root }))
  wakeup.repairRequestRecorded({ workspace: root, requestId: 'request-1' })
  await wakeup.flush()
  assert.equal(deliveries.length, 1)
  const card = deliveryCard(deliveries[0]!)
  assert.deepEqual(cardRequests(card), [
    { i: 'request-1', f: 'demo', t: 'demo/01', k: 'ticket', r: 'routine' },
  ])
  assert.deepEqual(cardTickets(card), [])
  assert.match(card.p, /0 need_you ticket\(s\) and 1 open repair request\(s\)/u)
  assert.match(card.p, /1 open \(0 major, 1 routine\)/u)

  // Refreshing the same open request is not a new inventory.
  wakeup.repairRequestRecorded({ workspace: root, requestId: 'request-1' })
  await wakeup.flush()
  assert.equal(deliveries.length, 1)

  requests.push(requestRecord({ id: 'request-2', workspace: root, task: 'demo/02', risk: 'major', kind: 'authorization' }))
  wakeup.repairRequestRecorded({ workspace: root, requestId: 'request-2' })
  await wakeup.flush()
  assert.equal(deliveries.length, 2, 'a new open request changes the request count and wakes again')
  const next = deliveryCard(deliveries[1]!)
  assert.match(next.p, /2 open repair request\(s\)/u)
  assert.match(next.p, /1 major, 1 routine/u)
  assert.deepEqual(cardRequests(next).map(request => request.i), ['request-1', 'request-2'])
})

test('archived and deleted feature requests never enter the wake inventory, action items or trigger a wake', async () => {
  const root = await activeWorkspace()
  const scratch = join(root, '.scratch')
  // Cold-stored archive: marker stays in the live directory, content moved out.
  await mkdir(join(scratch, 'cold'), { recursive: true })
  await writeFile(join(scratch, 'cold', '.archive.json'), JSON.stringify({
    archivedAt: '2026-12-30T00:00:00.000Z',
    archivedBy: 'planning-session',
    feature: 'cold',
    workspace: root,
  }), 'utf8')
  await mkdir(join(scratch, 'archive', 'cold', 'issues'), { recursive: true })
  // Legacy marker-only archive: marker sits beside still-live content.
  await mkdir(join(scratch, 'legacy', 'issues'), { recursive: true })
  await writeFile(join(scratch, 'legacy', '.archive.json'), JSON.stringify({ feature: 'legacy' }), 'utf8')
  await writeFile(join(scratch, 'legacy', 'spec.md'), '# legacy spec\n', 'utf8')
  // Deleted feature `smoke` has no live directory at all.
  const requests = [
    requestRecord({ id: 'open-cold', workspace: root, feature: 'cold', task: 'cold/01' }),
    requestRecord({ id: 'open-legacy', workspace: root, feature: 'legacy', task: 'legacy/01' }),
    requestRecord({ id: 'open-smoke', workspace: root, feature: 'smoke', task: 'smoke/01' }),
  ]
  const before = JSON.parse(JSON.stringify(requests)) as RepairRequest[]
  const { wakeup, deliveries } = harness({
    records: [{ root, planningSessionId: SESSION }],
    requests,
  })

  // Only archived / deleted open requests: nothing is delivered at all.
  wakeup.repairRequestRecorded({ workspace: root, requestId: 'open-cold' })
  const archivedOnly = await wakeup.flush()
  assert.deepEqual(archivedOnly.delivered, [])
  assert.deepEqual(deliveries, [], 'archived and deleted requests never trigger a wake')
  assert.deepEqual(requests, before, 'the ledger records stay open and byte-for-byte unchanged')

  // A genuinely active feature and its open request wake alone.
  await mkdir(join(scratch, 'live'), { recursive: true })
  requests.push(requestRecord({ id: 'open-live', workspace: root, feature: 'live', task: 'live/01' }))
  wakeup.repairRequestRecorded({ workspace: root, requestId: 'open-live' })
  const active = await wakeup.flush()
  assert.equal(active.delivered.length, 1)
  assert.equal(deliveries.length, 1)
  assert.deepEqual(
    active.delivered[0]!.items.map(item => item.kind === 'request' ? item.requestId : item.task),
    ['open-live'],
    'only the active feature request enters the inventory',
  )
  const card = deliveryCard(deliveries[0]!)
  assert.deepEqual(cardRequests(card), [
    { i: 'open-live', f: 'live', t: 'live/01', k: 'ticket', r: 'routine' },
  ], 'archived and deleted requests stay out of the action items')
  assert.match(card.p, /0 need_you ticket\(s\) and 1 open repair request\(s\)/u)
  assert.match(card.p, /1 open \(0 major, 1 routine\)/u)

  // Refreshing or recording an archived request leaves the active inventory
  // unchanged and never delivers again.
  wakeup.repairRequestRecorded({ workspace: root, requestId: 'open-cold' })
  const repeated = await wakeup.flush()
  assert.deepEqual(repeated.delivered, [])
  assert.equal(deliveries.length, 1, 'an unchanged active inventory is not delivered twice')
  requests.push(requestRecord({ id: 'open-cold-2', workspace: root, feature: 'cold', task: 'cold/02' }))
  wakeup.repairRequestRecorded({ workspace: root, requestId: 'open-cold-2' })
  const unchanged = await wakeup.flush()
  assert.deepEqual(unchanged.delivered, [])
  assert.equal(deliveries.length, 1, 'a new archived request does not look like a new inventory')

  // A new active request still changes the inventory and wakes again with only active items.
  requests.push(requestRecord({
    id: 'open-live-2',
    workspace: root,
    feature: 'live',
    task: 'live/02',
    risk: 'major',
    kind: 'authorization',
  }))
  wakeup.repairRequestRecorded({ workspace: root, requestId: 'open-live-2' })
  const grew = await wakeup.flush()
  assert.equal(grew.delivered.length, 1)
  assert.equal(deliveries.length, 2, 'a new active request wakes again')
  const next = deliveryCard(deliveries[1]!)
  assert.deepEqual(cardRequests(next).map(request => request.i), ['open-live', 'open-live-2'])
  assert.match(next.p, /2 open repair request\(s\)/u)
  assert.match(next.p, /1 major, 1 routine/u)
  assert.deepEqual(requests.slice(0, 3), before, 'archived and deleted ledger records were never rewritten')
  wakeup.stop()
})

test('the startup scan re-delivers a Task that turned blocked while the Host was down', async () => {
  const { wakeup, deliveries } = harness({ rows: [ticketRow('demo/07', 'blocked')] })
  const result = await wakeup.scan()
  assert.equal(result.delivered.length, 1)
  assert.equal(deliveries.length, 1)
  assert.match(deliveryCard(deliveries[0]!).p, /demo\/07/u)

  // A second boot-style scan over the unchanged inventory must not repeat it.
  await wakeup.scan()
  assert.equal(deliveries.length, 1)
})

test('a cold Domain Lead is still resolved by the Host notification delivery', async () => {
  const { wakeup, deliveries } = harness({ rows: [ticketRow('demo/01', 'blocked')], cold: true })
  wakeup.taskStateChanged({ workspace: WORKSPACE, feature: 'demo', task: 'demo/01', execution: 'blocked' })
  const result = await wakeup.flush()
  assert.equal(deliveries.length, 1, 'a cold Session is resumed by the delivery, not skipped')
  assert.equal(deliveries[0]?.target.sessionId, SESSION)
  assert.equal(result.delivered[0]?.busy, false)
})

test('a workspace without a Domain Lead is skipped instead of delivering to nobody', async () => {
  const { wakeup, deliveries } = harness({
    records: [{ root: WORKSPACE }],
    rows: [ticketRow('demo/01', 'blocked')],
  })
  const result = await wakeup.scan()
  assert.deepEqual(result.delivered, [])
  assert.deepEqual(result.skipped, [{ workspace: WORKSPACE, reason: 'no-planning-session' }])
  assert.deepEqual(deliveries, [])
})

test('the notification builder refuses an empty inventory and keeps only necessary action fields', () => {
  assert.throws(
    () => buildPlanningWakeupNotification({ workspace: WORKSPACE, items: [] }),
    /empty planning wake-up notification/u,
  )
  const items: PlanningWakeupItem[] = [
    {
      kind: 'ticket',
      workspace: WORKSPACE,
      feature: 'demo',
      task: 'demo/01',
      execution: 'blocked',
      waitsFor: 'blocked',
    },
    {
      kind: 'request',
      workspace: WORKSPACE,
      feature: 'demo',
      task: 'demo/02',
      requestId: 'request-2',
      requestKind: 'ticket',
      risk: 'routine',
      status: 'open',
    },
  ]
  const notification = buildPlanningWakeupNotification({
    workspace: WORKSPACE,
    items,
    capturedAt: NOW.toISOString(),
  })
  assert.equal(notification.kind, PLANNING_WAKEUP_NOTIFICATION_KIND)
  assert.equal(notification.lane, `${PLANNING_WAKEUP_LANE_PREFIX}${WORKSPACE}`)
  assert.equal(notification.feature, PLANNING_WAKEUP_FEATURE)
  assert.equal(notification.action, PLANNING_WAKEUP_ACTION)
  assert.equal(notification.disposition, 'actionable')
  assert.equal(notification.version, planningWakeupStateVersion(items))
  assert.deepEqual(notification.read, { t: 'superagent_repair', a: 'read', w: WORKSPACE })
  assert.match(notification.preview, /demo\/01 \(blocked, waiting for blocked\)/u)
  assert.match(notification.preview, /1 need_you ticket\(s\) and 1 open repair request\(s\)/u)
  assert.deepEqual(notification.actions?.tx, [{ i: 'demo/01', f: 'demo', e: 'blocked', w: 'blocked' }])
  assert.deepEqual(notification.actions?.rq, [
    { i: 'request-2', f: 'demo', t: 'demo/02', k: 'ticket', r: 'routine' },
  ])
  assert.equal(JSON.stringify(notification).includes('phenomenon'), false,
    'the builder never copies the long request text into the card')

  const card = buildSessionNotificationCard(notification, NOW)
  assert.equal(card.at, NOW.toISOString())
  assert.equal(card.c, notification.preview.replace(/\s+/gu, ' ').trim().length)
})

test('the scan binding accepts only the wake-up scan Agent for the matching Domain Lead', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'planning-wakeup-binding-')))
  const workspace = {
    async list() {
      return {
        workspaces: [{ root, title: 'bound', initEligible: false, origin: 'imported', registered: true, planningSessionId: 'main-1' }],
      }
    },
    async requireBoundMain() {
      throw new Error('the real binding was reached')
    },
  } as unknown as WorkspaceOperations
  const bound = withPlanningWakeupScanBinding(workspace)

  const accepted = await bound.requireBoundMain({ agent: planningWakeupScanAgent('main-1'), workspace: root })
  assert.equal(accepted.workspace.root, root)

  await assert.rejects(
    bound.requireBoundMain({ agent: planningWakeupScanAgent('main-2'), workspace: root }),
    /not-main-session/u,
  )
  // An ordinary Agent still uses the real binding, which this stub does not provide.
  await assert.rejects(
    bound.requireBoundMain({
      agent: { session: { header: { id: 'main-1', origin: 'normal' } } } as unknown as Agent,
      workspace: root,
    }),
    /the real binding was reached/u,
  )
})

test('an optional owner filter narrows the wake and the unfiltered card shape stays the same', async () => {
  const makeRows = (): PlanningWakeupTaskRow[] => [
    ticketRow('demo/01', 'blocked', { owner: 'domain-lead' }),
    ticketRow('demo/02', 'needs-decision', { owner: 'human' }),
  ]

  // No filter: every row still wakes, and the action fields carry no owner.
  const unfiltered = harness({ rows: makeRows(), debounceMs: 10_000 })
  unfiltered.wakeup.taskStateChanged({ workspace: WORKSPACE, feature: 'demo', task: 'demo/01', execution: 'blocked' })
  const all = await unfiltered.wakeup.flush()
  assert.equal(all.delivered.length, 1)
  const allCard = deliveryCard(unfiltered.deliveries[0]!)
  assert.deepEqual(cardTickets(allCard).map(ticket => ticket.i), ['demo/01', 'demo/02'])
  assert.equal(JSON.stringify(allCard).includes('owner'), false, 'the owner filter adds no field to the card')
  assert.equal(unfiltered.needYouOwners[0], undefined, 'no filter is passed to the scan when none is configured')

  // `domain-lead`: only the blocked (domain-lead) row is delivered.
  const domainLead = harness({ rows: makeRows(), owner: 'domain-lead', debounceMs: 10_000 })
  domainLead.wakeup.taskStateChanged({ workspace: WORKSPACE, feature: 'demo', task: 'demo/01', execution: 'blocked' })
  const onlyLead = await domainLead.wakeup.flush()
  assert.equal(onlyLead.delivered.length, 1)
  assert.equal(domainLead.needYouOwners[0], 'domain-lead', 'the filter is forwarded to TaskOperations.needYou')
  assert.deepEqual(cardTickets(deliveryCard(domainLead.deliveries[0]!)).map(ticket => ticket.i), ['demo/01'])

  // `human`: only the needs-decision (human) row is delivered.
  const human = harness({ rows: makeRows(), owner: 'human', debounceMs: 10_000 })
  human.wakeup.taskStateChanged({ workspace: WORKSPACE, feature: 'demo', task: 'demo/02', execution: 'needs-decision' })
  const onlyHuman = await human.wakeup.flush()
  assert.equal(onlyHuman.delivered.length, 1)
  assert.equal(human.needYouOwners[0], 'human')
  assert.deepEqual(cardTickets(deliveryCard(human.deliveries[0]!)).map(ticket => ticket.i), ['demo/02'])

  // A filter that matches nothing sends no wake at all (no empty card).
  const none = harness({ rows: makeRows(), owner: 'domain-lead', debounceMs: 10_000 })
  none.wakeup.taskStateChanged({ workspace: WORKSPACE, feature: 'demo', task: 'demo/02', execution: 'needs-decision' })
  // Make the only matching row stale so the filtered scan is empty.
  none.rows.length = 0
  const empty = await none.wakeup.flush()
  assert.deepEqual(empty.delivered, [])
  assert.deepEqual(none.deliveries, [])
})

test('scanDraftTickets reads only real draft ticket files of active unarchived features and never writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'planning-wakeup-scan-'))
  const scratch = join(root, '.scratch')
  await mkdir(join(scratch, 'alpha', 'issues'), { recursive: true })
  const explicitDraft = join(scratch, 'alpha', 'issues', '01-explicit-draft.md')
  const implicitDraft = join(scratch, 'alpha', 'issues', '02-implicit-draft.md')
  const pending = join(scratch, 'alpha', 'issues', '03-ready.md')
  const other = join(scratch, 'alpha', 'issues', 'notes.md')
  const explicitContent = draftTicketBody('01', 'Explicit draft', 'draft')
  const implicitContent = draftTicketBody('02', 'Implicit draft', null)
  await writeFile(explicitDraft, explicitContent, 'utf8')
  await writeFile(implicitDraft, implicitContent, 'utf8')
  await writeFile(pending, draftTicketBody('03', 'Ready ticket', 'pending'), 'utf8')
  await writeFile(other, draftTicketBody('04', 'Not a numbered ticket', 'draft'), 'utf8')

  // Cold-stored archive: marker stays in the live directory, content moved to
  // `.scratch/archive/<feature>/issues/`. Legacy marker-only archive keeps its
  // readable ticket beside the marker. Neither may enter the draft scan.
  const coldDraft = draftTicketBody('01', 'Cold draft', 'draft')
  await mkdir(join(scratch, 'cold'), { recursive: true })
  await writeFile(join(scratch, 'cold', '.archive.json'), JSON.stringify({
    archivedAt: '2026-12-30T00:00:00.000Z',
    archivedBy: 'planning-session',
    feature: 'cold',
    workspace: root,
  }), 'utf8')
  await mkdir(join(scratch, 'archive', 'cold', 'issues'), { recursive: true })
  const coldTicket = join(scratch, 'archive', 'cold', 'issues', '01-cold.md')
  await writeFile(coldTicket, coldDraft, 'utf8')
  const legacyDraft = draftTicketBody('01', 'Legacy draft', 'draft')
  await mkdir(join(scratch, 'legacy', 'issues'), { recursive: true })
  await writeFile(join(scratch, 'legacy', '.archive.json'), JSON.stringify({ feature: 'legacy' }), 'utf8')
  const legacyTicket = join(scratch, 'legacy', 'issues', '01-legacy.md')
  await writeFile(legacyTicket, legacyDraft, 'utf8')
  // A feature directory without an issues directory is a normal empty feature.
  await mkdir(join(scratch, 'empty'), { recursive: true })

  const drafts = await scanDraftTickets(root)
  assert.deepEqual(drafts.map(draft => ({
    workspace: draft.workspace,
    feature: draft.feature,
    task: draft.task,
  })), [
    { workspace: root, feature: 'alpha', task: 'alpha/01' },
    { workspace: root, feature: 'alpha', task: 'alpha/02' },
  ], 'only real draft tickets of active unarchived features are returned')
  assert.equal(drafts[0]?.contentVersion, draftTicketContentVersion(explicitContent))
  assert.equal(drafts[1]?.contentVersion, draftTicketContentVersion(implicitContent))
  assert.match(drafts[0]?.contentVersion ?? '', /^[0-9a-f]{64}$/u)

  // Read-only: every ticket file is byte-identical after the scan, including
  // the archived ones the scan must not touch.
  assert.equal(await readFile(explicitDraft, 'utf8'), explicitContent)
  assert.equal(await readFile(implicitDraft, 'utf8'), implicitContent)
  assert.equal(await readFile(pending, 'utf8'), draftTicketBody('03', 'Ready ticket', 'pending'))
  assert.equal(await readFile(coldTicket, 'utf8'), coldDraft)
  assert.equal(await readFile(legacyTicket, 'utf8'), legacyDraft)

  // A content change yields another version for that ticket only.
  const changedContent = `${explicitContent}\nExtra acceptance line.\n`
  await writeFile(explicitDraft, changedContent, 'utf8')
  const changed = await scanDraftTickets(root)
  assert.equal(changed[0]?.contentVersion, draftTicketContentVersion(changedContent))
  assert.notEqual(changed[0]?.contentVersion, drafts[0]?.contentVersion)
  assert.equal(changed[1]?.contentVersion, drafts[1]?.contentVersion)

  // A Workspace without `.scratch` is an empty result, not an error and not a
  // reason to create any directory.
  const bare = await mkdtemp(join(tmpdir(), 'planning-wakeup-scan-bare-'))
  assert.deepEqual(await scanDraftTickets(bare), [])
  await assert.rejects(readFile(join(bare, '.scratch', 'missing'), 'utf8'), /ENOENT/u)
})

test('the wake card adds draft todo items with the [DL-DECISION] next step and versions them over the snapshot', () => {
  const draft: PlanningWakeupItem = {
    kind: 'draft',
    workspace: WORKSPACE,
    feature: 'demo',
    task: 'demo/01',
    version: 'a'.repeat(64),
  }
  const notification = buildPlanningWakeupNotification({
    workspace: WORKSPACE,
    items: [draft],
    capturedAt: NOW.toISOString(),
  })
  assert.equal(notification.kind, PLANNING_WAKEUP_NOTIFICATION_KIND)
  assert.equal(notification.action, PLANNING_WAKEUP_ACTION)
  assert.equal(notification.version, planningWakeupStateVersion([draft]))
  assert.deepEqual(notification.actions?.tx, [], 'a draft is not a need_you ticket')
  assert.deepEqual(notification.actions?.rq, [])
  assert.deepEqual(notification.actions?.dr, [{ i: 'demo/01', f: 'demo', v: 'a'.repeat(64) }])
  assert.match(notification.preview, /demo\/01/u)
  assert.match(notification.preview, /\[DL-DECISION\]/u)
  assert.match(notification.next, /\[DL-DECISION\]/u)
  assert.match(notification.next, /ask_user_question/u)
  assert.match(notification.next, /finalisation question/u)
  assert.match(notification.next, /Do not finalise/u)
  assert.notEqual(
    planningWakeupStateVersion([{ ...draft, version: 'b'.repeat(64) }]),
    notification.version,
    'a changed draft content version yields another card version',
  )

  // Without a draft the card keeps the exact pre-existing action keys and
  // next-step text: no `dr` field and no finalisation instruction appear.
  const plain = buildPlanningWakeupNotification({
    workspace: WORKSPACE,
    items: [{
      kind: 'ticket',
      workspace: WORKSPACE,
      feature: 'demo',
      task: 'demo/01',
      execution: 'blocked',
      waitsFor: 'blocked',
    }],
    capturedAt: NOW.toISOString(),
  })
  assert.equal(Object.prototype.hasOwnProperty.call(plain.actions, 'dr'), false)
  assert.doesNotMatch(plain.next, /DL-DECISION/u)
  assert.doesNotMatch(plain.preview, /Draft tickets/u)
  assert.equal(PLANNING_WAKEUP_DRAFT_CHECK_INTERVAL_MS, 5000, 'the default draft check interval is bounded')
})

test('a directly written draft ticket is reminded once by the periodic Host check without any Task signal', async () => {
  const root = await activeWorkspace('demo')
  const path = await writeDraftTicket(root, '01')
  const content = await readFile(path, 'utf8')
  const h = harness({
    records: [{ root, planningSessionId: SESSION }],
    draftCheckIntervalMs: 20,
    debounceMs: 10,
  })
  try {
    await waitFor(() => h.deliveries.length === 1, 'the draft finalisation reminder')
    const delivery = h.deliveries[0]!
    const card = deliveryCard(delivery)
    assert.equal(delivery.target.kind, 'agent')
    assert.equal(delivery.target.sessionId, SESSION, 'the reminder only targets this Workspace planningSessionId')
    assert.equal(card.k, PLANNING_WAKEUP_NOTIFICATION_KIND)
    assert.equal(card.l, `${PLANNING_WAKEUP_LANE_PREFIX}${root}`)
    assert.deepEqual(cardTickets(card), [], 'a draft never becomes a need_you ticket item')
    assert.deepEqual(cardRequests(card), [])
    assert.deepEqual(card.a.dr, [{
      i: 'demo/01',
      f: 'demo',
      v: draftTicketContentVersion(content),
    }])
    assert.match(card.n, /\[DL-DECISION\]/u)
    assert.match(card.n, /ask_user_question/u)
    assert.match(card.n, /finalisation question/u)
    assert.match(card.p, /demo\/01/u)
    assert.equal(card.ver, delivery.notification.version)
    assert.equal(card.ver, planningWakeupStateVersion(delivery.notification.actions === undefined ? [] : [{
      kind: 'draft',
      workspace: root,
      feature: 'demo',
      task: 'demo/01',
      version: draftTicketContentVersion(content),
    }]))
    assert.equal(await readFile(path, 'utf8'), content, 'the reminder never edits the ticket file')
    assert.deepEqual(h.warnings, [])

    // The check itself is not a reminder event: many more checks stay silent.
    await sleep(130)
    assert.equal(h.deliveries.length, 1, 'an unchanged draft is reminded once across periodic checks')
    const journal = await new DraftFinalisationReminderStore(h.draftReminderFile).read()
    const key = draftFinalisationReminderKey({
      workspace: root,
      feature: 'demo',
      task: 'demo/01',
      contentVersion: draftTicketContentVersion(content),
    })
    assert.deepEqual(journal.reminders[key], {
      workspace: root,
      feature: 'demo',
      task: 'demo/01',
      version: draftTicketContentVersion(content),
      remindedAt: NOW.toISOString(),
    })
    assert.equal(Object.keys(journal.reminders).length, 1)
  } finally {
    h.wakeup.stop()
  }
})

test('a reminded draft is not repeated by other ticket or repair request wakes', async () => {
  const root = await activeWorkspace('demo')
  await writeDraftTicket(root, '01')
  const h = harness({
    records: [{ root, planningSessionId: SESSION }],
    draftCheckIntervalMs: 20,
    debounceMs: 10,
  })
  try {
    await waitFor(() => h.deliveries.length === 1, 'the first draft reminder')
    assert.equal((deliveryCard(h.deliveries[0]!).a.dr as unknown[]).length, 1)

    // Another ticket turning blocked wakes the planner again, but the already
    // reminded draft version is filtered out of the new inventory and card.
    h.rows.push(ticketRow('demo/09', 'blocked'))
    h.wakeup.taskStateChanged({ workspace: root, feature: 'demo', task: 'demo/09', execution: 'blocked' })
    await waitFor(() => h.deliveries.length === 2, 'the blocked ticket wake')
    const blocked = deliveryCard(h.deliveries[1]!)
    assert.deepEqual(cardTickets(blocked).map(ticket => ticket.i), ['demo/09'])
    assert.equal(Object.prototype.hasOwnProperty.call(blocked.a, 'dr'), false)
    assert.doesNotMatch(blocked.n, /DL-DECISION/u)

    // A new open repair request wakes the planner too, still without the draft.
    h.requests.push(requestRecord({ id: 'request-1', workspace: root, task: 'demo/01' }))
    h.wakeup.repairRequestRecorded({ workspace: root, requestId: 'request-1' })
    await waitFor(() => h.deliveries.length === 3, 'the repair request wake')
    const repaired = deliveryCard(h.deliveries[2]!)
    assert.deepEqual(cardRequests(repaired).map(request => request.i), ['request-1'])
    assert.equal(Object.prototype.hasOwnProperty.call(repaired.a, 'dr'), false)
    assert.doesNotMatch(repaired.n, /DL-DECISION/u)

    await sleep(100)
    assert.equal(h.deliveries.length, 3, 'later periodic checks add no reminder')
  } finally {
    h.wakeup.stop()
  }
})

test('draft reminders are deduplicated across restarts and a new or changed draft reminds once more', async () => {
  const root = await activeWorkspace('demo')
  const firstPath = await writeDraftTicket(root, '01')
  const firstContent = await readFile(firstPath, 'utf8')
  const reminderFile = tempReminderFile()

  const first = harness({
    records: [{ root, planningSessionId: SESSION }],
    draftCheckIntervalMs: 20,
    debounceMs: 10,
    draftReminderFile: reminderFile,
  })
  try {
    await waitFor(() => first.deliveries.length === 1, 'the first-process draft reminder')
    // The journal is written right after the delivery settles; wait for the
    // durable record before modelling the restart.
    await waitForAsync(
      async () => Object.keys((await new DraftFinalisationReminderStore(reminderFile).read()).reminders).length === 1,
      'the draft reminder to be persisted',
    )
  } finally {
    first.wakeup.stop()
  }

  // A new service instance on the same journal models a Host restart: both the
  // startup full inventory and periodic checks stay silent for the same version.
  const restarted = harness({
    records: [{ root, planningSessionId: SESSION }],
    draftCheckIntervalMs: 20,
    debounceMs: 10,
    draftReminderFile: reminderFile,
  })
  try {
    const scanned = await restarted.wakeup.scan()
    assert.deepEqual(scanned.delivered, [], 'the startup inventory does not repeat the reminded draft')
    await sleep(110)
    assert.deepEqual(restarted.deliveries, [], 'periodic checks after the restart do not repeat it either')
  } finally {
    restarted.wakeup.stop()
  }

  // A later process sees a new draft: only the new ticket is reminded once.
  const secondPath = await writeDraftTicket(root, '02', { title: 'Second draft' })
  const secondContent = await readFile(secondPath, 'utf8')
  const third = harness({
    records: [{ root, planningSessionId: SESSION }],
    draftCheckIntervalMs: 20,
    debounceMs: 10,
    draftReminderFile: reminderFile,
  })
  try {
    await waitFor(() => third.deliveries.length === 1, 'the new draft reminder')
    assert.deepEqual(deliveryCard(third.deliveries[0]!).a.dr, [{
      i: 'demo/02',
      f: 'demo',
      v: draftTicketContentVersion(secondContent),
    }], 'the already reminded demo/01 does not reappear beside the new draft')

    // Changing the first ticket content is a new version: it is reminded once
    // more, alone, and its superseded journal record is replaced.
    const changedContent = `${firstContent}\nExtra scope line.\n`
    await writeFile(firstPath, changedContent, 'utf8')
    await waitFor(() => third.deliveries.length === 2, 'the changed draft reminder')
    assert.deepEqual(deliveryCard(third.deliveries[1]!).a.dr, [{
      i: 'demo/01',
      f: 'demo',
      v: draftTicketContentVersion(changedContent),
    }])
    await sleep(110)
    assert.equal(third.deliveries.length, 2, 'further checks of the changed draft stay silent')

    const journal = await new DraftFinalisationReminderStore(reminderFile).read()
    assert.equal(Object.keys(journal.reminders).length, 2, 'only the current version of each draft is kept')
    assert.ok(journal.reminders[draftFinalisationReminderKey({
      workspace: root,
      feature: 'demo',
      task: 'demo/01',
      contentVersion: draftTicketContentVersion(changedContent),
    })])
    assert.ok(journal.reminders[draftFinalisationReminderKey({
      workspace: root,
      feature: 'demo',
      task: 'demo/02',
      contentVersion: draftTicketContentVersion(secondContent),
    })])
  } finally {
    third.wakeup.stop()
  }
})

test('a ticket leaving draft clears its reminder and returning to draft or a new draft reminds again', async () => {
  const root = await activeWorkspace('demo')
  const path = await writeDraftTicket(root, '01')
  const original = await readFile(path, 'utf8')
  const h = harness({
    records: [{ root, planningSessionId: SESSION }],
    draftCheckIntervalMs: 20,
    debounceMs: 10,
  })
  try {
    await waitFor(() => h.deliveries.length === 1, 'the first draft reminder')
    const journal = new DraftFinalisationReminderStore(h.draftReminderFile)
    await waitForAsync(
      async () => Object.keys((await journal.read()).reminders).length === 1,
      'the draft reminder to be persisted',
    )

    // Leave draft directly on disk: the periodic check prunes the record and
    // sends nothing at all.
    await writeFile(path, original.replace('**Execution:** draft', '**Execution:** pending'), 'utf8')
    await waitForAsync(
      async () => Object.keys((await journal.read()).reminders).length === 0,
      'the reminder record to be pruned after leaving draft',
    )
    await sleep(70)
    assert.equal(h.deliveries.length, 1, 'leaving draft never sends a reminder')

    // Returning to draft with the original content is a new draft version for
    // the host because the old record was cleaned: it is reminded once again.
    await writeFile(path, original, 'utf8')
    await waitFor(() => h.deliveries.length === 2, 'the renewed draft reminder')
    assert.deepEqual(deliveryCard(h.deliveries[1]!).a.dr, [{
      i: 'demo/01',
      f: 'demo',
      v: draftTicketContentVersion(original),
    }])

    // A brand-new draft alongside the reminded one names only the new ticket.
    await writeDraftTicket(root, '02', { title: 'Fresh draft' })
    await waitFor(() => h.deliveries.length === 3, 'the new draft reminder')
    assert.deepEqual(
      (deliveryCard(h.deliveries[2]!).a.dr as { i: string }[]).map(draft => draft.i),
      ['demo/02'],
    )
    await sleep(110)
    assert.equal(h.deliveries.length, 3)
  } finally {
    h.wakeup.stop()
  }
})

test('draft tickets of archived or deleted features never remind', async () => {
  const root = await activeWorkspace()
  const scratch = join(root, '.scratch')
  // Cold-stored archive.
  await mkdir(join(scratch, 'cold'), { recursive: true })
  await writeFile(join(scratch, 'cold', '.archive.json'), JSON.stringify({
    archivedAt: '2026-12-30T00:00:00.000Z',
    archivedBy: 'planning-session',
    feature: 'cold',
    workspace: root,
  }), 'utf8')
  await mkdir(join(scratch, 'archive', 'cold', 'issues'), { recursive: true })
  await writeFile(
    join(scratch, 'archive', 'cold', 'issues', '01-cold.md'),
    draftTicketBody('01', 'Cold draft'),
    'utf8',
  )
  // Legacy marker-only archive beside a readable draft ticket.
  await mkdir(join(scratch, 'legacy', 'issues'), { recursive: true })
  await writeFile(join(scratch, 'legacy', '.archive.json'), JSON.stringify({ feature: 'legacy' }), 'utf8')
  await writeFile(
    join(scratch, 'legacy', 'issues', '01-legacy.md'),
    draftTicketBody('01', 'Legacy draft'),
    'utf8',
  )
  // Deleted feature: no live directory, only a stale cold-store copy.
  await mkdir(join(scratch, 'archive', 'smoke', 'issues'), { recursive: true })
  await writeFile(
    join(scratch, 'archive', 'smoke', 'issues', '01-smoke.md'),
    draftTicketBody('01', 'Deleted draft'),
    'utf8',
  )

  const h = harness({
    records: [{ root, planningSessionId: SESSION }],
    draftCheckIntervalMs: 20,
    debounceMs: 10,
  })
  try {
    await sleep(110)
    assert.deepEqual(h.deliveries, [], 'archived and deleted feature drafts never trigger a reminder')

    // Only a genuinely active feature draft reminds, naming only itself.
    await writeDraftTicket(root, '01', { feature: 'live', title: 'Live draft' })
    await waitFor(() => h.deliveries.length === 1, 'the live draft reminder')
    assert.deepEqual(
      (deliveryCard(h.deliveries[0]!).a.dr as { i: string }[]).map(draft => draft.i),
      ['live/01'],
    )
    await sleep(90)
    assert.equal(h.deliveries.length, 1)
  } finally {
    h.wakeup.stop()
  }
})
