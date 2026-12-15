import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  callTool,
  createWorkbenchWorkspace,
  runGit,
} from './helpers/workspace-fixture.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const TASK_TOOL = 'superagent_task'
const WORKER_TOOL = 'superagent_worker'
const RUN_TOOL = 'superagent_run'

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

**Status:** ready-for-agent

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
      whenToReportOrAsk: ['Ask the main Session before widening the scope.'],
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
    continuation: 'Ready for main Session verification and integration.',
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

async function* emitStructured(value, id = 'report-call') {
  const args = JSON.stringify(value)
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id, name: 'structured_output', argumentsDelta: args }
  yield {
    type: 'block-end',
    index: 0,
    block: { type: 'tool-call', id, name: 'structured_output', arguments: args },
  }
  yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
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

function ticketBody(number, title, blockedBy = 'None (can start immediately)') {
  return `# ${number}: ${title}

**What to build:** ${title}.

**Blocked by:** ${blockedBy}

**Status:** ready-for-agent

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
    const value = reports[Math.min(attempt - 1, reports.length - 1)] ?? report()
    if (value.status === 'done' && behavior.commit !== false) {
      if (typeof behavior.commit === 'function') await behavior.commit(info, attempt)
      else await commitWorkerWorktrees(info, info.taskId)
    }
    behavior.onEnd?.({ ...info, attempt })
    yield* emitStructured(value)
  }
}

function scriptedMain({ mainRunArgs, worker }) {
  let emitted = false
  return async function* main(options) {
    const toolNames = (options.tools ?? []).map(tool => tool.name)
    if (toolNames.includes('structured_output')) {
      yield* worker(options)
      return
    }
    if (mainRunArgs !== undefined && toolNames.includes(RUN_TOOL) && !emitted) {
      emitted = true
      yield* emitToolCall(RUN_TOOL, mainRunArgs)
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
  // The skill injection is part of the same pre-step; the turn cannot finish
  // before the injected user/message event is durable.
  const events = agent.session.snapshotEvents()
  assert.ok(
    events.some(event => event.type === 'user/message'
      && event.data.source?.kind === 'skill-invocation'
      && event.data.source?.name === 'workspace-run'),
    'the real Host injected the workspace-run skill instructions for the user message',
  )
}

test('workspace-run is a human-only skill and a run cannot start without an explicit invocation', async () => {
  const provider = nextProvider('gate')
  const calls = registerAdapter(provider, async function* (options) {
    const isWorker = options.tools?.some(tool => tool.name === 'structured_output')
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
  const skill = await ctx.skills.get('workspace-run')
  assert.ok(skill, 'the plugin registers its own workspace-run skill')
  assert.equal(skill.invocation.modelInvocable, false, 'the model cannot invoke workspace-run')
  assert.equal(skill.invocation.userInvocable, true, 'a human can invoke /workspace-run')
  assert.match(skill.content, /superagent_run/, 'the skill tells the main Session how to start the Host loop')

  const denied = await callTool(ctx, agent, 'skill', { name: 'workspace-run' })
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
    assert.match(rejected.text, /explicit|workspace-run|invoke/i)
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
    await followupUser(agent, '/workspace-run')
  } finally {
    release()
  }

  assert.equal(started.length, 1, 'one formal Worker was started by the run')
  assert.equal(String(started[0].parentSessionId), String(agent.id), 'the main Session remains the parent')
  assert.equal(started[0].provider, 'spawn')

  const mainToolCalls = agent.session.snapshotEvents()
    .filter(event => event.type === 'tool/call')
    .map(event => event.data.name)
  assert.deepEqual(mainToolCalls, [RUN_TOOL], 'the main Session only starts the Host loop; it writes no implementation')
  const workerCalls = calls.filter(call => String(call.sessionId) !== String(agent.id))
  assert.equal(workerCalls.length, 1, 'the Worker receives exactly one Task Packet turn')
  assert.ok(workerCalls[0].tools.some(tool => tool.name === 'structured_output'))

  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  assert.match(ticket, /^\*\*Worker:\*\* none$/m)
  assert.match(ticket, /^\*\*Reports:\*\* 1:done; 2:done$/m)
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
  assert.equal(humanMessages[0].data.content.map(block => block.text ?? '').join(''), '/workspace-run')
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
    content: [{ type: 'text', text: '/workspace-run' }],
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

test('automatically re-dispatches a non-done Task once, then stops and preserves the failed scene', async () => {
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
  const calls = registerAdapter(provider, scriptedMain({
    mainRunArgs: { action: 'start', plan: [runPlan('demo', '01')] },
    worker,
  }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-retry-stop', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')
  const requirement = join(workspace, 'repo-a')
  const requirementHead = runGit(['rev-parse', 'HEAD'], requirement).trim()

  await followupUser(agent, '/workspace-run')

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

  const rejectedAgain = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(rejectedAgain.isError, true, 'a new run requires a new explicit human invocation')
  assert.match(rejectedAgain.text, /explicit|invocation/i)
})

test('re-dispatches a blocked non-done Task once and completes it when the retry returns done', async () => {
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
  const calls = registerAdapter(provider, scriptedMain({
    mainRunArgs: { action: 'start', plan: [runPlan('demo', '01')] },
    worker,
  }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-retry-success', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')

  await followupUser(agent, '/workspace-run')

  assert.equal(calls.filter(call => String(call.sessionId) !== String(agent.id)).length, 2)
  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  assert.match(ticket, /^\*\*Reports:\*\* 1:blocked; 2:done; 3:done$/m)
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

  await followupUser(agent, '/workspace-run')

  const missing = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    plan: [runPlan('alpha', '01')],
  })
  assert.equal(missing.isError, true)
  assert.match(missing.text, /alpha|beta|select|feature/i)
  assert.equal(calls.filter(call => String(call.sessionId) !== String(agent.id)).length, 0)

  const crossed = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'alpha',
    plan: [runPlan('beta', '01')],
  })
  assert.equal(crossed.isError, true)
  assert.match(crossed.text, /outside feature|one feature/i)

  const started = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'alpha',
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

  await followupUser(agent, '/workspace-run')
  const first = await callTool(ctx, agent, RUN_TOOL, { action: 'start', feature: 'demo', plan: [] })
  assert.equal(first.isError, false, first.text)
  assert.equal(first.result.value.status, 'completed')
  assert.equal(first.result.value.completedTaskIds.includes('demo/01'), true)
  assert.equal(await readFile(join(requirement, 'src', 'task-01.ts'), 'utf8'), 'task demo/01 repo-a\n')
  const headAfterFirst = runGit(['rev-parse', 'HEAD'], requirement).trim()
  const ticketAfterFirst = await readFile(ticketPath, 'utf8')
  assert.match(ticketAfterFirst, /^\*\*Execution:\*\* done$/m)

  await followupUser(agent, '/workspace-run')
  const second = await callTool(ctx, agent, RUN_TOOL, { action: 'start', feature: 'demo', plan: [] })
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

  await followupUser(agent, '/workspace-run')
  const result = await callTool(ctx, agent, RUN_TOOL, { action: 'start', feature: 'demo', plan: [] })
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

test('stops and preserves a needs-decision Task after the one automatic retry', async () => {
  const provider = nextProvider('needs-decision')
  const decision = report({
    status: 'needs-decision',
    artifacts: [],
    verification: [],
    unresolved: ['A human must choose between two requirement interpretations.'],
    continuation: 'No scope was changed; the Worktree and branch are preserved for the human decision.',
  })
  registerAdapter(provider, scriptedMain({
    mainRunArgs: { action: 'start', plan: [runPlan('demo', '01')] },
    worker: scriptedWorker({ 'demo/01': { reports: [decision, decision], commit: false } }),
  }))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('run-needs-decision', ['repo-a'], provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md')

  await followupUser(agent, '/workspace-run')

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

  await followupUser(agent, '/workspace-run')
  const result = await callTool(ctx, agent, RUN_TOOL, {
    action: 'start',
    feature: 'demo',
    plan: [runPlan('demo', '01')],
  })
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.status, 'stopped')
  assert.equal(result.result.value.stopReason, 'no-ready-tasks')
  assert.match(result.result.value.stopMessage, /demo\/01|demo\/02/)
  assert.deepEqual(result.result.value.dispatchedTaskIds, [])
  assert.equal(result.result.value.contextRecordIds.length, 0)
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees')), false)
  const listed = await callTool(ctx, agent, TASK_TOOL, { action: 'list', feature: 'demo' })
  assert.ok(listed.result.value.tasks.some(task => task.id === 'demo/02' && task.execution === 'blocked'))
})
