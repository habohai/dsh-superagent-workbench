/**
 * Role-specific read-only workbench views for the orchestrator and Worker
 * Sessions.
 *
 * Both views are built from the same durable records the role decision used
 * (`run-grants.json` and `runs.json`) plus the read-only, explicitly addressed
 * ticket listing (`TaskOperations.listForProjection`). The orchestrator sees
 * only its own run's feature / run status / ticket progress; a Worker sees
 * only its own ticket. Neither view reads the authority record, another
 * Workspace's feature or another Session's tickets, and nothing is written.
 */

import type { TaskOperations } from './task-operations.js'
import type { TaskView } from './task-operations.js'
import type {
  WorkspacePanelRoleView,
  WorkspacePanelRunView,
  WorkspacePanelTicketRow,
  WorkspacePanelTicketView,
} from './panel-read-contract.js'
import type { PanelSessionRoleContext } from './panel-session-role.js'

/** Ticket listing the role views need (the explicit-workspace read-only path). */
type RoleViewTasks = Pick<TaskOperations, 'listForProjection'>

function ticketRowOf(task: TaskView): WorkspacePanelTicketRow {
  return {
    id: task.id,
    feature: task.feature,
    number: task.number,
    title: task.title,
    execution: task.execution,
    stage: task.stage,
  }
}

function signalOption(signal: AbortSignal | undefined): { signal?: AbortSignal } {
  return signal === undefined ? {} : { signal }
}

/**
 * Build the read-only run view of one orchestrator Session: the grant's own
 * feature, the durable run record's status (or the grant's status before any
 * run record exists), and the tickets of that one feature.
 * @param tasks - explicit-workspace read-only ticket listing.
 * @param context - the resolved role context carrying the grant / run.
 * @param signal - abort signal of the read request.
 * @returns the role view, or undefined for any other role.
 */
export async function buildWorkspacePanelRoleView(
  tasks: RoleViewTasks,
  context: PanelSessionRoleContext,
  signal?: AbortSignal,
): Promise<WorkspacePanelRoleView | undefined> {
  if (context.role === 'orchestrator' && context.orchestrator !== undefined) {
    const { grant, run } = context.orchestrator
    let tickets: WorkspacePanelTicketRow[] = []
    try {
      const listed = await tasks.listForProjection({
        workspace: grant.workspace,
        feature: grant.feature,
        ...signalOption(signal),
      })
      tickets = listed.tasks.map(ticketRowOf)
    } catch (error) {
      if (signal?.aborted === true) throw error
      // A feature directory removed after the run was recorded must not hide
      // the run status itself: the view degrades to the status without rows.
    }
    const view: WorkspacePanelRunView = {
      kind: 'orchestrator',
      feature: grant.feature,
      runStatus: run?.status ?? grant.status,
      progress: {
        total: tickets.length,
        done: tickets.filter(ticket => ticket.execution === 'done').length,
      },
      tickets,
      ...(run?.stopReason === undefined ? {} : { stopReason: run.stopReason }),
      ...(run?.waitReason === undefined ? {} : { waitReason: run.waitReason }),
    }
    return view
  }

  if (context.role === 'worker' && context.worker !== undefined) {
    const { run, taskId, task } = context.worker
    let ticket: WorkspacePanelTicketRow | undefined
    try {
      const listed = await tasks.listForProjection({
        workspace: run.workspace,
        feature: run.feature,
        ...signalOption(signal),
      })
      ticket = listed.tasks
        .filter(candidate => candidate.id === taskId || candidate.number === taskId)
        .map(ticketRowOf)[0]
    } catch (error) {
      if (signal?.aborted === true) throw error
      // The run task record still names the ticket and its execution state.
    }
    if (ticket === undefined) {
      const feature = run.feature
      const qualified = taskId.includes('/') ? taskId : `${feature}/${taskId}`
      const number = qualified.slice(qualified.lastIndexOf('/') + 1)
      ticket = {
        id: qualified,
        feature,
        number,
        title: qualified,
        execution: task.execution ?? 'unknown',
        stage: 'unknown',
      }
    }
    const view: WorkspacePanelTicketView = { kind: 'worker', ticket }
    return view
  }

  return undefined
}
