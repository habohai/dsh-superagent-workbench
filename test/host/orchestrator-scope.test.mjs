import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { callTool } from './helpers/workspace-fixture.mjs'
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
  REVIEW_TOOL,
  RUN_TOOL,
  TASK_TOOL,
  createBoundWorkspaceWithRepos,
  ctx,
  freshDir,
  followupUser,
  grantModule,
  host,
  lastToolMessageText,
  messageText,
  nextProvider,
  orchestratorModule,
  registerAdapter,
  runModule,
  sameActivationRunDirector,
  waitUntil,
  writeTicket,
} from './helpers/orchestrator-fixture.mjs'

/** A subagent-shaped Agent for the binding-layer contract tests. */
function subagentAgent(id, depth) {
  return {
    id,
    options: { subagentDepth: depth },
    session: { header: { id, origin: 'subagent', delegationDepth: depth } },
  }
}

/**
 * A Workspace operations stand-in whose base binding always refuses as the
 * Worker guard does. The wrapper must only reach it for a genuine Worker.
 */
function refusingBase(calls) {
  return {
    async requireBoundMain(input) {
      calls.push(input)
      const error = new Error('Worker (subagent-origin) Sessions can never be bound as a Workspace Domain Lead.')
      error.name = 'WorkspaceOperationError'
      error.code = 'worker-not-eligible'
      throw error
    },
  }
}

test('an orchestrator scope dropped from memory is lazily restored from its durable grant', async (t) => {
  const workspace = await freshDir('orch-scope-binding')
  const orchestratorId = `orchestrator-lazy-${Date.now()}`
  const baseCalls = []
  const wrapped = orchestratorModule.withOrchestratorWorkspaceBinding(refusingBase(baseCalls))
  t.after(() => orchestratorModule.orchestratorScopes.release(orchestratorId))

  const issued = await new grantModule.RunGrantStore().run(async (state) => {
    const outcome = grantModule.issueRunGrant(state, {
      workspace,
      feature: 'demo',
      authorizedBy: 'controller-session',
      orchestrator: orchestratorId,
      now: Date.now(),
    })
    assert.equal(outcome.ok, true)
    return outcome.grant
  })

  // PRE-FIX PHENOMENON: with no in-memory scope this fell through to the base
  // `requireBoundMain`, which refuses every subagent-origin Session as a
  // Worker. The durable grant names this exact Session, so the role must be
  // rebuilt and the Workspace resolved instead.
  const resolved = await wrapped.requireBoundMain({ agent: subagentAgent(orchestratorId, 1) })
  assert.equal(resolved.workspace.root, workspace)
  assert.equal(resolved.workspace.title, 'demo')
  assert.equal(resolved.workspace.planningSessionId, 'controller-session')
  assert.equal(baseCalls.length, 0, 'the Worker refusal is never reached for a grant-backed orchestrator')
  assert.equal(orchestratorModule.orchestratorScopes.has(orchestratorId), true, 'the lazy restore registered the scope')
  assert.equal(orchestratorModule.orchestratorScopes.get(orchestratorId).grantId, issued.id)
})

test('a fixed orchestrator named by several grants is restored from its active (then latest) grant, not an older one', async (t) => {
  const workspace = await freshDir('orch-fixed-restore')
  const orchestratorId = `orchestrator-fixed-restore-${Date.now()}`
  const store = new grantModule.RunGrantStore()
  const at = Date.now() + 1000
  const issue = (feature, now) => store.run(async (state) => {
    const outcome = grantModule.issueRunGrant(state, {
      workspace,
      feature,
      authorizedBy: 'controller-session',
      orchestrator: orchestratorId,
      now,
    })
    assert.equal(outcome.ok, true)
    return outcome.grant
  })
  const older = await issue('feature-a', at)
  await store.run(async (state) => {
    grantModule.revokeRunGrant(state, older.id, { at: new Date(at + 1).toISOString(), reason: 'run-complete' })
  })
  const active = await issue('feature-a', at + 1000)
  await store.run(async (state) => {
    state.grants[active.id].status = 'started'
    state.grants[active.id].startedAt = new Date(at + 2000).toISOString()
    state.grants[active.id].startedBy = orchestratorId
  })
  t.after(() => orchestratorModule.orchestratorScopes.release(orchestratorId))

  // PRE-FIX: the first grant naming this Session (the older, revoked one) won.
  let restored = await orchestratorModule.restoreOrchestratorScope(orchestratorId)
  assert.equal(restored?.grantId, active.id, 'the active (started) grant wins over the older revoked grant')
  assert.equal(restored?.workspace, workspace)
  orchestratorModule.orchestratorScopes.release(orchestratorId)

  await store.run(async (state) => {
    grantModule.revokeRunGrant(state, active.id, { at: new Date(at + 3000).toISOString(), reason: 'run-complete' })
  })
  const latest = await issue('feature-a', at + 4000)
  restored = await orchestratorModule.restoreOrchestratorScope(orchestratorId)
  assert.equal(restored?.grantId, latest.id, 'with every grant terminal the latest issued grant restores the role')
  assert.notEqual(restored?.grantId, older.id)
})

test('an orchestrator-depth subagent without any run grant gets orchestrator-scope-missing, not worker-not-eligible', async () => {
  const baseCalls = []
  const wrapped = orchestratorModule.withOrchestratorWorkspaceBinding(refusingBase(baseCalls))
  const missingId = `orchestrator-no-grant-${Date.now()}`

  await assert.rejects(
    () => wrapped.requireBoundMain({ agent: subagentAgent(missingId, 1) }),
    (error) => {
      assert.equal(error.code, 'orchestrator-scope-missing')
      assert.match(error.message, /orchestrator-scope-missing/u)
      assert.match(error.message, /no durable run grant|delegate the run again/iu)
      assert.doesNotMatch(error.message, /worker-not-eligible/iu)
      return true
    },
  )
  assert.equal(baseCalls.length, 0, 'the missing scope is not reported as a Worker refusal')
})

test('a genuine Worker at the Worker delegation depth keeps the unchanged worker-not-eligible refusal', async () => {
  const baseCalls = []
  const wrapped = orchestratorModule.withOrchestratorWorkspaceBinding(refusingBase(baseCalls))
  const workerId = `worker-no-grant-${Date.now()}`

  await assert.rejects(
    () => wrapped.requireBoundMain({ agent: subagentAgent(workerId, 2) }),
    (error) => {
      assert.equal(error.code, 'worker-not-eligible')
      assert.match(error.message, /subagent-origin/iu)
      return true
    },
  )
  assert.equal(baseCalls.length, 1, 'the base Worker guard still decides a genuine Worker call')
})

test('releasing the orchestrator scope mid-run restores it from the grant and the run still completes', async (t) => {
  const provider = nextProvider('scope-lazy-dispatch')
  const finishGate = deferred()
  t.after(() => finishGate.resolve())
  const director = sameActivationRunDirector(finishGate)
  let orchestratorId
  let released = false
  const scopedDirector = {
    ...director,
    // The Worker adapter runs after the reservation wrote `running` and before
    // the Host records the Worker Report. Dropping the scope here reproduces
    // the field failure: the next `requireBoundMain` had no scope and fell
    // through to the Worker guard, so dispatch failed and the ticket stayed
    // running.
    worker: async function* (options) {
      if (!released) {
        released = true
        orchestratorModule.orchestratorScopes.release(String(orchestratorId))
        assert.equal(orchestratorModule.orchestratorScopes.has(String(orchestratorId)), false)
      }
      yield* director.worker(options)
    },
  }
  registerAdapter(provider, scopedDirector)
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-scope-lazy', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  await writeTestSpec(workspace, 'demo')
  const controller = await ensureTestController(ctx, host, provider)

  const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(delegated.isError, false, delegated.text)
  orchestratorId = delegated.result.value.orchestrator

  await waitUntil(() => released, 'the Worker adapter to release the in-memory orchestrator scope')
  await waitUntil(async () => {
    const record = (await new runModule.WorkspaceRunStore().read())
      .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
    return record !== undefined
      && (record.status === 'completed' || record.status === 'stopped' || record.status === 'needs-decision')
  }, 'the delegated run to reach a terminal state')
  const record = (await new runModule.WorkspaceRunStore().read())
    .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
  assert.equal(record.status, 'completed', `the run must not stop dispatch-failed: ${record.stopMessage ?? ''}`)
  assert.equal(record.stopReason, undefined)
  assert.equal(await readFile(ticketPath, 'utf8').then(text => /^\*\*Execution:\*\* done$/m.test(text)), true)
  assert.equal(
    orchestratorModule.orchestratorScopes.has(String(orchestratorId)),
    true,
    'the mid-run dispatch restored the scope by orchestrator id',
  )

  const needYou = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  assert.equal(
    needYou.result.value.tasks.some(task => String(task.id).startsWith('run-dispatch-failed:')),
    false,
    'a successful lazy restore leaves no dispatch-failed need_you row',
  )
})

test('a dispatch failure after the Worker reservation moves the ghost running ticket to blocked', async () => {
  const dispatchModule = await import(
    pathToFileURL(join(host.workspace, 'lib', 'workspace-run', 'worker-dispatch.js')).href
  )
  const executions = []
  const updates = []
  const tasks = {
    async read() {
      return {
        workspace: '/tmp/orch-scope-ghost',
        feature: 'demo',
        task: { id: 'demo/01', execution: 'running', file: '/tmp/orch-scope-ghost/.scratch/demo/issues/01.md' },
      }
    },
    async setExecution(input) {
      executions.push(input)
      return {
        workspace: input.workspace ?? '/tmp/orch-scope-ghost',
        feature: 'demo',
        task: { id: 'demo/01', execution: 'blocked', file: '/tmp/orch-scope-ghost/.scratch/demo/issues/01.md' },
      }
    },
  }
  const run = {
    rt: {
      ctx: { logger: { warn() {} } },
      taskPackets: {},
      workers: {},
      tasks,
      integration: {},
      context: {},
    },
    input: {},
    agent: { id: 'orchestrator-ghost', options: {}, session: { header: { id: 'orchestrator-ghost' } } },
    root: '/tmp/orch-scope-ghost',
    feature: 'demo',
    runGrantId: 'grant-ghost',
    attempts: new Map([['demo/01', 1]]),
    plans: new Map(),
    warnings: [],
    stop: undefined,
  }
  const dispatch = dispatchModule.createWorkerDispatch(run, {
    syncCapacityWaitReason: async () => {},
    updateRunTask: async (taskId, patch) => { updates.push({ taskId, patch }) },
    persistProgress: async () => {},
    recordTaskResult: () => {},
  })

  await dispatch.handleSettled({ taskId: 'demo/01', error: new Error('the Worker activation failed') })

  assert.equal(run.stop.reason, 'dispatch-failed')
  assert.equal(executions.length, 1, 'the ghost running ticket is corrected exactly once')
  assert.deepEqual(executions[0], { agent: run.agent, feature: 'demo', task: 'demo/01', state: 'blocked' })
  assert.equal(updates.at(-1).patch.execution, 'blocked', 'the run record no longer claims the Task is running')
  assert.ok(
    run.warnings.some(warning => /still running when its dispatch failed/u.test(warning)),
    `the correction is explained: ${run.warnings.join(' ')}`,
  )
})

test('a ghost running ticket is blocked through an internal principal when the orchestrator binding is gone', async () => {
  const dispatchModule = await import(
    pathToFileURL(join(host.workspace, 'lib', 'workspace-run', 'worker-dispatch.js')).href
  )
  const missing = Object.assign(new Error('orchestrator-scope-missing: no durable grant'), {
    name: 'WorkspaceOperationError',
    code: 'orchestrator-scope-missing',
  })
  const executions = []
  const updates = []
  const bindingRefused = (input) => input.agent.id === 'orchestrator-ghost-lost'
  const tasks = {
    async read(input) {
      if (bindingRefused(input)) throw missing
      return {
        workspace: '/tmp/orch-scope-ghost-lost',
        feature: 'demo',
        task: { id: 'demo/01', execution: 'running', file: '/tmp/orch-scope-ghost-lost/.scratch/demo/issues/01.md' },
      }
    },
    async setExecution(input) {
      if (bindingRefused(input)) throw missing
      executions.push(input)
      return {
        workspace: '/tmp/orch-scope-ghost-lost',
        feature: 'demo',
        task: { id: 'demo/01', execution: 'blocked', file: '/tmp/orch-scope-ghost-lost/.scratch/demo/issues/01.md' },
      }
    },
  }
  const run = {
    rt: {
      ctx: { logger: { warn() {} } },
      taskPackets: {},
      workers: {},
      tasks,
      integration: {},
      context: {},
    },
    input: {},
    agent: { id: 'orchestrator-ghost-lost', options: {}, session: { header: { id: 'orchestrator-ghost-lost' } } },
    root: '/tmp/orch-scope-ghost-lost',
    feature: 'demo',
    runGrantId: 'grant-ghost-lost',
    attempts: new Map([['demo/01', 1]]),
    plans: new Map(),
    warnings: [],
    stop: undefined,
  }
  const dispatch = dispatchModule.createWorkerDispatch(run, {
    syncCapacityWaitReason: async () => {},
    updateRunTask: async (taskId, patch) => { updates.push({ taskId, patch }) },
    persistProgress: async () => {},
    recordTaskResult: () => {},
  })

  await dispatch.handleSettled({ taskId: 'demo/01', error: new Error('the Worker activation failed') })

  assert.equal(run.stop.reason, 'dispatch-failed')
  assert.equal(executions.length, 1)
  assert.match(
    String(executions[0].agent.id),
    /^superagent-run-recovery:/u,
    'the correction falls back to a run-scoped internal principal',
  )
  assert.equal(executions[0].state, 'blocked')
  assert.equal(updates.at(-1).patch.execution, 'blocked')
  assert.equal(
    orchestratorModule.orchestratorScopes.list().some(scope => String(scope.sessionId).startsWith('superagent-run-recovery:')),
    false,
    'the internal principal is released after the correction',
  )
})

test('a fixed orchestrator whose in-memory scope was dropped syncs the controller current model before the next delegate', async () => {
  const provider = nextProvider('scope-model-sync')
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
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-scope-model', ['repo-a'], provider)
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
  assert.ok(fixed?.sessionId)
  const orchestratorId = fixed.sessionId
  standbyGate.resolve()
  await waitUntil(() => ctx.agents.get(orchestratorId) === undefined, 'the finalisation standby turn to settle')
  assert.ok(orchestratorCalls.length > 0)
  assert.equal(orchestratorCalls[0].model, 'fake-model')

  // The next delegate must work from the durable grant/run state alone, not
  // from any in-memory orchestrator scope. The cold model sync therefore has
  // to use the subagent service and restore the role for the new grant.
  orchestratorModule.orchestratorScopes.release(orchestratorId)
  assert.equal(orchestratorModule.orchestratorScopes.has(orchestratorId), false)

  controller.model.select({ provider, model: 'fake-model-next' })
  const callsBeforeSwitch = orchestratorCalls.length
  const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(delegated.isError, false, delegated.text)
  const value = delegated.result.value
  assert.equal(value.orchestrator, orchestratorId)
  assert.equal(orchestratorModule.orchestratorScopes.has(orchestratorId), true,
    'the delegate re-registers the orchestrator scope for the new grant')
  assert.equal(orchestratorModule.orchestratorScopes.get(orchestratorId).grantId, value.grantId)
  assert.equal(orchestratorModule.orchestratorScopes.get(orchestratorId).plan.length, 1,
    'the restored scope carries the delegated Task Packet plan, not an empty fallback')

  await waitUntil(async () => {
    const record = (await new runModule.WorkspaceRunStore().read())
      .runs[runModule.workspaceRunStateKey(workspace, 'demo')]
    return record?.status === 'completed' && record?.grantId === value.grantId
  }, 'the scope-restored model-switch run to complete')
  await waitUntil(async () => (await new grantModule.RunGrantStore().read()).grants[value.grantId]?.status === 'revoked',
    'the new grant to be revoked at the terminal run')
  await waitUntil(() => ctx.agents.get(orchestratorId) === undefined, 'the fixed orchestrator to settle')

  const events = (await ctx.sessionQuery.readSession(orchestratorId)).events
  assert.equal(events.filter(event => event.type === 'model/selection').at(-1).data.model, 'fake-model-next',
    'the dropped-scope fixed orchestrator records the controller current model')
  assert.equal(
    orchestratorCalls.slice(callsBeforeSwitch).every(call => call.model === 'fake-model-next'),
    true,
  )
  assert.equal(workerCalls.length, 1)
  assert.equal(workerCalls[0].model, 'fake-model-next',
    'the Worker inherits the synchronised orchestrator model after the scope restore')
  const workerHeaders = (await ctx.sessionQuery.readSession(workerCalls[0].sessionId)).events
    .filter(event => event.type === 'request/header')
  assert.ok(workerHeaders.length > 0)
  assert.equal(workerHeaders.at(-1).data.header.config.model, 'fake-model-next')
})

test('a completed delegated run is not recorded as run-start-failed after its orchestrator scope is released', async () => {
  const provider = nextProvider('completed-scope-race')
  const finishGate = deferred()
  registerAdapter(provider, sameActivationRunDirector(finishGate))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('orch-scope-race', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  await writeTestSpec(workspace, 'demo')
  await followupUser(agent, 'run this feature')
  const controller = await ensureTestController(ctx, host, provider)

  const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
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

  orchestratorModule.orchestratorScopes.release(value.orchestrator)
  finishGate.resolve()
  await waitUntil(() => ctx.agents.get(value.orchestrator) === undefined, 'the orchestrator session to settle')
  await new Promise(resolve => setTimeout(resolve, 150))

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

test('after a run the subagent catalog distinguishes Orchestrator and Worker labels and shows the name-path hierarchy', async () => {
  const provider = nextProvider('labels')
  const finishGate = deferred()
  registerAdapter(provider, sameActivationRunDirector(finishGate))
  const { workspace } = await createBoundWorkspaceWithRepos('subagent-labels', ['repo-a'], provider)
  await writeTestSpec(workspace, 'demo')
  await writeTicket(workspace, 'demo', '01-build-widget.md')
  const controller = await ensureTestController(ctx, host, provider)

  const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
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

  try {
    const entries = await ctx.subagents.listDescendants(controller.id)
    const rows = entries.filter(entry => entry.kind === 'child')

    const orchestrator = rows.find(row => row.id === value.orchestrator)
    assert.ok(orchestrator, 'the controller Session catalog lists the orchestrator')
    assert.equal(orchestrator.label, 'Orchestrator · demo')
    assert.match(value.orchestratorName, /^orchestrator-demo-[a-z0-9]{8}$/u)
    assert.equal(orchestrator.name, value.orchestratorName)
    assert.equal(orchestrator.path, value.orchestratorName, 'the orchestrator is the first named path segment')
    assert.equal(orchestrator.depth, 1)

    const workers = rows.filter(row => row.parentId === value.orchestrator)
    assert.equal(workers.length, 1, 'the orchestrator catalog lists its Worker')
    const worker = workers[0]
    assert.equal(worker.label, 'Worker · demo/01')
    assert.match(worker.name, /^worker-demo-01-[a-z0-9]{8}$/u)
    assert.equal(worker.depth, 2)
    assert.equal(worker.parentId, value.orchestrator)
    assert.equal(
      worker.path,
      `${value.orchestratorName}/${worker.name}`,
      'the Worker path starts at the orchestrator and then the worker- prefix',
    )
    assert.notEqual(orchestrator.label, worker.label, 'the flat subagent column can tell the roles apart')
  } finally {
    finishGate.resolve()
  }

  await waitUntil(() => ctx.agents.get(value.orchestrator) === undefined, 'the orchestrator Session to settle')
})
