import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  CONTROLLER_FEISHU_COMMAND_REPLY_KEY_PREFIX,
  controllerFeishuCommandReplyIdempotencyKey,
  createControllerFeishuCommandBridge,
} from '../src/controller-feishu-commands.js'
import type {
  ControllerFeishuCommandBridge,
  ControllerFeishuCommandExecution,
  ControllerFeishuCommandExecutor,
  ControllerFeishuCommandRequest,
  ControllerFeishuCommandsDeps,
} from '../src/controller-feishu-commands.js'
import {
  CONTROLLER_FEISHU_INBOUND_EVENT_TYPE,
  ControllerFeishuInboundDedupeStore,
  controllerFeishuReplyIdempotencyKey,
  createControllerFeishuChannel,
} from '../src/controller-feishu-channel.js'
import type {
  ControllerFeishuChannel,
  ControllerFeishuPromptRequest,
  ControllerFeishuReplyPart,
} from '../src/controller-feishu-channel.js'
import { ControllerFeishuBindingStore } from '../src/controller-feishu-binding.js'

const PROFILE = 'free-bot'
const BOT = 'ou_dedicated_bot'
const OWNER = 'ou_owner'
const CHAT = 'oc_owner_p2p'
const OTHER_CHAT = 'oc_other_p2p'
const SESSION = 'controller-session-1'
const NOW_MS = Date.parse('2026-12-30T01:02:03.000Z')
const NOW = new Date(NOW_MS).toISOString()

/* -------------------------------------------------------------------------- */
/* Harness                                                                     */
/* -------------------------------------------------------------------------- */

interface HarnessOptions {
  reply?: (part: ControllerFeishuReplyPart) => unknown
  binding?: ControllerFeishuCommandsDeps['binding']
}

interface Harness {
  dir: string
  channel: ControllerFeishuChannel
  bridge: ControllerFeishuCommandBridge
  bindingStore: ControllerFeishuBindingStore
  prompts: ControllerFeishuPromptRequest[]
  replies: ControllerFeishuReplyPart[]
  warnings: string[]
  calls: ControllerFeishuCommandRequest[]
  setExecute(handler: ControllerFeishuCommandExecutor): void
  close(): Promise<void>
}

async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'controller-feishu-commands-'))
  const bindingStore = new ControllerFeishuBindingStore(join(dir, 'controller-feishu-binding.json'))
  await bindingStore.bind({ chatId: CHAT, profile: PROFILE, botOpenId: BOT, source: 'manual', now: NOW })

  const prompts: ControllerFeishuPromptRequest[] = []
  const replies: ControllerFeishuReplyPart[] = []
  const warnings: string[] = []
  const calls: ControllerFeishuCommandRequest[] = []
  let requestCounter = 0

  const reply = (part: ControllerFeishuReplyPart): unknown => {
    if (options.reply !== undefined) return options.reply(part)
    replies.push(part)
    return undefined
  }

  const channel = createControllerFeishuChannel({
    bindingStore,
    profile: () => PROFILE,
    controllerSessionId: () => SESSION,
    prompt: async (request) => {
      prompts.push(request)
    },
    dedupeStore: new ControllerFeishuInboundDedupeStore(join(dir, 'controller-feishu-inbound.json')),
    now: () => NOW_MS,
    newRequestId: () => `req-${++requestCounter}`,
    warn: (message) => {
      warnings.push(message)
    },
    reply,
  })

  // The default seam screens like the real registry: every syntactically
  // valid candidate line is asked, and a line the registry does not admit
  // stays undefined (fall-through to the ordinary queue prompt).
  let executeImpl: ControllerFeishuCommandExecutor = async (request) => {
    calls.push(request)
    return undefined
  }

  const bridge = createControllerFeishuCommandBridge({
    execute: request => executeImpl(request),
    reply,
    channel,
    binding: options.binding ?? (() => channel.binding()),
    now: () => NOW_MS,
    warn: (message) => {
      warnings.push(message)
    },
  })
  channel.registerInboundTextHandler(inbound => bridge.handleInboundText(inbound))

  return {
    dir,
    channel,
    bridge,
    bindingStore,
    prompts,
    replies,
    warnings,
    calls,
    setExecute(handler: ControllerFeishuCommandExecutor): void {
      executeImpl = async (request) => {
        calls.push(request)
        return handler(request)
      }
    },
    close: () => rm(dir, { recursive: true, force: true }),
  }
}

function textEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: CONTROLLER_FEISHU_INBOUND_EVENT_TYPE,
    event_id: 'evt-default',
    message_id: 'om_default',
    chat_id: CHAT,
    chat_type: 'p2p',
    message_type: 'text',
    content: 'hello controller',
    sender_id: OWNER,
    sender_type: 'user',
    create_time: '1790000000000',
    ...overrides,
  }
}

function success(text?: string): ControllerFeishuCommandExecution {
  return { commandId: 'cmd-test', result: text === undefined ? { kind: 'success' } : { kind: 'success', text } }
}

/* -------------------------------------------------------------------------- */
/* Recognition, human command source and result reply                          */
/* -------------------------------------------------------------------------- */

test('a registered command runs through the DSH commands seam in the controller Session and its success text is replied once', async () => {
  const h = await createHarness()
  try {
    h.setExecute((request) => {
      assert.equal(request.sessionId, SESSION)
      assert.equal(request.line, '/superagent-authority {"action":"status"}')
      return success('authority status ok')
    })

    const line = '/superagent-authority {"action":"status"}'
    const outcome = await h.channel.handleEvent(textEvent({ message_id: 'om_cmd_success', content: line }))
    assert.equal(outcome.outcome, 'handled')

    assert.equal(h.calls.length, 1, 'the registry seam was called exactly once')
    assert.equal(h.calls[0]?.sessionId, SESSION, 'the command targets the current controller Session')
    assert.equal(h.calls[0]?.line, line, 'the exact human line reaches the commands service unchanged')
    assert.ok(h.calls[0]?.signal instanceof AbortSignal, 'the registry gets a real cancellation signal')
    assert.equal(h.prompts.length, 0, 'the command is never also injected as an ordinary human message')

    assert.equal(h.replies.length, 1)
    const reply = h.replies[0]
    assert.equal(reply?.chatId, CHAT)
    assert.equal(reply?.messageId, 'om_cmd_success')
    assert.equal(reply?.sessionId, SESSION)
    assert.equal(reply?.text, 'authority status ok')
    assert.equal(reply?.partIndex, 0)
    assert.equal(reply?.partCount, 1)
    assert.equal(reply?.format, 'text')
    assert.equal(reply?.idempotencyKey, controllerFeishuCommandReplyIdempotencyKey('om_cmd_success', 0))
    assert.ok(reply?.idempotencyKey.startsWith(`${CONTROLLER_FEISHU_COMMAND_REPLY_KEY_PREFIX}-`))
    assert.ok((reply?.idempotencyKey.length ?? 0) <= 50)
    assert.notEqual(
      reply?.idempotencyKey,
      controllerFeishuReplyIdempotencyKey('om_cmd_success', 0),
      'a command result key cannot collide with the final-answer key of the same message',
    )

    // The channel's durable message_id ledger still dedupes a redelivered event.
    const duplicate = await h.channel.handleEvent(textEvent({ message_id: 'om_cmd_success', content: line }))
    assert.equal(duplicate.outcome, 'ignored')
    if (duplicate.outcome === 'ignored') assert.equal(duplicate.reason, 'duplicate')
    assert.equal(h.calls.length, 1)
    assert.equal(h.replies.length, 1)
  } finally {
    await h.close()
  }
})

test('error results and throwing executions reply their text; a text-less success adds no message', async () => {
  const h = await createHarness()
  try {
    let call = 0
    h.setExecute(() => {
      call += 1
      if (call === 1) return success()
      if (call === 2) return { commandId: 'cmd-error', result: { kind: 'error', text: 'Run-authority command input must be valid JSON.' } }
      throw new Error('the authority store is unavailable')
    })

    const silent = await h.channel.handleEvent(textEvent({
      message_id: 'om_cmd_silent',
      content: '/superagent-authority {"action":"status"}',
    }))
    assert.equal(silent.outcome, 'handled')
    assert.equal(h.replies.length, 0, 'a success without text does not send an extra message')

    const errored = await h.channel.handleEvent(textEvent({
      message_id: 'om_cmd_error',
      content: '/superagent-authority not-json',
    }))
    assert.equal(errored.outcome, 'handled')
    assert.equal(h.replies.length, 1)
    assert.equal(h.replies[0]?.text, 'Run-authority command input must be valid JSON.')
    assert.equal(h.replies[0]?.messageId, 'om_cmd_error')
    assert.equal(h.replies[0]?.chatId, CHAT)

    const thrown = await h.channel.handleEvent(textEvent({
      message_id: 'om_cmd_throw',
      content: '/superagent-authority {"action":"status"}',
    }))
    assert.equal(thrown.outcome, 'handled')
    assert.equal(h.replies.length, 2)
    assert.equal(h.replies[1]?.text, 'the authority store is unavailable')
    assert.equal(h.prompts.length, 0, 'a recognized but failing command is not re-injected as a prompt')
  } finally {
    await h.close()
  }
})

test('a failing reply sender is warned once and the command is still not re-injected', async () => {
  const h = await createHarness({
    reply: () => {
      throw new Error('lark-cli im +messages-reply failed: exit code 1')
    },
  })
  try {
    h.setExecute(() => success('the result that could not be sent'))
    const outcome = await h.channel.handleEvent(textEvent({
      message_id: 'om_cmd_reply_fails',
      content: '/superagent-authority {"action":"status"}',
    }))
    assert.equal(outcome.outcome, 'handled')
    assert.equal(h.prompts.length, 0)
    assert.equal(h.replies.length, 0)
    assert.ok(h.warnings.some(message => /sending the command result/u.test(message)))
  } finally {
    await h.close()
  }
})

test('the registry alone decides: every admitted name is executed without a local command whitelist', async () => {
  const h = await createHarness()
  try {
    const admitted = new Set(['superagent-authority', 'superagent-workspace', 'superagent-run', 'invented-command'])
    const lines = [
      '/superagent-authority {"action":"status"}',
      '/superagent-workspace {"action":"list"}',
      '/superagent-run {"action":"stop"}',
      '/invented-command some input',
    ]
    h.setExecute((request) => {
      const name = request.line.slice(1).split(/\s/u, 1)[0] ?? ''
      if (!admitted.has(name)) return undefined
      return success(`${name} ok`)
    })

    for (let index = 0; index < lines.length; index += 1) {
      const outcome = await h.channel.handleEvent(textEvent({
        message_id: `om_registry_${index}`,
        content: lines[index] as string,
      }))
      assert.equal(outcome.outcome, 'handled', `the registry admitted ${lines[index]}`)
    }
    assert.deepEqual(h.calls.map(call => call.line), lines)
    assert.deepEqual(h.replies.map(part => part.text), [
      'superagent-authority ok',
      'superagent-workspace ok',
      'superagent-run ok',
      'invented-command ok',
    ])
    assert.equal(h.prompts.length, 0)

    // A syntactically valid name the registry does not admit falls through.
    const unknown = await h.channel.handleEvent(textEvent({
      message_id: 'om_registry_unknown',
      content: '/definitely-not-registered input',
    }))
    assert.equal(unknown.outcome, 'injected')
    assert.equal(h.prompts.length, 1)
  } finally {
    await h.close()
  }
})

/* -------------------------------------------------------------------------- */
/* Unknown / malformed slash fallback                                          */
/* -------------------------------------------------------------------------- */

test('plain text, malformed slash lines and unknown names fall through to the ordinary queue prompt', async () => {
  const h = await createHarness()
  try {
    const plain = await h.channel.handleEvent(textEvent({ message_id: 'om_plain', content: 'hello controller' }))
    assert.equal(plain.outcome, 'injected')
    assert.equal(h.calls.length, 0, 'ordinary text never reaches the commands service')

    const malformed = await h.channel.handleEvent(textEvent({ message_id: 'om_malformed', content: '/NotACommand hello' }))
    assert.equal(malformed.outcome, 'injected')
    assert.equal(h.calls.length, 0, 'a line DSH command syntax rejects never reaches the commands service')

    const unknown = await h.channel.handleEvent(textEvent({ message_id: 'om_unknown', content: '/unknown-command hello' }))
    assert.equal(unknown.outcome, 'injected')
    assert.equal(h.calls.length, 1, 'a syntactically valid slash line asks the registry')
    assert.equal(h.calls[0]?.line, '/unknown-command hello')
    assert.equal(h.replies.length, 0, 'an unknown command produces no result reply')
    assert.equal(h.prompts.length, 3)
    assert.deepEqual(h.prompts.at(-1)?.content, [{ type: 'text', text: '/unknown-command hello' }],
      'the unrecognized slash text is injected as an ordinary human message unchanged')
    if (unknown.outcome !== 'injected') return

    // The unused command-turn mark must not classify the next turn as Feishu.
    h.channel.observeSessionEvent(SESSION, { type: 'turn/start', data: { turn: 1 } })
    assert.equal(h.channel.isFeishuTurn(SESSION), false,
      'an unknown slash command leaves no pending Feishu turn mark')
    // The ordinary prompt path's own requestId origin still applies.
    h.channel.observeSessionEvent(SESSION, {
      type: 'user/message',
      data: { source: { kind: 'user', rpcId: unknown.requestId } },
    })
    assert.equal(h.channel.isFeishuTurn(SESSION), true)
    assert.equal(h.channel.feishuTurnOrigin(SESSION)?.messageId, 'om_unknown')
  } finally {
    await h.close()
  }
})

/* -------------------------------------------------------------------------- */
/* Feishu source marking for a command-triggered model turn                    */
/* -------------------------------------------------------------------------- */

test('a model turn a command starts is marked with the Feishu command origin', async () => {
  const h = await createHarness()
  try {
    h.setExecute(() => {
      // A command producer such as /plan <message> steers an idle controller
      // and opens its turn before the command execution settles.
      h.channel.observeSessionEvent(SESSION, { type: 'turn/start', data: { turn: 1 } })
      return success('Plan mode on.')
    })

    const outcome = await h.channel.handleEvent(textEvent({
      message_id: 'om_plan',
      content: '/plan ship the channel',
      sender_id: OWNER,
    }))
    assert.equal(outcome.outcome, 'handled')
    assert.equal(h.channel.isFeishuTurn(SESSION), true, 'the command-triggered turn is a Feishu turn')
    const origin = h.channel.feishuTurnOrigin(SESSION)
    assert.equal(origin?.messageId, 'om_plan')
    assert.equal(origin?.chatId, CHAT)
    assert.equal(origin?.messageType, 'text')
    assert.equal(origin?.senderId, OWNER)
    assert.equal(origin?.receivedAt, NOW)
    assert.equal(origin?.text, '/plan ship the channel')
    assert.equal(h.replies.length, 1)
    assert.equal(h.replies[0]?.text, 'Plan mode on.')

    h.channel.observeSessionEvent(SESSION, { type: 'turn/end', data: { turn: 1, reason: 'completed' } })
    assert.equal(h.channel.isFeishuTurn(SESSION), false)
    assert.equal(h.channel.lastFeishuTurnOrigin(SESSION)?.messageId, 'om_plan')
    // The mark covers exactly one turn: a later DSH-origin turn is not Feishu.
    h.channel.observeSessionEvent(SESSION, { type: 'turn/start', data: { turn: 2 } })
    assert.equal(h.channel.isFeishuTurn(SESSION), false)
  } finally {
    await h.close()
  }
})

test('a command that opens no turn clears its unused mark so a later DSH-origin turn is not Feishu', async () => {
  const h = await createHarness()
  try {
    h.setExecute(() => success('status ok'))
    const outcome = await h.channel.handleEvent(textEvent({
      message_id: 'om_no_turn',
      content: '/superagent-authority {"action":"status"}',
    }))
    assert.equal(outcome.outcome, 'handled')
    assert.equal(h.channel.isFeishuTurn(SESSION), false)
    h.channel.observeSessionEvent(SESSION, { type: 'turn/start', data: { turn: 1 } })
    assert.equal(h.channel.isFeishuTurn(SESSION), false,
      'the unused command mark was cleared; a DSH-origin turn is not attributed to Feishu')
    h.channel.observeSessionEvent(SESSION, { type: 'turn/end', data: { turn: 1, reason: 'completed' } })
  } finally {
    await h.close()
  }
})

test('a command sent while a Feishu turn is open keeps that turn\'s origin and adds no stale mark', async () => {
  const h = await createHarness()
  try {
    const injected = await h.channel.handleEvent(textEvent({ message_id: 'om_open_turn', content: 'hello' }))
    assert.equal(injected.outcome, 'injected')
    if (injected.outcome !== 'injected') return
    h.channel.observeSessionEvent(SESSION, { type: 'turn/start', data: { turn: 1 } })
    h.channel.observeSessionEvent(SESSION, {
      type: 'user/message',
      data: { source: { kind: 'user', rpcId: injected.requestId } },
    })
    assert.equal(h.channel.feishuTurnOrigin(SESSION)?.messageId, 'om_open_turn')

    h.setExecute(() => success('status ok'))
    const outcome = await h.channel.handleEvent(textEvent({
      message_id: 'om_command_while_open',
      content: '/superagent-authority {"action":"status"}',
    }))
    assert.equal(outcome.outcome, 'handled')
    assert.equal(h.channel.feishuTurnOrigin(SESSION)?.messageId, 'om_open_turn',
      'the open Feishu turn keeps its own origin')
    assert.equal(h.replies.length, 1)

    h.channel.observeSessionEvent(SESSION, { type: 'turn/end', data: { turn: 1 } })
    assert.equal(h.channel.isFeishuTurn(SESSION), false)
    h.channel.observeSessionEvent(SESSION, { type: 'turn/start', data: { turn: 2 } })
    assert.equal(h.channel.isFeishuTurn(SESSION), false, 'the command added no stale next-turn mark')
  } finally {
    await h.close()
  }
})

/* -------------------------------------------------------------------------- */
/* Result presentation                                                         */
/* -------------------------------------------------------------------------- */

test('a long success text is split into parts with command-specific idempotency keys and markdown uses a post', async () => {
  const h = await createHarness()
  try {
    const long = `${'x'.repeat(3500)}\nsecond line`
    h.setExecute(() => success(long))
    const outcome = await h.channel.handleEvent(textEvent({
      message_id: 'om_long',
      content: '/superagent-authority {"action":"status"}',
    }))
    assert.equal(outcome.outcome, 'handled')
    assert.equal(h.replies.length, 2)
    assert.deepEqual(h.replies.map(part => part.partIndex), [0, 1])
    assert.deepEqual(h.replies.map(part => part.partCount), [2, 2])
    assert.equal(h.replies[0]?.text.length, 3500)
    assert.equal(h.replies[1]?.text, 'second line')
    for (const [index, part] of h.replies.entries()) {
      assert.equal(part.idempotencyKey, controllerFeishuCommandReplyIdempotencyKey('om_long', index))
      assert.ok(part.idempotencyKey.length <= 50)
    }
    assert.notEqual(h.replies[0]?.idempotencyKey, h.replies[1]?.idempotencyKey)

    h.setExecute(() => success('**authority** is active'))
    await h.channel.handleEvent(textEvent({
      message_id: 'om_markdown',
      content: '/superagent-authority {"action":"status"}',
    }))
    assert.equal(h.replies.length, 3)
    assert.equal(h.replies[2]?.format, 'post')
    assert.equal(h.replies[2]?.text, '**authority** is active')
  } finally {
    await h.close()
  }
})

/* -------------------------------------------------------------------------- */
/* Bound p2p owner only                                                        */
/* -------------------------------------------------------------------------- */

test('only the bound p2p owner input reaches the command bridge', async () => {
  const h = await createHarness()
  try {
    h.setExecute(() => success('ok'))
    const content = '/superagent-authority {"action":"status"}'

    await h.channel.handleEvent(textEvent({ message_id: 'om_group', content, chat_type: 'group' }))
    await h.channel.handleEvent(textEvent({ message_id: 'om_other_chat', content, chat_id: OTHER_CHAT }))
    await h.channel.handleEvent(textEvent({ message_id: 'om_bot_sender', content, sender_type: 'bot' }))
    assert.equal(h.calls.length, 0, 'no command outside the bound p2p owner input is executed')
    assert.equal(h.prompts.length, 0)
    assert.equal(h.replies.length, 0)

    // The bridge also re-reads the binding: with no usable binding it declines
    // the command and lets the channel's own prompt path handle the text.
    const unbound = await createHarness({ binding: async () => undefined })
    try {
      unbound.setExecute(() => success('must not run'))
      const outcome = await unbound.channel.handleEvent(textEvent({
        message_id: 'om_bridge_unbound',
        content,
      }))
      assert.equal(outcome.outcome, 'injected')
      assert.equal(unbound.calls.length, 0, 'the bridge refuses a command without a current binding')
      assert.equal(unbound.replies.length, 0)
    } finally {
      await unbound.close()
    }
  } finally {
    await h.close()
  }
})
