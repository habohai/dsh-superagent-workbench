/**
 * Feishu interactive cards for `run.needs-human` notifications
 * (needs-human-notifications/06).
 *
 * A card is rendered purely from a `NotifyEvent` and its target chat id: the
 * title, the one-line-per-ticket reasons and the next step are the exact 04
 * wording, and every actionable item (a blocked / needs-decision / failed /
 * draft ticket, overall review findings, a dispatch-failed run) gets one row
 * of three buttons:
 *
 *   value = { kind: 'superagent-needs-human', actionId, choice }
 *
 * `actionId` is an opaque, stable id derived from the event identity, the
 * target chat and the item key. The sender writes the mapping to
 * `notifications.json` only after the card transport reported success; the
 * callback handler resolves the clicked value back to the recorded item and
 * its complete choice semantics.
 *
 * The module also carries the lark-cli `interactive` send transport (through
 * the Host's `ctx.subprocess`, the same login and allowlist as ticket 05) and
 * a tiny routing transport that keeps every non-card message on the 05
 * Markdown path unchanged.
 *
 * The production shape is the unified written decision card
 * (notification-experience/10): `renderHumanDecisionCard` renders the written
 * decision question as the title, a body of at most two sentences (an optional
 * readable requirement name plus the existing `whyNow`), and one responsive
 * flow row with one button per real structured option. The recommended option
 * is marked and styled by `recommendedOptionId`, never by its role; there are
 * no generic act / decline / hold buttons, no detail button and no red button.
 * A request without usable options degrades to a grey button-less read-only
 * card. Once any delivered decision card is validly answered, the original
 * message is updated in place to the short button-less receipt rendered by
 * `renderHumanDecisionReceipt` (notification-experience/11): only the question
 * header and the selected option's real label, with no buttons (not even grey
 * disabled ones), no long semantics and no "buttons disabled" note. The legacy
 * human-decision helpers (`humanDecisionCardElements` and
 * `HUMAN_DECISION_CARD_LABELS`) remain only for already-delivered old records'
 * callback compatibility. The legacy per-ticket rows above remain only for an
 * old queued snapshot; a written request is always its own card and is never
 * merged with another.
 *
 * An open major repair request (human-friendly-notifications/06) reuses that
 * exact card: `writtenHumanRequest` returns its written title and four lines,
 * so the header and body are the controller's text and no feature name, ticket
 * id, Worker, UUID, raw error or tool name reaches the card. Its buttons are a
 * conversation reply only; they never approve or settle the request.
 *
 * The system-written authorization request still uses
 * `authorizationDecisionText` for its written title and four-line Markdown
 * fallback. On the unified card the body never exposes the feature directory
 * slug: the generated quoted slug in `whyNow` is replaced with the readable
 * requirement name when one is available, otherwise with neutral wording. It
 * must not show a ticket id, local path, UUID, Worker, raw error or tool name.
 *
 * notification-readability/03 adds the opposite kind of card: a button-less
 * display Card 2.0 for lifecycle interrupts and orchestrator failures
 * (`renderDisplayOnlyCard`). It reuses the shared human content of
 * `notification-render.ts`, carries no button / action value / action record
 * and is independent of the callback consumer. notification-experience/03
 * removes the completed delivery from that path: `run.completed` is sent as
 * exactly two plain-text lines and is never a display or interactive card.
 */

import { createHash } from 'node:crypto'
import type { HostLanguage } from './host-language.js'
import type { NotifyEvent } from './notification-events.js'
import { writtenHumanRequest } from './notification-events.js'
import type { NotificationWrittenRequest } from './notification-events.js'
import {
  deriveNotificationContent,
  humanDecisionDetailParts,
  needsHumanCardContent,
  notificationFieldLabels,
} from './notification-render.js'
import {
  HUMAN_DECISION_OPTION_CONSEQUENCE_LIMIT,
  HUMAN_DECISION_OPTION_ID_LIMIT,
  HUMAN_DECISION_OPTION_LABEL_LIMIT,
  HUMAN_DECISION_OPTION_ROLES,
  HUMAN_DECISION_OPTIONS_MAX,
  HUMAN_DECISION_OPTIONS_MIN,
} from './human-decisions.js'
import type { HumanDecisionDetailFacts, HumanDecisionOption } from './human-decisions.js'
import type { NeedsHumanActionItem } from './notification-render.js'
import {
  NOTIFICATION_CARD_CHOICES,
} from './notification-store.js'
import type {
  NotificationCardActionRecord,
  NotificationCardChoice,
} from './notification-store.js'
import {
  DEFAULT_LARK_CLI_TIMEOUT_MS,
  latestThreadMessageId,
  larkCliIdempotencyKey,
} from './notification-lark.js'
import type {
  NotifySubprocessHandle,
  NotifySubprocessRuntime,
  NotifySubprocessSpawnSpec,
} from './notification-lark.js'
import { validateNotifyTransportMessage } from './notification-transport.js'
import type {
  NotifyTransport,
  NotifyTransportFailureCode,
  NotifyTransportMessage,
  NotifyTransportResult,
} from './notification-transport.js'

/** Value kind every needs-human card button carries in its `value`. */
export const NEEDS_HUMAN_CARD_ACTION_KIND = 'superagent-needs-human'

/**
 * Value kind of the "see details" button of a human decision card
 * (human-friendly-notifications/03).
 *
 * It is deliberately a second kind: a detail click is not a choice. It sends
 * the detailed version of the request into the same Feishu conversation and
 * never injects a reply into the controller session.
 */
export const HUMAN_DECISION_CARD_DETAIL_ACTION_KIND = 'superagent-human-decision-detail'

/** How long a recorded card button action stays acceptable to the callback. */
export const NEEDS_HUMAN_CARD_ACTION_TTL_MS = 30 * 24 * 60 * 60 * 1000

/** Bounded collected output for one card-related lark-cli invocation. */
const LARK_CLI_OUTPUT_MAX_BYTES = 64 * 1024

/** Grace period the subprocess service has to terminate a timed-out child. */
const LARK_CLI_TERMINATION_GRACE_MS = 2_000

/** Longest error detail kept on an invocation outcome. */
const LARK_CLI_DETAIL_LIMIT = 2_000

/** The visible button labels, one per language and choice. */
const CHOICE_LABELS: Record<HostLanguage, Record<NotificationCardChoice, string>> = {
  zh: { act: '按建议处理', decline: '拒绝', hold: '挂起' },
  en: { act: 'Act on the suggestion', decline: 'Decline', hold: 'Hold' },
}

/**
 * Feishu button type per choice: the recommendation is the one solid button
 * and everything else stays neutral. There is deliberately no red "decline"
 * button on any card this Host sends.
 */
const CHOICE_BUTTON_TYPE: Record<NotificationCardChoice, string> = {
  act: 'primary',
  decline: 'default',
  hold: 'default',
}

/**
 * The short phone labels of a human decision card, one set per language.
 *
 * Four buttons in two rows of two: `act` and `detail` on the first row,
 * `decline` and `hold` on the second. A label is a short action only: it never
 * carries a feature name or a ticket number.
 */
export const HUMAN_DECISION_CARD_LABELS: Record<
  HostLanguage,
  Record<NotificationCardChoice | 'detail', string>
> = {
  zh: { act: '按建议办', detail: '看详情', decline: '我有其他想法', hold: '先放着' },
  en: {
    act: 'Act on the suggestion',
    detail: 'See details',
    decline: 'I have another idea',
    hold: 'Leave it for now',
  },
}

/** The JSON document passed to lark-cli as an interactive message `content`. */
export type FeishuCardJson = Record<string, unknown>

/**
 * The persistent facts of one button item, without the send-time expiry /
 * consumption stamps the store adds. Every field is enough to rebuild the
 * injected message and the answered receipt later.
 */
export type NeedsHumanCardAction = Omit<NotificationCardActionRecord, 'createdAt' | 'expiresAt' | 'consumed'> & {
  /**
   * The real structured options a written card rendered (notification-experience/10).
   * Absent on legacy records, which keep the old generic button protocol.
   */
  options?: HumanDecisionOption[]
  /** The option id whose button carried the recommended marker, when any. */
  recommendedOptionId?: string
  /**
   * Marks the inert bookkeeping record of a button-less read-only card. The
   * card renders no callback at all; the marker lets the callback refuse a
   * fabricated click while the sender can still attach the card and persist
   * its message id for later invalidation.
   */
  readOnly?: true
}

/** One pure card render: the Feishu JSON plus the action mappings it encodes. */
export interface RenderedNeedsHumanCard {
  card: FeishuCardJson
  actions: NeedsHumanCardAction[]
}

/** The event facts one human decision card is rendered from. */
export interface HumanDecisionCardSource {
  workspace: string
  feature: string
  stateVersion: string
  /** The written title and four lines; a DL escalation or a major repair request. */
  decision: NotificationWrittenRequest
  /** Optional readable requirement name (the event's `displayTitle`). */
  requirementName?: string
  /**
   * Keep an existing actionId when rebuilding an already delivered active card
   * in place (notification-experience/16). Omitted means derive a new one.
   */
  actionId?: string
  /**
   * The per-event dedupe item key (`decision:<id>` or `repair:<id>`). It is
   * part of the opaque actionId, so the two sources keep separate click slots;
   * omitted means `decision:<id>`.
   */
  itemKey?: string
}

/**
 * A readable requirement name suitable for a person-facing sentence.
 *
 * Only the explicit display title is considered: the feature directory slug is
 * never used as a fallback, and a title identical to that slug is ignored.
 */
function usableRequirementName(value: string | undefined, feature?: string): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (feature !== undefined && trimmed === feature.trim()) return undefined
  return trimmed
}

/**
 * Validate and copy the structured options a written decision carries.
 *
 * Only two or three well-formed options with unique ids and unique act /
 * decline / hold roles qualify. Anything absent or malformed yields undefined
 * as a whole: the card never invents, repairs or partially renders options.
 */
function usableOptions(decision: NotificationWrittenRequest): HumanDecisionOption[] | undefined {
  const raw = (decision as NotificationWrittenRequest & { options?: unknown }).options
  if (!Array.isArray(raw)) return undefined
  if (raw.length < HUMAN_DECISION_OPTIONS_MIN || raw.length > HUMAN_DECISION_OPTIONS_MAX) return undefined
  const options: HumanDecisionOption[] = []
  const ids = new Set<string>()
  const roles = new Set<string>()
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return undefined
    const value = entry as Record<string, unknown>
    const id = typeof value.id === 'string' ? value.id.trim() : ''
    const label = typeof value.label === 'string' ? value.label.trim() : ''
    const role = value.role
    if (id === '' || id.length > HUMAN_DECISION_OPTION_ID_LIMIT) return undefined
    if (label === '' || label.length > HUMAN_DECISION_OPTION_LABEL_LIMIT) return undefined
    if (typeof role !== 'string' || !(HUMAN_DECISION_OPTION_ROLES as readonly string[]).includes(role)) {
      return undefined
    }
    if (ids.has(id) || roles.has(role)) return undefined
    let consequence: string | undefined
    if (value.consequence !== undefined) {
      if (typeof value.consequence !== 'string') return undefined
      const trimmed = value.consequence.trim()
      if (trimmed === '' || trimmed.length > HUMAN_DECISION_OPTION_CONSEQUENCE_LIMIT) return undefined
      consequence = trimmed
    }
    ids.add(id)
    roles.add(role)
    options.push({
      id,
      label,
      role: role as HumanDecisionOption['role'],
      ...(consequence === undefined ? {} : { consequence }),
    })
  }
  return options
}

/**
 * The recommended option id only when it names one of the rendered options.
 * A missing or dangling id means "no recommended marker", never a role guess.
 */
export function recommendedHumanDecisionOptionId(
  options: readonly HumanDecisionOption[],
  value: unknown,
): string | undefined {
  if (typeof value !== 'string') return undefined
  const id = value.trim()
  return options.some(option => option.id === id) ? id : undefined
}

/** The localized suffix that marks the recommended option on its button. */
export const HUMAN_DECISION_RECOMMENDED_LABELS: Record<HostLanguage, string> = {
  zh: '推荐',
  en: 'Recommended',
}

/** Neutral placeholders for the roles a two-option card does not offer. */
const NOT_OFFERED_LABELS: Record<HostLanguage, string> = {
  zh: '本次未提供此选项',
  en: 'Not offered for this decision',
}

/** Neutral semantics stored for a role a two-option card does not offer. */
const NOT_OFFERED_SEMANTICS: Record<HostLanguage, string> = {
  zh: '这个选择不在本次决定提供的选项里。',
  en: 'This choice is not offered by this decision.',
}

/**
 * Derive the opaque, stable actionId of one actionable card item.
 *
 * The digest covers the event identity, the target chat and the per-event
 * item key, so the same button retried to the same chat keeps the same id,
 * another chat's card gets a different id, and no information about the
 * ticket / semantics is readable from the id itself.
 * @param input - event identity, chatId and the per-event item key.
 * @returns an opaque `nh_` prefixed id.
 */
export function needsHumanCardActionId(input: {
  workspace: string
  feature: string
  stateVersion: string
  chatId: string
  itemKey: string
}): string {
  const material = [
    'superagent-needs-human:card-action:v1',
    input.workspace,
    input.feature,
    input.stateVersion,
    input.chatId,
    input.itemKey,
  ].join('\u0000')
  return `nh_${createHash('sha256').update(material).digest('hex').slice(0, 32)}`
}

/**
 * The action mappings of one rendered needs-human card.
 *
 * This is pure: the same event, language, chat and thread always yields the
 * same ids, labels and complete choice semantics. One item produces three
 * choices (`act` / `decline` / `hold`) that share its actionId; when the card
 * has more than one item every button label is prefixed with the item's short
 * label (a ticket id for ticket items), so a multi-ticket card says which
 * ticket a click is about.
 */
export function needsHumanCardActions(
  event: NotifyEvent,
  language: HostLanguage,
  chatId: string,
  threadId?: string,
): NeedsHumanCardAction[] {
  if (event.kind !== 'run.needs-human') return []
  const written = writtenHumanRequest(event)
  if (written !== undefined) {
    return [humanDecisionCardAction({
      workspace: event.workspace,
      feature: event.feature,
      stateVersion: event.stateVersion,
      decision: written,
      ...(event.displayTitle === undefined ? {} : { requirementName: event.displayTitle }),
      ...(event.itemKey === undefined ? {} : { itemKey: event.itemKey }),
    }, language, chatId, threadId)]
  }
  const content = needsHumanCardContent(event, language)
  return buildCardActions(
    event,
    content.title,
    content.items,
    language,
    chatId,
    threadId,
    content.items.length > 1,
  )
}

function buildCardActions(
  event: NotifyEvent,
  title: string,
  items: readonly NeedsHumanActionItem[],
  language: HostLanguage,
  chatId: string,
  threadId: string | undefined,
  prefixLabels: boolean,
): NeedsHumanCardAction[] {
  return items.map((item) => {
    const labels = { ...CHOICE_LABELS[language] }
    if (prefixLabels) {
      for (const choice of NOTIFICATION_CARD_CHOICES) {
        labels[choice] = `${item.shortLabel} · ${labels[choice]}`
      }
    }
    return {
      actionId: needsHumanCardActionId({
        workspace: event.workspace,
        feature: event.feature,
        stateVersion: event.stateVersion,
        chatId,
        itemKey: item.key,
      }),
      workspace: event.workspace,
      feature: event.feature,
      eventKind: 'run.needs-human',
      stateVersion: event.stateVersion,
      chatId,
      ...(threadId === undefined ? {} : { threadId }),
      itemKey: item.key,
      itemKind: item.kind,
      ...(item.ticketId === undefined ? {} : { ticketId: item.ticketId }),
      itemLabel: item.shortLabel,
      title,
      language,
      choiceLabels: labels,
      choiceSemantics: {
        act: item.texts.act,
        decline: item.texts.decline,
        hold: item.texts.hold,
      },
    }
  })
}

/**
 * Render one `run.needs-human` event as a Feishu interactive card.
 *
 * Title, reason rows and next step are the 04 Markdown content without its
 * `##` marker and 1/2/3 reply block. There is no local path, no table and the
 * ticket title appears only in its reason row; button labels carry the ticket
 * id only when several items need to be told apart.
 * @param event - the needs-human event to render.
 * @param language - Host output language.
 * @param chatId - target chat (also part of every actionId).
 * @param threadId - optional thread target, recorded for audit.
 * @returns the card JSON and the action mappings it encodes.
 */
export function renderNeedsHumanCard(
  event: NotifyEvent,
  language: HostLanguage,
  chatId: string,
  threadId?: string,
): RenderedNeedsHumanCard {
  const written = writtenHumanRequest(event)
  if (written !== undefined) {
    return renderHumanDecisionCard({
      workspace: event.workspace,
      feature: event.feature,
      stateVersion: event.stateVersion,
      decision: written,
      ...(event.displayTitle === undefined ? {} : { requirementName: event.displayTitle }),
      ...(event.itemKey === undefined ? {} : { itemKey: event.itemKey }),
    }, language, chatId, threadId)
  }
  const content = needsHumanCardContent(event, language)
  const actions = buildCardActions(
    event,
    content.title,
    content.items,
    language,
    chatId,
    threadId,
    content.items.length > 1,
  )
  return {
    card: buildNeedsHumanCardJson(content.title, content.rows, content.nextStepLine, actions, language),
    actions,
  }
}

/**
 * The short body of a written decision card: at most two sentences.
 *
 * With a usable human-readable requirement name the first sentence names it
 * and the second is the existing `whyNow`; without one the body is just that
 * shorter `whyNow`. The feature slug is never substituted for a missing name.
 */
function humanDecisionCardBody(
  decision: NotificationWrittenRequest,
  requirementName: string | undefined,
  language: HostLanguage,
  feature: string,
): string {
  const reason = humanDecisionWhyNow(decision, requirementName, language, feature)
  if (requirementName === undefined) return reason
  if (language === 'zh') return `「${requirementName}」需要你决定。${reason}`
  return `You need to decide about “${requirementName}”. ${reason}`
}

/**
 * The existing `whyNow`, with only a quoted feature directory slug replaced.
 *
 * The system-written authorization request historically names its feature
 * directory in the generated reason (`Requirement “demo” ...`). The unified
 * card must not show that internal slug: when a readable requirement name is
 * available the same quoted phrase names it instead, and without one the
 * generated phrase becomes neutral wording. No other written content is
 * rewritten and no model paraphrases it.
 */
function humanDecisionWhyNow(
  decision: NotificationWrittenRequest,
  requirementName: string | undefined,
  language: HostLanguage,
  feature: string,
): string {
  const raw = decision.whyNow.trim()
  const slug = typeof feature === 'string' ? feature.trim() : ''
  if (slug === '') return raw
  let reason = raw
  if (decision.source === 'authorization') {
    const zhNamed = requirementName === undefined ? '当前需求' : `需求「${requirementName}」`
    const enNamed = requirementName === undefined ? 'This requirement' : `Requirement “${requirementName}”`
    reason = reason
      .split(`需求「${slug}」`).join(zhNamed)
      .split(`Requirement “${slug}”`).join(enNamed)
      .split(`Requirement "${slug}"`).join(enNamed)
  }
  const named = requirementName ?? (language === 'zh' ? '当前需求' : 'this requirement')
  for (const [open, close] of [['「', '」'], ['“', '”'], ['"', '"']] as const) {
    reason = reason.split(`${open}${slug}${close}`).join(`${open}${named}${close}`)
  }
  return reason
}

/** Localized display text of one active option, including its recommended marker. */
function humanDecisionOptionText(
  option: HumanDecisionOption,
  recommended: boolean,
  language: HostLanguage,
): string {
  const label = recommended && language === 'zh'
    ? `${option.label}（${HUMAN_DECISION_RECOMMENDED_LABELS.zh}）`
    : recommended
      ? `${option.label} (${HUMAN_DECISION_RECOMMENDED_LABELS.en})`
      : option.label
  return label
}

/**
 * The buttons of one written decision card: exactly one per real option.
 *
 * There is no generic act / decline / hold button, no detail button and no
 * red button. The callback still carries the option's existing
 * `act` / `decline` / `hold` role; the visible text is the option's own short
 * label, with an explicit recommended marker and solid style following
 * `recommendedOptionId` (never the role). An answered card is never this grey
 * disabled form: it becomes the button-less receipt of
 * {@link renderHumanDecisionReceipt}.
 */
export function humanDecisionOptionButtons(input: {
  actionId: string
  options: readonly HumanDecisionOption[]
  recommendedOptionId?: string
  language: HostLanguage
}): Record<string, unknown>[] {
  return input.options.map(option => ({
    tag: 'button',
    text: {
      tag: 'plain_text',
      content: humanDecisionOptionText(
        option,
        option.id === input.recommendedOptionId,
        input.language,
      ),
    },
    type: option.id === input.recommendedOptionId ? 'primary' : 'default',
    width: 'default',
    behaviors: [{
      type: 'callback',
      value: {
        kind: NEEDS_HUMAN_CARD_ACTION_KIND,
        actionId: input.actionId,
        choice: option.role,
      },
    }],
  }))
}

/**
 * One responsive row for the real option buttons.
 *
 * Card 2.0 `column_set.flex_mode: 'flow'` lays the option columns out side by
 * side while they fit and wraps the remaining column(s) onto the next line
 * when the available width is too narrow. There is one row and no device,
 * breakpoint or source branch; Feishu decides the wrap from the real width.
 */
export function humanDecisionOptionRow(input: {
  actionId: string
  options: readonly HumanDecisionOption[]
  recommendedOptionId?: string
  language: HostLanguage
}): Record<string, unknown> {
  return {
    tag: 'column_set',
    flex_mode: 'flow',
    columns: humanDecisionOptionButtons(input).map(button => ({
      tag: 'column',
      width: 'auto',
      elements: [button],
    })),
  }
}

/**
 * Render one human decision request as its unified Card 2.0 card
 * (notification-experience/10).
 *
 * Header = the written decision question (`decision.title`). Body = at most two
 * sentences: an optional first sentence naming the readable requirement
 * (`source.requirementName`, never the feature slug) plus the existing
 * `whyNow`. With usable structured `options` the body is followed by one
 * responsive flow row with one real-label button per option; the recommended
 * one carries an explicit marker and solid style by `recommendedOptionId`.
 * Without usable options the card is a grey, button-less read-only fallback
 * and no option, label or callback is invented.
 * @param source - event identity, optional readable name and written decision.
 * @param language - Host output language.
 * @param chatId - target chat (also part of the derived actionId).
 * @param threadId - optional thread target, recorded for audit.
 * @returns the card JSON and its single action / bookkeeping record.
 */
export function renderHumanDecisionCard(
  source: HumanDecisionCardSource,
  language: HostLanguage,
  chatId: string,
  threadId?: string,
): RenderedNeedsHumanCard {
  const decision = source.decision
  const action = humanDecisionCardAction(source, language, chatId, threadId)
  const body = humanDecisionCardBody(
    decision,
    usableRequirementName(source.requirementName, source.feature),
    language,
    source.feature,
  )
  const options = usableOptions(decision)
  if (options === undefined) {
    return { card: buildReadOnlyHumanDecisionCardJson(decision.title, body), actions: [action] }
  }
  return {
    card: buildActiveHumanDecisionCardJson({
      title: decision.title,
      body,
      actionId: action.actionId,
      options,
      ...(action.recommendedOptionId === undefined ? {} : { recommendedOptionId: action.recommendedOptionId }),
      language,
    }),
    actions: [action],
  }
}

/**
 * The persisted action of one human decision card.
 *
 * It is one record per request (not one per choice): the rendered option
 * buttons share its actionId and its complete choice semantics. For a new
 * options-bearing card `choiceLabels` holds each offered option's real label
 * under its callback role, and `options` / `recommendedOptionId` preserve the
 * rendered choices for the callback and for a later in-place rebuild. A
 * no-options card instead produces an inert `readOnly` bookkeeping record:
 * the card carries no button or callback at all, and the callback refuses any
 * fabricated click; its message id can still be tracked for invalidation.
 * `detail` stays available for legacy detail clicks, authorization handoff,
 * idempotency and version staleness checks even though no new card renders a
 * detail button.
 * @param source - workspace / feature / stateVersion and the written request.
 * @param language - Host output language.
 * @param chatId - target chat.
 * @param threadId - optional thread target.
 * @returns the action mapping the sender records after delivery.
 */
export function humanDecisionCardAction(
  source: HumanDecisionCardSource,
  language: HostLanguage,
  chatId: string,
  threadId?: string,
): NeedsHumanCardAction {
  const decision = source.decision
  const legacyLabels = HUMAN_DECISION_CARD_LABELS[language]
  const itemKey = source.itemKey ?? `decision:${decision.id}`
  const options = usableOptions(decision)
  const recommendedOptionId = options === undefined
    ? undefined
    : recommendedHumanDecisionOptionId(
        options,
        (decision as NotificationWrittenRequest & { recommendedOptionId?: unknown }).recommendedOptionId,
      )
  const actionId = typeof source.actionId === 'string' && source.actionId.trim() !== ''
    ? source.actionId
    : needsHumanCardActionId({
        workspace: source.workspace,
        feature: source.feature,
        stateVersion: source.stateVersion,
        chatId,
        itemKey,
      })
  const labels: Record<NotificationCardChoice, string> = options === undefined
    ? { act: NOT_OFFERED_LABELS[language], decline: NOT_OFFERED_LABELS[language], hold: NOT_OFFERED_LABELS[language] }
    : {
        act: options.find(option => option.role === 'act')?.label ?? NOT_OFFERED_LABELS[language],
        decline: options.find(option => option.role === 'decline')?.label ?? NOT_OFFERED_LABELS[language],
        hold: options.find(option => option.role === 'hold')?.label ?? NOT_OFFERED_LABELS[language],
      }
  const semantics = humanDecisionChoiceSemantics(decision, language)
  if (options !== undefined) {
    for (const choice of NOTIFICATION_CARD_CHOICES) {
      if (!options.some(option => option.role === choice)) semantics[choice] = NOT_OFFERED_SEMANTICS[language]
    }
  }
  return {
    actionId,
    workspace: source.workspace,
    feature: source.feature,
    eventKind: 'run.needs-human',
    stateVersion: source.stateVersion,
    chatId,
    ...(threadId === undefined ? {} : { threadId }),
    itemKey,
    itemKind: 'human-decision',
    itemLabel: decision.title,
    title: decision.title,
    language,
    choiceLabels: labels,
    choiceSemantics: semantics,
    ...(options === undefined
      ? { readOnly: true as const }
      : {
          options,
          ...(recommendedOptionId === undefined ? {} : { recommendedOptionId }),
        }),
    detail: {
      label: legacyLabels.detail,
      requestId: decision.id,
      version: decision.version,
      // An authorization request is about the feature's run scope, not one
      // ticket; a conversation question belongs to no ticket at all.
      ...(decision.source === 'authorization'
        ? { task: source.feature }
        : decision.task === undefined
          ? {}
          : { task: detailTicketNumber(source.feature, decision.task) }),
      title: decision.title,
      whyNow: decision.whyNow,
      recommendation: decision.recommendation,
      howToReply: decision.howToReply,
    },
  }
}

/**
 * The structured options recorded on an action record, when it carries valid
 * new-style option metadata. `undefined` means a legacy generic-button record
 * (or the inert read-only record), whose old callback protocol stays intact.
 */
export function humanDecisionActionOptions(
  record: { detail?: unknown; options?: unknown; readOnly?: unknown },
): HumanDecisionOption[] | undefined {
  const raw = record.options
  if (!Array.isArray(raw)) return undefined
  return usableOptions({ options: raw } as unknown as NotificationWrittenRequest)
}

/** Whether an action record is the inert bookkeeping record of a read-only card. */
export function isReadOnlyHumanDecisionAction(
  record: { detail?: unknown; options?: unknown; readOnly?: unknown },
): boolean {
  return record.readOnly === true
}

/**
 * The feature-qualified ticket number the detail message names.
 *
 * `requestRepair` accepts `<NN>` and `<feature>/<NN>`; the detail view names the
 * ticket exactly once, so an already-qualified value is kept as written.
 */
function detailTicketNumber(feature: string, task: string): string {
  return task.startsWith(`${feature}/`) ? task : `${feature}/${task}`
}

/**
 * The complete meaning of each choice of one decision card.
 *
 * These are the sentences injected into the controller session when a button
 * is clicked; a click never changes a ticket, a grant or a run by itself.
 * Each one states the person's answer rather than asserting a state change.
 * @param decision - the written request.
 * @param language - Host output language.
 * @returns one full sentence per choice.
 */
export function humanDecisionChoiceSemantics(
  decision: NotificationWrittenRequest,
  language: HostLanguage,
): Record<NotificationCardChoice, string> {
  if (language === 'zh') {
    return {
      act: `就按我的建议办：${decision.recommendation}`,
      decline: '我有其他想法，会在对话里补充说明；在我说明之前不要按建议执行，也不要改票、授权或重跑。',
      hold: '先放着：保持现状，不改票、不授权、不重跑，也不自动催；需要时我会再回复。',
    }
  }
  return {
    act: `Act on my recommendation: ${decision.recommendation}`,
    decline: 'I have another idea and will explain it in the conversation; do not act on the recommendation before that, and do not change a ticket, a grant or a run.',
    hold: 'Leave it for now — keep the current state: no ticket change, no authorization, no rerun and no reminder; I will reply when needed.',
  }
}

/**
 * The legacy 2×2 body of an already-sent generic decision card.
 *
 * New cards never call this: notification-experience/10 renders the real
 * options through {@link humanDecisionOptionRow}. This helper is retained only
 * so an already-delivered legacy record can still be updated in its original
 * (unanswered) shape. Row 1 is the recommendation and the detail button, row 2
 * the other two choices; each row is a Card 2.0 `column_set` of two `weighted`
 * columns behind `flex_mode: 'none'`, every button `fill`. An answered card is
 * never this disabled form: it becomes the button-less receipt of
 * {@link renderHumanDecisionReceipt}.
 * @param input - body, actionId and labels.
 * @returns the legacy card elements, in order.
 */
export function humanDecisionCardElements(input: {
  body: string
  actionId: string
  labels: Record<NotificationCardChoice | 'detail', string>
}): Record<string, unknown>[] {
  const button = (choice: NotificationCardChoice): Record<string, unknown> => ({
    tag: 'button',
    text: {
      tag: 'plain_text',
      content: input.labels[choice],
    },
    type: CHOICE_BUTTON_TYPE[choice],
    width: 'fill',
    behaviors: [{
      type: 'callback',
      value: { kind: NEEDS_HUMAN_CARD_ACTION_KIND, actionId: input.actionId, choice },
    }],
  })
  const detail: Record<string, unknown> = {
    tag: 'button',
    text: {
      tag: 'plain_text',
      content: input.labels.detail,
    },
    type: 'default',
    width: 'fill',
    behaviors: [{
      type: 'callback',
      value: { kind: HUMAN_DECISION_CARD_DETAIL_ACTION_KIND, actionId: input.actionId },
    }],
  }
  // `flex_mode: 'none'` keeps `width: 'weighted'` in effect; the two columns
  // of every row then use the same 1:1 split regardless of their content.
  const row = (left: Record<string, unknown>, right: Record<string, unknown>): Record<string, unknown> => ({
    tag: 'column_set',
    flex_mode: 'none',
    columns: [
      { tag: 'column', width: 'weighted', weight: 1, elements: [left] },
      { tag: 'column', width: 'weighted', weight: 1, elements: [right] },
    ],
  })
  return [
    { tag: 'markdown', content: input.body },
    row(button('act'), detail),
    row(button('decline'), button('hold')),
  ]
}

/**
 * Build an options-bearing active decision card (Card 2.0, default width).
 *
 * Only the fresh blue active card is built here: it renders one responsive
 * flow row with exactly the real option buttons. An answered card is replaced
 * by the button-less receipt of {@link renderHumanDecisionReceipt}.
 */
export function buildActiveHumanDecisionCardJson(input: {
  title: string
  body: string
  actionId: string
  options: readonly HumanDecisionOption[]
  recommendedOptionId?: string
  language: HostLanguage
}): FeishuCardJson {
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    header: {
      template: 'blue',
      title: { tag: 'plain_text', content: input.title },
    },
    body: {
      padding: '12px 12px 20px 12px',
      elements: [
        { tag: 'markdown', content: input.body },
        humanDecisionOptionRow({
          actionId: input.actionId,
          options: input.options,
          ...(input.recommendedOptionId === undefined ? {} : { recommendedOptionId: input.recommendedOptionId }),
          language: input.language,
        }),
      ],
    },
  }
}

/** Input of {@link renderHumanDecisionReceipt}. */
export interface HumanDecisionReceiptInput {
  /** The decision question; it stays the header of the answered card. */
  title: string
  /** The real label of the option the person chose, never a generic or marked label. */
  selectedLabel: string
  language: HostLanguage
  /**
   * Optional item context for an already-delivered legacy per-ticket card,
   * whose shared header alone does not say which item was answered. New
   * written decision cards never pass it.
   */
  itemLabel?: string
}

/**
 * Render the short, button-less receipt that replaces an answered decision
 * card in place (notification-experience/11).
 *
 * The receipt keeps only two facts: the question as the grey header and the
 * chosen option's real label. It contains no button, `disabled` button,
 * callback value / behavior, action record, long choice-semantics sentence,
 * operator name, timestamp or "buttons are disabled" note. Pure rendering
 * only: the caller updates the original message with the existing callback
 * token and never recalls it or sends a second replacement message.
 * @param input - question title, selected real label, language and legacy context.
 * @returns the Card 2.0 JSON to update the answered message with.
 */
export function renderHumanDecisionReceipt(input: HumanDecisionReceiptInput): FeishuCardJson {
  const zh = input.language === 'zh'
  const context = typeof input.itemLabel === 'string' && input.itemLabel.trim() !== ''
    ? (zh ? `（${input.itemLabel}）` : ` (${input.itemLabel})`)
    : ''
  const body = zh
    ? `**已选择：** ${input.selectedLabel}${context}`
    : `**Selected:** ${input.selectedLabel}${context}`
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    header: {
      template: 'grey',
      title: { tag: 'plain_text', content: input.title },
    },
    body: {
      padding: '12px 12px 20px 12px',
      elements: [{ tag: 'markdown', content: body }],
    },
  }
}

/** Build the grey, button-less read-only fallback for a no-options record. */
function buildReadOnlyHumanDecisionCardJson(title: string, body: string): FeishuCardJson {
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    header: {
      template: 'grey',
      title: { tag: 'plain_text', content: title },
    },
    body: {
      padding: '12px 12px 20px 12px',
      elements: [{ tag: 'markdown', content: body }],
    },
  }
}

/** Input of {@link renderSupersededHumanDecisionCard}. */
export interface SupersededHumanDecisionCardInput {
  /** The original decision question; it stays the header of the old card. */
  title: string
  /** Optional readable requirement name already carried by the old card. */
  requirementName?: string
  language: HostLanguage
}

/**
 * Render the button-less terminal state for a decision card whose decision has
 * been superseded by a substantively new card (notification-experience/15).
 *
 * Pure rendering only: it sends nothing, revokes nothing and never touches
 * storage. The caller updates the old message by its persisted message id with
 * this grey card. It contains no button, callback behavior, action value or
 * action record, and never echoes a ticket / feature slug or internal marker.
 * @param input - original title, optional readable requirement name, language.
 * @returns the Card 2.0 JSON to update the old message with.
 */
export function renderSupersededHumanDecisionCard(
  input: SupersededHumanDecisionCardInput,
): FeishuCardJson {
  const name = usableRequirementName(input.requirementName)
  const zh = input.language === 'zh'
  const body = zh
    ? name === undefined
      ? '这项决定已有更新版本，这张旧卡已失效，请以最新发出的决策卡为准。'
      : `「${name}」的这项决定已有更新版本，这张旧卡已失效，请以最新发出的决策卡为准。`
    : name === undefined
      ? 'A newer version replaces this decision. This old card is no longer active; use the latest decision card.'
      : `A newer version replaces the decision about “${name}”. This old card is no longer active; use the latest decision card.`
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    header: {
      template: 'grey',
      title: { tag: 'plain_text', content: input.title },
    },
    body: {
      padding: '12px 12px 20px 12px',
      elements: [{ tag: 'markdown', content: body }],
    },
  }
}

/** Alias of {@link renderSupersededHumanDecisionCard} for "invalidated" callers. */
export function renderInvalidatedHumanDecisionCard(
  input: SupersededHumanDecisionCardInput,
): FeishuCardJson {
  return renderSupersededHumanDecisionCard(input)
}

/** Source for {@link rebuildHumanDecisionCard}; the original actionId is required. */
export interface RebuildHumanDecisionCardSource extends HumanDecisionCardSource {
  /** The actionId already persisted for the active card being rebuilt in place. */
  actionId: string
}

/**
 * Rebuild an already-delivered active decision card from updated content while
 * preserving its original actionId (notification-experience/16).
 *
 * Pure rendering only: it sends nothing, updates no message and changes no
 * store. The caller passes the original actionId plus the updated written
 * decision (and readable requirement name) and then applies the returned card /
 * action mapping through its own update and persistence path. The returned
 * action keeps the same actionId and real option role semantics, refreshes the
 * rendered labels / options / recommended id, and refreshes the detail version
 * so later staleness checks and answers use the new content. When the updated
 * decision has no usable options the result is the read-only button-less form.
 * @param source - updated decision facts plus the original actionId.
 * @param language - Host output language.
 * @param chatId - target chat of the original card.
 * @param threadId - optional original thread target.
 * @returns the rebuilt card JSON and its refreshed single action mapping.
 */
export function rebuildHumanDecisionCard(
  source: RebuildHumanDecisionCardSource,
  language: HostLanguage,
  chatId: string,
  threadId?: string,
): RenderedNeedsHumanCard {
  return renderHumanDecisionCard({ ...source, actionId: source.actionId }, language, chatId, threadId)
}

/** Alias of {@link rebuildHumanDecisionCard}. */
export function rebuildActiveHumanDecisionCard(
  source: RebuildHumanDecisionCardSource,
  language: HostLanguage,
  chatId: string,
  threadId?: string,
): RenderedNeedsHumanCard {
  return rebuildHumanDecisionCard(source, language, chatId, threadId)
}

/**
 * Render the "see details" message as a Card 2.0 with the same bounded width
 * as the decision card. The Markdown text fallback is still sent alongside for
 * transports without card support.
 * @param facts - the request plus whatever detail data is readable.
 * @param language - Host output language.
 * @returns the detail card JSON.
 */
export function renderHumanDecisionDetailCard(
  facts: HumanDecisionDetailFacts,
  language: HostLanguage,
): FeishuCardJson {
  const parts = humanDecisionDetailParts(facts, language)
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    header: {
      template: 'grey',
      title: { tag: 'plain_text', content: parts.title },
    },
    body: {
      padding: '12px 12px 16px 12px',
      elements: [{ tag: 'markdown', content: parts.body }],
    },
  }
}

/** Semantic header colour of a button-less display Card 2.0. */
export type DisplayCardHeaderTemplate = 'green' | 'orange' | 'red'

/**
 * Whether an event is delivered as a button-less display Card 2.0
 * (notification-readability/03).
 *
 * Only the historical informational notices become button-less cards: a run
 * lifecycle interrupt (`stopped` / `needs-decision` / `findings`) and an
 * orchestrator failure (both retired as active sources by
 * notification-experience/01, still rendered here for old events). A completed
 * delivery (`run.completed`) is never a card (notification-experience/03): it
 * is exactly two plain-text lines. Pure-progress lifecycle phases (`started` /
 * `completed`), the actionable `run.needs-human` decision cards and grouped
 * summaries keep their own paths.
 * @param event - the detected notification event.
 * @returns true when the event belongs on the display-only card path.
 */
export function isDisplayOnlyCardEvent(event: NotifyEvent): boolean {
  switch (event.kind) {
    case 'run.orchestrator-failed':
      return true
    case 'run.lifecycle': {
      const phase = event.lifecycle?.phase
      return phase === 'stopped' || phase === 'needs-decision' || phase === 'findings'
    }
    default:
      return false
  }
}

/**
 * The semantic header colour of a display-only card.
 *
 * A lifecycle interrupt is a reminder (`orange`) and an orchestrator failure is
 * the strongest alert (`red`). `green` belongs to the retired delivery card
 * (notification-experience/03): `run.completed` is no longer accepted here.
 * @param event - an event accepted by {@link isDisplayOnlyCardEvent}.
 * @returns the Card 2.0 header template name.
 */
export function displayCardHeaderTemplate(event: NotifyEvent): DisplayCardHeaderTemplate {
  if (event.kind === 'run.orchestrator-failed') return 'red'
  return 'orange'
}

/**
 * Render one informational notice as a button-less Card 2.0
 * (notification-readability/03).
 *
 * The renderer is pure and reuses {@link deriveNotificationContent}: the
 * same human title, summary, next step and technical details as the readable
 * texts, only laid out as a card with a semantic header colour and short
 * labelled paragraphs. An interrupt or failure card leads with "what
 * happened", then "next" and "do you need to do anything". Raw stop reasons,
 * Worker details, failure kinds and the feature slug appear only in an
 * optional, default-collapsed technical-details panel. A completed delivery
 * (`run.completed`) is never rendered here: it is the two-line text from
 * `renderDeliveryNotification`.
 *
 * The card carries no buttons, no callback behaviors, no action values and no
 * action records, so sending it never depends on the callback consumer.
 * @param event - a lifecycle interrupt or orchestrator-failure event.
 * @param language - Host output language.
 * @returns the Card 2.0 JSON.
 */
export function renderDisplayOnlyCard(event: NotifyEvent, language: HostLanguage): FeishuCardJson {
  if (!isDisplayOnlyCardEvent(event)) {
    throw new TypeError(
      `superagent-workbench: the ${event.kind} notification is not rendered as a display-only card.`,
    )
  }
  const content = deriveNotificationContent(event, language)
  const labels = notificationFieldLabels(language)
  const body = [
    `**${labels.whatHappened}** ${content.summary}`,
    `**${labels.next}** ${content.nextStep}`,
    `**${labels.needYouAction}** ${content.action}`,
  ].join('\n')
  const elements: Record<string, unknown>[] = [{ tag: 'markdown', content: body }]
  if (content.technicalDetails.length > 0) {
    elements.push({
      tag: 'collapsible_panel',
      expanded: false,
      header: {
        title: {
          tag: 'plain_text',
          content: labels.technicalDetails.replace(/[：:]\s*$/u, ''),
        },
        vertical_align: 'center',
        icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
        icon_position: 'right',
        icon_expanded_angle: -180,
      },
      elements: [{ tag: 'markdown', content: content.technicalDetails.join('\n') }],
    })
  }
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    header: {
      template: displayCardHeaderTemplate(event),
      title: { tag: 'plain_text', content: content.title },
    },
    body: {
      padding: '12px 12px 16px 12px',
      elements,
    },
  }
}

/**
 * Alias of {@link renderDisplayOnlyCard} for callers that name the card family
 * simply "display card".
 * @param event - a lifecycle interrupt or orchestrator-failure event.
 * @param language - Host output language.
 * @returns the Card 2.0 JSON.
 */
export function renderDisplayCard(event: NotifyEvent, language: HostLanguage): FeishuCardJson {
  return renderDisplayOnlyCard(event, language)
}

/**
 * Render several needs-human events (one coalesced / digest delivery) as one
 * card.
 *
 * Only `run.needs-human` events belong here. An escalated decision request is
 * always its own message, so several different requests are never merged into
 * one card: `undefined` means "send no card" and the caller keeps the grouped
 * Markdown text. A mixed group stays on the 04 grouped path in
 * `notification-send.ts`, too.
 */
export function renderNeedsHumanCardGroup(
  events: readonly NotifyEvent[],
  language: HostLanguage,
  chatId: string,
  threadId?: string,
): RenderedNeedsHumanCard | undefined {
  if (events.length === 1) return renderNeedsHumanCard(events[0], language, chatId, threadId)
  if (events.some(event => writtenHumanRequest(event) !== undefined)) return undefined
  const zh = language === 'zh'
  const pairs = events.map(event => ({
    event,
    content: needsHumanCardContent(event, language),
  }))
  const itemCount = pairs.reduce((total, pair) => total + pair.content.items.length, 0)
  const actions = pairs.flatMap(pair => buildCardActions(
    pair.event,
    pair.content.title,
    pair.content.items,
    language,
    chatId,
    threadId,
    itemCount > 1,
  ))
  const rows: string[] = []
  for (const pair of pairs) {
    for (const row of pair.content.rows) {
      if (!rows.includes(row)) rows.push(row)
    }
  }
  const steps: string[] = []
  for (const pair of pairs) {
    const step = pair.content.nextStep.trim()
    if (step !== '' && !steps.includes(step)) steps.push(step)
  }
  const nextStep = steps.join(' ')
  const nextStepLine = zh
    ? `**下一步：** ${endSentence(nextStep, language)}`
    : `**Next step:** ${endSentence(nextStep, language)}`
  const features: string[] = []
  for (const event of events) {
    if (!features.includes(event.feature)) features.push(event.feature)
  }
  const title = zh
    ? `[Superagent 需要人处理] ${features.join('、')}`
    : `[Superagent needs a human] ${features.join(', ')}`
  return {
    card: buildNeedsHumanCardJson(title, rows, nextStepLine, actions, language),
    actions,
  }
}

/**
 * Build the legacy per-ticket needs-human card JSON from the 04 content pieces
 * as a Card 2.0 default-width card.
 *
 * Each actionable item gets one `column_set` row of three equal-width
 * `weighted` columns (weight 1) behind `flex_mode: 'none'`; every button
 * carries `width: 'fill'` so it spans its column, and its callback payload
 * lives in `behaviors: [{ type: 'callback', value }]` as Card 2.0 requires.
 */
function buildNeedsHumanCardJson(
  title: string,
  rows: readonly string[],
  nextStepLine: string,
  actions: readonly NeedsHumanCardAction[],
  language: HostLanguage,
): FeishuCardJson {
  const elements: Record<string, unknown>[] = []
  if (rows.length === 0) {
    elements.push({
      tag: 'markdown',
      content: language === 'zh' ? '这个 feature 需要人处理。' : 'this feature needs a human.',
    })
  } else {
    elements.push({ tag: 'markdown', content: rows.map(row => `- ${row}`).join('\n') })
  }
  elements.push({ tag: 'markdown', content: nextStepLine })
  for (const action of actions) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      columns: NOTIFICATION_CARD_CHOICES.map(choice => ({
        tag: 'column',
        width: 'weighted',
        weight: 1,
        elements: [{
          tag: 'button',
          text: { tag: 'plain_text', content: action.choiceLabels[choice] },
          type: CHOICE_BUTTON_TYPE[choice],
          width: 'fill',
          behaviors: [{
            type: 'callback',
            value: {
              kind: NEEDS_HUMAN_CARD_ACTION_KIND,
              actionId: action.actionId,
              choice,
            },
          }],
        }],
      })),
    })
  }
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    header: {
      template: 'orange',
      title: { tag: 'plain_text', content: title },
    },
    body: { elements },
  }
}

function endSentence(text: string, language: HostLanguage): string {
  const trimmed = text.trim()
  if (/[。.!?！？]$/u.test(trimmed)) return trimmed
  return `${trimmed}${language === 'zh' ? '。' : '.'}`
}

/* -------------------------------------------------------------------------- */
/* lark-cli interactive-card transport                                        */
/* -------------------------------------------------------------------------- */

/** Options of the lark-cli interactive-card transport. */
export interface LarkCliInteractiveCardTransportOptions {
  /** The Host's `ctx.subprocess` service. */
  subprocess?: NotifySubprocessRuntime
  /** lark-cli executable; an absolute path is useful when the Host lacks the shell PATH. */
  command?: string
  /** Optional lark-cli profile; empty adds no `--profile` flag. */
  profile?: string
  /** Chats the bot may send cards to; empty means fail closed. */
  chatAllowlist?: readonly string[]
  /** Per-invocation timeout in milliseconds. */
  timeoutMs?: number
  /** Working directory of the child; defaults to the Host process cwd. */
  cwd?: string
  /** Explicit environment overrides layered on the subprocess service's scrubbed base. */
  env?: NodeJS.ProcessEnv
}

/** One request to replace the content of an already delivered interactive card. */
export interface LarkCliCardUpdateInput {
  /** Provider message id of the card to update (as returned by a card send result). */
  messageId: string
  /** The complete replacement card JSON. */
  card: FeishuCardJson
  /**
   * Optional target chat id of the card. When present it must be in the
   * configured `chatAllowlist`. When absent the updater first resolves the
   * real chat of `messageId` through the read-only `lark-cli im
   * +messages-mget` lookup and only patches when that chat is in the
   * allowlist; a lookup that fails or is unreadable refuses with
   * `chat-not-allowed`. An empty allowlist refuses every update before any
   * lark-cli call, exactly like sending a card.
   */
  chatId?: string
}

/** Readable outcome of one by-message-id card update; it never throws. */
export interface LarkCliCardUpdateResult {
  updated: boolean
  /** Stable failure code, mirroring the send result codes. */
  code?: NotifyTransportFailureCode
  /** Readable failure detail for logs and tests. */
  detail?: string
}

/**
 * Reusable by-message-id card updater. Success is `{ updated: true }`; every
 * refusal, missing subprocess, failed command and timeout is a readable
 * `{ updated: false, code?, detail? }` value rather than an exception.
 */
export type LarkCliCardMessageUpdater = (input: LarkCliCardUpdateInput) => Promise<LarkCliCardUpdateResult>

export interface LarkCliInvocation {
  subprocess: NotifySubprocessRuntime
  argv: readonly string[]
  stdin?: string
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

export interface LarkCliInvocationOutcome {
  ok: boolean
  stdout: string
  stderr: string
  code?: NotifyTransportFailureCode
  detail?: string
}

/**
 * Run one lark-cli command through the Host subprocess service and classify
 * its outcome. Never throws: spawn failure, a rejected `done`, a non-zero exit
 * and a timeout all become `ok: false` with a readable detail.
 */
export async function invokeLarkCli(input: LarkCliInvocation): Promise<LarkCliInvocationOutcome> {
  const timeoutMs = typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
    ? input.timeoutMs
    : DEFAULT_LARK_CLI_TIMEOUT_MS
  const controller = new AbortController()
  let handle: NotifySubprocessHandle
  try {
    const spec: NotifySubprocessSpawnSpec = {
      argv: input.argv,
      cwd: input.cwd ?? process.cwd(),
      stdio: {
        stdin: input.stdin === undefined ? 'ignore' : { data: input.stdin },
        stdout: { maxBytes: LARK_CLI_OUTPUT_MAX_BYTES },
        stderr: { maxBytes: LARK_CLI_OUTPUT_MAX_BYTES },
      },
      graceMs: LARK_CLI_TERMINATION_GRACE_MS,
      signal: controller.signal,
      ...(input.env === undefined ? {} : { env: input.env }),
    }
    handle = input.subprocess.spawn(spec)
  } catch (error) {
    const failure = spawnFailure(error)
    return { ok: false, code: failure.code, detail: failure.detail, stdout: '', stderr: '' }
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  try {
    const timeout = new Promise<{ kind: 'timeout' }>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
        try {
          handle.terminate()
        } catch {
          // Termination is best effort; the aborted signal also starts the
          // provider's own termination procedure.
        }
        resolve({ kind: 'timeout' })
      }, timeoutMs)
    })
    const settled = await Promise.race([
      handle.done.then(
        outcome => ({ kind: 'done' as const, outcome }),
        (error: unknown) => ({ kind: 'error' as const, error }),
      ),
      timeout,
    ])
    if (timedOut || settled.kind === 'timeout') {
      return { ok: false, code: 'command-timeout', detail: `lark-cli timed out after ${timeoutMs}ms`, stdout: '', stderr: '' }
    }
    if (settled.kind === 'error') {
      const failure = spawnFailure(settled.error)
      return { ok: false, code: failure.code, detail: failure.detail, stdout: '', stderr: '' }
    }
    const stdout = readCollectedOutput(handle, 'stdout')
    const stderr = readCollectedOutput(handle, 'stderr')
    if (settled.outcome.exitCode !== 0) {
      const output = [stderr.trim(), stdout.trim()].filter(part => part !== '').join('\n')
      const detail = output === ''
        ? `lark-cli exited with ${settled.outcome.exitCode === null
          ? `signal ${settled.outcome.signal ?? 'unknown'}`
          : `code ${settled.outcome.exitCode}`}`
        : output
      return { ok: false, code: 'command-failed', detail: clip(detail), stdout, stderr }
    }
    return { ok: true, stdout, stderr }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * The lark-cli `interactive` message transport.
 *
 * It runs `im +messages-send --as bot --chat-id <chat> --msg-type interactive
 * --content - --idempotency-key <key>` with the card JSON on stdin, or replies
 * in a thread the same way ticket 05 does. It shares the chat allowlist (fail
 * closed) and the 50-character idempotency-key handling with that transport.
 */
export class LarkCliInteractiveCardTransport implements NotifyTransport {
  readonly name = 'lark-cli-interactive-card'

  private readonly subprocess: NotifySubprocessRuntime | undefined
  private readonly command: string
  private readonly profile: string
  private readonly chatAllowlist: ReadonlySet<string>
  private readonly timeoutMs: number
  private readonly cwd: string | undefined
  private readonly env: NodeJS.ProcessEnv | undefined

  /**
   * @param options - subprocess service, command/profile, allowlist and timeout.
   */
  constructor(options: LarkCliInteractiveCardTransportOptions = {}) {
    this.subprocess = options.subprocess
    this.command = typeof options.command === 'string' && options.command.trim() !== ''
      ? options.command.trim()
      : 'lark-cli'
    this.profile = typeof options.profile === 'string' ? options.profile.trim() : ''
    this.chatAllowlist = new Set(
      (options.chatAllowlist ?? [])
        .filter((entry): entry is string => typeof entry === 'string')
        .map(entry => entry.trim())
        .filter(entry => entry !== ''),
    )
    this.timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_LARK_CLI_TIMEOUT_MS
    this.cwd = options.cwd
    this.env = options.env
  }

  /**
   * Deliver one card message. Every failure is a value, never an exception.
   * @param message - chat/thread, fallback text and the card payload.
   * @returns the delivery outcome.
   */
  async send(message: NotifyTransportMessage): Promise<NotifyTransportResult> {
    const invalid = validateNotifyTransportMessage(message)
    if (invalid !== undefined) return { delivered: false, code: 'invalid-message', detail: invalid }
    if (message.card === undefined || !isRecord(message.card)) {
      return {
        delivered: false,
        code: 'invalid-message',
        detail: 'the interactive-card transport requires a card payload object',
      }
    }
    const chatId = message.chatId.trim()
    if (!this.chatAllowlist.has(chatId)) {
      return {
        delivered: false,
        code: 'chat-not-allowed',
        detail: this.chatAllowlist.size === 0
          ? 'notify.larkCli.chatAllowlist is empty; refusing to call lark-cli (fail closed)'
          : `chat ${chatId} is not in notify.larkCli.chatAllowlist; refusing to call lark-cli (fail closed)`,
      }
    }
    if (this.subprocess === undefined) {
      return {
        delivered: false,
        code: 'transport-unavailable',
        detail: 'the Host has no subprocess service (ctx.subprocess), so lark-cli cannot be called',
      }
    }

    const idempotencyKey = larkCliIdempotencyKey(message)
    const cardJson = JSON.stringify(message.card)
    const threadId = typeof message.threadId === 'string' ? message.threadId.trim() : ''
    if (threadId !== '') {
      const latestMessageId = await this.resolveThreadMessage(threadId)
      if (latestMessageId !== undefined) {
        const outcome = await invokeLarkCli({
          subprocess: this.subprocess,
          argv: this.commandArgs(
            'im',
            '+messages-reply',
            '--as',
            'bot',
            '--message-id',
            latestMessageId,
            '--reply-in-thread',
            '--msg-type',
            'interactive',
            '--content',
            '-',
            '--idempotency-key',
            idempotencyKey,
          ),
          stdin: cardJson,
          cwd: this.cwd,
          env: this.env,
          timeoutMs: this.timeoutMs,
        })
        return larkCliResult(outcome)
      }
      // No thread message could be resolved: post the card to the chat. The
      // card body is not annotated: it is the same 04 content, and the
      // threadId is recorded on the action mapping for audit.
    }
    const outcome = await invokeLarkCli({
      subprocess: this.subprocess,
      argv: this.commandArgs(
        'im',
        '+messages-send',
        '--as',
        'bot',
        '--chat-id',
        chatId,
        '--msg-type',
        'interactive',
        '--content',
        '-',
        '--idempotency-key',
        idempotencyKey,
      ),
      stdin: cardJson,
      cwd: this.cwd,
      env: this.env,
      timeoutMs: this.timeoutMs,
    })
    return larkCliResult(outcome)
  }

  /**
   * Update one already delivered interactive card by its message id.
   *
   * Runs `lark-cli [--profile <p>] im messages patch --as bot --message-id
   * <id> --data -` with `{"content":"<serialized card JSON>"}` on stdin. This
   * is the shape lark-cli 1.0.100 documents for `im messages patch`: the raw
   * API subcommand takes the request body through `--data` (there is no
   * `--content` flag there), and the body's `content` field is the card JSON
   * compressed and escaped as a string. The same command / profile / cwd /
   * env / timeout as `send` apply, and an empty allowlist still refuses to
   * call lark-cli (fail closed). Every failure is a readable value, never an
   * exception; this is independent of the existing callback-token card update
   * path (`createLarkCliCardUpdater`), which is unchanged.
   *
   * The allowlist is enforced for the message being patched on every call.
   * With an explicit `chatId` that chat is the guard; without one the updater
   * resolves the message's real chat first through the read-only `im
   * +messages-mget` lookup (same command / profile / cwd / env / timeout) and
   * refuses with `chat-not-allowed` unless that chat is in the allowlist. A
   * missing, failed, soft-failing or unreadable lookup proves nothing and
   * never reaches `im messages patch`.
   * @param input - message id, replacement card and optional chat guard.
   * @returns the update outcome.
   */
  async updateCard(input: LarkCliCardUpdateInput): Promise<LarkCliCardUpdateResult> {
    if (input === null || typeof input !== 'object') {
      return { updated: false, code: 'invalid-message', detail: 'the card update must be an object' }
    }
    const messageId = typeof input.messageId === 'string' ? input.messageId.trim() : ''
    if (messageId === '') {
      return { updated: false, code: 'invalid-message', detail: 'messageId must be non-empty' }
    }
    if (!isRecord(input.card)) {
      return { updated: false, code: 'invalid-message', detail: 'the card update requires a card payload object' }
    }
    if (input.chatId !== undefined) {
      if (typeof input.chatId !== 'string' || input.chatId.trim() === '') {
        return { updated: false, code: 'invalid-message', detail: 'chatId must be non-empty when present' }
      }
      const chatId = input.chatId.trim()
      if (!this.chatAllowlist.has(chatId)) {
        return {
          updated: false,
          code: 'chat-not-allowed',
          detail: this.chatAllowlist.size === 0
            ? 'notify.larkCli.chatAllowlist is empty; refusing to call lark-cli (fail closed)'
            : `chat ${chatId} is not in notify.larkCli.chatAllowlist; refusing to call lark-cli (fail closed)`,
        }
      }
    } else if (this.chatAllowlist.size === 0) {
      return {
        updated: false,
        code: 'chat-not-allowed',
        detail: 'notify.larkCli.chatAllowlist is empty; refusing to call lark-cli (fail closed)',
      }
    }
    if (this.subprocess === undefined) {
      return {
        updated: false,
        code: 'transport-unavailable',
        detail: 'the Host has no subprocess service (ctx.subprocess), so lark-cli cannot be called',
      }
    }
    if (input.chatId === undefined) {
      // No caller-supplied chat guard: prove the real chat of the target
      // message from the read-only lookup before any patch can be spawned.
      const resolved = await this.resolveMessageChatId(messageId)
      if (!resolved.ok) {
        return {
          updated: false,
          code: 'chat-not-allowed',
          detail: clip(
            `the chat of message ${messageId} could not be proven to be in notify.larkCli.chatAllowlist `
            + `(${resolved.reason}); refusing to patch (fail closed)`,
          ),
        }
      }
      if (!this.chatAllowlist.has(resolved.chatId)) {
        return {
          updated: false,
          code: 'chat-not-allowed',
          detail: clip(
            `message ${messageId} belongs to chat ${resolved.chatId}, which is not in notify.larkCli.chatAllowlist; `
            + 'refusing to patch (fail closed)',
          ),
        }
      }
    }
    const outcome = await invokeLarkCli({
      subprocess: this.subprocess,
      argv: this.commandArgs(
        'im',
        'messages',
        'patch',
        '--as',
        'bot',
        '--message-id',
        messageId,
        '--data',
        '-',
      ),
      stdin: JSON.stringify({ content: JSON.stringify(input.card) }),
      cwd: this.cwd,
      env: this.env,
      timeoutMs: this.timeoutMs,
    })
    if (outcome.ok) {
      const failure = larkCliOutputFailure(outcome.stdout)
      if (failure === undefined) return { updated: true }
      return { updated: false, code: 'command-failed', detail: clip(failure) }
    }
    return {
      updated: false,
      ...(outcome.code === undefined ? {} : { code: outcome.code }),
      detail: clip(outcome.detail ?? outcome.code ?? 'the card update call failed'),
    }
  }

  private commandArgs(...args: string[]): string[] {
    return [this.command, ...(this.profile === '' ? [] : ['--profile', this.profile]), ...args]
  }

  /**
   * Resolve the real chat id of one message through the read-only `lark-cli
   * im +messages-mget` lookup, with the same command / profile / cwd / env /
   * timeout as `send` and `updateCard`. Every failure is a value: a missing
   * subprocess, a failed or timed-out command, a soft `ok:false` envelope and
   * output that names no matching message never throw and never yield a chat,
   * so the caller stays fail closed.
   */
  private async resolveMessageChatId(
    messageId: string,
  ): Promise<{ ok: true; chatId: string } | { ok: false; reason: string }> {
    if (this.subprocess === undefined) return { ok: false, reason: 'no subprocess service (ctx.subprocess)' }
    const outcome = await invokeLarkCli({
      subprocess: this.subprocess,
      argv: this.commandArgs(
        'im',
        '+messages-mget',
        '--as',
        'bot',
        '--message-ids',
        messageId,
        '--no-reactions',
        '--format',
        'json',
      ),
      cwd: this.cwd,
      env: this.env,
      timeoutMs: this.timeoutMs,
    })
    if (!outcome.ok) {
      return { ok: false, reason: outcome.detail ?? outcome.code ?? 'the message lookup failed' }
    }
    const chatId = larkCliMessageChatId(outcome.stdout, messageId)
    if (chatId === undefined) {
      return { ok: false, reason: 'the message lookup named no readable chat for the target message' }
    }
    return { ok: true, chatId }
  }

  private async resolveThreadMessage(threadId: string): Promise<string | undefined> {
    if (this.subprocess === undefined) return undefined
    const outcome = await invokeLarkCli({
      subprocess: this.subprocess,
      argv: this.commandArgs(
        'im',
        '+threads-messages-list',
        '--as',
        'bot',
        '--thread',
        threadId,
        '--order',
        'desc',
        '--page-size',
        '1',
        '--no-reactions',
        '--format',
        'json',
      ),
      cwd: this.cwd,
      env: this.env,
      timeoutMs: this.timeoutMs,
    })
    if (!outcome.ok) return undefined
    return latestThreadMessageId(outcome.stdout)
  }
}

/**
 * Build the lark-cli interactive-card transport.
 * @param options - subprocess service, command/profile, allowlist and timeout.
 * @returns the transport; it reports values instead of throwing.
 */
export function createLarkCliInteractiveCardTransport(
  options: LarkCliInteractiveCardTransportOptions = {},
): LarkCliInteractiveCardTransport {
  return new LarkCliInteractiveCardTransport(options)
}

/**
 * Build a reusable "update a delivered card by message id" capability over
 * the same lark-cli options as the interactive-card transport: same command,
 * profile, cwd, env, timeout and fail-closed chat allowlist. It never throws;
 * callers get `{ updated: true }` or a readable `{ updated: false, ... }`.
 * The allowlist is checked against the real target on every call: an explicit
 * `chatId` is the guard, and without it the message's chat is resolved through
 * the read-only `im +messages-mget` lookup before any patch is spawned.
 * @param options - subprocess service, command/profile, allowlist and timeout.
 * @returns an updater accepting `{ messageId, card }` (and an optional `chatId`).
 */
export function createLarkCliCardMessageUpdater(
  options: LarkCliInteractiveCardTransportOptions = {},
): LarkCliCardMessageUpdater {
  const transport = new LarkCliInteractiveCardTransport(options)
  return input => transport.updateCard(input)
}

/**
 * Route a message with `card` to the interactive transport and every other
 * message to the unchanged 05 Markdown transport.
 */
export class CardRoutingNotifyTransport implements NotifyTransport {
  readonly name: string

  /**
   * @param text - the 05 lark-cli Markdown transport.
   * @param card - the lark-cli interactive-card transport.
   */
  constructor(
    private readonly text: NotifyTransport,
    private readonly card: NotifyTransport,
  ) {
    this.name = `${text.name}+interactive-card`
  }

  send(message: NotifyTransportMessage): Promise<NotifyTransportResult> {
    return message.card === undefined ? this.text.send(message) : this.card.send(message)
  }
}

/** Build the text/card routing transport. */
export function createCardRoutingNotifyTransport(
  text: NotifyTransport,
  card: NotifyTransport,
): CardRoutingNotifyTransport {
  return new CardRoutingNotifyTransport(text, card)
}

function larkCliResult(outcome: LarkCliInvocationOutcome): NotifyTransportResult {
  if (outcome.ok) {
    const messageId = larkCliSentMessageId(outcome.stdout)
    return { delivered: true, ...(messageId === undefined ? {} : { messageId }) }
  }
  return {
    delivered: false,
    ...(outcome.code === undefined ? {} : { code: outcome.code }),
    ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
  }
}

/**
 * Extract the delivered message id from lark-cli `im +messages-send` /
 * `im +messages-reply` JSON output.
 *
 * The CLI prints an envelope like
 * `{ "ok": true, "identity": "bot", "data": { "message_id": "om_…", "chat_id": "oc_…", "create_time": "…" } }`.
 * The parser reads `message_id` (or `messageId`) from that `data` object and
 * tolerates a top-level field, `result` / `response` / `payload` wrappers, a
 * list of messages and log lines before the JSON document. It returns
 * `undefined` when the output is unreadable, reports `ok: false`, or carries
 * no non-empty id; the send result then keeps its original `{ delivered: true }`
 * shape without a `messageId`.
 * @param stdout - captured stdout of `lark-cli im +messages-send` or `+messages-reply`.
 * @returns the delivered message id, when present.
 */
export function larkCliSentMessageId(stdout: string): string | undefined {
  const parsed = parseLarkCliJson(stdout)
  if (parsed === undefined) return undefined
  if (isRecord(parsed) && parsed.ok === false) return undefined
  return findSentMessageId(parsed, 0)
}

function findSentMessageId(value: unknown, depth: number): string | undefined {
  if (depth > 5 || value === null || typeof value !== 'object') return undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const id = findSentMessageId(item, depth + 1)
      if (id !== undefined) return id
    }
    return undefined
  }
  const record = value as Record<string, unknown>
  for (const key of ['message_id', 'messageId']) {
    const candidate = record[key]
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  for (const key of ['data', 'result', 'response', 'payload', 'message', 'items']) {
    if (record[key] !== undefined) {
      const id = findSentMessageId(record[key], depth + 1)
      if (id !== undefined) return id
    }
  }
  return undefined
}

/**
 * Extract the real chat id of one message from lark-cli `im +messages-mget`
 * JSON output.
 *
 * The CLI prints an envelope like
 * `{ "ok": true, "identity": "bot", "data": { "messages": [{ "message_id": "om_…", "chat_id": "oc_…", … }] } }`.
 * The parser tolerates a top-level array, `messages` / `items` lists (also
 * under `data` / `result` / `response` / `payload`) and log lines before the
 * JSON document. Only a record whose `message_id` (or `messageId`) equals the
 * requested id proves anything: if no such record names a chat, or if matching
 * records disagree on the chat, the result is `undefined` so the updater fails
 * closed. An explicit `ok: false` envelope proves nothing either.
 * @param stdout - captured stdout of `lark-cli im +messages-mget`.
 * @param messageId - the exact message id whose chat is being resolved.
 * @returns the trimmed chat id of that message, when uniquely readable.
 */
export function larkCliMessageChatId(stdout: string, messageId: string): string | undefined {
  const target = messageId.trim()
  if (target === '') return undefined
  const parsed = parseLarkCliJson(stdout)
  if (parsed === undefined) return undefined
  if (isRecord(parsed) && parsed.ok === false) return undefined
  const chatIds = new Set<string>()
  for (const record of collectMessageRecords(parsed, 0)) {
    const id = recordString(record, ['message_id', 'messageId'])
    if (id !== target) continue
    const chatId = recordString(record, ['chat_id', 'chatId'])
    if (chatId !== undefined) chatIds.add(chatId)
  }
  if (chatIds.size !== 1) return undefined
  return chatIds.values().next().value as string
}

function collectMessageRecords(value: unknown, depth: number): Record<string, unknown>[] {
  if (depth > 6 || value === null || typeof value !== 'object') return []
  if (Array.isArray(value)) {
    const records: Record<string, unknown>[] = []
    for (const item of value) {
      if (isRecord(item)) records.push(item)
      else records.push(...collectMessageRecords(item, depth + 1))
    }
    return records
  }
  const record = value as Record<string, unknown>
  const records: Record<string, unknown>[] = []
  for (const key of ['messages', 'items', 'data', 'result', 'response', 'payload', 'message']) {
    if (record[key] !== undefined) records.push(...collectMessageRecords(record[key], depth + 1))
  }
  return records
}

function recordString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const candidate = record[key]
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return undefined
}

/** Read an explicit `{ ok: false, error: { message } }` failure lark-cli printed with exit 0. */
function larkCliOutputFailure(stdout: string): string | undefined {
  const parsed = parseLarkCliJson(stdout)
  if (!isRecord(parsed) || parsed.ok !== false) return undefined
  const error = parsed.error
  if (typeof error === 'string' && error.trim() !== '') return error.trim()
  if (isRecord(error)) {
    const parts = [
      typeof error.type === 'string' ? error.type : '',
      typeof error.subtype === 'string' ? error.subtype : '',
    ].filter(part => part !== '')
    const message = typeof error.message === 'string' ? error.message : ''
    const detail = [parts.join('/'), message].filter(part => part !== '').join(': ')
    if (detail !== '') return detail
  }
  return 'lark-cli reported ok=false'
}

function parseLarkCliJson(stdout: string): unknown {
  const trimmed = stdout.trim()
  if (trimmed === '') return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    // Some CLIs write a log line before the JSON document. Try the outermost
    // object / array in the output instead of giving up.
  }
  const start = trimmed.search(/[{[]/u)
  if (start < 0) return undefined
  const end = Math.max(trimmed.lastIndexOf('}'), trimmed.lastIndexOf(']'))
  if (end < start) return undefined
  try {
    return JSON.parse(trimmed.slice(start, end + 1))
  } catch {
    return undefined
  }
}

function readCollectedOutput(handle: NotifySubprocessHandle, stream: 'stdout' | 'stderr'): string {
  try {
    return handle.collected[stream]?.readFrom(0).text ?? ''
  } catch {
    return ''
  }
}

function spawnFailure(error: unknown): { code: NotifyTransportFailureCode; detail: string } {
  const detail = clip(error instanceof Error ? error.message : String(error))
  const code = error !== null && typeof error === 'object'
    ? (error as { code?: unknown }).code
    : undefined
  if (
    code === 'ENOENT'
    || code === 'SUBPROCESS_EXECUTABLE_NOT_FOUND'
    || /ENOENT|not found|no such file/iu.test(detail)
  ) {
    return { code: 'command-not-found', detail }
  }
  return { code: 'command-failed', detail }
}

function clip(text: string): string {
  return text.length <= LARK_CLI_DETAIL_LIMIT ? text : `${text.slice(0, LARK_CLI_DETAIL_LIMIT)}…`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
