/**
 * Shared Host/Client contract for the panel's read-only HTTP channel.
 *
 * Keep this module free of Node-only imports and DSH runtime packages so the
 * browser bundle can build the same route request the Host validates. The
 * channel only carries the reads the panel needs; write actions and
 * `init-claim` stay on the existing session command. The Client reaches it
 * same-origin over HTTP(S) in Web or through the DSH Desktop `dsh-app`
 * protocol bridge for the `dsh-app://app` application origin.
 *
 * `repositories` is the Environment rows' own read-only action: it returns
 * the Workspace repository table plus local Git state and has no command
 * fallback (it never reuses the `superagent-workspace` command protocol).
 *
 * `activity` is the run activity section's read-only action: it returns one
 * entry per run related to the Session, carrying the shared `feature-state`
 * projection plus the ticket rows and the real suspension waits. It has no
 * command fallback either.
 *
 * `authority` is the role-scoped run-authority read: the recorded Portfolio
 * Controller Session receives the authority status plus all scope options,
 * a Domain Lead receives only its own Workspace's options plus a read-only
 * summary of the active run authority projected onto that Workspace, and
 * every other Session receives the role marker alone. It never falls back to
 * the `superagent-authority` status / options command, because that command
 * would add two command records to the Session timeline.
 */

/**
 * Role of a Session for the panel's workbench view, run-authority read and
 * requirement reads. Every role comes from the Host's durable records:
 * `controller` is the Portfolio Controller recorded in
 * `portfolio-controller.json`, `domain-lead` is the Session named by a
 * Workspace record's `planningSessionId`, `orchestrator` is a Session named by
 * a `run-grants.json` grant's `orchestrator`, `worker` is a Session named by a
 * `runs.json` run task's `lastWorker`, and `other` is everything else. The
 * precedence is controller, domain lead, orchestrator, worker, other, so the
 * controller record always wins.
 */
export type WorkspacePanelSessionRole = 'controller' | 'domain-lead' | 'orchestrator' | 'worker' | 'other'

/** Whether a value is one of the five panel Session roles. */
export function isWorkspacePanelSessionRole(value: unknown): value is WorkspacePanelSessionRole {
  return value === 'controller' || value === 'domain-lead' || value === 'orchestrator'
    || value === 'worker' || value === 'other'
}

/** One read-only ticket row of an orchestrator's run view or a Worker's own ticket view. */
export interface WorkspacePanelTicketRow {
  /** Ticket id `<feature>/<number>`, the same id the Task views use. */
  id: string
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** Ticket number as written in the ticket file (such as `01`). */
  number: string
  title: string
  /** The ticket's recorded `**Execution:**` value. */
  execution: string
  /** Derived TaskView stage (`person` / `working` / `waiting` / `idle` / `ended`). */
  stage: string
}

/**
 * The read-only status a run orchestrator's workbench view shows: its own run
 * only (feature, run status, and that feature's ticket progress). It carries
 * no management control, no other Workspace and no authority record.
 */
export interface WorkspacePanelRunView {
  kind: 'orchestrator'
  feature: string
  /** Durable run record status, or the grant status when no run record exists yet. */
  runStatus: string
  stopReason?: string
  waitReason?: string
  /** Host-derived ticket counts (never derived by the Client). */
  progress: { total: number; done: number }
  tickets: WorkspacePanelTicketRow[]
}

/**
 * The read-only status a Worker's workbench view shows: its own ticket only
 * (feature/number and its execution status).
 */
export interface WorkspacePanelTicketView {
  kind: 'worker'
  ticket: WorkspacePanelTicketRow
}

/** Role-specific read-only workbench view returned by the `overview` read. */
export type WorkspacePanelRoleView = WorkspacePanelRunView | WorkspacePanelTicketView

/**
 * One Workspace's read-only run-authority summary for its Domain Lead.
 *
 * The Host projects the one durable run authority onto the Domain Lead's own
 * Workspace: whether the active authority is in scope for this Workspace and,
 * when it is, which of this Workspace's features it covers together with the
 * granter and time. It never carries another Workspace's features, the full
 * authority record or any write action.
 */
export interface WorkspacePanelAuthoritySummary {
  /**
   * Whether the active run authority covers this Workspace: its scope is
   * `all`, or a `selected` item names this Workspace root.
   */
  inScope: boolean
  /**
   * Feature directory names of this Workspace that the active authority
   * covers. Empty when `inScope` is false.
   */
  features: string[]
  /** Scope kind of the active authority. Absent when `inScope` is false. */
  scope?: 'all' | 'selected'
  /** Who granted the active authority. Absent when `inScope` is false. */
  grantedBy?: string
  /** When the active authority was granted. Absent when `inScope` is false. */
  grantedAt?: string
}

/** Prefix route the Host registers on the optional WebServer service. */
export const WORKSPACE_PANEL_READ_PATH = '/superagent-workbench/api/read'

/** Read actions the route accepts. */
export const WORKSPACE_PANEL_READ_ACTIONS = ['overview', 'init-status', 'need-you', 'repositories', 'activity', 'authority', 'state'] as const

/** One read the panel may make through the remote route. */
export type WorkspacePanelReadAction = typeof WORKSPACE_PANEL_READ_ACTIONS[number]

/** Read request fields mirrored from the existing panel command grammar. */
export interface WorkspacePanelReadRequest {
  action: WorkspacePanelReadAction
  /** Required for `init-status` only when targeting a Workspace other than the bound one. */
  path?: string
}

/** Query fields the Host route accepts, including the acting Session id. */
export interface WorkspacePanelReadQuery extends WorkspacePanelReadRequest {
  sessionId: string
}

/** Whether a value is one of the read-only actions this channel supports. */
export function isWorkspacePanelReadAction(value: unknown): value is WorkspacePanelReadAction {
  return typeof value === 'string'
    && (WORKSPACE_PANEL_READ_ACTIONS as readonly string[]).includes(value)
}

/**
 * Build the URL of one read for the browser Client.
 * @param origin - same-origin origin of the running Web/Desktop Host: an
 * HTTP(S) origin in Web, or `dsh-app://app` in DSH Desktop.
 * @param sessionId - Session the panel belongs to; the Host resolves the Agent.
 * @param request - read action and its optional explicit Workspace path.
 * @returns the absolute route URL with query parameters.
 */
export function workspacePanelReadUrl(
  origin: string,
  sessionId: string,
  request: WorkspacePanelReadRequest,
): string {
  const base = origin.endsWith('/') ? origin.slice(0, -1) : origin
  const query = [
    `sessionId=${encodeURIComponent(sessionId)}`,
    `action=${encodeURIComponent(request.action)}`,
    ...(request.path === undefined ? [] : [`path=${encodeURIComponent(request.path)}`]),
  ].join('&')
  return `${base}${WORKSPACE_PANEL_READ_PATH}?${query}`
}
