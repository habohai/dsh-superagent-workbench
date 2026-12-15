/**
 * Browser-side Workspace operations.
 *
 * The panel never reads the filesystem or computes Workspace facts. It sends a
 * small JSON request to the Host session command through the official Client
 * `remote.commands` service and parses the command's JSON text result.
 */

import type { ClientCommandsRemote } from './types.js'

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

export interface WorkspaceResult {
  workspace: WorkspaceSummary
}

export interface WorkspaceRequest {
  action: 'list' | 'inspect' | 'create' | 'import' | 'enter' | 'release'
  path?: string
  title?: string
  takeover?: boolean
}

/** Failure reported by the Client-side Workspace bridge. */
export class WorkspaceClientError extends Error {
  constructor(message: string) {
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
    throw new WorkspaceClientError('Open a Session to use Superagent Workbench.')
  }
  if (commands === undefined) {
    throw new WorkspaceClientError('The Superagent Workbench Host command is unavailable in this Client.')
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
    throw new WorkspaceClientError('The Superagent Workbench Host command is not registered.')
  }
  if (result.value.result.kind === 'error') {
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
  throw new WorkspaceClientError('Unexpected response from the Workspace list operation.')
}
