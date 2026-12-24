/**
 * Plugin-owned run state and handoff records for the Host run loop.
 *
 * The run record lives in this plugin's own DSH data directory, never in the
 * Workspace documents. It records which explicit human invocation was consumed
 * and a small feature-level summary so a later Host/plugin lifecycle (T15) can
 * recover without starting a second run. Active Worker/Session references stay
 * authoritative on the Task tickets (`Execution: running`, `Worker: <id>`);
 * this record never replaces or invents a Worker identity.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import type { WorkspaceRunTaskPlan } from './workspace-run-operations.js'

/**
 * Lifecycle status of the persisted run record.
 *
 * `waiting-integration` and `waiting-review` are suspended states: no Worker
 * is in flight. In `waiting-integration` the only remaining work is one or
 * more requests in the per-Workspace serial integration queue. In
 * `waiting-review` every Task is done and integrated but the feature has no
 * current `pass` overall review, so the Host refuses to call the run complete
 * and prompts the orchestrator to perform the review. The grant is still
 * `started`; it is revoked only at a real terminal state: `completed`,
 * `needs-decision` (a review recorded findings) or `stopped`.
 */
export type WorkspaceRunStatus =
  | 'running'
  | 'waiting-integration'
  | 'waiting-review'
  | 'stopped'
  | 'needs-decision'
  | 'completed'

/** What the run loop should do with one finished integration queue request. */
export type WorkspaceRunQueuePurpose = 'worktree' | 'integrate' | 'verify' | 'closeout'

/** One integration queue request the suspended run is waiting for. */
export interface WorkspaceRunPendingRequest {
  /** Queue request id; also the idempotency handle for the wait. */
  requestId: string
  purpose: WorkspaceRunQueuePurpose
  taskId: string
  /** `worktree` only: this request re-dispatches after the one bounded repair. */
  retry?: boolean
  /** `verify` / `closeout` only: the repository slots and closeout flag submitted. */
  repos?: string[]
  closeout?: boolean
  /** `worktree` retry only: the Worker outcome that preceded the retry. */
  retryResult?: {
    execution: string
    outcome: string
    worker?: string
    reportStatus?: string
  }
}

/** One Task's accumulated result, persisted across suspensions. */
export interface WorkspaceRunProgressTaskResult {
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

/** One repository waiting for its closeout verification request. */
export interface WorkspaceRunCloseoutRepo {
  repo: string
  requirementPath: string
  taskId: string
}

/**
 * One detailed, human-readable progress line recorded while the run waits on
 * the integration queue.
 *
 * These entries are deliberately NOT model context: they live in the run
 * record only, never in a Session event, message or prompt, so a run that
 * reports its own progress cannot feed its own context.
 */
export interface WorkspaceRunProgressActivity {
  /** RFC 3339 time the line was recorded. */
  at: string
  /** Queue request the line belongs to. */
  requestId: string
  /** Queue stage the line describes (`preparing` / `merging` / `verifying` / `cleanup` / `done`). */
  phase: string
  /**
   * Human-readable diagnostic line, for example
   * `[queue] integrate demo/01 → verifying (pnpm check)`. This stays the
   * durable record; the Client localizes the structured fields below and
   * never renders this text.
   */
  text: string
  /** Queue request kind the line describes (`worktree` / `integrate` / `verify` / `closeout`). */
  kind?: string
  /** Task the queue request works on. */
  task?: string
  /** Short detail of the stage, for example the verification command. */
  detail?: string
  /** Last output line recorded while a verification request ran. */
  output?: string
  /** 1-based queue position while the request waited in its lane. */
  position?: number
  /** Number of requests ahead in the lane while the request was queued. */
  ahead?: number
}

/**
 * Accumulated run-loop progress persisted with the run record.
 *
 * Keeping the summary and the pending queue requests durable is what makes a
 * suspended `waiting-integration` run resumable: a later `superagent_run`
 * start with the same grant reads this state instead of starting over.
 */
export interface WorkspaceRunProgress {
  dispatchedTaskIds: string[]
  completedTaskIds: string[]
  stoppedTaskIds: string[]
  contextRecordIds: string[]
  warnings: string[]
  tasks: Record<string, WorkspaceRunProgressTaskResult>
  attempts: Record<string, number>
  launched: string[]
  closeoutRepos: WorkspaceRunCloseoutRepo[]
  pending: WorkspaceRunPendingRequest[]
  /** Tasks for which this run already submitted its verification re-run. */
  verificationTaskIds: string[]
  /** Repository slots whose closeout verification request was already applied. */
  closeoutVerifiedRepos: string[]
  /**
   * Detailed queue progress lines, oldest first and bounded. Visible to a
   * person reading the run record; never enters model context.
   */
  activity?: WorkspaceRunProgressActivity[]
  /** Queue request ids for which a Host wake message was already sent. */
  wokenRequestIds: string[]
  /** True once the Host prompted the orchestrator to perform the overall review. */
  reviewWoken?: boolean
}

/** How one Task's execution ended inside the most recent run. */
export interface WorkspaceRunTaskState {
  taskId: string
  /** Number of Worker dispatches started by this run for the Task. */
  attempts: number
  lastOutcome?: string
  lastWorker?: string
  execution?: string
}

/**
 * Trace of a stale terminal run failure that a recorded overall-review `pass`
 * converged to `completed`.
 *
 * The pass proves every current ticket is done and integrated, so a run that
 * stopped earlier (on a post-integration verification or on preparing a
 * Worker) or that an earlier findings review left in `needs-decision` is
 * history, not an open item. The old stop fields move here instead of being
 * erased: the Task ticket's `## Executions` keeps the failure too, and a reader
 * of the run record can still see what happened and why the record is now
 * terminal.
 */
export interface WorkspaceRunConvergence {
  /** What converged the record; a recorded review pass is the only cause today. */
  by: 'review-pass'
  /** RFC 3339 time the pass converged the record. */
  convergedAt: string
  /** Cycle of the recorded overall review that converged it. */
  reviewCycle: number
  /** Review file that recorded the pass, relative to the Workspace root. */
  reviewFile: string
  /** Status the record had before convergence. */
  previousStatus: 'stopped' | 'needs-decision'
  previousStopReason?: string
  previousStopTaskId?: string
  previousStoppedAt?: string
  previousStopMessage?: string
  /** Human-readable convergence reason, naming the covering pass. */
  reason: string
}

/** Latest run summary for one Workspace feature. */
export interface WorkspaceRunRecord {
  workspace: string
  feature: string
  planningSessionId: string
  /**
   * Session that owns the run loop: the orchestrator Session for a delegated
   * run, otherwise the Domain Lead that started it. Absent only in legacy
   * records written before ownership was recorded.
   */
  owner?: string
  /** Run grant that authorized this run; absent only in legacy records. */
  grantId?: string
  status: WorkspaceRunStatus
  startedAt: string
  updatedAt: string
  /** RFC 3339 time of the latest heartbeat written by the live run loop. */
  heartbeatAt?: string
  /** Monotonic count of heartbeats recorded for this run. */
  heartbeatCount?: number
  stoppedAt?: string
  stopReason?: string
  stopTaskId?: string
  stopMessage?: string
  /**
   * Readable reason while one or more dispatches of this run are queued
   * behind the Host-wide `worker.globalMaxConcurrent` cap. Cleared when the
   * affected Workers get a slot.
   */
  waitReason?: string
  maxConcurrent: number
  tasks: Record<string, WorkspaceRunTaskState>
  /** Task Packet plan fixed when the run started; kept so a suspended run can resume. */
  plan?: WorkspaceRunTaskPlan[]
  /** Accumulated loop summary and pending integration requests across suspensions. */
  progress?: WorkspaceRunProgress
  /**
   * Set only when a recorded overall-review pass converged a stale failure to
   * `completed`. `stopReason` / `stopMessage` are cleared then, so the record
   * no longer derives a `need_you` row or a closeout Unresolved entry; the
   * historical failure is preserved here.
   */
  convergence?: WorkspaceRunConvergence
}

/**
 * Consumed explicit-invocation event sequence for one Domain Lead. Grant
 * issuance (never run start) advances this counter; a new grant therefore
 * always needs a new human invocation.
 */
export interface WorkspaceRunSessionState {
  consumedInvocationSeq: number
}

/**
 * Durable per-feature activity lease.
 *
 * The run and recovery paths share one exclusive lease per Workspace root plus
 * feature. Its validity comes from the holder's activity in the Host plus
 * heartbeat freshness, never from the process-local map alone: a lease whose
 * holder is gone, or whose heartbeat has fallen behind the configured timeout,
 * is stale and may be reclaimed with an explicit reason. Legacy `{root}` lease
 * records written before feature-level leasing are still read.
 */
export interface WorkspaceRunLeaseRecord {
  /** Unique id of this acquisition; a reclaimed lease gets a new one. */
  id: string
  /** Which orchestration activity holds the lease. */
  kind: 'run' | 'recovery'
  /** Session id of the holder: the run owner or the recovering Domain Lead. */
  holder: string
  acquiredAt: string
  heartbeatAt: string
  heartbeatCount: number
}

/** Entire plugin-owned run state file. */
export interface WorkspaceRunState {
  version: 1
  sessions: Record<string, WorkspaceRunSessionState>
  runs: Record<string, WorkspaceRunRecord>
  /**
   * Durable activity leases keyed by canonical Workspace root plus feature
   * (`workspaceRunLeaseKey(root, feature)`). A legacy Workspace-root key is
   * still read as the old Workspace-level lease.
   */
  leases: Record<string, WorkspaceRunLeaseRecord>
}

/** Absolute path of this plugin's run state file. */
export function workspaceRunStatePath(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'runs.json')
}

/** Stable key for one Workspace feature's run state. */
export function workspaceRunStateKey(workspace: string, feature: string): string {
  return `${workspace}\u0000${feature}`
}

function emptyState(): WorkspaceRunState {
  return { version: 1, sessions: {}, runs: {}, leases: {} }
}

/**
 * Serialized, atomic read-modify-write access to the plugin's run state file.
 */
export class WorkspaceRunStore {
  private tail = Promise.resolve()

  /** Read the state without creating the file. */
  async read(): Promise<WorkspaceRunState> {
    let raw
    try {
      raw = await readFile(workspaceRunStatePath(), 'utf8')
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return emptyState()
      }
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(raw) as Partial<WorkspaceRunState> | null
    } catch {
      throw new Error(`superagent-workbench: run state at ${workspaceRunStatePath()} is not valid JSON`)
    }
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== 1
      || parsed.sessions === null || typeof parsed.sessions !== 'object'
      || parsed.runs === null || typeof parsed.runs !== 'object'
      || (parsed.leases !== undefined
        && (parsed.leases === null || typeof parsed.leases !== 'object' || Array.isArray(parsed.leases)))) {
      throw new Error(`superagent-workbench: run state at ${workspaceRunStatePath()} has an unsupported shape`)
    }
    return {
      version: 1,
      sessions: { ...parsed.sessions } as Record<string, WorkspaceRunSessionState>,
      runs: { ...parsed.runs } as Record<string, WorkspaceRunRecord>,
      leases: { ...(parsed.leases ?? {}) } as Record<string, WorkspaceRunLeaseRecord>,
    }
  }

  /**
   * Run one state mutation exclusively and persist it when the callback settles.
   * A callback that throws leaves the file unchanged.
   * @param mutate - receives the loaded state and returns the operation result.
   * @returns the callback's result.
   */
  run<T>(mutate: (state: WorkspaceRunState) => Promise<T>): Promise<T> {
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
  private async write(state: WorkspaceRunState) {
    const target = workspaceRunStatePath()
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
}
