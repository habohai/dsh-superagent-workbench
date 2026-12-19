/**
 * Grant authority for `/workspace-run`: resolving the bound Workspace root,
 * validating an orchestrator's grant-carried Workspace root, and enforcing
 * that an orchestrator runs exactly the plan the Portfolio Controller delegated.
 *
 * Responsibility: the authorization/identity checks that happen before a run
 * touches its lease, run record or dispatch state.
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import { isPortfolioControllerSession } from '../portfolio-controller.js'
import { sameTaskPlan } from '../orchestrator.js'
import type { OrchestratorScope } from '../orchestrator.js'
import { WorkspaceRunError } from './contracts.js'
import type { WorkspaceRunRuntime, WorkspaceRunTaskPlan } from './contracts.js'
import { errorText, signalOption } from './plan.js'

/**
 * Build the authorization helpers bound to one run-operations runtime.
 * @param rt - resolved Host dependencies for this operations instance.
 */
export function createGrantAuthority(rt: WorkspaceRunRuntime) {
  const { workspace, grants } = rt

  async function boundRoot(
    agent: Agent,
    signal: AbortSignal | undefined,
    workspaceRoot?: string,
  ): Promise<string> {
    const bound = await workspace.requireBoundMain({
      agent,
      ...(workspaceRoot === undefined ? {} : { workspace: workspaceRoot }),
      ...signalOption(signal),
    })
    return bound.workspace.root
  }

  /**
   * Resolve the Workspace root of one orchestrator start THROUGH the grant it
   * presents: the grant's `workspace` must still be a Superagent Workspace
   * bound to the authorizing planning Session, and its layout must still be valid.
   * The orchestrator is a subagent-origin Session and is never itself bound as
   * a planning Session. A failed check throws before the lease or any write, so it
   * can never start a run.
   */
  async function orchestratorGrantRoot(
    agent: Agent,
    grantId: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const sessionId = String(agent.id)
    const requested = typeof grantId === 'string' ? grantId.trim() : ''
    if (requested === '') {
      throw new WorkspaceRunError(
        'grant-missing',
        'An orchestrator Session starts only with the run grant id the Portfolio Controller issued and bound to it. '
          + 'The run was not started.',
      )
    }
    const state = await grants.read()
    const grant = state.grants[requested]
    if (grant === undefined) {
      throw new WorkspaceRunError(
        'grant-missing',
        `Run grant ${JSON.stringify(requested)} does not exist. The run was not started.`,
        { grantId: requested },
      )
    }
    if (grant.orchestrator !== sessionId) {
      throw new WorkspaceRunError(
        'grant-mismatch',
        `Run grant ${grant.id} is bound to orchestrator Session ${grant.orchestrator ?? '(none)'}, `
          + `not the calling orchestrator Session ${sessionId}. The run was not started.`,
        { grantId: grant.id, expectedOrchestrator: grant.orchestrator, orchestrator: sessionId },
      )
    }
    const listed = await workspace.list()
    const record = listed.workspaces.find(candidate => candidate.root === grant.workspace)
    if (record === undefined) {
      throw new WorkspaceRunError(
        'workspace-changed',
        `Run grant ${grant.id} carries Workspace root ${grant.workspace}, which is not a Superagent Workspace. `
          + 'The orchestrator Workspace check failed and the run was not started.',
        { grantId: grant.id, workspace: grant.workspace },
      )
    }
    if (record.planningSessionId !== grant.authorizedBy
      && !(await isPortfolioControllerSession(grant.authorizedBy))) {
      throw new WorkspaceRunError(
        'workspace-changed',
        `Run grant ${grant.id} was authorized by Session ${grant.authorizedBy}, but Workspace ${grant.workspace} `
          + `is now bound to planning Session ${record.planningSessionId ?? 'none'}. The orchestrator Workspace check failed `
          + 'and the run was not started; re-authorize from the Portfolio Controller.',
        { grantId: grant.id, authorizedBy: grant.authorizedBy, planningSessionId: record.planningSessionId },
      )
    }
    let inspected
    try {
      inspected = await workspace.inspect({ agent, path: grant.workspace, ...signalOption(signal) })
    } catch (error) {
      throw new WorkspaceRunError(
        'workspace-changed',
        `Run grant ${grant.id} Workspace root ${grant.workspace} failed the Workspace check: ${errorText(error)}. `
          + 'The run was not started.',
        { grantId: grant.id, workspace: grant.workspace },
      )
    }
    if (!inspected.layout.valid) {
      throw new WorkspaceRunError(
        'workspace-changed',
        `Run grant ${grant.id} Workspace root ${grant.workspace} failed the Workspace layout check `
          + `(missing: ${inspected.layout.missing.join(', ')}). The run was not started.`,
        { grantId: grant.id, workspace: grant.workspace, missing: inspected.layout.missing },
      )
    }
    return grant.workspace
  }

  /**
   * Refuse a run-authorizing main-path call that does not come from the one
   * Portfolio Controller Session. A planning Session keeps its definition and
   * observation authority, but it never issues a grant, delegates a run or
   * dispatches Workers.
   * @param agent - the calling Agent.
   * @param action - the refused `superagent_run` action, for the message.
   */
  async function requireControllerAuthorization(agent: Agent, action: string): Promise<void> {
    if (await isPortfolioControllerSession(String(agent.id))) return
    throw new WorkspaceRunError(
      'controller-authorization-required',
      `superagent_run action ${JSON.stringify(action)} can authorize a run only from the Portfolio Controller Session. `
        + 'This is a planning Session: it still owns ticket definition, acceptance criteria and Context authority, '
        + 'but it cannot issue a run grant, delegate a run or dispatch Workers. '
        + 'Hand the feature to the Portfolio Controller and let it delegate the run; do not retry here.',
      { sessionId: String(agent.id), action },
    )
  }

  /**
   * The plan an orchestrator may run: exactly the plan the Portfolio Controller
   * delegated. Omitting the plan uses the delegated plan; presenting a
   * changed plan is refused (an orchestrator cannot change acceptance
   * criteria, goals, non-goals, permissions or write boundaries).
   */
  function delegatedPlanFor(
    scope: OrchestratorScope,
    provided: WorkspaceRunTaskPlan[] | undefined,
  ): WorkspaceRunTaskPlan[] {
    if (provided !== undefined && provided.length > 0 && !sameTaskPlan(scope.plan, provided)) {
      throw new WorkspaceRunError(
        'invalid-plan',
        'An orchestrator cannot change the Task Packet plan the Portfolio Controller delegated '
          + '(goal, acceptance criteria, non-goals, permissions, repositories, facts, read-only mode, or write boundaries). '
          + 'Call superagent_run action start without a plan, or with the exact delegated plan.',
      )
    }
    return scope.plan
  }

  return { boundRoot, orchestratorGrantRoot, delegatedPlanFor, requireControllerAuthorization }
}
