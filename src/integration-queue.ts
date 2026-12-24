/**
 * Persistent per-Workspace serial integration queue.
 *
 * One queue exists per canonical Workspace root. A request carries the
 * Workspace, feature, Task, submitter Session, status, attempts, and result;
 * the whole state lives in this plugin's own DSH data directory and is written
 * with the same serialized read-modify-write + temporary-file + rename
 * convention as the run/grant stores.
 *
 * The Host background consumers drain one Workspace queue, one request at a
 * time per lane, without a model Session. The queue is split by resource:
 *
 * - the `integration` lane serializes Task-worktree creation and integration
 *   merges. Keeping those two stages in one lane is deliberate: a worktree
 *   creation reads the requirement HEAD as its baseline, so it must never race
 *   a merge (that would drift the baseline);
 * - the `verify` lane serializes post-integration verification re-runs and
 *   closeout passes for the Workspace, but it does not share the integration
 *   lane. A running verification therefore never queues the next Task's
 *   worktree creation or another Task's merge behind it. It claims a blocked
 *   ticket's verification retry (P0) before a closeout pass (P1), aging
 *   waiting requests from `createdAt`; the integration lane stays FIFO.
 *
 * Requests that were `running` when the Host stopped are re-queued (and the
 * attempt counted again) when the consumers start, and every lane with pending
 * work is drained again, so a restart resumes unfinished work instead of
 * silently dropping it.
 */

import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { DEFAULT_OUTPUT_TAIL_LINES } from './config.js'

/** The three stages of the Workspace serial integration flow (plus the `verify` re-run). */
export type IntegrationQueueRequestKind = 'worktree' | 'integrate' | 'verify'

/**
 * The serial consumer lanes of one Workspace queue.
 *
 * `integration` covers `worktree` + `integrate` (mutually exclusive for baseline
 * stability); `verify` covers every verification-only request (the retry after
 * a verification-blocked Task and the closeout pass). Lanes run independently,
 * so a long verification never delays the next Task's worktree or merge.
 */
export type IntegrationQueueLane = 'integration' | 'verify'

/**
 * Lane that drains one request kind.
 * @param kind - the request kind.
 * @returns `verify` for verification-only requests, `integration` otherwise.
 */
export function integrationQueueLane(kind: IntegrationQueueRequestKind): IntegrationQueueLane {
  return kind === 'verify' ? 'verify' : 'integration'
}

/**
 * Priority of a verification retry: a Task blocked by a verification failure
 * is waiting on the result, so its `verify` request is claimed first.
 */
export const VERIFY_RETRY_PRIORITY = 0

/** Priority of a closeout verification pass; below a blocked-ticket retry. */
export const VERIFY_CLOSEOUT_PRIORITY = 1

/**
 * Waiting time after which a queued verify request gains one priority level.
 * Ten minutes: long enough that ordinary queue churn never reorders fresh
 * requests, short enough that a closeout is not starved by new retries.
 */
export const VERIFY_AGING_INTERVAL_MS = 10 * 60 * 1000

/**
 * Base priority of one queued verify request. A `verify` without
 * `closeout: true` is the retry of a verification-blocked Task (P0); a
 * `closeout: true` request is the closeout pass (P1). Lower wins.
 * @param request - the queued verify request.
 * @returns 0 for a blocked-ticket retry, 1 for a closeout pass.
 */
export function verifyQueuePriority(request: Pick<IntegrationQueueRequest, 'closeout'>): number {
  return request.closeout === true ? VERIFY_CLOSEOUT_PRIORITY : VERIFY_RETRY_PRIORITY
}

/**
 * Effective priority of one queued verify request after waiting-time aging.
 * Every full `VERIFY_AGING_INTERVAL_MS` of waiting since `createdAt` raises
 * the priority by one level (lowers the number), floored at the retry level;
 * the FIFO `createdAt` tie-break then lets an aged closeout overtake a fresh
 * retry without touching same-level FIFO order.
 * @param request - the queued verify request.
 * @param nowMs - current wall clock in milliseconds.
 * @returns the aged numeric priority; lower is claimed first.
 */
export function verifyQueueEffectivePriority(
  request: Pick<IntegrationQueueRequest, 'closeout' | 'createdAt'>,
  nowMs: number,
): number {
  const createdMs = Date.parse(request.createdAt)
  const waitedMs = Number.isFinite(createdMs) ? Math.max(0, nowMs - createdMs) : 0
  const agedLevels = Math.floor(waitedMs / VERIFY_AGING_INTERVAL_MS)
  return Math.max(VERIFY_RETRY_PRIORITY, verifyQueuePriority(request) - agedLevels)
}

/** Compare two queued verify requests: aged priority, then FIFO `createdAt`. */
function compareVerifyQueueRequests(
  left: Pick<IntegrationQueueRequest, 'closeout' | 'createdAt'>,
  right: Pick<IntegrationQueueRequest, 'closeout' | 'createdAt'>,
  nowMs: number,
): number {
  const byPriority = verifyQueueEffectivePriority(left, nowMs) - verifyQueueEffectivePriority(right, nowMs)
  if (byPriority !== 0) return byPriority
  const leftCreated = Date.parse(left.createdAt)
  const rightCreated = Date.parse(right.createdAt)
  if (Number.isFinite(leftCreated) && Number.isFinite(rightCreated) && leftCreated !== rightCreated) {
    return leftCreated - rightCreated
  }
  // A missing / unreadable timestamp, or two timestamps in the same
  // millisecond, keeps the store array order (`Array#sort` is stable).
  return 0
}

/** In-memory key identifying one Workspace's lane consumer. */
function laneKey(root: string, lane: IntegrationQueueLane): string {
  return `${root}\u0000${lane}`
}

/** In-memory key of one shared verification `(workspace, resolved verify key)`. */
function verifyGroupKey(workspace: string, verifyKey: string): string {
  return `${workspace}\u0000${verifyKey}`
}

/** Lifecycle of one queue request. */
export type IntegrationQueueStatus = 'queued' | 'running' | 'done' | 'blocked' | 'failed'

/** Terminal states that end a `wait` call. */
export const INTEGRATION_QUEUE_TERMINAL_STATUSES: readonly IntegrationQueueStatus[] = ['done', 'blocked', 'failed']

/**
 * The stage a running request is currently in, so a person can tell
 * "preparing the merge" from "running the verification" without reading logs.
 *
 * `done` is the terminal marker: a request keeps its last phase when it
 * settles, and `done` says the queue item itself has no further stage.
 * `waiting` means the request is waiting for the per-Workspace verify/merge
 * lock; its `detail` names the readable wait reason (for example
 * `waiting: verify-in-progress`).
 */
export type IntegrationQueuePhase = 'preparing' | 'waiting' | 'merging' | 'verifying' | 'cleanup' | 'done'

/** One progress update a runner reports while consuming a request. */
export interface IntegrationQueueProgressUpdate {
  /** New stage; omitted keeps the current one. */
  phase?: IntegrationQueuePhase
  /** Short human-readable subject for the stage (for example the verify command). */
  detail?: string
  /**
   * Complete output captured so far. The queue keeps only its trailing
   * `outputTailLines` lines; an empty value clears the tail.
   */
  output?: string
  /** Refresh `heartbeatAt` without changing anything else. */
  heartbeat?: boolean
}

/**
 * Report one progress update for the request currently being consumed.
 * Persistence failures are logged and never abort the operation itself.
 */
export type IntegrationQueueProgressReporter = (update: IntegrationQueueProgressUpdate) => Promise<void>

/**
 * Keep the trailing `limit` non-empty lines of captured output. The result is
 * bounded in both line count and per-line length, so a chatty command cannot
 * grow the queue file without limit.
 * @param output - combined stdout/stderr captured from one command.
 * @param limit - maximum number of trailing lines to keep.
 * @returns the bounded tail, or undefined when there is no content to keep.
 */
export function integrationQueueOutputTail(output: string, limit: number): string | undefined {
  const bounded = Math.max(1, Math.floor(limit))
  const lines = output
    .replace(/\r\n/gu, '\n')
    .split('\n')
    .map(line => line.replace(/\r/gu, '').slice(0, 500))
  while (lines.length > 0 && lines[lines.length - 1]?.trim() === '') lines.pop()
  if (lines.length === 0) return undefined
  return lines.slice(-bounded).join('\n')
}

/** Serializable description of an exception thrown while consuming a request. */
export interface IntegrationQueueFailure {
  name: string
  code?: string
  message: string
  details?: Record<string, unknown>
}

/** Result recorded on one request. */
export interface IntegrationQueueResult {
  /** Operation outcome, e.g. `integrated`, `blocked`, `passed`, `created`, `error`. */
  outcome: string
  /** Readable summary for people and for the ticket Execution record. */
  message: string
  /** Ticket execution state after the request, when the operation recorded one. */
  execution?: string
  /** Full operation-specific result payload (TaskIntegrationResult / TaskVerificationResult / TaskWorktreeResult). */
  payload?: unknown
  /** Present only when the request ended in `failed` (a thrown error). */
  failure?: IntegrationQueueFailure
}

/** One persistent integration request. */
export interface IntegrationQueueRequest {
  id: string
  kind: IntegrationQueueRequestKind
  /** Canonical Workspace root this request belongs to (its queue partition). */
  workspace: string
  feature: string
  task: string
  /** Session id that submitted the request; recorded, never re-used for authorization after a restart. */
  submitter: string
  status: IntegrationQueueStatus
  /** Number of times a consumer has started this request. */
  attempts: number
  /** Result of the latest attempt; `null` until an attempt finishes. */
  result: IntegrationQueueResult | null
  /** Assigned repositories for a `worktree` request, or the repository filter for `verify`. */
  repos?: string[]
  /** Whether a `verify` request is the closeout verification pass. */
  closeout?: boolean
  createdAt: string
  updatedAt: string
  startedAt?: string
  finishedAt?: string
  /** Stage of a running request; absent before the first claim. */
  phase?: IntegrationQueuePhase
  /** Time the current `phase` started. */
  phaseAt?: string
  /** Short subject of the current phase (for example the verification command). */
  detail?: string
  /** Most recent moment the request made progress (claim, phase change, output). */
  heartbeatAt?: string
  /** Bounded trailing lines of the verification output. */
  outputTail?: string
  /**
   * Sharing key resolved for a verify request: the `workspace` plus each
   * `(repo, HEAD commit)` it verifies. Requests with the same key share one
   * verification command.
   */
  verifyKey?: string
  /**
   * Leader request id when this verify request joined an already running
   * verification of the same key instead of running the command itself.
   */
  verifyLeader?: string
}

/** All requests queued for one Workspace root, in FIFO submission order. */
export interface IntegrationQueueWorkspace {
  requests: IntegrationQueueRequest[]
}

/** Entire plugin-owned integration queue state file. */
export interface IntegrationQueueState {
  version: 1
  workspaces: Record<string, IntegrationQueueWorkspace>
}

/** Absolute path of this plugin's integration queue state file. */
export function integrationQueueStatePath(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'integration-queue.json')
}

/**
 * Absolute path of the bounded data-dir log that records exceptions thrown
 * while a Workspace lane consumer (pump) runs or starts. `ctx.logger.warn` is
 * only a console sink; this file keeps the failure readable after a restart.
 */
export function integrationQueueErrorLogPath(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'integration-queue-errors.log')
}

/**
 * Largest size the consumer-failure log may reach. A repeatedly failing pump
 * cannot grow the plugin data directory without limit: once the file exceeds
 * this many bytes only its newest bytes (from a line boundary) are kept.
 */
export const INTEGRATION_QUEUE_ERROR_LOG_LIMIT_BYTES = 64 * 1024

/** Serializes appends so two failing lanes never interleave each other's record. */
let integrationQueueErrorLogTail: Promise<void> = Promise.resolve()

/**
 * Append one lane-consumer failure to the bounded data-dir log. The record
 * carries the message and (bounded) error stack; a log that grows past
 * `INTEGRATION_QUEUE_ERROR_LOG_LIMIT_BYTES` is trimmed to its newest lines.
 * @param message - readable description of the failure.
 * @param error - the thrown value; its stack is recorded when available.
 * @returns resolves once the record was written (rejects if the write failed).
 */
export function appendIntegrationQueueErrorLog(message: string, error: unknown): Promise<void> {
  const detail = error instanceof Error && typeof error.stack === 'string' ? error.stack : errorText(error)
  const record = `${new Date().toISOString()} ${message}\n${detail.slice(0, 4_000)}\n`
  const task = async (): Promise<void> => {
    const target = integrationQueueErrorLogPath()
    await mkdir(dirname(target), { recursive: true })
    await appendFile(target, record, 'utf8')
    const { size } = await stat(target)
    if (size <= INTEGRATION_QUEUE_ERROR_LOG_LIMIT_BYTES) return
    const tail = (await readFile(target, 'utf8')).slice(-INTEGRATION_QUEUE_ERROR_LOG_LIMIT_BYTES)
    const lineStart = tail.indexOf('\n')
    await writeFile(target, lineStart === -1 ? tail : tail.slice(lineStart + 1), 'utf8')
  }
  const next = integrationQueueErrorLogTail.then(task, task)
  integrationQueueErrorLogTail = next.then(() => undefined, () => undefined)
  return next
}

function emptyState(): IntegrationQueueState {
  return { version: 1, workspaces: {} }
}

/** Whether a request status is terminal (`done` / `blocked` / `failed`). */
export function isIntegrationQueueTerminal(status: IntegrationQueueStatus): boolean {
  return status === 'done' || status === 'blocked' || status === 'failed'
}

/**
 * Serialized, atomic read-modify-write access to the plugin's integration
 * queue file. Every mutation reads the entire file, applies the callback, and
 * atomically renames a temporary file over the target, matching the existing
 * plugin store convention; concurrent submissions never lose an update.
 */
export class IntegrationQueueStore {
  private tail = Promise.resolve()

  /** Read the state without creating the file. */
  async read(): Promise<IntegrationQueueState> {
    let raw
    try {
      raw = await readFile(integrationQueueStatePath(), 'utf8')
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return emptyState()
      }
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(raw) as Partial<IntegrationQueueState> | null
    } catch {
      throw new Error(`superagent-workbench: integration queue at ${integrationQueueStatePath()} is not valid JSON`)
    }
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== 1
      || parsed.workspaces === null || typeof parsed.workspaces !== 'object'
      || Array.isArray(parsed.workspaces)) {
      throw new Error(`superagent-workbench: integration queue at ${integrationQueueStatePath()} has an unsupported shape`)
    }
    return {
      version: 1,
      workspaces: { ...parsed.workspaces } as Record<string, IntegrationQueueWorkspace>,
    }
  }

  /**
   * Run one state mutation exclusively and persist it when the callback settles.
   * A callback that throws leaves the file unchanged.
   * @param mutate - receives the loaded state and returns the operation result.
   * @returns the callback's result.
   */
  run<T>(mutate: (state: IntegrationQueueState) => Promise<T> | T): Promise<T> {
    const task = async () => {
      const state = await this.read()
      const result = await mutate(state)
      await this.write(state)
      return result
    }
    const next = this.tail.then(task, task)
    this.tail = next.then(() => undefined, () => undefined)
    return next
  }

  /** Write the state atomically. */
  private async write(state: IntegrationQueueState) {
    const target = integrationQueueStatePath()
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
}

/** What a consumer runner returns when the request finished without throwing. */
export interface IntegrationQueueRunnerOutcome {
  /** `done` for success, `blocked` for an operation-reported failure, `failed` for a thrown error. */
  status: 'done' | 'blocked' | 'failed'
  result: IntegrationQueueResult
}

/** The shared verification a follower joined: the leader's terminal result. */
export interface IntegrationQueueSharedVerification {
  /** Id of the request whose runner executed the verification command. */
  leaderId: string
  /** The leader request's persisted terminal result. */
  result: IntegrationQueueResult
}

/** Extra context handed to one runner invocation. */
export interface IntegrationQueueRunnerContext {
  /**
   * Present when this verify request joined a shared verification that another
   * request already ran for the same `(workspace, repo, HEAD)`. The runner
   * records this ticket's own result from the leader's terminal result and
   * never runs the verification command again.
   */
  sharedVerification?: IntegrationQueueSharedVerification
}

/**
 * The Host-side consumer's execution of one request (never a model Session).
 * It reports stage changes and captured output through `progress`; the queue
 * persists them onto the request in the same serialized store as the status.
 */
export type IntegrationQueueRunner = (
  request: IntegrationQueueRequest,
  progress: IntegrationQueueProgressReporter,
  context?: IntegrationQueueRunnerContext,
) => Promise<IntegrationQueueRunnerOutcome>

/** What a verify sharing-key resolver reads from one verification request. */
export interface IntegrationQueueVerifyTarget {
  kind: IntegrationQueueRequestKind
  workspace: string
  feature: string
  task: string
  repos?: string[]
  closeout?: boolean
}

/**
 * Resolve the sharing key of one verification request, usually the
 * `(workspace, repo, HEAD)` facts of its requirement worktrees. Requests with
 * the same key share one verification command. Returning `undefined` keeps the
 * request out of any shared verification (for example a ticket-declared skip,
 * an unreadable HEAD, or a request that would not run a command at all).
 */
export type IntegrationQueueVerifyKeyResolver = (
  target: IntegrationQueueVerifyTarget,
) => Promise<string | undefined> | string | undefined

/** Input for submitting one integration queue request. */
export interface IntegrationQueueSubmitInput {
  kind: IntegrationQueueRequestKind
  workspace: string
  feature: string
  task: string
  submitter: string
  repos?: string[]
  closeout?: boolean
}

/** Result of a submission; `created: false` means an existing request was joined. */
export interface IntegrationQueueSubmitResult {
  request: IntegrationQueueRequest
  created: boolean
}

function queueRequestKey(input: {
  kind: IntegrationQueueRequestKind
  feature: string
  task: string
  repos?: string[]
  closeout?: boolean
}): string {
  const repos = [...(input.repos ?? [])].sort().join(',')
  return [input.kind, input.feature, input.task, repos, input.closeout === true ? 'closeout' : ''].join('\u0000')
}

function failureOf(error: unknown): IntegrationQueueFailure {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    const details = (error as { details?: unknown }).details
    return {
      name: error.name === '' ? 'Error' : error.name,
      ...(typeof code === 'string' ? { code } : {}),
      message: error.message,
      ...(details !== null && typeof details === 'object' && !Array.isArray(details)
        ? { details: details as Record<string, unknown> }
        : {}),
    }
  }
  return { name: 'Error', message: String(error) }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The per-Workspace serial queue consumers, one consumer per lane.
 *
 * `submit` persists a request (joining an identical in-flight request, or a
 * completed integration result, so retries and duplicate submissions are
 * idempotent) and wakes the lane that drains its kind. `start` resumes
 * unfinished requests after a restart: `running` requests from a previous Host
 * are put back to `queued` and retried, and every lane with pending work is
 * pumped again. Within a lane the consumer processes one request at a time; a
 * request that throws is recorded as `failed` and never blocks later requests
 * of that lane. The integration and verify lanes of one Workspace run
 * independently. The integration lane claims in submission order; the verify
 * lane claims by aged priority (blocked-ticket retry before closeout, FIFO
 * within one effective priority).
 */
export class IntegrationQueue {
  readonly store: IntegrationQueueStore
  private readonly runner: IntegrationQueueRunner
  private readonly log: (message: string, error: unknown) => void
  /** How many trailing verification-output lines a request keeps. */
  private readonly outputTailLines: number
  /** Lane consumers by `laneKey(root, lane)`; one pump per Workspace lane. */
  private readonly pumps = new Map<string, Promise<void>>()
  private readonly wakeAgain = new Set<string>()
  private readonly waiters = new Map<string, Set<() => void>>()
  private readonly terminalListeners = new Set<(request: IntegrationQueueRequest) => void>()
  private readonly progressListeners = new Set<(request: IntegrationQueueRequest) => void>()
  /** Optional `(workspace, repo, HEAD)` resolver that lets verify requests share a run. */
  private readonly verifyKeyResolver: IntegrationQueueVerifyKeyResolver | undefined
  /** Wall clock in milliseconds (injectable for waiting-time aging tests). */
  private readonly now: () => number
  /**
   * Active shared verifications by `laneKey`-like `(workspace, key)` pair and
   * the id of the verify request whose runner is executing the command.
   */
  private readonly verifyGroups = new Map<string, string>()
  private stopped = false
  private started = false

  /**
   * @param options - persistent store, request runner, output-tail bound and optional warning sink.
   */
  constructor(options: {
    store?: IntegrationQueueStore
    runner: IntegrationQueueRunner
    /** Trailing verification-output lines kept on each request; defaults to 20. */
    outputTailLines?: number
    /**
     * Resolve the shared-verification key of one verify request (usually its
     * `(workspace, repo, HEAD)` facts). Without it every verify request runs on
     * its own, as before.
     */
    verifyKeyResolver?: IntegrationQueueVerifyKeyResolver
    log?: (message: string, error: unknown) => void
    /**
     * Wall clock in milliseconds; injectable so waiting-time aging is testable
     * with a fake clock. Defaults to `Date.now`.
     */
    now?: () => number
  }) {
    this.store = options.store ?? new IntegrationQueueStore()
    this.runner = options.runner
    this.outputTailLines = Math.max(1, Math.floor(options.outputTailLines ?? DEFAULT_OUTPUT_TAIL_LINES))
    this.verifyKeyResolver = options.verifyKeyResolver
    this.log = options.log ?? (() => undefined)
    this.now = options.now ?? Date.now
  }

  /** Current wall clock as the ISO string the store persists. */
  private nowIso(): string {
    return new Date(this.now()).toISOString()
  }

  /**
   * Resume unfinished requests from the persistent state and start draining
   * every Workspace lane that has pending work. Safe to call once per consumer.
   */
  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    this.stopped = false
    const snapshot = await this.store.read()
    const pendingLanes = new Map<string, { root: string; lane: IntegrationQueueLane }>()
    for (const [root, workspace] of Object.entries(snapshot.workspaces)) {
      for (const request of workspace.requests) {
        if (request.status !== 'queued' && request.status !== 'running') continue
        const lane = integrationQueueLane(request.kind)
        pendingLanes.set(laneKey(root, lane), { root, lane })
      }
    }
    if (pendingLanes.size === 0) return
    await this.store.run(async (state) => {
      for (const workspace of Object.values(state.workspaces)) {
        for (const request of workspace.requests) {
          if (request.status === 'running') {
            request.status = 'queued'
            request.updatedAt = this.nowIso()
            // A request requeued after a Host restart starts a fresh attempt;
            // the previous attempt's stage and tail must not look current.
            delete request.phase
            delete request.phaseAt
            delete request.detail
            delete request.heartbeatAt
            delete request.outputTail
            // The interrupted shared verification leader is gone after the
            // restart: every request re-resolves its current HEAD and can lead
            // the next shared run itself.
            delete request.verifyLeader
            delete request.verifyKey
          }
        }
      }
    })
    for (const { root, lane } of pendingLanes.values()) this.schedule(root, lane)
  }

  /** Stop claiming new requests. An in-flight request is allowed to finish. */
  stop(): void {
    this.stopped = true
  }

  /**
   * Re-arm the lane consumer of every (Workspace, lane) that still has a
   * persisted `queued` / `running` request but no live in-memory pump.
   *
   * `submit()` normally wakes the lane it wrote to and a live pump re-checks
   * the queue before it exits, so a pump can only be lost for good when the
   * consumer itself failed (an exception while claiming, or a consumer that
   * never started). Such a request would otherwise stay `queued` with
   * `attempts === 0` until the Host restarts; the waiting-integration wait
   * tick calls this on every tick so it is picked up again in-process.
   *
   * Idempotent: a lane that already has a live pump is left alone, and
   * `running` requests are never re-claimed (`claimNext` only claims
   * `queued` ones), so repeated calls never run one request twice.
   * @param root - restrict to one Workspace root; every Workspace when omitted.
   * @param lane - restrict to one lane; every lane when omitted.
   */
  async ensureScheduled(root?: string, lane?: IntegrationQueueLane): Promise<void> {
    if (this.stopped) return
    const snapshot = await this.store.read()
    for (const [workspaceRoot, workspace] of Object.entries(snapshot.workspaces)) {
      if (root !== undefined && workspaceRoot !== root) continue
      const pending = new Set<IntegrationQueueLane>()
      for (const request of workspace.requests) {
        if (request.status !== 'queued' && request.status !== 'running') continue
        const requestLane = integrationQueueLane(request.kind)
        if (lane !== undefined && lane !== requestLane) continue
        pending.add(requestLane)
      }
      for (const requestLane of pending) {
        if (this.pumps.has(laneKey(workspaceRoot, requestLane))) continue
        this.schedule(workspaceRoot, requestLane)
      }
    }
  }

  /** Read one request by id. */
  async get(id: string): Promise<IntegrationQueueRequest | undefined> {
    const state = await this.store.read()
    for (const workspace of Object.values(state.workspaces)) {
      const found = workspace.requests.find(request => request.id === id)
      if (found !== undefined) return found
    }
    return undefined
  }

  /**
   * Observe requests as they reach a terminal status. The Host wake-up uses
   * this to send a message to the Session that submitted the request; the
   * listener is process-local and never replaces the durable request record.
   * @param listener - called after the terminal state has been persisted.
   * @returns a disposer that stops future notifications.
   */
  onTerminal(listener: (request: IntegrationQueueRequest) => void): () => void {
    this.terminalListeners.add(listener)
    return () => {
      this.terminalListeners.delete(listener)
    }
  }

  /** Tell process-local observers that a request finished and was persisted. */
  private notifyTerminalListeners(request: IntegrationQueueRequest): void {
    for (const listener of [...this.terminalListeners]) {
      try {
        listener(request)
      } catch (error) {
        this.log(`superagent: an integration queue terminal listener failed: ${errorText(error)}`, error)
      }
    }
  }

  /**
   * Observe a running request's progress (stage, detail, heartbeat, output
   * tail) after each persisted update. The listener is process-local and
   * receives the request as persisted; it does not replace the durable record.
   * @param listener - called after a progress update was persisted.
   * @returns a disposer that stops future notifications.
   */
  onProgress(listener: (request: IntegrationQueueRequest) => void): () => void {
    this.progressListeners.add(listener)
    return () => {
      this.progressListeners.delete(listener)
    }
  }

  /** Tell process-local observers that a request's progress was persisted. */
  private notifyProgressListeners(request: IntegrationQueueRequest): void {
    for (const listener of [...this.progressListeners]) {
      try {
        listener(request)
      } catch (error) {
        this.log(`superagent: an integration queue progress listener failed: ${errorText(error)}`, error)
      }
    }
  }

  /**
   * Persist one progress update for a running request. The update is ignored
   * when the request is unknown or already terminal, so a late output report
   * cannot reopen or overwrite a settled result.
   * @param id - request id.
   * @param update - stage, detail or captured output to record.
   * @returns the persisted request, or undefined when nothing was updated.
   */
  private async reportProgress(
    id: string,
    update: IntegrationQueueProgressUpdate,
  ): Promise<IntegrationQueueRequest | undefined> {
    let updated: IntegrationQueueRequest | undefined
    try {
      await this.store.run(async (state) => {
        for (const workspace of Object.values(state.workspaces)) {
          const target = workspace.requests.find(request => request.id === id)
          if (target === undefined) continue
          if (isIntegrationQueueTerminal(target.status)) return
          const now = this.nowIso()
          if (update.phase !== undefined) {
            target.phase = update.phase
            target.phaseAt = now
          }
          if (update.detail !== undefined) {
            if (update.detail === '') delete target.detail
            else target.detail = update.detail
          }
          if (update.output !== undefined) {
            const tail = integrationQueueOutputTail(update.output, this.outputTailLines)
            if (tail === undefined) delete target.outputTail
            else target.outputTail = tail
          }
          target.heartbeatAt = now
          target.updatedAt = now
          updated = { ...target }
          return
        }
      })
    } catch (error) {
      // Progress is diagnostic: a store failure must not abort the operation.
      this.log(`superagent: recording progress for integration queue request ${id} failed: ${errorText(error)}`, error)
      return undefined
    }
    if (updated !== undefined) this.notifyProgressListeners(updated)
    return updated
  }

  /**
   * Read one queued request's position in its lane's claim order. The
   * integration lane is FIFO; the verify lane orders queued requests by aged
   * priority (the same order `claimNext` uses). A running request has no queue
   * position (`undefined`); running requests of the lane still count as ahead.
   * @param id - request id.
   * @returns the 1-based position and how many requests are ahead, or undefined.
   */
  async position(id: string): Promise<{ position: number; ahead: number; lane: IntegrationQueueLane } | undefined> {
    const state = await this.store.read()
    for (const workspace of Object.values(state.workspaces)) {
      const target = workspace.requests.find(request => request.id === id)
      if (target === undefined) continue
      if (target.status !== 'queued') return undefined
      const lane = integrationQueueLane(target.kind)
      const pending = workspace.requests.filter(request => (
        integrationQueueLane(request.kind) === lane && !isIntegrationQueueTerminal(request.status)
      ))
      const running = pending.filter(request => request.status === 'running').length
      const queued = pending.filter(request => request.status === 'queued')
      if (lane === 'verify') queued.sort((left, right) => compareVerifyQueueRequests(left, right, this.now()))
      const index = queued.findIndex(request => request.id === id)
      if (index === -1) return undefined
      const position = running + index + 1
      return { position, ahead: position - 1, lane }
    }
    return undefined
  }

  /** List requests; with a Workspace root, only that Workspace's FIFO list. */
  async list(workspace?: string): Promise<IntegrationQueueRequest[]> {
    const state = await this.store.read()
    if (workspace !== undefined) return [...(state.workspaces[workspace]?.requests ?? [])]
    return Object.values(state.workspaces).flatMap(entry => [...entry.requests])
  }

  /**
   * Persist a new request, or join an identical one. A `queued` / `running`
   * request with the same (kind, feature, task, repos, closeout) key is joined;
   * a completed `integrate` result is returned again so duplicate submissions
   * never merge twice. `blocked` / `failed` requests are never re-used, so a
   * retry after a failure starts a fresh attempt.
   */
  async submit(input: IntegrationQueueSubmitInput): Promise<IntegrationQueueSubmitResult> {
    const now = this.nowIso()
    const key = queueRequestKey(input)
    let created = false
    // Resolve the shared verification key outside the queue write: reading the
    // requirement HEAD touches git and the Task, never the queue file.
    const verifyKey = input.kind === 'verify' ? await this.resolveVerifyKey(input) : undefined
    const request = await this.store.run(async (state) => {
      let workspace = state.workspaces[input.workspace]
      if (workspace === undefined) {
        workspace = { requests: [] }
        state.workspaces[input.workspace] = workspace
      }
      const existing = workspace.requests.find(candidate => (
        queueRequestKey(candidate) === key
        && (candidate.status === 'queued'
          || candidate.status === 'running'
          || (candidate.status === 'done' && candidate.kind === 'integrate'))
      ))
      if (existing !== undefined) return existing
      created = true
      const next: IntegrationQueueRequest = {
        id: randomUUID(),
        kind: input.kind,
        workspace: input.workspace,
        feature: input.feature,
        task: input.task,
        submitter: input.submitter,
        status: 'queued',
        attempts: 0,
        result: null,
        ...(input.repos === undefined ? {} : { repos: [...input.repos] }),
        ...(input.closeout === undefined ? {} : { closeout: input.closeout }),
        ...(verifyKey === undefined ? {} : { verifyKey }),
        createdAt: now,
        updatedAt: now,
      }
      workspace.requests.push(next)
      if (verifyKey !== undefined) {
        // A new request for a HEAD that is being verified right now joins that
        // shared verification: it becomes a running follower and records its
        // own ticket result from the leader's terminal result.
        const leaderId = this.verifyGroups.get(verifyGroupKey(input.workspace, verifyKey))
        if (leaderId !== undefined) this.attachFollower(next, leaderId, verifyKey, now)
      }
      return next
    })
    if (created) this.schedule(input.workspace, integrationQueueLane(input.kind))
    return { request, created }
  }

  /**
   * Resolve the shared-verification key of one verify request. Resolver
   * failures never block the request: it simply runs on its own.
   */
  private async resolveVerifyKey(target: IntegrationQueueVerifyTarget): Promise<string | undefined> {
    if (this.verifyKeyResolver === undefined || target.kind !== 'verify') return undefined
    try {
      return await this.verifyKeyResolver(target)
    } catch (error) {
      this.log(
        `superagent: resolving the shared verification key of ${target.feature}/${target.task} failed: ${errorText(error)}`,
        error,
      )
      return undefined
    }
  }

  /**
   * Mark one verify request as a follower of an already running leader: it is
   * running (so its waiters observe it) but runs no command of its own.
   */
  private attachFollower(
    request: IntegrationQueueRequest,
    leaderId: string,
    verifyKey: string,
    now: string,
  ): void {
    request.status = 'running'
    request.attempts += 1
    request.startedAt = now
    request.updatedAt = now
    request.phase = 'waiting'
    request.phaseAt = now
    request.heartbeatAt = now
    request.detail = 'waiting: shared verification'
    request.verifyKey = verifyKey
    request.verifyLeader = leaderId
    delete request.finishedAt
    request.result = null
  }

  /**
   * Wait until a request reaches a terminal status. The wait itself does not
   * change the request: an aborted wait rejects while the Host consumer keeps
   * draining the queue.
   */
  async wait(id: string, options: { signal?: AbortSignal } = {}): Promise<IntegrationQueueRequest> {
    const signal = options.signal
    signal?.throwIfAborted()
    while (true) {
      const request = await this.get(id)
      if (request === undefined) {
        throw new Error(`superagent-workbench: integration queue request ${id} was not found`)
      }
      if (isIntegrationQueueTerminal(request.status)) return request
      await this.waitForTerminal(id, signal)
    }
  }

  /**
   * Resolve when the in-process consumer records a terminal state for `id`
   * (or after a short fallback re-check, so an out-of-band state change is
   * still observed). An aborted wait rejects without touching the request.
   */
  private waitForTerminal(id: string, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolveWait, rejectWait) => {
      const done = (error?: unknown): void => {
        clearTimeout(fallback)
        signal?.removeEventListener('abort', onAbort)
        const set = this.waiters.get(id)
        if (set !== undefined) {
          set.delete(wake)
          if (set.size === 0) this.waiters.delete(id)
        }
        if (error === undefined) resolveWait()
        else rejectWait(error)
      }
      const wake = (): void => done()
      const onAbort = (): void => done(
        signal?.reason instanceof Error ? signal.reason : new Error('The operation was aborted.'),
      )
      const fallback = setTimeout(() => done(), 250)
      let set = this.waiters.get(id)
      if (set === undefined) {
        set = new Set()
        this.waiters.set(id, set)
      }
      set.add(wake)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** Wake every in-process waiter of a request that reached a terminal state. */
  private notifyTerminal(id: string): void {
    const set = this.waiters.get(id)
    if (set === undefined) return
    this.waiters.delete(id)
    for (const wake of [...set]) wake()
  }

  /**
   * Report a failed lane consumer both to the Host warning sink and to the
   * bounded data-dir error log, so the exception stays diagnosable after a
   * restart (`ctx.logger.warn` alone is only a console sink).
   */
  private reportConsumerFailure(message: string, error: unknown): void {
    try {
      this.log(message, error)
    } catch {
      // A throwing logger must not turn the consumer failure into an unhandled rejection.
    }
    void appendIntegrationQueueErrorLog(message, error).catch((logError) => {
      try {
        this.log(`superagent: writing the integration queue error log failed: ${errorText(logError)}`, logError)
      } catch {
        // Nothing else can record this failure.
      }
    })
  }

  /**
   * Ensure one Workspace lane has a running consumer, or ask the running one to
   * re-check before it exits.
   * @param root - canonical Workspace root.
   * @param lane - lane to drain.
   */
  private schedule(root: string, lane: IntegrationQueueLane): void {
    if (this.stopped) return
    const key = laneKey(root, lane)
    if (this.pumps.has(key)) {
      // A pump is running; make sure it re-checks the queue before it exits.
      this.wakeAgain.add(key)
      return
    }
    const pump = this.pump(root, lane)
      .catch((error) => {
        this.reportConsumerFailure(
          `superagent: the ${lane} integration queue consumer for ${root} stopped: ${errorText(error)}`,
          error,
        )
      })
      .finally(() => {
        this.pumps.delete(key)
        if (this.wakeAgain.delete(key) && !this.stopped) this.schedule(root, lane)
      })
    this.pumps.set(key, pump)
  }

  /**
   * Pick the next queued request of one lane, or `undefined` when it is
   * empty. The integration lane stays strict FIFO (submission order); the
   * verify lane claims a blocked-ticket retry (P0) before a closeout pass
   * (P1), with waiting-time aging and FIFO inside one effective priority.
   */
  private nextQueued(
    workspace: IntegrationQueueWorkspace,
    lane: IntegrationQueueLane,
    nowMs: number,
  ): IntegrationQueueRequest | undefined {
    const queued = workspace.requests.filter(request => (
      request.status === 'queued' && integrationQueueLane(request.kind) === lane
    ))
    if (lane === 'integration') return queued[0]
    return queued.sort((left, right) => compareVerifyQueueRequests(left, right, nowMs))[0]
  }

  /** Claim the next queued request of one Workspace lane in its claim order, or `undefined` when it is empty. */
  private async claimNext(root: string, lane: IntegrationQueueLane): Promise<IntegrationQueueRequest | undefined> {
    const snapshot = await this.store.read()
    if (!(snapshot.workspaces[root]?.requests ?? []).some(request => request.status === 'queued'
      && integrationQueueLane(request.kind) === lane)) return undefined
    return await this.store.run(async (state) => {
      const workspace = state.workspaces[root]
      if (workspace === undefined) return undefined
      const next = this.nextQueued(workspace, lane, this.now())
      if (next === undefined) return undefined
      return await this.startQueued(root, workspace, next)
    })
  }

  /**
   * Turn one queued request into the running leader of its lane. For a verify
   * request the shared key is resolved here, at claim time, from the current
   * HEAD; queued verify requests that now carry the same key join it as
   * followers instead of waiting for another command run.
   */
  private async startQueued(
    root: string,
    workspace: IntegrationQueueWorkspace,
    next: IntegrationQueueRequest,
  ): Promise<IntegrationQueueRequest> {
    const now = this.nowIso()
    next.status = 'running'
    next.attempts += 1
    next.startedAt = now
    next.updatedAt = now
    next.phase = 'preparing'
    next.phaseAt = now
    next.heartbeatAt = now
    delete next.detail
    delete next.outputTail
    delete next.finishedAt
    delete next.verifyLeader
    next.result = null
    if (next.kind !== 'verify') return { ...next }

    // Re-resolve at claim time, never from a submit-time snapshot: a HEAD that
    // moved while the request was queued must be judged at the current HEAD.
    const verifyKey = await this.resolveVerifyKey(next)
    if (verifyKey === undefined) {
      delete next.verifyKey
      return { ...next }
    }
    next.verifyKey = verifyKey
    const groupKey = verifyGroupKey(root, verifyKey)
    // The verify lane pump is serial, so no leader of this key can still be
    // active when the next request is claimed (the leader's terminal write
    // removes the group before the next claim).
    this.verifyGroups.set(groupKey, next.id)
    for (const other of workspace.requests) {
      if (other.id === next.id || other.kind !== 'verify' || other.status !== 'queued') continue
      const otherKey = await this.resolveVerifyKey(other)
      if (otherKey === undefined || otherKey !== verifyKey) continue
      this.attachFollower(other, next.id, verifyKey, now)
    }
    return { ...next }
  }

  private async pump(root: string, lane: IntegrationQueueLane): Promise<void> {
    let current = await this.claimNext(root, lane)
    while (current !== undefined && !this.stopped) {
      const claimed = current
      const progressOf = (id: string): IntegrationQueueProgressReporter => async (update) => {
        await this.reportProgress(id, update)
      }
      const run = async (
        request: IntegrationQueueRequest,
        context?: IntegrationQueueRunnerContext,
      ): Promise<IntegrationQueueRunnerOutcome> => {
        try {
          return await this.runner(request, progressOf(request.id), context)
        } catch (error) {
          return {
            status: 'failed',
            result: {
              outcome: 'error',
              message: errorText(error),
              failure: failureOf(error),
            },
          }
        }
      }
      const outcome = await run(claimed)
      const status: IntegrationQueueStatus = outcome.status
      const finished = current
      let followers: IntegrationQueueRequest[] = []
      // Record the terminal state and claim the next queued request of this
      // lane in one serialized write, so a finished request does not cause
      // extra queue writes (and wake-up churn) while the run loop continues.
      current = await this.store.run(async (state) => {
        const workspace = state.workspaces[root]
        const target = workspace?.requests.find(request => request.id === finished.id)
        if (target !== undefined && workspace !== undefined) {
          const finishedAt = this.nowIso()
          target.status = status
          target.result = outcome.result
          target.finishedAt = finishedAt
          target.updatedAt = finishedAt
          target.phase = 'done'
          target.phaseAt = finishedAt
          target.heartbeatAt = finishedAt
          delete target.detail
        }
        if (workspace !== undefined && finished.kind === 'verify' && finished.verifyKey !== undefined) {
          // The shared verification is over: close the group so a later
          // request for the same HEAD starts a fresh run, and collect the
          // followers that joined this leader.
          const groupKey = verifyGroupKey(root, finished.verifyKey)
          if (this.verifyGroups.get(groupKey) === finished.id) this.verifyGroups.delete(groupKey)
          followers = workspace.requests
            .filter(request => request.status === 'running' && request.verifyLeader === finished.id)
            .map(request => ({ ...request }))
        }
        const next = workspace === undefined ? undefined : this.nextQueued(workspace, lane, this.now())
        if (next === undefined) return undefined
        return await this.startQueued(root, workspace!, next)
      })
      this.notifyTerminal(finished.id)
      const settled = await this.get(finished.id)
      if (settled !== undefined) this.notifyTerminalListeners(settled)

      // Followers already joined the leader's run: each one records its own
      // ticket result from the leader's terminal result and runs no command
      // of its own. They settle right after the leader, without waiting for
      // another verify cycle.
      for (const follower of followers) {
        const followerOutcome = await run(follower, {
          sharedVerification: { leaderId: finished.id, result: outcome.result },
        })
        await this.store.run(async (state) => {
          const target = state.workspaces[root]?.requests.find(request => request.id === follower.id)
          if (target === undefined || isIntegrationQueueTerminal(target.status)) return
          const finishedAt = this.nowIso()
          target.status = followerOutcome.status
          target.result = followerOutcome.result
          target.finishedAt = finishedAt
          target.updatedAt = finishedAt
          target.phase = 'done'
          target.phaseAt = finishedAt
          target.heartbeatAt = finishedAt
          delete target.detail
        })
        this.notifyTerminal(follower.id)
        const settledFollower = await this.get(follower.id)
        if (settledFollower !== undefined) this.notifyTerminalListeners(settledFollower)
      }
    }
  }
}
