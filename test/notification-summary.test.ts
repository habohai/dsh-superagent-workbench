/**
 * progress-notify/04: one model-written sentence for the delivery-complete
 * notifications.
 *
 * The sender still owns the send right: the summarizer only returns text, the
 * helper is restricted to an empty tool allowlist (so it can neither send a
 * Feishu message nor write a subscription), and timeout / error / empty /
 * over-long answers all degrade to the plain template while the message is
 * still delivered. The urgent kinds never call the helper.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SubagentActivation, SubagentActivationSpec, SubagentResult } from '@deepseek-ai/dsh-subagent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createMemoryConversationDirectory } from '../src/conversation-directory.js'
import type { ConversationBinding } from '../src/conversation-directory.js'
import type { NotifyEvent } from '../src/notification-events.js'
import { renderNotification } from '../src/notification-send.js'
import type { NotificationSender, NotificationWarn } from '../src/notification-send.js'
import { createNotificationSender } from '../src/notification-send.js'
import {
  createNotificationSummaryGenerator,
  createSubagentNotificationSummaryRunner,
  normalizeNotificationSummary,
  notificationSummaryFacts,
  notificationSummaryPrompt,
  NOTIFICATION_SUMMARY_ALLOWED_TOOLS,
  NOTIFICATION_SUMMARY_FORBIDDEN_TOOLS,
  NOTIFICATION_SUMMARY_MAX_CHARS,
  NOTIFICATION_SUMMARY_JSON_SCHEMA,
  NOTIFICATION_SUMMARY_SUBSCRIPTION_TOOL,
  SUMMARY_NOTIFY_EVENT_KINDS,
  summaryAppliesTo,
} from '../src/notification-summary.js'
import type {
  NotificationSummaryFacts,
  NotificationSummaryRequest,
  NotificationSummaryRunner,
} from '../src/notification-summary.js'
import { createNotifyOperations } from '../src/notify-operations.js'
import { NOTIFY_TOOL_NAME } from '../src/notification-tools.js'
import { NotificationStore, setWorkspaceSwitch, subscribe } from '../src/notification-store.js'
import { FEISHU_SEND_TOOL_NAME } from '../src/notification-transport.js'
import type { NotifyTransport, NotifyTransportMessage } from '../src/notification-transport.js'

const SESSION = 'main-session'
const CHAT = 'oc_demo_chat'
const THREAD = 'om_demo_topic'
const FEATURE = 'demo'
const NOW = '2026-12-21T12:00:00.000Z'
const SENTENCE = '评估 V2 这批 4 个 bug 都修完了，评审通过，可以切到下一批'

interface Harness {
  root: string
  workspace: string
  store: NotificationStore
  operations: ReturnType<typeof createNotifyOperations>
  subscribe: (overrides?: { chatId?: string; threadId?: string | null }) => Promise<void>
  close: () => Promise<void>
}

async function harness(bindings: readonly ConversationBinding[] = [{
  conversation: { chatId: CHAT, threadId: THREAD },
  sessionId: SESSION,
}]): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'notification-summary-'))
  const workspace = join(root, 'workspace')
  const file = join(root, 'notifications.json')
  const directory = createMemoryConversationDirectory(bindings)
  const store = new NotificationStore(file)
  const operations = createNotifyOperations({
    store,
    directory,
    language: 'en',
    now: () => Date.parse(NOW),
  })
  return {
    root,
    workspace,
    store,
    operations,
    subscribe: async (overrides = {}) => {
      const threadId = overrides.threadId === undefined ? THREAD : overrides.threadId
      await store.run((state) => {
        setWorkspaceSwitch(state, { workspace, enabled: true })
        subscribe(state, {
          chatId: overrides.chatId ?? CHAT,
          ...(threadId === null ? {} : { threadId }),
          workspace,
          feature: FEATURE,
          by: 'human',
          at: NOW,
        })
      })
    },
    close: async () => {
      await rm(root, { recursive: true, force: true })
    },
  }
}

function completedEvent(workspace: string, overrides: Partial<NotifyEvent> = {}): NotifyEvent {
  return {
    kind: 'run.completed',
    workspace,
    feature: FEATURE,
    stateVersion: 'completed:review-2',
    tickets: [
      { id: '01-first', title: 'First ticket', execution: 'done', file: `.scratch/${FEATURE}/issues/01-first.md` },
      { id: '02-second', title: 'Second ticket', execution: 'done', file: `.scratch/${FEATURE}/issues/02-second.md` },
    ],
    review: { verdict: 'pass', cycle: 2 },
    ...overrides,
  }
}

function batchEvent(workspace: string): NotifyEvent {
  return {
    kind: 'batch.advanced',
    workspace,
    feature: FEATURE,
    stateVersion: 'batch-advanced:batch-9:demo@2026-12-21T10:00:00.000Z',
    tickets: [],
    batch: { batchId: 'batch-9', reviewPassedAt: '2026-12-21T10:00:00.000Z' },
  }
}

function urgentEvent(workspace: string, kind: 'run.needs-human' | 'run.failed'): NotifyEvent {
  return {
    kind,
    workspace,
    feature: FEATURE,
    stateVersion: kind === 'run.failed' ? 'failed:01-first:4' : 'needs-human:01-first@blocked#2',
    tickets: [{ id: '01-first', title: 'First ticket', execution: 'blocked', file: `.scratch/${FEATURE}/issues/01-first.md` }],
    ...(kind === 'run.failed' ? { verificationFailures: 2 } : {}),
  }
}

interface RecordingTransport {
  transport: NotifyTransport
  sent: NotifyTransportMessage[]
}

function recordingTransport(): RecordingTransport {
  const sent: NotifyTransportMessage[] = []
  return {
    transport: {
      name: 'recording',
      async send(message) {
        sent.push(message)
        return { delivered: true }
      },
    },
    sent,
  }
}

function senderWith(
  h: Harness,
  transport: NotifyTransport,
  summary?: Parameters<typeof createNotificationSender>[0]['summary'],
): NotificationSender {
  return createNotificationSender({
    store: h.store,
    operations: h.operations,
    transport,
    language: 'en',
    ...(summary === undefined ? {} : { summary }),
  })
}

/** A runner that records every request and answers with one canned value. */
function recordingRunner(answer: (request: NotificationSummaryRequest) => Promise<string | undefined> | string | undefined): {
  runner: NotificationSummaryRunner
  requests: NotificationSummaryRequest[]
} {
  const requests: NotificationSummaryRequest[] = []
  return {
    runner: {
      async run(request) {
        requests.push(request)
        return await answer(request)
      },
    },
    requests,
  }
}

function summarizer(
  runner: NotificationSummaryRunner,
  warnings: string[],
  options: { timeoutMs?: number } = {},
): ReturnType<typeof createNotificationSummaryGenerator> {
  const warn: NotificationWarn = message => {
    warnings.push(message)
  }
  return createNotificationSummaryGenerator({
    runner,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    warn,
  })
}

test('the summary kinds are exactly run.completed and batch.advanced', () => {
  assert.deepEqual([...SUMMARY_NOTIFY_EVENT_KINDS], ['run.completed', 'batch.advanced'])
  assert.equal(summaryAppliesTo('run.completed'), true)
  assert.equal(summaryAppliesTo('batch.advanced'), true)
  assert.equal(summaryAppliesTo('run.needs-human'), false)
  assert.equal(summaryAppliesTo('run.failed'), false)
  assert.throws(() => notificationSummaryFacts(urgentEvent('/workspace/demo', 'run.needs-human'), 'en'), /only defined/u)
})

test('a run.completed message carries the model sentence before the template facts', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const recording = recordingTransport()
    const { runner, requests } = recordingRunner(() => SENTENCE)
    const notifications = senderWith(h, recording.transport, summarizer(runner, []))

    const result = await notifications.publish(completedEvent(h.workspace))
    assert.equal(result.results[0].outcome, 'sent')
    assert.equal(requests.length, 1, 'the helper ran once for the delivery-complete event')
    assert.equal(recording.sent.length, 1)
    const text = recording.sent[0].text
    assert.ok(text.includes(SENTENCE), 'the sentence is part of the delivered message')
    assert.ok(
      text.indexOf(SENTENCE) < text.indexOf('feature: demo'),
      'the sentence comes before the template facts',
    )
    assert.match(text, /\[Superagent delivery complete\] demo/u)
    assert.match(text, /all 2 tickets of this feature are done/u)
    assert.match(text, /overall review cycle 2 passed/u)
    assert.match(text, /nothing to do/u)
  } finally {
    await h.close()
  }
})

test('a batch.advanced message carries the model sentence too', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const recording = recordingTransport()
    const { runner, requests } = recordingRunner(() => '批次 9 的 demo 通过整体验收，可以继续下一个条目')
    const notifications = senderWith(h, recording.transport, summarizer(runner, []))

    const result = await notifications.publish(batchEvent(h.workspace))
    assert.equal(result.results[0].outcome, 'sent')
    assert.deepEqual(requests[0].facts.batch, { batchId: 'batch-9' })
    const text = recording.sent[0].text
    assert.match(text, /批次 9 的 demo 通过整体验收/u)
    assert.match(text, /batch-9/u)
  } finally {
    await h.close()
  }
})

test('the summary helper holds neither the send tool nor the subscription-write tool', async () => {
  // The mirror must stay honest: the forbidden names are the real exports.
  assert.deepEqual([...NOTIFICATION_SUMMARY_FORBIDDEN_TOOLS], [NOTIFY_TOOL_NAME, FEISHU_SEND_TOOL_NAME])
  assert.equal(NOTIFICATION_SUMMARY_SUBSCRIPTION_TOOL, NOTIFY_TOOL_NAME)
  assert.equal(NOTIFICATION_SUMMARY_ALLOWED_TOOLS.length, 0, 'the helper gets an empty tool allowlist')

  const registrations: Array<{ id: string; tools: string[] }> = []
  const discarded: string[] = []
  const specs: SubagentActivationSpec[] = []
  const parent = {} as Agent
  const runner = createSubagentNotificationSummaryRunner({
    subagents: {
      async startActivation(spec) {
        specs.push(spec)
        const activation: SubagentActivation = {
          childId: SessionId('summary-child'),
          name: 'agent-1',
          result: Promise.resolve({
            output: [{ type: 'text', text: SENTENCE }],
            structured: { sentence: SENTENCE },
            stopReason: 'completed',
          } satisfies SubagentResult),
          async dispose() {},
        }
        return activation
      },
    },
    policies: {
      registerReadOnlyReviewer(id, allowedTools) {
        registrations.push({ id, tools: [...allowedTools] })
      },
      discardReadOnlyReviewer(id) {
        discarded.push(id)
      },
    },
    parent: () => parent,
  })

  const facts = notificationSummaryFacts(completedEvent('/workspace/demo'), 'zh')
  const prompt = notificationSummaryPrompt(facts)
  const sentence = await runner.run({
    facts,
    prompt,
    language: 'zh',
    signal: new AbortController().signal,
  })
  assert.equal(sentence, SENTENCE)

  assert.equal(specs.length, 1)
  const [spec] = specs
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.delivery, 'caller', 'the helper result returns to the Host, never to a model turn')
  assert.equal(spec.parent, parent)
  assert.equal(spec.cwd, '/workspace/demo')
  assert.equal(spec.outputSchema, NOTIFICATION_SUMMARY_JSON_SCHEMA)
  const promptText = spec.prompt.map(block => (block.type === 'text' ? block.text : '')).join('\n')
  assert.doesNotMatch(promptText, /feishu_send_to_chat/u, 'the helper is never told about the send tool')
  assert.doesNotMatch(promptText, /superagent_notify/u, 'the helper is never told about the subscription tool')
  assert.match(promptText, /事实 JSON/u)

  assert.equal(registrations.length, 1)
  const registeredTools = registrations[0].tools
  for (const forbidden of NOTIFICATION_SUMMARY_FORBIDDEN_TOOLS) {
    assert.ok(!registeredTools.includes(forbidden), `${forbidden} is not granted to the helper`)
  }
  assert.deepEqual(registeredTools, [], 'the registered allowlist is empty')
  assert.equal(discarded.length, 1, 'the temporary policy is released after the run')
})

test('a timeout falls back to the plain template and still sends', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const recording = recordingTransport()
    const warnings: string[] = []
    const { runner } = recordingRunner(() => new Promise<string | undefined>(() => undefined))
    const summary = summarizer(runner, warnings, { timeoutMs: 20 })
    const notifications = senderWith(h, recording.transport, summary)

    const event = completedEvent(h.workspace)
    const result = await notifications.publish(event)
    assert.equal(result.results[0].outcome, 'sent', 'a timed-out polish never suppresses the message')
    assert.equal(recording.sent.length, 1)
    assert.equal(recording.sent[0].text, renderNotification(event, 'en'))
    assert.ok(warnings.some(message => /timed out/u.test(message)), 'the timeout is visible in the log')
  } finally {
    await h.close()
  }
})

test('a helper error falls back to the plain template and still sends', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const recording = recordingTransport()
    const warnings: string[] = []
    const { runner } = recordingRunner(() => {
      throw new Error('the cheap model is unavailable')
    })
    const notifications = senderWith(h, recording.transport, summarizer(runner, warnings))

    const event = completedEvent(h.workspace)
    const result = await notifications.publish(event)
    assert.equal(result.results[0].outcome, 'sent')
    assert.equal(recording.sent[0].text, renderNotification(event, 'en'))
    assert.ok(warnings.some(message => /cheap model is unavailable/u.test(message)))
  } finally {
    await h.close()
  }
})

test('an empty answer falls back to the plain template and still sends', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const recording = recordingTransport()
    const warnings: string[] = []
    const { runner } = recordingRunner(() => '   \n\t ')
    const notifications = senderWith(h, recording.transport, summarizer(runner, warnings))

    const event = completedEvent(h.workspace)
    const result = await notifications.publish(event)
    assert.equal(result.results[0].outcome, 'sent')
    assert.equal(recording.sent[0].text, renderNotification(event, 'en'))
    assert.ok(warnings.some(message => /empty or longer/u.test(message)))
  } finally {
    await h.close()
  }
})

test('an answer longer than 80 characters falls back to the plain template and still sends', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const recording = recordingTransport()
    const warnings: string[] = []
    const tooLong = '很'.repeat(NOTIFICATION_SUMMARY_MAX_CHARS + 1)
    const { runner } = recordingRunner(() => tooLong)
    const notifications = senderWith(h, recording.transport, summarizer(runner, warnings))

    const event = completedEvent(h.workspace)
    const result = await notifications.publish(event)
    assert.equal(result.results[0].outcome, 'sent')
    assert.equal(recording.sent[0].text, renderNotification(event, 'en'))
    assert.doesNotMatch(recording.sent[0].text, /很很/u)
    assert.ok(warnings.some(message => /empty or longer/u.test(message)))

    // Exactly the cap is still accepted; one character more is not.
    assert.equal(normalizeNotificationSummary('好'.repeat(NOTIFICATION_SUMMARY_MAX_CHARS)), '好'.repeat(NOTIFICATION_SUMMARY_MAX_CHARS))
    assert.equal(normalizeNotificationSummary('好'.repeat(NOTIFICATION_SUMMARY_MAX_CHARS + 1)), undefined)
    assert.equal(normalizeNotificationSummary('“一句话。”'), '一句话。')
    assert.equal(normalizeNotificationSummary('  第一行\n第二行  '), '第一行 第二行')
  } finally {
    await h.close()
  }
})

test('needs-human and failed never call the summary helper', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const recording = recordingTransport()
    const { runner, requests } = recordingRunner(() => SENTENCE)
    const notifications = senderWith(h, recording.transport, summarizer(runner, []))

    const needsHuman = urgentEvent(h.workspace, 'run.needs-human')
    const first = await notifications.publish(needsHuman)
    assert.equal(first.results[0].outcome, 'sent')
    assert.equal(recording.sent[0].text, renderNotification(needsHuman, 'en'))

    const failed = urgentEvent(h.workspace, 'run.failed')
    const second = await notifications.publish(failed)
    assert.equal(second.results[0].outcome, 'sent')
    assert.equal(recording.sent[1].text, renderNotification(failed, 'en'))

    assert.equal(requests.length, 0, 'urgent messages never wait for a model')
  } finally {
    await h.close()
  }
})

test('the sentence is generated once for several chats and never for a suppressed duplicate', async () => {
  const h = await harness([
    { conversation: { chatId: CHAT, threadId: THREAD }, sessionId: SESSION },
    { conversation: { chatId: 'oc_second_chat' }, sessionId: SESSION },
  ])
  try {
    await h.subscribe()
    await h.subscribe({ chatId: 'oc_second_chat', threadId: null })
    const recording = recordingTransport()
    const { runner, requests } = recordingRunner(() => SENTENCE)
    const notifications = senderWith(h, recording.transport, summarizer(runner, []))

    const event = completedEvent(h.workspace)
    const first = await notifications.publish(event)
    assert.deepEqual(first.results.map(entry => entry.outcome), ['sent', 'sent'])
    assert.equal(requests.length, 1, 'two chats share one sentence')
    assert.ok(recording.sent.every(message => message.text.includes(SENTENCE)))

    const second = await notifications.publish(event)
    assert.deepEqual(second.results.map(entry => entry.outcome), ['suppressed', 'suppressed'])
    assert.equal(requests.length, 1, 'a duplicate state version pays for no model call')
  } finally {
    await h.close()
  }
})

test('the facts JSON carries the feature, ticket counts, review and elapsed time', () => {
  const workspace = '/workspace/demo'
  const facts: NotificationSummaryFacts = notificationSummaryFacts(
    completedEvent(workspace),
    'zh',
    { elapsedMs: 125_000 },
  )
  assert.deepEqual(facts, {
    event: 'run.completed',
    feature: FEATURE,
    workspace,
    language: 'zh',
    tickets: { total: 2, done: 2, blocked: 0, needsDecision: 0 },
    review: { verdict: 'pass', cycle: 2 },
    elapsedMs: 125_000,
  })
  assert.match(notificationSummaryPrompt(facts), /"elapsedMs":125000/u)
  assert.match(notificationSummaryPrompt(facts), /"feature":"demo"/u)

  const batchFacts = notificationSummaryFacts(batchEvent(workspace), 'en')
  assert.deepEqual(batchFacts.batch, { batchId: 'batch-9' })
  assert.equal(batchFacts.elapsedMs, undefined)
})

test('the production runner degrades when no Host Session can parent the helper', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const recording = recordingTransport()
    const warnings: string[] = []
    const runner = createSubagentNotificationSummaryRunner({
      subagents: {
        async startActivation() {
          throw new Error('startActivation must not be reached without a parent')
        },
      },
      policies: {
        registerReadOnlyReviewer() {
          throw new Error('no policy is registered without a parent')
        },
        discardReadOnlyReviewer() {},
      },
      parent: () => undefined,
    })
    const notifications = senderWith(h, recording.transport, summarizer(runner, warnings))

    const event = completedEvent(h.workspace)
    const result = await notifications.publish(event)
    assert.equal(result.results[0].outcome, 'sent')
    assert.equal(recording.sent[0].text, renderNotification(event, 'en'))
    assert.ok(warnings.some(message => /no live Host Session/u.test(message)))
  } finally {
    await h.close()
  }
})
