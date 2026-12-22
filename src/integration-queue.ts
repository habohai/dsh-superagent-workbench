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
 *   worktree creation or another Task's merge behind it.
 *
 * Requests that were `running` when the Host stopped are re-queued (and the
 * attempt counted again) when the consumers start, and every lane with pending
 * work is drained again, so a restart resumes unfinished work instead of
 * silently dropping it.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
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

/** In-memory key identifying one Workspace's lane consumer. */
function laneKey(root: string, lane: IntegrationQueueLane): string {
  return `${root}\u0000${lane}`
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

/**
 * The Host-side consumer's execution of one request (never a model Session).
 * It reports stage changes and captured output through `progress`; the queue
 * persists them onto the request in the same serialized store as the status.
 */
export type IntegrationQueueRunner = (
  request: IntegrationQueueRequest,
  progress: IntegrationQueueProgressReporter,
) => Promise<IntegrationQueueRunnerOutcome>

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
 * independently.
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
    log?: (message: string, error: unknown) => void
  }) {
    this.store = options.store ?? new IntegrationQueueStore()
    this.runner = options.runner
    this.outputTailLines = Math.max(1, Math.floor(options.outputTailLines ?? DEFAULT_OUTPUT_TAIL_LINES))
    this.log = options.log ?? (() => undefined)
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
            request.updatedAt = new Date().toISOString()
            // A request requeued after a Host restart starts a fresh attempt;
            // the previous attempt's stage and tail must not look current.
            delete request.phase
            delete request.phaseAt
            delete request.detail
            delete request.heartbeatAt
            delete request.outputTail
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
          const now = new Date().toISOString()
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
   * Read one queued request's position in its lane's non-terminal FIFO order.
   * A running request has no queue position (`undefined`).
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
      let position = 0
      for (const request of workspace.requests) {
        if (integrationQueueLane(request.kind) !== lane) continue
        if (!isIntegrationQueueTerminal(request.status)) position += 1
        if (request.id === id) break
      }
      return position === 0 ? undefined : { position, ahead: position - 1, lane }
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
    const now = new Date().toISOString()
    const key = queueRequestKey(input)
    let created = false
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
        createdAt: now,
        updatedAt: now,
      }
      workspace.requests.push(next)
      return next
    })
    if (created) this.schedule(input.workspace, integrationQueueLane(input.kind))
    return { request, created }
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
        this.log(`superagent: the ${lane} integration queue consumer for ${root} stopped: ${errorText(error)}`, error)
      })
      .finally(() => {
        this.pumps.delete(key)
        if (this.wakeAgain.delete(key) && !this.stopped) this.schedule(root, lane)
      })
    this.pumps.set(key, pump)
  }

  /** Claim the first queued request of one Workspace lane, or `undefined` when it is empty. */
  private async claimNext(root: string, lane: IntegrationQueueLane): Promise<IntegrationQueueRequest | undefined> {
    const snapshot = await this.store.read()
    if (!(snapshot.workspaces[root]?.requests ?? []).some(request => request.status === 'queued'
      && integrationQueueLane(request.kind) === lane)) return undefined
    return await this.store.run(async (state) => {
      const workspace = state.workspaces[root]
      if (workspace === undefined) return undefined
      const next = workspace.requests.find(request => request.status === 'queued'
        && integrationQueueLane(request.kind) === lane)
      if (next === undefined) return undefined
      const now = new Date().toISOString()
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
      next.result = null
      return { ...next }
    })
  }

  private async pump(root: string, lane: IntegrationQueueLane): Promise<void> {
    let current = await this.claimNext(root, lane)
    while (current !== undefined && !this.stopped) {
      const claimed = current
      const progress: IntegrationQueueProgressReporter = async (update) => {
        await this.reportProgress(claimed.id, update)
      }
      let outcome: IntegrationQueueRunnerOutcome
      try {
        outcome = await this.runner(claimed, progress)
      } catch (error) {
        outcome = {
          status: 'failed',
          result: {
            outcome: 'error',
            message: errorText(error),
            failure: failureOf(error),
          },
        }
      }
      const status: IntegrationQueueStatus = outcome.status
      const finished = current
      // Record the terminal state and claim the next queued request of this
      // lane in one serialized write, so a finished request does not cause
      // extra queue writes (and wake-up churn) while the run loop continues.
      current = await this.store.run(async (state) => {
        const workspace = state.workspaces[root]
        const target = workspace?.requests.find(request => request.id === finished.id)
        if (target !== undefined && workspace !== undefined) {
          const finishedAt = new Date().toISOString()
          target.status = status
          target.result = outcome.result
          target.finishedAt = finishedAt
          target.updatedAt = finishedAt
          target.phase = 'done'
          target.phaseAt = finishedAt
          target.heartbeatAt = finishedAt
          delete target.detail
        }
        const next = workspace?.requests.find(request => request.status === 'queued'
          && integrationQueueLane(request.kind) === lane)
        if (next === undefined) return undefined
        const now = new Date().toISOString()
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
        next.result = null
        return { ...next }
      })
      this.notifyTerminal(finished.id)
      const settled = await this.get(finished.id)
      if (settled !== undefined) this.notifyTerminalListeners(settled)
    }
  }
}
