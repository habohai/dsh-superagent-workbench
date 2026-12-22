import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool, createWorkbenchWorkspace } from './helpers/workspace-fixture.mjs'
import {
  deferred,
  emitText,
  runPlan,
  scriptedMain,
  scriptedWorker,
  ticketBody,
  waitFor,
} from './helpers/workspace-run-script.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'

let host
let ctx
let LlmAdapter
const handles = []

before(async () => {
  host = await openRealHost({
    extraPatch: `- id: subagent
  config:
    maxDepth: 2
    maxActiveSubagents: 2
`,
  })
  ctx = host.ctx
  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  ;({ LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  ))
})

after(async () => {
  for (const handle of handles.reverse()) await handle.dispose()
  await host?.close()
})

async function createBoundWorkspace(label, provider) {
  const base = await mkdtemp(join(host.home, `${label}-`))
  const workspace = join(base, 'workspace')
  await createWorkbenchWorkspace(workspace, {
    title: `${label} workbench`,
    repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: 'feature/run-capacity' }],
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

async function writeTicket(workspace, number, title) {
  const directory = join(workspace, '.scratch', 'demo', 'issues')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, `${number}-task.md`), ticketBody(number, title), 'utf8')
}

function registerAdapter(provider, handler) {
  class ScriptedAdapter extends LlmAdapter {
    async *stream(options) {
      yield* handler(options)
    }
  }
  ctx.llm.registerAdapter([provider], new ScriptedAdapter())
}

test('obeys the DSH subagent capacity even when Config allows more Workers', async () => {
  const provider = 'run-capacity'
  const gates = {
    'demo/01': deferred(),
    'demo/02': deferred(),
    'demo/03': deferred(),
  }
  const starts = []
  const active = new Set()
  let maxActive = 0
  const worker = scriptedWorker(Object.fromEntries(['01', '02', '03'].map(number => [
    `demo/${number}`,
    {
      gates: [gates[`demo/${number}`].promise],
      onStart(info) {
        starts.push(info.taskId)
        active.add(info.taskId)
        maxActive = Math.max(maxActive, active.size)
      },
      onEnd(info) {
        active.delete(info.taskId)
      },
    },
  ])))
  registerAdapter(provider, scriptedMain({
    ctx,
    mainRunArgs: {
      action: 'start',
      plan: ['01', '02', '03'].map(number => runPlan('demo', number)),
    },
    worker,
  }))
  const { workspace, agent } = await createBoundWorkspace('run-capacity', provider)
  await writeTicket(workspace, '01', 'First')
  await writeTicket(workspace, '02', 'Second')
  await writeTicket(workspace, '03', 'Third')

  assert.equal(ctx.subagents.capacityOf(agent).limit, 2)

  agent.followup({
    id: 'capacity-user',
    role: 'user',
    content: [{ type: 'text', text: 'run this feature' }],
    source: { kind: 'user' },
  })
  const idle = agent.whenIdle()

  await waitFor(() => starts.length === 2, 'two Workers under DSH capacity')
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(starts.length, 2, 'the DSH capacity limit prevents a third Worker')
  assert.equal(maxActive, 2)

  gates['demo/01'].resolve()
  await waitFor(() => starts.includes('demo/03'), 'the third Worker after DSH capacity frees')
  assert.equal(maxActive, 2)
  gates['demo/02'].resolve()
  gates['demo/03'].resolve()
  await idle
})

test('a blocked orchestrator holds a DSH slot without squeezing Worker capacity', async () => {
  // DSH maxActiveSubagents 5 leaves room for one blocked orchestrator, the
  // calling orchestrator and worker.maxConcurrent 3 Workers.
  const capacityHost = await openRealHost({
    extraPatch: `- id: subagent
  config:
    maxDepth: 2
    maxActiveSubagents: 5
`,
  })
  const adapters = []
  let activation
  let mainHandle
  let orchestratorScopes
  let blockedGate
  let blockedId
  try {
    const capacityCtx = capacityHost.ctx
    const pluginModule = await import(pathToFileURL(join(capacityHost.workspace, 'lib', 'index.js')).href)
    await capacityCtx.plugin(pluginModule, pluginModule.Config({}))
    const { LlmAdapter: CapacityLlmAdapter } = await import(
      pathToFileURL(join(capacityHost.install, '..', 'dsh-llm', 'lib', 'index.js')).href
    )
    ;({ orchestratorScopes } = await import(
      pathToFileURL(join(capacityHost.workspace, 'lib', 'orchestrator.js')).href
    ))

    const registerOn = (provider, handler) => {
      class ScriptedAdapter extends CapacityLlmAdapter {
        async *stream(options) {
          yield* handler(options)
        }
      }
      adapters.push(capacityCtx.llm.registerAdapter([provider], new ScriptedAdapter()))
    }

    const gates = {
      'demo/01': deferred(),
      'demo/02': deferred(),
      'demo/03': deferred(),
    }
    const starts = []
    const worker = scriptedWorker(Object.fromEntries(['01', '02', '03'].map(number => [
      `demo/${number}`,
      {
        gates: [gates[`demo/${number}`].promise],
        onStart(info) {
          starts.push(info.taskId)
        },
      },
    ])))
    registerOn('run-capacity-blocked', scriptedMain({
      ctx: capacityCtx,
      mainRunArgs: {
        action: 'start',
        plan: ['01', '02', '03'].map(number => runPlan('demo', number)),
      },
      worker,
    }))

    // A second scripted provider blocks one orchestrator child's model turn
    // behind this gate, keeping its DSH subagent slot occupied.
    blockedGate = deferred()
    registerOn('run-capacity-blocked-orchestrator', async function* blockedOrchestrator() {
      await blockedGate.promise
      yield* emitText('blocked orchestrator released')
    })

    const base = await mkdtemp(join(capacityHost.home, 'run-capacity-blocked-'))
    const workspace = join(base, 'workspace')
    await createWorkbenchWorkspace(workspace, {
      title: 'run-capacity-blocked workbench',
      repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: 'feature/run-capacity' }],
    })
    mainHandle = await capacityCtx.agents.create({
      sessionId: 'run-capacity-blocked-main',
      meta: { cwd: base },
      agentOptions: { provider: 'run-capacity-blocked', model: 'fake-model' },
    })
    const agent = mainHandle.agent
    const entered = await callTool(capacityCtx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
    assert.equal(entered.isError, false, entered.text)
    await writeTicket(workspace, '01', 'First')
    await writeTicket(workspace, '02', 'Second')
    await writeTicket(workspace, '03', 'Third')

    const blockedDir = await mkdtemp(join(capacityHost.home, 'run-capacity-blocked-child-'))
    activation = await capacityCtx.subagents.startActivation({
      provider: 'spawn',
      label: 'Blocked orchestrator',
      name: 'blocked-orchestrator',
      parent: agent,
      signal: new AbortController().signal,
      cwd: blockedDir,
      prompt: [{ type: 'text', text: 'hold a DSH subagent slot while blocked' }],
      delivery: 'caller',
      agentOptions: { provider: 'run-capacity-blocked-orchestrator', model: 'fake-model' },
    })
    blockedId = String(activation.childId)
    orchestratorScopes.register({
      sessionId: blockedId,
      workspace,
      feature: 'demo',
      grantId: 'blocked-orchestrator-grant',
      authorizedBy: String(agent.id),
      name: 'blocked-orchestrator',
      plan: [],
      startedAt: new Date().toISOString(),
      started: false,
    })
    assert.ok(capacityCtx.agents.get(blockedId), 'the blocked orchestrator Session is live')
    assert.equal(capacityCtx.subagents.capacityOf(agent).limit, 5)
    assert.equal(capacityCtx.subagents.capacityOf(agent).running, 1,
      'the blocked orchestrator occupies one DSH subagent slot')

    agent.followup({
      id: 'capacity-blocked-user',
      role: 'user',
      content: [{ type: 'text', text: 'run this feature beside the blocked orchestrator' }],
      source: { kind: 'user' },
    })
    const idle = agent.whenIdle()

    await waitFor(() => starts.length === 3, 'all worker.maxConcurrent Workers beside the blocked orchestrator')
    assert.deepEqual([...starts].sort(), ['demo/01', 'demo/02', 'demo/03'])
    assert.equal(capacityCtx.subagents.capacityOf(agent).running, 4,
      'blocked orchestrator + three Workers share the five-slot pool')

    for (const number of ['01', '02', '03']) gates[`demo/${number}`].resolve()
    await idle

    const status = await callTool(capacityCtx, agent, 'superagent_run', { action: 'status' })
    assert.equal(status.isError, false, status.text)
    assert.equal(status.result.value.run.maxConcurrent, 3,
      'a blocked orchestrator does not reduce the sampled Worker capacity')
    assert.equal(status.result.value.status, 'completed')

    blockedGate.resolve()
    await activation.result
  } finally {
    blockedGate?.resolve()
    if (orchestratorScopes !== undefined) {
      if (blockedId !== undefined) orchestratorScopes.release(blockedId)
      if (mainHandle !== undefined) orchestratorScopes.release(String(mainHandle.agent.id))
    }
    for (const dispose of adapters.reverse()) {
      try {
        dispose()
      } catch {
        // The Host may already have disposed the adapter registration.
      }
    }
    try {
      await activation?.dispose()
    } catch {
      // The activation may already have settled.
    }
    await mainHandle?.dispose()
    await capacityHost.close()
  }
})

test('a run resolved to zero Worker slots reports ready tickets as waiting for a slot under no-progressable-work', async () => {
  // maxActiveSubagents 1 and one live child subagent fill the DSH pool, so a
  // run started by the Domain Lead resolves to maxConcurrent 0.
  const capacityHost = await openRealHost({
    extraPatch: `- id: subagent
  config:
    maxDepth: 2
    maxActiveSubagents: 1
`,
  })
  const adapters = []
  let holder
  let mainHandle
  let holderGate
  try {
    const capacityCtx = capacityHost.ctx
    const pluginModule = await import(pathToFileURL(join(capacityHost.workspace, 'lib', 'index.js')).href)
    await capacityCtx.plugin(pluginModule, pluginModule.Config({}))
    const { LlmAdapter: CapacityLlmAdapter } = await import(
      pathToFileURL(join(capacityHost.install, '..', 'dsh-llm', 'lib', 'index.js')).href
    )
    const registerOn = (provider, handler) => {
      class ScriptedAdapter extends CapacityLlmAdapter {
        async *stream(options) {
          yield* handler(options)
        }
      }
      adapters.push(capacityCtx.llm.registerAdapter([provider], new ScriptedAdapter()))
    }

    registerOn('slot-zero-main', scriptedMain({
      ctx: capacityCtx,
      mainRunArgs: { action: 'start', plan: [runPlan('demo', '01')] },
      worker: scriptedWorker({}),
    }))
    holderGate = deferred()
    registerOn('slot-zero-holder', async function* holderModel() {
      await holderGate.promise
      yield* emitText('holder released')
    })

    const base = await mkdtemp(join(capacityHost.home, 'slot-zero-'))
    const workspace = join(base, 'workspace')
    await createWorkbenchWorkspace(workspace, {
      title: 'slot zero workbench',
      repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: 'feature/slot-zero' }],
    })
    mainHandle = await capacityCtx.agents.create({
      sessionId: 'slot-zero-main',
      meta: { cwd: base },
      agentOptions: { provider: 'slot-zero-main', model: 'fake-model' },
    })
    const agent = mainHandle.agent
    const entered = await callTool(capacityCtx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
    assert.equal(entered.isError, false, entered.text)

    const ticketDir = join(workspace, '.scratch', 'demo', 'issues')
    await mkdir(ticketDir, { recursive: true })
    await writeFile(join(ticketDir, '01-task.md'), ticketBody('01', 'First'), 'utf8')

    const holderDir = await mkdtemp(join(capacityHost.home, 'slot-zero-holder-'))
    holder = await capacityCtx.subagents.startActivation({
      provider: 'spawn',
      label: 'Slot holder',
      name: 'slot-holder',
      parent: agent,
      signal: new AbortController().signal,
      cwd: holderDir,
      prompt: [{ type: 'text', text: 'hold the only DSH subagent slot' }],
      delivery: 'caller',
      agentOptions: { provider: 'slot-zero-holder', model: 'fake-model' },
    })
    await waitFor(() => capacityCtx.subagents.capacityOf(agent).running === 1, 'the holder child to occupy the only slot')

    agent.followup({
      id: 'slot-zero-user',
      role: 'user',
      content: [{ type: 'text', text: 'run this feature' }],
      source: { kind: 'user' },
    })
    const idle = agent.whenIdle()
    await idle

    const status = await callTool(capacityCtx, agent, 'superagent_run', { action: 'status' })
    assert.equal(status.isError, false, status.text)
    assert.equal(status.result.value.run?.maxConcurrent, 0, 'the run resolved to zero free Worker slots')
    assert.equal(status.result.value.run?.status, 'stopped')
    assert.equal(status.result.value.run?.stopReason, 'no-progressable-work')
    assert.match(status.result.value.run?.stopMessage ?? '', /No progressable work remains/u)
    assert.match(status.result.value.run?.stopMessage ?? '', /demo\/01 \(pending\) is waiting for a free Worker slot/u)
    assert.match(status.result.value.run?.stopMessage ?? '', /later run or wake resumes from the ready frontier/u)

    holderGate.resolve()
    await holder?.result
    holder = undefined
  } finally {
    holderGate?.resolve()
    for (const dispose of adapters.reverse()) {
      try {
        dispose()
      } catch {
        // The Host may already have disposed the adapter registration.
      }
    }
    try {
      await holder?.dispose()
    } catch {
      // The activation may already have settled.
    }
    await mainHandle?.dispose()
    await capacityHost.close()
  }
})
