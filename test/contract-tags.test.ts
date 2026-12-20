import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createGitRunner } from '../src/git-runner.js'
import {
  checkContractTags,
  contractTagCheckMessage,
  contractTagExists,
  listContractTags,
} from '../src/contract-tags.js'
import { contractTagMissingNeedYouRow, orchestratorFailureNeedYouRow } from '../src/task-stage.js'

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Superagent Test',
  GIT_AUTHOR_EMAIL: 'superagent-test@example.invalid',
  GIT_COMMITTER_NAME: 'Superagent Test',
  GIT_COMMITTER_EMAIL: 'superagent-test@example.invalid',
}

const git = createGitRunner({ timeoutMs: 30_000, concurrency: 4 })

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: GIT_ENV,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

async function initRepo(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true })
  runGit(directory, 'init', '-q', '-b', 'main')
  await writeFile(join(directory, 'README.md'), '# fixture\n', 'utf8')
  runGit(directory, 'add', '.')
  runGit(directory, 'commit', '-q', '-m', 'initial')
}

function v2Table(rows: readonly string[]): string {
  return [
    '# Demo workspace',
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

async function withWorkspace(
  rows: readonly string[],
  body: (root: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'contract-tags-'))
  try {
    await writeFile(join(root, 'WORKSPACE.md'), v2Table(rows), 'utf8')
    await body(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('multiple contract repositories are validated with their own tags; dev rows are not checked', async () => {
  await withWorkspace([
    '| `contract-a` | contract | `.git/a` | `dev` | `v1.0.0` | `contract-a` |',
    '| `contract-b` | contract | `.git/b` | `dev` | `v2.3.0` | `contract-b` |',
    '| `api` | dev | `.git/api` | `dev` | - | `api` |',
  ], async (root) => {
    await initRepo(join(root, 'contract-a'))
    await initRepo(join(root, 'contract-b'))
    await initRepo(join(root, 'api'))
    runGit(join(root, 'contract-a'), 'tag', 'v1.0.0')
    runGit(join(root, 'contract-b'), 'tag', 'v2.3.0')

    const result = await checkContractTags({
      workspaceRoot: root,
      repos: ['contract-a', 'api', 'contract-b', 'contract-a'],
      git,
    })
    assert.equal(result.ok, true)
    assert.deepEqual(result.problems, [])
    assert.deepEqual(result.checked, [
      { repo: 'contract-a', tag: 'v1.0.0' },
      { repo: 'contract-b', tag: 'v2.3.0' },
    ])
    assert.equal(result.message, '')
  })
})

test('a contract repository with no recorded tag is a missing-contract-tag problem naming the repo', async () => {
  await withWorkspace([
    '| `contract-a` | contract | `.git/a` | `dev` | - | `contract-a` |',
  ], async (root) => {
    await initRepo(join(root, 'contract-a'))
    const result = await checkContractTags({ workspaceRoot: root, repos: ['contract-a'], git })
    assert.equal(result.ok, false)
    assert.equal(result.checked.length, 0)
    assert.equal(result.problems.length, 1)
    assert.equal(result.problems[0]?.repo, 'contract-a')
    assert.equal(result.problems[0]?.reason, 'missing-contract-tag')
    assert.equal(result.problems[0]?.tag, undefined)
    assert.match(result.problems[0]?.message ?? '', /contract-a/u)
    assert.match(result.problems[0]?.message ?? '', /no contract tag recorded/u)
    assert.match(result.message, /missing|no contract tag/iu)
  })
})

test('a recorded tag that does not exist is refused and names the repository and tag', async () => {
  await withWorkspace([
    '| `contract-a` | contract | `.git/a` | `dev` | `v9.9.9` | `contract-a` |',
    '| `contract-b` | contract | `.git/b` | `dev` | `v1.0.0` | `contract-b` |',
  ], async (root) => {
    await initRepo(join(root, 'contract-a'))
    await initRepo(join(root, 'contract-b'))
    runGit(join(root, 'contract-b'), 'tag', 'v1.0.0')

    const result = await checkContractTags({
      workspaceRoot: root,
      repos: ['contract-a', 'contract-b'],
      git,
    })
    assert.equal(result.ok, false)
    assert.deepEqual(result.checked, [{ repo: 'contract-b', tag: 'v1.0.0' }])
    assert.equal(result.problems.length, 1)
    assert.equal(result.problems[0]?.repo, 'contract-a')
    assert.equal(result.problems[0]?.tag, 'v9.9.9')
    assert.equal(result.problems[0]?.reason, 'contract-tag-not-found')
    assert.match(result.message, /contract-a/u)
    assert.match(result.message, /v9\.9\.9/u)
  })
})

test('a branch with the tag name is not a contract tag (only refs/tags counts)', async () => {
  await withWorkspace([
    '| `contract-a` | contract | `.git/a` | `dev` | `v1.0.0` | `contract-a` |',
  ], async (root) => {
    await initRepo(join(root, 'contract-a'))
    runGit(join(root, 'contract-a'), 'branch', 'v1.0.0')
    assert.equal(await contractTagExists(git, join(root, 'contract-a'), 'v1.0.0'), false)
    const result = await checkContractTags({ workspaceRoot: root, repos: ['contract-a'], git })
    assert.equal(result.ok, false)
    assert.equal(result.problems[0]?.reason, 'contract-tag-not-found')
  })
})

test('listContractTags reads the local tags for the choose-from-list path and never fetches', async () => {
  await withWorkspace([
    '| `contract-a` | contract | `.git/a` | `dev` | - | `contract-a` |',
  ], async (root) => {
    await initRepo(join(root, 'contract-a'))
    assert.deepEqual(await listContractTags(git, join(root, 'contract-a')), [])
    runGit(join(root, 'contract-a'), 'tag', 'v1.0.0')
    runGit(join(root, 'contract-a'), 'tag', 'v1.1.0')
    const tags = await listContractTags(git, join(root, 'contract-a'))
    assert.deepEqual([...tags].sort(), ['v1.0.0', 'v1.1.0'])
    runGit(join(root, 'contract-a'), 'remote', 'add', 'nowhere', '/nonexistent/remote.git')
    assert.deepEqual(
      [...(await listContractTags(git, join(root, 'contract-a')))].sort(),
      ['v1.0.0', 'v1.1.0'],
      'listing local tags does not touch the remote',
    )
  })
})

test('a check with no contract repositories is empty and ok; a message is built only for problems', async () => {
  await withWorkspace([
    '| `api` | dev | `.git/api` | `dev` | - | `api` |',
  ], async (root) => {
    await initRepo(join(root, 'api'))
    const result = await checkContractTags({ workspaceRoot: root, repos: ['api', 'unknown'], git })
    assert.equal(result.ok, true)
    assert.deepEqual(result.checked, [])
    assert.deepEqual(result.problems, [])
    assert.equal(contractTagCheckMessage([]), '')
  })
})

test('the derived contract-tag need_you row names the repo and tag and waits for human handling', () => {
  const message = 'The run for feature demo did not start. Contract tag validation failed: '
    + 'contract repository "contract-a" records contract tag "v9.9.9", but that tag does not exist.'
  const row = contractTagMissingNeedYouRow({ feature: 'demo', message })
  assert.equal(row.id, 'contract-tag-missing:demo')
  assert.equal(row.feature, 'demo')
  assert.equal(row.waitsFor, 'blocked')
  assert.equal(row.title, message)
  assert.equal(row.message, message)
  const viaOrchestrator = orchestratorFailureNeedYouRow({
    feature: 'demo',
    kind: 'contract-tag-missing',
    message,
  })
  assert.deepEqual(viaOrchestrator, row)
})
