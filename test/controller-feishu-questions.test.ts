import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions'
import {
  CONTROLLER_FEISHU_QUESTION_ACTION_KIND,
  CONTROLLER_FEISHU_QUESTION_FORM_FIELD_PREFIX,
  CONTROLLER_FEISHU_QUESTION_SUBMIT_NAME_PREFIX,
  composeCardCallbackHandlers,
  controllerFeishuQuestionActionId,
  controllerFeishuQuestionFallbackText,
  controllerFeishuQuestionFormFieldName,
  controllerFeishuQuestionIdempotencyKey,
  controllerFeishuQuestionIntentRole,
  controllerFeishuQuestionSubmitName,
  controllerFeishuQuestionUnsupportedReason,
  createControllerFeishuQuestionBridge,
  domainLeadFeishuQuestionFallbackText,
  isDomainLeadDecisionQuestion,
  isSupportedControllerFeishuQuestion,
  parseControllerFeishuQuestionCallback,
  renderControllerFeishuQuestionCard,
  renderSettledDomainLeadFeishuQuestionCard,
} from '../src/controller-feishu-questions.js'
import type {
  ControllerFeishuQuestionCallbackOutcome,
  ControllerFeishuQuestionCardMessage,
  ControllerFeishuQuestionsDeps,
  ControllerFeishuQuestionBridge,
} from '../src/controller-feishu-questions.js'
import type {
  NeedsHumanCardCallbackHandler,
  NeedsHumanCardCallbackOutcome,
} from '../src/notification-card-callback.js'

const SESSION = 'controller-session-1'
const OTHER_SESSION = 'another-session'
const CHAT = 'oc_bound_controller_p2p'
const OTHER_CHAT = 'oc_other_chat'
const PROFILE = 'free-bot'
const NOW = '2026-12-30T00:00:00.000Z'

const BINDING = {
  kind: 'p2p' as const,
  conversation: { chatId: CHAT },
  profile: PROFILE,
  botOpenId: 'ou_dedicated_bot',
  source: 'manual' as const,
  boundAt: NOW,
}

type Question = {
  id: string
  question: string
  header?: string
  detail?: string
  options?: { label: string; description?: string }[]
  multiSelect?: boolean
  intent?: unknown
}

function question(overrides: Partial<Question> = {}): Question {
  return {
    id: 'q-choice',
    question: 'Which release channel should I use?',
    options: [{ label: 'Stable' }, { label: 'Canary' }],
    ...overrides,
  } as Question
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    questions: [question()],
    agent: { session: { id: SESSION } },
    ...overrides,
  }
}

function nextSpy(result: AskUserQuestionAnswer = { answers: [] }) {
  let calls = 0
  const next = async () => {
    calls += 1
    return result
  }
  return { next, calls: () => calls }
}

function tick(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

/** A function reporting whether a promise has settled (resolved or rejected). */
function track(promise: Promise<unknown>): () => boolean {
  let done = false
  void promise.then(() => { done = true }, () => { done = true })
  return () => done
}

interface Harness {
  bridge: ControllerFeishuQuestionBridge
  sent: ControllerFeishuQuestionCardMessage[]
  next: ReturnType<typeof nextSpy>['next']
  nextCalls: () => number
  deps: ControllerFeishuQuestionsDeps
}

function harness(overrides: Partial<ControllerFeishuQuestionsDeps> = {}): Harness {
  const sent: ControllerFeishuQuestionCardMessage[] = []
  const nextState = nextSpy()
  const deps: ControllerFeishuQuestionsDeps = {
    isFeishuTurn: sessionId => sessionId === SESSION,
    controllerSessionId: () => SESSION,
    binding: () => BINDING,
    isCardConsumerReady: () => true,
    sendCard: async (message) => {
      sent.push(message)
      return { delivered: true }
    },
    language: 'en',
    warn: () => undefined,
    ...overrides,
  }
  return {
    bridge: createControllerFeishuQuestionBridge(deps),
    sent,
    next: nextState.next,
    nextCalls: nextState.calls,
    deps,
  }
}

interface CardButton {
  tag: string
  text: { tag: string; content: string }
  type: string
  width: string
  behaviors: Array<{
    type: string
    value: { kind: string; actionId: string; questionId: string; label: string }
  }>
  /** `behaviors[0].value`, the shape Feishu delivers as `action_value`. */
  value: { kind: string; actionId: string; questionId: string; label: string }
}

/**
 * Every option button of a rendered Card 2.0 card, in body element order.
 * Single-select option buttons live inside the one responsive `flow`
 * `column_set`, so the helper flattens those columns.
 */
function cardButtons(card: Record<string, unknown>): CardButton[] {
  const body = card.body as { elements?: Record<string, unknown>[] } | undefined
  const elements = (body?.elements ?? []) as Record<string, unknown>[]
  return elements
    .flatMap(element => {
      if (element.tag === 'button') return [element]
      if (element.tag !== 'column_set') return []
      return ((element.columns ?? []) as { elements?: Record<string, unknown>[] }[])
        .flatMap(column => column.elements ?? [])
        .filter(child => child.tag === 'button')
    })
    .map(element => {
      const button = element as unknown as Omit<CardButton, 'value'>
      return { ...button, value: button.behaviors[0]!.value }
    })
}

/** The Card 2.0 body elements of one rendered card. */
function bodyElements(card: Record<string, unknown>): Record<string, unknown>[] {
  const body = card.body as { elements?: Record<string, unknown>[] } | undefined
  return body?.elements ?? []
}

/** The one responsive flow option row of a card (active or settled). */
function optionFlowRow(card: Record<string, unknown>): {
  tag: string
  flex_mode: string
  columns: { tag: string; width: string; elements: Record<string, unknown>[] }[]
} {
  const rows = bodyElements(card).filter(element => element.tag === 'column_set')
  assert.equal(rows.length, 1, 'exactly one responsive option row')
  return rows[0] as never
}

function clickEvent(button: { value: unknown }, overrides: Record<string, unknown> = {}) {
  return {
    type: 'card.action.trigger',
    event_id: 'evt-question-1',
    operator_id: 'ou_bound_owner',
    chat_id: CHAT,
    message_id: 'om_question_card',
    action_tag: 'button',
    action_value: JSON.stringify(button.value),
    ...overrides,
  }
}

/** Start handleRequest, wait for its sent card, and return everything. */
async function startQuestion(h: Harness, req: ReturnType<typeof request> = request()) {
  const answer = h.bridge.handleRequest(req as never, h.next as never)
  await tick()
  const send = h.sent.at(-1)
  assert.ok(send, 'a question card was sent')
  return { answer, send, buttons: cardButtons(send.card) }
}

/* -------------------------------------------------------------------------- */
/* Support check and pure rendering                                           */
/* -------------------------------------------------------------------------- */

test('the support check accepts the full question shapes and rejects malformed ones', () => {
  const supported: Array<[string, Question[]]> = [
    ['a single-select question', [question() as never]],
    ['a multi-select question', [question({ multiSelect: true }) as never]],
    ['an optionless free-text question', [question({ options: undefined }) as never]],
    ['an empty-options free-text question', [question({ options: [] }) as never]],
    ['an ordered batch of questions', [question() as never, question({ id: 'q-2' }) as never]],
    ['a plan-review intent', [question({
      detail: '# Plan', intent: { kind: 'plan-review', approve: 'Stable' },
    }) as never]],
    ['an approval intent', [question({
      detail: 'Scope',
      options: [{ label: 'Allow' }, { label: 'Deny' }],
      intent: { kind: 'approval', approve: 'Allow', reject: 'Deny' },
    }) as never]],
  ]
  for (const [label, questions] of supported) {
    assert.equal(controllerFeishuQuestionUnsupportedReason(questions as never), undefined, label)
    assert.equal(isSupportedControllerFeishuQuestion(questions as never), true, label)
  }

  assert.equal(controllerFeishuQuestionUnsupportedReason([]), 'no-questions')
  assert.equal(controllerFeishuQuestionUnsupportedReason(undefined), 'no-questions')
  assert.equal(controllerFeishuQuestionUnsupportedReason([question({ id: '  ' }) as never]), 'invalid-question')
  assert.equal(controllerFeishuQuestionUnsupportedReason([question({ question: '' }) as never]), 'invalid-question')
  assert.equal(
    controllerFeishuQuestionUnsupportedReason([question() as never, question() as never]),
    'duplicate-question-id',
  )
  assert.equal(
    controllerFeishuQuestionUnsupportedReason([question({ options: 'Stable' as never }) as never]),
    'invalid-options',
  )
  assert.equal(
    controllerFeishuQuestionUnsupportedReason([question({ options: [{ label: 'Same' }, { label: 'Same' }] }) as never]),
    'duplicate-option-labels',
  )
  assert.equal(
    controllerFeishuQuestionUnsupportedReason([question({ options: [{ label: '  ' }] }) as never]),
    'invalid-option-label',
  )
  assert.equal(
    controllerFeishuQuestionUnsupportedReason([question({
      intent: { kind: 'plan-review', approve: 'Not an option' },
    }) as never]),
    'invalid-intent',
  )
  assert.equal(
    controllerFeishuQuestionUnsupportedReason([question({
      multiSelect: true, intent: { kind: 'plan-review', approve: 'Stable' },
    }) as never]),
    'intent-unsupported',
  )
  assert.equal(
    controllerFeishuQuestionUnsupportedReason([question({
      intent: { kind: 'approval', approve: 'Stable' },
    }) as never]),
    'invalid-intent',
  )
  assert.equal(
    controllerFeishuQuestionUnsupportedReason([question({
      intent: { kind: 'something-else', approve: 'Stable' },
    }) as never]),
    'intent-unsupported',
  )
})

test('a rendered question card is the unified decision card: question title, two-sentence body and one responsive option row', () => {
  const actionId = controllerFeishuQuestionActionId()
  assert.match(actionId, /^cq_[0-9a-f]{32}$/u)
  const rendered = renderControllerFeishuQuestionCard({
    question: {
      id: 'q-choice',
      question: 'Which release channel?',
      header: 'Release channel',
      detail: 'The current env supports both.',
      options: [
        { label: 'Stable', description: 'Already shipped.' },
        { label: 'Canary' },
      ],
    },
    actionId,
    language: 'en',
  })
  const card = rendered.card
  assert.equal(card.schema, '2.0', 'a single-select question is a Card 2.0 card')
  assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' })
  assert.equal(card.elements, undefined, 'Card 2.0 elements live in body.elements')
  const body = card.body as { elements: Record<string, unknown>[] }
  const elements = body.elements
  assert.equal((card.header as { title: { content: string } }).title.content, 'Which release channel?',
    'the visible title is the question itself, not the old header title')
  const texts = elements.filter(element => element.tag === 'markdown').map(element => String(element.content))
  assert.equal(texts.includes('Which release channel?'), false, 'the question is not repeated in the body')
  assert.equal(texts[0], 'You need to decide about “Release channel”. The current env supports both.',
    'first sentence names the human header context, second is the question detail')
  assert.equal((texts[0]!.match(/[.!?。！？]/gu) ?? []).length, 2, 'at most two sentences of main text')
  assert.equal(texts.includes('**Stable** — Already shipped.'), true, 'real option descriptions stay supporting copy')
  const buttons = cardButtons(card)
  assert.deepEqual(buttons.map(button => button.text.content), ['Stable', 'Canary'])
  // main body / option descriptions / one responsive flow row / hint last.
  assert.deepEqual(elements.map(element => element.tag), ['markdown', 'markdown', 'column_set', 'markdown'])
  const row = elements[2] as {
    flex_mode: string
    columns: { width: string; elements: Record<string, unknown>[] }[]
  }
  assert.equal(row.flex_mode, 'flow', 'the option row flows and wraps at the available width')
  assert.deepEqual(row.columns.map(column => column.width), ['auto', 'auto'])
  assert.equal(row.columns.every(column => column.elements.length === 1), true, 'one direct button per column')
  assert.equal(
    (elements.at(-1) as { content: string }).content,
    'Click one option to answer. This card accepts a single answer.',
  )
  for (const button of buttons) {
    assert.equal(button.value.kind, CONTROLLER_FEISHU_QUESTION_ACTION_KIND)
    assert.equal(button.value.actionId, actionId)
    assert.equal(button.value.questionId, 'q-choice')
    assert.equal(button.value.label, button.text.content)
    assert.equal(button.width, 'default', 'natural button width so the flow row can wrap')
    assert.equal(button.type, 'default', 'no source-specific primary or danger button')
    assert.equal(button.behaviors[0]!.type, 'callback')
    assert.deepEqual(button.behaviors[0]!.value, button.value)
  }
  assert.deepEqual(rendered.buttons.map(button => button.label), ['Stable', 'Canary'])
  assert.deepEqual(rendered.buttons.map(button => button.role), ['option', 'option'])
  assert.equal(JSON.stringify(card).includes('superagent-needs-human'), false)
})
test('internal decision markers are removed from every visible surface and the notification text while routing still recognizes the raw header', () => {
  const marked = question({
    header: '[DL-DECISION] 登录改造',
    question: '[DL-DECISION] 要定稿吗？',
    detail: '【定稿确认】定稿后才会开始执行。',
    options: [{ label: '定稿（推荐）', description: '定稿后进入待办。' }, { label: '先放着' }],
  })
  assert.equal(isDomainLeadDecisionQuestion(marked as never), true, 'routing still reads the raw marked header')
  for (const [header, name] of [
    ['[dl-decision] 登录改造', '登录改造'],
    ['【需要用户拍板】登录改造', '登录改造'],
    ['[需要你拍板] 登录改造', '登录改造'],
    ['【定稿确认】登录改造', '登录改造'],
    ['[Decision needed] Login revamp', 'Login revamp'],
  ]) {
    assert.equal(isDomainLeadDecisionQuestion(question({ header }) as never), true, header)
    const card = renderControllerFeishuQuestionCard({
      question: question({
        header,
        question: '要定稿吗？',
        detail: '定稿后才会开始执行。',
        options: [{ label: '定稿（推荐）' }, { label: '先放着' }],
      }) as never,
      actionId: 'cq_marker_variant',
      language: 'zh',
      source: 'domain-lead',
    }).card
    assert.equal((card.header as { title: { content: string } }).title.content, '要定稿吗？', header)
    assert.equal(markdownTexts(card)[1], `「${name}」需要你决定。定稿后才会开始执行。`, header)
    assert.equal(/\[DL-DECISION\]|【需要用户拍板】|\[需要你拍板\]|【定稿确认】|\[Decision needed\]/iu.test(JSON.stringify(card)), false, header)
  }

  const rendered = renderControllerFeishuQuestionCard({
    question: marked as never,
    actionId: 'cq_marker',
    language: 'zh',
    source: 'domain-lead',
  })
  const card = rendered.card
  assert.equal((card.header as { title: { content: string } }).title.content, '要定稿吗？',
    'the title is the question without the internal marker')
  assert.equal(markdownTexts(card)[0], '**来自：领域主责（DL）**')
  assert.equal(markdownTexts(card)[1], '「登录改造」需要你决定。定稿后才会开始执行。',
    'markers are gone from the human name and the detail-derived body too')
  assert.equal(markdownTexts(card).some(text => text.includes('定稿确认')), false)
  assert.deepEqual(rendered.buttons.map(button => button.text), ['定稿（推荐）', '先放着'],
    'the recommendation is conveyed by the real option label itself')
  assert.deepEqual(rendered.buttons.map(button => button.value.label), ['定稿（推荐）', '先放着'],
    'the callback keeps the raw option labels')
  const visible = JSON.stringify(card)
  assert.equal(/\[DL-DECISION\]|【定稿确认】|【需要用户拍板】/iu.test(visible), false,
    'no internal marker appears in title, body, options, buttons or descriptions')
  assert.equal(cardButtons(card).every(button => button.type === 'default' && button.width === 'default'), true,
    'real options only: no source-specific full-width or danger button')
  assert.equal(rendered.buttons.every(button => button.role === 'option'), true,
  'real options only: no generic extra button and no source-specific full-width or danger button')
  for (const genericLabel of ['看详情', '我有其他想法', '按建议办']) {
    assert.equal(visible.includes(genericLabel), false, `no generic button ${genericLabel}`)
  }
  assert.equal(visible.includes('superagent-needs-human'), false)

  const fallback = domainLeadFeishuQuestionFallbackText(marked as never, 'zh')
  assert.equal(fallback, '领域主责（DL）有一个决定需要你拍板。\n要定稿吗？')
  assert.equal(/DL-DECISION|定稿确认/u.test(fallback), false)
  const controllerFallback = controllerFeishuQuestionFallbackText(marked as never, 'zh')
  assert.equal(/DL-DECISION|定稿确认/u.test(controllerFallback), false)
  assert.match(controllerFallback, /要定稿吗？$/u)
})

test('the main body has at most two sentences: a usable human name first, the question detail as reason second, and never a slug, ticket id or log', () => {
  const render = (overrides: Partial<Question>, language: 'en' | 'zh' = 'en') => renderControllerFeishuQuestionCard({
    question: question(overrides) as never,
    actionId: 'cq_body',
    language,
  })
  const mainTexts = (overrides: Partial<Question>, language: 'en' | 'zh' = 'en') => markdownTexts(render(overrides, language).card)

  // Usable human header + short detail: exactly two sentences.
  assert.deepEqual(mainTexts({
    header: 'Release channel', question: 'Which release channel should I use?', detail: 'The current env supports both.',
  }), ['You need to decide about “Release channel”. The current env supports both.',
    'Click one option to answer. This card accepts a single answer.'])
  // A usable name without detail stays one shorter sentence.
  assert.equal(mainTexts({ header: '[DL-DECISION] Login revamp', question: 'Finalise the plan?', detail: undefined })[0],
    'You need to decide about “Login revamp”.')
  // Short detail without a usable name stays one shorter sentence: no invented name.
  assert.equal(mainTexts({ header: undefined, question: 'Which release channel?', detail: 'The current env supports both.' })[0],
    'The current env supports both.')
  assert.deepEqual(mainTexts({ header: undefined, question: 'Which release channel?', detail: undefined }),
    ['Click one option to answer. This card accepts a single answer.'], 'no usable name or detail: no main text at all')
  // The detail alone is used verbatim when it is already one short sentence.
  assert.equal(mainTexts({ header: 'Release channel', question: 'Which?', detail: 'Stable is already in production.' })[0],
    'You need to decide about “Release channel”. Stable is already in production.')

  // Non-human contexts are never forced into the first sentence.
  for (const header of [
    'notification-experience',
    'notification_experience',
    'notification-experience/12',
    '12',
    '12-domain-lead-question-card',
    'src/controller-feishu-questions.ts',
    'data/logs/run.log',
    'ERROR run failed at 2027-01-02T16:00:00Z',
    'demo',
    'x'.repeat(81),
  ]) {
    const texts = mainTexts({ header, question: 'Which release channel?', detail: 'Tickets are ready.' })
    assert.equal(texts[0], 'Tickets are ready.', `${header}: no non-human context is used as a name`)
    assert.equal(texts[0]!.includes('需要你决定'), false, header)
    assert.equal(texts[0]!.includes('You need to decide'), false, header)
    const cardJson = JSON.stringify(render({ header, question: 'Which release channel?', detail: 'Tickets are ready.' }))
    assert.equal(cardJson.includes(header), false, `${header}: the non-human context never leaks onto the card`)
  }

  // A marker-only header is no name either.
  assert.equal(mainTexts({ header: '[DL-DECISION]', question: 'Which?', detail: 'Tickets are ready.' })[0], 'Tickets are ready.')
  // Chinese wording mirrors the written decision card.
  assert.equal(mainTexts({ header: '[DL-DECISION] 登录改造', question: '要定稿吗？', detail: '定稿后才会开始执行。' }, 'zh')[0],
    '「登录改造」需要你决定。定稿后才会开始执行。')
  assert.equal(mainTexts({ header: undefined, question: '要定稿吗？', detail: '定稿后才会开始执行。' }, 'zh')[0],
    '定稿后才会开始执行。')
})

test('a long, multi-sentence or Markdown detail stays complete in collapsed secondary details and never stretches the main body', () => {
  const longReason = 'The release pipeline has been paused for two days while the access request is reviewed, so the team cannot ship the fix to customers until you decide whether the emergency exception should be granted today and who will own it.'
  const long = renderControllerFeishuQuestionCard({
    question: question({
      header: '[DL-DECISION] Checkout hotfix',
      question: 'Should we grant the emergency exception?',
      detail: longReason,
    }) as never,
    actionId: 'cq_long',
    language: 'en',
    source: 'domain-lead',
  }).card
  const texts = markdownTexts(long)
  assert.equal(texts[1], 'You need to decide about “Checkout hotfix”.',
    'the main body keeps only the human-name sentence; the long reason is not poured into it')
  assert.equal(texts.some(text => text.includes(longReason)), false)
  const panels = bodyElements(long).filter(element => element.tag === 'collapsible_panel')
  assert.equal(panels.length, 1)
  assert.equal(panels[0]!.expanded, false, 'secondary details are collapsed by default')
  assert.deepEqual(panels[0]!.elements, [{ tag: 'markdown', content: longReason }],
    'the complete original detail stays available unchanged (after marker removal)')
  assert.ok(bodyElements(long).findIndex(element => element.tag === 'collapsible_panel')
    < bodyElements(long).findIndex(element => element.tag === 'column_set'), 'details sit before the options')
  assert.equal(cardButtons(long).every(button => button.text.content === button.value.label), true)

  // Multi-sentence and Markdown-block details are long too.
  for (const detail of [
    'First reason sentence. Second reason sentence.',
    '# Plan\n- step one\n- step two',
    '```\nraw log block\n```',
    '- one item',
  ]) {
    const card = renderControllerFeishuQuestionCard({
      question: question({ header: 'Release channel', question: 'Which?', detail }) as never,
      actionId: 'cq_long_kind',
      language: 'en',
    }).card
    assert.equal(markdownTexts(card)[0], 'You need to decide about “Release channel”.', detail)
    const panel = bodyElements(card).find(element => element.tag === 'collapsible_panel')
    assert.ok(panel, `secondary details exist for: ${detail}`)
    assert.equal(panel.expanded, false)
    assert.deepEqual(panel.elements, [{ tag: 'markdown', content: detail }])
    assert.equal(markdownTexts(card).some(text => text.includes(detail)), false)
  }

  // A short detail is part of the main body and has no secondary panel.
  const short = renderControllerFeishuQuestionCard({
    question: question({ header: 'Release channel', question: 'Which?', detail: 'Tickets are ready.' }) as never,
    actionId: 'cq_short',
    language: 'en',
  }).card
  assert.equal(bodyElements(short).some(element => element.tag === 'collapsible_panel'), false)
  assert.equal(markdownTexts(short)[0], 'You need to decide about “Release channel”. Tickets are ready.')
})

test('approval intents use the localized question and detail, prefer the human subject name, and still keep raw option callbacks', () => {
  const approvalQuestion = (languageName: string) => question({
    id: 'approval-localized',
    header: '[DL-DECISION] Ignored heading',
    question: 'Allow this access?',
    detail: 'Read /tmp/x.',
    options: [{ label: 'Allow once' }, { label: 'Deny once' }],
    intent: {
      kind: 'approval',
      approve: 'Allow once',
      reject: 'Deny once',
      subject: { name: languageName },
      display: {
        question: { en: 'Allow reading /tmp/x?', zh: '允许读取 /tmp/x 吗？' },
        detail: { en: 'The tool needs read access.', zh: '工具需要读取权限。' },
        approve: { en: 'Allow once', zh: '允许一次' },
      },
    },
  })
  const zh = renderControllerFeishuQuestionCard({
    question: approvalQuestion('登录改造') as never, actionId: 'cq_approval_zh', language: 'zh', source: 'domain-lead',
  })
  assert.equal((zh.card.header as { title: { content: string } }).title.content, '允许读取 /tmp/x 吗？')
  assert.equal(markdownTexts(zh.card)[1], '「登录改造」需要你决定。工具需要读取权限。',
    'the subject name wins over the raw header and the localized detail is the reason')
  assert.equal(markdownTexts(zh.card).some(text => text.includes('Ignored heading') || text.includes('DL-DECISION')), false)
  assert.deepEqual(zh.buttons.map(button => button.value.label), ['Allow once', 'Deny once'],
    'the callback keeps the raw protocol labels even under localization')
  assert.deepEqual(zh.buttons.map(button => button.role), ['approve', 'reject'])
  assert.deepEqual(zh.buttons.map(button => button.text), ['允许一次', '拒绝'],
    'existing role-aware visible labels stay; only the layout is unified')
  assert.equal(cardButtons(zh.card).every(button => button.type === 'default' && button.width === 'default'), true)

  const en = renderControllerFeishuQuestionCard({
    question: approvalQuestion('Login revamp') as never, actionId: 'cq_approval_en', language: 'en', source: 'domain-lead',
  })
  assert.equal((en.card.header as { title: { content: string } }).title.content, 'Allow reading /tmp/x?')
  assert.equal(markdownTexts(en.card)[1], 'You need to decide about “Login revamp”. The tool needs read access.')
  assert.deepEqual(en.buttons.map(button => button.value.label), ['Allow once', 'Deny once'])
  assert.deepEqual(en.buttons.map(button => button.role), ['approve', 'reject'])
  assert.deepEqual(en.buttons.map(button => button.text), ['Allow once', 'Reject'])
  assert.equal(cardButtons(en.card).every(button => button.type === 'default' && button.width === 'default'), true)
  assert.equal(JSON.stringify(en.card).includes('danger'), false)
})

test('the actionId idempotency key is stable, short enough and distinct per action', () => {
  const a = controllerFeishuQuestionIdempotencyKey('cq_a')
  assert.equal(a, controllerFeishuQuestionIdempotencyKey('cq_a'))
  assert.notEqual(a, controllerFeishuQuestionIdempotencyKey('cq_b'))
  assert.ok(a.length <= 50)
})

test('callback parsing recognizes this action kind and delegates every other shape', () => {
  const actionId = controllerFeishuQuestionActionId()
  const button = { value: { kind: CONTROLLER_FEISHU_QUESTION_ACTION_KIND, actionId, questionId: 'q-choice', label: 'Stable' } }

  const parsed = parseControllerFeishuQuestionCallback(clickEvent(button))
  assert.equal(parsed.kind, 'match')
  if (parsed.kind === 'match') {
    assert.equal(parsed.event.actionId, actionId)
    assert.equal(parsed.event.questionId, 'q-choice')
    assert.equal(parsed.event.label, 'Stable')
    assert.equal(parsed.event.chatId, CHAT)
    assert.equal(parsed.event.eventId, 'evt-question-1')
    assert.equal(parsed.event.operatorId, 'ou_bound_owner')
  }

  // An object action_value (already parsed) is accepted too.
  const objectValue = parseControllerFeishuQuestionCallback({
    ...clickEvent(button),
    action_value: button.value,
  })
  assert.equal(objectValue.kind, 'match')

  // A needs-human callback is not ours: it must be offered to the next handler.
  assert.equal(parseControllerFeishuQuestionCallback({
    type: 'card.action.trigger',
    event_id: 'evt-needs',
    operator_id: 'ou_owner',
    chat_id: CHAT,
    explanation: '',
    action_tag: 'button',
    action_value: JSON.stringify({ kind: 'superagent-needs-human', actionId: 'nh_x', choice: 'act' }),
  }).kind, 'other')

  // Unrelated event types and payloads are not ours either.
  assert.equal(parseControllerFeishuQuestionCallback({ type: 'im.message.receive_v1' }).kind, 'other')
  assert.equal(parseControllerFeishuQuestionCallback(null).kind, 'other')

  // A callback of our kind that is missing a field is invalid, never "other".
  const invalid = parseControllerFeishuQuestionCallback({
    ...clickEvent(button),
    event_id: '',
  })
  assert.equal(invalid.kind, 'invalid')
})

/* -------------------------------------------------------------------------- */
/* Takeover conditions                                                        */
/* -------------------------------------------------------------------------- */

test('a Feishu turn of the controller takes the question over: card sent, click resolves the label answer', async () => {
  const h = harness()
  const { answer, send, buttons } = await startQuestion(h)
  assert.equal(h.nextCalls(), 0, 'the takeover did not call next()')
  assert.equal(h.bridge.pendingCount(), 1)
  assert.equal(send.chatId, CHAT)
  assert.equal(send.text.includes('Which release channel should I use?'), true)
  const actionId = buttons[0]!.value.actionId
  assert.equal(send.idempotencyKey, controllerFeishuQuestionIdempotencyKey(actionId))
  assert.equal(JSON.stringify(send.card).includes('superagent-needs-human'), false)

  const outcome = await h.bridge.handleEvent(clickEvent(buttons[1]!))
  assert.equal(outcome?.outcome, 'answered')
  assert.deepEqual(await answer, { answers: [{ id: 'q-choice', selected: ['Canary'] }] })
  assert.equal(h.bridge.pendingCount(), 0)
})

test('every non-Feishu origin, unbound state, unready consumer and unsupported question calls next()', async () => {
  const cases: Array<[string, () => Harness, Record<string, unknown>]> = [
    ['no agent', () => harness(), { agent: undefined }],
    ['a DSH-origin turn', () => harness({ isFeishuTurn: () => false }), {}],
    ['another session', () => harness({ controllerSessionId: () => OTHER_SESSION }), {}],
    ['no controller session', () => harness({ controllerSessionId: () => undefined }), {}],
    ['no binding', () => harness({ binding: () => undefined }), {}],
    ['a throwing binding reader', () => harness({ binding: () => { throw new Error('bad binding') } }), {}],
    ['an unready card consumer', () => harness({ isCardConsumerReady: () => false }), {}],
    ['a throwing controller reader', () => harness({ controllerSessionId: () => { throw new Error('no file') } }), {}],
    ['an already aborted request', () => harness(), { signal: AbortSignal.abort(new Error('aborted')) }],
  ]
  for (const [label, make, overrides] of cases) {
    const h = make()
    const nextResult = { answers: [{ id: 'from-dsh', selected: ['dsH answer'] }] }
    const called = nextSpy(nextResult)
    const result = await h.bridge.handleRequest(
      request(overrides) as never,
      called.next as never,
    )
    assert.equal(called.calls(), 1, `${label}: next() was called once`)
    assert.deepEqual(result, nextResult, `${label}: the DSH answer is returned unchanged`)
    assert.equal(h.sent.length, 0, `${label}: no card was sent`)
    assert.equal(h.bridge.pendingCount(), 0, `${label}: nothing is left pending`)
  }
})

test('multi-select, optionless, multi-question and intent requests are now taken over', async () => {
  const supported: Array<[string, Question[]]> = [
    ['multi-select', [question({ multiSelect: true }) as never]],
    ['no options', [question({ options: undefined }) as never]],
    ['multiple questions', [question() as never, question({ id: 'q-two' }) as never]],
    ['plan-review intent', [question({
      detail: '# Plan', intent: { kind: 'plan-review', approve: 'Stable' },
    }) as never]],
    ['approval intent', [question({
      detail: 'Scope',
      options: [{ label: 'Allow' }, { label: 'Deny' }],
      intent: { kind: 'approval', approve: 'Allow', reject: 'Deny' },
    }) as never]],
  ]
  for (const [label, questions] of supported) {
    const h = harness()
    const called = nextSpy()
    const pending = h.bridge.handleRequest(
      { questions, agent: { session: { id: SESSION } } } as never,
      called.next as never,
    )
    await tick()
    assert.equal(called.calls(), 0, `${label}: next() was not called`)
    assert.equal(h.sent.length, 1, `${label}: a card was sent`)
    assert.equal(h.bridge.pendingCount(), 1, `${label}: one question is pending`)
    h.bridge.dispose()
    await assert.rejects(pending, /disposed/u)
  }
})

test('a failed card send calls next() instead of hanging the question', async () => {
  const h = harness({
    sendCard: async () => ({ delivered: false, code: 'chat-not-allowed', detail: 'refused' }),
  })
  const called = nextSpy()
  const result = await h.bridge.handleRequest(request() as never, called.next as never)
  assert.deepEqual(result, { answers: [] })
  assert.equal(called.calls(), 1)
  assert.equal(h.bridge.pendingCount(), 0)
})

test('a throwing card sender also hands the question back to DSH', async () => {
  const h = harness({
    sendCard: async () => {
      throw new Error('lark-cli exploded')
    },
  })
  const called = nextSpy()
  await h.bridge.handleRequest(request() as never, called.next as never)
  assert.equal(called.calls(), 1)
  assert.equal(h.bridge.pendingCount(), 0)
})

/* -------------------------------------------------------------------------- */
/* Callback validation, duplicate callbacks and invalidation                   */
/* -------------------------------------------------------------------------- */

test('a click from a chat that is not the bound p2p is ignored and the question stays answerable', async () => {
  const h = harness()
  const { answer, buttons } = await startQuestion(h)
  const before = await h.bridge.handleEvent(clickEvent(buttons[0]!, { chat_id: OTHER_CHAT }))
  assert.equal(before?.outcome, 'ignored')
  assert.equal((before as ControllerFeishuQuestionCallbackOutcome & { outcome: 'ignored' }).reason, 'chat-not-bound-p2p')
  assert.equal(h.bridge.pendingCount(), 1)

  // Once the binding is gone (unbind) even the old chat's click is refused.
  let current: typeof BINDING | undefined = BINDING
  const h2 = harness({ binding: () => current })
  const started = await startQuestion(h2)
  current = undefined
  const unbind = await h2.bridge.handleEvent(clickEvent(started.buttons[0]!))
  assert.equal(unbind?.outcome, 'ignored')
  assert.equal((unbind as { reason: string }).reason, 'no-binding')
  assert.equal(h2.bridge.pendingCount(), 1)

  // The bound click still answers exactly once.
  const ok = await h.bridge.handleEvent(clickEvent(buttons[0]!))
  assert.equal(ok?.outcome, 'answered')
  assert.deepEqual(await answer, { answers: [{ id: 'q-choice', selected: ['Stable'] }] })
})

test('a duplicate event or a second click on a consumed action never answers twice', async () => {
  const h = harness()
  const { answer, buttons, send } = await startQuestion(h)
  let resolutions = 0
  void answer.then(() => { resolutions += 1 })

  const outcome = await h.bridge.handleEvent(clickEvent(buttons[0]!))
  assert.equal(outcome?.outcome, 'answered')
  assert.deepEqual(await answer, { answers: [{ id: 'q-choice', selected: ['Stable'] }] })
  assert.equal(resolutions, 1)

  const replay = await h.bridge.handleEvent(clickEvent(buttons[0]!))
  assert.equal(replay?.outcome, 'ignored')
  assert.equal((replay as { reason: string }).reason, 'event-already-consumed')

  const secondClick = await h.bridge.handleEvent(
    clickEvent(buttons[1]!, { event_id: 'evt-question-2' }),
  )
  assert.equal(secondClick?.outcome, 'ignored')
  assert.equal((secondClick as { reason: string }).reason, 'action-already-consumed')
  assert.equal(resolutions, 1)
  assert.ok(send)
})

test('clicks with an unknown action, unknown label or mismatched questionId are ignored', async () => {
  const h = harness()
  const { answer, buttons } = await startQuestion(h)

  const unknown = await h.bridge.handleEvent(clickEvent({
    value: { ...buttons[0]!.value, actionId: 'cq_unknown' },
  }, { event_id: 'evt-unknown' }))
  assert.equal(unknown?.outcome, 'ignored')
  assert.equal((unknown as { reason: string }).reason, 'unknown-action')

  const badLabel = await h.bridge.handleEvent(clickEvent({
    value: { ...buttons[0]!.value, label: 'Nightly' },
  }, { event_id: 'evt-bad-label' }))
  assert.equal(badLabel?.outcome, 'ignored')
  assert.equal((badLabel as { reason: string }).reason, 'label-is-not-an-option')

  const badQuestion = await h.bridge.handleEvent(clickEvent({
    value: { ...buttons[0]!.value, questionId: 'q-other' },
  }, { event_id: 'evt-bad-question' }))
  assert.equal(badQuestion?.outcome, 'ignored')
  assert.equal((badQuestion as { reason: string }).reason, 'question-does-not-match-action')

  // None of the rejected clicks consumed the action.
  assert.equal(h.bridge.pendingCount(), 1)
  const ok = await h.bridge.handleEvent(clickEvent(buttons[0]!, { event_id: 'evt-valid' }))
  assert.equal(ok?.outcome, 'answered')
  assert.deepEqual(await answer, { answers: [{ id: 'q-choice', selected: ['Stable'] }] })
})

test('an aborting request signal invalidates the pending card and refuses a late click', async () => {
  const controller = new AbortController()
  const h = harness()
  const answer = h.bridge.handleRequest(
    request({ signal: controller.signal }) as never,
    h.next as never,
  )
  await tick()
  assert.equal(h.bridge.pendingCount(), 1)
  const buttons = cardButtons(h.sent[0]!.card)

  const reason = new Error('the user question timed out')
  controller.abort(reason)
  await assert.rejects(answer, error => error === reason)
  assert.equal(h.bridge.pendingCount(), 0)

  const late = await h.bridge.handleEvent(clickEvent(buttons[0]!))
  assert.equal(late?.outcome, 'ignored')
  assert.equal(h.nextCalls(), 0)
})

test('dispose rejects the pending question so the bridge cannot hang on shutdown', async () => {
  const h = harness()
  const answer = h.bridge.handleRequest(request() as never, h.next as never)
  await tick()
  assert.equal(h.bridge.pendingCount(), 1)
  h.bridge.dispose()
  await assert.rejects(answer, /disposed/u)
  assert.equal(h.bridge.pendingCount(), 0)
})

test('two concurrent questions get distinct actionIds and independent answers', async () => {
  const h = harness()
  const first = h.bridge.handleRequest(
    request({ questions: [question({ id: 'q-one' }) as never] }) as never,
    h.next as never,
  )
  await tick()
  const second = h.bridge.handleRequest(
    request({ questions: [question({ id: 'q-two' }) as never] }) as never,
    h.next as never,
  )
  await tick()
  assert.equal(h.sent.length, 2)
  const firstButtons = cardButtons(h.sent[0]!.card)
  const secondButtons = cardButtons(h.sent[1]!.card)
  assert.notEqual(firstButtons[0]!.value.actionId, secondButtons[0]!.value.actionId)
  assert.equal(h.bridge.pendingCount(), 2)

  await h.bridge.handleEvent(clickEvent(secondButtons[1]!, { event_id: 'evt-second' }))
  assert.deepEqual(await second, { answers: [{ id: 'q-two', selected: ['Canary'] }] })
  assert.equal(h.bridge.pendingCount(), 1)

  await h.bridge.handleEvent(clickEvent(firstButtons[0]!, { event_id: 'evt-first' }))
  assert.deepEqual(await first, { answers: [{ id: 'q-one', selected: ['Stable'] }] })
  assert.equal(h.bridge.pendingCount(), 0)
})

/* -------------------------------------------------------------------------- */
/* Handler composition                                                        */
/* -------------------------------------------------------------------------- */

test('the composed handler gives question callbacks to the bridge and keeps needs-human callbacks for the old handler', async () => {
  const h = harness()
  const seen: unknown[] = []
  const needsHuman: NeedsHumanCardCallbackHandler = {
    async handleEvent(raw: unknown): Promise<NeedsHumanCardCallbackOutcome> {
      seen.push(raw)
      return {
        outcome: 'injected',
        actionId: 'nh_action',
        eventId: 'evt-needs',
        choice: 'act',
        cardUpdated: false,
      }
    },
  }
  const composed = composeCardCallbackHandlers(h.bridge, needsHuman)

  const needsRaw = {
    type: 'card.action.trigger',
    event_id: 'evt-needs',
    operator_id: 'ou_owner',
    chat_id: CHAT,
    action_tag: 'button',
    action_value: JSON.stringify({ kind: 'superagent-needs-human', actionId: 'nh_action', choice: 'act' }),
  }
  const needsOutcome = await composed.handleEvent(needsRaw)
  assert.equal(needsOutcome.outcome, 'injected')
  assert.equal(seen.length, 1, 'the needs-human handler got the needs-human callback unchanged')

  const { answer, buttons } = await startQuestion(h)
  const answered = await composed.handleEvent(clickEvent(buttons[0]!, { event_id: 'evt-question-composed' }))
  assert.equal(answered.outcome, 'answered')
  assert.deepEqual(await answer, { answers: [{ id: 'q-choice', selected: ['Stable'] }] })
  assert.equal(seen.length, 1, 'the needs-human handler never sees a controller-question callback')

  // An ignored question-shaped callback is still owned by the bridge and is
  // not offered to the needs-human handler as a fallback.
  const h2 = harness()
  const seen2: unknown[] = []
  const needsHuman2: NeedsHumanCardCallbackHandler = {
    async handleEvent(raw: unknown) {
      seen2.push(raw)
      return { outcome: 'ignored', reason: 'wrong-handler' }
    },
  }
  const composed2 = composeCardCallbackHandlers(h2.bridge, needsHuman2)
  const { buttons: buttons2 } = await startQuestion(h2)
  const ignored = await composed2.handleEvent(clickEvent(buttons2[0]!, { chat_id: OTHER_CHAT }))
  assert.equal(ignored.outcome, 'ignored')
  assert.deepEqual(seen2, [], 'an owned question callback does not fall through to needs-human')
})

/* -------------------------------------------------------------------------- */
/* 09: full ask_user_question semantics                                       */
/* -------------------------------------------------------------------------- */

interface FormCardField {
  tag: string
  name: string
  checked?: boolean
  text: { tag: string; content: string }
}

interface FormCardView {
  form: Record<string, unknown>
  fields: FormCardField[]
  submit: { name: string; text: { content: string }; type: string; form_action_type: string }
}

/** The one form of a Card 2.0 multi-select question card. */
function formView(card: Record<string, unknown>): FormCardView {
  const body = card.body as { elements: Record<string, unknown>[] }
  assert.ok(body && Array.isArray(body.elements), 'a Card 2.0 body with elements')
  const form = body.elements.find(element => element.tag === 'form') as Record<string, unknown> | undefined
  assert.ok(form, 'the card has the form container')
  const elements = form.elements as Record<string, unknown>[]
  const fields = elements.filter(element => element.tag === 'checker') as unknown as FormCardField[]
  const submit = elements.find(element => element.tag === 'button') as unknown as FormCardView['submit'] | undefined
  assert.ok(submit, 'the form has its submit button')
  return { form, fields, submit }
}

/** One `card.action.trigger` for the submit button of a multi-select form. */
function submitEvent(
  submit: { name: string },
  formValues: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
) {
  return {
    type: 'card.action.trigger',
    event_id: 'evt-submit-1',
    operator_id: 'ou_bound_owner',
    chat_id: CHAT,
    message_id: 'om_question_card',
    action_tag: 'button',
    action_name: submit.name,
    form_value: JSON.stringify(formValues),
    ...overrides,
  }
}

function inbound(overrides: Record<string, unknown> = {}) {
  return {
    chatId: CHAT,
    sessionId: SESSION,
    messageId: 'om_custom_1',
    text: 'Use Nightly instead',
    ...overrides,
  }
}

test('a multi-select card is a Card 2.0 form: checkers toggle locally and only submit answers all selected labels', async () => {
  const h = harness()
  const { answer, send } = await startQuestion(h, request({
    questions: [question({
      multiSelect: true,
      options: [
        { label: 'Stable' },
        { label: 'Canary', description: 'Early access.' },
        { label: 'Nightly' },
      ],
    })],
  }))
  const card = send.card
  assert.equal(card.schema, '2.0')
  const view = formView(card)
  assert.deepEqual(view.fields.map(field => field.text.content), ['Stable', 'Canary', 'Nightly'])
  assert.deepEqual(view.fields.map(field => field.name), [
    controllerFeishuQuestionFormFieldName(0),
    controllerFeishuQuestionFormFieldName(1),
    controllerFeishuQuestionFormFieldName(2),
  ])
  assert.equal(view.fields.every(field => field.checked === false), true)
  assert.equal(view.submit.text.content, 'Submit')
  assert.equal(view.submit.form_action_type, 'submit')
  assert.ok(view.submit.name.startsWith(CONTROLLER_FEISHU_QUESTION_SUBMIT_NAME_PREFIX))
  const actionId = view.submit.name.slice(CONTROLLER_FEISHU_QUESTION_SUBMIT_NAME_PREFIX.length)
  assert.equal(send.idempotencyKey, controllerFeishuQuestionIdempotencyKey(actionId))
  assert.ok(view.fields.every(field => field.name.startsWith(CONTROLLER_FEISHU_QUESTION_FORM_FIELD_PREFIX)))
  assert.equal(JSON.stringify(card).includes('superagent-needs-human'), false)
  assert.equal(h.bridge.pendingCount(), 1)

  const settled = track(answer)
  // Toggling a checker is not a card action of this bridge and never answers.
  const toggle = await h.bridge.handleEvent({
    type: 'card.action.trigger',
    event_id: 'evt-checker-toggle',
    chat_id: CHAT,
    operator_id: 'ou_bound_owner',
    action_tag: 'checker',
    action_name: view.fields[0]!.name,
    checked: true,
  })
  assert.equal(toggle, undefined, 'a checker toggle is offered to the next handler, not owned')
  await tick()
  assert.equal(settled(), false, 'nothing is answered before submit')
  assert.equal(h.bridge.pendingCount(), 1)

  // Submitting with nothing chosen is ignored and leaves the question answerable.
  const empty = await h.bridge.handleEvent(submitEvent(
    view.submit,
    { [view.fields[0]!.name]: false, [view.fields[1]!.name]: false, [view.fields[2]!.name]: false },
    { event_id: 'evt-submit-empty' },
  ))
  assert.equal(empty?.outcome, 'ignored')
  assert.equal((empty as { reason: string }).reason, 'no-selection')
  assert.equal(settled(), false)
  assert.equal(h.bridge.pendingCount(), 1)

  // The chosen labels are returned in option order, not form-key order.
  const outcome = await h.bridge.handleEvent(submitEvent(view.submit, {
    [view.fields[2]!.name]: true,
    [view.fields[0]!.name]: true,
    [view.fields[1]!.name]: false,
  }, { event_id: 'evt-submit-ok' }))
  assert.equal(outcome?.outcome, 'answered')
  assert.deepEqual((outcome as { labels: string[] }).labels, ['Stable', 'Nightly'])
  assert.deepEqual(await answer, { answers: [{ id: 'q-choice', selected: ['Stable', 'Nightly'] }] })
  assert.equal(h.bridge.pendingCount(), 0)

  // A redelivered submit event and a second event for the consumed action do nothing.
  const replay = await h.bridge.handleEvent(submitEvent(
    view.submit,
    { [view.fields[0]!.name]: true },
    { event_id: 'evt-submit-ok' },
  ))
  assert.equal(replay?.outcome, 'ignored')
  assert.equal((replay as { reason: string }).reason, 'event-already-consumed')
  const second = await h.bridge.handleEvent(submitEvent(
    view.submit,
    { [view.fields[0]!.name]: true },
    { event_id: 'evt-submit-second' },
  ))
  assert.equal(second?.outcome, 'ignored')
  assert.equal((second as { reason: string }).reason, 'action-already-consumed')
})

test('a bound p2p text answers the waiting question as its custom answer, and is owned rather than injected', async () => {
  const h = harness()
  const { answer, buttons } = await startQuestion(h)
  const settled = track(answer)

  // Another chat or another session never claims the text.
  assert.equal(await h.bridge.handleInboundText(inbound({ chatId: OTHER_CHAT, messageId: 'om_custom_other_chat' })), false)
  assert.equal(await h.bridge.handleInboundText(inbound({ sessionId: OTHER_SESSION, messageId: 'om_custom_other_session' })), false)
  assert.equal(settled(), false)
  assert.equal(h.bridge.pendingCount(), 1)

  assert.equal(await h.bridge.handleInboundText(inbound({
    messageId: 'om_custom_ok',
    text: '  Use Nightly instead  ',
  })), true)
  assert.deepEqual(await answer, {
    answers: [{ id: 'q-choice', selected: [], custom: 'Use Nightly instead' }],
  })
  assert.equal(h.bridge.pendingCount(), 0)

  // Replaying the claimed message keeps it owned; the card is dead after it.
  assert.equal(await h.bridge.handleInboundText(inbound({ messageId: 'om_custom_ok' })), true)
  const late = await h.bridge.handleEvent(clickEvent(buttons[0]!, { event_id: 'evt-after-custom' }))
  assert.equal(late?.outcome, 'ignored')
  assert.equal((late as { reason: string }).reason, 'action-already-consumed')

  // With no waiting question, ordinary text is not claimed.
  assert.equal(await h.bridge.handleInboundText(inbound({
    messageId: 'om_custom_ordinary',
    text: 'just chatting',
  })), false)
})

test('optionless and multi-select questions both take a custom text answer', async () => {
  const free = harness()
  const freeQuestion = await startQuestion(free, request({
    questions: [question({ id: 'q-free', question: 'What should I call it?', options: undefined })],
  }))
  assert.deepEqual(cardButtons(freeQuestion.send.card), [], 'an optionless card has no option buttons')
  assert.equal(freeQuestion.send.card.schema, '2.0', 'an optionless custom-answer question is a Card 2.0 card')
  assert.deepEqual(freeQuestion.send.card.config, { update_multi: true, width_mode: 'default' })
  assert.equal(freeQuestion.send.card.elements, undefined)
  const freeElements = (freeQuestion.send.card.body as { elements: Record<string, unknown>[] }).elements
  assert.deepEqual(freeElements.map(element => element.tag), ['markdown'],
    'an optionless card has no controls: the question is the title, only the hint remains without a name or detail')
  assert.equal((freeQuestion.send.card.header as { title: { content: string } }).title.content, 'What should I call it?')
  assert.equal(freeElements[0]!.content, 'Reply in this Feishu chat with a text message to answer.')
  assert.equal(await free.bridge.handleInboundText(inbound({
    messageId: 'om_free_text', text: 'Call it Aurora',
  })), true)
  assert.deepEqual(await freeQuestion.answer, {
    answers: [{ id: 'q-free', selected: [], custom: 'Call it Aurora' }],
  })

  const multi = harness()
  const multiQuestion = await startQuestion(multi, request({
    questions: [question({ id: 'q-multi', multiSelect: true })],
  }))
  assert.equal(await multi.bridge.handleInboundText(inbound({
    messageId: 'om_multi_text', text: 'plus this note',
  })), true)
  assert.deepEqual(await multiQuestion.answer, {
    answers: [{ id: 'q-multi', selected: [], custom: 'plus this note' }],
  })
})

test('a multi-question request sends one card at a time and returns all answers in question order', async () => {
  const h = harness()
  const answer = h.bridge.handleRequest(request({
    questions: [
      question({ id: 'q-first', question: 'First question?', options: [{ label: 'A1' }, { label: 'A2' }] }),
      question({
        id: 'q-second',
        question: 'Second question?',
        multiSelect: true,
        options: [{ label: 'B1' }, { label: 'B2' }, { label: 'B3' }],
      }),
      question({ id: 'q-third', question: 'Third question?', options: [{ label: 'C1' }, { label: 'C2' }] }),
    ],
  }) as never, h.next as never)
  const settled = track(answer)
  await tick()
  assert.equal(h.sent.length, 1, 'only the first question card is sent')
  assert.ok(JSON.stringify(h.sent[0]!.card).includes('First question?'))
  assert.ok(JSON.stringify(h.sent[0]!.card).includes('Question 1 of 3'))
  assert.equal(h.bridge.pendingCount(), 1)
  assert.equal(settled(), false)

  const firstButtons = cardButtons(h.sent[0]!.card)
  await h.bridge.handleEvent(clickEvent(firstButtons[0]!, { event_id: 'evt-mq-1' }))
  await tick()
  assert.equal(h.sent.length, 2, 'the second card is sent only after the first answer')
  assert.ok(JSON.stringify(h.sent[1]!.card).includes('Second question?'))
  assert.ok(JSON.stringify(h.sent[1]!.card).includes('Question 2 of 3'))
  assert.equal(settled(), false, 'the request is not answered until every question is')
  assert.equal(h.bridge.pendingCount(), 1)

  // A stale option button from the answered first card never answers again.
  const stale = await h.bridge.handleEvent(clickEvent(firstButtons[1]!, { event_id: 'evt-mq-stale' }))
  assert.equal(stale?.outcome, 'ignored')
  assert.equal((stale as { reason: string }).reason, 'action-already-consumed')

  const second = formView(h.sent[1]!.card)
  const submitted = await h.bridge.handleEvent(submitEvent(second.submit, {
    [second.fields[0]!.name]: true,
    [second.fields[2]!.name]: true,
  }, { event_id: 'evt-mq-2' }))
  assert.equal(submitted?.outcome, 'answered')
  await tick()
  assert.equal(h.sent.length, 3)
  assert.ok(JSON.stringify(h.sent[2]!.card).includes('Third question?'))
  assert.ok(JSON.stringify(h.sent[2]!.card).includes('Question 3 of 3'))
  assert.equal(settled(), false)
  assert.equal(h.bridge.pendingCount(), 1)

  const thirdButtons = cardButtons(h.sent[2]!.card)
  await h.bridge.handleEvent(clickEvent(thirdButtons[1]!, { event_id: 'evt-mq-3' }))
  assert.deepEqual(await answer, {
    answers: [
      { id: 'q-first', selected: ['A1'] },
      { id: 'q-second', selected: ['B1', 'B3'] },
      { id: 'q-third', selected: ['C2'] },
    ],
  })
  assert.equal(h.bridge.pendingCount(), 0)
  assert.equal(h.nextCalls(), 0)
  assert.equal(settled(), true)
})

test('plan-review intent uses the question title, keeps its role-aware option text and neutral responsive buttons, and parks the full plan detail in secondary details', async () => {
  const h = harness()
  const planQuestion = {
    id: 'plan-review',
    question: 'Do you approve this plan?',
    detail: '# The plan\n1. Do the thing.',
    options: [{ label: 'Approve plan' }, { label: 'Request changes' }],
    intent: { kind: 'plan-review' as const, approve: 'Approve plan' },
  }
  const { answer, buttons } = await startQuestion(h, request({ questions: [planQuestion] }))
  const card = h.sent[0]!.card
  assert.equal((card.header as { title: { content: string } }).title.content, 'Do you approve this plan?',
    'the title is the question itself, not the old intent placeholder title')
  assert.deepEqual(buttons.map(button => controllerFeishuQuestionIntentRole(
    planQuestion as never,
    button.value.label,
  )), ['approve', 'reject'])
  assert.equal(buttons[0]!.value.label, 'Approve plan')
  assert.equal(buttons[1]!.value.label, 'Request changes')
  assert.match(buttons[0]!.text.content, /Approve/u)
  assert.match(buttons[1]!.text.content, /Reject/u)
  assert.equal(
    buttons[0]!.text.content === buttons[0]!.value.label,
    false,
    'the display text is decorated, the value is raw',
  )
  assert.equal(buttons[0]!.type, 'default', 'approve is no longer a source-specific primary layout')
  assert.equal(buttons[1]!.type, 'default', 'reject is no longer a danger layout')
  assert.equal(buttons.every(button => button.width === 'default'), true)
  const texts = markdownTexts(card as Record<string, unknown>)
  assert.equal(texts.includes('Do you approve this plan?'), false, 'the question is the title, not body text')
  assert.deepEqual(texts, ['Approve the plan, reject it, or reply with change requests in text.'],
    'without a human name or short detail there is no main body text: the long plan is not poured into it')
  assert.equal(texts.some(text => text.includes('# The plan')), false)
  const panels = (card.body as { elements: Record<string, unknown>[] }).elements
    .filter(element => element.tag === 'collapsible_panel')
  assert.equal(panels.length, 1)
  assert.equal(panels[0]!.expanded, false, 'the complete plan stays in collapsed secondary details')
  assert.equal((panels[0]!.header as { title: { content: string } }).title.content, 'Details')
  assert.deepEqual(panels[0]!.elements, [{ tag: 'markdown', content: '# The plan\n1. Do the thing.' }])

  const outcome = await h.bridge.handleEvent(clickEvent(buttons[0]!, { event_id: 'evt-plan-approve' }))
  assert.equal(outcome?.outcome, 'answered')
  assert.deepEqual(await answer, {
    answers: [{ id: 'plan-review', selected: ['Approve plan'] }],
  })
})

test('approval intent renders approve/reject roles with its display copy; free text is not an approval answer', async () => {
  const h = harness()
  const { answer, buttons } = await startQuestion(h, request({
    questions: [question({
      id: 'approval-q',
      question: 'Allow this access?',
      detail: 'Read /tmp/x.',
      options: [
        { label: 'Allow once' },
        { label: 'Deny once' },
        { label: 'Always allow' },
        { label: 'Never allow' },
      ],
      intent: {
        kind: 'approval',
        approve: 'Allow once',
        reject: 'Deny once',
        remember: { approve: 'Always allow', reject: 'Never allow' },
        display: {
          question: { en: 'Allow reading /tmp/x?', zh: '允许读取 /tmp/x 吗？' },
          detail: { en: 'The tool needs read access.', zh: '工具需要读取权限。' },
          approve: { en: 'Allow once', zh: '允许一次' },
        },
      },
    })],
  }))
  const card = h.sent[0]!.card
  assert.equal((card.header as { title: { content: string } }).title.content, 'Allow reading /tmp/x?',
    'an approval intent uses its localized display question as the title')
  const approvalQuestion = {
    id: 'approval-q',
    question: 'Allow this access?',
    detail: 'Read /tmp/x.',
    options: [
      { label: 'Allow once' },
      { label: 'Deny once' },
      { label: 'Always allow' },
      { label: 'Never allow' },
    ],
    intent: {
      kind: 'approval' as const,
      approve: 'Allow once',
      reject: 'Deny once',
      remember: { approve: 'Always allow', reject: 'Never allow' },
    },
  }
  assert.deepEqual(buttons.map(button => controllerFeishuQuestionIntentRole(approvalQuestion, button.value.label)), [
    'approve', 'reject', 'remember-approve', 'remember-reject',
  ])
  assert.deepEqual(buttons.map(button => button.value.label), [
    'Allow once', 'Deny once', 'Always allow', 'Never allow',
  ])
  const cardText = JSON.stringify(card)
  assert.ok(cardText.includes('Allow reading /tmp/x?'), 'the approval display question is shown')
  assert.ok(cardText.includes('The tool needs read access.'), 'the approval display detail is shown')
  const texts = markdownTexts(card as Record<string, unknown>)
  assert.equal(texts[0], 'The tool needs read access.',
    'without a usable human name the body is only the short localized detail, never an invented first sentence')
  assert.match(buttons[1]!.text.content, /Reject/u)
  assert.match(buttons[2]!.text.content, /Always approve/u)
  assert.match(buttons[3]!.text.content, /Always reject/u)
  assert.equal(buttons[0]!.type, 'default')
  assert.equal(buttons[1]!.type, 'default')
  assert.equal(buttons[2]!.type, 'default')
  assert.equal(buttons[3]!.type, 'default')
  assert.equal(buttons.every(button => button.width === 'default'), true,
    'intent options share the neutral responsive layout instead of primary/danger or full-width buttons')
  assert.deepEqual(buttons.map(button => button.value.label), [
    'Allow once', 'Deny once', 'Always allow', 'Never allow',
  ], 'the callback still carries the raw option label')

  // An approval intent is a fixed action question: text is not claimed and
  // stays an ordinary human message.
  assert.equal(await h.bridge.handleInboundText(inbound({
    messageId: 'om_approval_text', text: 'let me think about it',
  })), false)
  assert.equal(h.bridge.pendingCount(), 1)

  const outcome = await h.bridge.handleEvent(clickEvent(buttons[1]!, { event_id: 'evt-approval-reject' }))
  assert.equal(outcome?.outcome, 'answered')
  assert.deepEqual(await answer, {
    answers: [{ id: 'approval-q', selected: ['Deny once'] }],
  })
})

test('abort after the first answer invalidates the next card and returns no partial answer', async () => {
  const controller = new AbortController()
  const h = harness()
  const answer = h.bridge.handleRequest(request({
    signal: controller.signal,
    questions: [question({ id: 'q-one' }), question({ id: 'q-two', question: 'Second question?' })],
  }) as never, h.next as never)
  const settled = track(answer)
  await tick()
  const firstButtons = cardButtons(h.sent[0]!.card)
  await h.bridge.handleEvent(clickEvent(firstButtons[0]!, { event_id: 'evt-abort-1' }))
  await tick()
  assert.equal(h.sent.length, 2)
  const secondButtons = cardButtons(h.sent[1]!.card)

  const reason = new Error('the user question timed out')
  controller.abort(reason)
  await assert.rejects(answer, error => error === reason)
  assert.equal(h.bridge.pendingCount(), 0)
  assert.equal(settled(), true)

  const late = await h.bridge.handleEvent(clickEvent(secondButtons[0]!, { event_id: 'evt-abort-late' }))
  assert.equal(late?.outcome, 'ignored')
  assert.equal(h.sent.length, 2, 'no question card is sent after the abort')
  assert.equal(h.nextCalls(), 0)
})

test('dispose in the middle of a multi-question request rejects and sends no further card', async () => {
  const h = harness()
  const answer = h.bridge.handleRequest(request({
    questions: [question({ id: 'q-a' }), question({ id: 'q-b', question: 'Second question?' })],
  }) as never, h.next as never)
  const settled = track(answer)
  await tick()
  await h.bridge.handleEvent(clickEvent(cardButtons(h.sent[0]!.card)[0]!, { event_id: 'evt-dispose-1' }))
  await tick()
  assert.equal(h.sent.length, 2)
  assert.equal(settled(), false)

  h.bridge.dispose()
  await assert.rejects(answer, /disposed/u)
  assert.equal(h.bridge.pendingCount(), 0)
  const late = await h.bridge.handleEvent(clickEvent(cardButtons(h.sent[1]!.card)[0]!, { event_id: 'evt-dispose-late' }))
  assert.equal(late?.outcome, 'ignored')
  assert.equal(h.sent.length, 2)
})


/* -------------------------------------------------------------------------- */
/* dl-human-questions/02: Domain Lead explicit decision dual-channel           */
/* -------------------------------------------------------------------------- */

const DL_SESSION = 'domain-lead-session-1'

function dlRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> & { questions: Question[] } {
  return {
    questions: [question({
      header: '[DL-DECISION] Finalise the plan?',
      question: 'Finalise this requirement and start the run?',
      options: [{ label: 'Finalise' }, { label: 'Revise' }],
    })],
    agent: { session: { id: DL_SESSION } },
    ...overrides,
  } as Record<string, unknown> & { questions: Question[] }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

interface DualHarness {
  bridge: ControllerFeishuQuestionBridge
  sent: ControllerFeishuQuestionCardMessage[]
  updates: { messageId: string; card: Record<string, unknown>; chatId?: string }[]
  warnings: string[]
  nextCalls: () => number
  next: () => Promise<AskUserQuestionAnswer>
  dsh: ReturnType<typeof deferred<AskUserQuestionAnswer>>
}

function dlHarness(overrides: Partial<ControllerFeishuQuestionsDeps> = {}): DualHarness {
  const sent: ControllerFeishuQuestionCardMessage[] = []
  const updates: { messageId: string; card: Record<string, unknown>; chatId?: string }[] = []
  const warnings: string[] = []
  const dsh = deferred<AskUserQuestionAnswer>()
  let nextCalls = 0
  const deps: ControllerFeishuQuestionsDeps = {
    isFeishuTurn: () => false,
    controllerSessionId: () => SESSION,
    binding: () => BINDING,
    isCardConsumerReady: () => true,
    sendCard: async (message) => {
      sent.push(message)
      return { delivered: true, messageId: 'om_dl_question_1' }
    },
    isDomainLead: sessionId => sessionId === DL_SESSION,
    updateCard: async (input) => {
      updates.push(input as { messageId: string; card: Record<string, unknown>; chatId?: string })
      return { updated: true }
    },
    language: 'en',
    warn: (message) => { warnings.push(message) },
    ...overrides,
  }
  const next = async (): Promise<AskUserQuestionAnswer> => {
    nextCalls += 1
    return dsh.promise
  }
  return {
    bridge: createControllerFeishuQuestionBridge(deps),
    sent,
    updates,
    warnings,
    nextCalls: () => nextCalls,
    next,
    dsh,
  }
}

async function startDual(h: DualHarness, req: ReturnType<typeof dlRequest> = dlRequest()) {
  const answer = h.bridge.handleRequest(req as never, h.next as never)
  await tick()
  const send = h.sent.at(-1)
  assert.ok(send, 'a Domain Lead question card was sent')
  return { answer, send, buttons: cardButtons(send.card), req }
}

function formCheckers(card: Record<string, unknown>): Record<string, unknown>[] {
  const body = card.body as { elements?: Record<string, unknown>[] }
  const form = (body.elements ?? []).find(element => element.tag === 'form') as
    | { elements?: Record<string, unknown>[] }
    | undefined
  return (form?.elements ?? []).filter(element => element.tag === 'checker')
}

function markdownTexts(card: Record<string, unknown>): string[] {
  const body = card.body as { elements?: Record<string, unknown>[] }
  return (body.elements ?? [])
    .filter(element => element.tag === 'markdown')
    .map(element => String(element.content))
}

/** Assert one settled card is the short button-less receipt; return its single line. */
function buttonlessReceiptLine(card: Record<string, unknown>, label: string): string {
  const text = JSON.stringify(card)
  assert.equal(card.schema, '2.0', `${label}: Card 2.0`)
  assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' }, `${label}: default width`)
  assert.equal((card.header as { template: string }).template, 'grey', `${label}: grey header`)
  const elements = bodyElements(card)
  assert.equal(elements.length, 1, `${label}: the receipt body has exactly one element`)
  assert.equal(elements[0]!.tag, 'markdown', `${label}: only a plain receipt line`)
  for (const forbidden of [
    '"button"', '"disabled"', '"behaviors"', '"callback"', '"column_set"', '"form"', '"checker"', '✓',
    'Answered in DSH', 'Answered in Feishu', '已在 DSH 回答', '已在飞书回答', 'DL-DECISION',
  ]) {
    assert.equal(text.includes(forbidden), false, `${label}: receipt must not contain ${forbidden}`)
  }
  assert.equal(cardButtons(card).length, 0, `${label}: no buttons`)
  assert.equal(formCheckers(card).length, 0, `${label}: no form checkers`)
  return String(elements[0]!.content)
}

test('only explicit Domain Lead decision headers are recognized; ordinary headers and body text are not', () => {
  const marked = [
    '[DL-DECISION] Finalise the plan?',
    'Finalise [dl-decision]',
    '【需要用户拍板】是否定稿？',
    '[需要你拍板] 重定稿确认',
    '【待用户确认】范围调整',
    '【定稿确认】',
    '[Decision needed] Start the run?',
    '[NEEDS YOUR DECISION] Revise scope',
    '[Domain Lead decision]'.replace('[Domain Lead decision]', '【DL决策】'),
  ]
  for (const header of marked) {
    assert.equal(isDomainLeadDecisionQuestion(question({ header }) as never), true, header)
  }
  const ordinary = [
    undefined,
    '',
    'Clarification',
    '定稿说明',
    'Need more information?',
    '【澄清】为什么要定稿',
    '[question] Is this final?',
  ]
  for (const header of ordinary) {
    assert.equal(isDomainLeadDecisionQuestion(question({ header }) as never), false, String(header))
  }
  // A marker in the question body is not an explicit header marker.
  assert.equal(isDomainLeadDecisionQuestion(question({
    header: 'Clarification',
    question: 'I mention [DL-DECISION] only in the body, is this final?',
  }) as never), false)
  assert.equal(isDomainLeadDecisionQuestion(question({
    options: [{ label: '[DL-DECISION]' }],
  }) as never), false)
})

test('the Domain Lead card uses the same unified title/body/flow-row rules, names DL as its source and never shows internal markers', () => {
  const actionId = 'cq_dl_source'
  const q = question({
    header: '[DL-DECISION] Login revamp',
    question: 'Finalise this requirement?',
    detail: 'Tickets are ready.',
    options: [{ label: 'Finalise' }, { label: 'Revise' }],
  })
  const rendered = renderControllerFeishuQuestionCard({
    question: q as never, actionId, language: 'en', source: 'domain-lead',
  })
  assert.equal(rendered.card.schema, '2.0')
  assert.deepEqual(rendered.card.config, { update_multi: true, width_mode: 'default' })
  assert.equal((rendered.card.header as { title: { content: string } }).title.content, 'Finalise this requirement?',
    'the visible title is the question, never the marker or the old placeholder title')
  const texts = markdownTexts(rendered.card as Record<string, unknown>)
  assert.equal(texts[0], '**From: Domain Lead (DL)**')
  assert.equal(texts[1], 'You need to decide about “Login revamp”. Tickets are ready.',
    'the marker-free human header names the requirement and the detail is the reason')
  assert.equal(JSON.stringify(rendered.card).includes('DL-DECISION'), false,
    'the internal routing marker is not displayed anywhere on the card')
  assert.equal(JSON.stringify(rendered.card).includes('controller is waiting'), false)
  assert.equal(JSON.stringify(rendered.card).includes('The controller'), false)
  const buttons = cardButtons(rendered.card as Record<string, unknown>)
  assert.deepEqual(buttons.map(button => button.value.label), ['Finalise', 'Revise'])
  assert.equal(buttons.every(button => button.type === 'default' && button.width === 'default'), true)
  const row = (rendered.card.body as { elements: Record<string, unknown>[] }).elements
    .find(element => element.tag === 'column_set')
  assert.equal(row?.flex_mode, 'flow')
  assert.equal(new Set(buttons.map(button => button.value.actionId)).size, 1, 'one actionId for the one request')
  assert.equal(buttons.every(button => button.value.actionId === actionId), true)

  const zh = renderControllerFeishuQuestionCard({
    question: question({ question: '要定稿吗？', header: undefined }) as never,
    actionId, language: 'zh', source: 'domain-lead',
  })
  const zhJson = JSON.stringify(zh.card)
  assert.equal((zh.card.header as { title: { content: string } }).title.content, '要定稿吗？',
    'without intent localization the Chinese title is the question itself')
  assert.equal(zhJson.includes('领域主责在等你拍板'), false, 'the old placeholder title is gone')
  assert.equal(zhJson.includes('总控在等你回答'), false)
  assert.match(zhJson, /来自：领域主责（DL）/u)
  assert.equal(zhJson.includes('总控'), false)
  assert.match(domainLeadFeishuQuestionFallbackText(question({ question: '要定稿吗？' }) as never, 'zh'), /领域主责（DL）/u)
  // Controller rendering uses the same unified rules but never claims to be DL.
  const controller = renderControllerFeishuQuestionCard({
    question: question({ question: '要定稿吗？', header: undefined }) as never, actionId, language: 'zh',
  })
  assert.equal((controller.card.header as { title: { content: string } }).title.content, '要定稿吗？')
  assert.equal(JSON.stringify(controller.card).includes('总控在等你回答'), false)
  assert.equal(JSON.stringify(controller.card).includes('来自：领域主责'), false)
  assert.equal(JSON.stringify(controller.card).includes('领域主责在等你拍板'), false)
})

test('settled Domain Lead cards become short button-less receipts showing the question and actual answer', () => {
  const assertButtonlessReceipt = (card: Record<string, unknown>, label: string): string => {
    const text = JSON.stringify(card)
    assert.equal(card.schema, '2.0', `${label}: Card 2.0`)
    assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' }, `${label}: default width`)
    assert.equal((card.header as { template: string }).template, 'grey', `${label}: grey receipt header`)
    const body = card.body as { elements: Record<string, unknown>[] }
    assert.equal(body.elements.length, 1, `${label}: the receipt body has one element`)
    assert.equal(body.elements[0]!.tag, 'markdown', `${label}: only the receipt line`)
    for (const forbidden of [
      '"button"', '"disabled"', '"behaviors"', '"callback"', '"actionId"',
      '"column_set"', '"form"', '"checker"', '"submit"', '"flow"', '"primary"',
      '✓', 'Enabled', 'disabled', 'button', 'DL-DECISION', 'cq_settled', 'cq_expired', 'cq_custom',
    ]) {
      assert.equal(text.includes(forbidden), false, `${label}: receipt must not contain ${forbidden}`)
    }
    for (const oldCopy of ['Answered in DSH', 'Answered in Feishu', '已在 DSH 回答', '已在飞书回答', '不再接受回答', 'no longer accepts answers']) {
      assert.equal(text.includes(oldCopy), false, `${label}: old settled copy ${oldCopy} is gone`)
    }
    assert.equal(cardButtons(card).length, 0, `${label}: no option buttons`)
    assert.equal(formCheckers(card).length, 0, `${label}: no form checkers`)
    assert.equal(text.includes('"tag":"markdown"'), true, `${label}: plain markdown body`)
    return String(body.elements[0]!.content)
  }

  const q = question({ header: '[DL-DECISION] Pick', options: [{ label: 'One' }, { label: 'Two' }] })
  const answered = renderSettledDomainLeadFeishuQuestionCard({
    question: q as never,
    actionId: 'cq_settled',
    language: 'en',
    status: 'answered',
    answer: { id: 'q-choice', selected: ['Two'] },
    answeredVia: 'dsh',
  })
  const answeredBody = assertButtonlessReceipt(answered as Record<string, unknown>, 'single-select DSH answer')
  assert.equal((answered.header as { title: { content: string } }).title.content, 'Which release channel should I use?',
    'the receipt header keeps the question itself without the routing marker')
  assert.equal(answeredBody, '**Answered:** Two',
    'a single-select receipt shows only the chosen real option label, not a check mark or channel note')

  const answeredZh = renderSettledDomainLeadFeishuQuestionCard({
    question: q as never,
    actionId: 'cq_settled',
    language: 'zh',
    status: 'answered',
    answer: { id: 'q-choice', selected: ['Two'] },
    answeredVia: 'feishu',
  })
  assert.equal(assertButtonlessReceipt(answeredZh as Record<string, unknown>, 'zh single-select answer'), '**已回答：** Two')

  const multi = question({
    header: '[DL-DECISION] Pick many',
    multiSelect: true,
    options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }],
  })
  const settledMulti = renderSettledDomainLeadFeishuQuestionCard({
    question: multi as never,
    actionId: 'cq_settled_multi',
    language: 'en',
    status: 'answered',
    answer: { id: 'q-choice', selected: ['C', 'A'] },
    answeredVia: 'feishu',
  })
  assert.equal(assertButtonlessReceipt(settledMulti as Record<string, unknown>, 'multi-select answer'),
    '**Answered:** A, C', 'a multi-select receipt lists every chosen label, in option order, with no form controls left')
  assert.equal((settledMulti.header as { title: { content: string } }).title.content, 'Which release channel should I use?')

  const multiZh = renderSettledDomainLeadFeishuQuestionCard({
    question: multi as never,
    actionId: 'cq_settled_multi',
    language: 'zh',
    status: 'answered',
    answer: { id: 'q-choice', selected: ['A', 'C'] },
    answeredVia: 'feishu',
  })
  assert.equal(assertButtonlessReceipt(multiZh as Record<string, unknown>, 'zh multi-select answer'), '**已回答：** A、C')

  const custom = renderSettledDomainLeadFeishuQuestionCard({
    question: question({ header: '[DL-DECISION] Why?', question: 'Why keep this scope?', options: undefined }) as never,
    actionId: 'cq_custom', language: 'en', status: 'answered',
    answer: { id: 'q-choice', selected: [], custom: 'Because it is ready.' }, answeredVia: 'feishu',
  })
  assert.equal(assertButtonlessReceipt(custom as Record<string, unknown>, 'free-text answer'),
    '**Answered:** Because it is ready.', 'a free-text receipt shows the actual input text')
  assert.equal((custom.header as { title: { content: string } }).title.content, 'Why keep this scope?',
    'the receipt shows the question as well as the free-text answer')

  const customZh = renderSettledDomainLeadFeishuQuestionCard({
    question: question({ header: '[DL-DECISION] 为什么？', question: '为什么保留这个范围？', options: [] }) as never,
    actionId: 'cq_custom', language: 'zh', status: 'answered',
    answer: { id: 'q-choice', selected: [], custom: '因为第一版要稳定。' }, answeredVia: 'feishu',
  })
  assert.equal(assertButtonlessReceipt(customZh as Record<string, unknown>, 'zh free-text answer'),
    '**已回答：** 因为第一版要稳定。')

  const expired = renderSettledDomainLeadFeishuQuestionCard({
    question: q as never, actionId: 'cq_expired', language: 'zh', status: 'expired',
  })
  assert.equal(assertButtonlessReceipt(expired as Record<string, unknown>, 'zh expired receipt'),
    '**已失效：** 问题已取消或超时，未回答。', 'cancellation / timeout shows the unanswered expired state and no fabricated answer')
  assert.equal(JSON.stringify(expired).includes('One'), false)
  assert.equal(JSON.stringify(expired).includes('Two'), false)

  const expiredEn = renderSettledDomainLeadFeishuQuestionCard({
    question: q as never, actionId: 'cq_expired', language: 'en', status: 'expired',
  })
  assert.equal(assertButtonlessReceipt(expiredEn as Record<string, unknown>, 'en expired receipt'),
    '**Expired:** The question was cancelled or timed out; no answer was recorded.')
  assert.equal(JSON.stringify(expiredEn).includes('One'), false)
  assert.equal(JSON.stringify(expiredEn).includes('Two'), false)

  const skipped = renderSettledDomainLeadFeishuQuestionCard({
    question: q as never, actionId: 'cq_expired', language: 'en', status: 'answered',
    answer: { id: 'q-choice', selected: [] }, answeredVia: 'dsh',
  })
  assert.equal(assertButtonlessReceipt(skipped as Record<string, unknown>, 'answered without an answer'),
    '**Skipped:** No answer was recorded.', 'an empty answer is never turned into a fabricated option')
})

test('unmarked questions and non-Domain-Lead sessions never produce a Feishu card or replace next()', async () => {
  for (const [label, reqOverrides, depsOverrides] of [
    ['ordinary unmarked DL question', { questions: [question({ header: 'Clarification', question: 'Which tone?' })] }, {}],
    ['unmarked with marker only in body', { questions: [question({ header: undefined, question: 'Mention [DL-DECISION] here?' })] }, {}],
    ['no real DL binding', { questions: dlRequest().questions }, { isDomainLead: () => false }],
    ['not a DL session', { agent: { session: { id: OTHER_SESSION } } }, {}],
    ['ambiguous or failed binding read', { questions: dlRequest().questions }, { isDomainLead: async () => { throw new Error('store failed') } }],
    ['no by-message-id updater', { questions: dlRequest().questions }, { updateCard: undefined }],
    ['card consumer not ready', { questions: dlRequest().questions }, { isCardConsumerReady: () => false }],
    ['binding is not p2p', { questions: dlRequest().questions }, { binding: () => ({ ...BINDING, kind: 'group' as never }) }],
    ['multi-question batch with a marker', {
      questions: [dlRequest().questions[0], question({ id: 'q-2', header: '[DL-DECISION] Second?' })],
    }, {}],
  ] as [string, Record<string, unknown>, Partial<ControllerFeishuQuestionsDeps>][]) {
    const h = dlHarness(depsOverrides)
    const req = dlRequest(reqOverrides)
    const answerPromise = h.bridge.handleRequest(req as never, h.next as never)
    await tick()
    assert.equal(h.nextCalls(), 1, `${label}: next() called once`)
    assert.equal(h.sent.length, 0, `${label}: no Feishu card`)
    assert.equal(h.bridge.pendingCount(), 0, `${label}: no pending action`)
    assert.equal(req.signal, undefined, `${label}: signal left untouched`)
    h.dsh.resolve({ answers: [{ id: 'q-choice', selected: ['DSH answer'] }] })
    assert.deepEqual(await answerPromise, { answers: [{ id: 'q-choice', selected: ['DSH answer'] }] }, label)
  }
})

test('a marked DL question shows in DSH and Feishu; a Feishu click wins, cancels the DSH wait and turns the card into a button-less receipt', async () => {
  let nextCallsWhenSending = -1
  const h = dlHarness({
    sendCard: async (message) => {
      nextCallsWhenSending = h.nextCalls()
      h.sent.push(message)
      return { delivered: true, messageId: 'om_dl_question_1' }
    },
  })
  const { answer, send, buttons, req } = await startDual(h)
  assert.equal(h.nextCalls(), 1, 'the ordinary DSH answerer was started with next()')
  assert.equal(nextCallsWhenSending, 1, 'DSH already shows the native question when the Feishu card is sent')
  assert.equal(h.bridge.pendingCount(), 1)
  assert.notEqual(req.signal, undefined, 'downstream received a bridge-extended signal')
  const downstreamSignal = req.signal as AbortSignal
  assert.equal(downstreamSignal.aborted, false)
  assert.equal(send.chatId, CHAT)
  assert.equal(send.card.schema, '2.0')
  assert.equal((send.card.config as { width_mode: string }).width_mode, 'default')
  assert.match(markdownTexts(send.card as Record<string, unknown>)[0] ?? '', /Domain Lead/u)
  assert.equal(JSON.stringify(send.card).includes('Domain Lead (DL)'), true)
  assert.deepEqual(buttons.map(button => button.value.label), ['Finalise', 'Revise'])
  assert.equal(buttons.every(button => button.value.actionId === buttons[0]!.value.actionId), true)
  assert.equal(send.idempotencyKey.startsWith('sa-cq-'), true)

  const clicked = await h.bridge.handleEvent(clickEvent(buttons[0]!, {
    event_id: 'evt-dl-click-1', message_id: 'om_dl_question_1',
  }))
  assert.equal(clicked && 'outcome' in clicked ? clicked.outcome : undefined, 'answered')
  assert.deepEqual(await answer, { answers: [{ id: 'q-choice', selected: ['Finalise'] }] })
  assert.equal(downstreamSignal.aborted, true, 'the live DSH native question was cancelled after Feishu answered')
  assert.equal(h.bridge.pendingCount(), 0)
  assert.equal(h.updates.length, 1)
  assert.equal(h.updates[0]!.messageId, 'om_dl_question_1')
  assert.equal(h.updates[0]!.chatId, CHAT)
  assert.equal(buttonlessReceiptLine(h.updates[0]!.card, 'Feishu-first DL answer'), '**Answered:** Finalise')
  assert.equal((h.updates[0]!.card.header as { title: { content: string } }).title.content,
    'Finalise this requirement and start the run?')
  assert.equal(JSON.stringify(h.updates[0]!.card).includes('Revise'), false,
    'the receipt records only the winning answer, not the other offered options')

  // Duplicate / replayed clicks and a late DSH answer cannot take effect again.
  const duplicate = await h.bridge.handleEvent(clickEvent(buttons[1]!, { event_id: 'evt-dl-click-2' }))
  assert.equal(duplicate && 'outcome' in duplicate ? duplicate.outcome : undefined, 'ignored')
  const replay = await h.bridge.handleEvent(clickEvent(buttons[0]!, { event_id: 'evt-dl-click-1' }))
  assert.equal(replay && 'outcome' in replay ? replay.outcome : undefined, 'ignored')
  h.dsh.resolve({ answers: [{ id: 'q-choice', selected: ['Revise'] }] })
  await tick()
  assert.equal(h.updates.length, 1, 'the card was patched exactly once')
  assert.equal(h.bridge.pendingCount(), 0)
})

test('a DSH-first answer wins, is returned to DL, and patches the Feishu card by message_id to a button-less receipt', async () => {
  const h = dlHarness()
  const { answer, buttons, req } = await startDual(h)
  const downstreamSignal = req.signal as AbortSignal
  const dshAnswer = { answers: [{ id: 'q-choice', selected: ['Revise'] }] }
  h.dsh.resolve(dshAnswer)
  assert.deepEqual(await answer, dshAnswer)
  await tick()
  assert.equal(downstreamSignal.aborted, false, 'the winning DSH answer is not cancelled')
  assert.equal(h.updates.length, 1)
  assert.equal(h.updates[0]!.messageId, 'om_dl_question_1')
  assert.equal(buttonlessReceiptLine(h.updates[0]!.card, 'DSH-first DL answer'), '**Answered:** Revise')
  assert.equal(h.bridge.pendingCount(), 0)

  // A click after DSH settled is ignored; the DL answer and the card stay as-is.
  const late = await h.bridge.handleEvent(clickEvent(buttons[0]!, { event_id: 'evt-dl-late' }))
  assert.equal(late && 'outcome' in late ? late.outcome : undefined, 'ignored')
  assert.equal(h.updates.length, 1)
  assert.equal(markdownTexts(h.updates[0]!.card).at(-1), '**Answered:** Revise',
    'the late Feishu click does not replace the recorded DSH answer')
})

test('multi-select DL questions submit through the existing form callback and settle to a button-less receipt listing every choice', async () => {
  const h = dlHarness()
  const req = dlRequest({
    questions: [question({
      header: '[DL-DECISION] Which tickets are ready?',
      question: 'Select the tickets to finalise.',
      multiSelect: true,
      options: [{ label: 'T1' }, { label: 'T2' }, { label: 'T3' }],
    })],
  })
  const { answer, send } = await startDual(h, req)
  assert.equal((send.card.body as { elements: Record<string, unknown>[] }).elements.some(element => element.tag === 'form'), true)
  const checkers = formCheckers(send.card as Record<string, unknown>)
  assert.deepEqual(checkers.map(checker => checker.name), ['qopt_0', 'qopt_1', 'qopt_2'])
  const actionId = controllerFeishuQuestionActionIdFromCard(send.card)
  const submit = await h.bridge.handleEvent({
    type: 'card.action.trigger',
    event_id: 'evt-dl-form-1',
    chat_id: CHAT,
    action_tag: 'button',
    action_name: controllerFeishuQuestionSubmitName(actionId),
    form_value: JSON.stringify({ qopt_0: true, qopt_2: 'true' }),
  })
  assert.equal(submit && 'outcome' in submit ? submit.outcome : undefined, 'answered')
  assert.deepEqual(await answer, { answers: [{ id: 'q-choice', selected: ['T1', 'T3'] }] })
  await tick()
  assert.equal(h.updates.length, 1)
  assert.equal(buttonlessReceiptLine(h.updates[0]!.card, 'multi-select DL answer'), '**Answered:** T1, T3',
    'both selected labels are shown and every checker / submit control is gone')
  assert.equal(JSON.stringify(h.updates[0]!.card).includes('T2'), false, 'an unselected option is not shown as an answer')
})

/** The one actionId encoded by a DL card's submit name/buttons. */
function controllerFeishuQuestionActionIdFromCard(card: Record<string, unknown>): string {
  const body = card.body as { elements: Record<string, unknown>[] }
  const form = body.elements.find(element => element.tag === 'form') as { elements: Record<string, unknown>[] } | undefined
  if (form !== undefined) {
    const submit = form.elements.find(element => element.tag === 'button') as { name: string }
    assert.equal(submit.name.startsWith(CONTROLLER_FEISHU_QUESTION_SUBMIT_NAME_PREFIX), true)
    return submit.name.slice(CONTROLLER_FEISHU_QUESTION_SUBMIT_NAME_PREFIX.length)
  }
  return cardButtons(card)[0]!.value.actionId
}

test('an optionless DL decision accepts custom text only for the waiting DL question, then becomes a button-less receipt', async () => {
  const h = dlHarness()
  const req = dlRequest({
    questions: [question({
      header: '[DL-DECISION] Why this scope?',
      question: 'Explain the scope you want.',
      options: undefined,
    })],
  })
  const { answer, send } = await startDual(h, req)
  assert.equal(cardButtons(send.card).length, 0)
  assert.equal(markdownTexts(send.card as Record<string, unknown>).at(-1)?.includes('Feishu chat'), true)
  const baseInbound = { chatId: CHAT, messageId: 'om_text_1', text: 'Keep the API stable.', sessionId: SESSION, senderId: 'ou_owner' }
  assert.equal(await h.bridge.handleInboundText({ ...baseInbound, chatId: OTHER_CHAT }), false)
  assert.equal(await h.bridge.handleInboundText({ ...baseInbound, text: '   ' }), false)
  assert.equal(h.bridge.pendingCount(), 1)
  // The real inbound channel stamps the controller Session id (the ordinary
  // prompt target), not the Domain Lead Session that owns the question.
  assert.equal(await h.bridge.handleInboundText(baseInbound), true)
  assert.deepEqual(await answer, { answers: [{ id: 'q-choice', selected: [], custom: 'Keep the API stable.' }] })
  await tick()
  assert.equal(h.updates.length, 1)
  assert.equal(buttonlessReceiptLine(h.updates[0]!.card, 'custom DL answer'), '**Answered:** Keep the API stable.',
    'the free-text receipt shows the actual input text')
  assert.equal((h.updates[0]!.card.header as { title: { content: string } }).title.content, 'Explain the scope you want.')
  assert.equal(h.bridge.pendingCount(), 0)
  // A replay of the claimed message stays owned instead of becoming a new human turn.
  assert.equal(await h.bridge.handleInboundText(baseInbound), true)
  // A different ordinary message now flows through to the ordinary inbound path.
  assert.equal(await h.bridge.handleInboundText({ ...baseInbound, messageId: 'om_text_2', text: 'Ordinary chat' }), false)
  assert.equal(h.sent.length, 1)
})

test('text is not consumed for a DL question that does not accept custom (approval intent); its card still answers', async () => {
  const h = dlHarness()
  const req = dlRequest({
    questions: [question({
      header: '[DL-DECISION] Allow this run?',
      question: 'Allow the authorised run?',
      options: [{ label: 'Allow' }, { label: 'Deny' }],
      intent: { kind: 'approval', approve: 'Allow', reject: 'Deny' },
    })],
  })
  const { answer, buttons } = await startDual(h, req)
  assert.equal(await h.bridge.handleInboundText({
    chatId: CHAT, messageId: 'om_approval_text', text: 'yes', sessionId: SESSION,
  }), false, 'custom text falls through to the ordinary inbound path')
  assert.equal(h.bridge.pendingCount(), 1)
  const clicked = await h.bridge.handleEvent(clickEvent(buttons[0]!, { event_id: 'evt-dl-approval-1' }))
  assert.equal(clicked && 'outcome' in clicked ? clicked.outcome : undefined, 'answered')
  assert.deepEqual(await answer, { answers: [{ id: 'q-choice', selected: ['Allow'] }] })
})

test('timeout or cancellation of the DL question expires the Feishu card to an unanswered button-less receipt, rejects the wait and ignores late answers', async () => {
  const controller = new AbortController()
  const h = dlHarness()
  const req = dlRequest({ signal: controller.signal })
  const { answer, send, buttons, req: started } = await startDual(h, req)
  assert.notEqual(started.signal, controller.signal, 'downstream sees an extended signal that still follows the original')
  const downstreamSignal = started.signal as AbortSignal
  const reason = new Error('question timed out')
  const rejected = answer.catch((error: unknown) => error)
  controller.abort(reason)
  assert.equal(await rejected, reason)
  await tick()
  assert.equal(downstreamSignal.aborted, true)
  assert.equal(h.bridge.pendingCount(), 0)
  assert.equal(h.updates.length, 1)
  assert.equal(h.updates[0]!.messageId, 'om_dl_question_1')
  assert.equal(buttonlessReceiptLine(h.updates[0]!.card, 'expired DL card'),
    '**Expired:** The question was cancelled or timed out; no answer was recorded.')
  assert.equal(cardButtons(send.card).length, buttons.length)
  const late = await h.bridge.handleEvent(clickEvent(buttons[0]!, { event_id: 'evt-dl-after-abort' }))
  assert.equal(late && 'outcome' in late ? late.outcome : undefined, 'ignored')
  assert.equal(h.updates.length, 1)
})

test('disposing the bridge closes a waiting DL Feishu card and rejects its pending wait', async () => {
  const h = dlHarness()
  const { answer, req } = await startDual(h)
  const downstreamSignal = req.signal as AbortSignal
  const outcome = answer.catch((error: unknown) => error)
  h.bridge.dispose()
  const error = await outcome
  assert.ok(error instanceof Error)
  assert.match(error.message, /disposed/u)
  await tick()
  assert.equal(downstreamSignal.aborted, true)
  assert.equal(h.bridge.pendingCount(), 0)
  assert.equal(h.updates.length, 1)
  assert.equal(buttonlessReceiptLine(h.updates[0]!.card, 'disposed DL card'),
    '**Expired:** The question was cancelled or timed out; no answer was recorded.')
})

test('a failed card send or missing message_id leaves the DL question entirely to DSH without waiting on Feishu', async () => {
  for (const [label, sendCard, expectedWarning] of [
    ['send failed', async (message: ControllerFeishuQuestionCardMessage) => {
      dlSendSeen.push(message)
      return { delivered: false, code: 'command-failed', detail: 'lark-cli failed' }
    }, /sending the Domain Lead Feishu question card failed/u],
    ['delivered without message_id', async (message: ControllerFeishuQuestionCardMessage) => {
      dlSendSeen.push(message)
      return { delivered: true }
    }, /without a message_id/u],
  ] as [string, ControllerFeishuQuestionsDeps['sendCard'], RegExp][]) {
    dlSendSeen.length = 0
    const h = dlHarness({ sendCard })
    const req = dlRequest()
    const answerPromise = h.bridge.handleRequest(req as never, h.next as never)
    await tick()
    assert.equal(h.nextCalls(), 1, label)
    assert.equal(dlSendSeen.length, 1, label)
    assert.equal(h.bridge.pendingCount(), 0, label)
    assert.equal(h.updates.length, 0, label)
    assert.equal(h.warnings.some(warning => expectedWarning.test(warning)), true, `${label}: ${h.warnings.join(' | ')}`)
    h.dsh.resolve({ answers: [{ id: 'q-choice', selected: ['Finalise'] }] })
    assert.deepEqual(await answerPromise, { answers: [{ id: 'q-choice', selected: ['Finalise'] }] }, label)
    assert.equal(req.signal, undefined, label)
  }
})
const dlSendSeen: ControllerFeishuQuestionCardMessage[] = []

test('a card update failure is reported as a warning but never discards the winning DL answer', async () => {
  const h = dlHarness({
    updateCard: async () => ({ updated: false, code: 'command-failed', detail: 'patch rejected' }),
  })
  const { answer, buttons } = await startDual(h)
  const clicked = await h.bridge.handleEvent(clickEvent(buttons[0]!, { event_id: 'evt-dl-update-fail' }))
  assert.equal(clicked && 'outcome' in clicked ? clicked.outcome : undefined, 'answered')
  assert.deepEqual(await answer, { answers: [{ id: 'q-choice', selected: ['Finalise'] }] })
  await tick()
  assert.equal(h.warnings.some(warning => /updating the Domain Lead Feishu question card om_dl_question_1 failed: patch rejected/u.test(warning)), true)
})

test('settling one DL question updates only its own card once; other pending cards and earlier receipts are never batch-rewritten', async () => {
  const messageIds = ['om_dl_pending_a', 'om_dl_pending_b']
  const h = dlHarness({
    sendCard: async (message) => {
      h.sent.push(message)
      return { delivered: true, messageId: messageIds[h.sent.length - 1]! }
    },
  })
  const reqA = dlRequest({
    questions: [question({
      id: 'q-a',
      header: '[DL-DECISION] First choice',
      question: 'Which first option?',
      options: [{ label: 'Alpha' }, { label: 'Beta' }],
    })],
  })
  const reqB = dlRequest({
    questions: [question({
      id: 'q-b',
      header: '[DL-DECISION] Second choice',
      question: 'Which second option?',
      options: [{ label: 'Gamma' }, { label: 'Delta' }],
    })],
  })
  const answerA = h.bridge.handleRequest(reqA as never, h.next as never)
  const answerB = h.bridge.handleRequest(reqB as never, h.next as never)
  await tick()
  assert.equal(h.sent.length, 2)
  assert.equal(h.bridge.pendingCount(), 2)
  assert.equal(h.updates.length, 0, 'two still-pending cards are not rewritten')
  const buttonsA = cardButtons(h.sent[0]!.card)
  const buttonsB = cardButtons(h.sent[1]!.card)
  assert.deepEqual(buttonsA.map(button => button.value.questionId), ['q-a', 'q-a'])
  assert.deepEqual(buttonsB.map(button => button.value.questionId), ['q-b', 'q-b'])

  const clickedA = await h.bridge.handleEvent(clickEvent(buttonsA[0]!, { event_id: 'evt-dl-multi-card-a' }))
  assert.equal(clickedA && 'outcome' in clickedA ? clickedA.outcome : undefined, 'answered')
  assert.deepEqual(await answerA, { answers: [{ id: 'q-a', selected: ['Alpha'] }] })
  await tick()
  assert.equal(h.updates.length, 1, 'only the settled card is updated')
  assert.equal(h.updates[0]!.messageId, 'om_dl_pending_a')
  assert.equal(h.updates[0]!.chatId, CHAT)
  assert.equal(buttonlessReceiptLine(h.updates[0]!.card, 'first pending card receipt'), '**Answered:** Alpha')
  assert.equal((h.updates[0]!.card.header as { title: { content: string } }).title.content, 'Which first option?')
  assert.equal(JSON.stringify(h.updates[0]!.card).includes('Which second option?'), false)
  assert.equal(JSON.stringify(h.updates[0]!.card).includes('Gamma'), false)
  assert.equal(h.bridge.pendingCount(), 1, 'the other question stays pending')
  const firstReceipt = JSON.stringify(h.updates[0]!.card)

  // The other card is still active and answerable; its eventual settlement
  // updates only that card and leaves the first receipt byte-for-byte intact.
  const clickedB = await h.bridge.handleEvent(clickEvent(buttonsB[1]!, { event_id: 'evt-dl-multi-card-b' }))
  assert.equal(clickedB && 'outcome' in clickedB ? clickedB.outcome : undefined, 'answered')
  assert.deepEqual(await answerB, { answers: [{ id: 'q-b', selected: ['Delta'] }] })
  await tick()
  assert.equal(h.updates.length, 2)
  assert.equal(h.updates[1]!.messageId, 'om_dl_pending_b')
  assert.equal(buttonlessReceiptLine(h.updates[1]!.card, 'second pending card receipt'), '**Answered:** Delta')
  assert.equal(JSON.stringify(h.updates[0]!.card), firstReceipt, 'the earlier receipt was not rewritten')
  assert.equal(h.bridge.pendingCount(), 0)
  assert.equal(h.sent.length, 2, 'settlement never sends a replacement message')
})

test('same-tick DSH and Feishu answers settle once: only the side that claims first wins and patches', async () => {
  // DSH resolution and a click are both initiated in the same tick: whichever
  // claim wins, only that side is returned, patched and recorded.
  {
    const h = dlHarness()
    const { answer, buttons } = await startDual(h)
    h.dsh.resolve({ answers: [{ id: 'q-choice', selected: ['Revise'] }] })
    const clicked = await h.bridge.handleEvent(clickEvent(buttons[0]!, { event_id: 'evt-dl-race-dsh' }))
    const result = await answer
    const feishuWon = clicked && 'outcome' in clicked && clicked.outcome === 'answered'
    assert.deepEqual(result, {
      answers: [{ id: 'q-choice', selected: [feishuWon ? 'Finalise' : 'Revise'] }],
    })
    await tick()
    assert.equal(h.updates.length, 1)
    assert.equal(
      buttonlessReceiptLine(h.updates[0]!.card, 'same-tick race receipt'),
      feishuWon ? '**Answered:** Finalise' : '**Answered:** Revise',
      'only the side that claimed first is recorded on the receipt',
    )
    assert.equal(h.bridge.pendingCount(), 0)
  }
  // A click starts, then DSH resolves before the callback finishes its async checks: Feishu wins.
  {
    const h = dlHarness()
    const { answer, buttons } = await startDual(h)
    const clickPromise = h.bridge.handleEvent(clickEvent(buttons[0]!, { event_id: 'evt-dl-race-feishu' }))
    h.dsh.resolve({ answers: [{ id: 'q-choice', selected: ['Revise'] }] })
    const clicked = await clickPromise
    assert.equal(clicked && 'outcome' in clicked ? clicked.outcome : undefined, 'answered')
    assert.deepEqual(await answer, { answers: [{ id: 'q-choice', selected: ['Finalise'] }] })
    await tick()
    assert.equal(h.updates.length, 1)
    assert.equal(buttonlessReceiptLine(h.updates[0]!.card, 'Feishu race receipt'), '**Answered:** Finalise')
    assert.equal(h.bridge.pendingCount(), 0)
    // The losing DSH answer resolving later changed nothing.
    h.dsh.resolve({ answers: [{ id: 'q-choice', selected: ['Revise'] }] })
    await tick()
    assert.equal(h.updates.length, 1)
  }
})

test('a waiting controller question keeps matching its own inbound text first when a DL question also waits in the same chat', async () => {
  const h = dlHarness({ isFeishuTurn: sessionId => sessionId === SESSION })
  const controllerAnswer = h.bridge.handleRequest(request() as never, h.next as never)
  await tick()
  assert.equal(h.sent.length, 1)
  const dlAnswer = h.bridge.handleRequest(dlRequest({
    questions: [question({
      header: '[DL-DECISION] Explain the scope',
      question: 'What scope should the DL keep?',
      options: undefined,
    })],
  }) as never, h.next as never)
  await tick()
  assert.equal(h.nextCalls(), 1, 'only the DL question delegated to the ordinary DSH answerer')
  assert.equal(h.sent.length, 2)
  assert.equal(h.bridge.pendingCount(), 2)
  const base = { chatId: CHAT, text: 'controller custom first', sessionId: SESSION, senderId: 'ou_owner' }
  assert.equal(await h.bridge.handleInboundText({ ...base, messageId: 'om_both_1' }), true)
  assert.deepEqual(await controllerAnswer, {
    answers: [{ id: 'q-choice', selected: [], custom: 'controller custom first' }],
  })
  assert.equal(h.bridge.pendingCount(), 1)
  assert.equal(await h.bridge.handleInboundText({
    ...base, messageId: 'om_both_2', text: 'DL custom second',
  }), true)
  assert.deepEqual(await dlAnswer, {
    answers: [{ id: 'q-choice', selected: [], custom: 'DL custom second' }],
  })
  assert.equal(h.bridge.pendingCount(), 0)
})
