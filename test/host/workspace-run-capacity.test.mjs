import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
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
