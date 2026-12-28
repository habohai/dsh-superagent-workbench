/**
 * Shared Host/Client contract for the Session panel's run activity section.
 *
 * Keep this module free of Node-only imports and DSH runtime packages: the
 * browser bundle reads the same shape the Host's read-only `activity` action
 * returns.
 *
 * The section is aggregated by run: one item per run record, with the run's
 * tickets nested for the expanded body. The run status is mapped onto the
 * seven DSH activity states from the shared `feature-state` projection
 * (`stage`, `flags`, `counts`) plus the run record's own terminal status —
 * never from counting tickets again.
 */

import type { FeatureState } from './feature-state.js'

/** Activity id of the Session panel section and the key of its slots. */
export const RUN_ACTIVITY_ID = 'superagent.run'

/** Section order: before the built-in subagents activity at 200. */
export const RUN_ACTIVITY_ORDER = 190

/**
 * Id of the conversation dock entry that shows the owned active run's latest
 * waiting progress just above the composer. The dock reuses the same
 * `activity` read as the Session panel section — no new Host tool.
 */
export const RUN_WAIT_DOCK_ID = 'superagent.run.wait'

/**
 * Dock order: after the built-in todo (0), goal (10) and queue (20) entries so
 * the run's own waiting line sits closest to the composer.
 */
export const RUN_WAIT_DOCK_ORDER = 30

/** The seven activity states the DSH Session panel understands. */
export const RUN_ACTIVITY_STATUSES = [
  'running',
  'attention',
  'waiting',
  'done',
  'failed',
  'canceled',
  'inactive',
] as const

/** One DSH activity state. */
export type RunActivityStatus = typeof RUN_ACTIVITY_STATUSES[number]

/** One ticket row of the expanded run body. */
export interface RunActivityTicket {
  /** Task view id (`<feature>/<number>`), unique within one run. */
  id: string
  /** Ticket number as written in the ticket file (such as `01`). */
  number: string
  title: string
  /** The ticket's recorded `**Execution:**` value. */
  execution: string
  /** The derived TaskView stage (`person` / `working` / `waiting` / `idle` / `ended`). */
  stage: string
  /** State the ticket's status icon shows; display only, never aggregated. */
  state: RunActivityStatus
}

/** One integration queue request a suspended run is waiting for. */
export interface RunActivityWaitingRequest {
  /** Queue request id, also the idempotency handle of the wait. */
  requestId: string
  /** Queue request kind from the queue record (`worktree` / `integrate` / `verify`), or the pending purpose when the record is gone. */
  kind: string
  /** Task the queue request works on, from the queue record or the pending entry. */
  task: string
  /** Queue record status (`queued` / `running` / terminal), when the record exists. */
  status?: string
  /** Queue record start time; the elapsed time shown on the row counts from here. */
  startedAt?: string
  /**
   * Stage reported by the queue consumer (`preparing` / `waiting` / `merging`
   * / `verifying` / `cleanup` / `done`); absent for an older queue record.
   */
  phase?: string
  /** Short subject of the stage (for example the verification command). */
  detail?: string
  /** Latest moment the request made progress; the panel does not invent one. */
  heartbeatAt?: string
  /**
   * 1-based position among the lane's non-terminal requests, for a queued
   * request only. The panel shows it as "第 N 位".
   */
  position?: number
  /**
   * Bounded trailing lines of the verification command output as persisted on
   * the queue request (`outputTail`, at most `run.outputTailLines` lines). The
   * full command output is never sent to the Client.
   */
  outputTail?: string
  /** RFC 3339 time the request reached a terminal state, when it has one. */
  finishedAt?: string
  /**
   * Operation outcome of a terminal request (`passed` / `failed` / `skipped`
   * / `not-configured` / `superseded` for a verify request), once recorded.
   */
  outcome?: string
  /** Wall-clock duration of the verification command(s) in milliseconds, once recorded. */
  durationMs?: number
  /** Workspace-relative path of the complete verification output log, once written. */
  logPath?: string
  /** Every workspace-relative verification log path of a multi-repository request. */
  logPaths?: string[]
  /** One bounded line summarizing the terminal result, when the request recorded one. */
  summary?: string
}

/** Why a run is suspended and which queue requests it waits for. */
export interface RunActivityWaiting {
  /** The run record's suspended status, copied verbatim. */
  reason: 'waiting-integration' | 'waiting-review'
  /** Pending queue requests; empty for `waiting-review`, which waits for a person's overall review. */
  requests: RunActivityWaitingRequest[]
}

/**
 * One detailed queue-waiting progress line from the run record's
 * `progress.activity`. `text` is the durable diagnostic record; the optional
 * structured fields below are what the Client localizes for display (the raw
 * text is never rendered).
 */
export interface RunActivityProgressEntry {
  /** RFC 3339 time the line was recorded. */
  at: string
  /** Queue request the line belongs to. */
  requestId: string
  /** Queue stage the line describes (`preparing` / `merging` / `verifying` / `cleanup` / `done`). */
  phase: string
  /** Human-readable line recorded while the run waited (stage, elapsed, output tail, queue position). */
  text: string
  /** Queue request kind the line describes (`worktree` / `integrate` / `verify` / `closeout`). */
  kind?: string
  /** Task the queue request works on. */
  task?: string
  /** Short detail of the stage, for example the verification command. */
  detail?: string
  /** Last output line recorded while a verification request ran. */
  output?: string
  /** 1-based queue position while the request waited in its lane. */
  position?: number
  /** Number of requests ahead in the lane while the request was queued. */
  ahead?: number
}

/** One run row: the feature-state projection plus its own tickets. */
export interface RunActivityRun {
  /** Stable activity item id for this run (`run:<feature>`). */
  id: string
  feature: string
  /** Orchestrator Session id, or the Domain Lead for a legacy run record. */
  orchestrator: string
  /**
   * The feature-state projection exactly as the shared reader returned it.
   * Absent when the feature directory no longer exists for this run record.
   */
  state?: FeatureState
  /** The mapped DSH seven-state activity status. */
  status: RunActivityStatus
  /** The persisted run record status (`running` / `waiting-integration` / `waiting-review` / `stopped` / `needs-decision` / `completed`). */
  runStatus: string
  /** Stop reason recorded for a terminal run (for example `soft-stop`, `hard-stop`, `run-failed`). */
  stopReason?: string
  startedAt: string
  updatedAt: string
  stoppedAt?: string
  /** Readable reason while a dispatch waits for a Host-wide Worker slot. */
  waitReason?: string
  /** Human-readable stop message recorded on the run. */
  stopMessage?: string
  /** Set while the run is suspended; the real wait object, never a synthesized one. */
  waiting?: RunActivityWaiting
  /**
   * Queue-waiting progress lines from the run record's `progress.activity`,
   * oldest first and bounded. This is the panel fallback for the orchestrator
   * Session event stream: the current DSH exposes no plugin-record append API
   * this plugin may call. Absent when the run recorded no activity.
   */
  activity?: RunActivityProgressEntry[]
  /**
   * Latest `verify` request of this feature in the Workspace queue, with its
   * bounded output tail and terminal result. It stays after the wait ends (for
   * example while the run is `waiting-review`) so the wait dock can still show
   * the verification outcome, duration and log path; absent when no verify
   * request exists for the feature.
   */
  verification?: RunActivityWaitingRequest
  tickets: RunActivityTicket[]
}

/** Response of the read-only `activity` action for one Session. */
export interface WorkspaceRunActivityRead {
  /** Canonical root of the Workspace bound to the requesting Session. */
  workspace: string
  /** Session the runs were selected for. */
  sessionId: string
  /** One entry per run record related to that Session in the bound Workspace. */
  runs: RunActivityRun[]
}

/**
 * Map the shared feature-state projection and the run record status onto one
 * of the DSH seven activity states.
 *
 * The projection's `stage` and `flags` are the authority for the feature
 * condition; `runStatus` / `stopReason` only separate the two terminal
 * outcomes (`failed` vs `canceled`) and the run-level human-decision state.
 * No ticket is counted here.
 * @param input - projection stage and flags plus the run record's status.
 * @returns the DSH activity state for the run row.
 */
export function runActivityStatusOf(input: {
  readonly stage?: string | undefined
  readonly flags?: readonly string[] | undefined
  readonly runStatus?: string | undefined
  readonly stopReason?: string | undefined
}): RunActivityStatus {
  const stage = input.stage
  const flags = input.flags ?? []
  const runStatus = input.runStatus
  // A recorded overall-review verdict of findings is a human decision, not a
  // status the ticket counts can name.
  if (runStatus === 'needs-decision') return 'attention'
  // A terminal run owns the outcome: a human stop is canceled and every other
  // stop is a failure, whatever the tickets now need.
  if (runStatus === 'stopped') {
    return isHumanStopReason(input.stopReason) ? 'canceled' : 'failed'
  }
  if (runStatus === undefined && stage === 'stopped') {
    return isHumanStopReason(input.stopReason) ? 'canceled' : 'failed'
  }
  // A suspended run is waiting, never done: the run record's own suspended
  // status wins over a momentary stage the projection may already name done.
  if (runStatus === 'waiting-integration' || stage === 'waiting') return 'waiting'
  if (runStatus === 'waiting-review' || stage === 'unreviewed') return 'waiting'
  if (runStatus === 'completed' || stage === 'done') return 'done'
  // need_you / blocked flags are independent of the stage and earn attention
  // for a run that is otherwise executing.
  if (flags.includes('blocked') || flags.includes('awaiting-human')) return 'attention'
  // a live dispatch / execution.
  if (runStatus === 'running' || stage === 'running') return 'running'
  // A stalled feature cannot advance on its own: a person has to look at it.
  if (stage === 'stalled') return 'attention'
  // ready / empty / no projection: idle, nothing running or waiting to run.
  return 'inactive'
}

/**
 * Whether a run stop reason was a human stop (soft or hard) rather than a
 * failure. These are the two stop reasons `workspace-run/run-control.ts`
 * records for a human stop request.
 * @param reason - the run record's `stopReason`.
 * @returns true for `soft-stop` and `hard-stop`.
 */
export function isHumanStopReason(reason: string | undefined): boolean {
  return reason === 'soft-stop' || reason === 'hard-stop'
}

/**
 * Map a ticket's recorded `**Execution:**` value to the state its status icon
 * shows. This is display only: the run row's status never aggregates these.
 * @param execution - the ticket's execution state.
 * @returns the DSH activity state for the ticket icon.
 */
export function ticketActivityStatusOf(execution: string | undefined): RunActivityStatus {
  switch (execution) {
    case 'done':
      return 'done'
    case 'running':
      return 'running'
    // `review` is the intermediate state after a done Worker Report while the
    // Host still has to integrate it: it is waiting, not a person's job.
    case 'review':
      return 'waiting'
    case 'blocked':
    case 'needs-decision':
    case 'failed':
      return 'attention'
    case 'pending':
      return 'inactive'
    default:
      return 'inactive'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(entry => typeof entry === 'string')
}

function isRunActivityStatus(value: unknown): value is RunActivityStatus {
  return typeof value === 'string' && (RUN_ACTIVITY_STATUSES as readonly string[]).includes(value)
}

function isFeatureStateProjection(value: unknown): value is FeatureState {
  if (!isRecord(value)) return false
  if (typeof value.feature !== 'string' || typeof value.hasSpec !== 'boolean') return false
  if (typeof value.stage !== 'string' || !isStringArray(value.flags)) return false
  const counts = value.counts
  if (!isRecord(counts)) return false
  for (const key of ['total', 'done', 'blocked', 'ready']) {
    if (typeof counts[key] !== 'number') return false
  }
  return true
}

function isRunActivityTicket(value: unknown): value is RunActivityTicket {
  if (!isRecord(value)) return false
  for (const key of ['id', 'number', 'title', 'execution', 'stage']) {
    if (typeof value[key] !== 'string') return false
  }
  return isRunActivityStatus(value.state)
}

function isRunActivityWaitingRequest(value: unknown): value is RunActivityWaitingRequest {
  if (!isRecord(value)) return false
  if (typeof value.requestId !== 'string' || typeof value.kind !== 'string' || typeof value.task !== 'string') return false
  if (value.status !== undefined && typeof value.status !== 'string') return false
  if (value.startedAt !== undefined && typeof value.startedAt !== 'string') return false
  for (const key of ['phase', 'detail', 'heartbeatAt', 'outputTail', 'finishedAt', 'outcome', 'logPath', 'summary'] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'string') return false
  }
  if (value.position !== undefined && (typeof value.position !== 'number' || !Number.isFinite(value.position))) return false
  if (value.durationMs !== undefined && (typeof value.durationMs !== 'number' || !Number.isFinite(value.durationMs))) return false
  if (value.logPaths !== undefined && !isStringArray(value.logPaths)) return false
  return true
}

function isRunActivityWaiting(value: unknown): value is RunActivityWaiting {
  if (!isRecord(value)) return false
  if (value.reason !== 'waiting-integration' && value.reason !== 'waiting-review') return false
  return Array.isArray(value.requests) && value.requests.every(isRunActivityWaitingRequest)
}

function isRunActivityProgressEntry(value: unknown): value is RunActivityProgressEntry {
  if (!isRecord(value)) return false
  for (const key of ['at', 'requestId', 'phase', 'text']) {
    if (typeof value[key] !== 'string') return false
  }
  for (const key of ['kind', 'task', 'detail', 'output'] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'string') return false
  }
  for (const key of ['position', 'ahead'] as const) {
    if (value[key] !== undefined && (typeof value[key] !== 'number' || !Number.isFinite(value[key]))) return false
  }
  return true
}

function isRunActivityRun(value: unknown): value is RunActivityRun {
  if (!isRecord(value)) return false
  for (const key of ['id', 'feature', 'orchestrator', 'runStatus', 'startedAt', 'updatedAt']) {
    if (typeof value[key] !== 'string') return false
  }
  if (!isRunActivityStatus(value.status)) return false
  if (value.state !== undefined && !isFeatureStateProjection(value.state)) return false
  for (const key of ['stopReason', 'stoppedAt', 'waitReason', 'stopMessage']) {
    if (value[key] !== undefined && typeof value[key] !== 'string') return false
  }
  if (value.waiting !== undefined && !isRunActivityWaiting(value.waiting)) return false
  if (value.verification !== undefined && !isRunActivityWaitingRequest(value.verification)) return false
  if (
    value.activity !== undefined
    && (!Array.isArray(value.activity) || !value.activity.every(isRunActivityProgressEntry))
  ) return false
  return Array.isArray(value.tickets) && value.tickets.every(isRunActivityTicket)
}

/**
 * Whether a parsed read-route value is the activity payload this Client
 * understands. Unknown run or ticket shapes make the whole value invalid so
 * the section never renders half-understood state.
 * @param value - parsed JSON value from the read route.
 * @returns true when the value matches {@link WorkspaceRunActivityRead}.
 */
export function isWorkspaceRunActivityRead(value: unknown): value is WorkspaceRunActivityRead {
  if (!isRecord(value)) return false
  if (typeof value.workspace !== 'string' || typeof value.sessionId !== 'string') return false
  return Array.isArray(value.runs) && value.runs.every(isRunActivityRun)
}
