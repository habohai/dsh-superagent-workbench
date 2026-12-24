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
      ...(record?.status === undefined ? {} : { status: record.status }),
      ...(record?.startedAt === undefined ? {} : { startedAt: record.startedAt }),
      ...(record?.phase === undefined ? {} : { phase: record.phase }),
      ...(record?.detail === undefined ? {} : { detail: record.detail }),
      ...(record?.heartbeatAt === undefined ? {} : { heartbeatAt: record.heartbeatAt }),
      ...(queuePositions.get(entry.requestId) === undefined
        ? {}
        : { position: queuePositions.get(entry.requestId)! }),
    }
  })
  return { reason: 'waiting-integration', requests }
}
