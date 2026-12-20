import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  callPanel,
  callTool,
  createGitRepo,
  createWorkbenchWorkspace,
  runGit,
  workspaceIndexV2,
} from './helpers/workspace-fixture.mjs'

const REPOSITORY_TOOL = 'superagent_repository'
const WORKSPACE_TOOL = 'superagent_workspace'
const TASK_TOOL = 'superagent_task'

let host
let ctx
let pluginModule
let tableModule
const handles = []

before(async () => {
  host = await openRealHost()
  ctx = host.ctx
  pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  tableModule = await import(pathToFileURL(join(host.workspace, 'lib', 'repository-table.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({}))
})

after(async () => {
  for (const handle of handles.reverse()) await handle.dispose()
  await host?.close()
})

async function newAgent(sessionId, cwd) {
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd },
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

/** Create a bound Workspace whose marked v2 table lists all three repository types. */
async function createV2Workspace(label) {
  const base = await freshDir(label)
  const workspace = join(base, 'workspace')
  const definitions = [
    { slot: 'api', type: 'dev', branch: `feature/${label}-dev` },
    { slot: 'contract', type: 'contract', branch: `feature/${label}-contract`, contract: 'v1.3.0' },
    { slot: 'upstream', type: 'reference', branch: `feature/${label}-reference` },
  ]
  const repos = definitions.map(definition => ({
    slot: definition.slot,
    main: join(base, `${definition.slot}-main`),
    branch: definition.branch,
  }))
  await createWorkbenchWorkspace(workspace, { title: `${label} workbench`, repos })
  const rows = definitions.map(definition => ({
    slot: definition.slot,
    type: definition.type,
    repository: `${definition.slot}-main`,
    branch: definition.branch,
    ...(definition.contract === undefined ? {} : { contract: definition.contract }),
  }))
  await writeFile(join(workspace, 'WORKSPACE.md'), workspaceIndexV2(`${label} workbench`, rows), 'utf8')
  const agent = await newAgent(`${label}-main`, base)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  return { base, workspace: await realpath(workspace), agent, repos }
}

function tableSlots(workspace) {
  return readFile(join(workspace, 'WORKSPACE.md'), 'utf8').then(content => (
    tableModule.parseRepositoryTable(content).rows
  ))
}

async function writeTicket(workspace, feature, fileName) {
  const directory = join(workspace, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  await writeFile(
    join(directory, fileName),
    `# ${fileName.replace(/\.md$/u, '')}\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n`,
    'utf8',
  )
}

async function callTask(agent, args) {
  return await callTool(ctx, agent, TASK_TOOL, args)
}

test('the Agent tool removes a dev repository: deletes its worktree and only its table row', async () => {
  const { workspace, agent, repos } = await createV2Workspace('remove-dev')
  const before = await readFile(join(workspace, 'WORKSPACE.md'), 'utf8')
  const apiWorktree = join(workspace, 'api')
  assert.equal(await pathExists(apiWorktree), true)

  const removed = await callTool(ctx, agent, REPOSITORY_TOOL, { action: 'remove', repo: 'api' })
  assert.equal(removed.isError, false, removed.text)
  assert.equal(removed.result.value.action, 'remove')
  assert.equal(removed.result.value.repo, 'api')
  assert.equal(removed.result.value.type, 'dev')
  assert.equal(removed.result.value.worktreeRemoved, true)
  assert.deepEqual(removed.result.value.remaining, ['contract', 'upstream'])
  assert.match(removed.text, /Removed repository "api"/)

  assert.equal(await pathExists(apiWorktree), false, 'the dev worktree directory is deleted')
  assert.equal(await pathExists(join(workspace, 'contract')), true, 'the contract worktree stays')
  assert.equal(await pathExists(join(workspace, 'upstream')), true, 'the reference worktree stays')
  const worktrees = runGit(['worktree', 'list', '--porcelain'], repos[0].main)
  assert.equal(worktrees.includes(apiWorktree), false, 'Git no longer registers the removed worktree')

  const rows = await tableSlots(workspace)
  assert.deepEqual(rows.map(row => row.slot), ['contract', 'upstream'])
  assert.deepEqual(rows.map(row => row.type), ['contract', 'reference'])
  assert.equal(rows[0].contract, 'v1.3.0', 'the other row keeps its contract tag')
  const after = await readFile(join(workspace, 'WORKSPACE.md'), 'utf8')
  assert.match(after, /## 文档/, 'text outside the repository table is untouched')
  assert.equal(after.includes('| `api` |'), false, 'the removed row is gone from the table')
  assert.notEqual(after, before)
})

test('the panel command and the Agent tool remove contract and reference repositories with the same rules', async () => {
  const { workspace, agent } = await createV2Workspace('remove-all-types')

  // The panel entry is the same session command the Client calls.
  const contract = await callPanel(ctx, agent, { action: 'remove-repository', repo: 'contract' })
  assert.equal(contract.ok, true, contract.text)
  assert.equal(contract.value.type, 'contract')
  assert.equal(contract.value.worktreeRemoved, true)
  assert.equal(await pathExists(join(workspace, 'contract')), false)
  assert.deepEqual((await tableSlots(workspace)).map(row => row.slot), ['api', 'upstream'])

  // The Agent tool removes the reference repository through the same guard.
  const reference = await callTool(ctx, agent, REPOSITORY_TOOL, { action: 'remove', repo: 'upstream' })
  assert.equal(reference.isError, false, reference.text)
  assert.equal(reference.result.value.type, 'reference')
  assert.equal(reference.result.value.worktreeRemoved, true)
  assert.equal(await pathExists(join(workspace, 'upstream')), false)
  assert.deepEqual((await tableSlots(workspace)).map(row => row.slot), ['api'])
  assert.equal(await pathExists(join(workspace, 'api')), true, 'only the named repositories were removed')
})

test('removal is refused while a running Task references the repository, preserving the scene', async () => {
  const { workspace, agent } = await createV2Workspace('remove-running')
  await writeTicket(workspace, 'demo', '10-build-widget.md')

  const created = await callTask(agent, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['api'],
  })
  assert.equal(created.isError, false, created.text)
  const running = await callTask(agent, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/10',
    state: 'running',
    worker: 'worker-1',
  })
  assert.equal(running.isError, false, running.text)

  const before = await readFile(join(workspace, 'WORKSPACE.md'), 'utf8')
  const refused = await callTool(ctx, agent, REPOSITORY_TOOL, { action: 'remove', repo: 'api' })
  assert.equal(refused.isError, true, 'a running Task reference refuses removal')
  assert.match(refused.text, /referenced by running\/review Task/i)
  assert.match(refused.text, /demo\/10/)
  assert.match(refused.text, /running/)
  assert.match(refused.text, /preserved/i)
  assert.equal(await pathExists(join(workspace, 'api')), true, 'the worktree is preserved')
  assert.equal(await readFile(join(workspace, 'WORKSPACE.md'), 'utf8'), before, 'the table is untouched')

  // review is the second guarded execution state.
  const reviewed = await callTask(agent, {
    action: 'set_execution',
    feature: 'demo',
    task: 'demo/10',
    state: 'review',
  })
  assert.equal(reviewed.isError, false, reviewed.text)
  const refusedReview = await callTool(ctx, agent, REPOSITORY_TOOL, { action: 'remove', repo: 'api' })
  assert.equal(refusedReview.isError, true)
  assert.match(refusedReview.text, /referenced by running\/review Task/i)
  assert.match(refusedReview.text, /review/)
  assert.equal(await pathExists(join(workspace, 'api')), true)
  assert.equal(await readFile(join(workspace, 'WORKSPACE.md'), 'utf8'), before)

  // A repository the Task does not reference is still removable.
  const unrelated = await callTool(ctx, agent, REPOSITORY_TOOL, { action: 'remove', repo: 'upstream' })
  assert.equal(unrelated.isError, false, unrelated.text)
  assert.equal(await pathExists(join(workspace, 'upstream')), false)
})

test('removal is refused when the worktree has uncommitted changes and the scene is preserved', async () => {
  const { workspace, agent } = await createV2Workspace('remove-dirty')
  const worktree = join(workspace, 'api')
  const before = await readFile(join(workspace, 'WORKSPACE.md'), 'utf8')
  await writeFile(join(worktree, 'README.md'), 'locally modified\n', 'utf8')

  const refused = await callTool(ctx, agent, REPOSITORY_TOOL, { action: 'remove', repo: 'api' })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /uncommitted changes/i)
  assert.match(refused.text, /README\.md/)
  assert.match(refused.text, /api/)
  assert.match(refused.text, /preserved/i)
  assert.equal(await readFile(join(worktree, 'README.md'), 'utf8'), 'locally modified\n',
    'the tracked dirty file is never reset or overwritten')
  assert.equal(runGit(['status', '--porcelain'], worktree).trim(), 'M README.md')
  assert.equal(runGit(['stash', 'list'], worktree).trim(), '', 'nothing is stashed')
  assert.equal(await pathExists(worktree), true)
  assert.equal(await readFile(join(workspace, 'WORKSPACE.md'), 'utf8'), before)

  runGit(['checkout', '--', 'README.md'], worktree)
  await writeFile(join(worktree, 'notes.txt'), 'untracked work\n', 'utf8')
  const untracked = await callTool(ctx, agent, REPOSITORY_TOOL, { action: 'remove', repo: 'api' })
  assert.equal(untracked.isError, true)
  assert.match(untracked.text, /untracked files/i)
  assert.match(untracked.text, /notes\.txt/)
  assert.equal(await readFile(join(worktree, 'notes.txt'), 'utf8'), 'untracked work\n',
    'the untracked file is preserved')
  assert.equal(await readFile(join(workspace, 'WORKSPACE.md'), 'utf8'), before)

  // After the changes are cleaned up, the same removal succeeds.
  await rm(join(worktree, 'notes.txt'))
  assert.equal(runGit(['status', '--porcelain'], worktree).trim(), '')
  const clean = await callTool(ctx, agent, REPOSITORY_TOOL, { action: 'remove', repo: 'api' })
  assert.equal(clean.isError, false, clean.text)
  assert.equal(await pathExists(worktree), false)
  assert.deepEqual((await tableSlots(workspace)).map(row => row.slot), ['contract', 'upstream'])
})

test('an unknown repository is refused without touching the table or any worktree', async () => {
  const { workspace, agent } = await createV2Workspace('remove-unknown')
  const before = await readFile(join(workspace, 'WORKSPACE.md'), 'utf8')
  const refused = await callTool(ctx, agent, REPOSITORY_TOOL, { action: 'remove', repo: 'ghost' })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /not listed in the Workspace repository table/i)
  assert.equal(await readFile(join(workspace, 'WORKSPACE.md'), 'utf8'), before)
  assert.equal(await pathExists(join(workspace, 'api')), true)
  assert.equal(await pathExists(join(workspace, 'contract')), true)
  assert.equal(await pathExists(join(workspace, 'upstream')), true)

  const missing = await callPanel(ctx, agent, { action: 'remove-repository' })
  assert.equal(missing.ok, false)
  assert.match(missing.text, /repo is required for remove-repository/i)
})

test('removing from a legacy four-column table upgrades the table to v2 and keeps the remaining row', async () => {
  const base = await freshDir('remove-legacy')
  const workspace = join(base, 'workspace')
  const repos = [
    { slot: 'api', main: join(base, 'api-main'), branch: 'feature/legacy-api' },
    { slot: 'web', main: join(base, 'web-main'), branch: 'feature/legacy-web' },
  ]
  await createWorkbenchWorkspace(workspace, { title: 'legacy workbench', repos })
  const agent = await newAgent('remove-legacy-main', base)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  const root = await realpath(workspace)
  const before = await readFile(join(root, 'WORKSPACE.md'), 'utf8')
  assert.equal(before.includes('workbench-repo-table'), false, 'the fixture starts as a legacy four-column table')

  const removed = await callTool(ctx, agent, REPOSITORY_TOOL, { action: 'remove', repo: 'api' })
  assert.equal(removed.isError, false, removed.text)
  assert.equal(await pathExists(join(root, 'api')), false)
  assert.equal(await pathExists(join(root, 'web')), true)
  const after = await readFile(join(root, 'WORKSPACE.md'), 'utf8')
  assert.match(after, /<!-- workbench-repo-table: v2 -->/)
  const rows = (await tableSlots(root))
  assert.deepEqual(rows.map(row => row.slot), ['web'])
  assert.equal(rows[0].type, 'dev', 'a row from the legacy table is read and written as dev')
  assert.equal(rows[0].branch, 'feature/legacy-web')
})

test('a standalone clone repository is removed by deleting its directory, not only linked worktrees', async () => {
  const base = await freshDir('remove-clone')
  const workspace = join(base, 'workspace')
  await createWorkbenchWorkspace(workspace, { title: 'clone workbench', repos: [] })
  const source = await createGitRepo(join(base, 'vendor-main'))
  runGit(['clone', '-q', source, join(workspace, 'vendor')], base)
  await writeFile(join(workspace, 'WORKSPACE.md'), workspaceIndexV2('clone workbench', [{
    slot: 'vendor',
    type: 'reference',
    repository: 'vendor-main',
    branch: 'main',
  }]), 'utf8')
  const agent = await newAgent('remove-clone-main', base)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  const root = await realpath(workspace)
  assert.equal(await pathExists(join(root, 'vendor', '.git')), true)

  const removed = await callTool(ctx, agent, REPOSITORY_TOOL, { action: 'remove', repo: 'vendor' })
  assert.equal(removed.isError, false, removed.text)
  assert.equal(removed.result.value.type, 'reference')
  assert.equal(removed.result.value.worktreeRemoved, true)
  assert.equal(await pathExists(join(root, 'vendor')), false)
  assert.deepEqual((await tableSlots(root)).map(row => row.slot), [])
  assert.equal(await pathExists(root), true, 'the workspace root itself stays')
})
