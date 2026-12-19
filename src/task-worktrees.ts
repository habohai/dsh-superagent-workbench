/**
 * Task worktree paths, branches, creation, and cleanup.
 *
 * A write Task owns one temporary Git worktree per assigned repository under
 * `<workspace>/.scratch/<feature>/worktrees/<NN>-<slug>/<repo>` on branch
 * `task/<feature>/<NN>-<slug>`. The task branch starts at the requirement
 * worktree's HEAD when the Task is created; this module never fetches, rebases,
 * pushes, merges, or overwrites existing work.
 */

import { mkdir, readdir, realpath, rmdir, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { GitCommandError } from './git-runner.js'
import type { GitRunner } from './git-runner.js'

/** Stable failure codes for Task worktree operations. */
export type TaskWorktreeErrorCode =
  | 'invalid-request'
  | 'invalid-task'
  | 'workspace-changed'
  | 'repo-not-in-table'
  | 'repo-read-only'
  | 'requirement-worktree-missing'
  | 'requirement-worktree-dirty'
  | 'foreign-task-root'
  | 'foreign-path'
  | 'foreign-branch'
  | 'broken-worktree'
  | 'dirty-task-worktree'
  | 'unmerged-branch'
  | 'task-not-integrated'
  | 'git-command-failed'

/** Typed Task worktree failure carrying a stable code for callers. */
export class TaskWorktreeError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable reason.
   * @param details - optional structured facts, such as dirty repositories.
   */
  constructor(
    readonly code: TaskWorktreeErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'TaskWorktreeError'
  }
}

/** One repository worktree from the Workspace repository table. */
export interface TaskRepoRef {
  /** Repository slot (the worktree directory and repository-table name). */
  repo: string
  /** Requirement worktree path for this repository. */
  requirementPath: string
}

/** One repository's task worktree as reported to callers. */
export interface TaskWorktreeRepoState {
  repo: string
  requirementPath: string
  worktreePath: string
  branch: string
  baseline?: string
  status: 'created' | 'reused' | 'removed' | 'absent'
}

/** Task worktree state returned by create and cleanup. */
export interface TaskWorktreeState {
  taskRoot: string
  branch: string
  repos: TaskWorktreeRepoState[]
  changed: boolean
}

/** Input for creating a Task's worktrees. */
export interface CreateTaskWorktreesInput {
  branch: string
  taskRoot: string
  repos: TaskRepoRef[]
  runner: GitRunner
  signal?: AbortSignal
}

/** Input for cleaning up a Task's worktrees. */
export interface CleanupTaskWorktreesInput {
  branch: string
  taskRoot: string
  repos: TaskRepoRef[]
  /** All repository slots listed in the Workspace repository table. */
  tableSlots: string[]
  runner: GitRunner
  signal?: AbortSignal
}

/** Input for read-only inspection of a Task's worktrees. */
export interface InspectTaskWorktreesInput {
  branch: string
  taskRoot: string
  repos: TaskRepoRef[]
  runner: GitRunner
  signal?: AbortSignal
}

/** One repository's inspected Task worktree state. */
export interface TaskWorktreeInspectionRepo {
  repo: string
  requirementPath: string
  worktreePath: string
  branch: string
  baseline?: string
  present: boolean
  reason?: string
}

/** Read-only Task worktree inspection result. */
export interface TaskWorktreeInspection {
  taskRoot: string
  branch: string
  repos: TaskWorktreeInspectionRepo[]
}

interface WorktreeEntry {
  path: string
  branch?: string
  detached: boolean
}

type PathKind = 'missing' | 'file' | 'directory' | 'other'

function isMissingError(error: unknown): boolean {
  return error !== null
    && typeof error === 'object'
    && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
}

/**
 * Derive the task branch name for one ticket.
 * @param feature - feature directory under `.scratch/`.
 * @param ticketStem - ticket file name without `.md`, for example `10-task-worktree`.
 * @returns the task branch name.
 */
export function taskBranchName(feature: string, ticketStem: string): string {
  return `task/${feature}/${ticketStem}`
}

/**
 * Derive the hidden task root for one ticket.
 * @param workspaceRoot - canonical Workspace root.
 * @param feature - feature directory under `.scratch/`.
 * @param ticketStem - ticket file name without `.md`.
 * @returns the task root path.
 */
export function taskRootPath(workspaceRoot: string, feature: string, ticketStem: string): string {
  return join(workspaceRoot, '.scratch', feature, 'worktrees', ticketStem)
}

/**
 * Validate a task branch name with real Git before any worktree is touched.
 * @param runner - Git runner.
 * @param cwd - existing directory to run Git from.
 * @param branch - candidate branch name.
 * @param signal - optional abort signal.
 */
export async function validateTaskBranch(
  runner: GitRunner,
  cwd: string,
  branch: string,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await runner.run(['check-ref-format', '--branch', branch], { cwd, signal })
  } catch (error) {
    if (error instanceof GitCommandError) {
      throw new TaskWorktreeError(
        'invalid-task',
        `Task branch name ${JSON.stringify(branch)} is not a valid Git branch name.`,
        { branch },
      )
    }
    throw error
  }
}

async function pathKind(path: string): Promise<PathKind> {
  try {
    const info = await stat(path)
    if (info.isFile()) return 'file'
    if (info.isDirectory()) return 'directory'
    return 'other'
  } catch (error) {
    if (isMissingError(error)) return 'missing'
    throw error
  }
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    if (isMissingError(error)) return resolve(path)
    throw error
  }
}

async function runGit(
  runner: GitRunner,
  args: readonly string[],
  options: { cwd: string; signal?: AbortSignal },
  context: string,
): Promise<string> {
  try {
    const result = await runner.run(args, options)
    return result.stdout
  } catch (error) {
    if (error instanceof GitCommandError) {
      throw new TaskWorktreeError(
        'git-command-failed',
        `Git ${context} failed: ${error.message}`,
        {
          args: [...error.args],
          cwd: error.cwd,
          exitCode: error.exitCode,
          stderr: error.stderr,
          timedOut: error.timedOut,
        },
      )
    }
    throw error
  }
}

async function parseWorktreeList(runner: GitRunner, cwd: string, signal?: AbortSignal): Promise<WorktreeEntry[]> {
  const stdout = await runGit(runner, ['worktree', 'list', '--porcelain'], { cwd, signal }, 'worktree list')
  const entries: WorktreeEntry[] = []
  let current: { path: string; branch?: string; detached: boolean } | undefined
  const commit = (): void => {
    if (current === undefined) return
    entries.push({
      path: current.path,
      ...(current.branch === undefined ? {} : { branch: current.branch }),
      detached: current.detached,
    })
    current = undefined
  }
  for (const line of stdout.split('\n')) {
    if (line === '') {
      commit()
      continue
    }
    if (line.startsWith('worktree ')) {
      commit()
      current = { path: line.slice('worktree '.length), detached: false }
      continue
    }
    if (current === undefined) continue
    if (line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length)
      continue
    }
    if (line === 'detached') current.detached = true
  }
  commit()
  return entries
}

async function requirementHead(
  runner: GitRunner,
  requirementPath: string,
  signal?: AbortSignal,
): Promise<string> {
  return (await runGit(runner, ['rev-parse', 'HEAD'], { cwd: requirementPath, signal }, 'rev-parse HEAD')).trim()
}

async function branchExists(
  runner: GitRunner,
  requirementPath: string,
  branch: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    await runner.run(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], {
      cwd: requirementPath,
      signal,
    })
    return true
  } catch (error) {
    if (error instanceof GitCommandError && error.exitCode === 1) return false
    if (error instanceof GitCommandError) {
      throw new TaskWorktreeError(
        'git-command-failed',
        `Git branch lookup for ${JSON.stringify(branch)} failed: ${error.message}`,
        { branch, exitCode: error.exitCode },
      )
    }
    throw error
  }
}

async function taskBaseline(
  runner: GitRunner,
  requirementPath: string,
  requirementHeadSha: string,
  branch: string,
  signal?: AbortSignal,
): Promise<string> {
  try {
    const result = await runner.run(['merge-base', requirementHeadSha, branch], {
      cwd: requirementPath,
      signal,
    })
    return result.stdout.trim()
  } catch (error) {
    if (error instanceof GitCommandError && error.exitCode === 1) {
      throw new TaskWorktreeError(
        'foreign-branch',
        `Task branch ${JSON.stringify(branch)} shares no history with the requirement worktree at ${requirementPath}; refusing to reuse it.`,
        { branch, requirementPath },
      )
    }
    if (error instanceof GitCommandError) {
      throw new TaskWorktreeError(
        'git-command-failed',
        `Git merge-base for ${JSON.stringify(branch)} failed: ${error.message}`,
        { branch, exitCode: error.exitCode },
      )
    }
    throw error
  }
}

async function branchMergedInto(
  runner: GitRunner,
  requirementPath: string,
  branch: string,
  requirementHeadSha: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    await runner.run(['merge-base', '--is-ancestor', branch, requirementHeadSha], {
      cwd: requirementPath,
      signal,
    })
    return true
  } catch (error) {
    if (error instanceof GitCommandError && error.exitCode === 1) return false
    if (error instanceof GitCommandError) {
      throw new TaskWorktreeError(
        'git-command-failed',
        `Git merge-base check for ${JSON.stringify(branch)} failed: ${error.message}`,
        { branch, exitCode: error.exitCode },
      )
    }
    throw error
  }
}

async function worktreeStatus(
  runner: GitRunner,
  path: string,
  signal?: AbortSignal,
): Promise<string> {
  const stdout = await runGit(
    runner,
    ['status', '--porcelain', '--untracked-files=normal'],
    { cwd: path, signal },
    `status in ${path}`,
  )
  // Keep the leading status column of the first porcelain line (` M path`):
  // trimming the whole output would drop that space and shift the path.
  return stdout.trimEnd()
}

/** Maximum number of dirty paths named per repository in the diagnostic. */
export const DIRTY_WORKTREE_PATH_LIMIT = 5

/** One repository whose requirement worktree is not clean. */
export interface DirtyRequirementWorktree {
  repo: string
  path: string
  /** Raw `git status --porcelain` lines for this repository. */
  changes: readonly string[]
}

/**
 * Summarize one repository's `git status --porcelain` lines for an error
 * message. Uncommitted modifications and untracked files are distinguished,
 * only the first few paths are named, and the remainder is counted.
 * @param changes - raw porcelain lines (for example ` M README.md`, `?? notes.txt`).
 * @param limit - maximum number of paths named in the summary.
 * @returns the human-readable summary, or an empty string for no changes.
 */
export function describeDirtyWorktreeChanges(
  changes: readonly string[],
  limit: number = DIRTY_WORKTREE_PATH_LIMIT,
): string {
  const entries = changes
    .filter(line => line.trim() !== '')
    .map((line) => {
      const code = line.slice(0, 2)
      const raw = line.length > 3 ? line.slice(3) : line
      return {
        untracked: code === '??',
        path: raw.trim() === '' ? line.trim() : raw.trim(),
      }
    })
  if (entries.length === 0) return ''
  const shown = entries.slice(0, Math.max(0, limit))
  const modified = shown.filter(entry => !entry.untracked).map(entry => entry.path)
  const untracked = shown.filter(entry => entry.untracked).map(entry => entry.path)
  const parts: string[] = []
  if (modified.length > 0) parts.push(`uncommitted modifications: ${modified.join(', ')}`)
  if (untracked.length > 0) parts.push(`untracked files: ${untracked.join(', ')}`)
  const hidden = entries.length - shown.length
  if (hidden > 0) parts.push(`showing ${shown.length} of ${entries.length} dirty paths; ${hidden} more not shown`)
  return parts.join('; ')
}

/**
 * Build the pre-worktree cleanliness failure message. It names the concrete
 * dirty paths of every unclean requirement worktree, distinguishes uncommitted
 * modifications from untracked files, and hints at the common cause of a
 * planning Session editing repository files directly.
 * @param dirty - every unclean repository with its porcelain lines.
 * @returns the complete error message.
 */
export function describeDirtyRequirementWorktrees(
  dirty: readonly DirtyRequirementWorktree[],
): string {
  const facts = dirty.map(entry => (
    `${entry.repo} (${entry.path}): ${entry.changes.length} dirty path(s); `
      + describeDirtyWorktreeChanges(entry.changes)
  )).join('; ')
  return `Requirement worktree(s) are not clean: ${facts}. `
    + 'Refusing to create task worktrees; nothing was stashed, committed, reset, or overwritten. '
    + 'A common cause is the planning Session editing tracked repository files directly; '
    + 'commit or clean these paths and retry the run.'
}

interface RepoPlan {
  repo: TaskRepoRef
  worktreePath: string
  action: 'create' | 'attach' | 'reuse'
  requirementHead: string
  baseline: string
}

/**
 * Create or reuse a Task's worktrees for its assigned repositories.
 *
 * All preflight checks (requirement cleanliness, path/branch ownership) run
 * before any mutation. Existing worktrees/branches that belong to this Task are
 * reused; conflicting paths/branches are reported and left untouched. A failed
 * creation never removes or resets previously created worktrees or branches.
 * @param input - Task identity, assigned repositories, and Git runner.
 * @returns per-repository paths, branches, baselines, and reuse facts.
 */
export async function createTaskWorktrees(input: CreateTaskWorktreesInput): Promise<TaskWorktreeState> {
  const { taskRoot, branch, repos, runner, signal } = input
  const allowedRepos = new Set(repos.map(repo => repo.repo))

  const rootKind = await pathKind(taskRoot)
  if (rootKind !== 'missing') {
    if (rootKind !== 'directory') {
      throw new TaskWorktreeError(
        'foreign-task-root',
        `Task root ${taskRoot} exists and is not a directory; refusing to overwrite it.`,
        { taskRoot },
      )
    }
    const entries = await readdir(taskRoot)
    const extras = entries.filter(name => !allowedRepos.has(name)).sort((left, right) => left.localeCompare(right))
    if (extras.length > 0) {
      throw new TaskWorktreeError(
        'foreign-task-root',
        `Task root ${taskRoot} contains entries that are not assigned to this Task: ${extras.join(', ')}; refusing to reuse or remove them.`,
        { taskRoot, entries: extras },
      )
    }
  }

  const dirty: Array<{ repo: string; path: string; changes: string[] }> = []
  for (const repo of repos) {
    const status = await worktreeStatus(runner, repo.requirementPath, signal)
    if (status !== '') {
      dirty.push({ repo: repo.repo, path: repo.requirementPath, changes: status.split('\n') })
    }
  }
  if (dirty.length > 0) {
    throw new TaskWorktreeError(
      'requirement-worktree-dirty',
      describeDirtyRequirementWorktrees(dirty),
      { dirty },
    )
  }

  const plans: RepoPlan[] = []
  for (const repo of repos) {
    const worktreePath = join(taskRoot, repo.repo)
    const head = await requirementHead(runner, repo.requirementPath, signal)
    const entries = await parseWorktreeList(runner, repo.requirementPath, signal)
    const canonicalWorktreePath = await canonicalPath(worktreePath)
    const entriesWithPath = await Promise.all(entries.map(async entry => ({
      ...entry,
      canonicalPath: await canonicalPath(entry.path),
    })))
    const entryAtPath = entriesWithPath.find(entry => entry.canonicalPath === canonicalWorktreePath)
    const entryOnBranch = entriesWithPath.find(entry => entry.branch === `refs/heads/${branch}`)
    const kind = await pathKind(worktreePath)

    if (kind !== 'missing') {
      if (kind !== 'directory') {
        throw new TaskWorktreeError(
          'foreign-path',
          `Task worktree path ${worktreePath} exists and is not a directory; refusing to overwrite it.`,
          { repo: repo.repo, worktreePath },
        )
      }
      if (entryAtPath === undefined) {
        throw new TaskWorktreeError(
          'foreign-path',
          `Task worktree path ${worktreePath} for repository ${repo.repo} exists but is not a worktree of that repository; refusing to overwrite it.`,
          { repo: repo.repo, worktreePath },
        )
      }
      if (entryAtPath.branch !== `refs/heads/${branch}`) {
        throw new TaskWorktreeError(
          'foreign-path',
          `Task worktree path ${worktreePath} for repository ${repo.repo} is checked out on `
            + `${entryAtPath.branch ?? 'a detached HEAD'}, not ${branch}; refusing to reuse it.`,
          { repo: repo.repo, worktreePath, branch: entryAtPath.branch, expectedBranch: branch },
        )
      }
      const baseline = await taskBaseline(runner, repo.requirementPath, head, branch, signal)
      plans.push({ repo, worktreePath, action: 'reuse', requirementHead: head, baseline })
      continue
    }

    if (entryAtPath !== undefined) {
      throw new TaskWorktreeError(
        'broken-worktree',
        `Task worktree path ${worktreePath} for repository ${repo.repo} is registered as a worktree but its directory is missing; refusing to replace it.`,
        { repo: repo.repo, worktreePath },
      )
    }
    if (entryOnBranch !== undefined) {
      throw new TaskWorktreeError(
        'foreign-branch',
        `Task branch ${branch} for repository ${repo.repo} is already checked out in another worktree at ${entryOnBranch.path}; refusing to reuse it.`,
        { repo: repo.repo, branch, checkedOutAt: entryOnBranch.path },
      )
    }
    const exists = await branchExists(runner, repo.requirementPath, branch, signal)
    if (exists) {
      const baseline = await taskBaseline(runner, repo.requirementPath, head, branch, signal)
      plans.push({ repo, worktreePath, action: 'attach', requirementHead: head, baseline })
    } else {
      plans.push({ repo, worktreePath, action: 'create', requirementHead: head, baseline: head })
    }
  }

  await mkdir(taskRoot, { recursive: true })
  for (const plan of plans) {
    if (plan.action === 'create') {
      await runGit(
        runner,
        ['worktree', 'add', '-q', '-b', branch, plan.worktreePath, plan.baseline],
        { cwd: plan.repo.requirementPath, signal },
        `worktree add for ${plan.repo.repo}`,
      )
    } else if (plan.action === 'attach') {
      await runGit(
        runner,
        ['worktree', 'add', '-q', plan.worktreePath, branch],
        { cwd: plan.repo.requirementPath, signal },
        `worktree add for ${plan.repo.repo}`,
      )
    }
  }

  return {
    taskRoot,
    branch,
    repos: plans.map(plan => ({
      repo: plan.repo.repo,
      requirementPath: plan.repo.requirementPath,
      worktreePath: plan.worktreePath,
      branch,
      baseline: plan.baseline,
      status: plan.action === 'reuse' ? 'reused' : plan.action === 'attach' ? 'reused' : 'created',
    })),
    changed: plans.some(plan => plan.action !== 'reuse'),
  }
}

/**
 * Inspect a Task's worktrees without mutating anything.
 *
 * This uses the same ownership rules as creation: only worktrees of an
 * assigned repository at the Task's task-root path on the Task branch count as
 * present. A missing, foreign, moved, or wrong-branch worktree is reported as
 * not present with a reason instead of being repaired.
 * @param input - Task identity, assigned repositories, and Git runner.
 * @returns per-repository presence, branch, path, and baseline facts.
 */
export async function inspectTaskWorktrees(input: InspectTaskWorktreesInput): Promise<TaskWorktreeInspection> {
  const { taskRoot, branch, repos, runner, signal } = input
  const allowedRepos = new Set(repos.map(repo => repo.repo))

  const rootKind = await pathKind(taskRoot)
  if (rootKind !== 'missing' && rootKind !== 'directory') {
    throw new TaskWorktreeError(
      'foreign-task-root',
      `Task root ${taskRoot} exists and is not a directory; refusing to inspect it.`,
      { taskRoot },
    )
  }
  if (rootKind === 'directory') {
    const entries = await readdir(taskRoot)
    const extras = entries.filter(name => !allowedRepos.has(name)).sort((left, right) => left.localeCompare(right))
    if (extras.length > 0) {
      throw new TaskWorktreeError(
        'foreign-task-root',
        `Task root ${taskRoot} contains entries that are not assigned to this Task: ${extras.join(', ')}; refusing to inspect it.`,
        { taskRoot, entries: extras },
      )
    }
  }

  const inspected: TaskWorktreeInspectionRepo[] = []
  for (const repo of repos) {
    const worktreePath = join(taskRoot, repo.repo)
    const head = await requirementHead(runner, repo.requirementPath, signal)
    const entries = await parseWorktreeList(runner, repo.requirementPath, signal)
    const canonicalWorktreePath = await canonicalPath(worktreePath)
    const entriesWithPath = await Promise.all(entries.map(async entry => ({
      ...entry,
      canonicalPath: await canonicalPath(entry.path),
    })))
    const entryAtPath = entriesWithPath.find(entry => entry.canonicalPath === canonicalWorktreePath)
    const entryOnBranch = entriesWithPath.find(entry => entry.branch === `refs/heads/${branch}`)
    const kind = await pathKind(worktreePath)
    const hasBranch = await branchExists(runner, repo.requirementPath, branch, signal)

    const base = {
      repo: repo.repo,
      requirementPath: repo.requirementPath,
      worktreePath,
      branch,
    }
    if (kind === 'missing') {
      const reason = entryAtPath !== undefined
        ? `the task worktree path ${worktreePath} is registered as a worktree but its directory is missing`
        : entryOnBranch !== undefined
          ? `the task branch ${branch} is checked out in another worktree at ${entryOnBranch.path}`
          : hasBranch
            ? `the task branch ${branch} exists but its worktree ${worktreePath} has not been created`
            : `the task worktree ${worktreePath} and task branch ${branch} have not been created`
      inspected.push({ ...base, present: false, reason })
      continue
    }
    if (kind !== 'directory') {
      inspected.push({
        ...base,
        present: false,
        reason: `${worktreePath} exists and is not a directory`,
      })
      continue
    }
    if (entryAtPath === undefined) {
      inspected.push({
        ...base,
        present: false,
        reason: `${worktreePath} exists but is not a worktree of this repository`,
      })
      continue
    }
    if (entryAtPath.branch !== `refs/heads/${branch}`) {
      inspected.push({
        ...base,
        present: false,
        reason: `${worktreePath} is checked out on ${entryAtPath.branch ?? 'a detached HEAD'}, not ${branch}`,
      })
      continue
    }
    if (entryOnBranch !== undefined && entryOnBranch.canonicalPath !== canonicalWorktreePath) {
      inspected.push({
        ...base,
        present: false,
        reason: `the task branch ${branch} is checked out in another worktree at ${entryOnBranch.path}`,
      })
      continue
    }
    const baseline = await taskBaseline(runner, repo.requirementPath, head, branch, signal)
    inspected.push({ ...base, baseline, present: true })
  }

  return { taskRoot, branch, repos: inspected }
}

interface CleanupPlan {
  repo: TaskRepoRef
  worktreePath: string
  removeWorktree: boolean
  removeBranch: boolean
}

/**
 * Clean up a Task's clean worktrees and task branches.
 *
 * The caller is responsible for requiring the Task to be integrated as done.
 * This module checks every path/branch ownership and cleanliness before
 * deleting anything: dirty worktrees, foreign paths/branches, and registered
 * worktrees with missing directories are refused and preserved. Deletion is
 * idempotent and never merges or touches requirement worktrees.
 * @param input - Task identity, repository table, and Git runner.
 * @returns per-repository cleanup facts.
 */
export async function cleanupTaskWorktrees(input: CleanupTaskWorktreesInput): Promise<TaskWorktreeState> {
  const { taskRoot, branch, repos, tableSlots, runner, signal } = input
  const repoSlots = new Set(tableSlots)
  const repoBySlot = new Map(repos.map(repo => [repo.repo, repo]))

  const rootKind = await pathKind(taskRoot)
  if (rootKind !== 'missing' && rootKind !== 'directory') {
    throw new TaskWorktreeError(
      'foreign-task-root',
      `Task root ${taskRoot} exists and is not a directory; refusing to clean or overwrite it.`,
      { taskRoot },
    )
  }
  if (rootKind === 'directory') {
    const entries = await readdir(taskRoot)
    for (const entry of entries) {
      if (!repoSlots.has(entry)) {
        throw new TaskWorktreeError(
          'foreign-task-root',
          `Task root ${taskRoot} contains ${JSON.stringify(entry)}, which is not a repository in the Workspace repository table; refusing to clean it.`,
          { taskRoot, entry },
        )
      }
      if (!repoBySlot.has(entry)) {
        throw new TaskWorktreeError(
          'requirement-worktree-missing',
          `Task root ${taskRoot} contains repository ${JSON.stringify(entry)}, but its requirement worktree is missing; refusing to clean it.`,
          { taskRoot, repo: entry },
        )
      }
    }
  }

  const dirty: Array<{ repo: string; path: string; changes: string[] }> = []
  const unmerged: Array<{ repo: string; path: string; branch: string; requirementHead: string }> = []
  const plans: CleanupPlan[] = []
  for (const repo of repos) {
    const worktreePath = join(taskRoot, repo.repo)
    const kind = await pathKind(worktreePath)
    const entries = await parseWorktreeList(runner, repo.requirementPath, signal)
    const canonicalWorktreePath = await canonicalPath(worktreePath)
    const entriesWithPath = await Promise.all(entries.map(async entry => ({
      ...entry,
      canonicalPath: await canonicalPath(entry.path),
    })))
    const entryAtPath = entriesWithPath.find(entry => entry.canonicalPath === canonicalWorktreePath)
    const entryOnBranch = entriesWithPath.find(entry => entry.branch === `refs/heads/${branch}`)
    const hasBranch = await branchExists(runner, repo.requirementPath, branch, signal)
    if (hasBranch) {
      const requirementHeadSha = await requirementHead(runner, repo.requirementPath, signal)
      if (!(await branchMergedInto(runner, repo.requirementPath, branch, requirementHeadSha, signal))) {
        unmerged.push({
          repo: repo.repo,
          path: repo.requirementPath,
          branch,
          requirementHead: requirementHeadSha,
        })
      }
    }

    if (kind !== 'missing') {
      if (kind !== 'directory') {
        throw new TaskWorktreeError(
          'foreign-path',
          `Task worktree path ${worktreePath} for repository ${repo.repo} exists and is not a directory; refusing to clean it.`,
          { repo: repo.repo, worktreePath },
        )
      }
      if (entryAtPath === undefined) {
        throw new TaskWorktreeError(
          'foreign-path',
          `Task worktree path ${worktreePath} for repository ${repo.repo} is not a worktree of that repository; refusing to clean it.`,
          { repo: repo.repo, worktreePath },
        )
      }
      if (entryAtPath.branch !== `refs/heads/${branch}`) {
        throw new TaskWorktreeError(
          'foreign-path',
          `Task worktree path ${worktreePath} for repository ${repo.repo} is checked out on `
            + `${entryAtPath.branch ?? 'a detached HEAD'}, not ${branch}; refusing to clean it.`,
          { repo: repo.repo, worktreePath, branch: entryAtPath.branch, expectedBranch: branch },
        )
      }
      if (entryOnBranch !== undefined && entryOnBranch.canonicalPath !== canonicalWorktreePath) {
        throw new TaskWorktreeError(
          'foreign-branch',
          `Task branch ${branch} for repository ${repo.repo} is checked out at ${entryOnBranch.path}; refusing to clean it.`,
          { repo: repo.repo, branch, checkedOutAt: entryOnBranch.path },
        )
      }
      const status = await worktreeStatus(runner, worktreePath, signal)
      if (status !== '') {
        dirty.push({ repo: repo.repo, path: worktreePath, changes: status.split('\n') })
      }
      plans.push({ repo, worktreePath, removeWorktree: true, removeBranch: hasBranch })
      continue
    }

    if (entryAtPath !== undefined) {
      throw new TaskWorktreeError(
        'broken-worktree',
        `Task worktree path ${worktreePath} for repository ${repo.repo} is registered as a worktree but its directory is missing; refusing to clean it.`,
        { repo: repo.repo, worktreePath },
      )
    }
    if (entryOnBranch !== undefined) {
      throw new TaskWorktreeError(
        'foreign-branch',
        `Task branch ${branch} for repository ${repo.repo} is checked out in another worktree at ${entryOnBranch.path}; refusing to clean it.`,
        { repo: repo.repo, branch, checkedOutAt: entryOnBranch.path },
      )
    }
    plans.push({ repo, worktreePath, removeWorktree: false, removeBranch: hasBranch })
  }

  if (dirty.length > 0) {
    throw new TaskWorktreeError(
      'dirty-task-worktree',
      `Task worktree(s) are not clean: ${dirty.map(entry => `${entry.repo} (${entry.path})`).join(', ')}. `
        + 'Refusing to clean up; uncommitted changes and the scene are preserved.',
      { dirty },
    )
  }
  if (unmerged.length > 0) {
    throw new TaskWorktreeError(
      'unmerged-branch',
      `Task branch ${branch} still has commits not contained in the requirement worktree HEAD for: `
        + `${unmerged.map(entry => `${entry.repo} (${entry.path})`).join(', ')}. `
        + 'Refusing to delete the task branch; unmerged commits, worktrees, and branches are preserved.',
      { unmerged },
    )
  }

  for (const plan of plans) {
    if (plan.removeWorktree) {
      await runGit(
        runner,
        ['worktree', 'remove', plan.worktreePath],
        { cwd: plan.repo.requirementPath, signal },
        `worktree remove for ${plan.repo.repo}`,
      )
    }
    if (plan.removeBranch) {
      await runGit(
        runner,
        ['branch', '-d', branch],
        { cwd: plan.repo.requirementPath, signal },
        `branch delete for ${plan.repo.repo}`,
      )
    }
  }

  let rootRemoved = false
  if (rootKind === 'directory') {
    try {
      await rmdir(taskRoot)
      rootRemoved = true
    } catch (error) {
      if (!(error !== null && typeof error === 'object' && 'code' in error
        && ((error as { code?: unknown }).code === 'ENOTEMPTY'
          || (error as { code?: unknown }).code === 'EEXIST'
          || (error as { code?: unknown }).code === 'ENOENT'))) {
        throw error
      }
    }
  }

  return {
    taskRoot,
    branch,
    repos: plans.map(plan => ({
      repo: plan.repo.repo,
      requirementPath: plan.repo.requirementPath,
      worktreePath: plan.worktreePath,
      branch,
      status: plan.removeWorktree || plan.removeBranch ? 'removed' : 'absent',
    })),
    changed: rootRemoved || plans.some(plan => plan.removeWorktree || plan.removeBranch),
  }
}
