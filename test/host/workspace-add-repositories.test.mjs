import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises'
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

const WORKSPACE_TOOL = 'superagent_workspace'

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

async function createSource(base, name, branches = []) {
  const directory = join(base, name)
  await createGitRepo(directory)
  for (const branch of branches) runGit(['branch', branch], directory)
  return directory
}

/** Create a bound Workspace whose WORKSPACE.md carries an empty marked v2 table. */
async function createAddableWorkspace(label) {
  const base = await freshDir(label)
  const workspace = join(base, 'workspace')
  await createWorkbenchWorkspace(workspace, { title: label, repos: [] })
  await writeFile(join(workspace, 'WORKSPACE.md'), workspaceIndexV2(label, []), 'utf8')
  const agent = await newAgent(`${label}-main`, base)
  const entered = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'enter', path: workspace })
  assert.equal(entered.isError, false, entered.text)
  return { base, workspace: await realpath(workspace), agent }
}

test('the Agent tool bulk-adds dev, contract, and reference repositories: worktrees land under the root and the table is written', async () => {
  const { base, workspace, agent } = await createAddableWorkspace('add-bulk')
  const sources = join(base, 'sources')
  await mkdir(sources, { recursive: true })
  const dev = await createSource(sources, 'svc-dev', ['feature/dev'])
  const contract = await createSource(sources, 'contract-repo')
  const reference = await createSource(sources, 'ref-repo')

  const added = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'add-repositories',
    repositories: [
      { type: 'dev', source: dev, branch: 'feature/dev' },
      { type: 'contract', source: contract, slot: 'contract-slot' },
      { type: 'reference', source: reference, branch: 'main' },
    ],
  })
  assert.equal(added.isError, false, added.text)
  const value = added.result.value
  assert.equal(value.action, 'add-repositories')
  assert.deepEqual(value.repositories.map(repository => repository.slot), ['svc-dev', 'contract-slot', 'ref-repo'])
  assert.deepEqual(value.repositories.map(repository => repository.type), ['dev', 'contract', 'reference'])
  assert.deepEqual(value.repositories.map(repository => repository.branch), ['feature/dev', 'main', 'main'])

  assert.equal(runGit(['rev-parse', '--abbrev-ref', 'HEAD'], join(workspace, 'svc-dev')).trim(), 'feature/dev')
  assert.equal(runGit(['rev-parse', '--abbrev-ref', 'HEAD'], join(workspace, 'contract-slot')).trim(), 'main')
  assert.equal(await readFile(join(workspace, 'svc-dev', 'README.md'), 'utf8'), '# fixture\n')
  assert.equal(await pathExists(join(workspace, 'svc-dev', '.git')), true)
  assert.equal(await pathExists(join(workspace, 'contract-slot', '.git')), true)
  assert.equal(await pathExists(join(workspace, 'ref-repo', '.git')), true)

  const table = await readFile(join(workspace, 'WORKSPACE.md'), 'utf8')
  assert.match(table, /\| `svc-dev` \| dev \|/)
  assert.match(table, /\| `contract-slot` \| contract \|/)
  assert.match(table, /\| `ref-repo` \| reference \|/)

  const inspected = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'inspect', path: workspace })
  assert.equal(inspected.isError, false, inspected.text)
  const layout = inspected.result.value.layout
  assert.equal(layout.valid, true)
  assert.deepEqual(
    layout.repos.filter(repo => repo.listed).map(repo => `${repo.slot}:${repo.type}:${repo.branch}`),
    ['svc-dev:dev:feature/dev', 'contract-slot:contract:main', 'ref-repo:reference:main'],
  )

  // A later default slot that collides with the table gets the -2 suffix.
  const again = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'add-repositories',
    repositories: [{ type: 'dev', source: dev }],
  })
  assert.equal(again.isError, false, again.text)
  assert.equal(again.result.value.repositories[0].slot, 'svc-dev-2')
  assert.equal(await pathExists(join(workspace, 'svc-dev-2', '.git')), true)
})

test('the panel command accepts a bulk form and a file:// URL source', async () => {
  const { base, workspace, agent } = await createAddableWorkspace('add-panel')
  const sources = join(base, 'sources')
  await mkdir(sources, { recursive: true })
  const panelA = await createSource(sources, 'panel-a')
  const panelB = await createSource(sources, 'panel-b', ['release'])
  const bare = join(base, 'bare-url.git')
  runGit(['clone', '--bare', panelA, bare], base)
  const url = pathToFileURL(bare).href

  const panel = await callPanel(ctx, agent, {
    action: 'add-repositories',
    path: workspace,
    repositories: [
      { type: 'dev', source: panelA },
      { type: 'contract', source: panelB, branch: 'release' },
    ],
  })
  assert.equal(panel.ok, true, panel.text)
  assert.deepEqual(panel.value.repositories.map(repository => repository.slot), ['panel-a', 'panel-b'])
  assert.equal(panel.value.repositories[1].branch, 'release')
  assert.equal(await pathExists(join(workspace, 'panel-a', '.git')), true)

  const viaUrl = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'add-repositories',
    repositories: [{ type: 'reference', source: url, slot: 'from-url' }],
  })
  assert.equal(viaUrl.isError, false, viaUrl.text)
  assert.equal(viaUrl.result.value.repositories[0].repository, url)
  assert.equal(runGit(['rev-parse', '--abbrev-ref', 'HEAD'], join(workspace, 'from-url')).trim(), 'main')

  const table = await readFile(join(workspace, 'WORKSPACE.md'), 'utf8')
  assert.ok(table.includes(url))
  assert.match(table, /\| `from-url` \| reference \|/)
})

test('a failed row rolls back the whole batch: WORKSPACE.md and the workspace root stay exactly as before', async () => {
  const { base, workspace, agent } = await createAddableWorkspace('add-rollback')
  const sources = join(base, 'sources')
  await mkdir(sources, { recursive: true })
  const good = await createSource(sources, 'rollback-good')
  const bad = await createSource(sources, 'rollback-bad')
  const before = await readFile(join(workspace, 'WORKSPACE.md'), 'utf8')
  const entriesBefore = (await readdir(workspace)).sort()

  const failed = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'add-repositories',
    repositories: [
      { type: 'dev', source: good },
      { type: 'dev', source: bad, branch: 'missing-branch' },
    ],
  })
  assert.equal(failed.isError, true, failed.text)
  assert.match(failed.text, /could not be fetched/)
  assert.match(failed.text, /not written/)
  assert.match(failed.text, /removed/)
  assert.equal(await readFile(join(workspace, 'WORKSPACE.md'), 'utf8'), before)
  assert.deepEqual((await readdir(workspace)).sort(), entriesBefore)
  assert.equal(await pathExists(join(workspace, 'rollback-good')), false)
  assert.equal(await pathExists(join(workspace, 'rollback-bad')), false)

  const panelFailed = await callPanel(ctx, agent, {
    action: 'add-repositories',
    path: workspace,
    repositories: [
      { type: 'dev', source: good },
      { type: 'dev', source: bad, branch: 'missing-branch' },
    ],
  })
  assert.equal(panelFailed.ok, false)
  assert.equal(JSON.parse(panelFailed.text).error.code, 'repository-add-failed')
  assert.equal(await readFile(join(workspace, 'WORKSPACE.md'), 'utf8'), before)
  assert.deepEqual((await readdir(workspace)).sort(), entriesBefore)

  // The same Workspace still accepts a valid batch after the rolled-back one.
  const afterFailure = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'add-repositories',
    repositories: [{ type: 'dev', source: good }],
  })
  assert.equal(afterFailure.isError, false, afterFailure.text)
  assert.equal(await pathExists(join(workspace, 'rollback-good', '.git')), true)
})
