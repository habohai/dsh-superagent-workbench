import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createGitRunner } from '../src/git-runner.js'
import { readTrunkBoundary } from '../src/trunk-guard.js'
import {
  contractTagCommit,
  contractTagRefPresent,
  createContractTagOnTrunk,
  isValidContractTagName,
  verifyContractMerge,
} from '../src/contract-tag-signing.js'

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
  }).trim()
}

async function initRepo(directory: string): Promise<string> {
  await mkdir(directory, { recursive: true })
  runGit(directory, 'init', '-q', '-b', 'main')
  await writeFile(join(directory, 'README.md'), '# fixture\n', 'utf8')
  runGit(directory, 'add', '.')
  runGit(directory, 'commit', '-q', '-m', 'initial')
  return runGit(directory, 'rev-parse', 'HEAD')
}

/** Commit one contract change on the branch the contract PR comes from. */
async function commitContract(directory: string, branch = 'feature/contract'): Promise<string> {
  runGit(directory, 'checkout', '-q', '-b', branch)
  await writeFile(join(directory, 'contract.md'), '# Contract v1\n', 'utf8')
  runGit(directory, 'add', '.')
  runGit(directory, 'commit', '-q', '-m', 'contract change')
  return runGit(directory, 'rev-parse', 'HEAD')
}

async function withRepo(body: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'contract-tag-signing-'))
  try {
    await initRepo(root)
    await body(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('verifyContractMerge refuses before the human merge and accepts the trunk commit afterwards', async () => {
  await withRepo(async (root) => {
    const initial = runGit(root, 'rev-parse', 'main')
    const contractTip = await commitContract(root)
    const boundary = await readTrunkBoundary(git, root)
    assert.deepEqual(boundary.branches, ['main', 'master'])

    const before = await verifyContractMerge({ git, repoPath: root, branch: 'feature/contract', boundary })
    assert.equal(before.ok, false)
    assert.equal(before.reason, 'merge-not-verified')
    assert.equal(before.merged.length, 0)
    assert.match(before.message, /feature\/contract/u)
    assert.match(before.message, /not merged into any trunk/u)
    assert.match(before.message, /no tag was created/iu)

    runGit(root, 'checkout', '-q', 'main')
    runGit(root, 'merge', '--no-ff', '-q', '-m', 'merge contract PR', 'feature/contract')
    const merged = runGit(root, 'rev-parse', 'HEAD')
    assert.notEqual(merged, initial)

    const after = await verifyContractMerge({ git, repoPath: root, branch: 'feature/contract', boundary })
    assert.equal(after.ok, true)
    assert.equal(after.trunk, 'main')
    assert.equal(after.ref, 'refs/heads/main')
    assert.equal(after.commit, merged)
    assert.equal(after.reason, undefined)
    assert.ok(after.merged.some(candidate => candidate.commit === merged))
    assert.equal(runGit(root, 'rev-parse', contractTip), contractTip)
  })
})

test('the most advanced trunk commit is tagged when several trunk refs contain the merge', async () => {
  await withRepo(async (root) => {
    await commitContract(root)
    runGit(root, 'checkout', '-q', 'main')
    runGit(root, 'merge', '--no-ff', '-q', '-m', 'merge contract PR', 'feature/contract')
    const mergeCommit = runGit(root, 'rev-parse', 'HEAD')

    // A remote-tracking ref lags behind the local trunk branch.
    runGit(root, 'remote', 'add', 'origin', '/nonexistent/origin.git')
    runGit(root, 'update-ref', 'refs/remotes/origin/main', mergeCommit)

    await writeFile(join(root, 'next.md'), 'after the merge\n', 'utf8')
    runGit(root, 'add', '.')
    runGit(root, 'commit', '-q', '-m', 'advance main')
    const tip = runGit(root, 'rev-parse', 'main')

    const verification = await verifyContractMerge({
      git,
      repoPath: root,
      branch: 'feature/contract',
      boundary: await readTrunkBoundary(git, root),
    })
    assert.equal(verification.ok, true)
    assert.equal(verification.commit, tip, 'the tag belongs on the current trunk commit, not the lagging tracking ref')
    assert.ok(verification.candidates.some(candidate => candidate.ref === 'refs/remotes/origin/main'))
  })
})

test('a recorded remote HEAD branch is trunk and a merge into a non-trunk branch is not verified', async () => {
  await withRepo(async (root) => {
    await commitContract(root)
    const initial = runGit(root, 'rev-parse', 'main')
    runGit(root, 'branch', 'trunkline', 'main')
    runGit(root, 'branch', 'release/x', 'main')
    runGit(root, 'remote', 'add', 'origin', '/nonexistent/origin.git')
    runGit(root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunkline')

    const boundary = await readTrunkBoundary(git, root)
    assert.deepEqual(boundary.remoteHead, ['trunkline'])
    assert.deepEqual(boundary.branches, ['main', 'master', 'trunkline'])

    runGit(root, 'checkout', '-q', 'release/x')
    runGit(root, 'merge', '--no-ff', '-q', '-m', 'merge into a non-trunk branch', 'feature/contract')
    const nonTrunk = await verifyContractMerge({ git, repoPath: root, branch: 'feature/contract', boundary })
    assert.equal(nonTrunk.ok, false)
    assert.equal(nonTrunk.reason, 'merge-not-verified')
    assert.match(nonTrunk.message, /trunkline/u)
    assert.equal(runGit(root, 'rev-parse', 'main'), initial)

    runGit(root, 'checkout', '-q', 'trunkline')
    runGit(root, 'merge', '--no-ff', '-q', '-m', 'merge contract PR', 'feature/contract')
    const merged = runGit(root, 'rev-parse', 'trunkline')
    const verified = await verifyContractMerge({ git, repoPath: root, branch: 'feature/contract', boundary })
    assert.equal(verified.ok, true)
    assert.equal(verified.trunk, 'trunkline')
    assert.equal(verified.commit, merged)
  })
})

test('a trunk branch is never accepted as the contract branch and a missing branch is refused', async () => {
  await withRepo(async (root) => {
    const boundary = await readTrunkBoundary(git, root)
    const trunk = await verifyContractMerge({ git, repoPath: root, branch: 'main', boundary })
    assert.equal(trunk.ok, false)
    assert.equal(trunk.reason, 'branch-is-trunk')
    assert.match(trunk.message, /trunk branch/u)
    assert.match(trunk.message, /No tag was created/iu)

    const missing = await verifyContractMerge({ git, repoPath: root, branch: 'feature/missing', boundary })
    assert.equal(missing.ok, false)
    assert.equal(missing.reason, 'branch-not-found')
    assert.match(missing.message, /feature\/missing/u)
    assert.match(missing.message, /No tag was created/iu)
  })
})

test('divergent trunk tips that both contain the merge are refused as ambiguous', async () => {
  await withRepo(async (root) => {
    await commitContract(root)
    runGit(root, 'branch', 'master', 'main')
    runGit(root, 'checkout', '-q', 'main')
    runGit(root, 'merge', '--no-ff', '-q', '-m', 'merge into main', 'feature/contract')
    runGit(root, 'checkout', '-q', 'master')
    runGit(root, 'merge', '--no-ff', '-q', '-m', 'merge into master', 'feature/contract')
    assert.notEqual(runGit(root, 'rev-parse', 'main'), runGit(root, 'rev-parse', 'master'))

    const verification = await verifyContractMerge({
      git,
      repoPath: root,
      branch: 'feature/contract',
      boundary: await readTrunkBoundary(git, root),
    })
    assert.equal(verification.ok, false)
    assert.equal(verification.reason, 'trunk-ambiguous')
    assert.match(verification.message, /Refusing to guess/u)
    assert.match(verification.message, /no tag was created/iu)
  })
})

test('tag names are validated and a created tag is annotated at the trunk commit without moving anything', async () => {
  await withRepo(async (root) => {
    assert.equal(await isValidContractTagName(git, root, 'v1.0.0'), true)
    assert.equal(await isValidContractTagName(git, root, 'release/contract-1'), true)
    assert.equal(await isValidContractTagName(git, root, 'v1..0'), false)
    assert.equal(await isValidContractTagName(git, root, 'bad name'), false)
    assert.equal(await isValidContractTagName(git, root, 'v1.0.0.lock'), false)
    assert.equal(await isValidContractTagName(git, root, '-v1.0.0'), false)
    assert.equal(await isValidContractTagName(git, root, ''), false)

    assert.equal(await contractTagRefPresent(git, root, 'v1.0.0'), false)
    assert.equal(await contractTagCommit(git, root, 'v1.0.0'), undefined)

    await commitContract(root)
    runGit(root, 'checkout', '-q', 'main')
    runGit(root, 'merge', '--no-ff', '-q', '-m', 'merge contract PR', 'feature/contract')
    const commit = runGit(root, 'rev-parse', 'HEAD')
    const headBefore = runGit(root, 'rev-parse', 'HEAD')
    const branchBefore = runGit(root, 'rev-parse', 'feature/contract')

    await createContractTagOnTrunk(git, root, {
      tag: 'v1.0.0',
      commit,
      branch: 'feature/contract',
      trunk: 'main',
    })

    assert.equal(runGit(root, 'cat-file', '-t', 'refs/tags/v1.0.0'), 'tag', 'the contract tag is annotated')
    assert.equal(runGit(root, 'rev-parse', 'refs/tags/v1.0.0^{commit}'), commit)
    assert.equal(await contractTagRefPresent(git, root, 'v1.0.0'), true)
    assert.equal(await contractTagCommit(git, root, 'v1.0.0'), commit)
    assert.match(runGit(root, 'tag', '--list', '--format=%(contents)', 'v1.0.0'), /Verified merge/u)

    assert.equal(runGit(root, 'rev-parse', 'HEAD'), headBefore, 'tagging changes no trunk commit content')
    assert.equal(runGit(root, 'rev-parse', 'main'), headBefore)
    assert.equal(runGit(root, 'rev-parse', 'feature/contract'), branchBefore)
    assert.equal(runGit(root, 'branch', '--show-current'), 'main')
  })
})
