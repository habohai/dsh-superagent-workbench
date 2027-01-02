/**
 * Callback consumer and handler for needs-human Feishu interactive cards
 * (needs-human-notifications/06).
 *
 * The Host keeps one persistent `lark-cli event consume card.action.trigger
 * --as bot` subprocess. stderr must print the ready marker
 * (`[event] ready event_key=card.action.trigger`) before the consumer is
 * considered usable; stdout is NDJSON, one callback per line. When the child
 * exits, the consumer reconnects with exponential backoff; a fatal
 * configuration error ("not subscribed" / "app has no published version")
 * stops the retry loop so the sender can fall back to 04 Markdown.
 *
 * A callback is accepted only when:
 *   - the event type is `card.action.trigger`, the action is a button and
 *     `action_value.kind` is `superagent-needs-human`;
 *   - the actionId exists in the state written after the card was sent, has
 *     not been consumed, is not expired, and its recorded chatId equals the
 *     callback chat_id which is itself in notify.larkCli.chatAllowlist;
 *   - neither its actionId nor its event_id was already consumed.
 *
 * The claim (actionId + event_id + injected/cardUpdated facts) is persisted
 * atomically through NotificationStore.run BEFORE sessionController.prompt is
 * called, so a redelivered callback can never inject twice. The prompt is
 * `mode: 'queue'` into the recorded Portfolio Controller Session and carries
 * the complete choice semantics plus the clicking operator_id for audit. The
 * callback does NOT change any ticket, grant or run state. The delayed card
 * update uses the callback token through
 * `lark-cli api POST /open-apis/interactive/v1/card/update --as bot`; a failed
 * update only logs one warning and never rolls back a successful injection.
 * The selected card body names the operator by their Feishu display name,
 * resolved from operator_id with `lark-cli contact +get-user --as user`
 * (user identity; the bot identity cannot read it). An empty result, an
 * error or a timeout only warns and falls back to the localized "you"; the
 * open_id is never shown in the card body, only in the audit message and
 * the `consumed.operatorId` record.
 *
 * Unified written decision cards (notification-experience/10) offer one
 * enabled button per real structured option only; their callback carries the
 * existing `act` / `decline` / `hold` role, and an unoffered role is refused
 * as `unknown-choice`. A read-only fallback card has no button or callback at
 * all, so a fabricated click on its inert bookkeeping record is refused as
 * `read-only-card`. An answered options-bearing card keeps its real labels
 * disabled; already-delivered old records without options metadata keep their
 * original generic 2×2 update.
 *
 * The second action kind, `superagent-human-decision-detail`, is retained for
 * already-delivered old cards (and the persisted detail metadata). Clicking
 * it sends the detailed version (ticket number, reason, handling record) into
 * the same chat instead of injecting a reply. That send is idempotent per
 * card action and per callback event id, and it is refused once the request
 * text moved on (`action-superseded`), so an old card can never answer or
 * describe a newer request. Read-only records refuse it as `read-only-card`.
 *
 * authorization-card-run/02 adds one Host handoff for the "act" choice of a
 * current authorization request: when the stored request is the one this card
 * was rendered from (same workspace / feature / decision id / version, and its
 * source is `authorization`), the click is relayed as a Host
 * `requirement-handoff` notification card to the Portfolio Controller (the
 * entry 01 added) instead of injecting the ordinary user choice reply. Other
 * sources and choices keep that reply path. `consumed.injected` is only set
 * after the relay reported `delivered`; a missing entry or a failed delivery
 * warns, leaves the claim consumed and the card un-updated, and writes no
 * authority / batch / grant / ticket / run.
 */

import { createHash, randomUUID } from 'node:crypto'
import type { Readable, Writable } from 'node:stream'
import {
  HUMAN_DECISION_CARD_DETAIL_ACTION_KIND,
  NEEDS_HUMAN_CARD_ACTION_KIND,
  buildActiveHumanDecisionCardJson,
  humanDecisionCardElements,
  humanDecisionActionOptions,
  isReadOnlyHumanDecisionAction,
  invokeLarkCli,
  recommendedHumanDecisionOptionId,
  renderHumanDecisionDetailCard,
} from './notification-card.js'
import type { FeishuCardJson } from './notification-card.js'
import { HUMAN_DECISION_AUTHORIZATION_KIND, humanDecisionDetailFacts } from './human-decisions.js'
import type { HumanDecisionRequest } from './human-decisions.js'
import type { AuthorizationCardHandoffResult } from './portfolio-controller.js'
import { renderHumanDecisionDetail } from './notification-render.js'
import { NOTIFICATION_CARD_CHOICES } from './notification-store.js'
import type {
  NotificationCardActionRecord,
  NotificationCardChoice,
  NotificationStore,
} from './notification-store.js'
import type { NotifyTransportResult } from './notification-transport.js'
import type { NotifySubprocessRuntime } from './notification-lark.js'

/** EventKey the persistent consumer subscribes to. */
export const NEEDS_HUMAN_CARD_CALLBACK_EVENT_TYPE = 'card.action.trigger'

/** Host service name of the consumer (`ctx.get(...)`). */
export const NEEDS_HUMAN_CARD_CALLBACK_SERVICE_NAME = 'superagentNotifyCardCallback'

/** How many detail-send attempts one card action keeps (for idempotency). */
const CARD_DETAIL_SEND_LIMIT = 5

/** stdout NDJSON / stderr ready-marker parsing constants. */
export const NEEDS_HUMAN_CARD_CONSUMER_READY_MARKER = '[event] ready event_key=card.action.trigger'

const CONSUMER_TERMINATION_GRACE_MS = 2_000
const DEFAULT_RECONNECT_BASE_MS = 400
const DEFAULT_RECONNECT_MAX_MS = 30_000
const MAX_RECONNECT_EXPONENT = 8

/** Which button of the card was clicked: one of the three choices or the detail button. */
export type NeedsHumanCardCallbackAction = 'choice' | 'detail'

/** The fields every accepted card button click carries. */
export interface NeedsHumanCardCallbackBase {
  eventId: string
  chatId: string
  operatorId: string
  actionId: string
  token?: string
  messageId?: string
  actionTag?: string
  timestamp?: string
}

/** The normalized callback fields one card button click carries. */
export type NeedsHumanCardCallbackEvent =
  | (NeedsHumanCardCallbackBase & { action: 'choice'; choice: NotificationCardChoice })
  | (NeedsHumanCardCallbackBase & { action: 'detail'; choice?: undefined })

/** Result of parsing one NDJSON stdout line. */
export type NeedsHumanCardCallbackParseResult =
  | { ok: true; event: NeedsHumanCardCallbackEvent }
  | { ok: false; reason: string }

/**
 * Parse one callback payload (flat lark-cli output or a V2 `{header,event}`
 * envelope) and accept it only when it is a needs-human card button action.
 * This is a pure shape/kind check; actionId / chat validation happens against
 * persisted state in the handler.
 */
export function parseNeedsHumanCardCallback(raw: unknown): NeedsHumanCardCallbackParseResult {
  if (!isRecord(raw)) return { ok: false, reason: 'the callback payload is not an object' }
  const header = isRecord(raw.header) ? raw.header : undefined
  const inner = isRecord(raw.event) ? raw.event : raw
  const type = firstString(inner.type) ?? firstString(header?.event_type) ?? firstString(header?.type)
  if (type !== NEEDS_HUMAN_CARD_CALLBACK_EVENT_TYPE) {
    return { ok: false, reason: 'the callback event type is not card.action.trigger' }
  }
  const eventId = firstString(inner.event_id) ?? firstString(header?.event_id)
  if (eventId === undefined) return { ok: false, reason: 'the callback has no event_id' }
  const operatorId = firstString(inner.operator_id)
    ?? (isRecord(inner.operator) ? firstString(inner.operator.operator_id) ?? firstString(inner.operator.open_id) : undefined)
  if (operatorId === undefined) return { ok: false, reason: 'the callback has no operator_id' }
  const chatId = firstString(inner.chat_id)
  if (chatId === undefined) return { ok: false, reason: 'the callback has no chat_id' }
  const actionTag = firstString(inner.action_tag)
  if (actionTag !== undefined && actionTag !== 'button') {
    return { ok: false, reason: `the callback is a ${actionTag} action, not a button` }
  }
  let value: unknown = inner.action_value
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown
    } catch {
      return { ok: false, reason: 'action_value is not valid JSON' }
    }
  }
  if (!isRecord(value)) return { ok: false, reason: 'the callback has no action_value object' }
  const actionId = firstString(value.actionId)
  if (actionId === undefined) return { ok: false, reason: 'action_value has no actionId' }
  const token = firstString(inner.token)
  const messageId = firstString(inner.message_id)
  const timestamp = firstString(inner.timestamp)
  const base: NeedsHumanCardCallbackBase = {
    eventId,
    chatId,
    operatorId,
    actionId,
    ...(token === undefined ? {} : { token }),
    ...(messageId === undefined ? {} : { messageId }),
    ...(actionTag === undefined ? {} : { actionTag }),
    ...(timestamp === undefined ? {} : { timestamp }),
  }
  if (value.kind === HUMAN_DECISION_CARD_DETAIL_ACTION_KIND) {
    return { ok: true, event: { action: 'detail', choice: undefined, ...base } }
  }
  if (value.kind !== NEEDS_HUMAN_CARD_ACTION_KIND) {
    return { ok: false, reason: 'action_value.kind is not a superagent card action' }
  }
  const choice = value.choice
  if (typeof choice !== 'string' || !(NOTIFICATION_CARD_CHOICES as readonly string[]).includes(choice)) {
    return { ok: false, reason: 'action_value.choice is not act, decline or hold' }
  }
  return { ok: true, event: { action: 'choice', choice: choice as NotificationCardChoice, ...base } }
}

/** A minimal queue-mode prompt request (the Host brands the ids at its seam). */
export interface NeedsHumanCardPromptRequest {
  requestId: string
  sessionId: string
  mode: 'queue'
  content: readonly { type: 'text'; text: string }[]
}

/** The structural subset of `ctx.sessionController` the handler uses. */
export interface NeedsHumanCardSessionController {
  prompt(request: NeedsHumanCardPromptRequest, signal: AbortSignal): Promise<unknown>
}

/** Outcome of one delayed card update call. */
export interface NeedsHumanCardUpdateResult {
  updated: boolean
  detail?: string
}

/** Delayed card updater; the Host builds it over lark-cli. */
export type NeedsHumanCardUpdater = (input: {
  token: string
  card: FeishuCardJson
  operatorId: string
}) => Promise<NeedsHumanCardUpdateResult> | NeedsHumanCardUpdateResult

/** Timeout of one operator display-name resolution attempt. */
export const NEEDS_HUMAN_CARD_OPERATOR_NAME_TIMEOUT_MS = 5_000

/**
 * Resolve the clicking operator's Feishu display name for the selected card.
 * Returning an empty value, throwing or timing out all fall back to the
 * localized "you" without ever blocking the injection or the card update.
 */
export type NeedsHumanCardOperatorNameResolver = (
  operatorId: string,
) => Promise<string | undefined> | string | undefined

/** One detail message to deliver into the card's own chat. */
export interface NeedsHumanCardDetailMessage {
  chatId: string
  threadId?: string
  text: string
  /** Card 2.0 detail view; text remains the transport fallback. */
  card?: FeishuCardJson
  idempotencyKey: string
}

/** Input of the Host authorization-card requirement handoff (01). */
export interface NeedsHumanCardAuthorizationHandoffInput {
  workspace: string
  feature: string
  controllerSessionId: string
  decisionId: string
  version: number
  eventId: string
  signal?: AbortSignal
}

/**
 * The Host relay entry of authorization-card-run/01: deliver this one
 * authorization-card `act` click to the Portfolio Controller as a Host
 * `requirement-handoff` notification card. Its `delivered` flag is the only
 * proof that the evidence card reached the controller Session.
 */
export type NeedsHumanCardAuthorizationHandoff = (
  input: NeedsHumanCardAuthorizationHandoffInput,
) => Promise<AuthorizationCardHandoffResult> | AuthorizationCardHandoffResult

/** Dependencies of the callback handler. */
export interface NeedsHumanCardCallbackHandlerDeps {
  store: NotificationStore
  /** notify.larkCli.chatAllowlist at callback time. */
  chatAllowlist: readonly string[]
  sessionController: NeedsHumanCardSessionController
  /** Resolve the Portfolio Controller Session id at click time. */
  controllerSessionId: () => Promise<string | undefined> | string | undefined
  updateCard: NeedsHumanCardUpdater
  /**
   * Read the current stored human decision request of one card. Absent means
   * the detail view falls back to the facts recorded with the card and no
   * staleness check is possible.
   */
  readDecision?: (
    requestId: string,
  ) => Promise<HumanDecisionRequest | undefined> | HumanDecisionRequest | undefined
  /**
   * Relay one current authorization-card `act` click to the Portfolio
   * Controller as a Host requirement-handoff notification (01). Absent means
   * this Host cannot deliver the evidence card: such a click fails instead of
   * falling back to the ordinary user reply.
   */
  handoffAuthorizationCardClick?: NeedsHumanCardAuthorizationHandoff
  /**
   * Deliver the detail message into the same chat (the text transport).
   * Absent means the Host cannot answer a detail click at all.
   */
  sendDetail?: (
    message: NeedsHumanCardDetailMessage,
  ) => Promise<NotifyTransportResult> | NotifyTransportResult
  now?: () => number
  warn?: (message: string, detail?: unknown) => void
  /** Injectable request-id factory for tests. */
  newRequestId?: () => string
  /**
   * Resolve the clicking operator's display name for the selected card body.
   * Absent, empty, throwing or timing out means the localized "you" fallback.
   */
  resolveOperatorName?: NeedsHumanCardOperatorNameResolver
  /** Timeout of one display-name resolution (test seam). */
  operatorNameTimeoutMs?: number
}

/** What one callback did, for logging and tests. */
export type NeedsHumanCardCallbackOutcome =
  | { outcome: 'ignored'; reason: string; actionId?: string; eventId?: string }
  | { outcome: 'failed'; reason: string; actionId?: string; eventId?: string }
  | {
    outcome: 'injected'
    actionId: string
    eventId: string
    choice: NotificationCardChoice
    cardUpdated: boolean
  }
  | { outcome: 'detail-sent'; actionId: string; eventId: string }

/** The callback handler the consumer feeds every stdout JSON line to. */
export interface NeedsHumanCardCallbackHandler {
  handleEvent(raw: unknown): Promise<NeedsHumanCardCallbackOutcome>
}

type ClaimResult =
  | { kind: 'claimed'; record: NotificationCardActionRecord }
  | { kind: 'ignored'; reason: string }

/**
 * Build the needs-human card callback handler.
 *
 * The deps are all explicit Host seams: the durable NotificationStore, the
 * real sessionController prompt, the controller-session reader and the
 * lark-cli card updater. `now`, `warn` and `newRequestId` are injectable for
 * tests. The handler never throws.
 */
export function createNeedsHumanCardCallbackHandler(
  deps: NeedsHumanCardCallbackHandlerDeps,
): NeedsHumanCardCallbackHandler {
  const warn = deps.warn ?? (() => undefined)
  const now = deps.now ?? (() => Date.now())
  const operatorNameTimeoutMs = positiveMs(
    deps.operatorNameTimeoutMs,
    NEEDS_HUMAN_CARD_OPERATOR_NAME_TIMEOUT_MS,
  )
  const allowlist = new Set(
    deps.chatAllowlist
      .filter((entry): entry is string => typeof entry === 'string')
      .map(entry => entry.trim())
      .filter(entry => entry !== ''),
  )

  const ignored = (
    event: NeedsHumanCardCallbackEvent | undefined,
    reason: string,
  ): NeedsHumanCardCallbackOutcome => {
    warn(
      `superagent-workbench: ignored a Feishu card callback (${reason})`
        + `${event === undefined ? '' : ` for action ${event.actionId} event ${event.eventId}`}.`,
    )
    return {
      outcome: 'ignored',
      reason,
      ...(event === undefined ? {} : { actionId: event.actionId, eventId: event.eventId }),
    }
  }

  /** Read one recorded card action without writing the state file. */
  const readRecord = async (
    actionId: string,
  ): Promise<NotificationCardActionRecord | undefined> => {
    try {
      return (await deps.store.read()).cardActions[actionId]
    } catch (error) {
      warn(`superagent-workbench: reading the recorded card action ${actionId} failed: ${errorText(error)}`)
      return undefined
    }
  }

  /**
   * The clicking operator's display name for the selected card, or undefined
   * when the lookup returned nothing usable, threw or timed out. Resolution is
   * best-effort: it runs after the injection and only ever adds a warning.
   */
  const resolveOperatorDisplayName = async (operatorId: string): Promise<string | undefined> => {
    const resolver = deps.resolveOperatorName
    if (resolver === undefined) return undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    try {
      const resolved = await Promise.race([
        Promise.resolve().then(() => resolver(operatorId)),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true
            resolve(undefined)
          }, operatorNameTimeoutMs)
        }),
      ])
      const name = normalizeOperatorDisplayName(resolved, operatorId)
      if (name === undefined) {
        warn(
          `superagent-workbench: could not resolve the Feishu display name of operator_id=${operatorId} for the `
            + `selected card: ${timedOut
              ? `the lookup timed out after ${operatorNameTimeoutMs}ms`
              : 'the lookup returned no usable name'}. `
            + 'Using the localized "you" fallback.',
        )
      }
      return name
    } catch (error) {
      warn(
        `superagent-workbench: resolving the Feishu display name of operator_id=${operatorId} for the selected card `
          + `failed: ${errorText(error)}. Using the localized "you" fallback.`,
      )
      return undefined
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /**
   * Whether the request a decision card was rendered from has moved on, and
   * the latest stored request when it could be read.
   *
   * A newer version carries new actionIds (the stateVersion is part of the
   * digest), so an old card's clicks cannot be applied to the new text. A
   * missing ledger or a read failure is not a reason to refuse the click.
   */
  const readDecisionState = async (
    record: NotificationCardActionRecord,
  ): Promise<{ latest?: HumanDecisionRequest; reason?: string }> => {
    const detail = record.detail
    if (detail === undefined || deps.readDecision === undefined) return {}
    let latest: HumanDecisionRequest | undefined
    try {
      latest = await deps.readDecision(detail.requestId)
    } catch (error) {
      warn(
        `superagent-workbench: reading the human decision ${detail.requestId} for card action `
          + `${record.actionId} failed: ${errorText(error)}. The click is still accepted.`,
      )
      return {}
    }
    if (latest !== undefined && latest.version > detail.version) {
      return { latest, reason: 'action-superseded' }
    }
    return latest === undefined ? {} : { latest }
  }

  /**
   * The current decision request when this click is the `act` choice of a
   * readable, unchanged, matching authorization request. Undefined means the
   * click keeps the ordinary user-reply path (other sources / choices, or a
   * missing / unreadable / mismatched request).
   */
  const authorizationHandoffRequest = (
    record: NotificationCardActionRecord,
    event: { choice: NotificationCardChoice },
    latest: HumanDecisionRequest | undefined,
  ): HumanDecisionRequest | undefined => {
    const detail = record.detail
    if (event.choice !== 'act' || detail === undefined || latest === undefined) return undefined
    if (latest.id !== detail.requestId) return undefined
    if (latest.version !== detail.version) return undefined
    if (latest.workspace !== record.workspace || latest.feature !== record.feature) return undefined
    if (latest.source.kind !== HUMAN_DECISION_AUTHORIZATION_KIND) return undefined
    return latest
  }

  /**
   * Answer a "see details" click: send the detailed version into the card's
   * own chat, at most once per card action and per callback event id.
   *
   * The claim (event id + `sent: false`) is persisted before the send so two
   * concurrent clicks cannot both send; a failed send releases the claim so a
   * Feishu redelivery can still retry. This path never prompts the controller
   * and never changes a ticket, grant or run.
   */
  const handleDetail = async (
    event: NeedsHumanCardCallbackEvent,
  ): Promise<NeedsHumanCardCallbackOutcome> => {
    const record = await readRecord(event.actionId)
    if (record === undefined) return ignored(event, 'unknown-action')
    if (isReadOnlyHumanDecisionAction(record)) return ignored(event, 'read-only-card')
    const detail = record.detail
    if (detail === undefined) return ignored(event, 'action-is-not-a-detail-button')
    if (record.chatId !== event.chatId) return ignored(event, 'chat-does-not-match-action')
    const expiresAt = Date.parse(record.expiresAt)
    if (!Number.isFinite(expiresAt) || expiresAt <= now()) return ignored(event, 'expired-action')
    const decision = await readDecisionState(record)
    if (decision.reason !== undefined) return ignored(event, decision.reason)
    if (deps.sendDetail === undefined) {
      warn(
        `superagent-workbench: the detail button of card action ${event.actionId} cannot be answered because the `
          + 'Host has no detail transport; no detail message was sent.',
      )
      return {
        outcome: 'failed',
        reason: 'detail-transport-unavailable',
        actionId: event.actionId,
        eventId: event.eventId,
      }
    }

    let claim: ClaimResult
    try {
      claim = await deps.store.run((state): ClaimResult => {
        const current = state.cardActions[event.actionId]
        if (current === undefined) return { kind: 'ignored', reason: 'unknown-action' }
        const currentDetail = current.detail
        if (currentDetail === undefined) return { kind: 'ignored', reason: 'action-is-not-a-detail-button' }
        const sends = currentDetail.sends ?? []
        if (sends.some(send => send.eventId === event.eventId)) {
          return { kind: 'ignored', reason: 'event-already-consumed' }
        }
        if (sends.some(send => send.sent)) return { kind: 'ignored', reason: 'detail-already-sent' }
        currentDetail.sends = [
          ...sends,
          { eventId: event.eventId, at: new Date(now()).toISOString(), sent: false },
        ].slice(-CARD_DETAIL_SEND_LIMIT)
        return { kind: 'claimed', record: structuredClone(current) }
      })
    } catch (error) {
      warn(
        `superagent-workbench: claiming the detail button of card action ${event.actionId} failed: `
          + `${errorText(error)}`,
      )
      return { outcome: 'failed', reason: 'claim-failed', actionId: event.actionId, eventId: event.eventId }
    }
    if (claim.kind === 'ignored') return ignored(event, claim.reason)

    const facts = decision.latest === undefined
      ? {
          title: detail.title,
          ...(detail.task === undefined ? {} : { task: detail.task }),
          whyNow: detail.whyNow,
          recommendation: detail.recommendation,
          howToReply: detail.howToReply,
        }
      : humanDecisionDetailFacts(decision.latest)
    const text = renderHumanDecisionDetail(facts, record.language)
    const card = renderHumanDecisionDetailCard(facts, record.language)
    let delivered: NotifyTransportResult
    try {
      delivered = await deps.sendDetail({
        chatId: record.chatId,
        ...(record.threadId === undefined ? {} : { threadId: record.threadId }),
        text,
        card,
        idempotencyKey: humanDecisionDetailIdempotencyKey(record.actionId),
      })
    } catch (error) {
      delivered = { delivered: false, code: 'transport-unavailable', detail: errorText(error) }
    }
    if (!delivered.delivered) {
      try {
        await deps.store.run((state) => {
          const current = state.cardActions[event.actionId]?.detail
          if (current?.sends === undefined) return
          current.sends = current.sends.filter(send => send.eventId !== event.eventId)
        })
      } catch (error) {
        warn(
          `superagent-workbench: releasing the failed detail attempt of card action ${event.actionId} failed: `
            + `${errorText(error)}`,
        )
      }
      warn(
        `superagent-workbench: sending the detail of card action ${event.actionId} failed: `
          + `${delivered.detail ?? delivered.code ?? 'unknown error'}`,
      )
      return {
        outcome: 'failed',
        reason: delivered.detail ?? delivered.code ?? 'detail-send-failed',
        actionId: event.actionId,
        eventId: event.eventId,
      }
    }
    try {
      await deps.store.run((state) => {
        const send = state.cardActions[event.actionId]?.detail?.sends?.find(
          entry => entry.eventId === event.eventId,
        )
        if (send !== undefined) send.sent = true
      })
    } catch (error) {
      warn(
        `superagent-workbench: the detail of card action ${event.actionId} was sent but recording that fact failed: `
          + `${errorText(error)}`,
      )
    }
    return { outcome: 'detail-sent', actionId: event.actionId, eventId: event.eventId }
  }

  async function handleEvent(raw: unknown): Promise<NeedsHumanCardCallbackOutcome> {
    try {
      const parsed = parseNeedsHumanCardCallback(raw)
      if (!parsed.ok) return ignored(undefined, parsed.reason)
      const event = parsed.event

      if (!allowlist.has(event.chatId)) return ignored(event, 'chat-not-allowed')
      if (event.action === 'detail') return await handleDetail(event)

      const existing = await readRecord(event.actionId)
      if (existing === undefined) return ignored(event, 'unknown-action')
      const decisionState = await readDecisionState(existing)
      if (decisionState.reason !== undefined) return ignored(event, decisionState.reason)

      let claim: ClaimResult
      try {
        claim = await deps.store.run((state): ClaimResult => {
          const record = state.cardActions[event.actionId]
          if (record === undefined) return { kind: 'ignored', reason: 'unknown-action' }
          if (record.consumed !== undefined) return { kind: 'ignored', reason: 'action-already-consumed' }
          if (Object.values(state.cardActions).some(
            other => other.consumed?.eventId === event.eventId,
          )) {
            return { kind: 'ignored', reason: 'event-already-consumed' }
          }
          if (record.chatId !== event.chatId) return { kind: 'ignored', reason: 'chat-does-not-match-action' }
          const expiresAt = Date.parse(record.expiresAt)
          if (!Number.isFinite(expiresAt) || expiresAt <= now()) {
            return { kind: 'ignored', reason: 'expired-action' }
          }
          if (isReadOnlyHumanDecisionAction(record)) {
            return { kind: 'ignored', reason: 'read-only-card' }
          }
          const offeredOptions = humanDecisionActionOptions(record)
          if (offeredOptions !== undefined && !offeredOptions.some(option => option.role === event.choice)) {
            return { kind: 'ignored', reason: 'unknown-choice' }
          }
          if (typeof record.choiceSemantics[event.choice] !== 'string') {
            return { kind: 'ignored', reason: 'unknown-choice' }
          }
          record.consumed = {
            eventId: event.eventId,
            choice: event.choice,
            operatorId: event.operatorId,
            at: new Date(now()).toISOString(),
            ...(event.messageId === undefined ? {} : { messageId: event.messageId }),
            injected: false,
            cardUpdated: false,
          }
          return { kind: 'claimed', record: structuredClone(record) }
        })
      } catch (error) {
        warn(`superagent-workbench: claiming a needs-human card callback failed: ${errorText(error)}`)
        return { outcome: 'failed', reason: 'claim-failed', actionId: event.actionId, eventId: event.eventId }
      }
      if (claim.kind === 'ignored') return ignored(event, claim.reason)
      const record = claim.record

      let sessionId: string | undefined
      try {
        sessionId = await deps.controllerSessionId()
      } catch (error) {
        warn(`superagent-workbench: reading the Portfolio Controller Session for a card callback failed: ${errorText(error)}`)
      }
      if (typeof sessionId !== 'string' || sessionId.trim() === '') {
        warn(
          'superagent-workbench: the needs-human card choice was recorded but could not be injected because '
            + 'no Portfolio Controller Session is recorded.',
        )
        return { outcome: 'failed', reason: 'no-controller-session', actionId: event.actionId, eventId: event.eventId }
      }

      const authorization = authorizationHandoffRequest(record, event, decisionState.latest)
      if (authorization !== undefined) {
        // The click is the "act" choice of the current authorization request:
        // relay it as a Host requirement-handoff card instead of injecting the
        // ordinary user choice reply. The claim above already holds, so a
        // replay can never deliver a second evidence card.
        const relay = deps.handoffAuthorizationCardClick
        if (relay === undefined) {
          warn(
            `superagent-workbench: the authorization card action ${event.actionId} cannot be relayed because the `
              + 'Host has no authorization-card handoff entry; the action stays consumed and no user reply was injected.',
          )
          return {
            outcome: 'failed',
            reason: 'authorization-handoff-unavailable',
            actionId: event.actionId,
            eventId: event.eventId,
          }
        }
        let relayed: AuthorizationCardHandoffResult
        try {
          relayed = await relay({
            workspace: record.workspace,
            feature: record.feature,
            controllerSessionId: sessionId.trim(),
            decisionId: authorization.id,
            version: authorization.version,
            eventId: event.eventId,
          })
        } catch (error) {
          warn(
            `superagent-workbench: relaying the authorization card action ${event.actionId} to the Portfolio Controller `
              + `failed: ${errorText(error)}. The action stays consumed and no user reply was injected.`,
          )
          return {
            outcome: 'failed',
            reason: 'authorization-handoff-failed',
            actionId: event.actionId,
            eventId: event.eventId,
          }
        }
        if (relayed?.delivered !== true) {
          warn(
            `superagent-workbench: relaying the authorization card action ${event.actionId} to the Portfolio Controller `
              + `did not deliver the requirement handoff: ${relayed?.message ?? 'unknown error'}. `
              + 'The action stays consumed and no user reply was injected.',
          )
          return {
            outcome: 'failed',
            reason: 'authorization-handoff-failed',
            actionId: event.actionId,
            eventId: event.eventId,
          }
        }
      } else {
        const text = buildNeedsHumanCardChoiceMessage(record, event)
        try {
          await deps.sessionController.prompt({
            requestId: deps.newRequestId?.() ?? randomUUID(),
            sessionId: sessionId.trim(),
            mode: 'queue',
            content: [{ type: 'text', text }],
          }, new AbortController().signal)
        } catch (error) {
          warn(
            `superagent-workbench: injecting the needs-human card choice for action ${event.actionId} into the `
              + `Portfolio Controller Session failed: ${errorText(error)}. The action stays consumed.`,
          )
          return { outcome: 'failed', reason: 'injection-failed', actionId: event.actionId, eventId: event.eventId }
        }
      }

      try {
        await deps.store.run((state) => {
          const current = state.cardActions[event.actionId]
          if (current?.consumed?.eventId === event.eventId) current.consumed.injected = true
        })
      } catch (error) {
        warn(
          `superagent-workbench: the needs-human card choice for action ${event.actionId} was injected but `
            + `recording that fact failed: ${errorText(error)}.`,
        )
      }

      let cardUpdated = false
      if (event.token === undefined) {
        warn(
          `superagent-workbench: the card callback for action ${event.actionId} carried no token; the choice was `
            + 'injected but the card was not updated.',
        )
      } else {
        const operatorName = await resolveOperatorDisplayName(event.operatorId)
        const card = renderNeedsHumanCardSelected(record, {
          choice: event.choice,
          operatorId: event.operatorId,
          operatorName,
          at: new Date(now()).toISOString(),
        })
        try {
          const result = await deps.updateCard({ token: event.token, card, operatorId: event.operatorId })
          cardUpdated = result.updated === true
          if (!cardUpdated) {
            warn(
              `superagent-workbench: updating the selected needs-human card for action ${event.actionId} failed: `
                + `${result.detail ?? 'unknown error'}. The choice was already injected.`,
            )
          }
        } catch (error) {
          warn(
            `superagent-workbench: updating the selected needs-human card for action ${event.actionId} threw: `
              + `${errorText(error)}. The choice was already injected.`,
          )
        }
      }
      if (cardUpdated) {
        try {
          await deps.store.run((state) => {
            const current = state.cardActions[event.actionId]
            if (current?.consumed?.eventId === event.eventId) current.consumed.cardUpdated = true
          })
        } catch (error) {
          warn(
            `superagent-workbench: the selected needs-human card was updated but recording that fact failed: `
              + `${errorText(error)}.`,
          )
        }
      }
      return {
        outcome: 'injected',
        actionId: event.actionId,
        eventId: event.eventId,
        choice: event.choice,
        cardUpdated,
      }
    } catch (error) {
      warn(`superagent-workbench: handling a needs-human card callback failed: ${errorText(error)}`)
      return { outcome: 'failed', reason: 'callback-handling-failed' }
    }
  }

  return { handleEvent }
}

/**
 * The idempotency key of one detail message.
 *
 * It is derived from the card action, so a redelivered click or an overlapping
 * send can never post the detailed version twice, and it stays well under the
 * provider's 50-character limit.
 * @param actionId - the opaque card action id.
 * @returns a stable `sa-hdd-` prefixed key.
 */
export function humanDecisionDetailIdempotencyKey(actionId: string): string {
  return `sa-hdd-${createHash('sha256').update(actionId).digest('hex').slice(0, 24)}`
}

/**
 * Build the controller-session user message for one accepted choice.
 *
 * It carries the feature, the ticket / event item, both the choice label and
 * its raw choice key, the COMPLETE recorded semantics and the clicking
 * operator_id. It is phrased as the user's own selection so the controller
 * treats it exactly like a person replying with that option in the session.
 */
export function buildNeedsHumanCardChoiceMessage(
  record: NotificationCardActionRecord,
  event: {
    choice: NotificationCardChoice
    operatorId: string
    eventId: string
    chatId: string
    messageId?: string
  },
): string {
  const zh = record.language === 'zh'
  const label = record.choiceLabels[event.choice]
  // A conversation question has no ticket number to add; a needs-decision card
  // still names it so the Domain Lead knows which ticket the answer belongs to.
  const decisionTask = record.detail?.task === undefined ? '' : `（票号 ${record.detail.task}）`
  const decisionTaskEn = record.detail?.task === undefined ? '' : ` (ticket ${record.detail.task})`
  const semantics = record.choiceSemantics[event.choice]
  const audit = [
    `operator_id=${event.operatorId}`,
    `event_id=${event.eventId}`,
    `actionId=${record.actionId}`,
    `stateVersion=${record.stateVersion}`,
    `chat_id=${event.chatId}`,
    ...(event.messageId === undefined ? [] : [`message_id=${event.messageId}`]),
  ].join('; ')
  if (zh) {
    const item = record.itemKind === 'ticket'
      ? `票 ${record.ticketId ?? record.itemLabel}`
      : record.itemKind === 'human-decision'
        ? `决定「${record.itemLabel}」${decisionTask}`
        : `事件 ${record.itemLabel}`
    return [
      '[Superagent 飞书卡片选择]',
      `我在飞书通知卡片上选择了「${label}」（choice=${event.choice}）。请按这个选择继续处理。`,
      `feature：${record.feature}`,
      `事项：${item}`,
      `选项含义：${semantics}`,
      `审计：${audit}`,
    ].join('\n')
  }
  const item = record.itemKind === 'ticket'
    ? `ticket ${record.ticketId ?? record.itemLabel}`
    : record.itemKind === 'human-decision'
      ? `decision "${record.itemLabel}"${decisionTaskEn}`
      : `event ${record.itemLabel}`
  return [
    '[Superagent Feishu card choice]',
    `I chose "${label}" (choice=${event.choice}) on the Feishu notification card. Please continue with this choice.`,
    `feature: ${record.feature}`,
    `item: ${item}`,
    `What this choice means: ${semantics}`,
    `Audit: ${audit}`,
  ].join('\n')
}

/**
 * Render the card update shown after a valid click: the chosen option is
 * named, the recorded semantics are repeated and all three buttons are
 * disabled. The body names the operator by `operatorName` (or the localized
 * "you" / "你" fallback); the raw `operatorId` is never shown there.
 * The legacy per-ticket update is a Card 2.0 default-width card: its three
 * buttons stay in one equal-width `column_set` row, and as on the
 * human-decision update it no longer carries the Card 1.0 `open_ids` field.
 */
export function renderNeedsHumanCardSelected(
  record: NotificationCardActionRecord,
  selection: {
    choice: NotificationCardChoice
    operatorId: string
    at: string
    operatorName?: string
  },
): FeishuCardJson {
  const zh = record.language === 'zh'
  const label = record.choiceLabels[selection.choice]
  const operatorName = normalizeOperatorDisplayName(selection.operatorName, selection.operatorId)
    ?? (zh ? '你' : 'you')
  const detail = record.detail
  if (detail !== undefined) {
    const selectedBody = zh
      ? `**已选择：** ${label}\n${record.choiceSemantics[selection.choice]}\n\n`
        + `操作人：${operatorName} · ${selection.at}\n`
        + '这张卡片的按钮已禁用；同一个选择不会重复注入总控会话。'
      : `**Selected:** ${label}\n${record.choiceSemantics[selection.choice]}\n\n`
        + `Operator: ${operatorName} · ${selection.at}\n`
        + "This card's buttons are disabled; the same choice will not be injected into the controller session again."
    const options = humanDecisionActionOptions(record)
    if (options !== undefined) {
      // An options-bearing card keeps its real labels and responsive row after
      // a click: each offered option stays where the person saw it, disabled,
      // with the chosen one marked and the recommended style unchanged.
      const recommendedOptionId = recommendedHumanDecisionOptionId(
        options,
        (record as NotificationCardActionRecord & { recommendedOptionId?: unknown }).recommendedOptionId,
      )
      return buildActiveHumanDecisionCardJson({
        title: record.title,
        body: selectedBody,
        actionId: record.actionId,
        options,
        ...(recommendedOptionId === undefined ? {} : { recommendedOptionId }),
        language: record.language,
        selected: selection.choice,
        disabled: true,
      })
    }
    // An already-delivered legacy record keeps its original 2×2 generic-button
    // update shape when it is answered; its old callback protocol is unchanged.
    return {
      schema: '2.0',
      config: { update_multi: true, width_mode: 'default' },
      header: { template: 'grey', title: { tag: 'plain_text', content: record.title } },
      body: {
        padding: '12px 12px 20px 12px',
        elements: humanDecisionCardElements({
          body: selectedBody,
          actionId: record.actionId,
          labels: { ...record.choiceLabels, detail: detail.label },
          selected: selection.choice,
          disabled: true,
        }),
      },
    }
  }
  const body = zh
    ? `**已选择：** ${label}（${record.itemLabel}）\n${record.choiceSemantics[selection.choice]}\n\n`
      + `操作人：${operatorName} · ${selection.at}\n`
      + '这张卡片的按钮已禁用；同一个选择不会重复注入总控会话。'
    : `**Selected:** ${label} (${record.itemLabel})\n${record.choiceSemantics[selection.choice]}\n\n`
      + `Operator: ${operatorName} · ${selection.at}\n`
      + "This card's buttons are disabled; the same choice will not be injected into the controller session again."
  const buttons = NOTIFICATION_CARD_CHOICES.map(choice => ({
    tag: 'button',
    text: {
      tag: 'plain_text',
      content: choice === selection.choice ? `✓ ${record.choiceLabels[choice]}` : record.choiceLabels[choice],
    },
    type: choice === 'act' ? 'primary' : 'default',
    width: 'fill',
    disabled: true,
    behaviors: [{ type: 'callback', value: { kind: NEEDS_HUMAN_CARD_ACTION_KIND, actionId: record.actionId, choice } }],
  }))
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    header: { template: 'grey', title: { tag: 'plain_text', content: record.title } },
    body: {
      elements: [
        { tag: 'markdown', content: body },
        {
          tag: 'column_set',
          flex_mode: 'none',
          columns: buttons.map(button => ({
            tag: 'column',
            width: 'weighted',
            weight: 1,
            elements: [button],
          })),
        },
      ],
    },
  }
}

/** Dependencies of {@link createLarkCliCardUpdater}. */
export interface LarkCliCardUpdaterDeps {
  subprocess: import('./notification-lark.js').NotifySubprocessRuntime
  command?: string
  profile?: string
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

/**
 * Build the delayed card updater that runs
 * `lark-cli api POST /open-apis/interactive/v1/card/update --as bot --data -`
 * with `{ token, card }` on stdin. A failed call is a value (`updated:false`),
 * never an exception: the handler logs a warning and keeps the injection.
 */
export function createLarkCliCardUpdater(deps: LarkCliCardUpdaterDeps): NeedsHumanCardUpdater {
  const command = typeof deps.command === 'string' && deps.command.trim() !== ''
    ? deps.command.trim()
    : 'lark-cli'
  const profile = typeof deps.profile === 'string' ? deps.profile.trim() : ''
  return async ({ token, card }) => {
    const outcome = await invokeLarkCli({
      subprocess: deps.subprocess,
      argv: [
        command,
        ...(profile === '' ? [] : ['--profile', profile]),
        'api',
        'POST',
        '/open-apis/interactive/v1/card/update',
        '--as',
        'bot',
        '--data',
        '-',
      ],
      stdin: JSON.stringify({ token, card }),
      ...(deps.cwd === undefined ? {} : { cwd: deps.cwd }),
      ...(deps.env === undefined ? {} : { env: deps.env }),
      ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
    })
    if (outcome.ok) return { updated: true }
    return { updated: false, detail: outcome.detail ?? outcome.code ?? 'the card update call failed' }
  }
}

/** Dependencies of {@link createLarkCliOperatorNameResolver}. */
export interface LarkCliOperatorNameResolverDeps {
  subprocess: NotifySubprocessRuntime
  command?: string
  profile?: string
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

/**
 * Build the operator display-name resolver that runs
 * `lark-cli contact +get-user --as user --user-id <open_id> --format json`.
 * The user identity is required because the bot identity cannot read a
 * colleague's name. Every failure (spawn error, non-zero exit, timeout,
 * non-JSON output, an empty name) is `undefined`, never an exception, so the
 * handler falls back to the localized "you" and still updates the card.
 */
export function createLarkCliOperatorNameResolver(
  deps: LarkCliOperatorNameResolverDeps,
): NeedsHumanCardOperatorNameResolver {
  const command = typeof deps.command === 'string' && deps.command.trim() !== ''
    ? deps.command.trim()
    : 'lark-cli'
  const profile = typeof deps.profile === 'string' ? deps.profile.trim() : ''
  const timeoutMs = positiveMs(deps.timeoutMs, NEEDS_HUMAN_CARD_OPERATOR_NAME_TIMEOUT_MS)
  return async (operatorId) => {
    const outcome = await invokeLarkCli({
      subprocess: deps.subprocess,
      argv: [
        command,
        ...(profile === '' ? [] : ['--profile', profile]),
        'contact',
        '+get-user',
        '--as',
        'user',
        '--user-id',
        operatorId,
        '--user-id-type',
        'open_id',
        '--format',
        'json',
      ],
      ...(deps.cwd === undefined ? {} : { cwd: deps.cwd }),
      ...(deps.env === undefined ? {} : { env: deps.env }),
      timeoutMs,
    })
    if (!outcome.ok) return undefined
    return operatorNameFromGetUserOutput(outcome.stdout, operatorId)
  }
}

/**
 * Pull the display name out of `lark-cli contact +get-user --format json`
 * (`{ ok: true, data: { user: { name } } }`). Any other shape is no name.
 */
function operatorNameFromGetUserOutput(stdout: string, operatorId: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout) as unknown
  } catch {
    return undefined
  }
  if (!isRecord(parsed) || parsed.ok === false) return undefined
  const data = isRecord(parsed.data) ? parsed.data : parsed
  const user = isRecord(data.user) ? data.user : data
  return normalizeOperatorDisplayName(user.name, operatorId)
    ?? normalizeOperatorDisplayName(user.en_name, operatorId)
}

/** Trim a display name; reject empty values and bare open_ids. */
function normalizeOperatorDisplayName(value: unknown, operatorId: string): string | undefined {
  if (typeof value !== 'string') return undefined
  const name = value.replace(/\s+/gu, ' ').trim()
  if (name === '' || name === operatorId) return undefined
  if (/^ou_[0-9A-Za-z_-]+$/u.test(name)) return undefined
  return name
}

/* -------------------------------------------------------------------------- */
/* Persistent event consume subprocess                                        */
/* -------------------------------------------------------------------------- */

/** One stdout/stderr-capable handle from `ctx.subprocess.spawn`. */
export interface CardCallbackSubprocessHandle {
  readonly stdout?: Readable | null
  readonly stderr?: Readable | null
  readonly stdin?: Writable | null
  readonly done: Promise<{ exitCode: number | null; signal?: string | null }>
  terminate(): void
}

/** Structural subset of `ctx.subprocess` the persistent consumer needs. */
export interface CardCallbackSubprocessRuntime {
  spawn(spec: {
    argv: readonly string[]
    cwd: string
    stdio: { stdin: 'pipe'; stdout: 'pipe'; stderr: 'pipe' }
    graceMs: number
    signal?: AbortSignal
    env?: NodeJS.ProcessEnv
  }): CardCallbackSubprocessHandle
}

/** Dependencies of the persistent card callback consumer. */
export interface NeedsHumanCardCallbackConsumerDeps {
  subprocess: CardCallbackSubprocessRuntime
  handler: NeedsHumanCardCallbackHandler
  command?: string
  profile?: string
  cwd?: string
  env?: NodeJS.ProcessEnv
  reconnectBaseMs?: number
  reconnectMaxMs?: number
  warn?: (message: string, detail?: unknown) => void
}

/** Observable state of the consumer (tests and diagnostics). */
export interface NeedsHumanCardCallbackConsumerState {
  started: boolean
  stopped: boolean
  ready: boolean
  fatal: boolean
  attempts: number
}

/**
 * The persistent `lark-cli event consume card.action.trigger --as bot`
 * consumer.
 *
 * Readiness is set only after the ready marker arrived on stderr. Every stdout
 * line is parsed as JSON and handed to the callback handler in arrival order
 * (the queue is serialized so two clicks cannot both claim one action). On exit
 * it reconnects with exponential backoff unless stopped or a fatal
 * "not subscribed / app has no published version" message was seen.
 */
export class NeedsHumanCardCallbackConsumer implements NeedsHumanCardCallbackConsumer {
  private readonly subprocess: CardCallbackSubprocessRuntime
  private readonly handler: NeedsHumanCardCallbackHandler
  private readonly command: string
  private readonly profile: string
  private readonly cwd: string
  private readonly env: NodeJS.ProcessEnv | undefined
  private readonly reconnectBaseMs: number
  private readonly reconnectMaxMs: number
  private readonly warn: (message: string, detail?: unknown) => void

  private started = false
  private stopped = false
  private ready = false
  private fatal = false
  private attempts = 0
  private handle: CardCallbackSubprocessHandle | undefined
  private attemptAbort: AbortController | undefined
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private queue: Promise<void> = Promise.resolve()

  /** @param deps - subprocess seam, handler and reconnect settings. */
  constructor(deps: NeedsHumanCardCallbackConsumerDeps) {
    this.subprocess = deps.subprocess
    this.handler = deps.handler
    this.command = typeof deps.command === 'string' && deps.command.trim() !== ''
      ? deps.command.trim()
      : 'lark-cli'
    this.profile = typeof deps.profile === 'string' ? deps.profile.trim() : ''
    this.cwd = deps.cwd ?? process.cwd()
    this.env = deps.env
    this.reconnectBaseMs = positiveMs(deps.reconnectBaseMs, DEFAULT_RECONNECT_BASE_MS)
    this.reconnectMaxMs = positiveMs(deps.reconnectMaxMs, DEFAULT_RECONNECT_MAX_MS)
    this.warn = deps.warn ?? (() => undefined)
  }

  /** Start the first consume attempt (idempotent). */
  start(): void {
    if (this.started || this.stopped) return
    this.started = true
    this.launch()
  }

  /** Stop the child and cancel any pending reconnect; never throws. */
  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.ready = false
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
    const handle = this.handle
    this.handle = undefined
    try {
      this.attemptAbort?.abort()
    } catch {
      // The provider also terminates when the abort listener runs.
    }
    this.attemptAbort = undefined
    try {
      handle?.stdin?.end()
    } catch {
      // Best effort: terminate() below still asks the provider to stop it.
    }
    try {
      handle?.terminate()
    } catch {
      // The child may already be gone.
    }
  }

  /** True only after the current child printed its ready marker. */
  isReady(): boolean {
    return this.ready
  }

  state(): NeedsHumanCardCallbackConsumerState {
    return {
      started: this.started,
      stopped: this.stopped,
      ready: this.ready,
      fatal: this.fatal,
      attempts: this.attempts,
    }
  }

  private commandArgs(): string[] {
    return [
      this.command,
      ...(this.profile === '' ? [] : ['--profile', this.profile]),
      'event',
      'consume',
      NEEDS_HUMAN_CARD_CALLBACK_EVENT_TYPE,
      '--as',
      'bot',
    ]
  }

  private launch(): void {
    if (this.stopped || this.fatal) return
    this.ready = false
    const abort = new AbortController()
    this.attemptAbort = abort
    let handle: CardCallbackSubprocessHandle
    try {
      handle = this.subprocess.spawn({
        argv: this.commandArgs(),
        cwd: this.cwd,
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
        graceMs: CONSUMER_TERMINATION_GRACE_MS,
        signal: abort.signal,
        ...(this.env === undefined ? {} : { env: this.env }),
      })
    } catch (error) {
      this.attemptEnded(`could not start lark-cli event consume: ${errorText(error)}`)
      return
    }
    this.handle = handle

    attachLineReader(handle.stderr, (line) => this.readStderrLine(line))
    attachLineReader(handle.stdout, (line) => this.readStdoutLine(line))
    handle.done.then(
      (outcome) => {
        const detail = outcome.exitCode === null
          ? `signal ${outcome.signal ?? 'unknown'}`
          : `exit code ${outcome.exitCode}`
        this.attemptEnded(`lark-cli event consume exited (${detail})`)
      },
      (error: unknown) => {
        this.attemptEnded(`lark-cli event consume failed: ${errorText(error)}`)
      },
    )
  }

  private readStderrLine(line: string): void {
    if (this.stopped) return
    if (line.includes(NEEDS_HUMAN_CARD_CONSUMER_READY_MARKER)) {
      this.ready = true
      this.attempts = 0
      return
    }
    if (isFatalCallbackError(line) && !this.fatal) {
      // The Feishu console either has not subscribed card.action.trigger or
      // has no published app version. Retrying cannot fix that; stop so the
      // sender takes the 04 Markdown fallback.
      this.fatal = true
      this.ready = false
      this.warn(
        `superagent-workbench: lark-cli event consume card.action.trigger is unavailable: ${line.trim()}. `
          + 'Needs-human notifications fall back to the Markdown text with 1/2/3 options.',
      )
      const handle = this.handle
      try {
        handle?.stdin?.end()
      } catch {
        // The provider's terminate() call below also stops the child.
      }
      try {
        handle?.terminate()
      } catch {
        // The child may already be gone.
      }
    }
  }

  private readStdoutLine(line: string): void {
    if (this.stopped) return
    let payload: unknown
    try {
      payload = JSON.parse(line) as unknown
    } catch {
      this.warn('superagent-workbench: ignored a non-JSON line from lark-cli event consume.')
      return
    }
    this.queue = this.queue.then(async () => {
      if (this.stopped) return
      try {
        await this.handler.handleEvent(payload)
      } catch (error) {
        this.warn(`superagent-workbench: the card callback handler threw: ${errorText(error)}`)
      }
    })
  }

  private attemptEnded(detail: string): void {
    const handle = this.handle
    this.handle = undefined
    this.ready = false
    this.attemptAbort = undefined
    if (this.stopped || this.fatal) return
    this.warn(
      `superagent-workbench: ${detail}; reconnecting the needs-human card callback consumer`
        + (this.attempts === 0 ? '.' : ` (attempt ${this.attempts + 1}).`),
    )
    void handle
    this.scheduleRetry()
  }

  private scheduleRetry(): void {
    if (this.stopped || this.fatal) return
    const exponent = Math.min(this.attempts, MAX_RECONNECT_EXPONENT)
    const delay = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * (2 ** exponent))
    this.attempts += 1
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      this.launch()
    }, delay)
    // A pending reconnect should never keep the Host process alive on its own.
    this.retryTimer.unref?.()
  }
}

/** Build the persistent card callback consumer. */
export function createNeedsHumanCardCallbackConsumer(
  deps: NeedsHumanCardCallbackConsumerDeps,
): NeedsHumanCardCallbackConsumer {
  return new NeedsHumanCardCallbackConsumer(deps)
}

/** A fatal Feishu console configuration error (retrying cannot fix it). */
function isFatalCallbackError(line: string): boolean {
  return /not subscribed/iu.test(line) || /app has no published version/iu.test(line)
}

/** Push complete lines of a Readable to `onLine`; tolerate partial chunks. */
function attachLineReader(stream: Readable | null | undefined, onLine: (line: string) => void): void {
  if (stream === null || stream === undefined) return
  let buffer = ''
  stream.setEncoding('utf8')
  stream.on('data', (chunk: string | Buffer) => {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    for (;;) {
      const index = buffer.indexOf('\n')
      if (index < 0) break
      const line = buffer.slice(0, index).replace(/\r$/u, '')
      buffer = buffer.slice(index + 1)
      if (line.trim() !== '') onLine(line)
    }
  })
  stream.on('end', () => {
    const line = buffer.replace(/\r$/u, '')
    buffer = ''
    if (line.trim() !== '') onLine(line)
  })
}

function positiveMs(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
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
