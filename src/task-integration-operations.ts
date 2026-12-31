/**
 * Host-bound Task integration for the bound Domain Lead.
 *
 * Only a Task whose execution state is `review` and whose latest Worker Report
 * is `done` with verification evidence enters integration. The Task Packet
 * resources are recovered from the authoritative Worker Session log, never
 * invented. A bug fix Task's done Report must also carry reproduction evidence
 * and the post-fix result; otherwise integration refuses before any merge and
 * preserves the scene. Before any merge, every assigned repository must show
 * new commits after the recorded baseline, its task worktree must be clean,
 * and the done Report must name commit SHAs inside baseline..taskBranch; a
 * refused gate leaves the ticket in review and preserves the scene. Each
 * repository is then preflighted and merged with a non-fast-forward merge
 * commit into the requirement worktree's current branch. The requirement
 * branch must actually differ from the baseline after the merge. A failure
 * stops the integration, marks the Task `blocked`, reports
 * integrated/not-integrated repositories, and preserves the scene. An aborted
 * merge conflict records the conflict-class blocked cause
 * (`integration-conflict:<task>`) so the ticket is distinguishable from a
 * verification-failed block and a later `requeue_integration` declaration can
 * push it back to `review`; success marks the Task `done`, verifies the merged
 * result, and cleans clean task worktrees/task branches through T10. Nothing is
 * pushed or opened as a PR.
 *
 * Every integration, verification, and task-worktree creation request goes
 * through the per-Workspace serial integration queue (`integration-queue.ts`)
 * and (in this version) waits for the Host background consumer's result. The
 * consumer runs no model Session; it resolves the Workspace through an internal
 * principal and calls these same Task / worktree / integration operations.
 */

import { randomUUID } from 'node:crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session-query'
import type { ExecutionEntry } from './task-tickets.js'
import type { ExecutionState } from './task-tickets.js'
import { isBugKind } from './task-tickets.js'
import { INTEGRATION_CONFLICT_REFERENCE_PREFIX, isVerificationRetryTask } from './task-operations.js'
import type { TaskOperations, TaskView } from './task-operations.js'
import type { TaskWorktreeCreateInput, TaskWorktreeOperations, TaskWorktreeResult } from './task-worktree-operations.js'
import { ticketStem } from './task-worktree-operations.js'
import { taskBranchName, taskRootPath } from './task-worktrees.js'
import type { TaskWorktreeRepoState } from './task-worktrees.js'
import { TaskPacketError, missingRegressionEvidence } from './task-packet-operations.js'
import { WorkerSessionRecordError, readWorkerSessionEvidence } from './worker-session-record.js'
import {
  checkTaskRepoGates,
  mergeTaskBranch,
  preflightTaskRepoMerge,
  requirementChangeSinceBaseline,
  taskBranchMergeState,
  verifyReportCommits,
} from './task-integration.js'
import type {
  TaskRepoGateCheck,
  TaskRepoPreflight,
  TaskReportCommitCheck,
} from './task-integration.js'
import type { GitRunner } from './git-runner.js'
import { IntegrationQueue, appendIntegrationQueueErrorLog, integrationQueueLane } from './integration-queue.js'
import type {
  IntegrationQueueProgressReporter,
  IntegrationQueueRequest,
  IntegrationQueueRequestKind,
  IntegrationQueueResult,
  IntegrationQueueVerifyTarget,
} from './integration-queue.js'
import { orchestratorScopes } from './orchestrator.js'
import type { VerificationConfig } from './config.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import { inspectWorkspaceLayout } from './workspace-layout.js'
import type { ParsedTaskPacket } from './task-packet-operations.js'
import {
  affectedConfigSignature,
  invalidVerificationConfigResults,
  isVerificationReference,
  previousDirtyWorktreeVerdict,
  readVerificationLedger,
  recordVerificationFailureLog,
  recordVerificationLedgerPass,
  recordVerificationLog,
  verificationGateResult,
  verifyRequirementWorktree,
  VERIFICATION_REFERENCE_PREFIX,
} from './task-verification.js'
import { resolveWorkspaceVerifyConfig } from './workspace-verify-config.js'
import type { WorkspaceVerificationAffectedConfig } from './workspace-verify-config.js'
import {
  startVerifyLockHeartbeat,
  WorkspaceVerifyLock,
} from './verify-lock.js'
import type { VerifyLockLease, VerifyLockWait } from './verify-lock.js'
import {
  DEFAULT_WORKSPACE_RUN_HEARTBEAT_INTERVAL_MS,
  DEFAULT_WORKSPACE_RUN_HEARTBEAT_TIMEOUT_MS,
} from './workspace-run-activity.js'
import type {
  VerificationGateResult,
  VerificationOutput,
  VerificationRepoResult,
} from './task-verification.js'

/** Stable failure codes for Task integration eligibility and authorization. */
export type TaskIntegrationErrorCode =
  | 'invalid-request'
  | 'workspace-changed'
  | 'task-not-review'
  | 'task-not-verifiable'
  | 'invalid-worker-report'
  | 'invalid-task-packet'
  | 'missing-regression-evidence'
  | 'no-new-commits'
  | 'dirty-task-worktree'

/** Typed Task integration failure for preconditions that never enter merge. */
export class TaskIntegrationError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable reason.
   * @param details - optional structured facts.
   */
  constructor(
    readonly code: TaskIntegrationErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'TaskIntegrationError'
  }
}

/**
 * Turn a `failed` integration queue request back into the error the caller
 * would have seen before the request was queued.
 */
export function integrationQueueFailure(request: IntegrationQueueRequest): Error {
  const failure = request.result?.failure
  const message = failure?.message ?? request.result?.message
    ?? `The integration queue request ${request.id} failed without a readable reason.`
  if (failure?.name === 'TaskIntegrationError') {
    return new TaskIntegrationError(
      (failure.code ?? 'invalid-request') as TaskIntegrationErrorCode,
      message,
      failure.details ?? {},
    )
  }
  const error = new Error(message) as Error & { code?: string }
  if (failure?.name !== undefined && failure.name !== '') error.name = failure.name
  if (failure?.code !== undefined) error.code = failure.code
  return error
}

/**
 * Read the operation payload of a terminal integration queue request.
 * A `failed` request throws the recorded error; a blocked request returns its
 * payload unchanged so the caller can inspect the operation outcome.
 */
export function integrationQueuePayload<T>(request: IntegrationQueueRequest): T {
  if (request.status === 'failed') throw integrationQueueFailure(request)
  const payload = request.result?.payload as T | undefined
  if (payload === undefined) {
    throw new Error(`The integration queue request ${request.id} finished without a result payload.`)
  }
  return payload
}

/** Input for integrating one reviewed Task. */
export interface TaskIntegrationInput {
  agent: Agent
  feature: string
  task: string
  signal?: AbortSignal
}

/** One repository's integration outcome. */
export interface TaskIntegrationRepoResult {
  repo: string
  requirementPath: string
  requirementBranch?: string
  taskWorktree?: string
  taskBranch?: string
  baseline?: string
  taskHead?: string
  previousHead?: string
  mergeCommit?: string
  status: 'integrated' | 'not-integrated' | 'not-applicable'
  reason?: string
  /** Post-integration verification outcome for this repository, when it ran. */
  verification?: VerificationRepoResult
}

/** Cleanup outcome after successful integration. */
export interface TaskIntegrationCleanupResult {
  changed?: boolean
  taskRoot?: string
  branch?: string
  repos?: TaskWorktreeRepoState[]
  error?: string
}

/** Result of one Task integration attempt. */
export interface TaskIntegrationResult {
  workspace: string
  feature: string
  taskId: string
  /**
   * `superseded`: the Task left `review` while the integration request was in
   * flight (for example an `answer` returned it to `pending`). Nothing was
   * recorded on the ticket and the stale result must not stop the run.
   */
  outcome: 'integrated' | 'blocked' | 'superseded'
  execution: ExecutionState
  integratedRepos: string[]
  notIntegratedRepos: string[]
  repos: TaskIntegrationRepoResult[]
  cleanup?: TaskIntegrationCleanupResult
  /** Post-integration verification outcome for this integration attempt. */
  verification?: VerificationGateResult
  /** Execution number of the integration execution entry recorded on the ticket. */
  recordExecution?: number
  /** The requirement HEAD the verification was decided for, when every repo agreed. */
  verifiedCommit?: string
  /** Same as verifiedCommit: the verified requirement HEAD when every repo agreed. */
  verifiedHead?: string
  /** The verified target commit per repository slot, whenever one was recorded. */
  verifiedCommits?: Record<string, string>
  message: string
  task: TaskView
}

/** Input for one post-integration verification re-run or closeout pass. */
export interface TaskVerificationInput {
  agent: Agent
  feature: string
  task: string
  /** Restrict the verification to these repository slots. */
  repos?: string[]
  /** True when the run loop invokes the configured closeout verification. */
  closeout?: boolean
  signal?: AbortSignal
}

/** Result of one post-integration verification pass. */
export interface TaskVerificationResult {
  workspace: string
  feature: string
  taskId: string
  /**
   * `superseded` is not a failure: the verdict was invalidated while the
   * command ran (another feature advanced the requirement HEAD, or a concurrent
   * change dirtied the worktree after a passing command), so a re-run is
   * needed. The Task stays blocked for the verification-only retry path.
   */
  outcome: 'passed' | 'failed' | 'skipped' | 'not-configured' | 'superseded'
  repos: VerificationRepoResult[]
  verification: string[]
  unresolved: string[]
  recordExecution?: number
  /** The requirement HEAD the verification was decided for, when every repo agreed. */
  verifiedCommit?: string
  /** Same as verifiedCommit: the verified requirement HEAD when every repo agreed. */
  verifiedHead?: string
  /** The verified target commit per repository slot, whenever one was recorded. */
  verifiedCommits?: Record<string, string>
  message: string
  task: TaskView
  cleanup?: TaskIntegrationCleanupResult
}

/** Operations exposed through the Task tool and reusable by later tickets. */
export interface TaskIntegrationOperations {
  /** Enqueue the Task integration request on the per-Workspace serial queue and wait for its result. */
  integrate(input: TaskIntegrationInput): Promise<TaskIntegrationResult>
  /**
   * Re-run the post-integration verification for a Task whose earlier
   * verification failed (without re-dispatching its Worker), or run the
   * configured closeout verification for an already integrated Task. It is
   * queued on the same per-Workspace serial integration queue and awaited.
   */
  verify(input: TaskVerificationInput): Promise<TaskVerificationResult>
  /**
   * Enqueue Task-worktree creation on the same per-Workspace serial integration
   * queue and wait for its result. This is the first of the three queued stages
   * (create task worktree -> integration merge -> post-integration verification).
   */
  createWorktree(input: TaskWorktreeCreateInput): Promise<TaskWorktreeResult>
  /**
   * Submit one integration request without waiting for the Host consumer.
   * The returned request may already be terminal (a duplicate submission can
   * join an existing completed integration). The run loop persists its id and
   * resumes when the terminal request is observed.
   */
  enqueueIntegrate(input: TaskIntegrationInput): Promise<IntegrationQueueRequest>
  /** Submit one verification request without waiting for the Host consumer. */
  enqueueVerify(input: TaskVerificationInput): Promise<IntegrationQueueRequest>
  /** Submit one task-worktree request without waiting for the Host consumer. */
  enqueueCreateWorktree(input: TaskWorktreeCreateInput): Promise<IntegrationQueueRequest>
  /** Read the current state of one integration queue request by id. */
  queueRequest(id: string): Promise<IntegrationQueueRequest | undefined>
  /** Wait until one queue request reaches a terminal status (the Host consumer keeps draining). */
  waitQueueRequest(id: string, signal?: AbortSignal): Promise<IntegrationQueueRequest>
  /**
   * Re-arm the Workspace-lane consumer that owns this request when the request
   * is still queued/running but the lane has no live in-memory pump. Idempotent:
   * a live pump is left alone and a request is never claimed twice. The
   * waiting-integration wait tick calls it so a lost consumer self-heals.
   */
  ensureQueueScheduled(id: string): Promise<void>
  /**
   * One queued request's position in its lane's non-terminal FIFO order, or
   * undefined when it is running / unknown. Read-only: the panel and the run
   * record use it to say "第 N 位".
   */
  queuePosition(id: string): Promise<{ position: number; ahead: number } | undefined>
  /**
   * Observe requests reaching a terminal status. The run Host wake-up uses
   * this to send a message to the Session that submitted the request.
   */
  onQueueTerminal(listener: (request: IntegrationQueueRequest) => void): () => void
  /**
   * Observe a running request's persisted progress (phase, detail, heartbeat,
   * output tail). Used to record detailed, non-context progress on the run.
   */
  onQueueProgress(listener: (request: IntegrationQueueRequest) => void): () => void
}

/**
 * Whether the latest execution entry is a post-integration verification
 * failure. The detection lives in `task-operations` so the shared run-entry
 * predicate and this integration gate can never disagree.
 */
export function isVerificationBlockedTask(task: TaskView): boolean {
  return isVerificationRetryTask(task)
}

/**
 * Whether a passing post-integration verification re-run must also append the
 * `integration:<taskId>` done entry that a one-shot integration writes.
 *
 * `isIntegrated()` and the overall review gate keep accepting only that entry.
 * A Task blocked by the verification gate has none, so the passing re-run
 * records it after the earlier merge. A Task that already carries it (for
 * example a closeout verification re-run of an already integrated Task) must
 * never accumulate a duplicate.
 */
function needsIntegrationEvidence(
  task: TaskView,
  outcome: VerificationGateResult['outcome'],
): boolean {
  if (outcome === 'failed' || outcome === 'not-configured') return false
  if (task.execution !== 'blocked') return false
  return !task.executionEntries.some(entry => (
    entry.status === 'done' && entry.reference === `integration:${task.id}`
  ))
}

/**
 * The repository slots a Task actually integrated, read from the artifacts of
 * its latest integration (`integration:<task>`) or post-integration
 * verification (`verification:<task>`) Execution entry that recorded the
 * per-repository outcome. A 0-commit write-scope repository is recorded as
 * `not integrated` and is therefore absent: post-integration verification
 * (inline and retry) covers only the repositories the Task actually merged.
 * Returns undefined when no such record exists (for example an older ticket),
 * so callers keep the previous all-repositories scope.
 *
 * @param task - one Task view carrying its append-only Execution entries.
 * @returns the integrated repository slots, or undefined when unknown.
 */
export function integratedTaskRepos(task: TaskView): string[] | undefined {
  for (let index = task.executionEntries.length - 1; index >= 0; index -= 1) {
    const entry = task.executionEntries[index]
    if (entry === undefined) continue
    if (entry.reference !== `integration:${task.id}` && !isVerificationReference(entry.reference)) continue
    if (entry.artifacts === undefined) continue
    const repos: string[] = []
    for (const artifact of entry.artifacts) {
      // repoArtifact() writes `<repo>: merged <branch> (<head>) as merge commit ...`
      // for every repository that was really merged.
      const separator = artifact.indexOf(': merged ')
      if (separator <= 0) continue
      const repo = artifact.slice(0, separator)
      if (!repos.includes(repo)) repos.push(repo)
    }
    return repos
  }
  return undefined
}

/**
 * Read the shared verification gate out of the leader queue request's result.
 * Returns undefined when the leader ended before producing a verification
 * gate (for example it threw), so the follower runs its own verification.
 */
function sharedVerificationGate(result: IntegrationQueueResult): VerificationGateResult | undefined {
  const payload = result.payload as Partial<TaskVerificationResult> | undefined
  if (payload === undefined || payload === null || typeof payload !== 'object') return undefined
  const outcome = payload.outcome
  if (outcome !== 'passed' && outcome !== 'failed' && outcome !== 'skipped'
    && outcome !== 'not-configured' && outcome !== 'superseded') return undefined
  if (!Array.isArray(payload.repos) || !Array.isArray(payload.verification)
    || !Array.isArray(payload.unresolved)) return undefined
  const verifiedCommits = payload.verifiedCommits
  return {
    outcome,
    repos: payload.repos.map(repo => ({
      ...repo,
      ...(repo.headMoves === undefined ? {} : { headMoves: repo.headMoves.map(move => ({ ...move })) }),
      ...(repo.dirtyPaths === undefined ? {} : { dirtyPaths: [...repo.dirtyPaths] }),
    })),
    verification: [...payload.verification],
    unresolved: [...payload.unresolved],
    message: typeof payload.message === 'string' ? payload.message : '',
    ...(typeof payload.verifiedCommit === 'string' ? { verifiedCommit: payload.verifiedCommit } : {}),
    ...(typeof payload.verifiedHead === 'string' ? { verifiedHead: payload.verifiedHead } : {}),
    ...(verifiedCommits === undefined ? {} : { verifiedCommits: { ...verifiedCommits } }),
  }
}

export function isWorkerReportEntry(entry: ExecutionEntry): boolean {
  if (typeof entry.reference === 'string' && entry.reference.startsWith('worker-session:')) return true
  const worker = typeof entry.worker === 'string' ? entry.worker.trim() : ''
  return worker !== '' && worker !== 'none'
}

function latestWorkerReportEntry(entries: readonly ExecutionEntry[]): ExecutionEntry | undefined {
  let latest: ExecutionEntry | undefined
  for (const entry of entries) {
    if (!isWorkerReportEntry(entry)) continue
    if (latest === undefined || entry.execution >= latest.execution) latest = entry
  }
  return latest
}

function workerSessionId(entry: ExecutionEntry): { id?: string; problem?: string } {
  const reference = typeof entry.reference === 'string' ? entry.reference.trim() : ''
  const referenceId = reference.startsWith('worker-session:')
    ? reference.slice('worker-session:'.length).trim()
    : ''
  const field = typeof entry.worker === 'string' ? entry.worker.trim() : ''
  const fieldId = field === '' || field === 'none' ? '' : field
  if (referenceId !== '' && fieldId !== '' && referenceId !== fieldId) {
    return {
      problem: `The latest Worker Report names Worker ${JSON.stringify(fieldId)} but references worker-session:${referenceId}; refusing to choose one.`,
    }
  }
  const id = referenceId !== '' ? referenceId : fieldId
  if (id === '') {
    return { problem: 'The latest Worker Report has no Worker Session id (worker-session:<id>).' }
  }
  return { id }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Combine one captured command output the way the queue's output tail expects it. */
function verificationOutputText(output: VerificationOutput | undefined): string {
  if (output === undefined) return ''
  return [output.stdout, output.stderr].filter(part => part !== '').join('\n')
}

/** Resolve after `ms`, or reject with the abort reason when the signal fires. */
function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason instanceof Error ? signal.reason : new Error('The operation was aborted.'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function repoArtifact(result: TaskIntegrationRepoResult): string {
  if (result.status === 'integrated') {
    return `${result.repo}: merged ${result.taskBranch ?? 'task branch'} `
      + `(${result.taskHead ?? 'unknown head'}) as merge commit ${result.mergeCommit ?? 'unknown'}`
  }
  if (result.status === 'not-applicable') {
    return `${result.repo}: read-only Task, no merge needed`
  }
  return `${result.repo}: not integrated${result.reason === undefined ? '' : ` — ${result.reason}`}`
}

/**
 * Drop the structured selection fields from the tool-visible integration
 * result. The `superagent_task integrate` output schema in `src/task-tools.ts`
 * is declared with `additionalProperties: false` and that file is outside
 * this Task's write scope; the same facts stay readable in the `verification`
 * evidence lines and in `message` (unchanged string fields). Internal callers
 * (the ledger recording, proofs and tests) still see the full result.
 */
function toolVisibleVerificationRepo(result: VerificationRepoResult): VerificationRepoResult {
  const { verifiedHead: _verifiedHead, selection: _selection, selectedTests: _selectedTests, ...rest } = result
  return rest
}

function toolVisibleVerificationGate(gate: VerificationGateResult): VerificationGateResult {
  const { verifiedHead: _verifiedHead, ...rest } = gate
  return { ...rest, repos: gate.repos.map(toolVisibleVerificationRepo) }
}

function toolVisibleIntegrationResult(result: TaskIntegrationResult): TaskIntegrationResult {
  const { verifiedHead: _verifiedHead, ...rest } = result
  return {
    ...rest,
    repos: result.repos.map(repo => (
      repo.verification === undefined
        ? repo
        : { ...repo, verification: toolVisibleVerificationRepo(repo.verification) }
    )),
    ...(result.verification === undefined
      ? {}
      : { verification: toolVisibleVerificationGate(result.verification) }),
  }
}

/**
 * Create Task integration operations bound to the real Host and plugin config.
 * @param ctx - real Host context providing the official session query service.
 * @param deps - shared Workspace, Task, Task worktree operations and Git runner.
 * @returns serialized Task integration operations for the bound Domain Lead.
 */
export function createTaskIntegrationOperations(
  ctx: Context,
  deps: {
    workspace: WorkspaceOperations
    tasks: TaskOperations
    worktrees: TaskWorktreeOperations
    git: GitRunner
    /** Validated plugin Config `verify` section; omitted means unconfigured. */
    verify?: VerificationConfig
    /** Trailing verification-output lines kept on each queue request; defaults to 20. */
    outputTailLines?: number
    /** Persistent per-Workspace verify/merge lock; defaults to the plugin-owned store. */
    verifyLock?: WorkspaceVerifyLock
    /** Heartbeat cadence while a verification or merge holds the lock. */
    heartbeatIntervalMs?: number
    /** Heartbeat age after which a lock holder is judged stalled. */
    heartbeatTimeoutMs?: number
    /**
     * How long an integration waits for another actor's in-progress merge to
     * leave the shared requirement worktree clean before blocking.
     */
    sharedWorktreeDirtyWaitMs?: number
    /**
     * Short grace for dirt entirely outside this Task's write scope when no Git
     * operation marker is visible (the other operation may be between steps).
     */
    sharedWorktreeOtherDirtyGraceMs?: number
    /** Poll interval while waiting for the shared requirement worktree to become clean. */
    sharedWorktreeDirtyPollMs?: number
  },
): TaskIntegrationOperations {
  const { tasks, worktrees, git } = deps
  const verifyConfig: VerificationConfig = deps.verify ?? { timing: 'each', repos: {} }
  const verifyLock = deps.verifyLock ?? new WorkspaceVerifyLock()
  const heartbeatIntervalMs = deps.heartbeatIntervalMs ?? DEFAULT_WORKSPACE_RUN_HEARTBEAT_INTERVAL_MS
  const heartbeatTimeoutMs = deps.heartbeatTimeoutMs ?? DEFAULT_WORKSPACE_RUN_HEARTBEAT_TIMEOUT_MS
  const sharedWorktreeDirtyWaitMs = deps.sharedWorktreeDirtyWaitMs ?? 10 * 60_000
  const sharedWorktreeOtherDirtyGraceMs = deps.sharedWorktreeOtherDirtyGraceMs ?? 2_000
  const sharedWorktreeDirtyPollMs = deps.sharedWorktreeDirtyPollMs ?? 250

  /**
   * Refresh the held lock and the queue request's own heartbeat on a timer, so
   * a long verification command is live rather than stalled. The timer is
   * stopped before the lease is released.
   */
  function startLeaseHeartbeat(
    lease: VerifyLockLease,
    progress: IntegrationQueueProgressReporter | undefined,
  ): () => void {
    return startVerifyLockHeartbeat({
      lease,
      intervalMs: heartbeatIntervalMs,
      ...(progress === undefined
        ? {}
        : { onHeartbeat: async () => { await progress({ heartbeat: true }) } }),
      onError: (error) => {
        ctx.logger.warn('superagent: refreshing the verify/merge lock heartbeat failed: %o', error)
      },
    })
  }

  /**
   * Run one verification while holding the shared read lock. The lock keeps a
   * merge from touching the requirement worktree during the command; it does
   * not block task-worktree creation or Worker dispatch.
   */
  async function withVerificationReadLock<T>(input: {
    workspace: string
    requestId: string
    feature: string
    task: string
    signal?: AbortSignal | undefined
    progress?: IntegrationQueueProgressReporter | undefined
  }, body: () => Promise<T>): Promise<T> {
    const lease = await verifyLock.acquireRead({
      workspace: input.workspace,
      requestId: input.requestId,
      feature: input.feature,
      task: input.task,
      heartbeatTimeoutMs,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...(input.progress === undefined
        ? {}
        : {
            onWait: async (wait: VerifyLockWait) => {
              await input.progress?.({ phase: 'waiting', detail: `waiting: ${wait.reason}` })
            },
          }),
    })
    const stopHeartbeat = startLeaseHeartbeat(lease, input.progress)
    try {
      return await body()
    } finally {
      stopHeartbeat()
      await lease.release()
    }
  }

  async function recordOutcome(
    agent: Agent,
    feature: string,
    taskId: string,
    state: 'done' | 'blocked',
    values: {
      summary: string
      reference: string
      artifacts?: string[]
      verification?: string[]
      unresolved?: string[]
      continuation: string
    },
    signal?: AbortSignal,
  ): Promise<{ task: TaskView; execution?: number; superseded?: true }> {
    // The Task may have left `review` while the merge and verification were
    // running (a human `answer` returns it to `pending`). Re-read the ticket at
    // the moment of the write: a stale integration result must never append
    // its Report or write done/blocked over the newer execution state.
    const current = (await tasks.read({
      agent,
      feature,
      task: taskId,
      ...(signal === undefined ? {} : { signal }),
    })).task
    if (current.execution !== 'review') {
      return { task: current, superseded: true }
    }
    const appended = await tasks.appendReport({
      agent,
      feature,
      task: taskId,
      status: state,
      worker: 'none',
      summary: values.summary,
      reference: values.reference,
      ...(values.artifacts === undefined ? {} : { artifacts: values.artifacts }),
      ...(values.verification === undefined ? {} : { verification: values.verification }),
      ...(values.unresolved === undefined ? {} : { unresolved: values.unresolved }),
      continuation: values.continuation,
      ...(signal === undefined ? {} : { signal }),
    })
    const updated = await tasks.setExecution({
      agent,
      feature,
      task: taskId,
      state,
      ...(signal === undefined ? {} : { signal }),
    })
    return {
      task: updated.task,
      ...(appended.execution === undefined ? {} : { execution: appended.execution }),
    }
  }

  /**
   * Read the authoritative Task Packet for a Task whose Worker Report was
   * accepted. Used by the verification-only paths so a post-integration
   * verification re-run never needs to re-dispatch the Worker.
   */
  async function recoverVerificationPacket(task: TaskView): Promise<{ packet: ParsedTaskPacket; sessionId: string }> {
    const entry = latestWorkerReportEntry(task.executionEntries)
    if (entry === undefined) {
      throw new TaskIntegrationError(
        'invalid-worker-report',
        `Task ${task.id} has no Worker Report execution entry to recover its Task Packet from.`,
        { task: task.id },
      )
    }
    if (entry.status !== 'done') {
      throw new TaskIntegrationError(
        'invalid-worker-report',
        `Task ${task.id}'s latest Worker Report status is ${entry.status}; verification needs the done Report.`,
        { task: task.id, status: entry.status },
      )
    }
    const session = workerSessionId(entry)
    if (session.id === undefined) {
      throw new TaskIntegrationError(
        'invalid-worker-report',
        session.problem ?? `Task ${task.id} has no Worker Session to verify its Report.`,
        { task: task.id },
      )
    }
    let evidence
    try {
      evidence = await readWorkerSessionEvidence(ctx.sessionQuery, session.id, task.id)
    } catch (error) {
      if (error instanceof TaskPacketError) {
        throw new TaskIntegrationError('invalid-task-packet', error.message, { ...error.details, task: task.id })
      }
      if (error instanceof WorkerSessionRecordError) {
        throw new TaskIntegrationError('invalid-worker-report', error.message, { ...error.details, task: task.id })
      }
      throw error
    }
    if (evidence.report.status !== 'done' || evidence.report.verification.length === 0) {
      throw new TaskIntegrationError(
        'invalid-worker-report',
        `Worker Session ${JSON.stringify(session.id)} does not contain a done Report with verification evidence; `
          + `Task ${task.id} cannot be verified.`,
        { task: task.id, worker: session.id },
      )
    }
    if (evidence.packet.taskId !== task.id) {
      throw new TaskIntegrationError(
        'invalid-task-packet',
        `The recovered Task Packet names ${evidence.packet.taskId}, not ${task.id}.`,
      )
    }
    return { packet: evidence.packet, sessionId: session.id }
  }

  /**
   * Run the configured verification for a verification-blocked Task (a retry
   * after a new authorization, no Worker re-dispatch) or for an already
   * integrated Task at closeout. Record the result in the ticket Execution
   * record and apply the gate's state transition.
   */
  async function verifyTaskInternal(input: {
    root: string
    agent: Agent
    feature: string
    task: TaskView
    repos?: string[] | undefined
    closeout?: boolean | undefined
    signal?: AbortSignal | undefined
    /** Queue request whose execution holds the shared verification read lock. */
    requestId?: string | undefined
    /** Reports phase/detail/output while the verification command runs. */
    onProgress?: IntegrationQueueProgressReporter | undefined
    /**
     * Gate of a verification another request already ran for the same
     * (workspace, repo, HEAD). Present when this request joined that shared
     * verification: no command runs here and only this ticket's own record and
     * state transition are written.
     */
    sharedGate?: VerificationGateResult | undefined
  }): Promise<TaskVerificationResult> {
    const { root, agent, feature, task } = input
    const signal = input.signal
    const blocked = isVerificationBlockedTask(task)
    if (!blocked && !(input.closeout === true && task.execution === 'done')) {
      throw new TaskIntegrationError(
        'task-not-verifiable',
        `Task ${task.id} execution is ${task.execution}; verification can be re-run for a Task blocked by the `
          + 'post-integration verification gate, or at closeout for a done Task.',
        { task: task.id, execution: task.execution },
      )
    }
    const recovered = input.sharedGate === undefined ? await recoverVerificationPacket(task) : undefined
    // A verification re-run covers only the repositories the Task actually
    // integrated. The artifacts of the latest integration / verification
    // record list those repositories; a 0-commit no-op that was never merged
    // is not among them, so its command is neither run nor able to block or
    // dirty the retry. An explicit `repos` filter (closeout) still wins.
    const scopedRepos = input.repos ?? integratedTaskRepos(task)
    const resources = recovered === undefined
      ? []
      : recovered.packet.resources.repos.filter(resource => (
        scopedRepos === undefined || scopedRepos.includes(resource.repo)
      ))
    const directive = task.verify
    const skipReason = directive?.skip === true && directive.reason !== undefined && directive.reason !== ''
      ? directive.reason
      : undefined
    let gate: VerificationGateResult
    if (input.sharedGate !== undefined) {
      // This request joined a shared verification of the same HEAD: reuse the
      // leader's command outcome and evidence, record this ticket's own
      // execution entry and state transition below, and run no command again.
      gate = input.sharedGate
    } else if (skipReason !== undefined) {
      gate = verificationGateResult(resources.map(resource => ({
        repo: resource.repo,
        requirementPath: resource.requirementWorktree,
        status: 'skipped' as const,
        durationMs: 0,
        summary: `The ticket declares **Verify:** skip — ${skipReason}; the Host did not run verification.`,
      })))
    } else {
      // A Workspace's own `.scratch/verify-config.json` wins; the plugin
      // profile `verify` table is only the fallback when that file is absent.
      const resolved = await resolveWorkspaceVerifyConfig({ workspace: root, profile: verifyConfig })
      if (resolved.source === 'invalid') {
        gate = verificationGateResult(invalidVerificationConfigResults(resources, resolved.message))
      } else if (input.closeout === true && resolved.config.timing !== 'closeout') {
        // The Workspace asks for `each`: the inline integration verification
        // already decided this result, so a closeout pass must not run the
        // command again (and must not write another ticket entry).
        const current = await tasks.read({
          agent,
          feature,
          task: task.id,
          ...(signal === undefined ? {} : { signal }),
        })
        return {
          workspace: root,
          feature,
          taskId: task.id,
          outcome: 'skipped',
          repos: [],
          verification: [],
          unresolved: [],
          message: `Workspace verification timing is ${JSON.stringify(resolved.config.timing)}; `
            + 'the closeout verification pass did not run.',
          task: current.task,
        }
      } else {
        gate = await withVerificationReadLock({
          workspace: root,
          requestId: input.requestId ?? `verify:${task.id}`,
          feature,
          task: task.id,
          ...(signal === undefined ? {} : { signal }),
          ...(input.onProgress === undefined ? {} : { progress: input.onProgress }),
        }, async () => {
          const results: VerificationRepoResult[] = []
          const outputs = new Map<string, VerificationOutput>()
          // The durable per-repository verified-HEAD ledger: same-HEAD reuse,
          // docs-only skip and the changed-path affected selection read it.
          const ledgerRead = await readVerificationLedger({ workspace: root, feature })
          // The one dirty-worktree re-run budget is per Task and lives in the
          // ticket's own Execution entries, so a retry never has to keep a second
          // counter: a previous dirty-worktree verdict spends it.
          const dirtyWorktreeRerun = previousDirtyWorktreeVerdict(task.id, task.executionEntries)
          for (const resource of resources) {
            const repoConfig = resolved.config.repos[resource.repo]
            await input.onProgress?.({
              phase: 'verifying',
              detail: repoConfig?.command ?? resource.repo,
            })
            results.push(await verifyRequirementWorktree({
              repo: resource.repo,
              requirementPath: resource.requirementWorktree,
              config: repoConfig,
              git,
              // The previous passes for this repository decide reuse / docs-only
              // skip / affected selection; an unreadable ledger is no reason to
              // skip (the full command runs).
              ...(ledgerRead.ledger.repos[resource.repo] === undefined
                ? {}
                : { ledgerEntry: ledgerRead.ledger.repos[resource.repo] }),
              ...(ledgerRead.warning === undefined ? {} : { ledgerWarning: ledgerRead.warning }),
              ...(signal === undefined ? {} : { signal }),
              ...(dirtyWorktreeRerun ? { dirtyWorktreeRerun: true } : {}),
              onOutput: output => {
                outputs.set(resource.repo, output)
                // Stream the bounded tail while the command is still running:
                // the queue keeps only the trailing lines and the wait dock
                // reads them from the request. A progress failure never
                // interrupts the verification.
                if (input.onProgress !== undefined) {
                  void input.onProgress({ output: verificationOutputText(output) }).catch(() => undefined)
                }
              },
            }))
            // The command's captured output is the only live progress a
            // verification produces; recording it here refreshes the heartbeat and
            // the bounded output tail for the panel and the run record.
            await input.onProgress?.({
              output: verificationOutputText(outputs.get(resource.repo)),
            })
          }
          // A verify request (closeout / verification retry) also writes its
          // complete output when it passed, so the success stays locatable
          // under .scratch/<feature>/verifications just like a failure.
          await recordVerificationLog({
            workspace: root,
            feature,
            task: task.id,
            results,
            outputs,
          })
          // Only a real pass updates the ledger (the log path is attached by
          // recordVerificationLog above). A reused verdict writes nothing.
          for (const result of results) {
            if (result.status !== 'passed' || result.selection?.mode === 'reused') continue
            const passedRepoConfig = resolved.config.repos[result.repo]
            await recordVerificationLedgerPass({
              workspace: root,
              feature,
              repo: result.repo,
              taskId: task.id,
              result,
              fullCommand: passedRepoConfig?.command ?? result.command ?? '',
              ...(passedRepoConfig === undefined
                ? {}
                : {
                    affectedSignature: affectedConfigSignature(
                      (passedRepoConfig as { affected?: WorkspaceVerificationAffectedConfig }).affected,
                    ),
                  }),
            })
          }
          return verificationGateResult(results)
        })
      }
    }
    if (gate.outcome === 'not-configured') {
      const current = await tasks.read({
        agent,
        feature,
        task: task.id,
        ...(signal === undefined ? {} : { signal }),
      })
      return {
        workspace: root,
        feature,
        taskId: task.id,
        outcome: 'not-configured',
        repos: gate.repos,
        verification: gate.verification,
        unresolved: [],
        ...(gate.verifiedCommit === undefined ? {} : { verifiedCommit: gate.verifiedCommit }),
        ...(gate.verifiedHead === undefined ? {} : { verifiedHead: gate.verifiedHead }),
        ...(gate.verifiedCommits === undefined ? {} : { verifiedCommits: gate.verifiedCommits }),
        message: gate.message,
        task: current.task,
      }
    }
    // Verification ran against a snapshot; the ticket may have been answered
    // or otherwise changed meanwhile. Never record a stale verification
    // verdict (and never write done) over the newer execution state.
    const stillCurrent = await tasks.read({
      agent,
      feature,
      task: task.id,
      ...(signal === undefined ? {} : { signal }),
    })
    if (stillCurrent.task.execution !== task.execution) {
      throw new TaskIntegrationError(
        'task-not-verifiable',
        `Task ${task.id} execution changed from ${task.execution} to ${stillCurrent.task.execution} while verification was running; the stale verification result was not recorded.`,
        { task: task.id, previous: task.execution, execution: stillCurrent.task.execution },
      )
    }
    const failed = gate.outcome === 'failed'
    // A moved requirement HEAD or a worktree dirtied by a concurrent change is
    // not a code failure: the verdict is invalid, the Task stays rerunnable,
    // and the record says why.
    const superseded = gate.outcome === 'superseded'
    const supersededByDirtyWorktree = gate.repos.some(repo => repo.supersedeReason === 'dirty-worktree')
    // The one automatic dirty-worktree re-run already found the worktree dirty
    // again: this is the bounded failure fallback, not another rerun.
    const dirtyWorktreeFallback = gate.repos.some(repo => repo.status === 'failed'
      && repo.dirtyPaths !== undefined)
    const appended = await tasks.appendReport({
      agent,
      feature,
      task: task.id,
      status: failed || superseded ? 'blocked' : 'done',
      worker: 'none',
      summary: failed
        ? `Post-integration verification failed for Task ${task.id}: ${gate.message}`
        : superseded
          ? `Post-integration verification superseded for Task ${task.id}: ${gate.message}`
          : gate.outcome === 'skipped'
            ? `Post-integration verification skipped for Task ${task.id}: ${gate.message}`
            : `Post-integration verification passed for Task ${task.id}: ${gate.message}`,
      reference: `${VERIFICATION_REFERENCE_PREFIX}${task.id}`,
      verification: gate.verification,
      ...(gate.unresolved.length === 0 ? {} : { unresolved: gate.unresolved }),
      continuation: failed
        ? (dirtyWorktreeFallback
          ? 'The command exited 0 but the requirement worktree stayed dirty through the one automatic re-run: this is an '
            + 'environment problem, not a code failure. Merged commits and the scene are preserved; clean the named paths, '
            + 'then the next authorization re-runs verification without re-dispatching the Worker.'
          : 'Merged commits and the requirement worktree are preserved; after the next authorization the Host re-runs verification without re-dispatching the Worker.')
        : superseded
          ? (supersededByDirtyWorktree
            ? 'The result is not a code failure: the command exited 0 but the requirement worktree was dirty afterwards '
              + '(a concurrent change). Nothing was rolled back; after the next authorization the Host re-runs verification '
              + 'once without re-dispatching the Worker, and a second consecutive dirty verdict is reported as a failure.'
            : 'The result is not a code failure: another feature advanced the requirement HEAD while verification ran. '
              + 'Nothing was rolled back; after the next authorization the Host re-runs verification without re-dispatching the Worker.')
          : task.execution === 'blocked'
            ? 'Post-integration verification passed on re-run; the Task is done.'
            : 'Post-integration closeout verification passed.',
      ...(signal === undefined ? {} : { signal }),
    })
    let updatedTask = appended.task
    let recordExecution = appended.execution
    let cleanup: TaskIntegrationCleanupResult | undefined
    if (failed || superseded) {
      if (task.execution === 'done') {
        // Closeout verification could not confirm the merged scene and must be
        // re-run on the new HEAD; move the done Task back so the existing
        // verification-only retry path applies.
        const changed = await tasks.setVerificationState({
          agent,
          feature,
          task: task.id,
          state: 'blocked',
          ...(signal === undefined ? {} : { signal }),
        })
        updatedTask = changed.task
      }
    } else if (task.execution === 'blocked') {
      const changed = await tasks.setVerificationState({
        agent,
        feature,
        task: task.id,
        state: 'done',
        ...(signal === undefined ? {} : { signal }),
      })
      updatedTask = changed.task
      if (needsIntegrationEvidence(task, gate.outcome)) {
        // The first integration merged but its verification failed, so the
        // one-shot done `integration:<taskId>` entry was never written. The
        // passing re-run records that missing evidence now, after the
        // verification entry, without touching any existing entry.
        const evidence = await tasks.appendReport({
          agent,
          feature,
          task: task.id,
          status: 'done',
          worker: 'none',
          summary: `Integration for Task ${task.id} completed before this entry (the merge happened earlier); `
            + (gate.outcome === 'skipped'
              ? 'this entry records that the post-integration verification re-run was skipped per the ticket directive.'
              : 'this entry records that the post-integration verification re-run passed.'),
          reference: `integration:${task.id}`,
          continuation: gate.outcome === 'skipped'
            ? 'The earlier merge and the skipped verification re-run are both recorded; the Task is done.'
            : 'The earlier merge and the passing verification re-run are both recorded; the Task is done.',
          ...(signal === undefined ? {} : { signal }),
        })
        updatedTask = evidence.task
        if (evidence.execution !== undefined) recordExecution = evidence.execution
      }
      const stem = ticketStem(task.file, feature)
      const taskRoot = taskRootPath(root, feature, stem)
      const branchName = taskBranchName(feature, stem)
      try {
        const cleaned = await worktrees.cleanup({
          agent,
          feature,
          task: task.id,
          ...(signal === undefined ? {} : { signal }),
        })
        cleanup = {
          changed: cleaned.changed,
          taskRoot: cleaned.taskRoot,
          branch: cleaned.branch,
          repos: cleaned.repos,
        }
      } catch (error) {
        cleanup = {
          changed: false,
          taskRoot,
          branch: branchName,
          error: errorText(error),
        }
      }
    }
    return {
      workspace: root,
      feature,
      taskId: task.id,
      outcome: gate.outcome,
      repos: gate.repos,
      verification: gate.verification,
      unresolved: gate.unresolved,
      ...(gate.verifiedCommit === undefined ? {} : { verifiedCommit: gate.verifiedCommit }),
      ...(gate.verifiedHead === undefined ? {} : { verifiedHead: gate.verifiedHead }),
      ...(gate.verifiedCommits === undefined ? {} : { verifiedCommits: gate.verifiedCommits }),
      ...(recordExecution === undefined ? {} : { recordExecution }),
      message: failed
        ? `Post-integration verification failed for Task ${task.id}: ${gate.message}. `
          + (dirtyWorktreeFallback
            ? 'The command exited 0 but the requirement worktree stayed dirty through the one automatic re-run, so the '
              + 'merged scene is preserved and a person must clean the named paths before the next verification.'
            : 'The Task is blocked; merged commits and the requirement worktree are preserved and nothing was rolled back.')
        : superseded
          ? `Post-integration verification superseded for Task ${task.id}: ${gate.message}. `
            + (supersededByDirtyWorktree
              ? 'This is not a code failure: the command exited 0 but the requirement worktree was dirty afterwards. '
                + 'Nothing was rolled back and the Task is blocked only for a verification-only re-run after the next authorization.'
              : 'This is a concurrent-merge race, not a code failure: nothing was rolled back and the Task is blocked '
                + 'only for a verification-only re-run after the next authorization.')
          : `Post-integration verification ${gate.outcome} for Task ${task.id}: ${gate.message}`,
      task: updatedTask,
      ...(cleanup === undefined ? {} : { cleanup }),
    }
  }

  async function integrateInternal(input: {
    root: string
    agent: Agent
    feature: string
    task: string
    signal?: AbortSignal
    /** Queue request whose execution holds the merge write lock. */
    requestId?: string | undefined
    /** Reports phase/detail/output while the merge and verification run. */
    progress?: IntegrationQueueProgressReporter | undefined
  }): Promise<TaskIntegrationResult> {
    const root = input.root
    const read = await tasks.read({
      agent: input.agent,
      feature: input.feature,
      task: input.task,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    if (read.workspace !== root) {
      throw new TaskIntegrationError(
        'workspace-changed',
        `The Session's bound Workspace changed from ${root} to ${read.workspace} while reading the Task.`,
      )
    }
    const feature = read.feature
    const task = read.task
    if (task.execution !== 'review') {
      if (isVerificationBlockedTask(task)) {
        // A Task blocked only by the post-integration verification gate can
        // re-run that verification after the next authorization. Nothing is
        // merged again and no Worker is dispatched. The retry is scoped to
        // the repositories the Task actually integrated: a 0-commit no-op is
        // never verified and never reported in integratedRepos.
        const retryRepos = integratedTaskRepos(task)
        const verified = await verifyTaskInternal({
          root,
          agent: input.agent,
          feature,
          task,
          ...(retryRepos === undefined ? {} : { repos: retryRepos }),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
          ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
          ...(input.progress === undefined ? {} : { onProgress: input.progress }),
        })
        const retriedRepos: TaskIntegrationRepoResult[] = verified.repos.map(repo => ({
          repo: repo.repo,
          requirementPath: repo.requirementPath,
          status: 'integrated' as const,
          verification: repo,
          ...(repo.status === 'passed' || repo.status === 'skipped' ? {} : { reason: repo.summary }),
        }))
        return {
          workspace: root,
          feature,
          taskId: task.id,
          outcome: verified.outcome === 'failed' ? 'blocked' : 'integrated',
          execution: verified.task.execution as ExecutionState,
          integratedRepos: retriedRepos.map(repo => repo.repo),
          notIntegratedRepos: [],
          repos: retriedRepos,
          ...(verified.cleanup === undefined ? {} : { cleanup: verified.cleanup }),
          verification: {
            outcome: verified.outcome,
            repos: verified.repos,
            verification: verified.verification,
            unresolved: verified.unresolved,
            message: verified.message,
            ...(verified.verifiedCommit === undefined ? {} : { verifiedCommit: verified.verifiedCommit }),
            ...(verified.verifiedHead === undefined ? {} : { verifiedHead: verified.verifiedHead }),
            ...(verified.verifiedCommits === undefined ? {} : { verifiedCommits: verified.verifiedCommits }),
          },
          ...(verified.recordExecution === undefined ? {} : { recordExecution: verified.recordExecution }),
          ...(verified.verifiedCommit === undefined ? {} : { verifiedCommit: verified.verifiedCommit }),
          ...(verified.verifiedHead === undefined ? {} : { verifiedHead: verified.verifiedHead }),
          ...(verified.verifiedCommits === undefined ? {} : { verifiedCommits: verified.verifiedCommits }),
          message: verified.message,
          task: verified.task,
        }
      }
      throw new TaskIntegrationError(
        'task-not-review',
        `Task ${task.id} execution is ${task.execution}; only a review Task with a done Worker Report and verification evidence can be integrated.`,
        { task: task.id, execution: task.execution },
      )
    }
    const entry = latestWorkerReportEntry(task.executionEntries)
    if (entry === undefined) {
      throw new TaskIntegrationError(
        'invalid-worker-report',
        `Task ${task.id} is in review but has no Worker Report execution entry to integrate.`,
        { task: task.id },
      )
    }
    if (entry.status !== 'done') {
      throw new TaskIntegrationError(
        'invalid-worker-report',
        `Task ${task.id}'s latest Worker Report status is ${entry.status}; only a done Worker Report with verification evidence can be integrated.`,
        { task: task.id, status: entry.status },
      )
    }
    const session = workerSessionId(entry)
    if (session.id === undefined) {
      throw new TaskIntegrationError(
        'invalid-worker-report',
        session.problem ?? `Task ${task.id} has no Worker Session to verify its Report.`,
        { task: task.id },
      )
    }
    let evidence
    try {
      evidence = await readWorkerSessionEvidence(ctx.sessionQuery, session.id, task.id)
    } catch (error) {
      if (error instanceof TaskPacketError) {
        throw new TaskIntegrationError('invalid-task-packet', error.message, { ...error.details, task: task.id })
      }
      if (error instanceof WorkerSessionRecordError) {
        throw new TaskIntegrationError('invalid-worker-report', error.message, { ...error.details, task: task.id })
      }
      throw error
    }
    if (evidence.report.status !== 'done' || evidence.report.verification.length === 0) {
      throw new TaskIntegrationError(
        'invalid-worker-report',
        `Worker Session ${JSON.stringify(session.id)} does not contain a done Report with verification evidence; Task ${task.id} does not enter merge.`,
        { task: task.id, worker: session.id },
      )
    }
    const packet = evidence.packet
    if (packet.taskId !== task.id) {
      throw new TaskIntegrationError(
        'invalid-task-packet',
        `The recovered Task Packet names ${packet.taskId}, not ${task.id}.`,
      )
    }
    // A bug fix Task only reaches done with the regression evidence the
    // packet required. The check runs before any merge or ticket write, so
    // a refusal preserves the task worktree, branch, and ticket scene.
    if (isBugKind(task.kind)) {
      const missing = missingRegressionEvidence(evidence.report.verification)
      if (missing.length > 0) {
        throw new TaskIntegrationError(
          'missing-regression-evidence',
          `Bug fix Task ${task.id} cannot reach done without regression evidence in its done Report. `
            + `Missing: ${missing.join('; ')}. `
            + 'No merge or cleanup happened; the task worktree, task branch, and ticket are preserved.',
          { task: task.id, missing, worker: session.id },
        )
      }
    }
    const stem = ticketStem(task.file, feature)
    const taskRoot = taskRootPath(root, feature, stem)
    const branchName = taskBranchName(feature, stem)
    const repoResults: TaskIntegrationRepoResult[] = packet.resources.repos.map((resource) => ({
      repo: resource.repo,
      requirementPath: resource.requirementWorktree,
      ...(resource.taskWorktree === undefined ? {} : { taskWorktree: resource.taskWorktree }),
      ...(resource.branch === undefined ? {} : { taskBranch: resource.branch }),
      ...(resource.baseline === undefined ? {} : { baseline: resource.baseline }),
      status: packet.readOnly ? 'not-applicable' : 'not-integrated',
      ...(packet.readOnly ? { reason: 'read-only Task has no task branch to merge' } : {}),
    }))

    /**
     * The Task left `review` while this integration request was in flight
     * (for example `answer` returned it to `pending`). Nothing from the stale
     * request is recorded on the ticket; the result tells the run to continue
     * from the current execution state instead of writing done or blocked.
     */
    const superseded = (current: TaskView): TaskIntegrationResult => ({
      workspace: root,
      feature,
      taskId: task.id,
      outcome: 'superseded',
      execution: current.execution as ExecutionState,
      integratedRepos: repoResults.filter(repo => repo.status === 'integrated').map(repo => repo.repo),
      notIntegratedRepos: repoResults.filter(repo => repo.status === 'not-integrated').map(repo => repo.repo),
      repos: repoResults,
      message: `Task ${task.id} left review while its integration was in flight (execution is now ${current.execution}); `
        + 'the stale integration result was discarded without writing a Report or execution state. '
        + 'The Task stays where it is and can be dispatched again.',
      task: current,
    })

    const blocked = async (
      reason: string,
      unresolved: string[] = [],
      extras: {
        verification?: string[]
        reference?: string
        continuation?: string
        gate?: VerificationGateResult
      } = {},
    ): Promise<TaskIntegrationResult> => {
      const artifacts = repoResults.map(repoArtifact)
      const recorded = await recordOutcome(
        input.agent,
        feature,
        task.id,
        'blocked',
        {
          summary: `Integration stopped for Task ${task.id}: ${reason}`,
          reference: extras.reference ?? `integration:${task.id}`,
          artifacts,
          ...(extras.verification === undefined ? {} : { verification: extras.verification }),
          unresolved: [reason, ...unresolved],
          continuation: extras.continuation
            ?? 'Task blocked; task worktrees and branches are preserved for the next follow-up.',
        },
        input.signal,
      )
      if (recorded.superseded === true) return superseded(recorded.task)
      return {
        workspace: root,
        feature,
        taskId: task.id,
        outcome: 'blocked',
        execution: recorded.task.execution as ExecutionState,
        integratedRepos: repoResults.filter(repo => repo.status === 'integrated').map(repo => repo.repo),
        notIntegratedRepos: repoResults
          .filter(repo => repo.status === 'not-integrated')
          .map(repo => repo.repo),
        repos: repoResults,
        ...(extras.gate === undefined ? {} : { verification: extras.gate }),
        ...(extras.gate?.verifiedCommit === undefined ? {} : { verifiedCommit: extras.gate.verifiedCommit }),
        ...(extras.gate?.verifiedHead === undefined ? {} : { verifiedHead: extras.gate.verifiedHead }),
        ...(extras.gate?.verifiedCommits === undefined ? {} : { verifiedCommits: extras.gate.verifiedCommits }),
        ...(recorded.execution === undefined ? {} : { recordExecution: recorded.execution }),
        message: `Task ${task.id} integration stopped and the Task is blocked: ${reason}. `
          + 'Integrated repositories are not rolled back; task worktrees and branches are preserved.',
        task: recorded.task,
      }
    }

    const succeeded = async (
      verification: string[],
      summary: string,
      artifacts: string[],
      gate?: VerificationGateResult,
    ): Promise<TaskIntegrationResult> => {
      const recorded = await recordOutcome(
        input.agent,
        feature,
        task.id,
        'done',
        {
          summary,
          reference: `integration:${task.id}`,
          artifacts,
          verification,
          unresolved: [],
          continuation: 'Task integrated and verified; clean task worktrees and task branches were cleaned up.',
        },
        input.signal,
      )
      // Do not clean up or write done when the review was withdrawn: the
      // reopened Task is dispatched again and still needs its worktree.
      if (recorded.superseded === true) return superseded(recorded.task)
      await input.progress?.({ phase: 'cleanup', detail: `clean up ${task.id}` })
      let cleanup: TaskIntegrationCleanupResult
      try {
        const cleaned = await worktrees.cleanup({
          agent: input.agent,
          feature,
          task: task.id,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        cleanup = {
          changed: cleaned.changed,
          taskRoot: cleaned.taskRoot,
          branch: cleaned.branch,
          repos: cleaned.repos,
        }
      } catch (error) {
        cleanup = {
          changed: false,
          taskRoot,
          branch: branchName,
          error: errorText(error),
        }
      }
      const cleanupText = cleanup.error === undefined
        ? (cleanup.changed === true ? 'Task worktrees and task branches were cleaned up.' : 'No task worktree or branch needed cleanup.')
        : `Cleanup did not remove the scene: ${cleanup.error}`
      return {
        workspace: root,
        feature,
        taskId: task.id,
        outcome: 'integrated',
        execution: recorded.task.execution as ExecutionState,
        integratedRepos: repoResults.filter(repo => repo.status === 'integrated').map(repo => repo.repo),
        notIntegratedRepos: repoResults
          .filter(repo => repo.status === 'not-integrated')
          .map(repo => repo.repo),
        repos: repoResults,
        cleanup,
        ...(gate === undefined ? {} : { verification: gate }),
        ...(gate?.verifiedCommit === undefined ? {} : { verifiedCommit: gate.verifiedCommit }),
        ...(gate?.verifiedHead === undefined ? {} : { verifiedHead: gate.verifiedHead }),
        ...(gate?.verifiedCommits === undefined ? {} : { verifiedCommits: gate.verifiedCommits }),
        ...(recorded.execution === undefined ? {} : { recordExecution: recorded.execution }),
        message: `Task ${task.id} integrated and verified (execution ${recorded.task.execution}). ${cleanupText}`,
        task: recorded.task,
      }
    }

    if (packet.readOnly) {
      const problems: string[] = []
      if (packet.cwd !== root) {
        problems.push(`the recovered read-only Task Packet working directory ${JSON.stringify(packet.cwd)} is not the Workspace root ${JSON.stringify(root)}`)
      }
      const layout = await inspectWorkspaceLayout(root)
      for (const resource of packet.resources.repos) {
        const repo = layout.repos.find(candidate => candidate.listed && candidate.slot === resource.repo)
        if (repo === undefined) {
          problems.push(`repository ${JSON.stringify(resource.repo)} is not listed in the Workspace repository table`)
        } else if (!repo.isWorktree) {
          problems.push(`requirement worktree for repository ${JSON.stringify(resource.repo)} is missing`)
        } else if (repo.path !== resource.requirementWorktree) {
          problems.push(`requirement worktree for repository ${JSON.stringify(resource.repo)} is ${repo.path}, not ${resource.requirementWorktree}`)
        }
      }
      if (problems.length > 0) {
        for (const result of repoResults) result.reason = problems.join('; ')
        return await blocked(problems.join('; '))
      }
      return await succeeded(
        evidence.report.verification.map(item => `Worker Report verification: ${item}`),
        `Integration verified read-only Task ${task.id}; no repository merge was needed.`,
        repoResults.map(repoArtifact),
      )
    }

    const problems: string[] = []
    let inspection
    try {
      inspection = await worktrees.inspect({
        agent: input.agent,
        feature,
        task: task.id,
        repos: packet.resources.repos.map(resource => resource.repo),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
    } catch (error) {
      problems.push(`Task worktree inspection failed: ${errorText(error)}`)
    }
    if (inspection !== undefined) {
      if (inspection.taskRoot !== taskRoot) {
        problems.push(`Task worktree root is ${inspection.taskRoot}, not ${taskRoot}`)
      }
      if (inspection.taskRoot !== packet.cwd) {
        problems.push(`the recovered Task Packet working directory ${JSON.stringify(packet.cwd)} does not match Task worktree root ${inspection.taskRoot}`)
      }
      if (inspection.branch !== branchName) {
        problems.push(`Task worktree branch is ${inspection.branch}, not ${branchName}`)
      }
      for (const resource of packet.resources.repos) {
        const state = inspection.repos.find(candidate => candidate.repo === resource.repo)
        if (state === undefined) {
          problems.push(`repository ${JSON.stringify(resource.repo)} was not inspected for Task worktrees`)
          continue
        }
        if (!state.present) {
          problems.push(`repository ${JSON.stringify(resource.repo)} task worktree/branch is not ready: ${state.reason ?? 'missing'}`)
          continue
        }
        if (state.requirementPath !== resource.requirementWorktree) {
          problems.push(`repository ${JSON.stringify(resource.repo)} requirement worktree is ${state.requirementPath}, not ${resource.requirementWorktree}`)
        }
        if (resource.taskWorktree !== state.worktreePath) {
          problems.push(`repository ${JSON.stringify(resource.repo)} task worktree is ${state.worktreePath}, not ${resource.taskWorktree}`)
        }
        if (resource.branch !== state.branch) {
          problems.push(`repository ${JSON.stringify(resource.repo)} task branch is ${state.branch}, not ${resource.branch}`)
        }
        if (resource.baseline !== state.baseline) {
          // A retry after this Task's own merge sees merge-base(requirement
          // HEAD, task branch) moved to the task commit. The recorded baseline
          // guard is about the pre-merge state, so a branch that is already an
          // ancestor of the requirement HEAD is recognised as merged (that is
          // the idempotent retry boundary after an interrupted queue request)
          // instead of being reported as a baseline mismatch. A branch that
          // was never merged keeps the original refusal below.
          let alreadyMerged = false
          if (resource.branch !== undefined && resource.branch === state.branch) {
            try {
              const merged = await taskBranchMergeState(
                git,
                resource.requirementWorktree,
                resource.branch,
                input.signal,
              )
              alreadyMerged = merged.state === 'merged' && merged.taskHead === state.baseline
            } catch (error) {
              problems.push(
                `repository ${JSON.stringify(resource.repo)} baseline is ${state.baseline}, not ${resource.baseline}; `
                  + `cannot check whether the task branch is already merged: ${errorText(error)}`,
              )
              continue
            }
          }
          if (!alreadyMerged) {
            problems.push(`repository ${JSON.stringify(resource.repo)} baseline is ${state.baseline}, not ${resource.baseline}`)
          }
        }
      }
    }

    const problemsBeforePreflight = [...problems]
    const preflights = new Map<string, TaskRepoPreflight>()
    const collectPreflightProblems = async (): Promise<string[]> => {
      preflights.clear()
      const collected: string[] = []
      for (const resource of packet.resources.repos) {
        if (resource.branch === undefined || resource.baseline === undefined) {
          collected.push(`the recovered Task Packet for repository ${JSON.stringify(resource.repo)} has no task branch or baseline`)
          continue
        }
        let preflight: TaskRepoPreflight
        try {
          preflight = await preflightTaskRepoMerge({
            repo: resource.repo,
            requirementPath: resource.requirementWorktree,
            taskBranch: resource.branch,
            baseline: resource.baseline,
            writablePaths: resource.writablePaths,
            writableModules: resource.writableModules,
            runner: git,
            ...(input.signal === undefined ? {} : { signal: input.signal }),
          })
        } catch (error) {
          collected.push(`preflight for repository ${JSON.stringify(resource.repo)} failed: ${errorText(error)}`)
          continue
        }
        preflights.set(resource.repo, preflight)
        const result = repoResults.find(candidate => candidate.repo === resource.repo)
        if (result !== undefined) {
          if (preflight.requirementBranch !== undefined) result.requirementBranch = preflight.requirementBranch
          if (preflight.taskHead !== undefined) result.taskHead = preflight.taskHead
          if (preflight.requirementHead !== undefined) result.previousHead = preflight.requirementHead
        }
        for (const problem of preflight.problems) collected.push(problem)
      }
      return collected
    }
    let preflightProblems = await collectPreflightProblems()

    const sharedWorktreeDirtyPreflights = (): TaskRepoPreflight[] => (
      [...preflights.values()].filter(preflight => preflight.dirtyWorktree !== undefined)
    )
    const sharedWorktreeOperationInProgress = (): boolean => (
      sharedWorktreeDirtyPreflights().some(preflight => preflight.dirtyWorktree?.operationInProgress !== undefined)
    )

    /**
     * Another actor's merge / conflict resolution in the shared requirement
     * worktree is a transient condition, not a defect of this Task. Wait for it
     * to finish and then re-run the whole preflight (HEAD may have moved) before
     * merging. Dirt entirely outside this Task's write scope gets a short grace
     * when no Git operation marker is visible (the other operation may be
     * between steps). Every other preflight problem, and dirt inside this
     * Task's own write scope without an in-progress Git operation, still blocks
     * immediately — the genuine dirty-worktree guard is unchanged.
     */
    const sharedWorktreeWaitable = (): boolean => {
      if (preflightProblems.length === 0 || problemsBeforePreflight.length > 0) return false
      if (!preflightProblems.every(problem => problem.startsWith('requirement worktree is not clean'))) return false
      const dirty = sharedWorktreeDirtyPreflights()
      if (dirty.length === 0) return false
      if (dirty.every(preflight => preflight.dirtyWorktree?.operationInProgress !== undefined)) return true
      return dirty.every(preflight => preflight.dirtyWorktree?.attribution === 'other-operation')
    }

    if (sharedWorktreeWaitable()) {
      const waitStartedAt = Date.now()
      let lastHeartbeat = waitStartedAt
      const dirty = sharedWorktreeDirtyPreflights()
        .map(preflight => `${preflight.repo}: ${(preflight.dirtyWorktree?.paths ?? []).slice(0, 5).join(', ')}`)
        .join('; ')
      const operationInProgress = sharedWorktreeOperationInProgress()
      await input.progress?.({
        phase: 'waiting',
        detail: operationInProgress
          ? `waiting: shared requirement worktree dirty (another merge/conflict resolution in progress): ${dirty}`
          : `waiting: shared requirement worktree dirty (outside this Task's write scope; waiting for another operation to finish): ${dirty}`,
      })
      while (sharedWorktreeWaitable()) {
        const inProgress = sharedWorktreeOperationInProgress()
        const waitLimitMs = inProgress ? sharedWorktreeDirtyWaitMs : sharedWorktreeOtherDirtyGraceMs
        const remaining = waitStartedAt + waitLimitMs - Date.now()
        if (remaining <= 0) {
          preflightProblems = [...preflightProblems,
            inProgress
              ? `waited ${Math.round(sharedWorktreeDirtyWaitMs / 1000)}s for the shared requirement worktree to become `
                + 'clean, but another merge/conflict resolution is still in progress; refusing to merge while it is dirty'
              : `waited ${Math.round(sharedWorktreeOtherDirtyGraceMs / 1000)}s for the shared requirement worktree dirt `
                + 'outside this Task\'s write scope to clear; refusing to merge while it is dirty']
          break
        }
        await sleepAbortable(Math.min(sharedWorktreeDirtyPollMs, remaining), input.signal)
        const now = Date.now()
        if (now - lastHeartbeat >= heartbeatIntervalMs) {
          lastHeartbeat = now
          await input.progress?.({ heartbeat: true })
        }
        preflightProblems = await collectPreflightProblems()
      }
      if (preflightProblems.length === 0) {
        await input.progress?.({
          phase: 'preparing',
          detail: 'shared requirement worktree is clean; retrying integration',
        })
      }
    }
    for (const problem of preflightProblems) problems.push(problem)

    // Pre-merge gates: the task branch must carry new commits and the
    // task worktree must be clean. All repositories are checked before any
    // merge, so a refusal never leaves a partial integration or a merge
    // commit behind.
    const gateChecks: TaskRepoGateCheck[] = []
    for (const resource of packet.resources.repos) {
      if (resource.branch === undefined || resource.baseline === undefined) continue
      let check: TaskRepoGateCheck
      try {
        check = await checkTaskRepoGates({
          repo: resource.repo,
          requirementPath: resource.requirementWorktree,
          ...(resource.taskWorktree === undefined ? {} : { taskWorktree: resource.taskWorktree }),
          taskBranch: resource.branch,
          baseline: resource.baseline,
          runner: git,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
      } catch (error) {
        problems.push(
          `pre-merge gate check for repository ${JSON.stringify(resource.repo)} failed: ${errorText(error)}`,
        )
        continue
      }
      gateChecks.push(check)
      for (const problem of check.problems) problems.push(problem)
    }
    if (problems.length > 0) {
      const joined = problems.join('; ')
      for (const result of repoResults) {
        if (result.status === 'not-integrated' && result.reason === undefined) result.reason = joined
      }
      return await blocked(joined, problems)
    }

    // A dirty task worktree is the reliable sign of a forgotten commit: the
    // Worker changed files but never committed them. Check it before the
    // all-zero refusal so that case is still refused naming the dirty paths,
    // and never merge a partially committed Task. This gate is unchanged.
    const dirtyWorktrees = gateChecks.filter(check => check.dirtyPaths.length > 0)
    if (dirtyWorktrees.length > 0) {
      const facts = dirtyWorktrees.map((check) => {
        const shown = check.dirtyPaths.slice(0, 5)
        const more = check.dirtyPaths.length > shown.length
          ? ` (and ${check.dirtyPaths.length - shown.length} more)`
          : ''
        return `repository ${JSON.stringify(check.repo)} task worktree `
          + `${JSON.stringify(check.taskWorktree ?? '')} is not clean: ${shown.join(', ')}${more}`
      })
      throw new TaskIntegrationError(
        'dirty-task-worktree',
        `dirty-task-worktree: ${facts.join('; ')}. Refusing to merge a partially committed task; `
          + 'no merge commit was created and the task worktree, task branch, and ticket stay in review.',
        {
          task: task.id,
          repos: dirtyWorktrees.map(check => ({
            repo: check.repo,
            branch: check.taskBranch,
            taskWorktree: check.taskWorktree,
            dirtyPaths: check.dirtyPaths,
          })),
        },
      )
    }

    // A write scope is permission to change, not an obligation to change.
    // A repository with 0 commits after its baseline is a no-op: merge nothing
    // for it, record not-integrated + reason in its result, and integrate the
    // remaining repositories that carry real commits. Only a Task whose every
    // repository has 0 commits is still refused.
    const emptyMerges = gateChecks.filter(check => check.newCommits === 0)
    if (gateChecks.length > 0 && emptyMerges.length === gateChecks.length) {
      const facts = emptyMerges.map(check => (
        `repository ${JSON.stringify(check.repo)} task branch ${JSON.stringify(check.taskBranch)} has `
          + `0 commits after baseline ${check.baseline}`
          + (check.taskHead === undefined ? '' : ` (task head ${check.taskHead})`)
      ))
      throw new TaskIntegrationError(
        'no-new-commits',
        `no-new-commits: ${facts.join('; ')}. Refusing to integrate a Task with 0 commits in every repository: `
          + 'at least one repository must carry a real commit after its baseline. '
          + 'The task worktree, task branch, and ticket stay in review.',
        {
          task: task.id,
          repos: emptyMerges.map(check => ({
            repo: check.repo,
            branch: check.taskBranch,
            baseline: check.baseline,
            newCommits: check.newCommits,
          })),
        },
      )
    }
    const emptyMergeRepos = new Set(emptyMerges.map(check => check.repo))
    for (const check of emptyMerges) {
      const result = repoResults.find(candidate => candidate.repo === check.repo)
      if (result === undefined) continue
      result.status = 'not-integrated'
      result.reason = `no-op: repository ${JSON.stringify(check.repo)} task branch `
        + `${JSON.stringify(check.taskBranch)} has 0 commits after baseline ${check.baseline}; `
        + 'a write scope permits changes but does not require them, so there is nothing to merge '
        + 'and the repository was not integrated'
    }

    // A done Report for a write Task must name at least one commit that is
    // actually inside a task branch's baseline..taskBranch range. Anything
    // else makes the done Report invalid, so it is treated as failed and
    // never reaches a merge.
    const reportCommits = evidence.report.commits ?? []
    const commitRepos: {
      repo: string
      requirementPath: string
      taskBranch: string
      baseline: string
    }[] = []
    for (const resource of packet.resources.repos) {
      if (resource.branch === undefined || resource.baseline === undefined) continue
      commitRepos.push({
        repo: resource.repo,
        requirementPath: resource.requirementWorktree,
        taskBranch: resource.branch,
        baseline: resource.baseline,
      })
    }
    let commitCheck: TaskReportCommitCheck
    try {
      commitCheck = await verifyReportCommits({
        commits: reportCommits,
        repos: commitRepos,
        runner: git,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
    } catch (error) {
      throw new TaskIntegrationError(
        'invalid-worker-report',
        `The done Worker Report for Task ${task.id} has commits that could not be verified: ${errorText(error)}. `
          + 'The Report is treated as failed; no merge happened and the task worktree, task branch, and ticket stay in review.',
        { task: task.id, worker: session.id, commits: reportCommits },
      )
    }
    if (!commitCheck.ok) {
      throw new TaskIntegrationError(
        'invalid-worker-report',
        `The done Worker Report for Task ${task.id} is invalid: ${commitCheck.problems.join('; ')}. `
          + 'A done Report for a write Task must list at least one commit SHA inside '
          + 'baseline..taskBranch; the Report is treated as failed and no merge happened. '
          + 'The task worktree, task branch, and ticket stay in review.',
        {
          task: task.id,
          worker: session.id,
          commits: reportCommits,
          problems: commitCheck.problems,
        },
      )
    }

    // A merge is the only writer of the requirement worktrees. Wait until
    // every running verification releases its shared read lock before this
    // request reports `merging` or touches dev; the wait is readable as
    // `waiting: verify-in-progress` on the queue request and in the run's
    // activity summary.
    const mergeLease = await verifyLock.acquireWrite({
      workspace: root,
      requestId: input.requestId ?? `integrate:${task.id}`,
      feature,
      task: task.id,
      heartbeatTimeoutMs,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...(input.progress === undefined
        ? {}
        : {
            onWait: async (wait: VerifyLockWait) => {
              await input.progress?.({ phase: 'waiting', detail: `waiting: ${wait.reason}` })
            },
          }),
    })
    let stopReason: string | undefined
    /** The stop was an aborted merge conflict, not any other merge failure. */
    let mergeConflict = false
    const stopMergeHeartbeat = startLeaseHeartbeat(mergeLease, input.progress)
    try {
      await input.progress?.({ phase: 'merging', detail: task.id })
      for (const resource of packet.resources.repos) {
        const preflight = preflights.get(resource.repo)
        const result = repoResults.find(candidate => candidate.repo === resource.repo)
        if (preflight === undefined || result === undefined
          || resource.branch === undefined || resource.baseline === undefined) {
          stopReason = `repository ${JSON.stringify(resource.repo)} has no preflight result`
          if (result !== undefined) result.reason = stopReason
          break
        }
        if (emptyMergeRepos.has(resource.repo)) {
          // 0 commits after baseline is a no-op (recorded before this merge
          // loop): do not merge anything for this repository.
          continue
        }
        let merged
        try {
          merged = await mergeTaskBranch(git, resource.requirementWorktree, resource.branch, input.signal)
        } catch (error) {
          stopReason = `merge for repository ${JSON.stringify(resource.repo)} failed: ${errorText(error)}`
          result.reason = stopReason
          break
        }
        result.previousHead = merged.previousHead
        if (merged.status === 'merged') {
          if (merged.mergeCommit !== undefined) result.mergeCommit = merged.mergeCommit
          const change = await requirementChangeSinceBaseline(
            git,
            resource.requirementWorktree,
            resource.baseline,
            input.signal,
          )
          if (change.error !== undefined || !change.changed) {
            result.status = 'integrated'
            result.reason = change.error === undefined
              ? `verification-failed: merging task branch ${JSON.stringify(resource.branch)} into `
                + `repository ${JSON.stringify(resource.repo)} produced no change between baseline `
                + `${resource.baseline} and requirement HEAD ${merged.mergeCommit ?? 'unknown'}`
              : `verification-failed: cannot verify that baseline ${resource.baseline} differs from `
                + `the requirement HEAD for repository ${JSON.stringify(resource.repo)}: ${change.error}`
            stopReason = result.reason
            break
          }
          result.status = 'integrated'
          continue
        }
        if (merged.status === 'verification-failed') {
          if (merged.mergeCommit !== undefined) result.mergeCommit = merged.mergeCommit
          result.status = 'integrated'
          result.reason = `verification-failed: ${merged.reason ?? 'merge verification failed'}`
          stopReason = `verification-failed: merge verification failed for repository ${JSON.stringify(resource.repo)}: ${merged.reason ?? 'unknown reason'}`
          break
        }
        result.status = 'not-integrated'
        result.reason = merged.reason ?? merged.status
        mergeConflict = merged.status === 'conflict'
        stopReason = mergeConflict
          ? `merge conflict for repository ${JSON.stringify(resource.repo)}; the merge was ${merged.aborted ? 'aborted' : 'not fully aborted'} and the requirement worktree is ${merged.clean ? 'clean' : 'not clean'}`
          : `merge failed for repository ${JSON.stringify(resource.repo)}: ${merged.reason ?? merged.status}`
        break
      }
    } finally {
      stopMergeHeartbeat()
      await mergeLease.release()
    }

    if (stopReason !== undefined) {
      const remainingReason = stopReason
      for (const result of repoResults) {
        if (result.status === 'not-integrated' && result.reason === undefined) {
          result.reason = `not integrated after stop: ${remainingReason}`
        }
      }
      return await blocked(
        stopReason,
        repoResults.filter(repo => repo.status === 'not-integrated').map(repo => repo.reason ?? 'not integrated'),
        mergeConflict
          ? {
              reference: `${INTEGRATION_CONFLICT_REFERENCE_PREFIX}${task.id}`,
              continuation: 'Task blocked by a merge conflict, not running and not integrated. The aborted merge '
                + 'created no merge commit and the task worktree/branch are preserved. Commit the resolved content '
                + 'on the task branch without moving its merge-base (do not merge the requirement branch into it: '
                + 'that moves the recorded baseline and the integration preflight refuses it), keep the done '
                + 'Report commits inside baseline..taskBranch, verify it, then declare the resolution with the '
                + 'superagent_task "requeue_integration" action; the Task returns to review for a new integration '
                + 'attempt.',
            }
          : {},
      )
    }

    // After the merge the Host runs the configured full verification in the
    // requirement worktree of every repository the Task integrated (never in
    // a 0-commit no-op repository that was not merged). The ticket body may
    // opt out explicitly with a reasoned `**Verify:** skip`.
    const integratedRepoResults = repoResults.filter(result => result.status === 'integrated')
    const integratedResources = packet.resources.repos.filter(resource => (
      integratedRepoResults.some(result => result.repo === resource.repo)
    ))
    let gate: VerificationGateResult | undefined
    if (!packet.readOnly) {
      const directive = task.verify
      const skipReason = directive?.skip === true && (directive.reason ?? '').trim() !== ''
        ? directive.reason
        : undefined
      if (skipReason !== undefined) {
        gate = verificationGateResult(integratedResources.map(resource => ({
          repo: resource.repo,
          requirementPath: resource.requirementWorktree,
          status: 'skipped' as const,
          durationMs: 0,
          summary: `The ticket declares **Verify:** skip — ${skipReason}; the Host did not run verification.`,
        })))
      } else {
        // A Workspace's own `.scratch/verify-config.json` is authoritative for
        // its timing and per-slot command/timeoutMs; the plugin profile
        // `verify` table is only the fallback when that file is absent.
        const resolved = await resolveWorkspaceVerifyConfig({ workspace: root, profile: verifyConfig })
        if (resolved.source === 'invalid') {
          gate = verificationGateResult(invalidVerificationConfigResults(integratedResources, resolved.message))
        } else if (resolved.config.timing === 'each') {
          // The inline post-merge verification shares the verification read
          // lock: a concurrent merge waits for it, while the write lock the
          // merge used has already been released.
          gate = await withVerificationReadLock({
            workspace: root,
            requestId: input.requestId ?? `integrate:${task.id}`,
            feature,
            task: task.id,
            ...(input.signal === undefined ? {} : { signal: input.signal }),
            ...(input.progress === undefined ? {} : { progress: input.progress }),
          }, async () => {
            const results: VerificationRepoResult[] = []
            const outputs = new Map<string, VerificationOutput>()
            const dirtyWorktreeRerun = previousDirtyWorktreeVerdict(task.id, task.executionEntries)
            for (const resource of packet.resources.repos) {
              // A 0-commit write-scope repository is a no-op and was not
              // merged; post-integration verification only covers the
              // repositories this Task actually integrated.
              const repoResult = repoResults.find(candidate => candidate.repo === resource.repo)
              if (repoResult?.status !== 'integrated') continue
              const repoConfig = resolved.config.repos[resource.repo]
              await input.progress?.({ phase: 'verifying', detail: repoConfig?.command ?? resource.repo })
              const result = await verifyRequirementWorktree({
                repo: resource.repo,
                requirementPath: resource.requirementWorktree,
                config: repoConfig,
                git,
                ...(input.signal === undefined ? {} : { signal: input.signal }),
                ...(dirtyWorktreeRerun ? { dirtyWorktreeRerun: true } : {}),
                onOutput: output => {
                  outputs.set(resource.repo, output)
                  if (input.progress !== undefined) {
                    void input.progress({ output: verificationOutputText(output) }).catch(() => undefined)
                  }
                },
              })
              await input.progress?.({
                output: verificationOutputText(outputs.get(resource.repo)),
              })
              results.push(result)
              if (repoResult !== undefined) repoResult.verification = result
            }
            // Persist the full failed output and name its path on the failed repos.
            await recordVerificationFailureLog({
              workspace: root,
              feature,
              task: task.id,
              results,
              outputs,
            })
            let inlineGate = verificationGateResult(results)
            if (inlineGate.outcome === 'not-configured') {
              // Unconfigured means the gate does not run and records nothing,
              // exactly as before this feature existed.
              inlineGate = { ...inlineGate, verification: [] }
            }
            return inlineGate
          })
        }
      }
    }
    if (gate !== undefined && gate.outcome === 'failed') {
      for (const failedRepo of gate.repos) {
        if (failedRepo.status !== 'failed' && failedRepo.status !== 'timeout'
          && failedRepo.status !== 'dirty' && failedRepo.status !== 'invalid-config') continue
        const repoResult = repoResults.find(candidate => candidate.repo === failedRepo.repo)
        if (repoResult !== undefined) {
          repoResult.reason = `post-integration verification failed: ${failedRepo.summary}`
        }
      }
      const dirtyWorktreeFallback = gate.repos.some(repo => repo.status === 'failed'
        && repo.dirtyPaths !== undefined)
      return await blocked(gate.message, gate.unresolved, {
        verification: gate.verification,
        reference: `${VERIFICATION_REFERENCE_PREFIX}${task.id}`,
        continuation: dirtyWorktreeFallback
          ? 'Task blocked after post-integration verification: the command exited 0 but the requirement worktree '
            + 'stayed dirty through the one automatic re-run, so this is an environment problem, not a code '
            + 'failure. Merged commits and the worktree are preserved (no rollback); clean the named paths, then '
            + 'the next authorization re-runs verification without re-dispatching the Worker.'
          : 'Task blocked after post-integration verification. Merged commits and the requirement '
            + 'worktree are preserved (no rollback); after the next authorization the Host can re-run verification '
            + 'without re-dispatching the Worker.',
        gate,
      })
    }

    if (gate !== undefined && gate.outcome === 'superseded') {
      // The merge itself succeeded; the verification verdict is invalid because
      // another feature advanced the same requirement HEAD while the command
      // ran. This is not a code failure: record it as a rerun need, never as
      // `verification-failed`, and preserve the merged scene.
      for (const supersededRepo of gate.repos) {
        if (supersededRepo.status !== 'superseded') continue
        const repoResult = repoResults.find(candidate => candidate.repo === supersededRepo.repo)
        if (repoResult !== undefined) {
          repoResult.reason = `post-integration verification superseded: ${supersededRepo.summary}`
        }
      }
      const supersededByDirtyWorktree = gate.repos.some(repo => repo.supersedeReason === 'dirty-worktree')
      return await blocked(gate.message, [], {
        verification: gate.verification,
        reference: `${VERIFICATION_REFERENCE_PREFIX}${task.id}`,
        continuation: supersededByDirtyWorktree
          ? 'Task blocked after a superseded post-integration verification: the command exited 0 but the '
            + 'requirement worktree was dirty afterwards (a concurrent change), so the result is not a code '
            + 'failure. Nothing was rolled back; after the next authorization the Host re-runs verification once '
            + 'without re-dispatching the Worker, and a second consecutive dirty verdict is reported as a failure.'
          : 'Task blocked after a superseded post-integration verification: another feature advanced '
            + 'the requirement HEAD while the command ran, so the result is not a code failure. Nothing was '
            + 'rolled back; after the next authorization the Host re-runs verification without re-dispatching the Worker.',
        gate,
      })
    }

    const verification = [
      ...integratedRepoResults.map(result => (
        `repository ${result.repo}: task ${result.taskBranch} (${result.taskHead}) is an ancestor of requirement HEAD `
          + `(merge commit ${result.mergeCommit}) and the requirement worktree is clean`
      )),
      ...integratedRepoResults.map(result => (
        `repository ${result.repo}: requirement HEAD ${result.mergeCommit} differs from baseline ${result.baseline}`
      )),
      ...repoResults.filter(result => result.status === 'not-integrated').map(result => (
        `repository ${result.repo}: no-op, 0 commits after baseline ${result.baseline}; not merged: ${result.reason}`
      )),
      `Worker Report commits verified inside baseline..taskBranch: ${commitCheck.verified.join(', ')}`,
      ...(gate === undefined ? [] : gate.verification),
    ]
    return await succeeded(
      verification,
      `Integration verified for Task ${task.id}: integrated ${repoResults.map(repo => repo.repo).join(', ')}.`,
      repoResults.map(repoArtifact),
      gate,
    )
  }

  const queuePrincipals = new Map<string, Agent>()
  const queueScopeIds = new Set<string>()

  /**
   * The Host background consumer has no model Session. It resolves its
   * Workspace through a dedicated internal scope (never a planning or orchestrator
   * Session) so the existing bound operations can run without a live
   * Agent: the request itself records the canonical Workspace root.
   */
  function queuePrincipal(root: string): Agent {
    const existing = queuePrincipals.get(root)
    if (existing !== undefined) return existing
    const sessionId = `superagent-integration-queue:${randomUUID()}`
    orchestratorScopes.register({
      sessionId,
      workspace: root,
      feature: '',
      grantId: '',
      authorizedBy: '',
      name: sessionId,
      plan: [],
      startedAt: new Date().toISOString(),
      started: true,
    })
    queueScopeIds.add(sessionId)
    const principal = {
      id: sessionId,
      session: { header: { id: sessionId } },
    } as unknown as Agent
    queuePrincipals.set(root, principal)
    return principal
  }

  /**
   * Resolve the shared-verification key of a verify request from the current
   * requirement HEADs: `(workspace, repo, HEAD)` for every repository the
   * request would verify. A ticket-declared skip or a closeout request whose
   * timing is not `closeout` runs no command, so neither takes part in
   * sharing. An unreadable task/HEAD or an ineligible ticket also returns
   * undefined and the request runs (and records) on its own.
   */
  async function resolveVerifySharingKey(target: IntegrationQueueVerifyTarget): Promise<string | undefined> {
    try {
      const agent = queuePrincipal(target.workspace)
      const read = await tasks.read({ agent, feature: target.feature, task: target.task })
      if (read.workspace !== target.workspace) return undefined
      const task = read.task
      const directive = task.verify
      if (directive?.skip === true && directive.reason !== undefined && directive.reason !== '') return undefined
      if (!isVerificationBlockedTask(task) && !(target.closeout === true && task.execution === 'done')) return undefined
      if (target.closeout === true) {
        const resolved = await resolveWorkspaceVerifyConfig({ workspace: target.workspace, profile: verifyConfig })
        if (resolved.source !== 'invalid' && resolved.config.timing !== 'closeout') return undefined
      }
      const recovered = await recoverVerificationPacket(task)
      // Share only over the repositories this verification will really cover:
      // without an explicit filter that is the Task's integrated repositories.
      const scopedRepos = target.repos ?? integratedTaskRepos(task)
      const resources = recovered.packet.resources.repos.filter(resource => (
        scopedRepos === undefined || scopedRepos.includes(resource.repo)
      ))
      if (resources.length === 0) return undefined
      const pairs: string[] = []
      for (const resource of resources) {
        const head = await git.run(['rev-parse', 'HEAD'], { cwd: resource.requirementWorktree })
        const commit = head.stdout.trim()
        if (commit === '') return undefined
        pairs.push(`${resource.repo}@${commit}`)
      }
      pairs.sort()
      return `${target.workspace}\u0000${pairs.join('\u0000')}`
    } catch (error) {
      ctx.logger.warn(
        'superagent: could not resolve the shared verification key for %s/%s: %o',
        target.feature,
        target.task,
        error,
      )
      return undefined
    }
  }

  const queue = new IntegrationQueue({
    ...(deps.outputTailLines === undefined ? {} : { outputTailLines: deps.outputTailLines }),
    verifyKeyResolver: resolveVerifySharingKey,
    runner: async (request, progress, context) => {
      const agent = queuePrincipal(request.workspace)
      if (request.kind === 'worktree') {
        await progress({ phase: 'preparing', detail: 'create task worktree' })
        const result = await worktrees.create({
          agent,
          feature: request.feature,
          task: request.task,
          repos: request.repos ?? [],
        })
        const summary = result.repos.map(repo => `${repo.repo} (${repo.status})`).join(', ')
        return {
          status: 'done' as const,
          result: {
            outcome: 'created',
            message: `Task ${request.task} worktrees ensured: ${summary === '' ? 'none' : summary}.`,
            payload: result,
          },
        }
      }
      if (request.kind === 'integrate') {
        const result = await integrateInternal({
          root: request.workspace,
          agent,
          feature: request.feature,
          task: request.task,
          requestId: request.id,
          progress,
        })
        return {
          status: result.outcome === 'integrated' ? 'done' as const : 'blocked' as const,
          result: {
            outcome: result.outcome,
            message: result.message,
            execution: result.execution,
            payload: result,
          },
        }
      }
      const read = await tasks.read({ agent, feature: request.feature, task: request.task })
      if (read.workspace !== request.workspace) {
        throw new TaskIntegrationError(
          'workspace-changed',
          `The integration queue Workspace changed from ${request.workspace} to ${read.workspace} while verifying the Task.`,
        )
      }
      const sharedVerification = context?.sharedVerification
      const sharedGate = sharedVerification === undefined
        ? undefined
        : sharedVerificationGate(sharedVerification.result)
      const verified = await verifyTaskInternal({
        root: request.workspace,
        agent,
        feature: read.feature,
        task: read.task,
        requestId: request.id,
        ...(request.repos === undefined ? {} : { repos: request.repos }),
        ...(request.closeout === undefined ? {} : { closeout: request.closeout }),
        ...(sharedGate === undefined ? {} : { sharedGate }),
        onProgress: progress,
      })
      return {
        status: verified.outcome === 'failed' ? 'blocked' as const : 'done' as const,
        result: {
          outcome: verified.outcome,
          message: verified.message,
          ...(verified.task.execution === undefined ? {} : { execution: verified.task.execution }),
          payload: verified,
        },
      }
    },
    log: (message, error) => ctx.logger.warn('%s: %o', message, error),
  })

  void queue.start().catch((error) => {
    ctx.logger.warn('superagent: starting the integration queue consumer failed: %o', error)
    // Keep the failure readable after a restart: the warning sink is not durable.
    void appendIntegrationQueueErrorLog(
      'superagent: starting the integration queue consumer failed',
      error,
    ).catch(() => undefined)
  })

  ctx.effect(() => () => {
    queue.stop()
    for (const sessionId of queueScopeIds) orchestratorScopes.release(sessionId)
    queueScopeIds.clear()
    queuePrincipals.clear()
  }, 'superagent: integration queue')

  async function submitIntegration(input: {
    kind: IntegrationQueueRequestKind
    workspace: string
    feature: string
    task: string
    submitter: string
    repos?: string[]
    closeout?: boolean
  }): Promise<IntegrationQueueRequest> {
    const { request } = await queue.submit({
      kind: input.kind,
      workspace: input.workspace,
      feature: input.feature,
      task: input.task,
      submitter: input.submitter,
      ...(input.repos === undefined ? {} : { repos: input.repos }),
      ...(input.closeout === undefined ? {} : { closeout: input.closeout }),
    })
    return request
  }

  function submitterOf(agent: Agent): string {
    return String(agent.session?.header?.id ?? agent.id)
  }

  async function enqueueIntegrate(input: TaskIntegrationInput): Promise<IntegrationQueueRequest> {
    const read = await tasks.read({
      agent: input.agent,
      feature: input.feature,
      task: input.task,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    return await submitIntegration({
      kind: 'integrate',
      workspace: read.workspace,
      feature: read.feature,
      task: read.task.id,
      submitter: submitterOf(input.agent),
    })
  }

  async function enqueueVerify(input: TaskVerificationInput): Promise<IntegrationQueueRequest> {
    const read = await tasks.read({
      agent: input.agent,
      feature: input.feature,
      task: input.task,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    return await submitIntegration({
      kind: 'verify',
      workspace: read.workspace,
      feature: read.feature,
      task: read.task.id,
      submitter: submitterOf(input.agent),
      ...(input.repos === undefined ? {} : { repos: input.repos }),
      ...(input.closeout === undefined ? {} : { closeout: input.closeout }),
    })
  }

  async function enqueueCreateWorktree(input: TaskWorktreeCreateInput): Promise<IntegrationQueueRequest> {
    const read = await tasks.read({
      agent: input.agent,
      feature: input.feature,
      task: input.task,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    return await submitIntegration({
      kind: 'worktree',
      workspace: read.workspace,
      feature: read.feature,
      task: read.task.id,
      submitter: submitterOf(input.agent),
      repos: input.repos,
    })
  }

  async function waitRequest(
    request: IntegrationQueueRequest,
    signal: AbortSignal | undefined,
  ): Promise<IntegrationQueueRequest> {
    return await queue.wait(request.id, signal === undefined ? {} : { signal })
  }

  return {
    async integrate(input) {
      const request = await enqueueIntegrate(input)
      const finished = await waitRequest(request, input.signal)
      return toolVisibleIntegrationResult(integrationQueuePayload<TaskIntegrationResult>(finished))
    },

    async verify(input) {
      const request = await enqueueVerify(input)
      const finished = await waitRequest(request, input.signal)
      return integrationQueuePayload<TaskVerificationResult>(finished)
    },

    async createWorktree(input) {
      const request = await enqueueCreateWorktree(input)
      const finished = await waitRequest(request, input.signal)
      return integrationQueuePayload<TaskWorktreeResult>(finished)
    },
    enqueueIntegrate,
    enqueueVerify,
    enqueueCreateWorktree,
    async queueRequest(id) {
      return await queue.get(id)
    },
    async waitQueueRequest(id, signal) {
      return await queue.wait(id, signal === undefined ? {} : { signal })
    },
    async ensureQueueScheduled(id) {
      const request = await queue.get(id)
      if (request === undefined) return
      if (request.status !== 'queued' && request.status !== 'running') return
      await queue.ensureScheduled(request.workspace, integrationQueueLane(request.kind))
    },
    async queuePosition(id) {
      const position = await queue.position(id)
      return position === undefined ? undefined : { position: position.position, ahead: position.ahead }
    },
    onQueueTerminal(listener) {
      return queue.onTerminal(listener)
    },
    onQueueProgress(listener) {
      return queue.onProgress(listener)
    },
  }
}
