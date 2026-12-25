/**
 * Human-only entry point for the durable Portfolio Controller run authority.
 *
 * The authority record itself lives in `portfolio-run-authority.ts`; this
 * module adds the one human command that grants or revokes it, plus the
 * read-only status / option queries the panel uses. The command is a normal
 * DSH Session command, not an Agent tool: only a human-facing UI dispatches it,
 * and every mutation is additionally checked against the Session log for the
 * matching `command/run` record whose source is `user`. A model path that
 * reaches these operations without such a human command record is refused with
 * `human-command-required`, so the controller cannot grant itself run
 * authority.
 *
 * The spec still leaves the final command name, the scope-selection UI and the
 * granter identity undecided. This module uses the provisional name
 * `/superagent-authority`, a provisional `grantedBy` of `human`, and a
 * per-(workspace, feature) checkbox UI in the panel; those are implementation
 * choices, not decisions recorded as settled. The open items stay listed in
 * `PORTFOLIO_RUN_AUTHORITY_OPEN_DECISIONS`.
 */

import { readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import { localizeHostText } from './host-i18n.js'
import { isFeatureArchiveDirectoryName, isFeatureArchived } from './feature-archive.js'
import { createFeatureStateOperations } from './feature-state.js'
import { classifyFeatureSchedulability } from './feature-schedulability.js'
import type { FeatureSchedulability } from './feature-schedulability.js'
import type {
  FeatureFlag,
  FeatureStage,
  FeatureState,
  FeatureStateCounts,
  FeatureStateOperations,
  FeatureStateTask,
} from './feature-state.js'
import { createTaskOperations } from './task-operations.js'
import type { TaskOperations } from './task-operations.js'
import {
  PORTFOLIO_RUN_AUTHORITY_OPEN_DECISIONS,
  PortfolioRunAuthorityStore,
  describePortfolioRunAuthorityScope,
  grantPortfolioRunAuthority,
  normalizePortfolioRunAuthorityScope,
  removePortfolioRunAuthorityScopeItem,
  revokePortfolioRunAuthority,
} from './portfolio-run-authority.js'
import type {
  PortfolioRunAuthorityItem,
  PortfolioRunAuthorityRecord,
  PortfolioRunAuthorityScope,
} from './portfolio-run-authority.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import type { PortfolioAutoScheduleState } from './portfolio-auto-schedule.js'
import type { PortfolioShortIdWorkspace } from './portfolio-short-id.js'
import type { WorkspaceVerifyVisibility } from './workspace-verify-config.js'

/**
 * Provisional human-only command name. The spec's command-name question is
 * still pending; this name is what this implementation happens to use.
 */
export const PORTFOLIO_AUTHORITY_COMMAND_NAME = 'superagent-authority'

/** Chinese text for the `superagent-authority` command description. */
export const PORTFOLIO_AUTHORITY_COMMAND_DESCRIPTION_ZH = "授予、撤销或读取人类授予的总控 run 权限：选择全部已知 Workspace 的 feature，或所选的 (workspace, feature) 对，或撤销已记录的那一份权限。grant 可带 \"mode\":\"union\" 把所列 pair 并入当前生效的 scope 而不是替换；revoke 可带所选 scope 只移除所列 pair。只有人能授予或撤销；总控和任何其它模型路径都不能给自己授予 run 权限。"

/**
 * Provisional granter label stored in the record. The "who may grant or
 * revoke" question is still pending, so this deliberately does not claim a
 * durable human identity.
 */
export const PORTFOLIO_AUTHORITY_HUMAN_GRANTER = 'human'

/** Actions accepted by the `/superagent-authority` command. */
export const PORTFOLIO_AUTHORITY_ACTIONS = ['status', 'options', 'grant', 'revoke'] as const

/** One action of the authority command. */
export type PortfolioAuthorityAction = typeof PORTFOLIO_AUTHORITY_ACTIONS[number]

/**
 * How one `grant` treats the scope of the recorded authority:
 * - `replace` (the default) makes the requested scope the whole scope;
 * - `union` adds the requested pairs to the active recorded scope, keeps
 *   every existing pair, and leaves an `all` scope as `all`.
 */
export type PortfolioAuthorityGrantMode = 'replace' | 'union'

/** Validated JSON request accepted by the command. */
export interface PortfolioAuthorityCommandRequest {
  action: PortfolioAuthorityAction
  /**
   * `grant`: the requested scope (replacement, or the pairs to add with
   * `mode: 'union'`). `revoke`: when present, a `selected` scope naming the
   * pairs to remove; when absent the whole recorded authority is revoked.
   */
  scope?: PortfolioRunAuthorityScope
  reason?: string
  /** Optional `grant` only: omitted means `replace`. */
  mode?: PortfolioAuthorityGrantMode
}

/** Machine-readable refusal codes of the human-only entry point. */
export type PortfolioAuthorityErrorCode = 'invalid-request' | 'human-command-required'

/** Refusal raised by the authority command / operations. */
export class PortfolioAuthorityError extends Error {
  constructor(
    readonly code: PortfolioAuthorityErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'PortfolioAuthorityError'
  }
}

/** Read-only status of the one authority record. */
export interface PortfolioAuthorityStatusResult {
  authority?: PortfolioRunAuthorityRecord
  /** The spec's still-undecided items, verbatim. */
  openDecisions: string[]
  /** The Host auto-scheduler's readable wake state, when a scheduler is wired. */
  autoSchedule?: PortfolioAutoScheduleState
  /**
   * The known Workspaces (root + display title). The console uses these to
   * render the same `{workspaceTitle}.{feature}` short id `/workspace-dispatch`
   * names. Additive; an older Host omits it and the console falls back to roots.
   */
  workspaces?: PortfolioShortIdWorkspace[]
  message: string
}

/**
 * One feature option carrying the feature-state projection.
 *
 * The projected fields are copied from `FeatureState` exactly as
 * `feature-state.ts` derives them; nothing is recomputed from tickets here.
 * Every known Workspace is projected through the same read-only derivation,
 * including Workspaces this Session is not bound to (`crossWorkspace`), so a
 * non-bound Workspace never falls back to a misleading `empty` just because
 * of the calling Session's binding.
 *
 * `degraded` is only present when that feature's projection really could not
 * be computed (the feature directory vanished, a ticket was unreadable, or no
 * calling Agent was available). Such an option keeps the readable fallback
 * `stage: 'empty'` so one broken feature never fails the whole list.
 */
export interface PortfolioAuthorityFeatureOption {
  /** Feature directory name under `.scratch/`. */
  name: string
  /** Whether `.scratch/<name>/spec.md` exists, from the projection. */
  hasSpec: boolean
  /** Derived feature stage, the same value `superagent_status` returns. */
  stage: FeatureStage
  /** Independent flags of the projection, in the projection's fixed order. */
  flags: FeatureFlag[]
  /** Ticket counts of the projection. */
  counts: FeatureStateCounts
  /**
   * The feature's tickets with their derived stages and wait conditions, from
   * the same projection. Additive and absent on a degraded / older response;
   * the panel's ticket board uses it and never re-derives a stage.
   */
  tasks?: FeatureStateTask[]
  /** Readable reason when the projection could not be computed; `stage` is then `empty`. */
  degraded?: string
  /**
   * The one shared schedulability verdict of this feature. Absent only for a
   * degraded projection and for an older Host response; the panel then shows
   * the state badges alone instead of guessing a reason.
   */
  schedulability?: FeatureSchedulability
}

/**
 * One Workspace and its known feature directories, offered to the panel.
 *
 * `features` is the original sorted name list and keeps its shape for older
 * consumers. `featureStates` is the additive, index-aligned projection list:
 * one `{ name, hasSpec, stage, flags, counts }` option per name.
 */
export interface PortfolioAuthorityWorkspaceOption {
  root: string
  title: string
  /** Backwards-compatible sorted feature directory names (archived features skipped). */
  features: string[]
  /** The feature-state projection of each name in `features`, in the same order. */
  featureStates: PortfolioAuthorityFeatureOption[]
  /**
   * Read-only archived list of this Workspace: archived features are skipped
   * from `features` and `featureStates` like every full read, and appear only
   * here as their full feature-state projection (with the `archived` flag).
   * This is the Domain Lead panel's data source for its archived group.
   */
  archived: FeatureState[]
  /**
   * Whether this Workspace has any verification configured (Workspace file or
   * profile fallback), with the Domain Lead reminder when it has none. Same
   * read as the Workspace feature-state projection exposes; additive, absent
   * on an older Host response.
   */
  verify?: WorkspaceVerifyVisibility
}

/** Read-only scope options the panel renders as checkboxes. */
export interface PortfolioAuthorityOptionsResult {
  workspaces: PortfolioAuthorityWorkspaceOption[]
  message: string
}

/** Successful grant. */
export interface PortfolioAuthorityGrantResult {
  status: 'granted'
  authority: PortfolioRunAuthorityRecord
  /** The known Workspaces (root + display title), same shape as status. */
  workspaces?: PortfolioShortIdWorkspace[]
  message: string
}

/**
 * Outcome of a revoke.
 *
 * - `revoked`: the whole record is revoked, including when removing the last
 *   selected pair emptied the selected scope.
 * - `removed`: the named pairs were removed from a selected scope that still
 *   keeps other pairs; the record stays active.
 * - `none`: nothing was recorded, or the request matched no selected pair.
 */
export interface PortfolioAuthorityRevokeResult {
  status: 'revoked' | 'removed' | 'none'
  authority?: PortfolioRunAuthorityRecord
  message: string
}

/** The human-only entry point shared by the command and the panel command. */
export interface PortfolioRunAuthorityOperations {
  /** Read the one record and the spec's open items (read-only). */
  status(input?: { signal?: AbortSignal }): Promise<PortfolioAuthorityStatusResult>
  /**
   * List the Workspaces and feature options the panel may offer.
   *
   * `agent` is the calling Session: with one, every known Workspace is
   * projected through the read-only cross-Workspace path, so a Workspace this
   * Session is not bound to still gets its real projection (the same
   * derivation `superagent_status` returns there) rather than a misleading
   * `empty`. Without one every feature degrades to `stage: 'empty'` with a
   * readable `degraded` reason.
   *
   * `workspaceRoot`, when given, narrows the listing to that one exact known
   * Workspace root. The panel's Domain Lead read uses it so only its own
   * Workspace's feature options are computed and returned; the scheduler and
   * the human command omit it and keep the full listing.
   */
  options(input?: {
    signal?: AbortSignal
    agent?: Agent
    workspaceRoot?: string
  }): Promise<PortfolioAuthorityOptionsResult>
  /**
   * Grant or replace the one record after a human command.
   *
   * With `mode: 'union'` the requested pairs are added to the active recorded
   * scope instead of replacing it. An `all` scope (recorded or requested)
   * always stays `all`; a pair already in the scope is a no-op. A revoked
   * record is not unioned with: the fresh grant starts from the requested
   * scope so a human's old revoke is never silently revived.
   */
  grant(input: {
    agent: Agent
    commandId: string
    scope: PortfolioRunAuthorityScope
    mode?: PortfolioAuthorityGrantMode
    signal?: AbortSignal
  }): Promise<PortfolioAuthorityGrantResult>
  /**
   * Revoke after a human command; only new starts are blocked.
   *
   * With `scope` (a `selected` list) only those pairs are removed from the
   * recorded selected scope; removing the last pair revokes the whole record.
   * A pair not in the scope is a no-op. Without `scope` the whole record is
   * revoked as before.
   */
  revoke(input: {
    agent: Agent
    commandId: string
    scope?: PortfolioRunAuthorityScope
    reason?: string
    signal?: AbortSignal
  }): Promise<PortfolioAuthorityRevokeResult>
}

function signalOption(signal: AbortSignal | undefined): { signal?: AbortSignal } {
  return signal === undefined ? {} : { signal }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isAction(value: unknown): value is PortfolioAuthorityAction {
  return typeof value === 'string' && (PORTFOLIO_AUTHORITY_ACTIONS as readonly string[]).includes(value)
}

/**
 * Validate the command's narrow JSON grammar before any operation runs.
 * @param rawInput - text after the command name.
 * @returns the validated request.
 */
export function parsePortfolioAuthorityCommandInput(
  rawInput: string,
): PortfolioAuthorityCommandRequest {
  const text = typeof rawInput === 'string' ? rawInput.trim() : ''
  if (text === '') {
    throw new PortfolioAuthorityError(
      'invalid-request',
      'Expected a JSON run-authority request after the command.',
    )
  }
  let parsed
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    throw new PortfolioAuthorityError('invalid-request', 'Run-authority command input must be valid JSON.')
  }
  if (!isRecord(parsed)) {
    throw new PortfolioAuthorityError('invalid-request', 'Run-authority command input must be a JSON object.')
  }
  const allowed = new Set(['action', 'scope', 'reason', 'mode'])
  for (const key of Object.keys(parsed)) {
    if (!allowed.has(key)) {
      throw new PortfolioAuthorityError(
        'invalid-request',
        `Unsupported run-authority command field ${JSON.stringify(key)}.`,
      )
    }
  }
  if (!isAction(parsed.action)) {
    throw new PortfolioAuthorityError(
      'invalid-request',
      `Unsupported run-authority action ${JSON.stringify(parsed.action)}.`,
    )
  }
  const action = parsed.action
  const scope = parsed.scope
  const reason = parsed.reason
  const mode = parsed.mode
  if (reason !== undefined
    && (typeof reason !== 'string' || reason.length > 2000)) {
    throw new PortfolioAuthorityError('invalid-request', 'reason must be a string of at most 2000 characters.')
  }
  if (reason !== undefined && action !== 'revoke') {
    throw new PortfolioAuthorityError('invalid-request', `reason is only supported for revoke, not ${action}.`)
  }
  if (mode !== undefined && mode !== 'replace' && mode !== 'union') {
    throw new PortfolioAuthorityError('invalid-request', 'mode must be "replace" or "union".')
  }
  if (mode !== undefined && action !== 'grant') {
    throw new PortfolioAuthorityError('invalid-request', `mode is only supported for grant, not ${action}.`)
  }
  if (action === 'grant') {
    if (scope === undefined) {
      throw new PortfolioAuthorityError('invalid-request', 'scope is required for grant.')
    }
    let normalized
    try {
      normalized = normalizePortfolioRunAuthorityScope(scope as PortfolioRunAuthorityScope)
    } catch (error) {
      throw new PortfolioAuthorityError('invalid-request', errorText(error))
    }
    return {
      action,
      scope: normalized,
      ...(mode === undefined ? {} : { mode }),
    }
  }
  if (scope !== undefined) {
    if (action !== 'revoke') {
      throw new PortfolioAuthorityError('invalid-request', `scope is only supported for grant or revoke, not ${action}.`)
    }
    // A revoke scope is the list of selected pairs to remove; the whole record
    // is revoked only when no scope is named.
    let normalized
    try {
      normalized = normalizePortfolioRunAuthorityScope(scope as PortfolioRunAuthorityScope)
    } catch (error) {
      throw new PortfolioAuthorityError('invalid-request', errorText(error))
    }
    if (normalized.kind !== 'selected') {
      throw new PortfolioAuthorityError(
        'invalid-request',
        'A revoke scope must be a selected list of (workspace, feature) pairs to remove.',
      )
    }
    return {
      action,
      scope: normalized,
      ...(reason === undefined || reason.trim() === '' ? {} : { reason: reason.trim() }),
    }
  }
  if (action === 'revoke' && reason !== undefined && reason.trim() !== '') {
    return { action, reason: reason.trim() }
  }
  return { action }
}

function isNotFound(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
}

/**
 * Known feature directories of one Workspace, read from `.scratch/`.
 * The ready predicate is a pending spec item, so this only lists directories;
 * it does not decide which feature is ready or validate that it has tickets.
 * @param root - canonical Workspace root.
 * @returns sorted feature directory names.
 */
async function listAuthorityFeatureDirectories(root: string): Promise<string[]> {
  let entries
  try {
    entries = await readdir(join(root, '.scratch'), { withFileTypes: true })
  } catch (error) {
    if (isNotFound(error)) return []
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
 * The readable fallback for a feature whose projection cannot be computed.
 * @param name - feature directory name.
 * @param reason - readable degradation reason.
 * @returns a feature option with an empty stage and zero counts.
 */
function degradedAuthorityFeatureOption(name: string, reason: string): PortfolioAuthorityFeatureOption {
  return {
    name,
    hasSpec: false,
    stage: 'empty',
    flags: [],
    counts: { total: 0, done: 0, blocked: 0, ready: 0 },
    degraded: reason,
  }
}

/**
 * The archive-only fallback when that feature's projection cannot be computed
 * (no calling Agent, or an unreadable ticket). The marker existence still
 * determines archive state, so the feature stays on the archived list with
 * the `archived` flag rather than returning to the active options.
 * @param feature - feature directory name.
 * @returns a minimal archived feature-state projection.
 */
function archivedAuthorityFeatureState(feature: string): FeatureState {
  return {
    feature,
    hasSpec: false,
    stage: 'empty',
    flags: ['archived'],
    counts: { total: 0, done: 0, blocked: 0, ready: 0 },
    // The marker already decides archive state, so the verdict is exact even
    // when the rest of the projection could not be computed.
    schedulability: classifyFeatureSchedulability({
      feature,
      hasSpec: false,
      archived: true,
      needsRun: false,
      ticketCount: 0,
    }),
  }
}

/**
 * Project one feature option from the shared `feature-state.ts` projection.
 *
 * The projection entry point is the same one `superagent_status` calls, so
 * `stage` (and `hasSpec` / `flags` / `counts`) cannot diverge. `options`
 * spans every known Workspace, so the read is explicit and cross-Workspace:
 * `crossWorkspace: true` makes feature-state read the tickets through the
 * read-only `TaskOperations.listForProjection` path instead of requiring
 * this Session to be bound to the named Workspace. It is still the same
 * derivation, and it never writes. A failure for this one feature is caught
 * and becomes the readable `stage: 'empty'` degradation; it never fails the
 * whole `options` call. Cancellation is not a degradation and is rethrown.
 * @param states - the shared feature-state operations.
 * @param agent - the Session calling the options query.
 * @param workspace - canonical Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @param signal - abort signal of the options query.
 * @returns the projected feature option.
 */
async function projectAuthorityFeature(
  states: FeatureStateOperations,
  agent: Agent,
  workspace: string,
  feature: string,
  signal: AbortSignal | undefined,
): Promise<PortfolioAuthorityFeatureOption> {
  try {
    const state = await states.feature({
      agent,
      workspace,
      feature,
      crossWorkspace: true,
      ...(signal === undefined ? {} : { signal }),
    })
    // Every field comes from the projection; `name` is its `feature` field.
    // No ticket, review, run or repair fact is recomputed in this module.
    return {
      name: state.feature,
      hasSpec: state.hasSpec,
      stage: state.stage,
      flags: state.flags,
      counts: state.counts,
      ...(state.tasks === undefined ? {} : { tasks: state.tasks }),
      schedulability: state.schedulability,
    }
  } catch (error) {
    signal?.throwIfAborted()
    return degradedAuthorityFeatureOption(
      feature,
      `The feature-state projection could not be computed: ${errorText(error)}`,
    )
  }
}

/**
 * Require the exact human command record that dispatches one mutation.
 *
 * A DSH `command/run` record is written only by the human command registry
 * before the handler runs, and `source.kind` is `user` for every UI-issued
 * command. A model-facing tool call cannot produce it, so an operation reached
 * without this record is refused instead of granting run authority.
 * @param ctx - Host context with the Session query service.
 * @param agent - Session that owns the command invocation.
 * @param commandId - pairing id of the command invocation being served.
 */
async function assertHumanAuthorityCommand(
  ctx: Context,
  agent: Agent,
  commandId: string,
): Promise<void> {
  const id = typeof commandId === 'string' ? commandId.trim() : ''
  if (id === '') {
    throw new PortfolioAuthorityError(
      'human-command-required',
      'Granting or revoking the Portfolio Controller run authority requires a human-issued '
        + `/${PORTFOLIO_AUTHORITY_COMMAND_NAME} command. The model cannot grant itself run authority.`,
    )
  }
  let snapshot
  try {
    snapshot = await ctx.sessionQuery.readSession(agent.id)
  } catch (error) {
    throw new PortfolioAuthorityError(
      'human-command-required',
      'Granting or revoking the Portfolio Controller run authority requires a human-issued '
        + `/${PORTFOLIO_AUTHORITY_COMMAND_NAME} command in this Session; the command could not be verified: `
        + errorText(error),
    )
  }
  const found = snapshot.events.some((event) => {
    if (event.type !== 'command/run') return false
    const data = event.data as {
      commandId?: unknown
      name?: unknown
      source?: { kind?: unknown }
    }
    return data.commandId === id
      && data.name === PORTFOLIO_AUTHORITY_COMMAND_NAME
      && data.source?.kind === 'user'
  })
  if (!found) {
    throw new PortfolioAuthorityError(
      'human-command-required',
      'Granting or revoking the Portfolio Controller run authority requires a human-issued '
        + `/${PORTFOLIO_AUTHORITY_COMMAND_NAME} command in this Session. The model cannot grant itself run authority.`,
    )
  }
}

/**
 * Canonicalize the selected Workspace roots against the roots the scheduler
 * sees. The panel options already carry canonical roots, but a command can
 * repeat one with a trailing slash, through a symlink, or as a relative path;
 * storing that string verbatim would make the scheduler's exact-root lookup
 * skip the granted pair as `workspace-not-found`. A root that is not one of the
 * known Workspace roots is refused instead of being stored permanently
 * unmatched.
 * @param scope - normalized grant scope.
 * @param workspace - Workspace operations used for the known-root listing.
 * @param signal - abort signal of the grant command.
 * @returns the scope with each selected root replaced by its canonical root.
 */
async function canonicalizeSelectedScopeRoots(
  scope: PortfolioRunAuthorityScope,
  workspace: Pick<WorkspaceOperations, 'list'>,
  signal: AbortSignal | undefined,
): Promise<PortfolioRunAuthorityScope> {
  if (scope.kind !== 'selected') return scope
  const listing = await workspace.list()
  signal?.throwIfAborted()
  const knownRoots = new Set(listing.workspaces.map(entry => entry.root))
  const items: PortfolioRunAuthorityItem[] = []
  for (const item of scope.items) {
    let canonical: string
    try {
      canonical = await realpath(item.workspace)
    } catch (error) {
      throw new PortfolioAuthorityError(
        'invalid-request',
        `Selected Workspace root ${JSON.stringify(item.workspace)} is not a known Superagent Workspace: `
          + `${isNotFound(error) ? 'the path does not exist' : errorText(error)}.`,
      )
    }
    if (!knownRoots.has(canonical)) {
      throw new PortfolioAuthorityError(
        'invalid-request',
        `Selected Workspace root ${JSON.stringify(item.workspace)} resolves to ${JSON.stringify(canonical)}, `
          + 'which is not a Superagent Workspace known to this plugin.',
      )
    }
    items.push({ workspace: canonical, feature: item.feature })
    signal?.throwIfAborted()
  }
  return { kind: 'selected', items }
}

function sameAuthorityItem(left: PortfolioRunAuthorityItem, right: PortfolioRunAuthorityItem): boolean {
  return left.workspace === right.workspace && left.feature === right.feature
}

/**
 * Union one requested grant scope into the scope of the recorded active
 * authority. `all` on either side stays `all`; selected pairs keep the
 * recorded order and the requested pairs that are not already named are
 * appended, so granting an already-covered pair is idempotent and never drops
 * another pair.
 * @param recorded - scope of the active recorded authority.
 * @param requested - normalized scope of this union grant.
 * @returns the union scope; neither input is modified.
 */
export function unionPortfolioRunAuthorityScope(
  recorded: PortfolioRunAuthorityScope,
  requested: PortfolioRunAuthorityScope,
): PortfolioRunAuthorityScope {
  if (recorded.kind === 'all' || requested.kind === 'all') return { kind: 'all' }
  const items: PortfolioRunAuthorityItem[] = recorded.items.map(item => ({
    workspace: item.workspace,
    feature: item.feature,
  }))
  for (const item of requested.items) {
    if (!items.some(existing => sameAuthorityItem(existing, item))) {
      items.push({ workspace: item.workspace, feature: item.feature })
    }
  }
  return { kind: 'selected', items }
}

/** Whether two normalized scopes name the same pairs (order-insensitive for selected). */
function sameAuthorityScope(
  left: PortfolioRunAuthorityScope,
  right: PortfolioRunAuthorityScope,
): boolean {
  if (left.kind === 'all' || right.kind === 'all') return left.kind === right.kind
  if (left.items.length !== right.items.length) return false
  return left.items.every(item => right.items.some(other => sameAuthorityItem(item, other)))
}

/**
 * Drop one archived feature's `(workspace, feature)` pair from a selected
 * run-authority scope.
 *
 * This is the archive path's consequence, not a grant / revoke entry point:
 * `WorkspaceOperations.archiveFeature` calls it after the feature is durably
 * archived (the archive itself is already a Domain Lead action), so it takes
 * no human command record. The existence check and the removal both happen
 * inside the serialized `store.run` callback, so a grant or revoke queued
 * before or after it can never be overwritten by a stale pre-read. A
 * `selected` scope loses only that pair and keeps the record's id / grantedBy
 * / grantedAt / status untouched; an `all` scope is not rewritten, and neither
 * is a missing record or a record that does not name this pair (the callback
 * aborts before the store persists anything). A revoked selected record that
 * still names the pair loses it but stays revoked with its revocation fields
 * intact. Removing the last pair leaves a selected scope with an empty items
 * list and an active record, and an unarchive never adds the pair back: the
 * human has to grant it again.
 * @param store - the shared run-authority store (an isolated store only for a
 * standalone caller that has no shared registration).
 * @param workspace - canonical Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @returns true only when a selected pair was removed.
 */
export async function removeArchivedFeatureFromPortfolioRunAuthority(
  store: Pick<PortfolioRunAuthorityStore, 'run'> | undefined,
  workspace: string,
  feature: string,
): Promise<boolean> {
  const targetStore = store ?? new PortfolioRunAuthorityStore()
  try {
    return await targetStore.run(async (state) => {
      if (!removePortfolioRunAuthorityScopeItem(state, { workspace, feature })) {
        // `PortfolioRunAuthorityStore.run` leaves the file unchanged when the
        // callback throws. Reuse that contract so a no-op archive neither
        // creates the authority file nor rewrites an unrelated record.
        throw NOTHING_TO_REMOVE
      }
      return true
    })
  } catch (error) {
    if (error === NOTHING_TO_REMOVE) return false
    throw error
  }
}

/** Private sentinel: abort one serialized mutation without persisting it. */
const NOTHING_TO_REMOVE = Symbol('portfolio-run-authority-nothing-to-remove')

/**
 * The minimal Workspace list the short-id formatter needs: every known root
 * and its display title. One place so status / grant results and their
 * readable messages cannot disagree.
 */
async function knownShortIdWorkspaces(
  workspace: Pick<WorkspaceOperations, 'list'>,
): Promise<PortfolioShortIdWorkspace[]> {
  const listing = await workspace.list()
  return listing.workspaces.map(summary => ({ root: summary.root, title: summary.title }))
}

function statusMessage(
  authority: PortfolioRunAuthorityRecord | undefined,
  workspaces: readonly PortfolioShortIdWorkspace[] | undefined,
): string {
  if (authority === undefined) {
    return 'No Portfolio Controller run authority is recorded. A human can grant it through the '
      + `/${PORTFOLIO_AUTHORITY_COMMAND_NAME} command or the panel; the controller itself can only read it.`
  }
  const revoked = authority.status === 'revoked'
  return `Portfolio Controller run authority ${authority.id} is ${authority.status}`
    + `${revoked && authority.revokedAt !== undefined ? ` at ${authority.revokedAt}` : ''}, `
    + `granted by ${authority.grantedBy} at ${authority.grantedAt}, covering `
    + `${describePortfolioRunAuthorityScope(authority.scope, workspaces)}; it never expires.`
    + (revoked
      ? ' Revoking it only stops new runs; runs that already started keep running to completion.'
      : ' Inside this scope the controller may start a run without a per-run human command, according to the '
        + 'union with the authorized batch items. While the controller is idle the Host sweeps this scope for '
        + 'ready features with no active run and wakes it to schedule them automatically.')
}

/**
 * Create the human-only run-authority entry operations.
 * @param ctx - Host context with the Session query service.
 * @param deps - Workspace read access and the shared authority store.
 * @returns operations used by the command and the panel entry.
 */
export function createPortfolioRunAuthorityOperations(
  ctx: Context,
  deps: {
    workspace: Pick<WorkspaceOperations, 'list'>
    store?: PortfolioRunAuthorityStore
    /** Read the Host auto-scheduler's readable wake state for the status read. */
    autoSchedule?: () => PortfolioAutoScheduleState | undefined
    /**
     * The feature-state projection `options` consumes. When omitted it is
     * built from `tasks`, so the options stage is the same derivation
     * `superagent_status` uses rather than a private second implementation.
     */
    states?: FeatureStateOperations
    /**
     * Ticket reader for the default projection. Defaults to this plugin's
     * TaskOperations over the shared Workspace operations (the same reader
     * `superagent_status` calls through). `listForProjection` is the
     * read-only cross-Workspace ticket read `options` uses.
     */
    tasks?: Pick<TaskOperations, 'list'> & Partial<Pick<TaskOperations, 'listForProjection'>>
  },
): PortfolioRunAuthorityOperations {
  const store = deps.store ?? new PortfolioRunAuthorityStore()
  const workspace = deps.workspace

  // Built lazily (only `options` projects features) and only when an Agent is
  // available: the projection needs the calling Session for the ticket read.
  let states: FeatureStateOperations | undefined
  function featureStateOperations(): FeatureStateOperations {
    if (states === undefined) {
      states = deps.states ?? createFeatureStateOperations(ctx, {
        // The registered Workspace operations object is complete; the deps type
        // narrows it to `list` so the authority tests can pass a listing stub.
        tasks: deps.tasks ?? createTaskOperations(ctx, deps.workspace as unknown as WorkspaceOperations),
      })
    }
    return states
  }

  /**
   * Remove only the named selected pairs from the recorded scope.
   *
   * A pair that is not named by the recorded selected scope is a no-op (also
   * when the record is revoked, missing or `all`, where no single pair can be
   * removed). Removing the last selected pair revokes the whole record,
   * exactly like the record-wide revoke.
   */
  async function revokeSelectedScope(
    scope: PortfolioRunAuthorityScope,
    reason: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<PortfolioAuthorityRevokeResult> {
    let requested
    try {
      requested = normalizePortfolioRunAuthorityScope(scope)
    } catch (error) {
      throw new PortfolioAuthorityError('invalid-request', errorText(error))
    }
    if (requested.kind !== 'selected') {
      throw new PortfolioAuthorityError(
        'invalid-request',
        'A revoke scope must be a selected list of (workspace, feature) pairs to remove.',
      )
    }
    let canonical
    try {
      canonical = await canonicalizeSelectedScopeRoots(requested, workspace, signal)
    } catch (error) {
      if (error instanceof PortfolioAuthorityError && error.code === 'invalid-request') {
        // A root this plugin does not know cannot be part of a recorded scope
        // either: removing it is a no-op, not an error.
        return {
          status: 'none',
          message: 'That Workspace root is not a known Superagent Workspace; no recorded scope was changed.',
        }
      }
      throw error
    }
    signal?.throwIfAborted()
    if (canonical.kind !== 'selected') {
      throw new PortfolioAuthorityError(
        'invalid-request',
        'A revoke scope must be a selected list of (workspace, feature) pairs to remove.',
      )
    }
    const removing = new Set(canonical.items.map(item => `${item.workspace}\u0000${item.feature}`))
    return await store.run<PortfolioAuthorityRevokeResult>(async (state) => {
      const current = state.authority
      if (current === undefined) {
        return {
          status: 'none',
          message: 'No Portfolio Controller run authority is recorded, so there is no pair to remove.',
        }
      }
      if (current.status !== 'active') {
        return {
          status: 'none',
          authority: current,
          message: 'The recorded Portfolio Controller run authority is already revoked; no pair was removed.',
        }
      }
      if (current.scope.kind !== 'selected') {
        return {
          status: 'none',
          authority: current,
          message: 'The recorded Portfolio Controller run authority covers all features; '
            + 'there is no selected pair to remove.',
        }
      }
      const remaining = current.scope.items.filter(item => !removing.has(`${item.workspace}\u0000${item.feature}`))
      if (remaining.length === current.scope.items.length) {
        return {
          status: 'none',
          authority: current,
          message: 'The recorded selected scope does not include that (workspace, feature) pair; nothing changed.',
        }
      }
      if (remaining.length === 0) {
        const record = revokePortfolioRunAuthority(state, {
          revokedBy: PORTFOLIO_AUTHORITY_HUMAN_GRANTER,
          ...(reason === undefined ? {} : { reason }),
        })
        return {
          status: 'revoked',
          ...(record === undefined ? {} : { authority: record }),
          message: 'Removed the last selected pair, so the Portfolio Controller run authority is revoked. '
            + 'New runs in its scope are refused; runs that already started keep running to completion.',
        }
      }
      current.scope = { kind: 'selected', items: remaining }
      current.updatedAt = new Date().toISOString()
      return {
        status: 'removed',
        authority: current,
        message: 'Removed the (workspace, feature) pair from the selected scope; the Portfolio Controller run authority '
          + `stays active and covers ${describePortfolioRunAuthorityScope(current.scope)}.`,
      }
    })
  }

  return {
    async status(input = {}) {
      input.signal?.throwIfAborted()
      const state = await store.read()
      const workspaces = await knownShortIdWorkspaces(workspace)
      input.signal?.throwIfAborted()
      const autoSchedule = deps.autoSchedule?.()
      return {
        ...(state.authority === undefined ? {} : { authority: state.authority }),
        openDecisions: [...PORTFOLIO_RUN_AUTHORITY_OPEN_DECISIONS],
        ...(autoSchedule === undefined ? {} : { autoSchedule }),
        workspaces,
        message: statusMessage(state.authority, workspaces)
          + (autoSchedule?.awaitingStart === true ? ` Automatic scheduling: ${autoSchedule.message}` : ''),
      }
    },

    async options(input = {}) {
      input.signal?.throwIfAborted()
      const listing = await workspace.list()
      const summaries = input.workspaceRoot === undefined
        ? listing.workspaces
        : listing.workspaces.filter(summary => summary.root === input.workspaceRoot)
      const workspaces: PortfolioAuthorityWorkspaceOption[] = []
      for (const summary of summaries) {
        input.signal?.throwIfAborted()
        const names = await listAuthorityFeatureDirectories(summary.root)
        // Only build the projection when there is a calling Agent (the
        // command always passes one); otherwise every feature keeps the
        // readable fallback. With one, every Workspace is projected through
        // the read-only cross-Workspace path, not only the bound one.
        const states = input.agent === undefined ? undefined : featureStateOperations()
        const features: string[] = []
        const featureStates: PortfolioAuthorityFeatureOption[] = []
        const archived: FeatureState[] = []
        for (const feature of names) {
          input.signal?.throwIfAborted()
          // Full read: an archived feature never becomes a run-authority
          // scope option. It is still read back in the separate archived list.
          if (await isFeatureArchived(summary.root, feature)) {
            let state: FeatureState
            if (states === undefined || input.agent === undefined) {
              state = archivedAuthorityFeatureState(feature)
            } else {
              try {
                state = await states.feature({
                  agent: input.agent,
                  workspace: summary.root,
                  feature,
                  crossWorkspace: true,
                  ...(input.signal === undefined ? {} : { signal: input.signal }),
                })
              } catch {
                input.signal?.throwIfAborted()
                state = archivedAuthorityFeatureState(feature)
              }
            }
            archived.push(state)
            continue
          }
          features.push(feature)
          featureStates.push(states === undefined || input.agent === undefined
            ? degradedAuthorityFeatureOption(
              feature,
              'The feature-state projection could not be computed: no calling Agent was provided.',
            )
            : await projectAuthorityFeature(states, input.agent, summary.root, feature, input.signal))
        }
        workspaces.push({
          root: summary.root,
          title: summary.title,
          features,
          featureStates,
          archived,
          verify: await featureStateOperations().verify({ workspace: summary.root }),
        })
      }
      return {
        workspaces,
        message: workspaces.length === 0
          ? 'No Superagent Workspace is known to this plugin.'
          : `${workspaces.length} Workspace(s) and their feature directories are available as run-authority scope options.`,
      }
    },

    async grant(input) {
      input.signal?.throwIfAborted()
      let scope
      try {
        scope = normalizePortfolioRunAuthorityScope(input.scope)
      } catch (error) {
        throw new PortfolioAuthorityError('invalid-request', errorText(error))
      }
      await assertHumanAuthorityCommand(ctx, input.agent, input.commandId)
      input.signal?.throwIfAborted()
      let canonicalScope = scope
      if (scope.kind === 'selected') {
        try {
          canonicalScope = await canonicalizeSelectedScopeRoots(scope, workspace, input.signal)
        } catch (error) {
          if (error instanceof PortfolioAuthorityError) throw error
          throw new PortfolioAuthorityError('invalid-request', errorText(error))
        }
      }
      input.signal?.throwIfAborted()
      const mode = input.mode ?? 'replace'
      const record = await store.run(async (state) => {
        const recorded = state.authority
        // A union only adds to the authority that is still active. A revoked
        // record is a closed decision, so a union grant after it starts a new
        // record from the requested pairs and never revives an old revoked pair.
        if (mode === 'union' && recorded !== undefined && recorded.status === 'active') {
          const merged = unionPortfolioRunAuthorityScope(recorded.scope, canonicalScope)
          // A pair already covered (or an `all` scope) changes nothing: keep
          // the record, its id and its updatedAt as they are.
          if (sameAuthorityScope(recorded.scope, merged)) return recorded
          recorded.scope = merged
          recorded.updatedAt = new Date().toISOString()
          return recorded
        }
        return grantPortfolioRunAuthority(state, {
          scope: canonicalScope,
          grantedBy: PORTFOLIO_AUTHORITY_HUMAN_GRANTER,
        })
      })
      const workspaces = await knownShortIdWorkspaces(workspace)
      return {
        status: 'granted',
        authority: record,
        workspaces,
        message: `Granted Portfolio Controller run authority ${record.id} covering `
          + `${describePortfolioRunAuthorityScope(record.scope, workspaces)}. It never expires; a human can revoke it, `
          + 'and revoking only stops new starts. While the controller is idle the Host sweeps this scope for ready '
          + 'features with no active run and wakes it to schedule them automatically.',
      }
    },

    async revoke(input) {
      input.signal?.throwIfAborted()
      await assertHumanAuthorityCommand(ctx, input.agent, input.commandId)
      input.signal?.throwIfAborted()
      const reason = typeof input.reason === 'string' && input.reason.trim() !== ''
        ? input.reason.trim()
        : undefined
      if (input.scope !== undefined) {
        return await revokeSelectedScope(input.scope, reason, input.signal)
      }
      const current = await store.read()
      if (current.authority === undefined) {
        return {
          status: 'none',
          message: 'No Portfolio Controller run authority is recorded, so there is nothing to revoke.',
        }
      }
      const record = await store.run(async (state) => revokePortfolioRunAuthority(state, {
        revokedBy: PORTFOLIO_AUTHORITY_HUMAN_GRANTER,
        ...(reason === undefined ? {} : { reason }),
      }))
      if (record === undefined) {
        return {
          status: 'none',
          message: 'No Portfolio Controller run authority is recorded, so there is nothing to revoke.',
        }
      }
      return {
        status: 'revoked',
        authority: record,
        message: `Revoked Portfolio Controller run authority ${record.id}`
          + `${record.revokedAt === undefined ? '' : ` at ${record.revokedAt}`}. `
          + 'New runs in its scope are refused; runs that already started keep running to completion.',
      }
    },
  }
}

async function executeRequest(
  operations: PortfolioRunAuthorityOperations,
  agent: Agent,
  commandId: string,
  request: PortfolioAuthorityCommandRequest,
  signal: AbortSignal,
): Promise<unknown> {
  switch (request.action) {
    case 'status':
      return await operations.status(signalOption(signal))
    case 'options':
      // The projection reads the ticket views through the calling Session, the
      // same Agent `superagent_status` would run as.
      return await operations.options({ agent, ...signalOption(signal) })
    case 'grant':
      return await operations.grant({
        agent,
        commandId,
        scope: request.scope ?? { kind: 'all' },
        ...(request.mode === undefined ? {} : { mode: request.mode }),
        signal,
      })
    case 'revoke':
      return await operations.revoke({
        agent,
        commandId,
        ...(request.scope === undefined ? {} : { scope: request.scope }),
        ...(request.reason === undefined ? {} : { reason: request.reason }),
        signal,
      })
  }
}

/**
 * Register the human-only run-authority command for the plugin's lifetime.
 * @param ctx - Host context carrying commands.
 * @param operations - shared authority operations.
 */
export function registerPortfolioAuthorityCommand(
  ctx: Context,
  operations: PortfolioRunAuthorityOperations,
): void {
  ctx.commands.register({
    name: PORTFOLIO_AUTHORITY_COMMAND_NAME,
    description: localizeHostText(
      ctx,
      'Grant, revoke, or read the human-granted Portfolio Controller run authority: choose every feature of '
        + 'every known Workspace or selected (workspace, feature) pairs, or revoke the one recorded authority. '
        + 'A grant can pass "mode":"union" to add its pairs to the active recorded scope instead of replacing it, '
        + 'and a revoke can pass a selected scope to remove only those pairs. '
        + 'Only a human can grant or revoke it; the controller and every other model path cannot grant '
        + 'themselves run authority.', PORTFOLIO_AUTHORITY_COMMAND_DESCRIPTION_ZH,
    ),
    input: { hint: '<json>' },
    handler: async (invocation): Promise<CommandResult> => {
      try {
        const request = parsePortfolioAuthorityCommandInput(invocation.rawInput)
        const value = await executeRequest(
          operations,
          invocation.agent,
          invocation.commandId,
          request,
          invocation.signal,
        )
        return { kind: 'success', text: JSON.stringify(value) }
      } catch (error) {
        return {
          kind: 'error',
          text: error instanceof PortfolioAuthorityError
            ? error.message
            : error instanceof Error ? error.message : String(error),
        }
      }
    },
  })
}
