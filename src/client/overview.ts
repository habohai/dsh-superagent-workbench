/**
 * Shared panel overview reads.
 *
 * The auto-open check and the panel mount need the same Workspace list and
 * bound initialization status. One store per Client activation shares the
 * in-flight read and the current Session's result, so a mount produces one
 * Host read (remote route or fallback command) rather than one per consumer.
 */

import { readWorkspaceOverview } from './api.js'
import type { WorkspaceOverviewResult, WorkspaceRequest } from './api.js'

/** Run one panel request against the Host. */
export type WorkspaceCommandRunner = (
  sessionId: string | undefined,
  request: WorkspaceRequest,
) => Promise<unknown>

/** Client-side cache and de-duplicator for the panel's overview read. */
export interface WorkspaceOverviewStore {
  /**
   * Read or reuse the overview for one Session. `force` bypasses the cached
   * value and any in-flight read so a write can be reflected immediately.
   */
  load(sessionId: string, force?: boolean): Promise<WorkspaceOverviewResult>
  /** Drop the cached/in-flight result; defaults to the current Session. */
  invalidate(sessionId?: string): void
}

/**
 * Create one overview store for a Client activation.
 * @param run - the plugin's Host command runner.
 * @returns the shared store used by auto-open and the panel.
 */
export function createWorkspaceOverviewStore(run: WorkspaceCommandRunner): WorkspaceOverviewStore {
  let currentSession: string | undefined
  let cached: WorkspaceOverviewResult | undefined
  let pending: Promise<WorkspaceOverviewResult> | undefined
  let generation = 0

  return {
    load(sessionId, force = false) {
      if (sessionId !== currentSession) {
        currentSession = sessionId
        cached = undefined
        pending = undefined
        generation += 1
      }
      if (!force) {
        if (cached !== undefined) return Promise.resolve(cached)
        if (pending !== undefined) return pending
      }
      if (force) cached = undefined
      const mine = ++generation
      const request = (async () => {
        try {
          const value = readWorkspaceOverview(await run(sessionId, { action: 'overview' }))
          if (mine === generation && currentSession === sessionId) cached = value
          return value
        } finally {
          if (mine === generation && currentSession === sessionId) pending = undefined
        }
      })()
      pending = request
      return request
    },
    invalidate(sessionId) {
      if (sessionId !== undefined && sessionId !== currentSession) return
      generation += 1
      cached = undefined
      pending = undefined
    },
  }
}
