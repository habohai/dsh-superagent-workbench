/**
 * Plugin-tool visibility policy for top-level Sessions.
 *
 * The Workspace binding decides whether a top-level Session is a Domain Lead
 * or an ordinary unbound Session. The Portfolio Controller and every
 * subagent-origin role have their own policies; this table covers only the
 * remaining top-level Sessions. Both the model-facing `tools.restrict` deny
 * mask and the direct-call guard read this one table, so they cannot drift.
 *
 * Only the plugin's `superagent_*` namespace is governed here. DSH native
 * tools and tools supplied by other providers stay outside these masks.
 */

/** Top-level roles whose visible tool set changes with the Workspace binding. */
export type TopLevelToolRole = 'domain-lead' | 'ordinary'

/**
 * Plugin tools a Domain Lead may use. The Portfolio Controller tool, the run
 * loop, and Worker dispatch belong to other roles and are deliberately absent.
 */
export const DOMAIN_LEAD_PLUGIN_TOOL_ALLOWLIST = [
  'superagent_workspace',
  'superagent_task',
  'superagent_task_packet',
  'superagent_status',
  'superagent_hygiene',
  'superagent_context',
  'superagent_context_brief',
  'superagent_review',
  'superagent_init',
  'superagent_retro',
  'superagent_notify',
  'superagent_contract_tag',
  'superagent_repair',
  'superagent_git',
  'superagent_repository',
  'superagent_recover',
] as const

/** The one role table. Visibility masks and denial guards both derive from it. */
export const TOP_LEVEL_PLUGIN_TOOL_POLICY: Readonly<Record<TopLevelToolRole, ReadonlySet<string>>> = {
  'domain-lead': new Set(DOMAIN_LEAD_PLUGIN_TOOL_ALLOWLIST),
  ordinary: new Set(),
}

/**
 * Whether a tool name belongs to the plugin's model-facing namespace.
 * @param name - tool name from the registry or a tool call.
 * @returns true for every `superagent_*` tool, including future registrations.
 */
export function isSuperagentPluginTool(name: string): boolean {
  return name.startsWith('superagent_')
}

/**
 * Derive the top-level role from the current Workspace binding membership.
 * @param isDomainLead - whether the Session is bound as a Domain Lead.
 * @returns the role whose plugin-tool policy applies.
 */
export function topLevelToolRole(isDomainLead: boolean): TopLevelToolRole {
  return isDomainLead ? 'domain-lead' : 'ordinary'
}

/**
 * Compute the plugin-tool deny mask for a registered tool list.
 * @param role - current top-level role.
 * @param registeredNames - tool names currently present in the Host.
 * @returns every registered plugin tool outside the role's table.
 */
export function topLevelDeniedPluginTools(
  role: TopLevelToolRole,
  registeredNames: Iterable<string>,
): string[] {
  const allowed = TOP_LEVEL_PLUGIN_TOOL_POLICY[role]
  return [...registeredNames].filter(name => isSuperagentPluginTool(name) && !allowed.has(name))
}

/**
 * Decide whether a direct call is outside the top-level Session's role.
 * @param role - current top-level role.
 * @param toolName - name of the tool the model is trying to call.
 * @returns the denial, or undefined when the role may call the tool.
 */
export function topLevelToolDenial(
  role: TopLevelToolRole,
  toolName: string,
): { reason: string; info: { name: string; code: string } } | undefined {
  if (!isSuperagentPluginTool(toolName) || TOP_LEVEL_PLUGIN_TOOL_POLICY[role].has(toolName)) {
    return undefined
  }
  // Keep the refusal actionable for the three role-owned tools: a Domain Lead
  // may only hand dispatch to the Portfolio Controller and cannot impersonate
  // either the controller's authorization or the delegated run's execution.
  const roleGuidance = role !== 'domain-lead'
    ? ''
    : toolName === 'superagent_portfolio'
      ? ' Scheduling and run authorization belong to the Portfolio Controller; only the Portfolio Controller schedules across Workspaces and issues run grants.'
      : toolName === 'superagent_run'
        ? ' The Portfolio Controller issues and delegates run grants; the delegated Run Orchestrator executes the run.'
        : toolName === 'superagent_worker'
          ? ' Worker dispatch belongs to the delegated Run Orchestrator after the Portfolio Controller authorizes the run.'
          : ''
  return {
    reason: role === 'domain-lead'
      ? `Superagent plugin tool ${JSON.stringify(toolName)} is not available to a Workspace Domain Lead.${roleGuidance}`
      : `Superagent plugin tools are not available to an ordinary unbound Session (${JSON.stringify(toolName)}).`,
    info: {
      name: 'SuperagentError',
      code: role === 'domain-lead'
        ? 'DOMAIN_LEAD_TOOL_NOT_ALLOWED'
        : 'ORDINARY_SESSION_PLUGIN_TOOL_FORBIDDEN',
    },
  }
}
