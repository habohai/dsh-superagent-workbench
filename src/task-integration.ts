/**
 * Local Git integration helpers for one Task branch per repository.
 *
 * Integration merges the task branch into the requirement worktree's current
 * branch with a non-fast-forward merge commit. It never switches branches,
 * rebases, cherry-picks, forces, pushes, or opens a pull request. All checks
 * run through the plugin's configured Git runner.
 */

import { GitCommandError } from './git-runner.js'
import type { GitRunner } from './git-runner.js'
import {
  TrunkAdvanceError,
  assertBranchMayAdvance,
  readTrunkBoundary,
  trunkBranchSource,
  trunkAdvanceMessage,
} from './trunk-guard.js'

/** Which write scope the dirty requirement-worktree paths belong to. */
export type RequirementDirtyAttribution = 'own-write-scope' | 'other-operation' | 'mixed'

/** A Git operation another actor left in progress in the shared requirement worktree. */
export type RequirementOperationInProgress = 'merge' | 'rebase' | 'cherry-pick' | 'revert'

/**
 * Read-only facts about a dirty requirement worktree, attributed to this Task's
 * own assigned write scope or to another operation sharing the worktree.
 */
export interface RequirementWorktreeDirtiness {
  /** Repository-relative paths reported dirty by `git status --porcelain`. */
  paths: string[]
  /** Dirty paths inside this Task's assigned write scope. */
  ownWriteScopePaths: string[]
  /** Dirty paths outside this Task's assigned write scope. */
  otherWriteScopePaths: string[]
  /** `mixed` when both sides have dirty paths. */
  attribution: RequirementDirtyAttribution
  /** Present when another actor's Git operation is visibly in progress. */
  operationInProgress?: RequirementOperationInProgress
}

/** Result of the read-only preflight for one repository. */
export interface TaskRepoPreflight {
  repo: string
  requirementPath: string
  requirementBranch?: string
  requirementHead?: string
  taskHead?: string
  baseline?: string
  changedPaths: string[]
  outOfScopePaths: string[]
  problems: string[]
  /** Present when the requirement worktree is not clean, with its attribution. */
  dirtyWorktree?: RequirementWorktreeDirtiness
  ok: boolean
}

/** Input for the read-only merge preflight of one repository. */
export interface TaskRepoPreflightInput {
  repo: string
  requirementPath: string
  taskBranch: string
  baseline: string
  writablePaths: string[]
  writableModules: string[]
  runner: GitRunner
  signal?: AbortSignal
}

/** Result of attempting one non-fast-forward merge. */
export interface TaskRepoMergeResult {
  status: 'merged' | 'conflict' | 'failed' | 'verification-failed'
  previousHead: string
  mergeCommit?: string
  reason?: string
  aborted: boolean
  clean: boolean
}

function normalizeScopePath(value: string): string {
  return value
    .replace(/\\/gu, '/')
    .replace(/^\.\//u, '')
    .replace(/\/+$/u, '')
}

function scopesFor(writablePaths: readonly string[], writableModules: readonly string[]): string[] {
  const scopes: string[] = []
  for (const value of [...writablePaths, ...writableModules]) {
    const normalized = normalizeScopePath(value.trim())
    if (normalized !== '') scopes.push(normalized)
  }
  return scopes
}

/**
 * Whether one repository-relative path stays inside the assigned path scope.
 * @param path - Git-reported repository-relative path.
 * @param scopes - normalized writable path/module prefixes.
 * @returns true when the path equals or is nested under an allowed prefix.
 */
export function isPathInScope(path: string, scopes: readonly string[]): boolean {
  const normalized = normalizeScopePath(path)
  return scopes.some(scope => normalized === scope || normalized.startsWith(`${scope}/`))
}

/**
 * List changed paths that are outside the Task Packet's assigned path scope.
 * @param paths - repository-relative changed paths.
 * @param writablePaths - assigned writable paths.
 * @param writableModules - assigned writable modules, treated as path prefixes.
 * @returns paths that are not inside any assigned scope.
 */
export function outOfScopePaths(
  paths: readonly string[],
  writablePaths: readonly string[],
  writableModules: readonly string[],
): string[] {
  const scopes = scopesFor(writablePaths, writableModules)
  return paths.filter(path => !isPathInScope(path, scopes))
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function attributionOf(
  ownWriteScopePaths: readonly string[],
  otherWriteScopePaths: readonly string[],
): RequirementDirtyAttribution {
  if (ownWriteScopePaths.length > 0 && otherWriteScopePaths.length > 0) return 'mixed'
  return otherWriteScopePaths.length > 0 ? 'other-operation' : 'own-write-scope'
}

/**
 * Whether another actor's Git operation left a marker (MERGE_HEAD, REBASE_HEAD,
 * CHERRY_PICK_HEAD, or REVERT_HEAD) in the requirement worktree.
 */
async function requirementOperationInProgress(
  runner: GitRunner,
  cwd: string,
  signal?: AbortSignal,
): Promise<RequirementOperationInProgress | undefined> {
  const markers: readonly [RequirementOperationInProgress, string][] = [
    ['merge', 'MERGE_HEAD'],
    ['rebase', 'REBASE_HEAD'],
    ['cherry-pick', 'CHERRY_PICK_HEAD'],
    ['revert', 'REVERT_HEAD'],
  ]
  for (const [operation, ref] of markers) {
    const marker = await tryRun(runner, ['rev-parse', '--verify', '--quiet', ref], cwd, signal)
    if (marker.ok) return operation
  }
  return undefined
}

/**
 * Build the blocked-preflight problem for a dirty requirement worktree. The
 * message names every dirty path, splits it by this Task's assigned write
 * scope, says whose dirt it looks like, and gives the next step.
 */
function requirementDirtyProblem(
  status: string,
  ownWriteScopePaths: readonly string[],
  otherWriteScopePaths: readonly string[],
  operation: RequirementOperationInProgress | undefined,
): string {
  const attribution = attributionOf(ownWriteScopePaths, otherWriteScopePaths)
  const parts = [
    `requirement worktree is not clean: ${status}`,
    `dirty attribution: ${attribution}`,
  ]
  if (ownWriteScopePaths.length > 0) {
    parts.push(`own write scope path(s): ${ownWriteScopePaths.join(', ')}`)
  }
  if (otherWriteScopePaths.length > 0) {
    parts.push(
      `shared requirement worktree path(s) dirtied by another operation `
        + `(outside this Task's assigned write scope): ${otherWriteScopePaths.join(', ')}`,
    )
  }
  if (operation !== undefined) {
    parts.push(`a git ${operation} is in progress in the requirement worktree (another actor's operation, not this Task)`)
  }
  let text = parts.join('; ')
  if (ownWriteScopePaths.length > 0) {
    text += '. The dirty path(s) inside this Task\'s own write scope must be inspected, cleaned, or committed '
      + 'before retrying integration'
  }
  if (otherWriteScopePaths.length > 0) {
    text += '. The dirty path(s) outside this Task\'s write scope are not this Task\'s to clean; do not clean or stash '
      + 'them for this Task — wait for the other operation to finish, then retry integration'
  }
  return `${text}.`
}

async function run(
  runner: GitRunner,
  args: readonly string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<string> {
  const result = await runner.run(args, {
    cwd,
    ...(signal === undefined ? {} : { signal }),
  })
  return result.stdout
}

async function tryRun(
  runner: GitRunner,
  args: readonly string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; stdout: string; error?: GitCommandError }> {
  try {
    const stdout = await run(runner, args, cwd, signal)
    return { ok: true, stdout }
  } catch (error) {
    if (error instanceof GitCommandError) return { ok: false, stdout: '', error }
    if (isAbort(error)) throw error
    throw error
  }
}

async function isAncestor(
  runner: GitRunner,
  cwd: string,
  ancestor: string,
  descendant: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const result = await tryRun(runner, ['merge-base', '--is-ancestor', ancestor, descendant], cwd, signal)
  if (result.ok) return true
  if (result.error?.exitCode === 1) return false
  throw result.error
}

async function statusClean(runner: GitRunner, cwd: string, signal?: AbortSignal): Promise<boolean> {
  const status = await run(runner, ['status', '--porcelain', '--untracked-files=normal'], cwd, signal)
  return status.trim() === ''
}

async function hasMergeHead(runner: GitRunner, cwd: string, signal?: AbortSignal): Promise<boolean> {
  const result = await tryRun(runner, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], cwd, signal)
  return result.ok
}

/**
 * Run the read-only preflight for one repository before any merge happens.
 *
 * It verifies the requirement worktree is clean and on a branch, the task
 * branch exists, the recorded baseline is an ancestor of both sides, and every
 * changed path stays inside the Task Packet's assigned path scope. Nothing is
 * mutated.
 * @param input - repository identity, task branch, baseline, scope, and runner.
 * @returns collected problems and facts for reporting.
 */
export async function preflightTaskRepoMerge(input: TaskRepoPreflightInput): Promise<TaskRepoPreflight> {
  const { repo, requirementPath, taskBranch, baseline, runner, signal } = input
  const problems: string[] = []
  let requirementBranch: string | undefined
  let requirementHead: string | undefined
  let taskHead: string | undefined
  let changedPaths: string[] = []
  let outOfScope: string[] = []
  let dirtyWorktree: RequirementWorktreeDirtiness | undefined

  signal?.throwIfAborted()
  const branch = await tryRun(runner, ['branch', '--show-current'], requirementPath, signal)
  if (!branch.ok) {
    problems.push(`cannot read the requirement worktree branch: ${branch.error?.message ?? 'git failed'}`)
  } else {
    requirementBranch = branch.stdout.trim()
    if (requirementBranch === '') {
      problems.push('the requirement worktree is on a detached HEAD, not a current branch')
    } else {
      // The trunk boundary applies to the integration merge too: merging a task
      // branch into the requirement worktree may never advance a trunk branch
      // (the recorded remote HEAD or the reserved main/master names).
      const boundary = await readTrunkBoundary(runner, requirementPath, signal)
      try {
        assertBranchMayAdvance({ boundary, branch: requirementBranch, operation: 'merge' })
      } catch (error) {
        if (error instanceof TrunkAdvanceError) problems.push(error.message)
        else throw error
      }
    }
  }

  const clean = await tryRun(
    runner,
    // `all` expands an untracked directory into its real files so the dirty
    // attribution can compare every path with this Task's write scope.
    ['status', '--porcelain', '--untracked-files=all'],
    requirementPath,
    signal,
  )
  if (!clean.ok) {
    problems.push(`cannot check requirement worktree cleanliness: ${clean.error?.message ?? 'git failed'}`)
  } else if (clean.stdout.trim() !== '') {
    const statusLines = clean.stdout.split('\n').map(line => line.trimEnd()).filter(line => line.trim() !== '')
    const dirtyPaths = statusLines.map(porcelainPath)
    const ownWriteScope = dirtyPaths.filter(path => (
      isPathInScope(path, scopesFor(input.writablePaths, input.writableModules))
    ))
    const otherWriteScope = outOfScopePaths(dirtyPaths, input.writablePaths, input.writableModules)
    const operation = statusLines.some(line => /^(?:DD|AU|UD|UA|DU|AA|UU)/u.test(line))
      ? 'merge'
      : await requirementOperationInProgress(runner, requirementPath, signal)
    dirtyWorktree = {
      paths: dirtyPaths,
      ownWriteScopePaths: ownWriteScope,
      otherWriteScopePaths: otherWriteScope,
      attribution: attributionOf(ownWriteScope, otherWriteScope),
      ...(operation === undefined ? {} : { operationInProgress: operation }),
    }
    problems.push(requirementDirtyProblem(statusLines.join('; '), ownWriteScope, otherWriteScope, operation))
  }

  const head = await tryRun(runner, ['rev-parse', 'HEAD'], requirementPath, signal)
  if (!head.ok) {
    problems.push(`cannot read the requirement worktree HEAD: ${head.error?.message ?? 'git failed'}`)
  } else {
    requirementHead = head.stdout.trim()
  }

  const taskRef = await tryRun(runner, ['rev-parse', '--verify', `refs/heads/${taskBranch}`], requirementPath, signal)
  if (!taskRef.ok) {
    problems.push(`task branch ${JSON.stringify(taskBranch)} does not exist in repository ${JSON.stringify(repo)}`)
  } else {
    taskHead = taskRef.stdout.trim()
  }

  if (taskHead !== undefined && baseline !== '') {
    if (!(await isAncestor(runner, requirementPath, baseline, taskHead, signal))) {
      problems.push(`recorded baseline ${baseline} is not an ancestor of task branch ${JSON.stringify(taskBranch)}`)
    } else if (requirementHead !== undefined
      && !(await isAncestor(runner, requirementPath, baseline, requirementHead, signal))) {
      problems.push(`recorded baseline ${baseline} is not an ancestor of the requirement worktree HEAD`)
    } else if (requirementHead !== undefined) {
      const diff = await tryRun(
        runner,
        ['diff', '--name-only', '--no-renames', '-z', baseline, taskHead],
        requirementPath,
        signal,
      )
      if (!diff.ok) {
        problems.push(`cannot list changed paths for ${JSON.stringify(taskBranch)}: ${diff.error?.message ?? 'git failed'}`)
      } else {
        changedPaths = diff.stdout.split('\0').filter(path => path !== '')
        outOfScope = outOfScopePaths(changedPaths, input.writablePaths, input.writableModules)
        if (outOfScope.length > 0) {
          problems.push(
            `changed path(s) outside the Task Packet's assigned scope for repository ${JSON.stringify(repo)}: `
              + outOfScope.join(', '),
          )
        }
      }
    }
  }

  return {
    repo,
    requirementPath,
    ...(requirementBranch === undefined ? {} : { requirementBranch }),
    ...(requirementHead === undefined ? {} : { requirementHead }),
    ...(taskHead === undefined ? {} : { taskHead }),
    ...(baseline === '' ? {} : { baseline }),
    changedPaths,
    outOfScopePaths: outOfScope,
    ...(dirtyWorktree === undefined ? {} : { dirtyWorktree }),
    problems,
    ok: problems.length === 0,
  }
}

/** One repository's pre-merge gate facts collected without mutating anything. */
export interface TaskRepoGateCheck {
  repo: string
  taskBranch: string
  baseline: string
  taskWorktree?: string
  taskHead?: string
  /** Commits between the recorded baseline and the task branch. */
  newCommits?: number
  /** Repository-relative paths reported dirty in the task worktree. */
  dirtyPaths: string[]
  /** Gate checks that could not be performed (Git failures). */
  problems: string[]
}

/** Input for the pre-merge gates of one repository. */
export interface TaskRepoGateInput {
  repo: string
  requirementPath: string
  taskWorktree?: string
  taskBranch: string
  baseline: string
  runner: GitRunner
  signal?: AbortSignal
}

function porcelainPath(line: string): string {
  const rest = line.length > 3 ? line.slice(3) : line
  const renamed = rest.indexOf(' -> ')
  return (renamed === -1 ? rest : rest.slice(renamed + 4)).trim()
}

/**
 * Run the two repository-level pre-merge gates: the task branch must carry at
 * least one commit after the baseline, and the task worktree must be clean.
 * Nothing is mutated; the caller refuses integration when either gate fails.
 * @param input - repository identity, task branch, baseline, task worktree, and runner.
 * @returns the commit count, dirty paths, and any Git failure that prevented a check.
 */
export async function checkTaskRepoGates(input: TaskRepoGateInput): Promise<TaskRepoGateCheck> {
  const { repo, requirementPath, taskWorktree, taskBranch, baseline, runner, signal } = input
  const problems: string[] = []
  let taskHead: string | undefined
  let newCommits: number | undefined
  const dirtyPaths: string[] = []

  signal?.throwIfAborted()
  if (baseline === '') {
    problems.push(`repository ${JSON.stringify(repo)} has no recorded baseline to count commits from`)
  } else {
    const head = await tryRun(
      runner,
      ['rev-parse', '--verify', '--quiet', `refs/heads/${taskBranch}`],
      requirementPath,
      signal,
    )
    if (!head.ok) {
      problems.push(
        `cannot resolve task branch ${JSON.stringify(taskBranch)} for repository ${JSON.stringify(repo)}: `
          + `${head.error?.message ?? 'git failed'}`,
      )
    } else {
      taskHead = head.stdout.trim()
    }
    const count = await tryRun(
      runner,
      ['rev-list', '--count', `${baseline}..${taskBranch}`],
      requirementPath,
      signal,
    )
    if (!count.ok) {
      problems.push(
        `cannot count commits in ${baseline}..${taskBranch} for repository ${JSON.stringify(repo)}: `
          + `${count.error?.message ?? 'git failed'}`,
      )
    } else {
      const parsed = Number.parseInt(count.stdout.trim(), 10)
      if (!Number.isFinite(parsed)) {
        problems.push(
          `git rev-list --count ${baseline}..${taskBranch} returned ${JSON.stringify(count.stdout.trim())} for repository ${JSON.stringify(repo)}`,
        )
      } else {
        newCommits = parsed
      }
    }
  }

  const worktree = taskWorktree === undefined ? '' : taskWorktree.trim()
  if (worktree === '') {
    problems.push(`repository ${JSON.stringify(repo)} has no task worktree path to check for a clean status`)
  } else {
    const status = await tryRun(
      runner,
      ['status', '--porcelain', '--untracked-files=normal'],
      worktree,
      signal,
    )
    if (!status.ok) {
      problems.push(
        `cannot check task worktree ${JSON.stringify(worktree)} for repository ${JSON.stringify(repo)}: `
          + `${status.error?.message ?? 'git failed'}`,
      )
    } else {
      for (const line of status.stdout.split('\n')) {
        if (line.trim() === '') continue
        dirtyPaths.push(porcelainPath(line))
      }
    }
  }

  return {
    repo,
    taskBranch,
    baseline,
    ...(worktree === '' ? {} : { taskWorktree: worktree }),
    ...(taskHead === undefined ? {} : { taskHead }),
    ...(newCommits === undefined ? {} : { newCommits }),
    dirtyPaths,
    problems,
  }
}

/** One repository used to verify a done Report's commit SHAs. */
export interface TaskReportCommitRepo {
  repo: string
  requirementPath: string
  taskBranch: string
  baseline: string
}

/** Input for verifying a done Report's commit SHAs against the task branches. */
export interface TaskReportCommitCheckInput {
  commits: readonly string[]
  repos: readonly TaskReportCommitRepo[]
  runner: GitRunner
  signal?: AbortSignal
}

/** Result of verifying a done Report's commit SHAs. */
export interface TaskReportCommitCheck {
  ok: boolean
  /** Full commit SHAs that exist inside a baseline..taskBranch range. */
  verified: string[]
  problems: string[]
}

/**
 * Verify that a done Report names at least one commit and that every SHA is a
 * real commit inside a repository's `baseline..taskBranch` range. This is a
 * read-only check used before any merge; a Report that fails it is treated as
 * an invalid done Report.
 * @param input - Report commits, assigned repositories, and Git runner.
 * @returns verified full SHAs and one problem per missing or out-of-range commit.
 */
export async function verifyReportCommits(
  input: TaskReportCommitCheckInput,
): Promise<TaskReportCommitCheck> {
  const { runner, signal } = input
  const tokens = input.commits
    .filter((value): value is string => typeof value === 'string')
    .map(value => value.trim())
    .filter(value => value !== '')
  const problems: string[] = []
  if (tokens.length === 0) {
    return {
      ok: false,
      verified: [],
      problems: ['the done Report lists no commits in commits'],
    }
  }

  const ranges = new Map<string, Set<string>>()
  for (const repo of input.repos) {
    const range = await tryRun(
      runner,
      ['rev-list', `${repo.baseline}..${repo.taskBranch}`],
      repo.requirementPath,
      signal,
    )
    if (!range.ok) {
      problems.push(
        `cannot list ${repo.baseline}..${repo.taskBranch} for repository ${JSON.stringify(repo.repo)}: `
          + `${range.error?.message ?? 'git failed'}`,
      )
      continue
    }
    ranges.set(
      repo.repo,
      new Set(range.stdout.split('\n').map(value => value.trim()).filter(value => value !== '')),
    )
  }
  if (problems.length > 0) return { ok: false, verified: [], problems }

  const verified = new Set<string>()
  for (const token of tokens) {
    if (!/^[0-9a-f]{4,64}$/iu.test(token)) {
      problems.push(`commit ${JSON.stringify(token)} is not a commit SHA`)
      continue
    }
    let resolved: string | undefined
    for (const repo of input.repos) {
      const commit = await tryRun(
        runner,
        ['rev-parse', '--verify', '--quiet', `${token}^{commit}`],
        repo.requirementPath,
        signal,
      )
      if (commit.ok) {
        resolved = commit.stdout.trim()
        break
      }
    }
    if (resolved === undefined) {
      problems.push(
        `commit ${JSON.stringify(token)} does not exist in any assigned task branch `
          + `(${input.repos.map(repo => `${repo.repo}:${repo.taskBranch}`).join(', ')})`,
      )
      continue
    }
    const inRange = [...ranges.values()].some(range => range.has(resolved))
    if (!inRange) {
      problems.push(
        `commit ${JSON.stringify(token)} (${resolved}) is not inside `
          + `${input.repos.map(repo => `${repo.repo}:${repo.baseline}..${repo.taskBranch}`).join(', ')}`,
      )
      continue
    }
    verified.add(resolved)
  }
  if (problems.length > 0) {
    return { ok: false, verified: [...verified], problems }
  }
  return { ok: true, verified: [...verified], problems: [] }
}

/** Result of checking whether a requirement worktree changed after integration. */
export interface RequirementChangeCheck {
  changed: boolean
  changedPaths: string[]
  error?: string
}

/**
 * Compare a recorded baseline with the requirement worktree's current HEAD.
 * An empty changed-path list means the merge brought nothing into the
 * requirement branch.
 * @param runner - Git runner.
 * @param requirementPath - requirement worktree path.
 * @param baseline - recorded Task baseline.
 * @param signal - optional abort signal.
 * @returns whether any path differs and the changed paths.
 */
export async function requirementChangeSinceBaseline(
  runner: GitRunner,
  requirementPath: string,
  baseline: string,
  signal?: AbortSignal,
): Promise<RequirementChangeCheck> {
  const diff = await tryRun(
    runner,
    ['diff', '--name-only', '--no-renames', '-z', baseline, 'HEAD'],
    requirementPath,
    signal,
  )
  if (!diff.ok) {
    return {
      changed: false,
      changedPaths: [],
      error: diff.error?.message ?? 'git diff failed',
    }
  }
  const changedPaths = diff.stdout.split('\0').filter(path => path !== '')
  return { changed: changedPaths.length > 0, changedPaths }
}

/**
 * Merge one task branch into the requirement worktree's current branch with a
 * non-fast-forward merge commit. On conflict the merge is aborted and the
 * requirement worktree must be left clean. The task branch/worktree are never
 * touched here.
 * @param runner - Git runner.
 * @param requirementPath - requirement worktree path.
 * @param taskBranch - task branch to merge.
 * @param signal - optional abort signal.
 * @returns merge outcome, abort status, and cleanliness verification.
 */
export async function mergeTaskBranch(
  runner: GitRunner,
  requirementPath: string,
  taskBranch: string,
  signal?: AbortSignal,
): Promise<TaskRepoMergeResult> {
  signal?.throwIfAborted()
  const previousHead = (await run(runner, ['rev-parse', 'HEAD'], requirementPath, signal)).trim()
  // Defensive guard for direct callers: never merge into a trunk branch even
  // when the read-only preflight was skipped.
  const current = (await run(runner, ['branch', '--show-current'], requirementPath, signal)).trim()
  if (current !== '') {
    const boundary = await readTrunkBoundary(runner, requirementPath, signal)
    const source = trunkBranchSource(current, boundary)
    if (source !== undefined) {
      return {
        status: 'failed',
        previousHead,
        reason: `${trunkAdvanceMessage(current, 'merge', source, boundary)} No merge was performed.`,
        aborted: false,
        clean: await statusClean(runner, requirementPath, signal),
      }
    }
  }
  try {
    await run(runner, ['merge', '--no-ff', '--no-edit', taskBranch], requirementPath, signal)
  } catch (error) {
    if (!(error instanceof GitCommandError)) throw error
    const mergeHead = await hasMergeHead(runner, requirementPath, signal)
    const abort = mergeHead
      ? await tryRun(runner, ['merge', '--abort'], requirementPath, signal)
      : { ok: true, stdout: '' }
    const aborted = mergeHead ? abort.ok : true
    const clean = await statusClean(runner, requirementPath, signal)
    const conflicted = mergeHead || /CONFLICT|Automatic merge failed/iu.test(error.stderr)
    const status = conflicted ? 'conflict' : 'failed'
    const detail = conflicted
      ? `merge conflict while merging ${JSON.stringify(taskBranch)}: ${error.message}`
      : `git merge of ${JSON.stringify(taskBranch)} failed: ${error.message}`
    return {
      status,
      previousHead,
      reason: `${detail}; ${aborted ? 'merge aborted' : 'git merge --abort failed'}; `
        + `requirement worktree is ${clean ? 'clean' : 'not clean'}`,
      aborted,
      clean,
    }
  }
  const mergeCommit = (await run(runner, ['rev-parse', 'HEAD'], requirementPath, signal)).trim()
  const contained = await isAncestor(runner, requirementPath, taskBranch, 'HEAD', signal)
  const clean = await statusClean(runner, requirementPath, signal)
  if (!contained || !clean) {
    return {
      status: 'verification-failed',
      previousHead,
      mergeCommit,
      reason: !contained
        ? `task branch ${JSON.stringify(taskBranch)} is not contained in the requirement HEAD after merge`
        : 'the requirement worktree is not clean after merge',
      aborted: false,
      clean,
    }
  }
  return {
    status: 'merged',
    previousHead,
    mergeCommit,
    aborted: false,
    clean,
  }
}

/** Whether a task branch is already contained in the requirement worktree HEAD. */
export type TaskBranchMergeState = 'merged' | 'not-merged' | 'missing' | 'unknown'

/** Read-only result of checking one task branch against the requirement HEAD. */
export interface TaskBranchMergeStateResult {
  state: TaskBranchMergeState
  taskHead?: string
  reason?: string
}

/**
 * Check, without mutating anything, whether one Task branch is already merged
 * into the requirement worktree's current HEAD. This lets recovery report a
 * partially integrated Task and never roll a merged branch back.
 * @param runner - plugin Git runner.
 * @param requirementPath - requirement worktree path.
 * @param taskBranch - task branch name.
 * @param signal - optional abort signal.
 * @returns merged/not-merged/missing/unknown plus the task head when readable.
 */
export async function taskBranchMergeState(
  runner: GitRunner,
  requirementPath: string,
  taskBranch: string,
  signal?: AbortSignal,
): Promise<TaskBranchMergeStateResult> {
  signal?.throwIfAborted()
  const ref = await tryRun(
    runner,
    ['rev-parse', '--verify', '--quiet', `refs/heads/${taskBranch}`],
    requirementPath,
    signal,
  )
  if (!ref.ok) {
    if (ref.error?.exitCode === 1) return { state: 'missing' }
    return {
      state: 'unknown',
      ...(ref.error === undefined ? {} : { reason: ref.error.message }),
    }
  }
  const taskHead = ref.stdout.trim()
  const ancestry = await tryRun(
    runner,
    ['merge-base', '--is-ancestor', taskBranch, 'HEAD'],
    requirementPath,
    signal,
  )
  if (ancestry.ok) return { state: 'merged', taskHead }
  if (ancestry.error?.exitCode === 1) return { state: 'not-merged', taskHead }
  return {
    state: 'unknown',
    taskHead,
    ...(ancestry.error === undefined ? {} : { reason: ancestry.error.message }),
  }
}
