import assert from 'node:assert/strict'
import { readFile, rm } from 'node:fs/promises'
import { test } from 'node:test'
import { callTool } from './helpers/workspace-fixture.mjs'
import { provisionTestOrchestrator } from './helpers/test-orchestrator-grant.mjs'
import {
  RECOVER_TOOL,
  createBoundWorkspace,
  loadLlmAdapter,
  nextProvider,
  openPluginHost,
  plan,
  prepareNoReportRunningTask,
  prepareValidReportRunningTasks,
  readRunState,
  registerAdapter,
  resumeMain,
  writeTicket,
} from './helpers/run-recovery-scenario.mjs'
import {
  deferred,
  report as workerReport,
  scriptedMain,
  scriptedWorker,
  ticketBody,
} from './helpers/workspace-run-script.mjs'

const RUN_TOOL = 'superagent_run'

async function waitUntil(predicate, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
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
    `the real Host injected the ${skillName} skill for the user message`,
  )
}

/**
 * Write the pre-restart ownership fields the way the old Host would have:
 * run record owner + heartbeat and the Workspace's durable activity lease.
 */
async function writeOwnership(host, scenario, { owner, heartbeatAt, heartbeatCount = 1, lease }) {
  const { WorkspaceRunStore, workspaceRunStateKey } = host.pluginModule
  await new WorkspaceRunStore().run(async (state) => {
    const record = state.runs[workspaceRunStateKey(scenario.workspace, scenario.feature)]
    assert.ok(record, 'the restart scenario left a run record to annotate')
    record.owner = owner
    record.heartbeatAt = heartbeatAt
    record.heartbeatCount = heartbeatCount
    if (lease === undefined) delete state.leases[scenario.workspace]
    else state.leases[scenario.workspace] = lease
  })
}

test('recovery refuses a fresh lease of a live holder, then reclaims an expired heartbeat and settles', async () => {
  const scenario = await prepareNoReportRunningTask('owner-expiry')
  const secondHost = await openPluginHost({ home: scenario.home })
  const resumed = await resumeMain(secondHost, scenario.planningSessionId, scenario.provider)
  try {
    const now = new Date().toISOString()
    await writeOwnership(secondHost, scenario, {
      owner: scenario.planningSessionId,
      heartbeatAt: now,
      heartbeatCount: 3,
      lease: {
        id: 'lease-before-restart',
        kind: 'run',
        holder: scenario.planningSessionId,
        acquiredAt: now,
        heartbeatAt: now,
        heartbeatCount: 3,
      },
    })
    assert.ok(secondHost.ctx.agents.get(scenario.planningSessionId), 'the recovered planning Session is live')

    const started = []
    const release = secondHost.ctx.on('subagent/start', info => { started.push(info) }, { global: true })
    let recovered
    try {
      const refused = await callTool(secondHost.ctx, resumed.agent, RECOVER_TOOL, { feature: scenario.feature })
      assert.equal(refused.isError, true, 'a fresh durable lease whose live holder still holds it is refused')
      assert.match(refused.text, /active|busy/i)
      assert.match(refused.text, new RegExp(scenario.planningSessionId, 'u'),
        'the refusal names the live lease holder')
      assert.match(refused.text, /heartbeat/iu)
      assert.match(refused.text, /live/iu)
      assert.match(await readFile(scenario.ticketPath, 'utf8'), /^\*\*Execution:\*\* running$/m,
        'the refused recovery leaves the running Task untouched')
      assert.equal(started.length, 0, 'the refusal launches nothing')

      // Simulate a holder that is still live but whose heartbeat stopped long
      // ago: the lease is now stale and reclaimable with a stated reason.
      const stale = new Date(Date.now() - 60_000).toISOString()
      await writeOwnership(secondHost, scenario, {
        owner: scenario.planningSessionId,
        heartbeatAt: stale,
        heartbeatCount: 3,
        lease: {
          id: 'lease-before-restart',
          kind: 'run',
          holder: scenario.planningSessionId,
          acquiredAt: stale,
          heartbeatAt: stale,
          heartbeatCount: 3,
        },
      })
      recovered = await callTool(secondHost.ctx, resumed.agent, RECOVER_TOOL, { feature: scenario.feature })
    } finally {
      release()
    }
    assert.equal(recovered.isError, false, recovered.text)
    const value = recovered.result.value
    assert.equal(value.tasks.length, 1)
    assert.equal(value.tasks[0].outcome, 'failed')
    assert.equal(value.tasks[0].execution, 'failed')
    assert.equal(value.runStateReconciled, true)
    assert.ok(
      value.warnings.some(line => /Reclaimed a stale Workspace recovery lease/iu.test(line)),
      `the stale lease reclaim is reported: ${value.warnings.join(' | ')}`,
    )
    assert.ok(
      value.warnings.some(line => /heartbeat/iu.test(line) && /timeout/iu.test(line)),
      'the reclaim reason states the heartbeat timeout',
    )
    assert.match(value.message, /No orchestrator Session was rebuilt/iu)
    assert.equal(started.length, 0, 'settling after restart launches no Worker and no orchestrator')

    const runState = await readRunState(secondHost, scenario.workspace, scenario.feature)
    assert.equal(runState?.status, 'stopped')
    assert.equal(runState?.stopReason, 'host-restart-recovery')
    assert.equal(runState?.owner, scenario.planningSessionId)
    const durable = await new secondHost.pluginModule.WorkspaceRunStore().read()
    assert.equal(durable.leases[scenario.workspace], undefined, 'the recovery releases its lease')
    assert.equal(secondHost.ctx.agents.get(scenario.planningSessionId)?.id, scenario.planningSessionId)
  } finally {
    await resumed.dispose()
    await secondHost.close()
    await rm(scenario.home, { recursive: true, force: true })
  }
})

test('restart recovery settles an orchestrator-owned run from Worker logs without rebuilding the orchestrator', async () => {
  const scenario = await prepareValidReportRunningTasks('owner-orchestrator', [
    { taskId: 'demo/01', report: workerReport() },
  ])
  const secondHost = await openPluginHost({ home: scenario.home })
  const resumed = await resumeMain(secondHost, scenario.planningSessionId, scenario.provider)
  try {
    const orchestrator = 'orchestrator-before-restart'
    const now = new Date().toISOString()
    await writeOwnership(secondHost, scenario, {
      owner: orchestrator,
      heartbeatAt: now,
      heartbeatCount: 4,
      lease: {
        id: 'lease-orchestrator',
        kind: 'run',
        holder: orchestrator,
        acquiredAt: now,
        heartbeatAt: now,
        heartbeatCount: 4,
      },
    })
    assert.equal(secondHost.ctx.agents.get(orchestrator), undefined,
      'the orchestrator Session did not survive the Host restart')

    const started = []
    const release = secondHost.ctx.on('subagent/start', info => { started.push(info) }, { global: true })
    let recovered
    try {
      recovered = await callTool(secondHost.ctx, resumed.agent, RECOVER_TOOL, { feature: scenario.feature })
    } finally {
      release()
    }
    assert.equal(recovered.isError, false, recovered.text)
    const value = recovered.result.value
    assert.equal(value.tasks.length, 1)
    assert.equal(value.tasks[0].outcome, 'recorded')
    assert.equal(value.tasks[0].reportStatus, 'done')
    assert.equal(value.tasks[0].execution, 'review', 'the valid Worker Report settles the Task into review')
    assert.equal(value.runStateReconciled, true)
    assert.ok(
      value.warnings.some(line => /Reclaimed a stale Workspace recovery lease/iu.test(line)
        && /not live/iu.test(line)),
      `the reclaim reason names the inactive holder: ${value.warnings.join(' | ')}`,
    )
    assert.equal(started.length, 0, 'recovery dispatches no Worker and rebuilds no orchestrator')
    assert.equal(secondHost.ctx.agents.get(orchestrator), undefined,
      'recovery never recreates the orchestrator Session')

    const ticket = await readFile(scenario.tasks[0].ticketPath, 'utf8')
    assert.match(ticket, /^\*\*Execution:\*\* review$/m)
    assert.match(ticket, /^\*\*Reports:\*\* 1:done$/m)
    assert.match(ticket, /^- \*\*Reference:\*\* worker-session:/mu)

    const runState = await readRunState(secondHost, scenario.workspace, scenario.feature)
    assert.equal(runState?.status, 'stopped')
    assert.equal(runState?.stopReason, 'host-restart-recovery')
    assert.equal(runState?.owner, orchestrator, 'the recorded owner is preserved, not replaced')
    assert.equal(runState?.heartbeatAt, now)
    const durable = await new secondHost.pluginModule.WorkspaceRunStore().read()
    assert.equal(durable.leases[scenario.workspace], undefined, 'recovery releases the reclaimed lease')
  } finally {
    await resumed.dispose()
    await secondHost.close()
    await rm(scenario.home, { recursive: true, force: true })
  }
})

test('a live gated run writes owner and advancing heartbeats and stops them when the run ends', async () => {
  const host = await openPluginHost({
    config: { run: { heartbeatIntervalMs: 100, heartbeatTimeoutMs: 5_000 } },
  })
  try {
    const LlmAdapter = await loadLlmAdapter(host)
    const provider = nextProvider('owner-heartbeat')
    const gate = deferred()
    let workerStarted = false
    registerAdapter(host.ctx, LlmAdapter, provider, scriptedMain({
      worker: scriptedWorker({
        'demo/01': {
          gates: [gate.promise],
          onStart() { workerStarted = true },
        },
      }),
    }))
    const bound = await createBoundWorkspace(host, 'owner-heartbeat', ['repo-a'], provider)
    const feature = 'demo'
    await writeTicket(bound.workspace, feature, '01-build-widget.md', ticketBody('01', 'Build widget'))
    await followupUser(bound.agent, '/workspace-run')
    const issued = await provisionTestOrchestrator(bound.agent, feature)

    const { WorkspaceRunStore, workspaceRunStateKey, workspaceRunLeaseKey } = host.pluginModule
    const store = new WorkspaceRunStore()
    const key = workspaceRunStateKey(bound.workspace, feature)
    const readRecord = async () => (await store.read()).runs[key]
    const leaseKey = workspaceRunLeaseKey(bound.workspace, feature)
    const readLease = async () => (await store.read()).leases[leaseKey]

    const runPromise = callTool(host.ctx, bound.agent, RUN_TOOL, {
      action: 'start',
      feature,
      grantId: issued.grantId,
      plan: [plan(feature, '01')],
    })
    await waitUntil(() => workerStarted, 'the gated Worker to start')

    // Read the run record and the lease from one state snapshot so an
    // intervening heartbeat cannot make the two counts disagree.
    const snapshot = await store.read()
    const running = snapshot.runs[key]
    const lease = snapshot.leases[leaseKey]
    console.error('STATE ' + JSON.stringify({ status: running?.status, owner: running?.owner, agent: String(bound.agent.id), leaseHolder: lease?.holder, leaseKind: lease?.kind, hb: running?.heartbeatAt, hbCount: running?.heartbeatCount, leaseHbc: lease?.heartbeatCount }))
    assert.equal(running?.status, 'running')
    assert.equal(running?.owner, String(bound.agent.id),
      'a planning-Session-started run records its owner Session')
    assert.ok(Number.isFinite(Date.parse(running?.heartbeatAt ?? '')), 'the run record carries a heartbeat timestamp')
    const firstCount = running?.heartbeatCount ?? 0
    assert.equal(lease?.kind, 'run')
    assert.equal(lease?.holder, String(bound.agent.id), 'the durable lease names the run owner as holder')
    assert.equal(lease?.heartbeatCount, firstCount)

    await waitUntil(
      async () => ((await readRecord())?.heartbeatCount ?? 0) > firstCount,
      'the run heartbeat to advance',
    )
    assert.ok((await readLease())?.heartbeatCount > (lease?.heartbeatCount ?? 0),
      'the durable lease heartbeat advances with the run record heartbeat')

    const refused = await callTool(host.ctx, bound.agent, RECOVER_TOOL, { feature })
    assert.equal(refused.isError, true, 'recovery is refused while the live run lease is fresh')
    assert.match(refused.text, /active|busy/i)
    assert.match(refused.text, /heartbeat/iu)

    gate.resolve()
    const result = await runPromise
    assert.equal(result.isError, false, result.text)
    assert.equal(result.result.value.status, 'completed')
    await waitUntil(async () => (await readRecord())?.status === 'completed', 'the run to finalize')
    assert.equal(await readLease(), undefined, 'the terminal run releases its durable lease')

    const finished = await readRecord()
    const finalCount = finished?.heartbeatCount ?? 0
    await new Promise(resolve => setTimeout(resolve, 350))
    assert.equal((await readRecord())?.heartbeatCount, finalCount,
      'no heartbeat is written after the run ends')
    assert.equal((await readRecord())?.owner, String(bound.agent.id))
  } finally {
    await host.close()
    await rm(host.home, { recursive: true, force: true })
  }
})

test('a stale lease is reclaimed on start, but a running Task referencing its Worker still blocks new work', async () => {
  const scenario = await prepareNoReportRunningTask('owner-running-block')
  const secondHost = await openPluginHost({ home: scenario.home })
  const resumed = await resumeMain(secondHost, scenario.planningSessionId, scenario.provider)
  try {
    const orchestrator = 'orchestrator-before-restart'
    const now = new Date().toISOString()
    await writeOwnership(secondHost, scenario, {
      owner: orchestrator,
      heartbeatAt: now,
      heartbeatCount: 2,
      lease: {
        id: 'lease-before-restart',
        kind: 'run',
        holder: orchestrator,
        acquiredAt: now,
        heartbeatAt: now,
        heartbeatCount: 2,
      },
    })
    const ticketBefore = await readFile(scenario.ticketPath, 'utf8')
    assert.match(ticketBefore, /^\*\*Execution:\*\* running$/m)
    assert.match(ticketBefore, new RegExp(`^\\*\\*Worker:\\*\\* ${scenario.workerId}$`, 'mu'))

    const started = []
    const release = secondHost.ctx.on('subagent/start', info => { started.push(info) }, { global: true })
    let result
    try {
      await followupUser(resumed.agent, '/workspace-run')
      const issued = await provisionTestOrchestrator(resumed.agent, scenario.feature)
      result = await callTool(secondHost.ctx, resumed.agent, RUN_TOOL, {
        action: 'start',
        feature: scenario.feature,
        grantId: issued.grantId,
        plan: [],
      })
    } finally {
      release()
    }
    assert.equal(result.isError, false, result.text)
    assert.equal(result.result.value.status, 'stopped')
    assert.equal(result.result.value.stopReason, 'running-task',
      'the existing running Task still stops the new run before dispatch')
    assert.match(result.result.value.stopMessage, new RegExp(scenario.workerId, 'u'),
      'the stop names the Worker the running Task still references')
    assert.ok(
      result.result.value.warnings.some(line => /Reclaimed a stale .*lease/iu.test(line)),
      'the start reports that it reclaimed the stale lease before it stopped',
    )
    assert.equal(started.length, 0, 'the blocked start dispatches no Worker')
    assert.equal(await readFile(scenario.ticketPath, 'utf8'), ticketBefore,
      'the running Task keeps its Execution and Worker reference')
    const runState = await readRunState(secondHost, scenario.workspace, scenario.feature)
    assert.equal(runState?.status, 'stopped')
    assert.equal(runState?.stopReason, 'running-task')
    assert.equal(runState?.owner, String(resumed.agent.id),
      'the blocked start records the Session that attempted it as owner')
    const durable = await new secondHost.pluginModule.WorkspaceRunStore().read()
    assert.equal(durable.leases[secondHost.pluginModule.workspaceRunLeaseKey(scenario.workspace, scenario.feature)], undefined, 'the stopped run released its lease')
  } finally {
    await resumed.dispose()
    await secondHost.close()
    await rm(scenario.home, { recursive: true, force: true })
  }
})
