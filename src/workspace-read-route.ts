/**
 * Read-only panel HTTP channel.
 *
 * The Web/Desktop Host may mount `@deepseek-ai/dsh-host-webserver`; this
 * module registers one prefix route on it when present. The route accepts only
 * read-only `overview`, `init-status`, `need-you`, `repositories`, `activity`,
 * `state` and `authority` reads, resolves the live Agent from the request's
 * current Session id, and calls the same Workspace/Init/Task operations the panel session
 * command uses. `state` is the same feature-state projection the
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
 */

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
import type { PortfolioControllerNeedYouRow } from './portfolio-controller.js'
import { resolveWorkspacePanelSessionRole, resolveWorkspacePanelSessionRoleContext } from './panel-session-role.js'
import { uniqueBoundWorkspace } from './domain-lead-binding.js'
import { readWorkspacePanelOverview } from './panel-overview.js'

/**
 * Conservative Git limits for the direct `handleWorkspaceReadRequest` default.
 * The plugin registration passes the shared runner configured by `Config.git`,
 * so this default only applies to callers that invoke the handler without it.
 */
const DEFAULT_READ_GIT_LIMITS = { timeoutMs: 30_000, concurrency: 2 } as const

/**
 * The read actions this route accepts. They are the shared panel contract
 * actions (including `activity`) plus `state`, which this route adds for the
 * feature-state read and which the Client itself does not request directly.
 */
type WorkspaceReadRouteAction = WorkspacePanelReadQuery['action'] | 'state'

/** One validated read query, including this route's `state` action. */
type WorkspaceReadRouteQuery = Omit<WorkspacePanelReadQuery, 'action'> & {
  action: WorkspaceReadRouteAction
}

function isWorkspaceReadRouteAction(value: unknown): value is WorkspaceReadRouteAction {
  return value === 'state' || isWorkspacePanelReadAction(value)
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
  const allowed = new Set(['sessionId', 'action', 'path'])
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
  if (action === 'activity' && path !== null) {
    throw invalidRequest('The activity read accepts no path.')
  }
  if (action === 'authority' && path !== null) {
    throw invalidRequest('The authority read accepts no path.')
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
 * One controller need-you row mapped onto the panel's need-you row shape.
 * The controller's cross-Workspace read may also produce a derived major
 * repair-request approval row; it has no ticket wait kind, so it is shown as
 * a blocked row and never classified as an answer or a review. The Host's
 * `rowKind` / `hint` are passed through unchanged so the Client never has to
 * guess the row kind from an id prefix.
 */
function controllerNeedYouRow(row: PortfolioControllerNeedYouRow): {
  id: string
  feature: string
  title: string
  waitsFor: 'answer' | 'review' | 'blocked'
  execution: string
  workspace: string
  rowKind: PortfolioControllerNeedYouRow['rowKind']
  hint: string
  owner: PortfolioControllerNeedYouRow['owner']
} {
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
  }
}

/**
 * Answer the role-scoped need-you read. The controller receives the
 * cross-Workspace aggregate (with each row's Workspace root); a Domain Lead
 * receives its own bound Workspace's person-stage tickets only; every other
 * role (orchestrator, Worker, other) receives the empty result and reads no
 * ticket state.
 */
async function readPanelNeedYou(
  operations: WorkspaceOperations,
  taskOperations: TaskOperations,
  controller: PortfolioControllerOperations,
  agent: Agent,
  sessionId: string,
  signal: AbortSignal,
): Promise<unknown> {
  const listing = await operations.list()
  const { role } = await resolveWorkspacePanelSessionRoleContext(sessionId, listing.workspaces)
  if (role === 'controller') {
    const result = await controller.needYou({ agent, signal })
    return { workspace: '', tasks: result.tasks.map(controllerNeedYouRow) }
  }
  if (role === 'domain-lead') {
    return await taskOperations.needYou({ agent, signal })
  }
  return { workspace: '', tasks: [] }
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
    return await readPanelNeedYou(operations, taskOperations, controller, agent, query.sessionId, signal)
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
 *   calls its read-only cross-Workspace `needYou` and only for the controller.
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
): Promise<Response> {
  try {
    const query = parseQuery(new URL(request.url))
    const value = await executeRead(
      ctx, operations, initOperations, taskOperations, featureStates, repositories, runActivity, authority, controller, query, request.signal,
    )
    return successResponse(value)
  } catch (error) {
    if (error instanceof WorkspaceOperationError) {
      return errorResponse(statusForCode(error.code), error.code, error.message)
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
 *   its read-only cross-Workspace `needYou` and only for the controller role.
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
      ),
    }
    if (typeof scope.effect === 'function') {
      scope.effect(() => webServer.register(route), 'superagent-workbench: read-only panel route')
    } else {
      webServer.register(route)
    }
  })
}
