import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool, createWorkbenchWorkspace } from './helpers/workspace-fixture.mjs'
import { ensureTestController, writeTestSpec } from './helpers/test-controller.mjs'
import { emitText, runPlan, ticketBody } from './helpers/workspace-run-script.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const TASK_TOOL = 'superagent_task'
const RUN_TOOL = 'superagent_run'

let host
let ctx
let LlmAdapter
let orchestratorModule
let grantModule
const handles = []
const disposers = []
let adapterCounter = 0

before(async () => {
  // No subagent config patch: the Host default maxDepth is 1.
  host = await openRealHost()
  ctx = host.ctx
  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  ;({ LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  ))
  orchestratorModule = await import(pathToFileURL(join(host.workspace, 'lib', 'orchestrator.js')).href)
  grantModule = await import(pathToFileURL(join(host.workspace, 'lib', 'run-grant.js')).href)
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
  return `orchestrator-depth-${label}-${adapterCounter}`
}

function registerPlainAdapter(provider) {
  class ScriptedAdapter extends LlmAdapter {
    async *stream() {
      yield* emitText('acknowledged')
    }
  }
  disposers.push(ctx.llm.registerAdapter([provider], new ScriptedAdapter()))
}

async function followupUser(agent, text, skillName = 'workspace-run') {
  agent.followup({
    id: `user-${Math.random().toString(36).slice(2)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
  await agent.whenIdle()
  assert.ok(
    agent.session.snapshotEvents().some(event => event.type === 'user/message'
      && event.data.source?.kind === 'skill-invocation'
      && event.data.source?.name === skillName),
    `the real Host injected the ${skillName} skill instructions for the user message`,
  )
}

function errorCode(result) {
  return result.result.error?.info?.code
    ?? /\[([a-z-]+)\]\s*$/u.exec(result.text)?.[1]
}

test('delegating with the default subagent.maxDepth 1 yields a readable depth error, not a silent failure', async () => {
  const provider = nextProvider('default-depth')
  registerPlainAdapter(provider)

  const base = await mkdtemp(join(host.home, 'orch-depth-'))
  const workspace = join(base, 'workspace')
  await createWorkbenchWorkspace(workspace, {
    title: 'orchestrator depth workbench',
    repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: 'feature/orch-depth' }],
  })
  const handle = await ctx.agents.create({
    sessionId: 'orch-depth-main',
    meta: { cwd: base },
    agentOptions: { provider, model: 'fake-model' },
  })
  handles.push(handle)
  const agent = handle.agent
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)

  const issues = join(workspace, '.scratch', 'demo', 'issues')
  await mkdir(issues, { recursive: true })
  const ticketPath = join(issues, '01-build-widget.md')
  await writeFile(ticketPath, ticketBody('01', 'Build widget'), 'utf8')
  await writeTestSpec(await realpath(workspace), 'demo')
  const ticketBefore = await readFile(ticketPath, 'utf8')
  await followupUser(agent, '/workspace-run')

  const controller = await ensureTestController(ctx, host, provider)
  const started = []
  const release = ctx.on('subagent/start', info => { started.push(info) }, { global: true })
  let denied
  try {
    denied = await callTool(ctx, controller, 'superagent_portfolio', {
      action: 'delegate',
      workspace: await realpath(workspace),
      feature: 'demo',
      plan: [runPlan('demo', '01')],
    })
  } finally {
    release()
  }
  assert.equal(denied.isError, true, 'delegation is refused when the depth budget is too small')
  assert.equal(errorCode(denied), 'subagent-depth-insufficient')
  assert.match(denied.text, /subagent\.maxDepth/u)
  assert.match(denied.text, /at least 2|>= 2|at least 2/iu)
  assert.match(denied.text, /maxDepth is 1/u)
  assert.equal(started.length, 0, 'no orchestrator or Worker subagent is started')
  assert.equal(await readFile(ticketPath, 'utf8'), ticketBefore, 'the ticket is untouched')
  const grants = await new grantModule.RunGrantStore().read()
  assert.equal(
    Object.keys(grants.grants).length,
    0,
    'no run grant is issued when the depth prerequisite is missing',
  )

  const needYou = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  const row = needYou.result.value.tasks.find(task => task.id === 'orchestrator-failure:demo')
  assert.ok(row, 'the failed delegation is a derived need-you row')
  assert.match(row.title, /subagent\.maxDepth/u)
  assert.match(row.title, /Re-authorize or retry/u)

  const failures = await orchestratorModule.readOrchestratorFailures(await realpath(workspace))
  assert.equal(failures.length, 1)
  assert.equal(failures[0].kind, 'launch-failed')
})
