import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import {
  callPanel,
  callTool,
  createGitRepo,
  runGit,
  snapshotDirectory,
} from './helpers/workspace-fixture.mjs'

const WORKSPACE_TOOL = 'superagent_workspace'
const BRANCH = 'feat/migration-preview'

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

async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

function legacyWorkspaceIndex(title, options = {}) {
  const devRows = options.devRows ?? []
  const referenceRows = options.referenceRows ?? []
  const devBody = devRows
    .map(row => `| \`${row.slot}\` | \`${row.repository}\` | \`${row.branch}\` | \`${row.slot}\` |`)
    .join('\n')
  const referenceBody = referenceRows
    .map(row => `| \`${row.slot}\` | \`${row.branch}\` | - | 只读参考 |`)
    .join('\n')
  return `# ${title}

## 仓库工作树

| Worktree | 真实仓库 | 分支 | 目录 |
| --- | --- | --- | --- |
${devBody}

## 参考仓库（只读）

| Slot | 分支 | 真实仓库 | 说明 |
| --- | --- | --- | --- |
${referenceBody}

## 文档

- （尚未写入文档）
`
}

/** Materialize the feat-llm-evaluation-v2-shaped old workbench directory. */
async function createOldWorkbench(base) {
  const oldRoot = join(base, 'feat-llm-evaluation-v2')
  const sources = join(base, 'sources')
  await mkdir(oldRoot, { recursive: true })
  await mkdir(sources, { recursive: true })
  const contract = await createGitRepo(join(sources, 'taichu-infra-api'))
  const reference = await createGitRepo(join(sources, 'taichu-model-service'))
  const dev = await createGitRepo(join(sources, 'taichu-studio'))
  runGit(['worktree', 'add', '-q', '-b', BRANCH, join(oldRoot, 'taichu-infra-api')], contract)
  runGit(['worktree', 'add', '-q', '-b', BRANCH, join(oldRoot, 'taichu-studio')], dev)
  await mkdir(join(oldRoot, 'refs'), { recursive: true })
  runGit(['worktree', 'add', '-q', '--detach', join(oldRoot, 'refs', 'taichu-model-service.git'), 'main'], reference)
  await writeFile(join(oldRoot, 'WORKSPACE.md'), legacyWorkspaceIndex('feat-llm-evaluation-v2', {
    devRows: [
      { slot: 'taichu-infra-api', repository: 'taichu-infra-api', branch: BRANCH },
      { slot: 'taichu-studio', repository: 'taichu-studio', branch: BRANCH },
    ],
    referenceRows: [{ slot: 'taichu-model-service.git', branch: 'main' }],
  }), 'utf8')
  await writeFile(join(oldRoot, '.dsh-workspace.json'), JSON.stringify({
    version: 1,
    refs: [{ slot: 'taichu-model-service.git', source: reference, branch: 'main', ref: 'origin/main' }],
    repos: { 'taichu-infra-api': { kind: 'contract' }, 'taichu-studio': { integrationBranch: 'dev' } },
  }, null, 2), 'utf8')
  return { oldRoot: await realpath(oldRoot), sources, contract, reference, dev }
}

test('the Agent tool previews a migration read-only: new Workspace plan plus every recognized row', async () => {
  const base = await mkdtemp(join(host.home, 'migration-preview-'))
  const { oldRoot, sources } = await createOldWorkbench(base)
  const target = join(base, 'feat-llm-evaluation-v2-next')
  const agent = await newAgent('migration-preview-main', base)

  const tool = ctx.tools.get(WORKSPACE_TOOL)
  assert.ok(tool.parameters.properties.target, 'the migrate action exposes the target path parameter')

  const before = await snapshotDirectory(oldRoot)
  const preview = await callTool(ctx, agent, WORKSPACE_TOOL, { action: 'migrate', path: oldRoot, target })
  assert.equal(preview.isError, false, preview.text)
  const value = preview.result.value
  assert.equal(value.action, 'migrate')
  assert.equal(value.migration.wrote, false)
  assert.equal(value.migration.sourceRoot, oldRoot)
  assert.equal(value.migration.workspace.path, target)
  assert.equal(value.migration.workspace.title, 'feat-llm-evaluation-v2')
  assert.deepEqual(value.migration.recognitions.map(level => level.priority), [1, 2, 3, 4, 5])
  assert.deepEqual(value.migration.recognitions.map(level => level.present), [false, true, true, true, true])

  const rows = new Map(value.migration.rows.map(row => [row.slot, row]))
  assert.deepEqual([...rows.keys()].sort(), ['taichu-infra-api', 'taichu-model-service', 'taichu-studio'])
  assert.equal(rows.get('taichu-infra-api').type, 'contract')
  assert.equal(rows.get('taichu-infra-api').branch, BRANCH)
  assert.equal(rows.get('taichu-infra-api').contractTag, '-')
  assert.equal(rows.get('taichu-model-service').type, 'reference')
  assert.equal(rows.get('taichu-model-service').directory, 'refs/taichu-model-service.git')
  assert.equal(rows.get('taichu-model-service').source, await realpath(join(sources, 'taichu-model-service')))
  assert.equal(rows.get('taichu-model-service').branch, 'main')
  assert.equal(rows.get('taichu-studio').type, 'dev')
  assert.equal(rows.get('taichu-studio').branch, BRANCH)
  assert.match(value.message, /Migration preview/)
  assert.match(value.message, /nothing was created/)

  assert.deepEqual(await snapshotDirectory(oldRoot), before, 'the preview leaves the old directory byte-identical')
  assert.equal(await pathExists(target), false, 'the preview creates no directory')
})

test('the panel command exposes the same read-only migration preview', async () => {
  const base = await mkdtemp(join(host.home, 'migration-preview-panel-'))
  const { oldRoot } = await createOldWorkbench(base)
  const target = join(base, 'next-workspace')
  const agent = await newAgent('migration-preview-panel-main', base)

  const before = await snapshotDirectory(oldRoot)
  const panel = await callPanel(ctx, agent, { action: 'migrate', path: oldRoot, target })
  assert.equal(panel.ok, true, panel.text)
  assert.equal(panel.value.preview.wrote, false)
  assert.deepEqual(panel.value.preview.rows.map(row => row.slot).sort(), [
    'taichu-infra-api', 'taichu-model-service', 'taichu-studio',
  ])
  assert.deepEqual(await snapshotDirectory(oldRoot), before)
  assert.equal(await pathExists(target), false)

  // The preview is a preview: asking it to create the new Workspace is refused.
  const unsupported = await callPanel(ctx, agent, { action: 'migrate', path: oldRoot, target, takeover: true })
  assert.equal(unsupported.ok, false)
  assert.match(unsupported.text, /migrate accepts only path, target, title, confirmed, and approvalToken/)

  // The token is mandatory for a confirmed apply and only accepted with it.
  const missingToken = await callPanel(ctx, agent, { action: 'migrate', path: oldRoot, target, confirmed: true })
  assert.equal(missingToken.ok, false)
  assert.match(missingToken.text, /approvalToken is required/)
  const tokenWithoutConfirmation = await callPanel(ctx, agent, {
    action: 'migrate',
    path: oldRoot,
    target,
    approvalToken: panel.value.preview.approvalToken,
  })
  assert.equal(tokenWithoutConfirmation.ok, false)
  assert.match(tokenWithoutConfirmation.text, /approvalToken is only accepted with confirmed: true/)
})

test('the panel command applies a confirmed migration with the preview approvalToken', async () => {
  const base = await mkdtemp(join(host.home, 'migration-apply-panel-'))
  const { oldRoot } = await createOldWorkbench(base)
  const target = join(base, 'next-workspace')
  const agent = await newAgent('migration-apply-panel-main', base)

  const before = await snapshotDirectory(oldRoot)
  const preview = await callPanel(ctx, agent, { action: 'migrate', path: oldRoot, target })
  assert.equal(preview.ok, true, preview.text)
  assert.equal(preview.value.preview.wrote, false)
  assert.match(preview.value.preview.approvalToken, /^migration-apply:v1:[0-9a-f]{64}$/u)

  const applied = await callPanel(ctx, agent, {
    action: 'migrate',
    path: oldRoot,
    target,
    confirmed: true,
    approvalToken: preview.value.preview.approvalToken,
  })
  assert.equal(applied.ok, true, applied.text)
  assert.equal(applied.value.preview.wrote, true)
  assert.equal(applied.value.workspace.root, await realpath(target))
  assert.equal(applied.value.workspace.origin, 'created')
  assert.notEqual(applied.value.workspace.planningSessionId, 'migration-apply-panel-main',
    'the apply caller is never bound')
  assert.equal(applied.value.binding.status, 'created')
  assert.ok(ctx.agents.get(applied.value.workspace.planningSessionId), 'the apply bound a live Domain Lead')
  assert.match(applied.value.message, /Migrated/u)

  assert.deepEqual(await snapshotDirectory(oldRoot), before, 'the apply leaves the old directory byte-identical')
  assert.equal(await pathExists(join(target, 'taichu-studio', '.git')), true, 'the rows were cloned into the new Workspace')
})
