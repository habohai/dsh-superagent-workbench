/**
 * Public facade for the run orchestration operation domain.
 *
 * The implementation is split by responsibility under `src/workspace-run/`:
 * `contracts.ts` (public contracts/runtime types), `plan.ts` (feature/plan
 * helpers), `grant-authority.ts` (root/grant authorization),
 * `lease-capacity.ts` (lease, capacity, heartbeat), `run-control.ts` (stop and
 * ownership checks), `run-state.ts` (per-invocation state and persistence),
 * `worker-dispatch.ts` (Task Packet validation and Worker dispatch),
 * `integration-queue.ts` (queue consumption and result application),
 * `run-lifecycle.ts` (run state machine/finalize), `orchestrator.ts` (grant,
 * status, stop, delegate and report handling) and `operations.ts` (assembly).
 *
 * This module keeps every existing public export and the exact
 * `createWorkspaceRunOperations` signature, so no caller import path changes.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { BatchStore } from './batch-authorization.js'
import type { VerificationTiming } from './config.js'
import type { ContextOperations } from './context-operations.js'
import type { GitRunner } from './git-runner.js'
import type { FinalReviewStore } from './final-review.js'
import type { RepairRequestStore } from './repair-requests.js'
import type { RunGrantStore } from './run-grant.js'
import type { TaskIntegrationOperations } from './task-integration-operations.js'
import type { TaskOperations } from './task-operations.js'
import type { TaskPacketOperations } from './task-packet-operations.js'
import type { TaskWorktreeOperations } from './task-worktree-operations.js'
import type { WorkerOperations } from './worker-operations.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import type { WorkspaceRunActivity } from './workspace-run-activity.js'
import type { WorkspaceRunStore } from './workspace-run.js'
import type { WorkspaceRunOperations } from './workspace-run/contracts.js'
import { createWorkspaceRunOperationsImpl } from './workspace-run/operations.js'

export { WorkspaceRunError } from './workspace-run/contracts.js'
export type {
  WorkspaceRunDelegateInput,
  WorkspaceRunDelegateResult,
  WorkspaceRunErrorCode,
  WorkspaceRunGrantIssueInput,
  WorkspaceRunGrantIssueResult,
  WorkspaceRunOperations,
  WorkspaceRunResult,
  WorkspaceRunStartInput,
  WorkspaceRunStatusInput,
  WorkspaceRunStatusResult,
  WorkspaceRunStopInput,
  WorkspaceRunStopMode,
  WorkspaceRunStopResult,
  WorkspaceRunTaskPlan,
  WorkspaceRunTaskRepair,
  WorkspaceRunTaskResult,
  WorkspaceRunTaskSummary,
} from './workspace-run/contracts.js'
export { resolveFeature as resolveWorkspaceFeature } from './workspace-run/plan.js'

export function createWorkspaceRunOperations(
  ctx: Context,
  deps: {
    workspace: WorkspaceOperations
    tasks: TaskOperations
    worktrees: TaskWorktreeOperations
    taskPackets: TaskPacketOperations
    workers: WorkerOperations
    integration: TaskIntegrationOperations
    context: ContextOperations
    maxConcurrent: number
    store?: WorkspaceRunStore
    grants?: RunGrantStore
    activity?: WorkspaceRunActivity
    /** Heartbeat cadence while a run is live; falls back to the Config default. */
    heartbeatIntervalMs?: number
    /** Age after which a lease heartbeat is stale; falls back to the Config default. */
    heartbeatTimeoutMs?: number
    /** Configured post-integration verification timing; omitted means `each`. */
    verifyTiming?: VerificationTiming
    /** Plugin-owned overall-review state read by the completion hard check. */
    reviews?: FinalReviewStore
    /**
     * Repair-request ledger the run loop writes its own structured observation
     * to (a stalled integration queue request). Omitted means the plugin store.
     */
    repairRequests?: RepairRequestStore
    /** Shared batch store, annotated with each Host-parsed orchestrator report. */
    batches?: BatchStore
    /** Shared local Git runner used for contract-tag existence checks before a run starts. */
    git?: GitRunner
  },
): WorkspaceRunOperations {
  return createWorkspaceRunOperationsImpl(ctx, deps)
}
