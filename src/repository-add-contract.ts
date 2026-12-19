/**
 * Shared Host/Client contract for adding repositories in bulk.
 *
 * Keep this module free of Node-only imports: the browser bundle reads the
 * same request / result shapes the Host command and the Agent tool accept.
 * One row names the repository type, its Git URL or local path, and optional
 * branch and slot overrides; a batch is one submit.
 */

import { isRepositoryKind } from './repository-state-contract.js'
import type { RepositoryKind } from './repository-state-contract.js'

/** Hard upper bound on the number of rows one bulk add may carry. */
export const REPOSITORY_ADD_MAX_BATCH = 50

/** One row of the bulk add-repositories form. */
export interface RepositoryAddRequest {
  /** Repository type recorded in the table: dev, contract, or reference. */
  type: RepositoryKind
  /** Git URL or local filesystem path of the repository to fetch. */
  source: string
  /** Branch to check out; when omitted the source's default branch is used. */
  branch?: string
  /** Worktree slot; when omitted it is derived from the repository name. */
  slot?: string
}

/** One repository row a successful bulk add appended to the table. */
export interface AddedRepository {
  slot: string
  type: RepositoryKind
  repository: string
  branch: string
  directory: string
}

const SLOT_LIMIT = 200
const SOURCE_LIMIT = 4096
const BRANCH_LIMIT = 255

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Whether a value is one valid bulk add-repositories request row.
 * Unknown extra keys are ignored here; the Host command parser is stricter.
 * @param value - parsed JSON value.
 * @returns true for a row with a known type and a non-empty source.
 */
export function isRepositoryAddRequest(value: unknown): value is RepositoryAddRequest {
  if (!isRecord(value)) return false
  if (!isRepositoryKind(value.type)) return false
  if (typeof value.source !== 'string') return false
  const source = value.source.trim()
  if (source === '' || source.includes('\0') || source.length > SOURCE_LIMIT) return false
  if (value.branch !== undefined) {
    if (typeof value.branch !== 'string' || value.branch.length > BRANCH_LIMIT) return false
  }
  if (value.slot !== undefined) {
    if (typeof value.slot !== 'string' || value.slot.length > SLOT_LIMIT) return false
  }
  return true
}

/**
 * Whether a value is one added-repository row from a successful bulk add.
 * @param value - parsed JSON value.
 * @returns true when the row carries its slot, type, source, branch, and directory.
 */
export function isAddedRepository(value: unknown): value is AddedRepository {
  if (!isRecord(value)) return false
  return typeof value.slot === 'string' && value.slot !== ''
    && isRepositoryKind(value.type)
    && typeof value.repository === 'string'
    && typeof value.branch === 'string'
    && typeof value.directory === 'string'
}
