/**
 * Real Host acceptance for portfolio-control/02: integration is asynchronous.
 *
 * A delegated orchestrator run enqueues its integration without waiting, keeps
 * dispatching other ready work, suspends as `waiting-integration` when only
 * queue requests remain, is woken by a Host message to the orchestrator
 * Session, and continues under the SAME grant. Repeated wakes / repeated
 * starts must neither integrate nor dispatch twice.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool, createWorkbenchWorkspace, runGit } from './helpers/workspace-fixture.mjs'
import { ensureTestController, writeTestSpec } from './helpers/test-controller.mjs'
import {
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
  const scriptDir = await mkdtemp(join(host.home, 'async-verify-script-'))
  const scriptPath = join(scriptDir, 'verify.mjs')
  await writeFile(scriptPath, VERIFY_SCRIPT, 'utf8')
  verifyCommand = `${shellQuote(process.execPath)} ${shellQuote(scriptPath)}`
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
      if (toolNames.includes('structured_output')) {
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

function grantIdOf(options) {
  return /"grantId": "([^"]+)"/u.exec(allText(options))?.[1]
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

test('a delegated run enqueues, keeps dispatching, suspends, wakes and resumes under the same grant, idempotently', async () => {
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
      if ((options.messages ?? []).some(message => message.role === 'user'
        && messageText(message).includes('SUPERAGENT_REVIEW_REQUIRED'))) {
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
        const grantId = grantIdOf(options)
        assert.ok(grantId, 'the Host wake message carries the same grant id')
        orchestratorStarts.push(grantId)
        yield* emitToolCall(RUN_TOOL, { action: 'start', grantId })
        return
      }
      if (orchestratorStarts.length === 0) {
        const grantId = /run grant ([A-Za-z0-9-]+)/u.exec(allText(options))?.[1]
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
  assert.equal(suspended.status, 'waiting-integration', 'the suspended state is persisted in runs.json')
  assert.equal((await readGrant(value.grantId))?.status, 'started',
    'the grant is NOT terminal while the run is suspended')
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
  assert.equal(handledWakes >= 1, true, 'the Host already woke the orchestrator for the first queue result')

  // A duplicate wake / repeated run call while already suspended must not
  // enqueue another integration or dispatch another Worker.
  const wakeText = [
    'The integration queue request duplicate-wake for Task demo/01 finished: duplicate wake.',
    `Call superagent_run with {"action": "start", "grantId": ${JSON.stringify(value.grantId)}} to continue under that same grant.`,
  ].join('\n')
  await ctx.subagents.sendMessage(
    controller,
    value.orchestrator,
    [{ type: 'text', text: wakeText }],
    { signal: new AbortController().signal },
  )
  await waitUntil(() => orchestratorStarts.length >= 3 && orchestratorAcks >= orchestratorStarts.length,
    'the repeated wake to make the orchestrator call superagent_run again and see its result')
  await waitUntil(async () => (await readRecord())?.status === 'waiting-integration',
    'the repeated start to suspend again without duplicating work')

  const requestsAfterRepeat = await readQueue()
  assert.equal(
    requestsAfterRepeat.filter(request => request.kind === 'integrate' && request.task === 'demo/01').length,
    1,
    'the repeated start did not enqueue a second integration of demo/01',
  )
  assert.equal(
    requestsAfterRepeat.filter(request => request.kind === 'worktree' && request.task === 'demo/02').length,
    1,
    'the repeated start did not enqueue a second demo/02 worktree request',
  )
  assert.deepEqual(workerStarts, ['demo/01'], 'the repeated start did not dispatch a Worker again')
  assert.equal(mergeCount(requirement), '1', 'the repeated start did not merge again')
  assert.equal((await readGrant(value.grantId))?.status, 'started',
    'a repeated start under the suspended grant still does not revoke it')
  assert.ok(orchestratorStarts.every(grantId => grantId === value.grantId),
    'every wake-driven start used the SAME grant')
  assert.equal(new Set(orchestratorStarts).size, 1)

  // Release the gated verification: the queue drains, the Host wakes the
  // orchestrator for each result, and the run continues to its terminal state.
  await writeFile(join(workspace, '.verify-gate'), 'released', 'utf8')
  await waitUntil(async () => (await readRecord())?.status === 'completed'
    && (await readGrant(value.grantId))?.status === 'revoked', 'the woken run to complete')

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
