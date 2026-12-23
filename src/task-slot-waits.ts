/**
 * Worker-slot waiting derived from a live run's real capacity facts.
 *
 * A `waitingOn: { kind: 'slot', ref: '' }` is never guessed: it is only
 * produced from the run record a live run loop persisted — its resolved
 * `maxConcurrent`, the tickets it marked `running`, the worktree requests
 * still holding a concurrency slot, and the Host-wide `waitReason` — while a
 * live run control for that Workspace feature exists in this process.
 *
 * The wait is derived on every read and clears on the next read once a slot
 * is free. Nothing here writes a ticket.
 */

import type { TaskView } from './task-operations.js'
import type { WorkspaceRunRecord } from './workspace-run.js'
import { deriveTaskStage, deriveWaitingOn } from './task-stage.js'

/** The capacity facts one live run record contributes to a Task read. */
export interface RunSlotCapacityFacts {
  /** Persisted run status; only a live `running` / `waiting-integration` run counts. */
  status: string
  /** Worker slots this run may use, as resolved when the run started. */
  maxConcurrent: number
  /** Tickets of this feature a Worker currently holds (`execution === 'running'`). */
  activeWorkers: number
  /** Pending worktree queue requests; each already holds one concurrency slot. */
  pendingWorktreeRequests: number
  /** Whether the run record names a dispatch queued behind the Host-wide Worker cap. */
  globalSlotWait: boolean
}

/**
 * Build the capacity facts of one run record and the feature's current Task views.
 * @param record - the persisted run record of the feature.
 * @param tasks - the feature's current Task views.
 * @returns the facts the saturation check reads.
 */
export function runSlotCapacityFacts(
  record: Pick<WorkspaceRunRecord, 'status' | 'maxConcurrent' | 'progress' | 'waitReason'>,
  tasks: readonly Pick<TaskView, 'execution'>[],
): RunSlotCapacityFacts {
  return {
    status: record.status,
    maxConcurrent: record.maxConcurrent,
    activeWorkers: tasks.filter(task => task.execution === 'running').length,
    pendingWorktreeRequests: (record.progress?.pending ?? [])
      .filter(op => op.purpose === 'worktree')
      .length,
    globalSlotWait: record.waitReason !== undefined,
  }
}

/**
 * Whether the run has no Worker slot left for another ready ticket.
 *
 * A settled or completed run never holds a slot. A live run is saturated when
 * the slots it already occupies (running Workers plus pending worktree
 * requests) reach its resolved `maxConcurrent`, or when a dispatch is queued
 * behind the Host-wide Worker cap recorded in `waitReason`.
 * @param facts - the run's capacity facts.
 * @returns true only when a ready pending ticket would genuinely wait for a slot.
 */
export function runSlotsSaturated(facts: RunSlotCapacityFacts): boolean {
  if (facts.status !== 'running' && facts.status !== 'waiting-integration') return false
  const limit = Math.max(0, facts.maxConcurrent)
  const occupied = Math.max(0, facts.activeWorkers) + Math.max(0, facts.pendingWorktreeRequests)
  if (occupied >= limit) return true
  return facts.globalSlotWait === true
}

/**
 * Rewrite the ready pending tickets of a saturated run as waiting on a slot.
 *
 * Only a `ready` pending ticket is rewritten: a draft, a running Worker, a
 * `review` ticket, a person-stage ticket and a ticket already waiting on a
 * ticket or a feature keep their own derived stage. The returned views are
 * new objects; the input is never mutated.
 * @param tasks - the Task views built for the same read.
 * @returns the views with slot-waiting tickets marked `stage: waiting`.
 */
export function markSlotWaiting(tasks: readonly TaskView[]): TaskView[] {
  let changed = false
  const next = tasks.map(task => {
    if (task.execution !== 'pending' || task.ready !== true) return task
    const waitingOn = deriveWaitingOn({ ready: true, slotAvailable: false })
    if (waitingOn === undefined) return task
    const stage = deriveTaskStage({ execution: task.execution, waitingOn })
    if (stage.stage !== 'waiting') return task
    changed = true
    return {
      ...task,
      eligibility: 'waiting' as const,
      ready: false,
      stage: stage.stage,
      waitingOn: stage.waitingOn,
    }
  })
  return changed ? next : [...tasks]
}
