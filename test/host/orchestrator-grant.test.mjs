import assert from 'node:assert/strict'
import { mkdtemp, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool, createWorkbenchWorkspace } from './helpers/workspace-fixture.mjs'
import { ensureTestController, writeTestSpec } from './helpers/test-controller.mjs'
import {
  deferred,
  emitText,
  runPlan,
  scriptedWorker,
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
  messageText,
  nextProvider,
  orchestratorModule,
  registerAdapter,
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
  assert.match(created.text, /definition authority|planning Session/i)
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
  assert.match(context.text, /orchestrator whitelist|Context authority|planning Session/i)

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
  assert.match(issue.text, /issue|authorize itself|planning Session/i)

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
