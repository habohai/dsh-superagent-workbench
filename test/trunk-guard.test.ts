import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createGitRunner } from '../src/git-runner.js'
import type { GitRunner } from '../src/git-runner.js'
import { preflightTaskRepoMerge, mergeTaskBranch } from '../src/task-integration.js'
import {
  TRUNK_ADVANCING_OPERATIONS,
  TRUNK_RESERVED_BRANCHES,
  TrunkAdvanceError,
  assertBranchMayAdvance,
  isTrunkBranch,
  readTrunkBoundary,
  trunkAdvanceMessage,
  trunkBranchSource,
} from '../src/trunk-guard.js'
import type { TrunkAdvancingOperation, TrunkBoundary } from '../src/trunk-guard.js'

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Trunk Guard Test',
  GIT_AUTHOR_EMAIL: 'trunk-guard-test@example.invalid',
  GIT_COMMITTER_NAME: 'Trunk Guard Test',
  GIT_COMMITTER_EMAIL: 'trunk-guard-test@example.invalid',
}

function git(args: readonly string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] })
}

function runner(): GitRunner {
  return createGitRunner({ timeoutMs: 30_000, concurrency: 4 })
}

async function createRepo(directory: string, branch: string): Promise<string> {
  await mkdir(directory, { recursive: true })
  git(['init', '-q', '-b', branch], directory)
  await writeFile(join(directory, 'README.md'), '# fixture\n', 'utf8')
  git(['add', '.'], directory)
  git(['commit', '-q', '-m', 'initial'], directory)
  return git(['rev-parse', 'HEAD'], directory).trim()
}

const NO_REMOTE: TrunkBoundary = { branches: ['main', 'master'], reserved: ['main', 'master'], remoteHead: [] }

test('reserved main and master are always trunk, with or without a remote HEAD record', async () => {
  const root = await mkdtemp(join(tmpdir(), 'trunk-guard-reserved-'))
  try {
    await createRepo(root, 'dev')
    const boundary = await readTrunkBoundary(runner(), root)
    assert.deepEqual(boundary, NO_REMOTE)
    assert.equal(isTrunkBranch('main', boundary), true)
    assert.equal(isTrunkBranch('master', boundary), true)
    assert.equal(isTrunkBranch('dev', boundary), false)
    assert.equal(trunkBranchSource('main', boundary), 'reserved')
    assert.equal(trunkBranchSource('master', boundary), 'reserved')
    assert.equal(trunkBranchSource('dev', boundary), undefined)

    // The ordinary feature branch is not blocked by the boundary.
    assert.doesNotThrow(() => assertBranchMayAdvance({ boundary, branch: 'dev', operation: 'merge' }))
    assert.doesNotThrow(() => assertBranchMayAdvance({ boundary, branch: 'dev', operation: 'rebase' }))
    assert.doesNotThrow(() => assertBranchMayAdvance({ boundary, branch: 'dev', operation: 'cherry-pick' }))
    assert.doesNotThrow(() => assertBranchMayAdvance({ boundary, branch: 'dev', operation: 'push' }))

    for (const branch of TRUNK_RESERVED_BRANCHES) {
      for (const operation of TRUNK_ADVANCING_OPERATIONS) {
        assert.throws(
          () => assertBranchMayAdvance({ boundary, branch, operation }),
          (error: unknown) => {
            assert.equal(error instanceof TrunkAdvanceError, true)
            const refused = error as TrunkAdvanceError
            assert.equal(refused.code, 'trunk-advance-forbidden')
            assert.equal(refused.branch, branch)
            assert.equal(refused.operation, operation)
            assert.equal(refused.source, 'reserved')
            assert.match(refused.message, /trunk-advance-forbidden/)
            assert.match(refused.message, new RegExp(branch))
            return true
          },
        )
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the recorded remote HEAD branch is trunk even when it is neither main nor master', async () => {
  const root = await mkdtemp(join(tmpdir(), 'trunk-guard-remote-head-'))
  try {
    const work = join(root, 'work')
    await createRepo(work, 'main')
    git(['remote', 'add', 'origin', join(root, 'origin.git')], work)
    git(['init', '-q', '--bare', join(root, 'origin.git')], root)
    git(['push', '-q', 'origin', 'main'], work)
    // A clone records origin/HEAD -> origin/main; point the local record at a
    // deployment-specific trunk branch name to prove the record is honoured.
    git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunkline'], work)

    const boundary = await readTrunkBoundary(runner(), work)
    assert.deepEqual(boundary.reserved, ['main', 'master'])
    assert.deepEqual(boundary.remoteHead, ['trunkline'])
    assert.deepEqual(boundary.branches, ['main', 'master', 'trunkline'])
    assert.equal(trunkBranchSource('trunkline', boundary), 'remote-head')

    assert.throws(
      () => assertBranchMayAdvance({ boundary, branch: 'trunkline', operation: 'merge' }),
      (error: unknown) => {
        assert.equal(error instanceof TrunkAdvanceError, true)
        const refused = error as TrunkAdvanceError
        assert.equal(refused.source, 'remote-head')
        assert.match(refused.message, /trunk-advance-forbidden/)
        assert.match(refused.message, /recorded remote HEAD/)
        assert.match(refused.message, /pull request/)
        return true
      },
    )
    for (const operation of TRUNK_ADVANCING_OPERATIONS) {
      assert.throws(() => assertBranchMayAdvance({ boundary, branch: 'trunkline', operation }))
    }

    // Reserved names stay trunk whatever the remote HEAD says.
    assert.throws(() => assertBranchMayAdvance({ boundary, branch: 'main', operation: 'merge' }))
    // A feature branch is unaffected by the remote HEAD record.
    assert.doesNotThrow(() => assertBranchMayAdvance({ boundary, branch: 'feature/x', operation: 'merge' }))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('tagging on the trunk is not a trunk-advancing operation', () => {
  assert.equal((TRUNK_ADVANCING_OPERATIONS as readonly string[]).includes('tag'), false)
  assert.deepEqual([...TRUNK_ADVANCING_OPERATIONS], ['merge', 'rebase', 'cherry-pick', 'push'])
  const message = trunkAdvanceMessage('main', 'merge', 'reserved', NO_REMOTE)
  assert.match(message, /refusing to merge "main"/)
  assert.match(message, /reserved trunk name/)
  assert.match(message, /human/)
})

test('the integration preflight refuses a trunk requirement branch and allows a feature requirement branch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'trunk-guard-preflight-'))
  try {
    await createRepo(root, 'main')
    const baseline = git(['rev-parse', 'HEAD'], root).trim()
    git(['checkout', '-q', '-b', 'feature/demo'], root)
    git(['checkout', '-q', '-b', 'task/demo/01'], root)
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src', 'task.ts'), 'export const one = 1\n', 'utf8')
    git(['add', '.'], root)
    git(['commit', '-q', '-m', 'task work'], root)
    git(['checkout', '-q', 'feature/demo'], root)

    const allowed = await preflightTaskRepoMerge({
      repo: 'repo-a',
      requirementPath: root,
      taskBranch: 'task/demo/01',
      baseline,
      writablePaths: ['src'],
      writableModules: [],
      runner: runner(),
    })
    assert.equal(allowed.ok, true, allowed.problems.join('; '))
    assert.equal(allowed.requirementBranch, 'feature/demo')

    // Put the requirement worktree on the trunk and try again: the merge into
    // main must be refused with the clear trunk boundary message.
    git(['checkout', '-q', 'main'], root)
    const refused = await preflightTaskRepoMerge({
      repo: 'repo-a',
      requirementPath: root,
      taskBranch: 'task/demo/01',
      baseline,
      writablePaths: ['src'],
      writableModules: [],
      runner: runner(),
    })
    assert.equal(refused.ok, false)
    assert.equal(refused.requirementBranch, 'main')
    assert.match(refused.problems.join('; '), /trunk-advance-forbidden/)
    assert.match(refused.problems.join('; '), /refusing to merge "main"/)

    // The merge function refuses too, without moving HEAD, when called directly.
    const headBefore = git(['rev-parse', 'HEAD'], root).trim()
    const merged = await mergeTaskBranch(runner(), root, 'task/demo/01')
    assert.equal(merged.status, 'failed')
    assert.match(merged.reason ?? '', /trunk-advance-forbidden/)
    assert.equal(git(['rev-parse', 'HEAD'], root).trim(), headBefore)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the guard names every refused operation and the pull request alternative', () => {
  const operations: readonly TrunkAdvancingOperation[] = ['merge', 'rebase', 'cherry-pick', 'push']
  for (const operation of operations) {
    assert.throws(
      () => assertBranchMayAdvance({ boundary: NO_REMOTE, branch: 'master', operation }),
      (error: unknown) => {
        assert.equal(error instanceof TrunkAdvanceError, true)
        const text = (error as Error).message
        assert.match(text, /trunk-advance-forbidden/)
        assert.match(text, new RegExp(`refusing to ${operation} "master"`))
        assert.match(text, /open a pull request/)
        return true
      },
    )
  }
})
