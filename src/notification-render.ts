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
  const actionable = list.filter(event => event.kind !== 'run.completed' && event.kind !== 'batch.advanced')
  if (actionable.length > 0) {
    lines.push(zh
      ? `需要你做什么：${groupAction(actionable, language)}`
      : `What you need to do: ${groupAction(actionable, language)}`)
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
  const actions: string[] = []
  for (const event of events) {
    if (event.kind === 'run.completed' || event.kind === 'batch.advanced') continue
    const action = whatToDo(event, language).trim()
    if (action !== '' && !actions.includes(action)) actions.push(action)
  }
  if (actions.length > 0) return actions.join(zh ? ' ' : ' ')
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
    for (const ticket of event.tickets) parts.push(ticketWhatHappened(ticket, language))
    if (event.review?.verdict === 'findings') {
      const cycle = event.review.cycle
      parts.push(zh
        ? `整体评审记录了 findings${cycle === undefined ? '' : `（第 ${cycle} 轮）`}`
        : `the overall review recorded findings${cycle === undefined ? '' : ` (cycle ${cycle})`}`)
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
    const steps: string[] = []
    for (const ticket of event.tickets) {
      steps.push(zh
        ? `票 ${ticketLabel(ticket)}：${ticketNextStep(ticket, language)}`
        : `ticket ${ticketLabel(ticket)}: ${ticketNextStep(ticket, language)}`)
    }
    if (event.run?.stopReason === 'dispatch-failed') {
      steps.push(zh
        ? '请按上面的失败原因处理后，在这个对话里回一句继续；不需要改动任何票。'
        : 'fix the cause above, then reply in this chat to continue; no ticket needs to change.')
    }
    if (event.review?.verdict === 'findings') {
      steps.push(zh
        ? '按整体评审的 findings 改票或补票（新 draft 定稿才算数），然后由领域主责用 superagent_review 重新记录评审'
        : 'act on the overall review findings: edit or add tickets (finalise new drafts first), then have the Domain Lead record the review again with superagent_review')
    }
    if (steps.length > 0) return steps.join(zh ? '；' : '; ')
    return zh ? '请查看上面的详情并在对话里回复。' : 'review the detail above and reply in this chat.'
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

/**
 * One ticket's "what happened" sentence for a needs-human event.
 *
 * Besides the execution state it carries the two facts a person needs to act:
 * the structured blocked cause (when the ticket has one) and the latest
 * execution entry's summary, unresolved items and continuation. Those come
 * from the ticket observation, so the message never invents a reason.
 */
function ticketWhatHappened(ticket: NotifyEvent['tickets'][number], language: HostLanguage): string {
  const zh = language === 'zh'
  const parts: string[] = []
  parts.push(zh
    ? `票 ${ticketLabel(ticket)} 的执行状态为 ${executionLabel(ticket.execution, language)}`
    : `ticket ${ticketLabel(ticket)} is ${executionLabel(ticket.execution, language)}`)
  if (ticket.blockedCause !== undefined && ticket.blockedCause.trim() !== '') {
    parts.push(zh
      ? `blocked 原因：${blockedCauseLabel(ticket.blockedCause.trim(), language)}`
      : `blocked cause: ${blockedCauseLabel(ticket.blockedCause.trim(), language)}`)
  } else if (ticket.execution === 'blocked' && compactText(ticket.lastExecutionSummary) !== '') {
    parts.push(zh ? 'blocked 原因：见最新执行摘要' : 'blocked cause: see the latest execution summary')
  }
  const summary = compactText(ticket.lastExecutionSummary)
  const status = ticket.lastExecutionStatus === undefined ? '' : ticket.lastExecutionStatus.trim()
  if (summary !== '') {
    parts.push(zh
      ? `最新执行摘要 #${ticket.lastExecution ?? '?'}${status === '' ? '' : `（${status}）`}：${summary}`
      : `latest execution summary #${ticket.lastExecution ?? '?'}${status === '' ? '' : ` (${status})`}: ${summary}`)
  } else if (ticket.lastExecution !== undefined) {
    parts.push(zh
      ? `最新执行 #${ticket.lastExecution}${status === '' ? '' : `（${status}）`}`
      : `latest execution #${ticket.lastExecution}${status === '' ? '' : ` (${status})`}`)
  }
  const unresolved = (ticket.lastExecutionUnresolved ?? [])
    .map(compactText)
    .filter(item => item !== '')
  if (unresolved.length > 0) {
    parts.push(zh ? `未决：${unresolved.join('；')}` : `unresolved: ${unresolved.join('; ')}`)
  }
  const continuation = compactText(ticket.lastExecutionContinuation)
  if (continuation !== '') {
    parts.push(zh ? `后续建议：${continuation}` : `suggested continuation: ${continuation}`)
  }
  return parts.join(zh ? '；' : '; ')
}

/** Localized blocked-cause wording; the raw cause token stays visible. */
function blockedCauseLabel(cause: string, language: HostLanguage): string {
  if (language === 'zh') {
    switch (cause) {
      case 'integration-conflict': return '合并冲突（integration-conflict）'
      case 'prerequisite-dropped': return '前置票已取消（prerequisite-dropped）'
      case 'verification-failed': return '集成后验证失败（verification-failed）'
      default: return cause
    }
  }
  switch (cause) {
    case 'integration-conflict': return 'merge conflict (integration-conflict)'
    case 'prerequisite-dropped': return 'cancelled prerequisite (prerequisite-dropped)'
    case 'verification-failed': return 'post-integration verification failed (verification-failed)'
    default: return cause
  }
}

/**
 * The concrete next step for one affected ticket, chosen from its execution
 * state and blocked cause. Kept free of the generic "reply with what you want"
 * wording: every branch names the tool / action a person or the Domain Lead
 * should take.
 */
function ticketNextStep(ticket: NotifyEvent['tickets'][number], language: HostLanguage): string {
  const zh = language === 'zh'
  if (ticket.execution === 'draft') {
    return zh
      ? '审阅后由领域主责用 superagent_task 的 set_execution 把它定稿为 pending（不同意就退回修改或 cancel）'
      : 'review it, then have the Domain Lead finalise it to pending with superagent_task set_execution (or send it back / cancel it)'
  }
  if (ticket.execution === 'blocked') {
    switch (ticket.blockedCause) {
      case 'integration-conflict':
        return zh
          ? '先解决合并冲突（留下 merge commit 或验证证据），再由领域主责用 superagent_task 的 requeue_integration 把票推回待集成'
          : 'resolve the merge conflict first (leave a merge commit or verification evidence), then have the Domain Lead requeue the integration with superagent_task requeue_integration'
      case 'prerequisite-dropped':
        return zh
          ? '前置票已取消，这张票永远不会就绪：请由领域主责重新定义它，或一并 cancel'
          : 'its prerequisite was cancelled, so this ticket can never run: have the Domain Lead redefine it, or cancel it too'
      case 'verification-failed':
        return zh
          ? '由领域主责用 requeue_integration 重跑集成后验证；连续两次失败会另外上报 run.failed'
          : 'have the Domain Lead re-run the post-integration verification with requeue_integration; a second consecutive failure is reported as run.failed'
      default:
        return zh
          ? '按最新执行摘要里的阻塞原因处置：需要扩大写范围或改验收时，由领域主责改票后重跑；否则在对话里说明处置，领域主责用 superagent_task 的 resolve 记录并把票放回可调度状态'
          : 'act on the blocking cause in the latest execution summary: when the write scope or acceptance must change, the Domain Lead edits the ticket and re-runs it; otherwise say what you decided in this chat and the Domain Lead records it with superagent_task resolve and returns the ticket to a schedulable state'
    }
  }
  if (ticket.execution === 'needs-decision') {
    return zh
      ? '在对话里回答最新执行摘要里的待决问题；领域主责用 superagent_task 的 answer 把答复写进票，票回到 pending 重跑（例如扩大写范围并 requeue）'
      : 'answer the open question in the latest execution summary in this chat; the Domain Lead records the answer with superagent_task answer and returns the ticket to pending to run again (for example after widening the write scope and requeueing)'
  }
  return zh
    ? '在对话里写明下一步，由领域主责按处置更新票的状态'
    : 'say the next step in this chat; the Domain Lead records it and moves the ticket on'
}

/** Collapse a possibly multi-line fact to one trimmed line. */
function compactText(value: string | undefined): string {
  if (value === undefined) return ''
  return value.replace(/\s+/gu, ' ').trim()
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
