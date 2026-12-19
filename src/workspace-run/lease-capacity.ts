/**
 * Feature lease, Worker capacity and run heartbeat.
 *
 * Responsibility: acquiring/reclaiming the feature-level run lease (with the
 * same stale-lease refusal text), reading the configured + DSH subagent
 * capacity for a run, and the periodic timer that refreshes both the durable
 * lease heartbeat and the run record heartbeat while the loop is live.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { WorkspaceRunStore } from '../workspace-run.js'
import type {
  WorkspaceRunActivity,
  WorkspaceRunActivityLease,
} from '../workspace-run-activity.js'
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
  // on the legacy direct path, the planning Session) is the holder. A stale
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
        ? `A recovery pass is active for feature ${feature} of this Workspace; wait for it to finish before starting /workspace-run.${holder}`
        : `A /workspace-run loop is already active for feature ${feature} of this Workspace.${holder}`,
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
 * The number of Worker slots this run may use: the configured feature cap,
 * the Host subagent limit and the currently free subagent capacity.
 */
export function resolveRunCapacity(ctx: Context, configured: number, agent: Agent): number {
  let capacityLimit = configured
  let capacityRunning = 0
  try {
    const capacity = ctx.subagents.capacityOf(agent)
    capacityLimit = capacity.limit
    capacityRunning = capacity.running
  } catch (error) {
    ctx.logger.warn('superagent: reading DSH subagent capacity failed: %o', error)
  }
  return Math.max(0, Math.min(
    configured,
    capacityLimit,
    Math.max(0, capacityLimit - capacityRunning),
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
