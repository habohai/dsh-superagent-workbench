import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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
  workspaceRepairSkillRegistration,
} from '../src/repair-command.js'
import type {
  RepairReportDeps,
  RepairReportPendingInput,
} from '../src/repair-command.js'
import type { RepairRequest, RepairRequestState } from '../src/repair-requests.js'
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
  const state = ledger(
    request({ id: 'open-routine' }),
    request({ id: 'other-workspace', workspace: OTHER_WORKSPACE, task: 'other/01' }),
  )
  const before = JSON.parse(JSON.stringify(state)) as RepairRequestState
  const calls: string[] = []
  const deps = {
    tasks: {
      async needYou() {
        calls.push('needYou')
        return {
          workspace: WORKSPACE,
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
  assert.equal(first.workspace, WORKSPACE, 'the report is scoped to the bound Workspace')
  assert.deepEqual(first.open.map(entry => entry.task), ['demo/01'])
  assert.equal(renderRepairReport(first), renderRepairReport(second), 'repeating the read prints the same report')
  assert.equal(Object.keys(deps.repairRequests).includes('run'), false, 'the read path has no write surface')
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
