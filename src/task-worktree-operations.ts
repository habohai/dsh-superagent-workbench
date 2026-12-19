/**
 * Host-bound Task worktree operations for the bound planning Session.
 *
 * Repository names are resolved through T02's Workspace layout/repository
 * table, Task identity and execution state come from T09's Task operations,
 * and planning-Session binding is always resolved through T02's Workspace
 * operations. Git work runs through the plugin's configured Git runner.
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { GitRunner } from './git-runner.js'
import { parseRepositoryContractTable } from './task-context.js'
import type { RepositoryContractRow } from './task-context.js'
import type { TaskOperations } from './task-operations.js'
import {
  TaskWorktreeError,
  cleanupTaskWorktrees,
  createTaskWorktrees,
  inspectTaskWorktrees,
  taskBranchName,
  taskRootPath,
  validateTaskBranch,
} from './task-worktrees.js'
import type { TaskWorktreeInspection, TaskWorktreeState } from './task-worktrees.js'
export type { TaskWorktreeRepoState } from './task-worktrees.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import { inspectWorkspaceLayout } from './workspace-layout.js'

type WorkspaceLayout = Awaited<ReturnType<typeof inspectWorkspaceLayout>>

/**
 * Repository-table rows by slot from WORKSPACE.md. The layout parser owns the
 * table shape (legacy four-column and v2 six-column); the tolerant contract
 * parser is a fallback for tables the layout section scan did not reach.
 */
async function tableRows(root: string, layout: WorkspaceLayout): Promise<Map<string, RepositoryContractRow>> {
  const rows = new Map<string, RepositoryContractRow>()
  for (const repo of layout.repos) {
    if (!repo.listed) continue
    rows.set(repo.slot, {
      repo: repo.slot,
      type: repo.type ?? 'dev',
      ...(repo.branch === undefined ? {} : { branch: repo.branch }),
      ...(repo.contract === undefined ? {} : { contract: repo.contract }),
    })
  }
  try {
    const content = await readFile(join(root, 'WORKSPACE.md'), 'utf8')
    for (const row of parseRepositoryContractTable(content).rows) {
      if (!rows.has(row.repo)) rows.set(row.repo, row)
    }
  } catch (error) {
    const missing = error !== null
      && typeof error === 'object'
      && 'code' in error
      && (error as { code?: unknown }).code === 'ENOENT'
    if (!missing) throw error
  }
  return rows
}

/** Input common to Task worktree operations. */
export interface TaskWorktreeQueryInput {
  agent: Agent
  feature: string
  task: string
  signal?: AbortSignal
}

/** Input for creating a Task's worktrees for its assigned repositories. */
export interface TaskWorktreeCreateInput extends TaskWorktreeQueryInput {
  repos: string[]
}

/** Input for inspecting a Task's already-created worktrees. */
export interface TaskWorktreeInspectInput extends TaskWorktreeQueryInput {
  repos: string[]
}

/** Result of a Task worktree operation. */
export interface TaskWorktreeResult extends TaskWorktreeState {
  workspace: string
  feature: string
  taskId: string
}

/** Result of a read-only Task worktree inspection. */
export interface TaskWorktreeInspectionResult extends TaskWorktreeInspection {
  workspace: string
  feature: string
  taskId: string
}

/** Operations exposed through the task tool and reusable by later tickets. */
export interface TaskWorktreeOperations {
  create(input: TaskWorktreeCreateInput): Promise<TaskWorktreeResult>
  cleanup(input: TaskWorktreeQueryInput): Promise<TaskWorktreeResult>
  inspect(input: TaskWorktreeInspectInput): Promise<TaskWorktreeInspectionResult>
}

interface ResolvedRepo {
  repo: string
  requirementPath: string
}

export function ticketStem(file: string, feature: string): string {
  const fileName = basename(file)
  if (file !== `.scratch/${feature}/issues/${fileName}` || !/^\d+-.+\.md$/u.test(fileName)) {
    throw new TaskWorktreeError(
      'invalid-task',
      `Task ticket path ${JSON.stringify(file)} does not match .scratch/${feature}/issues/<NN>-<slug>.md.`,
      { file },
    )
  }
  return fileName.replace(/\.md$/u, '')
}

function normalizeRepos(input: unknown): string[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new TaskWorktreeError(
      'invalid-request',
      'Assign at least one repository from the Workspace repository table to create task worktrees.',
    )
  }
  const repos: string[] = []
  const seen = new Set<string>()
  for (const value of input) {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new TaskWorktreeError(
        'invalid-request',
        'Every assigned repository must be a non-empty repository name from the Workspace repository table.',
      )
    }
    const repo = value.trim()
    if (seen.has(repo)) {
      throw new TaskWorktreeError(
        'invalid-request',
        `Repository ${JSON.stringify(repo)} is listed more than once in the assignment.`,
        { repo },
      )
    }
    seen.add(repo)
    repos.push(repo)
  }
  return repos
}

async function resolveRepos(root: string, requested: string[]): Promise<ResolvedRepo[]> {
  const layout = await inspectWorkspaceLayout(root)
  const rows = await tableRows(root, layout)
  const resolved: ResolvedRepo[] = []
  for (const name of requested) {
    const repo = layout.repos.find(candidate => candidate.slot === name && (candidate.listed || rows.has(name)))
    if (repo === undefined) {
      if (rows.has(name)) {
        throw new TaskWorktreeError(
          'requirement-worktree-missing',
          `Requirement worktree for repository ${name} is missing or is not a Git worktree at ${join(root, name)}.`,
          { repo: name, path: join(root, name) },
        )
      }
      throw new TaskWorktreeError(
        'repo-not-in-table',
        `Repository ${JSON.stringify(name)} is not listed in the Workspace repository table (WORKSPACE.md).`,
        {
          repo: name,
          available: layout.repos.filter(candidate => candidate.listed).map(candidate => candidate.slot),
        },
      )
    }
    if (!repo.isWorktree) {
      throw new TaskWorktreeError(
        'requirement-worktree-missing',
        `Requirement worktree for repository ${name} is missing or is not a Git worktree at ${repo.path}.`,
        { repo: name, path: repo.path },
      )
    }
    const type = repo.type ?? rows.get(name)?.type ?? 'dev'
    if (type === 'reference') {
      throw new TaskWorktreeError(
        'repo-read-only',
        `Repository ${JSON.stringify(name)} is a reference repository (type reference) in the Workspace `
          + 'repository table and is read-only; a reference repository cannot be assigned to a write Task or '
          + 'included in the create_worktree writable allocation.',
        { repo: name, type },
      )
    }
    resolved.push({ repo: name, requirementPath: repo.path })
  }
  return resolved
}

/**
 * Create Task worktree operations bound to the real Host and plugin config.
 * @param deps - shared Workspace/Task operations plus the configured Git runner.
 * @returns Task worktree operations for the bound planning Session.
 */
export function createTaskWorktreeOperations(deps: {
  workspace: WorkspaceOperations
  tasks: TaskOperations
  git: GitRunner
}): TaskWorktreeOperations {
  const { workspace, tasks, git } = deps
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
    const root = (await workspace.requireBoundMain({
      agent: input.agent,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })).workspace.root
    return await runExclusive(root, async () => {
      const current = (await workspace.requireBoundMain({
        agent: input.agent,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })).workspace.root
      if (current !== root) {
        throw new TaskWorktreeError(
          'workspace-changed',
          `The Session's bound Workspace changed from ${root} to ${current} while the operation was waiting.`,
        )
      }
      return await task(root)
    })
  }

  return {
    async create(input) {
      return await locked(input, async (root) => {
        const read = await tasks.read({
          agent: input.agent,
          feature: input.feature,
          task: input.task,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        if (read.workspace !== root) {
          throw new TaskWorktreeError(
            'workspace-changed',
            `The Session's bound Workspace changed from ${root} to ${read.workspace} while reading the Task.`,
          )
        }
        const feature = read.feature
        const stem = ticketStem(read.task.file, feature)
        const branch = taskBranchName(feature, stem)
        const taskRoot = taskRootPath(root, feature, stem)
        const requested = normalizeRepos(input.repos)
        const repos = await resolveRepos(root, requested)
        await validateTaskBranch(git, root, branch, input.signal)
        const state = await createTaskWorktrees({
          branch,
          taskRoot,
          repos,
          runner: git,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        return {
          workspace: root,
          feature,
          taskId: read.task.id,
          ...state,
        }
      })
    },

    async cleanup(input) {
      return await locked(input, async (root) => {
        const read = await tasks.read({
          agent: input.agent,
          feature: input.feature,
          task: input.task,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        if (read.workspace !== root) {
          throw new TaskWorktreeError(
            'workspace-changed',
            `The Session's bound Workspace changed from ${root} to ${read.workspace} while reading the Task.`,
          )
        }
        if (read.task.execution !== 'done') {
          throw new TaskWorktreeError(
            'task-not-integrated',
            `Task ${read.task.id} execution is ${read.task.execution}; Task worktrees and branches can only be cleaned `
              + 'after integration (execution done). The scene is preserved.',
            { task: read.task.id, execution: read.task.execution },
          )
        }
        const feature = read.feature
        const stem = ticketStem(read.task.file, feature)
        const branch = taskBranchName(feature, stem)
        const taskRoot = taskRootPath(root, feature, stem)
        const layout = await inspectWorkspaceLayout(root)
        const rows = await tableRows(root, layout)
        const tableSlots = [...rows.keys()]
        const repos: ResolvedRepo[] = layout.repos
          .filter(repo => (repo.listed || rows.has(repo.slot)) && repo.isWorktree)
          .map(repo => ({ repo: repo.slot, requirementPath: repo.path }))
        await validateTaskBranch(git, root, branch, input.signal)
        const state = await cleanupTaskWorktrees({
          branch,
          taskRoot,
          repos,
          tableSlots,
          runner: git,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        return {
          workspace: root,
          feature,
          taskId: read.task.id,
          ...state,
        }
      })
    },

    async inspect(input) {
      return await locked(input, async (root) => {
        const read = await tasks.read({
          agent: input.agent,
          feature: input.feature,
          task: input.task,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        if (read.workspace !== root) {
          throw new TaskWorktreeError(
            'workspace-changed',
            `The Session's bound Workspace changed from ${root} to ${read.workspace} while reading the Task.`,
          )
        }
        const feature = read.feature
        const stem = ticketStem(read.task.file, feature)
        const branch = taskBranchName(feature, stem)
        const taskRoot = taskRootPath(root, feature, stem)
        const requested = normalizeRepos(input.repos)
        const repos = await resolveRepos(root, requested)
        const state = await inspectTaskWorktrees({
          branch,
          taskRoot,
          repos,
          runner: git,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        return {
          workspace: root,
          feature,
          taskId: read.task.id,
          ...state,
        }
      })
    },
  }
}
