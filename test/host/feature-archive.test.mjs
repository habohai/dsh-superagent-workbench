import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callPanel, callTool } from './helpers/workspace-fixture.mjs'

const STATUS_TOOL = 'superagent_status'
const TASK_TOOL = 'superagent_task'
const WORKSPACE_TOOL = 'superagent_workspace'
const STATE_DIR = 'dsh-superagent-workbench'
const WEBSERVER_PATCH = `- insert:
    - id: webserver
      name: '@deepseek-ai/dsh-host-webserver'
      config:
        host: 127.0.0.1
        port: 0
`

const SUMMARY_SECTIONS = ['## 目标', '## 最终决策', '## 关键产出', '## 遗留', '## 统计']

let host
let ctx
let pluginModule
let adapterDispose
const handles = []

before(async () => {
  host = await openRealHost({ extraPatch: WEBSERVER_PATCH })
  ctx = host.ctx
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  // create binds a fresh Domain Lead whose queued handover prompt runs the
  // profile's fake model.
  const { LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  )
  class ScriptedAdapter extends LlmAdapter {
    async *stream() {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'acknowledged' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'acknowledged' } }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  adapterDispose = ctx.llm.registerAdapter(['harness-fake'], new ScriptedAdapter())
  await waitForRoute()
})

after(async () => {
  adapterDispose?.()
  for (const handle of handles.reverse()) await handle.dispose()
  await host?.close()
})

async function waitIdle(agent, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (agent.status !== 'idle' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await agent.whenIdle()
}

async function createBoundLead(base, label, root, title) {
  const initiator = await newAgent(label, base)
  const created = await callTool(ctx, initiator, WORKSPACE_TOOL, { action: 'create', path: root, title })
  assert.equal(created.isError, false, created.text)
  const planningSessionId = created.result.value.workspace.planningSessionId
  assert.ok(planningSessionId)
  const agent = ctx.agents.get(planningSessionId)
  assert.ok(agent, 'the created Domain Lead is live')
  await waitIdle(agent)
  return agent
}

async function newAgent(sessionId, cwd, meta = {}) {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd, ...meta },
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
  })
  handles.push(handle)
  return handle.agent
}

async function freshDir(label) {
  return mkdtemp(join(host.home, `${label}-`))
}

async function waitForRoute() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const url = new URL('http://webserver/superagent-workbench/api/read')
    url.searchParams.set('sessionId', 'route-ready-probe')
    url.searchParams.set('action', 'overview')
    const response = await ctx.webServer.readResource(
      new Request(url.toString(), { method: 'GET' }),
      ctx.connection.browserPeer,
    )
    if (response.headers.get('content-type')?.includes('application/json') === true) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('the Superagent Workbench read route was not registered')
}

function stateTicket(number, title, execution) {
  return `# ${number}: ${title}

**What to build:** Exercise the archive compaction.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** ${execution}
**Worker:** none
**Reports:** none
`
}

/** A done ticket whose Execution history names every Worker Session it ran. */
function sessionTicket(number, title, workers) {
  return `# ${number}: ${title}

**What to build:** Exercise the Session archive with the feature.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** done
**Worker:** none
**Reports:** none

## Executions

<!-- Execution reports append below this line. -->

${workers.map((worker, index) => `### Execution ${index + 1}

- **Status:** done
- **Worker:** ${worker}
- **Time:** 2026-12-${String(18 + index).padStart(2, '0')}T00:00:00.000Z
- **Summary:** Historical Worker ${index + 1}.
`).join('\n')}`
}

/** Rewrite a feature's ticket with an Execution history naming Worker Sessions. */
async function writeSessionTicket(root, feature, number, title, workers) {
  await writeFile(
    join(root, '.scratch', feature, 'issues', `${number}-task.md`),
    sessionTicket(number, title, workers),
    'utf8',
  )
}

async function ensureFixedOrchestrator(workspace, feature, sessionId) {
  const module = await import(pathToFileURL(join(host.workspace, 'lib', 'orchestrator.js')).href)
  await module.ensureFixedOrchestratorSession({ workspace, feature, sessionId })
}

function archivedSessionSet() {
  return new Set(ctx.workspaceRegistry.archivedSessionIds.map(String))
}

async function writeFeature(root, feature, options = {}) {
  const directory = join(root, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  await writeFile(
    join(root, '.scratch', feature, 'spec.md'),
    options.spec ?? `# ${feature}\n`,
    'utf8',
  )
  for (const ticket of options.tickets ?? []) {
    await writeFile(
      join(directory, `${ticket.number}-task.md`),
      stateTicket(ticket.number, ticket.title, ticket.execution),
      'utf8',
    )
  }
}

async function writePassReview(canonical, feature, taskId, cycle = 1) {
  const reviewsPath = join(host.home, 'data', STATE_DIR, 'reviews.json')
  await mkdir(dirname(reviewsPath), { recursive: true })
  let reviews = { version: 1, reviews: {} }
  try {
    reviews = JSON.parse(await readFile(reviewsPath, 'utf8'))
  } catch (error) {
    if (!(error && typeof error === 'object' && error.code === 'ENOENT')) throw error
  }
  reviews.reviews[`${canonical}\u0000${feature}`] = {
    workspace: canonical,
    feature,
    reviewer: 'main-controller',
    reviewerKind: 'main-controller',
    verdict: 'pass',
    summary: 'Looks good.',
    findings: [],
    findingTaskIds: [],
    reviewedTaskIds: [taskId],
    cycle,
    recordedAt: '2026-12-18T00:00:00.000Z',
    file: `.scratch/${feature}/reviews/main-controller.md`,
    referenceTaskId: taskId,
    requestFingerprint: 'fp',
  }
  await writeFile(reviewsPath, `${JSON.stringify(reviews)}\n`, 'utf8')
}

function notificationSubscription(workspace, feature, chatId, threadId) {
  return {
    chatId,
    ...(threadId === undefined ? {} : { threadId }),
    workspace,
    feature,
    by: 'human',
    at: '2026-12-24T00:00:00.000Z',
  }
}

function pendingNotification(workspace, feature, chatId) {
  return {
    chatId,
    workspace,
    feature,
    eventKind: 'run.completed',
    stateVersion: 'version-1',
    createdAt: '2026-12-24T00:00:00.000Z',
    dueAt: '2026-12-24T00:10:00.000Z',
  }
}

async function writeNotificationState(state) {
  const file = join(host.home, 'data', STATE_DIR, 'notifications.json')
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
}

async function readNotificationState() {
  return JSON.parse(await readFile(join(host.home, 'data', STATE_DIR, 'notifications.json'), 'utf8'))
}

/** Split a SUMMARY.md into its `## ` sections. */
function summarySections(markdown) {
  const result = new Map()
  for (const part of markdown.split(/^## /gmu).slice(1)) {
    const newline = part.indexOf('\n')
    result.set(
      newline === -1 ? part.trim() : part.slice(0, newline).trim(),
      newline === -1 ? '' : part.slice(newline + 1).trim(),
    )
  }
  return result
}

test('archive-feature compacts into .scratch/archive: SUMMARY, cold tickets, no scheduling view, still searchable, idempotent', async () => {
  const base = await freshDir('feature-archive-compaction')
  const root = join(base, 'archive-ws')
  const agent = await createBoundLead(base, 'feature-archive-compaction-agent', root, 'Archive Compaction Workspace')
  const canonical = await realpath(root)

  await writeFeature(root, 'done-feature', {
    spec: '# done-feature\n\n**Goal:** Compact the archived feature into one page.\n\n'
      + '## Implementation Decisions\n\n- Keep the archive marker where readers already look.\n',
    tickets: [{ number: '01', title: 'Done task for done-feature', execution: 'done' }],
  })
  await writeFeature(root, 'ready-feature', {
    tickets: [{ number: '01', title: 'Still active', execution: 'pending' }],
  })
  await writePassReview(canonical, 'done-feature', 'done-feature/01', 2)

  const before = await callTool(ctx, agent, STATUS_TOOL, {})
  assert.equal(before.isError, false, before.text)
  assert.deepEqual(before.result.value.features.map(feature => feature.feature), ['done-feature', 'ready-feature'])
  assert.equal('archived' in before.result.value, false, 'the status tool Workspace output has no archived section')

  const archived = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'archive-feature',
    feature: 'done-feature',
  })
  assert.equal(archived.isError, false, archived.text)
  assert.equal(archived.result.value.archived, true)
  assert.equal(archived.result.value.archivedBy, agent.id)

  // The live feature directory keeps only the archive marker: no ticket file
  // and no spec remain there.
  const liveEntries = await readdir(join(root, '.scratch', 'done-feature'))
  assert.deepEqual(liveEntries, ['.archive.json'])
  await assert.rejects(() => stat(join(root, '.scratch', 'done-feature', 'spec.md')))
  await assert.rejects(() => stat(join(root, '.scratch', 'done-feature', 'issues')))

  // The cold copy keeps the exact spec / ticket bytes and a searchable
  // one-page summary by feature name.
  const archiveDirectory = join(root, '.scratch', 'archive', 'done-feature')
  const archivedEntries = await readdir(archiveDirectory)
  assert.deepEqual(archivedEntries.sort(), ['SUMMARY.md', 'issues', 'spec.md'])
  assert.match(await readFile(join(archiveDirectory, 'spec.md'), 'utf8'), /Compact the archived feature/u)
  const archivedTicket = await readFile(join(archiveDirectory, 'issues', '01-task.md'), 'utf8')
  assert.match(archivedTicket, /done-feature/u, 'search by feature name finds the archived ticket')
  const summary = await readFile(join(archiveDirectory, 'SUMMARY.md'), 'utf8')
  assert.match(summary, /done-feature/u, 'search by feature name finds SUMMARY.md')
  const sections = summarySections(summary)
  for (const heading of SUMMARY_SECTIONS) {
    const name = heading.replace(/^## /u, '')
    assert.notEqual((sections.get(name) ?? '').trim(), '', `the ${name} section is non-empty`)
  }
  assert.match(sections.get('最终决策') ?? '', /\d{4}-\d{2}-\d{2}/u, 'decisions carry a date')
  assert.match(sections.get('统计') ?? '', /Tickets: 1 total, 1 done/u)
  assert.match(sections.get('统计') ?? '', /Review cycles: 2/u)

  // Full reads drop it from the scheduling view and carry no archived section;
  // need_you has none of its tickets. Naming it explicitly still reads it.
  const after = await callTool(ctx, agent, STATUS_TOOL, {})
  assert.equal(after.isError, false, after.text)
  assert.deepEqual(after.result.value.features.map(feature => feature.feature), ['ready-feature'])
  assert.equal('archived' in after.result.value, false, 'the status tool Workspace output has no archived section')
  const archivedState = await callTool(ctx, agent, STATUS_TOOL, { feature: 'done-feature' })
  assert.equal(archivedState.isError, false, archivedState.text)
  assert.equal(archivedState.result.value.stage, 'done')
  assert.deepEqual(archivedState.result.value.flags, ['archived'])
  const needYou = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  assert.equal(
    needYou.result.value.tasks.some(task => String(task.id).startsWith('done-feature/')),
    false,
    'need_you lists none of the archived feature tickets',
  )

  // Re-archiving is an idempotent no-op: same marker and exactly one SUMMARY.
  const archivedAt = archived.result.value.archivedAt
  const again = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'archive-feature',
    feature: 'done-feature',
  })
  assert.equal(again.isError, false, again.text)
  assert.equal(again.result.value.archived, true)
  assert.match(again.text, /already archived/u)
  assert.equal(again.result.value.archivedAt, archivedAt)
  assert.deepEqual(await readdir(archiveDirectory), archivedEntries,
    're-archiving generates no second summary and moves nothing')
  assert.deepEqual(
    (await readdir(archiveDirectory)).filter(entry => entry === 'SUMMARY.md'),
    ['SUMMARY.md'],
  )

  // Unarchive restores the live content and drops the cold archive directory.
  const restored = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'unarchive-feature',
    feature: 'done-feature',
  })
  assert.equal(restored.isError, false, restored.text)
  assert.equal(restored.result.value.archived, false)
  await assert.rejects(() => stat(join(root, '.scratch', 'done-feature', '.archive.json')))
  assert.equal((await stat(join(root, '.scratch', 'done-feature', 'spec.md'))).isFile(), true)
  assert.equal((await stat(join(root, '.scratch', 'done-feature', 'issues', '01-task.md'))).isFile(), true)
  await assert.rejects(() => stat(archiveDirectory), 'the archive directory is removed after restore')
  const restoredState = await callTool(ctx, agent, STATUS_TOOL, { feature: 'done-feature' })
  assert.equal(restoredState.isError, false, restoredState.text)
  assert.equal(restoredState.result.value.stage, 'done')
  assert.deepEqual(restoredState.result.value.flags, [])
})

test('an archived feature still satisfies a dependent feature dependency', async () => {
  const base = await freshDir('feature-archive-dependency')
  const root = join(base, 'dependency-ws')
  const agent = await createBoundLead(base, 'feature-archive-dependency-agent', root, 'Archive Dependency Workspace')
  const canonical = await realpath(root)

  await writeFeature(root, 'provider', {
    tickets: [{ number: '01', title: 'Provider done', execution: 'done' }],
  })
  await writeFeature(root, 'dependent', {
    spec: '# dependent\n\n**Depends on:** provider\n',
    tickets: [{ number: '01', title: 'Dependent ready', execution: 'pending' }],
  })
  await writePassReview(canonical, 'provider', 'provider/01', 1)

  const provided = await callTool(ctx, agent, STATUS_TOOL, { feature: 'dependent' })
  assert.equal(provided.isError, false, provided.text)
  assert.equal(provided.result.value.stage, 'ready')

  const archived = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'archive-feature',
    feature: 'provider',
  })
  assert.equal(archived.isError, false, archived.text)

  const after = await callTool(ctx, agent, STATUS_TOOL, { feature: 'dependent' })
  assert.equal(after.isError, false, after.text)
  assert.equal(after.result.value.stage, 'ready', 'the dependent still schedules')
  assert.equal(after.result.value.schedulability.schedulable, true)
  assert.equal(after.result.value.schedulability.reason, 'runnable')
  assert.equal(after.result.value.schedulability.dependency.state, 'satisfied',
    'an archived provider satisfies the same-Workspace dependency')
  assert.equal(after.result.value.schedulability.dependency.providers[0].archived, true)
})

test('archive-feature archives the fixed orchestrator and every historical Worker Session; unarchive restores them', async () => {
  const base = await freshDir('feature-archive-sessions')
  const root = join(base, 'session-ws')
  const agent = await createBoundLead(base, 'feature-archive-sessions-agent', root, 'Archive Sessions Workspace')
  const canonical = await realpath(root)
  const feature = 'session-feature'
  const orchestratorId = 'feature-archive-orchestrator'
  const workerIds = ['feature-archive-worker-one', 'feature-archive-worker-two']
  const unrelatedId = 'feature-archive-unrelated-session'

  await writeFeature(root, feature, {
    tickets: [{ number: '01', title: 'Session archive task', execution: 'done' }],
  })
  await writeSessionTicket(root, feature, '01', 'Session archive task', workerIds)
  await writePassReview(canonical, feature, `${feature}/01`, 1)
  await ensureFixedOrchestrator(canonical, feature, orchestratorId)
  await newAgent(orchestratorId, base)
  for (const id of workerIds) await newAgent(id, base)
  await newAgent(unrelatedId, base)

  const baseline = archivedSessionSet()
  assert.equal(baseline.has(unrelatedId), false, 'the unrelated Session starts unarchived')

  const archived = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'archive-feature',
    feature,
  })
  assert.equal(archived.isError, false, archived.text)
  assert.equal(archived.result.value.archived, true)
  assert.match(archived.result.value.message, /Archived 3 associated Session\(s\)/u)

  const archivedSet = archivedSessionSet()
  for (const id of [orchestratorId, ...workerIds]) {
    assert.equal(archivedSet.has(id), true, `${id} is archived through the Host workspaceRegistry`)
  }
  assert.equal(archivedSet.has(unrelatedId), false, 'an unrelated Session is never archived')
  assert.equal(archivedSet.has(String(agent.id)), false, 'the Domain Lead is not one of the feature Sessions')

  // The marker records the exact Session set so unarchive knows what to restore.
  const marker = JSON.parse(await readFile(join(root, '.scratch', feature, '.archive.json'), 'utf8'))
  assert.deepEqual(marker.sessionIds, [orchestratorId, ...workerIds])

  const restored = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'unarchive-feature',
    feature,
  })
  assert.equal(restored.isError, false, restored.text)
  assert.equal(restored.result.value.archived, false)
  assert.match(restored.result.value.message, /Unarchived 3 associated Session\(s\)/u)
  const afterRestore = archivedSessionSet()
  for (const id of [orchestratorId, ...workerIds]) {
    assert.equal(afterRestore.has(id), false, `${id} is unarchived through the Host workspaceRegistry`)
  }
  assert.equal(afterRestore.has(unrelatedId), false)
  assert.deepEqual([...afterRestore].sort(), [...baseline].sort(),
    'unarchiving restores exactly the Sessions that were archived with the feature')
})

test('a Host session archive failure is reported per Session and does not break the feature archive flow', async () => {
  const base = await freshDir('feature-archive-sessions-failure')
  const root = join(base, 'session-failure-ws')
  const agent = await createBoundLead(base, 'feature-archive-sessions-failure-agent', root, 'Archive Session Failure Workspace')
  const canonical = await realpath(root)
  const feature = 'session-failure-feature'
  const missingOrchestrator = 'feature-archive-missing-orchestrator'
  const validWorker = 'feature-archive-valid-worker'
  const missingWorker = 'feature-archive-missing-worker'

  await writeFeature(root, feature, {
    tickets: [{ number: '01', title: 'Session archive failure task', execution: 'done' }],
  })
  await writeSessionTicket(root, feature, '01', 'Session archive failure task', [validWorker, missingWorker])
  await writePassReview(canonical, feature, `${feature}/01`, 1)
  await ensureFixedOrchestrator(canonical, feature, missingOrchestrator)
  await newAgent(validWorker, base)

  const baseline = archivedSessionSet()
  const archived = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'archive-feature', feature })
  assert.equal(archived.isError, false, archived.text)
  assert.equal(archived.result.value.archived, true, 'the feature archive still succeeds')
  assert.match(archived.result.value.message, /Archived/u)
  assert.match(archived.result.value.message, /could not archive 2 Session\(s\)/u)
  assert.match(archived.result.value.message, new RegExp(missingOrchestrator, 'u'))
  assert.match(archived.result.value.message, new RegExp(missingWorker, 'u'))
  assert.equal((await stat(join(root, '.scratch', feature, '.archive.json'))).isFile(), true)

  const archivedSet = archivedSessionSet()
  assert.equal(archivedSet.has(validWorker), true, 'the valid Worker Session is still archived')
  assert.equal(archivedSet.has(missingOrchestrator), false, 'a failed archive never claims a Session')
  assert.equal(archivedSet.has(missingWorker), false, 'an unknown Session reference is never archived')
  assert.deepEqual([...archivedSet].sort(), [...baseline, validWorker].sort())

  const restored = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'unarchive-feature', feature })
  assert.equal(restored.isError, false, restored.text)
  assert.equal(restored.result.value.archived, false)
  assert.equal(archivedSessionSet().has(validWorker), false, 'unarchive still restores the valid Worker Session')
})

test('a refused feature archive leaves its orchestrator Session unarchived', async () => {
  const base = await freshDir('feature-archive-sessions-refused')
  const root = join(base, 'session-refused-ws')
  const agent = await createBoundLead(base, 'feature-archive-sessions-refused-agent', root, 'Refused Archive Session Workspace')
  const canonical = await realpath(root)
  const feature = 'not-done-session-feature'
  const orchestratorId = 'feature-archive-refused-orchestrator'

  await writeFeature(root, feature, {
    tickets: [{ number: '01', title: 'Still ready task', execution: 'pending' }],
  })
  await ensureFixedOrchestrator(canonical, feature, orchestratorId)
  await newAgent(orchestratorId, base)

  const before = [...archivedSessionSet()].sort()
  const refused = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'archive-feature', feature })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /only a feature in stage "done" can be archived/u)
  assert.deepEqual([...archivedSessionSet()].sort(), before,
    'a rejected feature archive never archives the orchestrator or Worker Sessions')
  await assert.rejects(() => stat(join(root, '.scratch', feature, '.archive.json')))
})


test('legacy markers without Session ids: the migration backfills an archived feature once and is idempotent', async () => {
  const base = await freshDir('feature-archive-legacy-migration')
  const root = join(base, 'legacy-archive-ws')
  const agent = await createBoundLead(base, 'feature-archive-legacy-migration-agent', root, 'Legacy Archive Migration Workspace')
  const canonical = await realpath(root)
  const feature = 'legacy-archived-feature'
  const orchestratorOne = 'legacy-archived-orchestrator-one'
  const orchestratorTwo = 'legacy-archived-orchestrator-two'
  const ticketWorkers = ['legacy-archived-worker-one', 'legacy-archived-worker-two']
  const descendantWorker = 'legacy-archived-worker-descendant'
  const otherFeatureOrchestrator = 'legacy-archived-other-feature-orchestrator'
  const unrelatedId = 'legacy-archived-unrelated-session'

  await writeFeature(root, feature, {
    tickets: [{ number: '01', title: 'Legacy archived task', execution: 'done' }],
  })
  await writeSessionTicket(root, feature, '01', 'Legacy archived task', ticketWorkers)
  await writePassReview(canonical, feature, `${feature}/01`, 1)
  for (const id of ticketWorkers) await newAgent(id, base)

  // Archive through the normal path first, then turn the marker into a
  // legacy one (no recorded sessionIds) and restore the Sessions to their
  // pre-session-archive state: they are the leftovers the migration must
  // sweep without any manual archive-feature call.
  const archived = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'archive-feature', feature })
  assert.equal(archived.isError, false, archived.text)
  for (const id of ticketWorkers) {
    await ctx.workspaceRegistry.unarchiveSession(id)
    assert.equal(archivedSessionSet().has(id), false, `${id} is a leftover again`)
  }
  const markerPath = join(root, '.scratch', feature, '.archive.json')
  const legacyMarker = JSON.parse(await readFile(markerPath, 'utf8'))
  delete legacyMarker.sessionIds
  await writeFile(markerPath, `${JSON.stringify(legacyMarker, null, 2)}\n`, 'utf8')

  // Two historical orchestrators (one-run-one-orchestrator) with grants, a
  // Worker below one of them, and Sessions of another feature / no feature.
  await newAgent(orchestratorOne, base)
  await newAgent(orchestratorTwo, base)
  await newAgent(descendantWorker, base, {
    origin: 'subagent', delegationDepth: 2, parentSession: orchestratorOne,
  })
  await newAgent(otherFeatureOrchestrator, base, {
    origin: 'subagent', delegationDepth: 1, parentSession: String(agent.id),
  })
  await newAgent(unrelatedId, base)

  const grantModule = await import(pathToFileURL(join(host.workspace, 'lib', 'run-grant.js')).href)
  const grantStore = new grantModule.RunGrantStore()
  const legacyGrant = (id, orchestrator, issuedAt, featureName = feature) => ({
    id,
    workspace: canonical,
    feature: featureName,
    authorizedBy: String(agent.id),
    orchestrator,
    issuedAt,
    expiresAt: '2026-12-30T00:00:00.000Z',
    status: 'revoked',
    revokedAt: issuedAt,
    revokedReason: 'run-complete',
  })
  await grantStore.run(async (state) => {
    state.grants['legacy-archived-grant-one'] = legacyGrant(
      'legacy-archived-grant-one', orchestratorOne, '2026-12-17T00:00:00.000Z',
    )
    state.grants['legacy-archived-grant-two'] = legacyGrant(
      'legacy-archived-grant-two', orchestratorTwo, '2026-12-19T00:00:00.000Z',
    )
    state.grants['legacy-archived-grant-other'] = legacyGrant(
      'legacy-archived-grant-other', otherFeatureOrchestrator, '2026-12-20T00:00:00.000Z', 'other-feature',
    )
  })

  const archivedBefore = [...archivedSessionSet()].sort()
  const migrationModule = await import(pathToFileURL(join(host.workspace, 'lib', 'workspace-operations.js')).href)
  const first = await migrationModule.migrateLegacyFeatureSessions(ctx, { workspace: canonical, feature })

  const expected = [...new Set([
    orchestratorOne,
    orchestratorTwo,
    ...ticketWorkers,
    descendantWorker,
  ])].sort()
  assert.equal(first.backfilledFeatures.length, 1)
  assert.deepEqual([...first.backfilledFeatures[0].sessionIds].sort(), expected,
    'the backfill covers every historical orchestrator and Worker of the archived feature')
  assert.deepEqual([...first.archivedSessionIds].sort(), expected,
    'all leftover Sessions were newly archived by this run')
  const afterFirst = archivedSessionSet()
  for (const id of expected) assert.equal(afterFirst.has(id), true, `${id} is archived`)
  assert.equal(afterFirst.has(unrelatedId), false, 'an unrelated Session is never archived')
  assert.equal(afterFirst.has(otherFeatureOrchestrator), false,
    'another feature orchestrator is never archived by this feature migration')
  assert.equal(afterFirst.has(String(agent.id)), false, 'the Domain Lead is not a feature Session')

  // The marker now records the complete Session set so unarchive restores
  // exactly these Sessions instead of leaving legacy leftovers behind.
  const markerAfter = JSON.parse(await readFile(markerPath, 'utf8'))
  assert.deepEqual([...markerAfter.sessionIds].sort(), expected)
  assert.equal(markerAfter.archivedAt, legacyMarker.archivedAt, 'the original archive time is kept')
  assert.equal(markerAfter.archivedBy, legacyMarker.archivedBy, 'the original archiver is kept')

  // Re-running the migration is a no-op: nothing is archived twice, the
  // marker does not change and the unrelated Sessions stay out.
  const archivedSetBeforeRepeat = [...archivedSessionSet()].sort()
  const second = await migrationModule.migrateLegacyFeatureSessions(ctx, { workspace: canonical, feature })
  assert.deepEqual(second.backfilledFeatures, [], 'a second run finds nothing left to backfill')
  assert.deepEqual(second.archivedSessionIds, [], 'already-archived Sessions are skipped')
  assert.deepEqual(second.adoptedOrchestrators, [], 'an archived feature is not a fixed-orchestrator adoption')
  assert.deepEqual([...archivedSessionSet()].sort(), archivedSetBeforeRepeat)
  assert.deepEqual(JSON.parse(await readFile(markerPath, 'utf8')), markerAfter)
  assert.equal(archivedSessionSet().has(unrelatedId), false)
  assert.equal(archivedSessionSet().has(otherFeatureOrchestrator), false)

  // The backfilled marker still drives the real unarchive flow: every
  // leftover Session comes back.
  const restored = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'unarchive-feature', feature })
  assert.equal(restored.isError, false, restored.text)
  assert.equal(restored.result.value.archived, false)
  const afterRestore = archivedSessionSet()
  for (const id of expected) assert.equal(afterRestore.has(id), false, `${id} is restored by unarchive-feature`)
  assert.equal(afterRestore.has(unrelatedId), false)
  assert.equal(afterRestore.has(otherFeatureOrchestrator), false)
  assert.deepEqual([...afterRestore].sort(), [...archivedBefore].sort(),
    'unarchive after the backfill restores exactly the pre-archive set')
})

test('migrate(active) → archive → unarchive → archive keeps the migrated legacy orchestrators in the archive set', async () => {
  const base = await freshDir('feature-archive-active-migration')
  const root = join(base, 'active-migration-ws')
  const agent = await createBoundLead(base, 'feature-archive-active-migration-agent', root, 'Active Migration Archive Workspace')
  const canonical = await realpath(root)
  const feature = 'active-migration-feature'
  const oldOrchestrator = 'feature-archive-migrated-old-orchestrator'
  const fixedOrchestrator = 'feature-archive-migrated-fixed-orchestrator'
  const oldWorker = 'feature-archive-migrated-old-worker'
  const ticketWorkers = ['feature-archive-migrated-worker-one', 'feature-archive-migrated-worker-two']
  const otherFeatureOrchestrator = 'feature-archive-migrated-other-feature-orchestrator'
  const unrelatedId = 'feature-archive-migrated-unrelated-session'

  await writeFeature(root, feature, {
    tickets: [{ number: '01', title: 'Migrated active session task', execution: 'done' }],
  })
  await writeSessionTicket(root, feature, '01', 'Migrated active session task', ticketWorkers)
  await writePassReview(canonical, feature, `${feature}/01`, 1)

  await newAgent(oldOrchestrator, base)
  await newAgent(fixedOrchestrator, base)
  for (const id of ticketWorkers) await newAgent(id, base)
  await newAgent(unrelatedId, base)
  await newAgent(otherFeatureOrchestrator, base)
  await newAgent(oldWorker, base, {
    origin: 'subagent', delegationDepth: 2, parentSession: oldOrchestrator,
  })

  // Two historical grants name the old one-run-one-orchestrator Sessions and
  // the newest one becomes the fixed orchestrator; a second feature's grant
  // must never leak into this feature's archive set.
  const grantModule = await import(pathToFileURL(join(host.workspace, 'lib', 'run-grant.js')).href)
  const grantStore = new grantModule.RunGrantStore()
  const legacyGrant = (id, orchestrator, issuedAt, featureName = feature) => ({
    id,
    workspace: canonical,
    feature: featureName,
    authorizedBy: String(agent.id),
    orchestrator,
    issuedAt,
    expiresAt: '2026-12-30T00:00:00.000Z',
    status: 'revoked',
    revokedAt: issuedAt,
    revokedReason: 'run-complete',
  })
  await grantStore.run(async (state) => {
    state.grants['active-migration-grant-old'] = legacyGrant(
      'active-migration-grant-old', oldOrchestrator, '2026-12-17T00:00:00.000Z',
    )
    state.grants['active-migration-grant-fixed'] = legacyGrant(
      'active-migration-grant-fixed', fixedOrchestrator, '2026-12-19T00:00:00.000Z',
    )
    state.grants['active-migration-grant-other'] = legacyGrant(
      'active-migration-grant-other', otherFeatureOrchestrator, '2026-12-20T00:00:00.000Z', 'other-feature',
    )
  })

  const archivedBeforeMigration = [...archivedSessionSet()].sort()
  const migrationModule = await import(pathToFileURL(join(host.workspace, 'lib', 'workspace-operations.js')).href)
  const migration = await migrationModule.migrateLegacyFeatureSessions(ctx, { workspace: canonical, feature })
  assert.deepEqual(migration.adoptedOrchestrators.map(entry => entry.sessionId), [fixedOrchestrator],
    'the most recent legacy orchestrator is adopted as the fixed one')
  assert.deepEqual([...migration.archivedSessionIds].sort(), [oldOrchestrator, oldWorker].sort(),
    'the migration archives the older orchestrator and the Worker below it')

  const afterMigration = archivedSessionSet()
  assert.equal(afterMigration.has(oldOrchestrator), true, 'the migrated old orchestrator is archived')
  assert.equal(afterMigration.has(oldWorker), true, 'the old orchestrator Worker is archived')
  assert.equal(afterMigration.has(fixedOrchestrator), false, 'the fixed orchestrator stays active after migration')
  for (const id of ticketWorkers) {
    assert.equal(afterMigration.has(id), false, `${id} stays active after migration`)
  }

  // archive after migrate: the marker / Session set must now also name the
  // legacy orchestrator the migration archived, not only its Worker.
  const expected = [fixedOrchestrator, oldOrchestrator, oldWorker, ...ticketWorkers]
  const archived = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'archive-feature', feature })
  assert.equal(archived.isError, false, archived.text)
  assert.equal(archived.result.value.archived, true)
  const archivedSet = archivedSessionSet()
  for (const id of expected) {
    assert.equal(archivedSet.has(id), true, `${id} is archived with the feature`)
  }
  assert.equal(archivedSet.has(unrelatedId), false, 'an unrelated Session is never archived')
  assert.equal(archivedSet.has(otherFeatureOrchestrator), false,
    'another feature orchestrator is never archived by this feature')
  assert.equal(archivedSet.has(String(agent.id)), false, 'the Domain Lead is not a feature Session')

  const markerPath = join(root, '.scratch', feature, '.archive.json')
  const marker = JSON.parse(await readFile(markerPath, 'utf8'))
  assert.deepEqual([...marker.sessionIds].sort(), [...expected].sort(),
    'the archive marker records every migrated legacy orchestrator with the fixed orchestrator and Workers')

  // unarchive restores the legacy orchestrator too, not only the Workers.
  const restored = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'unarchive-feature', feature })
  assert.equal(restored.isError, false, restored.text)
  assert.equal(restored.result.value.archived, false)
  const afterRestore = archivedSessionSet()
  for (const id of expected) {
    assert.equal(afterRestore.has(id), false, `${id} is unarchived with the feature`)
  }
  assert.equal(afterRestore.has(unrelatedId), false)
  assert.equal(afterRestore.has(otherFeatureOrchestrator), false)
  assert.deepEqual([...afterRestore].sort(), archivedBeforeMigration,
    'unarchive restores exactly the pre-migration archived Session set')

  // Archive once more after the restore: the same complete set is closed again.
  const archivedAgain = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'archive-feature', feature })
  assert.equal(archivedAgain.isError, false, archivedAgain.text)
  assert.equal(archivedAgain.result.value.archived, true)
  const afterAgain = archivedSessionSet()
  for (const id of expected) {
    assert.equal(afterAgain.has(id), true, `${id} is archived again by the re-archive`)
  }
  assert.equal(afterAgain.has(unrelatedId), false)
  assert.equal(afterAgain.has(otherFeatureOrchestrator), false)
  const markerAgain = JSON.parse(await readFile(markerPath, 'utf8'))
  assert.deepEqual([...markerAgain.sessionIds].sort(), [...expected].sort(),
    'a re-archive after unarchive records the same complete Session set')
  assert.deepEqual([...afterAgain].sort(), [...new Set([...archivedBeforeMigration, ...expected])].sort(),
    'the re-archive archives the same set as the first archive')
})

test('archive-feature closes the archived feature\'s notification subscriptions and pending entries on the tool and panel paths', async () => {
  const base = await freshDir('feature-archive-notifications')
  const root = join(base, 'notify-archive-ws')
  const agent = await createBoundLead(base, 'feature-archive-notifications-agent', root, 'Archive Notifications Workspace')
  const canonical = await realpath(root)
  const toolFeature = 'notify-tool-feature'
  const panelFeature = 'notify-panel-feature'
  const readyFeature = 'notify-ready-feature'
  const otherFeature = 'notify-other-feature'
  const failureFeature = 'notify-failure-feature'
  const otherWorkspace = join(base, 'other-notify-workspace')
  const done = feature => writeFeature(root, feature, {
    tickets: [{ number: '01', title: `Done ${feature}`, execution: 'done' }],
  }).then(() => writePassReview(canonical, feature, `${feature}/01`, 1))

  await done(toolFeature)
  await done(panelFeature)
  await done(failureFeature)
  await writeFeature(root, otherFeature, {
    tickets: [{ number: '01', title: 'Other feature stays active', execution: 'pending' }],
  })
  await writeFeature(root, readyFeature, {
    tickets: [{ number: '01', title: 'Still pending', execution: 'pending' }],
  })

  await writeNotificationState({
    version: 1,
    subscriptions: [
      notificationSubscription(canonical, toolFeature, 'oc_notify_one', 'om_notify_thread'),
      notificationSubscription(canonical, toolFeature, 'oc_notify_one', 'om_notify_other'),
      notificationSubscription(canonical, toolFeature, 'oc_notify_two'),
      notificationSubscription(canonical, panelFeature, 'oc_notify_one'),
      notificationSubscription(canonical, readyFeature, 'oc_notify_one'),
      notificationSubscription(canonical, otherFeature, 'oc_notify_one'),
      notificationSubscription(canonical, failureFeature, 'oc_notify_one'),
      notificationSubscription(otherWorkspace, toolFeature, 'oc_notify_one'),
    ],
    lastSent: {},
    bucket: {},
    pending: [
      pendingNotification(canonical, toolFeature, 'oc_notify_one'),
      pendingNotification(canonical, panelFeature, 'oc_notify_one'),
      pendingNotification(canonical, readyFeature, 'oc_notify_one'),
      pendingNotification(canonical, otherFeature, 'oc_notify_one'),
      pendingNotification(canonical, failureFeature, 'oc_notify_one'),
      pendingNotification(otherWorkspace, toolFeature, 'oc_notify_one'),
    ],
  })

  const archivedByTool = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'archive-feature',
    feature: toolFeature,
  })
  assert.equal(archivedByTool.isError, false, archivedByTool.text)
  assert.equal(archivedByTool.result.value.archived, true)
  assert.match(archivedByTool.result.value.message, /Closed 3 Feishu notification subscription\(s\)/u)
  assert.match(archivedByTool.result.value.message, /Cleared 1 pending notification\(s\)/u)

  let state = await readNotificationState()
  assert.equal(state.subscriptions.some(entry => entry.workspace === canonical && entry.feature === toolFeature), false,
    'every chat and thread subscription of the archived feature is gone')
  assert.equal(state.pending.some(entry => entry.workspace === canonical && entry.feature === toolFeature), false,
    'the archived feature\'s pending entry is gone')
  assert.deepEqual(
    state.subscriptions.filter(entry => entry.feature !== toolFeature || entry.workspace !== canonical)
      .map(entry => `${entry.workspace}/${entry.feature}/${entry.chatId}/${entry.threadId ?? ''}`).sort(),
    [
      `${canonical}/${panelFeature}/oc_notify_one/`,
      `${canonical}/${readyFeature}/oc_notify_one/`,
      `${canonical}/${otherFeature}/oc_notify_one/`,
      `${canonical}/${failureFeature}/oc_notify_one/`,
      `${otherWorkspace}/${toolFeature}/oc_notify_one/`,
    ].sort(),
    'another feature and another workspace keep their subscriptions',
  )
  assert.deepEqual(
    state.pending.filter(entry => entry.feature !== toolFeature || entry.workspace !== canonical)
      .map(entry => `${entry.workspace}/${entry.feature}`).sort(),
    [
      `${canonical}/${panelFeature}`,
      `${canonical}/${readyFeature}`,
      `${canonical}/${otherFeature}`,
      `${canonical}/${failureFeature}`,
      `${otherWorkspace}/${toolFeature}`,
    ].sort(),
    'another feature and another workspace keep their pending entries',
  )

  const archivedByPanel = await callPanel(ctx, agent, { action: 'archive-feature', feature: panelFeature })
  assert.equal(archivedByPanel.ok, true, archivedByPanel.text)
  assert.equal(archivedByPanel.value.archived, true)
  assert.deepEqual(archivedByPanel.value.notificationCleanup, { removedSubscriptions: 1, removedPending: 1 },
    'the panel command goes through the same archiveFeature cleanup')
  state = await readNotificationState()
  assert.equal(state.subscriptions.some(entry => entry.feature === panelFeature && entry.workspace === canonical), false)
  assert.equal(state.pending.some(entry => entry.feature === panelFeature && entry.workspace === canonical), false)

  const beforeRefusals = await readNotificationState()
  const refused = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'archive-feature', feature: readyFeature })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /only a feature in stage "done" can be archived/u)
  assert.deepEqual(await readNotificationState(), beforeRefusals,
    'a stage gate refusal leaves subscriptions and pending untouched')

  const restored = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'unarchive-feature', feature: toolFeature })
  assert.equal(restored.isError, false, restored.text)
  assert.equal(restored.result.value.archived, false)
  const afterRestore = await readNotificationState()
  assert.equal(afterRestore.subscriptions.some(entry => entry.workspace === canonical && entry.feature === toolFeature), false)
  assert.equal(afterRestore.pending.some(entry => entry.workspace === canonical && entry.feature === toolFeature), false)
  assert.deepEqual(afterRestore, beforeRefusals, 'unarchive never restores notification subscriptions or pending entries')

  // A genuine archive failure after the stage gate: make the archive target
  // unusable so the cold-storage move throws before any marker is written.
  await rm(join(root, '.scratch', 'archive'), { recursive: true, force: true })
  await writeFile(join(root, '.scratch', 'archive'), 'not a directory\n', 'utf8')
  const failed = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'archive-feature', feature: failureFeature })
  assert.equal(failed.isError, true)
  assert.deepEqual(await readNotificationState(), beforeRefusals,
    'a failed archive never clears subscriptions or pending entries')

})


/** Write the one durable portfolio run authority record the archive path reads. */
async function writeArchiveRunAuthority(scope, overrides = {}) {
  const path = join(host.home, 'data', STATE_DIR, 'portfolio-run-authority.json')
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify({
    version: 1,
    authority: {
      id: 'authority-archive-test',
      scope,
      grantedBy: 'human:test',
      grantedAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
      status: 'active',
      ...overrides,
    },
  }, null, 2)}\n`, 'utf8')
}

async function readArchiveRunAuthority() {
  const path = join(host.home, 'data', STATE_DIR, 'portfolio-run-authority.json')
  return JSON.parse(await readFile(path, 'utf8')).authority
}

test('archive-feature drops its (workspace, feature) from a selected run-authority scope, idempotently', async () => {
  const base = await freshDir('feature-archive-authority')
  const root = join(base, 'archive-authority-ws')
  const agent = await createBoundLead(
    base,
    'feature-archive-authority-agent',
    root,
    'Archive Authority Workspace',
  )
  const canonical = await realpath(root)

  await writeFeature(root, 'authority-target', {
    tickets: [{ number: '01', title: 'Done target', execution: 'done' }],
  })
  await writeFeature(root, 'authority-kept', {
    tickets: [{ number: '01', title: 'Done kept', execution: 'done' }],
  })
  await writePassReview(canonical, 'authority-target', 'authority-target/01', 1)
  await writePassReview(canonical, 'authority-kept', 'authority-kept/01', 1)

  const selected = {
    kind: 'selected',
    items: [
      { workspace: canonical, feature: 'authority-target' },
      { workspace: canonical, feature: 'authority-kept' },
    ],
  }
  await writeArchiveRunAuthority(selected)

  const archived = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'archive-feature',
    feature: 'authority-target',
  })
  assert.equal(archived.isError, false, archived.text)
  assert.equal(archived.result.value.archived, true)
  assert.match(
    archived.result.value.message,
    /Removed the archived feature from the Portfolio Controller run authority's selected scope/u,
  )

  let authority = await readArchiveRunAuthority()
  assert.deepEqual(authority.scope, {
    kind: 'selected',
    items: [{ workspace: canonical, feature: 'authority-kept' }],
  }, 'only the archived (workspace, feature) pair is removed from the selected scope')
  assert.equal(authority.id, 'authority-archive-test', 'the grant id is untouched')
  assert.equal(authority.grantedBy, 'human:test', 'grantedBy is untouched')
  assert.equal(authority.grantedAt, '2026-12-20T00:00:00.000Z', 'grantedAt is untouched')
  assert.equal(authority.status, 'active', 'status is untouched')

  // Old data / a half-done earlier operation can still name the archived pair.
  // Re-archiving is an idempotent file no-op that clears that stale scope pair.
  await writeArchiveRunAuthority({
    kind: 'selected',
    items: [
      { workspace: canonical, feature: 'authority-target' },
      { workspace: canonical, feature: 'authority-kept' },
    ],
  })
  const again = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'archive-feature',
    feature: 'authority-target',
  })
  assert.equal(again.isError, false, again.text)
  assert.match(again.result.value.message, /already archived/u)
  authority = await readArchiveRunAuthority()
  assert.deepEqual(authority.scope, {
    kind: 'selected',
    items: [{ workspace: canonical, feature: 'authority-kept' }],
  }, 're-archiving clears a stale selected pair as well')

  // Unarchive restores the files but never restores the authorization.
  const restored = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'unarchive-feature',
    feature: 'authority-target',
  })
  assert.equal(restored.isError, false, restored.text)
  assert.equal(restored.result.value.archived, false)
  authority = await readArchiveRunAuthority()
  assert.deepEqual(authority.scope, {
    kind: 'selected',
    items: [{ workspace: canonical, feature: 'authority-kept' }],
  }, 'unarchiving does not put the pair back; the human has to grant it again')

  // Removing the last selected pair leaves an active record with an empty list.
  const last = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'archive-feature',
    feature: 'authority-kept',
  })
  assert.equal(last.isError, false, last.text)
  authority = await readArchiveRunAuthority()
  assert.deepEqual(authority.scope, { kind: 'selected', items: [] },
    'the last selected pair may be removed, leaving an empty selected scope')
  assert.equal(authority.status, 'active', 'emptying the selected scope does not revoke the record')
  assert.equal(authority.grantedBy, 'human:test')
  assert.equal(authority.grantedAt, '2026-12-20T00:00:00.000Z')
})

test('archive-feature leaves an all-features run-authority scope untouched', async () => {
  const base = await freshDir('feature-archive-authority-all')
  const root = join(base, 'archive-authority-all-ws')
  const agent = await createBoundLead(
    base,
    'feature-archive-authority-all-agent',
    root,
    'Archive Authority All Workspace',
  )
  const canonical = await realpath(root)

  await writeFeature(root, 'all-scope-target', {
    tickets: [{ number: '01', title: 'Done all-scope target', execution: 'done' }],
  })
  await writePassReview(canonical, 'all-scope-target', 'all-scope-target/01', 1)
  await writeArchiveRunAuthority({ kind: 'all' })
  const before = await readArchiveRunAuthority()

  const archived = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'archive-feature',
    feature: 'all-scope-target',
  })
  assert.equal(archived.isError, false, archived.text)
  assert.equal(archived.result.value.archived, true)
  assert.equal(
    archived.result.value.message.includes('Removed the archived feature from the Portfolio Controller run authority'),
    false,
    'an all scope has no selected pair to remove',
  )
  assert.deepEqual(await readArchiveRunAuthority(), before,
    'an all scope, its grant facts, updatedAt and status are completely untouched')
})
