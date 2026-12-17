/**
 * Plugin-owned run state and handoff records for `/workspace-run`.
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

/** How one Task's execution ended inside the most recent run. */
export interface WorkspaceRunTaskState {
  taskId: string
  /** Number of Worker dispatches started by this run for the Task. */
  attempts: number
  lastOutcome?: string
  lastWorker?: string
  execution?: string
}

/** Latest run summary for one Workspace feature. */
export interface WorkspaceRunRecord {
  workspace: string
  feature: string
  mainSessionId: string
  /**
   * Session that owns the run loop: the orchestrator Session for a delegated
   * run, otherwise the main Session that started it. Absent only in legacy
   * records written before ownership was recorded.
   */
  owner?: string
  /** Run grant that authorized this run; absent only in legacy records. */
  grantId?: string
  status: 'running' | 'stopped' | 'completed'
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
  maxConcurrent: number
  tasks: Record<string, WorkspaceRunTaskState>
}

/**
 * Consumed explicit-invocation event sequence for one main Session. Grant
 * issuance (never run start) advances this counter; a new grant therefore
 * always needs a new human invocation.
 */
export interface WorkspaceRunSessionState {
  consumedInvocationSeq: number
}

/**
 * Durable per-Workspace activity lease.
 *
 * The run and recovery paths share one exclusive lease per Workspace root.
 * Its validity comes from the holder's activity in the Host plus heartbeat
 * freshness, never from the process-local map alone: a lease whose holder is
 * gone, or whose heartbeat has fallen behind the configured timeout, is stale
 * and may be reclaimed with an explicit reason.
 */
export interface WorkspaceRunLeaseRecord {
  /** Unique id of this acquisition; a reclaimed lease gets a new one. */
  id: string
  /** Which orchestration activity holds the lease. */
  kind: 'run' | 'recovery'
  /** Session id of the holder: the run owner or the recovering main Session. */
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
  /** Durable activity leases keyed by canonical Workspace root. */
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
