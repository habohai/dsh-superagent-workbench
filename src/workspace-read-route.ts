/**
 * Read-only panel HTTP channel.
 *
 * The Web/Desktop Host may mount `@deepseek-ai/dsh-host-webserver`; this
 * module registers one prefix route on it when present. The route accepts only
 * read-only `overview`, `init-status`, `need-you`, `repositories`, `activity`,
 * `state`, `authority`, `controller-session`, `notify-status`,
 * `notify-quiet-hours` and `controller-feishu-binding-status` reads, resolves
 * the live Agent from the request's current Session id, and calls the
 * same Workspace/Init/Task/notification operations the panel session command
 * uses. `notify-status` carries the same explicit Workspace, optional feature
 * and optional conversation fields as the command and the same role
 * admission: the controller may read every registered Workspace, a Domain
 * Lead only its bound one and other roles are refused. `controller-session`
 * is the panel entry's read of the one recorded controller Session: it
 * returns that Session's payload and `null` when no controller has been
 * recorded yet, never creates, primes or groups anything, and admits every
 * live Session with the same boundary as the write command. `notify-quiet-hours`
 * is the controller-only read of the global setting. `state` is the same
 * feature-state projection the
 * `superagent_status` tool returns; both call `createFeatureStateReader`
 * (which wraps the one `feature-state.ts` derivation) and neither entry
 * writes. `activity` is the Session panel's run activity read: it copies that
 * same feature-state projection and adds the run's tickets and its real
 * suspension wait from the run and integration queue records. `authority` is
 * the role-scoped run-authority read: only the recorded Portfolio Controller
 * Session receives the authority status and all scope options, a Domain Lead
 * receives only its own Workspace's projected options plus a read-only
 * summary of the active run authority projected onto that Workspace, and
 * every other Session receives the role marker alone. The route never
 * creates an Agent, mutates Workspace state, or exposes a write action. When
 * WebServer is absent the plugin still loads and the Client keeps its
 * session-command fallback (the `repositories`, `activity` and `authority`
 * reads have no command fallback).
 *
 * `controller-feishu-binding-status` is the controller Feishu channel's
 * binding read: it calls the same binding-management `status` operation the
 * `superagent-workspace` command calls, so it returns the identical payload
 * and keeps that command's admission. Only the current Portfolio Controller's
 * live Session may read; a subagent origin is refused before any discovery or
 * write and no Agent is created. The bind / rebind / unbind writes stay on
 * the command bridge, and this route accepts none of them.
 */

import { realpath, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createGitRunner } from './git-runner.js'
import type { GitRunner } from './git-runner.js'
import type { InitOperations } from './init-operations.js'
import {
  WORKSPACE_PANEL_READ_PATH,
  isWorkspacePanelReadAction,
} from './panel-read-contract.js'
import type { WorkspacePanelAuthoritySummary, WorkspacePanelReadQuery } from './panel-read-contract.js'
import { WorkspaceOperationError } from './workspace-operations.js'
import type { WorkspaceOperationErrorCode } from './workspace-error-contract.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import type { TaskOperations } from './task-operations.js'
import { createFeatureStateReader } from './feature-state-tools.js'
import type { FeatureStateReader } from './feature-state-tools.js'
import { createWorkspaceRepositoriesReader } from './repository-state.js'
import type { WorkspaceRepositoriesReader } from './repository-state.js'
import { createWorkspaceRunActivityReader } from './run-activity.js'
import type { WorkspaceRunActivityReader } from './run-activity.js'
import type {
  PortfolioAuthorityWorkspaceOption,
  PortfolioRunAuthorityOperations,
} from './portfolio-run-authority-operations.js'
import type { PortfolioRunAuthorityRecord } from './portfolio-run-authority.js'
import type { PortfolioControllerOperations } from './portfolio-controller.js'
import { PortfolioControllerStore } from './portfolio-controller.js'
import type { PortfolioControllerNeedYouRow } from './portfolio-controller.js'
import {
  ControllerFeishuBindingError,
  ControllerFeishuBindingStore,
  controllerFeishuBindingHostSettings,
  createControllerFeishuBindingManagement,
} from './controller-feishu-binding.js'
import type { ControllerFeishuBindingStatusResult } from './controller-feishu-binding.js'
import { resolveWorkspacePanelSessionRole, resolveWorkspacePanelSessionRoleContext } from './panel-session-role.js'
import { uniqueBoundWorkspace } from './domain-lead-binding.js'
import { readWorkspacePanelOverview } from './panel-overview.js'
import { isFeatureArchived } from './feature-archive.js'
import { openMajorRepairRequests } from './repair-requests.js'
import { RepairRequestStore } from './repair-requests.js'
import type { RepairRequest, RepairRequestState } from './repair-requests.js'
import { needYouOwner, needYouRowHint } from './task-stage.js'
import { hostLanguage } from './host-language.js'
import { NOTIFY_OPERATIONS_SERVICE_NAME, NotifyOperationError } from './notify-operations.js'
import type { NotifyOperations } from './notify-operations.js'
import { DEFAULT_NOTIFY_QUIET_HOURS_SETTINGS } from './notification-quiet-hours.js'
import { NotificationQuietHoursStore } from './notification-store.js'

/**
 * Conservative Git limits for the direct `handleWorkspaceReadRequest` default.
 * The plugin registration passes the shared runner configured by `Config.git`,
 * so this default only applies to callers that invoke the handler without it.
 */
const DEFAULT_READ_GIT_LIMITS = { timeoutMs: 30_000, concurrency: 2 } as const

/**
 * The read actions this route accepts. They are the shared panel contract
 * actions (including `activity`) plus `state`, which this route adds for the
 * feature-state read, and `controller-session`, the panel entry's read of the
 * recorded controller Session.
 */
type WorkspaceReadRouteAction = WorkspacePanelReadQuery['action'] | 'state' | 'controller-session'

/** One validated read query, including this route's `state` and `controller-session` actions. */
type WorkspaceReadRouteQuery = Omit<WorkspacePanelReadQuery, 'action'> & {
  action: WorkspaceReadRouteAction
}

function isWorkspaceReadRouteAction(value: unknown): value is WorkspaceReadRouteAction {
  return value === 'state' || value === 'controller-session' || isWorkspacePanelReadAction(value)
}

/** Minimal WebServer face used here; the installed package remains the authority. */
interface WorkspaceReadWebServer {
  register(route: {
    readonly kind: 'prefix'
    readonly path: string
    readonly resource: (request: Request, peer?: unknown) => Promise<Response>
  }): () => void
}

const MAX_SESSION_ID_LENGTH = 1024
const MAX_PATH_LENGTH = 4096

function errorResponse(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function successResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function invalidRequest(message: string): WorkspaceOperationError {
  return new WorkspaceOperationError('invalid-request', message)
}

function parseQuery(url: URL): WorkspaceReadRouteQuery {
  if (url.pathname !== WORKSPACE_PANEL_READ_PATH) {
    throw invalidRequest('Unknown Superagent Workbench read route.')
  }
  const allowed = new Set(['sessionId', 'action', 'path', 'workspace', 'feature', 'chatId', 'threadId'])
  for (const key of new Set(url.searchParams.keys())) {
    if (!allowed.has(key)) throw invalidRequest(`Unsupported read query field ${JSON.stringify(key)}.`)
    if (url.searchParams.getAll(key).length > 1) {
      throw invalidRequest(`Read query field ${JSON.stringify(key)} must appear at most once.`)
    }
  }
  const sessionId = url.searchParams.get('sessionId')
  if (sessionId === null || sessionId === '' || sessionId.length > MAX_SESSION_ID_LENGTH) {
    throw invalidRequest('sessionId must be a non-empty string of at most 1024 characters.')
  }
  const action = url.searchParams.get('action')
  if (!isWorkspaceReadRouteAction(action)) {
    throw invalidRequest(`Unsupported Workspace read action ${JSON.stringify(action)}.`)
  }
  const path = url.searchParams.get('path')
  if (path !== null && (path === '' || path.length > MAX_PATH_LENGTH)) {
    throw invalidRequest('path must be a non-empty string of at most 4096 characters.')
  }
  const workspace = url.searchParams.get('workspace')
  if (workspace !== null && (workspace.trim() === '' || workspace.length > MAX_PATH_LENGTH)) {
    throw invalidRequest('workspace must be a non-empty string of at most 4096 characters.')
  }
  const feature = url.searchParams.get('feature')
  if (feature !== null && (feature.trim() === '' || feature.length > 200)) {
    throw invalidRequest('feature must be a non-empty string of at most 200 characters.')
  }
  const chatId = url.searchParams.get('chatId')
  if (chatId !== null && (chatId.trim() === '' || chatId.length > 500)) {
    throw invalidRequest('chatId must be a non-empty string of at most 500 characters.')
  }
  const threadId = url.searchParams.get('threadId')
  if (threadId !== null && (threadId.trim() === '' || threadId.length > 500)) {
    throw invalidRequest('threadId must be a non-empty string of at most 500 characters.')
  }
  if (threadId !== null && chatId === null) {
    throw invalidRequest('threadId requires chatId.')
  }
  if (action === 'overview' && path !== null) {
    throw invalidRequest('The overview read accepts no path.')
  }
  if (action === 'need-you' && path !== null) {
    throw invalidRequest('The need-you read accepts no path.')
  }
  if (action === 'repositories' && path !== null) {
    throw invalidRequest('The repositories read accepts no path.')
  }
  if (action === 'state' && path !== null) {
    throw invalidRequest('The state read accepts no path.')
  }
  if (action === 'controller-session' && path !== null) {
    throw invalidRequest('The controller-session read accepts no path.')
  }
  if (action === 'activity' && path !== null) {
    throw invalidRequest('The activity read accepts no path.')
  }
  if (action === 'authority' && path !== null) {
    throw invalidRequest('The authority read accepts no path.')
  }
  if (action === 'notify-status') {
    // The same explicit Workspace + optional feature / conversation grammar
    // as the notify-status command. Authorization happens in the handler so
    // the controller / Domain Lead decision reuses the command's durable-role
    // admission instead of trusting the query.
    if (path !== null) throw invalidRequest('The notify-status read accepts no path.')
    if (workspace === null) throw invalidRequest('workspace is required for notify-status.')
    return {
      sessionId,
      action,
      workspace,
      ...(feature === null ? {} : { feature }),
      ...(chatId === null ? {} : { chatId }),
      ...(threadId === null ? {} : { threadId }),
    }
  }
  if (action === 'notify-quiet-hours') {
    if (path !== null) throw invalidRequest('path is not supported for notify-quiet-hours.')
    if (workspace !== null || feature !== null || chatId !== null || threadId !== null) {
      throw invalidRequest('notify-quiet-hours accepts no request fields.')
    }
    return { sessionId, action }
  }
  if (action === 'controller-feishu-binding-status') {
    // The binding read is global to the controller role rather than tied to a
    // Workspace, and its command action takes no field either: the acting
    // Session comes from sessionId alone. A `chatId` belongs to the bind write.
    if (path !== null) throw invalidRequest('The controller-feishu-binding-status read accepts no path.')
    if (workspace !== null || feature !== null || chatId !== null || threadId !== null) {
      throw invalidRequest('controller-feishu-binding-status accepts no request fields.')
    }
    return { sessionId, action }
  }
  if (workspace !== null || feature !== null || chatId !== null || threadId !== null) {
    throw invalidRequest(`The ${action} read accepts no workspace, feature, chatId, or threadId.`)
  }
  return {
    sessionId,
    action,
    ...(path === null ? {} : { path }),
  }
}

/**
 * Project the durable run authority onto one Domain Lead's own Workspace.
 *
 * Only an active record covers a Workspace. An `all` scope covers every
 * feature of this Workspace (the names from its own options), while a
 * `selected` scope covers only the items naming this Workspace root; another
 * Workspace's items are never copied into the summary. A missing, revoked or
 * non-covering record is the empty summary.
 * @param workspace - the Domain Lead's own Workspace option.
 * @param record - the durable run authority record, when one exists.
 * @returns the read-only summary for this Workspace.
 */
function summarizeDomainLeadAuthority(
  workspace: PortfolioAuthorityWorkspaceOption,
  record: PortfolioRunAuthorityRecord | undefined,
): WorkspacePanelAuthoritySummary {
  if (record === undefined || record.status !== 'active') return { inScope: false, features: [] }
  // `workspace.features` already skips archived features (`authority options`
  // is a full read); a selected scope intersects with it so an archived pair
  // never reappears in the Domain Lead summary.
  const active = new Set(workspace.features)
  const features = record.scope.kind === 'all'
    ? [...workspace.features]
    : [...new Set(record.scope.items
      .filter(item => item.workspace === workspace.root)
      .map(item => item.feature)
      .filter(feature => active.has(feature)))]
  if (record.scope.kind === 'selected' && features.length === 0) return { inScope: false, features: [] }
  return {
    inScope: true,
    features,
    scope: record.scope.kind,
    grantedBy: record.grantedBy,
    grantedAt: record.grantedAt,
  }
}

/**
 * Answer the role-scoped run-authority read.
 *
 * The role is resolved from the Host's durable records first. Only the
 * recorded Portfolio Controller Session receives the authority status and the
 * complete scope options; a Domain Lead receives its own Workspace's options
 * (projected with the same feature-state derivation as `superagent_status`)
 * plus a read-only summary projected from the durable record onto that
 * Workspace, and never the authority status or any other Workspace; every
 * other Session receives just the role marker. The authority store is read
 * for the controller and for a Domain Lead's summary; an ordinary Session
 * never touches it.
 * @param operations - shared Workspace operations (for the Workspace listing).
 * @param authority - the human-only authority operations, used read-only.
 * @param agent - the live Agent of the requesting Session.
 * @param sessionId - the requesting Session id.
 * @param signal - abort signal of the read request.
 * @returns the role-tagged payload the Client validates.
 */
async function readPanelAuthority(
  operations: WorkspaceOperations,
  authority: PortfolioRunAuthorityOperations,
  agent: Agent,
  sessionId: string,
  signal: AbortSignal,
): Promise<unknown> {
  const listing = await operations.list()
  const role = await resolveWorkspacePanelSessionRole(sessionId, listing.workspaces)
  if (role === 'controller') {
    const [status, options] = await Promise.all([
      authority.status({ signal }),
      authority.options({ agent, signal }),
    ])
    return { role, status, options }
  }
  if (role === 'domain-lead') {
    const workspace = uniqueBoundWorkspace(listing.workspaces, sessionId)
    if (workspace === undefined) return { role: 'other' }
    const [options, status] = await Promise.all([
      authority.options({ agent, signal, workspaceRoot: workspace.root }),
      authority.status({ signal }),
    ])
    const own = options.workspaces.find(candidate => candidate.root === workspace.root)
    if (own === undefined) return { role }
    return {
      role,
      workspace: own,
      summary: summarizeDomainLeadAuthority(own, status.authority),
    }
  }
  return { role: 'other' }
}

/**
 * One need-you row as the panel's read returns it: the base ticket fields plus
 * the additive Host metadata the panel uses to render the right human control.
 * `source: 'repair-request'` with `risk: 'major'` marks an open major repair
 * request awaiting human approval; `repairKind` is the repair-request kind
 * (`ticket`, `spec`, ...), kept apart from a ticket's own `kind`.
 */
export interface PanelNeedYouRow {
  id: string
  feature: string
  title: string
  waitsFor: 'answer' | 'review' | 'blocked'
  execution: string
  workspace?: string
  rowKind?: 'ticket' | 'derived'
  hint?: string
  owner?: 'human' | 'domain-lead'
  source?: 'repair-request'
  repairKind?: string
  risk?: 'routine' | 'major'
  approvalRequired?: boolean
}

/**
 * One controller need-you row mapped onto the panel's need-you row shape.
 * The controller's cross-Workspace read may also produce a derived major
 * repair-request approval row; it has no ticket wait kind, so it is shown as
 * a blocked row and never classified as an answer or a review. The Host's
 * `rowKind` / `hint` are passed through unchanged so the Client never has to
 * guess the row kind from an id prefix, and the repair-request metadata
 * (`source` / repair kind / `risk` / `approvalRequired`) is passed through so
 * the panel can offer its approve / reject control for a major row only.
 */
function controllerNeedYouRow(row: PortfolioControllerNeedYouRow): PanelNeedYouRow {
  const waitsFor = row.waitsFor === 'answer' || row.waitsFor === 'review' || row.waitsFor === 'blocked'
    ? row.waitsFor
    : 'blocked'
  return {
    id: row.id,
    feature: row.feature,
    title: row.title,
    waitsFor,
    execution: row.execution,
    workspace: row.workspace,
    rowKind: row.rowKind,
    hint: row.hint,
    owner: row.owner,
    ...(row.source === 'repair-request' ? { source: row.source } : {}),
    ...(row.kind === undefined ? {} : { repairKind: row.kind }),
    ...(row.risk === 'routine' || row.risk === 'major' ? { risk: row.risk } : {}),
    ...(row.approvalRequired === undefined ? {} : { approvalRequired: row.approvalRequired }),
  }
}

/**
 * Whether one feature is a live, unarchived feature the panel may show a todo
 * for.
 *
 * The repair-request ledger is durable history: a record stays after its
 * feature is archived or deleted. The panel's need-you view only surfaces a
 * major request while `.scratch/<feature>` still exists as a directory and
 * carries no archive marker (`.scratch/<feature>/.archive.json`, both the
 * modern cold-storage archive and the legacy marker-only archive). The
 * feature name comes from the ledger, so path separators are rejected before
 * any filesystem read.
 * @param workspace - canonical Workspace root of the request.
 * @param feature - feature directory name under `.scratch/`.
 * @returns true only when the feature directory exists and is not archived.
 */
async function isLiveUnarchivedFeature(workspace: string, feature: string): Promise<boolean> {
  const name = typeof feature === 'string' ? feature.trim() : ''
  if (name === '' || name === '.' || name === '..' || name.startsWith('.')
    || name.includes('/') || name.includes('\\') || name.includes('\0')) {
    return false
  }
  try {
    if (!(await stat(join(workspace, '.scratch', name))).isDirectory()) return false
  } catch (error) {
    if (error !== null && typeof error === 'object' && (error as { code?: unknown }).code === 'ENOENT') return false
    throw error
  }
  return !(await isFeatureArchived(workspace, name))
}

/**
 * Project one open major repair request into the panel's need-you row. The
 * row is derived, never a ticket, and carries the same approval metadata the
 * controller aggregate returns so both panel roles render the same control.
 * @param request - an open major repair request of the Domain Lead's Workspace.
 * @param hint - Host-language guidance sentence for the approval row.
 * @returns the need-you row the panel reads.
 */
export function majorRepairRequestNeedYouRow(
  request: RepairRequest,
  hint: string,
): PanelNeedYouRow {
  return {
    id: request.id,
    feature: request.feature,
    title: request.phenomenon,
    waitsFor: 'blocked',
    execution: 'needs-approval',
    rowKind: 'derived',
    hint,
    owner: needYouOwner('repair-request'),
    source: 'repair-request',
    repairKind: request.kind,
    risk: 'major',
    approvalRequired: true,
  }
}

/**
 * Answer the role-scoped need-you read. The controller receives the
 * cross-Workspace aggregate (with each row's Workspace root); a Domain Lead
 * receives its own bound Workspace's person-stage tickets plus its open major
 * repair requests (derived approval rows, never tickets); every other role
 * (orchestrator, Worker, other) receives the empty result and reads no ticket
 * state. Both the HTTP read route and the session-command fallback call this
 * one function so the two entries return the same rows.
 * @param ctx - Host context carrying the logger.
 * @param operations - shared Workspace operations (for the role listing).
 * @param taskOperations - shared Task operations for a Domain Lead's need-you scan.
 * @param controller - Portfolio Controller operations for the controller aggregate.
 * @param repairRequests - the repair-request ledger read for a Domain Lead's approval rows.
 * @param agent - the live Agent the read is scoped to.
 * @param sessionId - its Session id.
 * @param signal - cancellation signal of the read.
 * @returns the role-scoped need-you result.
 */
export async function readPanelNeedYou(
  ctx: Context,
  operations: WorkspaceOperations,
  taskOperations: TaskOperations,
  controller: PortfolioControllerOperations,
  repairRequests: { read(): Promise<RepairRequestState> },
  agent: Agent,
  sessionId: string,
  signal: AbortSignal,
): Promise<unknown> {
  const listing = await operations.list()
  const { role } = await resolveWorkspacePanelSessionRoleContext(sessionId, listing.workspaces)
  if (role === 'controller') {
    const result = await controller.needYou({ agent, signal })
    const tasks: PanelNeedYouRow[] = []
    for (const row of result.tasks) {
      // The controller aggregate adds a derived approval row for every open
      // major request in the ledger. Keep that row only while its feature is
      // still live and unarchived; ticket rows were already filtered by the
      // Task need-you scan.
      if (row.source === 'repair-request') {
        let live = false
        try {
          live = await isLiveUnarchivedFeature(row.workspace, row.feature)
        } catch (error) {
          ctx.logger.warn('superagent: checking the feature of a repair-request need-you row failed: %o', error)
        }
        if (!live) continue
      }
      tasks.push(controllerNeedYouRow(row))
    }
    return { workspace: '', tasks }
  }
  if (role === 'domain-lead') {
    const result = await taskOperations.needYou({ agent, signal })
    // An open major repair request is derived approval state, not a ticket: it
    // joins the Domain Lead's need-you result as a human-owned row and leaves
    // it as soon as the request is settled (openMajorRepairRequests reads only
    // open major requests). A ledger read failure keeps the ticket rows.
    let repairs: PanelNeedYouRow[] = []
    try {
      const state = await repairRequests.read()
      const hint = needYouRowHint('repair-request', hostLanguage(ctx))
      for (const request of openMajorRepairRequests(state, result.workspace)) {
        // A durable request outlives its feature: only a major request of a
        // feature that still exists and is not archived becomes a human todo.
        let live = false
        try {
          live = await isLiveUnarchivedFeature(request.workspace, request.feature)
        } catch (error) {
          ctx.logger.warn('superagent: checking the feature of a repair-request need-you row failed: %o', error)
        }
        if (!live) continue
        repairs.push(majorRepairRequestNeedYouRow(request, hint))
      }
    } catch (error) {
      ctx.logger.warn('superagent: reading the repair-request ledger for need-you failed: %o', error)
    }
    return { workspace: result.workspace, tasks: [...result.tasks, ...repairs] }
  }
  return { workspace: '', tasks: [] }
}

/**
 * Host service lookup for the notification operations installed after the
 * domain registrations. Both the command and the read route resolve the same
 * `superagentNotifyOperations` service lazily, so they read one state and one
 * conversation directory.
 * @param ctx - Host context.
 * @returns the notification operations service.
 */
export function notificationOperationsFor(ctx: Context): NotifyOperations {
  const candidate: unknown = typeof ctx.get === 'function' ? ctx.get(NOTIFY_OPERATIONS_SERVICE_NAME) : undefined
  if (candidate === undefined || candidate === null) {
    throw new WorkspaceOperationError('invalid-request', 'Notification operations are not available in this Host.')
  }
  return candidate as NotifyOperations
}

/**
 * Authorize and canonicalize the Workspace a notify read names.
 *
 * This is the command's admission, shared by the read route: the durable role
 * decides. The Portfolio Controller may read every known Workspace, a Domain
 * Lead only the one Workspace it is bound to, and orchestrator, Worker and
 * unknown Sessions are refused. The explicit Workspace must exist on disk and
 * be a registered record.
 * @param operations - shared Workspace operations (the durable list).
 * @param agent - the acting Agent of the command or read request.
 * @param requested - the explicit Workspace root from the request.
 * @returns the canonical Workspace root the request may read.
 */
export async function authorizePanelNotifyWorkspace(
  operations: WorkspaceOperations,
  agent: Agent,
  requested: string | undefined,
): Promise<string> {
  const value = typeof requested === 'string' ? requested.trim() : ''
  if (value === '') {
    throw invalidRequest('workspace is required for a notify action: name the Workspace root to read or change.')
  }
  let root: string
  try {
    root = await realpath(value)
  } catch {
    throw new WorkspaceOperationError(
      'workspace-not-found',
      `workspace-not-found: Workspace directory does not exist: ${value}`,
    )
  }
  const listing = await operations.list()
  const record = listing.workspaces.find(candidate => candidate.root === root)
  if (record === undefined) {
    throw new WorkspaceOperationError(
      'workspace-not-found',
      `workspace-not-found: ${root} is not a Superagent Workspace known to this plugin.`,
    )
  }
  const sessionId = String(agent.id)
  const context = await resolveWorkspacePanelSessionRoleContext(sessionId, listing.workspaces)
  const allowed = context.role === 'controller'
    || (context.role === 'domain-lead' && uniqueBoundWorkspace(listing.workspaces, sessionId)?.root === record.root)
  if (!allowed) {
    throw new WorkspaceOperationError(
      'not-main-session',
      `not-main-session: Session ${sessionId} is neither the Portfolio Controller nor the Domain Lead bound to Workspace ${record.root}; it cannot read or change that Workspace's notification subscriptions.`,
    )
  }
  return record.root
}

/**
 * Only the durable Portfolio Controller Session may read or change the global
 * quiet-hours setting. Shared by the command and the read route.
 * @param operations - shared Workspace operations (the durable list).
 * @param agent - the acting Agent of the command or read request.
 */
export async function requirePanelQuietHoursController(
  operations: WorkspaceOperations,
  agent: Agent,
): Promise<void> {
  const sessionId = String(agent.id)
  const listing = await operations.list()
  const context = await resolveWorkspacePanelSessionRoleContext(sessionId, listing.workspaces)
  if (context.role !== 'controller') {
    throw new WorkspaceOperationError(
      'not-main-session',
      `not-main-session: Session ${sessionId} is not the Portfolio Controller; only the Controller `
        + 'workbench can read or change the global quiet-hours setting.',
    )
  }
}

/** Request fields the read route's `notify-status` action shares with the command. */
export interface PanelNotifyReadInput {
  workspace: string
  feature?: string
  chatId?: string
  threadId?: string
}

/**
 * Run the read-only `notify-status` query the panel command and the read
 * route share. It resolves the controller's gateway-bot p2p target through the
 * same `NotifyOperations` instance and writes nothing. The payload reports the
 * workspace-level master switch, every feature switch with its effective
 * value, the recorded delivery targets, the target conversation and any
 * unbound reason. The Workspace admission is the command's durable-role
 * check.
 * @param ctx - Host context carrying the notification operations service.
 * @param operations - shared Workspace operations (the durable list).
 * @param agent - the acting Agent.
 * @param input - explicit Workspace, optional feature filter and conversation.
 * @returns the notify-status JSON payload.
 */
export async function readPanelNotifyStatus(
  ctx: Context,
  operations: WorkspaceOperations,
  agent: Agent,
  input: PanelNotifyReadInput,
): Promise<unknown> {
  const notify = notificationOperationsFor(ctx)
  const workspace = await authorizePanelNotifyWorkspace(operations, agent, input.workspace)
  const conversation = input.chatId === undefined
    ? undefined
    : { chatId: input.chatId, ...(input.threadId === undefined ? {} : { threadId: input.threadId }) }
  return await notify.status({
    sessionId: String(agent.id),
    workspace,
    ...(input.feature === undefined ? {} : { feature: input.feature }),
    ...(conversation === undefined ? {} : { conversation }),
  })
}

/**
 * Read the global quiet-hours setting for the Controller workbench. This is
 * the command's read payload shared with the read route (same defaults and
 * messages), and it admits only the durable Portfolio Controller.
 * @param operations - shared Workspace operations (the durable list).
 * @param agent - the acting Agent.
 * @returns the `{ action: 'quiet-hours', settings, digestAt, stored, message }` payload.
 */
export async function readPanelQuietHours(
  operations: WorkspaceOperations,
  agent: Agent,
): Promise<unknown> {
  await requirePanelQuietHoursController(operations, agent)
  const store = new NotificationQuietHoursStore()
  const stored = await store.read()
  const settings = stored ?? { ...DEFAULT_NOTIFY_QUIET_HOURS_SETTINGS }
  return {
    action: 'quiet-hours',
    settings,
    digestAt: settings.end,
    stored: stored !== undefined,
    message: stored === undefined
      ? 'No quiet-hours setting has been saved; the defaults are enabled, 22:00–08:00.'
      : 'The global quiet-hours setting is stored in the plugin data directory.',
  }
}

/**
 * Read the controller Feishu binding status through the read route.
 *
 * This is the command's own read: it builds the same
 * `createControllerFeishuBindingManagement` the `superagent-workspace`
 * `controller-feishu-binding-status` action builds (the Workbench-owned
 * binding store, the configured dedicated-bot profile / lark-cli command, the
 * Host subprocess and the current Portfolio Controller read fresh from
 * `portfolio-controller.json`) and calls its `status` with the same
 * Host-observed caller. The payload is therefore byte-for-byte what the
 * command returns: `bound` / `state` / `binding` / `unboundReason` /
 * `profile` / `botOpenId` / `candidates` / `candidatesError` / `message`.
 *
 * Admission is the command's as well: a subagent-origin Session and any
 * Session that is not the current Portfolio Controller are refused before any
 * discovery or write, with the command's `not-human-source` /
 * `not-main-session` reason. The read never writes the binding, a
 * notification, an authorization, a ticket or a run, and the route resolved
 * the Agent from the existing registry (it never creates one).
 * @param ctx - Host context carrying the plugin settings and subprocess.
 * @param agent - the live Agent of the requesting Session.
 * @returns the binding-status payload the command returns.
 */
export async function readPanelControllerFeishuBindingStatus(
  ctx: Context,
  agent: Agent,
): Promise<ControllerFeishuBindingStatusResult> {
  const settings = controllerFeishuBindingHostSettings(ctx)
  const subprocess = ctx.get('subprocess')
  const management = createControllerFeishuBindingManagement({
    store: new ControllerFeishuBindingStore(),
    profile: settings.profile,
    ...(settings.command === undefined ? {} : { command: settings.command }),
    ...(subprocess === undefined ? {} : { subprocess }),
    controllerSessionId: async () => (await new PortfolioControllerStore().read()).controller?.sessionId,
  })
  const caller = {
    sessionId: String(agent.id),
    ...(agent.session.header.origin === undefined ? {} : { callerOrigin: agent.session.header.origin }),
  }
  return await management.status(caller)
}

async function executeRead(
  ctx: Context,
  operations: WorkspaceOperations,
  initOperations: InitOperations,
  taskOperations: TaskOperations,
  featureStates: FeatureStateReader,
  repositories: WorkspaceRepositoriesReader,
  runActivity: WorkspaceRunActivityReader,
  authority: PortfolioRunAuthorityOperations,
  controller: PortfolioControllerOperations,
  repairRequests: { read(): Promise<RepairRequestState> },
  query: WorkspaceReadRouteQuery,
  signal: AbortSignal,
): Promise<unknown> {
  const agent: Agent | undefined = ctx.agents.get(query.sessionId as Agent['id'])
  if (agent === undefined) {
    throw new WorkspaceOperationError(
      'session-not-live',
      `Session ${query.sessionId} is not live on the Host; it was not found and no Agent was created.`,
    )
  }
  if (query.action === 'controller-session') {
    // The controller entry's read: return the recorded persistent Session
    // payload without creating, priming or grouping it. `null` tells the
    // Client that no controller exists yet, so it falls back to the write
    // command that ensures (creates) the Session; an existing controller is
    // opened through this route with no command record. Every live Session
    // may ask, the same boundary as the command itself.
    return await controller.readSession({ agent, signal }) ?? null
  }
  if (query.action === 'overview') {
    // The overview read is role-scoped: it tells the Client which of the five
    // roles this Session has and returns only what that role may see (all
    // Workspaces for the controller, its own Workspace for a Domain Lead, and
    // the read-only run / ticket view for an orchestrator / Worker).
    return await readWorkspacePanelOverview({
      agent,
      sessionId: query.sessionId,
      operations,
      initOperations,
      taskOperations,
      signal,
    })
  }
  if (query.action === 'need-you') {
    return await readPanelNeedYou(ctx, operations, taskOperations, controller, repairRequests, agent, query.sessionId, signal)
  }
  if (query.action === 'state') {
    // Same admission as the other reads: the Agent came from the live Session
    // id above, and the shared reader resolves the bound Workspace through
    // WorkspaceOperations.requireBoundMain. The value is exactly the
    // WorkspaceFeatureState the superagent_status tool returns without feature.
    return await featureStates.read({ agent, signal })
  }
  if (query.action === 'repositories') {
    // The Environment rows' read-only remote: the Workspace repository table
    // plus local Git state. Unlike the overview/init reads it has no
    // superagent-workspace command fallback; an unbound/unknown Workspace is
    // the empty result, which the Client renders as no rows.
    return await repositories.read({ agent, signal })
  }
  if (query.action === 'activity') {
    // The Session panel's run activity section: one row per run related to
    // this Session, carrying the shared feature-state projection (the same
    // one `state` returns) with its tickets and the real suspension wait.
    return await runActivity.read({ agent, sessionId: query.sessionId, signal })
  }
  if (query.action === 'authority') {
    // The role-scoped run-authority / requirement read: controller gets the
    // status and all scope options, Domain Lead only its own Workspace plus
    // the read-only summary projected onto that Workspace.
    return await readPanelAuthority(operations, authority, agent, query.sessionId, signal)
  }
  if (query.action === 'notify-status') {
    // The panel notification read: same explicit Workspace admission and the
    // same `NotifyOperations.status` payload as the command, so a read never
    // needs a session command (and leaves no command/run timeline records).
    return await readPanelNotifyStatus(ctx, operations, agent, {
      workspace: query.workspace ?? '',
      ...(query.feature === undefined ? {} : { feature: query.feature }),
      ...(query.chatId === undefined ? {} : { chatId: query.chatId }),
      ...(query.threadId === undefined ? {} : { threadId: query.threadId }),
    })
  }
  if (query.action === 'notify-quiet-hours') {
    // The controller-only read of the global quiet-hours setting: the same
    // payload and durable-role admission as the command.
    return await readPanelQuietHours(operations, agent)
  }
  if (query.action === 'controller-feishu-binding-status') {
    // The controller Feishu channel's binding read: the very operation the
    // `superagent-workspace` command action calls, with its admission, so the
    // panel reads the binding without a command record. Write actions (bind /
    // rebind / unbind) are not read actions and never reach here.
    return await readPanelControllerFeishuBindingStatus(ctx, agent)
  }
  return await initOperations.status({
    agent,
    signal,
    ...(query.path === undefined ? {} : { path: query.path }),
  })
}

function statusForCode(code: WorkspaceOperationErrorCode): number {
  switch (code) {
    case 'workspace-not-found':
    case 'session-not-live':
      return 404
    case 'workspace-exists':
    case 'workspace-title-duplicate':
      return 409
    case 'worker-not-eligible':
    case 'orchestrator-scope-missing':
    case 'user-action-required':
    case 'not-main-session':
      return 403
    default:
      return 400
  }
}

/**
 * Answer one read-route request.
 * @param ctx - Host context carrying the live Agent registry.
 * @param operations - shared Workspace operations.
 * @param initOperations - shared initialization operations.
 * @param taskOperations - shared Task operations for the read-only need-you query.
 * @param authority - the human-only authority operations, read only.
 * @param controller - the Portfolio Controller operations; the route only
 *   calls its read-only cross-Workspace `needYou` (for the controller), its
 *   `readSession` for `controller-session`, and nothing that writes.
 * @param request - admitted Fetch request from WebServer.
 * @param featureStates - shared reader for the `state` action; defaults to the
 *   same reader the tool registration uses.
 * @param repositories - reader for the `repositories` action; defaults to a
 *   reader over the configured operations with a conservative local Git runner.
 * @param runActivity - reader for the `activity` action; defaults to the shared
 *   feature-state read plus the plugin's run and integration queue stores.
 * @returns JSON success or a stable typed error envelope.
 */
export async function handleWorkspaceReadRequest(
  ctx: Context,
  operations: WorkspaceOperations,
  initOperations: InitOperations,
  taskOperations: TaskOperations,
  authority: PortfolioRunAuthorityOperations,
  controller: PortfolioControllerOperations,
  request: Request,
  featureStates: FeatureStateReader = createFeatureStateReader(ctx, {
    workspace: operations,
    tasks: taskOperations,
  }),
  repositories: WorkspaceRepositoriesReader = createWorkspaceRepositoriesReader(
    operations,
    createGitRunner(DEFAULT_READ_GIT_LIMITS),
  ),
  runActivity: WorkspaceRunActivityReader = createWorkspaceRunActivityReader({
    features: featureStates,
    tasks: taskOperations,
  }),
  repairRequests: { read(): Promise<RepairRequestState> } = new RepairRequestStore(),
): Promise<Response> {
  try {
    const query = parseQuery(new URL(request.url))
    const value = await executeRead(
      ctx, operations, initOperations, taskOperations, featureStates, repositories, runActivity, authority, controller, repairRequests, query, request.signal,
    )
    return successResponse(value)
  } catch (error) {
    if (error instanceof WorkspaceOperationError) {
      return errorResponse(statusForCode(error.code), error.code, error.message)
    }
    if (error instanceof NotifyOperationError) {
      return errorResponse(400, error.code, error.message)
    }
    if (error instanceof ControllerFeishuBindingError) {
      // The binding read keeps the command's refusals: only the current
      // Portfolio Controller may read, and a subagent origin is not a human
      // command source. Any other binding failure is an internal read failure.
      const refused = error.code === 'not-main-session' || error.code === 'not-human-source'
      return errorResponse(refused ? 403 : 500, error.code, error.message)
    }
    return errorResponse(
      500,
      'internal-error',
      error instanceof Error ? error.message : String(error),
    )
  }
}

/**
 * Register the read-only prefix route when the optional WebServer is present.
 * @param ctx - Host plugin context.
 * @param operations - shared Workspace operations.
 * @param initOperations - shared initialization operations.
 * @param taskOperations - shared Task operations for the read-only need-you query.
 * @param authority - the human-only authority operations; the route only calls
 *   its read-only `status` / `options` and only for the allowed roles.
 * @param controller - the Portfolio Controller operations; the route only calls
 *   its read-only cross-Workspace `needYou` and `readSession`, never a write.
 * @param git - shared local Git runner; defaults to a conservative runner when
 *   the registration is called directly without the plugin's configured one.
 */
export function registerWorkspaceReadRoute(
  ctx: Context,
  operations: WorkspaceOperations,
  initOperations: InitOperations,
  taskOperations: TaskOperations,
  authority: PortfolioRunAuthorityOperations,
  controller: PortfolioControllerOperations,
  git: GitRunner = createGitRunner(DEFAULT_READ_GIT_LIMITS),
  repairRequests: { read(): Promise<RepairRequestState> } = new RepairRequestStore(),
): void {
  if (typeof ctx.inject !== 'function') return
  // A child fiber waits for the optional service; a base-only Host leaves it
  // inactive and the plugin's command path continues to work unchanged.
  // One reader per route registration: the `state` action reads the same
  // feature-state.ts derivation the tool registration uses.
  const featureStates = createFeatureStateReader(ctx, { workspace: operations, tasks: taskOperations })
  const repositories = createWorkspaceRepositoriesReader(operations, git)
  const runActivity = createWorkspaceRunActivityReader({ features: featureStates, tasks: taskOperations })
  ctx.inject(['webServer'], (scope) => {
    const webServer = (scope as unknown as { webServer?: WorkspaceReadWebServer }).webServer
    if (webServer === undefined) return
    const route = {
      kind: 'prefix' as const,
      path: WORKSPACE_PANEL_READ_PATH,
      resource: (request: Request) => handleWorkspaceReadRequest(
        ctx,
        operations,
        initOperations,
        taskOperations,
        authority,
        controller,
        request,
        featureStates,
        repositories,
        runActivity,
        repairRequests,
      ),
    }
    if (typeof scope.effect === 'function') {
      scope.effect(() => webServer.register(route), 'superagent-workbench: read-only panel route')
    } else {
      webServer.register(route)
    }
  })
}
