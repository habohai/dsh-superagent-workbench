/**
 * Feishu interactive-card bridge for controller-originated
 * `ask_user_question` requests (controller-feishu-channel/08).
 *
 * Only a request that belongs to a Portfolio Controller session whose open
 * turn was triggered by a Feishu inbound message is taken over. Every other
 * request - a DSH-originated or internal turn, an unbound bot, an unprepared
 * card consumer, or an unsupported question - calls `next()` and leaves the
 * request with the ordinary DSH answerers.
 *
 * This ticket intentionally supports exactly one shape: a single question
 * with at least one option, single-select (`multiSelect` not true), with no
 * presentation intent. Multi-select, free-text questions (no options),
 * multiple questions and `plan-review` / `approval` intents stay on DSH.
 *
 * A taken-over question is rendered as one Feishu interactive card sent into
 * the currently bound controller p2p chat through the existing interactive
 * card transport (the same one needs-human cards use). The card carries one
 * button per option; every button value is
 *
 *   { kind: 'superagent-controller-question', actionId, questionId, label }
 *
 * with one opaque actionId per request. The answer is not injected into the
 * Session: the pending `user-questions/request` promise resolves with
 * `{ answers: [{ id, selected: [label] }] }`, exactly what the DSH
 * `ask_user_question` tool is waiting for.
 *
 * No second `card.action.trigger` consumer is created. `index.ts` composes
 * this module's callback handler in front of the existing needs-human card
 * handler over the one consumer; `undefined` delegates to the next handler,
 * so every needs-human callback stays with the existing path.
 *
 * A callback is accepted only when:
 *   - the callback is a `card.action.trigger` button action of this action
 *     kind (any other shape is delegated to the next handler);
 *   - the click's chat is the current controller p2p binding (read fresh at
 *     click time, so a rebind or unbind applies at once);
 *   - the event_id and the actionId have not been consumed and the action
 *     is still pending;
 *   - the clicked label is one of the question's options.
 *
 * The accepted click is claimed synchronously into the consumed sets before
 * the pending promise resolves, so a redelivered event or a second click can
 * never answer twice. When the request's `signal` aborts (DSH timeout or
 * cancellation) the pending action is dropped and its promise rejects with
 * the signal reason, so a late click is ignored just like a consumed action.
 */

import { createHash, randomUUID } from 'node:crypto'
import type { AskUserQuestionAnswer, AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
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

/** The `card.action.trigger` event key (the existing consumer's EventKey). */
export const CONTROLLER_FEISHU_QUESTION_EVENT_TYPE = 'card.action.trigger'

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
 * option labels and descriptions always come from the question itself.
 */
const QUESTION_CARD_COPY: Record<HostLanguage, {
  title: string
  fallback: string
  hint: string
  optionHeading: string
}> = {
  zh: {
    title: '总控在等你回答',
    fallback: '总控有一个问题需要你在飞书里回答。',
    hint: '点一个选项即可作答；本卡只接受一次回答。',
    optionHeading: '可选回答',
  },
  en: {
    title: 'The controller is waiting for your answer',
    fallback: 'The controller has a question for you to answer in Feishu.',
    hint: 'Click one option to answer. This card accepts a single answer.',
    optionHeading: 'Options',
  },
}

/** One button of a rendered controller-question card. */
export interface ControllerFeishuQuestionCardButton {
  label: string
  questionId: string
  actionId: string
  /** The `value` object the Feishu callback sends back. */
  value: {
    kind: typeof CONTROLLER_FEISHU_QUESTION_ACTION_KIND
    actionId: string
    questionId: string
    label: string
  }
}

/** The pure result of rendering one controller-question card. */
export interface RenderedControllerFeishuQuestionCard {
  card: FeishuCardJson
  buttons: ControllerFeishuQuestionCardButton[]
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
    label: string
  }
  | { outcome: 'ignored'; reason: string; actionId?: string; eventId?: string }
  | { outcome: 'failed'; reason: string; actionId?: string; eventId?: string }

/**
 * A callback handler that may decline a callback by returning `undefined`.
 * The pre-existing needs-human handler never returns `undefined`; this bridge
 * does so for every callback that is not a controller-question button, which
 * is how the index composes the two over the one consumer.
 */
export interface DeclinableCardCallbackHandler {
  handleEvent(raw: unknown): Promise<unknown>
}

/** The normalized fields of one controller-question card button click. */
export interface ControllerFeishuQuestionCallbackEvent {
  eventId: string
  chatId: string
  actionId: string
  questionId: string
  label: string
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

/** What the Host registers on the `user-questions/request` waterfall. */
export interface ControllerFeishuQuestionBridge extends ControllerFeishuQuestionCardCallbackHandler {
  /**
   * Answer one `user-questions/request` event, or delegate with `next()`.
   * @param request - the DSH user-question request event.
   * @param next - continue the waterfall to the ordinary DSH answerers.
   * @returns the chosen answer, or whatever the rest of the waterfall returned.
   */
  handleRequest(
    request: ControllerFeishuQuestionRequest,
    next: ControllerFeishuQuestionNext,
  ): Promise<AskUserQuestionAnswer>
  /** How many controller questions are awaiting a click right now. */
  pendingCount(): number
  /** Reject every pending question (plugin disposal) and forget the state. */
  dispose(): void
}

/** One pending controller question held while its card waits for a click. */
interface PendingControllerQuestion {
  actionId: string
  sessionId: string
  questionId: string
  question: AskUserQuestionItem
  labels: readonly string[]
  chatId: string
  createdAt: number
  resolve: (answer: AskUserQuestionAnswer) => void
  reject: (reason: unknown) => void
  release: () => void
}

/** The pure support check: one single-select question with options and no intent. */
export function controllerFeishuQuestionUnsupportedReason(
  questions: readonly AskUserQuestionItem[] | undefined,
): string | undefined {
  if (!Array.isArray(questions) || questions.length === 0) return 'no-questions'
  if (questions.length !== 1) return 'multiple-questions'
  const question = questions[0] as AskUserQuestionItem
  if (question === null || typeof question !== 'object') return 'invalid-question'
  if (question.multiSelect === true) return 'multi-select'
  if (question.intent !== undefined) return 'intent-unsupported'
  const options = question.options
  if (!Array.isArray(options) || options.length === 0) return 'no-options'
  const labels: string[] = []
  for (const option of options) {
    if (option === null || typeof option !== 'object' || typeof option.label !== 'string' || option.label.trim() === '') {
      return 'invalid-option-label'
    }
    labels.push(option.label)
  }
  if (new Set(labels).size !== labels.length) return 'duplicate-option-labels'
  return undefined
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

/** The plain-text fallback of one question card (never rendered by the card transport). */
export function controllerFeishuQuestionFallbackText(
  question: AskUserQuestionItem,
  language: HostLanguage,
): string {
  return `${QUESTION_CARD_COPY[language].fallback}\n${question.question}`
}

/**
 * Render one single-select controller question as a Feishu interactive card.
 *
 * Pure: the same question, actionId and language always produce the same card
 * and button values. One button per option carries the raw option label, so
 * the clicked label is exactly the answer the DSH tool receives.
 * @param input - the question, its card actionId and the Host language.
 * @returns the Feishu card JSON and the buttons it encodes.
 */
export function renderControllerFeishuQuestionCard(input: {
  question: AskUserQuestionItem
  actionId: string
  language: HostLanguage
}): RenderedControllerFeishuQuestionCard {
  const { question, actionId, language } = input
  const copy = QUESTION_CARD_COPY[language]
  const options = question.options ?? []
  const headerTitle = typeof question.header === 'string' && question.header.trim() !== ''
    ? question.header.trim()
    : copy.title
  const buttons: ControllerFeishuQuestionCardButton[] = options.map(option => ({
    label: option.label,
    questionId: question.id,
    actionId,
    value: {
      kind: CONTROLLER_FEISHU_QUESTION_ACTION_KIND,
      actionId,
      questionId: question.id,
      label: option.label,
    },
  }))
  const elements: Record<string, unknown>[] = [
    { tag: 'markdown', content: question.question },
  ]
  if (typeof question.detail === 'string' && question.detail.trim() !== '') {
    elements.push({ tag: 'markdown', content: question.detail })
  }
  const described = options.filter(option => typeof option.description === 'string' && option.description.trim() !== '')
  if (described.length > 0) {
    elements.push({
      tag: 'markdown',
      content: described
        .map(option => `**${option.label}** — ${(option.description as string).trim()}`)
        .join('\n'),
    })
  }
  for (const button of buttons) {
    elements.push({
      tag: 'action',
      actions: [{
        tag: 'button',
        text: { tag: 'plain_text', content: button.label },
        type: 'default',
        value: button.value,
      }],
    })
  }
  elements.push({ tag: 'markdown', content: copy.hint })
  return {
    card: {
      config: { wide_screen_mode: false, update_multi: true },
      header: {
        template: 'blue',
        title: { tag: 'plain_text', content: headerTitle },
      },
      elements,
    },
    buttons,
  }
}

/**
 * Inspect one `card.action.trigger` payload.
 *
 * Only a button action whose `action_value.kind` is this bridge's action
 * kind is a `match`; every other shape (including the needs-human kinds) is
 * `other`, so the composed handler hands it to the existing needs-human
 * handler unchanged.
 * @param raw - one parsed NDJSON line from the card consumer.
 * @returns the normalized event, `other`, or a readable invalid reason.
 */
export function parseControllerFeishuQuestionCallback(raw: unknown): ControllerFeishuQuestionCallbackParse {
  if (!isRecord(raw)) return { kind: 'other' }
  const header = isRecord(raw.header) ? raw.header : undefined
  const inner = isRecord(raw.event) ? raw.event : raw
  const type = firstString(inner.type) ?? firstString(header?.event_type) ?? firstString(header?.type)
  if (type !== CONTROLLER_FEISHU_QUESTION_EVENT_TYPE) return { kind: 'other' }
  let value: unknown = inner.action_value
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown
    } catch {
      return { kind: 'other' }
    }
  }
  if (!isRecord(value) || value.kind !== CONTROLLER_FEISHU_QUESTION_ACTION_KIND) return { kind: 'other' }

  const eventId = firstString(inner.event_id) ?? firstString(header?.event_id)
  const actionId = firstString(value.actionId)
  const questionId = firstString(value.questionId)
  const label = typeof value.label === 'string' && value.label !== '' ? value.label : undefined
  const chatId = firstString(inner.chat_id)
  const invalid = (reason: string): ControllerFeishuQuestionCallbackParse => ({
    kind: 'invalid',
    reason,
    ...(actionId === undefined ? {} : { actionId }),
    ...(eventId === undefined ? {} : { eventId }),
  })
  if (eventId === undefined) return invalid('the callback has no event_id')
  if (chatId === undefined) return invalid('the callback has no chat_id')
  if (actionId === undefined) return invalid('action_value has no actionId')
  if (questionId === undefined) return invalid('action_value has no questionId')
  if (label === undefined) return invalid('action_value has no label')
  const actionTag = firstString(inner.action_tag)
  if (actionTag !== undefined && actionTag !== 'button') {
    return invalid(`the callback is a ${actionTag} action, not a button`)
  }
  const operatorId = firstString(inner.operator_id)
    ?? (isRecord(inner.operator)
      ? firstString(inner.operator.operator_id) ?? firstString(inner.operator.open_id)
      : undefined)
  const token = firstString(inner.token)
  const messageId = firstString(inner.message_id)
  const timestamp = firstString(inner.timestamp)
  return {
    kind: 'match',
    event: {
      eventId,
      chatId,
      actionId,
      questionId,
      label,
      ...(operatorId === undefined ? {} : { operatorId }),
      ...(token === undefined ? {} : { token }),
      ...(messageId === undefined ? {} : { messageId }),
      ...(timestamp === undefined ? {} : { timestamp }),
    },
  }
}

/**
 * Build the controller-question bridge: the `user-questions/request`
 * waterfall listener body plus the card-callback half the index composes in
 * front of the existing needs-human handler.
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

  const rememberConsumedEvent = (eventId: string): void => {
    consumedEvents.add(eventId)
    while (consumedEvents.size > CONTROLLER_FEISHU_QUESTION_CONSUMED_EVENT_LIMIT) {
      const oldest = consumedEvents.values().next().value
      if (oldest === undefined) break
      consumedEvents.delete(oldest)
    }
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

  /**
   * Reclaim one pending action: remove it from the pending map, release its
   * abort listener and (for the accepted click) add it to the consumed sets.
   * Everything here is synchronous so two callbacks cannot both claim it.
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

  async function handleRequest(
    request: ControllerFeishuQuestionRequest,
    next: ControllerFeishuQuestionNext,
  ): Promise<AskUserQuestionAnswer> {
    const agent = request.agent
    if (agent === undefined) return next()
    const sessionId = agentSessionId(agent)
    if (sessionId === undefined) return next()

    if (!deps.isFeishuTurn(sessionId)) return next()

    let controllerSessionId: string | undefined
    try {
      const value = await deps.controllerSessionId()
      controllerSessionId = typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
    } catch (error) {
      warn(`superagent-workbench: reading the Portfolio Controller Session for a question failed: ${errorText(error)}`)
      return next()
    }
    if (controllerSessionId === undefined || controllerSessionId !== sessionId) return next()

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

    const question = request.questions[0] as AskUserQuestionItem
    const labels = (question.options ?? []).map(option => option.label)
    let actionId = newActionId()
    if (typeof actionId !== 'string' || actionId.trim() === '') {
      warn('superagent-workbench: the controller Feishu question bridge produced an empty actionId; leaving the question to DSH.')
      return next()
    }
    while (pendingByAction.has(actionId) || consumedActions.has(actionId)) actionId = newActionId()

    let resolveAnswer!: (answer: AskUserQuestionAnswer) => void
    let rejectAnswer!: (reason: unknown) => void
    const answer = new Promise<AskUserQuestionAnswer>((resolve, reject) => {
      resolveAnswer = resolve
      rejectAnswer = reject
    })
    // A rejection may race a failed send and never be awaited: keep it handled.
    void answer.catch(() => undefined)

    const pending: PendingControllerQuestion = {
      actionId,
      sessionId,
      questionId: question.id,
      question,
      labels,
      chatId,
      createdAt: now(),
      resolve: resolveAnswer,
      reject: rejectAnswer,
      release: () => undefined,
    }
    pendingByAction.set(actionId, pending)

    const signal = request.signal
    if (signal !== undefined) {
      const onAbort = (): void => {
        if (pendingByAction.get(actionId) !== pending) return
        failPending(pending, signal.reason ?? new Error('the user question was aborted'), 'request-aborted')
      }
      signal.addEventListener('abort', onAbort, { once: true })
      pending.release = () => signal.removeEventListener('abort', onAbort)
    }

    let delivered = false
    try {
      const rendered = renderControllerFeishuQuestionCard({ question, actionId, language })
      const result = await deps.sendCard({
        chatId,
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
      return next()
    }
    return await answer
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
    if (pending.questionId !== event.questionId) return ignored('question-does-not-match-action', ids)
    if (!pending.labels.includes(event.label)) return ignored('label-is-not-an-option', ids)

    // Claim synchronously: after this point the action can never answer again.
    const claimed = takePending(event.actionId)
    if (claimed === undefined) return ignored('action-already-consumed', ids)
    consumedActions.add(event.actionId)
    rememberConsumedEvent(event.eventId)
    claimed.resolve({
      answers: [{ id: claimed.questionId, selected: [event.label] }],
    })
    return {
      outcome: 'answered',
      actionId: event.actionId,
      eventId: event.eventId,
      questionId: claimed.questionId,
      label: event.label,
    }
  }

  function dispose(): void {
    for (const pending of [...pendingByAction.values()]) {
      failPending(pending, new Error('the controller Feishu question bridge was disposed'), 'bridge-disposed')
    }
  }

  return {
    handleRequest,
    handleEvent,
    pendingCount: () => pendingByAction.size,
    dispose,
  }
}

/**
 * Compose the callback handlers over the one existing `card.action.trigger`
 * consumer.
 *
 * Handlers are tried in order; the first one that returns a defined outcome
 * owns the callback. `undefined` means "not mine, offer it to the next
 * handler". This bridge's handler returns `undefined` for every callback that
 * is not a controller-question button, so the needs-human handler behind it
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
