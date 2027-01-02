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
  notificationTargets,
  recordNotificationCardActions,
  recordNotificationDecisionCard,
} from './notification-store.js'
import type {
  NotificationCardActionRecord,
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
  renderDisplayOnlyCard,
  renderNeedsHumanCard,
  renderNeedsHumanCardGroup,
} from './notification-card.js'
import type { FeishuCardJson, RenderedNeedsHumanCard } from './notification-card.js'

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
    event: NotifyEvent,
    written: NotificationWrittenRequest,
    card: RenderedNeedsHumanCard,
    target: NotificationTarget,
    receipt: NotifyTransportResult,
    label: string,
  ): Promise<void> => {
    const rawMessageId = typeof receipt.messageId === 'string' ? receipt.messageId.trim() : ''
    if (rawMessageId === '') return
    const mainAction = card.actions.find(action => action.itemKind === 'human-decision')
    if (mainAction === undefined) return
    const snapshot = decisionCardSnapshot(event, written, target)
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

    if (actionable !== undefined) {
      await rememberCard(actionable, `the ${event.kind} interactive card for feature ${event.feature}`)
      const written = writtenHumanRequest(event)
      if (written !== undefined) {
        await rememberDecisionCard(
          event,
          written,
          actionable,
          target,
          receipt,
          `the ${event.kind} interactive card for feature ${event.feature}`,
        )
      }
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
