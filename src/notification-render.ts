/**
 * Rendering for progress notifications.
 *
 * Ticket 02 rendered one event per message. Ticket 03 adds the coalescing
 * window and the token bucket, which need two more shapes:
 *
 * - {@link renderCoalescedNotification}: several events of one feature that
 *   share a due time become one message that still names every event.
 * - {@link renderDigestNotification}: events the per-chat token bucket refused
 *   to send one by one are folded into one digest. A feature shows at most two
 *   lines and the rest is summarized as "另有 N 条事件被折叠" (ticket 05's quiet
 *   hours reuse the same shape).
 *
 * {@link renderNotification} is the unchanged ticket-02 single-event template;
 * `notification-send.ts` re-exports it so existing imports keep working.
 *
 * All templates are plain text in the Host language (`zh` or `en`) and never
 * depend on a model. Facts (ticket titles, feature names, paths) are rendered
 * verbatim; nothing here decides whether a message should be sent.
 */

import { join } from 'node:path'
import type { HostLanguage } from './host-language.js'
import type { NotifyEvent } from './notification-events.js'

/**
 * Render one event as a self-contained plain-text message.
 *
 * The template always states the feature, what happened, what a human must do
 * (or that nothing is required) and one entry hint; `zh` and `en` have their
 * own copy. Ticket text (titles) is rendered verbatim.
 * @param event - the detected event.
 * @param language - Host output language.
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
  // Ticket 04's optional model sentence rides above the template facts; a
  // missing or blank sentence simply leaves the plain template.
  const sentence = summary === undefined ? '' : summary.trim()
  if (sentence !== '') lines.push(sentence, '')
  lines.push(zh ? `feature：${event.feature}` : `feature: ${event.feature}`)
  lines.push(zh ? `发生了什么：${whatHappened(event, language)}` : `What happened: ${whatHappened(event, language)}`)
  lines.push(zh ? `需要你做什么：${whatToDo(event, language)}` : `What you need to do: ${whatToDo(event, language)}`)
  lines.push(zh ? `入口：${entryHint(event, language)}` : `Entry: ${entryHint(event, language)}`)
  return `${lines.join('\n')}\n`
}

/**
 * Render several events of one feature (normally one coalescing window) as a
 * single message.
 *
 * The message lists every event, so a reader does not have to know how many
 * status changes the window swallowed. Events of different features are also
 * supported so a caller cannot lose one by passing an accidental mix.
 * @param events - the events sharing one due time, in submission order.
 * @param language - Host output language.
 * @returns the message body.
 */
export function renderCoalescedNotification(
  events: readonly NotifyEvent[],
  language: HostLanguage,
): string {
  const list = requireEvents(events)
  const zh = language === 'zh'
  const features = featureNames(list)
  const scope = features.join(zh ? '、' : ', ')
  const lines: string[] = [
    zh ? `[Superagent 进度汇总] ${scope} 有 ${list.length} 件事` : `[Superagent progress summary] ${scope} has ${list.length} event(s)`,
    '',
    zh
      ? `这个 feature 在合并窗口内发生了 ${list.length} 件事：`
      : `This feature produced ${list.length} event(s) inside the coalescing window:`,
  ]
  for (const event of list) lines.push(`- ${eventSummary(event, language)}`)
  lines.push('')
  lines.push(zh
    ? `需要你做什么：${groupAction(list, language)}`
    : `What you need to do: ${groupAction(list, language)}`)
  lines.push(zh
    ? `入口：${entryHint(list[0], language)}`
    : `Entry: ${entryHint(list[0], language)}`)
  return `${lines.join('\n')}\n`
}

/**
 * Render overflow events as one digest. A feature shows at most two event
 * lines; the remainder is counted in "另有 N 条事件被折叠" so the digest stays
 * short no matter how noisy the period was.
 * @param events - the rate-limited events folded into this digest.
 * @param language - Host output language.
 * @returns the message body.
 */
export function renderDigestNotification(
  events: readonly NotifyEvent[],
  language: HostLanguage,
): string {
  const list = requireEvents(events)
  const zh = language === 'zh'
  const groups = groupByFeature(list)
  const scope = [...groups.values()].map(group => group[0].feature).join(zh ? '、' : ', ')
  const lines: string[] = [
    zh ? `[Superagent 事件摘要] ${scope} · ${list.length} 条事件` : `[Superagent event digest] ${scope} · ${list.length} event(s)`,
    '',
    zh
      ? `另有 ${list.length} 条事件被折叠为这一条摘要，没有逐条发送。`
      : `${list.length} more event(s) were folded into this single digest instead of being sent one by one.`,
    '',
  ]
  for (const group of groups.values()) {
    const feature = group[0].feature
    lines.push(zh ? `feature ${feature}（${group.length} 条）：` : `feature ${feature} (${group.length}):`)
    const shown = group.slice(0, 2)
    for (const event of shown) lines.push(`- ${eventSummary(event, language)}`)
    const hidden = group.length - shown.length
    if (hidden > 0) {
      lines.push(zh
        ? `- 该 feature 另有 ${hidden} 条事件被折叠。`
        : `- ${hidden} more event(s) of this feature were folded.`)
    }
    lines.push('')
  }
  lines.push(zh
    ? `入口：${entryHint(list[0], language)}`
    : `Entry: ${entryHint(list[0], language)}`)
  return `${lines.join('\n')}\n`
}

function requireEvents(events: readonly NotifyEvent[]): NotifyEvent[] {
  const list = [...events]
  if (list.length === 0) {
    throw new TypeError('superagent-workbench: rendering a notification group requires at least one event.')
  }
  return list
}

function featureNames(events: readonly NotifyEvent[]): string[] {
  const names: string[] = []
  for (const event of events) {
    if (!names.includes(event.feature)) names.push(event.feature)
  }
  return names
}

/** Stable key for one feature across a workspace and its display name. */
function featureKey(event: NotifyEvent): string {
  return `${event.workspace}\u0000${event.feature}`
}

/** Group events by feature, preserving the order each feature first appears. */
function groupByFeature(events: readonly NotifyEvent[]): Map<string, NotifyEvent[]> {
  const groups = new Map<string, NotifyEvent[]>()
  for (const event of events) {
    const key = featureKey(event)
    const group = groups.get(key)
    if (group === undefined) groups.set(key, [event])
    else group.push(event)
  }
  return groups
}

/**
 * One bullet line for a coalesced message or digest.
 *
 * The line names the event kind and the facts, then lists the ticket ids so a
 * reader can tell two events of the same kind apart. The same text is used by
 * both grouped shapes; the digest only caps how many lines it shows.
 */
function eventSummary(event: NotifyEvent, language: HostLanguage): string {
  const zh = language === 'zh'
  const kind = kindLabel(event.kind, language)
  const tickets = event.tickets.map(ticketLabel).join(zh ? '、' : ', ')
  const suffix = tickets === ''
    ? ''
    : (zh ? `（票：${tickets}）` : ` (tickets: ${tickets})`)
  return `[${kind}] ${whatHappened(event, language)}${suffix}`
}

function kindLabel(kind: NotifyEvent['kind'], language: HostLanguage): string {
  const zh = language === 'zh'
  switch (kind) {
    case 'run.needs-human': return zh ? '需要人处理' : 'needs a human'
    case 'run.completed': return zh ? '交付完成' : 'delivery complete'
    case 'batch.advanced': return zh ? '批次推进' : 'batch advanced'
    case 'run.failed': return zh ? '连续验证失败' : 'verification failed twice'
    case 'run.orchestrator-failed': return zh ? '编排者失败' : 'orchestrator failed'
  }
}

/** What a human should do with a group of events. */
function groupAction(events: readonly NotifyEvent[], language: HostLanguage): string {
  const zh = language === 'zh'
  const urgent = events.some(event => event.kind === 'run.needs-human'
    || event.kind === 'run.failed'
    || event.kind === 'run.orchestrator-failed')
  if (urgent) {
    return zh
      ? '请按上面需要处理的事项在这个对话里回复。'
      : 'review the items above and reply in this chat.'
  }
  return zh ? '以上事件均无需处理。' : 'nothing to do for these events.'
}

function zhTitle(event: NotifyEvent): string {
  switch (event.kind) {
    case 'run.needs-human': return `[Superagent 需要人处理] ${event.feature}`
    case 'run.completed': return `[Superagent 交付完成] ${event.feature}`
    case 'batch.advanced': return `[Superagent 批次推进] ${event.feature}`
    case 'run.failed': return `[Superagent 连续验证失败] ${event.feature}`
    case 'run.orchestrator-failed': return `[Superagent 编排者失败] ${event.feature}`
  }
}

function enTitle(event: NotifyEvent): string {
  switch (event.kind) {
    case 'run.needs-human': return `[Superagent needs a human] ${event.feature}`
    case 'run.completed': return `[Superagent delivery complete] ${event.feature}`
    case 'batch.advanced': return `[Superagent batch advanced] ${event.feature}`
    case 'run.failed': return `[Superagent verification failed twice] ${event.feature}`
    case 'run.orchestrator-failed': return `[Superagent orchestrator failed] ${event.feature}`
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
  if (event.kind === 'run.orchestrator-failed') {
    const failure = event.orchestratorFailure
    const failureKind = failure?.kind ?? 'unknown'
    const detail = failure?.message.trim() ?? ''
    return zh
      ? `编排者失败（${failureKind}）${detail === '' ? '' : `：${detail}`}。`
      : `the orchestrator failed (${failureKind})${detail === '' ? '' : `: ${detail}`}.`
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
        ? '请按上面的失败原因处理后，在这个对话里回一句继续；不需要改动任何票。'
        : 'fix the cause above, then reply in this chat to continue; no ticket needs to change.'
    }
    return zh
      ? '请在这个对话里回一句你的处置意见；问题解决后把票放回可调度状态（领域主责会把处置记录写进票里）。'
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
  if (event.kind === 'run.orchestrator-failed') {
    return zh
      ? '请到「待你处理」查看这次失败，确认原因后重新授权或重试 run；也可以直接在这个对话里回一句你的决定。'
      : 'open "waiting for you" for this failure, then re-authorize or retry the run; you can also reply in this chat with your decision.'
  }
  return zh
    ? '请查看失败证据，决定是修代码还是只重跑验证；在这个对话里回一句你的决定即可。'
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
    ? `${path}（也可直接回复这里）`
    : `${path} (or just reply in this chat)`
}
