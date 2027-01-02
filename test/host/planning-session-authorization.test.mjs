import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { callPanel, callTool } from './helpers/workspace-fixture.mjs'
import {
  CONTEXT_TOOL,
  REVIEW_TOOL,
  RUN_TOOL,
  TASK_TOOL,
  WORKER_TOOL,
  WORKSPACE_TOOL,
  ctx,
  createBoundWorkspaceWithRepos,
  errorCode,
  freshDir,
  grantModule,
  host,
  newAgent,
  registerAdapter,
  waitUntil,
  writeTicket,
} from './helpers/orchestrator-fixture.mjs'
import { emitText, runPlan, scriptedWorker, ticketBody } from './helpers/workspace-run-script.mjs'

let controllerId
let orchestratorCalls = 0
const worker = scriptedWorker()

/** Execute a tool without the shared fixture's worker-setup shortcut. */
async function rawCallTool(agent, name, args) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: `raw-${Math.random().toString(36).slice(2)}`, name, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
    agent,
  })
  const result = batch.results[0].result
  return { result, text: result.content.map(block => block.text ?? '').join(''), isError: result.isError }
}

function installDirector() {
  registerAdapter('harness-fake', {
    worker,
    main: async function* () {
      yield* emitText('acknowledged')
    },
    orchestrator: async function* () {
      orchestratorCalls += 1
      yield* emitText('orchestrator acknowledged')
    },
  })
}

async function ensureController() {
  if (controllerId !== undefined) return ctx.agents.get(controllerId)
  const anchor = await newAgent('auth-controller-anchor', await freshDir('auth-anchor'), 'harness-fake')
  const created = await callPanel(ctx, anchor, { action: 'controller-session' })
  assert.equal(created.ok, true, created.text)
  controllerId = created.value.sessionId
  const controller = ctx.agents.get(controllerId)
  assert.ok(controller, 'the controller Session exists')
  await waitUntil(() => controller.status === 'idle', 'the controller to finish its briefing')
  await controller.whenIdle()
  return controller
}

async function grantAllAuthority() {
  const { PortfolioRunAuthorityStore, grantPortfolioRunAuthority } = await import(
    pathToFileURL(join(host.workspace, 'lib', 'portfolio-run-authority.js')).href
  )
  await new PortfolioRunAuthorityStore().run(async (state) => {
    grantPortfolioRunAuthority(state, { scope: { kind: 'all' }, grantedBy: 'human:test' })
  })
}

async function seedReadyFeature(workspace, feature) {
  await mkdir(join(workspace, '.scratch', feature, 'issues'), { recursive: true })
  await writeFile(join(workspace, '.scratch', feature, 'spec.md'), `# ${feature} spec\n\nBuild the widget.\n`, 'utf8')
  await writeTicket(workspace, feature, '01-build-widget.md', ticketBody('01', 'Build widget'))
}

test('a Domain Lead cannot authorize a run or dispatch Workers, while its definition and observation tools still work', async () => {
  installDirector()
  const { workspace, agent } = await createBoundWorkspaceWithRepos('planning-auth', ['repo-a'], 'harness-fake')
  await seedReadyFeature(workspace, 'demo')
  const visiblePluginTools = ctx.tools.getAll(agent)
    .map(tool => tool.name)
    .filter(name => name.startsWith('superagent_'))
  for (const forbidden of [RUN_TOOL, WORKER_TOOL, 'superagent_portfolio']) {
    assert.equal(visiblePluginTools.includes(forbidden), false, `the Domain Lead tool list hides ${forbidden}`)
  }

  const delegate = await rawCallTool(agent, RUN_TOOL, {
    action: 'delegate',
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(delegate.isError, true, 'a Domain Lead cannot delegate a run')
  assert.equal(errorCode(delegate), 'DOMAIN_LEAD_TOOL_NOT_ALLOWED')
  assert.match(delegate.text, /Workspace Domain Lead/i)

  const issue = await rawCallTool(agent, RUN_TOOL, { action: 'issue', feature: 'demo' })
  assert.equal(issue.isError, true, 'a Domain Lead cannot issue a run grant')
  assert.equal(errorCode(issue), 'DOMAIN_LEAD_TOOL_NOT_ALLOWED')

  const start = await rawCallTool(agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId: 'not-a-grant',
    plan: [],
  })
  assert.equal(start.isError, true, 'a Domain Lead cannot start a run, even with a grant id')
  assert.equal(errorCode(start), 'DOMAIN_LEAD_TOOL_NOT_ALLOWED')

  const dispatched = await rawCallTool(agent, WORKER_TOOL, {
    ...runPlan('demo', '01'),
    feature: 'demo',
  })
  assert.equal(dispatched.isError, true, 'a Domain Lead cannot call superagent_worker')
  assert.equal(errorCode(dispatched), 'DOMAIN_LEAD_TOOL_NOT_ALLOWED')
  assert.match(dispatched.text, /Workspace Domain Lead/i)

  const grants = await new grantModule.RunGrantStore().read()
  assert.equal(Object.keys(grants.grants).length, 0, 'the refused calls produced no run grant')

  // Definition authority stays: Context authority is still writable.
  const context = await callTool(ctx, agent, CONTEXT_TOOL, {
    id: 'ctx-2026-12-18-001',
    date: '2026-12-18',
    author: 'user',
    origin: 'human-confirmed',
    status: 'confirmed',
    scope: [{ kind: 'repo', value: 'repo-a' }],
    statement: 'The Domain Lead still owns Context authority.',
  })
  assert.equal(context.isError, false, context.text)

  // Observation stays: status, ticket listing and the review status.
  const status = await callTool(ctx, agent, 'superagent_status', { feature: 'demo' })
  assert.equal(status.isError, false, status.text)
  assert.equal(status.result.value.feature, 'demo')

  const list = await callTool(ctx, agent, TASK_TOOL, { action: 'list', feature: 'demo' })
  assert.equal(list.isError, false, list.text)

  const review = await callTool(ctx, agent, REVIEW_TOOL, { action: 'status', feature: 'demo' })
  assert.equal(review.isError, false, review.text)

  const listed = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'list' })
  assert.equal(listed.isError, false, listed.text)
  assert.equal(
    listed.result.value.workspaces.some(row => row.planningSessionId === String(agent.id)),
    true,
    'the Workspace record still names the Domain Lead under the new field',
  )
})

test('the Portfolio Controller can still delegate and spawn a run orchestrator', async () => {
  const controller = await ensureController()
  const { workspace } = await createBoundWorkspaceWithRepos('controller-auth', ['repo-a'], 'harness-fake')
  await seedReadyFeature(workspace, 'demo')
  await grantAllAuthority()

  const started = []
  const release = ctx.on('subagent/start', info => { started.push(info) }, { global: true })
  let delegated
  try {
    delegated = await callTool(ctx, controller, 'superagent_portfolio', {
      action: 'delegate',
      workspace,
      feature: 'demo',
      plan: [runPlan('demo', '01')],
    })
  } finally {
    release()
  }
  assert.equal(delegated.isError, false, delegated.text)
  const value = delegated.result.value
  assert.equal(value.status, 'delegated')
  assert.equal(value.workspace, workspace)
  assert.equal(value.authorizedBy, String(controller.id), 'the controller authorizes the run')
  assert.notEqual(value.orchestrator, String(controller.id), 'the run orchestrator is a separate child Session')

  const grant = (await new grantModule.RunGrantStore().read()).grants[value.grantId]
  assert.equal(grant?.authorizedBy, String(controller.id))
  assert.equal(grant?.orchestrator, value.orchestrator)

  await waitUntil(() => orchestratorCalls > 0, 'the delegated orchestrator Session to receive its prompt')
  assert.ok(
    started.some(info => String(info.parentSessionId ?? info.parent ?? '') === String(controller.id)),
    'the spawn parent is the Portfolio Controller',
  )
})
