/**
 * Guarded removal of one repository worktree from a bound Workspace.
 *
 * Development, contract, and reference repositories all use this one path.
 * Two guards run before anything is touched:
 *
 * - a Task in `running` or `review` execution that references the repository
 *   (its task worktree exists for that slot, or the persisted run plan names
 *   the repository for that Task);
 * - an uncommitted change in the requirement worktree (`git status
 *   --porcelain`).
 *
 * A refusal leaves the worktree, its changes, and the `WORKSPACE.md`
 * repository table exactly as they were. When both guards pass, the worktree
 * is deleted (a linked worktree through `git worktree remove`, a standalone
 * clone by removing its directory) and its one table row is rewritten away;
 * every other row and repository stays untouched.
 */

import { lstat, readdir, readFile, rm } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { isFeatureArchiveDirectoryName } from './feature-archive.js'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { GitCommandError } from './git-runner.js'
import type { GitRunner } from './git-runner.js'
import {
  RepositoryTableError,
  parseRepositoryTable,
  repositoryTableWriteBlocker,
  rewriteRepositoryTable,
  writeWorkspaceRepositoryTable,
} from './repository-table.js'
import type { RepositoryTableRow } from './repository-table.js'
import type { RepositoryKind } from './repository-state-contract.js'
import { repositoryWorktreePath } from './repository-state.js'
import { normalizeNumberKey } from './task-tickets.js'
import { describeDirtyWorktreeChanges } from './task-worktrees.js'
import type { TaskOperations, TaskView } from './task-operations.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import type { WorkspaceRunStore } from './workspace-run.js'

/** Stable failure codes for guarded repository removal. */
export type RepositoryRemovalErrorCode =
  | 'invalid-request'
  | 'repository-not-in-table'
  | 'repository-referenced'
  | 'repository-worktree-dirty'
  | 'repository-worktree-invalid'
  | 'repository-table-conflict'
  | 'repository-remove-failed'

/** Typed repository-removal failure carrying a stable code for callers. */
export class RepositoryRemovalError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable explanation.
   * @param details - optional structured facts, such as the referencing Tasks.
   */
  constructor(
    readonly code: RepositoryRemovalErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'RepositoryRemovalError'
  }
}

/** One running/review Task that still references the repository. */
export interface ActiveRepositoryReference {
  /** Feature-qualified Task id, for example `demo/10`. */
  taskId: string
  feature: string
  /** The Task execution state that made the reference active. */
  execution: 'running' | 'review'
  /**
   * What proved the reference: a task worktree for this slot exists, or a
   * persisted run plan names the repository for this Task.
   */
  sources: Array<'task-worktree' | 'run-plan'>
}

/** Input for removing one repository worktree. */
export interface RepositoryRemoveInput {
  agent: Agent
  /** Repository slot / worktree name from the WORKSPACE.md repository table. */
  repo: string
  signal?: AbortSignal
}

/** Result of one allowed repository removal. */
export interface RepositoryRemoveResult {
  workspace: string
  repo: string
  type: RepositoryKind
  worktreePath: string
  /** False when the worktree directory was already missing from disk. */
  worktreeRemoved: boolean
  /** Slots still present in the repository table, in table order. */
  remaining: string[]
  message: string
}

/** Operations behind the panel command and the Agent tool. */
export interface RepositoryRemovalOperations {
  remove(input: RepositoryRemoveInput): Promise<RepositoryRemoveResult>
}

/** Dependencies shared by the Workspace/Task domains and the Git runner. */
export interface RepositoryRemovalDependencies {
  workspace: Pick<WorkspaceOperations, 'requireBoundMain'>
  tasks: Pick<TaskOperations, 'listForProjection'>
  runs: Pick<WorkspaceRunStore, 'read'>
  git: GitRunner
}

/** Whether a Task execution state still holds a live reference to its repos. */
export function isActiveRepositoryExecution(value: string): value is 'running' | 'review' {
  return value === 'running' || value === 'review'
}

function isEnoent(error: unknown): boolean {
  return error !== null
    && typeof error === 'object'
    && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (isEnoent(error)) return false
    throw error
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory()
  } catch (error) {
    if (isEnoent(error)) return false
    throw error
  }
}

/**
 * List the feature directories under `.scratch/` without reading their
 * tickets. A missing `.scratch/` is simply an empty list.
 * @param workspaceRoot - canonical Workspace root.
 * @returns feature directory names, sorted.
 */
export async function repositoryFeatureDirectories(workspaceRoot: string): Promise<string[]> {
  let entries
  try {
    entries = await readdir(join(workspaceRoot, '.scratch'), { withFileTypes: true })
  } catch (error) {
    if (isEnoent(error)) return []
    throw error
  }
  return entries
    .filter(entry => entry.isDirectory()
      && !entry.name.startsWith('.')
      && !isFeatureArchiveDirectoryName(entry.name))
    .map(entry => entry.name)
    .sort((left, right) => left.localeCompare(right))
}

/**
 * Whether one persisted run-plan entry names the given Task. Plan Task values
 * may be the feature-qualified id, the bare ticket number, or a zero-padded
 * number, so both shapes are normalized through the ticket number key.
 * @param entry - one `WorkspaceRunTaskPlan` object from a run record.
 * @param feature - feature whose tasks are being checked.
 * @param task - the Task view to compare against.
 * @returns true when the plan entry belongs to this Task.
 */
export function planEntryMatchesTask(entry: unknown, feature: string, task: TaskView): boolean {
  if (entry === null || typeof entry !== 'object') return false
  const raw = (entry as { task?: unknown }).task
  if (typeof raw !== 'string') return false
  const text = raw.trim()
  if (text === '') return false
  const qualified = /^([^/\s]+)\/(\d+)$/u.exec(text)
  if (qualified !== null) {
    return qualified[1] === feature && normalizeNumberKey(qualified[2] ?? '') === normalizeNumberKey(task.number)
  }
  if (/^\d+$/u.test(text)) return normalizeNumberKey(text) === normalizeNumberKey(task.number)
  return false
}

/**
 * Whether a run-plan entry assigns the named repository to its Task.
 * @param entry - one `WorkspaceRunTaskPlan` object from a run record.
 * @param repo - repository slot to look for.
 * @returns true when the plan's `repos` list names the slot.
 */
export function planEntryReferencesRepository(entry: unknown, repo: string): boolean {
  if (entry === null || typeof entry !== 'object') return false
  const repos = (entry as { repos?: unknown }).repos
  if (!Array.isArray(repos)) return false
  return repos.some(candidate => (
    candidate !== null
    && typeof candidate === 'object'
    && (candidate as { repo?: unknown }).repo === repo
  ))
}

/**
 * Find every Task in `running` or `review` execution that still references the
 * repository.
 *
 * Two durable facts count as a reference: the Task's worktree directory for
 * this repository slot exists, or a persisted run plan assigns the repository
 * to the Task. A ticket alone (with no worktree and no plan) does not name a
 * repository and therefore cannot prove a reference.
 * @param input - Workspace root, repository slot, Task reader, run store, signal.
 * @returns active references, in feature/ticket order.
 */
export async function findActiveRepositoryReferences(input: {
  workspace: string
  repo: string
  tasks: Pick<TaskOperations, 'listForProjection'>
  runs: Pick<WorkspaceRunStore, 'read'>
  signal?: AbortSignal
}): Promise<ActiveRepositoryReference[]> {
  const { workspace, repo, tasks, runs, signal } = input
  const records = Object.values((await runs.read()).runs)
  const references: ActiveRepositoryReference[] = []
  for (const feature of await repositoryFeatureDirectories(workspace)) {
    signal?.throwIfAborted()
    if (!(await isDirectory(join(workspace, '.scratch', feature, 'issues')))) continue
    let listed
    try {
      listed = await tasks.listForProjection({
        workspace,
        feature,
        ...(signal === undefined ? {} : { signal }),
      })
    } catch (error) {
      // A feature directory without a readable issues directory has no Tasks.
      if (error !== null && typeof error === 'object' && 'code' in error
        && (error as { code?: unknown }).code === 'feature-not-found') continue
      throw error
    }
    for (const task of listed.tasks) {
      if (!isActiveRepositoryExecution(task.execution)) continue
      const sources: Array<'task-worktree' | 'run-plan'> = []
      const stem = basename(task.file).replace(/\.md$/u, '')
      const taskWorktree = join(workspace, '.scratch', feature, 'worktrees', stem, repo)
      if (await pathExists(taskWorktree)) sources.push('task-worktree')
      for (const record of records) {
        if (resolve(record.workspace) !== resolve(workspace)) continue
        if (record.feature !== feature) continue
        if (!Array.isArray(record.plan)) continue
        if (record.plan.some(entry => (
          planEntryMatchesTask(entry, feature, task)
          && planEntryReferencesRepository(entry, repo)
        ))) {
          sources.push('run-plan')
          break
        }
      }
      if (sources.length > 0) {
        references.push({ taskId: task.id, feature, execution: task.execution, sources })
      }
    }
  }
  return references
}

function describeReferences(references: readonly ActiveRepositoryReference[]): string {
  return references
    .map((reference) => {
      const source = reference.sources.includes('task-worktree')
        ? 'task worktree'
        : 'run plan'
      return `${reference.taskId} (${reference.execution}; ${source})`
    })
    .join(', ')
}

/** Shape of the on-disk `.git` entry of a repository worktree. */
type WorktreeLayout = 'missing' | 'linked-worktree' | 'clone' | 'invalid'

async function worktreeLayout(path: string): Promise<WorktreeLayout> {
  let info
  try {
    info = await lstat(path)
  } catch (error) {
    if (isEnoent(error)) return 'missing'
    throw error
  }
  if (!info.isDirectory()) return 'invalid'
  let gitEntry
  try {
    gitEntry = await lstat(join(path, '.git'))
  } catch (error) {
    if (isEnoent(error)) return 'invalid'
    throw error
  }
  if (gitEntry.isDirectory()) return 'clone'
  if (gitEntry.isFile() || gitEntry.isSymbolicLink()) return 'linked-worktree'
  return 'invalid'
}

/**
 * Create the guarded repository-removal operations bound to the real Host.
 * @param deps - shared Workspace/Task operations, the run store, and Git runner.
 * @returns operations used by the panel command and the Agent tool.
 */
export function createRepositoryRemovalOperations(
  deps: RepositoryRemovalDependencies,
): RepositoryRemovalOperations {
  const queues = new Map<string, Promise<void>>()

  function runExclusive<T>(root: string, task: () => Promise<T>): Promise<T> {
    const previous = queues.get(root) ?? Promise.resolve()
    const next = previous.then(task, task)
    queues.set(root, next.then(() => undefined, () => undefined))
    return next
  }

  async function locked<T>(
    input: { agent: Agent; signal?: AbortSignal },
    task: (root: string) => Promise<T>,
  ): Promise<T> {
    const root = (await deps.workspace.requireBoundMain({
      agent: input.agent,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })).workspace.root
    return await runExclusive(root, async () => {
      const current = (await deps.workspace.requireBoundMain({
        agent: input.agent,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })).workspace.root
      if (current !== root) {
        throw new RepositoryRemovalError(
          'invalid-request',
          `The Session's bound Workspace changed from ${root} to ${current} while the removal was waiting.`,
        )
      }
      return await task(root)
    })
  }

  return {
    async remove(input) {
      return await locked(input, async (root) => {
        const repo = typeof input.repo === 'string' ? input.repo.trim() : ''
        if (repo === '') {
          throw new RepositoryRemovalError(
            'invalid-request',
            'repo is required: name the repository slot from the WORKSPACE.md repository table to remove.',
          )
        }
        const worktreePath = repositoryWorktreePath(root, repo)
        if (worktreePath === undefined) {
          throw new RepositoryRemovalError(
            'invalid-request',
            `Repository slot ${JSON.stringify(repo)} is not a safe single-directory worktree name under the Workspace root.`,
            { repo },
          )
        }
        const indexPath = join(root, 'WORKSPACE.md')
        let content: string
        try {
          content = await readFile(indexPath, 'utf8')
        } catch (error) {
          if (isEnoent(error)) {
            throw new RepositoryRemovalError(
              'repository-not-in-table',
              `WORKSPACE.md is missing at ${indexPath}; there is no repository table row to remove.`,
              { repo },
            )
          }
          throw error
        }
        let rows: RepositoryTableRow[]
        try {
          rows = parseRepositoryTable(content).rows
        } catch (error) {
          if (error instanceof RepositoryTableError) {
            throw new RepositoryRemovalError('repository-table-conflict', error.message, { repo })
          }
          throw error
        }
        const row = rows.find(candidate => candidate.slot === repo)
        if (row === undefined) {
          throw new RepositoryRemovalError(
            'repository-not-in-table',
            `Repository ${JSON.stringify(repo)} is not listed in the Workspace repository table (WORKSPACE.md). `
              + 'No worktree or table row was removed.',
            { repo, available: rows.map(candidate => candidate.slot) },
          )
        }
        const blocker = repositoryTableWriteBlocker(content)
        if (blocker !== undefined) {
          throw new RepositoryRemovalError('repository-table-conflict', blocker, { repo })
        }
        const remainingRows = rows.filter(candidate => candidate.slot !== repo)
        try {
          // Pre-flight the table rewrite before any worktree is deleted. The
          // returned content is discarded; the write below reads the file
          // again so only the checked table shape is rewritten.
          rewriteRepositoryTable(content, remainingRows)
        } catch (error) {
          if (error instanceof RepositoryTableError) {
            throw new RepositoryRemovalError('repository-table-conflict', error.message, { repo })
          }
          throw error
        }

        const references = await findActiveRepositoryReferences({
          workspace: root,
          repo,
          tasks: deps.tasks,
          runs: deps.runs,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        if (references.length > 0) {
          throw new RepositoryRemovalError(
            'repository-referenced',
            `Repository ${JSON.stringify(repo)} is still referenced by running/review Task(s): `
              + `${describeReferences(references)}. Refusing to remove it; the worktree and repository-table row `
              + 'are preserved. Nothing was deleted.',
            { repo, references },
          )
        }

        const layout = await worktreeLayout(worktreePath)
        if (layout === 'invalid') {
          throw new RepositoryRemovalError(
            'repository-worktree-invalid',
            `Repository worktree ${JSON.stringify(repo)} at ${worktreePath} is not a Git worktree or clone; `
              + 'refusing to delete it. The repository-table row is preserved.',
            { repo, path: worktreePath },
          )
        }
        if (layout !== 'missing') {
          let status
          try {
            status = await deps.git.run(
              ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=normal'],
              { cwd: worktreePath, ...(input.signal === undefined ? {} : { signal: input.signal }) },
            )
          } catch (error) {
            if (error instanceof GitCommandError) {
              throw new RepositoryRemovalError(
                'repository-worktree-invalid',
                `Could not read the Git status of repository worktree ${JSON.stringify(repo)} at ${worktreePath}; `
                  + `refusing to delete it. ${error.message}`,
                { repo, path: worktreePath, stderr: error.stderr },
              )
            }
            throw error
          }
          const changes = status.stdout.trimEnd().split('\n').filter(line => line.trim() !== '')
          if (changes.length > 0) {
            throw new RepositoryRemovalError(
              'repository-worktree-dirty',
              `Repository worktree ${JSON.stringify(repo)} at ${worktreePath} has uncommitted changes: `
                + `${describeDirtyWorktreeChanges(changes)}. Refusing to remove it; the worktree, its changes, and `
                + 'the repository-table row are preserved (nothing was stashed, committed, or reset).',
              { repo, path: worktreePath, changes },
            )
          }
        }

        if (layout === 'linked-worktree') {
          try {
            await deps.git.run(['worktree', 'remove', worktreePath], {
              cwd: worktreePath,
              ...(input.signal === undefined ? {} : { signal: input.signal }),
            })
          } catch (error) {
            if (error instanceof GitCommandError) {
              throw new RepositoryRemovalError(
                'repository-remove-failed',
                `Git could not remove the worktree for repository ${JSON.stringify(repo)} at ${worktreePath}: `
                  + `${error.message} The repository-table row is preserved.`,
                { repo, path: worktreePath, stderr: error.stderr },
              )
            }
            throw error
          }
        } else if (layout === 'clone') {
          try {
            await rm(worktreePath, { recursive: true, force: false })
          } catch (error) {
            throw new RepositoryRemovalError(
              'repository-remove-failed',
              `The clone directory for repository ${JSON.stringify(repo)} at ${worktreePath} could not be removed: `
                + `${error instanceof Error ? error.message : String(error)} The repository-table row is preserved.`,
              { repo, path: worktreePath },
            )
          }
        }

        try {
          await writeWorkspaceRepositoryTable(root, remainingRows)
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          throw new RepositoryRemovalError(
            'repository-table-conflict',
            `The worktree for repository ${JSON.stringify(repo)} was removed, but the WORKSPACE.md repository `
              + `table could not be updated: ${reason}`,
            { repo, path: worktreePath, remaining: remainingRows.map(candidate => candidate.slot) },
          )
        }

        const remaining = remainingRows.map(candidate => candidate.slot)
        const message = layout === 'missing'
          ? `Removed repository ${JSON.stringify(repo)} (${row.type}) from the WORKSPACE.md repository table; its `
            + `worktree at ${worktreePath} was already missing. ${remaining.length} repository row(s) remain.`
          : `Removed repository ${JSON.stringify(repo)} (${row.type}): deleted its worktree at ${worktreePath} and `
            + `the WORKSPACE.md repository-table row. ${remaining.length} repository row(s) remain.`
        return {
          workspace: root,
          repo,
          type: row.type,
          worktreePath,
          worktreeRemoved: layout !== 'missing',
          remaining,
          message,
        }
      })
    },
  }
}
