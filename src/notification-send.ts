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
 * The sender never throws and never changes run or ticket state. A transport
 * failure logs one warning and leaves the version unsent, so a later attempt
 * (for example after the Feishu gateway is installed) can deliver it. The
 * coalescing window, the per-chat token bucket and quiet hours belong to
 * tickets 03–05; this module sends immediately when asked.
 *
 * `run.completed` / `batch.advanced` may also carry one model-written sentence
 * (`src/notification-summary.ts`): the injected summarizer only returns text,
 * this sender still owns the send right, and a missing or failed sentence
 * degrades to the plain template. The urgent kinds never call the summarizer.
 */

import { join } from 'node:path'
import type { HostLanguage } from './host-language.js'
import type { NotifyEvent } from './notification-events.js'
import type {
  NotificationKey,
  NotificationState,
  NotificationStore,
  NotificationSubscription,
  NotifyEventKind,
} from './notification-store.js'
import type { NotifyOperations } from './notify-operations.js'
import type { NotifyTransport } from './notification-transport.js'
import { summaryAppliesTo } from './notification-summary.js'
import type { NotificationSummarizer, NotificationSummaryInput } from './notification-summary.js'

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

  return {
    async send(event, target, input) {
      return await deliver(event, target, summaryFactory(event, input))
    },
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
 * Find the subscribed conversations of one event, one per chat.
 *
 * Ticket 01's dedupe identity is `(chat, workspace, feature, kind)` and
 * deliberately omits the thread, so several threads subscribed in one chat are
 * still one recipient: only the first subscription (file order) is used and
 * the dedupe then suppresses the rest.
 * @param state - loaded notification state.
 * @param event - the event to address.
 * @returns the distinct delivery targets.
 */
function subscribedTargets(
  state: NotificationState,
  event: NotifyEvent,
): NotificationSubscription[] {
  const targets: NotificationSubscription[] = []
  const chats = new Set<string>()
  for (const subscription of state.subscriptions) {
    if (subscription.workspace !== event.workspace || subscription.feature !== event.feature) continue
    if (chats.has(subscription.chatId)) continue
    chats.add(subscription.chatId)
    targets.push(subscription)
  }
  return targets
}

function eventKey(event: NotifyEvent, target: NotificationTarget): NotificationKey {
  return {
    chatId: target.chatId,
    ...(target.threadId === undefined ? {} : { threadId: target.threadId }),
    workspace: event.workspace,
    feature: event.feature,
    eventKind: event.kind,
  }
}

/**
 * Render one event as a self-contained plain-text message.
 *
 * The template always states the feature, what happened, what a human must do
 * (or that nothing is required) and one entry hint; `zh` and `en` have their
 * own copy. Ticket text (titles) is rendered verbatim. Ticket 04's optional
 * sentence is placed between the title and the facts, so the template still
 * reads on its own when no sentence is available.
 * @param event - the detected event.
 * @param language - Host output language.
 * @param summary - accepted model sentence for a delivery-complete event.
 * @returns the message body.
 */
export function renderNotification(
  event: NotifyEvent,
  language: HostLanguage,
  summary?: string,
): string {
  const zh = language === 'zh'
  const title = zh ? zhTitle(event) : enTitle(event)
  const lines: string[] = [title, '']
  const sentence = summary === undefined ? '' : summary.trim()
  if (sentence !== '') lines.push(sentence, '')
  lines.push(zh ? `feature：${event.feature}` : `feature: ${event.feature}`)
  lines.push(zh ? `发生了什么：${whatHappened(event, language)}` : `What happened: ${whatHappened(event, language)}`)
  lines.push(zh ? `需要你做什么：${whatToDo(event, language)}` : `What you need to do: ${whatToDo(event, language)}`)
  lines.push(zh ? `入口：${entryHint(event, language)}` : `Entry: ${entryHint(event, language)}`)
  return `${lines.join('\n')}\n`
}

function zhTitle(event: NotifyEvent): string {
  switch (event.kind) {
    case 'run.needs-human': return `[Superagent 需要人处理] ${event.feature}`
    case 'run.completed': return `[Superagent 交付完成] ${event.feature}`
    case 'batch.advanced': return `[Superagent 批次推进] ${event.feature}`
    case 'run.failed': return `[Superagent 连续验证失败] ${event.feature}`
  }
}

function enTitle(event: NotifyEvent): string {
  switch (event.kind) {
    case 'run.needs-human': return `[Superagent needs a human] ${event.feature}`
    case 'run.completed': return `[Superagent delivery complete] ${event.feature}`
    case 'batch.advanced': return `[Superagent batch advanced] ${event.feature}`
    case 'run.failed': return `[Superagent verification failed twice] ${event.feature}`
  }
}

function whatHappened(event: NotifyEvent, language: HostLanguage): string {
  const zh = language === 'zh'
  if (event.kind === 'run.needs-human') {
    const parts: string[] = []
    for (const ticket of event.tickets) {
      const label = executionLabel(ticket.execution, language)
      parts.push(zh ? `票 ${ticketLabel(ticket)} 的执行状态为 ${label}` : `ticket ${ticketLabel(ticket)} is ${label}`)
    }
    if (event.run?.stopReason === 'dispatch-failed') {
      const detail = event.run.detail === undefined ? '' : `：${event.run.detail}`
      parts.push(zh
        ? `run 在派发 Worker 之前失败并停下（dispatch-failed）${detail}`
        : `the run stopped before dispatching a Worker (dispatch-failed)${detail === '' ? '' : `: ${event.run.detail}`}`)
    }
    return `${parts.join(zh ? '；' : '; ')}${zh ? '。' : '.'}`
  }
  if (event.kind === 'run.completed') {
    const total = event.tickets.length
    const cycle = event.review?.cycle
    if (zh) {
      return cycle === undefined
        ? `该 feature 的 ${total} 张票全部为 done，整体评审为 pass。`
        : `该 feature 的 ${total} 张票全部为 done，第 ${cycle} 轮整体评审为 pass。`
    }
    return cycle === undefined
      ? `all ${total} tickets of this feature are done and the overall review passed.`
      : `all ${total} tickets of this feature are done and overall review cycle ${cycle} passed.`
  }
  if (event.kind === 'batch.advanced') {
    const batchId = event.batch?.batchId ?? '(unknown batch)'
    return zh
      ? `批次 ${batchId} 中的该 feature 已通过整体验收（review pass），批次继续推进。`
      : `the feature passed its overall review (review pass) in batch ${batchId}; the batch continues.`
  }
  const ticket = event.tickets[0]
  const failures = event.verificationFailures ?? 2
  return zh
    ? `票 ${ticket === undefined ? '(unknown)' : ticketLabel(ticket)} 已连续 ${failures} 次集成后验证失败。`
    : `ticket ${ticket === undefined ? '(unknown)' : ticketLabel(ticket)} failed post-integration verification ${failures} times in a row.`
}

function whatToDo(event: NotifyEvent, language: HostLanguage): string {
  const zh = language === 'zh'
  if (event.kind === 'run.needs-human') {
    if (event.tickets.length === 0 && event.run?.stopReason === 'dispatch-failed') {
      return zh
        ? '请按上面的失败原因处理后，在这个群里回一句继续；不需要改动任何票。'
        : 'fix the cause above, then reply in this chat to continue; no ticket needs to change.'
    }
    return zh
      ? '请在这个群里回一句你的处置意见；问题解决后把票放回可调度状态（领域主责会把处置记录写进票里）。'
      : 'reply in this chat with what you want done; once it is resolved the ticket can go back to a schedulable state (the Domain Lead records the resolution in the ticket).'
  }
  if (event.kind === 'run.completed') {
    return zh
      ? '无需处理；这次交付已经收尾。'
      : 'nothing to do; this delivery is complete.'
  }
  if (event.kind === 'batch.advanced') {
    return zh
      ? '无需处理；总控会继续开工批次里的下一个待办条目。'
      : 'nothing to do; the Portfolio Controller continues with the next pending item of the batch.'
  }
  return zh
    ? '请查看失败证据，决定是修代码还是只重跑验证；在这个群里回一句你的决定即可。'
    : 'review the failure evidence and decide whether to fix the code or only re-run verification; reply in this chat with your decision.'
}

function executionLabel(execution: string, language: HostLanguage): string {
  if (language === 'zh') {
    if (execution === 'blocked') return '被阻塞（blocked）'
    if (execution === 'needs-decision') return '等待决策（needs-decision）'
    return execution
  }
  if (execution === 'needs-decision') return 'awaiting a human decision (needs-decision)'
  return execution
}

function ticketLabel(ticket: NotifyEvent['tickets'][number]): string {
  return ticket.title === undefined || ticket.title.trim() === ''
    ? ticket.id
    : `${ticket.id}（${ticket.title}）`
}

function entryHint(event: NotifyEvent, language: HostLanguage): string {
  const first = event.tickets[0]
  const path = first?.file === undefined || first.file.trim() === ''
    ? join(event.workspace, '.scratch', event.feature)
    : join(event.workspace, first.file)
  return language === 'zh'
    ? `${path}（也可直接在这个群里回复）`
    : `${path} (or just reply in this chat)`
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
