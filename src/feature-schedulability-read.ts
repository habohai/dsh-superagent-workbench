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
 * It also derives the same-Workspace feature dependency status from the
 * `**Depends on:**` line of `spec.md`: the provider's finalised tickets, its
 * overall review record and its archive marker decide whether the dependency
 * is satisfied, and the same read-only rule runs on every call (no cache, no
 * write), so a fixed spec recovers on the next verdict.
 * The ticket dependency graph is projected here from the same `TaskView`
 * list, so both graphs are rebuilt from current files on every read.
 */

import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isFeatureArchiveDirectoryName, isFeatureArchived } from './feature-archive.js'
import { EXECUTION_STATES, measureTextSize, normalizeNumberKey, parseTicketContent } from './task-tickets.js'
import { featureRunIntent } from './task-operations.js'
import type { TaskView } from './task-operations.js'
import { FinalReviewStore, finalReviewStateKey } from './final-review.js'
import type { FinalReviewRecord, FinalReviewState } from './final-review.js'
import { WorkspaceRunStore, workspaceRunStateKey } from './workspace-run.js'
import type { WorkspaceRunRecord, WorkspaceRunState } from './workspace-run.js'
import {
  buildFeatureDependencyGraph,
  classifyFeatureSchedulability,
  featureDependencyStatus,
  parseFeatureDependsOn,
} from './feature-schedulability.js'
import type {
  FeatureDependencyProviderFacts,
  FeatureDependencySpec,
  FeatureDependencyStatus,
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

/* ------------------------------------------------------------------------- *
 * Same-Workspace feature dependencies (`**Depends on:**` in spec.md)
 * ------------------------------------------------------------------------- */

/** One ticket execution fact a dependency provider contributes. */
export interface FeatureDependencyTicketFact {
  /** Task id `<feature>/<number>`, as the ticket file spells the number. */
  id: string
  /** The ticket's `**Execution:**` value; a missing line is `draft`. */
  execution: string
}

/** The review facts the dependency satisfaction rule reads. */
export interface FeatureDependencyReviewFacts {
  /** The recorded overall-review verdict (`pass` / `findings`). */
  verdict: string
  /** The ticket ids that review covered. */
  reviewedTaskIds: readonly string[]
}

/**
 * Injectable readers for the same-Workspace dependency graph.
 *
 * Every one defaults to the real filesystem / plugin store, so a production
 * caller passes nothing; tests inject the provider ticket, review and run facts
 * they want instead of writing plugin data files. The readers stay read-only:
 * deriving a dependency never writes a spec, a ticket or a record.
 */
export interface FeatureDependencyReaders {
  /** Whole `spec.md` content, or undefined when the feature has none. */
  readSpec?: (workspace: string, feature: string) => Promise<string | undefined>
  /** Feature directory names under `.scratch/`, sorted. */
  listFeatures?: (workspace: string) => Promise<readonly string[]>
  /** Every ticket of one feature with its execution state. */
  readTicketExecutions?: (workspace: string, feature: string) => Promise<readonly FeatureDependencyTicketFact[]>
  /** The recorded overall review of one feature, when any. */
  readReview?: (workspace: string, feature: string) => Promise<FeatureDependencyReviewFacts | undefined>
  /** The feature's run record status, when any. */
  readRunStatus?: (workspace: string, feature: string) => Promise<string | undefined>
  /** Whether the feature carries the explicit archive marker. */
  isArchived?: (workspace: string, feature: string) => Promise<boolean>
}

/** Input for reading one feature's derived dependency status. */
export interface ReadFeatureDependencyStateInput extends FeatureDependencyReaders {
  /** Canonical Workspace root. */
  workspace: string
  /** The dependent feature. */
  feature: string
  /** Already-listed feature names of this Workspace. */
  features?: readonly string[]
  signal?: AbortSignal
}

/** Whole spec content of one feature, or undefined when there is no spec file. */
export async function readFeatureSpecContent(
  workspace: string,
  feature: string,
): Promise<string | undefined> {
  try {
    return await readFile(join(workspace, '.scratch', feature, 'spec.md'), 'utf8')
  } catch (error) {
    if (isNotFound(error)) return undefined
    throw error
  }
}

/* ------------------------------------------------------------------------- *
 * Documentation size budget (`spec.md` at most 200 lines and 8 KiB)
 * ------------------------------------------------------------------------- */

/** The spec line budget: at most 200 lines. */
export const SPEC_LINE_BUDGET = 200

/** The spec byte budget: at most 8 KiB (8192 UTF-8 bytes). */
export const SPEC_BYTE_BUDGET = 8 * 1024

/**
 * One spec's measured size plus its budget verdict.
 *
 * `lines` and `bytes` are always present, so a caller can report the current
 * size even when it is within budget. `overLineBudget` / `overByteBudget` use
 * a strictly greater-than comparison (exactly 200 lines and exactly 8192
 * bytes are fine), and each dimension reports its own excess. The budget is a
 * hygiene flag only: it is never fed into the schedulability verdict.
 */
export interface SpecBudget {
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** Measured line count of `spec.md`. */
  lines: number
  /** Measured UTF-8 byte length of `spec.md`. */
  bytes: number
  /** True when either dimension is over budget. */
  overBudget: boolean
  /** True when `lines > SPEC_LINE_BUDGET`. */
  overLineBudget: boolean
  /** True when `bytes > SPEC_BYTE_BUDGET`. */
  overByteBudget: boolean
  /** Lines above the budget; 0 while within budget. */
  lineExcess: number
  /** UTF-8 bytes above the budget; 0 while within budget. */
  byteExcess: number
}

/**
 * Measure one spec against the line and byte budgets.
 *
 * Pure and cheap: it reads only the content it is given (one line split plus
 * one byte count), never a second file or a cache.
 * @param feature - the feature the spec belongs to.
 * @param content - whole `spec.md` content.
 * @returns the measured counts and each dimension's excess.
 */
export function measureSpecBudget(feature: string, content: string): SpecBudget {
  const { lines, bytes } = measureTextSize(content)
  const overLineBudget = lines > SPEC_LINE_BUDGET
  const overByteBudget = bytes > SPEC_BYTE_BUDGET
  return {
    feature,
    lines,
    bytes,
    overBudget: overLineBudget || overByteBudget,
    overLineBudget,
    overByteBudget,
    lineExcess: overLineBudget ? lines - SPEC_LINE_BUDGET : 0,
    byteExcess: overByteBudget ? bytes - SPEC_BYTE_BUDGET : 0,
  }
}

/**
 * Read one feature's spec budget from the same `spec.md` reader the
 * schedulability path uses.
 *
 * The measurement rides along with the read: no timer, no whole-repository
 * scan and no cache file. A feature without `spec.md` has no budget to report.
 * An over-budget spec is still schedulable; the flag only names the excess.
 * @param workspace - canonical Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @param readSpec - whole-spec reader; defaults to the real filesystem.
 * @returns the measured budget, or undefined when the feature has no spec.
 */
export async function readFeatureSpecBudget(
  workspace: string,
  feature: string,
  readSpec: (workspace: string, feature: string) => Promise<string | undefined> = readFeatureSpecContent,
): Promise<SpecBudget | undefined> {
  const content = await readSpec(workspace, feature)
  return content === undefined ? undefined : measureSpecBudget(feature, content)
}

/** Feature directory names under `.scratch/`, sorted, dot directories excluded. */
async function listWorkspaceFeatureNames(workspace: string): Promise<readonly string[]> {
  let entries
  try {
    entries = await readdir(join(workspace, '.scratch'), { withFileTypes: true })
  } catch (error) {
    if (isNotFound(error)) return []
    throw error
  }
  return entries
    .filter(entry => entry.isDirectory()
      && !entry.name.startsWith('.')
      && !isFeatureArchiveDirectoryName(entry.name))
    .map(entry => entry.name)
    .sort((left, right) => left.localeCompare(right))
}

/** Every ticket of one feature with its execution state, from the ticket files. */
async function readFeatureTicketExecutions(
  workspace: string,
  feature: string,
): Promise<readonly FeatureDependencyTicketFact[]> {
  let entries
  try {
    entries = await readdir(join(workspace, '.scratch', feature, 'issues'), { withFileTypes: true })
  } catch (error) {
    if (isNotFound(error)) return []
    throw error
  }
  const files = entries
    .filter(entry => entry.isFile() && /^\d+-.+\.md$/u.test(entry.name))
    .map(entry => entry.name)
    .sort((left, right) => left.localeCompare(right))
  const facts: FeatureDependencyTicketFact[] = []
  for (const fileName of files) {
    const match = /^(\d+)-.+\.md$/u.exec(fileName)
    if (match === null) continue
    let content
    try {
      content = await readFile(join(workspace, '.scratch', feature, 'issues', fileName), 'utf8')
    } catch (error) {
      if (isNotFound(error)) continue
      throw error
    }
    facts.push({
      id: `${feature}/${match[1] ?? ''}`,
      execution: parseTicketContent(content, fileName).execution ?? 'draft',
    })
  }
  return facts
}

/**
 * Build the default readers: one lazy store read per call, never a write.
 * @returns the filesystem / plugin-store readers.
 */
function defaultDependencyReaders(): Required<FeatureDependencyReaders> {
  const reviews = new FinalReviewStore()
  const runs = new WorkspaceRunStore()
  let reviewState: Promise<FinalReviewState> | undefined
  let runState: Promise<WorkspaceRunState> | undefined
  return {
    readSpec: readFeatureSpecContent,
    listFeatures: listWorkspaceFeatureNames,
    readTicketExecutions: readFeatureTicketExecutions,
    async readReview(workspace, feature) {
      reviewState ??= reviews.read()
      const state = await reviewState
      const record = state.reviews[finalReviewStateKey(workspace, feature)]
        ?? Object.values(state.reviews).find(candidate => (
          candidate.workspace === workspace && candidate.feature === feature
        ))
      return record === undefined
        ? undefined
        : { verdict: record.verdict, reviewedTaskIds: record.reviewedTaskIds }
    },
    async readRunStatus(workspace, feature) {
      runState ??= runs.read()
      const state = await runState
      const record: WorkspaceRunRecord | undefined = state.runs[workspaceRunStateKey(workspace, feature)]
        ?? Object.values(state.runs).find(candidate => (
          candidate.workspace === workspace && candidate.feature === feature
        ))
      return record?.status
    },
    isArchived: isFeatureArchived,
  }
}

function normalizeTicketNumber(id: string): string {
  const number = id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id
  return normalizeNumberKey(number)
}

function ticketIsDone(
  tickets: readonly FeatureDependencyTicketFact[],
  id: string,
): boolean {
  const key = normalizeTicketNumber(id)
  return tickets.some(ticket => (
    ticket.execution === 'done'
    && (ticket.id === id || normalizeTicketNumber(ticket.id) === key)
  ))
}

function providerFacts(
  feature: string,
  tickets: readonly FeatureDependencyTicketFact[],
  review: FeatureDependencyReviewFacts | undefined,
  runStatus: string | undefined,
  archived: boolean,
): FeatureDependencyProviderFacts {
  const finalised = tickets.filter(ticket => ticket.execution !== 'draft')
  const done = finalised.filter(ticket => ticket.execution === 'done').length
  // The pass review is the one-way lock: it must cover at least one ticket and
  // every ticket it covered must still be done. A ticket added afterwards is
  // simply not in that set, so the dependency stays satisfied.
  const reviewed = review !== undefined
    && review.verdict === 'pass'
    && review.reviewedTaskIds.length > 0
    && review.reviewedTaskIds.every(id => ticketIsDone(tickets, id))
  return {
    feature,
    ...(archived ? { archived: true } : {}),
    done,
    total: finalised.length,
    ...(reviewed ? { reviewed: true } : {}),
    ...(runStatus === 'completed' ? { finished: true } : {}),
  }
}

/**
 * Derive one feature's same-Workspace dependency status.
 *
 * Reads the feature's `spec.md`, then every other feature's spec so the same
 * one-pass graph can find cycles and unresolved references. Only a feature
 * that actually declares `**Depends on:**` costs anything more: a
 * dependency-free feature returns undefined after one spec read, keeping every
 * existing schedulability verdict byte-identical. Provider progress is read
 * from the same files / stores the scheduler already uses; nothing is written.
 * @param input - the dependent feature, an optional feature list and readers.
 * @returns the dependency status, or undefined when none is declared.
 */
export async function readFeatureDependencyState(
  input: ReadFeatureDependencyStateInput,
): Promise<FeatureDependencyStatus | undefined> {
  input.signal?.throwIfAborted()
  const defaults = defaultDependencyReaders()
  const readers: Required<FeatureDependencyReaders> = {
    readSpec: input.readSpec ?? defaults.readSpec,
    listFeatures: input.listFeatures ?? defaults.listFeatures,
    readTicketExecutions: input.readTicketExecutions ?? defaults.readTicketExecutions,
    readReview: input.readReview ?? defaults.readReview,
    readRunStatus: input.readRunStatus ?? defaults.readRunStatus,
    isArchived: input.isArchived ?? defaults.isArchived,
  }
  const spec = await readers.readSpec(input.workspace, input.feature)
  if (spec === undefined) return undefined
  const parsed = parseFeatureDependsOn(spec)
  if (parsed.dependsOn.length === 0 && parsed.problems.length === 0) return undefined
  const features = input.features === undefined
    ? [...await readers.listFeatures(input.workspace)]
    : [...input.features]
  if (!features.includes(input.feature)) features.push(input.feature)
  features.sort((left, right) => left.localeCompare(right))
  const specs: FeatureDependencySpec[] = []
  for (const name of features) {
    if (name === input.feature) {
      specs.push({ feature: name, spec })
      continue
    }
    let content: string | undefined
    try {
      content = await readers.readSpec(input.workspace, name)
    } catch {
      // An unreadable sibling spec must not fail this feature's verdict: treat
      // it as a feature with no declarations, so it is still a known node.
      content = undefined
    }
    specs.push({ feature: name, spec: content ?? '' })
  }
  const graph = buildFeatureDependencyGraph(specs)
  const declared = graph.dependsOn[input.feature] ?? []
  const provisional = featureDependencyStatus({ feature: input.feature, graph })
  if (provisional === undefined) return undefined
  if (provisional.state !== 'satisfied' && provisional.state !== 'waiting') return provisional
  const providers: FeatureDependencyProviderFacts[] = []
  for (const provider of declared) {
    input.signal?.throwIfAborted()
    let archived = false
    let tickets: readonly FeatureDependencyTicketFact[] = []
    let review: FeatureDependencyReviewFacts | undefined
    let runStatus: string | undefined
    try {
      archived = await readers.isArchived(input.workspace, provider)
      tickets = await readers.readTicketExecutions(input.workspace, provider)
      review = await readers.readReview(input.workspace, provider)
      runStatus = await readers.readRunStatus(input.workspace, provider)
    } catch {
      // An unreadable provider is unfinished, never silently satisfied.
      archived = false
      tickets = []
      review = undefined
      runStatus = undefined
    }
    providers.push(providerFacts(provider, tickets, review, runStatus, archived))
  }
  return featureDependencyStatus({ feature: input.feature, graph, providers })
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
  /** Precomputed same-Workspace dependency status; omitted means none declared. */
  dependency?: FeatureDependencyStatus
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
    ...(input.dependency === undefined ? {} : { dependency: input.dependency }),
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
  /** Already-listed feature names of this Workspace, for the dependency graph. */
  features?: readonly string[]
  /** Precomputed dependency status; when given, no spec read happens for it. */
  dependency?: FeatureDependencyStatus
  /** Readers for the dependency read; defaults to the real filesystem / stores. */
  dependencyReaders?: FeatureDependencyReaders
  /** Skip the dependency read entirely (a caller with no Workspace feature graph). */
  withoutDependencies?: boolean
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
  const dependency = input.dependency ?? (input.withoutDependencies === true
    ? undefined
    : await readFeatureDependencyState({
        workspace: input.workspace,
        feature: input.feature,
        ...(input.features === undefined ? {} : { features: input.features }),
        ...(input.dependencyReaders ?? {}),
      }))
  return classifyFeatureSchedulability({
    feature: input.feature,
    hasSpec,
    archived,
    ...(input.runActive === undefined ? {} : { runActive: input.runActive }),
    needsRun,
    ticketCount,
    ...(tasks === undefined ? {} : { tickets: schedulabilityTickets(tasks) }),
    ...(dependency === undefined ? {} : { dependency }),
  })
}
