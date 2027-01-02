import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  addWorktree,
  callPanel,
  callTool,
  createGitRepo,
  createWorkbenchWorkspace,
  runGit,
  snapshotDirectory,
  workspaceIndexV2,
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

/** Write one ready-for-agent ticket into a feature of the Workspace. */
async function writeTicket(workspace, feature, fileName) {
  const directory = join(workspace, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  await writeFile(
    join(directory, fileName),
    `# ${fileName.replace(/\.md$/u, '')}\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n**Execution:** pending\n\n`,
    'utf8',
  )
}

/**
 * Materialize an old workbench shaped like the real feat-llm-evaluation-v2
 * directory: dev, contract, and reference repositories recognized through
 * .dsh-workspace.json, the legacy tables, and the root Git worktrees.
 */
async function createMigratableWorkbench(label) {
  const base = await freshDir(label)
  const sources = join(base, 'sources')
  await mkdir(sources, { recursive: true })
  const apiSource = await createGitRepo(join(sources, 'api-main'))
  const contractSource = await createGitRepo(join(sources, 'contract-main'))
  const refSource = await createGitRepo(join(sources, 'ref-main'))
  const studioSource = await createGitRepo(join(sources, 'studio-main'))
  const oldRoot = join(base, `old-workbench-${label}`)
  await mkdir(oldRoot, { recursive: true })
  addWorktree(apiSource, join(oldRoot, 'api'), 'feat/migrate-api')
  addWorktree(contractSource, join(oldRoot, 'contract'), 'feat/migrate-contract')
  addWorktree(studioSource, join(oldRoot, 'studio'), 'feat/migrate-studio')
  await mkdir(join(oldRoot, 'refs'), { recursive: true })
  runGit(['clone', '--quiet', refSource, join(oldRoot, 'refs', 'ref-repo.git')], base)
  await writeFile(join(oldRoot, 'WORKSPACE.md'), [
    '# old-workbench',
    '',
    '## 仓库工作树',
    '',
    '| Worktree | 真实仓库 | 分支 | 目录 |',
    '| --- | --- | --- | --- |',
    '| `api` | `api-main` | `feat/migrate-api` | `api` |',
    '',
    '## 参考仓库（只读）',
    '',
    '| Slot | 分支 | 真实仓库 | 说明 |',
    '| --- | --- | --- | --- |',
    '| `ref-repo.git` | `main` | - | 只读参考 |',
    '',
  ].join('\n'), 'utf8')
  await writeFile(join(oldRoot, '.dsh-workspace.json'), JSON.stringify({
    version: 1,
    refs: [{ slot: 'ref-repo.git', source: refSource, branch: 'main' }],
    repos: {
      api: { kind: 'contract' },
      contract: { kind: 'contract' },
    },
  }, null, 2), 'utf8')
  const agent = await newAgent(`${label}-main`, base)
  return { base, oldRoot, target: join(base, 'next-workspace'), agent, apiSource, contractSource, refSource, studioSource }
}

test('the confirmed migrate apply clones every recognized row into the new Workspace root with its type and branch', async () => {
  const { base, oldRoot, target, agent } = await createMigratableWorkbench('migrate-apply')
  const before = await snapshotDirectory(oldRoot)

  const preview = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'migrate', path: oldRoot, target })
  assert.equal(preview.isError, false, preview.text)
  const previewValue = preview.result.value
  assert.equal(previewValue.wrote, false)
  assert.equal(await pathExists(target), false, 'the preview creates no directory')
  assert.deepEqual(await snapshotDirectory(oldRoot), before, 'the preview leaves the old directory byte-identical')
  assert.match(previewValue.migration.approvalToken, /^migration-apply:v1:[0-9a-f]{64}$/u)
  assert.deepEqual(previewValue.migration.rows.map(row => `${row.slot}:${row.type}:${row.branch}`).sort(), [
    'api:contract:feat/migrate-api',
    'contract:contract:feat/migrate-contract',
    'ref-repo:reference:main',
    'studio:dev:feat/migrate-studio',
  ])

  const applied = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'migrate',
    path: oldRoot,
    target,
    confirmed: true,
    approvalToken: previewValue.migration.approvalToken,
  })
  assert.equal(applied.isError, false, applied.text)
  const value = applied.result.value
  assert.equal(value.wrote, true)
  assert.equal(value.migration.wrote, true)
  const root = await realpath(target)
  assert.equal(value.workspace.root, root)
  assert.equal(value.workspace.title, 'old-workbench-migrate-apply')
  assert.equal(value.workspace.origin, 'created')
  assert.notEqual(value.workspace.planningSessionId, 'migrate-apply-main', 'the migration caller is never bound')
  assert.equal(value.workspace.initEligible, false)
  assert.equal(ctx.workingDirectory.get(agent.session), base, 'the migration caller keeps its cwd')
  assert.ok(ctx.agents.get(value.workspace.planningSessionId), 'the migration bound a live Domain Lead')

  assert.deepEqual(value.repositories.map(row => `${row.slot}:${row.type}:${row.branch}`), [
    'api:contract:feat/migrate-api',
    'contract:contract:feat/migrate-contract',
    'ref-repo:reference:main',
    'studio:dev:feat/migrate-studio',
  ])
  for (const slot of ['api', 'contract', 'ref-repo', 'studio']) {
    assert.equal(await pathExists(join(root, slot, '.git')), true, `${slot} was cloned into the new Workspace root`)
  }
  assert.equal(runGit(['rev-parse', '--abbrev-ref', 'HEAD'], join(root, 'api')).trim(), 'feat/migrate-api')
  assert.equal(runGit(['rev-parse', '--abbrev-ref', 'HEAD'], join(root, 'contract')).trim(), 'feat/migrate-contract')
  assert.equal(runGit(['rev-parse', '--abbrev-ref', 'HEAD'], join(root, 'ref-repo')).trim(), 'main')
  assert.equal(runGit(['rev-parse', '--abbrev-ref', 'HEAD'], join(root, 'studio')).trim(), 'feat/migrate-studio')

  const table = await readFile(join(root, 'WORKSPACE.md'), 'utf8')
  assert.match(table, /<!-- workbench-repo-table: v2 -->/u)
  assert.match(table, /\| `api` \| contract \| [^\n|]+ \| `feat\/migrate-api` \| - \| `api` \|/u)
  assert.match(table, /\| `contract` \| contract \| [^\n|]+ \| `feat\/migrate-contract` \| - \| `contract` \|/u)
  assert.match(table, /\| `ref-repo` \| reference \| [^\n|]+ \| `main` \| - \| `ref-repo` \|/u)
  assert.match(table, /\| `studio` \| dev \| [^\n|]+ \| `feat\/migrate-studio` \| - \| `studio` \|/u)

  const inspected = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'inspect', path: root })
  assert.equal(inspected.isError, false, inspected.text)
  const layout = inspected.result.value.layout
  assert.equal(layout.valid, true)
  assert.equal(layout.repositoryTableVersion, 2)
  assert.deepEqual(
    layout.repos.filter(repo => repo.listed)
      .map(repo => `${repo.slot}:${repo.type}:${repo.branch}`)
      .sort(),
    [
      'api:contract:feat/migrate-api',
      'contract:contract:feat/migrate-contract',
      'ref-repo:reference:main',
      'studio:dev:feat/migrate-studio',
    ],
  )

  // A reference row lands in the table but never enters the writable allocation.
  const migratedLead = ctx.agents.get(value.workspace.planningSessionId)
  assert.ok(migratedLead, 'the migration bound a live Domain Lead')
  await writeTicket(root, 'demo', '10-build-widget.md')
  const taskRoot = join(root, '.scratch', 'demo', 'worktrees', '10-build-widget')
  const refused = await callTool(ctx, migratedLead, TASK_TOOL, {
    action: 'create_worktree',
    feature: 'demo',
    task: 'demo/10',
    repos: ['ref-repo'],
  })
  assert.equal(refused.isError, true, refused.text)
  assert.match(refused.text, /reference/i)
  assert.match(refused.text, /read-only/i)
  assert.equal(await pathExists(taskRoot), false, 'no task worktree is allocated for a reference row')

  assert.deepEqual(await snapshotDirectory(oldRoot), before, 'the old directory is byte-identical after the apply')
})

/** Attach an integrationBranch to a slot of an old workbench's metadata. */
async function patchMetadataRepos(oldRoot, patch) {
  const metadataPath = join(oldRoot, '.dsh-workspace.json')
  const metadata = JSON.parse(await readFile(metadataPath, 'utf8'))
  metadata.repos = { ...metadata.repos, ...patch }
  await writeFile(metadataPath, JSON.stringify(metadata, null, 2), 'utf8')
}

test('an integrationBranch never overrides the worktree branch the preview and the clone use', async () => {
  const { oldRoot, target, agent, studioSource } = await createMigratableWorkbench('migrate-integration-physical')
  runGit(['branch', 'dev'], studioSource)
  await patchMetadataRepos(oldRoot, { studio: { kind: 'dev', integrationBranch: 'dev' } })

  const preview = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'migrate', path: oldRoot, target })
  assert.equal(preview.isError, false, preview.text)
  const previewValue = preview.result.value.migration
  const studio = previewValue.rows.find(row => row.slot === 'studio')
  assert.ok(studio)
  assert.equal(studio.branch, 'feat/migrate-studio', 'the preview shows the old worktree branch, not integrationBranch')
  assert.equal(studio.branchSource, 'worktree')
  assert.ok(
    previewValue.warnings.some(warning => /studio".*integrationBranch "dev" was not used/.test(warning)),
    'the preview says the recorded integrationBranch was not used',
  )

  const applied = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'migrate',
    path: oldRoot,
    target,
    confirmed: true,
    approvalToken: previewValue.approvalToken,
  })
  assert.equal(applied.isError, false, applied.text)
  const root = await realpath(target)
  assert.equal(runGit(['rev-parse', '--abbrev-ref', 'HEAD'], join(root, 'studio')).trim(), 'feat/migrate-studio')
  const table = await readFile(join(root, 'WORKSPACE.md'), 'utf8')
  assert.match(table, /\| `studio` \| dev \| [^\n|]+ \| `feat\/migrate-studio` \| - \| `studio` \|/u)
  assert.doesNotMatch(table, /\| `studio` \| dev \| [^\n|]+ \| `dev` \|/u,
    'the table never records the unused integrationBranch')
})

test('a detached worktree falls back to integrationBranch, and the preview and checkout agree', async () => {
  const base = await freshDir('migrate-integration-fallback')
  const sources = join(base, 'sources')
  await mkdir(sources, { recursive: true })
  const svcSource = await createGitRepo(join(sources, 'svc-source'))
  runGit(['branch', 'dev'], svcSource)
  const oldRoot = join(base, 'old-workbench')
  await mkdir(oldRoot, { recursive: true })
  runGit(['worktree', 'add', '-q', '--detach', join(oldRoot, 'svc'), 'main'], svcSource)
  await writeFile(join(oldRoot, '.dsh-workspace.json'), JSON.stringify({
    version: 1,
    repos: { svc: { kind: 'dev', integrationBranch: 'dev' } },
  }, null, 2), 'utf8')
  const target = join(base, 'next-workspace')
  const agent = await newAgent('migrate-integration-fallback-main', base)

  const preview = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'migrate', path: oldRoot, target })
  assert.equal(preview.isError, false, preview.text)
  const previewValue = preview.result.value.migration
  const svc = previewValue.rows.find(row => row.slot === 'svc')
  assert.ok(svc)
  assert.equal(svc.branch, 'dev')
  assert.equal(svc.branchSource, 'integration-branch', 'the preview marks the integration-branch fallback')
  assert.match(preview.result.value.message, /integration branch: will check out integration branch dev/u)

  const applied = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'migrate',
    path: oldRoot,
    target,
    confirmed: true,
    approvalToken: previewValue.approvalToken,
  })
  assert.equal(applied.isError, false, applied.text)
  const root = await realpath(target)
  assert.equal(runGit(['rev-parse', '--abbrev-ref', 'HEAD'], join(root, 'svc')).trim(), 'dev')
  const table = await readFile(join(root, 'WORKSPACE.md'), 'utf8')
  assert.match(table, /\| `svc` \| dev \| [^\n|]+ \| `dev` \| - \| `svc` \|/u)
})

test('a tag named as the branch fails the HEAD assertion, reports repository-add-branch-mismatch and rolls back', async () => {
  const { base, workspace, agent } = await createAddableWorkspace('add-branch-mismatch')
  const sources = join(base, 'sources')
  await mkdir(sources, { recursive: true })
  const good = await createSource(sources, 'mismatch-good')
  const tagged = await createSource(sources, 'mismatch-tagged')
  runGit(['tag', 'release-tag'], tagged)
  const beforeTable = await readFile(join(workspace, 'WORKSPACE.md'), 'utf8')
  const entriesBefore = (await readdir(workspace)).sort()

  const failed = await callPanel(ctx, agent, {
    action: 'add-repositories',
    path: workspace,
    repositories: [
      { type: 'dev', source: good, slot: 'good' },
      { type: 'dev', source: tagged, branch: 'release-tag', slot: 'tagged' },
    ],
  })
  assert.equal(failed.ok, false)
  const envelope = JSON.parse(failed.text)
  assert.equal(envelope.error.code, 'repository-add-branch-mismatch')
  assert.match(envelope.error.message, /release-tag/u)
  assert.match(envelope.error.message, /detached HEAD/u)
  assert.match(envelope.error.message, /not written/u)

  assert.equal(await readFile(join(workspace, 'WORKSPACE.md'), 'utf8'), beforeTable)
  assert.deepEqual((await readdir(workspace)).sort(), entriesBefore)
  assert.equal(await pathExists(join(workspace, 'good')), false, 'the good row does not survive the rollback')
  assert.equal(await pathExists(join(workspace, 'tagged')), false)
})

test('the table write re-checks every slot HEAD and refuses a branch that moved after cloning', async () => {
  const { base, workspace, agent } = await createAddableWorkspace('add-prewrite-guard')
  const sources = join(base, 'sources')
  await mkdir(sources, { recursive: true })
  const first = await createSource(sources, 'prewrite-first', ['stable', 'other-branch'])
  const second = await createSource(sources, 'prewrite-second')

  // A test-only post-checkout hook: while the second clone runs, move the first
  // clone off its requested branch. The post-clone assertion has already passed
  // by then, so only the gate right before the table write can notice it.
  const hooks = join(base, 'hooks')
  await mkdir(hooks, { recursive: true })
  await writeFile(join(hooks, 'post-checkout'), [
    '#!/bin/sh',
    '[ -n "$DSH_TEST_PREWRITE_FIRST" ] || exit 0',
    '[ -n "$DSH_TEST_PREWRITE_BUSY" ] && exit 0',
    'top=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0',
    '[ "$top" = "$DSH_TEST_PREWRITE_FIRST" ] && exit 0',
    'export DSH_TEST_PREWRITE_BUSY=1',
    'env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE '
      + 'git -C "$DSH_TEST_PREWRITE_FIRST" checkout -q other-branch || exit 0',
    '',
  ].join('\n'), 'utf8')
  await chmod(join(hooks, 'post-checkout'), 0o755)

  const saved = {
    count: process.env.GIT_CONFIG_COUNT,
    key: process.env.GIT_CONFIG_KEY_0,
    value: process.env.GIT_CONFIG_VALUE_0,
    first: process.env.DSH_TEST_PREWRITE_FIRST,
    busy: process.env.DSH_TEST_PREWRITE_BUSY,
  }
  process.env.GIT_CONFIG_COUNT = '1'
  process.env.GIT_CONFIG_KEY_0 = 'core.hooksPath'
  process.env.GIT_CONFIG_VALUE_0 = hooks
  process.env.DSH_TEST_PREWRITE_FIRST = join(workspace, 'first')
  delete process.env.DSH_TEST_PREWRITE_BUSY
  const beforeTable = await readFile(join(workspace, 'WORKSPACE.md'), 'utf8')
  const entriesBefore = (await readdir(workspace)).sort()
  try {
    const failed = await callPanel(ctx, agent, {
      action: 'add-repositories',
      path: workspace,
      repositories: [
        { type: 'dev', source: first, branch: 'stable', slot: 'first' },
        { type: 'dev', source: second, branch: 'main', slot: 'second' },
      ],
    })
    assert.equal(failed.ok, false, failed.text)
    const envelope = JSON.parse(failed.text)
    assert.equal(envelope.error.code, 'repository-add-branch-mismatch')
    assert.match(envelope.error.message, /right before writing WORKSPACE\.md/u)
    assert.match(envelope.error.message, /"other-branch"/u)
  } finally {
    for (const [key, value] of [
      ['GIT_CONFIG_COUNT', saved.count],
      ['GIT_CONFIG_KEY_0', saved.key],
      ['GIT_CONFIG_VALUE_0', saved.value],
      ['DSH_TEST_PREWRITE_FIRST', saved.first],
      ['DSH_TEST_PREWRITE_BUSY', saved.busy],
    ]) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }

  assert.equal(await readFile(join(workspace, 'WORKSPACE.md'), 'utf8'), beforeTable)
  assert.deepEqual((await readdir(workspace)).sort(), entriesBefore)
  assert.equal(await pathExists(join(workspace, 'first')), false)
  assert.equal(await pathExists(join(workspace, 'second')), false)
})

test('a failed migration row rolls the whole apply back: no new Workspace, no table, no registration', async () => {
  const { base, oldRoot, target, agent, apiSource } = await createMigratableWorkbench('migrate-rollback')
  const metadataPath = join(oldRoot, '.dsh-workspace.json')
  const metadata = JSON.parse(await readFile(metadataPath, 'utf8'))
  metadata.repos['z-broken'] = { kind: 'dev', source: apiSource, branch: 'no-such-branch' }
  await writeFile(metadataPath, JSON.stringify(metadata, null, 2), 'utf8')
  const before = await snapshotDirectory(oldRoot)

  const preview = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'migrate', path: oldRoot, target })
  assert.equal(preview.isError, false, preview.text)
  const previewValue = preview.result.value
  assert.ok(previewValue.migration.rows.some(row => row.slot === 'z-broken'))

  const applied = await callTool(ctx, agent, WORKSPACE_TOOL, {
    action: 'migrate',
    path: oldRoot,
    target,
    confirmed: true,
    approvalToken: previewValue.migration.approvalToken,
  })
  assert.equal(applied.isError, true, applied.text)
  assert.match(applied.text, /Migration row 4/u)
  assert.match(applied.text, /z-broken/u)
  assert.match(applied.text, /could not be fetched/u)
  assert.match(applied.text, /was removed/u)
  assert.match(applied.text, /old Workbench directory was not modified/u)
  assert.equal(await pathExists(target), false, 'no half-built new Workspace is left behind')

  const listed = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'list' })
  assert.equal(listed.isError, false, listed.text)
  assert.equal(listed.result.value.workspaces.some(workspace => workspace.root === target), false)
  assert.equal(await realpath(ctx.workingDirectory.get(agent.session)), await realpath(base))

  // No partially cloned slot and no table row survives anywhere in the new path.
  assert.equal(await pathExists(join(target, 'api')), false)
  assert.equal(await pathExists(join(target, 'WORKSPACE.md')), false)
  assert.deepEqual(await snapshotDirectory(oldRoot), before, 'the old directory is byte-identical after the rollback')
})

test('a rollback after Domain Lead binding removes that Session from the Domain Lead tool surface', async () => {
  const { base, oldRoot, target, agent } = await createMigratableWorkbench('migrate-rollback-role')
  const preview = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'migrate', path: oldRoot, target })
  assert.equal(preview.isError, false, preview.text)

  const { WorkspaceStore } = await import(pathToFileURL(join(host.workspace, 'lib', 'workspace-store.js')).href)
  const store = new WorkspaceStore()
  const knownRoots = new Set(Object.keys((await store.read()).workspaces))
  const originalRead = WorkspaceStore.prototype.read
  let failOnce = true
  // Fail the first read after resolveDomainLead has durably bound a new Domain
  // Lead and the role listener has applied its tools. This is the window where
  // rollback deletes the binding but the live Session still carries its mask.
  WorkspaceStore.prototype.read = async function patchedRead() {
    const state = await originalRead.call(this)
    // Trigger the failure at migrateApply's own post-binding read, not at a
    // concurrent handover/context read whose error a listener would absorb.
    if (failOnce && new Error().stack?.includes('migrateApply') === true) {
      const record = Object.values(state.workspaces)
        .find(candidate => !knownRoots.has(candidate.root) && candidate.planningSessionId !== undefined)
      const lead = record === undefined ? undefined : ctx.agents.get(record.planningSessionId)
      if (lead !== undefined && ctx.tools.getAll(lead).some(tool => tool.name.startsWith('superagent_'))) {
        failOnce = false
        throw new Error('injected read failure after Domain Lead binding')
      }
    }
    return state
  }

  const initialAgentIds = new Set(ctx.agents.list().map(entry => String(entry.id)))
  let applied
  try {
    applied = await callTool(ctx, agent, WORKSPACE_TOOL, {
      action: 'migrate',
      path: oldRoot,
      target,
      confirmed: true,
      approvalToken: preview.result.value.migration.approvalToken,
    })
  } finally {
    WorkspaceStore.prototype.read = originalRead
  }
  assert.equal(applied.isError, true, applied.text)
  assert.match(applied.text, /injected read failure after Domain Lead binding/u)

  const rolledBack = Object.values((await new WorkspaceStore().read()).workspaces)
    .find(record => record.root === target)
  assert.equal(rolledBack, undefined, 'the rolled-back record no longer binds any Domain Lead')

  const rolledBackLead = ctx.agents.list()
    .find(entry => !initialAgentIds.has(String(entry.id)) && entry.session.header.origin !== 'subagent')
  assert.ok(rolledBackLead, 'the binding rollback leaves the created Session live for role cleanup')
  assert.deepEqual(
    ctx.tools.getAll(rolledBackLead).map(tool => tool.name).filter(name => name.startsWith('superagent_')),
    [],
    'rollback returns the created Session to the ordinary unbound tool surface',
  )
  const denied = await callTool(ctx, rolledBackLead, 'superagent_status', {})
  assert.equal(denied.isError, true)
  assert.equal(denied.result.error?.info?.code, 'ORDINARY_SESSION_PLUGIN_TOOL_FORBIDDEN')
  assert.equal(await pathExists(join(target, 'WORKSPACE.md')), false)
  assert.equal(await realpath(ctx.workingDirectory.get(agent.session)), await realpath(base))
})
