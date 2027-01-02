import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool, createWorkbenchWorkspace, resolveNodeBinary } from './helpers/workspace-fixture.mjs'
import { provisionTestOrchestrator } from './helpers/test-orchestrator-grant.mjs'
import {
  deferred,
  executionEntries,
  runPlan,
  scriptedMain,
  scriptedWorker,
  ticketBody,
} from './helpers/workspace-run-script.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const RUN_TOOL = 'superagent_run'

let host
let ctx
let LlmAdapter
const handles = []
const disposers = []
let adapterCounter = 0
let verifyCommand

const VERIFY_SCRIPT = `import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { basename, dirname, join } from 'node:path'
const cwd = process.cwd()
const workspace = dirname(cwd)
let control = {}
try {
  control = JSON.parse(readFileSync(join(workspace, '.verify-control.json'), 'utf8'))
} catch {}
const mode = control.default ?? 'pass'
appendFileSync(join(workspace, '.verify-runs'), basename(cwd) + '\\n')
if (mode === 'gate-fail' || mode === 'gate-pass') {
  while (!existsSync(join(workspace, '.verify-release'))) {
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  if (mode === 'gate-fail') {
    process.stderr.write('shared verification failed intentionally\\n')
    process.exit(1)
  }
  process.exit(0)
}
if (mode === 'bump-always') {
  execFileSync('git', [
    '-c', 'user.name=Verification Race',
    '-c', 'user.email=verification-race@example.invalid',
    'commit', '--allow-empty', '-m', 'another feature merged while closeout verification ran',
  ], { cwd, stdio: 'ignore' })
  process.exit(0)
}
if (mode === 'fail') {
  process.stderr.write('closeout verification failed intentionally\\n')
  process.exit(1)
}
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
  const scriptDir = await mkdtemp(join(host.home, 'verify-closeout-script-'))
  const scriptPath = join(scriptDir, 'verify.mjs')
  await writeFile(scriptPath, VERIFY_SCRIPT, 'utf8')
  verifyCommand = `${shellQuote(resolveNodeBinary())} ${shellQuote(scriptPath)}`
  await ctx.plugin(pluginModule, pluginModule.Config({
    worker: { maxConcurrent: 1 },
    verify: {
      timing: 'closeout',
      repos: { 'repo-a': { command: verifyCommand, timeoutMs: 10_000 } },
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

async function createBoundWorkspaceWithRepos(label, provider) {
  const base = await mkdtemp(join(host.home, `${label}-`))
  const workspace = join(base, 'workspace')
  await createWorkbenchWorkspace(workspace, {
    title: `${label} workbench`,
    repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: `feature/${label}` }],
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

async function writeTicket(workspace, fileName, content) {
  const directory = join(workspace, '.scratch', 'demo', 'issues')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, fileName), content, 'utf8')
}

function nextProvider(label) {
  adapterCounter += 1
  return `verification-closeout-${label}-${adapterCounter}`
}

function registerAdapter(provider, handler) {
  class ScriptedAdapter extends LlmAdapter {
    async *stream(options) {
      yield* handler(options)
    }
  }
  const dispose = ctx.llm.registerAdapter([provider], new ScriptedAdapter())
  disposers.push(dispose)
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

async function issueGrant(agent) {
  const provisioned = await provisionTestOrchestrator(agent, 'demo')
  return provisioned.grantId
}

async function verificationRuns(workspace) {
  try {
    const text = await readFile(join(workspace, '.verify-runs'), 'utf8')
    return text.split('\n').filter(line => line !== '')
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return []
    throw error
  }
}

async function waitForTicketExecution(workspace, fileName, state, timeoutMs = 8000) {
  const path = join(workspace, '.scratch', 'demo', 'issues', fileName)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const text = await readFile(path, 'utf8')
      if (new RegExp(`^\\*\\*Execution:\\*\\* ${state}$`, 'm').test(text)) return text
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`timed out waiting for ${fileName} execution ${state}`)
}

test('closeout timing runs the configured verification once after all integrations', async () => {
  const provider = nextProvider('once')
  const gate = deferred()
  const worker = scriptedWorker({
    'demo/02': { gates: [gate.promise] },
  })
  registerAdapter(provider, scriptedMain({ worker }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-closeout-once', provider)
  await writeTicket(workspace, '01-build-widget.md', ticketBody('01', 'Build widget'))
  await writeTicket(workspace, '02-second.md', ticketBody('02', 'Second widget'))

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent)
  const pending = callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId,
    plan: [runPlan('demo', '01'), runPlan('demo', '02')],
  })
  const firstTicket = await waitForTicketExecution(workspace, '01-build-widget.md', 'done')
  assert.match(firstTicket, /^\*\*Execution:\*\* done$/m)
  assert.deepEqual(await verificationRuns(workspace), [],
    'closeout timing does not run verification after the first integration')

  gate.resolve()
  const result = await pending
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'completed')
  assert.deepEqual(await verificationRuns(workspace), ['repo-a'],
    'the configured verification ran once at closeout, not once per integrated Task')

  const second = await readFile(join(workspace, '.scratch', 'demo', 'issues', '02-second.md'), 'utf8')
  assert.match(second, /Post-integration verification passed for repository "repo-a"/)
  assert.match(second, /command "/)
  assert.match(second, /duration \d+ms/)
})

test('a Workspace verify-config.json supplies the closeout timing and per-slot command', async () => {
  const provider = nextProvider('workspace-closeout-file')
  registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-closeout-workspace-file', provider)
  const ticketPath = join(workspace, '.scratch', 'demo', 'issues', '01-build-widget.md')
  await writeTicket(workspace, '01-build-widget.md', ticketBody('01', 'Build widget'))
  await mkdir(join(workspace, '.scratch'), { recursive: true })
  await writeFile(join(workspace, '.scratch', 'verify-config.json'), JSON.stringify({
    timing: 'closeout',
    repos: {
      'repo-a': {
        command: `printf 'workspace-file:repo-a\\n' >> ${shellQuote(join(workspace, '.workspace-verify-runs'))}`,
        timeoutMs: 15_000,
      },
    },
  }), 'utf8')

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent)
  const result = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId,
    plan: [runPlan('demo', '01')],
  })
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'completed')
  assert.deepEqual((await readFile(join(workspace, '.workspace-verify-runs'), 'utf8'))
    .split('\n').filter(line => line !== ''), ['workspace-file:repo-a'],
  'the closeout verification ran the command from the Workspace file')
  assert.deepEqual(await verificationRuns(workspace), [],
    'the profile closeout command did not run')

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /Post-integration verification passed for repository "repo-a"/)
  assert.match(ticket, /workspace-verify-runs/)
})

test('a Workspace verify-config.json timing each overrides the profile closeout timing', async () => {
  const provider = nextProvider('workspace-each')
  const gate = deferred()
  const worker = scriptedWorker({
    'demo/02': { gates: [gate.promise] },
  })
  registerAdapter(provider, scriptedMain({ worker }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-closeout-workspace-each', provider)
  await writeTicket(workspace, '01-build-widget.md', ticketBody('01', 'Build widget'))
  await writeTicket(workspace, '02-second.md', ticketBody('02', 'Second widget'))
  await mkdir(join(workspace, '.scratch'), { recursive: true })
  await writeFile(join(workspace, '.scratch', 'verify-config.json'), JSON.stringify({
    timing: 'each',
    repos: {
      'repo-a': {
        command: `printf 'workspace-each:repo-a\\n' >> ${shellQuote(join(workspace, '.workspace-verify-runs'))}`,
        timeoutMs: 15_000,
      },
    },
  }), 'utf8')

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent)
  const pending = callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId,
    plan: [runPlan('demo', '01'), runPlan('demo', '02')],
  })
  const firstTicket = await waitForTicketExecution(workspace, '01-build-widget.md', 'done')
  assert.match(firstTicket, /^\*\*Execution:\*\* done$/m)
  assert.equal((await readFile(join(workspace, '.workspace-verify-runs'), 'utf8'))
    .split('\n').filter(line => line !== '').length, 1,
  'the Workspace each timing verified right after the first integration')

  gate.resolve()
  const result = await pending
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'completed')
  const records = (await readFile(join(workspace, '.workspace-verify-runs'), 'utf8'))
    .split('\n').filter(line => line !== '')
  assert.deepEqual(records, ['workspace-each:repo-a', 'workspace-each:repo-a'],
    'both integrations were verified inline under the Workspace each timing')
  assert.deepEqual(await verificationRuns(workspace), [],
    'the profile closeout command never ran for the Workspace each timing')
  const queueState = JSON.parse(await readFile(
    join(host.home, 'data', 'dsh-superagent-workbench', 'integration-queue.json'), 'utf8'))
  const closeoutRequests = (queueState.workspaces[workspace]?.requests ?? [])
    .filter(request => request.kind === 'verify' && request.closeout === true)
  assert.deepEqual(closeoutRequests, [],
    'the run loop scheduled no closeout pass under the Workspace each timing')
})

test('a closeout verification failure blocks the last integrated ticket and the next authorization re-runs only verification', async () => {
  const provider = nextProvider('retry')
  const workerStarts = []
  const worker = scriptedWorker({
    'demo/01': { onStart(info) { workerStarts.push(info.taskId) } },
    'demo/02': { onStart(info) { workerStarts.push(info.taskId) } },
  })
  registerAdapter(provider, scriptedMain({ worker }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-closeout-retry', provider)
  await writeTicket(workspace, '01-build-widget.md', ticketBody('01', 'Build widget'))
  await writeTicket(workspace, '02-second.md', ticketBody('02', 'Second widget'))
  await writeFile(join(workspace, '.verify-control.json'), JSON.stringify({ default: 'fail' }), 'utf8')

  await followupUser(agent, 'run this feature')
  const firstGrant = await issueGrant(agent)
  const first = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId: firstGrant,
    plan: [runPlan('demo', '01'), runPlan('demo', '02')],
  })
  assert.equal(first.isError, false, first.text)
  assert.equal(first.result.value.status, 'stopped')
  assert.equal(first.result.value.stopReason, 'verification-failed')
  assert.equal(first.result.value.stopTaskId, 'demo/02')
  assert.equal(workerStarts.length, 2)
  // The closeout stopMessage carries the same command attribution as a
  // per-ticket failure: command, exit code, output path and the zh/en hint.
  const stopMessage = first.result.value.stopMessage
  assert.match(stopMessage, /command "/)
  assert.match(stopMessage, /exit code: 1/)
  assert.match(stopMessage, /full output: \.scratch\/demo\/verifications\//)
  assert.match(stopMessage, /命令错，不是代码错/)
  assert.match(stopMessage, /a command problem, not a code failure/)
  assert.match(stopMessage, /set-verify-config/)
  assert.match(stopMessage, /不会自动改配置/)
  assert.match(stopMessage, /never changed automatically/)

  const firstTicket = await readFile(join(workspace, '.scratch', 'demo', 'issues', '01-build-widget.md'), 'utf8')
  const secondTicketPath = join(workspace, '.scratch', 'demo', 'issues', '02-second.md')
  const secondTicket = await readFile(secondTicketPath, 'utf8')
  assert.match(firstTicket, /^\*\*Execution:\*\* done$/m)
  assert.match(secondTicket, /^\*\*Execution:\*\* blocked$/m)
  assert.match(secondTicket, /Post-integration verification failed/)
  assert.match(secondTicket, /exit code: 1/)
  assert.match(secondTicket, /full output: \.scratch\/demo\/verifications\//)
  assert.match(secondTicket, /命令错，不是代码错/)
  assert.match(secondTicket, /existing verification re-run path/)
  assert.equal((await verificationRuns(workspace)).length, 1)
  const beforeRetry = executionEntries(secondTicket)
  assert.equal(beforeRetry.filter(entry => entry.status === 'done'
    && entry.reference === 'integration:demo/02').length, 1,
  'the closeout integration already recorded the integration evidence before verification failed')
  assert.equal(beforeRetry.at(-1).status, 'blocked')
  assert.equal(beforeRetry.at(-1).reference, 'verification:demo/02')

  await writeFile(join(workspace, '.verify-control.json'), JSON.stringify({ default: 'pass' }), 'utf8')
  await followupUser(agent, 'run this feature')
  const secondGrant = await issueGrant(agent)
  const second = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId: secondGrant,
    plan: [],
  })
  assert.equal(second.isError, false, second.text)
  assert.equal(second.result.value.status, 'completed')
  assert.equal(workerStarts.length, 2, 'the verification-only re-run dispatched no Worker again')
  const retriedTicket = await readFile(secondTicketPath, 'utf8')
  assert.match(retriedTicket, /^\*\*Execution:\*\* done$/m)
  const afterRetry = executionEntries(retriedTicket)
  assert.deepEqual(afterRetry.slice(0, beforeRetry.length), beforeRetry,
    'the earlier integration and blocked verification entries stay untouched and in order')
  assert.equal(afterRetry.length, 5)
  assert.equal(afterRetry.filter(entry => entry.status === 'done'
    && entry.reference === 'integration:demo/02').length, 1,
  're-running verification does not accumulate a duplicate integration evidence entry')
  assert.equal((await verificationRuns(workspace)).length, 2,
    'the only command run by the next authorization was the verification re-run')
})

test('a closeout verification whose HEAD keeps moving is superseded, not failed, and stays rerunnable', async () => {
  const provider = nextProvider('superseded')
  const workerStarts = []
  const worker = scriptedWorker({
    'demo/01': { onStart(info) { workerStarts.push(info.taskId) } },
    'demo/02': { onStart(info) { workerStarts.push(info.taskId) } },
  })
  registerAdapter(provider, scriptedMain({ worker }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-closeout-superseded', provider)
  await writeTicket(workspace, '01-build-widget.md', ticketBody('01', 'Build widget'))
  await writeTicket(workspace, '02-second.md', ticketBody('02', 'Second widget'))
  await writeFile(join(workspace, '.verify-control.json'), JSON.stringify({ default: 'bump-always' }), 'utf8')

  await followupUser(agent, 'run this feature')
  const firstGrant = await issueGrant(agent)
  const first = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId: firstGrant,
    plan: [runPlan('demo', '01'), runPlan('demo', '02')],
  })
  assert.equal(first.isError, false, first.text)
  assert.equal(first.result.value.status, 'stopped')
  assert.equal(first.result.value.stopReason, 'verification-superseded',
    'a moved HEAD is not verification-failed')
  assert.equal(first.result.value.stopTaskId, 'demo/02')
  assert.match(first.result.value.stopMessage, /superseded, not a failure/)
  assert.match(first.result.value.stopMessage, /HEAD moved from [0-9a-f]{40} to [0-9a-f]{40}/)
  assert.equal(workerStarts.length, 2)
  assert.equal((await verificationRuns(workspace)).length, 2,
    'the closeout verification ran once and was requeued once')

  const secondTicketPath = join(workspace, '.scratch', 'demo', 'issues', '02-second.md')
  const raced = await readFile(secondTicketPath, 'utf8')
  assert.match(raced, /^\*\*Execution:\*\* blocked$/m)
  assert.match(raced, /Post-integration verification superseded/)
  assert.doesNotMatch(raced, /Post-integration verification failed/)
  assert.match(raced, /HEAD moved from [0-9a-f]{40} to [0-9a-f]{40}/)

  // A new authorization re-runs only verification, now against a stable HEAD.
  await writeFile(join(workspace, '.verify-control.json'), JSON.stringify({ default: 'pass' }), 'utf8')
  await followupUser(agent, 'run this feature')
  const secondGrant = await issueGrant(agent)
  const second = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId: secondGrant,
    plan: [],
  })
  assert.equal(second.isError, false, second.text)
  assert.equal(second.result.value.status, 'completed')
  assert.equal(workerStarts.length, 2, 'the verification-only re-run dispatched no Worker again')
  assert.equal((await verificationRuns(workspace)).length, 3)
  assert.match(await readFile(secondTicketPath, 'utf8'), /^\*\*Execution:\*\* done$/m)
})

/** Async poll helper for the queue state of one test workspace. */
async function waitForCondition(predicate, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for ${label}`)
}

/** The verify requests persisted for one test Workspace. */
async function verifyQueueRequests(workspace) {
  const state = JSON.parse(await readFile(
    join(host.home, 'data', 'dsh-superagent-workbench', 'integration-queue.json'), 'utf8'))
  return (state.workspaces[workspace]?.requests ?? []).filter(request => request.kind === 'verify')
}

test('two verification retries on the same HEAD share one verify run; a shared failure blocks both and both stay retryable', async () => {
  const provider = nextProvider('shared-head')
  const workerStarts = []
  const worker = scriptedWorker({
    'demo/01': { onStart(info) { workerStarts.push(info.taskId) } },
    'demo/02': { onStart(info) { workerStarts.push(info.taskId) } },
  })
  registerAdapter(provider, scriptedMain({ worker }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-shared-head', provider)
  await writeTicket(workspace, '01-build-widget.md', ticketBody('01', 'Build widget'))
  await writeTicket(workspace, '02-second.md', ticketBody('02', 'Second widget'))
  const ticketOnePath = join(workspace, '.scratch', 'demo', 'issues', '01-build-widget.md')
  const ticketTwoPath = join(workspace, '.scratch', 'demo', 'issues', '02-second.md')
  const controlPath = join(workspace, '.verify-control.json')
  const releasePath = join(workspace, '.verify-release')
  await writeFile(controlPath, JSON.stringify({ default: 'fail' }), 'utf8')

  await followupUser(agent, 'run this feature')
  const firstGrant = await issueGrant(agent)
  const first = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId: firstGrant,
    plan: [runPlan('demo', '01'), runPlan('demo', '02')],
  })
  assert.equal(first.isError, false, first.text)
  assert.equal(first.result.value.status, 'stopped')
  assert.equal(first.result.value.stopReason, 'verification-failed')
  assert.deepEqual(await verificationRuns(workspace), ['repo-a'])

  // The closeout failure blocked only the last integrated ticket. Record the
  // same verification-blocked state for the first ticket so both tickets wait
  // on verification at the same HEAD.
  const blocked = await callTool(ctx, agent, 'superagent_task', {
    action: 'append_report',
    feature: 'demo',
    task: 'demo/01',
    reportStatus: 'blocked',
    summary: 'Post-integration verification failed for Task demo/01: fixture',
    reference: 'verification:demo/01',
  })
  assert.equal(blocked.isError, false, blocked.text)
  const beforeSecondRun = await readFile(ticketOnePath, 'utf8')
  await writeFile(ticketOnePath,
    beforeSecondRun.replace(/^\*\*Execution:\*\* done$/m, '**Execution:** blocked'), 'utf8')

  // Both tickets retry at the same HEAD; the command waits so the second
  // request is guaranteed to arrive while the first one is still running.
  await writeFile(controlPath, JSON.stringify({ default: 'gate-fail' }), 'utf8')
  await followupUser(agent, 'run this feature')
  const secondGrant = await issueGrant(agent)
  const secondPending = callTool(ctx, agent, RUN_TOOL, {
    action: 'start', feature: 'demo', grantId: secondGrant, plan: [],
  })
  await waitForCondition(async () => (await verifyQueueRequests(workspace))
    .filter(request => request.closeout !== true).length === 2, 'both retry verify requests')
  await writeFile(releasePath, 'go', 'utf8')
  const second = await secondPending
  assert.equal(second.isError, false, second.text)
  assert.equal(second.result.value.status, 'stopped')
  assert.equal(second.result.value.stopReason, 'verification-failed')
  assert.deepEqual(await verificationRuns(workspace), ['repo-a', 'repo-a'],
    'both tickets shared one verify command, which failed once')

  const retriesAfterFailure = (await verifyQueueRequests(workspace)).filter(request => request.closeout !== true)
  assert.equal(retriesAfterFailure.length, 2)
  const leader = retriesAfterFailure.find(request => request.verifyLeader === undefined)
  const follower = retriesAfterFailure.find(request => request.verifyLeader !== undefined)
  assert.ok(leader !== undefined, 'one retry request led the shared verification')
  assert.ok(follower !== undefined, 'the other retry request joined it as a follower')
  assert.equal(follower.verifyLeader, leader.id)
  assert.equal(follower.verifyKey, leader.verifyKey)
  assert.equal(leader.status, 'blocked')
  assert.equal(follower.status, 'blocked', 'the shared failure blocked the follower as well')
  for (const [path, taskId] of [[ticketOnePath, 'demo/01'], [ticketTwoPath, 'demo/02']]) {
    const text = await readFile(path, 'utf8')
    assert.match(text, /^\*\*Execution:\*\* blocked$/m)
    const latest = executionEntries(text).at(-1)
    assert.equal(latest.reference, `verification:${taskId}`, 'each ticket has its own verification record')
    assert.equal(latest.status, 'blocked')
    assert.match(text, /Post-integration verification failed/)
  }

  // Both blocked tickets remain retryable: the next authorization runs one
  // shared passing verification through the same gate and both become done.
  await rm(releasePath, { force: true })
  await writeFile(controlPath, JSON.stringify({ default: 'gate-pass' }), 'utf8')
  await followupUser(agent, 'run this feature')
  const thirdGrant = await issueGrant(agent)
  const thirdPending = callTool(ctx, agent, RUN_TOOL, {
    action: 'start', feature: 'demo', grantId: thirdGrant, plan: [],
  })
  await waitForCondition(async () => (await verifyQueueRequests(workspace))
    .filter(request => request.closeout !== true).length === 4, 'both retry verify requests again')
  await writeFile(releasePath, 'go again', 'utf8')
  const third = await thirdPending
  assert.equal(third.isError, false, third.text)
  assert.equal(third.result.value.status, 'completed')
  assert.deepEqual(await verificationRuns(workspace), ['repo-a', 'repo-a', 'repo-a'],
    'the two blocked tickets shared one passing verify command')
  assert.equal(workerStarts.length, 2, 'verification-only retries dispatched no Worker again')
  for (const [path, taskId] of [[ticketOnePath, 'demo/01'], [ticketTwoPath, 'demo/02']]) {
    const text = await readFile(path, 'utf8')
    assert.match(text, /^\*\*Execution:\*\* done$/m)
    const verification = executionEntries(text)
      .filter(entry => entry.reference === `verification:${taskId}`).at(-1)
    assert.equal(verification?.status, 'done')
    assert.match(text, /Post-integration verification passed for repository "repo-a"/)
  }
})
