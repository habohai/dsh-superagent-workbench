import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { PassThrough } from 'node:stream'
import type { NotifyEvent, NotifyEventTicket } from '../src/notification-events.js'
import type { FeishuCardJson } from '../src/notification-card.js'
import {
  HUMAN_DECISION_CARD_DETAIL_ACTION_KIND,
  HUMAN_DECISION_CARD_LABELS,
  NEEDS_HUMAN_CARD_ACTION_KIND,
  renderNeedsHumanCard,
} from '../src/notification-card.js'
import {
  buildNeedsHumanCardChoiceMessage,
  createLarkCliOperatorNameResolver,
  createNeedsHumanCardCallbackConsumer,
  createNeedsHumanCardCallbackHandler,
  humanDecisionDetailIdempotencyKey,
  parseNeedsHumanCardCallback,
  renderNeedsHumanCardSelected,
} from '../src/notification-card-callback.js'
import type {
  NotifySubprocessHandle,
  NotifySubprocessRuntime,
  NotifySubprocessSpawnSpec,
} from '../src/notification-lark.js'
import type {
  NeedsHumanCardAuthorizationHandoffInput,
  NeedsHumanCardDetailMessage,
  NeedsHumanCardOperatorNameResolver,
  NeedsHumanCardPromptRequest,
  NeedsHumanCardUpdateResult,
} from '../src/notification-card-callback.js'
import type { AuthorizationCardHandoffResult } from '../src/portfolio-controller.js'
import type { HumanDecisionRequest } from '../src/human-decisions.js'
import type { NotifyTransportResult } from '../src/notification-transport.js'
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

type TestCardActionRecord = NotificationCardActionRecord & {
  options?: Array<{ id: string; label: string; role: 'act' | 'decline' | 'hold'; consequence?: string }>
  recommendedOptionId?: string
  readOnly?: true
}

/**
 * Return a human-decision card's buttons for either the legacy 2x2 `action`
 * rows or the weighted `column_set` grid introduced by
 * authorization-card-run/04 (whose buttons carry `width: 'fill'` so they span
 * the equal-width columns). The operator-name and authorization-handoff tests
 * stay green while the grid change is on its own task branch.
 */
function decisionCardButtons(card: unknown, label: string): Array<Record<string, unknown>> {
  const root = card as { elements?: unknown; body?: { elements?: unknown } }
  const raw = root.elements ?? root.body?.elements
  const elements = Array.isArray(raw) ? raw as Array<Record<string, unknown>> : []
  const actionRows = elements.filter(element => element.tag === 'action') as Array<{
    layout?: string
    actions?: Array<Record<string, unknown>>
  }>
  const gridRows = elements.filter(element => element.tag === 'column_set') as Array<{
    flex_mode?: string
    columns?: Array<{
      width?: string
      weight?: number
      elements?: Array<Record<string, unknown>>
    }>
  }>
  assert.equal(actionRows.length === 0 || gridRows.length === 0, true, `${label}: one button layout`)
  if (gridRows.length > 0) {
    if (gridRows.length === 1 && gridRows[0].flex_mode === 'flow') {
      const row = gridRows[0]
      assert.ok((row.columns?.length ?? 0) >= 2, `${label}: one column per real option`)
      assert.deepEqual((row.columns ?? []).map(column => column.width), (row.columns ?? []).map(() => 'auto'),
        `${label}: option columns size to their button and flow-wrap`)
      assert.deepEqual(
        (row.columns ?? []).map(column => (column.elements ?? []).map(element => element.tag)),
        (row.columns ?? []).map(() => ['button']),
        `${label}: one direct button per option column`,
      )
      assert.deepEqual(
        (row.columns ?? []).map(column => (column.elements ?? []).map(element => element.width)),
        (row.columns ?? []).map(() => ['default']),
        `${label}: buttons keep their natural width for the responsive flow row`,
      )
      return (row.columns ?? []).flatMap(column => column.elements ?? []).map(button => withButtonValue(button))
    }
    assert.equal(gridRows.length, 2, `${label}: two button rows`)
    for (const row of gridRows) {
      assert.equal(row.flex_mode, 'none', `${label}: weighted widths stay in effect`)
      assert.deepEqual((row.columns ?? []).map(column => column.width), ['weighted', 'weighted'], `${label}: weighted columns`)
      assert.deepEqual((row.columns ?? []).map(column => column.weight), [1, 1], `${label}: equal column weights`)
      assert.deepEqual(
        (row.columns ?? []).map(column => (column.elements ?? []).map(element => element.tag)),
        [['button'], ['button']],
        `${label}: one direct button per column`,
      )
      assert.deepEqual(
        (row.columns ?? []).map(column => (column.elements ?? []).map(element => element.width)),
        [['fill'], ['fill']],
        `${label}: every button fills its equal-width column`,
      )
    }
    assert.deepEqual(
      gridRows.map(row => (row.columns ?? []).map(column => `${column.width}:${column.weight}`)),
      [['weighted:1', 'weighted:1'], ['weighted:1', 'weighted:1']],
      `${label}: all rows share the same column edges`,
    )
    return gridRows.flatMap(row => (row.columns ?? []).flatMap(column => column.elements ?? []))
      .map(button => withButtonValue(button))
  }
  assert.equal(actionRows.length, 2, `${label}: two button rows`)
  assert.deepEqual(actionRows.map(row => row.layout), ['bisected', 'bisected'], `${label}: two equal columns each`)
  return actionRows.flatMap(row => row.actions ?? []).map(button => withButtonValue(button))
}

/** Card 2.0 buttons carry their callback payload in `behaviors[0].value`. */
function withButtonValue(button: Record<string, unknown>): Record<string, unknown> {
  if (button.value !== undefined) return button
  const behaviors = Array.isArray(button.behaviors) ? button.behaviors as Array<{ value?: unknown }> : []
  return { ...button, value: behaviors[0]?.value }
}

/**
 * Read a legacy per-ticket selected card: Card 2.0, default width, a markdown
 * body then one `column_set` row of three equal-weight columns with one
 * `width: 'fill'` button per column. The buttons carry their callback payload
 * in `behaviors[0].value` and the card no longer has the Card 1.0 `open_ids`.
 */
function legacySelectedCard(card: FeishuCardJson): {
  body: string
  buttons: Array<Record<string, unknown>>
} {
  const root = card as Record<string, unknown>
  assert.equal(root.schema, '2.0')
  assert.deepEqual(root.config, { update_multi: true, width_mode: 'default' })
  assert.equal(root.open_ids, undefined, 'Card 2.0 no longer carries open_ids')
  assert.equal(root.elements, undefined, 'Card 2.0 elements live in body.elements')
  const elements = (root.body as { elements?: Array<Record<string, unknown>> } | undefined)?.elements ?? []
  assert.equal(elements[0]?.tag, 'markdown')
  const rows = elements.filter(element => element.tag === 'column_set') as Array<{
    flex_mode?: string
    columns?: Array<{ width?: string; weight?: number; elements?: Array<Record<string, unknown>> }>
  }>
  assert.equal(rows.length, 1, 'one three-button row')
  const row = rows[0]
  assert.equal(row.flex_mode, 'none', 'weighted widths stay in effect')
  assert.deepEqual((row.columns ?? []).map(column => column.width), ['weighted', 'weighted', 'weighted'])
  assert.deepEqual((row.columns ?? []).map(column => column.weight), [1, 1, 1])
  assert.deepEqual(
    (row.columns ?? []).map(column => (column.elements ?? []).map(element => element.tag)),
    [['button'], ['button'], ['button']],
    'one direct button per column',
  )
  assert.deepEqual(
    (row.columns ?? []).map(column => (column.elements ?? []).map(element => element.width)),
    [['fill'], ['fill'], ['fill']],
    'every button fills its equal-width column',
  )
  const rawButtons = (row.columns ?? []).flatMap(column => column.elements ?? [])
  assert.equal(rawButtons.length, 3)
  for (const button of rawButtons) {
    assert.equal(button.value, undefined, 'Card 2.0 buttons use behaviors instead of a top-level value')
    const behaviors = button.behaviors as Array<{ type?: string; value?: unknown }> | undefined
    assert.equal(behaviors?.[0]?.type, 'callback')
    assert.notEqual(behaviors?.[0]?.value, undefined, 'callback payload lives in behaviors[0].value')
    assert.equal(button.disabled, true)
  }
  return { body: String(elements[0]?.content ?? ''), buttons: rawButtons.map(withButtonValue) }
}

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
  actions: TestCardActionRecord[]
  handle: (raw: unknown) => Promise<Awaited<ReturnType<ReturnType<typeof createNeedsHumanCardCallbackHandler>['handleEvent']>>>
  callback: (actionId: string, choice?: NotificationCardChoice, overrides?: Record<string, unknown>) => Record<string, unknown>
  detailCallback: (actionId: string, overrides?: Record<string, unknown>) => Record<string, unknown>
  /** Every detail message the handler asked the transport to send. */
  details: NeedsHumanCardDetailMessage[]
  /** Every authorization-card Host handoff the handler asked for. */
  handoffs: NeedsHumanCardAuthorizationHandoffInput[]
  close: () => Promise<void>
}

/** One escalated human decision request, as the card event carries it. */
function decisionEvent(overrides: Partial<NotifyEvent> = {}): NotifyEvent {
  return {
    kind: 'run.needs-human',
    workspace: '/workspace/demo',
    feature: FEATURE,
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

/** The stored ledger record the detail view reads at click time. */
function decisionRequest(overrides: Partial<HumanDecisionRequest> = {}): HumanDecisionRequest {
  return {
    id: 'hd-aaa',
    workspace: '/workspace/demo',
    feature: FEATURE,
    task: '03-decide',
    title: 'Choose the write scope',
    decide: 'Allow src/outside-scope.ts?',
    whyNow: 'The ticket stopped because the write scope is too narrow.',
    recommendation: 'Widen the write scope and rerun the ticket.',
    howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
    source: { kind: 'needs-decision', task: '03-decide', title: 'Choose the write scope' },
    details: {
      execution: 'needs-decision',
      lastExecution: 3,
      lastExecutionStatus: 'failed',
      summary: 'The acceptance run failed on the stale fixture.',
      continuation: 'Re-run the live acceptance after fixing the fixture.',
      unresolved: ['Confirm the stale fixture before closing.'],
      needs: ['answer'],
    },
    version: 1,
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    ...overrides,
  }
}

/** One authorization-sourced human decision event, as the observer sends it. */
function authorizationDecisionEvent(overrides: Partial<NotifyEvent> = {}): NotifyEvent {
  const base = decisionEvent()
  return {
    ...base,
    stateVersion: 'needs-human:hd-auth@v1',
    itemKey: 'decision:hd-auth',
    humanDecision: {
      ...(base.humanDecision as NonNullable<NotifyEvent['humanDecision']>),
      id: 'hd-auth',
      source: 'authorization',
      task: 'authorization',
      options: [
        { id: 'authorize', label: 'Authorize this run', role: 'act', consequence: 'The ready work can start.' },
        { id: 'decline', label: "Don't authorize", role: 'decline' },
        { id: 'later', label: 'Leave it for now', role: 'hold' },
      ],
      recommendedOptionId: 'authorize',
    },
    ...overrides,
  }
}

/** The stored authorization request that matches the authorization card. */
function authorizationDecisionRequest(overrides: Partial<HumanDecisionRequest> = {}): HumanDecisionRequest {
  return decisionRequest({
    id: 'hd-auth',
    task: 'authorization',
    source: { kind: 'authorization', task: 'authorization' },
    ...overrides,
  })
}

/** One successful 01 Host requirement-handoff result for a relay call. */
function deliveredHandoff(input: NeedsHumanCardAuthorizationHandoffInput): AuthorizationCardHandoffResult {
  return {
    status: 'handed-to-controller',
    delivered: true,
    workspace: input.workspace,
    workspaceTitle: 'Demo Workspace',
    feature: input.feature,
    controllerSessionId: input.controllerSessionId,
    message: 'Delivered the human authorization-card handoff.',
  }
}

async function createHarness(options: {
  event?: NotifyEvent
  language?: 'zh' | 'en'
  allowlist?: readonly string[]
  expired?: boolean
  update?: (input: UpdateCall) => Promise<NeedsHumanCardUpdateResult> | NeedsHumanCardUpdateResult
  promptError?: Error
  controllerSessionId?: string | undefined
  /** What the decision ledger holds at click time; absent means "cannot read". */
  latestDecision?: HumanDecisionRequest
  readDecisionError?: Error
  /** False leaves the Host without a detail transport. */
  detailTransport?: boolean
  sendDetail?: (message: NeedsHumanCardDetailMessage) => NotifyTransportResult
  /** Optional operator display-name resolution seam for the selected card. */
  resolveOperatorName?: NeedsHumanCardOperatorNameResolver
  operatorNameTimeoutMs?: number
  /** True makes readDecision present but returning undefined (no such request). */
  readDecisionReturnsUndefined?: boolean
  /** The 01 Host relay entry; absent leaves the handler without one. */
  handoffAuthorizationCardClick?: (
    input: NeedsHumanCardAuthorizationHandoffInput,
  ) => Promise<AuthorizationCardHandoffResult> | AuthorizationCardHandoffResult
} = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'notification-card-callback-'))
  const store = new NotificationStore(join(root, 'notifications.json'))
  const language = options.language ?? 'en'
  const source = options.event ?? needsHumanEvent()
  const rendered = renderNeedsHumanCard(source, language, CHAT)
  const createdAt = new Date(NOW).toISOString()
  const expiresAt = new Date(NOW + (options.expired === true ? -1_000 : NEEDS_HUMAN_CARD_ACTION_TTL_MS)).toISOString()
  const records: TestCardActionRecord[] = rendered.actions.map(action => ({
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
  const details: NeedsHumanCardDetailMessage[] = []
  const handoffs: NeedsHumanCardAuthorizationHandoffInput[] = []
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
    ...(options.detailTransport === false
      ? {}
      : {
          sendDetail: async (message: NeedsHumanCardDetailMessage): Promise<NotifyTransportResult> => {
            details.push(message)
            return options.sendDetail === undefined ? { delivered: true } : options.sendDetail(message)
          },
        }),
    ...(options.readDecisionError !== undefined
      ? {
          readDecision: async () => {
            throw options.readDecisionError
          },
        }
      : options.latestDecision !== undefined
        ? { readDecision: async () => options.latestDecision }
        : options.readDecisionReturnsUndefined === true
          ? { readDecision: async () => undefined }
          : {}),
    ...(options.handoffAuthorizationCardClick === undefined
      ? {}
      : {
          handoffAuthorizationCardClick: async (input: NeedsHumanCardAuthorizationHandoffInput) => {
            handoffs.push(input)
            return await options.handoffAuthorizationCardClick!(input)
          },
        }),
    ...(options.resolveOperatorName === undefined
      ? {}
      : { resolveOperatorName: options.resolveOperatorName }),
    ...(options.operatorNameTimeoutMs === undefined
      ? {}
      : { operatorNameTimeoutMs: options.operatorNameTimeoutMs }),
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
  const detailCallback = (
    actionId: string,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    type: 'card.action.trigger',
    event_id: 'evt-detail-1',
    operator_id: OPERATOR,
    chat_id: CHAT,
    message_id: 'om_card_1',
    token: 'callback-token-1',
    action_tag: 'button',
    action_value: JSON.stringify({ kind: HUMAN_DECISION_CARD_DETAIL_ACTION_KIND, actionId }),
    ...overrides,
  })
  return {
    root,
    store,
    warnings,
    prompts,
    updates,
    details,
    handoffs,
    actions: records,
    handle: handler.handleEvent,
    callback,
    detailCallback,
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
    const legacySelected = legacySelectedCard(updated)
    const body = legacySelected.body
    assert.match(body, /Selected:/u)
    assert.match(body, /Act on the suggestion/u)
    assert.match(body, /Operator: you/u, 'without a resolved name the body uses the localized fallback')
    assert.equal(body.includes(OPERATOR), false, 'the raw open_id never appears in the selected card body')
    assert.equal(body.includes('operator_id'), false)
    assert.ok(body.includes(action.choiceSemantics.act))
    const buttons = legacySelected.buttons
    assert.equal(buttons.length, 3)
    for (const button of buttons) {
      assert.equal(button.disabled, true)
      assert.equal((button.value as Record<string, unknown>).kind, NEEDS_HUMAN_CARD_ACTION_KIND)
      assert.equal((button.value as Record<string, unknown>).actionId, action.actionId)
    }
    assert.match(JSON.stringify(buttons), /✓/u)
    assert.deepEqual(
      buttons.map(button => (button.value as Record<string, unknown>).choice),
      ['act', 'decline', 'hold'],
      'the selected card keeps the three choices in order',
    )
    assert.equal((buttons[0].value as Record<string, unknown>).choice, 'act')
    assert.equal(buttons[0].type, 'primary')
    assert.deepEqual(buttons.slice(1).map(button => button.type), ['default', 'default'])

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
  const selectedCard = legacySelectedCard(selected)
  const body = selectedCard.body
  assert.ok(body.includes(record.choiceSemantics.decline))
  const buttons = selectedCard.buttons
  assert.equal(buttons.every(button => button.disabled === true), true)
})


/* -------------------------------------------------------------------------- */
/* human decision card: detail button and 2×2 answered card (ticket 03)       */
/* -------------------------------------------------------------------------- */

test('the parser accepts the new detail action kind without a choice', () => {
  const actionId = 'nh_0123456789abcdef0123456789abcdef'
  const parsed = parseNeedsHumanCardCallback({
    type: 'card.action.trigger',
    event_id: 'evt-detail',
    operator_id: OPERATOR,
    chat_id: CHAT,
    action_tag: 'button',
    action_value: JSON.stringify({ kind: 'superagent-human-decision-detail', actionId }),
  })
  assert.equal(parsed.ok, true)
  if (parsed.ok) {
    assert.equal(parsed.event.action, 'detail')
    assert.equal(parsed.event.choice, undefined)
    assert.equal(parsed.event.actionId, actionId)
  }
  const choice = parseNeedsHumanCardCallback({
    type: 'card.action.trigger',
    event_id: 'evt-choice',
    operator_id: OPERATOR,
    chat_id: CHAT,
    action_tag: 'button',
    action_value: JSON.stringify({ kind: NEEDS_HUMAN_CARD_ACTION_KIND, actionId, choice: 'hold' }),
  })
  assert.equal(choice.ok, true)
  if (choice.ok) assert.equal(choice.event.action, 'choice')
  assert.equal(parseNeedsHumanCardCallback({
    type: 'card.action.trigger',
    event_id: 'evt-wrong',
    operator_id: OPERATOR,
    chat_id: CHAT,
    action_value: JSON.stringify({ kind: 'superagent-human-decision-detail', actionId, choice: 'act' }),
  }).ok, true, 'an extra choice on a detail value is simply ignored')
})

test('a detail click sends the detailed card into the same chat and never prompts', async () => {
  const h = await createHarness({ event: decisionEvent(), latestDecision: decisionRequest() })
  try {
    const action = h.actions[0]
    assert.ok(action.detail !== undefined, 'the decision card records its detail payload')
    const outcome = await h.handle(h.detailCallback(action.actionId))
    assert.equal(outcome.outcome, 'detail-sent')
    assert.equal(h.prompts.length, 0, 'a detail click is not a choice')
    assert.equal(h.updates.length, 0, 'a detail click does not rewrite the card')
    assert.equal(h.details.length, 1)
    const message = h.details[0]
    assert.equal(message.chatId, CHAT)
    assert.equal(message.threadId, undefined)
    assert.equal(message.idempotencyKey, humanDecisionDetailIdempotencyKey(action.actionId))
    assert.ok(message.idempotencyKey.length <= 50, 'the idempotency key fits the provider limit')
    assert.ok(message.text.startsWith(`## ${action.title} · `), 'the detail heading is the request title')
    assert.ok(message.card !== undefined, 'the detail view also carries a Card 2.0 payload')
    assert.equal(message.card.schema, '2.0')
    assert.deepEqual(message.card.config, { update_multi: true, width_mode: 'default' })
    assert.equal(
      (message.card.header as { title: { content: string } }).title.content,
      `${action.title} · details`,
    )
    assert.ok(message.text.includes('demo/03-decide'), 'the detail names the ticket number')
    assert.ok(message.text.includes('The ticket stopped because the write scope is too narrow.'))
    assert.ok(message.text.includes('#3 failed'), 'the detail repeats the handling record')
    assert.ok(message.text.includes('Confirm the stale fixture before closing.'))
    assert.equal(message.text.includes('worker-session:'), false)

    const record = (await h.store.read()).cardActions[action.actionId]
    assert.equal(record.consumed, undefined, 'a detail click does not consume the choice buttons')
    assert.equal(record.detail?.sends?.length, 1)
    assert.equal(record.detail?.sends?.[0].eventId, 'evt-detail-1')
    assert.equal(record.detail?.sends?.[0].sent, true)
  } finally {
    await h.close()
  }
})

test('the detail button is idempotent per action and per callback event id', async () => {
  const h = await createHarness({ event: decisionEvent(), latestDecision: decisionRequest() })
  try {
    const actionId = h.actions[0].actionId
    assert.equal((await h.handle(h.detailCallback(actionId))).outcome, 'detail-sent')
    const again = await h.handle(h.detailCallback(actionId, { event_id: 'evt-detail-2' }))
    assert.equal(again.outcome, 'ignored')
    if (again.outcome === 'ignored') assert.equal(again.reason, 'detail-already-sent')
    assert.equal(h.details.length, 1, 'the same request never sends the detail twice')

    // A redelivery of the same event id is ignored even before the "sent" flag.
    const empty = await createHarness({ event: decisionEvent(), detailTransport: false })
    try {
      // Without a transport the click fails; the claim is released, so nothing
      // is recorded as sent and a redelivery may still try.
      const failed = await empty.handle(empty.detailCallback(empty.actions[0].actionId))
      assert.equal(failed.outcome, 'failed')
    } finally {
      await empty.close()
    }
  } finally {
    await h.close()
  }
})

test('a repeated detail callback event id is ignored without sending again', async () => {
  const h = await createHarness({ event: decisionEvent(), latestDecision: decisionRequest() })
  try {
    const actionId = h.actions[0].actionId
    assert.equal((await h.handle(h.detailCallback(actionId))).outcome, 'detail-sent')
    const replay = await h.handle(h.detailCallback(actionId))
    assert.equal(replay.outcome, 'ignored')
    if (replay.outcome === 'ignored') assert.equal(replay.reason, 'event-already-consumed')
    assert.equal(h.details.length, 1)
  } finally {
    await h.close()
  }
})

test('a failed detail send warns and releases the claim for a retry', async () => {
  let attempts = 0
  const h = await createHarness({
    event: decisionEvent(),
    latestDecision: decisionRequest(),
    sendDetail: () => {
      attempts += 1
      return attempts === 1
        ? { delivered: false, code: 'command-failed', detail: 'lark-cli exited 1' }
        : { delivered: true }
    },
  })
  try {
    const actionId = h.actions[0].actionId
    const failed = await h.handle(h.detailCallback(actionId))
    assert.equal(failed.outcome, 'failed')
    if (failed.outcome === 'failed') assert.match(failed.reason, /lark-cli exited 1/u)
    assert.ok(h.warnings.some(message => /sending the detail of card action/u.test(message)))
    assert.deepEqual((await h.store.read()).cardActions[actionId].detail?.sends, [],
      'a failed attempt leaves no consumed send')

    const retried = await h.handle(h.detailCallback(actionId, { event_id: 'evt-detail-retry' }))
    assert.equal(retried.outcome, 'detail-sent')
    assert.equal(h.details.length, 2, 'the retry really called the transport again')
    assert.equal((await h.store.read()).cardActions[actionId].detail?.sends?.[0].sent, true)
  } finally {
    await h.close()
  }
})

test('a decision card without a detail transport fails that click and sends nothing', async () => {
  const h = await createHarness({ event: decisionEvent(), detailTransport: false })
  try {
    const outcome = await h.handle(h.detailCallback(h.actions[0].actionId))
    assert.equal(outcome.outcome, 'failed')
    if (outcome.outcome === 'failed') assert.equal(outcome.reason, 'detail-transport-unavailable')
    assert.equal(h.details.length, 0)
    assert.ok(h.warnings.some(message => /no detail transport/u.test(message)))
    assert.deepEqual((await h.store.read()).cardActions[h.actions[0].actionId].detail?.sends, undefined)
  } finally {
    await h.close()
  }
})

test('an expired, foreign-chat or forged detail click is ignored', async () => {
  const expired = await createHarness({ event: decisionEvent(), expired: true, latestDecision: decisionRequest() })
  try {
    const outcome = await expired.handle(expired.detailCallback(expired.actions[0].actionId))
    assert.equal(outcome.outcome, 'ignored')
    if (outcome.outcome === 'ignored') assert.equal(outcome.reason, 'expired-action')
    assert.equal(expired.details.length, 0)
  } finally {
    await expired.close()
  }

  const forged = await createHarness({ event: decisionEvent(), latestDecision: decisionRequest() })
  try {
    const outcome = await forged.handle(forged.detailCallback('nh_forged_action_id'))
    assert.equal(outcome.outcome, 'ignored')
    if (outcome.outcome === 'ignored') assert.equal(outcome.reason, 'unknown-action')
    assert.equal(forged.details.length, 0)
  } finally {
    await forged.close()
  }

  const foreign = await createHarness({
    event: decisionEvent(),
    latestDecision: decisionRequest(),
    allowlist: [CHAT, OTHER_CHAT],
  })
  try {
    const outcome = await foreign.handle(foreign.detailCallback(foreign.actions[0].actionId, {
      chat_id: OTHER_CHAT,
    }))
    assert.equal(outcome.outcome, 'ignored')
    if (outcome.outcome === 'ignored') assert.equal(outcome.reason, 'chat-does-not-match-action')
    assert.equal(foreign.details.length, 0)
  } finally {
    await foreign.close()
  }
})

test('a stale card cannot answer or describe a newer version of the request', async () => {
  const stale = await createHarness({
    event: decisionEvent(),
    latestDecision: decisionRequest({ version: 2 }),
  })
  try {
    const actionId = stale.actions[0].actionId
    const choice = await stale.handle(stale.callback(actionId, 'act'))
    assert.equal(choice.outcome, 'ignored')
    if (choice.outcome === 'ignored') assert.equal(choice.reason, 'action-superseded')
    assert.equal(stale.prompts.length, 0, 'an old card never answers the newer text')
    assert.equal(stale.updates.length, 0)

    const detail = await stale.handle(stale.detailCallback(actionId))
    assert.equal(detail.outcome, 'ignored')
    if (detail.outcome === 'ignored') assert.equal(detail.reason, 'action-superseded')
    assert.equal(stale.details.length, 0, 'the old card never describes the newer request')
  } finally {
    await stale.close()
  }

  // A readable-but-unchanged version and an unreadable ledger both accept.
  for (const options of [
    { latestDecision: decisionRequest() },
    { readDecisionError: new Error('human-decisions.json is unreadable') },
  ]) {
    const current = await createHarness({ event: decisionEvent(), ...options })
    try {
      const outcome = await current.handle(current.detailCallback(current.actions[0].actionId))
      assert.equal(outcome.outcome, 'detail-sent')
      assert.equal(current.details.length, 1)
      assert.equal(current.prompts.length, 0)
    } finally {
      await current.close()
    }
  }
})

test('a decision choice injects the real option label and updates the same responsive options disabled', async () => {
  const h = await createHarness({ event: decisionEvent(), latestDecision: decisionRequest(), language: 'zh' })
  try {
    const action = h.actions[0]
    const outcome = await h.handle(h.callback(action.actionId, 'act'))
    assert.equal(outcome.outcome, 'injected')
    assert.equal(h.prompts.length, 1, 'the three choice buttons still inject a conversation reply')
    const text = h.prompts[0].content[0].text
    assert.match(text, /^\[Superagent 飞书卡片选择\]/u)
    assert.match(text, /选择了「Widen the write scope」（choice=act）/u)
    assert.equal(text.includes('按建议办'), false, 'no generic legacy label appears in the answer')
    assert.match(text, /choice=act/u)
    assert.match(text, /决定「Choose the write scope」/u)
    assert.match(text, /票号 demo\/03-decide/u)
    assert.ok(text.includes(action.choiceSemantics.act))
    assert.match(text, /operator_id=ou_operator_1/u)

    assert.equal(h.updates.length, 1)
    const updated = h.updates[0].card as {
      schema?: unknown
      config: Record<string, unknown>
      body: { elements: Array<{ tag: string; content?: string }> }
    }
    assert.equal(updated.schema, '2.0')
    assert.deepEqual(updated.config, { update_multi: true, width_mode: 'default' })
    assert.equal(updated.body.elements[0].tag, 'markdown')
    assert.match(updated.body.elements[0].content ?? '', /已选择/u)
    assert.ok((updated.body.elements[0].content ?? '').includes(action.choiceSemantics.act))
    const cardButtons = decisionCardButtons(updated, 'answered card')
    assert.equal(cardButtons.length, 3, 'the answered card keeps only the three real option buttons')
    assert.equal(cardButtons.every(button => button.disabled === true), true)
    assert.equal(cardButtons.every(button => button.type !== 'danger'), true)
    assert.deepEqual(cardButtons.map(button => (button.text as { content: string }).content), [
      '✓ Widen the write scope（推荐）',
      'Keep the current scope',
      'Decide later',
    ], 'the real labels stay, the chosen recommended option is marked and no generic or detail label is added')
    assert.equal(cardButtons.some(button => (button.value as { kind?: unknown }).kind === HUMAN_DECISION_CARD_DETAIL_ACTION_KIND), false)
  } finally {
    await h.close()
  }
})

test('a read-only no-options card has no clickable decision: fabricated choice or detail callbacks are ignored', async () => {
  const base = decisionEvent()
  const written = { ...(base.humanDecision as NonNullable<NotifyEvent['humanDecision']>) }
  delete written.options
  delete written.recommendedOptionId
  const h = await createHarness({ event: { ...base, humanDecision: written } })
  try {
    const record = h.actions[0]
    assert.equal(record.readOnly, true)
    assert.equal(record.options, undefined)
    for (const choice of ['act', 'decline', 'hold'] as const) {
      const outcome = await h.handle(h.callback(record.actionId, choice))
      assert.equal(outcome.outcome, 'ignored')
      if (outcome.outcome === 'ignored') assert.equal(outcome.reason, 'read-only-card')
    }
    const detail = await h.handle(h.detailCallback(record.actionId))
    assert.equal(detail.outcome, 'ignored')
    if (detail.outcome === 'ignored') assert.equal(detail.reason, 'read-only-card')
    assert.equal(h.prompts.length, 0)
    assert.equal(h.updates.length, 0)
    assert.equal(h.details.length, 0)
    assert.equal((await h.store.read()).cardActions[record.actionId].consumed, undefined)
  } finally {
    await h.close()
  }
})

test('a role the two real options do not offer is refused even if it has the shared callback kind', async () => {
  const base = decisionEvent()
  const written = {
    ...(base.humanDecision as NonNullable<NotifyEvent['humanDecision']>),
    options: [
      { id: 'widen', label: 'Widen the write scope', role: 'act' as const },
      { id: 'later', label: 'Decide later', role: 'hold' as const },
    ],
    recommendedOptionId: 'later',
  }
  const h = await createHarness({ event: { ...base, humanDecision: written }, latestDecision: decisionRequest() })
  try {
    const record = h.actions[0]
    assert.equal(record.readOnly, undefined)
    assert.deepEqual(record.options?.map(option => option.role), ['act', 'hold'])
    assert.equal(record.recommendedOptionId, 'later')
    const refused = await h.handle(h.callback(record.actionId, 'decline'))
    assert.equal(refused.outcome, 'ignored')
    if (refused.outcome === 'ignored') assert.equal(refused.reason, 'unknown-choice')
    assert.equal(h.prompts.length, 0)
    assert.equal((await h.store.read()).cardActions[record.actionId].consumed, undefined)

    const accepted = await h.handle(h.callback(record.actionId, 'hold'))
    assert.equal(accepted.outcome, 'injected')
    assert.match(h.prompts[0].content[0].text, /I chose "Decide later" \(choice=hold\)/u)
    const buttons = decisionCardButtons(h.updates[0].card, 'two-option answered card')
    assert.deepEqual(buttons.map(button => (button.text as { content: string }).content), [
      'Widen the write scope',
      '✓ Decide later (Recommended)',
    ])
    assert.deepEqual(buttons.map(button => button.type), ['default', 'primary'],
      'recommended style follows recommendedOptionId (hold here), never the act role')
  } finally {
    await h.close()
  }
})

test('an already-delivered legacy generic decision card still answers and updates in its old 2×2 protocol', async () => {
  const h = await createHarness({ event: decisionEvent(), latestDecision: decisionRequest(), language: 'en' })
  try {
    const newRecord = h.actions[0]
    const legacyRecord: NotificationCardActionRecord = {
      ...newRecord,
      choiceLabels: { act: 'Act on the suggestion', decline: 'I have another idea', hold: 'Leave it for now' },
    }
    delete (legacyRecord as NotificationCardActionRecord & { options?: unknown }).options
    delete (legacyRecord as NotificationCardActionRecord & { recommendedOptionId?: unknown }).recommendedOptionId
    delete (legacyRecord as NotificationCardActionRecord & { readOnly?: unknown }).readOnly
    legacyRecord.detail = { ...newRecord.detail!, label: 'See details' }
    await h.store.run((state) => {
      state.cardActions[legacyRecord.actionId] = legacyRecord
    })
    const outcome = await h.handle(h.callback(legacyRecord.actionId, 'act'))
    assert.equal(outcome.outcome, 'injected')
    assert.match(h.prompts[0].content[0].text, /I chose "Act on the suggestion" \(choice=act\)/u)
    const buttons = decisionCardButtons(h.updates[0].card, 'already-delivered legacy answered card')
    assert.equal(buttons.length, 4, 'the old record still updates its original four-button layout')
    assert.equal(buttons.every(button => button.disabled === true), true)
    assert.match(JSON.stringify(buttons), /✓ Act on the suggestion/u)
    assert.ok(buttons.some(button => (button.value as { kind?: unknown }).kind === HUMAN_DECISION_CARD_DETAIL_ACTION_KIND))
  } finally {
    await h.close()
  }
})

test('an authorization act click relays one Host handoff and never injects a user reply', async () => {
  const h = await createHarness({
    event: authorizationDecisionEvent(),
    latestDecision: authorizationDecisionRequest(),
    handoffAuthorizationCardClick: async input => deliveredHandoff(input),
  })
  try {
    const action = h.actions[0]
    const outcome = await h.handle(h.callback(action.actionId, 'act'))
    assert.equal(outcome.outcome, 'injected')
    if (outcome.outcome === 'injected') assert.equal(outcome.cardUpdated, true)
    assert.equal(h.prompts.length, 0, 'the ordinary user choice reply is not injected')
    assert.equal(h.handoffs.length, 1)
    assert.deepEqual(h.handoffs[0], {
      workspace: '/workspace/demo',
      feature: FEATURE,
      controllerSessionId: 'controller',
      decisionId: 'hd-auth',
      version: 1,
      eventId: 'evt-1',
    }, 'the relay gets the controller session, workspace, feature, decision id / version and event id')

    assert.equal(h.updates.length, 1, 'the selected authorization card is still updated')
    const updatedCard = JSON.stringify(h.updates[0].card)
    assert.match(updatedCard, /✓ Authorize this run/u)
    assert.equal(updatedCard.includes('Act on the suggestion'), false, 'the authorization card never falls back to the generic label')
    const record = (await h.store.read()).cardActions[action.actionId]
    assert.equal(record?.consumed?.injected, true, 'injected is set only after the evidence card was delivered')
    assert.equal(record?.consumed?.cardUpdated, true)

    // The same actionId / eventId replay is ignored from durable state: no
    // second handoff, no reply and no second card update.
    const replay = await h.handle(h.callback(action.actionId, 'act'))
    assert.equal(replay.outcome, 'ignored')
    if (replay.outcome === 'ignored') assert.equal(replay.reason, 'action-already-consumed')
    const replayOtherChoice = await h.handle(h.callback(action.actionId, 'hold', { event_id: 'evt-2' }))
    assert.equal(replayOtherChoice.outcome, 'ignored')
    if (replayOtherChoice.outcome === 'ignored') assert.equal(replayOtherChoice.reason, 'action-already-consumed')
    assert.equal(h.handoffs.length, 1, 'a replay never relays a second evidence card')
    assert.equal(h.prompts.length, 0)
    assert.equal(h.updates.length, 1)
  } finally {
    await h.close()
  }
})

test('an authorization act click fails closed when the handoff entry is missing or the delivery fails', async () => {
  const missing = await createHarness({
    event: authorizationDecisionEvent(),
    latestDecision: authorizationDecisionRequest(),
  })
  try {
    const actionId = missing.actions[0].actionId
    const outcome = await missing.handle(missing.callback(actionId, 'act'))
    assert.equal(outcome.outcome, 'failed')
    if (outcome.outcome === 'failed') assert.equal(outcome.reason, 'authorization-handoff-unavailable')
    assert.equal(missing.prompts.length, 0, 'no ordinary user reply is injected as a fallback')
    assert.equal(missing.updates.length, 0, 'the card is not marked selected / successful')
    assert.ok(missing.warnings.some(message => /authorization-card handoff entry/u.test(message)))
    const record = (await missing.store.read()).cardActions[actionId]
    assert.equal(record?.consumed?.eventId, 'evt-1', 'the claim stays consumed after the failure')
    assert.equal(record?.consumed?.injected, false)
    assert.equal(record?.consumed?.cardUpdated, false)

    // At-most-once: a new event id for the same action never relays.
    const replay = await missing.handle(missing.callback(actionId, 'act', { event_id: 'evt-2' }))
    assert.equal(replay.outcome, 'ignored')
    if (replay.outcome === 'ignored') assert.equal(replay.reason, 'action-already-consumed')
    assert.equal(missing.prompts.length, 0)
    assert.equal(missing.updates.length, 0)
  } finally {
    await missing.close()
  }

  const notDelivered = await createHarness({
    event: authorizationDecisionEvent(),
    latestDecision: authorizationDecisionRequest(),
    handoffAuthorizationCardClick: async (input): Promise<AuthorizationCardHandoffResult> => ({
      ...deliveredHandoff(input),
      status: 'not-delivered',
      delivered: false,
      message: 'Not delivered: the controller Session is gone.',
    }),
  })
  try {
    const actionId = notDelivered.actions[0].actionId
    const outcome = await notDelivered.handle(notDelivered.callback(actionId, 'act'))
    assert.equal(outcome.outcome, 'failed')
    if (outcome.outcome === 'failed') assert.equal(outcome.reason, 'authorization-handoff-failed')
    assert.equal(notDelivered.handoffs.length, 1)
    assert.equal(notDelivered.prompts.length, 0)
    assert.equal(notDelivered.updates.length, 0)
    assert.ok(notDelivered.warnings.some(message => /did not deliver the requirement handoff/u.test(message)))
    const record = (await notDelivered.store.read()).cardActions[actionId]
    assert.equal(record?.consumed?.injected, false, 'a failed delivery never marks injected')
    assert.equal(record?.consumed?.cardUpdated, false)

    const replay = await notDelivered.handle(notDelivered.callback(actionId, 'act', { event_id: 'evt-2' }))
    assert.equal(replay.outcome, 'ignored')
    if (replay.outcome === 'ignored') assert.equal(replay.reason, 'action-already-consumed')
    assert.equal(notDelivered.handoffs.length, 1, 'a replay after a failed delivery never relays again')
  } finally {
    await notDelivered.close()
  }

  const throwing = await createHarness({
    event: authorizationDecisionEvent(),
    latestDecision: authorizationDecisionRequest(),
    handoffAuthorizationCardClick: async () => {
      throw new Error('the handoff queue exploded')
    },
  })
  try {
    const outcome = await throwing.handle(throwing.callback(throwing.actions[0].actionId, 'act'))
    assert.equal(outcome.outcome, 'failed')
    if (outcome.outcome === 'failed') assert.equal(outcome.reason, 'authorization-handoff-failed')
    assert.ok(throwing.warnings.some(message => /the handoff queue exploded/u.test(message)))
    assert.equal(throwing.prompts.length, 0)
    assert.equal(throwing.updates.length, 0)
    const record = (await throwing.store.read()).cardActions[throwing.actions[0].actionId]
    assert.equal(record?.consumed?.injected, false)
    assert.equal(record?.consumed?.cardUpdated, false)
  } finally {
    await throwing.close()
  }
})

test('only a readable, matching authorization act click is relayed; other sources and choices keep the reply path', async () => {
  const relayCalls: NeedsHumanCardAuthorizationHandoffInput[] = []
  const relay = async (input: NeedsHumanCardAuthorizationHandoffInput): Promise<AuthorizationCardHandoffResult> => {
    relayCalls.push(input)
    return deliveredHandoff(input)
  }

  const baseDecisionEvent = decisionEvent()
  const conversationEvent = decisionEvent({
    stateVersion: 'needs-human:hd-conversation@v1',
    itemKey: 'decision:hd-conversation',
    humanDecision: {
      ...(baseDecisionEvent.humanDecision as NonNullable<NotifyEvent['humanDecision']>),
      id: 'hd-conversation',
      source: 'conversation',
      task: undefined,
      topic: 'branch-choice',
    },
  })
  const repairEvent: NotifyEvent = {
    ...decisionEvent(),
    stateVersion: 'needs-human:repair:rr-aaa@v1',
    itemKey: 'repair:rr-aaa',
    humanDecision: undefined,
    majorRepair: {
      id: 'rr-aaa',
      version: 1,
      task: '03',
      title: 'Allow the wider repair scope',
      decide: 'May the repair touch code outside the ticket write scope?',
      whyNow: 'The rerun is refused without it.',
      recommendation: 'Widen this one scope and rerun.',
      howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
      options: [
        { id: 'widen', label: 'Widen the repair scope', role: 'act' },
        { id: 'keep', label: 'Keep the current scope', role: 'decline' },
        { id: 'later', label: 'Decide later', role: 'hold' },
      ],
      recommendedOptionId: 'widen',
    },
  }

  const replyPathCases: Array<{
    label: string
    event?: NotifyEvent
    latestDecision?: HumanDecisionRequest
    readDecisionError?: Error
    readDecisionReturnsUndefined?: boolean
    choice?: NotificationCardChoice
  }> = [
    { label: 'needs-decision source', event: decisionEvent(), latestDecision: decisionRequest() },
    {
      label: 'conversation source',
      event: conversationEvent,
      latestDecision: decisionRequest({
        id: 'hd-conversation',
        topic: 'branch-choice',
        task: undefined,
        source: { kind: 'conversation', topic: 'branch-choice' },
      }),
    },
    { label: 'major repair request', event: repairEvent },
    { label: 'authorization request that cannot be read', event: authorizationDecisionEvent() },
    {
      label: 'authorization request read as missing',
      event: authorizationDecisionEvent(),
      readDecisionReturnsUndefined: true,
    },
    {
      label: 'authorization request read failure',
      event: authorizationDecisionEvent(),
      readDecisionError: new Error('human-decisions.json is unreadable'),
    },
    {
      label: 'authorization request at a mismatched version',
      event: authorizationDecisionEvent({
        humanDecision: {
          ...(authorizationDecisionEvent().humanDecision as NonNullable<NotifyEvent['humanDecision']>),
          version: 2,
        },
      }),
      latestDecision: authorizationDecisionRequest(),
    },
    {
      label: 'authorization request of another workspace',
      event: authorizationDecisionEvent(),
      latestDecision: authorizationDecisionRequest({ workspace: '/workspace/other' }),
    },
    {
      label: 'authorization request of another feature',
      event: authorizationDecisionEvent(),
      latestDecision: authorizationDecisionRequest({ feature: 'other-feature' }),
    },
    {
      label: 'authorization request at another id',
      event: authorizationDecisionEvent(),
      latestDecision: authorizationDecisionRequest({ id: 'hd-other' }),
    },
    {
      label: 'needs-decision request at the same id',
      event: authorizationDecisionEvent(),
      latestDecision: authorizationDecisionRequest({
        source: { kind: 'needs-decision', task: '03-decide', title: 'Choose the write scope' },
      }),
    },
  ]

  for (const scenario of replyPathCases) {
    const callsBefore = relayCalls.length
    const h = await createHarness({
      ...(scenario.event === undefined ? {} : { event: scenario.event }),
      ...(scenario.latestDecision === undefined ? {} : { latestDecision: scenario.latestDecision }),
      ...(scenario.readDecisionError === undefined ? {} : { readDecisionError: scenario.readDecisionError }),
      ...(scenario.readDecisionReturnsUndefined === true ? { readDecisionReturnsUndefined: true } : {}),
      handoffAuthorizationCardClick: relay,
    })
    try {
      const outcome = await h.handle(h.callback(h.actions[0].actionId, scenario.choice ?? 'act'))
      assert.equal(outcome.outcome, 'injected', `${scenario.label}: the ordinary reply path is kept`)
      assert.equal(h.prompts.length, 1, `${scenario.label}: the ordinary user reply is injected`)
      assert.equal(relayCalls.length, callsBefore, `${scenario.label}: no Host handoff is invoked`)
      assert.equal(h.updates.length, 1)
    } finally {
      await h.close()
    }
  }

  // The authorization request's `decline` / `hold` choices keep the reply path too.
  for (const choice of ['decline', 'hold'] as const) {
    const h = await createHarness({
      event: authorizationDecisionEvent(),
      latestDecision: authorizationDecisionRequest(),
      handoffAuthorizationCardClick: relay,
    })
    try {
      const callsBefore = relayCalls.length
      const outcome = await h.handle(h.callback(h.actions[0].actionId, choice))
      assert.equal(outcome.outcome, 'injected', `authorization ${choice}: the reply path is kept`)
      assert.equal(h.prompts.length, 1)
      assert.match(h.prompts[0].content[0].text, new RegExp(`choice=${choice}`, 'u'))
      assert.equal(relayCalls.length, callsBefore, `authorization ${choice}: no Host handoff is invoked`)
      assert.equal(h.updates.length, 1)
    } finally {
      await h.close()
    }
  }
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

/* -------------------------------------------------------------------------- */
/* operator display name on the selected card                                 */
/* -------------------------------------------------------------------------- */

function selectedBody(card: FeishuCardJson): string {
  const root = card as { elements?: unknown; body?: { elements?: unknown } }
  const raw = root.body?.elements ?? root.elements
  const elements = Array.isArray(raw) ? raw as Array<{ tag?: string; content?: string }> : []
  return elements[0]?.content ?? ''
}

test('a valid click renders the resolved operator name on the English selected card and never the open_id', async () => {
  const asked: string[] = []
  const h = await createHarness({
    language: 'en',
    resolveOperatorName: async (operatorId) => {
      asked.push(operatorId)
      return 'Alice Example'
    },
  })
  try {
    const action = h.actions[0]
    const outcome = await h.handle(h.callback(action.actionId, 'act'))
    assert.equal(outcome.outcome, 'injected')
    if (outcome.outcome === 'injected') assert.equal(outcome.cardUpdated, true)
    assert.deepEqual(asked, [OPERATOR], 'the display name is resolved from the clicking operator_id')

    assert.equal(h.updates.length, 1)
    const update = h.updates[0]
    assert.equal(update.operatorId, OPERATOR, 'the updater still receives the raw operator_id')
    const legacySelected = legacySelectedCard(update.card)
    const body = legacySelected.body
    assert.match(body, /^Operator: Alice Example · 2026-12-29T10:00:00\.000Z$/mu)
    assert.equal(body.includes(OPERATOR), false, 'the selected card body never shows the raw open_id')
    assert.equal(body.includes('ou_'), false)
    assert.equal(body.includes('operator_id'), false)
    assert.ok(body.includes(action.choiceSemantics.act), 'the choice semantics are unchanged')

    const text = h.prompts[0].content[0].text
    assert.match(text, /operator_id=ou_operator_1/u, 'the controller audit message still carries operator_id')
    const consumed = (await h.store.read()).cardActions[action.actionId].consumed
    assert.equal(consumed?.operatorId, OPERATOR)
    assert.equal(consumed?.injected, true)
    assert.equal(consumed?.cardUpdated, true)
    assert.equal(h.warnings.some(message => /display name/u.test(message)), false, 'a good lookup does not warn')
  } finally {
    await h.close()
  }
})

test('a valid click renders the resolved operator name on the Chinese selected card and never the open_id', async () => {
  const h = await createHarness({ language: 'zh', resolveOperatorName: () => '海振国' })
  try {
    const action = h.actions[0]
    const outcome = await h.handle(h.callback(action.actionId, 'hold'))
    assert.equal(outcome.outcome, 'injected')
    if (outcome.outcome === 'injected') assert.equal(outcome.cardUpdated, true)
    const update = h.updates[0]
    legacySelectedCard(update.card)
    assert.equal(update.operatorId, OPERATOR)
    const body = selectedBody(update.card)
    assert.match(body, /^操作人：海振国 · 2026-12-29T10:00:00\.000Z$/mu)
    assert.equal(body.includes(OPERATOR), false)
    assert.equal(body.includes('ou_'), false)
    assert.equal(body.includes('operator_id'), false)
    assert.ok(body.includes(action.choiceSemantics.hold))
    assert.match(h.prompts[0].content[0].text, /operator_id=ou_operator_1/u)
    const consumed = (await h.store.read()).cardActions[action.actionId].consumed
    assert.equal(consumed?.operatorId, OPERATOR)
    assert.equal(consumed?.injected, true)
    assert.equal(consumed?.cardUpdated, true)
  } finally {
    await h.close()
  }
})

test('an empty operator-name lookup warns and falls back to 你 without skipping the injection or card update', async () => {
  const h = await createHarness({ language: 'zh', resolveOperatorName: () => '   ' })
  try {
    const action = h.actions[0]
    const outcome = await h.handle(h.callback(action.actionId, 'act'))
    assert.equal(outcome.outcome, 'injected')
    if (outcome.outcome === 'injected') assert.equal(outcome.cardUpdated, true)
    assert.equal(h.prompts.length, 1, 'the controller injection still happened')
    assert.equal(h.updates.length, 1, 'the card update was not skipped')
    const body = selectedBody(h.updates[0].card)
    assert.match(body, /^操作人：你 · 2026-12-29T10:00:00\.000Z$/mu)
    assert.equal(body.includes(OPERATOR), false)
    assert.ok(h.warnings.some(message => /display name/u.test(message) && /fallback/u.test(message)))
    assert.match(h.prompts[0].content[0].text, /operator_id=ou_operator_1/u)
    const consumed = (await h.store.read()).cardActions[action.actionId].consumed
    assert.equal(consumed?.injected, true)
    assert.equal(consumed?.cardUpdated, true)
  } finally {
    await h.close()
  }
})

test('a throwing operator-name lookup only warns and the card still updates with the you fallback', async () => {
  const h = await createHarness({
    language: 'en',
    resolveOperatorName: () => {
      throw new Error('contact permission denied')
    },
  })
  try {
    const action = h.actions[0]
    const outcome = await h.handle(h.callback(action.actionId, 'decline'))
    assert.equal(outcome.outcome, 'injected')
    if (outcome.outcome === 'injected') assert.equal(outcome.cardUpdated, true)
    assert.equal(h.prompts.length, 1)
    assert.equal(h.updates.length, 1)
    const body = selectedBody(h.updates[0].card)
    assert.match(body, /^Operator: you · 2026-12-29T10:00:00\.000Z$/mu)
    assert.equal(body.includes(OPERATOR), false)
    assert.ok(h.warnings.some(message => /contact permission denied/u.test(message)))
    assert.match(h.prompts[0].content[0].text, /operator_id=ou_operator_1/u)
    const consumed = (await h.store.read()).cardActions[action.actionId].consumed
    assert.equal(consumed?.operatorId, OPERATOR)
    assert.equal(consumed?.injected, true)
    assert.equal(consumed?.cardUpdated, true)
  } finally {
    await h.close()
  }
})

test('a hanging operator-name lookup times out, warns and falls back to you without blocking injection or update', async () => {
  const h = await createHarness({
    language: 'en',
    operatorNameTimeoutMs: 20,
    resolveOperatorName: () => new Promise<string>(() => undefined),
  })
  try {
    const action = h.actions[0]
    const started = Date.now()
    const outcome = await h.handle(h.callback(action.actionId, 'act'))
    assert.equal(outcome.outcome, 'injected')
    if (outcome.outcome === 'injected') assert.equal(outcome.cardUpdated, true)
    assert.ok(Date.now() - started < 2_000, 'the lookup timeout does not hang the handler')
    assert.equal(h.prompts.length, 1)
    assert.equal(h.updates.length, 1)
    const body = selectedBody(h.updates[0].card)
    assert.match(body, /^Operator: you · 2026-12-29T10:00:00\.000Z$/mu)
    assert.equal(body.includes(OPERATOR), false)
    assert.ok(h.warnings.some(message => /timed out/u.test(message)))
    assert.match(h.prompts[0].content[0].text, /operator_id=ou_operator_1/u)
    const consumed = (await h.store.read()).cardActions[action.actionId].consumed
    assert.equal(consumed?.injected, true)
    assert.equal(consumed?.cardUpdated, true)
  } finally {
    await h.close()
  }
})

test('renderNeedsHumanCardSelected names the operator and falls back without ever exposing the open_id', async () => {
  const h = await createHarness({ language: 'zh' })
  try {
    const record = h.actions[0]
    const at = '2026-12-29T10:01:00.000Z'
    const zh = renderNeedsHumanCardSelected(record, {
      choice: 'act',
      operatorId: OPERATOR,
      operatorName: '张伟',
      at,
    })
    assert.match(selectedBody(zh), /^操作人：张伟 · 2026-12-29T10:01:00\.000Z$/mu)
    assert.equal(selectedBody(zh).includes(OPERATOR), false)
    const zhSelected = legacySelectedCard(zh)
    assert.equal(zh.schema, '2.0')
    assert.deepEqual(zh.config, { update_multi: true, width_mode: 'default' })
    assert.equal(zh.open_ids, undefined)

    const zhFallback = renderNeedsHumanCardSelected(record, { choice: 'act', operatorId: OPERATOR, at })
    assert.match(selectedBody(zhFallback), /^操作人：你 · /mu)
    assert.equal(selectedBody(zhFallback).includes(OPERATOR), false)

    const zhOpenIdAsName = renderNeedsHumanCardSelected(record, {
      choice: 'act',
      operatorId: OPERATOR,
      operatorName: OPERATOR,
      at,
    })
    assert.match(selectedBody(zhOpenIdAsName), /^操作人：你 · /mu,
      'an open_id passed as a name is refused and the fallback is used')
    assert.equal(selectedBody(zhOpenIdAsName).includes(OPERATOR), false)

    const enRecord: NotificationCardActionRecord = { ...record, language: 'en' }
    const en = renderNeedsHumanCardSelected(enRecord, {
      choice: 'act',
      operatorId: OPERATOR,
      operatorName: 'Alice Example',
      at,
    })
    assert.match(selectedBody(en), /^Operator: Alice Example · 2026-12-29T10:01:00\.000Z$/mu)
    assert.equal(selectedBody(en).includes(OPERATOR), false)
    const enFallback = renderNeedsHumanCardSelected(enRecord, { choice: 'act', operatorId: OPERATOR, at })
    assert.match(selectedBody(enFallback), /^Operator: you · /mu)
    legacySelectedCard(enFallback)

    const buttons = zhSelected.buttons
    assert.equal(buttons.length, 3)
    assert.equal(buttons.every(button => button.disabled === true), true)
    assert.equal(buttons.every(button => (button.value as Record<string, unknown>).actionId === record.actionId), true)
    assert.match(JSON.stringify(buttons), /✓/u)
  } finally {
    await h.close()
  }
})

interface OperatorNameSubprocessReply {
  stdout?: string
  stderr?: string
  exitCode?: number | null
  hang?: boolean
}

class OperatorNameSubprocess implements NotifySubprocessRuntime {
  readonly calls: NotifySubprocessSpawnSpec[] = []
  readonly reply: OperatorNameSubprocessReply

  constructor(reply: OperatorNameSubprocessReply = {}) {
    this.reply = reply
  }

  spawn(spec: NotifySubprocessSpawnSpec): NotifySubprocessHandle {
    this.calls.push(spec)
    const stdout = this.reply.stdout ?? ''
    const stderr = this.reply.stderr ?? ''
    const reader = (text: string) => ({
      readFrom: () => ({ text, nextOffset: text.length, lossy: false }),
    })
    return {
      collected: { stdout: reader(stdout), stderr: reader(stderr) },
      done: this.reply.hang === true
        ? new Promise<{ exitCode: number | null }>(() => undefined)
        : Promise.resolve({ exitCode: this.reply.exitCode ?? 0, signal: null }),
      terminate: () => undefined,
    }
  }
}

test('createLarkCliOperatorNameResolver runs contact +get-user with the user identity and reads the name', async () => {
  const fake = new OperatorNameSubprocess({
    stdout: JSON.stringify({
      ok: true,
      identity: 'user',
      data: { user: { name: '海振国', user_id: OPERATOR } },
    }),
  })
  const resolve = createLarkCliOperatorNameResolver({
    subprocess: fake,
    command: 'lark-cli',
    profile: 'superagent',
  })
  assert.equal(await resolve(OPERATOR), '海振国')
  assert.equal(fake.calls.length, 1)
  const argv = fake.calls[0].argv
  assert.deepEqual([...argv].slice(0, 3), ['lark-cli', '--profile', 'superagent'])
  assert.equal(argv.includes('contact'), true)
  assert.equal(argv.includes('+get-user'), true)
  assert.equal(argv[argv.indexOf('--as') + 1], 'user', 'the contact lookup uses the user identity')
  assert.equal(argv[argv.indexOf('--user-id') + 1], OPERATOR)
  assert.equal(argv[argv.indexOf('--user-id-type') + 1], 'open_id')
  assert.equal(argv[argv.indexOf('--format') + 1], 'json')
  assert.equal(argv.includes('bot'), false, 'no bot identity is used for the name lookup')
})

test('createLarkCliOperatorNameResolver returns undefined for every failed or unusable contact lookup', async () => {
  const cases: Array<[string, OperatorNameSubprocessReply]> = [
    ['non-zero exit', { exitCode: 1, stderr: 'permission denied' }],
    ['ok:false envelope', { stdout: JSON.stringify({ ok: false, error: 'permission denied' }) }],
    ['invalid JSON', { stdout: 'not json' }],
    ['empty name', { stdout: JSON.stringify({ ok: true, data: { user: { name: '   ' } } }) }],
    ['open_id returned as a name', {
      stdout: JSON.stringify({ ok: true, data: { user: { name: OPERATOR } } }),
    }],
    ['missing user', { stdout: JSON.stringify({ ok: true, data: {} }) }],
  ]
  for (const [label, reply] of cases) {
    const fake = new OperatorNameSubprocess(reply)
    const resolve = createLarkCliOperatorNameResolver({ subprocess: fake })
    assert.equal(await resolve(OPERATOR), undefined, label)
    assert.equal(fake.calls.length, 1, label)
    assert.equal(fake.calls[0].argv.includes('+get-user'), true, label)
  }
})

test('createLarkCliOperatorNameResolver returns undefined on timeout instead of throwing', async () => {
  const fake = new OperatorNameSubprocess({ hang: true })
  const resolve = createLarkCliOperatorNameResolver({ subprocess: fake, timeoutMs: 20 })
  const started = Date.now()
  assert.equal(await resolve(OPERATOR), undefined)
  assert.ok(Date.now() - started < 1_000, 'the resolver timeout settles quickly')
  assert.equal(fake.calls.length, 1)
  assert.equal(fake.calls[0].argv.includes('contact'), true)
})
