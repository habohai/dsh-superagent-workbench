/**
 * Real Host acceptance for controller-feishu-channel/02.
 *
 * A Host started with a usable Workbench-owned controller Feishu binding (and
 * the matching dedicated-bot profile configured) migrates the stored
 * notification targets to the binding's p2p at plugin startup: subscriptions
 * and workspace-switch chat / thread targets are rewritten, the feature /
 * workspace switch values stay, the old `lastSent` dedupe slot is re-keyed and
 * a pending notification follows the target. A second start on the migrated
 * home is a byte-level no-op. With an explicit unbind or with no dedicated
 * bot profile configured the stored notification data is untouched; old
 * main-bot cardActions are left behind rather than copied to the new bot.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openRealHost } from './helpers/host.mjs'

const PROFILE = 'free-bot'
const NEW_CHAT = 'oc_host_dedicated_p2p'
const OLD_CHAT = 'oc_host_old_main_bot_p2p'
const OLD_THREAD = 'om_host_old_thread'
const FEATURE = 'demo'
const NOW = '2026-12-30T03:00:00.000Z'

/** The dedupe key shape `dedupeKey()` produces for a run.completed event. */
function completedKey(chatId, workspace) {
  return JSON.stringify([chatId, workspace, FEATURE, 'run.completed'])
}

function cardAction(workspace) {
  return {
    actionId: 'act_old_card',
    workspace,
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

function legacyNotificationState(workspace) {
  return {
    version: 1,
    subscriptions: [{
      chatId: OLD_CHAT,
      threadId: OLD_THREAD,
      workspace,
      feature: FEATURE,
      by: 'human',
      at: NOW,
    }],
    workspaceSwitches: [
      { workspace, enabled: true, chatId: OLD_CHAT, threadId: OLD_THREAD },
      { workspace: `${workspace}-other`, enabled: true },
    ],
    featureSwitches: [{ workspace, feature: FEATURE, enabled: false }],
    lastSent: { [completedKey(OLD_CHAT, workspace)]: 'completed:review-1' },
    bucket: {},
    pending: [{
      chatId: OLD_CHAT,
      threadId: OLD_THREAD,
      workspace,
      feature: FEATURE,
      eventKind: 'run.completed',
      stateVersion: 'completed:review-2',
      createdAt: NOW,
      // Far in the future so no policy tick flushes it during the assertion.
      dueAt: '2099-01-01T00:00:00.000Z',
      event: {
        kind: 'run.completed',
        workspace,
        feature: FEATURE,
        stateVersion: 'completed:review-2',
        tickets: [],
        review: { verdict: 'pass', cycle: 1 },
        delivery: { title: 'Done', summary: 'Delivered.' },
      },
    }],
    cardActions: { act_old_card: cardAction(workspace) },
  }
}

async function seedHome(label, binding) {
  const home = await mkdtemp(join(tmpdir(), `controller-feishu-migration-${label}-`))
  const workspace = join(home, 'workspace')
  await mkdir(workspace, { recursive: true })
  const dataDir = join(home, 'data', 'dsh-superagent-workbench')
  await mkdir(dataDir, { recursive: true })
  const notificationFile = join(dataDir, 'notifications.json')
  await writeFile(notificationFile, `${JSON.stringify(legacyNotificationState(workspace), null, 2)}\n`, 'utf8')
  const bindingFile = join(dataDir, 'controller-feishu-binding.json')
  if (binding === 'bound') {
    await writeFile(bindingFile, JSON.stringify({
      version: 1,
      role: 'controller',
      status: 'bound',
      binding: {
        kind: 'p2p',
        conversation: { chatId: NEW_CHAT },
        profile: PROFILE,
        source: 'manual',
        boundAt: NOW,
      },
    }), 'utf8')
  } else if (binding === 'unbound') {
    await writeFile(bindingFile, JSON.stringify({
      version: 1,
      role: 'controller',
      status: 'unbound',
      unboundAt: NOW,
    }), 'utf8')
  }
  return { home, workspace, dataDir, notificationFile, bindingFile }
}

/** Boot the real Host with the dedicated-bot profile configured. */
async function bootHost(home, profile = PROFILE, keepHome = false) {
  return openRealHost({
    bundle: true,
    home,
    keepHome,
    extraPatch: `- id: superagent-workbench
  config:
    notify:
      larkCli:
        transport: lark-cli
        profile: ${JSON.stringify(profile)}
        chatAllowlist:
          - ${NEW_CHAT}
`,
  })
}

test('a real Host startup migrates old notification targets to the bound controller p2p exactly once', async () => {
  const fixture = await seedHome('startup', 'bound')
  const originalCardActions = legacyNotificationState(fixture.workspace).cardActions
  let host = await bootHost(fixture.home, PROFILE, true)
  try {
    const migrated = JSON.parse(await readFile(fixture.notificationFile, 'utf8'))
    assert.deepEqual(migrated.subscriptions, [{
      chatId: NEW_CHAT,
      workspace: fixture.workspace,
      feature: FEATURE,
      by: 'human',
      at: NOW,
    }])
    assert.deepEqual(migrated.workspaceSwitches, [
      { workspace: fixture.workspace, enabled: true, chatId: NEW_CHAT },
      { workspace: `${fixture.workspace}-other`, enabled: true },
    ])
    assert.deepEqual(migrated.featureSwitches,
      [{ workspace: fixture.workspace, feature: FEATURE, enabled: false }],
      'the feature override and effective judgement are preserved')
    assert.equal(migrated.lastSent[completedKey(NEW_CHAT, fixture.workspace)], 'completed:review-1')
    assert.equal(migrated.lastSent[completedKey(OLD_CHAT, fixture.workspace)], undefined,
      'the old chat dedupe slot is re-keyed, not duplicated')
    assert.equal(migrated.pending.length, 1, 'the waiting notification survives the target migration')
    assert.equal(migrated.pending[0].chatId, NEW_CHAT)
    assert.equal(migrated.pending[0].threadId, undefined)
    assert.equal(migrated.pending[0].stateVersion, 'completed:review-2')
    assert.equal(migrated.pending[0].dueAt, '2099-01-01T00:00:00.000Z')
    assert.equal(migrated.pending[0].event.delivery.summary, 'Delivered.')
    assert.deepEqual(migrated.cardActions, originalCardActions,
      'old main-bot cardActions are left where they were, never copied to the new bot')
    assert.equal(Object.values(migrated.cardActions).some(action => action.chatId === NEW_CHAT), false)

    const afterFirst = await readFile(fixture.notificationFile, 'utf8')
    await host.close()

    // Restart on the same home: the migrated state is already at the binding
    // p2p, so the startup migration must not change or rewrite anything.
    host = await bootHost(fixture.home, PROFILE, true)
    assert.equal(await readFile(fixture.notificationFile, 'utf8'), afterFirst,
      'a repeated startup leaves the migrated notification state unchanged')
  } finally {
    await host.close()
    await rm(fixture.home, { recursive: true, force: true })
  }
})

test('an explicitly unbound dedicated-bot state leaves the notification data untouched on Host startup', async () => {
  const fixture = await seedHome('unbound', 'unbound')
  const original = await readFile(fixture.notificationFile, 'utf8')
  const host = await bootHost(fixture.home, PROFILE)
  try {
    assert.equal(await readFile(fixture.notificationFile, 'utf8'), original,
      'no bound p2p means no notification target migration')
  } finally {
    await host.close()
    await rm(fixture.home, { recursive: true, force: true })
  }
})

test('without a dedicated-bot profile configured the notification data is untouched even with a stored binding', async () => {
  const fixture = await seedHome('no-profile', 'bound')
  const original = await readFile(fixture.notificationFile, 'utf8')
  const host = await bootHost(fixture.home, '')
  try {
    assert.equal(await readFile(fixture.notificationFile, 'utf8'), original,
      'an empty profile never runs the target migration')
  } finally {
    await host.close()
    await rm(fixture.home, { recursive: true, force: true })
  }
})
