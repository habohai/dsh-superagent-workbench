/**
 * Workspace-domain registration: the Workspace store-facing operations, init,
 * context / context brief, the workspace command, the client panel's read route
 * and the Workspace document skills.
 *
 * `index.ts` calls `registerWorkspace` first: it creates the Workspace
 * operations every later domain consumes. The panel read route and the
 * workspace command also read TaskOperations (and the command the Portfolio
 * Controller), so those two registrations are deferred until all domains have
 * published their operations.
 */

import type { Context } from '@deepseek-ai/cordis'
import { createWorkspaceOperations } from '../workspace-operations.js'
import type { WorkspaceOperations } from '../workspace-operations.js'
import { withPlanningWakeupScanBinding } from '../planning-wakeup.js'
import { withPortfolioControllerWorkspaceBinding } from '../portfolio-controller.js'
import { withOrchestratorWorkspaceBinding } from '../orchestrator.js'
import { registerWorkspaceTools } from '../tools.js'
import { createContextOperations } from '../context-operations.js'
import type { ContextOperations } from '../context-operations.js'
import { createInitOperations } from '../init-operations.js'
import type { InitOperations } from '../init-operations.js'
import { registerInitTools } from '../init-tools.js'
import { registerContextTools } from '../context-tools.js'
import { createContractTagOperations } from '../contract-tag-operations.js'
import { registerContractTagTools } from '../contract-tag-tools.js'
import {
  createContextBriefOperations,
  registerContextBriefInjection,
} from '../context-brief-operations.js'
import { registerContextBriefTools } from '../context-brief-tools.js'
import { registerWorkspaceReadRoute } from '../workspace-read-route.js'
import { registerWorkspaceCommand } from '../command.js'
import {
  registerWorkspaceGrillWithDocsSkill,
  registerWorkspaceInitSkill,
  registerWorkspaceReportBugSkill,
  registerWorkspaceToSpecSkill,
  registerWorkspaceToTicketsSkill,
} from '../skills.js'
import {
  requirePortfolioRegistration,
  requireTasksRegistration,
} from './shared.js'
import type { RegisterShared } from './shared.js'

export { WORKSPACE_COMMAND_NAME } from '../command.js'
export { WORKSPACE_PANEL_READ_PATH } from '../panel-read-contract.js'
export { CONTEXT_BRIEF_TOOL_NAME } from '../context-brief-tools.js'
export { CONTEXT_TOOL_NAME } from '../context-tools.js'
export { WORKSPACE_TOOL_NAME } from '../tools.js'
export { CONTRACT_TAG_TOOL_NAME } from '../contract-tag-tools.js'
export {
  ContractTagOperationError,
  createContractTagOperations,
} from '../contract-tag-operations.js'
export { INIT_TOOL_NAME } from '../init-tools.js'
export {
  WORKSPACE_GRILL_WITH_DOCS_SKILL_NAME,
  WORKSPACE_INIT_SKILL_NAME,
  WORKSPACE_REPORT_BUG_SKILL_NAME,
  WORKSPACE_TO_SPEC_SKILL_NAME,
  WORKSPACE_TO_TICKETS_SKILL_NAME,
} from '../skills.js'
export {
  INIT_AUTHOR,
  REQUIREMENT_SOURCE_PENDING,
  initializationStatement,
  parseInitializationStatement,
} from '../init-contract.js'
export {
  appendInitializationRecord,
  renderInitializationStatement,
} from '../initialization-record.js'
export type { InitializationRecordInput } from '../initialization-record.js'

/** Operations the workspace domain publishes for the later domains. */
export interface WorkspaceRegistration {
  readonly workspaceOperations: WorkspaceOperations
  readonly contextOperations: ContextOperations
  readonly initOperations: InitOperations
}

/**
 * Create and register the Workspace domain.
 * @param ctx - real DSH Host context.
 * @param shared - cross-domain dependencies built by `index.ts`.
 */
export function registerWorkspace(ctx: Context, shared: RegisterShared): void {
  const store = shared.store
  // The planning wake-up scans need_you for every Workspace, including one
  // whose Domain Lead is cold. Only its private scan Agents bypass the
  // normal Domain Lead binding, and the wrapper re-checks the record.
  const scanAwareOperations = withPlanningWakeupScanBinding(
    createWorkspaceOperations(ctx, store, shared.git, shared.runAuthorityStore),
  )
  // The Portfolio Controller is a normal Session that is never bound to a
  // Workspace: its reads and delegation name the explicit Workspace root.
  const controllerAwareOperations = withPortfolioControllerWorkspaceBinding(scanAwareOperations)
  // A live run orchestrator is a subagent-origin Session, never a bound planning
  // Session; its Workspace check resolves through the grant root registered
  // at delegation time. Every other Agent keeps the normal main binding.
  const workspaceOperations = withOrchestratorWorkspaceBinding(controllerAwareOperations)

  const contextOperations = createContextOperations(workspaceOperations)
  const initOperations = createInitOperations(ctx, store, workspaceOperations, contextOperations)
  registerInitTools(ctx, initOperations)
  const contractTagOperations = createContractTagOperations(ctx, {
    workspace: workspaceOperations,
    git: shared.git,
  })
  registerContractTagTools(ctx, contractTagOperations)

  registerWorkspaceInitSkill(ctx)
  registerWorkspaceGrillWithDocsSkill(ctx)
  registerWorkspaceToSpecSkill(ctx)
  registerWorkspaceToTicketsSkill(ctx)
  registerWorkspaceReportBugSkill(ctx)

  registerContextTools(ctx, contextOperations)
  const briefOperations = createContextBriefOperations(ctx, workspaceOperations)
  workspaceOperations.onBound(async (agent) => {
    await briefOperations.maybeInject({ agent })
  })
  registerContextBriefTools(ctx, briefOperations)
  registerContextBriefInjection(ctx, briefOperations)

  // The client panel's read route belongs to the workspace domain (there is
  // no separate read-route module), but it reads TaskOperations. The workspace
  // command and the model-facing `run-requirement` action additionally read
  // the Portfolio Controller. Those handles are created by later domains, so
  // their registration waits for all four.
  shared.afterDomains.push(() => {
    const tasks = requireTasksRegistration(shared)
    const portfolio = requirePortfolioRegistration(shared)
    // The one model-facing tool carries the same `run-requirement` handoff the
    // panel command uses, so a Domain Lead Session can hand a requirement to
    // the controller after a human /workspace-dispatch <feature> invocation.
    registerWorkspaceTools(
      ctx,
      workspaceOperations,
      initOperations,
      portfolio.portfolioControllerOperations,
    )
    registerWorkspaceReadRoute(
      ctx,
      workspaceOperations,
      initOperations,
      tasks.taskOperations,
      portfolio.portfolioRunAuthorityOperations,
      portfolio.portfolioControllerOperations,
      shared.git,
      shared.repairRequestStore,
    )
    registerWorkspaceCommand(
      ctx,
      workspaceOperations,
      initOperations,
      tasks.taskOperations,
      tasks.repositoryRemovalOperations,
      portfolio.portfolioControllerOperations,
      shared.repairRequestStore,
      tasks.settleRepairRequestFromPanel,
    )
  })

  shared.workspace = { workspaceOperations, contextOperations, initOperations }
}
