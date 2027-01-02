/**
 * Worker tool/skill policy enforcement.
 *
 * A formal Worker is a fresh subagent-origin Agent. Its own scope gets the
 * Task Packet allowlist through `tools.restrict`/`guard`; auxiliary subagents
 * it starts do not inherit that scope restriction automatically, so the guard
 * and mask are also applied to every tracked descendant by Session lineage.
 * Plugin Task/Context/init/orchestration tools and skills are denied for every
 * subagent-origin Agent, tracked or not.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SkillRegistry } from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-working-directory'
import {
  WORKSPACE_DISPATCH_SKILL_NAME,
  WORKSPACE_GRILL_WITH_DOCS_SKILL_NAME,
  WORKSPACE_INIT_SKILL_NAME,
  WORKSPACE_REPORT_BUG_SKILL_NAME,
  WORKSPACE_RETRO_SKILL_NAME,
  WORKSPACE_TO_SPEC_SKILL_NAME,
  WORKSPACE_TO_TICKETS_SKILL_NAME,
} from './skills.js'
import { WORKSPACE_REPAIR_SKILL_NAME } from './repair-command.js'
import {
  ORCHESTRATOR_TOOL_ALLOWLIST,
  orchestratorScopes,
  orchestratorToolDenial,
} from './orchestrator.js'
import {
  PORTFOLIO_CONTROLLER_TOOL_ALLOWLIST,
  portfolioControllerScopes,
  portfolioControllerToolDenial,
  refreshPortfolioControllerScopes,
} from './portfolio-controller.js'
import {
  topLevelDeniedPluginTools,
  topLevelToolDenial,
  topLevelToolRole,
  type TopLevelToolRole,
} from './top-level-tool-policy.js'

/** Plugin skill ids that must never be available to Workers. */
export const PLUGIN_SKILL_IDS = [
  WORKSPACE_INIT_SKILL_NAME,
  WORKSPACE_DISPATCH_SKILL_NAME,
  WORKSPACE_GRILL_WITH_DOCS_SKILL_NAME,
  WORKSPACE_TO_SPEC_SKILL_NAME,
  WORKSPACE_TO_TICKETS_SKILL_NAME,
  WORKSPACE_REPORT_BUG_SKILL_NAME,
  WORKSPACE_RETRO_SKILL_NAME,
  WORKSPACE_REPAIR_SKILL_NAME,
] as const

/**
 * Tools a read-only auxiliary reviewer may call. The reviewer has no Task
 * ticket and is never a formal Worker; it may only read the Workspace and
 * return a structured result. Writes, shell, subagents, skills, and every
 * plugin tool stay hidden and guarded.
 */
export const REVIEWER_READ_ONLY_TOOLS = ['read', 'glob', 'grep'] as const

const PLUGIN_SKILL_SET = new Set<string>(PLUGIN_SKILL_IDS)

/**
 * Whether a skill id belongs to a Superagent plugin orchestration/init skill.
 * @param name - skill id to check.
 * @returns true for plugin-owned skills denied to Workers.
 */
export function isPluginSkillId(name: string): boolean {
  return PLUGIN_SKILL_SET.has(name)
}

/** The Task Packet tool/skill allowlist assigned to one Worker tree. */
export interface WorkerToolPolicy {
  readonly allowedTools: ReadonlySet<string>
  readonly allowedSkills: ReadonlySet<string>
}

/** Durable Workspace binding membership consumed by the top-level role policy. */
export interface TopLevelToolRoleSource {
  /** Every Session id currently bound as a Workspace Domain Lead. */
  domainLeadSessionIds(): Promise<readonly string[]>
  /** Observe a durable binding change; the listener re-reads membership. */
  onDomainLeadChange(listener: () => void | Promise<void>): () => void
}

/** Operation surface used by Worker dispatch and the policy guards. */
export interface WorkerPolicyRegistry {
  /** Reserve a policy for the pre-minted Worker Session id before launch. */
  registerRootWorker(workerId: string, policy: WorkerToolPolicy): void
  /** Drop a reserved policy when launch fails before the Worker is published. */
  discardWorker(workerId: string): void
  /**
   * Reserve a read-only auxiliary reviewer policy for the pre-minted Session
   * id. The reviewer is not a Worker and gets no Task ticket; it is limited to
   * the read-only tool allowlist.
   */
  registerReadOnlyReviewer(reviewerId: string, allowedTools: readonly string[]): void
  /** Drop a reserved reviewer policy when launch fails before publication. */
  discardReadOnlyReviewer(reviewerId: string): void
  /**
   * Re-read Workspace bindings and refresh every live top-level Session. The
   * plugin calls this once after every plugin tool has been registered; a
   * binding change calls it again through the role source listener.
   */
  refreshTopLevelToolRoles(): Promise<void>
}

const WORKER_SKILL_SHADOW_CONTENT = 'This Superagent plugin skill is not available to Worker subagents.'

function requestedSkillName(args: unknown): string | undefined {
  if (args === null || typeof args !== 'object') return undefined
  const name = (args as { name?: unknown }).name
  return typeof name === 'string' ? name : undefined
}

/**
 * Create the Worker policy registry and install its Host listeners and guards.
 * @param ctx - real DSH Host context.
 * @param roleSource - durable binding membership for Domain Lead / ordinary
 * top-level Sessions. Omit only in isolated policy tests.
 * @returns the registry used by Worker operations.
 */
export function createWorkerPolicyRegistry(
  ctx: Context,
  roleSource?: TopLevelToolRoleSource,
): WorkerPolicyRegistry {
  const policies = new Map<string, WorkerToolPolicy>()
  const pendingRoots = new Map<string, WorkerToolPolicy>()
  const pendingReviewers = new Map<string, WorkerToolPolicy>()
  const reviewerAgents = new Set<string>()
  interface InstalledRestriction {
    readonly agent: Agent
    readonly policy: WorkerToolPolicy
    readonly release: () => void
    readonly deny: ReadonlySet<string>
  }
  const restrictions = new Map<string, InstalledRestriction>()
  interface InstalledTopLevelRestriction {
    readonly agent: Agent
    readonly role: TopLevelToolRole
    readonly release: () => void
    readonly deny: ReadonlySet<string>
  }
  const topLevelRestrictions = new Map<string, InstalledTopLevelRestriction>()
  let domainLeadSessionIds = new Set<string>()
  /** Re-entrancy latch: our own restrict/release calls emit `tools/change`. */
  let updatingRestrictions = false
  const skillShadows = new Map<string, (() => void)[]>()
  const shadowNames = new Map<string, Set<string>>()

  function cleanupAgent(agentId: string): void {
    const restriction = restrictions.get(agentId)
    if (restriction !== undefined) {
      restrictions.delete(agentId)
      try {
        restriction.release()
      } catch (error) {
        ctx.logger.warn('superagent: releasing Worker tool restriction failed: %o', error)
      }
    }
    const topLevelRestriction = topLevelRestrictions.get(agentId)
    if (topLevelRestriction !== undefined) {
      topLevelRestrictions.delete(agentId)
      try {
        topLevelRestriction.release()
      } catch (error) {
        ctx.logger.warn('superagent: releasing top-level tool restriction failed: %o', error)
      }
    }
    const shadows = skillShadows.get(agentId)
    if (shadows !== undefined) {
      skillShadows.delete(agentId)
      for (const dispose of shadows) {
        try {
          dispose()
        } catch (error) {
          ctx.logger.warn('superagent: releasing Worker skill shadow failed: %o', error)
        }
      }
    }
    shadowNames.delete(agentId)
    policies.delete(agentId)
    pendingRoots.delete(agentId)
    pendingReviewers.delete(agentId)
    reviewerAgents.delete(agentId)
  }

  async function applySkillShadows(
    agent: Agent,
    agentId: string,
    policy: WorkerToolPolicy | undefined,
  ): Promise<void> {
    // Agent-scoped registration needs a context that declares the skills
    // service; inject() gives us that scoped context while preserving the
    // Agent's scope key, so the shadow lands in the nearest layer and wins
    // over a same-name global plugin/project skill.
    let scoped: SkillRegistry | undefined
    try {
      const fiber = agent.ctx.inject(['skills'], scope => {
        scoped = scope.skills
      })
      await fiber
    } catch (error) {
      ctx.logger.warn(`superagent: scoped skills unavailable for Worker ${agentId}: %o`, error)
      return
    }
    if (scoped === undefined) return
    const skills = scoped
    const names = shadowNames.get(agentId) ?? new Set<string>()
    shadowNames.set(agentId, names)
    const shadow = (name: string): void => {
      if (names.has(name)) return
      names.add(name)
      try {
        const dispose = skills.register({
          name,
          description: `Superagent Worker-scoped shadow for skill ${name} (unavailable to this Worker).`,
          source: 'runtime',
          content: WORKER_SKILL_SHADOW_CONTENT,
          invocation: { modelInvocable: false, userInvocable: false },
        })
        const shadows = skillShadows.get(agentId) ?? []
        shadows.push(dispose)
        skillShadows.set(agentId, shadows)
      } catch (error) {
        ctx.logger.warn(`superagent: hiding skill ${name} from Worker ${agentId} failed: %o`, error)
      }
    }
    for (const name of PLUGIN_SKILL_IDS) shadow(name)
    if (policy !== undefined) {
      try {
        const cwd = ctx.workingDirectory.get(agent.session)
        const visible = await skills.list({
          scope: agent,
          ...(typeof cwd === 'string' && cwd !== '' ? { cwd } : {}),
        })
        for (const skill of visible) {
          if (isPluginSkillId(skill.name)) continue
          if (policy.allowedSkills.has(skill.name)) continue
          shadow(skill.name)
        }
      } catch (error) {
        ctx.logger.warn(`superagent: hiding unassigned skills from Worker ${agentId} failed: %o`, error)
      }
    }
  }

  function applyToolPolicy(agent: Agent, agentId: string, policy: WorkerToolPolicy): void {
    if (updatingRestrictions) return
    updatingRestrictions = true
    try {
      // DSH tool providers can register (or finish mounting preset rows) after
      // `agent/created`, and `tools.restrict({ deny })` only names the tools
      // known when it is installed. Keep a cumulative deny set of every
      // non-allowlisted tool this Agent has been seen to offer and reinstall
      // the restriction on every registry change, so a late registration can
      // never widen the model-visible list beyond the role allowlist. A deny
      // keeps the restriction active even when it is still empty: tools
      // arriving after this point are caught by the next `tools/change`.
      const existing = restrictions.get(agentId)
      const deny = new Set(existing?.deny ?? [])
      const names = new Set<string>()
      try {
        for (const definition of ctx.tools.getAll()) names.add(definition.name)
      } catch (error) {
        ctx.logger.warn('superagent: reading global tools for Worker restriction failed: %o', error)
      }
      try {
        for (const definition of ctx.tools.getAll(agent)) names.add(definition.name)
      } catch (error) {
        ctx.logger.warn('superagent: reading Worker tools for restriction failed: %o', error)
      }
      for (const name of names) {
        if (name !== 'run_code' && !policy.allowedTools.has(name)) deny.add(name)
      }
      if (existing !== undefined && deny.size === existing.deny.size) return
      let release: () => void
      try {
        // Install the stricter filter before lifting the previous one so the
        // Agent is never unrestricted, even transiently.
        release = agent.ctx.tools.restrict({ deny: [...deny] })
      } catch (error) {
        ctx.logger.warn('superagent: restricting Worker tools failed: %o', error)
        return
      }
      if (existing !== undefined) {
        try {
          existing.release()
        } catch (error) {
          ctx.logger.warn('superagent: releasing superseded Worker tool restriction failed: %o', error)
        }
      }
      restrictions.set(agentId, { agent, policy, release, deny })
    } finally {
      updatingRestrictions = false
    }
  }

  function sameDenySet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
    if (left.size !== right.size) return false
    for (const name of left) {
      if (!right.has(name)) return false
    }
    return true
  }

  /**
   * Keep only the top-level role's plugin tools model-visible. The deny mask
   * names the plugin namespace alone; the DSH native tool list stays intact.
   * Coverage is cumulative only through `tools/change`, which recomputes the
   * set from the registry, so a late `superagent_*` registration is handled.
   */
  function applyTopLevelToolPolicy(agent: Agent, agentId: string, role: TopLevelToolRole): void {
    if (updatingRestrictions) return
    updatingRestrictions = true
    try {
      // Short-term compatibility seam for legacy Host conformance fixtures:
      // they explicitly register an orchestrator scope on a top-level Session
      // so they can drive the run loop. Production run orchestrators are
      // subagent-origin and restored only for subagent Sessions. Keep this
      // scope requirement narrow and do not extend it to real Domain Leads.
      if (portfolioControllerScopes.has(agentId) || orchestratorScopes.has(agentId)) {
        const existing = topLevelRestrictions.get(agentId)
        if (existing !== undefined) {
          topLevelRestrictions.delete(agentId)
          try {
            existing.release()
          } catch (error) {
            ctx.logger.warn('superagent: releasing a superseded top-level role restriction failed: %o', error)
          }
        }
        return
      }
      const names = new Set<string>()
      try {
        for (const definition of ctx.tools.getAll()) names.add(definition.name)
      } catch (error) {
        ctx.logger.warn('superagent: reading global tools for the top-level role restriction failed: %o', error)
      }
      try {
        for (const definition of ctx.tools.getAll(agent)) names.add(definition.name)
      } catch (error) {
        ctx.logger.warn('superagent: reading Session tools for the top-level role restriction failed: %o', error)
      }
      const deny = new Set(topLevelDeniedPluginTools(role, names))
      const existing = topLevelRestrictions.get(agentId)
      if (existing !== undefined && existing.role === role && sameDenySet(existing.deny, deny)) return
      let release: () => void
      try {
        // Install the new mask before lifting the old one so the Session is
        // never unrestricted even transiently during elevation or demotion.
        release = agent.ctx.tools.restrict({ deny: [...deny] })
      } catch (error) {
        ctx.logger.warn('superagent: restricting top-level Session tools failed: %o', error)
        return
      }
      if (existing !== undefined) {
        try {
          existing.release()
        } catch (error) {
          ctx.logger.warn('superagent: releasing superseded top-level tool restriction failed: %o', error)
        }
      }
      topLevelRestrictions.set(agentId, { agent, role, release, deny })
    } finally {
      updatingRestrictions = false
    }
  }

  let topLevelRefreshQueue: Promise<void> = Promise.resolve()

  function refreshTopLevelToolRoles(): Promise<void> {
    const next = topLevelRefreshQueue.catch(() => undefined).then(async () => {
      const ids = roleSource === undefined ? [] : await roleSource.domainLeadSessionIds()
      domainLeadSessionIds = new Set(ids.map(String))
      for (const agent of ctx.agents.list()) {
        const agentId = String(agent.id)
        if (agent.session.header.origin === 'subagent') continue
        applyTopLevelToolPolicy(agent, agentId, topLevelToolRole(domainLeadSessionIds.has(agentId)))
      }
    })
    topLevelRefreshQueue = next
    return next
  }

  async function handleAgentCreated(agent: Agent): Promise<void> {
    const agentId = String(agent.id)
    if (!portfolioControllerScopes.has(agentId)) {
      // The durable controller identity is persisted in plugin data. Refresh
      // once per unknown Agent so a controller Session resumed after a Host
      // restart keeps its exact-Session-id role.
      await refreshPortfolioControllerScopes().catch((error: unknown) => {
        ctx.logger.warn('superagent: reading the Portfolio Controller identity failed: %o', error)
      })
    }
    const controller = portfolioControllerScopes.has(agentId)
    const isSubagent = agent.session.header.origin === 'subagent'
    const orchestrator = isSubagent && orchestratorScopes.has(agentId)
    const reviewer = pendingReviewers.get(agentId)
    let policy = reviewer ?? pendingRoots.get(agentId)
    if (controller) {
      // The one Portfolio Controller is a normal Session, never a Worker or a
      // Workspace Domain Lead. Its whitelist is its cross-Workspace scheduling/read tool,
      // read-only tools plus the notification transport's feishu_send_to_chat; it
      // has no definition authority, so every ticket, acceptance, Context and
      // permission tool is hidden and guarded.
      policy = {
        allowedTools: new Set(PORTFOLIO_CONTROLLER_TOOL_ALLOWLIST),
        allowedSkills: new Set(),
      }
      policies.set(agentId, policy)
    } else if (orchestrator) {
      // The run orchestrator is a role, never a Worker: its whitelist is the
      // dispatch/integration/review tools plus read-only tools, with no skill and no
      // definition authority. Membership is by exact Session id, so Workers
      // and auxiliary reviewers keep their stricter policy.
      policy = {
        allowedTools: new Set(ORCHESTRATOR_TOOL_ALLOWLIST),
        allowedSkills: new Set(),
      }
      policies.set(agentId, policy)
    } else if (reviewer !== undefined) {
      pendingReviewers.delete(agentId)
      policies.set(agentId, reviewer)
      reviewerAgents.add(agentId)
    } else if (policy !== undefined) {
      pendingRoots.delete(agentId)
      policies.set(agentId, policy)
    } else if (isSubagent) {
      const parent = agent.session.header.parentSession
      if (parent !== undefined) {
        const inherited = policies.get(String(parent))
        if (inherited !== undefined) {
          policy = inherited
          policies.set(agentId, inherited)
          if (reviewerAgents.has(String(parent))) reviewerAgents.add(agentId)
        }
      }
    }
    if (policy !== undefined) {
      applyToolPolicy(agent, agentId, policy)
    }
    if (!isSubagent) {
      // A pending binding refresh may have already read a newer membership.
      // Wait for that queued work before deriving this Agent's role so an old
      // snapshot cannot overwrite the just-applied binding state.
      await topLevelRefreshQueue.catch(() => undefined)
      applyTopLevelToolPolicy(agent, agentId, topLevelToolRole(domainLeadSessionIds.has(agentId)))
    }
    if (isSubagent) {
      await applySkillShadows(agent, agentId, policy)
    }
  }

  for (const agent of ctx.agents.list()) {
    if (agent.session.header.origin === 'subagent') {
      void applySkillShadows(agent, String(agent.id), undefined)
    }
  }

  const unsubscribeRoleSource = roleSource === undefined
    ? undefined
    : roleSource.onDomainLeadChange(() => refreshTopLevelToolRoles())
  // Do not read the durable membership while registration is still in progress:
  // the plugin calls refreshTopLevelToolRoles once all domains have published
  // their tools, otherwise startup would install and replace the same mask for
  // every later tool registration.

  ctx.on('agent/created', async ({ agent }) => {
    await handleAgentCreated(agent)
    return undefined
  }, { global: true })

  ctx.on('agent/disposed', ({ agent }) => {
    cleanupAgent(String(agent.id))
  }, { global: true })

  // A registration, scope inclusion, preset-row activation or root selection
  // anywhere can add a tool after a role restriction was installed. Re-derive
  // every restricted Agent's deny set from the new registry state.
  ctx.on('tools/change', () => {
    for (const [agentId, restriction] of [...restrictions]) {
      if (restrictions.get(agentId) !== restriction) continue
      applyToolPolicy(restriction.agent, agentId, restriction.policy)
    }
    for (const [agentId, restriction] of [...topLevelRestrictions]) {
      if (topLevelRestrictions.get(agentId) !== restriction) continue
      applyTopLevelToolPolicy(restriction.agent, agentId, restriction.role)
    }
  })

  // Tools may be restricted per Agent scope, but the guard is the monotonic
  // enforcement boundary for every subagent-origin Agent, including auxiliary
  // descendants whose scopes do not inherit their Worker parent's restriction.
  ctx.tools.guard(exec => {
    const agent = exec.agent
    if (agent === undefined) return undefined
    if (portfolioControllerScopes.has(String(agent.id))) {
      return portfolioControllerToolDenial(String(agent.id), exec.name, exec.arguments)
    }
    if (agent.session.header.origin !== 'subagent') {
      const denial = topLevelToolDenial(
        topLevelToolRole(domainLeadSessionIds.has(String(agent.id))),
        exec.name,
      )
      if (denial === undefined) return undefined
      // Legacy Host conformance fixtures lend a bound top-level Domain Lead a
      // test orchestrator scope so they can drive the run loop. Production
      // orchestrators are always subagent-origin. Keep that fixture able to
      // call the two orchestration-only tools without changing a real Domain
      // Lead's visibility or the normal top-level role guard. This short-term
      // seam is deliberately bounded to an explicitly registered scope and the
      // two tools; remove it when the fixtures move to subagent orchestrators.
      if (
        orchestratorScopes.has(String(agent.id))
        && (exec.name === 'superagent_run' || exec.name === 'superagent_worker')
      ) {
        return orchestratorToolDenial(String(agent.id), exec.name, exec.arguments)
      }
      return denial
    }
    if (orchestratorScopes.has(String(agent.id))) {
      // Role-aware whitelist: the orchestrator may use the dispatch, integration and
      // review tool families and read-only tools, but every definition-
      // authority tool or action is refused with an explicit error. Workers
      // never reach this branch, so they still cannot call any plugin tool.
      return orchestratorToolDenial(String(agent.id), exec.name, exec.arguments)
    }
    const reviewer = reviewerAgents.has(String(agent.id))
    if (exec.name.startsWith('superagent_')) {
      return {
        reason: reviewer
          ? `Superagent plugin tool ${JSON.stringify(exec.name)} is unavailable to a read-only auxiliary reviewer.`
          : `Superagent plugin tool ${JSON.stringify(exec.name)} is unavailable to Worker subagents.`,
        info: {
          name: 'SuperagentError',
          code: reviewer ? 'REVIEWER_PLUGIN_TOOL_FORBIDDEN' : 'WORKER_PLUGIN_TOOL_FORBIDDEN',
        },
      }
    }
    const policy = policies.get(String(agent.id))
    if (exec.name === 'skill') {
      const requested = requestedSkillName(exec.arguments)
      if (requested !== undefined && isPluginSkillId(requested)) {
        return {
          reason: reviewer
            ? `Plugin skill ${JSON.stringify(requested)} is unavailable to a read-only auxiliary reviewer.`
            : `Plugin skill ${JSON.stringify(requested)} is unavailable to Worker subagents.`,
          info: {
            name: 'SuperagentError',
            code: reviewer ? 'REVIEWER_PLUGIN_SKILL_FORBIDDEN' : 'WORKER_PLUGIN_SKILL_FORBIDDEN',
          },
        }
      }
      if (policy !== undefined && requested !== undefined && !policy.allowedSkills.has(requested)) {
        return {
          reason: reviewer
            ? `Skill ${JSON.stringify(requested)} is not available to the read-only auxiliary reviewer.`
            : `Skill ${JSON.stringify(requested)} is not assigned to the current Task Packet.`,
          info: {
            name: 'SuperagentError',
            code: reviewer ? 'REVIEWER_SKILL_NOT_ALLOWED' : 'WORKER_SKILL_NOT_ALLOWED',
          },
        }
      }
    }
    if (policy === undefined) return undefined
    if (policy.allowedTools.has(exec.name)) return undefined
    return {
      reason: reviewer
        ? `Tool ${JSON.stringify(exec.name)} is not available to the read-only auxiliary reviewer.`
        : `Tool ${JSON.stringify(exec.name)} is not assigned to the current Task Packet.`,
      info: {
        name: 'SuperagentError',
        code: reviewer ? 'REVIEWER_TOOL_NOT_ALLOWED' : 'WORKER_TOOL_NOT_ALLOWED',
      },
    }
  })

  ctx.effect(() => () => {
    unsubscribeRoleSource?.()
    for (const agentId of [
      ...policies.keys(),
      ...pendingRoots.keys(),
      ...pendingReviewers.keys(),
      ...restrictions.keys(),
      ...topLevelRestrictions.keys(),
      ...skillShadows.keys(),
    ]) {
      cleanupAgent(agentId)
    }
  }, 'superagent: worker policy scopes')

  return {
    registerRootWorker(workerId, policy) {
      pendingRoots.set(workerId, policy)
    },
    discardWorker(workerId) {
      cleanupAgent(workerId)
    },
    registerReadOnlyReviewer(reviewerId, allowedTools) {
      pendingReviewers.set(reviewerId, {
        allowedTools: new Set(allowedTools),
        allowedSkills: new Set(),
      })
    },
    discardReadOnlyReviewer(reviewerId) {
      cleanupAgent(reviewerId)
    },
    refreshTopLevelToolRoles,
  }
}
