/**
 * Assembly of one run operations instance.
 *
 * Responsibility: resolve the optional stores/timing defaults exactly once,
 * construct the shared runtime (including the per-operations active-run map),
 * and compose the grant-authority, run-lifecycle and orchestrator domains.
 * This is the only place the domain modules are wired together.
 */

import type { Context } from '@deepseek-ai/cordis'
import { FinalReviewStore } from '../final-review.js'
import { createGitRunner } from '../git-runner.js'
import { RunGrantStore } from '../run-grant.js'
import {
  DEFAULT_WORKSPACE_RUN_HEARTBEAT_INTERVAL_MS,
  DEFAULT_WORKSPACE_RUN_HEARTBEAT_TIMEOUT_MS,
  WorkspaceRunActivity,
} from '../workspace-run-activity.js'
import { WorkspaceRunStore } from '../workspace-run.js'
import { RepairRequestStore } from '../repair-requests.js'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {
  ActiveRunControl,
  WorkspaceRunDeps,
  WorkspaceRunOperations,
  WorkspaceRunRuntime,
} from './contracts.js'
import { createGrantAuthority } from './grant-authority.js'
import { createRunLifecycle } from './run-lifecycle.js'
import { createOrchestratorOperations } from './orchestrator.js'

/**
 * Create the Host-bound run operation surface.
 * @param ctx - real Host context with session query and subagent capacity.
 * @param deps - shared Workspace, Task, Worker, integration, and Context operations.
 * @returns run operations for the bound Domain Lead.
 */
export function createWorkspaceRunOperationsImpl(
  ctx: Context,
  deps: WorkspaceRunDeps,
): WorkspaceRunOperations {
  const { workspace, tasks, taskPackets, workers, integration, context } = deps
  const batches = deps.batches
  const verifyTiming = deps.verifyTiming ?? 'each'
  const git = deps.git ?? createGitRunner({ timeoutMs: 120_000, concurrency: 4 })
  const store = deps.store ?? new WorkspaceRunStore()
  const reviews = deps.reviews ?? new FinalReviewStore()
  const repairRequests = deps.repairRequests ?? new RepairRequestStore()
  const grants = deps.grants ?? new RunGrantStore()
  const activity = deps.activity ?? new WorkspaceRunActivity({
    heartbeatTimeoutMs: deps.heartbeatTimeoutMs ?? DEFAULT_WORKSPACE_RUN_HEARTBEAT_TIMEOUT_MS,
    isHolderActive: holder => ctx.agents.get(SessionId(holder)) !== undefined,
  })
  const heartbeatIntervalMs = deps.heartbeatIntervalMs
    ?? DEFAULT_WORKSPACE_RUN_HEARTBEAT_INTERVAL_MS
  /** One control block per Workspace feature while its run loop is active. */
  const activeRuns = new Map<string, ActiveRunControl>()
  /** Run keys whose start call currently blocks in waiting-integration. */
  const blockedIntegrationWaits = new Set<string>()
  const rt: WorkspaceRunRuntime = {
    ctx,
    workspace,
    tasks,
    worktrees: deps.worktrees,
    taskPackets,
    workers,
    integration,
    context,
    maxConcurrent: deps.maxConcurrent,
    store,
    grants,
    activity,
    heartbeatIntervalMs,
    verifyTiming,
    reviews,
    repairRequests,
    batches,
    git,
    activeRuns,
    blockedIntegrationWaits,
  }
  const authority = createGrantAuthority(rt)
  const lifecycle = createRunLifecycle(rt, authority)
  return createOrchestratorOperations(rt, authority, lifecycle)
}
