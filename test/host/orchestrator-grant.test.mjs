import assert from 'node:assert/strict'
import { mkdtemp, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool, createWorkbenchWorkspace } from './helpers/workspace-fixture.mjs'
import { ensureTestController, writeTestSpec } from './helpers/test-controller.mjs'
import {
  lastUserNotificationCard, latestNotificationGrantId,
  integrationWakeGrantId, integrationWakeMessagesOf, notificationCardOf, notificationCardsOf,
  deferred,
  emitText,
  emitToolCall,
  runPlan,
  scriptedWorker,
  ticketBody,
} from './helpers/workspace-run-script.mjs'
import {
  BRIEF_TOOL,
  CONTEXT_TOOL,
  INIT_TOOL,
  LlmAdapter,
  PACKET_TOOL,
  RECOVER_TOOL,
  REVIEW_TOOL,
  RUN_TOOL,
  TASK_TOOL,
  WORKER_TOOL,
  WORKSPACE_TOOL,
  createBoundWorkspaceWithRepos,
  ctx,
  host,
  errorCode,
  followupUser,
  grantModule,
  lastToolMessageText,
  messageText,
  nextProvider,
  orchestratorModule,
  registerAdapter,
  runModule,
  waitUntil,
  writeTicket,
} from './helpers/orchestrator-fixture.mjs'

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
  await writeTestSpec(workspace, 'demo')
  await followupUser(agent, 'run this feature')
  const controller = await ensureTestController(ctx, host, provider)

  const plan = [runPlan('demo', '01')]
  const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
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
  assert.match(created.text, /definition authority|Domain Lead/i)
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
  assert.match(context.text, /orchestrator whitelist|Context authority|Domain Lead/i)
  assert.match(context.text, /read, glob and grep/u,
    'the refusal points at the allowed read-only tools')
  assert.match(context.text, /need-human/u,
    'the refusal points at reporting need-human instead of escalating')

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
  assert.match(issue.text, /issue|authorize itself|Domain Lead/i)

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

  // The orchestrator still has read-only tools plus dispatch and review authority.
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
      await writeTestSpec(workspace, 'demo')
      await followupUser(main, 'run this feature')
      const controller = await ensureTestController(firstCtx, firstHost, provider)
      const delegated = await callTool(firstCtx, controller, 'superagent_portfolio', {
        action: 'delegate',
        workspace,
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

      // The restored role still has its dispatch and review authority: status is allowed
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

test('a controller model switch reaches the fixed orchestrator while an explicit plan.permissions.modelRoute still overrides the Worker', async () => {
  const provider = nextProvider('model-route-override')
  const standbyGate = deferred()
  const startedGrants = new Set()
  const reviewedGrants = new Set()
  let activeGrantId = ''
  const workerCalls = []
  const worker = scriptedWorker()
  const director = {
    worker: async function* (options) {
      workerCalls.push(options)
      yield* worker(options)
    },
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      const prompts = (options.messages ?? []).filter(message => message.role === 'user'
        && messageText({ messages: [message] }).includes('Superagent Run Orchestrator'))
      const promptText = prompts.length === 0 ? '' : messageText({ messages: [prompts.at(-1)] })
      const grantId = latestNotificationGrantId(options)
        ?? /run grant ([A-Za-z0-9-]+)/u.exec(promptText)?.[1]
      if (grantId === undefined) {
        // The first finalisation standby turn holds here so the Session is
        // already created on the controller's original model before switching.
        await standbyGate.promise
        yield* emitText('standing by for a run grant')
        return
      }
      if (!startedGrants.has(grantId)) {
        startedGrants.add(grantId)
        activeGrantId = grantId
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (!reviewedGrants.has(grantId) && lastToolMessageText(options).includes('waiting-review')) {
        reviewedGrants.add(grantId)
        yield* emitToolCall(REVIEW_TOOL, {
          action: 'record',
          feature: 'demo',
          reviewer: 'orchestrator-review',
          verdict: 'pass',
          summary: 'The fixed orchestrator reviewed the completed Task set.',
        })
        return
      }
      yield* emitText(`SUPERAGENT_REPORT completed\nRun completed under grant ${activeGrantId}.`)
    },
  }
  const { orchestratorCalls } = registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-model-route', ['repo-a'], provider)
  // A draft ticket lets first finalisation create the fixed orchestrator while
  // the controller is still on the old model.
  const draft = ticketBody('01', 'Build widget').replace('**Execution:** pending', '**Execution:** draft')
  await writeTicket(workspace, 'demo', '01-build-widget.md', draft)
  await writeTestSpec(workspace, 'demo')
  await followupUser(agent, 'run this feature')
  const controller = await ensureTestController(ctx, host, provider)

  const finalised = await callTool(ctx, agent, TASK_TOOL, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/01',
    state: 'pending',
  })
  assert.equal(finalised.isError, false, finalised.text)
  const fixed = await orchestratorModule.readFixedOrchestrator(workspace, 'demo')
  assert.ok(fixed?.sessionId, 'first finalisation created the old-model fixed orchestrator')
  const orchestratorId = fixed.sessionId
  standbyGate.resolve()
  await waitUntil(() => ctx.agents.get(orchestratorId) === undefined, 'the finalisation standby turn to settle')
  assert.ok(orchestratorCalls.length > 0)
  assert.equal(orchestratorCalls[0].model, 'fake-model', 'the fixed orchestrator was created on the old controller model')
  const callsBeforeSwitch = orchestratorCalls.length

  controller.model.select({ provider, model: 'fake-model-next' })
  const routePlan = runPlan('demo', '01')
  routePlan.permissions = {
    ...routePlan.permissions,
    modelRoute: { provider, model: 'fake-model-route' },
  }
  const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
    feature: 'demo',
    plan: [routePlan],
  })
  assert.equal(delegated.isError, false, delegated.text)
  const value = delegated.result.value
  assert.equal(value.orchestrator, orchestratorId, 'the delegate reuses the finalisation-created fixed orchestrator')

  await waitUntil(async () => {
    const record = (await new runModule.WorkspaceRunStore().read())
      .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
    return record?.status === 'completed' && record?.grantId === value.grantId
  }, 'the model-route run to complete')
  await waitUntil(async () => (await new grantModule.RunGrantStore().read()).grants[value.grantId]?.status === 'revoked',
    'the model-route grant to be revoked at the terminal run')
  await waitUntil(() => ctx.agents.get(orchestratorId) === undefined, 'the fixed orchestrator to settle')

  const events = (await ctx.sessionQuery.readSession(orchestratorId)).events
  const selections = events.filter(event => event.type === 'model/selection')
  assert.equal(selections.at(-1).data.model, 'fake-model-next',
    'the reused fixed orchestrator records the controller current model')
  assert.equal(
    orchestratorCalls.slice(callsBeforeSwitch).every(call => call.model === 'fake-model-next'),
    true,
    'the orchestrator runs on the controller current model after the switch',
  )

  assert.equal(workerCalls.length, 1)
  assert.equal(workerCalls[0].provider, provider)
  assert.equal(workerCalls[0].model, 'fake-model-route',
    'a non-empty plan.permissions.modelRoute still overrides the inherited orchestrator model')
  const workerHeaders = (await ctx.sessionQuery.readSession(workerCalls[0].sessionId)).events
    .filter(event => event.type === 'request/header')
  assert.ok(workerHeaders.length > 0)
  assert.equal(workerHeaders.at(-1).data.header.config.model, 'fake-model-route',
    'the Worker request/header carries the explicit modelRoute')
})
