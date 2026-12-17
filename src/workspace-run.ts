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
  /** Run grant that authorized this run; absent only in legacy records. */
  grantId?: string
  status: 'running' | 'stopped' | 'completed'
  startedAt: string
  updatedAt: string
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

/** Entire plugin-owned run state file. */
export interface WorkspaceRunState {
  version: 1
  sessions: Record<string, WorkspaceRunSessionState>
  runs: Record<string, WorkspaceRunRecord>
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
  return { version: 1, sessions: {}, runs: {} }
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
      || parsed.runs === null || typeof parsed.runs !== 'object') {
      throw new Error(`superagent-workbench: run state at ${workspaceRunStatePath()} has an unsupported shape`)
    }
    return {
      version: 1,
      sessions: { ...parsed.sessions } as Record<string, WorkspaceRunSessionState>,
      runs: { ...parsed.runs } as Record<string, WorkspaceRunRecord>,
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
