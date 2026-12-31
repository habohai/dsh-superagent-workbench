/**
 * Real Host acceptance for controller-feishu-channel/05.
 *
 * A fake `lark-cli` executable proves the whole dedicated-bot private-chat
 * inbound loop over the real `ctx.subprocess`, the real `sessionController`
 * prompt path and the real durable binding / dedupe ledgers:
 *
 *   im.message.receive_v1 consumer ready marker
 *   -> stdout NDJSON event
 *   -> current binding / p2p / human / text|post filter
 *   -> durable message_id dedupe
 *   -> `superagentControllerFeishu` service
 *   -> sessionController.prompt(queue) into the real Portfolio Controller Session
 *
 * Rebinding another p2p chat applies to the next event without restarting the
 * consumer; an unbind makes every further inbound ignored. The existing
 * `card.action.trigger` EventKey is never consumed by this channel.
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
const BOT_OPEN_ID = 'ou_host_dedicated_bot'
const OWNER = 'ou_host_owner'
const CHAT = 'oc_host_controller_p2p'
const OTHER_CHAT = 'oc_host_other_p2p'
const CONTROLLER_SESSION = 'controller-feishu-channel-host-controller'
const FEATURE = 'demo'
const NOW = '2026-12-30T00:00:00.000Z'
const EVENT_TYPE = 'im.message.receive_v1'
const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='
const PNG_1X1 = Buffer.from(PNG_1X1_BASE64, 'base64')
const FILE_1_TEXT = 'quarterly report\n'

let host
let ctx
let channel
let workspace
let dataDir
let bindingFile
let controlDir
let eventsFile
let invocationsFile
let consumeStartsFile
let adapterDispose
let controllerHandle

/** The scripted adapter blocks every step on a gate so a turn stays open. */
const gates = []
let gateCount = 0
/** Final assistant text for the next ordinary model turns (default `acknowledged`). */
const answerQueue = []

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

function eventText(event) {
  const content = event.data?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(block => block?.type === 'text').map(block => block.text).join('')
}

async function controllerUserMessages() {
  const snapshot = await ctx.sessionQuery.readSession(CONTROLLER_SESSION)
  // Only real human prompts (the Feishu queue prompts); the session also
  // commits runtime-context / skill-catalog user messages of other sources.
  return snapshot.events
    .filter(event => event.type === 'user/message' && event.data?.source?.kind === 'user')
    .map(eventText)
}

async function consumeStarts() {
  return readJsonLines(consumeStartsFile)
}

/** Every `im +messages-reply` the fake lark-cli received, in invocation order. */
async function replyInvocations() {
  const all = await readJsonLines(invocationsFile)
  return all.filter(entry => entry.kind === 'other' && entry.args.includes('+messages-reply'))
}

/** Every `im +messages-resources-download` the fake lark-cli received. */
async function downloadInvocations() {
  const all = await readJsonLines(invocationsFile)
  return all.filter(entry => entry.kind === 'other' && entry.args.includes('+messages-resources-download'))
}

/** The hand-picked "received / working on it" reaction emoji set. */
const ALLOWED_REACTIONS = ['OnIt', 'OK', 'THUMBSUP', 'CheckMark', 'OneSecond', 'Typing', 'Get', 'SMILE']

/** Every `im reactions create` the fake lark-cli received, in invocation order. */
async function reactionInvocations() {
  const all = await readJsonLines(invocationsFile)
  return all.filter(entry => entry.kind === 'other' && entry.args.includes('reactions') && entry.args.includes('create'))
}

/** The `reaction_type.emoji_type` of one reaction invocation's `--data` body. */
function reactionEmoji(entry) {
  const data = hostFlagValue(entry.args, '--data')
  if (typeof data !== 'string') return undefined
  try {
    return JSON.parse(data)?.reaction_type?.emoji_type
  } catch {
    return undefined
  }
}

/** Content-block arrays of the real human prompts in the controller Session. */
async function controllerUserMessageContents() {
  const snapshot = await ctx.sessionQuery.readSession(CONTROLLER_SESSION)
  return snapshot.events
    .filter(event => event.type === 'user/message' && event.data?.source?.kind === 'user')
    .map(event => Array.isArray(event.data?.content) ? event.data.content : [])
}

/** Re-establish the CHAT p2p binding after the explicit-unbind test above. */
async function rebindChat() {
  const bindingModule = await import(pathToFileURL(join(ROOT, 'lib', 'controller-feishu-binding.js')).href)
  const store = new bindingModule.ControllerFeishuBindingStore(bindingFile)
  await store.bind({ chatId: CHAT, profile: PROFILE, botOpenId: BOT_OPEN_ID, source: 'manual', now: NOW })
  return store
}

async function appendEvent(event) {
  await appendFile(eventsFile, `${JSON.stringify(event)}\n`, 'utf8')
}

function textEvent(messageId, content, overrides = {}) {
  return {
    type: EVENT_TYPE,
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

/** A lark-cli flat image event: `.content` is the pre-rendered `![Image](…)` text. */
function imageEvent(messageId, imageKey, overrides = {}) {
  return {
    type: EVENT_TYPE,
    event_id: `evt-${messageId}`,
    message_id: messageId,
    chat_id: CHAT,
    chat_type: 'p2p',
    message_type: 'image',
    content: `![Image](${imageKey})`,
    sender_id: OWNER,
    sender_type: 'user',
    create_time: '1790000000000',
    ...overrides,
  }
}

async function waitForGate(count) {
  await waitFor(() => gateCount >= count, `the scripted model call #${count}`)
}

function releaseGate() {
  const resolve = gates.shift()
  assert.ok(resolve, 'a blocked model call is waiting for release')
  resolve()
}

/** Let the currently open turn finish (its gate was just released). */
async function waitForTurnClosed() {
  await waitFor(() => channel.isFeishuTurn(CONTROLLER_SESSION) === false, 'the Feishu turn to close')
}

before(async () => {
  host = await openRealHost()
  ctx = host.ctx

  workspace = join(host.home, 'controller-feishu-workspace')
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
        title: 'Controller Feishu Host Channel',
        initEligible: false,
        origin: 'imported',
        planningSessionId: 'controller-feishu-host-domain-lead',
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

  bindingFile = join(dataDir, 'controller-feishu-binding.json')
  await writeFile(bindingFile, JSON.stringify({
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

  controlDir = await mkdtemp(join(host.home, 'fake-lark-control-'))
  invocationsFile = join(controlDir, 'invocations.jsonl')
  consumeStartsFile = join(controlDir, 'consume-starts.log')
  eventsFile = join(controlDir, `events.ndjson.${EVENT_TYPE}`)
  await writeFile(eventsFile, '', 'utf8')
  await writeFile(consumeStartsFile, '', 'utf8')

  const scriptPath = join(controlDir, 'lark-cli.mjs')
  const script = [
    '#!/usr/bin/env node',
    "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'",
    "import { resolve } from 'node:path'",
    `const DIR = ${JSON.stringify(controlDir)}`,
    `const PNG_1X1 = Buffer.from(${JSON.stringify(PNG_1X1_BASE64)}, 'base64')`,
    `const FILE_1 = Buffer.from(${JSON.stringify(FILE_1_TEXT)}, 'utf8')`,
    "const LOG = DIR + '/invocations.jsonl'",
    "const STARTS = DIR + '/consume-starts.log'",
    'const args = process.argv.slice(2)',
    "const log = entry => appendFileSync(LOG, JSON.stringify(entry) + '\\n')",
    "const consume = args.includes('event') && args.includes('consume')",
    "const eventKey = consume ? args[args.indexOf('consume') + 1] : undefined",
    'if (consume) {',
    "  appendFileSync(STARTS, JSON.stringify({ pid: process.pid, eventKey, args }) + '\\n')",
    "  log({ kind: 'consume-start', pid: process.pid, eventKey, args })",
    "  process.on('SIGTERM', () => process.exit(0))",
    "  process.stderr.write('[event] consuming as bot\\n')",
    "  process.stderr.write('[event] ready event_key=' + eventKey + '\\n')",
    '  let emitted = 0',
    '  const tick = () => {',
    "    let content = ''",
    "    try { content = readFileSync(DIR + '/events.ndjson.' + eventKey, 'utf8') } catch { content = '' }",
    "    const lines = content.split('\\n').filter(Boolean)",
    "    while (emitted < lines.length) { process.stdout.write(lines[emitted] + '\\n'); emitted += 1 }",
    '  }',
    '  tick()',
    '  setInterval(tick, 20)',
    '} else {',
    "  let stdin = ''",
    "  try { stdin = readFileSync(0, 'utf8') } catch { stdin = '' }",
    "  log({ kind: 'other', args, stdin })",
    "  const flag = name => { const index = args.indexOf(name); return index === -1 ? '' : (args[index + 1] || '') }",
    "  if (args.includes('reactions') && args.includes('create')) {",
    "    if (flag('--message-id') === 'om_host_reaction_fail') {",
    "      log({ kind: 'reaction-rejected', args })",
    "      process.stderr.write('reaction create failed: the bot may not react here\\n')",
    '      process.exit(1)',
    '    }',
    "    process.stdout.write(JSON.stringify({ ok: true }))",
    "  } else if (args.includes('+messages-resources-download')) {",
    "    const messageId = flag('--message-id')",
    "    const fileKey = flag('--file-key')",
    "    const output = flag('--output')",
    "    if (messageId === 'om_host_image_denied') {",
    "      process.stderr.write('permission denied: im:message:readonly is not authorized\\n')",
    '      process.exit(1)',
    '    }',
    "    const bytes = fileKey.startsWith('img_host_') ? PNG_1X1 : FILE_1",
    "    const target = resolve(process.cwd(), output)",
    '    writeFileSync(target, bytes)',
    "    process.stdout.write(JSON.stringify({ ok: true, identity: 'bot', data: { saved_path: target, size_bytes: bytes.length } }))",
    '  } else {',
    "    process.stdout.write(JSON.stringify({ ok: true }))",
    '  }',
    '}',
  ].join('\n') + '\n'
  await writeFile(scriptPath, script, 'utf8')
  await chmod(scriptPath, 0o755)

  // A real fake-model adapter lets the controller Session accept the queued
  // prompt and persist its user message while the Host runs normally. Every
  // model step blocks until the test releases it, so a turn can be inspected
  // while it is still open (and further Feishu messages can be queued).
  const { LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  )
  class ScriptedAdapter extends LlmAdapter {
    async *stream(options) {
      // Only ordinary conversation steps are gated; auxiliary one-shot calls
      // (the session-title request) carry a purpose and complete immediately.
      if (options?.purpose !== undefined) {
        yield* emitText('acknowledged')
        return
      }
      gateCount += 1
      await new Promise(resolve => gates.push(resolve))
      yield* emitText(answerQueue.shift() ?? 'acknowledged')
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
      },
    },
  }))

  channel = ctx.get('superagentControllerFeishu')
  assert.ok(channel, 'the Host provides the superagentControllerFeishu service')
  await waitFor(() => channel.isReady(), 'the fake im.message.receive_v1 consumer ready marker')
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

test('a real Host starts exactly one im.message.receive_v1 consumer for the bound dedicated bot and no second card consumer', async () => {
  const state = await channel.state()
  assert.equal(state.status, 'ready')
  assert.equal(state.configured, true)
  assert.equal(state.bound, true)
  assert.equal(state.ready, true)
  assert.equal(state.chatId, CHAT)
  assert.equal(channel.isReady(), true)

  const starts = await consumeStarts()
  assert.equal(starts.length, 1, 'exactly one EventKey consumer was started')
  assert.equal(starts[0].eventKey, EVENT_TYPE)
  assert.equal(hostFlagValue(starts[0].args, '--as'), 'bot')
  assert.equal(hostFlagValue(starts[0].args, '--profile'), PROFILE)
  assert.equal(starts[0].args.includes('card.action.trigger'), false,
    'the existing card.action.trigger EventKey is not consumed by this channel')
  assert.equal(ctx.get('superagentNotifyCardCallback'), undefined,
    'cardCallbacks is off, so no card.action.trigger consumer exists at all')
})

test('only the bound p2p text/post messages are injected into the real controller Session; other sources are ignored', async () => {
  const baseline = (await controllerUserMessages()).length

  await appendEvent(textEvent('om_host_group', 'group message', { chat_type: 'group' }))
  await appendEvent(textEvent('om_host_other_chat', 'other chat message', { chat_id: OTHER_CHAT }))
  await appendEvent(textEvent('om_host_bot', 'bot message', { sender_type: 'bot' }))
  await appendEvent(textEvent('om_host_bot_id', 'bot by open id', { sender_id: BOT_OPEN_ID }))
  await appendEvent(textEvent('om_host_image', 'an image', { message_type: 'image' }))
  await pause(300)
  assert.equal((await controllerUserMessages()).length, baseline,
    'group / other chat / bot / unsupported messages never reach the controller')

  await appendEvent(textEvent('om_host_text_1', 'hello from the bound p2p'))
  await waitForGate(1)
  let messages = await controllerUserMessages()
  assert.equal(messages.length, baseline + 1)
  assert.equal(messages.at(-1), 'hello from the bound p2p')
  assert.equal(channel.isFeishuTurn(CONTROLLER_SESSION), true,
    'the real controller turn is attributed to the Feishu message')
  const origin = channel.feishuTurnOrigin(CONTROLLER_SESSION)
  assert.equal(origin?.messageId, 'om_host_text_1')
  assert.equal(origin?.chatId, CHAT)
  releaseGate()
  await waitForTurnClosed()
  await channel.whenRepliesSettled()

  await appendEvent(textEvent('om_host_post_1', 'Weekly plan\nship the Feishu channel', { message_type: 'post' }))
  await waitForGate(2)
  messages = await controllerUserMessages()
  assert.equal(messages.length, baseline + 2)
  assert.equal(messages.at(-1), 'Weekly plan\nship the Feishu channel')
  releaseGate()
  await waitForTurnClosed()
  await channel.whenRepliesSettled()

  // The same Feishu message_id must not inject twice.
  await appendEvent(textEvent('om_host_text_1', 'hello from the bound p2p'))
  await pause(300)
  assert.equal((await controllerUserMessages()).length, baseline + 2,
    'a redelivered message_id is deduped across the live consumer')
})

test('queued Feishu messages are injected in arrival order by queue mode without interrupting the current answer', async () => {
  const baseline = (await controllerUserMessages()).length
  const replyBaseline = (await replyInvocations()).length
  answerQueue.push('queue answer one', 'queue answer two', 'queue answer three')

  await appendEvent(textEvent('om_host_queue_a', 'queue first'))
  await waitForGate(3)
  assert.equal(channel.isFeishuTurn(CONTROLLER_SESSION), true)
  assert.equal(channel.feishuTurnOrigin(CONTROLLER_SESSION)?.messageId, 'om_host_queue_a')

  // While `queue first` is still answering (its model step is blocked), send
  // two more messages. They must queue behind the open turn, not steer it.
  await appendEvent(textEvent('om_host_queue_b', 'queue second'))
  await appendEvent(textEvent('om_host_queue_c', 'queue third'))
  await pause(300)
  assert.equal((await controllerUserMessages()).length, baseline + 1,
    'queued messages are not claimed while the first answer is still running')

  releaseGate()
  await waitForGate(4)
  assert.equal(channel.feishuTurnOrigin(CONTROLLER_SESSION)?.messageId, 'om_host_queue_b',
    'the second queued message is its own turn')
  releaseGate()
  await waitForGate(5)
  assert.equal(channel.feishuTurnOrigin(CONTROLLER_SESSION)?.messageId, 'om_host_queue_c')
  releaseGate()
  await waitForTurnClosed()
  await channel.whenRepliesSettled()

  const messages = await controllerUserMessages()
  assert.deepEqual(messages.slice(baseline), ['queue first', 'queue second', 'queue third'],
    'the queued turns run exactly in arrival order')

  await waitFor(
    async () => (await replyInvocations()).length === replyBaseline + 3,
    'three real Host replies, one per queued message',
  )
  const queuedReplies = (await replyInvocations()).slice(replyBaseline)
  assert.deepEqual(
    queuedReplies.map(entry => hostFlagValue(entry.args, '--message-id')),
    ['om_host_queue_a', 'om_host_queue_b', 'om_host_queue_c'],
    'each queued message is replied to through its own triggering message id',
  )
  assert.deepEqual(
    queuedReplies.map(entry => entry.stdin),
    ['queue answer one', 'queue answer two', 'queue answer three'],
    'each queued turn replies its own final answer, never merged or crossed',
  )
})

test('a real controller turn replies its final assistant text to the exact triggering Feishu message', async () => {
  const baseline = (await replyInvocations()).length
  answerQueue.push('the real controller final answer')
  await appendEvent(textEvent('om_host_reply_1', 'please answer in the chat'))
  await waitForGate(6)
  assert.equal(channel.isFeishuTurn(CONTROLLER_SESSION), true)
  assert.equal(channel.feishuTurnOrigin(CONTROLLER_SESSION)?.messageId, 'om_host_reply_1')
  assert.equal((await replyInvocations()).length, baseline, 'nothing is mirrored before the turn ends')

  releaseGate()
  await waitForTurnClosed()
  await channel.whenRepliesSettled()

  const invocations = (await replyInvocations()).slice(baseline)
  assert.equal(invocations.length, 1, 'the real Host sent exactly one reply for the turn')
  const reply = invocations[0]
  assert.ok(reply !== undefined)
  assert.ok(reply.args.includes('+messages-reply'), 'the turn answer uses reply semantics')
  assert.equal(hostFlagValue(reply.args, '--message-id'), 'om_host_reply_1')
  assert.equal(hostFlagValue(reply.args, '--as'), 'bot')
  assert.equal(hostFlagValue(reply.args, '--profile'), PROFILE)
  assert.ok(reply.args.includes('--text'), 'a plain answer uses the text form')
  assert.equal(reply.args.includes('--markdown'), false)
  assert.equal(reply.stdin, 'the real controller final answer')
  const key = hostFlagValue(reply.args, '--idempotency-key')
  assert.ok(typeof key === 'string' && key.length > 0 && key.length <= 50,
    'the reply carries a stable idempotency key')
})

test('a real DSH-origin turn answer is not mirrored to the Feishu chat', async () => {
  const baseline = (await replyInvocations()).length
  answerQueue.push('this internal answer must not reach Feishu')
  await ctx.sessionController.prompt({
    requestId: 'host-dsh-origin-request',
    sessionId: CONTROLLER_SESSION,
    mode: 'queue',
    content: [{ type: 'text', text: 'a DSH-origin prompt' }],
  }, new AbortController().signal)
  await waitForGate(7)
  assert.equal(channel.isFeishuTurn(CONTROLLER_SESSION), false, 'a DSH-origin turn is not a Feishu turn')

  releaseGate()
  // `isFeishuTurn` is false throughout a DSH-origin turn, so wait for the real
  // Agent to become idle instead of for a Feishu turn boundary.
  await controllerHandle.agent.whenIdle()
  await channel.whenRepliesSettled()
  await pause(200)
  assert.equal((await replyInvocations()).length, baseline,
    'no Feishu reply was sent for the DSH-origin turn')
  assert.equal((await controllerUserMessages()).at(-1), 'a DSH-origin prompt')
})

test('a rebind applies to the next event without restarting the consumer, and an unbind ignores all inbound', async () => {
  const startsBefore = (await consumeStarts()).length
  const bindingModule = await import(pathToFileURL(join(ROOT, 'lib', 'controller-feishu-binding.js')).href)
  const store = new bindingModule.ControllerFeishuBindingStore(bindingFile)

  await store.bind({ chatId: OTHER_CHAT, profile: PROFILE, botOpenId: BOT_OPEN_ID, source: 'manual', now: NOW })
  assert.equal((await consumeStarts()).length, startsBefore, 'a rebind does not restart the consumer')

  const beforeIgnore = (await controllerUserMessages()).length
  await appendEvent(textEvent('om_host_old_chat', 'old chat after rebind'))
  await pause(300)
  assert.equal((await controllerUserMessages()).length, beforeIgnore,
    'the previously bound chat is no longer accepted')

  await appendEvent(textEvent('om_host_new_chat', 'new chat after rebind', { chat_id: OTHER_CHAT }))
  await waitForGate(8)
  assert.equal((await controllerUserMessages()).at(-1), 'new chat after rebind')
  releaseGate()
  await waitForTurnClosed()
  await channel.whenRepliesSettled()
  assert.equal((await consumeStarts()).length, startsBefore, 'still the same single consumer')

  await store.unbind(NOW)
  const beforeUnbind = (await controllerUserMessages()).length
  await appendEvent(textEvent('om_host_after_unbind', 'after unbind', { chat_id: OTHER_CHAT }))
  await pause(300)
  assert.equal((await controllerUserMessages()).length, beforeUnbind, 'an unbind ignores all inbound')
  assert.equal((await consumeStarts()).length, startsBefore, 'the consumer is still the same one')

  const state = await channel.state()
  assert.equal(state.bound, false)
  assert.equal(state.status, 'unbound')
})

/* -------------------------------------------------------------------------- */
/* Inbound image / file attachments (ticket 07)                               */
/* -------------------------------------------------------------------------- */

test('a real Host downloads a bound p2p image with lark-cli and injects a native DSH image block', async () => {
  await rebindChat()
  const downloadBaseline = (await downloadInvocations()).length
  const userBaseline = (await controllerUserMessageContents()).length
  answerQueue.push('image received')

  await appendEvent(imageEvent('om_host_image_1', 'img_host_1'))
  await waitForGate(9)

  const contents = await controllerUserMessageContents()
  assert.equal(contents.length, userBaseline + 1)
  const blocks = contents.at(-1)
  assert.ok(Array.isArray(blocks) && blocks.length === 1, 'the image is the one content block of the human message')
  const image = blocks[0]
  assert.equal(image.type, 'image')
  assert.equal(image.attachment.mediaType, 'image/png')
  assert.equal(image.attachment.width, 1)
  assert.equal(image.attachment.height, 1)
  assert.equal(image.attachment.bytes, PNG_1X1.length)
  const stored = await ctx.attachments.readImage(image.attachment)
  assert.deepEqual(Buffer.from(stored.data), PNG_1X1,
    'the real DSH attachment store holds the downloaded image bytes')
  assert.equal(channel.feishuTurnOrigin(CONTROLLER_SESSION)?.messageId, 'om_host_image_1')
  assert.equal(channel.feishuTurnOrigin(CONTROLLER_SESSION)?.messageType, 'image')
  assert.equal(channel.isFeishuTurn(CONTROLLER_SESSION), true, 'the image turn is Feishu-originated')

  const downloads = (await downloadInvocations()).slice(downloadBaseline)
  assert.equal(downloads.length, 1)
  const argv = downloads[0].args
  assert.ok(argv.includes('+messages-resources-download'))
  assert.equal(hostFlagValue(argv, '--as'), 'bot')
  assert.equal(hostFlagValue(argv, '--profile'), PROFILE)
  assert.equal(hostFlagValue(argv, '--message-id'), 'om_host_image_1')
  assert.equal(hostFlagValue(argv, '--file-key'), 'img_host_1')
  assert.equal(hostFlagValue(argv, '--type'), 'image')

  releaseGate()
  await waitForTurnClosed()
  await channel.whenRepliesSettled()
})

test('a real Host downloads a file resource and injects a native DSH file block alongside the post text', async () => {
  const downloadBaseline = (await downloadInvocations()).length
  const userBaseline = (await controllerUserMessageContents()).length
  answerQueue.push('file received')

  await appendEvent(textEvent(
    'om_host_file_1',
    '请查收附件\n<file key="file_host_1" name="report.txt"/>',
    { message_type: 'post' },
  ))
  await waitForGate(10)

  const contents = await controllerUserMessageContents()
  assert.equal(contents.length, userBaseline + 1)
  const blocks = contents.at(-1)
  assert.ok(Array.isArray(blocks) && blocks.length === 2, 'text and file share the one human message')
  assert.equal(blocks[0].type, 'text')
  assert.equal(blocks[0].text, '请查收附件')
  assert.equal(blocks[1].type, 'file')
  assert.equal(blocks[1].attachment.name, 'report.txt')
  assert.equal(blocks[1].attachment.bytes, Buffer.byteLength(FILE_1_TEXT))
  const chunks = []
  for await (const chunk of ctx.attachments.readFileStream(blocks[1].attachment)) chunks.push(Buffer.from(chunk))
  assert.equal(Buffer.concat(chunks).toString('utf8'), FILE_1_TEXT,
    'the real DSH attachment store holds the downloaded file bytes verbatim')
  assert.equal(channel.feishuTurnOrigin(CONTROLLER_SESSION)?.messageId, 'om_host_file_1')
  assert.equal(channel.feishuTurnOrigin(CONTROLLER_SESSION)?.messageType, 'post')
  assert.equal(channel.feishuTurnOrigin(CONTROLLER_SESSION)?.text, '请查收附件')

  const downloads = (await downloadInvocations()).slice(downloadBaseline)
  assert.equal(downloads.length, 1)
  assert.equal(hostFlagValue(downloads[0].args, '--message-id'), 'om_host_file_1')
  assert.equal(hostFlagValue(downloads[0].args, '--file-key'), 'file_host_1')
  assert.equal(hostFlagValue(downloads[0].args, '--type'), 'file')

  releaseGate()
  await waitForTurnClosed()
  await channel.whenRepliesSettled()
})

test('a real Host reports a failed resource download to the triggering message and later messages still flow', async () => {
  const replyBaseline = (await replyInvocations()).length
  const userBaseline = (await controllerUserMessageContents()).length
  const downloadBaseline = (await downloadInvocations()).length

  await appendEvent(imageEvent('om_host_image_denied', 'img_host_denied'))
  await waitFor(
    async () => (await replyInvocations()).length === replyBaseline + 1,
    'the readable attachment failure reply',
  )
  const failureReply = (await replyInvocations())[replyBaseline]
  assert.ok(failureReply !== undefined)
  assert.equal(hostFlagValue(failureReply.args, '--message-id'), 'om_host_image_denied')
  assert.equal(hostFlagValue(failureReply.args, '--as'), 'bot')
  assert.ok(failureReply.args.includes('--text'), 'the failure feedback is a plain text reply')
  assert.match(failureReply.stdin, /权限/u)
  assert.match(failureReply.stdin, /im:message:readonly/u)
  assert.equal((await controllerUserMessageContents()).length, userBaseline,
    'a download failure does not inject an empty or path-only message')
  assert.equal((await downloadInvocations()).length, downloadBaseline + 1)

  await appendEvent(textEvent('om_host_after_denied', 'after the failed attachment'))
  await waitForGate(11)
  const afterDenied = (await controllerUserMessageContents()).at(-1)
  assert.equal(afterDenied?.[0]?.type, 'text')
  assert.equal(afterDenied?.[0]?.text, 'after the failed attachment')
  assert.equal(channel.feishuTurnOrigin(CONTROLLER_SESSION)?.messageId, 'om_host_after_denied')
  releaseGate()
  await waitForTurnClosed()
  await channel.whenRepliesSettled()
})

test('a real Host never downloads or injects an attachment message outside the bound p2p', async () => {
  const downloadBaseline = (await downloadInvocations()).length
  const userBaseline = (await controllerUserMessageContents()).length

  await appendEvent(imageEvent('om_host_image_other', 'img_host_other', { chat_id: OTHER_CHAT }))
  await appendEvent(imageEvent('om_host_image_group', 'img_host_group', { chat_type: 'group' }))
  await appendEvent(imageEvent('om_host_image_bot', 'img_host_bot', { sender_type: 'bot' }))
  await pause(300)

  assert.equal((await downloadInvocations()).length, downloadBaseline,
    'an attachment outside the bound p2p is never downloaded')
  assert.equal((await controllerUserMessageContents()).length, userBaseline)
})

/* -------------------------------------------------------------------------- */
/* Inbound reaction acknowledgement (ticket 17)                               */
/* -------------------------------------------------------------------------- */

test('a real Host acknowledges an accepted inbound message once with a random reaction and never for a duplicate', async () => {
  await channel.whenReactionsSettled()
  const reactionBaseline = (await reactionInvocations()).length
  const replyBaseline = (await replyInvocations()).length
  const userBaseline = (await controllerUserMessageContents()).length
  const messageId = 'om_host_reaction_text'
  answerQueue.push('the reaction acknowledgement answer')

  await appendEvent(textEvent('om_host_reaction_group', 'an ignored group message', { chat_type: 'group' }))
  await pause(300)
  assert.equal((await reactionInvocations()).length, reactionBaseline,
    'an ignored message is never acknowledged')

  await appendEvent(textEvent(messageId, 'please acknowledge me'))
  await waitForGate(12)

  assert.equal((await controllerUserMessageContents()).length, userBaseline + 1,
    'the acknowledgement never replaces the real controller injection')
  await waitFor(
    async () => (await reactionInvocations()).length === reactionBaseline + 1,
    'the real Host reaction acknowledgement',
  )
  assert.equal((await replyInvocations()).length, replyBaseline,
    'an acknowledgement adds no chat message and no reply')

  const reaction = (await reactionInvocations())[reactionBaseline]
  assert.ok(reaction !== undefined)
  assert.ok(reaction.args.includes('reactions') && reaction.args.includes('create'))
  assert.equal(hostFlagValue(reaction.args, '--as'), 'bot')
  assert.equal(hostFlagValue(reaction.args, '--profile'), PROFILE)
  assert.equal(hostFlagValue(reaction.args, '--message-id'), messageId,
    'the reaction is put on the human message, not on a reply')
  assert.ok(ALLOWED_REACTIONS.includes(reactionEmoji(reaction)),
    `the ${String(reactionEmoji(reaction))} emoji belongs to the acknowledgement set`)
  assert.equal(reaction.stdin, '', 'the reaction body travels in --data, not on stdin')

  releaseGate()
  await waitForTurnClosed()
  await channel.whenRepliesSettled()
  await channel.whenReactionsSettled()

  // The same message_id is redelivered: no second reaction, no second prompt.
  const usersAfterTurn = (await controllerUserMessageContents()).length
  const reactionsAfterTurn = (await reactionInvocations()).length
  await appendEvent(textEvent(messageId, 'please acknowledge me'))
  await pause(300)
  assert.equal((await reactionInvocations()).length, reactionsAfterTurn,
    'a redelivered message_id is not acknowledged a second time')
  assert.equal((await controllerUserMessageContents()).length, usersAfterTurn,
    'a redelivered message_id is still deduped before any reaction')
})

test('a failing reaction acknowledgement never blocks the injection, is not retried and later messages still flow', async () => {
  await channel.whenReactionsSettled()
  const messageId = 'om_host_reaction_fail'
  const reactionBaseline = (await reactionInvocations()).length
  const replyBaseline = (await replyInvocations()).length
  const userBaseline = (await controllerUserMessageContents()).length
  answerQueue.push('an answer despite the failed acknowledgement')

  await appendEvent(textEvent(messageId, 'acknowledge me even if the reaction fails'))
  await waitForGate(13)

  const contents = await controllerUserMessageContents()
  assert.equal(contents.length, userBaseline + 1,
    'the injection happens even though the reaction call fails')
  assert.equal(contents.at(-1)?.[0]?.text, 'acknowledge me even if the reaction fails')

  await waitFor(
    async () => (await reactionInvocations()).length === reactionBaseline + 1,
    'the attempted failing reaction invocation',
  )
  const reaction = (await reactionInvocations())[reactionBaseline]
  assert.equal(hostFlagValue(reaction.args, '--message-id'), messageId)
  await channel.whenReactionsSettled()
  assert.ok(
    (await readJsonLines(invocationsFile)).some(entry => entry.kind === 'reaction-rejected'
      && hostFlagValue(entry.args, '--message-id') === messageId),
    'the fake lark-cli really rejected the reaction, so this covers the failure path',
  )
  await pause(300)
  assert.equal((await reactionInvocations()).length, reactionBaseline + 1,
    'a failed acknowledgement is never retried')

  const failureReplies = (await replyInvocations()).slice(replyBaseline)
    .filter(entry => hostFlagValue(entry.args, '--message-id') === messageId)
  assert.equal(failureReplies.length, 0, 'a failed acknowledgement sends no message of its own')

  releaseGate()
  await waitForTurnClosed()
  await channel.whenRepliesSettled()
  await channel.whenReactionsSettled()

  // Later messages keep flowing after the failed acknowledgement.
  const nextGate = gateCount + 1
  answerQueue.push('a later message still flows')
  await appendEvent(textEvent('om_host_after_reaction_failure', 'a later message'))
  await waitForGate(nextGate)
  assert.equal((await controllerUserMessageContents()).at(-1)?.[0]?.text, 'a later message')
  await waitFor(
    async () => (await reactionInvocations())
      .some(entry => hostFlagValue(entry.args, '--message-id') === 'om_host_after_reaction_failure'),
    'the later message acknowledgement',
  )
  releaseGate()
  await waitForTurnClosed()
  await channel.whenRepliesSettled()
  await channel.whenReactionsSettled()
})
