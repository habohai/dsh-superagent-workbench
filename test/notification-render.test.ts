import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  humanDecisionLineLabels,
  renderCoalescedNotification,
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

test('a delivery is exactly three lines built from the written title and summary', () => {
  const zh = renderNotification(completedEvent(), 'zh')
  const en = renderNotification(completedEvent(), 'en')
  assert.equal(zh, [
    `## ${DELIVERY_TITLE}`,
    '',
    `**交付了什么：** ${DELIVERY_SUMMARY}`,
    '**结果如何：** 整体验收通过。',
    '**是否需要人操作：** 无需处理。',
    '',
  ].join('\n'))
  assert.equal(en, [
    `## ${DELIVERY_TITLE}`,
    '',
    `**What was delivered:** ${DELIVERY_SUMMARY}`,
    '**The result:** the overall review passed.',
    '**Do you need to do anything:** nothing to do.',
    '',
  ].join('\n'))
  for (const [label, text] of [['zh', zh], ['en', en]] as const) {
    // The internal feature directory, a ticket id, a status list and a count
    // must all stay out of a delivery message.
    assert.doesNotMatch(text, /model-distillation-v2|45|\b2\b|done|round|轮|张票/u, `${label}: no internal fact`)
    assertNoLocalPathsOrEntry(text, label)
    assert.equal(text.split('\n').filter(line => line.trim() !== '').length, 4,
      `${label}: a heading plus the three result lines`)
  }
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

test('an orchestrator failure is a short alert: what happened and what you need to do', () => {
  const zh = renderNotification(orchestratorFailedEvent(), 'zh')
  const en = renderNotification(orchestratorFailedEvent(), 'en')
  assert.equal(zh, [
    '## [Superagent 编排者失败]',
    '',
    '**出了什么事：** repository "repo" has no contract tag。',
    '**需要你做什么：** 请到「待你处理」确认原因后重新授权或重试 run；也可以直接在这个对话里回一句你的决定。',
    '',
  ].join('\n'))
  assert.equal(en, [
    '## [Superagent orchestrator failed]',
    '',
    '**What happened:** repository "repo" has no contract tag.',
    '**What you need to do:** open "waiting for you", confirm the cause, then re-authorize or retry the run; '
      + 'you can also reply in this chat with your decision.',
    '',
  ].join('\n'))
  for (const [label, text] of [['zh', zh], ['en', en]] as const) {
    assert.doesNotMatch(text, /model-distillation-v2|contract-tag-missing|\bfeature\b|feature：/u,
      `${label}: no feature directory or raw kind token`)
    assert.doesNotMatch(text, /回复选项|Reply options|^1\. \*\*/mu, `${label}: not a four-line decision card`)
    assert.equal(text.split('\n').filter(line => line.trim() !== '').length, 3, `${label}: heading plus two lines`)
  }
})

test('coalesced and digest messages without needs-human are Feishu Markdown with bold event labels', () => {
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
      assert.match(text, /^## \[Superagent /mu, `${label}: heading`)
      if (name === 'coalesced') {
        assert.match(
          text,
          zh
            ? /^\*\*这个 feature 在合并窗口内发生了 2 件事：\*\*$/mu
            : /^\*\*This feature produced 2 event\(s\) inside the coalescing window:\*\*$/mu,
          `${label}: bold coalesced intro`,
        )
      }
      assert.match(
        text,
        zh ? /^- \[\*\*编排者失败\*\*\] /mu : /^- \[\*\*orchestrator failed\*\*\] /mu,
        `${label}: bold orchestrator-failure event label`,
      )
      assert.doesNotMatch(
        text,
        /批次推进|batch advanced|连续验证失败|verification failed twice/u,
        `${label}: no retired event label survives`,
      )
      assert.match(
        text,
        zh ? /^\*\*需要你做什么：\*\*$/mu : /^\*\*What you need to do:\*\*$/mu,
        `${label}: bold what-you-need-to-do section`,
      )
      assert.match(
        text,
        zh ? /^- 请到「待你处理」/mu : /^- open "waiting for you"/mu,
        `${label}: the short alert action bullet`,
      )
      assert.match(text, /model-distillation-v2/u, `${label}: feature fact`)
      assert.match(text, /repository "repo" has no contract tag/u, `${label}: the recorded failure fact`)
      assert.equal(optionLines(text).length, 0, `${label}: no needs-human reply options`)
    }
  }
  const coalescedZh = renderCoalescedNotification(events, 'zh')
  assert.match(coalescedZh, /^## \[Superagent 进度汇总\] model-distillation-v2 有 2 件事$/mu)
  const digestZh = renderDigestNotification(events, 'zh')
  assert.match(digestZh, /^## \[Superagent 事件摘要\] model-distillation-v2 · 2 条事件$/mu)
  assert.match(digestZh, /^另有 2 条事件被折叠为这一条摘要，没有逐条发送。$/mu)
  assert.match(digestZh, /^feature model-distillation-v2（2 条）：$/mu)
})

test('mixed coalesced and digest messages keep the needs-human 04 reply options', () => {
  const events = [orchestratorFailedEvent(), needsHumanEvent()]
  for (const language of ['zh', 'en'] as const) {
    const zh = language === 'zh'
    for (const [name, text] of [
      ['coalesced', renderCoalescedNotification(events, language)],
      ['digest', renderDigestNotification(events, language)],
    ] as const) {
      const label = `${name}/${language}`
      assertSupportedMarkdown(text, label)
      assertNoLocalPathsOrEntry(text, label)
      assert.match(text, zh ? /^\*\*需要你做什么：\*\*$/mu : /^\*\*What you need to do:\*\*$/mu, `${label}: bold action section`)
      assert.match(text, zh ? /^\*\*回复选项\*\*/mu : /^\*\*Reply options\*\*/mu, `${label}: 04 reply block`)
      assert.equal(optionLines(text).length, 3, `${label}: three reply options`)
      assert.match(text, zh ? /^- \[\*\*需要人处理\*\*\] /mu : /^- \[\*\*needs a human\*\*\] /mu, `${label}: bold needs-human label`)
      assert.match(text, zh ? /^- \[\*\*编排者失败\*\*\] /mu : /^- \[\*\*orchestrator failed\*\*\] /mu, `${label}: bold orchestrator label`)
      assert.match(text, zh ? /^1\. \*\*按建议处理\*\*/mu : /^1\. \*\*Act on the suggestion\*\*/mu, `${label}: option semantics`)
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

for (const [phase, zhLabel, enLabel] of [
  ['started', 'run 开始', 'run started'],
  ['completed', 'run 完成', 'run completed'],
  ['stopped', 'run 停住', 'run stopped'],
  ['needs-decision', 'run 待决定', 'run needs a decision'],
  ['findings', '整体评审 findings', 'overall review findings'],
] as const) {
  test(`run.lifecycle ${phase} renders a plain button-less milestone in zh and en`, () => {
    const event = lifecycleEvent(phase)
    const zh = renderNotification(event, 'zh')
    assert.match(zh, new RegExp(`^## \\[Superagent ${zhLabel}\\] demo$`, 'mu'))
    assert.match(zh, /^\*\*发生了什么：\*\*/mu)
    assert.match(zh, /^\*\*DL 正在处理：\*\*/mu)
    assert.match(zh, /决策卡/u)
    const en = renderNotification(event, 'en')
    assert.match(en, new RegExp(`^## \\[Superagent ${enLabel}\\] demo$`, 'mu'))
    assert.match(en, /^\*\*What happened:\*\*/mu)
    assert.match(en, /^\*\*The Domain Lead is handling it:\*\*/mu)
    assert.match(en, /decision card/u)

    for (const [language, text] of [['zh', zh], ['en', en]] as const) {
      assert.equal(text.includes('"tag"'), false, `${language}: no card JSON`)
      assert.equal(text.includes('"behaviors"'), false, `${language}: no card actions`)
      assert.equal(text.includes('"type": "button"'), false, `${language}: no buttons`)
      assert.equal(text.includes('/workspace/'), false, `${language}: no local path`)
      assert.equal(text.includes('ticket 03'), false, `${language}: no ticket row is invented`)
      assert.equal(hasMarkdownTable(text), false, `${language}: no Markdown table`)
    }
  })
}

test('the lifecycle stop phases name the reason and detail on one trimmed line and stay bounded', () => {
  for (const phase of ['stopped', 'needs-decision'] as const) {
    const zh = renderNotification(lifecycleEvent(phase), 'zh')
    assert.match(zh, /`no-progressable-work`/u)
    assert.match(zh, /the change needs the Domain Lead before the run can continue\./u)
    assert.match(zh, /请留意后续消息/u)
    const en = renderNotification(lifecycleEvent(phase), 'en')
    assert.match(en, /`no-progressable-work`/u)
    assert.match(en, /the change needs the Domain Lead before the run can continue\./u)
    assert.match(en, /separate decision card with the context will follow/u)
  }

  const minimal = renderNotification({
    ...lifecycleEvent('stopped'),
    lifecycle: { phase: 'stopped' },
  }, 'zh')
  assert.match(minimal, /已经停住（`stopped`）/u)
  assert.equal(minimal.includes('原因：'), false, 'a missing stop reason degrades gracefully')

  const long = renderNotification({
    ...lifecycleEvent('stopped'),
    lifecycle: { phase: 'stopped', stopReason: 'task-failed', detail: 'x'.repeat(400) },
  }, 'en')
  const detailLine = long.split('\n').find(line => line.startsWith('**What happened:**')) ?? ''
  assert.ok(detailLine.length < 260, 'a long raw stop detail is truncated')
  assert.match(detailLine, /…/u)
})

test('the lifecycle pure-progress phases say what happened, that the DL is handling it and promise a separate card when needed', () => {
  const startedZh = renderNotification(lifecycleEvent('started'), 'zh')
  assert.match(startedZh, /已经开始运行/u)
  assert.match(startedZh, /DL 正在处理/u)
  assert.match(startedZh, /需要你拍板时会另发带前因后果的决策卡/u)
  assert.equal(startedZh.includes('请留意后续消息'), false)
  const startedEn = renderNotification(lifecycleEvent('started'), 'en')
  assert.match(startedEn, /has started\./u)
  assert.match(startedEn, /separate decision card with the context will follow/u)

  const completedZh = renderNotification(lifecycleEvent('completed'), 'zh')
  assert.match(completedZh, /已经完成/u)
  assert.match(completedZh, /DL 正在处理/u)
  const completedEn = renderNotification(lifecycleEvent('completed'), 'en')
  assert.match(completedEn, /has completed\./u)
  assert.match(completedEn, /delivery note/u)
})

test('the findings interrupt says what happened, that the DL is handling it and promises a separate context-rich decision card', () => {
  const event = lifecycleEvent('findings')
  const zh = renderNotification(event, 'zh')
  assert.match(zh, /^## \[Superagent 整体评审 findings\] demo$/mu)
  assert.match(zh, /^\*\*发生了什么：\*\* feature `demo` 的整体评审（第 3 轮）结论为 findings，还有问题需要处理，这次 run 还不能交付。$/mu)
  assert.match(zh, /^\*\*DL 正在处理：\*\* 领域主责（DL）会先处理这些 findings/mu)
  assert.match(zh, /需要你决定时会另发带前因后果的决策卡/u)
  assert.match(zh, /请留意后续消息/u)
  assert.equal(zh.includes('`review-findings`'), false, 'the generic stop copy is not repeated for the same fact')
  assert.equal(zh.includes('原因：'), false)

  const en = renderNotification(event, 'en')
  assert.match(en, /^## \[Superagent overall review findings\] demo$/mu)
  assert.match(en, /^\*\*What happened:\*\* the overall review \(cycle 3\) for feature `demo` recorded findings: there are still issues to address, so this run cannot be delivered yet\.$/mu)
  assert.match(en, /^\*\*The Domain Lead is handling it:\*\* the Domain Lead is looking into these findings first/mu)
  assert.match(en, /separate decision card with the context will follow/u)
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
  assert.match(legacy, /整体评审结论为 findings/u, 'a missing cycle degrades gracefully without inventing a number')
  const legacyEn = renderNotification({ ...event, lifecycle: { phase: 'findings' } }, 'en')
  assert.match(legacyEn, /the overall review for feature `demo` recorded findings/u)
})

test('a findings interrupt that also carries another run stop names both facts on bounded lines', () => {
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
  assert.match(zh, /结论为 findings/u)
  assert.match(zh, /另外，这次 run 也已经停住（原因：`no-progressable-work`）：the change needs the Domain Lead before the run can continue\./u)
  assert.match(zh, /决策卡/u)
  const en = renderNotification(event, 'en')
  assert.match(en, /recorded findings/u)
  assert.match(en, /The run also stopped for another reason \(reason: `no-progressable-work`\): the change needs the Domain Lead before the run can continue\./u)

  const minimal = renderNotification({
    ...event,
    lifecycle: { phase: 'findings', cycle: 3 },
  }, 'en')
  assert.equal(minimal.includes('another reason'), false)
  const long = renderNotification({
    ...event,
    lifecycle: { phase: 'findings', cycle: 3, stopReason: 'soft-stop', detail: 'y'.repeat(400) },
  }, 'en')
  const whatLine = long.split('\n').find(line => line.startsWith('**What happened:**')) ?? ''
  assert.ok(whatLine.length < 420, 'a long raw stop detail is truncated')
  assert.match(whatLine, /…/u)
})

test('lifecycle interrupts survive coalesced and digest rendering without a button or ticket row', () => {
  const events = [
    lifecycleEvent('stopped', { stateVersion: 'run-lifecycle:grant:g1:stopped' }),
    lifecycleEvent('needs-decision', { stateVersion: 'run-lifecycle:grant:g1:needs-decision' }),
    lifecycleEvent('findings'),
  ]
  for (const language of ['zh', 'en'] as const) {
    const coalesced = renderCoalescedNotification(events, language)
    assert.match(coalesced, /`stopped`/u)
    assert.match(coalesced, /`needs-decision`/u)
    assert.match(coalesced, /整体评审 findings|overall review findings/u)
    assert.match(coalesced, /cycle 3|第 3 轮/u)
    assert.match(coalesced, /决策卡|decision card/u)
    assert.equal(coalesced.includes('"tag"'), false)
    assert.equal(coalesced.includes('"type": "button"'), false)

    const digest = renderDigestNotification(events.slice(0, 2), language)
    assert.match(digest, /`stopped`/u)
    assert.match(digest, /`needs-decision`/u)
    assert.match(digest, /决策卡|decision card/u)
    assert.equal(digest.includes('"tag"'), false)
    assert.equal(digest.includes('"type": "button"'), false)

    // A digest shows at most two lines per feature, so the findings interrupt
    // is rendered on its own digest here to check its compact wording.
    const findingsDigest = renderDigestNotification([lifecycleEvent('findings')], language)
    assert.match(findingsDigest, /整体评审 findings|overall review findings/u)
    assert.match(findingsDigest, /cycle 3|第 3 轮/u)
    assert.match(findingsDigest, /决策卡|decision card/u)
    assert.equal(findingsDigest.includes('"tag"'), false)
    assert.equal(findingsDigest.includes('"type": "button"'), false)
  }
})
