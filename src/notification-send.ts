/**
 * Rendering and sending of detected notification events.
 *
 * This is the second half of ticket 02: a detected event (`notification-events.ts`)
 * is rendered from a template that a human can read on its own — feature,
 * what happened, what a human must do (or that nothing is required), and one
 * entry hint — and then sent once per `(chat, workspace, feature, kind)` state
 * version through ticket 01's `needsSend`/`markSent` dedupe and a standalone
 * `NotifyTransport`.
 *
 * Ticket 03 adds {@link NotificationSender.sendMany}: the coalescing window
 * and the token bucket send several events as one message (or one digest), so
 * delivery has to check every contained version and record every version after
 * a single successful transport call. Rendering lives in
 * `notification-render.ts`; this module keeps the delivery mechanics and
 * re-exports the single-event template for existing imports.
 *
 * The sender never throws and never changes run or ticket state. A transport
 * failure logs one warning and leaves the version unsent, so a later attempt
 * (for example after lark-cli login is restored) can deliver it. Each send
 * carries a stable delivery idempotency key derived from the notification
 * dedupe key plus its state version, so the retry cannot duplicate a message
 * that lark-cli already accepted. The coalescing window and the per-chat token
 * bucket live in `src/notification-policy.ts`; quiet hours belong to ticket 05.
 * This module sends whatever the policy asks for.
 *
 * Every message is a fixed template from `notification-render.ts`: the send
 * path never calls a model. A `run.needs-human` template is Feishu Markdown
 * (heading / bold / list / inline code); the default lark-cli transport sends
 * the text unchanged as a `--markdown -` post. `progress-notify/11` removed the
 * ticket-04 model summary after confirming that the production send path never
 * invoked it.
 *
 * notification-readability/03: a completed delivery, a lifecycle interrupt
 * (`stopped` / `needs-decision` / `findings`) and an orchestrator failure are
 * button-less display Card 2.0 messages. They are attached whenever the event
 * qualifies, without waiting for the interactive-card callback consumer; only
 * an actionable `run.needs-human` card needs that consumer. A transport without
 * card support keeps sending the readable text, and a failed card send falls
 * back to the same readable text. Display cards never record `cardActions`.
 */

import { createHash } from 'node:crypto'
import type { HostLanguage } from './host-language.js'
import { writtenHumanRequest } from './notification-events.js'
import type { NotificationWrittenRequest, NotifyEvent } from './notification-events.js'
import {
  renderCoalescedNotification,
  renderDeliverySummaryNotification,
  renderDigestNotification,
  renderNotification,
} from './notification-render.js'
import {
  dedupeKey,
  findNotificationDecisionCards,
  isNotificationDecisionCardAnswered,
  notificationTargets,
  recordNotificationCardActions,
  recordNotificationDecisionCard,
} from './notification-store.js'
import type {
  NotificationCardActionRecord,
  NotificationDecisionCardRecord,
  NotificationDecisionCardOption,
  NotificationDecisionCardSnapshot,
  NotificationDeliveryTarget,
  NotificationKey,
  NotificationState,
  NotificationStore,
  NotifyEventKind,
} from './notification-store.js'
import type { NotifyOperations } from './notify-operations.js'
import type { NotifyTransport, NotifyTransportResult } from './notification-transport.js'
import {
  isDisplayOnlyCardEvent,
  NEEDS_HUMAN_CARD_ACTION_TTL_MS,
  rebuildHumanDecisionCard,
  renderDisplayOnlyCard,
  renderNeedsHumanCard,
  renderNeedsHumanCardGroup,
  renderSupersededHumanDecisionCard,
} from './notification-card.js'
import type {
  FeishuCardJson,
  LarkCliCardMessageUpdater,
  RenderedNeedsHumanCard,
} from './notification-card.js'

export {
  renderCoalescedNotification,
  renderDeliverySummaryNotification,
  renderDigestNotification,
  renderNotification,
} from './notification-render.js'

/**
 * Host service name under which the plugin provides this sender
 * (`ctx.get('superagentNotify')`). Tickets 03–05 publish through this one
 * instance instead of building their own transports.
 */
export const NOTIFY_SENDER_SERVICE_NAME = 'superagentNotify'

/** One conversation an event is delivered to. */
export interface NotificationTarget {
  chatId: string
  threadId?: string
}

/** Outcome of one send attempt to one conversation. */
export interface NotificationSendResult {
  chatId: string
  threadId?: string
  eventKind: NotifyEventKind
  stateVersion: string
  /** `sent` after a delivered transport call, `suppressed` by dedupe/no subscription, `failed` otherwise. */
  outcome: 'sent' | 'suppressed' | 'failed'
  /** Stable reason for a suppressed or failed attempt. */
  reason?: string
  /** Transport failure code, when the transport reported one. */
  code?: string
}

/**
 * Which template {@link NotificationSender.sendMany} should use.
 *
 * `delivery-summary` is the one plain-text delivery summary for several
 * deliveries that waited together for quiet hours to end
 * (notification-experience/04); it accepts `run.completed` events only.
 */
export type NotificationBatchMode = 'coalesced' | 'digest' | 'delivery-summary'

/** Outcome of delivering several events as one message to one conversation. */
export interface NotificationBatchSendResult {
  chatId: string
  threadId?: string
  /** Event kinds the caller asked to deliver. */
  eventKinds: NotifyEventKind[]
  /** State versions the caller asked to deliver. */
  stateVersions: string[]
  /** `sent` after one delivered transport call, `suppressed` when none needed, `failed` otherwise. */
  outcome: 'sent' | 'suppressed' | 'failed'
  /** Stable reason for a suppressed or failed attempt. */
  reason?: string
  /** Transport failure code, when the transport reported one. */
  code?: string
}

/** Outcome of publishing one event to every subscribed conversation. */
export interface NotifyPublishResult {
  event: NotifyEvent
  results: NotificationSendResult[]
}

/** What the Host needs from a sender. */
export interface NotificationSender {
  /** Deliver one event to one conversation (dedupe applies). Never throws. */
  send(event: NotifyEvent, target: NotificationTarget): Promise<NotificationSendResult>
  /**
   * Deliver several events as one message to one conversation.
   *
   * Every event's state version is checked before the single transport call and
   * recorded only after it succeeds, so a coalesced message is one send and a
   * retry can still deliver the events a failed attempt did not record.
   * @param events - events covered by the message (at least one).
   * @param target - conversation to deliver to.
   * @param options - `coalesced` for a window, `digest` for rate-limited overflow,
   *   `delivery-summary` for several deliveries held by quiet hours.
   */
  sendMany(
    events: readonly NotifyEvent[],
    target: NotificationTarget,
    options?: { mode?: NotificationBatchMode },
  ): Promise<NotificationBatchSendResult>
  /** Deliver one event to every subscribed conversation of its feature. Never throws. */
  publish(event: NotifyEvent): Promise<NotifyPublishResult>
}

/** Warning sink; defaults to a no-op. */
export type NotificationWarn = (message: string, detail?: unknown) => void

/**
 * Readiness of the Host's interactive-card callback consumer
 * (needs-human-notifications/06).
 *
 * `isReady()` is true only after `lark-cli event consume card.action.trigger
 * --as bot` printed its ready marker on stderr. Absent means card callbacks are
 * not enabled: an actionable needs-human notification keeps the 04 Markdown
 * text path without a warning. Button-less display cards do not depend on this
 * readiness at all.
 */
export interface NotificationCardReadiness {
  isReady(): boolean
}

/** Dependencies of the sender. */
export interface NotificationSenderDeps {
  /** Durable dedupe memory (ticket 01) so `publish` can find subscribers. */
  store: NotificationStore
  /** Ticket 01's `needsSend` / `markSent` policy surface. */
  operations: Pick<NotifyOperations, 'needsSend' | 'markSent'>
  /** The transport; the sender depends only on this interface. */
  transport: NotifyTransport
  /** Host output language for the rendered template. */
  language: HostLanguage
  /** Readable warning sink (the Host logger). */
  warn?: NotificationWarn
  /** Interactive-card callback readiness; absent = cards are not enabled. */
  cards?: NotificationCardReadiness
  /** Clock for card-action expiry metadata; defaults to `Date.now`. */
  now?: () => number
  /**
   * Optional by-message-id card update capability
   * (notification-experience/15), normally the existing lark-cli
   * `createLarkCliCardMessageUpdater` wired at the composition root.
   *
   * When present, delivering a written decision's new card after a
   * substantive change invalidates the previous unanswered card in place via
   * its persisted message id; a new version that only changes supporting prose
   * refreshes that same unanswered card in place instead of sending a new one
   * (notification-experience/16). When absent, the old send path keeps working
   * unchanged: no card is updated and no warning is logged.
   */
  updateCard?: LarkCliCardMessageUpdater
}

/**
 * Build the Host-owned notification sender.
 * @param deps - dedupe policy, subscribers, transport, language and warning sink.
 * @returns the sender.
 */
export function createNotificationSender(deps: NotificationSenderDeps): NotificationSender {
  const warn = deps.warn ?? (() => undefined)
  const nowMs = (): number => (deps.now ?? Date.now)()

  const cardsReady = (): boolean => {
    if (deps.cards === undefined) return false
    try {
      return deps.cards.isReady()
    } catch {
      return false
    }
  }

  /** What the text-only fallback of one event is, for the warning wording. */
  const textFallbackShape = (event: NotifyEvent): string => (writtenHumanRequest(event) === undefined
    ? 'the Markdown text with 1/2/3 options'
    : 'the four written lines')

  /**
   * Whether the text fallback of a failed card send can differ from the card
   * failure at all. A refused / invalid message would fail identically on the
   * text path, so those two codes are not retried.
   */
  const textFallbackMakesSense = (receipt: NotifyTransportResult): boolean => receipt.code !== 'chat-not-allowed'
    && receipt.code !== 'invalid-message'

  /** Persist the actionId -> feature / stateVersion / chatId / semantics map after a card delivery. */
  const rememberCard = async (card: RenderedNeedsHumanCard, label: string): Promise<void> => {
    const stamp = nowMs()
    const records: NotificationCardActionRecord[] = card.actions.map(action => ({
      ...action,
      createdAt: new Date(stamp).toISOString(),
      expiresAt: new Date(stamp + NEEDS_HUMAN_CARD_ACTION_TTL_MS).toISOString(),
    }))
    try {
      await deps.store.run((state) => {
        recordNotificationCardActions(state, records)
      })
    } catch (error) {
      // The card is out; without its mapping its buttons are ignored. This is
      // a warning, not a reason to resend or to fail the whole notification.
      warn(
        `superagent-workbench: ${label} was delivered but recording its interactive-card button actions failed: `
          + `${errorText(error)}. Clicks on its buttons will be ignored.`,
      )
    }
  }

  /**
   * Persist the message id and sent-version snapshot of one delivered written
   * decision main card (notification-experience/14).
   *
   * Only a card the transport confirmed with a non-empty provider message id
   * is recorded: a text fallback, a failed send, or a receipt without an id
   * leaves no decision-card state and never fabricates an id. This is purely
   * bookkeeping after delivery; it changes neither the card content nor the
   * send result, and a failure only warns.
   */
  const rememberDecisionCard = async (
    card: RenderedNeedsHumanCard,
    target: NotificationTarget,
    receipt: NotifyTransportResult,
    snapshot: NotificationDecisionCardSnapshot,
    label: string,
  ): Promise<void> => {
    const rawMessageId = typeof receipt.messageId === 'string' ? receipt.messageId.trim() : ''
    if (rawMessageId === '') return
    const mainAction = card.actions.find(action => action.itemKind === 'human-decision')
    if (mainAction === undefined) return
    try {
      await deps.store.run((state) => {
        recordNotificationDecisionCard(state, {
          messageId: rawMessageId,
          actionId: mainAction.actionId,
          sentAt: new Date(nowMs()).toISOString(),
          snapshot,
        })
      })
    } catch (error) {
      // The card is out; without its snapshot a later version cannot update it
      // in place. This is a warning, not a reason to resend or fail delivery.
      warn(
        `superagent-workbench: ${label} was delivered but recording its sent decision-card state failed: `
          + `${errorText(error)}. Later updates to this card will be skipped.`,
      )
    }
  }

  /**
   * Find the previous delivered card of one written decision and target that a
   * new version may supersede (notification-experience/15).
   *
   * Only an unanswered card is eligible: whether it was answered is read from
   * the existing `consumed` fact on its card action, never duplicated here. A
   * card without recorded state (or without a usable message id, which is
   * never persisted) is simply not found, so old history messages are never
   * touched or batch-rewritten. The match is exact on the target thread so a
   * card sent to another conversation or topic is never invalidated.
   */
  const findSupersededDecisionCard = async (
    event: NotifyEvent,
    written: NotificationWrittenRequest,
    snapshot: NotificationDecisionCardSnapshot,
    label: string,
  ): Promise<NotificationDecisionCardRecord | undefined> => {
    let state: NotificationState
    try {
      state = await deps.store.read()
    } catch (error) {
      warn(
        `superagent-workbench: ${label} was delivered but reading its previous decision-card state failed: `
          + `${errorText(error)}. The previous card was not invalidated.`,
      )
      return undefined
    }
    const previous = findNotificationDecisionCards(state, {
      decisionId: written.id,
      workspace: event.workspace,
      feature: event.feature,
      chatId: snapshot.chatId,
      ...(snapshot.threadId === undefined ? {} : { threadId: snapshot.threadId }),
    })
      .filter(record => record.snapshot.threadId === snapshot.threadId)
      .at(-1)
    if (previous === undefined) return undefined
    if (isNotificationDecisionCardAnswered(state, previous)) return undefined
    if (classifyDecisionCardChange(previous.snapshot, snapshot) !== 'substantive') return undefined
    return previous
  }

  /**
   * Update the superseded older card in place to its button-less terminal
   * state (notification-experience/15).
   *
   * Called only after the new card was delivered. The old message is patched
   * by its persisted message id through the optional by-id updater: nothing
   * is recalled, no replacement message is sent, no send result or dedupe
   * state changes, and a failed or throwing update only logs one warning.
   */
  const invalidateSupersededDecisionCard = async (
    previous: NotificationDecisionCardRecord,
    label: string,
  ): Promise<void> => {
    const updateCard = deps.updateCard
    if (updateCard === undefined) return
    let card: FeishuCardJson
    try {
      // Only a genuine readable name is echoed; a blank value or the feature
      // slug is never rendered on the invalidated card.
      const requirementName = requirementNameOf(previous.snapshot)
      card = renderSupersededHumanDecisionCard({
        title: previous.snapshot.title,
        ...(requirementName === undefined ? {} : { requirementName }),
        language: deps.language,
      })
    } catch (error) {
      warn(
        `superagent-workbench: ${label} was delivered but rendering the invalidated form of the previous `
          + `decision card ${previous.messageId} failed: ${errorText(error)}. The previous card was not updated.`,
      )
      return
    }
    let result: Awaited<ReturnType<LarkCliCardMessageUpdater>>
    try {
      result = await updateCard({
        messageId: previous.messageId,
        card,
        chatId: previous.snapshot.chatId,
      })
    } catch (error) {
      warn(
        `superagent-workbench: ${label} was delivered but invalidating the previous decision card `
          + `${previous.messageId} failed: ${errorText(error)}. The old card may still show its old buttons; `
          + 'the new card is not re-sent.',
      )
      return
    }
    const outcome = result as { updated?: unknown; code?: unknown; detail?: unknown } | undefined
    if (outcome === undefined || outcome === null || outcome.updated !== true) {
      const code = typeof outcome?.code === 'string' ? outcome.code : 'unknown'
      const detail = typeof outcome?.detail === 'string' ? outcome.detail : 'no detail'
      warn(
        `superagent-workbench: ${label} was delivered but invalidating the previous decision card `
          + `${previous.messageId} failed (${code}): ${detail}. The old card may still show its old buttons; `
          + 'the new card is not re-sent.',
      )
    }
  }

  /**
   * Find the previous delivered card of one written decision and target that
   * a clarification-only new version may refresh in place
   * (notification-experience/16).
   *
   * Only an unanswered card with recorded state is eligible, read from the
   * same `consumed` fact and exact decision/target match as invalidation. A
   * substantive change is left to the existing new-card path (ticket 15), an
   * identical snapshot keeps the existing new-version behaviour, and missing
   * state, a missing message id or an answered old card keeps that path too.
   */
  const findRefreshableDecisionCard = async (
    event: NotifyEvent,
    written: NotificationWrittenRequest,
    snapshot: NotificationDecisionCardSnapshot,
  ): Promise<NotificationDecisionCardRecord | undefined> => {
    let state: NotificationState
    try {
      state = await deps.store.read()
    } catch (error) {
      warn(
        `superagent-workbench: reading the previous decision-card state before sending the ${event.kind} `
          + `notification for feature ${event.feature} failed: ${errorText(error)}. `
          + 'The new version is sent as a new card instead.',
      )
      return undefined
    }
    const previous = findNotificationDecisionCards(state, {
      decisionId: written.id,
      workspace: event.workspace,
      feature: event.feature,
      chatId: snapshot.chatId,
      ...(snapshot.threadId === undefined ? {} : { threadId: snapshot.threadId }),
    })
      .filter(record => record.snapshot.threadId === snapshot.threadId)
      .at(-1)
    if (previous === undefined) return undefined
    if (isNotificationDecisionCardAnswered(state, previous)) return undefined
    if (classifyDecisionCardChange(previous.snapshot, snapshot) !== 'clarification') return undefined
    return previous
  }

  /**
   * Refresh an unanswered written-decision card in place when the only change
   * is supporting prose (notification-experience/16).
   *
   * Nothing is sent through the transport and no second card is produced: the
   * original message id is patched with the rebuilt active card, keeping the
   * same actionId, option buttons and clickable answer path. Only after the
   * provider confirmed the update are the action mapping (same actionId, new
   * request version / prose) and the sent-version snapshot moved to the content
   * the card now shows, and only then is the new state version recorded as
   * sent. A rebuild or update failure only warns: no new card is sent, the old
   * message is not recalled, its state stays as it was and the version remains
   * unsent so a later attempt can refresh the same card.
   */
  const refreshDecisionCardInPlace = async (
    event: NotifyEvent,
    written: NotificationWrittenRequest,
    snapshot: NotificationDecisionCardSnapshot,
    previous: NotificationDecisionCardRecord,
    base: Omit<NotificationSendResult, 'outcome'>,
    key: NotificationKey,
  ): Promise<NotificationSendResult> => {
    const updateCard = deps.updateCard
    if (updateCard === undefined) {
      return { ...base, outcome: 'failed', reason: 'the Host has no card update capability for a clarification refresh' }
    }
    const label = `the ${event.kind} interactive card for feature ${event.feature}`
    let rebuilt: RenderedNeedsHumanCard
    try {
      rebuilt = rebuildHumanDecisionCard({
        workspace: event.workspace,
        feature: event.feature,
        stateVersion: event.stateVersion,
        decision: written,
        ...(event.displayTitle === undefined ? {} : { requirementName: event.displayTitle }),
        ...(event.itemKey === undefined ? {} : { itemKey: event.itemKey }),
        actionId: previous.actionId,
      }, deps.language, snapshot.chatId, snapshot.threadId)
    } catch (error) {
      warn(
        `superagent-workbench: rebuilding decision card ${previous.messageId} in place with the clarified version failed: `
          + `${errorText(error)}. No new card was sent and the old message was not recalled.`,
      )
      return {
        ...base,
        outcome: 'failed',
        reason: `the clarified decision card could not be rebuilt: ${errorText(error)}`,
      }
    }
    let result: Awaited<ReturnType<LarkCliCardMessageUpdater>>
    try {
      result = await updateCard({
        messageId: previous.messageId,
        card: rebuilt.card,
        chatId: previous.snapshot.chatId,
      })
    } catch (error) {
      warn(
        `superagent-workbench: updating decision card ${previous.messageId} in place with the clarified version failed: `
          + `${errorText(error)}. No new card was sent and the old message was not recalled.`,
      )
      return {
        ...base,
        outcome: 'failed',
        reason: `updating the decision card in place failed: ${errorText(error)}`,
      }
    }
    const outcome = result as { updated?: unknown; code?: unknown; detail?: unknown } | undefined
    if (outcome === undefined || outcome === null || outcome.updated !== true) {
      const code = typeof outcome?.code === 'string' ? outcome.code : 'unknown'
      const detail = typeof outcome?.detail === 'string' ? outcome.detail : 'no detail'
      warn(
        `superagent-workbench: updating decision card ${previous.messageId} in place with the clarified version `
          + `failed (${code}): ${detail}. No new card was sent and the old message was not recalled.`,
      )
      return {
        ...base,
        outcome: 'failed',
        reason: `updating the decision card in place failed (${code}): ${detail}`,
        ...(typeof outcome?.code === 'string' ? { code: outcome.code } : {}),
      }
    }
    // The original message now shows the clarified version. Refresh its action
    // mapping under the same actionId so its buttons stay clickable against the
    // new request version, then move the sent-version snapshot to the actual
    // card content. Both are bookkeeping after a confirmed update: a failure
    // only warns and never triggers a resend, recall or new card.
    await rememberCard(rebuilt, label)
    try {
      await deps.store.run((state) => {
        recordNotificationDecisionCard(state, {
          messageId: previous.messageId,
          actionId: previous.actionId,
          sentAt: new Date(nowMs()).toISOString(),
          snapshot,
        })
      })
    } catch (error) {
      warn(
        `superagent-workbench: decision card ${previous.messageId} was updated in place but recording its refreshed `
          + `sent-version snapshot failed: ${errorText(error)}. Later versions may compare against the previous snapshot.`,
      )
    }
    try {
      await deps.operations.markSent(key, event.stateVersion)
    } catch (error) {
      warn(
        `superagent-workbench: the ${event.kind} notification for feature ${event.feature} was refreshed but `
          + `recording its state version failed: ${errorText(error)}. The same version may be refreshed again.`,
      )
    }
    return { ...base, outcome: 'sent' }
  }

  const deliver: (
    event: NotifyEvent,
    target: NotificationTarget,
  ) => Promise<NotificationSendResult> = async (event, target) => {
    if (target === undefined || target === null
      || typeof target.chatId !== 'string' || target.chatId.trim() === '') {
      return {
        chatId: target?.chatId ?? '',
        eventKind: event.kind,
        stateVersion: event.stateVersion,
        outcome: 'failed',
        reason: 'a notification send requires a non-empty chatId',
      }
    }
    const key = eventKey(event, target)
    const stateVersion = event.stateVersion
    const base: Omit<NotificationSendResult, 'outcome'> = {
      chatId: target?.chatId,
      ...(target?.threadId === undefined ? {} : { threadId: target.threadId }),
      eventKind: event.kind,
      stateVersion,
    }
    let needed: boolean
    try {
      needed = await deps.operations.needsSend(key, stateVersion)
    } catch (error) {
      const reason = `the notification dedupe check failed: ${errorText(error)}`
      warn(`superagent-workbench: the ${event.kind} notification for feature ${event.feature} was not sent: ${reason}.`)
      return { ...base, outcome: 'failed', reason }
    }
    if (!needed) {
      return {
        ...base,
        outcome: 'suppressed',
        reason: 'not subscribed, conversation not sendable, or this state version was already sent',
      }
    }

    // A newer version of the same written decision is compared with the
    // previous delivered card before anything is sent. When only supporting
    // prose changed and that card is still unanswered, it is refreshed in
    // place by its persisted message id: no transport message is sent and no
    // new card is produced. Without recorded state / a message id, an
    // answered old card, no update capability or any substantive change, the
    // existing new-version path below runs unchanged.
    const label = `the ${event.kind} interactive card for feature ${event.feature}`
    const written = writtenHumanRequest(event)
    const snapshot = written === undefined ? undefined : decisionCardSnapshot(event, written, target)
    if (written !== undefined && snapshot !== undefined && deps.updateCard !== undefined) {
      const refreshable = await findRefreshableDecisionCard(event, written, snapshot)
      if (refreshable !== undefined) {
        return await refreshDecisionCardInPlace(event, written, snapshot, refreshable, base, key)
      }
    }

    let text: string
    try {
      text = renderNotification(event, deps.language)
    } catch (error) {
      const reason = `the notification template could not be rendered: ${errorText(error)}`
      warn(`superagent-workbench: the ${event.kind} notification for feature ${event.feature} was not sent: ${reason}.`)
      return { ...base, outcome: 'failed', reason }
    }
    // `card` is the payload handed to the transport; `actionable` is only set
    // for a needs-human card whose buttons must be recorded after delivery.
    // A display-only card is button-less: it is attached without any callback
    // consumer and never produces an action record.
    let card: FeishuCardJson | undefined
    let actionable: RenderedNeedsHumanCard | undefined
    if (event.kind === 'run.needs-human' && deps.cards !== undefined) {
      if (cardsReady()) {
        try {
          const rendered = renderNeedsHumanCard(event, deps.language, key.chatId, key.threadId)
          if (rendered.actions.length > 0) {
            actionable = rendered
            card = rendered.card
          }
        } catch (error) {
          warn(
            `superagent-workbench: the interactive card for the ${event.kind} notification of feature ${event.feature} `
              + `could not be rendered, falling back to Markdown: ${errorText(error)}.`,
          )
        }
      } else {
        warn(
          `superagent-workbench: the interactive card callback consumer is not ready, so the ${event.kind} notification `
            + `for feature ${event.feature} falls back to ${textFallbackShape(event)}.`,
        )
      }
    } else if (isDisplayOnlyCardEvent(event)) {
      try {
        card = renderDisplayOnlyCard(event, deps.language)
      } catch (error) {
        warn(
          `superagent-workbench: the display card for the ${event.kind} notification of feature ${event.feature} `
            + `could not be rendered, falling back to readable text: ${errorText(error)}.`,
        )
      }
    }
    let receipt: NotifyTransportResult
    try {
      receipt = await deps.transport.send({
        chatId: key.chatId,
        ...(key.threadId === undefined ? {} : { threadId: key.threadId }),
        text,
        ...(card === undefined ? {} : { card }),
        idempotencyKey: notificationIdempotencyKey(event, target),
      })
    } catch (error) {
      const reason = `the notification transport threw: ${errorText(error)}`
      warn(
        `superagent-workbench: the ${event.kind} notification for feature ${event.feature} to chat ${key.chatId} failed: ${reason}.`,
      )
      return { ...base, outcome: 'failed', reason }
    }
    if (!receipt.delivered && card !== undefined && textFallbackMakesSense(receipt)) {
      // A card that could not be delivered must never leave a message whose
      // buttons cannot be clicked: send the same four written lines as text.
      // A button-less display card falls back to its readable text for the
      // same reason the card channel is unavailable.
      warn(actionable !== undefined
        ? `superagent-workbench: the interactive card for the ${event.kind} notification of feature `
          + `${event.feature} could not be delivered (${receipt.code ?? 'unknown'}): `
          + `${receipt.detail ?? 'no detail'}. Sending the four written lines as text instead.`
        : `superagent-workbench: the display card for the ${event.kind} notification of feature `
          + `${event.feature} could not be delivered (${receipt.code ?? 'unknown'}): `
          + `${receipt.detail ?? 'no detail'}. Sending the readable text instead.`)
      try {
        receipt = await deps.transport.send({
          chatId: key.chatId,
          ...(key.threadId === undefined ? {} : { threadId: key.threadId }),
          text,
          idempotencyKey: `${notificationIdempotencyKey(event, target)}:text`,
        })
      } catch (error) {
        const reason = `the notification transport threw: ${errorText(error)}`
        warn(
          `superagent-workbench: the ${event.kind} notification for feature ${event.feature} to chat ${key.chatId} failed: ${reason}.`,
        )
        return { ...base, outcome: 'failed', reason }
      }
      if (receipt.delivered) {
        card = undefined
        actionable = undefined
      }
    }
    if (!receipt.delivered) {
      const reason = receipt.detail ?? receipt.code ?? 'the notification transport did not deliver the message'
      warn(
        `superagent-workbench: the ${event.kind} notification for feature ${event.feature} to chat ${key.chatId} `
          + `was not delivered (${receipt.code ?? 'unknown'}): ${reason}.`,
        { chatId: key.chatId, eventKind: event.kind, code: receipt.code },
      )
      return { ...base, outcome: 'failed', reason, ...(receipt.code === undefined ? {} : { code: receipt.code }) }
    }

    // The new version is out. Only now may the previous unanswered card of a
    // substantively changed decision be invalidated by its own message id; the
    // previous card is looked up before this delivery's own record is written
    // so the new card can never be mistaken for the old one.
    let superseded: NotificationDecisionCardRecord | undefined
    if (written !== undefined && snapshot !== undefined) {
      superseded = await findSupersededDecisionCard(event, written, snapshot, label)
    }
    if (actionable !== undefined) {
      await rememberCard(actionable, label)
      if (snapshot !== undefined) {
        await rememberDecisionCard(actionable, target, receipt, snapshot, label)
      }
    }
    if (superseded !== undefined) {
      await invalidateSupersededDecisionCard(superseded, label)
    }
    try {
      await deps.operations.markSent(key, stateVersion)
    } catch (error) {
      // The message is out; a failed bookkeeping write may cause one repeat
      // later, which is less harmful than claiming it was never sent.
      warn(
        `superagent-workbench: the ${event.kind} notification for feature ${event.feature} was delivered but `
          + `recording its state version failed: ${errorText(error)}. The same version may be sent again.`,
      )
    }
    return { ...base, outcome: 'sent' }
  };

  const sendMany: NotificationSender['sendMany'] = async (events, target, options = {}) => {
    const unique = uniqueEvents(events)
    const base: Omit<NotificationBatchSendResult, 'outcome'> = {
      chatId: target?.chatId ?? '',
      ...(target?.threadId === undefined ? {} : { threadId: target.threadId }),
      eventKinds: unique.map(event => event.kind),
      stateVersions: unique.map(event => event.stateVersion),
    }
    if (target === undefined || target === null
      || typeof target.chatId !== 'string' || target.chatId.trim() === '') {
      return { ...base, outcome: 'failed', reason: 'a notification send requires a non-empty chatId' }
    }
    if (unique.length === 0) {
      return { ...base, outcome: 'failed', reason: 'a grouped notification requires at least one event' }
    }
    const feature = unique[0].feature
    const needed: NotifyEvent[] = []
    for (const event of unique) {
      let neededForEvent: boolean
      try {
        neededForEvent = await deps.operations.needsSend(eventKey(event, target), event.stateVersion)
      } catch (error) {
        const reason = `the notification dedupe check failed: ${errorText(error)}`
        warn(`superagent-workbench: the ${event.kind} notification for feature ${event.feature} was not sent: ${reason}.`)
        return { ...base, outcome: 'failed', reason }
      }
      if (neededForEvent) needed.push(event)
    }
    if (needed.length === 0) {
      return {
        ...base,
        outcome: 'suppressed',
        reason: 'not subscribed, conversation not sendable, or every state version was already sent',
      }
    }

    let text: string
    try {
      text = options.mode === 'digest'
        ? renderDigestNotification(needed, deps.language)
        : (options.mode === 'delivery-summary'
          ? renderDeliverySummaryNotification(needed, deps.language)
          : (needed.length === 1
            ? renderNotification(needed[0], deps.language)
            : renderCoalescedNotification(needed, deps.language)))
    } catch (error) {
      const reason = `the notification template could not be rendered: ${errorText(error)}`
      warn(`superagent-workbench: the ${needed[0].kind} notification for feature ${feature} was not sent: ${reason}.`)
      return { ...base, outcome: 'failed', reason }
    }
    // As in `deliver`, `card` is the transport payload and `actionable` only
    // marks a needs-human card whose buttons have to be recorded after send.
    let card: FeishuCardJson | undefined
    let actionable: RenderedNeedsHumanCard | undefined
    const hasNeedsHuman = needed.some(event => event.kind === 'run.needs-human')
    if (hasNeedsHuman && deps.cards !== undefined) {
      if (needed.every(event => event.kind === 'run.needs-human')) {
        if (cardsReady()) {
          try {
            const rendered = renderNeedsHumanCardGroup(needed, deps.language, target.chatId, target.threadId)
            if (rendered !== undefined && rendered.actions.length > 0) {
              actionable = rendered
              card = rendered.card
            }
          } catch (error) {
            warn(
              `superagent-workbench: the interactive card for the ${needed.length} notification(s) of feature ${feature} `
                + `could not be rendered, falling back to Markdown: ${errorText(error)}.`,
            )
          }
        } else {
          warn(
            `superagent-workbench: the interactive card callback consumer is not ready, so the ${needed.length} `
              + `notification(s) for feature ${feature} fall back to `
              + `${needed.some(event => writtenHumanRequest(event) !== undefined) ? 'the four written lines' : 'the Markdown text with 1/2/3 options'}.`,
          )
        }
      }
    } else if (!hasNeedsHuman && options.mode !== 'digest' && needed.length === 1
      && isDisplayOnlyCardEvent(needed[0])) {
      // A single informational event that left the pending buffer as its own
      // message (for example a delivery sent by the quiet-hours morning tick)
      // is still a display card. A digest or a genuinely merged group stays a
      // `post` text message.
      try {
        card = renderDisplayOnlyCard(needed[0], deps.language)
      } catch (error) {
        warn(
          `superagent-workbench: the display card for the ${needed[0].kind} notification of feature ${feature} `
            + `could not be rendered, falling back to readable text: ${errorText(error)}.`,
        )
      }
    }
    let receipt: NotifyTransportResult
    try {
      receipt = await deps.transport.send({
        chatId: target.chatId,
        ...(target.threadId === undefined ? {} : { threadId: target.threadId }),
        text,
        ...(card === undefined ? {} : { card }),
        idempotencyKey: notificationBatchIdempotencyKey(needed, target),
      })
    } catch (error) {
      const reason = `the notification transport threw: ${errorText(error)}`
      warn(
        `superagent-workbench: the ${needed.length} notification(s) for feature ${feature} to chat ${target.chatId} `
          + `failed: ${reason}.`,
      )
      return { ...base, outcome: 'failed', reason }
    }
    if (!receipt.delivered && card !== undefined && textFallbackMakesSense(receipt)) {
      warn(actionable !== undefined
        ? `superagent-workbench: the interactive card for the ${needed.length} notification(s) of feature ${feature} `
          + `could not be delivered (${receipt.code ?? 'unknown'}): ${receipt.detail ?? 'no detail'}. `
          + 'Sending the grouped text instead.'
        : `superagent-workbench: the display card for the ${needed[0].kind} notification of feature ${feature} `
          + `could not be delivered (${receipt.code ?? 'unknown'}): ${receipt.detail ?? 'no detail'}. `
          + 'Sending the readable text instead.')
      try {
        receipt = await deps.transport.send({
          chatId: target.chatId,
          ...(target.threadId === undefined ? {} : { threadId: target.threadId }),
          text,
          idempotencyKey: `${notificationBatchIdempotencyKey(needed, target)}:text`,
        })
      } catch (error) {
        const reason = `the notification transport threw: ${errorText(error)}`
        warn(
          `superagent-workbench: the ${needed.length} notification(s) for feature ${feature} to chat ${target.chatId} `
            + `failed: ${reason}.`,
        )
        return { ...base, outcome: 'failed', reason }
      }
      if (receipt.delivered) {
        card = undefined
        actionable = undefined
      }
    }
    if (!receipt.delivered) {
      const reason = receipt.detail ?? receipt.code ?? 'the notification transport did not deliver the message'
      warn(
        `superagent-workbench: the ${needed.length} notification(s) for feature ${feature} to chat ${target.chatId} `
          + `were not delivered (${receipt.code ?? 'unknown'}): ${reason}.`,
        { chatId: target.chatId, eventKinds: base.eventKinds, code: receipt.code },
      )
      return { ...base, outcome: 'failed', reason, ...(receipt.code === undefined ? {} : { code: receipt.code }) }
    }

    if (actionable !== undefined) {
      await rememberCard(actionable, `the ${needed.length} notification(s) interactive card for feature ${feature}`)
    }
    for (const event of needed) {
      try {
        await deps.operations.markSent(eventKey(event, target), event.stateVersion)
      } catch (error) {
        // One message is out; a failed bookkeeping write may repeat one event
        // later, which is less harmful than claiming it was never sent.
        warn(
          `superagent-workbench: the ${event.kind} notification for feature ${event.feature} was delivered but `
            + `recording its state version failed: ${errorText(error)}. The same version may be sent again.`,
        )
      }
    }
    return { ...base, outcome: 'sent' }
  };

  return {
    async send(event, target) {
      return await deliver(event, target)
    },
    sendMany,
    async publish(event) {
      let state: NotificationState
      try {
        state = await deps.store.read()
      } catch (error) {
        warn(
          `superagent-workbench: reading notification subscriptions for feature ${event.feature} failed, so the `
            + `${event.kind} notification was not sent: ${errorText(error)}.`,
        )
        return { event, results: [] }
      }
      const results: NotificationSendResult[] = []
      for (const subscription of subscribedTargets(state, event)) {
        results.push(await deliver(event, {
          chatId: subscription.chatId,
          ...(subscription.threadId === undefined ? {} : { threadId: subscription.threadId }),
        }))
      }
      return { event, results }
    },
  }
}

/**
 * Find the effective delivery conversations of one event, one per chat.
 *
 * The old "a subscription record exists = on" judgement is gone: a target is
 * returned only when the workspace-level master switch (default off) AND the
 * per-feature switch (default on) are both on. The effective targets are the
 * feature's recorded subscription targets plus the Workspace switch's
 * resolved controller-p2p target, so a default-on feature without a
 * subscription record notifies as soon as the workspace switch is on.
 *
 * Ticket 01's dedupe identity is `(chat, workspace, feature, kind)` and
 * deliberately omits the thread, so several threads subscribed in one chat are
 * still one recipient: only the first target for a chat is used and the dedupe
 * then suppresses the rest. Ticket 03's policy uses the same helper, so the
 * coalescing window and the token bucket see exactly the recipients the
 * single-event sender would.
 * @param state - loaded notification state.
 * @param event - the event to address.
 * @returns the distinct delivery targets (empty when the switches are off).
 */
export function subscribedTargets(
  state: NotificationState,
  event: NotifyEvent,
): NotificationDeliveryTarget[] {
  return notificationTargets(state, event.workspace, event.feature)
}

/** Drop duplicate `(kind, stateVersion)` pairs; one message never names one event twice. */
function uniqueEvents(events: readonly NotifyEvent[]): NotifyEvent[] {
  const seen = new Set<string>()
  const unique: NotifyEvent[] = []
  for (const event of events) {
    const key = [event.workspace, event.feature, event.kind, event.stateVersion].join('\u0000')
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(event)
  }
  return unique
}

export function eventKey(event: NotifyEvent, target: NotificationTarget): NotificationKey {
  return {
    chatId: target.chatId,
    ...(target.threadId === undefined ? {} : { threadId: target.threadId }),
    workspace: event.workspace,
    feature: event.feature,
    eventKind: event.kind,
    // One escalated human decision request is its own dedupe slot; every other
    // event omits it and keeps the spec's four-tuple key.
    ...(event.itemKey === undefined ? {} : { itemKey: event.itemKey }),
  }
}

/**
 * Derive the stable delivery idempotency key of one notification version.
 *
 * The material is the notification dedupe key (chat, workspace, feature,
 * eventKind) plus the event's `stateVersion`, so an unchanged version retried
 * after a transport failure gets the same key while a new state version gets
 * a new one. The key is always 50 characters or fewer for lark-cli.
 * @param event - the rendered event.
 * @param target - its delivery conversation.
 * @returns a stable key of at most 50 characters.
 */
export function notificationIdempotencyKey(event: NotifyEvent, target: NotificationTarget): string {
  return notificationDeliveryKey([`${dedupeKey(eventKey(event, target))}\u0000${event.stateVersion}`])
}

/**
 * Derive one stable idempotency key for a coalesced / digest message.
 *
 * The material covers every event version the single transport call carries
 * (sorted, so the order of the events does not change the key). A batch of one
 * event gets the same key as {@link notificationIdempotencyKey}.
 * @param events - events covered by the grouped message.
 * @param target - its delivery conversation.
 * @returns a stable key of at most 50 characters.
 */
export function notificationBatchIdempotencyKey(
  events: readonly NotifyEvent[],
  target: NotificationTarget,
): string {
  const parts = events
    .map(event => `${dedupeKey(eventKey(event, target))}\u0000${event.stateVersion}`)
    .sort()
  return notificationDeliveryKey(parts)
}

function notificationDeliveryKey(parts: readonly string[]): string {
  const material = ['superagent-workbench:notification:v1', ...parts].join('\u0001')
  const digest = createHash('sha256').update(material).digest('hex')
  return `sa-${digest.slice(0, 47)}`
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * How a newer written-decision card version relates to the previously sent
 * one (notification-experience/15, reused by /16 for clarification refreshes).
 *
 * - `none`: nothing the card shows changed.
 * - `clarification`: only the supporting prose changed (`decide` / `whyNow` /
 *   `recommendation` / `howToReply`); the substantive fields are identical.
 * - `substantive`: the question title, readable requirement name, an option's
 *   label / role / consequence or the recommended option changed, so the old
 *   card must be invalidated and a new card sent.
 */
export type DecisionCardChangeKind = 'none' | 'clarification' | 'substantive'

/**
 * Classify the change between two sent-version snapshots.
 *
 * Only the ticket's substantive fields are compared: the question title, the
 * readable requirement name (the same usable-name rule the card renders
 * with), each option's id / label / role / consequence in order, and the
 * recommended option id. Extra non-rendered option keys are ignored, and the
 * supporting prose lines only separate `clarification` from `none`.
 * @param previous - snapshot of the previously delivered card.
 * @param next - snapshot of the version about to be delivered.
 * @returns the change kind.
 */
export function classifyDecisionCardChange(
  previous: NotificationDecisionCardSnapshot,
  next: NotificationDecisionCardSnapshot,
): DecisionCardChangeKind {
  const sameSubstance = requirementNameOf(previous) === requirementNameOf(next)
    && previous.title.trim() === next.title.trim()
    && sameOptionSubstance(previous.options, next.options)
    && (previous.recommendedOptionId ?? null) === (next.recommendedOptionId ?? null)
  if (!sameSubstance) return 'substantive'
  const sameProse = previous.decide === next.decide
    && previous.whyNow === next.whyNow
    && previous.recommendation === next.recommendation
    && previous.howToReply === next.howToReply
  return sameProse ? 'none' : 'clarification'
}

/** The requirement name the card actually renders with: no blank or slug fallback. */
function requirementNameOf(snapshot: NotificationDecisionCardSnapshot): string | undefined {
  const trimmed = typeof snapshot.requirementName === 'string' ? snapshot.requirementName.trim() : ''
  if (trimmed === '') return undefined
  if (trimmed === snapshot.feature.trim()) return undefined
  return trimmed
}

/** Compare only the visible / semantic substance of two option lists. */
function sameOptionSubstance(
  previous: readonly NotificationDecisionCardOption[] | undefined,
  next: readonly NotificationDecisionCardOption[] | undefined,
): boolean {
  if (previous === undefined || next === undefined) return previous === next
  if (previous.length !== next.length) return false
  for (let index = 0; index < previous.length; index += 1) {
    const left = previous[index]
    const right = next[index]
    if (left.id.trim() !== right.id.trim()) return false
    if (left.label.trim() !== right.label.trim()) return false
    if (left.role !== right.role) return false
    const leftConsequence = left.consequence?.trim() ?? null
    const rightConsequence = right.consequence?.trim() ?? null
    if (leftConsequence !== rightConsequence) return false
  }
  return true
}

/**
 * Snapshot the version one delivered written decision main card was rendered
 * from. Only values the event actually carried are copied: a missing readable
 * requirement name stays absent, and options / the recommended option are
 * recorded only when the written request provided usable ones.
 */
function decisionCardSnapshot(
  event: NotifyEvent,
  written: NotificationWrittenRequest,
  target: NotificationTarget,
): NotificationDecisionCardSnapshot {
  const extra = written as NotificationWrittenRequest & { options?: unknown; recommendedOptionId?: unknown }
  const options = snapshotOptions(extra.options)
  const rawRecommended = typeof extra.recommendedOptionId === 'string' ? extra.recommendedOptionId.trim() : ''
  const recommendedOptionId = rawRecommended !== '' && options !== undefined
    && options.some(option => option.id === rawRecommended)
    ? rawRecommended
    : undefined
  const displayTitle = typeof event.displayTitle === 'string' ? event.displayTitle.trim() : ''
  const threadId = typeof target.threadId === 'string' && target.threadId.trim() !== ''
    ? target.threadId
    : undefined
  return {
    decisionId: written.id,
    decisionVersion: written.version,
    stateVersion: event.stateVersion,
    workspace: event.workspace,
    feature: event.feature,
    chatId: target.chatId,
    ...(threadId === undefined ? {} : { threadId }),
    ...(displayTitle === '' ? {} : { requirementName: displayTitle }),
    title: written.title,
    decide: written.decide,
    whyNow: written.whyNow,
    recommendation: written.recommendation,
    howToReply: written.howToReply,
    ...(options === undefined ? {} : { options }),
    ...(recommendedOptionId === undefined ? {} : { recommendedOptionId }),
  }
}

/**
 * Copy the structured options a written request carried, when they have the
 * shared shape (stable id, short label, act/decline/hold role, optional
 * consequence). Anything absent or unusable is omitted whole rather than
 * guessed, so the snapshot never claims options the card did not have.
 */
function snapshotOptions(value: unknown): NotificationDecisionCardOption[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 3) return undefined
  const options: NotificationDecisionCardOption[] = []
  const ids = new Set<string>()
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return undefined
    const raw = entry as Record<string, unknown>
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    const shortLabel = typeof raw.label === 'string' ? raw.label.trim() : ''
    const role = raw.role
    if (id === '' || shortLabel === '' || ids.has(id)) return undefined
    if (role !== 'act' && role !== 'decline' && role !== 'hold') return undefined
    let consequence: string | undefined
    if (raw.consequence !== undefined) {
      if (typeof raw.consequence !== 'string' || raw.consequence.trim() === '') return undefined
      consequence = raw.consequence.trim()
    }
    ids.add(id)
    options.push({
      ...raw,
      id,
      label: shortLabel,
      role,
      ...(consequence === undefined ? {} : { consequence }),
    })
  }
  return options
}
