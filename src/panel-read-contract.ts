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
 *
 * `controller-feishu-binding-status` is the controller Feishu channel's
 * binding read: it returns the exact payload of the `superagent-workspace`
 * command action of the same name (the configured dedicated-bot profile, the
 * persisted binding, the discovery candidates and their readable failure) and
 * keeps that command's admission - only the current Portfolio Controller's
 * live Session may read, a subagent origin is refused and no Agent is ever
 * created. It takes no request field, so opening the panel reads the binding
 * without adding a command record to the Session timeline. The bind, rebind
 * and unbind writes stay on the command bridge; this channel accepts no write
 * action.
 */

import type { FeatureFlag, FeatureStage, FeatureStateCounts } from './feature-state.js'
import type { FeatureSchedulability } from './feature-schedulability.js'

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

/** The existing feature-state fields the post-grant dispatch readout reads. */
export interface WorkspacePanelAuthorityDispatchFeature {
  /** Feature directory name under `.scratch/`. */
  readonly name: string
  /** Whether `.scratch/<feature>/spec.md` exists, from the projection. */
  readonly hasSpec: boolean
  /** Derived feature stage of the existing feature-state projection. */
  readonly stage: FeatureStage
  /** Independent flags of the same projection. */
  readonly flags: readonly FeatureFlag[]
  /** Ticket counts of the same projection. */
  readonly counts: FeatureStateCounts
  /** The feature's tickets, when the Host sent them; only `execution` is read. */
  readonly tasks?: readonly { readonly execution?: string }[]
  /** Readable reason when the projection could not be computed. */
  readonly degraded?: string
  /** The one shared schedulability verdict of the same projection. */
  readonly schedulability?: FeatureSchedulability
}

/** One known Workspace and its feature-state projections, as the authority read returns them. */
export interface WorkspacePanelAuthorityDispatchWorkspace {
  readonly root: string
  readonly title?: string
  readonly features: readonly string[]
  readonly featureStates?: readonly WorkspacePanelAuthorityDispatchFeature[]
}

/**
 * Why a scope pair will or will not be dispatched next.
 *
 * `ready` is the only value that means the automatic scheduler will wake the
 * controller for this pair. The `no-ready` reasons `draft`, `blocked`,
 * `all-done` and `spec-missing` come straight from the existing feature-state
 * projection (`tasks[].execution`, the `blocked` flag, `stage`
 * `done`/`unreviewed`, `hasSpec`); the remaining values reuse the reason names
 * of the shared schedulability verdict. `unknown` means the Host sent no
 * usable feature-state projection for the pair.
 */
export const WORKSPACE_PANEL_AUTHORITY_DISPATCH_REASONS = [
  'ready',
  'draft',
  'blocked',
  'all-done',
  'spec-missing',
  'no-tickets',
  'run-active',
  'waiting',
  'tickets-non-compliant',
  'dependency-waiting',
  'dependency-cycle',
  'dependency-unresolved',
  'dependency-cross-workspace',
  'archived',
  'awaiting-human',
  'repair-request',
  'no-ready-ticket',
  'unknown',
] as const

/** One dispatch readout reason; the Client translates `authority.dispatch.reason.<reason>`. */
export type WorkspacePanelAuthorityDispatchReason = (typeof WORKSPACE_PANEL_AUTHORITY_DISPATCH_REASONS)[number]

/** One read-only feedback line: a scope pair plus what the existing state says about it. */
export interface WorkspacePanelAuthorityDispatchRow {
  /** Canonical Workspace root of the pair. */
  readonly workspace: string
  /** Workspace title, when the read carried one. */
  readonly workspaceTitle?: string
  /** Feature directory name under `.scratch/`. */
  readonly feature: string
  /** `ready` → will be scheduled; `no-ready` → a readable reason; `unknown` → state unavailable. */
  readonly state: 'ready' | 'no-ready' | 'unknown'
  /** The one reason token; the panel only translates it. */
  readonly reason: WorkspacePanelAuthorityDispatchReason
  /** Ticket counts copied from the same projection, when there was one. */
  readonly counts?: FeatureStateCounts
  /** How many tickets of the projection are still `execution === 'draft'`. */
  readonly draftCount?: number
  /** The projection's own readable degradation reason, when it degraded. */
  readonly detail?: string
}

/** Scope shape the post-grant dispatch readout covers. */
export type WorkspacePanelAuthorityDispatchScope =
  | { readonly kind: 'all' }
  | {
    readonly kind: 'selected'
    readonly items: readonly { readonly workspace: string; readonly feature: string }[]
  }

/**
 * Classify one pair's dispatch outcome from the existing feature-state facts.
 *
 * Pure: reads only the projection already returned by the authority read and
 * never counts a ticket itself. A schedulable verdict (`ready`, which also
 * covers a reviewed ticket awaiting integration or a verification-failed
 * blocked ticket) wins first; otherwise the fixed feature-state facts name
 * the four causes the grant readout must distinguish (`spec-missing`,
 * `all-done`, `blocked`, `draft`), then the shared schedulability reason,
 * then the remaining self-healing states.
 * @param state - the feature-state projection of the pair, when the Host sent one.
 * @returns the single reason token for the pair.
 */
export function classifyWorkspacePanelAuthorityDispatch(
  state: WorkspacePanelAuthorityDispatchFeature | undefined,
): WorkspacePanelAuthorityDispatchReason {
  if (state === undefined || state.degraded !== undefined) return 'unknown'
  const schedulability = state.schedulability
  const schedulable = schedulability === undefined
    ? state.stage === 'ready' || state.counts.ready > 0
    : schedulability.schedulable
  if (schedulable) return 'ready'
  if (!state.hasSpec) return 'spec-missing'
  if (state.stage === 'done' || state.stage === 'unreviewed'
    || (state.counts.total > 0 && state.counts.done === state.counts.total)) {
    return 'all-done'
  }
  const featureFlag = (flag: string): boolean => (state.flags as readonly string[]).includes(flag)
  if (featureFlag('archived')) return 'archived'
  const schedReason = schedulability?.reason
  if (schedReason === 'dependency-waiting' || schedReason === 'dependency-cycle'
    || schedReason === 'dependency-unresolved' || schedReason === 'dependency-cross-workspace') {
    return schedReason
  }
  if (state.stage === 'running' || schedReason === 'run-active') return 'run-active'
  if (featureFlag('blocked') || state.counts.blocked > 0) return 'blocked'
  if (state.tasks?.some(task => task.execution === 'draft') === true) return 'draft'
  if (featureFlag('awaiting-human')) return 'awaiting-human'
  if (state.stage === 'waiting') return 'waiting'
  if (featureFlag('repair-request')) return 'repair-request'
  if (state.counts.total === 0 || schedReason === 'no-tickets') return 'no-tickets'
  if (schedReason === 'tickets-non-compliant') return 'tickets-non-compliant'
  return 'no-ready-ticket'
}

function dispatchFeatureStateOf(
  workspace: WorkspacePanelAuthorityDispatchWorkspace,
  feature: string,
): WorkspacePanelAuthorityDispatchFeature | undefined {
  const index = workspace.features.indexOf(feature)
  if (index === -1) return undefined
  const state = workspace.featureStates?.[index]
  return state !== undefined && state.name === feature ? state : undefined
}

function dispatchRowOf(
  workspace: string,
  workspaceTitle: string | undefined,
  feature: string,
  state: WorkspacePanelAuthorityDispatchFeature | undefined,
): WorkspacePanelAuthorityDispatchRow {
  const reason = classifyWorkspacePanelAuthorityDispatch(state)
  const draftCount = state?.tasks?.filter(task => task.execution === 'draft').length ?? 0
  return {
    workspace,
    ...(workspaceTitle === undefined || workspaceTitle === '' ? {} : { workspaceTitle }),
    feature,
    state: reason === 'ready' ? 'ready' : reason === 'unknown' ? 'unknown' : 'no-ready',
    reason,
    ...(state === undefined ? {} : { counts: { ...state.counts } }),
    ...(draftCount === 0 ? {} : { draftCount }),
    ...(state?.degraded === undefined ? {} : { detail: state.degraded }),
  }
}

/**
 * Expand one granted scope into one feedback row per `(workspace, feature)`.
 *
 * `all` enumerates the known features of every Workspace option; `selected`
 * keeps the recorded pair order and also emits a row for a pair whose
 * Workspace / feature is no longer in the options (that pair reads `unknown`,
 * it is never silently dropped). Duplicate selected pairs are reported once.
 * @param scope - the granted scope from the authority record.
 * @param workspaces - the Workspace options already returned by the authority read.
 * @returns one read-only row per pair of the scope.
 */
export function workspacePanelAuthorityDispatchRows(
  scope: WorkspacePanelAuthorityDispatchScope,
  workspaces: readonly WorkspacePanelAuthorityDispatchWorkspace[],
): WorkspacePanelAuthorityDispatchRow[] {
  const rows: WorkspacePanelAuthorityDispatchRow[] = []
  const seen = new Set<string>()
  const add = (root: string, feature: string): void => {
    const key = `${root}\u0000${feature}`
    if (seen.has(key)) return
    seen.add(key)
    const workspace = workspaces.find(candidate => candidate.root === root)
    const state = workspace === undefined ? undefined : dispatchFeatureStateOf(workspace, feature)
    rows.push(dispatchRowOf(root, workspace?.title, feature, state))
  }
  if (scope.kind === 'all') {
    for (const workspace of workspaces) {
      for (const feature of workspace.features) add(workspace.root, feature)
    }
    return rows
  }
  for (const item of scope.items) add(item.workspace, item.feature)
  return rows
}

/** Prefix route the Host registers on the optional WebServer service. */
export const WORKSPACE_PANEL_READ_PATH = '/superagent-workbench/api/read'

/** Read actions the route accepts. */
export const WORKSPACE_PANEL_READ_ACTIONS = [
  'overview',
  'init-status',
  'need-you',
  'repositories',
  'activity',
  'authority',
  'state',
  'notify-status',
  'notify-quiet-hours',
  'controller-feishu-binding-status',
] as const

/** One read the panel may make through the remote route. */
export type WorkspacePanelReadAction = typeof WORKSPACE_PANEL_READ_ACTIONS[number]

/**
 * Read request fields mirrored from the existing panel command grammar.
 *
 * The notify actions reuse the same request fields the `notify-status` /
 * `notify-quiet-hours` command actions accept: the explicit Workspace root,
 * its optional feature filter and an optional explicit conversation. The
 * read route grants the same Workspace / role admission as the command, so a
 * Client cannot widen its scope by using the read channel.
 *
 * `controller-feishu-binding-status` is global to the controller role rather
 * than to one Workspace, so it accepts none of these fields: the Host reads the
 * acting Session from `sessionId` alone, exactly like the command, whose only
 * optional field (`chatId`) belongs to the bind write and never to this read.
 */
export interface WorkspacePanelReadRequest {
  action: WorkspacePanelReadAction
  /** Required for `init-status` only when targeting a Workspace other than the bound one. */
  path?: string
  /** Explicit Workspace root for the notify reads; required for `notify-status`. */
  workspace?: string
  /** Optional feature filter for `notify-status`; the payload also carries `workspaceSwitch` and `featureSwitches`. */
  feature?: string
  /** Explicit conversation for `notify-status` when the controller has several p2p bindings. */
  chatId?: string
  /** Optional thread/topic inside `chatId` for `notify-status`. */
  threadId?: string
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
    ...(request.workspace === undefined ? [] : [`workspace=${encodeURIComponent(request.workspace)}`]),
    ...(request.feature === undefined ? [] : [`feature=${encodeURIComponent(request.feature)}`]),
    ...(request.chatId === undefined ? [] : [`chatId=${encodeURIComponent(request.chatId)}`]),
    ...(request.threadId === undefined ? [] : [`threadId=${encodeURIComponent(request.threadId)}`]),
  ].join('&')
  return `${base}${WORKSPACE_PANEL_READ_PATH}?${query}`
}
