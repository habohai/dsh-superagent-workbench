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
 * (for example after the Feishu gateway is installed) can deliver it. The
 * coalescing window and the per-chat token bucket live in
 * `src/notification-policy.ts`; quiet hours belong to ticket 05. This module
 * sends whatever the policy asks for.
 *
 * `run.completed` / `batch.advanced` may also carry one model-written sentence
 * (`src/notification-summary.ts`): the injected summarizer only returns text,
 * this sender still owns the send right, and a missing or failed sentence
 * degrades to the plain template. The urgent kinds (including
 * `run.orchestrator-failed`) never call the summarizer.
 */

import type { HostLanguage } from './host-language.js'
import type { NotifyEvent } from './notification-events.js'
import {
  renderCoalescedNotification,
  renderDigestNotification,
  renderNotification,
} from './notification-render.js'
import { notificationTargets } from './notification-store.js'
import type {
  NotificationDeliveryTarget,
  NotificationKey,
  NotificationState,
  NotificationStore,
  NotifyEventKind,
} from './notification-store.js'
import type { NotifyOperations } from './notify-operations.js'
import type { NotifyTransport } from './notification-transport.js'
import { summaryAppliesTo } from './notification-summary.js'
import type { NotificationSummarizer, NotificationSummaryInput } from './notification-summary.js'

export { renderCoalescedNotification, renderDigestNotification, renderNotification } from './notification-render.js'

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

/** Which grouped template {@link NotificationSender.sendMany} should use. */
export type NotificationBatchMode = 'coalesced' | 'digest'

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
  send(
    event: NotifyEvent,
    target: NotificationTarget,
    input?: NotificationSummaryInput,
  ): Promise<NotificationSendResult>
  /**
   * Deliver several events as one message to one conversation.
   *
   * Every event's state version is checked before the single transport call and
   * recorded only after it succeeds, so a coalesced message is one send and a
   * retry can still deliver the events a failed attempt did not record.
   * @param events - events covered by the message (at least one).
   * @param target - conversation to deliver to.
   * @param options - `coalesced` for a window, `digest` for rate-limited overflow.
   */
  sendMany(
    events: readonly NotifyEvent[],
    target: NotificationTarget,
    options?: { mode?: NotificationBatchMode },
  ): Promise<NotificationBatchSendResult>
  /** Deliver one event to every subscribed conversation of its feature. Never throws. */
  publish(event: NotifyEvent, input?: NotificationSummaryInput): Promise<NotifyPublishResult>
}

/** Warning sink; defaults to a no-op. */
export type NotificationWarn = (message: string, detail?: unknown) => void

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
  /**
   * Optional model-written sentence for `run.completed` / `batch.advanced`.
   * It only supplies text: dedupe, rendering and sending stay here, and any
   * failure falls back to the plain template.
   */
  summary?: NotificationSummarizer
  /** Readable warning sink (the Host logger). */
  warn?: NotificationWarn
}

/**
 * Build the Host-owned notification sender.
 * @param deps - dedupe policy, subscribers, transport, language and warning sink.
 * @returns the sender.
 */
export function createNotificationSender(deps: NotificationSenderDeps): NotificationSender {
  const warn = deps.warn ?? (() => undefined)

  /**
   * One memoized summary per publish call: the model runs at most once even
   * when a feature has several subscribed chats, and only after a target
   * passed the dedupe check.
   */
  const summaryFactory = (
    event: NotifyEvent,
    input: NotificationSummaryInput | undefined,
  ): (() => Promise<string | undefined>) => {
    let pending: Promise<string | undefined> | undefined
    return () => {
      if (deps.summary === undefined || !summaryAppliesTo(event.kind)) return Promise.resolve(undefined)
      pending ??= deps.summary(event, deps.language, input).catch(() => undefined)
      return pending
    }
  }

  const deliver: (
    event: NotifyEvent,
    target: NotificationTarget,
    summary: () => Promise<string | undefined>,
  ) => Promise<NotificationSendResult> = async (event, target, summary) => {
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

    // Only a target that will really be sent pays for the sentence. The
    // summarizer never rejects; the guard here is a last line of defence.
    let sentence: string | undefined
    try {
      sentence = await summary()
    } catch {
      sentence = undefined
    }
    let text: string
    try {
      text = renderNotification(event, deps.language, sentence)
    } catch (error) {
      const reason = `the notification template could not be rendered: ${errorText(error)}`
      warn(`superagent-workbench: the ${event.kind} notification for feature ${event.feature} was not sent: ${reason}.`)
      return { ...base, outcome: 'failed', reason }
    }
    let receipt
    try {
      receipt = await deps.transport.send({
        chatId: key.chatId,
        ...(key.threadId === undefined ? {} : { threadId: key.threadId }),
        text,
      })
    } catch (error) {
      const reason = `the notification transport threw: ${errorText(error)}`
      warn(
        `superagent-workbench: the ${event.kind} notification for feature ${event.feature} to chat ${key.chatId} failed: ${reason}.`,
      )
      return { ...base, outcome: 'failed', reason }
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
        : (needed.length === 1
          ? renderNotification(needed[0], deps.language)
          : renderCoalescedNotification(needed, deps.language))
    } catch (error) {
      const reason = `the notification template could not be rendered: ${errorText(error)}`
      warn(`superagent-workbench: the ${needed[0].kind} notification for feature ${feature} was not sent: ${reason}.`)
      return { ...base, outcome: 'failed', reason }
    }
    let receipt
    try {
      receipt = await deps.transport.send({
        chatId: target.chatId,
        ...(target.threadId === undefined ? {} : { threadId: target.threadId }),
        text,
      })
    } catch (error) {
      const reason = `the notification transport threw: ${errorText(error)}`
      warn(
        `superagent-workbench: the ${needed.length} notification(s) for feature ${feature} to chat ${target.chatId} `
          + `failed: ${reason}.`,
      )
      return { ...base, outcome: 'failed', reason }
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
    async send(event, target, input) {
      return await deliver(event, target, summaryFactory(event, input))
    },
    sendMany,
    async publish(event, input) {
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
      const summary = summaryFactory(event, input)
      const results: NotificationSendResult[] = []
      for (const subscription of subscribedTargets(state, event)) {
        results.push(await deliver(event, {
          chatId: subscription.chatId,
          ...(subscription.threadId === undefined ? {} : { threadId: subscription.threadId }),
        }, summary))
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
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
