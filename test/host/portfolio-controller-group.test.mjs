import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callPanel } from './helpers/workspace-fixture.mjs'
import { emitText } from './helpers/workspace-run-script.mjs'

const GROUP_TITLE = 'SuperAgent Portfolio Control'

let host
let ctx
let controllerModule
let anchor
const handles = []
const disposers = []

async function waitIdle(agent, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (agent.status !== 'idle' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await agent.whenIdle()
}

async function controllerCwd() {
  return realpath(controllerModule.portfolioControllerWorkingDirectory())
}

async function readControllerState() {
  return JSON.parse(await readFile(controllerModule.portfolioControllerStatePath(), 'utf8'))
}

async function ensureController() {
  const result = await callPanel(ctx, anchor, { action: 'controller-session' })
  assert.equal(result.ok, true, result.text)
  await waitIdle(ctx.agents.get(result.value.sessionId))
  return result
}

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  const { LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  )
  controllerModule = await import(pathToFileURL(join(host.workspace, 'lib', 'portfolio-controller.js')).href)

  class QuietAdapter extends LlmAdapter {
    async *stream(options) {
      if (options.purpose === 'session-title') {
        yield* emitText('title')
        return
      }
      yield* emitText('acknowledged')
    }
  }
  disposers.push(ctx.llm.registerAdapter(['harness-fake'], new QuietAdapter()))

  const directory = await mkdtemp(join(host.home, 'controller-group-anchor-'))
  const handle = await ctx.agents.create({
    sessionId: 'controller-group-anchor',
    meta: { cwd: directory },
    agentOptions: { provider: 'harness-fake', model: 'fake-model' },
  })
  handles.push(handle)
  anchor = handle.agent
})

after(async () => {
  for (const dispose of disposers.reverse()) {
    try {
      dispose()
    } catch {
      // The Host may already have disposed the registration.
    }
  }
  for (const handle of handles.reverse()) await handle.dispose()
  await host?.close()
})

test('controller ensure creates a top SuperAgent Portfolio Control workspace and respects user changes', async () => {
  // First ensure (new controller Session): the group is created, titled, attached and first.
  const first = await ensureController()
  assert.equal(first.value.created, true)
  const controllerSessionId = first.value.sessionId
  const cwd = await controllerCwd()

  let rows = ctx.workspaceRegistry.list()
  let group = rows.find(workspace => ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId) === cwd)
  assert.ok(group, 'ensure registers a DSH workspace at the controller cwd')
  assert.equal(group.title, GROUP_TITLE)
  assert.ok(group.sessionIds.includes(controllerSessionId), 'the new controller Session belongs to the group')
  assert.equal(rows[0].id, group.id, 'the group is first in the workspace order')
  const groupWorkspaceId = String(group.id)

  let stored = await readControllerState()
  assert.equal(stored.controller.dshWorkspaceId, groupWorkspaceId)

  // Repeated ensure: idempotent, no duplicate workspace, no re-attach, no reorder.
  const second = await ensureController()
  assert.equal(second.value.sessionId, controllerSessionId)
  assert.equal(second.value.created, false)
  rows = ctx.workspaceRegistry.list()
  assert.equal(rows.filter(workspace => ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId) === cwd).length, 1, 'no duplicate group')
  assert.equal(rows[0].id, groupWorkspaceId)
  group = rows.find(workspace => workspace.id === groupWorkspaceId)
  assert.deepEqual([...group.sessionIds], [controllerSessionId])
  stored = await readControllerState()
  assert.equal(stored.controller.dshWorkspaceId, groupWorkspaceId)

  // User drags another workspace above the group: later ensures must not reorder.
  const otherDirectory = await mkdtemp(join(host.home, 'controller-group-other-'))
  const other = await ctx.workspaceController.create({ path: otherDirectory })
  assert.equal(other.created, true)
  await ctx.workspaceController.insertBefore({
    workspaceId: other.workspace.workspaceId,
    beforeWorkspaceId: groupWorkspaceId,
  })
  rows = ctx.workspaceRegistry.list()
  assert.equal(rows[0].id, other.workspace.workspaceId)
  await ensureController()
  rows = ctx.workspaceRegistry.list()
  assert.equal(rows[0].id, other.workspace.workspaceId, 'a user drag is not reverted by ensure')

  // User renames the group: later ensures must not rename it back.
  await ctx.workspaceController.rename({ workspaceId: groupWorkspaceId, title: 'My Controller Group' })
  await ensureController()
  group = ctx.workspaceRegistry.list().find(workspace => workspace.id === groupWorkspaceId)
  assert.equal(group.title, 'My Controller Group', 'a user rename is not reverted by ensure')

  // User deletes the group: the next ensure recreates it, titled, attached and first.
  await ctx.workspaceController.delete({ workspaceId: groupWorkspaceId })
  assert.equal(
    ctx.workspaceRegistry.list().some(workspace => workspace.id === groupWorkspaceId),
    false,
  )
  await ensureController()
  rows = ctx.workspaceRegistry.list()
  group = rows.find(workspace => ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId) === cwd)
  assert.ok(group, 'a deleted group is recreated by the next ensure')
  assert.notEqual(group.id, groupWorkspaceId)
  assert.equal(group.title, GROUP_TITLE)
  assert.ok(group.sessionIds.includes(controllerSessionId))
  assert.equal(rows[0].id, group.id, 'the recreated group is first again')
  stored = await readControllerState()
  assert.equal(stored.controller.dshWorkspaceId, String(group.id))

  // Existing controller Session without a recorded group: the next ensure still attaches it.
  const recreatedWorkspaceId = String(group.id)
  const stateWithoutGroup = await readControllerState()
  delete stateWithoutGroup.controller.dshWorkspaceId
  await writeFile(controllerModule.portfolioControllerStatePath(), JSON.stringify(stateWithoutGroup))
  await ctx.workspaceController.delete({ workspaceId: recreatedWorkspaceId })
  await ensureController()
  rows = ctx.workspaceRegistry.list()
  group = rows.find(workspace => ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId) === cwd)
  assert.ok(group, 'an existing controller gets a group on its next ensure')
  assert.equal(group.title, GROUP_TITLE)
  assert.ok(group.sessionIds.includes(controllerSessionId), 'the existing controller Session is attached')
  assert.equal(rows[0].id, group.id)
  stored = await readControllerState()
  assert.equal(stored.controller.sessionId, controllerSessionId, 'the controller Session identity is unchanged')
  assert.equal(stored.controller.dshWorkspaceId, String(group.id))

  // Someone else's workspace already sits at the controller cwd: reuse it without renaming.
  const existingWorkspaceId = String(group.id)
  await ctx.workspaceController.delete({ workspaceId: existingWorkspaceId })
  const adopted = await ctx.workspaceController.create({ path: cwd })
  assert.equal(adopted.created, true)
  await ctx.workspaceController.rename({
    workspaceId: adopted.workspace.workspaceId,
    title: 'User Owned Controller Workspace',
  })
  await ensureController()
  rows = ctx.workspaceRegistry.list()
  group = rows.find(workspace => ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId) === cwd)
  assert.equal(String(group.id), String(adopted.workspace.workspaceId), 'the existing cwd workspace is reused')
  assert.equal(group.title, 'User Owned Controller Workspace', "someone else's title is not changed")
  assert.ok(group.sessionIds.includes(controllerSessionId))
  assert.equal(rows[0].id, group.id, 'the reused workspace is brought to the top once')
  stored = await readControllerState()
  assert.equal(stored.controller.dshWorkspaceId, String(adopted.workspace.workspaceId))

  // A further ensure keeps the adopted workspace untouched (no rename, no reorder).
  await ctx.workspaceController.insertBefore({
    workspaceId: other.workspace.workspaceId,
    beforeWorkspaceId: String(adopted.workspace.workspaceId),
  })
  await ensureController()
  rows = ctx.workspaceRegistry.list()
  assert.equal(rows[0].id, other.workspace.workspaceId)
  const kept = rows.find(workspace => workspace.id === adopted.workspace.workspaceId)
  assert.equal(kept.title, 'User Owned Controller Workspace')
})
