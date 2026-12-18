import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  callTool,
  createWorkbenchWorkspace,
  runGit,
} from './helpers/workspace-fixture.mjs'
import {
  deferred,
  emitStructured,
  emitText,
  emitToolCall,
  report,
  runPlan,
  scriptedWorker,
  ticketBody,
} from './helpers/workspace-run-script.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const TASK_TOOL = 'superagent_task'
const WORKER_TOOL = 'superagent_worker'
const RUN_TOOL = 'superagent_run'
const CONTEXT_TOOL = 'superagent_context'
const PACKET_TOOL = 'superagent_task_packet'
const REVIEW_TOOL = 'superagent_review'
const RECOVER_TOOL = 'superagent_recover'
const INIT_TOOL = 'superagent_init'
const BRIEF_TOOL = 'superagent_context_brief'

let host
let ctx
let LlmAdapter
let orchestratorModule
let grantModule
let runModule
const handles = []
const disposers = []
let adapterCounter = 0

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
  orchestratorModule = await import(pathToFileURL(join(host.workspace, 'lib', 'orchestrator.js')).href)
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

async function newAgent(sessionId, cwd, provider, model = 'fake-model') {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd },
    agentOptions: { provider, model },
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

async function createBoundWorkspaceWithRepos(label, slots = ['repo-a'], provider = 'harness-fake') {
  const base = await freshDir(label)
  const workspace = join(base, 'workspace')
  const repos = slots.map((slot, index) => ({
    slot,
    main: join(base, `${slot}-main`),
    branch: `feature/${label}-${index}`,
  }))
  await createWorkbenchWorkspace(workspace, {
    title: `${label} workbench`,
    repos,
  })
  const agent = await newAgent(`${label}-main`, base, provider)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  return { base, workspace: await realpath(workspace), repos, agent }
}

async function writeTicket(workspace, feature, fileName, content = ticketBody('01', 'Build widget')) {
  const directory = join(workspace, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  const path = join(directory, fileName)
  await writeFile(path, content, 'utf8')
  return path
}

function nextProvider(label) {
  adapterCounter += 1
  return `orchestrator-${label}-${adapterCounter}`
}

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
  return (options.messages ?? []).filter(message => message.role === 'user'
    && messageText({ messages: [message] }).includes('integration queue request'))
}

function lastMessageText(options) {
  const messages = options.messages ?? []
  return messages.length === 0 ? '' : messageText({ messages: [messages.at(-1)] })
}

/** Text of the latest tool result, even when a notice follows it. */
function lastToolMessageText(options) {
  const messages = options.messages ?? []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'tool') return messageText({ messages: [messages[index]] })
  }
  return ''
}

function registerAdapter(provider, director) {
  const mainCalls = []
  const orchestratorCalls = []
  class ScriptedAdapter extends LlmAdapter {
    async *stream(options) {
      if (options.purpose === 'session-title') {
        // The Host's auxiliary title call is not a Session task turn.
        yield* emitText('title')
        return
      }
      const toolNames = (options.tools ?? []).map(tool => tool.name)
      if (toolNames.includes('structured_output')) {
        if (messageText(options).includes('# Read-only auxiliary review') && typeof director.reviewer === 'function') {
          yield* director.reviewer(options)
          return
        }
        yield* director.worker(options)
        return
      }
      const text = messageText(options)
      if (text.includes('Superagent Run Orchestrator')) {
        orchestratorCalls.push(options)
        yield* director.orchestrator(options)
        return
      }
      mainCalls.push(options)
      yield* director.main(options)
    }
  }
  const dispose = ctx.llm.registerAdapter([provider], new ScriptedAdapter())
  disposers.push(dispose)
  return { mainCalls, orchestratorCalls }
}

async function followupUser(agent, text, skillName = 'workspace-run') {
  agent.followup({
    id: `user-${Math.random().toString(36).slice(2)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
  await agent.whenIdle()
  const events = agent.session.snapshotEvents()
  assert.ok(
    events.some(event => event.type === 'user/message'
      && event.data.source?.kind === 'skill-invocation'
      && event.data.source?.name === skillName),
    `the real Host injected the ${skillName} skill instructions for the user message`,
  )
}

async function chatUser(agent, text) {
  const before = agent.session.snapshotEvents().filter(event => event.type === 'assistant/message').length
  agent.followup({
    id: `user-${Math.random().toString(36).slice(2)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
  await agent.whenIdle()
  const after = agent.session.snapshotEvents().filter(event => event.type === 'assistant/message')
  assert.ok(after.length > before, 'the main Session produced another assistant message')
}

async function waitUntil(predicate, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

function errorCode(result) {
  return result.result.error?.info?.code
    ?? /\[([a-z-]+)\]\s*$/u.exec(result.text)?.[1]
}

test('delegate returns immediately with the orchestrator and grant identity; the main Session keeps chatting while the orchestrator runs the same loop and integrates', async () => {
  const provider = nextProvider('lifecycle')
  // The Worker's gate keeps the run in flight while the main Session chats.
  const workerGate = deferred()
  const gatedWorker = scriptedWorker({ 'demo/01': { gates: [workerGate.promise] } })
  let orchestratorStep = 0
  let handledWakes = 0
  let reviewRecorded = false
  const director = {
    worker: gatedWorker,
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      // The Host wakes the suspended orchestrator Session with a message when
      // an integration queue request finishes. The scripted model answers each
      // wake by calling superagent_run start again under the SAME grant.
      const wakeMessages = (options.messages ?? []).filter(message => message.role === 'user'
        && messageText({ messages: [message] }).includes('integration queue request'))
      if (wakeMessages.length > handledWakes) {
        handledWakes = wakeMessages.length
        const grantId = /"grantId": "([^"]+)"/u.exec(messageText({ messages: [wakeMessages.at(-1)] }))?.[1]
        assert.ok(grantId, 'the Host wake message names the same run grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (orchestratorStep === 0) {
        orchestratorStep = 1
        const grantId = /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
        assert.ok(grantId, 'the orchestrator prompt names its grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      // The Host refuses to complete a delegated run until the overall review
      // is recorded, so the orchestrator answers the Host prompt here.
      if (!reviewRecorded && lastToolMessageText(options).includes('waiting-review')) {
        reviewRecorded = true
        yield* emitToolCall(REVIEW_TOOL, {
          action: 'record',
          feature: 'demo',
          reviewer: 'orchestrator-review',
          verdict: 'pass',
          summary: 'The orchestrator reviewed the completed Task set against the spec.',
        })
        return
      }
      yield* emitText('orchestrator finished')
    },
  }
  const { mainCalls, orchestratorCalls } = registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-e2e', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  const requirement = join(workspace, 'repo-a')

  await followupUser(agent, '/workspace-run')
  assert.equal(mainCalls.length, 1)

  const plan = [runPlan('demo', '01')]
  const delegateStarted = Date.now()
  const delegated = await callTool(ctx, agent, RUN_TOOL, {
    action: 'delegate',
    feature: 'demo',
    plan,
  })
  const delegateElapsed = Date.now() - delegateStarted
  assert.equal(delegated.isError, false, delegated.text)
  const value = delegated.result.value
  assert.equal(value.action, 'delegate')
  assert.equal(value.status, 'delegated')
  assert.equal(value.workspace, workspace)
  assert.equal(value.feature, 'demo')
  assert.equal(value.authorizedBy, String(agent.id))
  assert.ok(value.orchestrator, 'the delegate result names the orchestrator Session')
  assert.notEqual(value.orchestrator, String(agent.id), 'the orchestrator is a separate Session')
  assert.equal(value.orchestratorName, orchestratorModule.orchestratorSessionName('demo', value.grantId))
  assert.ok(value.grantId, 'the delegate result names the grant')
  assert.ok(delegateElapsed < 3000, `delegate returns before the run finishes (${delegateElapsed}ms)`)

  const grant = (await new grantModule.RunGrantStore().read()).grants[value.grantId]
  assert.equal(grant?.orchestrator, value.orchestrator, 'the grant is bound to the orchestrator Session')
  assert.equal(grant?.authorizedBy, String(agent.id))

  // Every plugin tool plus the read-only tools is reachable through the same
  // Host adapter except that the worker is gated: the run cannot be finished.
  await waitUntil(() => orchestratorStep === 1, 'the orchestrator to call superagent_run')
  // Capture the live orchestrator now: once its activation settles the Host
  // removes the child Session from the agent registry, so a post-run lookup is
  // a race. The captured Session carries the identity facts asserted below.
  const orchestratorAgent = ctx.agents.get(value.orchestrator)
  assert.ok(orchestratorAgent, 'the orchestrator Session exists')
  // The orchestrator Session is cold-resumed by the Host wake message after a
  // suspension, so its live identity/policy facts are asserted while it is
  // still the exact live Agent (a later wake creates a new live Agent).
  assert.equal(ctx.subagents.namesOf(orchestratorAgent).self, value.orchestratorName)
  const visible = ctx.tools.getAll(orchestratorAgent).map(tool => tool.name)
  for (const allowed of ['read', 'glob', 'grep', RUN_TOOL, TASK_TOOL, PACKET_TOOL, WORKER_TOOL, REVIEW_TOOL]) {
    assert.ok(visible.includes(allowed), `orchestrator sees ${allowed}: ${visible.join(', ')}`)
  }
  for (const denied of [
    'write', 'edit', 'apply_patch', 'bash', 'subagent', 'skill',
    CONTEXT_TOOL, BRIEF_TOOL, RECOVER_TOOL, INIT_TOOL, WORKSPACE_TOOL,
  ]) {
    assert.equal(visible.includes(denied), false, `orchestrator does not see ${denied}`)
  }
  const ticketDuringRun = await readFile(ticketPath, 'utf8')
  assert.equal(ticketDuringRun.includes('**Execution:** done'), false)

  // The main Session is free: it can hold another human conversation while the
  // orchestrator's run is still waiting on its gated Worker.
  await chatUser(agent, 'what is the orchestrator doing?')
  assert.ok(mainCalls.length >= 2, 'the main Session answered while the run was still in flight')
  assert.equal(
    agent.session.snapshotEvents()
      .some(event => event.type === 'assistant/message'
        && JSON.stringify(event.data).includes('main acknowledged')),
    true,
    'the main Session kept chatting with the human',
  )

  workerGate.resolve()
  await waitUntil(async () => {
    const record = (await new runModule.WorkspaceRunStore().read())
      .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
    return record?.status === 'completed'
  }, 'the orchestrator run to complete')

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  assert.match(ticket, /^\*\*Reports:\*\* 1:done; 2:done; 3:done$/m)
  assert.equal(
    await readFile(join(requirement, 'src', 'task-01.ts'), 'utf8'),
    'task demo/01 repo-a\n',
    'the orchestrator run integrated the Worker branch through the same loop',
  )

  const record = (await new runModule.WorkspaceRunStore().read())
    .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
  assert.equal(record?.grantId, value.grantId)
  assert.equal(record?.mainSessionId, String(agent.id), 'the run still belongs to the authorizing main Session')
  assert.equal(record?.owner, value.orchestrator, 'the run state records the orchestrator as owner')
  assert.equal(record?.status, 'completed')
  // The run record is written just before finalize revokes the grant; wait
  // for that second write instead of racing it.
  let revoked
  await waitUntil(async () => {
    revoked = (await new grantModule.RunGrantStore().read()).grants[value.grantId]
    return revoked?.status === 'revoked'
  }, 'the terminal run to revoke the orchestrator grant')
  assert.equal(revoked?.status, 'revoked', 'the terminal run revokes the orchestrator grant')

  assert.equal(orchestratorAgent.session.header.origin, 'subagent')
  assert.equal(orchestratorAgent.session.header.parentSession, agent.id)
  assert.equal(orchestratorAgent.session.header.delegationDepth, 1)
  assert.equal(
    orchestratorAgent.session.header.agentPreset,
    agent.session.header.agentPreset,
    'the orchestrator joins the main Session preset generation',
  )
  assert.equal(orchestratorCalls.length >= 1, true)
  assert.equal(orchestratorCalls[0].provider, provider, 'the orchestrator inherits the main Session model route')
  assert.equal(orchestratorCalls[0].model, 'fake-model')

  // A successful run clears any orchestrator failure row for the feature.
  const needYou = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  assert.equal(
    needYou.result.value.tasks.some(task => String(task.id).startsWith('orchestrator-failure:')),
    false,
    'a healthy completed run leaves no orchestrator-failure row',
  )
})

test('a grant-bound orchestrator cannot create tickets, change acceptance or permissions, or claim Context authority', async (t) => {
  const provider = nextProvider('whitelist')
  const grants = []
  const orchestratorGate = deferred()
  t.after(() => orchestratorGate.resolve())
  const director = {
    worker: scriptedWorker(),
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* () {
      await orchestratorGate.promise
      yield* emitText('orchestrator waiting')
    },
  }
  registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-whitelist', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-build-widget.md')
  await followupUser(agent, '/workspace-run')

  const plan = [runPlan('demo', '01')]
  const delegated = await callTool(ctx, agent, RUN_TOOL, {
    action: 'delegate',
    feature: 'demo',
    plan,
  })
  assert.equal(delegated.isError, false, delegated.text)
  const value = delegated.result.value
  grants.push(value.grantId)
  const orchestratorAgent = ctx.agents.get(value.orchestrator)
  assert.ok(orchestratorAgent)

  // Ticket creation is definition authority: refused with a stable error.
  const ticketBefore = (await import('node:fs/promises')).readdir(join(workspace, '.scratch', 'demo', 'issues'))
  const created = await callTool(ctx, orchestratorAgent, TASK_TOOL, {
    action: 'report_bug',
    feature: 'demo',
    title: 'Orchestrator cannot create a ticket',
    phenomenon: 'p',
    reproduction: 'r',
    expected: 'e',
    actual: 'a',
    regressionOf: 'none',
  })
  assert.equal(created.isError, true)
  assert.equal(errorCode(created), 'ORCHESTRATOR_DEFINITION_FORBIDDEN')
  assert.match(created.text, /definition authority|main Session/i)
  assert.equal((await ticketBefore).length, 1, 'no ticket file was created')

  // Confirmed Context authority is never available to the orchestrator.
  const context = await callTool(ctx, orchestratorAgent, CONTEXT_TOOL, {
    id: 'ctx-orch-escape',
    date: '2026-12-17',
    author: 'orchestrator',
    origin: 'human-confirmed',
    status: 'confirmed',
    scope: [{ kind: 'repo', value: 'repo-a' }],
    statement: 'An orchestrator cannot write Context authority.',
  })
  assert.equal(context.isError, true)
  assert.equal(errorCode(context), 'ORCHESTRATOR_TOOL_NOT_ALLOWED')
  assert.match(context.text, /orchestrator whitelist|Context authority|main Session/i)

  // The orchestrator may inspect the overall review state, but it cannot close
  // external issues or turn findings into tickets through the review.
  const review = await callTool(ctx, orchestratorAgent, REVIEW_TOOL, { action: 'status', feature: 'demo' })
  assert.equal(review.isError, false, review.text)
  assert.equal(review.result.value.allDone, false)

  const reviewClose = await callTool(ctx, orchestratorAgent, REVIEW_TOOL, { action: 'close_issues', feature: 'demo' })
  assert.equal(reviewClose.isError, true)
  assert.equal(errorCode(reviewClose), 'ORCHESTRATOR_REVIEW_ACTION_FORBIDDEN')
  assert.match(reviewClose.text, /close_issues|external issue/i)

  const reviewFindingTasks = await callTool(ctx, orchestratorAgent, REVIEW_TOOL, {
    action: 'record',
    feature: 'demo',
    verdict: 'findings',
    summary: 'Follow-up needed.',
    findings: ['A finding.'],
    findingTasks: [{ title: 'A follow-up Task' }],
  })
  assert.equal(reviewFindingTasks.isError, true)
  assert.equal(errorCode(reviewFindingTasks), 'ORCHESTRATOR_DEFINITION_FORBIDDEN')
  assert.match(reviewFindingTasks.text, /findingTasks|definition authority/i)

  // The initialization and Workspace authority tools stay denied.
  for (const [name, args] of [
    [WORKSPACE_TOOL, { action: 'list' }],
    [INIT_TOOL, { action: 'status' }],
    [RECOVER_TOOL, { feature: 'demo' }],
    [BRIEF_TOOL, {}],
  ]) {
    const denied = await callTool(ctx, orchestratorAgent, name, args)
    assert.equal(denied.isError, true, `${name} is not in the orchestrator whitelist`)
    assert.equal(errorCode(denied), 'ORCHESTRATOR_TOOL_NOT_ALLOWED')
  }

  // The orchestrator cannot issue itself another grant.
  const issue = await callTool(ctx, orchestratorAgent, RUN_TOOL, { action: 'issue', feature: 'demo' })
  assert.equal(issue.isError, true)
  assert.equal(errorCode(issue), 'ORCHESTRATOR_RUN_ACTION_FORBIDDEN')
  assert.match(issue.text, /issue|authorize itself|main Session/i)

  // A changed acceptance criterion in a delegated packet is refused.
  const changed = await callTool(ctx, orchestratorAgent, WORKER_TOOL, {
    ...plan[0],
    feature: 'demo',
    acceptance: ['The header renders the blue widget.', 'The test command passes.', 'A changed acceptance'],
  })
  assert.equal(changed.isError, true)
  assert.equal(errorCode(changed), 'ORCHESTRATOR_DEFINITION_FORBIDDEN')
  assert.match(changed.text, /acceptance|delegated plan|definition/i)

  // Changing acceptance through a start plan is refused too.
  const changedStart = await callTool(ctx, orchestratorAgent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId: value.grantId,
    plan: [{ ...plan[0], acceptance: ['A changed acceptance'] }],
  })
  assert.equal(changedStart.isError, true)
  assert.equal(errorCode(changedStart), 'invalid-plan')
  assert.match(changedStart.text, /cannot change|delegated|acceptance/i)

  // The orchestrator still has read-only + scheduling authority.
  const status = await callTool(ctx, orchestratorAgent, RUN_TOOL, { action: 'status', feature: 'demo' })
  assert.equal(status.isError, false, status.text)
  const listed = await callTool(ctx, orchestratorAgent, TASK_TOOL, { action: 'list', feature: 'demo' })
  assert.equal(listed.isError, false, listed.text)
  assert.equal(listed.result.value.tasks[0].id, 'demo/01')

  orchestratorGate.resolve()
  await waitUntil(
    () => !orchestratorModule.orchestratorScopes.has(value.orchestrator),
    'the orchestrator to finish and release its role',
  )
})

test('the orchestrator performs the overall review after the run, refusing findingTasks and close_issues', async () => {
  const provider = nextProvider('review')
  let step = 0
  let handledWakes = 0
  const director = {
    worker: scriptedWorker(),
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      const wakes = wakeMessagesOf(options)
      if (wakes.length > handledWakes) {
        // A finished integration queue request wakes the suspended Session to
        // call superagent_run start again under the SAME grant.
        handledWakes = wakes.length
        const grantId = /"grantId": "([^"]+)"/u.exec(messageText({ messages: [wakes.at(-1)] }))?.[1]
        assert.ok(grantId, 'the Host wake message names the same run grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (step === 0) {
        step = 1
        const grantId = /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
        assert.ok(grantId, 'the orchestrator prompt names its grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      // After enqueueing a queue request the run is persisted as
      // waiting-integration and returns. Wait for the Host wake instead of
      // starting the overall review before the Task is done and integrated.
      if (lastMessageText(options).includes('suspended in waiting-integration')) {
        yield* emitText('waiting for the integration queue')
        return
      }
      if (step === 1) {
        step = 2
        yield* emitToolCall(REVIEW_TOOL, { action: 'status', feature: 'demo' })
        return
      }
      if (step === 2) {
        step = 3
        yield* emitToolCall(REVIEW_TOOL, {
          action: 'record',
          feature: 'demo',
          reviewer: 'orchestrator-review',
          verdict: 'findings',
          summary: 'The orchestrator reviewed the completed Task set against the spec.',
          findings: ['The header has no regression test for the widget.'],
        })
        return
      }
      if (step === 3) {
        assert.match(
          messageText(options),
          /Recorded overall review cycle 1|orchestrator-review/u,
          'the orchestrator recorded the overall review',
        )
        step = 4
        yield* emitToolCall(REVIEW_TOOL, {
          action: 'record',
          feature: 'demo',
          reviewer: 'orchestrator-review',
          verdict: 'findings',
          summary: 'The orchestrator reviewed the completed Task set against the spec.',
          findings: ['The header has no regression test for the widget.'],
          findingTasks: [{ title: 'Add the missing regression test' }],
        })
        return
      }
      if (step === 4) {
        assert.match(messageText(options), /findingTasks.*definition authority|definition authority.*findingTasks/is,
          'the orchestrator record with findingTasks is refused')
        step = 5
        yield* emitToolCall(REVIEW_TOOL, { action: 'close_issues', feature: 'demo' })
        return
      }
      if (step === 5) {
        assert.match(messageText(options), /close_issues.*external issue state/is,
          'the orchestrator close_issues is refused')
        step = 6
        yield* emitText('orchestrator recorded the overall review')
        return
      }
      yield* emitText('orchestrator review finished')
    },
  }
  registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-review', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-build-widget.md')
  await followupUser(agent, '/workspace-run')

  const delegated = await callTool(ctx, agent, RUN_TOOL, {
    action: 'delegate',
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(delegated.isError, false, delegated.text)
  const orchestratorId = delegated.result.value.orchestrator

  await waitUntil(() => step >= 6, 'the orchestrator to record its overall review')
  await waitUntil(
    () => !orchestratorModule.orchestratorScopes.has(orchestratorId),
    'the orchestrator to finish and release its role',
  )

  const reviewFile = join(workspace, '.scratch', 'demo', 'reviews', 'orchestrator-review.md')
  const recorded = await readFile(reviewFile, 'utf8')
  assert.match(recorded, /Reviewer:\*\* orchestrator-review/u)
  assert.match(recorded, /Verdict:\*\* findings/u)
  assert.ok(recorded.includes('The orchestrator reviewed the completed Task set against the spec.'))
  assert.ok(recorded.includes('The header has no regression test for the widget.'))

  const ticket = await readFile(join(workspace, '.scratch', 'demo', 'issues', '01-build-widget.md'), 'utf8')
  assert.ok(ticket.includes('review:.scratch/demo/reviews/orchestrator-review.md'),
    'the orchestrator review is referenced from the completed Task')
  assert.equal(
    (await readdir(join(workspace, '.scratch', 'demo', 'issues'))).length,
    1,
    'findingTasks and close_issues created or changed nothing',
  )

  const closeout = await callTool(ctx, agent, REVIEW_TOOL, { action: 'status', feature: 'demo' })
  assert.equal(closeout.isError, false, closeout.text)
  assert.equal(closeout.result.value.allDone, true)
  assert.equal(closeout.result.value.review.verdict, 'findings')
  assert.equal(closeout.result.value.review.reviewer, 'orchestrator-review')
  assert.deepEqual(closeout.result.value.review.findingTaskIds, [])
})

test('the orchestrator can dispatch the read-only auxiliary reviewer for the overall review', async () => {
  const provider = nextProvider('review-aux')
  let step = 0
  let reviewerTurns = 0
  let handledWakes = 0
  const director = {
    worker: scriptedWorker(),
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    reviewer: async function* () {
      reviewerTurns += 1
      yield* emitStructured({
        verdict: 'pass',
        summary: 'The read-only auxiliary review found no issues.',
        findings: [],
      })
    },
    orchestrator: async function* (options) {
      const wakes = wakeMessagesOf(options)
      if (wakes.length > handledWakes) {
        // A finished integration queue request wakes the suspended Session to
        // call superagent_run start again under the SAME grant.
        handledWakes = wakes.length
        const grantId = /"grantId": "([^"]+)"/u.exec(messageText({ messages: [wakes.at(-1)] }))?.[1]
        assert.ok(grantId, 'the Host wake message names the same run grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (step === 0) {
        step = 1
        const grantId = /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
        assert.ok(grantId, 'the orchestrator prompt names its grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      // Wait for the Host wake while the run is suspended in waiting-integration.
      if (lastMessageText(options).includes('suspended in waiting-integration')) {
        yield* emitText('waiting for the integration queue')
        return
      }
      if (step === 1) {
        step = 2
        yield* emitToolCall(REVIEW_TOOL, { action: 'auxiliary', feature: 'demo', reviewer: 'aux-review' })
        return
      }
      if (step === 2) {
        assert.match(messageText(options), /auxiliary review|aux-review/u)
        step = 3
        yield* emitText('orchestrator finished the auxiliary review')
        return
      }
      yield* emitText('orchestrator review finished')
    },
  }
  registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-review-aux', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-build-widget.md')
  await followupUser(agent, '/workspace-run')

  const delegated = await callTool(ctx, agent, RUN_TOOL, {
    action: 'delegate',
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(delegated.isError, false, delegated.text)
  const orchestratorId = delegated.result.value.orchestrator

  await waitUntil(() => step >= 3, 'the orchestrator to dispatch the auxiliary reviewer')
  await waitUntil(
    () => !orchestratorModule.orchestratorScopes.has(orchestratorId),
    'the orchestrator to finish and release its role',
  )
  assert.equal(reviewerTurns, 1, 'exactly one read-only auxiliary reviewer ran')

  const reviewFile = join(workspace, '.scratch', 'demo', 'reviews', 'aux-review.md')
  const recorded = await readFile(reviewFile, 'utf8')
  assert.match(recorded, /Reviewer Kind:\*\* auxiliary-read-only/u)
  assert.match(recorded, /Verdict:\*\* pass/u)

  const closeout = await callTool(ctx, agent, REVIEW_TOOL, { action: 'status', feature: 'demo' })
  assert.equal(closeout.isError, false, closeout.text)
  assert.equal(closeout.result.value.review.reviewer, 'aux-review')
  assert.equal(closeout.result.value.review.reviewerKind, 'auxiliary-read-only')
  assert.equal(closeout.result.value.allDone, true)
})

test('an orchestrator model error becomes a need-you row asking to re-authorize or retry', async () => {
  const provider = nextProvider('model-error')
  const director = {
    worker: scriptedWorker(),
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* () {
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { message: 'scripted model failure', code: 'SCRIPTED_FAILURE' } },
      }
    },
  }
  registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-model-error', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  const ticketBefore = await readFile(ticketPath, 'utf8')
  await followupUser(agent, '/workspace-run')

  const delegated = await callTool(ctx, agent, RUN_TOOL, {
    action: 'delegate',
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(delegated.isError, false, delegated.text)
  const value = delegated.result.value

  await waitUntil(async () => {
    const rows = await orchestratorModule.readOrchestratorFailures(workspace)
    return rows.some(row => row.feature === 'demo' && row.kind === 'model-error')
  }, 'the orchestrator model-error failure record')

  const needYou = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  const row = needYou.result.value.tasks.find(task => task.id === 'orchestrator-failure:demo')
  assert.ok(row, 'need-you carries the derived orchestrator-failure row')
  assert.equal(row.stage, 'person')
  assert.equal(row.waitsFor, 'blocked')
  assert.match(row.title, /Orchestrator failed/i)
  assert.match(row.title, /Re-authorize or retry/i)
  assert.match(needYou.text, /orchestrator-failure:demo/)
  assert.match(needYou.text, /Re-authorize or retry/i)

  // No run started, so no ticket was moved and no Worker was dispatched.
  const ticket = await readFile(ticketPath, 'utf8')
  assert.equal(ticket, ticketBefore)
  const record = (await new runModule.WorkspaceRunStore().read())
    .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
  assert.equal(record, undefined, 'a failed orchestrator never starts a run')
  await waitUntil(async () => {
    const grant = (await new grantModule.RunGrantStore().read()).grants[value.grantId]
    return grant?.status === 'revoked'
  }, 'the unused orchestrator grant to be revoked after the model error')
  const grant = (await new grantModule.RunGrantStore().read()).grants[value.grantId]
  assert.equal(grant?.revokedReason, 'orchestrator-failed')

  // Because the unused grant was revoked, the human can re-authorize with a
  // fresh explicit invocation and the main Session can delegate again.
  await followupUser(agent, '/workspace-run')
  const again = await callTool(ctx, agent, RUN_TOOL, {
    action: 'delegate',
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(again.isError, false, again.text)
  assert.ok(again.result.value.grantId)
  assert.notEqual(again.result.value.grantId, value.grantId, 're-authorization issues a fresh grant')
})

test('a failed orchestrator Workspace check refuses the start and never begins the run', async () => {
  const provider = nextProvider('workspace-check')
  let orchestratorStep = 0
  const director = {
    worker: scriptedWorker(),
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      if (orchestratorStep === 0) {
        orchestratorStep = 1
        const grantId = /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      yield* emitText('orchestrator saw the refusal')
    },
  }
  registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-workspace-check', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  const ticketBefore = await readFile(ticketPath, 'utf8')
  await followupUser(agent, '/workspace-run')

  const delegated = await callTool(ctx, agent, RUN_TOOL, {
    action: 'delegate',
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(delegated.isError, false, delegated.text)
  const value = delegated.result.value

  // Corrupt the grant's Workspace root after delegation: the orchestrator's
  // check must fail and must not fall back to any other binding.
  const grantStore = new grantModule.RunGrantStore()
  await grantStore.run(async (state) => {
    state.grants[value.grantId].workspace = join(workspace, 'not-a-workspace')
  })

  await waitUntil(async () => {
    const rows = await orchestratorModule.readOrchestratorFailures(workspace)
    return rows.some(row => row.feature === 'demo' && row.kind === 'run-start-failed')
  }, 'the orchestrator Workspace-check failure row')
  const rows = await orchestratorModule.readOrchestratorFailures(workspace)
  const failure = rows.find(row => row.feature === 'demo')
  assert.match(failure?.message ?? '', /Workspace/i)
  assert.match(failure?.message ?? '', /not started/i)

  const record = (await new runModule.WorkspaceRunStore().read())
    .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
  assert.equal(record, undefined, 'a failed Workspace check never starts the run')
  const ticket = await readFile(ticketPath, 'utf8')
  assert.equal(ticket, ticketBefore)

  const needYou = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  assert.ok(
    needYou.result.value.tasks.some(task => task.id === 'orchestrator-failure:demo'),
    'the failed Workspace check surfaces as the orchestrator-failure need-you row',
  )
})

/**
 * A scripted orchestrator that keeps ONE activation alive for the whole run:
 * after `start` suspends in `waiting-integration` it does not end the turn (as
 * a real model may keep working), so the Host wake message steers the same
 * activation and the run completes there. Its final turn stays open until
 * `finishGate` resolves, which lets a test release the orchestrator scope
 * first — the ordering in which `agent/disposed` drops a terminal scope before
 * `activation.result` settles.
 */
function sameActivationRunDirector(finishGate) {
  let initialStarted = false
  let handledWakes = 0
  let reviewRecorded = false
  return {
    worker: scriptedWorker(),
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      const messages = options.messages ?? []
      const wakeMessages = messages.filter(message => message.role === 'user'
        && messageText({ messages: [message] }).includes('integration queue request'))
      if (wakeMessages.length > handledWakes) {
        handledWakes = wakeMessages.length
        const grantId = /"grantId": "([^"]+)"/u.exec(messageText({ messages: [wakeMessages.at(-1)] }))?.[1]
        assert.ok(grantId, 'the Host wake message names the same run grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (!initialStarted) {
        initialStarted = true
        const grantId = /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
        assert.ok(grantId, 'the orchestrator prompt names its grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      const last = messages.at(-1)
      const lastText = last === undefined ? '' : messageText({ messages: [last] })
      if (last?.role === 'tool' && lastText.includes('suspended in waiting-integration')) {
        // Stay in the same activation while integration finishes so the wake
        // arrives as a steering message instead of a cold resume.
        await new Promise(resolve => setTimeout(resolve, 1500))
        yield* emitText('orchestrator still waiting for integration')
        return
      }
      if (!reviewRecorded && lastToolMessageText(options).includes('waiting-review')) {
        reviewRecorded = true
        yield* emitToolCall(REVIEW_TOOL, {
          action: 'record',
          feature: 'demo',
          reviewer: 'orchestrator-review',
          verdict: 'pass',
          summary: 'The orchestrator reviewed the completed Task set against the spec.',
        })
        return
      }
      if (last?.role === 'tool' && lastText.includes('finished: completed')) {
        await finishGate.promise
        yield* emitText(reviewRecorded
          ? 'SUPERAGENT_REPORT completed\nThe overall review verdict is pass.'
          : 'orchestrator finished')
        return
      }
      yield* emitText(reviewRecorded
        ? 'SUPERAGENT_REPORT completed\nThe overall review verdict is pass.'
        : 'orchestrator idle')
    },
  }
}

test('a completed delegated run is not recorded as run-start-failed after its orchestrator scope is released', async () => {
  const provider = nextProvider('completed-scope-race')
  const finishGate = deferred()
  registerAdapter(provider, sameActivationRunDirector(finishGate))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-scope-race', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  await followupUser(agent, '/workspace-run')

  const delegated = await callTool(ctx, agent, RUN_TOOL, {
    action: 'delegate',
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(delegated.isError, false, delegated.text)
  const value = delegated.result.value

  await waitUntil(async () => {
    const record = (await new runModule.WorkspaceRunStore().read())
      .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
    return record?.status === 'completed'
  }, 'the delegated run to complete')
  assert.match(await readFile(ticketPath, 'utf8'), /^\*\*Execution:\*\* done$/m)

  // What the `agent/disposed` handler does for an already terminal run: the
  // in-memory scope is dropped before `activation.result` settles. That must
  // not turn a normally finished orchestrator into a run-start-failed alarm.
  orchestratorModule.orchestratorScopes.release(value.orchestrator)
  finishGate.resolve()
  await waitUntil(() => ctx.agents.get(value.orchestrator) === undefined, 'the orchestrator session to settle')
  await new Promise(resolve => setTimeout(resolve, 1000))

  assert.deepEqual(
    await orchestratorModule.readOrchestratorFailures(workspace),
    [],
    'a completed run leaves no orchestrator-failure record',
  )
  const needYou = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  assert.equal(
    needYou.result.value.tasks.some(task => String(task.id).startsWith('orchestrator-failure:')),
    false,
    'a completed run leaves no orchestrator-failure need-you row',
  )
})

test('a successful run start and a successful run completion clear the feature orchestrator-failure record', async () => {
  const provider = nextProvider('failure-clear')
  const finishGate = deferred()
  const workerGate = deferred()
  const director = sameActivationRunDirector(finishGate)
  director.worker = scriptedWorker({ 'demo/01': { gates: [workerGate.promise] } })
  registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-failure-clear', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-build-widget.md')
  await followupUser(agent, '/workspace-run')

  const recordStaleFailure = async (message) => {
    await orchestratorModule.recordOrchestratorFailure({
      workspace,
      feature: 'demo',
      kind: 'run-start-failed',
      message,
      grantId: 'earlier-grant',
      orchestrator: 'earlier-orchestrator',
      at: new Date().toISOString(),
    })
  }
  await recordStaleFailure('An earlier attempt never started.')
  assert.equal((await orchestratorModule.readOrchestratorFailures(workspace)).length, 1)

  const delegated = await callTool(ctx, agent, RUN_TOOL, {
    action: 'delegate',
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(delegated.isError, false, delegated.text)
  const value = delegated.result.value

  // The Worker is gated, so the run is genuinely in flight when the start
  // succeeds: that successful start has already cleared the old row.
  await waitUntil(async () => {
    const record = (await new runModule.WorkspaceRunStore().read())
      .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
    return record?.status === 'running'
  }, 'the delegated run to start')
  // The clear runs just after the start persists the run record; observe its
  // effect instead of racing that write.
  await waitUntil(async () => (await orchestratorModule.readOrchestratorFailures(workspace)).length === 0,
    'the successful start to clear the old orchestrator-failure record')

  // A row written while the run is in flight is still gone once the run
  // completes (a resumed start and the completion both clear it).
  await recordStaleFailure('Written while the run was in flight.')
  workerGate.resolve()
  await waitUntil(async () => {
    const record = (await new runModule.WorkspaceRunStore().read())
      .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
    return record?.status === 'completed'
  }, 'the delegated run to complete')
  assert.deepEqual(
    await orchestratorModule.readOrchestratorFailures(workspace),
    [],
    'a successful run completion leaves no orchestrator-failure record',
  )
  finishGate.resolve()
  await waitUntil(() => ctx.agents.get(value.orchestrator) === undefined, 'the orchestrator session to settle')
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.deepEqual(
    await orchestratorModule.readOrchestratorFailures(workspace),
    [],
    'the terminal check does not re-add a failure after completion',
  )
})

const acceptedDoneTicket = `# 01: Build save button

**What to build:** Build the save button.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** done
**Worker:** none
**Reports:** 1:done

## Executions

<!-- Execution reports append below this line. -->
`

test('need_you hides and clears an orchestrator failure for a fully done feature but keeps a live one', async () => {
  const provider = nextProvider('done-feature-failure')
  registerAdapter(provider, {
    worker: scriptedWorker(),
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* () {
      yield* emitText('orchestrator idle')
    },
  })
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-done-failure', ['repo-a'], provider)
  await writeTicket(workspace, 'done-feature', '01-done.md', acceptedDoneTicket)
  await writeTicket(workspace, 'open-feature', '01-waiting.md')
  const at = new Date().toISOString()
  await orchestratorModule.recordOrchestratorFailure({
    workspace,
    feature: 'done-feature',
    kind: 'run-start-failed',
    message: 'The old false alarm for an already accepted feature.',
    grantId: 'old-grant',
    orchestrator: 'old-orchestrator',
    at,
  })
  await orchestratorModule.recordOrchestratorFailure({
    workspace,
    feature: 'open-feature',
    kind: 'run-start-failed',
    message: 'The orchestrator of a feature that is not done yet.',
    grantId: 'live-grant',
    orchestrator: 'live-orchestrator',
    at,
  })

  const needYou = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  const ids = needYou.result.value.tasks.map(task => task.id)
  assert.equal(
    ids.includes('orchestrator-failure:done-feature'),
    false,
    'a fully done feature does not show an orchestrator-failure row',
  )
  assert.equal(
    ids.includes('orchestrator-failure:open-feature'),
    true,
    'a feature that is not done keeps its orchestrator-failure row',
  )

  const rows = await orchestratorModule.readOrchestratorFailures(workspace)
  assert.deepEqual(
    rows.map(row => row.feature).sort(),
    ['open-feature'],
    'the already-done feature stale row is cleared through the normal code path',
  )
  const again = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(again.isError, false, again.text)
  assert.equal(
    again.result.value.tasks.some(task => task.id === 'orchestrator-failure:done-feature'),
    false,
    'the stale row stays hidden after it was cleared',
  )
})

test('the Host refuses completion without a pass overall review and wakes an orchestrator that final-replies right after start', async () => {
  const provider = nextProvider('review-wake')
  const reviewGate = deferred()
  let step = 0
  let handledWakes = 0
  let finalRepliedWithoutReview = false
  let startResultText = ''
  let reviewWakeSeen = false
  let reviewStarted = false
  let reviewRecorded = false
  const director = {
    worker: scriptedWorker(),
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      const messages = options.messages ?? []
      const reviewWake = messages.filter(message => message.role === 'user'
        && messageText({ messages: [message] }).includes('SUPERAGENT_REVIEW_REQUIRED'))
      if (reviewWake.length > 0) {
        reviewWakeSeen = true
        // Hold the prompted review until the test has observed the run is
        // still waiting-review and not complete.
        await reviewGate.promise
        if (!reviewStarted) {
          reviewStarted = true
          yield* emitToolCall(REVIEW_TOOL, { action: 'status', feature: 'demo' })
          return
        }
        if (!reviewRecorded) {
          reviewRecorded = true
          yield* emitToolCall(REVIEW_TOOL, {
            action: 'record',
            feature: 'demo',
            reviewer: 'orchestrator-review',
            verdict: 'pass',
            summary: 'The orchestrator reviewed the completed Task set after the Host prompt.',
          })
          return
        }
        yield* emitText('orchestrator reported after the review')
        return
      }
      // Follow the normal integration wake protocol until the run reaches the
      // review hard check.
      const integrationWakes = messages.filter(message => message.role === 'user'
        && messageText({ messages: [message] }).includes('integration queue request'))
      if (integrationWakes.length > handledWakes) {
        handledWakes = integrationWakes.length
        const grantId = /"grantId": "([^"]+)"/u.exec(messageText({ messages: [integrationWakes.at(-1)] }))?.[1]
        assert.ok(grantId, 'the Host wake message names the same run grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      const lastTool = lastToolMessageText(options)
      if (lastTool.includes('waiting-integration')) {
        yield* emitText('orchestrator waits for integration')
        return
      }
      if (lastTool.includes('waiting-review') && !finalRepliedWithoutReview) {
        // The reported bug: the model final-replies right after start returns
        // waiting-review instead of performing the overall review. The Host
        // must still prompt it.
        finalRepliedWithoutReview = true
        startResultText = lastTool
        yield* emitText('orchestrator final reply without the overall review')
        return
      }
      if (step === 0) {
        step = 1
        const grantId = /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
        assert.ok(grantId, 'the orchestrator prompt names its grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      yield* emitText('orchestrator idle')
    },
  }
  registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-review-wake', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-build-widget.md')
  await followupUser(agent, '/workspace-run')

  const delegated = await callTool(ctx, agent, RUN_TOOL, {
    action: 'delegate',
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(delegated.isError, false, delegated.text)
  const grantId = delegated.result.value.grantId

  await waitUntil(
    () => finalRepliedWithoutReview && reviewWakeSeen,
    'the orchestrator to final-reply and the Host to prompt it for the review',
  )
  assert.match(startResultText, /waiting-review/, 'the start call does not report the run as complete')
  assert.match(startResultText, /not complete/i, 'the start result says the run is not complete')

  // Host logic: while no current pass review exists the persisted run is
  // waiting-review, not completed, and its grant stays valid.
  const waiting = (await new runModule.WorkspaceRunStore().read())
    .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
  assert.equal(waiting?.status, 'waiting-review', 'the run does not count as complete without the review')
  assert.equal(
    await pathExists(join(workspace, '.scratch', 'demo', 'reviews', 'orchestrator-review.md')),
    false,
    'no review was recorded before the Host prompt',
  )
  const grantWhileWaiting = (await new grantModule.RunGrantStore().read()).grants[grantId]
  assert.equal(grantWhileWaiting?.status, 'started', 'the grant stays valid while waiting-review')

  reviewGate.resolve()
  await waitUntil(async () => {
    const record = (await new runModule.WorkspaceRunStore().read())
      .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
    return record?.status === 'completed'
  }, 'the run to complete after the pass review')
  assert.equal(reviewWakeSeen, true, 'the Host prompted the orchestrator')
  assert.equal(finalRepliedWithoutReview, true, 'the orchestrator had already final-replied once')
  const recorded = await readFile(
    join(workspace, '.scratch', 'demo', 'reviews', 'orchestrator-review.md'),
    'utf8',
  )
  assert.match(recorded, /Verdict:\*\* pass/)
  let revoked
  await waitUntil(async () => {
    revoked = (await new grantModule.RunGrantStore().read()).grants[grantId]
    return revoked?.status === 'revoked'
  }, 'the completed run to revoke the grant')
  assert.equal(revoked?.status, 'revoked')
})

test('a findings overall review marks the run needs-decision and surfaces it in need_you without creating tickets', async () => {
  const provider = nextProvider('review-findings-run')
  let started = false
  let handledWakes = 0
  let reviewRecorded = false
  let reviewWakeSeen = false
  const director = {
    worker: scriptedWorker(),
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      const reviewWake = (options.messages ?? []).filter(message => message.role === 'user'
        && messageText({ messages: [message] }).includes('SUPERAGENT_REVIEW_REQUIRED'))
      if (reviewWake.length > 0) {
        reviewWakeSeen = true
        if (!reviewRecorded) {
          reviewRecorded = true
          yield* emitToolCall(REVIEW_TOOL, {
            action: 'record',
            feature: 'demo',
            reviewer: 'orchestrator-review',
            verdict: 'findings',
            summary: 'The completed Task set still misses a required regression test.',
            findings: ['The header has no regression test for the widget.'],
          })
          return
        }
        yield* emitText('orchestrator reported the findings')
        return
      }
      const integrationWakes = (options.messages ?? []).filter(message => message.role === 'user'
        && messageText({ messages: [message] }).includes('integration queue request'))
      if (integrationWakes.length > handledWakes) {
        handledWakes = integrationWakes.length
        const grantId = /"grantId": "([^"]+)"/u.exec(messageText({ messages: [integrationWakes.at(-1)] }))?.[1]
        assert.ok(grantId, 'the Host wake message names the same run grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (!started) {
        started = true
        const grantId = /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
        assert.ok(grantId, 'the orchestrator prompt names its grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      yield* emitText('orchestrator idle')
    },
  }
  registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-review-findings-run', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-build-widget.md')
  await followupUser(agent, '/workspace-run')

  const delegated = await callTool(ctx, agent, RUN_TOOL, {
    action: 'delegate',
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(delegated.isError, false, delegated.text)
  const grantId = delegated.result.value.grantId

  await waitUntil(async () => {
    const record = (await new runModule.WorkspaceRunStore().read())
      .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
    return record?.status === 'needs-decision'
  }, 'the findings review to mark the run needs-decision')
  assert.equal(reviewWakeSeen, true, 'the Host prompted the orchestrator for the review')

  const record = (await new runModule.WorkspaceRunStore().read())
    .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
  assert.equal(record?.status, 'needs-decision')
  assert.equal(record?.stopReason, 'review-findings')
  assert.match(record?.stopMessage ?? '', /findings/)

  const reviewFile = join(workspace, '.scratch', 'demo', 'reviews', 'orchestrator-review.md')
  const recorded = await readFile(reviewFile, 'utf8')
  assert.match(recorded, /Verdict:\*\* findings/)
  assert.match(recorded, /The header has no regression test for the widget\./)

  assert.deepEqual(
    (await readdir(join(workspace, '.scratch', 'demo', 'issues'))).sort(),
    ['01-build-widget.md'],
    'review findings without findingTasks create no Task ticket',
  )

  const needYou = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  const row = needYou.result.value.tasks.find(task => task.id === 'run-needs-decision:demo')
  assert.ok(row, `need_you surfaces the needs-decision run: ${JSON.stringify(needYou.result.value.tasks)}`)
  assert.equal(row.feature, 'demo')
  assert.equal(row.waitsFor, 'answer')
  assert.match(row.title, /findings|decision/i)

  let revoked
  await waitUntil(async () => {
    revoked = (await new grantModule.RunGrantStore().read()).grants[grantId]
    return revoked?.status === 'revoked'
  }, 'the needs-decision run to revoke the grant')
  assert.equal(revoked?.status, 'revoked')
})

test('a run that stops on a failed Task triggers no overall review and surfaces the failure in need_you', async () => {
  const provider = nextProvider('failed-no-review')
  let started = false
  let handledWakes = 0
  let reviewPrompted = false
  let reviewCalls = 0
  const director = {
    worker: scriptedWorker({
      'demo/01': {
        reports: [report({
          status: 'failed',
          unresolved: ['The widget cannot be built without a missing design asset.'],
        })],
      },
    }),
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      const text = messageText(options)
      if (text.includes('SUPERAGENT_REVIEW_REQUIRED')) reviewPrompted = true
      const integrationWakes = (options.messages ?? []).filter(message => message.role === 'user'
        && messageText({ messages: [message] }).includes('integration queue request'))
      if (integrationWakes.length > handledWakes) {
        handledWakes = integrationWakes.length
        const grantId = /"grantId": "([^"]+)"/u.exec(messageText({ messages: [integrationWakes.at(-1)] }))?.[1]
        assert.ok(grantId, 'the Host wake message names the same run grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (!started) {
        started = true
        const grantId = /run grant ([A-Za-z0-9-]+)/u.exec(text)?.[1]
        assert.ok(grantId, 'the orchestrator prompt names its grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      yield* emitText('orchestrator reports the failed run')
    },
  }
  registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-failed-no-review', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-build-widget.md')
  await followupUser(agent, '/workspace-run')

  const delegated = await callTool(ctx, agent, RUN_TOOL, {
    action: 'delegate',
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(delegated.isError, false, delegated.text)

  await waitUntil(async () => {
    const record = (await new runModule.WorkspaceRunStore().read())
      .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
    return record?.status === 'stopped'
  }, 'the failed Task to stop the run')
  // Give a mistakenly scheduled review prompt a chance to arrive.
  await new Promise(resolve => setTimeout(resolve, 500))

  const record = (await new runModule.WorkspaceRunStore().read())
    .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
  assert.equal(record?.status, 'stopped')
  assert.equal(record?.stopReason, 'task-failed')
  assert.match(record?.stopMessage ?? '', /failed/)
  assert.equal(reviewPrompted, false, 'a mid-run failure never prompts for the overall review')
  assert.equal(reviewCalls, 0)
  assert.equal(
    await pathExists(join(workspace, '.scratch', 'demo', 'reviews')),
    false,
    'a mid-run failure records no overall review',
  )

  const needYou = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  const row = needYou.result.value.tasks.find(task => task.id === 'demo/01')
  assert.ok(row, `need_you surfaces the failed Task: ${JSON.stringify(needYou.result.value.tasks)}`)
  assert.equal(row.waitsFor, 'blocked')
  assert.equal(row.execution, 'failed')
  assert.equal(
    needYou.result.value.tasks.some(task => String(task.id).startsWith('run-needs-decision:')),
    false,
    'a stopped run is not reported as a needs-decision review run',
  )
})

test('a restored orchestrator Session keeps its whitelist from the durable grant after a Host restart', async () => {
  const RESTART_PATCH = `- id: subagent
  config:
    maxDepth: 2
`
  const provider = nextProvider('restart-whitelist')
  const orchestratorGate = deferred()
  let orchestratorId
  let grantId
  let workspace

  const firstHost = await openRealHost({ keepHome: true, extraPatch: RESTART_PATCH })
  try {
    const firstCtx = firstHost.ctx
    const pluginModule = await import(pathToFileURL(join(firstHost.workspace, 'lib', 'index.js')).href)
    await firstCtx.plugin(pluginModule, pluginModule.Config({}))
    const { LlmAdapter: FirstLlmAdapter } = await import(
      pathToFileURL(join(firstHost.install, '..', 'dsh-llm', 'lib', 'index.js')).href
    )
    class FirstRestartAdapter extends FirstLlmAdapter {
      async *stream(options) {
        if (options.purpose === 'session-title') {
          yield* emitText('title')
          return
        }
        if (messageText(options).includes('Superagent Run Orchestrator')) {
          // Hold the orchestrator open while the first Host is alive so its
          // Session is persisted with a durable grant bound to it.
          await orchestratorGate.promise
          yield* emitText('orchestrator waiting')
          return
        }
        yield* emitText('main acknowledged')
      }
    }
    firstCtx.llm.registerAdapter([provider], new FirstRestartAdapter())

    const base = await mkdtemp(join(firstHost.home, 'orch-restart-'))
    const workspacePath = join(base, 'workspace')
    await createWorkbenchWorkspace(workspacePath, {
      title: 'orch restart workbench',
      repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: 'feature/orch-restart' }],
    })
    workspace = await realpath(workspacePath)
    const mainHandle = await firstCtx.agents.create({
      sessionId: 'orch-restart-main',
      meta: { cwd: base },
      agentOptions: { provider, model: 'fake-model' },
    })
    try {
      const main = mainHandle.agent
      const entered = await callTool(firstCtx, main, WORKSPACE_TOOL, { action: 'enter', path: workspace })
      assert.equal(entered.isError, false, entered.text)
      await writeTicket(workspace, 'demo', '01-build-widget.md')
      await followupUser(main, '/workspace-run')
      const delegated = await callTool(firstCtx, main, RUN_TOOL, {
        action: 'delegate',
        feature: 'demo',
        plan: [runPlan('demo', '01')],
      })
      assert.equal(delegated.isError, false, delegated.text)
      orchestratorId = delegated.result.value.orchestrator
      grantId = delegated.result.value.grantId
      assert.ok(orchestratorId, 'delegate names the orchestrator Session')
      assert.ok(grantId, 'delegate names the durable run grant')
      assert.ok(firstCtx.agents.get(orchestratorId), 'the orchestrator Session is live before the restart')
      assert.equal(orchestratorModule.orchestratorScopes.has(orchestratorId), true)

      // Let the orchestrator's activation settle and the Host release its
      // in-memory scope. The grant record stays durable and still names the
      // exact orchestrator Session.
      orchestratorGate.resolve()
      await waitUntil(
        () => !orchestratorModule.orchestratorScopes.has(orchestratorId),
        'the orchestrator to settle and release its in-memory scope',
      )
      const revoked = (await new grantModule.RunGrantStore().read()).grants[grantId]
      assert.equal(revoked?.orchestrator, orchestratorId, 'the durable grant still names the orchestrator Session')
      await firstCtx.sessionPersistence.flush()
    } finally {
      await mainHandle.dispose()
    }
  } finally {
    await firstHost.close()
  }
  assert.equal(
    orchestratorModule.orchestratorScopes.has(orchestratorId),
    false,
    'the Host restart cleared the in-memory orchestrator scope',
  )

  const secondHost = await openRealHost({ home: firstHost.home, extraPatch: RESTART_PATCH })
  try {
    const secondCtx = secondHost.ctx
    const pluginModule = await import(pathToFileURL(join(secondHost.workspace, 'lib', 'index.js')).href)
    await secondCtx.plugin(pluginModule, pluginModule.Config({}))
    const { LlmAdapter: SecondLlmAdapter } = await import(
      pathToFileURL(join(secondHost.install, '..', 'dsh-llm', 'lib', 'index.js')).href
    )
    class SecondRestartAdapter extends SecondLlmAdapter {
      async *stream(options) {
        if (options.purpose === 'session-title') {
          yield* emitText('title')
          return
        }
        yield* emitText('restored orchestrator acknowledged')
      }
    }
    secondCtx.llm.registerAdapter([provider], new SecondRestartAdapter())

    const resumed = await secondCtx.agents.resume({
      resumeSessionId: orchestratorId,
      agentOptions: { provider, model: 'fake-model' },
    })
    try {
      assert.equal(resumed.agent.session.header.origin, 'subagent', 'the restored Session is still the subagent-origin orchestrator')

      // PRE-FIX PHENOMENON: with no in-memory scope the guard lets a tool
      // outside the orchestrator whitelist by. The write below must be refused.
      const escaped = await callTool(secondCtx, resumed.agent, 'write', {
        file_path: join(workspace, 'orchestrator-escaped.txt'),
        content: 'a restored orchestrator must never write files\n',
      })
      assert.equal(
        escaped.isError,
        true,
        `a restored orchestrator cannot call a tool outside its whitelist: ${escaped.text}`,
      )
      assert.equal(errorCode(escaped), 'ORCHESTRATOR_TOOL_NOT_ALLOWED')

      // A whitelisted plugin tool outside the whitelist stays denied too.
      const context = await callTool(secondCtx, resumed.agent, CONTEXT_TOOL, {
        id: 'ctx-orch-restart-escape',
        date: '2026-12-18',
        author: 'orchestrator',
        origin: 'human-confirmed',
        status: 'confirmed',
        scope: [{ kind: 'repo', value: 'repo-a' }],
        statement: 'A restored orchestrator cannot write Context authority.',
      })
      assert.equal(context.isError, true)
      assert.equal(errorCode(context), 'ORCHESTRATOR_TOOL_NOT_ALLOWED')

      // The restored role still has its scheduling authority: status is allowed
      // and resolves the Workspace root through the durable grant.
      const status = await callTool(secondCtx, resumed.agent, RUN_TOOL, { action: 'status', feature: 'demo' })
      assert.equal(status.isError, false, status.text)

      // The existing orchestrator tests cover the delegated-plan checks; the
      // restored Session must at least see exactly the same tool whitelist.
      const visible = secondCtx.tools.getAll(resumed.agent).map(tool => tool.name)
      for (const allowed of ['read', 'glob', 'grep', RUN_TOOL, TASK_TOOL, PACKET_TOOL, WORKER_TOOL, REVIEW_TOOL]) {
        assert.ok(visible.includes(allowed), `restored orchestrator sees ${allowed}: ${visible.join(', ')}`)
      }
      for (const denied of ['write', 'edit', 'apply_patch', 'bash', 'subagent', 'skill', CONTEXT_TOOL, WORKSPACE_TOOL]) {
        assert.equal(visible.includes(denied), false, `restored orchestrator does not see ${denied}`)
      }
    } finally {
      await resumed.dispose()
    }

    // The scope is released again when the resumed Session disposes; every
    // later cold resume must still re-derive the role from the durable grant.
    await waitUntil(
      () => !orchestratorModule.orchestratorScopes.has(orchestratorId),
      'the restored scope to be released when the resumed Session disposes',
    )
    const resumedAgain = await secondCtx.agents.resume({
      resumeSessionId: orchestratorId,
      agentOptions: { provider, model: 'fake-model' },
    })
    try {
      const escapedAgain = await callTool(secondCtx, resumedAgain.agent, 'write', {
        file_path: join(workspace, 'orchestrator-escaped-again.txt'),
        content: 'a second restored orchestrator must never write files\n',
      })
      assert.equal(
        escapedAgain.isError,
        true,
        `a re-resumed orchestrator keeps its whitelist: ${escapedAgain.text}`,
      )
      assert.equal(errorCode(escapedAgain), 'ORCHESTRATOR_TOOL_NOT_ALLOWED')
      assert.equal(orchestratorModule.orchestratorScopes.has(orchestratorId), true)
    } finally {
      await resumedAgain.dispose()
    }
  } finally {
    await secondHost.close()
  }
})
