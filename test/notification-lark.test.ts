import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  annotateThreadFallback,
  buildLarkPostPayload,
  createLarkCliNotifyTransport,
  DEFAULT_LARK_CLI_COMMAND,
  DEFAULT_LARK_CLI_TIMEOUT_MS,
  larkCliIdempotencyKey,
  latestThreadMessageId,
  LARK_CLI_IDEMPOTENCY_KEY_LIMIT,
  splitPostMarkdown,
} from '../src/notification-lark.js'
import type {
  LarkCliNotifyTransportOptions,
  LarkPostPayload,
  NotifySubprocessHandle,
  NotifySubprocessOutcome,
  NotifySubprocessOutputReader,
  NotifySubprocessRuntime,
  NotifySubprocessSpawnSpec,
} from '../src/notification-lark.js'
import type { NotifyTransportMessage } from '../src/notification-transport.js'
import { createNotificationSender } from '../src/notification-send.js'
import type { NotificationStore } from '../src/notification-store.js'
import type { NotifyEvent } from '../src/notification-events.js'
import type { NotifyOperations } from '../src/notify-operations.js'

const CHAT = 'oc_allowlisted_chat'
const OTHER_CHAT = 'oc_not_allowlisted_chat'
const THREAD = 'omt_thread_123'
const COMMAND = '/opt/homebrew/bin/lark-cli'
const LATEST = 'om_latest_in_thread'
const POST_TITLE = '[Superagent needs a human] demo'
const MARKDOWN_BODY = '**What happened:**\n- one\n\n`superagent_task`'
const MARKDOWN = `## ${POST_TITLE}\n\n${MARKDOWN_BODY}`
const EXPECTED_POST = {
  zh_cn: {
    title: POST_TITLE,
    content: [[{ tag: 'md', text: MARKDOWN_BODY }]],
  },
} as const

interface FakeResponse {
  exitCode?: number | null
  signal?: string | null
  stdout?: string
  stderr?: string
  /** Throw synchronously from spawn. */
  spawnError?: unknown
  /** Reject the handle's done promise. */
  doneError?: unknown
  /** Keep the child running until its signal is aborted. */
  hang?: boolean
}

type Responder = (argv: readonly string[], spec: NotifySubprocessSpawnSpec) => FakeResponse

/** A structural fake of the DSH Host's `ctx.subprocess` service. */
class FakeSubprocess implements NotifySubprocessRuntime {
  readonly calls: NotifySubprocessSpawnSpec[] = []
  terminations = 0
  private readonly responder: Responder

  constructor(responder: Responder = () => ({})) {
    this.responder = responder
  }

  spawn(spec: NotifySubprocessSpawnSpec): NotifySubprocessHandle {
    this.calls.push(spec)
    const response = this.responder(spec.argv, spec)
    if (response.spawnError !== undefined) throw response.spawnError
    const stdout: NotifySubprocessOutputReader = { readFrom: () => ({ text: response.stdout ?? '' }) }
    const stderr: NotifySubprocessOutputReader = { readFrom: () => ({ text: response.stderr ?? '' }) }
    let done: Promise<NotifySubprocessOutcome>
    if (response.doneError !== undefined) {
      done = Promise.reject(response.doneError)
    } else if (response.hang === true) {
      done = new Promise<NotifySubprocessOutcome>((resolve) => {
        spec.signal?.addEventListener('abort', () => {
          resolve({ exitCode: null, signal: 'SIGTERM' })
        }, { once: true })
      })
    } else {
      done = Promise.resolve({
        exitCode: response.exitCode === undefined ? 0 : response.exitCode,
        signal: response.signal ?? null,
      })
    }
    return {
      collected: { stdout, stderr },
      done,
      terminate: () => {
        this.terminations += 1
      },
    }
  }
}

function transportWith(
  fake: NotifySubprocessRuntime,
  overrides: Partial<LarkCliNotifyTransportOptions> = {},
) {
  return createLarkCliNotifyTransport({
    subprocess: fake,
    command: COMMAND,
    chatAllowlist: [CHAT],
    timeoutMs: 2_000,
    ...overrides,
  })
}

function flagValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag)
  return index === -1 ? undefined : argv[index + 1]
}

function subcommand(argv: readonly string[]): string | undefined {
  return argv.find(argument => argument.startsWith('+'))
}

/** Parse the post JSON a transport put on stdin. */
function postPayload(spec: NotifySubprocessSpawnSpec): LarkPostPayload {
  const stdin = spec.stdio.stdin
  assert.ok(stdin !== undefined && typeof stdin === 'object', 'a post payload is on stdin')
  return JSON.parse(stdin.data) as LarkPostPayload
}

function threadResponder(latest = LATEST, sendResponse: FakeResponse = {}): Responder {
  return (argv) => {
    if (argv.includes('+threads-messages-list')) {
      return { exitCode: 0, stdout: JSON.stringify({ items: [{ message_id: latest }] }) }
    }
    if (argv.includes('+messages-send') || argv.includes('+messages-reply')) return sendResponse
    return {}
  }
}

test('the lark-cli transport sends chat Markdown as an explicit post JSON over ctx.subprocess', async () => {
  const fake = new FakeSubprocess()
  const transport = transportWith(fake)
  assert.equal(transport.name, 'lark-cli')

  const message: NotifyTransportMessage = {
    chatId: CHAT,
    text: MARKDOWN,
    idempotencyKey: 'sa-version-key',
  }
  assert.deepEqual(await transport.send(message), { delivered: true })
  assert.equal(fake.calls.length, 1)

  const spec = fake.calls[0]
  assert.equal(spec.argv[0], COMMAND)
  assert.equal(spec.argv[1], 'im')
  assert.equal(subcommand(spec.argv), '+messages-send')
  assert.equal(flagValue(spec.argv, '--as'), 'bot')
  assert.equal(flagValue(spec.argv, '--chat-id'), CHAT)
  assert.equal(flagValue(spec.argv, '--msg-type'), 'post')
  assert.equal(flagValue(spec.argv, '--content'), '-')
  assert.equal(spec.argv.includes('--markdown'), false, 'post notifications no longer use --markdown -')
  assert.equal(flagValue(spec.argv, '--idempotency-key'), 'sa-version-key')
  assert.equal(spec.argv.includes('--profile'), false, 'an empty profile adds no flag')
  assert.equal(spec.argv.includes('--reply-in-thread'), false)
  assert.deepEqual(postPayload(spec), EXPECTED_POST, 'the exact post JSON carries the title and Markdown body')
  assert.equal(postPayload(spec).zh_cn.content[0][0].text.includes(POST_TITLE), false, 'the title is not repeated in the body')
  assert.equal(spec.cwd, process.cwd())
  assert.ok(spec.stdio.stdout && typeof spec.stdio.stdout === 'object')
  assert.ok(spec.stdio.stderr && typeof spec.stdio.stderr === 'object')
  assert.ok(spec.graceMs > 0)
})

test('splitPostMarkdown takes the first Markdown heading as the post title and removes it from the body', () => {
  assert.deepEqual(
    splitPostMarkdown('## [Superagent needs a human] demo\n\n**bold**\n- one\n\n`superagent_task`\n'),
    {
      title: '[Superagent needs a human] demo',
      body: '**bold**\n- one\n\n`superagent_task`\n',
    },
  )
  assert.deepEqual(
    splitPostMarkdown('intro\n\n## First title\n\nbody\n\n### Second heading stays\n\nmore'),
    { title: 'First title', body: 'intro\n\nbody\n\n### Second heading stays\n\nmore' },
    'only the first heading becomes the title; later headings stay in the body',
  )
  assert.deepEqual(
    splitPostMarkdown('   ### Spaced title ###\nbody'),
    { title: 'Spaced title', body: 'body' },
    'an ATX heading may be indented and carry closing hashes',
  )
  assert.deepEqual(
    splitPostMarkdown('## Only title\n'),
    { title: 'Only title', body: '' },
  )
})

test('a message without a Markdown heading keeps its text unchanged and sends an empty title', () => {
  const plain = 'plain **text**\n\n- one\n\n`code`'
  assert.deepEqual(splitPostMarkdown(plain), { title: '', body: plain })
  assert.deepEqual(buildLarkPostPayload(plain), {
    zh_cn: { title: '', content: [[{ tag: 'md', text: plain }]] },
  })
})

test('a heading inside a fenced code block is not the post title', () => {
  const text = '```\n## not the title\n```\n\n## Real title\n\n**bold** body'
  assert.deepEqual(splitPostMarkdown(text), {
    title: 'Real title',
    body: '```\n## not the title\n```\n\n**bold** body',
  })
})

test('buildLarkPostPayload wraps the extracted title and Markdown body in the exact zh_cn post JSON', () => {
  assert.deepEqual(buildLarkPostPayload(MARKDOWN), EXPECTED_POST)
})

test('the lark-cli transport sends a headingless message with an empty post title and unchanged md content', async () => {
  const fake = new FakeSubprocess()
  const plain = 'plain **text**\n\n- one\n\n`code`'
  assert.deepEqual(await transportWith(fake).send({ chatId: CHAT, text: plain }), { delivered: true })
  const spec = fake.calls[0]
  assert.equal(flagValue(spec.argv, '--msg-type'), 'post')
  assert.equal(flagValue(spec.argv, '--content'), '-')
  assert.equal(spec.argv.includes('--markdown'), false)
  assert.deepEqual(postPayload(spec), {
    zh_cn: { title: '', content: [[{ tag: 'md', text: plain }]] },
  })
})

test('the profile option is passed to lark-cli on every invocation', async () => {
  const fake = new FakeSubprocess(threadResponder())
  const transport = transportWith(fake, { profile: 'superagent' })
  const result = await transport.send({
    chatId: CHAT,
    threadId: THREAD,
    text: MARKDOWN,
    idempotencyKey: 'key-with-profile',
  })
  assert.deepEqual(result, { delivered: true })
  assert.equal(fake.calls.length, 2)
  for (const spec of fake.calls) {
    assert.equal(spec.argv[0], COMMAND)
    assert.equal(spec.argv[1], '--profile')
    assert.equal(spec.argv[2], 'superagent')
    assert.equal(spec.argv[3], 'im')
    assert.equal(flagValue(spec.argv, '--profile'), 'superagent')
  }
})

test('a thread target resolves its latest message and replies in the thread', async () => {
  const fake = new FakeSubprocess(threadResponder())
  const transport = transportWith(fake)
  const message: NotifyTransportMessage = {
    chatId: CHAT,
    threadId: THREAD,
    text: MARKDOWN,
    idempotencyKey: 'key-thread',
  }
  assert.deepEqual(await transport.send(message), { delivered: true })
  assert.equal(fake.calls.length, 2, 'one lookup plus one reply')

  const lookup = fake.calls[0]
  assert.equal(subcommand(lookup.argv), '+threads-messages-list')
  assert.equal(flagValue(lookup.argv, '--thread'), THREAD)
  assert.equal(flagValue(lookup.argv, '--as'), 'bot')
  assert.equal(flagValue(lookup.argv, '--order'), 'desc')
  assert.equal(flagValue(lookup.argv, '--page-size'), '1')
  assert.equal(lookup.argv.includes('--chat-id'), false)
  assert.equal(lookup.stdio.stdin, 'ignore')

  const reply = fake.calls[1]
  assert.equal(subcommand(reply.argv), '+messages-reply')
  assert.equal(flagValue(reply.argv, '--message-id'), LATEST)
  assert.equal(flagValue(reply.argv, '--as'), 'bot')
  assert.equal(reply.argv.includes('--reply-in-thread'), true)
  assert.equal(flagValue(reply.argv, '--msg-type'), 'post')
  assert.equal(flagValue(reply.argv, '--content'), '-')
  assert.equal(reply.argv.includes('--markdown'), false)
  assert.equal(flagValue(reply.argv, '--idempotency-key'), 'key-thread')
  assert.equal(reply.argv.includes('--chat-id'), false, 'a reply is addressed by message id')
  assert.deepEqual(postPayload(reply), EXPECTED_POST, 'a threaded reply sends the same post JSON')
})

test('an unresolvable thread falls back to the chat with the thread id in the body', async () => {
  const failures: Array<[string, FakeResponse]> = [
    ['non-zero list exit', { exitCode: 1, stderr: 'thread not found' }],
    ['empty items', { exitCode: 0, stdout: JSON.stringify({ items: [] }) }],
    ['unreadable output', { exitCode: 0, stdout: 'not json' }],
    ['list spawn ENOENT', { spawnError: Object.assign(new Error('spawn lark-cli ENOENT'), { code: 'ENOENT' }) }],
  ]
  for (const [label, listResponse] of failures) {
    const fake = new FakeSubprocess((argv) => {
      if (argv.includes('+threads-messages-list')) return listResponse
      if (argv.includes('+messages-send')) return {}
      return { exitCode: 1, stderr: 'unexpected command' }
    })
    const transport = transportWith(fake)
    const result = await transport.send({
      chatId: CHAT,
      threadId: THREAD,
      text: MARKDOWN,
      idempotencyKey: 'key-fallback',
    })
    assert.deepEqual(result, { delivered: true }, label)
    assert.equal(fake.calls.length, 2, label)
    const send = fake.calls[1]
    assert.equal(subcommand(send.argv), '+messages-send', label)
    assert.equal(flagValue(send.argv, '--chat-id'), CHAT, label)
    assert.equal(flagValue(send.argv, '--msg-type'), 'post', label)
    assert.equal(flagValue(send.argv, '--content'), '-', label)
    assert.equal(send.argv.includes('--markdown'), false, label)
    assert.equal(flagValue(send.argv, '--idempotency-key'), 'key-fallback', label)
    assert.equal(send.argv.includes('--reply-in-thread'), false, label)
    const payload = postPayload(send)
    assert.equal(payload.zh_cn.title, POST_TITLE, label)
    const body = payload.zh_cn.content[0][0].text
    assert.ok(body.startsWith(MARKDOWN_BODY), `${label}: the original Markdown body is kept verbatim`)
    assert.equal(body.includes(POST_TITLE), false, `${label}: the title is not repeated in the body`)
    assert.match(body, /^---$/mu, label)
    assert.ok(body.includes(THREAD), `${label}: the fallback body names the thread id`)
    assert.ok(body.includes('sent to the chat'), label)
  }
})

test('a failed thread reply stays failed and is not re-sent to the chat', async () => {
  const fake = new FakeSubprocess((argv) => {
    if (argv.includes('+threads-messages-list')) {
      return { exitCode: 0, stdout: JSON.stringify({ items: [{ message_id: LATEST }] }) }
    }
    if (argv.includes('+messages-reply')) return { exitCode: 1, stderr: 'permission denied' }
    return {}
  })
  const result = await transportWith(fake).send({
    chatId: CHAT,
    threadId: THREAD,
    text: MARKDOWN,
    idempotencyKey: 'key-reply-failed',
  })
  assert.equal(result.delivered, false)
  assert.equal(result.code, 'command-failed')
  assert.match(result.detail ?? '', /permission denied/u)
  assert.equal(fake.calls.length, 2)
  assert.equal(fake.calls.some(spec => spec.argv.includes('+messages-send')), false)
  assert.equal(flagValue(fake.calls[1].argv, '--msg-type'), 'post')
  assert.equal(flagValue(fake.calls[1].argv, '--content'), '-')
  assert.deepEqual(postPayload(fake.calls[1]), EXPECTED_POST)
})

test('an empty chatAllowlist fails closed without spawning lark-cli', async () => {
  const fake = new FakeSubprocess()
  const transport = transportWith(fake, { chatAllowlist: [] })
  const result = await transport.send({ chatId: CHAT, text: MARKDOWN })
  assert.equal(result.delivered, false)
  assert.equal(result.code, 'chat-not-allowed')
  assert.match(result.detail ?? '', /chatAllowlist is empty/u)
  assert.match(result.detail ?? '', /fail closed/u)
  assert.equal(fake.calls.length, 0)
})

test('a chat outside the allowlist fails closed without spawning lark-cli', async () => {
  const fake = new FakeSubprocess()
  const result = await transportWith(fake, { chatAllowlist: [CHAT] }).send({
    chatId: OTHER_CHAT,
    text: MARKDOWN,
  })
  assert.equal(result.delivered, false)
  assert.equal(result.code, 'chat-not-allowed')
  assert.match(result.detail ?? '', new RegExp(OTHER_CHAT, 'u'))
  assert.equal(fake.calls.length, 0)
})

test('the allowlist is trimmed and only listed chats may send', async () => {
  const fake = new FakeSubprocess()
  const transport = transportWith(fake, { chatAllowlist: [` ${CHAT} `, OTHER_CHAT] })
  assert.deepEqual(await transport.send({ chatId: CHAT, text: 'hello' }), { delivered: true })
  assert.equal(fake.calls.length, 1)
  const refused = await transport.send({ chatId: 'oc_still_refused', text: 'hello' })
  assert.equal(refused.code, 'chat-not-allowed')
  assert.equal(fake.calls.length, 1)
})

test('a missing subprocess service reports transport-unavailable without throwing', async () => {
  const transport = createLarkCliNotifyTransport({ chatAllowlist: [CHAT] })
  const result = await transport.send({ chatId: CHAT, text: MARKDOWN })
  assert.equal(result.delivered, false)
  assert.equal(result.code, 'transport-unavailable')
  assert.match(result.detail ?? '', /ctx\.subprocess/u)
})

test('a non-zero exit returns command-failed with the stderr detail and does not throw', async () => {
  const fake = new FakeSubprocess(() => ({ exitCode: 1, stderr: 'permission denied for chat' }))
  const result = await transportWith(fake).send({ chatId: CHAT, text: MARKDOWN })
  assert.equal(result.delivered, false)
  assert.equal(result.code, 'command-failed')
  assert.match(result.detail ?? '', /permission denied for chat/u)
  assert.match(result.detail ?? '', /\+messages-send/u)
  assert.equal(fake.calls.length, 1)
  assert.equal(flagValue(fake.calls[0].argv, '--msg-type'), 'post')
  assert.deepEqual(postPayload(fake.calls[0]), EXPECTED_POST)
})

test('a not-logged-in failure is classified as not-authenticated', async () => {
  const fake = new FakeSubprocess(() => ({
    exitCode: 1,
    stderr: 'Error: not logged in. Run lark-cli auth login first.',
  }))
  const result = await transportWith(fake).send({ chatId: CHAT, text: MARKDOWN })
  assert.equal(result.delivered, false)
  assert.equal(result.code, 'not-authenticated')
  assert.match(result.detail ?? '', /not logged in/u)
})

test('a missing lark-cli executable returns command-not-found from a spawn or done failure', async () => {
  const missing = Object.assign(new Error('spawn lark-cli ENOENT'), { code: 'ENOENT' })
  for (const response of [{ spawnError: missing }, { doneError: missing }] as FakeResponse[]) {
    const fake = new FakeSubprocess(() => response)
    const result = await transportWith(fake).send({ chatId: CHAT, text: MARKDOWN })
    assert.equal(result.delivered, false)
    assert.equal(result.code, 'command-not-found')
    assert.match(result.detail ?? '', /ENOENT/u)
    assert.equal(fake.calls.length, 1)
  }
})

test('a timeout aborts the child and returns command-timeout without throwing', async () => {
  const fake = new FakeSubprocess(() => ({ hang: true }))
  const transport = transportWith(fake, { timeoutMs: 10 })
  const started = Date.now()
  const result = await transport.send({ chatId: CHAT, text: MARKDOWN })
  assert.equal(result.delivered, false)
  assert.equal(result.code, 'command-timeout')
  assert.match(result.detail ?? '', /timed out after 10ms/u)
  assert.equal(fake.calls.length, 1)
  assert.equal(fake.calls[0].signal?.aborted, true, 'the spawn signal was aborted')
  assert.equal(flagValue(fake.calls[0].argv, '--msg-type'), 'post')
  assert.deepEqual(postPayload(fake.calls[0]), EXPECTED_POST, 'the timed-out send still carried the post payload')
  assert.ok(fake.terminations >= 1, 'the managed range was asked to terminate')
  assert.ok(Date.now() - started < 1_000, 'the timeout settles promptly')
})

test('the idempotency key is stable, at most 50 characters and always on the wire', async () => {
  const fake = new FakeSubprocess()
  const transport = transportWith(fake)
  const message: NotifyTransportMessage = { chatId: CHAT, text: MARKDOWN }
  await transport.send(message)
  await transport.send(message)
  const first = flagValue(fake.calls[0].argv, '--idempotency-key')
  const second = flagValue(fake.calls[1].argv, '--idempotency-key')
  assert.ok(first !== undefined)
  assert.equal(first, second, 'a retry of the same message uses the same key')
  assert.ok(first.length <= LARK_CLI_IDEMPOTENCY_KEY_LIMIT)

  const changed = flagValue(
    (await (async () => {
      await transport.send({ ...message, text: `${MARKDOWN}\nchanged` })
      return fake.calls[2].argv
    })()),
    '--idempotency-key',
  )
  assert.notEqual(changed, first, 'different content gets a different fallback key')

  const supplied = larkCliIdempotencyKey({ ...message, idempotencyKey: 'sa-supplied-key' })
  assert.equal(supplied, 'sa-supplied-key')
  const long = larkCliIdempotencyKey({ ...message, idempotencyKey: 'x'.repeat(80) })
  assert.ok(long.length <= LARK_CLI_IDEMPOTENCY_KEY_LIMIT)
  assert.equal(long, larkCliIdempotencyKey({ ...message, idempotencyKey: 'x'.repeat(80) }), 'over-long keys hash stably')
  assert.notEqual(long, 'x'.repeat(80))
})

test('an invalid message is rejected before spawning lark-cli', async () => {
  const fake = new FakeSubprocess()
  const transport = transportWith(fake)
  const blank = await transport.send({ chatId: CHAT, text: '   ' })
  assert.equal(blank.delivered, false)
  assert.equal(blank.code, 'invalid-message')
  const noChat = await transport.send({ chatId: '', text: MARKDOWN })
  assert.equal(noChat.code, 'invalid-message')
  const blankThread = await transport.send({ chatId: CHAT, threadId: '  ', text: MARKDOWN })
  assert.equal(blankThread.code, 'invalid-message')
  assert.equal(fake.calls.length, 0)
})

test('the text transport keeps its { delivered } result shape even when lark-cli prints a message_id', async () => {
  const envelope = JSON.stringify({
    ok: true,
    identity: 'bot',
    data: { message_id: 'om_text_sent', chat_id: CHAT, create_time: '1767170000000' },
  })
  const fake = new FakeSubprocess(threadResponder(LATEST, { exitCode: 0, stdout: envelope }))
  const transport = transportWith(fake)
  const chatResult = await transport.send({ chatId: CHAT, text: MARKDOWN, idempotencyKey: 'sa-text-id-chat' })
  assert.deepEqual(chatResult, { delivered: true })
  assert.equal('messageId' in chatResult, false, 'post text notifications do not expose a message id')
  const threadResult = await transport.send({ chatId: CHAT, threadId: THREAD, text: MARKDOWN, idempotencyKey: 'sa-text-id-thread' })
  assert.deepEqual(threadResult, { delivered: true })
  assert.equal('messageId' in threadResult, false)
  assert.equal(fake.calls.length, 3, 'chat send, thread lookup then threaded reply')

  const failedFake = new FakeSubprocess(threadResponder(LATEST, { exitCode: 1, stdout: envelope, stderr: 'denied' }))
  const failed = await transportWith(failedFake).send({ chatId: CHAT, text: MARKDOWN, idempotencyKey: 'sa-text-id-failed' })
  assert.equal(failed.delivered, false)
  assert.equal(failed.code, 'command-failed')
  assert.equal('messageId' in failed, false, 'a failed text send keeps its failure shape')
})

test('latestThreadMessageId reads the CLI output shapes and falls back on garbage', () => {
  assert.equal(latestThreadMessageId(JSON.stringify({ items: [{ message_id: 'om_a' }, { message_id: 'om_b' }] })), 'om_a')
  assert.equal(latestThreadMessageId(JSON.stringify({ data: { items: [{ message_id: 'om_c' }] } })), 'om_c')
  assert.equal(latestThreadMessageId(JSON.stringify({ messages: [{ messageId: 'om_d' }] })), 'om_d')
  assert.equal(latestThreadMessageId(JSON.stringify([{ id: 'om_e' }])), 'om_e')
  assert.equal(latestThreadMessageId(`log line\n${JSON.stringify({ items: [{ message_id: 'om_f' }] })}\n`), 'om_f')
  assert.equal(latestThreadMessageId(''), undefined)
  assert.equal(latestThreadMessageId('{"items":[]}'), undefined)
  assert.equal(latestThreadMessageId('not json'), undefined)
  assert.equal(latestThreadMessageId('{"items":[{"text":"no id"}]}'), undefined)
})

test('annotateThreadFallback keeps the Markdown and appends a readable thread marker', () => {
  const body = annotateThreadFallback(MARKDOWN, THREAD)
  assert.ok(body.startsWith(MARKDOWN))
  assert.match(body, /^---$/mu)
  assert.ok(body.includes(`\`${THREAD}\``))
  assert.match(body, /sent to the chat/u)
})

test('the transport defaults are lark-cli and a positive timeout', () => {
  assert.equal(DEFAULT_LARK_CLI_COMMAND, 'lark-cli')
  assert.ok(DEFAULT_LARK_CLI_TIMEOUT_MS > 0)
  assert.equal(LARK_CLI_IDEMPOTENCY_KEY_LIMIT, 50)
  const transport = createLarkCliNotifyTransport()
  assert.equal(transport.name, 'lark-cli')
})

function needsHumanEvent(workspace: string, stateVersion: string): NotifyEvent {
  return {
    kind: 'run.needs-human',
    workspace,
    feature: 'demo',
    stateVersion,
    tickets: [{
      id: '01-first',
      title: 'First ticket',
      execution: 'blocked',
      file: '.scratch/demo/issues/01-first.md',
    }],
  }
}

function operationsWith(markSent: () => Promise<void>): Pick<NotifyOperations, 'needsSend' | 'markSent'> {
  return {
    async needsSend() {
      return true
    },
    async markSent() {
      await markSent()
      return true
    },
  }
}

test('the sender retries a version with the same idempotency key after a bookkeeping failure', async () => {
  const fake = new FakeSubprocess()
  const transport = transportWith(fake)
  const warnings: string[] = []
  let markSentCalls = 0
  const sender = createNotificationSender({
    store: {} as NotificationStore,
    operations: operationsWith(async () => {
      markSentCalls += 1
      if (markSentCalls === 1) throw new Error('disk full')
    }),
    transport,
    language: 'en',
    warn: message => warnings.push(message),
  })
  const event = needsHumanEvent('/workspace/demo', 'needs-human:01-first@blocked#2')
  const first = await sender.send(event, { chatId: CHAT })
  assert.equal(first.outcome, 'sent')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0] ?? '', /disk full/u)
  const second = await sender.send(event, { chatId: CHAT })
  assert.equal(second.outcome, 'sent')
  assert.equal(fake.calls.length, 2)
  const firstKey = flagValue(fake.calls[0].argv, '--idempotency-key')
  const secondKey = flagValue(fake.calls[1].argv, '--idempotency-key')
  assert.ok(firstKey !== undefined && firstKey.length <= LARK_CLI_IDEMPOTENCY_KEY_LIMIT)
  assert.equal(secondKey, firstKey, 'a retry of the same state version reuses the idempotency key')
})

test('the sender logs one warning and leaves the version retryable when lark-cli fails', async () => {
  let fail = true
  const fake = new FakeSubprocess(() => (fail
    ? { exitCode: 1, stderr: 'not logged in' }
    : {}))
  const warnings: string[] = []
  let sentVersion: string | undefined
  const sender = createNotificationSender({
    store: {} as NotificationStore,
    operations: {
      async needsSend(_key, version) {
        return sentVersion !== version
      },
      async markSent(_key, version) {
        sentVersion = version
        return true
      },
    },
    transport: transportWith(fake),
    language: 'en',
    warn: message => warnings.push(message),
  })
  const event = needsHumanEvent('/workspace/demo', 'needs-human:01-first@blocked#7')
  const failed = await sender.send(event, { chatId: CHAT })
  assert.equal(failed.outcome, 'failed')
  assert.equal(failed.code, 'not-authenticated')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0] ?? '', /not-authenticated/u)
  assert.equal(sentVersion, undefined, 'a failed send records no state version')

  fail = false
  const retried = await sender.send(event, { chatId: CHAT })
  assert.equal(retried.outcome, 'sent')
  assert.equal(sentVersion, event.stateVersion)
  assert.equal(fake.calls.length, 2)
  assert.equal(
    flagValue(fake.calls[0].argv, '--idempotency-key'),
    flagValue(fake.calls[1].argv, '--idempotency-key'),
    'the retry keeps the same idempotency key',
  )
})

test('the sender logs one warning for a chat outside the allowlist and never spawns lark-cli', async () => {
  const fake = new FakeSubprocess()
  const warnings: string[] = []
  const sender = createNotificationSender({
    store: {} as NotificationStore,
    operations: operationsWith(async () => undefined),
    transport: transportWith(fake, { chatAllowlist: ['oc_some_other_chat'] }),
    language: 'en',
    warn: message => warnings.push(message),
  })
  const result = await sender.send(
    needsHumanEvent('/workspace/demo', 'needs-human:01-first@blocked#6'),
    { chatId: CHAT },
  )
  assert.equal(result.outcome, 'failed')
  assert.equal(result.code, 'chat-not-allowed')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0] ?? '', /chat-not-allowed/u)
  assert.match(warnings[0] ?? '', /not in notify\.larkCli\.chatAllowlist/u)
  assert.equal(fake.calls.length, 0, 'the transport never invokes lark-cli for a non-allowlisted chat')
})
