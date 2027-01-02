/**
 * Real Host contract for agent-robustness/14: after `answer` returns a Task
 * to pending, the re-dispatched run must walk the legal path
 * pending -> running -> review -> done. An integration request that is still
 * in flight when the answer lands must NOT write done over the pending ticket;
 * its stale result is discarded and the reopened Task is dispatched again.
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
  deferred,
  emitText,
  emitToolCall,
  executionEntries,
  runPlan,
  scriptedWorker,
  ticketBody,
} from './helpers/workspace-run-script.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const TASK_TOOL = 'superagent_task'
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

// A verification command that blocks until the test drops `.verify-gate`.
// It keeps the first integration request running while the Domain Lead
// answers the Task (needs-decision -> pending).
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
  const scriptDir = await mkdtemp(join(host.home, 'answered-rerun-verify-'))
  const scriptPath = join(scriptDir, 'verify.mjs')
  await writeFile(scriptPath, VERIFY_SCRIPT, 'utf8')
  const verifyCommand = `${shellQuote(resolveNodeBinary())} ${shellQuote(scriptPath)}`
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
  return `answered-rerun-${label}-${adapterCounter}`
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

test('answer -> pending re-dispatches the Task through running -> review -> done; a stale integration never writes done', async () => {
  const provider = nextProvider('orchestrated')
  const workerStarts = []
  const secondWorkerGate = deferred()
  const worker = scriptedWorker({
    'demo/01': {
      gates: [undefined, secondWorkerGate.promise],
      onStart(info) {
        workerStarts.push(info.attempt)
      },
      async commit(info, attempt) {
        for (const worktree of info.worktrees) {
          await mkdir(join(worktree, 'src'), { recursive: true })
          await writeFile(
            join(worktree, 'src', 'task-01.ts'),
            `task demo/01 attempt ${attempt} ${basename(worktree)}\n`,
            'utf8',
          )
          runGit(['add', 'src/task-01.ts'], worktree)
          runGit(['commit', '-q', '-m', `task demo/01 attempt ${attempt}`], worktree)
        }
      },
    },
  })
  let handledWakes = 0
  let orchestratorAcks = 0
  let reviewRecorded = false
  const orchestratorStarts = []
  const director = {
    worker,
    main: async function* () {
      yield* emitText('main acknowledged')
    },
    orchestrator: async function* (options) {
      if (lastUserNotificationCard(options)?.k === 'orchestrator-review') {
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

  const { workspace, agent } = await createBoundWorkspaceWithRepos('answered-rerun', ['repo-a'], provider)
  const ticketOne = await writeTicket(workspace, 'demo', '01-first.md', ticketBody('01', 'First widget'))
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
    plan: [runPlan('demo', '01')],
  })
  assert.equal(delegated.isError, false, delegated.text)
  const value = delegated.result.value
  assert.equal(value.status, 'delegated')
  assert.ok(value.grantId)
  assert.ok(value.orchestrator)

  // demo/01's Worker reported done, the integration was enqueued and is now
  // running its gated post-integration verification: the Task is `review`.
  await waitUntil(async () => {
    const record = await readRecord()
    return record?.status === 'waiting-integration'
      && (record.progress?.pending ?? []).some(op => op.purpose === 'integrate' && op.taskId === 'demo/01')
      && await exists(join(workspace, '.verify-runs'))
  }, 'the run to suspend with demo/01 integration blocked on the verify gate')
  assert.match(await readFile(ticketOne, 'utf8'), /^\*\*Execution:\*\* review$/m)

  // The Domain Lead withdraws the review (review -> needs-decision) and the
  // human answer reopens the Task to pending while integration is in flight.
  const needsDecision = await callTool(ctx, agent, TASK_TOOL, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/01',
    state: 'needs-decision',
  })
  assert.equal(needsDecision.isError, false, needsDecision.text)
  const answered = await callTool(ctx, agent, TASK_TOOL, {
    action: 'answer',
    feature: 'demo',
    task: 'demo/01',
    answer: 'Use the blue widget and redo the implementation.',
  })
  assert.equal(answered.isError, false, answered.text)
  assert.equal(answered.result.value.task.execution, 'pending')
  assert.equal(answered.result.value.task.ready, true)
  const answeredTicket = await readFile(ticketOne, 'utf8')
  assert.match(answeredTicket, /^\*\*Execution:\*\* pending$/m)
  assert.match(answeredTicket, /^- \*\*Status:\*\* answered$/m)
  assert.equal((await readRecord())?.status, 'waiting-integration',
    'the answered Task is still waiting for the in-flight integration request')

  // Let the stale integration finish: it must not write done over pending.
  await writeFile(join(workspace, '.verify-gate'), 'released', 'utf8')

  // The same run re-dispatches the answered Task and the normal Worker
  // dispatch moves it pending -> running (the Worker holds on its gate).
  await waitUntil(() => workerStarts.length >= 2, 'the answered Task to be dispatched again')
  await waitUntil(async () => /^\*\*Execution:\*\* running$/m.test(await readFile(ticketOne, 'utf8')),
    'the re-dispatched Task to be running')
  assert.deepEqual(workerStarts, [1, 2], 'the Task was dispatched a second time after the answer')

  secondWorkerGate.resolve()
  await waitUntil(async () => (await readRecord())?.status === 'completed'
    && (await readGrant(value.grantId))?.status === 'revoked', 'the woken run to complete')

  const record = await readRecord()
  assert.equal(record.status, 'completed')
  assert.equal(record.stopReason, undefined, 'no illegal-transition integration-failed stop')
  assert.equal(record.owner, value.orchestrator)
  assert.equal(record.grantId, value.grantId, 'the resumed run stayed under the same grant')
  assert.deepEqual(record.progress.dispatchedTaskIds, ['demo/01'],
    'the reopened Task is listed once even though it was dispatched twice')
  assert.ok((record.progress.warnings ?? []).some(warning => /superseded/u.test(warning)),
    'the stale integration result is recorded as a warning')

  const finalTicket = await readFile(ticketOne, 'utf8')
  assert.match(finalTicket, /^\*\*Execution:\*\* done$/m)
  assert.equal((finalTicket.match(/^- \*\*Status:\*\* answered$/gm) ?? []).length, 1)
  assert.equal((finalTicket.match(/^- \*\*Reference:\*\* integration:demo\/01$/gm) ?? []).length, 1,
    'only the successful integration records the integration evidence')
  assert.deepEqual(executionEntries(finalTicket).map(entry => entry.status),
    ['done', 'answered', 'done', 'done', 'done'],
    'worker done, answered, re-dispatched worker done, integration done, overall review done')
  assert.equal(executionEntries(finalTicket)[3].reference, 'integration:demo/01')

  const requests = await readQueue()
  const integrations = requests.filter(request => request.kind === 'integrate' && request.task === 'demo/01')
  assert.equal(integrations.length, 2, 'the stale integration is not reused by the second integration')
  assert.equal(integrations[0].status, 'blocked')
  assert.equal(integrations[0].result?.outcome, 'superseded')
  assert.match(integrations[0].result?.message ?? '', /left review/u)
  assert.equal(integrations[1].status, 'done')
  assert.equal(integrations[1].result?.outcome, 'integrated')
  assert.equal((await readFile(join(workspace, '.verify-runs'), 'utf8')).trim().split('\n').length, 2,
    'each integration attempt ran its own verification')
  assert.equal(mergeCount(requirement), '2',
    'the first merge is preserved and the re-dispatched attempt merges its new commit')
})
