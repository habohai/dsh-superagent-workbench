import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  addWorktree,
  callPanel,
  callPanelGateway,
  callTool,
  createGitRepo,
  createWorkbenchWorkspace,
  runGit,
  snapshotDirectory,
  workspaceIndex,
  workspaceIndexV2,
} from './helpers/workspace-fixture.mjs'

const TOOL = 'superagent_workspace'

let host
let ctx
let pluginModule
let adapterDispose
const handles = []

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  // The Host binds a fresh Domain Lead Session for create / import / migrate.
  // That Session receives the queued handover prompt, so the fake model must
  // answer instead of leaving a failing turn behind.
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
})

after(async () => {
  adapterDispose?.()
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

async function waitIdle(agent, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (agent.status !== 'idle' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await agent.whenIdle()
}

function userMessages(agent) {
  return agent.session.snapshotEvents()
    .filter(event => event.type === 'user/message')
    .map(event => event.data.content.map(block => block.text ?? '').join(''))
}

async function domainLeadOf(record) {
  assert.ok(record.planningSessionId, 'the Workspace has a Domain Lead')
  const agent = ctx.agents.get(record.planningSessionId)
  assert.ok(agent, `the recorded Domain Lead ${record.planningSessionId} is live`)
  await waitIdle(agent)
  return agent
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
    v2: true,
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
    ctx.workspaceRegistry.list().some(project => ctx.workspaceRegistry.environments.mainDirectory(project.defaultEnvironmentId) === canonical),
    'the imported Workspace is registered as a DSH project',
  )

  const listed = await callPanel(ctx, agent, { action: 'list' })
  const record = listed.value.workspaces.find(row => row.root === canonical)
  assert.equal(record.title, 'Import Me')
  assert.equal(record.initEligible, false)
  assert.equal(record.origin, 'imported')
  assert.equal(record.registered, true)
  assert.ok(record.projectId)
  // Reuse with no Domain Lead: the Host creates and binds a new Session, not
  // the importing caller, and queues a handover prompt for it.
  assert.notEqual(record.planningSessionId, undefined)
  assert.notEqual(record.planningSessionId, 'entry-import-agent')
  assert.equal(ctx.workingDirectory.get(agent.session), base, 'the importing Session keeps its cwd')
  const lead = await domainLeadOf(record)
  assert.equal(ctx.workingDirectory.get(lead.session), canonical, 'the created Domain Lead starts in the Workspace')
  assert.ok(
    userMessages(lead).some(text => text.includes('SUPERAGENT_DOMAIN_LEAD_HANDOVER') && text.includes('Import Me')),
    'the created Domain Lead received the handover prompt',
  )
  assert.equal(imported.result.value.binding.status, 'created')
  assert.equal(imported.result.value.binding.handoverPrompted, true)
})

test('incomplete or inconsistent layout is reported and rejected without side effects', async () => {
  const base = await freshDir('entry-incomplete')
  const workspace = join(base, 'feat-incomplete')
  await createWorkbenchWorkspace(workspace, {
    title: 'Incomplete',
    v2: true,
    omit: ['AGENTS.md', 'GLOSSARY.md'],
  })
  await writeFile(join(workspace, 'WORKSPACE.md'), workspaceIndexV2('Incomplete', [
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
    ctx.workspaceRegistry.list().some(project => ctx.workspaceRegistry.environments.mainDirectory(project.defaultEnvironmentId) === canonical),
    false,
  )
})

test('detect classifies empty, v2, v1, and other entries with a suggested action', async () => {
  const base = await freshDir('entry-shape')
  const agent = await newAgent('entry-shape-agent', base)

  const missingPath = join(base, 'not-created-yet')
  const emptyPath = join(base, 'empty-dir')
  await mkdir(emptyPath, { recursive: true })

  const v2Path = join(base, 'v2-workspace')
  await createWorkbenchWorkspace(v2Path, { title: 'V2 Workspace', v2: true })

  const legacyTablePath = join(base, 'v1-legacy-table')
  await createWorkbenchWorkspace(legacyTablePath, { title: 'V1 Legacy Table' })

  const metadataPath = join(base, 'v1-metadata')
  await mkdir(metadataPath, { recursive: true })
  await writeFile(join(metadataPath, '.dsh-workspace.json'), '{}\n', 'utf8')

  const referenceTablePath = join(base, 'v1-reference-table')
  await mkdir(referenceTablePath, { recursive: true })
  await writeFile(join(referenceTablePath, 'WORKSPACE.md'), `# V1 Reference Table

## 参考仓库（只读）

| 名称 | 分支 | 真实仓库 | 说明 |
| --- | --- | --- | --- |
| \`upstream\` | \`main\` | \`-\` | 只读参考 |
`, 'utf8')

  const refsPath = join(base, 'v1-refs')
  await mkdir(join(refsPath, 'refs'), { recursive: true })

  const otherPath = join(base, 'plain-git-directory')
  await mkdir(join(otherPath, '.git'), { recursive: true })

  const cases = [
    [missingPath, 'empty', 'create', []],
    [emptyPath, 'empty', 'create', []],
    [v2Path, 'v2', 'reuse', []],
    [legacyTablePath, 'v1', 'migrate', ['legacy-repository-table']],
    [metadataPath, 'v1', 'migrate', ['workspace-metadata-json']],
    [referenceTablePath, 'v1', 'migrate', ['legacy-reference-table']],
    [refsPath, 'v1', 'migrate', ['refs-directory']],
    [otherPath, 'other', 'reject', []],
  ]
  for (const [path, shape, suggestedAction, traits] of cases) {
    const detected = await callTool(ctx, agent, TOOL, { action: 'detect', path })
    assert.equal(detected.isError, false, detected.text)
    const entry = detected.result.value.entry
    assert.equal(entry.shape, shape, path)
    assert.equal(entry.suggestedAction, suggestedAction, path)
    assert.deepEqual(entry.traits, traits, path)
    assert.equal(typeof entry.reason, 'string')
    assert.notEqual(entry.reason, '')

    const panel = await callPanel(ctx, agent, { action: 'detect', path })
    assert.equal(panel.ok, true, panel.text)
    assert.deepEqual(panel.value.entry, entry, 'the panel and the Agent tool share one detection')
  }

  const missingEntry = (await callTool(ctx, agent, TOOL, { action: 'detect', path: missingPath })).result.value.entry
  assert.equal(missingEntry.exists, false)
  assert.equal(await pathExists(missingPath), false, 'detect never creates the path it classifies')
  const emptyEntry = (await callTool(ctx, agent, TOOL, { action: 'detect', path: emptyPath })).result.value.entry
  assert.equal(emptyEntry.exists, true)
  assert.equal(await realpath(emptyPath), emptyEntry.path)

  const noPath = await callTool(ctx, agent, TOOL, { action: 'detect' })
  assert.equal(noPath.isError, true)
  assert.match(noPath.text, /path is required for detect/u)
})

test('import refuses every v1 old workbench shape with a readable reason and writes nothing', async () => {
  const base = await freshDir('entry-v1-import')
  const agent = await newAgent('entry-v1-import-agent', base)

  const legacyTablePath = join(base, 'import-v1-legacy-table')
  await createWorkbenchWorkspace(legacyTablePath, {
    title: 'Old Legacy Table',
    repos: [{ slot: 'api', main: join(base, 'api-main'), branch: 'feature/old' }],
  })

  const metadataPath = join(base, 'import-v1-metadata')
  await mkdir(metadataPath, { recursive: true })
  await writeFile(join(metadataPath, '.dsh-workspace.json'), JSON.stringify({ refs: [] }, null, 2), 'utf8')

  const referenceTablePath = join(base, 'import-v1-reference-table')
  await mkdir(referenceTablePath, { recursive: true })
  await writeFile(join(referenceTablePath, 'WORKSPACE.md'), `# Old Reference Table

## 参考仓库（只读）

| 名称 | 分支 | 真实仓库 | 说明 |
| --- | --- | --- | --- |
| \`upstream\` | \`main\` | \`-\` | 只读参考 |
`, 'utf8')

  const refsPath = join(base, 'import-v1-refs')
  await mkdir(join(refsPath, 'refs'), { recursive: true })

  for (const path of [legacyTablePath, metadataPath, referenceTablePath, refsPath]) {
    const before = await snapshotDirectory(path)
    const refused = await callTool(ctx, agent, TOOL, { action: 'import', path })
    assert.equal(refused.isError, true, path)
    assert.match(refused.text, /old workbench|v1/iu, path)
    assert.match(refused.text, /migrate/iu, path)
    assert.match(refused.text, /contract repositories/iu, path)
    assert.match(refused.text, /reference repositories/iu, path)
    assert.match(refused.text, /Nothing was written/iu, path)
    assert.deepEqual(await snapshotDirectory(path), before, `${path} stays byte-identical`)
    const canonical = await realpath(path)
    assert.equal(
      ctx.workspaceRegistry.list().some(project => ctx.workspaceRegistry.environments.mainDirectory(project.defaultEnvironmentId) === canonical),
      false,
      `${path} is not registered`,
    )

    const panelRefused = await callPanel(ctx, agent, { action: 'import', path })
    assert.equal(panelRefused.ok, false, path)
    assert.match(panelRefused.text, /old workbench|v1/iu, path)
    assert.deepEqual(await snapshotDirectory(path), before)
  }
})

test('creates a minimal workspace, registers the DSH project, binds a new Domain Lead, and leaves the initiator unbound', async () => {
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

  const project = ctx.workspaceRegistry.list().find(row => ctx.workspaceRegistry.environments.mainDirectory(row.defaultEnvironmentId) === canonical)
  assert.ok(project, 'created Workspace is a DSH project')
  assert.equal(project.title, 'Created Workbench')
  assert.equal(ctx.workingDirectory.get(agent.session), base, 'the initiating Session keeps its cwd')

  const listed = await callPanel(ctx, agent, { action: 'list' })
  const record = listed.value.workspaces.find(row => row.root === canonical)
  assert.equal(record.title, 'Created Workbench')
  assert.equal(record.initEligible, true)
  assert.equal(record.origin, 'created')
  assert.equal(record.registered, true)
  assert.equal(record.projectId, String(project.id))
  assert.notEqual(record.planningSessionId, undefined)
  assert.notEqual(record.planningSessionId, 'entry-create-agent', 'the initiator is never bound')
  assert.equal(created.result.value.workspace.planningSessionId, record.planningSessionId)
  assert.equal(created.result.value.binding.status, 'created')
  assert.equal(created.result.value.binding.handoverPrompted, true)

  const lead = await domainLeadOf(record)
  assert.equal(ctx.workingDirectory.get(lead.session), canonical, 'the created Domain Lead starts in the Workspace')
  const handover = userMessages(lead).find(text => text.includes('SUPERAGENT_DOMAIN_LEAD_HANDOVER'))
  assert.ok(handover, 'the new Domain Lead received the handover prompt')
  assert.match(handover, /Created Workbench/)
  assert.match(handover, /initialization eligible/)
  assert.match(handover, /superagent_init/)

  const initiatorOverview = await callPanel(ctx, agent, { action: 'overview' })
  assert.equal(initiatorOverview.ok, true, initiatorOverview.text)
  assert.equal(
    initiatorOverview.value.workspaces.some(row => row.root === canonical),
    false,
    'the initiating Session is not the Domain Lead',
  )
  const leadOverview = await callPanel(ctx, lead, { action: 'overview' })
  assert.equal(leadOverview.ok, true, leadOverview.text)
  assert.equal(leadOverview.value.workspaces.some(row => row.root === canonical), true)
  assert.equal(leadOverview.value.init.found, true)
  assert.equal(leadOverview.value.init.workspace.root, canonical)
  assert.equal(leadOverview.value.init.init?.promptShown, false)
  assert.equal(leadOverview.value.init.init?.autoPrompt, true)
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
    ctx.workspaceRegistry.list().some(project => ctx.workspaceRegistry.environments.mainDirectory(project.defaultEnvironmentId) === canonical),
    false,
  )
})

test('a Worker Session can never create a workspace as its Domain Lead', async () => {
  const base = await freshDir('entry-create-worker')
  const workspace = join(base, 'feat-worker-created')
  const worker = await newAgent('entry-worker-create', base, { origin: 'subagent' })

  const rejected = await callTool(ctx, worker, TOOL, { action: 'create', path: workspace })
  assert.equal(rejected.isError, true)
  assert.match(rejected.text, /Worker|subagent/i)
  assert.equal(await pathExists(workspace), false)
  assert.equal(
    ctx.workspaceRegistry.list().some(project => ctx.workspaceRegistry.environments.mainDirectory(project.defaultEnvironmentId).endsWith('feat-worker-created')),
    false,
  )
})

test('enter binds an unowned existing Workspace, requires human takeover, and keeps one Domain Lead Session bound to one Workspace', async () => {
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
  const thirdLeadId = thirdCreate.result.value.workspace.planningSessionId
  assert.ok(thirdLeadId, 'create bound a new Domain Lead')
  assert.notEqual(thirdLeadId, 'entry-enter-a', 'create never binds the initiating Session')

  listed = await callPanel(ctx, sessionA, { action: 'list' })
  assert.equal(listed.value.workspaces.find(row => row.root === canonicalTwo).planningSessionId, 'entry-enter-a')
  assert.equal(listed.value.workspaces.find(row => row.root === canonicalThree).planningSessionId, thirdLeadId)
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
  assert.equal(
    listed.value.workspaces.find(row => row.root === canonicalOne).title,
    'Enter One',
    'unbinding keeps the Workspace record and its data',
  )
  // Releasing only drops the binding: the old Session is an ordinary Session
  // again, its panel role falls back, and the Workspace itself stays.
  const releasedOverview = await callPanel(ctx, sessionB, { action: 'overview' })
  assert.equal(releasedOverview.ok, true, releasedOverview.text)
  assert.equal(releasedOverview.value.role, 'other', 'after unbinding the old Session is no longer a Domain Lead')
  assert.deepEqual(releasedOverview.value.workspaces, [])

  // 1:1: sessionA is the Domain Lead of `two`, so it may not also become the
  // Domain Lead of `one` (now unbound) through either enter or takeover.
  const reenterBound = await callTool(ctx, sessionA, TOOL, { action: 'enter', path: two })
  assert.equal(reenterBound.isError, false, 're-entering the Workspace it already leads is allowed')
  const twoBefore = await snapshotDirectory(two)
  const secondBinding = await callTool(ctx, sessionA, TOOL, { action: 'enter', path: one })
  assert.equal(secondBinding.isError, true, 'a Domain Lead Session cannot bind a second Workspace')
  assert.match(secondBinding.text, /already the Domain Lead/i)
  assert.match(secondBinding.text, /exactly one Workspace/i)
  assert.match(secondBinding.text, /release/i)
  assert.match(secondBinding.text, /feat-enter-two/)
  assert.equal(ctx.workingDirectory.get(sessionA.session), canonicalTwo, 'a refused second binding leaves cwd unchanged')

  const secondTakeover = await callPanel(ctx, sessionA, { action: 'enter', path: one, takeover: true })
  assert.equal(secondTakeover.ok, false, 'takeover cannot create a second binding either')
  assert.match(secondTakeover.text, /already the Domain Lead/i)
  assert.match(secondTakeover.text, /release/i)
  listed = await callPanel(ctx, sessionA, { action: 'list' })
  assert.equal(
    listed.value.workspaces.find(row => row.root === canonicalOne).planningSessionId,
    undefined,
    'a refused second binding creates no binding on the target',
  )
  assert.equal(
    listed.value.workspaces.find(row => row.root === canonicalTwo).planningSessionId,
    'entry-enter-a',
    'a refused second binding leaves the old binding untouched',
  )
  assert.deepEqual(
    listed.value.workspaces.filter(row => row.planningSessionId === 'entry-enter-a').map(row => row.root),
    [canonicalTwo],
    'the Session is the planning Session of exactly one Workspace',
  )

  // Releasing the old Workspace first is the supported path to a rebind:
  // history and Workspace data stay, only the binding moves.
  const releasedTwo = await callTool(ctx, sessionA, TOOL, { action: 'release', path: two })
  assert.equal(releasedTwo.isError, false, releasedTwo.text)
  assert.deepEqual(await snapshotDirectory(two), twoBefore, 'release leaves the Workspace data untouched')
  const unboundOverview = await callPanel(ctx, sessionA, { action: 'overview' })
  assert.equal(unboundOverview.value.role, 'other', 'after release the old Session falls back to an ordinary role')

  const reentered = await callTool(ctx, sessionA, TOOL, { action: 'enter', path: one })
  assert.equal(reentered.isError, false, reentered.text)
  listed = await callPanel(ctx, sessionA, { action: 'list' })
  assert.equal(listed.value.workspaces.find(row => row.root === canonicalOne).planningSessionId, 'entry-enter-a')
  assert.equal(listed.value.workspaces.find(row => row.root === canonicalTwo).planningSessionId, undefined)
  assert.deepEqual(
    listed.value.workspaces.filter(row => row.planningSessionId === 'entry-enter-a').map(row => row.root),
    [canonicalOne],
    'after the rebind the Session is still the planning Session of exactly one Workspace',
  )
  const leadOverview = await callPanel(ctx, sessionA, { action: 'overview' })
  assert.equal(leadOverview.value.role, 'domain-lead')
  assert.deepEqual(leadOverview.value.workspaces.map(row => row.root), [canonicalOne], 'the panel shows only the bound Workspace')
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
  assert.ok(ctx.workspaceRegistry.list().some(project => ctx.workspaceRegistry.environments.mainDirectory(project.defaultEnvironmentId) === canonicalCreated))
  const toolList = await callTool(ctx, sessionB, TOOL, { action: 'list' })
  assert.equal(toolList.isError, false, toolList.text)
  assert.match(toolList.text, /Command Created/)

  const importedPath = join(base, 'feat-command-import')
  await createWorkbenchWorkspace(importedPath, { title: 'Command Import', v2: true })
  const canonicalImported = await realpath(importedPath)
  const imported = await callPanel(ctx, sessionB, { action: 'import', path: importedPath })
  assert.equal(imported.ok, true, imported.text)
  let listed = await callPanel(ctx, sessionB, { action: 'list' })
  let record = listed.value.workspaces.find(row => row.root === canonicalImported)
  assert.equal(record.origin, 'imported')
  assert.equal(record.initEligible, false)
  assert.notEqual(record.planningSessionId, undefined, 'reuse binds a new Domain Lead automatically')
  assert.notEqual(record.planningSessionId, 'entry-command-b', 'the importing caller is not bound')
  assert.equal(imported.value.binding.status, 'created')
  assert.equal(imported.value.workspace.planningSessionId, record.planningSessionId)
  await domainLeadOf(record)

  // `enter` stays an explicit binding action for an unowned existing
  // Workspace, so the takeover checks use a separate v2 layout.
  const enterPath = join(base, 'feat-command-enter')
  await createWorkbenchWorkspace(enterPath, { title: 'Command Enter', v2: true })
  const canonicalEnter = await realpath(enterPath)
  const entered = await callPanel(ctx, sessionB, { action: 'enter', path: enterPath })
  assert.equal(entered.ok, true, entered.text)
  assert.equal(ctx.workingDirectory.get(sessionB.session), canonicalEnter)
  listed = await callPanel(ctx, sessionB, { action: 'list' })
  record = listed.value.workspaces.find(row => row.root === canonicalEnter)
  assert.equal(record.planningSessionId, 'entry-command-b')

  const blocked = await callPanel(ctx, sessionA, { action: 'enter', path: enterPath })
  assert.equal(blocked.ok, false)
  assert.match(blocked.text, /user-action-required/i)
  assert.match(blocked.text, /panel/i)
  assert.match(blocked.text, /entry-command-b/)
  listed = await callPanel(ctx, sessionB, { action: 'list' })
  record = listed.value.workspaces.find(row => row.root === canonicalEnter)
  assert.equal(record.planningSessionId, 'entry-command-b')

  const taken = await callPanel(ctx, sessionA, { action: 'enter', path: enterPath, takeover: true })
  assert.equal(taken.ok, true, taken.text)
  listed = await callPanel(ctx, sessionB, { action: 'list' })
  record = listed.value.workspaces.find(row => row.root === canonicalEnter)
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
    listed.value.workspaces.find(row => row.root === canonicalEnter).planningSessionId,
    'entry-command-a',
  )
})

test('a duplicate Workspace title is refused on create, and a renamed title can be created', async () => {
  const base = await freshDir('entry-title-create')
  const first = join(base, 'feat-title-first')
  const agent = await newAgent('entry-title-create-agent', base)

  const created = await callTool(ctx, agent, TOOL, { action: 'create', path: first, title: 'Shared Create Title' })
  assert.equal(created.isError, false, created.text)

  const duplicatePath = join(base, 'feat-title-duplicate')
  const refused = await callTool(ctx, agent, TOOL, {
    action: 'create',
    path: duplicatePath,
    title: 'Shared Create Title',
  })
  assert.equal(refused.isError, true, refused.text)
  assert.match(refused.text, /title/i)
  assert.match(refused.text, /rename/i)
  assert.match(refused.text, /Shared Create Title/)
  assert.equal(await pathExists(duplicatePath), false, 'a refused duplicate leaves no empty Workspace directory')
  assert.equal(
    ctx.workspaceRegistry.list().some(project => ctx.workspaceRegistry.environments.mainDirectory(project.defaultEnvironmentId).endsWith('feat-title-duplicate')),
    false,
    'a refused duplicate is not registered as a DSH project',
  )

  const duplicatePanelPath = join(base, 'feat-title-duplicate-panel')
  const panelRefused = await callPanel(ctx, agent, {
    action: 'create',
    path: duplicatePanelPath,
    title: 'Shared Create Title',
  })
  assert.equal(panelRefused.ok, false, panelRefused.text)
  const envelope = JSON.parse(panelRefused.text)
  assert.equal(envelope.error.code, 'workspace-title-duplicate')
  assert.match(envelope.error.message, /rename/i)
  assert.equal(await pathExists(duplicatePanelPath), false)

  const other = join(base, 'feat-title-other')
  const createdOther = await callTool(ctx, agent, TOOL, { action: 'create', path: other, title: 'Another Create Title' })
  assert.equal(createdOther.isError, false, createdOther.text)

  const renamed = await callTool(ctx, agent, TOOL, {
    action: 'create',
    path: duplicatePath,
    title: 'Renamed Create Title',
  })
  assert.equal(renamed.isError, false, renamed.text)
  assert.equal(ctx.workingDirectory.get(agent.session), base, 'create never changes the initiating Session cwd')
  assert.notEqual(renamed.result.value.workspace.planningSessionId, 'entry-title-create-agent')

  const listed = await callPanel(ctx, agent, { action: 'list' })
  assert.equal(listed.ok, true, listed.text)
  const titles = listed.value.workspaces.map(row => row.title)
  assert.ok(titles.includes('Shared Create Title'))
  assert.ok(titles.includes('Another Create Title'))
  assert.ok(titles.includes('Renamed Create Title'))
})

test('import and enter apply the duplicate title check, while historic duplicates are not re-validated', async () => {
  const base = await freshDir('entry-title-import')
  const first = join(base, 'feat-title-import-first')
  await createWorkbenchWorkspace(first, { title: 'Shared Import Title', v2: true })
  const agent = await newAgent('entry-title-import-agent', base)

  const imported = await callTool(ctx, agent, TOOL, { action: 'import', path: first })
  assert.equal(imported.isError, false, imported.text)

  const second = join(base, 'feat-title-import-second')
  await createWorkbenchWorkspace(second, { title: 'Shared Import Title', v2: true })
  const secondCanonical = await realpath(second)
  const secondBefore = await snapshotDirectory(second)
  const refusedImport = await callTool(ctx, agent, TOOL, { action: 'import', path: second })
  assert.equal(refusedImport.isError, true, refusedImport.text)
  assert.match(refusedImport.text, /rename/i)
  assert.deepEqual(await snapshotDirectory(second), secondBefore, 'a refused import does not modify the layout')
  assert.equal(
    ctx.workspaceRegistry.list().some(project => ctx.workspaceRegistry.environments.mainDirectory(project.defaultEnvironmentId) === secondCanonical),
    false,
    'a refused import is not registered as a DSH project',
  )

  const third = join(base, 'feat-title-import-third')
  await createWorkbenchWorkspace(third, { title: 'Different Layout Title', v2: true })
  const thirdCanonical = await realpath(third)
  const panelRefused = await callPanel(ctx, agent, {
    action: 'import',
    path: third,
    title: 'Shared Import Title',
  })
  assert.equal(panelRefused.ok, false, panelRefused.text)
  assert.equal(JSON.parse(panelRefused.text).error.code, 'workspace-title-duplicate')
  assert.equal(ctx.workspaceRegistry.list().some(project => ctx.workspaceRegistry.environments.mainDirectory(project.defaultEnvironmentId) === thirdCanonical), false)

  const renamedImport = await callPanel(ctx, agent, {
    action: 'import',
    path: third,
    title: 'Renamed Import Title',
  })
  assert.equal(renamedImport.ok, true, renamedImport.text)
  assert.equal(renamedImport.value.workspace.title, 'Renamed Import Title')

  const fourth = join(base, 'feat-title-enter')
  await createWorkbenchWorkspace(fourth, { title: 'Shared Import Title' })
  const fourthCanonical = await realpath(fourth)
  const cwdBefore = ctx.workingDirectory.get(agent.session)
  const refusedEnter = await callTool(ctx, agent, TOOL, { action: 'enter', path: fourth })
  assert.equal(refusedEnter.isError, true, refusedEnter.text)
  assert.match(refusedEnter.text, /rename/i)
  assert.equal(ctx.workingDirectory.get(agent.session), cwdBefore, 'a refused enter leaves the Session cwd unchanged')
  assert.equal(ctx.workspaceRegistry.list().some(project => ctx.workspaceRegistry.environments.mainDirectory(project.defaultEnvironmentId) === fourthCanonical), false)

  const layoutPath = join(fourth, 'WORKSPACE.md')
  const layout = await readFile(layoutPath, 'utf8')
  await writeFile(layoutPath, layout.replace('# Shared Import Title', '# Renamed Enter Title'), 'utf8')
  const renamedEnter = await callTool(ctx, agent, TOOL, { action: 'enter', path: fourth })
  assert.equal(renamedEnter.isError, false, renamedEnter.text)
  assert.equal(ctx.workingDirectory.get(agent.session), fourthCanonical)

  // Historic duplicates in the plugin store were valid before this change:
  // reads and binding operations on them keep working and only NEW records are
  // checked for a duplicate title.
  const historicA = join(base, 'feat-title-historic-a')
  const historicB = join(base, 'feat-title-historic-b')
  await createWorkbenchWorkspace(historicA, { title: 'Historic Duplicate Title', v2: true })
  await createWorkbenchWorkspace(historicB, { title: 'Historic Duplicate Title', v2: true })
  const historicACanonical = await realpath(historicA)
  const historicBCanonical = await realpath(historicB)
  const statePath = join(host.home, 'data', 'dsh-superagent-workbench', 'workspaces.json')
  const state = JSON.parse(await readFile(statePath, 'utf8'))
  const now = new Date().toISOString()
  state.workspaces[historicACanonical] = {
    root: historicACanonical,
    title: 'Historic Duplicate Title',
    initEligible: false,
    origin: 'discovered',
    createdAt: now,
    updatedAt: now,
  }
  state.workspaces[historicBCanonical] = {
    root: historicBCanonical,
    title: 'Historic Duplicate Title',
    initEligible: false,
    origin: 'discovered',
    createdAt: now,
    updatedAt: now,
  }
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')

  const listed = await callPanel(ctx, agent, { action: 'list' })
  assert.equal(listed.ok, true, listed.text)
  assert.equal(
    listed.value.workspaces.filter(row => row.title === 'Historic Duplicate Title').length,
    2,
    'historic duplicate titles are still listed',
  )

  const historicAgent = await newAgent('entry-title-historic-agent', base)
  const historicEnter = await callTool(ctx, historicAgent, TOOL, { action: 'enter', path: historicA })
  assert.equal(historicEnter.isError, false, historicEnter.text)
  const historicImport = await callTool(ctx, agent, TOOL, { action: 'import', path: historicB })
  assert.equal(historicImport.isError, false, historicImport.text)

  const newDuplicate = await callTool(ctx, agent, TOOL, {
    action: 'create',
    path: join(base, 'feat-title-historic-new'),
    title: 'Historic Duplicate Title',
  })
  assert.equal(newDuplicate.isError, true, 'a new record with a historic duplicate title is still refused')
  assert.match(newDuplicate.text, /rename/i)
  assert.equal(await pathExists(join(base, 'feat-title-historic-new')), false)
})

/**
 * Materialize a minimal old workbench whose single root Git worktree is
 * recognized as dev by the level-5 fallback.
 */
async function createMigratableEntryWorkbench(label) {
  const base = await freshDir(label)
  const oldRoot = join(base, 'old-workbench')
  await mkdir(oldRoot, { recursive: true })
  const source = await createGitRepo(join(base, 'sources', 'svc-main'))
  addWorktree(source, join(oldRoot, 'svc'), 'feat/entry')
  await writeFile(join(oldRoot, 'WORKSPACE.md'), workspaceIndex('old-workbench', [
    { slot: 'svc', repository: 'svc-main', branch: 'feat/entry' },
  ]), 'utf8')
  const agent = await newAgent(`${label}-main`, base)
  return { base, oldRoot, target: join(base, 'migrated-workspace'), agent }
}

test('migrate previews without writing and applies only with confirmed: true and the approval token', async () => {
  const { base, oldRoot, target, agent } = await createMigratableEntryWorkbench('entry-migrate')
  const before = await snapshotDirectory(oldRoot)

  const preview = await callTool(ctx, agent, TOOL, {
    action: 'migrate',
    path: oldRoot,
    target,
    title: 'Migrated Entry',
  })
  assert.equal(preview.isError, false, preview.text)
  const token = preview.result.value.migration.approvalToken
  assert.match(token, /^migration-apply:v1:[0-9a-f]{64}$/u)
  assert.equal(preview.result.value.wrote, false)
  assert.equal(await pathExists(target), false, 'the preview creates no directory')
  assert.deepEqual(await snapshotDirectory(oldRoot), before, 'the preview leaves the old directory byte-identical')

  // Without confirmation the same action only previews again.
  const previewOnly = await callTool(ctx, agent, TOOL, { action: 'migrate', path: oldRoot, target })
  assert.equal(previewOnly.result.value.wrote, false)
  assert.equal(await pathExists(target), false)
  const tokenWithoutConfirmation = await callTool(ctx, agent, TOOL, {
    action: 'migrate',
    path: oldRoot,
    target,
    approvalToken: token,
  })
  assert.equal(tokenWithoutConfirmation.isError, true)
  assert.match(tokenWithoutConfirmation.text, /approvalToken is only accepted with confirmed: true/u)
  assert.equal(await pathExists(target), false)

  // Confirmations without the token, or with a token for another preview, write nothing.
  const missingToken = await callTool(ctx, agent, TOOL, { action: 'migrate', path: oldRoot, target, confirmed: true })
  assert.equal(missingToken.isError, true)
  assert.match(missingToken.text, /approvalToken is required/u)
  assert.equal(await pathExists(target), false)

  const otherPreview = await callTool(ctx, agent, TOOL, {
    action: 'migrate',
    path: oldRoot,
    target: join(base, 'other-workspace'),
    title: 'Migrated Entry',
  })
  const stale = await callTool(ctx, agent, TOOL, {
    action: 'migrate',
    path: oldRoot,
    target,
    title: 'Migrated Entry',
    confirmed: true,
    approvalToken: otherPreview.result.value.migration.approvalToken,
  })
  assert.equal(stale.isError, true)
  assert.match(stale.text, /preview changed/u)
  assert.equal(await pathExists(target), false)

  // A target inside the old directory is refused even when confirmed.
  const insideTarget = join(oldRoot, 'migrated-inside')
  const insidePreview = await callTool(ctx, agent, TOOL, {
    action: 'migrate',
    path: oldRoot,
    target: insideTarget,
    title: 'Migrated Entry',
  })
  assert.match(insidePreview.text, /inside the old Workbench directory/u)
  const inside = await callTool(ctx, agent, TOOL, {
    action: 'migrate',
    path: oldRoot,
    target: insideTarget,
    title: 'Migrated Entry',
    confirmed: true,
    approvalToken: insidePreview.result.value.migration.approvalToken,
  })
  assert.equal(inside.isError, true)
  assert.match(inside.text, /inside the old Workbench directory/u)
  assert.equal(await pathExists(insideTarget), false)

  // A non-empty target is refused and left exactly as it was.
  const occupied = join(base, 'occupied')
  await mkdir(occupied, { recursive: true })
  await writeFile(join(occupied, 'keep.txt'), 'keep\n', 'utf8')
  const occupiedPreview = await callTool(ctx, agent, TOOL, {
    action: 'migrate',
    path: oldRoot,
    target: occupied,
    title: 'Migrated Entry',
  })
  const occupiedApply = await callTool(ctx, agent, TOOL, {
    action: 'migrate',
    path: oldRoot,
    target: occupied,
    title: 'Migrated Entry',
    confirmed: true,
    approvalToken: occupiedPreview.result.value.migration.approvalToken,
  })
  assert.equal(occupiedApply.isError, true)
  assert.match(occupiedApply.text, /not empty/u)
  assert.equal(await readFile(join(occupied, 'keep.txt'), 'utf8'), 'keep\n')
  assert.equal(await pathExists(join(occupied, 'WORKSPACE.md')), false)

  // The confirmed apply creates and binds the new Workspace.
  const applied = await callTool(ctx, agent, TOOL, {
    action: 'migrate',
    path: oldRoot,
    target,
    title: 'Migrated Entry',
    confirmed: true,
    approvalToken: token,
  })
  assert.equal(applied.isError, false, applied.text)
  const value = applied.result.value
  const root = await realpath(target)
  assert.equal(value.wrote, true)
  assert.equal(value.migration.wrote, true)
  assert.equal(value.workspace.root, root)
  assert.equal(value.workspace.title, 'Migrated Entry')
  assert.equal(value.workspace.origin, 'created')
  assert.equal(value.workspace.initEligible, false, 'migrated Workspaces stay not initialization eligible')
  assert.notEqual(value.workspace.planningSessionId, undefined)
  assert.notEqual(value.workspace.planningSessionId, 'entry-migrate-main', 'the migration caller is never bound')
  assert.equal(value.binding.status, 'created')
  assert.equal(value.binding.handoverPrompted, true)
  assert.equal(ctx.workingDirectory.get(agent.session), base, 'the migration caller keeps its cwd')
  const migratedLead = await domainLeadOf(value.workspace)
  assert.equal(ctx.workingDirectory.get(migratedLead.session), root)
  const migratedHandover = userMessages(migratedLead).find(
    text => text.includes('SUPERAGENT_DOMAIN_LEAD_HANDOVER'),
  )
  assert.ok(migratedHandover, 'the migration-created Domain Lead received the handover prompt')
  assert.match(migratedHandover, /migrat/i)
  assert.match(migratedHandover, /svc/)
  assert.equal(value.repositories.length, 1)
  assert.equal(value.repositories[0].slot, 'svc')
  assert.equal(value.repositories[0].type, 'dev')
  assert.equal(value.repositories[0].branch, 'feat/entry')
  assert.equal(runGit(['rev-parse', '--abbrev-ref', 'HEAD'], join(root, 'svc')).trim(), 'feat/entry')
  assert.ok(ctx.workspaceRegistry.list().some(project => ctx.workspaceRegistry.environments.mainDirectory(project.defaultEnvironmentId) === root))
  assert.deepEqual(await snapshotDirectory(oldRoot), before, 'the old directory is byte-identical after the apply')
})

test('reuse returns the reuse / new choice, unbinds the old Domain Lead only on new, and replaces a dead binding', async () => {
  const base = await freshDir('entry-choice')
  const workspacePath = join(base, 'feat-choice')
  const initiator = await newAgent('entry-choice-initiator', base)
  const created = await callTool(ctx, initiator, TOOL, {
    action: 'create',
    path: workspacePath,
    title: 'Choice Workspace',
  })
  assert.equal(created.isError, false, created.text)
  const root = await realpath(workspacePath)
  const firstLeadId = created.result.value.workspace.planningSessionId
  assert.ok(firstLeadId)
  const firstLead = await domainLeadOf(created.result.value.workspace)
  const firstLeadEvents = firstLead.session.snapshotEvents().length
  assert.ok(firstLeadEvents > 0, 'the first Domain Lead history is readable')

  const reuseCaller = await newAgent('entry-choice-reuse-caller', base)
  const choice = await callTool(ctx, reuseCaller, TOOL, { action: 'import', path: root })
  assert.equal(choice.isError, false, choice.text)
  assert.equal(choice.result.value.binding.status, 'choice-required')
  assert.equal(choice.result.value.binding.planningSessionId, firstLeadId)
  assert.deepEqual(choice.result.value.binding.choices, ['reuse', 'new'])
  assert.match(choice.text, /binding: "reuse"/)
  assert.match(choice.text, /binding: "new"/)
  let listed = await callPanel(ctx, reuseCaller, { action: 'list' })
  assert.equal(
    listed.value.workspaces.find(row => row.root === root).planningSessionId,
    firstLeadId,
    'the choice point changes no binding',
  )

  const kept = await callTool(ctx, reuseCaller, TOOL, { action: 'import', path: root, binding: 'reuse' })
  assert.equal(kept.isError, false, kept.text)
  assert.equal(kept.result.value.binding.status, 'reused')
  assert.equal(kept.result.value.workspace.planningSessionId, firstLeadId)

  const replaced = await callTool(ctx, reuseCaller, TOOL, { action: 'import', path: root, binding: 'new' })
  assert.equal(replaced.isError, false, replaced.text)
  assert.equal(replaced.result.value.binding.status, 'rebound')
  const secondLeadId = replaced.result.value.workspace.planningSessionId
  assert.ok(secondLeadId)
  assert.notEqual(secondLeadId, firstLeadId)
  assert.equal(replaced.result.value.binding.previousPlanningSessionId, firstLeadId)
  assert.equal(replaced.result.value.binding.handoverPrompted, true)
  listed = await callPanel(ctx, reuseCaller, { action: 'list' })
  assert.equal(listed.value.workspaces.find(row => row.root === root).planningSessionId, secondLeadId)

  const oldLead = ctx.agents.get(firstLeadId)
  assert.ok(oldLead, 'the unbound old Domain Lead Session stays live')
  assert.ok(oldLead.session.snapshotEvents().length >= firstLeadEvents, 'its history stays readable')
  const oldOverview = await callPanel(ctx, oldLead, { action: 'overview' })
  assert.equal(
    oldOverview.value.workspaces.some(row => row.root === root),
    false,
    'the old Session is no longer the Domain Lead',
  )
  const secondLead = await domainLeadOf(replaced.result.value.workspace)
  assert.ok(
    userMessages(secondLead).some(text => text.includes('SUPERAGENT_DOMAIN_LEAD_HANDOVER')),
    'the new Domain Lead received the handover prompt',
  )
  assert.equal(ctx.workingDirectory.get(reuseCaller.session), base, 'the reuse caller keeps its cwd')

  // A recorded planningSessionId whose Session ctx.agents.get cannot find is
  // treated as no Domain Lead: the Host creates a new one and overwrites it.
  const statePath = join(host.home, 'data', 'dsh-superagent-workbench', 'workspaces.json')
  const state = JSON.parse(await readFile(statePath, 'utf8'))
  state.workspaces[root].planningSessionId = 'session-dead-domain-lead'
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')

  const dead = await callTool(ctx, reuseCaller, TOOL, { action: 'import', path: root })
  assert.equal(dead.isError, false, dead.text)
  assert.equal(dead.result.value.binding.status, 'created')
  const thirdLeadId = dead.result.value.workspace.planningSessionId
  assert.ok(thirdLeadId)
  assert.notEqual(thirdLeadId, 'session-dead-domain-lead')
  assert.ok(ctx.agents.get(thirdLeadId), 'the dead binding is replaced with a live Session')
  listed = await callPanel(ctx, reuseCaller, { action: 'list' })
  assert.equal(listed.value.workspaces.find(row => row.root === root).planningSessionId, thirdLeadId)
})
