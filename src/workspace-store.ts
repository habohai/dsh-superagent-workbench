/**
 * Plugin-owned Workspace records: planning-Session bindings and initialization
 * eligibility. The file lives under this plugin's own DSH data directory and
 * never reads the old `dsh-feature-workbench` data.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import type { InitRange } from './init-contract.js'

/** How a Workspace first entered the plugin's records. */
export type WorkspaceOrigin = 'created' | 'imported' | 'discovered'

/** Plugin-owned initialization prompt and selection state for one Workspace. */
export interface WorkspaceInitState {
  /** Whether the initialization prompt has ever been shown. */
  promptShown: boolean
  /** ISO timestamp of the first time the prompt was shown. */
  promptShownAt?: string
  /** Most recently selected initialization range. */
  lastRange?: InitRange
  /** ISO timestamp of the most recent range selection. */
  lastSelectedAt?: string
  /** Requirement source for the latest range 2 selection, when provided. */
  requirementSource?: string
}

/** One Workspace known to this plugin. */
export interface WorkspaceRecord {
  /** Canonical Workspace root path. */
  root: string
  /** Display title. */
  title: string
  /** Whether automatic initialization prompting is allowed for this Workspace. */
  initEligible: boolean
  /** How the Workspace entered the plugin's records. */
  origin: WorkspaceOrigin
  /** The one planning Session bound to this Workspace, when any. */
  planningSessionId?: string
  /** Initialization prompt lifecycle and latest selection state. */
  init?: WorkspaceInitState
  /** ISO timestamp of the first record. */
  createdAt: string
  /** ISO timestamp of the last change. */
  updatedAt: string
}

/** Entire plugin-owned state file. */
export interface WorkspaceState {
  version: 1
  /** Records keyed by canonical Workspace root. */
  workspaces: Record<string, WorkspaceRecord>
}

/** Absolute path of this plugin's state file. */
export function workspaceStatePath() {
  return dshPath('data', 'dsh-superagent-workbench', 'workspaces.json')
}

function emptyState(): WorkspaceState {
  return { version: 1, workspaces: {} }
}

/**
 * Serialized, atomic read-modify-write access to the plugin's state file.
 */
export class WorkspaceStore {
  private tail = Promise.resolve()

  /** Read the state without creating the file. */
  async read(): Promise<WorkspaceState> {
    let raw
    try {
      raw = await readFile(workspaceStatePath(), 'utf8')
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return emptyState()
      }
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(raw) as Partial<WorkspaceState> | null
    } catch {
      throw new Error(`superagent-workbench: plugin state at ${workspaceStatePath()} is not valid JSON`)
    }
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== 1
      || parsed.workspaces === null || typeof parsed.workspaces !== 'object') {
      throw new Error(`superagent-workbench: plugin state at ${workspaceStatePath()} has an unsupported shape`)
    }
    return {
      version: 1,
      workspaces: { ...parsed.workspaces } as Record<string, WorkspaceRecord>,
    }
  }

  /**
   * Run one state mutation exclusively and persist it when the callback settles.
   * A callback that throws leaves the file unchanged.
   * @param mutate - receives the loaded state and returns the operation result.
   * @returns the callback's result.
   */
  run<T>(mutate: (state: WorkspaceState) => Promise<T>): Promise<T> {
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
  private async write(state: WorkspaceState) {
    const target = workspaceStatePath()
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
}
