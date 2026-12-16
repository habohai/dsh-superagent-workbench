/**
 * Task ticket operations for the bound main Session.
 *
 * Reads `.scratch/<feature>/issues/*.md`, derives the execution/readiness
 * view, and mutates only the plugin-owned execution fields and the
 * `## Executions` section. Ticket access is serialized per Workspace and
 * written atomically; the Workspace main-Session binding is always resolved
 * through T02's Workspace operations, never reimplemented here.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { WorkspaceOperations } from './workspace-operations.js'
import {
  EXECUTION_STATES,
  REPORT_STATUSES,
  appendExecutionReport,
  normalizeNumberKey,
  parseTicketContent,
  writeExecutionState,
} from './task-tickets.js'
import type { ExecutionEntry, ExecutionState, ParsedTicket, ReportStatus } from './task-tickets.js'

/** Stable failure codes for Task operations. */
export type TaskOperationErrorCode =
  | 'invalid-request'
  | 'invalid-feature'
  | 'invalid-task-id'
  | 'task-not-found'
  | 'task-id-ambiguous'
  | 'feature-not-found'
  | 'invalid-execution-state'
  | 'invalid-transition'
  | 'invalid-worker'
  | 'invalid-report'
  | 'workspace-changed'

/** Typed Task operation failure. */
export class TaskOperationError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable reason.
   * @param details - optional structured facts.
   */
  constructor(
    readonly code: TaskOperationErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'TaskOperationError'
  }
}

/** One resolved or unresolved `Blocked by` reference. */
export interface TaskBlockerView {
  raw: string
  resolved: boolean
  taskId?: string
  title?: string
  execution?: string
  reason?: string
}

/** One unresolved blocker as reported to callers. */
export interface TaskUnresolvedBlocker {
  raw: string
  reason: string
}

/** Readiness classification for one Task. */
export type TaskEligibility = 'ready' | 'waiting' | 'ineligible' | 'not-pending'

/** One Task as the model-facing tool sees it. */
export interface TaskView {
  id: string
  feature: string
  number: string
  title: string
  file: string
  triageStatus?: string
  execution: string
  worker: string
  reportsSummary: string
  blockedBy: string
  blockers: TaskBlockerView[]
  unresolvedBlockers: TaskUnresolvedBlocker[]
  executionEntries: ExecutionEntry[]
  eligibility: TaskEligibility
  ready: boolean
  reasons: string[]
  errors: string[]
}

/** Input common to read operations. */
export interface TaskQueryInput {
  agent: Agent
  feature: string
  signal?: AbortSignal
}

/** Result of listing a feature's Tasks. */
export interface TaskListResult {
  workspace: string
  feature: string
  tasks: TaskView[]
}

/** Result of reading the ready frontier. */
export interface TaskReadinessResult extends TaskListResult {
  ready: string[]
  ineligible: string[]
}

/** Input for reading one Task's execution state. */
export interface TaskReadInput extends TaskQueryInput {
  task: string
}

/** Result of reading one Task. */
export interface TaskReadResult {
  workspace: string
  feature: string
  task: TaskView
}

/** Input for changing one Task's execution state. */
export interface TaskSetExecutionInput extends TaskQueryInput {
  task: string
  state: ExecutionState
  worker?: string
}

/** Input for appending a report summary/reference entry. */
export interface TaskAppendReportInput extends TaskQueryInput {
  task: string
  status: ReportStatus
  worker?: string
  summary?: string
  reference?: string
  artifacts?: string[]
  verification?: string[]
  unresolved?: string[]
  continuation?: string
}

/** Result of one Task mutation. */
export interface TaskMutationResult {
  workspace: string
  feature: string
  task: TaskView
  changed: boolean
  execution?: number
}

/** Operations exposed through the task tool and reusable by later tickets. */
export interface TaskOperations {
  list(input: TaskQueryInput): Promise<TaskListResult>
  readiness(input: TaskQueryInput): Promise<TaskReadinessResult>
  read(input: TaskReadInput): Promise<TaskReadResult>
  setExecution(input: TaskSetExecutionInput): Promise<TaskMutationResult>
  appendReport(input: TaskAppendReportInput): Promise<TaskMutationResult>
}

interface LoadedTicket {
  fileName: string
  number: string
  numberKey: string
  filePath: string
  content: string
  parsed: ParsedTicket
}

const validStates: readonly string[] = EXECUTION_STATES
const validReportStatuses: readonly string[] = REPORT_STATUSES

function normalizeFeature(input: string): string {
  const feature = typeof input === 'string' ? input.trim() : ''
  if (feature === ''
    || feature === '.'
    || feature === '..'
    || feature.startsWith('.')
    || feature.includes('/')
    || feature.includes('\\')
    || feature.includes('\0')) {
    throw new TaskOperationError(
      'invalid-feature',
      `Invalid feature name ${JSON.stringify(input)}. Use the directory name under .scratch/.`,
    )
  }
  return feature
}

function isNoneValue(value: string): boolean {
  const text = value.trim()
  if (text === '') return true
  if (/^(?:none|n\/a)(?:\s*\([^)]*\))?[.。]?$/iu.test(text)) return true
  if (/^无(?:现有)?(?:$|\s)/u.test(text)) return true
  return /^[—–-]+$/u.test(text)
}

interface BlockerCandidate {
  id: string
  numberKey: string
  title: string
  heading?: string
  execution: string
}

function blockerCandidates(tickets: LoadedTicket[], feature: string): BlockerCandidate[] {
  return tickets.map(ticket => ({
    id: `${feature}/${ticket.number}`,
    numberKey: ticket.numberKey,
    title: ticket.parsed.title,
    ...(ticket.parsed.heading === undefined ? {} : { heading: ticket.parsed.heading }),
    execution: ticket.parsed.execution ?? 'pending',
  }))
}

function normalizeTitleText(value: string): string {
  return value.trim().replace(/\s+/gu, ' ').toLocaleLowerCase()
}

function resolvedBlocker(raw: string, candidate: BlockerCandidate): TaskBlockerView {
  return {
    raw,
    resolved: true,
    taskId: candidate.id,
    title: candidate.title,
    execution: candidate.execution,
  }
}

function unresolvedBlocker(raw: string, reason: string): TaskBlockerView {
  return { raw, resolved: false, reason }
}

function resolveBlockerToken(
  token: string,
  feature: string,
  candidates: BlockerCandidate[],
): TaskBlockerView | undefined {
  const raw = token.trim()
  if (raw === '' || isNoneValue(raw)) return undefined

  const qualified = /^([^/\s]+)\/(\d+)(?=$|\s|[:：])/u.exec(raw)
  if (qualified !== null) {
    const referencedFeature = qualified[1] ?? ''
    const number = qualified[2] ?? ''
    if (referencedFeature !== feature) {
      return unresolvedBlocker(
        raw,
        `references task id in another feature ${JSON.stringify(referencedFeature)}`,
      )
    }
    const matches = candidates.filter(candidate => candidate.numberKey === normalizeNumberKey(number))
    if (matches.length === 1) return resolvedBlocker(raw, matches[0]!)
    if (matches.length > 1) {
      return unresolvedBlocker(
        raw,
        `ticket ${number} is ambiguous in feature ${feature}: ${matches.map(match => match.id).join(', ')}`,
      )
    }
    return unresolvedBlocker(raw, `ticket ${number} was not found in feature ${feature}`)
  }

  const numeric = /^#?(\d+)(?=$|\s|[:：.])/u.exec(raw)
  const numericMatches = numeric === null
    ? []
    : candidates.filter(candidate => candidate.numberKey === normalizeNumberKey(numeric[1] ?? ''))
  if (numericMatches.length === 1) return resolvedBlocker(raw, numericMatches[0]!)
  if (numericMatches.length > 1) {
    return unresolvedBlocker(
      raw,
      `ticket ${numeric?.[1] ?? raw} is ambiguous in feature ${feature}: `
        + numericMatches.map(match => match.id).join(', '),
    )
  }

  const normalized = normalizeTitleText(raw)
  const titleMatches = candidates.filter(candidate => (
    normalizeTitleText(candidate.title) === normalized
    || (candidate.heading !== undefined && normalizeTitleText(candidate.heading) === normalized)
  ))
  if (titleMatches.length === 1) return resolvedBlocker(raw, titleMatches[0]!)
  if (titleMatches.length > 1) {
    return unresolvedBlocker(
      raw,
      `title matches multiple tickets: ${titleMatches.map(match => match.id).join(', ')}`,
    )
  }

  if (numeric !== null) {
    return unresolvedBlocker(
      raw,
      `ticket ${numeric[1] ?? raw} was not found in feature ${feature} and no unique title matches`,
    )
  }
  return unresolvedBlocker(raw, `no task number, qualified id, or unique title matches ${JSON.stringify(raw)}`)
}

function resolveBlockedBy(
  blockedBy: string,
  feature: string,
  candidates: BlockerCandidate[],
): TaskBlockerView[] {
  const whole = blockedBy.trim()
  if (isNoneValue(whole)) return []
  const cleanSegment = (segment: string): string => segment
    .trim()
    .replace(/^[-*]\s+/u, '')
    .replace(/^[`"']+|[`"']+$/gu, '')
  const resolveSegment = (segment: string): TaskBlockerView[] => {
    const resolution = resolveBlockerToken(segment, feature, candidates)
    if (resolution === undefined) return []
    if (!resolution.resolved && segment.includes('、')) {
      const parts = segment.split('、').map(cleanSegment).filter(part => part !== '')
      if (parts.length > 1) {
        const partResolutions = parts.map(part => resolveBlockerToken(part, feature, candidates))
        if (partResolutions.every(part => part?.resolved === true)) {
          return partResolutions as TaskBlockerView[]
        }
      }
    }
    return [resolution]
  }
  const wholeResolution = resolveBlockerToken(cleanSegment(whole), feature, candidates)
  if (wholeResolution?.resolved === true) return [wholeResolution]
  const segments = whole
    .split(/[\n,，;；]+/u)
    .map(cleanSegment)
    .filter(segment => segment !== '')
  if (segments.length === 0) return wholeResolution === undefined ? [] : [wholeResolution]
  if (segments.length === 1) return resolveSegment(segments[0] ?? '')
  const resolutions: TaskBlockerView[] = []
  for (const segment of segments) {
    resolutions.push(...resolveSegment(segment))
  }
  return resolutions
}

function buildTaskView(
  ticket: LoadedTicket,
  allTickets: LoadedTicket[],
  feature: string,
): TaskView {
  const execution = ticket.parsed.execution ?? 'pending'
  const executionValid = validStates.includes(execution)
  const worker = ticket.parsed.worker ?? 'none'
  const reportsSummary = ticket.parsed.reports ?? 'none'
  const blockers = resolveBlockedBy(
    ticket.parsed.blockedBy,
    feature,
    blockerCandidates(allTickets, feature),
  )
  const unresolvedBlockers = blockers
    .filter(blocker => !blocker.resolved)
    .map(blocker => ({ raw: blocker.raw, reason: blocker.reason ?? 'unresolved blocker' }))
  const errors: string[] = []
  if (!executionValid) {
    errors.push(`invalid execution state ${JSON.stringify(execution)}`)
  }
  if (execution === 'running' && (worker === 'none' || worker === '')) {
    errors.push('running task has no active Worker')
  }
  if (executionValid && execution !== 'running' && worker !== 'none' && worker !== '') {
    errors.push(`Worker must be none unless execution is running (found ${JSON.stringify(worker)})`)
  }
  const reasons: string[] = []
  let eligibility: TaskEligibility
  let ready = false
  if (errors.length > 0 || unresolvedBlockers.length > 0) {
    eligibility = 'ineligible'
    reasons.push(...errors)
    for (const blocker of unresolvedBlockers) {
      reasons.push(`unresolved blocker ${JSON.stringify(blocker.raw)}: ${blocker.reason}`)
    }
  } else if (execution !== 'pending') {
    eligibility = 'not-pending'
    reasons.push(`execution is ${execution}`)
  } else {
    const notDone = blockers.filter(blocker => blocker.resolved && blocker.execution !== 'done')
    if (notDone.length > 0) {
      eligibility = 'waiting'
      for (const blocker of notDone) {
        reasons.push(`blocked by ${blocker.taskId ?? blocker.raw} (${blocker.execution ?? 'unknown'})`)
      }
    } else {
      eligibility = 'ready'
      ready = true
    }
  }
  return {
    id: `${feature}/${ticket.number}`,
    feature,
    number: ticket.number,
    title: ticket.parsed.title,
    file: `.scratch/${feature}/issues/${ticket.fileName}`,
    ...(ticket.parsed.triageStatus === undefined ? {} : { triageStatus: ticket.parsed.triageStatus }),
    execution,
    worker,
    reportsSummary,
    blockedBy: ticket.parsed.blockedBy,
    blockers,
    unresolvedBlockers,
    executionEntries: ticket.parsed.executionEntries,
    eligibility,
    ready,
    reasons,
    errors,
  }
}

async function loadTickets(root: string, feature: string): Promise<LoadedTicket[]> {
  const issuesDirectory = join(root, '.scratch', feature, 'issues')
  let entries
  try {
    entries = await readdir(issuesDirectory, { withFileTypes: true })
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      throw new TaskOperationError(
        'feature-not-found',
        `Feature ${JSON.stringify(feature)} has no issues directory at ${issuesDirectory}.`,
      )
    }
    throw error
  }
  const files = entries
    .filter(entry => entry.isFile() && /^\d+-.+\.md$/u.test(entry.name))
    .map(entry => entry.name)
    .sort((left, right) => {
      const leftNumber = normalizeNumberKey(/^(\d+)-/u.exec(left)?.[1] ?? '')
      const rightNumber = normalizeNumberKey(/^(\d+)-/u.exec(right)?.[1] ?? '')
      const numeric = Number(leftNumber) - Number(rightNumber)
      if (numeric !== 0) return numeric
      if (leftNumber !== rightNumber) return leftNumber.localeCompare(rightNumber)
      return left.localeCompare(right)
    })
  const tickets: LoadedTicket[] = []
  for (const fileName of files) {
    const match = /^(\d+)-.+\.md$/u.exec(fileName)
    if (match === null) continue
    const number = match[1] ?? ''
    const filePath = join(issuesDirectory, fileName)
    const content = await readFile(filePath, 'utf8')
    tickets.push({
      fileName,
      number,
      numberKey: normalizeNumberKey(number),
      filePath,
      content,
      parsed: parseTicketContent(content, fileName),
    })
  }
  return tickets
}

function resolveTicket(tickets: LoadedTicket[], feature: string, taskInput: string): LoadedTicket {
  const raw = typeof taskInput === 'string' ? taskInput.trim() : ''
  if (raw === '') {
    throw new TaskOperationError('invalid-task-id', 'Task id is required, for example <feature>/<NN>.')
  }
  let numberKey: string
  const qualified = /^([^/\s]+)\/(\d+)$/u.exec(raw)
  if (qualified !== null) {
    if (qualified[1] !== feature) {
      throw new TaskOperationError(
        'invalid-task-id',
        `Task id ${JSON.stringify(raw)} does not belong to feature ${JSON.stringify(feature)}.`,
      )
    }
    numberKey = normalizeNumberKey(qualified[2] ?? '')
  } else if (/^\d+$/u.test(raw)) {
    numberKey = normalizeNumberKey(raw)
  } else {
    throw new TaskOperationError(
      'invalid-task-id',
      `Task id must be <feature>/<NN> or <NN>; received ${JSON.stringify(raw)}.`,
    )
  }
  const matches = tickets.filter(ticket => ticket.numberKey === numberKey)
  if (matches.length === 0) {
    throw new TaskOperationError('task-not-found', `Task ${raw} was not found in feature ${JSON.stringify(feature)}.`)
  }
  if (matches.length > 1) {
    throw new TaskOperationError(
      'task-id-ambiguous',
      `Task number ${raw} matches multiple files in feature ${JSON.stringify(feature)}: `
        + matches.map(ticket => ticket.fileName).join(', '),
    )
  }
  return matches[0]
}

function isLegalTransition(from: string, to: string): boolean {
  if (from === to) return true
  if (from === 'done') return false
  if (to === 'running') return true
  if (from === 'pending') return false
  if (from === 'running') {
    return to === 'review' || to === 'blocked' || to === 'needs-decision' || to === 'failed'
  }
  if (from === 'review') {
    return to === 'done' || to === 'blocked' || to === 'needs-decision' || to === 'failed'
  }
  return false
}

function allowedTargets(from: string): string[] {
  if (from === 'done') return []
  if (from === 'pending') return ['running']
  if (from === 'running') return ['review', 'blocked', 'needs-decision', 'failed']
  if (from === 'review') return ['done', 'blocked', 'needs-decision', 'failed']
  return ['running']
}

async function writeAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  await writeFile(temporary, content, 'utf8')
  await rename(temporary, path)
}

/**
 * Create the plugin's Task operation surface.
 * @param ctx - real Host context.
 * @param workspaceOperations - T02's shared Workspace operations and binding store.
 * @returns serialized Task operations for the bound main Session.
 */
export function createTaskOperations(
  ctx: Context,
  workspaceOperations: WorkspaceOperations,
): TaskOperations {
  const queues = new Map<string, Promise<void>>()

  function runExclusive<T>(root: string, task: () => Promise<T>): Promise<T> {
    const previous = queues.get(root) ?? Promise.resolve()
    const next = previous.then(task, task)
    queues.set(root, next.then(() => undefined, () => undefined))
    return next
  }

  async function binding(input: { agent: Agent; signal?: AbortSignal }): Promise<string> {
    const result = await workspaceOperations.requireBoundMain(input)
    return result.workspace.root
  }

  async function locked<T>(
    input: { agent: Agent; signal?: AbortSignal },
    task: (root: string) => Promise<T>,
  ): Promise<T> {
    const root = await binding(input)
    return await runExclusive(root, async () => {
      const current = await binding(input)
      if (current !== root) {
        throw new TaskOperationError(
          'workspace-changed',
          `The Session's bound Workspace changed from ${root} to ${current} while the operation was waiting.`,
        )
      }
      return await task(root)
    })
  }

  async function viewsFor(root: string, feature: string, tickets: LoadedTicket[]) {
    return tickets.map(ticket => buildTaskView(ticket, tickets, feature))
  }

  return {
    async list(input) {
      const feature = normalizeFeature(input.feature)
      return await locked(input, async (root) => {
        const tickets = await loadTickets(root, feature)
        return { workspace: root, feature, tasks: await viewsFor(root, feature, tickets) }
      })
    },

    async readiness(input) {
      const feature = normalizeFeature(input.feature)
      return await locked(input, async (root) => {
        const tickets = await loadTickets(root, feature)
        const tasks = await viewsFor(root, feature, tickets)
        return {
          workspace: root,
          feature,
          tasks,
          ready: tasks.filter(task => task.ready).map(task => task.id),
          ineligible: tasks.filter(task => task.eligibility === 'ineligible').map(task => task.id),
        }
      })
    },

    async read(input) {
      const feature = normalizeFeature(input.feature)
      return await locked(input, async (root) => {
        const tickets = await loadTickets(root, feature)
        const ticket = resolveTicket(tickets, feature, input.task)
        return {
          workspace: root,
          feature,
          task: buildTaskView(ticket, tickets, feature),
        }
      })
    },

    async setExecution(input) {
      const feature = normalizeFeature(input.feature)
      const state = input.state as string
      if (!validStates.includes(state)) {
        throw new TaskOperationError(
          'invalid-execution-state',
          `Unknown execution state ${JSON.stringify(input.state)}. `
            + `Valid states: ${EXECUTION_STATES.join(', ')}.`,
        )
      }
      let targetWorker: string
      if (state === 'running') {
        const worker = typeof input.worker === 'string' ? input.worker.trim() : ''
        if (worker === '' || worker.toLowerCase() === 'none') {
          throw new TaskOperationError(
            'invalid-worker',
            'Worker must name the active Worker when execution is running.',
          )
        }
        targetWorker = worker
      } else {
        if (input.worker !== undefined && input.worker.trim() !== 'none') {
          throw new TaskOperationError(
            'invalid-worker',
            'Worker must be none unless execution is running.',
          )
        }
        targetWorker = 'none'
      }
      if (input.task === undefined) {
        throw new TaskOperationError('invalid-task-id', 'Task id is required for set_execution.')
      }
      return await locked(input, async (root) => {
        const tickets = await loadTickets(root, feature)
        const ticket = resolveTicket(tickets, feature, input.task)
        const current = ticket.parsed.execution ?? 'pending'
        const currentWorker = ticket.parsed.worker ?? 'none'
        if (!validStates.includes(current)) {
          throw new TaskOperationError(
            'invalid-execution-state',
            `Task ${feature}/${ticket.number} has an invalid execution state ${JSON.stringify(current)}; fix the ticket before changing it.`,
          )
        }
        if (current !== state && !isLegalTransition(current, state)) {
          throw new TaskOperationError(
            'invalid-transition',
            `Illegal execution transition for ${feature}/${ticket.number}: ${current} -> ${state}. `
              + `Allowed from ${current}: ${allowedTargets(current).join(', ') || 'none (terminal)'}.`,
            { from: current, to: state },
          )
        }
        if (current === 'running' && state === 'running' && currentWorker !== targetWorker) {
          throw new TaskOperationError(
            'invalid-transition',
            `Task ${feature}/${ticket.number} is already running with Worker ${currentWorker}; `
              + 'a running task cannot replace its active Worker in place.',
            { from: current, to: state },
          )
        }
        const reports = ticket.parsed.reports ?? 'none'
        const content = writeExecutionState(ticket.content, {
          execution: state,
          worker: targetWorker,
          reports,
        })
        const changed = content !== ticket.content
        if (changed) await writeAtomic(ticket.filePath, content)
        const refreshed = await loadTickets(root, feature)
        const updated = refreshed.find(candidate => candidate.filePath === ticket.filePath)
        if (updated === undefined) {
          throw new TaskOperationError('task-not-found', `Task ${feature}/${ticket.number} disappeared after writing.`)
        }
        return {
          workspace: root,
          feature,
          task: buildTaskView(updated, refreshed, feature),
          changed,
        }
      })
    },

    async appendReport(input) {
      const feature = normalizeFeature(input.feature)
      if (input.task === undefined) {
        throw new TaskOperationError('invalid-task-id', 'Task id is required for append_report.')
      }
      if (!validReportStatuses.includes(input.status)) {
        throw new TaskOperationError(
          'invalid-report',
          `Unknown Report status ${JSON.stringify(input.status)}. Valid statuses: ${REPORT_STATUSES.join(', ')}.`,
        )
      }
      const summary = typeof input.summary === 'string' ? input.summary.trim() : ''
      const reference = typeof input.reference === 'string' ? input.reference.trim() : ''
      if (summary === '' && reference === '') {
        throw new TaskOperationError('invalid-report', 'A Report needs a non-empty summary or reference.')
      }
      return await locked(input, async (root) => {
        const tickets = await loadTickets(root, feature)
        const ticket = resolveTicket(tickets, feature, input.task)
        const currentExecution = ticket.parsed.execution ?? 'pending'
        const currentWorker = ticket.parsed.worker ?? 'none'
        let worker: string
        if (input.worker !== undefined) {
          worker = input.worker.trim()
          if (worker === '') {
            throw new TaskOperationError('invalid-report', 'Report Worker must be non-empty when provided.')
          }
        } else if (currentExecution === 'running' && currentWorker !== 'none' && currentWorker !== '') {
          worker = currentWorker
        } else {
          worker = 'none'
        }
        const appended = appendExecutionReport(ticket.content, {
          status: input.status,
          worker,
          ...(summary === '' ? {} : { summary }),
          ...(reference === '' ? {} : { reference }),
          ...(input.artifacts === undefined ? {} : { artifacts: input.artifacts }),
          ...(input.verification === undefined ? {} : { verification: input.verification }),
          ...(input.unresolved === undefined ? {} : { unresolved: input.unresolved }),
          ...(input.continuation === undefined ? {} : { continuation: input.continuation }),
          time: new Date().toISOString(),
        })
        if (appended.changed) await writeAtomic(ticket.filePath, appended.content)
        const refreshed = await loadTickets(root, feature)
        const updated = refreshed.find(candidate => candidate.filePath === ticket.filePath)
        if (updated === undefined) {
          throw new TaskOperationError('task-not-found', `Task ${feature}/${ticket.number} disappeared after writing.`)
        }
        return {
          workspace: root,
          feature,
          task: buildTaskView(updated, refreshed, feature),
          changed: appended.changed,
          execution: appended.entry.execution,
        }
      })
    },
  }
}
