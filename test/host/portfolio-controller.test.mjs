import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  callPanel,
  callTool,
  createWorkbenchWorkspace,
  runGit,
} from './helpers/workspace-fixture.mjs'
import { enableTestOrchestratorRole } from './helpers/test-orchestrator-grant.mjs'
import {
  lastUserNotificationCard, latestNotificationGrantId,
  integrationWakeGrantId, integrationWakeMessagesOf, notificationCardOf, notificationCardsOf,
  emitText,
  emitToolCall,
  runPlan,
  scriptedWorker,
  ticketBody,
} from './helpers/workspace-run-script.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const TASK_TOOL = 'superagent_task'
const CONTEXT_TOOL = 'superagent_context'
const RUN_TOOL = 'superagent_run'
const REVIEW_TOOL = 'superagent_review'
const PORTFOLIO_TOOL = 'superagent_portfolio'
const WORKER_TOOL = 'superagent_worker'

let host
let ctx
let LlmAdapter
let controllerModule
let runGrantModule
let controllerSessionId
const handles = []
const disposers = []

let orchestratorStep = 0
const reviewedGrants = new Set()
let handledWakes = 0
let worker
let controllerPrompts = 0

function messageText(options) {
  return (options.messages ?? []).map((message) => {
    if (typeof message.content === 'string') return message.content
    if (!Array.isArray(message.content)) return ''
    return message.content
      .filter(block => block?.type === 'text')
      .map(block => block.text)
      .join('')
  }).join('\n')
}

function wakeMessagesOf(options) {
  return integrationWakeMessagesOf(options)
}

function errorCode(result) {
  return result.result.error?.info?.code
    ?? /\[([a-z-]+)\]\s*$/u.exec(result.text)?.[1]
}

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

async function waitUntil(predicate, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

async function createBoundWorkspace(label) {
  const base = await freshDir(label)
  const workspace = join(base, 'workspace')
  const repos = [{
    slot: 'repo-a',
    main: join(base, 'repo-a-main'),
    branch: `feature/${label}`,
  }]
  await createWorkbenchWorkspace(workspace, { title: `${label} workbench`, repos })
  const agent = await newAgent(`${label}-main`, base)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  const { realpath } = await import('node:fs/promises')
  return { base, workspace: await realpath(workspace), agent }
}

async function writeTicket(workspace, feature, fileName, content = ticketBody('01', 'Build widget')) {
  const directory = join(workspace, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  const path = join(directory, fileName)
  await writeFile(path, content, 'utf8')
  return path
}

async function writeSpec(workspace, feature) {
  const directory = join(workspace, '.scratch', feature)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'spec.md'), `# ${feature} spec\n\nBuild the widget.\n`, 'utf8')
}

async function invokeWorkspaceBatch(agent, text = '/workspace-dispatch') {
  agent.followup({
    id: `workspace-dispatch-${Math.random().toString(36).slice(2)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
  await agent.whenIdle()
  const events = agent.session.snapshotEvents()
  assert.ok(
    events.some(event => event.type === 'user/message'
      && event.data.source?.kind === 'skill-invocation'
      && event.data.source?.name === 'workspace-dispatch'),
    'the real Host injected the workspace-dispatch skill instructions for the user message',
  )
}

async function ensureController() {
  if (controllerSessionId !== undefined) return ctx.agents.get(controllerSessionId)
  const anchorBase = await freshDir('controller-anchor')
  const anchor = await newAgent('controller-anchor-main', anchorBase)
  const first = await callPanel(ctx, anchor, { action: 'controller-session' })
  assert.equal(first.ok, true, first.text)
  controllerSessionId = first.value.sessionId
  await waitIdle(ctx.agents.get(controllerSessionId))
  return ctx.agents.get(controllerSessionId)
}

before(async () => {
  host = await openRealHost({
    extraPatch: `- id: subagent
  config:
    maxDepth: 2
`,
  })
  ctx = host.ctx
  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  ;({ LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  ))
  controllerModule = await import(pathToFileURL(join(host.workspace, 'lib', 'portfolio-controller.js')).href)
  runGrantModule = await import(pathToFileURL(join(host.workspace, 'lib', 'run-grant.js')).href)
  worker = scriptedWorker({ 'demo/01': {} })

  class ScriptedAdapter extends LlmAdapter {
    async *stream(options) {
      if (options.purpose === 'session-title') {
        yield* emitText('title')
        return
      }
      const toolNames = (options.tools ?? []).map(tool => tool.name)
      const text = messageText(options)
      if (/# Task Packet \S+ — /u.test(messageText(options))) {
        yield* worker(options)
        return
      }
      if (text.includes('Superagent Run Orchestrator')) {
        if (lastUserNotificationCard(options)?.k === 'orchestrator-review') {
          const grantId = latestNotificationGrantId(options)
            ?? /run grant ([A-Za-z0-9-]+)/u.exec(text)?.[1]
          if (grantId !== undefined && !reviewedGrants.has(grantId)) {
            reviewedGrants.add(grantId)
            const feature = /Superagent feature "([^"]+)"/u.exec(text)?.[1]
            assert.ok(feature, 'the orchestrator prompt names the feature')
            yield* emitToolCall(REVIEW_TOOL, {
              action: 'record',
              feature,
              reviewer: 'orchestrator-review',
              verdict: 'pass',
              summary: 'The orchestrator reviewed the completed Task set against the spec.',
            })
            return
          }
          yield* emitText('orchestrator recorded the overall review')
          return
        }
        const wakes = wakeMessagesOf(options)
        if (wakes.length > handledWakes) {
          // An integration queue result wakes the suspended orchestrator to
          // call superagent_run start again under the SAME grant.
          handledWakes = wakes.length
          const wakeGrantId = integrationWakeGrantId(wakes.at(-1))
          assert.ok(wakeGrantId, 'the Host wake message names the same run grant')
          yield* emitToolCall(RUN_TOOL, { action: 'start', grantId: wakeGrantId })
          return
        }
        if (orchestratorStep === 0) {
          orchestratorStep = 1
          const grantId = latestNotificationGrantId(options) ?? /run grant ([A-Za-z0-9-]+)/u.exec(text)?.[1]
          assert.ok(grantId, 'the orchestrator prompt names its grant')
          yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
          return
        }
        orchestratorStep += 1
        yield* emitText('orchestrator finished')
        return
      }
      if (text.includes('Superagent Portfolio Controller')) {
        controllerPrompts += 1
        yield* emitText('Portfolio Controller ready.')
        return
      }
      yield* emitText('acknowledged')
    }
  }
  const dispose = ctx.llm.registerAdapter(['harness-fake'], new ScriptedAdapter())
  disposers.push(dispose)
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

test('the panel entry ensures one persistent Portfolio Controller Session that is not bound to any Workspace', async () => {
  const base = await freshDir('controller-identity')
  const anchor = await newAgent('controller-identity-anchor', base)

  const first = await callPanel(ctx, anchor, { action: 'controller-session' })
  assert.equal(first.ok, true, first.text)
  assert.equal(first.value.created, true)
  assert.equal(first.value.workspaceBound, false)
  assert.equal(first.value.name, 'portfolio-controller')
  assert.equal(typeof first.value.sessionId, 'string')
  assert.ok(first.value.sessionId.length > 0)
  const sessionId = first.value.sessionId
  controllerSessionId = sessionId
  await waitIdle(ctx.agents.get(sessionId))
  assert.equal(controllerPrompts, 1, 'the controller receives its briefing once')

  const second = await callPanel(ctx, anchor, { action: 'controller-session' })
  assert.equal(second.ok, true, second.text)
  assert.equal(second.value.sessionId, sessionId, 'one controller Session per installation/profile')
  assert.equal(second.value.created, false)
  assert.equal(controllerPrompts, 1, 'the controller is not prompted twice')

  const workspaceStatePath = join(host.home, 'data', 'dsh-superagent-workbench', 'portfolio-controller.json')
  const stored = JSON.parse(await readFile(workspaceStatePath, 'utf8'))
  assert.equal(stored.version, 1)
  assert.equal(stored.controller.sessionId, sessionId)
  assert.ok(stored.controller.promptedAt)

  const listed = await ctx.sessionController.list({}, new AbortController().signal)
  const matches = listed.items.filter(row => String(row.sessionId) === sessionId)
  assert.equal(matches.length, 1, 'exactly one persisted controller Session')

  // The controller is a normal Session, not a Workspace Domain Lead and not a subagent.
  const controllerSession = await ctx.sessionQuery.readSession(sessionId)
  assert.notEqual(controllerSession.session.origin, 'subagent')
  assert.equal(controllerModule.portfolioControllerScopes.has(sessionId), true)

  // Without a Workspace it is not a bound Domain Lead: its cwd is the plugin data directory.
  // A normal Domain Lead cannot use the controller tool.
  const denied = await callTool(ctx, anchor, PORTFOLIO_TOOL, { action: 'workspaces' })
  assert.equal(denied.isError, true)
  assert.match(denied.text, /ordinary unbound Session/i)
  assert.equal(errorCode(denied), 'ORDINARY_SESSION_PLUGIN_TOOL_FORBIDDEN')
})

test('the controller reads across Workspaces without a cwd binding and delegates one ticket with its own grant', async () => {
  const controller = await ensureController()
  assert.ok(controller, 'the controller Session is live')

  const first = await createBoundWorkspace('ctrl-first')
  const second = await createBoundWorkspace('ctrl-second')
  await writeSpec(second.workspace, 'demo')
  await writeTicket(second.workspace, 'demo', '01-build-widget.md')
  // A person-stage ticket in another Workspace makes the aggregate read meaningful.
  await writeTicket(
    first.workspace,
    'blocked-demo',
    '01-wait.md',
    '# 01: Waits for a person\n\n**What to build:** Wait for a person.\n\n**Blocked by:** None\n\n'
      + '**Status:** ready-for-agent\n\n**Execution:** blocked\n',
  )

  const workspaces = await callTool(ctx, controller, PORTFOLIO_TOOL, { action: 'workspaces' })
  assert.equal(workspaces.isError, false, workspaces.text)
  const roots = workspaces.result.value.workspaces.map(row => row.root)
  assert.ok(roots.includes(first.workspace))
  assert.ok(roots.includes(second.workspace))

  const needYou = await callTool(ctx, controller, PORTFOLIO_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  assert.ok(needYou.result.value.tasks.some(row => (
    row.workspace === first.workspace && row.feature === 'blocked-demo' && row.waitsFor === 'blocked'
  )), `the aggregate need_you read includes blocked-demo: ${needYou.text}`)
  const filtered = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'need_you',
    workspace: first.workspace,
  })
  assert.equal(filtered.isError, false, filtered.text)
  assert.ok(filtered.result.value.tasks.every(row => row.workspace === first.workspace))

  // Reading status needs no cwd binding either: name the Workspace root.
  const status = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'status',
    workspace: second.workspace,
  })
  assert.equal(status.isError, false, status.text)
  assert.deepEqual(
    status.result.value.runs.map(row => row.feature),
    ['demo'],
    'the controller reads the second Workspace run status without being bound to it',
  )

  // The controller cannot reach a Workspace by omitting the explicit root.
  const noRoot = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'status',
  })
  assert.equal(noRoot.isError, false, 'status without a workspace aggregates every Workspace')
  assert.ok(noRoot.result.value.runs.some(row => row.workspace === second.workspace))

  // A human /workspace-dispatch command authorizes the item; the controller then
  // delegates that one authorized item in the other Workspace.
  await invokeWorkspaceBatch(controller)
  const authorized = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_authorize',
    items: [{ workspace: second.workspace, feature: 'demo' }],
  })
  assert.equal(authorized.isError, false, authorized.text)
  const batchId = authorized.result.value.batch.id
  orchestratorStep = 0
  handledWakes = 0
  const delegated = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'delegate',
    batchId,
    workspace: second.workspace,
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(delegated.isError, false, delegated.text)
  const value = delegated.result.value
  assert.equal(value.workspace, second.workspace)
  assert.equal(value.feature, 'demo')
  assert.equal(value.authorizedBy, controllerSessionId)
  assert.ok(value.grantId)
  assert.ok(value.orchestrator)

  const grantState = await new runGrantModule.RunGrantStore().read()
  const grant = grantState.grants[value.grantId]
  assert.equal(grant.workspace, second.workspace, 'the grant carries the workspace root')
  assert.equal(grant.feature, 'demo')
  assert.equal(grant.authorizedBy, controllerSessionId, 'the grant is authorized by the controller')

  // The orchestrator starts and finishes the scheduled ticket in the other Workspace.
  await waitUntil(async () => {
    const current = await callTool(ctx, controller, PORTFOLIO_TOOL, {
      action: 'status',
      workspace: second.workspace,
      feature: 'demo',
    })
    return current.result.value.runs[0]?.status === 'completed'
  }, 'the controller-scheduled run to complete')

  await waitUntil(async () => {
    const ticket = await readFile(join(second.workspace, '.scratch', 'demo', 'issues', '01-build-widget.md'), 'utf8')
    return /\*\*Execution:\*\*\s*(done|review)/u.test(ticket)
  }, 'the scheduled ticket to record its execution')

  // The controller did not bind itself to the scheduled Workspace.
  const workspaceState = JSON.parse(await readFile(
    join(host.home, 'data', 'dsh-superagent-workbench', 'workspaces.json'),
    'utf8',
  ))
  for (const record of Object.values(workspaceState.workspaces)) {
    assert.notEqual(record.planningSessionId, controllerSessionId)
  }
})

test('a review-only feature is handed to the controller and delegated into a run that integrates it', async () => {
  const controller = await ensureController()
  const { workspace, agent: domainLead } = await createBoundWorkspace('ctrl-review-only')
  await writeSpec(workspace, 'demo')
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  const requirement = join(workspace, 'repo-a')
  const headBefore = runGit(['rev-parse', 'HEAD'], requirement).trim()

  // Produce a real reviewed ticket with valid Worker Report / commit evidence,
  // so this feature genuinely has no pending Task — the entry used to refuse it.
  await enableTestOrchestratorRole(domainLead)
  const created = await callTool(ctx, domainLead, TASK_TOOL, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/01',
    repos: ['repo-a'],
  })
  assert.equal(created.isError, false, created.text)
  const dispatched = await callTool(ctx, domainLead, WORKER_TOOL, { feature: 'demo', ...runPlan('demo', '01') })
  assert.equal(dispatched.isError, false, dispatched.text)
  assert.equal(dispatched.result.value.outcome, 'done')
  assert.match(await readFile(ticketPath, 'utf8'), /^\*\*Execution:\*\* review$/m)

  // The Domain Lead panel entry (run-requirement) now hands it over instead of
  // refusing it as "no ready Task".
  const handed = await callPanel(ctx, domainLead, { action: 'run-requirement', feature: 'demo' })
  assert.equal(handed.ok, true, handed.text)
  assert.equal(handed.value.status, 'handed-to-controller')
  assert.equal(handed.value.feature, 'demo')
  assert.equal(handed.value.workspace, workspace)

  // The controller's read-only status row names the integration trigger while
  // keeping the ready list pending-only.
  const statusBefore = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'status',
    workspace,
    feature: 'demo',
  })
  assert.equal(statusBefore.isError, false, statusBefore.text)
  assert.deepEqual(statusBefore.result.value.runs[0].ready, [])
  assert.deepEqual(statusBefore.result.value.runs[0].runTriggers, ['awaiting-integration'])
  assert.deepEqual(statusBefore.result.value.runs[0].planRequired, [])

  // The controller authorizes and delegates the review-only pair with an empty
  // plan: there is no pending Task Packet input to supply.
  await invokeWorkspaceBatch(controller)
  const authorized = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_authorize',
    items: [{ workspace, feature: 'demo' }],
  })
  assert.equal(authorized.isError, false, authorized.text)
  const batchId = authorized.result.value.batch.id
  orchestratorStep = 0
  handledWakes = 0
  const delegated = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'delegate',
    batchId,
    workspace,
    feature: 'demo',
    plan: [],
  })
  assert.equal(delegated.isError, false, delegated.text)
  assert.equal(delegated.result.value.workspace, workspace)
  assert.equal(delegated.result.value.feature, 'demo')
  assert.ok(delegated.result.value.grantId)

  // The delegated run integrates the reviewed ticket and reaches completion.
  await waitUntil(async () => {
    const current = await callTool(ctx, controller, PORTFOLIO_TOOL, {
      action: 'status',
      workspace,
      feature: 'demo',
    })
    return current.result.value.runs[0]?.status === 'completed'
  }, 'the review-only delegated run to complete', 30000)
  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  assert.match(ticket, /integration:demo\/01/u)
  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim() !== headBefore, true,
    'the reviewed Task was really merged into the requirement worktree')
  assert.equal(await readFile(join(requirement, 'src', 'task-01.ts'), 'utf8'), 'task demo/01 repo-a\n')
})

test('the controller schedules only: ticket, acceptance, Context, and permission tools are refused', async () => {
  const controller = await ensureController()
  const { workspace } = await createBoundWorkspace('ctrl-denied')
  await writeSpec(workspace, 'demo')
  await writeTicket(workspace, 'demo', '01-build-widget.md')
  const ticketPath = join(workspace, '.scratch', 'demo', 'issues', '01-build-widget.md')
  const ticketBefore = await readFile(ticketPath, 'utf8')

  // Creating a ticket is definition authority.
  const created = await callTool(ctx, controller, TASK_TOOL, {
    action: 'report_bug',
    feature: 'demo',
    title: 'The controller cannot create a ticket',
    phenomenon: 'p',
    reproduction: 'r',
    expected: 'e',
    actual: 'a',
  })
  assert.equal(created.isError, true)
  assert.equal(errorCode(created), 'PORTFOLIO_CONTROLLER_TOOL_NOT_ALLOWED')
  assert.match(created.text, /Portfolio Controller whitelist|schedules only/i)
  assert.equal(await readFile(ticketPath, 'utf8'), ticketBefore, 'no ticket was created or changed')

  // Changing acceptance / execution state is definition authority.
  const changed = await callTool(ctx, controller, TASK_TOOL, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/01',
    state: 'done',
  })
  assert.equal(changed.isError, true)
  assert.equal(errorCode(changed), 'PORTFOLIO_CONTROLLER_TOOL_NOT_ALLOWED')

  // Writing Context authority is refused.
  const context = await callTool(ctx, controller, CONTEXT_TOOL, {
    id: 'ctx-controller-escape',
    date: '2026-12-17',
    author: 'controller',
    origin: 'human-confirmed',
    status: 'confirmed',
    scope: [{ kind: 'doc', value: '.scratch/demo/spec.md' }],
    statement: 'A controller cannot write Context authority.',
  })
  assert.equal(context.isError, true)
  assert.equal(errorCode(context), 'PORTFOLIO_CONTROLLER_TOOL_NOT_ALLOWED')
  assert.match(context.text, /Context authority|schedules only/i)

  // A permission boundary change through the run/grant path is refused too.
  const run = await callTool(ctx, controller, RUN_TOOL, {
    action: 'delegate',
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(run.isError, true)
  assert.equal(errorCode(run), 'PORTFOLIO_CONTROLLER_TOOL_NOT_ALLOWED')

  // The Workspace entry tool is not a scheduling read for the controller.
  const workspaceTool = await callTool(ctx, controller, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(workspaceTool.isError, true)
  assert.equal(errorCode(workspaceTool), 'PORTFOLIO_CONTROLLER_TOOL_NOT_ALLOWED')

  // A delegate that names no explicit Workspace root is refused.
  const noRoot = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'delegate',
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(noRoot.isError, true)
  assert.match(noRoot.text, /workspace/i)

  // A delegate without a spec or a ready ticket is refused read-only.
  const missing = await createBoundWorkspace('ctrl-missing-spec')
  await writeTicket(missing.workspace, 'demo', '01-build-widget.md')
  const noSpec = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'delegate',
    workspace: missing.workspace,
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(noSpec.isError, true)
  assert.match(noSpec.text, /spec/i)
  assert.equal(missing.agent === controller, false, 'the controller never became the Workspace Domain Lead')
})

test('a needs-decision-only feature is refused as having no ready Task until the answer reopens it', async () => {
  const controller = await ensureController()
  const { workspace, agent: workspaceMain } = await createBoundWorkspace('ctrl-needs-decision')
  await writeSpec(workspace, 'demo')
  await writeTicket(
    workspace,
    'demo',
    '01-needs-answer.md',
    '# 01: Needs a human answer\n\n**What to build:** Finish the widget.\n\n**Docs domain:** tasks\n\n'
      + '**Blocked by:** None\n\n'
      + '**Status:** ready-for-agent\n\n**Execution:** needs-decision\n**Worker:** none\n'
      + '**Reports:** 1:needs-decision\n\n## Executions\n\n'
      + '<!-- Execution reports append below this line. -->\n\n### Execution 1\n\n'
      + '- **Status:** needs-decision\n- **Worker:** worker-7\n- **Summary:** Which path?\n',
  )

  // The controller's readiness gate reports the documented deadlock message.
  await invokeWorkspaceBatch(controller)
  const refused = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_authorize',
    items: [{ workspace, feature: 'demo' }],
  })
  assert.equal(refused.isError, true)
  // The refusal names the one shared reason and the next step, not a bare
  // "no ready Task".
  assert.match(refused.text, /no ticket can start now/)
  assert.match(refused.text, /finalise a draft|advance/)

  // The Workspace Domain Lead records the human answer and reopens the Task.
  const answered = await callTool(ctx, workspaceMain, TASK_TOOL, {
    action: 'answer',
    feature: 'demo',
    task: 'demo/01',
    answer: 'Write to .scratch/demo/output.json; keep the existing directory.',
  })
  assert.equal(answered.isError, false, answered.text)
  assert.equal(answered.result.value.task.execution, 'pending')
  assert.equal(answered.result.value.task.ready, true)

  // The same controller call now authorizes and schedules the reopened Task.
  await invokeWorkspaceBatch(controller)
  const authorized = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'batch_authorize',
    items: [{ workspace, feature: 'demo' }],
  })
  assert.equal(authorized.isError, false, authorized.text)
  assert.ok(
    authorized.result.value.batch.items.some(item => item.workspace === workspace && item.feature === 'demo'),
    'the reopened feature is authorized for scheduling',
  )
})

test('a delegate naming a dependency-cycle feature is refused with the full path and starts no run', async () => {
  const controller = await ensureController()
  const { workspace } = await createBoundWorkspace('ctrl-cycle')
  await writeSpec(workspace, 'demo')
  await writeTicket(workspace, 'demo', '01-first.md', ticketBody('01', 'First', '02'))
  await writeTicket(workspace, 'demo', '02-second.md', ticketBody('02', 'Second', '03'))
  await writeTicket(workspace, 'demo', '03-third.md', ticketBody('03', 'Third', '01'))

  const refused = await callTool(ctx, controller, PORTFOLIO_TOOL, {
    action: 'delegate',
    workspace,
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /dependency cycle/i)
  assert.match(refused.text, /01 → 02 → 03 → 01/u)
  assert.match(refused.text, /Blocked by/u)

  // Nothing was authorized: the controller's own status shows no run for the pair.
  const status = await callTool(ctx, controller, PORTFOLIO_TOOL, { action: 'status', workspace })
  assert.equal(status.isError, false, status.text)
  const row = status.result.value.runs.find(candidate => candidate.feature === 'demo')
  assert.ok(row, 'the pair is still listed by the controller status, with its verdict')
  assert.equal(row.status, 'idle', 'the refused delegate started no run')
  assert.deepEqual(row.ready, [])
  assert.equal(row.schedulability.reason, 'dependency-cycle')
  assert.equal(row.schedulability.problems[0].detail, '01 → 02 → 03 → 01')
})
