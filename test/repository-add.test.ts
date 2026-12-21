import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createGitRunner } from '../src/git-runner.js'
import type { GitRunner } from '../src/git-runner.js'
import {
  RepositoryAddError,
  addWorkspaceRepositories,
  isSafeRepositorySlot,
  repositorySlotBaseFromSource,
} from '../src/repository-add.js'
import { parseRepositoryTable } from '../src/repository-table.js'
import { workspaceIndexTemplate } from '../src/workspace-layout.js'

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Superagent Test',
  GIT_AUTHOR_EMAIL: 'superagent-test@example.invalid',
  GIT_COMMITTER_NAME: 'Superagent Test',
  GIT_COMMITTER_EMAIL: 'superagent-test@example.invalid',
}

function git(args: readonly string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv })
}

async function createSourceRepo(directory: string, branches: readonly string[] = []): Promise<string> {
  await mkdir(directory, { recursive: true })
  git(['init', '-q', '-b', 'main'], directory)
  await writeFile(join(directory, 'README.md'), '# fixture\n', 'utf8')
  git(['add', '.'], directory)
  git(['commit', '-q', '-m', 'initial'], directory)
  for (const branch of branches) git(['branch', branch], directory)
  return directory
}

async function createWorkspace(label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `${label}-`))
  await writeFile(join(root, 'WORKSPACE.md'), workspaceIndexTemplate('Demo'), 'utf8')
  return root
}

function runner(): ReturnType<typeof createGitRunner> {
  return createGitRunner({ timeoutMs: 60_000, concurrency: 2 })
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await readdir(path)
    return true
  } catch {
    return false
  }
}

test('a bulk batch lands dev, contract, and reference rows with default slots, -2 suffixes, and chosen branches', async () => {
  const root = await createWorkspace('repo-add-bulk')
  const sources = await mkdtemp(join(tmpdir(), 'repo-add-sources-'))
  const alpha = await createSourceRepo(join(sources, 'alpha'), ['release'])
  const beta = await createSourceRepo(join(sources, 'beta'))

  const result = await addWorkspaceRepositories({
    workspaceRoot: root,
    git: runner(),
    repositories: [
      { type: 'dev', source: alpha },
      { type: 'contract', source: alpha, branch: 'release', slot: 'contract-alpha' },
      { type: 'reference', source: beta, branch: 'main' },
      { type: 'dev', source: beta },
    ],
  })

  assert.deepEqual(result.repositories.map(repository => repository.slot), [
    'alpha',
    'contract-alpha',
    'beta',
    'beta-2',
  ])
  assert.deepEqual(result.repositories.map(repository => repository.type), ['dev', 'contract', 'reference', 'dev'])
  assert.deepEqual(result.repositories.map(repository => repository.branch), ['main', 'release', 'main', 'main'])

  const content = await readFile(join(root, 'WORKSPACE.md'), 'utf8')
  const parsed = parseRepositoryTable(content)
  assert.equal(parsed.version, 2)
  assert.equal(parsed.rows.length, 4)
  assert.deepEqual(parsed.rows.map(row => row.slot), ['alpha', 'contract-alpha', 'beta', 'beta-2'])
  assert.deepEqual(parsed.rows.map(row => row.type), ['dev', 'contract', 'reference', 'dev'])
  assert.equal(parsed.rows[0]?.repository, alpha)
  assert.equal(parsed.rows[0]?.branch, 'main')
  assert.equal(parsed.rows[1]?.branch, 'release')

  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], join(root, 'alpha')).trim(), 'main')
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], join(root, 'contract-alpha')).trim(), 'release')
  assert.equal(await pathExists(join(root, 'beta-2', '.git')), true)

  // A later batch sees the written table and suffixes a collision again.
  const again = await addWorkspaceRepositories({
    workspaceRoot: root,
    git: runner(),
    repositories: [{ type: 'dev', source: alpha }],
  })
  assert.equal(again.repositories[0]?.slot, 'alpha-2')
})

test('any failed fetch rolls back the whole batch: the table and disk keep no half-finished worktree', async () => {
  const root = await createWorkspace('repo-add-rollback')
  const sources = await mkdtemp(join(tmpdir(), 'repo-add-rollback-sources-'))
  const good = await createSourceRepo(join(sources, 'good'))
  const bad = await createSourceRepo(join(sources, 'bad'))

  const beforeTable = await readFile(join(root, 'WORKSPACE.md'), 'utf8')
  const beforeEntries = (await readdir(root)).sort()

  await assert.rejects(
    () => addWorkspaceRepositories({
      workspaceRoot: root,
      git: runner(),
      repositories: [
        { type: 'dev', source: good },
        { type: 'dev', source: bad, branch: 'no-such-branch' },
      ],
    }),
    (error: unknown) => {
      assert.ok(error instanceof RepositoryAddError)
      assert.equal(error.code, 'repository-add-failed')
      assert.match(error.message, /could not be fetched/)
      assert.match(error.message, /not written/)
      assert.match(error.message, /removed/)
      return true
    },
  )

  assert.equal(await readFile(join(root, 'WORKSPACE.md'), 'utf8'), beforeTable)
  assert.deepEqual((await readdir(root)).sort(), beforeEntries)
  assert.equal(await pathExists(join(root, 'good')), false)
  assert.equal(await pathExists(join(root, 'bad')), false)
})

test('invalid rows and slot conflicts fail before any clone, and a legacy four-column table is upgraded', async () => {
  const root = await createWorkspace('repo-add-conflict')
  const sources = await mkdtemp(join(tmpdir(), 'repo-add-conflict-sources-'))
  const alpha = await createSourceRepo(join(sources, 'alpha'))

  await assert.rejects(
    () => addWorkspaceRepositories({ workspaceRoot: root, git: runner(), repositories: [] }),
    (error: unknown) => error instanceof RepositoryAddError && error.code === 'repository-add-invalid',
  )
  await assert.rejects(
    () => addWorkspaceRepositories({
      workspaceRoot: root,
      git: runner(),
      repositories: [{ type: 'dev', source: alpha, slot: '../escape' }],
    }),
    (error: unknown) => error instanceof RepositoryAddError && error.code === 'repository-add-invalid',
  )

  const first = await addWorkspaceRepositories({
    workspaceRoot: root,
    git: runner(),
    repositories: [{ type: 'dev', source: alpha, slot: 'alpha' }],
  })
  assert.equal(first.repositories[0]?.slot, 'alpha')
  await assert.rejects(
    () => addWorkspaceRepositories({
      workspaceRoot: root,
      git: runner(),
      repositories: [{ type: 'dev', source: alpha, slot: 'alpha' }],
    }),
    (error: unknown) => error instanceof RepositoryAddError && error.code === 'repository-add-conflict',
  )

  // A canonical legacy four-column table is read as all-dev and upgraded to v2.
  const legacyRoot = await mkdtemp(join(tmpdir(), 'repo-add-legacy-'))
  await writeFile(
    join(legacyRoot, 'WORKSPACE.md'),
    '# Demo\n\n## 仓库工作树\n\n'
      + '| Worktree | 真实仓库 | 分支 | 目录 |\n| --- | --- | --- | --- |\n| — | — | — | — |\n',
    'utf8',
  )
  const upgraded = await addWorkspaceRepositories({
    workspaceRoot: legacyRoot,
    git: runner(),
    repositories: [{ type: 'contract', source: alpha, branch: 'main' }],
  })
  assert.equal(upgraded.repositories[0]?.type, 'contract')
  const parsed = parseRepositoryTable(await readFile(join(legacyRoot, 'WORKSPACE.md'), 'utf8'))
  assert.equal(parsed.version, 2)
  assert.equal(parsed.hasTypeColumn, true)
  assert.equal(parsed.rows[0]?.type, 'contract')
})

test('a requested branch that clones a detached HEAD is a branch mismatch and rolls the batch back', async () => {
  const root = await createWorkspace('repo-add-branch-mismatch')
  const sources = await mkdtemp(join(tmpdir(), 'repo-add-branch-mismatch-sources-'))
  const tagged = await createSourceRepo(join(sources, 'tagged'))
  // `git clone --branch` accepts a tag name and checks out a detached HEAD;
  // the command line alone therefore cannot prove the branch the table records.
  git(['tag', 'release-tag'], tagged)
  const beforeTable = await readFile(join(root, 'WORKSPACE.md'), 'utf8')
  const beforeEntries = (await readdir(root)).sort()

  await assert.rejects(
    () => addWorkspaceRepositories({
      workspaceRoot: root,
      git: runner(),
      repositories: [{ type: 'dev', source: tagged, branch: 'release-tag' }],
    }),
    (error: unknown) => {
      assert.ok(error instanceof RepositoryAddError)
      assert.equal(error.code, 'repository-add-branch-mismatch')
      assert.match(error.message, /release-tag/u)
      assert.match(error.message, /detached HEAD/u)
      assert.match(error.message, /not written/u)
      assert.match(error.message, /removed/u)
      return true
    },
  )

  assert.equal(await readFile(join(root, 'WORKSPACE.md'), 'utf8'), beforeTable)
  assert.deepEqual((await readdir(root)).sort(), beforeEntries)
  assert.equal(await pathExists(join(root, 'tagged')), false)
})

test('a migration batch refuses a row without a resolved branch instead of defaulting it', async () => {
  const root = await createWorkspace('repo-add-require-branch')
  const sources = await mkdtemp(join(tmpdir(), 'repo-add-require-branch-sources-'))
  const svc = await createSourceRepo(join(sources, 'svc'))
  const beforeTable = await readFile(join(root, 'WORKSPACE.md'), 'utf8')
  const beforeEntries = (await readdir(root)).sort()

  await assert.rejects(
    () => addWorkspaceRepositories({
      workspaceRoot: root,
      git: runner(),
      requireBranch: true,
      repositories: [{ type: 'dev', source: svc }],
    }),
    (error: unknown) => {
      assert.ok(error instanceof RepositoryAddError)
      assert.equal(error.code, 'repository-add-invalid')
      assert.match(error.message, /no resolved branch/u)
      assert.match(error.message, /default branch/u)
      return true
    },
  )

  assert.equal(await readFile(join(root, 'WORKSPACE.md'), 'utf8'), beforeTable)
  assert.deepEqual((await readdir(root)).sort(), beforeEntries)
})

test('the table write re-checks every slot HEAD and refuses a branch that moved after cloning', async () => {
  const root = await createWorkspace('repo-add-prewrite')
  const sources = await mkdtemp(join(tmpdir(), 'repo-add-prewrite-sources-'))
  const svc = await createSourceRepo(join(sources, 'svc'))
  const beforeTable = await readFile(join(root, 'WORKSPACE.md'), 'utf8')
  const beforeEntries = (await readdir(root)).sort()
  let headReads = 0
  const fakeGit: GitRunner = {
    async run(args) {
      if (args[0] === 'check-ref-format') return { stdout: `${args[2] ?? ''}\n`, stderr: '' }
      if (args[0] === 'clone') {
        const target = args[args.length - 1] ?? ''
        await mkdir(target, { recursive: true })
        return { stdout: '', stderr: '' }
      }
      if (args[0] === 'rev-parse') {
        headReads += 1
        // The post-clone assertion sees the requested branch; the last gate
        // before the table write sees that the checkout moved.
        return { stdout: headReads === 1 ? 'feat/stable\n' : 'feat/moved\n', stderr: '' }
      }
      throw new Error(`unexpected Git command: ${args.join(' ')}`)
    },
  }

  await assert.rejects(
    () => addWorkspaceRepositories({
      workspaceRoot: root,
      git: fakeGit,
      repositories: [{ type: 'dev', source: svc, branch: 'feat/stable', slot: 'svc' }],
    }),
    (error: unknown) => {
      assert.ok(error instanceof RepositoryAddError)
      assert.equal(error.code, 'repository-add-branch-mismatch')
      assert.match(error.message, /right before writing WORKSPACE\.md/u)
      assert.match(error.message, /feat\/moved/u)
      assert.match(error.message, /not written/u)
      return true
    },
  )

  assert.equal(headReads, 2, 'one HEAD read after the clone and one right before the table write')
  assert.equal(await readFile(join(root, 'WORKSPACE.md'), 'utf8'), beforeTable)
  assert.deepEqual((await readdir(root)).sort(), beforeEntries)
  assert.equal(await pathExists(join(root, 'svc')), false)
})

test('default slot derivation handles URL shapes and refuses unsafe slots', () => {
  assert.equal(repositorySlotBaseFromSource('https://github.com/org/My.Repo.git'), 'My.Repo')
  assert.equal(repositorySlotBaseFromSource('https://github.com/org/My.Repo.git/'), 'My.Repo')
  assert.equal(repositorySlotBaseFromSource('git@github.com:org/repo.git'), 'repo')
  assert.equal(repositorySlotBaseFromSource('git@github.com:repo.git'), 'repo')
  assert.equal(repositorySlotBaseFromSource('file:///tmp/sources/bar'), 'bar')
  assert.equal(repositorySlotBaseFromSource('/tmp/sources/foo.git'), 'foo')
  assert.equal(repositorySlotBaseFromSource('https://github.com/org/My%20Repo'), 'My-Repo')
  assert.equal(repositorySlotBaseFromSource('https://github.com/org/docs.git'), 'docs-repo')

  assert.equal(isSafeRepositorySlot('repo'), true)
  assert.equal(isSafeRepositorySlot('../escape'), false)
  assert.equal(isSafeRepositorySlot('a/b'), false)
  assert.equal(isSafeRepositorySlot('docs'), false)
  assert.equal(isSafeRepositorySlot('.hidden'), false)
  assert.equal(isSafeRepositorySlot(''), false)
})
