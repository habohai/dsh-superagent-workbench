import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ControllerFeishuBindingStore } from '../src/controller-feishu-binding.js'
import {
  migrateControllerFeishuNotificationTargets,
  migrateNotificationStateToControllerP2p,
} from '../src/controller-feishu-binding-migration.js'
import type { NotifyEvent } from '../src/notification-events.js'
import { createNotificationPolicy } from '../src/notification-policy.js'
import { createNotificationSender } from '../src/notification-send.js'
import type { NotifyTransport, NotifyTransportMessage } from '../src/notification-transport.js'
import {
  dedupeKey,
  emptyNotificationState,
  notificationEnabled,
  notificationMarkSent,
  notificationNeedsSend,
  NotificationStore,
} from '../src/notification-store.js'
import type {
  NotificationCardActionRecord,
  NotificationKey,
  NotificationState,
  PendingNotification,
} from '../src/notification-store.js'

const OLD_CHAT = 'oc_old_main_bot_p2p'
const OLD_THREAD = 'om_old_main_bot_thread'
const NEW_CHAT = 'oc_dedicated_bot_p2p'
const PROFILE = 'free-bot'
const OTHER_PROFILE = 'main-bot'
const WORKSPACE = '/tmp/workspace-a'
const OTHER_WORKSPACE = '/tmp/workspace-b'
const FEATURE = 'demo'
const OTHER_FEATURE = 'other'
const NOW = '2026-12-30T03:00:00.000Z'

function seedState(): NotificationState {
  const state = emptyNotificationState()
  state.subscriptions.push({
    chatId: OLD_CHAT,
    threadId: OLD_THREAD,
    workspace: WORKSPACE,
    feature: FEATURE,
    by: 'human',
    at: NOW,
  })
  state.workspaceSwitches.push({
    workspace: WORKSPACE,
    enabled: true,
    chatId: OLD_CHAT,
    threadId: OLD_THREAD,
  })
  state.featureSwitches.push({ workspace: WORKSPACE, feature: FEATURE, enabled: true })
  return state
}

function completedKey(chatId: string): NotificationKey {
  return { chatId, workspace: WORKSPACE, feature: FEATURE, eventKind: 'run.completed' }
}

function completedEvent(version: string): NotifyEvent {
  return {
    kind: 'run.completed',
    workspace: WORKSPACE,
    feature: FEATURE,
    stateVersion: version,
    tickets: [],
    review: { verdict: 'pass', cycle: 1 },
    delivery: { title: 'Done', summary: 'Delivered.' },
  }
}

function cardAction(): NotificationCardActionRecord {
  return {
    actionId: 'act_old_card',
    workspace: WORKSPACE,
    feature: FEATURE,
    eventKind: 'run.needs-human',
    stateVersion: 'needs-human:01@v1',
    chatId: OLD_CHAT,
    threadId: OLD_THREAD,
    itemKey: 'ticket:01',
    itemKind: 'ticket',
    ticketId: '01',
    itemLabel: '01',
    title: 'Choose the write scope',
    language: 'en',
    choiceLabels: { act: 'Act', decline: 'Decline', hold: 'Hold' },
    choiceSemantics: { act: 'act now', decline: 'decline', hold: 'hold' },
    createdAt: NOW,
    expiresAt: '2026-12-31T03:00:00.000Z',
  }
}

function pendingEntry(version: string, overrides: Partial<PendingNotification> = {}): PendingNotification {
  return {
    chatId: OLD_CHAT,
    threadId: OLD_THREAD,
    workspace: WORKSPACE,
    feature: FEATURE,
    eventKind: 'run.completed',
    stateVersion: version,
    createdAt: NOW,
    dueAt: '2026-12-30T03:10:00.000Z',
    event: completedEvent(version),
    ...overrides,
  }
}

async function withTempDir(task: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'controller-feishu-binding-migration-'))
  try {
    await task(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('migrates subscriptions and workspace switch targets to the bound p2p, preserving switches and effective semantics', () => {
  const state = seedState()
  state.subscriptions.push({
    chatId: OLD_CHAT,
    workspace: WORKSPACE,
    feature: OTHER_FEATURE,
    by: 'human',
    at: NOW,
  })
  state.workspaceSwitches.push(
    { workspace: OTHER_WORKSPACE, enabled: true },
    { workspace: '/tmp/workspace-c', enabled: false, chatId: OLD_CHAT },
  )
  state.featureSwitches.push(
    { workspace: WORKSPACE, feature: FEATURE, enabled: false },
    { workspace: WORKSPACE, feature: OTHER_FEATURE, enabled: true },
  )
  const featureSwitchesBefore = JSON.parse(JSON.stringify(state.featureSwitches))
  const effectiveBefore = [
    notificationEnabled(state, WORKSPACE, FEATURE),
    notificationEnabled(state, WORKSPACE, OTHER_FEATURE),
    notificationEnabled(state, OTHER_WORKSPACE, FEATURE),
  ]

  const result = migrateNotificationStateToControllerP2p(state, NEW_CHAT)

  assert.equal(result.changed, true)
  assert.deepEqual(state.subscriptions, [
    { chatId: NEW_CHAT, workspace: WORKSPACE, feature: FEATURE, by: 'human', at: NOW },
    { chatId: NEW_CHAT, workspace: WORKSPACE, feature: OTHER_FEATURE, by: 'human', at: NOW },
  ])
  for (const subscription of state.subscriptions) {
    assert.equal('threadId' in subscription, false, 'the controller binding p2p carries no thread')
  }
  assert.deepEqual(state.workspaceSwitches, [
    { workspace: WORKSPACE, enabled: true, chatId: NEW_CHAT },
    { workspace: OTHER_WORKSPACE, enabled: true },
    { workspace: '/tmp/workspace-c', enabled: false, chatId: NEW_CHAT },
  ])
  assert.equal('threadId' in state.workspaceSwitches[0], false)
  assert.deepEqual(state.featureSwitches, featureSwitchesBefore, 'feature overrides are untouched')
  assert.deepEqual([
    notificationEnabled(state, WORKSPACE, FEATURE),
    notificationEnabled(state, WORKSPACE, OTHER_FEATURE),
    notificationEnabled(state, OTHER_WORKSPACE, FEATURE),
  ], effectiveBefore, 'the effective workspace AND feature judgement is unchanged')
})

test('the migration is idempotent: a second pass reports no change and does not rewrite the file', async () => {
  await withTempDir(async (dir) => {
    const notificationFile = join(dir, 'notifications.json')
    await writeFile(notificationFile, `${JSON.stringify(seedState(), null, 2)}\n`, 'utf8')
    const notificationStore = new NotificationStore(notificationFile)
    const bindingStore = new ControllerFeishuBindingStore(join(dir, 'controller-feishu-binding.json'))
    await bindingStore.bind({ chatId: NEW_CHAT, profile: PROFILE, source: 'manual', now: NOW })

    const first = await migrateControllerFeishuNotificationTargets({
      notificationStore,
      bindingStore,
      profile: PROFILE,
    })
    assert.equal(first.changed, true)
    assert.equal(first.targetChatId, NEW_CHAT)
    const migrated = JSON.parse(await readFile(notificationFile, 'utf8')) as NotificationState
    assert.equal(migrated.subscriptions[0]?.chatId, NEW_CHAT)
    assert.equal(migrated.workspaceSwitches[0]?.chatId, NEW_CHAT)
    const afterFirst = await readFile(notificationFile, 'utf8')

    const second = await migrateControllerFeishuNotificationTargets({
      notificationStore,
      bindingStore,
      profile: PROFILE,
    })
    assert.equal(second.changed, false)
    assert.equal(second.subscriptions, 0)
    assert.equal(await readFile(notificationFile, 'utf8'), afterFirst,
      'an already migrated state is a byte-level no-op, not a rewrite')

    const pure = migrateNotificationStateToControllerP2p(migrated, NEW_CHAT)
    assert.equal(pure.changed, false, 'the pure transformation is idempotent too')
  })
})

test('without a configured dedicated-bot profile or a usable binding the notification data is untouched', async () => {
  const original = `${JSON.stringify(seedState(), null, 2)}\n`
  const scenarios: Array<{
    label: string
    profile: string
    binding: 'bound' | 'unbound' | 'absent' | 'other-profile' | 'invalid'
    skipped: 'profile-unconfigured' | 'unbound'
  }> = [
    { label: 'empty profile', profile: '', binding: 'bound', skipped: 'profile-unconfigured' },
    { label: 'whitespace profile', profile: '   ', binding: 'bound', skipped: 'profile-unconfigured' },
    { label: 'missing binding', profile: PROFILE, binding: 'absent', skipped: 'unbound' },
    { label: 'explicit unbind', profile: PROFILE, binding: 'unbound', skipped: 'unbound' },
    { label: 'another profile binding', profile: PROFILE, binding: 'other-profile', skipped: 'unbound' },
    { label: 'invalid binding file', profile: PROFILE, binding: 'invalid', skipped: 'unbound' },
  ]
  for (const scenario of scenarios) {
    await withTempDir(async (dir) => {
      const notificationFile = join(dir, 'notifications.json')
      await writeFile(notificationFile, original, 'utf8')
      const bindingFile = join(dir, 'controller-feishu-binding.json')
      const bindingStore = new ControllerFeishuBindingStore(bindingFile)
      if (scenario.binding === 'bound') {
        await bindingStore.bind({ chatId: NEW_CHAT, profile: PROFILE, source: 'manual', now: NOW })
      } else if (scenario.binding === 'unbound') {
        await bindingStore.unbind(NOW)
      } else if (scenario.binding === 'other-profile') {
        await bindingStore.bind({ chatId: NEW_CHAT, profile: OTHER_PROFILE, source: 'manual', now: NOW })
      } else if (scenario.binding === 'invalid') {
        await writeFile(bindingFile, '{not json', 'utf8')
      }

      const report = await migrateControllerFeishuNotificationTargets({
        notificationStore: new NotificationStore(notificationFile),
        bindingStore,
        profile: scenario.profile,
      })
      assert.equal(report.changed, false, scenario.label)
      assert.equal(report.skipped, scenario.skipped, scenario.label)
      assert.equal(report.targetChatId, undefined, scenario.label)
      assert.equal(await readFile(notificationFile, 'utf8'), original, scenario.label)
    })
  }
})

test('a usable binding without old targets does not create or rewrite the notification file', async () => {
  await withTempDir(async (dir) => {
    const bindingStore = new ControllerFeishuBindingStore(join(dir, 'controller-feishu-binding.json'))
    await bindingStore.bind({ chatId: NEW_CHAT, profile: PROFILE, source: 'manual', now: NOW })

    const missingFile = join(dir, 'notifications.json')
    const missing = await migrateControllerFeishuNotificationTargets({
      notificationStore: new NotificationStore(missingFile),
      bindingStore,
      profile: PROFILE,
    })
    assert.equal(missing.changed, false)
    await assert.rejects(readFile(missingFile, 'utf8'), /ENOENT/,
      'an empty notification state is not materialised by the migration')

    // A compact, already-migrated file: a no-op must not re-format or rewrite it.
    const migrated = seedState()
    migrateNotificationStateToControllerP2p(migrated, NEW_CHAT)
    const compact = JSON.stringify(migrated)
    const existingFile = join(dir, 'already-migrated.json')
    await writeFile(existingFile, compact, 'utf8')
    const existing = await migrateControllerFeishuNotificationTargets({
      notificationStore: new NotificationStore(existingFile),
      bindingStore,
      profile: PROFILE,
    })
    assert.equal(existing.changed, false)
    assert.equal(await readFile(existingFile, 'utf8'), compact)
  })
})

test('re-keys lastSent so the same state version is not resent after the target changes, while a new version is sendable', () => {
  const state = seedState()
  const oldCompleted = dedupeKey(completedKey(OLD_CHAT))
  const oldHumanDecision = dedupeKey({
    chatId: OLD_CHAT,
    workspace: WORKSPACE,
    feature: FEATURE,
    eventKind: 'run.needs-human',
    itemKey: 'ticket:01',
  })
  state.lastSent[oldCompleted] = 'completed:review-2'
  state.lastSent[oldHumanDecision] = 'needs-human:01@v3'

  const result = migrateNotificationStateToControllerP2p(state, NEW_CHAT)

  assert.equal(result.changed, true)
  assert.equal(result.lastSent, 2)
  assert.equal(state.lastSent[dedupeKey(completedKey(OLD_CHAT))], undefined)
  assert.equal(state.lastSent[dedupeKey(completedKey(NEW_CHAT))], 'completed:review-2')
  assert.equal(state.lastSent[dedupeKey({
    chatId: NEW_CHAT,
    workspace: WORKSPACE,
    feature: FEATURE,
    eventKind: 'run.needs-human',
    itemKey: 'ticket:01',
  })], 'needs-human:01@v3')

  assert.equal(notificationNeedsSend(state, completedKey(NEW_CHAT), 'completed:review-2'), false,
    'the already sent state version stays suppressed after the chat change')
  assert.equal(notificationNeedsSend(state, completedKey(NEW_CHAT), 'completed:review-3'), true,
    'a genuinely new state version is still sent')
})

test('a different lastSent value already recorded for the target wins over an old chat value', () => {
  const state = seedState()
  const oldKey = dedupeKey(completedKey(OLD_CHAT))
  const newKey = dedupeKey(completedKey(NEW_CHAT))
  state.lastSent[oldKey] = 'completed:review-2'
  state.lastSent[newKey] = 'completed:review-4'

  const result = migrateNotificationStateToControllerP2p(state, NEW_CHAT)

  assert.equal(result.lastSentConflicts, 1)
  assert.equal(state.lastSent[newKey], 'completed:review-4')
  assert.equal(state.lastSent[oldKey], undefined)
  assert.equal(notificationNeedsSend(state, completedKey(NEW_CHAT), 'completed:review-4'), false)
})

test('keeps pending notifications and delivers only the unsent state version once to the new p2p', async () => {
  await withTempDir(async (dir) => {
    const notificationFile = join(dir, 'notifications.json')
    const state = seedState()
    state.lastSent[dedupeKey(completedKey(OLD_CHAT))] = 'completed:review-1'
    state.pending.push(
      pendingEntry('completed:review-1', { createdAt: '2026-12-30T03:00:00.000Z' }),
      pendingEntry('completed:review-2', { createdAt: '2026-12-30T03:01:00.000Z' }),
    )
    await writeFile(notificationFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    const bindingStore = new ControllerFeishuBindingStore(join(dir, 'controller-feishu-binding.json'))
    await bindingStore.bind({ chatId: NEW_CHAT, profile: PROFILE, source: 'manual', now: NOW })

    const store = new NotificationStore(notificationFile)
    const report = await migrateControllerFeishuNotificationTargets({
      notificationStore: store,
      bindingStore,
      profile: PROFILE,
    })
    assert.equal(report.changed, true)
    assert.equal(report.pending, 2)

    const migrated = await store.read()
    assert.equal(migrated.pending.length, 2, 'no waiting notification was dropped')
    assert.deepEqual(migrated.pending.map(entry => entry.stateVersion),
      ['completed:review-1', 'completed:review-2'])
    for (const entry of migrated.pending) {
      assert.equal(entry.chatId, NEW_CHAT)
      assert.equal(entry.threadId, undefined)
      assert.equal(entry.dueAt, '2026-12-30T03:10:00.000Z')
      assert.equal(entry.reason, undefined)
      assert.deepEqual(entry.event, completedEvent(entry.stateVersion))
    }

    const sent: NotifyTransportMessage[] = []
    const transport: NotifyTransport = {
      name: 'recording',
      async send(message) {
        sent.push(message)
        return { delivered: true }
      },
    }
    const operations = {
      async needsSend(key: NotificationKey, version: string): Promise<boolean> {
        return notificationNeedsSend(await store.read(), key, version)
      },
      async markSent(key: NotificationKey, version: string): Promise<boolean> {
        return await store.run(fresh => notificationMarkSent(fresh, key, version))
      },
    }
    const warn = (): void => undefined
    const sender = createNotificationSender({ store, operations, transport, language: 'en', warn })
    const policy = createNotificationPolicy({
      store,
      operations,
      sender,
      now: () => Date.parse('2026-12-30T04:00:00.000Z'),
      warn,
    })

    const tick = await policy.tick({ now: Date.parse('2026-12-30T04:00:00.000Z') })
    assert.equal(tick.pending, 0)
    assert.equal(sent.length, 1, 'exactly one message goes out for the unsent version')
    assert.equal(sent[0]?.chatId, NEW_CHAT, 'the pending notification is sent to the bound p2p')
    assert.equal(sent[0]?.threadId, undefined)
    assert.match(sent[0]?.text ?? '', /Delivered\./u)
    assert.equal(sent[0]?.text.includes('review-1'), false)

    const after = await store.read()
    assert.equal(after.pending.length, 0)
    assert.equal(after.lastSent[dedupeKey(completedKey(NEW_CHAT))], 'completed:review-2')
    assert.equal(notificationNeedsSend(after, completedKey(NEW_CHAT), 'completed:review-2'), false)
  })
})

test('cardActions stay with the old main-bot chat and are never copied to the new bot', () => {
  const state = seedState()
  state.cardActions.act_old_card = cardAction()
  const before = JSON.parse(JSON.stringify(state.cardActions))

  migrateNotificationStateToControllerP2p(state, NEW_CHAT)

  assert.deepEqual(state.cardActions, before)
  assert.equal(state.cardActions.act_old_card?.chatId, OLD_CHAT)
  assert.equal(state.cardActions.act_old_card?.threadId, OLD_THREAD)
  assert.equal(Object.values(state.cardActions).some(action => action.chatId === NEW_CHAT), false)
})

test('collapses duplicate subscriptions that collapse onto the same target tuple, keeping a canonical target record', () => {
  const state = seedState()
  state.subscriptions = [
    { chatId: OLD_CHAT, threadId: OLD_THREAD, workspace: WORKSPACE, feature: FEATURE, by: 'human', at: '2026-01-01T00:00:00.000Z' },
    { chatId: NEW_CHAT, workspace: WORKSPACE, feature: FEATURE, by: 'human', at: NOW },
    { chatId: 'oc_another_old_chat', threadId: 'om_other_thread', workspace: WORKSPACE, feature: FEATURE, by: 'human', at: NOW },
  ]

  const result = migrateNotificationStateToControllerP2p(state, NEW_CHAT)

  assert.equal(result.changed, true)
  assert.equal(result.consolidatedSubscriptions, 2)
  assert.deepEqual(state.subscriptions, [
    { chatId: NEW_CHAT, workspace: WORKSPACE, feature: FEATURE, by: 'human', at: NOW },
  ])
  assert.equal(migrateNotificationStateToControllerP2p(state, NEW_CHAT).changed, false)
})

test('leaves unknown lastSent keys, buckets, feature switches and the switch value untouched', () => {
  const state = seedState()
  state.lastSent['not-a-dedupe-key'] = 'opaque'
  state.bucket[OLD_CHAT] = { tokens: 0, updatedAt: NOW }
  state.featureSwitches = [{ workspace: WORKSPACE, feature: FEATURE, enabled: false }]

  migrateNotificationStateToControllerP2p(state, NEW_CHAT)

  assert.equal(state.lastSent['not-a-dedupe-key'], 'opaque')
  assert.deepEqual(state.bucket, { [OLD_CHAT]: { tokens: 0, updatedAt: NOW } })
  assert.deepEqual(state.featureSwitches, [{ workspace: WORKSPACE, feature: FEATURE, enabled: false }])
  assert.equal(state.workspaceSwitches[0]?.enabled, true)
})
