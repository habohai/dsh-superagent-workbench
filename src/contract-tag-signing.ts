/**
 * Contract-tag signing: verify the human's merge result and create the tag on
 * the trunk.
 *
 * After a human reviews and merges the contract pull request, the plugin may
 * sign the contract by creating a tag on the trunk commit that carries the
 * merge. This module does the two things that need that merged result:
 *
 * - {@link verifyContractMerge} finds the trunk branch whose commit contains
 *   the contract branch tip. Trunk branch names come from the shared 06
 *   boundary (`readTrunkBoundary`: the recorded remote HEAD branch plus the
 *   reserved `main` / `master` names). A commit is accepted only when it is a
 *   trunk branch's commit and the contract branch is an ancestor of it.
 * - {@link createContractTagOnTrunk} creates an annotated tag at that commit.
 *
 * Nothing here merges, rebases, pushes, fetches or edits a trunk commit: a tag
 * is a new ref only. Callers pass a `GitRunner` and a repository path.
 */

import { GitCommandError } from './git-runner.js'
import type { GitRunner } from './git-runner.js'
import type { TrunkBoundary } from './trunk-guard.js'

/** One concrete trunk ref that the merge verification considered. */
export interface ContractTrunkCandidate {
  /** Trunk branch name from the shared 06 boundary. */
  branch: string
  /** Full ref name (`refs/heads/<branch>` or `refs/remotes/<remote>/<branch>`). */
  ref: string
  /** Commit the ref resolves to. */
  commit: string
  /** Local branch or remote-tracking ref. */
  source: 'local' | 'remote'
  /** Remote name for a remote-tracking ref. */
  remote?: string
}

/** Why the merge result could not be verified (or which trunk commit to tag). */
export type ContractMergeFailureReason =
  | 'branch-is-trunk'
  | 'branch-not-found'
  | 'trunk-not-found'
  | 'merge-not-verified'
  | 'trunk-ambiguous'

/** Result of checking whether the contract branch is merged into a trunk. */
export interface ContractMergeVerification {
  ok: boolean
  /** The branch recorded for the contract repository (the PR head). */
  branch: string
  /** The trunk branch whose commit carries the verified merge, when `ok`. */
  trunk?: string
  /** The trunk ref that resolved to the verified commit, when `ok`. */
  ref?: string
  /** The verified trunk commit the tag may point at, when `ok`. */
  commit?: string
  /** Every trunk ref that was resolved for this repository. */
  candidates: ContractTrunkCandidate[]
  /** Trunk refs whose commit contains the contract branch tip. */
  merged: ContractTrunkCandidate[]
  /** Machine reason when `ok` is false. */
  reason?: ContractMergeFailureReason
  /** Readable explanation, empty when `ok` is true. */
  message: string
}

/** Input for verifying the human merge result of one contract branch. */
export interface VerifyContractMergeInput {
  git: GitRunner
  /** Contract repository worktree path. */
  repoPath: string
  /** Branch recorded for the contract repository in WORKSPACE.md (the PR head). */
  branch: string
  /** Trunk snapshot from the shared 06 boundary. */
  boundary: TrunkBoundary
  signal?: AbortSignal
}

/** Input for creating the contract tag at a verified trunk commit. */
export interface CreateContractTagInput {
  /** Tag name the human gave (or chose). */
  tag: string
  /** Verified trunk commit the tag must point at. */
  commit: string
  /** Contract branch whose pull request the human merged. */
  branch: string
  /** Trunk branch that carries the merge. */
  trunk: string
}

async function resolveCommit(
  git: GitRunner,
  repoPath: string,
  ref: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const result = await git.run(
      ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`],
      { cwd: repoPath, ...(signal === undefined ? {} : { signal }) },
    )
    const commit = result.stdout.trim()
    return commit === '' ? undefined : commit
  } catch (error) {
    if (signal?.aborted === true) throw error
    return undefined
  }
}

/**
 * Whether one commit is an ancestor of another (including equality).
 *
 * `git merge-base --is-ancestor` exits 1 for "not an ancestor"; every other
 * failure (bad object, unreadable repository, timeout) is rethrown so the
 * caller can report it instead of treating it as a verified merge.
 */
async function containsCommit(
  git: GitRunner,
  repoPath: string,
  ancestor: string,
  descendant: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    await git.run(
      ['merge-base', '--is-ancestor', ancestor, descendant],
      { cwd: repoPath, ...(signal === undefined ? {} : { signal }) },
    )
    return true
  } catch (error) {
    if (signal?.aborted === true) throw error
    if (error instanceof GitCommandError && error.exitCode === 1) return false
    throw error
  }
}

/** List the configured remotes; unreadable repository state adds none. */
async function remoteNames(git: GitRunner, repoPath: string, signal?: AbortSignal): Promise<string[]> {
  try {
    const listed = await git.run(['remote'], {
      cwd: repoPath,
      ...(signal === undefined ? {} : { signal }),
    })
    return listed.stdout.split(/\r?\n/u).map(line => line.trim()).filter(line => line !== '').sort()
  } catch (error) {
    if (signal?.aborted === true) throw error
    return []
  }
}

/**
 * Resolve every concrete trunk ref for one repository.
 *
 * The branch names come from the shared 06 boundary, so this cannot grow a
 * second definition of "trunk": the recorded remote HEAD branch plus the
 * reserved `main` / `master` names. Both the local branches and the
 * remote-tracking refs (`refs/remotes/<remote>/<branch>`) are resolved, so a
 * human merge that reached the repository through `git fetch` is visible even
 * when the local branch itself was not fast-forwarded.
 * @param git - local Git runner.
 * @param repoPath - contract repository worktree path.
 * @param boundary - trunk snapshot from `readTrunkBoundary`.
 * @param signal - optional cancellation signal.
 * @returns the resolved trunk refs, in a stable order.
 */
export async function readContractTrunkCandidates(
  git: GitRunner,
  repoPath: string,
  boundary: TrunkBoundary,
  signal?: AbortSignal,
): Promise<ContractTrunkCandidate[]> {
  const branches = [...new Set(boundary.branches)].sort()
  const candidates: ContractTrunkCandidate[] = []
  for (const branch of branches) {
    const ref = `refs/heads/${branch}`
    const commit = await resolveCommit(git, repoPath, ref, signal)
    if (commit !== undefined) candidates.push({ branch, ref, commit, source: 'local' })
  }
  for (const remote of await remoteNames(git, repoPath, signal)) {
    for (const branch of branches) {
      const ref = `refs/remotes/${remote}/${branch}`
      const commit = await resolveCommit(git, repoPath, ref, signal)
      if (commit !== undefined) candidates.push({ branch, ref, commit, source: 'remote', remote })
    }
  }
  return candidates
}

/** Prefer a remote HEAD branch ref, then remote-tracking refs, then local refs. */
function candidateRank(candidate: ContractTrunkCandidate, boundary: TrunkBoundary): string {
  const head = boundary.remoteHead.includes(candidate.branch) ? '0' : '1'
  const source = candidate.source === 'remote' ? '0' : '1'
  return `${head}:${source}:${candidate.branch}:${candidate.ref}`
}

function shortCommit(commit: string): string {
  return commit.slice(0, 12)
}

function describeCandidates(candidates: readonly ContractTrunkCandidate[]): string {
  if (candidates.length === 0) return '(no trunk ref resolved)'
  return candidates.map(candidate => `${candidate.ref} at ${shortCommit(candidate.commit)}`).join(', ')
}

/**
 * Verify that a human merged the contract branch into a trunk branch.
 *
 * The contract branch tip must be an ancestor of a trunk commit. When several
 * trunk refs contain it, the most advanced commit (the one no other merged
 * trunk commit descends from) is chosen; divergent trunk tips are refused as
 * ambiguous rather than guessed. A trunk branch may never itself be the
 * "contract branch" - that would let the plugin tag the trunk without a merge.
 * @param input - Git runner, contract repository path, branch, 06 boundary.
 * @returns the verified trunk commit, or a readable reason why none exists.
 */
export async function verifyContractMerge(input: VerifyContractMergeInput): Promise<ContractMergeVerification> {
  const { git, repoPath, boundary } = input
  const branch = input.branch.trim()
  const base = { branch, candidates: [] as ContractTrunkCandidate[], merged: [] as ContractTrunkCandidate[] }

  if (branch !== '' && boundary.branches.includes(branch)) {
    return {
      ...base,
      ok: false,
      reason: 'branch-is-trunk',
      message: `The contract branch ${JSON.stringify(branch)} recorded in the WORKSPACE.md repository table is itself a trunk branch `
        + `(${boundary.branches.join(', ')}). A contract tag is only created after a human merged a pull request from a non-trunk branch `
        + 'into the trunk; refusing to tag the trunk branch itself. No tag was created.',
    }
  }

  const branchCommit = branch === ''
    ? undefined
    : await resolveCommit(git, repoPath, `refs/heads/${branch}`, input.signal)
  const candidates = await readContractTrunkCandidates(git, repoPath, boundary, input.signal)
  if (candidates.length === 0) {
    return {
      ...base,
      candidates,
      ok: false,
      reason: 'trunk-not-found',
      message: `No local trunk ref could be resolved for this repository. The trunk boundary names the branches `
        + `(${boundary.branches.join(', ') || 'none'}), but neither a local branch nor a remote-tracking ref exists for them. `
        + 'Fetch the trunk or check the repository, then retry. No tag was created.',
    }
  }
  if (branch === '' || branchCommit === undefined) {
    return {
      ...base,
      candidates,
      ok: false,
      reason: 'branch-not-found',
      message: `The contract branch ${JSON.stringify(branch)} recorded in the WORKSPACE.md repository table does not exist locally `
        + `(refs/heads/${branch}). The workspace worktree should check it out; the merge result cannot be verified. No tag was created.`,
    }
  }

  const merged = candidates.filter(candidate => candidate.commit === branchCommit)
  for (const candidate of candidates) {
    if (candidate.commit === branchCommit) continue
    if (await containsCommit(git, repoPath, branchCommit, candidate.commit, input.signal)) {
      merged.push(candidate)
    }
  }
  if (merged.length === 0) {
    return {
      ...base,
      candidates,
      ok: false,
      reason: 'merge-not-verified',
      message: `The contract branch ${JSON.stringify(branch)} (${shortCommit(branchCommit)}) is not merged into any trunk branch. `
        + `Checked ${describeCandidates(candidates)}. The human must review and merge the contract pull request into the trunk first; `
        + 'no tag was created.',
    }
  }

  const byCommit = new Map<string, ContractTrunkCandidate[]>()
  for (const candidate of merged) {
    const list = byCommit.get(candidate.commit)
    if (list === undefined) byCommit.set(candidate.commit, [candidate])
    else list.push(candidate)
  }
  const commits = [...byCommit.keys()]
  let tip: string
  if (commits.length === 1) {
    tip = commits[0]!
  } else {
    const maximal: string[] = []
    for (const commit of commits) {
      let advanced = false
      for (const other of commits) {
        if (other === commit) continue
        if (await containsCommit(git, repoPath, commit, other, input.signal)) {
          advanced = true
          break
        }
      }
      if (!advanced) maximal.push(commit)
    }
    if (maximal.length !== 1) {
      return {
        ...base,
        candidates,
        merged,
        ok: false,
        reason: 'trunk-ambiguous',
        message: `Trunk refs point at different commits that all contain contract branch ${JSON.stringify(branch)}: `
          + `${describeCandidates(merged)}. Refusing to guess which trunk commit to tag; no tag was created.`,
      }
    }
    tip = maximal[0]!
  }

  const chosen = [...byCommit.get(tip)!].sort((left, right) => (
    candidateRank(left, boundary).localeCompare(candidateRank(right, boundary))
  ))[0]!
  return {
    ...base,
    candidates,
    merged,
    ok: true,
    trunk: chosen.branch,
    ref: chosen.ref,
    commit: tip,
    message: `Contract branch ${JSON.stringify(branch)} is merged into trunk branch ${JSON.stringify(chosen.branch)} `
      + `at ${tip} (${chosen.ref}).`,
  }
}

/**
 * Whether one tag name is a valid Git tag name.
 * @param git - local Git runner.
 * @param repoPath - repository worktree path.
 * @param tag - candidate tag name (without `refs/tags/`).
 * @param signal - optional cancellation signal.
 * @returns true only when `git check-ref-format refs/tags/<tag>` accepts it.
 */
export async function isValidContractTagName(
  git: GitRunner,
  repoPath: string,
  tag: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (tag === '' || tag.trim() !== tag || tag.startsWith('-')) return false
  try {
    await git.run(
      ['check-ref-format', `refs/tags/${tag}`],
      { cwd: repoPath, ...(signal === undefined ? {} : { signal }) },
    )
    return true
  } catch (error) {
    if (signal?.aborted === true) throw error
    return false
  }
}

/**
 * Whether any tag ref with this exact name exists (peelable or not).
 * @param git - local Git runner.
 * @param repoPath - repository worktree path.
 * @param tag - tag name (without `refs/tags/`).
 * @param signal - optional cancellation signal.
 * @returns true when `refs/tags/<tag>` exists.
 */
export async function contractTagRefPresent(
  git: GitRunner,
  repoPath: string,
  tag: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (tag === '') return false
  try {
    await git.run(
      ['show-ref', '--verify', '--quiet', `refs/tags/${tag}`],
      { cwd: repoPath, ...(signal === undefined ? {} : { signal }) },
    )
    return true
  } catch (error) {
    if (signal?.aborted === true) throw error
    return false
  }
}

/**
 * Resolve the commit a local tag points at (its peeled commit).
 * @param git - local Git runner.
 * @param repoPath - repository worktree path.
 * @param tag - tag name (without `refs/tags/`).
 * @param signal - optional cancellation signal.
 * @returns the peeled commit, or undefined when the tag is missing or not a commit tag.
 */
export async function contractTagCommit(
  git: GitRunner,
  repoPath: string,
  tag: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (tag === '') return undefined
  return resolveCommit(git, repoPath, `refs/tags/${tag}`, signal)
}

/**
 * Build the annotated tag message for a verified contract merge.
 * @param input - tag name, verified trunk commit, contract branch, trunk branch.
 * @returns a short human-readable message.
 */
export function contractTagMessage(input: CreateContractTagInput): string {
  return [
    `Contract tag ${input.tag}`,
    '',
    `Verified merge of contract branch ${input.branch} into trunk ${input.trunk} at ${input.commit}.`,
    'Created by superagent-workbench after a human reviewed and merged the contract pull request.',
    'The plugin only created this tag; it did not merge or change the trunk.',
  ].join('\n')
}

/**
 * Create the annotated contract tag at the verified trunk commit.
 *
 * Only a new tag ref is written. No branch, trunk commit or index is touched,
 * and the tag is never forced: an existing tag is the caller's refusal.
 * @param git - local Git runner.
 * @param repoPath - contract repository worktree path.
 * @param input - tag name and the verified trunk facts.
 * @param signal - optional cancellation signal.
 */
export async function createContractTagOnTrunk(
  git: GitRunner,
  repoPath: string,
  input: CreateContractTagInput,
  signal?: AbortSignal,
): Promise<void> {
  await git.run(
    ['tag', '-a', input.tag, '-m', contractTagMessage(input), input.commit],
    { cwd: repoPath, ...(signal === undefined ? {} : { signal }) },
  )
}
