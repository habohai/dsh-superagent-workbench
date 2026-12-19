/**
 * Read-only repository state for the Session panel's Environment rows.
 *
 * The repository table comes from `WORKSPACE.md` through the same tolerant
 * parser the Task Packet uses (`parseRepositoryContractTable`). Local Git
 * state is read with `git rev-parse` and `git status`: the branch and
 * clean/dirty flag of each development worktree, and the commit each contract
 * tag points at. Nothing is fetched, no ref is compared against a trunk, and
 * no Git or Workspace state is written (the status probe disables optional
 * index locks).
 */

import { isAbsolute, relative, resolve } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { GitRunner } from './git-runner.js'
import { readRepositoryContractTable } from './task-context.js'
import type { RepositoryContractRow } from './task-context.js'
import type { WorkspaceRepositoriesRead, WorkspaceRepositoryState } from './repository-state-contract.js'
import { WorkspaceOperationError } from './workspace-operations.js'
import type { WorkspaceOperations } from './workspace-operations.js'

/**
 * Resolve the worktree directory of one table row under the Workspace root.
 * The slot is a single safe path segment, matching the layout parser's rule,
 * so the remote read can never point Git at a directory outside the Workspace.
 * @param workspaceRoot - canonical Workspace root.
 * @param repo - repository slot from the table.
 * @returns the worktree path, or undefined for an unsafe slot.
 */
export function repositoryWorktreePath(workspaceRoot: string, repo: string): string | undefined {
  if (
    repo === '' || repo === '.' || repo === '..' || repo.startsWith('.')
    || repo.includes('/') || repo.includes('\\')
  ) return undefined
  const root = resolve(workspaceRoot)
  const path = resolve(root, repo)
  const rel = relative(root, path)
  if (rel === '' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return undefined
  return path
}

async function gitOutput(
  git: GitRunner,
  cwd: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const result = await git.run(args, { cwd, ...(signal === undefined ? {} : { signal }) })
    return result.stdout
  } catch (error) {
    if (signal?.aborted === true) throw error
    return undefined
  }
}

async function readOneRepository(
  workspaceRoot: string,
  row: RepositoryContractRow,
  git: GitRunner,
  signal?: AbortSignal,
): Promise<WorkspaceRepositoryState> {
  const state: WorkspaceRepositoryState = { repo: row.repo, type: row.type }
  const path = repositoryWorktreePath(workspaceRoot, row.repo)
  if (path === undefined) return state

  if (row.type === 'dev') {
    const branch = await gitOutput(git, path, ['rev-parse', '--abbrev-ref', 'HEAD'], signal)
    const currentBranch = branch?.trim()
    if (currentBranch !== undefined && currentBranch !== '') state.branch = currentBranch
    else if (row.branch !== undefined) state.branch = row.branch
    const status = await gitOutput(
      git,
      path,
      ['--no-optional-locks', 'status', '--porcelain'],
      signal,
    )
    if (status !== undefined) state.clean = status.trim() === ''
  }

  if (row.type === 'contract' && row.contract !== undefined) {
    state.contract = row.contract
    const commit = await gitOutput(
      git,
      path,
      ['rev-parse', '--verify', '--quiet', `${row.contract}^{commit}`],
      signal,
    )
    const sha = commit?.trim()
    if (sha !== undefined && sha !== '') {
      state.commit = sha
      state.shortCommit = sha.slice(0, 7)
    }
  }

  return state
}

/**
 * Read the Workspace repository table and its local Git state.
 * @param workspaceRoot - canonical Workspace root.
 * @param git - shared local Git runner (no network helper is used).
 * @param signal - optional cancellation signal.
 * @returns one state entry per parsed repository-table row, in table order;
 *   an absent table or unknown Workspace yields an empty list, never an error.
 */
export async function readWorkspaceRepositories(
  workspaceRoot: string,
  git: GitRunner,
  signal?: AbortSignal,
): Promise<WorkspaceRepositoryState[]> {
  const table = await readRepositoryContractTable(workspaceRoot)
  if (!table.present || table.rows.length === 0) return []
  return await Promise.all(table.rows.map(row => readOneRepository(workspaceRoot, row, git, signal)))
}

/** Business face of the read-only `repositories` action. */
export interface WorkspaceRepositoriesReader {
  /**
   * Resolve the Session's bound Workspace and read its repository state.
   * @param input - acting Agent and an optional cancellation signal.
   * @returns the repository rows; empty (workspace: null) when the Session has
   *   no bound Workspace.
   */
  read(input: { agent: Agent; signal?: AbortSignal }): Promise<WorkspaceRepositoriesRead>
}

const UNBOUND_WORKSPACE_CODES = new Set([
  'workspace-not-found',
  'not-main-session',
  'user-action-required',
  'worker-not-eligible',
])

function isUnboundWorkspaceError(error: unknown): boolean {
  return error instanceof WorkspaceOperationError && UNBOUND_WORKSPACE_CODES.has(error.code)
}

/**
 * Create the read-only `repositories` reader the panel read route calls. It
 * reuses `WorkspaceOperations.requireBoundMain` for the bound Workspace and
 * returns the empty result, without an error, for a Session that has no
 * bound/known Workspace (the panel then renders no rows).
 * @param workspace - shared Workspace operations.
 * @param git - shared local Git runner.
 * @returns the reader behind the read-only `repositories` action.
 */
export function createWorkspaceRepositoriesReader(
  workspace: Pick<WorkspaceOperations, 'requireBoundMain'>,
  git: GitRunner,
): WorkspaceRepositoriesReader {
  return {
    async read(input) {
      let root: string
      try {
        const binding = await workspace.requireBoundMain({
          agent: input.agent,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        root = binding.workspace.root
      } catch (error) {
        if (isUnboundWorkspaceError(error)) return { workspace: null, repositories: [] }
        throw error
      }
      return { workspace: root, repositories: await readWorkspaceRepositories(root, git, input.signal) }
    },
  }
}
