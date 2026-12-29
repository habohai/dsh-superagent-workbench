import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DEFAULT_NOTIFY_CONFIG } from '../src/config.js'
import type { NotifyConfigInput } from '../src/notification-policy.js'
import { createMemoryConversationDirectory } from '../src/conversation-directory.js'
import type { MemoryConversationDirectory } from '../src/conversation-directory.js'
import { detectNotificationEvents } from '../src/notification-events.js'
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

function completedEvent(
  workspace: string,
  feature: string,
  version: string,
  tickets: readonly string[],
): NotifyEvent {
  return {
    kind: 'run.completed',
    workspace,
    feature,
    stateVersion: version,
    tickets: tickets.map(id => ({
      id,
      title: `${id} title`,
      execution: 'done',
      file: `.scratch/${feature}/issues/${id}.md`,
    })),
    review: { verdict: 'pass', cycle: Number(version.split('-').at(-1) ?? 2) },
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

function failedEvent(workspace: string, ticket: string): NotifyEvent {
  return {
    kind: 'run.failed',
    workspace,
    feature: FEATURE,
    stateVersion: `failed:${ticket}:2`,
    tickets: [{
      id: ticket,
      title: `${ticket} title`,
      execution: 'blocked',
      file: `.scratch/${FEATURE}/issues/${ticket}.md`,
    }],
    verificationFailures: 2,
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
  assert.deepEqual(normalizeNotifyConfig().quietHours.allow, ['needs-human'])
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

test('two completed events for one feature inside ten minutes send exactly one message', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    await h.policy.submit(completedEvent(h.workspace, FEATURE, 'completed:review-2', ['01-first']))
    h.setNow(NOW + MINUTE)
    await h.policy.submit(completedEvent(h.workspace, FEATURE, 'completed:review-3', ['02-second']))

    assert.equal(h.sent.length, 0, 'nothing is sent before the window expires')
    const waiting = await h.store.read()
    assert.equal(waiting.pending.length, 2)
    assert.equal(waiting.pending[0].dueAt, new Date(NOW + 10 * MINUTE).toISOString())
    assert.equal(waiting.pending[1].dueAt, new Date(NOW + 10 * MINUTE).toISOString(), 'the window is anchored at the first event')

    const early = await h.policy.tick({ now: NOW + 9 * MINUTE })
    assert.deepEqual(early.sent, [])
    assert.equal(h.sent.length, 0)

    const due = await h.policy.tick({ now: NOW + 10 * MINUTE })
    assert.equal(due.sent.length, 1, 'one coalesced message, not one per event')
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /01-first/u)
    assert.match(h.sent[0].text, /02-second/u)
    assert.match(h.sent[0].text, /2 event/u)
    assert.equal((await h.store.read()).pending.length, 0)
  } finally {
    await h.close()
  }
})

test('run.needs-human and run.failed bypass the coalescing window and send immediately', async () => {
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

    const failed = await h.policy.submit(failedEvent(h.workspace, '01-first'))
    assert.equal(failed.outcome, 'sent')
    assert.equal(h.sent.length, 2, 'run.failed does not wait for the window')
    assert.match(h.sent[1].text, /verification failed twice/u)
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
    assert.match(h.sent[0].text, /orchestrator failed \(`model-error`\)/u)
    assert.match(h.sent[0].text, /model error/u)
    assert.match(h.sent[0].text, /re-authorize or retry the run/u)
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
    assert.match(h.sent[6].text, /folded into this single digest/u)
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
    await h.policy.submit(completedEvent(h.workspace, FEATURE, 'completed:review-2', ['01-first']))
    assert.equal(h.sent.length, 0)
    const result = await h.policy.submit(completedEvent(h.workspace, FEATURE, 'completed:review-3', ['02-second']))

    assert.equal(result.outcome, 'sent')
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /01-first/u)
    assert.match(h.sent[0].text, /02-second/u)
    assert.equal((await h.store.read()).pending.length, 0)
  } finally {
    await h.close()
  }
})

test('a Config-overridden window changes when the coalesced message goes out', async () => {
  const h = await harness({ config: { coalesce: { windowMs: 1_000 } } })
  try {
    await h.subscribe()
    await h.policy.submit(completedEvent(h.workspace, FEATURE, 'completed:review-2', ['01-first']))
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
    assert.equal(enabled.outcome, 'buffered', 'workspace switch on and the default-on feature switch allow delivery')
    assert.equal(enabled.buffered, 1)

    await h.store.run(state => setFeatureSwitch(state, { workspace: h.workspace, feature: FEATURE, enabled: false }))
    const offFeature = await h.policy.submit(needsHumanEvent(h.workspace, FEATURE, '02-second', 'needs-human:02-second@blocked#1'))
    assert.equal(offFeature.outcome, 'suppressed', 'a feature switch off suppresses even with the workspace switch on')
    assert.equal((await h.store.read()).pending.length, 1, 'no new pending entry for the switched-off feature')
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

test('the same state version is buffered and sent only once', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const event = completedEvent(h.workspace, FEATURE, 'completed:review-2', ['01-first'])
    assert.equal((await h.policy.submit(event)).buffered, 1)
    const duplicate = await h.policy.submit(event)
    assert.equal(duplicate.buffered, 0)
    assert.equal((await h.store.read()).pending.length, 1)

    await h.policy.tick({ now: NOW + 10 * MINUTE })
    assert.equal(h.sent.length, 1)
    const again = await h.policy.submit(event)
    assert.equal(again.outcome, 'suppressed')
    assert.equal(h.sent.length, 1)
  } finally {
    await h.close()
  }
})

test('the coalesced template names every event and the digest caps each feature at two lines', () => {
  const events = [
    completedEvent('/workspace/demo', FEATURE, 'completed:review-2', ['01-first']),
    completedEvent('/workspace/demo', FEATURE, 'completed:review-3', ['02-second', '03-third']),
    completedEvent('/workspace/demo', FEATURE, 'completed:review-4', ['04-fourth']),
  ]
  const coalesced = renderCoalescedNotification(events, 'en')
  assert.match(coalesced, /has 3 event\(s\)/u)
  assert.match(coalesced, /01-first/u)
  assert.match(coalesced, /02-second/u)
  assert.match(coalesced, /04-fourth/u)

  const digest = renderDigestNotification(events, 'en')
  assert.match(digest, /3 more event\(s\) were folded into this single digest/u)
  assert.match(digest, /1 more event\(s\) of this feature were folded/u)
  assert.equal((digest.match(/^- \[\*\*delivery complete\*\*\] /gmu) ?? []).length, 2, 'a feature shows at most two event lines')
})

function deferredHumanEvent(workspace: string, cycle: number): NotifyEvent {
  const events = detectNotificationEvents({
    workspace,
    feature: FEATURE,
    tickets: [
      { id: '01-first', title: 'First ticket', execution: 'done', lastExecution: 4 },
      { id: '02-draft', title: 'Draft follow-up', execution: 'draft' },
    ],
    review: { verdict: 'findings', cycle, reviewedTaskIds: ['01-first'] },
    run: { status: 'needs-decision', stopReason: 'review-findings' },
  })
  assert.equal(events.length, 1)
  return events[0]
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

test('changing the draft set does not re-send a blocked reminder; a new blocked state still sends', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const blocked = {
      id: '01-first',
      title: 'First ticket',
      execution: 'blocked',
      blockedCause: 'integration-conflict',
      lastExecution: 4,
      lastExecutionStatus: 'blocked',
      lastExecutionSummary: 'the merge of task/01 conflicted in src/a.ts',
      file: `.scratch/${FEATURE}/issues/01-first.md`,
    }
    const withDrafts = detectNotificationEvents({
      workspace: h.workspace,
      feature: FEATURE,
      tickets: [
        blocked,
        { id: '02-draft', title: 'Draft follow-up', execution: 'draft' },
        { id: '03-draft', title: 'Second follow-up', execution: 'draft' },
      ],
    })
    assert.equal(withDrafts.length, 1)
    assert.match(withDrafts[0].stateVersion, /01-first@blocked#4/u)
    assert.doesNotMatch(withDrafts[0].stateVersion, /draft/u)

    const first = await h.policy.submit(withDrafts[0])
    assert.equal(first.outcome, 'sent')
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /merge conflict \(integration-conflict\)/u)
    assert.match(h.sent[0].text, /the merge of task\/01 conflicted in src\/a\.ts/u)
    assert.match(h.sent[0].text, /requeue_integration/u)
    assert.match(h.sent[0].text, /^\*\*Reply options\*\*: reply `1` to act on the suggestion/mu)
    assert.match(h.sent[0].text, /^1\. \*\*Act on the suggestion\*\*/mu)
    assert.doesNotMatch(h.sent[0].text, /^Entry: |\.scratch\/|\/Users\//mu, 'no local entry path')
    assert.equal((h.sent[0].text.match(/^1\. \*\*Act on the suggestion\*\*: .*01-first/u) ?? []).length, 0,
      'the reply options do not repeat the ticket title')

    const finalised = detectNotificationEvents({
      workspace: h.workspace,
      feature: FEATURE,
      tickets: [blocked],
    })
    assert.equal(finalised[0].stateVersion, withDrafts[0].stateVersion,
      'finalising the drafts replays the same blocked state version')
    assert.equal((await h.policy.submit(finalised[0])).outcome, 'suppressed')
    assert.equal(h.sent.length, 1, 'the unchanged blocked reminder is not sent a second time')

    const changedDraftSet = detectNotificationEvents({
      workspace: h.workspace,
      feature: FEATURE,
      tickets: [blocked, { id: '04-draft', title: 'Another draft', execution: 'draft' }],
    })
    assert.equal(changedDraftSet[0].stateVersion, withDrafts[0].stateVersion)
    assert.equal((await h.policy.submit(changedDraftSet[0])).outcome, 'suppressed')
    assert.equal(h.sent.length, 1)

    const newBlockedState = detectNotificationEvents({
      workspace: h.workspace,
      feature: FEATURE,
      tickets: [{ ...blocked, lastExecution: 5, lastExecutionSummary: 'the conflict is still unresolved' }],
    })
    assert.notEqual(newBlockedState[0].stateVersion, withDrafts[0].stateVersion)
    assert.equal((await h.policy.submit(newBlockedState[0])).outcome, 'sent')
    assert.equal(h.sent.length, 2, 'a different blocked state notifies again')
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
    assert.match(h.sent[0].text, /folded into this single digest/u)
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
    assert.match(h.sent[0].text, /folded into this single digest/u)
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
    const event = completedEvent(h.workspace, FEATURE, 'completed:review-2', ['01-first'])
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
    assert.match(h.sent[0].text, /overall review cycle 2 passed/u)
    assert.doesNotMatch(h.sent[0].text, /^Entry: |\.scratch\//mu, 'the completed template carries no local entry path')
    assert.equal((await h.store.read()).pending.length, 0)
  } finally {
    await h.close()
  }
})
