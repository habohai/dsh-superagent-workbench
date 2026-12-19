import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  callPanel,
  callPanelGateway,
  callTool,
  createWorkbenchWorkspace,
  snapshotDirectory,
  workspaceIndex,
} from './helpers/workspace-fixture.mjs'

const TOOL = 'superagent_workspace'

let host
let ctx
let pluginModule
const handles = []

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
})

after(async () => {
  for (const handle of handles.reverse()) await handle.dispose()
  await host?.close()
})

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

async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

test('the official bundle replaces the probe with the real workspace tool and panel entry point', async () => {
  const names = ctx.tools.getAll().map(entry => entry.name)
  assert.ok(names.includes(TOOL), 'workspace tool registered through ctx.tools')
  assert.equal(names.includes('superagent_probe'), false, 'the T01 probe tool is gone')
  const skills = await ctx.skills.list()
  assert.equal(skills.some(skill => skill.name === 'superagent-probe'), false, 'the T01 probe skill is gone')

  const cwd = await freshDir('entry-root')
  const agent = await newAgent('entry-list-agent', cwd)
  const listed = await callTool(ctx, agent, TOOL, { action: 'list' })
  assert.equal(listed.isError, false, listed.text)
  assert.match(listed.text, /workspace/i)

  const command = ctx.commands.find(agent, 'superagent-workspace')
  assert.ok(command, 'the panel command is registered globally')
  assert.ok(
    ctx.commands.list(agent).some(descriptor => descriptor.name === 'superagent-workspace'),
    'the panel command is discoverable for a real Agent',
  )

  const panel = await callPanel(ctx, agent, { action: 'list' })
  assert.equal(panel.ok, true, panel.text)
  assert.deepEqual(panel.value.workspaces, [])
  const events = await agent.session.readEvents()
  assert.ok(events.some(event => event.type === 'command/run'), 'the panel command is logged in the Session')
  assert.ok(events.some(event => event.type === 'command/done'), 'the settled command is logged in the Session')

  const wire = await callPanelGateway(ctx, agent, { action: 'list' })
  assert.equal(wire?.result?.kind, 'success')
  assert.deepEqual(JSON.parse(wire.result.text).workspaces, [])
})

test('recognizes a real Workbench layout, reports missing items, and imports without modifying it', async () => {
  const base = await freshDir('entry-import')
  const workspace = join(base, 'feat-import')
  await createWorkbenchWorkspace(workspace, {
    title: 'Import Me',
    repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: 'feature/import' }],
  })
  const before = await snapshotDirectory(workspace)
  const agent = await newAgent('entry-import-agent', base)

  const inspected = await callTool(ctx, agent, TOOL, { action: 'inspect', path: workspace })
  assert.equal(inspected.isError, false, inspected.text)
  assert.match(inspected.text, /valid/i)
  assert.match(inspected.text, /repo-a/)

  const canonical = await realpath(workspace)
  const beforeImport = await callPanel(ctx, agent, { action: 'list' })
  assert.equal(beforeImport.ok, true, beforeImport.text)
  assert.equal(beforeImport.value.workspaces.some(row => row.root === canonical), false)

  const imported = await callTool(ctx, agent, TOOL, { action: 'import', path: workspace })
  assert.equal(imported.isError, false, imported.text)
  assert.match(imported.text, /Import Me/)
  assert.deepEqual(await snapshotDirectory(workspace), before, 'import is read-only for the Workspace')
  assert.ok(
    ctx.workspaceRegistry.list().some(project => project.path === canonical),
    'the imported Workspace is registered as a DSH project',
  )

  const listed = await callPanel(ctx, agent, { action: 'list' })
  const record = listed.value.workspaces.find(row => row.root === canonical)
  assert.equal(record.title, 'Import Me')
  assert.equal(record.initEligible, false)
  assert.equal(record.origin, 'imported')
  assert.equal(record.planningSessionId, undefined)
  assert.equal(record.registered, true)
  assert.ok(record.projectId)
})

test('incomplete or inconsistent layout is reported and rejected without side effects', async () => {
  const base = await freshDir('entry-incomplete')
  const workspace = join(base, 'feat-incomplete')
  await createWorkbenchWorkspace(workspace, {
    title: 'Incomplete',
    omit: ['AGENTS.md', 'GLOSSARY.md'],
  })
  await writeFile(join(workspace, 'WORKSPACE.md'), workspaceIndex('Incomplete', [
    { slot: 'ghost', repository: 'ghost', branch: 'feature/ghost' },
  ]), 'utf8')
  const before = await snapshotDirectory(workspace)
  const agent = await newAgent('entry-incomplete-agent', base)

  const inspected = await callTool(ctx, agent, TOOL, { action: 'inspect', path: workspace })
  assert.equal(inspected.isError, false, inspected.text)
  assert.match(inspected.text, /AGENTS\.md/)
  assert.match(inspected.text, /GLOSSARY\.md/)
  assert.match(inspected.text, /ghost/)

  const rejected = await callTool(ctx, agent, TOOL, { action: 'import', path: workspace })
  assert.equal(rejected.isError, true)
  assert.match(rejected.text, /AGENTS\.md/)
  assert.match(rejected.text, /ghost/)
  assert.deepEqual(await snapshotDirectory(workspace), before)
  const canonical = await realpath(workspace)
  assert.equal(
    ctx.workspaceRegistry.list().some(project => project.path === canonical),
    false,
  )
})

test('creates a minimal workspace, registers the DSH project, binds the Session, and marks it initialization-eligible', async () => {
  const base = await freshDir('entry-create')
  const workspace = join(base, 'feat-created')
  const agent = await newAgent('entry-create-agent', base)

  const created = await callTool(ctx, agent, TOOL, { action: 'create', path: workspace, title: 'Created Workbench' })
  assert.equal(created.isError, false, created.text)
  assert.match(created.text, /Created Workbench/)

  const canonical = await realpath(workspace)
  const agents = await readFile(join(canonical, 'AGENTS.md'), 'utf8')
  assert.match(agents, /<!-- wb:proto\.link -->/)
  assert.match(agents, /<!-- wb:test\.env\.front -->/)
  const index = await readFile(join(canonical, 'WORKSPACE.md'), 'utf8')
  assert.match(index, /## 仓库工作树/)
  assert.match(index, /<!-- workbench-repo-table: v2 -->/)
  assert.match(index, /\| Worktree \| 类型 \| 真实仓库 \| 分支 \| 契约 tag \| 目录 \|/)
  assert.match(await readFile(join(canonical, 'GLOSSARY.md'), 'utf8'), /词汇表/)
  assert.equal(await pathExists(join(canonical, 'docs/prd.md')), false)
  assert.equal(await pathExists(join(canonical, 'docs/design.md')), false)
  assert.equal(await pathExists(join(canonical, 'docs/notes/context.md')), false)

  const project = ctx.workspaceRegistry.list().find(row => row.path === canonical)
  assert.ok(project, 'created Workspace is a DSH project')
  assert.equal(project.title, 'Created Workbench')
  assert.equal(ctx.workingDirectory.get(agent.session), canonical)

  const listed = await callPanel(ctx, agent, { action: 'list' })
  const record = listed.value.workspaces.find(row => row.root === canonical)
  assert.equal(record.title, 'Created Workbench')
  assert.equal(record.initEligible, true)
  assert.equal(record.origin, 'created')
  assert.equal(record.planningSessionId, 'entry-create-agent')
  assert.equal(record.registered, true)
  assert.equal(record.projectId, String(project.id))

  const overview = await callPanel(ctx, agent, { action: 'overview' })
  assert.equal(overview.ok, true, overview.text)
  assert.equal(overview.value.workspaces.some(row => row.root === canonical), true)
  assert.equal(overview.value.init.found, true)
  assert.equal(overview.value.init.workspace.root, canonical)
  assert.equal(overview.value.init.init?.promptShown, true)
  assert.equal(overview.value.init.init?.autoPrompt, false)
})

test('create refuses an existing non-empty directory without touching it', async () => {
  const base = await freshDir('entry-create-existing')
  const workspace = join(base, 'feat-existing')
  await mkdir(workspace, { recursive: true })
  await writeFile(join(workspace, 'keep.txt'), 'keep me\n', 'utf8')
  const before = await snapshotDirectory(workspace)
  const agent = await newAgent('entry-create-existing-agent', base)

  const rejected = await callTool(ctx, agent, TOOL, { action: 'create', path: workspace })
  assert.equal(rejected.isError, true)
  assert.match(rejected.text, /exist/i)
  assert.deepEqual(await snapshotDirectory(workspace), before)
  const canonical = await realpath(workspace)
  assert.equal(
    ctx.workspaceRegistry.list().some(project => project.path === canonical),
    false,
  )
})

test('a Worker Session can never create a workspace as its planning Session', async () => {
  const base = await freshDir('entry-create-worker')
  const workspace = join(base, 'feat-worker-created')
  const worker = await newAgent('entry-worker-create', base, { origin: 'subagent' })

  const rejected = await callTool(ctx, worker, TOOL, { action: 'create', path: workspace })
  assert.equal(rejected.isError, true)
  assert.match(rejected.text, /Worker|subagent/i)
  assert.equal(await pathExists(workspace), false)
  assert.equal(
    ctx.workspaceRegistry.list().some(project => project.path.endsWith('feat-worker-created')),
    false,
  )
})

test('enter binds an unowned existing Workspace, requires human takeover, keeps one planning Session, and allows one Session to own several Workspaces', async () => {
  const base = await freshDir('entry-enter')
  const one = join(base, 'feat-enter-one')
  await createWorkbenchWorkspace(one, { title: 'Enter One' })
  const canonicalOne = await realpath(one)
  const sessionA = await newAgent('entry-enter-a', base)
  const sessionB = await newAgent('entry-enter-b', base)

  const discovered = await callTool(ctx, sessionA, TOOL, { action: 'enter', path: one })
  assert.equal(discovered.isError, false, discovered.text)
  assert.equal(ctx.workingDirectory.get(sessionA.session), canonicalOne)
  let listed = await callPanel(ctx, sessionA, { action: 'list' })
  let record = listed.value.workspaces.find(row => row.root === canonicalOne)
  assert.equal(record.title, 'Enter One')
  assert.equal(record.initEligible, false)
  assert.equal(record.origin, 'discovered')
  assert.equal(record.planningSessionId, 'entry-enter-a')
  assert.equal(record.registered, true)

  const blocked = await callTool(ctx, sessionB, TOOL, { action: 'enter', path: one })
  assert.equal(blocked.isError, true)
  assert.match(blocked.text, /user-action-required/i)
  assert.match(blocked.text, /panel/i)
  assert.match(blocked.text, /entry-enter-a/)
  listed = await callPanel(ctx, sessionA, { action: 'list' })
  record = listed.value.workspaces.find(row => row.root === canonicalOne)
  assert.equal(record.planningSessionId, 'entry-enter-a', 'silent replacement is refused')

  const toolTakeover = await callTool(ctx, sessionB, TOOL, { action: 'enter', path: one, takeover: true })
  assert.equal(toolTakeover.isError, true, 'the Agent tool cannot supply takeover')
  assert.match(toolTakeover.text, /user-action-required/i)
  assert.match(toolTakeover.text, /panel/i)
  const toolDefinition = ctx.tools.getAll().find(entry => entry.name === TOOL)
  assert.equal(toolDefinition?.parameters?.properties?.takeover, undefined)
  listed = await callPanel(ctx, sessionA, { action: 'list' })
  record = listed.value.workspaces.find(row => row.root === canonicalOne)
  assert.equal(record.planningSessionId, 'entry-enter-a', 'the Agent tool leaves the binding unchanged')

  const taken = await callPanel(ctx, sessionB, { action: 'enter', path: one, takeover: true })
  assert.equal(taken.ok, true, taken.text)
  assert.equal(ctx.workingDirectory.get(sessionB.session), canonicalOne)
  listed = await callPanel(ctx, sessionA, { action: 'list' })
  record = listed.value.workspaces.find(row => row.root === canonicalOne)
  assert.equal(record.planningSessionId, 'entry-enter-b')

  const two = join(base, 'feat-enter-two')
  await createWorkbenchWorkspace(two, { title: 'Enter Two' })
  const canonicalTwo = await realpath(two)
  const secondEnter = await callTool(ctx, sessionA, TOOL, { action: 'enter', path: two })
  assert.equal(secondEnter.isError, false, secondEnter.text)
  const three = join(base, 'feat-enter-three')
  const thirdCreate = await callTool(ctx, sessionA, TOOL, { action: 'create', path: three })
  assert.equal(thirdCreate.isError, false, thirdCreate.text)
  const canonicalThree = await realpath(three)

  listed = await callPanel(ctx, sessionA, { action: 'list' })
  assert.equal(listed.value.workspaces.find(row => row.root === canonicalTwo).planningSessionId, 'entry-enter-a')
  assert.equal(listed.value.workspaces.find(row => row.root === canonicalThree).planningSessionId, 'entry-enter-a')
  assert.equal(listed.value.workspaces.find(row => row.root === canonicalOne).planningSessionId, 'entry-enter-b')

  await newAgent('entry-enter-c', canonicalOne)
  listed = await callPanel(ctx, sessionA, { action: 'list' })
  assert.equal(
    listed.value.workspaces.find(row => row.root === canonicalOne).planningSessionId,
    'entry-enter-b',
    'opening an ordinary Session in the root does not steal the main binding',
  )

  const worker = await newAgent('entry-worker-enter', base, { origin: 'subagent' })
  const workerEnter = await callTool(ctx, worker, TOOL, { action: 'enter', path: one })
  assert.equal(workerEnter.isError, true)
  assert.match(workerEnter.text, /Worker|subagent/i)
  listed = await callPanel(ctx, sessionA, { action: 'list' })
  assert.equal(listed.value.workspaces.find(row => row.root === canonicalOne).planningSessionId, 'entry-enter-b')

  const wrongRelease = await callTool(ctx, sessionA, TOOL, { action: 'release', path: one })
  assert.equal(wrongRelease.isError, true)
  const released = await callTool(ctx, sessionB, TOOL, { action: 'release', path: one })
  assert.equal(released.isError, false, released.text)
  listed = await callPanel(ctx, sessionA, { action: 'list' })
  assert.equal(listed.value.workspaces.find(row => row.root === canonicalOne).planningSessionId, undefined)

  const reentered = await callTool(ctx, sessionA, TOOL, { action: 'enter', path: one })
  assert.equal(reentered.isError, false, reentered.text)
  listed = await callPanel(ctx, sessionA, { action: 'list' })
  assert.equal(listed.value.workspaces.find(row => row.root === canonicalOne).planningSessionId, 'entry-enter-a')
  assert.equal(listed.value.workspaces.find(row => row.root === canonicalTwo).planningSessionId, 'entry-enter-a')
})

test('the panel session command and Agent tool share the same Host operations and reject untrusted input', async () => {
  const base = await freshDir('entry-command')
  const sessionA = await newAgent('entry-command-a', base)
  const sessionB = await newAgent('entry-command-b', base)

  const createdPath = join(base, 'feat-command-created')
  const created = await callPanel(ctx, sessionA, {
    action: 'create',
    path: createdPath,
    title: 'Command Created',
  })
  assert.equal(created.ok, true, created.text)
  const canonicalCreated = await realpath(createdPath)
  assert.ok(ctx.workspaceRegistry.list().some(project => project.path === canonicalCreated))
  const toolList = await callTool(ctx, sessionB, TOOL, { action: 'list' })
  assert.equal(toolList.isError, false, toolList.text)
  assert.match(toolList.text, /Command Created/)

  const importedPath = join(base, 'feat-command-import')
  await createWorkbenchWorkspace(importedPath, { title: 'Command Import' })
  const canonicalImported = await realpath(importedPath)
  const imported = await callPanel(ctx, sessionB, { action: 'import', path: importedPath })
  assert.equal(imported.ok, true, imported.text)
  let listed = await callPanel(ctx, sessionB, { action: 'list' })
  let record = listed.value.workspaces.find(row => row.root === canonicalImported)
  assert.equal(record.origin, 'imported')
  assert.equal(record.initEligible, false)
  assert.equal(record.planningSessionId, undefined)

  const entered = await callPanel(ctx, sessionB, { action: 'enter', path: importedPath })
  assert.equal(entered.ok, true, entered.text)
  assert.equal(ctx.workingDirectory.get(sessionB.session), canonicalImported)
  listed = await callPanel(ctx, sessionB, { action: 'list' })
  record = listed.value.workspaces.find(row => row.root === canonicalImported)
  assert.equal(record.planningSessionId, 'entry-command-b')

  const blocked = await callPanel(ctx, sessionA, { action: 'enter', path: importedPath })
  assert.equal(blocked.ok, false)
  assert.match(blocked.text, /user-action-required/i)
  assert.match(blocked.text, /panel/i)
  assert.match(blocked.text, /entry-command-b/)
  listed = await callPanel(ctx, sessionB, { action: 'list' })
  record = listed.value.workspaces.find(row => row.root === canonicalImported)
  assert.equal(record.planningSessionId, 'entry-command-b')

  const taken = await callPanel(ctx, sessionA, { action: 'enter', path: importedPath, takeover: true })
  assert.equal(taken.ok, true, taken.text)
  listed = await callPanel(ctx, sessionB, { action: 'list' })
  record = listed.value.workspaces.find(row => row.root === canonicalImported)
  assert.equal(record.planningSessionId, 'entry-command-a')

  const badJson = await ctx.commands.execute(
    sessionA,
    '/superagent-workspace {not json',
    [],
    new AbortController().signal,
  )
  assert.equal(badJson?.result.kind, 'error')
  assert.match(badJson.result.text, /JSON/i)
  const badJsonEnvelope = JSON.parse(badJson.result.text)
  assert.equal(badJsonEnvelope.error.code, 'invalid-request')
  assert.match(badJsonEnvelope.error.message, /JSON/i)
  const spoofed = await callPanel(ctx, sessionA, {
    action: 'enter',
    path: importedPath,
    sessionId: 'entry-command-b',
  })
  assert.equal(spoofed.ok, false)
  assert.match(spoofed.text, /Unsupported Workspace command field/)
  const unknown = await callPanel(ctx, sessionA, { action: 'explode', path: importedPath })
  assert.equal(unknown.ok, false)

  const worker = await newAgent('entry-command-worker', base, { origin: 'subagent' })
  const workerEnter = await callPanel(ctx, worker, { action: 'enter', path: importedPath, takeover: true })
  assert.equal(workerEnter.ok, false)
  assert.match(workerEnter.text, /Worker|subagent/i)
  listed = await callPanel(ctx, sessionB, { action: 'list' })
  assert.equal(
    listed.value.workspaces.find(row => row.root === canonicalImported).planningSessionId,
    'entry-command-a',
  )
})
