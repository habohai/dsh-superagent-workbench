/**
 * Deterministic detection of the notification events a human still needs.
 *
 * The Host owns "when to tell a human"; the model never decides. This module
 * turns one observation of a feature's durable state into zero or more events
 * from exactly four kinds (`run.needs-human`, `run.completed`,
 * `run.orchestrator-failed`, `run.lifecycle`). Everything the Domain Lead owns
 * is process noise and yields nothing (human-friendly-notifications/01):
 *
 * - `blocked` / `failed` tickets (a failed Worker report is the Domain Lead's
 *   retry decision, not a human decision),
 * - unfinalised `draft` tickets,
 * - a `dispatch-failed` run,
 * - a post-integration verification failure (including the second and later
 *   failures of one streak),
 * - a batch advancing (`batch.advanced`).
 *
 * `needs-decision` is a human event only after the Domain Lead explicitly
 * escalates (human-friendly-notifications/02): a Worker reporting
 * `needs-decision` is the Domain Lead's cue to answer it itself, and the ticket
 * state alone never notifies. The Domain Lead escalates by writing a durable
 * human decision request (`src/human-decisions.ts`) with a human-readable title
 * and exactly four lines; the observation carries the feature's open requests
 * and each one becomes its own `run.needs-human` event. A request whose ticket
 * has left `needs-decision` produces nothing.
 *
 * The second escalation source is the derived `authorization` need-you row
 * (human-friendly-notifications/05): the observer resolves it with the same
 * predicates as the row (the feature needs a run, carries a spec, and no
 * effective authorization covers it), and the system writes the four lines
 * from that scope. Those requests are gated by that authorization fact instead
 * of by a ticket; once an authorization covers the feature, the person
 * revoked it, or the feature needs no run, the same record produces no event.
 *
 * An open `major` repair request that carries the Portfolio Controller's
 * written title and four lines is a third escalation source
 * (human-friendly-notifications/06). It produces its own `run.needs-human`
 * event with the same written shape, versioned by the request id and the
 * written block's `version`; a routine request, a settled request and a major
 * request without a complete written block produce nothing, and the technical
 * fields (`phenomenon` / `evidence`) are never rendered.
 *
 * A new overall-review `findings` conclusion is an interrupt notice on the
 * same `run.lifecycle` kind (feishu-human-loop/02), never a new event kind and
 * never a `run.needs-human` card. It is its own lifecycle phase, `findings`,
 * whose stable dedupe identity is the recorded review cycle:
 * `run-lifecycle:review:findings:cycle-<cycle>`. The latest recorded review is
 * the only authority: a `pass` (delivered by `run.completed`) or a findings
 * record superseded by a newer pass never produces a findings event, and a
 * repeated observation or Host restart re-derives the same version so the
 * existing `needsSend`/`markSent` dedupe keeps it silent while a newer findings
 * cycle notifies once more. One observation produces at most one interrupt:
 * when the run stopped because of those same findings
 * (`needs-decision` / `review-findings`), the findings notice is the one
 * message and the generic stop milestone is not added; when the run stopped
 * for another reason the single interrupt carries that stop fact alongside
 * the findings conclusion and keeps a version per `(findings cycle, run stop)`
 * so every other stop covered by 01 still notifies. An open
 * `run.orchestrator-failed` record already expresses the interrupt and keeps
 * its short alert as the only message, exactly as it suppresses the generic
 * terminal milestone; a `run.completed` delivery stays the only terminal
 * message of a pass.
 *
 * `run.completed` is a delivery result, not a progress report
 * (human-friendly-notifications/04). It is detected only when the overall
 * review passed, every counted ticket is done, and the Domain Lead has written
 * a durable delivery title + summary (`src/delivery-notes.ts`). Without that
 * record detection produces no event at all, so the Host can never fall back
 * to a feature directory name, a ticket id or an automatic summary. The event
 * carries only the two written values; the renderer turns them into three
 * lines. `run.orchestrator-failed` (the five durable orchestrator-failure
 * kinds) stays a short system-level alert.
 *
 * Detection is a pure function of the state the Host already keeps (Task
 * tickets, the run record, the recorded overall review and the explicit
 * orchestrator-failure row). The run record is part of the observation for
 * later tickets but no current trigger reads it. Detection is deliberately
 * re-entrant: a Host restart that re-observes the same state again produces
 * the same event with the same `stateVersion`, and the `needsSend`/`markSent`
 * dedupe then suppresses the second send. The version is derived from durable
 * state (a request id plus its explicit version), never from a clock, so it
 * survives a restart.
 *
 * A feature may also carry one optional, Domain-Lead-maintained human-readable
 * display title in the header of `.scratch/<feature>/spec.md`
 * (`**Display title:** text`). The observer reads it into the observation's
 * `displayTitle` and every detected event carries it so the renderer can prefer
 * it over an internal name. It is display-only: it never enters a state
 * version, a dedupe key, a trigger, a subscription, an authorization decision
 * or any scheduling rule, and a missing, blank or unreadable field simply
 * yields an event without it. The written titles of a delivery, a human
 * decision request and a major repair request stay untouched in their own
 * fields and keep precedence over this display hint.
 *
 * Rendering and sending are ticket 02's other halves (`notification-send.ts`);
 * coalescing, rate limiting and quiet hours live in the policy and quiet-hours
 * modules and are not implemented here.
 */

import { HUMAN_DECISION_SOURCE_KINDS } from './human-decisions.js'
import type { HumanDecisionRequest, HumanDecisionSourceKind } from './human-decisions.js'
import { readRepairRequestHuman } from './repair-requests.js'
import type { RepairRequest } from './repair-requests.js'
import type { NotifyEventKind } from './notification-store.js'
import type { OrchestratorFailureKind } from './orchestrator.js'

/**
 * One Task ticket's notification-relevant state.
 *
 * Only `needs-decision` tickets trigger a human notification; the other fields
 * are carried so the nearest-human template and the interactive card can name
 * the ticket, its state and the question the Domain Lead recorded.
 */
export interface NotificationTicketState {
  /** Task ticket id, e.g. `02-event-detection-and-template-send`. */
  id: string
  /** Ticket title, rendered as-is in the template. */
  title?: string
  /** Persistent `**Execution:**` state (`pending`, `needs-decision`, `done`, …). */
  execution: string
  /**
   * Why a `blocked` ticket is blocked, when the Host's ticket view reports it.
   * Detection no longer reacts to it (a blocked ticket is Domain-Lead-owned),
   * but the ticket facts still carry it for the shared card template.
   */
  blockedCause?: string
  /** Workspace-relative ticket file (`.scratch/<feature>/issues/<n>-<slug>.md`). */
  file?: string
  /** Latest execution entry number; versions a person-stage ticket state. */
  lastExecution?: number
  /** Status of the latest execution entry (`needs-decision`, …). */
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

/**
 * The run record facts the observation carries.
 *
 * `run.lifecycle` versions its notices by `grantId` (preferred) or by
 * `startedAt` for legacy records that predate grants; a record with neither is
 * ignored rather than crashing or inventing an identity. The observer also
 * keeps assembling these facts for the shared needs-human template.
 */
export interface NotificationRunState {
  /** Persisted `WorkspaceRunStatus`, when a run record exists. */
  status?: string
  /** Run grant that authorized this run; the preferred stable run identity. */
  grantId?: string
  /** ISO time the run started; the legacy run identity when `grantId` is absent. */
  startedAt?: string
  /** Why a stopped run stopped (`dispatch-failed`, `verification-failed`, …). */
  stopReason?: string
  /** Readable stop message; rendered as the "what happened" detail. */
  stopMessage?: string
  /** Run record update time. */
  updatedAt?: string
}

/** The recorded overall review facts detection reads. */
export interface NotificationReviewState {
  verdict: 'pass' | 'findings'
  /**
   * Review cycle number: the stable anchor of the `run.completed` state
   * version for a pass and of the `run.lifecycle` findings interrupt version
   * for a findings conclusion.
   */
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

/**
 * The written title and four lines every human-facing request renders.
 *
 * A needs-decision escalation and a major repair request carry the same five
 * values and nothing else, so the Markdown body and the card are rendered from
 * one shape regardless of who wrote it.
 */
export interface NotificationWrittenRequest {
  /** Stable request id, also the dedupe item. */
  id: string
  /** Explicit version; a written-text update bumps it and notifies once more. */
  version: number
  /**
   * Which source wrote the request, when it has one. A needs-decision and an
   * authorization request carry it; a major repair request does not.
   */
  source?: HumanDecisionSourceKind
  /** Same value under the 07 name, kept for callers that read it. */
  sourceKind?: HumanDecisionSourceKind
  /** Feature-qualified Task ticket id the request names; never rendered in the body. */
  task?: string
  /** Stable conversation handle; present only for a conversation question. */
  topic?: string
  /** Human-readable title; the message heading. */
  title: string
  /** Line 1: what the person must decide. */
  decide: string
  /** Line 2: why this needs the person now. */
  whyNow: string
  /** Line 3: the recommendation of whoever wrote the request. */
  recommendation: string
  /** Line 4: how the person can reply. */
  howToReply: string
}

/**
 * One escalated human decision request, as detection sees it.
 *
 * Only the fields the notification needs travel here. The stored record also
 * keeps a source reference and detail data (`src/human-decisions.ts`); neither
 * is rendered in the message, so a later "see details" entry never leaks a
 * ticket id, a Worker or a stack trace into the notification body.
 */
export interface NotificationHumanDecisionState extends NotificationWrittenRequest {
  /**
   * Which source wrote the request. A `needs-decision` request is gated on its
   * ticket still being `needs-decision`; an `authorization` request
   * (human-friendly-notifications/05) is gated on the observation's
   * `authorization` fact instead.
   */
  source?: HumanDecisionSourceKind
  sourceKind?: HumanDecisionSourceKind
}

/**
 * The derived authorization need of one feature (human-friendly-notifications/05).
 *
 * The observer resolves it with the same predicates as the `authorization`
 * `need_you` row and hands the answer to detection. `needed: false` is the
 * explicit "no new notification": an effective authorization covers the
 * feature, the person revoked it, or the feature needs no run right now.
 */
export interface NotificationAuthorizationState {
  /** True exactly when the feature needs a run and no effective authorization covers it. */
  needed: boolean
}

/**
 * One open `major` repair request with the Portfolio Controller's written text,
 * as detection sees it (human-friendly-notifications/06).
 *
 * The request's technical fields stay in the ledger: only the written title and
 * four lines travel here, so the message can never name a directory, a ticket
 * id, a Worker, a UUID, a raw error or a tool name.
 */
export interface NotificationRepairRequestState extends NotificationWrittenRequest {
  task: string
}

/** One observation of everything the three events depend on. */
export interface NotificationObservation {
  /** Absolute Workspace root. */
  workspace: string
  /** Feature directory name under `.scratch/`. */
  feature: string
  /**
   * Optional human-readable display title read from the header of the
   * feature's `spec.md` (`**Display title:** text`). Absent when the field is
   * missing, blank or unreadable. Display only: never part of a state version,
   * dedupe key, trigger or scheduling decision, and never a replacement for a
   * delivery / human decision / major repair written title.
   */
  displayTitle?: string
  /** Every Task ticket of the feature. */
  tickets: readonly NotificationTicketState[]
  /** The feature's escalated human decision requests; absent means none. */
  humanDecisions?: readonly NotificationHumanDecisionState[]
  /**
   * The derived authorization need of this feature, when the observer could
   * resolve it. Absent means the question could not be answered, and then no
   * authorization request notifies (fail closed).
   */
  authorization?: NotificationAuthorizationState
  /**
   * The feature's open `major` repair requests that carry a complete written
   * title + four lines; absent means none. A request without that block and
   * every routine request are absent here and never notify.
   */
  majorRepairRequests?: readonly NotificationRepairRequestState[]
  /** The feature's run record, when one exists. */
  run?: NotificationRunState
  /** The latest recorded overall review, when one exists. */
  review?: NotificationReviewState
  /** The feature's open orchestrator-failure record, when one exists. */
  orchestratorFailure?: NotificationOrchestratorFailureState
  /**
   * The Domain Lead's written delivery title + summary, when one exists.
   *
   * Absent means the feature has no delivery text yet: a passing review then
   * produces no `run.completed` event and therefore no message.
   */
  deliverySummary?: NotificationDeliverySummaryState
}

/**
 * The two human-written values a delivery notification renders.
 *
 * No ticket fact, feature name, status list or count is part of it: the message
 * is exactly a heading plus three lines, two of which are fixed copy.
 */
export interface NotificationDeliverySummaryState {
  /** Human-readable heading. */
  title: string
  /** One sentence saying what was delivered. */
  summary: string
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

/** The run facts a needs-human event may carry. */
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

/** The two written values carried by a `run.completed` delivery event. */
export interface NotifyEventDeliveryFact {
  title: string
  summary: string
}

/** The orchestrator-failure facts carried by a `run.orchestrator-failed` event. */
export interface NotifyEventOrchestratorFailureFact {
  kind: OrchestratorFailureKind
  message: string
  at: string
  grantId?: string
  orchestrator?: string
}

/**
 * The phases of the key run milestone carried by a `run.lifecycle` event.
 *
 * `findings` is the overall-review findings interrupt (feishu-human-loop/02),
 * carried by the same kind so it reuses the same immediate send path, quiet
 * hours and dedupe without adding an event kind.
 */
export type RunLifecyclePhase = 'started' | 'completed' | 'stopped' | 'needs-decision' | 'findings'

/**
 * The run facts carried by a `run.lifecycle` event.
 *
 * `started` and `completed` are pure progress: they take the existing quiet
 * hours / coalescing window / dedupe / rate-limit path. `stopped`,
 * `needs-decision` and `findings` are interrupt notices: they take the
 * existing immediate path (still subject to quiet-hours `allow`) and carry no
 * buttons. `findings` additionally carries the review cycle that anchors its
 * dedupe identity; when the same observation also stopped the run for another
 * reason, `stopReason` / `detail` carry that stop fact in the same one message.
 */
export interface NotifyEventRunLifecycleFact {
  phase: RunLifecyclePhase
  /** Review cycle of the findings conclusion. Present on a `findings` interrupt. */
  cycle?: number
  /**
   * Why the run stopped or needs a decision, when the record recorded one.
   * On a `findings` interrupt this is present only when the run also stopped
   * for a different reason than those findings.
   */
  stopReason?: string
  /** Readable stop detail, when the record recorded one. */
  detail?: string
}

/** The recorded overall review a `findings` interrupt is derived from. */
interface FindingsReviewFact {
  verdict: 'findings'
  cycle?: number
}

/** One detected notification event, ready for rendering and dedupe. */
export interface NotifyEvent {
  /** One of the four sendable kinds. */
  kind: NotifyEventKind
  workspace: string
  feature: string
  /**
   * Optional human-readable display title from the feature's `spec.md`
   * (`**Display title:** text`), for the renderer to prefer over an internal
   * name. Absent when the spec has no usable title. Display only: it is not
   * part of `stateVersion`, `itemKey`, the event kind, any trigger or any
   * dedupe/subscription/authorization rule, and it never overwrites the written
   * `delivery.title`, `humanDecision.title` or `majorRepair.title`.
   */
  displayTitle?: string
  /**
   * Deterministic state version for `(chat, workspace, feature, kind)` dedupe.
   * The same observed state always yields the same string.
   */
  stateVersion: string
  /** Ticket facts: the triggering tickets of a needs-human event. */
  tickets: readonly NotifyEventTicket[]
  /** Present on the legacy `run.needs-human` template; no current trigger sets it. */
  run?: NotifyEventRunFact
  /** Present on a `run.lifecycle` event: which run milestone this notice is for. */
  lifecycle?: NotifyEventRunLifecycleFact
  /** Present on a `run.completed` event. */
  review?: NotifyEventReviewFact
  /**
   * Present on a `run.completed` event: the Domain Lead's written delivery
   * title and one-sentence summary. The renderer emits only these plus fixed
   * result / action lines, so no internal name, ticket id or statistic appears.
   */
  delivery?: NotifyEventDeliveryFact
  /** Present on a `run.orchestrator-failed` event. */
  orchestratorFailure?: NotifyEventOrchestratorFailureFact
  /**
   * Present on the `run.needs-human` event of an escalated decision request.
   * The renderer emits the written title plus the four lines and nothing else;
   * a legacy event without it (an old queued snapshot) keeps the 04 template.
   */
  humanDecision?: NotificationHumanDecisionState
  /**
   * Present on the `run.needs-human` event of one open `major` repair request
   * that carries the Portfolio Controller's written title + four lines. It is
   * the same written shape as `humanDecision`; the renderer and the card read
   * whichever is present, so both sources stay one message shape.
   */
  majorRepair?: NotificationRepairRequestState
  /**
   * Dedupe item inside one event kind: each human decision request is its own
   * message, so `(chat, workspace, feature, kind)` alone would overwrite the
   * slot of the previous request and re-send it. Absent for every other event,
   * which keeps the spec's four-tuple dedupe key.
   */
  itemKey?: string
  /**
   * Reserved: keeps a human-waiting event on the coalescing-window /
   * quiet-hours pending path instead of the immediate needs-human path.
   * No observation sets it today (the deferred states were unfinalised drafts
   * and overall-review findings, which no longer notify), but the policy, the
   * store and the interactive-card layer still understand the flag.
   */
  deferred?: boolean
}

/** The subset of `ExecutionEntry` the ticket adapter reads. */
export interface NotificationExecutionEntryLike {
  execution: number
  status: string
  summary?: string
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
 * Build one ticket's notification state from the ticket view the Host already
 * reads for readiness and `need_you`.
 * @param view - parsed Task ticket view.
 * @returns the ticket's notification state.
 */
export function notificationTicketState(view: NotificationTicketViewLike): NotificationTicketState {
  const id = requireText(view.id, 'ticket id')
  const entries = [...(view.executionEntries ?? [])]
    .sort((left, right) => left.execution - right.execution)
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
 * The fixed evaluation order is `run.needs-human`, `run.completed`,
 * `run.orchestrator-failed`, `run.lifecycle`. An observation that matches no
 * trigger returns an empty array; process noise and every Domain-Lead-owned
 * state never synthesize an event.
 * @param observation - the feature state the Host just observed.
 * @returns the events to consider, possibly empty.
 */
export function detectNotificationEvents(observation: NotificationObservation): NotifyEvent[] {
  const workspace = requireText(observation.workspace, 'workspace')
  const feature = requireText(observation.feature, 'feature')
  const tickets = observation.tickets.map(ticket => normalizeTicket(ticket))
  const displayTitle = normalizeDisplayTitle(observation.displayTitle)
  const normalized: NotificationObservation = {
    workspace,
    feature,
    ...(displayTitle === undefined ? {} : { displayTitle }),
    tickets,
    ...(observation.run === undefined ? {} : { run: observation.run }),
    ...(observation.review === undefined ? {} : { review: observation.review }),
    ...(observation.orchestratorFailure === undefined
      ? {}
      : { orchestratorFailure: observation.orchestratorFailure }),
    ...(observation.humanDecisions === undefined
      ? {}
      : { humanDecisions: observation.humanDecisions.map(normalizeHumanDecision) }),
    ...(observation.authorization === undefined
      ? {}
      : { authorization: { needed: observation.authorization.needed === true } }),
    ...(observation.majorRepairRequests === undefined
      ? {}
      : { majorRepairRequests: observation.majorRepairRequests.map(normalizeRepairRequest) }),
    ...(observation.deliverySummary === undefined
      ? {}
      : { deliverySummary: normalizeDeliverySummary(observation.deliverySummary) }),
  }
  const events: NotifyEvent[] = []
  events.push(...detectNeedsHuman(normalized))
  const completed = detectCompleted(normalized)
  if (completed !== undefined) events.push(completed)
  const orchestratorFailed = detectOrchestratorFailed(normalized)
  if (orchestratorFailed !== undefined) events.push(orchestratorFailed)
  events.push(...detectRunLifecycle(normalized, {
    completedExpressed: completed !== undefined,
    orchestratorFailureExpressed: orchestratorFailed !== undefined,
  }))
  return events
}

/**
 * Adapt one stored human decision request to the observation shape.
 *
 * @param request - the durable record.
 * @returns only the fields detection and rendering read.
 */
export function notificationHumanDecisionState(
  request: HumanDecisionRequest,
): NotificationHumanDecisionState {
  return {
    id: requireText(request.id, 'human decision id'),
    version: requireDecisionVersion(request.version),
    source: requireSource(request.source.kind),
    sourceKind: requireSource(request.source.kind),
    ...(request.task === undefined ? {} : { task: requireText(request.task, 'human decision task') }),
    ...(request.topic === undefined ? {} : { topic: requireText(request.topic, 'human decision topic') }),
    title: requireText(request.title, 'human decision title'),
    decide: requireText(request.decide, 'human decision decide line'),
    whyNow: requireText(request.whyNow, 'human decision why-now line'),
    recommendation: requireText(request.recommendation, 'human decision recommendation line'),
    howToReply: requireText(request.howToReply, 'human decision how-to-reply line'),
  }
}

/**
 * The human-waiting events of one observation: exactly one per escalated human
 * decision request whose ticket is currently `needs-decision`.
 *
 * A ticket that only reports `needs-decision` (a Worker Report, a Domain Lead
 * state write) is not a notification: the Domain Lead answers it itself. Only
 * an explicit request recorded through the DL's `request_human_decision` entry
 * turns it into a message. A request whose ticket has moved on produces
 * nothing, and every request is its own event (one message per request, never
 * merged into a progress summary).
 *
 * The version is `needs-human:<request id>@v<version>`: re-observing the same
 * record is suppressed by the existing dedupe, while a new record or a text
 * update (new version) notifies once more.
 */
function detectNeedsHuman(observation: NotificationObservation): NotifyEvent[] {
  const events: NotifyEvent[] = []
  const tickets = new Map(
    observation.tickets
      .filter(ticket => ticket.execution === 'needs-decision')
      .map(ticket => [ticket.id, ticket] as const),
  )
  // The two sources are gated differently: a needs-decision request needs its
  // ticket to still be needs-decision, while the authorization request
  // (human-friendly-notifications/05) needs the feature to still be
  // unauthorized. `needed: false` and an absent fact both suppress it.
  const authorizationNeeded = observation.authorization?.needed === true
  const decisions = [...(observation.humanDecisions ?? [])]
    .filter(decision => (decision.source === 'authorization' || decision.sourceKind === 'authorization'
      ? authorizationNeeded
      : decision.source === 'conversation' || decision.sourceKind === 'conversation'
        ? true
        : decision.task !== undefined && tickets.has(decision.task)))
    .sort((left, right) => left.id.localeCompare(right.id))
  for (const decision of decisions) {
    events.push({
      kind: 'run.needs-human',
      workspace: observation.workspace,
      feature: observation.feature,
      ...displayTitleField(observation),
      stateVersion: `needs-human:${decision.id}@v${decision.version}`,
      itemKey: `decision:${decision.id}`,
      // The message is the written title plus the four lines; no ticket fact
      // is attached, so no technical field can leak into the rendered body and
      // a legacy interactive card has no ticket item to draw.
      tickets: [],
      humanDecision: {
        ...writtenValues(decision),
        source: decision.source ?? decision.sourceKind ?? 'needs-decision',
        sourceKind: decision.source ?? decision.sourceKind ?? 'needs-decision',
      },
    })
  }
  // An open major repair request is notified because it already carries the
  // controller's written title + four lines. It never depends on a ticket
  // state: the request itself is the source, and settling it removes the row.
  const repairs = [...(observation.majorRepairRequests ?? [])]
    .sort((left, right) => left.id.localeCompare(right.id))
  for (const request of repairs) {
    events.push({
      kind: 'run.needs-human',
      workspace: observation.workspace,
      feature: observation.feature,
      ...displayTitleField(observation),
      stateVersion: `needs-human:repair:${request.id}@v${request.version}`,
      itemKey: `repair:${request.id}`,
      tickets: [],
      majorRepair: { ...writtenValues(request), task: request.task },
    })
  }
  return events
}

/** The five written values of one request, without any source-specific field. */
function writtenValues(request: NotificationWrittenRequest): NotificationWrittenRequest {
  return {
    id: request.id,
    version: request.version,
    ...(request.task === undefined ? {} : { task: request.task }),
    ...(request.topic === undefined ? {} : { topic: request.topic }),
    title: request.title,
    decide: request.decide,
    whyNow: request.whyNow,
    recommendation: request.recommendation,
    howToReply: request.howToReply,
  }
}

/**
 * Adapt one stored repair request to the observation shape, or undefined when
 * it must not notify.
 *
 * Only an `open` `major` request with a complete written block qualifies. The
 * technical fields are never read, so a request without the block cannot leak
 * a raw excerpt into a message; a status change needs no extra work because the
 * caller passes only open requests.
 * @param request - the durable record.
 * @returns only the fields detection and rendering read, or undefined.
 */
export function notificationRepairRequestState(
  request: RepairRequest,
): NotificationRepairRequestState | undefined {
  if (request.risk !== 'major' || request.status !== 'open') return undefined
  const human = readRepairRequestHuman(request)
  if (human === undefined) return undefined
  const workspace = typeof request.workspace === 'string' ? request.workspace.trim() : ''
  const feature = typeof request.feature === 'string' ? request.feature.trim() : ''
  if (workspace === '' || feature === '') return undefined
  return {
    id: requireText(request.id, 'repair request id'),
    version: requireDecisionVersion(human.version),
    task: qualifiedRepairTask(feature, request.task),
    title: requireText(human.title, 'repair request title'),
    decide: requireText(human.decide, 'repair request decide line'),
    whyNow: requireText(human.whyNow, 'repair request why-now line'),
    recommendation: requireText(human.recommendation, 'repair request recommendation line'),
    howToReply: requireText(human.howToReply, 'repair request how-to-reply line'),
  }
}

/**
 * The feature-qualified ticket of one repair request.
 *
 * `requestRepair` accepts both `<NN>` and `<feature>/<NN>`; the card detail view
 * names the ticket once, so a value that already carries the feature prefix is
 * kept as written.
 */
function qualifiedRepairTask(feature: string, task: string): string {
  const text = requireText(task, 'repair request task')
  return text.startsWith(`${feature}/`) ? text : `${feature}/${text}`
}

/**
 * The written request one needs-human event renders, whichever source it came
 * from. Undefined means a legacy ticket-shaped snapshot, which keeps the 04
 * template.
 * @param event - one detected event.
 * @returns the written title and four lines, or undefined.
 */
export function writtenHumanRequest(event: NotifyEvent): NotificationWrittenRequest | undefined {
  return event.humanDecision ?? event.majorRepair
}

/**
 * Detect the feature's delivery completion.
 *
 * The event exists only when the Domain Lead wrote a delivery title + summary
 * (human-friendly-notifications/04): the message is their two values plus two
 * fixed lines, never an automatic summary of tickets or directories. A pass
 * without that record is not silently turned into a progress report; the
 * delivery message simply waits until the Domain Lead writes the text, and the
 * same review-cycle state version is then still unsent.
 */
function detectCompleted(observation: NotificationObservation): NotifyEvent | undefined {
  const review = observation.review
  if (review === undefined || review.verdict !== 'pass') return undefined
  const delivery = observation.deliverySummary
  if (delivery === undefined) return undefined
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
    ...displayTitleField(observation),
    stateVersion: cycle === undefined ? 'completed:review-pass' : `completed:review-${cycle}`,
    // No ticket facts: the delivery message must not name a ticket, a count or
    // a status list. The written title + summary are the whole content.
    tickets: [],
    review: { verdict: 'pass', ...(cycle === undefined ? {} : { cycle }) },
    delivery: { title: delivery.title, summary: delivery.summary },
  }
}

/**
 * The suspended states a run moves through inside one started grant.
 * A `running` / `waiting-integration` / `waiting-review` round-trip is still
 * the same run and must never produce a second start notice.
 */
const RUN_LIFECYCLE_WAITING_STATUSES: readonly string[] = ['waiting-integration', 'waiting-review']

/**
 * Detect the key run milestone notifications (feishu-human-loop/01) and the
 * overall-review findings interrupt carried on the same kind
 * (feishu-human-loop/02).
 *
 * The run's state version is anchored to its stable identity, `grantId` first
 * and `startedAt` for legacy records that only have the latter. A record with
 * neither identity is ignored for run milestones: a legacy record without
 * enough fields must never crash detection or invent a run to notify about.
 * The waiting states produce nothing for the run itself, and a terminal
 * already expressed by `run.completed` or `run.orchestrator-failed` is left to
 * those notices instead of duplicating it with the generic end notice.
 *
 * A recorded findings verdict contributes the `findings` interrupt regardless
 * of the run record (the review conclusion is its own authoritative fact).
 * When a run milestone and the findings interrupt fall on the same observation
 * they still produce at most one interrupt: the findings notice absorbs the
 * same-fact `needs-decision` / `review-findings` stop, or carries another stop
 * reason in the same message under a version that also names that stop so a
 * later, different stop is never suppressed. Pure-progress milestones
 * (`started` / `completed`) are not interrupts and remain alongside it.
 */
function detectRunLifecycle(
  observation: NotificationObservation,
  expressed: { completedExpressed: boolean; orchestratorFailureExpressed: boolean },
): NotifyEvent[] {
  const review = observation.review
  // The latest recorded review is the only authority. A pass is delivery
  // (`run.completed`), never findings, and no findings interrupt is added when
  // a terminal already has its own notice.
  const findings: FindingsReviewFact | undefined = review !== undefined
    && review.verdict === 'findings'
    && !expressed.completedExpressed
    && !expressed.orchestratorFailureExpressed
    ? review as FindingsReviewFact
    : undefined
  const findingsOnly = (): NotifyEvent[] => findings === undefined
    ? []
    : [findingsInterrupt(observation, findings)]

  const run = observation.run
  if (run === undefined) return findingsOnly()
  const status = typeof run.status === 'string' ? run.status.trim() : ''
  if (status === '') return findingsOnly()
  const grantId = typeof run.grantId === 'string' ? run.grantId.trim() : ''
  const startedAt = typeof run.startedAt === 'string' ? run.startedAt.trim() : ''
  const identity = grantId !== ''
    ? `grant:${grantId}`
    : (startedAt !== '' ? `started:${startedAt}` : '')
  const stopReason = typeof run.stopReason === 'string' ? run.stopReason.trim() : ''
  const detail = typeof run.stopMessage === 'string' ? run.stopMessage.trim() : ''

  if (status === 'running') {
    // Pure progress is not an interrupt: a recovered run still announces its
    // start while a new findings cycle (if any) keeps its own interrupt slot.
    return identity === ''
      ? findingsOnly()
      : [...findingsOnly(), runMilestone(observation, identity, 'started', stopReason, detail)]
  }
  if (RUN_LIFECYCLE_WAITING_STATUSES.includes(status)) return findingsOnly()
  if (status !== 'completed' && status !== 'stopped' && status !== 'needs-decision') return findingsOnly()

  if (expressed.completedExpressed || expressed.orchestratorFailureExpressed) return findingsOnly()

  if (findings !== undefined) {
    if (status === 'completed') {
      // A terminal progress milestone is not the interrupt: keep both facts.
      return identity === ''
        ? [findingsInterrupt(observation, findings)]
        : [
          findingsInterrupt(observation, findings),
          runMilestone(observation, identity, 'completed', stopReason, detail),
        ]
    }
    if (stopReason === 'review-findings') {
      // The run stopped because of these very findings: one findings notice
      // carries the fact instead of also sending the generic stop milestone.
      return [findingsInterrupt(observation, findings)]
    }
    // The run stopped for another reason in the same observation: still only
    // one interrupt message, which names the findings conclusion plus that
    // stop fact. Its version also names the run stop, so the findings cycle
    // alone never swallows another stop's coverage.
    return [findingsInterrupt(observation, findings, identity === ''
      ? { stopReason, detail }
      : { stopIdentity: `${identity}:${status}`, stopReason, detail })]
  }

  if (identity === '') return []
  return [runMilestone(observation, identity, status, stopReason, detail)]
}

/** One plain `run.lifecycle` milestone of a run, with its stop facts when any. */
function runMilestone(
  observation: NotificationObservation,
  identity: string,
  phase: RunLifecyclePhase,
  stopReason: string,
  detail: string,
): NotifyEvent {
  // Every run milestone is its own dedupe item: a start notice and a terminal
  // notice of the same run must never overwrite each other's sent version
  // when the buffered progress notice leaves after the immediate interrupt.
  const version = `run-lifecycle:${identity}:${phase}`
  return {
    kind: 'run.lifecycle',
    workspace: observation.workspace,
    feature: observation.feature,
    ...displayTitleField(observation),
    stateVersion: version,
    itemKey: version,
    tickets: [],
    lifecycle: {
      phase,
      ...(stopReason === '' ? {} : { stopReason }),
      ...(detail === '' ? {} : { detail }),
    },
  }
}

/**
 * The one interrupt for a recorded overall-review findings conclusion.
 *
 * Its stable identity is the review cycle, so repeating the observation, a
 * Host restart or re-reading the same record keeps the same version while a
 * new findings cycle gets a new one. When the same observation also stopped
 * the run for a different reason, that stop fact travels in the same event
 * and the version also names the run stop: one interrupt for this
 * observation, and no other stop of 01 is ever folded away or deduped under
 * the findings cycle alone.
 */
function findingsInterrupt(
  observation: NotificationObservation,
  review: FindingsReviewFact,
  stop?: { stopIdentity?: string; stopReason: string; detail: string },
): NotifyEvent {
  const cycle = typeof review.cycle === 'number' && Number.isFinite(review.cycle)
    ? review.cycle
    : undefined
  const base = `run-lifecycle:review:findings${cycle === undefined ? '' : `:cycle-${cycle}`}`
  const version = stop?.stopIdentity === undefined ? base : `${base}:stop:${stop.stopIdentity}`
  const stopReason = stop?.stopReason ?? ''
  const detail = stop?.detail ?? ''
  return {
    kind: 'run.lifecycle',
    workspace: observation.workspace,
    feature: observation.feature,
    ...displayTitleField(observation),
    stateVersion: version,
    itemKey: version,
    tickets: [],
    lifecycle: {
      phase: 'findings',
      ...(cycle === undefined ? {} : { cycle }),
      ...(stopReason === '' ? {} : { stopReason }),
      ...(detail === '' ? {} : { detail }),
    },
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
 * Every one of the five orchestrator-failure kinds is covered. It is a
 * system-level failure (the Host could not start or run the orchestrator), not
 * a Task failure, and carries no ticket facts: the failure belongs to the
 * feature's orchestrator, not to one Task. The state version is anchored to
 * the record's own `kind` and `at`, so re-observing the same record keeps the
 * same version while a newer failure record notifies again.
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
    ...displayTitleField(observation),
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

/**
 * How many physical lines at the top of a spec are searched for the display
 * title. The field belongs to the spec header; anything further down is body
 * text and never becomes a title.
 */
export const DISPLAY_TITLE_HEADER_LINES = 20

/** The exact, case-sensitive label a display-title line starts with. */
const DISPLAY_TITLE_LABEL = '**Display title:**'

/**
 * Parse the optional display title from the header of one `spec.md`.
 *
 * Only the top/header region is read: the scan stops at the first level-2 (or
 * deeper) Markdown heading (`## …`) and after at most
 * {@link DISPLAY_TITLE_HEADER_LINES} physical lines. Only the first line that
 * starts with the exact label `**Display title:**` is considered; its value is
 * the rest of that same line, trimmed. A value that continues on following
 * lines is never joined into the title, and a label with no value on its own
 * line yields no title. The function is pure and read-only: it never writes a
 * spec or creates a file, and the field has no effect on the spec's budget,
 * dependency parsing or scheduling.
 * @param specContent - whole `spec.md` content.
 * @returns the trimmed single-line title, or undefined when there is none.
 */
export function parseDisplayTitle(specContent: string): string | undefined {
  if (typeof specContent !== 'string') return undefined
  // A leading BOM (or CRLF line endings) must not hide the first line.
  const lines = specContent.replace(/^\uFEFF/u, '').split(/\r?\n/u)
  const limit = Math.min(lines.length, DISPLAY_TITLE_HEADER_LINES)
  for (let index = 0; index < limit; index += 1) {
    const line = lines[index] ?? ''
    if (/^ {0,3}#{2,}(?:\s|$)/u.test(line)) break
    if (!line.trimStart().startsWith(DISPLAY_TITLE_LABEL)) continue
    const value = line.trimStart().slice(DISPLAY_TITLE_LABEL.length).trim()
    return value === '' ? undefined : value
  }
  return undefined
}

/**
 * The display title of one observation, trimmed; blank or non-string input
 * means no title. Kept separate from `requireText`: a display title is
 * optional and must never throw or suppress an event.
 */
function normalizeDisplayTitle(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text === '' ? undefined : text
}

/**
 * The optional `displayTitle` field every event carries from its observation.
 * Absent when the observation has no title, so an event without one keeps the
 * exact shape it had before the field existed.
 */
function displayTitleField(observation: NotificationObservation): { displayTitle?: string } {
  return observation.displayTitle === undefined ? {} : { displayTitle: observation.displayTitle }
}

function normalizeDeliverySummary(
  delivery: NotificationDeliverySummaryState,
): NotificationDeliverySummaryState {
  return {
    title: requireText(delivery.title, 'delivery summary title'),
    summary: requireText(delivery.summary, 'delivery summary text'),
  }
}

function normalizeHumanDecision(
  decision: NotificationHumanDecisionState,
): NotificationHumanDecisionState {
  const source = requireSource(decision.sourceKind ?? decision.source ?? 'needs-decision')
  return {
    id: requireText(decision.id, 'human decision id'),
    version: requireDecisionVersion(decision.version),
    source,
    sourceKind: source,
    ...(decision.task === undefined ? {} : { task: requireText(decision.task, 'human decision task') }),
    ...(decision.topic === undefined ? {} : { topic: requireText(decision.topic, 'human decision topic') }),
    title: requireText(decision.title, 'human decision title'),
    decide: requireText(decision.decide, 'human decision decide line'),
    whyNow: requireText(decision.whyNow, 'human decision why-now line'),
    recommendation: requireText(decision.recommendation, 'human decision recommendation line'),
    howToReply: requireText(decision.howToReply, 'human decision how-to-reply line'),
  }
}

function normalizeRepairRequest(
  request: NotificationRepairRequestState,
): NotificationRepairRequestState {
  return {
    id: requireText(request.id, 'repair request id'),
    version: requireDecisionVersion(request.version),
    task: requireText(request.task, 'repair request task'),
    title: requireText(request.title, 'repair request title'),
    decide: requireText(request.decide, 'repair request decide line'),
    whyNow: requireText(request.whyNow, 'repair request why-now line'),
    recommendation: requireText(request.recommendation, 'repair request recommendation line'),
    howToReply: requireText(request.howToReply, 'repair request how-to-reply line'),
  }
}

function normalizeTicket(ticket: NotificationTicketState): NotificationTicketState {
  const id = requireText(ticket.id, 'ticket id')
  const execution = requireText(ticket.execution, `execution state of ticket ${id}`)
  return {
    id,
    ...(ticket.title === undefined ? {} : { title: ticket.title }),
    execution,
    ...(ticket.blockedCause === undefined ? {} : { blockedCause: ticket.blockedCause }),
    ...(ticket.file === undefined ? {} : { file: ticket.file }),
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

function requireSource(value: HumanDecisionSourceKind): HumanDecisionSourceKind {
  if (!(HUMAN_DECISION_SOURCE_KINDS as readonly string[]).includes(value)) {
    throw new TypeError(
      'superagent-workbench: a human decision notification requires the source `needs-decision` or '
        + '`authorization`.',
    )
  }
  return value
}

function requireDecisionVersion(value: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new TypeError(
      'superagent-workbench: a human decision request requires a positive integer version.',
    )
  }
  return value
}

function requireText(value: string, label: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') {
    throw new TypeError(`superagent-workbench: a notification observation requires a non-empty ${label}.`)
  }
  return text
}
