/**
 * Read-only run activity projection for the Session panel section.
 *
 * One call answers "which runs belong to this Session and what do they look
 * like right now?". It combines the shared `feature-state` projection with
 * the durable run record, the serial integration queue and the Task tickets:
 *
 *  - the run set is the run records of the bound Workspace whose
 *    `planningSessionId` or `owner` is this Session (never another Workspace's);
 *  - one entry per run record, never one per Worker;
 *  - `stage` / `flags` / `counts` are copied from the shared feature-state
 *    reader unchanged (the same projection `superagent_status`, `state` and
 *    the run-authority options list read);
 *  - while a run is suspended, the wait object is the run record's own
 *    `progress.pending` joined with the integration queue record for that
 *    request id, so `kind`, `task` and `startedAt` are the queue's facts.
 *
 * Nothing here writes: every source is a read-only store or query, and no
 * projection field is derived a second time.
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { WorkspaceFeatureState } from './feature-state.js'
import type { FeatureStateReader } from './feature-state-tools.js'
import { IntegrationQueueStore } from './integration-queue.js'
import type { IntegrationQueueRequest, IntegrationQueueState } from './integration-queue.js'
import {
  runActivityStatusOf,
  ticketActivityStatusOf,
} from './run-activity-contract.js'
import type {
  RunActivityProgressEntry,
  RunActivityRun,
  RunActivityTicket,
  RunActivityWaiting,
  RunActivityWaitingRequest,
  WorkspaceRunActivityRead,
} from './run-activity-contract.js'
import { WorkspaceRunStore } from './workspace-run.js'
import type { WorkspaceRunRecord } from './workspace-run.js'
import { RUN_PROGRESS_ACTIVITY_LIMIT } from './workspace-run/plan.js'
import type { TaskOperations } from './task-operations.js'

/** Input of one run activity read. */
export interface WorkspaceRunActivityReadInput {
  /** Acting Session's Agent (the read-route admission already resolved it). */
  agent: Agent
  /** Session whose runs to project. */
  sessionId: string
  signal?: AbortSignal
}

/** Read-only entry point behind the panel route's `activity` action. */
export interface WorkspaceRunActivityReader {
  read(input: WorkspaceRunActivityReadInput): Promise<WorkspaceRunActivityRead>
}

/** Existing readers and stores the activity projection reuses. */
export interface WorkspaceRunActivitySources {
  /** Shared feature-state read (`createFeatureStateReader`). */
  features: Pick<FeatureStateReader, 'read'>
  /** Task listing (`TaskOperations.list`) for the nested ticket rows. */
  tasks: Pick<TaskOperations, 'list'>
  /** Run record store; defaults to the plugin-owned durable store. */
  runs?: Pick<WorkspaceRunStore, 'read'>
  /** Integration queue store; defaults to the plugin-owned durable store. */
  queue?: Pick<IntegrationQueueStore, 'read'>
}

/**
 * Create the run activity reader.
 * @param sources - the shared read-only readers and stores.
 * @returns the reader used by the read route's `activity` action.
 */
export function createWorkspaceRunActivityReader(sources: WorkspaceRunActivitySources): WorkspaceRunActivityReader {
  const runs = sources.runs ?? new WorkspaceRunStore()
  const queue = sources.queue ?? new IntegrationQueueStore()

  return {
    async read(input) {
      const featureState = await sources.features.read({
        agent: input.agent,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      const workspaceState = featureState as WorkspaceFeatureState
      const root = workspaceState.workspace
      // A missing or unreadable run/queue file degrades the section to the
      // rows the remaining facts can describe; it never throws at the panel.
      const [runState, queueState] = await Promise.all([
        readOrEmpty(() => runs.read(), { runs: {} } as Awaited<ReturnType<typeof runs.read>>),
        readOrEmpty(() => queue.read(), { version: 1, workspaces: {} } as Awaited<ReturnType<typeof queue.read>>),
      ])
      // An archived feature is cold storage, not active work: a surviving run
      // record for it must not keep it in the run activity list. Its
      // projection is left out of the lookup map as well, so no path can
      // fall back to showing the archived state.
      const projectionByFeature = new Map(workspaceState.features.map(feature => [feature.feature, feature]))
      const archivedFeatures = new Set(workspaceState.archived.map(feature => feature.feature))
      const queueRequests = indexQueueRequests(queueState)
      const queuePositionById = indexQueuePositions(queueState)
      const latestVerifications = indexLatestVerifications(queueState)

      // The run list stays newest-updated first; the feature name only breaks
      // a timestamp tie so the order is total and deterministic.
      const related = Object.values(runState.runs)
        .filter(run => run.workspace === root)
        .filter(run => !archivedFeatures.has(run.feature))
        .filter(run => run.planningSessionId === input.sessionId || run.owner === input.sessionId)
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.feature.localeCompare(right.feature))

      const items: RunActivityRun[] = []
      for (const run of related) {
        const projection = projectionByFeature.get(run.feature)
        const tickets = await readTickets(sources.tasks, input, run)
        const waiting = waitingOf(run, queueRequests, queuePositionById)
        const latestVerification = latestVerifications.get(`${root}\u0000${run.feature}`)
        // Only a verify request submitted by this run belongs to its wait UI: a
        // previous run's settled verification must not bleed into a fresh run.
        const verification = latestVerification !== undefined && latestVerification.createdAt >= run.startedAt
          ? latestVerification
          : undefined
        const activity = progressActivityOf(run)
        items.push({
          id: `run:${run.feature}`,
          feature: run.feature,
          orchestrator: run.owner ?? run.planningSessionId,
          ...(projection === undefined ? {} : { state: projection }),
          status: runActivityStatusOf({
            ...(projection === undefined ? {} : { stage: projection.stage, flags: projection.flags }),
            runStatus: run.status,
            ...(run.stopReason === undefined ? {} : { stopReason: run.stopReason }),
          }),
          runStatus: run.status,
          ...(run.stopReason === undefined ? {} : { stopReason: run.stopReason }),
          startedAt: run.startedAt,
          updatedAt: run.updatedAt,
          ...(run.stoppedAt === undefined ? {} : { stoppedAt: run.stoppedAt }),
          ...(run.waitReason === undefined ? {} : { waitReason: run.waitReason }),
          ...(run.stopMessage === undefined ? {} : { stopMessage: run.stopMessage }),
          ...(waiting === undefined ? {} : { waiting }),
          ...(activity.length === 0 ? {} : { activity }),
          ...(verification === undefined ? {} : { verification: verificationActivityOf(verification) }),
          tickets,
        })
      }
      return { workspace: root, sessionId: input.sessionId, runs: items }
    },
  }
}

/**
 * Copy the detailed queue-waiting progress lines of a run record for the
 * panel, keeping only valid entries and the newest bounded slice. The lines
 * stay a fallback for the orchestrator Session event stream: they are read
 * from `run.progress.activity`, never appended as a Session event.
 * @param run - the run record.
 * @returns bounded valid progress entries, oldest first.
 */
function progressActivityOf(run: WorkspaceRunRecord): RunActivityProgressEntry[] {
  const raw = run.progress?.activity
  if (!Array.isArray(raw)) return []
  const entries: RunActivityProgressEntry[] = []
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') continue
    const rawEntry = entry as Partial<RunActivityProgressEntry>
    const { at, requestId, phase, text } = rawEntry
    if (typeof at !== 'string' || typeof requestId !== 'string' || typeof phase !== 'string' || typeof text !== 'string') continue
    // The structured display fields are optional (older records carry only
    // `text`); copy the ones that are well-formed and never pass garbage on.
    entries.push({
      at,
      requestId,
      phase,
      text,
      ...(typeof rawEntry.kind === 'string' ? { kind: rawEntry.kind } : {}),
      ...(typeof rawEntry.task === 'string' ? { task: rawEntry.task } : {}),
      ...(typeof rawEntry.detail === 'string' ? { detail: rawEntry.detail } : {}),
      ...(typeof rawEntry.output === 'string' ? { output: rawEntry.output } : {}),
      ...(typeof rawEntry.position === 'number' && Number.isFinite(rawEntry.position) ? { position: rawEntry.position } : {}),
      ...(typeof rawEntry.ahead === 'number' && Number.isFinite(rawEntry.ahead) ? { ahead: rawEntry.ahead } : {}),
    })
  }
  return entries.slice(-RUN_PROGRESS_ACTIVITY_LIMIT)
}

/**
 * Read the ticket rows of one run from the same Task list the feature-state
 * projection reads. Tickets are display rows only: their list never changes
 * the run count (one item per run) and their states never feed the run state.
 * @param tasks - shared Task listing.
 * @param input - acting Agent and read signal.
 * @param run - the run whose feature owns the tickets.
 * @returns the ticket rows with non-terminal tickets first and the highest
 * ticket number on top of each group, empty when the feature has no readable
 * tickets.
 */
async function readTickets(
  tasks: WorkspaceRunActivitySources['tasks'],
  input: WorkspaceRunActivityReadInput,
  run: WorkspaceRunRecord,
): Promise<RunActivityTicket[]> {
  try {
    const listed = await tasks.list({
      agent: input.agent,
      feature: run.feature,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    return listed.tasks
      .map(task => ({
        id: task.id,
        number: task.number,
        title: task.title,
        execution: task.execution,
        stage: task.stage,
        state: ticketActivityStatusOf(task.execution),
      }))
      // Non-terminal tickets first, then newest first inside each group: the
      // Task listing is ticket-number ascending, while a run's ticket progress
      // reads top-down with the highest number on top. done / dropped are the
      // terminal executions; everything else is still work.
      .sort((left, right) => (
        terminalTicketRank(left.execution) - terminalTicketRank(right.execution)
        || right.number.localeCompare(left.number, undefined, { numeric: true })
        || left.id.localeCompare(right.id)
      ))
  } catch (error) {
    if (input.signal?.aborted === true) throw error
    // A feature directory removed while its run record survives, or a ticket
    // that no longer parses, must not hide the run row itself.
    return []
  }
}

/** Terminal ticket executions sort after every non-terminal one. */
function terminalTicketRank(execution: string): number {
  return execution === 'done' || execution === 'dropped' ? 1 : 0
}

/**
 * Run one read, returning its fallback when the underlying store is missing
 * or unreadable. A damaged queue/run file must not hide the rest of the
 * activity section.
 * @param read - the store read to attempt.
 * @param fallback - value used when the read throws.
 * @returns the read value or the fallback.
 */
async function readOrEmpty<T>(read: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await read()
  } catch {
    return fallback
  }
}

/** Index every integration queue request by its id (ids are unique across a Workspace queue). */
function indexQueueRequests(queueState: IntegrationQueueState): ReadonlyMap<string, IntegrationQueueRequest> {
  const index = new Map<string, IntegrationQueueRequest>()
  for (const workspace of Object.values(queueState.workspaces)) {
    for (const request of workspace.requests ?? []) index.set(request.id, request)
  }
  return index
}

/**
 * Compute every queued request's 1-based position within its lane's
 * non-terminal FIFO order. A running request is ahead of every queued one but
 * is not itself a queue position.
 * @param queueState - the persisted queue state.
 * @returns request id to position.
 */
function indexQueuePositions(queueState: IntegrationQueueState): ReadonlyMap<string, number> {
  const positions = new Map<string, number>()
  for (const workspace of Object.values(queueState.workspaces)) {
    for (const lane of ['integration', 'verify'] as const) {
      let position = 0
      for (const request of workspace.requests ?? []) {
        if ((request.kind === 'verify' ? 'verify' : 'integration') !== lane) continue
        if (request.status === 'done' || request.status === 'blocked' || request.status === 'failed') continue
        position += 1
        if (request.status === 'queued') positions.set(request.id, position)
      }
    }
  }
  return positions
}

/**
 * Build the real wait object of a suspended run from `run.progress.pending`
 * joined with the queue records. No state is synthesized: for
 * `waiting-review` there is no queue request and the requests stay empty.
 * @param run - the run record.
 * @param queueRequests - integration queue requests by id.
 * @returns the wait object for a suspended run, or undefined otherwise.
 */
function waitingOf(
  run: WorkspaceRunRecord,
  queueRequests: ReadonlyMap<string, IntegrationQueueRequest>,
  queuePositions: ReadonlyMap<string, number>,
): RunActivityWaiting | undefined {
  if (run.status === 'waiting-review') {
    return { reason: 'waiting-review', requests: [] }
  }
  if (run.status !== 'waiting-integration') return undefined
  const pending = run.progress?.pending ?? []
  const requests: RunActivityWaitingRequest[] = pending.map((entry) => {
    const record = queueRequests.get(entry.requestId)
    return {
      requestId: entry.requestId,
      kind: record?.kind ?? entry.purpose,
      task: record?.task ?? entry.taskId,
      ...(record === undefined ? {} : queueRecordFieldsOf(record)),
      ...(queuePositions.get(entry.requestId) === undefined
        ? {}
        : { position: queuePositions.get(entry.requestId)! }),
    }
  })
  return { reason: 'waiting-integration', requests }
}

/**
 * Optional live fields a queue request contributes to a wait row: stage,
 * command detail, the bounded verification output tail and, once terminal,
 * the result summary, duration and full log path.
 * @param request - the persisted queue request.
 * @returns only the fields that are present (never undefined values).
 */
function queueRecordFieldsOf(request: IntegrationQueueRequest): Partial<RunActivityWaitingRequest> {
  return {
    ...(request.status === undefined ? {} : { status: request.status }),
    ...(request.startedAt === undefined ? {} : { startedAt: request.startedAt }),
    ...(request.phase === undefined ? {} : { phase: request.phase }),
    ...(request.detail === undefined ? {} : { detail: request.detail }),
    ...(request.heartbeatAt === undefined ? {} : { heartbeatAt: request.heartbeatAt }),
    ...(request.outputTail === undefined ? {} : { outputTail: request.outputTail }),
    ...(request.finishedAt === undefined ? {} : { finishedAt: request.finishedAt }),
    ...verificationResultFieldsOf(request),
  }
}

/** Bound on the projected result summary; the whole gate message is too long for a wait row. */
const ACTIVITY_RESULT_SUMMARY_LIMIT = 500

/**
 * Project the terminal result of one queue request without copying its whole
 * payload: outcome, one bounded summary, the summed command duration and the
 * persisted verification log path(s). Older records without a payload degrade
 * to whatever fields are present.
 * @param request - the persisted queue request.
 * @returns the result fields to merge into a wait row.
 */
function verificationResultFieldsOf(request: IntegrationQueueRequest): Partial<RunActivityWaitingRequest> {
  const result = request.result
  if (result === null || result === undefined) return {}
  const fields: Partial<RunActivityWaitingRequest> = {}
  if (typeof result.outcome === 'string' && result.outcome !== '') fields.outcome = result.outcome
  if (typeof result.message === 'string' && result.message !== '') {
    fields.summary = result.message.length <= ACTIVITY_RESULT_SUMMARY_LIMIT
      ? result.message
      : `${result.message.slice(0, ACTIVITY_RESULT_SUMMARY_LIMIT - 1)}…`
  }
  const payload = result.payload
  const repos = payload !== null && typeof payload === 'object'
    && Array.isArray((payload as { repos?: unknown }).repos)
    ? (payload as { repos: unknown[] }).repos
    : []
  let durationMs = 0
  let hasDuration = false
  const logPaths = new Set<string>()
  for (const repo of repos) {
    if (repo === null || typeof repo !== 'object') continue
    const record = repo as { durationMs?: unknown; logPath?: unknown }
    if (typeof record.durationMs === 'number' && Number.isFinite(record.durationMs) && record.durationMs >= 0) {
      durationMs += record.durationMs
      hasDuration = true
    }
    if (typeof record.logPath === 'string' && record.logPath !== '') logPaths.add(record.logPath)
  }
  if (hasDuration) fields.durationMs = durationMs
  if (logPaths.size > 0) {
    fields.logPath = [...logPaths][0]
    fields.logPaths = [...logPaths]
  }
  return fields
}

/**
 * Index the newest verify request of every Workspace feature so the wait view
 * can keep showing a verification's outcome after the wait itself ended.
 * @param queueState - the persisted integration queue state.
 * @returns `${workspace}\u0000${feature}` to its newest verify request.
 */
function indexLatestVerifications(
  queueState: IntegrationQueueState,
): ReadonlyMap<string, IntegrationQueueRequest> {
  const latest = new Map<string, IntegrationQueueRequest>()
  for (const [workspace, state] of Object.entries(queueState.workspaces)) {
    for (const request of state.requests ?? []) {
      if (request.kind !== 'verify') continue
      const key = `${workspace}\u0000${request.feature}`
      const current = latest.get(key)
      if (current === undefined || requestRecency(request) >= requestRecency(current)) latest.set(key, request)
    }
  }
  return latest
}

/** Comparable recency stamp of one queue request (ISO strings sort chronologically). */
function requestRecency(request: IntegrationQueueRequest): string {
  return request.finishedAt ?? request.updatedAt ?? request.startedAt ?? request.createdAt ?? ''
}

/**
 * Project one persisted verify request with the same fields the wait rows
 * carry, so the Client can render live tail, elapsed time and terminal result.
 * @param request - the newest verify request of a feature.
 * @returns the projected verification row.
 */
function verificationActivityOf(request: IntegrationQueueRequest): RunActivityWaitingRequest {
  return {
    requestId: request.id,
    kind: request.kind,
    task: request.task,
    ...queueRecordFieldsOf(request),
  }
}
