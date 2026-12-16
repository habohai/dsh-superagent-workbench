/**
 * Plugin-owned final review state and handoff records.
 *
 * The durable review result lives in the Workspace review file required by the
 * Workspace review convention (`.scratch/<feature>/reviews/<agent>.md` before a
 * PR exists, or `docs/pr/<n>/review-<agent>.md` once one does). This small
 * plugin state records which review cycle was recorded for a feature so a
 * repeated call is idempotent and a newly added Task is never reported as
 * already reviewed. It never replaces the review file or the Task tickets.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'

/** Verdict of one recorded overall review cycle. */
export type FinalReviewVerdict = 'pass' | 'findings'

/** How the reviewer performed the overall review. */
export type FinalReviewerKind = 'main-controller' | 'auxiliary-read-only'

/** Latest recorded overall review cycle for one Workspace feature. */
export interface FinalReviewRecord {
  workspace: string
  feature: string
  reviewer: string
  reviewerKind: FinalReviewerKind
  verdict: FinalReviewVerdict
  summary: string
  findings: string[]
  findingTaskIds: string[]
  reviewedTaskIds: string[]
  cycle: number
  recordedAt: string
  /** Review file path relative to the Workspace root, using `/` separators. */
  file: string
  /** Last completed Task whose `## Executions` carries the review reference. */
  referenceTaskId: string
  referenceExecution?: number
  /** Input fingerprint for idempotent re-entry of this review request. */
  requestFingerprint: string
  reviewerSessionId?: string
  pr?: string
}

/** Entire plugin-owned review state file. */
export interface FinalReviewState {
  version: 1
  reviews: Record<string, FinalReviewRecord>
}

/** Absolute path of this plugin's final review state file. */
export function finalReviewStatePath(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'reviews.json')
}

/** Stable key for one Workspace feature's review state. */
export function finalReviewStateKey(workspace: string, feature: string): string {
  return `${workspace}\u0000${feature}`
}

function emptyState(): FinalReviewState {
  return { version: 1, reviews: {} }
}

/**
 * Serialized, atomic read-modify-write access to the plugin's review state.
 */
export class FinalReviewStore {
  private tail = Promise.resolve()

  /** Read the state without creating the file. */
  async read(): Promise<FinalReviewState> {
    let raw
    try {
      raw = await readFile(finalReviewStatePath(), 'utf8')
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return emptyState()
      }
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(raw) as Partial<FinalReviewState> | null
    } catch {
      throw new Error(`superagent-workbench: review state at ${finalReviewStatePath()} is not valid JSON`)
    }
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== 1
      || parsed.reviews === null || typeof parsed.reviews !== 'object') {
      throw new Error(`superagent-workbench: review state at ${finalReviewStatePath()} has an unsupported shape`)
    }
    return {
      version: 1,
      reviews: { ...parsed.reviews } as Record<string, FinalReviewRecord>,
    }
  }

  /**
   * Run one state mutation exclusively and persist it when the callback settles.
   * A callback that throws leaves the file unchanged.
   * @param mutate - receives the loaded state and returns the operation result.
   * @returns the callback's result.
   */
  run<T>(mutate: (state: FinalReviewState) => Promise<T>): Promise<T> {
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
  private async write(state: FinalReviewState) {
    const target = finalReviewStatePath()
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
}
