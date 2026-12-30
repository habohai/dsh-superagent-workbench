/**
 * Real Host acceptance for controller-feishu-channel/11.
 *
 * A fake `lark-cli` executable and the real `ctx.commands` registry prove
 * the human slash-command loop over the real bound-p2p inbound channel:
 *
 *   im.message.receive_v1 (the bound controller p2p)
 *   -> the channel's inbound-text extension point
 *   -> the real `commands` service (registry lookup, no local name list)
 *   -> a `command/run` record whose source is the human command source
 *      (`{ kind: 'user' }`) and a `command/done` success / error result
 *   -> the success / error text replied to the exact Feishu message
 *
 * An unknown slash line is not admitted by the registry and falls through to
 * the channel's ordinary queue prompt unchanged. A command that starts a real
 * model turn (`/plan <message>`-style follow-up) marks that turn as
 * Feishu-originated, so the `isFeishuTurn` gate tickets 08 / 10 use sees it;
 * a command that starts no turn leaves no pending mark for a later
 * DSH-origin turn.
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
const BOT_OPEN_ID = 'ou_commands_host_bot'
const OWNER = 'ou_commands_host_owner'
const CHAT = 'oc_commands_host_p2p'
const OTHER_CHAT = 'oc_commands_host_other'
const CONTROLLER_SESSION = 'controller-feishu-commands-host-controller'
const FEATURE = 'demo'
const NOW = '2026-12-30T00:00:00.000Z'
const EVENT_TYPE = 'im.message.receive_v1'

let host
let ctx
let channel
let workspace
let dataDir
let controlDir
let eventsFile
let invocationsFile
let adapterDispose
let controllerHandle

/** The scripted adapter blocks every ordinary model step on a gate. */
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

/** Every `im +messages-reply` the fake lark-cli received, in invocation order. */
async function replyInvocations() {
  return (await readJsonLines(invocationsFile))
    .filter(entry => entry.kind === 'other' && entry.args.includes('+messages-reply'))
}

/** The hand-picked "received / working on it" reaction emoji set. */
const ALLOWED_REACTIONS = ['OnIt', 'OK', 'THUMBSUP', 'CheckMark', 'OneSecond', 'Typing', 'Get', 'SMILE']

/** Every `im reactions create` the fake lark-cli received, in invocation order. */
async function reactionInvocations() {
  return (await readJsonLines(invocationsFile))
    .filter(entry => entry.kind === 'other' && entry.args.includes('reactions') && entry.args.includes('create'))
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

/** The real controller Session events, read through the Host session query. */
async function controllerEvents() {
  return (await ctx.sessionQuery.readSession(CONTROLLER_SESSION)).events
}

async function commandRuns() {
  return (await controllerEvents()).filter(event => event.type === 'command/run')
}

async function commandDones() {
  return (await controllerEvents()).filter(event => event.type === 'command/done')
}

/** The text of every real human prompt in the controller Session. */
async function controllerUserMessageTexts() {
  const snapshot = await ctx.sessionQuery.readSession(CONTROLLER_SESSION)
  return snapshot.events
    .filter(event => event.type === 'user/message' && event.data?.source?.kind === 'user')
    .map((event) => {
      const content = event.data?.content
      if (typeof content === 'string') return content
      if (!Array.isArray(content)) return ''
      return content.filter(block => block?.type === 'text').map(block => block.text).join('')
    })
}

function waitForGate(count) {
  return waitFor(() => gateCount >= count, `the scripted model call #${count}`)
}

function releaseGate() {
  const resolve = gates.shift()
  assert.ok(resolve, 'a blocked model call is waiting for release')
  resolve()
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

async function appendEvent(event) {
  await appendFile(eventsFile, `${JSON.stringify(event)}\n`, 'utf8')
}

before(async () => {
  host = await openRealHost()
  ctx = host.ctx

  workspace = join(host.home, 'controller-feishu-commands-workspace')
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
        title: 'Controller Feishu Commands Host',
        initEligible: false,
        origin: 'imported',
        planningSessionId: 'controller-feishu-commands-host-domain-lead',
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

  const bindingFile = join(dataDir, 'controller-feishu-binding.json')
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

  controlDir = await mkdtemp(join(host.home, 'fake-lark-commands-control-'))
  invocationsFile = join(controlDir, 'invocations.jsonl')
  eventsFile = join(controlDir, `events.ndjson.${EVENT_TYPE}`)
  await writeFile(eventsFile, '', 'utf8')

  const scriptPath = join(controlDir, 'lark-cli.mjs')
  const script = [
    '#!/usr/bin/env node',
    "import { appendFileSync, readFileSync } from 'node:fs'",
    `const DIR = ${JSON.stringify(controlDir)}`,
    "const LOG = DIR + '/invocations.jsonl'",
    'const args = process.argv.slice(2)',
    "const log = entry => appendFileSync(LOG, JSON.stringify(entry) + '\\n')",
    "const consume = args.includes('event') && args.includes('consume')",
    "const eventKey = consume ? args[args.indexOf('consume') + 1] : undefined",
    'if (consume) {',
    "  log({ kind: 'consume-start', pid: process.pid, eventKey, args })",
    "  process.on('SIGTERM', () => process.exit(0))",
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
    "  process.stdout.write(JSON.stringify({ ok: true }))",
    '}',
  ].join('\n') + '\n'
  await writeFile(scriptPath, script, 'utf8')
  await chmod(scriptPath, 0o755)

  // A real fake-model adapter lets the controller Session run a command-
  // triggered turn. Every ordinary model step blocks until the test releases
  // it, so the turn's origin can be inspected while it is still open.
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

test('a real human /superagent-authority command from the bound p2p executes in the controller and its success text is replied', async () => {
  const line = '/superagent-authority {"action":"status"}'
  const runBaseline = (await commandRuns()).length
  const doneBaseline = (await commandDones()).length
  const replyBaseline = (await replyInvocations()).length

  await appendEvent(textEvent('om_host_authority_status', line))

  await waitFor(async () => (await commandRuns()).length > runBaseline, 'the real command/run record')
  await waitFor(async () => (await commandDones()).length > doneBaseline, 'the real command/done record')
  await waitFor(async () => (await replyInvocations()).length > replyBaseline, 'the real command result reply')

  const run = (await commandRuns()).at(-1)
  assert.equal(run?.data?.name, 'superagent-authority')
  assert.equal(run?.data?.source?.kind, 'user', 'the command record carries the human command source')
  assert.equal(run?.data?.args, ' {"action":"status"}', 'the human line after the name is the recorded raw input')

  const done = (await commandDones()).at(-1)
  assert.equal(done?.data?.commandId, run?.data?.commandId, 'command/run and command/done pair on one commandId')
  assert.equal(done?.data?.kind, 'success')
  assert.ok(typeof done?.data?.text === 'string' && done.data.text.length > 0)

  const reply = (await replyInvocations()).at(-1)
  assert.equal(hostFlagValue(reply.args, '--message-id'), 'om_host_authority_status')
  assert.equal(hostFlagValue(reply.args, '--as'), 'bot')
  assert.equal(hostFlagValue(reply.args, '--profile'), PROFILE)
  assert.ok(reply.args.includes('+messages-reply'), 'the command result uses Feishu reply semantics')
  assert.equal(reply.stdin, done.data.text.trim(), 'the exact success text is replied to the chat')
  const key = hostFlagValue(reply.args, '--idempotency-key')
  assert.ok(typeof key === 'string' && key.startsWith('sa-fc-') && key.length <= 50,
    'the command result uses its own command idempotency-key namespace')

  // Ticket 17: the slash-command message itself is acknowledged with a
  // reaction, before the command is dispatched, and not with a message.
  await waitFor(
    async () => (await reactionInvocations())
      .some(entry => hostFlagValue(entry.args, '--message-id') === 'om_host_authority_status'),
    'the slash command reaction acknowledgement',
  )
  const commandReactions = (await reactionInvocations())
    .filter(entry => hostFlagValue(entry.args, '--message-id') === 'om_host_authority_status')
  assert.equal(commandReactions.length, 1, 'the command message is acknowledged exactly once')
  const commandReaction = commandReactions[0]
  assert.equal(hostFlagValue(commandReaction.args, '--as'), 'bot')
  assert.equal(hostFlagValue(commandReaction.args, '--profile'), PROFILE)
  assert.ok(ALLOWED_REACTIONS.includes(reactionEmoji(commandReaction)),
    `the ${String(reactionEmoji(commandReaction))} emoji belongs to the acknowledgement set`)
  assert.equal(commandReaction.args.includes('+messages-reply'), false,
    'the acknowledgement is a reaction, not a reply')

  const messages = await controllerUserMessageTexts()
  assert.equal(messages.includes(line), false, 'the command is never also injected as a human message')
  assert.equal(channel.isFeishuTurn(CONTROLLER_SESSION), false, 'this command started no model turn')

  // A redelivered message_id is still deduped: no second command/run and no
  // second reaction acknowledgement.
  const runCount = (await commandRuns()).length
  const reactionCount = (await reactionInvocations()).length
  await appendEvent(textEvent('om_host_authority_status', line))
  await pause(300)
  assert.equal((await commandRuns()).length, runCount, 'a redelivered command message adds no second execution')
  assert.equal((await reactionInvocations()).length, reactionCount,
    'a redelivered command message is not acknowledged twice')
})

test('a DSH-origin turn after a command that opened no turn is not attributed to Feishu', async () => {
  const gateBefore = gateCount
  controllerHandle.agent.followup({
    id: `host-dsh-origin-after-command-${Date.now()}`,
    role: 'user',
    content: [{ type: 'text', text: 'a DSH-origin prompt after a command' }],
    source: { kind: 'user' },
  })
  await waitFor(() => gateCount > gateBefore, 'the DSH-origin model step')
  assert.equal(channel.isFeishuTurn(CONTROLLER_SESSION), false,
    'the command that started no turn left no pending Feishu mark behind')
  releaseGate()
  await controllerHandle.agent.whenIdle()
  await channel.whenRepliesSettled()
  assert.equal((await controllerUserMessageTexts()).at(-1), 'a DSH-origin prompt after a command')
})

test('a real command error result is replied to the same private chat and is not re-injected', async () => {
  const doneBaseline = (await commandDones()).length
  const replyBaseline = (await replyInvocations()).length
  const line = '/superagent-authority not-json'

  await appendEvent(textEvent('om_host_authority_error', line))

  await waitFor(async () => (await commandDones()).length > doneBaseline, 'the failed command/done record')
  await waitFor(async () => (await replyInvocations()).length > replyBaseline, 'the real command error reply')

  const done = (await commandDones()).at(-1)
  assert.equal(done?.data?.kind, 'error')
  assert.match(done?.data?.text ?? '', /valid JSON/u)

  const reply = (await replyInvocations()).at(-1)
  assert.equal(hostFlagValue(reply.args, '--message-id'), 'om_host_authority_error')
  assert.equal(reply.stdin, done.data.text.trim(), 'the exact error text is replied to the chat')
  assert.equal((await controllerUserMessageTexts()).includes(line), false,
    'an error result is not also injected as a human message')

  // A command that fails still had its message acknowledged on receipt.
  await waitFor(
    async () => (await reactionInvocations())
      .some(entry => hostFlagValue(entry.args, '--message-id') === 'om_host_authority_error'),
    'the failed command reaction acknowledgement',
  )
})

test('an unknown slash text from the bound p2p falls back to an ordinary human prompt in the controller', async () => {
  const gateBefore = gateCount
  const line = '/host-unknown-command hello'

  await appendEvent(textEvent('om_host_unknown', line))

  await waitForGate(gateBefore + 1)
  assert.equal(channel.isFeishuTurn(CONTROLLER_SESSION), true, 'the fallback ordinary prompt is a Feishu turn')
  assert.equal(channel.feishuTurnOrigin(CONTROLLER_SESSION)?.messageId, 'om_host_unknown')
  assert.equal((await controllerUserMessageTexts()).at(-1), line,
    'the unrecognized slash text is injected as an ordinary human message unchanged')
  assert.equal((await commandRuns()).some(run => run.data?.name === 'host-unknown-command'), false,
    'an unknown name never becomes a command record')

  releaseGate()
  await waitFor(() => channel.isFeishuTurn(CONTROLLER_SESSION) === false, 'the fallback turn to close')
  await channel.whenRepliesSettled()
  await controllerHandle.agent.whenIdle()
})

test('a human skill command (/workspace-dispatch) still works from the bound p2p through the ordinary prompt path', async () => {
  // DSH exposes /workspace-dispatch as a human-invocable skill, not a
  // commands-registry definition: the registry does not admit it, so it
  // falls through to the ordinary prompt and the real skill invocation the
  // pre-step injects. This is the same behaviour DSH has without Feishu.
  const gateBefore = gateCount
  const line = '/workspace-dispatch Controller Feishu Commands Host.demo'
  await appendEvent(textEvent('om_host_skill_command', line))

  await waitForGate(gateBefore + 1)
  assert.equal(channel.isFeishuTurn(CONTROLLER_SESSION), true)
  assert.equal((await controllerUserMessageTexts()).at(-1), line)
  assert.ok((await controllerEvents()).some(event => event.type === 'user/message'
    && event.data?.source?.kind === 'skill-invocation'
    && event.data?.source?.name === 'workspace-dispatch'),
  'the real Host injected the workspace-dispatch skill instructions for the Feishu prompt')
  assert.equal((await commandRuns()).some(run => run.data?.name === 'workspace-dispatch'), false,
    'workspace-dispatch is a skill invocation, not a commands-registry entry')

  releaseGate()
  await waitFor(() => channel.isFeishuTurn(CONTROLLER_SESSION) === false, 'the skill-command turn to close')
  await channel.whenRepliesSettled()
  await controllerHandle.agent.whenIdle()
})

test('a command-triggered model turn is Feishu-originated for the native question/approval gates and its answer is replied with its own key', async () => {
  const dispose = ctx.commands.register({
    name: 'feishu-host-command-turn',
    description: 'Start a controller model turn from a real human command',
    handler: (invocation) => {
      invocation.agent.followup({
        id: `host-command-triggered-turn-${Date.now()}`,
        role: 'user',
        content: [{ type: 'text', text: 'command-triggered model turn' }],
        source: { kind: 'user' },
      })
      return { kind: 'success', text: 'turn requested' }
    },
  })
  try {
    answerQueue.push('the command-triggered final answer')
    const replyBaseline = (await replyInvocations()).length
    const gateBefore = gateCount

    await appendEvent(textEvent('om_host_command_turn', '/feishu-host-command-turn'))

    await waitForGate(gateBefore + 1)
    assert.equal(channel.isFeishuTurn(CONTROLLER_SESSION), true,
      'the command-triggered model turn is Feishu-originated; tickets 08 / 10 bridge its questions and approvals')
    const origin = channel.feishuTurnOrigin(CONTROLLER_SESSION)
    assert.equal(origin?.messageId, 'om_host_command_turn')
    assert.equal(origin?.chatId, CHAT)
    assert.equal(origin?.text, '/feishu-host-command-turn')
    const run = (await commandRuns()).filter(entry => entry.data?.name === 'feishu-host-command-turn').at(-1)
    assert.equal(run?.data?.source?.kind, 'user', 'the command-triggered turn still has the human command source')

    releaseGate()
    await waitFor(() => channel.isFeishuTurn(CONTROLLER_SESSION) === false, 'the command-triggered turn to close')
    await channel.whenRepliesSettled()
    await controllerHandle.agent.whenIdle()
    await waitFor(async () => (await replyInvocations()).length >= replyBaseline + 2,
      'the command result reply and the turn final-answer reply')

    const replies = (await replyInvocations()).slice(replyBaseline)
      .filter(entry => hostFlagValue(entry.args, '--message-id') === 'om_host_command_turn')
    assert.deepEqual(replies.map(entry => entry.stdin).sort(), [
      'the command-triggered final answer',
      'turn requested',
    ].sort(), 'both the command result and the final answer of its turn reach the chat')
    const keys = replies.map(entry => hostFlagValue(entry.args, '--idempotency-key'))
    assert.equal(new Set(keys).size, 2, 'the result and the final answer use different idempotency keys')
    assert.ok(keys.some(key => typeof key === 'string' && key.startsWith('sa-fc-')))
    assert.ok(keys.some(key => typeof key === 'string' && key.startsWith('sa-fr-')))

    // The mark covers exactly the command-triggered turn: a later DSH-origin
    // turn is not attributed to Feishu.
    const nextGate = gateCount
    controllerHandle.agent.followup({
      id: `host-dsh-origin-after-command-turn-${Date.now()}`,
      role: 'user',
      content: [{ type: 'text', text: 'a DSH-origin turn after the command turn' }],
      source: { kind: 'user' },
    })
    await waitForGate(nextGate + 1)
    assert.equal(channel.isFeishuTurn(CONTROLLER_SESSION), false,
      'the command mark is one-shot and is not left for a following DSH-origin turn')
    releaseGate()
    await controllerHandle.agent.whenIdle()
    await channel.whenRepliesSettled()
  } finally {
    dispose()
  }
})
