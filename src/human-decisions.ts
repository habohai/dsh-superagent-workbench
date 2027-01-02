/**
 * Durable "human decision request" model (human-friendly-notifications/02).
 *
 * A Worker reporting `needs-decision` is the Domain Lead's cue to answer the
 * question itself; it is not a human notification. Only when the Domain Lead
 * cannot decide does it escalate through `superagent_task`'s
 * `request_human_decision` action and write this record: one human-readable
 * title plus exactly four lines
 *
 * 1. what you need to decide,
 * 2. why this needs you now,
 * 3. my recommendation,
 * 4. how you can reply,
 *
 * plus a source and optional detail data for a later "see details" view.
 *
 * Two sources share this one record (human-friendly-notifications/07):
 *
 * - `needs-decision`: a Task ticket that is currently `needs-decision`; the id
 *   is derived from `(workspace, feature, task)`, and the request notifies only
 *   while that ticket still waits for the decision.
 * - `conversation`: a question the Domain Lead asks a person directly in the
 *   session ("open a repair ticket?", "change the scope?"). There is no ticket
 *   and no ticket state is touched; the id is derived from
 *   `(workspace, feature, topic)`, where `topic` is the stable handle the
 *   Domain Lead chooses for that question. Only the explicit
 *   `request_human_decision` call creates such a request: ordinary conversation
 *   text is never recognized and never notifies.
 *
 * The notification is rendered from this record alone: the ticket id, the
 * Worker, UUIDs, stack traces and tool names are never part of the message.
 * A system-written authorization request names the feature and the titles of
 * its ready tickets (never their ids or paths) so a person can decide without
 * opening the details; the other sources carry only the written text.
 * Writing or updating the record never changes a ticket's `**Execution:**`
 * state, a run or an authorization.
 *
 * Storage is its own plugin data file (`human-decisions.json`) with the same
 * `version: 1` shape and serialized read-modify-write + temporary-file-rename
 * convention as `notifications.json`. An update keeps the id and bumps
 * `version` only when the human-facing text changed; the notification dedupe
 * keys on `id@version`, so re-observing one record is sent once and a real text
 * update is sent once more.
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import type { HostLanguage } from './host-language.js'

/** Shape version of `human-decisions.json`. */
export const HUMAN_DECISION_STATE_VERSION = 1

/** Longest human-readable title accepted for one request. */
export const HUMAN_DECISION_TITLE_LIMIT = 120

/** Longest single line accepted for each of the four body lines. */
export const HUMAN_DECISION_LINE_LIMIT = 600

/**
 * Structured choices a written decision may carry
 * (notification-experience/07).
 *
 * The legacy four lines stay mandatory and keep their own version semantics;
 * `options` is an additive, optional description of the concrete choices a
 * person can make. Each option maps to exactly one of the three existing
 * callback semantics (`act` / `decline` / `hold`), so a later card renderer can
 * show concrete labels without inventing new callback kinds. Records written
 * before this field existed simply have no `options`, and nothing is inferred
 * or filled in for them.
 */

/** Fewest structured options a written decision may carry. */
export const HUMAN_DECISION_OPTIONS_MIN = 2

/** Most structured options a written decision may carry. */
export const HUMAN_DECISION_OPTIONS_MAX = 3

/** Longest stable option id accepted inside one request. */
export const HUMAN_DECISION_OPTION_ID_LIMIT = 64

/** Longest short option label accepted inside one request. */
export const HUMAN_DECISION_OPTION_LABEL_LIMIT = 40

/** Longest optional one-sentence consequence accepted for one option. */
export const HUMAN_DECISION_OPTION_CONSEQUENCE_LIMIT = 200

/** The three existing callback semantics an option's `role` may name. */
export const HUMAN_DECISION_OPTION_ROLES = ['act', 'decline', 'hold'] as const

/** Callback semantics one structured option maps to. */
export type HumanDecisionOptionRole = (typeof HUMAN_DECISION_OPTION_ROLES)[number]

/** One concrete choice shown for a written decision. */
export interface HumanDecisionOption {
  /** Stable id inside one request; referenced by `recommendedOptionId`. */
  id: string
  /** Short human-readable label, written in the Host output language. */
  label: string
  /** Which existing callback semantics choosing this option carries. */
  role: HumanDecisionOptionRole
  /** Optional one-sentence consequence of choosing this option. */
  consequence?: string
}

/** Optional structured choices and the recommended option of one request. */
export interface HumanDecisionSelection {
  /** Two or three concrete choices; absent on legacy records. */
  options?: HumanDecisionOption[]
  /** Stable id of the recommended option; must name one of `options` when present. */
  recommendedOptionId?: string
}

/** Source kind of a `needs-decision` Task ticket the Domain Lead escalated. */
export const HUMAN_DECISION_NEEDS_DECISION_KIND = 'needs-decision' as const

/** Source kind of a question the Domain Lead asks a person in the session. */
export const HUMAN_DECISION_CONVERSATION_KIND = 'conversation' as const

/** Source kind of the system-written authorization request (human-friendly-notifications/05). */
export const HUMAN_DECISION_AUTHORIZATION_KIND = 'authorization' as const

/** Original name of the authorization source kind. */
export const AUTHORIZATION_DECISION_SOURCE_KIND = HUMAN_DECISION_AUTHORIZATION_KIND

/** Synthetic task id of the system-written authorization request. */
export const AUTHORIZATION_DECISION_TASK = 'authorization'

/** Every source a human decision request may come from. */
export const HUMAN_DECISION_SOURCE_KINDS = [
  HUMAN_DECISION_NEEDS_DECISION_KIND,
  HUMAN_DECISION_CONVERSATION_KIND,
  HUMAN_DECISION_AUTHORIZATION_KIND,
] as const

/** Original name of the `needs-decision` source kind, kept for imports. */
export const HUMAN_DECISION_SOURCE_KIND = HUMAN_DECISION_NEEDS_DECISION_KIND

/** Longest stable conversation handle accepted for one question. */
export const HUMAN_DECISION_TOPIC_LIMIT = 200

/** The three sources one request may come from. */
export type HumanDecisionSourceKind =
  | typeof HUMAN_DECISION_NEEDS_DECISION_KIND
  | typeof HUMAN_DECISION_CONVERSATION_KIND
  | typeof HUMAN_DECISION_AUTHORIZATION_KIND

/** An escalation of a Task ticket that is currently `needs-decision`. */
export interface NeedsDecisionHumanDecisionSource {
  kind: typeof HUMAN_DECISION_NEEDS_DECISION_KIND
  /** Feature-qualified Task ticket id (`<feature>/<NN>`). */
  task: string
  /** Ticket title at escalation time, for the later detail view. */
  title?: string
}

/**
 * A question the Domain Lead asks a person directly in the session.
 *
 * It belongs to no ticket: nothing about a ticket, a run or a grant is read or
 * written. `topic` is the stable handle of the question, so a later call with
 * the same topic updates this request instead of creating a second one.
 */
export interface ConversationHumanDecisionSource {
  kind: typeof HUMAN_DECISION_CONVERSATION_KIND
  /** Stable conversation handle chosen by the Domain Lead. */
  topic: string
}

/** The system-written authorization request of one feature. */
export interface AuthorizationHumanDecisionSource {
  kind: typeof HUMAN_DECISION_AUTHORIZATION_KIND
  /** Synthetic task id (`authorization`); the decision is about the feature's run scope. */
  task: string
  /** Title recorded at write time, for the later detail view. */
  title?: string
}

/** Where a human decision request came from. */
export type HumanDecisionSource =
  | NeedsDecisionHumanDecisionSource
  | ConversationHumanDecisionSource
  | AuthorizationHumanDecisionSource

/**
 * Detail data captured when the Domain Lead wrote the request.
 *
 * Nothing here is rendered in the notification body; it exists so a later
 * "see details" entry can explain the ticket without re-reading it. It
 * deliberately carries no Worker id, session id or stack trace.
 */
export interface HumanDecisionDetails {
  /**
   * Execution state at escalation time; set only by a `needs-decision`
   * escalation, because a conversation question has no ticket execution.
   */
  execution?: string
  /**
   * Optional one-line supplementary note the Domain Lead wrote for the detail
   * view. It is never part of the notification body.
   */
  note?: string
  /** Number of the ticket's latest execution entry at escalation time. */
  lastExecution?: number
  /** Status of that entry. */
  lastExecutionStatus?: string
  /** One-sentence summary of that entry. */
  summary?: string
  /** Continuation guidance of that entry. */
  continuation?: string
  /** Unresolved items of that entry. */
  unresolved?: readonly string[]
  /** Structured human needs of that entry (`answer` / `review` / `blocked`). */
  needs?: readonly string[]
  /** Workspace-relative ticket file, for the later detail view. */
  file?: string
  /** Feature-qualified Task ids the authorization would let run (detail only). */
  scope?: readonly string[]
}

/** One durable human decision request. */
export interface HumanDecisionRequest {
  /** Stable id derived from the ticket id or the conversation topic. */
  id: string
  /** Absolute Workspace root the request belongs to. */
  workspace: string
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** Feature-qualified Task ticket id; present only for a `needs-decision` escalation. */
  task?: string
  /** Stable conversation handle; present only for a conversation question. */
  topic?: string
  /** Human-readable title; the notification heading. */
  title: string
  /** Line 1: what the person must decide. */
  decide: string
  /** Line 2: why this needs the person now. */
  whyNow: string
  /** Line 3: the Domain Lead's recommendation. */
  recommendation: string
  /** Line 4: how the person can reply (at most three options). */
  howToReply: string
  /**
   * Optional structured choices (2–3 concrete options). Absent on records
   * written before notification-experience/07 and never inferred for them.
   */
  options?: HumanDecisionOption[]
  /** Optional stable id of the recommended option within `options`. */
  recommendedOptionId?: string
  /** Where the request came from: a needs-decision ticket or a conversation topic. */
  source: HumanDecisionSource
  /** Optional detail data for the details view; never rendered in the message. */
  details?: HumanDecisionDetails
  /** Starts at 1 and increments only when the human-facing text changes. */
  version: number
  /** ISO time the record was created. */
  createdAt: string
  /** ISO time the record was last updated. */
  updatedAt: string
}

/** The whole `human-decisions.json` shape. */
export interface HumanDecisionState {
  version: typeof HUMAN_DECISION_STATE_VERSION
  /** Requests keyed by their stable id. */
  requests: Record<string, HumanDecisionRequest>
}

/**
 * The facts the "see details" message of a decision card is rendered from
 * (human-friendly-notifications/03).
 *
 * The main card carries only the written title and the four lines; the detail
 * view is the one place that names the ticket number, repeats the escalation's
 * handling record and, for an authorization request, lists the complete
 * `details.scope`. The written text of an authorization request already names
 * the feature and ready ticket titles, but never a ticket number or path.
 */
export interface HumanDecisionDetailFacts {
  /** Human-readable title; the detail heading. */
  title: string
  /** Which source the request came from; the detail view labels an authorization scope. */
  kind?: HumanDecisionSourceKind
  /** Feature-qualified ticket number, e.g. `demo/03-decide`; absent for a conversation question. */
  task?: string
  /** Stable conversation handle; present only for a conversation question. */
  topic?: string
  /** Line 2 of the request: why a person is needed now. */
  whyNow: string
  /** Line 3: the Domain Lead's recommendation. */
  recommendation: string
  /** Line 4: how the person can reply. */
  howToReply: string
  /** Ticket title at escalation time, when it was recorded. */
  sourceTitle?: string
  /** Detail data captured at escalation time, when it is still recorded. */
  details?: HumanDecisionDetails
}

/**
 * Adapt one stored request to the detail-message facts.
 *
 * The ticket number is the feature-qualified one (`<feature>/<task>`), which is
 * what the detail view names; the notification body never carries a ticket
 * number (an authorization body names the feature and ticket titles instead).
 * @param request - the durable request.
 * @returns the facts `renderHumanDecisionDetail` renders.
 */
export function humanDecisionDetailFacts(
  request: HumanDecisionRequest,
): HumanDecisionDetailFacts {
  const sourceTitle = request.source.kind === HUMAN_DECISION_NEEDS_DECISION_KIND
    ? request.source.title
    : undefined
  const authorization = request.source.kind === HUMAN_DECISION_AUTHORIZATION_KIND
  return {
    title: request.title,
    kind: request.source.kind,
    ...(request.task === undefined
      ? {}
      : { task: authorization ? request.feature : `${request.feature}/${request.task}` }),
    ...(request.topic === undefined ? {} : { topic: request.topic }),
    whyNow: request.whyNow,
    recommendation: request.recommendation,
    howToReply: request.howToReply,
    ...(sourceTitle === undefined ? {} : { sourceTitle }),
    ...(request.details === undefined ? {} : { details: request.details }),
  }
}

/** The system-written title, four lines, structured options and recommendation of one authorization request. */
export interface AuthorizationDecisionText extends HumanDecisionSelection {
  title: string
  decide: string
  whyNow: string
  recommendation: string
  howToReply: string
  /** The concrete authorization choices; always present and in the Host language. */
  options: HumanDecisionOption[]
  /** The recommended option: authorizing this one run. */
  recommendedOptionId: string
}

/** Stable option ids the authorization generator always emits. */
export const AUTHORIZATION_DECISION_OPTION_IDS = {
  authorize: 'authorize',
  decline: 'decline',
  hold: 'hold',
} as const

/**
 * One ready Task the authorization card may name: its stable id and its
 * human-readable ticket title.
 *
 * The id stays in `details.scope` for the complete list in "see details"; the
 * title (never the id) is what the card body shows for this work item.
 */
export interface AuthorizationReadyWork {
  /** Ready Task id (`<feature>/<number>`), kept only in `details.scope`. */
  id: string
  /** Human-readable ticket title shown on the card. */
  title?: string
}

/** The concrete work one authorization request is about. */
export interface AuthorizationDecisionContext {
  /** Feature directory name under `.scratch/`; the card names it as the requirement. */
  feature: string
  /**
   * Ready Tasks that need this run. A bare id string stays accepted for older
   * callers and renders as an untitled work item; the title is optional so a
   * task without a readable heading still produces a bounded card.
   */
  ready?: readonly (string | AuthorizationReadyWork)[]
}

/** Most ready-work titles the authorization card lists directly. */
export const AUTHORIZATION_LISTED_WORK_LIMIT = 3

/** Longest one ready-work title shown on the authorization card, in characters. */
export const AUTHORIZATION_WORK_TITLE_LIMIT = 40

/** Longest feature identifier shown on the authorization card, in characters. */
export const AUTHORIZATION_FEATURE_LIMIT = 60

/** One normalized ready-work entry: a non-empty id and a one-line title. */
interface AuthorizationReadyWorkEntry {
  id: string
  title: string
}

/** Trim, collapse whitespace and drop entries without an id. */
function normalizeAuthorizationReadyWork(
  items: readonly (string | AuthorizationReadyWork)[] | undefined,
): AuthorizationReadyWorkEntry[] {
  return (items ?? [])
    .map((item): AuthorizationReadyWorkEntry => {
      if (typeof item === 'string') return { id: item.trim(), title: '' }
      const id = typeof item.id === 'string' ? item.id.trim() : ''
      const title = typeof item.title === 'string'
        ? item.title.replace(/\s+/gu, ' ').trim()
        : ''
      return { id, title }
    })
    .filter(item => item.id !== '')
}

/** Cut one display string to `limit` characters, marking the cut with an ellipsis. */
function clipAuthorizationText(value: string, limit: number): string {
  const characters = Array.from(value)
  if (characters.length <= limit) return value
  return `${characters.slice(0, limit - 1).join('')}…`
}

/** The feature identifier as the card shows it, bounded to its own limit. */
function authorizationFeatureText(feature: string, language: HostLanguage): string {
  const normalized = typeof feature === 'string' ? feature.replace(/\s+/gu, ' ').trim() : ''
  const fallback = language === 'zh' ? '这项需求' : 'this requirement'
  return clipAuthorizationText(normalized === '' ? fallback : normalized, AUTHORIZATION_FEATURE_LIMIT)
}

/** One ready-work title as the card shows it: one line, bounded, never the id. */
function authorizationWorkTitle(work: AuthorizationReadyWorkEntry, language: HostLanguage): string {
  const fallback = language === 'zh' ? '未命名工作项' : 'Untitled work item'
  return clipAuthorizationText(work.title === '' ? fallback : work.title, AUTHORIZATION_WORK_TITLE_LIMIT)
}

function authorizationDecideZh(feature: string, listed: readonly string[], total: number): string {
  if (total === 0) {
    return `需求「${feature}」已有可以开始的工作，需要你授权这一次运行。现在授权吗？`
  }
  const items = listed.map(title => `「${title}」`).join('、')
  if (total <= listed.length) {
    return `需求「${feature}」有 ${total} 项就绪工作，需要你授权这一次运行：${items}。现在授权吗？`
  }
  return `需求「${feature}」有 ${total} 项就绪工作，需要你授权这一次运行；这里先列出前 ${listed.length} 项：${items}。完整清单在「看详情」。现在授权吗？`
}

function authorizationDecideEn(feature: string, listed: readonly string[], total: number): string {
  if (total === 0) {
    return `Requirement “${feature}” already has work ready to start and needs your authorization for this one run. Authorize it now?`
  }
  const items = listed.map(title => `“${title}”`).join(', ')
  if (total <= listed.length) {
    return `Requirement “${feature}” has ${total} ${total === 1 ? 'piece' : 'pieces'} of ready work that ${total === 1 ? 'needs' : 'need'} your authorization for this one run: ${items}. Authorize it now?`
  }
  return `Requirement “${feature}” has ${total} pieces of ready work that need your authorization for this one run; here are the first ${listed.length}: ${items}. The full list is under “See details”. Authorize it now?`
}

/**
 * The system-written title and four lines of one authorization decision, in
 * the Host language, generated from the feature and its ready Tasks.
 *
 * The title names the first ready work item. The decide line names the feature,
 * the total count and at most {@link AUTHORIZATION_LISTED_WORK_LIMIT} ticket
 * titles (each cut deterministically to {@link AUTHORIZATION_WORK_TITLE_LIMIT}
 * characters), and points at "see details" when more work exists. The
 * recommendation asks for this one run only and says it starts the listed ready
 * work; the reply line spells out what each button does. Only the feature
 * identifier and human-readable ticket titles enter the text: no local path,
 * ticket id, Worker, UUID, raw error or tool name is generated here.
 *
 * "Act on the suggestion" of an authorization card is relayed by the callback
 * as one run-authorization handoff to the Portfolio Controller, which still
 * performs the actual grant.
 * @param language - Host output language.
 * @param context - the feature and its ready Tasks (id plus optional title).
 * @returns the title and four lines, all within the human-decision limits.
 */
export function authorizationDecisionText(
  language: HostLanguage,
  context: AuthorizationDecisionContext,
): AuthorizationDecisionText {
  const ready = normalizeAuthorizationReadyWork(context.ready)
  const feature = authorizationFeatureText(context.feature, language)
  const titles = ready.map(work => authorizationWorkTitle(work, language))
  const listed = titles.slice(0, AUTHORIZATION_LISTED_WORK_LIMIT)
  const total = titles.length
  if (language === 'zh') {
    const title = listed.length === 0
      ? `需求「${feature}」需要运行，是否授权？`
      : `「${listed[0]}」需要运行，是否授权？`
    return {
      title: clipAuthorizationText(title, HUMAN_DECISION_TITLE_LIMIT),
      decide: authorizationDecideZh(feature, listed, total),
      whyNow: `需求「${feature}」还没有运行授权，所以我不能开始。`,
      recommendation: listed.length === 0
        ? '我的建议：授权这一次运行，让已经就绪的工作开始。'
        : '我的建议：授权这一次运行，让列出的就绪工作开始。',
      howToReply: listed.length === 0
        ? '点「按建议办」= 授权这一次运行，并开始已经就绪的工作；点「我有其他想法」= 暂不授权，等你在对话里说明想怎么调整；点「先放着」= 暂不运行，保持现状；拿不准就先点「看详情」看完整清单。'
        : '点「按建议办」= 授权这一次运行，并开始列出的就绪工作；点「我有其他想法」= 暂不授权，等你在对话里说明想怎么调整；点「先放着」= 暂不运行，保持现状；拿不准就先点「看详情」看完整清单。',
      options: [
        {
          id: AUTHORIZATION_DECISION_OPTION_IDS.authorize,
          label: '授权这次运行',
          role: 'act',
          consequence: listed.length === 0 ? '开始已经就绪的工作。' : '开始列出的就绪工作。',
        },
        {
          id: AUTHORIZATION_DECISION_OPTION_IDS.decline,
          label: '暂不授权',
          role: 'decline',
          consequence: '先不授权，等你在对话里说明想怎么调整。',
        },
        {
          id: AUTHORIZATION_DECISION_OPTION_IDS.hold,
          label: '先放着',
          role: 'hold',
          consequence: '暂不运行，保持现状。',
        },
      ],
      recommendedOptionId: AUTHORIZATION_DECISION_OPTION_IDS.authorize,
    }
  }
  const title = listed.length === 0
    ? `Requirement “${feature}” needs a run — authorize?`
    : `“${listed[0]}” needs a run — authorize?`
  return {
    title: clipAuthorizationText(title, HUMAN_DECISION_TITLE_LIMIT),
    decide: authorizationDecideEn(feature, listed, total),
    whyNow: `Requirement “${feature}” has no run authorization yet, so I cannot start.`,
    recommendation: listed.length === 0
      ? 'My recommendation: authorize this one run so the ready work starts.'
      : 'My recommendation: authorize this one run so the listed ready work starts.',
    howToReply: listed.length === 0
      ? 'Tap "Act on the suggestion" to authorize this one run and start the ready work; tap "I have another idea" and nothing is authorized yet — I will wait for you to explain in the conversation what you want adjusted; tap "Leave it for now" and nothing runs yet, keeping the current state; if unsure, tap "See details" for the full list.'
      : 'Tap "Act on the suggestion" to authorize this one run and start the listed ready work; tap "I have another idea" and nothing is authorized yet — I will wait for you to explain in the conversation what you want adjusted; tap "Leave it for now" and nothing runs yet, keeping the current state; if unsure, tap "See details" for the full list.',
    options: [
      {
        id: AUTHORIZATION_DECISION_OPTION_IDS.authorize,
        label: 'Authorize this run',
        role: 'act',
        consequence: listed.length === 0 ? 'Start the work that is already ready.' : 'Start the listed ready work.',
      },
      {
        id: AUTHORIZATION_DECISION_OPTION_IDS.decline,
        label: "Don't authorize",
        role: 'decline',
        consequence: 'Nothing is authorized yet; I will wait for you to explain in the conversation what you want adjusted.',
      },
      {
        id: AUTHORIZATION_DECISION_OPTION_IDS.hold,
        label: 'Leave it for now',
        role: 'hold',
        consequence: 'Nothing runs yet; keep the current state.',
      },
    ],
    recommendedOptionId: AUTHORIZATION_DECISION_OPTION_IDS.authorize,
  }
}

/** Input for the system-written authorization request. */
export interface AuthorizationDecisionInput extends AuthorizationDecisionContext {
  workspace: string
  language: HostLanguage
  at?: string
}

/**
 * Build the write input of the authorization request for one feature.
 *
 * The title and four lines are generated from the feature and the ready
 * tickets' titles; `details.scope` still records only the ready ticket ids for
 * the complete list in "see details". The id is derived from
 * `(workspace, feature, 'authorization')`, so the same need keeps its id across
 * observations and a repeat write with identical text keeps its version.
 * @param input - workspace, feature, language, ready Tasks and optional clock.
 * @returns the write input for the authorization request.
 */
export function authorizationDecisionInput(
  input: AuthorizationDecisionInput,
): HumanDecisionWriteInput {
  const ready = normalizeAuthorizationReadyWork(input.ready)
  const text = authorizationDecisionText(input.language, {
    feature: input.feature,
    ready: ready.map(work => ({ id: work.id, title: work.title })),
  })
  return {
    workspace: input.workspace,
    feature: input.feature,
    task: AUTHORIZATION_DECISION_TASK,
    ...text,
    source: { kind: AUTHORIZATION_DECISION_SOURCE_KIND, task: AUTHORIZATION_DECISION_TASK },
    details: {
      execution: 'blocked',
      ...(ready.length === 0 ? {} : { scope: ready.map(work => work.id) }),
    },
    ...(input.at === undefined ? {} : { at: input.at }),
  }
}

/**
 * Create or update the system-written authorization request of one feature.
 *
 * Writing this record is the whole side effect: it never grants a run, never
 * writes a batch item or a run grant and never touches a ticket.
 */
export function upsertAuthorizationDecision(
  state: HumanDecisionState,
  input: AuthorizationDecisionInput,
): HumanDecisionWriteResult {
  return upsertHumanDecision(state, authorizationDecisionInput(input))
}

/** Stable machine codes for human-decision refusals. */
export type HumanDecisionErrorCode = 'invalid-request' | 'state-invalid'

/** A readable human-decision refusal. */
export class HumanDecisionError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable reason.
   * @param details - optional structured facts.
   */
  constructor(
    readonly code: HumanDecisionErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'HumanDecisionError'
  }
}

/** Absolute path of this plugin's human-decision ledger. */
export function humanDecisionStatePath(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'human-decisions.json')
}

/** A fresh ledger with no requests. */
export function emptyHumanDecisionState(): HumanDecisionState {
  return { version: HUMAN_DECISION_STATE_VERSION, requests: {} }
}

/**
 * Identity of one request: the Workspace, the feature, and exactly one of a
 * feature-qualified Task ticket id (`needs-decision`) or a conversation topic.
 */
export interface HumanDecisionKey {
  workspace: string
  feature: string
  /** Feature-qualified Task ticket id of a `needs-decision` escalation. */
  task?: string
  /** Stable handle of a conversation question. */
  topic?: string
}

/**
 * The string one request is keyed by: the ticket id for a `needs-decision`
 * escalation (unchanged from ticket 02, so existing ids keep working), and
 * `conversation:<topic>` for a conversation question.
 */
function humanDecisionSubject(key: { task?: string; topic?: string }): string {
  const task = key.task === undefined
    ? undefined
    : requireSingleLine(key.task, 'task', 200)
  const topic = key.topic === undefined
    ? undefined
    : requireSingleLine(key.topic, 'topic', HUMAN_DECISION_TOPIC_LIMIT)
  if (task === undefined && topic === undefined) {
    throw new HumanDecisionError(
      'invalid-request',
      'A human decision request requires either a needs-decision Task id or a conversation topic.',
    )
  }
  if (task !== undefined && topic !== undefined) {
    throw new HumanDecisionError(
      'invalid-request',
      'A human decision request belongs either to a needs-decision Task or to a conversation topic, not both.',
      { task, topic },
    )
  }
  return task === undefined ? `${HUMAN_DECISION_CONVERSATION_KIND}:${topic}` : task
}

/**
 * Derive the stable id of one request from its identity.
 *
 * The id never depends on the text, so updating the title or the four lines
 * keeps the id (and therefore the later detail link) stable while `version`
 * moves. A `needs-decision` id keeps the exact ticket-based digest it had
 * before conversation questions existed.
 * @param key - Workspace, feature and either a task id or a conversation topic.
 * @returns the stable, file-safe request id.
 */
export function humanDecisionId(key: HumanDecisionKey): string {
  const workspace = requireSingleLine(key.workspace, 'workspace', 4096)
  const feature = requireSingleLine(key.feature, 'feature', 200)
  const digest = createHash('sha256')
    .update(`${workspace}\u0000${feature}\u0000${humanDecisionSubject(key)}`)
    .digest('hex')
  return `hd-${digest.slice(0, 24)}`
}

/** Find one request by its ticket identity. */
export function findHumanDecision(
  state: HumanDecisionState,
  key: HumanDecisionKey,
): HumanDecisionRequest | undefined {
  return state.requests[humanDecisionId(key)]
}

/**
 * Every request of one `(workspace, feature)`, sorted by task id.
 *
 * Sorted output keeps detection (and therefore the notification order)
 * deterministic across observations and Host restarts.
 * @param state - loaded ledger.
 * @param workspace - absolute Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @returns the matching requests.
 */
export function humanDecisionsForFeature(
  state: HumanDecisionState,
  workspace: string,
  feature: string,
): HumanDecisionRequest[] {
  return Object.values(state.requests)
    .filter(request => request.workspace === workspace && request.feature === feature)
    .sort((left, right) => requestSubject(left).localeCompare(requestSubject(right))
      || left.id.localeCompare(right.id))
}

/** Input for creating or updating one human decision request. */
export interface HumanDecisionWriteInput {
  workspace: string
  feature: string
  /** Feature-qualified Task ticket id of a `needs-decision` escalation. */
  task?: string
  /** Stable conversation handle of a conversation question. */
  topic?: string
  title: string
  decide: string
  whyNow: string
  recommendation: string
  howToReply: string
  /** Optional structured choices (2–3 concrete options). */
  options?: readonly HumanDecisionOption[]
  /** Optional stable id of the recommended option within `options`. */
  recommendedOptionId?: string
  source: HumanDecisionSource
  /** Optional detail data; a conversation question may have none. */
  details?: HumanDecisionDetails
  /** ISO time; the caller's clock keeps tests deterministic. */
  at?: string
}

/** Outcome of one create / update. */
export interface HumanDecisionWriteResult {
  request: HumanDecisionRequest
  created: boolean
  /** True when this write moved `version` (the human-facing text changed). */
  versionChanged: boolean
  /** True when anything stored on the record changed. */
  changed: boolean
}

/**
 * Validate and upsert one request on an already-loaded ledger.
 *
 * A repeat call with identical human-facing text keeps the version, so the
 * observer's dedupe suppresses it; a changed title or line bumps the version
 * so the new text is sent once. Detail data may be refreshed without a version
 * bump (it is never part of the message).
 * @param state - loaded ledger, mutated in place.
 * @param input - the text, source, details and optional clock.
 * @returns the stored request and what changed.
 */
export function upsertHumanDecision(
  state: HumanDecisionState,
  input: HumanDecisionWriteInput,
): HumanDecisionWriteResult {
  const workspace = requireSingleLine(input.workspace, 'workspace', 4096)
  const feature = requireSingleLine(input.feature, 'feature', 200)
  const task = input.task === undefined
    ? undefined
    : requireSingleLine(input.task, 'task', 200)
  const topic = input.topic === undefined
    ? undefined
    : requireSingleLine(input.topic, 'topic', HUMAN_DECISION_TOPIC_LIMIT)
  const title = requireSingleLine(input.title, 'title', HUMAN_DECISION_TITLE_LIMIT)
  const decide = requireSingleLine(input.decide, 'decide', HUMAN_DECISION_LINE_LIMIT)
  const whyNow = requireSingleLine(input.whyNow, 'whyNow', HUMAN_DECISION_LINE_LIMIT)
  const recommendation = requireSingleLine(
    input.recommendation,
    'recommendation',
    HUMAN_DECISION_LINE_LIMIT,
  )
  const howToReply = requireSingleLine(input.howToReply, 'howToReply', HUMAN_DECISION_LINE_LIMIT)
  const selection = normalizeHumanDecisionOptions(input.options, input.recommendedOptionId)
  const source = normalizeSource(input.source, { task, topic })
  const details = input.details === undefined ? undefined : normalizeDetails(input.details)
  const at = input.at === undefined
    ? new Date().toISOString()
    : requireSingleLine(input.at, 'at', 100)

  const id = humanDecisionId({ workspace, feature, task, topic })
  const existing = state.requests[id]
  const text = { title, decide, whyNow, recommendation, howToReply }
  if (existing === undefined) {
    const request: HumanDecisionRequest = {
      id,
      workspace,
      feature,
      ...(task === undefined ? {} : { task }),
      ...(topic === undefined ? {} : { topic }),
      ...text,
      ...selection,
      source,
      ...(details === undefined ? {} : { details }),
      version: 1,
      createdAt: at,
      updatedAt: at,
    }
    state.requests[id] = request
    return { request, created: true, versionChanged: true, changed: true }
  }

  const textChanged = existing.title !== title
    || existing.decide !== decide
    || existing.whyNow !== whyNow
    || existing.recommendation !== recommendation
    || existing.howToReply !== howToReply
  // The structured choices and the recommendation are human-facing too: any
  // change to an option id, label, role, consequence or the recommended id
  // moves the version, so the notification state version moves with it. An
  // option removed by an older writer also counts as a change.
  const selectionChanged = !sameJson(existing.options, selection.options)
    || existing.recommendedOptionId !== selection.recommendedOptionId
  const versionChanged = textChanged || selectionChanged
  const sourceChanged = !sameJson(existing.source, source)
  const detailsChanged = !sameJson(existing.details, details)
  const changed = versionChanged || sourceChanged || detailsChanged
  const request: HumanDecisionRequest = {
    id,
    workspace,
    feature,
    ...(task === undefined ? {} : { task }),
    ...(topic === undefined ? {} : { topic }),
    ...text,
    ...selection,
    source,
    ...(details === undefined ? {} : { details }),
    version: versionChanged ? existing.version + 1 : existing.version,
    createdAt: existing.createdAt,
    updatedAt: changed ? at : existing.updatedAt,
  }
  state.requests[id] = request
  return { request, created: false, versionChanged, changed }
}

/**
 * Serialized, atomic read-modify-write access to `human-decisions.json`.
 *
 * The write queue is shared by every store instance of the same file in this
 * process (the Task operations are constructed by more than one domain), so
 * two escalations cannot interleave a read-modify-write and lose a record. The
 * file path is injectable so unit tests can use a temporary file.
 */
export class HumanDecisionStore {
  /**
   * @param file - absolute ledger path; defaults to the plugin data file.
   */
  constructor(private readonly file: string = humanDecisionStatePath()) {}

  /** Absolute path this store reads and writes. */
  path(): string {
    return this.file
  }

  /**
   * Read the ledger without creating the file. A missing file is the normal
   * "no request yet" state; a malformed file is a readable error, never a
   * silent reset (which would re-send every request).
   * @returns a fresh copy of the ledger.
   */
  async read(): Promise<HumanDecisionState> {
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if (isEnoent(error)) return emptyHumanDecisionState()
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      throw stateInvalid(this.file, 'the root is not valid JSON')
    }
    return parseState(parsed, this.file)
  }

  /**
   * Run one ledger mutation exclusively and persist it when the callback
   * settles. A callback that throws leaves the file unchanged.
   * @param mutate - callback that mutates the freshly loaded ledger.
   * @returns the callback's result.
   */
  run<T>(mutate: (state: HumanDecisionState) => Promise<T> | T): Promise<T> {
    const task = async (): Promise<T> => {
      const state = await this.read()
      const before = JSON.stringify(state)
      const result = await mutate(state)
      if (JSON.stringify(state) !== before) await this.write(state)
      return result
    }
    const previous = writeQueues.get(this.file) ?? Promise.resolve()
    const next = previous.then(task, task)
    writeQueues.set(this.file, next.then(() => undefined, () => undefined))
    return next
  }

  /** Write the ledger atomically through a temporary file and a rename. */
  private async write(state: HumanDecisionState): Promise<void> {
    const target = this.file
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
}

/** Per-file write queue shared by every store instance in this process. */
const writeQueues = new Map<string, Promise<unknown>>()

/** The identity string of one stored request, for deterministic ordering. */
function requestSubject(request: HumanDecisionRequest): string {
  return request.task ?? request.topic ?? ''
}

function parseState(parsed: unknown, file: string): HumanDecisionState {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw stateInvalid(file, 'the root must be an object')
  }
  const record = parsed as Record<string, unknown>
  if (record.version !== HUMAN_DECISION_STATE_VERSION) {
    throw stateInvalid(file, `unsupported version ${JSON.stringify(record.version)}`)
  }
  const rawRequests = record.requests
  if (rawRequests === null || typeof rawRequests !== 'object' || Array.isArray(rawRequests)) {
    throw stateInvalid(file, 'requests must be an object keyed by id')
  }
  const requests: Record<string, HumanDecisionRequest> = {}
  for (const [id, entry] of Object.entries(rawRequests)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw stateInvalid(file, `requests[${JSON.stringify(id)}] must be an object`)
    }
    const request = entry as Record<string, unknown>
    if (request.id !== id) {
      throw stateInvalid(file, `requests[${JSON.stringify(id)}].id must match its key`)
    }
    const version = request.version
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
      throw stateInvalid(file, `requests[${JSON.stringify(id)}].version must be a positive integer`)
    }
    const identity = readIdentity(request, file, id)
    const selection = readSelection(request, file, id)
    const stored: HumanDecisionRequest = {
      id,
      workspace: readText(request.workspace, file, `requests[${JSON.stringify(id)}].workspace`),
      feature: readText(request.feature, file, `requests[${JSON.stringify(id)}].feature`),
      ...identity,
      title: readText(request.title, file, `requests[${JSON.stringify(id)}].title`),
      decide: readText(request.decide, file, `requests[${JSON.stringify(id)}].decide`),
      whyNow: readText(request.whyNow, file, `requests[${JSON.stringify(id)}].whyNow`),
      recommendation: readText(
        request.recommendation,
        file,
        `requests[${JSON.stringify(id)}].recommendation`,
      ),
      howToReply: readText(request.howToReply, file, `requests[${JSON.stringify(id)}].howToReply`),
      ...selection,
      source: readSource(request.source, file, id, identity),
      ...(request.details === undefined ? {} : { details: readDetails(request.details, file, id) }),
      version,
      createdAt: readText(request.createdAt, file, `requests[${JSON.stringify(id)}].createdAt`),
      updatedAt: readText(request.updatedAt, file, `requests[${JSON.stringify(id)}].updatedAt`),
    }
    requests[id] = stored
  }
  return { version: HUMAN_DECISION_STATE_VERSION, requests }
}

function readIdentity(
  record: Record<string, unknown>,
  file: string,
  id: string,
): { task?: string; topic?: string } {
  const task = record.task === undefined
    ? undefined
    : readText(record.task, file, `requests[${JSON.stringify(id)}].task`)
  const topic = record.topic === undefined
    ? undefined
    : readText(record.topic, file, `requests[${JSON.stringify(id)}].topic`)
  if (task === undefined && topic === undefined) {
    throw stateInvalid(file, `requests[${JSON.stringify(id)}] must name a task id or a conversation topic`)
  }
  if (task !== undefined && topic !== undefined) {
    throw stateInvalid(file, `requests[${JSON.stringify(id)}] cannot name both a task id and a conversation topic`)
  }
  return {
    ...(task === undefined ? {} : { task }),
    ...(topic === undefined ? {} : { topic }),
  }
}

function readSource(
  value: unknown,
  file: string,
  id: string,
  identity: { task?: string; topic?: string },
): HumanDecisionSource {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw stateInvalid(file, `requests[${JSON.stringify(id)}].source must be an object`)
  }
  const record = value as Record<string, unknown>
  if (record.kind === HUMAN_DECISION_NEEDS_DECISION_KIND) {
    const task = readText(record.task, file, `requests[${JSON.stringify(id)}].source.task`)
    if (identity.task !== task || identity.topic !== undefined) {
      throw stateInvalid(file, `requests[${JSON.stringify(id)}].source.task must match the request's task`)
    }
    const title = record.title === undefined
      ? undefined
      : readText(record.title, file, `requests[${JSON.stringify(id)}].source.title`)
    return {
      kind: HUMAN_DECISION_NEEDS_DECISION_KIND,
      task,
      ...(title === undefined ? {} : { title }),
    }
  }
  if (record.kind === HUMAN_DECISION_AUTHORIZATION_KIND) {
    const task = readText(record.task, file, `requests[${JSON.stringify(id)}].source.task`)
    if (identity.task !== task || identity.topic !== undefined) {
      throw stateInvalid(file, `requests[${JSON.stringify(id)}].source.task must match the request's task`)
    }
    const title = record.title === undefined
      ? undefined
      : readText(record.title, file, `requests[${JSON.stringify(id)}].source.title`)
    return {
      kind: HUMAN_DECISION_AUTHORIZATION_KIND,
      task,
      ...(title === undefined ? {} : { title }),
    }
  }
  if (record.kind === HUMAN_DECISION_CONVERSATION_KIND) {
    const topic = readText(record.topic, file, `requests[${JSON.stringify(id)}].source.topic`)
    if (identity.topic !== topic || identity.task !== undefined) {
      throw stateInvalid(file, `requests[${JSON.stringify(id)}].source.topic must match the request's topic`)
    }
    return { kind: HUMAN_DECISION_CONVERSATION_KIND, topic }
  }
  const authorization = value as AuthorizationHumanDecisionSource
  if (authorization.kind === HUMAN_DECISION_AUTHORIZATION_KIND) {
    if (identity.task === undefined || identity.topic !== undefined) {
      throw new HumanDecisionError(
        'invalid-request',
        'An authorization source requires the request to name the authorization Task and no conversation topic.',
      )
    }
    const sourceTask = requireSingleLine(authorization.task, 'source.task', 200)
    if (sourceTask !== identity.task) {
      throw new HumanDecisionError(
        'invalid-request',
        `The authorization source names task ${JSON.stringify(sourceTask)} but the request is for `
          + `${JSON.stringify(identity.task)}.`,
      )
    }
    const title = authorization.title === undefined
      ? undefined
      : requireSingleLine(authorization.title, 'source.title', 200)
    return {
      kind: HUMAN_DECISION_AUTHORIZATION_KIND,
      task: identity.task,
      ...(title === undefined ? {} : { title }),
    }
  }
  throw stateInvalid(
    file,
    `requests[${JSON.stringify(id)}].source.kind must be one of `
      + `${JSON.stringify(HUMAN_DECISION_NEEDS_DECISION_KIND)}, `
      + `${JSON.stringify(HUMAN_DECISION_CONVERSATION_KIND)} or ${JSON.stringify(HUMAN_DECISION_AUTHORIZATION_KIND)}`,
  )
}

function readDetails(value: unknown, file: string, id: string): HumanDecisionDetails {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw stateInvalid(file, `requests[${JSON.stringify(id)}].details must be an object`)
  }
  const record = value as Record<string, unknown>
  const execution = record.execution === undefined
    ? undefined
    : readText(record.execution, file, `requests[${JSON.stringify(id)}].details.execution`)
  const lastExecution = record.lastExecution
  if (lastExecution !== undefined
    && (typeof lastExecution !== 'number' || !Number.isInteger(lastExecution) || lastExecution < 1)) {
    throw stateInvalid(
      file,
      `requests[${JSON.stringify(id)}].details.lastExecution must be a positive integer`,
    )
  }
  return {
    ...(execution === undefined ? {} : { execution }),
    ...(lastExecution === undefined ? {} : { lastExecution }),
    ...optionalText(record.note, file, `requests[${JSON.stringify(id)}].details.note`),
    ...optionalText(record.lastExecutionStatus, file, `requests[${JSON.stringify(id)}].details.lastExecutionStatus`),
    ...optionalText(record.summary, file, `requests[${JSON.stringify(id)}].details.summary`),
    ...optionalText(record.continuation, file, `requests[${JSON.stringify(id)}].details.continuation`),
    ...optionalList(record.unresolved, file, `requests[${JSON.stringify(id)}].details.unresolved`),
    ...optionalList(record.needs, file, `requests[${JSON.stringify(id)}].details.needs`),
    ...optionalList(record.scope, file, `requests[${JSON.stringify(id)}].details.scope`),
    ...optionalText(record.file, file, `requests[${JSON.stringify(id)}].details.file`),
  }
}

/**
 * Read the optional structured choices of one stored request.
 *
 * A legacy record without `options` and without a recommendation reads as
 * "no structured choices": nothing is rejected and nothing is invented.
 * Present fields go through the same shared validation as a write, so a
 * hand-edited invalid ledger is a readable state error instead of a card with
 * duplicate roles or a dangling recommendation.
 */
function readSelection(
  record: Record<string, unknown>,
  file: string,
  id: string,
): HumanDecisionSelection {
  if (record.options === undefined && record.recommendedOptionId === undefined) return {}
  try {
    return normalizeHumanDecisionOptions(
      record.options as readonly HumanDecisionOption[] | undefined,
      record.recommendedOptionId as string | undefined,
    )
  } catch (error) {
    if (error instanceof HumanDecisionError) {
      throw stateInvalid(file, `requests[${JSON.stringify(id)}].options ${error.message}`)
    }
    throw error
  }
}

function normalizeSource(
  value: HumanDecisionSource,
  identity: { task?: string; topic?: string },
): HumanDecisionSource {
  if (value === null || typeof value !== 'object') {
    throw new HumanDecisionError(
      'invalid-request',
      'A human decision request requires a source: a needs-decision Ticket or a conversation topic.',
    )
  }
  if (value.kind === HUMAN_DECISION_CONVERSATION_KIND) {
    const topic = requireSingleLine(value.topic, 'source.topic', HUMAN_DECISION_TOPIC_LIMIT)
    if (identity.topic !== topic) {
      throw new HumanDecisionError(
        'invalid-request',
        `The conversation source names topic ${JSON.stringify(topic)} but the request is for `
          + `${JSON.stringify(identity.topic ?? '')}.`,
        { topic, requestTopic: identity.topic },
      )
    }
    if (identity.task !== undefined) {
      throw new HumanDecisionError(
        'invalid-request',
        'A conversation question cannot also belong to a needs-decision Task.',
      )
    }
    return { kind: HUMAN_DECISION_CONVERSATION_KIND, topic }
  }
  if (value.kind === HUMAN_DECISION_AUTHORIZATION_KIND) {
    if (identity.task === undefined || identity.topic !== undefined) {
      throw new HumanDecisionError(
        'invalid-request',
        'An authorization source requires the request to name the authorization Task and no conversation topic.',
      )
    }
    const sourceTask = requireSingleLine(value.task, 'source.task', 200)
    if (sourceTask !== identity.task) {
      throw new HumanDecisionError(
        'invalid-request',
        `The authorization source names task ${JSON.stringify(sourceTask)} but the request is for `
          + `${JSON.stringify(identity.task)}.`,
      )
    }
    const title = value.title === undefined
      ? undefined
      : requireSingleLine(value.title, 'source.title', 200)
    return {
      kind: HUMAN_DECISION_AUTHORIZATION_KIND,
      task: identity.task,
      ...(title === undefined ? {} : { title }),
    }
  }
  if (value.kind !== HUMAN_DECISION_NEEDS_DECISION_KIND) {
    throw new HumanDecisionError(
      'invalid-request',
      `A human decision request can only come from a ${JSON.stringify(HUMAN_DECISION_NEEDS_DECISION_KIND)} `
        + `ticket or an explicit ${JSON.stringify(HUMAN_DECISION_CONVERSATION_KIND)} question.`,
      { source: (value as { kind?: unknown }).kind },
    )
  }
  if (identity.task === undefined) {
    throw new HumanDecisionError(
      'invalid-request',
      'A needs-decision source requires the Task id of the request.',
    )
  }
  const sourceTask = requireSingleLine(value.task, 'source.task', 200)
  if (sourceTask !== identity.task) {
    throw new HumanDecisionError(
      'invalid-request',
      `The human decision source names ticket ${JSON.stringify(sourceTask)} but the request is for `
        + `${JSON.stringify(identity.task)}.`,
      { task: identity.task, sourceTask },
    )
  }
  const title = value.title === undefined
    ? undefined
    : requireSingleLine(value.title, 'source.title', 200)
  return {
    kind: HUMAN_DECISION_NEEDS_DECISION_KIND,
    task: identity.task,
    ...(title === undefined ? {} : { title }),
  }
}

function normalizeDetails(value: HumanDecisionDetails): HumanDecisionDetails {
  if (value === null || typeof value !== 'object') {
    throw new HumanDecisionError('invalid-request', 'A human decision request requires detail data.')
  }
  const execution = value.execution === undefined
    ? undefined
    : requireSingleLine(value.execution, 'details.execution', 100)
  const lastExecution = value.lastExecution
  if (lastExecution !== undefined
    && (typeof lastExecution !== 'number' || !Number.isInteger(lastExecution) || lastExecution < 1)) {
    throw new HumanDecisionError('invalid-request', 'details.lastExecution must be a positive integer.')
  }
  return {
    ...(execution === undefined ? {} : { execution }),
    ...(lastExecution === undefined ? {} : { lastExecution }),
    ...optionalField(value.note, 'details.note'),
    ...optionalField(value.lastExecutionStatus, 'details.lastExecutionStatus'),
    ...optionalField(value.summary, 'details.summary'),
    ...optionalField(value.continuation, 'details.continuation'),
    ...optionalArray(value.unresolved, 'details.unresolved'),
    ...optionalArray(value.needs, 'details.needs'),
    ...optionalArray(value.scope, 'details.scope'),
    ...optionalField(value.file, 'details.file'),
  }
}

/**
 * Validate and normalize the optional structured choices and recommendation.
 *
 * Shared by the write path, the ledger read path and the notification adapter
 * so every caller enforces the same contract:
 *
 * - absent `options` is legal and yields no fields at all (legacy records are
 *   never given invented choices); a `recommendedOptionId` without `options`
 *   is refused because it would point at nothing;
 * - when present, `options` must hold {@link HUMAN_DECISION_OPTIONS_MIN} to
 *   {@link HUMAN_DECISION_OPTIONS_MAX} entries, each with a non-empty
 *   single-line stable `id` (at most {@link HUMAN_DECISION_OPTION_ID_LIMIT}
 *   characters), a short non-empty single-line `label` (at most
 *   {@link HUMAN_DECISION_OPTION_LABEL_LIMIT} characters), a `role` that is
 *   exactly one of {@link HUMAN_DECISION_OPTION_ROLES}, and an optional
 *   non-empty single-line `consequence` (at most
 *   {@link HUMAN_DECISION_OPTION_CONSEQUENCE_LIMIT} characters);
 * - option ids are unique, roles are unique (each callback semantics at most
 *   once), and a provided `recommendedOptionId` must name an existing option.
 * @param options - raw structured options, or undefined for a legacy-style record.
 * @param recommendedOptionId - raw recommended option id, when provided.
 * @returns the normalized fields to spread onto a record or event; empty when no options were given.
 */
export function normalizeHumanDecisionOptions(
  options: readonly HumanDecisionOption[] | undefined,
  recommendedOptionId?: string,
): HumanDecisionSelection {
  if (options === undefined) {
    if (recommendedOptionId !== undefined) {
      throw new HumanDecisionError(
        'invalid-request',
        'A human decision recommendation requires options; recommendedOptionId cannot point at nothing.',
        { recommendedOptionId },
      )
    }
    return {}
  }
  if (!Array.isArray(options)) {
    throw new HumanDecisionError('invalid-request', 'The options of a human decision request must be an array.')
  }
  if (options.length < HUMAN_DECISION_OPTIONS_MIN || options.length > HUMAN_DECISION_OPTIONS_MAX) {
    throw new HumanDecisionError(
      'invalid-request',
      `A human decision request needs between ${HUMAN_DECISION_OPTIONS_MIN} and ${HUMAN_DECISION_OPTIONS_MAX} `
        + `options; got ${options.length}.`,
      { count: options.length, min: HUMAN_DECISION_OPTIONS_MIN, max: HUMAN_DECISION_OPTIONS_MAX },
    )
  }
  const ids = new Set<string>()
  const roles = new Set<HumanDecisionOptionRole>()
  const normalized: HumanDecisionOption[] = []
  options.forEach((value, index) => {
    const prefix = `options[${index}]`
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new HumanDecisionError('invalid-request', `A human decision request requires ${prefix} to be an object.`)
    }
    const option = value as Partial<HumanDecisionOption>
    const id = requireSingleLine(
      option.id as string,
      `${prefix}.id`,
      HUMAN_DECISION_OPTION_ID_LIMIT,
    )
    if (ids.has(id)) {
      throw new HumanDecisionError(
        'invalid-request',
        `A human decision request cannot repeat option id ${JSON.stringify(id)}.`,
        { optionId: id },
      )
    }
    ids.add(id)
    const label = requireSingleLine(
      option.label as string,
      `${prefix}.label`,
      HUMAN_DECISION_OPTION_LABEL_LIMIT,
    )
    const role = option.role
    if (typeof role !== 'string' || !(HUMAN_DECISION_OPTION_ROLES as readonly string[]).includes(role)) {
      throw new HumanDecisionError(
        'invalid-request',
        `A human decision option role must be one of ${HUMAN_DECISION_OPTION_ROLES.map(entry => JSON.stringify(entry)).join(', ')}; `
          + `got ${JSON.stringify(role)}.`,
        { optionId: id, role },
      )
    }
    const typedRole = role as HumanDecisionOptionRole
    if (roles.has(typedRole)) {
      throw new HumanDecisionError(
        'invalid-request',
        `A human decision request can use the option role ${JSON.stringify(typedRole)} at most once.`,
        { role: typedRole },
      )
    }
    roles.add(typedRole)
    const consequence = option.consequence === undefined
      ? undefined
      : requireSingleLine(
        option.consequence as string,
        `${prefix}.consequence`,
        HUMAN_DECISION_OPTION_CONSEQUENCE_LIMIT,
      )
    normalized.push({
      id,
      label,
      role: typedRole,
      ...(consequence === undefined ? {} : { consequence }),
    })
  })
  if (recommendedOptionId === undefined) return { options: normalized }
  const recommended = requireSingleLine(
    recommendedOptionId,
    'recommendedOptionId',
    HUMAN_DECISION_OPTION_ID_LIMIT,
  )
  if (!ids.has(recommended)) {
    throw new HumanDecisionError(
      'invalid-request',
      `The recommended option ${JSON.stringify(recommended)} is not one of the request's options.`,
      { recommendedOptionId: recommended, optionIds: [...ids] },
    )
  }
  return { options: normalized, recommendedOptionId: recommended }
}

function optionalField(value: string | undefined, label: string): Record<string, string> {
  if (value === undefined) return {}
  return { [label.slice('details.'.length)]: requireSingleLine(value, label, HUMAN_DECISION_LINE_LIMIT) }
}

function optionalArray(value: readonly string[] | undefined, label: string): Record<string, string[]> {
  if (value === undefined) return {}
  if (!Array.isArray(value)) {
    throw new HumanDecisionError('invalid-request', `${label} must be an array of strings.`)
  }
  const items = value.map(item => requireSingleLine(item, label, HUMAN_DECISION_LINE_LIMIT))
  return { [label.slice('details.'.length)]: items }
}

function requireSingleLine(value: string, label: string, limit: number): string {
  if (typeof value !== 'string') {
    throw new HumanDecisionError('invalid-request', `A human decision request requires a ${label} string.`)
  }
  const text = value.trim()
  if (text === '') {
    throw new HumanDecisionError('invalid-request', `A human decision request requires a non-empty ${label}.`)
  }
  if (/[\r\n]/u.test(text)) {
    throw new HumanDecisionError(
      'invalid-request',
      `The ${label} of a human decision request must be one line; the notification is a title plus four lines.`,
    )
  }
  if (Array.from(text).length > limit) {
    throw new HumanDecisionError(
      'invalid-request',
      `The ${label} of a human decision request is longer than ${limit} characters.`,
      { label, limit },
    )
  }
  return text
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function readText(value: unknown, file: string, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw stateInvalid(file, `${label} must be a non-empty string`)
  }
  return value.trim()
}

function optionalText(value: unknown, file: string, label: string): Record<string, string> {
  if (value === undefined) return {}
  return { [label.slice(label.lastIndexOf('.') + 1)]: readText(value, file, label) }
}

function optionalList(value: unknown, file: string, label: string): Record<string, string[]> {
  if (value === undefined) return {}
  if (!Array.isArray(value)) throw stateInvalid(file, `${label} must be an array`)
  const items = value.map((item, index) => readText(item, file, `${label}[${index}]`))
  return { [label.slice(label.lastIndexOf('.') + 1)]: items }
}

function stateInvalid(file: string, reason: string): HumanDecisionError {
  return new HumanDecisionError(
    'state-invalid',
    `superagent-workbench: human-decision state at ${file} has an unsupported shape: ${reason}.`,
    { path: file, reason },
  )
}

function isEnoent(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
}
