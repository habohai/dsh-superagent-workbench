/**
 * Deterministic detection of the five notification events.
 *
 * The Host owns "when to tell a human"; the model never decides. This module
 * turns one observation of a feature's durable state into zero or more events
 * from exactly five kinds (`run.needs-human`, `run.completed`,
 * `batch.advanced`, `run.failed`, `run.orchestrator-failed`). The last one
 * covers the five durable orchestrator-failure kinds and stays separate from
 * `run.failed` (the verification streak). Every other state change is process
 * noise and yields nothing:
 *
 * - a single Task starting or finishing,
 * - a successful integration,
 * - a passing post-integration verification,
 * - an orchestrator starting,
 * - a Worker dispatch,
 * - a task-worktree creation.
 *
 * Detection is a pure function of the state the Host already keeps (Task
 * tickets, the run record, the recorded overall review and the explicit
 * `batch_advance` report). It is deliberately re-entrant: a Host restart that
 * re-observes the same state again produces the same event with the same
 * `stateVersion`, and ticket 01's `needsSend`/`markSent` dedupe then suppresses
 * the second send. The version is derived from durable state, never from a
 * clock, so it survives a restart.
 *
 * Rendering and sending are ticket 02's other halves (`notification-send.ts`);
 * coalescing, rate limiting and quiet hours are tickets 03–05 and are not
 * implemented here.
 *
 * A ticket whose `Execution:` is `failed` (for example an aborted Worker
 * whose Report was invalid) is a task stage `person` state just like
 * `blocked` / `needs-decision`, so it triggers the same immediate
 * `run.needs-human` event (needs-human-notifications/03). It does not feed
 * `run.failed`: that signal stays reserved for a `blocked` ticket with at
 * least two consecutive verification failures.
 *
 * Two further human-waiting states also reuse `run.needs-human` instead of
 * adding a new kind (progress-notify/08): an overall review verdict `findings`
 * whose run sits in `needs-decision`, and a `draft` ticket awaiting
 * finalisation. They set `deferred: true`, which tells the policy to keep
 * them on the coalescing-window / quiet-hours-pending path rather than the
 * immediate needs-human path. Their facts ride on the same needs-human event,
 * so they never open a second dedupe slot next to an existing needs-human
 * event. The state version is anchored on the person state (blocked /
 * needs-decision / failed tickets, a dispatch failure, review findings);
 * draft facts only version a draft-only state, so adding, retitling or
 * finalising a draft never reopens the same person reminder.
 */

import type { NotifyEventKind } from './notification-store.js'
import type { OrchestratorFailureKind } from './orchestrator.js'

/**
 * One Task ticket's notification-relevant state.
 *
 * The consecutive-verification-failure fields are optional because a caller
 * that has not read the ticket's `## Executions` yet cannot invent them; an
 * absent streak means "no failure known".
 */
export interface NotificationTicketState {
  /** Task ticket id, e.g. `02-event-detection-and-template-send`. */
  id: string
  /** Ticket title, rendered as-is in the template. */
  title?: string
  /** Persistent `**Execution:**` state (`blocked`, `needs-decision`, `done`, …). */
  execution: string
  /**
   * Why a `blocked` ticket is blocked, when the Host's ticket view reports it
   * (`verification-failed` or `integration-conflict`). A verification-blocked
   * ticket is not a `run.needs-human`: one failure is expected noise and the
   * Host re-runs verification, while the second consecutive failure is the
   * separate `run.failed` signal.
   */
  blockedCause?: string
  /** Workspace-relative ticket file (`.scratch/<feature>/issues/<n>-<slug>.md`). */
  file?: string
  /** Consecutive failed post-integration verifications; 0 or absent means none. */
  verificationFailures?: number
  /**
   * Execution number of the first failure in the current streak. It keeps the
   * `run.failed` dedupe version stable while the same streak grows (2 → 3
   * does not notify again), and keeps a later streak distinct.
   */
  verificationFailureSince?: number
  /** Latest execution entry number; versions a person-stage ticket state. */
  lastExecution?: number
  /** Status of the latest execution entry (`blocked`, `needs-decision`, …). */
  lastExecutionStatus?: string
  /** The latest execution entry's `Summary` line, the latest Worker report gist. */
  lastExecutionSummary?: string
  /** The latest execution entry's `Continuation` guidance, when it wrote one. */
  lastExecutionContinuation?: string
  /** The latest execution entry's `Unresolved` list, when it left any. */
  lastExecutionUnresolved?: readonly string[]
  /** The latest execution entry's structured human needs (`answer` / `review` / `blocked`). */
  lastExecutionNeeds?: readonly string[]
}

/** The run record facts detection reads. */
export interface NotificationRunState {
  /** Persisted `WorkspaceRunStatus`, when a run record exists. */
  status?: string
  /** Why a stopped run stopped (`dispatch-failed`, `verification-failed`, …). */
  stopReason?: string
  /** Readable stop message; rendered as the "what happened" detail. */
  stopMessage?: string
  /** Run record update time; versions a `dispatch-failed` event. */
  updatedAt?: string
}

/** The recorded overall review facts detection reads. */
export interface NotificationReviewState {
  verdict: 'pass' | 'findings'
  /** Review cycle number, used as the `run.completed` state version. */
  cycle?: number
  /**
   * Task ids the review covered. When present, the pass only counts for the
   * current ticket set: a stale pass that misses a newly added Task (or covers
   * a removed one) is not a completion. A `dropped` ticket is cancelled, not
   * reviewed, so it is not part of that set.
   */
  reviewedTaskIds?: readonly string[]
}

/**
 * The feature's open orchestrator-failure record detection reads.
 *
 * The record is the durable `orchestrator-failures.json` row for this
 * `(workspace, feature)`; the observation already carries the workspace and
 * feature, so only the record's own facts are repeated here. Each recorded
 * failure replaces the previous row and gets its own `at`.
 */
export interface NotificationOrchestratorFailureState {
  /** One of the five orchestrator-failure kinds. */
  kind: OrchestratorFailureKind
  /** Human-readable reason recorded with the failure. */
  message: string
  /** ISO time the record was written; the stable dedupe anchor of one record. */
  at: string
  /** Run grant the failure belonged to, when recorded. */
  grantId?: string
  /** Orchestrator Session the failure was attributed to, when recorded. */
  orchestrator?: string
}

/** One item the `batch_advance` report just recorded as passed. */
export interface NotificationBatchAdvanceItem {
  workspace: string
  feature: string
  /** ISO time the item recorded its overall-review pass. */
  reviewPassedAt?: string
}

/**
 * The explicit `batch_advance` report. It is present only in the observation
 * built for that call; a later scan of batch state must not re-derive it.
 */
export interface NotificationBatchAdvanceState {
  batchId: string
  /** Items whose pass this advance recorded now (already-passed items never appear). */
  newlyPassed: readonly NotificationBatchAdvanceItem[]
}

/** One observation of everything the four events depend on. */
export interface NotificationObservation {
  /** Absolute Workspace root. */
  workspace: string
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** Every Task ticket of the feature. */
  tickets: readonly NotificationTicketState[]
  /** The feature's run record, when one exists. */
  run?: NotificationRunState
  /** The latest recorded overall review, when one exists. */
  review?: NotificationReviewState
  /** Present only for the observation that follows a `batch_advance`. */
  batchAdvance?: NotificationBatchAdvanceState
  /** The feature's open orchestrator-failure record, when one exists. */
  orchestratorFailure?: NotificationOrchestratorFailureState
}

/** One ticket fact carried by an event for template rendering. */
export interface NotifyEventTicket {
  id: string
  title?: string
  execution: string
  file?: string
  /** Why a `blocked` ticket is blocked (`integration-conflict`, …), when known. */
  blockedCause?: string
  /** Latest execution entry number, when the ticket has execution history. */
  lastExecution?: number
  /** Status of the latest execution entry. */
  lastExecutionStatus?: string
  /** The latest execution entry's summary — the reason a person must act on. */
  lastExecutionSummary?: string
  /** The latest execution entry's continuation guidance. */
  lastExecutionContinuation?: string
  /** Items the latest execution entry left unresolved. */
  lastExecutionUnresolved?: readonly string[]
  /** The latest execution entry's structured human needs. */
  lastExecutionNeeds?: readonly string[]
}

/** The run facts carried by a `run.needs-human` event. */
export interface NotifyEventRunFact {
  status?: string
  stopReason?: string
  detail?: string
}

/** The review facts carried by a `run.completed` event. */
export interface NotifyEventReviewFact {
  verdict: 'pass' | 'findings'
  cycle?: number
}

/** The batch facts carried by a `batch.advanced` event. */
export interface NotifyEventBatchFact {
  batchId: string
  reviewPassedAt?: string
}

/** The orchestrator-failure facts carried by a `run.orchestrator-failed` event. */
export interface NotifyEventOrchestratorFailureFact {
  kind: OrchestratorFailureKind
  message: string
  at: string
  grantId?: string
  orchestrator?: string
}

/** One detected notification event, ready for rendering and dedupe. */
export interface NotifyEvent {
  /** One of the five sendable kinds. */
  kind: NotifyEventKind
  workspace: string
  feature: string
  /**
   * Deterministic state version for `(chat, workspace, feature, kind)` dedupe.
   * The same observed state always yields the same string.
   */
  stateVersion: string
  /** Ticket facts: the triggering tickets (for `run.failed`, the primary ticket is first). */
  tickets: readonly NotifyEventTicket[]
  /** Present when the trigger came from the run record. */
  run?: NotifyEventRunFact
  /** Present on a `run.completed` event. */
  review?: NotifyEventReviewFact
  /** Present on a `batch.advanced` event. */
  batch?: NotifyEventBatchFact
  /** Present on a `run.orchestrator-failed` event. */
  orchestratorFailure?: NotifyEventOrchestratorFailureFact
  /** Present on a `run.failed` event: the primary ticket's failure streak length. */
  verificationFailures?: number
  /**
   * True for the needs-human states that still wait for a person but are not
   * immediate blockers: overall review findings and unfinalised draft tickets.
   * The policy keeps them on the coalescing-window / quiet-hours pending path
   * instead of the immediate needs-human path. Absent for urgent states.
   */
  deferred?: boolean
}

/**
 * One post-integration verification outcome the Host derives from a ticket's
 * `## Executions`. A `superseded` run is explicitly not a code failure: the
 * verdict was invalidated by a concurrent merge.
 */
export type NotificationVerificationOutcome = 'passed' | 'failed' | 'superseded'

/** The subset of `ExecutionEntry` the verification adapter reads. */
export interface NotificationExecutionEntryLike {
  execution: number
  status: string
  reference?: string
  summary?: string
  verification?: readonly string[]
  continuation?: string
  unresolved?: readonly string[]
  needs?: readonly string[]
}

/** The subset of `TaskView` the ticket adapter reads. */
export interface NotificationTicketViewLike {
  id: string
  title?: string
  execution: string
  blockedCause?: string
  file?: string
  executionEntries?: readonly NotificationExecutionEntryLike[]
}

/**
 * Count the trailing consecutive failed verification attempts.
 *
 * Scanning back from the newest outcome: `failed` increments the streak,
 * `passed` ends it, and `superseded` neither counts nor resets it (an invalid
 * verdict is not a successful verification, so a genuine failure on each side
 * of it stays consecutive).
 * @param outcomes - verification outcomes in execution order, oldest first.
 * @returns the number of consecutive failures at the tail (0 when none).
 */
export function consecutiveVerificationFailures(
  outcomes: readonly NotificationVerificationOutcome[],
): number {
  let failures = 0
  for (let index = outcomes.length - 1; index >= 0; index -= 1) {
    const outcome = outcomes[index]
    if (outcome === 'failed') {
      failures += 1
      continue
    }
    if (outcome === 'passed') break
    // `superseded` is neutral: it neither proves success nor adds a failure.
  }
  return failures
}

/**
 * Map one execution entry to a verification outcome.
 *
 * Only entries whose reference is the verification gate's marker for this
 * ticket are considered. A `blocked` verification entry is a failure unless
 * its own evidence says the run was superseded by a moved requirement HEAD
 * (the gate writes "superseded" into the summary/evidence and does not call
 * that outcome a code failure).
 * @param entry - one ticket execution entry.
 * @param ticketId - the ticket the entry belongs to (matches `verification:<id>`).
 * @returns the outcome, or undefined for an entry that is not a verification.
 */
export function verificationOutcomeOfEntry(
  entry: NotificationExecutionEntryLike,
  ticketId: string,
): NotificationVerificationOutcome | undefined {
  const reference = typeof entry.reference === 'string' ? entry.reference : ''
  // Another ticket's verification never belongs to this ticket's streak.
  if (reference !== `verification:${ticketId}`) return undefined
  if (entry.status === 'done') return 'passed'
  if (entry.status !== 'blocked') return undefined
  return entryLooksSuperseded(entry) ? 'superseded' : 'failed'
}

/**
 * Build one ticket's notification state from the ticket view the Host already
 * reads for readiness and `need_you`.
 *
 * The failure streak is derived from the ticket's own execution entries, so a
 * caller never has to maintain a second counter: a verification entry appears
 * only in the ticket that ran it, and a pass resets the streak.
 * @param view - parsed Task ticket view.
 * @returns the ticket's notification state.
 */
export function notificationTicketState(view: NotificationTicketViewLike): NotificationTicketState {
  const id = requireText(view.id, 'ticket id')
  const entries = [...(view.executionEntries ?? [])]
    .sort((left, right) => left.execution - right.execution)
  const verificationEntries: Array<{ entry: NotificationExecutionEntryLike; outcome: NotificationVerificationOutcome }> = []
  for (const entry of entries) {
    const outcome = verificationOutcomeOfEntry(entry, id)
    if (outcome !== undefined) verificationEntries.push({ entry, outcome })
  }
  const outcomes = verificationEntries.map(candidate => candidate.outcome)
  const failures = consecutiveVerificationFailures(outcomes)
  // Walk the trailing streak backwards to its earliest failure; `superseded`
  // entries inside it are neutral and do not move the anchor.
  let firstFailure: number | undefined
  for (let index = verificationEntries.length - 1; index >= 0; index -= 1) {
    const candidate = verificationEntries[index]
    if (candidate.outcome === 'passed') break
    if (candidate.outcome === 'failed') firstFailure = candidate.entry.execution
  }
  const latest = entries.length === 0 ? undefined : entries[entries.length - 1]
  const lastExecution = latest?.execution
  const summary = latest?.summary?.trim()
  const continuation = latest?.continuation?.trim()
  const unresolved = latest?.unresolved?.map(item => item.trim()).filter(item => item !== '')
  const needs = latest?.needs?.map(need => need.trim()).filter(need => need !== '')
  const status = latest?.status?.trim()
  return {
    id,
    ...(view.title === undefined ? {} : { title: view.title }),
    execution: requireText(view.execution, `execution state of ticket ${id}`),
    ...(view.blockedCause === undefined ? {} : { blockedCause: view.blockedCause }),
    ...(view.file === undefined ? {} : { file: view.file }),
    ...(failures === 0 ? {} : { verificationFailures: failures }),
    ...(firstFailure === undefined ? {} : { verificationFailureSince: firstFailure }),
    ...(lastExecution === undefined ? {} : { lastExecution }),
    ...(status === undefined || status === '' ? {} : { lastExecutionStatus: status }),
    ...(summary === undefined || summary === '' ? {} : { lastExecutionSummary: summary }),
    ...(continuation === undefined || continuation === '' ? {} : { lastExecutionContinuation: continuation }),
    ...(unresolved === undefined || unresolved.length === 0 ? {} : { lastExecutionUnresolved: unresolved }),
    ...(needs === undefined || needs.length === 0 ? {} : { lastExecutionNeeds: needs }),
  }
}

/**
 * Detect the notification events one observation justifies.
 *
 * The fixed evaluation order is `run.needs-human`, `run.failed`,
 * `run.completed`, `batch.advanced`, `run.orchestrator-failed`. An observation
 * that matches no trigger returns an empty array; process noise never
 * synthesizes an event. Review-findings and draft-pending states are the
 * `deferred` variants of `run.needs-human` (see `detectNeedsHuman`).
 * @param observation - the feature state the Host just observed.
 * @returns the events to consider, possibly empty.
 */
export function detectNotificationEvents(observation: NotificationObservation): NotifyEvent[] {
  const workspace = requireText(observation.workspace, 'workspace')
  const feature = requireText(observation.feature, 'feature')
  const tickets = observation.tickets.map(ticket => normalizeTicket(ticket))
  const normalized: NotificationObservation = {
    workspace,
    feature,
    tickets,
    ...(observation.run === undefined ? {} : { run: observation.run }),
    ...(observation.review === undefined ? {} : { review: observation.review }),
    ...(observation.batchAdvance === undefined ? {} : { batchAdvance: observation.batchAdvance }),
    ...(observation.orchestratorFailure === undefined
      ? {}
      : { orchestratorFailure: observation.orchestratorFailure }),
  }
  const events: NotifyEvent[] = []
  const needsHuman = detectNeedsHuman(normalized)
  if (needsHuman !== undefined) events.push(needsHuman)
  const failed = detectFailed(normalized)
  if (failed !== undefined) events.push(failed)
  const completed = detectCompleted(normalized)
  if (completed !== undefined) events.push(completed)
  const batchAdvanced = detectBatchAdvanced(normalized)
  if (batchAdvanced !== undefined) events.push(batchAdvanced)
  const orchestratorFailed = detectOrchestratorFailed(normalized)
  if (orchestratorFailed !== undefined) events.push(orchestratorFailed)
  return events
}

function detectNeedsHuman(observation: NotificationObservation): NotifyEvent | undefined {
  // `failed` is a person state too (task stage person / awaiting-human): the
  // Worker aborted or its structured Report was invalid, so a human has to
  // step in exactly as for `blocked` / `needs-decision`. It is deliberately
  // not routed through `detectFailed`, which is only the verification streak.
  const personTickets = observation.tickets.filter(ticket => !isVerificationBlocked(ticket)
    && (ticket.execution === 'blocked' || ticket.execution === 'needs-decision'
      || ticket.execution === 'failed'))
  const dispatchFailed = observation.run?.stopReason === 'dispatch-failed'
  // A draft ticket is outside the schedulable Task set: a person must approve
  // and finalise it before anything can run. It is a human-waiting state too,
  // but not an immediate blocker; the draft facts below share the one
  // needs-human event so this feature never opens a second dedupe slot.
  const draftTickets = observation.tickets
    .filter(ticket => ticket.execution === 'draft')
    .sort((left, right) => left.id.localeCompare(right.id))
  // An overall review that recorded findings left its run in needs-decision:
  // the run is not complete and a person has to decide what happens next. A
  // pass review is still the `run.completed` trigger and never lands here.
  const reviewFindings = observation.review?.verdict === 'findings'
    && observation.run?.status === 'needs-decision'
    ? observation.review
    : undefined
  if (personTickets.length === 0 && !dispatchFailed
    && draftTickets.length === 0 && reviewFindings === undefined) return undefined

  // The version is a stable snapshot of the state that needs a person: a new
  // blocked / needs-decision / failed ticket, a new execution entry on one of
  // them, or a new dispatch failure changes it (send once more), while an
  // unrelated running Worker does not.
  const ticketVersion = personTickets
    .map(ticket => `${ticket.id}@${ticket.execution}#${ticket.lastExecution ?? 0}`)
    .sort()
    .join(',')
  // Draft ids only version a draft-only state. Once a blocked / needs-decision
  // ticket, a dispatch failure or review findings gives the reminder a person
  // anchor, the draft set is context on that reminder, not a new state: adding,
  // retitling or finalising a draft must not reopen the same reminder. The
  // draft-only version still reflects the draft set (new / retitled drafts
  // notify again), which is the one prompt a draft-only feature still gets.
  const draftVersion = draftTickets
    .map(ticket => `${ticket.id}@${ticket.execution}#${ticket.lastExecution ?? 0}`
      + (ticket.title === undefined ? '' : `~${ticket.title}`))
    .sort()
    .join(',')
  // The review cycle and the explicit findings marker together version a
  // review-findings state: the same cycle stays suppressed, a new one notifies.
  const reviewVersion = reviewFindings === undefined
    ? ''
    : `review@findings@cycle-${reviewFindings.cycle ?? 'unknown'}`
  const runVersion = dispatchFailed
    ? `run@dispatch-failed@${observation.run?.updatedAt ?? 'unknown'}`
    : ''
  const personVersion = [runVersion, reviewVersion, ticketVersion]
    .filter(part => part !== '').join(';')
  const stateVersion = `needs-human:${personVersion === '' ? draftVersion : personVersion}`
  // Only the review-findings / draft states are deferred. A blocked ticket or
  // dispatch failure is still the immediate needs-human path, even when the
  // same observation also lists drafts.
  const immediate = personTickets.length > 0 || dispatchFailed
  const triggeredTickets = [...personTickets, ...draftTickets]
  const runFact = dispatchFailed
    ? {
      ...(observation.run?.status === undefined ? {} : { status: observation.run.status }),
      stopReason: observation.run?.stopReason as string,
      ...(observation.run?.stopMessage === undefined ? {} : { detail: observation.run.stopMessage }),
    }
    : (reviewFindings === undefined || observation.run === undefined
      ? undefined
      : {
        ...(observation.run.status === undefined ? {} : { status: observation.run.status }),
        ...(observation.run.stopReason === undefined ? {} : { stopReason: observation.run.stopReason }),
        ...(observation.run.stopMessage === undefined ? {} : { detail: observation.run.stopMessage }),
      })

  return {
    kind: 'run.needs-human',
    workspace: observation.workspace,
    feature: observation.feature,
    stateVersion,
    tickets: triggeredTickets.map(toEventTicket),
    ...(runFact === undefined ? {} : { run: runFact }),
    ...(reviewFindings === undefined
      ? {}
      : {
        review: {
          verdict: 'findings' as const,
          ...(reviewFindings.cycle === undefined ? {} : { cycle: reviewFindings.cycle }),
        },
      }),
    ...(immediate ? {} : { deferred: true }),
  }
}

function detectCompleted(observation: NotificationObservation): NotifyEvent | undefined {
  const review = observation.review
  if (review === undefined || review.verdict !== 'pass') return undefined
  // A dropped ticket is a human decision to cancel it, not unfinished work
  // (the same rule as feature-state's done stage): it no longer belongs to the
  // Task set, so it neither blocks completion nor needs review coverage.
  const completed = observation.tickets.filter(ticket => ticket.execution !== 'dropped')
  // At least one ticket must actually be done. An all-dropped feature delivered
  // nothing and must never produce run.completed.
  if (completed.length === 0) return undefined
  if (!completed.every(ticket => ticket.execution === 'done')) return undefined
  if (!reviewCoversEveryTicket(review, completed)) return undefined

  const cycle = review.cycle
  return {
    kind: 'run.completed',
    workspace: observation.workspace,
    feature: observation.feature,
    stateVersion: cycle === undefined ? 'completed:review-pass' : `completed:review-${cycle}`,
    // Only the tickets that count as the delivery: the dropped ones are not
    // done and must not make the rendered count claim they are.
    tickets: completed.map(toEventTicket),
    review: { verdict: 'pass', ...(cycle === undefined ? {} : { cycle }) },
  }
}

function detectBatchAdvanced(observation: NotificationObservation): NotifyEvent | undefined {
  const advance = observation.batchAdvance
  if (advance === undefined) return undefined
  const batchId = requireText(advance.batchId, 'batchId')
  const passed = advance.newlyPassed.find(item => item.workspace === observation.workspace
    && item.feature === observation.feature)
  if (passed === undefined) return undefined
  const stamp = passed.reviewPassedAt === undefined ? 'passed' : passed.reviewPassedAt
  return {
    kind: 'batch.advanced',
    workspace: observation.workspace,
    feature: observation.feature,
    stateVersion: `batch-advanced:${batchId}:${observation.feature}@${stamp}`,
    tickets: [],
    batch: {
      batchId,
      ...(passed.reviewPassedAt === undefined ? {} : { reviewPassedAt: passed.reviewPassedAt }),
    },
  }
}

function detectFailed(observation: NotificationObservation): NotifyEvent | undefined {
  const failing = observation.tickets
    .filter(ticket => ticket.execution === 'blocked' && (ticket.verificationFailures ?? 0) >= 2)
  if (failing.length === 0) return undefined
  // One feature produces one `run.failed` event per observation: the ticket
  // with the longest streak leads, and every other failing ticket is listed.
  const ordered = [...failing].sort((left, right) => {
    const difference = (right.verificationFailures ?? 0) - (left.verificationFailures ?? 0)
    return difference === 0 ? left.id.localeCompare(right.id) : difference
  })
  const primary = ordered[0]
  const since = primary.verificationFailureSince
  const suffix = since === undefined ? `${primary.verificationFailures ?? 0}` : `${since}`
  return {
    kind: 'run.failed',
    workspace: observation.workspace,
    feature: observation.feature,
    stateVersion: `failed:${primary.id}:${suffix}`,
    tickets: ordered.map(toEventTicket),
    verificationFailures: primary.verificationFailures ?? 0,
  }
}

const ORCHESTRATOR_FAILURE_KINDS: readonly OrchestratorFailureKind[] = [
  'launch-failed',
  'run-start-failed',
  'model-error',
  'report-missing',
  'contract-tag-missing',
]

/**
 * Detect the notification for the feature's open orchestrator-failure record.
 *
 * Every one of the five orchestrator-failure kinds is covered. The event is
 * separate from `run.failed` (which only reports a verification streak) and
 * carries no ticket facts: the failure belongs to the feature's orchestrator,
 * not to one Task. The state version is anchored to the record's own `kind`
 * and `at`, so re-observing the same record keeps the same version while a
 * newer failure record notifies again.
 */
function detectOrchestratorFailed(observation: NotificationObservation): NotifyEvent | undefined {
  const failure = observation.orchestratorFailure
  if (failure === undefined) return undefined
  const kind = requireOrchestratorFailureKind(failure.kind)
  const message = requireText(failure.message, 'orchestrator failure message')
  const at = requireText(failure.at, 'orchestrator failure time')
  return {
    kind: 'run.orchestrator-failed',
    workspace: observation.workspace,
    feature: observation.feature,
    stateVersion: `orchestrator-failed:${kind}:${at}`,
    tickets: [],
    orchestratorFailure: {
      kind,
      message,
      at,
      ...(failure.grantId === undefined ? {} : { grantId: failure.grantId }),
      ...(failure.orchestrator === undefined ? {} : { orchestrator: failure.orchestrator }),
    },
  }
}

function requireOrchestratorFailureKind(value: string): OrchestratorFailureKind {
  if (!(ORCHESTRATOR_FAILURE_KINDS as readonly string[]).includes(value)) {
    throw new TypeError(
      `superagent-workbench: unknown orchestrator failure kind ${JSON.stringify(value)}. `
        + `Expected one of: ${ORCHESTRATOR_FAILURE_KINDS.join(', ')}.`,
    )
  }
  return value as OrchestratorFailureKind
}

function normalizeTicket(ticket: NotificationTicketState): NotificationTicketState {
  const id = requireText(ticket.id, 'ticket id')
  const execution = requireText(ticket.execution, `execution state of ticket ${id}`)
  const failures = ticket.verificationFailures
  if (failures !== undefined && (!Number.isInteger(failures) || failures < 0)) {
    throw new TypeError(
      `superagent-workbench: verificationFailures of ticket ${id} must be a non-negative integer; `
        + `received ${JSON.stringify(failures)}.`,
    )
  }
  const since = ticket.verificationFailureSince
  if (since !== undefined && (!Number.isInteger(since) || since < 0)) {
    throw new TypeError(
      `superagent-workbench: verificationFailureSince of ticket ${id} must be a non-negative integer; `
        + `received ${JSON.stringify(since)}.`,
    )
  }
  return {
    id,
    ...(ticket.title === undefined ? {} : { title: ticket.title }),
    execution,
    ...(ticket.blockedCause === undefined ? {} : { blockedCause: ticket.blockedCause }),
    ...(ticket.file === undefined ? {} : { file: ticket.file }),
    ...(failures === undefined ? {} : { verificationFailures: failures }),
    ...(since === undefined ? {} : { verificationFailureSince: since }),
    ...(ticket.lastExecution === undefined ? {} : { lastExecution: ticket.lastExecution }),
    ...(ticket.lastExecutionStatus === undefined ? {} : { lastExecutionStatus: ticket.lastExecutionStatus }),
    ...(ticket.lastExecutionSummary === undefined ? {} : { lastExecutionSummary: ticket.lastExecutionSummary }),
    ...(ticket.lastExecutionContinuation === undefined
      ? {}
      : { lastExecutionContinuation: ticket.lastExecutionContinuation }),
    ...(ticket.lastExecutionUnresolved === undefined
      ? {}
      : { lastExecutionUnresolved: [...ticket.lastExecutionUnresolved] }),
    ...(ticket.lastExecutionNeeds === undefined
      ? {}
      : { lastExecutionNeeds: [...ticket.lastExecutionNeeds] }),
  }
}

function toEventTicket(ticket: NotificationTicketState): NotifyEventTicket {
  return {
    id: ticket.id,
    ...(ticket.title === undefined ? {} : { title: ticket.title }),
    execution: ticket.execution,
    ...(ticket.file === undefined ? {} : { file: ticket.file }),
    ...(ticket.blockedCause === undefined ? {} : { blockedCause: ticket.blockedCause }),
    ...(ticket.lastExecution === undefined ? {} : { lastExecution: ticket.lastExecution }),
    ...(ticket.lastExecutionStatus === undefined ? {} : { lastExecutionStatus: ticket.lastExecutionStatus }),
    ...(ticket.lastExecutionSummary === undefined ? {} : { lastExecutionSummary: ticket.lastExecutionSummary }),
    ...(ticket.lastExecutionContinuation === undefined
      ? {}
      : { lastExecutionContinuation: ticket.lastExecutionContinuation }),
    ...(ticket.lastExecutionUnresolved === undefined
      ? {}
      : { lastExecutionUnresolved: [...ticket.lastExecutionUnresolved] }),
    ...(ticket.lastExecutionNeeds === undefined
      ? {}
      : { lastExecutionNeeds: [...ticket.lastExecutionNeeds] }),
  }
}

/**
 * Whether the review's reviewed id set is exactly the ticket set that counts
 * for completion. The caller passes the non-dropped tickets: a cancelled
 * ticket is not reviewed, so it is neither required nor allowed in the set.
 */
function reviewCoversEveryTicket(
  review: NotificationReviewState,
  tickets: readonly NotificationTicketState[],
): boolean {
  if (review.reviewedTaskIds === undefined) return true
  const reviewed = new Set(review.reviewedTaskIds)
  if (reviewed.size !== tickets.length) return false
  return tickets.every(ticket => reviewed.has(ticket.id))
}

function entryLooksSuperseded(entry: NotificationExecutionEntryLike): boolean {
  const haystack = [
    entry.summary ?? '',
    entry.continuation ?? '',
    ...(entry.verification ?? []),
  ].join('\n')
  return /superseded/iu.test(haystack)
}

/**
 * Whether a blocked ticket is waiting for the verification gate rather than a
 * person. The explicit `blockedCause` is preferred; a known failure streak is
 * also treated as verification-blocked so a raw observation cannot turn a
 * single failed verification into a `run.needs-human`.
 */
function isVerificationBlocked(ticket: NotificationTicketState): boolean {
  if (ticket.execution !== 'blocked') return false
  if (ticket.blockedCause === 'verification-failed') return true
  return (ticket.verificationFailures ?? 0) >= 1
}

function requireText(value: string, label: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') {
    throw new TypeError(`superagent-workbench: a notification observation requires a non-empty ${label}.`)
  }
  return text
}
