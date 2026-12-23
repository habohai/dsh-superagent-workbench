/**
 * Persistent per-Workspace lock that keeps post-integration verification and
 * merge apart without serialising them into one lane.
 *
 * Verification takes a shared read lock (several verifications may overlap);
 * a merge takes the exclusive write lock. A merge that is triggered while a
 * verification is running therefore waits for the verification to end before
 * it touches the requirement worktree. Task-worktree creation and Worker
 * dispatch never take this lock.
 *
 * The lock state lives in this plugin's own DSH data directory, like the
 * integration queue, and every holder is tied to the queue request that holds
 * it. Liveness is judged from the queue request's heartbeat (`heartbeatAt`,
 * the same field the queue consumer already maintains):
 *
 * - an orphaned holder (another Host wrote it, or its queue request is gone
 *   or no longer `running` after a restart) is reclaimed on the next read;
 * - a holder whose queue request is still `running` but whose heartbeat is
 *   older than its timeout is `stalled`: the lock is not stolen silently, and
 *   `need_you` reports it to a person.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { IntegrationQueueStore } from './integration-queue.js'
import type { IntegrationQueueRequest } from './integration-queue.js'
import { systemSchedulingWakeClock } from './scheduling-wake.js'
import type { SchedulingWakeClock } from './scheduling-wake.js'

/**
 * Identity of this Host process for lock ownership. A lock record written by
 * another Host instance (a previous process after a restart) is recoverable.
 */
export const VERIFY_LOCK_HOST_ID = randomUUID()

/** Which role a holder plays in the lock. */
export type VerifyLockRole = 'verify' | 'merge'

/** Readable wait reason reported while a holder waits for the lock. */
export type VerifyLockWaitReason = 'verify-in-progress' | 'merge-in-progress'

/** One holder of the per-Workspace verification/merge lock. */
export interface VerifyLockHolder {
  /** Queue request whose execution holds the lock. */
  requestId: string
  /** `verify` for a shared reader, `merge` for the exclusive writer. */
  role: VerifyLockRole
  feature: string
  task: string
  /** Host process identity (see {@link VERIFY_LOCK_HOST_ID}). */
  hostId: string
  acquiredAt: string
  /** Last moment this holder (or its queue request) made progress. */
  heartbeatAt: string
  /** Heartbeat age above which the holder is judged stalled. */
  heartbeatTimeoutMs: number
}

/** Lock state of one Workspace. */
export interface VerifyLockWorkspaceState {
  /** Verification holders (shared read lock). */
  readers: VerifyLockHolder[]
  /** The merge holder (exclusive write lock), when a merge is running. */
  writer?: VerifyLockHolder
}

/** Entire plugin-owned verify/merge lock state file. */
export interface VerifyLockState {
  version: 1
  workspaces: Record<string, VerifyLockWorkspaceState>
}

/** Absolute path of the verify/merge lock state file. */
export function verifyLockStatePath(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'verify-lock.json')
}

function emptyState(): VerifyLockState {
  return { version: 1, workspaces: {} }
}

function emptyWorkspace(): VerifyLockWorkspaceState {
  return { readers: [] }
}

/**
 * Serialized, atomic read-modify-write access to the lock state file, using
 * the same convention as the integration queue store.
 */
export class VerifyLockStore {
  private tail = Promise.resolve()

  /** Read the state without creating the file. */
  async read(): Promise<VerifyLockState> {
    let raw
    try {
      raw = await readFile(verifyLockStatePath(), 'utf8')
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return emptyState()
      }
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(raw) as Partial<VerifyLockState> | null
    } catch {
      throw new Error(`superagent-workbench: verify lock at ${verifyLockStatePath()} is not valid JSON`)
    }
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== 1
      || parsed.workspaces === null || typeof parsed.workspaces !== 'object'
      || Array.isArray(parsed.workspaces)) {
      throw new Error(`superagent-workbench: verify lock at ${verifyLockStatePath()} has an unsupported shape`)
    }
    return {
      version: 1,
      workspaces: { ...parsed.workspaces } as Record<string, VerifyLockWorkspaceState>,
    }
  }

  /**
   * Run one state mutation exclusively and persist it when the callback settles.
   * @param mutate - receives the loaded state and returns the operation result.
   * @returns the callback's result.
   */
  run<T>(mutate: (state: VerifyLockState) => Promise<T> | T): Promise<T> {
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
  private async write(state: VerifyLockState): Promise<void> {
    const target = verifyLockStatePath()
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
}

/** How one lock holder is classified from its queue request and heartbeat. */
export type VerifyLockHolderState = 'live' | 'stalled' | 'orphan'

/**
 * Classify one holder using the queue request that owns it.
 *
 * A holder from another Host process, or whose request is missing / no longer
 * `running`, is an orphan: a restart (or a settled request) can never leave a
 * permanent lock. A still-running request whose heartbeat is older than the
 * holder's timeout is stalled and is reported to a person instead of stolen.
 * @param input - the holder, its queue request (if any), and the current time.
 * @returns the holder classification.
 */
export function verifyLockHolderState(input: {
  holder: VerifyLockHolder
  request: IntegrationQueueRequest | undefined
  now?: number
}): VerifyLockHolderState {
  const { holder, request } = input
  if (holder.hostId !== VERIFY_LOCK_HOST_ID) return 'orphan'
  if (request === undefined || request.status !== 'running') return 'orphan'
  const now = input.now ?? Date.now()
  const beat = Date.parse(request.heartbeatAt ?? holder.heartbeatAt)
  if (!Number.isFinite(beat) || now - beat > Math.max(0, holder.heartbeatTimeoutMs)) return 'stalled'
  return 'live'
}

/** A lock wait report: the reason plus the holder that is blocking. */
export interface VerifyLockWait {
  /** Readable reason (`verify-in-progress` or `merge-in-progress`). */
  reason: VerifyLockWaitReason
  /** The blocking holder. */
  holder: VerifyLockHolder
  /** True when the blocking holder is past its heartbeat timeout. */
  stalled: boolean
}

/** Raised when a lock wait meets a holder that is past its heartbeat timeout. */
export class VerifyLockStalledError extends Error {
  /**
   * @param holder - the stalled holder.
   * @param waitingFor - the role that was trying to acquire the lock.
   */
  constructor(
    readonly holder: VerifyLockHolder,
    readonly waitingFor: VerifyLockRole,
  ) {
    const beat = Date.parse(holder.heartbeatAt)
    const age = Number.isFinite(beat) ? `${Math.max(0, Date.now() - beat)}ms` : 'an unreadable age'
    super(
      `The ${holder.role === 'verify' ? 'verification' : 'merge'} lock for feature ${holder.feature} `
        + `(request ${holder.requestId}, task ${holder.task}) is stalled: its last heartbeat is ${age} old, `
        + `past the ${holder.heartbeatTimeoutMs}ms timeout. A ${waitingFor === 'merge' ? 'merge' : 'verification'} `
        + 'is waiting for it; the lock was not stolen, and need_you reports the stalled holder for a person to inspect.',
    )
    this.name = 'VerifyLockStalledError'
  }
}

/** Options accepted by both lock acquisition calls. */
export interface VerifyLockAcquireInput {
  /** Canonical Workspace root this lock belongs to. */
  workspace: string
  /** Queue request that holds (or is waiting for) the lock. */
  requestId: string
  feature: string
  task: string
  /** Heartbeat age above which the holder is judged stalled. */
  heartbeatTimeoutMs: number
  /** Interrupts the wait; an aborted wait never takes the lock. */
  signal?: AbortSignal
  /** Poll cadence while another holder blocks (default 250ms). */
  pollIntervalMs?: number
  /** Timer seam; unit tests inject a fake clock. */
  clock?: SchedulingWakeClock
  /** Wall clock seam; defaults to `Date.now`. */
  now?: () => number
  /** Called once per distinct wait reason while blocked. */
  onWait?: (wait: VerifyLockWait) => void | Promise<void>
}

/** One held lock; release it when the protected section ends. */
export interface VerifyLockLease {
  readonly workspace: string
  readonly requestId: string
  readonly role: VerifyLockRole
  /** Refresh this holder's heartbeat (its queue request is refreshed separately). */
  heartbeat(): Promise<void>
  /** Release the lock; safe to call more than once. */
  release(): Promise<void>
}

const DEFAULT_POLL_INTERVAL_MS = 250

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('The operation was aborted.')
}

function waitTick(
  clock: SchedulingWakeClock,
  ms: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal?.aborted === true) return Promise.reject(abortError(signal))
  return new Promise<void>((resolve, reject) => {
    let handle: unknown
    const onAbort = (): void => {
      clock.clearTimeout(handle)
      reject(abortError(signal!))
    }
    handle = clock.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

type AcquireAttempt =
  | { kind: 'acquired' }
  | { kind: 'wait'; reason: VerifyLockWaitReason; holder: VerifyLockHolder; stalled: boolean }

/**
 * The per-Workspace verification/merge lock. One instance per plugin
 * activation is enough: the coordination itself is the persistent store.
 */
export class WorkspaceVerifyLock {
  private readonly store: VerifyLockStore
  private readonly queueStore: Pick<IntegrationQueueStore, 'read'>

  /**
   * @param options - optional persistent stores (defaults to the plugin-owned files).
   */
  constructor(options: {
    store?: VerifyLockStore
    queueStore?: Pick<IntegrationQueueStore, 'read'>
  } = {}) {
    this.store = options.store ?? new VerifyLockStore()
    this.queueStore = options.queueStore ?? new IntegrationQueueStore()
  }

  /**
   * Take the shared read lock for a verification, waiting for a running merge
   * to finish first.
   * @param input - Workspace, queue request and wait seams.
   * @returns the held lease.
   */
  async acquireRead(input: VerifyLockAcquireInput): Promise<VerifyLockLease> {
    return await this.acquire('verify', input)
  }

  /**
   * Take the exclusive write lock for a merge. When verification readers are
   * present this waits until they release; while waiting it calls `onWait`
   * with the readable reason `verify-in-progress`.
   * @param input - Workspace, queue request and wait seams.
   * @returns the held lease.
   */
  async acquireWrite(input: VerifyLockAcquireInput): Promise<VerifyLockLease> {
    return await this.acquire('merge', input)
  }

  private async acquire(role: VerifyLockRole, input: VerifyLockAcquireInput): Promise<VerifyLockLease> {
    const clock = input.clock ?? systemSchedulingWakeClock
    const now = input.now ?? (() => Date.now())
    const pollIntervalMs = Math.max(1, Math.floor(input.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS))
    let lastWait: string | undefined
    for (;;) {
      if (input.signal?.aborted === true) throw abortError(input.signal)
      const queueState = await this.queueStore.read()
      const attempt = await this.store.run((state): AcquireAttempt => {
        const workspace = state.workspaces[input.workspace] ?? emptyWorkspace()
        state.workspaces[input.workspace] = workspace
        if (!Array.isArray(workspace.readers)) workspace.readers = []
        const requests = queueState.workspaces[input.workspace]?.requests ?? []
        const stateOf = (holder: VerifyLockHolder): VerifyLockHolderState => verifyLockHolderState({
          holder,
          request: requests.find(request => request.id === holder.requestId),
          now: now(),
        })
        // An orphaned holder (a previous Host, a vanished request) never leaves
        // a permanent lock: reclaim it on any acquisition attempt.
        workspace.readers = workspace.readers.filter(holder => stateOf(holder) !== 'orphan')
        if (workspace.writer !== undefined && stateOf(workspace.writer) === 'orphan') delete workspace.writer

        if (role === 'verify') {
          if (workspace.writer !== undefined) {
            const stalled = stateOf(workspace.writer) === 'stalled'
            return { kind: 'wait', reason: 'merge-in-progress', holder: workspace.writer, stalled }
          }
          const timestamp = new Date(now()).toISOString()
          const existing = workspace.readers.find(holder => holder.requestId === input.requestId)
          if (existing !== undefined) {
            existing.heartbeatAt = timestamp
          } else {
            workspace.readers.push(newHolder(role, input, now()))
          }
          return { kind: 'acquired' }
        }

        if (workspace.writer !== undefined && workspace.writer.requestId !== input.requestId) {
          const stalled = stateOf(workspace.writer) === 'stalled'
          return { kind: 'wait', reason: 'merge-in-progress', holder: workspace.writer, stalled }
        }
        if (workspace.readers.length > 0) {
          const stalledReader = workspace.readers.find(holder => stateOf(holder) === 'stalled')
          const blocking = stalledReader ?? workspace.readers[0]!
          return {
            kind: 'wait',
            reason: 'verify-in-progress',
            holder: blocking,
            stalled: stalledReader !== undefined,
          }
        }
        if (workspace.writer === undefined) {
          workspace.writer = newHolder(role, input, now())
        } else {
          workspace.writer.heartbeatAt = new Date(now()).toISOString()
        }
        return { kind: 'acquired' }
      })

      if (attempt.kind === 'acquired') return this.lease(role, input, now)
      const key = `${attempt.reason}|${attempt.holder.requestId}|${attempt.stalled ? 'stalled' : 'live'}`
      if (key !== lastWait) {
        lastWait = key
        await input.onWait?.({
          reason: attempt.reason,
          holder: attempt.holder,
          stalled: attempt.stalled,
        })
      }
      if (attempt.stalled) throw new VerifyLockStalledError(attempt.holder, role)
      await waitTick(clock, pollIntervalMs, input.signal)
    }
  }

  private lease(
    role: VerifyLockRole,
    input: VerifyLockAcquireInput,
    now: () => number,
  ): VerifyLockLease {
    const store = this.store
    const workspace = input.workspace
    const requestId = input.requestId
    return {
      workspace,
      requestId,
      role,
      async heartbeat(): Promise<void> {
        const timestamp = new Date(now()).toISOString()
        await store.run((state) => {
          const current = state.workspaces[workspace]
          if (current === undefined) return
          for (const holder of current.readers) {
            if (holder.requestId === requestId && holder.role === role) holder.heartbeatAt = timestamp
          }
          if (current.writer !== undefined && current.writer.requestId === requestId && current.writer.role === role) {
            current.writer.heartbeatAt = timestamp
          }
        })
      },
      async release(): Promise<void> {
        await store.run((state) => {
          const current = state.workspaces[workspace]
          if (current === undefined) return
          current.readers = current.readers.filter(holder => !(holder.requestId === requestId && holder.role === role))
          if (current.writer !== undefined && current.writer.requestId === requestId && current.writer.role === role) {
            delete current.writer
          }
          if (current.readers.length === 0 && current.writer === undefined) delete state.workspaces[workspace]
        })
      },
    }
  }
}

function newHolder(role: VerifyLockRole, input: VerifyLockAcquireInput, at: number): VerifyLockHolder {
  const timestamp = new Date(at).toISOString()
  return {
    requestId: input.requestId,
    role,
    feature: input.feature,
    task: input.task,
    hostId: VERIFY_LOCK_HOST_ID,
    acquiredAt: timestamp,
    heartbeatAt: timestamp,
    heartbeatTimeoutMs: input.heartbeatTimeoutMs,
  }
}

/**
 * Refresh a held lock on a timer, and optionally heartbeat its queue request
 * through the progress reporter. The timer never keeps the process alive and
 * overlapping ticks are skipped.
 * @param input - lease, interval, optional extra heartbeat callback.
 * @returns a disposer that stops the heartbeat timer.
 */
export function startVerifyLockHeartbeat(input: {
  lease: VerifyLockLease
  intervalMs: number
  onHeartbeat?: () => void | Promise<void>
  onError?: (error: unknown) => void
}): () => void {
  const intervalMs = Math.max(1, Math.floor(input.intervalMs))
  let stopped = false
  let inFlight = false
  const tick = async (): Promise<void> => {
    if (stopped || inFlight) return
    inFlight = true
    try {
      await input.lease.heartbeat()
      await input.onHeartbeat?.()
    } catch (error) {
      input.onError?.(error)
    } finally {
      inFlight = false
    }
  }
  const timer = setInterval(() => {
    void tick()
  }, intervalMs)
  timer.unref?.()
  return () => {
    stopped = true
    clearInterval(timer)
  }
}

/**
 * Stalled lock holders of one Workspace, judged from the live queue state.
 * This is the read-only projection `need_you` uses.
 * @param input - lock state, queue state, Workspace root and current time.
 * @returns stalled holders, in readers-then-writer order.
 */
export function stalledVerifyLockHolders(input: {
  locks: VerifyLockState
  requests: readonly IntegrationQueueRequest[]
  workspace: string
  now?: number
}): VerifyLockHolder[] {
  const workspace = input.locks.workspaces[input.workspace]
  if (workspace === undefined) return []
  const holders = [...(workspace.readers ?? []), ...(workspace.writer === undefined ? [] : [workspace.writer])]
  const stalled: VerifyLockHolder[] = []
  for (const holder of holders) {
    const request = input.requests.find(candidate => candidate.id === holder.requestId)
    if (verifyLockHolderState({
      holder,
      request,
      ...(input.now === undefined ? {} : { now: input.now }),
    }) === 'stalled') stalled.push(holder)
  }
  return stalled
}
