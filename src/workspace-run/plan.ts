/**
 * Planning helpers for one explicit run authorization.
 *
 * Responsibility: pure feature resolution, Task Packet plan/repair
 * validation and shaping, the explicit-invocation scan over the Session log,
 * the Context record helper and the small progress/value helpers shared by
 * the run domain. These functions take their inputs explicitly and never own
 * Host state.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { randomUUID } from 'node:crypto'
import { readdir, stat } from 'node:fs/promises'
import { isFeatureArchiveDirectoryName } from '../feature-archive.js'
import { join } from 'node:path'
import type { ContextOperations } from '../context-operations.js'
import type { ContextScopeEntry } from '../context-record.js'
import type { FinalReviewRecord } from '../final-review.js'
import { isWorkerReportEntry } from '../task-integration-operations.js'
import { partitionFinalisedTasks } from '../task-operations.js'
import type { TaskView } from '../task-operations.js'
import type { TaskPacketFactInput, TaskPacketInput } from '../task-packet-operations.js'
import { normalizeNumberKey } from '../task-tickets.js'
import type { WorkspaceRunProgress, WorkspaceRunProgressActivity } from '../workspace-run.js'
import { WorkspaceRunError } from './contracts.js'
import type {
  StopState,
  WorkspaceRunTaskPlan,
  WorkspaceRunTaskRepair,
  WorkspaceRunTaskResult,
} from './contracts.js'

/** Maximum detailed queue-progress lines kept on one run record. */
export const RUN_PROGRESS_ACTIVITY_LIMIT = 40

/** Fresh accumulated progress for a new run. */
export function emptyRunProgress(): WorkspaceRunProgress {
  return {
    dispatchedTaskIds: [],
    completedTaskIds: [],
    stoppedTaskIds: [],
    contextRecordIds: [],
    warnings: [],
    tasks: {},
    attempts: {},
    launched: [],
    closeoutRepos: [],
    pending: [],
    verificationTaskIds: [],
    closeoutVerifiedRepos: [],
    activity: [],
    wokenRequestIds: [],
    reviewWoken: false,
  }
}

/**
 * Append one detailed progress line to the run's bounded activity list.
 * Repeating the exact same line (for example the same heartbeat) is a no-op,
 * so a stalled request does not fill the list with copies.
 * @param progress - the persisted progress object to mutate.
 * @param entry - the line to append.
 * @returns true when the list changed.
 */
export function appendRunProgressActivity(
  progress: WorkspaceRunProgress,
  entry: WorkspaceRunProgressActivity,
): boolean {
  const activity = progress.activity ?? (progress.activity = [])
  const last = activity[activity.length - 1]
  if (last !== undefined && last.text === entry.text) return false
  activity.push(entry)
  if (activity.length > RUN_PROGRESS_ACTIVITY_LIMIT) {
    activity.splice(0, activity.length - RUN_PROGRESS_ACTIVITY_LIMIT)
  }
  return true
}

/** Copy a persisted progress object into a complete shape (tolerant of older records). */
export function normalizeRunProgress(raw: Partial<WorkspaceRunProgress> | undefined): WorkspaceRunProgress {
  return {
    dispatchedTaskIds: [...(raw?.dispatchedTaskIds ?? [])],
    completedTaskIds: [...(raw?.completedTaskIds ?? [])],
    stoppedTaskIds: [...(raw?.stoppedTaskIds ?? [])],
    contextRecordIds: [...(raw?.contextRecordIds ?? [])],
    warnings: [...(raw?.warnings ?? [])],
    tasks: { ...(raw?.tasks ?? {}) },
    attempts: { ...(raw?.attempts ?? {}) },
    launched: [...(raw?.launched ?? [])],
    closeoutRepos: [...(raw?.closeoutRepos ?? [])],
    pending: [...(raw?.pending ?? [])],
    verificationTaskIds: [...(raw?.verificationTaskIds ?? [])],
    closeoutVerifiedRepos: [...(raw?.closeoutVerifiedRepos ?? [])],
    activity: [...(raw?.activity ?? [])].slice(-RUN_PROGRESS_ACTIVITY_LIMIT),
    wokenRequestIds: [...(raw?.wokenRequestIds ?? [])],
    ...(raw?.reviewWoken === true ? { reviewWoken: true } : {}),
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Whether one Task carries the integration record every completed run requires. */
export function isIntegratedTask(task: TaskView): boolean {
  return task.executionEntries.some(entry => (
    entry.status === 'done' && entry.reference === `integration:${task.id}`
  ))
}

/**
 * The ready pending Tasks this run may dispatch now.
 *
 * A Task dispatched earlier in this run can be back on the ready frontier: a
 * human `answer` returns a needs-decision Task to `pending`, and the same run
 * must then be able to dispatch it again. Only a Task still occupied — its
 * Worker dispatch is in flight, or one of its queue requests is still pending
 * — is excluded, so a Task is never dispatched twice at once.
 * @param tasks - the current readiness Tasks.
 * @param occupied - whether a Task has an in-flight dispatch or a pending queue request.
 * @returns the dispatchable ready pending Tasks, in readiness order.
 */
export function dispatchablePendingTasks(
  tasks: readonly TaskView[],
  occupied: (taskId: string) => boolean,
): TaskView[] {
  return tasks.filter(task => (
    task.ready
    && task.execution === 'pending'
    && !occupied(task.id)
  ))
}

/**
 * The stop message when no ready Task remains.
 *
 * Draft tickets are excluded from the current Task set, so they are reported
 * separately from unfinished Tasks: the message names how many drafts exist
 * and the next step (`set_execution` pending) instead of calling them
 * "unfinished Tasks". A feature with no tickets at all keeps the old path (the
 * loop schedules the closeout instead of stopping), so this helper is only
 * called when there is an unfinished finalised Task or at least one draft.
 * @param tasks - the feature's current ticket views.
 * @returns the human-readable stop message.
 */
export function noReadyTasksStopMessage(tasks: readonly TaskView[]): string {
  const { finalised, drafts } = partitionFinalisedTasks(tasks)
  const unfinished = finalised.filter(task => task.execution !== 'done' && task.execution !== 'dropped')
  const lines: string[] = []
  if (unfinished.length > 0) {
    lines.push(
      `No ready Task remains, but unfinished Tasks exist: ${unfinished.map(task => `${task.id} (${task.execution})`).join(', ')}.`,
    )
  } else if (drafts.length > 0) {
    lines.push(
      'No ready Task remains and there is no finalised Task to review: '
        + `all ${drafts.length} remaining ticket(s) are still draft.`,
    )
  }
  if (drafts.length > 0) {
    lines.push(
      `There ${drafts.length === 1 ? 'is' : 'are'} ${drafts.length} draft (unfinalised) Task(s): `
        + `${drafts.map(task => `${task.id} (${task.execution})`).join(', ')}. `
        + 'A draft is outside the current Task set, so it neither blocks the overall review nor joins the ready frontier. '
        + 'Next step: after the human explicitly approves it, finalise each one with superagent_task action set_execution '
        + 'and state pending (draft -> pending); it then rejoins the ready frontier and the overall-review gate.',
    )
  }
  lines.push('The scene is preserved.')
  return lines.join(' ')
}

/**
 * The legacy stop reason for one person-stage Worker execution.
 *
 * These are the reasons a single-ticket run has always reported; the run loop
 * keeps them when such a Ticket is the only unfinished Task so that reporting
 * for the one-Ticket scenario does not change.
 * @param execution - the Ticket's execution state.
 * @returns `task-blocked` / `task-needs-decision` / `task-failed`, or undefined.
 */
export function personStageStopReason(
  execution: string | undefined,
): 'task-blocked' | 'task-needs-decision' | 'task-failed' | undefined {
  switch (execution) {
    case 'blocked': return 'task-blocked'
    case 'needs-decision': return 'task-needs-decision'
    case 'failed': return 'task-failed'
    default: return undefined
  }
}

/** One unfinished Task and the reason it cannot advance, in readable form. */
function describeUnfinishedTask(task: TaskView, byId: ReadonlyMap<string, TaskView>): string {
  const label = `${task.id} (${task.execution})`
  if (task.stage === 'person') {
    return task.waitsFor === 'answer'
      ? `${label} needs a person to answer`
      : `${label} needs a person (blocked)`
  }
  if (task.stage === 'waiting' && task.waitingOn !== undefined) {
    // A write-scope hold names the holder ticket and the conflicting file in
    // the Task reasons ("等 <ticket> 的 <file> 落地"); surface that readable
    // reason instead of the generic ticket wait.
    const scopeWait = task.reasons.find(reason => reason.startsWith('等 '))
    if (scopeWait !== undefined) return `${label} is waiting: ${scopeWait}`
    if (task.waitingOn.kind === 'ticket') {
      const blocker = byId.get(task.waitingOn.ref)
      return `${label} is waiting for ticket ${task.waitingOn.ref}`
        + `${blocker === undefined ? '' : ` (${blocker.execution})`}`
    }
    if (task.waitingOn.kind === 'feature') return `${label} is waiting for feature ${task.waitingOn.ref}`
    return `${label} is waiting for a free Worker slot`
  }
  return `${label} has no progressable next step`
}

/**
 * The stop state when no progressable work remains.
 *
 * A run no longer stops the moment one Ticket becomes `blocked`,
 * `needs-decision` or `failed`: non-dependent Tickets keep dispatching and only
 * the Tickets that depend on the stopped one wait. The loop reaches this helper
 * once nothing is in flight, no queue request is pending, and no ready Task is
 * left. When every unfinished finalised Task is then either `person` (needs a
 * person) or `waiting` (a self-healing condition), the run stops with the one
 * readable `no-progressable-work` reason and a message that names **every**
 * unfinished Ticket and its own reason — not just the first one that stopped.
 *
 * Single-ticket reporting is unchanged: when exactly one unfinished Task is
 * the Ticket this run settled as `blocked` / `needs-decision` / `failed`, the
 * legacy reason (`task-blocked`, `task-needs-decision`, `task-failed`) and the
 * settle message are kept. A feature with only drafts keeps the existing
 * `no-ready-tasks` path instead (this helper returns undefined for it).
 * @param input.tasks - the feature's current ticket views (finalised plus drafts).
 * @param input.results - this run's Task result summary, keyed by Task id.
 * @returns the stop state, or undefined when the run must not stop this way.
 */
export function noProgressableWorkStop(input: {
  tasks: readonly TaskView[]
  results: ReadonlyMap<string, WorkspaceRunTaskResult>
}): StopState | undefined {
  const { finalised, drafts } = partitionFinalisedTasks(input.tasks)
  const unfinished = finalised.filter(task => task.execution !== 'done' && task.execution !== 'dropped')
  if (unfinished.length === 0) return undefined
  if (!unfinished.every(task => task.stage === 'person' || task.stage === 'waiting')) return undefined

  if (unfinished.length === 1) {
    const only = unfinished[0]!
    const legacyReason = personStageStopReason(only.execution)
    const settled = input.results.get(only.id)
    if (legacyReason !== undefined && settled !== undefined && settled.execution === only.execution) {
      return { reason: legacyReason, taskId: only.id, message: settled.message }
    }
  }

  const byId = new Map(input.tasks.map(task => [task.id, task]))
  const reasons = unfinished.map(task => describeUnfinishedTask(task, byId))
  const person = unfinished.filter(task => task.stage === 'person').map(task => task.id)
  const lines = [
    'No progressable work remains: every unfinished Task is waiting for a person or for a condition '
      + `that clears on its own. ${reasons.join('; ')}.`,
  ]
  if (drafts.length > 0) {
    lines.push(
      `${drafts.length} draft (unfinalised) Task(s) are outside the current Task set: `
        + `${drafts.map(task => `${task.id} (${task.execution})`).join(', ')}.`,
    )
  }
  lines.push(
    person.length > 0
      ? `Next step: handle the person-stage Task(s) ${person.join(', ')}; a new run resumes from the ready frontier.`
      : 'Next step: the remaining wait clears on its own; a later run or wake resumes from the ready frontier.',
  )
  lines.push('The scene is preserved.')
  return { reason: 'no-progressable-work', message: lines.join(' ') }
}

export function sameTaskIdSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const leftSorted = [...left].sort()
  const rightSorted = [...right].sort()
  return leftSorted.every((value, index) => value === rightSorted[index])
}

/** Host-side result of the overall-review hard check at run completion. */
export type RunReviewGate =
  | { kind: 'pass' }
  | { kind: 'findings'; record: FinalReviewRecord }
  | { kind: 'missing' }

export function isEnoent(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
}

export function contentText(content: readonly unknown[]): string {
  const lines: string[] = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const candidate = block as { type?: unknown; text?: unknown }
    if (candidate.type === 'text' && typeof candidate.text === 'string') lines.push(candidate.text)
  }
  return lines.join('')
}

export async function featureDirectories(root: string): Promise<string[]> {
  let entries
  try {
    entries = await readdir(join(root, '.scratch'), { withFileTypes: true })
  } catch (error) {
    if (isEnoent(error)) return []
    throw error
  }
  const features: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    if (isFeatureArchiveDirectoryName(entry.name)) continue
    try {
      const info = await stat(join(root, '.scratch', entry.name, 'issues'))
      if (info.isDirectory()) features.push(entry.name)
    } catch (error) {
      if (!isEnoent(error)) throw error
    }
  }
  return features.sort((left, right) => left.localeCompare(right))
}

export async function resolveFeature(root: string, requested: string | undefined): Promise<string> {
  const features = await featureDirectories(root)
  if (typeof requested === 'string' && requested.trim() !== '') {
    const feature = requested.trim()
    if (!features.includes(feature)) {
      throw new WorkspaceRunError(
        'feature-not-found',
        `Feature ${JSON.stringify(feature)} has no issues directory under .scratch/. `
          + `Available features: ${features.length === 0 ? '(none)' : features.join(', ')}.`,
        { feature, available: features },
      )
    }
    return feature
  }
  if (features.length === 0) {
    throw new WorkspaceRunError(
      'feature-not-found',
      'No feature with an .scratch/<feature>/issues directory exists in this Workspace.',
      { available: [] },
    )
  }
  if (features.length > 1) {
    throw new WorkspaceRunError(
      'feature-required',
      `Multiple features exist (${features.join(', ')}); select exactly one feature to dispatch. `
        + 'The run never crosses features automatically.',
      { available: features },
    )
  }
  return features[0] as string
}

export function resolvePlanEntries(
  plans: readonly WorkspaceRunTaskPlan[],
  feature: string,
  tasks: readonly TaskView[],
): Map<string, WorkspaceRunTaskPlan> {
  if (!Array.isArray(plans)) {
    throw new WorkspaceRunError('invalid-plan', 'The run plan must be an array of Task Packet inputs.')
  }
  const resolved = new Map<string, WorkspaceRunTaskPlan>()
  for (const [index, entry] of plans.entries()) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new WorkspaceRunError('invalid-plan', `plan[${index}] must be a Task Packet input object.`)
    }
    const rawTask = typeof entry.task === 'string' ? entry.task.trim() : ''
    if (rawTask === '') {
      throw new WorkspaceRunError('invalid-plan', `plan[${index}].task must be a feature-qualified task id or ticket number.`)
    }
    let numberKey: string | undefined
    const qualified = /^([^/\s]+)\/(\d+)$/u.exec(rawTask)
    if (qualified !== null) {
      if (qualified[1] !== feature) {
        throw new WorkspaceRunError(
          'invalid-plan',
          `plan[${index}] names Task ${JSON.stringify(rawTask)} outside feature ${JSON.stringify(feature)}; one run handles one feature.`,
          { task: rawTask, feature },
        )
      }
      numberKey = normalizeNumberKey(qualified[2] ?? '')
    } else if (/^\d+$/u.test(rawTask)) {
      numberKey = normalizeNumberKey(rawTask)
    } else {
      throw new WorkspaceRunError(
        'invalid-plan',
        `plan[${index}].task ${JSON.stringify(rawTask)} must be <feature>/<NN> or <NN>.`,
        { task: rawTask },
      )
    }
    const matches = tasks.filter(task => normalizeNumberKey(task.number) === numberKey)
    if (matches.length === 0) {
      throw new WorkspaceRunError(
        'invalid-plan',
        `plan[${index}] names Task ${JSON.stringify(rawTask)}, which does not exist in feature ${JSON.stringify(feature)}.`,
        { task: rawTask, feature },
      )
    }
    if (matches.length > 1) {
      throw new WorkspaceRunError(
        'invalid-plan',
        `plan[${index}] names ambiguous Task number ${JSON.stringify(rawTask)} in feature ${JSON.stringify(feature)}.`,
        { task: rawTask, feature },
      )
    }
    const taskId = matches[0]!.id
    if (resolved.has(taskId)) {
      throw new WorkspaceRunError(
        'invalid-plan',
        `plan includes more than one Task Packet input for ${taskId}.`,
        { task: taskId },
      )
    }
    const repair = normalizeRepair((entry as { repair?: unknown }).repair, index)
    resolved.set(taskId, repair === undefined ? entry : { ...entry, repair })
  }
  return resolved
}

export function packetInput(
  agent: Agent,
  feature: string,
  taskId: string,
  plan: WorkspaceRunTaskPlan,
  signal: AbortSignal | undefined,
): TaskPacketInput {
  return {
    agent,
    feature,
    task: taskId,
    goal: plan.goal,
    acceptance: plan.acceptance,
    nonGoals: plan.nonGoals,
    ...(plan.readOnly === undefined ? {} : { readOnly: plan.readOnly }),
    repos: plan.repos,
    ...(plan.facts === undefined ? {} : { facts: plan.facts }),
    permissions: plan.permissions,
    ...(signal === undefined ? {} : { signal }),
  }
}

export function slugForId(value: string): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '')
  return slug.slice(0, 20) === '' ? 'x' : slug.slice(0, 20)
}

export function uniqueContextId(feature: string, taskId: string): string {
  const number = taskId.split('/').pop() ?? 'task'
  const random = randomUUID().replaceAll('-', '').slice(0, 8)
  return `run-${slugForId(feature)}-${slugForId(number)}-${Date.now().toString(36)}-${random}`
}

export function workerReportCount(task: TaskView): number {
  return task.executionEntries.filter(entry => isWorkerReportEntry(entry)).length
}

export function normalizeRepair(raw: unknown, planIndex: number): WorkspaceRunTaskRepair | undefined {
  if (raw === undefined) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new WorkspaceRunError('invalid-plan', `plan[${planIndex}].repair must be an object when provided.`)
  }
  const record = raw as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (key !== 'facts' && key !== 'reEnsureWorktrees') {
      throw new WorkspaceRunError(
        'invalid-plan',
        `plan[${planIndex}].repair cannot change ${JSON.stringify(key)}. A bounded repair may only add confirmed Context facts or re-ensure the Task worktrees already assigned by the plan; changing scope, acceptance, permissions, repositories, or write boundaries requires new authorization.`,
      )
    }
  }
  let facts: TaskPacketFactInput[] | undefined
  if (record.facts !== undefined) {
    if (!Array.isArray(record.facts)) {
      throw new WorkspaceRunError('invalid-plan', `plan[${planIndex}].repair.facts must be an array of confirmed Context record references.`)
    }
    facts = record.facts.map((entry, factIndex) => {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new WorkspaceRunError('invalid-plan', `plan[${planIndex}].repair.facts[${factIndex}] must reference an existing confirmed Context record id.`)
      }
      const fact = entry as Record<string, unknown>
      for (const key of Object.keys(fact)) {
        if (key !== 'id' && key !== 'excerpt') {
          throw new WorkspaceRunError(
            'invalid-plan',
            `plan[${planIndex}].repair.facts[${factIndex}] may only carry id and excerpt; it cannot add or rewrite Context record content.`,
          )
        }
      }
      if (typeof fact.id !== 'string' || fact.id.trim() === '') {
        throw new WorkspaceRunError('invalid-plan', `plan[${planIndex}].repair.facts[${factIndex}].id must be a non-empty Context record id.`)
      }
      if (fact.excerpt !== undefined && typeof fact.excerpt !== 'string') {
        throw new WorkspaceRunError('invalid-plan', `plan[${planIndex}].repair.facts[${factIndex}].excerpt must be a string when provided.`)
      }
      return {
        id: fact.id.trim(),
        ...(typeof fact.excerpt === 'string' ? { excerpt: fact.excerpt } : {}),
      }
    })
  }
  let reEnsureWorktrees: boolean | undefined
  if (record.reEnsureWorktrees !== undefined) {
    if (typeof record.reEnsureWorktrees !== 'boolean') {
      throw new WorkspaceRunError('invalid-plan', `plan[${planIndex}].repair.reEnsureWorktrees must be a boolean when provided.`)
    }
    reEnsureWorktrees = record.reEnsureWorktrees
  }
  return {
    ...(facts === undefined ? {} : { facts }),
    ...(reEnsureWorktrees === undefined ? {} : { reEnsureWorktrees }),
  }
}

export function repairHasEffect(plan: WorkspaceRunTaskPlan): boolean {
  const repair = plan.repair
  if (repair === undefined) return false
  if (repair.reEnsureWorktrees === true) return true
  const existing = new Set((plan.facts ?? []).map(fact => fact.id))
  return (repair.facts ?? []).some(fact => !existing.has(fact.id))
}

export function applyRepair(plan: WorkspaceRunTaskPlan): WorkspaceRunTaskPlan {
  const repair = plan.repair
  if (repair === undefined) return plan
  const facts: TaskPacketFactInput[] = [...(plan.facts ?? [])]
  const seen = new Set(facts.map(fact => fact.id))
  for (const fact of repair.facts ?? []) {
    if (seen.has(fact.id)) continue
    seen.add(fact.id)
    facts.push(fact.excerpt === undefined ? { id: fact.id } : { id: fact.id, excerpt: fact.excerpt })
  }
  const { repair: _repair, ...base } = plan
  return {
    ...base,
    ...(facts.length === 0 ? {} : { facts }),
  }
}

export async function recordContext(
context: ContextOperations,
  agent: Agent,
  feature: string,
  taskId: string,
  ticketFile: string | undefined,
  repoScope: readonly string[],
  statement: string,
  openQuestions: readonly string[],
  links: readonly string[],
  warnings: string[],
): Promise<string | undefined> {
  const scope: ContextScopeEntry[] = [
    ...repoScope.map(repo => ({ kind: 'repo' as const, value: repo })),
    ...(ticketFile === undefined ? [] : [{ kind: 'doc' as const, value: ticketFile }]),
  ]
  if (scope.length === 0) {
    scope.push({ kind: 'doc', value: `.scratch/${feature}/issues` })
  }
  const id = uniqueContextId(feature, taskId)
  try {
    await context.append({
      agent,
      record: {
        id,
        date: new Date().toISOString().slice(0, 10),
        author: 'workspace-run',
        origin: 'agent-inferred',
        status: 'pending',
        scope,
        statement,
        ...(openQuestions.length === 0 ? {} : { openQuestions: [...openQuestions] }),
        ...(links.length === 0 ? {} : { links: [...links] }),
      },
    })
    return id
  } catch (error) {
    warnings.push(`Context record for ${taskId} could not be appended: ${errorText(error)}`)
    return undefined
  }
}


/** Optional-signal spread used by every Workspace/Task call in this domain. */
export function signalOption(signal: AbortSignal | undefined): { signal?: AbortSignal } {
  return signal === undefined ? {} : { signal }
}
