import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionPromptRequest } from '@deepseek-ai/dsh-api-session-controller'
import {
  PLANNING_WAKEUP_ITEMS_PREFIX,
  PLANNING_WAKEUP_MARKER,
  PLANNING_WAKEUP_STATE_PREFIX,
  buildPlanningWakeupPrompt,
  createPlanningWakeup,
  planningWakeupScanAgent,
  planningWakeupStateVersion,
  withPlanningWakeupScanBinding,
} from '../src/planning-wakeup.js'
import type {
  PlanningWakeupDeps,
  PlanningWakeupItem,
  PlanningWakeupTaskRow,
} from '../src/planning-wakeup.js'
import { createTaskOperations } from '../src/task-operations.js'
import type { TaskPlanningSignal } from '../src/task-operations.js'
import type { RepairRequest } from '../src/repair-requests.js'
import type { WorkspaceOperations } from '../src/workspace-operations.js'

const WORKSPACE = '/workspace/demo'
const SESSION = 'planning-session-1'

const TICKET = `# 01: Build the widget

**What to build:** Build the widget.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Build it
`

function promptText(request: SessionPromptRequest): string {
  return request.content
    .map(block => (block.type === 'text' ? block.text : ''))
    .join('')
}

function promptItems(request: SessionPromptRequest): PlanningWakeupItem[] {
  const line = promptText(request).split('\n').find(row => row.startsWith(PLANNING_WAKEUP_ITEMS_PREFIX))
  assert.ok(line, 'the wake carries the machine-readable item line')
  return JSON.parse(line.slice(PLANNING_WAKEUP_ITEMS_PREFIX.length)) as PlanningWakeupItem[]
}

function promptState(request: SessionPromptRequest): { version: string; capturedAt?: string } {
  const line = promptText(request).split('\n').find(row => row.startsWith(PLANNING_WAKEUP_STATE_PREFIX))
  assert.ok(line, 'the wake carries the machine-readable state line')
  return JSON.parse(line.slice(PLANNING_WAKEUP_STATE_PREFIX.length)) as { version: string; capturedAt?: string }
}

function ticketRow(id: string, execution: string, extra: Partial<PlanningWakeupTaskRow> = {}): PlanningWakeupTaskRow {
  return {
    id,
    feature: id.split('/')[0] ?? 'demo',
    execution,
    waitsFor: execution === 'blocked' ? 'blocked' : 'answer',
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
  busy?: boolean
  cold?: boolean
  debounceMs?: number
}

interface Harness {
  wakeup: ReturnType<typeof createPlanningWakeup>
  prompts: SessionPromptRequest[]
  warnings: string[]
  rows: PlanningWakeupTaskRow[]
  requests: RepairRequest[]
}

function harness(options: HarnessOptions = {}): Harness {
  const prompts: SessionPromptRequest[] = []
  const warnings: string[] = []
  const rows = options.rows ?? []
  const requests = options.requests ?? []
  const records = options.records ?? [{ root: WORKSPACE, planningSessionId: SESSION }]
  const agent = { id: SESSION, status: options.busy === true ? 'running' : 'idle' } as unknown as Agent
  const deps: PlanningWakeupDeps = {
    workspaces: {
      async list() {
        return { workspaces: records }
      },
    },
    tasks: {
      async needYou(input) {
        // The scan Agent must always name the Workspace's own planning Session.
        assert.equal(String(input.agent.id), records[0]?.planningSessionId)
        assert.equal(input.workspace, records[0]?.root)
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
    runtime: {
      agent: sessionId => (options.cold === true ? undefined : (sessionId === SESSION ? agent : undefined)),
      async prompt(request) {
        prompts.push(request)
      },
      warn(message) {
        warnings.push(message)
      },
    },
    debounceMs: options.debounceMs ?? 20,
  }
  return { wakeup: createPlanningWakeup(deps), prompts, warnings, rows, requests }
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

async function writeTicket(root: string, number = '01'): Promise<string> {
  const directory = join(root, '.scratch', 'demo', 'issues')
  await mkdir(directory, { recursive: true })
  const path = join(directory, `${number}-build-widget.md`)
  await writeFile(path, TICKET.replace('# 01:', `# ${number}:`), 'utf8')
  return path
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

test('a change in the computed need_you set is delivered once and an unchanged set never repeats', async () => {
  const { wakeup, prompts, rows } = harness()
  const first = await wakeup.scan()
  assert.deepEqual(first.delivered, [], 'an empty inventory never produces a wake')
  assert.equal(prompts.length, 0)

  rows.push(ticketRow('demo/01', 'blocked'))
  const second = await wakeup.scan()
  assert.equal(prompts.length, 1)
  assert.equal(second.delivered.length, 1)
  assert.equal(second.delivered[0]?.planningSessionId, SESSION)

  const text = promptText(prompts[0]!)
  assert.equal(text.split('\n')[0], PLANNING_WAKEUP_MARKER)
  const items = promptItems(prompts[0]!)
  assert.deepEqual(items, [{
    kind: 'ticket',
    workspace: WORKSPACE,
    feature: 'demo',
    task: 'demo/01',
    execution: 'blocked',
    waitsFor: 'blocked',
  }])
  assert.match(text, /1 need_you ticket\(s\)/u)
  assert.match(text, /demo\/01 \(blocked, waiting for blocked\)/u)

  // The same inventory is not a change: no repeated call.
  await wakeup.scan()
  assert.equal(prompts.length, 1)

  rows.push(ticketRow('demo/02', 'needs-decision'))
  await wakeup.scan()
  assert.equal(prompts.length, 2, 'a genuinely changed set is delivered again')
  assert.equal(promptItems(prompts[1]!).length, 2)
})

test('several events inside the debounce window merge into exactly one summarised wake', async () => {
  const { wakeup, prompts } = harness({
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

  await waitFor(() => prompts.length === 1, 'one merged wake')
  await sleep(80)
  assert.equal(prompts.length, 1, 'the whole batch produces one wake, not one per Task')
  assert.deepEqual(
    promptItems(prompts[0]!).map(item => (item.kind === 'ticket' ? item.task : item.requestId)),
    ['demo/01', 'demo/02', 'demo/03'],
  )
})

test('a wake reports the state read at message-generation time, not the state captured when the event fired', async () => {
  const { wakeup, prompts, rows, requests } = harness({
    rows: [ticketRow('demo/01', 'blocked')],
    requests: [requestRecord()],
    // Long enough that only the explicit flush() below delivers the batch.
    debounceMs: 10_000,
  })

  // The events fire while the ticket is still blocked and the request is open.
  wakeup.taskStateChanged({ workspace: WORKSPACE, feature: 'demo', task: 'demo/01', execution: 'blocked' })
  wakeup.repairRequestRecorded({ workspace: WORKSPACE, requestId: 'request-1' })

  // Before the batch is flushed the ticket moves on and the request settles.
  // The event payload ("blocked") and the earlier open request are both stale.
  rows[0] = ticketRow('demo/01', 'needs-decision')
  requests[0] = requestRecord({ status: 'accepted' })

  const result = await wakeup.flush()
  assert.equal(prompts.length, 1)
  assert.equal(result.delivered.length, 1)

  const items = promptItems(prompts[0]!)
  assert.deepEqual(items, [{
    kind: 'ticket',
    workspace: WORKSPACE,
    feature: 'demo',
    task: 'demo/01',
    execution: 'needs-decision',
    waitsFor: 'answer',
  }], 'the message carries the post-change value and the settled request is gone')
  assert.match(promptText(prompts[0]!), /demo\/01 \(needs-decision, waiting for answer\)/u)
  assert.match(promptText(prompts[0]!), /0 open repair request\(s\)/u)

  // The message carries the content version of exactly this live snapshot, so
  // it is comparable with a projection recomputed from the current state.
  const state = promptState(prompts[0]!)
  assert.equal(state.version, planningWakeupStateVersion(items))
  assert.match(state.version, /^[0-9a-f]{64}$/u)
  assert.equal(result.delivered[0]?.version, state.version)
  assert.equal(result.delivered[0]?.capturedAt, state.capturedAt)
  assert.equal(typeof state.capturedAt, 'string')
  assert.ok(Number.isFinite(Date.parse(state.capturedAt!)), 'the state line says when the values were read')

  // Re-delivering the same wake stays idempotent: a repeated event and an
  // unchanged scan neither send another prompt nor change the version.
  wakeup.taskStateChanged({ workspace: WORKSPACE, feature: 'demo', task: 'demo/01', execution: 'blocked' })
  const repeated = await wakeup.flush()
  assert.deepEqual(repeated.delivered, [])
  assert.deepEqual((await wakeup.scan()).delivered, [])
  assert.equal(prompts.length, 1, 'the same unchanged wake is never delivered twice')

  // When the state moves again, the message's version no longer matches the
  // current projection: a recipient can tell the earlier wake is stale.
  rows[0] = ticketRow('demo/01', 'blocked')
  const currentItems: PlanningWakeupItem[] = [{
    kind: 'ticket',
    workspace: WORKSPACE,
    feature: 'demo',
    task: 'demo/01',
    execution: 'blocked',
    waitsFor: 'blocked',
  }]
  assert.notEqual(planningWakeupStateVersion(currentItems), state.version)

  // The next event again carries a stale payload (needs-decision); the new
  // message still reports the live blocked state and a fresh version.
  wakeup.taskStateChanged({ workspace: WORKSPACE, feature: 'demo', task: 'demo/01', execution: 'needs-decision' })
  await wakeup.flush()
  assert.equal(prompts.length, 2)
  const next = promptState(prompts[1]!)
  assert.equal(next.version, planningWakeupStateVersion(currentItems))
  assert.notEqual(next.version, state.version)
  assert.deepEqual(promptItems(prompts[1]!), currentItems)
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

test('an empty inventory never produces a wake even when an event fired', async () => {
  const { wakeup, prompts } = harness()
  wakeup.taskStateChanged({ workspace: WORKSPACE, feature: 'demo', task: 'demo/01', execution: 'blocked' })
  const result = await wakeup.flush()
  await sleep(60)
  assert.deepEqual(result.delivered, [])
  assert.deepEqual(prompts, [])
})

test('a busy planning Session still receives the message in queue mode', async () => {
  const { wakeup, prompts } = harness({
    rows: [ticketRow('demo/01', 'blocked')],
    busy: true,
  })
  wakeup.taskStateChanged({ workspace: WORKSPACE, feature: 'demo', task: 'demo/01', execution: 'blocked' })
  const result = await wakeup.flush()
  assert.equal(result.delivered.length, 1)
  assert.equal(result.delivered[0]?.busy, true)
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0]?.mode, 'queue', 'a busy turn is never interrupted and the wake is not dropped')
})

test('an open repair request wakes the planning Session and a changed request count wakes it again', async () => {
  const { wakeup, prompts, requests } = harness()
  wakeup.repairRequestRecorded({ workspace: WORKSPACE, requestId: 'request-1' })
  await wakeup.flush()
  assert.equal(prompts.length, 0, 'a request that is not in the ledger is an empty inventory')

  requests.push(requestRecord())
  wakeup.repairRequestRecorded({ workspace: WORKSPACE, requestId: 'request-1' })
  await wakeup.flush()
  assert.equal(prompts.length, 1)
  const items = promptItems(prompts[0]!)
  assert.deepEqual(items, [{
    kind: 'request',
    workspace: WORKSPACE,
    feature: 'demo',
    task: 'demo/01',
    requestId: 'request-1',
    requestKind: 'ticket',
    risk: 'routine',
    status: 'open',
  }])
  assert.match(promptText(prompts[0]!), /0 need_you ticket\(s\) and 1 open repair request\(s\)/u)
  assert.match(promptText(prompts[0]!), /1 open \(0 major, 1 routine\)/u)

  // Refreshing the same open request is not a new inventory.
  wakeup.repairRequestRecorded({ workspace: WORKSPACE, requestId: 'request-1' })
  await wakeup.flush()
  assert.equal(prompts.length, 1)

  requests.push(requestRecord({ id: 'request-2', task: 'demo/02', risk: 'major', kind: 'authorization' }))
  wakeup.repairRequestRecorded({ workspace: WORKSPACE, requestId: 'request-2' })
  await wakeup.flush()
  assert.equal(prompts.length, 2, 'a new open request changes the request count and wakes again')
  assert.match(promptText(prompts[1]!), /2 open repair request\(s\)/u)
  assert.match(promptText(prompts[1]!), /1 major, 1 routine/u)
})

test('the startup scan re-delivers a Task that turned blocked while the Host was down', async () => {
  const { wakeup, prompts } = harness({ rows: [ticketRow('demo/07', 'blocked')] })
  const result = await wakeup.scan()
  assert.equal(result.delivered.length, 1)
  assert.equal(prompts.length, 1)
  assert.match(promptText(prompts[0]!), /demo\/07/u)

  // A second boot-style scan over the unchanged inventory must not repeat it.
  await wakeup.scan()
  assert.equal(prompts.length, 1)
})

test('a cold planning Session is still prompted so the Host resumes it', async () => {
  const { wakeup, prompts } = harness({ rows: [ticketRow('demo/01', 'blocked')], cold: true })
  wakeup.taskStateChanged({ workspace: WORKSPACE, feature: 'demo', task: 'demo/01', execution: 'blocked' })
  const result = await wakeup.flush()
  assert.equal(prompts.length, 1, 'a cold Session is resumed by the prompt, not skipped')
  assert.equal(prompts[0]?.sessionId, SESSION)
  assert.equal(prompts[0]?.mode, 'queue')
  assert.equal(result.delivered[0]?.busy, false)
})

test('a workspace without a planning Session is skipped instead of prompting nobody', async () => {
  const { wakeup, prompts } = harness({
    records: [{ root: WORKSPACE }],
    rows: [ticketRow('demo/01', 'blocked')],
  })
  const result = await wakeup.scan()
  assert.deepEqual(result.delivered, [])
  assert.deepEqual(result.skipped, [{ workspace: WORKSPACE, reason: 'no-planning-session' }])
  assert.deepEqual(prompts, [])
})

test('the prompt builder refuses an empty inventory and keeps the marker first', () => {
  assert.throws(() => buildPlanningWakeupPrompt({ workspace: WORKSPACE, items: [] }), /empty planning wake-up/u)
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
  const text = buildPlanningWakeupPrompt({ workspace: WORKSPACE, items })
  assert.equal(text.split('\n')[0], PLANNING_WAKEUP_MARKER)
  assert.match(text, /demo\/01 \(blocked, waiting for blocked\)/u)
  assert.match(text, /1 need_you ticket\(s\) and 1 open repair request\(s\)/u)

  const stateLine = text.split('\n')[2]
  assert.ok(stateLine?.startsWith(PLANNING_WAKEUP_STATE_PREFIX), 'the state version line is the third line')
  const state = JSON.parse(stateLine.slice(PLANNING_WAKEUP_STATE_PREFIX.length)) as {
    version: string
    capturedAt?: string
  }
  assert.equal(state.version, planningWakeupStateVersion(items))
  assert.equal(state.capturedAt, undefined, 'no capture time is invented when the caller did not read one')
})

test('the scan binding accepts only the wake-up scan Agent for the matching planning Session', async () => {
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
