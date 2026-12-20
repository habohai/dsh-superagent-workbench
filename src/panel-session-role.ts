/**
 * Resolve one Session's panel role from the Host's durable records.
 *
 * The Portfolio Controller is the exact Session id recorded in
 * `portfolio-controller.json`; a Domain Lead is the Session named by a
 * Workspace record's `planningSessionId`; every other Session has no panel
 * authority or requirement scope. This reads only the existing records: the
 * authority store is never touched for the role decision, and nothing is
 * written.
 */

import type { WorkspacePanelSessionRole } from './panel-read-contract.js'
import { isPortfolioControllerSession } from './portfolio-controller.js'

/** The narrow Workspace facts the role decision needs. */
export interface PanelSessionWorkspace {
  readonly planningSessionId?: string
}

/**
 * Resolve the role of one Session for the panel's scoped reads.
 * @param sessionId - the Session the panel read belongs to.
 * @param workspaces - the known Workspace summaries (their `planningSessionId`).
 * @returns `controller`, `domain-lead`, or `other`.
 */
export async function resolveWorkspacePanelSessionRole(
  sessionId: string,
  workspaces: readonly PanelSessionWorkspace[],
): Promise<WorkspacePanelSessionRole> {
  if (typeof sessionId !== 'string' || sessionId === '') return 'other'
  // The durable controller record wins when a Workspace record happens to
  // name the same Session: the controller is never Workspace-bound.
  if (await isPortfolioControllerSession(sessionId)) return 'controller'
  if (workspaces.some(workspace => workspace.planningSessionId === sessionId)) return 'domain-lead'
  return 'other'
}
