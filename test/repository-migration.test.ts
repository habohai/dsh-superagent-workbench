import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import {
  MIGRATION_PRIORITY_LEVELS,
  RepositoryMigrationError,
  canonicalMigrationTargetPath,
  flattenMigrationSlot,
  inspectWorkbenchMigration,
  isWithinMigrationRoot,
  migrationApprovalToken,
  migrationRepositoryRequests,
  migrationSourceFromGitDir,
  renderMigrationPreview,
} from '../src/repository-migration.js'
import type { MigrationRepositoryRow } from '../src/repository-migration.js'

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Migration Test',
      GIT_AUTHOR_EMAIL: 'migration-test@example.invalid',
      GIT_COMMITTER_NAME: 'Migration Test',
      GIT_COMMITTER_EMAIL: 'migration-test@example.invalid',
    },
  })
}

/** Create one ordinary Git repository with a committed file. */
async function createGitRepo(directory: string, branch = 'main'): Promise<string> {
  await mkdir(directory, { recursive: true })
  git(['init', '-q', '-b', branch], directory)
  await writeFile(join(directory, 'README.md'), '# fixture\n', 'utf8')
  git(['add', '.'], directory)
  git(['commit', '-q', '-m', 'initial'], directory)
  return directory
}

/** Add one linked worktree on a new branch. */
function addWorktree(repository: string, path: string, branch: string): void {
  mkdirSync(dirname(path), { recursive: true })
  git(['worktree', 'add', '-q', '-b', branch, path], repository)
}

/** Add one linked worktree checked out at a detached HEAD. */
function addDetachedWorktree(repository: string, path: string, ref: string): void {
  mkdirSync(dirname(path), { recursive: true })
  git(['worktree', 'add', '-q', '--detach', path, ref], repository)
}

/** Snapshot every file body and directory entry under one root. */
async function snapshot(root: string, prefix = ''): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const entries = await readdir(join(root, prefix), { withFileTypes: true })
  for (const entry of [...entries].sort((left, right) => left.name.localeCompare(right.name))) {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) {
      out[`${relative}/`] = 'directory'
      Object.assign(out, await snapshot(root, relative))
    } else if (entry.isSymbolicLink()) {
      out[relative] = 'symlink'
    } else {
      out[relative] = await readFile(join(root, relative), 'utf8')
    }
  }
  return out
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

function legacyWorkspaceIndex(title: string, options: {
  devRows?: readonly { slot: string; repository: string; branch: string }[]
  referenceRows?: readonly { slot: string; branch: string; repository?: string }[]
} = {}): string {
  const devRows = options.devRows ?? []
  const referenceRows = options.referenceRows ?? []
  const devBody = devRows.length === 0
    ? '| — | — | — | — |'
    : devRows.map(row => `| \`${row.slot}\` | \`${row.repository}\` | \`${row.branch}\` | \`${row.slot}\` |`).join('\n')
  const referenceBody = referenceRows.length === 0
    ? '| — | — | — | — |'
    : referenceRows.map(row => (
      `| \`${row.slot}\` | \`${row.branch}\` | ${row.repository === undefined ? '-' : `\`${row.repository}\``} | 只读参考 |`
    )).join('\n')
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

function v2WorkspaceIndex(title: string, rows: readonly {
  slot: string
  type: string
  repository: string
  branch: string
  directory: string
}[], withMarker = true): string {
  const body = rows
    .map(row => `| \`${row.slot}\` | ${row.type} | \`${row.repository}\` | \`${row.branch}\` | - | \`${row.directory}\` |`)
    .join('\n')
  return `# ${title}

## 仓库工作树

${withMarker ? '<!-- workbench-repo-table: v2 -->\n' : ''}| Worktree | 类型 | 真实仓库 | 分支 | 契约 tag | 目录 |
| --- | --- | --- | --- | --- | --- |
${body}

## 文档

- （尚未写入文档）
`
}

function rowOf(rows: readonly MigrationRepositoryRow[], slot: string): MigrationRepositoryRow {
  const row = rows.find(candidate => candidate.slot === slot)
  assert.ok(row, `row ${slot} is recognized`)
  return row
}

test('the feat-llm-evaluation-v2 shape maps contract / reference / dev rows with source and branch', async () => {
  const base = await mkdtemp(join(tmpdir(), 'migration-v1-'))
  try {
    const oldRoot = join(base, 'feat-llm-evaluation-v2')
    await mkdir(oldRoot, { recursive: true })
    const sources = join(base, 'sources')
    await mkdir(sources, { recursive: true })
    const infra = await createGitRepo(join(sources, 'taichu-infra-api'))
    const model = await createGitRepo(join(sources, 'taichu-model-service'), 'master')
    const studio = await createGitRepo(join(sources, 'taichu-studio'))
    const web = await createGitRepo(join(sources, 'taichu-web'))
    const yun = await createGitRepo(join(sources, 'taichuyun-web'))
    const branch = 'feat/llm-evaluation-v2'
    addWorktree(infra, join(oldRoot, 'taichu-infra-api'), branch)
    addWorktree(studio, join(oldRoot, 'taichu-studio'), branch)
    addWorktree(web, join(oldRoot, 'taichu-web'), branch)
    addWorktree(yun, join(oldRoot, 'taichuyun-web'), branch)
    addDetachedWorktree(model, join(oldRoot, 'refs', 'taichu-model-service.git'), 'master')
    await writeFile(join(oldRoot, 'WORKSPACE.md'), legacyWorkspaceIndex('feat-llm-evaluation-v2', {
      devRows: [
        { slot: 'taichu-infra-api', repository: 'taichu-infra-api', branch },
        { slot: 'taichu-studio', repository: 'taichu-studio', branch },
        { slot: 'taichu-web', repository: 'taichu-web', branch },
        { slot: 'taichuyun-web', repository: 'taichuyun-web', branch },
      ],
      referenceRows: [{ slot: 'taichu-model-service.git', branch: 'master' }],
    }), 'utf8')
    await writeFile(join(oldRoot, '.dsh-workspace.json'), JSON.stringify({
      version: 1,
      refs: [{
        slot: 'taichu-model-service.git',
        source: model,
        branch: 'master',
        ref: 'origin/master',
      }],
      repos: {
        'taichu-infra-api': { kind: 'contract' },
        'taichu-studio': { integrationBranch: 'dev' },
        'taichu-web': { integrationBranch: 'dev' },
      },
    }, null, 2), 'utf8')

    const target = join(base, 'feat-llm-evaluation-v2-next')
    const before = await snapshot(oldRoot)
    const preview = await inspectWorkbenchMigration({ root: oldRoot, target })
    const after = await snapshot(oldRoot)
    assert.deepEqual(after, before, 'the old directory is byte-identical before and after the preview')
    assert.equal(await pathExists(target), false, 'the preview creates no directory')

    assert.equal(preview.wrote, false)
    assert.equal(preview.sourceRoot, await realpath(oldRoot))
    assert.equal(preview.sourceTitle, 'feat-llm-evaluation-v2')
    assert.equal(preview.workspace.path, target)
    assert.equal(preview.workspace.title, 'feat-llm-evaluation-v2')
    assert.equal(preview.targetExists, false)

    assert.deepEqual(preview.rows.map(row => row.slot).sort(), [
      'taichu-infra-api', 'taichu-model-service', 'taichu-studio', 'taichu-web', 'taichuyun-web',
    ])
    const infraRow = rowOf(preview.rows, 'taichu-infra-api')
    assert.equal(infraRow.type, 'contract')
    assert.equal(infraRow.recognizedBy, 'dsh-workspace-json')
    assert.equal(infraRow.priority, 2)
    assert.equal(infraRow.contractTag, '-')
    assert.equal(infraRow.branch, branch)
    assert.equal(infraRow.branchSource, 'worktree', 'the old worktree branch is the one source of the checkout branch')
    assert.equal(await realpath(infraRow.source), await realpath(infra))

    const referenceRow = rowOf(preview.rows, 'taichu-model-service')
    assert.equal(referenceRow.type, 'reference')
    assert.equal(referenceRow.recognizedBy, 'dsh-workspace-json')
    assert.equal(referenceRow.priority, 2)
    assert.equal(referenceRow.directory, 'refs/taichu-model-service.git')
    assert.equal(referenceRow.source, model, 'refs[].source is used as the clone source')
    assert.equal(referenceRow.branch, 'master', 'a detached reference keeps the recorded refs[].branch')
    assert.equal(referenceRow.branchSource, 'metadata-branch')
    assert.equal(referenceRow.ref, 'origin/master')

    for (const slot of ['taichu-studio', 'taichu-web', 'taichuyun-web']) {
      const row = rowOf(preview.rows, slot)
      assert.equal(row.type, 'dev')
      assert.equal(row.recognizedBy, 'root-git-repositories')
      assert.equal(row.priority, 5)
      assert.equal(row.branch, branch)
      assert.equal(row.branchSource, 'worktree')
      assert.equal(row.directory, slot)
      assert.equal(await realpath(row.source), await realpath(join(sources, slot)))
      assert.equal(row.contractTag, '-')
    }

    assert.deepEqual(preview.recognitions.map(level => level.priority), [1, 2, 3, 4, 5])
    assert.deepEqual(preview.recognitions.map(level => level.id), MIGRATION_PRIORITY_LEVELS.map(level => level.id))
    assert.equal(preview.recognitions[0]?.present, false, 'the v1 table carries no v2 marker')
    assert.equal(preview.recognitions[1]?.present, true)
    assert.equal(preview.recognitions[2]?.present, true, 'the legacy 参考仓库（只读） table is recognized')
    assert.deepEqual(preview.recognitions[2]?.candidates.map(candidate => candidate.rawSlot), ['taichu-model-service.git'])
    assert.equal(preview.recognitions[3]?.present, true, 'the refs/ layout is recognized')
    assert.equal(preview.recognitions[4]?.present, true)

    // The old metadata's integrationBranch (dev) is a different fact from the
    // worktree's branch: the preview stays on the worktree branch and says the
    // integrationBranch was not used, instead of quietly mixing the two.
    for (const slot of ['taichu-studio', 'taichu-web']) {
      assert.ok(
        preview.warnings.some(warning => warning.includes(`"${slot}"`) && /integrationBranch "dev" was not used/.test(warning)),
        `the preview explains that ${slot}'s integrationBranch was not used`,
      )
    }

    const message = renderMigrationPreview(preview)
    assert.match(message, /nothing was created/)
    for (const slot of ['taichu-infra-api', 'taichu-model-service', 'taichu-studio', 'taichu-web', 'taichuyun-web']) {
      assert.ok(message.includes(slot), `the message lists ${slot}`)
    }
    assert.match(message, /@ feat\/llm-evaluation-v2/u, 'the preview shows the worktree branch, not integrationBranch')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('the five recognition levels report independently and an earlier level wins on conflict', async () => {
  const base = await mkdtemp(join(tmpdir(), 'migration-priority-'))
  try {
    const oldRoot = join(base, 'old-workbench')
    await mkdir(oldRoot, { recursive: true })
    const sources = join(base, 'sources')
    await mkdir(sources, { recursive: true })
    const api = await createGitRepo(join(sources, 'api'))
    const contractApi = await createGitRepo(join(sources, 'contract-api'))
    addWorktree(api, join(oldRoot, 'api'), 'feat/v2')
    addWorktree(contractApi, join(oldRoot, 'contract-api'), 'feat/v2')
    await writeFile(join(oldRoot, 'WORKSPACE.md'), v2WorkspaceIndex('old-workbench', [
      { slot: 'api', type: 'dev', repository: 'api', branch: 'feat/v2', directory: 'api' },
      { slot: 'contract-api', type: 'contract', repository: 'contract-api', branch: 'feat/v2', directory: 'contract-api' },
    ]), 'utf8')
    await writeFile(join(oldRoot, '.dsh-workspace.json'), JSON.stringify({
      version: 1,
      refs: [{ slot: 'api', source: api, branch: 'feat/v2' }],
      repos: { 'contract-api': { kind: 'dev' } },
    }), 'utf8')

    const preview = await inspectWorkbenchMigration({ root: oldRoot })
    assert.deepEqual(preview.recognitions.map(level => level.present), [true, true, false, false, true])
    assert.equal(preview.recognitions[0]?.candidates.length, 2)
    assert.equal(preview.recognitions[1]?.candidates.length, 2)
    assert.equal(preview.recognitions[1]?.candidates.find(candidate => candidate.slot === 'api')?.type, 'reference')
    assert.equal(preview.recognitions[4]?.candidates.length, 2)

    const apiRow = rowOf(preview.rows, 'api')
    assert.equal(apiRow.type, 'dev', 'the v2-marked table wins over refs[]')
    assert.equal(apiRow.priority, 1)
    assert.equal(apiRow.recognizedBy, 'workbench-repo-table-v2')
    const contractRow = rowOf(preview.rows, 'contract-api')
    assert.equal(contractRow.type, 'contract', 'the v2-marked table wins over repos{}.kind')
    assert.equal(contractRow.priority, 1)

    // A target inside the old directory is warned about, never created.
    const insideTarget = join(oldRoot, 'new-workspace')
    const inside = await inspectWorkbenchMigration({ root: oldRoot, target: insideTarget })
    assert.equal(inside.targetExists, false)
    assert.equal(await pathExists(insideTarget), false)
    assert.ok(inside.warnings.some(warning => /inside the old Workbench directory/.test(warning)))
    assert.equal(inside.workspace.path, insideTarget)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('the legacy 参考仓库 table and the refs/ layout are recognized without machine metadata', async () => {
  const base = await mkdtemp(join(tmpdir(), 'migration-legacy-'))
  try {
    const oldRoot = join(base, 'legacy-workbench')
    await mkdir(oldRoot, { recursive: true })
    const sources = join(base, 'sources')
    await mkdir(sources, { recursive: true })
    const dev = await createGitRepo(join(sources, 'dev-repo'))
    const byTable = await createGitRepo(join(sources, 'ref-by-table'))
    const byLayout = await createGitRepo(join(sources, 'ref-by-layout'))
    addWorktree(dev, join(oldRoot, 'dev-repo'), 'feat/legacy')
    addWorktree(byLayout, join(oldRoot, 'refs', 'ref-by-layout.git'), 'feat/reference')
    await writeFile(join(oldRoot, 'WORKSPACE.md'), legacyWorkspaceIndex('legacy-workbench', {
      devRows: [{ slot: 'dev-repo', repository: 'dev-repo', branch: 'feat/legacy' }],
      referenceRows: [
        { slot: 'ref-by-table', branch: 'release', repository: byTable },
      ],
    }), 'utf8')

    const preview = await inspectWorkbenchMigration({ root: oldRoot, target: join(base, 'next') })
    assert.deepEqual(preview.recognitions.map(level => level.present), [false, false, true, true, true])
    assert.deepEqual(preview.rows.map(row => row.slot).sort(), ['dev-repo', 'ref-by-layout', 'ref-by-table'])
    const tableRow = rowOf(preview.rows, 'ref-by-table')
    assert.equal(tableRow.type, 'reference')
    assert.equal(tableRow.priority, 3)
    assert.equal(tableRow.recognizedBy, 'legacy-reference-table')
    assert.equal(tableRow.branch, 'release')
    assert.equal(tableRow.source, byTable, 'the 真实仓库 cell is the last-resort source')
    const layoutRow = rowOf(preview.rows, 'ref-by-layout')
    assert.equal(layoutRow.type, 'reference')
    assert.equal(layoutRow.priority, 4)
    assert.equal(layoutRow.recognizedBy, 'refs-layout')
    assert.equal(layoutRow.directory, 'refs/ref-by-layout.git')
    assert.equal(layoutRow.branch, 'feat/reference')
    assert.equal(await realpath(layoutRow.source), await realpath(byLayout))
    assert.equal(rowOf(preview.rows, 'dev-repo').type, 'dev')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('with no metadata at all the level-5 fallback lists every root Git repository as dev', async () => {
  const base = await mkdtemp(join(tmpdir(), 'migration-fallback-'))
  try {
    const oldRoot = join(base, 'bare-workbench')
    await mkdir(oldRoot, { recursive: true })
    const sources = join(base, 'sources')
    await mkdir(sources, { recursive: true })
    const one = await createGitRepo(join(sources, 'svc-one'))
    const two = await createGitRepo(join(sources, 'svc-two'))
    addWorktree(one, join(oldRoot, 'svc-one'), 'feat/fallback')
    addWorktree(two, join(oldRoot, 'svc-two'), 'feat/other')
    await writeFile(join(oldRoot, 'AGENTS.md'), '# bare-workbench\n', 'utf8')

    const preview = await inspectWorkbenchMigration({ root: oldRoot })
    assert.deepEqual(preview.recognitions.map(level => level.present), [false, false, false, false, true])
    assert.deepEqual(preview.rows.map(row => `${row.slot}:${row.type}:${row.branch}`).sort(), [
      'svc-one:dev:feat/fallback', 'svc-two:dev:feat/other',
    ])
    for (const row of preview.rows) {
      assert.equal(row.recognizedBy, 'root-git-repositories')
      assert.equal(row.priority, 5)
      assert.notEqual(row.source, '')
    }
    assert.ok(preview.warnings.some(warning => /No new Workspace path was given/.test(warning)))
    assert.equal(preview.sourceTitle, 'bare-workbench')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('unreadable metadata warns instead of failing, and metadata-only rows are flagged', async () => {
  const base = await mkdtemp(join(tmpdir(), 'migration-defensive-'))
  try {
    const oldRoot = join(base, 'defensive')
    await mkdir(oldRoot, { recursive: true })
    const sources = join(base, 'sources')
    await mkdir(sources, { recursive: true })
    const svc = await createGitRepo(join(sources, 'svc'))
    addWorktree(svc, join(oldRoot, 'svc'), 'feat/defensive')
    await writeFile(join(oldRoot, '.dsh-workspace.json'), '{ not json', 'utf8')

    const broken = await inspectWorkbenchMigration({ root: oldRoot, target: join(base, 'next') })
    assert.ok(broken.warnings.some(warning => /is not valid JSON/.test(warning)))
    assert.deepEqual(broken.rows.map(row => `${row.slot}:${row.type}`), ['svc:dev'])

    await writeFile(join(oldRoot, '.dsh-workspace.json'), JSON.stringify({
      version: 1,
      refs: [{ slot: 'missing-reference.git', source: '/srv/git/missing-reference.git', branch: 'main' }],
      repos: { 'ghost-contract': { kind: 'contract' }, 'odd-kind': { kind: 'unknown' } },
    }), 'utf8')
    const metadataOnly = await inspectWorkbenchMigration({ root: oldRoot })
    assert.deepEqual(metadataOnly.rows.map(row => `${row.slot}:${row.type}`).sort(), [
      'ghost-contract:contract', 'missing-reference:reference', 'svc:dev',
    ])
    assert.equal(rowOf(metadataOnly.rows, 'missing-reference').source, '/srv/git/missing-reference.git')
    assert.equal(rowOf(metadataOnly.rows, 'missing-reference').branch, 'main')
    assert.ok(metadataOnly.warnings.some(warning => /No Git worktree was found for "missing-reference"/.test(warning)))
    assert.ok(metadataOnly.warnings.some(warning => /kind "unknown"/.test(warning)))

    await assert.rejects(
      () => inspectWorkbenchMigration({ root: join(base, 'does-not-exist') }),
      (error: unknown) => error instanceof RepositoryMigrationError && error.code === 'migration-source-missing',
    )
    await writeFile(join(base, 'file.txt'), 'x', 'utf8')
    await assert.rejects(
      () => inspectWorkbenchMigration({ root: join(base, 'file.txt') }),
      (error: unknown) => error instanceof RepositoryMigrationError && error.code === 'migration-source-invalid',
    )
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('an integrationBranch is only a fallback and the preview marks the checkout explicitly', async () => {
  const base = await mkdtemp(join(tmpdir(), 'migration-integration-branch-'))
  try {
    const oldRoot = join(base, 'old-workbench')
    await mkdir(oldRoot, { recursive: true })
    const sources = join(base, 'sources')
    await mkdir(sources, { recursive: true })
    const svc = await createGitRepo(join(sources, 'svc'))
    // A detached worktree has no current branch, so only integrationBranch
    // can name the checkout.
    addDetachedWorktree(svc, join(oldRoot, 'svc'), 'main')
    await writeFile(join(oldRoot, '.dsh-workspace.json'), JSON.stringify({
      version: 1,
      repos: { svc: { kind: 'dev', integrationBranch: 'dev' } },
    }), 'utf8')

    const preview = await inspectWorkbenchMigration({ root: oldRoot, target: join(base, 'next') })
    const row = rowOf(preview.rows, 'svc')
    assert.equal(row.branch, 'dev')
    assert.equal(row.branchSource, 'integration-branch')
    assert.equal(migrationRepositoryRequests(preview.rows)[0]?.branch, 'dev', 'the clone request uses the same branch')
    assert.ok(
      preview.warnings.some(warning => /will check out the integration branch "dev"/.test(warning)),
      'the preview warning names the integration branch',
    )
    const message = renderMigrationPreview(preview)
    assert.match(message, /@ dev \(integration branch: will check out integration branch dev\)/u)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('a row with no resolvable branch stays empty and is warned about, never defaulted here', async () => {
  const base = await mkdtemp(join(tmpdir(), 'migration-no-branch-'))
  try {
    const oldRoot = join(base, 'old-workbench')
    await mkdir(oldRoot, { recursive: true })
    const sources = join(base, 'sources')
    await mkdir(sources, { recursive: true })
    const svc = await createGitRepo(join(sources, 'svc'))
    addDetachedWorktree(svc, join(oldRoot, 'svc'), 'main')

    const preview = await inspectWorkbenchMigration({ root: oldRoot, target: join(base, 'next') })
    const row = rowOf(preview.rows, 'svc')
    assert.equal(row.branch, '')
    assert.equal(row.branchSource, undefined)
    assert.ok(preview.warnings.some(warning => /no resolvable branch/.test(warning)))
    assert.equal('branch' in migrationRepositoryRequests([row])[0]!, false)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('slot flattening, gitdir reversal, and the priority table follow the migration convention', () => {
  assert.equal(flattenMigrationSlot('refs/taichu-model-service.git'), 'taichu-model-service')
  assert.equal(flattenMigrationSlot('taichu-model-service.git'), 'taichu-model-service')
  assert.equal(flattenMigrationSlot('refs/'), 'refs')
  assert.equal(migrationSourceFromGitDir('/repos/taichu-studio/.git/worktrees/taichu-studio2'), '/repos/taichu-studio')
  assert.equal(migrationSourceFromGitDir('/repos/taichu-studio/.git'), '/repos/taichu-studio')
  assert.equal(migrationSourceFromGitDir('/repos/taichu-studio'), undefined)
  assert.deepEqual(MIGRATION_PRIORITY_LEVELS.map(level => level.priority), [1, 2, 3, 4, 5])
  assert.deepEqual(MIGRATION_PRIORITY_LEVELS.map(level => level.id), [
    'workbench-repo-table-v2', 'dsh-workspace-json', 'legacy-reference-table', 'refs-layout', 'root-git-repositories',
  ])
})

test('the preview issues a content-bound approval token and rows map to add-repositories requests', async () => {
  const base = await mkdtemp(join(tmpdir(), 'migration-approval-'))
  try {
    const oldRoot = join(base, 'old-workbench')
    await mkdir(oldRoot, { recursive: true })
    const sources = join(base, 'sources')
    await mkdir(sources, { recursive: true })
    const service = await createGitRepo(join(sources, 'svc'))
    addWorktree(service, join(oldRoot, 'svc'), 'feat/approval')
    const target = join(base, 'next-workspace')

    const withoutTarget = await inspectWorkbenchMigration({ root: oldRoot })
    assert.equal(withoutTarget.approvalToken, undefined, 'no target means no approval token')

    const first = await inspectWorkbenchMigration({ root: oldRoot, target })
    const again = await inspectWorkbenchMigration({ root: oldRoot, target })
    assert.match(first.approvalToken ?? '', /^migration-apply:v1:[0-9a-f]{64}$/u)
    assert.equal(again.approvalToken, first.approvalToken, 'the same preview issues the same token')
    assert.match(renderMigrationPreview(first), /Approval token: migration-apply:v1:/u)
    assert.match(renderMigrationPreview(withoutTarget), /No new Workspace path is set yet/u)

    const otherTarget = await inspectWorkbenchMigration({ root: oldRoot, target: join(base, 'other') })
    assert.notEqual(otherTarget.approvalToken, first.approvalToken, 'the token covers the target')
    const titled = await inspectWorkbenchMigration({ root: oldRoot, target, title: 'Renamed' })
    assert.notEqual(titled.approvalToken, first.approvalToken, 'the token covers the title')
    const server = first.approvalToken ?? ''
    const changedBranch = migrationApprovalToken({
      sourceRoot: first.sourceRoot,
      workspace: first.workspace,
      rows: first.rows.map(row => ({ ...row, branch: 'other-branch' })),
    })
    assert.notEqual(changedBranch, server, 'the token covers the recognized rows')

    assert.deepEqual(migrationRepositoryRequests(first.rows), first.rows.map(row => ({
      type: row.type,
      source: row.source,
      slot: row.slot,
      branch: row.branch,
    })))
    const unknownBranch = migrationRepositoryRequests([{ ...first.rows[0]!, branch: '' }])
    assert.equal('branch' in unknownBranch[0]!, false, 'an unknown branch is omitted so the clone uses the default')

    const canonicalOld = await realpath(oldRoot)
    assert.equal(isWithinMigrationRoot(canonicalOld, join(canonicalOld, 'inside')), true)
    assert.equal(isWithinMigrationRoot(canonicalOld, await canonicalMigrationTargetPath(target)), false)
    assert.equal(await canonicalMigrationTargetPath(target), join(await realpath(base), 'next-workspace'))
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})
