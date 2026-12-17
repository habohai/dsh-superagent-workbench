/**
 * Browser-side Workspace operations.
 *
 * The panel never reads the filesystem or computes Workspace facts. Writes and
 * `init-claim` send a small JSON request to the Host session command through
 * the official Client `remote.commands` service and parse the command's JSON
 * text result; read-only overview/init-status requests may instead use the
 * Host's read-only HTTP route and fall back to that same command.
 */

import type { ClientCommandsRemote } from './types.js'
import { readWorkspacePanel } from './remote-read.js'
import type { WorkspaceReadTransport } from './remote-read.js'
import type {
  InitClaimResult,
  InitRange,
  InitSelectResult,
  InitStatusResult,
} from '../init-contract.js'
import { decodeWorkspaceCommandError } from '../workspace-error-contract.js'
import type { WorkspaceOperationErrorCode } from '../workspace-error-contract.js'

/** Slash command the Host registers for the panel. */
export const WORKSPACE_COMMAND_NAME = 'superagent-workspace'

/** Slash command the panel uses to stop the active run. */
export const WORKSPACE_RUN_COMMAND_NAME = 'superagent-run'

/** Panel request to stop the active run; the mode defaults to soft on the Host. */
export interface WorkspaceRunStopRequest {
  action: 'stop'
  mode?: 'soft' | 'hard'
  feature?: string
}

export interface WorkspaceSummary {
  root: string
  title: string
  initEligible: boolean
  origin: string
  mainSessionId?: string
  projectId?: string
  registered: boolean
}

export interface WorkspaceListResult {
  workspaces: WorkspaceSummary[]
}

export interface WorkspaceOverviewResult {
  workspaces: WorkspaceSummary[]
  init: InitStatusResult
}

export interface WorkspaceResult {
  workspace: WorkspaceSummary
}

/** What one person-stage ticket still waits for. */
export type NeedYouWaitingFor = 'answer' | 'review' | 'blocked'

/** One person-stage ticket row returned by the need-you read. */
export interface NeedYouTaskRow {
  id: string
  feature: string
  title: string
  waitsFor: NeedYouWaitingFor
  execution: string
}

/** Result of the read-only need-you action. */
export interface NeedYouResult {
  workspace: string
  tasks: NeedYouTaskRow[]
}

/** The one persistent Portfolio Controller Session, ensured by the panel entry. */
export interface ControllerSessionResult {
  sessionId: string
  name: string
  created: boolean
  prompted: boolean
  workspaceBound: false
  message: string
}

/** The four person-stage row kinds the panel distinguishes. */
export type NeedYouKind = 'review' | 'blocked' | 'failed' | 'needs-decision'

/**
 * Classify one person-stage row. `waitsFor` alone merges blocked and failed;
 * the ticket execution state tells them apart.
 * @param task - person-stage row fields.
 * @returns the panel kind for that row.
 */
export function needYouKind(task: Pick<NeedYouTaskRow, 'waitsFor' | 'execution'>): NeedYouKind {
  if (task.waitsFor === 'answer') return 'needs-decision'
  if (task.waitsFor === 'review') return 'review'
  return task.execution === 'failed' ? 'failed' : 'blocked'
}

function isNeedYouTaskRow(value: unknown): value is NeedYouTaskRow {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return typeof row.id === 'string'
    && typeof row.feature === 'string'
    && typeof row.title === 'string'
    && (row.waitsFor === 'answer' || row.waitsFor === 'review' || row.waitsFor === 'blocked')
    && typeof row.execution === 'string'
}

/**
 * Read the need-you result shape from one command result.
 * @param value - parsed command result.
 * @returns the current Workspace root and its person-stage rows.
 */
export function readNeedYou(value: unknown): NeedYouResult {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as { workspace?: unknown; tasks?: unknown }
    if (typeof record.workspace === 'string' && Array.isArray(record.tasks)
      && record.tasks.every(isNeedYouTaskRow)) {
      return { workspace: record.workspace, tasks: record.tasks }
    }
  }
  throw new WorkspaceClientError(
    'Unexpected response from the need-you operation.',
    'unexpectedNeedYou',
  )
}

/**
 * Read the controller-session shape from one command result.
 * @param value - parsed command result.
 * @returns the one persistent Portfolio Controller Session identity.
 */
export function readControllerSession(value: unknown): ControllerSessionResult {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as { sessionId?: unknown }
    if (typeof record.sessionId === 'string' && record.sessionId !== '') {
      return value as ControllerSessionResult
    }
  }
  throw new WorkspaceClientError(
    'Unexpected response from the Portfolio Controller session operation.',
    'unexpectedController',
  )
}

export interface WorkspaceRequest {
  action:
    | 'list'
    | 'overview'
    | 'inspect'
    | 'create'
    | 'import'
    | 'enter'
    | 'release'
    | 'init-status'
    | 'init-claim'
    | 'init-select'
    | 'need-you'
    | 'controller-session'
  path?: string
  title?: string
  takeover?: boolean
  range?: InitRange
  requirementSource?: string
}

/** Failure reported by the Client-side Workspace bridge. */
export type WorkspaceClientErrorCode =
  | 'noSession'
  | 'commandUnavailable'
  | 'commandNotRegistered'
  | 'unexpectedList'
  | 'unexpectedOverview'
  | 'unexpectedStatus'
  | 'unexpectedNeedYou'
  | 'unexpectedController'
  | 'unexpectedClaim'
  | 'unexpectedSelect'

export class WorkspaceClientError extends Error {
  constructor(
    message: string,
    readonly code?: WorkspaceClientErrorCode,
    readonly hostCode?: WorkspaceOperationErrorCode,
  ) {
    super(message)
    this.name = 'WorkspaceClientError'
  }
}

/**
 * Call the plugin's Host session command for the receiving Session.
 * @param commands - Client `remote.commands` face.
 * @param sessionId - Session the panel belongs to; the Host resolves the actor.
 * @param request - explicit operation and its user-provided fields.
 * @returns the command's parsed JSON success value.
 */
async function runHostCommand(
  commands: ClientCommandsRemote | undefined,
  sessionId: string | undefined,
  commandName: string,
  request: unknown,
): Promise<unknown> {
  if (sessionId === undefined || sessionId === '') {
    throw new WorkspaceClientError('Open a Session to use Superagent Workbench.', 'noSession')
  }
  if (commands === undefined) {
    throw new WorkspaceClientError('The Superagent Workbench Host command is unavailable in this Client.', 'commandUnavailable')
  }
  const result = await commands.execute(
    sessionId,
    `/${commandName} ${JSON.stringify(request)}`,
    [],
  )
  if (!result.ok) {
    throw new WorkspaceClientError(`${result.error.code}: ${result.error.message}`)
  }
  if (result.value === undefined) {
    throw new WorkspaceClientError('The Superagent Workbench Host command is not registered.', 'commandNotRegistered')
  }
  if (result.value.result.kind === 'error') {
    const hostError = decodeWorkspaceCommandError(result.value.result.text)
    if (hostError !== undefined) {
      throw new WorkspaceClientError(hostError.message, undefined, hostError.code)
    }
    throw new WorkspaceClientError(result.value.result.text)
  }
  const text = result.value.result.text ?? ''
  if (text === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new WorkspaceClientError(text)
  }
}

/**
 * Call the plugin's Host session command for the receiving Session.
 * @param commands - Client `remote.commands` face.
 * @param sessionId - Session the panel belongs to; the Host resolves the actor.
 * @param request - explicit operation and its user-provided fields.
 * @returns the command's parsed JSON success value.
 */
export async function runWorkspaceCommand(
  commands: ClientCommandsRemote | undefined,
  sessionId: string | undefined,
  request: WorkspaceRequest,
): Promise<unknown> {
  return await runHostCommand(commands, sessionId, WORKSPACE_COMMAND_NAME, request)
}

/**
 * Call the Host run-control command used by the panel's stop entry.
 * @param commands - Client `remote.commands` face.
 * @param sessionId - Session the panel belongs to; the Host resolves the actor.
 * @param request - stop request with an explicit optional mode.
 * @returns the command's parsed JSON success value.
 */
export async function runWorkspaceRunCommand(
  commands: ClientCommandsRemote | undefined,
  sessionId: string | undefined,
  request: WorkspaceRunStopRequest,
): Promise<unknown> {
  return await runHostCommand(commands, sessionId, WORKSPACE_RUN_COMMAND_NAME, request)
}

/**
 * Run one panel request. Read-only `overview` and `init-status` requests first
 * use the Host's read route when the Client has a transport; every write and
 * `init-claim` never goes through that route.
 * @param commands - Client `remote.commands` face.
 * @param sessionId - Session the panel belongs to.
 * @param request - explicit operation and its user-provided fields.
 * @param readTransport - optional read-only route transport.
 * @returns the operation's parsed JSON success value.
 */
export async function runWorkspaceRequest(
  commands: ClientCommandsRemote | undefined,
  sessionId: string | undefined,
  request: WorkspaceRequest,
  readTransport?: WorkspaceReadTransport,
): Promise<unknown> {
  if (sessionId === undefined || sessionId === '') {
    throw new WorkspaceClientError('Open a Session to use Superagent Workbench.', 'noSession')
  }
  if (readTransport !== undefined
    && (request.action === 'overview' || request.action === 'init-status' || request.action === 'need-you')) {
    const outcome = await readWorkspacePanel(readTransport, sessionId, {
      action: request.action,
      ...(request.path === undefined ? {} : { path: request.path }),
    })
    if (outcome.kind === 'value') return outcome.value
    if (outcome.kind === 'error') {
      throw new WorkspaceClientError(outcome.message, undefined, outcome.hostCode)
    }
  }
  return await runWorkspaceCommand(commands, sessionId, request)
}

/**
 * Read the list shape from one command result.
 * @param value - parsed command result.
 * @returns the Workspace summaries.
 */
export function readWorkspaceList(value: unknown): WorkspaceSummary[] {
  if (value !== null && typeof value === 'object' && 'workspaces' in value) {
    const workspaces = value.workspaces
    if (Array.isArray(workspaces)) return workspaces as WorkspaceSummary[]
  }
  throw new WorkspaceClientError('Unexpected response from the Workspace list operation.', 'unexpectedList')
}

/**
 * Read the combined Workspace list and bound-init status shape from one
 * command result.
 * @param value - parsed command result.
 * @returns the Workspace summaries and the bound init status.
 */
export function readWorkspaceOverview(value: unknown): WorkspaceOverviewResult {
  if (value !== null && typeof value === 'object') {
    const record = value as { workspaces?: unknown; init?: unknown }
    try {
      return {
        workspaces: readWorkspaceList({ workspaces: record.workspaces }),
        init: readInitStatus(record.init),
      }
    } catch {
      // Report one stable overview error for either malformed half.
    }
  }
  throw new WorkspaceClientError(
    'Unexpected response from the Workspace overview operation.',
    'unexpectedOverview',
  )
}

/**
 * Read the initialization status shape from one command result.
 * @param value - parsed command result.
 * @returns initialization status.
 */
export function readInitStatus(value: unknown): InitStatusResult {
  if (value !== null && typeof value === 'object' && 'found' in value) {
    const found = (value as { found?: unknown }).found
    if (typeof found === 'boolean') return value as InitStatusResult
  }
  throw new WorkspaceClientError('Unexpected response from the initialization status operation.', 'unexpectedStatus')
}

/**
 * Read the initialization claim shape from one command result.
 * @param value - parsed command result.
 * @returns claim result.
 */
export function readInitClaim(value: unknown): InitClaimResult {
  if (value !== null && typeof value === 'object'
    && typeof (value as { found?: unknown }).found === 'boolean'
    && typeof (value as { claimed?: unknown }).claimed === 'boolean') {
    return value as InitClaimResult
  }
  throw new WorkspaceClientError('Unexpected response from the initialization claim operation.', 'unexpectedClaim')
}

/**
 * Read the initialization selection shape from one command result.
 * @param value - parsed command result.
 * @returns selection result.
 */
export function readInitSelect(value: unknown): InitSelectResult {
  if (value !== null && typeof value === 'object'
    && (value as { status?: unknown }).status === 'selected'
    && typeof (value as { range?: unknown }).range === 'number') {
    return value as InitSelectResult
  }
  throw new WorkspaceClientError('Unexpected response from the initialization selection operation.', 'unexpectedSelect')
}
