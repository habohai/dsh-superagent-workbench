/**
 * Task-domain registration: TaskOperations and the task / Worker tools,
 * planning wake-up, task packets, worktrees, integration / verification,
 * external issues and the repair-request surface.
 *
 * Operations are created here from the shared handles; the values later
 * domains need are published on `shared.tasks` at the end.
 */

import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { requireWorkspaceRegistration } from './shared.js'
import type { RegisterShared } from './shared.js'
import { TaskOperationError, createTaskOperations } from '../task-operations.js'
import type { TaskOperations } from '../task-operations.js'
import { createPlanningWakeup } from '../planning-wakeup.js'
import type { PlanningWakeup } from '../planning-wakeup.js'
import { createAgentSessionNotificationDeliverer } from '../session-notifications.js'
import {
  registerWorkspaceRepairSkill,
  registerWorkspaceRepairTools,
  settleRepairRequestFromPanel,
} from '../repair-command.js'
import type { SettleRepairRequestFromPanelInput } from '../repair-command.js'
import type { RepairRequest } from '../repair-requests.js'
import { createTaskWorktreeOperations } from '../task-worktree-operations.js'
import type { TaskWorktreeOperations } from '../task-worktree-operations.js'
import { createRepositoryRemovalOperations } from '../repository-removal.js'
import type { RepositoryRemovalOperations } from '../repository-removal.js'
import { registerRepositoryTools } from '../repository-tools.js'
import { createTaskIntegrationOperations } from '../task-integration-operations.js'
import type { TaskIntegrationOperations } from '../task-integration-operations.js'
import { createExternalIssueOperations } from '../external-issue-operations.js'
import { createExternalIssueImportOperations } from '../external-issue-import-operations.js'
import { createTaskPacketOperations } from '../task-packet-operations.js'
import type { TaskPacketOperations } from '../task-packet-operations.js'
import { registerTaskTools } from '../task-tools.js'
import { createBranchOperations } from '../branch-operations.js'
import { registerBranchTools } from '../branch-tools.js'
import { registerTaskPacketTools } from '../task-packet-tools.js'
import { createWorkerPolicyRegistry } from '../worker-policy.js'
import type { WorkerPolicyRegistry } from '../worker-policy.js'
import { GlobalWorkerCapacityLimiter } from '../worker-capacity.js'
import { createWorkerOperations } from '../worker-operations.js'
import { workspaceRunStateKey } from '../workspace-run.js'
import type { WorkerOperations } from '../worker-operations.js'
import { registerWorkerTools } from '../worker-tools.js'

export { TASK_TOOL_NAME } from '../task-tools.js'
export { BRANCH_TOOL_NAME } from '../branch-tools.js'
export { REPOSITORY_TOOL_NAME } from '../repository-tools.js'
export {
  RepositoryRemovalError,
  createRepositoryRemovalOperations,
  findActiveRepositoryReferences,
  isActiveRepositoryExecution,
  planEntryMatchesTask,
  planEntryReferencesRepository,
  repositoryFeatureDirectories,
} from '../repository-removal.js'
export type {
  ActiveRepositoryReference,
  RepositoryRemoveInput,
  RepositoryRemoveResult,
  RepositoryRemovalDependencies,
  RepositoryRemovalErrorCode,
  RepositoryRemovalOperations,
} from '../repository-removal.js'
export {
  BranchOperationError,
  createBranchOperations,
  readAssignedBranches,
} from '../branch-operations.js'
export type {
  BranchOperationErrorCode,
  BranchOperations,
  BranchOperationsDependencies,
  BranchQueryInput,
  BranchRepositoryInput,
  BranchRepositoryStatus,
  BranchStatusResult,
  CreatePullRequestInput,
  CreatePullRequestResult,
  MergeBranchInput,
  MergeBranchResult,
  PushBranchInput,
  PushBranchResult,
} from '../branch-operations.js'
export {
  TRUNK_ADVANCING_OPERATIONS,
  TRUNK_ADVANCE_FORBIDDEN,
  TRUNK_RESERVED_BRANCHES,
  TrunkAdvanceError,
  assertBranchMayAdvance,
  isTrunkBranch,
  readTrunkBoundary,
  trunkAdvanceMessage,
  trunkBranchSource,
} from '../trunk-guard.js'
export type {
  TrunkAdvancingOperation,
  TrunkBoundary,
  TrunkBranchSource,
} from '../trunk-guard.js'
export {
  parsePullRequestResponse,
  pullRequestCreateRequest,
  pullRequestFailureMessage,
} from '../pull-request.js'
export type { PullRequestDraft, PullRequestRef } from '../pull-request.js'
export {
  ExternalIssueError,
  createExternalIssueOperations,
  createFetchTransport,
} from '../external-issue-operations.js'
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
} from '../external-issue-operations.js'
export {
  ExternalIssueImportError,
  createExternalIssueImportOperations,
} from '../external-issue-import-operations.js'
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
} from '../external-issue-import-operations.js'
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
} from '../external-issue-import.js'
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
} from '../external-issue-import.js'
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
} from '../issue-tracker.js'
export type {
  IssueDraft,
  IssueTrackerIssue,
  IssueTrackerRequest,
  IssueTrackerWriteRequest,
  TrackerPlatform,
  TrackerIssueLocation,
  TrackerRemote,
} from '../issue-tracker.js'
export {
  createTrackerTokenResolver,
} from '../credential-resolver.js'
export type {
  CredentialCommandResult,
  CredentialCommandRunner,
  TrackerCredential,
  TrackerTokenResolver,
  TrackerTokenResolverOptions,
} from '../credential-resolver.js'
export {
  formatExternalReference,
  normalizeTicketExternalReference,
  parseExternalReferenceLine,
  upsertExternalReference,
} from '../task-tickets.js'
export type { TicketExternalReference } from '../task-tickets.js'
export { TASK_PACKET_TOOL_NAME } from '../task-packet-tools.js'
export { parseTaskPacketMarkdown } from '../task-packet-operations.js'
export type { ParsedTaskPacket } from '../task-packet-operations.js'
export {
  WorkerSessionRecordError,
  readWorkerSessionEvidence,
} from '../worker-session-record.js'
export type {
  WorkerSessionEvidence,
  WorkerSessionRecordErrorCode,
} from '../worker-session-record.js'
export {
  TaskIntegrationError,
  createTaskIntegrationOperations,
} from '../task-integration-operations.js'
export type {
  TaskIntegrationCleanupResult,
  TaskIntegrationErrorCode,
  TaskIntegrationInput,
  TaskIntegrationOperations,
  TaskIntegrationRepoResult,
  TaskIntegrationResult,
} from '../task-integration-operations.js'
export {
  INTEGRATION_QUEUE_TERMINAL_STATUSES,
  IntegrationQueue,
  IntegrationQueueStore,
  integrationQueueStatePath,
  isIntegrationQueueTerminal,
} from '../integration-queue.js'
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
} from '../integration-queue.js'
export {
  checkTaskRepoGates,
  isPathInScope,
  mergeTaskBranch,
  outOfScopePaths,
  preflightTaskRepoMerge,
  requirementChangeSinceBaseline,
  taskBranchMergeState,
  verifyReportCommits,
} from '../task-integration.js'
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
} from '../task-integration.js'
export { WORKER_TOOL_NAME } from '../worker-tools.js'
export {
  WORKER_REPORT_FIELDS,
  WORKER_REPORT_OPTIONAL_FIELDS,
  validateWorkerReport,
} from '../worker-report.js'
export type { WorkerReport } from '../worker-report.js'
export {
  createWorkerOperations,
} from '../worker-operations.js'
export type {
  WorkerDispatchInput,
  WorkerDispatchOutcome,
  WorkerDispatchResult,
  WorkerOperations,
} from '../worker-operations.js'
export { GlobalWorkerCapacityLimiter } from '../worker-capacity.js'
export type {
  GlobalWorkerCapacity,
  WorkerCapacityAcquireOptions,
  WorkerCapacitySlot,
  WorkerCapacityWait,
} from '../worker-capacity.js'
export {
  CHECK_CANDIDATE_THRESHOLD,
  REPAIR_REQUEST_KINDS,
  REPAIR_REQUEST_RISKS,
  REPAIR_REQUEST_SETTLED_STATUSES,
  REPAIR_REQUEST_STATUSES,
  RepairRequestError,
  RepairRequestStore,
  checkCandidates,
  convertRepairRequest,
  normalizeRepairRequestKind,
  normalizeRepairRequestRisk,
  openMajorRepairRequests,
  repairRequestKey,
  repairRequestStatePath,
  requestRepair,
  settleRepairRequest,
} from '../repair-requests.js'
export type {
  CheckCandidate,
  CheckCandidateOptions,
  CheckCandidateSource,
  ConvertRepairRequestInput,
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
} from '../repair-requests.js'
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
  settleRepairRequestFromPanel,
  settleWorkspaceRepairRequest,
} from '../repair-command.js'
export type {
  BuildRepairReportInput,
  ReadRepairReportInput,
  RepairReport,
  RepairReportDeps,
  RepairReportOpenRequest,
  RepairReportPendingInput,
  RepairReportPendingRow,
  RepairReportSettledExample,
  SettleRepairRequestFromPanelInput,
  SettleWorkspaceRepairRequestInput,
  WorkspaceRepairAction,
  WorkspaceRepairDeps,
} from '../repair-command.js'
export {
  TASK_PACKET_REPORT_FIELDS,
  TaskPacketError,
  createTaskPacketOperations,
} from '../task-packet-operations.js'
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
} from '../task-packet-operations.js'

/** Operations the task domain publishes for the later domains. */
export interface TasksRegistration {
  readonly taskOperations: TaskOperations
  readonly planningWakeup: PlanningWakeup
  readonly worktreeOperations: TaskWorktreeOperations
  readonly taskIntegrationOperations: TaskIntegrationOperations
  readonly taskPacketOperations: TaskPacketOperations
  readonly workerOperations: WorkerOperations
  readonly workerPolicies: WorkerPolicyRegistry
  readonly repositoryRemovalOperations: RepositoryRemovalOperations
  /**
   * The panel's approve / reject command: the same settle write (and reverse
   * notification) as the `superagent_repair` `settle` action, acting as the
   * request's owning Workspace Domain Lead.
   */
  readonly settleRepairRequestFromPanel: (input: SettleRepairRequestFromPanelInput) => Promise<RepairRequest>
}

/**
 * Create and register the task domain.
 * @param ctx - real DSH Host context.
 * @param shared - cross-domain dependencies built by `index.ts`.
 */
export function registerTasks(ctx: Context, shared: RegisterShared): void {
  const { workspaceOperations } = requireWorkspaceRegistration(shared)
  const repairRequestStore = shared.repairRequestStore

  // The event-driven wake-up needs `TaskOperations.needYou`, which is created
  // below; the holder keeps that one dependency late-bound without a cycle.
  const taskOperationsRef: { current?: TaskOperations } = {}
  const planningWakeup = createPlanningWakeup({
    workspaces: workspaceOperations,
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
    // Real-state re-reads used to drop entries that already terminated between
    // the need_you scan and the delivery: the ticket file, never the scan row.
    live: {
      async ticket(input) {
        const tasks = taskOperationsRef.current
        if (tasks === undefined) {
          throw new Error('superagent-workbench: the planning wake-up ran before TaskOperations were created')
        }
        let result
        try {
          result = await tasks.read({
            agent: input.agent,
            workspace: input.workspace,
            feature: input.feature,
            task: input.task,
          })
        } catch (error) {
          // A ticket that no longer resolves is gone, not unreadable: the wake
          // must drop it instead of failing open on a deleted / renamed ticket.
          if (error instanceof TaskOperationError
            && (error.code === 'task-not-found'
              || error.code === 'feature-not-found'
              || error.code === 'task-id-ambiguous'
              || error.code === 'invalid-task-id')) {
            return undefined
          }
          throw error
        }
        return {
          execution: result.task.execution,
          ...(result.task.waitsFor === undefined ? {} : { waitsFor: result.task.waitsFor }),
          stage: result.task.stage,
        }
      },
      async run(input) {
        // Read the run state again instead of trusting the scanned derived row.
        const state = await shared.runStore.read()
        const record = state.runs[workspaceRunStateKey(input.workspace, input.feature)]
        if (record === undefined) return undefined
        return {
          status: record.status,
          ...(record.stopReason === undefined ? {} : { stopReason: record.stopReason }),
        }
      },
    },
    runtime: {
      agent: sessionId => ctx.agents.get(SessionId(sessionId)),
      // Non-user Host notification card through the ordinary Agent inbox:
      // resolveAgent resumes a cold Domain Lead and followup keeps queue
      // semantics (the current turn is never steered).
      deliver: createAgentSessionNotificationDeliverer({
        resolveAgent: sessionId => ctx.sessionController.resolveAgent(sessionId),
      }),
      warn: (message, detail) => ctx.logger.warn(message, detail),
    },
  })
  const taskOperations = createTaskOperations(ctx, workspaceOperations, planningWakeup, {
    repairs: repairRequestStore,
  })
  taskOperationsRef.current = taskOperations

  // The repair report is the Domain Lead's own read path: a human asking
  // in prose reads the same ledger and pending list as the human-only
  // /workspace-repair command, through one shared read function. The same tool
  // exposes the only settle write path, bound to the Workspace Domain Lead.
  const repairToolDeps = registerWorkspaceRepairTools(ctx, {
    tasks: taskOperations,
    repairRequests: repairRequestStore,
    workspace: workspaceOperations,
  })
  // One-shot inventory on boot: rebuild the in-process snapshot and re-deliver
  // whatever the Host could not deliver while it was down. No periodic tick.
  ctx.effect(() => {
    void planningWakeup.scan().catch((error: unknown) => {
      ctx.logger.warn('superagent: the planning wake-up startup inventory failed: %o', error)
    })
    return () => planningWakeup.stop()
  }, 'superagent: Domain Lead wake-up')
  registerWorkspaceRepairSkill(ctx)

  const git = shared.git
  const worktreeOperations = createTaskWorktreeOperations({
    workspace: workspaceOperations,
    tasks: taskOperations,
    git,
  })
  // One shared guard for the panel command and the Agent tool: development,
  // contract, and reference repositories are all removed through this path.
  const repositoryRemovalOperations = createRepositoryRemovalOperations({
    workspace: workspaceOperations,
    tasks: taskOperations,
    runs: shared.runStore,
    git,
  })
  registerRepositoryTools(ctx, repositoryRemovalOperations)
  const taskIntegrationOperations = createTaskIntegrationOperations(ctx, {
    workspace: workspaceOperations,
    tasks: taskOperations,
    worktrees: worktreeOperations,
    git,
    verify: shared.config.verify,
    outputTailLines: shared.config.run.outputTailLines,
    heartbeatIntervalMs: shared.config.run.heartbeatIntervalMs,
    heartbeatTimeoutMs: shared.config.run.heartbeatTimeoutMs,
  })
  const externalIssueOperations = createExternalIssueOperations(ctx, {
    workspace: workspaceOperations,
    tasks: taskOperations,
    git,
  })
  const externalIssueImportOperations = createExternalIssueImportOperations(ctx, {
    workspace: workspaceOperations,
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
  // Push / pull request / merge-into-own-feature-branch capability. The trunk
  // boundary is enforced inside the operations (trunk-guard.ts), not here.
  const branchOperations = createBranchOperations(ctx, {
    workspace: workspaceOperations,
    git,
  })
  registerBranchTools(ctx, branchOperations)
  const taskPacketOperations = createTaskPacketOperations({
    workspace: workspaceOperations,
    tasks: taskOperations,
    worktrees: worktreeOperations,
    git,
  })
  registerTaskPacketTools(ctx, taskPacketOperations)

  const workerPolicies = createWorkerPolicyRegistry(ctx, workspaceOperations)
  const globalWorkerCapacity = new GlobalWorkerCapacityLimiter(shared.config.worker.globalMaxConcurrent)
  const workerOperations = createWorkerOperations(ctx, {
    tasks: taskOperations,
    taskPackets: taskPacketOperations,
    policies: workerPolicies,
    capacity: globalWorkerCapacity,
  })
  registerWorkerTools(ctx, workerOperations)

  shared.tasks = {
    taskOperations,
    planningWakeup,
    worktreeOperations,
    taskIntegrationOperations,
    taskPacketOperations,
    workerOperations,
    workerPolicies,
    repositoryRemovalOperations,
    // The panel's approve / reject reuses the settle deps with the shared
    // reverse notifier already wired, so both settle entries behave the same.
    settleRepairRequestFromPanel: input => settleRepairRequestFromPanel(repairToolDeps, input),
  }
}
