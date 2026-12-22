/**
 * Host-side readers for the shared schedulability verdict.
 *
 * `feature-schedulability.ts` is the pure decision (reason + next step) and
 * the one set of copy; this module feeds it from the real filesystem and the
 * existing ticket readers so every Host surface (automatic sweep, controller
 * status, delegate refusal) and the read-only feature-state projection derive
 * the verdict the same way. It never writes anything and never changes the
 * admission rules: `spec.md` plus a run entry is still what makes a feature
 * startable.
 *
 * The ticket dependency graph is projected here from the same `TaskView`
 * blockers the readiness frontier already resolved. Nothing is cached: every
 * call rebuilds the edges from the current ticket views, so a ticket edited or
 * moved to `done` is reflected by the very next verdict.
 */

import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isFeatureArchived } from './feature-archive.js'
import { EXECUTION_STATES } from './task-tickets.js'
import { featureRunIntent } from './task-operations.js'
import type { TaskView } from './task-operations.js'
import { classifyFeatureSchedulability } from './feature-schedulability.js'
import type {
  FeatureSchedulability,
  FeatureSchedulabilityTicket,
  FeatureSchedulabilityTicketDefect,
  FeatureSchedulabilityUnresolvedBlocker,
} from './feature-schedulability.js'

function isNotFound(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
}

/** Whether `.scratch/<feature>/spec.md` is a regular file. */
export async function featureSpecExists(root: string, feature: string): Promise<boolean> {
  try {
    return (await stat(join(root, '.scratch', feature, 'spec.md'))).isFile()
  } catch (error) {
    if (isNotFound(error)) return false
    throw error
  }
}

/** How many ticket markdown files `.scratch/<feature>/issues/` holds. */
export async function countFeatureTicketFiles(root: string, feature: string): Promise<number> {
  let entries
  try {
    entries = await readdir(join(root, '.scratch', feature, 'issues'), { withFileTypes: true })
  } catch (error) {
    if (isNotFound(error)) return 0
    throw error
  }
  return entries.filter(entry => entry.isFile() && entry.name.endsWith('.md')).length
}

/**
 * The compliance defects of one ticket, from the fields the parser owns.
 * A done ticket is never reported: it is off the frontier for a good reason,
 * and its old fields cannot block this run.
 * @param task - one Task view.
 * @returns the defects that keep this ticket off the ready frontier.
 */
function ticketDefects(task: TaskView): FeatureSchedulabilityTicketDefect[] {
  if (task.execution === 'done') return []
  const defects: FeatureSchedulabilityTicketDefect[] = []
  const executionValid = (EXECUTION_STATES as readonly string[]).includes(task.execution)
  if (!executionValid) {
    // The invalid value is the whole cause: do not also report the generic
    // `ineligible` defect, whose reason only repeats it.
    defects.push('invalid-execution')
  } else if (task.eligibility === 'ineligible') {
    defects.push('ineligible')
  }
  if (task.docsDomain === undefined || task.docsDomain.length === 0) {
    defects.push('missing-docs-domain')
  }
  return defects
}

/**
 * The declared dependency edges of one ticket: every blocker that resolved to
 * a ticket of this feature. The classifier prunes the `done` tickets from the
 * live graph; keeping the declared edges here is what lets it still name an
 * all-`done` cycle as a stale declaration instead of losing it silently.
 * @param task - one Task view.
 * @returns the resolved blocker ids, in declared order.
 */
function declaredBlockedBy(task: TaskView): string[] {
  const edges: string[] = []
  for (const blocker of task.blockers ?? []) {
    if (!blocker.resolved || blocker.taskId === undefined) continue
    edges.push(blocker.taskId)
  }
  return edges
}

/**
 * The unresolved / ambiguous blockers of one ticket, kept exactly as the Task
 * view reports them so the raw `Blocked by` segment stays readable.
 * @param task - one Task view.
 * @returns the unresolved blockers of an unfinished ticket.
 */
function unresolvedBlockers(task: TaskView): FeatureSchedulabilityUnresolvedBlocker[] {
  if (task.execution === 'done') return []
  return (task.unresolvedBlockers ?? []).map(blocker => ({ raw: blocker.raw, reason: blocker.reason }))
}

/**
 * Project Task views onto the classifier's per-ticket input.
 * @param tasks - the feature's ticket views.
 * @returns one entry per ticket, with its named defects and dependency edges.
 */
export function schedulabilityTickets(tasks: readonly TaskView[]): FeatureSchedulabilityTicket[] {
  return tasks.map((task) => {
    const done = task.execution === 'done'
    const defects = ticketDefects(task)
    const blockedBy = declaredBlockedBy(task)
    const unresolved = unresolvedBlockers(task)
    return {
      id: task.id,
      ready: task.ready,
      done,
      ...(blockedBy.length === 0 ? {} : { blockedBy: [...blockedBy] }),
      ...(unresolved.length === 0 ? {} : { unresolvedBlockers: unresolved }),
      ...(defects.length === 0 ? {} : { defects }),
      ...((task.reasons ?? []).length === 0 ? {} : { detail: (task.reasons ?? []).join('; ') }),
    }
  })
}

/** Input for the pure projection of already-read ticket views. */
export interface SchedulabilityFromTasksInput {
  feature: string
  hasSpec: boolean
  archived?: boolean
  /** Whether a run record currently holds the feature. */
  runActive?: boolean
  /** The feature's ticket views, already read. */
  tasks: readonly TaskView[]
  /** Ticket file count when it differs from `tasks.length` (an injected reader). */
  ticketCount?: number
  /**
   * The run-entry answer when the caller already computed it; defaults to the
   * shared `featureRunIntent` over the same ticket views.
   */
  needsRun?: boolean
}

/**
 * Classify an already-read feature without touching the filesystem.
 *
 * The feature-state projection calls this with its own ticket views, so the
 * panel's verdict and the controller's verdict come from exactly this code.
 * @param input - the feature facts and its ticket views.
 * @returns the schedulability verdict.
 */
export function schedulabilityFromTasks(input: SchedulabilityFromTasksInput): FeatureSchedulability {
  const ready = input.tasks.filter(task => task.ready).map(task => task.id)
  const needsRun = input.needsRun ?? featureRunIntent({ ready, tasks: [...input.tasks] }).needsRun
  return classifyFeatureSchedulability({
    feature: input.feature,
    hasSpec: input.hasSpec,
    ...(input.archived === undefined ? {} : { archived: input.archived }),
    ...(input.runActive === undefined ? {} : { runActive: input.runActive }),
    needsRun,
    ticketCount: input.ticketCount ?? input.tasks.length,
    tickets: schedulabilityTickets(input.tasks),
  })
}

/** Input for reading one feature's verdict from the filesystem. */
export interface ReadFeatureSchedulabilityInput {
  /** Canonical Workspace root. */
  workspace: string
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** The spec answer when the caller already probed it. */
  hasSpec?: boolean
  /** Ticket views when the caller already read them. */
  tasks?: readonly TaskView[]
  /** Ticket file count when the caller already read it. */
  ticketCount?: number
  /** Run-entry answer when the caller already computed it. */
  needsRun?: boolean
  /** Whether a run record currently holds the feature. */
  runActive?: boolean
  /** Archived marker when the caller already read it; defaults to the real probe. */
  archived?: boolean
}

/**
 * Read one feature's schedulability verdict.
 *
 * Only the facts the existing admission paths already use are read: the
 * `spec.md` file, the ticket files / views, the archive marker and the run
 * record status. Nothing is written, no ticket is changed and no run starts.
 * @param input - the feature to classify plus the facts the caller already has.
 * @returns the verdict with one reason and one next step.
 */
export async function readFeatureSchedulability(
  input: ReadFeatureSchedulabilityInput,
): Promise<FeatureSchedulability> {
  const hasSpec = input.hasSpec ?? await featureSpecExists(input.workspace, input.feature)
  const archived = input.archived ?? await isFeatureArchived(input.workspace, input.feature)
  const tasks = input.tasks
  const ticketCount = input.ticketCount
    ?? (tasks !== undefined && tasks.length > 0
      ? tasks.length
      : await countFeatureTicketFiles(input.workspace, input.feature))
  const ready = tasks === undefined ? [] : tasks.filter(task => task.ready).map(task => task.id)
  const needsRun = input.needsRun
    ?? (tasks === undefined ? false : featureRunIntent({ ready, tasks: [...tasks] }).needsRun)
  return classifyFeatureSchedulability({
    feature: input.feature,
    hasSpec,
    archived,
    ...(input.runActive === undefined ? {} : { runActive: input.runActive }),
    needsRun,
    ticketCount,
    ...(tasks === undefined ? {} : { tickets: schedulabilityTickets(tasks) }),
  })
}
