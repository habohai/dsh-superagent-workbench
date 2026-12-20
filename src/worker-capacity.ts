/**
 * Process-wide limit on formal Workers active across every run.
 *
 * `worker.maxConcurrent` caps one run's in-flight Workers; this limiter adds
 * the configurable `worker.globalMaxConcurrent` cap shared by all runs in the
 * Host (and by a direct `superagent_worker` dispatch). A dispatch that arrives
 * while the cap is reached queues FIFO instead of failing, and is told the
 * readable reason it is waiting. A slot is held only for the Worker's lifetime
 * and is released on every dispatch outcome.
 */

/** Snapshot of the global Worker cap a queued dispatch is waiting for. */
export interface WorkerCapacityWait {
  /** Human-readable reason naming the cap, its occupancy, and the queue position. */
  reason: string
  /** Configured global maximum. */
  limit: number
  /** Workers active across all runs when this dispatch queued. */
  active: number
  /** 1-based position in the wait queue (1 is next). */
  queued: number
}

/** Handle for one acquired global Worker slot. */
export interface WorkerCapacitySlot {
  /** Idempotently free this slot and hand it to the next queued dispatch. */
  release(): void
}

/** Options for acquiring a global Worker slot. */
export interface WorkerCapacityAcquireOptions {
  /** Called once when the caller has to queue because the cap is reached. */
  onQueued?: (wait: WorkerCapacityWait) => void
}

/** Global Worker cap shared by every Worker dispatch in one Host. */
export interface GlobalWorkerCapacity {
  /** Configured maximum number of concurrently active Workers. */
  readonly limit: number
  /** Workers currently holding a slot. */
  readonly active: number
  /** Dispatches currently queued for a slot. */
  readonly queued: number
  /** Acquire immediately when a slot is free, otherwise queue until one frees. */
  acquire(options?: WorkerCapacityAcquireOptions): Promise<WorkerCapacitySlot>
  /** Acquire immediately, or `undefined` when the cap is reached (never queues). */
  tryAcquire(): WorkerCapacitySlot | undefined
}

/**
 * The Host-wide Worker limiter most recently created in this process.
 *
 * The Host constructs exactly one `GlobalWorkerCapacityLimiter` per plugin
 * mount and shares it with every Worker dispatch. The run-domain capacity
 * calculation needs the same limiter's live `active` count and `limit` but is
 * assembled without the limiter handle, so the limiter publishes itself here.
 * A later mount (a test Host or a reload) replaces the reference; a fresh
 * limiter starts with `active = 0`.
 */
let hostLimiter: GlobalWorkerCapacityLimiter | undefined

/**
 * The Host-wide Worker limiter whose live state the run capacity observes.
 * @returns the current limiter, or undefined before one has been created.
 */
export function hostWorkerCapacity(): GlobalWorkerCapacity | undefined {
  return hostLimiter
}

/** Create the Host-wide Worker capacity limiter for the configured global cap. */
export class GlobalWorkerCapacityLimiter implements GlobalWorkerCapacity {
  private activeCount = 0
  private waiters: Array<() => void> = []

  /**
   * @param limit - validated positive integer `worker.globalMaxConcurrent`.
   */
  constructor(readonly limit: number) {
    if (!Number.isFinite(limit) || !Number.isInteger(limit) || limit < 1) {
      throw new Error(`worker.globalMaxConcurrent must be a positive integer, got ${String(limit)}.`)
    }
    hostLimiter = this
  }

  get active(): number {
    return this.activeCount
  }

  get queued(): number {
    return this.waiters.length
  }

  /** The readable wait reason for a dispatch that arrives at the cap. */
  reason(active = this.activeCount, queued = this.waiters.length + 1): string {
    return `Global Worker cap worker.globalMaxConcurrent=${this.limit} is reached: `
      + `${active} of ${this.limit} Worker(s) active across all runs; queued at position ${queued} `
      + 'until a Worker slot frees (per-run worker.maxConcurrent still applies).'
  }

  tryAcquire(): WorkerCapacitySlot | undefined {
    if (this.activeCount >= this.limit) return undefined
    this.activeCount += 1
    return this.slot()
  }

  acquire(options?: WorkerCapacityAcquireOptions): Promise<WorkerCapacitySlot> {
    const immediate = this.tryAcquire()
    if (immediate !== undefined) return Promise.resolve(immediate)
    const wait: WorkerCapacityWait = {
      reason: this.reason(),
      limit: this.limit,
      active: this.activeCount,
      queued: this.waiters.length + 1,
    }
    try {
      options?.onQueued?.(wait)
    } catch {
      // A wait observer must never turn the queue into an error.
    }
    return new Promise<WorkerCapacitySlot>((resolve) => {
      this.waiters.push(() => resolve(this.slot()))
    })
  }

  private slot(): WorkerCapacitySlot {
    let released = false
    return {
      release: () => {
        if (released) return
        released = true
        this.activeCount -= 1
        while (this.activeCount < this.limit && this.waiters.length > 0) {
          const next = this.waiters.shift()
          if (next === undefined) break
          this.activeCount += 1
          next()
        }
      },
    }
  }
}
