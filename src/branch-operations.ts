/**
 * Host operations for the push / pull request / feature-merge capability with
 * a strict trunk boundary.
 *
 * The capability is deliberately narrow:
 *
 * - `push` pushes a branch assigned to this Workspace (the requirement branch
 *   or a branch checked out by one of its worktrees); pushing a trunk branch
 *   is refused because it would advance the trunk.
 * - `createPullRequest` opens a pull request for an assigned branch. Its target
 *   may be any branch, including the trunk — opening a pull request does not
 *   advance the trunk by itself and the human reviews and merges it.
 * - `merge` merges an intermediate branch into this Workspace's own feature
 *   branch (the branch recorded for the repository slot in `WORKSPACE.md`).
 *   Any trunk target — the repository's recorded remote HEAD branch as well as
 *   the reserved `main` / `master` names — is refused with
 *   `trunk-advance-forbidden`.
 * - `status` is read-only: it reports the trunk boundary, the assigned
 *   branches, and the current requirement branch for each repository.
 *
 * All mutations stay local except the explicit push and pull-request API call;
 * nothing here tags, fetches, rebases, or cherry-picks.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { GitRunner } from './git-runner.js'
import { readRepositoryContractTable } from './task-context.js'
import type { RepositoryContractRow } from './task-context.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import { createTrackerTokenResolver } from './credential-resolver.js'
import type { TrackerTokenResolver } from './credential-resolver.js'
import { createFetchTransport } from './external-issue-operations.js'
import type { IssueTrackerTransport } from './external-issue-operations.js'
import {
  TRACKER_LABELS,
  parseTrackerRemote,
  trackerCliHint,
  trackerCredentialRefs,
} from './issue-tracker.js'
import type { TrackerPlatform } from './issue-tracker.js'
import {
  parsePullRequestResponse,
  pullRequestCreateRequest,
  pullRequestFailureMessage,
} from './pull-request.js'
import {
  assertBranchMayAdvance,
  readTrunkBoundary,
  TrunkAdvanceError,
} from './trunk-guard.js'
import type { TrunkBoundary } from './trunk-guard.js'

/** Stable failure codes of the branch operations. */
export type BranchOperationErrorCode =
  | 'repo-required'
  | 'repo-not-found'
  | 'repo-read-only'
  | 'repo-not-git'
  | 'branch-invalid'
  | 'branch-not-found'
  | 'branch-not-assigned'
  | 'feat-branch-unknown'
  | 'target-not-feat-branch'
  | 'worktree-on-other-branch'
  | 'worktree-not-clean'
  | 'remote-required'
  | 'remote-not-found'
  | 'remote-unsupported'
  | 'missing-credential'
  | 'push-failed'
  | 'merge-conflict'
  | 'merge-failed'
  | 'api-failure'
  | 'pr-failed'

/** Typed failure of one branch operation. `trunk-advance-forbidden` uses TrunkAdvanceError. */
export class BranchOperationError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable reason.
   * @param details - optional safe structured facts.
   */
  constructor(
    readonly code: BranchOperationErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(`${code}: ${message}`)
    this.name = 'BranchOperationError'
  }
}

/** Read-only description of one repository's branch boundary. */
export interface BranchRepositoryStatus {
  repo: string
  path: string
  /** The requirement branch recorded by the Workspace repository table. */
  branch?: string
  /** The branch currently checked out in the requirement worktree. */
  current?: string
  /** Trunk branches: reserved names plus recorded remote HEADs. */
  trunk: string[]
  reserved: string[]
  remoteHead: string[]
  /** Branches this Workspace assigned: the requirement branch and worktree branches. */
  assigned: string[]
}

/** Result of the read-only `status` action. */
export interface BranchStatusResult {
  workspace: string
  repositories: BranchRepositoryStatus[]
}

/** Result of one push. */
export interface PushBranchResult {
  repository: string
  branch: string
  remote: string
  head: string
  output: string
  trunk: string[]
}

/** Result of one merge into the own feature branch. */
export interface MergeBranchResult {
  repository: string
  branch: string
  target: string
  status: 'merged' | 'up-to-date'
  previousHead: string
  head: string
  mergeCommit?: string
  trunk: string[]
}

/** Result of one pull request creation. */
export interface CreatePullRequestResult {
  repository: string
  branch: string
  target: string
  platform: TrackerPlatform
  number: string
  url: string
  title: string
  trunk: string[]
}

/** Common input: the acting Session plus an optional cancellation signal. */
export interface BranchQueryInput {
  agent: Agent
  signal?: AbortSignal
}

/** Input naming an optional repository worktree slot. */
export interface BranchRepositoryInput extends BranchQueryInput {
  /** Repository worktree slot from `WORKSPACE.md`; optional when the Workspace has one repository. */
  repo?: string
}

/** Input for `push`. */
export interface PushBranchInput extends BranchRepositoryInput {
  /** Branch to push; defaults to the repository slot's requirement branch. */
  branch?: string
  /** Remote name; defaults to `origin`, else the only configured remote. */
  remote?: string
}

/** Input for `merge` (an intermediate branch into the own feature branch). */
export interface MergeBranchInput extends BranchRepositoryInput {
  /** Intermediate branch whose commits are merged in. */
  branch: string
  /** Receiving branch; must be the slot's own feature branch. Defaults to it. */
  target?: string
}

/** Input for `createPullRequest`. */
export interface CreatePullRequestInput extends BranchRepositoryInput {
  /** Branch that carries the proposed change (assigned to this Workspace). */
  branch: string
  /** Target branch; any branch, including the trunk. */
  target: string
  title?: string
  body?: string
  /** Remote name; defaults to `origin`, else the only configured remote. */
  remote?: string
}

/** The model-facing capability surface. */
export interface BranchOperations {
  status(input: BranchQueryInput): Promise<BranchStatusResult>
  push(input: PushBranchInput): Promise<PushBranchResult>
  merge(input: MergeBranchInput): Promise<MergeBranchResult>
  createPullRequest(input: CreatePullRequestInput): Promise<CreatePullRequestResult>
}

/** Dependencies the branch operations reuse from the real Host. */
export interface BranchOperationsDependencies {
  /** Admission and Workspace resolution (`requireBoundMain`). */
  workspace: Pick<WorkspaceOperations, 'requireBoundMain'>
  /** Shared local Git runner. */
  git: GitRunner
  /** Tracker credential resolver; defaults to the DSH credential store + CLI fallback. */
  resolveToken?: TrackerTokenResolver
  /** Tracker transport; tests inject a stub so no pull-request request reaches the network. */
  transport?: IssueTrackerTransport
  /** Timeout of the default fetch transport. */
  timeoutMs?: number
}

interface RepositoryChoice {
  slot: string
  path: string
  row: RepositoryContractRow
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function pathInside(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate))
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function safeSlot(slot: string): boolean {
  return slot !== ''
    && slot !== '.'
    && slot !== '..'
    && !slot.startsWith('.')
    && !slot.includes('/')
    && !slot.includes('\\')
}

/**
 * Validate one branch name with real Git before it reaches an argument list.
 * @param git - Git runner.
 * @param repoPath - repository worktree path.
 * @param branch - candidate branch name.
 * @param label - which argument the name came from.
 * @param signal - optional cancellation signal.
 */
async function validateBranchName(
  git: GitRunner,
  repoPath: string,
  branch: string,
  label: string,
  signal?: AbortSignal,
): Promise<void> {
  if (branch === '' || branch.startsWith('-')) {
    throw new BranchOperationError(
      'branch-invalid',
      `${label} ${JSON.stringify(branch)} is not a valid Git branch name.`,
    )
  }
  try {
    await git.run(['check-ref-format', '--branch', branch], {
      cwd: repoPath,
      ...(signal === undefined ? {} : { signal }),
    })
  } catch (error) {
    if (isAbort(error)) throw error
    throw new BranchOperationError(
      'branch-invalid',
      `${label} ${JSON.stringify(branch)} is not a valid Git branch name.`,
    )
  }
}

async function revParse(
  git: GitRunner,
  repoPath: string,
  ref: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const result = await git.run(['rev-parse', '--verify', '--quiet', ref], {
      cwd: repoPath,
      ...(signal === undefined ? {} : { signal }),
    })
    const value = result.stdout.trim()
    return value === '' ? undefined : value
  } catch (error) {
    if (isAbort(error)) throw error
    return undefined
  }
}

async function currentBranch(
  git: GitRunner,
  repoPath: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const result = await git.run(['branch', '--show-current'], {
      cwd: repoPath,
      ...(signal === undefined ? {} : { signal }),
    })
    const branch = result.stdout.trim()
    return branch === '' ? undefined : branch
  } catch (error) {
    if (isAbort(error)) throw error
    return undefined
  }
}

/**
 * Branches assigned to this Workspace: the requirement branch recorded in
 * `WORKSPACE.md`, plus every branch checked out by a worktree inside the
 * Workspace root (the Task worktrees under `.scratch/`).
 * @param git - Git runner.
 * @param repoPath - requirement worktree path.
 * @param root - Workspace root.
 * @param requirementBranch - branch recorded by the repository table.
 * @param signal - optional cancellation signal.
 * @returns sorted assigned branch names.
 */
export async function readAssignedBranches(
  git: GitRunner,
  repoPath: string,
  root: string,
  requirementBranch: string | undefined,
  signal?: AbortSignal,
): Promise<string[]> {
  const branches = new Set<string>()
  if (requirementBranch !== undefined && requirementBranch.trim() !== '') {
    branches.add(requirementBranch.trim())
  }
  try {
    const listed = await git.run(['worktree', 'list', '--porcelain'], {
      cwd: repoPath,
      ...(signal === undefined ? {} : { signal }),
    })
    let worktreePath: string | undefined
    for (const line of listed.stdout.split(/\r?\n/u)) {
      if (line.startsWith('worktree ')) {
        worktreePath = line.slice('worktree '.length).trim()
      } else if (line.startsWith('branch refs/heads/')) {
        const branch = line.slice('branch refs/heads/'.length).trim()
        if (branch !== '' && worktreePath !== undefined && pathInside(root, worktreePath)) {
          branches.add(branch)
        }
      }
    }
  } catch (error) {
    if (isAbort(error)) throw error
    // A repository without readable worktrees still has its requirement branch.
  }
  return [...branches].sort()
}

async function chooseRepository(
  git: GitRunner,
  root: string,
  requested: string | undefined,
  signal?: AbortSignal,
): Promise<RepositoryChoice> {
  const table = await readRepositoryContractTable(root)
  const rows = table.rows
  if (rows.length === 0) {
    throw new BranchOperationError(
      'repo-required',
      'This Workspace repository table has no repository row; push / merge / pull request needs a repository slot.',
    )
  }
  let row: RepositoryContractRow | undefined
  if (requested !== undefined && requested.trim() !== '') {
    row = rows.find(candidate => candidate.repo === requested.trim())
    if (row === undefined) {
      throw new BranchOperationError(
        'repo-not-found',
        `Repository worktree ${JSON.stringify(requested)} was not found in this Workspace. `
          + `Available repositories: ${rows.map(candidate => candidate.repo).join(', ')}.`,
        { available: rows.map(candidate => candidate.repo) },
      )
    }
  } else if (rows.length === 1) {
    row = rows[0]
  } else {
    throw new BranchOperationError(
      'repo-required',
      'This Workspace has several repository worktrees; name the target one with repo. '
        + `Available repositories: ${rows.map(candidate => candidate.repo).join(', ')}.`,
      { available: rows.map(candidate => candidate.repo) },
    )
  }
  if (row.type === 'reference') {
    throw new BranchOperationError(
      'repo-read-only',
      `Repository ${JSON.stringify(row.repo)} is a reference repository and is read-only; `
        + 'push, merge and pull request are unavailable for it.',
    )
  }
  if (!safeSlot(row.repo)) {
    throw new BranchOperationError(
      'repo-not-found',
      `Repository slot ${JSON.stringify(row.repo)} is not a safe worktree directory name.`,
    )
  }
  const path = resolve(root, row.repo)
  try {
    await git.run(['rev-parse', '--git-dir'], {
      cwd: path,
      ...(signal === undefined ? {} : { signal }),
    })
  } catch (error) {
    if (isAbort(error)) throw error
    throw new BranchOperationError(
      'repo-not-git',
      `Repository worktree ${JSON.stringify(row.repo)} is not a readable Git worktree at ${path}.`,
    )
  }
  return { slot: row.repo, path, row }
}

async function remoteNames(
  git: GitRunner,
  repoPath: string,
  signal?: AbortSignal,
): Promise<string[]> {
  try {
    const result = await git.run(['remote'], {
      cwd: repoPath,
      ...(signal === undefined ? {} : { signal }),
    })
    return result.stdout.split(/\r?\n/u).map(line => line.trim()).filter(line => line !== '')
  } catch (error) {
    if (isAbort(error)) throw error
    return []
  }
}

async function chooseRemote(
  git: GitRunner,
  repoPath: string,
  requested: string | undefined,
  signal?: AbortSignal,
): Promise<string> {
  const names = await remoteNames(git, repoPath, signal)
  const wanted = requested?.trim()
  if (wanted !== undefined && wanted !== '') {
    if (!names.includes(wanted)) {
      throw new BranchOperationError(
        'remote-not-found',
        `Remote ${JSON.stringify(wanted)} is not configured for this repository. `
          + `Configured remotes: ${names.join(', ') || 'none'}.`,
      )
    }
    return wanted
  }
  if (names.includes('origin')) return 'origin'
  if (names.length === 1) return names[0]!
  if (names.length === 0) {
    throw new BranchOperationError(
      'remote-not-found',
      'This repository has no Git remote. Add an origin remote and retry.',
    )
  }
  throw new BranchOperationError(
    'remote-required',
    'This repository has several remotes and no origin; name one with remote. '
      + `Configured remotes: ${names.join(', ')}.`,
  )
}

async function remoteUrl(
  git: GitRunner,
  repoPath: string,
  remote: string,
  signal?: AbortSignal,
): Promise<string> {
  try {
    const result = await git.run(['remote', 'get-url', remote], {
      cwd: repoPath,
      ...(signal === undefined ? {} : { signal }),
    })
    const url = result.stdout.trim()
    if (url !== '') return url
  } catch (error) {
    if (isAbort(error)) throw error
  }
  throw new BranchOperationError(
    'remote-not-found',
    `Remote ${JSON.stringify(remote)} has no readable URL for this repository.`,
  )
}

function missingCredentialMessage(platform: TrackerPlatform, host: string, ownerRepo: string): string {
  const label = TRACKER_LABELS[platform]
  const refs = trackerCredentialRefs(platform).join(', ')
  return `No ${label} credential is available for ${host}. Configure one of ${refs} in the DSH credentials `
    + `store or environment, or sign in with the ${trackerCliHint(platform)} login. The credential must be `
    + `allowed to create pull requests in ${ownerRepo}. No pull request was created.`
}

/**
 * Create the branch operations bound to the real Host.
 * @param ctx - real DSH Host context (for the default credential resolver).
 * @param dependencies - Workspace admission, Git runner and the optional transport seam.
 * @returns the `superagent_git` operation surface.
 */
export function createBranchOperations(
  ctx: Context,
  dependencies: BranchOperationsDependencies,
): BranchOperations {
  const { workspace, git } = dependencies
  const resolveToken = dependencies.resolveToken ?? createTrackerTokenResolver(ctx)
  const transport = dependencies.transport ?? createFetchTransport(dependencies.timeoutMs)

  async function rootFor(agent: Agent, signal?: AbortSignal): Promise<string> {
    const binding = await workspace.requireBoundMain({
      agent,
      ...(signal === undefined ? {} : { signal }),
    })
    return binding.workspace.root
  }

  return {
    async status(input) {
      const root = await rootFor(input.agent, input.signal)
      const table = await readRepositoryContractTable(root)
      const repositories: BranchRepositoryStatus[] = []
      for (const row of table.rows) {
        const path = resolve(root, row.repo)
        let boundary: TrunkBoundary = { branches: ['main', 'master'], reserved: ['main', 'master'], remoteHead: [] }
        try {
          boundary = await readTrunkBoundary(git, path, input.signal)
        } catch (error) {
          if (isAbort(error)) throw error
        }
        const assigned = await readAssignedBranches(git, path, root, row.branch, input.signal)
        const current = await currentBranch(git, path, input.signal)
        repositories.push({
          repo: row.repo,
          path,
          ...(row.branch === undefined ? {} : { branch: row.branch }),
          ...(current === undefined ? {} : { current }),
          trunk: boundary.branches,
          reserved: boundary.reserved,
          remoteHead: boundary.remoteHead,
          assigned,
        })
      }
      return { workspace: root, repositories }
    },

    async push(input) {
      const root = await rootFor(input.agent, input.signal)
      const choice = await chooseRepository(git, root, input.repo, input.signal)
      const boundary = await readTrunkBoundary(git, choice.path, input.signal)
      const branch = (input.branch?.trim() || choice.row.branch || '').trim()
      if (branch === '') {
        throw new BranchOperationError(
          'branch-invalid',
          `No branch was given and the Workspace repository table records no branch for ${JSON.stringify(choice.slot)}.`,
        )
      }
      await validateBranchName(git, choice.path, branch, 'branch', input.signal)
      // Pushing a trunk branch would advance the trunk: the one hard refusal.
      assertBranchMayAdvance({ boundary, branch, operation: 'push' })
      const assigned = await readAssignedBranches(git, choice.path, root, choice.row.branch, input.signal)
      if (!assigned.includes(branch)) {
        throw new BranchOperationError(
          'branch-not-assigned',
          `Branch ${JSON.stringify(branch)} is not assigned to this Workspace; only assigned branches may be pushed. `
            + `Assigned branches: ${assigned.join(', ') || 'none'}.`,
          { assigned },
        )
      }
      const head = await revParse(git, choice.path, `refs/heads/${branch}`, input.signal)
      if (head === undefined) {
        throw new BranchOperationError(
          'branch-not-found',
          `Branch ${JSON.stringify(branch)} does not exist in repository ${JSON.stringify(choice.slot)}.`,
        )
      }
      const remote = await chooseRemote(git, choice.path, input.remote, input.signal)
      let output: string
      try {
        const result = await git.run(
          ['push', remote, `refs/heads/${branch}:refs/heads/${branch}`],
          { cwd: choice.path, ...(input.signal === undefined ? {} : { signal: input.signal }) },
        )
        output = `${result.stdout}${result.stderr}`.trim()
      } catch (error) {
        if (isAbort(error)) throw error
        throw new BranchOperationError(
          'push-failed',
          `git push of ${JSON.stringify(branch)} to ${JSON.stringify(remote)} failed: ${errorMessage(error)}`,
          { branch, remote },
        )
      }
      return {
        repository: choice.slot,
        branch,
        remote,
        head,
        output,
        trunk: boundary.branches,
      }
    },

    async merge(input) {
      const root = await rootFor(input.agent, input.signal)
      const choice = await chooseRepository(git, root, input.repo, input.signal)
      const boundary = await readTrunkBoundary(git, choice.path, input.signal)
      const source = input.branch.trim()
      const target = (input.target?.trim() || choice.row.branch || '').trim()
      if (target === '') {
        throw new BranchOperationError(
          'feat-branch-unknown',
          `The Workspace repository table records no branch for ${JSON.stringify(choice.slot)}, so its own `
            + 'feature branch is unknown. Record the branch in WORKSPACE.md and retry.',
        )
      }
      // The hard trunk refusal comes first: a trunk target is never a merge target.
      assertBranchMayAdvance({ boundary, branch: target, operation: 'merge' })
      if (choice.row.branch === undefined || choice.row.branch.trim() === '') {
        throw new BranchOperationError(
          'feat-branch-unknown',
          `The Workspace repository table records no branch for ${JSON.stringify(choice.slot)}, so its own `
            + 'feature branch is unknown. Record the branch in WORKSPACE.md and retry.',
        )
      }
      if (target !== choice.row.branch.trim()) {
        throw new BranchOperationError(
          'target-not-feat-branch',
          `Refusing to merge into ${JSON.stringify(target)}: merge is only allowed into this Workspace's own `
            + `feature branch ${JSON.stringify(choice.row.branch.trim())} for repository ${JSON.stringify(choice.slot)}. `
            + 'Open a pull request (target may be any branch) for other branches.',
          { target, featBranch: choice.row.branch.trim() },
        )
      }
      await validateBranchName(git, choice.path, source, 'branch', input.signal)
      await validateBranchName(git, choice.path, target, 'target', input.signal)
      if (source === target) {
        throw new BranchOperationError(
          'branch-invalid',
          `Refusing to merge branch ${JSON.stringify(source)} into itself.`,
        )
      }
      const sourceHead = await revParse(git, choice.path, `refs/heads/${source}`, input.signal)
      if (sourceHead === undefined) {
        throw new BranchOperationError(
          'branch-not-found',
          `Branch ${JSON.stringify(source)} does not exist in repository ${JSON.stringify(choice.slot)}.`,
        )
      }
      const current = await currentBranch(git, choice.path, input.signal)
      if (current !== target) {
        throw new BranchOperationError(
          'worktree-on-other-branch',
          `The requirement worktree for ${JSON.stringify(choice.slot)} is on ${JSON.stringify(current ?? 'a detached HEAD')}, `
            + `not its feature branch ${JSON.stringify(target)}; refusing to merge into another branch.`,
        )
      }
      try {
        const status = await git.run(['status', '--porcelain', '--untracked-files=normal'], {
          cwd: choice.path,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        if (status.stdout.trim() !== '') {
          throw new BranchOperationError(
            'worktree-not-clean',
            `The requirement worktree for ${JSON.stringify(choice.slot)} is not clean: `
              + `${status.stdout.trim().split('\n').join('; ')}. Commit or stash the changes before merging.`,
          )
        }
      } catch (error) {
        if (error instanceof BranchOperationError) throw error
        if (isAbort(error)) throw error
        throw new BranchOperationError(
          'merge-failed',
          `Could not check the requirement worktree for ${JSON.stringify(choice.slot)}: ${errorMessage(error)}`,
        )
      }
      const previousHead = (await git.run(['rev-parse', 'HEAD'], {
        cwd: choice.path,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })).stdout.trim()
      try {
        await git.run(['merge', '--no-ff', '--no-edit', source], {
          cwd: choice.path,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
      } catch (error) {
        if (isAbort(error)) throw error
        const mergeHead = await revParse(git, choice.path, 'MERGE_HEAD', input.signal)
        let aborted = true
        if (mergeHead !== undefined) {
          try {
            await git.run(['merge', '--abort'], {
              cwd: choice.path,
              ...(input.signal === undefined ? {} : { signal: input.signal }),
            })
          } catch {
            aborted = false
          }
        }
        const conflicted = mergeHead !== undefined
        throw new BranchOperationError(
          conflicted ? 'merge-conflict' : 'merge-failed',
          `${conflicted ? 'Merge conflict' : 'git merge failed'} while merging ${JSON.stringify(source)} into `
            + `${JSON.stringify(target)} in ${JSON.stringify(choice.slot)}: ${errorMessage(error)}. `
            + `${aborted ? 'The merge was aborted' : 'git merge --abort failed'}; `
            + 'the requirement worktree, branch, and ticket stay as they were.',
          { branch: source, target, aborted },
        )
      }
      const head = (await git.run(['rev-parse', 'HEAD'], {
        cwd: choice.path,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })).stdout.trim()
      let contained = true
      try {
        await git.run(['merge-base', '--is-ancestor', source, 'HEAD'], {
          cwd: choice.path,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
      } catch (error) {
        if (isAbort(error)) throw error
        contained = false
      }
      if (!contained) {
        throw new BranchOperationError(
          'merge-failed',
          `Branch ${JSON.stringify(source)} is not contained in the requirement HEAD after the merge; `
            + 'the requirement worktree may be in an unexpected state.',
        )
      }
      const status = head === previousHead ? 'up-to-date' : 'merged'
      return {
        repository: choice.slot,
        branch: source,
        target,
        status,
        previousHead,
        head,
        ...(status === 'merged' ? { mergeCommit: head } : {}),
        trunk: boundary.branches,
      }
    },

    async createPullRequest(input) {
      const root = await rootFor(input.agent, input.signal)
      const choice = await chooseRepository(git, root, input.repo, input.signal)
      const boundary = await readTrunkBoundary(git, choice.path, input.signal)
      const source = input.branch.trim()
      const target = input.target.trim()
      await validateBranchName(git, choice.path, source, 'branch', input.signal)
      await validateBranchName(git, choice.path, target, 'target', input.signal)
      const assigned = await readAssignedBranches(git, choice.path, root, choice.row.branch, input.signal)
      if (!assigned.includes(source)) {
        throw new BranchOperationError(
          'branch-not-assigned',
          `Branch ${JSON.stringify(source)} is not assigned to this Workspace; only assigned branches may open a pull request. `
            + `Assigned branches: ${assigned.join(', ') || 'none'}.`,
          { assigned },
        )
      }
      if ((await revParse(git, choice.path, `refs/heads/${source}`, input.signal)) === undefined) {
        throw new BranchOperationError(
          'branch-not-found',
          `Branch ${JSON.stringify(source)} does not exist in repository ${JSON.stringify(choice.slot)}.`,
        )
      }
      // The target may be any branch, including main/master and the recorded
      // remote HEAD: opening a pull request never advances the trunk itself.
      const remote = await chooseRemote(git, choice.path, input.remote, input.signal)
      const url = await remoteUrl(git, choice.path, remote, input.signal)
      const tracker = parseTrackerRemote(url)
      if (tracker === undefined) {
        throw new BranchOperationError(
          'remote-unsupported',
          `Remote ${JSON.stringify(remote)} of repository ${JSON.stringify(choice.slot)} is not a recognized `
            + 'Gitee, GitHub, or GitLab owner/repo remote; cannot create a pull request.',
        )
      }
      const token = await resolveToken(tracker.platform, tracker.host, input.signal)
      if (token === undefined) {
        throw new BranchOperationError(
          'missing-credential',
          missingCredentialMessage(tracker.platform, tracker.host, tracker.ownerRepo),
        )
      }
      const title = input.title?.trim() || `${source} → ${target}`
      const body = input.body ?? ''
      const request = pullRequestCreateRequest(tracker, token.value, { title, body, source, target })
      let response
      try {
        response = await transport({
          ...request,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
      } catch (error) {
        if (isAbort(error)) throw error
        throw new BranchOperationError(
          'api-failure',
          `Could not reach ${TRACKER_LABELS[tracker.platform]} to create the pull request for ${tracker.ownerRepo}: `
            + `${errorMessage(error)}. No pull request was created.`,
        )
      }
      if (response.status < 200 || response.status >= 300) {
        throw new BranchOperationError(
          'api-failure',
          pullRequestFailureMessage(tracker.platform, response.status, tracker, response.body, token.value),
          { status: response.status },
        )
      }
      let payload: unknown
      try {
        payload = JSON.parse(response.body)
      } catch {
        throw new BranchOperationError(
          'api-failure',
          `${TRACKER_LABELS[tracker.platform]} returned a pull request response that is not JSON.`,
        )
      }
      const created = parsePullRequestResponse(tracker.platform, payload)
      if (created === undefined) {
        throw new BranchOperationError(
          'pr-failed',
          `${TRACKER_LABELS[tracker.platform]} returned HTTP ${response.status} but the response did not carry `
            + 'a pull request number and URL; the pull request may not have been created as expected.',
        )
      }
      return {
        repository: choice.slot,
        branch: source,
        target,
        platform: tracker.platform,
        number: created.number,
        url: created.url,
        title,
        trunk: boundary.branches,
      }
    },
  }
}

export { TrunkAdvanceError }
