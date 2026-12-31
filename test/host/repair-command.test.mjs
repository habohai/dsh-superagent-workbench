/**
 * Real Host acceptance for planning-repair-channel/03: the human-only
 * `/workspace-repair` capability prints the three-block repair report, is
 * strictly read-only, and still prints all three blocks when the ledger and
 * the pending list are empty.
 *
 * The test boots the real DSH Host, the real Workspace binding and the real
 * computed `need_you` scan. The repair-request ledger is the plugin's own
 * `repair-requests.json`; there is no fake Host and no fake Task scan.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  callPanel,
  callTool,
  createWorkbenchWorkspace,
  snapshotDirectory,
} from './helpers/workspace-fixture.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const REPAIR_TOOL = 'superagent_repair'

let host
let ctx
let controllerSessionId
const handles = []

async function newAgent(sessionId, cwd) {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd },
    agentOptions: { provider: 'harness-fake', model: 'fake-model' },
  })
  handles.push(handle)
  return handle.agent
}

async function freshDir(label) {
  return mkdtemp(join(host.home, `${label}-`))
}

async function waitIdle(agent, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (agent.status !== 'idle' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await agent.whenIdle()
}

/**
 * Create the real Portfolio Controller Session through the panel entry, so the
 * controller scope and its whitelist guard are the production ones.
 */
async function ensureController() {
  if (controllerSessionId !== undefined) return ctx.agents.get(controllerSessionId)
  const anchorBase = await freshDir('repair-controller-anchor')
  const anchor = await newAgent('repair-controller-anchor-main', anchorBase)
  const first = await callPanel(ctx, anchor, { action: 'controller-session' })
  assert.equal(first.ok, true, first.text)
  controllerSessionId = first.value.sessionId
  await waitIdle(ctx.agents.get(controllerSessionId))
  return ctx.agents.get(controllerSessionId)
}

async function createBoundWorkspace(label) {
  const base = await freshDir(label)
  const workspace = join(base, 'workspace')
  await createWorkbenchWorkspace(workspace, { title: `${label} workbench` })
  const agent = await newAgent(`${label}-main`, base)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  return { base, workspace: await realpath(workspace), agent }
}

/** Write one ticket whose recorded execution state is already a person state. */
async function writeTicket(workspace, feature, number, title, execution) {
  const directory = join(workspace, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, `${number}-ticket.md`), `# ${number}: ${title}

**What to build:** ${title}.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** ${execution}

- [ ] Preserve this checklist item
`, 'utf8')
}

/** Write the plugin's own repair-request ledger file. */
async function writeRepairLedger(requests) {
  const file = join(host.home, 'data', 'dsh-superagent-workbench', 'repair-requests.json')
  await mkdir(join(host.home, 'data', 'dsh-superagent-workbench'), { recursive: true })
  await writeFile(file, `${JSON.stringify({ version: 1, requests }, null, 2)}\n`, 'utf8')
  return file
}

function repairRequest(overrides) {
  return {
    workspace: '',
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

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
})

after(async () => {
  for (const handle of handles.reverse()) {
    try {
      await handle.dispose()
    } catch {
      // Best-effort teardown of the test Sessions.
    }
  }
  await host?.close()
})

test('the plugin registers the human-only repair command and its read/settle tool', async () => {
  const skills = await ctx.skills.list()
  const skill = skills.find(entry => entry.name === 'workspace-repair')
  assert.ok(skill, 'the plugin registers the workspace-repair skill')
  assert.equal(skill.invocation.modelInvocable, false, 'the model cannot invoke /workspace-repair')
  assert.equal(skill.invocation.userInvocable, true, 'the human can invoke /workspace-repair')
  assert.equal(skill.provider, 'dsh-superagent-workbench')
  const detail = await ctx.skills.get('workspace-repair')
  assert.ok(detail, 'the packaged skill body is registered')
  assert.equal(detail.content.startsWith('---'), false, 'the registered body strips the frontmatter')
  assert.ok(detail.content.startsWith('# Workspace repair'), 'the body keeps its heading')
  assert.match(detail.content, /superagent_repair/, 'the command tells the model to call the shared repair tool')
  assert.match(detail.content, /read-only/i)
  assert.match(detail.content, /Do not create or edit a ticket/i)

  const tool = ctx.tools.getAll().find(entry => entry.name === REPAIR_TOOL)
  assert.ok(tool, 'the plugin registers the superagent_repair tool')
  assert.deepEqual(
    Object.keys(tool.parameters.properties ?? {}),
    ['action', 'requestId', 'status', 'resolution', 'reference'],
    'the repair tool exposes the read and settle parameters',
  )
  assert.deepEqual(tool.parameters.properties.action.enum, ['read', 'settle'])
  assert.deepEqual(tool.parameters.properties.status.enum, ['accepted', 'rejected', 'stale'])
})

test('the report contains the open request, the pending list and the settled examples', async () => {
  const { workspace, agent } = await createBoundWorkspace('repair-report')
  await writeTicket(workspace, 'demo', '01', 'Build the widget', 'blocked')
  await writeTicket(workspace, 'demo', '02', 'Choose the storage', 'needs-decision')
  const other = await createBoundWorkspace('repair-other')
  const ledgerFile = await writeRepairLedger({
    'open-routine': repairRequest({ id: 'open-routine', workspace, task: 'demo/01' }),
    'accepted-example': repairRequest({
      id: 'accepted-example',
      workspace,
      task: 'demo/02',
      kind: 'docs',
      risk: 'major',
      status: 'accepted',
      settledAt: '2026-12-18T12:00:00.000Z',
      settledBy: 'planning-session',
      resolution: 'Updated the Workspace design document.',
    }),
    'rejected-example': repairRequest({
      id: 'rejected-example',
      workspace,
      task: 'demo/03',
      kind: 'config',
      status: 'rejected',
      settledAt: '2026-12-18T11:00:00.000Z',
      settledBy: 'planning-session',
      resolution: 'The verification command is intentional.',
    }),
    'stale-example': repairRequest({
      id: 'stale-example',
      workspace,
      task: 'demo/06',
      kind: 'branch',
      status: 'stale',
      settledAt: '2026-12-18T09:30:00.000Z',
      settledBy: 'planning-session',
      resolution: 'The branch was already merged.',
    }),
    'other-workspace': repairRequest({ id: 'other-workspace', workspace: other.workspace, task: 'other/01' }),
  })
  const ledgerBefore = await readFile(ledgerFile, 'utf8')
  const workspaceBefore = await snapshotDirectory(workspace)

  const first = await callTool(ctx, agent, REPAIR_TOOL, {})
  assert.equal(first.isError, false, first.text)
  const text = first.text
  assert.match(text, /Workspace repair report: /u)
  assert.match(text, /## Open repair requests \(1\)/u)
  assert.match(text, /demo\/01 \| ticket \| routine \| opened 2026-12-18T08:00:00\.000Z/u)
  assert.match(text, /phenomenon: The acceptance contradicts the spec\./u)
  assert.match(text, /## Pending list \(2\)/u)
  assert.match(text, /1 blocked, 1 needs-decision\./u)
  assert.match(text, /- demo\/01 \(demo\) \| blocked \| waits for blocked/u)
  assert.match(text, /- demo\/02 \(demo\) \| needs-decision \| waits for answer/u)
  assert.match(text, /## Recently settled/u)
  assert.match(text, /accepted: .*demo\/02 \| docs \| major \| settled 2026-12-18T12:00:00\.000Z \| Updated the Workspace design document\./u)
  assert.match(text, /rejected: .*demo\/03 \| config \| routine \| settled 2026-12-18T11:00:00\.000Z \| The verification command is intentional\./u)
  assert.match(text, /stale: .*demo\/06 \| branch \| routine \| settled 2026-12-18T09:30:00\.000Z \| The branch was already merged\./u)
  assert.equal(text.includes('other/01'), false, 'the other Workspace request is not shown')

  // Read-only: the ledger, every ticket and every file stay byte-identical,
  // and no run state file appears.
  const second = await callTool(ctx, agent, REPAIR_TOOL, {})
  assert.equal(second.isError, false, second.text)
  assert.equal(second.text, text, 'repeating the command prints the same report')
  assert.equal(await readFile(ledgerFile, 'utf8'), ledgerBefore, 'the repair-request ledger is untouched')
  assert.deepEqual(await snapshotDirectory(workspace), workspaceBefore, 'no ticket, doc or .scratch file changed')
  await assert.rejects(readFile(join(host.home, 'data', 'dsh-superagent-workbench', 'runs.json'), 'utf8'))
})

test('an empty ledger and an empty pending list still print all three blocks', async () => {
  const ledgerFile = await writeRepairLedger({})
  const { workspace, agent } = await createBoundWorkspace('repair-empty')
  const workspaceBefore = await snapshotDirectory(workspace)

  const empty = await callTool(ctx, agent, REPAIR_TOOL, {})
  assert.equal(empty.isError, false, empty.text)
  assert.match(empty.text, /## Open repair requests \(0\)/u)
  assert.match(empty.text, /No open repair request\./u)
  assert.match(empty.text, /## Pending list \(0\)/u)
  assert.match(empty.text, /No blocked or needs-decision ticket and no need_you row waits for a person\./u)
  assert.match(empty.text, /## Recently settled/u)
  assert.match(empty.text, /accepted: none recorded/u)
  assert.match(empty.text, /rejected: none recorded/u)
  assert.match(empty.text, /stale: none recorded/u)
  assert.equal(empty.text.includes('undefined'), false)

  assert.equal(await readFile(ledgerFile, 'utf8'), `${JSON.stringify({ version: 1, requests: {} }, null, 2)}\n`, 'the empty ledger is untouched')
  assert.deepEqual(await snapshotDirectory(workspace), workspaceBefore, 'the empty Workspace stays untouched')
})

test('the report skips open and recently settled requests of archived and deleted features', async () => {
  const { workspace, agent } = await createBoundWorkspace('repair-report-scope')
  // Active feature: live directory, no archive marker.
  await writeTicket(workspace, 'live', '01', 'Build the live widget', 'blocked')
  // Cold-stored archive: marker stays in the live directory while the content
  // was moved to the reserved `.scratch/archive/<feature>/` cold storage.
  await mkdir(join(workspace, '.scratch', 'cold'), { recursive: true })
  await writeFile(
    join(workspace, '.scratch', 'cold', '.archive.json'),
    JSON.stringify({ archivedAt: '2026-12-30T00:00:00.000Z', feature: 'cold', workspace }),
    'utf8',
  )
  await mkdir(join(workspace, '.scratch', 'archive', 'cold', 'issues'), { recursive: true })
  // Legacy marker-only archive: the marker sits beside the still-live ticket.
  await writeTicket(workspace, 'legacy', '01', 'Legacy archived ticket', 'blocked')
  await writeFile(
    join(workspace, '.scratch', 'legacy', '.archive.json'),
    JSON.stringify({ feature: 'legacy', workspace }),
    'utf8',
  )
  // Deleted feature `smoke` has no directory in the Workspace at all.
  const ledgerFile = await writeRepairLedger({
    'open-live': repairRequest({ id: 'open-live', workspace, feature: 'live', task: 'live/01' }),
    'open-cold': repairRequest({ id: 'open-cold', workspace, feature: 'cold', task: 'cold/01' }),
    'open-legacy': repairRequest({ id: 'open-legacy', workspace, feature: 'legacy', task: 'legacy/01' }),
    'open-smoke': repairRequest({ id: 'open-smoke', workspace, feature: 'smoke', task: 'smoke/01' }),
    'accepted-live': repairRequest({
      id: 'accepted-live',
      workspace,
      feature: 'live',
      task: 'live/02',
      status: 'accepted',
      settledAt: '2026-12-20T00:00:00.000Z',
      settledBy: 'planning-session',
      resolution: 'Active accepted example.',
    }),
    'accepted-smoke-newer': repairRequest({
      id: 'accepted-smoke-newer',
      workspace,
      feature: 'smoke',
      task: 'smoke/02',
      status: 'accepted',
      settledAt: '2026-12-29T00:00:00.000Z',
      settledBy: 'planning-session',
      resolution: 'Deleted accepted example.',
    }),
    'rejected-live': repairRequest({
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
    'rejected-legacy-newer': repairRequest({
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
    'stale-live': repairRequest({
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
    'stale-cold-newer': repairRequest({
      id: 'stale-cold-newer',
      workspace,
      feature: 'cold',
      task: 'cold/04',
      kind: 'branch',
      status: 'stale',
      settledAt: '2026-12-28T00:00:00.000Z',
      settledBy: 'planning-session',
      resolution: 'Cold archived stale example.',
    }),
    'stale-smoke-newest': repairRequest({
      id: 'stale-smoke-newest',
      workspace,
      feature: 'smoke',
      task: 'smoke/04',
      kind: 'branch',
      status: 'stale',
      settledAt: '2026-12-29T00:00:00.000Z',
      settledBy: 'planning-session',
      resolution: 'Deleted stale example.',
    }),
  })
  const ledgerBefore = await readFile(ledgerFile, 'utf8')
  const workspaceBefore = await snapshotDirectory(workspace)

  const first = await callTool(ctx, agent, REPAIR_TOOL, {})
  assert.equal(first.isError, false, first.text)
  const text = first.text
  assert.match(text, /## Open repair requests \(1\)/u)
  assert.match(text, /live\/01 \| ticket \| routine \| opened 2026-12-18T08:00:00\.000Z/u)
  assert.match(text, /## Pending list \(1\)/u)
  assert.match(text, /- live\/01 \(live\) \| blocked \| waits for blocked/u)
  assert.match(text, /accepted: .*live\/02 \| ticket \| routine \| settled 2026-12-20T00:00:00\.000Z \| Active accepted example\./u)
  assert.match(text, /rejected: .*live\/03 \| config \| routine \| settled 2026-12-20T00:00:00\.000Z \| Active rejected example\./u)
  assert.match(text, /stale: .*live\/04 \| branch \| routine \| settled 2026-12-20T00:00:00\.000Z \| Active stale example\./u)
  for (const hidden of [
    'cold/01', 'legacy/01', 'smoke/01',
    'smoke/02', 'legacy/03', 'cold/04', 'smoke/04',
  ]) {
    assert.equal(text.includes(hidden), false, `${hidden} from an archived or deleted feature is not shown`)
  }
  assert.equal(text.includes('Deleted accepted example.'), false)
  assert.equal(text.includes('Legacy archived rejected example.'), false)
  assert.equal(text.includes('Cold archived stale example.'), false)

  // Read-only: the report never settles, rewrites or drops ledger records and
  // leaves the archived / deleted feature files exactly as they were.
  const second = await callTool(ctx, agent, REPAIR_TOOL, {})
  assert.equal(second.isError, false, second.text)
  assert.equal(second.text, text, 'repeating the command prints the same report')
  assert.equal(await readFile(ledgerFile, 'utf8'), ledgerBefore, 'the repair-request ledger is byte-identical')
  assert.deepEqual(await snapshotDirectory(workspace), workspaceBefore, 'no marker, cold copy or ticket changed')
  const ledger = JSON.parse(await readFile(ledgerFile, 'utf8'))
  for (const id of ['open-cold', 'open-legacy', 'open-smoke']) {
    assert.equal(ledger.requests[id].status, 'open', `${id} keeps its recorded status`)
  }
})

test('the bound Domain Lead settles a request and reads it back; the controller settle is refused', async () => {
  const { workspace, agent } = await createBoundWorkspace('repair-settle')
  const other = await createBoundWorkspace('repair-settle-other')
  // The settled request names the active feature `demo`; its live directory exists.
  await mkdir(join(workspace, '.scratch', 'demo'), { recursive: true })
  const ledgerFile = await writeRepairLedger({
    'open-settle': repairRequest({ id: 'open-settle', workspace, task: 'demo/01' }),
    'open-other': repairRequest({ id: 'open-other', workspace: other.workspace, task: 'other/01' }),
  })

  // The bound Domain Lead settles an open request, writing settledAt and
  // settledBy from its own identity plus the resolution and evidence reference.
  const settled = await callTool(ctx, agent, REPAIR_TOOL, {
    action: 'settle',
    requestId: 'open-settle',
    status: 'accepted',
    resolution: 'Applied the acceptance fix.',
    reference: 'commit abc123',
  })
  assert.equal(settled.isError, false, settled.text)
  assert.match(settled.text, /Settled repair request open-settle as accepted/u)

  const ledger = JSON.parse(await readFile(ledgerFile, 'utf8'))
  assert.equal(ledger.requests['open-settle'].status, 'accepted')
  assert.equal(ledger.requests['open-settle'].settledBy, 'repair-settle-main', 'settledBy is the calling Session')
  assert.match(ledger.requests['open-settle'].settledAt, /^\d{4}-\d{2}-\d{2}T/u)
  assert.equal(ledger.requests['open-settle'].resolution, 'Applied the acceptance fix.')
  assert.equal(ledger.requests['open-settle'].reference, 'commit abc123')
  assert.equal(ledger.requests['open-other'].status, 'open', 'another Workspace request is untouched')

  // The report reads the settled entry back: the request left the open block
  // and appears in the settled block.
  const report = await callTool(ctx, agent, REPAIR_TOOL, {})
  assert.equal(report.isError, false, report.text)
  assert.match(report.text, /## Open repair requests \(0\)/u)
  assert.match(report.text, /accepted: .*demo\/01 \| ticket \| routine \| settled .*Applied the acceptance fix\./u)
  assert.match(report.text, /rejected: none recorded/u)
  assert.match(report.text, /stale: none recorded/u)

  // Repeating the same terminal settle is explicitly refused, not idempotent.
  const repeated = await callTool(ctx, agent, REPAIR_TOOL, {
    action: 'settle',
    requestId: 'open-settle',
    status: 'accepted',
    resolution: 'Try again.',
  })
  assert.equal(repeated.isError, true, repeated.text)
  assert.match(repeated.text, /already accepted/u)
  const ledgerAfterRepeat = await readFile(ledgerFile, 'utf8')
  assert.equal(ledgerAfterRepeat, `${JSON.stringify(ledger, null, 2)}\n`, 'a refused repeat leaves the ledger unchanged')

  // Unknown and other-Workspace requests are refused readably.
  const unknown = await callTool(ctx, agent, REPAIR_TOOL, {
    action: 'settle',
    requestId: 'missing',
    status: 'accepted',
    resolution: 'No such request.',
  })
  assert.equal(unknown.isError, true, unknown.text)
  assert.match(unknown.text, /No repair request "missing" is recorded/u)

  const otherRequest = await callTool(ctx, agent, REPAIR_TOOL, {
    action: 'settle',
    requestId: 'open-other',
    status: 'accepted',
    resolution: 'Not this Workspace.',
  })
  assert.equal(otherRequest.isError, true, otherRequest.text)
  assert.match(otherRequest.text, /belongs to Workspace .*not/u)
  assert.equal(
    JSON.parse(await readFile(ledgerFile, 'utf8')).requests['open-other'].status,
    'open',
    'the other Workspace request is still open',
  )

  // The Portfolio Controller's settle call is refused by its whitelist guard
  // and writes nothing.
  const controller = await ensureController()
  const refused = await callTool(ctx, controller, REPAIR_TOOL, {
    action: 'settle',
    requestId: 'open-other',
    status: 'stale',
    resolution: 'The controller cannot settle.',
  })
  assert.equal(refused.isError, true, refused.text)
  assert.match(refused.text, /not in the Portfolio Controller whitelist/u)
  assert.equal(await readFile(ledgerFile, 'utf8'), ledgerAfterRepeat, 'the controller write attempt leaves the ledger byte-identical')
})

test('the panel approve / reject command settles a major request through the shared write and its need-you row disappears', async () => {
  const { workspace, agent } = await createBoundWorkspace('repair-panel')
  // Only a request naming an existing, unarchived feature enters need-you:
  // create the live `demo` directory without an archive marker.
  await mkdir(join(workspace, '.scratch', 'demo'), { recursive: true })
  const ledgerFile = await writeRepairLedger({
    'panel-major-accept': repairRequest({
      id: 'panel-major-accept',
      workspace,
      task: 'demo/01',
      kind: 'authorization',
      risk: 'major',
      phenomenon: 'The change moves an authorization boundary.',
    }),
    'panel-major-reject': repairRequest({
      id: 'panel-major-reject',
      workspace,
      task: 'demo/02',
      kind: 'spec',
      risk: 'major',
      phenomenon: 'The spec contradicts itself.',
    }),
    'panel-routine': repairRequest({
      id: 'panel-routine',
      workspace,
      task: 'demo/03',
      kind: 'docs',
      risk: 'routine',
      phenomenon: 'A routine docs improvement.',
    }),
  })

  // Before settling: the Domain Lead's need-you read carries the two open
  // major requests as human approval rows, never the routine request.
  const before = await callPanel(ctx, agent, { action: 'need-you' })
  assert.equal(before.ok, true, before.text)
  const repairRows = before.value.tasks.filter(row => row.source === 'repair-request')
  assert.deepEqual(
    repairRows.map(row => row.id).sort(),
    ['panel-major-accept', 'panel-major-reject'],
    'only the two major repair requests are need-you rows',
  )
  for (const row of repairRows) {
    assert.equal(row.risk, 'major')
    assert.equal(row.owner, 'human')
    assert.equal(row.execution, 'needs-approval')
    assert.equal(row.approvalRequired, true)
    assert.equal(row.rowKind, 'derived')
    assert.equal(typeof row.hint, 'string')
    assert.ok(row.hint.trim() !== '')
  }
  assert.equal(repairRows.some(row => row.id === 'panel-routine'), false)

  const accepted = await callPanel(ctx, agent, {
    action: 'settle-repair-request',
    requestId: 'panel-major-accept',
    status: 'accepted',
    resolution: 'Approved after reading the evidence.',
  })
  assert.equal(accepted.ok, true, accepted.text)
  assert.equal(accepted.value.status, 'accepted')
  assert.equal(accepted.value.resolution, 'Approved after reading the evidence.')
  assert.equal(accepted.value.settledBy, 'repair-panel-main', 'the owning Domain Lead is the recorded actor')

  let ledger = JSON.parse(await readFile(ledgerFile, 'utf8'))
  assert.equal(ledger.requests['panel-major-accept'].status, 'accepted')
  assert.equal(ledger.requests['panel-major-accept'].settledBy, 'repair-panel-main')
  assert.equal(ledger.requests['panel-major-accept'].resolution, 'Approved after reading the evidence.')
  assert.match(ledger.requests['panel-major-accept'].settledAt, /^\d{4}-\d{2}-\d{2}T/u)
  assert.equal(ledger.requests['panel-major-reject'].status, 'open', 'the other request is untouched')

  // The accepted request left the need-you read: its row is gone, the other
  // major request is still waiting for a human.
  const after = await callPanel(ctx, agent, { action: 'need-you' })
  assert.equal(after.ok, true, after.text)
  assert.deepEqual(
    after.value.tasks.filter(row => row.source === 'repair-request').map(row => row.id),
    ['panel-major-reject'],
    'the settled row disappeared while the open major row stays',
  )

  // An empty resolution is refused readably and writes nothing.
  const ledgerBefore = await readFile(ledgerFile, 'utf8')
  const empty = await callPanel(ctx, agent, {
    action: 'settle-repair-request',
    requestId: 'panel-major-reject',
    status: 'rejected',
    resolution: '   ',
  })
  assert.equal(empty.ok, false)
  assert.match(empty.text, /resolution must be a non-empty settle note/u)
  assert.equal(await readFile(ledgerFile, 'utf8'), ledgerBefore, 'the empty-resolution refusal writes nothing')

  // The same panel command also works from the Portfolio Controller Session
  // (the cross-Workspace "Needs you" view): the recorded actor is still the
  // request's owning Domain Lead, never the controller.
  const controller = await ensureController()
  const rejected = await callPanel(ctx, controller, {
    action: 'settle-repair-request',
    requestId: 'panel-major-reject',
    status: 'rejected',
    resolution: 'The spec already decides this; no change is needed.',
  })
  assert.equal(rejected.ok, true, rejected.text)
  assert.equal(rejected.value.status, 'rejected')
  ledger = JSON.parse(await readFile(ledgerFile, 'utf8'))
  assert.equal(ledger.requests['panel-major-reject'].status, 'rejected')
  assert.equal(ledger.requests['panel-major-reject'].settledBy, 'repair-panel-main')
  assert.equal(
    ledger.requests['panel-major-reject'].resolution,
    'The spec already decides this; no change is needed.',
  )

  // A terminal request cannot be settled twice; the second command is refused.
  const repeated = await callPanel(ctx, agent, {
    action: 'settle-repair-request',
    requestId: 'panel-major-reject',
    status: 'rejected',
    resolution: 'Try again.',
  })
  assert.equal(repeated.ok, false, repeated.text)
  assert.match(repeated.text, /already rejected/u)

  const nothing = await callPanel(ctx, agent, { action: 'need-you' })
  assert.equal(nothing.ok, true, nothing.text)
  assert.deepEqual(nothing.value.tasks.filter(row => row.source === 'repair-request'), [])
})
