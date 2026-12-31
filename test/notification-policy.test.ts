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
import type { NotificationBucket } from '../src/notification-store.js'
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

async function harness(options: { config?: NotifyConfigInput } = {}): Promise<Harness> {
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
  const transport: NotifyTransport = {
    name: 'recording',
    async send(message) {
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
 * result carries no ticket fact: the message is the two written values plus two
 * fixed lines (human-friendly-notifications/04).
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

function needsHumanEvent(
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
  assert.equal(normalizeNotifyConfig().bucket.capacity, 6)
  assert.deepEqual(normalizeNotifyConfig({
    coalesce: { windowMs: 1_000 },
    bucket: { capacity: 2 },
  }), {
    coalesce: { windowMs: 1_000, maxEvents: 10 },
    bucket: { capacity: 2, refillMs: 600_000 },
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
    const tick = await h.policy.tick({ now: NOW + 10 * MINUTE })
    assert.equal(tick.buckets[CHAT], 1, 'one whole refill interval restores one token')
    assert.equal(tick.pending, 0)
    assert.equal((await h.store.read()).bucket[CHAT].tokens, 1, 'the refill is persisted')
  } finally {
    await h.close()
  }
})

test('a delivery result is sent immediately as its own three-line message and never coalesced', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const first = await h.policy.submit(completedEvent(h.workspace, FEATURE, 'completed:review-2', ['01-first']))
    assert.equal(first.outcome, 'sent', 'a delivery result does not wait for the ten-minute window')
    assert.equal(first.buffered, 0)
    assert.equal(h.sent.length, 1)
    const lines = h.sent[0].text.split('\n').filter(line => line.trim() !== '')
    assert.equal(lines.length, 4, 'a heading plus the three result lines')
    assert.match(h.sent[0].text, /^## demo delivery$/mu)
    assert.match(h.sent[0].text, /^\*\*What was delivered:\*\* Delivered the demo change/mu)
    assert.match(h.sent[0].text, /^\*\*The result:\*\* the overall review passed\.$/mu)
    assert.match(h.sent[0].text, /^\*\*Do you need to do anything:\*\* nothing to do\.$/mu)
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

test('run.needs-human bypasses the coalescing window and sends immediately', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const human = await h.policy.submit(needsHumanEvent(h.workspace, FEATURE, '01-first', 'needs-human:01-first@blocked#1'))
    assert.equal(human.outcome, 'sent')
    assert.equal(h.sent.length, 1, 'needs-human does not wait for the window')
    assert.match(h.sent[0].text, /^## \[Superagent needs a human\]/mu, 'the immediate message is Feishu Markdown')
    assert.match(h.sent[0].text, /^\*\*Reply options\*\*: reply `1` to act on the suggestion/mu)
    assert.match(h.sent[0].text, /^1\. \*\*Act on the suggestion\*\*/mu)
    assert.match(h.sent[0].text, /^3\. \*\*Hold\*\*/mu)
    assert.match(h.sent[0].text, /^- `01-first` · .* — blocked: /mu, 'one compact ticket line')
    assert.equal((h.sent[0].text.match(/01-first title/gu) ?? []).length, 1, 'the ticket title appears once')
    assert.doesNotMatch(h.sent[0].text, /^Entry: |\.scratch\/|\/Users\//mu, 'no local entry path')
    assert.equal((await h.store.read()).pending.length, 0)
  } finally {
    await h.close()
  }
})

test('run.orchestrator-failed bypasses the coalescing window and sends immediately', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const result = await h.policy.submit(orchestratorFailedEvent(
      h.workspace,
      'orchestrator-failed:model-error:2026-12-22T10:00:00.000Z',
    ))
    assert.equal(result.outcome, 'sent')
    assert.equal(h.sent.length, 1, 'the orchestrator failure does not wait for the window')
    assert.match(h.sent[0].text, /^## The automated work did not complete$/mu, 'a short human alert heading')
    assert.match(h.sent[0].text, /^\*\*What happened:\*\* The assistant hit a model error and could not continue\.$/mu)
    assert.match(h.sent[0].text, /^\*\*What you need to do:\*\* Open "waiting for you"/mu)
    assert.doesNotMatch(h.sent[0].text,
      /\[Superagent|feature：|feature:|Reply options|`model-error`|the orchestrator stopped on a model error/u,
      'the alert names no feature directory, no raw kind token or Worker message and has no four-line card')
    assert.equal((await h.store.read()).pending.length, 0)
  } finally {
    await h.close()
  }
})

test('from the seventh message within an hour the bucket folds overflow into one digest', async () => {
  const h = await harness()
  try {
    const features = Array.from({ length: 7 }, (_, index) => `feature-${index}`)
    for (const feature of features) await h.subscribe(feature)
    for (const feature of features) {
      await h.policy.submit(needsHumanEvent(
        h.workspace,
        feature,
        `${feature}-ticket`,
        `needs-human:${feature}-ticket@blocked#1`,
      ))
    }

    assert.equal(h.sent.length, 6, 'the first six messages spend the bucket')
    const overflow = await h.store.read()
    assert.equal(overflow.pending.length, 1)
    assert.equal(overflow.pending[0].reason, 'rate-limit')
    assert.equal(overflow.pending[0].feature, 'feature-6')

    const digestTick = await h.policy.tick({ now: NOW + 10 * MINUTE })
    assert.equal(digestTick.digests.length, 1, 'the seventh message becomes one digest')
    assert.equal(h.sent.length, 7)
    assert.match(h.sent[6].text, /^## Progress summary$/mu, 'the overflow becomes one human-readable summary')
    assert.doesNotMatch(h.sent[6].text, /folded|more event\(s\)|\[Superagent/u,
      'the digest no longer speaks of folding or internal counts')
    assert.match(h.sent[6].text, /feature-6-ticket/u)
    assert.equal((await h.store.read()).pending.length, 0)

    const afterDigest = await h.store.read()
    assert.equal(afterDigest.bucket[CHAT].tokens, 0, 'the digest also spends a token')

    const refillTick = await h.policy.tick({ now: NOW + 20 * MINUTE })
    assert.equal(refillTick.buckets[CHAT], 1, 'the Host tick refills one token')
    assert.equal(h.sent.length, 7, 'refill alone sends nothing')
  } finally {
    await h.close()
  }
})

test('reaching the pending-buffer cap flushes the window early as one message', async () => {
  const h = await harness({ config: { coalesce: { maxEvents: 2 } } })
  try {
    await h.subscribe()
    await h.policy.submit(deferredHumanEvent(h.workspace, 2))
    assert.equal(h.sent.length, 0)
    const result = await h.policy.submit(deferredHumanEvent(h.workspace, 3))

    assert.equal(result.outcome, 'sent')
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /02-draft/u, 'the early flush is one message covering both waiting events')
    assert.equal((await h.store.read()).pending.length, 0)
  } finally {
    await h.close()
  }
})

test('a Config-overridden window changes when the coalesced message goes out', async () => {
  const h = await harness({ config: { coalesce: { windowMs: 1_000 } } })
  try {
    await h.subscribe()
    await h.policy.submit(deferredHumanEvent(h.workspace, 2))
    assert.equal((await h.store.read()).pending[0].dueAt, new Date(NOW + 1_000).toISOString())

    await h.policy.tick({ now: NOW + 999 })
    assert.equal(h.sent.length, 0)
    await h.policy.tick({ now: NOW + 1_000 })
    assert.equal(h.sent.length, 1)
  } finally {
    await h.close()
  }
})

test('a Config-overridden bucket capacity folds the next message earlier', async () => {
  const h = await harness({ config: { bucket: { capacity: 2 } } })
  try {
    const features = ['one', 'two', 'three']
    for (const feature of features) await h.subscribe(feature)
    for (const feature of features) {
      await h.policy.submit(needsHumanEvent(
        h.workspace,
        feature,
        `${feature}-ticket`,
        `needs-human:${feature}-ticket@blocked#1`,
      ))
    }
    assert.equal(h.sent.length, 2, 'the overridden capacity is two')
    assert.equal((await h.store.read()).pending.length, 1)

    await h.policy.tick({ now: NOW + 10 * MINUTE })
    assert.equal(h.sent.length, 3, 'the third message is one digest, not one more per-event send')
    assert.match(h.sent[2].text, /three-ticket/u)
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
    const offFeature = await h.policy.submit(needsHumanEvent(h.workspace, FEATURE, '02-second', 'needs-human:02-second@blocked#1'))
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
    deferredHumanEvent('/workspace/demo', 2),
    deferredHumanEvent('/workspace/demo', 3),
    deferredHumanEvent('/workspace/demo', 4),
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
 * A hand-built deferred needs-human event.
 *
 * Detection no longer produces one (human-friendly-notifications/01 retired
 * the draft / review-findings triggers), but `deferred` stays part of the
 * event shape and the policy still routes it through the coalescing window and
 * quiet hours, so the policy keeps covering that path with a literal event.
 */
function deferredHumanEvent(workspace: string, cycle: number): NotifyEvent {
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

test('deferred needs-human states use the coalescing window by day and dedupe by state version', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const event = deferredHumanEvent(h.workspace, 3)
    assert.equal(event.kind, 'run.needs-human')
    assert.equal(event.deferred, true)
    assert.match(event.stateVersion, /review@findings@cycle-3/u)
    assert.doesNotMatch(event.stateVersion, /02-draft@draft#0/u,
      'a draft set is context, not part of a review-findings state version')

    const first = await h.policy.submit(event)
    assert.equal(first.outcome, 'buffered', 'a deferred needs-human state waits for the coalescing window')
    assert.equal(h.sent.length, 0, 'it is not sent immediately by day')

    let state = await h.store.read()
    assert.equal(state.pending.length, 1)
    assert.equal(state.pending[0].eventKind, 'run.needs-human')
    assert.equal(state.pending[0].stateVersion, event.stateVersion)
    assert.equal(state.pending[0].dueAt, new Date(NOW + 10 * MINUTE).toISOString())

    const repeat = await h.policy.submit(event)
    assert.equal(repeat.outcome, 'buffered')
    assert.equal(repeat.buffered, 0, 'the same deferred needs-human state does not buffer twice')
    assert.equal((await h.store.read()).pending.length, 1)

    const early = await h.policy.tick({ now: NOW + 9 * MINUTE })
    assert.equal(early.sent.length, 0)
    assert.equal(h.sent.length, 0)
    const due = await h.policy.tick({ now: NOW + 10 * MINUTE })
    assert.equal(due.sent.length, 1)
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /02-draft/u)
    assert.match(h.sent[0].text, /^\*\*Reply options\*\*/mu)
    assert.match(h.sent[0].text, /The overall review findings \(cycle 3\)/u)
    assert.equal((await h.store.read()).pending.length, 0)

    assert.equal((await h.policy.submit(event)).outcome, 'suppressed')
    assert.equal(h.sent.length, 1, 'the sent state version is not re-sent')

    const nextCycle = deferredHumanEvent(h.workspace, 4)
    assert.notEqual(nextCycle.stateVersion, event.stateVersion)
    assert.equal((await h.policy.submit(nextCycle)).outcome, 'buffered', 'a new review cycle notifies again')
    await h.policy.tick({ now: NOW + 20 * MINUTE })
    assert.equal(h.sent.length, 2)
  } finally {
    await h.close()
  }
})

test('deferred needs-human states wait for the morning digest during quiet hours', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const night = Date.parse('2026-12-21T23:30:00+08:00')
    const morning = Date.parse('2026-12-22T08:00:00+08:00')
    h.setNow(night)
    const event = deferredHumanEvent(h.workspace, 3)

    const result = await h.policy.submit(event)
    assert.equal(result.outcome, 'buffered')
    assert.equal(h.sent.length, 0, 'the deferred needs-human state is not pushed immediately at night')

    const waiting = await h.store.read()
    assert.equal(waiting.pending.length, 1)
    assert.equal(waiting.pending[0].reason, 'quiet-hours')
    assert.equal(waiting.pending[0].dueAt, new Date(morning).toISOString())

    const early = await h.policy.tick({ now: morning - MINUTE })
    assert.equal(early.sent.length, 0)
    assert.equal(early.digests.length, 0)
    assert.equal(h.sent.length, 0, 'nothing goes out before digestAt')
    const due = await h.policy.tick({ now: morning })
    assert.equal(due.digests.length, 1)
    assert.equal(due.sent.length, 0)
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /^## Progress summary$/mu, 'the morning digest is a human-readable summary')
    assert.doesNotMatch(h.sent[0].text, /folded|more event\(s\)|\[Superagent/u,
      'the digest no longer speaks of folding or internal counts')
    assert.match(h.sent[0].text, /overall review findings \(cycle 3\)/u)
    assert.match(h.sent[0].text, /02-draft/u)
    assert.equal((await h.store.read()).pending.length, 0)

    assert.equal((await h.policy.submit(event)).outcome, 'suppressed')
    assert.equal(h.sent.length, 1, 'the morning digest state version is not re-sent')
  } finally {
    await h.close()
  }
})

test('a deferred needs-human window that comes due inside quiet hours is deferred to the morning digest', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const evening = Date.parse('2026-12-21T21:55:00+08:00')
    const morning = Date.parse('2026-12-22T08:00:00+08:00')
    h.setNow(evening)
    const event = deferredHumanEvent(h.workspace, 3)
    assert.equal((await h.policy.submit(event)).outcome, 'buffered')
    assert.equal(h.sent.length, 0)

    const insideQuiet = await h.policy.tick({ now: evening + 15 * MINUTE })
    assert.equal(insideQuiet.sent.length, 0, 'an allowed kind name never lets a deferred needs-human event out at night')
    assert.equal(insideQuiet.digests.length, 0)
    assert.equal(h.sent.length, 0)
    const waiting = await h.store.read()
    assert.equal(waiting.pending.length, 1)
    assert.equal(waiting.pending[0].reason, 'quiet-hours')
    assert.equal(waiting.pending[0].dueAt, new Date(morning).toISOString())

    const due = await h.policy.tick({ now: morning })
    assert.equal(due.digests.length, 1)
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /^## Progress summary$/mu, 'the morning digest is a human-readable summary')
    assert.doesNotMatch(h.sent[0].text, /folded|more event\(s\)|\[Superagent/u,
      'the digest no longer speaks of folding or internal counts')
    assert.match(h.sent[0].text, /overall review findings \(cycle 3\)/u)
    assert.match(h.sent[0].text, /02-draft/u)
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

test('the throttled scheduler tick delivers a due coalesced window at most one minute late', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    let clock = NOW
    h.setNow(clock)
    const event = deferredHumanEvent(h.workspace, 2)
    assert.equal((await h.policy.submit(event)).outcome, 'buffered')

    const throttle = createNotificationPolicyTickThrottle(input => h.policy.tick(input), { now: () => clock })
    await throttle()
    assert.equal(h.sent.length, 0, 'the first scheduler tick is immediate but the window is not due yet')

    clock = NOW + 10 * MINUTE - 30_000
    h.setNow(clock)
    await throttle()
    assert.equal(h.sent.length, 0, 'the window is still not due')

    clock = NOW + 10 * MINUTE
    h.setNow(clock)
    assert.equal(await throttle(), undefined, 'the due window waits for the 60-second throttle')
    assert.equal(h.sent.length, 0, 'no message inside the same throttle minute')

    clock = NOW + 10 * MINUTE + 30_000
    h.setNow(clock)
    const flush = await throttle()
    assert.equal(flush?.sent.length, 1)
    assert.equal(h.sent.length, 1, 'the message goes out at the next allowed tick, 30 seconds after dueAt')
    assert.match(h.sent[0].text, /02-draft/u)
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


// --- feishu-human-loop/01: run.lifecycle timing ---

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

test('run.lifecycle start is pure progress: it waits in the coalescing window and leaves on the tick', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const submitted = await h.policy.submit(lifecycleEvent(h.workspace, 'started'))
    assert.equal(submitted.outcome, 'buffered')
    assert.equal(submitted.buffered, 1)
    assert.equal(h.sent.length, 0, 'a start notice does not bypass the coalescing window')
    const pending = (await h.store.read()).pending
    assert.equal(pending.length, 1)
    assert.equal(pending[0].reason, 'coalesce-window')
    assert.equal(pending[0].eventKind, 'run.lifecycle')
    assert.equal(pending[0].dueAt, new Date(NOW + 10 * MINUTE).toISOString())

    const early = await h.policy.tick({ now: NOW + 9 * MINUTE })
    assert.equal(early.sent.length, 0)

    const due = await h.policy.tick({ now: NOW + 10 * MINUTE })
    assert.equal(due.sent.length, 1)
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /^## Work has started on a new request$/mu, 'an event-first heading, never the raw run status')
    assert.match(h.sent[0].text, /^\*\*Now:\*\* The Domain Lead has started this work and will keep it moving\.$/mu)
    assert.match(h.sent[0].text, /^\*\*What you need to do:\*\* Nothing is needed from you right now\.$/mu)
    assert.match(h.sent[0].text, /^\*\*Next:\*\* If your decision is needed, a separate decision card with the context will follow\.$/mu)
    assert.doesNotMatch(h.sent[0].text, /\[Superagent|What happened:|Domain Lead is handling it|\brun started\b/u,
      'pure progress uses the Now / What you need to do / Next short labels instead of the old interrupt wording')
    assert.deepEqual((await h.store.read()).pending, [])
    assert.doesNotMatch(h.sent[0].text, /"tag":|"type": "button"|"behaviors"/u,
      'the milestone is plain Markdown without card buttons')
  } finally {
    await h.close()
  }
})

test('run.lifecycle completed is pure progress: windowed daytime, and the same run version is not repeated', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const event = lifecycleEvent(h.workspace, 'completed')
    const first = await h.policy.submit(event)
    assert.equal(first.outcome, 'buffered')
    assert.equal(h.sent.length, 0)
    assert.equal((await h.store.read()).pending.length, 1)

    const repeated = await h.policy.submit(event)
    assert.equal(repeated.buffered, 0, 'a repeated observation does not add a second pending copy')
    assert.equal((await h.store.read()).pending.length, 1)

    const due = await h.policy.tick({ now: NOW + 10 * MINUTE })
    assert.equal(due.sent.length, 1)
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /^## This round of work is complete$/mu, 'an event-first heading, never the raw run status')
    assert.match(h.sent[0].text, /^\*\*Now:\*\* This work is complete; the Domain Lead is wrapping up and preparing the delivery note\.$/mu)
    assert.match(h.sent[0].text, /^\*\*What you need to do:\*\* Nothing is needed from you right now\.$/mu)
    assert.equal(h.sent[0].text.includes('run completed'), false, 'the raw run status token is not used as copy')

    const after = await h.policy.submit(event)
    assert.equal(after.outcome, 'suppressed')
    assert.equal(h.sent.length, 1, 'the sent state version is deduped')
  } finally {
    await h.close()
  }
})

test('run.lifecycle stopped and needs-decision are interrupts sent immediately with no coalescing window', async () => {
  for (const phase of ['stopped', 'needs-decision'] as const) {
    const h = await harness()
    try {
      await h.subscribe()
      const submitted = await h.policy.submit(lifecycleEvent(h.workspace, phase))
      assert.equal(submitted.outcome, 'sent', phase)
      assert.equal(h.sent.length, 1)
      assert.deepEqual((await h.store.read()).pending, [], `${phase} never enters the pending window`)
      assert.match(h.sent[0].text, /^\*\*What happened:\*\* /mu)
      assert.match(h.sent[0].text, /^\*\*Next:\*\* The Domain Lead is looking into this stop first/mu)
      assert.match(h.sent[0].text, /separate decision card with the context will follow/u)
      assert.doesNotMatch(h.sent[0].text,
        /no-progressable-work|the last ticket needs the Domain Lead|`stopped`|`needs-decision`/u,
        'the raw stop reason, raw detail and state tokens stay out of the post')
      assert.doesNotMatch(h.sent[0].text, /"tag":|"type": "button"|"behaviors"/u)

      const repeated = await h.policy.submit(lifecycleEvent(h.workspace, phase))
      assert.equal(repeated.outcome, 'suppressed')
      assert.equal(h.sent.length, 1, 'one interrupt per run terminal state version')
    } finally {
      await h.close()
    }
  }
})

test('a findings lifecycle interrupt is sent at once as a button-less Card 2.0; a new findings cycle sends again while the same one is deduped', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const first = await h.policy.submit(lifecycleEvent(h.workspace, 'findings', { cycle: 3 }))
    assert.equal(first.outcome, 'sent')
    assert.equal(h.sent.length, 1)
    assert.deepEqual((await h.store.read()).pending, [], 'the findings interrupt never enters a coalescing window')
    assert.match(h.sent[0]!.text, /^## The overall review still has issues to address$/mu)
    assert.match(h.sent[0]!.text, /^\*\*What happened:\*\* The overall review \(cycle 3\) found issues that still need to be addressed/mu)
    assert.match(h.sent[0]!.text, /The Domain Lead is looking into these review issues first/u)
    assert.match(h.sent[0]!.text, /separate decision card with the context will follow/u)
    assert.doesNotMatch(h.sent[0]!.text, /\[Superagent|`review-findings`|`findings`/u,
      'the raw findings token stays out of the human post')
    assert.doesNotMatch(h.sent[0]!.text, /"tag":|"type": "button"|"behaviors"/u,
      'the text fallback stays plain Markdown, never card JSON')

    const card = h.sent[0]!.card as {
      schema?: string
      config?: Record<string, unknown>
      header?: { template?: string; title?: { tag?: string; content?: string } }
      body?: {
        padding?: string
        elements?: Array<{
          tag?: string
          content?: string
          expanded?: boolean
          elements?: Array<{ tag?: string; content?: string }>
        }>
      }
    } | undefined
    assert.notEqual(card, undefined, 'the findings interrupt travels as a button-less display card')
    assert.equal(card?.schema, '2.0', 'the findings display card is Card 2.0')
    assert.deepEqual(card?.config, { update_multi: true, width_mode: 'default' })
    assert.equal(card?.header?.template, 'orange', 'interrupt cards use the reminder colour')
    assert.deepEqual(card?.header?.title, {
      tag: 'plain_text',
      content: 'The overall review still has issues to address',
    }, 'the card header uses the new human-readable findings title')
    const elements = card?.body?.elements ?? []
    const main = elements[0]
    assert.equal(main?.tag, 'markdown')
    assert.equal(main?.content, [
      '**What happened:** The overall review (cycle 3) found issues that still need to be addressed, so this work cannot be delivered yet.',
      '**Next:** The Domain Lead is looking into these review issues first (editing or adding tickets, or arranging the rework); if your decision is needed, a separate decision card with the context will follow.',
      '**Do you need to do anything:** Nothing is needed from you right now; if your decision is needed, a separate decision card with the context will follow.',
    ].join('\n'), 'the card body is the new human-readable What happened / Next / Do you need to do anything structure')
    assert.doesNotMatch(main?.content ?? '', /overall review findings|recorded findings|`review-findings`|`findings`/u,
      'the old wording and raw findings token never reach the card body')
    const panel = elements[1]
    assert.equal(panel?.tag, 'collapsible_panel', 'raw facts live only in the technical-details panel')
    assert.equal(panel?.expanded, false, 'the technical details stay collapsed by default')
    assert.match(JSON.stringify(panel), /Requirement identifier: `demo`/u)
    const serialized = JSON.stringify(card)
    for (const forbidden of ['"tag":"button"', '"type":"button"', '"tag":"action"', '"behaviors"', 'actionId', '"value"']) {
      assert.equal(serialized.includes(forbidden), false,
        `the findings display card carries no button, action or action value: ${forbidden}`)
    }

    const repeated = await h.policy.submit(lifecycleEvent(h.workspace, 'findings', { cycle: 3 }))
    assert.equal(repeated.outcome, 'suppressed', 'the same findings cycle is never sent twice')
    assert.equal(h.sent.length, 1)

    const next = await h.policy.submit(lifecycleEvent(h.workspace, 'findings', { cycle: 4 }))
    assert.equal(next.outcome, 'sent', 'a new findings cycle is a new interrupt')
    assert.equal(h.sent.length, 2)
    assert.match(h.sent[1]!.text, /cycle 4/u)
    assert.deepEqual((await h.store.read()).pending, [])
  } finally {
    await h.close()
  }
})

test('a start notice and an interrupt of the same run coexist without overwriting each other', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    await h.policy.submit(lifecycleEvent(h.workspace, 'started'))
    const stopped = await h.policy.submit(lifecycleEvent(h.workspace, 'stopped'))
    assert.equal(stopped.outcome, 'sent', 'the interrupt leaves at once while the start is still pending')
    assert.equal(h.sent.length, 1)
    assert.equal((await h.store.read()).pending.length, 1, 'the buffered start is not clobbered by the interrupt')

    const due = await h.policy.tick({ now: NOW + 10 * MINUTE })
    assert.equal(due.sent.length, 1)
    assert.equal(h.sent.length, 2, 'both the start and the stop notices are delivered exactly once')
    const kinds = (await h.store.read()).lastSent
    assert.equal(Object.keys(kinds).filter(key => key.includes('run.lifecycle')).length, 2)
  } finally {
    await h.close()
  }
})

test('quiet hours buffer lifecycle interrupts by default; an explicit lifecycle allow lets only interrupts through at night', async () => {
  const night = Date.parse('2026-12-21T23:30:00+08:00')
  const defaultHarness = await harness()
  try {
    await defaultHarness.subscribe()
    defaultHarness.setNow(night)
    const blocked = await defaultHarness.policy.submit(lifecycleEvent(defaultHarness.workspace, 'stopped'))
    assert.equal(blocked.outcome, 'buffered')
    assert.equal(defaultHarness.sent.length, 0)
    const pending = (await defaultHarness.store.read()).pending
    assert.equal(pending.length, 1)
    assert.equal(pending[0].reason, 'quiet-hours')
  } finally {
    await defaultHarness.close()
  }

  const allowed = await harness({ config: { quietHours: { allow: ['lifecycle'] } } })
  try {
    await allowed.subscribe()
    allowed.setNow(night)
    const interrupt = await allowed.policy.submit(lifecycleEvent(allowed.workspace, 'needs-decision'))
    assert.equal(interrupt.outcome, 'sent', 'an explicitly allowed lifecycle interrupt bypasses quiet hours')
    assert.equal(allowed.sent.length, 1)

    allowed.setNow(night + MINUTE)
    const progress = await allowed.policy.submit(lifecycleEvent(allowed.workspace, 'started', { grantId: 'grant-run-2' }))
    assert.equal(progress.outcome, 'buffered', 'pure progress still respects quiet hours even when lifecycle is allowed')
    assert.equal(allowed.sent.length, 1, 'no progress notice leaks out at night')
    const progressPending = (await allowed.store.read()).pending.filter(entry => entry.reason === 'quiet-hours')
    assert.equal(progressPending.length, 1)
    assert.equal(progressPending[0].stateVersion, 'run-lifecycle:grant:grant-run-2:started')
  } finally {
    await allowed.close()
  }
})

// --- feishu-human-loop/05: retracting buffered findings snapshots ---

test('retractDeferred drops stale findings snapshots from the quiet-hours buffer and keeps the current cycle and other pending kinds', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const night = Date.parse('2026-12-21T23:30:00+08:00')
    const morning = Date.parse('2026-12-22T08:00:00+08:00')
    h.setNow(night)

    const stale = await h.policy.submit(lifecycleEvent(h.workspace, 'findings', { cycle: 3 }))
    assert.equal(stale.outcome, 'buffered', 'quiet hours buffer the findings interrupt')
    const current = await h.policy.submit(lifecycleEvent(h.workspace, 'findings', { cycle: 4 }))
    assert.equal(current.outcome, 'buffered')
    const progress = await h.policy.submit(lifecycleEvent(h.workspace, 'started', { grantId: 'grant-progress-1' }))
    assert.equal(progress.outcome, 'buffered')
    const waiting = await h.store.read()
    assert.equal(waiting.pending.length, 3)
    assert.ok(waiting.pending.every(entry => entry.reason === 'quiet-hours'))
    assert.equal(h.sent.length, 0)

    const removed = await h.policy.retractDeferred({
      workspace: h.workspace,
      feature: FEATURE,
      keep: [],
      keepFindings: ['run-lifecycle:review:findings:cycle-4'],
    })
    assert.equal(removed, 1, 'only the stale findings cycle is retracted')
    const remaining = await h.store.read()
    assert.deepEqual(
      remaining.pending.map(entry => entry.stateVersion).sort(),
      ['run-lifecycle:grant:grant-progress-1:started', 'run-lifecycle:review:findings:cycle-4'],
      'the still-current findings cycle and the pure-progress snapshot stay buffered',
    )

    const early = await h.policy.tick({ now: morning - MINUTE })
    assert.equal(early.sent.length + early.digests.length, 0)
    const due = await h.policy.tick({ now: morning })
    assert.equal(due.digests.length, 1, 'the current findings cycle and the progress notice share the morning digest')
    assert.equal(due.sent.length, 0)
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0]!.text, /^## Progress summary$/mu)
    assert.match(h.sent[0]!.text, /The overall review \(cycle 4\) found issues that still need to be addressed/u)
    assert.doesNotMatch(h.sent[0]!.text, /cycle 3/u, 'the retracted findings snapshot never leaves')
    assert.match(h.sent[0]!.text, /Work has started on a new request/u, 'the other pending kind keeps its existing behaviour')
    assert.doesNotMatch(h.sent[0]!.text, /folded|more event\(s\)|\[Superagent/u)
    assert.deepEqual((await h.store.read()).pending, [])

    // Replaying the same cycle after the digest is suppressed and a later tick
    // does not send the current findings snapshot a second time.
    assert.equal((await h.policy.submit(lifecycleEvent(h.workspace, 'findings', { cycle: 4 }))).outcome, 'suppressed')
    const later = await h.policy.tick({ now: morning + 60 * MINUTE })
    assert.equal(later.sent.length + later.digests.length, 0)
    assert.equal(h.sent.length, 1)

    // A new findings cycle still sends once.
    h.setNow(Date.parse('2026-12-22T12:00:00+08:00'))
    const next = await h.policy.submit(lifecycleEvent(h.workspace, 'findings', { cycle: 5 }))
    assert.equal(next.outcome, 'sent')
    assert.equal(h.sent.length, 2)
    assert.match(h.sent[1]!.text, /The overall review \(cycle 5\) found issues that still need to be addressed/u)
  } finally {
    await h.close()
  }
})

test('retractDeferred drops stale findings snapshots from the rate-limit buffer and keeps the current cycle and other pending kinds', async () => {
  const h = await harness({ config: { bucket: { capacity: 1 } } })
  try {
    await h.subscribe()
    // Spend the single token so the findings interrupts overflow into pending.
    const spent = await h.policy.submit(lifecycleEvent(h.workspace, 'stopped', { grantId: 'grant-bucket-0' }))
    assert.equal(spent.outcome, 'sent')
    assert.equal(h.sent.length, 1)
    assert.equal((await h.store.read()).bucket[CHAT]!.tokens, 0)

    const stale = await h.policy.submit(lifecycleEvent(h.workspace, 'findings', { cycle: 3 }))
    assert.equal(stale.outcome, 'folded')
    const current = await h.policy.submit(lifecycleEvent(h.workspace, 'findings', { cycle: 4 }))
    assert.equal(current.outcome, 'folded')
    const progress = await h.policy.submit(lifecycleEvent(h.workspace, 'started', { grantId: 'grant-bucket-1' }))
    assert.equal(progress.outcome, 'buffered')
    const waiting = await h.store.read()
    assert.deepEqual(
      waiting.pending.map(entry => [entry.stateVersion, entry.reason]).sort(),
      [
        ['run-lifecycle:grant:grant-bucket-1:started', 'coalesce-window'],
        ['run-lifecycle:review:findings:cycle-3', 'rate-limit'],
        ['run-lifecycle:review:findings:cycle-4', 'rate-limit'],
      ],
    )
    assert.equal(h.sent.length, 1)

    const removed = await h.policy.retractDeferred({
      workspace: h.workspace,
      feature: FEATURE,
      keep: [],
      keepFindings: ['run-lifecycle:review:findings:cycle-4'],
    })
    assert.equal(removed, 1, 'only the stale rate-limit findings snapshot is retracted')
    const remaining = await h.store.read()
    assert.deepEqual(
      remaining.pending.map(entry => entry.stateVersion).sort(),
      ['run-lifecycle:grant:grant-bucket-1:started', 'run-lifecycle:review:findings:cycle-4'],
    )

    // At the next window one token is refilled: the current findings cycle
    // leaves once in the digest; the later tick only sends the progress notice.
    const due = await h.policy.tick({ now: NOW + 10 * MINUTE })
    assert.equal(due.digests.length, 1)
    assert.equal(due.sent.length, 0)
    assert.equal(h.sent.length, 2)
    assert.match(h.sent[1]!.text, /^## Progress summary$/mu)
    assert.match(h.sent[1]!.text, /The overall review \(cycle 4\) found issues that still need to be addressed/u)
    assert.doesNotMatch(h.sent[1]!.text, /cycle 3/u, 'the retracted findings snapshot never leaves')

    const later = await h.policy.tick({ now: NOW + 20 * MINUTE })
    assert.equal(later.digests.length, 1, 'the deferred progress notice leaves on its next refilled window')
    assert.equal(later.sent.length, 0)
    assert.equal(h.sent.length, 3)
    assert.match(h.sent[2]!.text, /Work has started on a new request/u)
    for (const message of h.sent.slice(2)) {
      assert.doesNotMatch(message.text, /overall review \(cycle \d+\) found issues/u,
        'the current findings cycle is not repeated by later ticks')
    }
    assert.equal((await h.policy.submit(lifecycleEvent(h.workspace, 'findings', { cycle: 4 }))).outcome, 'suppressed')
    assert.equal(h.sent.length, 3, 'replaying the same cycle after the digest stays silent')
  } finally {
    await h.close()
  }
})

test('retractDeferred keeps the existing deferred run.needs-human retraction alongside findings snapshots', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    h.setNow(Date.parse('2026-12-21T23:30:00+08:00'))
    const deferred = deferredHumanEvent(h.workspace, 2)
    const findings = lifecycleEvent(h.workspace, 'findings', { cycle: 3 })
    assert.equal((await h.policy.submit(deferred)).outcome, 'buffered')
    assert.equal((await h.policy.submit(findings)).outcome, 'buffered')

    assert.equal(await h.policy.retractDeferred({
      workspace: h.workspace,
      feature: FEATURE,
      keep: [deferred.stateVersion],
      keepFindings: [findings.stateVersion],
    }), 0, 'both current snapshots are kept')

    assert.equal(await h.policy.retractDeferred({
      workspace: h.workspace,
      feature: FEATURE,
      keep: ['needs-human:changed@v2'],
      keepFindings: [findings.stateVersion],
    }), 1, 'a stale deferred needs-human snapshot is still retracted while current findings stay')
    assert.deepEqual((await h.store.read()).pending.map(entry => entry.stateVersion), [findings.stateVersion])

    // A stale findings snapshot is retracted while the current deferred
    // needs-human snapshot stays; omitting keepFindings keeps no findings.
    assert.equal((await h.policy.submit(deferredHumanEvent(h.workspace, 2))).outcome, 'buffered')
    assert.equal(await h.policy.retractDeferred({
      workspace: h.workspace,
      feature: FEATURE,
      keep: [deferred.stateVersion],
    }), 1)
    const after = await h.store.read()
    assert.deepEqual(after.pending.map(entry => [entry.eventKind, entry.stateVersion]), [
      ['run.needs-human', deferred.stateVersion],
    ], 'existing deferred needs-human handling is unchanged')
  } finally {
    await h.close()
  }
})
