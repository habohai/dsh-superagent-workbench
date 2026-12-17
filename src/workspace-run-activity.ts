/**
 * Per-feature run/recovery activity lease.
 *
 * One feature of a Workspace has one controller-visible orchestration scene:
 * requirement worktrees, Task tickets, run state, and Worker Sessions. Two
 * features of the same Workspace may run side by side, while a live
 * `/workspace-run` loop and a Host-restart recovery pass for the SAME feature
 * must never overlap; otherwise recovery could reclassify a running Task
 * while its Worker is still active. The durable key is the canonical
 * Workspace root plus the feature directory.
 *
 * The lease is both process-local and durable. The in-process map keeps the
 * synchronous mutual exclusion of one activity instance; the durable record in
 * the run state store carries the holder, kind, and heartbeat. Lease validity
 * is derived from BOTH signals:
 *
 *  - the holder is still active (the live Host Session the lease names), and
 *  - its heartbeat has not exceeded the configured timeout.
 *
 * A lease whose holder has gone away (a Host restart, a disposed Session) or
 * whose heartbeat has timed out is stale: it can be reclaimed, and the reclaim
 * carries the concrete reason. This is what lets a restart settle instead of
 * being blocked by state left by the dead process.
 */

import { randomUUID } from 'node:crypto'
import { WorkspaceRunStore, workspaceRunStateKey } from './workspace-run.js'
import type { WorkspaceRunLeaseRecord, WorkspaceRunState } from './workspace-run.js'

/** Kind of exclusive orchestration activity held for a Workspace. */
export type WorkspaceRunActivityKind = 'run' | 'recovery'

/** Default cadence of the run-loop heartbeat. */
export const DEFAULT_WORKSPACE_RUN_HEARTBEAT_INTERVAL_MS = 10_000

/** Default age after which a lease heartbeat is stale. */
export const DEFAULT_WORKSPACE_RUN_HEARTBEAT_TIMEOUT_MS = 30_000

/**
 * Stable durable lease key for one Workspace feature: the canonical Workspace
 * root plus the feature directory.
 * @param workspace - canonical Workspace root.
 * @param feature - feature directory under `.scratch/`.
 * @returns the feature-level lease key.
 */
export function workspaceRunLeaseKey(workspace: string, feature: string): string {
  return workspaceRunStateKey(workspace, feature)
}

/**
 * Durable keys a lease lookup considers, most specific first. A legacy
 * `{root}` record written before feature-level leasing is still read: it
 * blocks every feature while valid and is reclaimed when stale.
 */
function leaseKeys(root: string, feature: string | undefined): string[] {
  return feature === undefined ? [root] : [workspaceRunLeaseKey(root, feature), root]
}

/** Why an existing durable lease was considered stale and reclaimed. */
export interface WorkspaceRunLeaseReclaim {
  /** Human-readable reason: holder activity plus heartbeat state. */
  reason: string
  /** Id of the stale lease that was replaced. */
  leaseId: string
  kind: WorkspaceRunActivityKind
  holder: string
  acquiredAt: string
  heartbeatAt: string
  heartbeatAgeMs: number
  heartbeatTimeoutMs: number
  heartbeatExpired: boolean
  /** Whether the old holder Session was still live in the Host. */
  holderActive: boolean
}

/** Read-only view of the durable lease currently recorded for a Workspace. */
export interface WorkspaceRunActivitySnapshot {
  id: string
  kind: WorkspaceRunActivityKind
  holder: string
  acquiredAt: string
  heartbeatAt: string
  heartbeatCount: number
  heartbeatAgeMs: number
  heartbeatExpired: boolean
  holderActive: boolean
  /** Holder active and heartbeat fresh. */
  valid: boolean
}

/** Exclusive lease returned by {@link WorkspaceRunActivity.tryAcquire}. */
export interface WorkspaceRunActivityLease {
  readonly kind: WorkspaceRunActivityKind
  /** Session id that holds the lease. */
  readonly holder: string
  /** Unique id of this acquisition in the durable lease record. */
  readonly id: string
  /** Present when this acquisition replaced a stale durable lease. */
  readonly reclaimed?: WorkspaceRunLeaseReclaim
  /**
   * Refresh the durable heartbeat of this lease. Returns the written RFC 3339
   * time, or `undefined` when the lease was already reclaimed or released.
   */
  heartbeat(): Promise<string | undefined>
  /** Idempotently release this lease if it is still the active one. */
  release(): Promise<void>
}

/** The subset of the run state store the activity lease needs. */
export interface WorkspaceRunActivityStore {
  read(): Promise<WorkspaceRunState>
  run<T>(mutate: (state: WorkspaceRunState) => Promise<T>): Promise<T>
}

/** Options for one activity lease registry. */
export interface WorkspaceRunActivityOptions {
  /** Durable store; defaults to the plugin's run state file. */
  store?: WorkspaceRunActivityStore
  /** Age after which a heartbeat is stale; defaults to 30 seconds. */
  heartbeatTimeoutMs?: number
  /** Clock, injectable for tests. */
  now?: () => number
  /**
   * Whether the Session named by a durable lease is still active. The Host
   * passes `ctx.agents.get(holder) !== undefined`. Without a probe the lease
   * is gated by heartbeat freshness only.
   */
  isHolderActive?: (holder: string, kind: WorkspaceRunActivityKind) => boolean
}

interface LocalActivity {
  kind: WorkspaceRunActivityKind
  holder: string
  id: string
  token: symbol
  lastHeartbeat: number
}

interface LeaseAssessment {
  valid: boolean
  snapshot: WorkspaceRunActivitySnapshot
}

/**
 * In-process run/recovery mutual exclusion and recovery serialization keyed
 * by canonical Workspace root, backed by a durable holder + heartbeat lease.
 */
export class WorkspaceRunActivity {
  private readonly active = new Map<string, LocalActivity>()
  private readonly tails = new Map<string, Promise<void>>()
  private readonly store: WorkspaceRunActivityStore
  private readonly heartbeatTimeoutMs: number
  private readonly now: () => number
  private readonly isHolderActive: WorkspaceRunActivityOptions['isHolderActive']

  /**
   * @param options - durable store, timeout, clock, and holder-liveness probe.
   */
  constructor(options: WorkspaceRunActivityOptions = {}) {
    this.store = options.store ?? new WorkspaceRunStore()
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_WORKSPACE_RUN_HEARTBEAT_TIMEOUT_MS
    this.now = options.now ?? (() => Date.now())
    this.isHolderActive = options.isHolderActive
  }

  /**
   * Atomically acquire the feature lease when the current holder is not
   * active or its heartbeat is stale. An in-process holder whose heartbeat is
   * still fresh refuses the acquisition synchronously from the lease view.
   * A legacy `{root}` lease record is still honoured: a valid one blocks every
   * feature, a stale one is reclaimed together with the feature acquisition.
   * @param root - canonical Workspace root.
   * @param kind - kind of activity requesting the lease.
   * @param holder - Session id asking for the lease.
   * @param feature - feature directory; omitted only for the legacy
   *   Workspace-level lease path.
   * @returns a lease (with `reclaimed` when it replaced a stale one), or
   *   undefined while a valid lease is held.
   */
  async tryAcquire(
    root: string,
    kind: WorkspaceRunActivityKind,
    holder: string,
    feature?: string,
  ): Promise<WorkspaceRunActivityLease | undefined> {
    const now = this.now()
    const keys = leaseKeys(root, feature)
    const leaseKey = keys[0]!
    for (const key of keys) {
      const local = this.active.get(key)
      if (local !== undefined && now - local.lastHeartbeat <= this.heartbeatTimeoutMs) {
        return undefined
      }
    }
    const token = Symbol(kind)
    const id = randomUUID()
    const pending: LocalActivity = { kind, holder, id, token, lastHeartbeat: now }
    this.active.set(leaseKey, pending)
    try {
      const outcome = await this.store.run(async (state) => {
        let reclaimed: WorkspaceRunLeaseReclaim | undefined
        for (const key of keys) {
          const existing = state.leases[key]
          if (existing === undefined) continue
          const assessment = this.assess(existing, now)
          if (assessment.valid) return { acquired: false as const }
          reclaimed = reclaimed ?? this.reclaimFor(existing, assessment)
          delete state.leases[key]
        }
        state.leases[leaseKey] = {
          id,
          kind,
          holder,
          acquiredAt: new Date(now).toISOString(),
          heartbeatAt: new Date(now).toISOString(),
          heartbeatCount: 0,
        }
        return { acquired: true as const, ...(reclaimed === undefined ? {} : { reclaimed }) }
      })
      if (!outcome.acquired) {
        if (this.active.get(leaseKey)?.token === token) this.active.delete(leaseKey)
        return undefined
      }
      let released = false
      return {
        kind,
        holder,
        id,
        ...(outcome.reclaimed === undefined ? {} : { reclaimed: outcome.reclaimed }),
        heartbeat: async () => {
          const at = this.now()
          const atIso = new Date(at).toISOString()
          const stillHeld = await this.store.run(async (state) => {
            const lease = state.leases[leaseKey]
            if (lease?.id !== id) return false
            lease.heartbeatAt = atIso
            lease.heartbeatCount += 1
            return true
          })
          if (!stillHeld) return undefined
          const current = this.active.get(leaseKey)
          if (current?.token === token) current.lastHeartbeat = at
          return atIso
        },
        release: async () => {
          if (released) return
          released = true
          if (this.active.get(leaseKey)?.token === token) this.active.delete(leaseKey)
          await this.store.run(async (state) => {
            if (state.leases[leaseKey]?.id === id) delete state.leases[leaseKey]
          })
        },
      }
    } catch (error) {
      if (this.active.get(leaseKey)?.token === token) this.active.delete(leaseKey)
      throw error
    }
  }

  /**
   * Observe the activity currently holding a feature (or legacy Workspace) lease.
   * @param root - canonical Workspace root.
   * @param feature - feature directory; omitted reads the legacy Workspace key.
   * @returns the active activity kind, when any.
   */
  activeKind(root: string, feature?: string): WorkspaceRunActivityKind | undefined {
    for (const key of leaseKeys(root, feature)) {
      const local = this.active.get(key)
      if (local !== undefined) return local.kind
    }
    return undefined
  }

  /**
   * Observe the Session currently holding an in-process lease.
   * @param root - canonical Workspace root.
   * @param feature - feature directory; omitted reads the legacy Workspace key.
   * @returns the holder Session id, when any.
   */
  activeHolder(root: string, feature?: string): string | undefined {
    for (const key of leaseKeys(root, feature)) {
      const local = this.active.get(key)
      if (local !== undefined) return local.holder
    }
    return undefined
  }

  /**
   * Read the durable lease record and assess it with the same rules acquisition
   * uses: holder activity plus heartbeat freshness.
   * @param root - canonical Workspace root.
   * @param feature - feature directory; omitted reads the legacy Workspace key.
   * @returns the snapshot, when a durable lease exists.
   */
  async snapshot(root: string, feature?: string): Promise<WorkspaceRunActivitySnapshot | undefined> {
    const state = await this.store.read()
    let stale: WorkspaceRunActivitySnapshot | undefined
    for (const key of leaseKeys(root, feature)) {
      const lease = state.leases[key]
      if (lease === undefined) continue
      const snapshot = this.assess(lease, this.now()).snapshot
      if (snapshot.valid) return snapshot
      stale = stale ?? snapshot
    }
    return stale
  }

  /**
   * Serialize one recovery pass behind earlier recovery passes for the same
   * lease key (Workspace root + feature). The task still acquires the shared
   * feature lease itself, so a live run for the same feature is refused rather
   * than queued behind.
   * @param key - feature lease key (or the legacy Workspace root).
   * @param task - recovery work to run.
   * @returns the task's result.
   */
  serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    const next = previous.then(task, task)
    this.tails.set(key, next.then(() => undefined, () => undefined))
    return next
  }

  private assess(lease: WorkspaceRunLeaseRecord, now: number): LeaseAssessment {
    const heartbeat = Date.parse(lease.heartbeatAt)
    const heartbeatAgeMs = Number.isFinite(heartbeat) ? Math.max(0, now - heartbeat) : Number.POSITIVE_INFINITY
    const heartbeatExpired = !Number.isFinite(heartbeat) || heartbeatAgeMs > this.heartbeatTimeoutMs
    const holderActive = this.isHolderActive === undefined
      ? true
      : this.isHolderActive(lease.holder, lease.kind)
    return {
      valid: holderActive && !heartbeatExpired,
      snapshot: {
        id: lease.id,
        kind: lease.kind,
        holder: lease.holder,
        acquiredAt: lease.acquiredAt,
        heartbeatAt: lease.heartbeatAt,
        heartbeatCount: lease.heartbeatCount,
        heartbeatAgeMs,
        heartbeatExpired,
        holderActive,
        valid: holderActive && !heartbeatExpired,
      },
    }
  }

  private reclaimFor(lease: WorkspaceRunLeaseRecord, assessment: LeaseAssessment): WorkspaceRunLeaseReclaim {
    const { snapshot } = assessment
    const age = Number.isFinite(snapshot.heartbeatAgeMs)
      ? `${snapshot.heartbeatAgeMs}ms`
      : 'an unreadable age'
    return {
      reason: `stale ${lease.kind} lease ${lease.id} held by Session ${lease.holder}: `
        + `holder is ${snapshot.holderActive ? 'live' : 'not live'} in this Host and `
        + `heartbeat ${lease.heartbeatAt} is ${age} old `
        + `(${snapshot.heartbeatExpired ? 'exceeds' : 'is within'} the ${this.heartbeatTimeoutMs}ms timeout)`,
      leaseId: lease.id,
      kind: lease.kind,
      holder: lease.holder,
      acquiredAt: lease.acquiredAt,
      heartbeatAt: lease.heartbeatAt,
      heartbeatAgeMs: snapshot.heartbeatAgeMs,
      heartbeatTimeoutMs: this.heartbeatTimeoutMs,
      heartbeatExpired: snapshot.heartbeatExpired,
      holderActive: snapshot.holderActive,
    }
  }
}

/** Process-wide default used when operations are constructed without one. */
export const defaultWorkspaceRunActivity = new WorkspaceRunActivity()
