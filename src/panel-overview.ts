/**
 * Role-scoped `overview` read shared by the read route and the
 * `superagent-workspace` command fallback.
 *
 * One overview answers only what the Session's durable role may see:
 *
 *  - controller: every Workspace (cross-Workspace scheduling) plus the role;
 *  - domain-lead: only its own Workspace record(s) and that Workspace's init
 *    status (never another Workspace);
 *  - orchestrator: the read-only view of its own run (feature / run status /
 *    ticket progress) and no Workspace list;
 *  - worker: the read-only view of its own ticket and no Workspace list;
 *  - other: the role marker alone.
 *
 * Every read is read-only: the overview never writes a record, creates an
 * Agent or touches the run-authority store.
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { InitOperations } from './init-operations.js'
import type { InitStatusResult } from './init-contract.js'
import type { WorkspacePanelRoleView, WorkspacePanelSessionRole } from './panel-read-contract.js'
import type { TaskOperations } from './task-operations.js'
import { buildWorkspacePanelRoleView } from './panel-role-view.js'
import { resolveWorkspacePanelSessionRoleContext } from './panel-session-role.js'
import type { WorkspaceOperations, WorkspaceSummary } from './workspace-operations.js'

/** Input of one role-scoped overview read. */
export interface PanelOverviewInput {
  /** The live Agent of the requesting Session (admission already resolved it). */
  agent: Agent
  /** Requesting Session id; the Host resolves the role from durable records. */
  sessionId: string
  operations: Pick<WorkspaceOperations, 'list'>
  initOperations: Pick<InitOperations, 'status'>
  taskOperations: Pick<TaskOperations, 'listForProjection'>
  signal?: AbortSignal
}

/** The overview payload the Client validates. */
export interface PanelOverviewResult {
  role: WorkspacePanelSessionRole
  workspaces: WorkspaceSummary[]
  init: InitStatusResult
  /** Present only for an orchestrator / Worker role. */
  view?: WorkspacePanelRoleView
}

/**
 * Read the role-scoped overview for one Session.
 * @param input - the acting Agent, its Session id and the shared read-only operations.
 * @returns the overview payload this role may receive.
 */
export async function readWorkspacePanelOverview(input: PanelOverviewInput): Promise<PanelOverviewResult> {
  const listing = await input.operations.list()
  const context = await resolveWorkspacePanelSessionRoleContext(input.sessionId, listing.workspaces)
  const role = context.role
  const signal = input.signal === undefined ? {} : { signal: input.signal }

  if (role === 'controller') {
    return {
      role,
      workspaces: listing.workspaces,
      init: await input.initOperations.status({ agent: input.agent, ...signal }),
    }
  }
  if (role === 'domain-lead') {
    return {
      role,
      // Never another Workspace: a Domain Lead sees only the cards it owns.
      workspaces: listing.workspaces.filter(workspace => workspace.planningSessionId === input.sessionId),
      init: await input.initOperations.status({ agent: input.agent, ...signal }),
    }
  }
  if (role === 'orchestrator' || role === 'worker') {
    const view = await buildWorkspacePanelRoleView(input.taskOperations, context, input.signal)
    return {
      role,
      workspaces: [],
      init: { found: false },
      ...(view === undefined ? {} : { view }),
    }
  }
  return { role: 'other', workspaces: [], init: { found: false } }
}
