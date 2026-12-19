import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createGitRunner } from '../src/git-runner.js'
import { readWorkspaceRepositories, repositoryWorktreePath } from '../src/repository-state.js'
import type { WorkspaceRepositoryState } from '../src/repository-state-contract.js'

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Repository State Test',
  GIT_AUTHOR_EMAIL: 'repository-state-test@example.invalid',
  GIT_COMMITTER_NAME: 'Repository State Test',
  GIT_COMMITTER_EMAIL: 'repository-state-test@example.invalid',
}

function git(args: readonly string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] })
}

/** Create an ordinary Git repository with one commit and return its SHA. */
async function createRepo(directory: string, branch: string): Promise<string> {
  await mkdir(directory, { recursive: true })
  git(['init', '-q', '-b', branch], directory)
  await writeFile(join(directory, 'README.md'), '# fixture\n', 'utf8')
  git(['add', '.'], directory)
  git(['commit', '-q', '-m', 'initial'], directory)
  return git(['rev-parse', 'HEAD'], directory).trim()
}

/** The v2 repository table with type, contract tag, and branch columns. */
function table(rows: readonly string[]): string {
  return [
    '# Repository state',
    '',
    '## 仓库工作树',
    '',
    '<!-- workbench-repo-table: v2 -->',
    '| Worktree | 类型 | 真实仓库 | 分支 | 契约 tag | 目录 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
  ].join('\n')
}

function runner() {
  return createGitRunner({ timeoutMs: 30_000, concurrency: 4 })
}

test('reads dev branch and clean/dirty, contract tag commit, and reference names only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'repository-state-'))
  try {
    const apiCommit = await createRepo(join(root, 'api'), 'feat/x')
    const contractCommit = await createRepo(join(root, 'contract'), 'contract-dev')
    git(['tag', 'v1.3.0'], join(root, 'contract'))
    await mkdir(join(root, 'upstream'), { recursive: true })
    await writeFile(join(root, 'WORKSPACE.md'), table([
      '| `api` | dev | `.git/api` | `feat/x` | - | `api` |',
      '| `contract` | contract | `.git/contract` | `contract-dev` | `v1.3.0` | `contract` |',
      '| `upstream` | reference | `.git/upstream` | `main` | - | `upstream` |',
    ]), 'utf8')

    const cleanState = await readWorkspaceRepositories(root, runner())
    assert.deepEqual(cleanState, [
      { repo: 'api', type: 'dev', branch: 'feat/x', clean: true },
      {
        repo: 'contract',
        type: 'contract',
        contract: 'v1.3.0',
        commit: contractCommit,
        shortCommit: contractCommit.slice(0, 7),
      },
      { repo: 'upstream', type: 'reference' },
    ] satisfies WorkspaceRepositoryState[])
    assert.equal(cleanState[0]?.branch, 'feat/x')
    assert.equal(apiCommit.length, 40)

    // A tracked change and an untracked file both make the dev worktree dirty.
    await writeFile(join(root, 'api', 'untracked.txt'), 'dirty\n', 'utf8')
    const dirtyState = await readWorkspaceRepositories(root, runner())
    assert.equal(dirtyState[0]?.clean, false)
    assert.equal(dirtyState[0]?.branch, 'feat/x')

    await writeFile(join(root, 'api', 'untracked.txt'), 'cleaned\n', 'utf8')
    git(['add', 'untracked.txt'], join(root, 'api'))
    git(['commit', '-q', '-m', 'clean again'], join(root, 'api'))
    const trackedChange = await readWorkspaceRepositories(root, runner())
    assert.equal(trackedChange[0]?.clean, true)

    await writeFile(join(root, 'api', 'README.md'), 'changed\n', 'utf8')
    const changed = await readWorkspaceRepositories(root, runner())
    assert.equal(changed[0]?.clean, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a missing type column defaults to dev; missing tables, tags, and worktrees never throw', async () => {
  const root = await mkdtemp(join(tmpdir(), 'repository-state-defaults-'))
  try {
    await createRepo(join(root, 'api'), 'feat/x')
    // The legacy four-column table has no type column: every row is dev.
    await writeFile(join(root, 'WORKSPACE.md'), [
      '# Legacy',
      '',
      '| Worktree | 真实仓库 | 分支 | 目录 |',
      '| --- | --- | --- | --- |',
      '| `api` | `.git/api` | `feat/x` | `api` |',
      '',
    ].join('\n'), 'utf8')
    assert.deepEqual(await readWorkspaceRepositories(root, runner()), [
      { repo: 'api', type: 'dev', branch: 'feat/x', clean: true },
    ])

    // No WORKSPACE.md at all: empty, no error.
    await rm(join(root, 'WORKSPACE.md'))
    assert.deepEqual(await readWorkspaceRepositories(root, runner()), [])

    // A table with only placeholder rows: empty, no error.
    await writeFile(join(root, 'WORKSPACE.md'), table(['| — | — | — | — | — | — |']), 'utf8')
    assert.deepEqual(await readWorkspaceRepositories(root, runner()), [])

    // A contract tag that does not exist locally keeps the tag but has no commit.
    await createRepo(join(root, 'contract'), 'dev')
    await writeFile(join(root, 'WORKSPACE.md'), table([
      '| `contract` | contract | `.git/contract` | `dev` | `v9.9.9` | `contract` |',
      '| `ghost` | dev | `.git/ghost` | - | - | `ghost` |',
    ]), 'utf8')
    assert.deepEqual(await readWorkspaceRepositories(root, runner()), [
      { repo: 'contract', type: 'contract', contract: 'v9.9.9' },
      { repo: 'ghost', type: 'dev' },
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a contract column without a type column is still dev, and reads leave the worktree list unchanged', async () => {
  const root = await mkdtemp(join(tmpdir(), 'repository-state-legacy-'))
  try {
    await createRepo(join(root, 'api'), 'feat/x')
    await writeFile(join(root, 'WORKSPACE.md'), [
      '# Legacy with contract',
      '',
      '| Worktree | 真实仓库 | 分支 | 目录 | 契约 tag |',
      '| --- | --- | --- | --- | --- |',
      '| `api` | `.git/api` | `feat/x` | `api` | `v2.0.0` |',
      '',
    ].join('\n'), 'utf8')
    const before = await readdir(root, { recursive: true })
    assert.deepEqual(await readWorkspaceRepositories(root, runner()), [
      { repo: 'api', type: 'dev', branch: 'feat/x', clean: true },
    ])
    assert.deepEqual(await readdir(root, { recursive: true }), before)

    // Only a safe, single-segment slot under the Workspace root can be read.
    assert.equal(repositoryWorktreePath(root, 'api'), join(root, 'api'))
    for (const unsafe of ['', '.', '..', '.git', '../outside', 'nested/api', 'nested\\api']) {
      assert.equal(repositoryWorktreePath(root, unsafe), undefined, unsafe)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
