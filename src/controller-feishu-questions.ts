/**
 * Feishu interactive-card bridge for controller-originated
 * `ask_user_question` requests (controller-feishu-channel/08, extended to the
 * full question semantics by /09).
 *
 * Only a request that belongs to a Portfolio Controller session whose open
 * turn was triggered by a Feishu inbound message is taken over. Every other
 * request - a DSH-originated or internal turn, an unbound bot, an unprepared
 * card consumer, or a malformed question - calls `next()` and leaves the
 * request with the ordinary DSH answerers.
 *
 * Supported shapes:
 *   - a single question or an ordered batch of questions (one card at a
 *     time, the next card is only sent after the previous question is
 *     answered, and the whole answer batch is returned only after the last
 *     question);
 *   - single-select option buttons (08): clicking an option answers at once;
 *     the card is a Feishu Card 2.0 default-width card with one responsive
 *     `column_set` (`flex_mode: 'flow'`) option row: one natural-width button
 *     per real option in original option order, wrapping at the available
 *     width exactly like the unified written decision card
 *     (notification-experience/10). No source-specific full-width or danger
 *     layout exists;
 *   - multi-select: the card is a Feishu Card 2.0 `form` with one `checker`
 *     per option and a submit button. Toggling a checker is pure client
 *     state - no callback, no answer - and the submit callback carries the
 *     chosen labels in `form_value`. Submit with nothing chosen is ignored;
 *   - free text: a non-empty message from the bound controller p2p while a
 *     question is waiting answers it as `{ id, selected: [], custom: text }`
 *     through `handleInboundText`. The index registers that handler on the
 *     channel's inbound-text extension point (so the message is owned, not
 *     injected as an ordinary human message). Approval-intent questions do
 *     not accept free text; plan-review and generic questions do;
 *   - `plan-review` / `approval` presentation intents: the presentation keeps
 *     its intent-aware option text while the answer is still the verbatim
 *     option label, exactly the protocol DSH expects. An approval intent's
 *     optional localized `display` copy is used when present. Remember
 *     approve/reject options stay selectable; every option uses the same
 *     neutral responsive button layout as any other choice.
 *
 * Every question card (controller or Domain Lead) follows the unified
 * decision-card rules of notification-experience/10: the header is the
 * question itself (the localized intent question when one is supplied), the
 * main body is at most two sentences (an optional first sentence naming the
 * human requirement context, then the question's own short `detail` as the
 * reason), and the internal decision markers used only for routing are never
 * shown. A long `detail` is never poured into the main body: the complete
 * text stays in a collapsed secondary-details panel. Options are only the
 * question's real options, in the existing order, with the existing callback
 * protocol.
 *
 * A generic question with no options can only be answered by free text; its
 * card carries the question and a hint asking the human to reply in chat.
 *
 * A taken-over question is rendered as one Feishu interactive card sent into
 * the currently bound controller p2p chat through the existing interactive
 * card transport (the same one needs-human cards use). Single-select cards
 * carry one button per option; every button value is
 *
 *   { kind: 'superagent-controller-question', actionId, questionId, label }
 *
 * with one opaque actionId per question. Single-select and optionless custom
 * question cards are Card 2.0 default-width cards as well. A multi-select
 * card is a Card 2.0 form whose submit button `name` is
 * `sa_cq_submit_<actionId>` and whose checker names are `qopt_<index>`; its
 * callback has `form_value` and `action_name` instead of an action_value
 * button payload.
 *
 * The answer is not injected into the Session: the pending
 * `user-questions/request` promise resolves with
 * `{ answers: [{ id, selected: [label...], custom? }] }`, exactly what the
 * DSH `ask_user_question` tool is waiting for.
 *
 * No second `card.action.trigger` consumer is created. `index.ts` composes
 * this module's callback handler in front of the existing needs-human card
 * handler over the one consumer; `undefined` delegates to the next handler,
 * so every needs-human callback stays with the existing path.
 *
 * A callback is accepted only when:
 *   - the callback is a button/form action of this bridge's own action kind
 *     (any other shape is delegated to the next handler);
 *   - the click's chat is the current controller p2p binding (read fresh at
 *     click time, so a rebind or unbind applies at once);
 *   - the event_id and the actionId have not been consumed and the action
 *     is still pending;
 *   - the clicked label is one of the question's options, or (for a form
 *     submit) the form_values name only fields of the pending question and
 *     at least one checker is on.
 *
 * The accepted callback is claimed synchronously into the consumed sets
 * before the pending promise resolves, so a redelivered event or a second
 * click can never answer twice. When the request's `signal` aborts (DSH
 * timeout or cancellation) the pending action is dropped and its promise
 * rejects with the signal reason, so a late click is ignored just like a
 * consumed action. The abort ends the whole multi-question sequence; no
 * further question card is sent and no partial answer is returned.
 */

import { createHash, randomUUID } from 'node:crypto'
import type {
  AskUserQuestionAnswer,
  AskUserQuestionAnswerItem,
  AskUserQuestionIntent,
  AskUserQuestionItem,
} from '@deepseek-ai/dsh-user-questions'
import type { ControllerFeishuBinding } from './controller-feishu-binding.js'
import type { HostLanguage } from './host-language.js'
import type { FeishuCardJson } from './notification-card.js'
import type {
  NeedsHumanCardCallbackHandler,
  NeedsHumanCardCallbackOutcome,
} from './notification-card-callback.js'
import type { NotifyTransportResult } from './notification-transport.js'

/** Button `value.kind` of a controller-question option button. */
export const CONTROLLER_FEISHU_QUESTION_ACTION_KIND = 'superagent-controller-question'

/** How many consumed callback event ids the in-memory ledger remembers. */
export const CONTROLLER_FEISHU_QUESTION_CONSUMED_EVENT_LIMIT = 2_000

/** How many consumed action ids and claimed inbound message ids are remembered. */
export const CONTROLLER_FEISHU_QUESTION_CONSUMED_ACTION_LIMIT = 2_000

/** The `card.action.trigger` event key (the existing consumer's EventKey). */
export const CONTROLLER_FEISHU_QUESTION_EVENT_TYPE = 'card.action.trigger'

/** The submit button `name` prefix of a multi-select question form. */
export const CONTROLLER_FEISHU_QUESTION_SUBMIT_NAME_PREFIX = 'sa_cq_submit_'

/** The checker `name` prefix (plus the option index) of a multi-select form. */
export const CONTROLLER_FEISHU_QUESTION_FORM_FIELD_PREFIX = 'qopt_'

/**
 * The structural subset of `Agent` this module needs: the Session id only.
 * The Host brands the ids; this module treats the id as an opaque string.
 */
export interface ControllerFeishuQuestionAgent {
  readonly session: { readonly id: unknown }
}

/**
 * The structural subset of the DSH `user-questions/request` event the bridge
 * reads. `questions`, `agent` and `signal` are the whole request contract the
 * bridge depends on.
 */
export interface ControllerFeishuQuestionRequest {
  readonly questions: readonly AskUserQuestionItem[]
  readonly agent?: ControllerFeishuQuestionAgent
  readonly signal?: AbortSignal
}

/** The `next()` continuation of the `user-questions/request` waterfall. */
export type ControllerFeishuQuestionNext = () => Promise<AskUserQuestionAnswer>

/**
 * The localised words this bridge puts on a question card. The question text,
 * option labels and descriptions always come from the question itself (or an
 * approval intent's own `display` copy for the question/detail/approve action).
 */
const QUESTION_CARD_COPY: Record<HostLanguage, {
  title: string
  fallback: string
  hint: string
  multiHint: string
  customOnlyHint: string
  planReviewHint: string
  approvalHint: string
  optionHeading: string
  submit: string
  approve: string
  reject: string
  rememberApprove: string
  rememberReject: string
  progress: (index: number, total: number) => string
}> = {
  zh: {
    title: '总控在等你回答',
    fallback: '总控有一个问题需要你在飞书里回答。',
    hint: '点一个选项即可作答；本卡只接受一次回答。',
    multiHint: '勾选要选的项目后点“提交”；提交前不会作答。',
    customOnlyHint: '请直接在飞书里发一条文字消息作答。',
    planReviewHint: '批准计划、拒绝，或直接发文字说明修改意见。',
    approvalHint: '请选择批准或拒绝；本卡只接受一次回答。',
    optionHeading: '可选回答',
    submit: '提交',
    approve: '批准',
    reject: '拒绝',
    rememberApprove: '记住批准',
    rememberReject: '记住拒绝',
    progress: (index, total) => `第 ${index} / ${total} 题`,
  },
  en: {
    title: 'The controller is waiting for your answer',
    fallback: 'The controller has a question for you to answer in Feishu.',
    hint: 'Click one option to answer. This card accepts a single answer.',
    multiHint: 'Tick the options you want, then press Submit. Nothing is answered until you submit.',
    customOnlyHint: 'Reply in this Feishu chat with a text message to answer.',
    planReviewHint: 'Approve the plan, reject it, or reply with change requests in text.',
    approvalHint: 'Choose approve or reject. This card accepts a single answer.',
    optionHeading: 'Options',
    submit: 'Submit',
    approve: 'Approve',
    reject: 'Reject',
    rememberApprove: 'Always approve',
    rememberReject: 'Always reject',
    progress: (index, total) => `Question ${index} of ${total}`,
  },
}

/**
 * Canonical machine marker in a question's `header` for a Domain Lead decision
 * that must be offered on both DSH and Feishu. Localized explicit markers
 * below are accepted as well; the question text itself is never inspected, so
 * an ordinary grill/clarification question cannot be mirrored by accident.
 */
export const DOMAIN_LEAD_DECISION_MARKER = '[DL-DECISION]'

/** Explicit localized header prefixes accepted beside the canonical marker. */
export const DOMAIN_LEAD_DECISION_LOCALIZED_MARKERS = [
  '【需要用户拍板】',
  '[需要用户拍板]',
  '【需要你拍板】',
  '[需要你拍板]',
  '【待你拍板】',
  '[待你拍板]',
  '【需要用户确认】',
  '[需要用户确认]',
  '【待用户确认】',
  '[待用户确认]',
  '【定稿确认】',
  '[定稿确认]',
  '【重定稿确认】',
  '[重定稿确认]',
  '【DL决策】',
  '[DL决策]',
  '[Decision needed]',
  '[Needs your decision]',
  '[Decision required]',
  '[Needs user confirmation]',
  '[Finalization decision]',
  '[Finalisation decision]',
] as const

/**
 * Every internal decision marker, longest first, as one case-insensitive
 * display-sanitising pattern. The pattern is only ever applied to the copy a
 * person sees; routing keeps reading the raw `header` through
 * {@link isDomainLeadDecisionQuestion}.
 */
const INTERNAL_DECISION_MARKER_PATTERN = new RegExp(
  [DOMAIN_LEAD_DECISION_MARKER, ...DOMAIN_LEAD_DECISION_LOCALIZED_MARKERS]
    .slice()
    .sort((left, right) => right.length - left.length)
    .map(marker => marker.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
    .join('|'),
  'giu',
)

/**
 * Longest `detail` accepted as the short second sentence of the main body.
 * Longer, multi-line or multi-sentence details stay complete in the collapsed
 * secondary-details panel instead of stretching the main text.
 */
export const QUESTION_CARD_SHORT_DETAIL_MAX_LENGTH = 160

/** Collapsed secondary-details panel title for a long question `detail`. */
const QUESTION_CARD_DETAILS_LABEL: Record<HostLanguage, string> = {
  zh: '详情',
  en: 'Details',
}

/** Remove every recognised internal decision marker from display copy. */
function stripInternalDecisionMarkers(value: string): string {
  return value.replace(INTERNAL_DECISION_MARKER_PATTERN, '')
}

/** Marker-free single-line display copy (title, name, label, description). */
function inlineQuestionCopy(value: string): string {
  return stripInternalDecisionMarkers(value).replace(/\s+/gu, ' ').trim()
}

/** Marker-free display copy that keeps the layout of a long Markdown detail. */
function blockQuestionCopy(value: string): string {
  return stripInternalDecisionMarkers(value)
    .split('\n')
    .map(line => line.replace(/^[ \t]+/u, '').replace(/[ \t]+$/u, ''))
    .join('\n')
    .trim()
}

/**
 * Whether a marker-free header / subject value is a usable human-readable
 * requirement or scenario name. Empty values, feature-directory-style slugs,
 * ticket references, file paths, log-like lines and overly long strings are
 * not names, so the card never uses them to invent a first sentence.
 */
function usableHumanContextName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const name = inlineQuestionCopy(value)
  if (name === '' || name.length > 80) return undefined
  if (/[\u0000-\u001f\u007f]/u.test(name)) return undefined
  if (/^(?:#\s*)?\d+(?:[-_/.]\d+)*$/u.test(name)) return undefined
  if (/^[a-z0-9_.-]+\/\d+(?:[-_/][a-z0-9_.-]+)?$/iu.test(name)) return undefined
  if (/^\d{2,}[-_][a-z0-9]/iu.test(name)) return undefined
  if (/[\\/]/u.test(name)) return undefined
  if (/^[a-z0-9]+(?:[-_][a-z0-9]+)+$/u.test(name)) return undefined
  if (/^[a-z][a-z0-9]*$/u.test(name)) return undefined
  if (/^[a-z0-9_.-]+\.(?:ts|tsx|js|mjs|cjs|json|jsonl|log|md|txt|ya?ml|py|go|rs)$/iu.test(name)) return undefined
  if (/\b(?:ERROR|WARN|WARNING|INFO|DEBUG|TRACE)\b/u.test(name)) return undefined
  return name
}

/**
 * The human requirement / scenario name a question already carries: the
 * approval intent's explicit `subject.name` first, otherwise the marker-free
 * `header`. Nothing is inferred from ids, directory names or logs.
 */
function questionHumanContextName(question: AskUserQuestionItem): string | undefined {
  const subjectName = question.intent?.kind === 'approval' ? question.intent.subject?.name : undefined
  return usableHumanContextName(subjectName) ?? usableHumanContextName(question.header)
}

/** The question text as shown: localized intent copy when present, markers gone. */
function questionDisplayTitle(
  question: AskUserQuestionItem,
  language: HostLanguage,
  fallbackTitle: string,
): string {
  const approvalDisplay = question.intent?.kind === 'approval' ? question.intent.display : undefined
  const raw = localizedIntentCopy(approvalDisplay?.question, language) ?? question.question
  return inlineQuestionCopy(raw) || fallbackTitle
}

/**
 * The question's own `detail` (approval intent localized copy when present)
 * without internal markers, or undefined when there is nothing to show.
 */
function questionDisplayDetail(
  question: AskUserQuestionItem,
  language: HostLanguage,
): string | undefined {
  const approvalDisplay = question.intent?.kind === 'approval' ? question.intent.display : undefined
  const raw = localizedIntentCopy(approvalDisplay?.detail, language) ?? question.detail
  if (typeof raw !== 'string') return undefined
  const cleaned = blockQuestionCopy(raw)
  return cleaned === '' ? undefined : cleaned
}

/**
 * Whether a marker-free `detail` is short enough to serve as the single
 * reason sentence of the main body: one plain line, one sentence at most and
 * within the length limit. Everything else stays complete in secondary details.
 */
function isShortQuestionDetail(detail: string): boolean {
  const trimmed = detail.trim()
  if (trimmed === '' || /[\r\n]/u.test(trimmed)) return false
  if (trimmed.length > QUESTION_CARD_SHORT_DETAIL_MAX_LENGTH) return false
  if (/^(?:#{1,6}\s|[-*+]\s|>\s|```|\||\d+[.)]\s)/u.test(trimmed)) return false
  const sentences = trimmed.match(/[。！？!?]+|\.(?=\s|$)/gu) ?? []
  return sentences.length <= 1
}

/**
 * Derive the unified decision-card main body and the optional long detail for
 * one question. The body has at most two sentences: an optional first sentence
 * naming the human requirement context (`「<name>」需要你决定。` / `You need to
 * decide about “<name>”.`) and, when the question's own `detail` is short
 * enough, that detail verbatim as the reason. Without a usable name the first
 * sentence is omitted; without a short detail the second is omitted. A long
 * detail is returned separately for the collapsed secondary-details panel.
 */
function questionCardCopyParts(
  question: AskUserQuestionItem,
  language: HostLanguage,
  shownTitle: string,
): { body?: string; secondaryDetail?: string } {
  const zh = language === 'zh'
  const rawName = questionHumanContextName(question)
  const name = rawName !== undefined && rawName !== shownTitle ? rawName : undefined
  const detail = questionDisplayDetail(question, language)
  const shortReason = detail !== undefined && isShortQuestionDetail(detail) ? detail : undefined
  const first = name === undefined
    ? undefined
    : zh
      ? `「${name}」需要你决定。`
      : `You need to decide about “${name}”.`
  let body: string | undefined
  if (first !== undefined && shortReason !== undefined) {
    body = zh ? `${first}${shortReason}` : `${first} ${shortReason}`
  } else {
    body = first ?? shortReason
  }
  const secondaryDetail = detail !== undefined && shortReason === undefined ? detail : undefined
  return {
    ...(body === undefined ? {} : { body }),
    ...(secondaryDetail === undefined ? {} : { secondaryDetail }),
  }
}

/** The collapsed Card 2.0 secondary-details panel holding a complete long detail. */
function questionSecondaryDetailsPanel(detail: string, language: HostLanguage): Record<string, unknown> {
  return {
    tag: 'collapsible_panel',
    expanded: false,
    header: {
      title: { tag: 'plain_text', content: QUESTION_CARD_DETAILS_LABEL[language] },
      vertical_align: 'center',
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
      icon_position: 'right',
      icon_expanded_angle: -180,
    },
    elements: [{ tag: 'markdown', content: detail }],
  }
}

/**
 * The one responsive option row shared by every question card, following the
 * same Card 2.0 rule as the unified written decision card
 * (notification-experience/10): a single `column_set` with
 * `flex_mode: 'flow'`, one `auto` column per real option and one direct
 * natural-width (`width: 'default'`) button in each column. Feishu wraps the
 * columns onto the next line when the available width is too narrow; there is
 * no device, breakpoint or source branch and no full-width / danger button.
 */
function questionOptionFlowRow(buttons: readonly Record<string, unknown>[]): Record<string, unknown> {
  return {
    tag: 'column_set',
    flex_mode: 'flow',
    columns: buttons.map(button => ({
      tag: 'column',
      width: 'auto',
      elements: [button],
    })),
  }
}

/** Copy used only by the Domain Lead dual-channel card; controller copy stays untouched. */
const DOMAIN_LEAD_CARD_COPY: typeof QUESTION_CARD_COPY = {
  zh: {
    ...QUESTION_CARD_COPY.zh,
    title: '领域主责在等你拍板',
    fallback: '领域主责（DL）有一个决定需要你拍板。',
    hint: '点一个选项即可作答；也可在 DSH 的原生问题里回答，先答生效。',
    multiHint: '勾选要选的项目后点“提交”；也可在 DSH 的原生问题里回答，先答生效。',
    customOnlyHint: '请直接在飞书里发一条文字消息作答，或在 DSH 的原生问题里回答；先答生效。',
  },
  en: {
    ...QUESTION_CARD_COPY.en,
    title: 'Your Domain Lead needs your decision',
    fallback: 'Your Domain Lead (DL) has a decision for you.',
    hint: 'Click one option to answer, or answer the native question in DSH; the first answer wins.',
    multiHint: 'Tick the options you want, then press Submit, or answer the native question in DSH; the first answer wins.',
    customOnlyHint: 'Reply in this Feishu chat with a text message, or answer the native question in DSH; the first answer wins.',
  },
}

/** The visible source line on every Domain Lead card. */
const DOMAIN_LEAD_SOURCE_LINE: Record<HostLanguage, string> = {
  zh: '**来自：领域主责（DL）**',
  en: '**From: Domain Lead (DL)**',
}

/** The approve/reject meaning of one option button. */
export type ControllerFeishuQuestionIntentRole =
  | 'option'
  | 'approve'
  | 'reject'
  | 'remember-approve'
  | 'remember-reject'

/** One button of a rendered controller-question card. */
export interface ControllerFeishuQuestionCardButton {
  label: string
  questionId: string
  actionId: string
  role: ControllerFeishuQuestionIntentRole
  /** The visible button text (generic buttons show the raw label). */
  text: string
  /** The `value` object the Feishu callback sends back. */
  value: {
    kind: typeof CONTROLLER_FEISHU_QUESTION_ACTION_KIND
    actionId: string
    questionId: string
    label: string
  }
}

/** One checkbox of a rendered multi-select question form. */
export interface ControllerFeishuQuestionCardField {
  name: string
  label: string
}

/** The submit button of a rendered multi-select question form. */
export interface ControllerFeishuQuestionSubmitButton {
  name: string
  actionId: string
  text: string
}

/** The pure result of rendering one controller-question card. */
export interface RenderedControllerFeishuQuestionCard {
  card: FeishuCardJson
  /**
   * `buttons`: a Card 2.0 option-button card (single-select, intent, ...);
   * `form`: a Card 2.0 multi-select form; `custom`: no choices, text only.
   */
  mode: 'buttons' | 'form' | 'custom'
  /** Single-select option buttons (empty for `form` / `custom`). */
  buttons: ControllerFeishuQuestionCardButton[]
  /** Multi-select checker fields (empty unless `mode` is `form`). */
  fields: ControllerFeishuQuestionCardField[]
  /** Multi-select submit button (present only in `form` mode). */
  submit?: ControllerFeishuQuestionSubmitButton
}

/** Input of one interactive card send. */
export interface ControllerFeishuQuestionCardMessage {
  chatId: string
  /** Plain-text fallback; the interactive-card transport ignores it. */
  text: string
  card: FeishuCardJson
  idempotencyKey: string
}

/** The Host's interactive-card send seam (structurally the 05/06 transport). */
export type ControllerFeishuQuestionCardSender = (
  message: ControllerFeishuQuestionCardMessage,
) => Promise<NotifyTransportResult>

/** Dependencies of the controller-question bridge. */
export interface ControllerFeishuQuestionsDeps {
  /** True only while the session's open turn is Feishu-originated. */
  isFeishuTurn: (sessionId: string) => boolean
  /** The current Portfolio Controller Session id (read fresh). */
  controllerSessionId: () => Promise<string | undefined> | string | undefined
  /** The current, usable controller p2p binding (read fresh). */
  binding: () => Promise<ControllerFeishuBinding | undefined> | ControllerFeishuBinding | undefined
  /** Whether the one existing `card.action.trigger` consumer is ready. */
  isCardConsumerReady: () => boolean
  /** Sends the question card into the bound p2p chat. */
  sendCard: ControllerFeishuQuestionCardSender
  /**
   * True when the Session is the uniquely bound Domain Lead of a Workspace.
   * Absent keeps the bridge controller-only (the pre-existing behaviour).
   */
  isDomainLead?: (sessionId: string) => Promise<boolean> | boolean
  /**
   * Patch a delivered interactive card by its message_id (ticket 01). Required
   * for the Domain Lead dual-channel path: without it a DSH-first answer could
   * not close the Feishu card, so that path stays DSH-only.
   */
  updateCard?: (input: {
    messageId: string
    card: FeishuCardJson
    chatId?: string
  }) => Promise<{ updated: boolean; code?: string; detail?: string }>
  language?: HostLanguage
  now?: () => number
  newActionId?: () => string
  warn?: (message: string, detail?: unknown) => void
}

/** The outcome of one controller-question card callback. */
export type ControllerFeishuQuestionCallbackOutcome =
  | {
    outcome: 'answered'
    actionId: string
    eventId: string
    questionId: string
    /** The answered option labels (one for an option button, many for a form). */
    labels: string[]
    /** The first label, kept for the 08 single-select shape. */
    label?: string
    custom?: string
  }
  | { outcome: 'ignored'; reason: string; actionId?: string; eventId?: string }
  | { outcome: 'failed'; reason: string; actionId?: string; eventId?: string }

/**
 * A callback handler that may decline a callback by returning `undefined`.
 * The pre-existing needs-human handler never returns `undefined`; this bridge
 * does so for every callback that is not a controller-question action, which
 * is how the index composes the two over the one consumer.
 */
export interface DeclinableCardCallbackHandler {
  handleEvent(raw: unknown): Promise<unknown>
}

/** Which kind of card action one callback carried. */
export type ControllerFeishuQuestionCallbackOperation = 'option' | 'submit'

/** The normalized fields of one controller-question card callback. */
export interface ControllerFeishuQuestionCallbackEvent {
  eventId: string
  chatId: string
  actionId: string
  operation: ControllerFeishuQuestionCallbackOperation
  /** The clicked option label (option callbacks only). */
  label?: string
  /** The question id carried by an option button (option callbacks only). */
  questionId?: string
  /** The raw form_values object of a multi-select form submit. */
  formValues?: Record<string, unknown>
  operatorId?: string
  token?: string
  messageId?: string
  timestamp?: string
}

/** Result of inspecting one `card.action.trigger` payload. */
export type ControllerFeishuQuestionCallbackParse =
  | { kind: 'other' }
  | { kind: 'invalid'; reason: string; actionId?: string; eventId?: string }
  | { kind: 'match'; event: ControllerFeishuQuestionCallbackEvent }

/** The controller-question half of the composed card callback handler. */
export interface ControllerFeishuQuestionCardCallbackHandler {
  /**
   * `undefined` means "not a controller-question callback": the composed
   * handler delegates to the next handler (the existing needs-human one).
   */
  handleEvent(raw: unknown): Promise<ControllerFeishuQuestionCallbackOutcome | undefined>
}

/**
 * The structural subset of the channel's validated inbound text the bridge
 * reads for a custom answer. The real `ControllerFeishuInboundText` carries
 * more fields; only these are needed to match the waiting question.
 */
export interface ControllerFeishuQuestionInboundText {
  readonly chatId: string
  readonly messageId: string
  readonly text: string
  readonly sessionId: string
  readonly senderId?: string
  readonly eventId?: string
}

/** What the Host registers on the `user-questions/request` waterfall. */
export interface ControllerFeishuQuestionBridge extends ControllerFeishuQuestionCardCallbackHandler {
  /**
   * Answer one `user-questions/request` event, or delegate with `next()`.
   * @param request - the DSH user-question request event.
   * @param next - continue the waterfall to the ordinary DSH answerers.
   * @returns the chosen answers, or whatever the rest of the waterfall returned.
   */
  handleRequest(
    request: ControllerFeishuQuestionRequest,
    next: ControllerFeishuQuestionNext,
  ): Promise<AskUserQuestionAnswer>
  /**
   * Treat one validated inbound text of the bound p2p as the custom answer of
   * the waiting question in that session. Returns true when this bridge owned
   * the message (the channel must not inject it as an ordinary human
   * message), false when it was not a custom answer and must fall through.
   * @param inbound - the channel's validated inbound text.
   * @returns whether the text was consumed as a custom answer.
   */
  handleInboundText(inbound: ControllerFeishuQuestionInboundText): Promise<boolean>
  /** How many controller questions are awaiting a click right now. */
  pendingCount(): number
  /** Reject every pending question (plugin disposal) and forget the state. */
  dispose(): void
}

/** One pending controller question held while its card waits for an answer. */
interface PendingControllerQuestion {
  actionId: string
  sessionId: string
  questionId: string
  question: AskUserQuestionItem
  labels: readonly string[]
  chatId: string
  createdAt: number
  mode: 'single' | 'multi'
  /** Whether an inbound text may answer this question as its `custom` value. */
  acceptsCustom: boolean
  /**
   * The session id the inbound channel stamps on a validated p2p text. A
   * controller question matches that target session; a Domain Lead question
   * leaves this undefined because the channel still targets the controller
   * Session while the waiting question belongs to the bound DL Session.
   */
  inboundSessionId?: string
  /** The checkers of a multi-select form, in option order. */
  formFields: readonly ControllerFeishuQuestionCardField[]
  resolve: (item: AskUserQuestionAnswerItem) => void
  reject: (reason: unknown) => void
  release: () => void
}

/**
 * The pure support check.
 *
 * Every well-formed question shape the DSH contract allows is accepted: a
 * single question or an ordered batch, single- or multi-select, optionless
 * free-text questions, and the `plan-review` / `approval` intents. Malformed
 * shapes (duplicate ids/labels, bad options, an intent whose named option is
 * not offered) are left to DSH.
 */
export function controllerFeishuQuestionUnsupportedReason(
  questions: readonly AskUserQuestionItem[] | undefined,
): string | undefined {
  if (!Array.isArray(questions) || questions.length === 0) return 'no-questions'
  const ids = new Set<string>()
  for (const raw of questions) {
    if (raw === null || typeof raw !== 'object') return 'invalid-question'
    const question = raw as AskUserQuestionItem
    if (typeof question.id !== 'string' || question.id.trim() === '') return 'invalid-question'
    if (typeof question.question !== 'string' || question.question.trim() === '') return 'invalid-question'
    if (ids.has(question.id)) return 'duplicate-question-id'
    ids.add(question.id)
    const options = question.options
    if (options !== undefined && !Array.isArray(options)) return 'invalid-options'
    const labels = new Set<string>()
    for (const option of options ?? []) {
      if (
        option === null
        || typeof option !== 'object'
        || typeof option.label !== 'string'
        || option.label.trim() === ''
      ) {
        return 'invalid-option-label'
      }
      if (labels.has(option.label)) return 'duplicate-option-labels'
      labels.add(option.label)
    }
    if (question.intent !== undefined) {
      const reason = intentUnsupportedReason(question.intent, labels, question.multiSelect === true)
      if (reason !== undefined) return reason
    }
  }
  return undefined
}

/** Why one question's intent cannot be presented by this bridge. */
function intentUnsupportedReason(
  intent: AskUserQuestionIntent | undefined,
  labels: ReadonlySet<string>,
  multiSelect: boolean,
): string | undefined {
  if (intent === null || typeof intent !== 'object') return 'intent-unsupported'
  const record = intent as unknown as Record<string, unknown>
  if (record.kind === 'plan-review') {
    if (multiSelect) return 'intent-unsupported'
    if (typeof record.approve !== 'string' || !labels.has(record.approve)) return 'invalid-intent'
    return undefined
  }
  if (record.kind === 'approval') {
    if (multiSelect) return 'invalid-intent'
    if (typeof record.approve !== 'string' || !labels.has(record.approve)) return 'invalid-intent'
    if (typeof record.reject !== 'string' || !labels.has(record.reject)) return 'invalid-intent'
    if (record.reject === record.approve) return 'invalid-intent'
    if (record.remember !== undefined) {
      if (record.remember === null || typeof record.remember !== 'object') return 'invalid-intent'
      const remember = record.remember as Record<string, unknown>
      if (typeof remember.approve !== 'string' || !labels.has(remember.approve)) return 'invalid-intent'
      if (typeof remember.reject !== 'string' || !labels.has(remember.reject)) return 'invalid-intent'
      if (remember.approve === remember.reject) return 'invalid-intent'
    }
    return undefined
  }
  return 'intent-unsupported'
}

/** True when this bridge takes the request over. */
export function isSupportedControllerFeishuQuestion(
  questions: readonly AskUserQuestionItem[] | undefined,
): boolean {
  return controllerFeishuQuestionUnsupportedReason(questions) === undefined
}

/** A fresh opaque actionId of one controller-question card. */
export function controllerFeishuQuestionActionId(): string {
  return `cq_${randomUUID().replaceAll('-', '')}`
}

/** The stable idempotency key of one question card send (under 50 chars). */
export function controllerFeishuQuestionIdempotencyKey(actionId: string): string {
  return `sa-cq-${createHash('sha256').update(actionId).digest('hex').slice(0, 24)}`
}

/** The `name` of the checkbox that carries option `index` of a form card. */
export function controllerFeishuQuestionFormFieldName(index: number): string {
  return `${CONTROLLER_FEISHU_QUESTION_FORM_FIELD_PREFIX}${index}`
}

/** The `name` (and callback `action_name`) of a form card's submit button. */
export function controllerFeishuQuestionSubmitName(actionId: string): string {
  return `${CONTROLLER_FEISHU_QUESTION_SUBMIT_NAME_PREFIX}${actionId}`
}

/** The plain-text fallback of one question card (never rendered by the card transport). */
export function controllerFeishuQuestionFallbackText(
  question: AskUserQuestionItem,
  language: HostLanguage,
): string {
  const title = questionDisplayTitle(question, language, QUESTION_CARD_COPY[language].title)
  return `${QUESTION_CARD_COPY[language].fallback}\n${title}`
}

/**
 * Whether one question explicitly carries a Domain Lead decision marker in its
 * `header`. The canonical `[DL-DECISION]` tag may appear anywhere in the
 * header; localized explicit markers must start it. Question body, option
 * labels and ids are deliberately not inspected: ordinary grill, clarification
 * and initialization questions never carry these headers and stay DSH-only.
 * @param question - one validated `ask_user_question` item.
 * @returns true only for an explicitly marked decision question.
 */
export function isDomainLeadDecisionQuestion(question: AskUserQuestionItem): boolean {
  const header = typeof question.header === 'string' ? question.header.trim() : ''
  if (header === '') return false
  if (header.toUpperCase().includes(DOMAIN_LEAD_DECISION_MARKER)) return true
  const folded = header.toLocaleLowerCase('en-US')
  return DOMAIN_LEAD_DECISION_LOCALIZED_MARKERS.some(marker => (
    folded.startsWith(marker.toLocaleLowerCase('en-US'))
  ))
}

/** Plain-text fallback of a Domain Lead decision card. */
export function domainLeadFeishuQuestionFallbackText(
  question: AskUserQuestionItem,
  language: HostLanguage,
): string {
  const title = questionDisplayTitle(question, language, DOMAIN_LEAD_CARD_COPY[language].title)
  return `${DOMAIN_LEAD_CARD_COPY[language].fallback}\n${title}`
}

/** The approve/reject meaning of one option of a question (presentation only). */
export function controllerFeishuQuestionIntentRole(
  question: AskUserQuestionItem,
  label: string,
): ControllerFeishuQuestionIntentRole {
  const intent = question.intent
  if (intent === undefined || question.multiSelect === true) return 'option'
  if (intent.kind === 'plan-review') return label === intent.approve ? 'approve' : 'reject'
  if (intent.kind === 'approval') {
    if (label === intent.approve) return 'approve'
    if (label === intent.reject) return 'reject'
    if (intent.remember?.approve === label) return 'remember-approve'
    if (intent.remember?.reject === label) return 'remember-reject'
    return 'option'
  }
  return 'option'
}

/** A localised `display` string of an intent, falling back to English. */
function localizedIntentCopy(
  value: { readonly en: string; readonly [locale: string]: string } | undefined,
  language: HostLanguage,
): string | undefined {
  if (value === undefined || value === null || typeof value !== 'object') return undefined
  const preferred = language === 'zh' ? value.zh : value.en
  if (typeof preferred === 'string' && preferred.trim() !== '') return preferred
  if (typeof value.en === 'string' && value.en.trim() !== '') return value.en
  return undefined
}

/**
 * Render one question as a unified decision card (notification-experience/12).
 *
 * Pure: the same question, actionId, progress and language always produce the
 * same card and payload. The header is the question itself (localized intent
 * copy when present), never the raw `header` and never an internal decision
 * marker. The main body is at most two sentences, built by
 * {@link questionCardCopyParts}: an optional first sentence naming the human
 * requirement context and the question's own short `detail` as reason; a long
 * detail stays complete in a collapsed secondary-details panel. Single-select
 * questions (including the intents) use the same Card 2.0 default-width card
 * and one responsive `flow` option row as the unified written decision card:
 * one natural-width neutral button per real option in option order, its
 * callback value carrying the raw option label. A multi-select question uses
 * a Card 2.0 form with one `checker` per option and a submit button. An
 * optionless question has no controls and is answered by replying in chat.
 * @param input - the question, its card actionId, the Host language and the
 *   optional position of the question inside a multi-question request.
 * @returns the Feishu card JSON and the controls it encodes.
 */
export function renderControllerFeishuQuestionCard(input: {
  question: AskUserQuestionItem
  actionId: string
  language: HostLanguage
  questionIndex?: number
  questionCount?: number
  /** `controller` keeps the existing controller copy; `domain-lead` names DL as the source. */
  source?: 'controller' | 'domain-lead'
}): RenderedControllerFeishuQuestionCard {
  const { question, actionId, language } = input
  const domainLead = input.source === 'domain-lead'
  const copy = domainLead ? DOMAIN_LEAD_CARD_COPY[language] : QUESTION_CARD_COPY[language]
  const questionIndex = input.questionIndex ?? 0
  const questionCount = input.questionCount ?? 1
  const intent = question.intent
  const shownQuestion = questionDisplayTitle(question, language, copy.title)
  const { body: mainBody, secondaryDetail } = questionCardCopyParts(question, language, shownQuestion)
  const options = question.options ?? []
  const described = options.filter(option => (
    typeof option.description === 'string' && inlineQuestionCopy(option.description) !== ''
  ))
  const progress = questionCount > 1 ? copy.progress(questionIndex + 1, questionCount) : undefined
  const hint = intent?.kind === 'plan-review'
    ? copy.planReviewHint
    : intent?.kind === 'approval'
      ? copy.approvalHint
      : question.multiSelect === true && options.length > 0
        ? copy.multiHint
        : options.length === 0
          ? copy.customOnlyHint
          : copy.hint
  const header = {
    template: 'blue',
    title: { tag: 'plain_text', content: shownQuestion },
  }
  const intro: Record<string, unknown>[] = []
  if (domainLead) intro.push({ tag: 'markdown', content: DOMAIN_LEAD_SOURCE_LINE[language] })
  if (mainBody !== undefined) intro.push({ tag: 'markdown', content: mainBody })
  if (progress !== undefined) intro.push({ tag: 'markdown', content: progress })
  if (described.length > 0) {
    intro.push({
      tag: 'markdown',
      content: described
        .map(option => `**${inlineQuestionCopy(option.label)}** — ${inlineQuestionCopy(option.description as string)}`)
        .join('\n'),
    })
  }
  if (secondaryDetail !== undefined) {
    intro.push(questionSecondaryDetailsPanel(secondaryDetail, language))
  }

  // Multi-select: a Card 2.0 form. Toggling a checker is client-side only;
  // only the submit button produces a callback, carrying every checker state
  // in form_value keyed by the checker `name`.
  if (question.multiSelect === true && options.length > 0) {
    const fields = options.map((option, index) => ({
      name: controllerFeishuQuestionFormFieldName(index),
      label: option.label,
    }))
    const submitName = controllerFeishuQuestionSubmitName(actionId)
    const formElements: Record<string, unknown>[] = fields.map(field => ({
      tag: 'checker',
      name: field.name,
      checked: false,
      text: { tag: 'plain_text', content: inlineQuestionCopy(field.label) },
    }))
    formElements.push({
      tag: 'button',
      name: submitName,
      text: { tag: 'plain_text', content: copy.submit },
      type: 'primary_filled',
      width: 'fill',
      form_action_type: 'submit',
    })
    return {
      card: {
        schema: '2.0',
        config: { update_multi: true, width_mode: 'default' },
        header,
        body: {
          elements: [
            ...intro,
            { tag: 'form', name: 'controller-question-form', elements: formElements },
            { tag: 'markdown', content: hint },
          ],
        },
      },
      mode: 'form',
      buttons: [],
      fields,
      submit: { name: submitName, actionId, text: copy.submit },
    }
  }

  // Single-select option buttons (including the intent presentations): the
  // same Card 2.0 default-width card and responsive `flow` option row as the
  // unified written decision card. Every option is a neutral natural-width
  // button in its own `auto` column, in option order; the raw option label
  // and its role keep the existing callback and display behavior.
  const buttons: ControllerFeishuQuestionCardButton[] = options.map(option => {
    const role = controllerFeishuQuestionIntentRole(question, option.label)
    return {
      label: option.label,
      questionId: question.id,
      actionId,
      role,
      text: inlineQuestionCopy(optionButtonContent(question, option.label, role, language, copy)),
      value: {
        kind: CONTROLLER_FEISHU_QUESTION_ACTION_KIND,
        actionId,
        questionId: question.id,
        label: option.label,
      },
    }
  })
  const elements: Record<string, unknown>[] = [...intro]
  if (buttons.length > 0) {
    elements.push(questionOptionFlowRow(buttons.map(button => ({
      tag: 'button',
      text: { tag: 'plain_text', content: button.text },
      type: 'default',
      width: 'default',
      behaviors: [{ type: 'callback', value: button.value }],
    }))))
  }
  elements.push({ tag: 'markdown', content: hint })
  return {
    card: {
      schema: '2.0',
      config: { update_multi: true, width_mode: 'default' },
      header,
      body: { elements },
    },
    mode: buttons.length === 0 ? 'custom' : 'buttons',
    buttons,
    fields: [],
  }
}

/**
 * Render the closed state of one Domain Lead decision card after either channel
 * settled the same request, or after it timed out / was cancelled. It keeps the
 * same unified title, two-sentence body and secondary-details rules as the
 * active card. Controls stay in place but are disabled, use the same
 * responsive `flow` option row with natural-width buttons, and the recorded
 * answer (or the expiry) is shown plainly. Pure: no Host or Feishu state is
 * read.
 */
export function renderSettledDomainLeadFeishuQuestionCard(input: {
  question: AskUserQuestionItem
  actionId: string
  language: HostLanguage
  /** `answered` carries the winning answer item; `expired` means timeout/cancel/dispose/error. */
  status: 'answered' | 'expired'
  answer?: AskUserQuestionAnswerItem
  /** Which entry supplied an answered result. */
  answeredVia?: 'feishu' | 'dsh'
}): FeishuCardJson {
  const { question, actionId, language, status } = input
  const copy = DOMAIN_LEAD_CARD_COPY[language]
  const zh = language === 'zh'
  const shownQuestion = questionDisplayTitle(question, language, copy.title)
  const { body: mainBody, secondaryDetail } = questionCardCopyParts(question, language, shownQuestion)
  const options = question.options ?? []
  const described = options.filter(option => (
    typeof option.description === 'string' && inlineQuestionCopy(option.description) !== ''
  ))
  const selected = new Set(status === 'answered' ? input.answer?.selected ?? [] : [])
  const custom = status === 'answered' && typeof input.answer?.custom === 'string'
    ? input.answer.custom.trim()
    : ''
  const intro: Record<string, unknown>[] = [{ tag: 'markdown', content: DOMAIN_LEAD_SOURCE_LINE[language] }]
  if (mainBody !== undefined) intro.push({ tag: 'markdown', content: mainBody })
  if (described.length > 0) {
    intro.push({
      tag: 'markdown',
      content: described
        .map(option => `**${inlineQuestionCopy(option.label)}** — ${inlineQuestionCopy(option.description as string)}`)
        .join('\n'),
    })
  }
  if (secondaryDetail !== undefined) {
    intro.push(questionSecondaryDetailsPanel(secondaryDetail, language))
  }

  let statusLine: string
  if (status === 'expired') {
    statusLine = zh
      ? '**已失效：** 问题已取消或超时，这张卡片不再接受回答。'
      : '**Expired:** The question was cancelled or timed out; this card no longer accepts answers.'
  } else if (selected.size === 0 && custom === '') {
    statusLine = zh ? '**已跳过：** 这个问题已结算，不再接受回答。' : '**Skipped:** This question is settled and no longer accepts answers.'
  } else {
    const parts = [
      ...options.filter(option => selected.has(option.label)).map(option => inlineQuestionCopy(option.label)),
      ...(custom === '' ? [] : [custom]),
    ]
    const answerLine = zh ? `**已回答：** ${parts.join('、')}` : `**Answered:** ${parts.join(', ')}`
    const viaLine = input.answeredVia === 'feishu'
      ? (zh ? '已在飞书回答，DSH 中的同一问题已结算。' : 'Answered in Feishu; the same question in DSH is settled.')
      : (zh ? '已在 DSH 回答，这张飞书卡片不再接受回答。' : 'Answered in DSH; this Feishu card no longer accepts answers.')
    statusLine = `${answerLine}\n${viaLine}`
  }
  const shownStatus = { tag: 'markdown', content: statusLine }
  const header = { template: 'grey', title: { tag: 'plain_text', content: shownQuestion } }

  if (question.multiSelect === true && options.length > 0) {
    const fields = options.map((option, index) => ({
      name: controllerFeishuQuestionFormFieldName(index),
      label: option.label,
    }))
    const submitName = controllerFeishuQuestionSubmitName(actionId)
    const formElements: Record<string, unknown>[] = fields.map(field => ({
      tag: 'checker',
      name: field.name,
      checked: selected.has(field.label),
      disabled: true,
      text: { tag: 'plain_text', content: inlineQuestionCopy(field.label) },
    }))
    formElements.push({
      tag: 'button',
      name: submitName,
      text: { tag: 'plain_text', content: copy.submit },
      type: 'primary_filled',
      width: 'fill',
      form_action_type: 'submit',
      disabled: true,
    })
    return {
      schema: '2.0',
      config: { update_multi: true, width_mode: 'default' },
      header,
      body: {
        elements: [
          ...intro,
          shownStatus,
          { tag: 'form', name: 'domain-lead-question-form', elements: formElements },
        ],
      },
    }
  }

  const elements: Record<string, unknown>[] = [...intro, shownStatus]
  const settledButtons: Record<string, unknown>[] = options.map(option => {
    const role = controllerFeishuQuestionIntentRole(question, option.label)
    const chosen = selected.has(option.label)
    const baseText = inlineQuestionCopy(optionButtonContent(question, option.label, role, language, copy))
    return {
      tag: 'button',
      text: { tag: 'plain_text', content: chosen ? `✓ ${baseText}` : baseText },
      type: chosen ? 'primary' : 'default',
      width: 'default',
      disabled: true,
      behaviors: [{
        type: 'callback',
        value: {
          kind: CONTROLLER_FEISHU_QUESTION_ACTION_KIND,
          actionId,
          questionId: question.id,
          label: option.label,
        },
      }],
    }
  })
  if (settledButtons.length > 0) elements.push(questionOptionFlowRow(settledButtons))
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    header,
    body: { elements },
  }
}

/** The visible text of one option button, made intent-aware. */
function optionButtonContent(
  question: AskUserQuestionItem,
  label: string,
  role: ControllerFeishuQuestionIntentRole,
  language: HostLanguage,
  copy: (typeof QUESTION_CARD_COPY)[HostLanguage],
): string {
  const intent = question.intent
  if (role === 'approve') {
    if (intent?.kind === 'approval') {
      return localizedIntentCopy(intent.display?.approve, language) ?? `${copy.approve}: ${label}`
    }
    return `${copy.approve}: ${label}`
  }
  if (role === 'reject') {
    if (intent?.kind === 'approval') return copy.reject
    return `${copy.reject}: ${label}`
  }
  if (role === 'remember-approve') return `${copy.rememberApprove}: ${label}`
  if (role === 'remember-reject') return `${copy.rememberReject}: ${label}`
  return label
}

/**
 * Inspect one `card.action.trigger` payload.
 *
 * Only an action of this bridge is a `match`; every other shape (including
 * the needs-human kinds) is `other`, so the composed handler hands it to the
 * existing needs-human handler unchanged. Two shapes match:
 *   - an option button whose `action_value` has this bridge's `kind`;
 *   - a multi-select form submit: a button inside a form has `form_value`
 *     (JSON, keyed by checker `name`) and its `action_name` is this bridge's
 *     submit name, which carries the actionId.
 * @param raw - one parsed NDJSON line from the card consumer.
 * @returns the normalized event, `other`, or a readable invalid reason.
 */
export function parseControllerFeishuQuestionCallback(raw: unknown): ControllerFeishuQuestionCallbackParse {
  if (!isRecord(raw)) return { kind: 'other' }
  const header = isRecord(raw.header) ? raw.header : undefined
  const inner = isRecord(raw.event) ? raw.event : raw
  const type = firstString(inner.type) ?? firstString(header?.event_type) ?? firstString(header?.type)
  if (type !== CONTROLLER_FEISHU_QUESTION_EVENT_TYPE) return { kind: 'other' }
  const eventId = firstString(inner.event_id) ?? firstString(header?.event_id)
  const chatId = firstString(inner.chat_id)
  const actionTag = firstString(inner.action_tag)
  const invalid = (reason: string, actionId?: string): ControllerFeishuQuestionCallbackParse => ({
    kind: 'invalid',
    reason,
    ...(actionId === undefined ? {} : { actionId }),
    ...(eventId === undefined ? {} : { eventId }),
  })
  const metadata = (): Pick<ControllerFeishuQuestionCallbackEvent, 'operatorId' | 'token' | 'messageId' | 'timestamp'> => {
    const operatorId = firstString(inner.operator_id)
      ?? (isRecord(inner.operator)
        ? firstString(inner.operator.operator_id) ?? firstString(inner.operator.open_id)
        : undefined)
    const token = firstString(inner.token)
    const messageId = firstString(inner.message_id)
    const timestamp = firstString(inner.timestamp)
    return {
      ...(operatorId === undefined ? {} : { operatorId }),
      ...(token === undefined ? {} : { token }),
      ...(messageId === undefined ? {} : { messageId }),
      ...(timestamp === undefined ? {} : { timestamp }),
    }
  }

  // A multi-select form submit: the button's name carries the actionId, and
  // form_value carries the checker states. Its action_value is not ours.
  const formRaw = inner.form_value
  if (formRaw !== undefined && formRaw !== null && formRaw !== '') {
    const actionName = firstString(inner.action_name)
    if (
      actionName === undefined
      || !actionName.startsWith(CONTROLLER_FEISHU_QUESTION_SUBMIT_NAME_PREFIX)
    ) {
      return { kind: 'other' }
    }
    const actionId = actionName.slice(CONTROLLER_FEISHU_QUESTION_SUBMIT_NAME_PREFIX.length)
    if (actionId === '') return { kind: 'other' }
    if (eventId === undefined) return invalid('the callback has no event_id', actionId)
    if (chatId === undefined) return invalid('the callback has no chat_id', actionId)
    if (actionTag !== undefined && actionTag !== 'button') {
      return invalid(`the callback is a ${actionTag} action, not a button`, actionId)
    }
    let parsedForm: unknown = formRaw
    if (typeof formRaw === 'string') {
      try {
        parsedForm = JSON.parse(formRaw) as unknown
      } catch {
        return invalid('form_value is not valid JSON', actionId)
      }
    }
    if (!isRecord(parsedForm)) return invalid('form_value is not a JSON object', actionId)
    return {
      kind: 'match',
      event: {
        eventId,
        chatId,
        actionId,
        operation: 'submit',
        formValues: parsedForm,
        ...metadata(),
      },
    }
  }

  let value: unknown = inner.action_value
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown
    } catch {
      return { kind: 'other' }
    }
  }
  if (!isRecord(value) || value.kind !== CONTROLLER_FEISHU_QUESTION_ACTION_KIND) return { kind: 'other' }

  const actionId = firstString(value.actionId)
  const questionId = firstString(value.questionId)
  const label = typeof value.label === 'string' && value.label !== '' ? value.label : undefined
  if (eventId === undefined) return invalid('the callback has no event_id', actionId)
  if (chatId === undefined) return invalid('the callback has no chat_id', actionId)
  if (actionId === undefined) return invalid('action_value has no actionId')
  if (questionId === undefined) return invalid('action_value has no questionId', actionId)
  if (label === undefined) return invalid('action_value has no label', actionId)
  if (actionTag !== undefined && actionTag !== 'button') {
    return invalid(`the callback is a ${actionTag} action, not a button`, actionId)
  }
  return {
    kind: 'match',
    event: {
      eventId,
      chatId,
      actionId,
      operation: 'option',
      questionId,
      label,
      ...metadata(),
    },
  }
}

/**
 * Build the controller-question bridge: the `user-questions/request`
 * waterfall listener body, the card-callback half the index composes in
 * front of the existing needs-human handler, and the inbound-text handler
 * the index registers on the channel's text extension point.
 */
export function createControllerFeishuQuestionBridge(
  deps: ControllerFeishuQuestionsDeps,
): ControllerFeishuQuestionBridge {
  const language: HostLanguage = deps.language ?? 'en'
  const now = deps.now ?? (() => Date.now())
  const warn = deps.warn ?? (() => undefined)
  const newActionId = deps.newActionId ?? (() => controllerFeishuQuestionActionId())
  const pendingByAction = new Map<string, PendingControllerQuestion>()
  const consumedActions = new Set<string>()
  const consumedEvents = new Set<string>()
  const consumedInboundMessages = new Set<string>()
  let disposed = false

  const rememberBounded = (set: Set<string>, value: string, limit: number): void => {
    set.add(value)
    while (set.size > limit) {
      const oldest = set.values().next().value
      if (oldest === undefined) break
      set.delete(oldest)
    }
  }
  const rememberConsumedEvent = (eventId: string): void => {
    rememberBounded(consumedEvents, eventId, CONTROLLER_FEISHU_QUESTION_CONSUMED_EVENT_LIMIT)
  }
  const rememberConsumedAction = (actionId: string): void => {
    rememberBounded(consumedActions, actionId, CONTROLLER_FEISHU_QUESTION_CONSUMED_ACTION_LIMIT)
  }

  const ignored = (
    reason: string,
    ids: { actionId?: string; eventId?: string } = {},
  ): ControllerFeishuQuestionCallbackOutcome => ({
    outcome: 'ignored',
    reason,
    ...(ids.actionId === undefined ? {} : { actionId: ids.actionId }),
    ...(ids.eventId === undefined ? {} : { eventId: ids.eventId }),
  })

  const disposePending = (pending: PendingControllerQuestion): void => {
    if (pendingByAction.get(pending.actionId) === pending) pendingByAction.delete(pending.actionId)
    pending.release()
  }

  /**
   * Reclaim one pending action: remove it from the pending map and release
   * its abort listener. Everything here is synchronous so two callbacks
   * cannot both claim it.
   */
  const takePending = (actionId: string): PendingControllerQuestion | undefined => {
    const pending = pendingByAction.get(actionId)
    if (pending === undefined) return undefined
    pendingByAction.delete(actionId)
    pending.release()
    return pending
  }

  const failPending = (pending: PendingControllerQuestion, reason: unknown, why: string): void => {
    pendingByAction.delete(pending.actionId)
    pending.release()
    pending.reject(reason)
    warn(`superagent-workbench: the controller Feishu question ${pending.questionId} was invalidated (${why}).`)
  }

  /**
   * One question of a (possibly multi-question) request: send its card, await
   * its answer item, and leave nothing pending when it is settled, aborted,
   * disposed or the card cannot be delivered.
   */
  async function askOneQuestion(
    state: {
      sessionId: string
      chatId: string
      questionCount: number
      questionIndex: number
    },
    question: AskUserQuestionItem,
    onCurrent: (pending: PendingControllerQuestion | undefined) => void,
  ): Promise<{ kind: 'answer'; item: AskUserQuestionAnswerItem } | { kind: 'delegate' }> {
    const labels = (question.options ?? []).map(option => option.label)
    let actionId = newActionId()
    if (typeof actionId !== 'string' || actionId.trim() === '') {
      warn('superagent-workbench: the controller Feishu question bridge produced an empty actionId; leaving the question to DSH.')
      return { kind: 'delegate' }
    }
    let attempts = 0
    while (pendingByAction.has(actionId) || consumedActions.has(actionId)) {
      attempts += 1
      if (attempts > 100) {
        warn('superagent-workbench: the controller Feishu question bridge could not produce a fresh actionId; leaving the question to DSH.')
        return { kind: 'delegate' }
      }
      actionId = newActionId()
    }

    let resolveItem!: (item: AskUserQuestionAnswerItem) => void
    let rejectItem!: (reason: unknown) => void
    const itemPromise = new Promise<AskUserQuestionAnswerItem>((resolve, reject) => {
      resolveItem = resolve
      rejectItem = reject
    })
    // A rejection may race a failed send and never be awaited: keep it handled.
    void itemPromise.catch(() => undefined)

    const mode = question.multiSelect === true && labels.length > 0 ? 'multi' : 'single'
    const pending: PendingControllerQuestion = {
      actionId,
      sessionId: state.sessionId,
      questionId: question.id,
      question,
      labels,
      chatId: state.chatId,
      createdAt: now(),
      mode,
      acceptsCustom: question.intent?.kind !== 'approval',
      inboundSessionId: state.sessionId,
      formFields: mode === 'multi'
        ? labels.map((label, index) => ({
          name: controllerFeishuQuestionFormFieldName(index),
          label,
        }))
        : [],
      resolve: resolveItem,
      reject: rejectItem,
      release: () => undefined,
    }
    pendingByAction.set(actionId, pending)
    onCurrent(pending)

    let delivered = false
    try {
      const rendered = renderControllerFeishuQuestionCard({
        question,
        actionId,
        language,
        questionIndex: state.questionIndex,
        questionCount: state.questionCount,
      })
      const result = await deps.sendCard({
        chatId: state.chatId,
        text: controllerFeishuQuestionFallbackText(question, language),
        card: rendered.card,
        idempotencyKey: controllerFeishuQuestionIdempotencyKey(actionId),
      })
      delivered = result.delivered === true
      if (!delivered) {
        warn(
          `superagent-workbench: sending the controller Feishu question card failed: `
            + `${result.detail ?? result.code ?? 'unknown error'}. Leaving the question to DSH.`,
        )
      }
    } catch (error) {
      warn(`superagent-workbench: sending the controller Feishu question card failed: ${errorText(error)}. Leaving the question to DSH.`)
    }
    if (!delivered) {
      // No card was sent: release the pending action and let DSH answer it.
      const current = pendingByAction.get(actionId)
      if (current === pending) takePending(actionId)
      onCurrent(undefined)
      return { kind: 'delegate' }
    }
    const item = await itemPromise
    onCurrent(undefined)
    return { kind: 'answer', item }
  }

  async function handleRequest(
    request: ControllerFeishuQuestionRequest,
    next: ControllerFeishuQuestionNext,
  ): Promise<AskUserQuestionAnswer> {
    if (disposed) return next()
    const agent = request.agent
    if (agent === undefined) return next()
    const sessionId = agentSessionId(agent)
    if (sessionId === undefined) return next()

    // Portfolio Controller takeover stays exactly as before: only a
    // Feishu-originated controller turn is exclusively taken over.
    if (deps.isFeishuTurn(sessionId)) {
      let controllerSessionId: string | undefined
      try {
        const value = await deps.controllerSessionId()
        controllerSessionId = typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
      } catch (error) {
        warn(`superagent-workbench: reading the Portfolio Controller Session for a question failed: ${errorText(error)}`)
        return next()
      }
      if (controllerSessionId !== undefined && controllerSessionId === sessionId) {
        if (!deps.isCardConsumerReady()) return next()

        const unsupported = controllerFeishuQuestionUnsupportedReason(request.questions)
        if (unsupported !== undefined) return next()

        if (request.signal?.aborted) return next()

        let binding: ControllerFeishuBinding | undefined
        try {
          binding = await deps.binding()
        } catch (error) {
          warn(`superagent-workbench: reading the controller Feishu binding for a question failed: ${errorText(error)}`)
          return next()
        }
        if (binding === undefined || binding.kind !== 'p2p') return next()
        const chatId = typeof binding.conversation?.chatId === 'string' ? binding.conversation.chatId.trim() : ''
        if (chatId === '') return next()
        // The binding was awaited: the request may have been cancelled meanwhile.
        if (request.signal?.aborted) return next()

        const questions = request.questions as readonly AskUserQuestionItem[]
        const signal = request.signal
        const answers: AskUserQuestionAnswerItem[] = []
        let current: PendingControllerQuestion | undefined
        let aborted = false

        const invalidateCurrent = (reason: unknown, why: string): void => {
          const pending = current
          if (pending === undefined) return
          current = undefined
          if (pendingByAction.get(pending.actionId) !== pending) return
          failPending(pending, reason, why)
        }
        const onAbort = (): void => {
          aborted = true
          invalidateCurrent(
            signal?.reason ?? new Error('the user question was aborted'),
            'request-aborted',
          )
        }
        if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })

        try {
          for (let index = 0; index < questions.length; index += 1) {
            if (aborted || signal?.aborted) {
              throw signal?.reason ?? new Error('the user question was aborted')
            }
            if (disposed) throw new Error('the controller Feishu question bridge was disposed')
            const outcome = await askOneQuestion(
              { sessionId, chatId, questionCount: questions.length, questionIndex: index },
              questions[index] as AskUserQuestionItem,
              pending => { current = pending },
            )
            if (outcome.kind === 'delegate') {
              if (aborted || signal?.aborted) {
                throw signal?.reason ?? new Error('the user question was aborted')
              }
              return next()
            }
            answers.push(outcome.item)
            current = undefined
          }
          if (aborted || signal?.aborted) {
            throw signal?.reason ?? new Error('the user question was aborted')
          }
          return { answers }
        } finally {
          if (signal !== undefined) signal.removeEventListener('abort', onAbort)
          if (current !== undefined) {
            disposePending(current)
            current = undefined
          }
        }
      }
    }

    return handleDomainLeadOrNext(request, next, sessionId)
  }

  /**
   * Domain Lead dual-channel admission: a uniquely bound Workspace Domain
   * Lead, card consumer ready, a single valid question explicitly marked as a
   * user decision, a usable p2p binding and a by-message-id card updater.
   * Every failed condition leaves the request entirely to DSH.
   */
  async function handleDomainLeadOrNext(
    request: ControllerFeishuQuestionRequest,
    next: ControllerFeishuQuestionNext,
    sessionId: string,
  ): Promise<AskUserQuestionAnswer> {
    if (deps.isDomainLead === undefined || deps.updateCard === undefined) return next()
    let domainLead = false
    try {
      domainLead = await deps.isDomainLead(sessionId)
    } catch (error) {
      warn(`superagent-workbench: resolving the Domain Lead binding for a question failed: ${errorText(error)}`)
      return next()
    }
    if (!domainLead) return next()
    if (!deps.isCardConsumerReady()) return next()

    // A dual question is one decision: a multi-question batch stays on DSH
    // only, because one side could answer only part of the native batch.
    const questions = request.questions
    if (!Array.isArray(questions) || questions.length !== 1) return next()
    const question = questions[0] as AskUserQuestionItem
    if (!isDomainLeadDecisionQuestion(question)) return next()
    if (controllerFeishuQuestionUnsupportedReason(questions) !== undefined) return next()
    if (request.signal?.aborted) return next()

    let binding: ControllerFeishuBinding | undefined
    try {
      binding = await deps.binding()
    } catch (error) {
      warn(`superagent-workbench: reading the controller Feishu binding for a Domain Lead question failed: ${errorText(error)}`)
      return next()
    }
    if (binding === undefined || binding.kind !== 'p2p') return next()
    const chatId = typeof binding.conversation?.chatId === 'string' ? binding.conversation.chatId.trim() : ''
    if (chatId === '') return next()
    if (request.signal?.aborted) return next()

    return handleDomainLeadDual(request, next, sessionId, chatId, question)
  }

  /**
   * Show the same Domain Lead decision in both entries. `next()` starts the
   * ordinary DSH answerers first; the downstream request signal is extended
   * with a bridge-owned cancellation signal so a Feishu-first answer aborts
   * the downstream wait (a caller that observes that signal - such as the
   * bundled client contract - withdraws its card and rejects late answers).
   * This mechanism only runs when this bridge is reached before any
   * exclusive answerer. dl-human-questions/05 observed that the bundled
   * `@deepseek-ai/dsh-api-remotes` forwarder is registered earlier in the
   * shipped Desktop/Web profile and consumes the request first; the plugin
   * therefore registers its `user-questions/request` listener with Cordis
   * `{ prepend: true }`, which puts this bridge outermost so it wraps the
   * signal before calling `next()` into the real forwarder (or any other
   * answerer). The first settlement wins and is idempotent; the Feishu card
   * is patched by message_id to a disabled settled state.
   */
  async function handleDomainLeadDual(
    request: ControllerFeishuQuestionRequest,
    next: ControllerFeishuQuestionNext,
    sessionId: string,
    chatId: string,
    question: AskUserQuestionItem,
  ): Promise<AskUserQuestionAnswer> {
    const labels = (question.options ?? []).map(option => option.label)
    let actionId = newActionId()
    if (typeof actionId !== 'string' || actionId.trim() === '') {
      warn('superagent-workbench: the Domain Lead question bridge produced an empty actionId; leaving the question to DSH.')
      return next()
    }
    let attempts = 0
    while (pendingByAction.has(actionId) || consumedActions.has(actionId)) {
      attempts += 1
      if (attempts > 100) {
        warn('superagent-workbench: the Domain Lead question bridge could not produce a fresh actionId; leaving the question to DSH.')
        return next()
      }
      actionId = newActionId()
    }

    const originalSignal = request.signal
    const dshCancel = new AbortController()
    const downstreamSignal = originalSignal === undefined
      ? dshCancel.signal
      : AbortSignal.any([originalSignal, dshCancel.signal])
    const mutableRequest = request as unknown as { signal?: AbortSignal }
    mutableRequest.signal = downstreamSignal
    const restoreSignal = (): void => {
      if (mutableRequest.signal === downstreamSignal) mutableRequest.signal = originalSignal
    }
    if (mutableRequest.signal !== downstreamSignal) {
      warn('superagent-workbench: the Domain Lead question request signal is not replaceable; leaving the question to DSH.')
      return next()
    }

    let dshPromise: Promise<AskUserQuestionAnswer>
    try {
      dshPromise = Promise.resolve(next())
    } catch (error) {
      restoreSignal()
      throw error
    }

    type DualOutcome =
      | { kind: 'feishu'; item: AskUserQuestionAnswerItem }
      | { kind: 'dsh'; answer: AskUserQuestionAnswer }
      | { kind: 'dsh-error'; error: unknown }
      | { kind: 'expired'; error: unknown }
      | { kind: 'delegate' }
    let outcome: DualOutcome | undefined
    let resolveOutcome!: (value: DualOutcome) => void
    const outcomePromise = new Promise<DualOutcome>((resolve) => { resolveOutcome = resolve })
    let removeOriginalAbort = (): void => undefined
    const mode = question.multiSelect === true && labels.length > 0 ? 'multi' : 'single'
    const pending: PendingControllerQuestion = {
      actionId,
      sessionId,
      questionId: question.id,
      question,
      labels,
      chatId,
      createdAt: now(),
      mode,
      acceptsCustom: question.intent?.kind !== 'approval',
      formFields: mode === 'multi'
        ? labels.map((label, index) => ({
          name: controllerFeishuQuestionFormFieldName(index),
          label,
        }))
        : [],
      resolve: item => finish({ kind: 'feishu', item }),
      reject: reason => finish({ kind: 'expired', error: reason }),
      release: () => { removeOriginalAbort() },
    }
    let patched = false
    let deliveredCardId: string | undefined

    const maybePatch = (): void => {
      if (patched || outcome === undefined || deliveredCardId === undefined) return
      if (outcome.kind === 'delegate') return
      patched = true
      const update = deps.updateCard
      if (update === undefined) return
      let card: FeishuCardJson
      if (outcome.kind === 'feishu') {
        card = renderSettledDomainLeadFeishuQuestionCard({
          question, actionId, language, status: 'answered', answer: outcome.item, answeredVia: 'feishu',
        })
      } else if (outcome.kind === 'dsh') {
        const answer = outcome.answer.answers.find(item => item.id === question.id) ?? outcome.answer.answers[0]
        card = renderSettledDomainLeadFeishuQuestionCard({
          question, actionId, language, status: 'answered', ...(answer === undefined ? {} : { answer }), answeredVia: 'dsh',
        })
      } else {
        card = renderSettledDomainLeadFeishuQuestionCard({
          question, actionId, language, status: 'expired',
        })
      }
      let updatePromise: Promise<{ updated: boolean; code?: string; detail?: string }>
      try {
        updatePromise = update({ messageId: deliveredCardId, card, chatId })
      } catch (error) {
        warn(`superagent-workbench: updating the Domain Lead Feishu question card ${deliveredCardId} failed: ${errorText(error)}`)
        return
      }
      void Promise.resolve(updatePromise).then(
        (result) => {
          if (result?.updated !== true) {
            warn(
              `superagent-workbench: updating the Domain Lead Feishu question card ${deliveredCardId} failed: `
                + `${result?.detail ?? result?.code ?? 'unknown error'}`,
            )
          }
        },
        (error) => {
          warn(`superagent-workbench: updating the Domain Lead Feishu question card ${deliveredCardId} failed: ${errorText(error)}`)
        },
      )
    }

    function finish(nextOutcome: DualOutcome): void {
      if (outcome !== undefined) return
      outcome = nextOutcome
      if (pendingByAction.get(actionId) === pending) pendingByAction.delete(actionId)
      pending.release()
      resolveOutcome(nextOutcome)
      maybePatch()
    }

    pendingByAction.set(actionId, pending)

    if (originalSignal !== undefined) {
      const onOriginalAbort = (): void => {
        finish({
          kind: 'expired',
          error: originalSignal.reason ?? new Error('the user question was aborted'),
        })
      }
      originalSignal.addEventListener('abort', onOriginalAbort, { once: true })
      removeOriginalAbort = () => { originalSignal.removeEventListener('abort', onOriginalAbort) }
      if (originalSignal.aborted) onOriginalAbort()
    }

    void dshPromise.then(
      answer => finish({ kind: 'dsh', answer }),
      error => finish({ kind: 'dsh-error', error }),
    )

    try {
      let result: NotifyTransportResult | undefined
      try {
        result = await deps.sendCard({
          chatId,
          text: domainLeadFeishuQuestionFallbackText(question, language),
          card: renderControllerFeishuQuestionCard({
            question, actionId, language, source: 'domain-lead',
          }).card,
          idempotencyKey: controllerFeishuQuestionIdempotencyKey(actionId),
        })
      } catch (error) {
        warn(`superagent-workbench: sending the Domain Lead Feishu question card failed: ${errorText(error)}. Leaving the question to DSH.`)
      }
      const delivered = result?.delivered === true
      if (delivered && typeof result?.messageId === 'string' && result.messageId.trim() !== '') {
        deliveredCardId = result.messageId.trim()
      }
      if (!delivered) {
        if (result !== undefined) {
          warn(
            `superagent-workbench: sending the Domain Lead Feishu question card failed: `
              + `${result.detail ?? result.code ?? 'unknown error'}. Leaving the question to DSH.`,
          )
        }
        finish({ kind: 'delegate' })
      } else if (deliveredCardId === undefined) {
        warn('superagent-workbench: the Domain Lead Feishu question card was delivered without a message_id; leaving the question to DSH.')
        finish({ kind: 'delegate' })
      }
      maybePatch()
      const settled = await outcomePromise
      if (settled.kind === 'delegate') return await dshPromise
      if (settled.kind === 'feishu') {
        dshCancel.abort(new Error('the question was answered through Feishu'))
        return { answers: [settled.item] }
      }
      if (settled.kind === 'dsh') return settled.answer
      if (settled.kind === 'expired' || settled.kind === 'dsh-error') {
        // A disposed bridge or a cancelled/timed-out request also aborts the
        // downstream wait (observed by the bundled client contract as a
        // withdrawn card; reachability caveat on handleDomainLeadDual).
        dshCancel.abort(settled.error)
        throw settled.error
      }
      return await dshPromise
    } finally {
      if (pendingByAction.get(actionId) === pending) pendingByAction.delete(actionId)
      pending.release()
      restoreSignal()
    }
  }

  async function handleEvent(raw: unknown): Promise<ControllerFeishuQuestionCallbackOutcome | undefined> {
    const parsed = parseControllerFeishuQuestionCallback(raw)
    if (parsed.kind === 'other') return undefined

    if (parsed.kind === 'invalid') {
      warn(`superagent-workbench: ignored a controller question card callback (${parsed.reason}).`)
      return ignored(parsed.reason, {
        ...(parsed.actionId === undefined ? {} : { actionId: parsed.actionId }),
        ...(parsed.eventId === undefined ? {} : { eventId: parsed.eventId }),
      })
    }
    const event = parsed.event
    const ids = { actionId: event.actionId, eventId: event.eventId }

    // A click is only accepted from the currently bound controller p2p chat.
    let binding: ControllerFeishuBinding | undefined
    try {
      binding = await deps.binding()
    } catch (error) {
      warn(`superagent-workbench: reading the controller Feishu binding for a question callback failed: ${errorText(error)}`)
      binding = undefined
    }
    if (binding === undefined || binding.kind !== 'p2p') {
      warn(`superagent-workbench: ignored a controller question card callback: no bound controller p2p chat.`)
      return ignored('no-binding', ids)
    }
    if (binding.conversation?.chatId !== event.chatId) {
      warn(`superagent-workbench: ignored a controller question card callback from a chat that is not the bound controller p2p.`)
      return ignored('chat-not-bound-p2p', ids)
    }

    if (consumedEvents.has(event.eventId)) return ignored('event-already-consumed', ids)
    if (consumedActions.has(event.actionId)) return ignored('action-already-consumed', ids)

    const pending = pendingByAction.get(event.actionId)
    if (pending === undefined) return ignored('unknown-action', ids)
    if (pending.chatId !== event.chatId) return ignored('chat-does-not-match-action', ids)

    let item: AskUserQuestionAnswerItem
    if (event.operation === 'option') {
      if (pending.mode === 'multi') return ignored('form-submission-required', ids)
      if (pending.questionId !== event.questionId) return ignored('question-does-not-match-action', ids)
      const label = event.label
      if (label === undefined || !pending.labels.includes(label)) {
        return ignored('label-is-not-an-option', ids)
      }
      item = { id: pending.questionId, selected: [label] }
    } else {
      if (pending.mode !== 'multi') return ignored('not-a-multi-select-question', ids)
      const chosen = pending.formFields
        .filter(field => isCheckedFormValue(event.formValues?.[field.name]))
        .map(field => field.label)
      if (chosen.length === 0) return ignored('no-selection', ids)
      item = { id: pending.questionId, selected: chosen }
    }

    // Claim synchronously: after this point the action can never answer again.
    const claimed = takePending(event.actionId)
    if (claimed === undefined) return ignored('action-already-consumed', ids)
    rememberConsumedAction(event.actionId)
    rememberConsumedEvent(event.eventId)
    claimed.resolve(item)
    return {
      outcome: 'answered',
      actionId: event.actionId,
      eventId: event.eventId,
      questionId: claimed.questionId,
      labels: [...item.selected],
      ...(item.selected[0] === undefined ? {} : { label: item.selected[0] }),
    }
  }

  async function handleInboundText(inbound: ControllerFeishuQuestionInboundText): Promise<boolean> {
    if (inbound === null || typeof inbound !== 'object') return false
    const chatId = typeof inbound.chatId === 'string' ? inbound.chatId.trim() : ''
    const sessionId = typeof inbound.sessionId === 'string' ? inbound.sessionId.trim() : ''
    const messageId = typeof inbound.messageId === 'string' ? inbound.messageId.trim() : ''
    const text = typeof inbound.text === 'string' ? inbound.text.trim() : ''
    if (chatId === '' || sessionId === '' || text === '') return false
    // The channel's durable ledger already claimed this message_id; a replay
    // that reaches us again must still be owned (not injected as a new turn).
    if (messageId !== '' && consumedInboundMessages.has(messageId)) return true

    const findCandidate = (): PendingControllerQuestion | undefined => {
      let domainLeadCandidate: PendingControllerQuestion | undefined
      for (const pending of pendingByAction.values()) {
        if (!pending.acceptsCustom) continue
        if (pending.chatId !== chatId) continue
        if (pending.inboundSessionId !== undefined) {
          if (pending.inboundSessionId === sessionId) return pending
          continue
        }
        // Domain Lead pending questions are only reachable through this
        // channel's already validated bound-p2p chat; the channel stamps the
        // controller Session id, not the DL Session that owns the question.
        if (domainLeadCandidate === undefined) domainLeadCandidate = pending
      }
      return domainLeadCandidate
    }

    if (findCandidate() === undefined) return false

    // The text handler is only invoked for a validated inbound message, but
    // the binding is read fresh here too so an unbind applies at once.
    let binding: ControllerFeishuBinding | undefined
    try {
      binding = await deps.binding()
    } catch (error) {
      warn(`superagent-workbench: reading the controller Feishu binding for a custom answer failed: ${errorText(error)}`)
      return false
    }
    if (binding === undefined || binding.kind !== 'p2p') return false
    if (binding.conversation?.chatId !== chatId) return false

    const pending = findCandidate()
    if (pending === undefined) return false
    if (pendingByAction.get(pending.actionId) !== pending) return false
    if (messageId !== '' && consumedInboundMessages.has(messageId)) return true

    // Claim synchronously before resolving: a second text (or a card click)
    // can never answer the same question twice.
    pendingByAction.delete(pending.actionId)
    pending.release()
    rememberConsumedAction(pending.actionId)
    if (messageId !== '') rememberBounded(consumedInboundMessages, messageId, CONTROLLER_FEISHU_QUESTION_CONSUMED_ACTION_LIMIT)
    pending.resolve({ id: pending.questionId, selected: [], custom: text })
    return true
  }

  function dispose(): void {
    disposed = true
    for (const pending of [...pendingByAction.values()]) {
      failPending(pending, new Error('the controller Feishu question bridge was disposed'), 'bridge-disposed')
    }
  }

  return {
    handleRequest,
    handleEvent,
    handleInboundText,
    pendingCount: () => pendingByAction.size,
    dispose,
  }
}

/** True when a form checker value means the option is selected. */
function isCheckedFormValue(value: unknown): boolean {
  if (value === true) return true
  if (typeof value === 'string') return value === 'true' || value === '1' || value === 'checked'
  if (typeof value === 'number') return value === 1
  if (isRecord(value)) {
    if (value.checked === true) return true
    if (isCheckedFormValue(value.value)) return true
  }
  return false
}

/**
 * Compose the callback handlers over the one existing `card.action.trigger`
 * consumer.
 *
 * Handlers are tried in order; the first one that returns a defined outcome
 * owns the callback. `undefined` means "not mine, offer it to the next
 * handler". This bridge's handler returns `undefined` for every callback that
 * is not a controller-question action, so the needs-human handler behind it
 * keeps receiving the same callbacks it always did.
 *
 * The consumer only awaits `handleEvent` and ignores its value, so the
 * richer controller-question outcomes share the needs-human outcome type.
 * @param handlers - the chain in priority order (question bridge, then the
 *   existing needs-human handler).
 * @returns a handler the existing consumer accepts unchanged.
 */
export function composeCardCallbackHandlers(
  ...handlers: readonly DeclinableCardCallbackHandler[]
): NeedsHumanCardCallbackHandler {
  return {
    async handleEvent(raw: unknown): Promise<NeedsHumanCardCallbackOutcome> {
      for (const handler of handlers) {
        const outcome = await handler.handleEvent(raw)
        if (outcome !== undefined) return outcome as NeedsHumanCardCallbackOutcome
      }
      return { outcome: 'ignored', reason: 'no composable card callback handler accepted the callback' }
    },
  }
}

/** The Session id of a request's agent, when the request carried one. */
function agentSessionId(agent: ControllerFeishuQuestionAgent): string | undefined {
  const raw = agent.session?.id
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed === '' ? undefined : trimmed
}

function firstString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
