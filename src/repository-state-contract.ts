/**
 * Shared Host/Client contract for the Workspace repository table and its Git
 * state.
 *
 * Keep this module free of Node-only imports and DSH runtime packages: the
 * browser bundle reads the same shape the Host's read-only route returns. The
 * table itself always comes from `WORKSPACE.md`; this contract only carries
 * the parsed rows plus the local Git facts the Environment rows display.
 */

/** The three repository kinds a Workspace repository table may declare. */
export const REPOSITORY_KINDS = ['dev', 'contract', 'reference'] as const

/** One repository kind: writable development, contract, or read-only reference. */
export type RepositoryKind = typeof REPOSITORY_KINDS[number]

/**
 * Whether a value is one of the repository kinds the table understands.
 * @param value - raw value from a table cell or a Host response.
 * @returns true for `dev`, `contract`, or `reference`.
 */
export function isRepositoryKind(value: unknown): value is RepositoryKind {
  return typeof value === 'string' && (REPOSITORY_KINDS as readonly string[]).includes(value)
}

/** One repository-table row with the local Git state the Environment rows show. */
export interface WorkspaceRepositoryState {
  /** Worktree slot / repository name from the Workspace repository table. */
  repo: string
  /** Declared repository kind; a table without a type column defaults to `dev`. */
  type: RepositoryKind
  /**
   * Current branch for a development repository. Read from the worktree's Git
   * state, falling back to the table's branch column when Git could not be read.
   */
  branch?: string
  /**
   * Whether the development worktree has no local changes. Absent when the
   * worktree or its Git state could not be read.
   */
  clean?: boolean
  /** Contract tag recorded in the repository table (contract repositories only). */
  contract?: string
  /** Full commit SHA the contract tag points at, when the tag exists locally. */
  commit?: string
  /** First seven characters of `commit`, for display. */
  shortCommit?: string
}

/**
 * DOM event a successful repository removal dispatches on `window` so the
 * Session panel's Environment rows re-read the repository table. It carries no
 * payload and never crosses the Host/Client boundary.
 */
export const WORKSPACE_REPOSITORIES_CHANGED_EVENT = 'superagent-workbench:repositories-changed'

/** Response of the read-only `repositories` action. */
export interface WorkspaceRepositoriesRead {
  /**
   * Canonical root of the Workspace bound to the requesting Session, or null
   * when the Session has no bound Workspace (the result is then empty).
   */
  workspace: string | null
  /** Parsed repository rows in table order; empty for a missing/unknown table. */
  repositories: WorkspaceRepositoryState[]
}

/**
 * Whether a value is the response envelope the read-only `repositories` action
 * returns. Unknown repository rows make the whole value invalid so a Client
 * never renders partial half-understood state.
 * @param value - parsed JSON value from the read route.
 * @returns true when the value matches {@link WorkspaceRepositoriesRead}.
 */
export function isWorkspaceRepositoriesRead(value: unknown): value is WorkspaceRepositoriesRead {
  if (value === null || typeof value !== 'object') return false
  const candidate = value as { workspace?: unknown; repositories?: unknown }
  if (candidate.workspace !== null && typeof candidate.workspace !== 'string') return false
  if (!Array.isArray(candidate.repositories)) return false
  return candidate.repositories.every(isWorkspaceRepositoryState)
}

function isWorkspaceRepositoryState(value: unknown): value is WorkspaceRepositoryState {
  if (value === null || typeof value !== 'object') return false
  const entry = value as Record<string, unknown>
  if (typeof entry.repo !== 'string' || entry.repo === '' || !isRepositoryKind(entry.type)) return false
  if (entry.branch !== undefined && typeof entry.branch !== 'string') return false
  if (entry.clean !== undefined && typeof entry.clean !== 'boolean') return false
  if (entry.contract !== undefined && typeof entry.contract !== 'string') return false
  if (entry.commit !== undefined && typeof entry.commit !== 'string') return false
  if (entry.shortCommit !== undefined && typeof entry.shortCommit !== 'string') return false
  return true
}
