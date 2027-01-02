import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  callTool as rawCallTool,
  createWorkbenchWorkspace,
  runGit,
} from './helpers/workspace-fixture.mjs'
import {
  enableTestOrchestratorRole,
  provisionTestOrchestrator,
  setTestOrchestratorFeature,
  setTestOrchestratorPlan,
  setTestWorkerPlan,
  waitForTestIntegrationRequests,
} from './helpers/test-orchestrator-grant.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const TASK_TOOL = 'superagent_task'
const WORKER_TOOL = 'superagent_worker'
const RUN_TOOL = 'superagent_run'
const RECOVER_TOOL = 'superagent_recover'
const CONTEXT_TOOL = 'superagent_context'

// Run authorization now belongs to the Portfolio Controller. These conformance
// tests still drive the Host loop from their bound Domain Lead, so the
// helper provisions the durable grant + OrchestratorScope a controller
// delegation would leave behind (see helpers/test-orchestrator-grant.mjs).
const callTool = async (argCtx, agent, name, args) => {
  if (name === WORKER_TOOL) {
    await enableTestOrchestratorRole(agent)
    setTestWorkerPlan(agent, args)
  }
  if (name !== RUN_TOOL || args?.action !== 'start') return rawCallTool(argCtx, agent, name, args)
  setTestOrchestratorPlan(agent, args.plan ?? [])
  setTestOrchestratorFeature(agent, args.feature)
  let result = await rawCallTool(argCtx, agent, name, args)
  // The legacy direct main-Session path waited for the integration queue
  // in the same call. A controller-delegated orchestrator is woken instead;
  // this wrapper performs the same resume so the run-loop conformance tests
  // still observe one call from start to terminal.
  let guard = 0
  while (!result.isError && result.result.value?.status === 'waiting-integration' && guard < 50) {
    guard += 1
    await waitForTestIntegrationRequests(result.result.value.pendingIntegrationIds ?? [])
    result = await rawCallTool(argCtx, agent, name, args)
  }
  if (!result.isError && result.result.value?.status === 'waiting-review') {
    // An orchestrator-owned run is hard-gated on a current pass overall
    // review; the test orchestrator records it here, exactly as a real
    // orchestrator would, then observes the completed run.
    const review = await rawCallTool(argCtx, agent, 'superagent_review', {
      action: 'record',
      feature: result.result.value.feature,
      reviewer: 'test-orchestrator',
      verdict: 'pass',
      summary: 'The test orchestrator reviewed the completed Task set against the spec.',
    })
    if (!review.isError) {
      result = {
        ...result,
        result: { ...result.result, value: { ...result.result.value, status: 'completed' } },
      }
    }
  }
  return result
}

let host
let ctx
let pluginModule
let LlmAdapter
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
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
  ;({ LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  ))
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

async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

async function createBoundWorkspaceWithRepos(label, slots = ['repo-a'], provider = 'harness-fake') {
  const base = await freshDir(label)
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

const defaultTicket = `# 01: Build widget

**What to build:** Build the header widget.

**Blocked by:** None (can start immediately)

**Docs domain:** runs

**Status:** ready-for-agent

**Execution:** pending

- [ ] Preserve this checklist item
`

async function writeTicket(workspace, feature, fileName, content = defaultTicket) {
  const directory = join(workspace, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  const path = join(directory, fileName)
  await writeFile(path, content, 'utf8')
  return path
}

function nextProvider(label) {
  adapterCounter += 1
  return `run-${label}-${adapterCounter}`
}

function runPlan(feature, number, slots = ['repo-a'], overrides = {}) {
  return {
    task: `${feature}/${number}`,
    goal: 'Build the header widget.',
    acceptance: ['The header renders the blue widget.', 'The test command passes.'],
    nonGoals: ['Do not change unrelated components.'],
    readOnly: false,
    repos: slots.map(slot => ({
      repo: slot,
      writablePaths: [`src/task-${number}.ts`],
      writableModules: ['widget'],
      testEnvironment: 'pnpm test',
      testEvidence: 'pnpm test passes',
    })),
    facts: [],
    permissions: {
      tools: ['read', 'write', 'bash'],
      skills: [],
      readBoundary: ['Read the assigned task worktree and Workspace docs.'],
      writeBoundary: ['Write only the listed paths in the assigned task worktree.'],
      whenToReportOrAsk: ['Ask the Domain Lead before widening the scope.'],
    },
    ...overrides,
  }
}

function report(overrides = {}) {
  return {
    status: 'done',
    artifacts: ['repo-a: src/widget.ts'],
    verification: ['pnpm test passes'],
    unresolved: ['No open questions remain.'],
    continuation: 'Ready for Domain Lead verification and integration.',
    ...overrides,
  }
}

async function* emitText(text, id = 'text-1') {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

async function* emitReport(value) {
  yield* emitText(JSON.stringify(value))
}

async function* emitToolCall(name, value, id = 'tool-call') {
  const args = JSON.stringify(value)
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
  yield {
    type: 'block-end',
    index: 0,
    block: { type: 'tool-call', id, name, arguments: args },
  }
  yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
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

function deferred() {
  let resolve
  const promise = new Promise(grant => { resolve = grant })
  return { promise, resolve }
}

async function waitFor(predicate, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

async function waitUntil(predicate, label, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 15))
  }
}

function ticketBody(number, title, blockedBy = 'None (can start immediately)') {
  return `# ${number}: ${title}

**What to build:** ${title}.

**Blocked by:** ${blockedBy}

**Status:** ready-for-agent

**Execution:** pending

- [ ] Preserve this checklist item
`
}


function parseWorkerPrompt(options) {
  const text = (options.messages ?? []).map((message) => {
    if (typeof message.content === 'string') return message.content
    if (!Array.isArray(message.content)) return ''
    return message.content
      .filter(block => block?.type === 'text')
      .map(block => block.text)
      .join('')
  }).join('\n')
  return {
    text,
    taskId: /# Task Packet (\S+) —/u.exec(text)?.[1],
    cwd: /^- Working directory: (.+)$/mu.exec(text)?.[1]?.trim(),
    worktrees: [...text.matchAll(/^  - Task worktree: (.+)$/gmu)].map(match => match[1].trim()),
  }
}

async function commitWorkerWorktrees(info, taskId) {
  const number = taskId.split('/').pop() ?? 'task'
  const file = `src/task-${number}.ts`
  for (const worktree of info.worktrees) {
    await mkdir(join(worktree, 'src'), { recursive: true })
    await writeFile(join(worktree, file), `task ${taskId} ${basename(worktree)}\n`, 'utf8')
    runGit(['add', file], worktree)
    runGit(['commit', '-q', '-m', `task ${taskId} ${basename(worktree)}`], worktree)
  }
}

function markdownSection(rawText, heading) {
  const packetAt = rawText.indexOf('# Task Packet ')
  if (packetAt === -1) return ''
  let text = rawText.slice(packetAt)
  const reminderAt = text.indexOf('<system-reminder>')
  if (reminderAt !== -1) text = text.slice(0, reminderAt)
  const marker = `## ${heading}`
  const start = text.indexOf(marker)
  if (start === -1) return ''
  const after = text.slice(start + marker.length)
  const next = after.search(/\n## /u)
  return (next === -1 ? after : after.slice(0, next)).trim()
}

function scriptedWorker(behaviors = {}) {
  const calls = new Map()
  return async function* worker(options) {
    const info = parseWorkerPrompt(options)
    assert.ok(info.taskId, 'the Worker received a parseable Task Packet')
    const behavior = behaviors[info.taskId] ?? {}
    const attempt = (calls.get(info.taskId) ?? 0) + 1
    calls.set(info.taskId, attempt)
    behavior.onStart?.({ ...info, attempt })
    const gates = behavior.gates ?? []
    if (gates[attempt - 1] !== undefined) await gates[attempt - 1]
    const reports = behavior.reports ?? [report()]
    let value = reports[Math.min(attempt - 1, reports.length - 1)] ?? report()
    if (value.status === 'done' && behavior.commit !== false) {
      if (typeof behavior.commit === 'function') await behavior.commit(info, attempt)
      else await commitWorkerWorktrees(info, info.taskId)
      if (value.commits === undefined) {
        value = {
          ...value,
          commits: info.worktrees.map(worktree => (
            runGit(['rev-parse', 'HEAD'], worktree).trim()
          )),
        }
      }
    }
    behavior.onEnd?.({ ...info, attempt })
    if (typeof behavior.reportText === 'function') {
      yield* emitText(behavior.reportText(value, info))
      return
    }
    yield* emitReport(value)
  }
}

function grantIdFromMessages(messages) {
  const text = (messages ?? []).map((message) => {
    if (typeof message.content === 'string') return message.content
    if (!Array.isArray(message.content)) return ''
    return message.content
      .filter(block => block?.type === 'text')
      .map(block => block.text)
      .join('')
  }).join('\n')
  const matches = [...text.matchAll(/Issued run grant ([A-Za-z0-9-]+)/gu)]
  return matches.at(-1)?.[1]
}

function scriptedMain({ mainRunArgs, worker }) {
  let emitted = false
  return async function* main(options) {
    if (parseWorkerPrompt(options).taskId !== undefined) {
      yield* worker(options)
      return
    }
    // This scripted Session is a test-only stand-in for a delegated
    // orchestrator. A production Domain Lead no longer sees the run tool, so
    // the fake model drives the provisioned test orchestrator directly.
    if (mainRunArgs !== undefined && !emitted) {
      emitted = true
      const target = ctx.agents.get(options.sessionId)
      const provisioned = await provisionTestOrchestrator(target, mainRunArgs.feature, mainRunArgs.plan ?? [])
      // The test orchestrator drives the Host loop to its terminal state
      // synchronously, like the legacy direct path did; the wrapper resumes
      // integration suspensions for it.
      const result = await callTool(ctx, target, RUN_TOOL, { ...mainRunArgs, action: 'start', grantId: provisioned.grantId })
      yield* emitText(result.isError ? result.text : `run ${result.result.value.status}`)
      return
    }
    yield* emitText('acknowledged')
  }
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

test('the removed run commands are gone, workspace-dispatch is human-only, and a Domain Lead cannot authorize a run', async () => {
  const provider = nextProvider('gate')
  const calls = registerAdapter(provider, async function* (options) {
    const isWorker = parseWorkerPrompt(options).taskId !== undefined
    assert.equal(isWorker, false, 'no Worker may start from activation or a denied invocation')
    yield* emitText('acknowledged')
  })
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-gate', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  const ticketBefore = await readFile(ticketPath, 'utf8')

  assert.ok(
    ctx.tools.getAll().some(entry => entry.name === RUN_TOOL),
    'the Host registers the run orchestration tool',
  )
  for (const removed of ['workspace-run', 'workspace-implement-spec', 'workspace-batch']) {
    assert.equal(await ctx.skills.get(removed), undefined, `the removed /${removed} skill is not registered`)
  }
  const skill = await ctx.skills.get('workspace-dispatch')
  assert.ok(skill, 'the plugin registers the one workspace-dispatch skill')
  assert.equal(skill.provider, 'dsh-superagent-workbench')
  assert.equal(skill.invocation.modelInvocable, false, 'the model cannot invoke workspace-dispatch')
  assert.equal(skill.invocation.userInvocable, true, 'a human can invoke /workspace-dispatch')
  assert.match(skill.content, /ask_user_question/, 'the dispatch skill reads the human choice through the native card')
  assert.match(skill.content, /multi_select/, 'the dispatch skill uses a multi-select card')
  assert.match(skill.content, /dispatch_options/, 'the dispatch skill resolves choices through the Host')

  const denied = await callTool(ctx, agent, 'skill', { name: 'workspace-dispatch' })
  assert.equal(denied.isError, true)
  assert.match(denied.text, /not available for model invocation/i)

  const started = []
  const release = ctx.on('subagent/start', info => {
    started.push(info)
  }, { global: true })
  try {
    const rejected = await callTool(ctx, agent, RUN_TOOL, {
      action: 'start',
      plan: [runPlan('demo', '01')],
    })
    assert.equal(rejected.isError, true)
    assert.match(rejected.text, /Workspace Domain Lead/i)
    assert.match(rejected.text, /Portfolio Controller/i)
    assert.match(rejected.text, /Run Orchestrator/i)
    const rejectedIssue = await callTool(ctx, agent, RUN_TOOL, { action: 'issue' })
    assert.equal(rejectedIssue.isError, true, 'a Domain Lead cannot issue a run grant')
    assert.match(rejectedIssue.text, /Workspace Domain Lead/i)
    assert.match(rejectedIssue.text, /Portfolio Controller/i)
    assert.equal(started.length, 0, 'no Worker starts without the human invocation')
    assert.equal(await readFile(ticketPath, 'utf8'), ticketBefore, 'the ticket is untouched')
    assert.equal(await pathExists(join(workspace, 'docs', 'notes', 'context.md')), false)
    assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees')), false)
    assert.equal(calls.length, 0, 'no model turn was needed to reject the start')
  } finally {
    release()
  }

  // Entering/binding the Workspace and loading the plugin never starts the loop.
  assert.equal(started.length, 0)
})

test('a human /workspace-dispatch invocation in a Domain Lead still cannot authorize a run', async () => {
  const provider = nextProvider('dispatch-entry')
  registerAdapter(provider, async function* () {
    yield* emitText('acknowledged')
  })
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-dispatch-entry', ['repo-a'], provider)
  await mkdir(join(workspace, '.scratch', 'demo', 'issues'), { recursive: true })

  agent.followup({
    id: 'dispatch-entry-user',
    role: 'user',
    content: [{ type: 'text', text: '/workspace-dispatch' }],
    source: { kind: 'user' },
  })
  await agent.whenIdle()
  assert.ok(
    agent.session.snapshotEvents().some(event => event.type === 'user/message'
      && event.data.source?.kind === 'skill-invocation'
      && event.data.source?.name === 'workspace-dispatch'),
    'the real Host injected the workspace-dispatch skill in the Domain Lead',
  )

  const issue = await callTool(ctx, agent, RUN_TOOL, { action: 'issue', feature: 'demo' })
  assert.equal(issue.isError, true, 'the dispatch skill in a Domain Lead does not grant run authority')
  assert.match(issue.text, /Workspace Domain Lead/i)
  assert.match(issue.text, /Portfolio Controller/i)
  const start = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    plan: [],
  })
  assert.equal(start.isError, true, 'the Domain Lead still cannot start a run')
  assert.match(start.text, /Portfolio Controller/i)
  assert.match(start.text, /Run Orchestrator/i)

  // The controller-only portfolio tool also refuses the Domain Lead, and
  // no batch record appears: the command is effective only in the controller.
  const authorize = await callTool(ctx, agent, 'superagent_portfolio', {
    action: 'batch_authorize',
    items: [{ workspace, feature: 'demo' }],
  })
  assert.equal(authorize.isError, true)
  assert.match(authorize.text, /Workspace Domain Lead/i)
  assert.match(authorize.text, /Portfolio Controller/i)

  const { RunGrantStore } = await import(pathToFileURL(join(host.workspace, 'lib', 'run-grant.js')).href)
  assert.equal(Object.keys((await new RunGrantStore().read()).grants).length, 0,
    'neither the dispatch invocation nor the refusal produced a run grant')
  const { BatchStore } = await import(pathToFileURL(join(host.workspace, 'lib', 'batch-authorization.js')).href)
  assert.deepEqual(Object.keys((await new BatchStore().read()).batches), [],
    'a Domain Lead invocation writes no batch record')
})

test('an explicitly invoked run dispatches a Worker, integrates the Task, and records pending agent-inferred Context', async () => {
  const provider = nextProvider('e2e')
  const calls = registerAdapter(provider, scriptedMain({
    mainRunArgs: { action: 'start', plan: [runPlan('demo', '01')] },
    worker: scriptedWorker(),
  }))
  const { base, workspace, repos, agent } = await createBoundWorkspaceWithRepos('run-e2e', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  const requirement = join(workspace, 'repo-a')
  const mainRepo = repos[0].main
  const mainHeadBefore = runGit(['rev-parse', 'main'], mainRepo).trim()
  const requirementHeadBefore = runGit(['rev-parse', 'HEAD'], requirement).trim()
  const remote = join(base, 'remote.git')
  await mkdir(remote, { recursive: true })
  runGit(['init', '--bare', '-q'], remote)
  runGit(['remote', 'add', 'origin', remote], requirement)

  const started = []
  const release = ctx.on('subagent/start', info => {
    started.push(info)
  }, { global: true })
  try {
    await followupUser(agent, 'run this feature')
  } finally {
    release()
  }

  assert.equal(started.length, 1, 'one formal Worker was started by the run')
  assert.equal(String(started[0].parentSessionId), String(agent.id), 'the Domain Lead remains the parent')
  assert.equal(started[0].provider, 'spawn')

  const mainToolCalls = agent.session.snapshotEvents()
    .filter(event => event.type === 'tool/call')
    .map(event => event.data.name)
  assert.deepEqual(mainToolCalls, [],
    'the scripted orchestrator drives the Host loop through the helper; it writes no implementation')
  const workerCalls = calls.filter(call => String(call.sessionId) !== String(agent.id))
  assert.equal(workerCalls.length, 1, 'the Worker receives exactly one Task Packet turn')
  assert.ok(parseWorkerPrompt(workerCalls[0]).taskId, 'the Worker request carries a Task Packet')

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  assert.match(ticket, /^\*\*Worker:\*\* none$/m)
  assert.match(ticket, /^\*\*Reports:\*\* 1:done; 2:done; 3:done$/m)
  assert.match(ticket, /^- \*\*Reference:\*\* integration:demo\/01$/m)

  assert.equal(
    await readFile(join(requirement, 'src', 'task-01.ts'), 'utf8'),
    'task demo/01 repo-a\n',
    'the implementation comes from the Worker task branch merge',
  )
  const parents = runGit(['rev-list', '--parents', '-n', '1', 'HEAD'], requirement).trim().split(' ')
  assert.equal(parents.length, 3, 'integration is a real non-fast-forward merge commit')
  assert.equal(parents[1], requirementHeadBefore)
  assert.equal(runGit(['rev-parse', 'main'], mainRepo).trim(), mainHeadBefore,
    'the trunk main branch is not merged or moved')
  assert.equal(runGit(['ls-remote', 'origin'], requirement).trim(), '', 'nothing is pushed')
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget')), false)
  assert.equal(runGit(['branch', '--list', 'task/demo/01-build-widget'], requirement).trim(), '')

  const ledger = await readFile(join(workspace, 'docs', 'notes', 'context.md'), 'utf8')
  assert.match(ledger, /- \*\*Author\*\*: workspace-run/)
  assert.match(ledger, /- \*\*Origin\*\*: agent-inferred/, 'the automatic record never claims human confirmation')
  assert.match(ledger, /- \*\*Status\*\*: pending/)
  assert.match(ledger, /Task demo\/01: integrated/)
  assert.equal(ledger.includes('**Origin**: human-confirmed'), false)

  const humanMessages = agent.session.snapshotEvents()
    .filter(event => event.type === 'user/message' && event.data.source?.kind === 'user')
  assert.equal(humanMessages.length, 1, 'no per-Worker human confirmation was requested')
  assert.equal(humanMessages[0].data.content.map(block => block.text ?? '').join(''), 'run this feature')
})

test('a Worker Report wrapped in natural-language prose is still integrated (07 regression)', async () => {
  const provider = nextProvider('prose-report')
  registerAdapter(provider, scriptedMain({
    mainRunArgs: { action: 'start', plan: [runPlan('demo', '01')] },
    worker: scriptedWorker({
      'demo/01': {
        reportText: value => 'All checks passed.\n\n' + JSON.stringify(value),
      },
    }),
  }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-prose-report', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')

  await followupUser(agent, 'run this feature')

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  assert.match(ticket, /^\*\*Reports:\*\* 1:done; 2:done; 3:done$/m)
  assert.match(ticket, /^- \*\*Reference:\*\* integration:demo\/01$/m)
  assert.equal(
    await readFile(join(workspace, 'repo-a', 'src', 'task-01.ts'), 'utf8'),
    'task demo/01 repo-a\n',
    'the prose-wrapped Report still merges the Worker task branch',
  )
})

test('schedules the ready frontier by number with default concurrency 3 and one Worker per Task', async () => {
  const provider = nextProvider('frontier')
  const gates = Object.fromEntries(['01', '02', '03', '04', '05'].map(number => [
    `demo/${number}`,
    deferred(),
  ]))
  const starts = []
  const startsByTask = new Map()
  const active = new Set()
  let maxActive = 0
  const worker = scriptedWorker(Object.fromEntries(['01', '02', '03', '04', '05'].map(number => [
    `demo/${number}`,
    {
      gates: [gates[`demo/${number}`].promise],
      onStart(info) {
        starts.push(info.taskId)
        startsByTask.set(info.taskId, (startsByTask.get(info.taskId) ?? 0) + 1)
        active.add(info.taskId)
        maxActive = Math.max(maxActive, active.size)
      },
      onEnd(info) {
        active.delete(info.taskId)
      },
    },
  ])))
  const plan = ['01', '02', '03', '04', '05'].map(number => runPlan('demo', number))
  registerAdapter(provider, scriptedMain({
    mainRunArgs: { action: 'start', plan },
    worker,
  }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-frontier', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-first.md', ticketBody('01', 'First'))
  await writeTicket(workspace, 'demo', '02-second.md', ticketBody('02', 'Second'))
  await writeTicket(workspace, 'demo', '03-third.md', ticketBody('03', 'Third'))
  await writeTicket(workspace, 'demo', '04-fourth.md', ticketBody('04', 'Fourth'))
  await writeTicket(workspace, 'demo', '05-fifth.md', ticketBody('05', 'Fifth', '01, 02'))

  agent.followup({
    id: 'frontier-user',
    role: 'user',
    content: [{ type: 'text', text: 'run this feature' }],
    source: { kind: 'user' },
  })
  const idle = agent.whenIdle()

  await waitFor(() => starts.length === 3, 'the first three Workers')
  assert.deepEqual([...starts].sort(), ['demo/01', 'demo/02', 'demo/03'],
    'the first three ready Tasks were dispatched under the default concurrency')
  assert.equal(maxActive, 3, 'default Config worker.maxConcurrent is 3')
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(starts.length, 3, 'the fourth Task waits for a released slot')
  assert.equal(startsByTask.has('demo/04'), false)
  assert.equal(startsByTask.has('demo/05'), false, 'a blocked Task is not dispatched')

  const readTicket = async name => await readFile(join(workspace, '.scratch', 'demo', 'issues', name), 'utf8')
  assert.match(await readTicket('01-first.md'), /^\*\*Execution:\*\* running$/m)
  const runningTicket = await readTicket('01-first.md')
  const runningWorker = /^\*\*Worker:\*\* (.+)$/m.exec(runningTicket)?.[1]
  assert.ok(runningWorker && runningWorker !== 'none', 'the running Task retains its Worker Session reference')
  const { WorkspaceRunStore, workspaceRunStateKey } = await import(
    pathToFileURL(join(host.workspace, 'lib', 'workspace-run.js')).href
  )
  const runState = await new WorkspaceRunStore().read()
  const record = runState.runs[workspaceRunStateKey(workspace, 'demo')]
  assert.equal(record?.status, 'running', 'the run state survives for T15 restart handoff')
  assert.equal(record?.tasks['demo/01']?.lastWorker, runningWorker,
    'the run handoff record retains the active Worker/Session reference')
  assert.equal(record?.tasks['demo/01']?.execution, 'running')

  gates['demo/01'].resolve()
  await waitFor(() => starts.includes('demo/04'), 'the fourth Task after the first slot frees')
  assert.equal(maxActive, 3, 'the freed slot is reused without exceeding the limit')
  assert.equal(startsByTask.get('demo/01'), 1, 'the finished Task is not launched twice')
  const deadline01 = Date.now() + 8000
  while (!/\*\*Execution:\*\* done/u.test(await readTicket('01-first.md'))) {
    if (Date.now() > deadline01) throw new Error('timed out waiting for the first Task to be integrated')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(startsByTask.has('demo/05'), false,
    'the blocked Task waits until all of its blockers are done')

  gates['demo/02'].resolve()
  await waitFor(() => starts.includes('demo/05'), 'the blocked Task after both blockers finish')
  assert.equal(startsByTask.get('demo/02'), 1)

  gates['demo/03'].resolve()
  gates['demo/04'].resolve()
  gates['demo/05'].resolve()
  await idle

  for (const number of ['01', '02', '03', '04', '05']) {
    assert.equal(startsByTask.get(`demo/${number}`), 1, `Task demo/${number} had exactly one Worker`)
  }
  assert.ok(maxActive <= 3, 'the run never exceeded the configured Worker concurrency')
  const ticket = await readTicket('01-first.md')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  const ledger = await readFile(join(workspace, 'docs', 'notes', 'context.md'), 'utf8')
  assert.equal((ledger.match(/- \*\*Origin\*\*: agent-inferred/g) ?? []).length, 5)
  assert.equal(testHumanMessages(agent), 1, 'no per-Worker human confirmation was requested')
})

function testHumanMessages(agent) {
  return agent.session.snapshotEvents()
    .filter(event => event.type === 'user/message' && event.data.source?.kind === 'user')
    .length
}

test('re-dispatches a non-done Task once with a pre-authorized bounded repair, then stops and preserves the failed scene', async () => {
  const provider = nextProvider('retry-stop')
  const failed = report({
    status: 'failed',
    artifacts: [],
    verification: [],
    unresolved: ['The Worker could not finish the Task.'],
    continuation: 'Retry within the same Task Packet boundary; no scope change is authorized.',
  })
  const worker = scriptedWorker({
    'demo/01': { reports: [failed, failed], commit: false },
  })
  const repairPlan = runPlan('demo', '01', ['repo-a'], {
    repair: { reEnsureWorktrees: true },
  })
  const calls = registerAdapter(provider, scriptedMain({
    mainRunArgs: { action: 'start', plan: [repairPlan] },
    worker,
  }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-retry-stop', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  const requirement = join(workspace, 'repo-a')
  const requirementHead = runGit(['rev-parse', 'HEAD'], requirement).trim()

  await followupUser(agent, 'run this feature')

  const workerCalls = calls.filter(call => String(call.sessionId) !== String(agent.id))
  assert.equal(workerCalls.length, 2, 'exactly one automatic re-dispatch follows the first non-done Report')

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* failed$/m)
  assert.match(ticket, /^\*\*Worker:\*\* none$/m)
  assert.match(ticket, /^\*\*Reports:\*\* 1:failed; 2:failed$/m)
  assert.equal(ticket.includes('integration:'), false, 'a failed Task is never integrated')
  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), requirementHead,
    'the requirement branch is unchanged by a failed Task')
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget', 'repo-a')), true,
    'the failed task worktree is preserved')
  assert.equal(
    runGit(['branch', '--list', 'task/demo/01-build-widget'], requirement).trim().includes('task/demo/01-build-widget'),
    true,
    'the failed task branch is preserved',
  )

  const status = await callTool(ctx, agent, RUN_TOOL, { action: 'status' })
  assert.equal(status.isError, false, status.text)
  assert.equal(status.result.value.status, 'stopped')
  assert.equal(status.result.value.run.stopReason, 'task-failed')
  assert.equal(status.result.value.run.stopTaskId, 'demo/01')

  const ledger = await readFile(join(workspace, 'docs', 'notes', 'context.md'), 'utf8')
  assert.match(ledger, /- \*\*Origin\*\*: agent-inferred/)
  assert.match(ledger, /- \*\*Status\*\*: pending/)
  assert.match(ledger, /Task demo\/01: stopped at execution failed/)

  const rejectedAgain = await callTool(ctx, agent, RUN_TOOL, { action: 'issue', feature: 'demo' })
  assert.equal(rejectedAgain.isError, true, 'a Domain Lead never issues a run grant')
  assert.match(rejectedAgain.text, /Portfolio Controller/i)
  assert.match(rejectedAgain.text, /action "issue" is not allowed/i)
})

test('re-dispatches a blocked non-done Task once with a pre-authorized repair and completes it when the retry returns done', async () => {
  const provider = nextProvider('retry-success')
  const blocked = report({
    status: 'blocked',
    artifacts: [],
    verification: [],
    unresolved: ['A first attempt could not finish.'],
    continuation: 'The Task Packet boundary is unchanged; retry once.',
  })
  const worker = scriptedWorker({
    'demo/01': { reports: [blocked, report()] },
  })
  const repairPlan = runPlan('demo', '01', ['repo-a'], {
    repair: { reEnsureWorktrees: true },
  })
  const calls = registerAdapter(provider, scriptedMain({
    mainRunArgs: { action: 'start', plan: [repairPlan] },
    worker,
  }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-retry-success', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')

  await followupUser(agent, 'run this feature')

  assert.equal(calls.filter(call => String(call.sessionId) !== String(agent.id)).length, 2)
  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  assert.match(ticket, /^\*\*Reports:\*\* 1:blocked; 2:done; 3:done; 4:done$/m)
  assert.match(ticket, /^- \*\*Reference:\*\* integration:demo\/01$/m)
  assert.equal(await readFile(join(workspace, 'repo-a', 'src', 'task-01.ts'), 'utf8'), 'task demo/01 repo-a\n')
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget')), false)
  const ledger = await readFile(join(workspace, 'docs', 'notes', 'context.md'), 'utf8')
  assert.equal((ledger.match(/- \*\*Origin\*\*: agent-inferred/g) ?? []).length, 1,
    'only the final Task outcome is recorded, as pending agent-inferred')
})


test('requires one selected feature when several exist and never crosses features', async () => {
  const provider = nextProvider('features')
  const worker = scriptedWorker({})
  const calls = registerAdapter(provider, scriptedMain({ worker }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-features', ['repo-a'], provider)
  const alphaTicketPath = await writeTicket(workspace, 'alpha', '01-alpha.md', ticketBody('01', 'Alpha'))
  const betaTicketPath = await writeTicket(workspace, 'beta', '01-beta.md', ticketBody('01', 'Beta'))
  const betaBefore = await readFile(betaTicketPath, 'utf8')

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'alpha')

  const missing = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    grantId,
    plan: [runPlan('alpha', '01')],
  })
  assert.equal(missing.isError, true)
  assert.match(missing.text, /alpha|beta|select|feature/i)
  assert.equal(calls.filter(call => String(call.sessionId) !== String(agent.id)).length, 0)

  const crossed = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'alpha',
    grantId,
    plan: [runPlan('beta', '01')],
  })
  assert.equal(crossed.isError, true)
  assert.match(crossed.text, /outside feature|one feature/i)

  const started = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'alpha',
    grantId,
    plan: [runPlan('alpha', '01')],
  })
  assert.equal(started.isError, false, started.text)
  assert.equal(started.result.value.feature, 'alpha')
  assert.equal(started.result.value.status, 'completed')
  assert.equal(started.result.value.completedTaskIds.includes('alpha/01'), true)

  assert.match(await readFile(alphaTicketPath, 'utf8'), /^\*\*Execution:\*\* done$/m)
  assert.equal(await readFile(betaTicketPath, 'utf8'), betaBefore, 'the other feature is never touched')
  assert.equal(await pathExists(join(workspace, '.scratch', 'beta', 'worktrees')), false)
  assert.equal(calls.filter(call => String(call.sessionId) !== String(agent.id)).length, 1)
})

test('resumes safely by integrating a reviewed Task once and never launching a duplicate Worker', async () => {
  const provider = nextProvider('resume')
  const worker = scriptedWorker({})
  registerAdapter(provider, scriptedMain({ worker }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-resume', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  const requirement = join(workspace, 'repo-a')
  const plan = runPlan('demo', '01')

  const created = await callTool(ctx, agent, TASK_TOOL, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/01',
    repos: ['repo-a'],
  })
  assert.equal(created.isError, false, created.text)
  const dispatched = await callTool(ctx, agent, WORKER_TOOL, { feature: 'demo', ...plan })
  assert.equal(dispatched.isError, false, dispatched.text)
  assert.equal(dispatched.result.value.outcome, 'done')
  assert.match(await readFile(ticketPath, 'utf8'), /^\*\*Execution:\*\* review$/m)

  await followupUser(agent, 'run this feature')
  const firstGrantId = await issueGrant(agent, 'demo')
  const first = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId: firstGrantId,
    plan: [],
  })
  assert.equal(first.isError, false, first.text)
  assert.equal(first.result.value.status, 'completed')
  assert.equal(first.result.value.completedTaskIds.includes('demo/01'), true)
  assert.equal(await readFile(join(requirement, 'src', 'task-01.ts'), 'utf8'), 'task demo/01 repo-a\n')
  const headAfterFirst = runGit(['rev-parse', 'HEAD'], requirement).trim()
  const ticketAfterFirst = await readFile(ticketPath, 'utf8')
  assert.match(ticketAfterFirst, /^\*\*Execution:\*\* done$/m)

  await followupUser(agent, 'run this feature')
  const secondGrantId = await issueGrant(agent, 'demo')
  const second = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId: secondGrantId,
    plan: [],
  })
  assert.equal(second.isError, false, second.text)
  assert.equal(second.result.value.status, 'completed')
  assert.deepEqual(second.result.value.dispatchedTaskIds, [])
  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), headAfterFirst,
    'a second resume does not integrate or merge the Task again')
  assert.equal(await readFile(ticketPath, 'utf8'), ticketAfterFirst,
    'no duplicate integration or cleanup record is appended')
  const ledger = await readFile(join(workspace, 'docs', 'notes', 'context.md'), 'utf8')
  assert.equal((ledger.match(/Task demo\/01: integrated/g) ?? []).length, 1,
    'the Task result is recorded once')
})

test('stops without launching a duplicate when a Task already references a running Worker', async () => {
  const provider = nextProvider('running')
  const calls = registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-running', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  const forced = await callTool(ctx, agent, TASK_TOOL, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/01',
    state: 'running',
    worker: 'existing-worker-session',
  })
  assert.equal(forced.isError, false, forced.text)
  const before = await readFile(ticketPath, 'utf8')

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId,
    plan: [],
  })
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'stopped')
  assert.equal(result.result.value.stopReason, 'running-task')
  assert.match(result.result.value.stopMessage, /existing-worker-session|duplicate/i)
  assert.equal(await readFile(ticketPath, 'utf8'), before,
    'the running Task keeps its Worker/Session reference and is not re-dispatched')
  assert.equal(calls.filter(call => String(call.sessionId) !== String(agent.id)).length, 0)
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees')), false)
  assert.equal(await pathExists(join(workspace, 'docs', 'notes', 'context.md')), false)
})

test('a run stopped by another Task turns a still-review Task into blocked and need_you surfaces it', async () => {
  const provider = nextProvider('stop-review')
  registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-stop-review', ['repo-a'], provider)
  const reviewPath = await writeTicket(workspace, 'demo', '01-reviewed.md', `# 01: Done, waiting for Host integration

**What to build:** A Task whose Worker already reported done.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** review
**Worker:** none
**Reports:** 1:done
`)
  await writeTicket(workspace, 'demo', '02-running.md', ticketBody('02', 'Already running'))
  const forced = await callTool(ctx, agent, TASK_TOOL, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/02',
    state: 'running',
    worker: 'existing-worker-session',
  })
  assert.equal(forced.isError, false, forced.text)

  const before = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(before.isError, false, before.text)
  assert.deepEqual(before.result.value.tasks, [],
    'a review Task waiting for Host auto-integration is not a need_you person row')

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId,
    plan: [],
  })
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'stopped')
  assert.equal(result.result.value.stopReason, 'running-task')

  const ticket = await readFile(reviewPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* blocked$/m,
    'the Task left in review when the run stopped is blocked, never failed')
  assert.match(ticket, /^\*\*Worker:\*\* none$/m)
  assert.match(ticket, /^\*\*Reports:\*\* 1:done$/m, 'the Worker Report is preserved')
  assert.ok(result.result.value.warnings.some(line => /still in review/i.test(line)),
    'the run result names the converted Task')

  const after = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(after.isError, false, after.text)
  assert.deepEqual(after.result.value.tasks.map(task => task.id), ['demo/01'],
    'the blocked conversion enters need_you while the running Task stays out')
  assert.equal(after.result.value.tasks[0].execution, 'blocked')
  assert.equal(after.result.value.tasks[0].stage, 'person')
  assert.equal(after.result.value.tasks[0].waitsFor, 'blocked')
})

test('stops and preserves a needs-decision Task after the one pre-authorized repair retry', async () => {
  const provider = nextProvider('needs-decision')
  const decision = report({
    status: 'needs-decision',
    artifacts: [],
    verification: [],
    unresolved: ['A human must choose between two requirement interpretations.'],
    continuation: 'No scope was changed; the Worktree and branch are preserved for the human decision.',
  })
  registerAdapter(provider, scriptedMain({
    mainRunArgs: {
      action: 'start',
      plan: [runPlan('demo', '01', ['repo-a'], { repair: { reEnsureWorktrees: true } })],
    },
    worker: scriptedWorker({ 'demo/01': { reports: [decision, decision], commit: false } }),
  }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-needs-decision', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')

  await followupUser(agent, 'run this feature')

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* needs-decision$/m)
  assert.match(ticket, /^\*\*Reports:\*\* 1:needs-decision; 2:needs-decision$/m)
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget', 'repo-a')), true)
  const status = await callTool(ctx, agent, RUN_TOOL, { action: 'status' })
  assert.equal(status.result.value.run.stopReason, 'task-needs-decision')
  const ledger = await readFile(join(workspace, 'docs', 'notes', 'context.md'), 'utf8')
  assert.match(ledger, /- \*\*Origin\*\*: agent-inferred/)
  assert.match(ledger, /Task demo\/01: stopped at execution needs-decision/)
})

test('stops when no ready Task remains although unfinished Tasks exist', async () => {
  const provider = nextProvider('no-ready')
  registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-no-ready', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-first.md', ticketBody('01', 'First', '02'))
  await writeTicket(workspace, 'demo', '02-second.md', ticketBody('02', 'Second'))
  const setRunning = await callTool(ctx, agent, TASK_TOOL, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/02',
    state: 'running',
    worker: 'setup-worker',
  })
  assert.equal(setRunning.isError, false, setRunning.text)
  const setBlocked = await callTool(ctx, agent, TASK_TOOL, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/02',
    state: 'blocked',
  })
  assert.equal(setBlocked.isError, false, setBlocked.text)

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId,
    plan: [runPlan('demo', '01')],
  })
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'stopped')
  assert.equal(result.result.value.stopReason, 'no-progressable-work')
  assert.match(result.result.value.stopMessage, /No progressable work remains/u)
  assert.match(result.result.value.stopMessage, /demo\/01 \(pending\) is waiting for ticket demo\/02 \(blocked\)/u)
  assert.match(result.result.value.stopMessage, /demo\/02 \(blocked\) needs a person \(blocked\)/u)
  assert.deepEqual(result.result.value.dispatchedTaskIds, [])
  assert.equal(result.result.value.contextRecordIds.length, 0)
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees')), false)
  const listed = await callTool(ctx, agent, TASK_TOOL, { action: 'list', feature: 'demo' })
  assert.ok(listed.result.value.tasks.some(task => task.id === 'demo/02' && task.execution === 'blocked'))
})

test('a run stopped by a draft-only feature names the draft count and the finalise next step', async () => {
  const provider = nextProvider('no-ready-draft')
  registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-no-ready-draft', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-draft.md', `# 01: Draft widget

**What to build:** Build the widget only after the human approves it.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Do it after approval
`)

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId,
    plan: [runPlan('demo', '01')],
  })
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'stopped')
  assert.equal(result.result.value.stopReason, 'no-ready-tasks')
  assert.match(
    result.result.value.stopMessage,
    /There is 1 draft \(unfinalised\) Task\(s\): demo\/01 \(draft\)\./,
    'the stop message names the draft count and ticket',
  )
  assert.match(
    result.result.value.stopMessage,
    /superagent_task action set_execution and state pending/,
    'the stop message names the next step that finalises the draft',
  )
  assert.doesNotMatch(result.result.value.stopMessage, /unfinished Tasks exist/,
    'a draft is not reported as an unfinished Task')
  assert.deepEqual(result.result.value.dispatchedTaskIds, [])

  const status = await callTool(ctx, agent, RUN_TOOL, { action: 'status', feature: 'demo' })
  assert.equal(status.isError, false, status.text)
  assert.match(
    status.result.value.message,
    /0 unfinished Task\(s\)\./,
    'the draft never counts as an unfinished Task',
  )
  assert.match(
    status.result.value.message,
    /1 draft \(unfinalised\) Task\(s\): demo\/01; a draft is outside the current Task set/,
    'the run status reports the draft separately',
  )
})

test('a bounded repair adds the missing confirmed fact to the retried Task Packet without widening scope', async () => {
  const provider = nextProvider('repair-fact')
  const packets = []
  const worker = scriptedWorker({
    'demo/01': {
      reports: [
        report({
          status: 'blocked',
          artifacts: [],
          verification: [],
          unresolved: ['The confirmed color fact was not in the Task Packet.'],
          continuation: 'Add the existing confirmed Context fact within the same scope, then retry once.',
        }),
        report(),
      ],
      onStart(info) {
        packets.push({ attempt: info.attempt, text: info.text })
      },
    },
  })
  const calls = registerAdapter(provider, scriptedMain({ worker }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-repair-fact', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  const factId = 'ctx-run-repair-fact'
  const factStatement = 'Use the confirmed blue color for the header widget.'
  const fact = await callTool(ctx, agent, CONTEXT_TOOL, {
    id: factId,
    date: '2026-12-16',
    author: 'user',
    origin: 'human-confirmed',
    status: 'confirmed',
    scope: [{ kind: 'repo', value: 'repo-a' }],
    statement: factStatement,
  })
  assert.equal(fact.isError, false, fact.text)

  const plan = runPlan('demo', '01', ['repo-a'], {
    repair: { facts: [{ id: factId }], reEnsureWorktrees: true },
  })
  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId,
    plan: [plan],
  })
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'completed')

  const workerCalls = calls.filter(call => String(call.sessionId) !== String(agent.id))
  assert.equal(workerCalls.length, 2, 'the blocked Task gets exactly one bounded repair retry')
  assert.equal(packets.length, 2)
  assert.equal(packets[0].attempt, 1)
  assert.equal(packets[0].text.includes(factId), false, 'the initial Task Packet omits the missing confirmed fact')
  assert.equal(packets[0].text.includes(factStatement), false)
  assert.equal(packets[1].attempt, 2)
  assert.ok(packets[1].text.includes(factId), 'the retried Task Packet contains the added confirmed fact')
  assert.equal(packets[1].text.includes(factStatement), false, 'the Task Packet references facts.md instead of copying the fact statement')
  const repairedFacts = await readFile(
    join(workspace, '.scratch', 'demo', 'context', '01', 'facts.md'),
    'utf8',
  )
  assert.ok(repairedFacts.includes(factStatement), 'the repaired context subset carries the confirmed fact statement')
  assert.ok(packets[1].text.includes(join(workspace, '.scratch', 'demo', 'context', '01', 'facts.md')),
    'the retried Task Packet points at the facts file')
  for (const heading of ['Task contract', 'Assigned resources', 'Permissions and tools', 'Delivery contract']) {
    assert.equal(
      markdownSection(packets[1].text, heading),
      markdownSection(packets[0].text, heading),
      `${heading} is identical on the repaired retry (no scope, acceptance, permission, or resource widening)`,
    )
  }
  const secondLog = JSON.stringify((await ctx.sessionQuery.readSession(workerCalls[1].sessionId)).events)
  assert.ok(secondLog.includes(factId), 'the real Worker Session log records the repaired Task Packet')

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  assert.match(ticket, /^\*\*Reports:\*\* 1:blocked; 2:done; 3:done; 4:done$/m)
  assert.equal(
    await readFile(join(workspace, 'repo-a', 'src', 'task-01.ts'), 'utf8'),
    'task demo/01 repo-a\n',
  )
})

test('stops without an automatic retry when no bounded repair is pre-authorized', async () => {
  const provider = nextProvider('no-repair')
  const worker = scriptedWorker({
    'demo/01': {
      reports: [
        report({
          status: 'blocked',
          artifacts: [],
          verification: [],
          unresolved: ['A confirmed fact is missing from the Task Packet.'],
          continuation: 'Needs a bounded repair; without it the scene must be preserved.',
        }),
        report(),
      ],
    },
  })
  const calls = registerAdapter(provider, scriptedMain({ worker }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-no-repair', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  const requirement = join(workspace, 'repo-a')
  const requirementHead = runGit(['rev-parse', 'HEAD'], requirement).trim()

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId,
    plan: [runPlan('demo', '01')],
  })
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'stopped')
  assert.equal(result.result.value.stopReason, 'task-blocked')
  assert.match(result.result.value.stopMessage, /no pre-authorized bounded repair/i)

  const workerCalls = calls.filter(call => String(call.sessionId) !== String(agent.id))
  assert.equal(workerCalls.length, 1, 'no blind identical retry is launched without a pre-authorized repair')
  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* blocked$/m)
  assert.match(ticket, /^\*\*Worker:\*\* none$/m)
  assert.match(ticket, /^\*\*Reports:\*\* 1:blocked$/m)
  assert.equal(ticket.includes('integration:'), false)
  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), requirementHead)
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget', 'repo-a')), true)
  assert.equal(
    runGit(['branch', '--list', 'task/demo/01-build-widget'], requirement).trim().includes('task/demo/01-build-widget'),
    true,
  )
  const ledger = await readFile(join(workspace, 'docs', 'notes', 'context.md'), 'utf8')
  assert.match(ledger, /Task demo\/01: stopped at execution blocked/)
  assert.match(ledger, /no pre-authorized bounded repair/)
})

test('a blocked Ticket no longer stops the run: independent work keeps dispatching and dependents wait', async () => {
  const provider = nextProvider('blocked-continues')
  const gates = Object.fromEntries(['01', '02', '03', '04'].map(number => [
    `demo/${number}`,
    deferred(),
  ]))
  const starts = []
  let ticket01Path
  let ticket01When04Started
  const worker = scriptedWorker(Object.fromEntries(['01', '02', '03', '04'].map(number => {
    const taskId = `demo/${number}`
    return [taskId, {
      gates: [gates[taskId].promise],
      onStart() {
        starts.push(taskId)
        if (taskId === 'demo/04' && ticket01Path !== undefined) {
          // The dispatch of the independent Task must happen after the blocked
          // Ticket's state is already persisted, not only after it settles.
          ticket01When04Started = readFileSync(ticket01Path, 'utf8')
        }
      },
      ...(number === '01'
        ? {
            reports: [report({
              status: 'blocked',
              artifacts: [],
              verification: [],
              unresolved: ['The header API is missing.'],
              continuation: 'Stop this Ticket; a person must add the API before it can continue.',
            })],
          }
        : {}),
    }]
  })))
  registerAdapter(provider, scriptedMain({
    mainRunArgs: { action: 'start', plan: ['01', '02', '03', '04', '05'].map(number => runPlan('demo', number)) },
    worker,
  }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-blocked-continues', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-blocked.md', ticketBody('01', 'Blocked'))
  await writeTicket(workspace, 'demo', '02-independent.md', ticketBody('02', 'Independent'))
  await writeTicket(workspace, 'demo', '03-third.md', ticketBody('03', 'Third'))
  await writeTicket(workspace, 'demo', '04-fourth.md', ticketBody('04', 'Fourth'))
  await writeTicket(workspace, 'demo', '05-dependent.md', ticketBody('05', 'Dependent', '01'))
  ticket01Path = join(workspace, '.scratch', 'demo', 'issues', '01-blocked.md')

  agent.followup({
    id: 'blocked-continues-user',
    role: 'user',
    content: [{ type: 'text', text: 'run this feature' }],
    source: { kind: 'user' },
  })
  const idle = agent.whenIdle()

  await waitFor(() => starts.length === 3, 'the first three Worker dispatches')
  assert.deepEqual([...starts].sort(), ['demo/01', 'demo/02', 'demo/03'],
    'the first three ready Tasks were dispatched under the default concurrency')
  gates['demo/01'].resolve()
  await waitFor(() => starts.includes('demo/04'), 'the independent Task after the blocked Ticket settled')
  assert.match(ticket01When04Started ?? '', /^\*\*Execution:\*\* blocked$/m,
    'the blocked Ticket was already persisted when the independent Task was dispatched')
  gates['demo/02'].resolve()
  gates['demo/03'].resolve()
  gates['demo/04'].resolve()
  await idle

  assert.equal(new Set(starts).size, 4, 'the blocked Ticket did not cancel the run for the others')
  assert.equal(starts.includes('demo/05'), false, 'a Ticket depending on the blocked one is never dispatched')
  const readTicket = async name => await readFile(join(workspace, '.scratch', 'demo', 'issues', name), 'utf8')
  assert.match(await readTicket('01-blocked.md'), /^\*\*Execution:\*\* blocked$/m)
  for (const name of ['02-independent.md', '03-third.md', '04-fourth.md']) {
    assert.match(await readTicket(name), /^\*\*Execution:\*\* done$/m, `${name} was integrated`)
  }
  assert.match(await readTicket('05-dependent.md'), /^\*\*Execution:\*\* pending$/m)

  const listed = await callTool(ctx, agent, TASK_TOOL, { action: 'list', feature: 'demo' })
  const dependent = listed.result.value.tasks.find(task => task.id === 'demo/05')
  assert.equal(dependent?.stage, 'waiting', 'the dependent Ticket is waiting, never a person row')
  assert.deepEqual(dependent?.waitingOn, { kind: 'ticket', ref: 'demo/01' })
  assert.equal(dependent?.eligibility, 'waiting')
  assert.equal(dependent?.ready, false)

  const needYou = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  assert.equal(needYou.result.value.tasks.find(row => row.id === 'demo/01')?.waitsFor, 'blocked',
    'the blocked Ticket enters need_you')
  assert.equal(needYou.result.value.tasks.some(row => row.id === 'demo/05'), false,
    'a waiting Ticket never enters need_you')

  const status = await callTool(ctx, agent, RUN_TOOL, { action: 'status' })
  assert.equal(status.isError, false, status.text)
  assert.equal(status.result.value.run?.status, 'stopped')
  assert.equal(status.result.value.run?.stopReason, 'no-progressable-work')
  assert.match(status.result.value.run?.stopMessage ?? '', /No progressable work remains/u)
  assert.match(status.result.value.run?.stopMessage ?? '', /demo\/01 \(blocked\) needs a person \(blocked\)/u)
  assert.match(
    status.result.value.run?.stopMessage ?? '',
    /demo\/05 \(pending\) is waiting for ticket demo\/01 \(blocked\)/u,
    'the stop reports every unfinished Ticket and its own reason at once',
  )
})

test('needs-decision and failed Tickets follow the same continued-dispatch rule', async () => {
  const provider = nextProvider('blocked-continues-person')
  const gates = Object.fromEntries(['03', '05'].map(number => [`demo/${number}`, deferred()]))
  const starts = []
  let personStateWhen05Started
  const worker = scriptedWorker({
    'demo/01': {
      onStart() {
        starts.push('demo/01')
      },
      reports: [report({
        status: 'needs-decision',
        artifacts: [],
        verification: [],
        unresolved: ['A human must choose the header color.'],
        continuation: 'Stop this Ticket; the person decides before it continues.',
      })],
    },
    'demo/02': {
      onStart() {
        starts.push('demo/02')
      },
      reports: [report({
        status: 'failed',
        artifacts: [],
        verification: [],
        unresolved: ['The header test cannot pass with the current API.'],
        continuation: 'Stop this Ticket; a person must fix the failure.',
      })],
    },
    'demo/03': {
      gates: [gates['demo/03'].promise],
      onStart() {
        starts.push('demo/03')
      },
    },
    'demo/05': {
      gates: [gates['demo/05'].promise],
      onStart() {
        starts.push('demo/05')
        personStateWhen05Started = {
          one: readFileSync(join(workspace, '.scratch', 'demo', 'issues', '01-decision.md'), 'utf8'),
          two: readFileSync(join(workspace, '.scratch', 'demo', 'issues', '02-failed.md'), 'utf8'),
        }
      },
    },
  })
  registerAdapter(provider, scriptedMain({
    mainRunArgs: { action: 'start', plan: ['01', '02', '03', '04', '05'].map(number => runPlan('demo', number)) },
    worker,
  }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-person-continues', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-decision.md', ticketBody('01', 'Decision'))
  await writeTicket(workspace, 'demo', '02-failed.md', ticketBody('02', 'Failed'))
  await writeTicket(workspace, 'demo', '03-third.md', ticketBody('03', 'Third'))
  await writeTicket(workspace, 'demo', '04-dependent.md', ticketBody('04', 'Dependent', '01'))
  await writeTicket(workspace, 'demo', '05-fifth.md', ticketBody('05', 'Fifth'))

  agent.followup({
    id: 'person-continues-user',
    role: 'user',
    content: [{ type: 'text', text: 'run this feature' }],
    source: { kind: 'user' },
  })
  const idle = agent.whenIdle()

  await waitFor(() => starts.includes('demo/05'), 'the independent Task after the person Tickets settled')
  assert.match(personStateWhen05Started?.one ?? '', /^\*\*Execution:\*\* needs-decision$/m)
  assert.match(personStateWhen05Started?.two ?? '', /^\*\*Execution:\*\* failed$/m)
  gates['demo/03'].resolve()
  gates['demo/05'].resolve()
  await idle

  assert.equal(new Set(starts).size, 4, 'both person Tickets left the independent work running')
  assert.equal(starts.includes('demo/04'), false, 'the dependent Ticket is not dispatched')
  const readTicket = async name => await readFile(join(workspace, '.scratch', 'demo', 'issues', name), 'utf8')
  assert.match(await readTicket('01-decision.md'), /^\*\*Execution:\*\* needs-decision$/m)
  assert.match(await readTicket('02-failed.md'), /^\*\*Execution:\*\* failed$/m)
  for (const name of ['03-third.md', '05-fifth.md']) {
    assert.match(await readTicket(name), /^\*\*Execution:\*\* done$/m, `${name} was integrated`)
  }
  assert.match(await readTicket('04-dependent.md'), /^\*\*Execution:\*\* pending$/m)

  const needYou = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(needYou.result.value.tasks.find(row => row.id === 'demo/01')?.waitsFor, 'answer')
  assert.equal(needYou.result.value.tasks.find(row => row.id === 'demo/02')?.waitsFor, 'blocked')
  assert.equal(needYou.result.value.tasks.some(row => row.id === 'demo/04'), false)

  const status = await callTool(ctx, agent, RUN_TOOL, { action: 'status' })
  assert.equal(status.result.value.run?.status, 'stopped')
  assert.equal(status.result.value.run?.stopReason, 'no-progressable-work')
  const stopMessage = status.result.value.run?.stopMessage ?? ''
  assert.match(stopMessage, /demo\/01 \(needs-decision\) needs a person to answer/u)
  assert.match(stopMessage, /demo\/02 \(failed\) needs a person \(blocked\)/u)
  assert.match(stopMessage, /demo\/04 \(pending\) is waiting for ticket demo\/01 \(needs-decision\)/u)
})

test('rejects repair inputs that would widen scope, acceptance, permissions, or write boundaries', async () => {
  const provider = nextProvider('repair-widen')
  const calls = registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-repair-widen', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  const ticketBefore = await readFile(ticketPath, 'utf8')
  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const base = runPlan('demo', '01')
  const forbidden = {
    acceptance: ['WIDENED ACCEPTANCE'],
    permissions: { ...base.permissions, readBoundary: ['WIDENED READ BOUNDARY'] },
    repos: [{ ...base.repos[0], writablePaths: ['src/**'] }],
    readOnly: true,
    nonGoals: ['WIDENED NON-GOAL'],
    writeBoundary: ['WIDENED WRITE BOUNDARY'],
  }
  for (const [key, value] of Object.entries(forbidden)) {
    const rejected = await callTool(ctx, agent, RUN_TOOL, {
      action: 'start',
      feature: 'demo',
      grantId,
      plan: [{ ...base, repair: { [key]: value } }],
    })
    assert.equal(rejected.isError, true, `repair.${key} must be rejected`)
    assert.match(rejected.text, /repair|additional|unexpected|invalid|plan/i)
  }
  assert.equal(calls.filter(call => String(call.sessionId) !== String(agent.id)).length, 0)
  assert.equal(await readFile(ticketPath, 'utf8'), ticketBefore)
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees')), false)

  const valid = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId,
    plan: [base],
  })
  assert.equal(valid.isError, false, valid.text)
  assert.equal(valid.result.value.status, 'completed')
})

test('stops and preserves the scene when a repair references an unconfirmed Context fact', async () => {
  const provider = nextProvider('repair-unconfirmed')
  const calls = registerAdapter(provider, scriptedMain({
    worker: scriptedWorker({
      'demo/01': {
        reports: [
          report({
            status: 'blocked',
            artifacts: [],
            verification: [],
            unresolved: ['A proposed color fact is not confirmed.'],
            continuation: 'The repair would need a human-confirmed fact.',
          }),
          report(),
        ],
      },
    }),
  }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-repair-unconfirmed', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  const pendingId = 'ctx-run-pending-fact'
  const pending = await callTool(ctx, agent, CONTEXT_TOOL, {
    id: pendingId,
    date: '2026-12-16',
    author: 'agent',
    origin: 'agent-inferred',
    status: 'pending',
    scope: [{ kind: 'repo', value: 'repo-a' }],
    statement: 'A proposed but unconfirmed color for the header widget.',
  })
  assert.equal(pending.isError, false, pending.text)

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId,
    plan: [runPlan('demo', '01', ['repo-a'], {
      repair: { facts: [{ id: pendingId }] },
    })],
  })
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'stopped')
  assert.equal(result.result.value.stopReason, 'repair-failed')
  assert.match(result.result.value.stopMessage, /repair|authorit|confirmed|fact/i)

  const workerCalls = calls.filter(call => String(call.sessionId) !== String(agent.id))
  assert.equal(workerCalls.length, 1, 'an unauthorized repair never launches a retry Worker')
  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* blocked$/m)
  assert.match(ticket, /^\*\*Reports:\*\* 1:blocked$/m)
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget', 'repo-a')), true)
  assert.equal(await pathExists(join(workspace, 'repo-a', 'src', 'task-01.ts')), false)
  const ledger = await readFile(join(workspace, 'docs', 'notes', 'context.md'), 'utf8')
  assert.match(ledger, /pre-authorized bounded repair could not be applied/)
  assert.match(ledger, /- \*\*Origin\*\*: agent-inferred/)
  assert.match(ledger, /- \*\*Status\*\*: pending/)
})

test('refuses recovery and overlapping starts while a live run is active, without duplicate Worker or Report', async () => {
  const provider = nextProvider('activity')
  const gate = deferred()
  const starts = []
  const worker = scriptedWorker({
    'demo/01': {
      gates: [gate.promise],
      onStart(info) {
        starts.push(info.taskId)
      },
    },
  })
  const calls = registerAdapter(provider, scriptedMain({ worker }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-activity', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  const plan = runPlan('demo', '01')

  await followupUser(agent, 'run this feature')
  const firstGrantId = await issueGrant(agent, 'demo')
  const first = callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId: firstGrantId,
    plan: [plan],
  })
  await waitFor(() => starts.length === 1, 'the live Worker')
  const runningTicket = await readFile(ticketPath, 'utf8')
  assert.match(runningTicket, /^\*\*Execution:\*\* running$/m)
  assert.match(runningTicket, /^\*\*Worker:\*\* (?!none)[^\n]+$/m)

  const recovered = await callTool(ctx, agent, RECOVER_TOOL, { feature: 'demo' })
  assert.equal(recovered.isError, true, 'recovery is refused while a live run is active')
  assert.match(recovered.text, /active|busy|in progress|wait/i)
  assert.equal(await readFile(ticketPath, 'utf8'), runningTicket,
    'recovery cannot reclassify the running Task while its Worker is live')

  await followupUser(agent, 'run this feature')
  const duplicate = await callTool(ctx, agent, RUN_TOOL, { action: 'issue', feature: 'demo' })
  assert.equal(duplicate.isError, true, 'the provisioned test orchestrator cannot issue another grant')
  assert.match(duplicate.text, /Portfolio Controller/i)
  const overlapping = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId: firstGrantId,
    plan: [plan],
  })
  assert.equal(overlapping.isError, true, 'an overlapping start is refused for the same Workspace')
  assert.match(overlapping.text, /active|in progress|busy|already/i)
  assert.equal(starts.length, 1, 'the overlapping start launches no duplicate Worker')
  assert.equal(await readFile(ticketPath, 'utf8'), runningTicket)

  gate.resolve()
  const firstResult = await first
  assert.equal(firstResult.isError, false, firstResult.text)
  assert.equal(firstResult.result.value.status, 'completed')
  const workerCalls = calls.filter(call => String(call.sessionId) !== String(agent.id))
  assert.equal(workerCalls.length, 1, 'exactly one Worker was launched for the Task')
  const ticketAfter = await readFile(ticketPath, 'utf8')
  assert.match(ticketAfter, /^\*\*Execution:\*\* done$/m)
  assert.match(ticketAfter, /^\*\*Reports:\*\* 1:done; 2:done; 3:done$/m)
  assert.equal((ticketAfter.match(/^### Execution /gmu) ?? []).length, 3,
    'one Worker Report, one integration record and one overall review record; the refused recovery appended nothing')
  assert.equal(starts.length, 1)

  const later = await callTool(ctx, agent, RECOVER_TOOL, { feature: 'demo' })
  assert.equal(later.isError, false, later.text)
  assert.deepEqual(later.result.value.runningTaskIds, [])
  assert.equal(later.result.value.tasks.length, 0)
  assert.ok(later.result.value.skipped.some(entry => entry.taskId === 'demo/01' && entry.execution === 'done'))
  assert.equal(await readFile(ticketPath, 'utf8'), ticketAfter)
})

test('a dirty requirement worktree names the dirty paths in the run stopMessage and the need_you row', async () => {
  const provider = nextProvider('dirty-dispatch')
  const calls = registerAdapter(provider, scriptedMain({ worker: scriptedWorker({}) }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-dirty-dispatch', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  const ticketBefore = await readFile(ticketPath, 'utf8')
  const requirement = join(workspace, 'repo-a')
  await writeFile(join(requirement, 'README.md'), 'edited by the Domain Lead\n', 'utf8')
  await writeFile(join(requirement, 'notes.txt'), 'untracked work\n', 'utf8')

  await followupUser(agent, 'run this feature')
  const grantId = await issueGrant(agent, 'demo')
  const result = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId,
    plan: [runPlan('demo', '01')],
  })

  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'stopped')
  assert.equal(result.result.value.stopReason, 'dispatch-failed')
  const stopMessage = result.result.value.stopMessage
  assert.match(stopMessage, /not clean/i)
  assert.match(stopMessage, /README\.md/)
  assert.match(stopMessage, /notes\.txt/)
  assert.match(stopMessage, /uncommitted modifications/i)
  assert.match(stopMessage, /untracked files/i)
  assert.match(stopMessage, /Domain Lead/i)
  assert.match(result.result.value.message, /README\.md/)

  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees')), false,
    'no task worktree is created from a dirty requirement worktree')
  assert.equal(await readFile(ticketPath, 'utf8'), ticketBefore,
    'the refused dispatch does not change the ticket')
  assert.equal(calls.filter(call => String(call.sessionId) !== String(agent.id)).length, 0,
    'no Worker is dispatched for the refused worktree')
  assert.match(runGit(['status', '--porcelain'], requirement), /README\.md/)
  assert.equal(await readFile(join(requirement, 'README.md'), 'utf8'), 'edited by the Domain Lead\n',
    'the dirty file is left untouched; nothing is committed or reset')

  const needYou = await callTool(ctx, agent, TASK_TOOL, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  const row = needYou.result.value.tasks.find(task => task.id === 'run-dispatch-failed:demo')
  assert.ok(row, `need_you carries the dispatch failure: ${needYou.text}`)
  assert.equal(row.stage, 'person')
  assert.equal(row.waitsFor, 'blocked')
  assert.equal(row.execution, 'failed')
  assert.match(row.title, /README\.md/)
  assert.match(needYou.text, /notes\.txt/)
})

test('dispatch no longer holds an overlapping ready ticket: overlapping and disjoint tickets run in parallel', async () => {
  const provider = nextProvider('write-scope')
  const gates = Object.fromEntries(['01', '02', '03'].map(number => [
    `demo/${number}`,
    deferred(),
  ]))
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
  const plan = ['01', '02', '03'].map(number => runPlan('demo', number))
  registerAdapter(provider, scriptedMain({
    mainRunArgs: { action: 'start', plan },
    worker,
  }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-write-scope', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-first.md', `${ticketBody('01', 'First')}\n**写范围：** \`src/task-01.ts\`\n`)
  await writeTicket(workspace, 'demo', '02-second.md', `${ticketBody('02', 'Second')}\n**写范围：** \`src/task-01.ts\`\n`)
  await writeTicket(workspace, 'demo', '03-third.md', `${ticketBody('03', 'Third')}\n**写范围：** \`src/task-03.ts\`\n`)

  // Readiness is derived from the ticket files before dispatch: the two
  // tickets sharing src/task-01.ts are both on the ready frontier.
  const before = await callTool(ctx, agent, TASK_TOOL, { action: 'readiness', feature: 'demo' })
  assert.equal(before.isError, false, before.text)
  assert.deepEqual([...before.result.value.ready].sort(), ['demo/01', 'demo/02', 'demo/03'],
    'overlapping write scopes do not remove a ticket from the ready frontier')

  agent.followup({
    id: 'write-scope-user',
    role: 'user',
    content: [{ type: 'text', text: 'run this feature' }],
    source: { kind: 'user' },
  })
  const idle = agent.whenIdle()

  await waitFor(() => starts.length === 3, 'all three Workers under the default concurrency')
  assert.deepEqual([...starts].sort(), ['demo/01', 'demo/02', 'demo/03'],
    'the same-round gate no longer skips the overlapping ticket: all three dispatch')
  assert.equal(maxActive, 3, 'write-scope overlap adds no scheduling block')

  gates['demo/01'].resolve()
  gates['demo/02'].resolve()
  gates['demo/03'].resolve()
  await idle

  const readTicket = async name => await readFile(join(workspace, '.scratch', 'demo', 'issues', name), 'utf8')
  for (const name of ['01-first.md', '02-second.md', '03-third.md']) {
    assert.match(await readTicket(name), /^\*\*Execution:\*\* done$/m, `${name} completed`)
  }
})

test('worker.timeoutMs stops the run with worker-timeout, blocks the Ticket and never re-dispatches the Worker', async () => {
  const otherHost = await openRealHost({
    extraPatch: `- id: subagent
  config:
    maxDepth: 2
`,
  })
  const ownHandles = []
  const ownDisposers = []
  try {
    const otherCtx = otherHost.ctx
    const otherPlugin = await import(pathToFileURL(join(otherHost.workspace, 'lib', 'index.js')).href)
    await otherCtx.plugin(otherPlugin, otherPlugin.Config({ worker: { timeoutMs: 300 } }))

    const provider = 'run-worker-timeout'
    let modelCalls = 0
    class StalledWorkerAdapter extends LlmAdapter {
      async *stream(options) {
        assert.ok(parseWorkerPrompt(options).taskId,
          'only the Worker is expected to call the model in this test')
        modelCalls += 1
        await new Promise(resolve => {
          if (options.signal?.aborted) {
            resolve()
            return
          }
          options.signal?.addEventListener('abort', resolve, { once: true })
        })
      }
    }
    ownDisposers.push(otherCtx.llm.registerAdapter([provider], new StalledWorkerAdapter()))

    const base = await mkdtemp(join(otherHost.home, 'run-worker-timeout-'))
    const workspace = join(base, 'workspace')
    await createWorkbenchWorkspace(workspace, {
      title: 'run worker timeout workbench',
      repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: 'feature/run-worker-timeout-0' }],
    })
    const handle = await otherCtx.agents.create({
      sessionId: 'run-worker-timeout-main',
      meta: { cwd: base },
      agentOptions: { provider, model: 'fake-model' },
    })
    ownHandles.push(handle)
    const agent = handle.agent
    const entered = await callTool(otherCtx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
    assert.equal(entered.isError, false, entered.text)
    const root = await realpath(workspace)
    const ticketPath = await writeTicket(root, 'demo', '01-build-widget.md', defaultTicket)
    const plan = runPlan('demo', '01')

    const started = []
    const releaseStarted = otherCtx.on('subagent/start', info => { started.push(info) }, { global: true })
    let result
    try {
      await enableTestOrchestratorRole(agent)
      const provisioned = await provisionTestOrchestrator(agent, 'demo', [plan])
      result = await callTool(otherCtx, agent, RUN_TOOL, {
        action: 'start',
        feature: 'demo',
        grantId: provisioned.grantId,
        plan: [plan],
      })
    } finally {
      releaseStarted()
    }

    assert.equal(result.isError, false, result.text)
    const value = result.result.value
    assert.equal(value.status, 'stopped')
    assert.equal(value.stopReason, 'worker-timeout')
    assert.equal(value.stopTaskId, 'demo/01')
    assert.match(value.stopMessage, /worker-timeout/u)
    assert.match(value.stopMessage, /timed out after \d+ms/u)
    assert.match(value.stopMessage, /last progress:/u)
    assert.deepEqual(value.dispatchedTaskIds, ['demo/01'])
    assert.deepEqual(value.completedTaskIds, [], 'a timed-out Task is never reported as integrated')
    assert.deepEqual(value.stoppedTaskIds, ['demo/01'])
    assert.equal(value.warnings.some(warning => /worker-timeout/u.test(warning)), true)

    const taskResult = value.tasks.find(candidate => candidate.taskId === 'demo/01')
    assert.equal(taskResult?.outcome, 'worker-timeout')
    assert.equal(taskResult?.execution, 'blocked')
    assert.equal(taskResult?.attempts, 1, 'the timed-out Worker is never retried')
    assert.match(taskResult?.message ?? '', /timed out after \d+ms/u)
    assert.match(taskResult?.message ?? '', /last progress:/u)

    const ticket = await readFile(ticketPath, 'utf8')
    assert.match(ticket, /^\*\*Execution:\*\* blocked$/m)
    assert.match(ticket, /^\*\*Worker:\*\* none$/m)
    assert.match(ticket, /^\*\*Reports:\*\* 1:blocked$/m)
    assert.equal((ticket.match(/^### Execution \d+$/gmu) ?? []).length, 1,
      'exactly one blocked execution entry was recorded')
    assert.match(ticket, /^- \*\*Summary:\*\* .*worker-timeout/mu)
    assert.match(ticket, /^- \*\*Summary:\*\* .*timed out after \d+ms/mu)
    assert.match(ticket, /^- \*\*Summary:\*\* .*last progress:/mu)
    assert.match(ticket, /^- \*\*Needs:\*\* blocked$/m)
    assert.equal(/^\*\*Execution:\*\* (?:review|done|failed)$/mu.test(ticket), false)
    assert.equal(/^- \*\*Status:\*\* (?:done|failed)$/mu.test(ticket), false)

    const status = await callTool(otherCtx, agent, RUN_TOOL, { action: 'status', feature: 'demo' })
    assert.equal(status.isError, false, status.text)
    assert.equal(status.result.value.run?.status, 'stopped')
    assert.equal(status.result.value.run?.stopReason, 'worker-timeout')
    assert.match(status.result.value.run?.stopMessage ?? '', /worker-timeout/u)
    assert.deepEqual(status.result.value.running, [])
    assert.deepEqual(status.result.value.unfinished, ['demo/01'])

    assert.equal(started.length, 1, 'the Host published exactly one Worker for the timed-out Task')
    assert.equal(modelCalls, 1, 'the stalled Worker made one model call and was cancelled by the watchdog')
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(started.length, 1, 'the Host never automatically re-dispatches the timed-out Worker')
    assert.equal(modelCalls, 1, 'no second Worker model call was made')
  } finally {
    for (const dispose of ownDisposers.reverse()) {
      try {
        dispose()
      } catch {
        // The Host may already have disposed the registration.
      }
    }
    for (const ownHandle of ownHandles.reverse()) {
      try {
        await ownHandle.dispose()
      } catch {
        // The Host may already have disposed the handle.
      }
    }
    await otherHost.close()
  }
})

test('a worker-timeout run stops instead of waiting for an unclaimed new-ticket worktree request, frees its lease and lets the next run start', async () => {
  const otherHost = await openRealHost({
    extraPatch: `- id: subagent
  config:
    maxDepth: 2
`,
  })
  const ownHandles = []
  const ownDisposers = []
  let queueModule
  let originalClaimNext
  let stopStarted
  try {
    const otherCtx = otherHost.ctx
    const otherPlugin = await import(pathToFileURL(join(otherHost.workspace, 'lib', 'index.js')).href)
    await otherCtx.plugin(otherPlugin, otherPlugin.Config({
      worker: { timeoutMs: 1200 },
      run: { heartbeatIntervalMs: 100 },
    }))
    queueModule = await import(pathToFileURL(join(otherHost.workspace, 'lib', 'integration-queue.js')).href)
    const runModule = await import(pathToFileURL(join(otherHost.workspace, 'lib', 'workspace-run.js')).href)

    const provider = `run-timeout-unclaimed-${Date.now()}`
    let stalledCalls = 0
    const workerB = scriptedWorker({ 'demo/02': {} })
    class MixedAdapter extends LlmAdapter {
      async *stream(options) {
        if (options.purpose === 'session-title') { yield* emitText('title'); return }
        const info = parseWorkerPrompt(options)
        if (info.taskId === 'demo/01') {
          stalledCalls += 1
          await new Promise((resolve) => {
            if (options.signal?.aborted) { resolve(); return }
            options.signal?.addEventListener('abort', resolve, { once: true })
          })
          return
        }
        if (info.taskId === 'demo/02') { yield* workerB(options); return }
        yield* emitText('acknowledged')
      }
    }
    ownDisposers.push(otherCtx.llm.registerAdapter([provider], new MixedAdapter()))

    const base = await mkdtemp(join(otherHost.home, 'run-timeout-unclaimed-'))
    const workspace = join(base, 'workspace')
    await createWorkbenchWorkspace(workspace, {
      title: 'run timeout unclaimed worktree workbench',
      repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: 'feature/run-timeout-unclaimed-0' }],
    })
    const root = await realpath(workspace)
    const handle = await otherCtx.agents.create({
      sessionId: 'run-timeout-unclaimed-main',
      meta: { cwd: base },
      agentOptions: { provider, model: 'fake-model' },
    })
    ownHandles.push(handle)
    const agent = handle.agent
    const entered = await callTool(otherCtx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
    assert.equal(entered.isError, false, entered.text)

    const ticketPath = await writeTicket(root, 'demo', '01-build-widget.md', defaultTicket)
    const ticketBPath = join(root, '.scratch', 'demo', 'issues', '02-second-widget.md')
    const ticketB = `# 02: Second widget

**What to build:** Build the second widget.

**Blocked by:** None (can start immediately)

**Docs domain:** runs

**Status:** ready-for-agent

**Execution:** pending

**写范围：** \`src/task-02.ts\`

## 验收

- [ ] The second widget is built.
`
    const planA = runPlan('demo', '01')
    const runKey = runModule.workspaceRunStateKey(root, 'demo')
    const queueStore = new queueModule.IntegrationQueueStore()
    const readQueue = async () => (await queueStore.read()).workspaces[root]?.requests ?? []
    const readRunRecord = async () => (await new runModule.WorkspaceRunStore().read())

    // Inject one lost integration-lane pump: the claim of the new ticket's
    // queued worktree request throws before it is persisted as running, so the
    // request stays `queued` with `attempts: 0` (the exact loss-of-pump state).
    let claimErrors = 0
    originalClaimNext = queueModule.IntegrationQueue.prototype.claimNext
    queueModule.IntegrationQueue.prototype.claimNext = async function (rootArg, lane) {
      if (lane === 'integration') {
        const snapshot = await this.store.read()
        const target = (snapshot.workspaces[rootArg]?.requests ?? []).find(request => (
          request.kind === 'worktree' && request.task === 'demo/02'
          && request.status === 'queued' && request.attempts === 0
        ))
        if (target !== undefined) {
          claimErrors += 1
          throw new Error('injected lost integration queue pump')
        }
      }
      return await originalClaimNext.call(this, rootArg, lane)
    }

    const started = []
    stopStarted = otherCtx.on('subagent/start', (info) => { started.push(info) }, { global: true })
    try {
      await enableTestOrchestratorRole(agent)
      const provisioned = await provisionTestOrchestrator(agent, 'demo', [planA])
      const startPromise = callTool(otherCtx, agent, RUN_TOOL, {
        action: 'start',
        feature: 'demo',
        grantId: provisioned.grantId,
        plan: [planA],
      })
      await waitUntil(async () => /\*\*Execution:\*\* running/u.test(await readFile(ticketPath, 'utf8')),
        'the first Worker to run')
      // A new ticket is finalised while the run is live. Its derived plan maps
      // to repo-a, so the loop submits a worktree request for it; the injected
      // claim failure (kept armed for the rest of this run) leaves that request
      // queued, attempts 0, with no surviving pump.
      await writeTicket(root, 'demo', '02-second-widget.md', ticketB)
      await waitUntil(() => claimErrors >= 1, 'the new ticket worktree request to lose its pump')

      const result = await startPromise
      assert.equal(result.isError, false, result.text)
      const value = result.result.value
      assert.equal(value.status, 'stopped', 'the worker-timeout run must not remain in waiting-integration')
      assert.equal(value.stopReason, 'worker-timeout')
      assert.match(value.warnings.join(' '), /was still queued and unclaimed when the run stopped/u)

      const afterStop = await readRunRecord()
      assert.equal(afterStop.runs[runKey]?.status, 'stopped')
      assert.equal(afterStop.runs[runKey]?.stopReason, 'worker-timeout')
      assert.ok(afterStop.runs[runKey]?.stoppedAt)
      assert.equal(afterStop.leases[runKey], undefined, 'the stopped run released its feature-level lease')
      assert.equal(JSON.stringify(afterStop.runs[runKey]).includes('waiting-integration'), false,
        'the stopped run never persisted waiting-integration')

      assert.equal(stalledCalls, 1, 'the timed-out Worker was never re-dispatched')
      assert.equal(started.length, 1, 'no Worker was started for the queued new-ticket worktree request')
      assert.match(await readFile(ticketBPath, 'utf8'), /^\*\*Execution:\*\* pending$/m,
        'the new ticket keeps its pending execution and is not dispatched by the stopped run')

      const queuedAtStop = (await readQueue()).filter(candidate => (
        candidate.kind === 'worktree' && candidate.task === 'demo/02'
      ))
      assert.equal(queuedAtStop.length, 1, 'the stopped run submitted one worktree request for the new ticket')
      assert.equal(queuedAtStop[0]?.status, 'queued', 'the unclaimed request stays queued, untouched by the stop')
      assert.equal(queuedAtStop[0]?.attempts, 0, 'the request was never claimed while the pump was lost')
    } finally {
      if (originalClaimNext !== undefined) {
        queueModule.IntegrationQueue.prototype.claimNext = originalClaimNext
        originalClaimNext = undefined
      }
    }

    // With the lease free, a new grant can start a new run for the same
    // feature. That run's wait tick re-arms the lane consumer, the still-queued
    // worktree request is claimed exactly once, and the new ticket completes.
    const secondGrant = await issueGrant(agent, 'demo')
    const planB = runPlan('demo', '02')
    const second = await callTool(otherCtx, agent, RUN_TOOL, {
      action: 'start',
      feature: 'demo',
      grantId: secondGrant,
      plan: [planB],
    })
    assert.equal(second.isError, false, second.text)
    assert.match(await readFile(ticketBPath, 'utf8'), /^\*\*Execution:\*\* done$/m,
      'the next run reuses the preserved worktree and completes the new ticket')
    assert.equal(stalledCalls, 1, 'the next run never re-dispatches the timed-out Worker')
    assert.equal(started.length, 2, 'the next run dispatched the new ticket Worker exactly once')
    const worktreeRequests = (await readQueue()).filter(candidate => (
      candidate.kind === 'worktree' && candidate.task === 'demo/02'
    ))
    assert.equal(worktreeRequests.length, 1, 'the still-queued request was joined, not submitted twice')
    assert.equal(worktreeRequests[0]?.status, 'done')
    assert.equal(worktreeRequests[0]?.attempts, 1, 'the self-healed request was claimed exactly once')
    const afterSecond = await readRunRecord()
    assert.equal(afterSecond.leases[runKey], undefined, 'the next run released the feature lease too')
  } finally {
    stopStarted?.()
    if (originalClaimNext !== undefined && queueModule !== undefined) {
      queueModule.IntegrationQueue.prototype.claimNext = originalClaimNext
    }
    for (const dispose of ownDisposers.reverse()) {
      try {
        dispose()
      } catch {
        // The Host may already have disposed the registration.
      }
    }
    for (const ownHandle of ownHandles.reverse()) {
      try {
        await ownHandle.dispose()
      } catch {
        // The Host may already have disposed the handle.
      }
    }
    await otherHost.close()
  }
})

test('closeout verification reuses a passing verified HEAD for a docs-only change and runs no command again', async () => {
  const provider = nextProvider('verify-reuse')
  const worker = scriptedWorker({
    'demo/02': {
      commit: async (info) => {
        for (const worktree of info.worktrees) {
          await mkdir(join(worktree, 'docs'), { recursive: true })
          await writeFile(join(worktree, 'docs', 'note.md'), '# Note\n\ndocs only\n', 'utf8')
          runGit(['add', 'docs/note.md'], worktree)
          runGit(['commit', '-q', '-m', 'docs: note'], worktree)
        }
      },
    },
  })
  registerAdapter(provider, scriptedMain({ worker }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-verify-reuse', ['repo-a'], provider)
  const requirement = join(workspace, 'repo-a')
  const ticket01 = await writeTicket(workspace, 'demo', '01-build-widget.md')
  const runsFile = join(workspace, '.verify-reuse-runs')
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`
  const verifyCommand = `${quote(process.execPath)} -e ${quote(
    `require('fs').appendFileSync(${JSON.stringify(runsFile)}, 'run\\n')`,
  )}`
  await writeFile(join(workspace, '.scratch', 'verify-config.json'), JSON.stringify({
    timing: 'closeout',
    repos: { 'repo-a': { command: verifyCommand, timeoutMs: 15_000 } },
  }), 'utf8')

  const readRuns = async () => {
    try {
      return (await readFile(runsFile, 'utf8')).split('\n').filter(line => line !== '')
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return []
      throw error
    }
  }

  // First run: one closeout verification runs the configured full command on
  // the merged requirement HEAD and records the passing head in the ledger.
  await followupUser(agent, 'run this feature')
  const firstGrant = await issueGrant(agent, 'demo')
  const first = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId: firstGrant,
    plan: [runPlan('demo', '01')],
  })
  assert.equal(first.isError, false, first.text)
  assert.equal(first.result.value.status, 'completed')
  assert.deepEqual(await readRuns(), ['run'], 'the first closeout ran the full command once')
  const firstHead = runGit(['rev-parse', 'HEAD'], requirement).trim()
  const ledgerPath = join(workspace, '.scratch', 'demo', 'verification-ledger.json')
  const ledgerAfterFirst = JSON.parse(await readFile(ledgerPath, 'utf8'))
  assert.equal(ledgerAfterFirst.repos['repo-a'].lastFullVerifiedHead, firstHead)
  assert.equal(ledgerAfterFirst.repos['repo-a'].lastPassed.kind, 'full')
  assert.match(await readFile(ticket01, 'utf8'), /Post-integration verification passed for repository "repo-a"/)

  // Docs-only ticket: integration advances the requirement HEAD by docs only,
  // so the closeout reuses the passing verified HEAD and runs no command.
  const ticket02 = await writeTicket(workspace, 'demo', '02-docs-note.md', ticketBody('02', 'Document the widget'))
  await followupUser(agent, 'run this feature again')
  const secondGrant = await issueGrant(agent, 'demo')
  const docsPlan = runPlan('demo', '02', ['repo-a'], {
    goal: 'Document the widget.',
    repos: [{
      repo: 'repo-a',
      writablePaths: ['docs/note.md'],
      writableModules: ['widget'],
      testEnvironment: 'pnpm test',
      testEvidence: 'pnpm test passes',
    }],
  })
  const second = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    grantId: secondGrant,
    plan: [docsPlan],
  })
  assert.equal(second.isError, false, second.text)
  assert.equal(second.result.value.status, 'completed')
  assert.deepEqual(await readRuns(), ['run'], 'the docs-only closeout reused the pass and ran no command')
  assert.notEqual(runGit(['rev-parse', 'HEAD'], requirement).trim(), firstHead,
    'the docs-only change did advance the requirement HEAD')

  const ticket02Text = await readFile(ticket02, 'utf8')
  assert.match(ticket02Text, /Post-integration verification passed \(reused; no command ran\) for repository "repo-a"/)
  assert.match(ticket02Text, /verification reused for verified head/)
  assert.match(ticket02Text, /basis: docs-only/)
  assert.match(ticket02Text, /reused the passing full verification recorded for verified head/)
  assert.match(ticket02Text, new RegExp(firstHead))
  const ledgerAfterSecond = JSON.parse(await readFile(ledgerPath, 'utf8'))
  assert.equal(ledgerAfterSecond.repos['repo-a'].lastFullVerifiedHead, firstHead,
    'a reused docs-only closeout does not move the fully verified head')
})
