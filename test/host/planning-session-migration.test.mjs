import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool, createWorkbenchWorkspace } from './helpers/workspace-fixture.mjs'

const DATA_DIR = 'dsh-superagent-workbench'
const STATE_TOOL = 'superagent_status'
const WORKSPACE_TOOL = 'superagent_workspace'

let host
let ctx
const handles = []

function legacyWorkspaceRecord(root, index) {
  const at = '2026-12-18T00:00:00.000Z'
  return {
    root,
    title: `legacy-workspace-${index}`,
    initEligible: false,
    origin: 'imported',
    mainSessionId: `legacy-main-${index}`,
    createdAt: at,
    updatedAt: at,
  }
}

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  const dataDir = join(host.home, 'data', DATA_DIR)
  await mkdir(dataDir, { recursive: true })
  const base = await mkdtemp(join(host.home, 'migration-'))
  const roots = []
  const workspaces = {}
  const runs = {}
  for (let index = 0; index < 3; index += 1) {
    const root = join(base, `workspace-${index}`)
    await createWorkbenchWorkspace(root, {
      title: `legacy-workspace-${index}`,
      repos: [{ slot: `repo-${index}`, main: join(base, `repo-${index}-main`), branch: `feature/legacy-${index}` }],
    })
    const { realpath } = await import('node:fs/promises')
    const canonical = await realpath(root)
    roots.push({ root: canonical, sessionId: `legacy-main-${index}` })
    workspaces[canonical] = legacyWorkspaceRecord(canonical, index)
    runs[`${canonical}\u0000demo`] = {
      workspace: canonical,
      feature: 'demo',
      mainSessionId: `legacy-main-${index}`,
      status: 'completed',
      startedAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z',
      maxConcurrent: 1,
      tasks: {},
    }
  }
  await writeFile(join(dataDir, 'workspaces.json'), `${JSON.stringify({ version: 1, workspaces }, null, 2)}\n`)
  await writeFile(join(dataDir, 'runs.json'), `${JSON.stringify({ version: 1, sessions: {}, runs, leases: {} }, null, 2)}\n`)

  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
})

after(async () => {
  for (const handle of handles.reverse()) await handle.dispose()
  await host?.close()
})

test('the one-off migration renames the old field in workspaces.json and runs.json and keeps all three bindings', async () => {
  const dataDir = join(host.home, 'data', DATA_DIR)
  const workspaceRaw = JSON.parse(await readFile(join(dataDir, 'workspaces.json'), 'utf8'))
  const runRaw = JSON.parse(await readFile(join(dataDir, 'runs.json'), 'utf8'))
  const workspaceRoots = Object.keys(workspaceRaw.workspaces)
  assert.equal(workspaceRoots.length, 3)

  for (let index = 0; index < 3; index += 1) {
    const root = workspaceRoots[index]
    const workspace = workspaceRaw.workspaces[root]
    assert.equal(workspace.planningSessionId, `legacy-main-${index}`, 'the binding value moved to the new field')
    assert.equal('mainSessionId' in workspace, false, 'the old key is gone from workspaces.json')
    const run = runRaw.runs[`${root}\u0000demo`]
    assert.equal(run.planningSessionId, `legacy-main-${index}`, 'the run record binding moved to the new field')
    assert.equal('mainSessionId' in run, false, 'the old key is gone from runs.json')
  }

  // Each migrated binding is still a valid admission: an Agent whose Session
  // id and cwd match the migrated record can call a bound read-only tool.
  for (let index = 0; index < 3; index += 1) {
    const { root, sessionId } = { root: workspaceRoots[index], sessionId: `legacy-main-${index}` }
    const handle = await ctx.agents.create({
      sessionId,
      meta: { cwd: root },
      agentOptions: { provider: 'harness-fake', model: 'fake-model' },
    })
    handles.push(handle)
    const status = await callTool(ctx, handle.agent, STATE_TOOL, {})
    assert.equal(status.isError, false, status.text)
    assert.equal(status.result.value.workspace, root, 'the migrated planning Session is still bound to its Workspace')
  }

  const listed = await callTool(ctx, handles[0].agent, WORKSPACE_TOOL, { action: 'list' })
  assert.equal(listed.isError, false, listed.text)
  assert.equal(listed.result.value.workspaces.length, 3)
  for (const summary of listed.result.value.workspaces) {
    assert.equal(typeof summary.planningSessionId, 'string')
    assert.equal('mainSessionId' in summary, false, 'the list projection exposes only the new field')
  }

  // Running the migration again must be a no-op: no old keys, same bindings.
  const before = await readFile(join(dataDir, 'workspaces.json'), 'utf8')
  const { migratePlanningSessionKeys } = await import(
    pathToFileURL(join(host.workspace, 'lib', 'planning-session-migration.js')).href
  )
  const again = await migratePlanningSessionKeys()
  assert.deepEqual(again, { workspaces: 0, runs: 0 })
  const after = await readFile(join(dataDir, 'workspaces.json'), 'utf8')
  assert.equal(after, before, 'running the migration again changes nothing')
  assert.equal(Object.values(JSON.parse(after).workspaces).every(record => 'planningSessionId' in record), true)
})
