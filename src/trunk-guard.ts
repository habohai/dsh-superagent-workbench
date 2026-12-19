/**
 * The trunk boundary shared by every branch-advancing repository action.
 *
 * A repository's trunk is its recorded remote HEAD branch (the local symbol
 * `refs/remotes/<remote>/HEAD` a clone leaves behind) plus the reserved names
 * `main` and `master`, always. The plugin may push assigned branches, open
 * pull requests (any target branch, including the trunk) and merge
 * intermediate branches into its own feature branch — but no action may
 * advance a trunk branch.
 *
 * `merge`, `rebase`, `cherry-pick` and a direct `push` are trunk-advancing
 * operations (`TRUNK_ADVANCING_OPERATIONS`). Tagging a commit on the trunk
 * does not advance trunk content and therefore is not one of them.
 *
 * This module performs no writes: it reads the recorded remote HEAD symbols
 * and the reserved names, then answers whether one branch may be advanced.
 */

import type { GitRunner } from './git-runner.js'

/** Branch names that are always trunk, whatever a repository's remote HEAD says. */
export const TRUNK_RESERVED_BRANCHES = ['main', 'master'] as const

/** Operations that would move a trunk branch forward and are therefore refused. */
export const TRUNK_ADVANCING_OPERATIONS = ['merge', 'rebase', 'cherry-pick', 'push'] as const

/** One operation that can advance a branch. */
export type TrunkAdvancingOperation = (typeof TRUNK_ADVANCING_OPERATIONS)[number]

/** Snapshot of the trunk branches of one repository. */
export interface TrunkBoundary {
  /** Every branch name that is trunk: reserved names plus recorded remote HEADs. */
  branches: string[]
  /** The reserved names, always trunk. */
  reserved: string[]
  /** Branch names recorded as a remote HEAD (`refs/remotes/<remote>/HEAD`). */
  remoteHead: string[]
}

/** Why one branch was classified as trunk. */
export type TrunkBranchSource = 'reserved' | 'remote-head'

/** Stable failure code of a refused trunk advance. */
export const TRUNK_ADVANCE_FORBIDDEN = 'trunk-advance-forbidden' as const

/**
 * A branch-advancing operation was refused because its target is trunk.
 * The message names the branch, its trunk source, and the human-only path
 * that stays available (push the branch and open a pull request).
 */
export class TrunkAdvanceError extends Error {
  readonly code = TRUNK_ADVANCE_FORBIDDEN

  /**
   * @param branch - trunk branch the operation tried to advance.
   * @param operation - refused operation.
   * @param source - whether the branch is trunk by reserved name or remote HEAD.
   * @param boundary - the full trunk snapshot used for the decision.
   */
  constructor(
    readonly branch: string,
    readonly operation: TrunkAdvancingOperation,
    readonly source: TrunkBranchSource,
    readonly boundary: TrunkBoundary,
  ) {
    super(trunkAdvanceMessage(branch, operation, source, boundary))
    this.name = 'TrunkAdvanceError'
  }
}

/**
 * Build the human-readable refusal. It says what was attempted, why the
 * branch is trunk, and the path that does not advance the trunk.
 * @param branch - trunk branch the operation tried to advance.
 * @param operation - refused operation.
 * @param source - whether the branch is trunk by reserved name or remote HEAD.
 * @param boundary - the full trunk snapshot.
 * @returns one clear sentence.
 */
export function trunkAdvanceMessage(
  branch: string,
  operation: TrunkAdvancingOperation,
  source: TrunkBranchSource,
  boundary: TrunkBoundary,
): string {
  const why = source === 'reserved'
    ? `the reserved trunk name ${JSON.stringify(branch)} is always trunk`
    : `${JSON.stringify(branch)} is the repository's recorded remote HEAD`
  const list = boundary.branches.length === 0 ? 'main, master' : boundary.branches.join(', ')
  return `${TRUNK_ADVANCE_FORBIDDEN}: refusing to ${operation} ${JSON.stringify(branch)} — ${why}. `
    + `Trunk branches (${list}) can only be advanced by a human; the plugin may push the branch and `
    + `open a pull request targeting ${JSON.stringify(branch)} instead.`
}

/**
 * Read the trunk branches of one repository.
 *
 * The reserved names are always trunk. In addition, every remote whose
 * locally recorded HEAD symbol (`refs/remotes/<remote>/HEAD`) points at a
 * branch contributes that branch. A missing remote, a missing HEAD symbol, or
 * a HEAD symbol that points at no branch is ignored — the reserved names still
 * apply. Nothing is fetched and no remote is contacted.
 * @param git - local Git runner.
 * @param repoPath - repository worktree path.
 * @param signal - optional cancellation signal.
 * @returns the trunk snapshot.
 */
export async function readTrunkBoundary(
  git: GitRunner,
  repoPath: string,
  signal?: AbortSignal,
): Promise<TrunkBoundary> {
  const reserved = [...TRUNK_RESERVED_BRANCHES]
  const remoteHead = new Set<string>()

  let remotes: string[] = []
  try {
    const listed = await git.run(['remote'], {
      cwd: repoPath,
      ...(signal === undefined ? {} : { signal }),
    })
    remotes = listed.stdout.split(/\r?\n/u).map(line => line.trim()).filter(line => line !== '')
  } catch (error) {
    if (signal?.aborted === true) throw error
    // Not a readable repository: the reserved names still form the boundary.
    remotes = []
  }

  for (const remote of remotes) {
    try {
      const ref = await git.run(
        ['symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`],
        { cwd: repoPath, ...(signal === undefined ? {} : { signal }) },
      )
      const target = ref.stdout.trim()
      const prefix = `refs/remotes/${remote}/`
      if (target.startsWith(prefix)) {
        const branch = target.slice(prefix.length)
        if (branch !== '') remoteHead.add(branch)
      }
    } catch (error) {
      if (signal?.aborted === true) throw error
      // A remote without a recorded HEAD symbol adds no trunk branch.
    }
  }

  const branches = [...new Set([...reserved, ...remoteHead])].sort()
  return { branches, reserved, remoteHead: [...remoteHead].sort() }
}

/**
 * Whether a branch name is trunk in one repository's snapshot.
 * @param branch - branch name to classify.
 * @param boundary - trunk snapshot from {@link readTrunkBoundary}.
 * @returns true when the branch is reserved or a recorded remote HEAD.
 */
export function isTrunkBranch(branch: string, boundary: TrunkBoundary): boolean {
  return boundary.branches.includes(branch)
}

/**
 * Classify why a branch is trunk.
 * @param branch - branch name to classify.
 * @param boundary - trunk snapshot.
 * @returns `reserved`, `remote-head`, or undefined when the branch is not trunk.
 */
export function trunkBranchSource(
  branch: string,
  boundary: TrunkBoundary,
): TrunkBranchSource | undefined {
  if (boundary.reserved.includes(branch)) return 'reserved'
  if (boundary.remoteHead.includes(branch)) return 'remote-head'
  return undefined
}

/**
 * Refuse every operation that would advance a trunk branch.
 *
 * This is the single guard every branch-advancing path calls before it runs
 * `git merge`, `git rebase`, `git cherry-pick` or `git push`. Ordinary
 * (non-trunk) branches pass through untouched.
 * @param input - trunk snapshot, target branch, and operation.
 * @throws TrunkAdvanceError when the branch is trunk.
 */
export function assertBranchMayAdvance(input: {
  boundary: TrunkBoundary
  branch: string
  operation: TrunkAdvancingOperation
}): void {
  const source = trunkBranchSource(input.branch, input.boundary)
  if (source === undefined) return
  throw new TrunkAdvanceError(input.branch, input.operation, source, input.boundary)
}
