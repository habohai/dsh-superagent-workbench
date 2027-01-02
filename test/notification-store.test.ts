import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  NotificationError,
  NotificationStore,
  NOTIFY_EVENT_KINDS,
  NOTIFY_FEATURE_SWITCH_DEFAULT,
  NOTIFY_WORKSPACE_SWITCH_DEFAULT,
  clearFeatureNotifications,
  dedupeKey,
  emptyNotificationState,
  featureSwitchEnabled,
  findLatestNotificationDecisionCard,
  findNotificationCardAction,
  findNotificationDecisionCards,
  findPreviousNotificationDecisionCard,
  findSubscription,
  isNotificationDecisionCardAnswered,
  matchingNotificationTargets,
  notificationEnabled,
  notificationMarkSent,
  notificationNeedsSend,
  notificationStatePath,
  notificationTargets,
  parseDedupeKey,
  recordNotificationCardActions,
  recordNotificationDecisionCard,
  setFeatureSwitch,
  setWorkspaceSwitch,
  subscribe,
  unsubscribe,
  workspaceSwitchEnabled,
} from '../src/notification-store.js'
import type {
  NotificationCardActionRecord,
  NotificationDecisionCardRecord,
  NotificationKey,
  NotificationState,
  PendingNotification,
} from '../src/notification-store.js'

const WORKSPACE = '/workspace/notify-store'
const CHAT = 'oc_notify_store'
const NOW = '2026-12-21T12:00:00.000Z'

async function withStateFile<T>(run: (file: string, store: NotificationStore) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'notification-store-'))
  const file = join(directory, 'notifications.json')
  try {
    return await run(file, new NotificationStore(file))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function key(overrides: Partial<NotificationKey> = {}): NotificationKey {
  return {
    chatId: CHAT,
    workspace: WORKSPACE,
    feature: 'demo',
    eventKind: 'run.completed',
    ...overrides,
  }
}

function pending(feature: string, overrides: Partial<PendingNotification> = {}): PendingNotification {
  return {
    chatId: CHAT,
    workspace: WORKSPACE,
    feature,
    eventKind: 'run.completed',
    stateVersion: 'version-1',
    createdAt: NOW,
    dueAt: NOW,
    ...overrides,
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

function sortSubscriptions(state: NotificationState): NotificationState {
  return {
    ...state,
    subscriptions: [...state.subscriptions].sort((left, right) => `${left.feature}:${left.threadId ?? ''}`
      .localeCompare(`${right.feature}:${right.threadId ?? ''}`)),
  }
}

test('the state file lives in the plugin data directory and an empty state is default-off', async () => {
  const path = notificationStatePath()
  assert.match(path, /dsh-superagent-workbench[\\/]notifications\.json$/)
  assert.deepEqual(emptyNotificationState(), {
    version: 1,
    subscriptions: [],
    workspaceSwitches: [],
    featureSwitches: [],
    lastSent: {},
    bucket: {},
    pending: [],
    cardActions: {},
    decisionCards: [],
  })
  await withStateFile(async (file, store) => {
    assert.deepEqual(await store.read(), emptyNotificationState(), 'a missing file reads as the default-off state')
    assert.equal(await exists(file), false, 'reading never creates the file')
  })
})

test('the workspace switch defaults off, feature switches default on, and effective = workspace AND feature', () => {
  const state = emptyNotificationState()
  assert.equal(NOTIFY_WORKSPACE_SWITCH_DEFAULT, false)
  assert.equal(NOTIFY_FEATURE_SWITCH_DEFAULT, true)
  assert.equal(workspaceSwitchEnabled(state, WORKSPACE), false)
  assert.equal(featureSwitchEnabled(state, WORKSPACE, 'brand-new-feature'), true,
    'a new feature with no stored switch is on by default')
  assert.equal(notificationEnabled(state, WORKSPACE, 'brand-new-feature'), false,
    'the default-off workspace switch keeps a default-on feature suppressed')

  subscribe(state, { chatId: CHAT, workspace: WORKSPACE, feature: 'demo', by: 'human', at: NOW })
  assert.equal(notificationNeedsSend(state, key(), 'v1'), false,
    'a subscription record alone does not turn notifications on')

  setWorkspaceSwitch(state, { workspace: WORKSPACE, enabled: true, chatId: CHAT, threadId: 'om_topic' })
  assert.equal(notificationEnabled(state, WORKSPACE, 'demo'), true)
  assert.equal(notificationEnabled(state, WORKSPACE, 'brand-new-feature'), true,
    'with the workspace switch on, every feature (including a new one) is on by default')
  assert.equal(notificationNeedsSend(state, key(), 'v1'), true)

  setFeatureSwitch(state, { workspace: WORKSPACE, feature: 'demo', enabled: false })
  assert.equal(featureSwitchEnabled(state, WORKSPACE, 'demo'), false)
  assert.equal(notificationEnabled(state, WORKSPACE, 'demo'), false)
  assert.equal(notificationNeedsSend(state, key(), 'v1'), false,
    'a feature switch off suppresses even with the workspace switch on')
  assert.equal(notificationTargets(state, WORKSPACE, 'demo').length, 0)
  assert.equal(notificationEnabled(state, WORKSPACE, 'brand-new-feature'), true,
    'another feature keeps its own default-on switch')

  setFeatureSwitch(state, { workspace: WORKSPACE, feature: 'demo', enabled: true })
  setWorkspaceSwitch(state, { workspace: WORKSPACE, enabled: false })
  assert.equal(notificationEnabled(state, WORKSPACE, 'demo'), false)
  assert.equal(notificationNeedsSend(state, key(), 'v1'), false,
    'turning the workspace switch off suppresses every feature')
})

test('notifications.json persists every state section and two consecutive writes lose nothing', async () => {
  await withStateFile(async (file, store) => {
    await store.run(state => subscribe(state, {
      chatId: CHAT,
      threadId: 'om_topic',
      workspace: WORKSPACE,
      feature: 'alpha',
      by: 'human',
      at: NOW,
    }))
    const first = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    assert.equal(first.version, 1)
    assert.deepEqual(Object.keys(first).sort(), [
      'bucket',
      'cardActions',
      'decisionCards',
      'featureSwitches',
      'lastSent',
      'pending',
      'subscriptions',
      'version',
      'workspaceSwitches',
    ])
    assert.deepEqual(first.workspaceSwitches, [])
    assert.deepEqual(first.featureSwitches, [])
    assert.equal((first.subscriptions as unknown[]).length, 1)
    assert.deepEqual(first.lastSent, {})
    assert.deepEqual(first.bucket, {})
    assert.deepEqual(first.pending, [])
    assert.deepEqual(first.decisionCards, [])
    assert.deepEqual((first.subscriptions as Array<Record<string, unknown>>)[0], {
      chatId: CHAT,
      threadId: 'om_topic',
      workspace: WORKSPACE,
      feature: 'alpha',
      by: 'human',
      at: NOW,
    })

    await store.run(state => subscribe(state, {
      chatId: CHAT,
      workspace: WORKSPACE,
      feature: 'beta',
      by: 'human',
      at: NOW,
    }))
    const second = await store.read()
    assert.deepEqual(second.subscriptions.map(subscription => subscription.feature).sort(), ['alpha', 'beta'])
    assert.deepEqual(second.subscriptions.find(entry => entry.feature === 'alpha')?.threadId, 'om_topic')
  })
})

test('workspace and feature switches persist across reads and keep their targets', async () => {
  await withStateFile(async (_file, store) => {
    await store.run((state) => {
      setWorkspaceSwitch(state, { workspace: WORKSPACE, enabled: true, chatId: CHAT, threadId: 'om_topic' })
      setFeatureSwitch(state, { workspace: WORKSPACE, feature: 'alpha', enabled: false })
    })
    const reloaded = await new NotificationStore(store.path()).read()
    const workspaceSwitch = reloaded.workspaceSwitches.find(entry => entry.workspace === WORKSPACE)
    assert.deepEqual(workspaceSwitch, {
      workspace: WORKSPACE,
      enabled: true,
      chatId: CHAT,
      threadId: 'om_topic',
    })
    assert.deepEqual(reloaded.featureSwitches, [{ workspace: WORKSPACE, feature: 'alpha', enabled: false }])
    assert.equal(workspaceSwitchEnabled(reloaded, WORKSPACE), true)
    assert.equal(featureSwitchEnabled(reloaded, WORKSPACE, 'alpha'), false)
    assert.equal(featureSwitchEnabled(reloaded, WORKSPACE, 'never-written'), true)
  })
})

test('concurrent writes are serialized so no subscription is lost', async () => {
  await withStateFile(async (file, store) => {
    const features = Array.from({ length: 12 }, (_, index) => `feature-${String(index).padStart(2, '0')}`)
    await Promise.all(features.map(feature => store.run(state => subscribe(state, {
      chatId: CHAT,
      workspace: WORKSPACE,
      feature,
      by: 'human',
      at: NOW,
    }))))
    const state = await new NotificationStore(file).read()
    assert.deepEqual(state.subscriptions.map(subscription => subscription.feature).sort(), features)
  })
})

test('a failing mutation leaves the previous file byte-identical', async () => {
  await withStateFile(async (file, store) => {
    await store.run(state => subscribe(state, {
      chatId: CHAT,
      workspace: WORKSPACE,
      feature: 'stable',
      by: 'human',
      at: NOW,
    }))
    const before = await readFile(file, 'utf8')
    await assert.rejects(store.run((state) => {
      state.subscriptions.push({
        chatId: CHAT,
        workspace: WORKSPACE,
        feature: 'dropped',
        by: 'human',
        at: NOW,
      })
      throw new Error('mutation failed')
    }), /mutation failed/)
    assert.equal(await readFile(file, 'utf8'), before, 'the half-applied state was never written')
  })
})

test('a non-human subscription is refused with a readable reason before anything is written', async () => {
  await withStateFile(async (file, store) => {
    const state = emptyNotificationState()
    assert.throws(() => subscribe(state, {
      chatId: CHAT,
      workspace: WORKSPACE,
      feature: 'demo',
      by: 'agent',
      at: NOW,
    }), (error: unknown) => {
      assert.ok(error instanceof NotificationError)
      assert.equal(error.code, 'notify-non-human-source')
      assert.match(error.message, /only be created by a human/i)
      assert.match(error.message, /agent/)
      return true
    })
    assert.deepEqual(state.subscriptions, [], 'the refused write left in-memory state untouched')

    await assert.rejects(store.run(current => subscribe(current, {
      chatId: CHAT,
      workspace: WORKSPACE,
      feature: 'demo',
      by: 'agent',
      at: NOW,
    })), /only be created by a human/i)
    assert.equal(await exists(file), false, 'the refused subscription created no file')
  })
})

test('re-subscribing the same tuple is idempotent and keeps the original time', async () => {
  await withStateFile(async (_file, store) => {
    const first = await store.run(state => subscribe(state, {
      chatId: CHAT,
      workspace: WORKSPACE,
      feature: 'demo',
      by: 'human',
      at: NOW,
    }))
    const second = await store.run(state => subscribe(state, {
      chatId: CHAT,
      workspace: WORKSPACE,
      feature: 'demo',
      by: 'human',
      at: '2027-01-01T00:00:00.000Z',
    }))
    assert.equal(first.created, true)
    assert.equal(second.created, false)
    assert.equal(second.subscription.at, NOW)
    assert.equal((await store.read()).subscriptions.length, 1)
  })
})

test('unsubscribe removes exactly one (chat, thread, workspace, feature) tuple', async () => {
  await withStateFile(async (_file, store) => {
    await store.run(async (state) => {
      for (const [threadId, feature] of [['om_one', 'demo'], ['om_two', 'demo'], [undefined, 'other']] as const) {
        subscribe(state, {
          chatId: CHAT,
          ...(threadId === undefined ? {} : { threadId }),
          workspace: WORKSPACE,
          feature,
          by: 'human',
          at: NOW,
        })
      }
    })
    const removed = await store.run(state => unsubscribe(state, {
      chatId: CHAT,
      threadId: 'om_one',
      workspace: WORKSPACE,
      feature: 'demo',
    }))
    assert.equal(removed?.threadId, 'om_one')
    const state = await store.read()
    assert.deepEqual(
      state.subscriptions.map(subscription => `${subscription.feature}:${subscription.threadId ?? '-'}`).sort(),
      ['demo:om_two', 'other:-'],
    )
    assert.equal(findSubscription(state, {
      chatId: CHAT,
      threadId: 'om_one',
      workspace: WORKSPACE,
      feature: 'demo',
    }), undefined)
  })
})

test('needsSend is false with no subscription and records no send side effect', async () => {
  await withStateFile(async (file, store) => {
    assert.equal(notificationNeedsSend(emptyNotificationState(), key(), 'v1'), false)
    assert.equal(await exists(file), false, 'the unsubscribed decision is read-only')
    assert.equal(await store.run(state => notificationMarkSent(state, key(), 'v1')), false,
      'markSent refuses an unsubscribed event instead of inventing history')
    const state = await store.read()
    assert.deepEqual(state.lastSent, {})
    assert.equal(notificationNeedsSend(state, key(), 'v1'), false)
  })
})

test('the same state version is suppressed, a changed version re-enables, and both survive a restart', async () => {
  await withStateFile(async (file, store) => {
    await store.run(state => subscribe(state, {
      chatId: CHAT,
      workspace: WORKSPACE,
      feature: 'demo',
      by: 'human',
      at: NOW,
    }))
    await store.run(state => setWorkspaceSwitch(state, { workspace: WORKSPACE, enabled: true }))
    const workspaceKey = key()
    assert.equal(notificationNeedsSend((await store.read()), workspaceKey, 'run-1'), true,
      'a subscribed event with a fresh version needs a send')
    assert.equal(await store.run(state => notificationMarkSent(state, workspaceKey, 'run-1')), true)

    const afterSend = await store.read()
    assert.equal(notificationNeedsSend(afterSend, workspaceKey, 'run-1'), false,
      'the same version is not re-sent')
    assert.equal(notificationNeedsSend(afterSend, workspaceKey, 'run-2'), true,
      'a changed version re-enables the send')

    const restarted = new NotificationStore(file)
    const reloaded = await restarted.read()
    assert.equal(notificationNeedsSend(reloaded, workspaceKey, 'run-1'), false,
      'the dedupe conclusion survives a simulated restart')
    assert.equal(notificationNeedsSend(reloaded, workspaceKey, 'run-2'), true)

    await restarted.run(state => notificationMarkSent(state, workspaceKey, 'run-2'))
    const restartedAgain = new NotificationStore(file)
    assert.equal(notificationNeedsSend(await restartedAgain.read(), workspaceKey, 'run-2'), false)
    assert.equal(notificationNeedsSend(await restartedAgain.read(), workspaceKey, 'run-3'), true)
  })
})

test('a full history of sent versions keeps the latest and does not grow per event kind', async () => {
  await withStateFile(async (_file, store) => {
    await store.run((state) => {
      subscribe(state, {
        chatId: CHAT,
        workspace: WORKSPACE,
        feature: 'demo',
        by: 'human',
        at: NOW,
      })
      setWorkspaceSwitch(state, { workspace: WORKSPACE, enabled: true })
    })
    await store.run(async (state) => {
      for (const eventKind of NOTIFY_EVENT_KINDS) {
        notificationMarkSent(state, key({ eventKind }), `version:${eventKind}`)
      }
    })
    const state = await store.read()
    assert.equal(Object.keys(state.lastSent).length, NOTIFY_EVENT_KINDS.length,
      'one dedupe slot per (chat, workspace, feature, event kind)')
    for (const eventKind of NOTIFY_EVENT_KINDS) {
      assert.equal(state.lastSent[dedupeKey(key({ eventKind }))], `version:${eventKind}`)
    }
  })
})

test('the dedupe key is the spec four-tuple and ignores the thread', () => {
  assert.equal(dedupeKey(key()), dedupeKey(key({ threadId: 'om_topic' })))
  assert.notEqual(dedupeKey(key()), dedupeKey(key({ feature: 'other' })))
  assert.notEqual(dedupeKey(key()), dedupeKey(key({ eventKind: 'run.orchestrator-failed' })))
  const decoded = parseDedupeKey(dedupeKey(key({ eventKind: 'run.needs-human' })))
  assert.deepEqual(decoded, {
    chatId: CHAT,
    workspace: WORKSPACE,
    feature: 'demo',
    eventKind: 'run.needs-human',
  })
  assert.equal(parseDedupeKey('not-json'), undefined)
  assert.equal(parseDedupeKey(JSON.stringify(['chat'])), undefined)
})

test('run.orchestrator-failed is a recognised kind with its own dedupe slot', async () => {
  await withStateFile(async (_file, store) => {
    await store.run((state) => {
      subscribe(state, {
        chatId: CHAT,
        workspace: WORKSPACE,
        feature: 'demo',
        by: 'human',
        at: NOW,
      })
      setWorkspaceSwitch(state, { workspace: WORKSPACE, enabled: true })
    })
    const version = 'orchestrator-failed:model-error:2026-12-22T10:00:00.000Z'
    await store.run((state) => {
      notificationMarkSent(state, key({ eventKind: 'run.completed' }), 'completed:review-4')
      notificationMarkSent(state, key({ eventKind: 'run.orchestrator-failed' }), version)
    })
    const state = await store.read()
    assert.equal(notificationNeedsSend(state, key({ eventKind: 'run.orchestrator-failed' }), version), false)
    assert.equal(
      notificationNeedsSend(state, key({ eventKind: 'run.orchestrator-failed' }), 'orchestrator-failed:model-error:2026-12-22T11:00:00.000Z'),
      true,
      'a newer orchestrator-failure record notifies again',
    )
    assert.equal(
      notificationNeedsSend(state, key({ eventKind: 'run.completed' }), version),
      true,
      'run.completed and run.orchestrator-failed do not share a dedupe slot',
    )
    const decoded = parseDedupeKey(dedupeKey(key({ eventKind: 'run.orchestrator-failed' })))
    assert.equal(decoded?.eventKind, 'run.orchestrator-failed')
  })
})

test('matching targets are selected by chat and feature regardless of thread, but only when both switches are on', () => {
  const state = emptyNotificationState()
  subscribe(state, { chatId: CHAT, threadId: 'om_one', workspace: WORKSPACE, feature: 'demo', by: 'human', at: NOW })
  subscribe(state, { chatId: CHAT, threadId: 'om_two', workspace: WORKSPACE, feature: 'demo', by: 'human', at: NOW })
  subscribe(state, { chatId: 'oc_other', workspace: WORKSPACE, feature: 'demo', by: 'human', at: NOW })
  subscribe(state, { chatId: CHAT, workspace: WORKSPACE, feature: 'other', by: 'human', at: NOW })
  assert.equal(matchingNotificationTargets(state, key()).length, 0,
    'the default-off workspace switch hides every target')
  setWorkspaceSwitch(state, { workspace: WORKSPACE, enabled: true })
  assert.equal(matchingNotificationTargets(state, key()).length, 1,
    'one chat is one target, so its several threads are not several recipients')
  assert.equal(matchingNotificationTargets(state, key({ threadId: 'om_one' })).length, 1,
    'the first target of the chat is the one delivery uses')
  assert.equal(matchingNotificationTargets(state, key({ threadId: 'om_two' })).length, 0,
    'a later thread of the same chat is deduped out')
  assert.equal(matchingNotificationTargets(state, key({ feature: 'missing' })).length, 0)
  setFeatureSwitch(state, { workspace: WORKSPACE, feature: 'demo', enabled: false })
  assert.equal(matchingNotificationTargets(state, key()).length, 0,
    'a feature switch off hides its targets even with the workspace switch on')
})

test('a workspace switch target reaches a default-on feature without any subscription record', () => {
  const state = emptyNotificationState()
  setWorkspaceSwitch(state, { workspace: WORKSPACE, enabled: true, chatId: 'oc_workspace_target', threadId: 'om_topic' })
  const targets = notificationTargets(state, WORKSPACE, 'brand-new-feature')
  assert.deepEqual(targets, [{
    chatId: 'oc_workspace_target',
    threadId: 'om_topic',
    workspace: WORKSPACE,
    feature: 'brand-new-feature',
  }])
  assert.equal(notificationNeedsSend(state, key({ chatId: 'oc_workspace_target', threadId: 'om_topic', feature: 'brand-new-feature' }), 'v1'), true)
  setFeatureSwitch(state, { workspace: WORKSPACE, feature: 'brand-new-feature', enabled: false })
  assert.deepEqual(notificationTargets(state, WORKSPACE, 'brand-new-feature'), [])
})

test('an empty state version is refused instead of suppressing or resending blindly', () => {
  assert.throws(() => notificationNeedsSend(emptyNotificationState(), key(), ''), (error: unknown) => {
    assert.ok(error instanceof NotificationError)
    assert.equal(error.code, 'notify-invalid-version')
    return true
  })
})

test('a malformed state file is a readable error, not a silent reset', async () => {
  await withStateFile(async (file) => {
    await writeFile(file, '{not json', 'utf8')
    await assert.rejects(new NotificationStore(file).read(), (error: unknown) => {
      assert.ok(error instanceof NotificationError)
      assert.equal(error.code, 'notify-state-invalid')
      assert.match(error.message, /not valid JSON/)
      return true
    })
    await writeFile(file, `${JSON.stringify({ version: 1, subscriptions: [{}] })}\n`, 'utf8')
    await assert.rejects(new NotificationStore(file).read(), /unsupported shape/)
  })
})

test('a sorted snapshot of the state is stable across reads', async () => {
  await withStateFile(async (_file, store) => {
    await store.run(async (state) => {
      subscribe(state, { chatId: CHAT, workspace: WORKSPACE, feature: 'zeta', by: 'human', at: NOW })
      subscribe(state, { chatId: CHAT, workspace: WORKSPACE, feature: 'alpha', by: 'human', at: NOW })
    })
    const first = sortSubscriptions(await store.read())
    const second = sortSubscriptions(await store.read())
    assert.deepEqual(first, second)
  })
})

test('clearFeatureNotifications drops the feature\'s targets, pending entries and switch override only', async () => {
  await withStateFile(async (_file, store) => {
    await store.run((state) => {
      subscribe(state, { chatId: CHAT, threadId: 'om_one', workspace: WORKSPACE, feature: 'demo', by: 'human', at: NOW })
      subscribe(state, { chatId: CHAT, threadId: 'om_two', workspace: WORKSPACE, feature: 'demo', by: 'human', at: NOW })
      subscribe(state, { chatId: 'oc_other_chat', workspace: WORKSPACE, feature: 'demo', by: 'human', at: NOW })
      subscribe(state, { chatId: CHAT, workspace: WORKSPACE, feature: 'other', by: 'human', at: NOW })
      subscribe(state, { chatId: CHAT, workspace: '/workspace/other', feature: 'demo', by: 'human', at: NOW })
      setWorkspaceSwitch(state, { workspace: WORKSPACE, enabled: true })
      setWorkspaceSwitch(state, { workspace: '/workspace/other', enabled: true })
      setFeatureSwitch(state, { workspace: WORKSPACE, feature: 'demo', enabled: false })
      setFeatureSwitch(state, { workspace: WORKSPACE, feature: 'other', enabled: false })
      setFeatureSwitch(state, { workspace: '/workspace/other', feature: 'demo', enabled: false })
      state.lastSent[dedupeKey(key())] = 'version-1'
      state.bucket[CHAT] = { tokens: 3, updatedAt: NOW }
      state.pending.push(
        pending('demo', { threadId: 'om_one' }),
        pending('demo', { chatId: 'oc_other_chat', reason: 'quiet-hours' }),
        pending('other'),
        pending('demo', { workspace: '/workspace/other' }),
      )
    })

    const removed = await store.run(state => clearFeatureNotifications(state, WORKSPACE, 'demo'))
    assert.deepEqual(
      removed.removedSubscriptions.map(subscription => `${subscription.chatId}:${subscription.threadId ?? ''}`).sort(),
      [`${CHAT}:om_one`, `${CHAT}:om_two`, 'oc_other_chat:'],
      'every chat and thread subscribed to the archived feature is removed',
    )
    assert.equal(removed.removedPending, 2)

    const state = await store.read()
    assert.deepEqual(
      state.subscriptions.map(subscription => `${subscription.workspace}/${subscription.feature}`),
      [`${WORKSPACE}/other`, '/workspace/other/demo'],
      'another feature and another workspace keep their subscriptions',
    )
    assert.deepEqual(
      state.pending.map(entry => `${entry.workspace}/${entry.feature}/${entry.chatId}`),
      [`${WORKSPACE}/other/${CHAT}`, `/workspace/other/demo/${CHAT}`],
      'another feature and another workspace keep their pending entries',
    )
    assert.equal(state.lastSent[dedupeKey(key())], 'version-1', 'the dedupe memory is left alone')
    assert.deepEqual(state.bucket[CHAT], { tokens: 3, updatedAt: NOW }, 'the per-chat bucket is left alone')
    assert.deepEqual(
      state.featureSwitches.map(entry => `${entry.workspace}/${entry.feature}`).sort(),
      [`${WORKSPACE}/other`, '/workspace/other/demo'].sort(),
      'the archived feature switch override is dropped; other features and workspaces keep theirs',
    )
    assert.equal(workspaceSwitchEnabled(state, WORKSPACE), true,
      'the workspace master switch is left alone')

    const again = await store.run(state => clearFeatureNotifications(state, WORKSPACE, 'demo'))
    assert.deepEqual(again.removedSubscriptions, [])
    assert.equal(again.removedPending, 0, 'clearing an already-clear feature is a zero-count no-op')
  })
})


/* -------------------------------------------------------------------------- */
/* needs-human card action mappings (needs-human-notifications/06)           */
/* -------------------------------------------------------------------------- */

function cardRecord(overrides: Partial<NotificationCardActionRecord> = {}): NotificationCardActionRecord {
  return {
    actionId: 'nh_0123456789abcdef0123456789abcdef',
    workspace: WORKSPACE,
    feature: 'demo',
    eventKind: 'run.needs-human',
    stateVersion: 'needs-human:01-first@blocked#1',
    chatId: CHAT,
    threadId: 'omt_topic',
    itemKey: 'ticket:01-first',
    itemKind: 'ticket',
    ticketId: '01-first',
    itemLabel: '01-first',
    title: '[Superagent needs a human] demo',
    language: 'en',
    choiceLabels: { act: 'Act on the suggestion', decline: 'Decline', hold: 'Hold' },
    choiceSemantics: {
      act: 'the complete act semantics',
      decline: 'the complete decline semantics',
      hold: 'the complete hold semantics',
    },
    createdAt: NOW,
    expiresAt: '2027-01-28T12:00:00.000Z',
    ...overrides,
  }
}

test('card action mappings persist across reads and a missing legacy section reads as empty', async () => {
  await withStateFile(async (file, store) => {
    assert.deepEqual((await store.read()).cardActions, {}, 'a missing file has no card mappings')
    const record = cardRecord()
    await store.run((state) => {
      assert.equal(recordNotificationCardActions(state, [record]), 1)
      assert.equal(findNotificationCardAction(state, record.actionId)?.feature, 'demo')
    })
    const reloaded = await new NotificationStore(file).read()
    assert.deepEqual(reloaded.cardActions[record.actionId], record)

    // A legacy state file without the cardActions section still reads.
    await writeFile(file, JSON.stringify({
      version: 1,
      subscriptions: [],
      workspaceSwitches: [],
      featureSwitches: [],
      lastSent: {},
      bucket: {},
      pending: [],
    }), 'utf8')
    const legacy = await new NotificationStore(file).read()
    assert.deepEqual(legacy.cardActions, {})
  })
})

test('a consumed card action mapping is never overwritten by a later record of the same button', async () => {
  await withStateFile(async (_file, store) => {
    const record = cardRecord()
    await store.run((state) => {
      recordNotificationCardActions(state, [record])
      state.cardActions[record.actionId].consumed = {
        eventId: 'evt-1',
        choice: 'act',
        operatorId: 'ou_operator_1',
        at: NOW,
        injected: true,
        cardUpdated: true,
      }
    })
    await store.run((state) => {
      assert.equal(recordNotificationCardActions(state, [cardRecord({ title: 'a re-rendered title' })]), 0)
      assert.equal(state.cardActions[record.actionId].consumed?.eventId, 'evt-1')
      assert.equal(state.cardActions[record.actionId].title, record.title)
    })
  })
})

test('the "see details" payload of a decision card round-trips and survives a re-send', async () => {
  await withStateFile(async (file, store) => {
    const record = cardRecord({
      itemKind: 'human-decision',
      itemKey: 'decision:hd-aaa',
      itemLabel: 'Choose the write scope',
      title: 'Choose the write scope',
      choiceLabels: { act: '按建议办', decline: '我有其他想法', hold: '先放着' },
      detail: {
        label: '看详情',
        requestId: 'hd-aaa',
        version: 1,
        task: 'demo/03-decide',
        title: 'Choose the write scope',
        whyNow: 'The write scope is too narrow.',
        recommendation: 'Widen the write scope and rerun the ticket.',
        howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
        sends: [{ eventId: 'evt-detail-1', at: NOW, sent: true }],
      },
    })
    delete record.ticketId
    await store.run((state) => {
      assert.equal(recordNotificationCardActions(state, [record]), 1)
    })
    const reloaded = await new NotificationStore(file).read()
    assert.deepEqual(reloaded.cardActions[record.actionId], record)
    const detail = reloaded.cardActions[record.actionId].detail
    assert.equal(detail?.task, 'demo/03-decide')
    assert.equal(detail?.version, 1)
    assert.equal(detail?.sends?.[0].sent, true)

    // A detail send is durable: re-recording the same button must not erase it.
    await store.run((state) => {
      assert.equal(recordNotificationCardActions(state, [cardRecord({
        itemKind: 'human-decision',
        itemKey: 'decision:hd-aaa',
        detail: { ...record.detail!, sends: [] },
      })]), 0)
      assert.equal(state.cardActions[record.actionId].detail?.sends?.length, 1)
    })
  })
})

test('a ticket-less conversation detail payload round-trips without inventing a ticket', async () => {
  await withStateFile(async (file, store) => {
    const record = cardRecord({
      itemKind: 'human-decision',
      itemKey: 'decision:hd-conv',
      itemLabel: 'Open a separate repair ticket?',
      title: 'Open a separate repair ticket?',
      choiceLabels: { act: '按建议办', decline: '我有其他想法', hold: '先放着' },
      detail: {
        label: '看详情',
        requestId: 'hd-conv',
        version: 1,
        title: 'Open a separate repair ticket?',
        whyNow: 'The repair would touch the integration script.',
        recommendation: 'Open one repair ticket.',
        howToReply: 'Reply 1 to open it / 2 to skip it.',
      },
    })
    delete record.ticketId
    await store.run((state) => {
      assert.equal(recordNotificationCardActions(state, [record]), 1)
    })
    const reloaded = await new NotificationStore(file).read()
    assert.deepEqual(reloaded.cardActions[record.actionId], record)
    assert.equal(reloaded.cardActions[record.actionId].detail?.task, undefined)

    // A ticket number that is present must still be a non-empty string.
    await assert.rejects(async () => {
      await store.run((state) => {
        recordNotificationCardActions(state, [{
          ...record,
          actionId: 'nh_ticketless_bad_task',
          detail: { ...record.detail!, task: '' },
        }])
      })
      await new NotificationStore(file).read()
    }, (error: unknown) => error instanceof NotificationError
      && error.code === 'notify-state-invalid'
      && /detail\.task/u.test(error.message))
  })
})

test('a malformed detail payload is a readable state error, not a silent drop', async () => {
  await withStateFile(async (file, store) => {
    const record = cardRecord({
      itemKind: 'human-decision',
      detail: { label: 'See details', requestId: 'hd-aaa' } as unknown as NotificationCardActionRecord['detail'],
    })
    await store.run((state) => {
      recordNotificationCardActions(state, [record])
    })
    await assert.rejects(async () => await new NotificationStore(file).read(), (error: unknown) => {
      assert.equal((error as NotificationError).code, 'notify-state-invalid')
      assert.match((error as Error).message, /cardActions.*detail/u)
      return true
    })

    const badVersion = cardRecord({
      itemKind: 'human-decision',
      detail: {
        label: 'See details',
        requestId: 'hd-aaa',
        task: 'demo/03-decide',
        title: 'Choose the write scope',
        whyNow: 'why',
        recommendation: 'recommendation',
        howToReply: 'how',
        version: 0,
      },
    })
    await writeFile(file, JSON.stringify({
      version: 1,
      subscriptions: [],
      workspaceSwitches: [],
      featureSwitches: [],
      lastSent: {},
      bucket: {},
      pending: [],
      cardActions: { [badVersion.actionId]: badVersion },
    }), 'utf8')
    await assert.rejects(async () => await new NotificationStore(file).read(), (error: unknown) => {
      assert.equal((error as NotificationError).code, 'notify-state-invalid')
      assert.match((error as Error).message, /detail\.version/u)
      return true
    })
  })
})

test('a malformed cardActions section is a readable state error, not a silent reset', async () => {
  await withStateFile(async (file, store) => {
    await writeFile(file, JSON.stringify({
      version: 1,
      subscriptions: [],
      workspaceSwitches: [],
      featureSwitches: [],
      lastSent: {},
      bucket: {},
      pending: [],
      cardActions: { nh_bad: { actionId: 'nh_other' } },
    }), 'utf8')
    await assert.rejects(async () => await store.read(), (error: unknown) => {
      assert.equal((error as NotificationError).code, 'notify-state-invalid')
      assert.match((error as Error).message, /cardActions/u)
      return true
    })
  })
})

test('an optional itemKey splits one event kind into per-item dedupe slots', async () => {
  const plain = key({ eventKind: 'run.needs-human' })
  const first = key({ eventKind: 'run.needs-human', itemKey: 'decision:hd-aaa' })
  const second = key({ eventKind: 'run.needs-human', itemKey: 'decision:hd-bbb' })
  assert.notEqual(dedupeKey(first), dedupeKey(plain),
    'a per-item slot never collides with the kind-wide slot')
  assert.notEqual(dedupeKey(first), dedupeKey(second))
  assert.deepEqual(parseDedupeKey(dedupeKey(first)), {
    chatId: CHAT,
    workspace: WORKSPACE,
    feature: 'demo',
    eventKind: 'run.needs-human',
    itemKey: 'decision:hd-aaa',
  })
  const decoded = parseDedupeKey(dedupeKey(plain))
  assert.equal(decoded?.itemKey, undefined, 'a four-tuple key keeps its old meaning')
  assert.equal(dedupeKey(first), JSON.stringify([
    CHAT, WORKSPACE, 'demo', 'run.needs-human', 'decision:hd-aaa',
  ]))

  await withStateFile(async (_file, store) => {
    await store.run((state) => {
      subscribe(state, { chatId: CHAT, workspace: WORKSPACE, feature: 'demo', by: 'human', at: NOW })
      setWorkspaceSwitch(state, { workspace: WORKSPACE, enabled: true })
    })
    await store.run(state => notificationMarkSent(state, first, 'needs-human:hd-aaa@v1'))
    const state = await store.read()
    assert.equal(notificationNeedsSend(state, first, 'needs-human:hd-aaa@v1'), false)
    assert.equal(notificationNeedsSend(state, second, 'needs-human:hd-bbb@v1'), true,
      'another request still needs its own send')
    await store.run(state => notificationMarkSent(state, second, 'needs-human:hd-bbb@v1'))
    const both = await store.read()
    assert.equal(notificationNeedsSend(both, first, 'needs-human:hd-aaa@v1'), false,
      'the second request did not overwrite the first slot')
    assert.equal(notificationNeedsSend(both, legacyKeyForSameChat(), 'needs-human:any'), true,
      'the kind-wide slot stays independent and unused')
  })
})

/** The kind-wide needs-human slot, which a per-item write must not touch. */
function legacyKeyForSameChat(): NotificationKey {
  return key({ eventKind: 'run.needs-human' })
}

test('a pending major repair request keeps its written text and its own dedupe slot across a restart', async () => {
  await withStateFile(async (file, store) => {
    const event = {
      kind: 'run.needs-human' as const,
      workspace: WORKSPACE,
      feature: 'demo',
      stateVersion: 'needs-human:repair:rr-aaa@v1',
      itemKey: 'repair:rr-aaa',
      tickets: [],
      majorRepair: {
        id: 'rr-aaa',
        version: 1,
        task: 'demo/06',
        title: 'Allow the extra write scope',
        decide: 'May this repair touch code outside the ticket write scope?',
        whyNow: 'Without it the rerun is refused again.',
        recommendation: 'Widen this one scope, then let the Domain Lead close it.',
        howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
      },
    }
    await store.run((state) => {
      setWorkspaceSwitch(state, { workspace: WORKSPACE, enabled: true })
      subscribe(state, { chatId: CHAT, workspace: WORKSPACE, feature: 'demo', by: 'human', at: NOW })
      state.pending.push(pending('demo', {
        eventKind: 'run.needs-human',
        stateVersion: event.stateVersion,
        reason: 'quiet-hours',
        dueAt: '2026-12-22T00:00:00.000Z',
        event,
      }))
    })

    // A fresh store is a simulated Host restart: the captured event survives
    // with the written block, so the morning digest still renders it.
    const restarted = new NotificationStore(file)
    const reread = await restarted.read()
    assert.equal(reread.pending.length, 1)
    assert.deepEqual(reread.pending[0].event?.majorRepair, event.majorRepair)
    assert.equal(reread.pending[0].reason, 'quiet-hours')

    const repairKey = key({ eventKind: 'run.needs-human', itemKey: 'repair:rr-aaa' })
    assert.equal(notificationNeedsSend(reread, repairKey, event.stateVersion), true)
    assert.equal(
      notificationNeedsSend(reread, key({ eventKind: 'run.needs-human', itemKey: 'decision:hd-aaa' }), event.stateVersion),
      true,
      'the repair slot and a decision slot are separate dedupe keys',
    )
    await restarted.run((state) => {
      notificationMarkSent(state, repairKey, event.stateVersion)
    })
    const after = await restarted.read()
    assert.equal(notificationNeedsSend(after, repairKey, event.stateVersion), false)
    assert.equal(notificationNeedsSend(after, key({ eventKind: 'run.needs-human' }), event.stateVersion), true,
      'a key without the item slot is untouched')
    assert.deepEqual(parseDedupeKey(dedupeKey(repairKey))?.itemKey, 'repair:rr-aaa')
  })
})

test('an authorization request gets its own dedupe slot and keeps no ticket id', async () => {
  await withStateFile(async (file, store) => {
    const key: NotificationKey = { chatId: CHAT, workspace: WORKSPACE, feature: 'demo', eventKind: 'run.needs-human' }
    const decisionKey = dedupeKey(key)
    assert.equal(decisionKey, dedupeKey(key), 'the key is the four-tuple plus the event kind')
    // The item key (one slot per request) is applied by the sender; the store's
    // dedupe value is the state version, so two requests cannot collide when
    // they have different versions.
    await store.run(state => {
      subscribe(state, { chatId: CHAT, workspace: WORKSPACE, feature: 'demo', by: 'human', at: NOW })
      setWorkspaceSwitch(state, { workspace: WORKSPACE, enabled: true, chatId: CHAT })
      assert.equal(notificationNeedsSend(state, key, 'needs-human:hd-auth@v1'), true)
      notificationMarkSent(state, key, 'needs-human:hd-auth@v1')
    })
    const reopened = await new NotificationStore(file).read()
    assert.equal(notificationNeedsSend(reopened, key, 'needs-human:hd-auth@v1'), false,
      'the same request and version is suppressed across a restart')
    assert.equal(notificationNeedsSend(reopened, key, 'needs-human:hd-auth@v2'), true,
      'a rewritten request is a new version and is sent once')

    // The card's "see details" payload of an authorization request names the
    // synthetic task id and the feature scope, never a fabricated ticket.
    const record = cardRecord({
      itemKind: 'human-decision',
      itemKey: 'decision:hd-auth',
      itemLabel: 'Run authorization needed',
      title: 'Run authorization needed',
      stateVersion: 'needs-human:hd-auth@v1',
      choiceLabels: { act: 'Act on the suggestion', decline: 'I have another idea', hold: 'Leave it for now' },
      detail: {
        label: 'See details',
        requestId: 'hd-auth',
        version: 1,
        task: 'demo',
        title: 'Run authorization needed',
        whyNow: 'The work is ready, but no run authorization covers it.',
        recommendation: 'Authorize one run so the ready work can start.',
        howToReply: 'Tap "Act on the suggestion" to agree.',
        sends: [],
      },
    })
    delete record.ticketId
    await store.run((state) => {
      assert.equal(recordNotificationCardActions(state, [record]), 1)
    })
    const withCard = await new NotificationStore(file).read()
    assert.equal(withCard.cardActions[record.actionId].detail?.requestId, 'hd-auth')
    assert.equal(withCard.cardActions[record.actionId].detail?.task, 'demo',
      'an authorization detail names the feature scope, not a fake ticket number')
  })
})

test('a pending run.lifecycle milestone with its captured event survives a store restart', async () => {
  await withStateFile(async (file, store) => {
    const event = {
      kind: 'run.lifecycle' as const,
      workspace: WORKSPACE,
      feature: 'demo',
      stateVersion: 'run-lifecycle:grant:grant-run-1:started',
      itemKey: 'run-lifecycle:grant:grant-run-1:started',
      tickets: [],
      lifecycle: { phase: 'started' as const },
    }
    await store.run((state) => {
      subscribe(state, { chatId: CHAT, workspace: WORKSPACE, feature: 'demo', by: 'human', at: NOW })
      setWorkspaceSwitch(state, { workspace: WORKSPACE, enabled: true })
      state.pending.push(pending('demo', {
        eventKind: 'run.lifecycle',
        stateVersion: event.stateVersion,
        reason: 'coalesce-window',
        event,
      }))
    })
    const restarted = await new NotificationStore(file).read()
    assert.equal(restarted.pending.length, 1)
    assert.equal(restarted.pending[0].eventKind, 'run.lifecycle')
    assert.deepEqual(restarted.pending[0].event, event)

    // The new kind is part of the dedupe closed set and keeps its own slot.
    await store.run(state => notificationMarkSent(state, key({ eventKind: 'run.lifecycle', itemKey: event.itemKey }), event.stateVersion))
    const after = await new NotificationStore(file).read()
    assert.equal(Object.values(after.lastSent)[0], event.stateVersion)
    assert.equal(notificationNeedsSend(after, key({ eventKind: 'run.lifecycle', itemKey: event.itemKey }), event.stateVersion), false)
  })
})

/** One delivered written-decision main-card record with a full sent snapshot. */
function decisionRecord(overrides: Partial<NotificationDecisionCardRecord> = {}): NotificationDecisionCardRecord {
  return {
    messageId: 'om_decision_card_1',
    actionId: 'nh_decision_main_1',
    sentAt: NOW,
    snapshot: {
      decisionId: 'hd-aaa',
      decisionVersion: 1,
      stateVersion: 'needs-human:hd-aaa@v1',
      workspace: WORKSPACE,
      feature: 'demo',
      chatId: CHAT,
      threadId: 'om_topic',
      requirementName: '登录改造',
      title: 'Should the write scope be widened?',
      decide: 'Allow src/outside-scope.ts?',
      whyNow: 'The ticket stopped because the write scope is too narrow.',
      recommendation: 'Widen the write scope and rerun the ticket.',
      howToReply: 'Reply in the conversation if you want another option.',
      options: [
        { id: 'widen', label: 'Widen this one scope', role: 'act', consequence: 'The rerun can touch that file.', sourceRef: 'scope-1' },
        { id: 'keep', label: 'Keep the scope', role: 'hold', consequence: 'The ticket stays stopped.' },
      ],
      recommendedOptionId: 'widen',
    },
    ...overrides,
  }
}

test('a delivered decision card persists its message id and full sent snapshot across a restart', async () => {
  await withStateFile(async (file, store) => {
    const record = decisionRecord()
    await store.run((state) => {
      assert.deepEqual(recordNotificationDecisionCard(state, record), record)
    })
    const persisted = JSON.parse(await readFile(file, 'utf8')) as { decisionCards: Array<Record<string, unknown>> }
    assert.equal(persisted.decisionCards.length, 1)
    assert.equal('answered' in persisted.decisionCards[0], false, 'no duplicate answered state is stored on the decision record')
    assert.equal('consumed' in persisted.decisionCards[0], false, 'consumption stays on the card action record')

    const reloaded = await new NotificationStore(file).read()
    assert.deepEqual(reloaded.decisionCards, [record])
    const stored = reloaded.decisionCards[0]
    assert.equal(stored.messageId, 'om_decision_card_1')
    assert.equal(stored.snapshot.decisionId, 'hd-aaa')
    assert.equal(stored.snapshot.decisionVersion, 1)
    assert.equal(stored.snapshot.stateVersion, 'needs-human:hd-aaa@v1')
    assert.equal(stored.snapshot.chatId, CHAT)
    assert.equal(stored.snapshot.threadId, 'om_topic')
    assert.equal(stored.snapshot.requirementName, '登录改造')
    assert.equal(stored.snapshot.title, 'Should the write scope be widened?')
    assert.equal(stored.snapshot.decide, 'Allow src/outside-scope.ts?')
    assert.equal(stored.snapshot.whyNow, 'The ticket stopped because the write scope is too narrow.')
    assert.equal(stored.snapshot.recommendation, 'Widen the write scope and rerun the ticket.')
    assert.equal(stored.snapshot.howToReply, 'Reply in the conversation if you want another option.')
    assert.deepEqual(stored.snapshot.options?.map(option => [option.id, option.label, option.role, option.consequence]), [
      ['widen', 'Widen this one scope', 'act', 'The rerun can touch that file.'],
      ['keep', 'Keep the scope', 'hold', 'The ticket stays stopped.'],
    ])
    assert.equal(stored.snapshot.options?.[0].sourceRef, 'scope-1', 'option extras are preserved')
    assert.equal(stored.snapshot.recommendedOptionId, 'widen')
  })
})

test('old state files and old card records keep reading; snapshots without options stay without them', async () => {
  await withStateFile(async (file, store) => {
    const oldCard = cardRecord({
      itemKind: 'human-decision',
      itemKey: 'decision:hd-old',
      itemLabel: 'Old question',
      title: 'Old question',
      choiceLabels: { act: '按建议办', decline: '我有其他想法', hold: '先放着' },
      detail: {
        label: '看详情',
        requestId: 'hd-old',
        version: 1,
        title: 'Old question',
        whyNow: 'Old reason.',
        recommendation: 'Old recommendation.',
        howToReply: 'Old reply hint.',
      },
    })
    // A pre-ticket state file: no decisionCards section at all, a live card action record and no new fields.
    await writeFile(file, JSON.stringify({
      version: 1,
      subscriptions: [],
      workspaceSwitches: [],
      featureSwitches: [],
      lastSent: {},
      bucket: {},
      pending: [],
      cardActions: { [oldCard.actionId]: oldCard },
    }), 'utf8')
    const legacy = await store.read()
    assert.deepEqual(legacy.decisionCards, [])
    assert.deepEqual(legacy.cardActions[oldCard.actionId], oldCard)
    assert.equal(isNotificationDecisionCardAnswered(legacy, oldCard.actionId), false)

    // A delivered record without structured options keeps them absent rather than inventing any.
    const plain = decisionRecord({ messageId: 'om_plain', actionId: 'nh_plain' })
    const snapshot = { ...plain.snapshot }
    delete snapshot.options
    delete snapshot.recommendedOptionId
    delete snapshot.requirementName
    const withoutExtras = { ...plain, snapshot }
    await store.run((state) => {
      recordNotificationDecisionCard(state, withoutExtras)
    })
    const reloaded = await new NotificationStore(file).read()
    const stored = reloaded.decisionCards[0].snapshot
    assert.equal('options' in stored, false, 'absent options are not fabricated')
    assert.equal('recommendedOptionId' in stored, false, 'absent recommendation is not fabricated')
    assert.equal('requirementName' in stored, false, 'absent readable requirement name is not invented')
    assert.deepEqual(reloaded.cardActions[oldCard.actionId], oldCard, 'old card records are untouched')
  })
})

test('sent versions append, the previous card and its snapshot stay usable, and targets are queried independently', async () => {
  await withStateFile(async (file, store) => {
    const first = decisionRecord()
    const otherChat = decisionRecord({
      messageId: 'om_other_chat',
      actionId: 'nh_other_chat',
      snapshot: { ...first.snapshot, chatId: 'oc_another_chat', stateVersion: 'needs-human:hd-aaa@v1', title: 'Another chat question' },
    })
    const second = decisionRecord({
      messageId: 'om_decision_card_2',
      actionId: 'nh_decision_main_2',
      snapshot: {
        ...first.snapshot,
        decisionVersion: 2,
        stateVersion: 'needs-human:hd-aaa@v2',
        title: 'Should the write scope be widened now?',
        whyNow: 'A second ticket also needs that file.',
        options: [
          { id: 'widen', label: 'Widen the scope', role: 'act' },
          { id: 'stop', label: 'Leave it stopped', role: 'hold' },
        ],
      },
    })
    const unrelated = decisionRecord({
      messageId: 'om_other_decision',
      actionId: 'nh_other_decision',
      snapshot: { ...first.snapshot, decisionId: 'hd-bbb', stateVersion: 'needs-human:hd-bbb@v1', title: 'Other decision' },
    })
    await store.run((state) => {
      recordNotificationDecisionCard(state, first)
      recordNotificationDecisionCard(state, otherChat)
      recordNotificationDecisionCard(state, second)
      recordNotificationDecisionCard(state, unrelated)
    })
    assert.deepEqual((await store.read()).decisionCards.map(record => record.messageId), [
      'om_decision_card_1', 'om_other_chat', 'om_decision_card_2', 'om_other_decision',
    ], 'a new version appends instead of overwriting the older snapshot')

    const reloaded = await new NotificationStore(file).read()
    const query = { workspace: WORKSPACE, feature: 'demo', decisionId: 'hd-aaa', chatId: CHAT, threadId: 'om_topic' }
    assert.deepEqual(findNotificationDecisionCards(reloaded, query).map(record => record.messageId), ['om_decision_card_1', 'om_decision_card_2'])
    assert.equal(findLatestNotificationDecisionCard(reloaded, query)?.messageId, 'om_decision_card_2')
    const previous = findPreviousNotificationDecisionCard(reloaded, query)
    assert.equal(previous?.messageId, 'om_decision_card_1', 'the previous card can still be updated by its own message id')
    assert.equal(previous?.actionId, 'nh_decision_main_1')
    assert.equal(previous?.snapshot.decisionVersion, 1, 'the old snapshot still describes what the old card showed')
    assert.equal(previous?.snapshot.title, first.snapshot.title)
    assert.equal(previous?.snapshot.options?.[0].label, 'Widen this one scope')

    const otherChatQuery = { workspace: WORKSPACE, feature: 'demo', decisionId: 'hd-aaa', chatId: 'oc_another_chat' }
    assert.deepEqual(findNotificationDecisionCards(reloaded, otherChatQuery).map(record => record.messageId), ['om_other_chat'])
    assert.equal(findPreviousNotificationDecisionCard(reloaded, otherChatQuery), undefined, 'another chat has only its own card')
    assert.equal(findLatestNotificationDecisionCard(reloaded, { decisionId: 'hd-bbb' })?.messageId, 'om_other_decision')
    assert.equal(findPreviousNotificationDecisionCard(reloaded, { decisionId: 'hd-bbb' }), undefined)
    assert.equal(findLatestNotificationDecisionCard(reloaded, { decisionId: 'hd-missing' }), undefined)
    assert.equal(findNotificationDecisionCards(reloaded, { messageId: 'om_decision_card_2' })[0].snapshot.decisionVersion, 2)
    assert.equal(findNotificationDecisionCards(reloaded, { actionId: 'nh_other_decision' }).length, 1)
    assert.equal(findNotificationDecisionCards(reloaded, { stateVersion: 'needs-human:hd-aaa@v2' })[0].messageId, 'om_decision_card_2')
    assert.equal(findNotificationDecisionCards(reloaded, { workspace: WORKSPACE, feature: 'other' }).length, 0)
  })
})

test('refreshing the same message id replaces its snapshot in place and keeps one record', async () => {
  await withStateFile(async (file, store) => {
    const original = decisionRecord()
    await store.run((state) => {
      recordNotificationDecisionCard(state, original)
      recordNotificationDecisionCard(state, decisionRecord({
        messageId: 'om_later',
        actionId: 'nh_later',
        snapshot: { ...original.snapshot, decisionId: 'hd-bbb', stateVersion: 'needs-human:hd-bbb@v1' },
      }))
    })
    const refreshed = decisionRecord({
      sentAt: '2026-12-22T09:00:00.000Z',
      snapshot: {
        ...original.snapshot,
        decisionVersion: 2,
        stateVersion: 'needs-human:hd-aaa@v2',
        decide: 'A clarified supporting line.',
        whyNow: 'The reason now explains the smaller scope.',
        recommendation: 'Widen only the single missing file.',
        howToReply: 'Reply in the conversation if this is still unclear.',
      },
    })
    await store.run((state) => {
      recordNotificationDecisionCard(state, refreshed)
    })
    const reloaded = await new NotificationStore(file).read()
    assert.deepEqual(reloaded.decisionCards.map(record => record.messageId), ['om_decision_card_1', 'om_later'])
    const stored = findLatestNotificationDecisionCard(reloaded, { decisionId: 'hd-aaa' })
    assert.deepEqual(stored, refreshed)
    assert.equal(stored?.actionId, original.actionId, 'the refreshed card keeps the same actionId')
    assert.equal(stored?.snapshot.decisionVersion, 2)
    assert.equal(findPreviousNotificationDecisionCard(reloaded, { decisionId: 'hd-aaa' }), undefined,
      'a refreshed card is still the one card of its decision')
  })
})

test('an answered decision card is derived from the existing consumed card action, not a new record field', async () => {
  await withStateFile(async (file, store) => {
    const record = decisionRecord()
    const action = cardRecord({
      actionId: record.actionId,
      workspace: record.snapshot.workspace,
      feature: record.snapshot.feature,
      stateVersion: record.snapshot.stateVersion,
      chatId: record.snapshot.chatId,
      threadId: record.snapshot.threadId,
      itemKind: 'human-decision',
      itemKey: 'decision:hd-aaa',
      itemLabel: record.snapshot.title,
      title: record.snapshot.title,
      choiceLabels: { act: '按建议办', decline: '我有其他想法', hold: '先放着' },
      detail: {
        label: '看详情',
        requestId: 'hd-aaa',
        version: 1,
        title: record.snapshot.title,
        whyNow: record.snapshot.whyNow,
        recommendation: record.snapshot.recommendation,
        howToReply: record.snapshot.howToReply,
      },
    })
    await store.run((state) => {
      recordNotificationCardActions(state, [action])
      recordNotificationDecisionCard(state, record)
      assert.equal(isNotificationDecisionCardAnswered(state, record), false)
    })
    await store.run((state) => {
      state.cardActions[action.actionId].consumed = {
        eventId: 'evt-answer-1',
        choice: 'act',
        operatorId: 'ou_operator_1',
        at: NOW,
        injected: true,
        cardUpdated: false,
      }
    })
    const answered = await store.read()
    assert.equal(isNotificationDecisionCardAnswered(answered, answered.decisionCards[0]), true)
    assert.equal(isNotificationDecisionCardAnswered(answered, action.actionId), true)
    const raw = JSON.parse(await readFile(file, 'utf8')) as { decisionCards: Array<Record<string, unknown>> }
    assert.equal('answered' in raw.decisionCards[0], false)
    assert.equal(raw.decisionCards[0].snapshot !== undefined, true)
  })
})

test('a malformed decisionCards section is a readable state error, not a silent reset', async () => {
  await withStateFile(async (file, store) => {
    const writeState = async (decisionCards: unknown): Promise<void> => {
      await writeFile(file, JSON.stringify({
        version: 1,
        subscriptions: [],
        workspaceSwitches: [],
        featureSwitches: [],
        lastSent: {},
        bucket: {},
        pending: [],
        cardActions: {},
        decisionCards,
      }), 'utf8')
    }
    const expectInvalid = async (pattern: RegExp): Promise<void> => {
      await assert.rejects(async () => await new NotificationStore(file).read(), (error: unknown) => {
        assert.equal((error as NotificationError).code, 'notify-state-invalid')
        assert.match((error as Error).message, pattern)
        return true
      })
    }
    const valid = decisionRecord()
    await writeState({})
    await expectInvalid(/decisionCards must be an array/u)

    const missingMessageId = { ...valid }
    delete (missingMessageId as { messageId?: string }).messageId
    await writeState([missingMessageId])
    await expectInvalid(/decisionCards\[0\]\.messageId/u)

    await writeState([valid, valid])
    await expectInvalid(/duplicates another delivered card/u)

    await writeState([{ ...valid, actionId: '' }])
    await expectInvalid(/decisionCards\[0\]\.actionId/u)

    await writeState([{ ...valid, snapshot: { ...valid.snapshot, decisionVersion: 0 } }])
    await expectInvalid(/snapshot\.decisionVersion/u)

    const missingTitle = { ...valid.snapshot }
    delete (missingTitle as { title?: string }).title
    await writeState([{ ...valid, snapshot: missingTitle }])
    await expectInvalid(/snapshot\.title/u)

    await writeState([{ ...valid, snapshot: { ...valid.snapshot, options: 'widen' } }])
    await expectInvalid(/snapshot\.options/u)

    await writeState([{
      ...valid,
      snapshot: {
        ...valid.snapshot,
        options: [{ id: 'widen', label: 'Widen', role: 'retry' }],
      },
    }])
    await expectInvalid(/snapshot\.options\[0\]\.role/u)

    await writeState([{
      ...valid,
      snapshot: {
        ...valid.snapshot,
        options: [
          { id: 'same', label: 'First', role: 'act' },
          { id: 'same', label: 'Second', role: 'hold' },
        ],
      },
    }])
    await expectInvalid(/snapshot\.options\[1\]\.id must be unique/u)

    await writeState([{ ...valid, snapshot: { ...valid.snapshot, recommendedOptionId: 'missing' } }])
    await expectInvalid(/snapshot\.recommendedOptionId/u)

    // Once a valid file is back, the same store instance reads normally again.
    await writeState([valid])
    assert.equal((await store.read()).decisionCards.length, 1)
  })
})
