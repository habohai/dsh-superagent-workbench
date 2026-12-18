/**
 * Per-invocation mutable run state and the helpers that persist or update it.
 *
 * Responsibility: the `WorkspaceRunExecution` object shared by the run-loop
 * domains (progress accumulators, pending requests, attempts, stop state),
 * plus the small state mutations: Task result summary, persisted progress,
 * Task state patches and the global Worker-cap wait reason.
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { RunGrantStartValidation } from '../run-grant.js'
import type { OrchestratorScope } from '../orchestrator.js'
import type {
  WorkspaceRunPendingRequest,
  WorkspaceRunProgress,
  WorkspaceRunProgressTaskResult,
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
