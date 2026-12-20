/**
 * Feature lease, Worker capacity and run heartbeat.
 *
 * Responsibility: acquiring/reclaiming the feature-level run lease (with the
 * same stale-lease refusal text), computing the Worker capacity of a run from
 * the configured cap, the Host-wide Worker limiter and the separately counted
 * DSH subagent occupants (orchestrators, Workers, other subagents), and the
 * periodic timer that refreshes both the durable lease heartbeat and the run
 * record heartbeat while the loop is live.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceRunStore } from '../workspace-run.js'
import type {
  WorkspaceRunActivity,
  WorkspaceRunActivityLease,
} from '../workspace-run-activity.js'
import { orchestratorScopes } from '../orchestrator.js'
import { hostWorkerCapacity } from '../worker-capacity.js'
import type { GlobalWorkerCapacity } from '../worker-capacity.js'
import { WorkspaceRunError } from './contracts.js'

/**
 * Acquire the feature-level run lease or throw the existing refusal.
 * @param activity - shared run/recovery activity lease.
 * @param root - canonical Workspace root.
 * @param feature - selected feature directory.
 * @param sessionId - Session that will hold the run.
 */
export async function acquireRunLease(
  activity: WorkspaceRunActivity,
  root: string,
  feature: string,
  sessionId: string,
): Promise<WorkspaceRunActivityLease> {
  // Ownership starts with the feature lease: the orchestrator Session (or,
  // on the legacy direct path, the Domain Lead) is the holder. A stale
  // lease left by a dead holder or an expired heartbeat is reclaimed with
  // its reason. A legacy {root} record is still read: a valid one blocks
  // every feature, a stale one is reclaimed.
  const lease: WorkspaceRunActivityLease | undefined = await activity.tryAcquire(root, 'run', sessionId, feature)
  if (lease === undefined) {
    const snapshot = await activity.snapshot(root, feature)
    const active = snapshot?.kind ?? activity.activeKind(root, feature)
    const holder = snapshot === undefined
      ? ''
      : ` It is held by Session ${snapshot.holder} (${snapshot.kind}); `
        + `heartbeat ${snapshot.heartbeatAt} is ${Number.isFinite(snapshot.heartbeatAgeMs) ? `${snapshot.heartbeatAgeMs}ms` : 'an unreadable age'} old `
        + `and the holder is ${snapshot.holderActive ? 'live' : 'not live'}.`
    throw new WorkspaceRunError(
      active === 'recovery' ? 'workspace-busy' : 'run-in-progress',
      active === 'recovery'
        ? `A recovery pass is active for feature ${feature} of this Workspace; wait for it to finish before starting a run.${holder}`
        : `A run loop is already active for feature ${feature} of this Workspace.${holder}`,
      {
        active,
        ...(snapshot === undefined
          ? {}
          : {
              holder: snapshot.holder,
              heartbeatAt: snapshot.heartbeatAt,
              heartbeatAgeMs: snapshot.heartbeatAgeMs,
              holderActive: snapshot.holderActive,
            }),
      },
    )
  }
  return lease
}

/**
 * Count the live orchestrator Sessions that occupy a DSH subagent slot in the
 * same tree as the calling Agent.
 *
 * Orchestrator identity is durable in `orchestratorScopes` (a restored Session
 * is re-registered from its run grant); only a Session that is live in
 * `ctx.agents` still holds a subagent slot. The tree root is never counted:
 * it is an ordinary Session and is excluded from `capacityOf().running` too.
 * Scoping by the shared tree root keeps orchestrators of another tree out of
 * this tree's accounting.
 */
function countActiveOrchestrators(ctx: Context, agent: Agent): number {
  let rootId: string | undefined
  try {
    rootId = String(ctx.subagents.rootOf(agent).id)
  } catch {
    rootId = undefined
  }
  const selfId = String(agent.id)
  let count = 0
  for (const scope of orchestratorScopes.list()) {
    const candidate = scope.sessionId === selfId
      ? agent
      : ctx.agents.get(SessionId(scope.sessionId))
    if (candidate === undefined) continue
    try {
      const candidateRoot = ctx.subagents.rootOf(candidate)
      // The tree root is a normal Session, not an orchestrator, and DSH does
      // not count it as an occupied slot.
      if (String(candidateRoot.id) === String(candidate.id)) continue
      if (rootId !== undefined && String(candidateRoot.id) !== rootId) continue
    } catch {
      continue
    }
    count += 1
  }
  return count
}

/**
 * The number of Worker slots this run may use.
 *
 * The three currently occupied categories are counted separately instead of
 * deducting DSH's `limit - running` from the Worker budget (its `running`
 * includes orchestrators and other subagents):
 *
 * - `activeWorkers` comes from the Host-wide Worker limiter
 *   (`GlobalWorkerCapacity.active`), so it excludes orchestrators.
 * - `activeOrchestrators` counts the live orchestrator Sessions in the
 *   caller's DSH subagent tree.
 * - `otherSubagents` is what remains of `capacityOf(agent).running` after
 *   subtracting those two (auxiliary reviewers and any other child).
 *
 * `worker.globalMaxConcurrent - activeWorkers` bounds the Host-wide Worker
 * pool, and `maxActiveSubagents - activeWorkers - activeOrchestrators -
 * otherSubagents` bounds what the shared DSH subagent pool has left for this
 * tree's Workers. A failed DSH capacity read falls back to the configured
 * Worker caps only.
 *
 * @param ctx - Host context carrying the DSH subagent service.
 * @param configured - `worker.maxConcurrent` for one run.
 * @param agent - the Agent starting the run.
 * @param workerCapacity - Host-wide Worker limiter snapshot; defaults to the
 *   limiter published by `hostWorkerCapacity()`.
 * @returns the non-negative Worker slots this run may use.
 */
export function resolveRunCapacity(
  ctx: Context,
  configured: number,
  agent: Agent,
  workerCapacity: Pick<GlobalWorkerCapacity, 'active' | 'limit'> | undefined = hostWorkerCapacity(),
): number {
  let maxActiveSubagents = Number.POSITIVE_INFINITY
  let activeSubagents = 0
  try {
    const capacity = ctx.subagents.capacityOf(agent)
    maxActiveSubagents = capacity.limit
    activeSubagents = capacity.running
  } catch (error) {
    ctx.logger.warn('superagent: reading DSH subagent capacity failed: %o', error)
  }
  const activeWorkers = workerCapacity?.active ?? 0
  const globalMaxConcurrent = workerCapacity?.limit ?? Number.POSITIVE_INFINITY
  const activeOrchestrators = countActiveOrchestrators(ctx, agent)
  const otherSubagents = Math.max(0, activeSubagents - activeWorkers - activeOrchestrators)
  return Math.max(0, Math.min(
    configured,
    Math.max(0, globalMaxConcurrent - activeWorkers),
    Math.max(0, maxActiveSubagents - activeWorkers - activeOrchestrators - otherSubagents),
  ))
}

/**
 * Start the live-run heartbeat timer. The timer is independent of loop
 * progress so a long Worker wait does not let the lease go stale, and the
 * caller clears it in its finally block on every exit path.
 */
export function startRunHeartbeat(args: {
  ctx: Context
  store: WorkspaceRunStore
  lease: WorkspaceRunActivityLease
  key: string
  runGrantId: string
  intervalMs: number
}): ReturnType<typeof setInterval> {
  const { ctx, store, lease, key, runGrantId, intervalMs } = args
  const heartbeat = async (): Promise<void> => {
    const at = await lease.heartbeat()
    if (at === undefined) return
    await store.run(async (state) => {
      const record = state.runs[key]
      if (record === undefined || record.grantId !== runGrantId || record.status !== 'running') return
      record.heartbeatAt = at
      record.heartbeatCount = (record.heartbeatCount ?? 0) + 1
    })
  }
  const timer = setInterval(() => {
    void heartbeat().catch((error) => {
      ctx.logger.warn('superagent: writing the run heartbeat failed: %o', error)
    })
  }, intervalMs)
  timer.unref?.()
  return timer
}
