import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CONTROLLER_FEISHU_APPROVAL_ACTION_KIND,
  CONTROLLER_FEISHU_APPROVAL_CHOICES,
  controllerFeishuApprovalActionId,
  controllerFeishuApprovalIdempotencyKey,
  controllerFeishuApprovalOutcomeForChoice,
  controllerFeishuApprovalReasonText,
  controllerFeishuApprovalUnsupportedReason,
  createControllerFeishuApprovalBridge,
  isSupportedControllerFeishuApproval,
  parseControllerFeishuApprovalCallback,
  renderControllerFeishuApprovalCard,
} from '../src/controller-feishu-approvals.js'
import type {
  ControllerFeishuApprovalBridge,
  ControllerFeishuApprovalCallbackOutcome,
  ControllerFeishuApprovalCardMessage,
  ControllerFeishuApprovalNext,
  ControllerFeishuApprovalOutcome,
  ControllerFeishuApprovalRequest,
  ControllerFeishuApprovalsDeps,
} from '../src/controller-feishu-approvals.js'
import { composeCardCallbackHandlers } from '../src/controller-feishu-questions.js'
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

function approvalRequest(overrides: Record<string, unknown> = {}): ControllerFeishuApprovalRequest {
  return {
    agent: { session: { id: SESSION } },
    toolName: 'bash',
    reason: 'Run a shell command in the workspace.',
    displayReason: {
      en: 'Run a shell command in the workspace.',
      zh: '在工作区运行一个 shell 命令。',
    },
    ...overrides,
  } as unknown as ControllerFeishuApprovalRequest
}

function nextSpy(result: ControllerFeishuApprovalOutcome = 'unavailable') {
  let calls = 0
  const next: ControllerFeishuApprovalNext = async () => {
    calls += 1
    return result
  }
  return { next, calls: () => calls }
}

function tick(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

interface Harness {
  bridge: ControllerFeishuApprovalBridge
  sent: ControllerFeishuApprovalCardMessage[]
  next: ControllerFeishuApprovalNext
  nextCalls: () => number
  deps: ControllerFeishuApprovalsDeps
}

function harness(overrides: Partial<ControllerFeishuApprovalsDeps> = {}): Harness {
  const sent: ControllerFeishuApprovalCardMessage[] = []
  const nextState = nextSpy()
  const deps: ControllerFeishuApprovalsDeps = {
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
    bridge: createControllerFeishuApprovalBridge(deps),
    sent,
    next: nextState.next,
    nextCalls: nextState.calls,
    deps,
  }
}

interface ApprovalCardButtonValue {
  kind: string
  actionId: string
  choice: string
}

interface CardButton {
  tag: string
  text: { tag: string; content: string }
  type: string
  width?: string
  behaviors: { type: string; value: ApprovalCardButtonValue }[]
}

/** The callback value a Card 2.0 button carries in its single behavior. */
function buttonValue(button: CardButton): ApprovalCardButtonValue {
  const behavior = button.behaviors[0]
  assert.ok(behavior, 'the card button carries a callback behavior')
  assert.equal(behavior.type, 'callback')
  return behavior.value
}

/** Every button of a rendered approval card, in card element order. */
function cardButtons(card: Record<string, unknown>): CardButton[] {
  const body = card.body as { elements?: Record<string, unknown>[] } | undefined
  const elements = body?.elements
  assert.ok(Array.isArray(elements), 'the approval card is Card 2.0 with body.elements')
  return elements
    .filter(element => element.tag === 'column_set')
    .flatMap(element => (element.columns as Record<string, unknown>[])
      .flatMap(column => column.elements as CardButton[]))
}

function clickEvent(value: unknown, overrides: Record<string, unknown> = {}) {
  return {
    type: 'card.action.trigger',
    event_id: 'evt-approval-1',
    operator_id: 'ou_bound_owner',
    chat_id: CHAT,
    message_id: 'om_approval_card',
    action_tag: 'button',
    action_value: JSON.stringify(value),
    ...overrides,
  }
}

/** Start handleRequest, wait for its sent card, and return everything. */
async function startApproval(h: Harness, request = approvalRequest()) {
  const outcome = h.bridge.handleRequest(request, h.next)
  await tick()
  const send = h.sent.at(-1)
  assert.ok(send, 'an approval card was sent')
  return { outcome, send, buttons: cardButtons(send.card) }
}

/* -------------------------------------------------------------------------- */
/* Support check and pure rendering                                           */
/* -------------------------------------------------------------------------- */

test('only a request with a displayable tool name is supported', () => {
  assert.equal(isSupportedControllerFeishuApproval(approvalRequest()), true)
  assert.equal(controllerFeishuApprovalUnsupportedReason(approvalRequest()), undefined)
  assert.equal(controllerFeishuApprovalUnsupportedReason(approvalRequest({ toolName: '   ' })), 'no-tool-name')
  assert.equal(controllerFeishuApprovalUnsupportedReason(approvalRequest({ toolName: undefined })), 'no-tool-name')
})

test('a rendered approval card shows the tool and displayReason and offers only Allow once and Reject', () => {
  const actionId = controllerFeishuApprovalActionId()
  assert.match(actionId, /^ca_[0-9a-f]{32}$/u)
  const rendered = renderControllerFeishuApprovalCard({
    request: approvalRequest({ reason: 'RAW ASKER REASON' }),
    actionId,
    language: 'en',
  })
  const card = rendered.card
  const text = JSON.stringify(card)
  assert.ok(text.includes('bash'), 'the card names the tool')
  assert.ok(text.includes('Run a shell command in the workspace.'), 'the card shows the readable displayReason')
  assert.equal(text.includes('RAW ASKER REASON'), false, 'displayReason wins over the plain reason')
  const title = (card.header as { title: { content: string } }).title.content
  assert.equal(title, 'The controller is waiting for your approval')
  assert.equal(card.schema, '2.0')
  assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' })
  assert.equal('elements' in card, false, 'Card 2.0 puts its elements in body.elements')
  const body = card.body as { elements: Record<string, unknown>[] }
  assert.deepEqual(body.elements.map(element => element.tag), ['markdown', 'markdown', 'column_set', 'markdown'])
  assert.equal(body.elements[0]!.content, '**Tool:** bash')
  assert.equal(body.elements[1]!.content, '**Reason:** Run a shell command in the workspace.')
  const row = body.elements[2] as { flex_mode: string; columns: Array<Record<string, unknown>> }
  assert.equal(row.flex_mode, 'none')
  assert.equal(row.columns.length, 2, 'both choices share one two-column row')
  for (const column of row.columns) {
    assert.equal(column.tag, 'column')
    assert.equal(column.width, 'weighted')
    assert.equal(column.weight, 1)
  }
  const buttons = cardButtons(card)
  assert.equal(buttons.length, 2, 'exactly two choices are offered')
  assert.deepEqual(buttons.map(button => button.text.content), ['Allow once', 'Reject'])
  assert.deepEqual(buttons.map(button => button.type), ['primary', 'default'])
  assert.deepEqual(buttons.map(button => button.width), ['fill', 'fill'])
  assert.deepEqual(buttons.map(button => buttonValue(button).choice), [...CONTROLLER_FEISHU_APPROVAL_CHOICES])
  for (const button of buttons) {
    assert.equal(button.tag, 'button')
    assert.equal('value' in button, false, 'Card 2.0 carries the callback in behaviors, not a top-level value')
    assert.equal(button.behaviors.length, 1)
    assert.equal(button.behaviors[0]!.type, 'callback')
    assert.equal(buttonValue(button).kind, CONTROLLER_FEISHU_APPROVAL_ACTION_KIND)
    assert.equal(buttonValue(button).actionId, actionId)
    assert.equal(JSON.stringify(buttonValue(button)).includes('always'), false)
  }
  assert.equal(text.toLowerCase().includes('always'), false)
  assert.equal(text.toLowerCase().includes('permanent'), false)
  assert.equal(text.includes('永久'), false)
  assert.deepEqual(rendered.buttons.map(button => button.choice), ['allow-once', 'reject'])
  assert.equal(controllerFeishuApprovalOutcomeForChoice('allow-once'), 'allowed-once')
  assert.equal(controllerFeishuApprovalOutcomeForChoice('reject'), 'rejected')
})

test('the Chinese card uses the Chinese copy and Chinese displayReason', () => {
  const actionId = controllerFeishuApprovalActionId()
  const rendered = renderControllerFeishuApprovalCard({
    request: approvalRequest({ reason: 'RAW ASKER REASON' }),
    actionId,
    language: 'zh',
  })
  const text = JSON.stringify(rendered.card)
  assert.ok(text.includes('在工作区运行一个 shell 命令。'))
  assert.equal(text.includes('RAW ASKER REASON'), false)
  assert.deepEqual(cardButtons(rendered.card).map(button => button.text.content), ['允许一次', '拒绝'])
})

test('the readable reason prefers displayReason for the host language, then English, then reason', () => {
  assert.equal(
    controllerFeishuApprovalReasonText(approvalRequest(), 'zh'),
    '在工作区运行一个 shell 命令。',
  )
  assert.equal(
    controllerFeishuApprovalReasonText(approvalRequest(), 'en'),
    'Run a shell command in the workspace.',
  )
  assert.equal(
    controllerFeishuApprovalReasonText(
      approvalRequest({ displayReason: { en: 'English fallback' }, reason: 'plain reason' }),
      'zh',
    ),
    'English fallback',
  )
  assert.equal(
    controllerFeishuApprovalReasonText(
      approvalRequest({ displayReason: { en: '', zh: '中文备用' }, reason: 'plain reason' }),
      'zh',
    ),
    '中文备用',
  )
  assert.equal(
    controllerFeishuApprovalReasonText(
      approvalRequest({ displayReason: { en: '', ja: '日本語の理由' }, reason: 'plain reason' }),
      'en',
    ),
    '日本語の理由',
  )
  assert.equal(
    controllerFeishuApprovalReasonText(
      approvalRequest({ displayReason: undefined, reason: 'plain as-asked reason' }),
      'zh',
    ),
    'plain as-asked reason',
  )
  assert.equal(
    controllerFeishuApprovalReasonText(approvalRequest({ displayReason: undefined, reason: '   ' }), 'en'),
    'No reason was provided.',
  )
  assert.equal(
    controllerFeishuApprovalReasonText(approvalRequest({ displayReason: undefined, reason: undefined }), 'zh'),
    '未提供原因。',
  )
})

test('the actionId idempotency key is stable, short enough and distinct per action', () => {
  const a = controllerFeishuApprovalIdempotencyKey('ca_a')
  assert.equal(a, controllerFeishuApprovalIdempotencyKey('ca_a'))
  assert.notEqual(a, controllerFeishuApprovalIdempotencyKey('ca_b'))
  assert.ok(a.length <= 50)
})

test('callback parsing recognizes this action kind and delegates every other shape', () => {
  const actionId = controllerFeishuApprovalActionId()
  const value = {
    kind: CONTROLLER_FEISHU_APPROVAL_ACTION_KIND,
    actionId,
    choice: 'allow-once',
  }

  const parsed = parseControllerFeishuApprovalCallback(clickEvent(value))
  assert.equal(parsed.kind, 'match')
  if (parsed.kind === 'match') {
    assert.equal(parsed.event.actionId, actionId)
    assert.equal(parsed.event.choice, 'allow-once')
    assert.equal(parsed.event.chatId, CHAT)
    assert.equal(parsed.event.eventId, 'evt-approval-1')
    assert.equal(parsed.event.operatorId, 'ou_bound_owner')
  }

  // An object action_value (already parsed) is accepted too.
  const objectValue = parseControllerFeishuApprovalCallback({
    ...clickEvent(value),
    action_value: value,
  })
  assert.equal(objectValue.kind, 'match')

  // A needs-human callback or a controller-question callback is not ours.
  assert.equal(parseControllerFeishuApprovalCallback({
    type: 'card.action.trigger',
    event_id: 'evt-needs',
    operator_id: 'ou_owner',
    chat_id: CHAT,
    action_tag: 'button',
    action_value: JSON.stringify({ kind: 'superagent-needs-human', actionId: 'nh_x', choice: 'act' }),
  }).kind, 'other')
  assert.equal(parseControllerFeishuApprovalCallback({
    type: 'card.action.trigger',
    event_id: 'evt-question',
    operator_id: 'ou_owner',
    chat_id: CHAT,
    action_tag: 'button',
    action_value: JSON.stringify({
      kind: 'superagent-controller-question',
      actionId: 'cq_x',
      questionId: 'q',
      label: 'Stable',
    }),
  }).kind, 'other')

  // Unrelated event types and payloads are not ours either.
  assert.equal(parseControllerFeishuApprovalCallback({ type: 'im.message.receive_v1' }).kind, 'other')
  assert.equal(parseControllerFeishuApprovalCallback(null).kind, 'other')

  // A callback of our kind that is missing a field or offers an unsupported
  // choice is invalid, never "other".
  assert.equal(parseControllerFeishuApprovalCallback({ ...clickEvent(value), event_id: '' }).kind, 'invalid')
  assert.equal(parseControllerFeishuApprovalCallback({
    ...clickEvent(value),
    action_value: JSON.stringify({ ...value, choice: 'always-allow' }),
  }).kind, 'invalid')
  assert.equal(parseControllerFeishuApprovalCallback({
    ...clickEvent(value),
    action_tag: 'menu',
  }).kind, 'invalid')
})

/* -------------------------------------------------------------------------- */
/* Takeover conditions                                                        */
/* -------------------------------------------------------------------------- */

test('a Feishu turn of the controller takes the approval over and Allow once resolves allowed-once', async () => {
  const h = harness()
  const { outcome, send, buttons } = await startApproval(h)
  assert.equal(h.nextCalls(), 0, 'the takeover did not call next()')
  assert.equal(h.bridge.pendingCount(), 1)
  assert.equal(send.chatId, CHAT)
  assert.ok(send.text.includes('bash'))
  const actionId = buttonValue(buttons[0]!).actionId
  assert.equal(actionId, buttonValue(buttons[1]!).actionId)
  assert.equal(send.idempotencyKey, controllerFeishuApprovalIdempotencyKey(actionId))

  const event = await h.bridge.handleEvent(clickEvent(buttonValue(buttons[0]!)))
  assert.equal(event?.outcome, 'decided')
  if (event?.outcome === 'decided') {
    assert.equal(event.choice, 'allow-once')
    assert.equal(event.decision, 'allowed-once')
  }
  assert.equal(await outcome, 'allowed-once')
  assert.equal(h.bridge.pendingCount(), 0)
  assert.equal(h.nextCalls(), 0)
})

test('Reject maps back to the rejected ApprovalOutcome', async () => {
  const h = harness()
  const { outcome, buttons } = await startApproval(h)
  const event = await h.bridge.handleEvent(clickEvent(buttonValue(buttons[1]!)))
  assert.equal(event?.outcome, 'decided')
  if (event?.outcome === 'decided') {
    assert.equal(event.choice, 'reject')
    assert.equal(event.decision, 'rejected')
  }
  assert.equal(await outcome, 'rejected')
  assert.equal(h.bridge.pendingCount(), 0)
  assert.equal(h.nextCalls(), 0)
})

test('every non-Feishu origin, unbound state, unready consumer and unsupported request calls next()', async () => {
  const cases: Array<[string, () => Harness, Record<string, unknown>]> = [
    ['no agent', () => harness(), { agent: undefined }],
    ['a DSH-origin turn', () => harness({ isFeishuTurn: () => false }), {}],
    ['another session', () => harness({ controllerSessionId: () => OTHER_SESSION }), {}],
    ['no controller session', () => harness({ controllerSessionId: () => undefined }), {}],
    ['a throwing controller reader', () => harness({ controllerSessionId: () => { throw new Error('no file') } }), {}],
    ['no binding', () => harness({ binding: () => undefined }), {}],
    ['a non-p2p binding', () => harness({
      binding: () => ({ ...BINDING, kind: 'group' }) as unknown as typeof BINDING,
    }), {}],
    ['a blank binding chat', () => harness({
      binding: () => ({ ...BINDING, conversation: { chatId: '   ' } }),
    }), {}],
    ['a throwing binding reader', () => harness({ binding: () => { throw new Error('bad binding') } }), {}],
    ['an unready card consumer', () => harness({ isCardConsumerReady: () => false }), {}],
    ['no tool name', () => harness(), { toolName: '   ' }],
  ]
  for (const [label, make, overrides] of cases) {
    const h = make()
    const called = nextSpy('unavailable')
    const result = await h.bridge.handleRequest(approvalRequest(overrides), called.next)
    assert.equal(called.calls(), 1, `${label}: next() was called once`)
    assert.equal(result, 'unavailable', `${label}: the DSH outcome is returned unchanged`)
    assert.equal(h.sent.length, 0, `${label}: no card was sent`)
    assert.equal(h.bridge.pendingCount(), 0, `${label}: nothing is left pending`)
  }
})

test('an already aborted request resolves cancelled without sending a card or delegating', async () => {
  const h = harness()
  const called = nextSpy('allowed-once')
  const result = await h.bridge.handleRequest(
    approvalRequest({ signal: AbortSignal.abort(new Error('approval timed out')) }),
    called.next,
  )
  assert.equal(result, 'cancelled')
  assert.equal(called.calls(), 0)
  assert.equal(h.sent.length, 0)
  assert.equal(h.bridge.pendingCount(), 0)
})

test('a failed card send calls next() instead of hanging or auto-allowing', async () => {
  const h = harness({
    sendCard: async () => ({ delivered: false, code: 'chat-not-allowed', detail: 'refused' }),
  })
  const called = nextSpy('unavailable')
  const result = await h.bridge.handleRequest(approvalRequest(), called.next)
  assert.equal(result, 'unavailable')
  assert.equal(called.calls(), 1)
  assert.equal(h.bridge.pendingCount(), 0)
})

test('a throwing card sender also hands the approval back to DSH', async () => {
  const h = harness({
    sendCard: async () => {
      throw new Error('lark-cli exploded')
    },
  })
  const called = nextSpy('unavailable')
  await h.bridge.handleRequest(approvalRequest(), called.next)
  assert.equal(called.calls(), 1)
  assert.equal(h.bridge.pendingCount(), 0)
})

test('a late click after a failed send is ignored and can never approve', async () => {
  const sent: ControllerFeishuApprovalCardMessage[] = []
  const h = harness({
    sendCard: async (message) => {
      sent.push(message)
      return { delivered: false, code: 'command-failed', detail: 'send failed' }
    },
  })
  const called = nextSpy('unavailable')
  const result = await h.bridge.handleRequest(approvalRequest(), called.next)
  assert.equal(result, 'unavailable')
  const buttons = cardButtons(sent[0]!.card)
  const late = await h.bridge.handleEvent(clickEvent(buttonValue(buttons[0]!)))
  assert.equal(late?.outcome, 'ignored')
  assert.equal((late as { reason: string }).reason, 'action-already-consumed')
  assert.equal(h.bridge.pendingCount(), 0)
})

/* -------------------------------------------------------------------------- */
/* Callback validation, duplicate callbacks and invalidation                  */
/* -------------------------------------------------------------------------- */

test('a click from a chat that is not the bound p2p is ignored and the approval stays answerable', async () => {
  const h = harness()
  const { outcome, buttons } = await startApproval(h)
  const before = await h.bridge.handleEvent(clickEvent(buttonValue(buttons[0]!), { chat_id: OTHER_CHAT }))
  assert.equal(before?.outcome, 'ignored')
  assert.equal((before as { reason: string }).reason, 'chat-not-bound-p2p')
  assert.equal(h.bridge.pendingCount(), 1)

  // Once the binding is gone (unbind) even the old chat's click is refused.
  let current: typeof BINDING | undefined = BINDING
  const h2 = harness({ binding: () => current })
  const started = await startApproval(h2)
  current = undefined
  const unbind = await h2.bridge.handleEvent(clickEvent(buttonValue(started.buttons[0]!)))
  assert.equal(unbind?.outcome, 'ignored')
  assert.equal((unbind as { reason: string }).reason, 'no-binding')
  assert.equal(h2.bridge.pendingCount(), 1)

  // The bound click still answers exactly once.
  const ok = await h.bridge.handleEvent(clickEvent(buttonValue(buttons[1]!)))
  assert.equal(ok?.outcome, 'decided')
  assert.equal(await outcome, 'rejected')
})

test('a duplicate event or a second click on a consumed action never decides twice', async () => {
  const h = harness()
  const { outcome, buttons } = await startApproval(h)
  let resolutions = 0
  void outcome.then(() => { resolutions += 1 })

  const decided = await h.bridge.handleEvent(clickEvent(buttonValue(buttons[0]!)))
  assert.equal(decided?.outcome, 'decided')
  assert.equal(await outcome, 'allowed-once')
  assert.equal(resolutions, 1)

  const replay = await h.bridge.handleEvent(clickEvent(buttonValue(buttons[0]!)))
  assert.equal(replay?.outcome, 'ignored')
  assert.equal((replay as { reason: string }).reason, 'event-already-consumed')

  const secondClick = await h.bridge.handleEvent(clickEvent(buttonValue(buttons[1]!), { event_id: 'evt-approval-2' }))
  assert.equal(secondClick?.outcome, 'ignored')
  assert.equal((secondClick as { reason: string }).reason, 'action-already-consumed')
  assert.equal(resolutions, 1)
  assert.equal(h.bridge.pendingCount(), 0)
})

test('clicks with an unknown action, an unsupported choice or a wrong shape are ignored without consuming the action', async () => {
  const h = harness()
  const { outcome, buttons } = await startApproval(h)

  const unknown = await h.bridge.handleEvent(clickEvent({
    ...buttonValue(buttons[0]!),
    actionId: 'ca_unknown',
  }, { event_id: 'evt-unknown' }))
  assert.equal(unknown?.outcome, 'ignored')
  assert.equal((unknown as { reason: string }).reason, 'unknown-action')

  const badChoice = await h.bridge.handleEvent(clickEvent({
    ...buttonValue(buttons[0]!),
    choice: 'always-allow',
  }, { event_id: 'evt-bad-choice' }))
  assert.equal(badChoice?.outcome, 'ignored')
  assert.equal((badChoice as { reason: string }).reason, 'action_value has an unsupported approval choice')

  const notOurs = await h.bridge.handleEvent({
    type: 'card.action.trigger',
    event_id: 'evt-needs',
    chat_id: CHAT,
    action_tag: 'button',
    action_value: JSON.stringify({ kind: 'superagent-needs-human', actionId: 'nh_x', choice: 'act' }),
  })
  assert.equal(notOurs, undefined, 'a needs-human callback is left to the next handler')

  // None of the rejected clicks consumed the action.
  assert.equal(h.bridge.pendingCount(), 1)
  const ok = await h.bridge.handleEvent(clickEvent(buttonValue(buttons[0]!), { event_id: 'evt-valid' }))
  assert.equal(ok?.outcome, 'decided')
  assert.equal(await outcome, 'allowed-once')
})

test('an aborting request signal invalidates the pending card and refuses a late click', async () => {
  const controller = new AbortController()
  const h = harness()
  const outcome = h.bridge.handleRequest(
    approvalRequest({ signal: controller.signal }),
    h.next,
  )
  await tick()
  assert.equal(h.bridge.pendingCount(), 1)
  const buttons = cardButtons(h.sent[0]!.card)

  controller.abort(new Error('the approval timed out'))
  assert.equal(await outcome, 'cancelled')
  assert.equal(h.bridge.pendingCount(), 0)

  const late = await h.bridge.handleEvent(clickEvent(buttonValue(buttons[0]!), { event_id: 'evt-late' }))
  assert.equal(late?.outcome, 'ignored')
  assert.equal((late as { reason: string }).reason, 'action-already-consumed')
  assert.equal(h.nextCalls(), 0)
})

test('dispose resolves the pending approval with the fail-closed unavailable outcome', async () => {
  const h = harness()
  const { outcome, buttons } = await startApproval(h)
  assert.equal(h.bridge.pendingCount(), 1)
  h.bridge.dispose()
  assert.equal(await outcome, 'unavailable')
  assert.equal(h.bridge.pendingCount(), 0)
  const late = await h.bridge.handleEvent(clickEvent(buttonValue(buttons[0]!)))
  assert.equal(late?.outcome, 'ignored')
  assert.equal(h.nextCalls(), 0)
})

test('two concurrent approvals get distinct actionIds and independent outcomes', async () => {
  const h = harness()
  const first = h.bridge.handleRequest(approvalRequest({ toolName: 'bash' }), h.next)
  await tick()
  const second = h.bridge.handleRequest(approvalRequest({ toolName: 'write_file' }), h.next)
  await tick()
  assert.equal(h.sent.length, 2)
  const firstButtons = cardButtons(h.sent[0]!.card)
  const secondButtons = cardButtons(h.sent[1]!.card)
  assert.notEqual(buttonValue(firstButtons[0]!).actionId, buttonValue(secondButtons[0]!).actionId)
  assert.equal(h.bridge.pendingCount(), 2)

  await h.bridge.handleEvent(clickEvent(buttonValue(secondButtons[1]!), { event_id: 'evt-second' }))
  assert.equal(await second, 'rejected')
  assert.equal(h.bridge.pendingCount(), 1)

  await h.bridge.handleEvent(clickEvent(buttonValue(firstButtons[0]!), { event_id: 'evt-first' }))
  assert.equal(await first, 'allowed-once')
  assert.equal(h.bridge.pendingCount(), 0)
})

/* -------------------------------------------------------------------------- */
/* Handler composition                                                        */
/* -------------------------------------------------------------------------- */

test('the composed handler gives approval callbacks to the bridge and keeps needs-human callbacks for the old handler', async () => {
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

  const { outcome, buttons } = await startApproval(h)
  const decided = await composed.handleEvent(clickEvent(buttonValue(buttons[0]!), { event_id: 'evt-approval-composed' }))
  assert.equal(decided.outcome, 'decided')
  assert.equal(await outcome, 'allowed-once')
  assert.equal(seen.length, 1, 'the needs-human handler never sees a controller-approval callback')

  // An ignored approval-shaped callback is still owned by the bridge and is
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
  const { buttons: buttons2 } = await startApproval(h2)
  const ignored = await composed2.handleEvent(clickEvent(buttonValue(buttons2[0]!), { chat_id: OTHER_CHAT }))
  assert.equal(ignored.outcome, 'ignored')
  assert.deepEqual(seen2, [], 'an owned approval callback does not fall through to needs-human')
})

test('the bridge does not answer another handler\'s callback through the approval callback type', async () => {
  const h = harness()
  const result: ControllerFeishuApprovalCallbackOutcome | undefined = await h.bridge.handleEvent(null)
  assert.equal(result, undefined)
})
