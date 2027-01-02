import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { DEFAULT_NOTIFY_CONFIG } from '../src/config.js'
import { parseWorkspaceCommandInput, registerWorkspaceCommand } from '../src/command.js'
import { createMemoryConversationDirectory } from '../src/conversation-directory.js'
import type { MemoryConversationDirectory } from '../src/conversation-directory.js'
import type { NotifyEvent } from '../src/notification-events.js'
import {
  applyQuietHoursSettings,
  assessQuietHours,
  DEFAULT_NOTIFY_QUIET_HOURS_SETTINGS,
  isQuietHoursMinute,
  nextDigestAtMs,
  normalizeClockTime,
  normalizeQuietHoursAllow,
  normalizeQuietHoursConfig,
  parseClockTime,
  quietHoursAllowsKind,
  QuietHoursSettingsError,
  resolveQuietHours,
  validateQuietHoursSettings,
} from '../src/notification-quiet-hours.js'
import {
  createNotificationPolicy,
  normalizeNotifyConfig,
  NOTIFY_POLICY_SERVICE_NAME,
} from '../src/notification-policy.js'
import type { NotificationPolicy, NotifyConfigInput } from '../src/notification-policy.js'
import { createNotificationSender } from '../src/notification-send.js'
import { createNotifyOperations } from '../src/notify-operations.js'
import {
  dedupeKey,
  NotificationQuietHoursStore,
  notificationQuietHoursPath,
  NotificationStore,
  setWorkspaceSwitch,
  subscribe,
} from '../src/notification-store.js'
import type { NotifyTransport, NotifyTransportMessage } from '../src/notification-transport.js'
import { portfolioControllerStatePath } from '../src/portfolio-controller.js'
import type { WorkspaceOperations } from '../src/workspace-operations.js'

const FEATURE = 'demo'

/** Local times around the default 22:00–08:00 Asia/Shanghai quiet window. */
const AT_2000 = Date.parse('2026-12-21T20:00:00+08:00')
const AT_2155 = Date.parse('2026-12-21T21:55:00+08:00')
const AT_2159 = Date.parse('2026-12-21T21:59:00+08:00')
const AT_2200 = Date.parse('2026-12-21T22:00:00+08:00')
const AT_2230 = Date.parse('2026-12-21T22:30:00+08:00')
const AT_2300 = Date.parse('2026-12-21T23:00:00+08:00')
const AT_2330 = Date.parse('2026-12-21T23:30:00+08:00')
const AT_0200 = Date.parse('2026-12-22T02:00:00+08:00')
const AT_0500 = Date.parse('2026-12-22T05:00:00+08:00')
const AT_0759 = Date.parse('2026-12-22T07:59:00+08:00')
const AT_0800 = Date.parse('2026-12-22T08:00:00+08:00')
const AT_0801 = Date.parse('2026-12-22T08:01:00+08:00')
const AT_0900 = Date.parse('2026-12-22T09:00:00+08:00')

interface ChatSpec {
  chatId: string
  threadId: string
  sessionId: string
}

const CHAT: ChatSpec = {
  chatId: 'oc_quiet_default',
  threadId: 'om_quiet_default',
  sessionId: 'quiet-default',
}

const OTHER: ChatSpec = {
  chatId: 'oc_quiet_other',
  threadId: 'om_quiet_other',
  sessionId: 'quiet-other',
}

interface Harness {
  root: string
  workspace: string
  store: NotificationStore
  directory: MemoryConversationDirectory
  policy: NotificationPolicy
  quietHoursStore: NotificationQuietHoursStore
  sent: NotifyTransportMessage[]
  warnings: string[]
  clock: number
  setNow: (milliseconds: number) => void
  subscribe: (chat: ChatSpec, feature?: string) => Promise<void>
  pending: () => Promise<Awaited<ReturnType<NotificationStore['read']>>['pending']>
  close: () => Promise<void>
}

async function harness(options: {
  config?: NotifyConfigInput
  clock?: number
  cards?: { isReady: () => boolean }
} = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'notification-quiet-hours-'))
  const workspace = join(root, 'workspace')
  const directory = createMemoryConversationDirectory([
    { conversation: { chatId: CHAT.chatId, threadId: CHAT.threadId }, sessionId: CHAT.sessionId },
    { conversation: { chatId: OTHER.chatId, threadId: OTHER.threadId }, sessionId: OTHER.sessionId },
  ])
  const store = new NotificationStore(join(root, 'notifications.json'))
  const state = { clock: options.clock ?? AT_2330 }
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
    now: () => state.clock,
  })
  const sender = createNotificationSender({
    store,
    operations,
    transport,
    language: 'en',
    ...(options.cards === undefined ? {} : { cards: options.cards }),
    warn: message => warnings.push(message),
  })
  const quietHoursStore = new NotificationQuietHoursStore(join(root, 'notification-quiet-hours.json'))
  const policy = createNotificationPolicy({
    store,
    operations,
    sender,
    config: options.config,
    quietHoursStore,
    now: () => state.clock,
    warn: message => warnings.push(message),
  })
  return {
    root,
    workspace,
    store,
    directory,
    policy,
    quietHoursStore,
    sent,
    warnings,
    get clock() {
      return state.clock
    },
    setNow: (milliseconds) => {
      state.clock = milliseconds
    },
    subscribe: async (chat, feature = FEATURE) => {
      await store.run((current) => {
        setWorkspaceSwitch(current, { workspace, enabled: true })
        subscribe(current, {
          chatId: chat.chatId,
          threadId: chat.threadId,
          workspace,
          feature,
          by: 'human',
          at: new Date(state.clock).toISOString(),
        })
      })
    },
    pending: async () => (await store.read()).pending,
    close: async () => {
      await rm(root, { recursive: true, force: true })
    },
  }
}

function ticket(feature: string, id: string, execution = 'done'): NotifyEvent['tickets'][number] {
  return {
    id,
    title: `${id} title`,
    execution,
    file: `.scratch/${feature}/issues/${id}.md`,
  }
}

/**
 * One delivery-complete event carrying the Domain Lead's written title + summary.
 *
 * A single delivery message is exactly two plain-text lines,
 * `Delivered: <title>` and the written summary verbatim
 * (notification-experience/03), so the event carries no ticket fact. Several
 * deliveries held by the same quiet-hours batch merge into one plain-text
 * summary, where every item keeps that two-line form
 * (notification-experience/04).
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

/**
 * A deferred written decision request.
 *
 * No observation sets the reserved `deferred` flag any more, but the policy
 * still routes it through the coalescing window and quiet hours. Using a real
 * written decision keeps that path covered without a retired ticket snapshot.
 */
function deferredHumanEvent(workspace: string, version: string): NotifyEvent {
  const id = `hd-${version}`
  return {
    kind: 'run.needs-human',
    workspace,
    feature: FEATURE,
    stateVersion: version,
    itemKey: `decision:${id}`,
    tickets: [],
    deferred: true,
    humanDecision: {
      id,
      version: 1,
      source: 'needs-decision',
      sourceKind: 'needs-decision',
      task: `${FEATURE}/03-decide`,
      title: `Deferred decision ${version}`,
      decide: 'Should this written decision wait for a later window?',
      whyNow: 'The Domain Lead wrote this request for the person to decide.',
      recommendation: 'Keep the current scope until the person replies.',
      howToReply: 'Reply 1 to agree / 2 to decline / 3 to hold.',
    },
  }
}

/** One written human decision request, the active immediate needs-human source. */
function writtenDecisionEvent(
  workspace: string,
  feature: string,
  id: string,
  version = 'needs-human:written@v1',
): NotifyEvent {
  return {
    kind: 'run.needs-human',
    workspace,
    feature,
    stateVersion: version,
    itemKey: `decision:${id}`,
    tickets: [],
    humanDecision: {
      id,
      version: 1,
      source: 'needs-decision',
      sourceKind: 'needs-decision',
      task: `${feature}/03-decide`,
      title: `${id} decision`,
      decide: `What should happen about ${id}?`,
      whyNow: 'The Domain Lead stopped and wrote this request for the person.',
      recommendation: 'Approve the suggested option and continue.',
      howToReply: 'Reply 1 to agree / 2 to decline / 3 to hold.',
      options: [
        { id: 'approve', label: 'Approve the suggested option', role: 'act' },
        { id: 'decline', label: 'Keep the current state', role: 'decline' },
        { id: 'later', label: 'Decide later', role: 'hold' },
      ],
      recommendedOptionId: 'approve',
    },
  }
}

/** A retired orchestrator-failure event, kept to check it is never sent. */
function orchestratorFailedEvent(workspace: string, feature: string, version: string): NotifyEvent {
  return {
    kind: 'run.orchestrator-failed',
    workspace,
    feature,
    stateVersion: version,
    tickets: [],
    orchestratorFailure: {
      kind: 'model-error',
      message: 'the orchestrator stopped on a model error',
      at: new Date(AT_2300).toISOString(),
    },
  }
}

/** Count the top-level event items of a human-readable summary. */
function bulletLines(text: string): number {
  return text.split('\n').filter(line => line.startsWith('- **')).length
}

/** Count the top-level event items listed under one requirement's `###` headings. */
function featureBulletLines(text: string, feature: string): number {
  let count = 0
  let inside = false
  for (const line of text.split('\n')) {
    if (line.startsWith('### ') || line.startsWith('**')) {
      inside = line.startsWith('### ') && line.includes(`requirement \`${feature}\``)
      continue
    }
    if (inside && line.startsWith('- **')) count += 1
  }
  return count
}

test('quiet windows cross midnight and treat start as inclusive and end as exclusive', () => {
  assert.equal(isQuietHoursMinute(22 * 60, '22:00', '08:00'), true, '22:00 is the inclusive start')
  assert.equal(isQuietHoursMinute(21 * 60 + 59, '22:00', '08:00'), false, '21:59 is still daytime')
  assert.equal(isQuietHoursMinute(23 * 60 + 30, '22:00', '08:00'), true, '23:30 spans midnight')
  assert.equal(isQuietHoursMinute(2 * 60, '22:00', '08:00'), true, '02:00 is after midnight')
  assert.equal(isQuietHoursMinute(5 * 60, '22:00', '08:00'), true, '05:00 is before the end')
  assert.equal(isQuietHoursMinute(7 * 60 + 59, '22:00', '08:00'), true, '07:59 is still quiet')
  assert.equal(isQuietHoursMinute(8 * 60, '22:00', '08:00'), false, '08:00 is the exclusive end')
  assert.equal(isQuietHoursMinute(9 * 60, '22:00', '08:00'), false, '09:00 is daytime')
  assert.equal(isQuietHoursMinute(9 * 60, '09:00', '17:00'), true, 'same-day windows work too')
  assert.equal(isQuietHoursMinute(17 * 60, '09:00', '17:00'), false)
  assert.equal(isQuietHoursMinute(10 * 60, '10:00', '10:00'), false, 'an empty window is never quiet')
})

test('clock parsing and normalization accept HH:MM and reject invalid values', () => {
  assert.equal(parseClockTime('22:00'), 1_320)
  assert.equal(parseClockTime('8:05'), 485)
  assert.equal(parseClockTime('24:00'), undefined)
  assert.equal(parseClockTime('22:60'), undefined)
  assert.equal(parseClockTime('22:0'), undefined)
  assert.equal(normalizeClockTime('7:05', '08:00'), '07:05')
  assert.equal(normalizeClockTime('bad', '08:00'), '08:00')
  assert.equal(normalizeClockTime(undefined, '22:00'), '22:00')
})

test('the default config judges 22:00-08:00 in Asia/Shanghai and targets 08:00 for the digest', () => {
  const config = normalizeQuietHoursConfig()
  assert.deepEqual(config, DEFAULT_NOTIFY_CONFIG.quietHours)
  assert.equal(config.timeZone, 'Asia/Shanghai')
  assert.equal(config.digestAt, '08:00')

  assert.equal(assessQuietHours(config, AT_2159).quiet, false)
  assert.equal(assessQuietHours(config, AT_2200).quiet, true)
  assert.equal(assessQuietHours(config, AT_2330).quiet, true)
  assert.equal(assessQuietHours(config, AT_0200).quiet, true)
  assert.equal(assessQuietHours(config, AT_0500).quiet, true)
  assert.equal(assessQuietHours(config, AT_0759).quiet, true)
  assert.equal(assessQuietHours(config, AT_0800).quiet, false)
  assert.equal(assessQuietHours(config, AT_0900).quiet, false)

  assert.equal(assessQuietHours(config, AT_2330).digestAtMs, AT_0800)
  assert.equal(nextDigestAtMs(config, AT_2330), AT_0800)
  assert.equal(nextDigestAtMs(config, AT_0200), AT_0800)
  assert.equal(nextDigestAtMs(config, AT_0500), AT_0800)
  assert.equal(nextDigestAtMs(config, AT_0900), Date.parse('2026-12-23T08:00:00+08:00'))
})

test('the digest time defaults to the end of the window and can be overridden', () => {
  assert.equal(normalizeQuietHoursConfig({ end: '07:15' }).digestAt, '07:15')
  assert.equal(normalizeQuietHoursConfig({ end: '07:15', digestAt: '08:00' }).digestAt, '08:00')
  assert.equal(normalizeQuietHoursConfig({ timeZone: 'UTC' }).timeZone, 'UTC')
  assert.equal(normalizeQuietHoursConfig({ timeZone: 'not/a-zone' }).timeZone, 'Asia/Shanghai')
})

test('allow lists accept short labels and full event kinds, and drop the retired spellings', () => {
  assert.deepEqual(normalizeQuietHoursConfig({ allow: [] }).allow, [])
  assert.deepEqual(normalizeQuietHoursConfig({ allow: ['needs-human', 'completed'] }).allow,
    ['needs-human', 'completed'])
  assert.deepEqual(normalizeQuietHoursConfig({ allow: ['run.needs-human', 'run.completed'] }).allow,
    ['run.needs-human', 'run.completed'])
  assert.deepEqual(normalizeQuietHoursConfig({ allow: ['nonsense' as never, 'completed', 'completed'] }).allow,
    ['completed'])

  // `failed` / `batch.advanced` retired with their event kinds: Config still
  // accepts the spelling (so an older Config validates) but normalisation
  // drops it, because it can never name a sendable event again.
  assert.deepEqual(normalizeQuietHoursConfig({ allow: ['needs-human', 'failed'] }).allow, ['needs-human'])
  assert.deepEqual(normalizeQuietHoursConfig({ allow: ['run.needs-human', 'batch.advanced'] }).allow,
    ['run.needs-human'])

  const kinds = normalizeQuietHoursConfig({ allow: ['needs-human', 'completed'] }).allow
  assert.equal(quietHoursAllowsKind(kinds, 'run.needs-human'), true)
  assert.equal(quietHoursAllowsKind(kinds, 'run.completed'), true)
  assert.equal(quietHoursAllowsKind(['failed'], 'run.needs-human'), false)
  assert.equal(quietHoursAllowsKind([], 'run.needs-human'), false)
})

test('per-chat overrides change only the named chat and inherit omitted fields', () => {
  const config = normalizeQuietHoursConfig({
    perChat: {
      [OTHER.chatId]: { enabled: false },
      'oc_short_window': { start: '23:00', end: '07:00', allow: [] },
    },
  })
  const base = resolveQuietHours(config, CHAT.chatId)
  const disabled = resolveQuietHours(config, OTHER.chatId)
  const short = resolveQuietHours(config, 'oc_short_window')
  const unknown = resolveQuietHours(config, 'oc_unknown')

  assert.deepEqual(base, {
    enabled: true,
    start: '22:00',
    end: '08:00',
    allow: [],
    digestAt: '08:00',
    timeZone: 'Asia/Shanghai',
  }, 'the default allow list is empty: no kind bypasses quiet hours')
  assert.equal(disabled.enabled, false, 'enabled:false makes that chat use daytime rules')
  assert.equal(short.start, '23:00')
  assert.equal(short.end, '07:00')
  assert.deepEqual(short.allow, [])
  assert.equal(short.digestAt, '08:00', 'digestAt stays global')
  assert.deepEqual(unknown, base, 'a chat without an override uses the global values')

  const masterOff = normalizeQuietHoursConfig({
    enabled: false,
    perChat: { [OTHER.chatId]: { enabled: true } },
  })
  assert.equal(resolveQuietHours(masterOff, OTHER.chatId).enabled, false,
    'the global switch cannot be re-enabled per chat')
})

test('at night both active kinds wait for the morning digest while a retired failure is suppressed', async () => {
  const h = await harness({ clock: AT_2330 })
  try {
    await h.subscribe(CHAT)
    const human = await h.policy.submit(writtenDecisionEvent(h.workspace, FEATURE, '01-first', 'needs-human:01-first@needs-decision#1'))
    assert.equal(human.outcome, 'buffered', 'the old needs-human night exception is gone')
    const failed = await h.policy.submit(orchestratorFailedEvent(h.workspace, FEATURE, 'orchestrator-failed:model-error:2026-12-21T15:30:00.000Z'))
    assert.equal(failed.outcome, 'suppressed', 'orchestrator failures are no longer sent or buffered')
    const completed = await h.policy.submit(completedEvent(h.workspace, FEATURE, 'completed:review-2', ['01-first']))
    assert.equal(completed.outcome, 'buffered')
    assert.equal(h.sent.length, 0, 'no notification kind goes out at night')

    const pending = await h.pending()
    assert.equal(pending.length, 2)
    for (const entry of pending) {
      assert.equal(entry.reason, 'quiet-hours')
      assert.equal(entry.dueAt, new Date(AT_0800).toISOString())
    }
    assert.deepEqual(pending.map(entry => entry.eventKind).sort(), [
      'run.completed',
      'run.needs-human',
    ])
  } finally {
    await h.close()
  }
})

test('at 08:00 every night-held written decision leaves as its own card, never one digest', async () => {
  const h = await harness({ clock: AT_2330 })
  try {
    for (const feature of ['feature-a', 'feature-b', 'feature-c', 'feature-d']) {
      await h.subscribe(CHAT, feature)
    }
    const decisions: Array<[string, string]> = [
      ['feature-a', 'a1'], ['feature-a', 'a2'], ['feature-a', 'a3'], ['feature-a', 'a4'],
      ['feature-b', 'b1'], ['feature-b', 'b2'],
      ['feature-c', 'c1'],
      ['feature-d', 'd1'], ['feature-d', 'd2'], ['feature-d', 'd3'],
    ]
    for (const [feature, id] of decisions) {
      await h.policy.submit(writtenDecisionEvent(h.workspace, feature, id, `needs-human:${id}@blocked#1`))
    }
    assert.equal(h.sent.length, 0, 'ten night events produce no message')
    assert.equal((await h.pending()).length, 10)

    const early = await h.policy.tick({ now: AT_0759 })
    assert.equal(early.sent.length, 0, 'nothing goes out one minute early')
    assert.equal(early.digests.length, 0)
    assert.equal(h.sent.length, 0)

    const morning = await h.policy.tick({ now: AT_0800 })
    assert.equal(morning.digests.length, 0, 'the morning folds no written decision into a digest')
    assert.equal(morning.sent.length, 10, 'ten held decisions leave as ten independent messages')
    assert.equal(h.sent.length, 10)
    for (const [index, [feature, id]] of decisions.entries()) {
      const text = h.sent[index].text
      assert.match(text, new RegExp(`^## ${id} decision$`, 'mu'), `${id} of ${feature} keeps its written title as its own heading`)
      assert.ok(text.includes(`What should happen about ${id}?`), `${id} keeps its written decision line`)
      assert.match(text, /^\*\*Why this needs you now:\*\* /mu)
      assert.match(text, /^\*\*My recommendation:\*\* /mu)
      assert.match(text, /^\*\*You can reply like this:\*\* |^\*\*How you can reply:\*\* /mu)
      assert.doesNotMatch(text, /Progress summary|Recent progress|Needs your decision or action/u,
        `${id} is never merged into a digest or grouped message`)
      for (const [otherFeature, otherId] of decisions) {
        if (otherId === id) continue
        assert.equal(text.includes(`${otherId} decision`), false,
          `${id} of ${feature} does not carry ${otherId} of ${otherFeature}`)
      }
    }

    assert.equal((await h.pending()).length, 0)
    const state = await h.store.read()
    assert.equal(Object.keys(state.lastSent).length, 10,
      'one run.needs-human dedupe slot per written decision request is recorded')
  } finally {
    await h.close()
  }
})

test('cross-midnight submissions at 02:00 and 05:00 share the 08:00 digest, while 09:00 is daytime', async () => {
  const h = await harness({ clock: AT_0200 })
  try {
    await h.subscribe(CHAT, 'night-early')
    await h.subscribe(CHAT, 'night-late')
    await h.subscribe(CHAT, 'morning')
    await h.policy.submit(writtenDecisionEvent(h.workspace, 'night-early', 'e1', 'needs-human:e1@blocked#1'))
    h.setNow(AT_0500)
    await h.policy.submit(writtenDecisionEvent(h.workspace, 'night-late', 'l1', 'needs-human:l1@blocked#1'))
    let pending = await h.pending()
    assert.equal(pending.length, 2)
    assert.deepEqual(pending.map(entry => entry.reason), ['quiet-hours', 'quiet-hours'])
    assert.deepEqual(pending.map(entry => entry.dueAt),
      [new Date(AT_0800).toISOString(), new Date(AT_0800).toISOString()])

    h.setNow(AT_0900)
    await h.policy.submit(writtenDecisionEvent(h.workspace, 'morning', 'm1', 'needs-human:m1@blocked#1'))
    pending = await h.pending()
    const morning = pending.find(entry => entry.feature === 'morning')
    assert.equal(morning, undefined, '09:00 is not quiet; a needs-human event is immediate again')
    assert.equal(h.sent.length, 1, 'the daytime rules send it at once')
  } finally {
    await h.close()
  }
})

test('the boundaries: 22:00 is quiet and 08:00 is not', async () => {
  const start = await harness({ clock: AT_2200 })
  try {
    await start.subscribe(CHAT)
    await start.policy.submit(completedEvent(start.workspace, FEATURE, 'completed:review-2', ['01-first']))
    const pending = await start.pending()
    assert.equal(pending.length, 1)
    assert.equal(pending[0].reason, 'quiet-hours', '22:00 exactly is inside the inclusive start')
    assert.equal(pending[0].dueAt, new Date(AT_0800).toISOString())
    assert.equal(start.sent.length, 0)
  } finally {
    await start.close()
  }

  const end = await harness({ clock: AT_0800 })
  try {
    await end.subscribe(CHAT)
    const sent = await end.policy.submit(completedEvent(end.workspace, FEATURE, 'completed:review-2', ['01-first']))
    assert.equal(sent.outcome, 'sent', '08:00 exactly is outside the exclusive end')
    assert.equal(end.sent.length, 1)
    assert.equal(end.sent[0].text, 'Delivered: demo delivery\nDelivered the demo change and verified it end to end.')
    assert.deepEqual(await end.pending(), [])
  } finally {
    await end.close()
  }
})

test('allow: [] holds both active kinds at night and releases an independent decision card plus the delivery in the morning', async () => {
  const h = await harness({ clock: AT_2330, config: { quietHours: { allow: [] } } })
  try {
    await h.subscribe(CHAT)
    await h.policy.submit(writtenDecisionEvent(h.workspace, FEATURE, '01-first', 'needs-human:01-first@needs-decision#1'))
    await h.policy.submit(completedEvent(h.workspace, FEATURE, 'completed:review-2', ['01-first']))
    const retired = await h.policy.submit(orchestratorFailedEvent(h.workspace, FEATURE, 'orchestrator-failed:model-error:2026-12-21T15:30:00.000Z'))
    assert.equal(retired.outcome, 'suppressed')
    assert.equal(h.sent.length, 0, 'an empty allow list lets nothing through')
    assert.equal((await h.pending()).length, 2)

    const morning = await h.policy.tick({ now: AT_0800 })
    assert.equal(morning.digests.length, 0, 'the written decision is never folded into a digest')
    assert.equal(morning.sent.length, 2, 'the written decision and the delivery result each leave as their own message')
    assert.equal(h.sent.length, 2)
    const decisionMessage = h.sent.find(message => /^## 01-first decision$/mu.test(message.text))
    assert.ok(decisionMessage, 'the written decision leaves as its own message with its written title')
    assert.match(decisionMessage.text, /^\*\*What you need to decide:\*\* What should happen about 01-first\?$/mu,
      'the written decision line stays on the independent card')
    assert.match(decisionMessage.text, /^\*\*Why this needs you now:\*\* /mu)
    assert.match(decisionMessage.text, /^\*\*My recommendation:\*\* /mu)
    assert.match(decisionMessage.text, /^\*\*How you can reply:\*\* /mu)
    assert.doesNotMatch(decisionMessage.text,
      /Progress summary|Recent progress|Needs your decision or action|\[Superagent|folded|`model-error`|demo delivery/u,
      'the decision card is neither a digest nor mixed with the delivery summary or a retired failure alert')
    const deliveryMessage = h.sent.find(message => message.text === 'Delivered: demo delivery\nDelivered the demo change and verified it end to end.')
    assert.ok(deliveryMessage, 'the delivery result is still its own two-line plain-text message')
    assert.equal(deliveryMessage.text.split('\n').length, 2, 'exactly the prefix + written title and the written summary')
    assert.equal(deliveryMessage.text.includes('01-first decision'), false, 'the delivery summary carries no decision')
    const state = await h.store.read()
    assert.equal(Object.keys(state.lastSent).length, 2, 'the two active kinds are recorded')
    assert.equal((await h.pending()).length, 0)
  } finally {
    await h.close()
  }
})

test('at 08:00 several quiet-held deliveries merge into one plain-text summary while the decision card stays independent', async () => {
  const h = await harness({ clock: AT_2330 })
  try {
    await h.subscribe(CHAT, 'demo')
    await h.subscribe(CHAT, 'login-flow')
    await h.subscribe(CHAT, 'export-center')
    const decision = writtenDecisionEvent(h.workspace, 'demo', 'd1', 'needs-human:d1@needs-decision#1')
    const login: NotifyEvent = {
      ...completedEvent(h.workspace, 'login-flow', 'completed:review-2'),
      delivery: { title: '登录改造已完成', summary: '新的登录流程已经上线，旧入口仍然可用。' },
    }
    const exportCenter: NotifyEvent = {
      ...completedEvent(h.workspace, 'export-center', 'completed:review-3'),
      delivery: { title: '导出中心支持断点续传', summary: '大文件导出中断后可以从上次的位置继续。' },
    }
    assert.equal((await h.policy.submit(decision)).outcome, 'buffered')
    assert.equal((await h.policy.submit(login)).outcome, 'buffered')
    assert.equal((await h.policy.submit(exportCenter)).outcome, 'buffered')
    assert.equal(h.sent.length, 0, 'the decision and both deliveries wait at night')
    const held = await h.pending()
    assert.equal(held.length, 3)
    assert.ok(held.every(entry => entry.reason === 'quiet-hours' && entry.dueAt === new Date(AT_0800).toISOString()))

    const morning = await h.policy.tick({ now: AT_0800 })
    assert.equal(morning.digests.length, 0, 'nothing enters a progress digest')
    assert.equal(morning.sent.length, 2, 'one independent decision card plus one merged delivery summary')
    assert.equal(h.sent.length, 2)
    const decisionMessage = h.sent.find(message => /^## d1 decision$/mu.test(message.text))
    assert.ok(decisionMessage, 'the written decision is still its own message with its written title')
    assert.match(decisionMessage.text, /^\*\*What you need to decide:\*\* What should happen about d1\?$/mu)
    assert.match(decisionMessage.text, /^\*\*Why this needs you now:\*\* /mu)
    assert.match(decisionMessage.text, /^\*\*My recommendation:\*\* /mu)
    assert.match(decisionMessage.text, /^\*\*How you can reply:\*\* /mu)
    for (const forbidden of ['登录改造已完成', '导出中心支持断点续传', '新的登录流程已经上线', '大文件导出中断后', 'Delivered:']) {
      assert.equal(decisionMessage.text.includes(forbidden), false, `the decision card carries no delivery content: ${forbidden}`)
    }
    assert.doesNotMatch(decisionMessage.text, /Progress summary|Recent progress|Needs your decision or action/u)

    const summary = h.sent.find(message => message.text.includes('Delivered: 登录改造已完成'))
    assert.ok(summary, 'the two deliveries leave as one delivery summary')
    assert.equal(summary.text, [
      'Delivered: 登录改造已完成',
      '新的登录流程已经上线，旧入口仍然可用。',
      '',
      'Delivered: 导出中心支持断点续传',
      '大文件导出中断后可以从上次的位置继续。',
    ].join('\n'), 'each delivery keeps its own Delivered line and written summary verbatim')
    assert.equal(summary.text.split('Delivered: ').length - 1, 2, 'both deliveries are present exactly once')
    assert.equal(summary.card, undefined, 'the summary is plain text')
    for (const forbidden of ['d1 decision', 'What should happen about d1', 'Reply 1 to agree', '**', '## ', 'Progress summary', 'Recent progress']) {
      assert.equal(summary.text.includes(forbidden), false, `the delivery summary carries no decision or digest content: ${forbidden}`)
    }
    assert.equal(h.sent.some(message => message.text === 'Delivered: 登录改造已完成\n新的登录流程已经上线，旧入口仍然可用。'), false,
      'the merged deliveries do not also go out separately')
    const state = await h.store.read()
    assert.equal((await h.pending()).length, 0)
    assert.equal(state.bucket[CHAT.chatId].tokens, 29, 'only the merged summary spends a token; the decision card spends none')
    assert.deepEqual(Object.values(state.lastSent).sort(), [
      'completed:review-2',
      'completed:review-3',
      'needs-human:d1@needs-decision#1',
    ], 'both deliveries and the independent decision are recorded exactly once')
  } finally {
    await h.close()
  }
})

test('one quiet-held delivery in a mixed morning queue still leaves as the unchanged 03 two-line message', async () => {
  const h = await harness({ clock: AT_2330 })
  try {
    await h.subscribe(CHAT, 'demo')
    await h.subscribe(CHAT, 'login-flow')
    assert.equal((await h.policy.submit(writtenDecisionEvent(h.workspace, 'demo', 'd2', 'needs-human:d2@needs-decision#1'))).outcome, 'buffered')
    assert.equal((await h.policy.submit(completedEvent(h.workspace, 'login-flow', 'completed:review-2'))).outcome, 'buffered')
    const morning = await h.policy.tick({ now: AT_0800 })
    assert.equal(morning.digests.length, 0)
    assert.equal(morning.sent.length, 2, 'one decision card and one delivery, never merged together')
    const delivery = h.sent.find(message => message.text.startsWith('Delivered: '))
    assert.ok(delivery)
    assert.deepEqual(delivery.text.split('\n'), [
      'Delivered: login-flow delivery',
      'Delivered the login-flow change and verified it end to end.',
    ], 'a single delivery keeps exactly the two-line format')
    assert.equal(delivery.text.includes('d2 decision'), false, 'the lone delivery never absorbs the decision')
    assert.equal(h.sent.some(message => message.text.includes('Delivered: login-flow delivery\nDelivered the login-flow change') && message.text.includes('d2 decision')), false)
  } finally {
    await h.close()
  }
})

test('a saved quiet-hours change recalculates a delivery batch at once: still held until the new end, merged there', async () => {
  const h = await harness({ clock: AT_2330 })
  try {
    await h.subscribe(CHAT, 'login-flow')
    await h.subscribe(CHAT, 'export-center')
    const login: NotifyEvent = {
      ...completedEvent(h.workspace, 'login-flow', 'completed:review-2'),
      delivery: { title: '登录改造已完成', summary: '新的登录流程已经上线，旧入口仍然可用。' },
    }
    const exportCenter: NotifyEvent = {
      ...completedEvent(h.workspace, 'export-center', 'completed:review-3'),
      delivery: { title: '导出中心支持断点续传', summary: '大文件导出中断后可以从上次的位置继续。' },
    }
    await h.policy.submit(login)
    await h.policy.submit(exportCenter)
    assert.equal((await h.pending()).length, 2)

    // At 08:01 the old 08:00 end has passed, but the saved setting now ends
    // at 09:00: the save's immediate recalculation must keep the whole batch
    // waiting and move it to the new end, without waiting for a tick.
    h.setNow(AT_0801)
    await h.quietHoursStore.save({ enabled: true, start: '22:00', end: '09:00' })
    const deferred = await h.policy.recalculate()
    assert.equal(deferred.sent.length + deferred.digests.length, 0)
    assert.equal(h.sent.length, 0, 'a delivery batch never leaks out during the extended quiet hours')
    let pending = await h.pending()
    assert.equal(pending.length, 2)
    for (const entry of pending) {
      assert.equal(entry.reason, 'quiet-hours')
      assert.equal(entry.dueAt, new Date(Date.parse('2026-12-22T09:00:00+08:00')).toISOString())
    }
    // A tick before the new end still sends nothing: the batch waits for 09:00.
    const early = await h.policy.tick({ now: Date.parse('2026-12-22T08:30:00+08:00') })
    assert.equal(early.sent.length + early.digests.length, 0)
    assert.equal(h.sent.length, 0)
    assert.equal((await h.pending()).length, 2)

    h.setNow(Date.parse('2026-12-22T09:01:00+08:00'))
    const released = await h.policy.tick()
    assert.equal(released.digests.length, 0)
    assert.equal(released.sent.length, 1, 'at the new end the whole batch leaves as one summary')
    assert.equal(h.sent.length, 1)
    assert.equal(h.sent[0].text, [
      'Delivered: 登录改造已完成',
      '新的登录流程已经上线，旧入口仍然可用。',
      '',
      'Delivered: 导出中心支持断点续传',
      '大文件导出中断后可以从上次的位置继续。',
    ].join('\n'))
    pending = await h.pending()
    assert.equal(pending.length, 0)
  } finally {
    await h.close()
  }
})

test('the retired failed allow spelling lets nothing extra through', async () => {
  const h = await harness({
    clock: AT_2330,
    config: { quietHours: { allow: ['needs-human', 'failed'] } },
  })
  try {
    await h.subscribe(CHAT)
    await h.policy.submit(writtenDecisionEvent(h.workspace, FEATURE, '01-first', 'needs-human:01-first@needs-decision#1'))
    await h.policy.submit(orchestratorFailedEvent(h.workspace, FEATURE, 'orchestrator-failed:model-error:2026-12-21T15:30:00.000Z'))
    await h.policy.submit(completedEvent(h.workspace, FEATURE, 'completed:review-2', ['01-first']))
    assert.equal(h.sent.length, 1, 'only the active written needs-human is allowed now; failed names no event any more')
    const pending = await h.pending()
    assert.equal(pending.length, 1)
    assert.ok(pending.every(entry => entry.reason === 'quiet-hours'))
    assert.deepEqual(pending.map(entry => entry.eventKind), ['run.completed'])

    await h.policy.tick({ now: AT_0800 })
    assert.equal(h.sent.length, 2, 'the delivery result leaves in the morning and no retired failure joins it')
  } finally {
    await h.close()
  }
})

test('a perChat override affects only that chat; an uncovered chat keeps the global window', async () => {
  const h = await harness({
    clock: AT_2330,
    config: { quietHours: { perChat: { [OTHER.chatId]: { enabled: false } } } },
  })
  try {
    await h.subscribe(CHAT)
    await h.subscribe(OTHER)
    await h.policy.submit(completedEvent(h.workspace, FEATURE, 'completed:review-2', ['01-first']))
    assert.equal(h.sent.length, 1, 'the chat with quiet hours off gets the delivery at once')
    assert.equal(h.sent[0].chatId, OTHER.chatId)

    const pending = await h.pending()
    assert.equal(pending.length, 1)
    const quiet = pending.find(entry => entry.chatId === CHAT.chatId)
    assert.equal(quiet?.reason, 'quiet-hours')
    assert.equal(quiet?.dueAt, new Date(AT_0800).toISOString())

    const daytimeTick = await h.policy.tick({ now: AT_2330 + 10 * 60_000 })
    assert.equal(daytimeTick.sent.length, 0, 'nothing else is due in the daytime chat')
    assert.equal((await h.pending()).length, 1, 'the quiet chat is untouched')

    await h.policy.tick({ now: AT_0800 })
    assert.equal(h.sent.length, 2)
    assert.equal(h.sent[1].chatId, CHAT.chatId, 'the quiet chat gets its delivery result in the morning')
    assert.equal(h.sent[1].text, 'Delivered: demo delivery\nDelivered the demo change and verified it end to end.')
    assert.equal((await h.pending()).length, 0)
  } finally {
    await h.close()
  }
})

test('a perChat allow override lets needs-human through for that chat only', async () => {
  const h = await harness({
    clock: AT_2330,
    config: { quietHours: { perChat: { [CHAT.chatId]: { allow: ['needs-human'] } } } },
  })
  try {
    await h.subscribe(CHAT)
    await h.subscribe(OTHER)
    await h.policy.submit(writtenDecisionEvent(h.workspace, FEATURE, '01-first', 'needs-human:01-first@blocked#1'))
    assert.equal(h.sent.length, 1)
    assert.equal(h.sent[0].chatId, CHAT.chatId, 'only the chat that explicitly allows needs-human is sent')
    const pending = await h.pending()
    assert.equal(pending.length, 1)
    assert.equal(pending[0].chatId, OTHER.chatId, 'the default empty allow list still holds the other chat')
    assert.equal(pending[0].reason, 'quiet-hours')

    await h.policy.tick({ now: AT_0800 })
    assert.equal(h.sent.length, 2)
    assert.equal(h.sent[1].chatId, OTHER.chatId)
  } finally {
    await h.close()
  }
})

test('enabled: false uses the daytime rules and creates no quiet-hours pending', async () => {
  const h = await harness({ clock: AT_2330, config: { quietHours: { enabled: false } } })
  try {
    await h.subscribe(CHAT)
    await h.policy.submit(writtenDecisionEvent(h.workspace, FEATURE, '01-first', 'needs-human:01-first@needs-decision#1'))
    const retired = await h.policy.submit(orchestratorFailedEvent(h.workspace, FEATURE, 'orchestrator-failed:model-error:2026-12-21T15:30:00.000Z'))
    assert.equal(retired.outcome, 'suppressed')
    await h.policy.submit(completedEvent(h.workspace, FEATURE, 'completed:review-2', ['01-first']))
    await h.policy.submit(completedEvent(h.workspace, FEATURE, 'completed:review-3', ['01-first']))
    assert.equal(h.sent.length, 3, 'the daytime rules apply: both active immediate kinds go out and the retired kind does not')
    const pending = await h.pending()
    assert.equal(pending.length, 0, 'no quiet-hours entry is created while the window is off')
    assert.ok(pending.every(entry => entry.reason !== 'quiet-hours'))
  } finally {
    await h.close()
  }
})

test('events queued at night are not sent again after the digest records their versions', async () => {
  const h = await harness({ clock: AT_2330 })
  try {
    await h.subscribe(CHAT)
    const event = completedEvent(h.workspace, FEATURE, 'completed:review-2', ['01-first'])
    assert.equal((await h.policy.submit(event)).buffered, 1)
    const duplicate = await h.policy.submit(event)
    assert.equal(duplicate.buffered, 0, 'the same version is not queued twice')
    assert.equal((await h.pending()).length, 1)

    await h.policy.tick({ now: AT_0800 })
    assert.equal(h.sent.length, 1)
    const sentState = await h.store.read()
    assert.equal(
      sentState.lastSent[dedupeKey({
        chatId: CHAT.chatId,
        workspace: h.workspace,
        feature: FEATURE,
        eventKind: 'run.completed',
      })],
      'completed:review-2',
      'the digest records the queued state version',
    )

    h.setNow(AT_0801)
    const again = await h.policy.submit(event)
    assert.equal(again.outcome, 'suppressed')
    assert.equal(h.sent.length, 1, 'the same version is not re-sent after the digest')
    assert.equal((await h.pending()).length, 0)

    await h.policy.tick({ now: AT_0900 })
    assert.equal(h.sent.length, 1, 'later ticks stay silent')
  } finally {
    await h.close()
  }
})

test('an old queued coalesce-window decision that comes due after 22:00 waits for the morning card', async () => {
  const h = await harness({ clock: AT_2155 })
  try {
    await h.subscribe(CHAT)
    h.setNow(AT_2155)
    const event = deferredHumanEvent(h.workspace, 'review-findings-3')
    // An older Host left this written decision waiting in the coalescing window.
    await h.store.run((state) => {
      state.pending.push({
        chatId: CHAT.chatId,
        threadId: CHAT.threadId,
        workspace: h.workspace,
        feature: FEATURE,
        eventKind: event.kind,
        stateVersion: event.stateVersion,
        createdAt: new Date(AT_2155).toISOString(),
        dueAt: new Date(AT_2155 + 10 * 60_000).toISOString(),
        event,
        reason: 'coalesce-window',
      })
    })
    let pending = await h.pending()
    assert.equal(pending[0].reason, 'coalesce-window')
    assert.equal(pending[0].dueAt, new Date(AT_2155 + 10 * 60_000).toISOString())

    const quietTick = await h.policy.tick({ now: AT_2155 + 10 * 60_000 })
    assert.equal(quietTick.sent.length, 0, 'the window expired inside quiet hours, so nothing is sent')
    assert.equal(quietTick.digests.length, 0)
    pending = await h.pending()
    assert.equal(pending.length, 1)
    assert.equal(pending[0].reason, 'quiet-hours')
    assert.equal(pending[0].dueAt, new Date(AT_0800).toISOString())

    const morning = await h.policy.tick({ now: AT_0800 })
    assert.equal(morning.digests.length, 0, 'the old window entry is never folded into a digest')
    assert.equal(morning.sent.length, 1, 'the old queued decision leaves as its own card')
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /^## Deferred decision review-findings-3$/mu, 'the written title is the card heading')
    assert.match(h.sent[0].text, /^\*\*What you need to decide:\*\* Should this written decision wait for a later window\?$/mu)
    assert.doesNotMatch(h.sent[0].text, /^## Progress summary$|Recent progress|folded|\[Superagent/u,
      'the card is neither a digest nor a grouped summary')
    assert.equal((await h.pending()).length, 0)
  } finally {
    await h.close()
  }
})

test('normalizeNotifyConfig fills quiet hours without disturbing its sibling sections', () => {
  const config = normalizeNotifyConfig({ quietHours: { allow: [] } })
  assert.equal(config.coalesce.windowMs, DEFAULT_NOTIFY_CONFIG.coalesce.windowMs)
  assert.equal(config.bucket.capacity, DEFAULT_NOTIFY_CONFIG.bucket.capacity)
  assert.deepEqual(config.quietHours.allow, [])
  assert.equal(config.quietHours.enabled, true)
  assert.equal(config.quietHours.start, '22:00')
  assert.equal(config.quietHours.end, '08:00')
  assert.equal(config.quietHours.digestAt, '08:00')
  assert.equal(config.quietHours.timeZone, 'Asia/Shanghai')
  assert.deepEqual(config.quietHours.perChat, {})
})

/* ------------------------------------------------------------------ */
/* The writable global quiet-hours setting (notify-ui/03)              */
/* ------------------------------------------------------------------ */

test('validateQuietHoursSettings validates HH:MM and accepts a cross-midnight window', () => {
  assert.deepEqual(validateQuietHoursSettings({ enabled: true, start: '22:00', end: '08:00' }), {
    enabled: true, start: '22:00', end: '08:00',
  }, '22:00 to 08:00 is a valid window that crosses midnight')
  assert.deepEqual(validateQuietHoursSettings({ enabled: false, start: '8:00', end: '06:30' }), {
    enabled: false, start: '08:00', end: '06:30',
  }, 'a one-digit hour is accepted and padded to HH:MM')
  assert.deepEqual(validateQuietHoursSettings({ enabled: true, start: '01:00', end: '06:00' }), {
    enabled: true, start: '01:00', end: '06:00',
  }, 'a same-day window is valid too')

  for (const [start, end] of [
    ['24:00', '08:00'],
    ['22:00', '08:60'],
    ['2200', '08:00'],
    ['22:00', '8'],
    ['', '08:00'],
  ] as const) {
    assert.throws(
      () => validateQuietHoursSettings({ enabled: true, start, end }),
      (error: unknown) => error instanceof QuietHoursSettingsError && /HH:MM/u.test(error.message),
      `start ${JSON.stringify(start)} / end ${JSON.stringify(end)} is not a valid HH:MM time`,
    )
  }
  assert.throws(
    () => validateQuietHoursSettings({ enabled: true, start: '08:00', end: '08:00' }),
    /both 08:00.*choose two different times.*crosses midnight/su,
    'start == end would be an empty window, refused with a readable reason',
  )
  assert.throws(
    () => validateQuietHoursSettings({ enabled: 'yes', start: '22:00', end: '08:00' }),
    /enabled/u,
  )
  assert.throws(() => validateQuietHoursSettings(null), /object with enabled/u)
  assert.throws(() => validateQuietHoursSettings([]), /object with enabled/u)
})

test('the saved setting overrides enabled/start/end and sets digestAt to end while Config values stay', () => {
  const config = normalizeQuietHoursConfig({
    enabled: true,
    start: '21:00',
    end: '07:00',
    allow: [],
    timeZone: 'UTC',
    perChat: { 'oc-chat': { enabled: false, start: '23:00', end: '06:00' } },
    digestAt: '06:00',
  })
  const effective = applyQuietHoursSettings(config, { enabled: true, start: '22:00', end: '08:00' })
  assert.equal(effective.enabled, true)
  assert.equal(effective.start, '22:00')
  assert.equal(effective.end, '08:00')
  assert.equal(effective.digestAt, '08:00', 'digestAt follows the saved end by default')
  assert.deepEqual(effective.allow, [], 'allow stays the Config value')
  assert.equal(effective.timeZone, 'UTC', 'timeZone stays the Config value')
  assert.deepEqual(effective.perChat, config.perChat, 'perChat stays the Config value')
  assert.equal(resolveQuietHours(effective, 'oc-chat').enabled, false, 'the per-chat override still applies')
  assert.equal(resolveQuietHours(effective, 'oc-other').start, '22:00', 'an uncovered chat uses the saved start')

  const off = applyQuietHoursSettings(config, { enabled: false, start: '22:00', end: '08:00' })
  assert.equal(off.enabled, false)
  assert.equal(off.digestAt, '08:00')
})

test('NotificationQuietHoursStore persists the plugin-data setting and reports a malformed file readably', async () => {
  const root = await mkdtemp(join(tmpdir(), 'notification-quiet-hours-store-'))
  try {
    const file = join(root, 'notification-quiet-hours.json')
    const store = new NotificationQuietHoursStore(file)
    assert.equal(await store.read(), undefined, 'a missing file means no saved setting yet')

    const saved = await store.save({ enabled: false, start: '23:15', end: '05:45' })
    assert.deepEqual(saved, { enabled: false, start: '23:15', end: '05:45' })
    assert.deepEqual(await store.read(), saved)
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), saved, 'the file holds only enabled, start and end')

    await assert.rejects(
      () => store.save({ enabled: true, start: '25:00', end: '08:00' }),
      /HH:MM/u,
      'an invalid save is refused before the file is touched',
    )
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), saved, 'the last good setting survives a refused save')

    await writeFile(file, '{not json', 'utf8')
    await assert.rejects(() => store.read(), /not valid JSON/u)
    await writeFile(file, JSON.stringify({ enabled: true, start: '08:00', end: '08:00' }), 'utf8')
    await assert.rejects(() => store.read(), /two different times/u)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a saved quiet-hours setting is used by the next submit without restarting the policy', async () => {
  const h = await harness()
  try {
    await h.subscribe(CHAT)
    h.setNow(AT_2330)
    // 23:30 is outside 01:00–05:00, so a written decision leaves immediately
    // instead of becoming a quiet-hours entry.
    await h.quietHoursStore.save({ enabled: true, start: '01:00', end: '05:00' })
    const submitted = await h.policy.submit(deferredHumanEvent(h.workspace, 'saved-day-1'))
    assert.equal(submitted.outcome, 'sent', 'outside the saved window the written decision is an immediate card')
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /^## Deferred decision saved-day-1$/mu)
    let pending = await h.pending()
    assert.equal(pending.length, 0, 'no pending entry is created outside the saved quiet window')

    // Saving the default night window back makes the next event wait for the
    // morning digest, still without rebuilding the policy.
    await h.quietHoursStore.save({ enabled: true, start: '22:00', end: '08:00' })
    const second = await h.policy.submit(deferredHumanEvent(h.workspace, 'saved-night-2'))
    assert.equal(second.outcome, 'buffered')
    pending = await h.pending()
    const night = pending.find(entry => entry.event?.stateVersion === 'saved-night-2')
    assert.equal(night?.reason, 'quiet-hours')
    assert.equal(night?.dueAt, new Date(AT_0800).toISOString())
    assert.equal(h.sent.length, 1, 'nothing leaves while the saved setting holds it at night')

    // Turning quiet hours off is picked up by the next submit as well.
    await h.quietHoursStore.save({ enabled: false, start: '22:00', end: '08:00' })
    const third = await h.policy.submit(deferredHumanEvent(h.workspace, 'saved-off-3'))
    assert.equal(third.outcome, 'sent', 'with quiet hours turned off the next written decision leaves at once')
    assert.equal(h.sent.length, 2)
    pending = await h.pending()
    assert.equal(pending.some(entry => entry.event?.stateVersion === 'saved-off-3'), false,
      'the third decision never enters pending')
  } finally {
    await h.close()
  }
})

test('recalculating a saved quiet-hours window moves a quiet-held decision to the new end at once', async () => {
  const h = await harness()
  try {
    await h.subscribe(CHAT)
    h.setNow(AT_2330)
    await h.policy.submit(deferredHumanEvent(h.workspace, 'tick-quiet-1'))
    assert.equal((await h.pending())[0]?.reason, 'quiet-hours')

    // At 08:01 the old 08:00 end has passed, but the saved setting now ends
    // at 09:00: the save's immediate recalculation moves the waiting card to
    // the new end without waiting for a tick.
    h.setNow(AT_0801)
    await h.quietHoursStore.save({ enabled: true, start: '22:00', end: '09:00' })
    const deferred = await h.policy.recalculate()
    assert.equal(deferred.sent.length + deferred.digests.length, 0)
    assert.equal(h.sent.length, 0)
    let pending = await h.pending()
    assert.equal(pending.length, 1)
    assert.equal(pending[0]?.reason, 'quiet-hours')
    assert.equal(
      pending[0]?.dueAt,
      new Date(Date.parse('2026-12-22T09:00:00+08:00')).toISOString(),
      'the saved end is the new digest time',
    )
    // A tick before the new end keeps it waiting; the old 08:00 time is gone.
    assert.equal(h.sent.length, 0)

    h.setNow(Date.parse('2026-12-22T09:01:00+08:00'))
    const released = await h.policy.tick()
    assert.equal(released.digests.length, 0, 'the held written decision leaves no digest')
    assert.equal(released.sent.length, 1, 'the held written decision leaves as its own card')
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /^## Deferred decision tick-quiet-1$/mu)
    assert.doesNotMatch(h.sent[0].text, /^## Progress summary$/mu)
    pending = await h.pending()
    assert.equal(pending.length, 0)
  } finally {
    await h.close()
  }
})

interface QuietHoursCommandFixture {
  settingsFile: string
  controllerAgent: Agent
  domainLeadAgent: Agent
  /** Host services resolved through `ctx.get(name)` while the command runs. */
  services: Map<string, unknown>
  runAs(agent: Agent, rawInput: string): Promise<{ kind: string; text: string }>
  cleanup(): Promise<void>
}

/**
 * The real `superagent-workspace` command handler over a temporary DSH home
 * with the durable controller identity and one Domain Lead workspace.
 */
async function quietHoursCommandFixture(label: string): Promise<QuietHoursCommandFixture> {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), `${label}-`))
  process.env.DSH_HOME = home
  const controllerSessionId = `quiet-controller-${label}`
  const domainLeadSessionId = `quiet-domain-lead-${label}`
  await mkdir(dirname(portfolioControllerStatePath()), { recursive: true })
  await writeFile(portfolioControllerStatePath(), `${JSON.stringify({
    version: 1,
    controller: { sessionId: controllerSessionId, name: 'portfolio-controller' },
  })}\n`, 'utf8')
  const workspaceOperations = {
    async list() {
      return {
        workspaces: [{
          root: join(home, 'workspace'),
          planningSessionId: domainLeadSessionId,
        }],
      }
    },
  } as unknown as WorkspaceOperations

  let handler: ((invocation: unknown) => Promise<{ kind: string; text?: string }>) | undefined
  const services = new Map<string, unknown>()
  const commandCtx = {
    logger: { warn() {} },
    reflect: { get: () => undefined },
    get: (name: string) => services.get(name),
    commands: {
      register(spec: { handler: (invocation: unknown) => Promise<{ kind: string; text?: string }> }) {
        handler = spec.handler
        return () => {}
      },
    },
  } as unknown as Context
  // Only the quiet-hours branch runs for these requests; the other operation
  // handles are never reached.
  registerWorkspaceCommand(
    commandCtx,
    workspaceOperations,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  )

  const agentOf = (id: string): Agent => ({
    id,
    session: { header: { id, origin: 'normal' } },
  }) as unknown as Agent
  const controllerAgent = agentOf(controllerSessionId)
  const domainLeadAgent = agentOf(domainLeadSessionId)
  return {
    settingsFile: notificationQuietHoursPath(),
    controllerAgent,
    domainLeadAgent,
    services,
    async runAs(agent, rawInput) {
      assert.ok(handler, 'the workspace command registered a handler')
      const result = await handler({ rawInput, agent, signal: new AbortController().signal })
      return { kind: result.kind, text: result.text ?? '' }
    },
    async cleanup() {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      await rm(home, { recursive: true, force: true })
    },
  }
}

test('the panel quiet-hours command is controller-only and persists the plugin-data setting', async () => {
  const f = await quietHoursCommandFixture('quiet-hours-command')
  try {
    const initial = await f.runAs(f.controllerAgent, JSON.stringify({ action: 'notify-quiet-hours' }))
    assert.equal(initial.kind, 'success', initial.text)
    const read = JSON.parse(initial.text) as { settings: unknown; digestAt: string; stored: boolean }
    assert.deepEqual(read.settings, { ...DEFAULT_NOTIFY_QUIET_HOURS_SETTINGS }, 'defaults are 22:00–08:00, enabled')
    assert.equal(read.digestAt, '08:00')
    assert.equal(read.stored, false)

    const saved = await f.runAs(f.controllerAgent, JSON.stringify({
      action: 'notify-quiet-hours-set',
      enabled: true,
      start: '22:00',
      end: '08:00',
    }))
    assert.equal(saved.kind, 'success', saved.text)
    const savedBody = JSON.parse(saved.text) as { settings: unknown; digestAt: string; stored: boolean }
    assert.deepEqual(savedBody.settings, { enabled: true, start: '22:00', end: '08:00' })
    assert.equal(savedBody.digestAt, '08:00')
    assert.equal(savedBody.stored, true)
    assert.match(f.settingsFile, /notification-quiet-hours\.json$/u)
    assert.deepEqual(JSON.parse(await readFile(f.settingsFile, 'utf8')), savedBody.settings)

    const readBack = await f.runAs(f.controllerAgent, JSON.stringify({ action: 'notify-quiet-hours' }))
    assert.equal(readBack.kind, 'success', readBack.text)
    const readBackBody = JSON.parse(readBack.text) as { settings: unknown; stored: boolean }
    assert.deepEqual(readBackBody.settings, savedBody.settings)
    assert.equal(readBackBody.stored, true)

    for (const [start, end] of [['25:00', '08:00'], ['22:00', '08:60'], ['2200', '08:00']] as const) {
      const invalid = await f.runAs(f.controllerAgent, JSON.stringify({
        action: 'notify-quiet-hours-set', enabled: true, start, end,
      }))
      assert.equal(invalid.kind, 'error', `${start}–${end} must be refused`)
      assert.match(invalid.text, /HH:MM/u)
    }
    const same = await f.runAs(f.controllerAgent, JSON.stringify({
      action: 'notify-quiet-hours-set', enabled: true, start: '08:00', end: '08:00',
    }))
    assert.equal(same.kind, 'error')
    assert.match(same.text, /two different times/u)

    const deniedRead = await f.runAs(f.domainLeadAgent, JSON.stringify({ action: 'notify-quiet-hours' }))
    assert.equal(deniedRead.kind, 'error')
    assert.match(deniedRead.text, /not-main-session/u)
    const deniedWrite = await f.runAs(f.domainLeadAgent, JSON.stringify({
      action: 'notify-quiet-hours-set', enabled: false, start: '23:00', end: '07:00',
    }))
    assert.equal(deniedWrite.kind, 'error')
    assert.match(deniedWrite.text, /not-main-session/u)
    assert.deepEqual(
      JSON.parse(await readFile(f.settingsFile, 'utf8')),
      savedBody.settings,
      'a refused Domain Lead write leaves the stored setting unchanged',
    )

    assert.throws(
      () => parseWorkspaceCommandInput(JSON.stringify({
        action: 'notify-quiet-hours-set', enabled: true, start: '22:00',
      })),
      /requires enabled, start and end/u,
    )
    assert.throws(
      () => parseWorkspaceCommandInput(JSON.stringify({ action: 'notify-quiet-hours', enabled: true })),
      /accepts no request fields/u,
    )
    assert.throws(
      () => parseWorkspaceCommandInput(JSON.stringify({ action: 'list', enabled: true })),
      /enabled is only supported for notify-workspace or notify-quiet-hours-set/u,
    )
    assert.equal(
      parseWorkspaceCommandInput(JSON.stringify({ action: 'notify-quiet-hours' })).action,
      'notify-quiet-hours',
    )
  } finally {
    await f.cleanup()
  }
})

/** One escalated human decision request event. */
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

test('an escalated decision request waits for quiet hours by default and leaves at dawn as its own card', async () => {
  const h = await harness({ clock: AT_2330 })
  try {
    await h.subscribe(CHAT)
    const sent = await h.policy.submit(decisionEvent(h.workspace, FEATURE, 'hd-aaa', 1, 'Choose the write scope'))
    assert.equal(sent.outcome, 'buffered', 'the default allow list is empty, so no kind bypasses quiet hours')
    assert.equal(h.sent.length, 0)
    const pending = await h.pending()
    assert.equal(pending.length, 1)
    assert.equal(pending[0].reason, 'quiet-hours')
    assert.equal(pending[0].dueAt, new Date(AT_0800).toISOString())

    const morning = await h.policy.tick({ now: AT_0800 })
    assert.equal(morning.digests.length, 0, 'the morning folds no decision into a digest')
    assert.equal(morning.sent.length, 1, 'the held decision leaves as its own message')
    assert.equal(h.sent.length, 1)
    const text = h.sent[0].text
    assert.match(text, /^## Choose the write scope$/mu)
    assert.match(text, /^\*\*What you need to decide:\*\* Allow src\/outside-scope\.ts\?$/mu)
    assert.doesNotMatch(text, /^## Progress summary$|Recent progress|Needs your decision or action/u)
    assert.equal(text.includes('03-decide'), false)
  } finally {
    await h.close()
  }
})

test('a decision request held back by an empty allow list waits for the morning and leaves as its own card with its four lines', async () => {
  const h = await harness({ clock: AT_2330, config: { quietHours: { allow: [] } } })
  try {
    await h.subscribe(CHAT)
    const sent = await h.policy.submit(decisionEvent(h.workspace, FEATURE, 'hd-aaa', 1, 'Choose the write scope'))
    assert.equal(sent.outcome, 'buffered', 'quiet hours hold the decision when the allow list excludes needs-human')
    assert.equal(h.sent.length, 0)
    const pending = await h.pending()
    assert.equal(pending.length, 1)
    assert.equal(pending[0].reason, 'quiet-hours')
    assert.equal(pending[0].dueAt, new Date(AT_0800).toISOString())

    h.setNow(AT_0800)
    const ticked = await h.policy.tick({ now: AT_0800 })
    assert.equal(ticked.digests.length, 0, 'the morning carries no digest')
    assert.equal(ticked.sent.length, 1, 'the morning carries the decision as its own message')
    const text = h.sent[0].text
    assert.match(text, /^## Choose the write scope$/mu)
    assert.match(text, /Allow src\/outside-scope\.ts\?/u)
    assert.match(text, /The ticket stopped because the write scope is too narrow\./u)
    assert.match(text, /Widen the write scope and rerun the ticket\./u)
    assert.match(text, /Reply 1 to widen it \/ 2 to keep it \/ 3 to hold\./u)
    assert.doesNotMatch(text, /^## Progress summary$|Recent progress|Needs your decision or action/u,
      'the independent card is not a progress summary')
    assert.equal(text.includes('03-decide'), false, 'the card still keeps ticket facts out')
    assert.deepEqual(await h.pending(), [])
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

test('a major repair request waits for the morning and leaves as its own card with its four lines', async () => {
  const h = await harness({ clock: AT_2330 })
  try {
    await h.subscribe(CHAT)
    const sent = await h.policy.submit(repairEvent(h.workspace, FEATURE, 'rr-aaa', 1, 'Allow the extra write scope'))
    assert.equal(sent.outcome, 'buffered', 'the default allow list is empty, so a repair request waits too')
    assert.equal(h.sent.length, 0)
    const pending = await h.pending()
    assert.equal(pending.length, 1)
    assert.equal(pending[0].reason, 'quiet-hours')
    assert.equal(pending[0].eventKind, 'run.needs-human')
    assert.equal(pending[0].dueAt, new Date(AT_0800).toISOString())

    h.setNow(AT_0800)
    const ticked = await h.policy.tick({ now: AT_0800 })
    assert.equal(ticked.digests.length, 0, 'the morning carries no digest')
    assert.equal(ticked.sent.length, 1, 'one independent morning card carries the request')
    const text = h.sent[0].text
    assert.match(text, /^## Allow the extra write scope$/mu)
    assert.match(text, /May this repair touch code outside the ticket write scope\?/u)
    assert.match(text, /Without it the rerun is refused again\./u)
    assert.match(text, /Widen this one scope, then let the Domain Lead close it\./u)
    assert.match(text, /Reply 1 to widen it \/ 2 to keep it \/ 3 to hold\./u)
    assert.doesNotMatch(text, /^## Progress summary$|Recent progress|Needs your decision or action/u)
    assert.equal(text.includes('06'), false, 'no ticket id reaches the card')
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

test('an authorization request obeys quiet hours, leaves as its own card with its four lines and never repeats', async () => {
  const h = await harness({ clock: AT_2330 })
  try {
    await h.subscribe(CHAT)
    const event = authorizationEvent(h.workspace, FEATURE, 1)
    const sent = await h.policy.submit(event)
    assert.equal(sent.outcome, 'buffered', 'the default allow list is empty: authorization does not bypass quiet hours')
    assert.equal(h.sent.length, 0)
    const pending = await h.pending()
    assert.equal(pending.length, 1)
    assert.equal(pending[0].reason, 'quiet-hours')
    assert.equal(pending[0].dueAt, new Date(AT_0800).toISOString())

    // Re-observing the same request at night adds nothing (no reminder).
    const replay = await h.policy.submit(event)
    assert.equal(replay.outcome, 'buffered')
    assert.equal(replay.buffered, 0, 'the waiting entry is not duplicated')
    assert.equal((await h.pending()).length, 1)

    const morning = await h.policy.tick({ now: AT_0800 })
    assert.equal(morning.digests.length, 0, 'the authorization request is never folded into a digest')
    assert.equal(morning.sent.length, 1, 'the morning carries exactly one independent message')
    const text = h.sent[0].text
    assert.match(text, /^## Run authorization needed$/mu)
    assert.match(text, /Should I authorize one run for this work now\?/u)
    assert.match(text, /The work is ready, but no run authorization covers it/u)
    assert.match(text, /authorize one run so the ready work can start/u)
    assert.match(text, /Act on the suggestion/u)
    assert.doesNotMatch(text, /^## Progress summary$|Recent progress|Needs your decision or action/u)
    assert.deepEqual(await h.pending(), [])

    const later = await h.policy.tick({ now: AT_0900 })
    assert.equal(later.sent.length + later.digests.length, 0)
    assert.equal(h.sent.length, 1, 'nothing nags after the morning card')
  } finally {
    await h.close()
  }
})


// --- feishu-human-loop/01: run.lifecycle allow spellings and night handling ---

function runLifecycleEvent(
  workspace: string,
  phase: 'started' | 'completed' | 'stopped' | 'needs-decision',
  grantId = 'grant-run-1',
): NotifyEvent {
  const key = `run-lifecycle:grant:${grantId}:${phase}`
  return {
    kind: 'run.lifecycle',
    workspace,
    feature: FEATURE,
    stateVersion: key,
    itemKey: key,
    tickets: [],
    lifecycle: {
      phase,
      ...(phase === 'stopped' || phase === 'needs-decision'
        ? { stopReason: 'no-progressable-work', detail: 'the run stopped for the Domain Lead' }
        : {}),
    },
  }
}

test('lifecycle and run.lifecycle are accepted allow spellings and resolve to the new kind', () => {
  assert.deepEqual(normalizeQuietHoursAllow(['lifecycle']), ['lifecycle'])
  assert.deepEqual(normalizeQuietHoursAllow(['run.lifecycle']), ['run.lifecycle'])
  assert.equal(quietHoursAllowsKind(['lifecycle'], 'run.lifecycle'), true)
  assert.equal(quietHoursAllowsKind(['run.lifecycle'], 'run.lifecycle'), true)
  assert.equal(quietHoursAllowsKind(['needs-human'], 'run.lifecycle'), false)
  assert.equal(quietHoursAllowsKind(['lifecycle'], 'run.needs-human'), false)
  assert.deepEqual(normalizeQuietHoursAllow(['lifecycle', 'run.lifecycle']), ['lifecycle', 'run.lifecycle'])
  assert.deepEqual(normalizeQuietHoursAllow(['bogus']), [])
})

test('retired run.lifecycle phases are suppressed at night even with the default allow list', async () => {
  const h = await harness({ clock: AT_2330, config: { quietHours: { allow: [] } } })
  try {
    await h.subscribe(CHAT)
    for (const phase of ['stopped', 'needs-decision', 'started', 'completed'] as const) {
      const result = await h.policy.submit(runLifecycleEvent(h.workspace, phase))
      assert.equal(result.outcome, 'suppressed', phase)
    }
    assert.equal(h.sent.length, 0, 'no lifecycle notice is sent or buffered')
    assert.deepEqual(await h.pending(), [], 'nothing waits for the morning digest')
  } finally {
    await h.close()
  }
})

test('an explicit lifecycle allow no longer delivers or buffers retired lifecycle phases', async () => {
  const allowLists: Array<Array<'lifecycle' | 'run.lifecycle'>> = [['lifecycle'], ['run.lifecycle']]
  for (const allow of allowLists) {
    const h = await harness({ clock: AT_2330, config: { quietHours: { allow } } })
    try {
      await h.subscribe(CHAT)
      for (const phase of ['stopped', 'needs-decision', 'started', 'completed'] as const) {
        const result = await h.policy.submit(runLifecycleEvent(h.workspace, phase))
        assert.equal(result.outcome, 'suppressed', `${allow.join(',')} / ${phase}`)
      }
      assert.equal(h.sent.length, 0, 'no lifecycle notice is delivered at night')
      assert.deepEqual(await h.pending(), [], 'no lifecycle notice waits for the digest')

      // The old lifecycle allow does not unlock the active written decision
      // either: needs-human keeps its own allow spelling.
      const decision = await h.policy.submit(decisionEvent(h.workspace, FEATURE, 'hd-aaa', 1, 'Choose the write scope'))
      assert.equal(decision.outcome, 'buffered')
      const pending = await h.pending()
      assert.equal(pending.length, 1)
      assert.equal(pending[0].reason, 'quiet-hours')
      assert.equal(pending[0].eventKind, 'run.needs-human')
      assert.equal(pending[0].dueAt, new Date(AT_0800).toISOString())
    } finally {
      await h.close()
    }
  }
})

/* ------------------------------------------------------------------ */
/* notification-experience/05: quiet-hours changes recalculate at once */
/* ------------------------------------------------------------------ */

const AT_2345 = Date.parse('2026-12-21T23:45:00+08:00')
const AT_0900_CHINA = Date.parse('2026-12-22T09:00:00+08:00')

test('recalculate releases quiet-held decisions and merged deliveries immediately when a saved window is shortened or turned off', async () => {
  const h = await harness({ clock: AT_2330 })
  try {
    await h.subscribe(CHAT, 'demo')
    await h.subscribe(CHAT, 'login-flow')
    await h.subscribe(CHAT, 'export-center')
    const decision = writtenDecisionEvent(h.workspace, 'demo', 'd1', 'needs-human:d1@needs-decision#1')
    const login: NotifyEvent = {
      ...completedEvent(h.workspace, 'login-flow', 'completed:review-2'),
      delivery: { title: '登录改造已完成', summary: '新的登录流程已经上线，旧入口仍然可用。' },
    }
    const exportCenter: NotifyEvent = {
      ...completedEvent(h.workspace, 'export-center', 'completed:review-3'),
      delivery: { title: '导出中心支持断点续传', summary: '大文件导出中断后可以从上次的位置继续。' },
    }
    for (const event of [decision, login, exportCenter]) {
      assert.equal((await h.policy.submit(event)).outcome, 'buffered')
    }
    assert.equal(h.sent.length, 0)
    assert.deepEqual(
      (await h.pending()).map(entry => entry.dueAt),
      [AT_0800, AT_0800, AT_0800].map(ms => new Date(ms).toISOString()),
      'the default 22:00–08:00 window initially holds all three until 08:00',
    )

    // Shorten the window to 23:00–23:45 while it is still quiet at 23:30. The
    // running policy is told by recalculate() and moves every held entry to
    // the new end right away, without waiting for a tick.
    await h.quietHoursStore.save({ enabled: true, start: '23:00', end: '23:45' })
    const moved = await h.policy.recalculate()
    assert.equal(moved.error, undefined)
    assert.equal(moved.sent.length + moved.digests.length, 0, 'still inside the new window, nothing goes out yet')
    assert.equal(moved.pending, 3)
    assert.equal(h.sent.length, 0)
    let pending = await h.pending()
    assert.equal(pending.length, 3)
    assert.ok(pending.every(entry => entry.reason === 'quiet-hours'))
    assert.deepEqual(
      pending.map(entry => entry.dueAt),
      [AT_2345, AT_2345, AT_2345].map(ms => new Date(ms).toISOString()),
      'every held entry is moved to the new 23:45 end instead of the old 08:00',
    )

    // Turning quiet hours off recalculates immediately: the written decision
    // leaves as its own card, the two deliveries merge into one summary (04).
    await h.quietHoursStore.save({ enabled: false, start: '22:00', end: '08:00' })
    const released = await h.policy.recalculate()
    assert.equal(released.digests.length, 0, 'neither the decision nor the delivery summary becomes a digest')
    assert.equal(released.pending, 0)
    assert.equal(released.sent.length, 2, 'one independent decision card plus one merged delivery summary')
    assert.equal(h.sent.length, 2)
    const cardMessage = h.sent.find(message => message.text.includes('d1 decision'))
    assert.ok(cardMessage, 'the decision card is one of the immediately sent messages')
    assert.match(cardMessage.text, /^## d1 decision$/mu)
    assert.equal(cardMessage.chatId, CHAT.chatId)
    const summary = h.sent.find(message => message.text.startsWith('Delivered: '))
    assert.ok(summary)
    assert.equal(summary.text, [
      'Delivered: 登录改造已完成',
      '新的登录流程已经上线，旧入口仍然可用。',
      '',
      'Delivered: 导出中心支持断点续传',
      '大文件导出中断后可以从上次的位置继续。',
    ].join('\n'), 'the released quiet-held deliveries still merge per notification-experience/04')
    assert.equal(summary.text.includes('d1 decision'), false, 'the decision never joins the delivery summary')
    const state = await h.store.read()
    assert.deepEqual(state.pending, [])
    assert.equal(state.bucket[CHAT.chatId].tokens, 29, 'the merged summary spends one token; the decision card spends none')
    assert.equal(Object.keys(state.lastSent).length, 3, 'each released state version is marked sent once')
    const sentVersions = JSON.stringify(state.lastSent)

    // Repeated recalculation with the same (now disabled) setting sends
    // nothing again and leaves every already-sent record untouched.
    const repeated = await h.policy.recalculate()
    assert.equal(repeated.sent.length + repeated.digests.length, 0, 'a repeated save recalculates without resending')
    assert.equal(repeated.pending, 0)
    const afterRepeat = await h.store.read()
    assert.equal(h.sent.length, 2)
    assert.equal(afterRepeat.bucket[CHAT.chatId].tokens, 29)
    assert.equal(JSON.stringify(afterRepeat.lastSent), sentVersions, 'already-sent versions are not rewritten or cleared')
    assert.deepEqual(afterRepeat.pending, [])

    // Neither a later tick nor a replay of the same events duplicates or loses anything.
    for (const event of [decision, login, exportCenter]) {
      assert.equal((await h.policy.submit(event)).outcome, 'suppressed')
    }
    assert.equal(h.sent.length, 2)
    const nextWindow = await h.policy.tick({ now: AT_2345 })
    assert.equal(nextWindow.sent.length + nextWindow.digests.length, 0)
    const dawn = await h.policy.tick({ now: AT_0800 })
    assert.equal(dawn.sent.length + dawn.digests.length, 0)
    assert.equal(h.sent.length, 2, 'no duplicate and no lost message after the recalculation')
  } finally {
    await h.close()
  }
})

test('recalculate moves still-covered entries to the new end and releases them at once once the new window does not cover now', async () => {
  const h = await harness({ clock: AT_2330 })
  try {
    await h.subscribe(CHAT, 'demo')
    await h.subscribe(CHAT, 'login-flow')
    const decision = writtenDecisionEvent(h.workspace, 'demo', 'd1', 'needs-human:d1@needs-decision#1')
    const delivery = completedEvent(h.workspace, 'login-flow', 'completed:review-2')
    assert.equal((await h.policy.submit(decision)).outcome, 'buffered')
    assert.equal((await h.policy.submit(delivery)).outcome, 'buffered')
    assert.equal((await h.pending()).length, 2)

    // 08:01 is past the old 08:00 end, but the saved window is extended to
    // 09:00. recalculate() alone (no tick) keeps both waiting and moves them
    // to the new end.
    h.setNow(AT_0801)
    await h.quietHoursStore.save({ enabled: true, start: '22:00', end: '09:00' })
    const extended = await h.policy.recalculate()
    assert.equal(extended.error, undefined)
    assert.equal(extended.sent.length + extended.digests.length, 0)
    assert.equal(extended.pending, 2)
    assert.equal(h.sent.length, 0)
    let pending = await h.pending()
    assert.equal(pending.length, 2)
    assert.ok(pending.every(entry => entry.reason === 'quiet-hours'))
    assert.deepEqual(
      pending.map(entry => entry.dueAt),
      [AT_0900_CHINA, AT_0900_CHINA].map(ms => new Date(ms).toISOString()),
      'the extended end 09:00 replaces the old 08:00 due time',
    )

    // Saving the very same setting again is idempotent: no send, no duplicate,
    // the same two entries still wait for the same end.
    await h.quietHoursStore.save({ enabled: true, start: '22:00', end: '09:00' })
    const repeated = await h.policy.recalculate()
    assert.equal(repeated.sent.length + repeated.digests.length, 0)
    assert.equal(repeated.pending, 2)
    pending = await h.pending()
    assert.equal(pending.length, 2)
    assert.ok(pending.every(entry => entry.dueAt === new Date(AT_0900_CHINA).toISOString()))
    assert.equal(h.sent.length, 0)

    // Changing the window to 23:00–07:30 no longer covers 08:01: the newly
    // allowed entry leaves immediately. A lone delivery keeps the 03 two-line
    // message; the decision leaves as its own card.
    await h.quietHoursStore.save({ enabled: true, start: '23:00', end: '07:30' })
    const released = await h.policy.recalculate()
    assert.equal(released.digests.length, 0)
    assert.equal(released.pending, 0)
    assert.equal(released.sent.length, 2)
    assert.equal(h.sent.length, 2)
    assert.ok(h.sent.some(message => /^## d1 decision$/mu.test(message.text)))
    const lone = h.sent.find(message => message.text.startsWith('Delivered: '))
    assert.ok(lone)
    assert.deepEqual(lone.text.split('\n'), [
      'Delivered: login-flow delivery',
      'Delivered the login-flow change and verified it end to end.',
    ], 'a lone quiet-held delivery released by recalculation still uses the two-line 03 format')
    assert.deepEqual(await h.pending(), [])
  } finally {
    await h.close()
  }
})

test('recalculate applies a changed time zone to held entries without rewriting Config allow / perChat or the saved setting', async () => {
  const h = await harness({
    clock: AT_2330,
    config: {
      quietHours: {
        allow: ['needs-human'],
        perChat: { [OTHER.chatId]: { allow: [] } },
      },
    },
  })
  try {
    await h.subscribe(CHAT, 'login-flow')
    await h.subscribe(CHAT, 'export-center')
    await h.subscribe(OTHER, 'demo')
    const login: NotifyEvent = {
      ...completedEvent(h.workspace, 'login-flow', 'completed:review-2'),
      delivery: { title: '登录改造已完成', summary: '新的登录流程已经上线，旧入口仍然可用。' },
    }
    const exportCenter: NotifyEvent = {
      ...completedEvent(h.workspace, 'export-center', 'completed:review-3'),
      delivery: { title: '导出中心支持断点续传', summary: '大文件导出中断后可以从上次的位置继续。' },
    }
    // run.completed is not in allow: both deliveries wait for the morning.
    assert.equal((await h.policy.submit(login)).outcome, 'buffered')
    assert.equal((await h.policy.submit(exportCenter)).outcome, 'buffered')
    // A decision for OTHER is held by its perChat allow: [] override...
    const otherDecision = writtenDecisionEvent(h.workspace, 'demo', 'd-other', 'needs-human:d-other@needs-decision#1')
    assert.equal((await h.policy.submit(otherDecision)).outcome, 'buffered')
    // ...while CHAT follows the Config allow and lets needs-human straight through.
    const allowed = writtenDecisionEvent(h.workspace, 'login-flow', 'd-allowed', 'needs-human:d-allowed@needs-decision#1')
    assert.equal((await h.policy.submit(allowed)).outcome, 'sent')
    assert.equal(h.sent.length, 1)
    assert.equal((await h.pending()).length, 3)

    // A new time zone arrives on the running instance. In Asia/Tokyo 23:30
    // Shanghai is 00:30, still inside 22:00–08:00; the next end is 08:00
    // Tokyo, which is 07:00 Shanghai.
    const tokyoEnd = Date.parse('2026-12-22T08:00:00+09:00')
    assert.equal(tokyoEnd, Date.parse('2026-12-21T23:00:00.000Z'))
    const tokyo = await h.policy.recalculate({ quietHours: { timeZone: 'Asia/Tokyo' } })
    assert.equal(tokyo.error, undefined)
    assert.equal(tokyo.sent.length + tokyo.digests.length, 0)
    assert.equal(tokyo.pending, 3)
    let pending = await h.pending()
    assert.equal(pending.length, 3)
    assert.ok(pending.every(entry => entry.reason === 'quiet-hours'))
    assert.ok(pending.every(entry => entry.dueAt === new Date(tokyoEnd).toISOString()),
      'the held entries are moved to the end computed in the new time zone')
    assert.equal(await h.quietHoursStore.read(), undefined, 'the time-zone change is not persisted as a saved setting')

    // Config allow / perChat still apply under the new zone: a decision for
    // CHAT passes at night, one for OTHER keeps waiting.
    const allowedInTokyo = writtenDecisionEvent(h.workspace, 'login-flow', 'd-tokyo', 'needs-human:d-tokyo@needs-decision#1')
    assert.equal((await h.policy.submit(allowedInTokyo)).outcome, 'sent', 'the Config allow is unchanged')
    const heldForOther = writtenDecisionEvent(h.workspace, 'demo', 'd-other-2', 'needs-human:d-other-2@needs-decision#1')
    assert.equal((await h.policy.submit(heldForOther)).outcome, 'buffered', 'the perChat allow override is unchanged')
    assert.equal(h.sent.length, 2)

    // Switching the running instance to UTC makes 15:30 local daytime: every
    // held entry is allowed now and leaves immediately.
    const utc = await h.policy.recalculate({ quietHours: { timeZone: 'UTC' } })
    assert.equal(utc.error, undefined)
    assert.equal(utc.digests.length, 0)
    assert.equal(utc.pending, 0)
    assert.equal(utc.sent.length, 3, 'two independent decisions for OTHER plus the merged CHAT delivery summary')
    assert.equal(h.sent.length, 5)
    const summary = h.sent.find(message => message.text.startsWith('Delivered: '))
    assert.ok(summary)
    assert.equal(summary.chatId, CHAT.chatId)
    assert.equal(summary.text, [
      'Delivered: 登录改造已完成',
      '新的登录流程已经上线，旧入口仍然可用。',
      '',
      'Delivered: 导出中心支持断点续传',
      '大文件导出中断后可以从上次的位置继续。',
    ].join('\n'))
    assert.equal(summary.text.includes('decision'), false, 'decisions never enter the delivery summary')
    for (const title of ['d-other decision', 'd-other-2 decision']) {
      const card = h.sent.filter(message => message.chatId === OTHER.chatId && message.text.includes(title))
      assert.equal(card.length, 1, `${title}: released as its own message`)
    }
    const state = await h.store.read()
    assert.deepEqual(state.pending, [])
    assert.equal(state.bucket[CHAT.chatId].tokens, 29, 'only the merged delivery summary spends a token')
    assert.equal(state.bucket[OTHER.chatId], undefined, 'decision cards never create a bucket record')
    assert.equal(await h.quietHoursStore.read(), undefined, 'recalculation itself never writes a saved setting')
  } finally {
    await h.close()
  }
})

test('recalculated decision cards stay independent and clickable while quiet-held deliveries still merge per 04', async () => {
  const h = await harness({ clock: AT_2330, cards: { isReady: () => true } })
  try {
    await h.subscribe(CHAT, 'demo')
    await h.subscribe(CHAT, 'login-flow')
    await h.subscribe(CHAT, 'export-center')
    const first = writtenDecisionEvent(h.workspace, 'demo', 'd1', 'needs-human:d1@needs-decision#1')
    const second = writtenDecisionEvent(h.workspace, 'demo', 'd2', 'needs-human:d2@needs-decision#2')
    const login: NotifyEvent = {
      ...completedEvent(h.workspace, 'login-flow', 'completed:review-2'),
      delivery: { title: '登录改造已完成', summary: '新的登录流程已经上线，旧入口仍然可用。' },
    }
    const exportCenter: NotifyEvent = {
      ...completedEvent(h.workspace, 'export-center', 'completed:review-3'),
      delivery: { title: '导出中心支持断点续传', summary: '大文件导出中断后可以从上次的位置继续。' },
    }
    for (const event of [first, second, login, exportCenter]) {
      assert.equal((await h.policy.submit(event)).outcome, 'buffered')
    }
    assert.equal(h.sent.length, 0)

    await h.quietHoursStore.save({ enabled: false, start: '22:00', end: '08:00' })
    const released = await h.policy.recalculate()
    assert.equal(released.error, undefined)
    assert.equal(released.digests.length, 0)
    assert.equal(released.pending, 0)
    assert.equal(released.sent.length, 3, 'two independent decision cards plus one delivery summary')
    assert.equal(h.sent.length, 3)

    const cardMessages = h.sent.filter(message => message.card !== undefined)
    assert.equal(cardMessages.length, 2, 'each recalculated decision is its own clickable card')
    const titles = ['d1 decision', 'd2 decision']
    for (const title of titles) {
      const message = cardMessages.find((candidate) => {
        const card = candidate.card as { header?: { title?: { content?: string } } }
        return card.header?.title?.content === title
      })
      assert.ok(message, `${title}: one independent interactive card`)
      const card = message.card as { schema?: string; header?: { title?: { content?: string } } }
      assert.equal(card.schema, '2.0')
      const serialized = JSON.stringify(card)
      assert.equal(serialized.includes('"tag":"button"'), true, `${title}: the card stays clickable`)
      assert.equal(message.text.includes('Progress summary'), false)
      for (const other of titles) {
        if (other !== title) assert.equal(serialized.includes(other), false, `${title}: no other decision is merged in`)
      }
    }

    const summary = h.sent.find(message => message.text.startsWith('Delivered: '))
    assert.ok(summary, 'the quiet-held delivery batch leaves as one plain-text summary')
    assert.equal(summary.card, undefined, 'the delivery summary never becomes a card alongside the decisions')
    assert.equal(summary.text, [
      'Delivered: 登录改造已完成',
      '新的登录流程已经上线，旧入口仍然可用。',
      '',
      'Delivered: 导出中心支持断点续传',
      '大文件导出中断后可以从上次的位置继续。',
    ].join('\n'))
    assert.equal(summary.text.includes('d1 decision') || summary.text.includes('d2 decision'), false)

    const state = await h.store.read()
    assert.deepEqual(state.pending, [])
    assert.equal(state.bucket[CHAT.chatId].tokens, 29, 'the merged summary spends one token; both cards spend none')
    assert.equal(Object.keys(state.cardActions).length, 2, 'each recalculated decision card records its own clickable action mapping')
  } finally {
    await h.close()
  }
})

test('recalculate keeps delivery rate limiting: a decision card leaves immediately while a quiet-held delivery batch waits for the next token', async () => {
  // Explicit one-token-per-ten-minutes bucket so the assertion below checks
  // the wait for exactly one refill token, independent of the default cadence.
  const h = await harness({ clock: AT_2330, config: { bucket: { capacity: 1, refillMs: 600_000 } } })
  try {
    await h.subscribe(CHAT, 'demo')
    await h.subscribe(CHAT, 'login-flow')
    await h.subscribe(CHAT, 'export-center')
    await h.store.run((state) => {
      state.bucket[CHAT.chatId] = { tokens: 0, updatedAt: new Date(AT_2330).toISOString() }
    })
    const decision = writtenDecisionEvent(h.workspace, 'demo', 'd1', 'needs-human:d1@needs-decision#1')
    const login: NotifyEvent = {
      ...completedEvent(h.workspace, 'login-flow', 'completed:review-2'),
      delivery: { title: '登录改造已完成', summary: '新的登录流程已经上线，旧入口仍然可用。' },
    }
    const exportCenter: NotifyEvent = {
      ...completedEvent(h.workspace, 'export-center', 'completed:review-3'),
      delivery: { title: '导出中心支持断点续传', summary: '大文件导出中断后可以从上次的位置继续。' },
    }
    for (const event of [decision, login, exportCenter]) {
      assert.equal((await h.policy.submit(event)).outcome, 'buffered')
    }
    assert.equal((await h.pending()).length, 3)

    await h.quietHoursStore.save({ enabled: false, start: '22:00', end: '08:00' })
    const released = await h.policy.recalculate()
    assert.equal(released.error, undefined)
    assert.equal(released.digests.length, 0)
    assert.equal(released.sent.length, 1, 'the decision card goes out as its own message; it never needs a token')
    assert.equal(h.sent.length, 1)
    assert.match(h.sent[0].text, /^## d1 decision$/mu)
    assert.equal(h.sent[0].chatId, CHAT.chatId)
    const nextWindow = AT_2330 + 10 * 60_000
    let state = await h.store.read()
    assert.equal(state.bucket[CHAT.chatId].tokens, 0, 'the empty bucket stays empty: the decision card spends no token')
    assert.equal(state.pending.length, 2, 'both deliveries stay pending, none is lost')
    assert.ok(state.pending.every(entry => entry.reason === 'quiet-hours'))
    assert.ok(state.pending.every(entry => entry.dueAt === new Date(nextWindow).toISOString()),
      'the whole quiet batch stays together for the next token window')

    // Recalculating again while the bucket is still empty sends nothing more
    // and keeps the batch waiting together.
    const repeated = await h.policy.recalculate()
    assert.equal(repeated.sent.length + repeated.digests.length, 0)
    assert.equal(repeated.pending, 2)
    assert.equal(h.sent.length, 1)
    assert.equal((await h.pending()).length, 2)

    // Once a token refills, the batch still leaves as one merged summary:
    // one send, one token, both state versions recorded.
    const refilled = await h.policy.tick({ now: nextWindow })
    assert.equal(refilled.digests.length, 0)
    assert.equal(refilled.sent.length, 1)
    assert.equal(h.sent.length, 2)
    assert.equal(h.sent[1].text, [
      'Delivered: 登录改造已完成',
      '新的登录流程已经上线，旧入口仍然可用。',
      '',
      'Delivered: 导出中心支持断点续传',
      '大文件导出中断后可以从上次的位置继续。',
    ].join('\n'))
    state = await h.store.read()
    assert.equal(state.bucket[CHAT.chatId].tokens, 0, 'the single merged summary spent the one refilled token')
    assert.deepEqual(state.pending, [])
    assert.equal(Object.keys(state.lastSent).length, 3, 'the decision and both deliveries are recorded exactly once')
  } finally {
    await h.close()
  }
})

test('the controller save command recalculates the running policy immediately without the next tick', async () => {
  const f = await quietHoursCommandFixture('quiet-hours-recalc-command')
  try {
    const clock = { now: AT_2330 }
    const store = new NotificationStore(join(dirname(f.settingsFile), 'notifications.json'))
    const directory = createMemoryConversationDirectory([{
      conversation: { chatId: CHAT.chatId, threadId: CHAT.threadId },
      sessionId: CHAT.sessionId,
    }])
    const sent: NotifyTransportMessage[] = []
    const transport: NotifyTransport = {
      name: 'recording',
      async send(message) {
        sent.push(message)
        return { delivered: true }
      },
    }
    const operations = createNotifyOperations({ store, directory, language: 'en', now: () => clock.now })
    const sender = createNotificationSender({ store, operations, transport, language: 'en', warn: () => undefined })
    const quietHoursStore = new NotificationQuietHoursStore(f.settingsFile)
    const policy = createNotificationPolicy({
      store,
      operations,
      sender,
      quietHoursStore,
      now: () => clock.now,
      warn: () => undefined,
    })
    f.services.set(NOTIFY_POLICY_SERVICE_NAME, policy)
    const workspace = join(dirname(f.settingsFile), 'workspace')
    await store.run((state) => {
      setWorkspaceSwitch(state, { workspace, enabled: true })
      for (const feature of ['demo', 'login-flow', 'export-center']) {
        subscribe(state, {
          chatId: CHAT.chatId,
          threadId: CHAT.threadId,
          workspace,
          feature,
          by: 'human',
          at: new Date(clock.now).toISOString(),
        })
      }
    })
    const decision = writtenDecisionEvent(workspace, 'demo', 'd1', 'needs-human:d1@needs-decision#1')
    const login: NotifyEvent = {
      ...completedEvent(workspace, 'login-flow', 'completed:review-2'),
      delivery: { title: '登录改造已完成', summary: '新的登录流程已经上线，旧入口仍然可用。' },
    }
    const exportCenter: NotifyEvent = {
      ...completedEvent(workspace, 'export-center', 'completed:review-3'),
      delivery: { title: '导出中心支持断点续传', summary: '大文件导出中断后可以从上次的位置继续。' },
    }
    for (const event of [decision, login, exportCenter]) {
      assert.equal((await policy.submit(event)).outcome, 'buffered')
    }
    assert.equal(sent.length, 0)
    assert.equal((await store.read()).pending.length, 3)

    // Save a shorter window while still quiet: the command itself moves the
    // held entries to the new end, before any tick runs.
    const shortened = await f.runAs(f.controllerAgent, JSON.stringify({
      action: 'notify-quiet-hours-set', enabled: true, start: '23:00', end: '23:45',
    }))
    assert.equal(shortened.kind, 'success', shortened.text)
    const shortenedBody = JSON.parse(shortened.text) as {
      settings: unknown
      digestAt: string
      stored: boolean
      recalculated: { sent: number; digests: number; pending: number; error?: string }
    }
    assert.deepEqual(shortenedBody.settings, { enabled: true, start: '23:00', end: '23:45' })
    assert.equal(shortenedBody.digestAt, '23:45')
    assert.equal(shortenedBody.stored, true)
    assert.deepEqual(shortenedBody.recalculated, { sent: 0, digests: 0, pending: 3 })
    assert.equal(sent.length, 0)
    let pending = (await store.read()).pending
    assert.equal(pending.length, 3)
    assert.ok(pending.every(entry => entry.reason === 'quiet-hours'))
    assert.ok(pending.every(entry => entry.dueAt === new Date(AT_2345).toISOString()),
      'the running policy took the new 23:45 end from the saved setting at once')

    // Disabling quiet hours through the command releases the held entries
    // immediately: independent decision card + merged delivery summary.
    const disabled = await f.runAs(f.controllerAgent, JSON.stringify({
      action: 'notify-quiet-hours-set', enabled: false, start: '22:00', end: '08:00',
    }))
    assert.equal(disabled.kind, 'success', disabled.text)
    const disabledBody = JSON.parse(disabled.text) as {
      settings: unknown
      recalculated: { sent: number; digests: number; pending: number }
    }
    assert.deepEqual(disabledBody.settings, { enabled: false, start: '22:00', end: '08:00' })
    assert.deepEqual(disabledBody.recalculated, { sent: 2, digests: 0, pending: 0 })
    assert.equal(sent.length, 2)
    const cardMessage = sent.find(message => message.text.includes('d1 decision'))
    assert.ok(cardMessage)
    assert.match(cardMessage.text, /^## d1 decision$/mu)
    const summary = sent.find(message => message.text.startsWith('Delivered: '))
    assert.ok(summary)
    assert.equal(summary.text, [
      'Delivered: 登录改造已完成',
      '新的登录流程已经上线，旧入口仍然可用。',
      '',
      'Delivered: 导出中心支持断点续传',
      '大文件导出中断后可以从上次的位置继续。',
    ].join('\n'))
    let state = await store.read()
    assert.deepEqual(state.pending, [])
    assert.equal(state.bucket[CHAT.chatId].tokens, 29)
    const sentRecords = JSON.stringify(state.lastSent)

    // Saving again changes nothing: no resend, no duplicate, no loss.
    const repeated = await f.runAs(f.controllerAgent, JSON.stringify({
      action: 'notify-quiet-hours-set', enabled: false, start: '22:00', end: '08:00',
    }))
    assert.equal(repeated.kind, 'success', repeated.text)
    assert.deepEqual((JSON.parse(repeated.text) as {
      recalculated: { sent: number; digests: number; pending: number }
    }).recalculated, { sent: 0, digests: 0, pending: 0 })
    assert.equal(sent.length, 2)
    state = await store.read()
    assert.equal(state.bucket[CHAT.chatId].tokens, 29)
    assert.equal(JSON.stringify(state.lastSent), sentRecords)
    assert.deepEqual(state.pending, [])
    const later = await policy.tick({ now: AT_0800 })
    assert.equal(later.sent.length + later.digests.length, 0)
    assert.equal(sent.length, 2)
    for (const event of [decision, login, exportCenter]) {
      assert.equal((await policy.submit(event)).outcome, 'suppressed')
    }
    assert.equal(sent.length, 2, 'a repeated save and later ticks never duplicate a recalculated message')
  } finally {
    await f.cleanup()
  }
})
