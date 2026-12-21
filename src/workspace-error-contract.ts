/**
 * Shared Host/Client contract for Workspace operation failures returned by
 * the panel's session command. Keep this module free of Node-only imports so
 * the browser bundle can use the same codes and envelope helpers.
 */

/** Stable failure codes the panel and tool paths can act on. */
export const WORKSPACE_OPERATION_ERROR_CODES = [
  'invalid-request',
  'invalid-path',
  'workspace-not-found',
  'workspace-exists',
  'workspace-title-duplicate',
  'layout-invalid',
  'session-required',
  'session-not-live',
  'worker-not-eligible',
  'orchestrator-scope-missing',
  'user-action-required',
  'not-main-session',
  'repository-add-invalid',
  'repository-add-conflict',
  'repository-add-failed',
  'repository-add-branch-mismatch',
  'repository-not-in-table',
  'repository-referenced',
  'repository-worktree-dirty',
  'repository-worktree-invalid',
  'repository-table-conflict',
  'repository-remove-failed',
  'requirement-not-found',
  'requirement-not-runnable',
  'requirement-handoff-failed',
] as const

/** Stable failure code carried by a Workspace operation failure. */
export type WorkspaceOperationErrorCode = typeof WORKSPACE_OPERATION_ERROR_CODES[number]

/** Error envelope the panel command returns for a typed Workspace failure. */
export interface WorkspaceCommandErrorEnvelope {
  readonly error: {
    readonly code: WorkspaceOperationErrorCode
    readonly message: string
  }
}

/** Whether a wire value is one of the stable Workspace operation codes. */
export function isWorkspaceOperationErrorCode(value: unknown): value is WorkspaceOperationErrorCode {
  return typeof value === 'string'
    && (WORKSPACE_OPERATION_ERROR_CODES as readonly string[]).includes(value)
}

/**
 * Serialize a typed Workspace failure for the panel command. The original
 * Host message is retained for English display and for diagnostics.
 */
export function encodeWorkspaceCommandError(code: WorkspaceOperationErrorCode, message: string): string {
  const envelope: WorkspaceCommandErrorEnvelope = { error: { code, message } }
  return JSON.stringify(envelope)
}

/** Decoded well-formed envelope; codes unknown to this client carry no code. */
export interface DecodedWorkspaceCommandError {
  readonly code?: WorkspaceOperationErrorCode
  readonly message: string
}

/**
 * Read a panel command error envelope. A well-formed envelope with a future
 * code still yields its original message; non-JSON or malformed text returns
 * undefined so callers can keep the Host's original error text.
 */
export function decodeWorkspaceCommandError(text: string): DecodedWorkspaceCommandError | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || !('error' in parsed)) return undefined
  const error = (parsed as { error?: unknown }).error
  if (error === null || typeof error !== 'object') return undefined
  const code = (error as { code?: unknown }).code
  const message = (error as { message?: unknown }).message
  if (typeof code !== 'string' || typeof message !== 'string') return undefined
  return isWorkspaceOperationErrorCode(code) ? { code, message } : { message }
}
