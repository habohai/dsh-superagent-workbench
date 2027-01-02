import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool, createWorkbenchWorkspace, resolveNodeBinary, runGit } from './helpers/workspace-fixture.mjs'
import { provisionTestOrchestrator } from './helpers/test-orchestrator-grant.mjs'
import {
  deferred,
  executionEntries,
  report,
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
let queueModule
const handles = []
const disposers = []
let adapterCounter = 0
let verifyCommand
let workspaceVerifyCommand

const WORKSPACE_VERIFY_SCRIPT = `import { appendFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
const cwd = process.cwd()
const tag = process.argv[2] ?? 'workspace'
appendFileSync(join(dirname(cwd), '.workspace-verify-runs'), tag + ':' + basename(cwd) + '\\n')
process.stdout.write('workspace verify ' + tag + ' for ' + basename(cwd) + '\\n')
process.exit(0)
`

const VERIFY_SCRIPT = `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { basename, dirname, join } from 'node:path'

const cwd = process.cwd()
const workspace = dirname(cwd)
const slot = basename(cwd)
let control = {}
try {
  control = JSON.parse(readFileSync(join(workspace, '.verify-control.json'), 'utf8'))
} catch {}
const mode = control[slot] ?? control.default ?? 'pass'
appendFileSync(join(workspace, '.verify-runs'), slot + '\\n')
process.stdout.write('verify ' + slot + ' mode=' + mode + '\\n')
// Simulate another feature merging into the same requirement worktree while
// the verification command is running: an empty commit advances HEAD without
// touching the tree the command is reading.
function bumpHead() {
  execFileSync('git', [
    '-c', 'user.name=Verification Race',
    '-c', 'user.email=verification-race@example.invalid',
    'commit', '--allow-empty', '-m', 'another feature merged while verification ran',
  ], { cwd, stdio: 'ignore' })
}
if (mode === 'bump' || mode === 'bump-fail' || mode === 'bump-always') {
  const marker = join(workspace, '.verify-bumped')
  const first = mode === 'bump-always' || !existsSync(marker)
  if (first && mode !== 'bump-always') writeFileSync(marker, '1\\n')
  if (first) bumpHead()
  if (mode === 'bump-fail' && first) {
    process.stderr.write('verification failed intentionally during the raced run for ' + slot + '\\n')
    process.exit(1)
  }
  process.exit(0)
}
if (mode === 'gate-once') {
  // Block only the first verification of the run until the test drops the
  // gate: later verifications (for example a second Ticket's integration)
  // pass immediately on a stable HEAD.
  const marker = join(workspace, '.verify-gated')
  if (!existsSync(marker)) {
    writeFileSync(marker, '1\\n')
    const deadline = Date.now() + 20000
    while (!existsSync(join(workspace, '.verify-gate')) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    if (!existsSync(join(workspace, '.verify-gate'))) {
      process.stderr.write('verification gate was never released for ' + slot + '\\n')
      process.exit(1)
    }
  }
  process.exit(0)
}
if (mode === 'fail') {
  process.stdout.write('▶ demo suite\\n')
  process.stdout.write('  ✔ passes fine (0.1ms)\\n')
  process.stdout.write('  ✖ adds numbers (0.2ms)\\n')
  process.stdout.write('ℹ fail 1\\n')
  process.stdout.write('\\n✖ failing tests:\\n\\ntest at test/host/demo.test.mjs:12:1\\n✖ adds numbers (0.2ms)\\n  AssertionError [ERR_ASSERTION]: expected 2 to equal 3\\n')
  process.stderr.write('verification failed intentionally for ' + slot + '\\n')
  process.exit(1)
}
if (mode === 'fail-dirty') {
  // A genuine code failure that also leaves the worktree dirty: the non-zero
  // exit keeps deciding the verdict.
  writeFileSync(join(cwd, 'verify-dirty.txt'), 'left behind by verification\\n')
  process.stderr.write('verification failed intentionally for ' + slot + '\\n')
  process.exit(1)
}
if (mode === 'sleep') {
  setTimeout(() => process.exit(0), 30000)
} else if (mode === 'dirty') {
  writeFileSync(join(cwd, 'verify-dirty.txt'), 'left behind by verification\\n')
  process.exit(0)
} else {
  process.exit(0)
}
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
  queueModule = await import(pathToFileURL(join(host.workspace, 'lib', 'integration-queue.js')).href)
  ;({ LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  ))
  const scriptDir = await mkdtemp(join(host.home, 'verify-script-'))
  const scriptPath = join(scriptDir, 'verify.mjs')
  await writeFile(scriptPath, VERIFY_SCRIPT, 'utf8')
  const nodeBin = resolveNodeBinary()
  verifyCommand = `${shellQuote(nodeBin)} ${shellQuote(scriptPath)}`
  const workspaceScriptPath = join(scriptDir, 'workspace-verify.mjs')
  await writeFile(workspaceScriptPath, WORKSPACE_VERIFY_SCRIPT, 'utf8')
  workspaceVerifyCommand = (tag) =>
    `${shellQuote(nodeBin)} ${shellQuote(workspaceScriptPath)} ${shellQuote(tag)}`
  await ctx.plugin(pluginModule, pluginModule.Config({
    verify: {
      timing: 'each',
      repos: {
        'repo-a': { command: verifyCommand, timeoutMs: 10_000 },
        'repo-b': { command: verifyCommand, timeoutMs: 10_000 },
        'repo-timeout': { command: verifyCommand, timeoutMs: 120 },
        'repo-missing': { command: 'superagent-verification-command-that-does-not-exist', timeoutMs: 5_000 },
        'repo-empty': { command: '', timeoutMs: 5_000 },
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

function nextProvider(label) {
  adapterCounter += 1
  return `verification-${label}-${adapterCounter}`
}

function registerAdapter(provider, handler) {
  const calls = []
  class ScriptedAdapter extends LlmAdapter {
    async *stream(options) {
      calls.push(options)
      yield* handler(options)
    }
  }
  const dispose = ctx.llm.registerAdapter([provider], new ScriptedAdapter())
  disposers.push(dispose)
  return calls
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

async function issueGrant(agent, feature) {
  const provisioned = await provisionTestOrchestrator(agent, feature)
  return provisioned.grantId
}

async function startRun(agent, grantId, plan) {
  return await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId,
    plan,
  })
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

async function setVerifyControl(workspace, control) {
  await writeFile(join(workspace, '.verify-control.json'), JSON.stringify(control), 'utf8')
}

async function writeWorkspaceVerifyConfig(workspace, config) {
  await writeRawWorkspaceVerifyConfig(workspace, JSON.stringify(config))
}

async function writeRawWorkspaceVerifyConfig(workspace, text) {
  await mkdir(join(workspace, '.scratch'), { recursive: true })
  await writeFile(join(workspace, '.scratch', 'verify-config.json'), text, 'utf8')
}

async function workspaceVerificationRuns(workspace) {
  try {
    const text = await readFile(join(workspace, '.workspace-verify-runs'), 'utf8')
    return text.split('\n').filter(line => line !== '')
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return []
    throw error
  }
}

async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

async function waitForCondition(predicate, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function branchExists(requirementPath, branch) {
  try {
    runGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], requirementPath)
    return true
  } catch {
    return false
  }
}

/**
 * A Worker for a two-repository Task that commits only repo-a: repo-b is in
 * the write scope but carries 0 commits after its baseline (a no-op). The done
 * Report names only the commit that was really made.
 */
function mixedZeroCommitWorker() {
  const workerStarts = []
  const doneReport = report()
  const worker = scriptedWorker({
    'demo/01': {
      reports: [doneReport],
      onStart(info) {
        workerStarts.push(info.taskId)
      },
      async commit(info) {
        for (const worktree of info.worktrees) {
          if (basename(worktree) !== 'repo-a') continue
          await mkdir(join(worktree, 'src'), { recursive: true })
          await writeFile(join(worktree, 'src', 'task-01.ts'), 'task demo/01 repo-a\n', 'utf8')
          runGit(['add', 'src/task-01.ts'], worktree)
          runGit(['commit', '-q', '-m', 'task demo/01 repo-a'], worktree)
        }
        const integratedWorktree = info.worktrees.find(worktree => basename(worktree) === 'repo-a')
        doneReport.commits = [runGit(['rev-parse', 'HEAD'], integratedWorktree).trim()]
      },
    },
  })
  return { worker, workerStarts }
}

test('runs the configured verification after each integration and continues the run', async () => {
  const provider = nextProvider('pass')
  registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-pass', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  await writeTicket(workspace, 'demo', '02-second.md', ticketBody('02', 'Second widget'))

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await startRun(agent, grantId, [runPlan('demo', '01'), runPlan('demo', '02')])
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'completed')
  assert.deepEqual([...result.result.value.completedTaskIds].sort(), ['demo/01', 'demo/02'])
  assert.deepEqual(await verificationRuns(workspace), ['repo-a', 'repo-a'],
    'the Host ran the configured full verification once after each integration')

  const first = await readFile(join(workspace, '.scratch', 'demo', 'issues', '01-build-widget.md'), 'utf8')
  assert.match(first, /Post-integration verification passed/)
  const firstEntries = executionEntries(first)
  assert.equal(firstEntries.filter(entry => entry.status === 'done'
    && entry.reference === 'integration:demo/01').length, 1,
  'the one-shot integration path writes exactly one integration evidence entry')
  assert.equal(firstEntries.filter(entry => entry.reference?.startsWith('verification:')).length, 0,
    'the one-shot path folds verification evidence into the integration entry, not a separate verification entry')
  assert.match(first, /command "/)
  assert.match(first, /duration \d+ms/)
  assert.doesNotMatch(first, /failing tests:/, 'the success-path record is not enlarged with failure detail')
  assert.doesNotMatch(first, /full output:/, 'the success-path record names no failure log')
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'verifications')), false,
    'a passing verification writes no failure log')
  assert.equal(runGit(['status', '--porcelain'], join(workspace, 'repo-a')).trim(), '')
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget')), false)

  const queueState = JSON.parse(await readFile(
    join(host.home, 'data', 'dsh-superagent-workbench', 'integration-queue.json'), 'utf8'))
  const integrated = (queueState.workspaces[workspace]?.requests ?? [])
    .find(request => request.kind === 'integrate' && request.task === 'demo/01' && request.status === 'done')
  const verifiedHead = integrated?.result?.payload?.repos?.[0]?.mergeCommit
  assert.ok(verifiedHead, 'the integration result carries the merge commit for repo-a')
  assert.equal(integrated?.result?.payload?.verifiedCommit, verifiedHead,
    'the integration result records the commit the verification was pinned to')
  assert.equal(integrated?.result?.payload?.verification?.verifiedCommit, verifiedHead)
  assert.match(first, new RegExp(`verified commit ${verifiedHead}`),
    'the verification evidence names the verified commit')
  const lockAfterRun = JSON.parse(await readFile(
    join(host.home, 'data', 'dsh-superagent-workbench', 'verify-lock.json'), 'utf8'))
  assert.equal(lockAfterRun.workspaces[workspace], undefined, 'the verification read lock is released after the run')
})

test('a running verification exposes its phase, heartbeat and output tail on the queue request', async () => {
  const provider = nextProvider('activity')
  registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-activity', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  await setVerifyControl(workspace, { default: 'gate-once' })

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const started = startRun(agent, grantId, [runPlan('demo', '01')])

  const queueFile = join(host.home, 'data', 'dsh-superagent-workbench', 'integration-queue.json')
  const readQueue = async () => {
    try {
      return JSON.parse(await readFile(queueFile, 'utf8'))
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return { version: 1, workspaces: {} }
      }
      throw error
    }
  }
  let verifyingRequest
  await waitForCondition(async () => {
    const state = await readQueue()
    const requests = Object.values(state.workspaces).flatMap(workspaceState => workspaceState.requests)
    verifyingRequest = requests.find(request => request.kind === 'integrate' && request.phase === 'verifying')
    return verifyingRequest !== undefined
  }, 'the queue request to report its verifying phase')

  assert.equal(verifyingRequest.status, 'running')
  assert.match(verifyingRequest.detail ?? '', /verify/u,
    'the stage detail names the verification command being run')
  assert.ok(verifyingRequest.heartbeatAt !== undefined, 'the verifying stage refreshes the heartbeat')

  // Detailed progress lands on the run record as a non-context line.
  const runsFile = join(host.home, 'data', 'dsh-superagent-workbench', 'runs.json')
  const runState = JSON.parse(await readFile(runsFile, 'utf8'))
  const record = Object.values(runState.runs).find(candidate => candidate.feature === 'demo')
  assert.ok(record)
  const lines = (record.progress.activity ?? []).map(entry => entry.text)
  assert.ok(lines.some(line => /\[queue\] integrate demo\/01 → verifying/.test(line)),
    `the run records the stage transition: ${lines.join(' | ')}`)
  const userTexts = agent.session.snapshotEvents()
    .filter(event => event.type === 'user/message')
    .map(event => event.data.content.map(block => block.text ?? '').join(''))
  assert.equal(userTexts.some(text => text.includes('[queue]')), false,
    'the progress lines never become a model-visible message')

  await writeFile(join(workspace, '.verify-gate'), '1\n', 'utf8')
  const result = await started
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'completed')

  const finishedState = await readQueue()
  const finished = Object.values(finishedState.workspaces)
    .flatMap(workspaceState => workspaceState.requests)
    .find(request => request.kind === 'integrate' && request.task === 'demo/01')
  assert.equal(finished?.phase, 'done', 'a settled request carries the terminal stage')
  assert.match(finished?.outputTail ?? '', /verify repo-a mode=/u,
    'the tail keeps the verification output after the request settles')
  assert.equal((finished?.outputTail ?? '').split('\n').length <= 20, true,
    'the tail is bounded by the configured line count')
})

test('a verification failure blocks the ticket, stops the run, and preserves the merged commit and scene', async () => {
  const provider = nextProvider('fail')
  registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-fail', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  const requirement = join(workspace, 'repo-a')
  const headBefore = runGit(['rev-parse', 'HEAD'], requirement).trim()
  await setVerifyControl(workspace, { default: 'fail' })

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await startRun(agent, grantId, [runPlan('demo', '01')])
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'stopped')
  assert.equal(result.result.value.stopReason, 'verification-failed')
  assert.equal(result.result.value.stopTaskId, 'demo/01')
  assert.ok(result.result.value.stoppedTaskIds.includes('demo/01'))

  // The message back to the DL attributes the failure to the command as well
  // as to the code: the command, its exit code and the persisted output path.
  const stopMessage = result.result.value.stopMessage
  assert.match(stopMessage, /command "/)
  assert.match(stopMessage, /exit code: 1/)
  assert.match(stopMessage, /full output: \.scratch\/demo\/verifications\//)
  assert.match(stopMessage, /full output: \.scratch\/demo\/verifications\/[^;\s]+\.log/)
  assert.match(stopMessage, /verify\.mjs/)
  // ... plus the readable zh/en path for a suspected command problem: DL
  // proposes a new command + evidence, a human confirms, change verify-config
  // through the 02 entry, then re-run the existing verification path.
  assert.match(stopMessage, /命令错，不是代码错/)
  assert.match(stopMessage, /新命令 \+ 证据/)
  assert.match(stopMessage, /人确认/)
  assert.match(stopMessage, /set-verify-config/)
  assert.match(stopMessage, /验证重跑路径/)
  assert.match(stopMessage, /不会自动改配置/)
  assert.match(stopMessage, /a command problem, not a code failure/)
  assert.match(stopMessage, /proposes a new command \+ evidence/)
  assert.match(stopMessage, /a human confirms/)
  assert.match(stopMessage, /existing verification re-run path/)
  assert.match(stopMessage, /never changed automatically/)
  assert.equal(await pathExists(join(workspace, '.scratch', 'verify-config.json')), false,
    'a verification failure never auto-creates or edits the Workspace verify config')

  const headAfter = runGit(['rev-parse', 'HEAD'], requirement).trim()
  assert.notEqual(headAfter, headBefore, 'the successful merge commit is preserved, not rolled back')
  assert.equal(await readFile(join(requirement, 'src', 'task-01.ts'), 'utf8'), 'task demo/01 repo-a\n')
  assert.equal(runGit(['status', '--porcelain'], requirement).trim(), '')
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget')), true,
    'the task worktree is preserved')
  assert.equal(branchExists(requirement, 'task/demo/01-build-widget'), true, 'the task branch is preserved')

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* blocked$/m)
  assert.match(ticket, /Post-integration verification failed/)
  assert.match(ticket, /verification failed intentionally/)
  assert.match(ticket, /duration \d+ms/)
  assert.match(ticket, /^- \*\*Reference:\*\* verification:demo\/01$/m)
  assert.match(ticket, /exit code: 1/)
  assert.match(ticket, /命令错，不是代码错/)
  assert.match(ticket, /a command problem, not a code failure/)
  assert.match(ticket, /set-verify-config/)

  const verification = executionEntries(ticket).find(entry => entry.reference === 'verification:demo/01')
  assert.ok(verification, 'the ticket carries the verification Execution record')
  assert.match(verification.summary, /test at test\/host\/demo\.test\.mjs:12:1: adds numbers/,
    'the summary carries the failing test file:line and name')
  assert.match(verification.summary, /AssertionError \[ERR_ASSERTION\]: expected 2 to equal 3/,
    'the summary carries the failing test first error line')
  assert.doesNotMatch(verification.summary, /✔/, 'the summary is not just a run of passing checks')

  const logRelative = /full output: (\.scratch\/demo\/verifications\/[^;\s]+\.log)/.exec(ticket)?.[1]
  assert.ok(logRelative, 'the Execution record gives the persisted full-output path: ' + ticket)
  const logPath = join(workspace, logRelative)
  assert.equal(await pathExists(logPath), true, 'the full verification output was persisted')
  const log = await readFile(logPath, 'utf8')
  assert.match(log, /✖ failing tests:/, 'the log contains the node:test failing-tests section')
  assert.match(log, /AssertionError \[ERR_ASSERTION\]: expected 2 to equal 3/)
  assert.match(log, /verification failed intentionally/, 'the log keeps the full output, not only the summary')
})

test('an unconfigured repository does not run verification and integrates as before', async () => {
  const provider = nextProvider('unconfigured')
  registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-unconfigured', ['repo-unconfigured'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await startRun(agent, grantId, [runPlan('demo', '01', ['repo-unconfigured'])])
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'completed')
  assert.deepEqual(await verificationRuns(workspace), [], 'nothing ran for an unconfigured repository')
  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
})

test('a passing verification that leaves the requirement worktree dirty is superseded, not failed', async () => {
  const provider = nextProvider('dirty')
  registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-dirty', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  await setVerifyControl(workspace, { default: 'dirty' })

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await startRun(agent, grantId, [runPlan('demo', '01')])
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'stopped')
  assert.equal(result.result.value.stopReason, 'verification-superseded',
    'a worktree dirtied by a concurrent change is never verification-failed')
  assert.match(result.result.value.stopMessage, /not a code failure/)
  assert.match(result.result.value.stopMessage, /exitCode: 0/)
  assert.match(result.result.value.stopMessage, /verify-dirty\.txt/)

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* blocked$/m)
  assert.match(ticket, /Post-integration verification superseded/)
  assert.doesNotMatch(ticket, /Post-integration verification failed/)
  const verification = executionEntries(ticket).find(entry => entry.reference === 'verification:demo/01')
  assert.ok(verification, 'the ticket carries the verification Execution record')
  assert.equal(verification.status, 'blocked')
  assert.match(verification.summary, /exitCode: 0/, 'the record names the passing exit code')
  assert.match(verification.summary, /changed files: .*verify-dirty\.txt/, 'the record names the changed file')
  assert.match(verification.summary, /not a code failure/, 'the record says this is not a code failure')
  assert.equal(await pathExists(join(workspace, 'repo-a', 'verify-dirty.txt')), true,
    'the dirty scene is reported and preserved, not cleaned or counted as passed')
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget')), true,
    'the merged scene and the task worktree are preserved, not rolled back')
})

test('a superseded dirty-worktree verification re-runs once and reaches done with verification and integration evidence', async () => {
  const provider = nextProvider('dirty-rerun')
  const workerStarts = []
  const worker = scriptedWorker({
    'demo/01': { onStart(info) { workerStarts.push(info.taskId) } },
  })
  registerAdapter(provider, scriptedMain({ worker }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-dirty-rerun', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  const requirement = join(workspace, 'repo-a')
  await setVerifyControl(workspace, { default: 'dirty' })

  await followupUser(agent, 'run this feature')
  const firstGrant = await issueGrant(agent, 'demo')
  const first = await startRun(agent, firstGrant, [runPlan('demo', '01')])
  assert.equal(first.isError, false, first.text)
  assert.equal(first.result.value.status, 'stopped')
  assert.equal(first.result.value.stopReason, 'verification-superseded')
  assert.equal(workerStarts.length, 1)
  const mergeHead = runGit(['rev-parse', 'HEAD'], requirement).trim()
  assert.deepEqual(await verificationRuns(workspace), ['repo-a'],
    'the first dirty verdict did not re-run the command inside the same pass')

  // The concurrent change is reverted, so the worktree is clean again: the
  // next authorization spends the one verification-only re-run.
  await unlink(join(requirement, 'verify-dirty.txt'))
  await setVerifyControl(workspace, { default: 'pass' })
  await followupUser(agent, 'run this feature')
  const secondGrant = await issueGrant(agent, 'demo')
  const second = await startRun(agent, secondGrant, [])
  assert.equal(second.isError, false, second.text)
  assert.equal(second.result.value.status, 'completed', second.result.value.stopMessage ?? '')
  assert.equal(workerStarts.length, 1, 'the verification-only re-run dispatches no Worker')
  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), mergeHead, 'nothing is merged again')
  assert.deepEqual(await verificationRuns(workspace), ['repo-a', 'repo-a'],
    'the Host re-ran the verification exactly once')

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  const entries = executionEntries(ticket)
  assert.equal(entries.filter(entry => entry.status === 'done'
    && entry.reference === 'verification:demo/01').length, 1,
  'the passing re-run records the verification evidence')
  assert.equal(entries.filter(entry => entry.status === 'done'
    && entry.reference === 'integration:demo/01').length, 1,
  'the passing re-run also records the integration evidence the first run could not write')
  assert.equal(runGit(['status', '--porcelain'], requirement).trim(), '')
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget')), false,
    'the task worktree is cleaned up once the re-run passes')
})

test('two consecutive dirty-worktree verdicts fall back to failed and preserve the scene', async () => {
  const provider = nextProvider('dirty-twice')
  registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-dirty-twice', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  const requirement = join(workspace, 'repo-a')
  await setVerifyControl(workspace, { default: 'dirty' })

  await followupUser(agent, 'run this feature')
  const firstGrant = await issueGrant(agent, 'demo')
  const first = await startRun(agent, firstGrant, [runPlan('demo', '01')])
  assert.equal(first.isError, false, first.text)
  assert.equal(first.result.value.stopReason, 'verification-superseded')
  const mergeHead = runGit(['rev-parse', 'HEAD'], requirement).trim()

  // The one automatic re-run starts from a clean worktree and is dirtied again:
  // the bounded fallback must report a failure, not another supersede.
  await unlink(join(requirement, 'verify-dirty.txt'))
  await followupUser(agent, 'run this feature')
  const secondGrant = await issueGrant(agent, 'demo')
  const second = await startRun(agent, secondGrant, [])
  assert.equal(second.isError, false, second.text)
  assert.equal(second.result.value.status, 'stopped')
  assert.equal(second.result.value.stopReason, 'verification-failed',
    'the second consecutive dirty-worktree verdict is the bounded failure fallback')

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* blocked$/m)
  const verifications = executionEntries(ticket).filter(entry => entry.reference === 'verification:demo/01')
  assert.equal(verifications.length, 2, 'the dirty verdict and its one re-run are both recorded')
  const fallback = verifications[1]
  assert.equal(fallback.status, 'blocked')
  assert.match(fallback.summary, /Post-integration verification failed for Task demo\/01/)
  assert.match(fallback.summary, /exitCode: 0/, 'the fallback still carries the passing exit code')
  assert.match(fallback.summary, /changed files: .*verify-dirty\.txt/, 'the fallback still names the changed file')
  assert.match(fallback.summary, /automatic re-run also found the worktree dirty/)
  assert.doesNotMatch(fallback.summary, /superseded/, 'the fallback is a failure, not another rerun state')
  assert.equal(await pathExists(join(requirement, 'verify-dirty.txt')), true,
    'the dirty scene is preserved for the person who must clean it')
  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), mergeHead, 'the merged commit is preserved')
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget')), true,
    'the task worktree is preserved')
  assert.deepEqual(await verificationRuns(workspace), ['repo-a', 'repo-a'],
    'the Host re-ran verification only once before falling back to failed')
})

test('a non-zero exit still judges failed even when the worktree is dirty', async () => {
  const provider = nextProvider('fail-dirty')
  registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-fail-dirty', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  await setVerifyControl(workspace, { default: 'fail-dirty' })

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await startRun(agent, grantId, [runPlan('demo', '01')])
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'stopped')
  assert.equal(result.result.value.stopReason, 'verification-failed',
    'a genuine non-zero exit is never re-labelled as superseded')

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* blocked$/m)
  assert.match(ticket, /Post-integration verification failed/)
  assert.match(ticket, /verification failed intentionally/)
  assert.match(ticket, /not clean after verification/, 'the dirty detail is still reported')
  assert.doesNotMatch(ticket, /superseded/)
})

test('a verification timeout blocks the ticket with a readable reason', async () => {
  const provider = nextProvider('timeout')
  registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-timeout', ['repo-timeout'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  await setVerifyControl(workspace, { default: 'sleep' })

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const startedAt = Date.now()
  const result = await startRun(agent, grantId, [runPlan('demo', '01', ['repo-timeout'])])
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'stopped')
  assert.equal(result.result.value.stopReason, 'verification-failed')
  assert.ok(Date.now() - startedAt < 20_000, 'the timeout killed the command instead of waiting for it')

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* blocked$/m)
  assert.match(ticket, /timed out after 120ms/i)
  assert.match(ticket, /duration \d+ms/)
})

test('a missing verification command is a readable failure, never a silent skip', async () => {
  const provider = nextProvider('missing')
  registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-missing', ['repo-missing'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await startRun(agent, grantId, [runPlan('demo', '01', ['repo-missing'])])
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'stopped')
  assert.equal(result.result.value.stopReason, 'verification-failed')
  assert.match(result.result.value.stopMessage, /superagent-verification-command-that-does-not-exist/)

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* blocked$/m)
  assert.match(ticket, /not found|exit 127/i)
})

test('an invalid verification config entry is a readable failure', async () => {
  const provider = nextProvider('empty')
  registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-empty', ['repo-empty'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await startRun(agent, grantId, [runPlan('demo', '01', ['repo-empty'])])
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'stopped')
  assert.equal(result.result.value.stopReason, 'verification-failed')
  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* blocked$/m)
  assert.match(ticket, /Invalid verify\.repos entry/)
})

test('verification is mapped per repository and the failure is attributed to its repository', async () => {
  const provider = nextProvider('per-repo')
  registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-per-repo', ['repo-a', 'repo-b'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  await setVerifyControl(workspace, { 'repo-b': 'fail' })

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await startRun(agent, grantId, [runPlan('demo', '01', ['repo-a', 'repo-b'])])
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'stopped')
  assert.equal(result.result.value.stopReason, 'verification-failed')

  const runs = await verificationRuns(workspace)
  assert.deepEqual([...runs].sort(), ['repo-a', 'repo-b'], 'both configured repository commands ran')
  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /Post-integration verification passed for repository "repo-a"/)
  assert.match(ticket, /Post-integration verification failed for repository "repo-b"/)
  assert.match(ticket, /verification failed intentionally for repo-b/)
  assert.equal(runGit(['status', '--porcelain'], join(workspace, 'repo-a')).trim(), '')
  assert.equal(runGit(['status', '--porcelain'], join(workspace, 'repo-b')).trim(), '')
})

test('**Verify:** skip skips verification only when the ticket states a reason', async () => {
  const provider = nextProvider('skip-reason')
  registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-skip-reason', ['repo-a'], provider)
  const ticketPath = await writeTicket(
    workspace,
    'demo',
    '01-build-widget.md',
    ticketBody('01', 'Build widget').replace(
      '**Status:** ready-for-agent',
      '**Verify:** skip — docs-only change\n\n**Status:** ready-for-agent',
    ),
  )

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await startRun(agent, grantId, [runPlan('demo', '01')])
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'completed')
  assert.deepEqual(await verificationRuns(workspace), [], 'the explicit skip prevented the verification command')
  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  assert.match(ticket, /Post-integration verification skipped/)
  assert.match(ticket, /docs-only change/)

  const listed = await callTool(ctx, agent, 'superagent_task', { action: 'list', feature: 'demo' })
  assert.equal(listed.isError, false, listed.text)
  assert.deepEqual(listed.result.value.tasks[0].verify, { skip: true, reason: 'docs-only change' },
    'the task tool output schema accepts the parsed ticket Verify directive')
})

test('a **Verify:** skip without a stated reason still runs verification', async () => {
  const provider = nextProvider('skip-no-reason')
  registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-skip-no-reason', ['repo-a'], provider)
  await writeTicket(
    workspace,
    'demo',
    '01-build-widget.md',
    ticketBody('01', 'Build widget').replace(
      '**Status:** ready-for-agent',
      '**Verify:** skip\n\n**Status:** ready-for-agent',
    ),
  )

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await startRun(agent, grantId, [runPlan('demo', '01')])
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'completed')
  assert.deepEqual(await verificationRuns(workspace), ['repo-a'],
    'an unexplained skip does not opt out of the verification gate')
})

test('after the next authorization verification re-runs without re-dispatching the Worker', async () => {
  const provider = nextProvider('retry')
  const workerStarts = []
  const worker = scriptedWorker({
    'demo/01': {
      onStart(info) {
        workerStarts.push(info.taskId)
      },
    },
  })
  registerAdapter(provider, scriptedMain({ worker }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-retry', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  const requirement = join(workspace, 'repo-a')
  await setVerifyControl(workspace, { default: 'fail' })

  await followupUser(agent, 'run this feature')
  const firstGrant = await issueGrant(agent, 'demo')
  const first = await startRun(agent, firstGrant, [runPlan('demo', '01')])
  assert.equal(first.isError, false, first.text)
  assert.equal(first.result.value.status, 'stopped')
  assert.equal(first.result.value.stopReason, 'verification-failed')
  assert.equal(workerStarts.length, 1)
  const mergeHead = runGit(['rev-parse', 'HEAD'], requirement).trim()
  const beforeRetry = executionEntries(await readFile(ticketPath, 'utf8'))
  assert.equal(beforeRetry.length, 2)
  assert.equal(beforeRetry[0].status, 'done')
  assert.match(beforeRetry[0].reference ?? '', /^worker-session:/)
  assert.equal(beforeRetry[1].status, 'blocked')
  assert.equal(beforeRetry[1].reference, 'verification:demo/01')

  // The human authorizes the next run explicitly; the verification now passes.
  await setVerifyControl(workspace, { default: 'pass' })
  await followupUser(agent, 'run this feature')
  const secondGrant = await issueGrant(agent, 'demo')
  const second = await startRun(agent, secondGrant, [runPlan('demo', '01')])
  assert.equal(second.isError, false, second.text)
  assert.equal(second.result.value.status, 'completed')
  assert.equal(workerStarts.length, 1, 'no Worker was dispatched again for the verification-only retry')
  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), mergeHead,
    'the verification-only retry merges nothing again')
  assert.deepEqual(await verificationRuns(workspace), ['repo-a', 'repo-a'])

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  assert.match(ticket, /Post-integration verification passed/)
  const afterRetry = executionEntries(ticket)
  assert.equal(afterRetry.length, 5,
    'the passing re-run appends the verification entry, the integration evidence entry and the overall review entry')
  assert.deepEqual(afterRetry.slice(0, beforeRetry.length), beforeRetry,
    'the worker-session entry and every verification entry stay untouched and in order')
  assert.equal(afterRetry[2].status, 'done')
  assert.equal(afterRetry[2].reference, 'verification:demo/01')
  assert.equal(afterRetry[3].status, 'done')
  assert.equal(afterRetry[3].reference, 'integration:demo/01')
  assert.match(afterRetry[3].summary, /merge happened earlier/)
  assert.match(afterRetry[3].summary, /verification re-run passed/)
  assert.equal(afterRetry.filter(entry => entry.status === 'done'
    && entry.reference === 'integration:demo/01').length, 1)
  assert.equal(branchExists(requirement, 'task/demo/01-build-widget'), false,
    'the preserved task branch is cleaned up after the passed re-run')
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget')), false)
})

test('a human-confirmed set-verify-config change lets the existing verification retry recover the blocked ticket', async () => {
  const provider = nextProvider('config-fix')
  const workerStarts = []
  const worker = scriptedWorker({
    'demo/01': { onStart(info) { workerStarts.push(info.taskId) } },
  })
  registerAdapter(provider, scriptedMain({ worker }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-config-fix', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  const requirement = join(workspace, 'repo-a')
  const configPath = join(workspace, '.scratch', 'verify-config.json')
  const auditPath = join(workspace, '.scratch', 'verify-config-audit.jsonl')
  await setVerifyControl(workspace, { default: 'fail' })

  // Configure the failing command through the 02 Domain Lead entry: the same
  // write path a human-confirmed command uses.
  const initialWrite = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'set-verify-config',
    repos: [{ slot: 'repo-a', command: verifyCommand, timeoutMs: 10_000 }],
    reason: '用户确认：先使用当前验证命令',
  })
  assert.equal(initialWrite.isError, false, initialWrite.text)
  const failingConfig = await readFile(configPath, 'utf8')
  assert.equal(JSON.parse(failingConfig).repos['repo-a'].command, verifyCommand)

  await followupUser(agent, 'run this feature')
  const firstGrant = await issueGrant(agent, 'demo')
  const first = await startRun(agent, firstGrant, [runPlan('demo', '01')])
  assert.equal(first.isError, false, first.text)
  assert.equal(first.result.value.status, 'stopped')
  assert.equal(first.result.value.stopReason, 'verification-failed')
  assert.equal(workerStarts.length, 1)
  assert.equal(await readFile(configPath, 'utf8'), failingConfig,
    'a verification failure leaves the verify config byte-identical (no auto edit)')
  assert.equal((await readFile(auditPath, 'utf8')).trim().split('\n').length, 1,
    'a verification failure writes no verify-config audit record')
  const blockedTicket = await readFile(ticketPath, 'utf8')
  assert.match(blockedTicket, /^\*\*Execution:\*\* blocked$/m)
  assert.equal(first.result.value.stopMessage.includes(verifyCommand), true,
    'the failure message names the command that actually ran')
  assert.match(first.result.value.stopMessage, /exit code: 1/)
  assert.match(first.result.value.stopMessage, /full output: \.scratch\/demo\/verifications\//)
  assert.match(first.result.value.stopMessage, /set-verify-config/)
  const mergeHead = runGit(['rev-parse', 'HEAD'], requirement).trim()
  const beforeRetry = executionEntries(blockedTicket)

  // The DL proposes the new command and a human confirms it; the 02 entry
  // writes the config and its audit record. Nothing in the gate did this.
  const changed = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'set-verify-config',
    repos: [{ slot: 'repo-a', command: workspaceVerifyCommand('fixed'), timeoutMs: 15_000 }],
    reason: '用户确认：旧命令是代码错，改用工作区验证脚本',
  })
  assert.equal(changed.isError, false, changed.text)
  assert.equal(changed.result.value.verifyConfig.repos['repo-a'].command, workspaceVerifyCommand('fixed'))
  assert.match(changed.text, /Updated Workspace verification config/)

  await followupUser(agent, 'run this feature')
  const secondGrant = await issueGrant(agent, 'demo')
  const second = await startRun(agent, secondGrant, [])
  assert.equal(second.isError, false, second.text)
  assert.equal(second.result.value.status, 'completed', second.result.value.stopMessage ?? '')
  assert.equal(workerStarts.length, 1, 'the verification retry dispatches no Worker again')
  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), mergeHead, 'nothing is merged again')
  assert.deepEqual(await verificationRuns(workspace), ['repo-a'],
    'the old command did not run again after the config change')
  assert.deepEqual(await workspaceVerificationRuns(workspace), ['fixed:repo-a'],
    'the existing verification retry path ran the command written through set-verify-config')

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  const afterRetry = executionEntries(ticket)
  assert.deepEqual(afterRetry.slice(0, beforeRetry.length), beforeRetry,
    'the earlier failed verification record stays untouched and in order')
  assert.ok(afterRetry.find(entry => entry.reference === 'verification:demo/01' && entry.status === 'done'),
    'the passing re-run appends its own verification evidence entry')
  assert.equal(afterRetry.filter(entry => entry.status === 'done'
    && entry.reference === 'integration:demo/01').length, 1,
  'the recovery writes the integration evidence exactly once')
})

test('a feature whose only ticket is verification-failed blocked starts with an empty plan and re-runs only verification', async () => {
  const provider = nextProvider('blocked-only')
  const workerStarts = []
  const worker = scriptedWorker({
    'demo/01': { onStart(info) { workerStarts.push(info.taskId) } },
  })
  registerAdapter(provider, scriptedMain({ worker }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-blocked-only', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  const requirement = join(workspace, 'repo-a')
  await setVerifyControl(workspace, { default: 'fail' })

  // First run leaves the only ticket blocked by the post-integration
  // verification gate: no pending Task remains.
  await followupUser(agent, 'run this feature')
  const firstGrant = await issueGrant(agent, 'demo')
  const first = await startRun(agent, firstGrant, [runPlan('demo', '01')])
  assert.equal(first.isError, false, first.text)
  assert.equal(first.result.value.stopReason, 'verification-failed')
  assert.equal(workerStarts.length, 1)
  const mergeHead = runGit(['rev-parse', 'HEAD'], requirement).trim()
  assert.match(await readFile(ticketPath, 'utf8'), /^\*\*Execution:\*\* blocked$/m)

  // The shared run-entry predicate reports the verification-retry trigger even
  // though the ready list is empty.
  const status = await callTool(ctx, agent, RUN_TOOL, { action: 'status', feature: 'demo' })
  assert.equal(status.isError, false, status.text)
  assert.deepEqual(status.result.value.ready, [])
  assert.deepEqual(status.result.value.runTriggers, ['verification-retry'])
  assert.match(status.result.value.message, /verification retry/u)

  // The next authorization starts with an EMPTY plan (there is no pending Task)
  // and the loop takes the existing verification-only retry path.
  await setVerifyControl(workspace, { default: 'pass' })
  await followupUser(agent, 'run this feature')
  const secondGrant = await issueGrant(agent, 'demo')
  const second = await startRun(agent, secondGrant, [])
  assert.equal(second.isError, false, second.text)
  assert.equal(second.result.value.status, 'completed')
  assert.deepEqual(second.result.value.dispatchedTaskIds, [], 'no Worker is re-dispatched')
  assert.equal(workerStarts.length, 1)
  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), mergeHead, 'nothing is merged again')
  assert.deepEqual(await verificationRuns(workspace), ['repo-a', 'repo-a'])

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  assert.match(ticket, /Post-integration verification passed/u)
  const entries = executionEntries(ticket)
  assert.equal(entries.filter(entry => entry.status === 'done'
    && entry.reference === 'integration:demo/01').length, 1,
  'the verification retry writes exactly one integration evidence entry')
})

test('superagent_task integrate re-runs only verification for a verification-blocked ticket', async () => {
  const provider = nextProvider('direct-retry')
  const workerStarts = []
  const worker = scriptedWorker({
    'demo/01': { onStart(info) { workerStarts.push(info.taskId) } },
  })
  registerAdapter(provider, scriptedMain({ worker }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-direct-retry', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  await setVerifyControl(workspace, { default: 'fail' })

  await followupUser(agent, 'run this feature')
  const firstGrant = await issueGrant(agent, 'demo')
  const first = await startRun(agent, firstGrant, [runPlan('demo', '01')])
  assert.equal(first.isError, false, first.text)
  assert.equal(first.result.value.status, 'stopped')
  assert.equal(workerStarts.length, 1)

  await setVerifyControl(workspace, { default: 'pass' })
  const retried = await callTool(ctx, agent, 'superagent_task', {
    action: 'integrate',
    feature: 'demo',
    task: 'demo/01',
  })
  assert.equal(retried.isError, false, retried.text)
  assert.equal(retried.result.value.integration.outcome, 'integrated')
  assert.equal(retried.result.value.integration.execution, 'done')
  assert.equal(retried.result.value.integration.verification.outcome, 'passed')
  assert.equal(workerStarts.length, 1, 'the integration tool path also re-runs verification without a Worker')
  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  assert.equal(executionEntries(ticket).filter(entry => entry.status === 'done'
    && entry.reference === 'integration:demo/01').length, 1,
  'the superagent_task integrate retry path records the same integration evidence')
})

test('a mixed zero-commit Task verifies inline only the repository it integrated', async () => {
  const provider = nextProvider('mixed-zero-inline')
  const { worker, workerStarts } = mixedZeroCommitWorker()
  registerAdapter(provider, scriptedMain({ worker }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-mixed-zero-inline', ['repo-a', 'repo-b'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  const requirementB = join(workspace, 'repo-b')
  const headBBefore = runGit(['rev-parse', 'HEAD'], requirementB).trim()

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await startRun(agent, grantId, [runPlan('demo', '01', ['repo-a', 'repo-b'])])
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'completed')
  assert.equal(workerStarts.length, 1)
  assert.deepEqual(await verificationRuns(workspace), ['repo-a'],
    'the inline verification skipped the 0-commit no-op repository')
  assert.equal(runGit(['rev-parse', 'HEAD'], requirementB).trim(), headBBefore,
    'the no-op repository was not merged')
  assert.equal(runGit(['status', '--porcelain'], requirementB).trim(), '')

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  assert.match(ticket, /Post-integration verification passed/)
  assert.match(ticket, /no-op/i, 'the integration record states the zero-commit repository was a no-op')
})

test('a mixed zero-commit Task whose inline verification fails retries only its integrated repository and reaches done', async () => {
  const provider = nextProvider('mixed-zero-retry')
  const { worker, workerStarts } = mixedZeroCommitWorker()
  registerAdapter(provider, scriptedMain({ worker }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-mixed-zero-retry', ['repo-a', 'repo-b'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  const requirementA = join(workspace, 'repo-a')
  const requirementB = join(workspace, 'repo-b')
  const headBBefore = runGit(['rev-parse', 'HEAD'], requirementB).trim()
  await setVerifyControl(workspace, { default: 'fail' })

  await followupUser(agent, 'run this feature')
  const firstGrant = await issueGrant(agent, 'demo')
  const first = await startRun(agent, firstGrant, [runPlan('demo', '01', ['repo-a', 'repo-b'])])
  assert.equal(first.isError, false, first.text)
  assert.equal(first.result.value.status, 'stopped')
  assert.equal(first.result.value.stopReason, 'verification-failed')
  assert.equal(workerStarts.length, 1)
  assert.deepEqual(await verificationRuns(workspace), ['repo-a'],
    'the failing inline verification ran only inside the integrated repository')
  assert.match(await readFile(ticketPath, 'utf8'), /^\*\*Execution:\*\* blocked$/m)
  const mergeHead = runGit(['rev-parse', 'HEAD'], requirementA).trim()

  // On the retry, repo-b's command would fail (and dirty its worktree) if the
  // no-op repository were verified at all. It must never run.
  await setVerifyControl(workspace, { 'repo-a': 'pass', 'repo-b': 'fail' })
  await followupUser(agent, 'run this feature')
  const secondGrant = await issueGrant(agent, 'demo')
  const second = await startRun(agent, secondGrant, [])
  assert.equal(second.isError, false, second.text)
  assert.equal(second.result.value.status, 'completed', second.result.value.stopMessage ?? '')
  assert.equal(workerStarts.length, 1, 'the verification retry dispatches no Worker again')
  assert.equal(runGit(['rev-parse', 'HEAD'], requirementA).trim(), mergeHead,
    'the verification-only retry merges nothing again')
  assert.equal(runGit(['rev-parse', 'HEAD'], requirementB).trim(), headBBefore)
  assert.equal(runGit(['status', '--porcelain'], requirementB).trim(), '',
    'the no-op repository is not dirtied by the retry')
  assert.deepEqual(await verificationRuns(workspace), ['repo-a', 'repo-a'],
    'the retry ran only inside the integrated repository; the no-op command never ran')

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  assert.match(ticket, /Post-integration verification passed/)
})

test('superagent_task integrate retry on a mixed zero-commit Task verifies only its integrated repository', async () => {
  const provider = nextProvider('mixed-zero-direct-retry')
  const { worker, workerStarts } = mixedZeroCommitWorker()
  registerAdapter(provider, scriptedMain({ worker }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-mixed-zero-direct-retry', ['repo-a', 'repo-b'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  const requirementB = join(workspace, 'repo-b')
  const headBBefore = runGit(['rev-parse', 'HEAD'], requirementB).trim()
  await setVerifyControl(workspace, { default: 'fail' })

  await followupUser(agent, 'run this feature')
  const firstGrant = await issueGrant(agent, 'demo')
  const first = await startRun(agent, firstGrant, [runPlan('demo', '01', ['repo-a', 'repo-b'])])
  assert.equal(first.isError, false, first.text)
  assert.equal(first.result.value.stopReason, 'verification-failed')
  assert.equal(workerStarts.length, 1)
  assert.deepEqual(await verificationRuns(workspace), ['repo-a'])

  await setVerifyControl(workspace, { 'repo-a': 'pass', 'repo-b': 'fail' })
  const retried = await callTool(ctx, agent, 'superagent_task', {
    action: 'integrate',
    feature: 'demo',
    task: 'demo/01',
  })
  assert.equal(retried.isError, false, retried.text)
  const integration = retried.result.value.integration
  assert.equal(integration.outcome, 'integrated')
  assert.equal(integration.execution, 'done')
  assert.equal(integration.verification.outcome, 'passed')
  assert.deepEqual(integration.integratedRepos, ['repo-a'],
    'the direct verification-retry path never reports the no-op repository in integratedRepos')
  assert.equal(integration.integratedRepos.includes('repo-b'), false)
  assert.equal(workerStarts.length, 1, 'the direct integrate retry dispatches no Worker again')
  assert.deepEqual(await verificationRuns(workspace), ['repo-a', 'repo-a'],
    'the direct retry verified only the integrated repository; the no-op command never ran')
  assert.equal(runGit(['rev-parse', 'HEAD'], requirementB).trim(), headBBefore)
  assert.equal(runGit(['status', '--porcelain'], requirementB).trim(), '')
  assert.match(await readFile(ticketPath, 'utf8'), /^\*\*Execution:\*\* done$/m)
})

test('a requirement HEAD advanced by another feature during verification is requeued once and still passes', async () => {
  const provider = nextProvider('head-move')
  registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-head-move', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  const requirement = join(workspace, 'repo-a')
  await setVerifyControl(workspace, { default: 'bump' })

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await startRun(agent, grantId, [runPlan('demo', '01')])
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'completed', result.result.value.stopMessage ?? '')
  assert.equal(result.result.value.stopReason, undefined)
  assert.deepEqual(await verificationRuns(workspace), ['repo-a', 'repo-a'],
    'the raced verification was requeued automatically exactly once')

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  assert.match(ticket, /requeued verification once/)
  const move = /HEAD moved from ([0-9a-f]{40}) to ([0-9a-f]{40})/.exec(ticket)
  assert.ok(move, 'the record states HEAD moved from <old> to <new>: ' + ticket)
  assert.notEqual(move[1], move[2])
  assert.equal(runGit(['cat-file', '-t', move[1]], requirement).trim(), 'commit')
  assert.equal(runGit(['cat-file', '-t', move[2]], requirement).trim(), 'commit')
  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), move[2],
    'the requeued verification judged the new HEAD and the Task still reached done')
  assert.equal(runGit(['status', '--porcelain'], requirement).trim(), '')
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget')), false)
})

test('a verification failure from a run whose HEAD moved is discarded and the requeued run decides', async () => {
  const provider = nextProvider('head-move-fail')
  registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-head-move-fail', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  const requirement = join(workspace, 'repo-a')
  await setVerifyControl(workspace, { default: 'bump-fail' })

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await startRun(agent, grantId, [runPlan('demo', '01')])
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'completed', result.result.value.stopMessage ?? '')
  assert.deepEqual(await verificationRuns(workspace), ['repo-a', 'repo-a'])

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  assert.doesNotMatch(ticket, /verification failed intentionally during the raced run/,
    'the failed verdict from the run whose HEAD moved is not recorded')
  assert.match(ticket, /HEAD moved from [0-9a-f]{40} to [0-9a-f]{40}/)
  assert.match(ticket, /requeued verification once/)
  assert.equal(runGit(['status', '--porcelain'], requirement).trim(), '')
})

test('a requirement HEAD that keeps moving makes verification superseded, not failed, and the next authorization re-runs it', async () => {
  const provider = nextProvider('head-race')
  const workerStarts = []
  const worker = scriptedWorker({
    'demo/01': { onStart(info) { workerStarts.push(info.taskId) } },
  })
  registerAdapter(provider, scriptedMain({ worker }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-head-race', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  const requirement = join(workspace, 'repo-a')
  await setVerifyControl(workspace, { default: 'bump-always' })

  await followupUser(agent, 'run this feature')
  const firstGrant = await issueGrant(agent, 'demo')
  const first = await startRun(agent, firstGrant, [runPlan('demo', '01')])
  assert.equal(first.isError, false, first.text)
  assert.equal(first.result.value.status, 'stopped')
  assert.equal(first.result.value.stopReason, 'verification-superseded',
    'a moved HEAD is a distinct rerun state, never verification-failed')
  assert.match(first.result.value.stopMessage, /superseded, not a failure/)
  assert.match(first.result.value.stopMessage, /HEAD moved from [0-9a-f]{40} to [0-9a-f]{40}/)
  assert.equal(workerStarts.length, 1)
  assert.deepEqual(await verificationRuns(workspace), ['repo-a', 'repo-a'],
    'the verification ran once and was requeued once; the requeue raced too')

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* blocked$/m)
  assert.match(ticket, /Post-integration verification for repository "repo-a" is superseded/)
  assert.doesNotMatch(ticket, /Post-integration verification failed/)
  assert.match(ticket, /HEAD moved from [0-9a-f]{40} to [0-9a-f]{40}/)
  assert.equal(runGit(['status', '--porcelain'], requirement).trim(), '')
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget')), true,
    'the merged scene and the task worktree are preserved, not rolled back')

  // The next authorization re-runs only verification, now against a stable HEAD.
  await setVerifyControl(workspace, { default: 'pass' })
  await followupUser(agent, 'run this feature')
  const secondGrant = await issueGrant(agent, 'demo')
  const second = await startRun(agent, secondGrant, [])
  assert.equal(second.isError, false, second.text)
  assert.equal(second.result.value.status, 'completed')
  assert.deepEqual(second.result.value.dispatchedTaskIds, [], 'no Worker is re-dispatched')
  assert.equal(workerStarts.length, 1)
  assert.deepEqual(await verificationRuns(workspace), ['repo-a', 'repo-a', 'repo-a'])
  assert.match(await readFile(ticketPath, 'utf8'), /^\*\*Execution:\*\* done$/m)
})

test('a verification retry has its own lane: another ticket gets its worktree and Worker while the verification runs', async () => {
  const provider = nextProvider('verify-lane')
  const workerGate = deferred()
  const worker = scriptedWorker({
    'demo/01': {},
    'demo/02': { gates: [workerGate.promise] },
  })
  registerAdapter(provider, scriptedMain({ worker }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-lane', ['repo-a'], provider)
  const firstTicketPath = await writeTicket(workspace, 'demo', '01-first.md', ticketBody('01', 'First widget'))
  await setVerifyControl(workspace, { default: 'fail' })

  // First run: Ticket 01 merges, its verification fails and blocks it.
  await followupUser(agent, 'run this feature')
  const firstGrant = await issueGrant(agent, 'demo')
  const first = await startRun(agent, firstGrant, [runPlan('demo', '01')])
  assert.equal(first.isError, false, first.text)
  assert.equal(first.result.value.status, 'stopped')
  assert.equal(first.result.value.stopReason, 'verification-failed')
  assert.match(await readFile(firstTicketPath, 'utf8'), /^\*\*Execution:\*\* blocked$/m)

  // A second, still pending Ticket joins the next authorization: Ticket 01
  // only re-runs verification (gated), so the verify lane must not hold
  // Ticket 02 back.
  const secondTicketPath = await writeTicket(workspace, 'demo', '02-second.md', ticketBody('02', 'Second widget'))
  await setVerifyControl(workspace, { default: 'gate-once' })
  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const runPromise = startRun(agent, grantId, [runPlan('demo', '01'), runPlan('demo', '02')])
  const queueStore = new queueModule.IntegrationQueueStore()
  const requestOf = async (kind, task) => (await queueStore.read()).workspaces[workspace]?.requests
    .find(candidate => candidate.kind === kind && candidate.task === task)

  await waitForCondition(async () => {
    const verification = await requestOf('verify', 'demo/01')
    const worktree = await requestOf('worktree', 'demo/02')
    if (verification?.status !== 'running' || worktree?.status !== 'done') return false
    return /^\*\*Execution:\*\* running$/m.test(await readFile(secondTicketPath, 'utf8'))
  }, 'Ticket 02 to get its worktree and Worker while the verification was still running')

  const verification = await requestOf('verify', 'demo/01')
  const worktree = await requestOf('worktree', 'demo/02')
  assert.equal(verification.status, 'running',
    'the verification is still running while Ticket 02 is already dispatched')
  assert.equal(worktree.status, 'done',
    'the worktree lane finished Ticket 02 despite the running verification')
  assert.equal(await pathExists(join(workspace, '.verify-gate')), false,
    'the verification gate is still closed at the moment the concurrent dispatch is observed')
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees', '02-second')), true,
    'Ticket 02 got its worktree while the verification was running')
  const lockDuringVerification = JSON.parse(await readFile(
    join(host.home, 'data', 'dsh-superagent-workbench', 'verify-lock.json'), 'utf8'))
  assert.equal(Object.values(lockDuringVerification.workspaces).some(lock => (lock.readers ?? [])
    .some(holder => holder.requestId === verification.id)), true,
  'the running verification holds the shared read lock while worktree creation and Worker dispatch continue')

  // Let the gated verification finish on a stable HEAD, then let Ticket 02's
  // Worker finish and integrate.
  await writeFile(join(workspace, '.verify-gate'), 'released', 'utf8')
  await waitForCondition(async () => /^\*\*Execution:\*\* done$/m.test(await readFile(firstTicketPath, 'utf8')),
    'the gated verification to pass')
  workerGate.resolve()
  const second = await runPromise
  assert.equal(second.isError, false, second.text)
  assert.equal(second.result.value.status, 'completed')
  assert.deepEqual([...second.result.value.completedTaskIds].sort(), ['demo/01', 'demo/02'])
  assert.match(await readFile(secondTicketPath, 'utf8'), /^\*\*Execution:\*\* done$/m)
  assert.deepEqual(await verificationRuns(workspace), ['repo-a', 'repo-a', 'repo-a'],
    'the failed verification, its passing re-run, and the second ticket verification each ran once')
})


test('a merge triggered while verification runs waits for it and dev stays untouched (verify-in-progress)', async () => {
  const provider = nextProvider('merge-waits-verify')
  const workerStarts = []
  const worker = scriptedWorker({
    'demo/01': { onStart(info) { workerStarts.push(info.taskId) } },
    'demo/02': { onStart(info) { workerStarts.push(info.taskId) } },
  })
  registerAdapter(provider, scriptedMain({ worker }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-merge-wait', ['repo-a'], provider)
  const requirement = join(workspace, 'repo-a')
  const firstTicketPath = await writeTicket(workspace, 'demo', '01-first.md', ticketBody('01', 'First widget'))
  await setVerifyControl(workspace, { default: 'fail' })

  // First run: Ticket 01 merges, its verification fails and blocks it.
  await followupUser(agent, 'run this feature')
  const firstGrant = await issueGrant(agent, 'demo')
  const first = await startRun(agent, firstGrant, [runPlan('demo', '01')])
  assert.equal(first.isError, false, first.text)
  assert.equal(first.result.value.status, 'stopped')
  assert.equal(first.result.value.stopReason, 'verification-failed')
  assert.equal(runGit(['status', '--porcelain'], requirement).trim(), '', 'the failed scene is clean')
  const headBeforeRetry = runGit(['rev-parse', 'HEAD'], requirement).trim()

  // Second authorization: Ticket 01 only re-runs verification (gated), while
  // the pending Ticket 02 gets its worktree, Worker and an integration
  // request. That merge must wait until the gated verification ends.
  await writeTicket(workspace, 'demo', '02-second.md', ticketBody('02', 'Second widget'))
  await setVerifyControl(workspace, { default: 'gate-once' })
  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const runPromise = startRun(agent, grantId, [runPlan('demo', '01'), runPlan('demo', '02')])

  const queueFile = join(host.home, 'data', 'dsh-superagent-workbench', 'integration-queue.json')
  const requestsOf = async () => JSON.parse(await readFile(queueFile, 'utf8')).workspaces[workspace]?.requests ?? []
  let waitingIntegrate
  let gatedVerify
  await waitForCondition(async () => {
    const requests = await requestsOf()
    gatedVerify = requests.find(request => request.kind === 'verify' && request.task === 'demo/01')
    waitingIntegrate = requests.find(request => request.kind === 'integrate' && request.task === 'demo/02')
    return gatedVerify?.status === 'running'
      && waitingIntegrate?.status === 'running'
      && waitingIntegrate?.phase === 'waiting'
  }, 'Ticket 02 merge to wait on the running gated verification')

  assert.equal(waitingIntegrate.detail, 'waiting: verify-in-progress',
    'the merge wait reason is readable on the queue request')
  assert.equal(workerStarts.filter(task => task === 'demo/02').length, 1,
    'Ticket 02 was dispatched while the verification and its lock were held')
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees', '02-second')), true,
    'Ticket 02 got its worktree while the verification and its lock were held')
  const headWhileWaiting = runGit(['rev-parse', 'HEAD'], requirement).trim()
  assert.equal(headWhileWaiting, headBeforeRetry,
    'the waiting merge did not touch dev: HEAD is unchanged while verification runs')
  assert.equal(runGit(['status', '--porcelain'], requirement).trim(), '',
    'the requirement worktree stays clean while verification runs')
  assert.equal(await pathExists(join(workspace, '.verify-gate')), false,
    'the gated verification is still running when the merge is observed waiting')

  const lockState = JSON.parse(await readFile(
    join(host.home, 'data', 'dsh-superagent-workbench', 'verify-lock.json'), 'utf8'))
  assert.equal(Object.values(lockState.workspaces).some(lock => (lock.readers ?? [])
    .some(holder => holder.requestId === gatedVerify.id)), true,
  'the running verification holds the shared read lock the merge is waiting for')
  const runState = JSON.parse(await readFile(join(host.home, 'data', 'dsh-superagent-workbench', 'runs.json'), 'utf8'))
  const record = Object.values(runState.runs)
    .find(candidate => candidate.feature === 'demo' && candidate.workspace === workspace)
  assert.equal(record?.status, 'waiting-integration', 'the run is suspended on the waiting merge request')
  assert.equal((record?.progress.pending ?? []).some(entry => entry.requestId === waitingIntegrate.id), true,
    'the suspended run lists the waiting merge request (the phase/detail feeds the activity summary)')

  // Release the verification. Only now may the waiting merge touch dev, and
  // its own inline verification then runs on the new, stable HEAD.
  await writeFile(join(workspace, '.verify-gate'), 'released', 'utf8')
  const second = await runPromise
  assert.equal(second.isError, false, second.text)
  assert.equal(second.result.value.status, 'completed')
  assert.deepEqual([...second.result.value.completedTaskIds].sort(), ['demo/01', 'demo/02'])
  const headAfter = runGit(['rev-parse', 'HEAD'], requirement).trim()
  assert.notEqual(headAfter, headBeforeRetry, 'the merge touched dev after the verification ended')
  assert.equal(runGit(['status', '--porcelain'], requirement).trim(), '', 'the worktree is clean after the run')
  const finalRequests = await requestsOf()
  const integratedTwo = finalRequests.find(request => request.kind === 'integrate' && request.task === 'demo/02')
  assert.equal(integratedTwo?.status, 'done')
  assert.equal(integratedTwo?.result?.payload?.verifiedCommit, headAfter,
    'the merge result records the commit its inline verification was pinned to')
  assert.deepEqual(await verificationRuns(workspace), ['repo-a', 'repo-a', 'repo-a'],
    'the failed verification, its gated re-run, and the second ticket verification each ran once')
})


test('a verify lock held past its queue heartbeat timeout is stalled and enters need_you', async () => {
  const provider = nextProvider('lock-stalled')
  registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-lock-stalled', ['repo-a'], provider)
  const verifyLockModule = await import(pathToFileURL(join(host.workspace, 'lib', 'verify-lock.js')).href)
  const old = new Date(Date.now() - 60_000).toISOString()
  const requestId = 'stalled-verify-request'
  const queueStore = new queueModule.IntegrationQueueStore()
  await queueStore.run((state) => {
    state.workspaces[workspace] = {
      requests: [{
        id: requestId,
        kind: 'verify',
        workspace,
        feature: 'demo',
        task: 'demo/01',
        submitter: 'lock-stalled-test',
        status: 'running',
        attempts: 1,
        result: null,
        createdAt: old,
        updatedAt: old,
        startedAt: old,
        heartbeatAt: old,
        phase: 'verifying',
        phaseAt: old,
      }],
    }
  })
  await new verifyLockModule.VerifyLockStore().run((state) => {
    state.workspaces[workspace] = {
      readers: [{
        requestId,
        role: 'verify',
        feature: 'demo',
        task: 'demo/01',
        hostId: verifyLockModule.VERIFY_LOCK_HOST_ID,
        acquiredAt: old,
        heartbeatAt: old,
        heartbeatTimeoutMs: 1_000,
      }],
    }
  })

  const stalled = await callTool(ctx, agent, 'superagent_task', { action: 'need_you' })
  assert.equal(stalled.isError, false, stalled.text)
  const row = stalled.result.value.tasks.find(task => task.id === `verify-lock-stalled:${requestId}`)
  assert.ok(row, `need_you derives a stalled-lock row: `
    + stalled.result.value.tasks.map(task => task.id).join(', '))
  assert.match(row.title, /stalled/u)
  assert.equal(row.stage, 'person')
  assert.equal(row.rowKind, 'derived')
  assert.ok((row.hint ?? '').length > 0)

  // The judgment is the queue heartbeat: refreshing it clears the row on the
  // next read, while the lock record itself is unchanged.
  await queueStore.run((state) => {
    const request = state.workspaces[workspace]?.requests.find(candidate => candidate.id === requestId)
    if (request !== undefined) request.heartbeatAt = new Date().toISOString()
  })
  const fresh = await callTool(ctx, agent, 'superagent_task', { action: 'need_you' })
  assert.equal(fresh.isError, false, fresh.text)
  assert.equal(fresh.result.value.tasks.some(task => task.id === `verify-lock-stalled:${requestId}`), false,
    'a fresh queue heartbeat means the holder is not stalled')
})

test('a Workspace verify-config.json overrides the profile timing and per-slot command/timeoutMs', async () => {
  const provider = nextProvider('workspace-file')
  registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-workspace-file', ['repo-a', 'repo-b'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  await writeWorkspaceVerifyConfig(workspace, {
    timing: 'each',
    repos: {
      'repo-a': { command: workspaceVerifyCommand('slot-a'), timeoutMs: 21_000 },
      'repo-b': { command: workspaceVerifyCommand('slot-b'), timeoutMs: 22_000 },
    },
  })

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await startRun(agent, grantId, [runPlan('demo', '01', ['repo-a', 'repo-b'])])
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'completed')
  assert.deepEqual((await workspaceVerificationRuns(workspace)).sort(), ['slot-a:repo-a', 'slot-b:repo-b'],
    'each repo slot ran the command from the Workspace file')
  assert.deepEqual(await verificationRuns(workspace), [], 'the profile verify commands did not run')

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /Post-integration verification passed for repository "repo-a"/)
  assert.match(ticket, /Post-integration verification passed for repository "repo-b"/)
  assert.match(ticket, /workspace-verify\.mjs/)

  const queueState = JSON.parse(await readFile(
    join(host.home, 'data', 'dsh-superagent-workbench', 'integration-queue.json'), 'utf8'))
  const integrated = (queueState.workspaces[workspace]?.requests ?? [])
    .find(request => request.kind === 'integrate' && request.task === 'demo/01' && request.status === 'done')
  const repoA = integrated?.result?.payload?.verification?.repos?.find(repo => repo.repo === 'repo-a')
  const repoB = integrated?.result?.payload?.verification?.repos?.find(repo => repo.repo === 'repo-b')
  assert.equal(repoA?.command, workspaceVerifyCommand('slot-a'))
  assert.equal(repoA?.timeoutMs, 21_000, 'repo-a used its own timeoutMs')
  assert.equal(repoB?.command, workspaceVerifyCommand('slot-b'))
  assert.equal(repoB?.timeoutMs, 22_000, 'repo-b used its own timeoutMs')
})

test('a Workspace verify-config.json closeout timing overrides the profile each timing for run scheduling', async () => {
  const provider = nextProvider('workspace-closeout-profile-each')
  const gate = deferred()
  const worker = scriptedWorker({
    'demo/02': { gates: [gate.promise] },
  })
  registerAdapter(provider, scriptedMain({ worker }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos(
    'verify-workspace-closeout-profile-each', ['repo-a'], provider)
  const firstTicketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  const secondTicketPath = await writeTicket(workspace, 'demo', '02-second.md', ticketBody('02', 'Second widget'))
  await writeWorkspaceVerifyConfig(workspace, {
    timing: 'closeout',
    repos: {
      'repo-a': { command: workspaceVerifyCommand('closeout'), timeoutMs: 21_000 },
    },
  })

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const pending = startRun(agent, grantId, [runPlan('demo', '01'), runPlan('demo', '02')])
  await waitForCondition(async () => /^\*\*Execution:\*\* done$/m.test(await readFile(firstTicketPath, 'utf8')),
    'the first integration under the Workspace closeout timing')
  assert.deepEqual(await workspaceVerificationRuns(workspace), [],
    'the Workspace closeout timing did not verify inline after the first integration')

  gate.resolve()
  const result = await pending
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'completed')
  assert.deepEqual(await workspaceVerificationRuns(workspace), ['closeout:repo-a'],
    'the Workspace closeout timing verified once after all integrations')
  assert.deepEqual(await verificationRuns(workspace), [],
    'the profile each command did not verify inline')

  const queueState = JSON.parse(await readFile(
    join(host.home, 'data', 'dsh-superagent-workbench', 'integration-queue.json'), 'utf8'))
  const closeoutRequests = (queueState.workspaces[workspace]?.requests ?? [])
    .filter(request => request.kind === 'verify' && request.closeout === true)
  assert.equal(closeoutRequests.length, 1,
    'the run loop scheduled the closeout verification pass from the Workspace timing')

  const second = await readFile(secondTicketPath, 'utf8')
  assert.match(second, /Post-integration verification passed for repository "repo-a"/)
  assert.match(second, /workspace-verify\.mjs/)
})

test('a Workspace verify-config.json invalid config is a readable failure, never a silent skip', async () => {
  const cases = [
    { label: 'bad-json', text: '{ "timing": "each", ', expected: /not valid JSON/ },
    {
      label: 'empty-command',
      text: JSON.stringify({ repos: { 'repo-a': { command: '   ', timeoutMs: 10_000 } } }),
      expected: /needs a non-empty string command/,
    },
    {
      label: 'non-positive-timeout',
      text: JSON.stringify({ repos: { 'repo-a': { command: 'true', timeoutMs: 0 } } }),
      expected: /needs a positive number timeoutMs/,
    },
  ]
  for (const item of cases) {
    const provider = nextProvider(`workspace-invalid-${item.label}`)
    registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
    const { workspace, agent } = await createBoundWorkspaceWithRepos(
      `verify-workspace-invalid-${item.label}`, ['repo-a'], provider)
    const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
    await writeRawWorkspaceVerifyConfig(workspace, item.text)

    await followupUser(agent, 'run this feature')
    const grantId = await issueGrant(agent, 'demo')
    const result = await startRun(agent, grantId, [runPlan('demo', '01')])
    assert.equal(result.isError, false, result.text)
    assert.equal(result.result.value.status, 'stopped', item.label)
    assert.equal(result.result.value.stopReason, 'verification-failed', item.label)
    assert.match(result.result.value.stopMessage, /Invalid Workspace verification config/, item.label)
    const ticket = await readFile(ticketPath, 'utf8')
    assert.match(ticket, /^\*\*Execution:\*\* blocked$/m, item.label)
    assert.match(ticket, /Invalid Workspace verification config/, item.label)
    assert.match(ticket, /verify-config\.json/, item.label)
    assert.match(ticket, item.expected, item.label)
    assert.deepEqual(await verificationRuns(workspace), [], 'no command ran for the invalid config')
  }
})

test('a workspace without verify-config.json falls back to the profile verify commands', async () => {
  const provider = nextProvider('profile-fallback')
  registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-profile-fallback', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await startRun(agent, grantId, [runPlan('demo', '01')])
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'completed')
  assert.deepEqual(await verificationRuns(workspace), ['repo-a'],
    'with no Workspace file the profile verify command still runs')
  assert.deepEqual(await workspaceVerificationRuns(workspace), [])
})

test('waits for another feature merge in the shared requirement worktree, then integrates after it clears', async () => {
  const provider = nextProvider('shared-worktree-wait')
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-shared-worktree-wait', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  const requirement = join(workspace, 'repo-a')
  const requirementBranch = runGit(['branch', '--show-current'], requirement).trim()

  // Two sides of another feature conflict on src/other-feature.ts (outside
  // this Task's write scope), but the merge is only started while this Task's
  // Worker is running: the task worktree was already created from the clean
  // scene, as in the incident, and the shared worktree becomes dirty later.
  await mkdir(join(requirement, 'src'), { recursive: true })
  runGit(['checkout', '-q', '-b', 'other-feature-conflict'], requirement)
  await writeFile(join(requirement, 'src', 'other-feature.ts'), 'other feature version\n', 'utf8')
  runGit(['add', 'src/other-feature.ts'], requirement)
  runGit(['commit', '-q', '-m', 'other feature side'], requirement)
  runGit(['checkout', '-q', requirementBranch], requirement)
  await mkdir(join(requirement, 'src'), { recursive: true })
  await writeFile(join(requirement, 'src', 'other-feature.ts'), 'requirement version\n', 'utf8')
  runGit(['add', 'src/other-feature.ts'], requirement)
  runGit(['commit', '-q', '-m', 'requirement side of another feature'], requirement)
  const conflictedHead = runGit(['rev-parse', 'HEAD'], requirement).trim()
  let conflictMergeStarted = false
  const worker = scriptedWorker({
    'demo/01': {
      onStart() {
        try {
          runGit(['merge', '--no-edit', 'other-feature-conflict'], requirement)
        } catch {
          conflictMergeStarted = true
        }
      },
    },
  })
  registerAdapter(provider, scriptedMain({ worker }))

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const started = startRun(agent, grantId, [runPlan('demo', '01')])

  const queueFile = join(host.home, 'data', 'dsh-superagent-workbench', 'integration-queue.json')
  let waitingRequest
  await waitForCondition(async () => {
    try {
      const state = JSON.parse(await readFile(queueFile, 'utf8'))
      waitingRequest = Object.values(state.workspaces).flatMap(workspaceState => workspaceState.requests)
        .find(request => request.kind === 'integrate' && request.task === 'demo/01' && request.phase === 'waiting')
      return waitingRequest !== undefined
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false
      if (error instanceof SyntaxError) return false
      throw error
    }
  }, 'the integrate request to wait for the shared requirement worktree')
  assert.equal(conflictMergeStarted, true, 'the other feature merge conflicts and stays in progress')
  assert.equal(runGit(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], requirement).trim().length, 40)
  assert.equal(waitingRequest.status, 'running')
  assert.match(waitingRequest.detail ?? '', /waiting: shared requirement worktree dirty/)
  assert.match(waitingRequest.detail ?? '', /another merge\/conflict resolution in progress/)
  assert.match(waitingRequest.detail ?? '', /src\/other-feature\.ts/)
  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), conflictedHead,
    'the waiting integration never merges into the dirty requirement worktree')

  // The other feature resolves and commits its conflict: the shared worktree
  // becomes clean again and the waiting integration re-runs its preflight.
  // While the resolution is only staged, MERGE_HEAD is still present and the
  // worktree is still dirty, so the integration must keep waiting.
  await writeFile(join(requirement, 'src', 'other-feature.ts'), 'resolved version\n', 'utf8')
  runGit(['add', 'src/other-feature.ts'], requirement)
  await new Promise(resolve => setTimeout(resolve, 500))
  const stagedState = JSON.parse(await readFile(queueFile, 'utf8'))
  const stagedRequest = Object.values(stagedState.workspaces).flatMap(workspaceState => workspaceState.requests)
    .find(request => request.id === waitingRequest.id)
  assert.equal(stagedRequest?.status, 'running', 'MERGE_HEAD with a staged resolution keeps the request running')
  assert.equal(stagedRequest?.phase, 'waiting')
  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), conflictedHead,
    'a staged conflict resolution still prevents the integration merge')
  runGit(['commit', '-q', '-m', 'resolve another feature conflict'], requirement)

  const result = await started
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'completed', result.result.value.stopMessage ?? '')
  assert.equal(result.result.value.stopReason, undefined)
  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  assert.equal(executionEntries(ticket).some(entry => entry.status === 'blocked'), false,
    'the transient shared-worktree dirt did not block the Task')
  assert.equal(await readFile(join(requirement, 'src', 'task-01.ts'), 'utf8'), 'task demo/01 repo-a\n')
  assert.equal(await readFile(join(requirement, 'src', 'other-feature.ts'), 'utf8'), 'resolved version\n')
  const parents = runGit(['rev-list', '--parents', '-n', '1', 'HEAD'], requirement).trim().split(' ')
  assert.equal(parents.length, 3, 'the integration merged the Task with a two-parent merge commit')
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget')), false,
    'the successful integration cleaned the task worktree')
})

test('a transient out-of-scope requirement dirt waits briefly, then the integration succeeds after it clears', async () => {
  const provider = nextProvider('shared-worktree-grace')
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-shared-worktree-grace', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  const requirement = join(workspace, 'repo-a')
  const dirtyFile = join(requirement, 'src', 'other-feature.ts')
  const worker = scriptedWorker({
    'demo/01': {
      onStart() {
        mkdirSync(join(requirement, 'src'), { recursive: true })
        writeFileSync(dirtyFile, 'in-flight other feature edit\n')
      },
    },
  })
  registerAdapter(provider, scriptedMain({ worker }))

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const started = startRun(agent, grantId, [runPlan('demo', '01')])

  const queueFile = join(host.home, 'data', 'dsh-superagent-workbench', 'integration-queue.json')
  let waitingRequest
  await waitForCondition(async () => {
    try {
      const state = JSON.parse(await readFile(queueFile, 'utf8'))
      waitingRequest = Object.values(state.workspaces).flatMap(workspaceState => workspaceState.requests)
        .find(request => request.kind === 'integrate' && request.task === 'demo/01' && request.phase === 'waiting')
      return waitingRequest !== undefined
    } catch (error) {
      if (error instanceof SyntaxError) return false
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false
      throw error
    }
  }, 'the integrate request to wait for out-of-scope requirement dirt')
  assert.match(waitingRequest.detail ?? '',
    /waiting: shared requirement worktree dirty \(outside this Task's write scope; waiting for another operation to finish\)/)
  assert.equal(runGit(['status', '--porcelain', '--untracked-files=all'], requirement).trim(), '?? src/other-feature.ts')

  // The other operation clears its uncommitted file while the integration is
  // waiting; the next preflight sees a clean worktree and merges normally.
  await unlink(dirtyFile)
  const result = await started
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'completed', result.result.value.stopMessage ?? '')
  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  assert.equal(executionEntries(ticket).some(entry => entry.status === 'blocked'), false)
  assert.equal(await readFile(join(requirement, 'src', 'task-01.ts'), 'utf8'), 'task demo/01 repo-a\n')
  assert.equal(await pathExists(dirtyFile), false)
})

test('a dirty requirement worktree inside the Task write scope still blocks and names its attribution', async () => {
  const provider = nextProvider('shared-worktree-own-dirty')
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-own-scope-dirty', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  const requirement = join(workspace, 'repo-a')
  const headBefore = runGit(['rev-parse', 'HEAD'], requirement).trim()
  const worker = scriptedWorker({
    'demo/01': {
      onStart() {
        mkdirSync(join(requirement, 'src'), { recursive: true })
        writeFileSync(join(requirement, 'src', 'task-01.ts'), 'local requirement edit\n')
      },
    },
  })
  registerAdapter(provider, scriptedMain({ worker }))

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await startRun(agent, grantId, [runPlan('demo', '01')])
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'stopped')
  assert.equal(result.result.value.stopReason, 'integration-blocked')

  const ticket = await readFile(ticketPath, 'utf8')
  const blocked = executionEntries(ticket).at(-1)
  assert.equal(blocked?.status, 'blocked')
  assert.match(blocked.summary, /dirty attribution: own-write-scope/)
  assert.match(blocked.summary, /own write scope path\(s\): src\/task-01\.ts/)
  assert.match(blocked.summary, /must be inspected, cleaned, or committed before retrying integration/)
  assert.doesNotMatch(blocked.summary, /dirty attribution: .*other-operation/,
    'a path inside this Task scope is not blamed on another operation')
  assert.equal(await readFile(join(requirement, 'src', 'task-01.ts'), 'utf8'), 'local requirement edit\n',
    'the genuine dirty file is never stashed, overwritten, or cleaned')
  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), headBefore,
    'a genuinely dirty requirement worktree blocks before any merge')
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget')), true,
    'the task scene is preserved for the next retry')
})

test('dirty requirement paths outside the Task write scope are attributed to another operation and still block', async () => {
  const provider = nextProvider('shared-worktree-other-dirty')
  const { workspace, agent } = await createBoundWorkspaceWithRepos('verify-other-scope-dirty', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticketBody('01', 'Build widget'))
  const requirement = join(workspace, 'repo-a')
  const headBefore = runGit(['rev-parse', 'HEAD'], requirement).trim()
  const worker = scriptedWorker({
    'demo/01': {
      onStart() {
        mkdirSync(join(requirement, 'src'), { recursive: true })
        writeFileSync(join(requirement, 'src', 'other-feature.ts'), 'uncommitted other feature work\n')
      },
    },
  })
  registerAdapter(provider, scriptedMain({ worker }))

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await startRun(agent, grantId, [runPlan('demo', '01')])
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'stopped')
  assert.equal(result.result.value.stopReason, 'integration-blocked')

  const ticket = await readFile(ticketPath, 'utf8')
  const blocked = executionEntries(ticket).at(-1)
  assert.equal(blocked?.status, 'blocked')
  assert.match(blocked.summary, /dirty attribution: other-operation/)
  assert.match(blocked.summary, /shared requirement worktree path\(s\) dirtied by another operation/)
  assert.match(blocked.summary, /outside this Task's assigned write scope.*src\/other-feature\.ts/)
  assert.match(blocked.summary, /do not clean or stash them for this Task/)
  assert.match(blocked.summary, /wait for the other operation to finish, then retry integration/)
  assert.equal(await readFile(join(requirement, 'src', 'other-feature.ts'), 'utf8'),
    'uncommitted other feature work\n', 'another operation\'s dirty file is never cleaned or stashed')
  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), headBefore,
    'dirt without an in-progress git operation still blocks before any merge')
})
