import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AskUserQuestionAnswer } from '@deepseek-ai/dsh-user-questions'
import {
  CONTROLLER_FEISHU_QUESTION_ACTION_KIND,
  composeCardCallbackHandlers,
  controllerFeishuQuestionActionId,
  controllerFeishuQuestionIdempotencyKey,
  controllerFeishuQuestionUnsupportedReason,
  createControllerFeishuQuestionBridge,
  isSupportedControllerFeishuQuestion,
  parseControllerFeishuQuestionCallback,
  renderControllerFeishuQuestionCard,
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
  value: { kind: string; actionId: string; questionId: string; label: string }
}

/** Every option button of a rendered card, in card element order. */
function cardButtons(card: Record<string, unknown>): CardButton[] {
  const elements = card.elements as Record<string, unknown>[]
  return elements
    .filter(element => element.tag === 'action')
    .flatMap(element => element.actions as CardButton[])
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

test('only a single, single-select question with options and no intent is supported', () => {
  assert.equal(isSupportedControllerFeishuQuestion([question() as never]), true)
  assert.equal(controllerFeishuQuestionUnsupportedReason([question() as never]), undefined)
  assert.equal(controllerFeishuQuestionUnsupportedReason([]), 'no-questions')
  assert.equal(
    controllerFeishuQuestionUnsupportedReason([question() as never, question({ id: 'q-2' }) as never]),
    'multiple-questions',
  )
  assert.equal(controllerFeishuQuestionUnsupportedReason([question({ multiSelect: true }) as never]), 'multi-select')
  assert.equal(controllerFeishuQuestionUnsupportedReason([question({ options: undefined }) as never]), 'no-options')
  assert.equal(controllerFeishuQuestionUnsupportedReason([question({ options: [] }) as never]), 'no-options')
  assert.equal(
    controllerFeishuQuestionUnsupportedReason([question({ intent: { kind: 'plan-review', approve: 'Stable' } }) as never]),
    'intent-unsupported',
  )
  assert.equal(
    controllerFeishuQuestionUnsupportedReason([question({ options: [{ label: 'Same' }, { label: 'Same' }] }) as never]),
    'duplicate-option-labels',
  )
  assert.equal(
    controllerFeishuQuestionUnsupportedReason([question({ options: [{ label: '  ' }] }) as never]),
    'invalid-option-label',
  )
})

test('a rendered question card encodes one button per option with the raw label and one actionId', () => {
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
  const elements = card.elements as Record<string, unknown>[]
  assert.equal((card.header as { title: { content: string } }).title.content, 'Release channel')
  assert.equal(elements.some(element => element.tag === 'markdown' && element.content === 'Which release channel?'), true)
  assert.equal(elements.some(element => element.tag === 'markdown' && element.content === 'The current env supports both.'), true)
  const buttons = cardButtons(card)
  assert.deepEqual(buttons.map(button => button.text.content), ['Stable', 'Canary'])
  for (const button of buttons) {
    assert.equal(button.value.kind, CONTROLLER_FEISHU_QUESTION_ACTION_KIND)
    assert.equal(button.value.actionId, actionId)
    assert.equal(button.value.questionId, 'q-choice')
    assert.equal(button.value.label, button.text.content)
  }
  assert.deepEqual(rendered.buttons.map(button => button.label), ['Stable', 'Canary'])
  assert.equal(JSON.stringify(card).includes('superagent-needs-human'), false)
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

test('multi-select, no options, multiple questions and special intents are handed back to DSH', async () => {
  const unsupported: Array<[string, Question[]]> = [
    ['multi-select', [question({ multiSelect: true }) as never]],
    ['no options', [question({ options: undefined }) as never]],
    ['multiple questions', [question() as never, question({ id: 'q-two' }) as never]],
    ['plan-review intent', [question({ intent: { kind: 'plan-review', approve: 'Stable' } }) as never]],
    ['approval intent', [question({ intent: { kind: 'approval', approve: 'Stable', reject: 'Canary' } }) as never]],
  ]
  for (const [label, questions] of unsupported) {
    const h = harness()
    const called = nextSpy()
    await h.bridge.handleRequest(
      { questions, agent: { session: { id: SESSION } } } as never,
      called.next as never,
    )
    assert.equal(called.calls(), 1, `${label}: next() called`)
    assert.equal(h.sent.length, 0, `${label}: no card sent`)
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
