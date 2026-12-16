/**
 * Browser-side Workspace operations.
 *
 * The panel never reads the filesystem or computes Workspace facts. It sends a
 * small JSON request to the Host session command through the official Client
 * `remote.commands` service and parses the command's JSON text result.
 */

import type { ClientCommandsRemote } from './types.js'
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
export async function runWorkspaceCommand(
  commands: ClientCommandsRemote | undefined,
  sessionId: string | undefined,
  request: WorkspaceRequest,
): Promise<unknown> {
  if (sessionId === undefined || sessionId === '') {
    throw new WorkspaceClientError('Open a Session to use Superagent Workbench.', 'noSession')
  }
  if (commands === undefined) {
    throw new WorkspaceClientError('The Superagent Workbench Host command is unavailable in this Client.', 'commandUnavailable')
  }
  const result = await commands.execute(
    sessionId,
    `/${WORKSPACE_COMMAND_NAME} ${JSON.stringify(request)}`,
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
