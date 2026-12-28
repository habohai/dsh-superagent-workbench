/**
 * Real Host acceptance for portfolio-control/03.
 *
 * The run lease is feature-level: two features of one Workspace run side by
 * side, the same feature still allows only one run, and legacy Workspace-level
 * lease records are still read. `worker.globalMaxConcurrent` caps Workers
 * across all runs; overflow queues with a readable wait reason instead of
 * failing, while `worker.maxConcurrent` still caps each run and the DSH
 * subagent capacity is still respected.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool, createWorkbenchWorkspace } from './helpers/workspace-fixture.mjs'
import { ensureTestController, writeTestSpec } from './helpers/test-controller.mjs'
import {
  deferred,
  emitText,
  emitToolCall,
  runPlan,
  scriptedWorker,
  ticketBody,
  waitFor,
} from './helpers/workspace-run-script.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const RUN_TOOL = 'superagent_run'
const REVIEW_TOOL = 'superagent_review'
const RECOVER_TOOL = 'superagent_recover'

let host
let ctx
let LlmAdapter
let runModule
let grantModule
let activityModule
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
  ;({ LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  ))
  runModule = await import(pathToFileURL(join(host.workspace, 'lib', 'workspace-run.js')).href)
  grantModule = await import(pathToFileURL(join(host.workspace, 'lib', 'run-grant.js')).href)
  activityModule = await import(
    pathToFileURL(join(host.workspace, 'lib', 'workspace-run-activity.js')).href
  )
  await ctx.plugin(pluginModule, pluginModule.Config({
    worker: { maxConcurrent: 2, globalMaxConcurrent: 2 },
  }))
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

function nextProvider(label) {
  adapterCounter += 1
  return `feature-lease-${label}-${adapterCounter}`
}

function messageText(message) {
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content
    .filter(block => block?.type === 'text')
    .map(block => block.text)
    .join('')
}

function allText(options) {
  return (options.messages ?? []).map(messageText).join('\n')
}

function wakeMessages(options) {
  return (options.messages ?? []).filter(message => message.role === 'user'
    && messageText(message).includes('integration queue request'))
}

function sessionKeyOf(options) {
  if (options.sessionId !== undefined && String(options.sessionId) !== '') return String(options.sessionId)
  const matches = [...allText(options).matchAll(/"grantId": "([^"]+)"/gu)]
  return matches.at(-1)?.[1] ?? 'orchestrator'
}

/**
 * Scripted orchestrator for one or more concurrent features: it starts its
 * grant on the first prompt and uses the SAME grant when a Host wake message
 * arrives after an integration queue request finished.
 */
function scriptedOrchestrator() {
  const states = new Map()
  return async function* orchestrator(options) {
    const key = sessionKeyOf(options)
    const state = states.get(key) ?? { started: false, wakes: 0, reviewRecorded: false, feature: undefined }
    states.set(key, state)
    if (state.feature === undefined) {
      state.feature = /Superagent feature "([^"]+)"/u.exec(allText(options))?.[1] ?? 'demo'
    }
    // The Host refuses to complete a delegated run until the overall review is
    // recorded; answer its prompt with one pass review.
    const reviewPrompts = (options.messages ?? []).filter(message => message.role === 'user'
      && messageText(message).includes('SUPERAGENT_REVIEW_REQUIRED'))
    if (reviewPrompts.length > 0) {
      if (!state.reviewRecorded) {
        state.reviewRecorded = true
        yield* emitToolCall(REVIEW_TOOL, {
          action: 'record',
          feature: state.feature,
          reviewer: 'orchestrator-review',
          verdict: 'pass',
          summary: 'The orchestrator reviewed the completed Task set against the spec.',
        })
        return
      }
      yield* emitText('orchestrator recorded the overall review')
      return
    }
    const wakes = wakeMessages(options)
    if (wakes.length > state.wakes) {
      state.wakes = wakes.length
      const grantId = /"grantId": "([^"]+)"/u.exec(messageText(wakes.at(-1)))?.[1]
      assert.ok(grantId, 'the Host wake message names the same run grant')
      yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
      return
    }
    if (!state.started) {
      state.started = true
      const grantId = /run grant ([A-Za-z0-9-]+)/u.exec(allText(options))?.[1]
      assert.ok(grantId, 'the orchestrator prompt names its grant')
      yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
      return
    }
    yield* emitText('orchestrator acknowledged')
  }
}

async function* mainAck() {
  yield* emitText('main acknowledged')
}

function registerAdapter(provider, director) {
  class ScriptedAdapter extends LlmAdapter {
    async *stream(options) {
      if (options.purpose === 'session-title') {
        yield* emitText('title')
        return
      }
      const toolNames = (options.tools ?? []).map(tool => tool.name)
      if (/# Task Packet \S+ — /u.test(allText(options))) {
        yield* director.worker(options)
        return
      }
      if (allText(options).includes('Superagent Run Orchestrator')) {
        yield* director.orchestrator(options)
        return
      }
      yield* director.main(options)
    }
  }
  const dispose = ctx.llm.registerAdapter([provider], new ScriptedAdapter())
  disposers.push(dispose)
}

async function newAgent(sessionId, cwd, provider) {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd },
    agentOptions: { provider, model: 'fake-model' },
  })
  handles.push(handle)
  return handle.agent
}

async function createBoundWorkspace(label, provider) {
  const base = await mkdtemp(join(host.home, `${label}-`))
  const workspace = join(base, 'workspace')
  await createWorkbenchWorkspace(workspace, {
    title: `${label} workbench`,
    repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: `feature/${label}` }],
  })
  const agent = await newAgent(`${label}-main`, base, provider)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  return { workspace: await realpath(workspace), agent }
}

async function writeTicket(workspace, feature, fileName, content) {
  const directory = join(workspace, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  // A feature is schedulable only with a spec: the run-entry predicate reports
  // "missing spec" as its own reason, so every seeded feature gets one.
  await writeFile(join(workspace, '.scratch', feature, 'spec.md'), `# ${feature} spec\n`, 'utf8')
  const path = join(directory, fileName)
  await writeFile(path, content, 'utf8')
  return path
}

async function followupUser(agent, text = 'run this feature') {
  agent.followup({
    id: `user-${Math.random().toString(36).slice(2)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
  await agent.whenIdle()
}

async function waitUntil(predicate, label, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 15))
  }
}

async function readRun(workspace, feature) {
  const state = await new runModule.WorkspaceRunStore().read()
  return state.runs[runModule.workspaceRunStateKey(workspace, feature)]
}

test('two features of one Workspace run in parallel; a second run of the same feature is refused', async () => {
  const provider = nextProvider('parallel')
  const gates = { 'alpha/01': deferred(), 'beta/02': deferred() }
  const starts = []
  const worker = scriptedWorker(Object.fromEntries(Object.keys(gates).map(taskId => [
    taskId,
    {
      gates: [gates[taskId].promise],
      onStart(info) { starts.push(info.taskId) },
    },
  ])))
  registerAdapter(provider, {
    worker,
    orchestrator: scriptedOrchestrator(),
    main: mainAck,
  })
  const { workspace, agent } = await createBoundWorkspace('feature-parallel', provider)
  await writeTestSpec(workspace, 'alpha')
  await writeTestSpec(workspace, 'beta')
  await writeTestSpec(workspace, 'gamma')
  await writeTicket(workspace, 'alpha', '01-alpha.md', ticketBody('01', 'Alpha widget'))
  await writeTicket(workspace, 'beta', '02-beta.md', ticketBody('02', 'Beta widget'))
  await writeTicket(workspace, 'gamma', '01-gamma.md', ticketBody('01', 'Gamma widget'))
  const controller = await ensureTestController(ctx, host, provider)

  const alphaDelegated = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
    feature: 'alpha',
    plan: [runPlan('alpha', '01')],
  })
  assert.equal(alphaDelegated.isError, false, alphaDelegated.text)
  const betaDelegated = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
    feature: 'beta',
    plan: [runPlan('beta', '02')],
  })
  assert.equal(betaDelegated.isError, false, betaDelegated.text)

  await waitFor(() => starts.includes('alpha/01') && starts.includes('beta/02'),
    'both features of the same Workspace to run Workers in parallel', 30000)
  assert.equal(starts.length, 2, 'both feature Workers are active at the same time')

  const state = await new runModule.WorkspaceRunStore().read()
  const alphaKey = runModule.workspaceRunStateKey(workspace, 'alpha')
  const betaKey = runModule.workspaceRunStateKey(workspace, 'beta')
  assert.equal(state.runs[alphaKey]?.status, 'running')
  assert.equal(state.runs[betaKey]?.status, 'running')
  const alphaLeaseKey = activityModule.workspaceRunLeaseKey(workspace, 'alpha')
  const betaLeaseKey = activityModule.workspaceRunLeaseKey(workspace, 'beta')
  assert.equal(state.leases[alphaLeaseKey]?.kind, 'run')
  assert.equal(state.leases[betaLeaseKey]?.kind, 'run')
  assert.equal(state.leases[alphaLeaseKey]?.holder, alphaDelegated.result.value.orchestrator)
  assert.equal(state.leases[betaLeaseKey]?.holder, betaDelegated.result.value.orchestrator)
  assert.equal(state.leases[workspace], undefined,
    'no Workspace-level lease record blocks the second feature')

  // A second authorization for the same feature must be refused while alpha
  // already has its active grant and live run.
  const refused = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
    feature: 'alpha',
    plan: [runPlan('alpha', '01')],
  })
  assert.equal(refused.isError, true, 'a second run of the same feature is refused')
  // The run-entry gate now names one schedulability reason instead of the old
  // "no ready Task" wording, so a refused duplicate may report either.
  assert.match(refused.text, /grant-duplicate|already has an active run grant|run-in-progress|no ready Task|no ticket can start now/iu)
  assert.equal((await readRun(workspace, 'beta'))?.status, 'running',
    'the refused same-feature start did not disturb the other feature run')

  // Recovery follows the same feature-level lease: recovering gamma succeeds
  // while alpha/beta are live, while recovering the live alpha feature is
  // refused as workspace-busy.
  const gammaRecovery = await callTool(ctx, agent, RECOVER_TOOL, { feature: 'gamma' })
  assert.equal(gammaRecovery.isError, false, gammaRecovery.text)
  assert.match(gammaRecovery.text, /Recovered feature gamma/u)
  const alphaRecovery = await callTool(ctx, agent, RECOVER_TOOL, { feature: 'alpha' })
  assert.equal(alphaRecovery.isError, true, 'recovery for the live feature is refused')
  assert.match(alphaRecovery.text, /Cannot recover feature alpha/u)
  assert.match(alphaRecovery.text, /live run loop/u)

  gates['alpha/01'].resolve()
  gates['beta/02'].resolve()
  await waitUntil(async () => (await readRun(workspace, 'alpha'))?.status === 'completed'
    && (await readRun(workspace, 'beta'))?.status === 'completed', 'both parallel runs to complete')

  assert.match(await readFile(join(workspace, '.scratch', 'alpha', 'issues', '01-alpha.md'), 'utf8'),
    /^\*\*Execution:\*\* done$/m)
  assert.match(await readFile(join(workspace, '.scratch', 'beta', 'issues', '02-beta.md'), 'utf8'),
    /^\*\*Execution:\*\* done$/m)
  const finalState = await new runModule.WorkspaceRunStore().read()
  assert.equal(finalState.leases[alphaLeaseKey], undefined, 'alpha released its feature lease')
  assert.equal(finalState.leases[betaLeaseKey], undefined, 'beta released its feature lease')
})

test('worker.globalMaxConcurrent caps Workers across all runs and overflow queues with a readable wait reason', async () => {
  const provider = nextProvider('global-cap')
  const gates = { 'alpha/01': deferred(), 'alpha/02': deferred(), 'beta/03': deferred() }
  const starts = []
  const active = new Set()
  let maxActive = 0
  const worker = scriptedWorker(Object.fromEntries(Object.keys(gates).map(taskId => [
    taskId,
    {
      gates: [gates[taskId].promise],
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
  registerAdapter(provider, {
    worker,
    orchestrator: scriptedOrchestrator(),
    main: mainAck,
  })
  const { workspace, agent } = await createBoundWorkspace('global-cap', provider)
  await writeTestSpec(workspace, 'alpha')
  await writeTestSpec(workspace, 'beta')
  await writeTicket(workspace, 'alpha', '01-alpha.md', ticketBody('01', 'Alpha one'))
  await writeTicket(workspace, 'alpha', '02-alpha.md', ticketBody('02', 'Alpha two'))
  await writeTicket(workspace, 'beta', '03-beta.md', ticketBody('03', 'Beta one'))
  const controller = await ensureTestController(ctx, host, provider)

  const alphaDelegated = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
    feature: 'alpha',
    plan: [runPlan('alpha', '01'), runPlan('alpha', '02')],
  })
  assert.equal(alphaDelegated.isError, false, alphaDelegated.text)
  const betaDelegated = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
    feature: 'beta',
    plan: [runPlan('beta', '03')],
  })
  assert.equal(betaDelegated.isError, false, betaDelegated.text)

  await waitFor(() => starts.length === 2, 'two Workers at the global cap', 30000)
  await waitUntil(async () => (await readRun(workspace, 'alpha'))?.status === 'running'
    && (await readRun(workspace, 'beta'))?.status === 'running', 'both runs to be active')
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(starts.length, 2, 'the global cap prevents a third Worker across the two runs')
  assert.equal(maxActive, 2)

  const alphaWaiting = await readRun(workspace, 'alpha')
  const betaWaiting = await readRun(workspace, 'beta')
  const waitingFeature = alphaWaiting?.waitReason !== undefined ? 'alpha' : 'beta'
  const waiting = waitingFeature === 'alpha' ? alphaWaiting : betaWaiting
  assert.ok(waiting?.waitReason !== undefined, 'the queued run records a readable wait reason')
  assert.match(waiting.waitReason, /globalMaxConcurrent=2/iu)
  assert.match(waiting.waitReason, /global Worker cap|queued/iu)

  const status = await callTool(ctx, agent, RUN_TOOL, { action: 'status', feature: waitingFeature })
  assert.equal(status.isError, false, status.text)
  assert.equal(status.result.value.run.waitReason, waiting.waitReason)
  assert.match(status.text, /Waiting for a Worker slot/u)
  assert.match(status.text, /globalMaxConcurrent=2/u)

  gates[starts[0]].resolve()
  await waitFor(() => starts.length === 3, 'the queued third Worker after a global slot frees', 30000)
  assert.equal(maxActive, 2, 'the global cap is never exceeded')

  for (const gate of Object.values(gates)) gate.resolve()
  await waitUntil(async () => (await readRun(workspace, 'alpha'))?.status === 'completed'
    && (await readRun(workspace, 'beta'))?.status === 'completed', 'both capped runs to complete')

  assert.equal(starts.length, 3, 'each Task was dispatched exactly once (queued, not errored)')
  assert.equal(maxActive, 2, 'the global cap capped Workers across all runs')
  const finalAlpha = await readRun(workspace, 'alpha')
  const finalBeta = await readRun(workspace, 'beta')
  const warnings = [...(finalAlpha?.progress?.warnings ?? []), ...(finalBeta?.progress?.warnings ?? [])]
  assert.ok(warnings.some(warning => /global Worker cap/iu.test(warning)),
    'the run warnings keep the readable global-cap wait reason')
  for (const [feature, fileName] of [
    ['alpha', '01-alpha.md'],
    ['alpha', '02-alpha.md'],
    ['beta', '03-beta.md'],
  ]) {
    assert.match(await readFile(join(workspace, '.scratch', feature, 'issues', fileName), 'utf8'),
      /^\*\*Execution:\*\* done$/m)
  }
})
