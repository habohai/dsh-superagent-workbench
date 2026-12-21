/**
 * The Domain Lead binding invariant, shared by the Host's writes and every
 * read that resolves a Session's own Workspace.
 *
 * A Domain Lead Session binds exactly one Workspace (1:1): at most one
 * Workspace record carries a given `planningSessionId`. The write paths
 * enforce it, and readers resolve through these helpers instead of taking the
 * first `find()` match, so an ambiguous legacy state names no Workspace at
 * all rather than showing a guessed one.
 */

/** The one binding fact a Workspace record or summary already carries. */
export interface BoundWorkspace {
  readonly planningSessionId?: string
}

/**
 * Every Workspace whose record names this Session as its Domain Lead, in the
 * input order. With the 1:1 invariant this is zero or one element; an
 * ambiguous legacy state (several bindings) is returned in full so callers
 * can fail closed instead of guessing.
 * @param workspaces - Workspace records or summaries to inspect.
 * @param sessionId - the Session id to resolve.
 * @returns the matching Workspaces; empty when the Session is not a Domain Lead.
 */
export function workspacesBoundToSession<T extends BoundWorkspace>(
  workspaces: readonly T[],
  sessionId: string,
): T[] {
  return workspaces.filter(workspace => workspace.planningSessionId === sessionId)
}

/**
 * The one Workspace bound to this Session.
 *
 * Under the 1:1 invariant there is at most one. A legacy state that still
 * binds several Workspaces to the same Session returns `undefined` instead of
 * the first match: no reader may guess which Workspace the Session serves.
 * @param workspaces - Workspace records or summaries to inspect.
 * @param sessionId - the Session id to resolve.
 * @returns the unique bound Workspace, or `undefined` when none or ambiguous.
 */
export function uniqueBoundWorkspace<T extends BoundWorkspace>(
  workspaces: readonly T[],
  sessionId: string,
): T | undefined {
  const bound = workspacesBoundToSession(workspaces, sessionId)
  return bound.length === 1 ? bound[0] : undefined
}
