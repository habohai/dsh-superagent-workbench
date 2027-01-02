/**
 * Real Host coverage for the two explicit stop modes.
 *
 * Soft stop (the default) stops dispatching new Tasks and lets the running
 * Workers finish. Hard stop cancels the running Worker activations through
 * ancestor authority, moves their running Tickets to blocked (never failed)
 * with the task-branch commits and scene preserved, releases the Workspace
 * lease, and makes a new run start immediately possible.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  callPanel,
  callTool,
  createWorkbenchWorkspace,
  runGit,
} from './helpers/workspace-fixture.mjs'
import { provisionTestOrchestrator } from './helpers/test-orchestrator-grant.mjs'
import { ensureTestController, writeTestSpec } from './helpers/test-controller.mjs'
import {
  latestNotificationGrantId,
RUN_TOOL,
  deferred,
  emitReport,
  emitText,
  emitToolCall,
  report,
  runPlan,
  ticketBody,
  waitFor,
} from './helpers/workspace-run-script.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'

let host
let ctx
let LlmAdapter
let runModule
let grantModule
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
  // One Worker slot keeps a second ready Task pending while the first runs, so
  // "no new dispatch after a stop" is observable.
  await ctx.plugin(pluginModule, pluginModule.Config({ worker: { maxConcurrent: 1 } }))
  ;({ LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  ))
  runModule = await import(pathToFileURL(join(host.workspace, 'lib', 'workspace-run.js')).href)
  grantModule = await import(pathToFileURL(join(host.workspace, 'lib', 'run-grant.js')).href)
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

async function createBoundWorkspace(label, provider) {
  const base = await freshDir(label)
  const workspace = join(base, 'workspace')
  await createWorkbenchWorkspace(workspace, {
    title: `${label} workbench`,
    repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: `feature/${label}-0` }],
  })
  const agent = await newAgent(`${label}-main`, base, provider)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  return { base, workspace: await realpath(workspace), agent }
}

async function writeTicket(workspace, feature, fileName, content) {
  const directory = join(workspace, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  const path = join(directory, fileName)
  await writeFile(path, content, 'utf8')
  return path
}

function nextProvider(label) {
  adapterCounter += 1
  return `stop-${label}-${adapterCounter}`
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

function registerAdapter(provider, director) {
  const mainCalls = []
  const orchestratorCalls = []
  class ScriptedAdapter extends LlmAdapter {
    async *stream(options) {
      if (options.purpose === 'session-title') {
        yield* emitText('title')
        return
      }
      const toolNames = (options.tools ?? []).map(tool => tool.name)
      if (/# Task Packet \S+ — /u.test(messageText(options))) {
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

async function followupUser(agent, text) {
  agent.followup({
    id: `user-${Math.random().toString(36).slice(2)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
  await agent.whenIdle()
}

async function waitUntil(predicate, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

function withTimeout(promise, timeoutMs, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), timeoutMs)
      timer.unref?.()
    }),
  ])
}

async function callRunCommand(agent, payload) {
  const line = `/superagent-run ${JSON.stringify(payload)}`
  const execution = await ctx.commands.execute(agent, line, [], new AbortController().signal)
  const result = execution?.result
  if (result?.kind === 'error') return { ok: false, text: result.text, value: undefined }
  let value
  try {
    value = JSON.parse(result?.text ?? '')
  } catch {
    value = undefined
  }
  return { ok: true, text: result?.text ?? '', value }
}

function parseWorkerPrompt(options) {
  const text = messageText(options)
  return {
    text,
    taskId: /# Task Packet (\S+) —/u.exec(text)?.[1],
    cwd: /^- Working directory: (.+)$/mu.exec(text)?.[1]?.trim(),
    worktrees: [...text.matchAll(/^  - Task worktree: (.+)$/gmu)].map(match => match[1].trim()),
  }
}

async function commitWorkerWorktrees(info, taskId, marker) {
  const number = taskId.split('/').pop() ?? 'task'
  const file = `src/task-${number}.ts`
  for (const worktree of info.worktrees) {
    await mkdir(join(worktree, 'src'), { recursive: true })
    await writeFile(join(worktree, file), `${marker} ${taskId} ${basename(worktree)}\n`, 'utf8')
    runGit(['add', file], worktree)
    runGit(['commit', '-q', '-m', `${marker} ${taskId} ${basename(worktree)}`], worktree)
  }
}

/**
 * A scripted Worker that can be held open and that observes the LLM request
 * abort signal, so a hard stop really stops the Worker's current turn.
 */
function stopScriptedWorker(behaviors = {}) {
  const calls = new Map()
  return async function* worker(options) {
    const info = parseWorkerPrompt(options)
    assert.ok(info.taskId, 'the Worker received a parseable Task Packet')
    const behavior = behaviors[info.taskId] ?? {}
    const attempt = (calls.get(info.taskId) ?? 0) + 1
    calls.set(info.taskId, attempt)
    behavior.onStart?.({ ...info, attempt })
    if (behavior.commitOnStart === true) {
      await commitWorkerWorktrees(info, info.taskId, 'partial')
      behavior.onCommitted?.({ ...info, attempt })
    }
    if (behavior.gate !== undefined) {
      await new Promise((resolve) => {
        const signal = options.signal
        let settled = false
        const finish = () => {
          if (!settled) {
            settled = true
            resolve()
          }
        }
        if (signal?.aborted === true) {
          behavior.onAbort?.({ ...info, attempt })
          finish()
          return
        }
        signal?.addEventListener('abort', () => {
          behavior.onAbort?.({ ...info, attempt })
          finish()
        }, { once: true })
        behavior.gate.promise.then(() => {
          behavior.onGateReleased?.({ ...info, attempt })
          finish()
        })
      })
      if (options.signal?.aborted === true) return
    }
    const reports = behavior.reports ?? [report()]
    let value = reports[Math.min(attempt - 1, reports.length - 1)] ?? report()
    if (value.status === 'done' && behavior.commit !== false) {
      await commitWorkerWorktrees(info, info.taskId, 'task')
      if (value.commits === undefined) {
        value = {
          ...value,
          commits: info.worktrees.map(worktree => runGit(['rev-parse', 'HEAD'], worktree).trim()),
        }
      }
    }
    behavior.onEnd?.({ ...info, attempt })
    yield* emitReport(value)
  }
}

function directMainDirector(worker) {
  return {
    worker,
    main: async function* () {
      yield* emitText('main acknowledged')
    },
  }
}

async function issueGrant(agent, feature) {
  const provisioned = await provisionTestOrchestrator(agent, feature)
  return provisioned.grantId
}

async function runRecord(workspace, feature) {
  return (await new runModule.WorkspaceRunStore().read())
    .runs[runModule.workspaceRunStateKey(workspace, feature)]
}

test('hard stop cancels the running Worker, blocks the Ticket, releases the lease, and a new start begins immediately', async () => {
  const provider = nextProvider('hard')
  const gate = deferred()
  const signals = { aborted: 0 }
  const starts = []
  const worker = stopScriptedWorker({
    'demo/01': {
      gate,
      commitOnStart: true,
      onStart(info) { starts.push(info.taskId) },
      onAbort() { signals.aborted += 1 },
    },
    'demo/02': {
      onStart(info) { starts.push(info.taskId) },
    },
  })
  registerAdapter(provider, directMainDirector(worker))
  const { workspace, agent } = await createBoundWorkspace('stop-hard', provider)
  const ticket01 = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  await writeTicket(workspace, 'demo', '02-second.md', ticketBody('02', 'Second widget'))
  const plan = [runPlan('demo', '01'), runPlan('demo', '02')]

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const startPromise = callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId,
    plan,
  })

  await waitFor(() => starts.length === 1, 'the first Worker to start')
  assert.equal(starts[0], 'demo/01')
  assert.match(await readFile(ticket01, 'utf8'), /^\*\*Execution:\*\* running$/m)
  assert.equal(starts.length, 1, 'the second ready Task waits for its slot under maxConcurrent 1')

  const runningTicket = await readFile(ticket01, 'utf8')
  const workerId = /^\*\*Worker:\*\* (.+)$/m.exec(runningTicket)?.[1]
  assert.ok(workerId && workerId !== 'none', 'the running Ticket names its Worker')
  const workerAgent = ctx.agents.get(workerId)
  assert.ok(workerAgent, 'the Worker Session is live before the hard stop')

  const worktree = join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget')
  const partialCommit = runGit(['rev-parse', 'HEAD'], worktree).trim()

  const stopStarted = Date.now()
  const stopped = await callTool(ctx, agent, RUN_TOOL, {
    action: 'stop',
    feature: 'demo',
    mode: 'hard',
  })
  assert.equal(stopped.isError, false, stopped.text)
  assert.equal(stopped.result.value.action, 'stop')
  assert.equal(stopped.result.value.stopRequested, true)
  assert.equal(stopped.result.value.stopMode, 'hard')
  assert.match(stopped.text, /Hard stop requested/i)

  const startResult = await withTimeout(startPromise, 15000, 'the hard-stopped run to end')
  assert.equal(startResult.isError, false, startResult.text)
  assert.equal(startResult.result.value.status, 'stopped')
  assert.equal(startResult.result.value.stopReason, 'hard-stop')
  assert.equal(signals.aborted, 1, 'the Worker observed the cancellation of its running turn')
  await waitUntil(() => workerAgent.status === 'idle', 'the cancelled Worker to stop')
  assert.ok(Date.now() - stopStarted < 15000, 'the Worker stopped within the stop transaction')

  // The running Ticket moved running -> blocked, never failed.
  const afterStop = await readFile(ticket01, 'utf8')
  assert.match(afterStop, /^\*\*Execution:\*\* blocked$/m)
  assert.match(afterStop, /^\*\*Worker:\*\* none$/m)
  assert.doesNotMatch(afterStop, /^\*\*Execution:\*\* failed$/m)
  assert.doesNotMatch(afterStop, /\*\*Reports:\*\*.*failed/)
  assert.match(afterStop, /\*\*Reports:\*\*.*blocked/)
  assert.equal(afterStop.includes('failed'), false, 'the hard-stop Ticket never records the word failed')

  // The scene and the task-branch commits are preserved for a later run.
  assert.equal(runGit(['rev-parse', 'HEAD'], worktree).trim(), partialCommit,
    'the task branch commit made before the hard stop is preserved')
  assert.ok(partialCommit.length > 0)
  assert.ok(runGit(['branch', '--list', 'task/demo/01-build-widget'], join(workspace, 'repo-a')).trim().length > 0,
    'the task branch is preserved')

  // The second ready Task was never dispatched by the stopped run.
  assert.deepEqual(startResult.result.value.dispatchedTaskIds, ['demo/01'])
  assert.equal(starts.includes('demo/02'), false)

  // The lease was released: a fresh explicit invocation + grant can start a
  // new run immediately (it dispatches the still-ready demo/02, not a duplicate
  // of the blocked demo/01).
  const record = await runRecord(workspace, 'demo')
  assert.equal(record?.status, 'stopped')
  assert.ok(record?.stoppedAt)

  await followupUser(agent, 'run this feature')
  const newGrantId = await issueGrant(agent, 'demo')
  assert.notEqual(newGrantId, grantId, 'the stopped run revoked its grant')
  const restart = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId: newGrantId,
    plan,
  })
  assert.equal(restart.isError, false, restart.text)
  assert.notEqual(restart.result.value.stopReason, 'run-in-progress')
  assert.ok(restart.result.value.dispatchedTaskIds.includes('demo/02'),
    'the new run began immediately and dispatched the still-ready Task')
  assert.equal(restart.result.value.dispatchedTaskIds.includes('demo/01'), false,
    'the blocked Ticket is not dispatched as a fresh pending Task')
  assert.match(await readFile(ticket01, 'utf8'), /^\*\*Execution:\*\* blocked$/m,
    'the blocked Ticket stays blocked with its preserved scene')
})

test('soft stop is the default: no new dispatch, and the running Worker finishes before the run ends', async () => {
  const provider = nextProvider('soft')
  const gate = deferred()
  const starts = []
  const aborts = []
  const worker = stopScriptedWorker({
    'demo/01': {
      gate,
      commitOnStart: true,
      onStart(info) { starts.push(info.taskId) },
      onAbort(info) { aborts.push(info.taskId) },
    },
    'demo/02': {
      onStart(info) { starts.push(info.taskId) },
    },
  })
  registerAdapter(provider, directMainDirector(worker))
  const { workspace, agent } = await createBoundWorkspace('stop-soft', provider)
  const ticket01 = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  await writeTicket(workspace, 'demo', '02-second.md', ticketBody('02', 'Second widget'))

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const startPromise = callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId,
    plan: [runPlan('demo', '01'), runPlan('demo', '02')],
  })

  await waitFor(() => starts.length === 1, 'the first Worker to start')
  assert.equal(starts[0], 'demo/01')

  // No mode: the default must be the soft stop.
  const stopped = await callTool(ctx, agent, RUN_TOOL, { action: 'stop', feature: 'demo' })
  assert.equal(stopped.isError, false, stopped.text)
  assert.equal(stopped.result.value.stopMode, 'soft', 'the omitted mode defaults to soft')
  assert.match(stopped.text, /Soft stop requested/i)

  // The running Worker is left alone: it is still running and its request was
  // not aborted, and no new Task was dispatched.
  assert.equal(aborts.length, 0, 'a soft stop does not cancel the running Worker')
  assert.match(await readFile(ticket01, 'utf8'), /^\*\*Execution:\*\* running$/m)
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.deepEqual(starts, ['demo/01'], 'no new Task is dispatched after the soft stop')

  // Let the running Worker finish; its Report is handled normally (integrated),
  // then the loop ends because of the soft stop.
  gate.resolve()
  const startResult = await withTimeout(startPromise, 15000, 'the soft-stopped run to end')
  assert.equal(startResult.isError, false, startResult.text)
  assert.equal(startResult.result.value.status, 'stopped')
  assert.equal(startResult.result.value.stopReason, 'soft-stop')
  assert.deepEqual(startResult.result.value.dispatchedTaskIds, ['demo/01'])
  assert.ok(startResult.result.value.completedTaskIds.includes('demo/01'),
    'the running Worker was allowed to finish and its Task was integrated')
  assert.match(await readFile(ticket01, 'utf8'), /^\*\*Execution:\*\* done$/m)
  const second = await readFile(join(workspace, '.scratch', 'demo', 'issues', '02-second.md'), 'utf8')
  assert.doesNotMatch(second, /^\*\*Execution:\*\* running$/m,
    'the second ready Task was never dispatched')
})

test('a grant-bound orchestrator run accepts a stop only from its ancestor chain', async () => {
  const provider = nextProvider('delegated')
  const gate = deferred()
  const starts = []
  const aborts = []
  let orchestratorStep = 0
  let handledWakes = 0
  const worker = stopScriptedWorker({
    'demo/01': {
      gate,
      commitOnStart: true,
      onStart(info) { starts.push(info.taskId) },
      onAbort(info) { aborts.push(info.taskId) },
    },
  })
  const director = {
    worker,
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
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
        const grantId = latestNotificationGrantId(options) ?? /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
        assert.ok(grantId, 'the orchestrator prompt names its grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      yield* emitText('orchestrator finished')
    },
  }
  registerAdapter(provider, director)
  const { workspace, agent } = await createBoundWorkspace('stop-delegated', provider)
  const ticket01 = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  await writeTestSpec(workspace, 'demo')
  const controller = await ensureTestController(ctx, host, provider)

  const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(delegated.isError, false, delegated.text)
  const orchestratorId = delegated.result.value.orchestrator
  assert.ok(orchestratorId)

  await waitUntil(() => starts.length === 1, 'the delegated run to start its Worker')

  // A Session that is neither the run owner nor on its creation-ancestor chain
  // is refused. Taking over the Workspace binding does not grant stop authority.
  const intruder = await newAgent('stop-intruder', join(workspace, '..'), provider)
  const taken = await callPanel(ctx, intruder, { action: 'enter', path: workspace, takeover: true })
  assert.equal(taken.ok, true, taken.text)
  // A real Domain Lead no longer sees the run tool; lend the intruder the
  // test-orchestrator role so this case still exercises the stop authority
  // check rather than the top-level role boundary.
  await provisionTestOrchestrator(intruder, 'stop-intruder-other')
  const refused = await callTool(ctx, intruder, RUN_TOOL, {
    action: 'stop',
    feature: 'demo',
    mode: 'hard',
  })
  assert.equal(refused.isError, true, 'a stop outside the ancestor chain is refused')
  assert.match(refused.text, /stop-not-authorized/)
  assert.match(refused.text, /ancestor/i)
  assert.equal(aborts.length, 0, 'the refused stop did not cancel the Worker')
  // Restore the original bound Domain Lead for the remainder of the run.
  const restored = await callPanel(ctx, agent, { action: 'enter', path: workspace, takeover: true })
  assert.equal(restored.ok, true, restored.text)
  await provisionTestOrchestrator(agent, 'stop-lead-other')

  // Run authorization converged on the Portfolio Controller, so the Workspace
  // Domain Lead is no longer the orchestrator's ancestor: its hard stop
  // is refused. The orchestrator that owns the loop may still stop its own run.
  const refusedByPlanning = await callTool(ctx, agent, RUN_TOOL, { action: 'stop', feature: 'demo', mode: 'hard' })
  assert.equal(refusedByPlanning.isError, true, 'a stop outside the ancestor chain is refused')
  assert.match(refusedByPlanning.text, /stop-not-authorized/)
  assert.equal(aborts.length, 0, 'the refused stop did not cancel the Worker')

  const orchestratorAgent = ctx.agents.get(orchestratorId)
  assert.ok(orchestratorAgent, 'the orchestrator Session is still live')
  const stopped = await callTool(ctx, orchestratorAgent, RUN_TOOL, { action: 'stop', feature: 'demo', mode: 'hard' })
  assert.equal(stopped.isError, false, stopped.text)
  assert.equal(stopped.result.value.stopRequested, true)
  assert.equal(stopped.result.value.stopMode, 'hard')

  await waitUntil(async () => (await runRecord(workspace, 'demo'))?.status === 'stopped',
    'the delegated run to stop after the owner hard stop')
  const record = await runRecord(workspace, 'demo')
  assert.equal(record?.stopReason, 'hard-stop')
  assert.equal(record?.owner, orchestratorId)
  await waitUntil(() => aborts.length === 1, 'the delegated Worker to observe its cancellation')
  assert.match(await readFile(ticket01, 'utf8'), /^\*\*Execution:\*\* blocked$/m)
  await waitUntil(async () => (
    (await new grantModule.RunGrantStore().read()).grants[delegated.result.value.grantId]?.status === 'revoked'
  ), 'the terminal stopped run to revoke its orchestrator grant')
  const grant = (await new grantModule.RunGrantStore().read()).grants[delegated.result.value.grantId]
  assert.equal(grant?.status, 'revoked', 'the terminal stopped run revokes its orchestrator grant')
})

test('the panel Session command stops the active run with the default soft mode', async () => {
  const provider = nextProvider('command')
  const gate = deferred()
  const starts = []
  const aborts = []
  const worker = stopScriptedWorker({
    'demo/01': {
      gate,
      commitOnStart: true,
      onStart(info) { starts.push(info.taskId) },
      onAbort(info) { aborts.push(info.taskId) },
    },
  })
  registerAdapter(provider, directMainDirector(worker))
  const { workspace, agent } = await createBoundWorkspace('stop-command', provider)
  await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const startPromise = callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId,
    plan: [runPlan('demo', '01')],
  })
  await waitFor(() => starts.length === 1, 'the first Worker to start')

  const stopped = await callRunCommand(agent, { action: 'stop' })
  assert.equal(stopped.ok, true, stopped.text)
  assert.equal(stopped.value?.mode, 'soft', 'the command defaults to the soft stop')
  assert.equal(stopped.value?.stopRequested, true)
  assert.match(stopped.value?.message ?? '', /Soft stop requested/i)
  assert.equal(aborts.length, 0, 'the soft stop leaves the running Worker alone')

  const bad = await callRunCommand(agent, { action: 'stop', mode: 'later' })
  assert.equal(bad.ok, false, 'an unknown stop mode is refused by the command grammar')
  assert.match(bad.text, /soft.*hard|mode must be/i)

  gate.resolve()
  const startResult = await withTimeout(startPromise, 15000, 'the command-stopped run to end')
  assert.equal(startResult.isError, false, startResult.text)
  assert.equal(startResult.result.value.stopReason, 'soft-stop')
})

test('the controller command stops a delegated run only when it names the Workspace root', async () => {
  const provider = nextProvider('controller-command')
  const gate = deferred()
  const starts = []
  const aborts = []
  let orchestratorStep = 0
  const worker = stopScriptedWorker({
    'demo/01': {
      gate,
      commitOnStart: true,
      onStart(info) { starts.push(info.taskId) },
      onAbort(info) { aborts.push(info.taskId) },
    },
  })
  const director = {
    worker,
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      if (orchestratorStep === 0) {
        orchestratorStep = 1
        const grantId = latestNotificationGrantId(options)
          ?? /run grant ([A-Za-z0-9-]+)/u.exec(messageText(options))?.[1]
        assert.ok(grantId, 'the orchestrator prompt names its grant')
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      yield* emitText('orchestrator finished')
    },
  }
  registerAdapter(provider, director)
  const { workspace } = await createBoundWorkspace('stop-controller-command', provider)
  const ticket01 = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  await writeTestSpec(workspace, 'demo')
  const controller = await ensureTestController(ctx, host, provider)

  const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(delegated.isError, false, delegated.text)
  await waitUntil(() => starts.length === 1, 'the delegated run to start its Worker')

  const refused = await callRunCommand(controller, { action: 'stop', feature: 'demo', mode: 'hard' })
  assert.equal(refused.ok, false, 'the controller must not stop a run through an implicit Workspace lookup')
  assert.match(refused.text, /not-main-session/u)
  assert.equal(aborts.length, 0, 'the refused command cancelled nothing')

  const stopped = await callRunCommand(controller, {
    action: 'stop',
    feature: 'demo',
    mode: 'hard',
    workspace,
  })
  assert.equal(stopped.ok, true, stopped.text)
  assert.equal(stopped.value?.stopRequested, true)
  assert.equal(stopped.value?.mode, 'hard')

  await waitUntil(async () => (await runRecord(workspace, 'demo'))?.status === 'stopped',
    'the delegated run to stop after the controller command')
  await waitUntil(() => aborts.length === 1, 'the delegated Worker to observe its cancellation')
  assert.match(await readFile(ticket01, 'utf8'), /^\*\*Execution:\*\* blocked$/m)
})
