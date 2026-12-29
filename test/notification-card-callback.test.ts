import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { PassThrough } from 'node:stream'
import type { NotifyEvent, NotifyEventTicket } from '../src/notification-events.js'
import type { FeishuCardJson } from '../src/notification-card.js'
import {
  NEEDS_HUMAN_CARD_ACTION_KIND,
  renderNeedsHumanCard,
} from '../src/notification-card.js'
import {
  buildNeedsHumanCardChoiceMessage,
  createNeedsHumanCardCallbackConsumer,
  createNeedsHumanCardCallbackHandler,
  parseNeedsHumanCardCallback,
  renderNeedsHumanCardSelected,
} from '../src/notification-card-callback.js'
import type {
  NeedsHumanCardPromptRequest,
  NeedsHumanCardUpdateResult,
} from '../src/notification-card-callback.js'
import {
  NEEDS_HUMAN_CARD_ACTION_TTL_MS,
} from '../src/notification-card.js'
import {
  NotificationStore,
  recordNotificationCardActions,
} from '../src/notification-store.js'
import type {
  NotificationCardActionRecord,
  NotificationCardChoice,
} from '../src/notification-store.js'

const FEATURE = 'demo'
const CHAT = 'oc_demo_chat'
const OTHER_CHAT = 'oc_other_chat'
const OPERATOR = 'ou_operator_1'
const NOW = Date.parse('2026-12-29T10:00:00.000Z')

function ticket(overrides: Partial<NotifyEventTicket> = {}): NotifyEventTicket {
  return {
    id: '01-first',
    title: 'First ticket',
    execution: 'blocked',
    ...overrides,
  }
}

function needsHumanEvent(overrides: Partial<NotifyEvent> = {}): NotifyEvent {
  return {
    kind: 'run.needs-human',
    workspace: '/workspace/demo',
    feature: FEATURE,
    stateVersion: 'needs-human:01-first@blocked#1',
    tickets: [ticket()],
    ...overrides,
  }
}

interface UpdateCall {
  token: string
  card: FeishuCardJson
  operatorId: string
}

interface Harness {
  root: string
  store: NotificationStore
  warnings: string[]
  prompts: NeedsHumanCardPromptRequest[]
  updates: UpdateCall[]
  actions: NotificationCardActionRecord[]
  handle: (raw: unknown) => Promise<Awaited<ReturnType<ReturnType<typeof createNeedsHumanCardCallbackHandler>['handleEvent']>>>
  callback: (actionId: string, choice?: NotificationCardChoice, overrides?: Record<string, unknown>) => Record<string, unknown>
  close: () => Promise<void>
}

async function createHarness(options: {
  event?: NotifyEvent
  language?: 'zh' | 'en'
  allowlist?: readonly string[]
  expired?: boolean
  update?: (input: UpdateCall) => Promise<NeedsHumanCardUpdateResult> | NeedsHumanCardUpdateResult
  promptError?: Error
  controllerSessionId?: string | undefined
} = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'notification-card-callback-'))
  const store = new NotificationStore(join(root, 'notifications.json'))
  const language = options.language ?? 'en'
  const source = options.event ?? needsHumanEvent()
  const rendered = renderNeedsHumanCard(source, language, CHAT)
  const createdAt = new Date(NOW).toISOString()
  const expiresAt = new Date(NOW + (options.expired === true ? -1_000 : NEEDS_HUMAN_CARD_ACTION_TTL_MS)).toISOString()
  const records: NotificationCardActionRecord[] = rendered.actions.map(action => ({
    ...action,
    createdAt,
    expiresAt,
  }))
  await store.run((state) => {
    recordNotificationCardActions(state, records)
  })

  const warnings: string[] = []
  const prompts: NeedsHumanCardPromptRequest[] = []
  const updates: UpdateCall[] = []
  const update = options.update ?? (async () => ({ updated: true }))
  const handler = createNeedsHumanCardCallbackHandler({
    store,
    chatAllowlist: options.allowlist ?? [CHAT],
    sessionController: {
      async prompt(request) {
        if (options.promptError !== undefined) throw options.promptError
        prompts.push(request)
      },
    },
    controllerSessionId: async () => (options.controllerSessionId === undefined
      ? 'controller'
      : options.controllerSessionId),
    updateCard: async (input) => {
      updates.push(input)
      return await update(input)
    },
    now: () => NOW,
    warn: (message) => {
      warnings.push(message)
    },
    newRequestId: () => 'request-card-1',
  })
  const callback = (
    actionId: string,
    choice: NotificationCardChoice = 'act',
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    type: 'card.action.trigger',
    event_id: 'evt-1',
    operator_id: OPERATOR,
    chat_id: CHAT,
    message_id: 'om_card_1',
    token: 'callback-token-1',
    action_tag: 'button',
    action_value: JSON.stringify({
      kind: NEEDS_HUMAN_CARD_ACTION_KIND,
      actionId,
      choice,
    }),
    ...overrides,
  })
  return {
    root,
    store,
    warnings,
    prompts,
    updates,
    actions: records,
    handle: handler.handleEvent,
    callback,
    close: async () => {
      await rm(root, { recursive: true, force: true })
    },
  }
}

test('the parser accepts both flat and V2-envelope card.action.trigger payloads', () => {
  const actionId = 'nh_0123456789abcdef0123456789abcdef'
  const flat = parseNeedsHumanCardCallback({
    type: 'card.action.trigger',
    event_id: 'evt-flat',
    operator_id: OPERATOR,
    chat_id: CHAT,
    message_id: 'om_1',
    token: 'tok-flat',
    action_tag: 'button',
    action_value: JSON.stringify({ kind: 'superagent-needs-human', actionId, choice: 'act' }),
  })
  assert.equal(flat.ok, true)
  if (flat.ok) {
    assert.equal(flat.event.eventId, 'evt-flat')
    assert.equal(flat.event.operatorId, OPERATOR)
    assert.equal(flat.event.chatId, CHAT)
    assert.equal(flat.event.actionId, actionId)
    assert.equal(flat.event.choice, 'act')
    assert.equal(flat.event.token, 'tok-flat')
  }
  const envelope = parseNeedsHumanCardCallback({
    schema: '2.0',
    header: { event_id: 'evt-envelope', event_type: 'card.action.trigger' },
    event: {
      operator_id: OPERATOR,
      chat_id: CHAT,
      action_value: { kind: 'superagent-needs-human', actionId, choice: 'hold' },
    },
  })
  assert.equal(envelope.ok, true)
  if (envelope.ok) {
    assert.equal(envelope.event.eventId, 'evt-envelope')
    assert.equal(envelope.event.choice, 'hold')
  }
})

test('the parser rejects unrelated event types, unrelated action kinds and malformed values', () => {
  const base = {
    type: 'card.action.trigger',
    event_id: 'evt-1',
    operator_id: OPERATOR,
    chat_id: CHAT,
    action_tag: 'button',
    action_value: JSON.stringify({ kind: 'superagent-needs-human', actionId: 'nh_x', choice: 'act' }),
  }
  assert.equal(parseNeedsHumanCardCallback({ ...base, type: 'im.message.receive_v1' }).ok, false)
  assert.equal(parseNeedsHumanCardCallback({
    ...base,
    action_value: JSON.stringify({ kind: 'some-other-tool', actionId: 'nh_x', choice: 'act' }),
  }).ok, false)
  assert.equal(parseNeedsHumanCardCallback({ ...base, action_value: '{not json' }).ok, false)
  assert.equal(parseNeedsHumanCardCallback({
    ...base,
    action_value: JSON.stringify({ kind: 'superagent-needs-human', actionId: 'nh_x', choice: 'approve' }),
  }).ok, false)
  assert.equal(parseNeedsHumanCardCallback({ ...base, operator_id: undefined }).ok, false)
  assert.equal(parseNeedsHumanCardCallback({ ...base, action_tag: 'select_static' }).ok, false)
})

test('a valid callback injects the choice semantics into the controller session in queue mode and updates the card', async () => {
  const h = await createHarness()
  try {
    const action = h.actions[0]
    const outcome = await h.handle(h.callback(action.actionId, 'act'))
    assert.equal(outcome.outcome, 'injected')
    if (outcome.outcome === 'injected') {
      assert.equal(outcome.choice, 'act')
      assert.equal(outcome.cardUpdated, true)
    }
    assert.equal(h.prompts.length, 1)
    const request = h.prompts[0]
    assert.equal(request.sessionId, 'controller')
    assert.equal(request.mode, 'queue')
    assert.equal(request.requestId, 'request-card-1')
    assert.equal(request.content.length, 1)
    assert.equal(request.content[0].type, 'text')
    const text = request.content[0].text
    assert.match(text, /^\[Superagent Feishu card choice\]/u)
    assert.match(text, /feature: demo/u)
    assert.match(text, /ticket 01-first/u)
    assert.match(text, /choice=act/u)
    assert.match(text, /Act on the suggestion/u)
    assert.match(text, /operator_id=ou_operator_1/u)
    assert.match(text, /event_id=evt-1/u)
    assert.match(text, /stateVersion=needs-human:01-first@blocked#1/u)
    assert.ok(text.includes(action.choiceSemantics.act), 'the COMPLETE semantics sentence is in the message')

    assert.equal(h.updates.length, 1)
    const update = h.updates[0]
    assert.equal(update.token, 'callback-token-1')
    assert.equal(update.operatorId, OPERATOR)
    const updated = update.card
    assert.deepEqual(updated.open_ids, [OPERATOR])
    const body = (updated.elements as Array<{ tag: string; content?: string }>)[0].content ?? ''
    assert.match(body, /Selected:/u)
    assert.match(body, /Act on the suggestion/u)
    assert.match(body, /operator_id/u)
    assert.ok(body.includes(action.choiceSemantics.act))
    const buttons = (updated.elements as Array<{ tag: string; actions?: Array<Record<string, unknown>> }>)[1].actions ?? []
    assert.equal(buttons.length, 3)
    for (const button of buttons) {
      assert.equal(button.disabled, true)
      assert.equal((button.value as Record<string, unknown>).kind, NEEDS_HUMAN_CARD_ACTION_KIND)
      assert.equal((button.value as Record<string, unknown>).actionId, action.actionId)
    }
    assert.match(JSON.stringify(buttons), /✓/u)

    const state = await h.store.read()
    const consumed = state.cardActions[action.actionId].consumed
    assert.ok(consumed)
    assert.equal(consumed.eventId, 'evt-1')
    assert.equal(consumed.operatorId, OPERATOR)
    assert.equal(consumed.choice, 'act')
    assert.equal(consumed.injected, true)
    assert.equal(consumed.cardUpdated, true)
    assert.equal(consumed.messageId, 'om_card_1')
  } finally {
    await h.close()
  }
})

test('the Chinese card choice message names feature, ticket, choice and operator_id', async () => {
  const h = await createHarness({ language: 'zh' })
  try {
    const action = h.actions[0]
    const outcome = await h.handle(h.callback(action.actionId, 'hold'))
    assert.equal(outcome.outcome, 'injected')
    const text = h.prompts[0].content[0].text
    assert.match(text, /^\[Superagent 飞书卡片选择\]/u)
    assert.match(text, /feature：demo/u)
    assert.match(text, /事项：票 01-first/u)
    assert.match(text, /choice=hold/u)
    assert.match(text, /挂起/u)
    assert.match(text, /operator_id=ou_operator_1/u)
    assert.ok(text.includes(action.choiceSemantics.hold))
  } finally {
    await h.close()
  }
})

test('a failed card update only warns; the injection is still recorded and effective', async () => {
  const h = await createHarness({
    update: async () => {
      throw new Error('the callback token has expired')
    },
  })
  try {
    const action = h.actions[0]
    const outcome = await h.handle(h.callback(action.actionId, 'decline'))
    assert.equal(outcome.outcome, 'injected')
    if (outcome.outcome === 'injected') assert.equal(outcome.cardUpdated, false)
    assert.equal(h.prompts.length, 1, 'the controller session still receives the choice')
    assert.ok(h.warnings.some(message => /updating the selected needs-human card/u.test(message)))
    assert.ok(h.warnings.some(message => /already injected/u.test(message)))
    const record = (await h.store.read()).cardActions[action.actionId]
    assert.equal(record.consumed?.injected, true)
    assert.equal(record.consumed?.cardUpdated, false)
  } finally {
    await h.close()
  }
})

test('a refused card update is a warning too and does not roll back the injection', async () => {
  const h = await createHarness({
    update: async () => ({ updated: false, detail: 'token already used' }),
  })
  try {
    const action = h.actions[0]
    const outcome = await h.handle(h.callback(action.actionId))
    assert.equal(outcome.outcome, 'injected')
    if (outcome.outcome === 'injected') assert.equal(outcome.cardUpdated, false)
    assert.equal(h.prompts.length, 1)
    assert.ok(h.warnings.some(message => /token already used/u.test(message)))
    assert.equal((await h.store.read()).cardActions[action.actionId].consumed?.injected, true)
  } finally {
    await h.close()
  }
})

test('a callback without a token still injects but skips the card update with a warning', async () => {
  const h = await createHarness()
  try {
    const action = h.actions[0]
    const payload = h.callback(action.actionId)
    delete payload.token
    const outcome = await h.handle(payload)
    assert.equal(outcome.outcome, 'injected')
    if (outcome.outcome === 'injected') assert.equal(outcome.cardUpdated, false)
    assert.equal(h.prompts.length, 1)
    assert.equal(h.updates.length, 0)
    assert.ok(h.warnings.some(message => /carried no token/u.test(message)))
    const record = (await h.store.read()).cardActions[action.actionId]
    assert.equal(record.consumed?.injected, true)
    assert.equal(record.consumed?.cardUpdated, false)
  } finally {
    await h.close()
  }
})

test('an unrelated kind or a forged / expired actionId is ignored without touching the session', async () => {
  const forged = await createHarness()
  try {
    const outcome = await forged.handle(forged.callback('nh_forged_action_id'))
    assert.equal(outcome.outcome, 'ignored')
    assert.equal(forged.prompts.length, 0)
    assert.equal(forged.updates.length, 0)
    const state = await forged.store.read()
    assert.equal(state.cardActions[forged.actions[0].actionId].consumed, undefined)
  } finally {
    await forged.close()
  }

  const unrelated = await createHarness()
  try {
    const payload = unrelated.callback(unrelated.actions[0].actionId)
    payload.action_value = JSON.stringify({
      kind: 'some-other-kind',
      actionId: unrelated.actions[0].actionId,
      choice: 'act',
    })
    const outcome = await unrelated.handle(payload)
    assert.equal(outcome.outcome, 'ignored')
    assert.equal(unrelated.prompts.length, 0)
    assert.equal(unrelated.updates.length, 0)
    assert.equal((await unrelated.store.read()).cardActions[unrelated.actions[0].actionId].consumed, undefined)
  } finally {
    await unrelated.close()
  }

  const expired = await createHarness({ expired: true })
  try {
    const outcome = await expired.handle(expired.callback(expired.actions[0].actionId))
    assert.equal(outcome.outcome, 'ignored')
    if (outcome.outcome === 'ignored') assert.equal(outcome.reason, 'expired-action')
    assert.equal(expired.prompts.length, 0)
    assert.equal(expired.updates.length, 0)
    assert.equal((await expired.store.read()).cardActions[expired.actions[0].actionId].consumed, undefined)
  } finally {
    await expired.close()
  }
})

test('a chat outside the allowlist or a different chat than the action record is ignored', async () => {
  const outside = await createHarness()
  try {
    const outcome = await outside.handle(outside.callback(outside.actions[0].actionId, 'act', {
      chat_id: OTHER_CHAT,
    }))
    assert.equal(outcome.outcome, 'ignored')
    if (outcome.outcome === 'ignored') assert.equal(outcome.reason, 'chat-not-allowed')
    assert.equal(outside.prompts.length, 0)
    assert.equal(outside.updates.length, 0)
  } finally {
    await outside.close()
  }

  const mismatch = await createHarness({ allowlist: [CHAT, OTHER_CHAT] })
  try {
    const outcome = await mismatch.handle(mismatch.callback(mismatch.actions[0].actionId, 'act', {
      chat_id: OTHER_CHAT,
    }))
    assert.equal(outcome.outcome, 'ignored')
    if (outcome.outcome === 'ignored') assert.equal(outcome.reason, 'chat-does-not-match-action')
    assert.equal(mismatch.prompts.length, 0)
    assert.equal(mismatch.updates.length, 0)
    assert.equal((await mismatch.store.read()).cardActions[mismatch.actions[0].actionId].consumed, undefined)
  } finally {
    await mismatch.close()
  }
})

test('a repeated actionId or event_id is ignored from durable state and never injects twice', async () => {
  const repeated = await createHarness()
  try {
    const actionId = repeated.actions[0].actionId
    const first = await repeated.handle(repeated.callback(actionId, 'act'))
    assert.equal(first.outcome, 'injected')
    assert.equal(repeated.prompts.length, 1)
    const again = await repeated.handle(repeated.callback(actionId, 'decline', { event_id: 'evt-2' }))
    assert.equal(again.outcome, 'ignored')
    if (again.outcome === 'ignored') assert.equal(again.reason, 'action-already-consumed')
    assert.equal(repeated.prompts.length, 1, 'the same actionId never injects again')
    assert.equal(repeated.updates.length, 1)
    const record = (await repeated.store.read()).cardActions[actionId]
    assert.equal(record.consumed?.choice, 'act', 'the consumed choice is not overwritten')
    assert.equal(record.consumed?.eventId, 'evt-1')
  } finally {
    await repeated.close()
  }

  const twoActions = await createHarness({
    event: needsHumanEvent({
      tickets: [
        ticket({ id: '01-first', title: 'First ticket' }),
        ticket({ id: '02-second', title: 'Second ticket' }),
      ],
    }),
  })
  try {
    const [firstAction, secondAction] = twoActions.actions
    assert.notEqual(firstAction.actionId, secondAction.actionId)
    const first = await twoActions.handle(twoActions.callback(firstAction.actionId, 'act', { event_id: 'evt-shared' }))
    assert.equal(first.outcome, 'injected')
    const replay = await twoActions.handle(twoActions.callback(secondAction.actionId, 'act', { event_id: 'evt-shared' }))
    assert.equal(replay.outcome, 'ignored')
    if (replay.outcome === 'ignored') assert.equal(replay.reason, 'event-already-consumed')
    assert.equal(twoActions.prompts.length, 1, 'a replayed event_id never injects a second action')
    assert.equal(twoActions.updates.length, 1)
    assert.equal((await twoActions.store.read()).cardActions[secondAction.actionId].consumed, undefined)
  } finally {
    await twoActions.close()
  }
})

test('dedupe survives a store reopen and a missing controller session does not prompt', async () => {
  const h = await createHarness()
  try {
    const actionId = h.actions[0].actionId
    const first = await h.handle(h.callback(actionId))
    assert.equal(first.outcome, 'injected')
    const reopened = new NotificationStore(h.store.path())
    const state = await reopened.read()
    assert.equal(state.cardActions[actionId].consumed?.injected, true)
    const again = await h.handle(h.callback(actionId, 'hold', { event_id: 'evt-after-reopen' }))
    assert.equal(again.outcome, 'ignored')
    assert.equal(h.prompts.length, 1)
  } finally {
    await h.close()
  }

  const missing = await createHarness({ controllerSessionId: '' })
  try {
    const outcome = await missing.handle(missing.callback(missing.actions[0].actionId))
    assert.equal(outcome.outcome, 'failed')
    assert.equal(missing.prompts.length, 0)
    assert.equal(missing.updates.length, 0)
    assert.ok(missing.warnings.some(message => /no Portfolio Controller Session/u.test(message)))
    const record = (await missing.store.read()).cardActions[missing.actions[0].actionId]
    assert.equal(record.consumed?.injected, false, 'the claim stays consumed without injecting')
  } finally {
    await missing.close()
  }
})

test('the injected message and selected card expose the full choice semantics', () => {
  const record: NotificationCardActionRecord = {
    actionId: 'nh_0123456789abcdef0123456789abcdef',
    workspace: '/workspace/demo',
    feature: FEATURE,
    eventKind: 'run.needs-human',
    stateVersion: 'needs-human:01-first@blocked#1',
    chatId: CHAT,
    itemKey: 'ticket:01-first',
    itemKind: 'ticket',
    ticketId: '01-first',
    itemLabel: '01-first',
    title: '[Superagent needs a human] demo',
    language: 'en',
    choiceLabels: { act: 'Act on the suggestion', decline: 'Decline', hold: 'Hold' },
    choiceSemantics: {
      act: 'the full act semantics sentence',
      decline: 'the full decline semantics sentence',
      hold: 'the full hold semantics sentence',
    },
    createdAt: new Date(NOW).toISOString(),
    expiresAt: new Date(NOW + NEEDS_HUMAN_CARD_ACTION_TTL_MS).toISOString(),
  }
  const message = buildNeedsHumanCardChoiceMessage(record, {
    choice: 'decline',
    operatorId: OPERATOR,
    eventId: 'evt-9',
    chatId: CHAT,
    messageId: 'om_card_9',
  })
  assert.match(message, /choice=decline/u)
  assert.match(message, /operator_id=ou_operator_1/u)
  assert.ok(message.includes(record.choiceSemantics.decline))
  assert.ok(!message.includes(record.choiceSemantics.act))

  const selected = renderNeedsHumanCardSelected(record, {
    choice: 'decline',
    operatorId: OPERATOR,
    at: '2026-12-29T10:01:00.000Z',
  })
  assert.deepEqual(selected.open_ids, [OPERATOR])
  const body = (selected.elements as Array<{ content?: string }>)[0].content ?? ''
  assert.ok(body.includes(record.choiceSemantics.decline))
  const buttons = (selected.elements as Array<{ actions?: Array<Record<string, unknown>> }>)[1].actions ?? []
  assert.equal(buttons.every(button => button.disabled === true), true)
})


/* -------------------------------------------------------------------------- */
/* persistent event consume subprocess (fake streams)                         */
/* -------------------------------------------------------------------------- */

interface FakeAttempt {
  spec: {
    argv: readonly string[]
    stdio: { stdin: string; stdout: string; stderr: string }
    signal?: AbortSignal
  }
  stdout: PassThrough
  stderr: PassThrough
  stdin: PassThrough
  terminated: boolean
  finish: (exitCode?: number) => void
}

function fakeConsumerSubprocess(options: { throwOnSpawn?: boolean } = {}): {
  runtime: import('../src/notification-card-callback.js').CardCallbackSubprocessRuntime
  attempts: FakeAttempt[]
  spawnCount: () => number
} {
  const attempts: FakeAttempt[] = []
  let spawnCount = 0
  const runtime = {
    spawn(spec: FakeAttempt['spec']) {
      spawnCount += 1
      if (options.throwOnSpawn === true) {
        const error = new Error('spawn lark-cli ENOENT')
        ;(error as { code?: string }).code = 'ENOENT'
        throw error
      }
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const stdin = new PassThrough()
      let resolveDone: (outcome: { exitCode: number; signal: null }) => void = () => undefined
      const done = new Promise<{ exitCode: number; signal: null }>((resolve) => {
        resolveDone = resolve
      })
      const attempt: FakeAttempt = {
        spec,
        stdout,
        stderr,
        stdin,
        terminated: false,
        finish: (exitCode = 1) => resolveDone({ exitCode, signal: null }),
      }
      attempts.push(attempt)
      return {
        stdout,
        stderr,
        stdin,
        done,
        terminate: () => {
          attempt.terminated = true
        },
      }
    },
  }
  return { runtime: runtime as import('../src/notification-card-callback.js').CardCallbackSubprocessRuntime, attempts, spawnCount: () => spawnCount }
}

function pause(ms = 20): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

test('the consumer becomes ready only after the stderr ready marker and forwards NDJSON stdout lines', async () => {
  const fake = fakeConsumerSubprocess()
  const seen: unknown[] = []
  const consumer = createNeedsHumanCardCallbackConsumer({
    subprocess: fake.runtime,
    handler: { async handleEvent(payload) {
      seen.push(payload)
      return { outcome: 'ignored', reason: 'test' }
    } },
    command: 'lark-cli',
    profile: 'p',
    reconnectBaseMs: 5,
    reconnectMaxMs: 10,
  })
  try {
    consumer.start()
    assert.equal(fake.attempts.length, 1)
    const attempt = fake.attempts[0]
    assert.equal(attempt.spec.argv.includes('event'), true)
    assert.equal(attempt.spec.argv.includes('consume'), true)
    assert.equal(attempt.spec.argv.includes('card.action.trigger'), true)
    assert.equal(attempt.spec.argv.includes('--as'), true)
    assert.equal(attempt.spec.argv[attempt.spec.argv.indexOf('--as') + 1], 'bot')
    assert.equal(attempt.spec.argv[attempt.spec.argv.indexOf('--profile') + 1], 'p')
    assert.equal(attempt.spec.stdio.stdout, 'pipe')
    assert.equal(attempt.spec.stdio.stderr, 'pipe')
    assert.equal(attempt.spec.stdio.stdin, 'pipe')
    assert.equal(consumer.isReady(), false, 'not ready before the marker')

    attempt.stderr.write('[event] consuming as bot\n')
    await pause()
    assert.equal(consumer.isReady(), false)

    attempt.stderr.write('[event] ready event_key=card.action.trigger\n')
    await pause()
    assert.equal(consumer.isReady(), true)

    attempt.stdout.write(`${JSON.stringify({ type: 'card.action.trigger', event_id: 'evt-1' })}\n`)
    await pause()
    assert.equal(seen.length, 1)
    assert.deepEqual(seen[0], { type: 'card.action.trigger', event_id: 'evt-1' })
  } finally {
    consumer.stop()
    assert.equal(fake.attempts[0].terminated, true, 'stop terminates the persistent child')
  }
})

test('a not-subscribed or no-published-version error marks the consumer fatal and stops retrying', async () => {
  for (const line of [
    'EventKey card.action.trigger requires callbacks not subscribed in console: fix the callback config',
    'EventKey card.action.trigger: app has no published version',
  ]) {
    const fake = fakeConsumerSubprocess()
    const warnings: string[] = []
    const consumer = createNeedsHumanCardCallbackConsumer({
      subprocess: fake.runtime,
      handler: { async handleEvent() { return { outcome: 'ignored', reason: 'test' } } },
      reconnectBaseMs: 5,
      reconnectMaxMs: 10,
      warn: message => { warnings.push(message) },
    })
    consumer.start()
    fake.attempts[0].stderr.write(`${line}\n`)
    await pause()
    assert.equal(consumer.state().fatal, true, line)
    assert.equal(consumer.isReady(), false, 'the sender must fall back to 04 Markdown')
    assert.equal(fake.attempts[0].terminated, true, 'the failed child is stopped')
    assert.ok(warnings.some(message => /unavailable/u.test(message)))
    await pause(40)
    assert.equal(fake.attempts.length, 1, 'a fatal console error is not retried forever')
    consumer.stop()
  }
})

test('a spawn failure keeps the consumer unavailable, warns and retries with backoff until stopped', async () => {
  const fake = fakeConsumerSubprocess({ throwOnSpawn: true })
  const warnings: string[] = []
  const consumer = createNeedsHumanCardCallbackConsumer({
    subprocess: fake.runtime,
    handler: { async handleEvent() { return { outcome: 'ignored', reason: 'test' } } },
    reconnectBaseMs: 5,
    reconnectMaxMs: 10,
    warn: message => { warnings.push(message) },
  })
  consumer.start()
  assert.equal(consumer.isReady(), false)
  await pause(40)
  assert.ok(fake.spawnCount() >= 2, 'a failed start is retried with backoff')
  assert.ok(warnings.some(message => /could not start|failed/u.test(message)))
  assert.equal(consumer.isReady(), false)
  consumer.stop()
  const countAtStop = fake.spawnCount()
  await pause(40)
  assert.equal(fake.spawnCount(), countAtStop, 'stop cancels the pending reconnect')
})

test('a consumer exit after ready reconnects and becomes ready again', async () => {
  const fake = fakeConsumerSubprocess()
  const consumer = createNeedsHumanCardCallbackConsumer({
    subprocess: fake.runtime,
    handler: { async handleEvent() { return { outcome: 'ignored', reason: 'test' } } },
    reconnectBaseMs: 5,
    reconnectMaxMs: 10,
    warn: () => undefined,
  })
  try {
    consumer.start()
    fake.attempts[0].stderr.write('[event] ready event_key=card.action.trigger\n')
    await pause()
    assert.equal(consumer.isReady(), true)
    fake.attempts[0].finish(1)
    await pause(20)
    assert.equal(consumer.isReady(), false, 'readiness drops when the child exits')
    assert.equal(fake.attempts.length, 2, 'the consumer reconnects after the exit')
    fake.attempts[1].stderr.write('[event] ready event_key=card.action.trigger\n')
    await pause()
    assert.equal(consumer.isReady(), true)
  } finally {
    consumer.stop()
  }
})
