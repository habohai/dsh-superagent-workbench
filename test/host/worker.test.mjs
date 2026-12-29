import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { callTool, createWorkbenchWorkspace, runGit } from './helpers/workspace-fixture.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const CONTEXT_TOOL = 'superagent_context'
const TASK_TOOL = 'superagent_task'
const PACKET_TOOL = 'superagent_task_packet'
const WORKER_TOOL = 'superagent_worker'
const RUN_TOOL = 'superagent_run'
const INIT_TOOL = 'superagent_init'

let host
let ctx
let pluginModule
let LlmAdapter
const handles = []
const disposers = []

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
  for (const [name, content] of [
    ['worker-style', 'WORKER-STYLE-CONTENT'],
    ['unlisted-skill', 'UNLISTED-SKILL-CONTENT'],
  ]) {
    disposers.push(ctx.skills.register({
      name,
      description: `Test skill ${name}`,
      source: 'runtime',
      content,
    }))
  }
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

async function newAgent(sessionId, cwd, meta = {}, agentOptions = {
  provider: 'deepseek-official',
  model: 'deepseek-flash',
}) {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd, ...meta },
    agentOptions,
  })
  handles.push(handle)
  return handle.agent
}

async function freshDir(label) {
  return mkdtemp(join(host.home, `${label}-`))
}

async function createBoundWorkspaceWithRepos(label, slots = ['repo-a'], agentOptions) {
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
  const agent = await newAgent(`${label}-main`, base, {}, agentOptions)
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

async function callTask(agent, args) {
  return await callTool(ctx, agent, TASK_TOOL, args)
}

async function createTaskWorktree(agent, feature, task, repos) {
  const result = await callTask(agent, {
    action: 'create_worktree',
    feature,
    task,
    repos,
  })
  assert.equal(result.isError, false, result.text)
  return result.result.value
}

function contextRecord(overrides = {}) {
  return {
    id: 'ctx-blue-widget',
    date: '2026-12-15',
    author: 'user',
    origin: 'human-confirmed',
    status: 'confirmed',
    scope: [{ kind: 'repo', value: 'repo-a' }],
    statement: 'Use the blue widget for the header.',
    ...overrides,
  }
}

async function addContext(agent, overrides = {}) {
  const result = await callTool(ctx, agent, CONTEXT_TOOL, contextRecord(overrides))
  assert.equal(result.isError, false, result.text)
  return result
}

function packetArgs(overrides = {}) {
  return {
    feature: 'demo',
    task: 'demo/01',
    goal: 'Build the header widget.',
    acceptance: ['The header renders the blue widget.', 'The test command passes.'],
    nonGoals: ['Do not change unrelated components.'],
    readOnly: false,
    repos: [{
      repo: 'repo-a',
      writablePaths: ['src/widget.ts'],
      writableModules: ['widget'],
      testEnvironment: 'pnpm test',
      testEvidence: 'pnpm test passes',
    }],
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

/** Whether this model request carries a Worker Task Packet prompt. */
function isWorkerRequest(options) {
  const text = (options.messages ?? []).map((message) => {
    if (typeof message.content === 'string') return message.content
    if (!Array.isArray(message.content)) return ''
    return message.content
      .filter(block => block?.type === 'text')
      .map(block => block.text)
      .join('')
  }).join('\n')
  return /# Task Packet \S+ — /u.test(text)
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

function watchAllSubagents() {
  const created = []
  const waiters = []
  const release = ctx.on('agent/created', ({ agent }) => {
    if (agent.session.header.origin !== 'subagent') return undefined
    created.push({
      id: String(agent.id),
      agent,
      cwd: ctx.workingDirectory.get(agent.session),
      header: agent.session.header,
    })
    for (const resolve of waiters.splice(0)) resolve()
    return undefined
  }, { global: true })
  async function waitForCount(count) {
    while (created.length < count) await new Promise(resolve => waiters.push(resolve))
    return created
  }
  return { created, waitForCount, release }
}

async function reportOnce(value) {
  return async function* (options) {
    if (isWorkerRequest(options) && options.messages.at(-1)?.role !== 'tool') {
      yield* emitReport(value)
      return
    }
    yield* emitText('final answer')
  }
}

function watchSubagents(parent) {
  const created = []
  const started = []
  const releaseCreated = ctx.on('agent/created', ({ agent }) => {
    if (agent.session.header.origin !== 'subagent') return undefined
    if (agent.session.header.parentSession !== parent.id) return undefined
    created.push({
      id: String(agent.id),
      agent,
      cwd: ctx.workingDirectory.get(agent.session),
      header: agent.session.header,
    })
    return undefined
  }, { global: true })
  const releaseStarted = ctx.on('subagent/start', info => {
    if (info.parentSessionId === parent.id) started.push(info)
  }, { global: true })
  return { created, started, release: () => { releaseCreated(); releaseStarted() } }
}

async function pathExists(path) {
  try {
    await (await import('node:fs/promises')).stat(path)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

const defaultTicket = '# 01: Build widget\n\n**What to build:** Build the header widget.\n\n**Blocked by:** None (can start immediately)\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n\n- [ ] Preserve this checklist item\n\n## Comments\n\nExisting comment stays.\n'

async function prepareTask(label, provider, handler, options = {}) {
  const calls = registerAdapter(provider, handler)
  const { workspace, agent } = await createBoundWorkspaceWithRepos(
    label,
    ['repo-a'],
    { provider, model: 'fake-model' },
  )
  const ticketPath = await writeTicket(
    workspace,
    'demo',
    options.fileName ?? '01-build-widget.md',
    options.ticket ?? defaultTicket,
  )
  if (options.worktree !== false) {
    await createTaskWorktree(agent, 'demo', 'demo/01', ['repo-a'])
  }
  return {
    calls,
    workspace,
    agent,
    ticketPath,
    taskId: options.task ?? 'demo/01',
    taskRoot: join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget'),
  }
}

async function ticketText(agent, feature, taskId) {
  const listed = await callTask(agent, { action: 'list', feature })
  assert.equal(listed.isError, false, listed.text)
  return listed.result.value.tasks.find(candidate => candidate.id === taskId)
}

test('dispatches a fresh spawn Worker at the task root with only the Task Packet and records a valid done Report as review', async () => {
  registerAdapter('harness-fake', await reportOnce(report()))
  const { workspace, agent: main } = await createBoundWorkspaceWithRepos(
    'worker-happy',
    ['repo-a'],
    { provider: 'harness-fake', model: 'fake-model' },
  )
  const ticket = `# 01: Build widget

**What to build:** Build the header widget.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** pending

- [ ] Preserve this checklist item

## Comments

Existing comment stays.
`
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticket)
  const ticketBefore = await readFile(ticketPath, 'utf8')
  await createTaskWorktree(main, 'demo', 'demo/01', ['repo-a'])
  await addContext(main, {
    id: 'ctx-unrelated-secret',
    statement: 'UNRELATED-CONTEXT-STATEMENT-DO-NOT-INCLUDE',
  })
  const taskRoot = join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget')
  const parentOnly = `PARENT-ONLY-${Math.random().toString(36).slice(2)}`
  main.inject({
    id: 'parent-only-message',
    role: 'user',
    content: [{ type: 'text', text: parentOnly }],
    source: { kind: 'user' },
  })
  const watcher = watchSubagents(main)
  let result
  try {
    result = await callTool(ctx, main, WORKER_TOOL, packetArgs())
  } finally {
    watcher.release()
  }
  assert.equal(result.isError, false, result.text)
  const value = result.result.value
  assert.equal(value.taskId, 'demo/01')
  assert.equal(value.outcome, 'done')
  assert.equal(value.execution, 'review')
  assert.equal(value.reportStatus, 'done')
  assert.equal(value.cwd, taskRoot)
  assert.equal(value.report.status, 'done')
  assert.deepEqual(value.report.verification, ['pnpm test passes'])
  assert.ok(value.worker, 'the active Worker id is reported')

  assert.equal(watcher.created.length, 1, 'exactly one fresh Worker was created')
  const child = watcher.created[0]
  assert.equal(child.id, value.worker)
  assert.notEqual(child.id, main.id)
  assert.equal(child.header.origin, 'subagent')
  assert.equal(child.header.parentSession, main.id)
  assert.equal(child.header.delegationDepth, 1)
  assert.equal(child.cwd, taskRoot, 'the Worker executes at the task root')
  assert.equal(watcher.started.length, 1)
  assert.equal(watcher.started[0].provider, 'spawn', 'the official spawn provider is used, never fork')

  const childLog = await ctx.sessionQuery.readSession(value.worker)
  const childLogText = JSON.stringify(childLog.events)
  assert.match(childLogText, /## Task contract/)
  assert.match(childLogText, /## Delivery contract/)
  assert.match(childLogText, /8 skipped \/ 0 passed/, 'the Delivery contract teaches that all-skipped is not a verification pass')
  assert.match(childLogText, /Build the header widget\./)
  assert.equal(childLogText.includes(parentOnly), false, 'the Worker does not inherit parent conversation')
  assert.equal(childLogText.includes('UNRELATED-CONTEXT-STATEMENT-DO-NOT-INCLUDE'), false,
    'the Worker receives no full context record or context brief')
  assert.equal(
    childLog.events.some(event => event.type === 'agent/inbox/spliced'
      && event.data.inserted.some(message => message.source?.kind === 'superagent-context-brief')),
    false,
    'the Worker never receives an injected context brief',
  )

  const afterTicket = await readFile(ticketPath, 'utf8')
  assert.match(afterTicket, /^\*\*Status:\*\* ready-for-agent$/m)
  assert.match(afterTicket, /^\*\*Blocked by:\*\* None \(can start immediately\)$/m)
  assert.match(afterTicket, /^- \[ \] Preserve this checklist item$/m)
  assert.match(afterTicket, /^## Comments$/m)
  assert.match(afterTicket, /^Existing comment stays\.$/m)
  assert.match(afterTicket, /^\*\*Execution:\*\* review$/m)
  assert.match(afterTicket, /^\*\*Worker:\*\* none$/m)
  assert.match(afterTicket, /^\*\*Reports:\*\* 1:done$/m)
  assert.match(afterTicket, /^### Execution 1$/m)
  assert.match(afterTicket, /^- \*\*Status:\*\* done$/m)
  assert.match(afterTicket, new RegExp(`^- \\*\\*Worker:\\*\\* ${value.worker}$`, 'm'))
  assert.match(afterTicket, /^- \*\*Artifacts:\*\*$/m)
  assert.match(afterTicket, /^  - repo-a: src\/widget\.ts$/m)
  assert.match(afterTicket, /^- \*\*Verification:\*\*$/m)
  assert.match(afterTicket, /^  - pnpm test passes$/m)
  assert.match(afterTicket, /^- \*\*Unresolved:\*\*$/m)
  assert.match(afterTicket, /^  - No open questions remain\.$/m)
  assert.match(afterTicket, /^- \*\*Continuation:\*\* Ready for Domain Lead verification and integration\.$/m)
  assert.ok(afterTicket.indexOf('<!-- Execution reports append below this line. -->') < afterTicket.indexOf('### Execution 1'))
  for (const line of ticketBefore.trimEnd().split('\n')) {
    if (line.startsWith('**Execution:**')) continue
    assert.ok(afterTicket.includes(line), `original ticket line preserved: ${line}`)
  }

  assert.equal(await pathExists(join(taskRoot, 'repo-a')), true, 'the done task worktree is preserved until T13 integrates it')
  assert.match(
    runGit(['branch', '--list', 'task/demo/01-build-widget'], join(workspace, 'repo-a')),
    /task\/demo\/01-build-widget/,
  )

  const listed = await callTask(main, { action: 'list', feature: 'demo' })
  assert.equal(listed.isError, false, listed.text)
  const task = listed.result.value.tasks.find(candidate => candidate.id === 'demo/01')
  assert.equal(task.execution, 'review')
  assert.equal(task.worker, 'none')
  assert.equal(task.reportsSummary, '1:done')
  assert.equal(task.executionEntries[0].status, 'done')
  assert.deepEqual(task.executionEntries[0].verification, ['pnpm test passes'])
})

test('the Worker scope allows only Task Packet tools and skills; plugin tools and skills are denied and it cannot write tickets or Context', async () => {
  const gate = deferred()
  const calls = registerAdapter('harness-restrict', async function* (options) {
    if (isWorkerRequest(options) && options.messages.at(-1)?.role !== 'tool') {
      await gate.promise
      yield* emitReport(report())
      return
    }
    yield* emitText('final answer')
  })
  const { workspace, agent: main } = await createBoundWorkspaceWithRepos(
    'worker-restrict',
    ['repo-a'],
    { provider: 'harness-restrict', model: 'fake-model' },
  )
  const ticketPath = await writeTicket(
    workspace,
    'demo',
    '01-build-widget.md',
    '# 01: Build widget\n\n**Blocked by:** None (can start immediately)\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n\n- [ ] Keep this item\n',
  )
  await createTaskWorktree(main, 'demo', 'demo/01', ['repo-a'])
  await addContext(main)
  const taskRoot = join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget')
  const ledgerPath = join(workspace, 'docs', 'notes', 'context.md')
  const args = packetArgs({
    permissions: {
      tools: ['read', 'write', 'bash', 'skill'],
      skills: ['worker-style'],
      readBoundary: ['Read the assigned task worktree and Workspace docs.'],
      writeBoundary: ['Write only the listed paths in the assigned task worktree.'],
      whenToReportOrAsk: ['Ask the Domain Lead before widening the scope.'],
    },
  })

  const watcher = watchAllSubagents()
  let child
  let dispatchResult
  try {
    const dispatchPromise = callTool(ctx, main, WORKER_TOOL, args)
    await watcher.waitForCount(1)
    child = watcher.created[0]
    const childAgent = child.agent

    const running = await callTask(main, { action: 'list', feature: 'demo' })
    assert.equal(running.isError, false, running.text)
    const runningTask = running.result.value.tasks.find(candidate => candidate.id === 'demo/01')
    assert.equal(runningTask.execution, 'running')
    assert.equal(runningTask.worker, child.id, 'the ticket points at the active Worker while running')

    const visible = ctx.tools.getAll(childAgent).map(entry => entry.name)
    for (const allowed of ['read', 'write', 'bash', 'skill']) {
      assert.ok(visible.includes(allowed), `Worker tool list includes ${allowed}: ${visible.join(', ')}`)
    }
    for (const denied of [
      'edit', 'apply_patch', 'glob', 'grep', 'web_fetch', 'web_search', 'subagent',
      'superagent_workspace', 'superagent_context', 'superagent_context_brief',
      'superagent_init', 'superagent_task', 'superagent_task_packet', 'superagent_worker',
      'superagent_run', 'superagent_review',
    ]) {
      assert.equal(visible.includes(denied), false, `Worker tool list excludes ${denied}`)
    }

    const ticketBefore = await readFile(ticketPath, 'utf8')
    const ledgerBefore = await readFile(ledgerPath, 'utf8')
    const forbiddenCalls = [
      [WORKSPACE_TOOL, { action: 'list' }],
      [CONTEXT_TOOL, contextRecord({ id: 'ctx-worker-attempt' })],
      [INIT_TOOL, { action: 'status' }],
      [TASK_TOOL, { action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'failed' }],
      [PACKET_TOOL, args],
      [WORKER_TOOL, args],
      [RUN_TOOL, { action: 'status' }],
    ]
    for (const [tool, toolArgs] of forbiddenCalls) {
      const rejected = await callTool(ctx, childAgent, tool, toolArgs)
      assert.equal(rejected.isError, true, `${tool} is unavailable to Workers`)
      assert.match(rejected.text, /unknown tool|Worker|subagent|unavailable|cannot/i)
    }
    assert.equal(await readFile(ticketPath, 'utf8'), ticketBefore, 'a Worker cannot write the Task ticket')
    assert.equal(await readFile(ledgerPath, 'utf8'), ledgerBefore, 'a Worker cannot write the Context ledger')

    const pluginSkill = await ctx.skills.get('workspace-init', { scope: childAgent, cwd: taskRoot })
    assert.equal(pluginSkill?.invocation.modelInvocable, false, 'plugin init skills are shadowed for the Worker')
    const dispatchSkill = await ctx.skills.get('workspace-dispatch', { scope: childAgent, cwd: taskRoot })
    assert.equal(dispatchSkill?.invocation.modelInvocable, false, 'plugin orchestration skills are shadowed for the Worker')
    const grillSkill = await ctx.skills.get('workspace-grill-with-docs', { scope: childAgent, cwd: taskRoot })
    assert.equal(grillSkill?.invocation.modelInvocable, false, 'plugin grill skills are shadowed for the Worker')
    for (const name of [
      'workspace-to-spec', 'workspace-to-tickets', 'workspace-dispatch', 'workspace-report-bug',
    ]) {
      const shadowed = await ctx.skills.get(name, { scope: childAgent, cwd: taskRoot })
      assert.equal(shadowed?.invocation.modelInvocable, false, `${name} is shadowed for the Worker`)
      assert.equal(shadowed?.invocation.userInvocable, false, `${name} is not user-invocable for the Worker`)
      const deniedCall = await callTool(ctx, childAgent, 'skill', { name })
      assert.equal(deniedCall.isError, true, `${name} is unavailable to the Worker`)
      assert.match(deniedCall.text, /Plugin skill|unavailable/i)
    }
    const unlistedSkill = await ctx.skills.get('unlisted-skill', { scope: childAgent, cwd: taskRoot })
    assert.equal(unlistedSkill?.invocation.modelInvocable, false, 'unlisted skills are shadowed for the Worker')
    const allowedSkill = await ctx.skills.get('worker-style', { scope: childAgent, cwd: taskRoot })
    assert.equal(allowedSkill?.invocation.modelInvocable, true, 'Task Packet skills stay available')

    const pluginSkillCall = await callTool(ctx, childAgent, 'skill', { name: 'workspace-init' })
    assert.equal(pluginSkillCall.isError, true)
    assert.match(pluginSkillCall.text, /Plugin skill|unavailable/i)
    const grillSkillCall = await callTool(ctx, childAgent, 'skill', { name: 'workspace-grill-with-docs' })
    assert.equal(grillSkillCall.isError, true)
    assert.match(grillSkillCall.text, /Plugin skill|unavailable/i)
    const unlistedSkillCall = await callTool(ctx, childAgent, 'skill', { name: 'unlisted-skill' })
    assert.equal(unlistedSkillCall.isError, true)
    assert.match(unlistedSkillCall.text, /not assigned to the current Task Packet/i)
    const allowedSkillCall = await callTool(ctx, childAgent, 'skill', { name: 'worker-style' })
    assert.equal(allowedSkillCall.isError, false, allowedSkillCall.text)
    assert.match(allowedSkillCall.text, /WORKER-STYLE-CONTENT/)

    const secondDispatch = await callTool(ctx, main, WORKER_TOOL, args)
    assert.equal(secondDispatch.isError, true, 'a Task can have only one active Worker')
    assert.match(secondDispatch.text, /already running|cannot replace its active Worker|Illegal execution transition/i)
    assert.equal(watcher.created.length, 1, 'no second Worker was published for the running Task')

    gate.resolve()
    dispatchResult = await dispatchPromise
  } finally {
    watcher.release()
  }

  assert.equal(dispatchResult.isError, false, dispatchResult.text)
  assert.equal(dispatchResult.result.value.outcome, 'done')
  assert.equal(dispatchResult.result.value.execution, 'review')
  const workerCall = calls.find(call => String(call.sessionId) === child.id)
  assert.ok(workerCall, 'the Worker made a model request')
  const requestTools = workerCall.tools.map(tool => tool.name)
  for (const allowed of ['read', 'write', 'bash', 'skill']) {
    assert.ok(requestTools.includes(allowed), `Worker model request includes ${allowed}`)
  }
  for (const denied of ['edit', 'apply_patch', 'subagent', 'superagent_init', 'superagent_task', 'superagent_worker', 'superagent_review']) {
    assert.equal(requestTools.includes(denied), false, `Worker model request excludes ${denied}`)
  }
  const messageText = workerCall.messages.flatMap(message => (
    typeof message.content === 'string'
      ? [message.content]
      : (Array.isArray(message.content)
        ? message.content.filter(block => block?.type === 'text').map(block => block.text)
        : [])
  )).join('\n').split(host.workspace).join('<plugin>').split(host.home).join('<host>')
  assert.match(messageText, /worker-style/, 'the Worker skill catalog includes the Task Packet skill')
  assert.equal(messageText.includes('workspace-init'), false, 'the Worker skill catalog excludes plugin init skills')
  assert.equal(messageText.includes('workspace-dispatch'), false, 'the Worker skill catalog excludes plugin orchestration skills')
  assert.equal(messageText.includes('workspace-grill-with-docs'), false, 'the Worker skill catalog excludes plugin grill skills')
  for (const hiddenName of [
    'workspace-to-spec', 'workspace-to-tickets', 'workspace-dispatch', 'workspace-report-bug',
  ]) {
    assert.equal(messageText.includes(hiddenName), false, `the Worker skill catalog excludes ${hiddenName}`)
  }
  assert.equal(messageText.includes('unlisted-skill'), false, 'the Worker skill catalog excludes unassigned skills')
  const ticketAfter = await readFile(ticketPath, 'utf8')
  assert.match(ticketAfter, /^\*\*Execution:\*\* review$/m)
  assert.match(ticketAfter, /^\*\*Reports:\*\* 1:done$/m)
})

test('invalid business Reports do not fake success and preserve the task worktree', async () => {
  const cases = [
    ['invalid-done', report({ verification: [] }), /verification evidence/i],
    ['invalid-blocked', report({
      status: 'blocked',
      verification: [],
      continuation: '',
    }), /must state the reason and what was already completed/i],
  ]
  for (const [label, value, reason] of cases) {
    const provider = `harness-${label}`
    const { workspace, agent, ticketPath, taskRoot } = await prepareTask(
      `worker-${label}`,
      provider,
      await reportOnce(value),
    )
    const result = await callTool(ctx, agent, WORKER_TOOL, packetArgs())
    assert.equal(result.isError, false, result.text)
    const outcome = result.result.value
    assert.equal(outcome.outcome, 'invalid-report', `${label} is not a valid Report`)
    assert.equal(outcome.reportStatus, 'failed')
    assert.equal(outcome.report, undefined)
    assert.equal(outcome.execution, 'failed', 'an invalid Report never becomes review or done')
    assert.match(outcome.message, reason)
    const ticket = await readFile(ticketPath, 'utf8')
    assert.match(ticket, /^\*\*Status:\*\* ready-for-agent$/m)
    assert.match(ticket, /^\*\*Blocked by:\*\* None \(can start immediately\)$/m)
    assert.match(ticket, /^\*\*Execution:\*\* failed$/m)
    assert.match(ticket, /^\*\*Worker:\*\* none$/m)
    assert.match(ticket, /^\*\*Reports:\*\* 1:failed$/m)
    assert.match(ticket, /^- \*\*Status:\*\* failed$/m)
    assert.match(ticket, /^- \*\*Summary:\*\* Invalid structured Report:/m)
    assert.equal(await pathExists(join(taskRoot, 'repo-a')), true, `${label} preserves the task worktree`)
    assert.match(
      runGit(['branch', '--list', 'task/demo/01-build-widget'], join(workspace, 'repo-a')),
      /task\/demo\/01-build-widget/,
      `${label} preserves the task branch`,
    )
    const task = await ticketText(agent, 'demo', 'demo/01')
    assert.equal(task.execution, 'failed')
    assert.equal(task.worker, 'none')
  }
})

test('a Worker Report preceded by natural-language prose is accepted and validated (07 regression)', async () => {
  for (const [label, prefix] of [
    ['checks', 'All checks passed and the change is ready for integration.\n\n'],
    ['accept', 'All acceptance criteria are satisfied.\n\n'],
  ]) {
    const provider = `harness-prose-${label}`
    const value = report()
    const prepared = await prepareTask(
      `worker-prose-${label}`,
      provider,
      async function* (options) {
        if (isWorkerRequest(options) && options.messages.at(-1)?.role !== 'tool') {
          yield* emitText(prefix + JSON.stringify(value))
          return
        }
        yield* emitText('final answer')
      },
    )
    const result = await callTool(ctx, prepared.agent, WORKER_TOOL, packetArgs())
    assert.equal(result.isError, false, result.text)
    const outcome = result.result.value
    assert.equal(outcome.outcome, 'done')
    assert.equal(outcome.execution, 'review')
    assert.deepEqual(outcome.report, value, 'prose is ignored once the Report object is extracted')
    const ticket = await readFile(prepared.ticketPath, 'utf8')
    assert.match(ticket, /^\*\*Execution:\*\* review$/m)
    assert.match(ticket, /^\*\*Reports:\*\* 1:done$/m)
    assert.match(ticket, /^- \*\*Status:\*\* done$/m)
  }
})

test('a prose-wrapped Report still goes through the strict schema validation in the real Host', async () => {
  const provider = 'harness-prose-invalid-schema'
  const prepared = await prepareTask(
    'worker-prose-invalid-schema',
    provider,
    async function* (options) {
      if (isWorkerRequest(options) && options.messages.at(-1)?.role !== 'tool') {
        yield* emitText('All checks passed.\n\n' + JSON.stringify(report({ status: 'finished' })))
        return
      }
      yield* emitText('final answer')
    },
  )
  const result = await callTool(ctx, prepared.agent, WORKER_TOOL, packetArgs())
  assert.equal(result.isError, false, result.text)
  const outcome = result.result.value
  assert.equal(outcome.outcome, 'invalid-report')
  assert.equal(outcome.report, undefined)
  assert.equal(outcome.execution, 'failed')
  assert.match(outcome.message, /status must be one of/u)
  const ticket = await readFile(prepared.ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* failed$/m)
  assert.match(ticket, /^\*\*Reports:\*\* 1:failed$/m)
})

test('all-skipped verification is not a verification pass for a done Report', async () => {
  const skippedTask = await prepareTask(
    'worker-all-skipped',
    'harness-all-skipped',
    await reportOnce(report({ verification: ['Playwright: 8 skipped / 0 passed'] })),
  )
  const skippedResult = await callTool(ctx, skippedTask.agent, WORKER_TOOL, packetArgs())
  assert.equal(skippedResult.isError, false, skippedResult.text)
  const skippedOutcome = skippedResult.result.value
  assert.equal(skippedOutcome.outcome, 'invalid-report')
  assert.equal(skippedOutcome.report, undefined)
  assert.equal(skippedOutcome.execution, 'failed', 'an all-skipped done Report never reaches review')
  assert.match(skippedOutcome.message, /all-skipped/i)
  assert.match(skippedOutcome.message, /not a verification pass/i)
  const skippedTicket = await readFile(skippedTask.ticketPath, 'utf8')
  assert.match(skippedTicket, /^\*\*Execution:\*\* failed$/m)
  assert.match(skippedTicket, /^\*\*Reports:\*\* 1:failed$/m)
  assert.equal(skippedOutcome.reportStatus, 'failed')

  // Real pass and fail evidence keeps the pre-existing behavior.
  for (const [label, verification] of [
    ['pass', ['pnpm test: 12 passed, 0 failed']],
    ['fail', ['pnpm test: 2 failed, 0 passed']],
  ]) {
    const provider = `harness-verification-${label}`
    const prepared = await prepareTask(
      `worker-verification-${label}`,
      provider,
      await reportOnce(report({ verification })),
    )
    const result = await callTool(ctx, prepared.agent, WORKER_TOOL, packetArgs())
    assert.equal(result.isError, false, result.text)
    assert.equal(result.result.value.outcome, 'done', `${label} evidence is not rejected by the all-skipped rule`)
    assert.equal(result.result.value.execution, 'review')
  }

  // A non-done Report may carry all-skipped evidence when it names the skip
  // reason and what is missing for the acceptance checks to run.
  const blockedTask = await prepareTask(
    'worker-all-skipped-blocked',
    'harness-all-skipped-blocked',
    await reportOnce(report({
      status: 'blocked',
      verification: ['Playwright: 8 skipped / 0 passed'],
      unresolved: ['The task worktree has no browser binaries for Playwright.'],
      continuation: 'Blocked: all 8 Playwright acceptance checks were skipped because the browser binaries are missing.',
    })),
  )
  const blockedResult = await callTool(ctx, blockedTask.agent, WORKER_TOOL, packetArgs())
  assert.equal(blockedResult.isError, false, blockedResult.text)
  assert.equal(blockedResult.result.value.outcome, 'blocked')
  assert.equal(blockedResult.result.value.execution, 'blocked')
  assert.equal(blockedResult.result.value.report.status, 'blocked')
})

test('a Worker that finishes without a structured Report is recorded as failed, never as success', async () => {
  const { agent, ticketPath, taskRoot, workspace } = await prepareTask(
    'worker-missing-report',
    'harness-missing-report',
    async function* () {
      yield* emitText('I am done, trust me')
    },
  )
  const result = await callTool(ctx, agent, WORKER_TOOL, packetArgs())
  assert.equal(result.isError, false, result.text)
  const outcome = result.result.value
  assert.equal(outcome.outcome, 'invalid-report')
  assert.equal(outcome.report, undefined)
  assert.equal(outcome.execution, 'failed')
  assert.match(outcome.message, /not valid JSON|Invalid structured Report/i)
  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* failed$/m)
  assert.match(ticket, /^\*\*Reports:\*\* 1:failed$/m)
  assert.match(ticket, /^- \*\*Status:\*\* failed$/m)
  assert.equal(await pathExists(join(taskRoot, 'repo-a')), true)
  assert.match(runGit(['branch', '--list', 'task/demo/01-build-widget'], join(workspace, 'repo-a')), /task\/demo\/01-build-widget/)
})

test('blocked, needs-decision, and failed Reports map to their execution states and preserve worktrees', async () => {
  for (const status of ['blocked', 'needs-decision', 'failed']) {
    const provider = `harness-${status}`
    const value = report({
      status,
      artifacts: [],
      verification: [],
      unresolved: [`Follow-up for ${status}.`],
      continuation: `Stopped with ${status}: the required input is missing; completed the initial inspection.`,
    })
    const { workspace, agent, ticketPath, taskRoot } = await prepareTask(
      `worker-status-${status}`,
      provider,
      await reportOnce(value),
    )
    const result = await callTool(ctx, agent, WORKER_TOOL, packetArgs())
    assert.equal(result.isError, false, result.text)
    const outcome = result.result.value
    assert.equal(outcome.outcome, status)
    assert.equal(outcome.reportStatus, status)
    assert.equal(outcome.execution, status)
    assert.equal(outcome.report.status, status)
    const ticket = await readFile(ticketPath, 'utf8')
    assert.match(ticket, new RegExp(`^\\*\\*Execution:\\*\\* ${status}$`, 'm'))
    assert.match(ticket, new RegExp(`^\\*\\*Reports:\\*\\* 1:${status}$`, 'm'))
    assert.match(ticket, new RegExp(`^- \\*\\*Status:\\*\\* ${status}$`, 'm'))
    assert.match(ticket, /^- \*\*Artifacts:\*\* \(none\)$/m)
    assert.match(ticket, /^- \*\*Verification:\*\* \(none\)$/m)
    assert.match(ticket, /^- \*\*Unresolved:\*\*$/m)
    assert.match(ticket, /^  - Follow-up for /m)
    assert.match(ticket, new RegExp(`^- \\*\\*Continuation:\\*\\* Stopped with ${status}:`, 'm'))
    assert.notEqual(outcome.execution, 'review', 'non-done Reports never enter review')
    assert.equal(await pathExists(join(taskRoot, 'repo-a')), true, `${status} preserves the task worktree`)
    assert.match(
      runGit(['branch', '--list', 'task/demo/01-build-widget'], join(workspace, 'repo-a')),
      /task\/demo\/01-build-widget/,
      `${status} preserves the task branch`,
    )
    const task = await ticketText(agent, 'demo', 'demo/01')
    assert.equal(task.execution, status)
    assert.equal(task.worker, 'none')
    assert.equal(task.reportsSummary, `1:${status}`)
    assert.deepEqual(task.executionEntries[0].artifacts, [])
    assert.deepEqual(task.executionEntries[0].verification, [])
  }
})

test('a read-only Task runs at the Workspace root with a read-only tool scope and no task worktree', async () => {
  const { workspace, agent, ticketPath, calls } = await prepareTask(
    'worker-readonly',
    'harness-readonly',
    await reportOnce(report({
      artifacts: [],
      verification: ['Read the header without modifying any file.'],
      unresolved: [],
      continuation: 'Read-only inspection complete.',
    })),
    { worktree: false },
  )
  const watcher = watchAllSubagents()
  let result
  try {
    result = await callTool(ctx, agent, WORKER_TOOL, packetArgs({
      readOnly: true,
      repos: [],
      permissions: {
        tools: ['read'],
        skills: [],
        readBoundary: ['Read the Workspace header and assigned docs.'],
        writeBoundary: ['No writes: this is a read-only Task.'],
        whenToReportOrAsk: ['Report missing information as blocked instead of expanding the scope.'],
      },
    }))
  } finally {
    watcher.release()
  }
  assert.equal(result.isError, false, result.text)
  const value = result.result.value
  assert.equal(value.readOnly, true)
  assert.equal(value.cwd, workspace, 'a read-only Task executes at the Workspace root')
  assert.equal(value.outcome, 'done')
  assert.equal(value.execution, 'review')
  assert.equal(watcher.created.length, 1)
  const child = watcher.created[0]
  assert.equal(child.cwd, workspace)
  assert.equal(child.header.origin, 'subagent')
  assert.equal(child.header.parentSession, agent.id)
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees')), false,
    'a read-only Task creates no task worktree')
  const workerCall = calls.find(call => String(call.sessionId) === child.id)
  assert.ok(workerCall, 'the read-only Worker made a model request')
  const tools = workerCall.tools.map(tool => tool.name)
  assert.ok(tools.includes('read'))
  for (const denied of ['write', 'edit', 'apply_patch', 'bash', 'subagent', 'superagent_task']) {
    assert.equal(tools.includes(denied), false, `read-only Worker excludes ${denied}`)
  }
  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* review$/m)
  assert.match(ticket, /^\*\*Reports:\*\* 1:done$/m)
  assert.match(ticket, /^  - Read the header without modifying any file\.$/m)

  const task = await ticketText(agent, 'demo', 'demo/01')
  assert.equal(task.execution, 'review')
  assert.equal(task.worker, 'none')
  assert.equal(task.executionEntries[0].status, 'done')
})

test('a Task Packet model route chooses the Worker provider and model', async () => {
  const calls = registerAdapter('harness-route', await reportOnce(report()))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('worker-route')
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', defaultTicket)
  await createTaskWorktree(agent, 'demo', 'demo/01', ['repo-a'])
  const base = packetArgs()
  const result = await callTool(ctx, agent, WORKER_TOOL, packetArgs({
    permissions: {
      ...base.permissions,
      modelRoute: {
        provider: 'harness-route',
        model: 'route-model',
      },
    },
  }))
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.outcome, 'done', result.text)
  assert.equal(calls.length, 1, 'the Worker used the explicit route once')
  assert.equal(calls[0].provider, 'harness-route')
  assert.equal(calls[0].model, 'route-model')
  assert.equal(await readFile(ticketPath, 'utf8').then(text => /^\*\*Execution:\*\* review$/m.test(text)), true)
})

test('a failed Worker launch is recorded as failed and preserves the task worktree', async () => {
  const { workspace, agent, ticketPath, taskRoot } = await prepareTask(
    'worker-launch-failure',
    'harness-launch-parent',
    await reportOnce(report()),
  )
  const base = packetArgs()
  const watcher = watchAllSubagents()
  let result
  try {
    result = await callTool(ctx, agent, WORKER_TOOL, packetArgs({
      permissions: {
        ...base.permissions,
        modelRoute: { provider: 'harness-missing-route', model: 'missing-model' },
      },
    }))
  } finally {
    watcher.release()
  }
  assert.equal(result.isError, false, result.text)
  const outcome = result.result.value
  assert.equal(outcome.outcome, 'launch-failed')
  assert.equal(outcome.reportStatus, 'failed')
  assert.equal(outcome.execution, 'failed')
  assert.equal(watcher.created.length, 0, 'a rejected launch publishes no Worker')
  assert.match(outcome.message, /could not be launched/i)
  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* failed$/m)
  assert.match(ticket, /^\*\*Worker:\*\* none$/m)
  assert.match(ticket, /^\*\*Reports:\*\* 1:failed$/m)
  assert.match(ticket, /^- \*\*Summary:\*\* Worker launch failed:/m)
  assert.equal(await pathExists(join(taskRoot, 'repo-a')), true)
  assert.match(runGit(['branch', '--list', 'task/demo/01-build-widget'], join(workspace, 'repo-a')), /task\/demo\/01-build-widget/)
  const task = await ticketText(agent, 'demo', 'demo/01')
  assert.equal(task.execution, 'failed')
  assert.equal(task.worker, 'none')
})

test('a fresh Worker never receives the parent context brief or parent conversation', async () => {
  registerAdapter('harness-brief', await reportOnce(report()))
  const { workspace, base, agent: main1 } = await createBoundWorkspaceWithRepos('worker-brief')
  await addContext(main1, {
    id: 'ctx-brief-secret',
    statement: 'BRIEF-ONLY-SECRET-STATEMENT',
  })
  const released = await callTool(ctx, main1, WORKSPACE_TOOL, { action: 'release', path: workspace })
  assert.equal(released.isError, false, released.text)
  const main2 = await newAgent(
    'worker-brief-main2',
    base,
    {},
    { provider: 'harness-brief', model: 'fake-model' },
  )
  const entered = await callTool(ctx, main2, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  const main2Log = await ctx.sessionQuery.readSession(main2.id)
  assert.ok(
    main2Log.events.some(event => event.type === 'agent/inbox/spliced'
      && event.data.inserted.some(message => message.source?.kind === 'superagent-context-brief')),
    'the new Domain Lead received its context brief',
  )
  assert.ok(JSON.stringify(main2Log.events).includes('BRIEF-ONLY-SECRET-STATEMENT'))

  await writeTicket(workspace, 'demo', '01-build-widget.md', defaultTicket)
  await createTaskWorktree(main2, 'demo', 'demo/01', ['repo-a'])
  const parentOnly = `BRIEF-PARENT-ONLY-${Math.random().toString(36).slice(2)}`
  main2.inject({
    id: 'worker-brief-parent-only',
    role: 'user',
    content: [{ type: 'text', text: parentOnly }],
    source: { kind: 'user' },
  })
  const watcher = watchAllSubagents()
  let result
  try {
    result = await callTool(ctx, main2, WORKER_TOOL, packetArgs())
  } finally {
    watcher.release()
  }
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.outcome, 'done')
  const child = watcher.created[0]
  const childLog = await ctx.sessionQuery.readSession(child.id)
  const childLogText = JSON.stringify(childLog.events)
  assert.match(childLogText, /## Task contract/)
  assert.equal(childLogText.includes('BRIEF-ONLY-SECRET-STATEMENT'), false,
    'the Worker never receives the context brief or its cited records')
  assert.equal(childLogText.includes(parentOnly), false, 'the Worker never receives parent conversation')
  assert.equal(
    childLog.events.some(event => event.type === 'agent/inbox/spliced'
      && event.data.inserted.some(message => message.source?.kind === 'superagent-context-brief')),
    false,
    'no context brief is injected into the Worker',
  )
})

test('Worker auxiliary subagents inherit the Worker tool and skill limits and cannot use plugin tools or skills', async () => {
  const auxStarted = deferred()
  const auxGate = deferred()
  const auxDone = deferred()
  const workerReady = deferred()
  const workerGate = deferred()
  registerAdapter('harness-aux', async function* (options) {
    if (!isWorkerRequest(options)) {
      auxStarted.resolve()
      await auxGate.promise
      yield* emitText('auxiliary completed its read-only probe')
      auxDone.resolve()
      return
    }
    const hasToolResult = options.messages.some(message => message.role === 'tool')
    if (!hasToolResult) {
      yield* emitToolCall('subagent', {
        description: 'Probe auxiliary',
        prompt: 'AUXILIARY-PROBE inspect the header read-only',
      }, 'spawn-auxiliary')
      return
    }
    workerReady.resolve()
    await workerGate.promise
    yield* emitReport(report())
  })
  const { workspace, agent } = await createBoundWorkspaceWithRepos(
    'worker-aux',
    ['repo-a'],
    { provider: 'harness-aux', model: 'fake-model' },
  )
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', defaultTicket)
  await createTaskWorktree(agent, 'demo', 'demo/01', ['repo-a'])
  await addContext(agent)
  const ledgerPath = join(workspace, 'docs', 'notes', 'context.md')
  const args = packetArgs({
    permissions: {
      tools: ['read', 'subagent', 'skill'],
      skills: ['worker-style'],
      readBoundary: ['Read the assigned task worktree and Workspace docs.'],
      writeBoundary: ['Write only the listed paths in the assigned task worktree.'],
      whenToReportOrAsk: ['Ask the Domain Lead before widening the scope.'],
    },
  })
  const watcher = watchAllSubagents()
  let dispatchPromise
  let result
  try {
    dispatchPromise = callTool(ctx, agent, WORKER_TOOL, args)
    await watcher.waitForCount(2)
    const worker = watcher.created.find(entry => entry.header.delegationDepth === 1)
    const aux = watcher.created.find(entry => entry.header.delegationDepth === 2)
    assert.ok(worker, 'the formal Worker was created')
    assert.ok(aux, 'the Worker-requested auxiliary subagent was created')
    assert.equal(aux.header.origin, 'subagent')
    assert.equal(aux.header.parentSession, worker.id)
    await auxStarted.promise
    await workerReady.promise

    const visible = ctx.tools.getAll(aux.agent).map(entry => entry.name)
    for (const allowed of ['read', 'subagent', 'skill']) {
      assert.ok(visible.includes(allowed), `auxiliary tool list includes ${allowed}: ${visible.join(', ')}`)
    }
    for (const denied of [
      'write', 'edit', 'apply_patch', 'bash', 'glob', 'grep',
      'superagent_workspace', 'superagent_context', 'superagent_context_brief',
      'superagent_init', 'superagent_task', 'superagent_task_packet', 'superagent_worker',
      'superagent_run', 'superagent_review',
    ]) {
      assert.equal(visible.includes(denied), false, `auxiliary tool list excludes ${denied}`)
    }
    const ticketBefore = await readFile(ticketPath, 'utf8')
    const ledgerBefore = await readFile(ledgerPath, 'utf8')
    const forbiddenCalls = [
      [WORKSPACE_TOOL, { action: 'list' }],
      [CONTEXT_TOOL, contextRecord({ id: 'ctx-aux-attempt' })],
      [INIT_TOOL, { action: 'status' }],
      [TASK_TOOL, { action: 'set_execution', feature: 'demo', task: 'demo/01', state: 'failed' }],
      [PACKET_TOOL, args],
      [WORKER_TOOL, args],
      [RUN_TOOL, { action: 'status' }],
    ]
    for (const [tool, toolArgs] of forbiddenCalls) {
      const rejected = await callTool(ctx, aux.agent, tool, toolArgs)
      assert.equal(rejected.isError, true, `${tool} is unavailable to auxiliary subagents`)
    }
    assert.equal(await readFile(ticketPath, 'utf8'), ticketBefore, 'an auxiliary cannot write the Task ticket')
    assert.equal(await readFile(ledgerPath, 'utf8'), ledgerBefore, 'an auxiliary cannot write the Context ledger')

    const pluginSkillCall = await callTool(ctx, aux.agent, 'skill', { name: 'workspace-init' })
    assert.equal(pluginSkillCall.isError, true)
    assert.match(pluginSkillCall.text, /Plugin skill|unavailable/i)
    const unlistedSkillCall = await callTool(ctx, aux.agent, 'skill', { name: 'unlisted-skill' })
    assert.equal(unlistedSkillCall.isError, true)
    assert.match(unlistedSkillCall.text, /not assigned to the current Task Packet/i)
    const allowedSkillCall = await callTool(ctx, aux.agent, 'skill', { name: 'worker-style' })
    assert.equal(allowedSkillCall.isError, false, allowedSkillCall.text)
    assert.match(allowedSkillCall.text, /WORKER-STYLE-CONTENT/)

    auxGate.resolve()
    await auxDone.promise
    workerGate.resolve()
    result = await dispatchPromise
  } finally {
    auxGate.resolve()
    workerGate.resolve()
    watcher.release()
  }
  assert.equal(result.isError, false, result.text)
  assert.equal(result.result.value.outcome, 'done')
  assert.equal(result.result.value.execution, 'review')
  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* review$/m)
  assert.match(ticket, /^\*\*Reports:\*\* 1:done$/m)
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget', 'repo-a')), true)
})

test('a structured needs value survives the Worker Report into the ticket but review does not enter need_you', async () => {
  const value = report({ needs: ['review'] })
  const { agent, ticketPath } = await prepareTask(
    'worker-needs-review',
    'harness-worker-needs-review',
    await reportOnce(value),
  )
  const result = await callTool(ctx, agent, WORKER_TOOL, packetArgs())
  assert.equal(result.isError, false, result.text)
  const outcome = result.result.value
  assert.equal(outcome.outcome, 'done')
  assert.equal(outcome.execution, 'review')
  assert.deepEqual(outcome.report.needs, ['review'])
  assert.match(await readFile(ticketPath, 'utf8'), /^- \*\*Needs:\*\* review$/m)
  const task = await ticketText(agent, 'demo', 'demo/01')
  assert.equal(task.stage, 'working')
  assert.equal(task.waitsFor, undefined)
  assert.deepEqual(task.needs, ['review'])
  const needYou = await callTask(agent, { action: 'need_you' })
  assert.equal(needYou.isError, false, needYou.text)
  assert.deepEqual(needYou.result.value.tasks.map(row => row.id), [])
})

test('a Worker Report whose needs conflict with its status is an invalid Report, never success', async () => {
  const value = report({ needs: ['blocked'] })
  const { agent, ticketPath } = await prepareTask(
    'worker-needs-conflict',
    'harness-worker-needs-conflict',
    await reportOnce(value),
  )
  const result = await callTool(ctx, agent, WORKER_TOOL, packetArgs())
  assert.equal(result.isError, false, result.text)
  const outcome = result.result.value
  assert.equal(outcome.outcome, 'invalid-report')
  assert.equal(outcome.execution, 'failed')
  assert.match(outcome.message, /conflicts with Report status "done"/)
  const ticket = await readFile(ticketPath, 'utf8')
  assert.match(ticket, /^\*\*Execution:\*\* failed$/m)
  assert.match(ticket, /^- \*\*Status:\*\* failed$/m)
  assert.match(ticket, /^- \*\*Summary:\*\* Invalid structured Report:/m)
  assert.equal(ticket.includes('**Needs:**'), false)
})

test('worker.timeoutMs cancels a stalled Worker, blocks the Ticket with worker-timeout and never re-dispatches', async () => {
  const otherHost = await openRealHost({
    extraPatch: `- id: subagent
  config:
    maxDepth: 2
`,
  })
  let handle
  const otherDisposers = []
  try {
    const otherCtx = otherHost.ctx
    const otherPlugin = await import(pathToFileURL(join(otherHost.workspace, 'lib', 'index.js')).href)
    await otherCtx.plugin(otherPlugin, otherPlugin.Config({ worker: { timeoutMs: 300 } }))

    const provider = 'worker-timeout-adapter'
    let modelCalls = 0
    class StalledAdapter extends LlmAdapter {
      async *stream(options) {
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
    otherDisposers.push(otherCtx.llm.registerAdapter([provider], new StalledAdapter()))

    const base = await mkdtemp(join(otherHost.home, 'worker-timeout-'))
    const workspace = join(base, 'workspace')
    await createWorkbenchWorkspace(workspace, {
      title: 'worker timeout workbench',
      repos: [{ slot: 'repo-a', main: join(base, 'repo-a-main'), branch: 'feature/worker-timeout-0' }],
    })
    handle = await otherCtx.agents.create({
      sessionId: 'worker-timeout-main',
      meta: { cwd: base },
      agentOptions: { provider, model: 'fake-model' },
    })
    const agent = handle.agent
    const entered = await callTool(otherCtx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
    assert.equal(entered.isError, false, entered.text)
    const root = await realpath(workspace)
    const ticketPath = await writeTicket(
      root,
      'demo',
      '01-build-widget.md',
      '# 01: Build widget\n\n**What to build:** Build the header widget.\n\n**Blocked by:** None (can start immediately)\n\n'
        + '**Status:** ready-for-agent\n**Execution:** pending\n\n- [ ] Preserve this checklist item\n',
    )
    const worktree = await callTool(otherCtx, agent, TASK_TOOL, {
      action: 'create_worktree',
      feature: 'demo',
      task: 'demo/01',
      repos: ['repo-a'],
    })
    assert.equal(worktree.isError, false, worktree.text)

    const started = []
    const release = otherCtx.on('subagent/start', info => { started.push(info) }, { global: true })
    let dispatched
    try {
      dispatched = await callTool(otherCtx, agent, WORKER_TOOL, packetArgs())
    } finally {
      release()
    }

    assert.equal(dispatched.isError, false, dispatched.text)
    const value = dispatched.result.value
    assert.equal(value.outcome, 'blocked', 'the public outcome stays inside the Worker tool schema enum')
    assert.equal(value.execution, 'blocked')
    assert.equal(value.reportStatus, 'blocked')
    assert.match(value.message, /worker-timeout/u)
    assert.match(value.message, /worker\.timeoutMs=300/u)
    assert.match(value.message, /timed out after \d+ms/u)
    assert.match(value.message, /last progress:/u)
    assert.equal(started.length, 1, 'exactly one Worker was ever published for the stalled dispatch')
    assert.equal(modelCalls, 1, 'the stalled Worker made its model call once and was then cancelled')

    const ticket = await readFile(ticketPath, 'utf8')
    assert.match(ticket, /^\*\*Execution:\*\* blocked$/m)
    assert.match(ticket, /^\*\*Worker:\*\* none$/m)
    assert.match(ticket, /^\*\*Reports:\*\* 1:blocked$/m)
    assert.match(ticket, /^### Execution 1$/m)
    assert.match(ticket, /^- \*\*Status:\*\* blocked$/m)
    assert.match(ticket, new RegExp(`^- \\*\\*Worker:\\*\\* ${value.worker}$`, 'm'))
    assert.match(ticket, /^- \*\*Summary:\*\* .*worker-timeout/mu)
    assert.match(ticket, /^- \*\*Summary:\*\* .*timed out after \d+ms/mu)
    assert.match(ticket, /^- \*\*Summary:\*\* .*last progress:/mu)
    assert.match(ticket, /^- \*\*Needs:\*\* blocked$/m)
    assert.equal(ticket.includes('**Status:** failed'), false, 'a watchdog cancel never records failed')

    const listed = await callTool(otherCtx, agent, TASK_TOOL, { action: 'list', feature: 'demo' })
    assert.equal(listed.isError, false, listed.text)
    const task = listed.result.value.tasks.find(candidate => candidate.id === 'demo/01')
    assert.equal(task.execution, 'blocked')
    assert.equal(task.worker, 'none')
    assert.equal(task.reportsSummary, '1:blocked')

    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(started.length, 1, 'the Host does not automatically re-dispatch the timed-out Worker')
    assert.equal(modelCalls, 1, 'no second Worker model call was made')
  } finally {
    for (const dispose of otherDisposers.reverse()) {
      try {
        dispose()
      } catch {
        // The Host may already have disposed the registration.
      }
    }
    try {
      await handle?.dispose()
    } catch {
      // The Host may already have disposed the handle.
    }
    await otherHost.close()
  }
})
