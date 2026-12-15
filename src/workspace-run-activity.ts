/**
 * Per-Workspace run/recovery activity lease.
 *
 * A Workspace has one controller-visible orchestration scene: requirement
 * worktrees, Task tickets, run state, and Worker Sessions. A live
 * `/workspace-run` loop and a Host-restart recovery pass must never overlap
 * for the same Workspace, otherwise recovery could reclassify a running Task
 * while its Worker is still active. Acquisition is synchronous and atomic;
 * callers release their lease on every exit path.
 */

/** Kind of exclusive orchestration activity held for a Workspace. */
export type WorkspaceRunActivityKind = 'run' | 'recovery'

/** Exclusive lease returned by {@link WorkspaceRunActivity.tryAcquire}. */
export interface WorkspaceRunActivityLease {
  readonly kind: WorkspaceRunActivityKind
  /** Idempotently release this lease if it is still the active one. */
  release(): void
}

/**
 * In-process run/recovery mutual exclusion and recovery serialization keyed
 * by canonical Workspace root.
 */
export class WorkspaceRunActivity {
  private readonly active = new Map<string, { kind: WorkspaceRunActivityKind; token: symbol }>()
  private readonly tails = new Map<string, Promise<void>>()

  /**
   * Atomically acquire the Workspace lease when no activity is active.
   * @param root - canonical Workspace root.
   * @param kind - kind of activity requesting the lease.
   * @returns a lease, or undefined when another activity already holds it.
   */
  tryAcquire(root: string, kind: WorkspaceRunActivityKind): WorkspaceRunActivityLease | undefined {
    if (this.active.has(root)) return undefined
    const token = Symbol(kind)
    this.active.set(root, { kind, token })
    let released = false
    return {
      kind,
      release: () => {
        if (released) return
        released = true
        const current = this.active.get(root)
        if (current?.token === token) this.active.delete(root)
      },
    }
  }

  /**
   * Observe the activity currently holding a Workspace lease.
   * @param root - canonical Workspace root.
   * @returns the active activity kind, when any.
   */
  activeKind(root: string): WorkspaceRunActivityKind | undefined {
    return this.active.get(root)?.kind
  }

  /**
   * Serialize one recovery pass behind earlier recovery passes for the same
   * Workspace. The task still acquires the shared lease itself, so a live run
   * is refused rather than queued behind.
   * @param root - canonical Workspace root.
   * @param task - recovery work to run.
   * @returns the task's result.
   */
  serialize<T>(root: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(root) ?? Promise.resolve()
    const next = previous.then(task, task)
    this.tails.set(root, next.then(() => undefined, () => undefined))
    return next
  }
}

/** Process-wide default used when operations are constructed without one. */
export const defaultWorkspaceRunActivity = new WorkspaceRunActivity()
