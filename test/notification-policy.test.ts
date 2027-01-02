import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DEFAULT_NOTIFY_CONFIG } from '../src/config.js'
import type { NotifyConfigInput } from '../src/notification-policy.js'
import { createMemoryConversationDirectory } from '../src/conversation-directory.js'
import type { MemoryConversationDirectory } from '../src/conversation-directory.js'
import type { NotifyEvent } from '../src/notification-events.js'
import {
  createNotificationPolicy,
  createNotificationPolicyTickThrottle,
  normalizeNotifyConfig,
  refillNotificationBucket,
} from '../src/notification-policy.js'
import type { NotificationPolicy } from '../src/notification-policy.js'
import { renderCoalescedNotification, renderDigestNotification } from '../src/notification-render.js'
import { createNotificationSender } from '../src/notification-send.js'
import { createNotifyOperations } from '../src/notify-operations.js'
import { NotificationStore, setFeatureSwitch, setWorkspaceSwitch, subscribe } from '../src/notification-store.js'
import type { NotificationBucket, PendingNotificationReason } from '../src/notification-store.js'
import type { NotifyTransport, NotifyTransportMessage } from '../src/notification-transport.js'

const SESSION = 'policy-main'
const CHAT = 'oc_policy_chat'
const THREAD = 'om_policy_thread'
const FEATURE = 'demo'
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const NOW = Date.parse('2026-12-21T12:00:00.000Z')

interface Harness {
  root: string
  workspace: string
  store: NotificationStore
  directory: MemoryConversationDirectory
  policy: NotificationPolicy
  sent: NotifyTransportMessage[]
  warnings: string[]
  setNow: (milliseconds: number) => void
  subscribe: (feature?: string) => Promise<void>
  close: () => Promise<void>
}

async function harness(options: {
  config?: NotifyConfigInput
  cards?: { isReady: () => boolean }
  /** Number of upcoming transport calls that fail before delivery resumes. */
  failSends?: number
} = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'notification-policy-'))
  const workspace = join(root, 'workspace')
  const directory = createMemoryConversationDirectory([{
    conversation: { chatId: CHAT, threadId: THREAD },
    sessionId: SESSION,
  }])
  const store = new NotificationStore(join(root, 'notifications.json'))
  let clock = NOW
  const sent: NotifyTransportMessage[] = []
  const warnings: string[] = []
  let failNext = options.failSends ?? 0
  const transport: NotifyTransport = {
    name: 'recording',
    async send(message) {
      if (failNext > 0) {
        failNext -= 1
        return { delivered: false, code: 'command-failed', detail: 'the recording transport refused this send' }
      }
      sent.push(message)
      return { delivered: true }
    },
  }
  const operations = createNotifyOperations({
    store,
    directory,
    language: 'en',
    now: () => clock,
  })
  const sender = createNotificationSender({
    store,
    operations,
    transport,
    language: 'en',
    ...(options.cards === undefined ? {} : { cards: options.cards }),
    warn: message => warnings.push(message),
  })
  const policy = createNotificationPolicy({
    store,
    operations,
    sender,
    config: options.config,
    now: () => clock,
    warn: message => warnings.push(message),
  })
  return {
    root,
    workspace,
    store,
    directory,
    policy,
    sent,
    warnings,
    setNow: (milliseconds) => {
      clock = milliseconds
    },
    subscribe: async (feature = FEATURE) => {
      await store.run((state) => {
        setWorkspaceSwitch(state, { workspace, enabled: true })
        subscribe(state, {
          chatId: CHAT,
          threadId: THREAD,
          workspace,
          feature,
          by: 'human',
          at: new Date(NOW).toISOString(),
        })
      })
    },
    close: async () => {
      await rm(root, { recursive: true, force: true })
    },
  }
}

/**
 * One delivery-complete event with the Domain Lead's written title + summary.
 *
 * `tickets` is accepted so older call sites keep their shape, but a delivery
 * result carries no ticket fact: the message is exactly two plain-text lines,
 * `Delivered: <title>` and the written summary verbatim
 * (notification-experience/03).
 */
function completedEvent(
  workspace: string,
  feature: string,
  version: string,
  _tickets: readonly string[] = [],
): NotifyEvent {
  return {
    kind: 'run.completed',
    workspace,
    feature,
    stateVersion: version,
    tickets: [],
    review: { verdict: 'pass', cycle: Number(version.split('-').at(-1) ?? 2) },
    delivery: {
      title: `${feature} delivery`,
      summary: `Delivered the ${feature} change and verified it end to end.`,
    },
  }
}

/** One delivery completion with explicit written title and summary text. */
function deliveryEvent(
  workspace: string,
  feature: string,
  version: string,
  title: string,
  summary: string,
): NotifyEvent {
  return {
    kind: 'run.completed',
    workspace,
    feature,
    stateVersion: version,
    tickets: [],
    review: { verdict: 'pass', cycle: Number(version.split('-').at(-1) ?? 2) },
    delivery: { title, summary },
  }
}

/** A legacy ticket-shaped needs-human snapshot: no written decision, retired. */
function legacyTicketNeedsHumanEvent(
  workspace: string,
  feature: string,
  ticket: string,
  version: string,
): NotifyEvent {
  return {
    kind: 'run.needs-human',
    workspace,
    feature,
    stateVersion: version,
    tickets: [{
      id: ticket,
      title: `${ticket} title`,
      execution: 'blocked',
      file: `.scratch/${feature}/issues/${ticket}.md`,
    }],
  }
}

/** Seed durable pending entries directly, as an older Host could have left them. */
async function seedPending(
  h: Harness,
  entries: ReadonlyArray<{ event: NotifyEvent; reason: PendingNotificationReason; dueAt?: number }>,
): Promise<void> {
  await h.store.run((state) => {
    for (const entry of entries) {
      state.pending.push({
        chatId: CHAT,
        threadId: THREAD,
        workspace: h.workspace,
        feature: entry.event.feature,
        eventKind: entry.event.kind,
        stateVersion: entry.event.stateVersion,
        createdAt: new Date(NOW).toISOString(),
        dueAt: new Date(entry.dueAt ?? NOW + 10 * MINUTE).toISOString(),
        event: entry.event,
        reason: entry.reason,
      })
    }
  })
}

function orchestratorFailedEvent(workspace: string, version: string): NotifyEvent {
  return {
    kind: 'run.orchestrator-failed',
    workspace,
    feature: FEATURE,
    stateVersion: version,
    tickets: [],
    orchestratorFailure: {
      kind: 'model-error',
      message: 'the orchestrator stopped on a model error',
      at: '2026-12-22T10:00:00.000Z',
    },
  }
}

test('the policy config defaults match the spec and can be overridden', () => {
  assert.deepEqual(normalizeNotifyConfig(), DEFAULT_NOTIFY_CONFIG)
  assert.equal(normalizeNotifyConfig().coalesce.windowMs, 600_000)
  assert.equal(normalizeNotifyConfig().bucket.capacity, 30)
  assert.equal(normalizeNotifyConfig().bucket.refillMs, 120_000)
  assert.deepEqual(normalizeNotifyConfig({
    coalesce: { windowMs: 1_000 },
    bucket: { capacity: 2 },
  }), {
    coalesce: { windowMs: 1_000, maxEvents: 10 },
    bucket: { capacity: 2, refillMs: 120_000 },
    quietHours: DEFAULT_NOTIFY_CONFIG.quietHours,
  })
  assert.equal(normalizeNotifyConfig().quietHours.enabled, true)
  assert.equal(normalizeNotifyConfig().quietHours.start, '22:00')
  assert.equal(normalizeNotifyConfig().quietHours.end, '08:00')
  assert.deepEqual(normalizeNotifyConfig().quietHours.allow, [],
    'no kind, including needs-human, bypasses quiet hours by default')
  assert.equal(normalizeNotifyConfig().quietHours.timeZone, 'Asia/Shanghai')
})

test('the token bucket refills whole tokens and saturates at capacity', () => {
  const config = { capacity: 6, refillMs: 10 * MINUTE }
  const empty: NotificationBucket = { tokens: 0, updatedAt: new Date(NOW).toISOString() }

  assert.deepEqual(refillNotificationBucket(empty, config, NOW + 9 * MINUTE), empty)
  const one = refillNotificationBucket(empty, config, NOW + 10 * MINUTE)
  assert.equal(one.tokens, 1)
  assert.equal(one.updatedAt, new Date(NOW + 10 * MINUTE).toISOString())

  const three = refillNotificationBucket(empty, config, NOW + 35 * MINUTE)
  assert.equal(three.tokens, 3, 'whole refill intervals only; the remainder stays banked')
  assert.equal(three.updatedAt, new Date(NOW + 30 * MINUTE).toISOString())

  const full: NotificationBucket = { tokens: 6, updatedAt: new Date(NOW).toISOString() }
  assert.equal(refillNotificationBucket(full, config, NOW + HOUR).tokens, 6)
  assert.equal(refillNotificationBucket(undefined, config, NOW).tokens, 6)
})

test('the Host tick refills an existing bucket even when nothing is pending', async () => {
  const h = await harness()
  try {
    await h.store.run((state) => {
      state.bucket[CHAT] = { tokens: 0, updatedAt: new Date(NOW).toISOString() }
    })
    const tick = await h.policy.tick({ now: NOW + 2 * MINUTE })
    assert.equal(tick.buckets[CHAT], 1, 'one whole refill interval restores one token')
    assert.equal(tick.pending, 0)
    assert.equal((await h.store.read()).bucket[CHAT].tokens, 1, 'the refill is persisted')
  } finally {
    await h.close()
  }
})

test('a delivery result is sent immediately as its own two-line plain-text message and never coalesced', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const first = await h.policy.submit(completedEvent(h.workspace, FEATURE, 'completed:review-2', ['01-first']))
    assert.equal(first.outcome, 'sent', 'a delivery result does not wait for the ten-minute window')
    assert.equal(first.buffered, 0)
    assert.equal(h.sent.length, 1)
    assert.equal(h.sent[0].text, 'Delivered: demo delivery\nDelivered the demo change and verified it end to end.')
    assert.deepEqual(h.sent[0].text.split('\n'), [
      'Delivered: demo delivery',
      'Delivered the demo change and verified it end to end.',
    ], 'exactly the delivery prefix + written title, then the written summary verbatim')
    assert.doesNotMatch(h.sent[0].text, /^##|\*\*|What was delivered|The result|Do you need to do anything|overall review passed|nothing to do/u,
      'no heading, bold fixed labels or fixed result/action lines')
    assert.doesNotMatch(h.sent[0].text, /01-first|\.scratch\/|\/Users\//u,
      'no ticket id and no local path appears in the delivery message')

    const second = await h.policy.submit(completedEvent(h.workspace, FEATURE, 'completed:review-3', ['02-second']))
    assert.equal(second.outcome, 'sent')
    assert.equal(h.sent.length, 2, 'each delivery result is one message of its own')
    assert.deepEqual((await h.store.read()).pending, [])
  } finally {
    await h.close()
  }
})

test('a written decision run.needs-human bypasses the coalescing window and sends immediately', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const human = await h.policy.submit(decisionEvent(h.workspace, FEATURE, 'hd-aaa', 1, 'Choose the write scope'))
    assert.equal(human.outcome, 'sent')
    assert.equal(h.sent.length, 1, 'a written decision does not wait for the window')
    assert.match(h.sent[0].text, /^## Choose the write scope$/mu, 'the written title is the heading')
    assert.match(h.sent[0].text, /^\*\*What you need to decide:\*\* Allow src\/outside-scope\.ts\?$/mu)
    assert.match(h.sent[0].text, /^\*\*Why this needs you now:\*\* /mu)
    assert.match(h.sent[0].text, /^\*\*My recommendation:\*\* /mu)
    assert.match(h.sent[0].text, /^\*\*How you can reply:\*\* /mu)
    assert.equal((h.sent[0].text.match(/01-first title/gu) ?? []).length, 0, 'no ticket facts travel with a written decision')
    assert.doesNotMatch(h.sent[0].text, /^Entry: |\.scratch\/|\/Users\//mu, 'no local entry path')
    assert.equal((await h.store.read()).pending.length, 0)
  } finally {
    await h.close()
  }
})

test('retired kinds and ticket-shaped snapshots are suppressed on submit and never sent or queued', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const retired: NotifyEvent[] = [
      orchestratorFailedEvent(h.workspace, 'orchestrator-failed:model-error:2026-12-22T10:00:00.000Z'),
      lifecycleEvent(h.workspace, 'started'),
      lifecycleEvent(h.workspace, 'completed'),
      lifecycleEvent(h.workspace, 'stopped'),
      lifecycleEvent(h.workspace, 'needs-decision'),
      lifecycleEvent(h.workspace, 'findings', { cycle: 3 }),
      legacyTicketNeedsHumanEvent(h.workspace, FEATURE, '01-first', 'needs-human:01-first@blocked#1'),
    ]
    for (const event of retired) {
      const result = await h.policy.submit(event)
      assert.equal(result.outcome, 'suppressed', `${event.kind}${event.lifecycle === undefined ? '' : `/${event.lifecycle.phase}`} is retired`)
      assert.equal(result.sends.length, 0)
      assert.equal(result.buffered, 0)
      assert.match(result.reason ?? '', /no longer/u)
    }
    assert.equal(h.sent.length, 0, 'the transport is never called for a retired notification')
    const state = await h.store.read()
    assert.deepEqual(state.pending, [], 'nothing is queued for a digest or window')
    assert.deepEqual(state.lastSent, {}, 'nothing is marked as sent')
  } finally {
    await h.close()
  }
})

test('written decisions are sent one card at a time beyond the bucket capacity and spend no tokens', async () => {
  const h = await harness({ config: { bucket: { capacity: 2 } } })
  try {
    const features = ['one', 'two', 'three', 'four']
    for (const feature of features) await h.subscribe(feature)
    const events = features.map(feature => decisionEvent(
      h.workspace,
      feature,
      `${feature}-decision`,
      1,
      `${feature} decision`,
    ))
    const results = await h.policy.submitAll(events)
    assert.deepEqual(results.map(result => result.outcome), ['sent', 'sent', 'sent', 'sent'],
      'a written decision is never folded because earlier decisions spent the bucket')
    assert.equal(h.sent.length, 4, 'four decisions are four independent messages, past the capacity of two')
    for (const [index, feature] of features.entries()) {
      assert.match(h.sent[index].text, new RegExp(`^## ${feature} decision$`, 'mu'))
      assert.equal(h.sent[index].text.includes('Progress summary'), false, 'no decision becomes a digest')
      assert.equal(h.sent[index].text.includes('Recent progress'), false, 'no decision is coalesced')
    }
    const state = await h.store.read()
    assert.deepEqual(state.pending, [], 'no decision waits in rate-limit pending or a coalescing window')
    assert.equal(state.bucket[CHAT], undefined, 'decision cards never create or spend a token bucket')
  } finally {
    await h.close()
  }
})

test('non-decision deliveries still obey the per-chat token bucket and retry as their own messages', async () => {
  const h = await harness({ config: { bucket: { capacity: 2, refillMs: 10 * MINUTE } } })
  try {
    await h.subscribe()
    for (const cycle of [2, 3, 4]) {
      await h.policy.submit(completedEvent(h.workspace, FEATURE, `completed:review-${cycle}`))
    }
    assert.equal(h.sent.length, 2, 'the first two deliveries spend the overridden capacity of two')
    let state = await h.store.read()
    assert.equal(state.pending.length, 1, 'the third delivery is held by the empty bucket')
    assert.equal(state.pending[0].reason, 'rate-limit')
    assert.equal(state.pending[0].eventKind, 'run.completed')
    assert.equal(state.pending[0].stateVersion, 'completed:review-4')
    assert.equal(state.bucket[CHAT].tokens, 0)

    const retry = await h.policy.tick({ now: NOW + 10 * MINUTE })
    assert.equal(retry.sent.length, 1, 'the held delivery retries as its own message once a token is refilled')
    assert.equal(retry.digests.length, 0, 'a delivery is never folded into a digest')
    assert.equal(h.sent.length, 3)
    assert.equal(h.sent[2].text, 'Delivered: demo delivery\nDelivered the demo change and verified it end to end.')
    assert.doesNotMatch(h.sent[2].text, /Progress summary|Recent progress/u)
    state = await h.store.read()
    assert.equal(state.pending.length, 0)
    assert.equal(state.bucket[CHAT].tokens, 0, 'the retried delivery spends its refilled token')
  } finally {
    await h.close()
  }
})

// --- notification-experience/04: overnight delivery summary ---

const NIGHT = Date.parse('2026-12-21T23:30:00+08:00')
const DAWN = Date.parse('2026-12-22T08:00:00+08:00')

test('deliveries held by quiet hours leave at digestAt as one plain-text summary, one send and one token', async () => {
  const h = await harness()
  try {
    const deliveries = [
      deliveryEvent(h.workspace, 'login-flow', 'completed:review-2', '登录改造已完成', '新的登录流程已经上线，旧入口仍然可用。'),
      deliveryEvent(h.workspace, 'export-center', 'completed:review-3', '导出中心支持断点续传', '大文件导出中断后可以从上次的位置继续，不会再从头开始。'),
      deliveryEvent(h.workspace, 'billing', 'completed:review-4', '账单对账已交付', '对账结果现在可以直接在账单页下载。'),
    ]
    for (const delivery of deliveries) await h.subscribe(delivery.feature)
    h.setNow(NIGHT)
    for (const delivery of deliveries) {
      const result = await h.policy.submit(delivery)
      assert.equal(result.outcome, 'buffered', `${delivery.feature}: a night delivery waits for the morning`)
      assert.equal(result.buffered, 1)
    }
    assert.equal(h.sent.length, 0, 'nothing leaves during quiet hours')
    const held = await h.store.read()
    assert.equal(held.pending.length, 3)
    for (const entry of held.pending) {
      assert.equal(entry.reason, 'quiet-hours')
      assert.equal(entry.dueAt, new Date(DAWN).toISOString())
    }
    assert.equal(held.bucket[CHAT], undefined, 'holding deliveries at night spends no token')

    h.setNow(DAWN)
    const morning = await h.policy.tick({ now: DAWN })
    assert.equal(morning.digests.length, 0, 'the merged delivery summary is never a progress digest')
    assert.equal(morning.sent.length, 1, 'the whole quiet-hours delivery backlog leaves as one message')
    assert.equal(h.sent.length, 1, 'exactly one transport call was made')
    assert.deepEqual(h.sent[0].text.split('\n'), [
      'Delivered: 登录改造已完成',
      '新的登录流程已经上线，旧入口仍然可用。',
      '',
      'Delivered: 导出中心支持断点续传',
      '大文件导出中断后可以从上次的位置继续，不会再从头开始。',
      '',
      'Delivered: 账单对账已交付',
      '对账结果现在可以直接在账单页下载。',
    ], 'each item keeps its 已交付 / Delivered prefix, written title and written summary verbatim')
    assert.equal(h.sent[0].text.split('Delivered: ').length - 1, 3)
    assert.equal(h.sent[0].card, undefined, 'the delivery summary is plain text, never a card')
    assert.doesNotMatch(h.sent[0].text, /^#|\*\*|Progress summary|Recent progress|What was delivered|The result|Do you need to do anything|delivery summary|event\(s\)|folded/u,
      'no heading, bold labels, digest wording, count or model-written introduction is added')
    for (const delivery of deliveries) {
      assert.ok(h.sent[0].text.includes(delivery.delivery!.title), `${delivery.feature}: title kept`)
      assert.ok(h.sent[0].text.includes(delivery.delivery!.summary), `${delivery.feature}: summary kept whole`)
      assert.equal(h.sent[0].text.includes(delivery.feature), false, `${delivery.feature}: internal directory name never appears`)
    }

    const state = await h.store.read()
    assert.deepEqual(state.pending, [], 'the whole batch is removed once the one summary is sent')
    assert.equal(state.bucket[CHAT].tokens, 29, 'the merged summary spends exactly one of the thirty tokens')
    assert.deepEqual(Object.values(state.lastSent).sort(), [
      'completed:review-2',
      'completed:review-3',
      'completed:review-4',
    ], 'every covered delivery state version is recorded by the single send')
  } finally {
    await h.close()
  }
})

test('daytime deliveries and rate-limit-only backlog are never merged into a summary', async () => {
  const h = await harness({ config: { bucket: { capacity: 2, refillMs: 10 * MINUTE } } })
  try {
    await h.subscribe()
    const single = 'Delivered: demo delivery\nDelivered the demo change and verified it end to end.'
    for (const cycle of [2, 3]) {
      const result = await h.policy.submit(completedEvent(h.workspace, FEATURE, `completed:review-${cycle}`))
      assert.equal(result.outcome, 'sent')
    }
    assert.equal(h.sent.length, 2, 'two daytime deliveries are two immediate messages')
    for (const cycle of [4, 5]) {
      const result = await h.policy.submit(completedEvent(h.workspace, FEATURE, `completed:review-${cycle}`))
      assert.equal(result.outcome, 'folded', 'the empty bucket holds the overflow as rate-limit')
    }
    assert.equal(h.sent.length, 2)
    let state = await h.store.read()
    assert.deepEqual(state.pending.map(entry => [entry.reason, entry.stateVersion]), [
      ['rate-limit', 'completed:review-4'],
      ['rate-limit', 'completed:review-5'],
    ], 'only token-bucket overflow waits, with no quiet-hours origin')
    for (const entry of state.pending) assert.equal(entry.eventKind, 'run.completed')

    h.setNow(NOW + 10 * MINUTE)
    const firstRetry = await h.policy.tick({ now: NOW + 10 * MINUTE })
    assert.equal(firstRetry.digests.length, 0)
    assert.equal(firstRetry.sent.length, 1)
    assert.equal(h.sent[2].text, single, 'a rate-limited delivery retries as its own two-line message')
    assert.equal(h.sent[2].text.split('\n').length, 2)
    state = await h.store.read()
    assert.deepEqual(state.pending.map(entry => [entry.reason, entry.stateVersion]), [
      ['rate-limit', 'completed:review-5'],
    ], 'the remaining rate-limit delivery keeps waiting for the next token')

    h.setNow(NOW + 20 * MINUTE)
    const secondRetry = await h.policy.tick({ now: NOW + 20 * MINUTE })
    assert.equal(secondRetry.sent.length, 1)
    assert.equal(h.sent[3].text, single, 'no rate-limit backlog delivery ever joins a summary')
    assert.equal(h.sent[3].text.split('\n').length, 2)
    state = await h.store.read()
    assert.deepEqual(state.pending, [])
    assert.equal(h.sent.every(message => message.text.split('\n').length === 2), true,
      'every daytime or rate-limit delivery stays the unchanged 03 two-line message')
    assert.equal(h.sent.every(message => message.text.split('Delivered: ').length - 1 === 1), true)
  } finally {
    await h.close()
  }
})

test('a quiet-hours delivery batch with no token at dawn stays together and leaves as one summary once a token refills', async () => {
  const h = await harness({ config: { bucket: { capacity: 1, refillMs: 10 * MINUTE } } })
  try {
    const first = deliveryEvent(h.workspace, 'login-flow', 'completed:review-2', '登录改造已完成', '新的登录流程已经上线，旧入口仍然可用。')
    const second = deliveryEvent(h.workspace, 'export-center', 'completed:review-3', '导出中心支持断点续传', '大文件导出中断后可以从上次的位置继续。')
    await h.subscribe(first.feature)
    await h.subscribe(second.feature)
    h.setNow(NIGHT)
    await h.policy.submit(first)
    await h.policy.submit(second)
    // The single token was already spent before dawn and does not refill at 08:00.
    h.setNow(DAWN)
    await h.store.run((state) => {
      state.bucket[CHAT] = { tokens: 0, updatedAt: new Date(DAWN).toISOString() }
    })
    const empty = await h.policy.tick({ now: DAWN })
    assert.equal(empty.sent.length, 0, 'an empty bucket sends nothing')
    assert.equal(empty.digests.length, 0)
    assert.equal(h.sent.length, 0, 'no partial summary or single delivery leaks out')
    let state = await h.store.read()
    assert.deepEqual(state.pending.map(entry => [entry.eventKind, entry.reason, entry.dueAt]), [
      ['run.completed', 'quiet-hours', new Date(DAWN + 10 * MINUTE).toISOString()],
      ['run.completed', 'quiet-hours', new Date(DAWN + 10 * MINUTE).toISOString()],
    ], 'both quiet-hours deliveries stay together for the next window')
    assert.equal(state.bucket[CHAT].tokens, 0)

    h.setNow(DAWN + 10 * MINUTE)
    const retry = await h.policy.tick({ now: DAWN + 10 * MINUTE })
    assert.equal(retry.sent.length, 1, 'the refilled token releases the whole batch as one summary')
    assert.equal(h.sent.length, 1)
    assert.equal(h.sent[0].text, [
      'Delivered: 登录改造已完成',
      '新的登录流程已经上线，旧入口仍然可用。',
      '',
      'Delivered: 导出中心支持断点续传',
      '大文件导出中断后可以从上次的位置继续。',
    ].join('\n'))
    state = await h.store.read()
    assert.deepEqual(state.pending, [])
    assert.equal(state.bucket[CHAT].tokens, 0, 'the single refilled token paid for the whole summary')
  } finally {
    await h.close()
  }
})

test('a failed quiet-hours delivery summary keeps every item and retries as the same one merged message', async () => {
  const h = await harness({ failSends: 1 })
  try {
    const first = deliveryEvent(h.workspace, 'login-flow', 'completed:review-2', '登录改造已完成', '新的登录流程已经上线，旧入口仍然可用。')
    const second = deliveryEvent(h.workspace, 'export-center', 'completed:review-3', '导出中心支持断点续传', '大文件导出中断后可以从上次的位置继续。')
    await h.subscribe(first.feature)
    await h.subscribe(second.feature)
    h.setNow(NIGHT)
    await h.policy.submit(first)
    await h.policy.submit(second)
    h.setNow(DAWN)
    const failed = await h.policy.tick({ now: DAWN })
    assert.equal(failed.sent.length, 0, 'the failed transport call delivers nothing')
    assert.equal(failed.digests.length, 0)
    assert.equal(h.sent.length, 0)
    assert.ok(h.warnings.some(message => /were not delivered/u.test(message)), 'the failure is warned as before')
    let state = await h.store.read()
    assert.deepEqual(state.pending.map(entry => [entry.stateVersion, entry.reason, entry.dueAt]), [
      ['completed:review-2', 'quiet-hours', new Date(DAWN + 10 * MINUTE).toISOString()],
      ['completed:review-3', 'quiet-hours', new Date(DAWN + 10 * MINUTE).toISOString()],
    ], 'a failed summary keeps every state version waiting together, still with its quiet-hours origin')
    assert.deepEqual(state.lastSent, {}, 'a failed send records no state version as sent')

    h.setNow(DAWN + 10 * MINUTE)
    const retry = await h.policy.tick({ now: DAWN + 10 * MINUTE })
    assert.equal(retry.sent.length, 1, 'the retry is one merged message, not two separate deliveries')
    assert.equal(h.sent.length, 1)
    assert.equal(h.sent[0].text, [
      'Delivered: 登录改造已完成',
      '新的登录流程已经上线，旧入口仍然可用。',
      '',
      'Delivered: 导出中心支持断点续传',
      '大文件导出中断后可以从上次的位置继续。',
    ].join('\n'), 'the successful retry carries every item completely')
    state = await h.store.read()
    assert.deepEqual(state.pending, [])
    assert.deepEqual(Object.values(state.lastSent).sort(), ['completed:review-2', 'completed:review-3'])
    assert.equal(h.sent.length, 1, 'the retry does not duplicate the earlier failed message')
  } finally {
    await h.close()
  }
})

test('old queued quiet-hours deliveries merge at dawn while an old rate-limit delivery stays its own message', async () => {
  const h = await harness()
  try {
    const quietFirst = deliveryEvent(h.workspace, 'login-flow', 'completed:review-2', '登录改造已完成', '新的登录流程已经上线，旧入口仍然可用。')
    const quietSecond = deliveryEvent(h.workspace, 'export-center', 'completed:review-3', '导出中心支持断点续传', '大文件导出中断后可以从上次的位置继续。')
    const rateLimited = deliveryEvent(h.workspace, 'hourly-report', 'completed:review-4', '每小时报表已交付', '每小时报表现在会按时发送到你的邮箱。')
    for (const delivery of [quietFirst, quietSecond, rateLimited]) await h.subscribe(delivery.feature)
    // An older Host left two quiet-held deliveries and one rate-limit overflow
    // in the queue, all due at the same morning tick.
    await seedPending(h, [
      { event: quietFirst, reason: 'quiet-hours', dueAt: DAWN },
      { event: quietSecond, reason: 'quiet-hours', dueAt: DAWN },
      { event: rateLimited, reason: 'rate-limit', dueAt: DAWN },
    ])
    h.setNow(DAWN)
    const dawn = await h.policy.tick({ now: DAWN })
    assert.equal(dawn.digests.length, 0)
    assert.equal(dawn.sent.length, 2, 'the quiet batch is one summary and the rate-limit delivery is one separate message')
    assert.equal(h.sent.length, 2)
    assert.equal(h.sent[0].text, [
      'Delivered: 登录改造已完成',
      '新的登录流程已经上线，旧入口仍然可用。',
      '',
      'Delivered: 导出中心支持断点续传',
      '大文件导出中断后可以从上次的位置继续。',
    ].join('\n'), 'only the quiet-hours backlog is merged')
    assert.equal(h.sent[0].text.includes('每小时报表'), false, 'the rate-limit backlog never joins the quiet-hours summary')
    assert.equal(h.sent[1].text, 'Delivered: 每小时报表已交付\n每小时报表现在会按时发送到你的邮箱。',
      'the old rate-limit delivery stays its own unchanged two-line message')
    assert.equal(h.sent[1].text.split('\n').length, 2)
    const state = await h.store.read()
    assert.deepEqual(state.pending, [])
    assert.equal(state.bucket[CHAT].tokens, 28, 'the summary and the separate delivery each spend one of the thirty tokens')
    assert.deepEqual(Object.values(state.lastSent).sort(), [
      'completed:review-2',
      'completed:review-3',
      'completed:review-4',
    ])
  } finally {
    await h.close()
  }
})

test('written decisions never enter the pending buffer even when the coalesce cap is tiny', async () => {
  const h = await harness({ config: { coalesce: { maxEvents: 1, windowMs: 1_000 } } })
  try {
    await h.subscribe()
    const results = await h.policy.submitAll([
      deferredDecisionEvent(h.workspace, 2),
      deferredDecisionEvent(h.workspace, 3),
    ])
    assert.deepEqual(results.map(result => result.outcome), ['sent', 'sent'],
      'even a deferred-flagged written decision bypasses the window and its cap')
    assert.equal(h.sent.length, 2, 'two decisions are two independent cards')
    assert.match(h.sent[0].text, /^## Deferred decision 2$/mu)
    assert.match(h.sent[1].text, /^## Deferred decision 3$/mu)
    assert.equal(h.sent[0].text.includes('Deferred decision 3'), false)
    assert.equal(h.sent[1].text.includes('Deferred decision 2'), false)
    const state = await h.store.read()
    assert.deepEqual(state.pending, [], 'no decision is buffered for a window or early flush')
    assert.equal(state.bucket[CHAT], undefined, 'no token was spent or reserved')
    assert.equal((await h.policy.tick({ now: NOW + 9 * MINUTE })).sent.length, 0)
    assert.equal(h.sent.length, 2, 'a later tick sends no duplicate')
  } finally {
    await h.close()
  }
})

test('a Config-overridden window is ignored by written decisions, which still go out immediately', async () => {
  const h = await harness({ config: { coalesce: { windowMs: 6 * HOUR } } })
  try {
    await h.subscribe()
    const result = await h.policy.submit(decisionEvent(h.workspace, FEATURE, 'hd-window', 1, 'No waiting window'))
    assert.equal(result.outcome, 'sent')
    assert.equal(h.sent.length, 1, 'the six-hour window never delays a written decision')
    assert.match(h.sent[0].text, /^## No waiting window$/mu)
    assert.deepEqual((await h.store.read()).pending, [])
  } finally {
    await h.close()
  }
})

test('a Config-overridden bucket capacity constrains only deliveries, never decisions arriving beside them', async () => {
  const h = await harness({ config: { bucket: { capacity: 2 } } })
  try {
    await h.subscribe()
    const completed = (cycle: number) => completedEvent(h.workspace, FEATURE, `completed:review-${cycle}`)
    await h.policy.submit(completed(2))
    await h.policy.submit(completed(3))
    const third = await h.policy.submit(completed(4))
    assert.equal(third.outcome, 'folded', 'the third delivery overflows the capacity of two')
    let state = await h.store.read()
    assert.equal(state.pending.length, 1)
    assert.equal(state.pending[0].reason, 'rate-limit')
    assert.equal(state.bucket[CHAT].tokens, 0)

    // The bucket is empty, yet every written decision still leaves at once and
    // the held delivery is untouched.
    const decision = await h.policy.submit(decisionEvent(h.workspace, FEATURE, 'hd-bucket', 1, 'Decide despite the empty bucket'))
    assert.equal(decision.outcome, 'sent')
    state = await h.store.read()
    assert.equal(state.bucket[CHAT].tokens, 0, 'the decision neither spent nor refilled a token')
    assert.equal(state.pending.length, 1)
    assert.equal(state.pending[0].eventKind, 'run.completed')
    assert.equal(h.sent.length, 3)
    assert.match(h.sent[2].text, /^## Decide despite the empty bucket$/mu)

    const retry = await h.policy.tick({ now: NOW + 10 * MINUTE })
    assert.equal(retry.sent.length, 1, 'only the held delivery retries after a token is refilled')
    assert.equal(retry.digests.length, 0)
    assert.equal(h.sent.length, 4)
    assert.equal(h.sent[3].text, 'Delivered: demo delivery\nDelivered the demo change and verified it end to end.')
    assert.equal((await h.store.read()).pending.length, 0)
  } finally {
    await h.close()
  }
})

test('the policy judges by the workspace switch AND the feature switch, not by a subscription record', async () => {
  const h = await harness()
  try {
    await h.store.run(state => subscribe(state, {
      chatId: CHAT,
      threadId: THREAD,
      workspace: h.workspace,
      feature: FEATURE,
      by: 'human',
      at: new Date(NOW).toISOString(),
    }))
    const offByDefault = await h.policy.submit(completedEvent(h.workspace, FEATURE, 'completed:review-2', ['01-first']))
    assert.equal(offByDefault.outcome, 'suppressed',
      'a subscription record alone does not turn notifications on')
    assert.equal(h.sent.length, 0)
    assert.equal((await h.store.read()).pending.length, 0)

    await h.store.run(state => setWorkspaceSwitch(state, { workspace: h.workspace, enabled: true }))
    const enabled = await h.policy.submit(completedEvent(h.workspace, FEATURE, 'completed:review-2', ['01-first']))
    assert.equal(enabled.outcome, 'sent', 'workspace switch on and the default-on feature switch allow delivery')
    assert.equal(enabled.buffered, 0, 'a delivery result is sent at once, not buffered')
    assert.equal(h.sent.length, 1)

    await h.store.run(state => setFeatureSwitch(state, { workspace: h.workspace, feature: FEATURE, enabled: false }))
    const offFeature = await h.policy.submit(decisionEvent(h.workspace, FEATURE, 'hd-aaa', 1, 'Choose the write scope'))
    assert.equal(offFeature.outcome, 'suppressed', 'a feature switch off suppresses even with the workspace switch on')
    assert.equal((await h.store.read()).pending.length, 0, 'no new pending entry for the switched-off feature')
  } finally {
    await h.close()
  }
})

test('an unsubscribed feature produces no send and no pending entry', async () => {
  const h = await harness()
  try {
    const result = await h.policy.submit(completedEvent(h.workspace, FEATURE, 'completed:review-2', ['01-first']))
    assert.equal(result.outcome, 'suppressed')
    assert.equal(h.sent.length, 0)
    const state = await h.store.read()
    assert.equal(state.pending.length, 0)
    assert.deepEqual(state.lastSent, {})
  } finally {
    await h.close()
  }
})

test('the same delivery state version is sent only once', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const event = completedEvent(h.workspace, FEATURE, 'completed:review-2', ['01-first'])
    assert.equal((await h.policy.submit(event)).outcome, 'sent')
    assert.equal(h.sent.length, 1)

    const duplicate = await h.policy.submit(event)
    assert.equal(duplicate.outcome, 'suppressed', 'the already-sent version is not sent again')
    assert.equal(h.sent.length, 1)
    assert.deepEqual((await h.store.read()).pending, [])
  } finally {
    await h.close()
  }
})

test('the coalesced template names every event and the digest lists them under readable requirements', () => {
  const events = [
    legacyFindingsRenderEvent('/workspace/demo', 2),
    legacyFindingsRenderEvent('/workspace/demo', 3),
    legacyFindingsRenderEvent('/workspace/demo', 4),
  ]
  const coalesced = renderCoalescedNotification(events, 'en')
  assert.match(coalesced, /^## Recent progress$/mu)
  assert.doesNotMatch(coalesced, /has 3 event\(s\)|folded|\[Superagent/u,
    'the coalesced message no longer explains the window or counts events')
  assert.match(coalesced, /^### Some items need your attention · requirement `demo`$/mu,
    'events are grouped under a readable requirement heading')
  assert.match(coalesced, /overall review findings \(cycle 2\)/u, 'the first event of the window is named')
  assert.match(coalesced, /overall review findings \(cycle 3\)/u, 'the second event of the window is named')
  assert.match(coalesced, /overall review findings \(cycle 4\)/u, 'the third event of the window is named')
  assert.equal((coalesced.match(/02-draft/gu) ?? []).length, 3,
    'every event of the requirement keeps its own line')

  const digest = renderDigestNotification(events, 'en')
  assert.match(digest, /^## Progress summary$/mu)
  assert.doesNotMatch(digest, /folded|more event\(s\)|\[Superagent/u,
    'the digest no longer speaks of folding or internal counts')
  assert.match(digest, /^### Some items need your attention · requirement `demo`$/mu,
    'the digest groups events under a readable requirement heading')
  assert.match(digest, /overall review findings \(cycle 2\)/u, 'the digest lists the first event')
  assert.match(digest, /overall review findings \(cycle 3\)/u, 'the digest lists the second event')
  assert.match(digest, /overall review findings \(cycle 4\)/u, 'the digest lists the third event, with no cap')
  assert.equal((digest.match(/02-draft/gu) ?? []).length, 3,
    'every requirement line keeps its own event instead of a folded count')
})

/**
 * A legacy ticket-shaped findings / draft needs-human event kept only as a
 * historical-rendering fixture. Detection never produces it any more and the
 * policy suppresses it; the render helpers still understand the old shape.
 */
function legacyFindingsRenderEvent(workspace: string, cycle: number): NotifyEvent {
  return {
    kind: 'run.needs-human',
    workspace,
    feature: FEATURE,
    stateVersion: `needs-human:review@findings@cycle-${cycle}`,
    tickets: [{
      id: '02-draft',
      title: 'Draft follow-up',
      execution: 'draft',
      file: `.scratch/${FEATURE}/issues/02-draft.md`,
    }],
    review: { verdict: 'findings', cycle },
    deferred: true,
  }
}

/**
 * A written decision request carrying the reserved `deferred` flag.
 *
 * No observation sets the flag any more, but it stays part of the event shape
 * and the policy still routes a deferred event through the coalescing window
 * and quiet hours. Using a real written decision keeps that path covered
 * without relying on a retired ticket-shaped snapshot.
 */
function deferredDecisionEvent(workspace: string, version: number): NotifyEvent {
  const id = `hd-deferred-${version}`
  return {
    kind: 'run.needs-human',
    workspace,
    feature: FEATURE,
    stateVersion: `needs-human:${id}@v${version}`,
    itemKey: `decision:${id}`,
    tickets: [],
    deferred: true,
    humanDecision: {
      id,
      version,
      source: 'needs-decision',
      sourceKind: 'needs-decision',
      task: `${FEATURE}/03-decide`,
      title: `Deferred decision ${version}`,
      decide: 'Should this written decision wait for a later window?',
      whyNow: 'The Domain Lead wrote this request for the person to decide.',
      recommendation: 'Keep the current scope until the person replies.',
      howToReply: 'Reply 1 to agree / 2 to decline / 3 to hold.',
      options: [
        { id: 'agree', label: 'Agree to the suggested change', role: 'act' },
        { id: 'decline', label: 'Keep the current scope', role: 'decline' },
        { id: 'later', label: 'Decide later', role: 'hold' },
      ],
      recommendedOptionId: 'agree',
    },
  }
}

test('a deferred-flagged written decision still sends immediately by day and dedupes by state version', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const event = deferredDecisionEvent(h.workspace, 3)
    assert.equal(event.kind, 'run.needs-human')
    assert.equal(event.deferred, true)

    const first = await h.policy.submit(event)
    assert.equal(first.outcome, 'sent', 'the reserved deferred flag no longer sends a decision to the window')
    assert.equal(first.buffered, 0)
    assert.equal(h.sent.length, 1, 'the written decision is one immediate card')
    assert.match(h.sent[0].text, /^## Deferred decision 3$/mu)
    assert.match(h.sent[0].text, /^\*\*What you need to decide:\*\* Should this written decision wait for a later window\?$/mu)
    assert.equal(h.sent[0].text.includes('Progress summary'), false)
    const state = await h.store.read()
    assert.deepEqual(state.pending, [], 'nothing waits for a coalescing window')
    assert.equal(state.bucket[CHAT], undefined, 'the decision spends no token')

    const repeat = await h.policy.submit(event)
    assert.equal(repeat.outcome, 'suppressed', 'the sent state version is not re-sent')
    assert.equal(h.sent.length, 1)

    const nextVersion = deferredDecisionEvent(h.workspace, 4)
    assert.notEqual(nextVersion.stateVersion, event.stateVersion)
    assert.equal((await h.policy.submit(nextVersion)).outcome, 'sent', 'a new written version notifies again')
    assert.equal(h.sent.length, 2)
    await h.policy.tick({ now: NOW + 20 * MINUTE })
    assert.equal(h.sent.length, 2, 'later ticks never resend or fold the cards')
  } finally {
    await h.close()
  }
})

test('a deferred-flagged written decision held by quiet hours leaves at dawn as its own card, never a digest', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const night = Date.parse('2026-12-21T23:30:00+08:00')
    const morning = Date.parse('2026-12-22T08:00:00+08:00')
    h.setNow(night)
    const event = deferredDecisionEvent(h.workspace, 3)

    const result = await h.policy.submit(event)
    assert.equal(result.outcome, 'buffered')
    assert.equal(h.sent.length, 0, 'the written decision is not pushed immediately at night')

    const waiting = await h.store.read()
    assert.equal(waiting.pending.length, 1)
    assert.equal(waiting.pending[0].reason, 'quiet-hours')
    assert.equal(waiting.pending[0].dueAt, new Date(morning).toISOString())
    assert.equal((await h.policy.submit(event)).buffered, 0, 'the same night version is not queued twice')

    const early = await h.policy.tick({ now: morning - MINUTE })
    assert.equal(early.sent.length, 0)
    assert.equal(early.digests.length, 0)
    assert.equal(h.sent.length, 0, 'nothing goes out before digestAt')
    const due = await h.policy.tick({ now: morning })
    assert.equal(due.digests.length, 0, 'the morning releases no digest')
    assert.equal(due.sent.length, 1, 'the held decision leaves as its own card')
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /^## Deferred decision 3$/mu, 'the card keeps its written title')
    assert.match(h.sent[0].text, /^\*\*What you need to decide:\*\* Should this written decision wait for a later window\?$/mu)
    assert.doesNotMatch(h.sent[0].text, /^## Progress summary$/mu)
    assert.equal((await h.store.read()).pending.length, 0)

    assert.equal((await h.policy.submit(event)).outcome, 'suppressed')
    assert.equal(h.sent.length, 1, 'the morning card state version is not re-sent')
  } finally {
    await h.close()
  }
})

test('an old queued coalesce-window decision that comes due inside quiet hours waits for the morning card', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const evening = Date.parse('2026-12-21T21:55:00+08:00')
    const morning = Date.parse('2026-12-22T08:00:00+08:00')
    h.setNow(evening)
    const event = deferredDecisionEvent(h.workspace, 3)
    // An older Host left this written decision in the coalescing window.
    await seedPending(h, [{ event, reason: 'coalesce-window', dueAt: evening + 10 * MINUTE }])

    const insideQuiet = await h.policy.tick({ now: evening + 15 * MINUTE })
    assert.equal(insideQuiet.sent.length, 0, 'the old window entry never leaks out at night')
    assert.equal(insideQuiet.digests.length, 0)
    assert.equal(h.sent.length, 0)
    const waiting = await h.store.read()
    assert.equal(waiting.pending.length, 1)
    assert.equal(waiting.pending[0].reason, 'quiet-hours')
    assert.equal(waiting.pending[0].dueAt, new Date(morning).toISOString())

    const due = await h.policy.tick({ now: morning })
    assert.equal(due.digests.length, 0, 'the morning releases no digest')
    assert.equal(due.sent.length, 1, 'the old queued decision leaves as an independent card')
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /^## Deferred decision 3$/mu)
    assert.doesNotMatch(h.sent[0].text, /^## Progress summary$/mu)
    assert.deepEqual((await h.store.read()).pending, [])
  } finally {
    await h.close()
  }
})

test('the scheduler policy tick throttle calls immediately, skips inside 60s and calls again at 60s', async () => {
  let clock = NOW
  const calls: Array<number | undefined> = []
  const throttle = createNotificationPolicyTickThrottle(async (input) => {
    calls.push(input?.now)
    return {
      now: new Date(input?.now ?? clock).toISOString(),
      sent: [],
      digests: [],
      pending: 0,
      buckets: {},
    }
  }, { now: () => clock, intervalMs: MINUTE })

  await throttle()
  assert.deepEqual(calls, [NOW], 'the first scheduler tick calls the policy immediately')

  clock = NOW + MINUTE - 1
  assert.equal(await throttle(), undefined)
  assert.deepEqual(calls, [NOW], 'a scheduler tick inside the minute does not reach the policy')

  clock = NOW + MINUTE
  await throttle()
  assert.deepEqual(calls, [NOW, NOW + MINUTE], 'the tick at exactly 60 seconds reaches the policy again')

  clock = NOW + 2 * MINUTE - 1
  assert.equal(await throttle(), undefined)
  assert.deepEqual(calls, [NOW, NOW + MINUTE], 'each allowed call starts a fresh 60-second window')

  clock = NOW + 2 * MINUTE
  await throttle()
  assert.deepEqual(calls, [NOW, NOW + MINUTE, NOW + 2 * MINUTE])
})

test('the throttled scheduler tick delivers a due held decision card at most one minute late', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    let clock = NOW
    h.setNow(clock)
    // A written decision an older Host queued with its own later due time.
    const event = decisionEvent(h.workspace, FEATURE, 'hd-queued', 1, 'Queued decision card')
    await seedPending(h, [{ event, reason: 'quiet-hours', dueAt: NOW + 10 * MINUTE }])

    const throttle = createNotificationPolicyTickThrottle(input => h.policy.tick(input), { now: () => clock })
    await throttle()
    assert.equal(h.sent.length, 0, 'the first scheduler tick is immediate but the entry is not due yet')

    clock = NOW + 10 * MINUTE - 30_000
    h.setNow(clock)
    await throttle()
    assert.equal(h.sent.length, 0, 'the held decision due time has not arrived')

    clock = NOW + 10 * MINUTE
    h.setNow(clock)
    assert.equal(await throttle(), undefined, 'the due entry waits for the 60-second throttle')
    assert.equal(h.sent.length, 0, 'no message inside the same throttle minute')

    clock = NOW + 10 * MINUTE + 30_000
    h.setNow(clock)
    const flush = await throttle()
    assert.equal(flush?.sent.length, 1)
    assert.equal(flush?.digests.length, 0, 'the queued decision is never folded into a digest')
    assert.equal(h.sent.length, 1, 'the card goes out at the next allowed tick, 30 seconds after dueAt')
    assert.match(h.sent[0].text, /^## Queued decision card$/mu)
    assert.doesNotMatch(h.sent[0].text, /^## Progress summary$/mu)
    assert.doesNotMatch(h.sent[0].text, /^Entry: |\.scratch\//mu, 'the rendered message carries no local entry path')
    assert.equal((await h.store.read()).pending.length, 0)
  } finally {
    await h.close()
  }
})

/** One escalated human decision request event (the only production needs-human shape). */
function decisionEvent(
  workspace: string,
  feature: string,
  id: string,
  version: number,
  title: string,
): NotifyEvent {
  return {
    kind: 'run.needs-human',
    workspace,
    feature,
    stateVersion: `needs-human:${id}@v${version}`,
    itemKey: `decision:${id}`,
    tickets: [],
    humanDecision: {
      id,
      version,
      source: 'needs-decision',
      task: `${feature}/03-decide`,
      title,
      decide: 'Allow src/outside-scope.ts?',
      whyNow: 'The ticket stopped because the write scope is too narrow.',
      recommendation: 'Widen the write scope and rerun the ticket.',
      howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
      options: [
        { id: 'widen', label: 'Widen the write scope', role: 'act' },
        { id: 'keep', label: 'Keep the current scope', role: 'decline' },
        { id: 'later', label: 'Decide later', role: 'hold' },
      ],
      recommendedOptionId: 'widen',
    },
  }
}

test('each escalated decision request is one immediate message, never a merged summary', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const first = decisionEvent(h.workspace, FEATURE, 'hd-aaa', 1, 'Choose the write scope')
    const second = decisionEvent(h.workspace, FEATURE, 'hd-bbb', 1, 'Pick the release branch')

    const results = await h.policy.submitAll([first, second])
    assert.deepEqual(results.map(result => result.outcome), ['sent', 'sent'])
    assert.equal(h.sent.length, 2, 'two requests are two messages')
    assert.match(h.sent[0].text, /^## Choose the write scope$/mu)
    assert.match(h.sent[1].text, /^## Pick the release branch$/mu)
    assert.equal(h.sent[0].text.includes('Pick the release branch'), false, 'no request is folded into another')
    assert.deepEqual((await h.store.read()).pending, [], 'a decision request never enters the coalescing window')

    const replay = await h.policy.submitAll([first, second])
    assert.deepEqual(replay.map(result => result.outcome), ['suppressed', 'suppressed'],
      're-observing the same request versions sends nothing')
    assert.equal(h.sent.length, 2)

    const updated = decisionEvent(h.workspace, FEATURE, 'hd-aaa', 2, 'Choose the write scope')
    const changed = await h.policy.submit(updated)
    assert.equal(changed.outcome, 'sent')
    assert.equal(h.sent.length, 3, 'a new version is one more message')
  } finally {
    await h.close()
  }
})

/** One open major repair request event carrying the controller's written text. */
function repairEvent(
  workspace: string,
  feature: string,
  id: string,
  version: number,
  title: string,
): NotifyEvent {
  return {
    kind: 'run.needs-human',
    workspace,
    feature,
    stateVersion: `needs-human:repair:${id}@v${version}`,
    itemKey: `repair:${id}`,
    tickets: [],
    majorRepair: {
      id,
      version,
      task: `${feature}/06`,
      title,
      decide: 'May this repair touch code outside the ticket write scope?',
      whyNow: 'Without it the rerun is refused again.',
      recommendation: 'Widen this one scope, then let the Domain Lead close it.',
      howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
      options: [
        { id: 'widen', label: 'Extend the repair scope', role: 'act' },
        { id: 'keep', label: 'Keep the current scope', role: 'decline' },
        { id: 'later', label: 'Decide later', role: 'hold' },
      ],
      recommendedOptionId: 'widen',
    },
  }
}

test('a major repair request is an immediate message with its own dedupe slot, never a merged summary', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const repair = repairEvent(h.workspace, FEATURE, 'rr-aaa', 1, 'Allow the extra write scope')
    const decision = decisionEvent(h.workspace, FEATURE, 'hd-aaa', 1, 'Choose the write scope')

    const results = await h.policy.submitAll([repair, decision])
    assert.deepEqual(results.map(result => result.outcome), ['sent', 'sent'])
    assert.equal(h.sent.length, 2, 'the repair request and the decision are two messages')
    assert.match(h.sent[0].text, /^## Allow the extra write scope$/mu)
    assert.equal(h.sent[0].text.includes('Choose the write scope'), false)
    assert.deepEqual((await h.store.read()).pending, [], 'a repair request never enters the coalescing window')

    const repairReplay = await h.policy.submit(repair)
    assert.equal(repairReplay.outcome, 'suppressed', 'the same request version is not re-sent')
    const decisionReplay = await h.policy.submit(decision)
    assert.equal(decisionReplay.outcome, 'suppressed', 'the two sources keep separate slots')
    assert.equal(h.sent.length, 2)

    const rewritten = repairEvent(h.workspace, FEATURE, 'rr-aaa', 2, 'Allow the extra write scope')
    assert.equal((await h.policy.submit(rewritten)).outcome, 'sent')
    assert.equal(h.sent.length, 3, 'a rewritten request version is one more message')
  } finally {
    await h.close()
  }
})

/** The system-written authorization request event (human-friendly-notifications/05). */
function authorizationEvent(workspace: string, feature: string, version: number): NotifyEvent {
  return {
    kind: 'run.needs-human',
    workspace,
    feature,
    stateVersion: `needs-human:hd-auth@v${version}`,
    itemKey: 'decision:hd-auth',
    tickets: [],
    humanDecision: {
      id: 'hd-auth',
      version,
      source: 'authorization',
      task: 'authorization',
      title: 'Run authorization needed',
      decide: 'Should I authorize one run for this work now?',
      whyNow: 'The work is ready, but no run authorization covers it, so I cannot start yet.',
      recommendation: 'My recommendation: authorize one run so the ready work can start.',
      howToReply: 'Tap "Act on the suggestion" to agree; "I have another idea" to change the scope; '
        + '"Leave it for now" to hold.',
    },
  }
}

test('an authorization request is one immediate message and is deduped by id and version', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const event = authorizationEvent(h.workspace, FEATURE, 1)

    const submitted = await h.policy.submit(event)
    assert.equal(submitted.outcome, 'sent')
    assert.equal(h.sent.length, 1, 'a person is waiting: it bypasses the coalescing window')
    assert.match(h.sent[0].text, /^## Run authorization needed$/mu)
    assert.match(h.sent[0].text, /\*\*What you need to decide:\*\*/u)
    assert.deepEqual((await h.store.read()).pending, [], 'it never enters the window')

    assert.equal((await h.policy.submit(event)).outcome, 'suppressed',
      're-observing the same request and version sends nothing')
    assert.equal(h.sent.length, 1)

    assert.equal((await h.policy.submit(authorizationEvent(h.workspace, FEATURE, 2))).outcome, 'sent')
    assert.equal(h.sent.length, 2, 'a rewritten request is exactly one more message')
    assert.equal((await h.policy.submit(authorizationEvent(h.workspace, FEATURE, 2))).outcome, 'suppressed')
    assert.equal(h.sent.length, 2)
  } finally {
    await h.close()
  }
})


test('consecutive written decisions all leave when the token bucket is empty, leaving the bucket untouched', async () => {
  const h = await harness({ config: { bucket: { capacity: 1, refillMs: HOUR } } })
  try {
    await h.subscribe()
    const emptyAt = new Date(NOW).toISOString()
    await h.store.run((state) => {
      state.bucket[CHAT] = { tokens: 0, updatedAt: emptyAt }
    })
    const first = decisionEvent(h.workspace, FEATURE, 'hd-empty-1', 1, 'First empty-bucket decision')
    const second = decisionEvent(h.workspace, FEATURE, 'hd-empty-2', 1, 'Second empty-bucket decision')
    const third = repairEvent(h.workspace, FEATURE, 'rr-empty-3', 1, 'Third empty-bucket repair')

    const results = await h.policy.submitAll([first, second, third])
    assert.deepEqual(results.map(result => result.outcome), ['sent', 'sent', 'sent'],
      'an empty bucket neither drops nor rate-limits a written decision')
    assert.equal(h.sent.length, 3, 'each decision is its own message')
    assert.match(h.sent[0].text, /^## First empty-bucket decision$/mu)
    assert.match(h.sent[1].text, /^## Second empty-bucket decision$/mu)
    assert.match(h.sent[2].text, /^## Third empty-bucket repair$/mu)
    for (const message of h.sent) {
      assert.equal(message.text.includes('Progress summary'), false)
      assert.equal(message.text.includes('empty-bucket'), true)
    }
    const state = await h.store.read()
    assert.deepEqual(state.pending, [], 'nothing enters rate-limit pending')
    assert.deepEqual(state.bucket[CHAT], { tokens: 0, updatedAt: emptyAt },
      'the empty bucket is neither spent nor refilled nor rewritten by decision cards')
  } finally {
    await h.close()
  }
})

test('old queued written decisions under rate-limit, window and quiet-hours reasons all leave as independent clickable cards', async () => {
  const h = await harness({
    config: { bucket: { capacity: 1, refillMs: HOUR } },
    cards: { isReady: () => true },
  })
  try {
    await h.subscribe()
    const emptyAt = new Date(NOW).toISOString()
    await h.store.run((state) => {
      state.bucket[CHAT] = { tokens: 0, updatedAt: emptyAt }
    })
    const rateLimited = decisionEvent(h.workspace, FEATURE, 'hd-old-rate', 1, 'Old rate-limited decision')
    const windowed = deferredDecisionEvent(h.workspace, 2)
    const quietHeld = repairEvent(h.workspace, FEATURE, 'rr-old-quiet', 1, 'Old quiet-held repair')
    const morning = Date.parse('2026-12-22T08:00:00+08:00')
    await seedPending(h, [
      { event: rateLimited, reason: 'rate-limit', dueAt: NOW },
      { event: windowed, reason: 'coalesce-window', dueAt: NOW },
      { event: quietHeld, reason: 'quiet-hours', dueAt: morning },
    ])

    const ticked = await h.policy.tick({ now: morning })
    assert.equal(ticked.digests.length, 0, 'no old-rule queue entry is digested')
    assert.equal(ticked.sent.length, 3, 'each old queued decision leaves as its own message')
    assert.equal(h.sent.length, 3)
    const titles = ['Old rate-limited decision', 'Deferred decision 2', 'Old quiet-held repair']
    for (const [index, title] of titles.entries()) {
      const message = h.sent[index]
      assert.ok(message.card !== undefined, `${title}: leaves as an interactive card`)
      const card = message.card as {
        schema?: string
        header?: { title?: { content?: string } }
      }
      assert.equal(card.schema, '2.0')
      assert.equal(card.header?.title?.content, title)
      assert.equal(JSON.stringify(card).includes('"tag":"button"'), true, `${title}: the card is clickable`)
      const serialized = JSON.stringify(card)
      for (const other of titles) {
        if (other !== title) assert.equal(serialized.includes(other), false, `${title}: no other decision is merged in`)
      }
      assert.equal(message.text.includes('Progress summary'), false)
    }
    const state = await h.store.read()
    assert.deepEqual(state.pending, [], 'all old pending decisions are cleared once sent')
    assert.equal(state.bucket[CHAT].tokens, 1,
      'the ordinary tick refilled the one-token bucket and the old queued decisions left it unspent')
    assert.equal(Object.keys(state.cardActions).length, 3, 'each clickable card records its own action mapping')
  } finally {
    await h.close()
  }
})

test('an old rate-limit or window decision queued for a later time is released on the next tick without waiting or spending a token', async () => {
  const h = await harness({ config: { bucket: { capacity: 1, refillMs: HOUR } } })
  try {
    await h.subscribe()
    const emptyAt = new Date(NOW).toISOString()
    await h.store.run((state) => {
      state.bucket[CHAT] = { tokens: 0, updatedAt: emptyAt }
    })
    const rateLimited = decisionEvent(h.workspace, FEATURE, 'hd-later-rate', 1, 'Rate-limit backlog decision')
    const windowed = deferredDecisionEvent(h.workspace, 7)
    await seedPending(h, [
      { event: rateLimited, reason: 'rate-limit', dueAt: NOW + 10 * MINUTE },
      { event: windowed, reason: 'coalesce-window', dueAt: NOW + HOUR },
    ])

    const ticked = await h.policy.tick({ now: NOW + MINUTE })
    assert.equal(ticked.digests.length, 0, 'neither old backlog entry is folded into a digest')
    assert.equal(ticked.sent.length, 2, 'both old backlog decisions leave at the first tick, before their old due times')
    assert.equal(h.sent.length, 2)
    assert.match(h.sent[0].text, /^## Rate-limit backlog decision$/mu)
    assert.match(h.sent[1].text, /^## Deferred decision 7$/mu)
    for (const message of h.sent) {
      assert.doesNotMatch(message.text, /Progress summary|Recent progress|Needs your decision or action/u)
    }
    const state = await h.store.read()
    assert.deepEqual(state.pending, [])
    assert.deepEqual(state.bucket[CHAT], { tokens: 0, updatedAt: emptyAt },
      'the empty bucket is untouched by the released decision cards')
  } finally {
    await h.close()
  }
})

test('a written decision held by quiet hours leaves at dawn as an independent clickable card', async () => {
  const h = await harness({ cards: { isReady: () => true } })
  try {
    await h.subscribe()
    const night = Date.parse('2026-12-21T23:30:00+08:00')
    const morning = Date.parse('2026-12-22T08:00:00+08:00')
    h.setNow(night)
    const event = decisionEvent(h.workspace, FEATURE, 'hd-night-card', 1, 'Choose the night scope')
    assert.equal((await h.policy.submit(event)).outcome, 'buffered')
    assert.equal(h.sent.length, 0, 'quiet hours still hold the decision at night')
    const waiting = await h.store.read()
    assert.equal(waiting.pending.length, 1)
    assert.equal(waiting.pending[0].reason, 'quiet-hours')
    assert.equal(waiting.pending[0].dueAt, new Date(morning).toISOString())
    assert.deepEqual(waiting.cardActions, {}, 'no card is sent or recorded while held')

    const due = await h.policy.tick({ now: morning })
    assert.equal(due.digests.length, 0, 'the morning does not fold the decision into a digest')
    assert.equal(due.sent.length, 1)
    assert.equal(h.sent.length, 1)
    const message = h.sent[0]
    assert.ok(message.card !== undefined, 'the held decision leaves as an interactive card')
    const card = message.card as { schema?: string; header?: { title?: { content?: string } } }
    assert.equal(card.schema, '2.0')
    assert.equal(card.header?.title?.content, 'Choose the night scope')
    assert.equal(JSON.stringify(card).includes('"tag":"button"'), true, 'the dawn card is clickable')
    assert.doesNotMatch(message.text, /^## Progress summary$/mu)
    const state = await h.store.read()
    assert.deepEqual(state.pending, [])
    assert.equal(Object.keys(state.cardActions).length, 1, 'the clickable card records its action mapping')
  } finally {
    await h.close()
  }
})

// --- retired run.lifecycle / findings / orchestrator-failed notices ---

/** One historical run.lifecycle event, kept to seed old queues and check suppression. */
function lifecycleEvent(
  workspace: string,
  phase: 'started' | 'completed' | 'stopped' | 'needs-decision' | 'findings',
  overrides: { grantId?: string; feature?: string; cycle?: number } = {},
): NotifyEvent {
  const grantId = overrides.grantId ?? 'grant-run-1'
  const cycle = overrides.cycle ?? 3
  const key = phase === 'findings'
    ? `run-lifecycle:review:findings:cycle-${cycle}`
    : `run-lifecycle:grant:${grantId}:${phase}`
  return {
    kind: 'run.lifecycle',
    workspace,
    feature: overrides.feature ?? FEATURE,
    stateVersion: key,
    itemKey: key,
    tickets: [],
    lifecycle: {
      phase,
      ...(phase === 'findings' ? { cycle } : {}),
      ...(phase === 'stopped' || phase === 'needs-decision'
        ? { stopReason: 'no-progressable-work', detail: 'the last ticket needs the Domain Lead' }
        : {}),
    },
  }
}

test('no run.lifecycle phase or findings conclusion can be submitted any more', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    for (const phase of ['started', 'completed', 'stopped', 'needs-decision', 'findings'] as const) {
      const submitted = await h.policy.submit(lifecycleEvent(h.workspace, phase))
      assert.equal(submitted.outcome, 'suppressed', `${phase} is retired`)
      assert.equal(submitted.sends.length, 0)
      assert.equal(submitted.buffered, 0)
      assert.match(submitted.reason ?? '', /no longer produced or sent/u)
    }
    assert.equal(h.sent.length, 0, 'no lifecycle notice reaches the transport')
    assert.deepEqual((await h.store.read()).pending, [], 'no lifecycle notice enters a window or digest')
    assert.deepEqual((await h.store.read()).lastSent, {})
  } finally {
    await h.close()
  }
})

test('legacy queued lifecycle, findings, orchestrator-failed and ticket-shaped snapshots are dropped on tick without sending or folding', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    await seedPending(h, [
      { event: lifecycleEvent(h.workspace, 'started', { grantId: 'grant-old-1' }), reason: 'coalesce-window', dueAt: NOW },
      { event: lifecycleEvent(h.workspace, 'completed', { grantId: 'grant-old-1' }), reason: 'coalesce-window', dueAt: NOW },
      { event: lifecycleEvent(h.workspace, 'stopped', { grantId: 'grant-old-1' }), reason: 'rate-limit', dueAt: NOW },
      { event: lifecycleEvent(h.workspace, 'needs-decision', { grantId: 'grant-old-1' }), reason: 'quiet-hours', dueAt: NOW },
      { event: lifecycleEvent(h.workspace, 'findings', { cycle: 3 }), reason: 'quiet-hours', dueAt: NOW },
      {
        event: orchestratorFailedEvent(h.workspace, 'orchestrator-failed:model-error:2026-12-22T10:00:00.000Z'),
        reason: 'coalesce-window',
        dueAt: NOW,
      },
      {
        event: legacyTicketNeedsHumanEvent(h.workspace, FEATURE, '02-draft', 'needs-human:02-draft@draft#0'),
        reason: 'coalesce-window',
        dueAt: NOW,
      },
    ])
    assert.equal((await h.store.read()).pending.length, 7)

    const ticked = await h.policy.tick({ now: NOW })
    assert.equal(ticked.sent.length, 0, 'no coalesced message is sent')
    assert.equal(ticked.digests.length, 0, 'no digest folds old snapshots')
    assert.equal(ticked.pending, 0)
    assert.equal(h.sent.length, 0, 'no send, no fold and no resend')
    assert.deepEqual((await h.store.read()).pending, [], 'the old queue is discarded')
    assert.equal(Object.values((await h.store.read()).lastSent).some(version => String(version).startsWith('run-lifecycle:')), false,
      'old snapshots are not recorded as sent either')

    const later = await h.policy.tick({ now: NOW + HOUR })
    assert.equal(later.sent.length + later.digests.length, 0)
    assert.equal(h.sent.length, 0)
  } finally {
    await h.close()
  }
})

test('upgrade cleanup keeps queued written decisions and delivery completions beside retired snapshots', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const morning = Date.parse('2026-12-22T08:00:00+08:00')
    const decision = decisionEvent(h.workspace, FEATURE, 'hd-aaa', 1, 'Choose the write scope')
    const completed = completedEvent(h.workspace, FEATURE, 'completed:review-2')
    await seedPending(h, [
      { event: decision, reason: 'quiet-hours', dueAt: morning },
      { event: completed, reason: 'quiet-hours', dueAt: morning },
      { event: lifecycleEvent(h.workspace, 'findings', { cycle: 3 }), reason: 'quiet-hours', dueAt: morning },
      { event: lifecycleEvent(h.workspace, 'stopped', { grantId: 'grant-old-1' }), reason: 'rate-limit', dueAt: morning },
      {
        event: orchestratorFailedEvent(h.workspace, 'orchestrator-failed:model-error:2026-12-22T10:00:00.000Z'),
        reason: 'quiet-hours',
        dueAt: morning,
      },
      {
        event: legacyTicketNeedsHumanEvent(h.workspace, FEATURE, '02-draft', 'needs-human:02-draft@draft#0'),
        reason: 'quiet-hours',
        dueAt: morning,
      },
    ])

    const dawn = await h.policy.tick({ now: morning })
    assert.equal(dawn.digests.length, 0, 'the written decision no longer enters a digest')
    assert.equal(dawn.sent.length, 2, 'the written decision and the delivery completion each leave as their own message')
    assert.equal(h.sent.length, 2, 'only the still-valid written decision and delivery completion are sent')
    const texts = h.sent.map(message => message.text).join('\n')
    assert.match(texts, /^## Choose the write scope$/mu, 'the written decision survives the cleanup as its own card')
    assert.match(texts, /Allow src\/outside-scope\.ts\?/u)
    assert.match(texts, /demo delivery/u, 'the real delivery result survives the cleanup')
    assert.doesNotMatch(texts, /Progress summary|Recent progress/u, 'the morning emits no merged summary')
    assert.equal(h.sent[0].text.includes('demo delivery'), false, 'the decision card is independent of the delivery')
    assert.equal(h.sent[1].text.includes('Choose the write scope'), false, 'the delivery is independent of the decision')
    assert.doesNotMatch(texts,
      /overall review \(cycle|still has issues to address|This work has paused|automated work did not complete|02-draft title|Work has started|This round of work is complete/u,
      'no retired snapshot leaks into a message')
    assert.deepEqual((await h.store.read()).pending, [])
  } finally {
    await h.close()
  }
})

test('an active submission clears retired queued snapshots before an early window flush can look at them', async () => {
  const h = await harness({ config: { coalesce: { maxEvents: 1 } } })
  try {
    await h.subscribe()
    await seedPending(h, [
      { event: lifecycleEvent(h.workspace, 'stopped'), reason: 'coalesce-window', dueAt: NOW },
      { event: lifecycleEvent(h.workspace, 'findings', { cycle: 3 }), reason: 'rate-limit', dueAt: NOW },
    ])
    const result = await h.policy.submit(completedEvent(h.workspace, FEATURE, 'completed:review-2'))
    assert.equal(result.outcome, 'sent')
    assert.equal(h.sent.length, 1, 'only the real delivery leaves')
    assert.match(h.sent[0].text, /demo delivery/u)
    assert.doesNotMatch(h.sent[0].text, /This work has paused|still has issues to address/iu)
    assert.deepEqual((await h.store.read()).pending, [], 'retired snapshots are gone and the delivered one is recorded')
  } finally {
    await h.close()
  }
})

// --- upgrade cleanup and retraction of buffered snapshots ---

test('retractDeferred drops retired snapshots regardless of keep sets and keeps an active written decision', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const night = Date.parse('2026-12-21T23:30:00+08:00')
    const morning = Date.parse('2026-12-22T08:00:00+08:00')
    h.setNow(night)
    const activeDeferred = deferredDecisionEvent(h.workspace, 2)
    assert.equal((await h.policy.submit(activeDeferred)).outcome, 'buffered', 'the active written decision waits for dawn')
    await seedPending(h, [
      { event: lifecycleEvent(h.workspace, 'findings', { cycle: 3 }), reason: 'quiet-hours', dueAt: morning },
      { event: lifecycleEvent(h.workspace, 'findings', { cycle: 4 }), reason: 'quiet-hours', dueAt: morning },
      { event: lifecycleEvent(h.workspace, 'started', { grantId: 'grant-progress-1' }), reason: 'quiet-hours', dueAt: morning },
    ])
    assert.equal((await h.store.read()).pending.length, 4)

    const removed = await h.policy.retractDeferred({
      workspace: h.workspace,
      feature: FEATURE,
      keep: [activeDeferred.stateVersion],
      keepFindings: ['run-lifecycle:review:findings:cycle-4'],
    })
    assert.equal(removed, 3, 'all retired snapshots are dropped, even one named in keepFindings')
    const remaining = await h.store.read()
    assert.deepEqual(
      remaining.pending.map(entry => entry.stateVersion),
      [activeDeferred.stateVersion],
      'only the active written decision stays buffered',
    )

    const dawn = await h.policy.tick({ now: morning })
    assert.equal(dawn.digests.length, 0, 'the held written decision is never folded into a digest')
    assert.equal(dawn.sent.length, 1, 'the held written decision leaves as its own card')
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0]!.text, /^## Deferred decision 2$/mu,
      'the active written decision still leaves once at dawn, with its written title')
    assert.match(h.sent[0]!.text, /^\*\*What you need to decide:\*\* /mu, 'the card keeps its four written lines')
    assert.doesNotMatch(h.sent[0]!.text, /overall review|Work has started on a new request/u, 'no retired snapshot leaves')
    assert.deepEqual((await h.store.read()).pending, [])
  } finally {
    await h.close()
  }
})

test('a rate-limit or coalesce buffer full of retired snapshots sends and digests nothing when it comes due', async () => {
  const h = await harness({ config: { bucket: { capacity: 1 } } })
  try {
    await h.subscribe()
    // An empty bucket is the worst case for the old rate-limit snapshots.
    await h.store.run((state) => {
      state.bucket[CHAT] = { tokens: 0, updatedAt: new Date(NOW).toISOString() }
    })

    await seedPending(h, [
      { event: lifecycleEvent(h.workspace, 'findings', { cycle: 3 }), reason: 'rate-limit', dueAt: NOW + 10 * MINUTE },
      { event: lifecycleEvent(h.workspace, 'findings', { cycle: 4 }), reason: 'rate-limit', dueAt: NOW + 10 * MINUTE },
      { event: lifecycleEvent(h.workspace, 'started', { grantId: 'grant-bucket-1' }), reason: 'coalesce-window', dueAt: NOW + 10 * MINUTE },
      {
        event: orchestratorFailedEvent(h.workspace, 'orchestrator-failed:model-error:2026-12-22T10:00:00.000Z'),
        reason: 'rate-limit',
        dueAt: NOW + 10 * MINUTE,
      },
    ])

    const due = await h.policy.tick({ now: NOW + 10 * MINUTE })
    assert.equal(due.digests.length, 0, 'no digest is built from retired snapshots')
    assert.equal(due.sent.length, 0, 'no window message is built from retired snapshots')
    assert.equal(due.pending, 0)
    assert.equal(h.sent.length, 0, 'retired snapshots never reach a channel')
    assert.deepEqual((await h.store.read()).pending, [])

    const later = await h.policy.tick({ now: NOW + 20 * MINUTE })
    assert.equal(later.sent.length + later.digests.length, 0)
    assert.equal(h.sent.length, 0)
  } finally {
    await h.close()
  }
})

test('retractDeferred still retracts a stale deferred written decision and drops retired snapshots alongside it', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const night = Date.parse('2026-12-21T23:30:00+08:00')
    const morning = Date.parse('2026-12-22T08:00:00+08:00')
    h.setNow(night)
    const deferred = deferredDecisionEvent(h.workspace, 2)
    const findings = lifecycleEvent(h.workspace, 'findings', { cycle: 3 })
    assert.equal((await h.policy.submit(deferred)).outcome, 'buffered')
    await seedPending(h, [{ event: findings, reason: 'quiet-hours', dueAt: morning }])

    assert.equal(await h.policy.retractDeferred({
      workspace: h.workspace,
      feature: FEATURE,
      keep: [deferred.stateVersion],
      keepFindings: [findings.stateVersion],
    }), 1, 'the retired findings snapshot is dropped even though it is named in keepFindings')
    assert.deepEqual((await h.store.read()).pending.map(entry => entry.stateVersion), [deferred.stateVersion])

    assert.equal(await h.policy.retractDeferred({
      workspace: h.workspace,
      feature: FEATURE,
      keep: ['needs-human:changed@v2'],
      keepFindings: [findings.stateVersion],
    }), 1, 'a stale deferred written decision is still retractable')
    assert.deepEqual((await h.store.read()).pending, [])
  } finally {
    await h.close()
  }
})
