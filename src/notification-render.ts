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
 * {@link renderNotification} renders one event; a `run.needs-human` event is
 * Feishu Markdown with closing reply options. `notification-send.ts`
 * re-exports it so existing imports keep working.
 *
 * `run.needs-human` messages are Feishu Markdown: a heading, bold labels,
 * bullet lists and inline code, which the gateway's `decideReply` routes to a
 * `post` rich-text message. They end with numbered reply options (act on the
 * suggestion / decline / hold) derived from this event's tickets, review
 * findings or failed dispatch. Other kinds keep their plain template. No
 * template emits a Markdown table, which Feishu `post` does not render.
 *
 * All templates are deterministic in the Host language (`zh` or `en`) and
 * never depend on a model. Facts (ticket titles, feature names, paths) are
 * rendered verbatim; nothing here decides whether a message should be sent.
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
  if (event.kind === 'run.needs-human') return renderNeedsHumanNotification(event, language, summary)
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
 * Render one `run.needs-human` event as Feishu Markdown.
 *
 * The heading, bold labels, bullet lists and inline code make the gateway's
 * `decideReply` route the text to a Feishu `post` message. The closing reply
 * options are specific to this event: a blocked ticket's next step, review
 * findings or a dispatch failure (including re-authorising the run).
 */
function renderNeedsHumanNotification(
  event: NotifyEvent,
  language: HostLanguage,
  summary?: string,
): string {
  const zh = language === 'zh'
  const lines: string[] = [`## ${zh ? zhTitle(event) : enTitle(event)}`, '']
  const sentence = summary === undefined ? '' : summary.trim()
  if (sentence !== '') lines.push(sentence, '')
  lines.push(zh ? `**feature：** \`${event.feature}\`` : `**feature:** \`${event.feature}\``)
  lines.push('')
  lines.push(zh ? '**发生了什么：**' : '**What happened:**')
  for (const part of needsHumanHappenedParts(event, language)) {
    lines.push(`- ${sentenceEnd(part, language)}`)
  }
  lines.push('')
  lines.push(zh ? '**需要你做什么：**' : '**What you need to do:**')
  const steps = needsHumanTodoSteps(event, language)
  if (steps.length === 0) {
    lines.push(`- ${zh ? '请查看上面的详情并在对话里回复。' : 'review the detail above and reply in this chat.'}`)
  } else {
    for (const step of steps) lines.push(`- ${sentenceEnd(step, language)}`)
  }
  lines.push(...markdownReplyOptions([event], language))
  lines.push('')
  lines.push(zh
    ? `入口：${entryHint(event, language, true)}`
    : `Entry: ${entryHint(event, language, true)}`)
  return `${lines.join('\n')}\n`
}

/** Whether the event kind is the one rendered as Feishu Markdown. */
function isNeedsHuman(event: NotifyEvent): boolean {
  return event.kind === 'run.needs-human'
}

/**
 * The closing "reply with 1 / 2 / 3" block of a needs-human message.
 *
 * Every option says what happens if the person picks it and how to reply. The
 * details come from the events of this message (ticket cause / review cycle /
 * failed dispatch), so the block is never a generic sentence.
 * @returns lines to append (starting with a blank separator), or an empty
 * array when the message has no needs-human event.
 */
function markdownReplyOptions(events: readonly NotifyEvent[], language: HostLanguage): string[] {
  const zh = language === 'zh'
  const human = events.filter(isNeedsHuman)
  if (human.length === 0) return []
  const acts: string[] = []
  const declines: string[] = []
  for (const event of human) {
    const details = needsHumanReplyDetails(event, language)
    for (const detail of details.act) {
      const sentence = sentenceEnd(detail, language)
      pushUnique(acts, zh ? sentence : capitalizeFirst(sentence))
    }
    for (const detail of details.decline) {
      const sentence = sentenceEnd(detail, language)
      pushUnique(declines, zh ? sentence : capitalizeFirst(sentence))
    }
  }
  if (acts.length === 0) {
    acts.push(zh ? '按上面的「需要你做什么」逐项执行。' : 'act on the steps under "What you need to do" above.')
  }
  if (declines.length === 0) {
    declines.push(zh ? '不按建议处理，由领域主责按你的说明处置。' : 'decline the suggestion; the Domain Lead handles it as you describe.')
  }
  const lines: string[] = ['', zh
    ? '**回复选项**（直接回复 `1` / `2` / `3`，可在数字后附一句说明）：'
    : '**Reply options** (reply `1`, `2` or `3`; you may add a sentence after the number):']
  lines.push(`1. **${zh ? '按建议处理' : 'Act on the suggestion'}**${zh ? '：' : ': '}${acts.join(zh ? '' : ' ')}${zh ? '回复 `1`。' : ' Reply `1`.'}`)
  lines.push(`2. **${zh ? '拒绝' : 'Decline'}**${zh ? '：' : ': '}${declines.join(zh ? '' : ' ')}${zh ? '回复 `2`。' : ' Reply `2`.'}`)
  lines.push(zh
    ? '3. **挂起**：保持现状，不改票、不重跑、不重新评审；同一状态不会重复提醒，稍后可直接回复 `1` 或 `2`。回复 `3`。'
    : '3. **Hold**: keep the current state — no ticket change, no rerun, no new review; the same state will not remind again, and you can reply `1` or `2` later. Reply `3`.')
  return lines
}

/**
 * What option 1 (act on the suggestion) and option 2 (decline) mean for one
 * needs-human event. Shapes: blocked / needs-decision / draft tickets, overall
 * review findings, and a dispatch-failed run (whose option 1 includes
 * re-authorising or retrying the run).
 */
function needsHumanReplyDetails(
  event: NotifyEvent,
  language: HostLanguage,
): { act: string[]; decline: string[] } {
  const zh = language === 'zh'
  const act: string[] = []
  const decline: string[] = []
  for (const ticket of event.tickets) {
    const ref = optionTicketRef(ticket, language)
    if (ticket.execution === 'draft') {
      act.push(zh
        ? `${ref}：审阅后由领域主责用 \`superagent_task\` 的 \`set_execution\` 把它定稿为 \`pending\`，随后会进入可调度队列`
        : `${ref}: after review, have the Domain Lead finalise it to \`pending\` with \`superagent_task\` \`set_execution\`; it then becomes schedulable`)
      decline.push(zh
        ? `${ref}：不定稿，由领域主责用 \`superagent_task\` 的 \`cancel\` 取消它（进入 \`dropped\`，不再派发）`
        : `${ref}: do not finalise it; have the Domain Lead cancel it with \`superagent_task\` \`cancel\` (it becomes \`dropped\` and is not dispatched)`)
      continue
    }
    if (ticket.execution === 'needs-decision') {
      act.push(zh
        ? `${ref}：在对话里回答最新执行摘要里的待决问题，领域主责用 \`superagent_task\` 的 \`answer\` 把答复写进票；票回到 \`pending\` 并重跑`
        : `${ref}: answer the open question from the latest execution summary in this chat; the Domain Lead records it with \`superagent_task\` \`answer\`, and the ticket returns to \`pending\` and runs again`)
      decline.push(zh
        ? `${ref}：不回答待决问题，由领域主责用 \`superagent_task\` 的 \`cancel\` 取消它（进入 \`dropped\`，不再派发）`
        : `${ref}: do not answer; have the Domain Lead cancel it with \`superagent_task\` \`cancel\` (it becomes \`dropped\` and is not dispatched)`)
      continue
    }
    if (ticket.execution === 'blocked') {
      act.push(zh
        ? `${ref}：${ticketNextStep(ticket, language)}；${blockedOptionConsequence(ticket, language)}`
        : `${ref}: ${ticketNextStep(ticket, language)}; ${blockedOptionConsequence(ticket, language)}`)
      decline.push(zh
        ? `${ref}：不按建议处理，由领域主责用 \`superagent_task\` 的 \`cancel\` 取消它（进入 \`dropped\`，不再派发）`
        : `${ref}: do not act on the suggestion; have the Domain Lead cancel it with \`superagent_task\` \`cancel\` (it becomes \`dropped\` and is not dispatched)`)
    }
  }
  if (event.review?.verdict === 'findings') {
    const cycle = event.review.cycle
    const scope = zh
      ? (cycle === undefined ? '整体评审 findings' : `整体评审 findings（第 ${cycle} 轮）`)
      : (cycle === undefined ? 'the overall review findings' : `the overall review findings (cycle ${cycle})`)
    act.push(zh
      ? `${scope}：按 findings 改票或补票（新 draft 定稿后才算数），再由领域主责用 \`superagent_review\` 重新记录评审；通过后交付才能继续`
      : `${scope}: edit or add tickets for the findings (finalise new drafts first), then have the Domain Lead record the review again with \`superagent_review\`; the delivery continues only after it passes`)
    decline.push(zh
      ? `${scope}：不采纳 findings，不改票、不补票；整体评审保持 findings，run 停在 \`needs-decision\`，由领域主责记录你的拒绝理由`
      : `${scope}: do not adopt them; no ticket is edited or added, the overall review stays findings and the run stays \`needs-decision\`; the Domain Lead records your reason for declining`)
  }
  if (event.run?.stopReason === 'dispatch-failed') {
    act.push(zh
      ? '按上面的失败原因修好后，在这个对话里回复继续；领域主责重新授权或重试这次 run（不需要改票）'
      : 'fix the failure above, then reply in this chat to continue; the Domain Lead re-authorizes or retries this run (no ticket needs to change)')
    decline.push(zh
      ? '不重试这次 run：保持停止，不派发 Worker，也不改票'
      : 'do not retry this run: it stays stopped, no Worker is dispatched and no ticket changes')
  }
  return { act, decline }
}

/** A ticket reference used inside a reply option, with the id in inline code. */
function optionTicketRef(ticket: NotifyEvent['tickets'][number], language: HostLanguage): string {
  const title = ticket.title?.trim() ?? ''
  const zh = language === 'zh'
  const id = `\`${ticket.id}\``
  const name = title === '' ? id : (zh ? `${id}（${title}）` : `${id} (${title})`)
  return zh ? `票 ${name}` : `ticket ${name}`
}

/** What picking option 1 means for a blocked ticket of one cause. */
function blockedOptionConsequence(
  ticket: NotifyEvent['tickets'][number],
  language: HostLanguage,
): string {
  const zh = language === 'zh'
  if (ticket.blockedCause === 'integration-conflict') {
    return zh
      ? '冲突解决后票回到 `review` 继续集成与验证'
      : 'once resolved the ticket returns to `review` for integration and verification'
  }
  if (ticket.blockedCause === 'verification-failed') {
    return zh
      ? '验证通过后票进入 `done`'
      : 'a passing verification moves the ticket to `done`'
  }
  if (ticket.blockedCause === 'prerequisite-dropped') {
    return zh
      ? '重新定义会让票重新可调度，或取消它让它进入 `dropped`'
      : 'redefining the ticket makes it schedulable again; cancelling it moves it to `dropped`'
  }
  return zh
    ? '处置记录后票离开 `blocked` 并继续后续流程'
    : 'after the disposition is recorded the ticket leaves `blocked` and continues down the pipeline'
}

/** A bullet list of what a grouped Markdown message asks a human / Domain Lead to do. */
function markdownActionBullets(events: readonly NotifyEvent[], language: HostLanguage): string[] {
  const zh = language === 'zh'
  const bullets: string[] = []
  for (const event of events) {
    if (event.kind === 'run.completed' || event.kind === 'batch.advanced') continue
    if (event.kind === 'run.needs-human') {
      const steps = needsHumanTodoSteps(event, language)
      if (steps.length === 0) {
        pushUnique(bullets, zh ? '请查看上面的详情并在对话里回复。' : 'review the detail above and reply in this chat.')
      }
      for (const step of steps) pushUnique(bullets, sentenceEnd(step, language))
      continue
    }
    pushUnique(bullets, sentenceEnd(whatToDo(event, language), language))
  }
  if (bullets.length === 0) bullets.push(zh ? '以上事件均无需处理。' : 'nothing to do for these events.')
  return bullets
}

/** Append a value once, keeping first-seen order. */
function pushUnique(target: string[], value: string): void {
  if (!target.includes(value)) target.push(value)
}

/** End one sentence with the language's full stop unless it already has one. */
function sentenceEnd(text: string, language: HostLanguage): string {
  const trimmed = text.trim()
  if (/[。.!?！？]$/u.test(trimmed)) return trimmed
  return `${trimmed}${language === 'zh' ? '。' : '.'}`
}

/** Uppercase the first character of an English sentence start. */
function capitalizeFirst(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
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
  const markdown = list.some(isNeedsHuman)
  const features = featureNames(list)
  const scope = features.join(zh ? '、' : ', ')
  const title = zh
    ? `[Superagent 进度汇总] ${scope} 有 ${list.length} 件事`
    : `[Superagent progress summary] ${scope} has ${list.length} event(s)`
  const intro = zh
    ? `这个 feature 在合并窗口内发生了 ${list.length} 件事：`
    : `This feature produced ${list.length} event(s) inside the coalescing window:`
  const lines: string[] = [
    markdown ? `## ${title}` : title,
    '',
    markdown ? `**${intro}**` : intro,
  ]
  for (const event of list) lines.push(`- ${eventSummary(event, language)}`)
  lines.push('')
  if (markdown) {
    lines.push(zh ? '**需要你做什么：**' : '**What you need to do:**')
    for (const bullet of markdownActionBullets(list, language)) lines.push(`- ${bullet}`)
    lines.push(...markdownReplyOptions(list, language))
    lines.push(zh
      ? `入口：${entryHint(list[0], language, true)}`
      : `Entry: ${entryHint(list[0], language, true)}`)
  } else {
    lines.push(zh
      ? `需要你做什么：${groupAction(list, language)}`
      : `What you need to do: ${groupAction(list, language)}`)
    lines.push(zh
      ? `入口：${entryHint(list[0], language)}`
      : `Entry: ${entryHint(list[0], language)}`)
  }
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
  const markdown = list.some(isNeedsHuman)
  const groups = groupByFeature(list)
  const scope = [...groups.values()].map(group => group[0].feature).join(zh ? '、' : ', ')
  const title = zh
    ? `[Superagent 事件摘要] ${scope} · ${list.length} 条事件`
    : `[Superagent event digest] ${scope} · ${list.length} event(s)`
  const lines: string[] = [
    markdown ? `## ${title}` : title,
    '',
    zh
      ? `另有 ${list.length} 条事件被折叠为这一条摘要，没有逐条发送。`
      : `${list.length} more event(s) were folded into this single digest instead of being sent one by one.`,
    '',
  ]
  for (const group of groups.values()) {
    const feature = group[0].feature
    const heading = zh ? `feature ${feature}（${group.length} 条）：` : `feature ${feature} (${group.length}):`
    lines.push(markdown ? `**${heading}**` : heading)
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
    if (markdown) {
      lines.push(zh ? '**需要你做什么：**' : '**What you need to do:**')
      for (const bullet of markdownActionBullets(actionable, language)) lines.push(`- ${bullet}`)
    } else {
      lines.push(zh
        ? `需要你做什么：${groupAction(actionable, language)}`
        : `What you need to do: ${groupAction(actionable, language)}`)
    }
  }
  if (markdown) lines.push(...markdownReplyOptions(list, language))
  lines.push(markdown
    ? (zh ? `入口：${entryHint(list[0], language, true)}` : `Entry: ${entryHint(list[0], language, true)}`)
    : (zh ? `入口：${entryHint(list[0], language)}` : `Entry: ${entryHint(list[0], language)}`))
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

/**
 * The "what happened" facts of one needs-human event, one item per fact.
 *
 * Shared by the Markdown bullet list and the plain summary in grouped
 * messages, so the two shapes never drift apart.
 */
function needsHumanHappenedParts(event: NotifyEvent, language: HostLanguage): string[] {
  const zh = language === 'zh'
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
  return parts
}

function whatHappened(event: NotifyEvent, language: HostLanguage): string {
  const zh = language === 'zh'
  if (event.kind === 'run.needs-human') {
    const parts = needsHumanHappenedParts(event, language)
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

/**
 * The concrete next steps of one needs-human event, one item per ticket or
 * event-level fact. The Markdown bullet list and the plain group summary both
 * use this list.
 */
function needsHumanTodoSteps(event: NotifyEvent, language: HostLanguage): string[] {
  const zh = language === 'zh'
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
  return steps
}

function whatToDo(event: NotifyEvent, language: HostLanguage): string {
  const zh = language === 'zh'
  if (event.kind === 'run.needs-human') {
    const steps = needsHumanTodoSteps(event, language)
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

function entryHint(event: NotifyEvent, language: HostLanguage, code = false): string {
  const first = event.tickets[0]
  const path = first?.file === undefined || first.file.trim() === ''
    ? join(event.workspace, '.scratch', event.feature)
    : join(event.workspace, first.file)
  const shown = code ? `\`${path}\`` : path
  return language === 'zh'
    ? `${shown}（也可直接回复这里）`
    : `${shown} (or just reply in this chat)`
}
