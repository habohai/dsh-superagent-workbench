/**
 * Real Host acceptance for controller-feishu-channel/08.
 *
 * A fake `lark-cli` executable proves the whole single-select native-question
 * loop over the real Host seams:
 *
 *   im.message.receive_v1 (the bound controller p2p) opens a Feishu turn
 *   -> the real `ask_user_question` tool calls ctx.userQuestions.ask
 *   -> the bridge renders the single-select question as an interactive card
 *   -> the fake lark-cli `im +messages-send --msg-type interactive` records it
 *   -> the same existing `card.action.trigger` consumer carries the click
 *   -> the composed handler resolves the pending answer with the clicked label
 *   -> the DSH tool receives AskUserQuestionAnswer { answers: [...selected] }
 *
 * The same Host also proves that a DSH-origin question (no Feishu turn) is
 * left to the ordinary DSH answerer, and that the existing needs-human card
 * path still runs through the composed handler.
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
const BOT_OPEN_ID = 'ou_question_host_bot'
const OWNER = 'ou_question_host_owner'
const CHAT = 'oc_question_host_p2p'
const OTHER_CHAT = 'oc_question_host_other'
const CONTROLLER_SESSION = 'controller-feishu-question-host-controller'
const FEATURE = 'demo'
const NOW = '2026-12-30T00:00:00.000Z'
const QUESTION_ID = 'release-channel'
const QUESTION_TEXT = 'Which release channel should I use?'
const INBOUND_EVENT = 'im.message.receive_v1'
const CARD_EVENT = 'card.action.trigger'
const ASK_TOOL = 'ask_user_question'

// dsh-base does not mount the model-facing ask_user_question tool (the
// standard presets do); the contract profile mounts it here to drive the real
// tool call. The user-questions seam itself is already in dsh-base.
const ASK_USER_PATCH = `
- insert:
    - id: tool-ask-user
      name: '@deepseek-ai/dsh-tool-ask-user'
`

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
let gate
let gateCount = 0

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

/** Every `lark-cli im +messages-reply` the fake executable ran. */
async function replyInvocations() {
  return (await readJsonLines(invocationsFile))
    .filter(entry => entry.kind === 'send' && entry.args.includes('+messages-reply'))
}

async function questionCardSends() {
  return (await cardSends()).filter(send => send.stdin.includes(QUESTION_TEXT))
}

/** One card's option buttons (one action element per option). */
function cardButtons(card) {
  return (card.elements ?? [])
    .filter(element => element.tag === 'action')
    .flatMap(element => element.actions ?? [])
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

/** Drive the real model-facing ask_user_question tool. */
async function callAskUserQuestion(questions) {
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: `call-${Math.random().toString(36).slice(2)}`,
      name: ASK_TOOL,
      arguments: JSON.stringify({ questions }),
    }],
    signal: new AbortController().signal,
    agent: controllerHandle.agent,
  })
  const result = batch.results[0].result
  return {
    result,
    isError: result.isError,
    text: result.content.map(block => block.text ?? '').join(''),
  }
}

function questionPayload() {
  return [{
    id: QUESTION_ID,
    question: QUESTION_TEXT,
    header: 'Release channel',
    options: [
      { label: 'Stable', description: 'The already shipped channel.' },
      { label: 'Canary', description: 'Early access to the next release.' },
    ],
  }]
}

before(async () => {
  host = await openRealHost({ extraPatch: ASK_USER_PATCH })
  ctx = host.ctx

  workspace = join(host.home, 'controller-feishu-question-workspace')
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
        title: 'Controller Feishu Question Host',
        initEligible: false,
        origin: 'imported',
        planningSessionId: 'controller-feishu-question-host-domain-lead',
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

  controlDir = await mkdtemp(join(host.home, 'fake-question-lark-control-'))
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
    "  process.stdout.write(JSON.stringify({ code: 0, data: { message_id: 'om_question_card_sent' } }))",
    "} else if (args.includes('+threads-messages-list')) {",
    "  log({ kind: 'thread-lookup', args })",
    "  process.stdout.write(JSON.stringify({ items: [] }))",
    "} else if (args.includes('contact') && args.includes('+get-user')) {",
    "  log({ kind: 'contact-get-user', args })",
    "  process.stdout.write(JSON.stringify({ ok: true, data: { user: { name: 'Question Host Owner' } } }))",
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
  await waitFor(() => channel.isReady(), 'the fake im.message.receive_v1 consumer ready marker')
  await waitFor(() => consumer.isReady(), 'the fake card.action.trigger consumer ready marker')
})

after(async () => {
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

test('the real Host keeps exactly one card.action.trigger consumer and starts the inbound consumer once', async () => {
  const starts = await consumeStarts()
  assert.equal(starts.filter(entry => entry.eventKey === CARD_EVENT).length, 1,
    'exactly one existing card.action.trigger consumer')
  assert.equal(starts.filter(entry => entry.eventKey === INBOUND_EVENT).length, 1,
    'the controller Feishu inbound consumer is separate and started once')
  assert.equal(ctx.get('superagentNotifyCardCallback'), consumer)
  assert.equal(consumer.isReady(), true)
  assert.equal(channel.isReady(), true)
})

test('a Feishu-triggered controller ask_user_question is answered by a Feishu card click', async () => {
  const sendsBefore = (await questionCardSends()).length
  assert.equal(sendsBefore, 0, 'no question card exists before the Feishu turn')

  await appendEvent(INBOUND_EVENT, inboundTextEvent('om_question_trigger_1', 'Please ask me which release channel'))
  await waitFor(() => gateCount >= 1, 'the Feishu-triggered model step')
  assert.equal(channel.isFeishuTurn(CONTROLLER_SESSION), true, 'the controller turn is Feishu-originated')

  // Drive the real model-facing ask_user_question tool while the Feishu turn is open.
  const asked = callAskUserQuestion(questionPayload())
  await waitFor(async () => (await questionCardSends()).length === 1, 'the question card send')

  const [send] = await questionCardSends()
  assert.ok(send)
  assert.equal(hostFlagValue(send.args, '--as'), 'bot')
  assert.equal(hostFlagValue(send.args, '--chat-id'), CHAT)
  assert.equal(hostFlagValue(send.args, '--msg-type'), 'interactive')
  assert.equal(hostFlagValue(send.args, '--content'), '-')
  assert.equal(hostFlagValue(send.args, '--profile'), PROFILE)
  assert.equal(send.args.includes('--markdown'), false)
  const card = JSON.parse(send.stdin)
  assert.equal(card.header.title.content, 'Release channel')
  const cardText = JSON.stringify(card)
  assert.ok(cardText.includes(QUESTION_TEXT))
  assert.equal(cardText.includes('superagent-needs-human'), false, 'a question card is not a needs-human card')
  const buttons = cardButtons(card)
  assert.deepEqual(buttons.map(button => button.text.content), ['Stable', 'Canary'])
  for (const button of buttons) {
    assert.equal(button.value.kind, 'superagent-controller-question')
    assert.equal(button.value.questionId, QUESTION_ID)
    assert.equal(button.value.label, button.text.content)
  }
  assert.equal(buttons[0].value.actionId, buttons[1].value.actionId,
    'one action id covers the whole card so only the first click can answer')
  assert.match(buttons[0].value.actionId, /^cq_[0-9a-f]{32}$/u)
  const idempotencyKey = hostFlagValue(send.args, '--idempotency-key')
  assert.ok(typeof idempotencyKey === 'string' && idempotencyKey.length > 0 && idempotencyKey.length <= 50)

  // The operator clicks "Canary": the existing card.action.trigger consumer
  // delivers the callback; the composed handler resolves the pending answer.
  await appendEvent(CARD_EVENT, {
    type: 'card.action.trigger',
    event_id: 'evt-question-click-1',
    operator_id: OWNER,
    chat_id: CHAT,
    message_id: 'om_question_card_sent',
    token: 'question-callback-token',
    action_tag: 'button',
    action_value: JSON.stringify(buttons[1].value),
  })

  const result = await asked
  assert.equal(result.isError, false, `ask_user_question failed: ${result.text}`)
  assert.deepEqual(JSON.parse(result.text), {
    answers: [{ id: QUESTION_ID, selected: ['Canary'] }],
  }, 'the DSH ask_user_question tool received the clicked label as AskUserQuestionAnswer')

  // A redelivered identical callback must not answer again.
  await appendEvent(CARD_EVENT, {
    type: 'card.action.trigger',
    event_id: 'evt-question-click-1',
    operator_id: OWNER,
    chat_id: CHAT,
    message_id: 'om_question_card_sent',
    token: 'question-callback-token',
    action_tag: 'button',
    action_value: JSON.stringify(buttons[0].value),
  })
  await pause(300)
  assert.equal((await questionCardSends()).length, 1, 'a duplicate callback sends no second question card')

  // Let the Feishu turn finish and close.
  gate?.()
  gate = undefined
  await waitFor(() => channel.isFeishuTurn(CONTROLLER_SESSION) === false, 'the Feishu turn to close')
  await channel.whenRepliesSettled()
})

test('a DSH-origin ask_user_question is handed back to the ordinary DSH answerer, not taken over', async () => {
  const observed = []
  const off = ctx.on('user-questions/request', async (request) => {
    observed.push(request)
    return { answers: [{ id: QUESTION_ID, selected: ['Stable'] }] }
  })
  try {
    const sendsBefore = (await questionCardSends()).length
    const result = await callAskUserQuestion(questionPayload())
    assert.equal(result.isError, false, `ask_user_question failed: ${result.text}`)
    assert.deepEqual(JSON.parse(result.text), {
      answers: [{ id: QUESTION_ID, selected: ['Stable'] }],
    })
    assert.equal(observed.length, 1, 'the DSH answerer received the request through next()')
    assert.equal((await questionCardSends()).length, sendsBefore, 'no Feishu card was sent for a DSH-origin question')
  } finally {
    off()
  }
})

test('the existing needs-human card callback still runs through the composed handler', async () => {
  const sender = ctx.get('superagentNotify')
  assert.ok(sender, 'the Host provides the notification sender')
  const event = {
    kind: 'run.needs-human',
    workspace,
    feature: FEATURE,
    stateVersion: 'needs-human:hd-host-question@v1',
    itemKey: 'decision:hd-host-question',
    tickets: [],
    humanDecision: {
      id: 'hd-host-question',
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
  const buttons = (card.elements ?? [])
    .filter(element => element.tag === 'action' || element.tag === 'column_set')
  const flat = buttons.flatMap(element => element.tag === 'action'
    ? element.actions ?? []
    : (element.columns ?? []).flatMap(column => column.elements ?? []))
  const act = flat.find(button => button.value?.choice === 'act')
  assert.ok(act, 'the needs-human card has its act button')

  const before = await ctx.sessionQuery.readSession(CONTROLLER_SESSION)
  const choiceActionId = act.value.actionId
  await appendEvent(CARD_EVENT, {
    type: 'card.action.trigger',
    event_id: 'evt-needs-human-after-compose',
    operator_id: OWNER,
    chat_id: CHAT,
    message_id: 'om_card_host_sent',
    token: 'needs-human-token',
    action_tag: 'button',
    action_value: JSON.stringify({ kind: 'superagent-needs-human', actionId: choiceActionId, choice: 'act' }),
  })
  await waitFor(async () => {
    const snapshot = await ctx.sessionQuery.readSession(CONTROLLER_SESSION)
    return snapshot.events.filter(event => event.type === 'user/message').length > before.events.filter(event => event.type === 'user/message').length
  }, 'the needs-human choice prompt after the composed handler')
  const afterSnapshot = await ctx.sessionQuery.readSession(CONTROLLER_SESSION)
  const text = afterSnapshot.events
    .filter(event => event.type === 'user/message')
    .map(event => {
      const content = event.data?.content
      if (typeof content === 'string') return content
      if (!Array.isArray(content)) return ''
      return content.filter(block => block?.type === 'text').map(block => block.text).join('')
    })
    .join('\n')
  assert.ok(text.includes(choiceActionId), 'the needs-human choice reached the controller session')
  gate?.()
  gate = undefined
  await controllerHandle.agent.whenIdle()
})
