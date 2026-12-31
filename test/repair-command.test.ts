import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  REPAIR_REPORT_OPEN_HEADING,
  REPAIR_REPORT_PENDING_HEADING,
  REPAIR_REPORT_SETTLED_HEADING,
  WORKSPACE_REPAIR_SKILL_NAME,
  WORKSPACE_REPAIR_TOOL_NAME,
  buildRepairReport,
  readRepairReport,
  renderRepairReport,
  settleWorkspaceRepairRequest,
  workspaceRepairSkillRegistration,
} from '../src/repair-command.js'
import type {
  RepairReportDeps,
  RepairReportPendingInput,
  WorkspaceRepairDeps,
} from '../src/repair-command.js'
import { settleRepairRequest } from '../src/repair-requests.js'
import type {
  RepairRequest,
  RepairRequestActor,
  RepairRequestState,
} from '../src/repair-requests.js'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { PLUGIN_SKILL_IDS, isPluginSkillId } from '../src/worker-policy.js'

const root = new URL('../../', import.meta.url)

const WORKSPACE = '/ws/repair-demo'
const OTHER_WORKSPACE = '/ws/repair-other'

function request(overrides: Partial<RepairRequest> & { id: string }): RepairRequest {
  return {
    workspace: WORKSPACE,
    feature: 'demo',
    task: 'demo/01',
    kind: 'ticket',
    risk: 'routine',
    status: 'open',
    phenomenon: 'The acceptance contradicts the spec.',
    evidence: '.scratch/demo/issues/01.md line 12',
    suggestion: 'Reconcile the acceptance with the spec.',
    createdAt: '2026-12-18T08:00:00.000Z',
    requestedBy: 'controller-session',
    ...overrides,
  }
}

function ledger(...requests: RepairRequest[]): RepairRequestState {
  return {
    version: 1,
    requests: Object.fromEntries(requests.map(entry => [entry.id, entry])),
  }
}

function pendingRow(
  id: string,
  execution: string,
  feature = 'demo',
  waitsFor?: string,
): RepairReportPendingInput {
  return { id, feature, execution, ...(waitsFor === undefined ? {} : { waitsFor }) }
}

test('the report prints open requests by workspace/feature/ticket, the pending list and settled examples', () => {
  const report = buildRepairReport({
    workspace: WORKSPACE,
    tickets: [
      pendingRow('demo/02', 'needs-decision', 'demo', 'answer'),
      pendingRow('demo/01', 'blocked', 'demo', 'blocked'),
      pendingRow('orchestrator-failure:demo', 'failed', 'demo', 'blocked'),
    ],
    requests: [
      request({ id: 'open-routine', task: 'demo/01', kind: 'ticket', risk: 'routine' }),
      request({ id: 'open-major', task: 'demo/02', kind: 'docs', risk: 'major', createdAt: '2026-12-18T09:00:00.000Z' }),
      request({ id: 'other-workspace', workspace: OTHER_WORKSPACE, task: 'other/01' }),
      request({
        id: 'accepted-old',
        status: 'accepted',
        task: 'demo/03',
        settledAt: '2026-12-18T10:00:00.000Z',
        settledBy: 'planning-session',
        resolution: 'Rewrote the acceptance.',
      }),
      request({
        id: 'accepted-new',
        status: 'accepted',
        task: 'demo/04',
        kind: 'docs',
        risk: 'major',
        settledAt: '2026-12-18T12:00:00.000Z',
        settledBy: 'planning-session',
        resolution: 'Updated the Workspace design document.',
      }),
      request({
        id: 'rejected',
        status: 'rejected',
        task: 'demo/05',
        kind: 'config',
        settledAt: '2026-12-18T11:00:00.000Z',
        settledBy: 'planning-session',
        resolution: 'The verification command is intentional.',
      }),
      request({
        id: 'stale-old',
        status: 'stale',
        task: 'demo/06',
        kind: 'branch',
        settledAt: '2026-12-18T09:30:00.000Z',
        settledBy: 'planning-session',
        resolution: 'The branch was already merged.',
      }),
      request({
        id: 'stale-new',
        status: 'stale',
        task: 'demo/07',
        kind: 'conflict',
        settledAt: '2026-12-18T13:00:00.000Z',
        settledBy: 'planning-session',
        resolution: 'The conflict no longer applies.',
      }),
    ],
  })

  assert.deepEqual(report.open.map(entry => entry.task), ['demo/01', 'demo/02'], 'open requests stay scoped to the bound Workspace and keep task order')
  assert.deepEqual(
    report.open.map(entry => entry.risk),
    ['routine', 'major'],
    'the risk tier is carried into the report',
  )
  assert.deepEqual(report.pending, {
    rows: [
      pendingRow('demo/01', 'blocked', 'demo', 'blocked'),
      pendingRow('demo/02', 'needs-decision', 'demo', 'answer'),
      pendingRow('orchestrator-failure:demo', 'failed', 'demo', 'blocked'),
    ],
    blocked: 2,
    needsDecision: 1,
    other: 0,
  })
  assert.equal(report.recent.accepted?.task, 'demo/04', 'the most recently settled accepted request is the example')
  assert.equal(report.recent.rejected?.task, 'demo/05', 'the most recently settled rejected request is the example')
  assert.equal(report.recent.stale?.task, 'demo/07', 'the most recently settled stale request is the example, by settledAt descending')

  const text = renderRepairReport(report)
  assert.ok(text.startsWith(`Workspace repair report: ${WORKSPACE}`), 'the report names the bound Workspace')
  assert.ok(text.includes(`${REPAIR_REPORT_OPEN_HEADING} (2)`), 'the first block counts the open requests')
  assert.ok(text.includes(`${REPAIR_REPORT_PENDING_HEADING} (3)`), 'the second block counts the pending rows')
  assert.ok(text.includes(REPAIR_REPORT_SETTLED_HEADING), 'the third block is present')
  assert.ok(text.includes('/ws/repair-demo\n  demo\n    demo/01 | ticket | routine'), 'open requests are grouped by Workspace/feature/ticket')
  assert.match(text, /phenomenon: The acceptance contradicts the spec\./)
  assert.match(text, /evidence: \.scratch\/demo\/issues\/01\.md line 12/)
  assert.match(text, /suggestion: Reconcile the acceptance with the spec\./)
  assert.match(text, /2 blocked, 1 needs-decision\./)
  assert.match(text, /- demo\/01 \(demo\) \| blocked \| waits for blocked/)
  assert.match(text, /- demo\/02 \(demo\) \| needs-decision \| waits for answer/)
  assert.match(text, /- orchestrator-failure:demo \(demo\) \| failed \| waits for blocked/)
  assert.match(text, /accepted: \/ws\/repair-demo\/demo\/04 \| docs \| major \| settled 2026-12-18T12:00:00\.000Z \| Updated the Workspace design document\./)
  assert.match(text, /rejected: \/ws\/repair-demo\/demo\/05 \| config \| routine \| settled 2026-12-18T11:00:00\.000Z \| The verification command is intentional\./)
  assert.match(text, /stale: \/ws\/repair-demo\/demo\/07 \| conflict \| routine \| settled 2026-12-18T13:00:00\.000Z \| The conflict no longer applies\./)
  assert.equal(text.includes('other/01'), false, 'another Workspace\'s requests never leak into the report')
})

test('an empty ledger and an empty pending list still print all three blocks', () => {
  const report = buildRepairReport({ workspace: WORKSPACE, tickets: [], requests: [] })
  const text = renderRepairReport(report)
  assert.ok(text.includes(`${REPAIR_REPORT_OPEN_HEADING} (0)`), 'the open block reports zero instead of disappearing')
  assert.ok(text.includes('No open repair request.'), 'the empty open block says so')
  assert.ok(text.includes(`${REPAIR_REPORT_PENDING_HEADING} (0)`), 'the pending block reports zero instead of disappearing')
  assert.ok(text.includes('No blocked or needs-decision ticket and no need_you row waits for a person.'), 'the empty pending block says so')
  assert.ok(text.includes(REPAIR_REPORT_SETTLED_HEADING), 'the settled block is still present')
  assert.ok(text.includes('accepted: none recorded'), 'no accepted example yet')
  assert.ok(text.includes('rejected: none recorded'), 'no rejected example yet')
  assert.ok(text.includes('stale: none recorded'), 'no stale example yet')
  assert.equal(text.includes('undefined'), false, 'no undefined leaks into the empty report')
})

test('repeated renders of the same inputs are byte-identical and carry no wall-clock timestamp', () => {
  const input = {
    workspace: WORKSPACE,
    tickets: [pendingRow('demo/01', 'blocked', 'demo', 'blocked')],
    requests: [request({ id: 'open-routine' })],
  }
  const first = renderRepairReport(buildRepairReport(input))
  const second = renderRepairReport(buildRepairReport(input))
  assert.equal(first, second)
  assert.equal(first.endsWith('\n'), true, 'the report is newline-terminated')
})

test('reading the report is read-only: it only reads the ledger and the shared need_you scan', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'repair-report-readonly-'))
  await mkdir(join(workspace, '.scratch', 'demo'), { recursive: true })
  const state = ledger(
    request({ id: 'open-routine', workspace }),
    request({ id: 'other-workspace', workspace: OTHER_WORKSPACE, task: 'other/01' }),
  )
  const before = JSON.parse(JSON.stringify(state)) as RepairRequestState
  const calls: string[] = []
  const deps = {
    tasks: {
      async needYou() {
        calls.push('needYou')
        return {
          workspace,
          tasks: [{
            id: 'demo/01',
            feature: 'demo',
            execution: 'blocked',
            waitsFor: 'blocked',
          }],
        }
      },
    },
    repairRequests: {
      async read() {
        calls.push('read')
        return state
      },
    },
  } as unknown as RepairReportDeps

  const first = await readRepairReport(deps, { agent: {} as never })
  const second = await readRepairReport(deps, { agent: {} as never })

  assert.deepEqual(calls, ['needYou', 'read', 'needYou', 'read'], 'the report reads both sources once per run and never writes')
  assert.deepEqual(state, before, 'the ledger is untouched')
  assert.equal(first.workspace, workspace, 'the report is scoped to the bound Workspace')
  assert.deepEqual(first.open.map(entry => entry.task), ['demo/01'])
  assert.equal(renderRepairReport(first), renderRepairReport(second), 'repeating the read prints the same report')
  assert.equal(Object.keys(deps.repairRequests).includes('run'), false, 'the read path has no write surface')
})

test('the report only shows open and recently settled requests of existing unarchived features', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'repair-report-active-scope-'))
  const scratch = join(workspace, '.scratch')
  // Active feature: live directory with tickets and no archive marker.
  await mkdir(join(scratch, 'live', 'issues'), { recursive: true })
  await writeFile(join(scratch, 'live', 'spec.md'), '# live spec\n', 'utf8')
  // Cold-stored archive: marker stays in the live directory, content moved to
  // the reserved cold-storage directory.
  await mkdir(join(scratch, 'cold'), { recursive: true })
  await writeFile(join(scratch, 'cold', '.archive.json'), JSON.stringify({
    archivedAt: '2026-12-30T00:00:00.000Z',
    archivedBy: 'planning-session',
    feature: 'cold',
    workspace,
  }), 'utf8')
  await mkdir(join(scratch, 'archive', 'cold', 'issues'), { recursive: true })
  await writeFile(join(scratch, 'archive', 'cold', 'SUMMARY.md'), '# cold summary\n', 'utf8')
  // Legacy marker-only archive: the marker sits beside the still-live content.
  await mkdir(join(scratch, 'legacy', 'issues'), { recursive: true })
  await writeFile(join(scratch, 'legacy', '.archive.json'), JSON.stringify({ feature: 'legacy' }), 'utf8')
  await writeFile(join(scratch, 'legacy', 'spec.md'), '# legacy spec\n', 'utf8')
  // Deleted feature `smoke` has no directory at all.

  const state = ledger(
    request({ id: 'open-live', workspace, feature: 'live', task: 'live/01' }),
    request({ id: 'open-cold', workspace, feature: 'cold', task: 'cold/01' }),
    request({ id: 'open-legacy', workspace, feature: 'legacy', task: 'legacy/01' }),
    request({ id: 'open-deleted', workspace, feature: 'smoke', task: 'smoke/01' }),
    request({
      id: 'accepted-live',
      workspace,
      feature: 'live',
      task: 'live/02',
      status: 'accepted',
      settledAt: '2026-12-20T00:00:00.000Z',
      settledBy: 'planning-session',
      resolution: 'Active accepted example.',
    }),
    request({
      id: 'accepted-cold-newer',
      workspace,
      feature: 'cold',
      task: 'cold/02',
      status: 'accepted',
      settledAt: '2026-12-28T00:00:00.000Z',
      settledBy: 'planning-session',
      resolution: 'Archived accepted example.',
    }),
    request({
      id: 'accepted-deleted-newest',
      workspace,
      feature: 'smoke',
      task: 'smoke/02',
      status: 'accepted',
      settledAt: '2026-12-29T00:00:00.000Z',
      settledBy: 'planning-session',
      resolution: 'Deleted accepted example.',
    }),
    request({
      id: 'rejected-live',
      workspace,
      feature: 'live',
      task: 'live/03',
      kind: 'config',
      status: 'rejected',
      settledAt: '2026-12-20T00:00:00.000Z',
      settledBy: 'planning-session',
      resolution: 'Active rejected example.',
    }),
    request({
      id: 'rejected-legacy-newer',
      workspace,
      feature: 'legacy',
      task: 'legacy/03',
      kind: 'config',
      status: 'rejected',
      settledAt: '2026-12-28T00:00:00.000Z',
      settledBy: 'planning-session',
      resolution: 'Legacy archived rejected example.',
    }),
    request({
      id: 'stale-live',
      workspace,
      feature: 'live',
      task: 'live/04',
      kind: 'branch',
      status: 'stale',
      settledAt: '2026-12-20T00:00:00.000Z',
      settledBy: 'planning-session',
      resolution: 'Active stale example.',
    }),
    request({
      id: 'stale-cold-newer',
      workspace,
      feature: 'cold',
      task: 'cold/04',
      kind: 'branch',
      status: 'stale',
      settledAt: '2026-12-28T00:00:00.000Z',
      settledBy: 'planning-session',
      resolution: 'Archived stale example.',
    }),
    request({
      id: 'stale-deleted-newest',
      workspace,
      feature: 'smoke',
      task: 'smoke/04',
      kind: 'branch',
      status: 'stale',
      settledAt: '2026-12-29T00:00:00.000Z',
      settledBy: 'planning-session',
      resolution: 'Deleted stale example.',
    }),
  )
  // Every record is `open` or terminal exactly as written: the read never
  // rewrites a status, drops a record or adds one to hide it.
  const before = JSON.parse(JSON.stringify(state)) as RepairRequestState
  const deps = {
    tasks: {
      async needYou() {
        return { workspace, tasks: [] }
      },
    },
    repairRequests: {
      async read() {
        return state
      },
      async run() {
        throw new Error('the repair report read path must never write the ledger')
      },
    },
  } as unknown as RepairReportDeps

  const report = await readRepairReport(deps, { agent: {} as never })
  assert.deepEqual(report.open.map(entry => entry.task), ['live/01'],
    'only the existing unarchived feature stays in the open list')
  assert.equal(report.recent.accepted?.task, 'live/02', 'a newer archived or deleted accepted example is skipped')
  assert.equal(report.recent.rejected?.task, 'live/03', 'a newer legacy-archived rejected example is skipped')
  assert.equal(report.recent.stale?.task, 'live/04', 'newer archived and deleted stale examples are skipped')
  assert.deepEqual(state, before, 'the ledger keeps every record and its recorded status untouched')

  const text = renderRepairReport(report)
  assert.match(text, /## Open repair requests \(1\)/u)
  for (const hidden of ['cold/01', 'legacy/01', 'smoke/01', 'cold/02', 'smoke/02', 'legacy/03', 'cold/04', 'smoke/04']) {
    assert.equal(text.includes(hidden), false, `${hidden} never enters the report`)
  }
  assert.match(text, /accepted: .*live\/02 .*Active accepted example\./u)
  assert.match(text, /rejected: .*live\/03 .*Active rejected example\./u)
  assert.match(text, /stale: .*live\/04 .*Active stale example\./u)
})

test('a status with only archived or deleted history has no recently settled example', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'repair-report-no-active-example-'))
  await mkdir(join(workspace, '.scratch', 'live'), { recursive: true })
  await mkdir(join(workspace, '.scratch', 'legacy'), { recursive: true })
  await writeFile(join(workspace, '.scratch', 'legacy', '.archive.json'), '{}', 'utf8')
  const state = ledger(
    request({ id: 'open-live', workspace, feature: 'live', task: 'live/01' }),
    request({
      id: 'accepted-deleted',
      workspace,
      feature: 'smoke',
      task: 'smoke/01',
      status: 'accepted',
      settledAt: '2026-12-29T00:00:00.000Z',
      settledBy: 'planning-session',
      resolution: 'Deleted feature accepted history.',
    }),
    request({
      id: 'rejected-legacy',
      workspace,
      feature: 'legacy',
      task: 'legacy/01',
      status: 'rejected',
      settledAt: '2026-12-29T00:00:00.000Z',
      settledBy: 'planning-session',
      resolution: 'Legacy archived rejected history.',
    }),
    request({
      id: 'stale-deleted',
      workspace,
      feature: 'smoke',
      task: 'smoke/02',
      status: 'stale',
      settledAt: '2026-12-29T00:00:00.000Z',
      settledBy: 'planning-session',
      resolution: 'Deleted feature stale history.',
    }),
  )
  const before = JSON.parse(JSON.stringify(state)) as RepairRequestState
  const report = await readRepairReport({
    tasks: {
      async needYou() {
        return { workspace, tasks: [] }
      },
    },
    repairRequests: {
      async read() {
        return state
      },
    },
  } as unknown as RepairReportDeps, { agent: {} as never })
  assert.deepEqual(report.open.map(entry => entry.task), ['live/01'])
  assert.equal(report.recent.accepted, undefined, 'no active accepted example is fabricated')
  assert.equal(report.recent.rejected, undefined, 'no active rejected example is fabricated')
  assert.equal(report.recent.stale, undefined, 'no active stale example is fabricated')
  assert.deepEqual(state, before)
  const text = renderRepairReport(report)
  assert.match(text, /accepted: none recorded/u)
  assert.match(text, /rejected: none recorded/u)
  assert.match(text, /stale: none recorded/u)
  assert.equal(text.includes('smoke/01'), false)
  assert.equal(text.includes('legacy/01'), false)
})

test('the pure builder applies an explicit active feature set to open and settled requests', () => {
  const report = buildRepairReport({
    workspace: WORKSPACE,
    tickets: [],
    activeFeatures: new Set(['live']),
    requests: [
      request({ id: 'open-live', feature: 'live', task: 'live/01' }),
      request({ id: 'open-gone', feature: 'smoke', task: 'smoke/01' }),
      request({
        id: 'accepted-gone',
        feature: 'smoke',
        task: 'smoke/02',
        status: 'accepted',
        settledAt: '2026-12-29T00:00:00.000Z',
        settledBy: 'planning-session',
      }),
      request({
        id: 'accepted-live',
        feature: 'live',
        task: 'live/02',
        status: 'accepted',
        settledAt: '2026-12-20T00:00:00.000Z',
        settledBy: 'planning-session',
      }),
    ],
  })
  assert.deepEqual(report.open.map(entry => entry.task), ['live/01'])
  assert.equal(report.recent.accepted?.task, 'live/02')
})

test('the packaged skill is human-only, in the Worker deny list and ships the read-only asset', () => {
  const content = readFileSync(new URL('assets/skills/workspace-repair.md', root), 'utf8')
  const skill = workspaceRepairSkillRegistration({
    path: '/workspace/assets/skills/workspace-repair.md',
    content,
    description: 'Human command that prints the read-only repair report.',
  })

  assert.equal(skill.name, WORKSPACE_REPAIR_SKILL_NAME)
  assert.equal(skill.name, 'workspace-repair')
  assert.equal(skill.provider, 'dsh-superagent-workbench')
  assert.deepEqual(skill.invocation, { modelInvocable: false, userInvocable: true }, 'only a human can invoke the command')
  assert.deepEqual(skill.resourceBase, { kind: 'directory', path: '/workspace/assets/skills' })
  assert.equal(skill.content.startsWith('---'), false, 'the registered content strips the frontmatter block')
  assert.ok(skill.content.startsWith('# Workspace repair\n'), 'the registered content keeps its heading')
  assert.ok(skill.content.includes(WORKSPACE_REPAIR_TOOL_NAME), 'the skill names the shared read-only tool')
  assert.match(skill.content, /read-only/i)
  assert.match(skill.content, /Do not create or edit a ticket/i)
  assert.match(skill.content, /need_you/)

  assert.ok((PLUGIN_SKILL_IDS as readonly string[]).includes(WORKSPACE_REPAIR_SKILL_NAME), 'Workers never see the repair skill')
  assert.equal(isPluginSkillId(WORKSPACE_REPAIR_SKILL_NAME), true)
  assert.equal(isPluginSkillId('workspace-repair-unknown'), false, 'the deny set stays exact')

  assert.ok(content.startsWith('---\n'), 'the asset carries frontmatter for standalone discovery')
  assert.match(content, /^name: workspace-repair$/m)
  assert.match(content, /^disable-model-invocation: true$/m)
  assert.match(content, /^user-invocable: true$/m)
  assert.match(content, /^# Workspace repair$/m)
})

test('the shared read tool stays under the plugin prefix', () => {
  assert.equal(WORKSPACE_REPAIR_TOOL_NAME, 'superagent_repair')
  assert.equal(WORKSPACE_REPAIR_TOOL_NAME.startsWith('superagent_'), true)
})

const PLANNING_SESSION = 'planning-session'
const CONTROLLER_SESSION = 'controller-session'

const controllerActor: RepairRequestActor = {
  role: 'portfolio-controller',
  sessionId: CONTROLLER_SESSION,
}

function planningAgent(sessionId = PLANNING_SESSION): Agent {
  return { id: sessionId } as unknown as Agent
}

function workspaceSettleDeps(
  state: RepairRequestState,
  options: { root?: string; planningSessionId?: string; refuse?: string } = {},
): WorkspaceRepairDeps {
  return {
    tasks: {
      async needYou() {
        return { workspace: options.root ?? WORKSPACE, tasks: [] }
      },
    },
    workspace: {
      async requireBoundMain() {
        if (options.refuse !== undefined) throw new Error(options.refuse)
        return {
          workspace: {
            root: options.root ?? WORKSPACE,
            planningSessionId: options.planningSessionId ?? PLANNING_SESSION,
          },
        }
      },
    },
    repairRequests: {
      async read() {
        return state
      },
      async run<T>(mutate: (current: RepairRequestState) => Promise<T>): Promise<T> {
        return await mutate(state)
      },
    },
  } as unknown as WorkspaceRepairDeps
}

test('a bound Domain Lead settles one open request and the ledger records who and when', async () => {
  const state = ledger(request({ id: 'open-1' }))
  const deps = workspaceSettleDeps(state)
  const now = Date.parse('2026-12-18T14:00:00.000Z')

  const settled = await settleWorkspaceRepairRequest(deps, {
    agent: planningAgent(),
    requestId: 'open-1',
    status: 'accepted',
    resolution: 'Reconciled the acceptance with the spec.',
    reference: 'commit abc123',
    now,
  })

  assert.equal(settled.status, 'accepted')
  assert.equal(settled.settledBy, PLANNING_SESSION, 'settledBy is the current Session identity')
  assert.equal(settled.settledAt, new Date(now).toISOString(), 'settledAt is the settle time')
  assert.equal(settled.resolution, 'Reconciled the acceptance with the spec.')
  assert.equal(settled.reference, 'commit abc123', 'the optional evidence reference is recorded')
  assert.deepEqual(state.requests['open-1'], settled, 'the in-place ledger is the settled request')
})

test('terminal requests never reopen or convert, and a repeated settle is explicitly refused', async () => {
  for (const from of ['accepted', 'rejected', 'stale'] as const) {
    const state = ledger(request({
      id: 'terminal',
      status: from,
      settledAt: '2026-12-18T12:00:00.000Z',
      settledBy: PLANNING_SESSION,
      resolution: 'Already settled.',
    }))
    const deps = workspaceSettleDeps(state)

    await assert.rejects(
      settleWorkspaceRepairRequest(deps, {
        agent: planningAgent(),
        requestId: 'terminal',
        status: from === 'accepted' ? 'rejected' : 'accepted',
        resolution: 'Try to convert.',
      }),
      new RegExp(`already ${from}; only open -> accepted / rejected / stale is legal`, 'u'),
      `a ${from} request never converts to another terminal state`,
    )
    await assert.rejects(
      settleWorkspaceRepairRequest(deps, {
        agent: planningAgent(),
        requestId: 'terminal',
        status: 'open',
        resolution: 'Try to reopen.',
      }),
      /may settle a repair request only as accepted, rejected, stale/u,
      `a ${from} request never reopens as open`,
    )
    assert.equal(state.requests.terminal?.status, from, 'the refused calls leave the terminal state untouched')
  }

  // The chosen repeat-settle behaviour is an explicit refusal, not idempotency.
  const state = ledger(request({ id: 'open-1' }))
  const deps = workspaceSettleDeps(state)
  await settleWorkspaceRepairRequest(deps, {
    agent: planningAgent(),
    requestId: 'open-1',
    status: 'accepted',
    resolution: 'First settle.',
  })
  await assert.rejects(
    settleWorkspaceRepairRequest(deps, {
      agent: planningAgent(),
      requestId: 'open-1',
      status: 'accepted',
      resolution: 'Second settle.',
    }),
    /already accepted/u,
  )
  assert.equal(state.requests['open-1']?.resolution, 'First settle.', 'the refused repeat keeps the first note')
})

test('the controller role and a non-Domain Lead cannot settle', async () => {
  const state = ledger(request({ id: 'open-1' }))

  // The pure write path refuses the Portfolio Controller role itself.
  assert.throws(
    () => settleRepairRequest(state, {
      id: 'open-1',
      status: 'accepted',
      actor: controllerActor,
      workspaceMainSessionId: PLANNING_SESSION,
    }),
    /Only the owning Workspace Domain Lead may settle/u,
  )

  // The tool path resolves the Workspace binding first and refuses a caller
  // that is not the bound Domain Lead.
  const deps = workspaceSettleDeps(state, { refuse: 'not-main-session: only the bound Workspace Domain Lead may settle.' })
  await assert.rejects(
    settleWorkspaceRepairRequest(deps, {
      agent: planningAgent('someone-else'),
      requestId: 'open-1',
      status: 'accepted',
      resolution: 'Not my request.',
    }),
    /not-main-session/u,
  )
  assert.equal(state.requests['open-1']?.status, 'open', 'a refused caller writes nothing')
  assert.equal(state.requests['open-1']?.settledBy, undefined)
})

test('settling an unknown request or another Workspace request is refused readably', async () => {
  const state = ledger(
    request({ id: 'open-1' }),
    request({ id: 'other-workspace', workspace: OTHER_WORKSPACE, task: 'other/01' }),
  )
  const deps = workspaceSettleDeps(state)

  await assert.rejects(
    settleWorkspaceRepairRequest(deps, {
      agent: planningAgent(),
      requestId: 'missing',
      status: 'accepted',
      resolution: 'No such request.',
    }),
    /No repair request "missing" is recorded/u,
    'an unknown request id is refused with a readable reason',
  )

  await assert.rejects(
    settleWorkspaceRepairRequest(deps, {
      agent: planningAgent(),
      requestId: 'other-workspace',
      status: 'accepted',
      resolution: 'Not this Workspace.',
    }),
    /belongs to Workspace \/ws\/repair-other, not \/ws\/repair-demo/u,
    'a request owned by another Workspace is refused with a readable reason',
  )

  assert.equal(state.requests['open-1']?.status, 'open', 'the refused calls write nothing')
  assert.equal(state.requests['other-workspace']?.status, 'open', 'the other Workspace request is untouched')
})

test('an empty resolution is refused before any ledger write', async () => {
  const state = ledger(request({ id: 'open-1' }))
  const deps = workspaceSettleDeps(state)

  await assert.rejects(
    settleWorkspaceRepairRequest(deps, {
      agent: planningAgent(),
      requestId: 'open-1',
      status: 'accepted',
      resolution: '   ',
    }),
    /resolution must be a non-empty settle note/u,
  )
  assert.equal(state.requests['open-1']?.status, 'open')
  assert.equal(state.requests['open-1']?.settledAt, undefined)
})
