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
 * delivery result (notification-experience/03): exactly two plain-text lines,
 * `已交付：<title>` (en: `Delivered: <title>`) and the Domain Lead's written
 * one-sentence summary verbatim. There are no fixed result labels, headings,
 * bold markers, buttons, card actions or model-written summary. It never
 * carries a feature directory name, a ticket id, a status list, a count or an
 * automatic summary. A single delivery is always its own message; several
 * deliveries that waited together for quiet hours to end are joined by
 * {@link renderDeliverySummaryNotification} into one plain-text delivery
 * summary (notification-experience/04), where every item keeps its own
 * `已交付：<title>` line and written summary verbatim. The progress grouped
 * renderers below still reject any delivery result. A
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
/** Longest raw technical fact kept for a card's collapsed technical details. */
const TECHNICAL_DETAIL_LIMIT = 240

/**
 * The short field labels of a human-readable information notice.
 *
 * `post` messages, text fallbacks and the display-only cards (ticket 03) all
 * read these labels, so the same fact reads identically at every outlet.
 */
export interface NotificationFieldLabels {
  /** Label of the one-sentence human summary of an interrupt or failure. */
  whatHappened: string
  /** Label of the current state of an ordinary progress notice. */
  now: string
  /** Label of what the recipient has to do (or that nothing is needed). */
  needYou: string
  /** Label of what happens next. */
  next: string
  /** Label of whether the recipient has to act on an interrupt or failure. */
  needYouAction: string
  /** Label of the secondary requirement identifier line. */
  requirement: string
  /** Label of the default-collapsed raw technical facts on a card. */
  technicalDetails: string
}

/**
 * The fixed short labels of a human-readable information notice.
 * @param language - Host output language.
 * @returns the labels, each already ending in its colon.
 */
export function notificationFieldLabels(language: HostLanguage): NotificationFieldLabels {
  const zh = language === 'zh'
  return {
    whatHappened: zh ? '发生了什么：' : 'What happened:',
    now: zh ? '现在：' : 'Now:',
    needYou: zh ? '需要你做什么：' : 'What you need to do:',
    next: zh ? '接下来：' : 'Next:',
    needYouAction: zh ? '需要你操作吗：' : 'Do you need to do anything:',
    requirement: zh ? '需求：' : 'Requirement:',
    technicalDetails: zh ? '技术详情：' : 'Technical details:',
  }
}

/** Presentation role of one derived notification content, for cards and posts. */
export type NotificationTone = 'info' | 'alert' | 'delivery' | 'decision'

/** The Domain Lead's written delivery title and one-sentence summary. */
export interface NotificationDeliveryContent {
  /** The Domain Lead's written delivery title (never a feature slug). */
  title: string
  /** The Domain Lead's written one-sentence delivery summary. */
  summary: string
}

/**
 * The shared human-readable content derived once for posts, cards and text
 * fallbacks (notification-readability/02).
 *
 * `title`, `summary`, `nextStep` and `technicalDetails` are the single source
 * the display-only cards (ticket 03) reuse; `post` templates and text
 * fallbacks render the same fields with the fixed labels from
 * {@link notificationFieldLabels}. Raw stop reasons, Worker details and the
 * requirement slug only ever live in `technicalDetails` (or the secondary
 * `requirement` metadata), never in a title or the first paragraph.
 */
export interface NotificationContent {
  /** Event title: human-readable, never a bare feature slug, without `##`. */
  title: string
  /** One human sentence saying what this notice is about. */
  summary: string
  /** What the recipient should do, or that nothing is needed right now. */
  action: string
  /** Whether a human decision or action is required (not merely informed). */
  needsAction: boolean
  /** Current state sentence of an ordinary progress notice (`started` / `completed`). */
  now?: string
  /** What happens next (or the card's next-step sentence). */
  nextStep: string
  /** Secondary requirement slug; never used as the title. */
  requirement: string
  /** Optional human display title from the feature spec, when present. */
  displayTitle?: string
  /** Raw technical facts for a card's default-collapsed technical details. */
  technicalDetails: string[]
  /** Structured delivery fields, present for `run.completed`. */
  delivery?: NotificationDeliveryContent
  /** The written request carried by a needs-human escalation, when present. */
  decision?: NotificationWrittenRequest
  /** Presentation role for cards; pure progress is always `info`. */
  tone: NotificationTone
}

/** The localised human phrasing of known stop reasons. */
export function describeStopReason(stopReason: string | undefined, language: HostLanguage): string {
  const zh = language === 'zh'
  const reason = compactText(stopReason)
  if (reason === '') {
    return zh
      ? '这次工作暂时停了下来，具体原因还在确认。'
      : 'This work has paused for now; the exact cause is still being checked.'
  }
  if (reason === 'no-progressable-work') {
    return zh
      ? '目前没有可以继续推进的工作，正在等待其他工作完成或资源空出来。'
      : 'There is no work that can move forward right now; it is waiting for other work to finish or for a free slot.'
  }
  if (reason === 'dispatch-failed') {
    return zh
      ? '这次工作在真正开始执行之前遇到了阻碍，所以暂时没法开始。'
      : 'This work hit an obstacle before it could start executing, so it cannot begin yet.'
  }
  if (reason === 'verification-failed' || reason.startsWith('verification-failed:')) {
    return zh
      ? '集成后的验证没有通过，还需要再处理。'
      : 'Post-integration verification did not pass, so more work is needed.'
  }
  if (reason === 'verification-superseded') {
    return zh
      ? '验证期间代码有了新的变化，上一次验证结果作废，需要重新验证。'
      : 'The code changed during verification, so that verification result was superseded and needs to run again.'
  }
  if (reason === 'review-findings') {
    return zh
      ? '整体评审发现还有一些问题需要处理，所以这次工作还不能交付。'
      : 'The overall review found issues that still need to be addressed, so this work cannot be delivered yet.'
  }
  if (reason === 'soft-stop' || reason === 'hard-stop') {
    return zh ? '这次工作已按你的要求停下。' : 'This work was stopped as requested.'
  }
  if (reason === 'aborted') {
    return zh ? '这次工作中途被中止了。' : 'This work was aborted partway through.'
  }
  if (reason === 'host-restart-recovery') {
    return zh
      ? '服务重启后，这次工作没能自动接着跑。'
      : 'This work could not resume automatically after the service restarted.'
  }
  if (reason === 'integration-failed') {
    return zh
      ? '整合这次改动时没有成功，所以这次工作停下了。'
      : 'Integrating the changes did not succeed, so this work stopped.'
  }
  if (reason === 'worker-timeout') {
    return zh
      ? '执行这项工作花的时间太长，已经超时停下。'
      : 'The work took too long and stopped on a timeout.'
  }
  if (reason === 'task-blocked') {
    return zh ? '其中一项工作需要人先看一下。' : 'One piece of work needs a person to look at it first.'
  }
  if (reason === 'task-needs-decision') {
    return zh ? '其中一项工作在等你的决定。' : 'One piece of work is waiting for your decision.'
  }
  if (reason === 'task-failed' || reason === 'run-failed') {
    return zh
      ? '有工作没有顺利完成，所以这次推进停下了。'
      : 'Some work did not finish successfully, so this work stopped.'
  }
  if (reason === 'repair-failed') {
    return zh
      ? '自动修复没有成功，所以这次工作停下了。'
      : 'The automatic repair did not succeed, so this work stopped.'
  }
  if (reason === 'no-ready-tasks') {
    return zh
      ? '目前没有准备就绪、可以马上开始的工作。'
      : 'There is no ready work that can start right now.'
  }
  // Unknown reasons stay opaque: never echo the raw token into human copy.
  return zh
    ? '这次工作中途停下了，具体原因还在确认。'
    : 'This work stopped partway through; the exact cause is still being checked.'
}

/** The localised human phrasing of known orchestrator-failure kinds. */
export function describeOrchestratorFailureKind(
  kind: string | undefined,
  language: HostLanguage,
): string {
  const zh = language === 'zh'
  switch (kind) {
    case 'launch-failed':
      return zh ? '自动助手没能启动起来。' : 'The assistant could not be launched.'
    case 'run-start-failed':
      return zh ? '自动助手已经启动，但这项工作的推进没能开始。' : 'The assistant launched, but this work could not begin.'
    case 'model-error':
      return zh ? '自动助手在中途遇到模型错误，没能继续。' : 'The assistant hit a model error and could not continue.'
    case 'report-missing':
      return zh
        ? '自动助手结束时没有交回结果，所以这次工作没有完成。'
        : 'The assistant ended without returning a result, so this work did not finish.'
    case 'contract-tag-missing':
      return zh
        ? '这项工作的仓库还没有登记约定标记，所以暂时不能自动开始。'
        : 'A repository for this work has no contract tag yet, so it cannot start automatically.'
    default:
      return zh ? '这次自动推进没有顺利完成，具体原因还在确认。' : 'The automated work did not complete successfully; the exact cause is still being checked.'
  }
}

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

/** The event-first human title of one `run.lifecycle` phase. */
function lifecycleHeadline(phase: string | undefined, displayTitle: string, language: HostLanguage): string {
  const zh = language === 'zh'
  const topic = displayTitle
  switch (phase) {
    case 'started':
      if (zh) return topic === '' ? '新需求已开始推进' : `「${topic}」已开始推进`
      return topic === '' ? 'Work has started on a new request' : `${topic} has started`
    case 'completed':
      if (zh) return topic === '' ? '本轮工作已完成' : `「${topic}」本轮工作已完成`
      return topic === '' ? 'This round of work is complete' : `${topic}: this round of work is complete`
    case 'stopped':
      if (zh) return topic === '' ? '这次工作暂时停住了' : `「${topic}」暂时停住了`
      return topic === '' ? 'This work has paused for now' : `${topic} has paused for now`
    case 'needs-decision':
      if (zh) return topic === '' ? '有一件事需要你决定' : `「${topic}」需要你决定`
      return topic === '' ? 'Something needs your decision' : `${topic} needs your decision`
    case 'findings':
      if (zh) return topic === '' ? '整体评审还有问题待处理' : `「${topic}」整体评审还有问题待处理`
      return topic === ''
        ? 'The overall review still has issues to address'
        : `${topic}: the overall review still has issues to address`
    default:
      return zh ? '有新的进展' : 'There is an update'
  }
}

/**
 * Derive the shared human-readable content of one notification event.
 *
 * This is the one source for the title, summary, next step and technical
 * details that the single post templates, grouped summaries and the
 * display-only cards (ticket 03) all reuse. Titles are event-first and never a
 * bare feature slug; the slug stays in the secondary `requirement` metadata
 * (and in `technicalDetails` for raw card details). Known stop reasons and
 * orchestrator failure kinds map to normal sentences, unknown ones use a
 * generic fallback that never echoes the raw token, and raw `detail` / Worker
 * messages only ever appear in `technicalDetails`.
 * @param event - the detected event.
 * @param language - Host output language.
 * @returns the shared human content.
 */
export function deriveNotificationContent(event: NotifyEvent, language: HostLanguage): NotificationContent {
  const zh = language === 'zh'
  const requirement = compactText(event.feature)
  const displayTitle = compactText(event.displayTitle)
  const optionalTitle = displayTitle === '' ? {} : { displayTitle }
  switch (event.kind) {
    case 'run.completed': {
      const delivery = event.delivery
      if (delivery === undefined) {
        throw new TypeError(
          'superagent-workbench: a delivery message requires the Domain Lead\'s written title and summary; '
            + 'none was recorded, so no delivery message is sent.',
        )
      }
      const title = requireWrittenText(delivery.title, 'delivery title')
      const summary = requireWrittenText(delivery.summary, 'delivery summary')
      const action = zh ? '无需处理。' : 'nothing to do.'
      return {
        title,
        summary,
        action,
        needsAction: false,
        nextStep: zh ? '交付已经完成，无需再做其他操作。' : 'The delivery is complete; no further action is needed.',
        requirement,
        ...optionalTitle,
        technicalDetails: [],
        delivery: { title, summary },
        tone: 'delivery',
      }
    }
    case 'run.orchestrator-failed': {
      const failure = event.orchestratorFailure
      const failureKind = compactText(failure?.kind)
      const rawMessage = compactText(failure?.message)
      const technicalDetails: string[] = []
      if (requirement !== '') {
        technicalDetails.push(zh ? `需求标识：\`${requirement}\`` : `Requirement identifier: \`${requirement}\``)
      }
      if (failureKind !== '') {
        technicalDetails.push(zh ? `失败类型：\`${failureKind}\`` : `Failure type: \`${failureKind}\``)
      }
      if (rawMessage !== '') {
        technicalDetails.push(zh
          ? `原始信息：${truncateText(rawMessage, TECHNICAL_DETAIL_LIMIT)}`
          : `Original message: ${truncateText(rawMessage, TECHNICAL_DETAIL_LIMIT)}`)
      }
      return {
        title: zh
          ? (displayTitle === '' ? '这次自动推进没有成功' : `「${displayTitle}」这次没能自动推进`)
          : (displayTitle === '' ? 'The automated work did not complete' : `${displayTitle} could not proceed automatically`),
        summary: sentenceEnd(describeOrchestratorFailureKind(failureKind === '' ? undefined : failureKind, language), language),
        action: zh
          ? '请到「待你处理」确认原因后重新授权或重试这次工作；也可以直接在这个对话里回一句你的决定。'
          : 'Open "waiting for you", confirm the cause, then re-authorize or retry the run; '
            + 'you can also reply in this chat with your decision.',
        needsAction: true,
        nextStep: zh
          ? '重新授权或重试后，领域主责会继续推进这项工作。'
          : 'Once you re-authorize or retry, the Domain Lead will carry this work forward.',
        requirement,
        ...optionalTitle,
        technicalDetails,
        tone: 'alert',
      }
    }
    case 'run.needs-human': {
      const written = writtenHumanRequest(event)
      if (written !== undefined) {
        return {
          title: written.title,
          summary: written.decide,
          action: written.howToReply,
          needsAction: true,
          nextStep: written.recommendation,
          requirement,
          ...optionalTitle,
          technicalDetails: [],
          decision: written,
          tone: 'decision',
        }
      }
      const rows = needsHumanRows(event, language)
      const nextStep = sentenceEnd(needsHumanNextStep(event, language), language)
      return {
        title: zh ? '有事项需要你处理' : 'Some items need your attention',
        summary: rows.length === 0
          ? (zh ? '有事项需要你来处理。' : 'Some items need your attention.')
          : `${rows.join(zh ? '；' : '; ')}${zh ? '。' : '.'}`,
        action: nextStep,
        needsAction: true,
        nextStep,
        requirement,
        ...optionalTitle,
        technicalDetails: [],
        tone: 'decision',
      }
    }
    case 'run.lifecycle': {
      const phase = event.lifecycle?.phase
      if (phase !== 'started' && phase !== 'completed' && phase !== 'stopped' && phase !== 'needs-decision'
        && phase !== 'findings') {
        throw new TypeError(
          `superagent-workbench: cannot render the run.lifecycle phase ${JSON.stringify(phase)}.`,
        )
      }
      const title = lifecycleHeadline(phase, displayTitle, language)
      if (phase === 'started' || phase === 'completed') {
        const now = phase === 'started'
          ? (zh
            ? '领域主责已经开始推进这项工作，接下来会继续往下做。'
            : 'The Domain Lead has started this work and will keep it moving.')
          : (zh
            ? '这项工作已经完成，领域主责正在收尾并整理交付说明。'
            : 'This work is complete; the Domain Lead is wrapping up and preparing the delivery note.')
        const nextStep = phase === 'started'
          ? (zh
            ? '需要你拍板时，会另发带前因后果的决策卡。'
            : 'If your decision is needed, a separate decision card with the context will follow.')
          : (zh
            ? '交付说明随后会单独发来；需要你拍板时，会另发带前因后果的决策卡。'
            : 'The delivery note will follow as its own message; if your decision is needed, a separate decision card with the context will follow.')
        return {
          title,
          summary: now,
          now,
          action: zh ? '暂时不需要你操作。' : 'Nothing is needed from you right now.',
          needsAction: false,
          nextStep,
          requirement,
          ...optionalTitle,
          technicalDetails: [],
          tone: 'info',
        }
      }
      const stopReason = compactText(event.lifecycle?.stopReason)
      const detail = compactText(event.lifecycle?.detail)
      const technicalDetails: string[] = []
      if (requirement !== '') {
        technicalDetails.push(zh ? `需求标识：\`${requirement}\`` : `Requirement identifier: \`${requirement}\``)
      }
      if (stopReason !== '') {
        technicalDetails.push(zh ? `停住原因：\`${stopReason}\`` : `Stop reason: \`${stopReason}\``)
      }
      if (detail !== '') {
        technicalDetails.push(zh
          ? `原始说明：${truncateText(detail, TECHNICAL_DETAIL_LIMIT)}`
          : `Original detail: ${truncateText(detail, TECHNICAL_DETAIL_LIMIT)}`)
      }
      let summary: string
      let nextStep: string
      if (phase === 'findings') {
        const cycle = event.lifecycle?.cycle
        const cycleLabel = cycle === undefined ? '' : (zh ? `（第 ${cycle} 轮）` : ` (cycle ${cycle})`)
        summary = zh
          ? `整体评审${cycleLabel}发现还有一些问题需要处理，所以这次工作还不能交付。`
          : `The overall review${cycleLabel} found issues that still need to be addressed, so this work cannot be delivered yet.`
        if (stopReason !== '' && stopReason !== 'review-findings') {
          summary += zh
            ? `另外，${describeStopReason(stopReason, 'zh')}`
            : ` ${describeStopReason(stopReason, 'en')}`
        } else if (stopReason === '' && detail !== '') {
          summary += zh ? '另外，这次工作也已经停住。' : ' This work has also paused for another reason.'
        }
        nextStep = zh
          ? '领域主责会先处理这些发现的问题（改票、补票或安排返工）；需要你决定时会另发带前因后果的决策卡，请留意后续消息。'
          : 'The Domain Lead is looking into these review issues first (editing or adding tickets, or arranging the rework); '
            + 'if your decision is needed, a separate decision card with the context will follow.'
      } else if (phase === 'needs-decision') {
        summary = stopReason === '' || stopReason === 'no-progressable-work'
          ? (zh
            ? '这次工作停在了需要你决定的地方，领域主责正在整理前因后果。'
            : 'This work is waiting on a decision from you; the Domain Lead is putting the context together.')
          : describeStopReason(stopReason, language)
        nextStep = zh
          ? '领域主责会先处理这次停住；需要你决定时会另发带前因后果的决策卡，请留意后续消息。'
          : 'The Domain Lead is looking into this stop first; if your decision is needed, a separate decision card with the context will follow.'
      } else {
        summary = describeStopReason(stopReason, language)
        nextStep = zh
          ? '领域主责会先处理这次停住；需要你决定时会另发带前因后果的决策卡，请留意后续消息。'
          : 'The Domain Lead is looking into this stop first; if your decision is needed, a separate decision card with the context will follow.'
      }
      const needsDecision = phase === 'needs-decision'
      return {
        title,
        summary,
        action: needsDecision
          ? (zh
            ? '需要你决定；领域主责会先整理好前因后果，并另发带背景的决策卡，你在卡片上回复即可。'
            : 'Yes, your decision is needed; the Domain Lead will put the context together and send a separate decision card with the background, which you can reply on.')
          : (zh
            ? '暂时不需要你操作；需要你拍板时，会另发带前因后果的决策卡。'
            : 'Nothing is needed from you right now; if your decision is needed, a separate decision card with the context will follow.'),
        needsAction: needsDecision,
        nextStep,
        requirement,
        ...optionalTitle,
        technicalDetails,
        tone: 'alert',
      }
    }
  }
}

/**
 * Render one event as a self-contained Feishu Markdown message.
 *
 * Informational `post` messages (progress, interrupts, failures and grouped
 * summaries) are human-first: event title, short bold labels, sentences and
 * blank lines; raw stop reasons, Worker details and the feature slug never
 * appear in the title or first paragraph. Ticket text (titles) and written
 * decision / delivery text is rendered verbatim. No template appends a local
 * entry path.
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
 * Render one feature's delivery result as exactly two plain-text lines
 * (notification-experience/03).
 *
 * The first line is the fixed prefix `已交付：` (en: `Delivered: `) followed by
 * the Domain Lead's written title; the second line is the written one-sentence
 * summary verbatim. No heading, bold labels, result / action lines, buttons,
 * card actions or model-written summary are added. Nothing here re-reads
 * tickets, counts events or names the feature directory, so the message cannot
 * leak an internal name, a ticket id, a status list or a statistic. A missing
 * written record is not renderable: detection never emits such an event and
 * this renderer refuses it instead of inventing a fallback.
 * @param event - a `run.completed` event carrying the written delivery facts.
 * @param language - Host output language.
 * @returns the two-line message body, with no trailing newline.
 */
export function renderDeliveryNotification(event: NotifyEvent, language: HostLanguage): string {
  if (event.kind !== 'run.completed') {
    throw new TypeError(
      `superagent-workbench: a delivery message requires a run.completed event, got ${JSON.stringify(event.kind)}.`,
    )
  }
  const content = deriveNotificationContent(event, language)
  const delivery = content.delivery
  if (delivery === undefined) {
    throw new TypeError(
      'superagent-workbench: a delivery message requires the Domain Lead\'s written title and summary; '
        + 'none was recorded, so no delivery message is sent.',
    )
  }
  const zh = language === 'zh'
  return [
    `${zh ? '已交付：' : 'Delivered: '}${delivery.title}`,
    delivery.summary,
  ].join('\n')
}

/**
 * Render several deliveries that waited together for quiet hours to end as one
 * plain-text delivery summary (notification-experience/04).
 *
 * Every item is the unchanged two-line delivery result: `已交付：<title>`
 * (en: `Delivered: <title>`) followed by the Domain Lead's written summary
 * verbatim, with one blank line between items. Nothing is counted, truncated,
 * summarized, reworded or wrapped in a heading, bullet, bold label or fixed
 * three-part template. A single delivery renders exactly like
 * {@link renderDeliveryNotification}, so the 03 two-line format is unchanged.
 * Only deliveries may enter; a decision card is never part of this message.
 * @param events - the quiet-hours delivery backlog of one chat, in queue order.
 * @param language - Host output language.
 * @returns the plain-text body, with no trailing newline or blank last line.
 */
export function renderDeliverySummaryNotification(
  events: readonly NotifyEvent[],
  language: HostLanguage,
): string {
  const list = [...events]
  if (list.length === 0) {
    throw new TypeError('superagent-workbench: rendering a delivery summary requires at least one delivery.')
  }
  for (const event of list) {
    if (event.kind !== 'run.completed') {
      throw new TypeError(
        `superagent-workbench: a delivery summary may carry only run.completed deliveries, got ${JSON.stringify(event.kind)}.`,
      )
    }
  }
  return list.map(event => renderDeliveryNotification(event, language)).join('\n\n')
}

/**
 * Render one system-level orchestrator failure as a short human alert
 * (human-friendly-notifications/04, notification-readability/02).
 *
 * An event title plus two short labelled lines: the readable one-sentence
 * summary and what the person should do. The raw failure kind and Worker
 * message never enter the title or first paragraph; they are only part of the
 * derived `technicalDetails` a display card may show collapsed. It is not a
 * four-line decision request and does not list tickets or statistics.
 * @param event - a `run.orchestrator-failed` event.
 * @param language - Host output language.
 */
export function renderOrchestratorFailureAlert(event: NotifyEvent, language: HostLanguage): string {
  const content = deriveNotificationContent(event, language)
  const labels = notificationFieldLabels(language)
  return [
    `## ${content.title}`,
    '',
    `**${labels.whatHappened}** ${content.summary}`,
    '',
    `**${labels.needYou}** ${content.action}`,
    '',
  ].join('\n')
}

/**
 * Render one `run.lifecycle` key milestone as a plain, button-less Feishu
 * Markdown `post` message (feishu-human-loop/01, notification-readability/02).
 *
 * `started` and `completed` are ordinary progress: an event-first title plus
 * short "Now / What you need to do / Next" labels, saying that nothing is
 * needed right now and that a separate context-rich decision card follows only
 * when a person must decide. `stopped`, `needs-decision` and `findings` are
 * interrupt notices: an event-first title, one readable "What happened"
 * sentence (known stop reasons mapped to normal sentences, unknown ones a
 * generic fallback), what the Domain Lead does next, and whether the person
 * has to act now. The raw stop reason, detail and slug never enter the title,
 * first paragraph or labels; a card may show them only in its collapsed
 * technical details via {@link deriveNotificationContent}. The post never
 * carries buttons or a card action.
 * @param event - a `run.lifecycle` event.
 * @param language - Host output language.
 * @returns the message body: event title, short bold labels and blank lines.
 */
export function renderRunLifecycleNotification(event: NotifyEvent, language: HostLanguage): string {
  if (event.kind !== 'run.lifecycle') {
    throw new TypeError(
      `superagent-workbench: a run milestone message requires a run.lifecycle event, got ${JSON.stringify(event.kind)}.`,
    )
  }
  const content = deriveNotificationContent(event, language)
  const labels = notificationFieldLabels(language)
  const zh = language === 'zh'
  const phase = event.lifecycle?.phase
  const lines: string[] = [`## ${content.title}`, '']
  // The slug is only a secondary identifier and only when no human display
  // title exists; it is never the heading.
  if (content.displayTitle === undefined && content.requirement !== '') {
    lines.push(`**${labels.requirement}** \`${content.requirement}\``, '')
  }
  if (phase === 'started' || phase === 'completed') {
    lines.push(`**${labels.now}** ${content.now ?? content.summary}`, '')
    lines.push(`**${labels.needYou}** ${content.action}`, '')
    lines.push(`**${labels.next}** ${content.nextStep}`, '')
  } else {
    lines.push(`**${labels.whatHappened}** ${content.summary}`, '')
    lines.push(`**${labels.next}** ${content.nextStep}`, '')
    lines.push(`**${labels.needYouAction}** ${content.action}`, '')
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

/** Which top-level section of a grouped message one event belongs to. */
type GroupedSection = 'action' | 'alert' | 'progress'

interface GroupedNotificationItem {
  event: NotifyEvent
  content: NotificationContent
  section: GroupedSection
}

/** Events that need a person come first, then things worth noting, then plain progress. */
function groupedSectionOf(event: NotifyEvent): GroupedSection {
  if (event.kind === 'run.needs-human' || event.kind === 'run.orchestrator-failed') return 'action'
  if (event.kind === 'run.lifecycle') {
    const phase = event.lifecycle?.phase
    if (phase === 'needs-decision') return 'action'
    if (phase === 'stopped' || phase === 'findings') return 'alert'
  }
  return 'progress'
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
 * single human-readable `post` message.
 *
 * Events are grouped by requirement with a readable requirement title (the
 * feature's `displayTitle` when present, otherwise the event title plus the
 * slug as a secondary identifier). Everything that needs a person comes first
 * (written requests keep their written title and four lines), then things
 * worth noting, then ordinary progress. The message never explains the
 * coalescing window, counts events or folds lines; a pure-progress message
 * closes with one "nothing is needed right now" line and a message with any
 * action item never carries that line.
 * @param events - the events sharing one due time, in submission order.
 * @param language - Host output language.
 * @returns the message body.
 */
export function renderCoalescedNotification(
  events: readonly NotifyEvent[],
  language: HostLanguage,
): string {
  return renderGroupedNotification(requireGroupableEvents(events), language, 'coalesced')
}

/**
 * Render overflow events as one human-readable digest `post` message.
 *
 * The digest uses the same requirement grouping and ordering as the coalesced
 * message and lists every event; it no longer explains that events were
 * folded or caps each requirement with an internal count.
 * @param events - the rate-limited events folded into this digest.
 * @param language - Host output language.
 * @returns the message body.
 */
export function renderDigestNotification(
  events: readonly NotifyEvent[],
  language: HostLanguage,
): string {
  return renderGroupedNotification(requireGroupableEvents(events), language, 'digest')
}

function renderGroupedNotification(
  list: readonly NotifyEvent[],
  language: HostLanguage,
  mode: 'coalesced' | 'digest',
): string {
  const zh = language === 'zh'
  const items: GroupedNotificationItem[] = list.map(event => ({
    event,
    content: deriveNotificationContent(event, language),
    section: groupedSectionOf(event),
  }))
  const title = mode === 'digest'
    ? (zh ? '进展摘要' : 'Progress summary')
    : (zh ? '近期的进展' : 'Recent progress')
  const lines: string[] = [`## ${title}`, '']
  const sectionTitles: Record<GroupedSection, string> = {
    action: zh ? '需要你决定或处理' : 'Needs your decision or action',
    alert: zh ? '需要留意' : 'Worth noting',
    progress: zh ? '普通进展' : 'Progress',
  }
  for (const section of ['action', 'alert', 'progress'] as const) {
    const sectionItems = items.filter(item => item.section === section)
    if (sectionItems.length === 0) continue
    lines.push(`**${sectionTitles[section]}**`, '')
    const groups = new Map<string, GroupedNotificationItem[]>()
    for (const item of sectionItems) {
      const key = featureKey(item.event)
      const group = groups.get(key)
      if (group === undefined) groups.set(key, [item])
      else group.push(item)
    }
    for (const group of groups.values()) {
      lines.push(`### ${groupedRequirementTitle(group, language)}`, '')
      for (const item of group) lines.push(...groupedEventLines(item, language), '')
    }
  }
  const hasAction = items.some(item => item.section === 'action')
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  if (!hasAction) {
    // A pure progress (or notable-but-informational) summary says once, at
    // the end, that the reader does not have to do anything; with any action
    // item the contradictory no-action line is never emitted.
    lines.push('', zh ? '目前不需要你操作。' : 'Nothing is needed from you right now.')
  }
  const replies = markdownReplyOptions(list, language)
  if (replies.length > 0) lines.push(...replies)
  return `${lines.join('\n').replace(/\n+$/u, '')}\n`
}

/** The readable requirement heading of one group inside a section. */
function groupedRequirementTitle(group: readonly GroupedNotificationItem[], language: HostLanguage): string {
  const displayTitle = group
    .map(item => item.content.displayTitle)
    .find(title => title !== undefined && title !== '')
  if (displayTitle !== undefined) return displayTitle
  const first = group[0]
  const feature = compactText(first.event.feature)
  const eventTitle = first.content.title
  if (feature === '') return eventTitle
  return language === 'zh'
    ? `${eventTitle} · 需求 \`${feature}\``
    : `${eventTitle} · requirement \`${feature}\``
}

/** The list lines of one event inside its requirement group. */
function groupedEventLines(item: GroupedNotificationItem, language: HostLanguage): string[] {
  const zh = language === 'zh'
  const { event, content } = item
  const labels = notificationFieldLabels(language)
  if (item.section === 'action') {
    if (event.kind === 'run.needs-human') {
      const written = writtenHumanRequest(event)
      if (written !== undefined) {
        const decisionLabels = humanDecisionLineLabels(language)
        return [
          `- **${written.title}**`,
          `  - **${decisionLabels.decide}** ${written.decide}`,
          `  - **${decisionLabels.whyNow}** ${written.whyNow}`,
          `  - **${decisionLabels.recommendation}** ${written.recommendation}`,
          `  - **${decisionLabels.howToReply}** ${written.howToReply}`,
        ]
      }
      const rows = needsHumanRows(event, language)
      const lines = [`- **${content.title}**`]
      if (rows.length === 0) lines.push(`  - ${content.summary}`)
      else for (const row of rows) lines.push(`  - ${row}`)
      lines.push(`  - **${labels.needYou}** ${content.action}`)
      return lines
    }
    return [
      `- **${content.title}**`,
      `  - **${labels.whatHappened}** ${content.summary}`,
      `  - **${labels.needYou}** ${content.action}`,
    ]
  }
  if (item.section === 'alert') {
    // Interrupts keep their human summary and what the Domain Lead does next;
    // they never repeat a per-item "nothing to do" line.
    return [
      `- **${content.title}**`,
      `  - **${labels.whatHappened}** ${content.summary}`,
      `  - **${labels.next}** ${content.nextStep}`,
    ]
  }
  return [zh
    ? `- **${content.title}**：${content.summary}`
    : `- **${content.title}**: ${content.summary}`]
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
 * A delivery is a two-line text message of its own (notification-experience/03)
 * or, when several waited together for quiet hours to end, part of the one
 * plain-text delivery summary rendered by
 * {@link renderDeliverySummaryNotification} (notification-experience/04).
 * Folding it into a coalesced window or a digest would emit a progress summary
 * and could add a count out of another event's facts. This guard makes such a
 * regression fail its send instead of leaking a merged progress message.
 */
function requireGroupableEvents(events: readonly NotifyEvent[]): NotifyEvent[] {
  const list = requireEvents(events)
  const delivery = list.find(event => event.kind === 'run.completed')
  if (delivery !== undefined) {
    throw new TypeError(
      'superagent-workbench: a delivery result is always sent as its own two-line message and is never '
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
