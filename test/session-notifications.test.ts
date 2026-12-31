import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  SESSION_NOTIFICATION_PREVIEW_CHARS,
  SESSION_NOTIFICATION_SOURCE_KIND,
  SessionNotificationQueue,
  buildSessionNotificationCard,
  createAgentSessionNotificationDeliverer,
  createSessionNotificationMessage,
  createSubagentSessionNotificationDeliverer,
  sessionNotificationKey,
  sessionNotificationPreview,
  sessionNotificationText,
} from '../src/session-notifications.js'
import type {
  SessionNotificationDelivery,
  SessionNotificationInput,
} from '../src/session-notifications.js'

const WORKSPACE = '/ws/demo'

function notification(overrides: Partial<SessionNotificationInput> = {}): SessionNotificationInput {
  return {
    kind: 'repair-wake',
    lane: `dl-repair:${WORKSPACE}`,
    feature: '*',
    action: 'review',
    disposition: 'actionable',
    version: 'version-1',
    preview: `Planning wake-up for ${WORKSPACE}: 1 need_you ticket (demo/01 blocked).`,
    next: 'Use superagent_repair read, then act.',
    actions: { ws: WORKSPACE, tx: [{ i: 'demo/01', e: 'blocked' }] },
    read: { t: 'superagent_repair', a: 'read', w: WORKSPACE },
    at: '2026-12-29T00:00:00.000Z',
    ...overrides,
  }
}

function agentDouble(followup: (message: UserMessage) => void): Agent {
  return { followup } as unknown as Agent
}

test('the card uses short keys and carries preview, chars and a superagent_* read pointer', () => {
  const longPreview = `  first   line\nsecond line ${'x'.repeat(400)}  `
  const card = buildSessionNotificationCard(notification({ preview: longPreview }))

  assert.equal(card.v, 1)
  assert.equal(card.k, 'repair-wake')
  assert.equal(card.l, `dl-repair:${WORKSPACE}`)
  assert.equal(card.f, '*')
  assert.equal(card.a.ws, WORKSPACE)
  assert.equal(card.n, 'Use superagent_repair read, then act.')
  assert.equal(card.c, longPreview.replace(/\s+/gu, ' ').trim().length,
    'chars is the full collapsed source length, not the truncated preview length')
  assert.equal(card.p.length, SESSION_NOTIFICATION_PREVIEW_CHARS)
  assert.equal(card.p.startsWith('first line second line'), true, 'preview collapses whitespace, it does not rewrite')
  assert.equal(card.r.t, 'superagent_repair')
  assert.equal(card.r.a, 'read')
  assert.equal(card.r.w, WORKSPACE)
  assert.equal(card.ver, 'version-1')
  assert.equal(card.at, '2026-12-29T00:00:00.000Z')

  // The text is one compact JSON object: no protocol marker, no line-oriented
  // payload, no protobuf and no key=value protocol.
  const text = sessionNotificationText(card)
  assert.equal(text.includes('\n'), false)
  assert.deepEqual(JSON.parse(text), card)
  assert.equal(text.includes('SUPERAGENT_REPAIR'), false)
})

test('a short preview is kept as-is and the card rejects a non-superagent read pointer', () => {
  assert.deepEqual(sessionNotificationPreview('  one\ntwo  '), { p: 'one two', c: 7 })

  const card = buildSessionNotificationCard(notification())
  assert.equal(card.p, notification().preview)
  assert.equal(card.c, notification().preview.length)

  assert.throws(
    () => buildSessionNotificationCard(notification({ read: { t: 'run_shell' } })),
    /existing superagent_\* tool/u,
  )
  assert.throws(
    () => buildSessionNotificationCard(notification({ version: '' })),
    /non-empty version/u,
  )
})

test('the non-user source is a notice and the message carries only the compact card', () => {
  const input = notification()
  const card = buildSessionNotificationCard(input)
  const message = createSessionNotificationMessage(card, input)

  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, SESSION_NOTIFICATION_SOURCE_KIND)
  assert.notEqual(message.source.kind, 'user')
  assert.equal((message.source as { form?: string }).form, 'notice')
  assert.equal((message.source as { notification?: string }).notification, 'repair-wake')
  assert.equal((message.source as { lane?: string }).lane, input.lane)
  assert.equal(message.content.length, 1)
  assert.deepEqual(JSON.parse((message.content[0] as { text: string }).text), card)
  assert.equal((message.content[0] as { text: string }).text, sessionNotificationText(card))
})

test('pure information is never queued, delivered, or put into a message', async () => {
  const deliveries: SessionNotificationDelivery[] = []
  const queue = new SessionNotificationQueue(delivery => {
    deliveries.push(delivery)
  })

  const result = queue.enqueue({
    target: { sessionId: 'dl-1', kind: 'agent' },
    notification: notification({ disposition: 'informational' }),
  })
  assert.deepEqual(result, { queued: false, reason: 'informational' })
  assert.equal(queue.size(), 0)
  assert.deepEqual(await queue.flush(), { delivered: [], skipped: [] })
  assert.deepEqual(deliveries, [])
})

test('only the latest queued version of the same lane/feature/action is delivered', async () => {
  const deliveries: SessionNotificationDelivery[] = []
  const queue = new SessionNotificationQueue(delivery => {
    deliveries.push(delivery)
  })

  const first = queue.enqueue({
    target: { sessionId: 'dl-1', kind: 'agent' },
    notification: notification({ version: 'version-1' }),
  })
  assert.equal(first.queued, true)
  assert.equal(first.replaced, undefined)

  const second = queue.enqueue({
    target: { sessionId: 'dl-1', kind: 'agent' },
    notification: notification({ version: 'version-2' }),
  })
  assert.equal(second.queued, true)
  assert.equal(second.replaced, true)
  assert.equal(second.key, sessionNotificationKey(notification()))
  assert.equal(queue.size(), 1, 'the older queued version was replaced, not kept beside the new one')

  const flushed = await queue.flush()
  assert.equal(flushed.delivered.length, 1)
  assert.equal(flushed.delivered[0]?.card.ver, 'version-2')
  assert.deepEqual(flushed.skipped, [])
})

test('different actions and different decisions are never merged, even on one lane/feature', async () => {
  const deliveries: SessionNotificationDelivery[] = []
  const queue = new SessionNotificationQueue(delivery => {
    deliveries.push(delivery)
  })

  queue.enqueue({
    target: { sessionId: 'dl-1', kind: 'agent' },
    notification: notification({ action: 'review', version: 'review-1' }),
  })
  queue.enqueue({
    target: { sessionId: 'dl-1', kind: 'agent' },
    notification: notification({ action: 'settle', version: 'settle-1' }),
  })
  queue.enqueue({
    target: { sessionId: 'dl-1', kind: 'agent' },
    notification: notification({ action: 'review', decision: 'decision-a', version: 'a-1' }),
  })
  queue.enqueue({
    target: { sessionId: 'dl-1', kind: 'agent' },
    notification: notification({ action: 'review', decision: 'decision-b', version: 'b-1' }),
  })
  assert.equal(queue.size(), 4, 'each action / decision keeps its own queue entry')

  const flushed = await queue.flush()
  assert.deepEqual(
    flushed.delivered.map(delivery => delivery.card.ver).sort(),
    ['a-1', 'b-1', 'review-1', 'settle-1'],
  )
})

test('a false live version check drops a stale card before delivery', async () => {
  const deliveries: SessionNotificationDelivery[] = []
  const queue = new SessionNotificationQueue(delivery => {
    deliveries.push(delivery)
  })
  queue.enqueue({
    target: { sessionId: 'dl-1', kind: 'agent' },
    notification: notification({ validate: async () => false }),
  })

  const flushed = await queue.flush()
  assert.deepEqual(flushed.delivered, [])
  assert.equal(flushed.skipped.length, 1)
  assert.equal(flushed.skipped[0]?.reason, 'stale')
  assert.deepEqual(deliveries, [])
})

test('a newer version enqueued during the live check supersedes the older card', async () => {
  const deliveries: SessionNotificationDelivery[] = []
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const queue = new SessionNotificationQueue(delivery => {
    deliveries.push(delivery)
  })

  queue.enqueue({
    target: { sessionId: 'dl-1', kind: 'agent' },
    notification: notification({
      version: 'version-1',
      validate: async () => {
        await gate
        return true
      },
    }),
  })
  const flushing = queue.flush()
  await new Promise(resolve => setTimeout(resolve, 0))

  // A newer inventory arrives while the older card is being validated.
  queue.enqueue({
    target: { sessionId: 'dl-1', kind: 'agent' },
    notification: notification({ version: 'version-2' }),
  })
  release?.()

  const flushed = await flushing
  assert.deepEqual(
    flushed.delivered.map(delivery => delivery.card.ver),
    ['version-2'],
    'the superseded version is not delivered after the live check',
  )
  assert.equal(flushed.skipped.some(skip => skip.reason === 'superseded'), true)
  assert.deepEqual(deliveries.map(delivery => delivery.card.ver), ['version-2'])
})

test('a failed delivery is reported and never blocks a later flush', async () => {
  let attempts = 0
  const queue = new SessionNotificationQueue(async () => {
    attempts += 1
    if (attempts === 1) throw new Error('inbox closed')
  })
  queue.enqueue({
    target: { sessionId: 'dl-1', kind: 'agent' },
    notification: notification(),
  })
  const first = await queue.flush()
  assert.deepEqual(first.delivered, [])
  assert.equal(first.skipped[0]?.reason, 'failed')
  assert.match(first.skipped[0]?.error ?? '', /inbox closed/u)

  queue.enqueue({
    target: { sessionId: 'dl-1', kind: 'agent' },
    notification: notification({ version: 'version-2' }),
  })
  const second = await queue.flush()
  assert.equal(second.delivered.length, 1, 'the next flush is not poisoned by an earlier failure')
  assert.equal(second.delivered[0]?.card.ver, 'version-2')
})

test('ordinary Agent delivery resolves a cold Session and queues a non-user followup message', async () => {
  const looked: string[] = []
  let followed: UserMessage | undefined
  const agent = agentDouble(message => {
    followed = message
  })
  const deliverer = createAgentSessionNotificationDeliverer({
    async resolveAgent(sessionId: SessionId) {
      looked.push(String(sessionId))
      return { agent }
    },
  })
  const queue = new SessionNotificationQueue(deliverer, () => new Date('2026-12-29T00:00:00.000Z'))
  const enqueued = queue.enqueue({
    target: { sessionId: 'planning-1', kind: 'agent' },
    notification: notification(),
  })
  assert.ok(enqueued.card)
  const flushed = await queue.flush()

  assert.deepEqual(looked, ['planning-1'])
  assert.equal(flushed.delivered.length, 1)
  assert.ok(followed)
  assert.equal(followed.role, 'user')
  assert.notEqual(followed.source.kind, 'user')
  assert.equal(followed.source.kind, SESSION_NOTIFICATION_SOURCE_KIND)
  assert.deepEqual(JSON.parse((followed.content[0] as { text: string }).text), enqueued.card)
})

test('ordinary Agent delivery refuses a raw error result instead of pretending to send', async () => {
  const deliverer = createAgentSessionNotificationDeliverer({
    async resolveAgent() {
      return { error: new Error('session/not-found') }
    },
  })
  await assert.rejects(
    async () => deliverer({
      target: { sessionId: 'missing', kind: 'agent' },
      notification: notification(),
      card: buildSessionNotificationCard(notification()),
      text: sessionNotificationText(buildSessionNotificationCard(notification())),
      signal: new AbortController().signal,
    }),
    /session\/not-found/u,
  )
})

test('subagent delivery sends the same compact card through the subagent tree', async () => {
  const sends: {
    target: SessionId
    content: readonly ContentBlock[]
    signal: AbortSignal
  }[] = []
  const sender = { id: 'controller-1' } as unknown as Agent
  const deliverer = createSubagentSessionNotificationDeliverer({
    sender,
    async sendMessage(_sender, targetId, content, options) {
      sends.push({ target: targetId, content, signal: options.signal })
      return 'message-1'
    },
  })
  const queue = new SessionNotificationQueue(deliverer)
  const enqueued = queue.enqueue({
    target: { sessionId: 'orchestrator-1', kind: 'subagent' },
    notification: notification({ kind: 'orchestrator-wake', lane: 'orchestrator:demo' }),
  })
  const flushed = await queue.flush()

  assert.equal(flushed.delivered.length, 1)
  assert.equal(sends.length, 1)
  assert.equal(String(sends[0]?.target), 'orchestrator-1')
  assert.equal(sends[0]?.signal.aborted, false)
  const text = sends[0]?.content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map(block => block.text)
    .join('')
  assert.deepEqual(JSON.parse(text ?? ''), enqueued.card,
    'the subagent message body is the compact card; DSH owns its non-user agent-message source')
})

test('an informational notification never builds a card even when a preview is long', async () => {
  const queue = new SessionNotificationQueue(() => {
    throw new Error('must not deliver')
  })
  const result = queue.enqueue({
    target: { sessionId: 'dl-1', kind: 'agent' },
    notification: notification({ disposition: 'informational', preview: 'x'.repeat(10_000) }),
  })
  assert.equal(result.queued, false)
  assert.equal(result.card, undefined)
  assert.equal(queue.size(), 0)
})
