/**
 * Feishu interactive-card bridge for controller-originated `approval/request`
 * events (controller-feishu-channel/10).
 *
 * Only a request that belongs to a Portfolio Controller session whose open
 * turn is Feishu-originated is taken over. Every other request - a
 * DSH-originated or internal turn, another session, an unbound controller
 * bot, an unprepared card consumer, or a request without a displayable tool
 * name - calls `next()` and leaves the decision with the ordinary DSH
 * answerers and the `ApprovalService` fail-closed fallback.
 *
 * A taken-over request is rendered as one Feishu interactive card sent into
 * the currently bound controller p2p chat through the existing interactive
 * card transport. The card shows the tool name and the readable reason
 * (`displayReason` for the Host language, then its English text, then the
 * plain `reason`, then a neutral fallback) and offers exactly two choices:
 *
 *   - "Allow once" -> `allowed-once`
 *   - "Reject"     -> `rejected`
 *
 * There is no permanent grant, no "always allow" entry and no other way to
 * bypass the approval. Every button value is
 *
 *   { kind: 'superagent-controller-approval', actionId, choice }
 *
 * with `choice` one of `allow-once` / `reject`. One opaque actionId covers
 * one request: the pending promise resolves with the `ApprovalOutcome` the
 * DSH approval waterfall (and the tool pipeline behind it) expects.
 *
 * No second `card.action.trigger` consumer is created. `index.ts` composes
 * this module's callback handler into the same handler chain as the
 * controller-question bridge and the existing needs-human handler; every
 * other callback is returned as `undefined` so it falls through unchanged.
 *
 * A callback is accepted only when:
 *   - the callback is a `card.action.trigger` button action of this action
 *     kind (any other shape is delegated to the next handler);
 *   - the click's chat is the current controller p2p binding (read fresh at
 *     click time, so a rebind or unbind applies at once);
 *   - the event_id and the actionId have not been consumed and the action
 *     is still pending;
 *   - the clicked choice is one of the two offered choices.
 *
 * The accepted click is claimed synchronously before the pending promise
 * resolves, so a redelivered event or a second click can never decide twice.
 *
 * Cancellation and timeout follow the DSH request semantics: an aborted
 * `signal` invalidates the card at once and resolves the pending promise with
 * `cancelled` (never `allowed-once`); a late click is ignored. A failed or
 * throwing card send, a missing binding and an unready consumer never swallow
 * the approval or approve it: the pending action is released and `next()`
 * hands the decision back to DSH. Plugin disposal resolves every still
 * pending approval with the fail-closed `unavailable` outcome.
 */

import { createHash, randomUUID } from 'node:crypto'
import type { ControllerFeishuBinding } from './controller-feishu-binding.js'
import type { HostLanguage } from './host-language.js'
import type { FeishuCardJson } from './notification-card.js'
import type { NotifyTransportResult } from './notification-transport.js'

/** Button `value.kind` of a controller-approval button. */
export const CONTROLLER_FEISHU_APPROVAL_ACTION_KIND = 'superagent-controller-approval'

/** How many consumed callback event ids the in-memory ledger remembers. */
export const CONTROLLER_FEISHU_APPROVAL_CONSUMED_EVENT_LIMIT = 2_000

/** The `card.action.trigger` event key (the existing consumer's EventKey). */
export const CONTROLLER_FEISHU_APPROVAL_EVENT_TYPE = 'card.action.trigger'

/** The two choices this card offers; it intentionally offers no permanent grant. */
export const CONTROLLER_FEISHU_APPROVAL_CHOICES = ['allow-once', 'reject'] as const

/** One offered button choice. */
export type ControllerFeishuApprovalChoice = (typeof CONTROLLER_FEISHU_APPROVAL_CHOICES)[number]

/** The closed DSH approval vocabulary this bridge can return. */
export type ControllerFeishuApprovalOutcome =
  | 'allowed-once'
  | 'rejected'
  | 'cancelled'
  | 'unavailable'

/**
 * The structural subset of `Agent` this module needs: the Session id only.
 * The Host brands the id; this module treats the id as an opaque string.
 */
export interface ControllerFeishuApprovalAgent {
  readonly session: { readonly id: unknown }
}

/**
 * The localized presentation text an `approval/request` may carry. The Host
 * language is tried first; English and then any other non-empty text is the
 * fallback before the plain `reason`.
 */
export interface ControllerFeishuApprovalDisplayReason {
  readonly en?: string
  readonly [locale: string]: string | undefined
}

/**
 * The structural subset of the DSH `approval/request` event the bridge reads.
 * `agent`, `toolName`, `reason`, `displayReason` and `signal` are the whole
 * request contract the bridge depends on.
 */
export interface ControllerFeishuApprovalRequest {
  readonly agent?: ControllerFeishuApprovalAgent
  readonly toolName: string
  readonly callId?: unknown
  readonly reason?: string
  readonly displayReason?: ControllerFeishuApprovalDisplayReason
  readonly signal?: AbortSignal
}

/** The `next()` continuation of the `approval/request` waterfall. */
export type ControllerFeishuApprovalNext = () => Promise<ControllerFeishuApprovalOutcome>

/**
 * The localised words this bridge puts on an approval card. The tool name and
 * its readable reason always come from the request itself.
 */
const APPROVAL_CARD_COPY: Record<HostLanguage, {
  title: string
  toolLabel: string
  reasonLabel: string
  missingReason: string
  unknownTool: string
  allowOnce: string
  reject: string
  hint: string
  fallback: string
}> = {
  zh: {
    title: '总控在等你批准一次工具调用',
    toolLabel: '工具',
    reasonLabel: '原因',
    missingReason: '未提供原因。',
    unknownTool: '未知工具',
    allowOnce: '允许一次',
    reject: '拒绝',
    hint: '本卡只对这一次工具调用生效；取消或超时不会批准。',
    fallback: '总控请你批准一次工具调用。',
  },
  en: {
    title: 'The controller is waiting for your approval',
    toolLabel: 'Tool',
    reasonLabel: 'Reason',
    missingReason: 'No reason was provided.',
    unknownTool: 'Unknown tool',
    allowOnce: 'Allow once',
    reject: 'Reject',
    hint: 'This card applies to this one tool call only. Cancelling or timing out never approves it.',
    fallback: 'The controller asks you to approve one tool call.',
  },
}

/** One button of a rendered controller-approval card. */
export interface ControllerFeishuApprovalCardButton {
  label: string
  choice: ControllerFeishuApprovalChoice
  actionId: string
  /** The `value` object the Feishu callback sends back. */
  value: {
    kind: typeof CONTROLLER_FEISHU_APPROVAL_ACTION_KIND
    actionId: string
    choice: ControllerFeishuApprovalChoice
  }
}

/** The pure result of rendering one controller-approval card. */
export interface RenderedControllerFeishuApprovalCard {
  card: FeishuCardJson
  buttons: ControllerFeishuApprovalCardButton[]
}

/** Input of one interactive card send. */
export interface ControllerFeishuApprovalCardMessage {
  chatId: string
  /** Plain-text fallback; the interactive-card transport ignores it. */
  text: string
  card: FeishuCardJson
  idempotencyKey: string
}

/** The Host's interactive-card send seam (structurally the 05/06 transport). */
export type ControllerFeishuApprovalCardSender = (
  message: ControllerFeishuApprovalCardMessage,
) => Promise<NotifyTransportResult>

/** Dependencies of the controller-approval bridge. */
export interface ControllerFeishuApprovalsDeps {
  /** True only while the session's open turn is Feishu-originated. */
  isFeishuTurn: (sessionId: string) => boolean
  /** The current Portfolio Controller Session id (read fresh). */
  controllerSessionId: () => Promise<string | undefined> | string | undefined
  /** The current, usable controller p2p binding (read fresh). */
  binding: () => Promise<ControllerFeishuBinding | undefined> | ControllerFeishuBinding | undefined
  /** Whether the one existing `card.action.trigger` consumer is ready. */
  isCardConsumerReady: () => boolean
  /** Sends the approval card into the bound p2p chat. */
  sendCard: ControllerFeishuApprovalCardSender
  language?: HostLanguage
  now?: () => number
  newActionId?: () => string
  warn?: (message: string, detail?: unknown) => void
}

/** The outcome of one controller-approval card callback. */
export type ControllerFeishuApprovalCallbackOutcome =
  | {
    outcome: 'decided'
    actionId: string
    eventId: string
    choice: ControllerFeishuApprovalChoice
    decision: 'allowed-once' | 'rejected'
  }
  | { outcome: 'ignored'; reason: string; actionId?: string; eventId?: string }

/**
 * A callback handler that may decline a callback by returning `undefined`.
 * This bridge returns `undefined` for every callback that is not a
 * controller-approval button, which is how `index.ts` composes it in front of
 * the existing needs-human handler over the one consumer.
 */
export interface ControllerFeishuApprovalCardCallbackHandler {
  /**
   * `undefined` means "not a controller-approval callback": the composed
   * handler delegates to the next handler (question or needs-human).
   */
  handleEvent(raw: unknown): Promise<ControllerFeishuApprovalCallbackOutcome | undefined>
}

/** The normalized fields of one controller-approval card button click. */
export interface ControllerFeishuApprovalCallbackEvent {
  eventId: string
  chatId: string
  actionId: string
  choice: ControllerFeishuApprovalChoice
  operatorId?: string
  token?: string
  messageId?: string
  timestamp?: string
}

/** Result of inspecting one `card.action.trigger` payload. */
export type ControllerFeishuApprovalCallbackParse =
  | { kind: 'other' }
  | { kind: 'invalid'; reason: string; actionId?: string; eventId?: string }
  | { kind: 'match'; event: ControllerFeishuApprovalCallbackEvent }

/** What the Host registers on the `approval/request` waterfall. */
export interface ControllerFeishuApprovalBridge extends ControllerFeishuApprovalCardCallbackHandler {
  /**
   * Decide one `approval/request` event, or delegate with `next()`.
   * @param request - the DSH approval request event.
   * @param next - continue the waterfall to the ordinary DSH answerers.
   * @returns the chosen `ApprovalOutcome`, or whatever the rest of the waterfall returned.
   */
  handleRequest(
    request: ControllerFeishuApprovalRequest,
    next: ControllerFeishuApprovalNext,
  ): Promise<ControllerFeishuApprovalOutcome>
  /** How many controller approvals are awaiting a click right now. */
  pendingCount(): number
  /** Resolve every pending approval with `unavailable` (plugin disposal). */
  dispose(): void
}

/**
 * The minimal event-source surface `index.ts` uses to register the listener.
 * Cordis' `ctx.on` carries the real DSH event augmentation; this structural
 * shape keeps the bridge module independent of the optional approval package
 * that supplies it.
 */
export interface ControllerFeishuApprovalEventSource {
  on(
    name: 'approval/request',
    listener: (
      request: ControllerFeishuApprovalRequest,
      next: ControllerFeishuApprovalNext,
    ) => Promise<ControllerFeishuApprovalOutcome>,
  ): unknown
}

/** One pending controller approval held while its card waits for a click. */
interface PendingControllerApproval {
  actionId: string
  sessionId: string
  toolName: string
  chatId: string
  createdAt: number
  resolve: (outcome: ControllerFeishuApprovalOutcome) => void
  release: () => void
}

/** The pure support check: a request must name the tool the card will show. */
export function controllerFeishuApprovalUnsupportedReason(
  request: ControllerFeishuApprovalRequest,
): string | undefined {
  if (request === null || typeof request !== 'object') return 'invalid-request'
  if (typeof request.toolName !== 'string' || request.toolName.trim() === '') return 'no-tool-name'
  return undefined
}

/** True when this bridge can render a readable approval card for the request. */
export function isSupportedControllerFeishuApproval(
  request: ControllerFeishuApprovalRequest,
): boolean {
  return controllerFeishuApprovalUnsupportedReason(request) === undefined
}

/** A fresh opaque actionId of one controller-approval card. */
export function controllerFeishuApprovalActionId(): string {
  return `ca_${randomUUID().replaceAll('-', '')}`
}

/** The stable idempotency key of one approval card send (under 50 chars). */
export function controllerFeishuApprovalIdempotencyKey(actionId: string): string {
  return `sa-ca-${createHash('sha256').update(actionId).digest('hex').slice(0, 24)}`
}

/** Whether a raw callback choice is one of the two offered choices. */
export function isControllerFeishuApprovalChoice(value: unknown): value is ControllerFeishuApprovalChoice {
  return value === 'allow-once' || value === 'reject'
}

/** Map one offered button choice to its DSH `ApprovalOutcome`. */
export function controllerFeishuApprovalOutcomeForChoice(
  choice: ControllerFeishuApprovalChoice,
): 'allowed-once' | 'rejected' {
  return choice === 'allow-once' ? 'allowed-once' : 'rejected'
}

/**
 * The readable reason the card shows: `displayReason` wins over the plain
 * `reason`. The Host language is tried first, then English, then any other
 * non-empty locale text; a missing or blank result falls back to `reason`.
 */
export function controllerFeishuApprovalReasonText(
  request: ControllerFeishuApprovalRequest,
  language: HostLanguage,
): string {
  const display = request.displayReason
  if (display !== null && typeof display === 'object') {
    const preferred = nonEmptyText(display[language])
    if (preferred !== undefined) return preferred
    const english = nonEmptyText(display.en)
    if (english !== undefined) return english
    for (const value of Object.values(display)) {
      const candidate = nonEmptyText(value)
      if (candidate !== undefined) return candidate
    }
  }
  const reason = nonEmptyText(request.reason)
  if (reason !== undefined) return reason
  return APPROVAL_CARD_COPY[language].missingReason
}

/** The plain-text fallback of one approval card (never rendered by the card transport). */
export function controllerFeishuApprovalFallbackText(
  request: ControllerFeishuApprovalRequest,
  language: HostLanguage,
): string {
  const toolName = typeof request.toolName === 'string' ? request.toolName.trim() : ''
  return `${APPROVAL_CARD_COPY[language].fallback}\n${APPROVAL_CARD_COPY[language].toolLabel}: ${toolName}\n`
    + `${APPROVAL_CARD_COPY[language].reasonLabel}: ${controllerFeishuApprovalReasonText(request, language)}`
}

/**
 * Render one controller approval as a Feishu interactive card.
 *
 * Pure: the same request, actionId and language always produce the same card
 * and button values. The card offers exactly "Allow once" and "Reject"; it
 * never offers a permanent or blanket allowance.
 * @param input - the approval request, its card actionId and the Host language.
 * @returns the Feishu card JSON and the buttons it encodes.
 */
export function renderControllerFeishuApprovalCard(input: {
  request: ControllerFeishuApprovalRequest
  actionId: string
  language: HostLanguage
}): RenderedControllerFeishuApprovalCard {
  const { request, actionId, language } = input
  const copy = APPROVAL_CARD_COPY[language]
  const toolName = typeof request.toolName === 'string' && request.toolName.trim() !== ''
    ? request.toolName.trim()
    : copy.unknownTool
  const reason = controllerFeishuApprovalReasonText(request, language)
  const labels: Record<ControllerFeishuApprovalChoice, string> = {
    'allow-once': copy.allowOnce,
    reject: copy.reject,
  }
  const buttons: ControllerFeishuApprovalCardButton[] = CONTROLLER_FEISHU_APPROVAL_CHOICES.map(choice => ({
    label: labels[choice],
    choice,
    actionId,
    value: {
      kind: CONTROLLER_FEISHU_APPROVAL_ACTION_KIND,
      actionId,
      choice,
    },
  }))
  // Card 2.0: the two choices share one row of two equal-width columns, and
  // every button spans its column (`width: 'fill'`) instead of its label.
  // `flex_mode: 'none'` keeps `width: 'weighted'` in effect, so both columns
  // keep the same 1:1 split on a wide screen and on a phone.
  const cardButton = (button: ControllerFeishuApprovalCardButton): Record<string, unknown> => ({
    tag: 'button',
    text: { tag: 'plain_text', content: button.label },
    type: button.choice === 'allow-once' ? 'primary' : 'default',
    width: 'fill',
    behaviors: [{ type: 'callback', value: button.value }],
  })
  return {
    card: {
      schema: '2.0',
      config: { update_multi: true, width_mode: 'default' },
      header: {
        template: 'orange',
        title: { tag: 'plain_text', content: copy.title },
      },
      body: {
        elements: [
          { tag: 'markdown', content: `**${copy.toolLabel}:** ${toolName}` },
          { tag: 'markdown', content: `**${copy.reasonLabel}:** ${reason}` },
          {
            tag: 'column_set',
            flex_mode: 'none',
            columns: buttons.map(button => ({
              tag: 'column',
              width: 'weighted',
              weight: 1,
              elements: [cardButton(button)],
            })),
          },
          { tag: 'markdown', content: copy.hint },
        ],
      },
    },
    buttons,
  }
}

/**
 * Inspect one `card.action.trigger` payload.
 *
 * Only a button action whose `action_value.kind` is this bridge's action
 * kind is a `match`; every other shape (including the question and
 * needs-human kinds) is `other`, so the composed handler hands it to the next
 * handler unchanged.
 * @param raw - one parsed NDJSON line from the card consumer.
 * @returns the normalized event, `other`, or a readable invalid reason.
 */
export function parseControllerFeishuApprovalCallback(
  raw: unknown,
): ControllerFeishuApprovalCallbackParse {
  if (!isRecord(raw)) return { kind: 'other' }
  const header = isRecord(raw.header) ? raw.header : undefined
  const inner = isRecord(raw.event) ? raw.event : raw
  const type = firstString(inner.type) ?? firstString(header?.event_type) ?? firstString(header?.type)
  if (type !== CONTROLLER_FEISHU_APPROVAL_EVENT_TYPE) return { kind: 'other' }
  let value: unknown = inner.action_value
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown
    } catch {
      return { kind: 'other' }
    }
  }
  if (!isRecord(value) || value.kind !== CONTROLLER_FEISHU_APPROVAL_ACTION_KIND) return { kind: 'other' }

  const eventId = firstString(inner.event_id) ?? firstString(header?.event_id)
  const actionId = firstString(value.actionId)
  const chatId = firstString(inner.chat_id)
  const invalid = (reason: string): ControllerFeishuApprovalCallbackParse => ({
    kind: 'invalid',
    reason,
    ...(actionId === undefined ? {} : { actionId }),
    ...(eventId === undefined ? {} : { eventId }),
  })
  if (eventId === undefined) return invalid('the callback has no event_id')
  if (chatId === undefined) return invalid('the callback has no chat_id')
  if (actionId === undefined) return invalid('action_value has no actionId')
  if (!isControllerFeishuApprovalChoice(value.choice)) {
    return invalid('action_value has an unsupported approval choice')
  }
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
      choice: value.choice,
      ...(operatorId === undefined ? {} : { operatorId }),
      ...(token === undefined ? {} : { token }),
      ...(messageId === undefined ? {} : { messageId }),
      ...(timestamp === undefined ? {} : { timestamp }),
    },
  }
}

/**
 * Build the controller-approval bridge: the `approval/request` waterfall
 * listener body plus the card-callback half `index.ts` composes in front of
 * the needs-human handler.
 */
export function createControllerFeishuApprovalBridge(
  deps: ControllerFeishuApprovalsDeps,
): ControllerFeishuApprovalBridge {
  const language: HostLanguage = deps.language ?? 'en'
  const now = deps.now ?? (() => Date.now())
  const warn = deps.warn ?? (() => undefined)
  const newActionId = deps.newActionId ?? (() => controllerFeishuApprovalActionId())
  const pendingByAction = new Map<string, PendingControllerApproval>()
  const consumedActions = new Set<string>()
  const consumedEvents = new Set<string>()

  const rememberConsumedEvent = (eventId: string): void => {
    consumedEvents.add(eventId)
    while (consumedEvents.size > CONTROLLER_FEISHU_APPROVAL_CONSUMED_EVENT_LIMIT) {
      const oldest = consumedEvents.values().next().value
      if (oldest === undefined) break
      consumedEvents.delete(oldest)
    }
  }

  const rememberConsumedAction = (actionId: string): void => {
    consumedActions.add(actionId)
    while (consumedActions.size > CONTROLLER_FEISHU_APPROVAL_CONSUMED_EVENT_LIMIT) {
      const oldest = consumedActions.values().next().value
      if (oldest === undefined) break
      consumedActions.delete(oldest)
    }
  }

  const ignored = (
    reason: string,
    ids: { actionId?: string; eventId?: string } = {},
  ): ControllerFeishuApprovalCallbackOutcome => ({
    outcome: 'ignored',
    reason,
    ...(ids.actionId === undefined ? {} : { actionId: ids.actionId }),
    ...(ids.eventId === undefined ? {} : { eventId: ids.eventId }),
  })

  /**
   * Reclaim one pending action: remove it from the pending map and release its
   * abort listener. Everything here is synchronous so two callbacks cannot
   * both claim it.
   */
  const takePending = (actionId: string): PendingControllerApproval | undefined => {
    const pending = pendingByAction.get(actionId)
    if (pending === undefined) return undefined
    pendingByAction.delete(actionId)
    pending.release()
    return pending
  }

  /**
   * Invalidate one pending action without an answer: it can never be accepted
   * by a late click, and its request settles with the given closed outcome.
   */
  const invalidatePending = (
    pending: PendingControllerApproval,
    outcome: 'cancelled' | 'unavailable',
    why: string,
  ): void => {
    if (pendingByAction.get(pending.actionId) !== pending) return
    pendingByAction.delete(pending.actionId)
    pending.release()
    rememberConsumedAction(pending.actionId)
    pending.resolve(outcome)
    warn(
      `superagent-workbench: the controller Feishu approval for tool ${pending.toolName} was invalidated (${why}).`,
    )
  }

  async function handleRequest(
    request: ControllerFeishuApprovalRequest,
    next: ControllerFeishuApprovalNext,
  ): Promise<ControllerFeishuApprovalOutcome> {
    if (request === null || typeof request !== 'object') return next()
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
      warn(`superagent-workbench: reading the Portfolio Controller Session for an approval failed: ${errorText(error)}`)
      return next()
    }
    if (controllerSessionId === undefined || controllerSessionId !== sessionId) return next()

    if (!deps.isCardConsumerReady()) return next()

    const unsupported = controllerFeishuApprovalUnsupportedReason(request)
    if (unsupported !== undefined) return next()

    const signal = request.signal
    // DSH decides an already-aborted request as `cancelled` before dispatching
    // any answerer; mirror that closed outcome and send no card.
    if (signal?.aborted) return 'cancelled'

    let binding: ControllerFeishuBinding | undefined
    try {
      binding = await deps.binding()
    } catch (error) {
      warn(`superagent-workbench: reading the controller Feishu binding for an approval failed: ${errorText(error)}`)
      return next()
    }
    if (binding === undefined || binding.kind !== 'p2p') return next()
    const chatId = typeof binding.conversation?.chatId === 'string' ? binding.conversation.chatId.trim() : ''
    if (chatId === '') return next()
    // The binding was awaited: the request may have been cancelled meanwhile.
    if (signal?.aborted) return 'cancelled'

    let actionId = newActionId()
    if (typeof actionId !== 'string' || actionId.trim() === '') {
      warn('superagent-workbench: the controller Feishu approval bridge produced an empty actionId; leaving the approval to DSH.')
      return next()
    }
    while (pendingByAction.has(actionId) || consumedActions.has(actionId)) actionId = newActionId()

    let resolveApproval!: (outcome: ControllerFeishuApprovalOutcome) => void
    const answer = new Promise<ControllerFeishuApprovalOutcome>((resolve) => {
      resolveApproval = resolve
    })

    const pending: PendingControllerApproval = {
      actionId,
      sessionId,
      toolName: request.toolName.trim(),
      chatId,
      createdAt: now(),
      resolve: resolveApproval,
      release: () => undefined,
    }
    pendingByAction.set(actionId, pending)

    if (signal !== undefined) {
      const onAbort = (): void => {
        if (pendingByAction.get(actionId) !== pending) return
        invalidatePending(pending, 'cancelled', 'request-aborted')
      }
      signal.addEventListener('abort', onAbort, { once: true })
      pending.release = () => signal.removeEventListener('abort', onAbort)
    }

    let delivered = false
    try {
      const rendered = renderControllerFeishuApprovalCard({ request, actionId, language })
      const result = await deps.sendCard({
        chatId,
        text: controllerFeishuApprovalFallbackText(request, language),
        card: rendered.card,
        idempotencyKey: controllerFeishuApprovalIdempotencyKey(actionId),
      })
      delivered = result.delivered === true
      if (!delivered) {
        warn(
          `superagent-workbench: sending the controller Feishu approval card failed: `
            + `${result.detail ?? result.code ?? 'unknown error'}. Leaving the approval to DSH.`,
        )
      }
    } catch (error) {
      warn(
        `superagent-workbench: sending the controller Feishu approval card failed: ${errorText(error)}. `
          + 'Leaving the approval to DSH.',
      )
    }
    if (!delivered) {
      // A click can only have happened while the send was in flight in a
      // re-entrant sender. Claim nothing here: if the action is already gone,
      // its settled outcome (a click or an abort) is the authoritative one.
      if (pendingByAction.get(actionId) !== pending) return await answer
      takePending(actionId)
      rememberConsumedAction(actionId)
      if (signal?.aborted === true) {
        pending.resolve('cancelled')
        return 'cancelled'
      }
      // No card was sent: release the pending action and let DSH answer it.
      pending.resolve('unavailable')
      return next()
    }
    return await answer
  }

  async function handleEvent(
    raw: unknown,
  ): Promise<ControllerFeishuApprovalCallbackOutcome | undefined> {
    const parsed = parseControllerFeishuApprovalCallback(raw)
    if (parsed.kind === 'other') return undefined

    if (parsed.kind === 'invalid') {
      warn(`superagent-workbench: ignored a controller approval card callback (${parsed.reason}).`)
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
      warn(`superagent-workbench: reading the controller Feishu binding for an approval callback failed: ${errorText(error)}`)
      binding = undefined
    }
    if (binding === undefined || binding.kind !== 'p2p') {
      warn('superagent-workbench: ignored a controller approval card callback: no bound controller p2p chat.')
      return ignored('no-binding', ids)
    }
    if (binding.conversation?.chatId !== event.chatId) {
      warn('superagent-workbench: ignored a controller approval card callback from a chat that is not the bound controller p2p.')
      return ignored('chat-not-bound-p2p', ids)
    }

    if (consumedEvents.has(event.eventId)) return ignored('event-already-consumed', ids)
    if (consumedActions.has(event.actionId)) return ignored('action-already-consumed', ids)

    const pending = pendingByAction.get(event.actionId)
    if (pending === undefined) return ignored('unknown-action', ids)
    if (pending.chatId !== event.chatId) return ignored('chat-does-not-match-action', ids)

    // Claim synchronously: after this point the action can never decide again.
    const claimed = takePending(event.actionId)
    if (claimed === undefined) return ignored('action-already-consumed', ids)
    rememberConsumedAction(event.actionId)
    rememberConsumedEvent(event.eventId)
    const decision = controllerFeishuApprovalOutcomeForChoice(event.choice)
    claimed.resolve(decision)
    return {
      outcome: 'decided',
      actionId: event.actionId,
      eventId: event.eventId,
      choice: event.choice,
      decision,
    }
  }

  function dispose(): void {
    for (const pending of [...pendingByAction.values()]) {
      invalidatePending(pending, 'unavailable', 'bridge-disposed')
    }
  }

  return {
    handleRequest,
    handleEvent,
    pendingCount: () => pendingByAction.size,
    dispose,
  }
}

/** The Session id of a request's agent, when the request carried one. */
function agentSessionId(agent: ControllerFeishuApprovalAgent): string | undefined {
  const raw = agent.session?.id
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed === '' ? undefined : trimmed
}

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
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
