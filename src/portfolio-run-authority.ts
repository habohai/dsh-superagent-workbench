/**
 * The durable Portfolio Controller run authority.
 *
 * One human-granted record in plugin data (`portfolio-run-authority.json`)
 * says which `(workspace, feature)` pairs the one persistent Portfolio
 * Controller Session may open on its own: either every feature of every known
 * Workspace, or a selected set of pairs. It is revocable and never expires.
 *
 * It is the second authorization source for a controller run start. The
 * controller's authority to start one run is the **union** of this scope and
 * the items of an authorized batch: either source may authorize the pair, and
 * a pair outside both is refused with a readable reason.
 *
 * Revoking only changes this record. A run that was already started keeps the
 * ordinary per-run grant the controller issued, so it continues to completion
 * exactly like a run started from a batch. Every run authorization goes through
 * the Portfolio Controller's `/workspace-dispatch` batch record (and, for the
 * controller's automatic path, this record's scope).
 *
 * State is written through the same serialized read-modify-write convention as
 * the other plugin files: one mutation at a time, a temporary file, then an
 * atomic rename.
 *
 * Open questions stay open on purpose. The spec leaves the human-only command
 * name, the scope selection UI, who may grant or revoke, the exact "ready"
 * predicate to reuse, and the union's finer precedence / de-duplication rules
 * undecided. This module only models the record and answers coverage; it does
 * not invent an entry point, a panel shape or a granter identity.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { portfolioShortId } from './portfolio-short-id.js'
import type { PortfolioShortIdWorkspace } from './portfolio-short-id.js'

/** One `(workspace, feature)` pair named by a selected run authority scope. */
export interface PortfolioRunAuthorityItem {
  /** Canonical Workspace root, as recorded by the granting entry point. */
  workspace: string
  /** Feature directory name under `.scratch/`. */
  feature: string
}

/**
 * What a run authority covers: every feature of every Workspace, or a chosen
 * set of `(workspace, feature)` pairs.
 */
export type PortfolioRunAuthorityScope =
  | { readonly kind: 'all' }
  | { readonly kind: 'selected'; readonly items: readonly PortfolioRunAuthorityItem[] }

/** Lifecycle state of the one run authority record. */
export type PortfolioRunAuthorityStatus = 'active' | 'revoked'

/** The one durable Portfolio Controller run authority. */
export interface PortfolioRunAuthorityRecord {
  /** Stable id of this grant. */
  id: string
  scope: PortfolioRunAuthorityScope
  /** Who granted it; the human identity is decided by the still-pending entry point. */
  grantedBy: string
  grantedAt: string
  updatedAt: string
  status: PortfolioRunAuthorityStatus
  /** Set only when a human revoked it; the record itself never expires. */
  revokedAt?: string
  revokedBy?: string
  revokeReason?: string
}

/** Entire plugin-owned run authority state file. */
export interface PortfolioRunAuthorityState {
  version: 1
  /** At most one record: a new grant replaces the previous one. */
  authority?: PortfolioRunAuthorityRecord
}

/** The undecided items the spec keeps open for a later ticket. */
export const PORTFOLIO_RUN_AUTHORITY_OPEN_DECISIONS = [
  'the human-only command name that grants or revokes the run authority',
  'the scope representation and its selection UI (whole Workspace vs per-feature)',
  'who may grant and revoke the run authority',
  'which "ready" predicate the controller reuses when it scans the scope',
  'the union\'s finer precedence / de-duplication rules when both sources name a pair',
] as const

/** Absolute path of this plugin's run authority file. */
export function portfolioRunAuthorityStatePath(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'portfolio-run-authority.json')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isItem(value: unknown): value is PortfolioRunAuthorityItem {
  return isRecord(value)
    && typeof value.workspace === 'string' && value.workspace.trim() !== ''
    && typeof value.feature === 'string' && value.feature.trim() !== ''
}

function isScope(value: unknown): value is PortfolioRunAuthorityScope {
  if (!isRecord(value)) return false
  if (value.kind === 'all') return true
  return value.kind === 'selected'
    && Array.isArray(value.items)
    && value.items.every(isItem)
}

/**
 * Validate and normalize one scope. The entry point decides how the human
 * selects it; this only rejects an empty or malformed scope.
 * @param scope - candidate scope.
 * @returns a normalized immutable scope.
 */
export function normalizePortfolioRunAuthorityScope(
  scope: PortfolioRunAuthorityScope,
): PortfolioRunAuthorityScope {
  if (!isScope(scope)) {
    throw new Error('A Portfolio Controller run authority scope must be "all" or a selected (workspace, feature) list.')
  }
  if (scope.kind === 'all') return { kind: 'all' }
  if (scope.items.length === 0) {
    throw new Error('A selected Portfolio Controller run authority scope needs at least one (workspace, feature) pair.')
  }
  return {
    kind: 'selected',
    items: scope.items.map(item => ({
      workspace: item.workspace.trim(),
      feature: item.feature.trim(),
    })),
  }
}

/** Input for creating the one run authority record. */
export interface GrantPortfolioRunAuthorityInput {
  scope: PortfolioRunAuthorityScope
  /** Who granted it; the human identity is decided by the pending entry point. */
  grantedBy: string
  /** Injectable clock for tests and deterministic callers. */
  now?: number
}

/**
 * Create one active, non-expiring run authority record (not yet stored).
 * There is deliberately no `expiresAt`: only an explicit revoke ends it.
 * @param input - granting identity and the chosen scope.
 * @returns the new record.
 */
export function createPortfolioRunAuthority(
  input: GrantPortfolioRunAuthorityInput,
): PortfolioRunAuthorityRecord {
  const grantedBy = typeof input.grantedBy === 'string' ? input.grantedBy.trim() : ''
  if (grantedBy === '') {
    throw new Error('A Portfolio Controller run authority needs a non-empty grantedBy.')
  }
  const at = new Date(input.now ?? Date.now()).toISOString()
  return {
    id: randomUUID(),
    scope: normalizePortfolioRunAuthorityScope(input.scope),
    grantedBy,
    grantedAt: at,
    updatedAt: at,
    status: 'active',
  }
}

/**
 * Grant (or replace) the one run authority record in a loaded state.
 * The model allows exactly one record, so a new grant replaces the previous
 * scope and status instead of accumulating grants.
 * @param state - state to update in place.
 * @param input - granting identity and scope.
 * @returns the stored record.
 */
export function grantPortfolioRunAuthority(
  state: PortfolioRunAuthorityState,
  input: GrantPortfolioRunAuthorityInput,
): PortfolioRunAuthorityRecord {
  const record = createPortfolioRunAuthority(input)
  state.authority = record
  return record
}

/** Input for revoking the one run authority record. */
export interface RevokePortfolioRunAuthorityInput {
  /** Who revoked it; the pending entry point decides the human identity. */
  revokedBy: string
  reason?: string
  /** Injectable clock for tests and deterministic callers. */
  now?: number
}

/**
 * Revoke the one run authority record. Revoking only stops the controller from
 * starting new runs; it never touches a run that is already running. A repeated
 * revoke is idempotent and keeps the first revoke time.
 * @param state - state to update in place.
 * @param input - revoking identity and optional reason.
 * @returns the revoked record, or undefined when no authority is recorded.
 */
export function revokePortfolioRunAuthority(
  state: PortfolioRunAuthorityState,
  input: RevokePortfolioRunAuthorityInput,
): PortfolioRunAuthorityRecord | undefined {
  const record = state.authority
  if (record === undefined) return undefined
  if (record.status === 'revoked') return record
  const at = new Date(input.now ?? Date.now()).toISOString()
  const revokedBy = typeof input.revokedBy === 'string' ? input.revokedBy.trim() : ''
  if (revokedBy === '') {
    throw new Error('Revoking the Portfolio Controller run authority needs a non-empty revokedBy.')
  }
  record.status = 'revoked'
  record.revokedAt = at
  record.revokedBy = revokedBy
  if (input.reason !== undefined && input.reason.trim() !== '') {
    record.revokeReason = input.reason.trim()
  }
  record.updatedAt = at
  return record
}

/** Input for the archive consequence on the one run authority record. */
export interface RemovePortfolioRunAuthorityScopeItemInput {
  /** Canonical Workspace root named by the selected scope. */
  workspace: string
  /** Feature directory name named by the selected scope. */
  feature: string
  /** Injectable clock for tests and deterministic callers. */
  now?: number
}

/**
 * Remove one `(workspace, feature)` pair from a selected run-authority scope.
 *
 * Archiving a feature calls this after the archive is durable. Only a
 * `selected` scope can name a pair: an `all` scope keeps covering every
 * feature and is never rewritten into a selected list. The record's `id`,
 * `grantedBy`, `grantedAt` and `status` stay exactly as they are; only the
 * selected items and `updatedAt` move. Removing the last pair leaves the
 * stored selected scope with an empty `items` list, so the record stays active
 * and an unarchive does not put the pair back: it has to be granted again.
 * @param state - state to update in place.
 * @param input - the pair to drop and an optional clock.
 * @returns true when a selected pair was removed; false when nothing changed.
 */
export function removePortfolioRunAuthorityScopeItem(
  state: PortfolioRunAuthorityState,
  input: RemovePortfolioRunAuthorityScopeItemInput,
): boolean {
  const record = state.authority
  if (record === undefined || record.scope.kind !== 'selected') return false
  const items = record.scope.items.filter(item => (
    item.workspace !== input.workspace || item.feature !== input.feature
  ))
  if (items.length === record.scope.items.length) return false
  record.scope = { kind: 'selected', items }
  record.updatedAt = new Date(input.now ?? Date.now()).toISOString()
  return true
}

/**
 * Whether an active run authority covers one pair.
 * Matching is exact on the canonical Workspace root recorded by the grant
 * entry point; an `all` scope covers every Workspace the controller can see.
 * @param authority - the recorded authority, when any.
 * @param workspace - canonical Workspace root being scheduled.
 * @param feature - feature directory name.
 * @returns true only for an active record that covers the pair.
 */
export function runAuthorityCovers(
  authority: PortfolioRunAuthorityRecord | undefined,
  workspace: string,
  feature: string,
): boolean {
  if (authority === undefined || authority.status !== 'active') return false
  if (authority.scope.kind === 'all') return true
  return authority.scope.items.some(item => item.workspace === workspace && item.feature === feature)
}

/**
 * Readable description of one scope, used in tool output and refusals.
 *
 * With the known Workspaces supplied, every pair uses the same
 * `{workspaceTitle}.{feature}` short id `/workspace-dispatch` accepts (see
 * `portfolio-short-id.ts` for the missing / duplicate title root fallback).
 * A caller that has no title listing keeps the `{root} {feature}` form so the
 * exact root stays addressable.
 * @param scope - authority scope.
 * @param workspaces - every known Workspace the caller has read, when available.
 * @returns a short human-readable line.
 */
export function describePortfolioRunAuthorityScope(
  scope: PortfolioRunAuthorityScope,
  workspaces?: readonly PortfolioShortIdWorkspace[],
): string {
  if (scope.kind === 'all') return 'all features of every known Workspace'
  if (scope.items.length === 0) return 'no feature'
  return scope.items
    .map(item => workspaces === undefined
      ? `${item.workspace} ${item.feature}`
      : portfolioShortId(item, workspaces))
    .join(', ')
}

/** Which authorization source allowed one controller run start. */
export type PortfolioRunAuthorizationBasis = 'authority' | 'batch' | 'authority+batch'

/** The controller may start this run. */
export interface PortfolioRunAuthorizationAllowed {
  allowed: true
  basis: PortfolioRunAuthorizationBasis
  /** The active authority that covers the pair, when this source matched. */
  authority?: PortfolioRunAuthorityRecord
}

/** The controller may not start this run. */
export interface PortfolioRunAuthorizationRefused {
  allowed: false
  /** Readable reason naming both authorization sources. */
  reason: string
}

/** Union result of the run authority and the batch authorization. */
export type PortfolioRunAuthorization =
  | PortfolioRunAuthorizationAllowed
  | PortfolioRunAuthorizationRefused

function authorityRefusal(
  authority: PortfolioRunAuthorityRecord | undefined,
  workspace: string,
  feature: string,
): string {
  if (authority === undefined) return 'no durable Portfolio Controller run authority is recorded'
  if (authority.status === 'revoked') {
    return `the recorded run authority was revoked${authority.revokedAt === undefined ? '' : ` at ${authority.revokedAt}`}`
  }
  return `the recorded run authority covers ${describePortfolioRunAuthorityScope(authority.scope)}, `
    + `not (${workspace}, ${feature})`
}

/**
 * Resolve the controller's authority to start one run as the union of the
 * durable run authority and the batch authorization. Either source suffices;
 * only a pair outside both is refused, with a reason naming both sources.
 * @param input - recorded authority, the pair, and whether a batch authorizes it.
 * @returns the union result.
 */
export function resolvePortfolioRunAuthorization(input: {
  authority?: PortfolioRunAuthorityRecord
  workspace: string
  feature: string
  batchAuthorized: boolean
}): PortfolioRunAuthorization {
  const covered = runAuthorityCovers(input.authority, input.workspace, input.feature)
  if (covered && input.batchAuthorized) {
    return {
      allowed: true,
      basis: 'authority+batch',
      ...(input.authority === undefined ? {} : { authority: input.authority }),
    }
  }
  if (covered) {
    return {
      allowed: true,
      basis: 'authority',
      ...(input.authority === undefined ? {} : { authority: input.authority }),
    }
  }
  if (input.batchAuthorized) return { allowed: true, basis: 'batch' }
  return {
    allowed: false,
    reason: `The Portfolio Controller may start (${input.workspace}, ${input.feature}) only inside its durable run `
      + 'authority or when an authorized batch names it, but '
      + `${authorityRefusal(input.authority, input.workspace, input.feature)} `
      + 'and no authorized batch names this pair.',
  }
}

function emptyState(): PortfolioRunAuthorityState {
  return { version: 1 }
}

function recordFrom(value: unknown): PortfolioRunAuthorityRecord | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)
    || typeof value.id !== 'string' || value.id === ''
    || typeof value.grantedBy !== 'string' || value.grantedBy === ''
    || typeof value.grantedAt !== 'string' || value.grantedAt === ''
    || typeof value.updatedAt !== 'string'
    || (value.status !== 'active' && value.status !== 'revoked')
    || !isScope(value.scope)
    || (value.revokedAt !== undefined && typeof value.revokedAt !== 'string')
    || (value.revokedBy !== undefined && typeof value.revokedBy !== 'string')
    || (value.revokeReason !== undefined && typeof value.revokeReason !== 'string')) {
    throw new Error(
      `superagent-workbench: run authority state at ${portfolioRunAuthorityStatePath()} has an unsupported shape`,
    )
  }
  return value as unknown as PortfolioRunAuthorityRecord
}

/**
 * Serialized, atomic read-modify-write access to the plugin's one run
 * authority record. Nothing is cached: the next controller call reads the
 * current file, so a grant or revoke survives a Host restart.
 */
export class PortfolioRunAuthorityStore {
  private tail = Promise.resolve()

  /** Read the state without creating the file. */
  async read(): Promise<PortfolioRunAuthorityState> {
    let raw
    try {
      raw = await readFile(portfolioRunAuthorityStatePath(), 'utf8')
    } catch (error) {
      if (error !== null && typeof error === 'object' && 'code' in error
        && (error as { code?: unknown }).code === 'ENOENT') {
        return emptyState()
      }
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      throw new Error(
        `superagent-workbench: run authority state at ${portfolioRunAuthorityStatePath()} is not valid JSON`,
      )
    }
    if (!isRecord(parsed) || parsed.version !== 1) {
      throw new Error(
        `superagent-workbench: run authority state at ${portfolioRunAuthorityStatePath()} has an unsupported shape`,
      )
    }
    const authority = recordFrom(parsed.authority)
    return authority === undefined ? emptyState() : { version: 1, authority }
  }

  /**
   * Run one state mutation exclusively and persist it when the callback
   * settles. A callback that throws leaves the file unchanged.
   */
  run<T>(mutate: (state: PortfolioRunAuthorityState) => Promise<T>): Promise<T> {
    const task = async () => {
      const state = await this.read()
      const result = await mutate(state)
      await this.write(state)
      return result
    }
    const next = this.tail.then(task, task)
    this.tail = next.then(() => undefined, () => undefined)
    return next
  }

  /** Write the state atomically. */
  private async write(state: PortfolioRunAuthorityState): Promise<void> {
    const target = portfolioRunAuthorityStatePath()
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
}
