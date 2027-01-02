/**
 * Real Host acceptance for environment-panel/12: a delegated orchestrator's
 * `superagent_run start` blocks in waiting-integration until the integration
 * queue drains (the turn stays open, so DSH's Subagents column shows running).
 *
 * These tests cover the interruption paths the blocked wait introduces:
 * - aborting the orchestrator turn returns to the recoverable
 *   waiting-integration state (grant still valid, never run-failed) and the
 *   ordinary terminal wake resumes it later;
 * - a soft / hard stop interrupts the blocked wait and finalizes stopped;
 * - a Host restart keeps waiting while requests are pending and re-sends the
 *   wake when none is pending any more.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool, createWorkbenchWorkspace, resolveNodeBinary, runGit } from './helpers/workspace-fixture.mjs'
import { ensureTestController, writeTestSpec } from './helpers/test-controller.mjs'
import {
  lastUserNotificationCard, latestNotificationGrantId,
  integrationWakeGrantId, integrationWakeMessagesOf, notificationCardOf, notificationCardsOf,
  emitText,
  emitToolCall,
  runPlan,
  scriptedWorker,
  ticketBody,
} from './helpers/workspace-run-script.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const RUN_TOOL = 'superagent_run'
const REVIEW_TOOL = 'superagent_review'

let host
let ctx
let LlmAdapter
let runModule
let queueModule
let grantModule
let integrationQueueModule
let runStateModule
let runPlanModule
const handles = []
const disposers = []
let adapterCounter = 0
let verifyCommand

// A verification command that blocks until the test drops `.verify-gate`.
// It keeps the integration queue busy so the blocked waiting-integration state
// is stable enough to abort / stop / inspect.
const VERIFY_SCRIPT = `import { appendFileSync, existsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

const cwd = process.cwd()
const workspace = dirname(cwd)
const slot = basename(cwd)
appendFileSync(join(workspace, '.verify-runs'), slot + '\\n')
const deadline = Date.now() + 25000
while (!existsSync(join(workspace, '.verify-gate')) && Date.now() < deadline) {
  await new Promise(resolve => setTimeout(resolve, 20))
}
if (!existsSync(join(workspace, '.verify-gate'))) {
  process.stderr.write('verification gate was never released\\n')
  process.exit(1)
}
process.stdout.write('verify ' + slot + ' passed after gate\\n')
process.exit(0)
`

function shellQuote(text) {
  return `'${text.replaceAll("'", "'\\''")}'`
}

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
  queueModule = await import(pathToFileURL(join(host.workspace, 'lib', 'integration-queue.js')).href)
  grantModule = await import(pathToFileURL(join(host.workspace, 'lib', 'run-grant.js')).href)
  integrationQueueModule = await import(
    pathToFileURL(join(host.workspace, 'lib', 'workspace-run', 'integration-queue.js')).href
  )
  runStateModule = await import(pathToFileURL(join(host.workspace, 'lib', 'workspace-run', 'run-state.js')).href)
  runPlanModule = await import(pathToFileURL(join(host.workspace, 'lib', 'workspace-run', 'plan.js')).href)
  const scriptDir = await mkdtemp(join(host.home, 'block-wait-verify-script-'))
  const scriptPath = join(scriptDir, 'verify.mjs')
  await writeFile(scriptPath, VERIFY_SCRIPT, 'utf8')
  verifyCommand = `${shellQuote(resolveNodeBinary())} ${shellQuote(scriptPath)}`
  await ctx.plugin(pluginModule, pluginModule.Config({
    worker: { maxConcurrent: 1 },
    verify: {
      timing: 'each',
      repos: {
        'repo-a': { command: verifyCommand, timeoutMs: 30000 },
      },
    },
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
  return `blocked-wait-${label}-${adapterCounter}`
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

function userWakes(options) {
  return integrationWakeMessagesOf(options)
}

function grantIdOf(options) {
  const wake = integrationWakeMessagesOf(options).at(-1)
  return wake === undefined ? undefined : integrationWakeGrantId(wake)
}

function lastToolMessageText(options) {
  const messages = options.messages ?? []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'tool') return messageText(messages[index])
  }
  return ''
}

async function waitUntil(predicate, label, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 15))
  }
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

async function createBoundWorkspaceWithRepos(label, slots, provider) {
  const base = await mkdtemp(join(host.home, `${label}-`))
  const workspace = join(base, 'workspace')
  const repos = slots.map((slot, index) => ({
    slot,
    main: join(base, `${slot}-main`),
    branch: `feature/${label}-${index}`,
  }))
  await createWorkbenchWorkspace(workspace, {
    title: `${label} workbench`,
    repos,
  })
  const agent = await newAgent(`${label}-main`, base, provider)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  return { base, workspace: await realpath(workspace), repos, agent }
}

async function writeTicket(workspace, feature, fileName, content) {
  const directory = join(workspace, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  const path = join(directory, fileName)
  await writeFile(path, content, 'utf8')
  return path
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

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

/**
 * One scripted orchestrator that starts the granted run and answers the review
 * prompt. It also resumes on a Host wake message: after an aborted wait or a
 * restart the terminal queue request wakes it again.
 */
function resumableDirector(state, worker) {
  return {
    worker,
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      const messages = options.messages ?? []
      if (lastUserNotificationCard(options)?.k === 'orchestrator-review') {
        if (!state.reviewRecorded) {
          state.reviewRecorded = true
          yield* emitToolCall(REVIEW_TOOL, {
            action: 'record',
            feature: 'demo',
            reviewer: 'orchestrator-review',
            verdict: 'pass',
            summary: 'The orchestrator reviewed the completed Task set against the spec.',
          })
          return
        }
        state.reviewAcks += 1
        yield* emitText('orchestrator recorded the overall review')
        return
      }
      const wakes = userWakes(options)
      if (wakes.length > state.handledWakes) {
        state.handledWakes = wakes.length
        const grantId = grantIdOf(options)
        assert.ok(grantId, 'the Host wake message carries the same grant id')
        state.starts.push(grantId)
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (state.starts.length === 0) {
        const grantId = latestNotificationGrantId(options) ?? /run grant ([A-Za-z0-9-]+)/u.exec(allText(options))?.[1]
        assert.ok(grantId, 'the orchestrator prompt names its grant')
        state.starts.push(grantId)
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      const lastTool = lastToolMessageText(options)
      if (lastTool.includes('finished: stopped')) state.stoppedResult = lastTool
      state.acks += 1
      yield* emitText('orchestrator acknowledged')
    },
  }
}

function readRunStore() {
  return new runModule.WorkspaceRunStore()
}

function readGrantStore() {
  return new grantModule.RunGrantStore()
}

function readQueueStore() {
  return new queueModule.IntegrationQueueStore()
}

async function waitForGatedIntegrate(workspace, runKey, label) {
  await waitUntil(async () => {
    const record = (await readRunStore().read()).runs[runKey]
    return record?.status === 'waiting-integration'
      && (record.progress?.pending ?? []).some(op => op.purpose === 'integrate' && op.taskId === 'demo/01')
      && await exists(join(workspace, '.verify-runs'))
  }, label)
}

/** Delegate one gated run and wait until its start call is blocked in the queue. */
async function delegateGatedRun(label, state, worker) {
  const provider = nextProvider(label)
  registerAdapter(provider, resumableDirector(state, worker))
  const { workspace, agent } = await createBoundWorkspaceWithRepos(label, ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-first.md', ticketBody('01', 'First widget'))
  await writeTestSpec(workspace, 'demo')
  const controller = await ensureTestController(ctx, host, provider)
  const runKey = runModule.workspaceRunStateKey(workspace, 'demo')
  const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(delegated.isError, false, delegated.text)
  const value = delegated.result.value
  assert.equal(value.status, 'delegated')
  assert.ok(value.grantId)
  assert.ok(value.orchestrator)
  await waitForGatedIntegrate(workspace, runKey, 'the run to block in waiting-integration')
  return { provider, workspace, agent, controller, runKey, value }
}

test('aborting the blocked start keeps waiting-integration and the grant; the terminal wake resumes the same run', async () => {
  const state = { handledWakes: 0, starts: [], acks: 0, reviewAcks: 0, reviewRecorded: false, stoppedResult: '' }
  const worker = scriptedWorker({ 'demo/01': {} })
  const { workspace, runKey, value } = await delegateGatedRun('abort-wait', state, worker)
  const readRecord = async () => (await readRunStore().read()).runs[runKey]
  const readGrant = async () => (await readGrantStore().read()).grants[value.grantId]

  const blocked = await readRecord()
  assert.equal(blocked.status, 'waiting-integration')
  const orchestratorAgent = ctx.agents.get(value.orchestrator)
  assert.ok(orchestratorAgent, 'the orchestrator Session is live while its start call is blocked')
  assert.equal(orchestratorAgent.status, 'running', 'the orchestrator turn is still open')
  assert.equal(state.handledWakes, 0, 'no stale wake while the blocked waiter exists')

  // The turn is cancelled (abort): the blocked wait must not turn into a
  // run-failed stop / revoked grant — it returns to the recoverable suspended state.
  orchestratorAgent.cancel({ kind: 'user' })
  await orchestratorAgent.whenIdle()
  const afterAbort = await readRecord()
  assert.equal(afterAbort.status, 'waiting-integration', 'the aborted wait stays persisted as waiting-integration')
  assert.equal(afterAbort.stopReason, undefined, 'the abort is not recorded as a run stop / failure')
  assert.equal(afterAbort.stopMessage, undefined)
  assert.equal(afterAbort.stoppedAt, undefined)
  assert.equal((await readGrant())?.status, 'started', 'the abort does not revoke the grant')
  assert.equal((await readGrant())?.revokedReason, undefined)
  assert.ok((afterAbort.progress?.pending ?? []).some(op => op.purpose === 'integrate' && op.taskId === 'demo/01'),
    'the pending integration request is still recorded and recoverable')

  // Release the gated verification: the ordinary terminal wake path (which was
  // only suppressed while the blocked waiter existed) resumes the orchestrator.
  await writeFile(join(workspace, '.verify-gate'), 'released', 'utf8')
  await waitUntil(() => state.handledWakes >= 1, 'the queue terminal result to wake the aborted orchestrator')
  await waitUntil(async () => (await readRecord())?.status === 'completed'
    && (await readGrant())?.status === 'revoked', 'the woken run to complete under the same grant')
  const record = await readRecord()
  assert.equal(record.grantId, value.grantId, 'the resumed run kept the same grant')
  assert.equal(record.owner, value.orchestrator)
  assert.deepEqual(state.starts, [value.grantId, value.grantId],
    'the woken orchestrator called start again with the same grant id')
  const ticket = await readFile(join(workspace, '.scratch', 'demo', 'issues', '01-first.md'), 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
})

for (const mode of ['soft', 'hard']) {
  test(`a ${mode} stop interrupts the blocked waiting-integration wait and finalizes stopped`, async () => {
    const state = { handledWakes: 0, starts: [], acks: 0, reviewAcks: 0, reviewRecorded: false, stoppedResult: '' }
    const worker = scriptedWorker({ 'demo/01': {} })
    const { workspace, runKey, value } = await delegateGatedRun(`stop-${mode}`, state, worker)
    const readRecord = async () => (await readRunStore().read()).runs[runKey]
    const readGrant = async () => (await readGrantStore().read()).grants[value.grantId]
    assert.equal((await readRecord()).status, 'waiting-integration')

    // The gate is NOT released: the stop alone must interrupt the blocked wait.
    const orchestratorAgent = ctx.agents.get(value.orchestrator)
    assert.ok(orchestratorAgent)
    const stopped = await callTool(ctx, orchestratorAgent, RUN_TOOL, {
      action: 'stop',
      feature: 'demo',
      mode,
    })
    assert.equal(stopped.isError, false, stopped.text)
    assert.equal(stopped.result.value.stopRequested, true)
    assert.equal(stopped.result.value.stopMode, mode)

    await waitUntil(async () => (await readRecord())?.status === 'stopped',
      `the ${mode}-stopped run to end without waiting for the queue request`)
    const record = await readRecord()
    assert.equal(record.stopReason, mode === 'soft' ? 'soft-stop' : 'hard-stop')
    assert.ok(record.stoppedAt)
    await waitUntil(
      async () => (await readGrant())?.status === 'revoked',
      `the ${mode}-stopped run to revoke its grant`,
    )
    assert.equal((await readGrant())?.status, 'revoked', 'a terminal stopped run revokes its grant')
    assert.equal(await exists(join(workspace, '.verify-gate')), false,
      'the run ended while the gated verification was still blocked')

    // The blocked start call returned the stopped result to the orchestrator.
    await waitUntil(() => state.stoppedResult !== '', 'the orchestrator to receive the stopped start result')
    assert.match(state.stoppedResult, new RegExp(`finished: stopped \\(${mode}-stop\\)`, 'u'))
    assert.equal(state.handledWakes, 0, 'no wake was sent after the stop')

    // Let the already queued verification finish so the test leaves no live child.
    await writeFile(join(workspace, '.verify-gate'), 'released', 'utf8')
    await waitUntil(async () => {
      const requests = (await readQueueStore().read()).workspaces[workspace]?.requests ?? []
      return requests.some(request => request.kind === 'integrate' && request.task === 'demo/01'
        && ['done', 'blocked', 'failed'].includes(request.status))
    }, 'the gated verification request to finish')
    assert.equal((await readRecord()).status, 'stopped', 'the late queue result does not reopen the stopped run')
  })
}

test('a Host restart keeps waiting while a request is pending, then re-sends the wake when none is', async () => {
  const SLOW_VERIFY = `import { appendFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

const cwd = process.cwd()
const workspace = dirname(cwd)
const slot = basename(cwd)
appendFileSync(join(workspace, '.restart-verify-runs'), slot + '\\n')
await new Promise(resolve => setTimeout(resolve, 1200))
process.stdout.write('slow verify ' + slot + ' passed\\n')
process.exit(0)
`
  const provider = nextProvider('restart-scan')
  let workspace
  let controllerId
  let orchestratorId
  let grantId
  let verifyScriptPath

  // ---- first Host: reach waiting-integration with a still-running request, then restart
  const first = await openRealHost({
    keepHome: true,
    extraPatch: `- id: subagent
  config:
    maxDepth: 2
`,
  })
  try {
    const firstCtx = first.ctx
    const firstPlugin = await import(pathToFileURL(join(first.workspace, 'lib', 'index.js')).href)
    const firstModules = {
      run: await import(pathToFileURL(join(first.workspace, 'lib', 'workspace-run.js')).href),
    }
    const { LlmAdapter: FirstAdapter } = await import(
      pathToFileURL(join(first.install, '..', 'dsh-llm', 'lib', 'index.js')).href
    )
    let firstStarted = false
    class FirstScript extends FirstAdapter {
      async *stream(options) {
        if (options.purpose === 'session-title') { yield* emitText('title'); return }
        if (/# Task Packet \S+ — /u.test(allText(options))) {
          yield* scriptedWorker({})(options)
          return
        }
        if (allText(options).includes('Superagent Run Orchestrator')) {
          if (!firstStarted) {
            firstStarted = true
            const grant = latestNotificationGrantId(options) ?? /run grant ([A-Za-z0-9-]+)/u.exec(allText(options))?.[1]
            assert.ok(grant, 'the orchestrator prompt names its grant')
            yield* emitToolCall(RUN_TOOL, { action: 'start', grantId: grant })
            return
          }
          yield* emitText('first orchestrator acknowledged')
          return
        }
        yield* emitText('main acknowledged')
      }
    }
    firstCtx.llm.registerAdapter([provider], new FirstScript())
    const scriptDir = await mkdtemp(join(first.home, 'restart-verify-script-'))
    verifyScriptPath = join(scriptDir, 'verify.mjs')
    await writeFile(verifyScriptPath, SLOW_VERIFY, 'utf8')
    const command = `${shellQuote(resolveNodeBinary())} ${shellQuote(verifyScriptPath)}`
    await firstCtx.plugin(firstPlugin, firstPlugin.Config({
      worker: { maxConcurrent: 1 },
      verify: { timing: 'each', repos: { 'repo-a': { command, timeoutMs: 30000 } } },
    }))

    const base = await mkdtemp(join(first.home, 'restart-scan-'))
    workspace = join(base, 'workspace')
    await createWorkbenchWorkspace(workspace, {
      title: 'restart scan workbench',
      repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: 'feature/restart-scan' }],
    })
    workspace = await realpath(workspace)
    const mainHandle = await firstCtx.agents.create({
      sessionId: `restart-scan-main-${adapterCounter}`,
      meta: { cwd: base },
      agentOptions: { provider, model: 'fake-model' },
    })
    const entered = await callTool(firstCtx, mainHandle.agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
    assert.equal(entered.isError, false, entered.text)
    const ticketDir = join(workspace, '.scratch', 'demo', 'issues')
    await mkdir(ticketDir, { recursive: true })
    await writeFile(join(ticketDir, '01-first.md'), ticketBody('01', 'First widget'), 'utf8')
    await writeFile(join(workspace, '.scratch', 'demo', 'spec.md'), '# demo spec\n\nBuild the widget.\n', 'utf8')
    const controller = await ensureTestController(firstCtx, first, provider)
    controllerId = String(controller.id)
    const delegated = await callTool(firstCtx, controller, 'superagent_portfolio', {
      action: 'delegate',
      workspace,
      feature: 'demo',
      plan: [runPlan('demo', '01')],
    })
    assert.equal(delegated.isError, false, delegated.text)
    orchestratorId = delegated.result.value.orchestrator
    grantId = delegated.result.value.grantId
    assert.ok(orchestratorId)
    assert.ok(grantId)

    const runKey = firstModules.run.workspaceRunStateKey(workspace, 'demo')
    await waitUntil(async () => {
      const record = (await new firstModules.run.WorkspaceRunStore().read()).runs[runKey]
      return record?.status === 'waiting-integration'
        && (record.progress?.pending ?? []).some(op => op.purpose === 'integrate' && op.taskId === 'demo/01')
        && await exists(join(workspace, '.restart-verify-runs'))
    }, 'the first Host to block in waiting-integration')
    await firstCtx.sessionPersistence.flush()
  } finally {
    await first.close()
  }

  // ---- second Host on the same DSH home: the startup scan sees the durable
  // waiting-integration record. The pending request was interrupted as
  // `running`; the queue consumer re-queues it, so the scan keeps waiting
  // instead of waking the orchestrator while work is still pending.
  const second = await openRealHost({
    home: first.home,
    extraPatch: `- id: subagent
  config:
    maxDepth: 2
`,
  })
  try {
    const secondCtx = second.ctx
    const secondPlugin = await import(pathToFileURL(join(second.workspace, 'lib', 'index.js')).href)
    const secondRun = await import(pathToFileURL(join(second.workspace, 'lib', 'workspace-run.js')).href)
    const secondGrants = await import(pathToFileURL(join(second.workspace, 'lib', 'run-grant.js')).href)
    const { LlmAdapter: SecondAdapter } = await import(
      pathToFileURL(join(second.install, '..', 'dsh-llm', 'lib', 'index.js')).href
    )
    // Re-register the route for the persisted Sessions; the wake message makes
    // the orchestrator call start again and the review prompt ends the run.
    let reviewRecorded = false
    let handledWakes = 0
    let startCalls = 0
    class SecondScript extends SecondAdapter {
      async *stream(options) {
        if (options.purpose === 'session-title') { yield* emitText('title'); return }
        if (/# Task Packet \S+ — /u.test(allText(options))) {
          yield* scriptedWorker({})(options)
          return
        }
        if (allText(options).includes('Superagent Run Orchestrator')) {
          const messages = options.messages ?? []
          if (lastUserNotificationCard(options)?.k === 'orchestrator-review') {
            if (!reviewRecorded) {
              reviewRecorded = true
              yield* emitToolCall(REVIEW_TOOL, {
                action: 'record',
                feature: 'demo',
                reviewer: 'orchestrator-review',
                verdict: 'pass',
                summary: 'The restarted orchestrator reviewed the completed Task set.',
              })
              return
            }
            yield* emitText('restarted orchestrator recorded the review')
            return
          }
          const wakes = userWakes(options)
          if (wakes.length > handledWakes) {
            handledWakes = wakes.length
            const grantId = grantIdOf(options)
            assert.ok(grantId, 'the restarted Host wake message names the same grant')
            startCalls += 1
            yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
            return
          }
          if (startCalls === 0 && !allText(options).includes('"action": "start"')) {
            startCalls += 1
            const grant = latestNotificationGrantId(options) ?? /run grant ([A-Za-z0-9-]+)/u.exec(allText(options))?.[1]
            yield* emitToolCall(RUN_TOOL, { action: 'start', grantId: grant })
            return
          }
          yield* emitText('restarted orchestrator acknowledged')
          return
        }
        yield* emitText('main acknowledged')
      }
    }
    secondCtx.llm.registerAdapter([provider], new SecondScript())
    await secondCtx.plugin(secondPlugin, secondPlugin.Config({
      worker: { maxConcurrent: 1 },
      verify: {
        timing: 'each',
        repos: {
          'repo-a': {
            command: `${shellQuote(resolveNodeBinary())} ${shellQuote(verifyScriptPath)}`,
            timeoutMs: 30000,
          },
        },
      },
    }))

    // The wake needs the authorizing Session live: resume the controller so
    // the startup scan's retry (on agent/created) can deliver the wake.
    const resumed = await secondCtx.agents.resume({
      resumeSessionId: controllerId,
      agentOptions: { provider, model: 'fake-model' },
    })
    try {
      const runKey = secondRun.workspaceRunStateKey(workspace, 'demo')
      const readRecord = async () => (await new secondRun.WorkspaceRunStore().read()).runs[runKey]
      // The interrupted request is still pending (the queue consumer re-runs
      // it): the startup scan must keep waiting instead of waking now.
      await new Promise(resolve => setTimeout(resolve, 120))
      assert.equal((await readRecord())?.status, 'waiting-integration',
        'the restarted scan keeps the run in waiting-integration while its request is still pending')
      assert.equal(handledWakes, 0, 'no wake is sent while the restarted queue request is still pending')
      await waitUntil(async () => (await readRecord())?.status === 'completed', 'the restarted run to complete')
      const record = await readRecord()
      assert.equal(record.grantId, grantId)
      assert.equal(record.owner, orchestratorId)
      // The run record and the grant live in two stores: `completed` is written
      // before the grant is revoked, so wait for the revocation instead of
      // asserting it the instant the run record flips.
      await waitUntil(
        async () => (await new secondGrants.RunGrantStore().read()).grants[grantId]?.status === 'revoked',
        'the completed run to revoke its grant',
      )
      const grant = (await new secondGrants.RunGrantStore().read()).grants[grantId]
      assert.equal(grant?.status, 'revoked')
      assert.equal(grant?.revokedReason, 'completed')
      assert.equal(startCalls, 1, 'the restarted Host woke the orchestrator to continue the same run')
      assert.equal(handledWakes, 1, 'exactly one wake was re-sent after the restart')
      const ticket = await readFile(join(workspace, '.scratch', 'demo', 'issues', '01-first.md'), 'utf8')
      assert.match(ticket, /^\*\*Execution:\*\* done$/m)
      const verifyRuns = (await readFile(join(workspace, '.restart-verify-runs'), 'utf8')).trim().split('\n')
      assert.ok(verifyRuns.length >= 2, 'the interrupted request was re-run after the restart')
    } finally {
      await resumed.dispose()
    }
  } finally {
    await second.close()
    const { rm } = await import('node:fs/promises')
    await rm(first.home, { recursive: true, force: true })
  }
})

test('the startup scan re-sends the wake when no pending request remains after a Host restart', async () => {
  const provider = nextProvider('restart-rewake')
  const runPatch = `- id: subagent
  config:
    maxDepth: 2
`
  const SHORT_VERIFY = `import { appendFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

const cwd = process.cwd()
const workspace = dirname(cwd)
const slot = basename(cwd)
appendFileSync(join(workspace, '.restart-rewake-runs'), slot + '\\n')
await new Promise(resolve => setTimeout(resolve, 1200))
process.stdout.write('short verify ' + slot + ' passed\\n')
process.exit(0)
`
  const scriptDir = await mkdtemp(join(host.home, 'restart-rewake-script-'))
  const scriptPath = join(scriptDir, 'verify.mjs')
  await writeFile(scriptPath, SHORT_VERIFY, 'utf8')
  const config = {
    worker: { maxConcurrent: 1 },
    verify: {
      timing: 'each',
      repos: { 'repo-a': { command: `${shellQuote(resolveNodeBinary())} ${shellQuote(scriptPath)}`, timeoutMs: 30000 } },
    },
  }
  let workspace
  let controllerId
  let grantId
  let orchestratorId
  let runKey
  let firstHome

  const first = await openRealHost({ keepHome: true, extraPatch: runPatch })
  firstHome = first.home
  try {
    const firstPlugin = await import(pathToFileURL(join(first.workspace, 'lib', 'index.js')).href)
    const firstRun = await import(pathToFileURL(join(first.workspace, 'lib', 'workspace-run.js')).href)
    const { LlmAdapter: FirstAdapter } = await import(
      pathToFileURL(join(first.install, '..', 'dsh-llm', 'lib', 'index.js')).href
    )
    let firstStarted = false
    class FirstScript extends FirstAdapter {
      async *stream(options) {
        if (options.purpose === 'session-title') { yield* emitText('title'); return }
        if (/# Task Packet \S+ — /u.test(allText(options))) {
          yield* scriptedWorker({})(options)
          return
        }
        if (allText(options).includes('Superagent Run Orchestrator')) {
          if (!firstStarted) {
            firstStarted = true
            const grant = latestNotificationGrantId(options) ?? /run grant ([A-Za-z0-9-]+)/u.exec(allText(options))?.[1]
            assert.ok(grant, 'the orchestrator prompt names its grant')
            yield* emitToolCall(RUN_TOOL, { action: 'start', grantId: grant })
            return
          }
          yield* emitText('first orchestrator acknowledged')
          return
        }
        yield* emitText('main acknowledged')
      }
    }
    first.ctx.llm.registerAdapter([provider], new FirstScript())
    await first.ctx.plugin(firstPlugin, firstPlugin.Config(config))

    const base = await mkdtemp(join(first.home, 'restart-rewake-'))
    workspace = join(base, 'workspace')
    await createWorkbenchWorkspace(workspace, {
      title: 'restart rewake workbench',
      repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: 'feature/restart-rewake' }],
    })
    workspace = await realpath(workspace)
    const mainHandle = await first.ctx.agents.create({
      sessionId: `restart-rewake-main-${adapterCounter}`,
      meta: { cwd: base },
      agentOptions: { provider, model: 'fake-model' },
    })
    const entered = await callTool(first.ctx, mainHandle.agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
    assert.equal(entered.isError, false, entered.text)
    const issues = join(workspace, '.scratch', 'demo', 'issues')
    await mkdir(issues, { recursive: true })
    await writeFile(join(issues, '01-first.md'), ticketBody('01', 'First widget'), 'utf8')
    await writeFile(join(workspace, '.scratch', 'demo', 'spec.md'), '# demo spec\n\nBuild the widget.\n', 'utf8')
    const controller = await ensureTestController(first.ctx, first, provider)
    controllerId = String(controller.id)
    const delegated = await callTool(first.ctx, controller, 'superagent_portfolio', {
      action: 'delegate',
      workspace,
      feature: 'demo',
      plan: [runPlan('demo', '01')],
    })
    assert.equal(delegated.isError, false, delegated.text)
    grantId = delegated.result.value.grantId
    orchestratorId = delegated.result.value.orchestrator
    runKey = firstRun.workspaceRunStateKey(workspace, 'demo')

    await waitUntil(async () => {
      const record = (await new firstRun.WorkspaceRunStore().read()).runs[runKey]
      return record?.status === 'waiting-integration'
        && (record.progress?.pending ?? []).some(op => op.purpose === 'integrate' && op.taskId === 'demo/01')
        && await exists(join(workspace, '.restart-rewake-runs'))
    }, 'the first Host to block in waiting-integration')
    await first.ctx.sessionPersistence.flush()
  } finally {
    await first.close()
  }

  // The pending request reached a terminal status without the blocked waiter
  // ever observing it (the wake was suppressed). Mark the persisted request
  // terminal so the restarted Host finds "no pending request remains".
  const queuePath = join(firstHome, 'data', 'dsh-superagent-workbench', 'integration-queue.json')
  const queueState = JSON.parse(await readFile(queuePath, 'utf8'))
  const requests = queueState.workspaces[workspace].requests
  const target = requests.find(request => request.kind === 'integrate' && request.task === 'demo/01')
  assert.ok(target, 'the persisted integration request is still recorded')
  // A blocked integration result stops the resumed loop after the wake; it
  // must not try to re-integrate the still `review` Ticket forever.
  target.status = 'blocked'
  target.result = {
    outcome: 'blocked',
    message: 'integration blocked while the Host was restarting',
    execution: 'blocked',
    payload: {
      workspace,
      feature: 'demo',
      taskId: 'demo/01',
      outcome: 'blocked',
      execution: 'blocked',
      integratedRepos: [],
      notIntegratedRepos: ['repo-a'],
      repos: [],
      message: 'integration blocked while the Host was restarting',
    },
  }
  target.finishedAt = new Date().toISOString()
  target.updatedAt = target.finishedAt
  await writeFile(queuePath, `${JSON.stringify(queueState, null, 2)}\n`, 'utf8')

  const second = await openRealHost({ home: firstHome, extraPatch: runPatch })
  try {
    const secondPlugin = await import(pathToFileURL(join(second.workspace, 'lib', 'index.js')).href)
    const secondRun = await import(pathToFileURL(join(second.workspace, 'lib', 'workspace-run.js')).href)
    const { LlmAdapter: SecondAdapter } = await import(
      pathToFileURL(join(second.install, '..', 'dsh-llm', 'lib', 'index.js')).href
    )
    const seen = []
    let wakeHandled = false
    class SecondScript extends SecondAdapter {
      async *stream(options) {
        if (options.purpose === 'session-title') { yield* emitText('title'); return }
        if (/# Task Packet \S+ — /u.test(allText(options))) {
          yield* scriptedWorker({})(options)
          return
        }
        if (allText(options).includes('Superagent Run Orchestrator')) {
          const messages = options.messages ?? []
          const restartWake = messages.filter(message => {
            const card = notificationCardOf(message)
            return card?.k === 'orchestrator-integration-wake' && Array.isArray(card.a?.rq)
          })
          if (!wakeHandled && restartWake.length > 0) {
            wakeHandled = true
            seen.push(...restartWake.map(message => messageText(message)))
            const wakeGrant = grantIdOf(options)
            yield* emitToolCall(RUN_TOOL, { action: 'start', grantId: wakeGrant })
            return
          }
          if (!wakeHandled) seen.push(`unexpected: ${allText(options).slice(0, 200)}`)
          yield* emitText('restarted orchestrator acknowledged')
          return
        }
        yield* emitText('main acknowledged')
      }
    }
    second.ctx.llm.registerAdapter([provider], new SecondScript())
    await second.ctx.plugin(secondPlugin, secondPlugin.Config(config))

    // The startup scan has no live authorizing Session yet; resuming the
    // controller re-triggers the scan, which re-sends the wake to the
    // orchestrator Session (a cold restore through the subagent tree).
    const resumed = await second.ctx.agents.resume({
      resumeSessionId: controllerId,
      agentOptions: { provider, model: 'fake-model' },
    })
    try {
      await waitUntil(() => seen.some(text => text.includes('The Host restarted while feature')),
        'the startup scan to re-send the wake after the restart')
      const wake = seen.find(text => text.includes('The Host restarted while feature'))
      const wakeCard = JSON.parse(wake.slice(wake.lastIndexOf('{"v":1')).trim())
      assert.equal(wakeCard.k, 'orchestrator-integration-wake')
      assert.equal(wakeCard.a.g, grantId, 'the re-sent wake names the same run grant')
      assert.match(wakeCard.p, /waiting-integration/u)
      assert.match(wakeCard.n, /superagent_run/u)
      assert.match(wakeCard.n, /same grant/u)
      assert.match(wakeCard.p, /no longer pending/u, 'the wake names the request(s) that are no longer pending')
      assert.deepEqual(wakeCard.a.rq, [target.id], 'the wake names the terminal request it was waiting for')
      // The woken orchestrator calls start under the same grant; the terminal
      // (blocked) integration result then ends the resumed run as stopped.
      await waitUntil(async () => (await new secondRun.WorkspaceRunStore().read()).runs[runKey]?.status === 'stopped',
        'the restarted orchestrator to continue the run from the re-sent wake')
      const record = (await new secondRun.WorkspaceRunStore().read()).runs[runKey]
      assert.equal(record.status, 'stopped')
      assert.equal(record.grantId, grantId)
      assert.equal(record.owner, orchestratorId)
    } finally {
      await resumed.dispose()
    }
  } finally {
    await second.close()
    const { rm } = await import('node:fs/promises')
    await rm(firstHome, { recursive: true, force: true })
  }
})


/** A manual clock for the waiting-integration tick: timers fire only when advanced. */
class WaitingFakeClock {
  constructor() {
    this.time = 0
    this.nextId = 1
    this.timers = new Map()
  }

  setTimeout(handler, ms) {
    const id = this.nextId++
    this.timers.set(id, { at: this.time + ms, handler })
    return id
  }

  clearTimeout(handle) {
    this.timers.delete(handle)
  }

  async advance(ms) {
    this.time += ms
    let fired = true
    while (fired) {
      fired = false
      for (const [id, timer] of [...this.timers.entries()].sort((left, right) => left[1].at - right[1].at)) {
        if (timer.at > this.time) continue
        this.timers.delete(id)
        timer.handler()
        fired = true
      }
      await settleTicks()
    }
  }
}

async function settleTicks() {
  for (let index = 0; index < 5; index += 1) await new Promise(resolve => setImmediate(resolve))
}

/** The Task used by the tick self-heal fixture (a verification-blocked ticket). */
function selfHealTask() {
  return {
    id: 'demo/01',
    feature: 'demo',
    number: '01',
    title: 'Task 01',
    file: '.scratch/demo/issues/01-task.md',
    execution: 'blocked',
    worker: 'none',
    reportsSummary: 'none',
    blockedBy: '',
    blockers: [],
    unresolvedBlockers: [],
    executionEntries: [],
    externals: [],
    eligibility: 'not-pending',
    ready: false,
    reasons: [],
    errors: [],
    stage: 'person',
    waitsFor: 'blocked',
  }
}

/** Build the run slice createIntegrationQueue needs to block in waiting-integration. */
function waitingIntegrationRun(integration, requestId) {
  const key = 'ws\u0000demo'
  const grantId = 'grant-self-heal'
  const task = selfHealTask()
  const record = { workspace: '/ws', feature: 'demo', grantId, owner: 's1', status: 'running', tasks: {} }
  const state = () => ({ runs: { [key]: record }, leases: {} })
  const store = {
    async read() { return state() },
    async run(mutate) { return await mutate(state()) },
  }
  const progress = runPlanModule.emptyRunProgress()
  progress.pending = [{ requestId, purpose: 'verify', taskId: task.id }]
  const runControl = {
    workspace: '/ws',
    feature: 'demo',
    ownerSessionId: 's1',
    grantId,
    hardStop: new AbortController(),
    stopInterrupt: new AbortController(),
    runningWorkers: new Set(),
    taskStops: new Map(),
    taskWorkers: new Map(),
  }
  const run = {
    rt: {
      ctx: { logger: { warn: () => undefined } },
      tasks: {
        async readiness() {
          return { workspace: '/ws', feature: 'demo', tasks: [task], ready: [], ineligible: [] }
        },
        async read() {
          return { workspace: '/ws', feature: 'demo', task }
        },
      },
      store,
      integration,
      context: { async append() { return { id: 'ctx-1' } } },
      verifyTiming: 'each',
      heartbeatIntervalMs: 1_000,
      blockedIntegrationWaits: new Set(),
    },
    input: { agent: { id: 's1' }, plan: [] },
    agent: { id: 's1' },
    sessionId: 's1',
    root: '/ws',
    feature: 'demo',
    key,
    runGrantId: grantId,
    invocationSeq: 0,
    maxConcurrent: 3,
    orchestratorScope: undefined,
    lease: { release: async () => undefined },
    runControl,
    progress,
    taskResults: new Map(),
    dispatchedTaskIds: [],
    completedTaskIds: [],
    stoppedTaskIds: [],
    contextRecordIds: [],
    attempts: new Map([[task.id, 1]]),
    launched: new Set(),
    inFlight: new Map(),
    settled: [],
    plans: new Map(),
    closeoutRepos: new Map(),
    pendingOps: progress.pending,
    integrationDue: new Set(),
    warnings: [],
    verificationTaskIds: [task.id],
    closeoutVerifiedRepos: [],
    capacityWaits: new Map(),
    stop: undefined,
  }
  const helpers = runStateModule.createRunStateHelpers(run)
  const queueOperations = integrationQueueModule.createIntegrationQueue(
    run,
    helpers,
    { applyWorktreeRequest: async () => undefined },
  )
  return { run, queueOperations }
}

test('the waiting-integration tick self-heals a queued integrate request whose pump is gone', async () => {
  const workspace = join(host.home, 'waiting-self-heal-workspace')
  const realQueue = new queueModule.IntegrationQueue({
    runner: async () => ({ status: 'done', result: { outcome: 'passed', message: 'passed' } }),
  })
  // Persist a queued request (attempts 0) without submit(): no in-memory pump
  // exists for its lane, like a consumer that died after writing the request.
  const seeded = await new queueModule.IntegrationQueueStore().run((state) => {
    const at = new Date().toISOString()
    const request = {
      id: 'req-waiting-self-heal',
      kind: 'integrate',
      workspace,
      feature: 'demo',
      task: 'demo/01',
      submitter: 's-self-heal',
      status: 'queued',
      attempts: 0,
      result: null,
      createdAt: at,
      updatedAt: at,
    }
    state.workspaces[workspace] = { requests: [request] }
    return request
  })
  const integration = {
    queueRequest: id => realQueue.get(id),
    queuePosition: async id => {
      const position = await realQueue.position(id)
      return position === undefined ? undefined : { position: position.position, ahead: position.ahead }
    },
    waitQueueRequest: (id, signal) => realQueue.wait(id, signal === undefined ? {} : { signal }),
    onQueueProgress: listener => realQueue.onProgress(listener),
    ensureQueueScheduled: async id => {
      const request = await realQueue.get(id)
      if (request === undefined) return
      if (request.status !== 'queued' && request.status !== 'running') return
      await realQueue.ensureScheduled(request.workspace, queueModule.integrationQueueLane(request.kind))
    },
  }
  const { run, queueOperations } = waitingIntegrationRun(integration, seeded.id)
  const abort = new AbortController()
  run.input.signal = abort.signal
  const clock = new WaitingFakeClock()
  const waiting = queueOperations.suspendOrWait({ clock, pollWake: async () => false })
  await settleTicks()
  assert.equal((await realQueue.get(seeded.id)).status, 'queued')
  assert.equal((await realQueue.get(seeded.id)).attempts, 0,
    'the queued request has no pump and no attempt before the wait tick')

  await clock.advance(1_000)
  let timeoutHandle
  const timeout = new Promise(resolve => {
    timeoutHandle = setTimeout(() => resolve('timeout'), 2_000)
  })
  const outcome = await Promise.race([waiting, timeout])
  clearTimeout(timeoutHandle)
  if (outcome === 'timeout') {
    abort.abort()
    await waiting
  }
  assert.equal(outcome, 'continue', 'the tick re-armed the lane consumer and the request went terminal')
  const settled = await realQueue.get(seeded.id)
  assert.equal(settled.status, 'done')
  assert.equal(settled.attempts, 1, 'the self-healed request was claimed exactly once')
  realQueue.stop()
})

test('the waiting-integration recovery scan re-arms a queued request without an active waiter or pump', async () => {
  const workspace = join(host.home, `recovery-scan-self-heal-${Date.now()}`)
  const feature = 'demo'
  const runKey = runModule.workspaceRunStateKey(workspace, feature)
  const requestId = `req-recovery-scan-${Date.now()}`
  const at = new Date().toISOString()
  await new queueModule.IntegrationQueueStore().run((state) => {
    state.workspaces[workspace] = {
      requests: [{
        id: requestId,
        kind: 'verify',
        workspace,
        feature,
        task: 'demo/01',
        submitter: 's-recovery-seed',
        status: 'queued',
        attempts: 0,
        result: null,
        createdAt: at,
        updatedAt: at,
      }],
    }
  })
  await new runModule.WorkspaceRunStore().run((state) => {
    state.runs[runKey] = {
      workspace,
      feature,
      planningSessionId: 'recovery-scan-planner',
      owner: 'recovery-scan-orchestrator',
      grantId: 'grant-recovery-scan',
      status: 'waiting-integration',
      startedAt: at,
      updatedAt: at,
      heartbeatAt: at,
      heartbeatCount: 0,
      maxConcurrent: 1,
      tasks: {},
      plan: [],
      progress: {
        dispatchedTaskIds: [],
        completedTaskIds: [],
        stoppedTaskIds: [],
        contextRecordIds: [],
        warnings: [],
        tasks: {},
        attempts: {},
        launched: [],
        closeoutRepos: [],
        pending: [{ requestId, purpose: 'verify', taskId: 'demo/01' }],
        verificationTaskIds: [],
        closeoutVerifiedRepos: [],
        wokenRequestIds: [],
      },
    }
  })
  let dummy
  try {
    // The persisted request has no in-memory pump and no blocked waiter owns
    // the run (as after a Host restart): creating any Session fires the
    // global agent/created recovery scan.
    dummy = await ctx.agents.create({
      sessionId: `recovery-scan-dummy-${Date.now()}`,
      meta: { cwd: host.home },
      agentOptions: { provider: 'recovery-scan-unused', model: 'fake-model' },
    })
    await waitUntil(async () => {
      const request = ((await new queueModule.IntegrationQueueStore().read())
        .workspaces[workspace]?.requests ?? []).find(candidate => candidate.id === requestId)
      return request !== undefined && ['done', 'blocked', 'failed'].includes(request.status)
    }, 'the recovery scan to re-arm the queued request consumer')
    const settled = ((await new queueModule.IntegrationQueueStore().read())
      .workspaces[workspace]?.requests ?? []).find(candidate => candidate.id === requestId)
    assert.equal(settled?.attempts, 1, 'the scan re-armed the lane consumer and the request was claimed exactly once')
  } finally {
    await dummy?.dispose()
    await new runModule.WorkspaceRunStore().run((state) => {
      delete state.runs[runKey]
    })
  }
})

test('a failed integrate stops the run after one request and does not requeue the review ticket', async () => {
  const state = { handledWakes: 0, starts: [], acks: 0, reviewAcks: 0, reviewRecorded: false, stoppedResult: '' }
  const worker = scriptedWorker({
    'demo/01': {
      async commit(info) {
        for (const worktree of info.worktrees) {
          await mkdir(join(worktree, 'src'), { recursive: true })
          await writeFile(join(worktree, 'src', 'task-01.ts'), 'task demo/01\n', 'utf8')
          runGit(['add', 'src/task-01.ts'], worktree)
          runGit(['commit', '-q', '-m', 'task demo/01'], worktree)
          // Commit the Worker's work but leave an uncommitted leftover, so the
          // integration preflight refuses with a terminal dirty-task-worktree
          // failure (the request, not the verification, fails).
          await writeFile(join(worktree, 'leftover.txt'), 'uncommitted worker work\n', 'utf8')
        }
      },
    },
  })
  const provider = nextProvider('integrate-failed')
  registerAdapter(provider, resumableDirector(state, worker))
  const { workspace } = await createBoundWorkspaceWithRepos('integrate-failed', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-first.md', ticketBody('01', 'First widget'))
  await writeTestSpec(workspace, 'demo')
  const controller = await ensureTestController(ctx, host, provider)
  const runKey = runModule.workspaceRunStateKey(workspace, 'demo')

  const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(delegated.isError, false, delegated.text)
  const value = delegated.result.value
  assert.equal(value.status, 'delegated')
  assert.ok(value.grantId)

  await waitUntil(
    async () => (await readRunStore().read()).runs[runKey]?.status === 'stopped',
    'the run to stop after the failed integration',
  )

  const record = (await readRunStore().read()).runs[runKey]
  assert.equal(record.stopReason, 'integration-failed')
  assert.equal(record.stopTaskId, 'demo/01')
  assert.match(record.stopMessage, /Task demo\/01 integration could not run: dirty-task-worktree/u)
  assert.match(record.stopMessage, /leftover\.txt/u)
  assert.ok(record.stoppedAt, 'the failed integration is a terminal stopped run')

  const requests = (await readQueueStore().read()).workspaces[workspace]?.requests ?? []
  const integrates = requests.filter(request => request.kind === 'integrate' && request.task === 'demo/01')
  assert.equal(integrates.length, 1, 'exactly one integrate request is submitted for the review ticket')
  assert.equal(integrates[0].status, 'failed')

  // Give a buggy loop time to submit the same review ticket again; the single
  // terminal request must be the only one for this run.
  await new Promise(resolve => setTimeout(resolve, 500))
  const later = (await readQueueStore().read()).workspaces[workspace]?.requests ?? []
  assert.equal(
    later.filter(request => request.kind === 'integrate' && request.task === 'demo/01').length,
    1,
    'the failed run does not requeue the same review ticket in a tight loop',
  )
  assert.equal((await readRunStore().read()).runs[runKey]?.status, 'stopped')

  const ticket = await readFile(join(workspace, '.scratch', 'demo', 'issues', '01-first.md'), 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* blocked$/m,
    'finalize moves the still-review ticket to blocked for need_you')
  assert.equal((await readGrantStore().read()).grants[value.grantId]?.status, 'revoked')

  await waitUntil(() => state.stoppedResult !== '', 'the orchestrator to receive the stopped start result')
  assert.match(state.stoppedResult, /finished: stopped \(integration-failed\)/u)
  assert.match(state.stoppedResult, /could not run: dirty-task-worktree/u)
})
