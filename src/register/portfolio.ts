/**
 * Portfolio-domain registration: the Portfolio Controller, the durable run
 * authority, the batch tools and the one `workspace-dispatch` command skill.
 *
 * The auto-scheduler itself is central (`index.ts` starts it and installs it
 * on `shared.autoSchedule` after all four registers ran); the portfolio
 * operations only read its snapshot through that late-bound handle.
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  requireRunsRegistration,
  requireTasksRegistration,
  requireWorkspaceRegistration,
} from './shared.js'
import type { RegisterShared } from './shared.js'
import { createPortfolioControllerOperations } from '../portfolio-controller.js'
import type { PortfolioControllerOperations } from '../portfolio-controller.js'
import { registerPortfolioControllerTools } from '../portfolio-controller-tools.js'
import { createPortfolioRunAuthorityOperations } from '../portfolio-run-authority-operations.js'
import { registerPortfolioAuthorityCommand } from '../portfolio-run-authority-operations.js'
import type { PortfolioRunAuthorityOperations } from '../portfolio-run-authority-operations.js'
import { registerWorkspaceDispatchSkill } from '../skills.js'

export {
  BATCH_ITEM_TTL_MS,
  BATCH_ITEM_STATUSES,
  BatchAuthorizationError,
  BatchStore,
  batchAuthorizationStatePath,
  createBatchRecord,
  findBatchItem,
  revokeUnstartedBatchItems,
  sweepExpiredBatchItems,
} from '../batch-authorization.js'
export type {
  BatchAuthorizationErrorCode,
  BatchAuthorizationState,
  BatchItemRecord,
  BatchItemStatus,
  BatchRecord,
  BatchSessionState,
  CreateBatchInput,
} from '../batch-authorization.js'
export {
  PORTFOLIO_AUTHORITY_ACTIONS,
  PORTFOLIO_AUTHORITY_COMMAND_NAME,
  PORTFOLIO_AUTHORITY_HUMAN_GRANTER,
  PortfolioAuthorityError,
  createPortfolioRunAuthorityOperations,
  parsePortfolioAuthorityCommandInput,
  registerPortfolioAuthorityCommand,
} from '../portfolio-run-authority-operations.js'
export type {
  PortfolioAuthorityAction,
  PortfolioAuthorityCommandRequest,
  PortfolioAuthorityErrorCode,
  PortfolioAuthorityGrantResult,
  PortfolioAuthorityOptionsResult,
  PortfolioAuthorityRevokeResult,
  PortfolioAuthorityStatusResult,
  PortfolioAuthorityWorkspaceOption,
  PortfolioRunAuthorityOperations,
} from '../portfolio-run-authority-operations.js'
export {
  PORTFOLIO_RUN_AUTHORITY_OPEN_DECISIONS,
  PortfolioRunAuthorityStore,
  createPortfolioRunAuthority,
  describePortfolioRunAuthorityScope,
  grantPortfolioRunAuthority,
  normalizePortfolioRunAuthorityScope,
  portfolioRunAuthorityStatePath,
  resolvePortfolioRunAuthorization,
  revokePortfolioRunAuthority,
  runAuthorityCovers,
} from '../portfolio-run-authority.js'
export type {
  GrantPortfolioRunAuthorityInput,
  PortfolioRunAuthorization,
  PortfolioRunAuthorizationAllowed,
  PortfolioRunAuthorizationBasis,
  PortfolioRunAuthorizationRefused,
  PortfolioRunAuthorityItem,
  PortfolioRunAuthorityRecord,
  PortfolioRunAuthorityScope,
  PortfolioRunAuthorityState,
  PortfolioRunAuthorityStatus,
  RevokePortfolioRunAuthorityInput,
} from '../portfolio-run-authority.js'
export {
  PORTFOLIO_AUTO_SCHEDULE_INTERVAL_MS,
  PORTFOLIO_AUTO_SCHEDULE_MARKER,
  PORTFOLIO_AUTO_SCHEDULE_MAX_IDLE_BACKOFF_MS,
  PORTFOLIO_AUTO_SCHEDULE_PAIRS_PREFIX,
  PORTFOLIO_AUTO_SCHEDULE_STATE_PREFIX,
  buildPortfolioAutoSchedulePrompt,
  createPortfolioAutoScheduler,
  portfolioAutoScheduleStateVersion,
  scanPortfolioAutoSchedule,
} from '../portfolio-auto-schedule.js'
export type {
  PortfolioAutoScheduleCandidate,
  PortfolioAutoScheduleScan,
  PortfolioAutoScheduleScanDeps,
  PortfolioAutoScheduleSkip,
  PortfolioAutoScheduleSkipReason,
  PortfolioAutoScheduleTickResult,
  PortfolioAutoScheduleTickStatus,
  PortfolioAutoScheduler,
  PortfolioAutoSchedulerDeps,
  PortfolioAutoSchedulerOptions,
  PortfolioAutoScheduleRuntime,
  PortfolioAutoScheduleWakeState,
} from '../portfolio-auto-schedule.js'
export { WORKSPACE_DISPATCH_SKILL_NAME } from '../skills.js'

/** Operations the portfolio domain publishes for the deferred workspace command and read route. */
export interface PortfolioRegistration {
  readonly portfolioControllerOperations: PortfolioControllerOperations
  /** The same human-only authority operations the `/superagent-authority` command uses (read-only here). */
  readonly portfolioRunAuthorityOperations: PortfolioRunAuthorityOperations
}

/**
 * Create and register the portfolio domain.
 * @param ctx - real DSH Host context.
 * @param shared - cross-domain dependencies built by `index.ts`.
 */
export function registerPortfolio(ctx: Context, shared: RegisterShared): void {
  const { workspaceOperations } = requireWorkspaceRegistration(shared)
  const { taskOperations, planningWakeup } = requireTasksRegistration(shared)
  const { workspaceRunOperations } = requireRunsRegistration(shared)

  const portfolioControllerOperations = createPortfolioControllerOperations(ctx, {
    workspace: workspaceOperations,
    tasks: taskOperations,
    runs: workspaceRunOperations,
    store: shared.portfolioControllerStore,
    batches: shared.batchStore,
    authorities: shared.runAuthorityStore,
    runStore: shared.runStore,
    reviews: shared.finalReviewStore,
    repairRequests: shared.repairRequestStore,
    autoSchedule: () => shared.autoSchedule?.snapshot(),
  })
  registerPortfolioControllerTools(ctx, portfolioControllerOperations, planningWakeup)

  const portfolioRunAuthorityOperations = createPortfolioRunAuthorityOperations(ctx, {
    workspace: workspaceOperations,
    store: shared.runAuthorityStore,
    autoSchedule: () => shared.autoSchedule?.snapshot(),
  })
  registerPortfolioAuthorityCommand(ctx, portfolioRunAuthorityOperations)

  registerWorkspaceDispatchSkill(ctx)

  shared.portfolio = { portfolioControllerOperations, portfolioRunAuthorityOperations }
}
