import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { callTool } from './helpers/workspace-fixture.mjs'
import { ensureTestController, writeTestSpec } from './helpers/test-controller.mjs'
import { deferred, runPlan } from './helpers/workspace-run-script.mjs'
import {
  RUN_TOOL,
  TASK_TOOL,
  createBoundWorkspaceWithRepos,
  ctx,
  freshDir,
  grantModule,
  host,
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
