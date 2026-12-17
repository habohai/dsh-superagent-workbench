import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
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

async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

function branchExists(requirementPath, branch) {
  try {
    runGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], requirementPath)
    return true
  } catch {
    return false
  }
}

function gitTry(args, cwd) {
  try {
    return runGit(args, cwd)
  } catch {
    return undefined
  }
}

async function createBoundWorkspaceWithRepos(label, slots = ['repo-a'], provider = 'deepseek-official') {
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
  const agent = await newAgent(
    `${label}-main`,
    base,
    {},
    provider === 'deepseek-official'
      ? { provider: 'deepseek-official', model: 'deepseek-flash' }
      : { provider, model: 'fake-model' },
  )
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

async function callTask(agent, args) {
  return await callTool(ctx, agent, TASK_TOOL, args)
}

function nextProvider(label) {
  adapterCounter += 1
  return `integration-${label}-${adapterCounter}`
}

function packetArgs(slots, overrides = {}) {
  return {
    feature: 'demo',
    task: 'demo/01',
    goal: 'Build the header widget.',
    acceptance: ['The header renders the blue widget.', 'The test command passes.'],
    nonGoals: ['Do not change unrelated components.'],
    readOnly: false,
    repos: slots.map(slot => ({
      repo: slot,
      writablePaths: ['src/widget.ts'],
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

async function reportOnce(value) {
  return async function* (options) {
    const hasStructured = options.tools?.some(tool => tool.name === 'structured_output')
    if (hasStructured && options.messages.at(-1)?.role !== 'tool') {
      yield* emitStructured(value)
      return
    }
    yield* emitText('final answer')
  }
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

async function commitWidget(worktree, slot) {
  await mkdir(join(worktree, 'src'), { recursive: true })
  await writeFile(join(worktree, 'src', 'widget.ts'), `finished work ${slot}\n`, 'utf8')
  runGit(['add', 'src/widget.ts'], worktree)
  runGit(['commit', '-q', '-m', `worker commit ${slot}`], worktree)
}

async function setupWorkerTask({
  label,
  slots = ['repo-a'],
  reportValue = report(),
  prepare = commitWidget,
  ticket = defaultTicket,
  dispatch = true,
  reportCommits,
}) {
  const provider = nextProvider(label)
  const { base, workspace, agent } = await createBoundWorkspaceWithRepos(label, slots, provider)
  const ticketPath = await writeTicket(workspace, 'demo', '01-build-widget.md', ticket)
  const created = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/01',
    repos: slots,
  })
  assert.equal(created.isError, false, created.text)
  const taskRoot = join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget')
  const taskBranch = 'task/demo/01-build-widget'
  if (prepare !== undefined) {
    for (const slot of slots) await prepare(join(taskRoot, slot), slot)
  }
  const explicitCommits = reportCommits === 'baseline'
    ? slots.map(slot => runGit(['rev-parse', 'HEAD'], join(workspace, slot)).trim())
    : reportCommits
  const effectiveReport = reportValue.status === 'done' && reportCommits !== null
    ? {
        ...reportValue,
        commits: explicitCommits ?? slots.map(slot => (
          runGit(['rev-parse', 'HEAD'], join(taskRoot, slot)).trim()
        )),
      }
    : reportValue
  const calls = registerAdapter(provider, await reportOnce(effectiveReport))
  let dispatched
  if (dispatch) {
    dispatched = await callTool(ctx, agent, WORKER_TOOL, packetArgs(slots))
    assert.equal(dispatched.isError, false, dispatched.text)
    assert.equal(dispatched.result.value.outcome, effectiveReport.status)
  }
  return {
    base,
    workspace,
    agent,
    ticketPath,
    taskRoot,
    taskBranch,
    slots,
    calls,
    report: effectiveReport,
  }
}

function requirePath(workspace, slot) {
  return join(workspace, slot)
}

function mergeParents(requirementPath) {
  return runGit(['rev-list', '--parents', '-n', '1', 'HEAD'], requirementPath).trim().split(' ')
}

test('integrates a reviewed Task with a non-fast-forward merge commit and cleans up after verification', async () => {
  const { workspace, agent, taskRoot, taskBranch } = await setupWorkerTask({ label: 'integrate-happy' })
  const requirement = requirePath(workspace, 'repo-a')
  const requirementHeadBefore = runGit(['rev-parse', 'HEAD'], requirement).trim()
  const requirementBranch = runGit(['branch', '--show-current'], requirement).trim()
  const taskHead = runGit(['rev-parse', 'HEAD'], join(taskRoot, 'repo-a')).trim()

  const integrated = await callTask(agent, { action: 'integrate', feature: 'demo', task: 'demo/01' })
  assert.equal(integrated.isError, false, integrated.text)
  const value = integrated.result.value
  assert.equal(value.integration.outcome, 'integrated')
  assert.equal(value.integration.execution, 'done')
  assert.deepEqual(value.integration.integratedRepos, ['repo-a'])
  assert.deepEqual(value.integration.notIntegratedRepos, [])
  assert.equal(value.integration.repos[0].status, 'integrated')
  assert.equal(value.integration.repos[0].taskHead, taskHead)
  assert.equal(value.integration.repos[0].previousHead, requirementHeadBefore)
  assert.equal(value.integration.repos[0].requirementBranch, requirementBranch)
  assert.equal(value.integration.repos[0].mergeCommit, runGit(['rev-parse', 'HEAD'], requirement).trim())
  assert.equal(value.integration.cleanup.changed, true)

  const requirementHeadAfter = runGit(['rev-parse', 'HEAD'], requirement).trim()
  assert.notEqual(requirementHeadAfter, requirementHeadBefore)
  assert.notEqual(requirementHeadAfter, taskHead)
  const parents = mergeParents(requirement)
  assert.equal(parents.length, 3, 'the integration is a real two-parent merge commit')
  assert.equal(parents[1], requirementHeadBefore, 'first parent is the previous requirement HEAD')
  assert.equal(parents[2], taskHead, 'second parent is the task branch head')
  assert.equal(runGit(['branch', '--show-current'], requirement).trim(), requirementBranch,
    'integration never switches the requirement branch')
  assert.equal(runGit(['status', '--porcelain'], requirement).trim(), '')
  assert.equal(await readFile(join(requirement, 'src', 'widget.ts'), 'utf8'), 'finished work repo-a\n')

  assert.equal(await pathExists(taskRoot), false, 'the clean task root is removed after integration')
  assert.equal(branchExists(requirement, taskBranch), false, 'the merged task branch is removed')

  const task = value.task
  assert.equal(task.execution, 'done')
  assert.equal(task.executionEntries.some(entry => (
    entry.reference === 'integration:demo/01' && entry.status === 'done'
  )), true, 'the integration result is recorded under ## Executions')
  assert.ok(task.executionEntries.at(-1).verification.some(line => /ancestor/i.test(line)))
  assert.equal(runGit(['branch', '--list', taskBranch], requirement).trim(), '')
})

test('refuses to merge changed paths outside the Task Packet scope and preserves the scene', async () => {
  const { workspace, agent, taskRoot, taskBranch } = await setupWorkerTask({
    label: 'integrate-out-of-scope',
    prepare: async (worktree) => {
      await writeFile(join(worktree, 'README.md'), 'out-of-scope edit\n', 'utf8')
      runGit(['add', 'README.md'], worktree)
      runGit(['commit', '-q', '-m', 'out-of-scope worker commit'], worktree)
    },
  })
  const requirement = requirePath(workspace, 'repo-a')
  const requirementHead = runGit(['rev-parse', 'HEAD'], requirement).trim()
  const taskHead = runGit(['rev-parse', 'HEAD'], join(taskRoot, 'repo-a')).trim()

  const refused = await callTask(agent, { action: 'integrate', feature: 'demo', task: 'demo/01' })
  assert.equal(refused.isError, false, refused.text)
  const value = refused.result.value
  assert.equal(value.integration.outcome, 'blocked')
  assert.equal(value.integration.execution, 'blocked')
  assert.deepEqual(value.integration.integratedRepos, [])
  assert.deepEqual(value.integration.notIntegratedRepos, ['repo-a'])
  assert.equal(value.integration.repos[0].status, 'not-integrated')
  assert.match(value.integration.repos[0].reason, /outside|scope/i)
  assert.match(value.message, /outside|scope/i)

  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), requirementHead,
    'no merge happens when a changed path is out of scope')
  assert.equal(runGit(['status', '--porcelain'], requirement).trim(), '')
  assert.equal(await pathExists(join(taskRoot, 'repo-a')), true, 'the task worktree is preserved')
  assert.equal(branchExists(requirement, taskBranch), true, 'the task branch is preserved')
  assert.equal(runGit(['rev-parse', 'HEAD'], join(taskRoot, 'repo-a')).trim(), taskHead)
  assert.equal(await readFile(join(taskRoot, 'repo-a', 'README.md'), 'utf8'), 'out-of-scope edit\n')
  const task = value.task
  assert.equal(task.execution, 'blocked')
})

test('checks every requirement worktree before any merge and refuses a dirty one', async () => {
  const { workspace, agent, taskRoot, taskBranch } = await setupWorkerTask({
    label: 'integrate-dirty',
    slots: ['repo-a', 'repo-b'],
  })
  const requirementA = requirePath(workspace, 'repo-a')
  const requirementB = requirePath(workspace, 'repo-b')
  const headA = runGit(['rev-parse', 'HEAD'], requirementA).trim()
  const headB = runGit(['rev-parse', 'HEAD'], requirementB).trim()
  await writeFile(join(requirementB, 'untracked.txt'), 'local requirement work\n', 'utf8')

  const refused = await callTask(agent, { action: 'integrate', feature: 'demo', task: 'demo/01' })
  assert.equal(refused.isError, false, refused.text)
  const value = refused.result.value
  assert.equal(value.integration.outcome, 'blocked')
  assert.equal(value.integration.execution, 'blocked')
  assert.deepEqual(value.integration.integratedRepos, [])
  assert.deepEqual(value.integration.notIntegratedRepos, ['repo-a', 'repo-b'])
  assert.ok(value.integration.repos.every(repo => repo.status === 'not-integrated'))
  assert.match(value.integration.repos.find(repo => repo.repo === 'repo-b').reason, /not clean/i)

  assert.equal(runGit(['rev-parse', 'HEAD'], requirementA).trim(), headA,
    'a dirty sibling repository prevents every merge (all preflights run before merging)')
  assert.equal(runGit(['rev-parse', 'HEAD'], requirementB).trim(), headB)
  assert.equal(runGit(['status', '--porcelain'], requirementA).trim(), '')
  assert.equal(await readFile(join(requirementB, 'untracked.txt'), 'utf8'), 'local requirement work\n',
    'the local dirty file is never stashed or overwritten')
  assert.equal(await pathExists(join(taskRoot, 'repo-a')), true)
  assert.equal(await pathExists(join(taskRoot, 'repo-b')), true)
  assert.equal(branchExists(requirementA, taskBranch), true)
  assert.equal(branchExists(requirementB, taskBranch), true)
})

test('aborts a conflict, leaves the requirement worktree clean, and preserves the task scene', async () => {
  const { workspace, agent, taskRoot, taskBranch } = await setupWorkerTask({
    label: 'integrate-conflict',
    prepare: async (worktree) => {
      await mkdir(join(worktree, 'src'), { recursive: true })
      await writeFile(join(worktree, 'src', 'widget.ts'), 'task version\n', 'utf8')
      runGit(['add', 'src/widget.ts'], worktree)
      runGit(['commit', '-q', '-m', 'task conflict edit'], worktree)
    },
  })
  const requirement = requirePath(workspace, 'repo-a')
  await mkdir(join(requirement, 'src'), { recursive: true })
  await writeFile(join(requirement, 'src', 'widget.ts'), 'requirement version\n', 'utf8')
  runGit(['add', 'src/widget.ts'], requirement)
  runGit(['commit', '-q', '-m', 'requirement conflict edit'], requirement)
  const requirementHead = runGit(['rev-parse', 'HEAD'], requirement).trim()
  const taskHead = runGit(['rev-parse', 'HEAD'], join(taskRoot, 'repo-a')).trim()

  const refused = await callTask(agent, { action: 'integrate', feature: 'demo', task: 'demo/01' })
  assert.equal(refused.isError, false, refused.text)
  const value = refused.result.value
  assert.equal(value.integration.outcome, 'blocked')
  assert.equal(value.integration.execution, 'blocked')
  assert.deepEqual(value.integration.integratedRepos, [])
  assert.deepEqual(value.integration.notIntegratedRepos, ['repo-a'])
  assert.match(value.integration.repos[0].reason, /conflict/i)
  assert.match(value.integration.repos[0].reason, /aborted/i)
  assert.match(value.integration.repos[0].reason, /clean/i)

  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), requirementHead,
    'the conflicted merge is aborted and creates no merge commit')
  assert.equal(runGit(['status', '--porcelain'], requirement).trim(), '',
    'the requirement worktree is clean after abort')
  assert.equal(gitTry(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], requirement), undefined,
    'no merge is left in progress')
  assert.equal(await readFile(join(requirement, 'src', 'widget.ts'), 'utf8'), 'requirement version\n',
    'the requirement version is restored after abort')
  assert.equal(await pathExists(taskRoot), true)
  assert.equal(await pathExists(join(taskRoot, 'repo-a', 'src', 'widget.ts')), true)
  assert.equal(branchExists(requirement, taskBranch), true)
  assert.equal(runGit(['rev-parse', 'HEAD'], join(taskRoot, 'repo-a')).trim(), taskHead)
})

test('stops a multi-repository integration on a later failure without rolling back integrated repositories', async () => {
  const { workspace, agent, taskRoot, taskBranch } = await setupWorkerTask({
    label: 'integrate-partial',
    slots: ['repo-a', 'repo-b'],
    prepare: async (worktree, slot) => {
      await mkdir(join(worktree, 'src'), { recursive: true })
      await writeFile(join(worktree, 'src', 'widget.ts'), `task ${slot}\n`, 'utf8')
      runGit(['add', 'src/widget.ts'], worktree)
      runGit(['commit', '-q', '-m', `task commit ${slot}`], worktree)
    },
  })
  const requirementA = requirePath(workspace, 'repo-a')
  const requirementB = requirePath(workspace, 'repo-b')
  const headABefore = runGit(['rev-parse', 'HEAD'], requirementA).trim()
  const taskHeadA = runGit(['rev-parse', 'HEAD'], join(taskRoot, 'repo-a')).trim()
  const taskHeadB = runGit(['rev-parse', 'HEAD'], join(taskRoot, 'repo-b')).trim()
  await mkdir(join(requirementB, 'src'), { recursive: true })
  await writeFile(join(requirementB, 'src', 'widget.ts'), 'requirement b version\n', 'utf8')
  runGit(['add', 'src/widget.ts'], requirementB)
  runGit(['commit', '-q', '-m', 'requirement b conflict edit'], requirementB)
  const headBBefore = runGit(['rev-parse', 'HEAD'], requirementB).trim()

  const refused = await callTask(agent, { action: 'integrate', feature: 'demo', task: 'demo/01' })
  assert.equal(refused.isError, false, refused.text)
  const value = refused.result.value
  assert.equal(value.integration.outcome, 'blocked')
  assert.equal(value.integration.execution, 'blocked')
  assert.deepEqual(value.integration.integratedRepos, ['repo-a'])
  assert.deepEqual(value.integration.notIntegratedRepos, ['repo-b'])
  const repoA = value.integration.repos.find(repo => repo.repo === 'repo-a')
  const repoB = value.integration.repos.find(repo => repo.repo === 'repo-b')
  assert.equal(repoA.status, 'integrated')
  assert.equal(repoB.status, 'not-integrated')
  assert.match(repoB.reason, /conflict/i)

  const headAAfter = runGit(['rev-parse', 'HEAD'], requirementA).trim()
  assert.notEqual(headAAfter, headABefore)
  const parents = mergeParents(requirementA)
  assert.equal(parents.length, 3)
  assert.equal(parents[1], headABefore)
  assert.equal(parents[2], taskHeadA)
  assert.equal(await readFile(join(requirementA, 'src', 'widget.ts'), 'utf8'), 'task repo-a\n',
    'the already-integrated repository is not rolled back')
  assert.equal(runGit(['status', '--porcelain'], requirementA).trim(), '')

  assert.equal(runGit(['rev-parse', 'HEAD'], requirementB).trim(), headBBefore)
  assert.equal(runGit(['status', '--porcelain'], requirementB).trim(), '')
  assert.equal(await readFile(join(requirementB, 'src', 'widget.ts'), 'utf8'), 'requirement b version\n')

  assert.equal(await pathExists(join(taskRoot, 'repo-a')), true, 'integrated repo-a task worktree is preserved on failure')
  assert.equal(await pathExists(join(taskRoot, 'repo-b')), true)
  assert.equal(branchExists(requirementA, taskBranch), true, 'integrated repo-a task branch is preserved on failure')
  assert.equal(branchExists(requirementB, taskBranch), true)
  assert.equal(runGit(['rev-parse', 'HEAD'], join(taskRoot, 'repo-b')).trim(), taskHeadB)
  assert.equal(value.task.execution, 'blocked')
})

test('integrates a multi-repository Task per repository and cleans up only after full success', async () => {
  const { workspace, agent, taskRoot, taskBranch } = await setupWorkerTask({
    label: 'integrate-multi',
    slots: ['repo-a', 'repo-b'],
  })
  const requirementA = requirePath(workspace, 'repo-a')
  const requirementB = requirePath(workspace, 'repo-b')
  const headA = runGit(['rev-parse', 'HEAD'], requirementA).trim()
  const headB = runGit(['rev-parse', 'HEAD'], requirementB).trim()
  const taskHeadA = runGit(['rev-parse', 'HEAD'], join(taskRoot, 'repo-a')).trim()
  const taskHeadB = runGit(['rev-parse', 'HEAD'], join(taskRoot, 'repo-b')).trim()
  const branchA = runGit(['branch', '--show-current'], requirementA).trim()
  const branchB = runGit(['branch', '--show-current'], requirementB).trim()

  const integrated = await callTask(agent, { action: 'integrate', feature: 'demo', task: 'demo/01' })
  assert.equal(integrated.isError, false, integrated.text)
  const value = integrated.result.value
  assert.equal(value.integration.outcome, 'integrated')
  assert.equal(value.integration.execution, 'done')
  assert.deepEqual(value.integration.integratedRepos, ['repo-a', 'repo-b'])
  assert.deepEqual(value.integration.notIntegratedRepos, [])
  assert.equal(value.integration.repos.every(repo => repo.status === 'integrated'), true)
  assert.equal(value.integration.cleanup.changed, true)

  const parentsA = mergeParents(requirementA)
  const parentsB = mergeParents(requirementB)
  assert.deepEqual([parentsA[1], parentsA[2]], [headA, taskHeadA])
  assert.deepEqual([parentsB[1], parentsB[2]], [headB, taskHeadB])
  assert.equal(runGit(['branch', '--show-current'], requirementA).trim(), branchA)
  assert.equal(runGit(['branch', '--show-current'], requirementB).trim(), branchB)
  assert.equal(runGit(['status', '--porcelain'], requirementA).trim(), '')
  assert.equal(runGit(['status', '--porcelain'], requirementB).trim(), '')
  assert.equal(await readFile(join(requirementA, 'src', 'widget.ts'), 'utf8'), 'finished work repo-a\n')
  assert.equal(await readFile(join(requirementB, 'src', 'widget.ts'), 'utf8'), 'finished work repo-b\n')
  assert.equal(await pathExists(taskRoot), false)
  assert.equal(branchExists(requirementA, taskBranch), false)
  assert.equal(branchExists(requirementB, taskBranch), false)
  assert.equal(value.task.execution, 'done')
})

test('refuses an empty task branch with no-new-commits before merging', async () => {
  const {
    workspace,
    agent,
    taskRoot,
    taskBranch,
    ticketPath,
  } = await setupWorkerTask({
    label: 'integrate-no-commits',
    prepare: async () => {},
    reportCommits: null,
  })
  const requirement = requirePath(workspace, 'repo-a')
  const requirementHead = runGit(['rev-parse', 'HEAD'], requirement).trim()
  const taskHead = runGit(['rev-parse', 'HEAD'], join(taskRoot, 'repo-a')).trim()
  assert.equal(taskHead, requirementHead, 'the worker committed nothing')

  const refused = await callTask(agent, { action: 'integrate', feature: 'demo', task: 'demo/01' })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /no-new-commits/)
  assert.match(refused.text, /repo-a/)
  assert.match(refused.text, new RegExp(taskBranch.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')))
  assert.match(refused.text, new RegExp(requirementHead))
  assert.match(refused.text, /empty merge/i)

  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), requirementHead,
    'no merge commit is created for an empty task branch')
  assert.equal(runGit(['status', '--porcelain'], requirement).trim(), '')
  assert.equal(await pathExists(join(taskRoot, 'repo-a')), true, 'the task worktree is preserved')
  assert.equal(branchExists(requirement, taskBranch), true, 'the task branch is preserved')
  assert.match(await readFile(ticketPath, 'utf8'), /^\*\*Execution:\*\* review$/m,
    'the ticket stays in review')
})

test('refuses a done Report without commits as an invalid done Report', async () => {
  const {
    workspace,
    agent,
    taskRoot,
    taskBranch,
    ticketPath,
  } = await setupWorkerTask({
    label: 'integrate-report-no-commits',
    reportCommits: null,
  })
  const requirement = requirePath(workspace, 'repo-a')
  const requirementHead = runGit(['rev-parse', 'HEAD'], requirement).trim()
  const taskHead = runGit(['rev-parse', 'HEAD'], join(taskRoot, 'repo-a')).trim()

  const refused = await callTask(agent, { action: 'integrate', feature: 'demo', task: 'demo/01' })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /commits/)
  assert.match(refused.text, /treated as failed/i)
  assert.match(refused.text, /review/i)

  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), requirementHead,
    'an invalid done Report never enters merge')
  assert.equal(runGit(['status', '--porcelain'], requirement).trim(), '')
  assert.equal(await pathExists(join(taskRoot, 'repo-a')), true)
  assert.equal(runGit(['rev-parse', 'HEAD'], join(taskRoot, 'repo-a')).trim(), taskHead)
  assert.equal(branchExists(requirement, taskBranch), true)
  assert.match(await readFile(ticketPath, 'utf8'), /^\*\*Execution:\*\* review$/m,
    'the ticket stays in review')
})

test('refuses a done Report whose commit is only the baseline', async () => {
  const {
    workspace,
    agent,
    taskRoot,
    taskBranch,
  } = await setupWorkerTask({
    label: 'integrate-report-baseline-commit',
    reportCommits: 'baseline',
  })
  const requirement = requirePath(workspace, 'repo-a')
  const requirementHead = runGit(['rev-parse', 'HEAD'], requirement).trim()
  const taskHead = runGit(['rev-parse', 'HEAD'], join(taskRoot, 'repo-a')).trim()
  assert.notEqual(taskHead, requirementHead, 'the worker committed something')

  const refused = await callTask(agent, { action: 'integrate', feature: 'demo', task: 'demo/01' })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /not inside/i)
  assert.match(refused.text, /baseline/i)

  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), requirementHead,
    'a commit outside baseline..taskBranch never enters merge')
  assert.equal(await pathExists(join(taskRoot, 'repo-a')), true)
  assert.equal(branchExists(requirement, taskBranch), true)
})

test('refuses a partially committed task with a dirty task worktree before merging', async () => {
  const {
    workspace,
    agent,
    taskRoot,
    taskBranch,
    ticketPath,
  } = await setupWorkerTask({ label: 'integrate-dirty-worktree' })
  const requirement = requirePath(workspace, 'repo-a')
  const requirementHead = runGit(['rev-parse', 'HEAD'], requirement).trim()
  const taskHead = runGit(['rev-parse', 'HEAD'], join(taskRoot, 'repo-a')).trim()
  await writeFile(join(taskRoot, 'repo-a', 'leftover.txt'), 'uncommitted worker work\n', 'utf8')
  await writeFile(join(taskRoot, 'repo-a', 'src', 'widget.ts'), 'uncommitted worker edit\n', 'utf8')

  const refused = await callTask(agent, { action: 'integrate', feature: 'demo', task: 'demo/01' })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /dirty-task-worktree/)
  assert.match(refused.text, /leftover\.txt/)
  assert.match(refused.text, /src\/widget\.ts/)
  assert.match(refused.text, /no merge commit was created/i)

  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), requirementHead,
    'a dirty task worktree refuses before any merge commit is created')
  assert.equal(runGit(['status', '--porcelain'], requirement).trim(), '')
  assert.equal(await pathExists(join(taskRoot, 'repo-a')), true, 'the task worktree is preserved')
  assert.equal(await readFile(join(taskRoot, 'repo-a', 'leftover.txt'), 'utf8'), 'uncommitted worker work\n')
  assert.equal(await readFile(join(taskRoot, 'repo-a', 'src', 'widget.ts'), 'utf8'), 'uncommitted worker edit\n')
  assert.equal(runGit(['rev-parse', 'HEAD'], join(taskRoot, 'repo-a')).trim(), taskHead)
  assert.equal(branchExists(requirement, taskBranch), true, 'the task branch is preserved')
  assert.match(await readFile(ticketPath, 'utf8'), /^\*\*Execution:\*\* review$/m,
    'the ticket stays in review')
})

test('reports verification-failed when a merged task branch changes nothing', async () => {
  const {
    workspace,
    agent,
    taskRoot,
    taskBranch,
    ticketPath,
  } = await setupWorkerTask({
    label: 'integrate-no-change',
    prepare: async (worktree) => {
      runGit(['commit', '--allow-empty', '-q', '-m', 'empty worker commit'], worktree)
    },
  })
  const requirement = requirePath(workspace, 'repo-a')
  const requirementHead = runGit(['rev-parse', 'HEAD'], requirement).trim()
  const taskHead = runGit(['rev-parse', 'HEAD'], join(taskRoot, 'repo-a')).trim()
  assert.notEqual(taskHead, requirementHead, 'the empty commit is a new commit after baseline')
  assert.equal(runGit(['diff', '--name-only', requirementHead, taskHead], requirement).trim(), '',
    'the new commit changes no file')

  const refused = await callTask(agent, { action: 'integrate', feature: 'demo', task: 'demo/01' })
  assert.equal(refused.isError, false, refused.text)
  const value = refused.result.value
  assert.equal(value.integration.outcome, 'blocked')
  assert.equal(value.integration.execution, 'blocked')
  assert.match(value.message, /verification-failed/)
  assert.match(value.message, /no change/i)

  const requirementAfter = runGit(['rev-parse', 'HEAD'], requirement).trim()
  assert.notEqual(requirementAfter, requirementHead, 'the non-fast-forward merge commit was created')
  assert.equal(runGit(['diff', '--name-only', requirementHead, requirementAfter], requirement).trim(), '',
    'the requirement worktree still has exactly the baseline content')
  assert.equal(runGit(['status', '--porcelain'], requirement).trim(), '')
  assert.equal(await pathExists(join(taskRoot, 'repo-a')), true,
    'the task worktree is preserved after verification fails')
  assert.equal(branchExists(requirement, taskBranch), true,
    'the task branch is preserved after verification fails')
  assert.match(await readFile(ticketPath, 'utf8'), /^\*\*Execution:\*\* blocked$/m,
    'the Task is not marked done after a no-change merge')
})

test('verifies and completes a read-only Task without merging any repository', async () => {
  const provider = nextProvider('integrate-readonly')
  registerAdapter(provider, await reportOnce(report()))
  const { workspace, agent } = await createBoundWorkspaceWithRepos('integrate-readonly', ['repo-a'], provider)
  await writeTicket(workspace, 'demo', '01-build-widget.md')
  const requirement = requirePath(workspace, 'repo-a')
  const requirementHead = runGit(['rev-parse', 'HEAD'], requirement).trim()
  const dispatched = await callTool(ctx, agent, WORKER_TOOL, {
    ...packetArgs(['repo-a']),
    readOnly: true,
    repos: [{ repo: 'repo-a' }],
  })
  assert.equal(dispatched.isError, false, dispatched.text)
  assert.equal(dispatched.result.value.outcome, 'done')
  assert.equal(dispatched.result.value.execution, 'review')
  assert.equal(dispatched.result.value.readOnly, true)

  const integrated = await callTask(agent, { action: 'integrate', feature: 'demo', task: 'demo/01' })
  assert.equal(integrated.isError, false, integrated.text)
  const value = integrated.result.value
  assert.equal(value.integration.outcome, 'integrated')
  assert.equal(value.integration.execution, 'done')
  assert.deepEqual(value.integration.integratedRepos, [])
  assert.deepEqual(value.integration.notIntegratedRepos, [])
  assert.equal(value.integration.repos[0].status, 'not-applicable')
  assert.equal(value.integration.cleanup.changed, false)
  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), requirementHead,
    'a read-only Task never changes the requirement branch')
  assert.equal(runGit(['status', '--porcelain'], requirement).trim(), '')
  assert.equal(await pathExists(join(workspace, '.scratch', 'demo', 'worktrees', '01-build-widget')), false)
  assert.equal(value.task.execution, 'done')
})

test('refuses non-review Tasks, invalid Worker Reports, and never cleans blocked worktrees', async () => {
  const blockedReport = {
    status: 'blocked',
    artifacts: [],
    verification: [],
    unresolved: ['Cannot complete.'],
    continuation: 'Blocked before finishing.',
  }
  const { workspace, agent, taskRoot, taskBranch } = await setupWorkerTask({
    label: 'integrate-refuse',
    reportValue: blockedReport,
  })
  const requirement = requirePath(workspace, 'repo-a')
  const requirementHead = runGit(['rev-parse', 'HEAD'], requirement).trim()

  const pending = await callTask(agent, { action: 'integrate', feature: 'demo', task: 'demo/01' })
  assert.equal(pending.isError, true)
  assert.match(pending.text, /review/i)
  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), requirementHead)
  assert.equal(await pathExists(join(taskRoot, 'repo-a')), true)
  assert.equal(branchExists(requirement, taskBranch), true)

  const running = await callTask(agent, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/01',
    state: 'running',
    worker: 'forced-worker',
  })
  assert.equal(running.isError, false, running.text)
  const review = await callTask(agent, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/01',
    state: 'review',
  })
  assert.equal(review.isError, false, review.text)

  const invalid = await callTask(agent, { action: 'integrate', feature: 'demo', task: 'demo/01' })
  assert.equal(invalid.isError, true)
  assert.match(invalid.text, /Worker Report|Report status|blocked/i)
  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), requirementHead,
    'an invalid Worker Report never enters merge')
  assert.equal(await pathExists(join(taskRoot, 'repo-a')), true)
  assert.equal(branchExists(requirement, taskBranch), true)

  const toBlocked = await callTask(agent, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/01',
    state: 'blocked',
  })
  assert.equal(toBlocked.isError, false, toBlocked.text)
  const blocked = await callTask(agent, { action: 'integrate', feature: 'demo', task: 'demo/01' })
  assert.equal(blocked.isError, true)
  assert.match(blocked.text, /only a review Task/i)
  assert.equal(await pathExists(join(taskRoot, 'repo-a')), true)
  assert.equal(branchExists(requirement, taskBranch), true)

  const cleanup = await callTask(agent, {
    action: 'cleanup_worktree',
    feature: 'demo',
    task: 'demo/01',
  })
  assert.equal(cleanup.isError, true)
  assert.match(cleanup.text, /blocked|done|integrat/i)
  assert.equal(await pathExists(join(taskRoot, 'repo-a')), true,
    'blocked/non-done tasks never lose their task worktrees or branches')
  assert.equal(branchExists(requirement, taskBranch), true)
})

test('refuses integration when the registered task worktree or branch is no longer present', async () => {
  const { workspace, agent, taskRoot, taskBranch } = await setupWorkerTask({ label: 'integrate-missing' })
  const requirement = requirePath(workspace, 'repo-a')
  const requirementHead = runGit(['rev-parse', 'HEAD'], requirement).trim()
  runGit(['worktree', 'remove', join(taskRoot, 'repo-a')], requirement)
  runGit(['branch', '-D', taskBranch], requirement)

  const refused = await callTask(agent, { action: 'integrate', feature: 'demo', task: 'demo/01' })
  assert.equal(refused.isError, false, refused.text)
  const value = refused.result.value
  assert.equal(value.integration.outcome, 'blocked')
  assert.equal(value.integration.execution, 'blocked')
  assert.deepEqual(value.integration.integratedRepos, [])
  assert.deepEqual(value.integration.notIntegratedRepos, ['repo-a'])
  assert.match(value.integration.repos[0].reason, /task worktree|task branch/i)
  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), requirementHead)
  assert.equal(runGit(['status', '--porcelain'], requirement).trim(), '')
  assert.equal(value.task.execution, 'blocked')
})

test('only the bound main Session can integrate a Task', async () => {
  const { workspace, agent: main, taskRoot, taskBranch } = await setupWorkerTask({ label: 'integrate-auth' })
  const requirement = requirePath(workspace, 'repo-a')
  const requirementHead = runGit(['rev-parse', 'HEAD'], requirement).trim()
  const worker = await newAgent('integrate-auth-worker', workspace, { origin: 'subagent' })
  const other = await newAgent('integrate-auth-other', workspace)

  for (const actor of [worker, other]) {
    const rejected = await callTask(actor, { action: 'integrate', feature: 'demo', task: 'demo/01' })
    assert.equal(rejected.isError, true)
    assert.match(rejected.text, /Worker|subagent|main Session|bound/i)
  }
  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), requirementHead)
  assert.equal(await pathExists(join(taskRoot, 'repo-a')), true)
  assert.equal(branchExists(requirement, taskBranch), true)

  const integrated = await callTask(main, { action: 'integrate', feature: 'demo', task: 'demo/01' })
  assert.equal(integrated.isError, false, integrated.text)
  assert.equal(integrated.result.value.integration.outcome, 'integrated')
})

const bugOriginDoneTicket = `# 01: Build save button

**What to build:** Build the save button.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** done
**Worker:** none
**Reports:** 1:done

## Executions

<!-- Execution reports append below this line. -->
`

const bugFixTicket = `# 02: Save button loses input

**What to build:** Fix the reported bug: Save button loses input

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Kind:** bug
**Regression of:** demo/01

## Bug report

**Phenomenon:** The save button clears the form.
**Reproduction:** 1) open the form 2) type a value 3) press Save
**Expected:** The value is saved.
**Actual:** The form clears.
**Originating Task:** demo/01
`

async function setupBugFixTask({ label, reportValue }) {
  const provider = nextProvider(label)
  const { base, workspace, agent } = await createBoundWorkspaceWithRepos(label, ['repo-a'], provider)
  const originPath = await writeTicket(workspace, 'demo', '01-build-widget.md', bugOriginDoneTicket)
  const originBefore = await readFile(originPath, 'utf8')
  const bugPath = await writeTicket(workspace, 'demo', '02-save-button.md', bugFixTicket)
  const created = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/02',
    repos: ['repo-a'],
  })
  assert.equal(created.isError, false, created.text)
  const taskRoot = join(workspace, '.scratch', 'demo', 'worktrees', '02-save-button')
  const taskBranch = 'task/demo/02-save-button'
  await commitWidget(join(taskRoot, 'repo-a'), 'repo-a')
  const effectiveReport = reportValue.status === 'done'
    ? {
        ...reportValue,
        commits: [runGit(['rev-parse', 'HEAD'], join(taskRoot, 'repo-a')).trim()],
      }
    : reportValue
  const calls = registerAdapter(provider, await reportOnce(effectiveReport))
  const dispatched = await callTool(ctx, agent, WORKER_TOOL, packetArgs(['repo-a'], {
    task: 'demo/02',
    goal: 'Fix the reported save button bug.',
    acceptance: ['The saved value survives a save.', 'The regression evidence is recorded.'],
  }))
  assert.equal(dispatched.isError, false, dispatched.text)
  assert.equal(dispatched.result.value.outcome, effectiveReport.status)
  assert.equal(dispatched.result.value.execution, 'review')
  return {
    base,
    workspace,
    agent,
    originPath,
    originBefore,
    bugPath,
    taskRoot,
    taskBranch,
    calls,
    report: effectiveReport,
  }
}

test('refuses to complete a bug fix Task without regression evidence and preserves the scene', async () => {
  const { workspace, agent, originPath, originBefore, bugPath, taskRoot, taskBranch } = await setupBugFixTask({
    label: 'integrate-bug-missing',
    reportValue: report({ verification: ['pnpm test passes'] }),
  })
  const requirement = requirePath(workspace, 'repo-a')
  const requirementHead = runGit(['rev-parse', 'HEAD'], requirement).trim()
  const bugBefore = await readFile(bugPath, 'utf8')
  assert.match(bugBefore, /^\*\*Execution:\*\* review$/m)

  const refused = await callTask(agent, { action: 'integrate', feature: 'demo', task: 'demo/02' })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /regression evidence/i)
  assert.match(refused.text, /reproduction evidence/i)
  assert.match(refused.text, /post-fix result/i)
  assert.match(refused.text, /preserved/i)

  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), requirementHead,
    'a bug fix Task without regression evidence never merges')
  assert.equal(runGit(['status', '--porcelain'], requirement).trim(), '')
  assert.equal(await pathExists(join(taskRoot, 'repo-a')), true, 'the task worktree is preserved')
  assert.equal(branchExists(requirement, taskBranch), true, 'the task branch is preserved')
  assert.equal(await readFile(bugPath, 'utf8'), bugBefore,
    'the fix ticket stays in review without a blocked or done rewrite')
  assert.equal(await readFile(originPath, 'utf8'), originBefore,
    'the original done Task execution, Worker, and Reports stay as they were')

  const listed = await callTask(agent, { action: 'list', feature: 'demo' })
  assert.equal(listed.isError, false, listed.text)
  const fixTask = listed.result.value.tasks.find(task => task.id === 'demo/02')
  assert.equal(fixTask.execution, 'review')
})

test('completes a bug fix Task only with reproduction evidence and the post-fix result, leaving the original done Task untouched', async () => {
  const evidenceReport = report({
    verification: [
      'reproduction: 1) open the form 2) type a value 3) press Save — the form clears before the fix.',
      'post-fix: the same steps keep the value and show Saved after the fix.',
      'pnpm test passes',
    ],
  })
  const { workspace, agent, originPath, originBefore, bugPath, taskRoot, taskBranch } = await setupBugFixTask({
    label: 'integrate-bug-evidence',
    reportValue: evidenceReport,
  })
  const requirement = requirePath(workspace, 'repo-a')

  const integrated = await callTask(agent, { action: 'integrate', feature: 'demo', task: 'demo/02' })
  assert.equal(integrated.isError, false, integrated.text)
  const value = integrated.result.value
  assert.equal(value.integration.outcome, 'integrated')
  assert.equal(value.integration.execution, 'done')
  assert.deepEqual(value.integration.integratedRepos, ['repo-a'])
  assert.equal(value.integration.cleanup.changed, true)
  assert.equal(runGit(['status', '--porcelain'], requirement).trim(), '')
  assert.equal(await readFile(join(requirement, 'src', 'widget.ts'), 'utf8'), 'finished work repo-a\n')
  assert.equal(await pathExists(taskRoot), false)
  assert.equal(branchExists(requirement, taskBranch), false)

  const ticket = await readFile(bugPath, 'utf8')
  assert.match(ticket, /^\*\*Kind:\*\* bug$/m)
  assert.match(ticket, /^\*\*Regression of:\*\* demo\/01$/m)
  assert.match(ticket, /^\*\*Execution:\*\* done$/m)
  assert.match(ticket, /reproduction: 1\) open the form/)
  assert.match(ticket, /post-fix: the same steps keep the value/)
  assert.ok(ticket.indexOf('## Bug report') < ticket.indexOf('## Executions'))

  assert.equal(await readFile(originPath, 'utf8'), originBefore,
    'the original done Task execution state, Worker, and Reports are never mutated')
  assert.match(originBefore, /^\*\*Execution:\*\* done$/m)
  assert.equal(await readFile(originPath, 'utf8').then(text => text.includes('reproduction:')), false,
    'only the bug ticket keeps the regression evidence and Regression of relationship')
})

test('names only the missing post-fix result when a bug fix Report already has reproduction evidence', async () => {
  const { workspace, agent, originPath, originBefore, bugPath, taskRoot, taskBranch } = await setupBugFixTask({
    label: 'integrate-bug-partial',
    reportValue: report({
      verification: [
        'reproduction: 1) open the form 2) type a value 3) press Save — the form clears before the fix.',
        'pnpm test passes',
      ],
    }),
  })
  const requirement = requirePath(workspace, 'repo-a')
  const requirementHead = runGit(['rev-parse', 'HEAD'], requirement).trim()
  const bugBefore = await readFile(bugPath, 'utf8')

  const refused = await callTask(agent, { action: 'integrate', feature: 'demo', task: 'demo/02' })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /post-fix result/i)
  assert.equal(/Missing: reproduction evidence/.test(refused.text), false,
    'already-recorded reproduction evidence is not reported as missing')

  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), requirementHead)
  assert.equal(runGit(['status', '--porcelain'], requirement).trim(), '')
  assert.equal(await pathExists(join(taskRoot, 'repo-a')), true)
  assert.equal(branchExists(requirement, taskBranch), true)
  assert.equal(await readFile(bugPath, 'utf8'), bugBefore)
  assert.equal(await readFile(originPath, 'utf8'), originBefore)
})
