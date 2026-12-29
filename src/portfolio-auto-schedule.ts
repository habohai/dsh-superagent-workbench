/**
 * Automatic scheduling under the durable Portfolio Controller run authority.
 *
 * Once a human grants the run authority, the controller no longer waits for a
 * per-run human command. While the
 * controller is idle, the Host scans the **authorized scope only** with the
 * shared run-entry predicate (`task-operations.featureNeedsRun`: a ready
 * pending Task, a reviewed Task awaiting integration, or a verification-failed
 * blocked Task, under a feature with a `spec.md`) and wakes the controller with
 * the exact pairs. A conflict-class blocked Task is not a candidate: the
 * Domain Lead first resolves the conflict and calls `requeue_integration`,
 * which moves the Task to `review` and therefore onto the awaiting-integration
 * trigger. The controller then starts each one through the ordinary
 * `superagent_portfolio` `delegate` action, building the same Task Packet plan
 * it would build for a manually authorized run.
 *
 * The wake is not a plain chat message: it goes through the shared Host
 * notification layer (`session-notifications.ts`) as a non-user source
 * message, so DSH renders the existing Host notification card, and the text
 * that enters the model context is one compact JSON card instead of the old
 * prose protocol message. The card keeps only what the controller needs to
 * act: `a.ws` names each scanned pair with its `ready` /
 * `awaitingIntegration` / `verificationRetry` Task ids, `a.un` names the
 * in-scope features that cannot start with the shared schedulability reason,
 * `a.auth` carries the authority id, `n` is the next step, `p` / `c` are
 * the bounded preview and its full character count, and `r` points at
 * `superagent_portfolio` `status` for every detail (the current
 * `planRequired` frontier, the run triggers, the schedulability next step).
 * The card's `ver` is the content version of exactly that candidate snapshot
 * and `at` is the time those state values were read, so a recipient can
 * recompute the version and tell whether the card is stale.
 *
 * Delivery keeps the existing queue semantics: the shared
 * `SessionNotificationQueue` hands the card to the controller Agent through
 * the notification deliverer (`resolveAgent` + `Agent.followup`: a cold
 * controller is resolved and resumed and a live turn is never steered) and
 * coalesces queued versions per `(lane, feature, action)`, so only the newest
 * wake for one controller is ever delivered and a different action is never
 * merged into it. The scheduler never builds an informational notification:
 * every card names work the controller must start.
 *
 * The Host never starts a run itself and never invents a plan: authorization is
 * the run authority, the plan stays the controller's read-only-derived work,
 * and every existing constraint still applies unchanged —
 * `worker.globalMaxConcurrent`, the per-run `worker.maxConcurrent`, the
 * feature-level activity lease and the serial Workspace integration queue.
 *
 * A pair is skipped when its run is still `running`/`waiting-integration`/
 * `waiting-review`, when
 * it still holds an unexpired active run grant (the window between delegation
 * and the orchestrator's start), or while a live feature-level activity lease
 * holds it. That, plus the existing one-active-grant-per-feature rule, is what
 * makes a repeated sweep and a Host restart incapable of starting the same
 * feature twice.
 *
 * Revoking the authority stops the sweep immediately: the next tick sees no
 * active authority and wakes nobody. Runs that already started keep their own
 * grants and continue to completion, exactly as before.
 *
 * The scheduling state itself is not a new file. It is derived from the durable
 * run authority, the run records and the run grants on every tick, so a Host
 * restart resumes from those records instead of from a cache that could be
 * stale. `PORTFOLIO_RUN_AUTHORITY_OPEN_DECISIONS` keeps the spec's still-open
 * items recorded as pending; the scan deliberately reuses the existing
 * portfolio-control readiness semantics rather than deciding a new predicate.
 */

import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { isFeatureArchiveDirectoryName, isFeatureArchived } from './feature-archive.js'
import {
  classifyFeatureSchedulability,
  renderSchedulabilityLine,
  schedulabilityTranslator,
} from './feature-schedulability.js'
import type { FeatureSchedulability, SchedulabilityLanguage } from './feature-schedulability.js'
import { readFeatureDependencyState, readFeatureSchedulability } from './feature-schedulability-read.js'
import type { FeatureDependencyReaders } from './feature-schedulability-read.js'
import { TaskOperationError, featureRunIntent, normalizeTaskFeature } from './task-operations.js'
import type { TaskOperations } from './task-operations.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import { PortfolioControllerStore, portfolioControllerScopes } from './portfolio-controller.js'
import { describePortfolioRunAuthorityScope } from './portfolio-run-authority.js'
import type {
  PortfolioRunAuthorityRecord,
  PortfolioRunAuthorityStore,
} from './portfolio-run-authority.js'
import { activeRunGrant, expireRunGrants } from './run-grant.js'
import type { RunGrantState, RunGrantStore } from './run-grant.js'
import { workspaceRunStateKey } from './workspace-run.js'
import type { WorkspaceRunState, WorkspaceRunStore } from './workspace-run.js'
import { wakeupStateVersion } from './wakeup-state-version.js'
import { RepairRequestStore, repairRequestKey, requestRepair } from './repair-requests.js'
import type { RepairRequest } from './repair-requests.js'
import {
  SessionNotificationQueue,
  buildSessionNotificationCard,
  sessionNotificationText,
} from './session-notifications.js'
import type {
  SessionNotificationDeliverer,
  SessionNotificationInput,
  SessionNotificationValue,
} from './session-notifications.js'

/**
 * Short notification kind of the Host schedule card (the card's `k`).
 *
 * It is the name the Portfolio Controller prime and the `workspace-dispatch`
 * skill already use for this wake, now carried inside the compact card instead
 * of on a protocol line of its own.
 */
export const PORTFOLIO_AUTO_SCHEDULE_MARKER = 'SUPERAGENT_AUTO_SCHEDULE'

/** Action the controller must take after this card (part of the coalescing key). */
export const PORTFOLIO_AUTO_SCHEDULE_ACTION = 'schedule'

/**
 * Feature key of the wake card (the card's `f`).
 *
 * One sweep produces one card for the whole authorized scope, so a newer
 * candidate snapshot for the same controller replaces the queued older one
 * exactly like the Domain Lead repair wake merges on its workspace lane.
 */
export const PORTFOLIO_AUTO_SCHEDULE_FEATURE = '*'

/** Prefix of the per-controller lane the shared notification queue merges on. */
export const PORTFOLIO_AUTO_SCHEDULE_LANE_PREFIX = 'controller-schedule:'

/**
 * @deprecated The wake is a Host notification card built by
 * {@link buildPortfolioAutoScheduleNotification}; the candidate list is the
 * card's `a.ws` field. Kept because the portfolio registration barrel still
 * re-exports this name.
 */
export const PORTFOLIO_AUTO_SCHEDULE_PAIRS_PREFIX = 'SUPERAGENT_AUTO_SCHEDULE_PAIRS '

/**
 * @deprecated The wake is a Host notification card built by
 * {@link buildPortfolioAutoScheduleNotification}; the state version and read
 * time are the card's `ver` and `at` fields. Kept because the portfolio
 * registration barrel still re-exports this name.
 */
export const PORTFOLIO_AUTO_SCHEDULE_STATE_PREFIX = 'SUPERAGENT_AUTO_SCHEDULE_STATE '

/**
 * Default sweep cadence. A short interval keeps "granting starts scheduling"
 * responsive without introducing a second event bus; every tick is a cheap
 * read of the durable records and a no-op when the authority is absent or
 * revoked.
 */
export const PORTFOLIO_AUTO_SCHEDULE_INTERVAL_MS = 1000

/**
 * Delay before the Host re-wakes the controller for the same candidate
 * signature when the previous wake produced no delegation.
 */
export const PORTFOLIO_AUTO_SCHEDULE_WAKE_RETRY_MS = 30_000

/**
 * Maximum wake prompts sent for one candidate signature. The first prompt
 * counts, so two bounded retries follow it. Once spent, the scheduler stops
 * re-waking and reports `woken-not-started` until a grant, candidate set or
 * Host restart changes the picture.
 */
export const PORTFOLIO_AUTO_SCHEDULE_MAX_WAKE_ATTEMPTS = 3

/**
 * Ceiling of the exponential idle re-probe backoff. Once the durable
 * scheduling state stops changing, the expensive per-feature readiness sweep
 * is repeated at most once per this interval instead of every timer tick, so
 * an idle system stops re-reading every in-scope `spec.md` and `issues/`.
 */
export const PORTFOLIO_AUTO_SCHEDULE_MAX_IDLE_BACKOFF_MS = 30_000

/** Why one authorized-in-scope feature is not ready to start right now. */
export type PortfolioAutoScheduleSkipReason =
  | 'workspace-not-found'
  | 'invalid-feature'
  | 'archived'
  | 'spec-missing'
  | 'no-tickets'
  | 'tickets-non-compliant'
  | 'run-active'
  | 'grant-active'
  | 'lease-active'
  | 'no-ready-task'
  | 'dependency-cycle'
  | 'dependency-unresolved'
  | 'dependency-cross-workspace'
  | 'dependency-waiting'
  | 'readiness-failed'

/** One authorized `(workspace, feature)` pair that needs a run and is not running. */
export interface PortfolioAutoScheduleCandidate {
  /** Canonical Workspace root from the plugin's Workspace records. */
  workspace: string
  /** Feature directory name under `.scratch/`. */
  feature: string
  /**
   * Ready Task ids of that feature, in ticket order. This is the unchanged
   * pending-Task list: it can be empty while the pair still needs a run
   * because a Task is awaiting integration or a verification retry.
   */
  ready: string[]
  /** Reviewed Task ids the run would integrate; omitted when empty. */
  awaitingIntegration?: string[]
  /** Verification-failed blocked Task ids the run would re-verify; omitted when empty. */
  verificationRetry?: string[]
}

/**
 * The state version and read time an auto-schedule wake carries.
 *
 * The values moved into the Host notification card's `ver` and `at` fields;
 * the type stays exported because the portfolio registration barrel still
 * re-exports it and callers read the same two facts from the card.
 */
export interface PortfolioAutoScheduleWakeState {
  /** Content version of the live candidate snapshot the card carries (card `ver`). */
  version: string
  /** ISO 8601 time the state values were read from the current candidate scan (card `at`). */
  capturedAt?: string
}

/** One in-scope pair the sweep did not schedule, with a machine-readable reason. */
export interface PortfolioAutoScheduleSkip {
  workspace: string
  feature: string
  reason: PortfolioAutoScheduleSkipReason
  detail?: string
}

/** One pair inside the authorized scope that cannot start a run, and why. */
export interface PortfolioAutoScheduleUnschedulable {
  /** Canonical Workspace root. */
  workspace: string
  /**
   * Feature directory name under `.scratch/`, or `*` for a Workspace-level gap:
   * the Workspace has no feature directory with a `spec.md` or an `issues/`
   * directory at all, so the missing piece is the spec (`/workspace-to-spec`).
   */
  feature: string
  /** The one readable reason plus next step, from the shared schedulability check. */
  schedulability: FeatureSchedulability
}

/** Read-only result of one authorized-scope sweep. */
export interface PortfolioAutoScheduleScan {
  /** The active authority that scoped this sweep, when one is active. */
  authority?: PortfolioRunAuthorityRecord
  /** Whether a sweep ran under an active authority. */
  active: boolean
  candidates: PortfolioAutoScheduleCandidate[]
  skipped: PortfolioAutoScheduleSkip[]
  /**
   * Every in-scope pair the sweep did not schedule, with the one readable
   * reason and the next step. Includes the Workspace-level `*` gap when a
   * Workspace has no feature/spec at all, so "empty Workspace" is reported as
   * missing spec instead of "nothing to run".
   */
  unschedulable: PortfolioAutoScheduleUnschedulable[]
  message: string
}

/** Dependencies of the read-only authorized-scope sweep. */
export interface PortfolioAutoScheduleScanDeps {
  /** The recorded run authority; missing or revoked means the sweep is inactive. */
  authority?: PortfolioRunAuthorityRecord
  /** The controller Agent (or its identity) used for the explicit-root Workspace binding. */
  agent: Agent
  workspace: Pick<WorkspaceOperations, 'list'>
  tasks: Pick<TaskOperations, 'readiness'>
  runs: Pick<WorkspaceRunStore, 'read'>
  grants: Pick<RunGrantStore, 'read'>
  /** Whether a live feature-level activity lease currently holds the pair. */
  leaseActive?: (workspace: string, feature: string) => Promise<boolean>
  /** Injectable spec probe for deterministic callers; defaults to the real `.scratch/<feature>/spec.md`. */
  hasSpec?: (workspace: string, feature: string) => Promise<boolean>
  /** Injectable archive probe; defaults to the real `.scratch/<feature>/.archive.json` marker. */
  isArchived?: (workspace: string, feature: string) => Promise<boolean>
  /** Language of the readable skip lines; defaults to English. */
  language?: SchedulabilityLanguage
  /**
   * Readers for the same-Workspace dependency graph; they default to the real
   * filesystem / plugin stores, so a production sweep passes nothing.
   */
  dependencyReaders?: FeatureDependencyReaders
  signal?: AbortSignal
}

function isNotFound(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
}

/**
 * Feature directories under one Workspace `.scratch/`: a directory counts when
 * it carries a `spec.md`, an `issues/` directory, or both. Listing only the
 * ticket-carrying directories used to hide a migrated feature with no
 * `spec.md`, which is exactly the case the sweep must name.
 * @param root - canonical Workspace root.
 * @returns sorted feature directory names.
 */
async function listFeatureDirectories(root: string): Promise<string[]> {
  let entries
  try {
    entries = await readdir(join(root, '.scratch'), { withFileTypes: true })
  } catch (error) {
    if (isNotFound(error)) return []
    throw error
  }
  const features: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    // `.scratch/archive/` is the cold-storage root, never a candidate.
    if (isFeatureArchiveDirectoryName(entry.name)) continue
    const directory = join(root, '.scratch', entry.name)
    // A feature directory carries a spec, a ticket directory, or both. Listing
    // only `issues/` used to hide a migrated / spec-less feature entirely, so
    // the sweep could not even name it as unschedulable.
    const hasSpec = await isFile(join(directory, 'spec.md'))
    const hasIssues = await isDirectory(join(directory, 'issues'))
    if (hasSpec || hasIssues) features.push(entry.name)
  }
  return features.sort((left, right) => left.localeCompare(right))
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch (error) {
    if (isNotFound(error)) return false
    throw error
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch (error) {
    if (isNotFound(error)) return false
    throw error
  }
}

/** A feature has a spec when `.scratch/<feature>/spec.md` is a regular file. */
async function featureHasSpec(root: string, feature: string): Promise<boolean> {
  try {
    const info = await stat(join(root, '.scratch', feature, 'spec.md'))
    return info.isFile()
  } catch (error) {
    if (isNotFound(error)) return false
    throw error
  }
}

/** The pairs named by the active authority scope, canonicalized against known Workspaces. */
async function authorizedPairs(
  deps: PortfolioAutoScheduleScanDeps,
  authority: PortfolioRunAuthorityRecord,
): Promise<{
  pairs: Array<{ workspace: string; feature: string }>
  skipped: PortfolioAutoScheduleSkip[]
  /** In-scope Workspaces with no feature directory at all, in listing order. */
  emptyWorkspaces: string[]
}> {
  const listing = await deps.workspace.list()
  const byRoot = new Map(listing.workspaces.map(workspace => [workspace.root, workspace]))
  const skipped: PortfolioAutoScheduleSkip[] = []
  const pairs: Array<{ workspace: string; feature: string }> = []
  const emptyWorkspaces: string[] = []
  const seen = new Set<string>()
  const push = (workspace: string, feature: string): void => {
    const key = `${workspace}\u0000${feature}`
    if (seen.has(key)) return
    seen.add(key)
    pairs.push({ workspace, feature })
  }

  if (authority.scope.kind === 'selected') {
    for (const item of authority.scope.items) {
      const workspace = byRoot.get(item.workspace)
      if (workspace === undefined) {
        skipped.push({
          workspace: item.workspace,
          feature: item.feature,
          reason: 'workspace-not-found',
          detail: 'the selected Workspace root is not a Superagent Workspace known to this plugin',
        })
        continue
      }
      push(workspace.root, item.feature)
    }
    return { pairs, skipped, emptyWorkspaces }
  }

  for (const workspace of listing.workspaces) {
    let features: string[]
    try {
      features = await listFeatureDirectories(workspace.root)
    } catch (error) {
      skipped.push({
        workspace: workspace.root,
        feature: '*',
        reason: 'readiness-failed',
        detail: `listing .scratch/ failed: ${error instanceof Error ? error.message : String(error)}`,
      })
      continue
    }
    if (features.length === 0) emptyWorkspaces.push(workspace.root)
    for (const feature of features) push(workspace.root, feature)
  }
  return { pairs, skipped, emptyWorkspaces }
}

function activeRunFor(state: WorkspaceRunState, workspace: string, feature: string): boolean {
  const record = state.runs[workspaceRunStateKey(workspace, feature)]
  return record !== undefined
    && (record.status === 'running'
      || record.status === 'waiting-integration'
      || record.status === 'waiting-review')
}

function activeGrantFor(state: RunGrantState, workspace: string, feature: string): boolean {
  // Expiry is a read-only transition on this loaded copy: an expired `issued`
  // grant must not suppress scheduling.
  expireRunGrants(state)
  return activeRunGrant(state, workspace, feature) !== undefined
}

/**
 * Scan the authorized scope for features that need a run and have no active run.
 *
 * The sweep is read-only. It reuses the exact shared run-entry predicate the
 * portfolio-control delegate and the Domain Lead `run-requirement` paths use
 * (`featureNeedsRun`): the feature has a `spec.md` and its readiness frontier
 * has a ready pending Task, a reviewed Task awaiting integration, or a
 * verification-failed blocked Task. A conflict-class blocked Task needs no run
 * until the Domain Lead's explicit `requeue_integration` declaration moves it to
 * `review`; without that gate every wake would repeat the same conflict.
 * Anything outside the recorded scope is never listed, let alone started.
 * @param deps - the active authority, controller identity, and read-only state.
 * @returns candidates, skipped pairs with reasons, and a readable summary.
 */
export async function scanPortfolioAutoSchedule(
  deps: PortfolioAutoScheduleScanDeps,
): Promise<PortfolioAutoScheduleScan> {
  const authority = deps.authority
  if (authority === undefined || authority.status !== 'active') {
    return {
      active: false,
      candidates: [],
      skipped: [],
      unschedulable: [],
      message: authority === undefined
        ? 'No Portfolio Controller run authority is recorded, so automatic scheduling is inactive.'
        : 'The recorded Portfolio Controller run authority is revoked, so automatic scheduling is inactive.',
    }
  }

  const language: SchedulabilityLanguage = deps.language ?? 'en'
  const translate = schedulabilityTranslator(language)
  const { pairs, skipped, emptyWorkspaces } = await authorizedPairs(deps, authority)
  const runState = await deps.runs.read()
  const grantState = await deps.grants.read()
  const candidates: PortfolioAutoScheduleCandidate[] = []
  const unschedulable: PortfolioAutoScheduleUnschedulable[] = []

  // A Workspace with no feature directory at all (a new / reused Workspace
  // whose `.scratch/` is empty) has no pair to classify, so name its one
  // missing piece once at the Workspace level: the spec, not the tickets.
  for (const workspace of emptyWorkspaces) {
    const schedulability = classifyFeatureSchedulability({
      feature: '*',
      hasSpec: false,
      needsRun: false,
      ticketCount: 0,
    })
    unschedulable.push({ workspace, feature: '*', schedulability })
    skipped.push({
      workspace,
      feature: '*',
      reason: 'spec-missing',
      detail: `${workspace}: ${translate('schedulability.workspace.empty')}`,
    })
  }

  for (const pair of pairs) {
    deps.signal?.throwIfAborted()
    let feature: string
    try {
      feature = normalizeTaskFeature(pair.feature)
    } catch (error) {
      skipped.push({
        workspace: pair.workspace,
        feature: pair.feature,
        reason: 'invalid-feature',
        detail: error instanceof Error ? error.message : String(error),
      })
      continue
    }
    if (await (deps.isArchived ?? isFeatureArchived)(pair.workspace, feature)) {
      // Full scan: an archived feature is never an auto-schedule candidate.
      skipped.push({ workspace: pair.workspace, feature, reason: 'archived' })
      continue
    }
    if (!(await (deps.hasSpec ?? featureHasSpec)(pair.workspace, feature))) {
      // The one reason a migrated feature with tickets but no `spec.md` is not
      // schedulable. Name it (and the next step) instead of skipping silently.
      const schedulability = classifyFeatureSchedulability({
        feature,
        hasSpec: false,
        needsRun: false,
        ticketCount: 0,
      })
      unschedulable.push({ workspace: pair.workspace, feature, schedulability })
      skipped.push({
        workspace: pair.workspace,
        feature,
        reason: 'spec-missing',
        detail: renderSchedulabilityLine(schedulability, language),
      })
      continue
    }
    if (activeRunFor(runState, pair.workspace, feature)) {
      skipped.push({ workspace: pair.workspace, feature, reason: 'run-active' })
      continue
    }
    if (activeGrantFor(grantState, pair.workspace, feature)) {
      skipped.push({ workspace: pair.workspace, feature, reason: 'grant-active' })
      continue
    }
    if (deps.leaseActive !== undefined && await deps.leaseActive(pair.workspace, feature)) {
      skipped.push({ workspace: pair.workspace, feature, reason: 'lease-active' })
      continue
    }
    // A feature whose `**Depends on:**` provider has not finished is not a
    // candidate even when it has a ready ticket: the provider and the
    // dependent would otherwise compete for the same repository files. The
    // check is derived from the specs on every sweep, and the one-way lock in
    // the satisfaction rule keeps a satisfied dependency satisfied.
    const dependency = await readFeatureDependencyState({
      workspace: pair.workspace,
      feature,
      ...(deps.dependencyReaders ?? {}),
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    })
    if (dependency !== undefined && dependency.state !== 'satisfied') {
      const schedulability = classifyFeatureSchedulability({
        feature,
        hasSpec: true,
        needsRun: false,
        ticketCount: 0,
        dependency,
      })
      unschedulable.push({ workspace: pair.workspace, feature, schedulability })
      skipped.push({
        workspace: pair.workspace,
        feature,
        reason: skipReasonForSchedulability(schedulability),
        detail: renderSchedulabilityLine(schedulability, language),
      })
      continue
    }
    let readiness
    try {
      readiness = await deps.tasks.readiness({
        agent: deps.agent,
        feature,
        workspace: pair.workspace,
        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      })
    } catch (error) {
      if (error instanceof TaskOperationError && error.code === 'feature-not-found') {
        // A spec-only feature has no `issues/` directory yet: that is the
        // "no tickets" reason, not a readiness failure that hides the cause.
        readiness = {
          workspace: pair.workspace,
          feature,
          tasks: [],
          ready: [],
          ineligible: [],
        }
      } else {
        skipped.push({
          workspace: pair.workspace,
          feature,
          reason: 'readiness-failed',
          detail: error instanceof Error ? error.message : String(error),
        })
        continue
      }
    }
    const intent = featureRunIntent(readiness)
    // The shared verdict decides, not a second predicate: a dependency cycle
    // or a dangling `Blocked by` refuses the pair even when another ticket
    // could start, and the same sentence reaches the panel.
    const schedulability = await readFeatureSchedulability({
      workspace: pair.workspace,
      feature,
      hasSpec: true,
      tasks: readiness.tasks,
      needsRun: intent.needsRun,
      archived: false,
      // The same dependency readers the rest of the sweep uses: without them the
      // read cannot see the provider's review pass and reports a false wait.
      ...(deps.dependencyReaders === undefined ? {} : { dependencyReaders: deps.dependencyReaders }),
    })
    if (!schedulability.schedulable) {
      unschedulable.push({ workspace: pair.workspace, feature, schedulability })
      skipped.push({
        workspace: pair.workspace,
        feature,
        reason: skipReasonForSchedulability(schedulability),
        detail: renderSchedulabilityLine(schedulability, language),
      })
      continue
    }
    candidates.push({
      workspace: pair.workspace,
      feature,
      ready: [...intent.ready],
      ...(intent.awaitingIntegration.length === 0
        ? {}
        : { awaitingIntegration: [...intent.awaitingIntegration] }),
      ...(intent.verificationRetry.length === 0
        ? {}
        : { verificationRetry: [...intent.verificationRetry] }),
    })
  }

  candidates.sort((left, right) => (
    left.workspace.localeCompare(right.workspace) || left.feature.localeCompare(right.feature)
  ))
  unschedulable.sort((left, right) => (
    left.workspace.localeCompare(right.workspace) || left.feature.localeCompare(right.feature)
  ))
  const unschedulableText = unschedulable.length === 0
    ? ''
    : ` Not schedulable: ${unschedulable.map(row => (
        row.feature === '*'
          ? `${row.workspace}: ${translate('schedulability.workspace.empty')}`
          : renderSchedulabilityLine(row.schedulability, language)
      )).join(' ')}`
  return {
    authority,
    active: true,
    candidates,
    skipped,
    unschedulable,
    message: (candidates.length === 0
      ? 'No feature inside the authorized scope needs a run right now.'
      : `${candidates.length} feature(s) inside the authorized scope need a run and have no active run: `
        + candidates.map(candidate => `${candidate.workspace} ${candidate.feature}`).join(', ') + '.')
      + unschedulableText,
  }
}

/**
 * Map one schedulability verdict onto the sweep's machine-readable skip reason.
 *
 * `no-ready-ticket` keeps the established `no-ready-task` name: the feature
 * has compliant tickets but none can start. The three distinct causes a person
 * must act on get their own reason instead of being merged into that one.
 * @param schedulability - the readable verdict.
 * @returns the machine-readable skip reason.
 */
function skipReasonForSchedulability(
  schedulability: FeatureSchedulability,
): PortfolioAutoScheduleSkipReason {
  switch (schedulability.reason) {
    case 'spec-missing': return 'spec-missing'
    case 'no-tickets': return 'no-tickets'
    case 'tickets-non-compliant': return 'tickets-non-compliant'
    case 'run-active': return 'run-active'
    case 'archived': return 'archived'
    case 'dependency-cycle': return 'dependency-cycle'
    case 'dependency-unresolved': return 'dependency-unresolved'
    case 'dependency-cross-workspace': return 'dependency-cross-workspace'
    case 'dependency-waiting': return 'dependency-waiting'
    default: return 'no-ready-task'
  }
}

/**
 * The facts of one structured repair request a dependency-graph defect
 * leaves for the feature's Domain Lead.
 */
export interface DependencyGraphRepairFacts {
  /** Feature-qualified ticket, or the feature the request anchors on when no ticket is named. */
  task: string
  /** What the sweep observed, including the full cycle path and every involved ticket or feature. */
  phenomenon: string
  /** The named problems the Domain Lead can check. */
  evidence: string
  /** Which `Blocked by` / `Depends on` edges to inspect and remove. */
  suggestion: string
}

/**
 * Project a ticket-graph verdict onto the repair request the Domain Lead needs.
 * Only a real `dependency-cycle` / `dependency-unresolved` refuses a run; a
 * stale all-`done` cycle is a notice on a runnable verdict and asks for no
 * repair.
 * @param schedulability - the shared verdict.
 * @returns the request facts, or undefined when the verdict is not a ticket-graph defect.
 */
function ticketDependencyGraphRepairFacts(
  schedulability: FeatureSchedulability,
): DependencyGraphRepairFacts | undefined {
  if (schedulability.reason !== 'dependency-cycle'
    && schedulability.reason !== 'dependency-unresolved') return undefined
  const problems = (schedulability.problems ?? []).filter(problem => (
    problem.code === 'dependency-cycle' || problem.code === 'dependency-unresolved'
  ))
  if (problems.length === 0) return undefined
  const cycles = problems
    .filter(problem => problem.code === 'dependency-cycle')
    .map(problem => problem.detail ?? '')
  const unresolved = problems
    .filter(problem => problem.code === 'dependency-unresolved')
    .map(problem => problem.detail ?? '')
  // A cycle problem names its first ticket; the path names every other member.
  const cycleTickets = cycles.flatMap(path => (
    path.split(' → ').map(number => `${schedulability.feature}/${number}`)
  ))
  const tickets = [...new Set([...problems.map(problem => problem.ticket), ...cycleTickets])]
  const phenomenon = [
    `Feature ${schedulability.feature} is unschedulable: ${schedulability.reason}.`,
    ...(cycles.length === 0 ? [] : [`Cycle path(s): ${cycles.join(' | ')}.`]),
    ...(unresolved.length === 0 ? [] : [`Unresolved reference(s): ${unresolved.join(' | ')}.`]),
    `Tickets involved: ${tickets.join(', ')}.`,
  ].join(' ')
  const evidence = problems
    .map(problem => `${problem.ticket}: ${problem.code}: ${problem.detail ?? ''}`)
    .join('; ')
  const suggestion = cycles.length > 0
    ? `In feature ${schedulability.feature}, break each declared cycle by removing one redundant `
      + `**Blocked by** edge (check ${tickets.join(', ')}) and point every remaining reference at an existing, `
      + 'unique ticket. The next schedulability judgement recovers with no state to clear and no restart.'
    : `In feature ${schedulability.feature}, fix the named **Blocked by** references so each names an existing, `
      + 'unique ticket (or None). The next schedulability judgement recovers with no state to clear and no restart.'
  return {
    task: tickets[0] ?? schedulability.feature,
    phenomenon,
    evidence,
    suggestion,
  }
}

/** A feature cycle key independent of the rotation / start node of its path. */
function featureCycleGroupKey(path: readonly string[]): string {
  const closed = path.length > 1 && path[0] === path[path.length - 1]
  const nodes = closed ? path.slice(0, -1) : [...path]
  if (nodes.length === 0) return ''
  let best = nodes
  for (let index = 1; index < nodes.length; index += 1) {
    const rotated = [...nodes.slice(index), ...nodes.slice(0, index)]
    if (rotated.join('\u0000') < best.join('\u0000')) best = rotated
  }
  return best.join('\u0000')
}

/**
 * Project a feature `**Depends on:**` verdict onto the repair request the
 * Domain Lead needs: the full cycle path with every involved feature, or the
 * missing feature with the declaring feature. Reads only
 * `schedulability.dependency`, which carries no ticket ids, so the declaring
 * feature itself becomes the request's anchor `task`.
 * @param schedulability - the shared verdict.
 * @returns the request facts, or undefined when no feature dependency graph defect is named.
 */
function featureDependencyGraphRepairFacts(
  schedulability: FeatureSchedulability,
): DependencyGraphRepairFacts | undefined {
  const dependency = schedulability.dependency
  if (dependency === undefined) return undefined
  if (dependency.state !== 'cycle' && dependency.state !== 'unresolved') return undefined
  if (schedulability.reason !== 'dependency-cycle'
    && schedulability.reason !== 'dependency-unresolved') return undefined
  if (dependency.state === 'cycle') {
    const path = (dependency.path ?? []).length > 0
      ? [...dependency.path as string[]]
      : [schedulability.feature, schedulability.feature]
    const pathText = path.join(' -> ')
    const members = path.length > 1 ? path.slice(0, -1) : path
    const involved = [...new Set([schedulability.feature, ...members])]
    const specs = involved.map(feature => `.scratch/${feature}/spec.md`).join(', ')
    const phenomenon = [
      `Feature ${schedulability.feature} is unschedulable: dependency-cycle.`,
      `Feature dependency cycle: ${pathText}.`,
      `Features involved: ${involved.join(', ')}.`,
    ].join(' ')
    const evidence = `The **Depends on:** lines in ${specs} declare the feature dependency cycle ${pathText} `
      + `(involved features: ${involved.join(', ')}).`
    const suggestion = `In feature ${schedulability.feature}, break the declared **Depends on:** cycle ${pathText} `
      + `by removing one redundant edge from the spec.md of the involved features (${involved.join(', ')}) `
      + 'and point every remaining reference at an existing feature of this Workspace. '
      + 'The next schedulability judgement recovers with no state to clear and no restart.'
    return {
      task: schedulability.feature,
      phenomenon,
      evidence,
      suggestion,
    }
  }
  const missing = dependency.ref ?? ''
  const involved = [...new Set([schedulability.feature, ...(missing === '' ? [] : [missing])])]
  const phenomenon = [
    `Feature ${schedulability.feature} is unschedulable: dependency-unresolved.`,
    ...(missing === '' ? [] : [`Missing feature: ${missing}.`]),
    `Features involved: ${involved.join(', ')}.`,
  ].join(' ')
  const evidence = missing === ''
    ? `The **Depends on:** line in .scratch/${schedulability.feature}/spec.md names a feature that does not exist `
      + 'in this Workspace.'
    : `The **Depends on:** line in .scratch/${schedulability.feature}/spec.md names ${missing}, but no `
      + `.scratch/${missing} feature directory exists in this Workspace.`
  const suggestion = `In feature ${schedulability.feature}, fix the **Depends on:** declaration in `
    + `.scratch/${schedulability.feature}/spec.md so it names an existing feature directory of this Workspace`
    + `${missing === '' ? '' : `, or remove ${missing}`}. `
    + 'The next schedulability judgement recovers with no state to clear and no restart.'
  return {
    task: schedulability.feature,
    phenomenon,
    evidence,
    suggestion,
  }
}

/** The kind of repair a dependency-graph defect asks for. */
type DependencyGraphRepairKind = 'ticket' | 'spec'

/** One repair-request projection of a schedulability verdict. */
interface DependencyGraphRepairEntry {
  kind: DependencyGraphRepairKind
  facts: DependencyGraphRepairFacts
  /** Set for a feature cycle shared by every member, so one row names the whole path. */
  group?: string
}

/** Every repair a dependency-graph verdict names: ticket graph first, then the feature graph. */
function dependencyGraphRepairEntries(
  schedulability: FeatureSchedulability,
): DependencyGraphRepairEntry[] {
  const entries: DependencyGraphRepairEntry[] = []
  const ticket = ticketDependencyGraphRepairFacts(schedulability)
  if (ticket !== undefined) entries.push({ kind: 'ticket', facts: ticket })
  const feature = featureDependencyGraphRepairFacts(schedulability)
  if (feature !== undefined) {
    const dependency = schedulability.dependency
    const group = dependency?.state === 'cycle'
      ? featureCycleGroupKey(dependency.path ?? [])
      : ''
    entries.push({ kind: 'spec', facts: feature, ...(group === '' ? {} : { group }) })
  }
  return entries
}

/**
 * Project one dependency verdict onto the repair request the Domain Lead needs.
 * Covers both graphs: the ticket `**Blocked by:**` graph (`schedulability.problems`)
 * and the feature `**Depends on:**` graph (`schedulability.dependency`), whose
 * cycle / unresolved states carry the full path or the missing feature. A
 * stale all-`done` cycle is a notice on a runnable verdict and asks for no
 * repair.
 * @param schedulability - the shared verdict.
 * @returns the request facts, or undefined when the verdict is not a graph defect.
 */
export function dependencyGraphRepairFacts(
  schedulability: FeatureSchedulability,
): DependencyGraphRepairFacts | undefined {
  return dependencyGraphRepairEntries(schedulability)[0]?.facts
}

/** The repair-request ledger the sweep records graph defects in. */
export type DependencyGraphRepairStore = Pick<RepairRequestStore, 'read' | 'run'>

/** Plugin ledger used when the scheduler is not given an explicit store. */
const dependencyGraphRepairStore = new RepairRequestStore()

/**
 * Record one structured repair request per graph defect that refuses the run,
 * so the Domain Lead who can edit the tickets or the `**Depends on:**` spec
 * learns the full path. Ticket defects use `kind: ticket`. A feature
 * `**Depends on:**` defect uses `kind: spec`; a cycle shared by several member
 * features writes one row naming the whole path and every involved feature,
 * anchored on the lexicographically first member present. The ledger's own dedupe key refreshes
 * the open row; an unchanged row is left byte-for-byte untouched instead of
 * being rewritten on every sweep.
 * @param input - the unschedulable rows, the writing controller Session and an optional ledger.
 * @returns the stored requests, one per graph defect.
 */
export async function recordDependencyGraphRepairs(input: {
  unschedulable: readonly PortfolioAutoScheduleUnschedulable[]
  /** Portfolio Controller Session id that requests the repair. */
  requestedBy: string
  /** Ledger to write; defaults to the plugin's `repair-requests.json`. */
  store?: DependencyGraphRepairStore
  now?: number
}): Promise<RepairRequest[]> {
  const store = input.store ?? dependencyGraphRepairStore
  const sessionId = input.requestedBy.trim()
  if (sessionId === '') return []
  const candidates: Array<{
    row: PortfolioAutoScheduleUnschedulable
    entry: DependencyGraphRepairEntry
  }> = []
  for (const row of input.unschedulable) {
    if (row.feature === '*') continue
    for (const entry of dependencyGraphRepairEntries(row.schedulability)) {
      candidates.push({ row, entry })
    }
  }
  // A feature dependency cycle belongs to every member feature. Collapse the
  // member rows into one request (anchored on the lexicographically first
  // member present) so the Domain Lead receives the path once, not once per
  // feature, whatever order the sweep listed them in.
  const cycleIndexes = new Map<string, number>()
  const chosen: typeof candidates = []
  for (const candidate of candidates) {
    const group = candidate.entry.group
    if (group === undefined) {
      chosen.push(candidate)
      continue
    }
    const groupKey = `${candidate.row.workspace}\u0000${group}`
    const index = cycleIndexes.get(groupKey)
    if (index === undefined) {
      cycleIndexes.set(groupKey, chosen.length)
      chosen.push(candidate)
      continue
    }
    if (candidate.row.feature.localeCompare(chosen[index]!.row.feature) < 0) {
      chosen[index] = candidate
    }
  }
  const recorded: RepairRequest[] = []
  for (const { row, entry } of chosen) {
    const facts = entry.facts
    const key = repairRequestKey(row.workspace, row.feature, facts.task, entry.kind)
    const state = await store.read()
    const existing = Object.values(state.requests).find(request => (
      request.status === 'open'
      && repairRequestKey(request.workspace, request.feature, request.task, request.kind) === key
    ))
    if (existing !== undefined
      && existing.phenomenon === facts.phenomenon
      && existing.evidence === facts.evidence
      && existing.suggestion === facts.suggestion) {
      recorded.push(existing)
      continue
    }
    const result = await store.run(async ledger => requestRepair(ledger, {
      workspace: row.workspace,
      feature: row.feature,
      task: facts.task,
      kind: entry.kind,
      risk: 'routine',
      phenomenon: facts.phenomenon,
      evidence: facts.evidence,
      suggestion: facts.suggestion,
      actor: { role: 'portfolio-controller', sessionId },
      ...(input.now === undefined ? {} : { now: input.now }),
    }))
    recorded.push(result.request)
  }
  return recorded
}

function autoScheduleStateValue(candidate: PortfolioAutoScheduleCandidate): unknown[] {
  // The ready Task ids are a set: reordering them does not change the state.
  // The version deliberately stays the `{workspace, feature, ready}` snapshot
  // named by the PAIRS line, so a recipient can always recompute it from the
  // pairs alone; the non-ready trigger lists are prose hints, not part of it.
  return ['candidate', candidate.workspace, candidate.feature, [...candidate.ready].sort()]
}

/**
 * Content version of one live auto-schedule candidate snapshot.
 *
 * Deterministic and order-independent: the same state values always produce
 * the same version, and a change of any candidate's workspace / feature / ready
 * Task ids produces a different one. It is the value carried on the wake
 * message's `SUPERAGENT_AUTO_SCHEDULE_STATE` line, so a recipient that re-reads
 * the current authorized-scope candidates can recompute it with this same
 * function and tell whether the message is stale.
 * @param candidates - the current auto-schedule candidate snapshot.
 * @returns a SHA-256 hex digest of the state values.
 */
export function portfolioAutoScheduleStateVersion(
  candidates: readonly PortfolioAutoScheduleCandidate[],
): string {
  return wakeupStateVersion(candidates.map(autoScheduleStateValue))
}

/**
 * Readable "why this pair needs a run" phrase for the card preview.
 * @param candidate - one scanned auto-schedule candidate.
 * @returns the trigger list of that candidate.
 */
function autoScheduleCandidateReason(candidate: PortfolioAutoScheduleCandidate): string {
  const parts: string[] = []
  if (candidate.ready.length > 0) parts.push(`ready Tasks: ${candidate.ready.join(', ')}`)
  if (candidate.awaitingIntegration !== undefined && candidate.awaitingIntegration.length > 0) {
    parts.push(`awaiting integration (review): ${candidate.awaitingIntegration.join(', ')}`)
  }
  if (candidate.verificationRetry !== undefined && candidate.verificationRetry.length > 0) {
    parts.push(`awaiting verification retry: ${candidate.verificationRetry.join(', ')}`)
  }
  return parts.join('; ')
}

/**
 * Build the actionable Host notification card for one sweep.
 *
 * The card names only the scanned in-scope candidates and the in-scope
 * features that cannot start, and tells the controller to start the named pairs
 * through `delegate` with the ordinary Task Packet plan rules. Only the
 * necessary action fields are copied: the workspace / feature / Task-id lists,
 * the authority id and the shared schedulability reason. The long prose (the
 * plan rules, the constraint restatement, the readable schedulability next
 * step) stays in the Host tools behind the card's read pointer; the preview is
 * the readable summary, truncated by the shared layer and never model-written.
 * The state version is the content version of exactly this candidate snapshot,
 * so the recipient can tell whether the card is stale.
 * @param input - the active authority, the controller Session that receives the
 *   card, the scanned candidates, the optional unschedulable rows, their
 *   language and the optional time those state values were read.
 * @returns the notification facts for the shared Host notification card layer.
 */
export function buildPortfolioAutoScheduleNotification(input: {
  authority: PortfolioRunAuthorityRecord
  /** Portfolio Controller Session that receives the card; the lane merges per controller. */
  controllerSessionId: string
  candidates: readonly PortfolioAutoScheduleCandidate[]
  /** In-scope pairs the same sweep found unschedulable, with their one reason. */
  unschedulable?: readonly PortfolioAutoScheduleUnschedulable[]
  /** Language of the readable unschedulable preview lines; defaults to English. */
  language?: SchedulabilityLanguage
  capturedAt?: string
}): SessionNotificationInput {
  const { authority, candidates } = input
  if (candidates.length === 0) {
    throw new Error('superagent-workbench: refusing to build an auto-schedule wake with no candidate pair')
  }
  const language: SchedulabilityLanguage = input.language ?? 'en'
  const unschedulable = input.unschedulable ?? []
  const pairs: SessionNotificationValue[] = candidates.map((candidate) => {
    const row: { [key: string]: SessionNotificationValue } = {
      w: candidate.workspace,
      f: candidate.feature,
      r: [...candidate.ready],
    }
    if (candidate.awaitingIntegration !== undefined && candidate.awaitingIntegration.length > 0) {
      row.i = [...candidate.awaitingIntegration]
    }
    if (candidate.verificationRetry !== undefined && candidate.verificationRetry.length > 0) {
      row.y = [...candidate.verificationRetry]
    }
    return row
  })
  const preview: string[] = [
    // The preview is capped at 160 characters, so the feature and its trigger
    // come before any long Workspace path: the reason survives truncation and
    // the paths stay in the card's `a.ws`.
    `Schedule wake: ${candidates.length} feature(s) need a run: `
      + `${candidates.map(candidate => (
        `${candidate.feature} [${autoScheduleCandidateReason(candidate)}]`
      )).join('; ')}.`,
  ]
  if (unschedulable.length > 0) {
    preview.push(
      `${unschedulable.length} in-scope feature(s) cannot start a run right now: `
        + `${unschedulable.map(row => (
          row.feature === '*'
            ? `${row.workspace} [${schedulabilityTranslator(language)('schedulability.workspace.empty')}]`
            : `${row.workspace} ${renderSchedulabilityLine(row.schedulability, language)}`
        )).join('; ')}.`,
    )
  }
  const actions: Record<string, SessionNotificationValue> = {
    auth: authority.id,
    authScope: describePortfolioRunAuthorityScope(authority.scope),
    ws: pairs,
    un: unschedulable.map(row => ({
      w: row.workspace,
      f: row.feature,
      why: row.schedulability.reason,
    })),
  }
  return {
    kind: PORTFOLIO_AUTO_SCHEDULE_MARKER,
    lane: `${PORTFOLIO_AUTO_SCHEDULE_LANE_PREFIX}${input.controllerSessionId}`,
    feature: PORTFOLIO_AUTO_SCHEDULE_FEATURE,
    action: PORTFOLIO_AUTO_SCHEDULE_ACTION,
    disposition: 'actionable',
    version: portfolioAutoScheduleStateVersion(candidates),
    preview: preview.join(' '),
    next: 'Start every pair in a.ws now: re-read it with superagent_portfolio {"action":"status"} and build the Task '
      + 'Packet plan from that row\'s planRequired list, then call delegate with it. A pair whose ready list is empty '
      + 'still needs this run (a Task in review awaiting integration, or a verification retry): planRequired is empty '
      + 'too, so delegate it with an empty plan and do not reset its ticket, expect a Worker re-dispatch or a second '
      + 'merge. plan-stale issued no grant and changed no batch item: re-read status and delegate again with the '
      + 'missing Task Packet inputs. Never name a pair outside a.ws, never work around a reason in a.un, and never '
      + 'bypass worker.globalMaxConcurrent, worker.maxConcurrent, the feature lease or the integration queue; report '
      + 'a refusal instead of retrying it.',
    actions,
    read: { t: 'superagent_portfolio', a: 'status' },
    ...(input.capturedAt === undefined ? {} : { at: input.capturedAt }),
  }
}

/**
 * The compact Host notification card text the controller receives for one
 * sweep.
 *
 * @deprecated The wake is delivered as the Host notification card built by
 * {@link buildPortfolioAutoScheduleNotification}; use that function (or the
 * delivered card itself) instead. This wrapper stays because the portfolio
 * registration barrel still re-exports the name, and it returns exactly the
 * text the recipient reads for these inputs.
 * @param input - the same facts as {@link buildPortfolioAutoScheduleNotification},
 *   plus the optional receiving controller Session (only the coalescing lane
 *   uses it, so the text itself does not depend on it).
 * @returns the compact JSON card text.
 */
export function buildPortfolioAutoSchedulePrompt(input: {
  authority: PortfolioRunAuthorityRecord
  candidates: readonly PortfolioAutoScheduleCandidate[]
  unschedulable?: readonly PortfolioAutoScheduleUnschedulable[]
  language?: SchedulabilityLanguage
  capturedAt?: string
  controllerSessionId?: string
}): string {
  return sessionNotificationText(buildSessionNotificationCard(buildPortfolioAutoScheduleNotification({
    authority: input.authority,
    controllerSessionId: input.controllerSessionId ?? '*',
    candidates: input.candidates,
    ...(input.unschedulable === undefined ? {} : { unschedulable: input.unschedulable }),
    ...(input.language === undefined ? {} : { language: input.language }),
    ...(input.capturedAt === undefined ? {} : { capturedAt: input.capturedAt }),
  })))
}

/** Minimal live-Session runtime the scheduler needs. */
export interface PortfolioAutoScheduleRuntime {
  /** The live Agent for one Session id, when it is currently loaded. */
  agent(sessionId: string): Agent | undefined
  /**
   * Deliver one Host notification card to the controller Session.
   *
   * The Host wiring uses `createAgentSessionNotificationDeliverer`
   * (`resolveAgent` + `Agent.followup`), so the card keeps queue semantics,
   * never steers a live turn and resumes a cold controller.
   */
  deliver: SessionNotificationDeliverer
  /** Log a failed sweep or wake without failing the Host. */
  warn(message: string, detail?: unknown): void
}

/** Durable and operational dependencies of the scheduler. */
export interface PortfolioAutoSchedulerDeps {
  controller: Pick<PortfolioControllerStore, 'read'>
  authorities: Pick<PortfolioRunAuthorityStore, 'read'>
  workspace: Pick<WorkspaceOperations, 'list'>
  tasks: Pick<TaskOperations, 'readiness'>
  runs: Pick<WorkspaceRunStore, 'read'>
  grants: Pick<RunGrantStore, 'read'>
  runtime: PortfolioAutoScheduleRuntime
  /** Live feature-level lease probe so a recovery or a starting run is never raced. */
  leaseActive?: (workspace: string, feature: string) => Promise<boolean>
  /** Injectable spec probe used by tests; the real sweep reads `.scratch/<feature>/spec.md`. */
  hasSpec?: (workspace: string, feature: string) => Promise<boolean>
  /** Injectable archive probe used by tests; the real sweep reads `.scratch/<feature>/.archive.json`. */
  isArchived?: (workspace: string, feature: string) => Promise<boolean>
  /** Readers for the same-Workspace dependency graph; defaults to the real filesystem / stores. */
  dependencyReaders?: FeatureDependencyReaders
  /** Language of the readable unschedulable lines; defaults to English. */
  language?: SchedulabilityLanguage
  /**
   * Repair-request ledger the sweep records a dependency-graph defect in.
   * Defaults to the plugin's own `repair-requests.json`; tests inject a store
   * so the Host ledger is never touched.
   */
  repairRequests?: DependencyGraphRepairStore
  /**
   * Optional work to piggyback on this scheduler's existing interval.
   *
   * The notification policy (progress-notify/03) uses it to evaluate due
   * coalescing windows and refill token buckets; it deliberately starts no
   * timer of its own. A rejection is logged and never stops the sweep.
   */
  onTick?: () => Promise<unknown> | void
}

/** Optional scheduler tuning. */
export interface PortfolioAutoSchedulerOptions {
  /** Sweep cadence in milliseconds; defaults to {@link PORTFOLIO_AUTO_SCHEDULE_INTERVAL_MS}. */
  intervalMs?: number
  /** Injectable clock for deterministic callers. */
  now?: () => number
  /** Delay before re-waking after a wake produced no delegation; defaults to {@link PORTFOLIO_AUTO_SCHEDULE_WAKE_RETRY_MS}. */
  wakeRetryMs?: number
  /** Maximum wake prompts per candidate signature, including the first; defaults to {@link PORTFOLIO_AUTO_SCHEDULE_MAX_WAKE_ATTEMPTS}. */
  maxWakeAttempts?: number
  /** First idle re-probe backoff in milliseconds; defaults to {@link intervalMs}. */
  idleBackoffMs?: number
  /** Ceiling of the exponential idle re-probe backoff; defaults to {@link PORTFOLIO_AUTO_SCHEDULE_MAX_IDLE_BACKOFF_MS}. */
  maxIdleBackoffMs?: number
}

/** Outcome of one sweep attempt. */
export type PortfolioAutoScheduleTickStatus =
  | 'inactive'
  | 'no-controller'
  | 'busy'
  | 'no-candidates'
  | 'already-prompted'
  | 'prompted'
  | 'failed'
  | 'woken-not-started'

/** Result of one sweep attempt. */
export interface PortfolioAutoScheduleTickResult {
  status: PortfolioAutoScheduleTickStatus
  candidates: PortfolioAutoScheduleCandidate[]
  /**
   * In-scope pairs that cannot start a run, with the one readable reason and
   * the next step. Empty when everything in scope is schedulable or busy.
   */
  unschedulable: PortfolioAutoScheduleUnschedulable[]
  message: string
}

/** Readable wake state of the automatic scheduler, exposed through `status` / `authority_status`. */
export interface PortfolioAutoScheduleState {
  /** Outcome of the sweep that produced this state. */
  status: PortfolioAutoScheduleTickStatus
  /** True when the controller was woken for these candidates and has not delegated them. */
  awaitingStart: boolean
  /** Successful wake prompts sent for the current candidate signature. */
  wakeAttempts: number
  /** Upper bound on wake prompts for one candidate signature. */
  maxWakeAttempts: number
  /** ISO time of the latest successful wake for this signature. */
  lastWokenAt?: string
  /** ISO time the next wake retry is due, while the retry budget remains. */
  nextRetryAt?: string
  /** Ready candidates that are still waiting for the controller to delegate. */
  candidates: PortfolioAutoScheduleCandidate[]
  /**
   * In-scope pairs that cannot start a run right now, each with the one shared
   * reason and next step. This is what makes an unschedulable feature explain
   * itself through `status` / `authority_status` instead of disappearing.
   */
  unschedulable: PortfolioAutoScheduleUnschedulable[]
  /** Readable sentence naming the wake state and what happens next. */
  message: string
}

/** Lifecycle of the process-wide automatic scheduler. */
export interface PortfolioAutoScheduler {
  /** Run one sweep; safe to call directly from tests or a manual trigger. */
  tick(input?: { signal?: AbortSignal }): Promise<PortfolioAutoScheduleTickResult>
  /**
   * Readable state of the last sweep: which ready candidates were woken, how
   * many wake attempts were sent for that signature, and whether the
   * controller has not delegated them yet. Absent before the first tick.
   */
  snapshot(): PortfolioAutoScheduleState | undefined
  /** Start the periodic sweep (idempotent). */
  start(): void
  /** Stop the periodic sweep (idempotent). */
  stop(): void
}

/** Suppress repeating the identical wake after a prompt-delivery failure. */
const WAKE_FAILURE_RETRY_MS = 30_000

function signatureOf(
  authority: PortfolioRunAuthorityRecord,
  candidates: readonly PortfolioAutoScheduleCandidate[],
): string {
  return [
    authority.id,
    authority.updatedAt,
    ...candidates.map(candidate => `${candidate.workspace}\u0000${candidate.feature}`),
  ].join('\n')
}

/**
 * Fingerprint of the cheap durable records a tick already reads anyway. An
 * unchanged fingerprint is what lets the scheduler skip the expensive
 * per-feature readiness sweep while the idle backoff window is open.
 * @param authority - current active run authority record.
 * @param controllerSessionId - recorded Portfolio Controller Session id.
 * @param runState - durable run records and feature leases.
 * @param grantState - durable run grants.
 * @returns a stable string that changes only when scheduling state changes.
 */
function schedulingStateStamp(
  authority: PortfolioRunAuthorityRecord,
  controllerSessionId: string,
  runState: WorkspaceRunState,
  grantState: RunGrantState,
): string {
  const runs = Object.entries(runState.runs)
    .map(([key, record]) => `${key}\u0001${record.status}`)
    .sort()
  const grants = Object.entries(grantState.grants)
    .map(([key, grant]) => `${key}\u0001${grant.status}\u0001${grant.expiresAt}`)
    .sort()
  const leases = Object.entries(runState.leases)
    .map(([key, lease]) => `${key}\u0001${lease.id}`)
    .sort()
  return [
    authority.id,
    authority.status,
    authority.updatedAt,
    controllerSessionId,
    ...runs,
    ...grants,
    ...leases,
  ].join('\n')
}

/** One delivered wake prompt for one candidate signature. */
interface PortfolioAutoScheduleWake {
  signature: string
  /** How many successful wake prompts were sent for this signature. */
  attempts: number
  /** Clock time of the most recent successful wake prompt. */
  lastPromptedAt: number
}

/**
 * Create the Host-side automatic scheduler.
 *
 * The controller is woken only while it is idle (or cold, where the queued
 * prompt resumes it). The signature is the authority id/update time plus the
 * exact ready pair set. A delivered wake prompt is not treated as a start: the
 * scheduler keeps the readable "woken but not started" state for that
 * signature, re-wakes the controller after
 * {@link PORTFOLIO_AUTO_SCHEDULE_WAKE_RETRY_MS} for at most
 * {@link PORTFOLIO_AUTO_SCHEDULE_MAX_WAKE_ATTEMPTS} prompts in all, and then
 * reports `woken-not-started` until the candidate set or the authority
 * changes. `snapshot()` exposes what was woken and whether it is still
 * waiting, so a controller that was woken but never delegated no longer
 * stalls behind a silent `already-prompted`.
 * @param deps - durable records, read-only operations and the live runtime.
 * @param options - cadence, wake-retry window and injectable clock.
 * @returns the scheduler lifecycle, a status snapshot and a directly callable tick.
 */
export function createPortfolioAutoScheduler(
  deps: PortfolioAutoSchedulerDeps,
  options: PortfolioAutoSchedulerOptions = {},
): PortfolioAutoScheduler {
  const intervalMs = options.intervalMs ?? PORTFOLIO_AUTO_SCHEDULE_INTERVAL_MS
  const now = options.now ?? (() => Date.now())
  const wakeRetryMs = options.wakeRetryMs ?? PORTFOLIO_AUTO_SCHEDULE_WAKE_RETRY_MS
  const maxWakeAttempts = Math.max(1, options.maxWakeAttempts ?? PORTFOLIO_AUTO_SCHEDULE_MAX_WAKE_ATTEMPTS)
  const initialIdleBackoffMs = options.idleBackoffMs ?? intervalMs
  const maxIdleBackoffMs = Math.max(
    options.maxIdleBackoffMs ?? PORTFOLIO_AUTO_SCHEDULE_MAX_IDLE_BACKOFF_MS,
    initialIdleBackoffMs,
  )
  let timer: ReturnType<typeof setInterval> | undefined
  let inFlight = false
  let wake: PortfolioAutoScheduleWake | undefined
  let failedSignature: string | undefined
  let failedAt = 0
  let lastState: PortfolioAutoScheduleState | undefined
  /** Durable scheduling-state fingerprint recorded by the last scan. */
  let lastScanState: string | undefined
  /** Result of the last idle scan, replayed while the backoff suppresses a rescan. */
  let idleResult: Pick<PortfolioAutoScheduleTickResult, 'status' | 'candidates' | 'unschedulable' | 'message'> | undefined
  /** When the next filesystem sweep is allowed while the fingerprint is unchanged. */
  let nextScanAt = 0
  /** Fingerprint of the last logged unschedulable set, so the log line is not repeated every tick. */
  let lastUnschedulableSignature: string | undefined
  let idleBackoffMs = initialIdleBackoffMs
  /**
   * One coalescing queue per scheduler: the controller is the only recipient,
   * and the shared layer keeps at most one card per
   * `(lane, feature, action)` key and re-checks the version right before
   * delivery.
   */
  const notifications = new SessionNotificationQueue(deps.runtime.deliver, () => new Date(now()))

  function publish(
    status: PortfolioAutoScheduleTickStatus,
    candidates: readonly PortfolioAutoScheduleCandidate[],
    message: string,
    unschedulable: readonly PortfolioAutoScheduleUnschedulable[] = [],
  ): PortfolioAutoScheduleTickResult {
    const waiting = wake !== undefined && wake.attempts > 0 && candidates.length > 0
    lastState = {
      status,
      awaitingStart: waiting,
      wakeAttempts: wake?.attempts ?? 0,
      maxWakeAttempts,
      ...(wake === undefined ? {} : { lastWokenAt: new Date(wake.lastPromptedAt).toISOString() }),
      ...(waiting && wake !== undefined && wake.attempts < maxWakeAttempts
        ? { nextRetryAt: new Date(wake.lastPromptedAt + wakeRetryMs).toISOString() }
        : {}),
      candidates: [...candidates],
      unschedulable: [...unschedulable],
      message,
    }
    return { status, candidates: [...candidates], unschedulable: [...unschedulable], message }
  }

  /** Forget every per-signature and per-fingerprint memo. */
  function resetSchedulingState(): void {
    wake = undefined
    lastUnschedulableSignature = undefined
    failedSignature = undefined
    lastScanState = undefined
    idleResult = undefined
    nextScanAt = 0
    idleBackoffMs = initialIdleBackoffMs
  }

  /**
   * Remember an idle sweep and delay the next unconditional filesystem scan by
   * the current backoff, doubling it for the following one.
   */
  function recordIdleScan(
    stamp: string,
    result: Pick<PortfolioAutoScheduleTickResult, 'status' | 'candidates' | 'unschedulable' | 'message'>,
    windowMs?: number,
  ): PortfolioAutoScheduleTickResult {
    lastScanState = stamp
    idleResult = result
    nextScanAt = now() + (windowMs ?? idleBackoffMs)
    idleBackoffMs = Math.min(idleBackoffMs * 2, maxIdleBackoffMs)
    return result
  }

  async function tick(input: { signal?: AbortSignal } = {}): Promise<PortfolioAutoScheduleTickResult> {
    input.signal?.throwIfAborted()
    const authority = (await deps.authorities.read()).authority
    if (authority === undefined || authority.status !== 'active') {
      resetSchedulingState()
      return publish(
        'inactive',
        [],
        'No active Portfolio Controller run authority; automatic scheduling is inactive.',
      )
    }
    const controller = (await deps.controller.read()).controller
    if (controller === undefined) {
      resetSchedulingState()
      return publish(
        'no-controller',
        [],
        'No Portfolio Controller Session is recorded yet; automatic scheduling waits for it.',
      )
    }
    portfolioControllerScopes.set(controller.sessionId)
    const live = deps.runtime.agent(controller.sessionId)
    if (live !== undefined && live.status !== 'idle') {
      // Do not overwrite the readable state: the last scan still says whether
      // a wake is waiting for this controller to start a run.
      return {
        status: 'busy',
        candidates: [],
        unschedulable: [],
        message: 'The Portfolio Controller is busy with its current turn; the next sweep will retry.',
      }
    }
    // A cold controller is still a valid scanner: the explicit-root Workspace
    // binding only needs its Session id, and the queued prompt resumes it.
    const agent = live ?? ({ id: SessionId(controller.sessionId) } as Agent)
    // These two records are small JSON files and are read on every tick: their
    // change is what invalidates the idle backoff. The per-feature `spec.md`
    // and `issues/` readiness scan below is the expensive part we are gating.
    const runState = await deps.runs.read()
    const grantState = await deps.grants.read()
    const stamp = schedulingStateStamp(authority, controller.sessionId, runState, grantState)
    if (stamp !== lastScanState) idleBackoffMs = initialIdleBackoffMs
    if (idleResult !== undefined && stamp === lastScanState && now() < nextScanAt) {
      return {
        status: idleResult.status,
        candidates: idleResult.candidates.map(candidate => ({ ...candidate, ready: [...candidate.ready] })),
        unschedulable: idleResult.unschedulable.map(row => ({ ...row })),
        message: idleResult.message,
      }
    }
    const scan = await scanPortfolioAutoSchedule({
      authority,
      agent,
      workspace: deps.workspace,
      tasks: deps.tasks,
      runs: { read: async () => runState },
      grants: { read: async () => grantState },
      ...(deps.leaseActive === undefined ? {} : { leaseActive: deps.leaseActive }),
      ...(deps.hasSpec === undefined ? {} : { hasSpec: deps.hasSpec }),
      ...(deps.isArchived === undefined ? {} : { isArchived: deps.isArchived }),
      ...(deps.dependencyReaders === undefined ? {} : { dependencyReaders: deps.dependencyReaders }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    // Name the unschedulable features in the log too, once per changed set:
    // "nothing to run" without the reason is exactly the silent skip this
    // check exists to remove.
    if (scan.unschedulable.length > 0) {
      const unschedulableSignature = scan.unschedulable
        .map(row => `${row.workspace}\u0000${row.feature}\u0000${row.schedulability.reason}`)
        .join('\n')
      if (unschedulableSignature !== lastUnschedulableSignature) {
        lastUnschedulableSignature = unschedulableSignature
        deps.runtime.warn(
          'superagent: some features inside the authorized scope cannot be scheduled: '
            + scan.unschedulable.map(row => `${row.workspace} ${row.feature}: ${row.schedulability.reason}`).join('; ')
            + `. ${scan.message}`,
        )
      }
    } else {
      lastUnschedulableSignature = undefined
    }
    // A real graph defect must reach the person who can edit the tickets, not
    // just the log: leave one structured repair request for the Domain Lead.
    // A ledger failure is logged and never stops the sweep.
    try {
      await recordDependencyGraphRepairs({
        unschedulable: scan.unschedulable,
        requestedBy: controller.sessionId,
        ...(deps.repairRequests === undefined ? {} : { store: deps.repairRequests }),
        now: now(),
      })
    } catch (error) {
      deps.runtime.warn('superagent: recording a dependency-graph repair request failed', error)
    }
    const signature = signatureOf(authority, scan.candidates)
    if (scan.candidates.length === 0) {
      wake = undefined
      return recordIdleScan(stamp, publish('no-candidates', [], scan.message, scan.unschedulable))
    }
    // A changed candidate set (a delegation appeared, a run ended, a newly
    // ready Task arrived) or a new authority is a new signature: the wake
    // attempt count starts over.
    if (wake !== undefined && wake.signature !== signature) wake = undefined
    if (wake !== undefined) {
      if (wake.attempts >= maxWakeAttempts) {
        return recordIdleScan(
          stamp,
          publish(
            'woken-not-started',
            scan.candidates,
            `The Portfolio Controller was woken ${wake.attempts} time(s) for ${scan.candidates.length} ready `
              + 'feature(s) but has not delegated them. Retries for this candidate set are exhausted; a new grant, '
              + 'a changed candidate set or a Host restart wakes it again.',
            scan.unschedulable,
          ),
        )
      }
      if (now() - wake.lastPromptedAt < wakeRetryMs) {
        const result = publish(
            'already-prompted',
            scan.candidates,
            `The Portfolio Controller was woken for ${scan.candidates.length} ready feature(s) `
              + `(attempt ${wake.attempts} of ${maxWakeAttempts}) but has not delegated them yet; the Host will retry at `
              + `${new Date(wake.lastPromptedAt + wakeRetryMs).toISOString()}.`,
          scan.unschedulable,
        )
        // Back off exactly until the retry instant: no rescans meanwhile, and
        // the retry itself still happens on time.
        return recordIdleScan(stamp, result, wake.lastPromptedAt + wakeRetryMs - now())
      }
    }
    if (signature === failedSignature && now() - failedAt < WAKE_FAILURE_RETRY_MS) {
      idleResult = undefined
      return publish(
        'failed',
        scan.candidates,
        'The previous wake for this exact candidate set could not be delivered; retrying later.',
        scan.unschedulable,
      )
    }
    // The card's version and read time describe exactly the live candidate
    // snapshot the scan in this tick read, captured when the card is generated
    // (never a value remembered from an earlier tick or event). The scheduler's
    // clock is Date.now by default.
    const capturedAt = new Date(now()).toISOString()
    const notification: SessionNotificationInput = {
      ...buildPortfolioAutoScheduleNotification({
        authority,
        controllerSessionId: controller.sessionId,
        candidates: scan.candidates,
        unschedulable: scan.unschedulable,
        language: deps.language ?? 'en',
        capturedAt,
      }),
      // Re-check the durable facts the card was built from immediately before
      // delivery: a revoked / replaced authority or a rebound controller makes
      // the queued card stale instead of waking the wrong Session.
      validate: async () => {
        const current = (await deps.authorities.read()).authority
        if (current === undefined || current.status !== 'active') return false
        if (current.id !== authority.id || current.updatedAt !== authority.updatedAt) return false
        const recorded = (await deps.controller.read()).controller
        return recorded?.sessionId === controller.sessionId
      },
    }
    const enqueued = notifications.enqueue({
      target: { sessionId: controller.sessionId, kind: 'agent' },
      notification,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    const flushed = enqueued.queued
      ? await notifications.flush()
      : { delivered: [], skipped: [] }
    const delivered = flushed.delivered.find(entry => (
      entry.target.sessionId === controller.sessionId && entry.card.ver === notification.version
    ))
    if (delivered === undefined) {
      const failure = enqueued.queued
        ? (flushed.skipped.find(entry => entry.key === enqueued.key) ?? { reason: 'skipped', error: undefined })
        : { reason: enqueued.reason ?? 'not-queued', error: undefined }
      const detail = 'error' in failure && failure.error !== undefined ? `: ${failure.error}` : ''
      const reason = `${failure.reason}${detail}`
      failedSignature = signature
      failedAt = now()
      deps.runtime.warn(
        `superagent: waking the Portfolio Controller to auto-schedule failed (${reason})`,
      )
      idleResult = undefined
      return publish(
        'failed',
        scan.candidates,
        `Could not wake the Portfolio Controller (${reason}).`,
        scan.unschedulable,
      )
    }
    wake = {
      signature,
      attempts: (wake?.attempts ?? 0) + 1,
      lastPromptedAt: now(),
    }
    failedSignature = undefined
    // A delivered prompt is not an idle state: clear the replayed result so the
    // next tick rescans instead of replaying the pre-wake view.
    lastScanState = stamp
    idleResult = undefined
    nextScanAt = 0
    idleBackoffMs = initialIdleBackoffMs
    return publish(
      'prompted',
      scan.candidates,
      `Woke the Portfolio Controller to schedule ${scan.candidates.length} ready feature(s) `
        + `(attempt ${wake.attempts} of ${maxWakeAttempts}); it has not delegated them yet.`,
      scan.unschedulable,
    )
  }

  function runTick(): void {
    // Piggyback periodic work on the interval that already exists. It runs
    // even while a sweep is in flight, so a slow scan cannot starve it, and
    // its failure is logged without affecting scheduling.
    if (deps.onTick !== undefined) {
      void Promise.resolve()
        .then(() => deps.onTick?.())
        .catch((error: unknown) => {
          deps.runtime.warn('superagent: a periodic scheduler hook failed', error)
        })
    }
    if (inFlight) return
    inFlight = true
    void tick()
      .catch((error: unknown) => {
        deps.runtime.warn('superagent: Portfolio Controller auto-schedule sweep failed', error)
      })
      .finally(() => {
        inFlight = false
      })
  }

  return {
    tick,
    snapshot() {
      return lastState
    },
    start() {
      if (timer !== undefined) return
      timer = setInterval(runTick, intervalMs)
      timer.unref?.()
      runTick()
    },
    stop() {
      notifications.stop()
      if (timer === undefined) return
      clearInterval(timer)
      timer = undefined
    },
  }
}
