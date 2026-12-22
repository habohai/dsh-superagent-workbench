/**
 * Pure Task stage derivation for `need-you`.
 *
 * `need-you` is a derived query, never a stored table: the inputs are the
 * ticket's execution state, the latest Worker Report status, and that Report's
 * structured `needs`. The classification order below is the single
 * implementation of "现在只能由人做的事" and is shared by every Task view and the
 * workspace-wide `need_you` query.
 *
 * Rule order (fixed):
 *   ended   -> execution === done (a terminal ticket is never reopened)
 *   idle    -> execution === draft (not finalised yet; never a person)
 *   working -> execution === running (a live Worker owns it; never a person)
 *   waiting -> a self-healing waiting condition is known (never a person)
 *   idle    -> execution === pending without a waiting condition
 *   person / answer  -> needs answer, status needs-decision, or state needs-decision
 *   person / blocked -> needs blocked, status blocked/failed, or state blocked/failed
 *   working -> execution === review (waiting for Host auto-integration; never a person)
 *   idle    -> any other (invalid or legacy) execution state
 *
 * `waiting` means the ticket waits for a condition that arrives on its own: a
 * ticket of the same feature finishing, a dependent feature finishing, or a
 * free Worker slot. It is checked **before** every Report-driven person rule,
 * so a ticket that also carries blocked traces is still `waiting` while its
 * condition is self-resolving. `waiting` is never a human todo: `need_you`
 * only collects `person` rows.
 *
 * `draft`, `pending`, and `running` without waiting evidence are checked before
 * any Report-driven rule so they are never classified as `person`; a draft also
 * ignores any legacy Report status or needs left on it. `review` is the
 * intermediate state after a Worker's done Report, while the Host still has to
 * integrate it: the confirmed decision need-you-review-removed-20261217 keeps
 * it out of `need_you`, so a `review` state, a done Report status, or a
 * `needs: review` declaration never produces a `person` row.
 */

import { EXECUTION_STATES, REPORT_NEEDS } from './task-tickets.js'
import type { ExecutionEntry, ExecutionState, ReportNeed, ReportStatus } from './task-tickets.js'
import type { HostLanguage } from './host-language.js'

/** The five derived Task stages. */
export const TASK_STAGES = ['person', 'working', 'waiting', 'idle', 'ended'] as const

/** One derived Task stage. */
export type TaskStage = (typeof TASK_STAGES)[number]

/** Every self-healing condition a `waiting` task can name. */
export const TASK_WAITING_ON_KINDS = ['ticket', 'feature', 'slot'] as const

/** One kind of self-healing wait condition. */
export type TaskWaitingOnKind = (typeof TASK_WAITING_ON_KINDS)[number]

/**
 * Why a Task is `waiting`, as structured data rather than prose.
 *
 * `ticket` waits for one ticket of the same feature (usually an unfinished
 * `Blocked by` entry), `feature` waits for another feature to finish, and
 * `slot` means the ticket could run but no Worker slot is free. The `ref` is
 * the ticket id / feature name; a `slot` wait has an empty ref because the
 * condition is the shared Worker capacity, not a named record.
 */
export interface TaskWaitingOn {
  kind: TaskWaitingOnKind
  ref: string
}

/** One blocker-like fact the pure waiting derivation reads. */
export interface TaskWaitingBlocker {
  /** Raw `Blocked by` text, used when the blocker did not resolve to a ticket. */
  raw: string
  /** Whether the blocker resolved to a ticket of the same feature. */
  resolved?: boolean
  /** Feature-qualified ticket id of the resolved blocker. */
  taskId?: string
  /** Execution state of the resolved blocker; `done` satisfies the wait. */
  execution?: string
}

/**
 * Facts that can make a ticket `waiting`.
 *
 * The ticket graph, the feature graph and Worker capacity are all derived
 * elsewhere; this is only the shape the Task stage turns into `waitingOn`.
 * Passing a fact does not decide readiness — it only names the self-healing
 * condition when one is already known.
 */
export interface TaskWaitingFacts {
  /** Resolved `Blocked by` entries; the first unfinished ticket wins. */
  blockedBy?: readonly TaskWaitingBlocker[]
  /** Feature this ticket waits for, when the caller already knows it. */
  feature?: string
  /** Whether this ticket is on the ready frontier right now. */
  ready?: boolean
  /** Whether a free Worker slot exists; `false` only with `ready: true` waits. */
  slotAvailable?: boolean
}

/** Mapping from a valid Worker Report status to the execution state it moves to. */
export const REPORT_STATUS_EXECUTION_STATE: Readonly<Record<ReportStatus, ExecutionState>> = {
  done: 'review',
  blocked: 'blocked',
  'needs-decision': 'needs-decision',
  failed: 'failed',
}

/**
 * Which structured `needs` value is consistent with each Report status.
 * A Report cannot declare an unrelated human need.
 */
export const REPORT_STATUS_NEEDS: Readonly<Record<ReportStatus, readonly ReportNeed[]>> = {
  done: ['review'],
  blocked: ['blocked'],
  'needs-decision': ['answer'],
  failed: ['blocked'],
}

/**
 * The Task execution state a valid Worker Report status moves to.
 * @param status - validated Worker Report status.
 * @returns the Task execution state for that Report status.
 */
export function executionStateForReportStatus(status: ReportStatus): ExecutionState {
  return REPORT_STATUS_EXECUTION_STATE[status]
}

/**
 * Whether one `## Executions` entry is a Worker Report rather than a
 * Domain Lead/integration report. Only Worker Reports contribute the Report
 * status and structured needs used for stage derivation.
 * @param entry - one execution entry.
 * @returns true for a Worker Report entry.
 */
export function isWorkerReportEntry(entry: Pick<ExecutionEntry, 'reference' | 'worker'>): boolean {
  if (typeof entry.reference === 'string' && entry.reference.startsWith('worker-session:')) return true
  const worker = typeof entry.worker === 'string' ? entry.worker.trim() : ''
  return worker !== '' && worker !== 'none'
}

/**
 * The latest Worker Report entry (highest execution number).
 * @param entries - all execution entries on the ticket.
 * @returns the latest Worker Report, or undefined when the ticket has none.
 */
export function latestWorkerReportEntry(
  entries: readonly ExecutionEntry[],
): ExecutionEntry | undefined {
  let latest: ExecutionEntry | undefined
  for (const entry of entries) {
    if (!isWorkerReportEntry(entry)) continue
    if (latest === undefined || entry.execution >= latest.execution) latest = entry
  }
  return latest
}

/** Inputs to the pure stage derivation. */
export interface TaskStageInput {
  /** Ticket `**Execution:**` value; unknown values are treated as idle. */
  execution: string
  /** Latest Worker Report status, when the ticket has one. */
  reportStatus?: string
  /** Structured needs declared by that Report. */
  needs?: readonly string[]
  /**
   * Self-healing condition this ticket waits for, when one is already known.
   * Present means the ticket is `waiting`, never `person`.
   */
  waitingOn?: TaskWaitingOn
}

/** Result of the pure stage derivation. */
export interface TaskStageResult {
  stage: TaskStage
  /** What a person still has to do; present exactly when stage is `person`. */
  waitsFor?: ReportNeed
  /** What the ticket waits for; present exactly when stage is `waiting`. */
  waitingOn?: TaskWaitingOn
}

/**
 * Validate a caller-supplied waiting condition. A malformed value never turns
 * a ticket into `waiting`: an unknown kind or a missing ticket/feature ref is
 * dropped so the existing person rules still apply.
 * @param value - candidate waiting condition.
 * @returns the normalized condition, or undefined when unusable.
 */
export function normalizeWaitingOn(value: unknown): TaskWaitingOn | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const record = value as { kind?: unknown; ref?: unknown }
  if (typeof record.kind !== 'string'
    || !(TASK_WAITING_ON_KINDS as readonly string[]).includes(record.kind)) {
    return undefined
  }
  const kind = record.kind as TaskWaitingOnKind
  const ref = typeof record.ref === 'string' ? record.ref.trim() : ''
  // A slot wait is the shared Worker capacity: it has no named record.
  if (kind !== 'slot' && ref === '') return undefined
  return { kind, ref }
}

/**
 * Derive the one self-healing condition a ticket waits for, if any.
 *
 * Order: an unfinished ticket of the same feature first (the ticket graph),
 * then a dependent feature, then the shared Worker capacity. Only `done`
 * satisfies a ticket wait; an unresolved blocker is a compliance defect, not a
 * wait, so it is skipped. This function never decides whether a run may start:
 * it only names the condition the caller already knows about.
 * @param facts - resolved blockers plus the optional feature / capacity facts.
 * @returns the structured waiting condition, or undefined when nothing waits.
 */
export function deriveWaitingOn(facts: TaskWaitingFacts): TaskWaitingOn | undefined {
  for (const blocker of facts.blockedBy ?? []) {
    if (blocker.resolved === false) continue
    if (blocker.execution === undefined || blocker.execution === 'done') continue
    // A dropped prerequisite is terminal but never satisfied: it is not a
    // self-healing wait. Cancelling a ticket cascades its dependents to
    // `blocked(prerequisite-dropped)`, which is what surfaces them to a person.
    if (blocker.execution === 'dropped') continue
    const ref = `${blocker.taskId ?? blocker.raw ?? ''}`.trim()
    if (ref !== '') return { kind: 'ticket', ref }
  }
  const feature = typeof facts.feature === 'string' ? facts.feature.trim() : ''
  if (feature !== '') return { kind: 'feature', ref: feature }
  // "Has work but no slot" is waiting too, never a separate `queued` stage.
  if (facts.ready === true && facts.slotAvailable === false) return { kind: 'slot', ref: '' }
  return undefined
}

function allowedNeed(value: unknown): value is ReportNeed {
  return typeof value === 'string' && (REPORT_NEEDS as readonly string[]).includes(value)
}

function declaredNeeds(needs: readonly string[] | undefined): Set<ReportNeed> {
  const result = new Set<ReportNeed>()
  for (const need of needs ?? []) {
    if (allowedNeed(need)) result.add(need)
  }
  return result
}

/**
 * Derive one Task stage from its execution state, latest Report status,
 * structured needs, and any known self-healing wait condition.
 *
 * `draft` (not finalised yet), `pending` without waiting evidence, and
 * `running` are never `person`. A `done` ticket is always `ended`. A known
 * `waitingOn` is `waiting` before every Report-driven person rule. A Report
 * without structured `needs` falls back to the execution state / Report status
 * so old tickets need no backfill.
 * @param input - execution, Report facts, and the optional waiting condition.
 * @returns the stage plus the wait reason (`waitsFor` for person, `waitingOn` for waiting).
 */
export function deriveTaskStage(input: TaskStageInput): TaskStageResult {
  const execution = typeof input.execution === 'string' ? input.execution : ''
  // A dropped ticket is the human decision not to build it: a terminal state
  // like done, never a person row and never dispatchable.
  if (execution === 'done' || execution === 'dropped') return { stage: 'ended' }
  // A draft is not finalised yet: legacy Report status/needs cannot make it person.
  if (execution === 'draft') return { stage: 'idle' }
  if (execution === 'running') return { stage: 'working' }
  // A self-healing wait is checked before every person rule: a ticket that also
  // carries blocked traces must not be reported as waiting for a person.
  const waitingOn = normalizeWaitingOn(input.waitingOn)
  if (waitingOn !== undefined) return { stage: 'waiting', waitingOn }
  if (execution === 'pending') return { stage: 'idle' }
  // An invalid/unknown execution state is not a trustworthy person signal.
  if (!(EXECUTION_STATES as readonly string[]).includes(execution)) return { stage: 'idle' }

  const needs = declaredNeeds(input.needs)
  const reportStatus = input.reportStatus
  if (needs.has('answer') || reportStatus === 'needs-decision' || execution === 'needs-decision') {
    return { stage: 'person', waitsFor: 'answer' }
  }
  if (needs.has('blocked')
    || reportStatus === 'blocked' || reportStatus === 'failed'
    || execution === 'blocked' || execution === 'failed') {
    return { stage: 'person', waitsFor: 'blocked' }
  }
  // `review` is the Host's automatic-integration intermediate state, never a
  // person's job: a `review` state, a done Report status, or a `needs: review`
  // declaration must not create a `person` row.
  if (execution === 'review') return { stage: 'working' }
  return { stage: 'idle' }
}

/** Structural kind of one `need-you` row: a real ticket or derived run state. */
export type NeedYouRowKind = 'derived' | 'ticket'

/**
 * Why one `blocked` Task is blocked, when the ticket can tell.
 *
 * `verification-failed` means the Host's post-integration verification gate
 * blocked the Task: only a verification re-run is needed and the Worker is
 * never dispatched again. `integration-conflict` means a merge conflict
 * stopped integration: the merge was aborted, the Task's own commits are
 * preserved, and a person must resolve the conflict before the integration can
 * be requeued. `prerequisite-dropped` means a prerequisite was cancelled: the
 * condition can never become true, so the Task must be redefined or cancelled
 * by the Domain Lead instead of waiting. A `blocked` Task without any marker
 * (for example a Worker's own blocked Report) has no cause here.
 */
export type TaskBlockedCause =
  | 'verification-failed'
  | 'integration-conflict'
  | 'prerequisite-dropped'

/**
 * Guidance category of one `need-you` row. The ticket categories match the
 * Client's `NeedYouKind` plus the Host-only `conflict` category, which the
 * Client falls back to `blocked` for; `derived` covers every synthetic row
 * derived from the run / orchestrator / contract-tag records,
 * `repair-request` covers a major repair request awaiting approval, and
 * `authorization` is the reserved human category for a run-authority grant /
 * revoke or batch authorization awaiting a human decision (its row producer is
 * a later ticket).
 */
export const NEED_YOU_HINT_KINDS = [
  'needs-decision',
  'blocked',
  'conflict',
  'prerequisite-dropped',
  'failed',
  'review',
  'derived',
  'repair-request',
  'authorization',
] as const

/** Guidance category of one `need-you` row. */
export type NeedYouHintKind = (typeof NEED_YOU_HINT_KINDS)[number]

/** Who should act on one `need-you` row. */
export type NeedYouOwner = 'human' | 'domain-lead'

/**
 * The one place a `need-you` row's kind decides its owner.
 *
 * `human` is reserved for the three decisions only a person can make:
 * `needs-decision`, a major `repair-request`, and an authorization row.
 * Everything else is the Domain Lead's own work. The row carries the derived
 * `owner` field; no row producer declares an owner by hand.
 */
export const NEED_YOU_OWNER_BY_KIND: Readonly<Record<NeedYouHintKind, NeedYouOwner>> = {
  'needs-decision': 'human',
  'repair-request': 'human',
  authorization: 'human',
  blocked: 'domain-lead',
  conflict: 'domain-lead',
  'prerequisite-dropped': 'domain-lead',
  failed: 'domain-lead',
  review: 'domain-lead',
  derived: 'domain-lead',
}

/**
 * The owner of one `need-you` row, derived from its guidance kind.
 * @param kind - the row's `NeedYouHintKind`.
 * @returns `human` for the three human-only decisions, else `domain-lead`.
 */
export function needYouOwner(kind: NeedYouHintKind): NeedYouOwner {
  return NEED_YOU_OWNER_BY_KIND[kind]
}

/** One-sentence "why a person + what to do" copy, per Host language. */
const NEED_YOU_ROW_HINTS: Record<HostLanguage, Record<NeedYouHintKind, string>> = {
  en: {
    'needs-decision': 'Answer in this conversation; the ticket returns to pending after the answer.',
    blocked: 'Resolve it, or change the ticket and rerun.',
    conflict: 'Resolve the merge conflict first, then requeue the integration (requeue_integration).',
    'prerequisite-dropped': 'Its prerequisite was cancelled, so it can never run: redefine the ticket or cancel it too.',
    failed: 'Fix the failure, or change the ticket and rerun.',
    review: 'Review it in this conversation.',
    derived: 'From the run record; a retry or the next run clears it.',
    'repair-request': 'A major repair request needs your approval; approve or reject it in this conversation.',
    authorization: 'Authorizing adds this feature to the Portfolio Controller run-authority scope, so the controller will auto-start a run and dispatch these tickets. You can revoke it at any time; revoking only blocks new starts and does not stop runs already in progress. The row disappears after authorizing.',
  },
  zh: {
    'needs-decision': '在对话里回答即可；回答后票会回到 pending。',
    blocked: '处置（resolve），或改票后重跑。',
    conflict: '先解合并冲突，再用 requeue_integration 把票推回待集成。',
    'prerequisite-dropped': '前置票已取消，这张票永远无法开跑：请重新定义它，或一并取消。',
    failed: '修复失败原因，或改票后重跑。',
    review: '在本会话里验收即可。',
    derived: '来自 run 记录，重跑或下一次 run 会自动清除。',
    'repair-request': '一条 major 修复请求需要你审批；在对话里批准或拒绝即可。',
    authorization: '授权会把这个 feature 加进总控 run 权限的所选范围，总控就会自动开 run 并派发这些票。授权可随时撤销；撤销只挡新开工，不会停掉在跑的 run。授权后这行会消失。',
  },
}

/**
 * The guidance text for one `need-you` row.
 * @param kind - guidance category.
 * @param language - Host language; the Client's dictionary is not read here.
 * @returns one sentence the Client may render verbatim.
 */
export function needYouRowHint(kind: NeedYouHintKind, language: HostLanguage = 'en'): string {
  return NEED_YOU_ROW_HINTS[language][kind]
}

/**
 * Classify one person-stage ticket row for guidance. `waitsFor` alone merges
 * blocked and failed; the ticket execution state tells them apart, and a
 * recorded conflict-class blocked cause gets the dedicated "resolve the
 * conflict first" hint. This mirrors the Client's fallback so a Host hint and
 * the Client copy say the same thing for an older Host.
 * @param task - the row's wait reason, execution state, and blocked cause.
 * @returns the guidance category of a ticket row.
 */
export function needYouTicketKind(
  task: { waitsFor?: string; execution?: string; blockedCause?: TaskBlockedCause },
): Exclude<NeedYouHintKind, 'derived' | 'repair-request'> {
  if (task.waitsFor === 'answer') return 'needs-decision'
  if (task.waitsFor === 'review') return 'review'
  if (task.execution === 'failed') return 'failed'
  if (task.blockedCause === 'integration-conflict') return 'conflict'
  if (task.blockedCause === 'prerequisite-dropped') return 'prerequisite-dropped'
  return 'blocked'
}

/** Id prefix of the derived run-needs-decision row in `need-you`. */
export const RUN_NEEDS_DECISION_ROW_PREFIX = 'run-needs-decision:'

/** Input for the pure run-needs-decision need-you row derivation. */
export interface RunNeedsDecisionNeedYouInput {
  /** Feature whose delegated run stopped on review findings. */
  feature: string
  /** Human-readable reason, naming the recorded review file. */
  message: string
  /** Host language for the row hint; defaults to English. */
  language?: HostLanguage
}

/** One derived `need-you` row for a run stopped at `needs-decision`. */
export interface RunNeedsDecisionNeedYouRow {
  id: string
  feature: string
  title: string
  waitsFor: 'answer'
  message: string
  /** This row is derived run state, never a ticket. */
  rowKind: 'derived'
  /** One-sentence "why a person + what to do" guidance. */
  hint: string
}

/**
 * Derive the run-needs-decision row of `need-you`: the overall review recorded
 * findings, so the run is not complete and a person must decide how to resolve
 * them. The row is synthetic — it uses the derived id prefix instead of a
 * ticket number and never creates a Task ticket or touches ticket files.
 * @param input - feature and human-readable reason.
 * @returns the row text and the `answer` wait reason.
 */
export function runNeedsDecisionNeedYouRow(
  input: RunNeedsDecisionNeedYouInput,
): RunNeedsDecisionNeedYouRow {
  const message = input.message.trim() === ''
    ? `Run for feature ${input.feature} needs a decision: the overall review recorded findings.`
    : input.message
  return {
    id: `${RUN_NEEDS_DECISION_ROW_PREFIX}${input.feature}`,
    feature: input.feature,
    title: message,
    waitsFor: 'answer',
    message,
    rowKind: 'derived',
    hint: needYouRowHint('derived', input.language),
  }
}

/** Id prefix of the derived run-dispatch-failed row in `need-you`. */
export const RUN_DISPATCH_FAILED_ROW_PREFIX = 'run-dispatch-failed:'

/** One derived `need-you` row for a run that stopped before dispatch. */
export interface RunDispatchFailedNeedYouRow {
  id: string
  feature: string
  title: string
  waitsFor: 'blocked'
  message: string
  /** This row is derived run state, never a ticket. */
  rowKind: 'derived'
  /** One-sentence "why a person + what to do" guidance. */
  hint: string
}

/** Input for the pure run-dispatch-failed need-you row derivation. */
export interface RunDispatchFailedNeedYouInput {
  /** Feature whose run stopped because a Task could not be prepared. */
  feature: string
  /** The run's stopMessage, naming what the person must clear. */
  message: string
  /** Host language for the row hint; defaults to English. */
  language?: HostLanguage
}

/**
 * Derive the run-dispatch-failed row of `need-you`: the run stopped before a
 * Worker was dispatched (for example because a requirement worktree is not
 * clean), so no ticket entered a person stage. The row carries the run's
 * stopMessage so a person can see what to commit or clean without reading
 * git status by hand. The row is synthetic and never creates a Task ticket.
 * @param input - feature and the run's stopMessage.
 * @returns the row text and the `blocked` wait reason.
 */
export function runDispatchFailedNeedYouRow(
  input: RunDispatchFailedNeedYouInput,
): RunDispatchFailedNeedYouRow {
  const message = input.message.trim() === ''
    ? `Run for feature ${input.feature} stopped before dispatch and could not prepare a Task.`
    : input.message
  return {
    id: `${RUN_DISPATCH_FAILED_ROW_PREFIX}${input.feature}`,
    feature: input.feature,
    title: message,
    waitsFor: 'blocked',
    message,
    rowKind: 'derived',
    hint: needYouRowHint('derived', input.language),
  }
}

/** Input for validating a structured `needs` value against the ticket. */
export interface ReportNeedsConflictInput {
  needs?: readonly ReportNeed[]
  reportStatus: ReportStatus
  /** Current `**Execution:**` value of the ticket being reported on. */
  execution: string
}

/**
 * Id prefix of the derived orchestrator-failure row in `need-you`. The row is
 * not a ticket: it is derived from the plugin-owned orchestrator failure state
 * and only exists while that failure is open.
 */
export const ORCHESTRATOR_FAILURE_ROW_PREFIX = 'orchestrator-failure:'

/**
 * The owner of a derived `need-you` row. Derived rows belong to the Domain
 * Lead, except a real orchestrator failure (`orchestrator-failure:<feature>`):
 * that row is a person's decision and enters 待你处理. The
 * `orchestrator-report-missing:` and `contract-tag-missing:` derived rows keep
 * the Domain Lead owner.
 * @param id - the derived row id, for example `orchestrator-failure:demo`.
 * @returns `human` only for the `orchestrator-failure:` row, else
 * `needYouOwner('derived')`.
 */
export function derivedNeedYouRowOwner(id: string): NeedYouOwner {
  return id.startsWith(ORCHESTRATOR_FAILURE_ROW_PREFIX)
    ? 'human'
    : needYouOwner('derived')
}

/**
 * Id prefix of the derived `orchestrator-report-missing` row in `need-you`.
 * The row is not a ticket: it exists only while the Host has recorded that an
 * orchestrator finished without a valid `SUPERAGENT_REPORT` line.
 */
export const ORCHESTRATOR_REPORT_MISSING_ROW_PREFIX = 'orchestrator-report-missing:'

/** Id prefix of the derived contract-tag-missing row in `need-you`. */
export const CONTRACT_TAG_MISSING_ROW_PREFIX = 'contract-tag-missing:'

/** Input for the pure contract-tag-missing need-you row derivation. */
export interface ContractTagMissingNeedYouInput {
  /** Feature whose run start was refused. */
  feature: string
  /** Readable refusal naming the contract repository and the missing tag. */
  message: string
  /** Host language for the row hint; defaults to English. */
  language?: HostLanguage
}

/** One derived `need-you` row for a run start refused over a contract tag. */
export interface ContractTagMissingNeedYouRow {
  id: string
  feature: string
  title: string
  waitsFor: 'blocked'
  message: string
  /** This row is derived run state, never a ticket. */
  rowKind: 'derived'
  /** One-sentence "why a person + what to do" guidance. */
  hint: string
}

/**
 * Derive the contract-tag-missing row of `need-you`: a run start was refused
 * because the Workspace repository table records no existing contract tag for
 * a contract repository the plan references. The row is synthetic — its id
 * uses the derived prefix instead of a ticket number and no ticket file is
 * written. It disappears only when the tag is supplied or changed and a later
 * run starts successfully.
 * @param input - feature and the readable refusal message.
 * @returns the row text and the `blocked` wait reason (human handling).
 */
export function contractTagMissingNeedYouRow(
  input: ContractTagMissingNeedYouInput,
): ContractTagMissingNeedYouRow {
  const message = input.message.trim() === ''
    ? `Run for feature ${input.feature} did not start: a referenced contract repository has no usable contract tag.`
    : input.message
  return {
    id: `${CONTRACT_TAG_MISSING_ROW_PREFIX}${input.feature}`,
    feature: input.feature,
    title: message,
    waitsFor: 'blocked',
    message,
    rowKind: 'derived',
    hint: needYouRowHint('derived', input.language),
  }
}

/**
 * Id prefix of the derived `authorization` row in `need-you`: one feature
 * whose next run is not authorized yet, so only a person can decide to grant
 * or revoke its run authority.
 */
export const AUTHORIZATION_ROW_PREFIX = 'authorization:'

/** One ready Task that witnesses why a feature needs a run. */
export interface AuthorizationReadyTask {
  /** Ready Task id (`<feature>/<number>`). */
  id: string
  /** The ticket title, so the row names what the ready work is. */
  title?: string
  /** Optional one-line "what to build" excerpt from the ticket body. */
  whatToBuild?: string
}

/** Input for the pure authorization need-you row derivation. */
export interface AuthorizationNeedYouInput {
  /** Feature whose next run still needs a human authorization decision. */
  feature: string
  /**
   * Ready Tasks that witness why the feature needs a run; may be empty. A bare
   * id string stays accepted and renders just the id.
   */
  ready?: readonly (string | AuthorizationReadyTask)[]
  /** Host language for the row hint and title; defaults to English. */
  language?: HostLanguage
}

/** One derived `need-you` row for a feature whose next run is not authorized. */
export interface AuthorizationNeedYouRow {
  id: string
  feature: string
  title: string
  waitsFor: 'blocked'
  message: string
  /** This row is derived authorization state, never a ticket. */
  rowKind: 'derived'
  /** One-sentence "why a person + what to do" guidance. */
  hint: string
}

/** Longest one-line "what to build" excerpt an authorization row quotes. */
const AUTHORIZATION_WHAT_TO_BUILD_LIMIT = 160

/** Collapse a ticket text to one readable line. */
function authorizationOneLine(value: string | undefined): string {
  return (value ?? '').replace(/\s+/gu, ' ').trim()
}

/** One ready Task's display text: id, title, and an optional what-to-build. */
function authorizationReadyTaskText(task: AuthorizationReadyTask, language: HostLanguage): string {
  const id = task.id.trim()
  const title = authorizationOneLine(task.title)
  if (title === '') return id
  const base = `${id} — ${title}`
  const whatToBuild = authorizationOneLine(task.whatToBuild)
  if (whatToBuild === '') return base
  const excerpt = whatToBuild.length <= AUTHORIZATION_WHAT_TO_BUILD_LIMIT
    ? whatToBuild
    : `${whatToBuild.slice(0, AUTHORIZATION_WHAT_TO_BUILD_LIMIT - 1)}…`
  return language === 'zh'
    ? `${base}（要做什么：${excerpt}）`
    : `${base} (what to build: ${excerpt})`
}

/**
 * Derive the `authorization` row of `need-you`.
 *
 * The row is a derived authorization todo, never a ticket: it exists for one
 * feature that needs a run (a ready pending Task, a reviewed Task awaiting
 * integration, or a verification-failed blocked Task) while no effective
 * authorization covers it. The caller proves "needs a run and has no active
 * run authority / pending batch item / active run grant", and the row
 * disappears by itself as soon as one of those sources covers the feature.
 * The row title names the ready Tasks by id and title (plus a one-line
 * what-to-build) so a person sees what the decision is about; the hint carries
 * what authorizing does, the revocable boundary and the row-disappears line.
 * @param input - feature, ready Tasks and Host language.
 * @returns the row text and the `blocked` wait reason.
 */
export function authorizationNeedYouRow(
  input: AuthorizationNeedYouInput,
): AuthorizationNeedYouRow {
  const ready = (input.ready ?? [])
    .map(item => (typeof item === 'string' ? { id: item } : item))
    .filter(item => item.id.trim() !== '')
  const readyText = ready
    .map(item => authorizationReadyTaskText(item, input.language ?? 'en'))
    .join('; ')
  const reason = input.language === 'zh'
    ? ready.length === 0
      ? `feature ${input.feature} 需要一次 run，但当前没有覆盖它的授权。`
      : `feature ${input.feature} 需要一次 run，但当前没有覆盖它的授权。就绪的 Task：${readyText}。`
    : ready.length === 0
      ? `Feature ${input.feature} needs a run, but no authorization covers it.`
      : `Feature ${input.feature} needs a run, but no authorization covers it. Ready Task(s): ${readyText}.`
  const guidance = needYouRowHint('authorization', input.language)
  const message = input.language === 'zh'
    ? `${reason} 请授予或撤销该 feature 的 run 权限。${guidance}`
    : `${reason} Grant or revoke the run authority for this feature. ${guidance}`
  return {
    id: `${AUTHORIZATION_ROW_PREFIX}${input.feature}`,
    feature: input.feature,
    title: message,
    waitsFor: 'blocked',
    message,
    rowKind: 'derived',
    hint: needYouRowHint('authorization', input.language),
  }
}

/** Input for the pure orchestrator-failure need-you row derivation. */
export interface OrchestratorFailureNeedYouInput {
  /** Feature the orchestrator was trying to run. */
  feature: string
  /** How the orchestrator failed: launch, run start, or model error. */
  kind: string
  /** Human-readable reason reported by the orchestrator failure record. */
  message: string
  /** Host language for the row hint; defaults to English. */
  language?: HostLanguage
}

/** One derived `need-you` row for an orchestrator that could not run. */
export interface OrchestratorFailureNeedYouRow {
  id: string
  feature: string
  title: string
  waitsFor: 'blocked'
  message: string
  /** This row is derived run state, never a ticket. */
  rowKind: 'derived'
  /** One-sentence "why a person + what to do" guidance. */
  hint: string
}

/**
 * Derive the orchestrator-failure row of `need-you`: an orchestrator that
 * could not start or hit a model error is a person's problem (re-authorize or
 * retry), never an `idle` or `ended` ticket. The row is synthetic — it uses
 * the derived id prefix instead of a ticket number and never touches the
 * ticket files.
 * @param input - feature, failure kind, and message.
 * @returns the row text and the `blocked` wait reason.
 */
export function orchestratorFailureNeedYouRow(
  input: OrchestratorFailureNeedYouInput,
): OrchestratorFailureNeedYouRow {
  if (input.kind === 'contract-tag-missing') {
    return contractTagMissingNeedYouRow({
      feature: input.feature,
      message: input.message,
      ...(input.language === undefined ? {} : { language: input.language }),
    })
  }
  if (input.kind === 'report-missing') {
    const message = `Orchestrator report missing for feature ${input.feature}: ${input.message} `
      + 'The orchestrator finished without a valid SUPERAGENT_REPORT line. Re-authorize or retry the run.'
    return {
      id: `${ORCHESTRATOR_REPORT_MISSING_ROW_PREFIX}${input.feature}`,
      feature: input.feature,
      title: message,
      waitsFor: 'blocked',
      message,
      rowKind: 'derived',
      hint: needYouRowHint('derived', input.language),
    }
  }
  const message = `Orchestrator failed for feature ${input.feature} (${input.kind}): ${input.message} `
    + 'Re-authorize or retry the run.'
  return {
    id: `${ORCHESTRATOR_FAILURE_ROW_PREFIX}${input.feature}`,
    feature: input.feature,
    title: message,
    waitsFor: 'blocked',
    message,
    rowKind: 'derived',
    hint: needYouRowHint('derived', input.language),
  }
}

/**
 * Reject a structured `needs` value that conflicts with the Report status or
 * the ticket execution state. An absent/empty `needs` is always consistent.
 *
 * A Report with needs may be recorded only while the ticket is `running` (the
 * Worker is about to submit it) or already in the execution state its Report
 * status maps to. A `done` ticket is terminal and is never reopened.
 * @param input - the needs, Report status, and current execution state.
 * @returns a human-readable conflict reason, or undefined when consistent.
 */
export function conflictingReportNeeds(input: ReportNeedsConflictInput): string | undefined {
  const needs = input.needs ?? []
  if (needs.length === 0) return undefined
  const allowed = REPORT_STATUS_NEEDS[input.reportStatus]
  for (const need of needs) {
    if (!allowed.includes(need)) {
      return `Report needs ${JSON.stringify(need)} conflicts with Report status ${JSON.stringify(input.reportStatus)}: `
        + `a ${input.reportStatus} Report may only declare needs ${allowed.map(value => JSON.stringify(value)).join(', ')}. `
        + 'Use answer with needs-decision, review with done, and blocked with blocked or failed.'
    }
  }
  const target = REPORT_STATUS_EXECUTION_STATE[input.reportStatus]
  if (input.execution !== 'running' && input.execution !== target) {
    return `Report needs ${needs.map(value => JSON.stringify(value)).join(', ')} conflict with ticket execution state `
      + `${JSON.stringify(input.execution)}: a ${input.reportStatus} Report may only declare needs while the ticket is `
      + `running or ${target}. A Report cannot reopen or reclassify the ticket.`
  }
  return undefined
}
