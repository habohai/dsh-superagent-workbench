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
 * Every template is Feishu Markdown (needs-human-notifications/07): a single
 * event always carries a `##` heading, bold fact labels, a list and inline
 * code; coalesced and digest messages always carry a heading, bold event
 * labels, a list and a bold "what you need to do" section.
 *
 * {@link renderNotification} renders one event. A `run.completed` event is the
 * delivery result (human-friendly-notifications/04): the Domain Lead's written
 * title and one-sentence summary plus two fixed lines (the overall review
 * passed, no action needed). It never carries a feature directory name, a
 * ticket id, a status list, a count or an automatic summary, and it is always
 * its own message: the grouped renderers below reject it. A
 * `run.orchestrator-failed` event is a short alert (what happened / what you
 * need to do), not a four-line decision card. A `run.lifecycle` event
 * (feishu-human-loop/01) is a plain, button-less milestone message: a pure
 * progress notice for a started / completed run, or an interrupt notice for a
 * stopped / needs-decision run that says what happened, that the Domain Lead
 * is handling it and that a decision card follows when a human decision is
 * needed. Its `findings` phase (feishu-human-loop/02) is the same plain,
 * button-less interrupt for a new overall-review findings conclusion: what
 * happened (the review recorded findings, with the cycle when known), that the
 * Domain Lead is handling it first and that a context-rich decision card
 * follows only when a person's decision is needed.
 *
 * A `run.needs-human` event is Feishu Markdown with a one-screen summary
 * (needs-human-notifications/04):
 *
 * - the heading names the feature once;
 * - every ticket is one line, `id · title — state: one-sentence cause`, where
 *   the cause comes from `blockedCause` and the first sentence of
 *   `lastExecutionSummary` (truncated); unresolved items and the raw execution
 *   summary stay in the ticket;
 * - the next step is at most one sentence, preferring `lastExecutionContinuation`
 *   and falling back to the state-specific suggestion;
 * - the reply block is the one-line `1 / 2 / 3` choice plus one short
 *   consequence per option (act on the suggestion / decline / hold).
 *
 * Coalesced and digest messages reuse those same compact lines, next step and
 * reply block. No template emits a local path, an entry link or a Markdown
 * table (Feishu `post` cannot render tables). `notification-send.ts` re-exports
 * the three renderers so existing imports keep working.
 *
 * A major repair request (human-friendly-notifications/06) reuses that exact
 * shape: `writtenHumanRequest` returns its written title and four lines, so the
 * Markdown body, the coalesced/digest lines and the card are the same for both
 * sources and no technical field is ever rendered.
 *
 * All templates are deterministic in the Host language (`zh` or `en`) and
 * never depend on a model. Facts (ticket titles, feature names, cause text)
 * are rendered verbatim; nothing here decides whether a message should be sent.
 */

import type { HostLanguage } from './host-language.js'
import type { HumanDecisionDetailFacts } from './human-decisions.js'
import { writtenHumanRequest } from './notification-events.js'
import type {
  NotificationWrittenRequest,
  NotifyEvent,
} from './notification-events.js'

/** Longest one-sentence cause shown in a needs-human ticket line. */
const NEEDS_HUMAN_REASON_LIMIT = 88
/** Longest continuation / suggestion shown as a needs-human next step. */
const NEEDS_HUMAN_STEP_LIMIT = 100
/** Longest dispatch-failed detail shown inline in a needs-human message. */
const NEEDS_HUMAN_DETAIL_LIMIT = 160

/** The four fixed labels of a human decision request, in one language. */
export interface HumanDecisionLineLabels {
  decide: string
  whyNow: string
  recommendation: string
  howToReply: string
}

/**
 * The fixed four-line labels of a human decision request.
 *
 * The Markdown message, the grouped digest and the interactive card all read
 * this one source, so the four lines read identically everywhere.
 * @param language - Host output language.
 * @returns the four labels, each already ending in its colon.
 */
export function humanDecisionLineLabels(language: HostLanguage): HumanDecisionLineLabels {
  const zh = language === 'zh'
  return {
    decide: zh ? '要你决定什么：' : 'What you need to decide:',
    whyNow: zh ? '为什么现在需要你：' : 'Why this needs you now:',
    recommendation: zh ? '我的建议：' : 'My recommendation:',
    howToReply: zh ? '你可以怎么回：' : 'How you can reply:',
  }
}

/** One selectable outcome of an actionable needs-human card item. */
export type NeedsHumanCardChoiceKey = 'act' | 'decline' | 'hold'

/**
 * One actionable needs-human item with the complete meaning of every choice.
 *
 * The card renderer (needs-human-notifications/06) turns each item into one
 * row of three buttons; the identical `texts` are also the semantics injected
 * into the controller session when a button is clicked.
 */
export interface NeedsHumanActionItem {
  /** Stable per-event item key: `ticket:<id>`, `review:findings` or `run:dispatch-failed`. */
  key: string
  /** What the item refers to. */
  kind: 'ticket' | 'review-findings' | 'dispatch-failed'
  /** Ticket id for a ticket item; absent for review findings and dispatch failures. */
  ticketId?: string
  /** Short label used to tell items apart when there is more than one. */
  shortLabel: string
  /** The full sentence each choice means, in Host language. */
  texts: Record<NeedsHumanCardChoiceKey, string>
}

/** The 04 wording a needs-human card reuses, plus one action item per button row. */
export interface NeedsHumanCardContent {
  /** The 04 heading, without its Markdown `##` marker. */
  title: string
  /** The 04 one-line-per-ticket reason rows (without their `- ` prefixes). */
  rows: string[]
  /** The raw 04 next-step sentence (before punctuation / bold label). */
  nextStep: string
  /** The complete 04 `**Next step:** …` Markdown line. */
  nextStepLine: string
  /** Every actionable item of this event; empty means no button should be drawn. */
  items: NeedsHumanActionItem[]
}

/**
 * Render one written human request: a needs-decision escalation
 * (human-friendly-notifications/02) or an open major repair request
 * (human-friendly-notifications/06).
 *
 * The message is exactly the written title plus four lines: what you need to
 * decide, why this needs you now, my recommendation and how you can reply. No
 * ticket id, Worker, UUID, stack trace or tool name is emitted, and the stored
 * source / detail data is not rendered at all. The four labels are fixed copy in
 * the Host language; the four values are verbatim.
 * @param decision - the written request facts.
 * @param language - Host output language.
 * @returns the message body: a heading and four lines.
 */
export function renderHumanDecisionNotification(
  decision: NotificationWrittenRequest,
  language: HostLanguage,
): string {
  const labels = humanDecisionLineLabels(language)
  const lines: string[] = [`## ${decision.title}`, '']
  lines.push(`**${labels.decide}** ${decision.decide}`)
  lines.push(`**${labels.whyNow}** ${decision.whyNow}`)
  lines.push(`**${labels.recommendation}** ${decision.recommendation}`)
  lines.push(`**${labels.howToReply}** ${decision.howToReply}`)
  return `${lines.join('\n')}\n`
}

/** The header title and bullet body of a human-decision detail view. */
export interface HumanDecisionDetailParts {
  /** Header title of the detail message: `<written title> · 详情 / details`. */
  title: string
  /** The detail bullets, without the Markdown heading. */
  body: string
}

/**
 * Split the human-decision detail into the header title and the bullet body.
 *
 * The text fallback and the Card 2.0 detail view need the same facts; only the
 * heading placement differs (Markdown heading vs. card header).
 * @param facts - the written request plus whatever detail data is readable.
 * @param language - Host output language.
 * @returns the localized detail title and its bullet body.
 */
export function humanDecisionDetailParts(
  facts: HumanDecisionDetailFacts,
  language: HostLanguage,
): HumanDecisionDetailParts {
  const zh = language === 'zh'
  const lines: string[] = []
  if (facts.task === undefined) {
    // A conversation question belongs to no ticket: the detail view says where
    // it came from instead of inventing a ticket number.
    lines.push(`- **${zh ? '来源：' : 'Source:'}** ${zh ? '会话里的提问' : 'a question asked in the conversation'}`)
  } else {
    const authorization = facts.kind === 'authorization'
    const ticket = facts.sourceTitle === undefined
      ? `\`${facts.task}\``
      : `\`${facts.task}\` — ${facts.sourceTitle}`
    const scopeLabel = authorization
      ? (zh ? '适用范围：' : 'Scope:')
      : (zh ? '票号：' : 'Ticket:')
    lines.push(`- **${scopeLabel}** ${ticket}`)
  }
  lines.push(`- **${zh ? '原因：' : 'Why:'}** ${facts.whyNow}`)
  lines.push(`- **${zh ? '我的建议：' : 'My recommendation:'}** ${facts.recommendation}`)
  const record = humanDecisionRecordRows(facts, language)
  if (record.length === 0) {
    lines.push(zh
      ? '- **处理记录：** 这条请求还没有执行记录。'
      : '- **Handling record:** this request has no execution record yet.')
  } else {
    lines.push(`- **${zh ? '处理记录：' : 'Handling record:'}**`)
    for (const row of record) lines.push(`  - ${row}`)
  }
  lines.push(`- **${zh ? '你可以怎么回：' : 'How you can reply:'}** ${facts.howToReply}`)
  return {
    title: `${facts.title}${zh ? ' · 详情' : ' · details'}`,
    body: `${lines.join('\n')}\n`,
  }
}

/**
 * Render the detailed version a "see details" card button sends
 * (human-friendly-notifications/03).
 *
 * @param facts - the written request plus whatever detail data is readable.
 * @param language - Host output language.
 * @returns a Feishu Markdown message whose first heading is the post title.
 */
export function renderHumanDecisionDetail(
  facts: HumanDecisionDetailFacts,
  language: HostLanguage,
): string {
  const parts = humanDecisionDetailParts(facts, language)
  return `## ${parts.title}\n\n${parts.body}`
}

/** The handling-record bullets of one detail message, when any are known. */
function humanDecisionRecordRows(
  facts: HumanDecisionDetailFacts,
  language: HostLanguage,
): string[] {
  const details = facts.details
  if (details === undefined) return []
  const zh = language === 'zh'
  const rows: string[] = []
  if (details.note !== undefined) {
    rows.push(zh ? `补充说明：${details.note}` : `note: ${details.note}`)
  }
  if (details.scope !== undefined && details.scope.length > 0) {
    // The authorization request's ready Tasks: detail data, never a line of
    // the four-line message (human-friendly-notifications/05).
    rows.push(zh
      ? `授权范围：${details.scope.join('；')}`
      : `scope: ${details.scope.join('; ')}`)
  }
  if (details.lastExecution !== undefined) {
    const entry = `#${details.lastExecution}${details.lastExecutionStatus === undefined ? '' : ` ${details.lastExecutionStatus}`}`
    rows.push(zh
      ? `最近一次执行：${entry}${details.summary === undefined ? '' : ` — ${details.summary}`}`
      : `latest execution: ${entry}${details.summary === undefined ? '' : ` — ${details.summary}`}`)
  } else if (details.summary !== undefined) {
    rows.push(zh ? `摘要：${details.summary}` : `summary: ${details.summary}`)
  }
  if (details.unresolved !== undefined && details.unresolved.length > 0) {
    rows.push(zh
      ? `未解决：${details.unresolved.join('；')}`
      : `unresolved: ${details.unresolved.join('; ')}`)
  }
  if (details.needs !== undefined && details.needs.length > 0) {
    rows.push(zh
      ? `需要你：${details.needs.join('；')}`
      : `needs you: ${details.needs.join('; ')}`)
  }
  if (details.continuation !== undefined) {
    rows.push(zh ? `后续建议：${details.continuation}` : `continuation: ${details.continuation}`)
  }
  return rows
}

/**
 * Render one event as a self-contained Feishu Markdown message.
 *
 * The heading, bold fact labels, list and inline code (the feature, ticket ids
 * and state tokens) let the gateway render a `post`; a missing or blank
 * optional summary sentence simply leaves the plain template. The template
 * always states the feature, what happened and what a human must do (or that
 * nothing is required); `zh` and `en` have their own copy. Ticket text
 * (titles) is rendered verbatim. No template appends a local entry path.
 * @param event - the detected event.
 * @param language - Host output language.
 * @returns the message body.
 */
export function renderNotification(
  event: NotifyEvent,
  language: HostLanguage,
  summary?: string,
): string {
  switch (event.kind) {
    case 'run.needs-human': {
      // Every production needs-human event carries a written request (a DL
      // escalation or an open major repair request); a legacy snapshot without
      // one keeps the 04 ticket template.
      const written = writtenHumanRequest(event)
      return written === undefined
        ? renderNeedsHumanNotification(event, language)
        : renderHumanDecisionNotification(written, language)
    }
    case 'run.completed':
      return renderDeliveryNotification(event, language)
    case 'run.orchestrator-failed':
      return renderOrchestratorFailureAlert(event, language)
    case 'run.lifecycle':
      return renderRunLifecycleNotification(event, language)
  }
}

/**
 * Render one feature's delivery result as exactly three lines
 * (human-friendly-notifications/04).
 *
 * The heading and the first line are the Domain Lead's written title and
 * summary, verbatim. The other two lines are fixed copy: the overall review
 * passed and no human action is needed. Nothing here re-reads tickets, counts
 * events or names the feature directory, so the message cannot leak an
 * internal name, a ticket id, a status list or a statistic. A missing written
 * record is not renderable: detection never emits such an event and this
 * renderer refuses it instead of inventing a fallback.
 * @param event - a `run.completed` event carrying the written delivery facts.
 * @param language - Host output language.
 * @returns the three-line message body.
 */
export function renderDeliveryNotification(event: NotifyEvent, language: HostLanguage): string {
  if (event.kind !== 'run.completed') {
    throw new TypeError(
      `superagent-workbench: a delivery message requires a run.completed event, got ${JSON.stringify(event.kind)}.`,
    )
  }
  const delivery = event.delivery
  if (delivery === undefined) {
    throw new TypeError(
      'superagent-workbench: a delivery message requires the Domain Lead\'s written title and summary; '
        + 'none was recorded, so no delivery message is sent.',
    )
  }
  const zh = language === 'zh'
  const title = requireWrittenText(delivery.title, 'delivery title')
  const summary = requireWrittenText(delivery.summary, 'delivery summary')
  return [
    `## ${title}`,
    '',
    `**${zh ? '交付了什么：' : 'What was delivered:'}** ${summary}`,
    `**${zh ? '结果如何：' : 'The result:'}** ${zh ? '整体验收通过。' : 'the overall review passed.'}`,
    `**${zh ? '是否需要人操作：' : 'Do you need to do anything:'}** ${zh ? '无需处理。' : 'nothing to do.'}`,
    '',
  ].join('\n')
}

/**
 * Render one system-level orchestrator failure as a short alert
 * (human-friendly-notifications/04).
 *
 * Two lines only: what happened and what the person should do. It is not a
 * four-line decision request and does not list tickets or statistics; the
 * recorded failure message is the "what happened" fact. Quiet hours and the
 * phone layout apply exactly as to every other notification.
 * @param event - a `run.orchestrator-failed` event.
 * @param language - Host output language.
 */
export function renderOrchestratorFailureAlert(event: NotifyEvent, language: HostLanguage): string {
  const zh = language === 'zh'
  const detail = compactText(event.orchestratorFailure?.message)
  const what = detail === ''
    ? (zh ? '编排者未能启动或完成这次运行。' : 'the orchestrator could not start or finish this run.')
    : detail
  const action = zh
    ? '请到「待你处理」确认原因后重新授权或重试 run；也可以直接在这个对话里回一句你的决定。'
    : 'open "waiting for you", confirm the cause, then re-authorize or retry the run; '
      + 'you can also reply in this chat with your decision.'
  return [
    `## ${zh ? '[Superagent 编排者失败]' : '[Superagent orchestrator failed]'}`,
    '',
    `**${zh ? '出了什么事：' : 'What happened:'}** ${sentenceEnd(what, language)}`,
    `**${zh ? '需要你做什么：' : 'What you need to do:'}** ${action}`,
    '',
  ].join('\n')
}

/**
 * Render one `run.lifecycle` key milestone as a plain, button-less Feishu
 * Markdown message (feishu-human-loop/01).
 *
 * `started` and `completed` are pure progress: what happened plus that the
 * Domain Lead is carrying on. `stopped` and `needs-decision` are interrupt
 * notices: they name what happened (the recorded stop reason and readable
 * detail when present), say the Domain Lead is handling it, and promise a
 * separate decision card with context only when a person's decision is needed.
 * The message never carries buttons or a card action; the stop detail is
 * collapsed to one trimmed line and bounded so a long raw error cannot flood
 * the chat.
 * @param event - a `run.lifecycle` event.
 * @param language - Host output language.
 * @returns the message body: a heading plus fixed-label lines.
 */
export function renderRunLifecycleNotification(event: NotifyEvent, language: HostLanguage): string {
  if (event.kind !== 'run.lifecycle') {
    throw new TypeError(
      `superagent-workbench: a run milestone message requires a run.lifecycle event, got ${JSON.stringify(event.kind)}.`,
    )
  }
  const phase = event.lifecycle?.phase
  if (phase !== 'started' && phase !== 'completed' && phase !== 'stopped' && phase !== 'needs-decision'
    && phase !== 'findings') {
    throw new TypeError(
      `superagent-workbench: cannot render the run.lifecycle phase ${JSON.stringify(phase)}.`,
    )
  }
  const zh = language === 'zh'
  const feature = compactText(event.feature)
  const heading = zh ? zhTitle(event) : enTitle(event)
  const stopReason = compactText(event.lifecycle?.stopReason)
  const detail = truncateText(compactText(event.lifecycle?.detail), NEEDS_HUMAN_DETAIL_LIMIT)
  const lines: string[] = [`## ${heading}`, '']
  if (phase === 'started') {
    lines.push(zh
      ? `**发生了什么：** feature \`${feature}\` 的 run 已经开始运行。`
      : `**What happened:** the run for feature \`${feature}\` has started.`)
    lines.push(zh
      ? '**DL 正在处理：** 领域主责（DL）会继续推进这次 run；需要你拍板时会另发带前因后果的决策卡。'
      : '**The Domain Lead is handling it:** the Domain Lead is carrying this run forward; if your decision is needed, a separate decision card with the context will follow.')
  } else if (phase === 'completed') {
    lines.push(zh
      ? `**发生了什么：** feature \`${feature}\` 的 run 已经完成。`
      : `**What happened:** the run for feature \`${feature}\` has completed.`)
    lines.push(zh
      ? '**DL 正在处理：** 领域主责（DL）会继续收尾并给出交付说明；需要你拍板时会另发带前因后果的决策卡。'
      : '**The Domain Lead is handling it:** the Domain Lead is wrapping up and will provide the delivery note; if your decision is needed, a separate decision card with the context will follow.')
  } else if (phase === 'findings') {
    // The overall-review findings interrupt (feishu-human-loop/02): what
    // happened is the review conclusion (with the cycle when known), then the
    // same promise as every interrupt — the Domain Lead handles it first and a
    // context-rich decision card follows only when a person must decide.
    const cycle = event.lifecycle?.cycle
    const cycleLabel = cycle === undefined
      ? ''
      : (zh ? `（第 ${cycle} 轮）` : ` (cycle ${cycle})`)
    const stopContext = stopReason === '' && detail === ''
      ? ''
      : (zh
        ? `另外，这次 run 也已经停住${stopReason === '' ? '' : `（原因：\`${stopReason}\`）`}${detail === '' ? '。' : `：${detail}。`}`
        : ` The run also stopped for another reason${stopReason === '' ? '' : ` (reason: \`${stopReason}\`)`}${detail === '' ? '.' : `: ${detail}.`}`)
    lines.push(zh
      ? `**发生了什么：** feature \`${feature}\` 的整体评审${cycleLabel}结论为 findings，还有问题需要处理，这次 run 还不能交付。${stopContext}`
      : `**What happened:** the overall review${cycleLabel} for feature \`${feature}\` recorded findings: there are still issues to address, so this run cannot be delivered yet.${stopContext}`)
    lines.push(zh
      ? '**DL 正在处理：** 领域主责（DL）会先处理这些 findings（改票、补票或安排返工）；需要你决定时会另发带前因后果的决策卡，请留意后续消息。'
      : '**The Domain Lead is handling it:** the Domain Lead is looking into these findings first (editing or adding tickets, or arranging the rework); if your decision is needed, a separate decision card with the context will follow.')
  } else {
    const label = phase === 'needs-decision'
      ? (zh ? '停在待决定状态（`needs-decision`）' : 'stopped at `needs-decision`')
      : (zh ? '已经停住（`stopped`）' : 'stopped (`stopped`)')
    const reason = stopReason === ''
      ? ''
      : (zh ? `，原因：\`${stopReason}\`` : `, reason: \`${stopReason}\``)
    const detailLine = detail === ''
      ? ''
      : (zh ? `：${detail}` : `: ${detail}`)
    lines.push(zh
      ? `**发生了什么：** feature \`${feature}\` 的 run ${label}${reason}${detailLine}。`
      : `**What happened:** the run for feature \`${feature}\` ${label}${reason}${detailLine}.`)
    lines.push(zh
      ? '**DL 正在处理：** 领域主责（DL）会先处理这次停住；需要你决定时会另发带前因后果的决策卡，请留意后续消息。'
      : '**The Domain Lead is handling it:** the Domain Lead is looking into this stop first; if your decision is needed, a separate decision card with the context will follow.')
  }
  lines.push('')
  return lines.join('\n')
}

/**
 * Render one `run.needs-human` event as a compact Feishu Markdown message.
 *
 * The heading, bold labels, bullet list and inline code make the gateway's
 * `decideReply` route the text to a Feishu `post` message. The concise
 * summary keeps the full reasoning in the ticket: one line per ticket, one
 * next-step sentence and three short reply consequences.
 */
function renderNeedsHumanNotification(event: NotifyEvent, language: HostLanguage): string {
  const zh = language === 'zh'
  const lines: string[] = [`## ${zh ? zhTitle(event) : enTitle(event)}`, '']
  const rows = needsHumanRows(event, language)
  if (rows.length === 0) {
    lines.push(`- ${zh ? '这个 feature 需要人处理。' : 'this feature needs a human.'}`)
  } else {
    for (const row of rows) lines.push(`- ${row}`)
  }
  lines.push('')
  lines.push(needsHumanNextStepLine(event, language))
  lines.push(...markdownReplyOptions([event], language))
  return `${lines.join('\n')}\n`
}

/** The 04 `**Next step:** …` line (used by both the Markdown and the card). */
function needsHumanNextStepLine(event: NotifyEvent, language: HostLanguage): string {
  return language === 'zh'
    ? `**下一步：** ${sentenceEnd(needsHumanNextStep(event, language), language)}`
    : `**Next step:** ${sentenceEnd(needsHumanNextStep(event, language), language)}`
}

/**
 * The structured content a `run.needs-human` card reuses from ticket 04.
 *
 * It deliberately returns the same title, ticket/review/dispatch rows and next
 * step as the Markdown renderer. `items` adds the actionable rows the card
 * renders as three buttons each: blocked / needs-decision / failed / draft
 * tickets, review findings and a dispatch-failed run each count as one item.
 * The Chinese and English choice sentences below are the FULL semantics the
 * callback injects into the controller session (never just the button label).
 */
export function needsHumanCardContent(event: NotifyEvent, language: HostLanguage): NeedsHumanCardContent {
  const items: NeedsHumanActionItem[] = []
  for (const ticket of event.tickets) {
    const texts = ticketCardChoiceTexts(ticket, language)
    if (texts === undefined) continue
    items.push({
      key: `ticket:${ticket.id}`,
      kind: 'ticket',
      ticketId: ticket.id,
      shortLabel: ticket.id,
      texts,
    })
  }
  if (event.review?.verdict === 'findings') {
    items.push({
      key: 'review:findings',
      kind: 'review-findings',
      shortLabel: language === 'zh' ? '整体评审 findings' : 'overall review findings',
      texts: { ...reviewReplyDetails(event.review.cycle, language), hold: holdChoiceText(language) },
    })
  }
  if (event.run?.stopReason === 'dispatch-failed') {
    items.push({
      key: 'run:dispatch-failed',
      kind: 'dispatch-failed',
      shortLabel: 'dispatch-failed',
      texts: { ...dispatchReplyDetails(language), hold: holdChoiceText(language) },
    })
  }
  return {
    title: language === 'zh' ? zhTitle(event) : enTitle(event),
    rows: needsHumanRows(event, language),
    nextStep: needsHumanNextStep(event, language),
    nextStepLine: needsHumanNextStepLine(event, language),
    items,
  }
}

/** The generic option-3 meaning, identical in the Markdown block and every card item. */
function holdChoiceText(language: HostLanguage): string {
  return language === 'zh'
    ? '保持现状，不改票、不重跑、不重新评审；同一状态不会重复提醒。'
    : 'keep the current state — no ticket change, no rerun, no new review; the same state will not remind again.'
}

/** One ticket's act / decline semantics, or undefined when the ticket is not actionable. */
function ticketCardChoiceTexts(
  ticket: NotifyEvent['tickets'][number],
  language: HostLanguage,
): Record<NeedsHumanCardChoiceKey, string> | undefined {
  const details = ticketReplyDetails(ticket, language)
    ?? (ticket.execution === 'failed' ? failedTicketReplyDetails(language) : undefined)
  if (details === undefined) return undefined
  return { ...details, hold: holdChoiceText(language) }
}

/** A failed ticket's retry / decline semantics, which ticket 04's reply block does not list. */
function failedTicketReplyDetails(language: HostLanguage): { act: string; decline: string } {
  const zh = language === 'zh'
  return {
    act: zh
      ? '确认失败原因已修后，由领域主责用 `superagent_task` 的 `retry` 写入 reason 与 evidence，票回到 `pending` 重新调度'
      : 'after confirming the failure cause is fixed, have the Domain Lead `retry` with `superagent_task` (`reason` + `evidence`); the ticket returns to `pending` to be scheduled again',
    decline: zh
      ? '不重试，由领域主责用 `superagent_task` 的 `cancel` 取消（进入 `dropped`，不再派发）'
      : 'do not retry; have the Domain Lead `cancel` it (`dropped`); it is not dispatched again',
  }
}

/** Whether the event kind is the needs-human kind that carries the 04 reply options. */
function isNeedsHuman(event: NotifyEvent): boolean {
  return event.kind === 'run.needs-human'
}

/**
 * The closing reply block of a needs-human message (needs-human-notifications/04).
 *
 * One header line states the three choices; each option is one short sentence
 * saying what happens if the person picks it. The details still come from this
 * message's events (ticket cause / review findings / failed dispatch), but the
 * block no longer repeats ticket titles or the long per-ticket explanations.
 * @returns lines to append (starting with a blank separator), or an empty
 * array when the message has no needs-human event.
 */
function markdownReplyOptions(events: readonly NotifyEvent[], language: HostLanguage): string[] {
  const zh = language === 'zh'
  // A decision request already carries its own written reply line; the generic
  // 1 / 2 / 3 block belongs to the legacy ticket template only.
  const human = events.filter(event => isNeedsHuman(event) && writtenHumanRequest(event) === undefined)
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
    acts.push(zh ? '按上面的下一步处理。' : 'act on the next step above.')
  }
  if (declines.length === 0) {
    declines.push(zh ? '不按建议处理，由领域主责按你的说明处置。' : 'decline the suggestion; the Domain Lead handles it as you describe.')
  }
  const lines: string[] = ['', zh
    ? '**回复选项**：回复 `1` 按建议 / `2` 拒绝 / `3` 挂起'
    : '**Reply options**: reply `1` to act on the suggestion / `2` to decline / `3` to hold']
  lines.push(zh
    ? `1. **按建议处理**：${acts.join('')}`
    : `1. **Act on the suggestion**: ${acts.join(' ')}`)
  lines.push(zh
    ? `2. **拒绝**：${declines.join('')}`
    : `2. **Decline**: ${declines.join(' ')}`)
  lines.push(zh
    ? '3. **挂起**：保持现状，不改票、不重跑、不重新评审；同一状态不会重复提醒。'
    : '3. **Hold**: keep the current state — no ticket change, no rerun, no new review; the same state will not remind again.')
  return lines
}

/**
 * What option 1 (act on the suggestion) and option 2 (decline) mean for one
 * needs-human event, one short sentence per affected fact. Shapes: blocked /
 * needs-decision / draft tickets, overall review findings, and a dispatch-failed
 * run (whose option 1 includes re-authorising or retrying the run).
 *
 * The semantics match the previous long-form details; only the wording is
 * trimmed and the ticket title reference is dropped (the ticket line above
 * already names the ticket).
 */
function needsHumanReplyDetails(
  event: NotifyEvent,
  language: HostLanguage,
): { act: string[]; decline: string[] } {
  const act: string[] = []
  const decline: string[] = []
  for (const ticket of event.tickets) {
    const details = ticketReplyDetails(ticket, language)
    if (details === undefined) continue
    act.push(details.act)
    decline.push(details.decline)
  }
  if (event.review?.verdict === 'findings') {
    const details = reviewReplyDetails(event.review.cycle, language)
    act.push(details.act)
    decline.push(details.decline)
  }
  if (event.run?.stopReason === 'dispatch-failed') {
    const details = dispatchReplyDetails(language)
    act.push(details.act)
    decline.push(details.decline)
  }
  return { act, decline }
}

/** Option 1 / option 2 semantics for one draft, needs-decision or blocked ticket. */
function ticketReplyDetails(
  ticket: NotifyEvent['tickets'][number],
  language: HostLanguage,
): { act: string; decline: string } | undefined {
  const zh = language === 'zh'
  if (ticket.execution === 'draft') {
    return {
      act: zh
        ? '审阅后用 `superagent_task` 的 `set_execution` 把它定稿为 `pending`，随后进入可调度队列'
        : 'after review, finalise it to `pending` with `superagent_task` `set_execution`; it then becomes schedulable',
      decline: zh
        ? '不定稿，由领域主责用 `superagent_task` 的 `cancel` 取消（进入 `dropped`，不再派发）'
        : 'do not finalise it; have the Domain Lead `cancel` it (`dropped`); it is not dispatched again',
    }
  }
  if (ticket.execution === 'needs-decision') {
    return {
      act: zh
        ? '回答待决问题后由领域主责用 `superagent_task` 的 `answer` 写进票，票回到 `pending` 重跑'
        : 'answer the open question; the Domain Lead records `answer` and the ticket returns to `pending` to rerun',
      decline: zh
        ? '不回答，由领域主责用 `superagent_task` 的 `cancel` 取消（进入 `dropped`，不再派发）'
        : 'do not answer; have the Domain Lead `cancel` it (`dropped`); it is not dispatched again',
    }
  }
  if (ticket.execution === 'blocked') {
    return {
      act: blockedOptionConsequence(ticket, language),
      decline: zh
        ? '不按建议处理，由领域主责用 `superagent_task` 的 `cancel` 取消（进入 `dropped`，不再派发）'
        : 'do not act on the suggestion; have the Domain Lead `cancel` it (`dropped`); it is not dispatched again',
    }
  }
  return undefined
}

/** Option 1 / option 2 semantics for overall review findings. */
function reviewReplyDetails(cycle: number | undefined, language: HostLanguage): { act: string; decline: string } {
  const zh = language === 'zh'
  const scope = zh
    ? (cycle === undefined ? '整体评审 findings' : `整体评审 findings（第 ${cycle} 轮）`)
    : (cycle === undefined ? 'the overall review findings' : `the overall review findings (cycle ${cycle})`)
  return {
    act: zh
      ? `${scope}：改票或补票（新 draft 先定稿），再由领域主责用 \`superagent_review\` 重新记录评审`
      : `${scope}: edit or add tickets (finalise new drafts first), then re-record the review with \`superagent_review\``,
    decline: zh
      ? `${scope}：不采纳，run 停在 \`needs-decision\``
      : `${scope}: do not adopt them; the run stays \`needs-decision\``,
  }
}

/** Option 1 / option 2 semantics for a run that stopped with dispatch-failed. */
function dispatchReplyDetails(language: HostLanguage): { act: string; decline: string } {
  const zh = language === 'zh'
  return {
    act: zh
      ? '按失败原因修好后回复继续；领域主责重新授权或重试这次 run'
      : 'fix the failure, then reply to continue; the Domain Lead re-authorizes or retries the run',
    decline: zh
      ? '不重试，run 保持停止，不派发 Worker'
      : 'do not retry; the run stays stopped and no Worker is dispatched',
  }
}

/** What picking option 1 means for a blocked ticket of one cause. */
function blockedOptionConsequence(
  ticket: NotifyEvent['tickets'][number],
  language: HostLanguage,
): string {
  const zh = language === 'zh'
  if (ticket.blockedCause === 'integration-conflict') {
    return zh
      ? '解冲突后 `requeue_integration`，票回到 `review` 继续集成与验证'
      : 'resolve the conflict and `requeue_integration`; the ticket returns to `review`'
  }
  if (ticket.blockedCause === 'verification-failed') {
    return zh
      ? '`requeue_integration` 重跑验证，通过后票进入 `done`'
      : '`requeue_integration` re-runs verification; a pass moves the ticket to `done`'
  }
  if (ticket.blockedCause === 'prerequisite-dropped') {
    return zh
      ? '重新定义会让票重新可调度，或 `cancel` 让它进入 `dropped`'
      : 'redefine it to make it schedulable again, or `cancel` it (`dropped`)'
  }
  return zh
    ? '按上面的下一步处置，票离开 `blocked` 继续流程'
    : 'follow the next step; the ticket leaves `blocked` and continues'
}

/** A bullet list of what a grouped Markdown message asks a human / Domain Lead to do. */
function markdownActionBullets(events: readonly NotifyEvent[], language: HostLanguage): string[] {
  const zh = language === 'zh'
  const bullets: string[] = []
  for (const event of events) {
    if (event.kind === 'run.completed') continue
    if (event.kind === 'run.needs-human') {
      const written = writtenHumanRequest(event)
      if (written !== undefined) {
        pushUnique(bullets, sentenceEnd(written.howToReply, language))
        continue
      }
      pushUnique(bullets, sentenceEnd(needsHumanNextStep(event, language), language))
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
  const list = requireGroupableEvents(events)
  const zh = language === 'zh'
  const features = featureNames(list)
  const scope = features.join(zh ? '、' : ', ')
  const title = zh
    ? `[Superagent 进度汇总] ${scope} 有 ${list.length} 件事`
    : `[Superagent progress summary] ${scope} has ${list.length} event(s)`
  const intro = zh
    ? `这个 feature 在合并窗口内发生了 ${list.length} 件事：`
    : `This feature produced ${list.length} event(s) inside the coalescing window:`
  const lines: string[] = [`## ${title}`, '', `**${intro}**`, '']
  for (const event of list) lines.push(...groupedEventLines(event, language))
  lines.push('')
  lines.push(zh ? '**需要你做什么：**' : '**What you need to do:**')
  for (const bullet of markdownActionBullets(list, language)) lines.push(`- ${bullet}`)
  lines.push(...markdownReplyOptions(list, language))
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
  const list = requireGroupableEvents(events)
  const zh = language === 'zh'
  const groups = groupByFeature(list)
  const scope = [...groups.values()].map(group => group[0].feature).join(zh ? '、' : ', ')
  const title = zh
    ? `[Superagent 事件摘要] ${scope} · ${list.length} 条事件`
    : `[Superagent event digest] ${scope} · ${list.length} event(s)`
  const lines: string[] = [
    `## ${title}`,
    '',
    zh
      ? `另有 ${list.length} 条事件被折叠为这一条摘要，没有逐条发送。`
      : `${list.length} more event(s) were folded into this single digest instead of being sent one by one.`,
    '',
  ]
  for (const group of groups.values()) {
    const feature = group[0].feature
    const heading = zh ? `feature ${feature}（${group.length} 条）：` : `feature ${feature} (${group.length}):`
    lines.push(heading)
    const shown = group.slice(0, 2)
    for (const event of shown) lines.push(...groupedEventLines(event, language))
    const hidden = group.length - shown.length
    if (hidden > 0) {
      lines.push(zh
        ? `- 该 feature 另有 ${hidden} 条事件被折叠。`
        : `- ${hidden} more event(s) of this feature were folded.`)
    }
    lines.push('')
  }
  lines.push(zh ? '**需要你做什么：**' : '**What you need to do:**')
  for (const bullet of markdownActionBullets(list, language)) lines.push(`- ${bullet}`)
  lines.push(...markdownReplyOptions(list, language))
  return `${lines.join('\n')}\n`
}

/**
 * The list lines for one event in a coalesced message or digest.
 *
 * A needs-human event expands to the same compact ticket / finding lines the
 * single message uses; every other event keeps its original single summary
 * line.
 */
function groupedEventLines(event: NotifyEvent, language: HostLanguage): string[] {
  if (event.kind !== 'run.needs-human') return [`- ${eventSummary(event, language)}`]
  if (writtenHumanRequest(event) !== undefined) return decisionGroupedLines(event, language)
  const rows = needsHumanRows(event, language)
  if (rows.length === 0) {
    return [`- [**${kindLabel(event, language)}**] ${language === 'zh' ? '这个 feature 需要人处理。' : 'this feature needs a human.'}`]
  }
  const label = kindLabel(event, language)
  return rows.map(row => `- [**${label}**] ${row}`)
}

/**
 * One written request inside a coalesced or digest message.
 *
 * The quiet-hours digest is the only grouped shape a request can reach (a human
 * configured the allow list to hold needs-human back at night). It still shows
 * the written title and the four lines, never a ticket fact, so the content
 * survives the digest unchanged.
 */
function decisionGroupedLines(event: NotifyEvent, language: HostLanguage): string[] {
  const decision = writtenHumanRequest(event)
  if (decision === undefined) return []
  const labels = humanDecisionLineLabels(language)
  const label = kindLabel(event, language)
  return [
    `- [**${label}**] ${decision.title}`,
    `  - **${labels.decide}** ${decision.decide}`,
    `  - **${labels.whyNow}** ${decision.whyNow}`,
    `  - **${labels.recommendation}** ${decision.recommendation}`,
    `  - **${labels.howToReply}** ${decision.howToReply}`,
  ]
}

function requireEvents(events: readonly NotifyEvent[]): NotifyEvent[] {
  const list = [...events]
  if (list.length === 0) {
    throw new TypeError('superagent-workbench: rendering a notification group requires at least one event.')
  }
  return list
}

/**
 * A grouped message may not carry a delivery result.
 *
 * A delivery is exactly one three-line message of its own
 * (human-friendly-notifications/04); folding it into a coalesced window or a
 * digest would emit a progress summary and could add a count or another
 * event's facts. The policy never groups one; this guard makes a regression
 * fail its send instead of leaking a merged message.
 */
function requireGroupableEvents(events: readonly NotifyEvent[]): NotifyEvent[] {
  const list = requireEvents(events)
  const delivery = list.find(event => event.kind === 'run.completed')
  if (delivery !== undefined) {
    throw new TypeError(
      'superagent-workbench: a delivery result is always sent as its own three-line message and is never '
        + 'coalesced or digested with other events.',
    )
  }
  return list
}

/** Require one written delivery value; blank text is not renderable. */
function requireWrittenText(value: string | undefined, label: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') {
    throw new TypeError(
      `superagent-workbench: a delivery message requires a non-empty ${label} written by the Domain Lead.`,
    )
  }
  return text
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
  const kind = kindLabel(event, language)
  const tickets = event.tickets.map(ticketLabel).join(zh ? '、' : ', ')
  const suffix = tickets === ''
    ? ''
    : (zh ? `（票：${tickets}）` : ` (tickets: ${tickets})`)
  return `[**${kind}**] ${whatHappened(event, language)}${suffix}`
}

function kindLabel(event: NotifyEvent, language: HostLanguage): string {
  const zh = language === 'zh'
  switch (event.kind) {
    case 'run.needs-human': return zh ? '需要人处理' : 'needs a human'
    case 'run.completed': return zh ? '交付完成' : 'delivery complete'
    case 'run.orchestrator-failed': return zh ? '编排者失败' : 'orchestrator failed'
    case 'run.lifecycle': return lifecycleKindLabel(event.lifecycle?.phase, language)
  }
}

/** The short label of one run milestone phase, shared by summaries and digests. */
function lifecycleKindLabel(phase: string | undefined, language: HostLanguage): string {
  const zh = language === 'zh'
  switch (phase) {
    case 'started': return zh ? 'run 开始' : 'run started'
    case 'completed': return zh ? 'run 完成' : 'run completed'
    case 'stopped': return zh ? 'run 停住' : 'run stopped'
    case 'needs-decision': return zh ? 'run 待决定' : 'run needs a decision'
    case 'findings': return zh ? '整体评审 findings' : 'overall review findings'
    default: return zh ? 'run 进展' : 'run update'
  }
}

function zhTitle(event: NotifyEvent): string {
  switch (event.kind) {
    case 'run.needs-human': return `[Superagent 需要人处理] ${event.feature}`
    case 'run.completed': return `[Superagent 交付完成] ${event.feature}`
    case 'run.orchestrator-failed': return `[Superagent 编排者失败] ${event.feature}`
    case 'run.lifecycle': return `[Superagent ${lifecycleKindLabel(event.lifecycle?.phase, 'zh')}] ${event.feature}`
  }
}

function enTitle(event: NotifyEvent): string {
  switch (event.kind) {
    case 'run.needs-human': return `[Superagent needs a human] ${event.feature}`
    case 'run.completed': return `[Superagent delivery complete] ${event.feature}`
    case 'run.orchestrator-failed': return `[Superagent orchestrator failed] ${event.feature}`
    case 'run.lifecycle': return `[Superagent ${lifecycleKindLabel(event.lifecycle?.phase, 'en')}] ${event.feature}`
  }
}

/**
 * The concise fact rows of one needs-human event: one row per ticket, plus one
 * for overall review findings and one for a dispatch-failed run when present.
 *
 * Only the one-sentence cause is quoted. Unresolved items, the full execution
 * summary and the continuation stay in the ticket.
 */
function needsHumanRows(event: NotifyEvent, language: HostLanguage): string[] {
  const zh = language === 'zh'
  const rows: string[] = []
  for (const ticket of event.tickets) rows.push(needsHumanTicketLine(ticket, language))
  if (event.review?.verdict === 'findings') {
    const cycle = event.review.cycle
    rows.push(zh
      ? `整体评审 findings${cycle === undefined ? '' : `（第 ${cycle} 轮）`}`
      : `overall review findings${cycle === undefined ? '' : ` (cycle ${cycle})`}`)
  }
  if (event.run?.stopReason === 'dispatch-failed') {
    const detail = truncateText(compactText(event.run.detail), NEEDS_HUMAN_DETAIL_LIMIT)
    rows.push(zh
      ? `run 在派发 Worker 前停止（\`dispatch-failed\`）${detail === '' ? '' : `：${detail}`}`
      : `run stopped before dispatching a Worker (\`dispatch-failed\`)${detail === '' ? '' : `: ${detail}`}`)
  }
  return rows
}

/** One ticket as `id · title — state: one-sentence cause`. */
function needsHumanTicketLine(ticket: NotifyEvent['tickets'][number], language: HostLanguage): string {
  const zh = language === 'zh'
  const title = compactText(ticket.title)
  const name = title === '' ? `\`${ticket.id}\`` : `\`${ticket.id}\` · ${title}`
  const status = executionLabel(ticket.execution, language)
  return zh
    ? `${name} — ${status}：${ticketReason(ticket, language)}`
    : `${name} — ${status}: ${ticketReason(ticket, language)}`
}

/**
 * The one-sentence cause of a ticket: the localised `blockedCause` and/or the
 * first sentence of `lastExecutionSummary`, truncated to one screen line.
 * Missing facts fall back to a short state-specific sentence.
 */
function ticketReason(ticket: NotifyEvent['tickets'][number], language: HostLanguage): string {
  const zh = language === 'zh'
  const cause = compactText(ticket.blockedCause)
  const summary = firstSentence(ticket.lastExecutionSummary)
  const parts: string[] = []
  if (cause !== '') parts.push(blockedCauseLabel(cause, language))
  if (summary !== '') parts.push(summary)
  if (parts.length === 0) return missingReason(ticket.execution, language)
  return truncateText(parts.join(zh ? '；' : '; '), NEEDS_HUMAN_REASON_LIMIT)
}

function missingReason(execution: string, language: HostLanguage): string {
  const zh = language === 'zh'
  if (execution === 'draft') return zh ? '等待定稿' : 'awaiting finalisation'
  if (execution === 'needs-decision') return zh ? '等待你的决定' : 'waiting for your decision'
  if (execution === 'blocked') return zh ? '等待人工处置' : 'waiting for a human'
  return zh ? '等待人工处理' : 'waiting for a human'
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
 * The single next-step sentence of one needs-human event.
 *
 * Each ticket prefers the first sentence of its `lastExecutionContinuation`
 * over the state-specific suggestion; event-level facts (dispatch failure,
 * review findings) contribute their own short step. Missing guidance falls
 * back to a short sentence telling the reader where the detail lives.
 */
function needsHumanNextStep(event: NotifyEvent, language: HostLanguage): string {
  const zh = language === 'zh'
  const steps: string[] = []
  for (const ticket of event.tickets) {
    const continuation = firstSentence(ticket.lastExecutionContinuation)
    pushUnique(steps, continuation === ''
      ? ticketNextStep(ticket, language)
      : truncateText(continuation, NEEDS_HUMAN_STEP_LIMIT))
  }
  if (event.run?.stopReason === 'dispatch-failed') {
    pushUnique(steps, zh
      ? '按失败原因修好后回复继续，由领域主责重新授权或重试 run（不需要改票）'
      : 'fix the failure, then reply to continue; the Domain Lead re-authorizes or retries the run (no ticket change needed)')
  }
  if (event.review?.verdict === 'findings') {
    pushUnique(steps, zh
      ? '按整体评审的 findings 改票或补票（新 draft 定稿才算数），再由领域主责用 `superagent_review` 重新记录评审'
      : 'act on the review findings: edit or add tickets (finalise new drafts first), then re-record the review with `superagent_review`')
  }
  if (steps.length > 0) return steps.join(zh ? '；' : '; ')
  return zh
    ? '详细原因在票里；请直接回复你的决定。'
    : 'the detail is in the ticket; reply with your decision.'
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
      ? '审阅后由领域主责用 `superagent_task` 的 `set_execution` 把它定稿为 `pending`（不同意就 `cancel`）'
      : 'review it, then have the Domain Lead finalise it to `pending` with `set_execution` (or cancel it)'
  }
  if (ticket.execution === 'blocked') {
    switch (ticket.blockedCause) {
      case 'integration-conflict':
        return zh
          ? '先解决合并冲突（留下 merge commit 或验证证据），再由领域主责用 `superagent_task` 的 `requeue_integration` 把票推回待集成'
          : 'resolve the merge conflict, then have the Domain Lead `requeue_integration`; the ticket returns to `review`'
      case 'prerequisite-dropped':
        return zh
          ? '前置票已取消，这张票永远不会就绪：请由领域主责重新定义它，或一并 `cancel`'
          : 'its prerequisite was cancelled, so it can never run: have the Domain Lead redefine or `cancel` it'
      case 'verification-failed':
        return zh
          ? '由领域主责用 `requeue_integration` 重跑集成后验证；连续两次失败会另外上报 `run.failed`'
          : 'have the Domain Lead `requeue_integration` to re-run post-integration verification; two consecutive failures are reported as `run.failed`'
      default:
        return zh
          ? '需要改写范围或验收时由领域主责改票后重跑；否则在对话里说明处置，由领域主责用 `superagent_task` 的 `resolve` 把票放回可调度状态'
          : 'when the write scope or acceptance must change, have the Domain Lead edit and rerun it; otherwise record the disposition with `superagent_task` `resolve` to make it schedulable'
    }
  }
  if (ticket.execution === 'needs-decision') {
    return zh
      ? '在对话里回答待决问题，由领域主责用 `superagent_task` 的 `answer` 写进票并回到 `pending` 重跑'
      : 'answer the open question in this chat; the Domain Lead records `answer` and the ticket returns to `pending` to rerun'
  }
  return zh
    ? '在对话里写明下一步，由领域主责按处置更新票的状态'
    : 'say the next step in this chat; the Domain Lead updates the ticket'
}

function whatHappened(event: NotifyEvent, language: HostLanguage): string {
  const zh = language === 'zh'
  if (event.kind === 'run.needs-human') {
    const rows = needsHumanRows(event, language)
    return `${rows.join(zh ? '；' : '; ')}${zh ? '。' : '.'}`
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
  if (event.kind === 'run.orchestrator-failed') {
    const failure = event.orchestratorFailure
    const failureKind = failure?.kind ?? 'unknown'
    const detail = failure?.message.trim() ?? ''
    return zh
      ? `编排者失败（\`${failureKind}\`）${detail === '' ? '' : `：${detail}`}。`
      : `the orchestrator failed (\`${failureKind}\`)${detail === '' ? '' : `: ${detail}`}.`
  }
  if (event.kind === 'run.lifecycle') {
    const phase = event.lifecycle?.phase
    const stopReason = compactText(event.lifecycle?.stopReason)
    const detail = truncateText(compactText(event.lifecycle?.detail), NEEDS_HUMAN_DETAIL_LIMIT)
    const reason = stopReason === ''
      ? ''
      : (zh ? `（原因：\`${stopReason}\`）` : ` (reason: \`${stopReason}\`)`)
    const more = detail === '' ? '' : (zh ? `：${detail}` : `: ${detail}`)
    if (phase === 'started') {
      return zh ? '该 feature 的 run 已经开始运行。' : 'the run for this feature has started.'
    }
    if (phase === 'completed') {
      return zh ? '该 feature 的 run 已经完成。' : 'the run for this feature has completed.'
    }
    if (phase === 'findings') {
      const cycle = event.lifecycle?.cycle
      const scope = cycle === undefined
        ? (zh ? '整体评审' : 'the overall review')
        : (zh ? `整体评审（第 ${cycle} 轮）` : `the overall review (cycle ${cycle})`)
      const extra = stopReason === '' && detail === ''
        ? ''
        : (zh ? ` 另外 run 也已经停住${reason}${more}。` : ` The run also stopped for another reason${reason}${more}.`)
      return zh
        ? `该 feature 的${scope}结论为 findings，还有问题需要处理。${extra}`
        : `${scope} for this feature recorded findings: there are still issues to address.${extra}`
    }
    if (phase === 'needs-decision') {
      return zh
        ? `该 feature 的 run 停在待决定状态（\`needs-decision\`）${reason}${more}。`
        : `the run for this feature stopped at \`needs-decision\`${reason}${more}.`
    }
    return zh
      ? `该 feature 的 run 已经停住（\`stopped\`）${reason}${more}。`
      : `the run for this feature stopped (\`stopped\`)${reason}${more}.`
  }
  throw unknownKind(event.kind)
}

function whatToDo(event: NotifyEvent, language: HostLanguage): string {
  const zh = language === 'zh'
  if (event.kind === 'run.needs-human') {
    return needsHumanNextStep(event, language)
  }
  if (event.kind === 'run.completed') {
    return zh
      ? '无需处理；这次交付已经收尾。'
      : 'nothing to do; this delivery is complete.'
  }
  if (event.kind === 'run.orchestrator-failed') {
    return zh
      ? '请到「待你处理」查看这次失败，确认原因后重新授权或重试 run；也可以直接在这个对话里回一句你的决定。'
      : 'open "waiting for you" for this failure, then re-authorize or retry the run; you can also reply in this chat with your decision.'
  }
  if (event.kind === 'run.lifecycle') {
    const phase = event.lifecycle?.phase
    if (phase === 'started') {
      return zh
        ? '无需处理；领域主责（DL）正在推进这次 run。'
        : 'nothing to do; the Domain Lead is carrying this run forward.'
    }
    if (phase === 'completed') {
      return zh
        ? '无需处理；领域主责（DL）正在收尾并给出交付说明。'
        : 'nothing to do; the Domain Lead is wrapping up and will provide the delivery note.'
    }
    if (phase === 'findings') {
      return zh
        ? '领域主责（DL）正在处理这些 findings；需要你决定时会另发带前因后果的决策卡。'
        : 'the Domain Lead is handling these findings; if your decision is needed, a separate decision card with the context will follow.'
    }
    return zh
      ? '领域主责（DL）正在处理这次停住；需要你决定时会另发带前因后果的决策卡。'
      : 'the Domain Lead is handling this stop; if your decision is needed, a separate decision card with the context will follow.'
  }
  throw unknownKind(event.kind)
}

/**
 * A readable failure for an event kind this build cannot render.
 *
 * Detection only produces the three current kinds, and the notification store
 * drops queued snapshots of retired kinds on read, so this is a defensive
 * guard: a poisoned event fails its send with a warning instead of rendering
 * an "undefined" message.
 */
function unknownKind(kind: string): TypeError {
  return new TypeError(
    `superagent-workbench: cannot render the unknown notification event kind ${JSON.stringify(kind)}.`,
  )
}

/** Collapse a possibly multi-line fact to one trimmed line. */
function compactText(value: string | undefined): string {
  if (value === undefined) return ''
  return value.replace(/\s+/gu, ' ').trim()
}

/** The first sentence of a fact, without the rest of the paragraph. */
function firstSentence(value: string | undefined): string {
  const one = compactText(value)
  if (one === '') return ''
  const match = one.match(/^.*?(?:[。！？!?]|\.(?=\s|$))/u)
  return (match === null ? one : match[0]).trim()
}

/** Cut a fact to a maximum number of characters, marking the cut with an ellipsis. */
function truncateText(text: string, limit: number): string {
  const chars = Array.from(text)
  if (chars.length <= limit) return text
  return `${chars.slice(0, Math.max(1, limit - 1)).join('').trimEnd()}…`
}

function executionLabel(execution: string, language: HostLanguage): string {
  if (language === 'zh') {
    if (execution === 'blocked') return '被阻塞（blocked）'
    if (execution === 'needs-decision') return '等待决策（needs-decision）'
    if (execution === 'draft') return '待定稿（draft）'
    return execution
  }
  return execution
}

function ticketLabel(ticket: NotifyEvent['tickets'][number]): string {
  const title = ticket.title === undefined || ticket.title.trim() === ''
    ? ''
    : `（${ticket.title}）`
  return `\`${ticket.id}\`${title}`
}
