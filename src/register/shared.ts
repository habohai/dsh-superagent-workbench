/**
 * Cross-domain dependencies shared by the four by-domain registration modules.
 *
 * Only stateful handles that more than one domain reads or writes belong here:
 * the validated Config, the git runner, the stores and the run / lease /
 * authority handles. Every domain creates its own operations and publishes the
 * handles a later domain consumes as its `...Registration` value. `index.ts`
 * builds this object once, calls the four `register<Domain>` functions in
 * order and finally starts the central auto-scheduler.
 */

import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Config } from '../config.js'
import type { GitRunner } from '../git-runner.js'
import { createGitRunner } from '../git-runner.js'
import { WorkspaceStore } from '../workspace-store.js'
import { RepairRequestStore } from '../repair-requests.js'
import { WorkspaceRunStore } from '../workspace-run.js'
import { RunGrantStore } from '../run-grant.js'
import { BatchStore } from '../batch-authorization.js'
import { WorkspaceRunActivity } from '../workspace-run-activity.js'
import { FinalReviewStore } from '../final-review.js'
import { PortfolioRunAuthorityStore } from '../portfolio-run-authority.js'
import { PortfolioControllerStore } from '../portfolio-controller.js'
import type { PortfolioAutoScheduler } from '../portfolio-auto-schedule.js'
import type { WorkspaceRegistration } from './workspace.js'
import type { TasksRegistration } from './tasks.js'
import type { RunsRegistration } from './runs.js'
import type { PortfolioRegistration } from './portfolio.js'

/**
 * The cross-domain dependencies plus the domain registrations published while
 * the four `register<Domain>` calls run, in order.
 */
export interface RegisterShared {
  /** Validated plugin configuration (`ConfigSchema(config)`). */
  readonly config: Config
  /** Git runner shared by the task and run domains. */
  readonly git: GitRunner
  /** Workspace records and in-process bindings. */
  readonly store: WorkspaceStore
  /** The one repair-request ledger, shared by tasks, runs and portfolio. */
  readonly repairRequestStore: RepairRequestStore
  /** Run state, read by the run domain, the review domain and the scheduler. */
  readonly runStore: WorkspaceRunStore
  /** Run grants, read/written by runs, reviews and the scheduler. */
  readonly runGrantStore: RunGrantStore
  /** Batch authorizations, read/written by runs and portfolio. */
  readonly batchStore: BatchStore
  /** The run activity / feature lease handle shared by runs and the scheduler. */
  readonly runActivity: WorkspaceRunActivity
  /** Final-review state shared by runs and the Portfolio Controller. */
  readonly finalReviewStore: FinalReviewStore
  /**
   * Portfolio run authority read/write handle shared by portfolio, the
   * scheduler and the Workspace archive cleanup.
   */
  readonly runAuthorityStore: PortfolioRunAuthorityStore
  /** The single Portfolio Controller record (portfolio + scheduler). */
  readonly portfolioControllerStore: PortfolioControllerStore

  /**
   * Registrations that need operations from a later domain (the workspace
   * read route and command depend on TaskOperations and the Portfolio
   * Controller). `index.ts` runs them once all four registers returned.
   */
  readonly afterDomains: Array<() => void>

  /** The central auto-scheduler; attached after the four domain registers. */
  autoSchedule?: PortfolioAutoScheduler

  /** Published by `registerWorkspace`; read by the later domains. */
  workspace?: WorkspaceRegistration
  /** Published by `registerTasks`; read by the later domains. */
  tasks?: TasksRegistration
  /** Published by `registerRuns`; read by the Portfolio Controller. */
  runs?: RunsRegistration
  /** Published by `registerPortfolio`; read by the deferred workspace command. */
  portfolio?: PortfolioRegistration
}

/**
 * Build the shared dependency object once, before the four domain registers.
 * @param ctx - real DSH Host context.
 * @param config - validated plugin configuration.
 * @returns the shared handles the four domain registers read and publish into.
 */
export function createRegisterShared(ctx: Context, config: Config): RegisterShared {
  const runStore = new WorkspaceRunStore()
  const runGrantStore = new RunGrantStore()
  const batchStore = new BatchStore()
  const runActivity = new WorkspaceRunActivity({
    // Share the one run store instance so lease writes (acquire / heartbeat /
    // release) and run loop writes are serialized instead of racing two
    // read-modify-write tails over the same runs.json.
    store: runStore,
    isHolderActive: holder => ctx.agents.get(SessionId(holder)) !== undefined,
    heartbeatTimeoutMs: config.run.heartbeatTimeoutMs,
  })

  return {
    config,
    git: createGitRunner(config.git),
    store: new WorkspaceStore(),
    repairRequestStore: new RepairRequestStore(),
    runStore,
    runGrantStore,
    batchStore,
    runActivity,
    finalReviewStore: new FinalReviewStore(),
    runAuthorityStore: new PortfolioRunAuthorityStore(),
    portfolioControllerStore: new PortfolioControllerStore(),
    afterDomains: [],
  }
}

/**
 * Run the registrations that were deferred until every domain published its
 * operations.
 * @param shared - the shared object filled by the four domain registers.
 */
export function completeDeferredRegistrations(shared: RegisterShared): void {
  for (const register of shared.afterDomains.splice(0)) register()
}

/**
 * Read the Workspace registration published by `registerWorkspace`.
 * @param shared - the shared object handed to every domain register.
 * @returns the workspace-domain operations.
 */
export function requireWorkspaceRegistration(shared: RegisterShared): WorkspaceRegistration {
  const registration = shared.workspace
  if (registration === undefined) {
    throw new Error('superagent-workbench: registerWorkspace must run before this domain')
  }
  return registration
}

/**
 * Read the task registration published by `registerTasks`.
 * @param shared - the shared object handed to every domain register.
 * @returns the task-domain operations.
 */
export function requireTasksRegistration(shared: RegisterShared): TasksRegistration {
  const registration = shared.tasks
  if (registration === undefined) {
    throw new Error('superagent-workbench: registerTasks must run before this domain')
  }
  return registration
}

/**
 * Read the run registration published by `registerRuns`.
 * @param shared - the shared object handed to every domain register.
 * @returns the run-domain operations.
 */
export function requireRunsRegistration(shared: RegisterShared): RunsRegistration {
  const registration = shared.runs
  if (registration === undefined) {
    throw new Error('superagent-workbench: registerRuns must run before this domain')
  }
  return registration
}

/**
 * Read the portfolio registration published by `registerPortfolio`.
 * @param shared - the shared object handed to every domain register.
 * @returns the portfolio-domain operations.
 */
export function requirePortfolioRegistration(shared: RegisterShared): PortfolioRegistration {
  const registration = shared.portfolio
  if (registration === undefined) {
    throw new Error('superagent-workbench: registerPortfolio must run before this domain')
  }
  return registration
}
