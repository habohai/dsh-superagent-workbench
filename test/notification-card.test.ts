import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import type { NotifyEvent, NotifyEventTicket } from '../src/notification-events.js'
import { authorizationDecisionText } from '../src/human-decisions.js'
import {
  humanDecisionLineLabels,
  needsHumanCardContent,
  renderNotification,
} from '../src/notification-render.js'
import {
  HUMAN_DECISION_CARD_DETAIL_ACTION_KIND,
  HUMAN_DECISION_RECOMMENDED_LABELS,
  NEEDS_HUMAN_CARD_ACTION_KIND,
  createCardRoutingNotifyTransport,
  createLarkCliCardMessageUpdater,
  createLarkCliInteractiveCardTransport,
  displayCardHeaderTemplate,
  humanDecisionCardAction,
  humanDecisionActionOptions,
  isReadOnlyHumanDecisionAction,
  isDisplayOnlyCardEvent,
  rebuildActiveHumanDecisionCard,
  rebuildHumanDecisionCard,
  renderDisplayCard,
  renderDisplayOnlyCard,
  renderInvalidatedHumanDecisionCard,
  renderSupersededHumanDecisionCard,
  larkCliMessageChatId,
  larkCliSentMessageId,
  humanDecisionChoiceSemantics,
  needsHumanCardActionId,
  needsHumanCardActions,
  renderNeedsHumanCard,
  renderNeedsHumanCardGroup,
  renderHumanDecisionReceipt,
  renderHumanDecisionDetailCard,
} from '../src/notification-card.js'
import type { FeishuCardJson } from '../src/notification-card.js'
import type {
  NotifyTransport,
  NotifyTransportMessage,
  NotifyTransportResult,
} from '../src/notification-transport.js'
import { createLarkCliNotifyTransport } from '../src/notification-lark.js'
import type {
  NotifySubprocessHandle,
  NotifySubprocessRuntime,
  NotifySubprocessSpawnSpec,
} from '../src/notification-lark.js'

const FEATURE = 'demo'
const CHAT = 'oc_demo_chat'
const OTHER_CHAT = 'oc_other_chat'
const THREAD = 'omt_demo_thread'

function ticket(overrides: Partial<NotifyEventTicket> = {}): NotifyEventTicket {
  return {
    id: '01-first',
    title: 'First ticket',
    execution: 'blocked',
    file: `.scratch/${FEATURE}/issues/01-first.md`,
    ...overrides,
  }
}

function event(overrides: Partial<NotifyEvent> = {}): NotifyEvent {
  return {
    kind: 'run.needs-human',
    workspace: '/workspace/demo',
    feature: FEATURE,
    stateVersion: 'needs-human:01-first@blocked#2',
    tickets: [ticket()],
    ...overrides,
  }
}

interface CardButton {
  tag: string
  text: { tag: string; content: string }
  type?: string
  width?: string
  disabled?: boolean
  value: { kind: string; actionId: string; choice?: string }
  /** Card 2.0 callback payload; the helper below exposes it as `value` too. */
  behaviors?: { type: string; value: CardButton['value'] }[]
}

interface CardColumn {
  tag: string
  width?: string
  weight?: number
  elements?: CardElement[]
}

interface CardElement {
  tag: string
  layout?: string
  content?: string
  width?: string
  flex_mode?: string
  actions?: CardButton[]
  columns?: CardColumn[]
}

function elements(card: FeishuCardJson): CardElement[] {
  const body = card.body as { elements?: CardElement[] } | undefined
  return (card.elements ?? body?.elements ?? []) as CardElement[]
}

/**
 * The legacy per-ticket card's button rows: each actionable item is one
 * Card 2.0 `column_set` (`flex_mode: 'none'`) with three equal `weighted`
 * columns (weight 1) and one direct `width: 'fill'` button per column.
 * Returns the three columns of every row, in document order.
 */
function needsHumanButtonRows(card: FeishuCardJson, label: string): CardColumn[][] {
  assert.equal(elements(card).some(element => element.tag === 'action'), false, `${label}: no Card 1.0 action row`)
  const rows = elements(card).filter(element => element.tag === 'column_set')
  for (const row of rows) {
    assert.equal(row.flex_mode, 'none', `${label}: weighted widths stay in effect`)
    assert.deepEqual(row.columns?.map(column => column.width), ['weighted', 'weighted', 'weighted'], `${label}: weighted columns`)
    assert.deepEqual(row.columns?.map(column => column.weight), [1, 1, 1], `${label}: equal column weights`)
    assert.deepEqual(
      row.columns?.map(column => (column.elements ?? []).map(element => element.tag)),
      [['button'], ['button'], ['button']],
      `${label}: one direct button per column`,
    )
    assert.deepEqual(
      row.columns?.map(column => (column.elements ?? []).map(element => element.width)),
      [['fill'], ['fill'], ['fill']],
      `${label}: every button fills its equal-width column`,
    )
  }
  return rows.map(row => row.columns ?? [])
}

/** The raw button elements inside the rows returned by {@link needsHumanButtonRows}. */
function needsHumanRowButtons(rows: CardColumn[][]): CardButton[] {
  return rows.flatMap(row => row.flatMap(column => (column.elements ?? []) as unknown as CardButton[]))
}

/** Every button in document order, including buttons inside a `column_set` grid. */
function buttons(card: FeishuCardJson): CardButton[] {
  const normalize = (button: CardButton): CardButton => {
    if (button.value !== undefined) return button
    const value = button.behaviors?.[0]?.value
    return value === undefined ? button : { ...button, value }
  }
  const collect = (list: CardElement[]): CardButton[] => list.flatMap((element) => {
    if (element.tag === 'action') return element.actions ?? []
    if (element.tag === 'button') return [normalize(element as unknown as CardButton)]
    if (element.tag === 'column_set') {
      return (element.columns ?? []).flatMap(column => collect(column.elements ?? []))
    }
    return []
  })
  return collect(elements(card))
}

/**
 * Assert the one responsive option row: a single Card 2.0 `column_set` with
 * `flex_mode: 'flow'`, one `auto` column per offered option and one direct
 * natural-width button in each column. No device or source branch exists.
 */
function assertOptionRow(card: FeishuCardJson, message: string, expectedCount?: number): CardColumn[] {
  const rows = elements(card).filter(element => element.tag === 'column_set')
  assert.equal(rows.length, 1, `${message}: one responsive option row`)
  assert.equal(elements(card).some(element => element.tag === 'action'), false, `${message}: no action + bisected rows`)
  const row = rows[0]
  const columns = row.columns ?? []
  assert.equal(row.flex_mode, 'flow', `${message}: columns flow and auto-wrap when the available width is narrow`)
  if (expectedCount !== undefined) assert.equal(columns.length, expectedCount, `${message}: one column per real option`)
  for (const column of columns) {
    assert.equal(column.width, 'auto', `${message}: columns size to their option button`)
    assert.equal(column.weight, undefined, `${message}: no weighted grid or device branch`)
    assert.deepEqual((column.elements ?? []).map(element => element.tag), ['button'], `${message}: one direct button per column`)
    assert.equal(column.elements?.[0]?.width, 'default', `${message}: natural button width so the row can wrap`)
  }
  return columns
}

function headerTitle(card: FeishuCardJson): string {
  const header = card.header as { title: { content: string } }
  return header.title.content
}

function markdownText(card: FeishuCardJson): string {
  return elements(card)
    .filter(element => element.tag === 'markdown')
    .map(element => element.content ?? '')
    .join('\n')
}

/** A header row plus a delimiter row is a Markdown table. */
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

test('the needs-human card is pure JSON reusing the 04 title, rows and next step', () => {
  const source = event({
    tickets: [ticket({
      blockedCause: 'integration-conflict',
      lastExecutionSummary: 'The merge passed but the worktree still conflicts.',
      lastExecutionContinuation: 'Resolve the conflict, then requeue integration.',
    })],
  })
  for (const language of ['zh', 'en'] as const) {
    const rendered = renderNeedsHumanCard(source, language, CHAT)
    const content = needsHumanCardContent(source, language)
    const card = rendered.card
    assert.equal(card.schema, '2.0')
    assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' })
    assert.equal((card.header as { template?: string }).template, 'orange')
    assert.equal(headerTitle(card), content.title)
    assert.equal(headerTitle(card), language === 'zh'
      ? '[Superagent 需要人处理] demo'
      : '[Superagent needs a human] demo')

    const markdown = markdownText(card)
    assert.ok(markdown.includes(content.rows[0]), `${language}: the 04 ticket reason row is reused`)
    assert.ok(markdown.includes(content.nextStepLine), `${language}: the 04 next-step line is reused`)
    const text = renderNotification(source, language)
    assert.ok(text.includes(content.rows[0]), 'the 04 Markdown uses the same reason row')
    assert.ok(text.includes(content.nextStepLine), 'the 04 Markdown uses the same next step')

    assert.equal(elements(card)[0]?.tag, 'markdown')
    const rows = needsHumanButtonRows(card, language)
    assert.equal(rows.length, 1, 'one actionable item has one button row')
    const rawButtons = needsHumanRowButtons(rows)
    assert.equal(rawButtons.length, 3, 'the row has three direct buttons')
    const row = buttons(card)
    assert.equal(row.length, 3, 'each item has exactly three buttons')
    assert.deepEqual(row.map(button => button.value.choice), ['act', 'decline', 'hold'])
    assert.deepEqual(row.map(button => button.type), ['primary', 'default', 'default'])
    assert.equal(row.every(button => button.disabled === undefined), true, 'a fresh card is clickable')
    assert.deepEqual(row.map(button => button.text.content), language === 'zh'
      ? ['按建议处理', '拒绝', '挂起']
      : ['Act on the suggestion', 'Decline', 'Hold'])
    for (const button of row) {
      assert.equal(button.tag, 'button')
      assert.equal(button.text.tag, 'plain_text')
      assert.equal(button.value.kind, NEEDS_HUMAN_CARD_ACTION_KIND)
      assert.equal(button.value.kind, 'superagent-needs-human')
      assert.equal(button.value.actionId, rendered.actions[0].actionId)
      assert.equal(Object.keys(button.value).sort().join(','), 'actionId,choice,kind')
      assert.equal(button.width, 'fill', 'each button fills its equal-width column')
      assert.equal(button.behaviors?.[0]?.type, 'callback')
    }
    for (const raw of rawButtons) {
      assert.equal(raw.value, undefined, 'Card 2.0 buttons use behaviors instead of a top-level value')
      assert.equal(raw.behaviors?.[0]?.type, 'callback')
      assert.deepEqual(Object.keys(raw.behaviors?.[0]?.value ?? {}).sort(), ['actionId', 'choice', 'kind'])
      assert.equal(raw.width, 'fill')
    }
    assert.equal(rendered.actions.length, 1)
    assert.equal(rendered.actions[0].workspace, '/workspace/demo')
    assert.equal(rendered.actions[0].feature, FEATURE)
    assert.equal(rendered.actions[0].stateVersion, source.stateVersion)
    assert.equal(rendered.actions[0].chatId, CHAT)
    assert.equal(rendered.actions[0].choiceSemantics.act, content.items[0].texts.act)
  }
})

test('the card contains no local path, no table and no repeated ticket title', () => {
  const source = event({
    tickets: [ticket({
      blockedCause: 'verification-failed',
      lastExecutionSummary: 'The post-integration test failed in src/a.test.ts.',
      lastExecutionContinuation: 'Re-run verification from the ticket.',
    })],
  })
  for (const language of ['zh', 'en'] as const) {
    const rendered = renderNeedsHumanCard(source, language, CHAT)
    const serialized = JSON.stringify(rendered.card)
    assert.doesNotMatch(serialized, /\/Users\/|\.scratch\/|worker-session:/u, 'no local or internal path')
    assert.equal(hasMarkdownTable(markdownText(rendered.card)), false, 'no Markdown table')
    assert.equal(serialized.includes('"tag":"table"'), false, 'no table element')
    assert.equal(serialized.split('First ticket').length - 1, 1, 'the ticket title appears exactly once')
  }
})

test('every actionable item counts once and has three buttons with its own semantics', () => {
  const cases: ReadonlyArray<{ name: string; source: NotifyEvent; expect: string }> = [
    {
      name: 'blocked ticket',
      source: event({ stateVersion: 'nh:blocked', tickets: [ticket({ execution: 'blocked' })] }),
      expect: 'blocked',
    },
    {
      name: 'needs-decision ticket',
      source: event({
        stateVersion: 'nh:needs-decision',
        tickets: [ticket({ execution: 'needs-decision', title: 'Decision ticket' })],
      }),
      expect: 'answer',
    },
    {
      name: 'failed ticket',
      source: event({
        stateVersion: 'nh:failed',
        tickets: [ticket({ execution: 'failed', title: 'Failed ticket' })],
      }),
      expect: 'retry',
    },
    {
      name: 'draft ticket',
      source: event({
        stateVersion: 'nh:draft',
        tickets: [ticket({ execution: 'draft', title: 'Draft ticket' })],
        deferred: true,
      }),
      expect: 'set_execution',
    },
    {
      name: 'review findings',
      source: event({
        stateVersion: 'nh:review',
        tickets: [],
        review: { verdict: 'findings', cycle: 3 },
      }),
      expect: 'superagent_review',
    },
    {
      name: 'dispatch-failed run',
      source: event({
        stateVersion: 'nh:dispatch',
        tickets: [],
        run: { status: 'stopped', stopReason: 'dispatch-failed', detail: 'the worktree is dirty' },
      }),
      expect: '重试|retry|dispatch',
    },
  ]
  for (const sample of cases) {
    for (const language of ['zh', 'en'] as const) {
      const rendered = renderNeedsHumanCard(sample.source, language, CHAT)
      assert.equal(rendered.actions.length, 1, `${sample.name}/${language}: one actionable item`)
      assert.equal(needsHumanButtonRows(rendered.card, `${sample.name}/${language}`).length, 1,
        `${sample.name}/${language}: one button row`)
      assert.equal(buttons(rendered.card).length, 3, `${sample.name}/${language}: three buttons`)
      const semantics = rendered.actions[0].choiceSemantics
      assert.ok(semantics.act.length > 10, `${sample.name}/${language}: act semantics is complete`)
      assert.ok(semantics.decline.length > 10, `${sample.name}/${language}: decline semantics is complete`)
      assert.match(semantics.hold, /不改票|no ticket change/u)
      assert.match(
        `${semantics.act} ${semantics.decline}`.toLowerCase(),
        new RegExp(sample.expect.toLowerCase(), 'u'),
        `${sample.name}/${language}: its own act / decline semantics`,
      )
    }
  }
})

test('a combined event renders one action row per actionable ticket, review findings and dispatch failure', () => {
  const source = event({
    stateVersion: 'nh:combined',
    tickets: [
      ticket({ id: '01-first', title: 'First ticket', execution: 'blocked' }),
      ticket({ id: '02-decision', title: 'Second ticket', execution: 'needs-decision' }),
      ticket({ id: '03-draft', title: 'Third ticket', execution: 'draft' }),
      ticket({ id: '04-failed', title: 'Fourth ticket', execution: 'failed' }),
    ],
    review: { verdict: 'findings', cycle: 2 },
    run: { status: 'stopped', stopReason: 'dispatch-failed', detail: 'the worktree is dirty' },
  })
  const rendered = renderNeedsHumanCard(source, 'en', CHAT)
  assert.equal(rendered.actions.length, 6, 'four tickets + review findings + dispatch-failed')
  assert.equal(needsHumanButtonRows(rendered.card, 'combined').length, 6)
  assert.equal(buttons(rendered.card).length, 18)
  const kinds = rendered.actions.map(action => action.itemKind)
  assert.deepEqual(kinds, [
    'ticket', 'ticket', 'ticket', 'ticket', 'review-findings', 'dispatch-failed',
  ])
  for (const action of rendered.actions) {
    const labels = buttons(rendered.card)
      .filter(button => button.value.actionId === action.actionId)
      .map(button => button.text.content)
    assert.equal(labels.length, 3)
    for (const label of labels) {
      assert.ok(label.includes(action.itemLabel), `the item label prefixes the button: ${label}`)
    }
  }
  const ticketLabels = rendered.actions
    .filter(action => action.itemKind === 'ticket')
    .map(action => action.choiceLabels.act)
  assert.deepEqual(ticketLabels, [
    '01-first · Act on the suggestion',
    '02-decision · Act on the suggestion',
    '03-draft · Act on the suggestion',
    '04-failed · Act on the suggestion',
  ])
  assert.match(rendered.actions[4].choiceLabels.act, /overall review findings · Act on the suggestion/u)
  assert.match(rendered.actions[5].choiceLabels.act, /dispatch-failed · Act on the suggestion/u)
})

test('multi-ticket labels carry the ticket id, titles stay only in their reason rows and actionIds are stable', () => {
  const source = event({
    tickets: [
      ticket({ id: '01-first', title: 'First ticket', execution: 'blocked' }),
      ticket({ id: '02-second', title: 'Second ticket', execution: 'blocked' }),
    ],
  })
  const zh = renderNeedsHumanCard(source, 'zh', CHAT)
  const en = renderNeedsHumanCard(source, 'en', CHAT)
  assert.equal(needsHumanButtonRows(zh.card, 'multi-ticket').length, 2)
  assert.equal(buttons(zh.card).length, 6)
  assert.deepEqual(
    zh.actions.map(action => action.choiceLabels.act),
    ['01-first · 按建议处理', '02-second · 按建议处理'],
  )
  assert.deepEqual(
    en.actions.map(action => action.choiceLabels.act),
    ['01-first · Act on the suggestion', '02-second · Act on the suggestion'],
  )
  assert.equal(JSON.stringify(zh.card).split('First ticket').length - 1, 1)
  assert.equal(JSON.stringify(zh.card).split('Second ticket').length - 1, 1)
  assert.deepEqual(
    zh.actions.map(action => action.actionId),
    en.actions.map(action => action.actionId),
    'language does not change an actionId',
  )
  assert.deepEqual(zh.actions.map(action => action.actionId), needsHumanCardActions(source, 'zh', CHAT).map(action => action.actionId))

  const firstId = zh.actions[0].actionId
  assert.match(firstId, /^nh_[0-9a-f]{32}$/u)
  assert.equal(needsHumanCardActionId({
    workspace: source.workspace,
    feature: source.feature,
    stateVersion: source.stateVersion,
    chatId: CHAT,
    itemKey: 'ticket:01-first',
  }), firstId)
  assert.notEqual(needsHumanCardActionId({
    workspace: source.workspace,
    feature: source.feature,
    stateVersion: source.stateVersion,
    chatId: OTHER_CHAT,
    itemKey: 'ticket:01-first',
  }), firstId, 'another chat gets another opaque id')
  assert.notEqual(needsHumanCardActionId({
    workspace: source.workspace,
    feature: source.feature,
    stateVersion: 'needs-human:next',
    chatId: CHAT,
    itemKey: 'ticket:01-first',
  }), firstId, 'a new state version gets a new opaque id')
  assert.equal(firstId.includes('01-first'), false, 'the actionId is opaque, not the ticket id')
})

test('a grouped needs-human delivery renders one card with every event and prefixed labels', () => {
  const first = event({ stateVersion: 'nh:a', tickets: [ticket({ id: '01-first', title: 'First ticket' })] })
  const second = event({
    stateVersion: 'nh:b',
    tickets: [ticket({ id: '02-second', title: 'Second ticket', execution: 'failed' })],
  })
  const rendered = renderNeedsHumanCardGroup([first, second], 'en', CHAT)
  assert.ok(rendered !== undefined)
  assert.equal(rendered.card.schema, '2.0')
  assert.deepEqual(rendered.card.config, { update_multi: true, width_mode: 'default' })
  assert.equal(rendered.actions.length, 2)
  assert.equal(needsHumanButtonRows(rendered.card, 'grouped').length, 2)
  const serialized = JSON.stringify(rendered.card)
  assert.ok(serialized.includes('First ticket'))
  assert.ok(serialized.includes('Second ticket'))
  assert.ok(headerTitle(rendered.card).includes(FEATURE))
  assert.deepEqual(rendered.actions.map(action => action.choiceLabels.act), [
    '01-first · Act on the suggestion',
    '02-second · Act on the suggestion',
  ])
  assert.equal(hasMarkdownTable(markdownText(rendered.card)), false)
})

/* -------------------------------------------------------------------------- */
/* human decision card: four lines, 2×2 buttons, see-details (ticket 03)      */
/* -------------------------------------------------------------------------- */

/** One escalated human decision request: the only production needs-human event. */
function decisionEvent(overrides: Partial<NotifyEvent> = {}): NotifyEvent {
  return {
    kind: 'run.needs-human',
    workspace: '/workspace/demo',
    feature: FEATURE,
    displayTitle: '登录改造',
    stateVersion: 'needs-human:hd-aaa@v1',
    itemKey: 'decision:hd-aaa',
    tickets: [],
    humanDecision: {
      id: 'hd-aaa',
      version: 1,
      source: 'needs-decision',
      task: '03-decide',
      title: 'Choose the write scope',
      decide: 'Allow src/outside-scope.ts?',
      whyNow: 'The ticket stopped because the write scope is too narrow.',
      recommendation: 'Widen the write scope and rerun the ticket.',
      howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
      options: [
        { id: 'widen', label: 'Widen the write scope', role: 'act', consequence: 'The ticket can rerun.' },
        { id: 'keep', label: 'Keep the current scope', role: 'decline' },
        { id: 'later', label: 'Decide later', role: 'hold' },
      ],
      recommendedOptionId: 'widen',
    },
    ...overrides,
  }
}

const DECISION_LABELS = ['Widen the write scope', 'Keep the current scope', 'Decide later'] as const

test('a written decision card is the question plus at most two sentences naming the requirement and why now', () => {
  const source = decisionEvent()
  for (const language of ['zh', 'en'] as const) {
    const rendered = renderNeedsHumanCard(source, language, CHAT)
    const card = rendered.card
    assert.equal(headerTitle(card), 'Choose the write scope')
    assert.equal(card.schema, '2.0')
    assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' })
    const body = markdownText(card)
    assert.equal(body, language === 'zh'
      ? '「登录改造」需要你决定。The ticket stopped because the write scope is too narrow.'
      : 'You need to decide about “登录改造”. The ticket stopped because the write scope is too narrow.',
    `${language}: sentence one names the readable requirement, sentence two is the existing whyNow`)
    assert.equal(body.split('\n').length, 1, `${language}: one short body paragraph`)
    assert.equal((body.match(/[。.!?！？]/gu) ?? []).length, 2, `${language}: at most two sentences`)
    assert.equal(elements(card).filter(element => element.tag === 'markdown').length, 1)
    assert.equal(elements(card)[0]?.tag, 'markdown')
    assert.equal(hasMarkdownTable(markdownText(card)), false, `${language}: no table`)
    for (const oldLabel of [
      '要你决定什么', '为什么现在需要你', '我的建议', '你可以怎么回',
      'What you need to decide', 'Why this needs you now', 'My recommendation', 'How you can reply',
    ]) {
      assert.equal(body.includes(oldLabel), false, `${language}: the old four-line labels are gone`)
    }
  }
})

test('without a usable readable requirement name the body is only the shorter whyNow, never the feature slug', () => {
  for (const displayTitle of [undefined, '', '   ', FEATURE]) {
    const source = decisionEvent({ displayTitle })
    for (const language of ['zh', 'en'] as const) {
      const card = renderNeedsHumanCard(source, language, CHAT).card
      const body = markdownText(card)
      assert.equal(body, 'The ticket stopped because the write scope is too narrow.')
      assert.equal(body.includes(FEATURE), false, 'no feature slug is substituted for a missing name')
      assert.equal(body.includes('需要你决定'), false, 'no empty first sentence is invented')
      assert.equal((body.match(/[。.!?！？]/gu) ?? []).length, 1, 'the shorter body stays one sentence')
    }
  }
})

test('the decision card shows only the real option labels in one responsive flow row, recommended marker by option id', () => {
  const source = decisionEvent()
  for (const language of ['zh', 'en'] as const) {
    const rendered = renderNeedsHumanCard(source, language, CHAT)
    assertOptionRow(rendered.card, language, 3)
    const buttonsList = buttons(rendered.card)
    const suffix = language === 'zh' ? '（推荐）' : ' (Recommended)'
    assert.deepEqual(buttonsList.map(button => button.text.content), [
      `${DECISION_LABELS[0]}${suffix}`,
      DECISION_LABELS[1],
      DECISION_LABELS[2],
    ])
    assert.equal(buttonsList[0].type, 'primary', 'the recommended option is the solid button')
    for (const button of buttonsList.slice(1)) assert.equal(button.type, 'default')
    for (const button of buttonsList) {
      assert.notEqual(button.type, 'danger', 'no red button on the card')
      assert.equal(button.text.tag, 'plain_text')
      assert.equal(button.width, 'default')
      assert.equal(button.behaviors?.[0]?.type, 'callback', 'Card 2.0 buttons use callback behaviors')
      assert.equal(button.value.actionId, rendered.actions[0].actionId)
      assert.equal(button.value.kind, NEEDS_HUMAN_CARD_ACTION_KIND)
      assert.equal(button.disabled, undefined, 'a fresh card is clickable')
    }
    assert.deepEqual(buttonsList.map(button => button.value.choice), ['act', 'decline', 'hold'],
      'each real option maps to exactly one existing callback role')
    assert.deepEqual(buttonsList.map(button => Object.keys(button.value).sort()),
      [['actionId', 'choice', 'kind'], ['actionId', 'choice', 'kind'], ['actionId', 'choice', 'kind']])
    assert.equal(buttonsList.some(button => button.value.kind === HUMAN_DECISION_CARD_DETAIL_ACTION_KIND), false,
      'no secondary see-details decision button remains')
    const serialized = JSON.stringify(rendered.card)
    for (const generic of [
      '按建议办', '看详情', '我有其他想法', '先放着', '按建议处理',
      'Act on the suggestion', 'See details', 'I have another idea', 'Leave it for now',
    ]) {
      assert.equal(serialized.includes(generic), false, `${language}: generic button label ${generic} is gone`)
    }
    assert.deepEqual(rendered.actions[0].choiceLabels, {
      act: DECISION_LABELS[0], decline: DECISION_LABELS[1], hold: DECISION_LABELS[2],
    }, 'the action record keeps the raw real labels without the recommended marker')
    // A label is the written short option itself: no added feature or ticket.
    for (const button of buttonsList) {
      assert.equal(button.text.content.includes(FEATURE), false)
      assert.equal(button.text.content.includes('03-decide'), false)
    }
  }
})

test('recommended style and marker follow recommendedOptionId, not the act role', () => {
  const base = decisionEvent()
  const decision = base.humanDecision as NonNullable<NotifyEvent['humanDecision']>
  const recommendedHold = renderNeedsHumanCard({
    ...base,
    humanDecision: { ...decision, recommendedOptionId: 'later' },
  }, 'en', CHAT)
  assert.deepEqual(buttons(recommendedHold.card).map(button => button.type), ['default', 'default', 'primary'])
  assert.equal(buttons(recommendedHold.card)[2].text.content, 'Decide later (Recommended)')
  assert.equal(buttons(recommendedHold.card)[0].text.content, 'Widen the write scope')
  assert.equal(recommendedHold.actions[0].recommendedOptionId, 'later')
  assert.deepEqual(recommendedHold.actions[0].choiceLabels, {
    act: DECISION_LABELS[0], decline: DECISION_LABELS[1], hold: DECISION_LABELS[2],
  })

  const noRecommendation = renderNeedsHumanCard({
    ...base,
    humanDecision: { ...decision, recommendedOptionId: 'missing-option' },
  }, 'en', CHAT)
  assert.deepEqual(buttons(noRecommendation.card).map(button => button.type), ['default', 'default', 'default'])
  assert.equal(JSON.stringify(noRecommendation.card).includes('Recommended'), false)
  assert.equal(noRecommendation.actions[0].recommendedOptionId, undefined)
})

test('a two-option decision renders only its two real options and rejects malformed option data as read-only', () => {
  const base = decisionEvent()
  const decision = base.humanDecision as NonNullable<NotifyEvent['humanDecision']>
  const two = renderNeedsHumanCard({
    ...base,
    humanDecision: {
      ...decision,
      options: [
        { id: 'widen', label: 'Widen the write scope', role: 'act' },
        { id: 'later', label: 'Decide later', role: 'hold' },
      ],
      recommendedOptionId: 'later',
    },
  }, 'en', CHAT)
  assertOptionRow(two.card, 'two options', 2)
  assert.deepEqual(buttons(two.card).map(button => button.text.content), [
    'Widen the write scope', 'Decide later (Recommended)',
  ])
  assert.deepEqual(buttons(two.card).map(button => button.value.choice), ['act', 'hold'])
  assert.deepEqual(two.actions[0].options?.map(option => option.role), ['act', 'hold'])
  assert.deepEqual(two.actions[0].choiceLabels, {
    act: 'Widen the write scope',
    decline: 'Not offered for this decision',
    hold: 'Decide later',
  }, 'only offered roles hold real labels; no label is fabricated for an unoffered role')

  for (const options of [
    [{ id: 'only', label: 'Only one', role: 'act' }],
    [
      { id: 'same', label: 'First', role: 'act' },
      { id: 'same', label: 'Second', role: 'hold' },
    ],
    [
      { id: 'one', label: 'First', role: 'act' },
      { id: 'two', label: 'Second', role: 'act' },
    ],
    [
      { id: 'one', label: 'First', role: 'act' },
      { id: 'two', label: '', role: 'hold' },
    ],
    [
      { id: 'one', label: 'First', role: 'act' },
      { id: 'two', label: 'Second', role: 'unknown' },
    ],
  ]) {
    const malformed = renderNeedsHumanCard({
      ...base,
      humanDecision: { ...decision, options: options as NonNullable<typeof decision.options> },
    }, 'en', CHAT)
    assert.equal(buttons(malformed.card).length, 0)
    assert.equal(isReadOnlyHumanDecisionAction(malformed.actions[0]), true)
    assert.equal(JSON.stringify(malformed.card).includes('callback'), false)
  }
})

test('a decision card never shows a ticket, a feature, a Worker, a UUID, a path or a tool name', () => {
  // Even when ticket facts are attached to the event, the card body is the four
  // written lines; the detail view is the one place allowed to name the ticket.
  const source = decisionEvent({
    tickets: [ticket({
      id: '03-decide',
      title: 'Choose the write scope',
      file: `.scratch/${FEATURE}/issues/03-decide.md`,
      lastExecutionSummary: 'worker-session: 3f2a failed in src/a.test.ts',
    })],
  })
  for (const language of ['zh', 'en'] as const) {
    const serialized = JSON.stringify(renderNeedsHumanCard(source, language, CHAT).card)
    for (const technical of [
      '03-decide',
      `"${FEATURE}"`,
      '.scratch/',
      '/Users/',
      'worker-session:',
      'needs-decision',
      'superagent_task',
      '3f2a',
    ]) {
      assert.equal(serialized.includes(technical), false, `${language}: ${technical} stays off the card`)
    }
    assert.equal(serialized.includes('Choose the write scope'), true, 'the written title is the header')
  }
})

test('one decision request has one action mapping with real labels, role metadata and its complete detail payload', () => {
  const source = decisionEvent()
  const decision = source.humanDecision
  assert.ok(decision !== undefined)
  const zh = renderNeedsHumanCard(source, 'zh', CHAT, THREAD)
  const en = renderNeedsHumanCard(source, 'en', CHAT, THREAD)
  assert.equal(zh.actions.length, 1, 'one request per card, not one row per choice')
  const [action] = zh.actions
  assert.equal(action.itemKind, 'human-decision')
  assert.equal(action.itemKey, 'decision:hd-aaa')
  assert.equal(action.itemLabel, 'Choose the write scope')
  assert.equal(action.ticketId, undefined, 'the card record does not need the ticket id')
  assert.equal(action.threadId, THREAD)
  assert.deepEqual(action.choiceLabels, {
    act: 'Widen the write scope',
    decline: 'Keep the current scope',
    hold: 'Decide later',
  }, 'the three offered roles map to their real option labels')
  assert.deepEqual(action.options, [
    { id: 'widen', label: 'Widen the write scope', role: 'act', consequence: 'The ticket can rerun.' },
    { id: 'keep', label: 'Keep the current scope', role: 'decline' },
    { id: 'later', label: 'Decide later', role: 'hold' },
  ])
  assert.equal(action.recommendedOptionId, 'widen')
  assert.equal(action.readOnly, undefined)
  assert.equal(isReadOnlyHumanDecisionAction(action), false)
  assert.deepEqual(humanDecisionActionOptions(action), action.options)
  assert.deepEqual(action.choiceSemantics, humanDecisionChoiceSemantics(decision, 'zh'))
  assert.ok(action.choiceSemantics.act.includes(decision.recommendation))
  assert.match(action.choiceSemantics.hold, /不改票/u)
  assert.equal(action.detail?.label, '看详情')
  assert.equal(action.detail?.requestId, 'hd-aaa')
  assert.equal(action.detail?.version, 1)
  assert.equal(action.detail?.task, 'demo/03-decide', 'the detail view names the ticket number')
  assert.equal(action.detail?.title, decision.title)
  assert.equal(action.detail?.whyNow, decision.whyNow)
  assert.equal(action.detail?.recommendation, decision.recommendation)
  assert.equal(action.detail?.howToReply, decision.howToReply)
  assert.equal(action.detail?.sends, undefined, 'no detail was sent yet')

  const expectedId = needsHumanCardActionId({
    workspace: source.workspace,
    feature: source.feature,
    stateVersion: source.stateVersion,
    chatId: CHAT,
    itemKey: 'decision:hd-aaa',
  })
  assert.equal(action.actionId, expectedId)
  assert.match(action.actionId, /^nh_[0-9a-f]{32}$/u)
  assert.equal(action.actionId, en.actions[0].actionId, 'language does not change the actionId')
  assert.equal(action.actionId.includes('03-decide'), false, 'the actionId stays opaque')
  assert.deepEqual(zh.actions, [humanDecisionCardAction({
    workspace: source.workspace,
    feature: source.feature,
    stateVersion: source.stateVersion,
    decision,
  }, 'zh', CHAT, THREAD)])
  assert.deepEqual(renderNeedsHumanCard(source, 'zh', CHAT, THREAD).actions, needsHumanCardActions(source, 'zh', CHAT, THREAD))
})

test('a written decision without usable options degrades to a grey read-only card with no buttons or callback and no invented choice', () => {
  const base = decisionEvent()
  const decision = base.humanDecision as NonNullable<NotifyEvent['humanDecision']>
  for (const source of [
    { ...base, humanDecision: { ...decision, options: undefined, recommendedOptionId: undefined } },
    { ...base, humanDecision: { ...decision, options: [] as typeof decision.options, recommendedOptionId: undefined } },
  ]) {
    for (const language of ['zh', 'en'] as const) {
      const rendered = renderNeedsHumanCard(source, language, CHAT)
      assert.equal(headerTitle(rendered.card), 'Choose the write scope')
      assert.equal((rendered.card.header as { template?: string }).template, 'grey')
      assertOptionRowFree(rendered.card, language)
      assert.equal(buttons(rendered.card).length, 0, 'no option button is generated')
      const serialized = JSON.stringify(rendered.card)
      for (const forbidden of ['behaviors', 'callback', 'superagent-needs-human', 'actionId', 'superagent-human-decision-detail']) {
        assert.equal(serialized.includes(forbidden), false, `${language}: a read-only card carries no ${forbidden}`)
      }
      assert.equal(markdownText(rendered.card), language === 'zh'
        ? '「登录改造」需要你决定。The ticket stopped because the write scope is too narrow.'
        : 'You need to decide about “登录改造”. The ticket stopped because the write scope is too narrow.')
      assert.equal(rendered.actions.length, 1, 'the sender keeps one inert bookkeeping record to attach the card and track its message id')
      const [action] = rendered.actions
      assert.equal(action.readOnly, true)
      assert.equal(action.options, undefined)
      assert.equal(action.recommendedOptionId, undefined)
      assert.equal(isReadOnlyHumanDecisionAction(action), true)
      assert.equal(humanDecisionActionOptions(action), undefined)
      assert.equal(action.detail?.requestId, 'hd-aaa')
      for (const generic of [
        '按建议办', '看详情', '我有其他想法', '先放着',
        'Act on the suggestion', 'See details', 'I have another idea', 'Leave it for now',
      ]) {
        assert.equal(serialized.includes(generic), false)
        assert.equal(Object.values(action.choiceLabels).includes(generic), false,
          'even the inert record never invents a generic or real choice label')
        assert.equal(Object.values(action.choiceSemantics).includes(generic), false)
      }
    }
  }
})

function assertOptionRowFree(card: FeishuCardJson, label: string): void {
  const rows = elements(card).filter(element => element.tag === 'column_set')
  assert.equal(rows.length, 0, `${label}: no button row at all`)
  assert.deepEqual(elements(card).map(element => element.tag), ['markdown'], `${label}: only the short body is rendered`)
  assert.equal(elements(card).some(element => element.tag === 'button' || element.tag === 'action'), false)
}

test('the superseded card helper returns a button-less terminal state and never sends, revokes or touches storage', () => {
  for (const language of ['zh', 'en'] as const) {
    const card = renderSupersededHumanDecisionCard({ title: 'Choose the write scope', requirementName: '登录改造', language })
    assert.equal(headerTitle(card), 'Choose the write scope', 'the old question stays as the header')
    assert.equal(card.schema, '2.0')
    assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' })
    assert.equal((card.header as { template?: string }).template, 'grey')
    assert.deepEqual(elements(card).map(element => element.tag), ['markdown'])
    assert.equal(buttons(card).length, 0)
    const body = markdownText(card)
    assert.ok(body.includes('登录改造'))
    assert.match(body, language === 'zh' ? /旧卡已失效/u : /no longer active/u)
    assert.match(body, language === 'zh' ? /最新发出的决策卡/u : /latest decision card/u)
    const serialized = JSON.stringify(card)
    for (const forbidden of ['behaviors', 'callback', 'actionId', 'superagent-needs-human', 'button']) {
      assert.equal(serialized.includes(forbidden), false, `${language}: no ${forbidden} in the superseded card`)
    }
    assert.deepEqual(renderInvalidatedHumanDecisionCard({ title: 'Choose the write scope', requirementName: '登录改造', language }), card)
    const withoutName = renderSupersededHumanDecisionCard({ title: 'Choose the write scope', language })
    assert.equal(markdownText(withoutName).includes('登录改造'), false)
    assert.equal(markdownText(withoutName).includes(FEATURE), false)
    assert.equal(buttons(withoutName).length, 0)
  }
})

test('the rebuild helper keeps the original actionId and real option semantics while refreshing the active card content', () => {
  const original = renderNeedsHumanCard(decisionEvent(), 'zh', CHAT, THREAD)
  const oldAction = original.actions[0]
  const base = decisionEvent()
  const decision = base.humanDecision as NonNullable<NotifyEvent['humanDecision']>
  const updatedDecision = {
    ...decision,
    version: 2,
    title: 'Choose the write scope now',
    whyNow: 'A new clarification changes the explanation only.',
    options: [
      { id: 'widen', label: 'Widen the scope a little', role: 'act' as const },
      { id: 'keep', label: 'Keep exactly as is', role: 'decline' as const },
      { id: 'later', label: 'Revisit tomorrow', role: 'hold' as const },
    ],
    recommendedOptionId: 'keep',
  }
  const source = {
    workspace: base.workspace,
    feature: base.feature,
    stateVersion: base.stateVersion,
    decision: updatedDecision,
    requirementName: '登录改造',
    actionId: oldAction.actionId,
  }
  const rebuilt = rebuildHumanDecisionCard(source, 'zh', CHAT, THREAD)
  assert.deepEqual(rebuilt, rebuildActiveHumanDecisionCard(source, 'zh', CHAT, THREAD))
  const [newAction] = rebuilt.actions
  assert.equal(newAction.actionId, oldAction.actionId, 'the original actionId is preserved for in-place update')
  assert.equal(newAction.detail?.requestId, oldAction.detail?.requestId)
  assert.equal(newAction.detail?.version, 2, 'the refreshed record tracks the updated decision version')
  assert.equal(newAction.stateVersion, base.stateVersion)
  assert.equal(newAction.recommendedOptionId, 'keep')
  assert.deepEqual(newAction.options?.map(option => option.label), [
    'Widen the scope a little', 'Keep exactly as is', 'Revisit tomorrow',
  ])
  assert.deepEqual(newAction.choiceLabels, {
    act: 'Widen the scope a little', decline: 'Keep exactly as is', hold: 'Revisit tomorrow',
  }, 'the same role semantics now carry the updated real labels')
  assert.equal(headerTitle(rebuilt.card), 'Choose the write scope now')
  assert.ok(markdownText(rebuilt.card).includes('A new clarification changes the explanation only.'))
  assert.deepEqual(buttons(rebuilt.card).map(button => button.text.content), [
    'Widen the scope a little', 'Keep exactly as is（推荐）', 'Revisit tomorrow',
  ])
  assert.deepEqual(buttons(rebuilt.card).map(button => button.value.choice), ['act', 'decline', 'hold'])
  assert.deepEqual(buttons(rebuilt.card).map(button => button.type), ['default', 'primary', 'default'])
  for (const button of buttons(rebuilt.card)) {
    assert.equal(button.value.actionId, oldAction.actionId, 'every rebuilt option still uses the original actionId')
  }
})

test('rebuilding for a clarification-only refresh changes the supporting prose while keeping every visible question, option and recommendation field', () => {
  const base = decisionEvent()
  const decision = base.humanDecision as NonNullable<NotifyEvent['humanDecision']>
  const clarified = {
    ...decision,
    version: 2,
    decide: 'Allow src/outside-scope.ts to be edited for this rerun?',
    whyNow: 'The ticket stopped because the write scope needs one additional file.',
    recommendation: 'Widen the write scope for this file and rerun the ticket.',
    howToReply: 'Reply in the conversation if you want to discuss another option.',
  }
  const updatedEvent: NotifyEvent = { ...base, humanDecision: clarified }
  for (const language of ['zh', 'en'] as const) {
    const original = renderNeedsHumanCard(base, language, CHAT, THREAD)
    const oldAction = original.actions[0]
    const rebuilt = rebuildHumanDecisionCard({
      workspace: base.workspace,
      feature: base.feature,
      stateVersion: base.stateVersion,
      decision: clarified,
      requirementName: '登录改造',
      actionId: oldAction.actionId,
    }, language, CHAT, THREAD)
    assert.deepEqual(rebuilt, renderNeedsHumanCard(updatedEvent, language, CHAT, THREAD),
      `${language}: the refreshed card is exactly the new version's active card with the original actionId`)
    const [newAction] = rebuilt.actions
    assert.equal(newAction.actionId, oldAction.actionId, `${language}: the original actionId is preserved`)
    assert.equal(headerTitle(rebuilt.card), headerTitle(original.card), `${language}: the question title is unchanged`)
    assert.equal((rebuilt.card.header as { template?: string }).template, 'blue', `${language}: still the active blue card`)
    assert.ok(markdownText(rebuilt.card).includes(clarified.whyNow), `${language}: the body carries the clarified whyNow`)
    assert.equal(markdownText(rebuilt.card).includes(decision.whyNow), false, `${language}: the old prose is gone`)
    const originalButtons = buttons(original.card)
    const rebuiltButtons = buttons(rebuilt.card)
    assert.deepEqual(rebuiltButtons.map(button => button.text.content), originalButtons.map(button => button.text.content),
      `${language}: option labels and the recommended marker are unchanged`)
    assert.deepEqual(rebuiltButtons.map(button => button.type), originalButtons.map(button => button.type),
      `${language}: option button styles are unchanged`)
    assert.deepEqual(rebuiltButtons.map(button => button.value), originalButtons.map(button => button.value),
      `${language}: every button carries the same original actionId and role choice`)
    assert.deepEqual(newAction.options, oldAction.options, `${language}: option ids, labels, roles and consequences are unchanged`)
    assert.equal(newAction.recommendedOptionId, oldAction.recommendedOptionId)
    assert.deepEqual(newAction.choiceLabels, oldAction.choiceLabels)
    assert.equal(newAction.detail?.version, 2, `${language}: the refreshed action answers the new request version`)
    assert.equal(newAction.detail?.title, oldAction.detail?.title)
    assert.equal(newAction.detail?.whyNow, clarified.whyNow)
    assert.equal(newAction.detail?.recommendation, clarified.recommendation)
    assert.equal(newAction.detail?.howToReply, clarified.howToReply)
    assert.ok(newAction.choiceSemantics.act.includes(clarified.recommendation),
      `${language}: the accepted act semantics use the refreshed recommendation prose`)
  }
})

test('the answered-card receipt keeps only the question and chosen real label with no controls in zh and en', () => {
  for (const [language, prefix] of [['zh', '**已选择：** '], ['en', '**Selected:** ']] as const) {
    const receipt = renderHumanDecisionReceipt({
      title: 'Choose the write scope',
      selectedLabel: 'Keep the current scope',
      language,
    })
    assert.equal(receipt.schema, '2.0')
    assert.deepEqual(receipt.config, { update_multi: true, width_mode: 'default' })
    const header = receipt.header as { template: string; title: { tag: string; content: string } }
    assert.equal(header.template, 'grey')
    assert.equal(header.title.tag, 'plain_text')
    assert.equal(header.title.content, 'Choose the write scope')
    const body = receipt.body as { padding: string; elements: Array<Record<string, unknown>> }
    assert.equal(body.elements.length, 1, 'one markdown line only')
    assert.deepEqual(body.elements[0], { tag: 'markdown', content: `${prefix}Keep the current scope` })
    const serialized = JSON.stringify(receipt)
    for (const gone of ['button', 'disabled', 'behaviors', 'callback', 'actionId', 'column_set', '✓', '推荐', 'Recommended']) {
      assert.equal(serialized.includes(gone), false, `${language}: the receipt has no ${gone}`)
    }
  }
})

test('the receipt only adds legacy per-ticket item context when explicitly given', () => {
  const legacy = renderHumanDecisionReceipt({
    title: '[Superagent needs a human] demo',
    selectedLabel: 'Decline',
    language: 'en',
    itemLabel: '01-first',
  })
  assert.equal(
    (legacy.body as { elements: Array<{ content: string }> }).elements[0].content,
    '**Selected:** Decline (01-first)',
  )
  const written = renderHumanDecisionReceipt({
    title: 'Choose the write scope',
    selectedLabel: 'Decide later',
    language: 'en',
  })
  assert.equal(
    (written.body as { elements: Array<{ content: string }> }).elements[0].content,
    '**Selected:** Decide later',
  )
})

test('two decision requests are never merged into one card', () => {
  const first = decisionEvent()
  const second = decisionEvent({
    stateVersion: 'needs-human:hd-bbb@v1',
    itemKey: 'decision:hd-bbb',
    humanDecision: {
      id: 'hd-bbb',
      version: 1,
      source: 'needs-decision',
      task: '04-other',
      title: 'Pick the release branch',
      decide: 'Which branch?',
      whyNow: 'Both branches are ready.',
      recommendation: 'Release from main.',
      howToReply: 'Reply 1 for main / 2 for the release branch.',
    },
  })
  assert.equal(renderNeedsHumanCardGroup([first, second], 'en', CHAT), undefined,
    'one message per decision: the caller keeps the grouped text instead')
  const single = renderNeedsHumanCardGroup([first], 'en', CHAT)
  assert.ok(single !== undefined)
  assert.equal(single.actions.length, 1)
})

/* -------------------------------------------------------------------------- */
/* lark-cli interactive card transport                                         */
/* -------------------------------------------------------------------------- */

class RecordingSubprocess implements NotifySubprocessRuntime {
  calls: NotifySubprocessSpawnSpec[] = []
  threadLookup = ''
  exitCode = 0
  /** Stdout of a `+messages-send` / `+messages-reply` invocation. */
  sendOutput = ''
  /** Stdout of an `im messages patch` invocation. */
  patchOutput = ''
  /** Stdout of an `im +messages-mget` lookup. */
  messageLookup = ''
  stderr = ''
  /** Keep the child running until its signal is aborted (timeout path). */
  hang = false
  /** Throw this synchronously from spawn (missing executable adjacency). */
  spawnError: unknown = undefined
  terminations = 0

  spawn(spec: NotifySubprocessSpawnSpec): NotifySubprocessHandle {
    this.calls.push(spec)
    if (this.spawnError !== undefined) throw this.spawnError
    let stdout = ''
    if (spec.argv.includes('+threads-messages-list')) stdout = this.threadLookup
    else if (spec.argv.includes('+messages-mget')) stdout = this.messageLookup
    else if (spec.argv.includes('+messages-send') || spec.argv.includes('+messages-reply')) stdout = this.sendOutput
    else if (spec.argv.includes('messages') && spec.argv.includes('patch')) stdout = this.patchOutput
    const stderr = this.stderr
    const reader = { readFrom: () => ({ text: stdout, nextOffset: stdout.length, lossy: false }) }
    const stderrReader = { readFrom: () => ({ text: stderr, nextOffset: stderr.length, lossy: false }) }
    let done: Promise<{ exitCode: number | null; signal: string | null }>
    if (this.hang) {
      done = new Promise((resolve) => {
        spec.signal?.addEventListener('abort', () => resolve({ exitCode: null, signal: 'SIGTERM' }), { once: true })
      })
    } else {
      done = Promise.resolve({ exitCode: this.exitCode, signal: null })
    }
    return {
      collected: { stdout: reader, stderr: stderrReader },
      done,
      terminate: () => {
        this.terminations += 1
      },
    }
  }
}

function flag(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name)
  return index === -1 ? undefined : argv[index + 1]
}

function stdinText(spec: NotifySubprocessSpawnSpec): string {
  const stdin = spec.stdio.stdin
  return typeof stdin === 'object' && stdin !== null && 'data' in stdin ? stdin.data : ''
}

test('the interactive transport sends the card JSON via lark-cli --msg-type interactive --content -', async () => {
  const fake = new RecordingSubprocess()
  const transport = createLarkCliInteractiveCardTransport({
    subprocess: fake,
    command: 'lark-cli',
    profile: 'superagent',
    chatAllowlist: [CHAT],
    timeoutMs: 2_000,
  })
  fake.threadLookup = JSON.stringify({ items: [{ message_id: 'om_latest' }] })
  const rendered = renderNeedsHumanCard(event(), 'en', CHAT, THREAD)
  const result = await transport.send({
    chatId: CHAT,
    threadId: THREAD,
    text: '04 Markdown fallback',
    card: rendered.card,
    idempotencyKey: 'sa-card-test-key',
  })
  assert.deepEqual(result, { delivered: true })
  assert.equal(fake.calls.length, 2, 'thread lookup then threaded reply')
  const lookup = fake.calls[0]
  assert.equal(lookup.argv.includes('+threads-messages-list'), true)
  const send = fake.calls[1]
  assert.equal(send.argv.includes('+messages-reply'), true)
  assert.equal(flag(send.argv, '--as'), 'bot')
  assert.equal(flag(send.argv, '--msg-type'), 'interactive')
  assert.equal(flag(send.argv, '--content'), '-')
  assert.equal(send.argv.includes('--reply-in-thread'), true)
  assert.equal(flag(send.argv, '--message-id'), 'om_latest')
  assert.equal(flag(send.argv, '--profile'), 'superagent')
  assert.equal(flag(send.argv, '--idempotency-key'), 'sa-card-test-key')
  assert.equal(flag(send.argv, '--markdown'), undefined)
  assert.deepEqual(JSON.parse(stdinText(send)), rendered.card)
})

test('the interactive transport posts to the chat and fails closed on a non-allowlisted chat', async () => {
  const fake = new RecordingSubprocess()
  const transport = createLarkCliInteractiveCardTransport({ subprocess: fake, chatAllowlist: [CHAT] })
  const rendered = renderNeedsHumanCard(event(), 'zh', CHAT)
  const sent = await transport.send({
    chatId: CHAT,
    text: 'fallback',
    card: rendered.card,
    idempotencyKey: 'sa-card-chat',
  })
  assert.deepEqual(sent, { delivered: true })
  assert.equal(fake.calls.length, 1)
  const spec = fake.calls[0]
  assert.equal(spec.argv.includes('+messages-send'), true)
  assert.equal(flag(spec.argv, '--chat-id'), CHAT)
  assert.equal(flag(spec.argv, '--msg-type'), 'interactive')
  assert.equal(flag(spec.argv, '--content'), '-')
  assert.deepEqual(JSON.parse(stdinText(spec)), rendered.card)

  const blocked = createLarkCliInteractiveCardTransport({ subprocess: fake, chatAllowlist: [] })
  const denied = await blocked.send({ chatId: CHAT, text: 'fallback', card: rendered.card })
  assert.equal(denied.delivered, false)
  assert.equal(denied.code, 'chat-not-allowed')
  assert.equal(fake.calls.length, 1, 'a refused chat never spawns lark-cli')
})

test('larkCliSentMessageId reads the CLI success envelope and ignores failures or garbage', () => {
  assert.equal(
    larkCliSentMessageId(JSON.stringify({ ok: true, identity: 'bot', data: { message_id: 'om_card_a', chat_id: CHAT, create_time: '1767170000000' } })),
    'om_card_a',
    'the real lark-cli envelope carries message_id under data',
  )
  assert.equal(larkCliSentMessageId(JSON.stringify({ message_id: 'om_top' })), 'om_top')
  assert.equal(larkCliSentMessageId(JSON.stringify({ data: { messageId: 'om_camel' } })), 'om_camel')
  assert.equal(larkCliSentMessageId(JSON.stringify({ ok: true, data: { result: { message_id: 'om_nested' } } })), 'om_nested')
  assert.equal(larkCliSentMessageId(JSON.stringify({ ok: true, data: { items: [{ message_id: 'om_item' }] } })), 'om_item')
  assert.equal(
    larkCliSentMessageId(`log line before json\n${JSON.stringify({ ok: true, data: { message_id: 'om_logged' } })}\n`),
    'om_logged',
  )
  assert.equal(larkCliSentMessageId(''), undefined)
  assert.equal(larkCliSentMessageId('not json'), undefined)
  assert.equal(larkCliSentMessageId('{}'), undefined)
  assert.equal(larkCliSentMessageId(JSON.stringify({ ok: true, data: { message_id: '   ' } })), undefined)
  assert.equal(larkCliSentMessageId(JSON.stringify({ ok: true, data: { chat_id: CHAT } })), undefined)
  assert.equal(
    larkCliSentMessageId(JSON.stringify({ ok: false, error: { type: 'api', message: 'denied' }, data: { message_id: 'om_bad' } })),
    undefined,
    'an explicit ok:false envelope never yields a message id',
  )
})

test('a delivered interactive card returns the real message_id from lark-cli output', async () => {
  const envelope = (id: string): string => JSON.stringify({
    ok: true,
    identity: 'bot',
    data: { message_id: id, chat_id: CHAT, create_time: '1767170000000' },
  })
  const rendered = renderNeedsHumanCard(event(), 'en', CHAT)

  const chatFake = new RecordingSubprocess()
  chatFake.sendOutput = envelope('om_card_chat')
  const chatTransport = createLarkCliInteractiveCardTransport({ subprocess: chatFake, chatAllowlist: [CHAT] })
  const chatResult = await chatTransport.send({
    chatId: CHAT,
    text: 'fallback',
    card: rendered.card,
    idempotencyKey: 'sa-card-id-chat',
  })
  assert.deepEqual(chatResult, { delivered: true, messageId: 'om_card_chat' })

  const threadFake = new RecordingSubprocess()
  threadFake.threadLookup = JSON.stringify({ items: [{ message_id: 'om_parent' }] })
  threadFake.sendOutput = `log line\n${envelope('om_card_reply')}\n`
  const threadTransport = createLarkCliInteractiveCardTransport({ subprocess: threadFake, chatAllowlist: [CHAT] })
  const threadResult = await threadTransport.send({
    chatId: CHAT,
    threadId: THREAD,
    text: 'fallback',
    card: rendered.card,
    idempotencyKey: 'sa-card-id-reply',
  })
  assert.deepEqual(threadResult, { delivered: true, messageId: 'om_card_reply' })
  assert.equal(threadFake.calls.length, 2, 'thread lookup then threaded reply')
  assert.equal(threadFake.calls[1].argv.includes('+messages-reply'), true)
})

test('a delivered card with unreadable output keeps the original result shape and failures never carry messageId', async () => {
  const rendered = renderNeedsHumanCard(event(), 'en', CHAT)

  const noId = new RecordingSubprocess()
  noId.sendOutput = JSON.stringify({ ok: true, identity: 'bot', data: { chat_id: CHAT } })
  const noIdTransport = createLarkCliInteractiveCardTransport({ subprocess: noId, chatAllowlist: [CHAT] })
  assert.deepEqual(await noIdTransport.send({ chatId: CHAT, text: 'fallback', card: rendered.card }), { delivered: true })

  const garbage = new RecordingSubprocess()
  garbage.sendOutput = 'not json'
  const garbageTransport = createLarkCliInteractiveCardTransport({ subprocess: garbage, chatAllowlist: [CHAT] })
  assert.deepEqual(await garbageTransport.send({ chatId: CHAT, text: 'fallback', card: rendered.card }), { delivered: true })

  const failed = new RecordingSubprocess()
  failed.exitCode = 1
  failed.stderr = 'the bot is not in the chat'
  failed.sendOutput = JSON.stringify({ ok: true, data: { message_id: 'om_must_not_leak' } })
  const failedTransport = createLarkCliInteractiveCardTransport({ subprocess: failed, chatAllowlist: [CHAT] })
  const result = await failedTransport.send({ chatId: CHAT, text: 'fallback', card: rendered.card })
  assert.equal(result.delivered, false)
  assert.equal(result.code, 'command-failed')
  assert.match(result.detail ?? '', /bot is not in the chat/u)
  assert.equal('messageId' in result, false, 'a failed send never exposes a message id')
})

test('updateCard with an explicit allowlisted chatId patches by message_id with the same command / profile / cwd / env', async () => {
  const fake = new RecordingSubprocess()
  fake.patchOutput = JSON.stringify({ ok: true, identity: 'bot', data: {} })
  const transport = createLarkCliInteractiveCardTransport({
    subprocess: fake,
    command: '/opt/lark-cli',
    profile: 'superagent',
    chatAllowlist: [CHAT],
    timeoutMs: 2_000,
    cwd: '/workspace/demo',
    env: { LARK_TEST_ENV: '1' },
  })
  const card: FeishuCardJson = {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    header: { template: 'grey', title: { tag: 'plain_text', content: 'Answered' } },
    body: { elements: [{ tag: 'markdown', content: '✓ done' }] },
  }
  const result = await transport.updateCard({ messageId: ' om_card_chat ', card, chatId: CHAT })
  assert.deepEqual(result, { updated: true })
  assert.equal(fake.calls.length, 1, 'an explicit allowlisted chatId is the guard: no lookup is needed')
  const spec = fake.calls[0]
  assert.deepEqual([...spec.argv], [
    '/opt/lark-cli',
    '--profile',
    'superagent',
    'im',
    'messages',
    'patch',
    '--as',
    'bot',
    '--message-id',
    'om_card_chat',
    '--data',
    '-',
  ])
  assert.equal(flag(spec.argv, '--content'), undefined, 'patch takes the body through --data, not --content')
  assert.equal(spec.argv.includes('--yes'), false)
  assert.equal(spec.argv.includes('+messages-send'), false)
  assert.equal(spec.cwd, '/workspace/demo')
  assert.deepEqual(spec.env, { LARK_TEST_ENV: '1' })
  const body = JSON.parse(stdinText(spec)) as { content?: unknown }
  assert.deepEqual(Object.keys(body), ['content'])
  assert.equal(typeof body.content, 'string', 'the card JSON is compressed and escaped as a string')
  assert.deepEqual(JSON.parse(body.content as string), card)
})

test('the reusable by-message-id updater accepts { messageId, card }, proves the real chat and applies the same options', async () => {
  const fake = new RecordingSubprocess()
  fake.messageLookup = JSON.stringify({
    ok: true,
    identity: 'bot',
    data: { messages: [{ message_id: 'om_card_chat', chat_id: CHAT, msg_type: 'interactive' }], total: 1 },
  })
  fake.patchOutput = JSON.stringify({ ok: true, identity: 'bot', data: {} })
  const update = createLarkCliCardMessageUpdater({
    subprocess: fake,
    command: '/opt/lark-cli',
    profile: 'superagent',
    chatAllowlist: [CHAT],
    cwd: '/workspace/demo',
    env: { LARK_TEST_ENV: '1' },
  })
  assert.deepEqual(await update({ messageId: 'om_card_chat', card: { schema: '2.0' } }), { updated: true })
  assert.equal(fake.calls.length, 2, 'the read-only chat lookup then the patch')
  const lookup = fake.calls[0]
  assert.equal(lookup.argv.includes('+messages-mget'), true)
  assert.equal(lookup.argv.includes('patch'), false, 'the lookup never patches')
  assert.equal(lookup.argv[0], '/opt/lark-cli')
  assert.equal(flag(lookup.argv, '--profile'), 'superagent')
  assert.equal(flag(lookup.argv, '--as'), 'bot')
  assert.equal(flag(lookup.argv, '--message-ids'), 'om_card_chat')
  assert.equal(flag(lookup.argv, '--format'), 'json')
  assert.equal(lookup.argv.includes('--no-reactions'), true)
  assert.equal(lookup.cwd, '/workspace/demo')
  assert.deepEqual(lookup.env, { LARK_TEST_ENV: '1' })
  const spec = fake.calls[1]
  assert.equal(spec.argv[0], '/opt/lark-cli')
  assert.equal(flag(spec.argv, '--profile'), 'superagent')
  assert.deepEqual(spec.argv.slice(-9), ['im', 'messages', 'patch', '--as', 'bot', '--message-id', 'om_card_chat', '--data', '-'])
  assert.equal(flag(spec.argv, '--message-id'), 'om_card_chat')
  assert.equal(flag(spec.argv, '--as'), 'bot')
  assert.equal(spec.cwd, '/workspace/demo')
  assert.deepEqual(spec.env, { LARK_TEST_ENV: '1' })
  assert.deepEqual(JSON.parse(stdinText(spec)), { content: JSON.stringify({ schema: '2.0' }) })
})

test('updateCard reports allowlist, missing subprocess, command failure, soft ok:false, timeout and spawn failure as values', async () => {
  const card: FeishuCardJson = { schema: '2.0' }

  const refusedFake = new RecordingSubprocess()
  const refused = createLarkCliInteractiveCardTransport({ subprocess: refusedFake, chatAllowlist: [] })
  const emptyAllowlist = await refused.updateCard({ messageId: 'om_card_chat', card })
  assert.equal(emptyAllowlist.updated, false)
  assert.equal(emptyAllowlist.code, 'chat-not-allowed')
  assert.match(emptyAllowlist.detail ?? '', /chatAllowlist is empty/u)
  assert.equal(refusedFake.calls.length, 0, 'an empty allowlist never spawns lark-cli')

  const outerFake = new RecordingSubprocess()
  const outer = createLarkCliInteractiveCardTransport({ subprocess: outerFake, chatAllowlist: [CHAT] })
  const otherChat = await outer.updateCard({ messageId: 'om_card_chat', card, chatId: OTHER_CHAT })
  assert.equal(otherChat.updated, false)
  assert.equal(otherChat.code, 'chat-not-allowed')
  assert.match(otherChat.detail ?? '', /not in notify\.larkCli\.chatAllowlist/u)
  assert.equal(outerFake.calls.length, 0, 'a chat outside the allowlist never spawns lark-cli')

  const unavailable = createLarkCliInteractiveCardTransport({ chatAllowlist: [CHAT] })
  const noSubprocess = await unavailable.updateCard({ messageId: 'om_card_chat', card })
  assert.equal(noSubprocess.updated, false)
  assert.equal(noSubprocess.code, 'transport-unavailable')
  assert.match(noSubprocess.detail ?? '', /no subprocess service/u)

  const failingFake = new RecordingSubprocess()
  failingFake.exitCode = 7
  failingFake.stderr = 'message not found or not sent by the app'
  const failing = createLarkCliInteractiveCardTransport({ subprocess: failingFake, chatAllowlist: [CHAT] })
  const commandFailed = await failing.updateCard({ messageId: 'om_card_chat', card, chatId: CHAT })
  assert.equal(commandFailed.updated, false)
  assert.equal(commandFailed.code, 'command-failed')
  assert.match(commandFailed.detail ?? '', /message not found or not sent by the app/u)

  const softFailingFake = new RecordingSubprocess()
  softFailingFake.patchOutput = JSON.stringify({
    ok: false,
    identity: 'bot',
    error: { type: 'authorization', subtype: 'missing_scope', message: 'no permission to update this card' },
  })
  const softFailing = createLarkCliInteractiveCardTransport({ subprocess: softFailingFake, chatAllowlist: [CHAT] })
  const softFailed = await softFailing.updateCard({ messageId: 'om_card_chat', card, chatId: CHAT })
  assert.equal(softFailed.updated, false)
  assert.equal(softFailed.code, 'command-failed')
  assert.match(softFailed.detail ?? '', /authorization\/missing_scope/u)
  assert.match(softFailed.detail ?? '', /no permission to update this card/u)

  const hangingFake = new RecordingSubprocess()
  hangingFake.hang = true
  const hanging = createLarkCliInteractiveCardTransport({ subprocess: hangingFake, chatAllowlist: [CHAT], timeoutMs: 25 })
  const timedOut = await hanging.updateCard({ messageId: 'om_card_chat', card, chatId: CHAT })
  assert.equal(timedOut.updated, false)
  assert.equal(timedOut.code, 'command-timeout')
  assert.match(timedOut.detail ?? '', /timed out after 25ms/u)
  assert.ok(hangingFake.terminations >= 1, 'a timed-out patch asks the subprocess to terminate')

  const missingFake = new RecordingSubprocess()
  const missingError = new Error('spawn lark-cli ENOENT') as NodeJS.ErrnoException
  missingError.code = 'ENOENT'
  missingFake.spawnError = missingError
  const missing = createLarkCliInteractiveCardTransport({ subprocess: missingFake, chatAllowlist: [CHAT] })
  const notFound = await missing.updateCard({ messageId: 'om_card_chat', card, chatId: CHAT })
  assert.equal(notFound.updated, false)
  assert.equal(notFound.code, 'command-not-found')
  assert.match(notFound.detail ?? '', /ENOENT/u)
})

test('larkCliMessageChatId reads only the requested message chat and fails closed on anything else', () => {
  assert.equal(
    larkCliMessageChatId(JSON.stringify({
      ok: true,
      identity: 'bot',
      data: { messages: [{ message_id: 'om_a', chat_id: CHAT, msg_type: 'interactive' }], total: 1 },
    }), 'om_a'),
    CHAT,
    'the real lark-cli mget envelope carries messages[].chat_id under data',
  )
  assert.equal(
    larkCliMessageChatId(JSON.stringify({ ok: true, data: { items: [{ message_id: 'om_a', chat_id: CHAT }] } }), 'om_a'),
    CHAT,
  )
  assert.equal(
    larkCliMessageChatId(JSON.stringify([{ message_id: 'om_a', chat_id: ` ${CHAT} ` }]), 'om_a'),
    CHAT,
    'a top-level array and surrounding whitespace are tolerated',
  )
  assert.equal(
    larkCliMessageChatId(JSON.stringify({ ok: true, data: { messages: [{ messageId: 'om_a', chatId: 'oc_camel' }] } }), 'om_a'),
    'oc_camel',
  )
  assert.equal(
    larkCliMessageChatId(JSON.stringify({ ok: true, result: { messages: [{ message_id: 'om_a', chat_id: CHAT }] } }), 'om_a'),
    CHAT,
  )
  assert.equal(
    larkCliMessageChatId(`log line before json\n${JSON.stringify({ ok: true, data: { messages: [{ message_id: 'om_a', chat_id: CHAT }] } })}\n`, 'om_a'),
    CHAT,
  )
  assert.equal(
    larkCliMessageChatId(JSON.stringify({ ok: true, data: { messages: [{ message_id: 'om_other', chat_id: OTHER_CHAT }] } }), 'om_a'),
    undefined,
    'another message never proves the requested target chat',
  )
  assert.equal(
    larkCliMessageChatId(JSON.stringify({ ok: true, data: { messages: [{ message_id: 'om_a' }] } }), 'om_a'),
    undefined,
    'a matching message without a chat_id proves nothing',
  )
  assert.equal(
    larkCliMessageChatId(JSON.stringify({ ok: true, data: { messages: [{ message_id: 'om_a', chat_id: '   ' }] } }), 'om_a'),
    undefined,
  )
  assert.equal(
    larkCliMessageChatId(JSON.stringify({ ok: true, data: { messages: [{ message_id: 'om_a', chat_id: CHAT }, { message_id: 'om_a', chat_id: OTHER_CHAT }] } }), 'om_a'),
    undefined,
    'conflicting chats for the same id fail closed',
  )
  assert.equal(
    larkCliMessageChatId(JSON.stringify({ ok: false, error: { message: 'denied' }, data: { messages: [{ message_id: 'om_a', chat_id: CHAT }] } }), 'om_a'),
    undefined,
    'an explicit ok:false envelope never yields a chat',
  )
  assert.equal(larkCliMessageChatId('', 'om_a'), undefined)
  assert.equal(larkCliMessageChatId('not json', 'om_a'), undefined)
  assert.equal(larkCliMessageChatId('{}', 'om_a'), undefined)
  assert.equal(larkCliMessageChatId(JSON.stringify({ ok: true, data: { messages: [{ message_id: 'om_a', chat_id: CHAT }] } }), '  '), undefined)
})

test('updateCard without chatId resolves the real target and refuses a chat outside the allowlist without patching', async () => {
  const fake = new RecordingSubprocess()
  fake.messageLookup = JSON.stringify({
    ok: true,
    identity: 'bot',
    data: { messages: [{ message_id: 'om_card_other', chat_id: OTHER_CHAT, msg_type: 'interactive' }], total: 1 },
  })
  fake.patchOutput = JSON.stringify({ ok: true, identity: 'bot', data: {} })
  const transport = createLarkCliInteractiveCardTransport({
    subprocess: fake,
    command: '/opt/lark-cli',
    profile: 'superagent',
    chatAllowlist: [CHAT],
    timeoutMs: 2_000,
    cwd: '/workspace/demo',
    env: { LARK_TEST_ENV: '1' },
  })
  const result = await transport.updateCard({ messageId: 'om_card_other', card: { schema: '2.0' } })
  assert.equal(result.updated, false)
  assert.equal(result.code, 'chat-not-allowed')
  assert.match(result.detail ?? '', /belongs to chat oc_other_chat/u)
  assert.match(result.detail ?? '', /not in notify\.larkCli\.chatAllowlist/u)
  assert.equal(fake.calls.length, 1, 'only the read-only lookup is spawned')
  const lookup = fake.calls[0]
  assert.equal(lookup.argv.includes('+messages-mget'), true)
  assert.equal(lookup.argv.includes('patch'), false, 'a non-allowlisted real target never spawns im messages patch')
  assert.equal(lookup.argv.includes('--yes'), false)
  assert.equal(lookup.argv[0], '/opt/lark-cli')
  assert.equal(flag(lookup.argv, '--profile'), 'superagent')
  assert.equal(flag(lookup.argv, '--as'), 'bot')
  assert.equal(flag(lookup.argv, '--message-ids'), 'om_card_other')
  assert.equal(flag(lookup.argv, '--format'), 'json')
  assert.equal(lookup.argv.includes('--no-reactions'), true)
  assert.equal(lookup.cwd, '/workspace/demo')
  assert.deepEqual(lookup.env, { LARK_TEST_ENV: '1' })
})

test('updateCard without chatId patches an allowlisted real target with the same command / profile / cwd / env', async () => {
  const fake = new RecordingSubprocess()
  fake.messageLookup = `log line before json\n${JSON.stringify({
    ok: true,
    identity: 'bot',
    data: { messages: [{ message_id: 'om_card_chat', chat_id: CHAT, msg_type: 'interactive' }], total: 1 },
  })}\n`
  fake.patchOutput = JSON.stringify({ ok: true, identity: 'bot', data: {} })
  const transport = createLarkCliInteractiveCardTransport({
    subprocess: fake,
    command: '/opt/lark-cli',
    profile: 'superagent',
    chatAllowlist: [CHAT],
    timeoutMs: 2_000,
    cwd: '/workspace/demo',
    env: { LARK_TEST_ENV: '1' },
  })
  const card: FeishuCardJson = { schema: '2.0', body: { elements: [{ tag: 'markdown', content: '✓ done' }] } }
  const result = await transport.updateCard({ messageId: ' om_card_chat ', card })
  assert.deepEqual(result, { updated: true })
  assert.equal(fake.calls.length, 2, 'the read-only chat lookup then the patch')
  const [lookup, patch] = fake.calls
  assert.equal(lookup.argv.includes('+messages-mget'), true)
  assert.equal(lookup.argv.includes('patch'), false)
  assert.equal(lookup.argv[0], '/opt/lark-cli')
  assert.equal(flag(lookup.argv, '--profile'), 'superagent')
  assert.equal(flag(lookup.argv, '--message-ids'), 'om_card_chat')
  assert.equal(lookup.cwd, '/workspace/demo')
  assert.deepEqual(lookup.env, { LARK_TEST_ENV: '1' })
  assert.deepEqual([...patch.argv], [
    '/opt/lark-cli',
    '--profile',
    'superagent',
    'im',
    'messages',
    'patch',
    '--as',
    'bot',
    '--message-id',
    'om_card_chat',
    '--data',
    '-',
  ])
  assert.equal(patch.cwd, '/workspace/demo')
  assert.deepEqual(patch.env, { LARK_TEST_ENV: '1' })
  assert.deepEqual(JSON.parse(stdinText(patch)), { content: JSON.stringify(card) })
})

test('updateCard without chatId refuses with chat-not-allowed and never patches when the target chat cannot be proven', async () => {
  const card: FeishuCardJson = { schema: '2.0' }
  const permissionError = new Error('spawn lark-cli ENOENT') as NodeJS.ErrnoException
  permissionError.code = 'ENOENT'
  const cases: {
    name: string
    configure: (fake: RecordingSubprocess) => void
    timeoutMs?: number
    detail?: RegExp
  }[] = [
    { name: 'empty lookup output', configure: fake => { fake.messageLookup = '' } },
    { name: 'unreadable lookup output', configure: fake => { fake.messageLookup = 'not json' } },
    {
      name: 'soft ok:false lookup envelope',
      configure: fake => { fake.messageLookup = JSON.stringify({ ok: false, error: { type: 'authorization', message: 'no permission to read this message' } }) },
    },
    {
      name: 'lookup returns no messages',
      configure: fake => { fake.messageLookup = JSON.stringify({ ok: true, identity: 'bot', data: { messages: [], total: 0 } }) },
    },
    {
      name: 'lookup message without a chat_id',
      configure: fake => { fake.messageLookup = JSON.stringify({ ok: true, data: { messages: [{ message_id: 'om_card_unknown' }] } }) },
    },
    {
      name: 'lookup names only another message',
      configure: fake => { fake.messageLookup = JSON.stringify({ ok: true, data: { messages: [{ message_id: 'om_someone_else', chat_id: CHAT }] } }) },
    },
    {
      name: 'lookup command failure',
      configure: fake => {
        fake.exitCode = 7
        fake.stderr = 'missing im:message:readonly scope'
      },
      detail: /missing im:message:readonly scope/u,
    },
    {
      name: 'lookup timeout',
      configure: fake => { fake.hang = true },
      timeoutMs: 25,
      detail: /timed out after 25ms/u,
    },
    {
      name: 'lookup spawn failure',
      configure: fake => { fake.spawnError = permissionError },
      detail: /ENOENT/u,
    },
  ]
  for (const item of cases) {
    const fake = new RecordingSubprocess()
    fake.patchOutput = JSON.stringify({ ok: true, identity: 'bot', data: {} })
    item.configure(fake)
    const transport = createLarkCliInteractiveCardTransport({
      subprocess: fake,
      chatAllowlist: [CHAT],
      ...(item.timeoutMs === undefined ? {} : { timeoutMs: item.timeoutMs }),
    })
    const result = await transport.updateCard({ messageId: 'om_card_unknown', card })
    assert.equal(result.updated, false, `${item.name}: never reports an update`)
    assert.equal(result.code, 'chat-not-allowed', `${item.name}: refuses as chat-not-allowed`)
    assert.equal(typeof result.detail === 'string' && result.detail !== '', true, `${item.name}: carries a readable detail`)
    assert.match(result.detail ?? '', /could not be proven/u, `${item.name}: says the chat could not be proven`)
    if (item.detail !== undefined) assert.match(result.detail ?? '', item.detail, `${item.name}: keeps the lookup failure detail`)
    assert.equal(fake.calls.length, 1, `${item.name}: only the single read-only lookup is spawned`)
    assert.equal(fake.calls.some(spec => spec.argv.includes('patch')), false, `${item.name}: no patch is ever spawned`)
  }
})

test('updateCard rejects an empty messageId or a non-object card without spawning lark-cli', async () => {
  const fake = new RecordingSubprocess()
  const transport = createLarkCliInteractiveCardTransport({ subprocess: fake, chatAllowlist: [CHAT] })
  const blankId = await transport.updateCard({ messageId: '   ', card: { schema: '2.0' } })
  assert.equal(blankId.updated, false)
  assert.equal(blankId.code, 'invalid-message')
  assert.match(blankId.detail ?? '', /messageId/u)
  const nullCard = await transport.updateCard({ messageId: 'om_card_chat', card: null as unknown as FeishuCardJson })
  assert.equal(nullCard.updated, false)
  assert.equal(nullCard.code, 'invalid-message')
  assert.match(nullCard.detail ?? '', /card payload object/u)
  const arrayCard = await transport.updateCard({ messageId: 'om_card_chat', card: [] as unknown as FeishuCardJson })
  assert.equal(arrayCard.updated, false)
  assert.equal(arrayCard.code, 'invalid-message')
  const blankChat = await transport.updateCard({ messageId: 'om_card_chat', card: { schema: '2.0' }, chatId: '  ' })
  assert.equal(blankChat.updated, false)
  assert.equal(blankChat.code, 'invalid-message')
  assert.equal(fake.calls.length, 0)
})

test('routing keeps post text on the post transport while card messages stay interactive', async () => {
  const fake = new RecordingSubprocess()
  const routing = createCardRoutingNotifyTransport(
    createLarkCliNotifyTransport({ subprocess: fake, chatAllowlist: [CHAT], timeoutMs: 2_000 }),
    createLarkCliInteractiveCardTransport({ subprocess: fake, chatAllowlist: [CHAT], timeoutMs: 2_000 }),
  )
  const rendered = renderNeedsHumanCard(event(), 'en', CHAT)
  assert.deepEqual(await routing.send({
    chatId: CHAT,
    text: '## [Superagent needs a human] demo\n\n**Body**\n- one',
    idempotencyKey: 'sa-routing-text',
  }), { delivered: true })
  assert.deepEqual(await routing.send({
    chatId: CHAT,
    text: 'fallback text',
    card: rendered.card,
    idempotencyKey: 'sa-routing-card',
  }), { delivered: true })
  assert.equal(fake.calls.length, 2)
  const textCall = fake.calls[0]
  assert.equal(flag(textCall.argv, '--msg-type'), 'post')
  assert.equal(flag(textCall.argv, '--content'), '-')
  assert.equal(textCall.argv.includes('--markdown'), false)
  assert.deepEqual(JSON.parse(stdinText(textCall)), {
    zh_cn: {
      title: '[Superagent needs a human] demo',
      content: [[{ tag: 'md', text: '**Body**\n- one' }]],
    },
  })
  const cardCall = fake.calls[1]
  assert.equal(flag(cardCall.argv, '--msg-type'), 'interactive')
  assert.equal(flag(cardCall.argv, '--content'), '-')
  assert.equal(cardCall.argv.includes('--markdown'), false)
  assert.deepEqual(JSON.parse(stdinText(cardCall)), rendered.card)
})
test('a plain text message still routes to the 05 transport and a card message routes to the interactive one', async () => {
  const textSeen: NotifyTransportMessage[] = []
  const cardSeen: NotifyTransportMessage[] = []
  const asTransport = (seen: NotifyTransportMessage[], name: string): NotifyTransport => ({
    name,
    async send(message): Promise<NotifyTransportResult> {
      seen.push(message)
      return { delivered: true }
    },
  })
  const routing = createCardRoutingNotifyTransport(
    asTransport(textSeen, 'text'),
    asTransport(cardSeen, 'card'),
  )
  const rendered = renderNeedsHumanCard(event(), 'en', CHAT)
  await routing.send({ chatId: CHAT, text: 'plain text' })
  await routing.send({ chatId: CHAT, text: 'fallback', card: rendered.card })
  assert.equal(textSeen.length, 1)
  assert.equal(textSeen[0].card, undefined)
  assert.equal(cardSeen.length, 1)
  assert.equal(cardSeen[0].card, rendered.card)
})


test('the interactive-card modules use only lark-cli / ctx.subprocess and never the habo-assistant gateway', async () => {
  for (const file of ['notification-card.ts', 'notification-card-callback.ts']) {
    const source = await readFile(new URL(`../../src/${file}`, import.meta.url), 'utf8')
    assert.doesNotMatch(source, /feishu_send_to_chat/u, `${file} never calls the gateway send tool`)
    assert.doesNotMatch(source, /feishuBot/u, `${file} never resolves the gateway feishuBot service`)
    assert.doesNotMatch(source, /habo-assistant/u, `${file} has no habo-assistant dependency`)
  }
  const indexSource = await readFile(new URL('../../src/index.ts', import.meta.url), 'utf8')
  assert.match(indexSource, /createLarkCliInteractiveCardTransport\(\{\s*subprocess: ctx\.get\('subprocess'\)/u,
    'the default card transport is built over ctx.subprocess')
})

/** The system-written authorization text the fixture event carries: feature plus two ready ticket titles. */
const AUTHORIZATION_COPY = authorizationDecisionText('zh', {
  feature: FEATURE,
  ready: [
    { id: 'demo/01-first', title: '修复登录超时' },
    { id: 'demo/02-second', title: '补齐回归测试' },
  ],
})

/** The system-written authorization request, as a card event carries it. */
function authorizationDecisionEvent(overrides: Partial<NotifyEvent> = {}): NotifyEvent {
  return {
    kind: 'run.needs-human',
    workspace: '/workspace/demo',
    feature: FEATURE,
    stateVersion: 'needs-human:hd-auth@v1',
    itemKey: 'decision:hd-auth',
    tickets: [],
    humanDecision: {
      id: 'hd-auth',
      version: 1,
      source: 'authorization',
      task: 'authorization',
      ...AUTHORIZATION_COPY,
    },
    ...overrides,
  }
}

test('the authorization card uses its real option labels and the short written body, never generic buttons', () => {
  const source = authorizationDecisionEvent()
  const written = source.humanDecision
  assert.ok(written)
  assert.equal(AUTHORIZATION_COPY.title, '「修复登录超时」需要运行，是否授权？')
  assert.equal(
    AUTHORIZATION_COPY.decide,
    '需求「demo」有 2 项就绪工作，需要你授权这一次运行：「修复登录超时」、「补齐回归测试」。现在授权吗？',
  )
  assert.equal(AUTHORIZATION_COPY.whyNow, '需求「demo」还没有运行授权，所以我不能开始。')
  assert.equal(AUTHORIZATION_COPY.recommendation, '我的建议：授权这一次运行，让列出的就绪工作开始。')
  assert.match(AUTHORIZATION_COPY.howToReply, /「按建议办」= 授权这一次运行，并开始列出的就绪工作/u)
  assert.match(AUTHORIZATION_COPY.howToReply, /「我有其他想法」= 暂不授权，等你在对话里说明想怎么调整/u)
  assert.match(AUTHORIZATION_COPY.howToReply, /「先放着」= 暂不运行，保持现状/u)
  assert.match(AUTHORIZATION_COPY.howToReply, /看详情/u)

  for (const language of ['zh', 'en'] as const) {
    const rendered = renderNeedsHumanCard(source, language, CHAT)
    assert.equal(headerTitle(rendered.card), '「修复登录超时」需要运行，是否授权？')
    assert.deepEqual(rendered.card.config, { update_multi: true, width_mode: 'default' })
    const body = markdownText(rendered.card)
    assert.equal(body, '当前需求还没有运行授权，所以我不能开始。',
      `${language}: no readable requirement name was supplied, so the shorter reason uses neutral wording instead of the feature slug`)
    assert.equal(body.includes(FEATURE), false, 'the generated authorization reason never exposes the feature directory name')
    assert.equal(body.includes('先改范围'), false, 'the old misleading "change the scope first" wording is gone')
    assert.equal(body.includes('看详情'), false, 'the old how-to-reply prose with the detail button is not on the card')

    assertOptionRow(rendered.card, language, 3)
    const buttonsList = buttons(rendered.card)
    const suffix = language === 'zh' ? '（推荐）' : ' (Recommended)'
    assert.deepEqual(buttonsList.map(button => button.text.content), [
      `授权这次运行${suffix}`, '暂不授权', '先放着',
    ], 'only the real authorization option labels are shown; no generic action or detail button remains')
    assert.equal(buttonsList[0].type, 'primary')
    assert.deepEqual(buttonsList.map(button => button.value.choice), ['act', 'decline', 'hold'])
    assert.equal(buttonsList.some(button => button.value.kind === HUMAN_DECISION_CARD_DETAIL_ACTION_KIND), false)
    for (const button of buttonsList) assert.notEqual(button.type, 'danger')

    // By product decision the authorization card names the feature and the
    // ready ticket titles; ticket ids, the synthetic task id, paths, Worker and
    // other internal names stay off it.
    const serialized = JSON.stringify(rendered.card)
    for (const technical of ['demo/01-first', 'demo/02-second', '01-first', '02-second', 'authorization', '.scratch/', '/Users/', 'workspace', 'worker', 'superagent_', 'feishu']) {
      assert.equal(serialized.includes(technical), false, `${language}: ${technical} stays off the card`)
    }
  }
})

test('the authorization card records one action with its request id, version and detail payload', () => {
  const source = authorizationDecisionEvent()
  const decision = source.humanDecision
  assert.ok(decision !== undefined)
  const rendered = renderNeedsHumanCard(source, 'zh', CHAT, THREAD)
  assert.equal(rendered.actions.length, 1)
  const [action] = rendered.actions
  assert.equal(action.itemKind, 'human-decision')
  assert.equal(action.itemKey, 'decision:hd-auth')
  assert.equal(action.itemLabel, '「修复登录超时」需要运行，是否授权？')
  assert.equal(action.title, '「修复登录超时」需要运行，是否授权？')
  assert.equal(action.stateVersion, 'needs-human:hd-auth@v1')
  assert.equal(action.detail?.requestId, 'hd-auth')
  assert.equal(action.detail?.version, 1)
  assert.equal(action.detail?.task, FEATURE, 'the recorded fallback names the feature, not a fake ticket')
  assert.deepEqual(action.choiceLabels, { act: '授权这次运行', decline: '暂不授权', hold: '先放着' },
    'the real authorization option labels are recorded under their existing callback roles')
  assert.deepEqual(action.options, AUTHORIZATION_COPY.options)
  assert.equal(action.recommendedOptionId, 'authorize')
  // The choice semantics are the card's only effect: a click tells the
  // controller what the person said and nothing authorizes by itself.
  assert.deepEqual(action.choiceSemantics, humanDecisionChoiceSemantics(decision, 'zh'))
  assert.match(action.choiceSemantics.hold, /不授权/u)
  assert.equal(action.actionId.includes('authorization'), false, 'the actionId stays opaque')
})
/** One open major repair request with the controller's written title + four lines. */
function repairEvent(overrides: Partial<NotifyEvent> = {}): NotifyEvent {
  return {
    kind: 'run.needs-human',
    workspace: '/workspace/demo',
    feature: FEATURE,
    displayTitle: '授权范围调整',
    stateVersion: 'needs-human:repair:rr-aaa@v1',
    itemKey: 'repair:rr-aaa',
    tickets: [],
    majorRepair: {
      id: 'rr-aaa',
      version: 1,
      task: '06',
      title: '这处改动要不要扩大授权范围',
      decide: '是否允许把这次修复改到授权边界之外的代码？',
      whyNow: '不扩大范围，这次修复重跑仍会被拒绝。',
      recommendation: '先扩大这一处授权范围，再由领域主责收尾。',
      howToReply: '回复 1 同意扩大 / 2 保持现状 / 3 先挂起',
      options: [
        { id: 'widen', label: '扩大授权范围', role: 'act' },
        { id: 'keep', label: '保持现状', role: 'decline' },
        { id: 'hold', label: '先挂起', role: 'hold' },
      ],
      recommendedOptionId: 'widen',
    },
    ...overrides,
  }
}

test('a major repair request reuses the unified card: question title, two-sentence body and its real option buttons', () => {
  const source = repairEvent({
    tickets: [ticket({ id: '06-major', lastExecutionSummary: 'worker-session: 9c1 failed in src/a.test.ts' })],
  })
  for (const language of ['zh', 'en'] as const) {
    const rendered = renderNeedsHumanCard(source, language, CHAT)
    assert.equal(headerTitle(rendered.card), '这处改动要不要扩大授权范围')
    assert.deepEqual(rendered.card.config, { update_multi: true, width_mode: 'default' })
    assert.equal(markdownText(rendered.card), language === 'zh'
      ? '「授权范围调整」需要你决定。不扩大范围，这次修复重跑仍会被拒绝。'
      : 'You need to decide about “授权范围调整”. 不扩大范围，这次修复重跑仍会被拒绝。')
    assertOptionRow(rendered.card, language, 3)
    const suffix = language === 'zh' ? '（推荐）' : ' (Recommended)'
    assert.deepEqual(buttons(rendered.card).map(button => button.text.content), [
      `扩大授权范围${suffix}`, '保持现状', '先挂起',
    ])
    assert.deepEqual(buttons(rendered.card).map(button => button.value.choice), ['act', 'decline', 'hold'])
    assert.deepEqual(buttons(rendered.card).map(button => button.type), ['primary', 'default', 'default'])
    assert.equal(rendered.actions.length, 1, 'one request per card')
    assert.equal(rendered.actions[0].itemKind, 'human-decision')
    assert.equal(rendered.actions[0].itemKey, 'repair:rr-aaa')
    assert.deepEqual(rendered.actions[0].choiceLabels, {
      act: '扩大授权范围', decline: '保持现状', hold: '先挂起',
    })
    assert.equal(rendered.actions[0].recommendedOptionId, 'widen')
    assert.equal(rendered.actions[0].detail?.requestId, 'rr-aaa')
    assert.equal(rendered.actions[0].detail?.version, 1)
    assert.equal(rendered.actions[0].detail?.task, 'demo/06', 'the detail view names the ticket once')
  }
})

test('a major repair request card never shows a feature, ticket, Worker, path, error or tool name', () => {
  const source = repairEvent({
    tickets: [ticket({
      id: '06-major',
      title: 'Authorization boundary',
      file: `.scratch/${FEATURE}/issues/06-major.md`,
      lastExecutionSummary: 'worker-session: 9c1 TypeError in src/a.test.ts',
    })],
  })
  for (const language of ['zh', 'en'] as const) {
    const serialized = JSON.stringify(renderNeedsHumanCard(source, language, CHAT).card)
    for (const technical of [
      '06-major',
      `"${FEATURE}"`,
      '.scratch/',
      '/Users/',
      'worker-session:',
      'needs-decision',
      'superagent_task',
      '9c1',
      'TypeError',
      'Authorization boundary',
    ]) {
      assert.equal(serialized.includes(technical), false, `${language}: ${technical} stays off the card`)
    }
    assert.ok(serialized.includes('这处改动要不要扩大授权范围'), 'the written title is the header')
  }
})

test('two major repair requests are never merged into one card', () => {
  const merged = renderNeedsHumanCardGroup(
    [repairEvent(), repairEvent({
      stateVersion: 'needs-human:repair:rr-bbb@v1',
      itemKey: 'repair:rr-bbb',
      majorRepair: { ...repairEvent().majorRepair!, id: 'rr-bbb', title: '另一件事' },
    })],
    'zh',
    CHAT,
  )
  assert.equal(merged, undefined, 'each request stays its own card / message')
})

test('the human detail view is a Card 2.0 with the same default width as the decision card', () => {
  const facts = {
    title: 'Choose the write scope',
    task: 'demo/03-decide',
    whyNow: 'The ticket stopped because the write scope is too narrow.',
    recommendation: 'Widen the write scope and rerun the ticket.',
    howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
  }
  const zh = renderHumanDecisionDetailCard(facts, 'zh')
  assert.equal(zh.schema, '2.0')
  assert.deepEqual(zh.config, { update_multi: true, width_mode: 'default' })
  assert.equal(headerTitle(zh), 'Choose the write scope · 详情')
  const body = (zh.body as { elements: Array<{ content?: string }> }).elements[0]?.content ?? ''
  assert.match(body, /^- \*\*票号：\*\* `demo\/03-decide`/mu)
  assert.equal(body.includes('## '), false, 'the card header owns the title; the body has no Markdown heading')
  assert.equal(hasMarkdownTable(body), false)
})

/* -------------------------------------------------------------------------- *
 * notification-readability/03: button-less display Card 2.0
 * -------------------------------------------------------------------------- */

function lifecycleEvent(
  phase: 'started' | 'completed' | 'stopped' | 'needs-decision' | 'findings',
  overrides: Partial<NotifyEvent> = {},
): NotifyEvent {
  const key = `run-lifecycle:test:${phase}`
  return {
    kind: 'run.lifecycle',
    workspace: '/workspace/demo',
    feature: FEATURE,
    stateVersion: key,
    itemKey: key,
    tickets: [],
    lifecycle: { phase },
    ...overrides,
  }
}

function deliveryEvent(overrides: Partial<NotifyEvent> = {}): NotifyEvent {
  return {
    kind: 'run.completed',
    workspace: '/workspace/demo',
    feature: FEATURE,
    stateVersion: 'completed:review-2',
    tickets: [],
    review: { verdict: 'pass', cycle: 2 },
    delivery: {
      title: '登录改造已完成',
      summary: '新的登录流程已经上线，旧入口仍然可用。',
    },
    ...overrides,
  }
}

function failureEvent(overrides: Partial<NotifyEvent> = {}): NotifyEvent {
  return {
    kind: 'run.orchestrator-failed',
    workspace: '/workspace/demo',
    feature: FEATURE,
    stateVersion: 'orchestrator-failed:model-error:2026-12-22T10:00:00.000Z',
    tickets: [],
    orchestratorFailure: {
      kind: 'model-error',
      message: 'the orchestrator stopped on a model error',
      at: '2026-12-22T10:00:00.000Z',
    },
    ...overrides,
  }
}

function technicalPanels(card: FeishuCardJson): Array<{
  tag: string
  expanded?: boolean
  header?: { title?: { content?: string } }
  elements?: Array<{ tag?: string; content?: string }>
}> {
  const body = card.body as { elements?: Array<Record<string, unknown>> } | undefined
  return (body?.elements ?? []).filter(element => element.tag === 'collapsible_panel') as never
}

/** A card is display-only when it has no button, no action row, no callback and no action value anywhere. */
function assertNoInteractivity(card: FeishuCardJson, label: string): void {
  const serialized = JSON.stringify(card)
  for (const forbidden of ['"tag":"button"', '"tag":"action"', '"behaviors"', 'actionId', 'superagent-needs-human', 'superagent-human-decision', '"value"']) {
    assert.equal(serialized.includes(forbidden), false, `${label}: ${forbidden} never appears on a display card`)
  }
}

test('only orchestrator failure and the three lifecycle interrupts are display-only card events; a completed delivery is never a card', () => {
  assert.equal(isDisplayOnlyCardEvent(deliveryEvent()), false, 'run.completed is sent as two-line text, not a display card')
  assert.equal(isDisplayOnlyCardEvent(failureEvent()), true)
  for (const phase of ['stopped', 'needs-decision', 'findings'] as const) {
    assert.equal(isDisplayOnlyCardEvent(lifecycleEvent(phase)), true, phase)
  }
  for (const phase of ['started', 'completed'] as const) {
    assert.equal(isDisplayOnlyCardEvent(lifecycleEvent(phase)), false, `${phase} stays pure progress`)
  }
  assert.equal(isDisplayOnlyCardEvent(event()), false, 'run.needs-human keeps its actionable card path')
  assert.throws(() => renderDisplayOnlyCard(deliveryEvent(), 'zh'), /not rendered as a display-only card/u)
  assert.throws(() => renderDisplayOnlyCard(deliveryEvent(), 'en'), /not rendered as a display-only card/u)
  assert.throws(() => renderDisplayCard(deliveryEvent(), 'zh'), /not rendered as a display-only card/u)
  assert.throws(() => renderDisplayOnlyCard(event(), 'en'), /not rendered as a display-only card/u)
  assert.throws(() => renderDisplayOnlyCard(lifecycleEvent('started'), 'en'), /not rendered as a display-only card/u)
  assert.throws(() => renderDisplayOnlyCard(lifecycleEvent('completed'), 'en'), /not rendered as a display-only card/u)
  assert.equal(displayCardHeaderTemplate(failureEvent()), 'red')
  assert.equal(displayCardHeaderTemplate(lifecycleEvent('stopped')), 'orange')
  assert.equal(displayCardHeaderTemplate(lifecycleEvent('needs-decision')), 'orange')
  assert.equal(displayCardHeaderTemplate(lifecycleEvent('findings')), 'orange')
})

test('a completed delivery has no display-card rendering in either language, so the old three-label delivery card cannot be emitted', () => {
  const source = deliveryEvent({ displayTitle: '不应覆盖交付标题' })
  for (const language of ['zh', 'en'] as const) {
    assert.throws(() => renderDisplayOnlyCard(source, language), /not rendered as a display-only card/u)
    assert.throws(() => renderDisplayCard(source, language), /not rendered as a display-only card/u)
  }
})

test('lifecycle interrupts are orange card 2.0 notices led by a readable what-happened sentence', () => {
  const cases = [
    {
      phase: 'stopped',
      lifecycle: { phase: 'stopped', stopReason: 'task-blocked', detail: 'Worker reported: TypeError in src/private/a.ts' },
      enTitle: '登录改造 has paused for now',
      zhTitle: '「登录改造」暂时停住了',
      enWhat: 'One piece of work needs a person to look at it first.',
      zhWhat: '其中一项工作需要人先看一下。',
    },
    {
      phase: 'needs-decision',
      lifecycle: { phase: 'needs-decision', stopReason: 'no-progressable-work', detail: 'waiting for a human choice on scope' },
      enTitle: '登录改造 needs your decision',
      zhTitle: '「登录改造」需要你决定',
      enWhat: 'This work is waiting on a decision from you; the Domain Lead is putting the context together.',
      zhWhat: '这次工作停在了需要你决定的地方，领域主责正在整理前因后果。',
    },
    {
      phase: 'findings',
      lifecycle: { phase: 'findings', cycle: 3, stopReason: 'verification-failed:tests', detail: 'Worker said 5 tests failed' },
      enTitle: '登录改造: the overall review still has issues to address',
      zhTitle: '「登录改造」整体评审还有问题待处理',
      enWhat: 'The overall review (cycle 3) found issues that still need to be addressed, so this work cannot be delivered yet.',
      zhWhat: '整体评审（第 3 轮）发现还有一些问题需要处理，所以这次工作还不能交付。',
    },
  ] as const
  for (const item of cases) {
    const source = lifecycleEvent(item.phase, {
      lifecycle: item.lifecycle as NotifyEvent['lifecycle'],
      displayTitle: '登录改造',
    })
    for (const language of ['zh', 'en'] as const) {
      const card = renderDisplayOnlyCard(source, language)
      const label = `${item.phase}/${language}`
      assert.equal(card.schema, '2.0', label)
      assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' }, label)
      assert.equal((card.header as { template: string }).template, 'orange', `${label}: reminder colour`)
      assert.equal(headerTitle(card), language === 'zh' ? item.zhTitle : item.enTitle, label)
      const body = markdownText(card)
      if (language === 'zh') {
        assert.match(body, /^\*\*发生了什么：\*\* /mu, `${label}: what happened comes first`)
        assert.ok(body.includes(item.zhWhat), `${label}: known reason as a normal sentence`)
        assert.match(body, /^\*\*接下来：\*\* /mu, label)
        assert.match(body, /^\*\*需要你操作吗：\*\* /mu, label)
      } else {
        assert.match(body, /^\*\*What happened:\*\* /mu, `${label}: what happened comes first`)
        assert.ok(body.includes(item.enWhat), `${label}: known reason as a normal sentence`)
        assert.match(body, /^\*\*Next:\*\* /mu, label)
        assert.match(body, /^\*\*Do you need to do anything:\*\* /mu, label)
      }
      // The main text is pure human copy; raw facts live only in the collapsed panel.
      for (const raw of ['demo', '登录改造', item.lifecycle.stopReason, 'task-blocked', 'no-progressable-work', 'verification-failed', 'Worker', 'TypeError', 'src/private/a.ts', 'tests failed', item.phase === 'findings' ? 'findings' : 'stopped']) {
        assert.equal(body.includes(raw), false, `${label}: ${raw} stays out of the card main text`)
      }
      const panels = technicalPanels(card)
      assert.equal(panels.length, 1, `${label}: one technical-details panel`)
      assert.equal(panels[0].expanded, false, `${label}: collapsed by default`)
      assert.equal(panels[0].header?.title?.content, language === 'zh' ? '技术详情' : 'Technical details')
      const panelText = (panels[0].elements ?? []).map(element => element.content ?? '').join('\n')
      assert.ok(panelText.includes('`demo`'), `${label}: the slug is kept only as technical detail`)
      assert.ok(panelText.includes(item.lifecycle.stopReason), `${label}: raw stop reason is only technical detail`)
      for (const raw of ['Worker reported: TypeError in src/private/a.ts', 'waiting for a human choice on scope', 'Worker said 5 tests failed']) {
        if (String(item.lifecycle.detail) === raw) assert.ok(panelText.includes(raw), `${label}: raw detail only in the panel`)
      }
      assertNoInteractivity(card, label)
    }
  }
})

test('an unknown stopReason or failure kind never echoes its raw token into the card main text', () => {
  const unknownStop = lifecycleEvent('stopped', {
    lifecycle: { phase: 'stopped', stopReason: 'future-unknown-reason', detail: 'Worker: some internal failure detail' },
  })
  for (const language of ['zh', 'en'] as const) {
    const card = renderDisplayOnlyCard(unknownStop, language)
    const body = markdownText(card)
    assert.equal(body.includes('future-unknown-reason'), false)
    assert.equal(body.includes('some internal failure detail'), false)
    assert.equal(body.includes('demo'), false)
    assert.ok(language === 'zh' ? body.includes('这次工作中途停下了，具体原因还在确认。') : body.includes('This work stopped partway through; the exact cause is still being checked.'))
    assert.equal(technicalPanels(card)[0]?.expanded, false)
    assert.ok((technicalPanels(card)[0]?.elements ?? []).map(element => element.content ?? '').join('\n').includes('future-unknown-reason'))
    assertNoInteractivity(card, `unknown-stop/${language}`)
  }

  const unknownKind = failureEvent({
    orchestratorFailure: { kind: 'some-new-internal-kind' as NotifyEvent['orchestratorFailure'] extends infer F ? F extends { kind: infer K } ? K : never : never, message: 'Worker english failure detail', at: '2026-12-22T10:00:00.000Z' },
  })
  for (const language of ['zh', 'en'] as const) {
    const card = renderDisplayOnlyCard(unknownKind, language)
    const body = markdownText(card)
    assert.equal(body.includes('some-new-internal-kind'), false)
    assert.equal(body.includes('Worker english failure detail'), false)
    assert.equal(body.includes('demo'), false)
    assert.ok(language === 'zh' ? body.includes('这次自动推进没有顺利完成，具体原因还在确认。') : body.includes('The automated work did not complete successfully; the exact cause is still being checked.'))
    const panel = technicalPanels(card)[0]
    assert.equal(panel?.expanded, false)
    assert.ok(JSON.stringify(panel).includes('some-new-internal-kind'))
    assert.ok(JSON.stringify(panel).includes('Worker english failure detail'))
    assertNoInteractivity(card, `unknown-failure/${language}`)
  }
})

test('every orchestrator failure kind is a red button-less card with a readable sentence and collapsed raw facts', () => {
  const kinds = ['launch-failed', 'run-start-failed', 'model-error', 'report-missing', 'contract-tag-missing']
  for (const kind of kinds) {
    for (const language of ['zh', 'en'] as const) {
      const message = `Worker english diagnostic for ${kind} in /Users/private/workspace`
      const card = renderDisplayOnlyCard(failureEvent({
        orchestratorFailure: { kind: kind as NotifyEvent['orchestratorFailure'] extends infer F ? F extends { kind: infer K } ? K : never : never, message, at: '2026-12-22T10:00:00.000Z' },
        displayTitle: '登录改造',
      }), language)
      const label = `${kind}/${language}`
      assert.equal(card.schema, '2.0', label)
      assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' }, label)
      assert.equal((card.header as { template: string }).template, 'red', `${label}: failure uses the alert colour`)
      assert.ok(language === 'zh' ? headerTitle(card).includes('「登录改造」这次没能自动推进') : headerTitle(card).includes('登录改造 could not proceed automatically'))
      const body = markdownText(card)
      if (language === 'zh') {
        assert.match(body, /^\*\*发生了什么：\*\* /mu, label)
        assert.match(body, /^\*\*接下来：\*\* /mu, label)
        assert.match(body, /^\*\*需要你操作吗：\*\* /mu, label)
      } else {
        assert.match(body, /^\*\*What happened:\*\* /mu, label)
        assert.match(body, /^\*\*Next:\*\* /mu, label)
        assert.match(body, /^\*\*Do you need to do anything:\*\* /mu, label)
      }
      for (const raw of [kind, message, 'Worker', 'demo', '登录改造', '/Users/']) {
        assert.equal(body.includes(raw), false, `${label}: ${raw} stays out of the main text`)
      }
      const panel = technicalPanels(card)[0]
      assert.equal(panel?.expanded, false, `${label}: technical details are collapsed by default`)
      const panelText = JSON.stringify(panel)
      assert.ok(panelText.includes(kind), `${label}: raw failure kind is technical detail only`)
      assert.ok(panelText.includes(message), `${label}: Worker detail is technical detail only`)
      assert.ok(panelText.includes('demo'), `${label}: the slug is technical detail only`)
      assertNoInteractivity(card, label)
    }
  }
})

test('alert cards stay pure JSON with no action buttons or records', () => {
  const cards = [
    renderDisplayOnlyCard(lifecycleEvent('stopped', { lifecycle: { phase: 'stopped', stopReason: 'task-blocked' } }), 'en'),
    renderDisplayOnlyCard(lifecycleEvent('needs-decision'), 'zh'),
    renderDisplayOnlyCard(lifecycleEvent('findings', { lifecycle: { phase: 'findings', cycle: 2 } }), 'en'),
    renderDisplayOnlyCard(failureEvent(), 'zh'),
  ]
  for (const card of cards) {
    assert.equal(card.schema, '2.0')
    assertNoInteractivity(card, headerTitle(card))
    assert.equal(elements(card).some(element => element.tag === 'column_set'), false, 'no button column layout')
    assert.equal(hasMarkdownTable(markdownText(card)), false, 'no Markdown table in the card body')
  }
})
