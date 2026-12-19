import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool, createWorkbenchWorkspace } from './helpers/workspace-fixture.mjs'
import { enableTestOrchestratorRole, provisionTestOrchestrator } from './helpers/test-orchestrator-grant.mjs'
import {
  deferred,
  emitText,
  runPlan,
  scriptedWorker,
  ticketBody,
  waitFor,
} from './helpers/workspace-run-script.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const RUN_TOOL = 'superagent_run'

let host
let ctx
let LlmAdapter
let grantModule
let runModule
const handles = []
const disposers = []
let adapterCounter = 0

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  ;({ LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  ))
  grantModule = await import(pathToFileURL(join(host.workspace, 'lib', 'run-grant.js')).href)
  runModule = await import(pathToFileURL(join(host.workspace, 'lib', 'workspace-run.js')).href)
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

function nextProvider(label) {
  adapterCounter += 1
  return `grant-${label}-${adapterCounter}`
}

function registerAdapter(provider, handler) {
  class ScriptedAdapter extends LlmAdapter {
    async *stream(options) {
      yield* handler(options)
    }
  }
  const dispose = ctx.llm.registerAdapter([provider], new ScriptedAdapter())
  disposers.push(dispose)
}

function registerPlainAdapter(provider) {
  registerAdapter(provider, async function* () {
    yield* emitText('acknowledged')
  })
}

async function createBoundWorkspace(label, provider) {
  const base = await mkdtemp(join(host.home, `${label}-`))
  const workspace = join(base, 'workspace')
  await createWorkbenchWorkspace(workspace, {
    title: `${label} workbench`,
    repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: `feature/${label}` }],
  })
  const handle = await ctx.agents.create({
    sessionId: `${label}-main`,
    meta: { cwd: base },
    agentOptions: { provider, model: 'fake-model' },
  })
  handles.push(handle)
  const agent = handle.agent
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  return { workspace: await realpath(workspace), agent }
}

async function addFeature(workspace, feature) {
  await mkdir(join(workspace, '.scratch', feature, 'issues'), { recursive: true })
}

async function writeTicket(workspace, feature, fileName, content) {
  const directory = join(workspace, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, fileName), content, 'utf8')
}

async function followupUser(agent) {
  agent.followup({
    id: `user-${Math.random().toString(36).slice(2)}`,
    role: 'user',
    content: [{ type: 'text', text: '/workspace-run' }],
    source: { kind: 'user' },
  })
  await agent.whenIdle()
  assert.ok(
    agent.session.snapshotEvents().some(event => event.type === 'user/message'
      && event.data.source?.kind === 'skill-invocation'
      && event.data.source?.name === 'workspace-run'),
    'the real Host injected the workspace-run skill instructions for the user message',
  )
}

async function issueGrant(agent, feature, orchestrator) {
  const provisioned = await provisionTestOrchestrator(agent, feature, [], orchestrator)
  const grant = provisioned.grant
  return {
    grantId: grant.id,
    action: 'issue',
    feature: grant.feature,
    workspace: grant.workspace,
    authorizedBy: grant.authorizedBy,
    ...(grant.orchestrator === undefined ? {} : { orchestrator: grant.orchestrator }),
    issuedAt: grant.issuedAt,
    expiresAt: grant.expiresAt,
    status: grant.status,
  }
}

function errorCode(result) {
  return result.result.error?.info?.code
    ?? /\[([a-z-]+)\]\s*$/u.exec(result.text)?.[1]
}

test('a human invocation issues one durable grant and the run terminal state revokes it', async () => {
  const provider = nextProvider('lifecycle')
  registerPlainAdapter(provider)
  const { workspace, agent } = await createBoundWorkspace('grant-lifecycle', provider)
  await addFeature(workspace, 'demo')

  await followupUser(agent)
  await enableTestOrchestratorRole(agent)
  const denied = await callTool(ctx, agent, RUN_TOOL, { action: 'start', feature: 'demo', plan: [] })
  assert.equal(denied.isError, true, 'no grant means no run')
  assert.equal(errorCode(denied), 'grant-missing')
  assert.match(denied.text, /grant-missing|requires the id of a run grant/i)

  const issued = await issueGrant(agent, 'demo')
  assert.equal(issued.action, 'issue')
  assert.equal(issued.feature, 'demo')
  assert.equal(issued.workspace, workspace)
  assert.equal(issued.authorizedBy, String(agent.id))
  assert.equal(issued.status, 'issued')
  assert.equal(Date.parse(issued.expiresAt) - Date.parse(issued.issuedAt), 24 * 60 * 60 * 1000)

  const { RunGrantStore, runGrantStatePath } = grantModule
  const grantStore = new RunGrantStore()
  const state = await grantStore.read()
  const record = state.grants[issued.grantId]
  assert.ok(record, 'the issued grant is stored under the plugin data directory')
  assert.equal(record.workspace, workspace)
  assert.equal(record.feature, 'demo')
  assert.equal(record.authorizedBy, String(agent.id))
  assert.equal(record.status, 'issued')
  assert.equal(record.issuedAt, issued.issuedAt)
  assert.equal(record.expiresAt, issued.expiresAt)
  assert.equal(record.orchestrator, String(agent.id), 'the provisioned test grant is bound to its orchestrator Session')
  const raw = JSON.parse(await readFile(runGrantStatePath(), 'utf8'))
  assert.equal(raw.version, 1)
  assert.equal(raw.grants[issued.grantId].status, 'issued')
  assert.match(runGrantStatePath(), /dsh-superagent-workbench[\\/]run-grants\.json$/u)

  const started = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId: issued.grantId,
    plan: [],
  })
  assert.equal(started.isError, false, started.text)
  assert.equal(started.result.value.status, 'completed')
  assert.equal(started.result.value.grantId, issued.grantId)

  const revoked = (await grantStore.read()).grants[issued.grantId]
  assert.equal(revoked?.status, 'revoked', 'reaching the terminal state revokes the grant')
  assert.equal(typeof revoked?.revokedAt, 'string')
  assert.equal(revoked?.revokedReason, 'completed')
  const runRecord = (await new runModule.WorkspaceRunStore().read())
    .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
  assert.equal(runRecord?.grantId, issued.grantId)
  assert.equal(runRecord?.status, 'completed')

  const reused = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId: issued.grantId,
    plan: [],
  })
  assert.equal(reused.isError, true, 'a revoked grant cannot start another run')
  assert.equal(errorCode(reused), 'grant-revoked')
  assert.match(reused.text, /revoked|terminal/i)

  const reissue = await callTool(ctx, agent, RUN_TOOL, { action: 'issue', feature: 'demo' })
  assert.equal(reissue.isError, true, 'a planning Session never issues a run grant')
  assert.equal(errorCode(reissue), 'controller-authorization-required')
  assert.match(reissue.text, /Portfolio Controller/i)
})

test('a second grant for the same feature is refused while a valid grant exists', async () => {
  const provider = nextProvider('duplicate')
  registerPlainAdapter(provider)
  const { workspace, agent } = await createBoundWorkspace('grant-duplicate', provider)
  await addFeature(workspace, 'demo')

  await followupUser(agent)
  const first = await issueGrant(agent, 'demo')
  await followupUser(agent)

  await assert.rejects(
    () => issueGrant(agent, 'demo'),
    /already has an active run grant|one valid grant/i,
    'only one valid grant per feature may exist',
  )

  const state = await new grantModule.RunGrantStore().read()
  const active = Object.values(state.grants)
    .filter(grant => grant.workspace === workspace && grant.feature === 'demo'
      && (grant.status === 'issued' || grant.status === 'started'))
  assert.equal(active.length, 1)
  assert.equal(active[0].id, first.grantId)

  const started = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId: first.grantId,
    plan: [],
  })
  assert.equal(started.isError, false, started.text)
  assert.equal(started.result.value.status, 'completed')

  // The refused duplicate issuance did not consume the newer invocation, so it
  // can still issue a fresh grant now that the previous one is revoked.
  const next = await issueGrant(agent, 'demo')
  assert.notEqual(next.grantId, first.grantId)
  assert.equal(next.status, 'issued')
})

test('an unstarted grant expires after 24 hours and requires a new human invocation', async () => {
  const provider = nextProvider('expiry')
  registerPlainAdapter(provider)
  const { workspace, agent } = await createBoundWorkspace('grant-expiry', provider)
  await addFeature(workspace, 'demo')

  await followupUser(agent)
  const issued = await issueGrant(agent, 'demo')
  const grantStore = new grantModule.RunGrantStore()
  await grantStore.run(async (state) => {
    state.grants[issued.grantId].expiresAt = new Date(Date.now() - 1_000).toISOString()
  })

  const expired = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId: issued.grantId,
    plan: [],
  })
  assert.equal(expired.isError, true, 'an expired unstarted grant cannot start a run')
  assert.equal(errorCode(expired), 'grant-expired')
  assert.match(expired.text, /expired/i)
  assert.equal((await grantStore.read()).grants[issued.grantId]?.status, 'expired')

  const reissue = await callTool(ctx, agent, RUN_TOOL, { action: 'issue', feature: 'demo' })
  assert.equal(reissue.isError, true, 'a planning Session never issues a run grant')
  assert.equal(errorCode(reissue), 'controller-authorization-required')

  await followupUser(agent)
  const next = await issueGrant(agent, 'demo')
  assert.notEqual(next.grantId, issued.grantId)
  const started = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId: next.grantId,
    plan: [],
  })
  assert.equal(started.isError, false, started.text)
  assert.equal(started.result.value.status, 'completed')
})

test('start rejects missing grants and workspace, feature or orchestrator mismatches', async () => {
  const provider = nextProvider('mismatch')
  registerPlainAdapter(provider)
  const { workspace, agent } = await createBoundWorkspace('grant-mismatch', provider)
  for (const feature of ['demo', 'alpha', 'beta', 'gamma']) await addFeature(workspace, feature)

  await followupUser(agent)
  await enableTestOrchestratorRole(agent)
  const missing = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId: 'not-a-grant',
    plan: [],
  })
  assert.equal(missing.isError, true)
  assert.equal(errorCode(missing), 'grant-missing')
  assert.match(missing.text, /does not exist|grant/i)

  const demo = await issueGrant(agent, 'demo')
  const featureMismatch = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'alpha',
    grantId: demo.grantId,
    plan: [],
  })
  assert.equal(featureMismatch.isError, true, 'a grant for one feature cannot start another feature')
  assert.equal(errorCode(featureMismatch), 'grant-mismatch')

  const otherProvider = nextProvider('mismatch-other')
  registerPlainAdapter(otherProvider)
  const other = await createBoundWorkspace('grant-mismatch-other', otherProvider)
  await addFeature(other.workspace, 'demo')
  await followupUser(other.agent)
  const otherGrant = await issueGrant(other.agent, 'demo')
  const workspaceMismatch = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId: otherGrant.grantId,
    plan: [],
  })
  assert.equal(workspaceMismatch.isError, true, 'a grant for another Workspace cannot start this one')
  assert.equal(errorCode(workspaceMismatch), 'grant-mismatch')

  await followupUser(agent)
  const boundWrong = await issueGrant(agent, 'alpha', 'some-other-session')
  const orchestratorMismatch = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'alpha',
    grantId: boundWrong.grantId,
    plan: [],
  })
  assert.equal(orchestratorMismatch.isError, true, 'a bound orchestrator Session must match')
  assert.equal(errorCode(orchestratorMismatch), 'grant-mismatch')

  await followupUser(agent)
  const boundRight = await issueGrant(agent, 'beta', String(agent.id))
  assert.equal(boundRight.orchestrator, String(agent.id))
  const orchestratorMatch = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'beta',
    grantId: boundRight.grantId,
    plan: [],
  })
  assert.equal(orchestratorMatch.isError, false, orchestratorMatch.text)
  assert.equal(orchestratorMatch.result.value.status, 'completed')
})

test('a started run is unaffected when its grant expiry passes, and is revoked only at the terminal state', async () => {
  const provider = nextProvider('started-expiry')
  const gate = deferred()
  let workerStarted = false
  const worker = scriptedWorker({
    'demo/01': {
      gates: [gate.promise],
      onStart() {
        workerStarted = true
      },
    },
  })
  registerAdapter(provider, async function* (options) {
    if (options.tools?.some(tool => tool.name === 'structured_output')) {
      yield* worker(options)
      return
    }
    yield* emitText('acknowledged')
  })
  const { workspace, agent } = await createBoundWorkspace('grant-started-expiry', provider)
  await writeTicket(workspace, 'demo', '01-gated.md', ticketBody('01', 'Gated'))

  await followupUser(agent)
  const issued = await issueGrant(agent, 'demo')
  const starting = callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId: issued.grantId,
    plan: [runPlan('demo', '01')],
  })
  await waitFor(() => workerStarted, 'the gated Worker')
  const grantStore = new grantModule.RunGrantStore()
  assert.equal(
    (await grantStore.read()).grants[issued.grantId]?.status,
    'started',
    'the grant moved to started before the Worker finished',
  )

  await grantStore.run(async (state) => {
    state.grants[issued.grantId].expiresAt = new Date(Date.now() - 1_000).toISOString()
  })
  gate.resolve()
  const settled = await starting
  assert.equal(settled.isError, false, settled.text)
  assert.equal(settled.result.value.status, 'completed', 'expiry did not stop a started run')

  const grant = (await grantStore.read()).grants[issued.grantId]
  assert.equal(grant?.status, 'revoked')
  assert.equal(grant?.expiredAt, undefined, 'expiry never reclassified the started grant')
})
