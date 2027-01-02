import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool, createWorkbenchWorkspace } from './helpers/workspace-fixture.mjs'
import { enableTestOrchestratorRole } from './helpers/test-orchestrator-grant.mjs'

const RUN_TOOL = 'superagent_run'
const WORKSPACE_TOOL = 'superagent_workspace'
const FEATURE = 'demo'
const TIME_CONTEXT_PATCH = `- insert:
    - id: time-context
      name: '@deepseek-ai/dsh-time-context'
      config:
        timeZone: America/New_York
`

const STARTED_AT = '2026-12-17T12:40:38.804Z'
const UPDATED_AT = '2026-12-17T12:41:00.000Z'
const STOPPED_AT = '2026-12-17T12:42:00.000Z'
const HEARTBEAT_AT = '2026-12-17T12:40:38.804Z'

let host
let ctx
let pluginModule
let createUserMessage
const handles = []
const turnNumbers = new WeakMap()

before(async () => {
  host = await openRealHost({ extraPatch: TIME_CONTEXT_PATCH })
  ctx = host.ctx
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  ;({ createUserMessage } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  ))
})

after(async () => {
  for (const handle of handles.reverse()) await handle.dispose()
  await host?.close()
})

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

const TICKET = `# 01: Build widget

**What to build:** Build the header widget.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** pending

- [ ] Preserve this checklist item
`

async function createWorkspace(label) {
  const base = await freshDir(label)
  const workspace = join(base, 'workspace')
  const repo = join(base, 'repo-a-main')
  await createWorkbenchWorkspace(workspace, {
    title: `${label} workbench`,
    repos: [{ slot: 'repo-a', main: repo, branch: `feature/${label}` }],
  })
  const canonical = await realpath(workspace)
  const issues = join(canonical, '.scratch', FEATURE, 'issues')
  await mkdir(issues, { recursive: true })
  await writeFile(join(issues, '01-build-widget.md'), TICKET, 'utf8')
  const agent = await newAgent(`${label}-main`, base)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  // A production Domain Lead no longer sees superagent_run. These tests inspect
  // the run status formatter through the test-only orchestrator role instead.
  await enableTestOrchestratorRole(agent)
  return { base, workspace: canonical, agent }
}

async function writeRunRecord(workspace, agent) {
  const store = new pluginModule.WorkspaceRunStore()
  await store.run(async (state) => {
    state.runs[pluginModule.workspaceRunStateKey(workspace, FEATURE)] = {
      workspace,
      feature: FEATURE,
      planningSessionId: String(agent.id),
      owner: String(agent.id),
      status: 'stopped',
      startedAt: STARTED_AT,
      updatedAt: UPDATED_AT,
      stoppedAt: STOPPED_AT,
      stopReason: 'soft-stop',
      stopMessage: 'A human requested a soft stop.',
      heartbeatAt: HEARTBEAT_AT,
      heartbeatCount: 3,
      maxConcurrent: 3,
      tasks: {},
    }
  })
}

/** Append one completed turn whose user source reports the given browser zones. */
function appendClientTurn(agent, zones, text = 'status') {
  const turn = (turnNumbers.get(agent) ?? 0) + 1
  turnNumbers.set(agent, turn)
  const inputs = [['turn/start', { turn }]]
  for (const [index, zone] of zones.entries()) {
    inputs.push(['user/message', createUserMessage({
      content: [{ type: 'text', text }],
      source: {
        kind: 'user',
        rpcId: `rpc-${turn}-${index}`,
        ...(zone === undefined ? {} : { clientTimeZone: zone }),
      },
    }), { surfaceOp: 'append' }])
  }
  inputs.push(['turn/end', { turn, reason: { kind: 'completed' } }])
  agent.session.append(inputs)
}

async function status(agent) {
  const result = await callTool(ctx, agent, RUN_TOOL, { action: 'status', feature: FEATURE })
  assert.equal(result.isError, false, result.text)
  return result.result.value
}

let sharedFixture

async function getSharedFixture() {
  if (sharedFixture === undefined) {
    sharedFixture = await createWorkspace('shared-time-display')
    await writeRunRecord(sharedFixture.workspace, sharedFixture.agent)
  }
  return sharedFixture
}

test('status formats message times in the time-context configured zone and keeps result fields ISO UTC', async () => {
  const { agent } = await getSharedFixture()

  const value = await status(agent)
  assert.equal(value.run.startedAt, STARTED_AT)
  assert.equal(value.run.updatedAt, UPDATED_AT)
  assert.equal(value.run.stoppedAt, STOPPED_AT)

  assert.ok(value.message.includes('last heartbeat: 2026-12-17 07:40:38 -05:00 (America/New_York) (3 total).'), value.message)
  assert.ok(value.message.includes(
    'Run times: started 2026-12-17 07:40:38 -05:00 (America/New_York); '
      + 'updated 2026-12-17 07:41:00 -05:00 (America/New_York); '
      + 'stopped 2026-12-17 07:42:00 -05:00 (America/New_York).',
  ), value.message)
  assert.equal(value.message.includes(STARTED_AT), false)
})

test('the current turn clientTimeZone takes precedence over the configured zone', async () => {
  const { agent } = await getSharedFixture()
  appendClientTurn(agent, ['Asia/Tokyo'])

  const value = await status(agent)
  assert.ok(value.message.includes('last heartbeat: 2026-12-17 21:40:38 +09:00 (Asia/Tokyo) (3 total).'), value.message)
  assert.ok(value.message.includes('started 2026-12-17 21:40:38 +09:00 (Asia/Tokyo)'), value.message)
  assert.equal(value.message.includes('-05:00 (America/New_York)'), false)
})

test('missing, mixed, or invalid clientTimeZone falls back to the configured zone', async () => {
  const { agent } = await getSharedFixture()

  appendClientTurn(agent, [undefined])
  let value = await status(agent)
  assert.ok(value.message.includes('started 2026-12-17 07:40:38 -05:00 (America/New_York)'), value.message)

  appendClientTurn(agent, ['Asia/Tokyo', 'Europe/Berlin'])
  value = await status(agent)
  assert.ok(value.message.includes('started 2026-12-17 07:40:38 -05:00 (America/New_York)'), value.message)

  appendClientTurn(agent, ['Not/AZone'])
  value = await status(agent)
  assert.ok(value.message.includes('started 2026-12-17 07:40:38 -05:00 (America/New_York)'), value.message)
  assert.equal(value.message.includes('+09:00'), false)
})
