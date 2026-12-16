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

  signal?.throwIfAborted()
  const branch = await tryRun(runner, ['branch', '--show-current'], requirementPath, signal)
  if (!branch.ok) {
    problems.push(`cannot read the requirement worktree branch: ${branch.error?.message ?? 'git failed'}`)
  } else {
    requirementBranch = branch.stdout.trim()
    if (requirementBranch === '') {
      problems.push('the requirement worktree is on a detached HEAD, not a current branch')
    }
  }

  const clean = await tryRun(
    runner,
    ['status', '--porcelain', '--untracked-files=normal'],
    requirementPath,
    signal,
  )
  if (!clean.ok) {
    problems.push(`cannot check requirement worktree cleanliness: ${clean.error?.message ?? 'git failed'}`)
  } else if (clean.stdout.trim() !== '') {
    problems.push(
      `requirement worktree is not clean: ${clean.stdout.trim().split('\n').join('; ')}`,
    )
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
    problems,
    ok: problems.length === 0,
  }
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
