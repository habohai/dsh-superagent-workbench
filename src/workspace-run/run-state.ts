/**
 * Per-invocation mutable run state and the helpers that persist or update it.
 *
 * Responsibility: the `WorkspaceRunExecution` object shared by the run-loop
 * domains (progress accumulators, pending requests, attempts, stop state),
 * plus the small state mutations: Task result summary, persisted progress,
 * Task state patches, the global Worker-cap wait reason and the run-record
 * convergence a recorded overall-review pass performs on a stale failure.
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { RunGrantStartValidation } from '../run-grant.js'
import type { OrchestratorScope } from '../orchestrator.js'
import type {
  WorkspaceRunPendingRequest,
  WorkspaceRunProgress,
  WorkspaceRunProgressTaskResult,
  WorkspaceRunRecord,
  WorkspaceRunTaskState,
} from '../workspace-run.js'
import type { WorkspaceRunActivityLease } from '../workspace-run-activity.js'
import type {
  ActiveRunControl,
  SettledDispatch,
  StopState,
  WorkspaceRunRuntime,
  WorkspaceRunStartInput,
  WorkspaceRunTaskPlan,
  WorkspaceRunTaskResult,
} from './contracts.js'

/** All state of one `runStart` invocation, shared by the run-loop domains. */
export interface WorkspaceRunExecution {
  rt: WorkspaceRunRuntime
  input: WorkspaceRunStartInput
  agent: Agent
  sessionId: string
  root: string
  feature: string
  key: string
  runGrantId: string
  invocationSeq: number
  maxConcurrent: number
  orchestratorScope: OrchestratorScope | undefined
  grantOutcome: Extract<RunGrantStartValidation, { ok: true }>
  lease: WorkspaceRunActivityLease
  runControl: ActiveRunControl
  progress: WorkspaceRunProgress
  taskResults: Map<string, WorkspaceRunTaskResult>
  dispatchedTaskIds: string[]
  completedTaskIds: string[]
  stoppedTaskIds: string[]
  contextRecordIds: string[]
  attempts: Map<string, number>
  launched: Set<string>
  inFlight: Map<string, Promise<void>>
  settled: SettledDispatch[]
  plans: Map<string, WorkspaceRunTaskPlan>
  closeoutRepos: Map<string, { repo: string; requirementPath: string; taskId: string }>
  pendingOps: WorkspaceRunPendingRequest[]
  integrationDue: Set<string>
  warnings: string[]
  verificationTaskIds: string[]
  closeoutVerifiedRepos: string[]
  capacityWaits: Map<string, string>
  stop: StopState | undefined
}

/** The state helpers returned to the run-loop modules. */
export interface RunStateHelpers {
  syncCapacityWaitReason(): Promise<void>
  updateRunTask(taskId: string, patch: Partial<WorkspaceRunTaskState>): Promise<void>
  persistProgress(): Promise<void>
  recordTaskResult(result: WorkspaceRunTaskResult): void
}

/**
 * Bind the state mutation helpers to one run execution.
 * @param run - the shared per-invocation state object.
 */
export function createRunStateHelpers(run: WorkspaceRunExecution): RunStateHelpers {
  const { store } = run.rt
  const {
    key,
    runGrantId,
    progress,
    taskResults,
    dispatchedTaskIds,
    completedTaskIds,
    stoppedTaskIds,
    contextRecordIds,
    attempts,
    launched,
    closeoutRepos,
    pendingOps,
    warnings,
    verificationTaskIds,
    closeoutVerifiedRepos,
    capacityWaits,
  } = run

  /** Persist (or clear) the current global-cap wait reason on the run record. */
  const syncCapacityWaitReason = async (): Promise<void> => {
    const waitReason = capacityWaits.size === 0
      ? undefined
      : [...capacityWaits.entries()]
          .map(([taskId, reason]) => `Task ${taskId}: ${reason}`)
          .join(' ')
    await store.run(async (state) => {
      const record = state.runs[key]
      if (record === undefined || record.grantId !== runGrantId) return
      if (waitReason === undefined) delete record.waitReason
      else record.waitReason = waitReason
      record.updatedAt = new Date().toISOString()
    })
  }

  const updateRunTask = async (taskId: string, patch: Partial<WorkspaceRunTaskState>): Promise<void> => {
    await store.run(async (state) => {
      const record = state.runs[key]
      if (record === undefined) return
      const current: WorkspaceRunTaskState = record.tasks[taskId]
        ?? { taskId, attempts: attempts.get(taskId) ?? 0 }
      record.tasks[taskId] = { ...current, ...patch }
      record.updatedAt = new Date().toISOString()
    })
  }

  /**
   * Persist the accumulated loop progress (summary, attempts, launched
   * set and pending queue requests) with the run record. Called before a
   * suspension and at the terminal state so a wake can resume exactly
   * where this invocation stopped.
   */
  const persistProgress = async (): Promise<void> => {
    progress.dispatchedTaskIds = dispatchedTaskIds
    progress.completedTaskIds = completedTaskIds
    progress.stoppedTaskIds = stoppedTaskIds
    progress.contextRecordIds = contextRecordIds
    progress.warnings = warnings
    const tasks: Record<string, WorkspaceRunProgressTaskResult> = {}
    for (const [taskId, result] of taskResults) tasks[taskId] = { ...result }
    progress.tasks = tasks
    progress.attempts = Object.fromEntries(attempts)
    progress.launched = [...launched]
    progress.closeoutRepos = [...closeoutRepos.values()].map(item => ({ ...item }))
    progress.pending = pendingOps
    progress.verificationTaskIds = verificationTaskIds
    progress.closeoutVerifiedRepos = closeoutVerifiedRepos
    await store.run(async (state) => {
      const record = state.runs[key]
      if (record === undefined || record.grantId !== runGrantId) return
      record.progress = progress
      record.updatedAt = new Date().toISOString()
    })
  }

  const recordTaskResult = (result: WorkspaceRunTaskResult): void => {
    taskResults.set(result.taskId, result)
    if (result.outcome === 'integrated') {
      if (!completedTaskIds.includes(result.taskId)) completedTaskIds.push(result.taskId)
    } else if (!stoppedTaskIds.includes(result.taskId)) {
      stoppedTaskIds.push(result.taskId)
    }
    if (result.contextRecordId !== undefined && !contextRecordIds.includes(result.contextRecordId)) {
      contextRecordIds.push(result.contextRecordId)
    }
  }


  return { syncCapacityWaitReason, updateRunTask, persistProgress, recordTaskResult }
}

/**
 * The parts of a recorded overall review that decide run-record convergence.
 *
 * Structural on purpose: the review settlement, the closeout and `need_you`
 * share one predicate without this module importing the review domain.
 */
export interface ReviewPassCoverage {
  /** `pass` is the only verdict that may converge a stale failure. */
  verdict: string
  /** Cycle of the recorded review the pass belongs to. */
  cycle: number
  /** Review file that recorded the pass, relative to the Workspace root. */
  file: string
  /** Task ids the review covered; it must be the whole current ticket set. */
  reviewedTaskIds: readonly string[]
}

/**
 * `stopped` reasons whose historical failure a recorded overall-review pass
 * covers.
 *
 * The pass proves every current ticket is done and integrated, so
 * `verification-failed` (a post-integration verification that a later retry
 * passed) and `dispatch-failed` (a Worker that could not be prepared before a
 * later run finished the Task) are history.
 *
 * The list is deliberately explicit. A person-initiated stop (`soft-stop`,
 * `hard-stop`, `aborted`) is never converged: a person ended that run on
 * purpose, and a pass review does not reinterpret their decision. Adding any
 * other reason is a product decision, not a default.
 */
export const REVIEW_PASS_CONVERGIBLE_STOP_REASONS = ['verification-failed', 'dispatch-failed'] as const

/** Whether a review pass reviewed exactly the current ticket set. */
function coversEveryTask(reviewed: readonly string[], currentTaskIds: readonly string[]): boolean {
  if (reviewed.length !== currentTaskIds.length) return false
  const covered = new Set(reviewed)
  return currentTaskIds.every(id => covered.has(id))
}

/**
 * Whether a run record is a stale terminal failure that this review pass
 * covers: a `stopped` run with one of the convergible reasons, or the
 * `needs-decision` record an earlier findings verdict left behind.
 * @param record - the persisted run record.
 * @param review - the just-recorded (or currently recorded) overall review.
 * @param currentTaskIds - ids of every current finalised ticket of the feature
 *   (drafts are outside the current Task set).
 * @returns true only for a pass that covers every current ticket.
 */
export function reviewPassConvergesRun(
  record: Pick<WorkspaceRunRecord, 'status' | 'stopReason'>,
  review: ReviewPassCoverage,
  currentTaskIds: readonly string[],
): boolean {
  if (review.verdict !== 'pass') return false
  if (!coversEveryTask(review.reviewedTaskIds, currentTaskIds)) return false
  if (record.status === 'needs-decision') return record.stopReason === 'review-findings'
  if (record.status !== 'stopped') return false
  return (REVIEW_PASS_CONVERGIBLE_STOP_REASONS as readonly string[])
    .includes(record.stopReason ?? '')
}

/**
 * Converge one covered run record to `completed` and leave the trace on it.
 *
 * The stop fields are cleared so the record stops deriving a `need_you` row and
 * a closeout Unresolved entry; the previous status/reason/time/message move to
 * `convergence` so the history stays readable. No other field is touched, and
 * a record that does not match `reviewPassConvergesRun` is left exactly as is.
 * @param record - the persisted run record, mutated in place.
 * @param review - the recorded overall review that may cover it.
 * @param currentTaskIds - ids of every current ticket of the feature.
 * @param at - RFC 3339 time to record as the convergence time.
 * @returns whether the record changed, and its grant id when it did.
 */
export function convergeRunAfterReviewPass(
  record: WorkspaceRunRecord,
  review: ReviewPassCoverage,
  currentTaskIds: readonly string[],
  at: string,
): { converged: boolean; grantId?: string } {
  if (!reviewPassConvergesRun(record, review, currentTaskIds)) return { converged: false }
  const previousStatus = record.status as 'stopped' | 'needs-decision'
  const previousLabel = record.stopReason === undefined
    ? previousStatus
    : `${previousStatus} (${record.stopReason})`
  record.status = 'completed'
  record.updatedAt = at
  record.convergence = {
    by: 'review-pass',
    convergedAt: at,
    reviewCycle: review.cycle,
    reviewFile: review.file,
    previousStatus,
    ...(record.stopReason === undefined ? {} : { previousStopReason: record.stopReason }),
    ...(record.stopTaskId === undefined ? {} : { previousStopTaskId: record.stopTaskId }),
    ...(record.stoppedAt === undefined ? {} : { previousStoppedAt: record.stoppedAt }),
    ...(record.stopMessage === undefined ? {} : { previousStopMessage: record.stopMessage }),
    reason: `Converged to completed by the overall review pass for cycle ${review.cycle} (${review.file}): `
      + `the pass covers every current ticket, so the earlier ${previousLabel} failure is historical. `
      + 'Its detail stays in the Task ticket Executions and on this record.',
  }
  delete record.stoppedAt
  delete record.stopReason
  delete record.stopTaskId
  delete record.stopMessage
  delete record.waitReason
  return {
    converged: true,
    ...(record.grantId === undefined ? {} : { grantId: record.grantId }),
  }
}
