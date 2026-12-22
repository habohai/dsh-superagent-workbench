/**
 * Contracts and runtime shapes for the run operation domain.
 *
 * Responsibility: the public run-operation request/result/error contracts,
 * the internal run-control record shared by the lifecycle and stop paths, and
 * the Host-bound runtime dependencies the domain modules receive. This module
 * contains types (and only the error class); it has no control flow.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { VerificationTiming } from '../config.js'
import type { IntegrationQueueStallEvidence } from '../integration-queue.js'
import type { FeatureSchedulability } from '../feature-schedulability.js'
import type { BatchStore } from '../batch-authorization.js'
import type { ContextOperations } from '../context-operations.js'
import type { FinalReviewStore } from '../final-review.js'
import type { RepairRequestStore } from '../repair-requests.js'
import type { GitRunner } from '../git-runner.js'
import type { RunGrantStatus, RunGrantStore } from '../run-grant.js'
import type { TaskIntegrationOperations } from '../task-integration-operations.js'
import type { TaskOperations } from '../task-operations.js'
import type { TaskPacketFactInput, TaskPacketInput, TaskPacketOperations } from '../task-packet-operations.js'
import type { TaskWorktreeOperations } from '../task-worktree-operations.js'
import type { WorkerDispatchResult, WorkerOperations } from '../worker-operations.js'
import type { WorkspaceOperations } from '../workspace-operations.js'
import type { WorkspaceRunActivity } from '../workspace-run-activity.js'
import type { WorkspaceRunPendingRequest } from '../workspace-run.js'
import type { WorkspaceRunStore } from '../workspace-run.js'

/** Pre-authorized bounded repair applied only to the one automatic retry. */
export interface WorkspaceRunTaskRepair {
  /**
   * Additional confirmed human-origin Context record references for the
   * retried Task Packet. The Host validates each through T11; pending,
   * superseded, or agent-inferred records are refused rather than widened.
   */
  facts?: TaskPacketFactInput[]
  /**
   * Explicitly re-ensure the Task worktrees already assigned by the plan
   * (T10 is idempotent and never expands the repository list or write scope).
   */
  reEnsureWorktrees?: boolean
}

/** Task Packet input for one Task in a run, without the acting Agent/feature. */
export type WorkspaceRunTaskPlan = Omit<TaskPacketInput, 'agent' | 'feature' | 'signal'> & {
  repair?: WorkspaceRunTaskRepair
}

/** Input for starting one explicit run loop. */
export interface WorkspaceRunStartInput {
  agent: Agent
  /** Feature directory; omittable only when the Workspace has exactly one feature. */
  feature?: string
  /** Run grant id issued by the Domain Lead after the human invocation. */
  grantId?: string
  /** Task Packet input for every pending Task that may become dispatchable. */
  plan: WorkspaceRunTaskPlan[]
  signal?: AbortSignal
}

/** Input for issuing one run grant after a real human invocation. */
export interface WorkspaceRunGrantIssueInput {
  agent: Agent
  feature?: string
  /** Optional orchestrator Session the grant is bound to. */
  orchestrator?: string
  signal?: AbortSignal
}

/** Result of issuing one run grant. */
export interface WorkspaceRunGrantIssueResult {
  workspace: string
  feature: string
  grantId: string
  authorizedBy: string
  orchestrator?: string
  issuedAt: string
  expiresAt: string
  status: RunGrantStatus
  message: string
}

/** Input for delegating one authorized run to a fresh orchestrator child Session. */
export interface WorkspaceRunDelegateInput {
  agent: Agent
  feature?: string
  /** The Task Packet plan chosen by the Domain Lead; the Host fixes it for the run. */
  plan: WorkspaceRunTaskPlan[]
  /**
   * Explicit Workspace root for the Portfolio Controller's delegate. The
   * controller is never bound to a Workspace, so it always names the root;
   * a bound Domain Lead omits it.
   */
  workspace?: string
  signal?: AbortSignal
}

/** Result of delegating a run: the Domain Lead gets the orchestrator and grant identity immediately. */
export interface WorkspaceRunDelegateResult {
  workspace: string
  feature: string
  grantId: string
  authorizedBy: string
  /** Orchestrator Session id the grant is bound to. */
  orchestrator: string
  /** Deterministic orchestrator Session name. */
  orchestratorName: string
  issuedAt: string
  expiresAt: string
  status: 'delegated'
  message: string
}

/** Input for reading the current run/task state. */
export interface WorkspaceRunStatusInput {
  agent: Agent
  feature?: string
  /** Explicit Workspace root for a Portfolio Controller read (no cwd binding). */
  workspace?: string
  signal?: AbortSignal
}

/**
 * How an explicit stop treats the Workers that are already running.
 *
 * `soft` (the default) stops dispatching new Tasks and lets the running
 * Workers finish; `hard` also cancels the running Worker activations and
 * moves their running Tickets to `blocked` with the scene preserved.
 */
export type WorkspaceRunStopMode = 'soft' | 'hard'

/** Input for stopping the one active run of a Workspace feature. */
export interface WorkspaceRunStopInput {
  agent: Agent
  /** Feature of the run to stop; omittable when the Workspace has one active run. */
  feature?: string
  /** Stop mode; omitted means the soft stop (no new dispatch). */
  mode?: WorkspaceRunStopMode
  signal?: AbortSignal
}

/** Result of an explicit stop request. */
export interface WorkspaceRunStopResult {
  workspace: string
  feature?: string
  mode: WorkspaceRunStopMode
  /** Whether an active run accepted the request (false when none was active). */
  stopRequested: boolean
  message: string
}

/** Stable run failure codes before the loop starts. */
export type WorkspaceRunErrorCode =
  | 'invalid-request'
  | 'workspace-changed'
  | 'feature-required'
  | 'feature-not-found'
  | 'explicit-invocation-required'
  | 'controller-authorization-required'
  | 'grant-missing'
  | 'grant-expired'
  | 'grant-mismatch'
  | 'grant-revoked'
  | 'grant-already-started'
  | 'grant-duplicate'
  | 'run-in-progress'
  | 'workspace-busy'
  | 'plan-required'
  /**
   * A delegate plan was built from a readiness snapshot that no longer
   * matches the current frontier: a pending Task has no Task Packet input.
   * Refused before any grant or batch item is touched so the controller
   * can re-read the frontier and submit a complete plan.
   */
  | 'plan-stale'
  | 'invalid-plan'
  | 'contract-tag-missing'
  | 'subagent-depth-insufficient'
  | 'orchestrator-launch-failed'
  | 'invalid-stop-mode'
  | 'stop-not-authorized'

/** Typed run failure for request, authorization, or plan problems. */
export class WorkspaceRunError extends HarnessError {
  /**
   * @param code - stable machine code.
   * @param message - human-readable reason.
   * @param details - optional structured facts.
   */
  constructor(
    override readonly code: WorkspaceRunErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(`${message} [${code}]`, code)
    this.name = 'WorkspaceRunError'
  }
}

/** One Task's result in the run summary. */
export interface WorkspaceRunTaskResult {
  taskId: string
  execution: string
  outcome: string
  attempts: number
  retried: boolean
  worker?: string
  workerReportStatus?: string
  integrationOutcome?: string
  contextRecordId?: string
  message: string
}

/** Compact status view of a Task for `superagent_run` status. */
export interface WorkspaceRunTaskSummary {
  id: string
  title: string
  execution: string
  worker: string
  eligibility: string
  ready: boolean
}

/** Result of one started run. */
export interface WorkspaceRunResult {
  workspace: string
  feature: string
  /**
   * `waiting-integration` and `waiting-review` mean the run is suspended and
   * the same grant stays valid; `needs-decision` means the overall review
   * recorded findings and a person must decide.
   */
  status: 'completed' | 'stopped' | 'needs-decision' | 'waiting-integration' | 'waiting-review'
  stopReason?: string
  stopTaskId?: string
  stopMessage?: string
  grantId: string
  invocationSeq: number
  maxConcurrent: number
  tasks: WorkspaceRunTaskResult[]
  dispatchedTaskIds: string[]
  completedTaskIds: string[]
  stoppedTaskIds: string[]
  contextRecordIds: string[]
  warnings: string[]
  /** Queue requests a suspended run is still waiting for. */
  pendingIntegrationIds?: string[]
  message: string
}

/** Result of a read-only status query. */
export interface WorkspaceRunStatusResult {
  workspace: string
  feature: string
  run?: {
    status: string
    startedAt: string
    updatedAt: string
    stoppedAt?: string
    stopReason?: string
    stopTaskId?: string
    stopMessage?: string
    planningSessionId: string
    maxConcurrent: number
    /** Readable reason while a dispatch is queued behind the global Worker cap. */
    waitReason?: string
  }
  taskSummaries: WorkspaceRunTaskSummary[]
  ready: string[]
  running: string[]
  review: string[]
  unfinished: string[]
  /**
   * Why this feature needs a run now, from the shared run-entry predicate:
   * `ready`, `awaiting-integration` (a Task in review) and/or
   * `verification-retry` (a verification-failed blocked Task). Empty when the
   * feature has nothing runnable.
   */
  runTriggers: string[]
  /**
   * The one shared schedulability verdict of this feature: whether a run may
   * start now under the unchanged admission rules, and when not, the single
   * readable reason (missing spec / no tickets / non-compliant tickets / no
   * ticket can start) plus the next step.
   */
  schedulability: FeatureSchedulability
  message: string
}

/** Operations exposed through the run tool and reusable by T15/T16. */
export interface WorkspaceRunOperations {
  start(input: WorkspaceRunStartInput): Promise<WorkspaceRunResult>
  status(input: WorkspaceRunStatusInput): Promise<WorkspaceRunStatusResult>
  issueGrant(input: WorkspaceRunGrantIssueInput): Promise<WorkspaceRunGrantIssueResult>
  delegate(input: WorkspaceRunDelegateInput): Promise<WorkspaceRunDelegateResult>
  stop(input: WorkspaceRunStopInput): Promise<WorkspaceRunStopResult>
  /**
   * Host startup inventory for runs left in `waiting-integration`: keep
   * waiting while a pending request is still queued/running, otherwise
   * re-send the wake. Called once when the run domain is registered and again
   * when a Session is created after a restart.
   */
  recoverWaitingIntegrationRuns(options?: { initial?: boolean }): Promise<void>
}

export interface StopState {
  reason: string
  taskId?: string
  message: string
  /**
   * Evidence recorded when the stop reason is `integration-queue-stalled`, so
   * the run record keeps the thresholds, heartbeat and output tail a person
   * needs to judge the stuck queue item.
   */
  stall?: IntegrationQueueStallEvidence
}

/**
 * In-process control block of one active run loop. The run loop and the stop
 * entry in the same Host share this object: a stop flips `stopMode` (and, for
 * a hard stop, aborts `hardStop`) so the loop observes it at its next
 * checkpoint instead of blocking inside a wait. `stopInterrupt` is aborted for
 * every accepted stop so a blocked integration wait is interrupted too.
 */
export interface ActiveRunControl {
  workspace: string
  feature: string
  /** Session that called start and is running the loop. */
  ownerSessionId: string
  grantId: string
  stopMode?: WorkspaceRunStopMode
  stopRequestedAt?: string
  stopRequestedBy?: string
  /** Aborted exactly once, when a hard stop is accepted. */
  readonly hardStop: AbortController
  /** Aborted when a soft or hard stop is accepted; interrupts a blocked wait. */
  readonly stopInterrupt: AbortController
  /** Worker Session ids whose dispatch has not settled yet. */
  readonly runningWorkers: Set<string>
  /**
   * Per-Task hard-stop controllers, keyed by Task id. A single-ticket cancel
   * aborts exactly one entry so its Worker stops without stopping the run;
   * each Worker dispatch merges this signal with `hardStop`.
   */
  readonly taskStops: Map<string, AbortController>
  /** Task id -> the Worker Session id currently dispatching it. */
  readonly taskWorkers: Map<string, string>
}

export interface SettledDispatch {
  taskId: string
  result?: WorkerDispatchResult
  error?: unknown
  /** Plan used for this dispatch (the repaired plan for the one bounded retry). */
  plan?: WorkspaceRunTaskPlan
  /** Whether this settled dispatch is the single pre-authorized repair retry. */
  retry?: boolean
  /** The previous Worker outcome a repair retry follows. */
  retryResult?: WorkspaceRunPendingRequest['retryResult']
}

/** Host-bound dependencies accepted by `createWorkspaceRunOperations`. */
export interface WorkspaceRunDeps {
  workspace: WorkspaceOperations
  tasks: TaskOperations
  worktrees: TaskWorktreeOperations
  taskPackets: TaskPacketOperations
  workers: WorkerOperations
  integration: TaskIntegrationOperations
  context: ContextOperations
  maxConcurrent: number
  store?: WorkspaceRunStore
  grants?: RunGrantStore
  activity?: WorkspaceRunActivity
  /** Heartbeat cadence while a run is live; falls back to the Config default. */
  heartbeatIntervalMs?: number
  /** Age after which a lease heartbeat is stale; falls back to the Config default. */
  heartbeatTimeoutMs?: number
  /** Configured post-integration verification timing; omitted means `each`. */
  verifyTiming?: VerificationTiming
  /** Plugin-owned overall-review state read by the completion hard check. */
  reviews?: FinalReviewStore
  /**
   * Repair-request ledger the run loop writes its own structured observation
   * to (a stalled integration queue request). Omitted means the plugin store.
   */
  repairRequests?: RepairRequestStore
  /** Shared batch store, annotated with each Host-parsed orchestrator report. */
  batches?: BatchStore
  /** Shared local Git runner used for contract-tag existence checks before a run starts. */
  git?: GitRunner
}

/**
 * Resolved, instance-scoped run dependencies. One runtime exists per
 * `createWorkspaceRunOperations` call and carries the shared run control map,
 * durable stores and the resolved timing defaults used by every domain module.
 */
export interface WorkspaceRunRuntime {
  ctx: Context
  workspace: WorkspaceOperations
  tasks: TaskOperations
  worktrees: TaskWorktreeOperations
  taskPackets: TaskPacketOperations
  workers: WorkerOperations
  integration: TaskIntegrationOperations
  context: ContextOperations
  maxConcurrent: number
  store: WorkspaceRunStore
  grants: RunGrantStore
  activity: WorkspaceRunActivity
  heartbeatIntervalMs: number
  verifyTiming: VerificationTiming
  reviews: FinalReviewStore
  repairRequests: RepairRequestStore
  batches?: BatchStore
  /** Shared local Git runner used for contract-tag existence checks before a run starts. */
  git: GitRunner
  /** One control block per Workspace feature while its run loop is active. */
  activeRuns: Map<string, ActiveRunControl>
  /**
   * Run keys whose `start` call is currently blocked in `waiting-integration`
   * in this process. The Host wake-up suppresses its stale "still suspended,
   * call start again" message while an in-process waiter exists; the marker
   * is process memory only and an empty set after a restart.
   */
  blockedIntegrationWaits: Set<string>
}
