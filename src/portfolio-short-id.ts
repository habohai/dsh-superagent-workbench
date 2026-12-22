/**
 * The one shared formatter for a Workbench `(workspace, feature)` pair label.
 *
 * `/workspace-dispatch` names a requirement `{workspaceTitle}.{feature}`: the
 * Workspace display title, never a directory path. Every console / command
 * surface that shows a pair must call this module instead of concatenating
 * its own workspace + feature string, so the two can never drift apart again.
 *
 * Fallback: a title is unusable when it is absent or empty (an older Host
 * response) or when two known Workspaces share it. A duplicate title is the
 * same ambiguity `/workspace-dispatch` reports for a short id: it cannot
 * identify one Workspace. In both cases the formatter uses the canonical
 * Workspace root in the same `{root}.{feature}` shape, exactly like the
 * dispatch ambiguity report shows a full root. No information is lost and two
 * different Workspaces never collapse onto the same display label.
 *
 * The `workspaces` argument must therefore be every known Workspace the caller
 * has read, not only the one owning the pair, or a duplicate title could be
 * missed. A caller with an older response that carries no titles at all simply
 * gets the root fallback.
 */

/** One known Workspace: the canonical root and its (optional) display title. */
export interface PortfolioShortIdWorkspace {
  readonly root: string
  /** Workspace display title; absent or empty on an older Host response. */
  readonly title?: string
}

/** One `(workspace, feature)` pair, addressed by the Workspace root. */
export interface PortfolioShortIdPair {
  /** Canonical Workspace root. */
  readonly workspace: string
  /** Feature directory name under `.scratch/`. */
  readonly feature: string
}

function workspaceTitleOf(workspace: PortfolioShortIdWorkspace): string {
  return typeof workspace.title === 'string' ? workspace.title.trim() : ''
}

/**
 * The unique display title of one Workspace, or `undefined` when the root
 * fallback must be used.
 *
 * A title counts only when the root is known, the title is non-empty, and
 * exactly one distinct known root carries that same title.
 * @param workspaceRoot - canonical root looked up in `workspaces`.
 * @param workspaces - every known Workspace the caller has read.
 * @returns the usable title, or `undefined` for the root fallback.
 */
export function portfolioShortIdWorkspaceTitle(
  workspaceRoot: string,
  workspaces: readonly PortfolioShortIdWorkspace[],
): string | undefined {
  const own = workspaces.find(workspace => workspace.root === workspaceRoot)
  if (own === undefined) return undefined
  const title = workspaceTitleOf(own)
  if (title === '') return undefined
  const rootsWithTitle = new Set<string>()
  for (const workspace of workspaces) {
    if (workspaceTitleOf(workspace) === title) rootsWithTitle.add(workspace.root)
  }
  return rootsWithTitle.size === 1 ? title : undefined
}

/**
 * Format one pair exactly like the `/workspace-dispatch` short id.
 * @param pair - the Workspace root and feature directory name.
 * @param workspaces - every known Workspace the caller has read.
 * @returns `{workspaceTitle}.{feature}`, or `{root}.{feature}` on a
 * missing / duplicate title (see the module comment for the fallback).
 */
export function portfolioShortId(
  pair: PortfolioShortIdPair,
  workspaces: readonly PortfolioShortIdWorkspace[],
): string {
  const title = portfolioShortIdWorkspaceTitle(pair.workspace, workspaces)
  return `${title ?? pair.workspace}.${pair.feature}`
}
