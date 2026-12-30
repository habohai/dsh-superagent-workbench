/**
 * Real Host acceptance for controller-feishu-channel/10.
 *
 * A fake `lark-cli` executable proves the whole tool-approval loop over the
 * real Host seams:
 *
 *   im.message.receive_v1 (the bound controller p2p) opens a Feishu turn
 *   -> the real tools pipeline asks `tools/pre-execute` and calls
 *      `ctx.approval.request` (the real ApprovalService)
 *   -> the bridge renders the request as an interactive card showing the
 *      tool name and the readable `displayReason`
 *   -> the fake lark-cli `im +messages-send --msg-type interactive` records it
 *   -> the same existing `card.action.trigger` consumer carries the click
 *   -> the composed handler resolves the approval waterfall with
 *      `allowed-once` / `rejected` / `cancelled`
 *   -> the tool runs only after "Allow once", is denied after "Reject", and is
 *      never allowed by cancellation or a late click.
 *
 * The same Host also proves that a DSH-origin approval is handed to the
 * ordinary DSH answerer with `next()` (and sends no card), that a click from a
 * chat that is not the bound p2p is ignored, and that the existing
 * needs-human card callback still runs through the composed handler.
 */

import assert from 'node:assert/strict'
import { appendFile, chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { emitText } from './helpers/workspace-run-script.mjs'

const ROOT = process.cwd()
const PROFILE = 'free-bot'
const BOT_OPEN_ID = 'ou_approval_host_bot'
const OWNER = 'ou_approval_host_owner'
const CHAT = 'oc_approval_host_p2p'
const OTHER_CHAT = 'oc_approval_host_other'
const CONTROLLER_SESSION = 'controller-feishu-approval-host-controller'
const FEATURE = 'demo'
const NOW = '2026-12-30T00:00:00.000Z'
const INBOUND_EVENT = 'im.message.receive_v1'
const CARD_EVENT = 'card.action.trigger'
const APPROVAL_TOOL = 'superagent_portfolio'
const APPROVAL_REASON = 'The portfolio workspaces read needs to run for this test.'
const APPROVAL_DISPLAY_EN = 'The portfolio workspaces read wants to run for this test.'
const APPROVAL_DISPLAY_ZH = '总控想为本次测试读取工作区列表。'
const APPROVAL_ACTION_KIND = 'superagent-controller-approval'

let host
let ctx
let channel
let consumer
let workspace
let dataDir
let invocationsFile
let startsFile
let controlDir
let adapterDispose
let controllerHandle
let approvalAskListener
let approvalExecuteListener
let gate
let gateCount = 0
let approvalToolExecutions = 0

function hostFlagValue(argv, flag) {
  const index = argv.indexOf(flag)
  return index === -1 ? undefined : argv[index + 1]
}

async function readText(path) {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return ''
  }
}

async function readJsonLines(path) {
  const text = await readText(path)
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line))
}

async function waitFor(predicate, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

function pause(ms = 50) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function eventsPath(eventKey) {
  return join(controlDir, `events.ndjson.${eventKey}`)
}

async function appendEvent(eventKey, event) {
  await appendFile(eventsPath(eventKey), `${JSON.stringify(event)}\n`, 'utf8')
}

async function consumeStarts() {
  return readJsonLines(startsFile)
}

/** Every `lark-cli` card send (`--msg-type interactive`). */
async function cardSends() {
  return (await readJsonLines(invocationsFile))
    .filter(entry => entry.kind === 'send' && hostFlagValue(entry.args, '--msg-type') === 'interactive')
}

/** Every button of a Card 2.0 card, across its column_set rows. */
function cardButtons(card) {
  return (card.body?.elements ?? [])
    .filter(element => element.tag === 'column_set')
    .flatMap(element => (element.columns ?? []).flatMap(column => column.elements ?? []))
}

/** The callback value a Card 2.0 button carries in its single behavior. */
function buttonValue(button) {
  return (button.behaviors ?? [])[0]?.value
}

/** A human decision card's buttons (Card 2.0: body.elements → column_set → column). */
function decisionCardButtons(card) {
  return (card.body?.elements ?? [])
    .filter(element => element.tag === 'column_set')
    .flatMap(element => (element.columns ?? []).flatMap(column => column.elements ?? []))
    .filter(element => element.tag === 'button')
}

/** A human decision card's buttons (Card 2.0: body.elements → column_set → column). */
function decisionCardButtons(card) {
  return (card.body?.elements ?? [])
    .filter(element => element.tag === 'column_set')
    .flatMap(element => (element.columns ?? []).flatMap(column => column.elements ?? []))
    .filter(element => element.tag === 'button')
}

/** Every interactive card send carrying a controller-approval button. */
async function approvalCardSends() {
  const sends = []
  for (const send of await cardSends()) {
    let card
    try {
      card = JSON.parse(send.stdin)
    } catch {
      continue
    }
    const buttons = cardButtons(card)
    if (buttons.some(button => buttonValue(button)?.kind === APPROVAL_ACTION_KIND)) {
      sends.push({ ...send, card, buttons })
    }
  }
  return sends
}

function inboundTextEvent(messageId, content, overrides = {}) {
  return {
    type: INBOUND_EVENT,
    event_id: `evt-${messageId}`,
    message_id: messageId,
    chat_id: CHAT,
    chat_type: 'p2p',
    message_type: 'text',
    content,
    sender_id: OWNER,
    sender_type: 'user',
    create_time: '1790000000000',
    ...overrides,
  }
}

function approvalClick(button, overrides = {}) {
  return {
    type: CARD_EVENT,
    event_id: 'evt-approval-click-default',
    operator_id: OWNER,
    chat_id: CHAT,
    message_id: 'om_approval_card_sent',
    token: 'approval-callback-token',
    action_tag: 'button',
    action_value: JSON.stringify(buttonValue(button)),
    ...overrides,
  }
}

/** Drive the real tools pipeline through the approval seam for the probe tool. */
async function callApprovalTool(callId, signal = new AbortController().signal) {
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: APPROVAL_TOOL,
      arguments: JSON.stringify({ action: 'workspaces' }),
    }],
    signal,
    agent: controllerHandle.agent,
  })
  const result = batch.results[0].result
  return {
    result,
    isError: result.isError,
    text: result.content.map(block => block.text ?? '').join(''),
  }
}

async function approvalAudit() {
  const snapshot = await ctx.sessionQuery.readSession(CONTROLLER_SESSION)
  return {
    asked: snapshot.events.filter(event => event.type === 'approval/asked'),
    decided: snapshot.events.filter(event => event.type === 'approval/decided'),
  }
}

function waitForGate(target) {
  return waitFor(() => gateCount >= target, `the model gate ${target}`)
}

function releaseGate() {
  const release = gate
  gate = undefined
  release?.()
}

async function closeFeishuTurn() {
  releaseGate()
  await waitFor(() => channel.isFeishuTurn(CONTROLLER_SESSION) === false, 'the Feishu turn to close')
  await channel.whenRepliesSettled()
}

before(async () => {
  host = await openRealHost()
  ctx = host.ctx

  workspace = join(host.home, 'controller-feishu-approval-workspace')
  await mkdir(join(workspace, '.scratch', FEATURE, 'issues'), { recursive: true })
  await writeFile(join(workspace, '.scratch', FEATURE, 'issues', '01-first.md'), [
    '# 01: first ticket',
    '',
    '**Status:** ready-for-agent',
    '**Execution:** blocked',
    '',
  ].join('\n'), 'utf8')

  dataDir = join(host.home, 'data', 'dsh-superagent-workbench')
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(dataDir, 'notification-quiet-hours.json'),
    JSON.stringify({ enabled: false, start: '22:00', end: '08:00' }), 'utf8')
  await writeFile(join(dataDir, 'notifications.json'), JSON.stringify({
    version: 1,
    subscriptions: [],
    workspaceSwitches: [{ workspace, enabled: true, chatId: CHAT }],
    featureSwitches: [],
    lastSent: {},
    bucket: {},
    pending: [],
  }), 'utf8')
  await writeFile(join(dataDir, 'workspaces.json'), JSON.stringify({
    version: 1,
    workspaces: {
      [workspace]: {
        root: workspace,
        title: 'Controller Feishu Approval Host',
        initEligible: false,
        origin: 'imported',
        planningSessionId: 'controller-feishu-approval-host-domain-lead',
        createdAt: NOW,
        updatedAt: NOW,
      },
    },
  }), 'utf8')
  await writeFile(join(dataDir, 'portfolio-controller.json'), JSON.stringify({
    version: 1,
    controller: {
      sessionId: CONTROLLER_SESSION,
      name: 'Portfolio Controller',
      createdAt: NOW,
      updatedAt: NOW,
      promptedAt: NOW,
    },
  }), 'utf8')
  await writeFile(join(dataDir, 'controller-feishu-binding.json'), JSON.stringify({
    version: 1,
    role: 'controller',
    status: 'bound',
    binding: {
      kind: 'p2p',
      conversation: { chatId: CHAT },
      profile: PROFILE,
      botOpenId: BOT_OPEN_ID,
      source: 'manual',
      boundAt: NOW,
    },
  }), 'utf8')

  controlDir = await mkdtemp(join(host.home, 'fake-approval-lark-control-'))
  invocationsFile = join(controlDir, 'invocations.jsonl')
  startsFile = join(controlDir, 'consume-starts.log')
  await writeFile(invocationsFile, '', 'utf8')
  await writeFile(startsFile, '', 'utf8')
  for (const eventKey of [INBOUND_EVENT, CARD_EVENT]) {
    await writeFile(eventsPath(eventKey), '', 'utf8')
  }

  const scriptPath = join(controlDir, 'lark-cli.mjs')
  const script = [
    '#!/usr/bin/env node',
    "import { appendFileSync, readFileSync } from 'node:fs'",
    `const DIR = ${JSON.stringify(controlDir)}`,
    `const EVENTS = ${JSON.stringify(controlDir)}`,
    "const LOG = DIR + '/invocations.jsonl'",
    "const STARTS = DIR + '/consume-starts.log'",
    'const args = process.argv.slice(2)',
    "const log = entry => appendFileSync(LOG, JSON.stringify(entry) + '\\n')",
    "const stdin = () => { try { return readFileSync(0, 'utf8') } catch { return '' } }",
    "if (args.includes('event') && args.includes('consume')) {",
    "  const eventKey = args[args.indexOf('consume') + 1]",
    "  appendFileSync(STARTS, JSON.stringify({ pid: process.pid, eventKey, args }) + '\\n')",
    "  process.on('SIGTERM', () => process.exit(0))",
    "  process.stderr.write('[event] consuming as bot\\n')",
    "  process.stderr.write('[event] ready event_key=' + eventKey + '\\n')",
    '  let emitted = 0',
    '  const tick = () => {',
    "    let content = ''",
    "    try { content = readFileSync(EVENTS + '/events.ndjson.' + eventKey, 'utf8') } catch { content = '' }",
    "    const lines = content.split('\\n').filter(Boolean)",
    "    while (emitted < lines.length) { process.stdout.write(lines[emitted] + '\\n'); emitted += 1 }",
    '  }',
    '  tick()',
    '  setInterval(tick, 20)',
    "} else if (args.includes('+messages-send') || args.includes('+messages-reply')) {",
    "  log({ kind: 'send', args, stdin: stdin() })",
    "  process.stdout.write(JSON.stringify({ code: 0, data: { message_id: 'om_approval_card_sent' } }))",
    "} else if (args.includes('+threads-messages-list')) {",
    "  log({ kind: 'thread-lookup', args })",
    "  process.stdout.write(JSON.stringify({ items: [] }))",
    "} else if (args.includes('contact') && args.includes('+get-user')) {",
    "  log({ kind: 'contact-get-user', args })",
    "  process.stdout.write(JSON.stringify({ ok: true, data: { user: { name: 'Approval Host Owner' } } }))",
    "} else if (args.includes('api')) {",
    "  log({ kind: 'api', args, stdin: stdin() })",
    "  process.stdout.write(JSON.stringify({ code: 0, msg: 'ok' }))",
    '} else {',
    "  log({ kind: 'other', args, stdin: stdin() })",
    "  process.stdout.write('{}')",
    '}',
  ].join('\n') + '\n'
  await writeFile(scriptPath, script, 'utf8')
  await chmod(scriptPath, 0o755)

  const { LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  )
  class ScriptedAdapter extends LlmAdapter {
    async *stream(options) {
      if (options?.purpose !== undefined) {
        yield* emitText('acknowledged')
        return
      }
      gateCount += 1
      await new Promise(resolve => { gate = resolve })
      yield* emitText('acknowledged')
    }
  }
  adapterDispose = ctx.llm.registerAdapter(['harness-fake'], new ScriptedAdapter())

  controllerHandle = await ctx.agents.create({
    sessionId: CONTROLLER_SESSION,
    meta: { cwd: dataDir },
    agentOptions: { provider: 'harness-fake', model: 'fake-model' },
  })
  // openRealHost boots with DSH_PERMISSION_MODE=danger-full-access, whose
  // base approval policy is the deterministic `never` (rejected before any
  // answerer). Switch this live controller agent to `ask` so the real
  // approval/request waterfall (and the bridge) is exercised.
  ctx.get('approval').setPolicy(controllerHandle.agent, 'ask')

  const pluginModule = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({
    notify: {
      larkCli: {
        transport: 'lark-cli',
        command: scriptPath,
        profile: PROFILE,
        chatAllowlist: [CHAT],
        cardCallbacks: true,
      },
    },
  }))

  channel = ctx.get('superagentControllerFeishu')
  consumer = ctx.get('superagentNotifyCardCallback')
  assert.ok(channel, 'the Host provides the superagentControllerFeishu service')
  assert.ok(consumer, 'the Host provides the existing card callback consumer')
  assert.ok(ctx.get('approval'), 'the Host provides the real ApprovalService')
  await waitFor(() => channel.isReady(), 'the fake im.message.receive_v1 consumer ready marker')
  await waitFor(() => consumer.isReady(), 'the fake card.action.trigger consumer ready marker')

  // Drive the real model-facing, Portfolio-Controller-allowlisted
  // `superagent_portfolio` read action through the real tools/pre-execute
  // waterfall; its `workspaces` action mutates nothing and needs no approval
  // of its own.
  approvalAskListener = ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name !== APPROVAL_TOOL || exec.arguments?.action !== 'workspaces') return next()
    return {
      kind: 'ask',
      reason: APPROVAL_REASON,
      displayReason: { en: APPROVAL_DISPLAY_EN, zh: APPROVAL_DISPLAY_ZH },
    }
  })
  approvalExecuteListener = ctx.on('tools/execute', (exec, next) => {
    if (exec.name === APPROVAL_TOOL && exec.arguments?.action === 'workspaces') approvalToolExecutions += 1
    return next()
  })
})

after(async () => {
  try {
    approvalAskListener?.()
    approvalExecuteListener?.()
  } catch {
    // The Host may already be closed.
  }
  try {
    adapterDispose?.()
  } catch {
    // The Host may already be closed.
  }
  try {
    await controllerHandle?.dispose()
  } catch {
    // The Host may already be closed.
  }
  await host?.close()
})

test('the Host keeps exactly one card.action.trigger consumer after composing the approval bridge', async () => {
  const starts = await consumeStarts()
  assert.equal(starts.filter(entry => entry.eventKey === CARD_EVENT).length, 1,
    'exactly one existing card.action.trigger consumer')
  assert.equal(starts.filter(entry => entry.eventKey === INBOUND_EVENT).length, 1,
    'the controller Feishu inbound consumer is separate and started once')
  assert.equal(ctx.get('superagentNotifyCardCallback'), consumer)
  assert.equal(consumer.isReady(), true)
  assert.equal(channel.isReady(), true)
})

test('a Feishu-triggered tool approval is answered by an Allow once card click and the real tool pipeline receives allowed-once', async () => {
  const cardsBefore = (await approvalCardSends()).length
  const gateBefore = gateCount
  const toolCallsBefore = approvalToolExecutions
  const auditBefore = await approvalAudit()

  await appendEvent(INBOUND_EVENT, inboundTextEvent('om_approval_trigger_allow', 'Please run the portfolio read.'))
  await waitForGate(gateBefore + 1)
  assert.equal(channel.isFeishuTurn(CONTROLLER_SESSION), true, 'the controller turn is Feishu-originated')

  // Drive the real tools pipeline through tools/pre-execute -> approval/request.
  const pendingCall = callApprovalTool('call-approval-allow-once')
  await waitFor(async () => (await approvalCardSends()).length === cardsBefore + 1, 'the approval card send')
  const send = (await approvalCardSends()).at(-1)
  assert.ok(send, 'the approval card was sent')
  assert.equal(hostFlagValue(send.args, '--as'), 'bot')
  assert.equal(hostFlagValue(send.args, '--chat-id'), CHAT)
  assert.equal(hostFlagValue(send.args, '--msg-type'), 'interactive')
  assert.equal(hostFlagValue(send.args, '--content'), '-')
  assert.equal(hostFlagValue(send.args, '--profile'), PROFILE)
  assert.equal(send.args.includes('--markdown'), false)

  const card = send.card
  const cardText = JSON.stringify(card)
  assert.ok(cardText.includes(APPROVAL_TOOL), 'the approval card names the tool')
  assert.ok(cardText.includes(APPROVAL_DISPLAY_EN), 'the approval card shows the readable displayReason')
  assert.equal(cardText.includes(APPROVAL_REASON), false, 'displayReason wins over the plain reason')
  assert.equal(cardText.includes(APPROVAL_DISPLAY_ZH), false, 'the English Host language uses the English text')
  assert.equal(cardText.toLowerCase().includes('always'), false)
  assert.equal(cardText.toLowerCase().includes('permanent'), false)
  assert.equal(cardText.includes('永久'), false)
  assert.equal(card.schema, '2.0')
  assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' })
  assert.equal(card.elements, undefined, 'Card 2.0 keeps its elements in body.elements')
  const row = (card.body?.elements ?? []).find(element => element.tag === 'column_set')
  assert.ok(row, 'the choices share one column_set row')
  assert.equal(row.flex_mode, 'none')
  assert.deepEqual(row.columns.map(column => [column.width, column.weight]),
    [['weighted', 1], ['weighted', 1]])

  const buttons = send.buttons
  assert.equal(buttons.length, 2, 'the card offers exactly Allow once and Reject')
  assert.deepEqual(buttons.map(button => button.text.content), ['Allow once', 'Reject'])
  assert.deepEqual(buttons.map(button => button.type), ['primary', 'default'])
  assert.deepEqual(buttons.map(button => button.width), ['fill', 'fill'])
  assert.deepEqual(buttons.map(button => buttonValue(button).choice), ['allow-once', 'reject'])
  for (const button of buttons) {
    assert.equal(button.value, undefined, 'Card 2.0 carries the callback in behaviors, not a top-level value')
    assert.equal(button.behaviors.length, 1)
    assert.equal(button.behaviors[0].type, 'callback')
  }
  assert.equal(buttonValue(buttons[0]).kind, APPROVAL_ACTION_KIND)
  assert.equal(buttonValue(buttons[0]).actionId, buttonValue(buttons[1]).actionId,
    'one action id covers the whole approval so only the first click can decide')
  assert.match(buttonValue(buttons[0]).actionId, /^ca_[0-9a-f]{32}$/u)
  const idempotencyKey = hostFlagValue(send.args, '--idempotency-key')
  assert.ok(typeof idempotencyKey === 'string' && idempotencyKey.length > 0 && idempotencyKey.length <= 50)

  // A click from a chat that is not the bound p2p is ignored and does not
  // decide the approval.
  let settled = false
  void pendingCall.then(() => { settled = true })
  await appendEvent(CARD_EVENT, approvalClick(buttons[0], {
    event_id: 'evt-approval-other-chat',
    chat_id: OTHER_CHAT,
  }))
  await pause(400)
  assert.equal(settled, false, 'a click from a non-bound chat does not decide the approval')
  assert.equal((await approvalAudit()).decided.length, auditBefore.decided.length)

  // The bound operator clicks "Allow once": the one existing consumer
  // delivers the callback and the real approval/request resolves.
  await appendEvent(CARD_EVENT, approvalClick(buttons[0], { event_id: 'evt-approval-allow-once-1' }))
  const allowed = await pendingCall
  assert.equal(allowed.isError, false, `the allowlisted portfolio read failed after Allow once: ${allowed.text}`)
  assert.equal(approvalToolExecutions, toolCallsBefore + 1, 'the tool ran exactly once after Allow once')

  const auditAfter = await approvalAudit()
  const newAsked = auditAfter.asked.slice(auditBefore.asked.length)
  const newDecided = auditAfter.decided.slice(auditBefore.decided.length)
  assert.equal(newAsked.length, 1, 'the real ApprovalService logged one approval/asked pair')
  assert.equal(newAsked[0].data.toolName, APPROVAL_TOOL)
  assert.equal(newAsked[0].data.reason, APPROVAL_REASON)
  assert.equal(newDecided.length, 1, 'the real ApprovalService logged one approval/decided pair')
  assert.equal(newDecided[0].data.outcome, 'allowed-once', 'the real approval result is allowed-once')
  assert.equal(newDecided[0].data.id, newAsked[0].data.id, 'asked and decided share one audit id')

  // A redelivered identical callback must not decide again or run the tool again.
  await appendEvent(CARD_EVENT, approvalClick(buttons[0], { event_id: 'evt-approval-allow-once-1' }))
  await pause(400)
  assert.equal(approvalToolExecutions, toolCallsBefore + 1, 'a duplicate callback does not run the tool again')
  assert.equal((await approvalAudit()).decided.length, auditAfter.decided.length,
    'a duplicate callback appends no second approval/decided record')
  assert.equal((await approvalCardSends()).length, cardsBefore + 1, 'a duplicate callback sends no second approval card')

  await closeFeishuTurn()
})

test('a Reject click returns rejected and an aborted request returns cancelled, with a late Allow once click ignored', async () => {
  const cardsBefore = (await approvalCardSends()).length
  const gateBefore = gateCount
  const toolCallsBefore = approvalToolExecutions
  const auditBefore = await approvalAudit()

  await appendEvent(INBOUND_EVENT, inboundTextEvent('om_approval_trigger_reject', 'Please run the portfolio read again.'))
  await waitForGate(gateBefore + 1)
  assert.equal(channel.isFeishuTurn(CONTROLLER_SESSION), true, 'the controller turn is Feishu-originated')

  // Reject: the real pipeline denies the tool.
  const rejectedCall = callApprovalTool('call-approval-reject')
  await waitFor(async () => (await approvalCardSends()).length === cardsBefore + 1, 'the reject approval card')
  let send = (await approvalCardSends()).at(-1)
  assert.ok(send)
  await appendEvent(CARD_EVENT, approvalClick(send.buttons[1], { event_id: 'evt-approval-reject-1' }))
  const rejected = await rejectedCall
  assert.equal(rejected.isError, true, 'Reject denies the tool call')
  assert.ok(rejected.text.toLowerCase().includes('reject'), `the pipeline denial names the rejection: ${rejected.text}`)
  assert.equal(approvalToolExecutions, toolCallsBefore, 'the tool did not run after Reject')

  let auditAfter = await approvalAudit()
  let newDecided = auditAfter.decided.slice(auditBefore.decided.length)
  assert.equal(newDecided.length, 1)
  assert.equal(newDecided[0].data.outcome, 'rejected', 'the real approval result is rejected')

  // Cancellation/timeout: aborting the request signal settles the approval as
  // cancelled and never allows the tool.
  const abort = new AbortController()
  const cancelledCall = callApprovalTool('call-approval-cancelled', abort.signal)
  await waitFor(async () => (await approvalCardSends()).length === cardsBefore + 2, 'the cancelled approval card')
  send = (await approvalCardSends()).at(-1)
  assert.ok(send)
  const cancelledActionId = buttonValue(send.buttons[0]).actionId
  abort.abort(new Error('the approval timed out'))
  const cancelled = await cancelledCall
  assert.equal(cancelled.isError, true, 'a cancelled approval never allows the tool')
  assert.equal(approvalToolExecutions, toolCallsBefore, 'the tool did not run after cancellation')

  auditAfter = await approvalAudit()
  newDecided = auditAfter.decided.slice(auditBefore.decided.length)
  assert.equal(newDecided.length, 2)
  assert.equal(newDecided[1].data.outcome, 'cancelled', 'the real approval result is cancelled')
  const decidedCount = auditAfter.decided.length

  // The stale card's Allow once button must not decide after the abort.
  await appendEvent(CARD_EVENT, approvalClick(send.buttons[0], { event_id: 'evt-approval-cancelled-late-allow' }))
  await pause(400)
  const afterLateClick = await approvalAudit()
  assert.equal(afterLateClick.decided.length, decidedCount,
    'a late Allow once click on an invalidated card appends no decision')
  assert.equal(approvalToolExecutions, toolCallsBefore, 'a late Allow once click does not run the tool')
  assert.ok(cancelledActionId.length > 0)

  await closeFeishuTurn()
})

test('a DSH-origin approval is delegated with next() to the ordinary DSH answerer and sends no card', async () => {
  const cardsBefore = (await approvalCardSends()).length
  const gateBefore = gateCount
  const toolCallsBefore = approvalToolExecutions
  const observed = []
  const off = ctx.on('approval/request', async (request) => {
    observed.push(request)
    return 'allowed-once'
  })
  try {
    await ctx.sessionController.prompt({
      requestId: 'host-dsh-origin-approval-request',
      sessionId: CONTROLLER_SESSION,
      mode: 'queue',
      content: [{ type: 'text', text: 'a DSH-origin approval prompt' }],
    }, new AbortController().signal)
    await waitForGate(gateBefore + 1)
    assert.equal(channel.isFeishuTurn(CONTROLLER_SESSION), false, 'a DSH-origin turn is not a Feishu turn')

    const allowed = await callApprovalTool('call-approval-dsh-origin')
    assert.equal(allowed.isError, false, `the ordinary DSH answerer handled the DSH-origin approval: ${allowed.text}`)
    assert.equal(observed.length, 1, 'the ordinary DSH answerer received the request through next()')
    assert.equal(observed[0].toolName, APPROVAL_TOOL)
    assert.equal(approvalToolExecutions, toolCallsBefore + 1, 'the DSH-origin allow came from the ordinary DSH answerer')
    assert.equal((await approvalCardSends()).length, cardsBefore,
      'no approval card was sent for a DSH-origin turn')
  } finally {
    off()
    releaseGate()
  }
  await controllerHandle.agent.whenIdle()
  await channel.whenRepliesSettled()
})

test('the existing needs-human card callback still runs after the approval bridge is composed in', async () => {
  const sender = ctx.get('superagentNotify')
  assert.ok(sender, 'the Host provides the notification sender')
  const event = {
    kind: 'run.needs-human',
    workspace,
    feature: FEATURE,
    stateVersion: 'needs-human:hd-host-approval@v1',
    itemKey: 'decision:hd-host-approval',
    tickets: [],
    humanDecision: {
      id: 'hd-host-approval',
      version: 1,
      task: '01-first',
      title: 'Choose the write scope',
      decide: 'Allow src/outside-scope.ts?',
      whyNow: 'The ticket stopped because the write scope is too narrow.',
      recommendation: 'Widen the write scope and rerun the ticket.',
      howToReply: 'Reply 1 to agree / 2 to say something else / 3 to leave it for now.',
    },
  }
  const published = await sender.publish(event)
  assert.equal(published.results[0].outcome, 'sent')

  const sends = await cardSends()
  const needsSend = sends.find(send => send.stdin.includes('Choose the write scope'))
  assert.ok(needsSend, 'the needs-human decision card was sent')
  const card = JSON.parse(needsSend.stdin)
  assert.equal(card.schema, '2.0', 'a human decision card is Card 2.0')
  const act = decisionCardButtons(card)
    .find(button => button.behaviors?.[0]?.value?.choice === 'act')
  assert.ok(act, 'the needs-human card has its act button')

  const before = await ctx.sessionQuery.readSession(CONTROLLER_SESSION)
  const gateBefore = gateCount
  const choiceActionId = act.behaviors[0].value.actionId
  await appendEvent(CARD_EVENT, {
    type: CARD_EVENT,
    event_id: 'evt-needs-human-after-approval-compose',
    operator_id: OWNER,
    chat_id: CHAT,
    message_id: 'om_card_host_sent',
    token: 'needs-human-token',
    action_tag: 'button',
    action_value: JSON.stringify({ kind: 'superagent-needs-human', actionId: choiceActionId, choice: 'act' }),
  })
  await waitFor(async () => {
    const snapshot = await ctx.sessionQuery.readSession(CONTROLLER_SESSION)
    return snapshot.events.filter(entry => entry.type === 'user/message').length
      > before.events.filter(entry => entry.type === 'user/message').length
  }, 'the needs-human choice prompt after the composed handler')
  const afterSnapshot = await ctx.sessionQuery.readSession(CONTROLLER_SESSION)
  const text = afterSnapshot.events
    .filter(entry => entry.type === 'user/message')
    .map(entry => {
      const content = entry.data?.content
      if (typeof content === 'string') return content
      if (!Array.isArray(content)) return ''
      return content.filter(block => block?.type === 'text').map(block => block.text).join('')
    })
    .join('\n')
  assert.ok(text.includes(choiceActionId), 'the needs-human choice reached the controller session')

  // The injected needs-human prompt starts an ordinary (non-Feishu) turn.
  await waitForGate(gateBefore + 1)
  releaseGate()
  await controllerHandle.agent.whenIdle()
})
