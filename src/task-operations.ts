/**
 * Task ticket operations for the bound Domain Lead.
 *
 * Reads `.scratch/<feature>/issues/*.md`, derives the execution/readiness
 * view, and mutates only the plugin-owned execution fields and the
 * `## Executions` section. Ticket access is serialized per Workspace and
 * written atomically; the Workspace Domain Lead binding is always resolved
 * through T02's Workspace operations, never reimplemented here.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { WorkspaceOperations } from './workspace-operations.js'
import { notifySchedulingWake } from './scheduling-wake.js'
import { notifyFeatureChanged } from './notification-observer.js'
import type { SchedulingChangeKind } from './scheduling-wake.js'
import {
  DEFAULT_EXECUTION_STATE,
  EXECUTION_STATES,
  PREREQUISITE_DROPPED_REFERENCE_PREFIX,
  REPORT_STATUSES,
  RESOLUTION_DISPOSITIONS,
  appendExecutionAnswer,
  appendExecutionCancellation,
  appendExecutionPrerequisiteDropped,
  appendExecutionReport,
  appendExecutionResolution,
  bugTextSimilarity,
  isBugKind,
  isNoRegression,
  normalizeReportNeeds,
  normalizeNumberKey,
  normalizeTicketExternalReference,
  upsertExternalReference,
  parseRegressionReference,
  parseTicketContent,
  renderBugTicket,
  ticketExternalKey,
  ticketSlug,
  writeExecutionState,
} from './task-tickets.js'
import {
  conflictingReportNeeds,
  authorizationNeedYouRow,
  deriveTaskStage,
  deriveWaitingOn,
  derivedNeedYouRowOwner,
  isWorkerReportEntry,
  latestWorkerReportEntry,
  needYouOwner,
  needYouRowHint,
  needYouTicketKind,
  orchestratorFailureNeedYouRow,
  runDispatchFailedNeedYouRow,
  runNeedsDecisionNeedYouRow,
} from './task-stage.js'
import type { AuthorizationReadyTask, NeedYouOwner, NeedYouRowKind, TaskBlockedCause, TaskStage, TaskWaitingOn } from './task-stage.js'
import { markSlotWaiting, runSlotCapacityFacts, runSlotsSaturated } from './task-slot-waits.js'
import { hostLanguage } from './host-language.js'
import type { HostLanguage } from './host-language.js'
import { isFeatureArchiveDirectoryName, isFeatureArchived } from './feature-archive.js'
import { isVerificationReference } from './task-verification.js'
import {
  clearOrchestratorFailures,
  materialiseFixedOrchestratorAtFinalisation,
  readFixedOrchestrator,
  readOrchestratorFailures,
} from './orchestrator.js'
import { PortfolioControllerStore } from './portfolio-controller.js'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { OrchestratorFailureRecord } from './orchestrator.js'
import { WorkspaceRunStore, workspaceRunStateKey } from './workspace-run.js'
import { IntegrationQueueStore } from './integration-queue.js'
import { stalledVerifyLockHolders, VerifyLockStore } from './verify-lock.js'
import type { VerifyLockHolder } from './verify-lock.js'
import { liveRunControl, requestTaskHardStop } from './workspace-run/run-control.js'
import type { WorkspaceRunRecord } from './workspace-run.js'
import { FinalReviewStore, finalReviewStateKey } from './final-review.js'
import type { FinalReviewRecord } from './final-review.js'
import { convergeRunAfterReviewPass, reviewPassConvergesRun } from './workspace-run/run-state.js'
import type {
  ExecutionEntry,
  ExecutionState,
  ImportedBugVerdict,
  ParsedTicket,
  ReportNeed,
  ReportStatus,
  TextSize,
  TicketExternalReference,
  TicketVerifyDirective,
} from './task-tickets.js'
import { missingRegressionEvidence } from './task-packet-operations.js'
import {
  CauseAttributionError,
  normalizeCause,
  normalizeCauseFiles,
} from './cause-attribution.js'
import type { CauseValue } from './cause-attribution.js'
import {
  EXPERIENCE_TIMEOUT_MS,
  experienceCauseForRunStop,
  experienceRecordsFromRepairs,
  rankExperienceRecords,
  renderExperienceHint,
  renderExperienceSummary,
  summarizeExperience,
  withExperienceTimeout,
} from './experience-injection.js'
import type {
  ExperienceMatch,
  ExperienceRecord,
} from './experience-injection.js'
import { RepairRequestStore } from './repair-requests.js'
import type { RepairRequestState } from './repair-requests.js'
import { BatchStore } from './batch-authorization.js'
import type { BatchRecord } from './batch-authorization.js'
import { RunGrantStore, activeRunGrant } from './run-grant.js'
import type { RunGrantState } from './run-grant.js'
import { PortfolioRunAuthorityStore, runAuthorityCovers } from './portfolio-run-authority.js'
import type { PortfolioRunAuthorityRecord } from './portfolio-run-authority.js'
import {
  HumanDecisionStore,
  normalizeHumanDecisionOptions,
  upsertAuthorizationDecision,
  upsertHumanDecision,
} from './human-decisions.js'
import type {
  HumanDecisionOption,
  HumanDecisionRequest,
  HumanDecisionSourceKind,
} from './human-decisions.js'

/** Stable failure codes for Task operations. */
export type TaskOperationErrorCode =
  | 'invalid-request'
  | 'invalid-feature'
  | 'invalid-task-id'
  | 'task-not-found'
  | 'task-id-ambiguous'
  | 'feature-not-found'
  | 'invalid-execution-state'
  | 'invalid-transition'
  | 'invalid-worker'
  | 'invalid-report'
  | 'invalid-bug-report'
  | 'invalid-regression-of'
  | 'invalid-external'
  | 'task-not-cancellable'
  | 'workspace-changed'

/** Typed Task operation failure. */
export class TaskOperationError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable reason.
   * @param details - optional structured facts.
   */
  constructor(
    readonly code: TaskOperationErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'TaskOperationError'
  }
}

/** One resolved or unresolved `Blocked by` reference. */
export interface TaskBlockerView {
  raw: string
  resolved: boolean
  taskId?: string
  title?: string
  execution?: string
  reason?: string
}

/** One unresolved blocker as reported to callers. */
export interface TaskUnresolvedBlocker {
  raw: string
  reason: string
}

/** Readiness classification for one Task. */
export type TaskEligibility = 'ready' | 'waiting' | 'ineligible' | 'not-pending'

/** One Task as the model-facing tool sees it. */
export interface TaskView {
  id: string
  feature: string
  number: string
  title: string
  file: string
  triageStatus?: string
  /**
   * Recognized `**Docs domain:**` values of the ticket, in the order written.
   * Absent when the ticket has no such line or names no legal domain; the
   * schedulability verdict names that defect, admission never changes for it.
   */
  docsDomain?: string[]
  kind?: string
  regressionOf?: string
  phenomenon?: string
  reproduction?: string
  expected?: string
  actual?: string
  originatingTask?: string
  execution: string
  worker: string
  reportsSummary: string
  blockedBy: string
  blockers: TaskBlockerView[]
  unresolvedBlockers: TaskUnresolvedBlocker[]
  /** Explicit `**Verify:** skip` directive from the ticket body, when present. */
  verify?: TicketVerifyDirective
  executionEntries: ExecutionEntry[]
  externals: TicketExternalReference[]
  /**
   * Measured size of the whole ticket file, taken from the parser that already
   * read it. The hygiene sweep reads only `lines` (the 60-line budget); an
   * older Host may omit the field, so a consumer must treat it as optional.
   */
  size?: TextSize
  eligibility: TaskEligibility
  ready: boolean
  reasons: string[]
  errors: string[]
  /** Pure derived stage; `waiting` is self-healing and never a person row. */
  stage: TaskStage
  /** What a person must still do; present only when stage is `person`. */
  waitsFor?: ReportNeed
  /**
   * The self-healing condition this ticket waits for; present exactly when
   * `stage` is `waiting`. A waiting ticket is never a `need_you` row: the
   * dependency graph / feature graph / Worker capacity will resolve it.
   */
  waitingOn?: TaskWaitingOn
  /**
   * Why a `blocked` ticket is blocked, when its latest Execution entry carries
   * the Host's marker: a failed post-integration verification (retry the
   * verification only) or an aborted merge conflict (resolve it, then requeue
   * the integration). Absent for every other execution state and for a Worker
   * blocked/failed Report.
   */
  blockedCause?: TaskBlockedCause
  /** Structured needs declared by the latest Worker Report, when any. */
  needs?: ReportNeed[]
}

/**
 * Whether a ticket is still a draft, i.e. not finalised.
 *
 * A draft is not part of the current Task set: it is excluded from the ready
 * frontier (it is never `pending`/`ready`), from automatic scheduling, and from
 * the overall-review gate. The Domain Lead finalises it with `set_execution`
 * (`draft -> pending`), which puts it back onto the ready frontier and back
 * into the review gate. Keeping this predicate here (rather than re-spelling
 * `execution === 'draft'` in every gate) is what keeps those decisions aligned.
 * @param task - any ticket-like shape carrying an execution state.
 * @returns true only for a draft ticket.
 */
export function isDraftTask(task: Pick<TaskView, 'execution'>): boolean {
  return task.execution === 'draft'
}

/**
 * One live, unfinalised (`draft`) ticket found by {@link scanDraftTickets}.
 *
 * This is a read-only observation of the real ticket file, never a ticket
 * view or a stored record: the Domain Lead reminder derives its todo list
 * from these snapshots on every check.
 */
export interface DraftTicketSnapshot {
  /** Workspace root the ticket belongs to, as passed to the scan. */
  workspace: string
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** Feature-qualified Task id (`<feature>/<NN>`). */
  task: string
  /** SHA-256 hex digest of the real ticket file content. */
  contentVersion: string
}

/**
 * Content version of one draft ticket: a deterministic fingerprint of the
 * exact ticket file bytes read from disk.
 *
 * Any content change (title, body, checklist, execution fields, reports)
 * yields a different version, so the Domain Lead reminder can treat a changed
 * ticket as a new todo while the same content stays deduplicated.
 * @param content - the ticket file content as read from disk.
 * @returns a SHA-256 hex digest of the content.
 */
export function draftTicketContentVersion(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

/**
 * Read-only scan of every `draft` ticket in the active, unarchived features of
 * one Workspace.
 *
 * It reads the real ticket files under `.scratch/<feature>/issues/*.md` and
 * uses the same draft rule as every Task view (`**Execution:** draft` or the
 * absent field, which defaults to `draft`). Features are limited to the live
 * directories returned by `featureDirectories`, so `.scratch/archive/` is
 * never entered; a feature carrying an `.archive.json` marker (cold-stored or
 * legacy marker-only) is excluded as archived and a deleted feature has no
 * live directory to scan. It never opens the cold store, never creates a
 * missing `.scratch`, never writes or repairs any file, and never changes
 * `needYou` rows, owners or hints.
 * @param workspaceRoot - canonical Workspace root.
 * @returns the current draft snapshots sorted by Task id, or an empty list
 *   when the Workspace has no `.scratch` directory.
 */
export async function scanDraftTickets(workspaceRoot: string): Promise<DraftTicketSnapshot[]> {
  const workspace = typeof workspaceRoot === 'string' ? workspaceRoot.trim() : ''
  if (workspace === '') return []
  const drafts: DraftTicketSnapshot[] = []
  for (const name of await featureDirectories(workspace)) {
    let feature: string
    try {
      feature = normalizeFeature(name)
    } catch {
      continue
    }
    if (await isFeatureArchived(workspace, feature)) continue
    let tickets: LoadedTicket[]
    try {
      tickets = await loadTickets(workspace, feature)
    } catch (error) {
      // A feature directory without an issues directory is not an error for a
      // read-only draft scan: it simply has no draft tickets.
      if (error instanceof TaskOperationError && error.code === 'feature-not-found') continue
      throw error
    }
    for (const ticket of tickets) {
      const execution = ticket.parsed.execution ?? DEFAULT_EXECUTION_STATE
      if (!isDraftTask({ execution })) continue
      drafts.push({
        workspace,
        feature,
        task: `${feature}/${ticket.number}`,
        contentVersion: draftTicketContentVersion(ticket.content),
      })
    }
  }
  return drafts.sort((left, right) => left.task.localeCompare(right.task))
}

/**
 * Split a ticket list into the finalised Task set and the excluded drafts.
 *
 * The finalised set is what the overall review, the run completion gate and
 * the feature-state stage look at; drafts stay visible (and are listed in the
 * closeout) but never block those decisions.
 * @param tasks - the feature's ticket views.
 * @returns the finalised tickets and the draft tickets, each in input order.
 */
export function partitionFinalisedTasks<T extends Pick<TaskView, 'execution'>>(
  tasks: readonly T[],
): { finalised: T[]; drafts: T[] } {
  const finalised: T[] = []
  const drafts: T[] = []
  for (const task of tasks) {
    if (isDraftTask(task)) drafts.push(task)
    else finalised.push(task)
  }
  return { finalised, drafts }
}

/**
 * One `need-you` row: a person-stage Task plus the Host's structural row kind,
 * its one-sentence guidance, and the owner derived from that kind.
 * `rowKind`, `hint` and `owner` are additive fields the Client prefers; an
 * older Host simply omits them (the Client then reads the row as `human`).
 */
export interface NeedYouTaskRow extends TaskView {
  /** Whether the row is a real ticket or derived run / orchestrator state. */
  rowKind: NeedYouRowKind
  /** "Why a person + what to do", generated in the Host language. */
  hint: string
  /**
   * Who should act on this row, derived from the row's guidance kind by the
   * one kind → owner map in `task-stage.ts`: a human decision (a
   * `needs-decision` ticket, a major repair request, an authorization) or the
   * Domain Lead's own work (blocked / conflict / ... / other derived rows).
   * The `orchestrator-failure:<feature>` derived row is the one row-level
   * exception: it is owned by `human` (see `derivedNeedYouRowOwner`).
   */
  owner: NeedYouOwner
}

/** Input common to read operations. */
export interface TaskQueryInput {
  agent: Agent
  feature: string
  signal?: AbortSignal
  /**
   * Explicit Workspace root for a Portfolio Controller call: the controller is
   * never bound to a Workspace and never resolves a root from its cwd. A bound
   * Domain Lead omits it and keeps the cwd binding.
   */
  workspace?: string
  /**
   * Read the feature's cold-stored `issues/` under `.scratch/archive/<feature>/`
   * instead of the live directory. The read-only feature-state projection sets
   * it for an archived feature so its explicit single-feature read still
   * reports the real tickets; every model-facing operation leaves it unset.
   */
  archived?: boolean
  /**
   * Worker-slot availability for this read, when the caller already knows it.
   *
   * `false` marks every ready pending ticket as waiting on a slot
   * (`waitingOn: { kind: 'slot', ref: '' }`); `true` keeps them ready. Omitted
   * derives the fact from the feature's live run record: a saturated
   * `maxConcurrent` marks the remaining ready pending tickets instead of
   * leaving them `idle` (never a fake wait when a slot is free).
   */
  slotAvailable?: boolean
}

/** Result of listing a feature's Tasks. */
export interface TaskListResult {
  workspace: string
  feature: string
  tasks: TaskView[]
}

/**
 * Input for the read-only, explicitly addressed ticket listing the
 * cross-Workspace feature-state projection uses.
 */
export interface TaskProjectionListInput {
  /** Explicit Workspace root; never resolved from the calling Session's cwd. */
  workspace: string
  feature: string
  signal?: AbortSignal
  /** Read the cold-stored `.scratch/archive/<feature>/issues/` copy. */
  archived?: boolean
}

/** Result of reading the ready frontier. */
export interface TaskReadinessResult extends TaskListResult {
  ready: string[]
  ineligible: string[]
  /**
   * Non-blocking warnings from the readiness derivation. Write scopes no
   * longer gate scheduling, so a missing or unparseable `**写范围：**` field
   * produces no warning; the field is kept for callers that read it.
   */
  warnings?: string[]
}

/**
 * Why one feature needs a run, in the fixed order the entry predicates report
 * it: a pending ready Task, a Task in `review` waiting for this run's
 * integration step, or a `blocked` Task whose latest Execution entry is a
 * failed post-integration verification waiting for a verification-only re-run.
 *
 * A conflict-class blocked Task is deliberately absent: reaching the same
 * merge again would only repeat the conflict, so the Domain Lead first
 * resolves it and runs the explicit `requeue_integration` action, which moves
 * the Task back to `review` and therefore onto the `awaiting-integration`
 * trigger.
 */
export type FeatureRunTrigger = 'ready' | 'awaiting-integration' | 'verification-retry'

/**
 * The run-entry signals of one feature, derived from the same readiness
 * frontier `TaskOperations.readiness` returns.
 *
 * This is the one predicate the Portfolio Controller `delegate`, the Domain
 * Lead `run-requirement` and the Host automatic scheduler share: a feature can
 * start a run when at least one trigger matched, even when no pending Task is
 * ready. The ready list keeps its old meaning (pending, unblocked Tasks only);
 * the other two lists explain why a run is still needed without one. A
 * conflict-class blocked Task matches none of the three: the explicit
 * `requeue_integration` declaration is what moves it to `review`, so a run
 * never repeats the same conflict on its own.
 */
export interface FeatureRunIntent {
  /** True when at least one trigger matched. */
  needsRun: boolean
  /** Matched triggers in their fixed output order. */
  triggers: FeatureRunTrigger[]
  /** Ready pending Task ids — the same set `TaskReadinessResult.ready` carries. */
  ready: string[]
  /** Tasks in `review` that the run's existing integration step can integrate. */
  awaitingIntegration: string[]
  /** Verification-failed `blocked` Tasks the run's existing retry step can re-verify. */
  verificationRetry: string[]
}

/**
 * The latest Execution entry of one Task, matching the integration gate's
 * "latest wins" rule (ties go to the later entry).
 * @param entries - the Task's append-only Execution entries.
 * @returns the highest-numbered entry, or undefined for a Task without one.
 */
function latestExecutionEntry(entries: readonly ExecutionEntry[]): ExecutionEntry | undefined {
  let latest: ExecutionEntry | undefined
  for (const entry of entries) {
    if (latest === undefined || entry.execution >= latest.execution) latest = entry
  }
  return latest
}

/**
 * Whether a Task's result is already part of the requirement branch.
 *
 * A `done` Task is terminal, and the integration marker
 * (`Status: done`, `Reference: integration:<task>`) proves the merge landed.
 * Either way the integration result is never rolled back, so cancel refuses
 * it and points at a corrective ticket instead.
 * @param task - one Task view.
 * @returns true for a merged / already done Task.
 */
function isMergedTicket(task: Pick<TaskView, 'id' | 'execution' | 'executionEntries'>): boolean {
  if (task.execution === 'done') return true
  return task.executionEntries.some(entry => (
    entry.status === 'done' && entry.reference === `integration:${task.id}`
  ))
}

/**
 * Whether a Task is `blocked` by the post-integration verification gate: its
 * latest Execution entry is a blocked entry written by that gate. Such a Task
 * needs only a verification re-run, never a new Worker dispatch.
 * @param task - one Task view.
 * @returns true for a verification-failed blocked Task.
 */
export function isVerificationRetryTask(task: TaskView): boolean {
  if (task.execution !== 'blocked') return false
  const latest = latestExecutionEntry(task.executionEntries)
  return latest !== undefined
    && latest.status === 'blocked'
    && isVerificationReference(latest.reference)
}

/**
 * Prefix of the Execution `Reference` an integration writes when a merge
 * conflict aborted the merge. It distinguishes a conflict-blocked ticket from
 * a verification-failed one and from every other blocked ticket.
 */
export const INTEGRATION_CONFLICT_REFERENCE_PREFIX = 'integration-conflict:'

/**
 * Prefix of the Execution `Reference` the explicit `requeue_integration`
 * action writes when the Domain Lead declares a merge conflict resolved.
 */
export const INTEGRATION_REQUEUE_REFERENCE_PREFIX = 'integration-requeue:'

/**
 * Execution `Status` of the readable record the `requeue_integration` action
 * appends. It names a Domain Lead declaration, never a Worker Report, so the
 * latest Worker Report stays the done Report integration needs.
 */
export const REQUEUE_EXECUTION_STATUS = 'requeued'

/**
 * Execution `Status` of the readable record the `retry` action appends when a
 * failed Task is reset to `pending`. It names an explicit retry declaration,
 * never a Worker Report, so the latest failed Worker Report stays in history.
 */
export const RETRY_EXECUTION_STATUS = 'retried'

/**
 * Prefix of the Execution `Reference` the explicit `retry` action writes. The
 * suffix names the Feature-qualified Task id and the retry entry's own
 * Execution number (`retry:<feature>/<NN>#<N>`), so a later retry round never
 * deduplicates against an earlier one.
 */
export const RETRY_REFERENCE_PREFIX = 'retry:'

/**
 * Classify why a `blocked` ticket is blocked from its latest Execution entry.
 *
 * Only the Host's own markers count: the verification gate's
 * `verification:<task>` reference and integration's aborted-merge
 * `integration-conflict:<task>` reference. A requeue declaration
 * (`Status: requeued`, `integration-requeue:<task>`) also keeps the ticket in
 * the conflict class when a later run stop moves it from `review` back to
 * `blocked` before the retried integration happened, so the Domain Lead can
 * declare it again instead of falling back to the old fake `running` hop.
 * A Worker's blocked/failed Report and any other integration stop have no
 * cause here.
 * @param execution - the ticket's `**Execution:**` value.
 * @param entries - the ticket's append-only Execution entries.
 * @returns the blocked cause, or undefined when the latest entry is not one.
 */
export function taskBlockedCause(
  execution: string,
  entries: readonly ExecutionEntry[],
): TaskBlockedCause | undefined {
  if (execution !== 'blocked') return undefined
  // The cancellation cascade's marker is sticky against the hard-stopped
  // Worker's own follow-up blocked Report (the Worker may append a
  // worker-session entry after the cascade entry): the ticket must keep naming
  // why it can never run. A later non-Worker entry (a human answer, resolve,
  // integration or verification marker) takes over: only a ticket that leaves
  // `blocked` drops the cause entirely.
  const latest = latestExecutionEntry(entries)
  if (latest === undefined) return undefined
  const dropEntry = entries
    .filter(entry => (
      typeof entry.reference === 'string'
      && entry.reference.startsWith(PREREQUISITE_DROPPED_REFERENCE_PREFIX)
    ))
    .reduce<ExecutionEntry | undefined>(
      (best, entry) => best === undefined || entry.execution > best.execution ? entry : best,
      undefined,
    )
  if (dropEntry !== undefined) {
    const later = entries.filter(entry => entry.execution > dropEntry.execution)
    if (later.every(entry => isWorkerReportEntry(entry))) return 'prerequisite-dropped'
  }
  const reference = typeof latest.reference === 'string' ? latest.reference : ''
  if (latest.status === 'blocked' && isVerificationReference(reference)) return 'verification-failed'
  if (latest.status === 'blocked' && reference.startsWith(INTEGRATION_CONFLICT_REFERENCE_PREFIX)) {
    return 'integration-conflict'
  }
  if (latest.status === REQUEUE_EXECUTION_STATUS
    && reference.startsWith(INTEGRATION_REQUEUE_REFERENCE_PREFIX)) return 'integration-conflict'
  return undefined
}

/**
 * Whether one Task is blocked only because an integration merge conflicted.
 * Such a Task needs a person to resolve the conflict and the Domain Lead to
 * declare it resolved through `requeue_integration`; it is never a run entry
 * on its own.
 * @param task - one Task view (or the same two fields).
 * @returns true for a conflict-class blocked Task.
 */
export function isIntegrationConflictBlockedTask(
  task: Pick<TaskView, 'execution' | 'executionEntries'>,
): boolean {
  return taskBlockedCause(task.execution, task.executionEntries) === 'integration-conflict'
}

/**
 * Derive one feature's run-entry signals from its readiness frontier.
 *
 * Pure: no I/O, no mutation. `ready` is copied from the readiness result so a
 * caller that only has the ready-id list (and no Task views) still gets the
 * old pending-ticket predicate; the two non-ready triggers need the Task views.
 * @param readiness - the `TaskOperations.readiness` result, or the same shape.
 * @returns the matched triggers and the Task ids behind each one.
 */
export function featureRunIntent(readiness: Pick<TaskReadinessResult, 'ready' | 'tasks'>): FeatureRunIntent {
  const ready = [...readiness.ready]
  const awaitingIntegration = readiness.tasks
    .filter(task => task.execution === 'review')
    .map(task => task.id)
  const verificationRetry = readiness.tasks
    .filter(task => isVerificationRetryTask(task))
    .map(task => task.id)
  const triggers: FeatureRunTrigger[] = []
  if (ready.length > 0) triggers.push('ready')
  if (awaitingIntegration.length > 0) triggers.push('awaiting-integration')
  if (verificationRetry.length > 0) triggers.push('verification-retry')
  return {
    needsRun: triggers.length > 0,
    triggers,
    ready,
    awaitingIntegration,
    verificationRetry,
  }
}

/**
 * Whether one feature needs a new run right now: a ready pending Task, a
 * reviewed Task awaiting integration, or a verification-failed blocked Task.
 *
 * The three run entries (Portfolio Controller `delegate`, Domain Lead
 * `run-requirement`, Host automatic scheduling) all call this function; none
 * of them re-derives the predicate.
 * @param readiness - the `TaskOperations.readiness` result, or the same shape.
 * @returns true when the feature has at least one runnable trigger.
 */
export function featureNeedsRun(readiness: Pick<TaskReadinessResult, 'ready' | 'tasks'>): boolean {
  return featureRunIntent(readiness).needsRun
}

/**
 * Why the derived `authorization` decision gate answered as it did
 * (human-friendly-notifications/05).
 *
 * `needs-authorization` is the only reason that produces a human request; the
 * others are the documented "no new notification" outcomes, and
 * `state-unreadable` is the fail-closed answer when the three authorization
 * records cannot be read.
 */
export type TaskAuthorizationDecisionReason =
  | 'needs-authorization'
  | 'covered'
  | 'revoked'
  | 'no-run-needed'
  | 'no-spec'
  | 'state-unreadable'

/**
 * The human decision request of a feature's derived `authorization` need-you
 * row, as the notification observer reads it.
 *
 * `needed` mirrors the row: true exactly when the feature needs a run, carries
 * a `spec.md`, no effective authorization (run authority, pending / started
 * batch item or issued / started run grant) covers it, and the person did not
 * already revoke it. The request is present only when `needed`: the system
 * wrote it into the human-decision ledger from the authorization scope, and
 * writing it grants nothing.
 */
export interface TaskAuthorizationDecision {
  workspace: string
  feature: string
  needed: boolean
  reason: TaskAuthorizationDecisionReason
  /** The system-written request; present only when `needed`. */
  request?: HumanDecisionRequest
}

/** Result of the workspace-wide person-stage query. */
export interface TaskNeedYouResult {
  workspace: string
  /**
   * Every person-stage row across all features: real tickets and the synthetic
   * run / orchestrator rows, each carrying `rowKind`, `hint` and the owner
   * derived from its kind. When the call passed an `owner` filter, only the
   * rows of that owner are returned; omitting the filter keeps every row.
   */
  tasks: NeedYouTaskRow[]
}

/** Input for reading one Task's execution state. */
export interface TaskReadInput extends TaskQueryInput {
  task: string
}

/** Result of reading one Task. */
export interface TaskReadResult {
  workspace: string
  feature: string
  task: TaskView
}

/** Input for changing one Task's execution state. */
export interface TaskSetExecutionInput extends TaskQueryInput {
  task: string
  state: ExecutionState
  worker?: string
}

/**
 * Input for recording the human answer that reopens one `needs-decision`
 * Task. The answer is mandatory: it is appended to `## Executions` and the
 * Task returns to `pending`, so a reopened Task can never skip its recorded
 * human answer.
 */
export interface TaskAnswerInput extends TaskQueryInput {
  task: string
  answer: string
  reference?: string
}

/**
 * Input for the Domain Lead's explicit human decision request
 * (human-friendly-notifications/02 and /07).
 *
 * There are exactly two forms:
 *
 * - with `task`: an escalation of a `needs-decision` Ticket;
 * - with `topic` (and no `task`): a question the Domain Lead asks a person
 *   directly in the session, such as whether to open a repair ticket or change
 *   the scope. It belongs to no ticket and changes no ticket, run or grant;
 *   `topic` is the stable handle that makes a later call update the same
 *   request instead of creating a second one.
 *
 * The title and the four lines are mandatory in both forms: the notification
 * shows exactly what was written and nothing else. `detail` is an optional
 * one-line note for the "see details" view only.
 */
export interface TaskHumanDecisionInput extends TaskQueryInput {
  /** Feature-qualified `needs-decision` Ticket id; omitted for a conversation question. */
  task?: string
  /** Stable conversation handle; required when `task` is omitted. */
  topic?: string
  /** Human-readable title; the message heading. */
  title: string
  /** Line 1: what the person must decide. */
  decide: string
  /** Line 2: why this needs the person now. */
  whyNow: string
  /** Line 3: the Domain Lead's recommendation. */
  recommendation: string
  /** Line 4: how the person can reply (at most three options). */
  howToReply: string
  /**
   * Optional structured choices (2–3 concrete options) for the decision card,
   * validated by the shared notification-experience/07 contract. Absent on a
   * legacy call; the four lines stay mandatory either way.
   */
  options?: readonly HumanDecisionOption[]
  /** Optional stable id of the recommended option within `options`. */
  recommendedOptionId?: string
  /** Optional one-line supplementary note, shown only in the details view. */
  detail?: string
}

/** Result of writing one human decision request. */
export interface TaskHumanDecisionResult {
  workspace: string
  feature: string
  /** The unchanged Task view; absent for a conversation question. */
  task?: TaskView
  /** The source the request was written from. */
  sourceKind: HumanDecisionSourceKind
  /** The durable request that was created or updated. */
  decision: HumanDecisionRequest
  /** True only for the first write of this ticket's request. */
  created: boolean
  /** True when the human-facing text changed and `version` moved. */
  versionChanged: boolean
  /** True when anything was written (a brand-new request or an update). */
  changed: boolean
}

/**
 * Input for resolving one `blocked` Task after a person fixed it by hand. The
 * disposition, the resolution note, and the evidence are all mandatory: the
 * resolution is appended to `## Executions` with `Worker: none`, and the Task
 * moves straight to the disposition without a fake `running` hop.
 */
export interface TaskResolveInput extends TaskQueryInput {
  task: string
  disposition: 'done' | 'needs-decision'
  /** What the person did to resolve the blocked Task. */
  resolution: string
  /** Merge commit, verification output, or other proof of the resolution. */
  evidence: string
}

/**
 * Input for the Domain Lead's explicit "the merge conflict is resolved, please
 * integrate again" declaration on a conflict-blocked Task. The resolution note
 * and the evidence are mandatory: they are appended to `## Executions` as one
 * readable `Status: requeued` / `Worker: none` entry, and the Task moves back
 * to `review` (the awaiting-integration state) without a fake `running` hop.
 * It never dispatches a Worker and never applies to a verification-failed or
 * other blocked Task.
 */
export interface TaskRequeueIntegrationInput extends TaskQueryInput {
  task: string
  /** What the Domain Lead did to resolve the merge conflict. */
  resolution: string
  /** New task/requirement head, merge commit, verification output, or other proof. */
  evidence: string
}

/**
 * Input for resetting one `failed` Task to `pending` after the failure cause is
 * fixed. The reason and the evidence are mandatory: they are appended to
 * `## Executions` as one readable `Status: retried` / `Worker: none` entry, and
 * the Task returns to the ready frontier without a fake `running` hop. Every
 * earlier entry, including the failed Worker Report, stays in history.
 */
export interface TaskRetryInput extends TaskQueryInput {
  task: string
  /** Why the previous failure is fixed (for example the environment recovered). */
  reason: string
  /** What proves the cause is fixed: verification output, a commit, an environment check, etc. */
  evidence: string
}

/**
 * Input for the human / Domain Lead decision to drop one Task.
 *
 * `reason` is mandatory: it is appended to `## Executions` as the readable
 * record of the decision. The cancellation cascades along the `Blocked by`
 * edges: every direct and indirect dependent becomes
 * `blocked` + `blockedCause: prerequisite-dropped` and enters `need_you`,
 * a running dependent (or the running target itself) is hard-stopped with its
 * task worktree and branch preserved, and a Task whose result is already
 * merged is refused.
 */
export interface TaskCancelInput extends TaskQueryInput {
  task: string
  /** Why the human decided not to build this Task. Mandatory. */
  reason: string
}

/** One dependent invalidated by a cancellation. */
export interface TaskCancelCascadeRow {
  /** Feature-qualified dependent Task id. */
  taskId: string
  /** The direct dependency whose `Blocked by` edge carried the invalidation. */
  via: string
  /** Execution state the dependent was left in. */
  execution: string
  /** Whether this call wrote the dependent's ticket. */
  changed: boolean
  /** Whether a running Worker of this dependent was hard-stopped. */
  hardStopped: boolean
}

/** Result of one single-Ticket cancellation. */
export interface TaskCancelResult extends TaskMutationResult {
  /** The Task that was dropped. */
  cancelledTask: string
  /** Direct and indirect dependents turned `blocked(prerequisite-dropped)`. */
  cascade: TaskCancelCascadeRow[]
  /** Running Tasks whose Worker activation was hard-stopped. */
  hardStopped: string[]
  /** Merged dependents that were deliberately not rolled back. */
  preserved: string[]
  /** Readable warnings (for example an interrupt that could not be issued). */
  warnings: string[]
}

/**
 * Input for applying the post-integration verification gate's verdict. This is
 * plugin-internal: it is the only path that may move a `blocked` Task back to
 * `done` after a passing verification re-run, or move a `done` Task to
 * `blocked` when the closeout verification fails. It never dispatches a Worker.
 */
export interface TaskVerificationStateInput extends TaskQueryInput {
  task: string
  state: 'done' | 'blocked'
}

/** Input for appending a report summary/reference entry. */
export interface TaskAppendReportInput extends TaskQueryInput {
  task: string
  status: ReportStatus
  worker?: string
  summary?: string
  reference?: string
  artifacts?: string[]
  verification?: string[]
  unresolved?: string[]
  continuation?: string
  needs?: ReportNeed[]
  /**
   * Optional attribution category for a failed or rework Report:
   * environment, definition, code, race, other, or empty for unclassified.
   * Unknown values are rejected with the legal set.
   */
  cause?: string
  /** Files or modules involved; an explicit empty list is legal. */
  files?: string[]
}

/** Result of one Task mutation. */
export interface TaskMutationResult {
  workspace: string
  feature: string
  task: TaskView
  changed: boolean
  execution?: number
}

/** Input for recording one external issue link in a ticket head. */
export interface TaskExternalInput extends TaskQueryInput {
  task: string
  external: TicketExternalReference
  /** Root observed before the network call; refuse a changed binding. */
  workspaceRoot?: string
}

/** Result of recording one external issue link. */
export interface TaskExternalResult extends TaskMutationResult {
  external: TicketExternalReference
}

/** One local ticket that already records an external issue. */
export interface TaskExternalMatch {
  id: string
  feature: string
  number: string
  title: string
  file: string
  kind?: string
  execution: string
  external: TicketExternalReference
}

/** Input for finding the ticket that already records one external issue. */
export interface TaskFindExternalInput {
  agent: Agent
  external: Pick<TicketExternalReference, 'platform' | 'ownerRepo' | 'number'>
  signal?: AbortSignal
}

/** Result of the workspace-wide external-issue idempotency lookup. */
export interface TaskFindExternalResult {
  workspace: string
  matches: TaskExternalMatch[]
}

/** One near-duplicate ticket shown before creating a bug ticket. */
export interface TaskBugMatch {
  id: string
  feature: string
  title: string
  kind?: string
  regressionOf?: string
  execution: string
  score: number
  sameRegression: boolean
  reasons: string[]
}

/**
 * Injection A fields shared by the bug pre-check and the bug write.
 *
 * Both are always present: `experience` is `[]` and `experienceHint` is `''`
 * when nothing matched, so a caller can test the hint and print absolutely
 * nothing on a miss. The lookup is best effort: a read failure or a timeout
 * becomes a warning and these empty values, never a failed ticket creation.
 */
export interface TaskExperienceFields {
  /** At most three related history entries, ordered by relevance. */
  experience: ExperienceMatch[]
  /** Rendered hint block, or `''` when nothing matched. */
  experienceHint: string
}

/** Input for listing near-duplicate tickets for a reported bug. */
export interface TaskBugMatchInput extends TaskQueryInput {
  title: string
  phenomenon?: string
  regressionOf?: string
  /**
   * Write-scope files of the ticket being written, used as injection A's
   * primary retrieval key. An explicit empty list is legal and falls back to
   * the title keywords.
   */
  files?: string[]
}

/** Input for creating one local bug Task ticket. */
export interface TaskBugReportInput extends TaskBugMatchInput {
  reproduction: string
  expected: string
  actual: string
  discoverySource?: string
  /** External issue the bug ticket was imported from. */
  external?: TicketExternalReference
  /** Verdict recorded on an imported bug ticket. */
  verdict?: ImportedBugVerdict
}

/** Result of listing near-duplicate tickets. */
export interface TaskBugMatchResult extends TaskExperienceFields {
  workspace: string
  feature: string
  matches: TaskBugMatch[]
}

/** Result of creating one bug ticket. */
export interface TaskBugReportResult extends TaskMutationResult, TaskExperienceFields {
  file: string
  matches: TaskBugMatch[]
  /**
   * Read-only late-dependency reminders for the new ticket, one per new ticket
   * that has candidates. Empty when no candidate exists (no noise). The real
   * operation always supplies it; it is optional only for older callers/mocks.
   */
  lateDependencyHints?: LateDependencyHint[]
}

/**
 * One existing ticket whose title looks like a regression/acceptance ticket
 * and whose `Blocked by` does not name a newly created ticket yet.
 */
export interface LateDependencyCandidate {
  id: string
  title: string
  execution: string
  file: string
}

/**
 * One read-only reminder for a newly created ticket: the existing unfinished
 * regression/acceptance tickets of the feature that should depend on it but
 * do not yet. `hint` is the rendered block; it is never empty here.
 */
export interface LateDependencyHint {
  /** The newly created ticket id this reminder is about, e.g. `demo/13`. */
  newTicket: string
  /** Existing unfinished tickets that do not list `newTicket` in Blocked by. */
  candidates: LateDependencyCandidate[]
  /** Rendered read-only reminder naming every candidate and the manual fix. */
  hint: string
}

/** Title keywords that make a ticket look like a regression/acceptance ticket. */
export const LATE_DEPENDENCY_TITLE_PATTERN = /回归|验收|E2E|verification|acceptance/iu

/**
 * Whether a ticket title looks like a regression or acceptance ticket.
 * Matching is a case-insensitive substring test over the five keywords named
 * by the late-ticket-dependencies spec.
 * @param title - ticket title.
 * @returns true when the title names one of the keywords.
 */
export function isLateDependencyTitle(title: string): boolean {
  return LATE_DEPENDENCY_TITLE_PATTERN.test(title)
}

/**
 * Existing unfinished regression/acceptance tickets that do not depend on a
 * newly created ticket yet.
 *
 * A candidate is in the same feature (the caller passes that feature's task
 * views), is not terminal (`done` / `dropped`), has a regression/acceptance
 * title, and its resolved `Blocked by` does not name `newTicketId`. The newly
 * created ticket(s) are never candidates themselves. This is a pure read: it
 * never edits a ticket.
 * @param tasks - all Task views of the feature after the new ticket exists.
 * @param newTicketId - the newly created ticket the candidates should depend on.
 * @param excludedTicketIds - all new ticket ids of this write, so a sibling new
 *   ticket is not reported as an existing candidate.
 * @returns candidates in the order of `tasks` (usually ticket-number order).
 */
export function findLateDependencyCandidates(
  tasks: readonly TaskView[],
  newTicketId: string,
  excludedTicketIds: readonly string[] = [],
): LateDependencyCandidate[] {
  const excluded = new Set<string>([newTicketId, ...excludedTicketIds])
  return tasks
    .filter(task => (
      !excluded.has(task.id)
      && task.execution !== 'done'
      && task.execution !== 'dropped'
      && isLateDependencyTitle(task.title)
      && !task.blockers.some(blocker => blocker.resolved && blocker.taskId === newTicketId)
    ))
    .map(task => ({ id: task.id, title: task.title, execution: task.execution, file: task.file }))
}

function renderLateDependencyHint(
  newTicket: string,
  candidates: readonly LateDependencyCandidate[],
  language: HostLanguage,
): string {
  const count = candidates.length
  const heading = language === 'zh'
    ? `晚加票依赖提示（只读）：本 feature 还有 ${count} 张未终态的回归/验收票没有把新票 ${newTicket} 写进 Blocked by。请手动把 ${newTicket} 加进对应票的 Blocked by（不会自动改票）：`
    : `Late-dependency check (read-only): ${count} unfinished regression/acceptance `
      + `${count === 1 ? 'ticket does' : 'tickets do'} not list the new ticket ${newTicket} in Blocked by yet. `
      + `Add ${newTicket} to ${count === 1 ? 'its' : 'their'} Blocked by by hand; nothing was changed automatically:`
  const lines = candidates.map(candidate => (
    language === 'zh'
      ? `- ${candidate.id}「${candidate.title}」（execution=${candidate.execution}）— Blocked by 补上 ${newTicket}`
      : `- ${candidate.id} ${JSON.stringify(candidate.title)} (execution=${candidate.execution}) — `
        + `add ${newTicket} to its Blocked by`
  ))
  return [heading, ...lines].join('\n')
}

/**
 * Render the read-only late-dependency reminders for all tickets created by
 * one write. A new ticket with no candidate produces no entry, so an empty
 * return value adds absolutely nothing to the tool message.
 * @param tasks - all Task views of the feature after the tickets exist.
 * @param newTicketIds - the newly created ticket ids, in creation order.
 * @param language - Host language.
 * @returns one reminder per new ticket that has candidates.
 */
export function findLateDependencyHints(
  tasks: readonly TaskView[],
  newTicketIds: readonly string[],
  language: HostLanguage,
): LateDependencyHint[] {
  const hints: LateDependencyHint[] = []
  for (const newTicket of newTicketIds) {
    const candidates = findLateDependencyCandidates(tasks, newTicket, newTicketIds)
    if (candidates.length === 0) continue
    hints.push({
      newTicket,
      candidates,
      hint: renderLateDependencyHint(newTicket, candidates, language),
    })
  }
  return hints
}

/**
 * The state change a Task write reports to the Host's planning wake-up.
 *
 * The signal fires after the ticket file was written and re-read, so the wake-up
 * never summarises a state the write did not actually persist. A signal is only
 * a hint that something may need a person or the Domain Lead; the wake-up
 * re-scans the computed `need_you` inventory before deciding to deliver.
 */
export interface TaskPlanningSignal {
  taskStateChanged(input: {
    workspace: string
    feature: string
    task: string
    execution: string
  }): void
}

/** Operations exposed through the task tool and reusable by later tickets. */
export interface TaskOperations {
  list(input: TaskQueryInput): Promise<TaskListResult>
  /**
   * Read one feature's Task views from an explicitly named Workspace without
   * resolving or requiring the calling Session's Workspace binding.
   *
   * Read-only and explicit: it reads tickets only and never writes. This is
   * the ticket read of the cross-Workspace feature-state projection (the
   * human run-authority options list spans every known Workspace); every
   * model-facing Task operation keeps resolving the bound Domain Lead
   * through `list` / `readiness` / `read`.
   */
  listForProjection(input: TaskProjectionListInput): Promise<TaskListResult>
  /**
   * Read every person-stage row. The optional `owner` filter narrows the result
   * to `human` or `domain-lead` rows; without it the result is the complete
   * inventory exactly as before.
   */
  needYou(input: { agent: Agent; signal?: AbortSignal; workspace?: string; owner?: NeedYouOwner }): Promise<TaskNeedYouResult>
  /**
   * Resolve the derived `authorization` human decision of one feature for the
   * notification observer (human-friendly-notifications/05).
   *
   * It applies the same predicates as the `need_you` row (`featureNeedsRun`, the
   * `spec.md` check, the three coverage records and the explicit revoke), so the
   * row and the notification can never disagree. When the feature needs the
   * authorization it writes the system-authored title + four lines into the
   * human-decision ledger and returns it; the title and lines are generated
   * from the feature and each ready ticket's title, while `details.scope`
   * records only the ticket ids for the complete list in "see details". It
   * never grants, revokes, starts a run or touches a ticket. It takes an
   * explicit Workspace root because the observer has no calling Session to bind
   * to.
   */
  authorizationDecision(input: {
    workspace: string
    feature: string
    signal?: AbortSignal
  }): Promise<TaskAuthorizationDecision>
  readiness(input: TaskQueryInput): Promise<TaskReadinessResult>
  read(input: TaskReadInput): Promise<TaskReadResult>
  setExecution(input: TaskSetExecutionInput): Promise<TaskMutationResult>
  /** Record the human answer and reopen a needs-decision Task to pending. */
  answer(input: TaskAnswerInput): Promise<TaskMutationResult>
  /**
   * Escalate one `needs-decision` Task to a person as a durable, four-line
   * human decision request. Never changes the Task's execution state; only a
   * bound Domain Lead may call it and only for a `needs-decision` Task.
   */
  requestHumanDecision(input: TaskHumanDecisionInput): Promise<TaskHumanDecisionResult>
  /** Record the human resolution of a blocked Task and move it to the disposition. */
  resolve(input: TaskResolveInput): Promise<TaskMutationResult>
  /** Declare a conflict-blocked Task's merge conflict resolved and requeue it for integration. */
  requeueIntegration(input: TaskRequeueIntegrationInput): Promise<TaskMutationResult>
  /** Record why a failed Task is retryable and return it to pending (Worker none, no running hop). */
  retry(input: TaskRetryInput): Promise<TaskMutationResult>
  /**
   * Drop one Task (a human decision) and cascade its dependents to
   * `blocked(prerequisite-dropped)`; a running target/dependent is hard-stopped
   * without stopping the run, and an already merged Task is refused.
   */
  cancel(input: TaskCancelInput): Promise<TaskCancelResult>
  /** Apply the verification gate's verdict without a Worker transition. */
  setVerificationState(input: TaskVerificationStateInput): Promise<TaskMutationResult>
  appendReport(input: TaskAppendReportInput): Promise<TaskMutationResult>
  appendExternal(input: TaskExternalInput): Promise<TaskExternalResult>
  findExternal(input: TaskFindExternalInput): Promise<TaskFindExternalResult>
  findBugMatches(input: TaskBugMatchInput): Promise<TaskBugMatchResult>
  reportBug(input: TaskBugReportInput): Promise<TaskBugReportResult>
}

interface LoadedTicket {
  fileName: string
  number: string
  numberKey: string
  filePath: string
  content: string
  parsed: ParsedTicket
}

const validStates: readonly string[] = EXECUTION_STATES
const validReportStatuses: readonly string[] = REPORT_STATUSES

/**
 * Validate one feature directory name under `.scratch/`.
 * @param input - raw feature name.
 * @returns the trimmed feature name.
 */
export function normalizeTaskFeature(input: string): string {
  const feature = typeof input === 'string' ? input.trim() : ''
  if (feature === ''
    || feature === '.'
    || feature === '..'
    || feature.startsWith('.')
    || feature.includes('/')
    || feature.includes('\\')
    || feature.includes('\0')) {
    throw new TaskOperationError(
      'invalid-feature',
      `Invalid feature name ${JSON.stringify(input)}. Use the directory name under .scratch/.`,
    )
  }
  return feature
}

const normalizeFeature = normalizeTaskFeature

function isNoneValue(value: string): boolean {
  const text = value.trim()
  if (text === '') return true
  if (/^(?:none|n\/a)(?:\s*\([^)]*\))?[.。]?$/iu.test(text)) return true
  if (/^无(?:现有)?(?:$|\s)/u.test(text)) return true
  return /^[—–-]+$/u.test(text)
}

interface BlockerCandidate {
  id: string
  numberKey: string
  title: string
  heading?: string
  execution: string
}

function blockerCandidates(tickets: LoadedTicket[], feature: string): BlockerCandidate[] {
  return tickets.map(ticket => ({
    id: `${feature}/${ticket.number}`,
    numberKey: ticket.numberKey,
    title: ticket.parsed.title,
    ...(ticket.parsed.heading === undefined ? {} : { heading: ticket.parsed.heading }),
    execution: ticket.parsed.execution ?? DEFAULT_EXECUTION_STATE,
  }))
}

function normalizeTitleText(value: string): string {
  return value.trim().replace(/\s+/gu, ' ').toLocaleLowerCase()
}

const BUG_MATCH_LIMIT = 5
const BUG_MATCH_THRESHOLD = 0.2

function requiredBugText(value: unknown, label: string): string {
  const text = typeof value === 'string'
    ? value.trim().replace(/\s*\r?\n\s*/gu, ' ')
    : ''
  if (text === '') {
    throw new TaskOperationError(
      'invalid-bug-report',
      `${label} is required for a bug ticket; describe what the human observed instead of leaving it empty.`,
    )
  }
  return text
}

function optionalBugText(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\s*\r?\n\s*/gu, ' ') : ''
}

/**
 * Validate one injection A write-scope list. An absent list means "title only";
 * an explicit empty list is legal; an entry that is not a non-empty single-line
 * path is rejected before any ticket write.
 * @param value - raw files from a tool call.
 * @returns the de-duplicated path list, never undefined.
 */
function normalizeBugFiles(value: unknown): string[] {
  if (value === undefined) return []
  try {
    return normalizeCauseFiles(value)
  } catch (error) {
    if (error instanceof CauseAttributionError) {
      throw new TaskOperationError('invalid-bug-report', error.message, error.details)
    }
    throw error
  }
}

function normalizeImportedVerdict(
  value: ImportedBugVerdict | undefined,
): ImportedBugVerdict | undefined {
  if (value === undefined) return undefined
  const verdict = optionalBugText(value.verdict)
  if (verdict === '') {
    throw new TaskOperationError(
      'invalid-bug-report',
      'An imported bug ticket needs a non-empty verdict.',
    )
  }
  const references = value.references
    .map(reference => optionalBugText(reference))
    .filter(reference => reference !== '')
    .slice(0, 50)
  return {
    verdict,
    reasoning: requiredBugText(value.reasoning, 'Verdict reasoning'),
    references,
  }
}

function regressionKey(value: string, feature: string): string | undefined {
  const raw = value.trim()
  if (raw === '') return undefined
  if (isNoRegression(raw)) return 'none'
  const reference = parseRegressionReference(raw, feature)
  return reference === undefined
    ? raw.toLocaleLowerCase()
    : `${reference.feature}/${normalizeNumberKey(reference.number)}`.toLocaleLowerCase()
}

function matchText(ticket: LoadedTicket): string {
  return [ticket.parsed.title, ticket.parsed.phenomenon ?? ticket.parsed.whatToBuild ?? ''].join(' ')
}

/**
 * Rank existing tickets against a new bug report. Same-`Regression of` tickets
 * always come first, then title/phenomenon text similarity. The list only
 * informs the human; it never blocks creation.
 * @param tickets - all tickets in the target feature.
 * @param feature - feature owning the tickets.
 * @param input - title, optional phenomenon, and optional Regression of.
 * @returns at most five ranked near matches.
 */
function rankBugMatches(
  tickets: readonly LoadedTicket[],
  feature: string,
  input: { title: string; phenomenon?: string; regressionOf?: string },
): TaskBugMatch[] {
  const requestedRegression = input.regressionOf === undefined
    ? undefined
    : regressionKey(input.regressionOf, feature)
  const requestedText = [input.title, input.phenomenon ?? ''].join(' ')
  const matches: TaskBugMatch[] = []
  for (const ticket of tickets) {
    const candidateRegression = ticket.parsed.regressionOf === undefined
      ? undefined
      : regressionKey(ticket.parsed.regressionOf, feature)
    const sameRegression = requestedRegression !== undefined
      && candidateRegression !== undefined
      && requestedRegression === candidateRegression
    const titleScore = bugTextSimilarity(input.title, ticket.parsed.title)
    const phenomenonScore = input.phenomenon === undefined
      ? 0
      : bugTextSimilarity(
        input.phenomenon,
        ticket.parsed.phenomenon ?? ticket.parsed.whatToBuild ?? '',
      )
    const score = Math.max(
      bugTextSimilarity(requestedText, matchText(ticket)),
      titleScore,
      phenomenonScore,
    )
    if (!sameRegression && score < BUG_MATCH_THRESHOLD) continue
    const reasons: string[] = []
    if (sameRegression) reasons.push(`same Regression of ${requestedRegression}`)
    if (titleScore >= BUG_MATCH_THRESHOLD) reasons.push('similar title')
    if (phenomenonScore >= BUG_MATCH_THRESHOLD) reasons.push('similar phenomenon')
    if (reasons.length === 0) reasons.push('similar text')
    matches.push({
      id: `${feature}/${ticket.number}`,
      feature,
      title: ticket.parsed.title,
      ...(ticket.parsed.kind === undefined ? {} : { kind: ticket.parsed.kind }),
      ...(ticket.parsed.regressionOf === undefined ? {} : { regressionOf: ticket.parsed.regressionOf }),
      execution: ticket.parsed.execution ?? DEFAULT_EXECUTION_STATE,
      score: Number(score.toFixed(3)),
      sameRegression,
      reasons,
    })
  }
  return matches
    .sort((left, right) => {
      if (left.sameRegression !== right.sameRegression) return left.sameRegression ? -1 : 1
      if (left.score !== right.score) return right.score - left.score
      return left.id.localeCompare(right.id, undefined, { numeric: true })
    })
    .slice(0, BUG_MATCH_LIMIT)
}

function resolvedBlocker(raw: string, candidate: BlockerCandidate): TaskBlockerView {
  return {
    raw,
    resolved: true,
    taskId: candidate.id,
    title: candidate.title,
    execution: candidate.execution,
  }
}

function unresolvedBlocker(raw: string, reason: string): TaskBlockerView {
  return { raw, resolved: false, reason }
}

function resolveBlockerToken(
  token: string,
  feature: string,
  candidates: BlockerCandidate[],
): TaskBlockerView | undefined {
  const raw = token.trim()
  if (raw === '' || isNoneValue(raw)) return undefined

  const qualified = /^([^/\s]+)\/(\d+)(?=$|\s|[:：])/u.exec(raw)
  if (qualified !== null) {
    const referencedFeature = qualified[1] ?? ''
    const number = qualified[2] ?? ''
    if (referencedFeature !== feature) {
      return unresolvedBlocker(
        raw,
        `references task id in another feature ${JSON.stringify(referencedFeature)}`,
      )
    }
    const matches = candidates.filter(candidate => candidate.numberKey === normalizeNumberKey(number))
    if (matches.length === 1) return resolvedBlocker(raw, matches[0]!)
    if (matches.length > 1) {
      return unresolvedBlocker(
        raw,
        `ticket ${number} is ambiguous in feature ${feature}: ${matches.map(match => match.id).join(', ')}`,
      )
    }
    return unresolvedBlocker(raw, `ticket ${number} was not found in feature ${feature}`)
  }

  const numeric = /^#?(\d+)(?=$|\s|[:：.])/u.exec(raw)
  const numericMatches = numeric === null
    ? []
    : candidates.filter(candidate => candidate.numberKey === normalizeNumberKey(numeric[1] ?? ''))
  if (numericMatches.length === 1) return resolvedBlocker(raw, numericMatches[0]!)
  if (numericMatches.length > 1) {
    return unresolvedBlocker(
      raw,
      `ticket ${numeric?.[1] ?? raw} is ambiguous in feature ${feature}: `
        + numericMatches.map(match => match.id).join(', '),
    )
  }

  const normalized = normalizeTitleText(raw)
  const titleMatches = candidates.filter(candidate => (
    normalizeTitleText(candidate.title) === normalized
    || (candidate.heading !== undefined && normalizeTitleText(candidate.heading) === normalized)
  ))
  if (titleMatches.length === 1) return resolvedBlocker(raw, titleMatches[0]!)
  if (titleMatches.length > 1) {
    return unresolvedBlocker(
      raw,
      `title matches multiple tickets: ${titleMatches.map(match => match.id).join(', ')}`,
    )
  }

  if (numeric !== null) {
    return unresolvedBlocker(
      raw,
      `ticket ${numeric[1] ?? raw} was not found in feature ${feature} and no unique title matches`,
    )
  }
  return unresolvedBlocker(raw, `no task number, qualified id, or unique title matches ${JSON.stringify(raw)}`)
}

function resolveBlockedBy(
  blockedBy: string,
  feature: string,
  candidates: BlockerCandidate[],
): TaskBlockerView[] {
  const whole = blockedBy.trim()
  if (isNoneValue(whole)) return []
  const cleanSegment = (segment: string): string => segment
    .trim()
    .replace(/^[-*]\s+/u, '')
    .replace(/^[`"']+|[`"']+$/gu, '')
  const resolveSegment = (segment: string): TaskBlockerView[] => {
    const resolution = resolveBlockerToken(segment, feature, candidates)
    if (resolution === undefined) return []
    if (!resolution.resolved && segment.includes('、')) {
      const parts = segment.split('、').map(cleanSegment).filter(part => part !== '')
      if (parts.length > 1) {
        const partResolutions = parts.map(part => resolveBlockerToken(part, feature, candidates))
        if (partResolutions.every(part => part?.resolved === true)) {
          return partResolutions as TaskBlockerView[]
        }
      }
    }
    return [resolution]
  }
  const wholeResolution = resolveBlockerToken(cleanSegment(whole), feature, candidates)
  if (wholeResolution?.resolved === true) return [wholeResolution]
  const segments = whole
    .split(/[\n,，;；]+/u)
    .map(cleanSegment)
    .filter(segment => segment !== '')
  if (segments.length === 0) return wholeResolution === undefined ? [] : [wholeResolution]
  if (segments.length === 1) return resolveSegment(segments[0] ?? '')
  const resolutions: TaskBlockerView[] = []
  for (const segment of segments) {
    resolutions.push(...resolveSegment(segment))
  }
  return resolutions
}

function buildTaskView(
  ticket: LoadedTicket,
  allTickets: LoadedTicket[],
  feature: string,
): TaskView {
  const execution = ticket.parsed.execution ?? DEFAULT_EXECUTION_STATE
  const executionValid = validStates.includes(execution)
  // A draft is not finalised yet and must never reach need_you, even when an
  // older Worker Report on the ticket carried a person-stage `needs` value.
  const latestReport = execution === 'draft'
    ? undefined
    : latestWorkerReportEntry(ticket.parsed.executionEntries)
  const blockers = resolveBlockedBy(
    ticket.parsed.blockedBy,
    feature,
    blockerCandidates(allTickets, feature),
  )
  // A pending ticket whose `Blocked by` names an unfinished ticket of the same
  // feature is waiting on a condition that arrives on its own. The condition is
  // derived here from the current ticket files (never cached), so the next read
  // after the blocker finishes shows the ticket as schedulable again.
  const waitingOn = execution === 'pending' && executionValid
    ? deriveWaitingOn({ blockedBy: blockers })
    : undefined
  const stage = deriveTaskStage({
    execution,
    ...(latestReport === undefined ? {} : { reportStatus: latestReport.status }),
    ...(latestReport?.needs === undefined ? {} : { needs: latestReport.needs }),
    ...(waitingOn === undefined ? {} : { waitingOn }),
  })
  const blockedCause = taskBlockedCause(execution, ticket.parsed.executionEntries)
  const worker = ticket.parsed.worker ?? 'none'
  const reportsSummary = ticket.parsed.reports ?? 'none'
  const unresolvedBlockers = blockers
    .filter(blocker => !blocker.resolved)
    .map(blocker => ({ raw: blocker.raw, reason: blocker.reason ?? 'unresolved blocker' }))
  const errors: string[] = []
  if (!executionValid) {
    errors.push(`invalid execution state ${JSON.stringify(execution)}`)
  }
  if (execution === 'running' && (worker === 'none' || worker === '')) {
    errors.push('running task has no active Worker')
  }
  if (executionValid && execution !== 'running' && worker !== 'none' && worker !== '') {
    errors.push(`Worker must be none unless execution is running (found ${JSON.stringify(worker)})`)
  }
  if (isBugKind(ticket.parsed.kind)) {
    const rawRegression = ticket.parsed.regressionOf?.trim() ?? ''
    if (rawRegression === '') {
      errors.push('bug ticket has no Regression of')
    } else if (isNoRegression(rawRegression)) {
      if ((ticket.parsed.discoverySource ?? '').trim() === '') {
        errors.push('bug ticket with Regression of 无 has no recorded discovery source')
      }
    } else {
      const reference = parseRegressionReference(rawRegression, feature)
      if (reference === undefined) {
        errors.push(`invalid Regression of ${JSON.stringify(rawRegression)}; expected <feature>/<NN> or 无`)
      } else if (reference.feature === feature) {
        const targetMatches = allTickets
          .filter(candidate => candidate.numberKey === normalizeNumberKey(reference.number))
        if (targetMatches.length === 0) {
          errors.push(`Regression of target ${reference.id} was not found in feature ${feature}`)
        } else if (targetMatches.length > 1) {
          errors.push(`Regression of target ${reference.id} is ambiguous in feature ${feature}`)
        } else {
          const targetExecution = targetMatches[0]!.parsed.execution ?? DEFAULT_EXECUTION_STATE
          if (targetExecution !== 'done') {
            errors.push(`Regression of target ${reference.id} is ${targetExecution}, not done`)
          }
        }
      }
    }
  }
  const reasons: string[] = []
  let eligibility: TaskEligibility
  let ready = false
  if (errors.length > 0 || unresolvedBlockers.length > 0) {
    eligibility = 'ineligible'
    reasons.push(...errors)
    for (const blocker of unresolvedBlockers) {
      reasons.push(`unresolved blocker ${JSON.stringify(blocker.raw)}: ${blocker.reason}`)
    }
  } else if (execution !== 'pending') {
    eligibility = 'not-pending'
    reasons.push(`execution is ${execution}`)
  } else {
    const notDone = blockers.filter(blocker => blocker.resolved && blocker.execution !== 'done')
    if (notDone.length > 0) {
      eligibility = 'waiting'
      for (const blocker of notDone) {
        reasons.push(`blocked by ${blocker.taskId ?? blocker.raw} (${blocker.execution ?? 'unknown'})`)
      }
    } else {
      eligibility = 'ready'
      ready = true
    }
  }
  return {
    id: `${feature}/${ticket.number}`,
    feature,
    number: ticket.number,
    title: ticket.parsed.title,
    file: `.scratch/${feature}/issues/${ticket.fileName}`,
    ...(ticket.parsed.triageStatus === undefined ? {} : { triageStatus: ticket.parsed.triageStatus }),
    ...(ticket.parsed.docsDomain === undefined || ticket.parsed.docsDomain.length === 0
      ? {}
      : { docsDomain: [...ticket.parsed.docsDomain] }),
    ...(ticket.parsed.kind === undefined ? {} : { kind: ticket.parsed.kind }),
    ...(ticket.parsed.regressionOf === undefined ? {} : { regressionOf: ticket.parsed.regressionOf }),
    ...(ticket.parsed.phenomenon === undefined ? {} : { phenomenon: ticket.parsed.phenomenon }),
    ...(ticket.parsed.reproduction === undefined ? {} : { reproduction: ticket.parsed.reproduction }),
    ...(ticket.parsed.expected === undefined ? {} : { expected: ticket.parsed.expected }),
    ...(ticket.parsed.actual === undefined ? {} : { actual: ticket.parsed.actual }),
    ...(ticket.parsed.originatingTask === undefined ? {} : { originatingTask: ticket.parsed.originatingTask }),
    execution,
    worker,
    reportsSummary,
    blockedBy: ticket.parsed.blockedBy,
    blockers,
    unresolvedBlockers,
    ...(ticket.parsed.verify === undefined ? {} : { verify: ticket.parsed.verify }),
    executionEntries: ticket.parsed.executionEntries,
    externals: ticket.parsed.externals,
    size: { lines: ticket.parsed.size.lines, bytes: ticket.parsed.size.bytes },
    eligibility,
    ready,
    reasons,
    errors,
    stage: stage.stage,
    ...(stage.waitsFor === undefined ? {} : { waitsFor: stage.waitsFor }),
    ...(stage.waitingOn === undefined ? {} : { waitingOn: stage.waitingOn }),
    ...(blockedCause === undefined ? {} : { blockedCause }),
    ...(latestReport?.needs === undefined ? {} : { needs: latestReport.needs }),
  }
}

/**
 * Build the synthetic `need-you` Task view for one open orchestrator failure.
 * It is derived state, never a ticket: the id comes from the orchestrator
 * failure prefix and no ticket file is written. The row is `person` with the
 * `blocked` wait reason so the existing need-you query and tool output show
 * "re-authorize or retry" without adding a parallel table.
 */
function orchestratorFailureView(
  record: OrchestratorFailureRecord,
  language: HostLanguage,
): NeedYouTaskRow {
  const row = orchestratorFailureNeedYouRow({
    feature: record.feature,
    kind: record.kind,
    message: record.message,
    language,
  })
  return {
    id: row.id,
    feature: row.feature,
    number: 'orchestrator',
    title: row.title,
    file: '',
    execution: 'failed',
    worker: 'none',
    reportsSummary: '',
    blockedBy: '',
    blockers: [],
    unresolvedBlockers: [],
    executionEntries: [],
    externals: [],
    eligibility: 'not-pending',
    ready: false,
    reasons: [row.message],
    errors: [row.message],
    stage: 'person',
    waitsFor: row.waitsFor,
    needs: ['blocked'],
    rowKind: row.rowKind,
    hint: row.hint,
    owner: derivedNeedYouRowOwner(row.id),
  }
}

/**
 * Build the synthetic `need-you` Task view for one run that stopped with
 * `dispatch-failed` because a Task could not be prepared (for example a
 * requirement worktree that is not clean). It is derived state, never a
 * ticket: the id comes from the run row prefix and the message is the run's
 * stopMessage, so the dirty paths reach the person without any ticket change.
 */
function runDispatchFailedView(record: WorkspaceRunRecord, language: HostLanguage): NeedYouTaskRow {
  const row = runDispatchFailedNeedYouRow({
    feature: record.feature,
    message: record.stopMessage ?? '',
    language,
  })
  return {
    id: row.id,
    feature: row.feature,
    number: 'run',
    title: row.title,
    file: '',
    execution: 'failed',
    worker: 'none',
    reportsSummary: '',
    blockedBy: '',
    blockers: [],
    unresolvedBlockers: [],
    executionEntries: [],
    externals: [],
    eligibility: 'not-pending',
    ready: false,
    reasons: [row.message],
    errors: [row.message],
    stage: 'person',
    waitsFor: row.waitsFor,
    needs: ['blocked'],
    rowKind: row.rowKind,
    hint: row.hint,
    owner: needYouOwner('derived'),
  }
}

/**
 * Build the synthetic `need-you` Task view for one run stopped at
 * `needs-decision` because the overall review recorded findings. It is derived
 * state, never a ticket: the id comes from the run row prefix and no ticket
 * file is written or changed.
 */
function runNeedsDecisionView(record: WorkspaceRunRecord, language: HostLanguage): NeedYouTaskRow {
  const row = runNeedsDecisionNeedYouRow({
    feature: record.feature,
    message: record.stopMessage ?? '',
    language,
  })
  return {
    id: row.id,
    feature: row.feature,
    number: 'run',
    title: row.title,
    file: '',
    execution: 'needs-decision',
    worker: 'none',
    reportsSummary: '',
    blockedBy: '',
    blockers: [],
    unresolvedBlockers: [],
    executionEntries: [],
    externals: [],
    eligibility: 'not-pending',
    ready: false,
    reasons: [row.message],
    errors: [row.message],
    stage: 'person',
    waitsFor: row.waitsFor,
    needs: ['answer'],
    rowKind: row.rowKind,
    hint: row.hint,
    owner: needYouOwner('derived'),
  }
}

/**
 * Build the synthetic `need-you` Task view for one stalled verify/merge lock
 * holder. It is derived queue state, never a ticket: the id carries the
 * holder's request id, and no ticket file is written or changed. The row
 * disappears when the holder releases the lock (or its queue request settles
 * and a later acquisition reclaims the orphan).
 */
function verifyLockStalledView(holder: VerifyLockHolder, language: HostLanguage): NeedYouTaskRow {
  const beat = Date.parse(holder.heartbeatAt)
  const age = Number.isFinite(beat) ? `${Math.max(0, Date.now() - beat)}ms` : 'an unreadable age'
  const kind = holder.role === 'verify' ? 'verification' : 'merge'
  const message = `The ${kind} lock for feature ${holder.feature} (task ${holder.task}, request ${holder.requestId}) `
    + `is stalled: its last heartbeat is ${age} old, past the ${holder.heartbeatTimeoutMs}ms timeout. `
    + 'A merge or verification waits behind it; the lock is not stolen while the holder is still running. '
    + 'Inspect the integration queue request and release the holder.'
  return {
    id: `verify-lock-stalled:${holder.requestId}`,
    feature: holder.feature,
    number: 'lock',
    title: message,
    file: '',
    execution: 'blocked',
    worker: 'none',
    reportsSummary: '',
    blockedBy: '',
    blockers: [],
    unresolvedBlockers: [],
    executionEntries: [],
    externals: [],
    eligibility: 'not-pending',
    ready: false,
    reasons: [message],
    errors: [message],
    stage: 'person',
    waitsFor: 'blocked',
    needs: ['blocked'],
    rowKind: 'derived',
    hint: needYouRowHint('derived', language),
    // A stalled lock holder is derived queue state, never a person's decision:
    // the same derived -> domain-lead mapping as every other run row.
    owner: needYouOwner('derived'),
  }
}

/**
 * Whether one feature carries the `spec.md` the controller's run checks
 * require. A feature without a spec cannot be delegated, so it is never an
 * authorization todo.
 */
async function featureHasSpecFile(root: string, feature: string): Promise<boolean> {
  try {
    return (await stat(join(root, '.scratch', feature, 'spec.md'))).isFile()
  } catch {
    return false
  }
}

/** Whether one recorded scope names this pair, whatever the record's status. */
function authorityScopeNamesPair(
  authority: PortfolioRunAuthorityRecord | undefined,
  workspace: string,
  feature: string,
): boolean {
  if (authority === undefined) return false
  if (authority.scope.kind === 'all') return true
  return authority.scope.items.some(item => item.workspace === workspace && item.feature === feature)
}

/**
 * Whether an effective authorization already covers this pair: the active run
 * authority scope, a pending / started batch item, or an issued / started run
 * grant. Exactly the union the controller's `delegate` reads, so a feature is
 * never reported as "awaiting authorization" while the controller may start it.
 */
function authorizationCoversPair(input: {
  authority: PortfolioRunAuthorityRecord | undefined
  batches: readonly BatchRecord[]
  grants: RunGrantState
  workspace: string
  feature: string
}): boolean {
  if (runAuthorityCovers(input.authority, input.workspace, input.feature)) return true
  if (input.batches.some(batch => batch.items.some(item => (
    item.workspace === input.workspace
    && item.feature === input.feature
    && (item.status === 'pending' || item.status === 'started')
  )))) return true
  return activeRunGrant(input.grants, input.workspace, input.feature) !== undefined
}

/**
 * Whether the human already made a no decision for this pair: the recorded
 * authority was revoked for it, or a batch item for it was explicitly revoked.
 * A revoked authorization never produces a row again.
 */
function authorizationWasRevoked(input: {
  authority: PortfolioRunAuthorityRecord | undefined
  batches: readonly BatchRecord[]
  workspace: string
  feature: string
}): boolean {
  if (input.authority?.status === 'revoked'
    && authorityScopeNamesPair(input.authority, input.workspace, input.feature)) return true
  return input.batches.some(batch => batch.items.some(item => (
    item.workspace === input.workspace
    && item.feature === input.feature
    && item.status === 'revoked'
  )))
}

/**
 * Build the derived `authorization` need-you view for one feature that needs
 * a run but has no effective authorization yet. It is synthetic state, never a
 * ticket: the id comes from `authorization:<feature>` and no ticket file is
 * written or changed. The row is `person` and its owner is derived from the
 * `authorization` guidance kind through the one owner map (human).
 */
function authorizationView(input: {
  feature: string
  ready: readonly (string | AuthorizationReadyTask)[]
  language: HostLanguage
}): NeedYouTaskRow {
  const row = authorizationNeedYouRow({
    feature: input.feature,
    ready: input.ready,
    language: input.language,
  })
  return {
    id: row.id,
    feature: row.feature,
    number: 'authorization',
    title: row.title,
    file: '',
    execution: 'blocked',
    worker: 'none',
    reportsSummary: '',
    blockedBy: '',
    blockers: [],
    unresolvedBlockers: [],
    executionEntries: [],
    externals: [],
    eligibility: 'not-pending',
    ready: false,
    reasons: [row.message],
    errors: [row.message],
    stage: 'person',
    waitsFor: row.waitsFor,
    needs: ['blocked'],
    rowKind: row.rowKind,
    hint: row.hint,
    owner: needYouOwner('authorization'),
  }
}

async function loadTickets(root: string, feature: string, archived = false): Promise<LoadedTicket[]> {
  const issuesDirectory = archived
    ? join(root, '.scratch', 'archive', feature, 'issues')
    : join(root, '.scratch', feature, 'issues')
  let entries
  try {
    entries = await readdir(issuesDirectory, { withFileTypes: true })
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      throw new TaskOperationError(
        'feature-not-found',
        `Feature ${JSON.stringify(feature)} has no issues directory at ${issuesDirectory}.`,
      )
    }
    throw error
  }
  const files = entries
    .filter(entry => entry.isFile() && /^\d+-.+\.md$/u.test(entry.name))
    .map(entry => entry.name)
    .sort((left, right) => {
      const leftNumber = normalizeNumberKey(/^(\d+)-/u.exec(left)?.[1] ?? '')
      const rightNumber = normalizeNumberKey(/^(\d+)-/u.exec(right)?.[1] ?? '')
      const numeric = Number(leftNumber) - Number(rightNumber)
      if (numeric !== 0) return numeric
      if (leftNumber !== rightNumber) return leftNumber.localeCompare(rightNumber)
      return left.localeCompare(right)
    })
  const tickets: LoadedTicket[] = []
  for (const fileName of files) {
    const match = /^(\d+)-.+\.md$/u.exec(fileName)
    if (match === null) continue
    const number = match[1] ?? ''
    const filePath = join(issuesDirectory, fileName)
    const content = await readFile(filePath, 'utf8')
    tickets.push({
      fileName,
      number,
      numberKey: normalizeNumberKey(number),
      filePath,
      content,
      parsed: parseTicketContent(content, fileName),
    })
  }
  return tickets
}

async function featureDirectories(root: string): Promise<string[]> {
  let entries
  try {
    entries = await readdir(join(root, '.scratch'), { withFileTypes: true })
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return []
    throw error
  }
  return entries
    .filter(entry => entry.isDirectory() && !isFeatureArchiveDirectoryName(entry.name))
    .map(entry => entry.name)
    .sort((left, right) => left.localeCompare(right))
}

function resolveTicket(tickets: LoadedTicket[], feature: string, taskInput: string): LoadedTicket {
  const raw = typeof taskInput === 'string' ? taskInput.trim() : ''
  if (raw === '') {
    throw new TaskOperationError('invalid-task-id', 'Task id is required, for example <feature>/<NN>.')
  }
  let numberKey: string
  const qualified = /^([^/\s]+)\/(\d+)$/u.exec(raw)
  if (qualified !== null) {
    if (qualified[1] !== feature) {
      throw new TaskOperationError(
        'invalid-task-id',
        `Task id ${JSON.stringify(raw)} does not belong to feature ${JSON.stringify(feature)}.`,
      )
    }
    numberKey = normalizeNumberKey(qualified[2] ?? '')
  } else if (/^\d+$/u.test(raw)) {
    numberKey = normalizeNumberKey(raw)
  } else {
    throw new TaskOperationError(
      'invalid-task-id',
      `Task id must be <feature>/<NN> or <NN>; received ${JSON.stringify(raw)}.`,
    )
  }
  const matches = tickets.filter(ticket => ticket.numberKey === numberKey)
  if (matches.length === 0) {
    throw new TaskOperationError('task-not-found', `Task ${raw} was not found in feature ${JSON.stringify(feature)}.`)
  }
  if (matches.length > 1) {
    throw new TaskOperationError(
      'task-id-ambiguous',
      `Task number ${raw} matches multiple files in feature ${JSON.stringify(feature)}: `
        + matches.map(ticket => ticket.fileName).join(', '),
    )
  }
  return matches[0]
}

function isLegalTransition(from: string, to: string): boolean {
  if (from === to) return true
  // A dropped ticket is a human decision and a terminal state: nothing
  // reopens it, and no generic set_execution call may create one.
  if (from === 'done' || from === 'dropped') return false
  if (to === 'dropped') return false
  // A draft is not dispatchable yet: the Domain Lead finalises it by moving
  // it to pending; every other existing transition stays as it was.
  if (from === 'draft') return to === 'pending'
  if (to === 'running') return true
  if (from === 'pending') return false
  if (from === 'running') {
    return to === 'review' || to === 'blocked' || to === 'needs-decision' || to === 'failed'
  }
  if (from === 'review') {
    return to === 'done' || to === 'blocked' || to === 'needs-decision' || to === 'failed'
  }
  return false
}

function allowedTargets(from: string): string[] {
  if (from === 'done' || from === 'dropped') return []
  if (from === 'draft') return ['pending']
  if (from === 'pending') return ['running']
  if (from === 'running') return ['review', 'blocked', 'needs-decision', 'failed']
  if (from === 'review') return ['done', 'blocked', 'needs-decision', 'failed']
  return ['running']
}

/**
 * Describe the regression evidence a bug fix Task is missing before it may
 * enter done. A bug fix Task is executed by a Worker, so its latest Worker
 * Report is the Report the evidence must live in; an integration report
 * (worker none) never substitutes for it.
 * @param ticket - parsed bug ticket.
 * @returns one human-readable missing-evidence description per gap.
 */
function regressionEvidenceGap(ticket: ParsedTicket): string[] {
  let latest: ExecutionEntry | undefined
  for (const entry of ticket.executionEntries) {
    if (!isWorkerReportEntry(entry)) continue
    if (latest === undefined || entry.execution >= latest.execution) latest = entry
  }
  if (latest === undefined) {
    return [
      'a done Worker Report containing reproduction evidence and the post-fix result '
        + '(the ticket has no Worker Report)',
    ]
  }
  const status = typeof latest.status === 'string' ? latest.status.trim() : ''
  if (status !== 'done') {
    return [`a done Worker Report (the latest Worker Report status is ${JSON.stringify(status || 'unknown')})`]
  }
  return missingRegressionEvidence(latest.verification ?? [])
}

async function writeAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  await writeFile(temporary, content, 'utf8')
  await rename(temporary, path)
}

/**
 * Optional seams for the experience pool. Omitted values use the real
 * repair-request store, the default timeout and the Host logger, so existing
 * callers keep working unchanged.
 */
export interface TaskExperienceDeps {
  /** Repair-request ledger read seam; defaults to the real store. */
  repairs?: { read(): Promise<RepairRequestState> }
  /** Budget for one best-effort ledger read; defaults to {@link EXPERIENCE_TIMEOUT_MS}. */
  timeoutMs?: number
  /** Readable warning sink for a failed lookup; defaults to the Host logger. */
  warn?: (message: string, detail?: unknown) => void
  /** Durable human decision ledger; defaults to the plugin data file. */
  decisions?: HumanDecisionStore
}

/** Resolve injection B's cause and files for one blocked ticket. */
function blockedExperienceKey(task: TaskView): { cause: CauseValue; files: string[] } {
  const latest = latestExecutionEntry(task.executionEntries)
  const cause: CauseValue = latest?.cause === undefined || latest.cause === ''
    ? task.blockedCause === 'integration-conflict'
      ? 'race'
      : task.blockedCause === 'verification-failed'
        ? 'code'
        : ''
    : latest.cause
  return { cause, files: readCauseFilesForExperience(latest?.files) }
}

function readCauseFilesForExperience(files: readonly string[] | undefined): string[] {
  if (files === undefined) return []
  return files.filter(file => typeof file === 'string' && file.trim() !== '')
}

/** One blocked ticket's injection B sentence, or `''` when there is no history. */
function blockedExperienceSummary(
  task: TaskView,
  records: readonly ExperienceRecord[],
  language: HostLanguage,
): string {
  if (task.execution !== 'blocked') return ''
  const key = blockedExperienceKey(task)
  return renderExperienceSummary(summarizeExperience(records, key), language)
}

/**
 * Append injection B to the blocked ticket's existing reason text. The reasons
 * array keeps its length: the sentence is appended to the last existing reason
 * instead of becoming a new row, so every current message/row count is
 * unchanged.
 */
function withBlockedExperience(
  task: TaskView,
  records: readonly ExperienceRecord[],
  language: HostLanguage,
): TaskView {
  const summary = blockedExperienceSummary(task, records, language)
  // A blocked Task always carries at least one reason (`execution is blocked`).
  // Never create the first one here: injection B only expands existing copy.
  if (summary === '' || task.reasons.length === 0) return task
  const reasons = [...task.reasons.slice(0, -1), `${task.reasons.at(-1)}; ${summary}`]
  return { ...task, reasons }
}

/**
 * Append injection B to one derived run row's existing message. The row count
 * and the message count stay exactly as they were; only the copy grows.
 */
function withRunExperience(
  row: NeedYouTaskRow,
  record: WorkspaceRunRecord,
  cause: CauseValue,
  viewById: ReadonlyMap<string, TaskView>,
  records: readonly ExperienceRecord[],
  language: HostLanguage,
): NeedYouTaskRow {
  if (cause === '') return row
  const stopTaskId = record.stopTaskId ?? ''
  const stopTask = stopTaskId === '' ? undefined : viewById.get(stopTaskId)
  const latest = stopTask === undefined ? undefined : latestExecutionEntry(stopTask.executionEntries)
  const summary = renderExperienceSummary(
    summarizeExperience(records, { cause, files: readCauseFilesForExperience(latest?.files) }),
    language,
  )
  if (summary === '') return row
  return {
    ...row,
    title: `${row.title}\n${summary}`,
    reasons: [`${row.reasons[0] ?? row.title}\n${summary}`],
  }
}

/**
 * Create the plugin's Task operation surface.
 * @param ctx - real Host context.
 * @param workspaceOperations - T02's shared Workspace operations and binding store.
 * @param planningSignal - optional signal fired after a write moved a ticket to
 *   a person state; the Host wires this to the Domain Lead wake-up.
 * @param experience - optional experience-pool seams (ledger read, timeout, warning).
 * @returns serialized Task operations for the bound Domain Lead.
 */
export function createTaskOperations(
  ctx: Context,
  workspaceOperations: WorkspaceOperations,
  planningSignal?: TaskPlanningSignal,
  experience: TaskExperienceDeps = {},
): TaskOperations {
  const queues = new Map<string, Promise<void>>()
  const language = hostLanguage(ctx)
  const repairs = experience.repairs ?? new RepairRequestStore()
  const decisions = experience.decisions ?? new HumanDecisionStore()
  const experienceTimeoutMs = experience.timeoutMs ?? EXPERIENCE_TIMEOUT_MS
  const warnExperience = experience.warn ?? ((message: string, detail?: unknown) => {
    ctx.logger.warn(message, detail)
  })

  /**
   * Read the experience pool for one Workspace. Failure and timeout are
   * deliberately non-fatal: the caller warns and continues with no history, so
   * a ticket write or a status read is never blocked by this lookup.
   */
  async function readExperience(root: string): Promise<ExperienceRecord[]> {
    try {
      const state = await withExperienceTimeout(() => repairs.read(), experienceTimeoutMs)
      return experienceRecordsFromRepairs(Object.values(state.requests), root)
    } catch (error) {
      warnExperience(
        'superagent: reading the experience pool failed; continuing without it',
        error,
      )
      return []
    }
  }

  /**
   * One lazy read per operation call: an operation that inspects several
   * features or a blocked ticket plus a run row reads the ledger once.
   */
  function experienceLoader(root: string): () => Promise<ExperienceRecord[]> {
    let pending: Promise<ExperienceRecord[]> | undefined
    return () => (pending ??= readExperience(root))
  }

  function runExclusive<T>(root: string, task: () => Promise<T>): Promise<T> {
    const previous = queues.get(root) ?? Promise.resolve()
    const next = previous.then(task, task)
    queues.set(root, next.then(() => undefined, () => undefined))
    return next
  }

  async function binding(input: { agent: Agent; signal?: AbortSignal; workspace?: string }): Promise<string> {
    const result = await workspaceOperations.requireBoundMain(input)
    return result.workspace.root
  }

  async function locked<T>(
    input: { agent: Agent; signal?: AbortSignal; workspace?: string },
    task: (root: string) => Promise<T>,
  ): Promise<T> {
    const root = await binding(input)
    return await runExclusive(root, async () => {
      const current = await binding(input)
      if (current !== root) {
        throw new TaskOperationError(
          'workspace-changed',
          `The Session's bound Workspace changed from ${root} to ${current} while the operation was waiting.`,
        )
      }
      return await task(root)
    })
  }

  /**
   * Whether the feature's live run has no free Worker slot for another ready
   * ticket, derived from the persisted run record's real capacity facts.
   *
   * A run record left over from a crashed process is not trusted: only a live
   * run control of this process marks the slot wait, so a stale record can
   * never make a ticket look held.
   */
  async function liveRunSlotSaturation(
    root: string,
    feature: string,
    views: readonly TaskView[],
  ): Promise<boolean> {
    if (liveRunControl(root, feature) === undefined) return false
    try {
      const state = await new WorkspaceRunStore().read()
      const record = state.runs[workspaceRunStateKey(root, feature)]
        ?? Object.values(state.runs).find(candidate => (
          candidate.workspace === root && candidate.feature === feature
        ))
      if (record === undefined) return false
      return runSlotsSaturated(runSlotCapacityFacts(record, views))
    } catch (error) {
      ctx.logger.warn('superagent: reading the live run capacity for the slot wait failed: %o', error)
      return false
    }
  }

  /**
   * Build the Task views, including the live run's Worker-slot wait, and,
   * when any ticket is blocked, append injection B to that ticket's existing
   * reason text. The loader is opt-in so a caller that never reads blocked
   * tickets pays no ledger read at all.
   */
  async function viewsWithWarningsFor(
    root: string,
    feature: string,
    tickets: LoadedTicket[],
    loadExperience?: () => Promise<ExperienceRecord[]>,
    slotAvailable?: boolean,
  ): Promise<{ views: TaskView[]; warnings: string[] }> {
    let views = tickets.map(ticket => buildTaskView(ticket, tickets, feature))
    if (loadExperience !== undefined && views.some(task => task.execution === 'blocked')) {
      const records = await loadExperience()
      if (records.length > 0) views = views.map(task => withBlockedExperience(task, records, language))
    }
    const saturated = slotAvailable === false
      || (slotAvailable === undefined && await liveRunSlotSaturation(root, feature, views))
    const marked = saturated ? markSlotWaiting(views) : views
    return { views: marked, warnings: [] }
  }

  async function viewsFor(
    root: string,
    feature: string,
    tickets: LoadedTicket[],
    loadExperience?: () => Promise<ExperienceRecord[]>,
    slotAvailable?: boolean,
  ): Promise<TaskView[]> {
    return (await viewsWithWarningsFor(root, feature, tickets, loadExperience, slotAvailable)).views
  }

  /**
   * Tell the Host's planning wake-up that a write moved a ticket into a state a
   * person or the Domain Lead must look at. A failing signal must never
   * turn a successful ticket write into a failed operation.
   */
  function signalPersonState(
    root: string,
    feature: string,
    number: string,
    execution: string,
  ): void {
    if (planningSignal !== undefined) {
      try {
        planningSignal.taskStateChanged({
          workspace: root,
          feature,
          task: `${feature}/${number}`,
          execution,
        })
      } catch (error) {
        ctx.logger.warn('superagent: signalling the planning wake-up failed: %o', error)
      }
    }
    // The ticket file is already durably written and re-read: a ticket that
    // entered blocked / needs-decision is a `run.needs-human` candidate. The
    // observer runs after the transition, never from a periodic scan, and it
    // must not depend on whether a planning signal was wired.
    notifyFeatureChanged(root, feature)
  }

  /**
   * Tell a live run of the same Workspace feature that a ticket write moved
   * the derived scheduling graph. An in-flight run re-reads its frontier from
   * this durable hint; with no registered run the call is a no-op (the graph is
   * re-derived on the next start anyway). A failing write never fails the
   * ticket mutation.
   */
  function signalSchedulingWake(
    root: string,
    feature: string,
    number: string,
    change: SchedulingChangeKind,
  ): void {
    notifySchedulingWake({ workspace: root, feature, task: `${feature}/${number}`, change })
  }

  return {
    async list(input) {
      const feature = normalizeFeature(input.feature)
      return await locked(input, async (root) => {
        const tickets = await loadTickets(root, feature, input.archived === true)
        return {
          workspace: root,
          feature,
          tasks: await viewsFor(root, feature, tickets, experienceLoader(root), input.slotAvailable),
        }
      })
    },

    async listForProjection(input) {
      input.signal?.throwIfAborted()
      const feature = normalizeFeature(input.feature)
      const workspace = typeof input.workspace === 'string' ? input.workspace.trim() : ''
      if (workspace === '' || workspace.includes('\0')) {
        throw new TaskOperationError(
          'invalid-request',
          'listForProjection requires an explicit Workspace root.',
        )
      }
      const tickets = await loadTickets(workspace, feature, input.archived === true)
      input.signal?.throwIfAborted()
      return {
        workspace,
        feature,
        tasks: await viewsFor(workspace, feature, tickets, experienceLoader(workspace)),
      }
    },

    async authorizationDecision(input) {
      input.signal?.throwIfAborted()
      const feature = normalizeFeature(input.feature)
      const workspace = typeof input.workspace === 'string' ? input.workspace.trim() : ''
      if (workspace === '' || workspace.includes('\0')) {
        throw new TaskOperationError(
          'invalid-request',
          'authorizationDecision requires an explicit Workspace root.',
        )
      }
      /**
       * Fail closed: when one of the three coverage records cannot be read, the
       * gate cannot answer. No row and no notification is the safe answer, and
       * a readable warning tells the Host why.
       */
      const unreadable = (detail: string): TaskAuthorizationDecision => {
        ctx.logger.warn(
          'superagent: reading the authorization state of feature %s failed: %s',
          feature,
          detail,
        )
        return { workspace, feature, needed: false, reason: 'state-unreadable' }
      }
      // Archived features are cold storage: the row producer skips them, so the
      // notification must too (a legacy marker-only archive still has live files).
      if (await isFeatureArchived(workspace, feature)) {
        return { workspace, feature, needed: false, reason: 'no-run-needed' }
      }
      let tickets: LoadedTicket[]
      try {
        tickets = await loadTickets(workspace, feature)
      } catch (error) {
        if (error instanceof TaskOperationError && error.code === 'feature-not-found') {
          return { workspace, feature, needed: false, reason: 'no-run-needed' }
        }
        throw error
      }
      input.signal?.throwIfAborted()
      const views = await viewsFor(workspace, feature, tickets)
      const readyViews = views.filter(view => view.ready)
      // The row and the notification share the one run-need predicate: a feature
      // with no ready / review / verification-failed ticket needs no run, so it
      // never asks a person for an authorization.
      if (!featureNeedsRun({ ready: readyViews.map(view => view.id), tasks: views })) {
        return { workspace, feature, needed: false, reason: 'no-run-needed' }
      }
      if (!(await featureHasSpecFile(workspace, feature))) {
        return { workspace, feature, needed: false, reason: 'no-spec' }
      }
      let authorityRecord: PortfolioRunAuthorityRecord | undefined
      let batches: BatchRecord[]
      let grants: RunGrantState
      try {
        authorityRecord = (await new PortfolioRunAuthorityStore().read()).authority
      } catch (error) {
        return unreadable(`the run authority is unreadable: ${String(error)}`)
      }
      try {
        batches = Object.values((await new BatchStore().read()).batches)
      } catch (error) {
        return unreadable(`the batch authorizations are unreadable: ${String(error)}`)
      }
      try {
        grants = await new RunGrantStore().read()
      } catch (error) {
        return unreadable(`the run grants are unreadable: ${String(error)}`)
      }
      const facts = { authority: authorityRecord, batches, workspace, feature }
      // The person's explicit no wins over everything: a revoked authority or a
      // revoked batch item never asks again.
      if (authorizationWasRevoked(facts)) {
        return { workspace, feature, needed: false, reason: 'revoked' }
      }
      // An effective authorization (the same union the controller's delegate
      // reads) means there is nothing to ask: no new notification.
      if (authorizationCoversPair({ ...facts, grants })) {
        return { workspace, feature, needed: false, reason: 'covered' }
      }
      // The card names each ready ticket by its title; `details.scope` keeps
      // only the ids, so the full list stays in "see details".
      const ready = readyViews.map(view => ({ id: view.id, title: view.title }))
      const outcome = await decisions.run(state => upsertAuthorizationDecision(state, {
        workspace,
        feature,
        language,
        ...(ready.length === 0 ? {} : { ready }),
        at: new Date().toISOString(),
      }))
      return {
        workspace,
        feature,
        needed: true,
        reason: 'needs-authorization',
        request: outcome.request,
      }
    },

    async needYou(input) {
      return await locked(input, async (root) => {
        const tasks: NeedYouTaskRow[] = []
        /** Archived features are cold storage: no need_you row may name one. */
        const archivedFeatures = new Set<string>()
        const loadExperience = experienceLoader(root)
        /** Current Task views by id, used by injection B's run rows. */
        const viewById = new Map<string, TaskView>()
        /** Features whose every ticket already reached `done`. */
        const completed = new Set<string>()
        /** Current ticket ids per feature, used to decide run-record convergence. */
        const featureTaskIds = new Map<string, string[]>()
        /** Features that need a run and carry a spec, checked for authorization below. */
        const authorizationCandidates: Array<{ feature: string; ready: AuthorizationReadyTask[] }> = []
        for (const name of await featureDirectories(root)) {
          let feature: string
          try {
            feature = normalizeFeature(name)
          } catch {
            continue
          }
          if (await isFeatureArchived(root, feature)) {
            // Archived features are cold storage: neither a kept ticket nor a
            // derived run / failure / lock row may resurface in need_you.
            archivedFeatures.add(feature)
            continue
          }
          let tickets: LoadedTicket[]
          try {
            tickets = await loadTickets(root, feature)
          } catch (error) {
            if (error instanceof TaskOperationError && error.code === 'feature-not-found') continue
            throw error
          }
          const views = await viewsFor(root, feature, tickets, loadExperience)
          featureTaskIds.set(feature, views.map(view => view.id))
          if (views.length > 0 && views.every(task => task.execution === 'done')) completed.add(feature)
          for (const task of views) {
            viewById.set(task.id, task)
            if (task.stage !== 'person') continue
            const kind = needYouTicketKind(task)
            const hint = needYouRowHint(kind, language)
            // Injection B: the summary is appended to the existing hint, never
            // a new row. A ticket without matching history keeps the hint
            // byte-identical.
            const summary = task.execution === 'blocked'
              ? blockedExperienceSummary(task, await loadExperience(), language)
              : ''
            tasks.push({
              ...task,
              rowKind: 'ticket',
              hint: summary === '' ? hint : `${hint} ${summary}`,
              owner: needYouOwner(kind),
            })
          }
          // An authorization row is derived only for a feature that needs a
          // run now (the same shared predicate the controller's delegate and
          // the auto-scheduler use) and carries the spec.md those checks need.
          // The ready list keeps each ticket's title and one-line what-to-build
          // so the person sees which work the decision is about.
          const readyViews = views.filter(view => view.ready)
          const ready = readyViews.map(view => view.id)
          if (featureNeedsRun({ ready, tasks: views }) && await featureHasSpecFile(root, feature)) {
            authorizationCandidates.push({
              feature,
              ready: readyViews.map(view => {
                const ticket = tickets.find(candidate => candidate.number === view.number)
                return {
                  id: view.id,
                  title: view.title,
                  whatToBuild: ticket?.parsed.whatToBuild,
                }
              }),
            })
          }
        }
        try {
          const stale: OrchestratorFailureRecord[] = []
          for (const failure of await readOrchestratorFailures(root)) {
            // A feature whose every ticket is done needs no re-authorization or
            // retry: an old orchestrator-failure row for it is a false alarm.
            // Hide it and clear it through the same normal code path as a
            // successful start/completion. A missing report is different: the
            // run may be fully done yet the human still has to know the
            // orchestrator never reported a terminal state.
            if (completed.has(failure.feature) && failure.kind !== 'report-missing') {
              stale.push(failure)
              continue
            }
            tasks.push(orchestratorFailureView(failure, language))
          }
          for (const failure of stale) {
            try {
              await clearOrchestratorFailures(root, failure.feature)
            } catch (error) {
              ctx.logger.warn('superagent: clearing a completed feature orchestrator failure failed: %o', error)
            }
          }
        } catch (error) {
          ctx.logger.warn('superagent: reading orchestrator failure state failed: %o', error)
        }
        // A stale `run-*` row is derived from a terminal run failure that the
        // recorded overall-review pass already covers (every ticket is done and
        // the pass reviewed exactly that set). Converge such a record here, on
        // the same read path that already clears stale orchestrator-failure
        // rows: otherwise an old Host's stale failure would keep deriving its
        // row forever, because a recorded review cannot be recorded twice for
        // the same Task set. The predicate is the review settlement's; a record
        // the current pass does not cover (findings, a partial review, a
        // person-initiated stop) is left untouched and keeps its row.
        let reviews: Record<string, FinalReviewRecord> = {}
        try {
          reviews = (await new FinalReviewStore().read()).reviews
        } catch (error) {
          ctx.logger.warn('superagent: reading review state for need_you failed: %o', error)
        }
        try {
          const runStore = new WorkspaceRunStore()
          let runState = await runStore.read()
          const covered = Object.entries(runState.runs).filter(([, record]) => {
            if (record.workspace !== root) return false
            const review = reviews[finalReviewStateKey(root, record.feature)]
            const taskIds = featureTaskIds.get(record.feature)
            return review !== undefined && taskIds !== undefined
              && reviewPassConvergesRun(record, review, taskIds)
          })
          if (covered.length > 0) {
            await runStore.run(async (state) => {
              const at = new Date().toISOString()
              for (const [key] of covered) {
                const record = state.runs[key]
                if (record === undefined) continue
                // Re-check against the freshly read state: a run that started
                // between this read and the write is not a stale failure.
                const review = reviews[finalReviewStateKey(root, record.feature)]
                const taskIds = featureTaskIds.get(record.feature)
                if (review === undefined || taskIds === undefined) continue
                convergeRunAfterReviewPass(record, review, taskIds, at)
              }
            })
            runState = await runStore.read()
          }
          for (const record of Object.values(runState.runs)) {
            if (record.workspace !== root) continue
            const cause = experienceCauseForRunStop(record.stopReason)
              || (record.status === 'needs-decision' ? 'code' : '')
            if (record.status === 'needs-decision') {
              const row = runNeedsDecisionView(record, language)
              tasks.push(cause === ''
                ? row
                : withRunExperience(row, record, cause, viewById, await loadExperience(), language))
            } else if (record.status === 'stopped' && record.stopReason === 'dispatch-failed') {
              const row = runDispatchFailedView(record, language)
              tasks.push(cause === ''
                ? row
                : withRunExperience(row, record, cause, viewById, await loadExperience(), language))
            }
          }
        } catch (error) {
          ctx.logger.warn('superagent: reading run state for need_you failed: %o', error)
        }
        // Authorization-class todo: one derived row for each feature that
        // needs a run but no effective authorization covers — no active run
        // authority in scope, no pending / started batch item, no issued /
        // started run grant. A record that was explicitly revoked (an
        // authority scope or a revoked batch item) never produces a row
        // again. All three stores are read-only here: need_you never writes
        // an authorization, a batch or a grant.
        if (authorizationCandidates.length > 0) {
          let authorityRecord: PortfolioRunAuthorityRecord | undefined
          let authorityLoaded = false
          let batches: BatchRecord[] | undefined
          let grants: RunGrantState | undefined
          try {
            authorityRecord = (await new PortfolioRunAuthorityStore().read()).authority
            authorityLoaded = true
          } catch (error) {
            ctx.logger.warn('superagent: reading the run authority for need_you failed: %o', error)
          }
          try {
            batches = Object.values((await new BatchStore().read()).batches)
          } catch (error) {
            ctx.logger.warn('superagent: reading batch authorizations for need_you failed: %o', error)
          }
          try {
            grants = await new RunGrantStore().read()
          } catch (error) {
            ctx.logger.warn('superagent: reading run grants for need_you failed: %o', error)
          }
          // Without the three authorization records the coverage question
          // cannot be answered: do not invent either a row or a decision.
          if (authorityLoaded && batches !== undefined && grants !== undefined) {
            for (const candidate of authorizationCandidates) {
              const facts = { authority: authorityRecord, batches, workspace: root, feature: candidate.feature }
              if (authorizationWasRevoked(facts)) continue
              if (authorizationCoversPair({ ...facts, grants })) continue
              tasks.push(authorizationView({
                feature: candidate.feature,
                ready: candidate.ready,
                language,
              }))
            }
          }
        }
        // A verify/merge lock whose holder is still running its queue request
        // but whose heartbeat is past the timeout is stalled: the lock is not
        // stolen, and this derived row sends a person to the holder.
        try {
          const locks = await new VerifyLockStore().read()
          const queueState = await new IntegrationQueueStore().read()
          const requests = queueState.workspaces[root]?.requests ?? []
          for (const holder of stalledVerifyLockHolders({ locks, requests, workspace: root })) {
            tasks.push(verifyLockStalledView(holder, language))
          }
        } catch (error) {
          ctx.logger.warn('superagent: reading the verify lock for need_you failed: %o', error)
        }
        
        const visible = archivedFeatures.size === 0
          ? tasks
          : tasks.filter(task => !archivedFeatures.has(task.feature))
        const owner = input.owner
        return {
          workspace: root,
          tasks: owner === undefined ? visible : visible.filter(task => task.owner === owner),
        }
      })
    },

    async readiness(input) {
      const feature = normalizeFeature(input.feature)
      return await locked(input, async (root) => {
        const tickets = await loadTickets(root, feature)
        const { views: tasks, warnings } = await viewsWithWarningsFor(
          root,
          feature,
          tickets,
          experienceLoader(root),
          input.slotAvailable,
        )
        return {
          workspace: root,
          feature,
          tasks,
          ready: tasks.filter(task => task.ready).map(task => task.id),
          ineligible: tasks.filter(task => task.eligibility === 'ineligible').map(task => task.id),
          ...(warnings.length === 0 ? {} : { warnings }),
        }
      })
    },

    async read(input) {
      const feature = normalizeFeature(input.feature)
      return await locked(input, async (root) => {
        const tickets = await loadTickets(root, feature)
        const ticket = resolveTicket(tickets, feature, input.task)
        const view = buildTaskView(ticket, tickets, feature)
        if (view.execution !== 'blocked') {
          return { workspace: root, feature, task: view }
        }
        const records = await experienceLoader(root)()
        return {
          workspace: root,
          feature,
          task: records.length === 0 ? view : withBlockedExperience(view, records, language),
        }
      })
    },

    async setExecution(input) {
      const feature = normalizeFeature(input.feature)
      const state = input.state as string
      if (!validStates.includes(state)) {
        throw new TaskOperationError(
          'invalid-execution-state',
          `Unknown execution state ${JSON.stringify(input.state)}. `
            + `Valid states: ${EXECUTION_STATES.join(', ')}.`,
        )
      }
      let targetWorker: string
      if (state === 'running') {
        const worker = typeof input.worker === 'string' ? input.worker.trim() : ''
        if (worker === '' || worker.toLowerCase() === 'none') {
          throw new TaskOperationError(
            'invalid-worker',
            'Worker must name the active Worker when execution is running.',
          )
        }
        targetWorker = worker
      } else {
        if (input.worker !== undefined && input.worker.trim() !== 'none') {
          throw new TaskOperationError(
            'invalid-worker',
            'Worker must be none unless execution is running.',
          )
        }
        targetWorker = 'none'
      }
      if (input.task === undefined) {
        throw new TaskOperationError('invalid-task-id', 'Task id is required for set_execution.')
      }
      return await locked(input, async (root) => {
        const tickets = await loadTickets(root, feature)
        const ticket = resolveTicket(tickets, feature, input.task)
        const current = ticket.parsed.execution ?? DEFAULT_EXECUTION_STATE
        const currentWorker = ticket.parsed.worker ?? 'none'
        if (!validStates.includes(current)) {
          throw new TaskOperationError(
            'invalid-execution-state',
            `Task ${feature}/${ticket.number} has an invalid execution state ${JSON.stringify(current)}; fix the ticket before changing it.`,
          )
        }
        if (state === 'dropped') {
          throw new TaskOperationError(
            'invalid-transition',
            `Task ${feature}/${ticket.number} cannot be set to dropped with set_execution: dropping is a human `
              + 'cancellation decision, not an execution-state hop. Use the superagent_task "cancel" action with a '
              + 'reason; it records the decision under ## Executions and cascades the dependents to '
              + 'blocked(prerequisite-dropped).',
            { from: current, to: state },
          )
        }
        if (current === 'needs-decision' && state === 'pending') {
          throw new TaskOperationError(
            'invalid-transition',
            `Task ${feature}/${ticket.number} is needs-decision and cannot go straight to pending; `
              + 'record the human answer with the superagent_task "answer" action, which appends it under '
              + '## Executions and returns the Task to pending. '
              + `Allowed from needs-decision: ${allowedTargets(current).join(', ')}.`,
            { from: current, to: state },
          )
        }
        if (current === 'blocked' && (state === 'done' || state === 'needs-decision')) {
          throw new TaskOperationError(
            'invalid-transition',
            `Task ${feature}/${ticket.number} is blocked and cannot go straight to ${state} through set_execution; `
              + 'record the human resolution with the superagent_task "resolve" action. It takes a disposition '
              + '(done or needs-decision), a resolution note, and an evidence reference such as a merge commit '
              + 'or verification output; it appends an Execution entry and moves the Task without a fake running hop. '
              + 'A Task blocked by a merge conflict is instead pushed back to awaiting integration with the '
              + '"requeue_integration" action after the Domain Lead resolves the conflict. '
              + `Allowed from blocked: ${allowedTargets(current).join(', ')}.`,
            { from: current, to: state },
          )
        }
        if (current === 'failed' && state === 'pending') {
          throw new TaskOperationError(
            'invalid-transition',
            `Task ${feature}/${ticket.number} is failed and cannot go straight to pending through set_execution; `
              + 'record why the failure is fixed and its evidence with the superagent_task "retry" action. '
              + 'It appends an Execution entry (Status: retried, Worker: none) and returns the Task to pending '
              + 'without a fake running hop. '
              + `Allowed from failed: ${allowedTargets(current).join(', ')}.`,
            { from: current, to: state },
          )
        }
        if (current !== state && !isLegalTransition(current, state)) {
          throw new TaskOperationError(
            'invalid-transition',
            `Illegal execution transition for ${feature}/${ticket.number}: ${current} -> ${state}. `
              + `Allowed from ${current}: ${allowedTargets(current).join(', ') || 'none (terminal)'}.`
              + (current === 'blocked'
                ? ' A Task blocked by a merge conflict is requeued for integration with the superagent_task '
                  + '"requeue_integration" action after the Domain Lead resolves the conflict; a verification-failed '
                  + 'blocked Task is re-verified by the integrate action. Never fake a running hop.'
                : '')
              + (current === 'failed'
                ? ' A failed Task is reset to pending with the superagent_task "retry" action after the cause is '
                  + 'fixed; never fake a running hop.'
                : ''),
            { from: current, to: state },
          )
        }
        if (current === 'running' && state === 'running' && currentWorker !== targetWorker) {
          throw new TaskOperationError(
            'invalid-transition',
            `Task ${feature}/${ticket.number} is already running with Worker ${currentWorker}; `
              + 'a running task cannot replace its active Worker in place.',
            { from: current, to: state },
          )
        }
        if (state === 'done' && current !== 'done' && isBugKind(ticket.parsed.kind)) {
          const missing = regressionEvidenceGap(ticket.parsed)
          if (missing.length > 0) {
            throw new TaskOperationError(
              'invalid-report',
              `Bug fix Task ${feature}/${ticket.number} cannot reach done without regression evidence in its Report. `
                + `Missing: ${missing.join('; ')}. The ticket is unchanged.`,
              { task: `${feature}/${ticket.number}`, missing },
            )
          }
        }
        const reports = ticket.parsed.reports ?? 'none'
        const content = writeExecutionState(ticket.content, {
          execution: state,
          worker: targetWorker,
          reports,
        })
        const changed = content !== ticket.content
        if (changed) await writeAtomic(ticket.filePath, content)
        const refreshed = await loadTickets(root, feature)
        const updated = refreshed.find(candidate => candidate.filePath === ticket.filePath)
        if (updated === undefined) {
          throw new TaskOperationError('task-not-found', `Task ${feature}/${ticket.number} disappeared after writing.`)
        }
        // Judge the new state after the write and re-read, never from the
        // requested input: only a real transition into a person state wakes
        // the Workspace Domain Lead.
        const nextExecution = updated.parsed.execution ?? DEFAULT_EXECUTION_STATE
        if (changed
          && nextExecution !== current
          && (nextExecution === 'blocked' || nextExecution === 'needs-decision')) {
          signalPersonState(root, feature, updated.number, nextExecution)
        }
        if (changed && current === 'draft' && nextExecution === 'pending') {
          // The feature's first finalisation actually creates its fixed Run
          // Orchestrator Session: a named child of the live Portfolio
          // Controller, observable before any delegate. One Session per
          // feature, reused by every later run. A failure here must not undo
          // the finalised ticket; the first delegate then materialises the
          // reserved Session on demand (the fallback path).
          try {
            const existing = await readFixedOrchestrator(root, feature)
            if (existing?.spawnedAt === undefined) {
              const controller = (await new PortfolioControllerStore().read()).controller
              let parent: Agent | undefined
              if (controller === undefined) {
                ctx.logger.warn(
                  'superagent: no Portfolio Controller Session exists yet; the fixed orchestrator for %s stays reserved and named for the first delegate',
                  feature,
                )
              } else {
                parent = ctx.agents.get(SessionId(controller.sessionId))
                if (parent === undefined) {
                  const resolved = await ctx.sessionController.resolveAgent(SessionId(controller.sessionId))
                  if ('error' in resolved) {
                    ctx.logger.warn(
                      'superagent: resuming the Portfolio Controller Session to create the fixed orchestrator of %s failed: %o',
                      feature,
                      resolved.error,
                    )
                  } else {
                    parent = resolved.agent
                  }
                }
              }
              // Even without a controller, record the fixed id and its name;
              // the first delegate then materialises the Session on demand.
              await materialiseFixedOrchestratorAtFinalisation({
                ctx,
                workspace: root,
                feature,
                ...(parent === undefined ? {} : { parent }),
              })
            }
          } catch (error) {
            ctx.logger.warn('superagent: creating the fixed orchestrator session at first finalisation failed: %o', error)
          }
        }
        if (changed && nextExecution !== current) {
          signalSchedulingWake(root, feature, updated.number, nextExecution === 'draft'
            ? 'ticket-draft'
            : current === 'draft' && nextExecution === 'pending'
              ? 'ticket-finalised'
              : 'ticket-state')
        }
        // A draft is a human-waiting state (the deferred `run.needs-human`
        // event): a ticket that was just created as draft, or one a person just
        // finalised (`draft -> pending`), changes that state. Observe after the
        // write so the notification event is detected and the old draft state
        // stops; the transition never depends on the observer being installed.
        if (changed && (current === 'draft' || nextExecution === 'draft')) {
          notifyFeatureChanged(root, feature)
        }
        return {
          workspace: root,
          feature,
          task: buildTaskView(updated, refreshed, feature),
          changed,
        }
      })
    },

    async answer(input) {
      const feature = normalizeFeature(input.feature)
      const answer = typeof input.answer === 'string' ? input.answer.trim() : ''
      if (answer === '') {
        throw new TaskOperationError(
          'invalid-request',
          'A non-empty answer is required: the human answer is appended under ## Executions before the Task returns to pending.',
        )
      }
      const reference = typeof input.reference === 'string' ? input.reference.trim() : ''
      if (input.task === undefined) {
        throw new TaskOperationError('invalid-task-id', 'Task id is required for answer.')
      }
      return await locked(input, async (root) => {
        const tickets = await loadTickets(root, feature)
        const ticket = resolveTicket(tickets, feature, input.task)
        const current = ticket.parsed.execution ?? DEFAULT_EXECUTION_STATE
        if (!validStates.includes(current)) {
          throw new TaskOperationError(
            'invalid-execution-state',
            `Task ${feature}/${ticket.number} has an invalid execution state ${JSON.stringify(current)}; fix the ticket before recording an answer.`,
          )
        }
        if (current !== 'needs-decision') {
          throw new TaskOperationError(
            'invalid-transition',
            `Task ${feature}/${ticket.number} is ${current}, not needs-decision; only a needs-decision Task can record a human answer and return to pending.`,
            { from: current, to: 'pending' },
          )
        }
        const appended = appendExecutionAnswer(ticket.content, {
          answer,
          ...(reference === '' ? {} : { reference }),
          time: new Date().toISOString(),
        })
        const content = writeExecutionState(appended.content, {
          execution: 'pending',
          worker: 'none',
          reports: appended.reports,
        })
        const changed = content !== ticket.content
        if (changed) await writeAtomic(ticket.filePath, content)
        const refreshed = await loadTickets(root, feature)
        const updated = refreshed.find(candidate => candidate.filePath === ticket.filePath)
        if (updated === undefined) {
          throw new TaskOperationError('task-not-found', `Task ${feature}/${ticket.number} disappeared after writing.`)
        }
        if (changed) signalSchedulingWake(root, feature, updated.number, 'ticket-state')
        return {
          workspace: root,
          feature,
          task: buildTaskView(updated, refreshed, feature),
          changed,
          execution: appended.entry.execution,
        }
      })
    },

    async requestHumanDecision(input) {
      const feature = normalizeFeature(input.feature)
      const task = typeof input.task === 'string' && input.task.trim() !== ''
        ? input.task.trim()
        : undefined
      const topic = typeof input.topic === 'string' && input.topic.trim() !== ''
        ? input.topic.trim()
        : undefined
      if (task !== undefined && topic !== undefined) {
        throw new TaskOperationError(
          'invalid-request',
          'request_human_decision takes either a needs-decision Task id or a conversation topic, '
            + 'not both: a conversation question belongs to no ticket.',
        )
      }
      if (task === undefined && topic === undefined) {
        throw new TaskOperationError(
          'invalid-request',
          'A Task id (for a needs-decision ticket) or a conversation topic (for a question you ask a '
            + 'person directly in the session) is required for request_human_decision.',
        )
      }
      const text = {
        title: typeof input.title === 'string' ? input.title.trim() : '',
        decide: typeof input.decide === 'string' ? input.decide.trim() : '',
        whyNow: typeof input.whyNow === 'string' ? input.whyNow.trim() : '',
        recommendation: typeof input.recommendation === 'string'
          ? input.recommendation.trim()
          : '',
        howToReply: typeof input.howToReply === 'string' ? input.howToReply.trim() : '',
      }
      for (const [field, value] of Object.entries(text)) {
        if (value !== '') continue
        throw new TaskOperationError(
          'invalid-request',
          `A non-empty ${field} is required: the human notification is the written title plus `
            + 'exactly four lines (what to decide / why now / my recommendation / how to reply).',
          { field },
        )
      }
      // Structured choices reuse the shared 07 validation, so the ticket form,
      // the conversation form and the notification adapter accept and refuse
      // exactly the same shapes. Absent options add no fields and never invent
      // choices; an invalid selection is refused before anything is written.
      const selection = normalizeHumanDecisionOptions(input.options, input.recommendedOptionId)
      const detail = typeof input.detail === 'string' ? input.detail.trim() : ''
      return await locked(input, async (root) => {
        if (task === undefined) {
          const conversationTopic = topic
          if (conversationTopic === undefined) {
            throw new TaskOperationError(
              'invalid-request',
              'A conversation topic is required when no needs-decision Task id is given.',
            )
          }
          // A conversation question belongs to no ticket, so nothing about a
          // ticket, run or grant is read or written. The feature must still
          // exist: the observer only walks real features, so a request under a
          // missing feature could never reach the person's Feishu.
          await loadTickets(root, feature)
          const outcome = await decisions.run(state => upsertHumanDecision(state, {
            workspace: root,
            feature,
            topic: conversationTopic,
            ...text,
            ...selection,
            source: { kind: 'conversation', topic: conversationTopic },
            ...(detail === '' ? {} : { details: { note: detail } }),
            at: new Date().toISOString(),
          }))
          notifyFeatureChanged(root, feature)
          return {
            workspace: root,
            feature,
            sourceKind: 'conversation' as const,
            decision: outcome.request,
            created: outcome.created,
            versionChanged: outcome.versionChanged,
            changed: outcome.changed,
          }
        }
        const tickets = await loadTickets(root, feature)
        const ticket = resolveTicket(tickets, feature, task)
        const current = ticket.parsed.execution ?? DEFAULT_EXECUTION_STATE
        if (!validStates.includes(current)) {
          throw new TaskOperationError(
            'invalid-execution-state',
            `Task ${feature}/${ticket.number} has an invalid execution state ${JSON.stringify(current)}; `
              + 'fix the ticket before escalating it to a person.',
          )
        }
        if (current !== 'needs-decision') {
          throw new TaskOperationError(
            'invalid-transition',
            `Task ${feature}/${ticket.number} is ${current}, not needs-decision; a Worker report or a `
              + 'Domain Lead state write is not a human decision, so only a needs-decision Task can be escalated.',
            { from: current },
          )
        }
        const view = buildTaskView(ticket, tickets, feature)
        const latest = latestExecutionEntry(view.executionEntries)
        const unresolved = latest?.unresolved?.map(item => item.trim()).filter(item => item !== '')
        const needs = latest?.needs?.map(need => need.trim()).filter(need => need !== '')
        // Writing the request never rewrites the ticket: `**Execution:**` stays
        // needs-decision, the Worker stays whatever it was, and only the plugin
        // data ledger changes.
        const outcome = await decisions.run(state => upsertHumanDecision(state, {
          workspace: root,
          feature,
          task: view.id,
          ...text,
          ...selection,
          source: { kind: 'needs-decision', task: view.id, title: view.title },
          details: {
            execution: current,
            ...(detail === '' ? {} : { note: detail }),
            ...(latest === undefined ? {} : { lastExecution: latest.execution }),
            ...(latest?.status === undefined ? {} : { lastExecutionStatus: latest.status }),
            ...(latest?.summary === undefined ? {} : { summary: latest.summary }),
            ...(latest?.continuation === undefined ? {} : { continuation: latest.continuation }),
            ...(unresolved === undefined || unresolved.length === 0 ? {} : { unresolved }),
            ...(needs === undefined || needs.length === 0 ? {} : { needs }),
            ...(view.file === undefined ? {} : { file: view.file }),
          },
          at: new Date().toISOString(),
        }))
        // The escalation is the notification trigger: the observer re-reads the
        // ticket and the new request. A failed observation must never fail the
        // successful write (the helper is fire-and-forget).
        notifyFeatureChanged(root, feature)
        return {
          workspace: root,
          feature,
          task: view,
          sourceKind: 'needs-decision' as const,
          decision: outcome.request,
          created: outcome.created,
          versionChanged: outcome.versionChanged,
          changed: outcome.changed,
        }
      })
    },

    async resolve(input) {
      const feature = normalizeFeature(input.feature)
      const disposition = input.disposition as string
      if (!(RESOLUTION_DISPOSITIONS as readonly string[]).includes(disposition)) {
        throw new TaskOperationError(
          'invalid-request',
          `A blocked Task can only be resolved to ${RESOLUTION_DISPOSITIONS.join(' or ')}; `
            + `received ${JSON.stringify(input.disposition)}.`,
        )
      }
      const resolution = typeof input.resolution === 'string' ? input.resolution.trim() : ''
      if (resolution === '') {
        throw new TaskOperationError(
          'invalid-request',
          'A non-empty resolution note is required: it is appended under ## Executions as the human resolution.',
        )
      }
      const evidence = typeof input.evidence === 'string' ? input.evidence.trim() : ''
      if (evidence === '') {
        throw new TaskOperationError(
          'invalid-request',
          'A non-empty evidence reference is required (for example a merge commit or verification output): '
            + 'without it the resolved Task could reach done without proof of the resolution.',
        )
      }
      if (input.task === undefined) {
        throw new TaskOperationError('invalid-task-id', 'Task id is required for resolve.')
      }
      return await locked(input, async (root) => {
        const tickets = await loadTickets(root, feature)
        const ticket = resolveTicket(tickets, feature, input.task)
        const current = ticket.parsed.execution ?? DEFAULT_EXECUTION_STATE
        if (!validStates.includes(current)) {
          throw new TaskOperationError(
            'invalid-execution-state',
            `Task ${feature}/${ticket.number} has an invalid execution state ${JSON.stringify(current)}; fix the ticket before resolving it.`,
          )
        }
        if (current !== 'blocked') {
          throw new TaskOperationError(
            'invalid-transition',
            `Task ${feature}/${ticket.number} is ${current}, not blocked; only a blocked Task can be resolved by a person.`,
            { from: current, to: disposition },
          )
        }
        if (disposition === 'done' && isBugKind(ticket.parsed.kind)) {
          const missing = regressionEvidenceGap(ticket.parsed)
          if (missing.length > 0) {
            throw new TaskOperationError(
              'invalid-report',
              `Bug fix Task ${feature}/${ticket.number} cannot reach done without regression evidence in its Report. `
                + `Missing: ${missing.join('; ')}. The ticket is unchanged.`,
              { task: `${feature}/${ticket.number}`, missing },
            )
          }
        }
        const appended = appendExecutionResolution(ticket.content, {
          disposition: disposition as 'done' | 'needs-decision',
          resolution,
          evidence,
          taskId: `${feature}/${ticket.number}`,
          time: new Date().toISOString(),
        })
        const content = writeExecutionState(appended.content, {
          execution: disposition,
          worker: 'none',
          reports: appended.reports,
        })
        const changed = content !== ticket.content
        if (changed) await writeAtomic(ticket.filePath, content)
        const refreshed = await loadTickets(root, feature)
        const updated = refreshed.find(candidate => candidate.filePath === ticket.filePath)
        if (updated === undefined) {
          throw new TaskOperationError('task-not-found', `Task ${feature}/${ticket.number} disappeared after writing.`)
        }
        if (changed) {
          signalSchedulingWake(root, feature, updated.number, 'ticket-state')
          // A resolution may move a blocked ticket to needs-decision: both are
          // person states a human is waiting on, and the new execution number
          // is a new `run.needs-human` state version.
          notifyFeatureChanged(root, feature)
        }
        return {
          workspace: root,
          feature,
          task: buildTaskView(updated, refreshed, feature),
          changed,
          execution: appended.entry.execution,
        }
      })
    },

    async requeueIntegration(input) {
      const feature = normalizeFeature(input.feature)
      const resolution = typeof input.resolution === 'string' ? input.resolution.trim() : ''
      if (resolution === '') {
        throw new TaskOperationError(
          'invalid-request',
          'A non-empty resolution note is required: it is appended under ## Executions as the Domain Lead '
            + 'declaration that the merge conflict is resolved.',
        )
      }
      const evidence = typeof input.evidence === 'string' ? input.evidence.trim() : ''
      if (evidence === '') {
        throw new TaskOperationError(
          'invalid-request',
          'A non-empty evidence reference is required (for example the new task-branch head, a merge commit, '
            + 'or the verification output): without it the requeue records no proof that the conflict is resolved.',
        )
      }
      if (input.task === undefined) {
        throw new TaskOperationError('invalid-task-id', 'Task id is required for requeue_integration.')
      }
      return await locked(input, async (root) => {
        const tickets = await loadTickets(root, feature)
        const ticket = resolveTicket(tickets, feature, input.task)
        const current = ticket.parsed.execution ?? DEFAULT_EXECUTION_STATE
        if (!validStates.includes(current)) {
          throw new TaskOperationError(
            'invalid-execution-state',
            `Task ${feature}/${ticket.number} has an invalid execution state ${JSON.stringify(current)}; fix the ticket before requeueing its integration.`,
          )
        }
        if (current !== 'blocked') {
          throw new TaskOperationError(
            'invalid-transition',
            `Task ${feature}/${ticket.number} is ${current}, not blocked; only a blocked Task whose integration was `
              + 'stopped by a merge conflict can be requeued for integration.',
            { from: current, to: 'review' },
          )
        }
        const cause = taskBlockedCause(current, ticket.parsed.executionEntries)
        if (cause !== 'integration-conflict') {
          throw new TaskOperationError(
            'invalid-transition',
            `Task ${feature}/${ticket.number} is blocked by `
              + (cause === 'verification-failed'
                ? 'a failed post-integration verification, not a merge conflict'
                : 'a cause other than a merge conflict')
              + '; requeue_integration only declares a resolved merge conflict. '
              + (cause === 'verification-failed'
                ? 'The existing verification retry path already applies: run the integrate action to re-run '
                  + 'verification without re-dispatching the Worker.'
                : 'Record a human resolution with the "resolve" action instead.'),
            { from: current, to: 'review', blockedCause: cause ?? 'unclassified' },
          )
        }
        const taskId = `${feature}/${ticket.number}`
        const appended = appendExecutionReport(ticket.content, {
          status: REQUEUE_EXECUTION_STATUS,
          worker: 'none',
          summary: resolution,
          reference: `${INTEGRATION_REQUEUE_REFERENCE_PREFIX}${taskId}`,
          verification: [evidence],
          time: new Date().toISOString(),
        })
        // The entry comes first, then the state flip: the readable declaration
        // is never implied by a fabricated run, and no `running` hop is written.
        const content = writeExecutionState(appended.content, {
          execution: 'review',
          worker: 'none',
          reports: appended.reports,
        })
        const changed = content !== ticket.content
        if (changed) await writeAtomic(ticket.filePath, content)
        const refreshed = await loadTickets(root, feature)
        const updated = refreshed.find(candidate => candidate.filePath === ticket.filePath)
        if (updated === undefined) {
          throw new TaskOperationError('task-not-found', `Task ${feature}/${ticket.number} disappeared after writing.`)
        }
        if (changed) signalSchedulingWake(root, feature, updated.number, 'ticket-state')
        return {
          workspace: root,
          feature,
          task: buildTaskView(updated, refreshed, feature),
          changed,
          execution: appended.entry.execution,
        }
      })
    },

    async retry(input) {
      const feature = normalizeFeature(input.feature)
      const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
      if (reason === '') {
        throw new TaskOperationError(
          'invalid-request',
          'A non-empty reason is required: it is appended under ## Executions as why the failed Task can be retried '
            + '(for example that the failure cause is fixed or the environment recovered).',
        )
      }
      const evidence = typeof input.evidence === 'string' ? input.evidence.trim() : ''
      if (evidence === '') {
        throw new TaskOperationError(
          'invalid-request',
          'A non-empty evidence reference is required (for example verification output, a commit, or an environment '
            + 'check): without it the retry records no proof that the failure cause is fixed.',
        )
      }
      if (input.task === undefined) {
        throw new TaskOperationError('invalid-task-id', 'Task id is required for retry.')
      }
      return await locked(input, async (root) => {
        const tickets = await loadTickets(root, feature)
        const ticket = resolveTicket(tickets, feature, input.task)
        const current = ticket.parsed.execution ?? DEFAULT_EXECUTION_STATE
        if (!validStates.includes(current)) {
          throw new TaskOperationError(
            'invalid-execution-state',
            `Task ${feature}/${ticket.number} has an invalid execution state ${JSON.stringify(current)}; fix the ticket before retrying it.`,
          )
        }
        if (current !== 'failed') {
          throw new TaskOperationError(
            'invalid-transition',
            `Task ${feature}/${ticket.number} is ${current}, not failed; only a failed Task can be retried.`,
            { from: current, to: 'pending' },
          )
        }
        const taskId = `${feature}/${ticket.number}`
        const nextExecution = ticket.parsed.executionEntries
          .reduce((max, entry) => Math.max(max, entry.execution), 0) + 1
        const time = new Date().toISOString()
        const appended = appendExecutionReport(ticket.content, {
          status: RETRY_EXECUTION_STATUS,
          worker: 'none',
          summary: reason,
          reference: `${RETRY_REFERENCE_PREFIX}${taskId}#${nextExecution}`,
          verification: [evidence],
          time,
        })
        // The readable record comes first, then the state flip: the reset is
        // never implied by an invented run, and no `running` hop is written.
        const content = writeExecutionState(appended.content, {
          execution: 'pending',
          worker: 'none',
          reports: appended.reports,
        })
        const changed = content !== ticket.content
        if (changed) await writeAtomic(ticket.filePath, content)
        const refreshed = await loadTickets(root, feature)
        const updated = refreshed.find(candidate => candidate.filePath === ticket.filePath)
        if (updated === undefined) {
          throw new TaskOperationError('task-not-found', `Task ${feature}/${ticket.number} disappeared after writing.`)
        }
        if (changed) signalSchedulingWake(root, feature, updated.number, 'ticket-state')
        return {
          workspace: root,
          feature,
          task: buildTaskView(updated, refreshed, feature),
          changed,
          execution: appended.entry.execution,
        }
      })
    },

    async cancel(input) {
      const feature = normalizeFeature(input.feature)
      const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
      if (reason === '') {
        throw new TaskOperationError(
          'invalid-request',
          'A non-empty reason is required: it is appended under ## Executions as the human cancellation decision.',
        )
      }
      if (input.task === undefined) {
        throw new TaskOperationError('invalid-task-id', 'Task id is required for cancel.')
      }
      return await locked(input, async (root) => {
        const tickets = await loadTickets(root, feature)
        const target = resolveTicket(tickets, feature, input.task)
        const views = tickets.map(ticket => buildTaskView(ticket, tickets, feature))
        const targetId = `${feature}/${target.number}`
        const targetView = views.find(view => view.id === targetId)
        if (targetView === undefined) {
          throw new TaskOperationError('task-not-found', `Task ${targetId} was not found after reading the feature.`)
        }
        // Hard boundary: a merged (or already done) Task is never rolled back.
        if (isMergedTicket(targetView)) {
          throw new TaskOperationError(
            'task-not-cancellable',
            `Task ${targetId} cannot be cancelled: it is already merged into the requirement branch `
              + `(Execution ${targetView.execution}). Integration results are never rolled back, so this cancellation `
              + 'is refused. Open a new corrective ticket that supersedes the delivered behaviour instead.',
            { task: targetId, execution: targetView.execution, merged: true },
          )
        }

        /* Cascade along `Blocked by` edges: the transitive closure of the
         * cancelled Task's dependents becomes blocked(prerequisite-dropped).
         * A done / merged dependent is terminal: it stops the traversal because
         * its own delivery already satisfied the edge, and its result is never
         * rolled back. A dependent already `dropped` is skipped for the same
         * reason. */
        const cascadeTargets: Array<{ taskId: string; via: string; view: TaskView }> = []
        const preserved: string[] = []
        const visited = new Set<string>([targetId])
        const queue: string[] = [targetId]
        while (queue.length > 0) {
          const current = queue.shift()!
          for (const candidate of views) {
            if (visited.has(candidate.id)) continue
            if (!candidate.blockers.some(blocker => (
              blocker.resolved === true && blocker.taskId === current
            ))) continue
            visited.add(candidate.id)
            if (candidate.execution === 'dropped') continue
            if (isMergedTicket(candidate)) {
              preserved.push(candidate.id)
              continue
            }
            cascadeTargets.push({ taskId: candidate.id, via: current, view: candidate })
            queue.push(candidate.id)
          }
        }

        /* Hard-stop the running target and any running dependent before the
         * ticket states are written. The per-Task abort stops exactly that
         * Worker activation; the run and its other Workers keep going and the
         * task worktree / branch are deliberately untouched. */
        const hardStopped: string[] = []
        const warnings: string[] = []
        const running = [targetView, ...cascadeTargets.map(row => row.view)]
          .filter(view => view.execution === 'running')
        for (const task of running) {
          const outcome = requestTaskHardStop(ctx, {
            workspace: root,
            feature,
            taskId: task.id,
          })
          if (outcome.hardStopped) hardStopped.push(task.id)
          if (outcome.error !== undefined) {
            warnings.push(`Task ${task.id} was running; interrupting its Worker failed: ${outcome.error}. `
              + 'Its ticket is still cancelled and the worktree and branch are preserved.')
          }
          if (!outcome.activeRun) {
            warnings.push(`Task ${task.id} was recorded as running but no live run was registered; `
              + 'its ticket is cancelled and the scene is preserved.')
          }
        }

        const time = new Date().toISOString()
        let targetChanged = false
        let targetExecutionNumber: number | undefined
        if (targetView.execution !== 'dropped') {
          const appended = appendExecutionCancellation(target.content, {
            reason,
            taskId: targetId,
            time,
          })
          // The readable decision comes first, then the terminal `dropped`
          // state: the ticket never sits in a vague state between the two.
          const content = writeExecutionState(appended.content, {
            execution: 'dropped',
            worker: 'none',
            reports: appended.reports,
          })
          targetChanged = content !== target.content
          if (targetChanged) await writeAtomic(target.filePath, content)
          targetExecutionNumber = appended.entry.execution
        }

        const ticketById = new Map(views.map((view, index) => [view.id, tickets[index]!]))
        const cascade: TaskCancelCascadeRow[] = []
        for (const row of cascadeTargets) {
          const ticket = ticketById.get(row.taskId)
          if (ticket === undefined) continue
          const alreadyBlocked = row.view.execution === 'blocked'
            && row.view.blockedCause === 'prerequisite-dropped'
          let changed = false
          if (!alreadyBlocked) {
            const appended = appendExecutionPrerequisiteDropped(ticket.content, {
              cancelledTaskId: targetId,
              viaTaskId: row.via,
              reason,
              time,
            })
            const content = writeExecutionState(appended.content, {
              execution: 'blocked',
              worker: 'none',
              reports: appended.reports,
            })
            changed = content !== ticket.content
            if (changed) await writeAtomic(ticket.filePath, content)
            if (changed) {
              // A blocked dependent is a person row: wake the Domain Lead.
              signalPersonState(root, feature, ticket.number, 'blocked')
              signalSchedulingWake(root, feature, ticket.number, 'ticket-state')
            }
          }
          cascade.push({
            taskId: row.taskId,
            via: row.via,
            execution: 'blocked',
            changed,
            hardStopped: hardStopped.includes(row.taskId),
          })
        }
        // `dropped` is terminal, so it never wakes the Domain Lead as a person
        // row; the scheduling wake is still required so an in-flight run
        // re-reads its frontier and stops dispatching the invalidated graph.
        if (targetChanged) signalSchedulingWake(root, feature, target.number, 'ticket-cancelled')

        const refreshed = await loadTickets(root, feature)
        const updatedTarget = refreshed.find(candidate => candidate.filePath === target.filePath)
        if (updatedTarget === undefined) {
          throw new TaskOperationError('task-not-found', `Task ${targetId} disappeared after writing.`)
        }
        const refreshedViews = new Map(
          refreshed.map(ticket => [`${feature}/${ticket.number}`, buildTaskView(ticket, refreshed, feature)]),
        )
        const updatedCascade = cascade.map(row => ({
          ...row,
          execution: refreshedViews.get(row.taskId)?.execution ?? row.execution,
        }))
        return {
          workspace: root,
          feature,
          task: buildTaskView(updatedTarget, refreshed, feature),
          changed: targetChanged,
          ...(targetExecutionNumber === undefined ? {} : { execution: targetExecutionNumber }),
          cancelledTask: targetId,
          cascade: updatedCascade,
          hardStopped,
          preserved,
          warnings,
        }
      })
    },

    async setVerificationState(input) {
      const feature = normalizeFeature(input.feature)
      if (input.task === undefined) {
        throw new TaskOperationError('invalid-task-id', 'Task id is required for verification state update.')
      }
      const state = input.state
      if (state !== 'done' && state !== 'blocked') {
        throw new TaskOperationError(
          'invalid-execution-state',
          `The verification gate can only set done or blocked; received ${JSON.stringify(state)}.`,
        )
      }
      return await locked(input, async (root) => {
        const tickets = await loadTickets(root, feature)
        const ticket = resolveTicket(tickets, feature, input.task)
        const current = ticket.parsed.execution ?? DEFAULT_EXECUTION_STATE
        if (!validStates.includes(current)) {
          throw new TaskOperationError(
            'invalid-execution-state',
            `Task ${feature}/${ticket.number} has an invalid execution state ${JSON.stringify(current)}; fix the ticket before applying the verification result.`,
          )
        }
        const allowed = current === state
          || (current === 'blocked' && state === 'done')
          || (current === 'done' && state === 'blocked')
        if (!allowed) {
          throw new TaskOperationError(
            'invalid-transition',
            `Illegal verification state transition for ${feature}/${ticket.number}: ${current} -> ${state}. `
              + 'The verification gate only moves blocked -> done after a passing re-run and done -> blocked after a closeout failure.',
            { from: current, to: state },
          )
        }
        if (state === 'done' && current !== 'done' && isBugKind(ticket.parsed.kind)) {
          const missing = regressionEvidenceGap(ticket.parsed)
          if (missing.length > 0) {
            throw new TaskOperationError(
              'invalid-report',
              `Bug fix Task ${feature}/${ticket.number} cannot reach done without regression evidence in its Report. `
                + `Missing: ${missing.join('; ')}. The ticket is unchanged.`,
              { task: `${feature}/${ticket.number}`, missing },
            )
          }
        }
        const reports = ticket.parsed.reports ?? 'none'
        const content = writeExecutionState(ticket.content, {
          execution: state,
          worker: 'none',
          reports,
        })
        const changed = content !== ticket.content
        if (changed) await writeAtomic(ticket.filePath, content)
        const refreshed = await loadTickets(root, feature)
        const updated = refreshed.find(candidate => candidate.filePath === ticket.filePath)
        if (updated === undefined) {
          throw new TaskOperationError('task-not-found', `Task ${feature}/${ticket.number} disappeared after writing.`)
        }
        if (changed) {
          signalSchedulingWake(root, feature, updated.number, 'ticket-state')
          // A verification-failed blocked ticket is a `run.failed` candidate
          // once the streak reaches two; passing a re-run moves it back to
          // done. Observation follows the successful ticket write.
          notifyFeatureChanged(root, feature)
        }
        return {
          workspace: root,
          feature,
          task: buildTaskView(updated, refreshed, feature),
          changed,
        }
      })
    },

    async appendReport(input) {
      const feature = normalizeFeature(input.feature)
      if (input.task === undefined) {
        throw new TaskOperationError('invalid-task-id', 'Task id is required for append_report.')
      }
      if (!validReportStatuses.includes(input.status)) {
        throw new TaskOperationError(
          'invalid-report',
          `Unknown Report status ${JSON.stringify(input.status)}. Valid statuses: ${REPORT_STATUSES.join(', ')}.`,
        )
      }
      const summary = typeof input.summary === 'string' ? input.summary.trim() : ''
      const reference = typeof input.reference === 'string' ? input.reference.trim() : ''
      if (summary === '' && reference === '') {
        throw new TaskOperationError('invalid-report', 'A Report needs a non-empty summary or reference.')
      }
      let cause: CauseValue = ''
      if (input.cause !== undefined) {
        try {
          cause = normalizeCause(input.cause)
        } catch (error) {
          if (error instanceof CauseAttributionError) {
            throw new TaskOperationError('invalid-report', error.message, error.details)
          }
          throw error
        }
      }
      let files: string[] = []
      if (input.files !== undefined) {
        try {
          files = normalizeCauseFiles(input.files)
        } catch (error) {
          if (error instanceof CauseAttributionError) {
            throw new TaskOperationError('invalid-report', error.message, error.details)
          }
          throw error
        }
      }
      let needs: ReportNeed[] = []
      if (input.needs !== undefined) {
        const normalized = normalizeReportNeeds(input.needs)
        if (!normalized.ok) throw new TaskOperationError('invalid-report', normalized.reason)
        needs = normalized.needs
      }
      return await locked(input, async (root) => {
        const tickets = await loadTickets(root, feature)
        const ticket = resolveTicket(tickets, feature, input.task)
        const currentExecution = ticket.parsed.execution ?? DEFAULT_EXECUTION_STATE
        const currentWorker = ticket.parsed.worker ?? 'none'
        if (needs.length > 0) {
          const conflict = conflictingReportNeeds({
            needs,
            reportStatus: input.status,
            execution: currentExecution,
          })
          if (conflict !== undefined) {
            throw new TaskOperationError(
              'invalid-report',
              `${conflict} Task ${feature}/${ticket.number} was not changed.`,
              {
                task: `${feature}/${ticket.number}`,
                needs,
                reportStatus: input.status,
                execution: currentExecution,
              },
            )
          }
        }
        let worker: string
        if (input.worker !== undefined) {
          worker = input.worker.trim()
          if (worker === '') {
            throw new TaskOperationError('invalid-report', 'Report Worker must be non-empty when provided.')
          }
        } else if (currentExecution === 'running' && currentWorker !== 'none' && currentWorker !== '') {
          worker = currentWorker
        } else {
          worker = 'none'
        }
        const appended = appendExecutionReport(ticket.content, {
          status: input.status,
          worker,
          ...(summary === '' ? {} : { summary }),
          ...(reference === '' ? {} : { reference }),
          ...(input.artifacts === undefined ? {} : { artifacts: input.artifacts }),
          ...(input.verification === undefined ? {} : { verification: input.verification }),
          ...(input.unresolved === undefined ? {} : { unresolved: input.unresolved }),
          ...(input.continuation === undefined ? {} : { continuation: input.continuation }),
          ...(needs.length === 0 ? {} : { needs }),
          ...(cause === '' ? {} : { cause }),
          ...(files.length === 0 ? {} : { files }),
          time: new Date().toISOString(),
        })
        if (appended.changed) await writeAtomic(ticket.filePath, appended.content)
        const refreshed = await loadTickets(root, feature)
        const updated = refreshed.find(candidate => candidate.filePath === ticket.filePath)
        if (updated === undefined) {
          throw new TaskOperationError('task-not-found', `Task ${feature}/${ticket.number} disappeared after writing.`)
        }
        // A Worker Report that blocks the Task or asks for a decision makes it a
        // person-stage row in need_you even though `**Execution:**` stays
        // running; judge the freshly appended Report, and let the idempotent
        // repeat (changed === false) stay silent.
        if (appended.changed && (input.status === 'blocked' || input.status === 'needs-decision')) {
          signalPersonState(root, feature, updated.number, input.status)
        }
        if (appended.changed) signalSchedulingWake(root, feature, updated.number, 'ticket-state')
        return {
          workspace: root,
          feature,
          task: buildTaskView(updated, refreshed, feature),
          changed: appended.changed,
          execution: appended.entry.execution,
        }
      })
    },

    async appendExternal(input) {
      const feature = normalizeFeature(input.feature)
      if (input.task === undefined) {
        throw new TaskOperationError('invalid-task-id', 'Task id is required for appendExternal.')
      }
      const external = normalizeTicketExternalReference(input.external)
      if (external === undefined) {
        throw new TaskOperationError(
          'invalid-external',
          'External must name a supported platform (gitee, github, gitlab), owner/repo, issue number, and http(s) URL.',
        )
      }
      return await locked(input, async (root) => {
        if (input.workspaceRoot !== undefined && input.workspaceRoot !== root) {
          throw new TaskOperationError(
            'workspace-changed',
            `The Session's bound Workspace changed from ${input.workspaceRoot} to ${root} before the External link could be written.`,
          )
        }
        const tickets = await loadTickets(root, feature)
        const ticket = resolveTicket(tickets, feature, input.task)
        const updated = upsertExternalReference(ticket.content, external)
        if (updated.changed) await writeAtomic(ticket.filePath, updated.content)
        const refreshed = await loadTickets(root, feature)
        const current = refreshed.find(candidate => candidate.filePath === ticket.filePath)
        if (current === undefined) {
          throw new TaskOperationError('task-not-found', `Task ${feature}/${ticket.number} disappeared after writing.`)
        }
        return {
          workspace: root,
          feature,
          task: buildTaskView(current, refreshed, feature),
          changed: updated.changed,
          external,
        }
      })
    },

    async findExternal(input) {
      const key = ticketExternalKey(input.external)
      return await locked(input, async (root) => {
        const matches: TaskExternalMatch[] = []
        for (const name of await featureDirectories(root)) {
          let feature: string
          try {
            feature = normalizeFeature(name)
          } catch {
            continue
          }
          let tickets: LoadedTicket[]
          try {
            tickets = await loadTickets(root, feature)
          } catch (error) {
            if (error instanceof TaskOperationError && error.code === 'feature-not-found') continue
            throw error
          }
          for (const ticket of tickets) {
            const external = ticket.parsed.externals.find(
              candidate => ticketExternalKey(candidate) === key,
            )
            if (external === undefined) continue
            matches.push({
              id: `${feature}/${ticket.number}`,
              feature,
              number: ticket.number,
              title: ticket.parsed.title,
              file: `.scratch/${feature}/issues/${ticket.fileName}`,
              ...(ticket.parsed.kind === undefined ? {} : { kind: ticket.parsed.kind }),
              execution: ticket.parsed.execution ?? DEFAULT_EXECUTION_STATE,
              external,
            })
          }
        }
        return { workspace: root, matches }
      })
    },

    async findBugMatches(input) {
      const feature = normalizeFeature(input.feature)
      const title = requiredBugText(input.title, 'Bug title')
      const phenomenon = optionalBugText(input.phenomenon)
      const files = normalizeBugFiles(input.files)
      return await locked(input, async (root) => {
        const tickets = await loadTickets(root, feature)
        const records = await experienceLoader(root)()
        const experience = rankExperienceRecords(records, { files, title })
        return {
          workspace: root,
          feature,
          matches: rankBugMatches(tickets, feature, {
            title,
            ...(phenomenon === '' ? {} : { phenomenon }),
            ...(input.regressionOf === undefined ? {} : { regressionOf: input.regressionOf }),
          }),
          experience,
          experienceHint: renderExperienceHint(experience, language),
        }
      })
    },

    async reportBug(input) {
      const feature = normalizeFeature(input.feature)
      const title = requiredBugText(input.title, 'Bug title')
      const files = normalizeBugFiles(input.files)
      const phenomenon = requiredBugText(input.phenomenon, 'Phenomenon')
      const reproduction = requiredBugText(input.reproduction, 'Reproduction steps')
      const expected = requiredBugText(input.expected, 'Expected behavior')
      const actual = requiredBugText(input.actual, 'Actual behavior')
      const discoverySource = optionalBugText(input.discoverySource)
      const rawRegression = optionalBugText(input.regressionOf)
      const external = input.external === undefined
        ? undefined
        : normalizeTicketExternalReference(input.external)
      if (input.external !== undefined && external === undefined) {
        throw new TaskOperationError(
          'invalid-external',
          'The imported External reference must name a supported platform, owner/repo, '
            + 'issue number, and http(s) URL.',
        )
      }
      const verdict = normalizeImportedVerdict(input.verdict)
      if (rawRegression === '') {
        throw new TaskOperationError(
          'invalid-regression-of',
          'Regression of is required for a bug ticket. Use <feature>/<NN> for a Task whose execution is done, '
            + 'or 无 together with a recorded discovery source.',
        )
      }
      const noRegression = isNoRegression(rawRegression)
      const reference = noRegression ? undefined : parseRegressionReference(rawRegression, feature)
      if (!noRegression && reference === undefined) {
        throw new TaskOperationError(
          'invalid-regression-of',
          `Invalid Regression of ${JSON.stringify(rawRegression)}. Use <feature>/<NN> or 无.`,
        )
      }
      if (noRegression && discoverySource === '') {
        throw new TaskOperationError(
          'invalid-regression-of',
          'Regression of 无 is allowed only when the discovery source is recorded. '
            + 'Say who found the bug, when, and where (for example a user report or a failed verification).',
        )
      }
      return await locked(input, async (root) => {
        const tickets = await loadTickets(root, feature)
        let targetId = '无'
        if (reference !== undefined) {
          let targetFeature: string
          try {
            targetFeature = normalizeFeature(reference.feature)
          } catch {
            throw new TaskOperationError(
              'invalid-regression-of',
              `Regression of target ${JSON.stringify(reference.id)} does not name a valid feature.`,
            )
          }
          let targetTickets: LoadedTicket[]
          if (targetFeature === feature) {
            targetTickets = tickets
          } else {
            try {
              targetTickets = await loadTickets(root, targetFeature)
            } catch (error) {
              if (error instanceof TaskOperationError && error.code === 'feature-not-found') {
                throw new TaskOperationError(
                  'invalid-regression-of',
                  `Regression of target ${reference.id} was not found: feature ${JSON.stringify(targetFeature)} `
                    + 'has no issues directory.',
                )
              }
              throw error
            }
          }
          const targetMatches = targetTickets
            .filter(ticket => ticket.numberKey === normalizeNumberKey(reference.number))
          if (targetMatches.length === 0) {
            throw new TaskOperationError(
              'invalid-regression-of',
              `Regression of target ${reference.id} was not found in feature ${JSON.stringify(targetFeature)}.`,
            )
          }
          if (targetMatches.length > 1) {
            throw new TaskOperationError(
              'invalid-regression-of',
              `Regression of target ${reference.id} is ambiguous in feature ${JSON.stringify(targetFeature)}: `
                + targetMatches.map(ticket => ticket.fileName).join(', '),
            )
          }
          const target = targetMatches[0]!
          const targetExecution = target.parsed.execution ?? DEFAULT_EXECUTION_STATE
          if (targetExecution !== 'done') {
            throw new TaskOperationError(
              'invalid-regression-of',
              `Regression of target ${reference.id} is ${targetExecution}, not done. A bug ticket may only reference `
                + 'a Task whose execution is done; use 无 with a discovery source when the origin cannot be traced.',
            )
          }
          targetId = `${targetFeature}/${target.number}`
        }
        const matches = rankBugMatches(tickets, feature, {
          title,
          phenomenon,
          regressionOf: noRegression ? '无' : targetId,
        })
        const issuesDirectory = join(root, '.scratch', feature, 'issues')
        await mkdir(issuesDirectory, { recursive: true })
        const used = new Set(tickets.map(ticket => ticket.fileName))
        let number = tickets.reduce(
          (max, ticket) => Math.max(max, Number(ticket.numberKey) || 0),
          0,
        ) + 1
        let fileName = ''
        for (;;) {
          const label = String(number).padStart(2, '0')
          const candidate = `${label}-${ticketSlug(title)}.md`
          if (!used.has(candidate)) {
            try {
              await writeFile(
                join(issuesDirectory, candidate),
                renderBugTicket({
                  number: label,
                  title,
                  phenomenon,
                  reproduction,
                  expected,
                  actual,
                  regressionOf: noRegression ? '无' : targetId,
                  originatingTask: noRegression ? '无' : targetId,
                  ...(discoverySource === '' ? {} : { discoverySource }),
                  ...(external === undefined ? {} : { external }),
                  ...(verdict === undefined ? {} : { verdict }),
                }),
                { encoding: 'utf8', flag: 'wx' },
              )
              fileName = candidate
              break
            } catch (error) {
              if (!(error !== null && typeof error === 'object'
                && 'code' in error && error.code === 'EEXIST')) {
                throw error
              }
            }
          }
          number += 1
        }
        const refreshed = await loadTickets(root, feature)
        const created = refreshed.find(ticket => ticket.fileName === fileName)
        if (created === undefined) {
          throw new TaskOperationError(
            'task-not-found',
            `Bug ticket ${feature}/${fileName} disappeared after writing.`,
          )
        }
        signalSchedulingWake(root, feature, created.number, 'ticket-added')
        // A reported bug is created as a draft ticket waiting for a human to
        // finalise it: observe after the ticket exists so it can raise the
        // draft-pending notification (when notifications are subscribed).
        notifyFeatureChanged(root, feature)
        // Injection A runs strictly after the ticket exists. The ledger read is
        // bounded and its failure is a warning plus an empty hint, so a broken
        // or slow experience pool can never block or undo ticket creation.
        const records = await experienceLoader(root)()
        const experience = rankExperienceRecords(records, { files, title })
        const createdView = buildTaskView(created, refreshed, feature)
        // Read-only late-dependency check: after the ticket exists and the
        // feature was re-read, name any unfinished regression/acceptance
        // ticket whose Blocked by does not include the new ticket yet. The
        // helper is pure, so this never edits a ticket and never affects the
        // creation result; no candidate yields an empty list and no message
        // line. Building views only reuses the parser/blocker resolution.
        const lateDependencyHints = findLateDependencyHints(
          refreshed.map(ticket => buildTaskView(ticket, refreshed, feature)),
          [createdView.id],
          language,
        )
        return {
          workspace: root,
          feature,
          task: createdView,
          changed: true,
          file: `.scratch/${feature}/issues/${fileName}`,
          matches,
          experience,
          experienceHint: renderExperienceHint(experience, language),
          lateDependencyHints,
        }
      })
    },
  }
}
