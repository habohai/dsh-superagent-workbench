/**
 * Run-domain registration: run orchestration, the overall review and run
 * recovery. The dispatch command skill lives in the portfolio domain.
 *
 * The run domain consumes the Workspace and task operations published on
 * `shared` and reads the shared run / grant / lease / review stores.
 */

import type { Context } from '@deepseek-ai/cordis'
import { requireTasksRegistration, requireWorkspaceRegistration } from './shared.js'
import type { RegisterShared } from './shared.js'
import { createFinalReviewOperations } from '../final-review-operations.js'
import { registerFinalReviewTools } from '../final-review-tools.js'
import { createWorkspaceRunOperations } from '../workspace-run-operations.js'
import type { WorkspaceRunOperations } from '../workspace-run-operations.js'
import { registerWorkspaceRunTools } from '../workspace-run-tools.js'
import { createRunRecoveryOperations } from '../run-recovery-operations.js'
import { registerRunRecoveryTools } from '../run-recovery-tools.js'
export { WORKSPACE_RUN_TOOL_NAME } from '../workspace-run-tools.js'
export { FINAL_REVIEW_TOOL_NAME } from '../final-review-tools.js'
export {
  AUXILIARY_REVIEW_JSON_SCHEMA,
  FinalReviewError,
  createFinalReviewOperations,
} from '../final-review-operations.js'
export type {
  FinalReviewAuxiliaryInput,
  FinalReviewAuxiliaryOutcome,
  FinalReviewAuxiliaryResult,
  FinalReviewCloseout,
  FinalReviewErrorCode,
  FinalReviewFindingTaskInput,
  FinalReviewOperations,
  FinalReviewRecordInput,
  FinalReviewRecordResult,
  FinalReviewStatusInput,
  FinalReviewStatusResult,
  FinalReviewSummary,
  FinalReviewTaskSummary,
} from '../final-review-operations.js'
export {
  FinalReviewStore,
  finalReviewStateKey,
  finalReviewStatePath,
} from '../final-review.js'
export type {
  FinalReviewRecord,
  FinalReviewState,
  FinalReviewVerdict,
  FinalReviewerKind,
} from '../final-review.js'
export { RUN_RECOVERY_TOOL_NAME } from '../run-recovery-tools.js'
export {
  RunRecoveryError,
  createRunRecoveryOperations,
} from '../run-recovery-operations.js'
export type {
  RunRecoveryErrorCode,
  RunRecoveryInput,
  RunRecoveryOperations,
  RunRecoveryResult,
  RunRecoverySkippedTask,
  RunRecoveryTaskResult,
} from '../run-recovery-operations.js'
export {
  WorkspaceRunError,
  createWorkspaceRunOperations,
} from '../workspace-run-operations.js'
export type {
  WorkspaceRunErrorCode,
  WorkspaceRunOperations,
  WorkspaceRunResult,
  WorkspaceRunStartInput,
  WorkspaceRunDelegateInput,
  WorkspaceRunDelegateResult,
  WorkspaceRunGrantIssueInput,
  WorkspaceRunGrantIssueResult,
  WorkspaceRunStatusInput,
  WorkspaceRunStatusResult,
  WorkspaceRunTaskPlan,
  WorkspaceRunTaskRepair,
  WorkspaceRunTaskResult,
  WorkspaceRunTaskSummary,
} from '../workspace-run-operations.js'
export {
  DEFAULT_WORKSPACE_RUN_HEARTBEAT_INTERVAL_MS,
  DEFAULT_WORKSPACE_RUN_HEARTBEAT_TIMEOUT_MS,
  WorkspaceRunActivity,
  defaultWorkspaceRunActivity,
  workspaceRunLeaseKey,
} from '../workspace-run-activity.js'
export type {
  WorkspaceRunActivityKind,
  WorkspaceRunActivityLease,
  WorkspaceRunActivitySnapshot,
  WorkspaceRunLeaseReclaim,
} from '../workspace-run-activity.js'
export {
  WorkspaceRunStore,
  workspaceRunStateKey,
  workspaceRunStatePath,
} from '../workspace-run.js'
export type {
  WorkspaceRunLeaseRecord,
  WorkspaceRunRecord,
  WorkspaceRunSessionState,
  WorkspaceRunState,
  WorkspaceRunTaskState,
} from '../workspace-run.js'
export {
  RUN_GRANT_TTL_MS,
  RunGrantStore,
  activeRunGrant,
  expireRunGrants,
  issueRunGrant,
  revokeRunGrant,
  runGrantStatePath,
  validateRunGrantStart,
} from '../run-grant.js'
export type {
  IssueRunGrantInput,
  IssueRunGrantOutcome,
  RunGrantFailure,
  RunGrantFailureCode,
  RunGrantRecord,
  RunGrantStartInput,
  RunGrantStartValidation,
  RunGrantState,
  RunGrantStatus,
} from '../run-grant.js'
export {
  ORCHESTRATOR_MIN_SUBAGENT_DEPTH,
  ORCHESTRATOR_PLUGIN_TOOLS,
  ORCHESTRATOR_PROMPT_MARKER,
  ORCHESTRATOR_READ_ONLY_TOOLS,
  ORCHESTRATOR_TOOL_ALLOWLIST,
  OrchestratorFailureStore,
  OrchestratorScopes,
  clearOrchestratorFailures,
  orchestratorFailureKey,
  orchestratorFailureStatePath,
  orchestratorPrompt,
  orchestratorScopeFromGrant,
  orchestratorScopes,
  orchestratorSessionName,
  orchestratorToolDenial,
  readOrchestratorFailures,
  recordOrchestratorFailure,
  refreshOrchestratorScopesFromGrants,
  restoreOrchestratorScope,
  sameTaskPlan,
  withOrchestratorWorkspaceBinding,
} from '../orchestrator.js'
export type {
  OrchestratorFailureKind,
  OrchestratorFailureRecord,
  OrchestratorFailureState,
  OrchestratorScope,
} from '../orchestrator.js'
/** Operations the run domain publishes for the Portfolio Controller. */
export interface RunsRegistration {
  readonly workspaceRunOperations: WorkspaceRunOperations
}

/**
 * Create and register the run domain.
 * @param ctx - real DSH Host context.
 * @param shared - cross-domain dependencies built by `index.ts`.
 */
export function registerRuns(ctx: Context, shared: RegisterShared): void {
  const { workspaceOperations, contextOperations } = requireWorkspaceRegistration(shared)
  const {
    taskOperations,
    worktreeOperations,
    taskIntegrationOperations,
    taskPacketOperations,
    workerOperations,
    workerPolicies,
  } = requireTasksRegistration(shared)
  const git = shared.git

  const finalReviewOperations = createFinalReviewOperations(ctx, {
    workspace: workspaceOperations,
    tasks: taskOperations,
    git,
    policies: workerPolicies,
    store: shared.finalReviewStore,
    runStore: shared.runStore,
    grants: shared.runGrantStore,
  })
  registerFinalReviewTools(ctx, finalReviewOperations)

  const workspaceRunOperations = createWorkspaceRunOperations(ctx, {
    workspace: workspaceOperations,
    tasks: taskOperations,
    worktrees: worktreeOperations,
    taskPackets: taskPacketOperations,
    workers: workerOperations,
    integration: taskIntegrationOperations,
    context: contextOperations,
    maxConcurrent: shared.config.worker.maxConcurrent,
    store: shared.runStore,
    grants: shared.runGrantStore,
    activity: shared.runActivity,
    heartbeatIntervalMs: shared.config.run.heartbeatIntervalMs,
    heartbeatTimeoutMs: shared.config.run.heartbeatTimeoutMs,
    verifyTiming: shared.config.verify.timing,
    reviews: shared.finalReviewStore,
    repairRequests: shared.repairRequestStore,
    batches: shared.batchStore,
    git,
  })
  registerWorkspaceRunTools(ctx, workspaceRunOperations)

  // One-shot Host startup inventory for runs left in waiting-integration: a
  // Host restart dropped their in-process blocked waiter; re-send the wake
  // when no pending request remains, otherwise let the queue terminal
  // notification wake them.
  ctx.effect(() => {
    void workspaceRunOperations.recoverWaitingIntegrationRuns({ initial: true }).catch((error: unknown) => {
      ctx.logger.warn('superagent: the waiting-integration restart scan failed: %o', error)
    })
    return () => undefined
  }, 'superagent: waiting-integration restart recovery')

  const runRecoveryOperations = createRunRecoveryOperations(ctx, {
    workspace: workspaceOperations,
    tasks: taskOperations,
    context: contextOperations,
    git,
    store: shared.runStore,
    activity: shared.runActivity,
    heartbeatTimeoutMs: shared.config.run.heartbeatTimeoutMs,
  })
  registerRunRecoveryTools(ctx, runRecoveryOperations)

  shared.runs = { workspaceRunOperations }
}
