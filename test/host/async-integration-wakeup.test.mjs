/**
 * Real Host acceptance for environment-panel/12: integration is asynchronous
 * and the delegated orchestrator's `superagent_run start` blocks.
 *
 * A delegated orchestrator run enqueues its integration without waiting,
 * keeps dispatching other ready work, and then stays inside the same `start`
 * call while only queue requests remain: the record is persisted as
 * `waiting-integration`, the orchestrator Session turn stays open (so DSH's
 * Subagents column still shows running), and no stale "still suspended, call
 * start again" wake is sent while the in-process waiter owns the result. When
 * the queue drains the same loop continues under the SAME grant; repeated
 * starts cannot integrate or dispatch twice.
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
  latestNotificationGrantId,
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
// It lets the integration queue stay busy so the suspended state is stable
// enough to inspect and to exercise an extra (duplicate) wake.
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
  const scriptDir = await mkdtemp(join(host.home, 'async-verify-script-'))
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
  return `async-wake-${label}-${adapterCounter}`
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
  return (options.messages ?? []).filter(message => message.role === 'user'
    && messageText(message).includes('integration queue request'))
}

/** The compact Host notification card one model-facing message carries, if any. */
function notificationCard(message) {
  const text = messageText(message)
  const start = text.lastIndexOf('{"v":1')
  if (start < 0) return undefined
  try {
    return JSON.parse(text.slice(start).trim())
  } catch {
    return undefined
  }
}

/** Every compact Host notification card sent to one Session, oldest first. */
function cardsOf(options) {
  return (options.messages ?? [])
    .filter(message => message.role === 'user')
    .map(notificationCard)
    .filter(card => card !== undefined)
}

/** Grant id of the newest waiting-integration wake card. */
function grantIdOf(options) {
  const wake = cardsOf(options).filter(card => card.k === 'orchestrator-integration-wake').at(-1)
  return wake?.a?.g ?? /"grantId": "([^"]+)"/u.exec(allText(options))?.[1]
}

/** Whether the Host asked for the overall review (same-turn prompt or wake card). */
function reviewPrompted(options) {
  return cardsOf(options).some(card => card.k === 'orchestrator-review')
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

function mergeCount(requirementPath) {
  return runGit(['rev-list', '--merges', '--count', 'HEAD'], requirementPath).trim()
}

test('a delegated run keeps its turn open in waiting-integration and resumes in the same start call, without a wake', async () => {
  const provider = nextProvider('orchestrated')
  const workerStarts = []
  const worker = scriptedWorker({
    'demo/01': { onStart(info) { workerStarts.push(info.taskId) } },
    'demo/02': { onStart(info) { workerStarts.push(info.taskId) } },
  })
  const orchestratorStarts = []
  let handledWakes = 0
  let orchestratorAcks = 0
  let reviewRecorded = false
  const director = {
    worker,
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      // Each Host wake message for an integration queue result makes the
      // scripted orchestrator call superagent_run start again with the SAME
      // grant id named by that message.
      // The Host refuses to complete a delegated run until the feature's
      // overall review is recorded, and prompts the orchestrator to do it.
      if (reviewPrompted(options)) {
        if (!reviewRecorded) {
          reviewRecorded = true
          yield* emitToolCall(REVIEW_TOOL, {
            action: 'record',
            feature: 'demo',
            reviewer: 'orchestrator-review',
            verdict: 'pass',
            summary: 'The orchestrator reviewed the completed Task set against the spec.',
          })
          return
        }
        orchestratorAcks += 1
        yield* emitText('orchestrator recorded the overall review')
        return
      }
      const wakes = userWakes(options)
      if (wakes.length > handledWakes) {
        handledWakes = wakes.length
        const card = notificationCard(wakes.at(-1))
        assert.ok(card, 'the Host wake is one compact Host notification card')
        assert.equal(card.v, 1)
        assert.equal(card.k, 'orchestrator-integration-wake')
        assert.equal(card.a.f, 'demo')
        assert.ok(card.n.includes('Do not issue a new grant'), 'the card names the next step')
        const grantId = grantIdOf(options)
        assert.ok(grantId, 'the Host wake card carries the same grant id')
        assert.equal(card.a.g, grantId)
        orchestratorStarts.push(grantId)
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (orchestratorStarts.length === 0) {
        const grantId = latestNotificationGrantId(options) ?? /run grant ([A-Za-z0-9-]+)/u.exec(allText(options))?.[1]
        assert.ok(grantId, 'the orchestrator prompt names its grant')
        orchestratorStarts.push(grantId)
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      orchestratorAcks += 1
      yield* emitText('orchestrator acknowledged')
    },
  }
  registerAdapter(provider, director)

  const { workspace, agent } = await createBoundWorkspaceWithRepos('async-wake', ['repo-a'], provider)
  const ticketOne = await writeTicket(workspace, 'demo', '01-first.md', ticketBody('01', 'First widget'))
  const ticketTwo = await writeTicket(workspace, 'demo', '02-second.md', ticketBody('02', 'Second widget'))
  await writeTestSpec(workspace, 'demo')
  const requirement = join(workspace, 'repo-a')
  const controller = await ensureTestController(ctx, host, provider)
  const runKey = runModule.workspaceRunStateKey(workspace, 'demo')
  const readRecord = async () => (await new runModule.WorkspaceRunStore().read()).runs[runKey]
  const readGrant = async grantId => (await new grantModule.RunGrantStore().read()).grants[grantId]
  const readQueue = async () => (await new queueModule.IntegrationQueueStore().read()).workspaces[workspace]?.requests ?? []

  const delegated = await callTool(ctx, controller, 'superagent_portfolio', {
    action: 'delegate',
    workspace,
    feature: 'demo',
    plan: [runPlan('demo', '01'), runPlan('demo', '02')],
  })
  assert.equal(delegated.isError, false, delegated.text)
  const value = delegated.result.value
  assert.equal(value.status, 'delegated')
  assert.ok(value.grantId)
  assert.ok(value.orchestrator)

  // Wait for the state where the only remaining work is integration queue
  // requests: demo/01's integration is queued RUNNING (blocked in the gated
  // verification), and demo/02 has already been dispatched after that enqueue.
  await waitUntil(async () => {
    const record = await readRecord()
    return record?.status === 'waiting-integration'
      && (record.progress?.pending ?? []).some(op => op.purpose === 'integrate' && op.taskId === 'demo/01')
      && (record.progress?.pending ?? []).some(op => op.purpose === 'worktree' && op.taskId === 'demo/02')
      && await exists(join(workspace, '.verify-runs'))
  }, 'the run to suspend with demo/01 integration pending and demo/02 enqueued')

  const suspended = await readRecord()
  assert.equal(suspended.status, 'waiting-integration', 'the waiting state is persisted in runs.json')
  assert.equal((await readGrant(value.grantId))?.status, 'started',
    'the grant is NOT terminal while the run is waiting')
  assert.deepEqual([...suspended.progress.dispatchedTaskIds].sort(), ['demo/01', 'demo/02'],
    'the run loop kept dispatching demo/02 after it enqueued demo/01 integration')
  assert.deepEqual(workerStarts, ['demo/01'], 'demo/02 waits on the serial queue behind the integration')
  assert.equal(mergeCount(requirement), '1', 'demo/01 already merged; its post-integration verification is blocked')

  const pendingIds = suspended.progress.pending.map(op => op.requestId)
  assert.equal(pendingIds.length, 2, 'exactly the integration and the follow-on worktree are pending')
  const requestsAtSuspension = await readQueue()
  const integrateOne = requestsAtSuspension.filter(request => request.kind === 'integrate' && request.task === 'demo/01')
  const worktreeTwo = requestsAtSuspension.filter(request => request.kind === 'worktree' && request.task === 'demo/02')
  assert.equal(integrateOne.length, 1)
  assert.equal(worktreeTwo.length, 1)
  assert.equal(integrateOne[0].status, 'running', 'the gated verification keeps the integration request running')
  assert.equal(worktreeTwo[0].status, 'queued', 'the next worktree request is queued behind it')
  assert.equal(integrateOne[0].submitter, value.orchestrator,
    'the integration request records the submitting orchestrator Session')

  // The start call is still blocked in-process: the orchestrator Session turn
  // is open, so DSH keeps showing it as running rather than completed.
  const orchestratorAgent = ctx.agents.get(value.orchestrator)
  assert.ok(orchestratorAgent, 'the orchestrator Session is still live while its start call is blocked')
  assert.equal(orchestratorAgent.status, 'running', 'the orchestrator turn has NOT ended in waiting-integration')
  assert.equal(handledWakes, 0, 'no stale "call start again" wake is sent while the in-process waiter owns the result')
  assert.deepEqual(suspended.progress.wokenRequestIds, [],
    'the suppressed wake does not consume the one-wake-per-suspension claim')
  assert.equal(orchestratorStarts.length, 1, 'only the original start call is running; no wake-driven start happened')
  // Give a stray wake / terminal listener time to fire before the real release.
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(handledWakes, 0, 'the blocked waiter still suppresses the wake after a settle tick')
  assert.equal((await readRecord())?.status, 'waiting-integration', 'the loop is still waiting in the same call')

  // Release the gated verification: the same blocked start call observes the
  // terminal requests, continues the loop under the SAME grant and reaches the
  // terminal state with no wake message at all.
  await writeFile(join(workspace, '.verify-gate'), 'released', 'utf8')
  await waitUntil(async () => (await readRecord())?.status === 'completed'
    && (await readGrant(value.grantId))?.status === 'revoked', 'the blocked run to complete from its own start call')
  assert.equal(handledWakes, 0, 'the run continued without any "call start again" wake')
  assert.equal(orchestratorStarts.length, 1, 'no second start call was needed')

  const record = await readRecord()
  assert.equal(record.status, 'completed')
  assert.equal(record.grantId, value.grantId, 'the resumed run stayed under the same grant')
  assert.equal(record.owner, value.orchestrator)
  const revoked = await readGrant(value.grantId)
  assert.equal(revoked?.status, 'revoked', 'the grant is revoked only at the real terminal state')
  assert.equal(revoked?.revokedReason, 'completed')

  assert.deepEqual([...workerStarts].sort(), ['demo/01', 'demo/02'],
    'each Task was dispatched exactly once across all suspensions and wakes')
  assert.equal(workerStarts.length, 2)
  const ticketOneText = await readFile(ticketOne, 'utf8')
  const ticketTwoText = await readFile(ticketTwo, 'utf8')
  assert.match(ticketOneText, /^\*\*Execution:\*\* done$/m)
  assert.match(ticketTwoText, /^\*\*Execution:\*\* done$/m)
  assert.equal((ticketOneText.match(/^- \*\*Reference:\*\* integration:demo\/01$/gm) ?? []).length, 1,
    'demo/01 has exactly one integration execution entry')
  assert.equal((ticketTwoText.match(/^- \*\*Reference:\*\* integration:demo\/02$/gm) ?? []).length, 1,
    'demo/02 has exactly one integration execution entry')

  const finalRequests = await readQueue()
  assert.equal(finalRequests.filter(request => request.kind === 'integrate' && request.task === 'demo/01').length, 1)
  assert.equal(finalRequests.filter(request => request.kind === 'integrate' && request.task === 'demo/02').length, 1)
  assert.equal(finalRequests.filter(request => request.kind === 'worktree' && request.task === 'demo/01').length, 1)
  assert.equal(finalRequests.filter(request => request.kind === 'worktree' && request.task === 'demo/02').length, 1)
  assert.equal(mergeCount(requirement), '2', 'two Tasks merged, each exactly once')

  const ledger = await readFile(join(workspace, 'docs', 'notes', 'context.md'), 'utf8')
  assert.equal((ledger.match(/Task demo\/01: integrated/gu) ?? []).length, 1,
    'demo/01 integration was recorded once')
  assert.equal((ledger.match(/Task demo\/02: integrated/gu) ?? []).length, 1,
    'demo/02 integration was recorded once')
  assert.equal((await readFile(join(workspace, '.verify-runs'), 'utf8')).trim().split('\n').length, 2,
    'verification ran once per integration, not once per wake')
  assert.equal(await exists(join(workspace, '.scratch', 'demo', 'worktrees', '01-first')), false)
  assert.equal(await exists(join(workspace, '.scratch', 'demo', 'worktrees', '02-second')), false)
})


/** A manual clock for the waiting-integration tick: timers fire only when advanced. */
class WakeTickFakeClock {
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

/** One verification-blocked ticket the waiting run fixture refers to. */
function tickTask() {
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
function wakeTickRun(integration, requestId) {
  const key = 'ws\u0000demo'
  const grantId = 'grant-tick'
  const task = tickTask()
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

test('every waiting-integration tick asks the queue to re-arm the pending request consumer', async () => {
  const ensured = []
  const request = {
    id: 'req-tick-ensure',
    kind: 'integrate',
    workspace: '/ws',
    feature: 'demo',
    task: 'demo/01',
    submitter: 's-tick',
    status: 'running',
    attempts: 1,
    result: null,
    createdAt: '2026-12-22T10:00:00.000Z',
    updatedAt: '2026-12-22T10:00:00.000Z',
  }
  const integration = {
    queueRequest: async () => request,
    queuePosition: async () => undefined,
    // The pending request never settles while the run is blocked in the wait;
    // the wait's abort signal is what releases the test at the end.
    waitQueueRequest: (_id, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('the queue wait was aborted')), { once: true })
    }),
    onQueueProgress: () => () => undefined,
    ensureQueueScheduled: async id => { ensured.push(id) },
  }
  const { run, queueOperations } = wakeTickRun(integration, request.id)
  const abort = new AbortController()
  run.input.signal = abort.signal
  const clock = new WakeTickFakeClock()
  const waiting = queueOperations.suspendOrWait({ clock, pollWake: async () => false })
  await settleTicks()
  await clock.advance(1_000)
  await clock.advance(1_000)
  await clock.advance(1_000)
  assert.deepEqual(ensured, [request.id, request.id, request.id],
    'the re-arm call is made on every waiting-integration poll tick')
  abort.abort()
  assert.equal(await waiting, 'suspended', 'the wait returns to the recoverable suspended state on abort')
})
