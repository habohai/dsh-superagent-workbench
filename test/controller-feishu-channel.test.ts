import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import {
  CONTROLLER_FEISHU_INBOUND_CONSUMER_READY_MARKER,
  CONTROLLER_FEISHU_INBOUND_EVENT_TYPE,
  CONTROLLER_FEISHU_INBOUND_REACTION_EMOJIS,
  CONTROLLER_FEISHU_REPLY_CHUNK_LIMIT,
  CONTROLLER_FEISHU_SERVICE_NAME,
  ControllerFeishuAssistantAnswers,
  ControllerFeishuInboundDedupeStore,
  ControllerFeishuTurnOrigins,
  controllerFeishuReplyFormat,
  controllerFeishuReplyIdempotencyKey,
  createControllerFeishuChannel,
  createControllerFeishuMessageConsumer,
  createControllerFeishuReactionSender,
  createControllerFeishuReplySender,
  parseControllerFeishuInboundMessage,
  pickControllerFeishuInboundReactionEmoji,
  splitControllerFeishuReply,
} from '../src/controller-feishu-channel.js'
import type {
  ControllerFeishuConsumerSubprocessRuntime,
  ControllerFeishuInboundReactionEmoji,
  ControllerFeishuInboundText,
  ControllerFeishuPromptRequest,
  ControllerFeishuReactionRequest,
  ControllerFeishuReactionSender,
  ControllerFeishuReactionSubprocessRuntime,
  ControllerFeishuReplyPart,
  ControllerFeishuReplySender,
  ControllerFeishuReplySubprocessRuntime,
} from '../src/controller-feishu-channel.js'
import { ControllerFeishuBindingStore } from '../src/controller-feishu-binding.js'
import {
  ControllerFeishuAttachmentError,
  controllerFeishuAttachmentFailureIdempotencyKey,
  controllerFeishuImageMediaType,
  controllerFeishuInboundAttachments,
  createControllerFeishuAttachmentDownloader,
} from '../src/controller-feishu-attachments.js'
import type {
  ControllerFeishuAttachmentDownloader,
  ControllerFeishuAttachmentHost,
  ControllerFeishuAttachmentDownloadRequest,
  ControllerFeishuAttachmentSubprocessRuntime,
} from '../src/controller-feishu-attachments.js'

const PROFILE = 'free-bot'
const OTHER_PROFILE = 'other-bot'
const BOT = 'ou_dedicated_bot'
const OWNER = 'ou_owner'
const CHAT = 'oc_owner_p2p'
const OTHER_CHAT = 'oc_other_chat'
const SESSION = 'controller-session-1'
const NOW_MS = Date.parse('2026-12-30T01:02:03.000Z')
const NOW = new Date(NOW_MS).toISOString()

/* -------------------------------------------------------------------------- */
/* Fake subprocess for the persistent consumer                                 */
/* -------------------------------------------------------------------------- */

interface FakeAttempt {
  spec: {
    argv: readonly string[]
    cwd: string
    stdio: { stdin: string; stdout: string; stderr: string }
    signal?: AbortSignal
    env?: NodeJS.ProcessEnv
    graceMs: number
  }
  stdout: PassThrough
  stderr: PassThrough
  stdin: PassThrough
  terminated: boolean
  finish: (exitCode?: number) => void
}

function fakeConsumerSubprocess(options: { throwOnSpawn?: boolean } = {}): {
  runtime: ControllerFeishuConsumerSubprocessRuntime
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
  return {
    runtime: runtime as unknown as ControllerFeishuConsumerSubprocessRuntime,
    attempts,
    spawnCount: () => spawnCount,
  }
}

function pause(ms = 20): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/* -------------------------------------------------------------------------- */
/* Channel harness                                                             */
/* -------------------------------------------------------------------------- */

interface HarnessOptions {
  profile?: string
  bound?: boolean
  boundProfile?: string
  chatId?: string
  controllerSessionId?: string | null
  subprocess?: ControllerFeishuConsumerSubprocessRuntime
  reconnectBaseMs?: number
  reconnectMaxMs?: number
  reply?: ControllerFeishuReplySender
  reaction?: ControllerFeishuReactionSender
  pickReactionEmoji?: () => ControllerFeishuInboundReactionEmoji
  prompt?: (request: ControllerFeishuPromptRequest) => Promise<void>
  downloadAttachment?: ControllerFeishuAttachmentDownloader
  attachmentHost?: ControllerFeishuAttachmentHost
}

interface Harness {
  dir: string
  channel: ReturnType<typeof createControllerFeishuChannel>
  prompts: ControllerFeishuPromptRequest[]
  warnings: string[]
  replies: ControllerFeishuReplyPart[]
  reactions: ControllerFeishuReactionRequest[]
  dedupeStore: ControllerFeishuInboundDedupeStore
  bindingStore: ControllerFeishuBindingStore
  close: () => Promise<void>
}

async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'controller-feishu-channel-'))
  const bindingStore = new ControllerFeishuBindingStore(join(dir, 'controller-feishu-binding.json'))
  if (options.bound !== false) {
    await bindingStore.bind({
      chatId: options.chatId ?? CHAT,
      profile: options.boundProfile ?? PROFILE,
      botOpenId: BOT,
      source: 'manual',
      now: NOW,
    })
  }
  const dedupeStore = new ControllerFeishuInboundDedupeStore(join(dir, 'controller-feishu-inbound.json'))
  const prompts: ControllerFeishuPromptRequest[] = []
  const warnings: string[] = []
  const replies: ControllerFeishuReplyPart[] = []
  const reactions: ControllerFeishuReactionRequest[] = []
  let requestCounter = 0
  const channel = createControllerFeishuChannel({
    bindingStore,
    profile: () => options.profile ?? PROFILE,
    controllerSessionId: () => options.controllerSessionId === null ? undefined : (options.controllerSessionId ?? SESSION),
    prompt: options.prompt ?? (async (request) => {
      prompts.push(request)
    }),
    dedupeStore,
    ...(options.subprocess === undefined ? {} : { subprocess: options.subprocess }),
    ...(options.downloadAttachment === undefined ? {} : { downloadAttachment: options.downloadAttachment }),
    ...(options.attachmentHost === undefined ? {} : { attachmentHost: options.attachmentHost }),
    now: () => NOW_MS,
    newRequestId: () => `req-${++requestCounter}`,
    ...(options.reconnectBaseMs === undefined ? {} : { reconnectBaseMs: options.reconnectBaseMs }),
    ...(options.reconnectMaxMs === undefined ? {} : { reconnectMaxMs: options.reconnectMaxMs }),
    warn: (message) => {
      warnings.push(message)
    },
    reply: options.reply ?? ((part) => {
      replies.push(part)
    }),
    reaction: options.reaction ?? ((request) => {
      reactions.push(request)
    }),
    ...(options.pickReactionEmoji === undefined ? {} : { pickReactionEmoji: options.pickReactionEmoji }),
  })
  return {
    dir,
    channel,
    prompts,
    warnings,
    replies,
    reactions,
    dedupeStore,
    bindingStore,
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

/* -------------------------------------------------------------------------- */
/* Parsing                                                                     */
/* -------------------------------------------------------------------------- */

test('parse accepts the flat lark-cli event and the raw Feishu V2 envelope; text and post flatten to text', () => {
  const flat = parseControllerFeishuInboundMessage(textEvent({ message_id: 'om_flat', content: 'hello from lark-cli' }))
  assert.equal(flat.ok, true)
  if (flat.ok) {
    assert.equal(flat.message.messageId, 'om_flat')
    assert.equal(flat.message.chatId, CHAT)
    assert.equal(flat.message.chatType, 'p2p')
    assert.equal(flat.message.messageType, 'text')
    assert.equal(flat.message.text, 'hello from lark-cli')
    assert.equal(flat.message.senderId, OWNER)
    assert.equal(flat.message.senderType, 'user')
    assert.equal(flat.message.eventId, 'evt-default')
  }

  const flatPost = parseControllerFeishuInboundMessage(textEvent({
    message_id: 'om_flat_post',
    message_type: 'post',
    content: 'A post title\nfirst paragraph\nsecond paragraph',
  }))
  assert.equal(flatPost.ok, true)
  if (flatPost.ok) assert.equal(flatPost.message.text, 'A post title\nfirst paragraph\nsecond paragraph')

  const v2 = parseControllerFeishuInboundMessage({
    schema: '2.0',
    header: { event_id: 'evt-v2', event_type: 'im.message.receive_v1', create_time: '1790000000000' },
    event: {
      sender: { sender_id: { open_id: OWNER }, sender_type: 'user' },
      message: {
        message_id: 'om_v2',
        chat_id: CHAT,
        chat_type: 'p2p',
        message_type: 'post',
        content: JSON.stringify({
          zh_cn: {
            title: 'Post title',
            content: [
              [{ tag: 'text', text: 'first ' }, { tag: 'text', text: 'line' }],
              [{ tag: 'at', user_name: 'Owner' }, { tag: 'text', text: ' second line' }],
              [{ tag: 'img', image_key: 'img_1' }],
            ],
          },
        }),
      },
    },
  })
  assert.equal(v2.ok, true)
  if (v2.ok) {
    assert.equal(v2.message.messageId, 'om_v2')
    assert.equal(v2.message.messageType, 'post')
    assert.equal(v2.message.chatType, 'p2p')
    assert.equal(v2.message.senderId, OWNER)
    assert.equal(v2.message.senderType, 'user')
    assert.equal(v2.message.eventId, 'evt-v2')
    assert.equal(v2.message.text, 'Post title\nfirst line\n@Owner second line')
  }

  assert.equal(parseControllerFeishuInboundMessage({ type: 'card.action.trigger' }).ok, false)
  assert.equal(parseControllerFeishuInboundMessage({ type: 'im.message.receive_v1', chat_id: CHAT }).ok, false,
    'a message without message_id is refused')
  assert.equal(parseControllerFeishuInboundMessage({ type: 'im.message.receive_v1', message_id: 'om_x' }).ok, false,
    'a message without chat_id is refused')
  assert.equal(parseControllerFeishuInboundMessage('not an object').ok, false)
})

/* -------------------------------------------------------------------------- */
/* Startup conditions                                                          */
/* -------------------------------------------------------------------------- */

test('the consumer starts only when the dedicated profile is configured and a controller binding exists', async () => {
  const noProfile = await createHarness({ profile: '', subprocess: fakeConsumerSubprocess().runtime })
  try {
    assert.equal(await noProfile.channel.start(), false, 'an empty profile never starts the consumer')
    assert.equal(noProfile.channel.isReady(), false)
    const state = await noProfile.channel.state()
    assert.equal(state.status, 'profile-unconfigured')
    assert.equal(state.configured, false)
    assert.equal(state.bound, false)
    assert.equal(state.consumer.started, false)
  } finally {
    await noProfile.close()
  }

  const unboundFake = fakeConsumerSubprocess()
  const unbound = await createHarness({ bound: false, subprocess: unboundFake.runtime })
  try {
    assert.equal(await unbound.channel.start(), false, 'no binding never starts the consumer')
    assert.equal(unboundFake.spawnCount(), 0)
    const state = await unbound.channel.state()
    assert.equal(state.status, 'unbound')
    assert.equal(state.configured, true)
    assert.equal(state.bound, false)
    assert.equal(unbound.channel.isReady(), false)
  } finally {
    await unbound.close()
  }

  const otherProfile = await createHarness({ boundProfile: OTHER_PROFILE, subprocess: fakeConsumerSubprocess().runtime })
  try {
    assert.equal(await otherProfile.channel.start(), false, 'a binding of another profile is not usable')
    assert.equal((await otherProfile.channel.state()).status, 'unbound')
    assert.equal(await otherProfile.channel.binding(), undefined)
  } finally {
    await otherProfile.close()
  }

  const fake = fakeConsumerSubprocess()
  const bound = await createHarness({ subprocess: fake.runtime })
  try {
    assert.equal(await bound.channel.start(), true)
    assert.equal(fake.attempts.length, 1)
    const argv = fake.attempts[0].spec.argv
    assert.equal(argv.includes('event'), true)
    assert.equal(argv.includes('consume'), true)
    assert.equal(argv.includes(CONTROLLER_FEISHU_INBOUND_EVENT_TYPE), true)
    assert.equal(argv.includes('card.action.trigger'), false, 'the existing card callback EventKey is untouched')
    assert.equal(argv[argv.indexOf('--as') + 1], 'bot')
    assert.equal(argv[argv.indexOf('--profile') + 1], PROFILE)
    assert.equal(fake.attempts[0].spec.stdio.stdin, 'pipe')
    assert.equal(fake.attempts[0].spec.stdio.stdout, 'pipe')
    assert.equal(fake.attempts[0].spec.stdio.stderr, 'pipe')

    assert.equal((await bound.channel.state()).status, 'starting')
    fake.attempts[0].stderr.write(`${CONTROLLER_FEISHU_INBOUND_CONSUMER_READY_MARKER}\n`)
    await pause()
    assert.equal(bound.channel.isReady(), true)
    assert.equal((await bound.channel.state()).status, 'ready')
    assert.equal((await bound.channel.state()).chatId, CHAT)

    assert.equal(await bound.channel.start(), true, 'start is idempotent')
    assert.equal(fake.attempts.length, 1, 'a second start does not spawn a second consumer')
  } finally {
    bound.channel.stop()
    await bound.close()
  }
})

test('the channel service name is the published Host service name', () => {
  assert.equal(CONTROLLER_FEISHU_SERVICE_NAME, 'superagentControllerFeishu')
})

/* -------------------------------------------------------------------------- */
/* Filtering and injection                                                     */
/* -------------------------------------------------------------------------- */

test('a text message of the bound p2p is injected with sessionController.prompt in queue mode and recorded', async () => {
  const h = await createHarness()
  try {
    const outcome = await h.channel.handleEvent(textEvent({ message_id: 'om_text_1', content: 'hello controller' }))
    assert.equal(outcome.outcome, 'injected')
    if (outcome.outcome !== 'injected') return
    assert.equal(outcome.sessionId, SESSION)
    assert.equal(outcome.chatId, CHAT)
    assert.equal(outcome.messageId, 'om_text_1')
    assert.equal(h.prompts.length, 1)
    assert.equal(h.prompts[0].mode, 'queue')
    assert.equal(h.prompts[0].sessionId, SESSION)
    assert.equal(h.prompts[0].requestId, outcome.requestId)
    assert.deepEqual(h.prompts[0].content, [{ type: 'text', text: 'hello controller' }])

    const ledger = JSON.parse(await readFile(join(h.dir, 'controller-feishu-inbound.json'), 'utf8')) as {
      version: number
      messages: Record<string, { state: string; requestId?: string; messageId: string; sessionId: string }>
    }
    assert.equal(ledger.version, 1)
    assert.equal(ledger.messages.om_text_1?.state, 'injected')
    assert.equal(ledger.messages.om_text_1?.requestId, outcome.requestId)
    assert.equal(ledger.messages.om_text_1?.messageId, 'om_text_1')
    assert.equal(ledger.messages.om_text_1?.sessionId, SESSION)
  } finally {
    await h.close()
  }
})

test('group chats, other chats, bot senders, unsupported types and empty text are ignored', async () => {
  const h = await createHarness()
  try {
    const scenarios: Array<{ label: string; event: Record<string, unknown>; reason: string }> = [
      { label: 'group chat with the bound chat id', event: textEvent({ message_id: 'om_1', chat_type: 'group' }), reason: 'not-p2p' },
      { label: 'other p2p chat', event: textEvent({ message_id: 'om_2', chat_id: OTHER_CHAT }), reason: 'chat-not-bound' },
      { label: 'bot sender type', event: textEvent({ message_id: 'om_3', sender_type: 'bot' }), reason: 'bot-sender' },
      { label: 'the dedicated bot own open id', event: textEvent({ message_id: 'om_4', sender_id: BOT }), reason: 'bot-sender' },
      { label: 'audio message type', event: textEvent({ message_id: 'om_5', message_type: 'audio' }), reason: 'unsupported-message-type' },
      { label: 'sticker message type', event: textEvent({ message_id: 'om_6', message_type: 'sticker' }), reason: 'unsupported-message-type' },
      { label: 'empty text', event: textEvent({ message_id: 'om_7', content: '   ' }), reason: 'empty-text' },
      { label: 'not an im.message.receive_v1 event', event: { type: 'card.action.trigger' }, reason: 'the event is not im.message.receive_v1' },
    ]
    for (const scenario of scenarios) {
      const outcome = await h.channel.handleEvent(scenario.event)
      assert.equal(outcome.outcome, 'ignored', scenario.label)
      if (outcome.outcome === 'ignored') assert.equal(outcome.reason, scenario.reason, scenario.label)
    }
    assert.equal(h.prompts.length, 0, 'no ignored event reaches sessionController.prompt')

    const ledgerExists = await readFile(join(h.dir, 'controller-feishu-inbound.json'), 'utf8').then(() => true, () => false)
    assert.equal(ledgerExists, false, 'ignored events are not dedupe-claimed')
  } finally {
    await h.close()
  }
})

test('an unbound channel ignores every inbound message and messages with no controller session are dropped', async () => {
  const unbound = await createHarness({ bound: false })
  try {
    const outcome = await unbound.channel.handleEvent(textEvent({ message_id: 'om_unbound' }))
    assert.equal(outcome.outcome, 'ignored')
    if (outcome.outcome === 'ignored') assert.equal(outcome.reason, 'no-binding')
    assert.equal(unbound.prompts.length, 0)
  } finally {
    await unbound.close()
  }

  const noSession = await createHarness({ controllerSessionId: null })
  try {
    const outcome = await noSession.channel.handleEvent(textEvent({ message_id: 'om_no_session' }))
    assert.equal(outcome.outcome, 'ignored')
    if (outcome.outcome === 'ignored') assert.equal(outcome.reason, 'no-controller-session')
    assert.equal(noSession.prompts.length, 0)
  } finally {
    await noSession.close()
  }
})

test('a post message is flattened to text before it is queued', async () => {
  const h = await createHarness()
  try {
    const outcome = await h.channel.handleEvent(textEvent({
      message_id: 'om_post_1',
      message_type: 'post',
      content: 'Weekly plan\nship the Feishu channel',
    }))
    assert.equal(outcome.outcome, 'injected')
    assert.equal(h.prompts.length, 1)
    assert.deepEqual(h.prompts[0].content, [
      { type: 'text', text: 'Weekly plan\nship the Feishu channel' },
    ])
  } finally {
    await h.close()
  }
})

/* -------------------------------------------------------------------------- */
/* Binding changes without a consumer restart                                  */
/* -------------------------------------------------------------------------- */

test('binding changes apply to the next event without restarting the consumer; an unbind ignores all inbound', async () => {
  const fake = fakeConsumerSubprocess()
  const h = await createHarness({ subprocess: fake.runtime })
  try {
    assert.equal(await h.channel.start(), true)
    fake.attempts[0].stderr.write(`${CONTROLLER_FEISHU_INBOUND_CONSUMER_READY_MARKER}\n`)
    await pause()
    assert.equal(h.channel.isReady(), true)

    const first = await h.channel.handleEvent(textEvent({ message_id: 'om_bind_1' }))
    assert.equal(first.outcome, 'injected')

    // Rebind to another p2p chat: the same consumer keeps running.
    await h.bindingStore.bind({ chatId: OTHER_CHAT, profile: PROFILE, botOpenId: BOT, source: 'manual', now: NOW })
    assert.equal(fake.attempts.length, 1, 'a rebind does not restart the consumer')

    const oldChat = await h.channel.handleEvent(textEvent({ message_id: 'om_bind_2' }))
    assert.equal(oldChat.outcome, 'ignored')
    if (oldChat.outcome === 'ignored') assert.equal(oldChat.reason, 'chat-not-bound')

    const newChat = await h.channel.handleEvent(textEvent({ message_id: 'om_bind_3', chat_id: OTHER_CHAT }))
    assert.equal(newChat.outcome, 'injected')
    assert.equal(fake.attempts.length, 1)
    assert.equal(h.prompts.length, 2)
    assert.equal((await h.channel.state()).chatId, OTHER_CHAT)

    // Unbind: the consumer stays up but every further inbound is ignored.
    await h.bindingStore.unbind(NOW)
    assert.equal(fake.attempts.length, 1, 'an unbind does not restart the consumer')
    const afterUnbind = await h.channel.handleEvent(textEvent({ message_id: 'om_bind_4', chat_id: OTHER_CHAT }))
    assert.equal(afterUnbind.outcome, 'ignored')
    if (afterUnbind.outcome === 'ignored') assert.equal(afterUnbind.reason, 'no-binding')
    assert.equal(h.prompts.length, 2)
    const state = await h.channel.state()
    assert.equal(state.bound, false)
    assert.equal(state.status, 'unbound')
    assert.equal(h.channel.isReady(), true, 'the consumer transport is still connected')
  } finally {
    h.channel.stop()
    await h.close()
  }
})

/* -------------------------------------------------------------------------- */
/* Durable dedupe                                                              */
/* -------------------------------------------------------------------------- */

test('message_id dedupe is durable across a channel restart and a failed prompt still claims the id', async () => {
  const h = await createHarness()
  let restarted: ReturnType<typeof createControllerFeishuChannel> | undefined
  try {
    const event = textEvent({ message_id: 'om_dupe_1', content: 'only once' })
    const first = await h.channel.handleEvent(event)
    assert.equal(first.outcome, 'injected')
    assert.equal(h.prompts.length, 1)

    const again = await h.channel.handleEvent(event)
    assert.equal(again.outcome, 'ignored')
    if (again.outcome === 'ignored') assert.equal(again.reason, 'duplicate')
    assert.equal(h.prompts.length, 1)

    // A fresh channel over the same persisted ledger is the cross-restart view.
    const promptsAfterRestart: ControllerFeishuPromptRequest[] = []
    restarted = createControllerFeishuChannel({
      bindingStore: h.bindingStore,
      profile: () => PROFILE,
      controllerSessionId: () => SESSION,
      prompt: async (request) => {
        promptsAfterRestart.push(request)
      },
      dedupeStore: h.dedupeStore,
      now: () => NOW_MS,
      newRequestId: () => 'restart-req',
    })
    const afterRestart = await restarted.handleEvent(event)
    assert.equal(afterRestart.outcome, 'ignored')
    if (afterRestart.outcome === 'ignored') assert.equal(afterRestart.reason, 'duplicate')
    assert.equal(promptsAfterRestart.length, 0, 'the ledger refused the redelivery after a restart')

    // A prompt that fails is still claimed: the same message must never be
    // injected twice after a transient prompt error.
    const failingPrompts: ControllerFeishuPromptRequest[] = []
    const failing = createControllerFeishuChannel({
      bindingStore: h.bindingStore,
      profile: () => PROFILE,
      controllerSessionId: () => SESSION,
      prompt: async (request) => {
        failingPrompts.push(request)
        throw new Error('session/agent-busy')
      },
      dedupeStore: h.dedupeStore,
      now: () => NOW_MS,
      newRequestId: () => 'fail-req',
    })
    const failedEvent = textEvent({ message_id: 'om_dupe_fail' })
    const failed = await failing.handleEvent(failedEvent)
    assert.equal(failed.outcome, 'failed')
    assert.equal(failingPrompts.length, 1)
    const retried = await failing.handleEvent(failedEvent)
    assert.equal(retried.outcome, 'ignored')
    if (retried.outcome === 'ignored') assert.equal(retried.reason, 'duplicate')
    assert.equal(failingPrompts.length, 1)
    const ledger = JSON.parse(await readFile(join(h.dir, 'controller-feishu-inbound.json'), 'utf8')) as {
      messages: Record<string, { state: string }>
    }
    assert.equal(ledger.messages.om_dupe_fail?.state, 'failed')
  } finally {
    await h.close()
  }
})

/* -------------------------------------------------------------------------- */
/* Ordering and the consumer                                                   */
/* -------------------------------------------------------------------------- */

test('the consumer becomes ready only after the stderr ready marker and serializes NDJSON lines in arrival order', async () => {
  const fake = fakeConsumerSubprocess()
  const seen: string[] = []
  let releaseFirst: (() => void) | undefined
  const consumer = createControllerFeishuMessageConsumer({
    subprocess: fake.runtime,
    handler: {
      async handleEvent(payload) {
        seen.push((payload as { message_id: string }).message_id)
        if (seen.length === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve
          })
        }
      },
    },
    command: 'lark-cli',
    profile: PROFILE,
    reconnectBaseMs: 5,
    reconnectMaxMs: 10,
  })
  try {
    consumer.start()
    assert.equal(fake.attempts.length, 1)
    const argv = fake.attempts[0].spec.argv
    assert.equal(argv[argv.indexOf('--profile') + 1], PROFILE)
    assert.equal(argv[argv.indexOf('--as') + 1], 'bot')
    assert.equal(argv.includes(CONTROLLER_FEISHU_INBOUND_EVENT_TYPE), true)
    assert.equal(consumer.isReady(), false, 'not ready before the marker')

    fake.attempts[0].stderr.write('[event] consuming as bot\n')
    await pause()
    assert.equal(consumer.isReady(), false)

    fake.attempts[0].stderr.write(`${CONTROLLER_FEISHU_INBOUND_CONSUMER_READY_MARKER}\n`)
    await pause()
    assert.equal(consumer.isReady(), true)

    fake.attempts[0].stdout.write(`${JSON.stringify(textEvent({ message_id: 'om_a' }))}\n`)
    fake.attempts[0].stdout.write(`${JSON.stringify(textEvent({ message_id: 'om_b' }))}\n`)
    fake.attempts[0].stdout.write(`${JSON.stringify(textEvent({ message_id: 'om_c' }))}\n`)
    await pause()

    assert.deepEqual(seen, ['om_a'], 'the second line waits for the first handler to finish')
    releaseFirst?.()
    await pause()
    assert.deepEqual(seen, ['om_a', 'om_b', 'om_c'], 'arrival order is kept')

    fake.attempts[0].stdout.write('not json\n')
    await pause()
    assert.equal(seen.length, 3, 'a non-JSON line is ignored')
  } finally {
    consumer.stop()
    assert.equal(fake.attempts[0].terminated, true, 'stop terminates the persistent child')
  }
})

test('a consumer exit after ready reconnects with backoff and becomes ready again', async () => {
  const fake = fakeConsumerSubprocess()
  const consumer = createControllerFeishuMessageConsumer({
    subprocess: fake.runtime,
    handler: { handleEvent: async () => undefined },
    reconnectBaseMs: 5,
    reconnectMaxMs: 10,
    warn: () => undefined,
  })
  try {
    consumer.start()
    fake.attempts[0].stderr.write(`${CONTROLLER_FEISHU_INBOUND_CONSUMER_READY_MARKER}\n`)
    await pause()
    assert.equal(consumer.isReady(), true)
    assert.equal(consumer.state().attempts, 0)

    fake.attempts[0].finish(1)
    await pause(30)
    assert.equal(consumer.isReady(), false, 'readiness drops when the child exits')
    assert.equal(fake.attempts.length, 2, 'the consumer reconnects after the exit')
    assert.equal(consumer.state().attempts, 1)
    assert.match(consumer.state().lastError ?? '', /exited/u)

    fake.attempts[1].stderr.write(`${CONTROLLER_FEISHU_INBOUND_CONSUMER_READY_MARKER}\n`)
    await pause()
    assert.equal(consumer.isReady(), true)
    assert.equal(consumer.state().attempts, 0, 'a ready marker resets the attempt counter')
  } finally {
    consumer.stop()
  }
})

test('a not-subscribed / no-published-version stderr line is fatal and stops retrying', async () => {
  for (const line of [
    'EventKey im.message.receive_v1 requires console event not subscribed',
    'EventKey im.message.receive_v1: app has no published version',
  ]) {
    const fake = fakeConsumerSubprocess()
    const warnings: string[] = []
    const consumer = createControllerFeishuMessageConsumer({
      subprocess: fake.runtime,
      handler: { handleEvent: async () => undefined },
      reconnectBaseMs: 5,
      reconnectMaxMs: 10,
      warn: message => {
        warnings.push(message)
      },
    })
    consumer.start()
    fake.attempts[0].stderr.write(`${line}\n`)
    await pause()
    assert.equal(consumer.state().fatal, true, line)
    assert.equal(consumer.isReady(), false)
    assert.equal(fake.attempts[0].terminated, true, 'the failed child is stopped')
    assert.ok(warnings.some(message => /unavailable/u.test(message)), line)
    await pause(40)
    assert.equal(fake.attempts.length, 1, 'a fatal console error is not retried forever')
    consumer.stop()
  }
})

test('a spawn failure warns, retries with backoff, and stop cancels the pending reconnect', async () => {
  const fake = fakeConsumerSubprocess({ throwOnSpawn: true })
  const warnings: string[] = []
  const consumer = createControllerFeishuMessageConsumer({
    subprocess: fake.runtime,
    handler: { handleEvent: async () => undefined },
    reconnectBaseMs: 5,
    reconnectMaxMs: 10,
    warn: message => {
      warnings.push(message)
    },
  })
  consumer.start()
  assert.equal(consumer.isReady(), false)
  await pause(40)
  assert.ok(fake.spawnCount() >= 2, 'a failed start is retried with backoff')
  assert.ok(warnings.some(message => /could not start/u.test(message)))
  assert.equal(consumer.isReady(), false)
  consumer.stop()
  const countAtStop = fake.spawnCount()
  await pause(40)
  assert.equal(fake.spawnCount(), countAtStop, 'stop cancels the pending reconnect')
})

test('the channel state reports ready, reconnecting, fatal and stopped', async () => {
  const fake = fakeConsumerSubprocess()
  const h = await createHarness({ subprocess: fake.runtime, reconnectBaseMs: 5, reconnectMaxMs: 10 })
  try {
    assert.equal((await h.channel.state()).status, 'idle')
    assert.equal(await h.channel.start(), true)
    assert.equal((await h.channel.state()).status, 'starting')

    fake.attempts[0].stderr.write(`${CONTROLLER_FEISHU_INBOUND_CONSUMER_READY_MARKER}\n`)
    await pause()
    assert.equal((await h.channel.state()).status, 'ready')

    fake.attempts[0].finish(1)
    await pause(30)
    assert.equal((await h.channel.state()).status, 'reconnecting')
    assert.equal((await h.channel.state()).consumer.attempts, 1)

    fake.attempts[1].stderr.write('EventKey im.message.receive_v1 is not subscribed\n')
    await pause()
    assert.equal((await h.channel.state()).status, 'fatal')
    assert.equal(h.channel.isReady(), false)

    h.channel.stop()
    assert.equal((await h.channel.state()).status, 'stopped')
  } finally {
    await h.close()
  }
})

/* -------------------------------------------------------------------------- */
/* Feishu turn origin                                                          */
/* -------------------------------------------------------------------------- */

test('the injected prompt attributes the turn whose user message carries its requestId', async () => {
  const h = await createHarness()
  try {
    const outcome = await h.channel.handleEvent(textEvent({ message_id: 'om_origin', content: 'who am I' }))
    assert.equal(outcome.outcome, 'injected')
    if (outcome.outcome !== 'injected') return
    assert.equal(h.channel.isFeishuTurn(SESSION), false, 'no turn has been observed yet')

    h.channel.observeSessionEvent(SESSION, { type: 'turn/start', data: { turn: 1 } })
    assert.equal(h.channel.isFeishuTurn(SESSION), false, 'turn/start alone knows no origin yet')
    h.channel.observeSessionEvent(SESSION, {
      type: 'user/message',
      data: { source: { kind: 'user', rpcId: outcome.requestId } },
    })
    assert.equal(h.channel.isFeishuTurn(SESSION), true)
    const origin = h.channel.feishuTurnOrigin(SESSION)
    assert.equal(origin?.messageId, 'om_origin')
    assert.equal(origin?.chatId, CHAT)
    assert.equal(origin?.messageType, 'text')
    assert.equal(origin?.requestId, outcome.requestId)
    assert.equal(origin?.text, 'who am I')

    h.channel.observeSessionEvent(SESSION, { type: 'turn/end', data: { turn: 1, reason: 'completed' } })
    assert.equal(h.channel.isFeishuTurn(SESSION), false, 'a finished turn is no longer the current turn')
    assert.equal(h.channel.feishuTurnOrigin(SESSION)?.messageId, 'om_origin',
      'the just-finished origin stays readable for the final-answer hook')
    assert.equal(h.channel.lastFeishuTurnOrigin(SESSION)?.messageId, 'om_origin')

    h.channel.observeSessionEvent(SESSION, { type: 'turn/start', data: { turn: 2 } })
    h.channel.observeSessionEvent(SESSION, {
      type: 'user/message',
      data: { source: { kind: 'user', rpcId: 'some-dsh-origin-request' } },
    })
    assert.equal(h.channel.isFeishuTurn(SESSION), false, 'a DSH-origin turn is not a Feishu turn')
    assert.equal(h.channel.feishuTurnOrigin(SESSION), undefined)
  } finally {
    await h.close()
  }
})

test('markFeishuTurn marks the next turn for command-originated turns and requestId marks correlate to the prompt', async () => {
  const h = await createHarness()
  try {
    h.channel.markFeishuTurn(SESSION, { chatId: CHAT, messageId: 'om_command', messageType: 'text' })
    h.channel.observeSessionEvent(SESSION, { type: 'turn/start', data: { turn: 1 } })
    assert.equal(h.channel.isFeishuTurn(SESSION), true)
    assert.equal(h.channel.feishuTurnOrigin(SESSION)?.messageId, 'om_command')
    h.channel.observeSessionEvent(SESSION, { type: 'turn/end', data: { turn: 1, reason: 'completed' } })
    h.channel.observeSessionEvent(SESSION, { type: 'turn/start', data: { turn: 2 } })
    assert.equal(h.channel.isFeishuTurn(SESSION), false, 'the mark covers exactly one turn')

    h.channel.markFeishuTurn(SESSION, {
      chatId: CHAT,
      messageId: 'om_correlated',
      requestId: 'correlated-request',
    })
    assert.equal(h.channel.isFeishuTurn(SESSION), false, 'a requestId mark waits for its user message')
    h.channel.observeSessionEvent(SESSION, {
      type: 'user/message',
      data: { source: { kind: 'user', rpcId: 'correlated-request' } },
    })
    assert.equal(h.channel.isFeishuTurn(SESSION), true)
    assert.equal(h.channel.feishuTurnOrigin(SESSION)?.messageId, 'om_correlated')

    h.channel.clearFeishuTurn(SESSION)
    assert.equal(h.channel.isFeishuTurn(SESSION), false)
    assert.equal(h.channel.feishuTurnOrigin(SESSION), undefined)
  } finally {
    await h.close()
  }
})

test('the standalone origin tracker attributes only user messages with a known Feishu rpcId', () => {
  const origins = new ControllerFeishuTurnOrigins()
  const origin = {
    sessionId: SESSION,
    chatId: CHAT,
    messageId: 'om_tracker',
    messageType: 'text' as const,
    requestId: 'req-tracker',
    receivedAt: NOW,
  }
  origins.markPrompt(origin)
  origins.observe(SESSION, { type: 'turn/start', data: { turn: 1 } })
  origins.observe(SESSION, { type: 'user/message', data: { source: { kind: 'system-prompt' } } })
  assert.equal(origins.isFeishuTurn(SESSION), false)
  origins.observe(SESSION, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'req-tracker' } } })
  assert.equal(origins.isFeishuTurn(SESSION), true)
  assert.equal(origins.originOf(SESSION)?.messageId, 'om_tracker')
  origins.observe(SESSION, { type: 'turn/end', data: { turn: 1, reason: 'completed' } })
  assert.equal(origins.lastOriginOf(SESSION)?.messageId, 'om_tracker')
  origins.clear(SESSION)
  assert.equal(origins.originOf(SESSION), undefined)
  assert.equal(origins.lastOriginOf(SESSION), undefined)
})

/* -------------------------------------------------------------------------- */
/* Inbound text extension point                                                */
/* -------------------------------------------------------------------------- */

test('an inbound text handler can claim a message before the ordinary queue prompt', async () => {
  const h = await createHarness()
  try {
    const seen: ControllerFeishuInboundText[] = []
    const dispose = h.channel.registerInboundTextHandler((inbound) => {
      seen.push(inbound)
      return inbound.text.startsWith('/')
    })

    const handled = await h.channel.handleEvent(textEvent({ message_id: 'om_cmd', content: '/workspace-dispatch demo' }))
    assert.equal(handled.outcome, 'handled')
    assert.equal(h.prompts.length, 0, 'a handled message is not also injected')
    assert.equal(seen.length, 1)
    assert.equal(seen[0]?.messageId, 'om_cmd')
    assert.equal(seen[0]?.chatId, CHAT)
    assert.equal(seen[0]?.sessionId, SESSION)
    assert.equal(seen[0]?.messageType, 'text')
    assert.equal(seen[0]?.text, '/workspace-dispatch demo')

    const duplicate = await h.channel.handleEvent(textEvent({ message_id: 'om_cmd', content: '/workspace-dispatch demo' }))
    assert.equal(duplicate.outcome, 'ignored')
    if (duplicate.outcome === 'ignored') assert.equal(duplicate.reason, 'duplicate')
    assert.equal(seen.length, 1, 'the handler is not offered a message_id twice')

    const plain = await h.channel.handleEvent(textEvent({ message_id: 'om_plain', content: 'hello' }))
    assert.equal(plain.outcome, 'injected', 'a handler returning false falls through')
    assert.equal(h.prompts.length, 1)

    dispose()
    const afterDispose = await h.channel.handleEvent(textEvent({ message_id: 'om_plain_2', content: '/again' }))
    assert.equal(afterDispose.outcome, 'injected')
    assert.equal(h.prompts.length, 2)
    assert.equal(seen.length, 2)
  } finally {
    await h.close()
  }
})

test('a throwing inbound text handler is logged and falls through to the ordinary queue prompt', async () => {
  const h = await createHarness()
  try {
    h.channel.registerInboundTextHandler(() => {
      throw new Error('command bridge exploded')
    })
    const outcome = await h.channel.handleEvent(textEvent({ message_id: 'om_handler_throw', content: '/broken' }))
    assert.equal(outcome.outcome, 'injected')
    assert.equal(h.prompts.length, 1)
    assert.ok(h.warnings.some(message => /inbound text handler threw/u.test(message)))
  } finally {
    await h.close()
  }
})

/* -------------------------------------------------------------------------- */
/* Prompt seam                                                                 */
/* -------------------------------------------------------------------------- */

test('the channel prompt seam receives a queue request and an AbortSignal for every injected message', async () => {
  const prompts: Array<{ request: ControllerFeishuPromptRequest; signal: AbortSignal }> = []
  const dir = await mkdtemp(join(tmpdir(), 'controller-feishu-channel-prompt-'))
  try {
    const bindingStore = new ControllerFeishuBindingStore(join(dir, 'binding.json'))
    await bindingStore.bind({ chatId: CHAT, profile: PROFILE, botOpenId: BOT, source: 'manual', now: NOW })
    const channel = createControllerFeishuChannel({
      bindingStore,
      profile: () => PROFILE,
      controllerSessionId: () => SESSION,
      prompt: async (request, signal) => {
        prompts.push({ request, signal })
      },
      dedupeStore: new ControllerFeishuInboundDedupeStore(join(dir, 'dedupe.json')),
      now: () => NOW_MS,
      newRequestId: () => 'fixed-request',
    })
    await channel.handleEvent(textEvent({ message_id: 'om_signal' }))
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0]?.request.mode, 'queue')
    assert.equal(prompts[0]?.request.requestId, 'fixed-request')
    assert.equal(prompts[0]?.signal instanceof AbortSignal, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/* -------------------------------------------------------------------------- */
/* Final answer capture and reply back                                         */
/* -------------------------------------------------------------------------- */

function assistantEvent(
  text: string,
  options: { reasoning?: string; toolCall?: boolean; stream?: unknown[] } = {},
): { type: string; data: unknown } {
  const content: Record<string, unknown>[] = []
  if (options.reasoning !== undefined) content.push({ type: 'reasoning', text: options.reasoning })
  if (text !== '') content.push({ type: 'text', text })
  if (options.toolCall === true) {
    content.push({ type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{}' })
  }
  return {
    type: 'assistant/message',
    data: { message: { role: 'assistant', content }, stream: options.stream ?? [] },
  }
}

test('controller replies keep the existing 3500-character line-split habit and route Markdown through post', () => {
  assert.equal(CONTROLLER_FEISHU_REPLY_CHUNK_LIMIT, 3_500)
  assert.deepEqual(splitControllerFeishuReply('   '), [])
  assert.deepEqual(splitControllerFeishuReply(' short answer \n'), ['short answer'])

  const paragraphs = Array.from({ length: 4 }, (_, index) => `answer ${index} ${'x'.repeat(990)}`)
  const text = paragraphs.join('\n')
  assert.ok(text.length > CONTROLLER_FEISHU_REPLY_CHUNK_LIMIT)
  const parts = splitControllerFeishuReply(text)
  assert.equal(parts.length, 2)
  assert.ok(parts.every(part => part.length <= CONTROLLER_FEISHU_REPLY_CHUNK_LIMIT))
  assert.equal(parts.join('\n'), text, 'splitting keeps the answer intact at line boundaries')

  const longLine = 'a'.repeat(CONTROLLER_FEISHU_REPLY_CHUNK_LIMIT + 25)
  const hardParts = splitControllerFeishuReply(longLine)
  assert.equal(hardParts.length, 2)
  assert.equal(hardParts[0]?.length, CONTROLLER_FEISHU_REPLY_CHUNK_LIMIT)
  assert.equal(hardParts.join(''), longLine, 'a single long line is hard-split')

  assert.equal(controllerFeishuReplyFormat('plain answer'), 'text')
  assert.equal(controllerFeishuReplyFormat('**bold** answer'), 'post')
  assert.equal(controllerFeishuReplyFormat('# Heading\nbody'), 'post')
  assert.equal(controllerFeishuReplyFormat('a\n```ts\ncode\n```'), 'post')

  const key = controllerFeishuReplyIdempotencyKey('om_reply_key', 0)
  assert.equal(key, controllerFeishuReplyIdempotencyKey('om_reply_key', 0), 'the key is stable')
  assert.notEqual(key, controllerFeishuReplyIdempotencyKey('om_reply_key', 1))
  assert.notEqual(key, controllerFeishuReplyIdempotencyKey('om_other', 0))
  assert.ok(key.length <= 50, 'the key fits the Feishu idempotency-key limit')
})

test('a Feishu turn replies its final assistant text to the exact message that triggered it', async () => {
  const h = await createHarness()
  try {
    const outcome = await h.channel.handleEvent(textEvent({ message_id: 'om_reply_final', content: 'please answer' }))
    assert.equal(outcome.outcome, 'injected')
    if (outcome.outcome !== 'injected') return

    h.channel.observeSessionEvent(SESSION, { type: 'turn/start', data: { turn: 1 } })
    h.channel.observeSessionEvent(SESSION, {
      type: 'user/message',
      data: { source: { kind: 'user', rpcId: outcome.requestId }, content: [{ type: 'text', text: 'please answer' }] },
    })
    assert.equal(h.channel.isFeishuTurn(SESSION), true)

    // Only the last non-empty assistant message is the answer: earlier tool
    // steps and reasoning blocks never reach Feishu.
    h.channel.observeSessionEvent(SESSION, assistantEvent('I will check the files.', {
      reasoning: 'hidden reasoning',
      toolCall: true,
    }))
    h.channel.observeSessionEvent(SESSION, assistantEvent('  Final answer  '))
    assert.equal(h.replies.length, 0, 'no reply is sent before the turn ends')

    h.channel.observeSessionEvent(SESSION, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    assert.equal(h.channel.isFeishuTurn(SESSION), false, 'a finished turn is no longer the current Feishu turn')

    await h.channel.whenRepliesSettled()
    assert.equal(h.replies.length, 1)
    const part = h.replies[0]
    assert.ok(part !== undefined)
    assert.equal(part.chatId, CHAT)
    assert.equal(part.messageId, 'om_reply_final')
    assert.equal(part.sessionId, SESSION)
    assert.equal(part.text, 'Final answer')
    assert.equal(part.partIndex, 0)
    assert.equal(part.partCount, 1)
    assert.equal(part.format, 'text')
    assert.equal(part.idempotencyKey, controllerFeishuReplyIdempotencyKey('om_reply_final', 0))
  } finally {
    await h.close()
  }
})

test('final-answer folding takes the last non-empty assistant message and falls back to streamed text only without one', () => {
  const fold = new ControllerFeishuAssistantAnswers()
  fold.observe(SESSION, { type: 'turn/start' })
  fold.observe(SESSION, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'first candidate' }] }, stream: [] },
  })
  fold.observe(SESSION, {
    type: 'assistant/message',
    data: { message: { content: [] }, stream: [] },
  })
  assert.equal(fold.take(SESSION), 'first candidate', 'an empty assistant message does not replace the candidate')

  fold.observe(SESSION, { type: 'turn/start' })
  fold.observe(SESSION, {
    type: 'assistant/attempt',
    data: { stream: [{ type: 'text-chunks', time0: 0, index: 0, dt: [], texts: ['streamed ', 'text'] }] },
  })
  assert.equal(fold.take(SESSION), 'streamed text', 'streamed text is the fallback when no message exists')

  fold.observe(SESSION, { type: 'turn/start' })
  fold.observe(SESSION, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'reasoning', text: 'secret' }] }, stream: [] },
  })
  assert.equal(fold.take(SESSION), undefined, 'reasoning is never a reply')

  fold.observe(SESSION, { type: 'turn/start' })
  assert.equal(fold.take(SESSION), undefined, 'an empty turn has no final text')
  assert.equal(fold.take(SESSION), undefined, 'taking consumes the fold')
})

test('DSH-origin and internal turns are never mirrored; only the current Feishu turn reads true', async () => {
  const h = await createHarness()
  try {
    const outcome = await h.channel.handleEvent(textEvent({
      message_id: 'om_origin_filter',
      content: 'real Feishu question',
    }))
    assert.equal(outcome.outcome, 'injected')
    if (outcome.outcome !== 'injected') return

    h.channel.observeSessionEvent(SESSION, { type: 'turn/start', data: { turn: 1 } })
    h.channel.observeSessionEvent(SESSION, {
      type: 'user/message',
      data: { source: { kind: 'user', rpcId: 'dsh-origin-request' } },
    })
    assert.equal(h.channel.isFeishuTurn(SESSION), false)
    h.channel.observeSessionEvent(SESSION, assistantEvent('DSH answer'))
    h.channel.observeSessionEvent(SESSION, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await h.channel.whenRepliesSettled()
    assert.equal(h.replies.length, 0, 'a DSH-origin turn is not mirrored')

    h.channel.observeSessionEvent(SESSION, { type: 'turn/start', data: { turn: 2 } })
    assert.equal(h.channel.isFeishuTurn(SESSION), false)
    h.channel.observeSessionEvent(SESSION, assistantEvent('scheduled internal answer'))
    h.channel.observeSessionEvent(SESSION, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
    await h.channel.whenRepliesSettled()
    assert.equal(h.replies.length, 0, 'a turn with no user message has no Feishu origin')

    h.channel.observeSessionEvent(SESSION, { type: 'turn/start', data: { turn: 3 } })
    h.channel.observeSessionEvent(SESSION, {
      type: 'user/message',
      data: { source: { kind: 'user', rpcId: outcome.requestId } },
    })
    assert.equal(h.channel.isFeishuTurn(SESSION), true)
    h.channel.observeSessionEvent(SESSION, assistantEvent('Feishu answer'))
    h.channel.observeSessionEvent(SESSION, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })
    await h.channel.whenRepliesSettled()
    assert.deepEqual(h.replies.map(part => part.text), ['Feishu answer'])
    assert.equal(h.replies[0]?.messageId, 'om_origin_filter')

    h.channel.observeSessionEvent(SESSION, { type: 'turn/start', data: { turn: 4 } })
    assert.equal(h.channel.isFeishuTurn(SESSION), false, 'the origin covers exactly one turn')
  } finally {
    await h.close()
  }
})

test('queued Feishu messages each get their own turn reply in order, never merged or crossed', async () => {
  const sent: ControllerFeishuReplyPart[] = []
  let releaseFirst: () => void = () => undefined
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const h = await createHarness({
    reply: async (part) => {
      sent.push(part)
      if (part.messageId === 'om_queue_reply_a') await firstGate
    },
  })
  try {
    const first = await h.channel.handleEvent(textEvent({ message_id: 'om_queue_reply_a', content: 'first question' }))
    const second = await h.channel.handleEvent(textEvent({ message_id: 'om_queue_reply_b', content: 'second question' }))
    assert.equal(first.outcome, 'injected')
    assert.equal(second.outcome, 'injected')
    if (first.outcome !== 'injected' || second.outcome !== 'injected') return

    h.channel.observeSessionEvent(SESSION, { type: 'turn/start', data: { turn: 1 } })
    h.channel.observeSessionEvent(SESSION, {
      type: 'user/message',
      data: { source: { kind: 'user', rpcId: first.requestId } },
    })
    h.channel.observeSessionEvent(SESSION, assistantEvent('answer one'))
    h.channel.observeSessionEvent(SESSION, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })

    h.channel.observeSessionEvent(SESSION, { type: 'turn/start', data: { turn: 2 } })
    h.channel.observeSessionEvent(SESSION, {
      type: 'user/message',
      data: { source: { kind: 'user', rpcId: second.requestId } },
    })
    h.channel.observeSessionEvent(SESSION, assistantEvent('answer two'))
    h.channel.observeSessionEvent(SESSION, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })

    await pause()
    assert.deepEqual(sent.map(part => part.messageId), ['om_queue_reply_a'],
      'the second reply waits behind the first, still in flight')
    releaseFirst()
    await h.channel.whenRepliesSettled()

    assert.deepEqual(sent.map(part => [part.messageId, part.text]), [
      ['om_queue_reply_a', 'answer one'],
      ['om_queue_reply_b', 'answer two'],
    ], 'each queued message gets its own turn answer in order')
    assert.equal(new Set(sent.map(part => part.idempotencyKey)).size, 2)
  } finally {
    await h.close()
  }
})

test('a long Feishu turn answer is split into ordered text / post replies to the same message with distinct stable keys', async () => {
  const h = await createHarness()
  try {
    const outcome = await h.channel.handleEvent(textEvent({ message_id: 'om_reply_long', content: 'give a long answer' }))
    assert.equal(outcome.outcome, 'injected')
    if (outcome.outcome !== 'injected') return

    const answer = [
      `**Summary** ${'a'.repeat(1_200)}`,
      `Second ${'b'.repeat(1_200)}`,
      `Third ${'c'.repeat(1_200)}`,
      `Fourth ${'d'.repeat(1_200)}`,
    ].join('\n')

    h.channel.observeSessionEvent(SESSION, { type: 'turn/start', data: { turn: 1 } })
    h.channel.observeSessionEvent(SESSION, {
      type: 'user/message',
      data: { source: { kind: 'user', rpcId: outcome.requestId } },
    })
    h.channel.observeSessionEvent(SESSION, assistantEvent(answer))
    h.channel.observeSessionEvent(SESSION, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await h.channel.whenRepliesSettled()

    assert.ok(h.replies.length >= 2, 'the long answer became several replies')
    assert.ok(h.replies.every(part => part.messageId === 'om_reply_long'))
    assert.ok(h.replies.every(part => part.chatId === CHAT))
    assert.ok(h.replies.every(part => part.text.length <= CONTROLLER_FEISHU_REPLY_CHUNK_LIMIT))
    assert.deepEqual(h.replies.map(part => part.partIndex), h.replies.map((_, index) => index))
    assert.ok(h.replies.every(part => part.partCount === h.replies.length))
    assert.equal(h.replies.map(part => part.text).join('\n'), answer, 'the parts reproduce the answer in order')
    assert.equal(new Set(h.replies.map(part => part.idempotencyKey)).size, h.replies.length)
    for (const part of h.replies) {
      assert.equal(part.idempotencyKey, controllerFeishuReplyIdempotencyKey('om_reply_long', part.partIndex))
    }
    assert.ok(h.replies.some(part => part.format === 'post'), 'a Markdown part is a rich-text post')
    assert.ok(h.replies.some(part => part.format === 'text'), 'a plain part stays text')
  } finally {
    await h.close()
  }
})

test('a failed Feishu reply warns readably and the following queued reply still runs', async () => {
  const sent: ControllerFeishuReplyPart[] = []
  const h = await createHarness({
    reply: async (part) => {
      sent.push(part)
      if (part.messageId === 'om_reply_fail') throw new Error('fake lark-cli exploded')
    },
  })
  try {
    const failing = await h.channel.handleEvent(textEvent({ message_id: 'om_reply_fail', content: 'fail please' }))
    const next = await h.channel.handleEvent(textEvent({ message_id: 'om_reply_after_fail', content: 'still there' }))
    assert.equal(failing.outcome, 'injected')
    assert.equal(next.outcome, 'injected')
    if (failing.outcome !== 'injected' || next.outcome !== 'injected') return

    h.channel.observeSessionEvent(SESSION, { type: 'turn/start', data: { turn: 1 } })
    h.channel.observeSessionEvent(SESSION, {
      type: 'user/message',
      data: { source: { kind: 'user', rpcId: failing.requestId } },
    })
    h.channel.observeSessionEvent(SESSION, assistantEvent('answer that cannot be delivered'))
    h.channel.observeSessionEvent(SESSION, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })

    h.channel.observeSessionEvent(SESSION, { type: 'turn/start', data: { turn: 2 } })
    h.channel.observeSessionEvent(SESSION, {
      type: 'user/message',
      data: { source: { kind: 'user', rpcId: next.requestId } },
    })
    h.channel.observeSessionEvent(SESSION, assistantEvent('answer after the failure'))
    h.channel.observeSessionEvent(SESSION, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })

    await h.channel.whenRepliesSettled()
    assert.deepEqual(sent.map(part => part.messageId), ['om_reply_fail', 'om_reply_after_fail'],
      'the failed reply did not block the next queued message')
    assert.equal(sent[1]?.text, 'answer after the failure')
    assert.ok(
      h.warnings.some(message => message.includes('om_reply_fail') && message.includes('fake lark-cli exploded')),
      'the failure produced a readable warning naming the message and reason',
    )
  } finally {
    await h.close()
  }
})

test('a failed reply part skips only that answer\'s remaining parts and not the next message', async () => {
  const sent: ControllerFeishuReplyPart[] = []
  const h = await createHarness({
    reply: async (part) => {
      sent.push(part)
      if (part.messageId === 'om_reply_part_fail') throw new Error('part one refused')
    },
  })
  try {
    const failing = await h.channel.handleEvent(textEvent({
      message_id: 'om_reply_part_fail',
      content: 'long failing answer',
    }))
    const next = await h.channel.handleEvent(textEvent({ message_id: 'om_reply_part_next', content: 'next' }))
    assert.equal(failing.outcome, 'injected')
    assert.equal(next.outcome, 'injected')
    if (failing.outcome !== 'injected' || next.outcome !== 'injected') return

    const longAnswer = Array.from({ length: 4 }, (_, index) => `block ${index} ${'z'.repeat(990)}`).join('\n')
    h.channel.observeSessionEvent(SESSION, { type: 'turn/start', data: { turn: 1 } })
    h.channel.observeSessionEvent(SESSION, {
      type: 'user/message',
      data: { source: { kind: 'user', rpcId: failing.requestId } },
    })
    h.channel.observeSessionEvent(SESSION, assistantEvent(longAnswer))
    h.channel.observeSessionEvent(SESSION, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })

    h.channel.observeSessionEvent(SESSION, { type: 'turn/start', data: { turn: 2 } })
    h.channel.observeSessionEvent(SESSION, {
      type: 'user/message',
      data: { source: { kind: 'user', rpcId: next.requestId } },
    })
    h.channel.observeSessionEvent(SESSION, assistantEvent('next answer'))
    h.channel.observeSessionEvent(SESSION, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })

    await h.channel.whenRepliesSettled()
    assert.deepEqual(sent.map(part => [part.messageId, part.partIndex]), [
      ['om_reply_part_fail', 0],
      ['om_reply_part_next', 0],
    ], 'the failed answer sent no further part; the next message still got its reply')
    assert.ok(h.warnings.some(message => message.includes('remaining') && message.includes('not sent')),
      'the warning says the remaining parts were skipped')
  } finally {
    await h.close()
  }
})

test('the default reply sender calls lark-cli im +messages-reply with reply semantics and the stable key', async () => {
  interface Plan { exitCode?: number | null; stdout?: string; stderr?: string }
  const plans: Plan[] = [
    { exitCode: 0 },
    { exitCode: 0 },
    { exitCode: 1, stderr: 'not logged in' },
  ]
  const spawns: Array<Parameters<ControllerFeishuReplySubprocessRuntime['spawn']>[0]> = []
  let terminated = false
  const runtime: ControllerFeishuReplySubprocessRuntime = {
    spawn(spec) {
      spawns.push(spec)
      const plan = plans.shift() ?? { exitCode: 0 }
      return {
        collected: {
          stdout: { readFrom: () => ({ text: plan.stdout ?? '' }) },
          stderr: { readFrom: () => ({ text: plan.stderr ?? '' }) },
        },
        done: Promise.resolve({ exitCode: plan.exitCode ?? 0, signal: null }),
        terminate: () => {
          terminated = true
        },
      }
    },
  }
  const sender = createControllerFeishuReplySender({
    subprocess: runtime,
    command: 'lark-cli-test',
    profile: 'free-bot',
    cwd: '/tmp',
  })
  const basePart: ControllerFeishuReplyPart = {
    chatId: CHAT,
    messageId: 'om_cli_reply',
    sessionId: SESSION,
    text: 'plain reply',
    partIndex: 0,
    partCount: 1,
    format: 'text',
    idempotencyKey: controllerFeishuReplyIdempotencyKey('om_cli_reply', 0),
  }
  await sender(basePart)

  const first = spawns[0]
  assert.ok(first !== undefined)
  assert.equal(first.argv[0], 'lark-cli-test')
  assert.equal(first.argv[1], '--profile')
  assert.equal(first.argv[2], 'free-bot')
  assert.deepEqual(first.argv.slice(3), [
    'im', '+messages-reply', '--as', 'bot',
    '--message-id', 'om_cli_reply',
    '--text', '-',
    '--idempotency-key', basePart.idempotencyKey,
  ])
  assert.equal(first.cwd, '/tmp')
  assert.equal(first.stdio.stdin.data, 'plain reply')

  await sender({ ...basePart, text: '**rich** reply', partIndex: 1, partCount: 2, format: 'post' })
  const second = spawns[1]
  assert.ok(second !== undefined)
  assert.ok(second.argv.includes('--markdown'), 'a Markdown part uses the rich-text post form')
  assert.ok(!second.argv.includes('--text'))
  assert.equal(second.stdio.stdin.data, '**rich** reply')

  await assert.rejects(
    () => Promise.resolve(sender({ ...basePart, messageId: 'om_cli_fail' })),
    /lark-cli im \+messages-reply failed \(exit code 1\): not logged in/,
  )
  await assert.rejects(
    () => Promise.resolve(createControllerFeishuReplySender({})(basePart)),
    /no subprocess service/,
  )

  const hanging = createControllerFeishuReplySender({
    timeoutMs: 10,
    subprocess: {
      spawn: () => ({
        collected: {},
        done: new Promise(() => undefined),
        terminate: () => {
          terminated = true
        },
      }),
    },
  })
  await assert.rejects(() => Promise.resolve(hanging(basePart)), /timed out after 10ms/)
  assert.equal(terminated, true, 'a timed-out reply is terminated')
})

/* -------------------------------------------------------------------------- */
/* Inbound image / file attachments (ticket 07)                               */
/* -------------------------------------------------------------------------- */

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
)

interface AttachmentUploadCall {
  readonly kind: 'image' | 'file'
  readonly sessionId: string
  readonly name?: string
  readonly mediaType?: string
  readonly data: Uint8Array
}

interface FakeAttachmentPipeline {
  downloads: ControllerFeishuAttachmentDownloadRequest[]
  uploads: AttachmentUploadCall[]
  files: Map<string, Uint8Array>
  downloadErrors: Map<string, Error>
  uploadErrors: Map<string, Error>
  downloadAttachment: ControllerFeishuAttachmentDownloader
  attachmentHost: ControllerFeishuAttachmentHost
}

function fakeAttachmentPipeline(): FakeAttachmentPipeline {
  let receipts = 0
  const downloads: ControllerFeishuAttachmentDownloadRequest[] = []
  const uploads: AttachmentUploadCall[] = []
  const files = new Map<string, Uint8Array>()
  const downloadErrors = new Map<string, Error>()
  const uploadErrors = new Map<string, Error>()
  const downloadAttachment: ControllerFeishuAttachmentDownloader = async (request) => {
    downloads.push(request)
    const failure = downloadErrors.get(request.fileKey)
    if (failure !== undefined) throw failure
    const data = files.get(request.fileKey)
    if (data === undefined) throw new ControllerFeishuAttachmentError('download', `no fixture for ${request.fileKey}`)
    return { data }
  }
  const nextReceipt = (): string => `receipt-${++receipts}`
  const attachmentHost: ControllerFeishuAttachmentHost = {
    async uploadFile(input) {
      uploads.push({ ...input, kind: 'file' })
      const failure = uploadErrors.get(input.name ?? '')
      if (failure !== undefined) throw failure
      return { receiptId: nextReceipt() }
    },
    async uploadImage(input) {
      uploads.push({ ...input, kind: 'image' })
      const failure = uploadErrors.get(input.name ?? '')
      if (failure !== undefined) throw failure
      return { receiptId: nextReceipt() }
    },
  }
  return { downloads, uploads, files, downloadErrors, uploadErrors, downloadAttachment, attachmentHost }
}

test('image, file and attachment-carrying post content carries resource markers and descriptive text', () => {
  const image = parseControllerFeishuInboundMessage(textEvent({
    message_id: 'om_parse_image', message_type: 'image', content: '![Image](img_parse_1)',
  }))
  assert.equal(image.ok, true)
  if (image.ok) {
    assert.deepEqual(image.message.attachments, [{ kind: 'image', key: 'img_parse_1' }])
    assert.equal(image.message.text, '')
  }

  const rawImage = parseControllerFeishuInboundMessage(textEvent({
    message_id: 'om_parse_image_raw', message_type: 'image',
    content: JSON.stringify({ image_key: 'img_parse_2' }),
  }))
  assert.equal(rawImage.ok, true)
  if (rawImage.ok) assert.deepEqual(rawImage.message.attachments, [{ kind: 'image', key: 'img_parse_2' }])

  const file = parseControllerFeishuInboundMessage(textEvent({
    message_id: 'om_parse_file', message_type: 'file',
    content: '<file key="file_parse_1" name="report.pdf"/>',
  }))
  assert.equal(file.ok, true)
  if (file.ok) {
    assert.deepEqual(file.message.attachments, [{ kind: 'file', key: 'file_parse_1', name: 'report.pdf' }])
    assert.equal(file.message.text, '')
  }

  const post = parseControllerFeishuInboundMessage(textEvent({
    message_id: 'om_parse_post', message_type: 'post',
    content: 'please look\n![Image](img_parse_3)\n<file key="file_parse_2" name="data.csv"/>',
  }))
  assert.equal(post.ok, true)
  if (post.ok) {
    assert.equal(post.message.text, 'please look', 'the resolved placeholders are stripped from the text')
    assert.deepEqual(post.message.attachments, [
      { kind: 'image', key: 'img_parse_3' },
      { kind: 'file', key: 'file_parse_2', name: 'data.csv' },
    ])
  }

  const rawPost = parseControllerFeishuInboundMessage(textEvent({
    message_id: 'om_parse_post_raw', message_type: 'post',
    content: JSON.stringify({
      zh_cn: {
        title: 'weekly',
        content: [[{ tag: 'text', text: 'see this' }, { tag: 'img', image_key: 'img_parse_4' }]],
        files: [{ file_key: 'file_parse_3', file_name: 'notes.md' }],
      },
    }),
  }))
  assert.equal(rawPost.ok, true)
  if (rawPost.ok) {
    assert.deepEqual(rawPost.message.attachments, [
      { kind: 'image', key: 'img_parse_4' },
      { kind: 'file', key: 'file_parse_3', name: 'notes.md' },
    ])
    assert.equal(rawPost.message.text, 'weekly\nsee this')
  }

  assert.deepEqual(controllerFeishuInboundAttachments('sticker', 'anything'), [],
    'a type this ticket does not list carries no resource marker')
  assert.deepEqual(controllerFeishuInboundAttachments('image', { no_key: true }), [])
  assert.deepEqual(controllerFeishuInboundAttachments('file', { file_key: 'file_1', file_name: 'a.txt' }),
    [{ kind: 'file', key: 'file_1', name: 'a.txt' }])
})

test('a bound p2p image is downloaded and staged as a native DSH image attachment receipt', async () => {
  const pipeline = fakeAttachmentPipeline()
  pipeline.files.set('img_unit_1', PNG_1X1)
  const h = await createHarness({
    downloadAttachment: pipeline.downloadAttachment,
    attachmentHost: pipeline.attachmentHost,
  })
  try {
    const outcome = await h.channel.handleEvent(textEvent({
      message_id: 'om_attach_image', message_type: 'image', content: '![Image](img_unit_1)',
    }))
    assert.equal(outcome.outcome, 'injected')
    if (outcome.outcome !== 'injected') return
    assert.equal(outcome.sessionId, SESSION)

    assert.deepEqual(pipeline.downloads, [
      { messageId: 'om_attach_image', kind: 'image', fileKey: 'img_unit_1' },
    ])
    assert.equal(pipeline.uploads.length, 1)
    const upload = pipeline.uploads[0]
    assert.ok(upload !== undefined)
    assert.equal(upload.kind, 'image')
    assert.equal(upload.mediaType, 'image/png')
    assert.equal(upload.sessionId, SESSION)
    assert.deepEqual([...upload.data], [...PNG_1X1])

    assert.equal(h.prompts.length, 1)
    assert.equal(h.prompts[0]?.mode, 'queue')
    assert.equal(h.prompts[0]?.sessionId, SESSION)
    assert.equal(h.prompts[0]?.requestId, outcome.requestId)
    assert.deepEqual(h.prompts[0]?.content, [{ type: 'file', receiptId: 'receipt-1' }],
      'the prompt cites the staged DSH upload receipt, not a local path')
    assert.equal(JSON.stringify(h.prompts[0]).includes('img_unit_1'), false,
      'no local path or file key is injected as prompt content')

    h.channel.observeSessionEvent(SESSION, { type: 'turn/start' })
    h.channel.observeSessionEvent(SESSION, {
      type: 'user/message',
      data: { source: { kind: 'user', rpcId: outcome.requestId } },
    })
    const origin = h.channel.feishuTurnOrigin(SESSION)
    assert.equal(origin?.messageId, 'om_attach_image')
    assert.equal(origin?.messageType, 'image')
    assert.equal(origin?.text, '')
    assert.equal(h.channel.isFeishuTurn(SESSION), true, 'the image turn is Feishu-originated')
    h.channel.observeSessionEvent(SESSION, { type: 'turn/end', data: { turn: 1 } })
  } finally {
    await h.close()
  }
})

test('a file attachment and its accompanying post text enter the one human message together', async () => {
  const pipeline = fakeAttachmentPipeline()
  const report = Buffer.from('quarterly report\n', 'utf8')
  pipeline.files.set('file_unit_1', report)
  const h = await createHarness({
    downloadAttachment: pipeline.downloadAttachment,
    attachmentHost: pipeline.attachmentHost,
  })
  try {
    const outcome = await h.channel.handleEvent(textEvent({
      message_id: 'om_attach_file',
      message_type: 'post',
      content: 'please read this\n<file key="file_unit_1" name="report.txt"/>',
    }))
    assert.equal(outcome.outcome, 'injected')
    assert.equal(pipeline.downloads.length, 1)
    assert.deepEqual(pipeline.downloads[0], {
      messageId: 'om_attach_file', kind: 'file', fileKey: 'file_unit_1', name: 'report.txt',
    })
    const upload = pipeline.uploads[0]
    assert.ok(upload !== undefined)
    assert.equal(upload.kind, 'file')
    assert.equal(upload.name, 'report.txt')
    assert.deepEqual([...upload.data], [...report])
    assert.deepEqual(h.prompts[0]?.content, [
      { type: 'text', text: 'please read this' },
      { type: 'file', receiptId: 'receipt-1' },
    ], 'the text and the native file receipt belong to the same prompt')
    if (outcome.outcome === 'injected') {
      h.channel.observeSessionEvent(SESSION, { type: 'turn/start' })
      h.channel.observeSessionEvent(SESSION, {
        type: 'user/message',
        data: { source: { kind: 'user', rpcId: outcome.requestId } },
      })
      assert.equal(h.channel.feishuTurnOrigin(SESSION)?.messageType, 'post')
      assert.equal(h.channel.feishuTurnOrigin(SESSION)?.text, 'please read this')
    }

    // A standalone `file` message with no text still injects its attachment.
    pipeline.files.set('file_unit_2', Buffer.from('second', 'utf8'))
    const only = await h.channel.handleEvent(textEvent({
      message_id: 'om_attach_file_only', message_type: 'file',
      content: '<file key="file_unit_2" name="second.txt"/>',
    }))
    assert.equal(only.outcome, 'injected')
    assert.deepEqual(h.prompts[1]?.content, [{ type: 'file', receiptId: 'receipt-2' }])
  } finally {
    await h.close()
  }
})

test('a failed attachment download replies readably to the triggering message and the next message still flows', async () => {
  const pipeline = fakeAttachmentPipeline()
  pipeline.downloadErrors.set('img_denied', new ControllerFeishuAttachmentError(
    'permission', 'permission denied: missing im:message:readonly scope',
  ))
  const h = await createHarness({
    downloadAttachment: pipeline.downloadAttachment,
    attachmentHost: pipeline.attachmentHost,
  })
  try {
    const failed = await h.channel.handleEvent(textEvent({
      message_id: 'om_attach_denied', message_type: 'image', content: '![Image](img_denied)',
    }))
    assert.equal(failed.outcome, 'failed')
    await h.channel.whenRepliesSettled()
    assert.equal(h.prompts.length, 0, 'the failed attachment is not injected')
    assert.equal(h.replies.length, 1, 'the triggering message gets readable feedback')
    const reply = h.replies[0]
    assert.ok(reply !== undefined)
    assert.equal(reply.messageId, 'om_attach_denied')
    assert.equal(reply.chatId, CHAT)
    assert.equal(reply.sessionId, SESSION)
    assert.equal(reply.format, 'text')
    assert.match(reply.text, /权限/u)
    assert.match(reply.text, /im:message:readonly/u)
    assert.equal(reply.idempotencyKey, controllerFeishuAttachmentFailureIdempotencyKey('om_attach_denied'))

    const ledger = JSON.parse(await readFile(join(h.dir, 'controller-feishu-inbound.json'), 'utf8')) as {
      messages: Record<string, { state: string; error?: string }>
    }
    assert.equal(ledger.messages.om_attach_denied?.state, 'failed')
    assert.match(ledger.messages.om_attach_denied?.error ?? '', /permission/u)

    const next = await h.channel.handleEvent(textEvent({ message_id: 'om_after_attach_failure', content: 'still here' }))
    assert.equal(next.outcome, 'injected', 'a failed attachment does not block the following message')
    assert.equal(h.prompts.length, 1)

    const duplicate = await h.channel.handleEvent(textEvent({
      message_id: 'om_attach_denied', message_type: 'image', content: '![Image](img_denied)',
    }))
    assert.equal(duplicate.outcome, 'ignored')
    if (duplicate.outcome === 'ignored') assert.equal(duplicate.reason, 'duplicate')
    await h.channel.whenRepliesSettled()
    assert.equal(pipeline.downloads.length, 1, 'a redelivered failed message is not downloaded again')
    assert.equal(h.replies.length, 1, 'a redelivered failed message does not produce a second feedback')
  } finally {
    await h.close()
  }
})

test('a malformed image or a failed DSH attachment admission replies readably instead of injecting a path', async () => {
  const pipeline = fakeAttachmentPipeline()
  pipeline.files.set('img_corrupt', Buffer.from('this is not an image'))
  const h = await createHarness({
    downloadAttachment: pipeline.downloadAttachment,
    attachmentHost: pipeline.attachmentHost,
  })
  try {
    const corrupt = await h.channel.handleEvent(textEvent({
      message_id: 'om_attach_corrupt', message_type: 'image', content: '![Image](img_corrupt)',
    }))
    assert.equal(corrupt.outcome, 'failed')
    await h.channel.whenRepliesSettled()
    assert.equal(h.prompts.length, 0)
    assert.equal(pipeline.uploads.length, 0, 'an unsupported format is refused before it reaches DSH')
    assert.match(h.replies[0]?.text ?? '', /格式不受支持/u)
    assert.equal(controllerFeishuImageMediaType(Buffer.from('nope')), undefined)
    assert.equal(controllerFeishuImageMediaType(PNG_1X1), 'image/png')
  } finally {
    await h.close()
  }

  const rejected = fakeAttachmentPipeline()
  rejected.files.set('img_too_large', PNG_1X1)
  rejected.uploadErrors.set('', new Error('attachment-invalid: IMAGE_TOO_LARGE'))
  const failingPrompt = await createHarness({
    downloadAttachment: rejected.downloadAttachment,
    attachmentHost: rejected.attachmentHost,
    prompt: async () => {
      throw new Error('session/attachment-invalid: IMAGE_TOO_LARGE')
    },
  })
  try {
    const outcome = await failingPrompt.channel.handleEvent(textEvent({
      message_id: 'om_attach_prompt_fail', message_type: 'image', content: '![Image](img_too_large)',
    }))
    assert.equal(outcome.outcome, 'failed')
    await failingPrompt.channel.whenRepliesSettled()
    assert.equal(failingPrompt.replies.length, 1)
    assert.match(failingPrompt.replies[0]?.text ?? '', /IMAGE_TOO_LARGE/u)
    assert.equal(failingPrompt.prompts.length, 0)
  } finally {
    await failingPrompt.close()
  }
})

test('attachment messages share the binding gate, unsupported-type filter and message_id dedupe before any download', async () => {
  const pipeline = fakeAttachmentPipeline()
  pipeline.files.set('img_gate_ok', PNG_1X1)
  const h = await createHarness({
    downloadAttachment: pipeline.downloadAttachment,
    attachmentHost: pipeline.attachmentHost,
  })
  try {
    const filtered = [
      textEvent({ message_id: 'om_gate_group', message_type: 'image', chat_type: 'group', content: '![Image](img_gate_1)' }),
      textEvent({ message_id: 'om_gate_other_chat', message_type: 'image', chat_id: OTHER_CHAT, content: '![Image](img_gate_2)' }),
      textEvent({ message_id: 'om_gate_bot', message_type: 'image', sender_type: 'bot', content: '![Image](img_gate_3)' }),
      textEvent({ message_id: 'om_gate_sticker', message_type: 'sticker', content: '![Image](img_gate_4)' }),
    ]
    for (const event of filtered) {
      const outcome = await h.channel.handleEvent(event)
      assert.equal(outcome.outcome, 'ignored')
    }
    assert.equal(pipeline.downloads.length, 0, 'no filtered attachment is downloaded')
    assert.equal(pipeline.uploads.length, 0)
    assert.equal(h.prompts.length, 0)

    const event = textEvent({
      message_id: 'om_gate_ok', message_type: 'image', content: '![Image](img_gate_ok)',
    })
    assert.equal((await h.channel.handleEvent(event)).outcome, 'injected')
    const again = await h.channel.handleEvent(event)
    assert.equal(again.outcome, 'ignored')
    if (again.outcome === 'ignored') assert.equal(again.reason, 'duplicate')
    assert.equal(pipeline.downloads.length, 1, 'a duplicate message is not downloaded twice')
    assert.equal(h.prompts.length, 1)
  } finally {
    await h.close()
  }
})

test('the default attachment downloader calls lark-cli +messages-resources-download and returns the saved bytes', async () => {
  interface SpawnSpec {
    argv: readonly string[]
    cwd: string
    stdio: { stdin: { data: string }; stdout: { maxBytes: number }; stderr: { maxBytes: number } }
    graceMs: number
    signal?: AbortSignal
  }
  const spawns: SpawnSpec[] = []
  const runtime: ControllerFeishuAttachmentSubprocessRuntime = {
    spawn(spec) {
      spawns.push(spec)
      const index = spec.argv.indexOf('--output')
      const output = join(spec.cwd, spec.argv[index + 1] ?? '')
      const written = writeFile(output, PNG_1X1)
      return {
        collected: {
          stdout: {
            readFrom: () => ({
              text: JSON.stringify({
                ok: true,
                identity: 'bot',
                data: { saved_path: output, size_bytes: PNG_1X1.byteLength },
              }),
            }),
          },
          stderr: { readFrom: () => ({ text: '' }) },
        },
        done: written.then(() => ({ exitCode: 0, signal: null })),
        terminate: () => undefined,
      }
    },
  }
  const downloader = createControllerFeishuAttachmentDownloader({
    subprocess: runtime,
    command: 'lark-cli-test',
    profile: 'free-bot',
  })
  const result = await downloader({ messageId: 'om_cli_dl', kind: 'image', fileKey: 'img_cli_1' })
  assert.deepEqual([...result.data], [...PNG_1X1])

  const spec = spawns[0]
  assert.ok(spec !== undefined)
  const argv = [...spec.argv]
  assert.equal(argv[0], 'lark-cli-test')
  assert.equal(argv[1], '--profile')
  assert.equal(argv[2], 'free-bot')
  assert.ok(argv.includes('im'))
  assert.ok(argv.includes('+messages-resources-download'))
  assert.equal(argv[argv.indexOf('--as') + 1], 'bot')
  assert.equal(argv[argv.indexOf('--message-id') + 1], 'om_cli_dl')
  assert.equal(argv[argv.indexOf('--file-key') + 1], 'img_cli_1')
  assert.equal(argv[argv.indexOf('--type') + 1], 'image')
  assert.ok(argv.includes('--output'))
  assert.deepEqual(spec.stdio.stdin, { data: '' })
  assert.equal(existsSync(spec.cwd), false, 'the private download directory is cleaned up')

  const failing = createControllerFeishuAttachmentDownloader({
    subprocess: {
      spawn: () => ({
        collected: {
          stderr: { readFrom: () => ({ text: 'permission denied: missing scope im:message:readonly' }) },
        },
        done: Promise.resolve({ exitCode: 1, signal: null }),
        terminate: () => undefined,
      }),
    },
    command: 'lark-cli-test',
  })
  await assert.rejects(
    () => failing({ messageId: 'om_cli_dl_fail', kind: 'file', fileKey: 'file_cli_1' }),
    (error: unknown) => error instanceof ControllerFeishuAttachmentError && error.code === 'permission',
  )
})

test('the channel discovers the Host attachment capability from the subprocess service context', async () => {
  const uploads: Array<{ sessionId: string; name?: string; mediaType?: string }> = []
  const fileUploads = {
    async uploadStream(request: { sessionId: string; data: AsyncIterable<Uint8Array>; name?: string }) {
      uploads.push({ sessionId: request.sessionId, ...(request.name === undefined ? {} : { name: request.name }) })
      for await (const _chunk of request.data) { /* consume */ }
      return { receiptId: 'ctx-receipt-file' }
    },
    async uploadImageStream(request: { sessionId: string; data: AsyncIterable<Uint8Array>; mediaType: string; name?: string }) {
      uploads.push({
        sessionId: request.sessionId,
        mediaType: request.mediaType,
        ...(request.name === undefined ? {} : { name: request.name }),
      })
      for await (const _chunk of request.data) { /* consume */ }
      return { receiptId: 'ctx-receipt-image' }
    },
  }
  const hostContext = {
    get(name: string): unknown {
      return name === 'fileUploads' ? fileUploads : undefined
    },
  }
  const pipeline = fakeAttachmentPipeline()
  pipeline.files.set('img_ctx_1', PNG_1X1)
  // The Host `subprocess` service is a Cordis Service carrying its ctx; the
  // channel discovers `ctx.get('fileUploads')` from it (attachmentHost omitted).
  const h = await createHarness({
    downloadAttachment: pipeline.downloadAttachment,
    subprocess: { ctx: hostContext } as never,
  })
  try {
    const outcome = await h.channel.handleEvent(textEvent({
      message_id: 'om_ctx_image', message_type: 'image', content: '![Image](img_ctx_1)',
    }))
    assert.equal(outcome.outcome, 'injected')
    assert.equal(uploads.length, 1)
    assert.deepEqual(uploads[0], { sessionId: SESSION, mediaType: 'image/png' })
    assert.deepEqual(h.prompts[0]?.content, [{ type: 'file', receiptId: 'ctx-receipt-image' }])
  } finally {
    await h.close()
  }
})

/* -------------------------------------------------------------------------- */
/* Inbound reaction acknowledgement (ticket 17)                               */
/* -------------------------------------------------------------------------- */

test('every accepted human message type gets exactly one reaction acknowledgement from the allowed set', async () => {
  const pipeline = fakeAttachmentPipeline()
  pipeline.files.set('img_react_1', PNG_1X1)
  pipeline.files.set('file_react_1', Buffer.from('quarterly report\n', 'utf8'))
  const h = await createHarness({
    downloadAttachment: pipeline.downloadAttachment,
    attachmentHost: pipeline.attachmentHost,
  })
  try {
    const text = await h.channel.handleEvent(textEvent({ message_id: 'om_react_text', content: 'hello' }))
    assert.equal(text.outcome, 'injected')
    const post = await h.channel.handleEvent(textEvent({
      message_id: 'om_react_post', message_type: 'post', content: 'Weekly plan',
    }))
    assert.equal(post.outcome, 'injected')
    const image = await h.channel.handleEvent(textEvent({
      message_id: 'om_react_image', message_type: 'image', content: '![Image](img_react_1)',
    }))
    assert.equal(image.outcome, 'injected')
    const file = await h.channel.handleEvent(textEvent({
      message_id: 'om_react_file',
      message_type: 'post',
      content: '请查收\n<file key="file_react_1" name="report.txt"/>',
    }))
    assert.equal(file.outcome, 'injected')
    await h.channel.whenReactionsSettled()

    assert.deepEqual(
      h.reactions.map(reaction => reaction.messageId),
      ['om_react_text', 'om_react_post', 'om_react_image', 'om_react_file'],
      'exactly one reaction per accepted message, on the human message itself',
    )
    assert.deepEqual(h.reactions.map(reaction => reaction.chatId), [CHAT, CHAT, CHAT, CHAT])
    for (const reaction of h.reactions) {
      assert.ok(
        (CONTROLLER_FEISHU_INBOUND_REACTION_EMOJIS as readonly string[]).includes(reaction.emojiType),
        `the ${reaction.emojiType} emoji is one of the acknowledgement set`,
      )
    }
    assert.equal(h.prompts.length, 4, 'a reaction is not a message: the queued prompts are unchanged')
    assert.deepEqual(h.prompts[0]?.content, [{ type: 'text', text: 'hello' }],
      'the human message content is never rewritten by the acknowledgement')
    assert.equal(h.replies.length, 0, 'the acknowledgement sends no chat message')
  } finally {
    await h.close()
  }
})

test('the acknowledgement emoji is drawn randomly from the hand-picked received / working set', () => {
  assert.deepEqual([...CONTROLLER_FEISHU_INBOUND_REACTION_EMOJIS], [
    'OnIt', 'OK', 'THUMBSUP', 'CheckMark', 'OneSecond', 'Typing', 'Get', 'SMILE',
  ])
  assert.equal(pickControllerFeishuInboundReactionEmoji(() => 0), 'OnIt')
  assert.equal(pickControllerFeishuInboundReactionEmoji(() => 0.9999999), 'SMILE')
  assert.equal(pickControllerFeishuInboundReactionEmoji(() => Number.NaN), 'OnIt',
    'a broken random source still yields a member of the set')
  assert.equal(pickControllerFeishuInboundReactionEmoji(() => -1), 'OnIt')
  assert.equal(pickControllerFeishuInboundReactionEmoji(() => 4), 'SMILE')

  const reachable = new Set<string>()
  for (let index = 0; index < CONTROLLER_FEISHU_INBOUND_REACTION_EMOJIS.length; index += 1) {
    const random = (): number => (index + 0.5) / CONTROLLER_FEISHU_INBOUND_REACTION_EMOJIS.length
    reachable.add(pickControllerFeishuInboundReactionEmoji(random))
  }
  assert.deepEqual([...reachable].sort(), [...CONTROLLER_FEISHU_INBOUND_REACTION_EMOJIS].sort(),
    'every member of the set is reachable')

  const drawn = new Set<string>()
  for (let index = 0; index < 80; index += 1) drawn.add(pickControllerFeishuInboundReactionEmoji())
  assert.ok(drawn.size > 1, 'the default source varies instead of always picking the same emoji')
})

test('each accepted message draws its own emoji, so acknowledgements vary between messages', async () => {
  const h = await createHarness()
  try {
    for (let index = 0; index < 24; index += 1) {
      const outcome = await h.channel.handleEvent(textEvent({
        message_id: `om_react_random_${index}`,
        content: `message ${index}`,
      }))
      assert.equal(outcome.outcome, 'injected')
    }
    await h.channel.whenReactionsSettled()
    assert.equal(h.reactions.length, 24)
    const distinct = new Set(h.reactions.map(reaction => reaction.emojiType))
    assert.ok(distinct.size > 1, 'the acknowledgement is not a fixed bot stamp')
    for (const emoji of distinct) {
      assert.ok((CONTROLLER_FEISHU_INBOUND_REACTION_EMOJIS as readonly string[]).includes(emoji))
    }
    assert.equal(h.prompts.length, 24)
  } finally {
    await h.close()
  }
})

test('ignored messages, duplicates and a redelivery after a restart never get a reaction', async () => {
  const h = await createHarness()
  const restartedReactions: ControllerFeishuReactionRequest[] = []
  let restarted: ReturnType<typeof createControllerFeishuChannel> | undefined
  try {
    const ignored: Array<[string, Record<string, unknown>]> = [
      ['group chat', textEvent({ message_id: 'om_react_group', chat_type: 'group' })],
      ['other chat', textEvent({ message_id: 'om_react_other', chat_id: OTHER_CHAT })],
      ['bot sender', textEvent({ message_id: 'om_react_bot', sender_type: 'bot' })],
      ['the bot own open id', textEvent({ message_id: 'om_react_bot_id', sender_id: BOT })],
      ['unsupported type', textEvent({ message_id: 'om_react_audio', message_type: 'audio' })],
      ['empty text', textEvent({ message_id: 'om_react_empty', content: '   ' })],
    ]
    for (const [label, event] of ignored) {
      const outcome = await h.channel.handleEvent(event)
      assert.equal(outcome.outcome, 'ignored', label)
    }
    await h.channel.whenReactionsSettled()
    assert.equal(h.reactions.length, 0, 'an ignored message is never acknowledged')

    const event = textEvent({ message_id: 'om_react_once', content: 'only once' })
    assert.equal((await h.channel.handleEvent(event)).outcome, 'injected')
    const duplicate = await h.channel.handleEvent(event)
    assert.equal(duplicate.outcome, 'ignored')
    if (duplicate.outcome === 'ignored') assert.equal(duplicate.reason, 'duplicate')
    await h.channel.whenReactionsSettled()
    assert.equal(h.reactions.length, 1, 'a duplicate delivery does not react again')
    assert.equal(h.prompts.length, 1)

    // A fresh channel over the same persisted ledger is the Host-restart view.
    restarted = createControllerFeishuChannel({
      bindingStore: h.bindingStore,
      profile: () => PROFILE,
      controllerSessionId: () => SESSION,
      prompt: async () => undefined,
      dedupeStore: h.dedupeStore,
      now: () => NOW_MS,
      newRequestId: () => 'react-restart-req',
      reaction: (request) => {
        restartedReactions.push(request)
      },
    })
    const afterRestart = await restarted.handleEvent(event)
    assert.equal(afterRestart.outcome, 'ignored')
    await restarted.whenReactionsSettled()
    assert.equal(restartedReactions.length, 0,
      'the durable claim refused the redelivery, so a restart cannot react twice')
  } finally {
    restarted?.stop()
    await h.close()
  }

  const noSession = await createHarness({ controllerSessionId: null })
  try {
    const outcome = await noSession.channel.handleEvent(textEvent({ message_id: 'om_react_no_session' }))
    assert.equal(outcome.outcome, 'ignored')
    if (outcome.outcome === 'ignored') assert.equal(outcome.reason, 'no-controller-session')
    await noSession.channel.whenReactionsSettled()
    assert.equal(noSession.reactions.length, 0, 'a message with no controller Session is never acknowledged')
  } finally {
    await noSession.close()
  }
})

test('the reaction starts after the dedupe claim and before command dispatch and attachment download', async () => {
  const pipeline = fakeAttachmentPipeline()
  pipeline.files.set('img_react_order', PNG_1X1)
  const events: string[] = []
  const h = await createHarness({
    reaction: () => {
      events.push('reaction')
    },
    downloadAttachment: async (request) => {
      events.push('download')
      return pipeline.downloadAttachment(request)
    },
    attachmentHost: pipeline.attachmentHost,
  })
  try {
    h.channel.registerInboundTextHandler(() => {
      events.push('handler')
      return false
    })

    const text = await h.channel.handleEvent(textEvent({ message_id: 'om_react_order_text', content: 'order' }))
    assert.equal(text.outcome, 'injected')
    await h.channel.whenReactionsSettled()
    assert.deepEqual(events.slice(0, 2), ['reaction', 'handler'],
      'the claim, then the reaction, then the slash-command extension point')

    events.length = 0
    const image = await h.channel.handleEvent(textEvent({
      message_id: 'om_react_order_image', message_type: 'image', content: '![Image](img_react_order)',
    }))
    assert.equal(image.outcome, 'injected')
    await h.channel.whenReactionsSettled()
    assert.deepEqual(events.slice(0, 2), ['reaction', 'download'],
      'the reaction is started before the attachment download')
  } finally {
    await h.close()
  }
})

test('a failing acknowledgement only warns; the message is still injected once and never retried', async () => {
  let attempts = 0
  const h = await createHarness({
    reaction: async () => {
      attempts += 1
      throw new Error('lark-cli im reactions create failed (exit code 1): no permission')
    },
  })
  try {
    const outcome = await h.channel.handleEvent(textEvent({
      message_id: 'om_react_fail', content: 'still injected',
    }))
    assert.equal(outcome.outcome, 'injected')
    assert.equal(h.prompts.length, 1)
    assert.deepEqual(h.prompts[0]?.content, [{ type: 'text', text: 'still injected' }])
    await h.channel.whenReactionsSettled()
    assert.equal(attempts, 1, 'a failed acknowledgement is not retried')
    assert.ok(
      h.warnings.some(message => message.includes('om_react_fail') && /reaction acknowledgement/u.test(message)),
      'the failure is one readable warning',
    )
    await pause(30)
    assert.equal(attempts, 1, 'no retry is scheduled later')
    assert.equal(h.replies.length, 0, 'a failed acknowledgement sends no message')
  } finally {
    await h.close()
  }
})

test('an acknowledgement that never completes does not delay the injection', async () => {
  let release: () => void = () => undefined
  const started: string[] = []
  const h = await createHarness({
    reaction: (request) => {
      started.push(request.messageId)
      return new Promise<void>((resolve) => {
        release = () => resolve()
      })
    },
  })
  try {
    const outcome = await h.channel.handleEvent(textEvent({
      message_id: 'om_react_hang', content: 'do not wait for me',
    }))
    assert.equal(outcome.outcome, 'injected', 'the injection does not wait for the reaction')
    assert.equal(h.prompts.length, 1)
    assert.deepEqual(started, ['om_react_hang'])
    release()
    await h.channel.whenReactionsSettled()
  } finally {
    await h.close()
  }
})

test('the default reaction sender calls lark-cli im reactions create as the bot on the human message', async () => {
  interface Plan { exitCode?: number | null; stderr?: string }
  const plans: Plan[] = [{ exitCode: 0 }, { exitCode: 1, stderr: 'reaction not allowed' }]
  const spawns: Array<Parameters<ControllerFeishuReactionSubprocessRuntime['spawn']>[0]> = []
  let terminated = false
  const runtime: ControllerFeishuReactionSubprocessRuntime = {
    spawn(spec) {
      spawns.push(spec)
      const plan = plans.shift() ?? { exitCode: 0 }
      return {
        collected: {
          stdout: { readFrom: () => ({ text: '' }) },
          stderr: { readFrom: () => ({ text: plan.stderr ?? '' }) },
        },
        done: Promise.resolve({ exitCode: plan.exitCode ?? 0, signal: null }),
        terminate: () => {
          terminated = true
        },
      }
    },
  }
  const sender = createControllerFeishuReactionSender({
    subprocess: runtime,
    command: 'lark-cli-test',
    profile: 'free-bot',
    cwd: '/tmp',
  })
  const request: ControllerFeishuReactionRequest = {
    chatId: CHAT,
    messageId: 'om_cli_reaction',
    emojiType: 'OnIt',
  }
  await sender(request)

  const first = spawns[0]
  assert.ok(first !== undefined)
  assert.equal(first.argv[0], 'lark-cli-test')
  assert.equal(first.argv[1], '--profile')
  assert.equal(first.argv[2], 'free-bot')
  assert.deepEqual(first.argv.slice(3), [
    'im', 'reactions', 'create', '--as', 'bot',
    '--message-id', 'om_cli_reaction',
    '--data', JSON.stringify({ reaction_type: { emoji_type: 'OnIt' } }),
  ])
  assert.equal(first.cwd, '/tmp')
  assert.deepEqual(first.stdio.stdin, { data: '' })
  assert.equal(first.argv.includes('+messages-reply'), false, 'a reaction is not a reply')

  await assert.rejects(
    () => Promise.resolve(sender({ ...request, messageId: 'om_cli_reaction_fail' })),
    /lark-cli im reactions create failed \(exit code 1\): reaction not allowed/,
  )
  await assert.rejects(
    () => Promise.resolve(createControllerFeishuReactionSender({})(request)),
    /no subprocess service/,
  )

  const hanging = createControllerFeishuReactionSender({
    timeoutMs: 10,
    subprocess: {
      spawn: () => ({
        collected: {},
        done: new Promise(() => undefined),
        terminate: () => {
          terminated = true
        },
      }),
    },
  })
  await assert.rejects(() => Promise.resolve(hanging(request)), /timed out after 10ms/)
  assert.equal(terminated, true, 'a timed-out reaction is terminated')
})
