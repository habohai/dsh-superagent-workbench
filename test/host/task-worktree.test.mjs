import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  addWorktree,
  callTool,
  createGitRepo,
  createWorkbenchWorkspace,
  runGit,
} from './helpers/workspace-fixture.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const TASK_TOOL = 'superagent_task'

let host
let ctx
let pluginModule
const handles = []

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
})

after(async () => {
  for (const handle of handles.reverse()) await handle.dispose()
  await host?.close()
})

async function newAgent(sessionId, cwd, meta = {}) {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd, ...meta },
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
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

async function createBoundWorkspaceWithRepos(label, expectedRepos = ['repo-a', 'repo-b']) {
  const base = await freshDir(label)
  const workspace = join(base, 'workspace')
  const repos = expectedRepos.map((slot, index) => ({
    slot,
    main: join(base, `${slot}-main`),
    branch: `feature/${label}-${index}`,
  }))
  await createWorkbenchWorkspace(workspace, {
    title: `${label} workbench`,
    repos,
  })
  const agent = await newAgent(`${label}-main`, base)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  return { base, workspace: await realpath(workspace), repos, agent }
}

async function writeTicket(workspace, feature, fileName, content) {
  const directory = join(workspace, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  const path = join(directory, fileName)
  await writeFile(
    path,
    content ?? `# ${fileName.replace(/\.md$/u, '')}\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n`,
    'utf8',
  )
  return path
}

async function callTask(agent, args) {
  return await callTool(ctx, agent, TASK_TOOL, args)
}

function branchExists(requirementPath, branch) {
  try {
    runGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], requirementPath)
    return true
  } catch {
    return false
  }
}

test('creates per-repo task worktrees from the requirement HEAD with the task path and branch', async () => {
  const { workspace, repos, agent } = await createBoundWorkspaceWithRepos('create')
  await writeTicket(workspace, 'demo', '10-build-widget.md')
  const requirementHeads = new Map()
  for (const repo of repos) {
    const path = join(workspace, repo.slot)
    requirementHeads.set(repo.slot, runGit(['rev-parse', 'HEAD'], path).trim())
  }

  const created = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['repo-a', 'repo-b'],
  })
  assert.equal(created.isError, false, created.text)
  const value = created.result.value
  const taskRoot = join(workspace, '.scratch', 'demo', 'worktrees', '10-build-widget')
  const taskBranch = 'task/demo/10-build-widget'
  assert.equal(value.worktree.taskRoot, taskRoot)
  assert.equal(value.worktree.branch, taskBranch)
  assert.equal(value.changed, true)
  assert.deepEqual(
    value.worktree.repos.map(repo => repo.repo),
    ['repo-a', 'repo-b'],
    'the task root reports only the assigned repositories',
  )
  assert.deepEqual(
    (await readdir(taskRoot)).sort(),
    ['repo-a', 'repo-b'],
    'the task root contains exactly the assigned repository worktrees',
  )

  for (const repo of value.worktree.repos) {
    const requirementPath = join(workspace, repo.repo)
    const worktreePath = join(taskRoot, repo.repo)
    assert.equal(repo.status, 'created')
    assert.equal(repo.requirementPath, requirementPath)
    assert.equal(repo.worktreePath, worktreePath)
    assert.equal(repo.branch, taskBranch)
    assert.equal(repo.baseline, requirementHeads.get(repo.repo))
    assert.equal(runGit(['rev-parse', 'HEAD'], worktreePath).trim(), requirementHeads.get(repo.repo))
    assert.equal(runGit(['branch', '--show-current'], worktreePath).trim(), taskBranch)
    assert.equal(
      runGit(['status', '--porcelain'], worktreePath).trim(),
      '',
      'the new task worktree is clean',
    )
    assert.match(
      runGit(['worktree', 'list', '--porcelain'], requirementPath),
      new RegExp(`worktree ${worktreePath.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`),
      'the task worktree is a real Git worktree of the requirement repository',
    )
    assert.equal(
      runGit(['branch', '--show-current'], requirementPath).trim(),
      repos.find(candidate => candidate.slot === repo.repo).branch,
      'the requirement worktree stays on its own branch')
    assert.equal(runGit(['status', '--porcelain'], requirementPath).trim(), '')
  }

  const listed = await callTask(agent, { action: 'list', feature: 'demo' })
  assert.equal(listed.isError, false, listed.text)
  assert.equal(listed.result.value.tasks[0].execution, 'pending', 'creating a worktree does not change Task state')
})

test('refuses to create task worktrees while a requirement worktree has tracked or untracked changes', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('dirty-requirement')
  await writeTicket(workspace, 'demo', '10-build-widget.md')
  const taskRoot = join(workspace, '.scratch', 'demo', 'worktrees', '10-build-widget')
  const taskBranch = 'task/demo/10-build-widget'
  const repoA = join(workspace, 'repo-a')
  const repoB = join(workspace, 'repo-b')
  const originalReadme = await readFile(join(repoA, 'README.md'), 'utf8')

  await writeFile(join(repoA, 'README.md'), 'locally modified\n', 'utf8')
  const trackedDirty = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['repo-a', 'repo-b'],
  })
  assert.equal(trackedDirty.isError, true)
  assert.match(trackedDirty.text, /not clean/i)
  assert.match(trackedDirty.text, /repo-a/)
  assert.match(trackedDirty.text, /README\.md/, 'the modified file path is named in the error text')
  assert.match(trackedDirty.text, /uncommitted modifications/i)
  assert.match(trackedDirty.text, /Domain Lead/i)
  assert.equal(await pathExists(taskRoot), false, 'no task root is created on refusal')
  assert.equal(branchExists(repoA, taskBranch), false)
  assert.equal(branchExists(repoB, taskBranch), false)
  assert.equal(await readFile(join(repoA, 'README.md'), 'utf8'), 'locally modified\n',
    'the modified requirement file is never reset or overwritten')
  assert.equal(runGit(['stash', 'list'], repoA).trim(), '', 'nothing is stashed')
  assert.equal(runGit(['status', '--porcelain'], repoA).trim(), 'M README.md')

  runGit(['checkout', '--', 'README.md'], repoA)
  await writeFile(join(repoB, 'notes.txt'), 'untracked work\n', 'utf8')
  const untrackedDirty = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['repo-a', 'repo-b'],
  })
  assert.equal(untrackedDirty.isError, true)
  assert.match(untrackedDirty.text, /not clean/i)
  assert.match(untrackedDirty.text, /repo-b/)
  assert.match(untrackedDirty.text, /notes\.txt/, 'the untracked file path is named in the error text')
  assert.match(untrackedDirty.text, /untracked files/i)
  assert.equal(await pathExists(taskRoot), false)
  assert.equal(branchExists(repoA, taskBranch), false)
  assert.equal(branchExists(repoB, taskBranch), false)
  assert.equal(await readFile(join(repoB, 'notes.txt'), 'utf8'), 'untracked work\n',
    'the untracked requirement file is preserved')
  await writeFile(join(repoA, 'README.md'), originalReadme, 'utf8')
})

test('ignores ignored files when checking requirement cleanliness and creating task worktrees', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('ignored-requirement', ['repo-a'])
  await writeTicket(workspace, 'demo', '10-build-widget.md')
  const repo = join(workspace, 'repo-a')
  await writeFile(join(repo, '.gitignore'), 'ignored.log\n', 'utf8')
  runGit(['add', '.gitignore'], repo)
  runGit(['commit', '-q', '-m', 'ignore logs'], repo)
  await writeFile(join(repo, 'ignored.log'), 'local log\n', 'utf8')
  assert.equal(runGit(['status', '--porcelain'], repo).trim(), '')

  const created = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['repo-a'],
  })
  assert.equal(created.isError, false, created.text)
  assert.equal(created.result.value.worktree.repos[0].status, 'created')
  const taskWorktree = join(workspace, '.scratch', 'demo', 'worktrees', '10-build-widget', 'repo-a')
  assert.equal(await pathExists(taskWorktree), true)
  assert.equal(await pathExists(join(repo, 'ignored.log')), true, 'the ignored requirement file stays put')
})

test('reuses task worktrees and task branches idempotently without rebasing onto an advanced requirement branch', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('reuse')
  await writeTicket(workspace, 'demo', '10-build-widget.md')
  const taskRoot = join(workspace, '.scratch', 'demo', 'worktrees', '10-build-widget')
  const taskBranch = 'task/demo/10-build-widget'
  const repoA = join(workspace, 'repo-a')
  const repoB = join(workspace, 'repo-b')
  const worktreeA = join(taskRoot, 'repo-a')
  const worktreeB = join(taskRoot, 'repo-b')

  const first = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['repo-a', 'repo-b'],
  })
  assert.equal(first.isError, false, first.text)
  const baselines = new Map(first.result.value.worktree.repos.map(repo => [repo.repo, repo.baseline]))

  await writeFile(join(worktreeA, 'widget.txt'), 'task work\n', 'utf8')
  runGit(['add', 'widget.txt'], worktreeA)
  runGit(['commit', '-q', '-m', 'task commit'], worktreeA)
  const taskCommit = runGit(['rev-parse', 'HEAD'], worktreeA).trim()
  assert.notEqual(taskCommit, baselines.get('repo-a'))

  await writeFile(join(repoA, 'later.txt'), 'requirement moved on\n', 'utf8')
  runGit(['add', 'later.txt'], repoA)
  runGit(['commit', '-q', '-m', 'requirement commit'], repoA)
  const advancedHead = runGit(['rev-parse', 'HEAD'], repoA).trim()
  assert.notEqual(advancedHead, baselines.get('repo-a'))

  const repeated = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['repo-a', 'repo-b'],
  })
  assert.equal(repeated.isError, false, repeated.text)
  assert.equal(repeated.result.value.changed, false)
  assert.deepEqual(repeated.result.value.worktree.repos.map(repo => repo.status), ['reused', 'reused'])
  assert.equal(runGit(['rev-parse', 'HEAD'], worktreeA).trim(), taskCommit,
    'the existing task worktree and its commit are preserved')
  assert.equal(await readFile(join(worktreeA, 'widget.txt'), 'utf8'), 'task work\n')
  assert.equal(await pathExists(join(worktreeA, 'later.txt')), false,
    'the task branch is not rebased or updated to the advanced requirement HEAD')
  assert.equal(runGit(['branch', '--show-current'], worktreeA).trim(), taskBranch)
  assert.equal(
    repeated.result.value.worktree.repos.find(repo => repo.repo === 'repo-a').baseline,
    baselines.get('repo-a'),
    'the reported baseline stays the branch point when the requirement branch advanced',
  )

  runGit(['worktree', 'remove', worktreeB], repoB)
  assert.equal(await pathExists(worktreeB), false)
  assert.equal(branchExists(repoB, taskBranch), true, 'the task branch remains after worktree removal')

  const attached = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['repo-a', 'repo-b'],
  })
  assert.equal(attached.isError, false, attached.text)
  assert.equal(attached.result.value.changed, true)
  assert.deepEqual(attached.result.value.worktree.repos.map(repo => repo.status), ['reused', 'reused'])
  assert.equal(await pathExists(worktreeB), true)
  assert.equal(runGit(['rev-parse', 'HEAD'], worktreeB).trim(), baselines.get('repo-b'),
    'the existing task branch is reattached at its original commit')
  assert.equal(await readFile(join(worktreeA, 'widget.txt'), 'utf8'), 'task work\n')

  const stable = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['repo-a', 'repo-b'],
  })
  assert.equal(stable.isError, false, stable.text)
  assert.equal(stable.result.value.changed, false)
})

test('accepts only repositories listed in the Workspace repository table', async () => {
  const { base, workspace, agent } = await createBoundWorkspaceWithRepos('repo-table')
  await writeTicket(workspace, 'demo', '10-build-widget.md')
  const taskRoot = join(workspace, '.scratch', 'demo', 'worktrees', '10-build-widget')
  const taskBranch = 'task/demo/10-build-widget'

  const unknown = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['repo-a', 'ghost'],
  })
  assert.equal(unknown.isError, true)
  assert.match(unknown.text, /repository table/i)
  assert.match(unknown.text, /ghost/)
  assert.equal(await pathExists(taskRoot), false)
  assert.equal(branchExists(join(workspace, 'repo-a'), taskBranch), false)

  const duplicate = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['repo-a', 'repo-a'],
  })
  assert.equal(duplicate.isError, true)
  assert.match(duplicate.text, /more than once/i)
  assert.equal(await pathExists(taskRoot), false)

  const empty = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: [],
  })
  assert.equal(empty.isError, true)
  assert.match(empty.text, /at least one repository/i)
  assert.equal(await pathExists(taskRoot), false)

  const unlistedMain = await createGitRepo(join(base, 'unlisted-main'))
  addWorktree(unlistedMain, join(workspace, 'unlisted'), 'feature/unlisted')
  const unlisted = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['unlisted'],
  })
  assert.equal(unlisted.isError, true)
  assert.match(unlisted.text, /repository table/i)
  assert.equal(await pathExists(taskRoot), false)
})

test('rejects a foreign task worktree path without overwriting it or creating sibling worktrees', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('foreign-path')
  await writeTicket(workspace, 'demo', '10-build-widget.md')
  const taskRoot = join(workspace, '.scratch', 'demo', 'worktrees', '10-build-widget')
  const taskBranch = 'task/demo/10-build-widget'
  const foreignPath = join(taskRoot, 'repo-b')
  await mkdir(foreignPath, { recursive: true })
  await writeFile(join(foreignPath, 'keep.txt'), 'someone else\n', 'utf8')

  const refused = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['repo-a', 'repo-b'],
  })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /not a worktree/i)
  assert.match(refused.text, /repo-b/)
  assert.equal(await readFile(join(foreignPath, 'keep.txt'), 'utf8'), 'someone else\n')
  assert.equal(await pathExists(join(taskRoot, 'repo-a')), false,
    'no sibling worktree is created when any path preflight fails')
  assert.equal(branchExists(join(workspace, 'repo-a'), taskBranch), false)
  assert.equal(branchExists(join(workspace, 'repo-b'), taskBranch), false)

  const requirementB = join(workspace, 'repo-b')
  await rm(foreignPath, { recursive: true, force: true })
  runGit(['worktree', 'add', '-q', '-b', 'feature/other-task', foreignPath], requirementB)
  const wrongBranch = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['repo-b'],
  })
  assert.equal(wrongBranch.isError, true)
  assert.match(wrongBranch.text, /feature\/other-task|checked out/i)
  assert.equal(runGit(['branch', '--show-current'], foreignPath).trim(), 'feature/other-task')
  assert.equal(branchExists(requirementB, taskBranch), false)
  assert.equal(runGit(['status', '--porcelain'], foreignPath).trim(), '')
})

test('rejects a task branch already checked out in another worktree and preserves that worktree', async () => {
  const { base, workspace, agent } = await createBoundWorkspaceWithRepos('foreign-branch')
  await writeTicket(workspace, 'demo', '10-build-widget.md')
  const taskRoot = join(workspace, '.scratch', 'demo', 'worktrees', '10-build-widget')
  const taskBranch = 'task/demo/10-build-widget'
  const requirement = join(workspace, 'repo-a')
  const otherPath = join(base, 'someone-elses-worktree')
  runGit(['worktree', 'add', '-q', '-b', taskBranch, otherPath], requirement)
  const otherHead = runGit(['rev-parse', 'HEAD'], otherPath).trim()

  const refused = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['repo-a'],
  })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /already checked out/i)
  assert.match(refused.text, /someone-elses-worktree/)
  assert.equal(await pathExists(taskRoot), false)
  assert.equal(runGit(['rev-parse', 'HEAD'], otherPath).trim(), otherHead)
  assert.equal(runGit(['branch', '--show-current'], otherPath).trim(), taskBranch)
  assert.equal(runGit(['status', '--porcelain'], otherPath).trim(), '')
})

test('a failed creation preserves existing task worktrees and branches', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('failed-creation')
  await writeTicket(workspace, 'demo', '10-build-widget.md')
  const taskRoot = join(workspace, '.scratch', 'demo', 'worktrees', '10-build-widget')
  const taskBranch = 'task/demo/10-build-widget'
  const worktreeA = join(taskRoot, 'repo-a')

  const first = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['repo-a'],
  })
  assert.equal(first.isError, false, first.text)
  await writeFile(join(worktreeA, 'widget.txt'), 'work in progress\n', 'utf8')
  const headA = runGit(['rev-parse', 'HEAD'], worktreeA).trim()

  await writeFile(join(workspace, 'repo-b', 'untracked.txt'), 'dirty requirement\n', 'utf8')
  const failed = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['repo-a', 'repo-b'],
  })
  assert.equal(failed.isError, true)
  assert.match(failed.text, /not clean/i)
  assert.equal(await readFile(join(worktreeA, 'widget.txt'), 'utf8'), 'work in progress\n')
  assert.equal(runGit(['rev-parse', 'HEAD'], worktreeA).trim(), headA)
  assert.equal(runGit(['branch', '--show-current'], worktreeA).trim(), taskBranch)
  assert.equal(branchExists(join(workspace, 'repo-a'), taskBranch), true)
  assert.equal(await pathExists(join(taskRoot, 'repo-b')), false)
  assert.equal(branchExists(join(workspace, 'repo-b'), taskBranch), false)
  assert.equal(await readFile(join(workspace, 'repo-b', 'untracked.txt'), 'utf8'), 'dirty requirement\n')

  await rm(join(workspace, 'repo-b', 'untracked.txt'))
  const retried = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['repo-a', 'repo-b'],
  })
  assert.equal(retried.isError, false, retried.text)
  assert.deepEqual(retried.result.value.worktree.repos.map(repo => repo.status), ['reused', 'created'])
  assert.equal(await readFile(join(worktreeA, 'widget.txt'), 'utf8'), 'work in progress\n')
})

test('set_execution done automatically cleans up clean task worktrees and task branches', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('cleanup')
  const ticketPath = await writeTicket(workspace, 'demo', '10-build-widget.md')
  const taskRoot = join(workspace, '.scratch', 'demo', 'worktrees', '10-build-widget')
  const taskBranch = 'task/demo/10-build-widget'
  const requirementA = join(workspace, 'repo-a')
  const requirementB = join(workspace, 'repo-b')
  const created = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['repo-a', 'repo-b'],
  })
  assert.equal(created.isError, false, created.text)
  const worktreeA = join(taskRoot, 'repo-a')
  const worktreeB = join(taskRoot, 'repo-b')
  await writeFile(join(worktreeA, 'widget.txt'), 'finished work\n', 'utf8')
  runGit(['add', 'widget.txt'], worktreeA)
  runGit(['commit', '-q', '-m', 'worker commit a'], worktreeA)
  await writeFile(join(worktreeB, 'other.txt'), 'finished work b\n', 'utf8')
  runGit(['add', 'other.txt'], worktreeB)
  runGit(['commit', '-q', '-m', 'worker commit b'], worktreeB)

  // Cleanup may delete a task branch only after its commits are integrated into
  // the requirement worktree's current branch.
  for (const requirement of [requirementA, requirementB]) {
    runGit(['merge', '--no-ff', '--no-edit', taskBranch], requirement)
  }
  const beforeRequirements = {
    a: {
      head: runGit(['rev-parse', 'HEAD'], requirementA).trim(),
      branch: runGit(['branch', '--show-current'], requirementA).trim(),
    },
    b: {
      head: runGit(['rev-parse', 'HEAD'], requirementB).trim(),
      branch: runGit(['branch', '--show-current'], requirementB).trim(),
    },
  }

  const pendingCleanup = await callTask(agent, {
    action: 'cleanup_worktree',
    feature: 'demo',
    task: 'demo/10',
  })
  assert.equal(pendingCleanup.isError, true)
  assert.match(pendingCleanup.text, /done|integrat/i)
  assert.equal(await pathExists(worktreeA), true)
  assert.equal(await pathExists(worktreeB), true)

  for (const [state, worker] of [['running', 'worker-1'], ['review', undefined]]) {
    const updated = await callTask(agent, {
      action: 'set_execution',
      feature: 'demo',
      task: 'demo/10',
      state,
      ...(worker === undefined ? {} : { worker }),
    })
    assert.equal(updated.isError, false, updated.text)
    assert.equal(updated.result.value.cleanup, undefined, 'non-done states never attempt cleanup')
  }
  assert.equal(await pathExists(worktreeA), true, 'running and review keep the task worktree')
  assert.equal(await pathExists(worktreeB), true)

  // set_execution -> done is the manual integration path's last step, so it
  // attempts the same cleanup as a successful integrate without a separate
  // cleanup_worktree call.
  const done = await callTask(agent, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/10',
    state: 'done',
  })
  assert.equal(done.isError, false, done.text)
  assert.equal(done.result.value.task.execution, 'done')
  assert.equal(done.result.value.changed, true)
  const autoCleanup = done.result.value.cleanup
  assert.ok(autoCleanup !== undefined, 'set_execution done reports the automatic cleanup attempt')
  assert.equal(autoCleanup.error, undefined, autoCleanup.error)
  assert.equal(autoCleanup.changed, true)
  assert.deepEqual(autoCleanup.repos.map(repo => repo.status), ['removed', 'removed'])
  assert.equal(autoCleanup.taskRoot, taskRoot)
  assert.equal(autoCleanup.branch, taskBranch)
  assert.equal(await pathExists(taskRoot), false)
  assert.equal(await pathExists(worktreeA), false)
  assert.equal(await pathExists(worktreeB), false)
  assert.equal(branchExists(requirementA, taskBranch), false)
  assert.equal(branchExists(requirementB, taskBranch), false)
  assert.equal(await pathExists(ticketPath), true, 'the Task ticket stays in place')
  for (const [requirementPath, expected] of [[requirementA, beforeRequirements.a], [requirementB, beforeRequirements.b]]) {
    assert.equal(runGit(['rev-parse', 'HEAD'], requirementPath).trim(), expected.head,
      'cleanup never changes the requirement HEAD or merges a branch')
    assert.equal(runGit(['branch', '--show-current'], requirementPath).trim(), expected.branch)
    assert.equal(runGit(['status', '--porcelain'], requirementPath).trim(), '')
  }
  assert.equal(
    (await callTask(agent, { action: 'list', feature: 'demo' })).result.value.tasks[0].execution,
    'done',
    'cleanup does not rewrite the Task execution state',
  )

  const repeated = await callTask(agent, {
    action: 'cleanup_worktree',
    feature: 'demo',
    task: 'demo/10',
  })
  assert.equal(repeated.isError, false, repeated.text)
  assert.equal(repeated.result.value.changed, false)
  assert.deepEqual(repeated.result.value.worktree.repos.map(repo => repo.status), ['absent', 'absent'])

  // A repeated set_execution done is still a successful no-op: its cleanup
  // attempt finds nothing left and reports that without error.
  const doneAgain = await callTask(agent, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/10',
    state: 'done',
  })
  assert.equal(doneAgain.isError, false, doneAgain.text)
  assert.equal(doneAgain.result.value.changed, false)
  assert.equal(doneAgain.result.value.cleanup?.changed, false)
  assert.equal(doneAgain.result.value.cleanup?.error, undefined, doneAgain.text)
  assert.match(doneAgain.text, /No task worktree or branch needed cleanup/)
})

test('cleanup refuses to delete a task branch with unmerged commits and preserves the scene', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('cleanup-unmerged', ['repo-a'])
  await writeTicket(workspace, 'demo', '10-build-widget.md')
  const taskRoot = join(workspace, '.scratch', 'demo', 'worktrees', '10-build-widget')
  const taskBranch = 'task/demo/10-build-widget'
  const requirement = join(workspace, 'repo-a')
  const created = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['repo-a'],
  })
  assert.equal(created.isError, false, created.text)
  const worktree = join(taskRoot, 'repo-a')
  await writeFile(join(worktree, 'widget.txt'), 'unmerged work\n', 'utf8')
  runGit(['add', 'widget.txt'], worktree)
  runGit(['commit', '-q', '-m', 'worker commit'], worktree)
  const requirementHead = runGit(['rev-parse', 'HEAD'], requirement).trim()
  for (const [state, worker] of [['running', 'worker-1'], ['review', undefined]]) {
    const updated = await callTask(agent, {
      action: 'set_execution',
      feature: 'demo',
      task: 'demo/10',
      state,
      ...(worker === undefined ? {} : { worker }),
    })
    assert.equal(updated.isError, false, updated.text)
  }

  // The done transition still succeeds, but its automatic cleanup attempt hits
  // the existing unmerged guard and preserves the whole scene.
  const done = await callTask(agent, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/10',
    state: 'done',
  })
  assert.equal(done.isError, false, done.text)
  assert.equal(done.result.value.task.execution, 'done')
  assert.equal(done.result.value.changed, true)
  const autoCleanup = done.result.value.cleanup
  assert.ok(autoCleanup !== undefined, 'set_execution done reports the refused cleanup')
  assert.equal(autoCleanup.changed, false)
  assert.match(autoCleanup.error ?? '', /unmerged|not contained|not merged/i)
  assert.match(done.text, /Cleanup did not remove the scene/)
  assert.match(done.text, /unmerged|not contained|not merged/i)

  const refused = await callTask(agent, {
    action: 'cleanup_worktree',
    feature: 'demo',
    task: 'demo/10',
  })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /unmerged|not contained|not merged/i)
  assert.equal(await pathExists(worktree), true, 'the dirty/unmerged scene is preserved')
  assert.equal(await pathExists(join(worktree, 'widget.txt')), true)
  assert.equal(branchExists(requirement, taskBranch), true, 'the unmerged task branch is preserved')
  assert.equal(runGit(['rev-parse', 'HEAD'], requirement).trim(), requirementHead,
    'the requirement worktree HEAD is untouched')

  runGit(['merge', '--no-ff', '--no-edit', taskBranch], requirement)
  const cleaned = await callTask(agent, {
    action: 'cleanup_worktree',
    feature: 'demo',
    task: 'demo/10',
  })
  assert.equal(cleaned.isError, false, cleaned.text)
  assert.equal(cleaned.result.value.changed, true)
  assert.equal(branchExists(requirement, taskBranch), false)
  assert.equal(await pathExists(taskRoot), false)
})

test('never cleans worktrees for pending, running, review, blocked, needs-decision, or failed tasks', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('cleanup-states', ['repo-a'])
  const requirement = join(workspace, 'repo-a')
  const tasks = [
    { number: '01', stem: '01-pending', state: 'pending' },
    { number: '02', stem: '02-running', state: 'running' },
    { number: '03', stem: '03-review', state: 'review' },
    { number: '04', stem: '04-blocked', state: 'blocked' },
    { number: '05', stem: '05-needs-decision', state: 'needs-decision' },
    { number: '06', stem: '06-failed', state: 'failed' },
  ]
  for (const task of tasks) {
    await writeTicket(workspace, 'demo', `${task.stem}.md`)
  }
  for (const task of tasks) {
    const created = await callTask(agent, {
      action: 'create_worktree',
      feature: 'demo',
      task: `demo/${task.number}`,
      repos: ['repo-a'],
    })
    assert.equal(created.isError, false, created.text)
  }
  const transitions = [
    ['02', 'running', 'worker-2'],
    ['03', 'running', 'worker-3'],
    ['03', 'review', undefined],
    ['04', 'running', 'worker-4'],
    ['04', 'blocked', undefined],
    ['05', 'running', 'worker-5'],
    ['05', 'needs-decision', undefined],
    ['06', 'running', 'worker-6'],
    ['06', 'failed', undefined],
  ]
  for (const [number, state, worker] of transitions) {
    const result = await callTask(agent, {
      action: 'set_execution',
      feature: 'demo',
      task: `demo/${number}`,
      state,
      ...(worker === undefined ? {} : { worker }),
    })
    assert.equal(result.isError, false, result.text)
  }

  for (const task of tasks) {
    const taskRoot = join(workspace, '.scratch', 'demo', 'worktrees', task.stem)
    const branch = `task/demo/${task.stem}`
    const refused = await callTask(agent, {
      action: 'cleanup_worktree',
      feature: 'demo',
      task: `demo/${task.number}`,
    })
    assert.equal(refused.isError, true, `${task.state} must not be cleaned`)
    assert.match(refused.text, new RegExp(task.state === 'needs-decision' ? 'needs-decision' : task.state))
    assert.equal(await pathExists(join(taskRoot, 'repo-a')), true, `${task.state} worktree is preserved`)
    assert.equal(branchExists(requirement, branch), true, `${task.state} branch is preserved`)
  }
})

test('refuses cleanup of dirty task worktrees, preserves the scene, and allows cleanup once clean', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('cleanup-dirty')
  await writeTicket(workspace, 'demo', '10-build-widget.md')
  const taskRoot = join(workspace, '.scratch', 'demo', 'worktrees', '10-build-widget')
  const taskBranch = 'task/demo/10-build-widget'
  const requirementA = join(workspace, 'repo-a')
  const requirementB = join(workspace, 'repo-b')
  for (const requirement of [requirementA, requirementB]) {
    await writeFile(join(requirement, '.gitignore'), 'ignored.log\n', 'utf8')
    runGit(['add', '.gitignore'], requirement)
    runGit(['commit', '-q', '-m', 'ignore logs'], requirement)
  }
  const created = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['repo-a', 'repo-b'],
  })
  assert.equal(created.isError, false, created.text)
  for (const [state, worker] of [['running', 'worker-1'], ['review', undefined]]) {
    const updated = await callTask(agent, {
      action: 'set_execution',
      feature: 'demo',
      task: 'demo/10',
      state,
      ...(worker === undefined ? {} : { worker }),
    })
    assert.equal(updated.isError, false, updated.text)
  }
  const worktreeA = join(taskRoot, 'repo-a')
  const worktreeB = join(taskRoot, 'repo-b')
  await writeFile(join(worktreeA, 'README.md'), 'uncommitted edit\n', 'utf8')
  await writeFile(join(worktreeA, 'scratch.txt'), 'untracked work\n', 'utf8')
  await writeFile(join(worktreeB, 'ignored.log'), 'ignored log\n', 'utf8')
  const beforeHeadA = runGit(['rev-parse', 'HEAD'], worktreeA).trim()
  const beforeHeadB = runGit(['rev-parse', 'HEAD'], worktreeB).trim()

  // The dirty worktree is already in place when the ticket reaches done, so
  // the automatic cleanup attempt must hit the existing cleanliness guard.
  const done = await callTask(agent, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/10',
    state: 'done',
  })
  assert.equal(done.isError, false, done.text)
  assert.equal(done.result.value.task.execution, 'done')
  assert.equal(done.result.value.changed, true)
  const autoCleanup = done.result.value.cleanup
  assert.ok(autoCleanup !== undefined, 'set_execution done reports the refused cleanup')
  assert.equal(autoCleanup.changed, false)
  assert.match(autoCleanup.error ?? '', /not clean/i)
  assert.match(autoCleanup.error ?? '', /repo-a/)
  assert.match(done.text, /Cleanup did not remove the scene/)
  assert.equal(await pathExists(worktreeA), true)
  assert.equal(await pathExists(worktreeB), true, 'clean sibling worktrees are preserved too')
  assert.equal(branchExists(requirementA, taskBranch), true)
  assert.equal(branchExists(requirementB, taskBranch), true)
  assert.equal(runGit(['rev-parse', 'HEAD'], worktreeA).trim(), beforeHeadA)
  assert.equal(runGit(['rev-parse', 'HEAD'], worktreeB).trim(), beforeHeadB)
  assert.equal(await readFile(join(worktreeA, 'README.md'), 'utf8'), 'uncommitted edit\n')
  assert.equal(await readFile(join(worktreeA, 'scratch.txt'), 'utf8'), 'untracked work\n')
  assert.equal(await readFile(join(worktreeB, 'ignored.log'), 'utf8'), 'ignored log\n')
  assert.equal(runGit(['status', '--porcelain'], requirementA).trim(), '',
    'requirement worktrees are never touched by a refused cleanup')

  const refused = await callTask(agent, {
    action: 'cleanup_worktree',
    feature: 'demo',
    task: 'demo/10',
  })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /not clean/i)
  assert.match(refused.text, /repo-a/)
  assert.equal(await pathExists(worktreeA), true)
  assert.equal(await pathExists(worktreeB), true, 'clean sibling worktrees are preserved too')

  runGit(['checkout', '--', 'README.md'], worktreeA)
  await rm(join(worktreeA, 'scratch.txt'))
  const cleaned = await callTask(agent, {
    action: 'cleanup_worktree',
    feature: 'demo',
    task: 'demo/10',
  })
  assert.equal(cleaned.isError, false, cleaned.text)
  assert.equal(cleaned.result.value.changed, true)
  assert.deepEqual(cleaned.result.value.worktree.repos.map(repo => repo.status), ['removed', 'removed'])
  assert.equal(await pathExists(taskRoot), false)
  assert.equal(await pathExists(worktreeB), false, 'ignored files do not block cleanup')
  assert.equal(branchExists(requirementA, taskBranch), false)
  assert.equal(branchExists(requirementB, taskBranch), false)
})

test('cleanup refuses foreign task-root paths and preserves a leftover task branch until the scene is safe', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('cleanup-foreign', ['repo-a'])
  await writeTicket(workspace, 'demo', '10-build-widget.md')
  const taskRoot = join(workspace, '.scratch', 'demo', 'worktrees', '10-build-widget')
  const taskBranch = 'task/demo/10-build-widget'
  const requirement = join(workspace, 'repo-a')
  const created = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['repo-a'],
  })
  assert.equal(created.isError, false, created.text)
  for (const [state, worker] of [['running', 'worker-1'], ['review', undefined]]) {
    const updated = await callTask(agent, {
      action: 'set_execution',
      feature: 'demo',
      task: 'demo/10',
      state,
      ...(worker === undefined ? {} : { worker }),
    })
    assert.equal(updated.isError, false, updated.text)
  }
  const worktreePath = join(taskRoot, 'repo-a')
  runGit(['worktree', 'remove', worktreePath], requirement)
  await mkdir(worktreePath, { recursive: true })
  await writeFile(join(worktreePath, 'keep.txt'), 'foreign\n', 'utf8')

  const done = await callTask(agent, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/10',
    state: 'done',
  })
  assert.equal(done.isError, false, done.text)
  assert.equal(done.result.value.task.execution, 'done')
  const autoCleanup = done.result.value.cleanup
  assert.ok(autoCleanup !== undefined, 'set_execution done reports the refused cleanup')
  assert.equal(autoCleanup.changed, false)
  assert.match(autoCleanup.error ?? '', /not a worktree/i)
  assert.match(done.text, /Cleanup did not remove the scene/)
  assert.equal(await readFile(join(worktreePath, 'keep.txt'), 'utf8'), 'foreign\n')
  assert.equal(branchExists(requirement, taskBranch), true)

  const refused = await callTask(agent, {
    action: 'cleanup_worktree',
    feature: 'demo',
    task: 'demo/10',
  })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /not a worktree/i)
  assert.equal(await readFile(join(worktreePath, 'keep.txt'), 'utf8'), 'foreign\n')
  assert.equal(branchExists(requirement, taskBranch), true)

  await rm(worktreePath, { recursive: true, force: true })
  const cleaned = await callTask(agent, {
    action: 'cleanup_worktree',
    feature: 'demo',
    task: 'demo/10',
  })
  assert.equal(cleaned.isError, false, cleaned.text)
  assert.equal(cleaned.result.value.changed, true)
  assert.equal(cleaned.result.value.worktree.repos[0].status, 'removed')
  assert.equal(branchExists(requirement, taskBranch), false)
  assert.equal(await pathExists(taskRoot), false)
})

test('rejects a task root that contains repositories not assigned to this Task', async () => {
  const { workspace, agent } = await createBoundWorkspaceWithRepos('task-root-extra')
  await writeTicket(workspace, 'demo', '10-build-widget.md')
  const taskRoot = join(workspace, '.scratch', 'demo', 'worktrees', '10-build-widget')
  const taskBranch = 'task/demo/10-build-widget'
  const first = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['repo-a'],
  })
  assert.equal(first.isError, false, first.text)
  await writeFile(join(taskRoot, 'repo-a', 'work.txt'), 'assigned work\n', 'utf8')

  const refused = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['repo-b'],
  })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /not assigned to this Task/i)
  assert.match(refused.text, /repo-a/)
  assert.equal(await pathExists(join(taskRoot, 'repo-b')), false)
  assert.equal(branchExists(join(workspace, 'repo-b'), taskBranch), false)
  assert.equal(await readFile(join(taskRoot, 'repo-a', 'work.txt'), 'utf8'), 'assigned work\n')
})

test('only the bound Domain Lead can create or clean Task worktrees', async () => {
  const { workspace, agent: mainAgent } = await createBoundWorkspaceWithRepos('worktree-auth', ['repo-a'])
  await writeTicket(workspace, 'demo', '10-build-widget.md')
  const taskRoot = join(workspace, '.scratch', 'demo', 'worktrees', '10-build-widget')
  const taskBranch = 'task/demo/10-build-widget'
  const requirement = join(workspace, 'repo-a')
  const worker = await newAgent('worktree-worker', workspace, { origin: 'subagent' })
  const other = await newAgent('worktree-other', workspace)

  for (const actor of [worker, other]) {
    const rejected = await callTask(actor, {
      action: 'create_worktree',
      feature: 'demo',
      task: 'demo/10',
      repos: ['repo-a'],
    })
    assert.equal(rejected.isError, true)
    assert.match(rejected.text, /Worker|subagent|ordinary unbound Session|Domain Lead/i)
  }
  assert.equal(await pathExists(taskRoot), false)
  assert.equal(branchExists(requirement, taskBranch), false)

  const created = await callTask(mainAgent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['repo-a'],
  })
  assert.equal(created.isError, false, created.text)
  for (const [state, workerName] of [['running', 'worker-1'], ['review', undefined]]) {
    const updated = await callTask(mainAgent, {
      action: 'set_execution',
      feature: 'demo',
      task: 'demo/10',
      state,
      ...(workerName === undefined ? {} : { worker: workerName }),
    })
    assert.equal(updated.isError, false, updated.text)
  }
  for (const actor of [worker, other]) {
    const rejected = await callTask(actor, {
      action: 'cleanup_worktree',
      feature: 'demo',
      task: 'demo/10',
    })
    assert.equal(rejected.isError, true)
    assert.match(rejected.text, /Worker|subagent|ordinary unbound Session|Domain Lead/i)
  }
  assert.equal(await pathExists(join(taskRoot, 'repo-a')), true)
  assert.equal(branchExists(requirement, taskBranch), true)
  const done = await callTask(mainAgent, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/10',
    state: 'done',
  })
  assert.equal(done.isError, false, done.text)
  assert.equal(done.result.value.cleanup?.error, undefined, done.text)
  assert.equal(done.result.value.cleanup?.changed, true)
  assert.equal(await pathExists(join(taskRoot, 'repo-a')), false)
  assert.equal(branchExists(requirement, taskBranch), false)
  const cleaned = await callTask(mainAgent, {
    action: 'cleanup_worktree',
    feature: 'demo',
    task: 'demo/10',
  })
  assert.equal(cleaned.isError, false, cleaned.text)
  assert.equal(cleaned.result.value.changed, false)
})
