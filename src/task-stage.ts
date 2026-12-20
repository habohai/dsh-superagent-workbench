/**
 * Pure Task stage derivation for `need-you`.
 *
 * `need-you` is a derived query, never a stored table: the inputs are the
 * ticket's execution state, the latest Worker Report status, and that Report's
 * structured `needs`. The classification order below is the single
 * implementation of "现在只能由人做的事" and is shared by every Task view and the
 * workspace-wide `need_you` query.
 *
 * Rule order (fixed):
 *   ended   -> execution === done (a terminal ticket is never reopened)
 *   idle    -> execution === draft (not finalised yet; never a person)
 *   idle    -> execution === pending (waiting for dependencies; never a person)
 *   working -> execution === running (a live Worker owns it; never a person)
 *   person / answer  -> needs answer, status needs-decision, or state needs-decision
 *   person / blocked -> needs blocked, status blocked/failed, or state blocked/failed
 *   working -> execution === review (waiting for Host auto-integration; never a person)
 *   idle    -> any other (invalid or legacy) execution state
 *
 * `draft`, `pending`, and `running` are checked before any Report-driven rule
 * so they are never classified as `person`; a draft also ignores any legacy
 * Report status or needs left on it. `review` is the intermediate state after a
 * Worker's done Report, while the Host still has to integrate it: the confirmed
 * decision need-you-review-removed-20261217 keeps it out of `need_you`, so a
 * `review` state, a done Report status, or a `needs: review` declaration never
 * produces a `person` row.
 */

import { EXECUTION_STATES, REPORT_NEEDS } from './task-tickets.js'
import type { ExecutionEntry, ExecutionState, ReportNeed, ReportStatus } from './task-tickets.js'

/** The four derived Task stages. */
export const TASK_STAGES = ['person', 'working', 'idle', 'ended'] as const

/** One derived Task stage. */
export type TaskStage = (typeof TASK_STAGES)[number]

/** Mapping from a valid Worker Report status to the execution state it moves to. */
export const REPORT_STATUS_EXECUTION_STATE: Readonly<Record<ReportStatus, ExecutionState>> = {
  done: 'review',
  blocked: 'blocked',
  'needs-decision': 'needs-decision',
  failed: 'failed',
}

/**
 * Which structured `needs` value is consistent with each Report status.
 * A Report cannot declare an unrelated human need.
 */
export const REPORT_STATUS_NEEDS: Readonly<Record<ReportStatus, readonly ReportNeed[]>> = {
  done: ['review'],
  blocked: ['blocked'],
  'needs-decision': ['answer'],
  failed: ['blocked'],
}

/**
 * The Task execution state a valid Worker Report status moves to.
 * @param status - validated Worker Report status.
 * @returns the Task execution state for that Report status.
 */
export function executionStateForReportStatus(status: ReportStatus): ExecutionState {
  return REPORT_STATUS_EXECUTION_STATE[status]
}

/**
 * Whether one `## Executions` entry is a Worker Report rather than a
 * Domain Lead/integration report. Only Worker Reports contribute the Report
 * status and structured needs used for stage derivation.
 * @param entry - one execution entry.
 * @returns true for a Worker Report entry.
 */
export function isWorkerReportEntry(entry: Pick<ExecutionEntry, 'reference' | 'worker'>): boolean {
  if (typeof entry.reference === 'string' && entry.reference.startsWith('worker-session:')) return true
  const worker = typeof entry.worker === 'string' ? entry.worker.trim() : ''
  return worker !== '' && worker !== 'none'
}

/**
 * The latest Worker Report entry (highest execution number).
 * @param entries - all execution entries on the ticket.
 * @returns the latest Worker Report, or undefined when the ticket has none.
 */
export function latestWorkerReportEntry(
  entries: readonly ExecutionEntry[],
): ExecutionEntry | undefined {
  let latest: ExecutionEntry | undefined
  for (const entry of entries) {
    if (!isWorkerReportEntry(entry)) continue
    if (latest === undefined || entry.execution >= latest.execution) latest = entry
  }
  return latest
}

/** Inputs to the pure stage derivation. */
export interface TaskStageInput {
  /** Ticket `**Execution:**` value; unknown values are treated as idle. */
  execution: string
  /** Latest Worker Report status, when the ticket has one. */
  reportStatus?: string
  /** Structured needs declared by that Report. */
  needs?: readonly string[]
}

/** Result of the pure stage derivation. */
export interface TaskStageResult {
  stage: TaskStage
  /** What a person still has to do; present exactly when stage is `person`. */
  waitsFor?: ReportNeed
}

function allowedNeed(value: unknown): value is ReportNeed {
  return typeof value === 'string' && (REPORT_NEEDS as readonly string[]).includes(value)
}

function declaredNeeds(needs: readonly string[] | undefined): Set<ReportNeed> {
  const result = new Set<ReportNeed>()
  for (const need of needs ?? []) {
    if (allowedNeed(need)) result.add(need)
  }
  return result
}

/**
 * Derive one Task stage from its execution state, latest Report status, and
 * structured needs.
 *
 * `draft` (not finalised yet), `pending` (waiting on dependencies), and
 * `running` are never `person`. A `done` ticket is always `ended`. A Report
 * without structured `needs` falls back to the execution state / Report status
 * so old tickets need no backfill.
 * @param input - the three derivation inputs.
 * @returns the stage and, for `person`, the human action it waits for.
 */
export function deriveTaskStage(input: TaskStageInput): TaskStageResult {
  const execution = typeof input.execution === 'string' ? input.execution : ''
  if (execution === 'done') return { stage: 'ended' }
  // A draft is not finalised yet: legacy Report status/needs cannot make it person.
  if (execution === 'draft') return { stage: 'idle' }
  if (execution === 'pending') return { stage: 'idle' }
  if (execution === 'running') return { stage: 'working' }
  // An invalid/unknown execution state is not a trustworthy person signal.
  if (!(EXECUTION_STATES as readonly string[]).includes(execution)) return { stage: 'idle' }

  const needs = declaredNeeds(input.needs)
  const reportStatus = input.reportStatus
  if (needs.has('answer') || reportStatus === 'needs-decision' || execution === 'needs-decision') {
    return { stage: 'person', waitsFor: 'answer' }
  }
  if (needs.has('blocked')
    || reportStatus === 'blocked' || reportStatus === 'failed'
    || execution === 'blocked' || execution === 'failed') {
    return { stage: 'person', waitsFor: 'blocked' }
  }
  // `review` is the Host's automatic-integration intermediate state, never a
  // person's job: a `review` state, a done Report status, or a `needs: review`
  // declaration must not create a `person` row.
  if (execution === 'review') return { stage: 'working' }
  return { stage: 'idle' }
}

/** Id prefix of the derived run-needs-decision row in `need-you`. */
export const RUN_NEEDS_DECISION_ROW_PREFIX = 'run-needs-decision:'

/** Input for the pure run-needs-decision need-you row derivation. */
export interface RunNeedsDecisionNeedYouInput {
  /** Feature whose delegated run stopped on review findings. */
  feature: string
  /** Human-readable reason, naming the recorded review file. */
  message: string
}

/** One derived `need-you` row for a run stopped at `needs-decision`. */
export interface RunNeedsDecisionNeedYouRow {
  id: string
  feature: string
  title: string
  waitsFor: 'answer'
  message: string
}

/**
 * Derive the run-needs-decision row of `need-you`: the overall review recorded
 * findings, so the run is not complete and a person must decide how to resolve
 * them. The row is synthetic — it uses the derived id prefix instead of a
 * ticket number and never creates a Task ticket or touches ticket files.
 * @param input - feature and human-readable reason.
 * @returns the row text and the `answer` wait reason.
 */
export function runNeedsDecisionNeedYouRow(
  input: RunNeedsDecisionNeedYouInput,
): RunNeedsDecisionNeedYouRow {
  const message = input.message.trim() === ''
    ? `Run for feature ${input.feature} needs a decision: the overall review recorded findings.`
    : input.message
  return {
    id: `${RUN_NEEDS_DECISION_ROW_PREFIX}${input.feature}`,
    feature: input.feature,
    title: message,
    waitsFor: 'answer',
    message,
  }
}

/** Id prefix of the derived run-dispatch-failed row in `need-you`. */
export const RUN_DISPATCH_FAILED_ROW_PREFIX = 'run-dispatch-failed:'

/** One derived `need-you` row for a run that stopped before dispatch. */
export interface RunDispatchFailedNeedYouRow {
  id: string
  feature: string
  title: string
  waitsFor: 'blocked'
  message: string
}

/** Input for the pure run-dispatch-failed need-you row derivation. */
export interface RunDispatchFailedNeedYouInput {
  /** Feature whose run stopped because a Task could not be prepared. */
  feature: string
  /** The run's stopMessage, naming what the person must clear. */
  message: string
}

/**
 * Derive the run-dispatch-failed row of `need-you`: the run stopped before a
 * Worker was dispatched (for example because a requirement worktree is not
 * clean), so no ticket entered a person stage. The row carries the run's
 * stopMessage so a person can see what to commit or clean without reading
 * git status by hand. The row is synthetic and never creates a Task ticket.
 * @param input - feature and the run's stopMessage.
 * @returns the row text and the `blocked` wait reason.
 */
export function runDispatchFailedNeedYouRow(
  input: RunDispatchFailedNeedYouInput,
): RunDispatchFailedNeedYouRow {
  const message = input.message.trim() === ''
    ? `Run for feature ${input.feature} stopped before dispatch and could not prepare a Task.`
    : input.message
  return {
    id: `${RUN_DISPATCH_FAILED_ROW_PREFIX}${input.feature}`,
    feature: input.feature,
    title: message,
    waitsFor: 'blocked',
    message,
  }
}

/** Input for validating a structured `needs` value against the ticket. */
export interface ReportNeedsConflictInput {
  needs?: readonly ReportNeed[]
  reportStatus: ReportStatus
  /** Current `**Execution:**` value of the ticket being reported on. */
  execution: string
}

/**
 * Id prefix of the derived orchestrator-failure row in `need-you`. The row is
 * not a ticket: it is derived from the plugin-owned orchestrator failure state
 * and only exists while that failure is open.
 */
export const ORCHESTRATOR_FAILURE_ROW_PREFIX = 'orchestrator-failure:'

/**
 * Id prefix of the derived `orchestrator-report-missing` row in `need-you`.
 * The row is not a ticket: it exists only while the Host has recorded that an
 * orchestrator finished without a valid `SUPERAGENT_REPORT` line.
 */
export const ORCHESTRATOR_REPORT_MISSING_ROW_PREFIX = 'orchestrator-report-missing:'

/** Id prefix of the derived contract-tag-missing row in `need-you`. */
export const CONTRACT_TAG_MISSING_ROW_PREFIX = 'contract-tag-missing:'

/** Input for the pure contract-tag-missing need-you row derivation. */
export interface ContractTagMissingNeedYouInput {
  /** Feature whose run start was refused. */
  feature: string
  /** Readable refusal naming the contract repository and the missing tag. */
  message: string
}

/** One derived `need-you` row for a run start refused over a contract tag. */
export interface ContractTagMissingNeedYouRow {
  id: string
  feature: string
  title: string
  waitsFor: 'blocked'
  message: string
}

/**
 * Derive the contract-tag-missing row of `need-you`: a run start was refused
 * because the Workspace repository table records no existing contract tag for
 * a contract repository the plan references. The row is synthetic — its id
 * uses the derived prefix instead of a ticket number and no ticket file is
 * written. It disappears only when the tag is supplied or changed and a later
 * run starts successfully.
 * @param input - feature and the readable refusal message.
 * @returns the row text and the `blocked` wait reason (human handling).
 */
export function contractTagMissingNeedYouRow(
  input: ContractTagMissingNeedYouInput,
): ContractTagMissingNeedYouRow {
  const message = input.message.trim() === ''
    ? `Run for feature ${input.feature} did not start: a referenced contract repository has no usable contract tag.`
    : input.message
  return {
    id: `${CONTRACT_TAG_MISSING_ROW_PREFIX}${input.feature}`,
    feature: input.feature,
    title: message,
    waitsFor: 'blocked',
    message,
  }
}

/** Input for the pure orchestrator-failure need-you row derivation. */
export interface OrchestratorFailureNeedYouInput {
  /** Feature the orchestrator was trying to run. */
  feature: string
  /** How the orchestrator failed: launch, run start, or model error. */
  kind: string
  /** Human-readable reason reported by the orchestrator failure record. */
  message: string
}

/** One derived `need-you` row for an orchestrator that could not run. */
export interface OrchestratorFailureNeedYouRow {
  id: string
  feature: string
  title: string
  waitsFor: 'blocked'
  message: string
}

/**
 * Derive the orchestrator-failure row of `need-you`: an orchestrator that
 * could not start or hit a model error is a person's problem (re-authorize or
 * retry), never an `idle` or `ended` ticket. The row is synthetic — it uses
 * the derived id prefix instead of a ticket number and never touches the
 * ticket files.
 * @param input - feature, failure kind, and message.
 * @returns the row text and the `blocked` wait reason.
 */
export function orchestratorFailureNeedYouRow(
  input: OrchestratorFailureNeedYouInput,
): OrchestratorFailureNeedYouRow {
  if (input.kind === 'contract-tag-missing') {
    return contractTagMissingNeedYouRow({ feature: input.feature, message: input.message })
  }
  if (input.kind === 'report-missing') {
    const message = `Orchestrator report missing for feature ${input.feature}: ${input.message} `
      + 'The orchestrator finished without a valid SUPERAGENT_REPORT line. Re-authorize or retry the run.'
    return {
      id: `${ORCHESTRATOR_REPORT_MISSING_ROW_PREFIX}${input.feature}`,
      feature: input.feature,
      title: message,
      waitsFor: 'blocked',
      message,
    }
  }
  const message = `Orchestrator failed for feature ${input.feature} (${input.kind}): ${input.message} `
    + 'Re-authorize or retry the run.'
  return {
    id: `${ORCHESTRATOR_FAILURE_ROW_PREFIX}${input.feature}`,
    feature: input.feature,
    title: message,
    waitsFor: 'blocked',
    message,
  }
}

/**
 * Reject a structured `needs` value that conflicts with the Report status or
 * the ticket execution state. An absent/empty `needs` is always consistent.
 *
 * A Report with needs may be recorded only while the ticket is `running` (the
 * Worker is about to submit it) or already in the execution state its Report
 * status maps to. A `done` ticket is terminal and is never reopened.
 * @param input - the needs, Report status, and current execution state.
 * @returns a human-readable conflict reason, or undefined when consistent.
 */
export function conflictingReportNeeds(input: ReportNeedsConflictInput): string | undefined {
  const needs = input.needs ?? []
  if (needs.length === 0) return undefined
  const allowed = REPORT_STATUS_NEEDS[input.reportStatus]
  for (const need of needs) {
    if (!allowed.includes(need)) {
      return `Report needs ${JSON.stringify(need)} conflicts with Report status ${JSON.stringify(input.reportStatus)}: `
        + `a ${input.reportStatus} Report may only declare needs ${allowed.map(value => JSON.stringify(value)).join(', ')}. `
        + 'Use answer with needs-decision, review with done, and blocked with blocked or failed.'
    }
  }
  const target = REPORT_STATUS_EXECUTION_STATE[input.reportStatus]
  if (input.execution !== 'running' && input.execution !== target) {
    return `Report needs ${needs.map(value => JSON.stringify(value)).join(', ')} conflict with ticket execution state `
      + `${JSON.stringify(input.execution)}: a ${input.reportStatus} Report may only declare needs while the ticket is `
      + `running or ${target}. A Report cannot reopen or reclassify the ticket.`
  }
  return undefined
}
