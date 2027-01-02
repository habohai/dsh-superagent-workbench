/**
 * Real Host acceptance for controller-feishu-channel/08 and /09.
 *
 * A fake `lark-cli` executable proves the native-question loops over the real
 * Host seams:
 *
 *   im.message.receive_v1 (the bound controller p2p) opens a Feishu turn
 *   -> the real `ask_user_question` tool calls ctx.userQuestions.ask
 *   -> the bridge renders the question as an interactive card
 *   -> the fake lark-cli `im +messages-send --msg-type interactive` records it
 *   -> the same existing `card.action.trigger` consumer carries the click
 *   -> the composed handler resolves the pending answer with the clicked label
 *   -> the DSH tool receives AskUserQuestionAnswer { answers: [...selected] }
 *
 * /09 adds a multi-select Card 2.0 form submit, an ordered one-card-at-a-time
 * multi-question batch, and the plan-review / approval intents (driven
 * through the real ctx.userQuestions.ask, because the model-facing tool does
 * not carry intent fields). The same Host also proves that a DSH-origin
 * question (no Feishu turn) is left to the ordinary DSH answerer, and that
 * the existing needs-human card path still runs through the composed handler.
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
const DOMAIN_LEAD_SESSION = 'controller-feishu-question-host-domain-lead'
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

// dl-human-questions/05: the shipped Desktop/Web assembly mounts the bundled
// api-remotes forwarder before this workbench plugin. This startup patch makes
// the real forwarder register its `user-questions/request` listener first, so
// the regression at the end of this file can distinguish a prepended bridge
// from an appended one. The first Host above deliberately omits it because its
// "ordinary DSH answerer" is a test-registered listener placed after the
// forwarder would hold the waterfall.
const ASK_USER_WITH_FORWARDER_PATCH = `
- insert:
    - id: tool-ask-user
      name: '@deepseek-ai/dsh-tool-ask-user'
    - id: api-remotes
      name: '@deepseek-ai/dsh-api-remotes'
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
let domainLeadHandle
let gateCount = 0
const waitingSteps = []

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

/** Release the one scripted model step that is waiting on the gate. */
async function releaseStep(timeoutMs = 30_000) {
  await waitFor(() => waitingSteps.length > 0, 'a waiting model step', timeoutMs)
  const resolve = waitingSteps.shift()
  resolve?.()
}

/** Open a Feishu-originated turn whose first model step is held at the gate. */
async function startFeishuTurn(messageId, text) {
  const before = gateCount
  await appendEvent(INBOUND_EVENT, inboundTextEvent(messageId, text))
  await waitFor(() => gateCount > before, 'the Feishu-triggered model step')
  await waitFor(() => channel.isFeishuTurn(CONTROLLER_SESSION) === true, 'the controller Feishu turn origin')
}

/** Let the held model step finish and wait for the Feishu turn to close. */
async function finishFeishuTurn() {
  await releaseStep()
  await waitFor(() => channel.isFeishuTurn(CONTROLLER_SESSION) === false, 'the Feishu turn to close')
  await channel.whenRepliesSettled()
  await controllerHandle.agent.whenIdle()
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

/** The text of every real human prompt in the controller Session. */
async function controllerHumanMessageTexts() {
  const snapshot = await ctx.sessionQuery.readSession(CONTROLLER_SESSION)
  return snapshot.events
    .filter(event => event.type === 'user/message' && event.data?.source?.kind === 'user')
    .map(event => {
      const content = event.data?.content
      if (typeof content === 'string') return content
      if (!Array.isArray(content)) return ''
      return content.filter(block => block?.type === 'text').map(block => block.text).join('')
    })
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

/** Every `lark-cli im messages patch` card update. */
async function cardPatches() {
  return (await readJsonLines(invocationsFile)).filter(entry => entry.kind === 'patch')
}

/** Parse the replacement card a fake patch invocation received on stdin. */
function patchedCard(entry) {
  const outer = JSON.parse(entry.stdin)
  return JSON.parse(outer.content)
}

/** Every DL decision card send (tagged by the Domain Lead source line). */
async function dlDecisionCardSends(text) {
  return (await cardSends()).filter(send => send.stdin.includes(text))
}

/**
 * One card's option buttons: Card 2.0 body-level buttons plus the buttons
 * inside the one responsive `flow` `column_set`, in element order.
 */
function cardButtons(card) {
  return (card.body?.elements ?? [])
    .flatMap(element => {
      if (element.tag === 'button') return [element]
      if (element.tag !== 'column_set') return []
      return (element.columns ?? []).flatMap(column => column.elements ?? [])
        .filter(child => child.tag === 'button')
    })
    .map(element => ({ ...element, value: element.behaviors?.[0]?.value }))
}

/**
 * Assert one settled DL question card is the short button-less receipt
 * (notification-experience/13) and return its single markdown line.
 */
function buttonlessReceiptLine(card, label) {
  assert.equal(card.schema, '2.0', `${label}: Card 2.0`)
  assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' }, `${label}: default width`)
  assert.equal(card.header?.template, 'grey', `${label}: grey receipt header`)
  const elements = card.body?.elements ?? []
  assert.equal(elements.length, 1, `${label}: the receipt has exactly one body element`)
  assert.equal(elements[0].tag, 'markdown', `${label}: only the receipt line`)
  const text = JSON.stringify(card)
  for (const forbidden of [
    '"button"', '"disabled"', '"behaviors"', '"callback"', '"column_set"', '"form"', '"checker"',
    '✓', 'Answered in DSH', 'Answered in Feishu', 'DL-DECISION',
  ]) {
    assert.equal(text.includes(forbidden), false, `${label}: receipt must not contain ${forbidden}`)
  }
  assert.equal(cardButtons(card).length, 0, `${label}: no buttons`)
  assert.equal((card.body?.elements ?? []).some(element => element.tag === 'form'), false, `${label}: no form controls`)
  return elements[0].content
}

/** A human decision card's buttons (Card 2.0: body.elements → column_set → column). */
function decisionCardButtons(card) {
  return (card.body?.elements ?? [])
    .filter(element => element.tag === 'column_set')
    .flatMap(element => (element.columns ?? []).flatMap(column => column.elements ?? []))
    .filter(element => element.tag === 'button')
}

/** The checkers and submit button of a Card 2.0 multi-select question card. */
function formOf(card) {
  const form = (card.body?.elements ?? []).find(element => element.tag === 'form')
  assert.ok(form, 'the multi-select card has a form container')
  const fields = form.elements.filter(element => element.tag === 'checker')
  const submit = form.elements.find(element => element.tag === 'button')
  assert.ok(submit, 'the form has a submit button')
  return { fields, submit }
}

/** A card.action.trigger for one option button of an option-button card. */
function optionClickEvent(button, eventId) {
  return {
    type: CARD_EVENT,
    event_id: eventId,
    operator_id: OWNER,
    chat_id: CHAT,
    message_id: 'om_question_card_sent',
    token: 'question-callback-token',
    action_tag: 'button',
    action_value: JSON.stringify(button.value),
  }
}

/** A card.action.trigger for a form submit, choosing the named checker labels. */
async function appendFormSubmit(card, selectedLabels, eventId) {
  const { fields, submit } = formOf(card)
  const formValue = {}
  for (const field of fields) {
    formValue[field.name] = selectedLabels.includes(field.text.content)
  }
  await appendEvent(CARD_EVENT, {
    type: CARD_EVENT,
    event_id: eventId,
    operator_id: OWNER,
    chat_id: CHAT,
    message_id: 'om_question_card_sent',
    token: 'question-callback-token',
    action_tag: 'button',
    action_name: submit.name,
    form_value: JSON.stringify(formValue),
  })
  return { fields, submit, formValue }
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
async function callAskUserQuestion(questions, handle = controllerHandle) {
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: `call-${Math.random().toString(36).slice(2)}`,
      name: ASK_TOOL,
      arguments: JSON.stringify({ questions }),
    }],
    signal: new AbortController().signal,
    agent: handle.agent,
  })
  const result = batch.results[0].result
  return {
    result,
    isError: result.isError,
    text: result.content.map(block => block.text ?? '').join(''),
  }
}

/**
 * Create the real Domain Lead Agent lazily, after the pre-existing controller
 * tests have run. Agent creation may start an internal model step on the
 * scripted adapter; drain any such step so later DL tests start cleanly.
 */
async function ensureDomainLeadHandle() {
  if (domainLeadHandle === undefined) {
    domainLeadHandle = await ctx.agents.create({
      sessionId: DOMAIN_LEAD_SESSION,
      meta: { cwd: workspace },
      agentOptions: { provider: 'harness-fake', model: 'fake-model' },
    })
    await pause(100)
    while (waitingSteps.length > 0) waitingSteps.shift()?.()
  }
  return domainLeadHandle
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

async function bootQuestionHost(extraPatch) {
  domainLeadHandle = undefined
  controllerHandle = undefined
  adapterDispose = undefined
  gateCount = 0
  waitingSteps.length = 0
  host = await openRealHost({ extraPatch })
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
    "} else if (args.includes('im') && args.includes('messages') && args.includes('patch')) {",
    "  log({ kind: 'patch', args, stdin: stdin() })",
    "  process.stdout.write(JSON.stringify({ ok: true, identity: 'bot', data: {} }))",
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
      await new Promise(resolve => { waitingSteps.push(resolve) })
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
}

before(async () => {
  await bootQuestionHost(ASK_USER_PATCH)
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
  try {
    await domainLeadHandle?.dispose()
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
  assert.equal(card.header.title.content, QUESTION_TEXT, 'the visible title is the question itself, not the old header title')
  assert.equal(card.schema, '2.0', 'a single-select question is a Card 2.0 card')
  assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' })
  assert.equal(card.elements, undefined, 'Card 2.0 elements live in body.elements')
  assert.deepEqual(card.body.elements.map(element => element.tag), [
    'markdown', 'markdown', 'column_set', 'markdown',
  ])
  const initialTexts = card.body.elements.filter(element => element.tag === 'markdown').map(element => element.content)
  assert.equal(initialTexts[0], 'You need to decide about “Release channel”.',
    'the main body names the marker-free human header context; no short detail means no invented second sentence')
  assert.equal(initialTexts[1], '**Stable** — The already shipped channel.\n**Canary** — Early access to the next release.',
    'real option descriptions stay supporting copy')
  assert.equal(initialTexts.some(text => text.includes(QUESTION_TEXT)), false, 'the question is the title, not repeated body text')
  const cardText = JSON.stringify(card)
  assert.ok(cardText.includes(QUESTION_TEXT))
  assert.equal(cardText.includes('superagent-needs-human'), false, 'a question card is not a needs-human card')
  const buttons = cardButtons(card)
  assert.deepEqual(buttons.map(button => button.text.content), ['Stable', 'Canary'])
  const optionRow = card.body.elements.find(element => element.tag === 'column_set')
  assert.equal(optionRow.flex_mode, 'flow', 'the option row flows and wraps at the available width')
  assert.deepEqual(optionRow.columns.map(column => column.width), ['auto', 'auto'])
  assert.equal(optionRow.columns.every(column => column.elements.length === 1), true)
  for (const button of buttons) {
    assert.equal(button.value.kind, 'superagent-controller-question')
    assert.equal(button.value.questionId, QUESTION_ID)
    assert.equal(button.value.label, button.text.content)
    assert.equal(button.width, 'default', 'natural button width so the flow row can wrap; no full-width source layout')
    assert.equal(button.type, 'default', 'no primary or danger button by source')
    assert.equal(button.behaviors?.[0]?.type, 'callback')
    assert.equal('actions' in button, false, 'Card 2.0 buttons are not Card 1.0 action rows')
  }
  for (const raw of optionRow.columns.flatMap(column => column.elements)) {
    assert.equal('value' in raw, false, 'Card 2.0 carries the callback value in behaviors, not the top level')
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
  await releaseStep()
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
      // Unified written decision card (notification-experience/10): real
      // structured options; only options-bearing cards carry option callbacks.
      options: [
        { id: 'widen', label: 'Widen the write scope', role: 'act' },
        { id: 'keep', label: 'Keep the current scope', role: 'decline' },
      ],
      recommendedOptionId: 'widen',
    },
  }
  const published = await sender.publish(event)
  assert.equal(published.results[0].outcome, 'sent')

  const sends = await cardSends()
  const needsSend = sends.find(send => send.stdin.includes('Choose the write scope'))
  assert.ok(needsSend, 'the needs-human decision card was sent')
  const card = JSON.parse(needsSend.stdin)
  assert.equal(card.schema, '2.0', 'a human decision card is Card 2.0')
  assert.equal(card.header.title.content, 'Choose the write scope')
  const act = decisionCardButtons(card)
    .find(button => button.behaviors?.[0]?.value?.choice === 'act')
  assert.ok(act, 'the needs-human card has its real act option button')
  assert.equal(act.text.content, 'Widen the write scope (Recommended)',
    'the recommended real option carries the unified recommended suffix')
  assert.deepEqual(decisionCardButtons(card).map(button => button.text.content),
    ['Widen the write scope (Recommended)', 'Keep the current scope'])
  assert.equal(decisionCardButtons(card).every(button => button.width === 'default'), true)

  const before = await ctx.sessionQuery.readSession(CONTROLLER_SESSION)
  const choiceActionId = act.behaviors[0].value.actionId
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
  await releaseStep()
  await controllerHandle.agent.whenIdle()
})

test('a multi-select ask_user_question is answered by one Feishu form submit with several labels', async () => {
  await startFeishuTurn('om_question_trigger_multi_1', 'Please ask me which release channels I want')
  const id = 'release-channels'
  const text = 'Which release channels should I enable?'
  const before = (await cardSends()).length
  const asked = callAskUserQuestion([{
    id,
    question: text,
    header: 'Channels',
    multi_select: true,
    options: [
      { label: 'Stable', description: 'The already shipped channel.' },
      { label: 'Canary', description: 'Early access to the next release.' },
      { label: 'Nightly', description: 'The newest build.' },
    ],
  }])
  await waitFor(async () => (await cardSends()).length === before + 1, 'the multi-select question card send')
  const send = (await cardSends()).at(-1)
  assert.ok(send)
  assert.ok(send.stdin.includes(text))
  const card = JSON.parse(send.stdin)
  assert.equal(card.schema, '2.0', 'a multi-select question is a Card 2.0 form')
  const { fields, submit } = formOf(card)
  assert.deepEqual(fields.map(field => field.text.content), ['Stable', 'Canary', 'Nightly'])
  assert.equal(submit.text.content, 'Submit')
  assert.ok(submit.name.startsWith('sa_cq_submit_'), 'the submit name carries the opaque action id')
  assert.equal(JSON.stringify(card).includes('superagent-needs-human'), false)
  assert.equal(JSON.stringify(card).includes('superagent-controller-question'), false,
    'a form submit does not rely on an action_value kind')

  let settled = false
  void asked.then(() => { settled = true })
  await pause(200)
  assert.equal(settled, false, 'a multi-select question is not answered before the user submits')

  await appendFormSubmit(card, ['Canary', 'Nightly'], 'evt-question-multiselect-submit-1')
  const result = await asked
  assert.equal(result.isError, false, `ask_user_question failed: ${result.text}`)
  assert.deepEqual(JSON.parse(result.text), {
    answers: [{ id, selected: ['Canary', 'Nightly'] }],
  }, 'the DSH tool receives the multiple submitted labels in option order')

  // A redelivered submit callback answers nothing a second time.
  await appendFormSubmit(card, ['Stable'], 'evt-question-multiselect-submit-1')
  await pause(300)
  assert.equal((await cardSends()).length, before + 1, 'a duplicate submit sends no second question card')

  await finishFeishuTurn()
})

test('a multi-question ask_user_question sends one card per question and returns the whole ordered answer batch', async () => {
  await startFeishuTurn('om_question_trigger_multi_2', 'Please ask me three questions in order')
  const before = (await cardSends()).length
  const asked = callAskUserQuestion([
    {
      id: 'first-question',
      question: 'First question?',
      header: 'First',
      options: [{ label: 'Alpha' }, { label: 'Beta' }],
    },
    {
      id: 'second-question',
      question: 'Second question?',
      header: 'Second',
      multi_select: true,
      options: [{ label: 'Red' }, { label: 'Blue' }, { label: 'Green' }],
    },
    {
      id: 'third-question',
      question: 'Third question?',
      header: 'Third',
      options: [{ label: 'One' }, { label: 'Two' }],
    },
  ])

  await waitFor(async () => (await cardSends()).length === before + 1, 'the first question card')
  const firstSend = (await cardSends()).at(-1)
  assert.ok(firstSend.stdin.includes('First question?'))
  assert.ok(firstSend.stdin.includes('Question 1 of 3'))
  assert.equal(firstSend.stdin.includes('Second question?'), false, 'only one question is on the first card')
  const firstCard = JSON.parse(firstSend.stdin)
  const firstButtons = cardButtons(firstCard)
  assert.deepEqual(firstButtons.map(button => button.value.label), ['Alpha', 'Beta'])

  let settled = false
  void asked.then(() => { settled = true })
  await pause(150)
  assert.equal((await cardSends()).length, before + 1, 'the second question waits for the first answer')
  assert.equal(settled, false)

  await appendEvent(CARD_EVENT, optionClickEvent(firstButtons[1], 'evt-question-multi-1'))
  await waitFor(async () => (await cardSends()).length === before + 2, 'the second question card')
  const secondSend = (await cardSends()).at(-1)
  assert.ok(secondSend.stdin.includes('Second question?'))
  assert.ok(secondSend.stdin.includes('Question 2 of 3'))
  const secondCard = JSON.parse(secondSend.stdin)
  assert.equal(secondCard.schema, '2.0')
  assert.deepEqual(formOf(secondCard).fields.map(field => field.text.content), ['Red', 'Blue', 'Green'])
  await pause(150)
  assert.equal((await cardSends()).length, before + 2, 'the third question waits for the second answer')
  assert.equal(settled, false, 'a multi-question request returns nothing before all questions are answered')

  await appendFormSubmit(secondCard, ['Blue', 'Green'], 'evt-question-multi-2')
  await waitFor(async () => (await cardSends()).length === before + 3, 'the third question card')
  const thirdSend = (await cardSends()).at(-1)
  assert.ok(thirdSend.stdin.includes('Third question?'))
  assert.ok(thirdSend.stdin.includes('Question 3 of 3'))
  const thirdCard = JSON.parse(thirdSend.stdin)
  const thirdButtons = cardButtons(thirdCard)

  await appendEvent(CARD_EVENT, optionClickEvent(thirdButtons[0], 'evt-question-multi-3'))
  const result = await asked
  assert.equal(result.isError, false, `ask_user_question failed: ${result.text}`)
  assert.deepEqual(JSON.parse(result.text), {
    answers: [
      { id: 'first-question', selected: ['Beta'] },
      { id: 'second-question', selected: ['Blue', 'Green'] },
      { id: 'third-question', selected: ['One'] },
    ],
  }, 'the DSH tool receives the complete answer batch in question order')

  await finishFeishuTurn()
})

test('a waiting ask_user_question takes a bound p2p text as its custom answer, not an ordinary human message', async () => {
  await startFeishuTurn('om_question_trigger_custom_1', 'Please ask me for a free-form answer')
  const id = 'custom-answer'
  const text = 'Which database should I use?'
  const before = (await cardSends()).length
  const asked = callAskUserQuestion([{
    id,
    question: text,
    header: 'Database',
    options: [
      { label: 'Postgres', description: 'A managed Postgres cluster.' },
      { label: 'SQLite', description: 'A local file.' },
    ],
  }])
  await waitFor(async () => (await cardSends()).length === before + 1, 'the custom-answer question card')
  const send = (await cardSends()).at(-1)
  assert.ok(send.stdin.includes(text))
  const card = JSON.parse(send.stdin)
  assert.equal(card.schema, '2.0')
  assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' })
  assert.deepEqual(cardButtons(card).map(button => button.value.label), ['Postgres', 'SQLite'])
  let settled = false
  void asked.then(() => { settled = true })
  await pause(150)
  assert.equal(settled, false, 'the question is not answered before the human replies')

  const messagesBefore = await controllerHumanMessageTexts()
  const customText = 'Use the managed Postgres cluster in the staging account'
  await appendEvent(INBOUND_EVENT, inboundTextEvent('om_question_custom_answer_1', customText))

  const result = await asked
  assert.equal(result.isError, false, `ask_user_question failed: ${result.text}`)
  assert.deepEqual(JSON.parse(result.text), {
    answers: [{ id, selected: [], custom: customText }],
  }, 'the DSH ask_user_question tool received the Feishu text as the custom answer')

  // The channel owns the message: it is settled as handled and never queued as
  // an ordinary human message into the controller session.
  const ledgerPath = join(dataDir, 'controller-feishu-inbound.json')
  await waitFor(async () => {
    try {
      const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'))
      return ledger.messages?.om_question_custom_answer_1?.state === 'handled'
    } catch {
      return false
    }
  }, 'the custom-answer message to settle as handled')
  const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'))
  assert.equal(ledger.messages.om_question_custom_answer_1.state, 'handled')
  assert.equal(ledger.messages.om_question_custom_answer_1.requestId, undefined,
    'a handled custom answer gets no ordinary prompt request')

  await pause(150)
  assert.deepEqual(await controllerHumanMessageTexts(), messagesBefore,
    'the custom answer is not injected as an ordinary human message')

  await finishFeishuTurn()
})

test('plan-review and approval intents use the unified question title and neutral responsive option row while returning the chosen raw label', async () => {
  await startFeishuTurn('om_question_trigger_intent_1', 'Please ask me about the plan')

  const planBefore = (await cardSends()).length
  const planAsked = ctx.userQuestions.ask({
    questions: [{
      id: 'plan-host-review',
      question: 'Do you approve this plan?',
      header: 'Plan review',
      detail: '# The plan\n- one step',
      options: [{ label: 'Approve plan' }, { label: 'Request changes' }],
      intent: { kind: 'plan-review', approve: 'Approve plan' },
    }],
    agent: controllerHandle.agent,
    signal: new AbortController().signal,
  })
  await waitFor(async () => (await cardSends()).length === planBefore + 1, 'the plan-review question card')
  const planSend = (await cardSends()).at(-1)
  assert.ok(planSend.stdin.includes('Do you approve this plan?'))
  assert.ok(planSend.stdin.includes('# The plan'))
  const planCard = JSON.parse(planSend.stdin)
  assert.equal(planCard.header.title.content, 'Do you approve this plan?', 'the title is the question, not an intent placeholder')
  const planBodyTexts = planCard.body.elements.filter(element => element.tag === 'markdown').map(element => element.content)
  assert.equal(planBodyTexts.some(text => text.includes('# The plan')), false, 'the full plan is not poured into the main body')
  const planDetails = planCard.body.elements.find(element => element.tag === 'collapsible_panel')
  assert.equal(planDetails?.expanded, false, 'the complete plan stays in collapsed secondary details')
  assert.equal(planDetails.header.title.content, 'Details')
  assert.deepEqual(planDetails.elements, [{ tag: 'markdown', content: '# The plan\n- one step' }])
  const planButtons = cardButtons(planCard)
  assert.deepEqual(planButtons.map(button => button.value.label), ['Approve plan', 'Request changes'])
  assert.match(planButtons[0].text.content, /Approve/u)
  assert.match(planButtons[1].text.content, /Reject/u)
  assert.equal(planButtons.every(button => button.type === 'default' && button.width === 'default'), true,
    'intent options share the neutral responsive layout instead of primary/danger or full-width buttons')
  const planRow = planCard.body.elements.find(element => element.tag === 'column_set')
  assert.equal(planRow.flex_mode, 'flow')
  assert.deepEqual(planRow.columns.map(column => column.width), ['auto', 'auto'])

  await appendEvent(CARD_EVENT, optionClickEvent(planButtons[0], 'evt-question-intent-plan-1'))
  assert.deepEqual(await planAsked, {
    answers: [{ id: 'plan-host-review', selected: ['Approve plan'] }],
  })

  const approvalBefore = (await cardSends()).length
  const approvalAsked = ctx.userQuestions.ask({
    questions: [{
      id: 'approval-host-request',
      question: 'Allow this access?',
      header: 'Approval',
      detail: 'Read /tmp/host-approval.txt.',
      options: [{ label: 'Allow once' }, { label: 'Deny once' }],
      intent: { kind: 'approval', approve: 'Allow once', reject: 'Deny once' },
    }],
    agent: controllerHandle.agent,
    signal: new AbortController().signal,
  })
  await waitFor(async () => (await cardSends()).length === approvalBefore + 1, 'the approval question card')
  const approvalSend = (await cardSends()).at(-1)
  assert.ok(approvalSend.stdin.includes('Allow this access?'))
  const approvalCard = JSON.parse(approvalSend.stdin)
  assert.equal(approvalCard.header.title.content, 'Allow this access?')
  const approvalBodyTexts = approvalCard.body.elements.filter(element => element.tag === 'markdown').map(element => element.content)
  assert.equal(approvalBodyTexts[0], 'You need to decide about “Approval”. Read /tmp/host-approval.txt.',
    'the human header names the context and the question detail is the reason')
  const approvalButtons = cardButtons(approvalCard)
  assert.deepEqual(approvalButtons.map(button => button.value.label), ['Allow once', 'Deny once'])
  assert.match(approvalButtons[0].text.content, /Approve/u)
  assert.match(approvalButtons[1].text.content, /Reject/u)
  assert.equal(approvalButtons.every(button => button.type === 'default' && button.width === 'default'), true)
  const approvalRow = approvalCard.body.elements.find(element => element.tag === 'column_set')
  assert.equal(approvalRow.flex_mode, 'flow')
  assert.deepEqual(approvalRow.columns.map(column => column.width), ['auto', 'auto'])

  await appendEvent(CARD_EVENT, optionClickEvent(approvalButtons[1], 'evt-question-intent-approval-1'))
  assert.deepEqual(await approvalAsked, {
    answers: [{ id: 'approval-host-request', selected: ['Deny once'] }],
  })

  await finishFeishuTurn()
})

/* -------------------------------------------------------------------------- */
/* dl-human-questions/02: Domain Lead explicit decision dual-channel           */
/* -------------------------------------------------------------------------- */

test('real Host: a marked DL decision is shown to DSH and Feishu; a DSH-first answer patches the Feishu card to a button-less receipt', async () => {
  const id = 'dl-decision-dsh-first'
  const text = 'Finalise the DL DSH-first requirement?'
  const created = []
  let releaseDsh
  const dshResult = new Promise((resolve) => { releaseDsh = resolve })
  const seen = []
  // Registered after the plugin: this is the ordinary DSH answerer that must
  // still receive the native question while Feishu also shows the card.
  const off = ctx.on('user-questions/request', async (request) => {
    created.push(request)
    return dshResult
  })
  try {
    const sendsBefore = (await dlDecisionCardSends(text)).length
    const patchesBefore = (await cardPatches()).length
    const asked = callAskUserQuestion([{
      id,
      question: text,
      header: '[DL-DECISION] Finalise the plan?',
      options: [{ label: 'Finalise' }, { label: 'Revise' }],
    }], await ensureDomainLeadHandle())

    await waitFor(async () => (await dlDecisionCardSends(text)).length === sendsBefore + 1, 'the DL Feishu decision card')
    const send = (await dlDecisionCardSends(text)).at(-1)
    assert.ok(send)
    const card = JSON.parse(send.stdin)
    assert.equal(card.schema, '2.0')
    assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' })
    assert.equal(card.header.title.content, text,
      'the visible title is the question itself, with no [DL-DECISION] marker or placeholder title')
    const initialTexts = card.body.elements.filter(element => element.tag === 'markdown').map(element => element.content)
    assert.equal(initialTexts[0], '**From: Domain Lead (DL)**')
    assert.equal(initialTexts[1], 'You need to decide about “Finalise the plan?”.',
      'the marker-free human header names the requirement; there is no short detail for a second sentence')
    assert.equal(JSON.stringify(card).includes('DL-DECISION'), false,
      'the internal routing marker appears nowhere on the card while routing still recognized the raw header')
    assert.equal(JSON.stringify(card).includes('The controller is waiting'), false)
    assert.equal(JSON.stringify(card).includes('总控在等你回答'), false)
    const buttons = cardButtons(card)
    assert.deepEqual(buttons.map(button => button.value.label), ['Finalise', 'Revise'])
    assert.equal(buttons.every(button => button.type === 'default' && button.width === 'default'), true,
      'the unified responsive option row: neutral natural-width buttons')
    const optionRow = card.body.elements.find(element => element.tag === 'column_set')
    assert.equal(optionRow.flex_mode, 'flow')
    assert.deepEqual(optionRow.columns.map(column => column.width), ['auto', 'auto'])
    assert.equal(buttons[0].value.actionId, buttons[1].value.actionId)
    assert.match(buttons[0].value.actionId, /^cq_[0-9a-f]{32}$/u)

    await waitFor(() => created.length === 1, 'the ordinary DSH answerer to receive the marked DL question')
    const request = created[0]
    assert.equal(request.agent.session.id, DOMAIN_LEAD_SESSION)
    assert.ok(request.signal instanceof AbortSignal)
    const observedSignal = request.signal
    assert.equal(observedSignal.aborted, false, 'the DSH native question stays live while Feishu also waits')
    assert.equal((await cardPatches()).length, patchesBefore, 'no patch is sent while the same request is pending')

    releaseDsh({ answers: [{ id, selected: ['Revise'] }] })
    const result = await asked
    assert.equal(result.isError, false, `ask_user_question failed: ${result.text}`)
    assert.deepEqual(JSON.parse(result.text), {
      answers: [{ id, selected: ['Revise'] }],
    }, 'DL receives the DSH answer')

    await waitFor(async () => (await cardPatches()).length === patchesBefore + 1, 'the Feishu card patch after the DSH answer')
    const patch = (await cardPatches()).at(-1)
    assert.ok(patch.args.includes('im') && patch.args.includes('messages') && patch.args.includes('patch'))
    assert.equal(hostFlagValue(patch.args, '--as'), 'bot')
    assert.equal(hostFlagValue(patch.args, '--message-id'), 'om_question_card_sent')
    assert.equal(hostFlagValue(patch.args, '--data'), '-')
    assert.equal(hostFlagValue(patch.args, '--profile'), PROFILE)
    const patched = patchedCard(patch)
    assert.equal(buttonlessReceiptLine(patched, 'DSH-first DL receipt'), '**Answered:** Revise',
      'the receipt shows the actual DSH answer and keeps no buttons or check marks')
    assert.equal(patched.header.title.content, text, 'the receipt header still shows the question without the marker')
    assert.equal(JSON.stringify(patched).includes('The controller'), false)

    // A late / replayed click after DSH settled never wins or sends another patch.
    const patchesAfter = (await cardPatches()).length
    const sendsAfter = (await dlDecisionCardSends(text)).length
    await appendEvent(CARD_EVENT, optionClickEvent(buttons[0], 'evt-dl-host-dsh-first-late'))
    await pause(300)
    assert.equal((await cardPatches()).length, patchesAfter, 'no second patch for a late click')
    assert.equal((await dlDecisionCardSends(text)).length, sendsAfter, 'no second card for a late click')
  } finally {
    off()
  }
})

test('real Host: a Feishu-first DL answer ends the wait, cancels the DSH waterfall and patches the card to a button-less receipt', async () => {
  const id = 'dl-decision-feishu-first'
  const text = 'Finalise the DL Feishu-first requirement?'
  const created = []
  let resolveDsh
  const lateDsh = new Promise((resolve) => { resolveDsh = resolve })
  const off = ctx.on('user-questions/request', async (request) => {
    created.push(request)
    return lateDsh
  })
  try {
    const sendsBefore = (await dlDecisionCardSends(text)).length
    const patchesBefore = (await cardPatches()).length
    const asked = callAskUserQuestion([{
      id,
      question: text,
      header: '[DL-DECISION] Finalise the plan?',
      options: [{ label: 'Finalise' }, { label: 'Revise' }],
    }], await ensureDomainLeadHandle())

    await waitFor(async () => (await dlDecisionCardSends(text)).length === sendsBefore + 1, 'the DL Feishu-first card')
    const send = (await dlDecisionCardSends(text)).at(-1)
    const card = JSON.parse(send.stdin)
    const buttons = cardButtons(card)
    await waitFor(() => created.length === 1, 'the ordinary DSH answerer to receive the native question')
    const observedSignal = created[0].signal
    assert.ok(observedSignal instanceof AbortSignal)
    assert.equal(observedSignal.aborted, false)

    await appendEvent(CARD_EVENT, optionClickEvent(buttons[1], 'evt-dl-host-feishu-first'))
    const result = await asked
    assert.equal(result.isError, false, `ask_user_question failed: ${result.text}`)
    assert.deepEqual(JSON.parse(result.text), {
      answers: [{ id, selected: ['Revise'] }],
    }, 'DL receives the Feishu answer immediately')
    await waitFor(() => observedSignal.aborted === true, 'the DSH remote question signal to be cancelled after Feishu answered')

    await waitFor(async () => (await cardPatches()).length === patchesBefore + 1, 'the Feishu card patch after the Feishu answer')
    const patch = (await cardPatches()).at(-1)
    assert.equal(hostFlagValue(patch.args, '--message-id'), 'om_question_card_sent')
    const patched = patchedCard(patch)
    assert.equal(buttonlessReceiptLine(patched, 'Feishu-first DL receipt'), '**Answered:** Revise',
      'the receipt shows the actual Feishu answer and keeps no buttons or check marks')
    assert.equal(patched.header.title.content, text, 'the receipt header still shows the question without the marker')

    // Duplicate and replayed callbacks, then a late losing DSH answer: only
    // the first settlement is effective and only one patch is sent.
    const patchesAfter = (await cardPatches()).length
    const sendsAfter = (await dlDecisionCardSends(text)).length
    await appendEvent(CARD_EVENT, optionClickEvent(buttons[0], 'evt-dl-host-feishu-first'))
    await appendEvent(CARD_EVENT, optionClickEvent(buttons[0], 'evt-dl-host-feishu-first-dup'))
    await pause(300)
    assert.equal((await cardPatches()).length, patchesAfter, 'duplicate callbacks send no second patch')
    assert.equal((await dlDecisionCardSends(text)).length, sendsAfter, 'duplicate callbacks send no second card')
    resolveDsh({ answers: [{ id, selected: ['Finalise'] }] })
    await pause(200)
    assert.equal((await cardPatches()).length, patchesAfter, 'the late DSH answer does not patch the card again')
    const settledAgain = patchedCard((await cardPatches()).at(-1))
    assert.equal(buttonlessReceiptLine(settledAgain, 'unchanged Feishu-first receipt'), '**Answered:** Revise',
      'the first, Feishu answer remains the recorded one')
  } finally {
    off()
  }
})

test('real Host: an unmarked DL clarification stays DSH-only and never sends a Feishu card', async () => {
  const id = 'dl-clarification'
  const text = 'Which clarification tone should the DL use?'
  const observed = []
  const off = ctx.on('user-questions/request', async (request) => {
    observed.push(request)
    return { answers: [{ id, selected: ['Plain'] }] }
  })
  try {
    const sendsBefore = (await cardSends()).length
    const patchesBefore = (await cardPatches()).length
    const result = await callAskUserQuestion([{
      id,
      question: text,
      header: 'Clarification',
      options: [{ label: 'Plain' }, { label: 'Detailed' }],
    }], await ensureDomainLeadHandle())
    assert.equal(result.isError, false, `ask_user_question failed: ${result.text}`)
    assert.deepEqual(JSON.parse(result.text), { answers: [{ id, selected: ['Plain'] }] })
    assert.equal(observed.length, 1, 'the ordinary DSH answerer handled the unmarked DL question')
    assert.equal((await cardSends()).length, sendsBefore, 'no Feishu card was sent for an ordinary DL question')
    assert.equal((await cardPatches()).length, patchesBefore, 'no card update was sent for an ordinary DL question')
  } finally {
    off()
  }
})

test('real Host: a Feishu form submit answers a multi-select DL decision and patches it to a button-less receipt listing every choice', async () => {
  const id = 'dl-multi-decision'
  const text = 'Which DL tickets should be finalised?'
  let releaseDsh
  const dshResult = new Promise((resolve) => { releaseDsh = resolve })
  const observed = []
  const off = ctx.on('user-questions/request', async (request) => {
    observed.push(request)
    return dshResult
  })
  try {
    const sendsBefore = (await dlDecisionCardSends(text)).length
    const patchesBefore = (await cardPatches()).length
    const asked = callAskUserQuestion([{
      id,
      question: text,
      header: '[DL-DECISION] Select tickets',
      multi_select: true,
      options: [{ label: 'T1' }, { label: 'T2' }, { label: 'T3' }],
    }], await ensureDomainLeadHandle())
    await waitFor(async () => (await dlDecisionCardSends(text)).length === sendsBefore + 1, 'the DL multi-select card')
    const send = (await dlDecisionCardSends(text)).at(-1)
    const card = JSON.parse(send.stdin)
    assert.equal(card.schema, '2.0')
    assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' })
    assert.equal(card.header.title.content, text, 'the real-time DL question is the title, not the marked header')
    const multiTexts = card.body.elements.filter(element => element.tag === 'markdown').map(element => element.content)
    assert.equal(multiTexts[0], '**From: Domain Lead (DL)**')
    assert.equal(multiTexts[1], 'You need to decide about “Select tickets”.')
    assert.equal(JSON.stringify(card).includes('DL-DECISION'), false)
    const { fields, submit } = formOf(card)
    assert.deepEqual(fields.map(field => field.text.content), ['T1', 'T2', 'T3'])
    assert.match(submit.name, /^sa_cq_submit_cq_[0-9a-f]{32}$/u)
    await waitFor(() => observed.length === 1, 'the ordinary DSH answerer for the DL multi-select question')

    await appendEvent(CARD_EVENT, {
      type: CARD_EVENT,
      event_id: 'evt-dl-host-form-1',
      operator_id: OWNER,
      chat_id: CHAT,
      message_id: 'om_question_card_sent',
      action_tag: 'button',
      action_name: submit.name,
      form_value: JSON.stringify({ qopt_0: true, qopt_2: true }),
    })
    const result = await asked
    assert.equal(result.isError, false, `ask_user_question failed: ${result.text}`)
    assert.deepEqual(JSON.parse(result.text), { answers: [{ id, selected: ['T1', 'T3'] }] })
    await waitFor(async () => (await cardPatches()).length === patchesBefore + 1, 'the patched multi-select card')
    const patched = patchedCard((await cardPatches()).at(-1))
    assert.equal(buttonlessReceiptLine(patched, 'multi-select DL receipt'), '**Answered:** T1, T3',
      'every chosen label is shown and the disabled form / checkers / submit are gone')
    assert.equal(JSON.stringify(patched).includes('T2'), false, 'an unselected option is not shown as an answer')
    assert.equal(patched.header.title.content, text)

    // Duplicate submit replay changes nothing, and late DSH resolution loses.
    const patchesAfter = (await cardPatches()).length
    await appendEvent(CARD_EVENT, {
      type: CARD_EVENT,
      event_id: 'evt-dl-host-form-1',
      operator_id: OWNER,
      chat_id: CHAT,
      message_id: 'om_question_card_sent',
      action_tag: 'button',
      action_name: submit.name,
      form_value: JSON.stringify({ qopt_1: true }),
    })
    await pause(300)
    assert.equal((await cardPatches()).length, patchesAfter)
    releaseDsh({ answers: [{ id, selected: ['T2'] }] })
    await pause(200)
    assert.equal((await cardPatches()).length, patchesAfter)
    assert.equal(buttonlessReceiptLine(patchedCard((await cardPatches()).at(-1)), 'unchanged multi-select receipt'),
      '**Answered:** T1, T3', 'duplicate submits and the late DSH answer never rewrite the receipt')
  } finally {
    off()
  }
})

test('real Host: bound p2p text answers an optionless DL decision as custom, then is owned and never injected as a human message', async () => {
  const id = 'dl-custom-decision'
  const text = 'Why should the DL keep this scope?'
  const customText = 'Keep the public API stable for the first release.'
  let releaseDsh
  const dshResult = new Promise((resolve) => { releaseDsh = resolve })
  const observed = []
  const off = ctx.on('user-questions/request', async (request) => {
    observed.push(request)
    return dshResult
  })
  try {
    const sendsBefore = (await dlDecisionCardSends(text)).length
    const patchesBefore = (await cardPatches()).length
    const messagesBefore = await controllerHumanMessageTexts()
    const asked = callAskUserQuestion([{
      id,
      question: text,
      header: '[DL-DECISION] Explain the scope',
      options: [],
    }], await ensureDomainLeadHandle())
    await waitFor(async () => (await dlDecisionCardSends(text)).length === sendsBefore + 1, 'the optionless DL card')
    const send = (await dlDecisionCardSends(text)).at(-1)
    const card = JSON.parse(send.stdin)
    assert.equal(card.schema, '2.0')
    assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' })
    assert.equal(cardButtons(card).length, 0, 'an optionless decision has no answer buttons')
    assert.equal(JSON.stringify(card).includes('From: Domain Lead (DL)'), true)
    assert.equal(card.header.title.content, text)
    const customTexts = card.body.elements.filter(element => element.tag === 'markdown').map(element => element.content)
    assert.equal(customTexts[1], 'You need to decide about “Explain the scope”.')
    assert.equal(JSON.stringify(card).includes('DL-DECISION'), false)
    await waitFor(() => observed.length === 1, 'the ordinary DSH answerer for the optionless DL question')
    const observedSignal = observed[0].signal
    assert.ok(observedSignal instanceof AbortSignal)

    await appendEvent(INBOUND_EVENT, inboundTextEvent('om_dl_custom_answer_1', customText))
    const result = await asked
    assert.equal(result.isError, false, `ask_user_question failed: ${result.text}`)
    assert.deepEqual(JSON.parse(result.text), {
      answers: [{ id, selected: [], custom: customText }],
    }, 'the DL tool receives the Feishu custom text')
    await waitFor(() => observedSignal.aborted === true, 'the DSH native question to be cancelled after the Feishu text answer')
    await waitFor(async () => (await cardPatches()).length === patchesBefore + 1, 'the patched custom-answer card')
    const patched = patchedCard((await cardPatches()).at(-1))
    assert.equal(buttonlessReceiptLine(patched, 'custom-answer DL receipt'), `**Answered:** ${customText}`,
      'the receipt shows the actual free-text answer with no buttons or channel note')
    assert.equal(patched.header.title.content, text)

    const ledgerPath = join(dataDir, 'controller-feishu-inbound.json')
    await waitFor(async () => {
      try {
        const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'))
        return ledger.messages?.om_dl_custom_answer_1?.state === 'handled'
      } catch {
        return false
      }
    }, 'the custom-answer message to settle as handled')
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'))
    assert.equal(ledger.messages.om_dl_custom_answer_1.state, 'handled')
    assert.equal(ledger.messages.om_dl_custom_answer_1.requestId, undefined,
      'a handled DL custom answer gets no ordinary prompt request')
    await pause(150)
    assert.deepEqual(await controllerHumanMessageTexts(), messagesBefore,
      'the DL custom answer is not injected as an ordinary human message')
    releaseDsh({ answers: [{ id, selected: ['Too late'] }] })
    await pause(200)
    assert.equal((await cardPatches()).length, patchesBefore + 1, 'the late DSH answer does not patch again')
  } finally {
    off()
  }
})

/* -------------------------------------------------------------------------- */
/* dl-human-questions/05: registration order with the bundled forwarder        */
/* -------------------------------------------------------------------------- */

test('real Host with bundled api-remotes forwarder: the prepended DL bridge runs ahead of the forwarder; Feishu-first answers the tool and cancels the native wait; DSH-first still patches by message_id; unmarked stays DSH-only; cancel/timeout settle both sides', async () => {
  // This regression needs the shipped registration order, so finish the base
  // Host used above and boot one whose startup patch already contains the real
  // `@deepseek-ai/dsh-api-remotes` forwarder before the workbench plugin is
  // mounted. With an appended (non-prepended) bridge, the forwarder would be
  // outermost and would hold every `user-questions/request` without the bridge
  // ever seeing it: the Feishu sends asserted below would all be zero.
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
  try {
    await domainLeadHandle?.dispose()
  } catch {
    // The Host may already be closed.
  }
  await host.close()
  await bootQuestionHost(ASK_USER_WITH_FORWARDER_PATCH)

  const gateway = ctx.get('typertGateway')
  assert.ok(gateway, 'the real Host provides the typertGateway service')
  const pendingRemoteEvents = () => [...gateway.pendingRemoteEvents.values()]
    .map(({ frame }) => ({ event: frame.event, agentId: frame.agentId }))

  // 1. Real registration order: the bridge is the prepended outermost
  // listener, the bundled api-remotes forwarder registered at startup is next.
  const hooks = ctx.events._hooks['user-questions/request'] || []
  assert.deepEqual(hooks.map(hook => ({
    fiber: hook.ctx?.fiber?.name,
    prepend: hook.prepend ?? null,
  })), [
    { fiber: 'superagent-workbench', prepend: true },
    { fiber: 'Include', prepend: null },
  ], 'the prepended workbench bridge precedes the bundled forwarder registered before the plugin')
  // Only the user-questions listener was prepended: approval/request keeps the
  // real api-remotes order observed before this change.
  const approvalHooks = ctx.events._hooks['approval/request'] || []
  assert.deepEqual(approvalHooks.map(hook => ({
    fiber: hook.ctx?.fiber?.name,
    prepend: hook.prepend ?? null,
  })), [
    { fiber: 'Include', prepend: null },
    { fiber: 'superagent-workbench', prepend: null },
  ], 'approval/request order is unchanged and was not prepended')
  assert.deepEqual(pendingRemoteEvents(), [], 'no native question is pending before the test asks')

  // 2. Feishu-first on a marked DL decision with the real forwarder present.
  {
    const id = 'dl-forwarder-feishu-first'
    const text = 'Finalise the DL forwarder-order requirement?'
    const sendsBefore = (await dlDecisionCardSends(text)).length
    const patchesBefore = (await cardPatches()).length
    const asked = callAskUserQuestion([{
      id,
      question: text,
      header: '[DL-DECISION] Finalise the plan?',
      options: [{ label: 'Finalise' }, { label: 'Revise' }],
    }], await ensureDomainLeadHandle())

    await waitFor(async () => (await dlDecisionCardSends(text)).length === sendsBefore + 1,
      'the marked DL Feishu card while the bundled forwarder is present')
    const card = JSON.parse((await dlDecisionCardSends(text)).at(-1).stdin)
    const buttons = cardButtons(card)
    assert.deepEqual(buttons.map(button => button.value.label), ['Finalise', 'Revise'])

    // The same request is simultaneously held by the real Gateway as one
    // pending native Remote event forwarded from the bundled forwarder.
    await waitFor(() => pendingRemoteEvents().length === 1, 'the real Gateway pending native Remote event')
    assert.deepEqual(pendingRemoteEvents(), [{ event: 'user-questions/request', agentId: DOMAIN_LEAD_SESSION }],
      'the marked DL question is forwarded to native DSH while Feishu also shows it')

    await appendEvent(CARD_EVENT, optionClickEvent(buttons[1], 'evt-dl-host-forwarder-feishu-first'))
    const result = await asked
    assert.equal(result.isError, false, `ask_user_question failed: ${result.text}`)
    assert.deepEqual(JSON.parse(result.text), { answers: [{ id, selected: ['Revise'] }] },
      'the DL ask_user_question tool returns the Feishu-selected answer through the real forwarder chain')
    await waitFor(() => pendingRemoteEvents().length === 0,
      'the Gateway native Remote event to be cancelled after the Feishu-first answer')

    await waitFor(async () => (await cardPatches()).length === patchesBefore + 1, 'the Feishu card patch after the Feishu-first answer')
    const patch = (await cardPatches()).at(-1)
    assert.equal(hostFlagValue(patch.args, '--message-id'), 'om_question_card_sent')
    const receipt = patchedCard(patch)
    assert.equal(buttonlessReceiptLine(receipt, 'forwarder Feishu-first receipt'), '**Answered:** Revise')
    assert.equal(receipt.header.title.content, text)

    // Duplicate / late Feishu callbacks, and no native answerer remains: the
    // Gateway already cancelled and dropped the forwarded pending event.
    const patchesAfter = (await cardPatches()).length
    const sendsAfter = (await dlDecisionCardSends(text)).length
    await appendEvent(CARD_EVENT, optionClickEvent(buttons[0], 'evt-dl-host-forwarder-feishu-first'))
    await appendEvent(CARD_EVENT, optionClickEvent(buttons[0], 'evt-dl-host-forwarder-feishu-first-dup'))
    await pause(300)
    assert.equal((await cardPatches()).length, patchesAfter, 'duplicate callbacks send no second patch')
    assert.equal((await dlDecisionCardSends(text)).length, sendsAfter, 'duplicate callbacks send no second card')
    assert.deepEqual(pendingRemoteEvents(), [], 'no native pending question remains answerable after Feishu-first settlement')
    assert.deepEqual(JSON.parse(result.text), { answers: [{ id, selected: ['Revise'] }] },
      'the first, Feishu answer remains the recorded tool result')
  }

  // 3. DSH-first with the real forwarder: a real Gateway result settlement
  // reaches the DL tool and the Feishu card is patched to a button-less
  // receipt by message_id.
  {
    const id = 'dl-forwarder-dsh-first'
    const text = 'Finalise the DL forwarder DSH-first requirement?'
    const sendsBefore = (await dlDecisionCardSends(text)).length
    const patchesBefore = (await cardPatches()).length
    const asked = callAskUserQuestion([{
      id,
      question: text,
      header: '[DL-DECISION] Finalise the plan?',
      options: [{ label: 'Finalise' }, { label: 'Revise' }],
    }], await ensureDomainLeadHandle())

    await waitFor(async () => (await dlDecisionCardSends(text)).length === sendsBefore + 1,
      'the marked DL Feishu card for the DSH-first case')
    const card = JSON.parse((await dlDecisionCardSends(text)).at(-1).stdin)
    const buttons = cardButtons(card)
    await waitFor(() => pendingRemoteEvents().length === 1, 'the forwarded native question for the DSH-first case')
    const pending = pendingRemoteEvents().length === 1 ? [...gateway.pendingRemoteEvents.values()][0] : undefined
    assert.ok(pending, 'the real Gateway holds the forwarded question')
    // Settle the forwarded Remote event with the answer a real DSH client
    // would return (Gateway settlement of the native waterfall).
    gateway.settleRemoteEvent(pending, { kind: 'result', value: { answers: [{ id, selected: ['Finalise'] }] } })

    const result = await asked
    assert.equal(result.isError, false, `ask_user_question failed: ${result.text}`)
    assert.deepEqual(JSON.parse(result.text), { answers: [{ id, selected: ['Finalise'] }] },
      'the DL ask_user_question tool returns the DSH-selected answer')
    await waitFor(async () => (await cardPatches()).length === patchesBefore + 1,
      'the Feishu card patch after the DSH-first answer with the real forwarder')
    const patch = (await cardPatches()).at(-1)
    assert.equal(hostFlagValue(patch.args, '--message-id'), 'om_question_card_sent')
    const settled = patchedCard(patch)
    assert.equal(buttonlessReceiptLine(settled, 'forwarder DSH-first receipt'), '**Answered:** Finalise')
    assert.equal(settled.header.title.content, text)
    await waitFor(() => pendingRemoteEvents().length === 0, 'no native pending event after the DSH-first answer')

    // A late Feishu click after DSH settled changes nothing.
    const patchesAfter = (await cardPatches()).length
    await appendEvent(CARD_EVENT, optionClickEvent(buttons[1], 'evt-dl-host-forwarder-dsh-first-late'))
    await pause(300)
    assert.equal((await cardPatches()).length, patchesAfter, 'a late Feishu click after DSH settled sends no second patch')
  }

  // 4. An unmarked DL clarification is forwarded natively only: no Feishu
  // card and no patch, and the native Gateway answer still reaches the tool.
  {
    const id = 'dl-forwarder-unmarked'
    const text = 'Which clarification tone should the DL use with the real forwarder?'
    const sendsBefore = (await cardSends()).length
    const patchesBefore = (await cardPatches()).length
    const asked = callAskUserQuestion([{
      id,
      question: text,
      header: 'Clarification',
      options: [{ label: 'Plain' }, { label: 'Detailed' }],
    }], await ensureDomainLeadHandle())
    await waitFor(() => pendingRemoteEvents().length === 1, 'the real Gateway pending event for the unmarked question')
    assert.deepEqual(pendingRemoteEvents(), [{ event: 'user-questions/request', agentId: DOMAIN_LEAD_SESSION }])
    await pause(250)
    assert.equal((await cardSends()).length, sendsBefore, 'an unmarked DL question sends no Feishu card even with the real forwarder present')
    assert.equal((await cardPatches()).length, patchesBefore, 'an unmarked DL question sends no Feishu card update')
    const pending = [...gateway.pendingRemoteEvents.values()][0]
    assert.ok(pending)
    gateway.settleRemoteEvent(pending, { kind: 'result', value: { answers: [{ id, selected: ['Plain'] }] } })
    const result = await asked
    assert.equal(result.isError, false, `ask_user_question failed: ${result.text}`)
    assert.deepEqual(JSON.parse(result.text), { answers: [{ id, selected: ['Plain'] }] },
      'the unmarked question is answered only through native DSH')
    assert.deepEqual(pendingRemoteEvents(), [])
    assert.equal((await cardSends()).length, sendsBefore)
    assert.equal((await cardPatches()).length, patchesBefore)
  }

  // 5. Cancellation of the original request withdraws the native wait and
  // expires the Feishu card to an unanswered button-less receipt.
  {
    const id = 'dl-forwarder-cancel'
    const text = 'Probe cancel with the real forwarder?'
    const patchesBefore = (await cardPatches()).length
    const controller = new AbortController()
    const asked = ctx.userQuestions.ask({
      agent: (await ensureDomainLeadHandle()).agent,
      signal: controller.signal,
      questions: [{
        id,
        question: text,
        header: '[DL-DECISION] Finalise the plan?',
        options: [{ label: 'Finalise' }, { label: 'Revise' }],
      }],
    }).then(value => ({ ok: true, value }), error => ({ ok: false, name: error?.name, code: error?.code }))
    await waitFor(async () => (await dlDecisionCardSends(text)).length >= 1, 'the Feishu card for the cancel case')
    await waitFor(() => pendingRemoteEvents().length === 1, 'the forwarded native question for the cancel case')
    controller.abort(new Error('probe cancel'))
    const settled = await asked
    assert.equal(settled.ok, false)
    assert.equal(settled.code, 'ASK_ABORTED')
    await waitFor(() => pendingRemoteEvents().length === 0, 'the Gateway pending event to be cancelled on original abort')
    await waitFor(async () => (await cardPatches()).length === patchesBefore + 1, 'the expired Feishu patch on original abort')
    const expired = patchedCard((await cardPatches()).at(-1))
    assert.equal(buttonlessReceiptLine(expired, 'cancelled DL receipt'),
      '**Expired:** The question was cancelled or timed out; no answer was recorded.')
    assert.equal(JSON.stringify(expired).includes('Finalise'), false, 'cancellation never fabricates an answer')
    assert.equal(JSON.stringify(expired).includes('Revise'), false, 'cancellation never fabricates an answer')
  }

  // 6. Host timeout of the original request settles both sides the same way.
  {
    const id = 'dl-forwarder-timeout'
    const text = 'Probe timeout with the real forwarder?'
    const patchesBefore = (await cardPatches()).length
    const asked = ctx.userQuestions.ask({
      agent: (await ensureDomainLeadHandle()).agent,
      timeoutMs: 400,
      questions: [{
        id,
        question: text,
        header: '[DL-DECISION] Finalise the plan?',
        options: [{ label: 'Finalise' }, { label: 'Revise' }],
      }],
    }).then(value => ({ ok: true, value }), error => ({ ok: false, name: error?.name, code: error?.code }))
    await waitFor(async () => (await dlDecisionCardSends(text)).length >= 1, 'the Feishu card for the timeout case')
    await waitFor(() => pendingRemoteEvents().length === 1, 'the forwarded native question for the timeout case')
    const settled = await asked
    assert.equal(settled.ok, false)
    assert.equal(settled.code, 'ASK_TIMED_OUT')
    await waitFor(() => pendingRemoteEvents().length === 0, 'the Gateway pending event to be cancelled on timeout')
    await waitFor(async () => (await cardPatches()).length === patchesBefore + 1, 'the expired Feishu patch on timeout')
    const expired = patchedCard((await cardPatches()).at(-1))
    assert.equal(buttonlessReceiptLine(expired, 'timed-out DL receipt'),
      '**Expired:** The question was cancelled or timed out; no answer was recorded.')
    assert.equal(JSON.stringify(expired).includes('Finalise'), false, 'timeout never fabricates an answer')
    assert.equal(JSON.stringify(expired).includes('Revise'), false, 'timeout never fabricates an answer')
  }
})
