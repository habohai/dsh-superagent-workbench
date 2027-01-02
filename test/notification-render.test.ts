import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  deriveNotificationContent,
  humanDecisionLineLabels,
  notificationFieldLabels,
  renderCoalescedNotification,
  renderDeliveryNotification,
  renderDeliverySummaryNotification,
  renderDigestNotification,
  renderHumanDecisionDetail,
  renderNotification,
} from '../src/notification-render.js'
import type { NotifyEvent, NotifyEventTicket } from '../src/notification-events.js'

const FEATURE = 'model-distillation-v2'
const TITLE = '44: IL0QT8 修复 ai-dx 现场验收（含 IL66CO 复测）'
const TICKET_ID = 'model-distillation-v2/44'

/** A first sentence long enough to need truncation, plus a second one that must stay out. */
const LONG_SUMMARY = [
  'The worker finished the migration pass across the repository but could not complete the acceptance checks',
  'because the test harness depends on a legacy fixture that no longer matches the new schema and the browser evidence is still missing.',
  'A second sentence with details that must stay in the ticket rather than the one-screen notification.',
  'More trailing detail that must never be quoted. '.repeat(20),
].join(' ')

const UNRESOLVED = 'Confirm the stale fixture before closing.'
const FULL_CONTINUATION = 'Re-run the live acceptance after fixing the fixture. Do not quote this second sentence.'

function ticket(overrides: Partial<NotifyEventTicket> = {}): NotifyEventTicket {
  return {
    id: TICKET_ID,
    title: TITLE,
    execution: 'blocked',
    file: `.scratch/${FEATURE}/issues/44-il0qt8-live-acceptance.md`,
    ...overrides,
  }
}

function needsHumanEvent(overrides: Partial<NotifyEvent> = {}): NotifyEvent {
  return {
    kind: 'run.needs-human',
    workspace: '/Users/habo.hai/zdtc/code/ai-platform/feat-model-distillation-v2',
    feature: FEATURE,
    stateVersion: `needs-human:${TICKET_ID}@blocked#1`,
    tickets: [ticket({
      lastExecution: 2,
      lastExecutionStatus: 'blocked',
      lastExecutionSummary: LONG_SUMMARY,
      lastExecutionUnresolved: [UNRESOLVED],
    })],
    ...overrides,
  }
}

/** Mirror of the gateway's table test: a header row plus a delimiter row is a table. */
function hasMarkdownTable(text: string): boolean {
  const lines = text.split('\n')
  for (let index = 1; index < lines.length; index += 1) {
    const header = lines[index - 1] ?? ''
    const delimiter = lines[index] ?? ''
    if ((header.match(/\|/g) ?? []).length < 2) continue
    if (!/^\s*\|?[\s:-]*-[\s|:-]*\|?\s*$/.test(delimiter)) continue
    if (!/[-]{2,}/.test(delimiter)) continue
    return true
  }
  return false
}

function assertSupportedMarkdown(text: string, label: string): void {
  assert.match(text, /^#{1,6}\s+\S/mu, `${label}: heading`)
  assert.match(text, /\*\*[^*\n]+\*\*/u, `${label}: bold`)
  assert.match(text, /^\s*(?:[-*+]|\d+\.)\s+\S/mu, `${label}: list`)
  assert.match(text, /`[^`\n]+`/u, `${label}: inline code`)
  assert.equal(hasMarkdownTable(text), false, `${label}: no Markdown table`)
}

/** No template may leak a local path, an internal session id or an entry field. */
function assertNoLocalPathsOrEntry(text: string, label: string): void {
  assert.doesNotMatch(text, /\/Users\/|\.scratch\/|worker-session:/u, `${label}: local/internal path`)
  assert.doesNotMatch(text, /^\s*入口：|^\s*Entry: /mu, `${label}: no entry field`)
}

function optionLines(text: string): string[] {
  return text.split('\n').filter(line => /^\d\. \*\*/.test(line))
}

test('the model-distillation-v2/44 long-summary fixture is a one-screen message with the title once', () => {
  for (const blockedCause of [undefined, 'integration-conflict'] as const) {
    const event = needsHumanEvent({
      tickets: [ticket({
        ...(blockedCause === undefined ? {} : { blockedCause }),
        lastExecution: 2,
        lastExecutionStatus: 'blocked',
        lastExecutionSummary: LONG_SUMMARY,
        lastExecutionUnresolved: [UNRESOLVED],
      })],
    })
    const zh = renderNotification(event, 'zh')
    const en = renderNotification(event, 'en')
    assert.ok(zh.length <= 600, `blockedCause=${blockedCause ?? 'none'}: zh is ${zh.length} chars (<= 600)`)
    assert.ok(en.length <= 900, `blockedCause=${blockedCause ?? 'none'}: en is ${en.length} chars (<= 900)`)
    assert.equal((zh.match(new RegExp(TITLE, 'gu')) ?? []).length, 1, 'zh: the ticket title appears once')
    assert.equal((en.match(new RegExp(TITLE, 'gu')) ?? []).length, 1, 'en: the ticket title appears once')
    assert.match(zh, new RegExp(`^- \`${TICKET_ID}\` · .* — 被阻塞（blocked）：`, 'mu'))
    assert.match(en, new RegExp(`^- \`${TICKET_ID}\` · .* — blocked: `, 'm'))
    assert.match(zh, /…/u, 'zh: an overlong first sentence is truncated')
    assert.match(en, /…/u, 'en: an overlong first sentence is truncated')
    assert.doesNotMatch(zh, /未决|后续建议|最新执行摘要/u)
    assert.doesNotMatch(en, /unresolved:suggested continuation|latest execution summary/iu)
    assert.doesNotMatch(zh, new RegExp(UNRESOLVED, 'u'))
    assert.doesNotMatch(en, new RegExp(UNRESOLVED, 'u'))
    assert.doesNotMatch(zh, /A second sentence with details/u)
    assert.doesNotMatch(en, /A second sentence with details/u)
    assertNoLocalPathsOrEntry(zh, `zh/${blockedCause ?? 'none'}`)
    assertNoLocalPathsOrEntry(en, `en/${blockedCause ?? 'none'}`)
    assertSupportedMarkdown(zh, `zh/${blockedCause ?? 'none'}`)
    assertSupportedMarkdown(en, `en/${blockedCause ?? 'none'}`)
    assert.equal(optionLines(zh).length, 3)
    assert.equal(optionLines(en).length, 3)
  }
})

test('the reason uses blockedCause then the summary first sentence, and falls back when both are missing', () => {
  const fromCause = renderNotification(needsHumanEvent({
    tickets: [ticket({
      blockedCause: 'integration-conflict',
      lastExecutionSummary: 'The merge conflicted in src/a.ts. The second sentence is extra.',
    })],
  }), 'zh')
  assert.match(fromCause, /合并冲突（integration-conflict）；The merge conflicted in src\/a\.ts/u)
  assert.doesNotMatch(fromCause, /The second sentence is extra/u)

  const fromSummaryEn = renderNotification(needsHumanEvent({
    tickets: [ticket({ lastExecutionSummary: 'The verification harness timed out. A trailing sentence stays out.' })],
  }), 'en')
  assert.match(fromSummaryEn, /— blocked: The verification harness timed out\.$/mu)
  assert.doesNotMatch(fromSummaryEn, /A trailing sentence stays out/u)

  const fromSummaryZh = renderNotification(needsHumanEvent({
    tickets: [ticket({ lastExecutionSummary: '验证脚本超时。第二句不该出现。' })],
  }), 'zh')
  assert.match(fromSummaryZh, /— 被阻塞（blocked）：验证脚本超时。$/mu)
  assert.doesNotMatch(fromSummaryZh, /第二句不该出现/u)

  const zhFallback = renderNotification(needsHumanEvent({ tickets: [ticket({})] }), 'zh')
  const enFallback = renderNotification(needsHumanEvent({ tickets: [ticket({})] }), 'en')
  assert.match(zhFallback, /— 被阻塞（blocked）：等待人工处置$/mu)
  assert.match(enFallback, /— blocked: waiting for a human$/mu)
})

test('the next step prefers the continuation first sentence and otherwise uses the existing suggestion', () => {
  const withContinuation = renderNotification(needsHumanEvent({
    tickets: [ticket({
      blockedCause: 'integration-conflict',
      lastExecutionSummary: LONG_SUMMARY,
      lastExecutionContinuation: FULL_CONTINUATION,
    })],
  }), 'en')
  assert.match(withContinuation, /^\*\*Next step:\*\* Re-run the live acceptance after fixing the fixture\.$/mu)
  assert.doesNotMatch(withContinuation, /Do not quote this second sentence/u)
  assert.doesNotMatch(withContinuation, /resolve the merge conflict/u, 'the continuation wins over the generic suggestion')

  const fromSuggestion = renderNotification(needsHumanEvent({
    tickets: [ticket({
      blockedCause: 'integration-conflict',
      lastExecutionSummary: 'The merge conflicted in src/a.ts.',
    })],
  }), 'zh')
  assert.match(fromSuggestion, /^\*\*下一步：\*\* 先解决合并冲突.*`requeue_integration`/mu)
  assert.match(fromSuggestion, /票推回待集成。$/mu)

  const enSuggestion = renderNotification(needsHumanEvent({
    tickets: [ticket({ blockedCause: 'integration-conflict' })],
  }), 'en')
  assert.match(enSuggestion, /^\*\*Next step:\*\* resolve the merge conflict, then have the Domain Lead `requeue_integration`/mu)
  assert.match(enSuggestion, /returns to `review`\.$/mu)
})

test('missing facts fall back to readable zh/en wording instead of dropping the section', () => {
  const empty: NotifyEvent = {
    kind: 'run.needs-human',
    workspace: '/Users/habo.hai/zdtc/code/ai-platform/feat-model-distillation-v2',
    feature: FEATURE,
    stateVersion: 'needs-human:empty',
    tickets: [],
  }
  const zh = renderNotification(empty, 'zh')
  const en = renderNotification(empty, 'en')
  assert.match(zh, /^- 这个 feature 需要人处理。$/mu)
  assert.match(zh, /^\*\*下一步：\*\* 详细原因在票里；请直接回复你的决定。$/mu)
  assert.match(en, /^- this feature needs a human\.$/mu)
  assert.match(en, /^\*\*Next step:\*\* the detail is in the ticket; reply with your decision\.$/mu)
  assertSupportedMarkdown(zh, 'zh fallback')
  assertSupportedMarkdown(en, 'en fallback')
  assertNoLocalPathsOrEntry(zh, 'zh fallback')
  assertNoLocalPathsOrEntry(en, 'en fallback')
})

test('review findings, draft and dispatch-failed each render a compact actionable summary', () => {
  const review = needsHumanEvent({
    stateVersion: 'needs-human:review@findings@cycle-3',
    deferred: true,
    tickets: [ticket({ id: '02-draft', title: 'Draft follow-up', execution: 'draft' })],
    review: { verdict: 'findings', cycle: 3 },
    run: { status: 'needs-decision' },
  })
  const draft = needsHumanEvent({
    stateVersion: 'needs-human:02-draft@draft#0~Draft follow-up',
    deferred: true,
    tickets: [ticket({ id: '02-draft', title: 'Draft follow-up', execution: 'draft' })],
  })
  const dispatch = needsHumanEvent({
    stateVersion: 'needs-human:run@dispatch-failed@2026-12-21T10:00:00.000Z',
    tickets: [],
    run: { status: 'stopped', stopReason: 'dispatch-failed', detail: 'the requirement worktree is dirty: src/a.ts' },
  })

  const reviewZh = renderNotification(review, 'zh')
  const reviewEn = renderNotification(review, 'en')
  assert.match(reviewZh, /^- 整体评审 findings（第 3 轮）$/mu)
  assert.match(reviewZh, /`superagent_review`/u)
  assert.match(reviewZh, /^1\. \*\*按建议处理\*\*：.*按 findings|^1\. \*\*按建议处理\*\*：.*findings/mu)
  assert.match(reviewEn, /^- overall review findings \(cycle 3\)$/mu)
  assert.match(reviewEn, /The overall review findings \(cycle 3\): edit or add tickets/mu)
  assert.match(reviewEn, /^2\. \*\*Decline\*\*: .*run stays `needs-decision`/mu)
  assert.equal((reviewZh.match(/Draft follow-up/gu) ?? []).length, 1)
  assert.equal((reviewEn.match(/Draft follow-up/gu) ?? []).length, 1)

  const draftZh = renderNotification(draft, 'zh')
  const draftEn = renderNotification(draft, 'en')
  assert.match(draftZh, /^- `02-draft` · Draft follow-up — 待定稿（draft）：等待定稿$/mu)
  assert.match(draftZh, /^1\. \*\*按建议处理\*\*：.*`set_execution` 把它定稿为 `pending`.*可调度/mu)
  assert.match(draftZh, /^2\. \*\*拒绝\*\*：不定稿.*`cancel`/mu)
  assert.match(draftEn, /^- `02-draft` · Draft follow-up — draft: awaiting finalisation$/mu)
  assert.match(draftEn, /^1\. \*\*Act on the suggestion\*\*: .*`set_execution`/mu)
  assert.match(draftEn, /^2\. \*\*Decline\*\*: Do not finalise it.*`cancel`/mu)

  const dispatchZh = renderNotification(dispatch, 'zh')
  const dispatchEn = renderNotification(dispatch, 'en')
  assert.match(dispatchZh, /^- run 在派发 Worker 前停止（`dispatch-failed`）：the requirement worktree is dirty: src\/a\.ts$/mu)
  assert.match(dispatchZh, /^1\. \*\*按建议处理\*\*：.*重新授权或重试/mu)
  assert.match(dispatchZh, /^2\. \*\*拒绝\*\*：不重试/mu)
  assert.match(dispatchEn, /^- run stopped before dispatching a Worker \(`dispatch-failed`\): the requirement worktree is dirty: src\/a\.ts$/mu)
  assert.match(dispatchEn, /^1\. \*\*Act on the suggestion\*\*: .*re-authorizes or retries the run/mu)
  assert.match(dispatchEn, /^2\. \*\*Decline\*\*: Do not retry; the run stays stopped/mu)

  for (const [label, event] of [['review', review], ['draft', draft], ['dispatch', dispatch]] as const) {
    for (const language of ['zh', 'en'] as const) {
      const text = renderNotification(event, language)
      assertSupportedMarkdown(text, `${label}/${language}`)
      assertNoLocalPathsOrEntry(text, `${label}/${language}`)
      assert.equal(optionLines(text).length, 3, `${label}/${language}: three reply options`)
    }
  }
})

test('reply options keep their actionable semantics without repeating ticket titles', () => {
  const blocked = needsHumanEvent({
    tickets: [ticket({ blockedCause: 'integration-conflict' })],
  })
  const zh = renderNotification(blocked, 'zh')
  assert.match(zh, /^1\. \*\*按建议处理\*\*：解冲突后 `requeue_integration`.*票回到 `review`/mu)
  assert.match(zh, /^2\. \*\*拒绝\*\*：不按建议处理.*`cancel`.*`dropped`/mu)
  assert.match(zh, /^3\. \*\*挂起\*\*：.*不改票、不重跑、不重新评审.*不会重复提醒/mu)

  const en = renderNotification(blocked, 'en')
  assert.match(en, /^1\. \*\*Act on the suggestion\*\*: Resolve the conflict and `requeue_integration`.*returns to `review`/mu)
  assert.match(en, /^2\. \*\*Decline\*\*: Do not act on the suggestion;.*`cancel`.*`dropped`/mu)
  assert.match(en, /^3\. \*\*Hold\*\*: keep the current state — no ticket change, no rerun, no new review/mu)

  for (const text of [zh, en]) {
    assert.doesNotMatch(optionLines(text).join('\n'), new RegExp(TITLE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'u'),
      'the reply options do not repeat the ticket title')
    assert.doesNotMatch(optionLines(text).join('\n'), /01-first|02-draft/u)
    assert.equal(optionLines(text).length, 3)
  }

  const needsDecision = renderNotification(needsHumanEvent({
    tickets: [ticket({ execution: 'needs-decision', title: 'Answer the open question', lastExecutionSummary: 'Needs a decision.' })],
  }), 'zh')
  assert.match(needsDecision, /^1\. \*\*按建议处理\*\*：回答待决问题后.*`answer`.*`pending` 重跑/mu)
  assert.match(needsDecision, /^2\. \*\*拒绝\*\*：不回答.*`cancel`/mu)
})

test('coalesced and digest messages reuse the same compact ticket line, next step and reply block', () => {
  const event = needsHumanEvent()
  for (const language of ['zh', 'en'] as const) {
    const single = renderNotification(event, language)
    const singleLines = single.split('\n').filter(line => line.trim() !== '')
    const ticketLine = singleLines.find(line => line.includes(' · ')) ?? ''
    const stepLine = singleLines.find(line => /^\*\*(?:下一步|Next step)/u.test(line)) ?? ''
    const options = optionLines(single)
    assert.ok(ticketLine !== '' && stepLine !== '' && options.length === 3)
    const step = stepLine.replace(/^\*\*(?:下一步：|Next step:)\*\* /u, '')
    for (const grouped of [
      renderCoalescedNotification([event], language),
      renderDigestNotification([event], language),
    ]) {
      assert.ok(grouped.includes(ticketLine.replace(/^- /u, '')), 'the grouped message reuses the exact ticket line')
      assert.ok(grouped.includes(step), 'the grouped message reuses the next-step sentence')
      for (const option of options) assert.ok(grouped.includes(option), 'the grouped message reuses the reply block')
      assertNoLocalPathsOrEntry(grouped, `grouped/${language}`)
      assertSupportedMarkdown(grouped, `grouped/${language}`)
      assert.doesNotMatch(grouped, /最新执行摘要|后续建议|未决：/u)
      assert.doesNotMatch(grouped, /latest execution summary|suggested continuation|unresolved:/iu)
      assert.equal((grouped.match(new RegExp(TITLE, 'gu')) ?? []).length, 1, 'the ticket title appears once')
    }
  }
})

const WORKSPACE = '/Users/habo.hai/zdtc/code/ai-platform/feat-model-distillation-v2'

const DELIVERY_TITLE = '登录改造已完成'
const DELIVERY_SUMMARY = '新的登录流程已经上线，旧入口仍然可用。'

function completedEvent(overrides: Partial<NotifyEvent> = {}): NotifyEvent {
  return {
    kind: 'run.completed',
    workspace: WORKSPACE,
    feature: FEATURE,
    stateVersion: 'completed:review-2',
    tickets: [],
    review: { verdict: 'pass', cycle: 2 },
    delivery: { title: DELIVERY_TITLE, summary: DELIVERY_SUMMARY },
    ...overrides,
  }
}

function orchestratorFailedEvent(overrides: Partial<NotifyEvent> = {}): NotifyEvent {
  return {
    kind: 'run.orchestrator-failed',
    workspace: WORKSPACE,
    feature: FEATURE,
    stateVersion: 'orchestrator-failed:contract-tag-missing:2026-12-22T10:00:00.000Z',
    tickets: [],
    orchestratorFailure: {
      kind: 'contract-tag-missing',
      message: 'repository "repo" has no contract tag',
      at: '2026-12-22T10:00:00.000Z',
    },
    ...overrides,
  }
}

test('a delivery is exactly two plain-text lines: 已交付 / Delivered plus the written title, then the written summary verbatim', () => {
  const zh = renderNotification(completedEvent(), 'zh')
  const en = renderNotification(completedEvent(), 'en')
  assert.equal(zh, `已交付：${DELIVERY_TITLE}\n${DELIVERY_SUMMARY}`)
  assert.equal(en, `Delivered: ${DELIVERY_TITLE}\n${DELIVERY_SUMMARY}`)
  for (const [label, text] of [['zh', zh], ['en', en]] as const) {
    // The internal feature directory, a ticket id, a status list and a count
    // must all stay out of a delivery message.
    assert.doesNotMatch(text, /model-distillation-v2|45|\b2\b|done|round|轮|张票/u, `${label}: no internal fact`)
    assertNoLocalPathsOrEntry(text, label)
    assert.equal(text.endsWith('\n'), false, `${label}: no trailing newline`)
    const lines = text.split('\n')
    assert.equal(lines.length, 2, `${label}: exactly two lines`)
    assert.equal(lines[1], DELIVERY_SUMMARY, `${label}: the Domain Lead summary is the second line verbatim`)
    assert.doesNotMatch(text, /^#|\*\*|交付了什么|结果如何|是否需要人操作|整体验收通过|无需处理|What was delivered|The result|Do you need to do anything|overall review passed|nothing to do|"tag"|button|behaviors|actionId/u,
      `${label}: no heading, bold fixed labels, card JSON, button or action`)
  }
  assert.equal(zh.split('\n')[0], `已交付：${DELIVERY_TITLE}`)
  assert.equal(en.split('\n')[0], `Delivered: ${DELIVERY_TITLE}`)
})

test('a delivery event without a written summary is never rendered', () => {
  const withoutSummary = completedEvent({ delivery: undefined })
  assert.throws(
    () => renderNotification(withoutSummary, 'zh'),
    /written title and summary/u,
    'no fallback message may be invented',
  )
  assert.throws(
    () => renderNotification(completedEvent({ delivery: { title: '  ', summary: 'x' } }), 'en'),
    /non-empty delivery title/u,
  )
  assert.throws(
    () => renderNotification(completedEvent({ delivery: { title: '登录改造已完成', summary: '  ' } }), 'zh'),
    /non-empty delivery summary/u,
    'a missing summary never produces invented content',
  )
  assert.throws(
    () => renderDeliveryNotification(needsHumanEvent(), 'en'),
    /requires a run.completed event/u,
    'only a completed delivery uses the two-line template',
  )
})

test('a delivery result is never coalesced or digested', () => {
  assert.throws(
    () => renderCoalescedNotification([completedEvent()], 'zh'),
    /never\s+coalesced or digested/u,
  )
  assert.throws(
    () => renderDigestNotification([completedEvent()], 'en'),
    /never\s+coalesced or digested/u,
  )
})

test('several overnight deliveries become one plain-text summary that keeps every item verbatim', () => {
  const longSummary = `${'这是一句由负责人写下的具体交付说明，包含全部细节。'.repeat(40)}`
  assert.ok(longSummary.length > 600, 'the fixture is longer than any storage or display limit')
  const first = completedEvent({
    feature: 'login-flow',
    stateVersion: 'completed:review-2',
    delivery: { title: '登录改造已完成', summary: '新的登录流程已经上线，旧入口仍然可用。' },
  })
  const second = completedEvent({
    feature: 'export-center',
    stateVersion: 'completed:review-3',
    delivery: { title: '导出中心支持断点续传', summary: longSummary },
  })
  const third = completedEvent({
    feature: 'billing',
    stateVersion: 'completed:review-4',
    delivery: { title: '账单对账已交付', summary: '对账结果现在可以直接在账单页下载。' },
  })
  const expectedZh = [
    '已交付：登录改造已完成',
    '新的登录流程已经上线，旧入口仍然可用。',
    '',
    '已交付：导出中心支持断点续传',
    longSummary,
    '',
    '已交付：账单对账已交付',
    '对账结果现在可以直接在账单页下载。',
  ].join('\n')
  const zh = renderDeliverySummaryNotification([first, second, third], 'zh')
  assert.equal(zh, expectedZh, 'each item is the unchanged two-line delivery, one blank line apart')
  assert.equal(zh.split('已交付：').length - 1, 3, 'every delivery keeps its own 已交付 prefix exactly once')
  for (const event of [first, second, third]) {
    assert.ok(zh.includes(`已交付：${event.delivery!.title}`), `${event.feature}: the written title is kept verbatim`)
    assert.ok(zh.includes(event.delivery!.summary), `${event.feature}: the written summary is kept whole, never truncated`)
  }
  assert.ok(zh.includes(longSummary), 'a long written summary is not cut at any display or storage limit')
  assert.equal(zh.endsWith('\n'), false, 'no trailing newline or blank last line')
  assert.doesNotMatch(zh, /^#|\*\*|交付了什么|结果如何|是否需要人操作|整体验收通过|无需处理|"tag"|button|behaviors|actionId|另有|Progress summary|Recent progress/u,
    'no heading, bold labels, fixed three-part template, count, card markup or model-style summary')
  for (const event of [first, second, third]) {
    assert.equal(zh.includes(event.feature), false, `${event.feature}: the internal directory name never appears`)
  }

  const expectedEn = [
    'Delivered: 登录改造已完成',
    '新的登录流程已经上线，旧入口仍然可用。',
    '',
    'Delivered: 导出中心支持断点续传',
    longSummary,
    '',
    'Delivered: 账单对账已交付',
    '对账结果现在可以直接在账单页下载。',
  ].join('\n')
  const en = renderDeliverySummaryNotification([first, second, third], 'en')
  assert.equal(en, expectedEn, 'English keeps the same plain-text summary structure')
  assert.equal(en.split('Delivered: ').length - 1, 3)
  assert.ok(en.includes(longSummary), 'English never truncates the written summary either')
  assert.doesNotMatch(en, /^#|\*\*|What was delivered|The result|Do you need to do anything|overall review passed|nothing to do|"tag"|button|behaviors|actionId/u)
})

test('a one-item delivery summary is exactly the 03 two-line message; non-deliveries and empty input are refused', () => {
  const single = completedEvent()
  for (const language of ['zh', 'en'] as const) {
    assert.equal(
      renderDeliverySummaryNotification([single], language),
      renderDeliveryNotification(single, language),
      `${language}: a lone quiet-held delivery keeps the unchanged two-line format`,
    )
    assert.equal(renderDeliverySummaryNotification([single], language).split('\n').length, 2)
  }
  assert.throws(() => renderDeliverySummaryNotification([], 'zh'), /requires at least one delivery/u)
  for (const language of ['zh', 'en'] as const) {
    assert.throws(
      () => renderDeliverySummaryNotification([single, needsHumanEvent()], language),
      /may carry only run\.completed/u,
      `${language}: a decision request can never enter the delivery summary`,
    )
  }
})

test('an orchestrator failure is a short human alert: what happened and what you need to do', () => {
  const zh = renderNotification(orchestratorFailedEvent(), 'zh')
  const en = renderNotification(orchestratorFailedEvent(), 'en')
  assert.equal(zh, [
    '## 这次自动推进没有成功',
    '',
    '**发生了什么：** 这项工作的仓库还没有登记约定标记，所以暂时不能自动开始。',
    '',
    '**需要你做什么：** 请到「待你处理」确认原因后重新授权或重试这次工作；也可以直接在这个对话里回一句你的决定。',
    '',
  ].join('\n'))
  assert.equal(en, [
    '## The automated work did not complete',
    '',
    '**What happened:** A repository for this work has no contract tag yet, so it cannot start automatically.',
    '',
    '**What you need to do:** Open "waiting for you", confirm the cause, then re-authorize or retry the run; '
      + 'you can also reply in this chat with your decision.',
    '',
  ].join('\n'))
  for (const [label, text] of [['zh', zh], ['en', en]] as const) {
    // The raw failure kind and Worker message only belong in a card's
    // collapsed technical details, never in the title or first paragraph.
    assert.doesNotMatch(text, /\[Superagent|编排者失败|orchestrator failed|model-distillation-v2|contract-tag-missing|repository "repo" has no contract tag|\bfeature\b/u,
      `${label}: no old template prefix, raw kind, raw Worker message or feature slug`)
    assert.doesNotMatch(text, /出了什么事|回复选项|Reply options|^1\. \*\*/mu, `${label}: not the old alert or a four-line decision card`)
    assert.equal(text.split('\n').filter(line => line.trim() !== '').length, 3, `${label}: heading plus two short lines`)
  }

  // The shared derivation offers the same human summary and next step to
  // cards, with the raw facts available only as technical details.
  for (const language of ['zh', 'en'] as const) {
    const content = deriveNotificationContent(orchestratorFailedEvent(), language)
    assert.equal(content.title, language === 'zh' ? '这次自动推进没有成功' : 'The automated work did not complete')
    assert.doesNotMatch(`${content.title}\n${content.summary}\n${content.action}`, /contract-tag-missing|repository "repo"|model-distillation-v2/u)
    assert.equal(content.needsAction, true)
    assert.equal(content.tone, 'alert')
    const details = content.technicalDetails.join('\n')
    assert.match(details, /contract-tag-missing/u, `${language}: raw kind is kept in technical details`)
    assert.match(details, /repository "repo" has no contract tag/u, `${language}: raw message is kept in technical details`)
    assert.match(details, /model-distillation-v2/u, `${language}: slug is only technical details`)
  }
})

test('unknown orchestrator failure kinds use a readable fallback that never echoes the raw token', () => {
  const event = orchestratorFailedEvent({
    orchestratorFailure: {
      kind: 'some-new-internal-kind' as never,
      message: 'raw Worker diagnostic with tokens',
      at: '2026-12-22T10:00:00.000Z',
    },
  })
  for (const language of ['zh', 'en'] as const) {
    const text = renderNotification(event, language)
    const content = deriveNotificationContent(event, language)
    assert.equal(text.includes('some-new-internal-kind'), false, `${language}: raw kind token stays hidden`)
    assert.equal(text.includes('raw Worker diagnostic'), false, `${language}: raw Worker detail stays hidden`)
    assert.match(content.summary, language === 'zh' ? /具体原因还在确认/u : /exact cause is still being checked/u)
    assert.match(content.technicalDetails.join('\n'), /some-new-internal-kind/u, `${language}: raw kind is still available as technical detail`)
  }
})

test('coalesced and digest messages group by requirement with readable titles and no scheduling jargon', () => {
  const events = [
    orchestratorFailedEvent(),
    orchestratorFailedEvent({ stateVersion: 'orchestrator-failed:model-error:2026-12-22T11:00:00.000Z' }),
  ]
  for (const language of ['zh', 'en'] as const) {
    const zh = language === 'zh'
    for (const [name, text] of [
      ['coalesced', renderCoalescedNotification(events, language)],
      ['digest', renderDigestNotification(events, language)],
    ] as const) {
      const label = `${name}/${language}`
      assertSupportedMarkdown(text, label)
      assertNoLocalPathsOrEntry(text, label)
      assert.match(text, zh
        ? new RegExp(`^## ${name === 'coalesced' ? '近期的进展' : '进展摘要'}$`, 'mu')
        : new RegExp(`^## ${name === 'coalesced' ? 'Recent progress' : 'Progress summary'}$`, 'mu'), `${label}: human heading`)
      assert.doesNotMatch(text, /\[Superagent|合并窗口|coalescing window|被折叠|folded|有 \d+ 件事|has \d+ event|event\(s\)|feature /u,
        `${label}: no internal scheduling wording or counts`)
      assert.match(text, zh
        ? /^### 这次自动推进没有成功 · 需求 `model-distillation-v2`$/mu
        : /^### The automated work did not complete · requirement `model-distillation-v2`$/mu,
      `${label}: fallback requirement heading uses the event title and keeps the slug secondary`)
      assert.match(text, zh ? /^\*\*需要你决定或处理\*\*$/mu : /^\*\*Needs your decision or action\*\*$/mu, `${label}: action section`)
      assert.match(text, zh
        ? /这项工作的仓库还没有登记约定标记，所以暂时不能自动开始。/u
        : /A repository for this work has no contract tag yet, so it cannot start automatically\./u, `${label}: mapped human failure sentence`)
      assert.match(text, zh ? /^  - \*\*发生了什么：\*\* /mu : /^  - \*\*What happened:\*\* /mu, `${label}: short label`)
      assert.match(text, zh ? /^  - \*\*需要你做什么：\*\* /mu : /^  - \*\*What you need to do:\*\* /mu, `${label}: action line`)
      assert.equal(text.includes('contract-tag-missing'), false, `${label}: raw failure kind stays out of the post`)
      assert.equal(text.includes('repository "repo" has no contract tag'), false, `${label}: raw Worker message stays out of the post`)
      assert.doesNotMatch(text, /目前不需要你操作|暂时不需要你操作|Nothing is needed from you right now|nothing to do/u,
        `${label}: an action-needed summary never says no action is needed`)
      assert.equal(optionLines(text).length, 0, `${label}: no legacy needs-human reply options`)
    }
  }
})

test('mixed coalesced and digest messages put items needing a person first and keep 04 reply options', () => {
  const events = [needsHumanEvent(), orchestratorFailedEvent()]
  for (const language of ['zh', 'en'] as const) {
    const zh = language === 'zh'
    for (const [name, text] of [
      ['coalesced', renderCoalescedNotification(events, language)],
      ['digest', renderDigestNotification(events, language)],
    ] as const) {
      const label = `${name}/${language}`
      assertSupportedMarkdown(text, label)
      assertNoLocalPathsOrEntry(text, label)
      assert.match(text, zh ? /^\*\*需要你决定或处理\*\*$/mu : /^\*\*Needs your decision or action\*\*$/mu, `${label}: action section first`)
      assert.match(text, zh ? /^  - \*\*需要你做什么：\*\* /mu : /^  - \*\*What you need to do:\*\* /mu, `${label}: bold action label`)
      assert.match(text, zh ? /^\*\*回复选项\*\*/mu : /^\*\*Reply options\*\*/mu, `${label}: 04 reply block`)
      assert.equal(optionLines(text).length, 3, `${label}: three reply options`)
      assert.match(text, zh ? /^1\. \*\*按建议处理\*\*/mu : /^1\. \*\*Act on the suggestion\*\*/mu, `${label}: option semantics`)
      assert.match(text, /`model-distillation-v2\/44` · /u, `${label}: legacy needs-human ticket row survives`)
      assert.match(text, zh ? /这次自动推进没有成功/u : /The automated work did not complete/u, `${label}: human failure title`)
      assert.doesNotMatch(text, /\[Superagent|\[\*\*needs a human\*\*\]|\[\*\*needs-human|\[\*\*orchestrator failed\*\*\]/u,
        `${label}: no old bracket kind labels or template prefix`)
      assert.doesNotMatch(text, /目前不需要你操作|Nothing is needed from you right now/u,
        `${label}: a summary with an action item never claims no action is needed`)
    }
  }
})

test('rendering never mutates the event, stateVersion or the fields detection owns', () => {
  const event = needsHumanEvent()
  const snapshot = structuredClone(event)
  const version = event.stateVersion
  renderNotification(event, 'zh')
  renderNotification(event, 'en')
  renderCoalescedNotification([event], 'en')
  renderDigestNotification([event], 'zh')
  assert.deepEqual(event, snapshot)
  assert.equal(event.stateVersion, version)
})

/** One escalated human decision request event; the only production needs-human shape. */
function decisionEvent(overrides: Partial<NotifyEvent> = {}): NotifyEvent {
  return {
    kind: 'run.needs-human',
    workspace: '/Users/habo.hai/zdtc/code/ai-platform/feat-model-distillation-v2',
    feature: FEATURE,
    stateVersion: 'needs-human:hd-aaa@v1',
    itemKey: 'decision:hd-aaa',
    tickets: [],
    humanDecision: {
      id: 'hd-aaa',
      version: 1,
      source: 'needs-decision',
      task: TICKET_ID,
      title: '选择这次验收的范围',
      decide: '是否允许把验收范围扩大到 src/outside-scope.ts？',
      whyNow: '这张票已经因为写范围不足停下，再跑一次仍会被拒。',
      recommendation: '把写范围扩大到 src/outside-scope.ts 后重跑这张票。',
      howToReply: '回复 1 同意扩大范围 / 2 保持原范围 / 3 先挂起',
    },
    ...overrides,
  }
}

test('an escalated decision renders exactly the written title plus four lines', () => {
  const event = decisionEvent()
  const zh = renderNotification(event, 'zh').trimEnd().split('\n')
  assert.equal(zh[0], '## 选择这次验收的范围')
  assert.equal(zh[1], '')
  assert.deepEqual(zh.slice(2), [
    '**要你决定什么：** 是否允许把验收范围扩大到 src/outside-scope.ts？',
    '**为什么现在需要你：** 这张票已经因为写范围不足停下，再跑一次仍会被拒。',
    '**我的建议：** 把写范围扩大到 src/outside-scope.ts 后重跑这张票。',
    '**你可以怎么回：** 回复 1 同意扩大范围 / 2 保持原范围 / 3 先挂起',
  ])

  const en = renderNotification(event, 'en').trimEnd().split('\n')
  assert.equal(en[0], '## 选择这次验收的范围', 'the written title is verbatim in both languages')
  assert.deepEqual(en.slice(2), [
    '**What you need to decide:** 是否允许把验收范围扩大到 src/outside-scope.ts？',
    '**Why this needs you now:** 这张票已经因为写范围不足停下，再跑一次仍会被拒。',
    '**My recommendation:** 把写范围扩大到 src/outside-scope.ts 后重跑这张票。',
    '**How you can reply:** 回复 1 同意扩大范围 / 2 保持原范围 / 3 先挂起',
  ])
})

test('a decision message never renders ticket facts, a Worker, a UUID, a stack trace or a tool name', () => {
  // Even when ticket facts are present on the event (a legacy card path update
  // or a hand-built event), the decision body must use only the written text.
  const event = decisionEvent({
    tickets: [ticket({ lastExecutionSummary: LONG_SUMMARY, lastExecutionUnresolved: [UNRESOLVED] })],
  })
  for (const language of ['zh', 'en'] as const) {
    const text = renderNotification(event, language)
    for (const technical of [
      TICKET_ID,
      FEATURE,
      '.scratch/',
      '/Users/',
      'worker-session:',
      'superagent_task',
      'Reply options',
      'Next step',
    ]) {
      assert.equal(text.includes(technical), false, `${language}: ${technical} is not in the human message`)
    }
    assert.equal(hasMarkdownTable(text), false, `${language}: no table`)
    assert.equal(text.trimEnd().split('\n').length, 6, `${language}: a heading, a blank line and exactly four lines`)
  }
})

test('a legacy needs-human event without a written request keeps the 04 template', () => {
  // An old Host may have queued a snapshot before this build; it still renders.
  const text = renderNotification(needsHumanEvent(), 'en')
  assert.match(text, /## \[Superagent needs a human\]/u)
  assert.match(text, /\*\*Next step:\*\*/u)
})

test('the four decision labels are one shared source for the message and the card', () => {
  const zh = humanDecisionLineLabels('zh')
  assert.deepEqual(zh, {
    decide: '要你决定什么：',
    whyNow: '为什么现在需要你：',
    recommendation: '我的建议：',
    howToReply: '你可以怎么回：',
  })
  const en = humanDecisionLineLabels('en')
  const event = decisionEvent()
  const message = renderNotification(event, 'en')
  for (const label of [en.decide, en.whyNow, en.recommendation, en.howToReply]) {
    assert.ok(message.includes(`**${label}**`), `${label} is the same label in the message`)
  }
  const grouped = renderDigestNotification([event], 'en')
  for (const label of [en.decide, en.whyNow, en.recommendation, en.howToReply]) {
    assert.ok(grouped.includes(`**${label}**`), `${label} survives the digest`)
  }
})

test('a conversation question renders the same four lines and a ticket-less detail source', () => {
  const event = decisionEvent({
    humanDecision: {
      id: 'hd-conv',
      version: 1,
      sourceKind: 'conversation',
      topic: 'open-repair-ticket',
      title: '是否另开一张修复票',
      decide: '这次验收修复是否要单独开一张修复票？',
      whyNow: '修复会动到集成脚本，超出这个 feature 的范围。',
      recommendation: '单开一张修复票，这个 feature 先收尾。',
      howToReply: '回复 1 另开一张 / 2 先跳过 / 3 先放着',
    },
  })
  const zh = renderNotification(event, 'zh').trimEnd().split('\n')
  assert.equal(zh[0], '## 是否另开一张修复票')
  assert.equal(zh[1], '')
  assert.deepEqual(zh.slice(2), [
    '**要你决定什么：** 这次验收修复是否要单独开一张修复票？',
    '**为什么现在需要你：** 修复会动到集成脚本，超出这个 feature 的范围。',
    '**我的建议：** 单开一张修复票，这个 feature 先收尾。',
    '**你可以怎么回：** 回复 1 另开一张 / 2 先跳过 / 3 先放着',
  ], 'a conversation question uses the same written title plus four lines')
  for (const technical of ['open-repair-ticket', FEATURE, '03-decide', '.scratch/']) {
    assert.equal(renderNotification(event, 'zh').includes(technical), false,
      `${technical} stays out of the conversation body`)
  }

  const facts = {
    title: '是否另开一张修复票',
    topic: 'open-repair-ticket',
    whyNow: '修复会动到集成脚本，超出这个 feature 的范围。',
    recommendation: '单开一张修复票，这个 feature 先收尾。',
    howToReply: '回复 1 另开一张 / 2 先跳过 / 3 先放着',
    details: { note: '修复会影响集成脚本，需要另一张票的写范围。' },
  }
  const detail = renderHumanDecisionDetail(facts, 'zh')
  assert.match(detail, /^- \*\*来源：\*\* 会话里的提问$/mu, 'a conversation detail names its source instead of a ticket')
  assert.equal(detail.includes('票号'), false, 'no ticket number is invented')
  assert.match(detail, /补充说明：修复会影响集成脚本/u)
  assert.equal(detail.includes('这条请求还没有执行记录'), false,
    'a written note is a handling record, so the empty-record fallback is not used')
  assert.equal(hasMarkdownTable(detail), false)

  const en = renderHumanDecisionDetail(facts, 'en')
  assert.match(en, /^- \*\*Source:\*\* a question asked in the conversation$/mu)
  assert.match(en, /^  - note: /mu)
})

test('the detail message names the ticket, the reason and the handling record', () => {
  const facts = {
    title: '选择这次验收的范围',
    task: `${FEATURE}/44`,
    whyNow: '这张票已经因为写范围不足停下，再跑一次仍会被拒。',
    recommendation: '把写范围扩大到 src/outside-scope.ts 后重跑这张票。',
    howToReply: '回复 1 同意扩大范围 / 2 保持原范围 / 3 先挂起',
    sourceTitle: '44: 现场验收',
    details: {
      execution: 'needs-decision',
      lastExecution: 3,
      lastExecutionStatus: 'failed',
      summary: 'The worker could not finish the acceptance checks.',
      continuation: 'Re-run the live acceptance after fixing the fixture.',
      unresolved: [UNRESOLVED],
      needs: ['answer'],
    },
  }
  const zh = renderHumanDecisionDetail(facts, 'zh')
  const lines = zh.trimEnd().split('\n')
  assert.equal(lines[0], '## 选择这次验收的范围 · 详情', 'the detail heading is the post title')
  assert.equal(lines[1], '')
  assert.ok(zh.includes(`\`${FEATURE}/44\``), 'the ticket number is named')
  assert.ok(zh.includes('44: 现场验收'), 'the ticket title from escalation time is named')
  assert.match(zh, /^- \*\*票号：\*\*/mu)
  assert.match(zh, /^- \*\*原因：\*\* 这张票已经因为写范围不足停下/mu)
  assert.match(zh, /^- \*\*我的建议：\*\*/mu)
  assert.match(zh, /^- \*\*处理记录：\*\*$/mu)
  assert.match(zh, /#3 failed — The worker could not finish/u)
  assert.ok(zh.includes(UNRESOLVED), 'the unresolved item is part of the record')
  assert.match(zh, /需要你：answer/u)
  assert.match(zh, /后续建议：Re-run the live acceptance/u)
  assert.match(zh, /^- \*\*你可以怎么回：\*\*/mu)
  assert.equal(hasMarkdownTable(zh), false)

  const en = renderHumanDecisionDetail(facts, 'en')
  assert.equal(en.trimEnd().split('\n')[0], '## 选择这次验收的范围 · details')
  assert.match(en, /^- \*\*Ticket:\*\* `/mu)
  assert.match(en, /^- \*\*Handling record:\*\*$/mu)
  assert.match(en, /^  - latest execution: #3 failed/mu)
  assert.match(en, /^  - unresolved: /mu)
})

test('a detail message without readable detail data still names the ticket and the reason', () => {
  // The card records the four written lines, so a missing ledger cannot make
  // the detail message empty or claim a handling record it does not have.
  const facts = {
    title: 'Choose the write scope',
    task: 'demo/03-decide',
    whyNow: 'The ticket stopped because the write scope is too narrow.',
    recommendation: 'Widen the write scope and rerun the ticket.',
    howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
  }
  for (const language of ['zh', 'en'] as const) {
    const text = renderHumanDecisionDetail(facts, language)
    assert.ok(text.includes('demo/03-decide'), `${language}: the ticket number is still named`)
    assert.ok(text.includes(facts.whyNow), `${language}: the reason is still named`)
    assert.equal(text.includes('latest execution'), false, `${language}: no invented record`)
    assert.equal(hasMarkdownTable(text), false)
  }
  assert.match(renderHumanDecisionDetail(facts, 'zh'), /这条请求还没有执行记录/u)
  assert.match(renderHumanDecisionDetail(facts, 'en'), /has no execution record yet/u)
})

/** One open major repair request carrying the controller's written text. */
function repairEvent(overrides: Partial<NotifyEvent> = {}): NotifyEvent {
  return {
    kind: 'run.needs-human',
    workspace: '/Users/habo.hai/zdtc/code/ai-platform/feat-model-distillation-v2',
    feature: FEATURE,
    stateVersion: 'needs-human:repair:rr-aaa@v1',
    itemKey: 'repair:rr-aaa',
    tickets: [],
    majorRepair: {
      id: 'rr-aaa',
      version: 1,
      task: `${FEATURE}/06`,
      title: '这处改动要不要扩大授权范围',
      decide: '是否允许把这次修复改到授权边界之外的代码？',
      whyNow: '不扩大范围，这次修复重跑仍会被拒绝。',
      recommendation: '先扩大这一处授权范围，再由领域主责收尾。',
      howToReply: '回复 1 同意扩大 / 2 保持现状 / 3 先挂起',
    },
    ...overrides,
  }
}

test('a major repair request renders exactly the written title plus four lines', () => {
  const event = repairEvent()
  const zh = renderNotification(event, 'zh').trimEnd().split('\n')
  assert.equal(zh[0], '## 这处改动要不要扩大授权范围')
  assert.equal(zh[1], '')
  assert.deepEqual(zh.slice(2), [
    '**要你决定什么：** 是否允许把这次修复改到授权边界之外的代码？',
    '**为什么现在需要你：** 不扩大范围，这次修复重跑仍会被拒绝。',
    '**我的建议：** 先扩大这一处授权范围，再由领域主责收尾。',
    '**你可以怎么回：** 回复 1 同意扩大 / 2 保持现状 / 3 先挂起',
  ])
  const en = renderNotification(event, 'en').trimEnd().split('\n')
  assert.equal(en.length, 6, 'the same six lines in English')
  assert.equal(en[0], '## 这处改动要不要扩大授权范围', 'the written title is verbatim')
})

test('a repair-request message never renders a feature, ticket, Worker, path, error or tool name', () => {
  const event = repairEvent({
    tickets: [ticket({ lastExecutionSummary: LONG_SUMMARY, lastExecutionUnresolved: [UNRESOLVED] })],
  })
  for (const language of ['zh', 'en'] as const) {
    const text = renderNotification(event, language)
    for (const technical of [
      FEATURE,
      `${FEATURE}/06`,
      '.scratch/',
      '/Users/',
      'worker-session:',
      'superagent_task',
      'Reply options',
      'Next step',
    ]) {
      assert.equal(text.includes(technical), false, `${language}: ${technical} is not in the message`)
    }
    assert.equal(hasMarkdownTable(text), false, `${language}: no table`)
    assert.equal(text.trimEnd().split('\n').length, 6, `${language}: a heading and exactly four lines`)
  }
})

test('a repair request survives the quiet-hours digest with its four written lines', () => {
  const grouped = renderDigestNotification([repairEvent()], 'zh')
  assert.match(grouped, /这处改动要不要扩大授权范围/u)
  for (const line of [
    '是否允许把这次修复改到授权边界之外的代码？',
    '不扩大范围，这次修复重跑仍会被拒绝。',
    '先扩大这一处授权范围，再由领域主责收尾。',
    '回复 1 同意扩大 / 2 保持现状 / 3 先挂起',
  ]) {
    assert.ok(grouped.includes(line), `${line} survives the digest`)
  }
  assert.equal(grouped.includes('Reply options'), false, 'a written request never adds the generic 1/2/3 block')
  assert.match(grouped, /回复 1 同意扩大/u, 'the written reply line is the action bullet')
})

/** The system-written authorization request, as the observer hands it over. */
function authorizationDecisionEvent(overrides: Partial<NotifyEvent> = {}): NotifyEvent {
  return {
    kind: 'run.needs-human',
    workspace: '/Users/habo.hai/zdtc/code/ai-platform/feat-model-distillation-v2',
    feature: FEATURE,
    stateVersion: 'needs-human:hd-auth@v1',
    itemKey: 'decision:hd-auth',
    tickets: [],
    humanDecision: {
      id: 'hd-auth',
      version: 1,
      source: 'authorization',
      task: 'authorization',
      title: '需要你授权一次运行',
      decide: '要不要现在给这项工作授权一次运行？',
      whyNow: '这项工作已经准备好，但还没有覆盖它的运行授权，所以我还不能开工。',
      recommendation: '我的建议：授权一次，让已经准备好的工作开始跑。',
      howToReply: '点「按建议办」表示同意（授予动作仍由你在面板确认）；想改范围点「我有其他想法」；想先放着就点「先放着」。',
    },
    ...overrides,
  }
}

test('an authorization request renders exactly its written title plus four lines', () => {
  const event = authorizationDecisionEvent()
  const zh = renderNotification(event, 'zh').trimEnd().split('\n')
  assert.equal(zh[0], '## 需要你授权一次运行')
  assert.equal(zh[1], '')
  assert.deepEqual(zh.slice(2), [
    '**要你决定什么：** 要不要现在给这项工作授权一次运行？',
    '**为什么现在需要你：** 这项工作已经准备好，但还没有覆盖它的运行授权，所以我还不能开工。',
    '**我的建议：** 我的建议：授权一次，让已经准备好的工作开始跑。',
    '**你可以怎么回：** 点「按建议办」表示同意（授予动作仍由你在面板确认）；想改范围点「我有其他想法」；想先放着就点「先放着」。',
  ])

  const en = renderNotification(event, 'en').trimEnd().split('\n')
  assert.deepEqual(en.slice(2), [
    '**What you need to decide:** 要不要现在给这项工作授权一次运行？',
    '**Why this needs you now:** 这项工作已经准备好，但还没有覆盖它的运行授权，所以我还不能开工。',
    '**My recommendation:** 我的建议：授权一次，让已经准备好的工作开始跑。',
    '**How you can reply:** 点「按建议办」表示同意（授予动作仍由你在面板确认）；想改范围点「我有其他想法」；想先放着就点「先放着」。',
  ])

  for (const language of ['zh', 'en'] as const) {
    const text = renderNotification(event, language)
    for (const technical of [FEATURE, '.scratch/', '/Users/', 'authorization', 'Worker', 'superagent_', 'lark']) {
      assert.equal(text.includes(technical), false, `${language}: ${technical} is not in the human message`)
    }
    assert.equal(hasMarkdownTable(text), false, `${language}: no table`)
    assert.equal(text.trimEnd().split('\n').length, 6, `${language}: a heading, a blank line and exactly four lines`)
  }
})

test('the authorization request survives the morning digest with its four lines', () => {
  const event = authorizationDecisionEvent()
  const digest = renderDigestNotification([event], 'zh')
  assert.match(digest, /需要你授权一次运行/u)
  for (const label of ['要你决定什么：', '为什么现在需要你：', '我的建议：', '你可以怎么回：']) {
    assert.ok(digest.includes(label), `${label} survives the digest`)
  }
  // The morning digest keeps 04's grouped per-feature shape (it is not a
  // decision message); this ticket only requires that the four written lines
  // survive into it, which the assertions above prove.
})

test('the authorization detail names the scope and the ready Tasks, not a fake ticket number', () => {
  const facts = {
    title: '需要你授权一次运行',
    kind: 'authorization' as const,
    task: FEATURE,
    whyNow: '这项工作已经准备好，但还没有覆盖它的运行授权，所以我还不能开工。',
    recommendation: '我的建议：授权一次，让已经准备好的工作开始跑。',
    howToReply: '点「按建议办」表示同意。',
    details: { execution: 'blocked', scope: [`${FEATURE}/01-first`, `${FEATURE}/02-second`] },
  }
  const zh = renderHumanDecisionDetail(facts, 'zh')
  assert.ok(zh.includes('`' + FEATURE + '`'), 'the scope line names the feature in the detail view')
  assert.match(zh, /^- \*\*适用范围：\*\* /mu)
  assert.ok(zh.includes(`  - 授权范围：${FEATURE}/01-first；${FEATURE}/02-second`))
  assert.equal(zh.includes('票号'), false, 'an authorization request is not a ticket')
  assert.equal(zh.includes('authorization'), false, 'the synthetic task id is not shown')

  const en = renderHumanDecisionDetail(facts, 'en')
  assert.ok(en.includes('`' + FEATURE + '`'), 'the scope line names the feature in the detail view')
  assert.match(en, /^- \*\*Scope:\*\* /mu)
  assert.ok(en.includes(`  - scope: ${FEATURE}/01-first; ${FEATURE}/02-second`))
  assert.equal(en.includes('Ticket:'), false)
  assert.equal(hasMarkdownTable(en), false)
})


// --- feishu-human-loop/01: run.lifecycle rendering ---

function lifecycleEvent(
  phase: 'started' | 'completed' | 'stopped' | 'needs-decision' | 'findings',
  overrides: Partial<NotifyEvent> = {},
): NotifyEvent {
  const key = phase === 'findings'
    ? 'run-lifecycle:review:findings:cycle-3'
    : `run-lifecycle:grant:grant-run-1:${phase}`
  return {
    kind: 'run.lifecycle',
    workspace: '/workspace/demo',
    feature: 'demo',
    stateVersion: key,
    itemKey: key,
    tickets: [],
    lifecycle: {
      phase,
      ...(phase === 'findings' ? { cycle: 3 } : {}),
      ...(phase === 'stopped' || phase === 'needs-decision'
        ? {
            stopReason: 'no-progressable-work',
            detail: 'the change needs the Domain Lead\nbefore the run can continue.',
          }
        : {}),
    },
    ...overrides,
  }
}

const LIFECYCLE_HEADLINES: Record<string, readonly [string, string]> = {
  started: ['新需求已开始推进', 'Work has started on a new request'],
  completed: ['本轮工作已完成', 'This round of work is complete'],
  stopped: ['这次工作暂时停住了', 'This work has paused for now'],
  'needs-decision': ['有一件事需要你决定', 'Something needs your decision'],
  findings: ['整体评审还有问题待处理', 'The overall review still has issues to address'],
}

for (const phase of ['started', 'completed', 'stopped', 'needs-decision', 'findings'] as const) {
  test(`run.lifecycle ${phase} renders a plain button-less human post in zh and en`, () => {
    const event = lifecycleEvent(phase)
    const zh = renderNotification(event, 'zh')
    const en = renderNotification(event, 'en')
    assert.equal(zh.split('\n')[0], `## ${LIFECYCLE_HEADLINES[phase]![0]}`, 'zh: event-first heading, never the slug')
    assert.equal(en.split('\n')[0], `## ${LIFECYCLE_HEADLINES[phase]![1]}`, 'en: event-first heading, never the slug')
    assert.match(zh, /^\*\*需求：\*\* `demo`$/mu, 'zh: the slug is only a secondary identifier')
    assert.match(en, /^\*\*Requirement:\*\* `demo`$/mu, 'en: the slug is only a secondary identifier')
    assert.doesNotMatch(zh, /\[Superagent|^## .*demo/mu, 'zh: no old prefix and no slug in the title')
    assert.doesNotMatch(en, /\[Superagent|^## .*demo/mu, 'en: no old prefix and no slug in the title')
    if (phase === 'started' || phase === 'completed') {
      assert.match(zh, /^\*\*现在：\*\* /mu)
      assert.match(zh, /^\*\*需要你做什么：\*\* 暂时不需要你操作。$/mu)
      assert.match(zh, /^\*\*接下来：\*\* /mu)
      assert.match(en, /^\*\*Now:\*\* /mu)
      assert.match(en, /^\*\*What you need to do:\*\* Nothing is needed from you right now\.$/mu)
      assert.match(en, /^\*\*Next:\*\* /mu)
      assert.doesNotMatch(zh, /\*\*发生了什么：\*\*|\*\*需要你操作吗：\*\*/u, 'progress uses the Now / What you need to do / Next short labels')
      assert.match(zh, /需要你拍板时，会另发带前因后果的决策卡/u)
      assert.match(en, /separate decision card with the context will follow/u)
    } else {
      assert.match(zh, /^\*\*发生了什么：\*\* /mu)
      assert.match(zh, /^\*\*接下来：\*\* /mu)
      assert.match(zh, /^\*\*需要你操作吗：\*\* /mu)
      assert.match(en, /^\*\*What happened:\*\* /mu)
      assert.match(en, /^\*\*Next:\*\* /mu)
      assert.match(en, /^\*\*Do you need to do anything:\*\* /mu)
      assert.match(zh, /决策卡/u)
      assert.match(en, /decision card/u)
      assert.equal(zh.includes('已经停住（`stopped`）'), false, 'zh: no raw state token')
      assert.equal(en.includes('stopped (`stopped`)'), false, 'en: no raw state token')
    }
    for (const [language, text] of [['zh', zh], ['en', en]] as const) {
      assert.doesNotMatch(text, /no-progressable-work|the change needs the Domain Lead|`stopped`|`needs-decision`/u,
        `${language}: raw stop reason, raw detail and state tokens stay out of the post`)
      assert.equal(text.includes('"tag"'), false, `${language}: no card JSON`)
      assert.equal(text.includes('"behaviors"'), false, `${language}: no card actions`)
      assert.equal(text.includes('"type": "button"'), false, `${language}: no buttons`)
      assert.equal(text.includes('/workspace/'), false, `${language}: no local path`)
      assert.equal(text.includes('ticket 03'), false, `${language}: no ticket row is invented`)
      assert.equal(hasMarkdownTable(text), false, `${language}: no Markdown table`)
    }
  })
}

test('lifecycle stop phases map known reasons to human sentences and never echo raw internals', () => {
  for (const phase of ['stopped', 'needs-decision'] as const) {
    const zh = renderNotification(lifecycleEvent(phase), 'zh')
    const en = renderNotification(lifecycleEvent(phase), 'en')
    for (const text of [zh, en]) {
      assert.equal(text.includes('no-progressable-work'), false, 'raw stop reason stays out of the post')
      assert.equal(text.includes('the change needs the Domain Lead'), false, 'raw detail stays out of the post')
      assert.equal(text.includes('`stopped`'), false)
      assert.equal(text.includes('`needs-decision`'), false)
    }
    assert.match(zh, /^\*\*发生了什么：\*\* /mu)
    if (phase === 'stopped') {
      assert.match(zh, /目前没有可以继续推进的工作，正在等待其他工作完成或资源空出来。/u)
      assert.match(en, /There is no work that can move forward right now; it is waiting for other work to finish or for a free slot\./u)
      assert.match(zh, /请留意后续消息/u)
    } else {
      assert.match(zh, /这次工作停在了需要你决定的地方，领域主责正在整理前因后果。/u)
      assert.match(en, /This work is waiting on a decision from you; the Domain Lead is putting the context together\./u)
      assert.match(zh, /^\*\*需要你操作吗：\*\* 需要你决定/mu)
      assert.match(en, /^\*\*Do you need to do anything:\*\* Yes, your decision is needed/mu)
    }
    assert.match(en, /separate decision card with the context will follow/u)
  }

  const minimal = renderNotification({
    ...lifecycleEvent('stopped'),
    lifecycle: { phase: 'stopped' },
  }, 'zh')
  assert.match(minimal, /^\*\*发生了什么：\*\* 这次工作暂时停了下来，具体原因还在确认。$/mu)
  assert.match(minimal, /^\*\*需要你操作吗：\*\* 暂时不需要你操作；需要你拍板时，会另发带前因后果的决策卡。$/mu)
  assert.equal(minimal.includes('no-progressable-work'), false)

  // A known reason maps to a normal sentence; a long raw detail is kept only
  // in the bounded technical details a card may show collapsed.
  const long = renderNotification({
    ...lifecycleEvent('stopped'),
    lifecycle: { phase: 'stopped', stopReason: 'task-failed', detail: 'x'.repeat(400) },
  }, 'en')
  const whatLine = long.split('\n').find(line => line.startsWith('**What happened:**')) ?? ''
  assert.ok(whatLine.length < 260, 'the human summary line stays short')
  assert.match(whatLine, /Some work did not finish successfully, so this work stopped\./u)
  assert.equal(long.includes('x'.repeat(20)), false, 'raw detail is not part of the post')
  const content = deriveNotificationContent({
    ...lifecycleEvent('stopped'),
    lifecycle: { phase: 'stopped', stopReason: 'task-failed', detail: 'x'.repeat(400) },
  }, 'en')
  const details = content.technicalDetails.join('\n')
  assert.match(details, /Stop reason: `task-failed`/u)
  assert.match(details, /Original detail: x+…/u)
  assert.ok(details.length < 400, 'technical details keep the raw detail bounded')
})

test('an unknown stop reason uses a readable fallback that never exposes the raw token', () => {
  const event: NotifyEvent = {
    ...lifecycleEvent('stopped'),
    lifecycle: { phase: 'stopped', stopReason: 'brand-new-internal-reason', detail: 'Worker failed with secret-token-123' },
  }
  for (const language of ['zh', 'en'] as const) {
    const text = renderNotification(event, language)
    const content = deriveNotificationContent(event, language)
    assert.equal(text.includes('brand-new-internal-reason'), false, `${language}: raw token stays out of the post`)
    assert.equal(text.includes('secret-token-123'), false, `${language}: raw Worker detail stays out of the post`)
    assert.match(content.summary, language === 'zh' ? /具体原因还在确认/u : /exact cause is still being checked/u)
    const details = content.technicalDetails.join('\n')
    assert.match(details, /brand-new-internal-reason/u, `${language}: raw reason is still available as technical detail`)
    assert.match(details, /secret-token-123/u, `${language}: raw detail is still available as technical detail`)
    assert.equal(text.includes('brand-new-internal-reason'), false)
  }
})

test('the lifecycle pure-progress phases say what is happening now, that nothing is needed and promise a separate card when needed', () => {
  const startedZh = renderNotification(lifecycleEvent('started'), 'zh')
  assert.match(startedZh, /^\*\*现在：\*\* 领域主责已经开始推进这项工作/mu)
  assert.match(startedZh, /^\*\*需要你做什么：\*\* 暂时不需要你操作。$/mu)
  assert.match(startedZh, /^\*\*接下来：\*\* 需要你拍板时，会另发带前因后果的决策卡。$/mu)
  assert.equal(startedZh.includes('请留意后续消息'), false)
  assert.doesNotMatch(startedZh, /feature|run 已经|已经运行|发生了什么/u, 'no internal subject or raw status')
  const startedEn = renderNotification(lifecycleEvent('started'), 'en')
  assert.match(startedEn, /^\*\*Now:\*\* The Domain Lead has started this work/mu)
  assert.match(startedEn, /^\*\*What you need to do:\*\* Nothing is needed from you right now\.$/mu)
  assert.match(startedEn, /^\*\*Next:\*\* If your decision is needed, a separate decision card with the context will follow\.$/mu)
  assert.doesNotMatch(startedEn, /\bfeature\b|has started running|has started\.$/mu)

  const completedZh = renderNotification(lifecycleEvent('completed'), 'zh')
  assert.match(completedZh, /^\*\*现在：\*\* 这项工作已经完成，领域主责正在收尾并整理交付说明。$/mu)
  assert.match(completedZh, /^\*\*需要你做什么：\*\* 暂时不需要你操作。$/mu)
  assert.match(completedZh, /^\*\*接下来：\*\* 交付说明随后会单独发来；需要你拍板时，会另发带前因后果的决策卡。$/mu)
  const completedEn = renderNotification(lifecycleEvent('completed'), 'en')
  assert.match(completedEn, /^\*\*Now:\*\* This work is complete; the Domain Lead is wrapping up and preparing the delivery note\.$/mu)
  assert.match(completedEn, /^\*\*What you need to do:\*\* Nothing is needed from you right now\.$/mu)
  assert.match(completedEn, /^\*\*Next:\*\* The delivery note will follow as its own message/mu)
  assert.match(completedEn, /decision card/u)
})

test('the findings interrupt says what happened, that the DL is handling it and promises a separate context-rich decision card', () => {
  const event = lifecycleEvent('findings')
  const zh = renderNotification(event, 'zh')
  assert.equal(zh.split('\n')[0], '## 整体评审还有问题待处理')
  assert.match(zh, /^\*\*发生了什么：\*\* 整体评审（第 3 轮）发现还有一些问题需要处理，所以这次工作还不能交付。$/mu)
  assert.match(zh, /^\*\*接下来：\*\* 领域主责会先处理这些发现的问题（改票、补票或安排返工）；需要你决定时会另发带前因后果的决策卡，请留意后续消息。$/mu)
  assert.match(zh, /^\*\*需要你操作吗：\*\* 暂时不需要你操作；需要你拍板时，会另发带前因后果的决策卡。$/mu)
  assert.equal(zh.includes('`review-findings`'), false, 'the generic stop copy is not repeated for the same fact')
  assert.equal(zh.includes('findings'), false, 'no raw phase token in the Chinese post')
  assert.equal(zh.includes('原因：'), false)

  const en = renderNotification(event, 'en')
  assert.equal(en.split('\n')[0], '## The overall review still has issues to address')
  assert.match(en, /^\*\*What happened:\*\* The overall review \(cycle 3\) found issues that still need to be addressed, so this work cannot be delivered yet\.$/mu)
  assert.match(en, /^\*\*Next:\*\* The Domain Lead is looking into these review issues first/mu)
  assert.match(en, /separate decision card with the context will follow/u)
  assert.equal(en.includes('findings'), false, 'no raw phase token in the English post')
  for (const text of [zh, en]) {
    assert.equal(text.includes('"tag"'), false)
    assert.equal(text.includes('"behaviors"'), false)
    assert.equal(text.includes('"type": "button"'), false)
    assert.equal(text.includes('/workspace/'), false)
    assert.equal(text.includes('.scratch/'), false)
    assert.equal(text.includes('票号'), false)
    assert.equal(text.includes('Ticket:'), false)
    assert.equal(hasMarkdownTable(text), false)
  }

  const legacy = renderNotification({ ...event, lifecycle: { phase: 'findings' } }, 'zh')
  assert.match(legacy, /整体评审发现还有一些问题需要处理/u, 'a missing cycle degrades gracefully without inventing a number')
  const legacyEn = renderNotification({ ...event, lifecycle: { phase: 'findings' } }, 'en')
  assert.match(legacyEn, /The overall review found issues that still need to be addressed/u)
})

test('a findings interrupt that also carries another run stop maps both facts without raw internals', () => {
  const event: NotifyEvent = {
    ...lifecycleEvent('findings'),
    stateVersion: 'run-lifecycle:review:findings:cycle-3:stop:grant:grant-run-1:stopped',
    itemKey: 'run-lifecycle:review:findings:cycle-3:stop:grant:grant-run-1:stopped',
    lifecycle: {
      phase: 'findings',
      cycle: 3,
      stopReason: 'no-progressable-work',
      detail: 'the change needs the Domain Lead\nbefore the run can continue.',
    },
  }
  const zh = renderNotification(event, 'zh')
  assert.match(zh, /^\*\*发生了什么：\*\* 整体评审（第 3 轮）发现还有一些问题需要处理，所以这次工作还不能交付。另外，目前没有可以继续推进的工作，正在等待其他工作完成或资源空出来。$/mu)
  assert.match(zh, /决策卡/u)
  const en = renderNotification(event, 'en')
  assert.match(en, /^\*\*What happened:\*\* The overall review \(cycle 3\) found issues that still need to be addressed, so this work cannot be delivered yet\. There is no work that can move forward right now; it is waiting for other work to finish or for a free slot\.$/mu)
  for (const text of [zh, en]) {
    assert.equal(text.includes('no-progressable-work'), false, 'raw stop reason stays out of the post')
    assert.equal(text.includes('the change needs the Domain Lead'), false, 'raw detail stays out of the post')
    assert.equal(text.includes('`stopped`'), false)
  }

  const minimal = renderNotification({
    ...event,
    lifecycle: { phase: 'findings', cycle: 3 },
  }, 'en')
  assert.equal(minimal.includes('another reason'), false)
  assert.equal(minimal.includes('另外'), false)

  // An unknown second stop maps to a generic fallback; the long raw detail is
  // bounded in the technical details, never in the summary paragraph.
  const longEvent: NotifyEvent = {
    ...event,
    lifecycle: { phase: 'findings', cycle: 3, stopReason: 'future-unknown-reason', detail: 'y'.repeat(400) },
  }
  const long = renderNotification(longEvent, 'en')
  const whatLine = long.split('\n').find(line => line.startsWith('**What happened:**')) ?? ''
  assert.ok(whatLine.length < 420, 'the human summary paragraph stays bounded')
  assert.match(whatLine, /This work stopped partway through; the exact cause is still being checked\./u)
  assert.equal(long.includes('future-unknown-reason'), false, 'unknown raw token stays hidden')
  assert.equal(long.includes('y'.repeat(20)), false, 'raw detail stays out of the post')
  const content = deriveNotificationContent(longEvent, 'en')
  assert.match(content.technicalDetails.join('\n'), /future-unknown-reason/u)
  assert.match(content.technicalDetails.join('\n'), /y+…/u)
})

test('lifecycle interrupts survive coalesced and digest rendering as human requirements without buttons or raw tokens', () => {
  const events = [
    lifecycleEvent('stopped', { stateVersion: 'run-lifecycle:grant:g1:stopped' }),
    lifecycleEvent('needs-decision', { stateVersion: 'run-lifecycle:grant:g1:needs-decision' }),
    lifecycleEvent('findings'),
  ]
  for (const language of ['zh', 'en'] as const) {
    const zh = language === 'zh'
    const coalesced = renderCoalescedNotification(events, language)
    for (const text of [coalesced]) {
      assert.doesNotMatch(text, /\[Superagent|`stopped`|`needs-decision`|no-progressable-work|the change needs the Domain Lead|合并窗口|被折叠|folded/u)
      assert.match(text, zh ? /目前没有可以继续推进的工作/u : /There is no work that can move forward right now/u, 'mapped stop reason')
      assert.match(text, zh ? /这次工作停在了需要你决定的地方/u : /This work is waiting on a decision from you/u, 'mapped needs-decision sentence')
      assert.match(text, zh ? /整体评审（第 3 轮）发现还有一些问题需要处理/u : /The overall review \(cycle 3\) found issues that still need to be addressed/u, 'findings with cycle')
      assert.match(text, /决策卡|decision card/u)
      assert.match(text, zh ? /^\*\*需要留意\*\*$/mu : /^\*\*Worth noting\*\*$/mu)
      assert.equal(text.includes('"tag"'), false)
      assert.equal(text.includes('"type": "button"'), false)
    }
    // The needs-decision interrupt asks for a decision, so the summary with
    // it must not close with a contradictory no-action line.
    assert.equal(/目前不需要你操作|Nothing is needed from you right now/u.test(coalesced), false)

    const digest = renderDigestNotification(events.slice(0, 2), language)
    assert.doesNotMatch(digest, /\[Superagent|`stopped`|`needs-decision`|no-progressable-work|the change needs the Domain Lead|folded|被折叠/u)
    assert.match(digest, zh ? /这次工作停在了需要你决定的地方/u : /This work is waiting on a decision from you/u)
    assert.match(digest, zh ? /目前没有可以继续推进的工作/u : /There is no work that can move forward right now/u)
    assert.match(digest, /决策卡|decision card/u)
    assert.equal(digest.includes('"tag"'), false)
    assert.equal(digest.includes('"type": "button"'), false)
    assert.equal(/目前不需要你操作|Nothing is needed from you right now/u.test(digest), false)

    // A digest that only carries informational alerts still lists the answers
    // and says once that no action is needed.
    const stoppedOnly = renderDigestNotification([lifecycleEvent('stopped')], language)
    assert.match(stoppedOnly, zh ? /目前没有可以继续推进的工作/u : /There is no work that can move forward right now/u)
    const noAction = zh ? /目前不需要你操作。/gu : /Nothing is needed from you right now\./gu
    assert.equal((stoppedOnly.match(noAction) ?? []).length, 1, 'the no-action closing appears once')
    assert.match(stoppedOnly, zh ? /^\*\*需要留意\*\*$/mu : /^\*\*Worth noting\*\*$/mu)

    const findingsDigest = renderDigestNotification([lifecycleEvent('findings')], language)
    assert.match(findingsDigest, zh ? /整体评审还有问题待处理/u : /The overall review still has issues to address/u)
    assert.match(findingsDigest, zh ? /第 3 轮/u : /cycle 3/u)
    assert.match(findingsDigest, /决策卡|decision card/u)
    assert.equal(findingsDigest.includes('"tag"'), false)
    assert.equal(findingsDigest.includes('"type": "button"'), false)
  }
})

test('displayTitle is preferred for the human heading and the slug stays a secondary identifier', () => {
  const titled = { displayTitle: '登录改造' }
  for (const phase of ['started', 'completed', 'stopped', 'needs-decision', 'findings'] as const) {
    const zh = renderNotification(lifecycleEvent(phase, titled), 'zh')
    const en = renderNotification(lifecycleEvent(phase, titled), 'en')
    assert.ok(zh.split('\n')[0]!.includes('登录改造'), `${phase}: zh heading uses displayTitle`)
    assert.ok(en.split('\n')[0]!.includes('登录改造'), `${phase}: en heading carries displayTitle verbatim (no translation)`)
    assert.equal(zh.split('\n')[0]!.includes('demo'), false, `${phase}: slug is not the heading`)
    assert.equal(zh.includes('**需求：**'), false, `${phase}: slug line is omitted when a human title exists`)
    assert.equal(en.includes('**Requirement:**'), false, `${phase}: slug line is omitted when a human title exists`)
  }
  assert.equal(renderNotification(lifecycleEvent('started', titled), 'zh').split('\n')[0], '## 「登录改造」已开始推进')
  assert.equal(renderNotification(lifecycleEvent('started', { displayTitle: 'Login revamp' }), 'en').split('\n')[0], '## Login revamp has started')
  assert.equal(renderNotification(lifecycleEvent('completed', { displayTitle: 'Login revamp' }), 'en').split('\n')[0], '## Login revamp: this round of work is complete')
  assert.equal(renderNotification(lifecycleEvent('findings', titled), 'zh').split('\n')[0], '## 「登录改造」整体评审还有问题待处理')

  // A written delivery title always wins over displayTitle.
  const delivery = renderNotification(completedEvent({ displayTitle: '不该覆盖交付标题' }), 'zh')
  assert.equal(delivery.split('\n')[0], `已交付：${DELIVERY_TITLE}`)
  assert.equal(delivery.includes('不该覆盖交付标题'), false)

  // Failure alerts also prefer the human title; the slug stays out of the post.
  const failure = renderNotification(orchestratorFailedEvent(titled), 'zh')
  assert.equal(failure.split('\n')[0], '## 「登录改造」这次没能自动推进')
  assert.equal(failure.includes('model-distillation-v2'), false)
  assert.equal(deriveNotificationContent(orchestratorFailedEvent(titled), 'zh').requirement, FEATURE,
    'the slug is still available as secondary metadata for cards')
})

test('the shared derivation gives cards the same title, summary, next step and technical details as the posts', () => {
  const stopped = lifecycleEvent('stopped')
  for (const language of ['zh', 'en'] as const) {
    const zh = language === 'zh'
    const content = deriveNotificationContent(stopped, language)
    const text = renderNotification(stopped, language)
    const labels = notificationFieldLabels(language)
    assert.equal(text.startsWith(`## ${content.title}\n`), true, `${language}: the post heading is the derived title`)
    assert.equal(text.includes(content.summary), true, `${language}: the post reuses the derived summary`)
    assert.equal(text.includes(content.nextStep), true, `${language}: the post reuses the derived next step`)
    assert.equal(content.requirement, 'demo')
    assert.equal(content.tone, 'alert')
    assert.equal(content.needsAction, false)
    assert.match(`${content.title}\n${content.summary}\n${content.nextStep}\n${content.action}`, zh
      ? /停住|可以继续推进|领域主责/u
      : /paused|move forward|Domain Lead/u)
    assert.doesNotMatch(`${content.title}\n${content.summary}\n${content.nextStep}\n${content.action}`,
      /no-progressable-work|the change needs the Domain Lead|`demo`/u, `${language}: raw facts never enter the main fields`)
    const details = content.technicalDetails.join('\n')
    assert.match(details, /no-progressable-work/u)
    assert.match(details, /the change needs the Domain Lead before the run can continue\./u, `${language}: detail is compacted to one line`)
    assert.match(details, /`demo`/u)
    for (const label of [labels.whatHappened, labels.now, labels.needYou, labels.next, labels.needYouAction, labels.requirement, labels.technicalDetails]) {
      assert.match(label, /[:：]$/u, `${language}: every short label ends in its colon`)
    }

    const findings = deriveNotificationContent(lifecycleEvent('findings'), language)
    assert.equal(findings.tone, 'alert')
    assert.equal(findings.needsAction, false)
    assert.match(findings.summary, zh ? /整体评审（第 3 轮）/u : /overall review \(cycle 3\)/u)
    assert.doesNotMatch(`${findings.title}\n${findings.summary}\n${findings.nextStep}\n${findings.action}`, /findings/u)
    assert.match(findings.technicalDetails.join('\n'), /`demo`/u)

    const delivery = deriveNotificationContent(completedEvent(), language)
    assert.equal(delivery.title, DELIVERY_TITLE)
    assert.equal(delivery.summary, DELIVERY_SUMMARY)
    assert.equal(delivery.tone, 'delivery')
    assert.equal(delivery.needsAction, false)
    assert.equal(delivery.technicalDetails.length, 0)
    assert.equal(delivery.delivery?.title, DELIVERY_TITLE)
    assert.equal(delivery.delivery?.summary, DELIVERY_SUMMARY)
    assert.deepEqual(Object.keys(delivery.delivery ?? {}).sort(), ['summary', 'title'],
      `${language}: derived delivery content carries only the written title and summary, no fixed result/action lines`)

    const started = deriveNotificationContent(lifecycleEvent('started'), language)
    assert.equal(started.tone, 'info')
    assert.equal(started.needsAction, false)
    assert.match(started.now ?? '', zh ? /领域主责已经开始推进/u : /Domain Lead has started/u)
    assert.equal(started.summary, started.now)
    assert.match(started.nextStep, zh ? /决策卡/u : /decision card/u)
  }

  // The written request is passed through for cards without changes.
  const decision = deriveNotificationContent(decisionEvent(), 'zh')
  assert.equal(decision.title, '选择这次验收的范围')
  assert.equal(decision.tone, 'decision')
  assert.equal(decision.needsAction, true)
  assert.equal(decision.decision?.title, '选择这次验收的范围')
  assert.equal(renderNotification(decisionEvent(), 'zh').startsWith(`## ${decision.title}\n`), true)
})

test('summaries put items that need a person before ordinary progress and never contradict themselves', () => {
  const titled = { displayTitle: '登录改造' }
  const started = lifecycleEvent('started', { ...titled, stateVersion: 'run-lifecycle:g1:started' })
  const completed = lifecycleEvent('completed', { ...titled, stateVersion: 'run-lifecycle:g1:completed' })
  const decision = decisionEvent({ displayTitle: '登录改造', stateVersion: 'needs-human:hd-aaa@v2' })

  for (const language of ['zh', 'en'] as const) {
    const zh = language === 'zh'
    // A pure progress summary closes with one no-action line and never repeats it per item.
    const pure = renderDigestNotification([started, completed], language)
    const noAction = zh ? /目前不需要你操作。/gu : /Nothing is needed from you right now\./gu
    assert.equal((pure.match(noAction) ?? []).length, 1, `${language}: pure progress says no action once`)
    assert.equal(pure.includes('`demo`'), false, `${language}: a displayTitle group heading needs no slug`)
    assert.match(pure, /^### 登录改造$/mu)
    assert.doesNotMatch(pure, zh ? /暂时不需要你操作|需要你做什么|做了什么/u : /What you need to do|What happened/u,
      `${language}: no per-item action labels or repeated no-action sentences`)
    assert.doesNotMatch(pure, /\[Superagent|合并窗口|coalescing window|被折叠|folded|有 \d+ 件事|event\(s\)|feature /u)
    assert.doesNotMatch(pure, /决策卡|decision card/u, `${language}: pure progress promises no decision card per item`)
    assert.ok(pure.includes('登录改造'))

    // With a written decision request the written title + four lines come
    // first and the contradictory no-action closing is never emitted.
    const mixed = renderCoalescedNotification([started, decision, completed], language)
    const decisionIndex = mixed.indexOf('选择这次验收的范围')
    const fourLabels = humanDecisionLineLabels(language)
    for (const label of [fourLabels.decide, fourLabels.whyNow, fourLabels.recommendation, fourLabels.howToReply]) {
      assert.ok(mixed.includes(`**${label}**`), `${language}: ${label} is kept`)
    }
    const decisionLines = [
      '是否允许把验收范围扩大到 src/outside-scope.ts？',
      '这张票已经因为写范围不足停下，再跑一次仍会被拒。',
      '把写范围扩大到 src/outside-scope.ts 后重跑这张票。',
      '回复 1 同意扩大范围 / 2 保持原范围 / 3 先挂起',
    ]
    for (const line of decisionLines) assert.ok(mixed.includes(line), `${language}: written line survives`)
    assert.ok(mixed.includes('  - **'), `${language}: the four written lines stay a nested list under the written title`)
    const actionHeading = zh ? '**需要你决定或处理**' : '**Needs your decision or action**'
    const progressHeading = zh ? '**普通进展**' : '**Progress**'
    assert.ok(mixed.indexOf(actionHeading) >= 0, `${language}: action section exists`)
    assert.ok(mixed.indexOf(progressHeading) >= 0, `${language}: progress section exists`)
    assert.ok(mixed.indexOf(actionHeading) < mixed.indexOf(progressHeading), `${language}: action section before progress`)
    assert.ok(decisionIndex >= 0 && mixed.indexOf(progressHeading) > decisionIndex, `${language}: written decision comes before progress items`)
    assert.doesNotMatch(mixed, /目前不需要你操作|暂时不需要你操作|无需操作|Nothing is needed from you right now|nothing to do|Nothing to do/u,
      `${language}: a summary with a decision never says no action is needed`)
    assert.doesNotMatch(mixed, /\[Superagent|合并窗口|coalescing window|被折叠|folded|有 \d+ 件事|event\(s\)|feature |\[\*\*/u)
    // The written title appears as the decision item and as the group heading fallback.
    assert.ok(mixed.includes('- **选择这次验收的范围**'), `${language}: written title leads the decision item`)
  }

  // Across requirements, a decision request is still listed before another
  // requirement's ordinary progress; each requirement keeps its own heading.
  const otherStarted: NotifyEvent = {
    ...lifecycleEvent('started', { stateVersion: 'run-lifecycle:g2:started' }),
    feature: 'other-feature',
    displayTitle: '另一个需求',
  }
  const decisionOther: NotifyEvent = {
    ...decisionEvent({ stateVersion: 'needs-human:hd-bbb@v1' }),
    feature: 'other-feature',
  }
  const crossZh = renderDigestNotification([otherStarted, decisionOther], 'zh')
  assert.ok(crossZh.indexOf('选择这次验收的范围') < crossZh.indexOf('**普通进展**'), 'decisions across requirements still come first')
  assert.ok(crossZh.indexOf('**需要你决定或处理**') < crossZh.indexOf('**普通进展**'))
  assert.ok(crossZh.indexOf('### 另一个需求') > crossZh.indexOf('**普通进展**'), 'the progress requirement keeps its readable displayTitle')
  assert.equal(crossZh.includes('目前不需要你操作'), false, 'a decision anywhere removes the no-action closing')
  assert.match(crossZh, /^### 另一个需求$/mu)
  assert.doesNotMatch(crossZh, /feature other-feature|feature `other-feature`/u)
})

test('grouped requirement headings fall back to the event title with the slug only as a secondary identifier', () => {
  const events = [
    lifecycleEvent('started', { stateVersion: 'run-lifecycle:g1:started' }),
    lifecycleEvent('completed', { stateVersion: 'run-lifecycle:g1:completed' }),
  ]
  for (const language of ['zh', 'en'] as const) {
    const zh = language === 'zh'
    for (const [name, text] of [
      ['coalesced', renderCoalescedNotification(events, language)],
      ['digest', renderDigestNotification(events, language)],
    ] as const) {
      const label = `${name}/${language}`
      assert.match(text, zh
        ? /^### 新需求已开始推进 · 需求 `demo`$/mu
        : /^### Work has started on a new request · requirement `demo`$/mu, `${label}: event title first, slug secondary`)
      assert.equal(text.split('\n')[0]!.includes('demo'), false, `${label}: the main heading never uses the slug`)
      assert.doesNotMatch(text, /\[Superagent|合并窗口|coalescing window|被折叠|folded|有 \d+ 件事|event\(s\)|feature /u,
        `${label}: no internal scheduling wording`)
      assert.doesNotMatch(text, /暂时不需要你操作|需要你做什么|做了什么/u, `${label}: no per-item action/no-action repetition`)
      assert.match(text, zh ? /普通进展/u : /Progress/u)
    }
  }
})
