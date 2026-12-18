/**
 * Superagent Workbench Host entry.
 *
 * Provides the shared Workspace entry operations through the model-facing
 * `superagent_workspace` tool, the panel's session command (writes and claims),
 * and the optional read-only WebServer route for panel reads.
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-session-query'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-user-questions'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace'
import type { Config } from './config.js'
import { Config as ConfigSchema } from './config.js'
import { registerWorkspaceCommand } from './command.js'
import { registerWorkspaceReadRoute } from './workspace-read-route.js'
import { createContextBriefOperations, registerContextBriefInjection } from './context-brief-operations.js'
import { registerContextBriefTools } from './context-brief-tools.js'
import { createContextOperations } from './context-operations.js'
import { registerContextTools } from './context-tools.js'
import { createInitOperations } from './init-operations.js'
import { registerInitTools } from './init-tools.js'
import { registerWorkspaceTools } from './tools.js'
import { createGitRunner } from './git-runner.js'
import { createTaskOperations } from './task-operations.js'
import type { TaskOperations } from './task-operations.js'
import { createTaskPacketOperations } from './task-packet-operations.js'
import { registerTaskPacketTools } from './task-packet-tools.js'
import { registerTaskTools } from './task-tools.js'
import {
  registerWorkspaceGrillWithDocsSkill,
  registerWorkspaceBatchSkill,
  registerWorkspaceImplementSpecSkill,
  registerWorkspaceInitSkill,
  registerWorkspaceReportBugSkill,
  registerWorkspaceRunSkill,
  registerWorkspaceToSpecSkill,
  registerWorkspaceToTicketsSkill,
} from './skills.js'
import { createTaskWorktreeOperations } from './task-worktree-operations.js'
import { createTaskIntegrationOperations } from './task-integration-operations.js'
import { createExternalIssueOperations } from './external-issue-operations.js'
import { createExternalIssueImportOperations } from './external-issue-import-operations.js'
import { createWorkerOperations } from './worker-operations.js'
import { GlobalWorkerCapacityLimiter } from './worker-capacity.js'
import { createWorkerPolicyRegistry } from './worker-policy.js'
import { registerWorkerTools } from './worker-tools.js'
import { createWorkspaceRunOperations } from './workspace-run-operations.js'
import { registerWorkspaceRunTools } from './workspace-run-tools.js'
import { createFinalReviewOperations } from './final-review-operations.js'
import { registerFinalReviewTools } from './final-review-tools.js'
import { FinalReviewStore } from './final-review.js'
import { WorkspaceRunActivity } from './workspace-run-activity.js'
import { WorkspaceRunStore, workspaceRunStateKey } from './workspace-run.js'
import { RunGrantStore } from './run-grant.js'
import { BatchStore } from './batch-authorization.js'
import { createRunRecoveryOperations } from './run-recovery-operations.js'
import { registerRunRecoveryTools } from './run-recovery-tools.js'
import { createWorkspaceOperations } from './workspace-operations.js'
import { WorkspaceStore } from './workspace-store.js'
import {
  orchestratorScopes,
  refreshOrchestratorScopesFromGrants,
  restoreOrchestratorScope,
  withOrchestratorWorkspaceBinding,
} from './orchestrator.js'
import {
  PortfolioControllerStore,
  createPortfolioControllerOperations,
  portfolioControllerScopes,
  refreshPortfolioControllerScopes,
  withPortfolioControllerWorkspaceBinding,
} from './portfolio-controller.js'
import { registerPortfolioControllerTools } from './portfolio-controller-tools.js'
import {
  createPortfolioRunAuthorityOperations,
  registerPortfolioAuthorityCommand,
} from './portfolio-run-authority-operations.js'
import { PortfolioRunAuthorityStore } from './portfolio-run-authority.js'
import { RepairRequestStore } from './repair-requests.js'
import { createPortfolioAutoScheduler } from './portfolio-auto-schedule.js'
import { createPlanningWakeup, withPlanningWakeupScanBinding } from './planning-wakeup.js'
import {
  registerWorkspaceRepairSkill,
  registerWorkspaceRepairTools,
} from './repair-command.js'

export { Config } from './config.js'
export { WORKSPACE_COMMAND_NAME } from './command.js'
export { WORKSPACE_PANEL_READ_PATH } from './panel-read-contract.js'
export { CONTEXT_BRIEF_TOOL_NAME } from './context-brief-tools.js'
export { CONTEXT_TOOL_NAME } from './context-tools.js'
export { WORKSPACE_TOOL_NAME } from './tools.js'
export { TASK_TOOL_NAME } from './task-tools.js'
export {
  ExternalIssueError,
  createExternalIssueOperations,
  createFetchTransport,
} from './external-issue-operations.js'
export type {
  ExternalIssueErrorCode,
  ExternalIssueOperations,
  ExternalIssueOperationsDependencies,
  ExternalIssuePushInput,
  ExternalIssuePushResult,
  IssueTrackerTransport,
  IssueTrackerTransportRequest,
  IssueTrackerTransportResponse,
  PushRepository,
} from './external-issue-operations.js'
export {
  ExternalIssueImportError,
  createExternalIssueImportOperations,
} from './external-issue-import-operations.js'
export type {
  ExternalIssueImportApplyInput,
  ExternalIssueImportApplyResult,
  ExternalIssueImportErrorCode,
  ExternalIssueImportOperations,
  ExternalIssueImportOperationsDependencies,
  ExternalIssueImportOutcome,
  ExternalIssueImportPreviewInput,
  ExternalIssueImportPreviewResult,
  WontfixRecordSummary,
} from './external-issue-import-operations.js'
export {
  IMPORT_VERDICTS,
  IssueReferenceError,
  IssueVerdictError,
  assertVerdictNotRestatement,
  canonicalIssueUrl,
  issueApprovalToken,
  normalizeIssueVerdict,
  parseIssueComments,
  parseIssuePayload,
  parseIssueReference,
  parseWontfixRecord,
  renderWontfixRecord,
  truncateIssueBody,
  wontfixFileName,
} from './external-issue-import.js'
export type {
  ImportVerdict,
  ImportedIssue,
  ImportedIssueAuthor,
  ImportedIssueComment,
  IssueReferenceContext,
  IssueVerdict,
  ParsedWontfixRecord,
  RenderedWontfixRecord,
  ResolvedIssueReference,
  WontfixRecordInput,
} from './external-issue-import.js'
export {
  TRACKER_LABELS,
  TRACKER_PLATFORMS,
  apiFailureMessage,
  apiReadFailureMessage,
  issueReadRequest,
  issueRequest,
  parseIssueResponse,
  parseTrackerRemote,
  sanitizeRemoteUrl,
  trackerApiBase,
  trackerAuthHeaders,
  trackerCliHint,
  trackerCredentialRefs,
  trackerIssueLocation,
  trackerPlatformForHost,
} from './issue-tracker.js'
export type {
  IssueDraft,
  IssueTrackerIssue,
  IssueTrackerRequest,
  IssueTrackerWriteRequest,
  TrackerPlatform,
  TrackerIssueLocation,
  TrackerRemote,
} from './issue-tracker.js'
export {
  createTrackerTokenResolver,
} from './credential-resolver.js'
export type {
  CredentialCommandResult,
  CredentialCommandRunner,
  TrackerCredential,
  TrackerTokenResolver,
  TrackerTokenResolverOptions,
} from './credential-resolver.js'
export {
  formatExternalReference,
  normalizeTicketExternalReference,
  parseExternalReferenceLine,
  upsertExternalReference,
} from './task-tickets.js'
export type { TicketExternalReference } from './task-tickets.js'
export { INIT_TOOL_NAME } from './init-tools.js'
export {
  WORKSPACE_GRILL_WITH_DOCS_SKILL_NAME,
  WORKSPACE_BATCH_SKILL_NAME,
  WORKSPACE_IMPLEMENT_SPEC_SKILL_NAME,
  WORKSPACE_INIT_SKILL_NAME,
  WORKSPACE_REPORT_BUG_SKILL_NAME,
  WORKSPACE_RUN_AUTHORIZATION_SKILL_NAMES,
  WORKSPACE_RUN_SKILL_NAME,
  WORKSPACE_TO_SPEC_SKILL_NAME,
  WORKSPACE_TO_TICKETS_SKILL_NAME,
} from './skills.js'
export { WORKSPACE_RUN_TOOL_NAME } from './workspace-run-tools.js'
export { FINAL_REVIEW_TOOL_NAME } from './final-review-tools.js'
export {
  AUXILIARY_REVIEW_JSON_SCHEMA,
  FinalReviewError,
  createFinalReviewOperations,
} from './final-review-operations.js'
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
} from './final-review-operations.js'
export {
  FinalReviewStore,
  finalReviewStateKey,
  finalReviewStatePath,
} from './final-review.js'
export type {
  FinalReviewRecord,
  FinalReviewState,
  FinalReviewVerdict,
  FinalReviewerKind,
} from './final-review.js'
export { RUN_RECOVERY_TOOL_NAME } from './run-recovery-tools.js'
export {
  RunRecoveryError,
  createRunRecoveryOperations,
} from './run-recovery-operations.js'
export type {
  RunRecoveryErrorCode,
  RunRecoveryInput,
  RunRecoveryOperations,
  RunRecoveryResult,
  RunRecoverySkippedTask,
  RunRecoveryTaskResult,
} from './run-recovery-operations.js'
export {
  WorkspaceRunError,
  createWorkspaceRunOperations,
} from './workspace-run-operations.js'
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
} from './workspace-run-operations.js'
export {
  DEFAULT_WORKSPACE_RUN_HEARTBEAT_INTERVAL_MS,
  DEFAULT_WORKSPACE_RUN_HEARTBEAT_TIMEOUT_MS,
  WorkspaceRunActivity,
  defaultWorkspaceRunActivity,
  workspaceRunLeaseKey,
} from './workspace-run-activity.js'
export type {
  WorkspaceRunActivityKind,
  WorkspaceRunActivityLease,
  WorkspaceRunActivitySnapshot,
  WorkspaceRunLeaseReclaim,
} from './workspace-run-activity.js'
export {
  WorkspaceRunStore,
  workspaceRunStateKey,
  workspaceRunStatePath,
} from './workspace-run.js'
export type {
  WorkspaceRunLeaseRecord,
  WorkspaceRunRecord,
  WorkspaceRunSessionState,
  WorkspaceRunState,
  WorkspaceRunTaskState,
} from './workspace-run.js'
export {
  RUN_GRANT_TTL_MS,
  RunGrantStore,
  activeRunGrant,
  expireRunGrants,
  issueRunGrant,
  revokeRunGrant,
  runGrantStatePath,
  validateRunGrantStart,
} from './run-grant.js'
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
} from './run-grant.js'
export {
  BATCH_ITEM_TTL_MS,
  BATCH_ITEM_STATUSES,
  BatchAuthorizationError,
  BatchStore,
  batchAuthorizationStatePath,
  createBatchRecord,
  findBatchItem,
  revokeUnstartedBatchItems,
  sweepExpiredBatchItems,
} from './batch-authorization.js'
export type {
  BatchAuthorizationErrorCode,
  BatchAuthorizationState,
  BatchItemRecord,
  BatchItemStatus,
  BatchRecord,
  BatchSessionState,
  CreateBatchInput,
} from './batch-authorization.js'
export {
  REPAIR_REQUEST_KINDS,
  REPAIR_REQUEST_RISKS,
  REPAIR_REQUEST_SETTLED_STATUSES,
  REPAIR_REQUEST_STATUSES,
  RepairRequestError,
  RepairRequestStore,
  normalizeRepairRequestKind,
  normalizeRepairRequestRisk,
  openMajorRepairRequests,
  repairRequestKey,
  repairRequestStatePath,
  requestRepair,
  settleRepairRequest,
} from './repair-requests.js'
export type {
  CreateRepairRequestInput,
  CreateRepairRequestResult,
  RepairRequest,
  RepairRequestActor,
  RepairRequestErrorCode,
  RepairRequestKind,
  RepairRequestRisk,
  RepairRequestSettledStatus,
  RepairRequestState,
  RepairRequestStatus,
  SettleRepairRequestInput,
} from './repair-requests.js'
export {
  REPAIR_REPORT_OPEN_HEADING,
  REPAIR_REPORT_PENDING_HEADING,
  REPAIR_REPORT_SETTLED_HEADING,
  WORKSPACE_REPAIR_ACTIONS,
  WORKSPACE_REPAIR_SKILL_NAME,
  WORKSPACE_REPAIR_TOOL_NAME,
  buildRepairReport,
  readRepairReport,
  registerWorkspaceRepairSkill,
  registerWorkspaceRepairTools,
  renderRepairReport,
  settleWorkspaceRepairRequest,
} from './repair-command.js'
export type {
  BuildRepairReportInput,
  ReadRepairReportInput,
  RepairReport,
  RepairReportDeps,
  RepairReportOpenRequest,
  RepairReportPendingInput,
  RepairReportPendingRow,
  RepairReportSettledExample,
  SettleWorkspaceRepairRequestInput,
  WorkspaceRepairAction,
  WorkspaceRepairDeps,
} from './repair-command.js'
export {
  PORTFOLIO_AUTHORITY_ACTIONS,
  PORTFOLIO_AUTHORITY_COMMAND_NAME,
  PORTFOLIO_AUTHORITY_HUMAN_GRANTER,
  PortfolioAuthorityError,
  createPortfolioRunAuthorityOperations,
  parsePortfolioAuthorityCommandInput,
  registerPortfolioAuthorityCommand,
} from './portfolio-run-authority-operations.js'
export type {
  PortfolioAuthorityAction,
  PortfolioAuthorityCommandRequest,
  PortfolioAuthorityErrorCode,
  PortfolioAuthorityGrantResult,
  PortfolioAuthorityOptionsResult,
  PortfolioAuthorityRevokeResult,
  PortfolioAuthorityStatusResult,
  PortfolioAuthorityWorkspaceOption,
  PortfolioRunAuthorityOperations,
} from './portfolio-run-authority-operations.js'
export {
  PORTFOLIO_RUN_AUTHORITY_OPEN_DECISIONS,
  PortfolioRunAuthorityStore,
  createPortfolioRunAuthority,
  describePortfolioRunAuthorityScope,
  grantPortfolioRunAuthority,
  normalizePortfolioRunAuthorityScope,
  portfolioRunAuthorityStatePath,
  resolvePortfolioRunAuthorization,
  revokePortfolioRunAuthority,
  runAuthorityCovers,
} from './portfolio-run-authority.js'
export type {
  GrantPortfolioRunAuthorityInput,
  PortfolioRunAuthorization,
  PortfolioRunAuthorizationAllowed,
  PortfolioRunAuthorizationBasis,
  PortfolioRunAuthorizationRefused,
  PortfolioRunAuthorityItem,
  PortfolioRunAuthorityRecord,
  PortfolioRunAuthorityScope,
  PortfolioRunAuthorityState,
  PortfolioRunAuthorityStatus,
  RevokePortfolioRunAuthorityInput,
} from './portfolio-run-authority.js'
export {
  PORTFOLIO_AUTO_SCHEDULE_INTERVAL_MS,
  PORTFOLIO_AUTO_SCHEDULE_MARKER,
  PORTFOLIO_AUTO_SCHEDULE_MAX_IDLE_BACKOFF_MS,
  PORTFOLIO_AUTO_SCHEDULE_PAIRS_PREFIX,
  buildPortfolioAutoSchedulePrompt,
  createPortfolioAutoScheduler,
  scanPortfolioAutoSchedule,
} from './portfolio-auto-schedule.js'
export type {
  PortfolioAutoScheduleCandidate,
  PortfolioAutoScheduleScan,
  PortfolioAutoScheduleScanDeps,
  PortfolioAutoScheduleSkip,
  PortfolioAutoScheduleSkipReason,
  PortfolioAutoScheduleTickResult,
  PortfolioAutoScheduleTickStatus,
  PortfolioAutoScheduler,
  PortfolioAutoSchedulerDeps,
  PortfolioAutoSchedulerOptions,
  PortfolioAutoScheduleRuntime,
} from './portfolio-auto-schedule.js'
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
} from './orchestrator.js'
export type {
  OrchestratorFailureKind,
  OrchestratorFailureRecord,
  OrchestratorFailureState,
  OrchestratorScope,
} from './orchestrator.js'
export {
  INIT_AUTHOR,
  REQUIREMENT_SOURCE_PENDING,
  initializationStatement,
  parseInitializationStatement,
} from './init-contract.js'
export {
  appendInitializationRecord,
  renderInitializationStatement,
} from './initialization-record.js'
export type { InitializationRecordInput } from './initialization-record.js'
export { TASK_PACKET_TOOL_NAME } from './task-packet-tools.js'
export { parseTaskPacketMarkdown } from './task-packet-operations.js'
export type { ParsedTaskPacket } from './task-packet-operations.js'
export {
  WorkerSessionRecordError,
  readWorkerSessionEvidence,
} from './worker-session-record.js'
export type {
  WorkerSessionEvidence,
  WorkerSessionRecordErrorCode,
} from './worker-session-record.js'
export {
  TaskIntegrationError,
  createTaskIntegrationOperations,
} from './task-integration-operations.js'
export type {
  TaskIntegrationCleanupResult,
  TaskIntegrationErrorCode,
  TaskIntegrationInput,
  TaskIntegrationOperations,
  TaskIntegrationRepoResult,
  TaskIntegrationResult,
} from './task-integration-operations.js'
export {
  INTEGRATION_QUEUE_TERMINAL_STATUSES,
  IntegrationQueue,
  IntegrationQueueStore,
  integrationQueueStatePath,
  isIntegrationQueueTerminal,
} from './integration-queue.js'
export type {
  IntegrationQueueFailure,
  IntegrationQueueRequest,
  IntegrationQueueRequestKind,
  IntegrationQueueResult,
  IntegrationQueueRunner,
  IntegrationQueueRunnerOutcome,
  IntegrationQueueState,
  IntegrationQueueStatus,
  IntegrationQueueSubmitInput,
  IntegrationQueueSubmitResult,
  IntegrationQueueWorkspace,
} from './integration-queue.js'
export {
  checkTaskRepoGates,
  isPathInScope,
  mergeTaskBranch,
  outOfScopePaths,
  preflightTaskRepoMerge,
  requirementChangeSinceBaseline,
  taskBranchMergeState,
  verifyReportCommits,
} from './task-integration.js'
export type {
  RequirementChangeCheck,
  TaskBranchMergeState,
  TaskBranchMergeStateResult,
  TaskRepoGateCheck,
  TaskRepoGateInput,
  TaskRepoMergeResult,
  TaskRepoPreflight,
  TaskRepoPreflightInput,
  TaskReportCommitCheck,
  TaskReportCommitCheckInput,
  TaskReportCommitRepo,
} from './task-integration.js'
export { WORKER_TOOL_NAME } from './worker-tools.js'
export {
  WORKER_REPORT_FIELDS,
  WORKER_REPORT_OPTIONAL_FIELDS,
  validateWorkerReport,
} from './worker-report.js'
export type { WorkerReport } from './worker-report.js'
export {
  createWorkerOperations,
} from './worker-operations.js'
export type {
  WorkerDispatchInput,
  WorkerDispatchOutcome,
  WorkerDispatchResult,
  WorkerOperations,
} from './worker-operations.js'
export { GlobalWorkerCapacityLimiter } from './worker-capacity.js'
export type {
  GlobalWorkerCapacity,
  WorkerCapacityAcquireOptions,
  WorkerCapacitySlot,
  WorkerCapacityWait,
} from './worker-capacity.js'
export {
  TASK_PACKET_REPORT_FIELDS,
  TASK_PACKET_REPORT_TOOL,
  TaskPacketError,
  createTaskPacketOperations,
} from './task-packet-operations.js'
export type {
  TaskPacket,
  TaskPacketContract,
  TaskPacketDelivery,
  TaskPacketFact,
  TaskPacketFactInput,
  TaskPacketInput,
  TaskPacketModelRoute,
  TaskPacketOperations,
  TaskPacketPermissions,
  TaskPacketPermissionsInput,
  TaskPacketRepoResource,
  TaskPacketResourceInput,
  TaskPacketResources,
  TaskPacketResult,
} from './task-packet-operations.js'

/** Cordis plugin name. */
export const name = 'superagent-workbench'

/** Host services this bundle needs before it activates. */
export const inject = [
  'agents',
  'commands',
  'sessionController',
  'sessionQuery',
  'skills',
  'subagents',
  'tools',
  'tokenMeter',
  'userQuestions',
  'workspaceRegistry',
  'workingDirectory',
] as const

/**
 * Mount the plugin's Workspace operations and their tool and command entries.
 * @param ctx - real DSH Host context.
 * @param config - validated plugin configuration.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  // The loader validates Config, but direct mounting must not silently accept a
  // hand-built invalid object and fall back to defaults.
  const effective = ConfigSchema(config)
  if (effective.run.heartbeatIntervalMs >= effective.run.heartbeatTimeoutMs) {
    throw new Error(
      'superagent-workbench: Config run.heartbeatIntervalMs must be less than run.heartbeatTimeoutMs; '
        + `got ${effective.run.heartbeatIntervalMs}ms and ${effective.run.heartbeatTimeoutMs}ms.`,
    )
  }

  const store = new WorkspaceStore()
  // The planning wake-up scans need_you for every Workspace, including one
  // whose planning Session is cold. Only its private scan Agents bypass the
  // normal main-Session binding, and the wrapper re-checks the record.
  const scanAwareOperations = withPlanningWakeupScanBinding(createWorkspaceOperations(ctx, store))
  // The Portfolio Controller is a normal Session that is never bound to a
  // Workspace: its reads and delegation name the explicit Workspace root.
  const controllerAwareOperations = withPortfolioControllerWorkspaceBinding(scanAwareOperations)
  // A live run orchestrator is a subagent-origin Session, never a bound main
  // Session; its Workspace check resolves through the grant root registered
  // at delegation time. Every other Agent keeps the normal main binding.
  const operations = withOrchestratorWorkspaceBinding(controllerAwareOperations)
  portfolioControllerScopes.clear()
  void refreshPortfolioControllerScopes().catch((error: unknown) => {
    ctx.logger.warn('superagent: reading the Portfolio Controller identity failed: %o', error)
  })
  // A Host restart dropped the in-memory orchestrator scopes. The durable
  // run grants still name every orchestrator Session (`orchestrator`), so
  // rebuild the role membership from them before any restored Session can
  // call a tool; otherwise its whitelist guard would fall through.
  try {
    await refreshOrchestratorScopesFromGrants()
  } catch (error) {
    ctx.logger.warn('superagent: restoring orchestrator identities from the run grants failed: %o', error)
  }
  // The startup restore above is not the only door back in: the in-memory
  // scope is released again when a restored orchestrator turn is disposed.
  // Every later cold resume must re-derive the role from the same durable
  // grant before the Worker visibility and policy listeners read the scope.
  // This listener is registered before all of them, and `agent/created` is
  // dispatched serially, so the restored role is in place for that resume.
  ctx.on('agent/created', async ({ agent }) => {
    if (agent.session.header.origin !== 'subagent') return
    const sessionId = String(agent.id)
    if (orchestratorScopes.has(sessionId)) return
    try {
      await restoreOrchestratorScope(sessionId)
    } catch (error) {
      ctx.logger.warn('superagent: restoring the orchestrator identity of Session %s failed: %o', sessionId, error)
    }
  }, { global: true })
  const contextOperations = createContextOperations(operations)
  const initOperations = createInitOperations(ctx, store, operations, contextOperations)
  registerWorkspaceTools(ctx, operations, initOperations)
  // The event-driven wake-up needs `TaskOperations.needYou`, which is created
  // below; the holder keeps that one dependency late-bound without a cycle.
  const repairRequestStore = new RepairRequestStore()
  const taskOperationsRef: { current?: TaskOperations } = {}
  const planningWakeup = createPlanningWakeup({
    workspaces: operations,
    tasks: {
      async needYou(input) {
        const tasks = taskOperationsRef.current
        if (tasks === undefined) {
          throw new Error('superagent-workbench: the planning wake-up ran before TaskOperations were created')
        }
        return await tasks.needYou(input)
      },
    },
    repairRequests: repairRequestStore,
    runtime: {
      agent: sessionId => ctx.agents.get(SessionId(sessionId)),
      prompt: (request, signal) => ctx.sessionController.prompt(request, signal),
      warn: (message, detail) => ctx.logger.warn(message, detail),
    },
  })
  const taskOperations = createTaskOperations(ctx, operations, planningWakeup)
  taskOperationsRef.current = taskOperations
  // The repair report is the planning Session's own read path: a human asking
  // in prose reads the same ledger and pending list as the human-only
  // /workspace-repair command, through one shared read function. The same tool
  // exposes the only settle write path, bound to the Workspace main Session.
  registerWorkspaceRepairTools(ctx, {
    tasks: taskOperations,
    repairRequests: repairRequestStore,
    workspace: operations,
  })
  // One-shot inventory on boot: rebuild the in-process snapshot and re-deliver
  // whatever the Host could not deliver while it was down. No periodic tick.
  ctx.effect(() => {
    void planningWakeup.scan().catch((error: unknown) => {
      ctx.logger.warn('superagent: the planning wake-up startup inventory failed: %o', error)
    })
    return () => planningWakeup.stop()
  }, 'superagent: planning session wake-up')
  registerWorkspaceReadRoute(ctx, operations, initOperations, taskOperations)
  registerInitTools(ctx, initOperations)
  registerWorkspaceInitSkill(ctx)
  registerWorkspaceRunSkill(ctx)
  registerWorkspaceGrillWithDocsSkill(ctx)
  registerWorkspaceToSpecSkill(ctx)
  registerWorkspaceToTicketsSkill(ctx)
  registerWorkspaceImplementSpecSkill(ctx)
  registerWorkspaceReportBugSkill(ctx)
  registerWorkspaceBatchSkill(ctx)
  registerWorkspaceRepairSkill(ctx)
  const git = createGitRunner(effective.git)
  registerContextTools(ctx, contextOperations)
  const briefOperations = createContextBriefOperations(ctx, operations)
  operations.onBound(async (agent) => {
    await briefOperations.maybeInject({ agent })
  })
  registerContextBriefTools(ctx, briefOperations)
  registerContextBriefInjection(ctx, briefOperations)
  const worktreeOperations = createTaskWorktreeOperations({
    workspace: operations,
    tasks: taskOperations,
    git,
  })
  const taskIntegrationOperations = createTaskIntegrationOperations(ctx, {
    workspace: operations,
    tasks: taskOperations,
    worktrees: worktreeOperations,
    git,
    verify: effective.verify,
  })
  const externalIssueOperations = createExternalIssueOperations(ctx, {
    workspace: operations,
    tasks: taskOperations,
    git,
  })
  const externalIssueImportOperations = createExternalIssueImportOperations(ctx, {
    workspace: operations,
    tasks: taskOperations,
    git,
  })
  registerTaskTools(
    ctx,
    taskOperations,
    worktreeOperations,
    taskIntegrationOperations,
    externalIssueOperations,
    externalIssueImportOperations,
  )
  const taskPacketOperations = createTaskPacketOperations({
    workspace: operations,
    tasks: taskOperations,
    worktrees: worktreeOperations,
  })
  registerTaskPacketTools(ctx, taskPacketOperations)
  const workerPolicies = createWorkerPolicyRegistry(ctx)
  const globalWorkerCapacity = new GlobalWorkerCapacityLimiter(effective.worker.globalMaxConcurrent)
  const workerOperations = createWorkerOperations(ctx, {
    tasks: taskOperations,
    taskPackets: taskPacketOperations,
    policies: workerPolicies,
    capacity: globalWorkerCapacity,
  })
  registerWorkerTools(ctx, workerOperations)
  const runStore = new WorkspaceRunStore()
  const runGrantStore = new RunGrantStore()
  const batchStore = new BatchStore()
  const runActivity = new WorkspaceRunActivity({
    // Share the one run store instance so lease writes (acquire / heartbeat /
    // release) and run loop writes are serialized instead of racing two
    // read-modify-write tails over the same runs.json.
    store: runStore,
    isHolderActive: holder => ctx.agents.get(SessionId(holder)) !== undefined,
    heartbeatTimeoutMs: effective.run.heartbeatTimeoutMs,
  })
  const finalReviewStore = new FinalReviewStore()
  const finalReviewOperations = createFinalReviewOperations(ctx, {
    workspace: operations,
    tasks: taskOperations,
    git,
    policies: workerPolicies,
    store: finalReviewStore,
    runStore,
    grants: runGrantStore,
  })
  registerFinalReviewTools(ctx, finalReviewOperations)
  const workspaceRunOperations = createWorkspaceRunOperations(ctx, {
    workspace: operations,
    tasks: taskOperations,
    worktrees: worktreeOperations,
    taskPackets: taskPacketOperations,
    workers: workerOperations,
    integration: taskIntegrationOperations,
    context: contextOperations,
    maxConcurrent: effective.worker.maxConcurrent,
    store: runStore,
    grants: runGrantStore,
    activity: runActivity,
    heartbeatIntervalMs: effective.run.heartbeatIntervalMs,
    heartbeatTimeoutMs: effective.run.heartbeatTimeoutMs,
    verifyTiming: effective.verify.timing,
    reviews: finalReviewStore,
    batches: batchStore,
  })
  registerWorkspaceRunTools(ctx, workspaceRunOperations)
  const runAuthorityStore = new PortfolioRunAuthorityStore()
  const portfolioControllerStore = new PortfolioControllerStore()
  // Once the authority is active, the Host sweeps the authorized scope while the
  // controller is idle and wakes it with the exact ready pairs. The authority,
  // run records and grants stay the only durable scheduling state, so a Host
  // restart resumes the sweep instead of starting a duplicate run.
  const portfolioAutoScheduler = createPortfolioAutoScheduler({
    controller: portfolioControllerStore,
    authorities: runAuthorityStore,
    workspace: operations,
    tasks: taskOperations,
    runs: runStore,
    grants: runGrantStore,
    leaseActive: async (workspace, feature) => {
      const snapshot = await runActivity.snapshot(workspace, feature)
      return snapshot?.valid === true
    },
    runtime: {
      agent: sessionId => ctx.agents.get(SessionId(sessionId)),
      prompt: (request, signal) => ctx.sessionController.prompt(request, signal),
      warn: (message, detail) => ctx.logger.warn(message, detail),
    },
  })
  portfolioAutoScheduler.start()
  ctx.effect(() => () => portfolioAutoScheduler.stop(), 'superagent: portfolio auto schedule')
  const portfolioControllerOperations = createPortfolioControllerOperations(ctx, {
    workspace: operations,
    tasks: taskOperations,
    runs: workspaceRunOperations,
    store: portfolioControllerStore,
    batches: batchStore,
    authorities: runAuthorityStore,
    runStore,
    reviews: finalReviewStore,
    repairRequests: repairRequestStore,
    autoSchedule: () => portfolioAutoScheduler.snapshot(),
  })
  registerPortfolioControllerTools(ctx, portfolioControllerOperations, planningWakeup)
  registerWorkspaceCommand(ctx, operations, initOperations, taskOperations, portfolioControllerOperations)
  const portfolioRunAuthorityOperations = createPortfolioRunAuthorityOperations(ctx, {
    workspace: operations,
    store: runAuthorityStore,
    autoSchedule: () => portfolioAutoScheduler.snapshot(),
  })
  registerPortfolioAuthorityCommand(ctx, portfolioRunAuthorityOperations)
  const runRecoveryOperations = createRunRecoveryOperations(ctx, {
    workspace: operations,
    tasks: taskOperations,
    context: contextOperations,
    git,
    store: runStore,
    activity: runActivity,
    heartbeatTimeoutMs: effective.run.heartbeatTimeoutMs,
  })
  registerRunRecoveryTools(ctx, runRecoveryOperations)

  ctx.on('agent/disposed', ({ agent }) => {
    const sessionId = String(agent.id)
    const scope = orchestratorScopes.get(sessionId)
    if (scope === undefined) return undefined
    // A suspended orchestrator run keeps its scope: the Host will wake this
    // Session with a message and it must still resolve its grant/plan and keep
    // its scheduling-only tool policy. Release once the run is terminal.
    void runStore.read().then((state) => {
      const record = state.runs[workspaceRunStateKey(scope.workspace, scope.feature)]
      const keep = record !== undefined
        && record.grantId === scope.grantId
        && record.owner === sessionId
        && (record.status === 'waiting-integration'
          || record.status === 'waiting-review'
          || record.status === 'running')
      if (!keep) orchestratorScopes.release(sessionId)
    }).catch(() => {
      orchestratorScopes.release(sessionId)
    })
    return undefined
  }, { global: true })
  ctx.effect(() => () => {
    for (const scope of orchestratorScopes.list()) orchestratorScopes.release(scope.sessionId)
  }, 'superagent: orchestrator scopes')
}
