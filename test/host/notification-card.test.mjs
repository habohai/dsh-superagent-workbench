/**
 * Real Host acceptance for needs-human-notifications/06: a fake `lark-cli`
 * executable proves the full interactive-card loop over the real
 * `ctx.subprocess`, the real `sessionController.prompt` path and the real
 * notification store:
 *
 *   send needs-human card -> stderr ready marker -> stdout callback NDJSON
 *   -> queue-mode prompt into the Portfolio Controller Session -> card update
 *
 * It also proves the callback is idempotent across a redelivered event and a
 * consumer reconnect, and that Host dispose stops the persistent consumer.
 */

import assert from 'node:assert/strict'
import { appendFile, chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'
import { emitText } from './helpers/workspace-run-script.mjs'

const CHAT = 'oc_card_host_chat'
const FEATURE = 'demo'
const CONTROLLER_SESSION = 'card-host-controller'
const OPERATOR = 'ou_card_operator'
const NOW = '2026-12-29T00:00:00.000Z'
const EVENT_ID = 'evt-card-host-1'
const CALLBACK_TOKEN = 'callback-token-host-1'

let host
let ctx
let consumer
let sender
let workspace
let notificationFile
let invocationsFile
let eventsFile
let consumePidFile
let consumeStartsFile
let exitsFile
let adapterDispose
let controllerHandle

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

async function lineCount(path) {
  return (await readText(path)).split('\n').filter(Boolean).length
}

async function waitFor(predicate, label, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

function eventText(event) {
  const content = event.data?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(block => block?.type === 'text').map(block => block.text).join('')
}

/** Controller user messages that carry this card action's audit actionId. */
async function controllerChoiceMessages(actionId) {
  const snapshot = await ctx.sessionQuery.readSession(CONTROLLER_SESSION)
  return snapshot.events
    .filter(event => event.type === 'user/message' && eventText(event).includes(actionId))
    .map(event => eventText(event))
}

function needsHumanEvent(stateVersion) {
  return {
    kind: 'run.needs-human',
    workspace,
    feature: FEATURE,
    stateVersion,
    tickets: [{
      id: '01-first',
      title: 'First card ticket',
      execution: 'blocked',
      file: `.scratch/${FEATURE}/issues/01-first.md`,
    }],
  }
}

function callbackEvent(actionId, choice = 'act', overrides = {}) {
  return {
    type: 'card.action.trigger',
    event_id: EVENT_ID,
    operator_id: OPERATOR,
    chat_id: CHAT,
    message_id: 'om_card_host_sent',
    token: CALLBACK_TOKEN,
    action_tag: 'button',
    action_value: JSON.stringify({ kind: 'superagent-needs-human', actionId, choice }),
    ...overrides,
  }
}

function readState() {
  return readFile(notificationFile, 'utf8').then(text => JSON.parse(text))
}

before(async () => {
  host = await openRealHost()
  ctx = host.ctx

  workspace = join(host.home, 'card-host-workspace')
  await mkdir(join(workspace, '.scratch', FEATURE, 'issues'), { recursive: true })

  const dataDir = join(host.home, 'data', 'dsh-superagent-workbench')
  await mkdir(dataDir, { recursive: true })
  notificationFile = join(dataDir, 'notifications.json')
  // The workspace switch's resolved target is enough for sender.publish: the
  // sender only needs the allowlist + ctx.subprocess, not a gateway binding.
  await writeFile(notificationFile, JSON.stringify({
    version: 1,
    subscriptions: [],
    workspaceSwitches: [{ workspace, enabled: true, chatId: CHAT }],
    featureSwitches: [],
    lastSent: {},
    bucket: {},
    pending: [],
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

  const controlDir = await mkdtemp(join(host.home, 'fake-lark-control-'))
  invocationsFile = join(controlDir, 'invocations.jsonl')
  eventsFile = join(controlDir, 'events.ndjson')
  consumePidFile = join(controlDir, 'consume.pid')
  consumeStartsFile = join(controlDir, 'consume-starts.log')
  exitsFile = join(controlDir, 'exits.log')
  await writeFile(eventsFile, '', 'utf8')
  await writeFile(exitsFile, '', 'utf8')

  const scriptPath = join(controlDir, 'lark-cli.mjs')
  const script = [
    '#!/usr/bin/env node',
    "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'",
    `const DIR = ${JSON.stringify(controlDir)}`,
    "const LOG = DIR + '/invocations.jsonl'",
    "const EVENTS = DIR + '/events.ndjson'",
    "const PID = DIR + '/consume.pid'",
    "const STARTS = DIR + '/consume-starts.log'",
    "const EXITS = DIR + '/exits.log'",
    'const args = process.argv.slice(2)',
    "const stdin = () => { try { return readFileSync(0, 'utf8') } catch { return '' } }",
    "const log = entry => appendFileSync(LOG, JSON.stringify(entry) + '\\n')",
    "if (args.includes('event') && args.includes('consume')) {",
    '  writeFileSync(PID, String(process.pid))',
    "  appendFileSync(STARTS, process.pid + '\\n')",
    "  log({ kind: 'consume-start', pid: process.pid, args })",
    "  process.on('SIGTERM', () => { appendFileSync(EXITS, process.pid + '\\n'); process.exit(0) })",
    "  process.stderr.write('[event] consuming as bot\\n')",
    "  process.stderr.write('[event] ready event_key=card.action.trigger\\n')",
    '  let emitted = 0',
    '  const tick = () => {',
    "    let content = ''",
    "    try { content = readFileSync(EVENTS, 'utf8') } catch { content = '' }",
    "    const lines = content.split('\\n').filter(Boolean)",
    "    while (emitted < lines.length) { process.stdout.write(lines[emitted] + '\\n'); emitted += 1 }",
    '  }',
    '  tick()',
    '  setInterval(tick, 20)',
    "} else if (args.includes('+messages-send') || args.includes('+messages-reply')) {",
    '  const body = stdin()',
    "  log({ kind: 'send', args, stdin: body })",
    "  process.stdout.write(JSON.stringify({ code: 0, data: { message_id: 'om_card_host_sent' } }))",
    "} else if (args.includes('+threads-messages-list')) {",
    "  log({ kind: 'thread-lookup', args })",
    "  process.stdout.write(JSON.stringify({ items: [] }))",
    "} else if (args.includes('api')) {",
    "  log({ kind: 'api', args, stdin: stdin() })",
    "  process.stdout.write(JSON.stringify({ code: 0, msg: 'ok' }))",
    '} else {',
    "  log({ kind: 'other', args })",
    "  process.stdout.write('{}')",
    '}',
  ].join('\n') + '\n'
  await writeFile(scriptPath, script, 'utf8')
  await chmod(scriptPath, 0o755)

  // A real fake-model adapter lets the controller Session accept the queued
  // prompt and persist its user message while the Host runs normally.
  const { LlmAdapter } = await import(
    pathToFileURL(join(host.install, '..', 'dsh-llm', 'lib', 'index.js')).href
  )
  class ScriptedAdapter extends LlmAdapter {
    async *stream() {
      yield* emitText('acknowledged')
    }
  }
  adapterDispose = ctx.llm.registerAdapter(['harness-fake'], new ScriptedAdapter())

  controllerHandle = await ctx.agents.create({
    sessionId: CONTROLLER_SESSION,
    meta: { cwd: dataDir },
    agentOptions: { provider: 'harness-fake', model: 'fake-model' },
  })

  const pluginModule = await import(pathToFileURL(join(host.workspace, 'lib', 'index.js')).href)
  await ctx.plugin(pluginModule, pluginModule.Config({
    notify: {
      larkCli: {
        transport: 'lark-cli',
        command: scriptPath,
        profile: '',
        chatAllowlist: [CHAT],
        cardCallbacks: true,
      },
    },
  }))

  consumer = ctx.get('superagentNotifyCardCallback')
  sender = ctx.get('superagentNotify')
  assert.ok(consumer, 'the Host provides the card callback consumer service')
  assert.ok(sender, 'the Host provides the notification sender service')
  await waitFor(() => consumer.isReady(), 'the fake lark-cli consumer ready marker')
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

test('fake lark-cli: send card -> ready -> callback NDJSON -> controller prompt -> card update', async () => {
  assert.equal(consumer.isReady(), true, 'ready only after the stderr ready marker')
  const argv = (await readJsonLines(invocationsFile)).find(entry => entry.kind === 'consume-start')?.args ?? []
  assert.equal(argv.includes('event'), true)
  assert.equal(argv.includes('consume'), true)
  assert.equal(argv.includes('card.action.trigger'), true)
  assert.equal(hostFlagValue(argv, '--as'), 'bot')

  const event = needsHumanEvent('needs-human:card-host@blocked#1')
  const published = await sender.publish(event)
  assert.equal(published.results.length, 1)
  assert.equal(published.results[0].outcome, 'sent')

  const sent = (await readJsonLines(invocationsFile)).filter(entry => entry.kind === 'send')
  assert.equal(sent.length, 1, 'the fake lark-cli executable really ran via ctx.subprocess')
  const send = sent[0]
  assert.equal(hostFlagValue(send.args, '--as'), 'bot')
  assert.equal(hostFlagValue(send.args, '--chat-id'), CHAT)
  assert.equal(hostFlagValue(send.args, '--msg-type'), 'interactive')
  assert.equal(hostFlagValue(send.args, '--content'), '-')
  assert.equal(send.args.includes('--markdown'), false, 'a card is not sent as Markdown text')
  const card = JSON.parse(send.stdin)
  assert.equal('zh_cn' in card, false, 'a card payload is not the post JSON envelope')
  assert.equal(card.header.title.content, '[Superagent needs a human] demo')
  const buttons = card.elements
    .filter(element => element.tag === 'action')
    .flatMap(element => element.actions ?? [])
  assert.equal(buttons.length, 3)
  assert.equal(buttons.every(button => button.value.kind === 'superagent-needs-human'), true)
  const actionId = buttons.find(button => button.value.choice === 'act').value.actionId
  assert.match(actionId, /^nh_[0-9a-f]{32}$/u)

  const stateAfterSend = await readState()
  const action = stateAfterSend.cardActions[actionId]
  assert.ok(action, 'the delivered card recorded its actionId -> feature / version / chat / semantics map')
  assert.equal(action.feature, FEATURE)
  assert.equal(action.stateVersion, event.stateVersion)
  assert.equal(action.chatId, CHAT)
  assert.equal(action.choiceSemantics.act.length > 10, true)
  assert.equal(action.consumed, undefined)

  // The operator clicks the "act" button: one NDJSON line on stdout.
  await appendFile(eventsFile, `${JSON.stringify(callbackEvent(actionId))}\n`, 'utf8')
  await waitFor(async () => (await controllerChoiceMessages(actionId)).length === 1, 'the controller choice message')
  const [choiceText] = await controllerChoiceMessages(actionId)
  assert.match(choiceText, /feature: demo/u)
  assert.match(choiceText, /ticket 01-first/u)
  assert.match(choiceText, /choice=act/u)
  assert.match(choiceText, new RegExp(`operator_id=${OPERATOR}`, 'u'))
  assert.match(choiceText, new RegExp(`event_id=${EVENT_ID}`, 'u'))
  assert.match(choiceText, /stateVersion=needs-human:card-host@blocked#1/u)
  assert.ok(choiceText.includes(action.choiceSemantics.act), 'the complete choice semantics reached the controller')

  await waitFor(
    async () => (await readJsonLines(invocationsFile)).some(entry => entry.kind === 'api'),
    'the delayed card update call',
  )
  const apiCalls = (await readJsonLines(invocationsFile)).filter(entry => entry.kind === 'api')
  assert.equal(apiCalls.length, 1)
  const api = apiCalls[0]
  assert.equal(api.args.includes('POST'), true)
  assert.equal(api.args.includes('/open-apis/interactive/v1/card/update'), true)
  assert.equal(hostFlagValue(api.args, '--as'), 'bot')
  assert.equal(hostFlagValue(api.args, '--data'), '-')
  const update = JSON.parse(api.stdin)
  assert.equal(update.token, CALLBACK_TOKEN)
  assert.deepEqual(update.card.open_ids, [OPERATOR])
  assert.match(update.card.elements[0].content, /Selected:/u)
  const updatedButtons = update.card.elements[1].actions
  assert.equal(updatedButtons.length, 3)
  assert.equal(updatedButtons.every(button => button.disabled === true), true, 'every button is disabled')
  assert.match(JSON.stringify(updatedButtons), /✓/u)

  await waitFor(async () => {
    const state = await readState()
    const consumed = state.cardActions[actionId].consumed
    return consumed?.injected === true && consumed?.cardUpdated === true
  }, 'the consumed action mapping')
  const consumed = (await readState()).cardActions[actionId].consumed
  assert.equal(consumed.eventId, EVENT_ID)
  assert.equal(consumed.operatorId, OPERATOR)
  assert.equal(consumed.choice, 'act')
  assert.equal(consumed.messageId, 'om_card_host_sent')
})

test('a duplicated callback and a reconnect replay never inject twice; Host dispose stops the consumer', async () => {
  const state = await readState()
  const [actionId] = Object.keys(state.cardActions)
  assert.ok(actionId, 'the previous test recorded one action')
  const before = (await controllerChoiceMessages(actionId)).length
  assert.equal(before, 1)

  // Duplicate the same NDJSON line: the persisted actionId / event_id claim
  // ignores it and never calls the controller prompt or the card update again.
  await appendFile(eventsFile, `${JSON.stringify(callbackEvent(actionId))}\n`, 'utf8')
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.equal((await controllerChoiceMessages(actionId)).length, 1, 'a repeated callback does not inject again')
  assert.equal(
    (await readJsonLines(invocationsFile)).filter(entry => entry.kind === 'api').length,
    1,
    'a repeated callback does not update the card again',
  )

  // Kill the persistent consumer child: the Host reconnects with backoff and
  // the fake executable replays its whole events file on the new attempt.
  const startsBefore = await lineCount(consumeStartsFile)
  const pidBefore = Number((await readText(consumePidFile)).trim())
  assert.ok(pidBefore > 0)
  process.kill(pidBefore, 'SIGTERM')
  await waitFor(async () => (await lineCount(consumeStartsFile)) > startsBefore, 'the reconnected consumer start')
  await waitFor(() => consumer.isReady(), 'the reconnected consumer ready marker')
  await new Promise(resolve => setTimeout(resolve, 600))

  assert.equal((await controllerChoiceMessages(actionId)).length, 1, 'a reconnect replay does not inject again')
  assert.equal(
    (await readJsonLines(invocationsFile)).filter(entry => entry.kind === 'api').length,
    1,
    'a reconnect replay does not update the card again',
  )
  const consumed = (await readState()).cardActions[actionId].consumed
  assert.equal(consumed?.injected, true)

  // Host dispose runs the plugin effect cleanup: the persistent child stops.
  const runningPid = Number((await readText(consumePidFile)).trim())
  await host.close()
  host = undefined
  await waitFor(() => {
    try {
      process.kill(runningPid, 0)
      return false
    } catch {
      return true
    }
  }, 'the card callback consumer child stopped on Host dispose', 8_000)
  assert.equal(consumer.state().stopped, true)
})
