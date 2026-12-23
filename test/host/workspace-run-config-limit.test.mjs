import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool, createWorkbenchWorkspace } from './helpers/workspace-fixture.mjs'
import {
  deferred,
  runPlan,
  scriptedMain,
  scriptedWorker,
  ticketBody,
  waitFor,
} from './helpers/workspace-run-script.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const RUN_TOOL = 'superagent_run'

let host
let ctx
let LlmAdapter
const handles = []

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({ worker: { maxConcurrent: 2 } }))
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
    repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: 'feature/run-limit' }],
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
  const calls = []
  class ScriptedAdapter extends LlmAdapter {
    async *stream(options) {
      calls.push(options)
      yield* handler(options)
    }
  }
  ctx.llm.registerAdapter([provider], new ScriptedAdapter())
  return calls
}

test('honours the configured worker.maxConcurrent below the default', async () => {
  const provider = 'run-config-limit'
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
  const { workspace, agent } = await createBoundWorkspace('run-config-limit', provider)
  await writeTicket(workspace, '01', 'First')
  await writeTicket(workspace, '02', 'Second')
  await writeTicket(workspace, '03', 'Third')

  agent.followup({
    id: 'config-limit-user',
    role: 'user',
    content: [{ type: 'text', text: 'run this feature' }],
    source: { kind: 'user' },
  })
  const idle = agent.whenIdle()

  await waitFor(() => starts.length === 2, 'two Workers under the configured limit')
  assert.deepEqual([...starts].sort(), ['demo/01', 'demo/02'])
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(starts.length, 2, 'Config worker.maxConcurrent=2 prevents a third Worker')
  assert.equal(maxActive, 2)
  assert.match(await readFile(join(workspace, '.scratch', 'demo', 'issues', '03-task.md'), 'utf8'),
    /^\*\*Execution:\*\* pending$/m, 'the third ticket is still pending, not dispatched yet')

  // The saturated maxConcurrent is a real Worker-slot wait, not a silent idle:
  // the feature-state projection (the waiting board's data source) surfaces
  // the ready pending ticket as stage waiting with waitingOn.kind 'slot'.
  const state = await callTool(ctx, agent, 'superagent_status', { feature: 'demo' })
  assert.equal(state.isError, false, state.text)
  const waitingTask = state.result.value.tasks.find(task => task.id === 'demo/03')
  assert.ok(waitingTask, 'the third ticket is in the feature-state projection')
  assert.equal(waitingTask.execution, 'pending')
  assert.equal(waitingTask.stage, 'waiting')
  assert.deepEqual(waitingTask.waitingOn, { kind: 'slot', ref: '' })
  assert.equal(state.result.value.tasks.find(task => task.id === 'demo/01')?.stage, 'working',
    'a running Worker is still working, not waiting')
  assert.equal(state.result.value.tasks.find(task => task.id === 'demo/02')?.stage, 'working')

  const readiness = await callTool(ctx, agent, 'superagent_task', { action: 'readiness', feature: 'demo' })
  assert.equal(readiness.isError, false, readiness.text)
  assert.deepEqual(readiness.result.value.ready, [],
    'the saturated run holds the remaining ready tickets back from the dispatch frontier')
  const waitingRead = readiness.result.value.tasks.find(task => task.id === 'demo/03')
  assert.equal(waitingRead?.stage, 'waiting')
  assert.deepEqual(waitingRead?.waitingOn, { kind: 'slot', ref: '' })

  gates['demo/01'].resolve()
  await waitFor(() => starts.includes('demo/03'), 'the third Worker after a slot frees')
  assert.equal(maxActive, 2)
  gates['demo/02'].resolve()
  gates['demo/03'].resolve()
  await idle

  const status = await callTool(ctx, agent, RUN_TOOL, { action: 'status' })
  assert.equal(status.isError, false, status.text)
  assert.equal(status.result.value.run.maxConcurrent, 2)
  assert.equal(status.result.value.status, 'completed')
})
