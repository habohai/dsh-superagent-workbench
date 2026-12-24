import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { FiberState } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import {
  configuredFeishuGateway,
  createFeishuConversationDirectory,
  createMemoryConversationDirectory,
} from '../src/conversation-directory.js'
import type {
  ConversationBinding,
  ConversationDirectory,
  MemoryConversationDirectory,
} from '../src/conversation-directory.js'
import { createNotifyOperations, NOTIFY_OPERATIONS_SERVICE_NAME, NotifyOperationError } from '../src/notify-operations.js'
import type { NotifyOperations } from '../src/notify-operations.js'
import { NotificationStore, notificationStatePath, subscribe } from '../src/notification-store.js'
import type { NotificationKey, PendingNotification } from '../src/notification-store.js'
import {
  NOTIFY_TOOL_ACTIONS,
  NOTIFY_TOOL_NAME,
  registerNotifyTools,
} from '../src/notification-tools.js'
import { createWorkspaceOperations } from '../src/workspace-operations.js'
import type { WorkspaceOperations } from '../src/workspace-operations.js'
import { readPanelNotifyStatus } from '../src/workspace-read-route.js'
import { WorkspaceStore, workspaceStatePath } from '../src/workspace-store.js'

const SESSION = 'main-session'
const CHAT = 'oc_demo_chat'
const THREAD = 'om_demo_topic'
const FEATURE = 'demo'
const NOW_MS = Date.parse('2026-12-21T12:00:00.000Z')
const NOW = new Date(NOW_MS).toISOString()

interface Harness {
  directory: MemoryConversationDirectory
  store: NotificationStore
  operations: NotifyOperations
  workspace: string
  file: string
  subscriptions: () => Promise<Awaited<ReturnType<NotificationStore['read']>>>
  enableWorkspace: (enabled?: boolean) => Promise<void>
}

/**
 * A real temporary Workspace (features are real `.scratch/<feature>`
 * directories), a real file-backed store, and a memory binding directory.
 */
async function harness(
  options: {
    language?: 'zh' | 'en'
    bindings?: readonly ConversationBinding[]
    controllerSessionId?: string | (() => string | undefined | Promise<string | undefined>)
  } = {},
): Promise<Harness & { close: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'notify-operations-'))
  const workspace = join(root, 'workspace')
  const file = join(root, 'notifications.json')
  await mkdir(join(workspace, '.scratch', FEATURE), { recursive: true })
  await mkdir(join(workspace, '.scratch', 'other'), { recursive: true })
  const directory = createMemoryConversationDirectory(options.bindings ?? [{
    conversation: { chatId: CHAT, threadId: THREAD },
    sessionId: SESSION,
  }])
  const store = new NotificationStore(file)
  const operations = createNotifyOperations({
    store,
    directory,
    language: options.language ?? 'en',
    now: () => NOW_MS,
    ...(options.controllerSessionId === undefined ? {} : { controllerSessionId: options.controllerSessionId }),
  })
  return {
    directory,
    store,
    operations,
    workspace,
    file,
    subscriptions: async () => store.read(),
    enableWorkspace: async (enabled = true) => {
      await operations.setWorkspaceSwitch({ sessionId: SESSION, workspace, enabled, by: 'human' })
    },
    close: async () => {
      await rm(root, { recursive: true, force: true })
    },
  }
}

function key(overrides: Partial<NotificationKey> = {}): NotificationKey {
  return {
    chatId: CHAT,
    workspace: '/workspace/example',
    feature: FEATURE,
    eventKind: 'run.completed',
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

function refusalCode(error: unknown): string {
  assert.ok(error instanceof NotifyOperationError, `expected NotifyOperationError, got ${String(error)}`)
  return error.code
}

test('on records a human subscription for the Session\'s bound conversation', async () => {
  const fixture = await harness()
  try {
    const result = await fixture.operations.on({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
      by: 'human',
    })
    assert.equal(result.created, true)
    assert.equal(result.action, 'on')
    assert.match(result.message, /Notifications are on/)
    const subscription = result.subscription
    assert.deepEqual(subscription, {
      chatId: CHAT,
      threadId: THREAD,
      workspace: fixture.workspace,
      feature: FEATURE,
      by: 'human',
      at: NOW,
    })
    const state = await fixture.subscriptions()
    assert.deepEqual(state.subscriptions, [subscription])
    assert.deepEqual(state.lastSent, {}, 'subscribing records no send')
  } finally {
    await fixture.close()
  }
})

test('on refuses an unbound conversation with a readable reason and writes nothing', async () => {
  const fixture = await harness({ bindings: [] })
  try {
    await assert.rejects(fixture.operations.on({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
      by: 'human',
    }), (error: unknown) => {
      assert.equal(refusalCode(error), 'notify-conversation-unbound')
      assert.match((error as Error).message, /not bound to any conversation/i)
      return true
    })
    assert.equal(await exists(fixture.file), false, 'a refused subscription created no file')
  } finally {
    await fixture.close()
  }
})

test('on refuses a chat that is not bound to the calling Session', async () => {
  const fixture = await harness({
    bindings: [
      { conversation: { chatId: CHAT, threadId: THREAD }, sessionId: SESSION },
      { conversation: { chatId: 'oc_other_chat' }, sessionId: 'another-session' },
    ],
  })
  try {
    await assert.rejects(fixture.operations.on({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
      by: 'human',
      conversation: { chatId: 'oc_other_chat' },
    }), (error: unknown) => {
      assert.equal(refusalCode(error), 'notify-conversation-unbound')
      assert.match((error as Error).message, /not bound to Session/)
      assert.match((error as Error).message, /chat oc_demo_chat/)
      return true
    })
    assert.equal(await exists(fixture.file), false)
  } finally {
    await fixture.close()
  }
})

test('on refuses an agent source even when the arguments claim human', async () => {
  const fixture = await harness()
  try {
    await assert.rejects(fixture.operations.on({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
      by: 'human',
      callerOrigin: 'subagent',
    }), (error: unknown) => {
      assert.equal(refusalCode(error), 'notify-non-human-source')
      assert.match((error as Error).message, /only a human may create/i)
      assert.match((error as Error).message, /subagent Session/)
      return true
    })
    assert.equal(await exists(fixture.file), false, 'an agent cannot subscribe itself')

    await assert.rejects(fixture.operations.on({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
      by: 'agent',
    }), (error: unknown) => {
      assert.equal(refusalCode(error), 'notify-non-human-source')
      assert.match((error as Error).message, /source "agent"/)
      return true
    })
    assert.equal(await exists(fixture.file), false)
  } finally {
    await fixture.close()
  }
})

test('on refuses an unknown feature and lists the available ones', async () => {
  const fixture = await harness()
  try {
    await assert.rejects(fixture.operations.on({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: 'missing-feature',
      by: 'human',
    }), (error: unknown) => {
      assert.equal(refusalCode(error), 'notify-feature-not-found')
      assert.match((error as Error).message, /Existing features: demo, other/)
      return true
    })
    await assert.rejects(fixture.operations.on({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: '../escape',
      by: 'human',
    }), error => refusalCode(error) === 'notify-invalid-request')
  } finally {
    await fixture.close()
  }
})

test('status refuses an unknown feature with a readable feature-not-found reason and writes nothing', async () => {
  const fixture = await harness()
  try {
    await assert.rejects(fixture.operations.status({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: 'missing-feature',
    }), (error: unknown) => {
      assert.ok(error instanceof NotifyOperationError)
      assert.equal(error.code, 'notify-feature-not-found')
      assert.equal(error.details.feature, 'missing-feature')
      assert.equal(error.details.workspace, fixture.workspace)
      assert.deepEqual(error.details.available, ['demo', 'other'])
      assert.match(error.message, /Feature "missing-feature" was not found/)
      assert.match(error.message, /no \.scratch\/missing-feature directory/)
      assert.match(error.message, /Existing features: demo, other/)
      return true
    })
    assert.equal(await exists(fixture.file), false, 'a refused status read wrote no state')

    // An existing feature with no subscription still reads as a successful,
    // empty status: only the unknown-feature read path changed.
    const existing = await fixture.operations.status({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
    })
    assert.equal(existing.action, 'status')
    assert.deepEqual(existing.subscriptions, [])
    assert.match(existing.message, /Subscriptions: none/)
  } finally {
    await fixture.close()
  }
})

test('status localizes the unknown-feature reason to Chinese', async () => {
  const fixture = await harness({ language: 'zh' })
  try {
    await assert.rejects(fixture.operations.status({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: 'missing-feature',
    }), (error: unknown) => {
      assert.equal(refusalCode(error), 'notify-feature-not-found')
      assert.match((error as Error).message, /未找到 feature "missing-feature"/)
      assert.match((error as Error).message, /现有 feature：demo、other/)
      return true
    })
    assert.equal(await exists(fixture.file), false)
  } finally {
    await fixture.close()
  }
})

test('on with several bindings is ambiguous unless chatId selects one', async () => {
  const second: ConversationBinding = {
    conversation: { chatId: 'oc_second_chat' },
    sessionId: SESSION,
  }
  const fixture = await harness({
    bindings: [{ conversation: { chatId: CHAT, threadId: THREAD }, sessionId: SESSION }, second],
  })
  try {
    await assert.rejects(fixture.operations.on({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
      by: 'human',
    }), (error: unknown) => {
      assert.equal(refusalCode(error), 'notify-conversation-ambiguous')
      assert.match((error as Error).message, /chat oc_demo_chat thread om_demo_topic/)
      assert.match((error as Error).message, /chat oc_second_chat/)
      return true
    })
    const result = await fixture.operations.on({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
      by: 'human',
      conversation: { chatId: 'oc_second_chat' },
    })
    assert.equal(result.subscription.chatId, 'oc_second_chat')
    assert.equal(result.subscription.threadId, undefined)
  } finally {
    await fixture.close()
  }
})

test('off removes the feature\'s subscriptions and status reflects the result', async () => {
  const fixture = await harness({
    bindings: [
      { conversation: { chatId: CHAT, threadId: THREAD }, sessionId: SESSION },
      { conversation: { chatId: 'oc_second_chat' }, sessionId: SESSION },
    ],
  })
  try {
    for (const conversation of [{ chatId: CHAT, threadId: THREAD }, { chatId: 'oc_second_chat' }]) {
      await fixture.operations.on({
        sessionId: SESSION,
        workspace: fixture.workspace,
        feature: FEATURE,
        by: 'human',
        conversation,
      })
    }
    const before = await fixture.operations.status({ sessionId: SESSION, workspace: fixture.workspace })
    assert.equal(before.subscriptions.length, 2)

    const off = await fixture.operations.off({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
    })
    assert.equal(off.removed.length, 2)
    assert.equal(off.enabled, false)
    assert.match(off.message, /Turned off the feature switch/)
    assert.match(off.message, /removed 2 notification target/)
    const after = await fixture.operations.status({ sessionId: SESSION, workspace: fixture.workspace })
    assert.deepEqual(after.subscriptions, [])
    assert.match(after.message, /Subscriptions: none/)

    const again = await fixture.operations.off({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
    })
    assert.equal(again.removed.length, 0)
    assert.equal(again.changed, false)
    assert.match(again.message, /already off/)
  } finally {
    await fixture.close()
  }
})

test('off turns the whole feature switch off regardless of a supplied conversation', async () => {
  const fixture = await harness({
    bindings: [
      { conversation: { chatId: CHAT, threadId: THREAD }, sessionId: SESSION },
      { conversation: { chatId: 'oc_second_chat' }, sessionId: SESSION },
    ],
  })
  try {
    for (const conversation of [{ chatId: CHAT, threadId: THREAD }, { chatId: 'oc_second_chat' }]) {
      await fixture.operations.on({
        sessionId: SESSION,
        workspace: fixture.workspace,
        feature: FEATURE,
        by: 'human',
        conversation,
      })
    }
    const off = await fixture.operations.off({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
      conversation: { chatId: CHAT, threadId: THREAD },
    })
    assert.deepEqual(off.removed.map(subscription => subscription.chatId).sort(), [CHAT, 'oc_second_chat'].sort())
    const state = await fixture.subscriptions()
    assert.deepEqual(state.subscriptions, [])
    assert.equal(
      state.featureSwitches.find(entry => entry.workspace === fixture.workspace && entry.feature === FEATURE)?.enabled,
      false,
      'the per-feature switch is off (not a per-chat subset)',
    )
  } finally {
    await fixture.close()
  }
})

test('status reports the default-off workspace switch and every default-on feature switch', async () => {
  const fixture = await harness()
  try {
    const initial = await fixture.operations.status({ sessionId: SESSION, workspace: fixture.workspace })
    assert.equal(initial.workspaceSwitch, false, 'the workspace master switch defaults off')
    assert.deepEqual(initial.featureSwitches, [
      { feature: 'demo', enabled: true, effective: false },
      { feature: 'other', enabled: true, effective: false },
    ], 'every existing feature switch defaults on, but the workspace switch keeps it ineffective')
    assert.match(initial.message, /Workspace switch: off/)
    assert.match(initial.message, /Feature switches \(default on\): "demo" on \(effective off\), "other" on \(effective off\)/)
    assert.equal(await exists(fixture.file), false, 'a status read never creates the state file')
  } finally {
    await fixture.close()
  }
})

test('status hides archive-marked features, refuses their switches, and shows them again after unarchive', async () => {
  const fixture = await harness()
  try {
    const marker = join(fixture.workspace, '.scratch', 'other', '.archive.json')
    await writeFile(marker, '{"version":1}\n', 'utf8')
    const archived = await fixture.operations.status({ sessionId: SESSION, workspace: fixture.workspace })
    assert.deepEqual(archived.featureSwitches, [
      { feature: 'demo', enabled: true, effective: false },
    ], 'an archived feature is no longer a notification switch row')
    assert.equal(archived.message.includes('"other"'), false)
    await assert.rejects(fixture.operations.on({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: 'other',
      by: 'human',
    }), (error: unknown) => {
      assert.equal(refusalCode(error), 'notify-feature-not-found')
      assert.match((error as Error).message, /archived/)
      return true
    })
    await rm(marker)
    const restored = await fixture.operations.status({ sessionId: SESSION, workspace: fixture.workspace })
    assert.deepEqual(restored.featureSwitches.map(entry => entry.feature), ['demo', 'other'],
      'unarchiving removes the marker and the feature comes back')
  } finally {
    await fixture.close()
  }
})

test('setWorkspaceSwitch writes the master switch, resolves its target, and status reflects it', async () => {
  const fixture = await harness()
  try {
    const enabled = await fixture.operations.setWorkspaceSwitch({
      sessionId: SESSION,
      workspace: fixture.workspace,
      enabled: true,
      by: 'human',
    })
    assert.equal(enabled.action, 'workspace-switch')
    assert.equal(enabled.workspaceSwitch, true)
    assert.equal(enabled.changed, true)
    assert.deepEqual(enabled.target, {
      sessionId: SESSION,
      conversation: { chatId: CHAT, threadId: THREAD },
    })
    assert.match(enabled.message, /Turned on the notification master switch/)

    const status = await fixture.operations.status({ sessionId: SESSION, workspace: fixture.workspace })
    assert.equal(status.workspaceSwitch, true)
    assert.deepEqual(status.featureSwitches, [
      { feature: 'demo', enabled: true, effective: true },
      { feature: 'other', enabled: true, effective: true },
    ])
    assert.match(status.message, /Workspace switch: on/)
    const state = await fixture.subscriptions()
    assert.deepEqual(state.workspaceSwitches, [{
      workspace: fixture.workspace,
      enabled: true,
      chatId: CHAT,
      threadId: THREAD,
    }], 'the resolved controller-p2p target is stored with the switch')

    const disabled = await fixture.operations.setWorkspaceSwitch({
      sessionId: SESSION,
      workspace: fixture.workspace,
      enabled: false,
      by: 'human',
    })
    assert.equal(disabled.workspaceSwitch, false)
    assert.equal(disabled.changed, true)
    const afterOff = await fixture.operations.status({ sessionId: SESSION, workspace: fixture.workspace })
    assert.equal(afterOff.workspaceSwitch, false)
    assert.deepEqual(afterOff.featureSwitches.map(entry => entry.effective), [false, false])

    const again = await fixture.operations.setWorkspaceSwitch({
      sessionId: SESSION,
      workspace: fixture.workspace,
      enabled: false,
      by: 'human',
    })
    assert.equal(again.changed, false)
  } finally {
    await fixture.close()
  }
})

test('a workspace switch off suppresses needsSend even when the feature switch and targets are on', async () => {
  const fixture = await harness()
  try {
    await fixture.operations.on({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
      by: 'human',
    })
    const event = key({ chatId: CHAT, workspace: fixture.workspace })
    assert.equal(await fixture.operations.needsSend(event, 'version-1'), false,
      'the default-off workspace switch suppresses the enabled feature')

    await fixture.enableWorkspace()
    assert.equal(await fixture.operations.needsSend(event, 'version-1'), true)

    await fixture.operations.setWorkspaceSwitch({
      sessionId: SESSION,
      workspace: fixture.workspace,
      enabled: false,
      by: 'human',
    })
    assert.equal(await fixture.operations.needsSend(event, 'version-1'), false)

    await fixture.enableWorkspace()
    const off = await fixture.operations.off({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
    })
    assert.equal(off.enabled, false)
    assert.equal(await fixture.operations.needsSend(event, 'version-1'), false,
      'the feature switch off suppresses even with the workspace switch on')

    const on = await fixture.operations.on({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
      by: 'human',
    })
    assert.equal(on.enabled, true)
    assert.equal(await fixture.operations.needsSend(event, 'version-1'), true,
      'both switches on and the target bound make the event sendable again')
  } finally {
    await fixture.close()
  }
})

test('setWorkspaceSwitch refuses non-human sources and an unbound controller without writing', async () => {
  const fixture = await harness({ bindings: [] })
  try {
    await assert.rejects(fixture.operations.setWorkspaceSwitch({
      sessionId: SESSION,
      workspace: fixture.workspace,
      enabled: true,
      by: 'human',
    }), (error: unknown) => {
      assert.equal(refusalCode(error), 'notify-conversation-unbound')
      assert.match((error as Error).message, /not bound to any conversation/)
      return true
    })
    await assert.rejects(fixture.operations.setWorkspaceSwitch({
      sessionId: SESSION,
      workspace: fixture.workspace,
      enabled: true,
      by: 'agent',
    }), (error: unknown) => {
      assert.equal(refusalCode(error), 'notify-non-human-source')
      return true
    })
    await assert.rejects(fixture.operations.setWorkspaceSwitch({
      sessionId: SESSION,
      workspace: fixture.workspace,
      enabled: true,
      by: 'human',
      callerOrigin: 'subagent',
    }), error => refusalCode(error) === 'notify-non-human-source')
    assert.equal(await exists(fixture.file), false, 'a refused workspace switch writes nothing')
  } finally {
    await fixture.close()
  }
})

test('status is read-only and reports subscriptions plus recorded state versions', async () => {
  const fixture = await harness()
  try {
    await fixture.operations.on({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
      by: 'human',
    })
    await fixture.enableWorkspace()
    const event = key({ chatId: CHAT, workspace: fixture.workspace })
    await fixture.operations.markSent(event, 'run:42')
    const before = await readFile(fixture.file, 'utf8')
    const status = await fixture.operations.status({ sessionId: SESSION, workspace: fixture.workspace })
    assert.equal(await readFile(fixture.file, 'utf8'), before, 'status never writes')
    assert.equal(status.subscriptions.length, 1)
    assert.equal(status.lastSent.length, 1)
    const [entry] = status.lastSent
    assert.ok(entry !== undefined)
    assert.deepEqual(entry, {
      key: entry.key,
      version: 'run:42',
      chatId: CHAT,
      workspace: fixture.workspace,
      feature: FEATURE,
      eventKind: 'run.completed',
    })
    assert.deepEqual(
      { ...entry, key: undefined },
      {
        key: undefined,
        version: 'run:42',
        chatId: CHAT,
        workspace: fixture.workspace,
        feature: FEATURE,
        eventKind: 'run.completed',
      },
    )
    assert.match(status.message, /Recent sends: 1/)
  } finally {
    await fixture.close()
  }
})

test('with no subscription needsSend is false and no send or dedupe record exists', async () => {
  const fixture = await harness()
  try {
    const state = await fixture.subscriptions()
    assert.equal(state.subscriptions.length, 0)
    const event = key({ chatId: CHAT, workspace: fixture.workspace })
    assert.equal(await fixture.operations.needsSend(event, 'version-1'), false)
    assert.deepEqual((await fixture.subscriptions()).lastSent, {}, 'needsSend never records a send')
    assert.equal(await fixture.operations.markSent(event, 'version-1'), false,
      'markSent refuses to invent a send for an unsubscribed event')
    assert.deepEqual((await fixture.subscriptions()).lastSent, {})
  } finally {
    await fixture.close()
  }
})

test('needsSend is false while the subscribed conversation is unbound', async () => {
  const fixture = await harness()
  try {
    await fixture.operations.on({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
      by: 'human',
    })
    await fixture.enableWorkspace()
    const event = key({ chatId: CHAT, workspace: fixture.workspace })
    assert.equal(await fixture.operations.needsSend(event, 'version-1'), true)
    fixture.directory.unbind({ chatId: CHAT, threadId: THREAD })
    assert.equal(await fixture.operations.needsSend(event, 'version-1'), false,
      'pre-send validation goes through ConversationDirectory')
    fixture.directory.bind({ chatId: CHAT, threadId: THREAD }, SESSION)
    assert.equal(await fixture.operations.needsSend(event, 'version-1'), true)
  } finally {
    await fixture.close()
  }
})

test('dedupe is per (chat, workspace, feature, event kind) and survives a simulated restart', async () => {
  const fixture = await harness()
  try {
    await fixture.operations.on({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
      by: 'human',
    })
    await fixture.enableWorkspace()
    const completed = key({ chatId: CHAT, workspace: fixture.workspace, eventKind: 'run.completed' })
    assert.equal(await fixture.operations.needsSend(completed, 'cycle-1'), true)
    assert.equal(await fixture.operations.markSent(completed, 'cycle-1'), true)
    assert.equal(await fixture.operations.needsSend(completed, 'cycle-1'), false)
    assert.equal(await fixture.operations.needsSend(completed, 'cycle-2'), true)
    assert.equal(await fixture.operations.needsSend(key({
      chatId: CHAT,
      workspace: fixture.workspace,
      eventKind: 'run.needs-human',
    }), 'cycle-1'), true, 'another event kind has its own dedupe slot')

    // A Host restart re-reads the same file; the binding directory is
    // re-populated by the gateway, as it would be after a restart.
    const restartedDirectory = createMemoryConversationDirectory([{
      conversation: { chatId: CHAT, threadId: THREAD },
      sessionId: SESSION,
    }])
    const restarted = createNotifyOperations({
      store: new NotificationStore(fixture.file),
      directory: restartedDirectory,
      language: 'en',
      now: () => NOW_MS,
    })
    assert.equal(await restarted.needsSend(completed, 'cycle-1'), false,
      'the suppressed version stays suppressed after a restart')
    assert.equal(await restarted.needsSend(completed, 'cycle-2'), true)
    assert.equal(await restarted.markSent(completed, 'cycle-2'), true)
    assert.equal(await restarted.needsSend(completed, 'cycle-2'), false)
  } finally {
    await fixture.close()
  }
})

test('an empty state version is refused by the operations layer too', async () => {
  const fixture = await harness()
  try {
    await fixture.operations.on({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
      by: 'human',
    })
    await assert.rejects(fixture.operations.needsSend(key({ chatId: CHAT, workspace: fixture.workspace }), ''),
      /must be a non-empty string/)
  } finally {
    await fixture.close()
  }
})

test('messages and refusals follow the Host language (zh / en)', async () => {
  const english = await harness({ language: 'en' })
  const chinese = await harness({ language: 'zh' })
  try {
    const englishOn = await english.operations.on({
      sessionId: SESSION,
      workspace: english.workspace,
      feature: FEATURE,
      by: 'human',
    })
    const chineseOn = await chinese.operations.on({
      sessionId: SESSION,
      workspace: chinese.workspace,
      feature: FEATURE,
      by: 'human',
    })
    assert.doesNotMatch(englishOn.message, /[\u3400-\u9fff]/)
    assert.match(chineseOn.message, /[\u3400-\u9fff]/)
    assert.match(chineseOn.message, /开启通知/)

    const englishStatus = await english.operations.status({ sessionId: SESSION, workspace: english.workspace })
    const chineseStatus = await chinese.operations.status({ sessionId: SESSION, workspace: chinese.workspace })
    assert.match(englishStatus.message, /Notification status/)
    assert.match(chineseStatus.message, /通知状态/)
    assert.match(chineseStatus.message, /群 oc_demo_chat 话题 om_demo_topic/, 'the conversation label follows the Host language')
    assert.doesNotMatch(chineseStatus.message, /chat oc_demo_chat/)

    const englishRefusal = await english.operations.on({
      sessionId: SESSION,
      workspace: english.workspace,
      feature: FEATURE,
      by: 'agent',
    }).then(() => undefined, error => error as Error)
    const chineseRefusal = await chinese.operations.on({
      sessionId: SESSION,
      workspace: chinese.workspace,
      feature: FEATURE,
      by: 'agent',
    }).then(() => undefined, error => error as Error)
    assert.ok(englishRefusal !== undefined)
    assert.ok(chineseRefusal !== undefined)
    assert.doesNotMatch(englishRefusal.message, /[\u3400-\u9fff]/)
    assert.match(chineseRefusal.message, /只有人类/)
  } finally {
    await english.close()
    await chinese.close()
  }
})

/* ------------------------------------------------------------------ */
/* The target conversation is the controller Session's p2p binding     */
/* ------------------------------------------------------------------ */

test('the subscription target is the controller Session\'s binding, not the calling Session\'s', async () => {
  const controller = 'controller-session'
  const domainLead = 'domain-lead-session'
  const fixture = await harness({
    bindings: [{ conversation: { chatId: CHAT, threadId: THREAD }, sessionId: controller }],
    controllerSessionId: controller,
  })
  try {
    assert.deepEqual(await fixture.directory.listBySession(domainLead), [],
      'the Domain Lead Session has no conversation binding of its own')

    const status = await fixture.operations.status({ sessionId: domainLead, workspace: fixture.workspace })
    assert.equal(status.bound, true)
    assert.deepEqual(status.target, {
      sessionId: controller,
      conversation: { chatId: CHAT, threadId: THREAD },
    })
    assert.equal(status.unboundReason, undefined)
    assert.match(status.message, /Portfolio Controller Session controller-session/)

    const result = await fixture.operations.on({
      sessionId: domainLead,
      workspace: fixture.workspace,
      feature: FEATURE,
      by: 'human',
    })
    assert.equal(result.created, true)
    assert.equal(result.subscription.chatId, CHAT)
    assert.equal(result.subscription.threadId, THREAD)
    assert.equal(result.subscription.by, 'human')
    assert.deepEqual((await fixture.subscriptions()).subscriptions, [result.subscription])

    const off = await fixture.operations.off({
      sessionId: domainLead,
      workspace: fixture.workspace,
      feature: FEATURE,
    })
    assert.equal(off.removed.length, 1)
  } finally {
    await fixture.close()
  }
})

test('an unconfigured controller reports an unbound reason and on writes no subscription', async () => {
  const fixture = await harness({ bindings: [], controllerSessionId: () => undefined })
  try {
    const status = await fixture.operations.status({ sessionId: SESSION, workspace: fixture.workspace })
    assert.equal(status.bound, false)
    assert.equal(status.target, undefined)
    assert.equal(status.unboundReason?.kind, 'controller-unconfigured')
    assert.equal(status.unboundReason?.code, 'notify-conversation-unbound')
    assert.match(status.unboundReason?.message ?? '', /Portfolio Controller Session is not configured/)
    assert.match(status.message, /Target: unbound/)

    await assert.rejects(fixture.operations.on({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
      by: 'human',
    }), (error: unknown) => {
      assert.equal(refusalCode(error), 'notify-conversation-unbound')
      assert.equal((error as NotifyOperationError).details.kind, 'controller-unconfigured')
      assert.match((error as Error).message, /not configured/)
      return true
    })
    assert.equal(await exists(fixture.file), false, 'an unconfigured controller writes nothing')
  } finally {
    await fixture.close()
  }
})

test('a throwing controller reader degrades to the readable unconfigured reason', async () => {
  const fixture = await harness({
    bindings: [{ conversation: { chatId: CHAT, threadId: THREAD }, sessionId: SESSION }],
    controllerSessionId: () => { throw new Error('portfolio-controller.json is unreadable') },
  })
  try {
    const status = await fixture.operations.status({ sessionId: SESSION, workspace: fixture.workspace })
    assert.equal(status.bound, false)
    assert.equal(status.unboundReason?.kind, 'controller-unconfigured')
    await assert.rejects(fixture.operations.on({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
      by: 'human',
    }), error => refusalCode(error) === 'notify-conversation-unbound')
    assert.equal(await exists(fixture.file), false)
  } finally {
    await fixture.close()
  }
})

test('several controller p2p bindings are ambiguous in status, list candidates and on writes nothing', async () => {
  const controller = 'controller-session'
  const fixture = await harness({
    bindings: [
      { conversation: { chatId: 'oc_first' }, sessionId: controller },
      { conversation: { chatId: 'oc_second' }, sessionId: controller },
    ],
    controllerSessionId: controller,
  })
  try {
    const status = await fixture.operations.status({ sessionId: SESSION, workspace: fixture.workspace })
    assert.equal(status.bound, false)
    assert.equal(status.target, undefined)
    assert.equal(status.unboundReason?.kind, 'conversation-ambiguous')
    assert.equal(status.unboundReason?.code, 'notify-conversation-ambiguous')
    assert.deepEqual(status.unboundReason?.candidates, ['chat oc_first', 'chat oc_second'])

    await assert.rejects(fixture.operations.on({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
      by: 'human',
    }), (error: unknown) => {
      assert.equal(refusalCode(error), 'notify-conversation-ambiguous')
      assert.deepEqual((error as NotifyOperationError).details.conversations, ['chat oc_first', 'chat oc_second'])
      assert.match((error as Error).message, /chat oc_first/)
      assert.match((error as Error).message, /chat oc_second/)
      return true
    })
    assert.equal(await exists(fixture.file), false, 'an ambiguous target writes nothing')

    const selected = await fixture.operations.on({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
      by: 'human',
      conversation: { chatId: 'oc_second' },
    })
    assert.equal(selected.subscription.chatId, 'oc_second')
  } finally {
    await fixture.close()
  }
})

test('an explicit conversation outside the controller bindings is refused by name', async () => {
  const controller = 'controller-session'
  const fixture = await harness({
    bindings: [{ conversation: { chatId: CHAT, threadId: THREAD }, sessionId: controller }],
    controllerSessionId: controller,
  })
  try {
    await assert.rejects(fixture.operations.on({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
      by: 'human',
      conversation: { chatId: 'oc_not_the_controller_chat' },
    }), (error: unknown) => {
      assert.equal(refusalCode(error), 'notify-conversation-unbound')
      assert.match((error as Error).message, /not bound to Session controller-session/)
      assert.match((error as Error).message, /chat oc_demo_chat thread om_demo_topic/)
      return true
    })
    assert.equal(await exists(fixture.file), false)
  } finally {
    await fixture.close()
  }
})

/* ------------------------------------------------------------------ */
/* The model-facing tool                                               */
/* ------------------------------------------------------------------ */

async function withHome<T>(label: string, run: (root: string, home: string) => Promise<T>): Promise<T> {
  const previous = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), `${label}-`))
  const root = join(home, 'workspace')
  await mkdir(root, { recursive: true })
  process.env.DSH_HOME = home
  try {
    return await run(root, home)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
}

interface ToolFixture {
  agent: Agent
  definition: ToolDefinition
  directory: MemoryConversationDirectory
  workspace: string
  notifications: NotificationStore
}

async function toolFixture(root: string, options: {
  origin?: 'subagent'
  callerSessionId?: string
  controllerSessionId?: string
} = {}): Promise<ToolFixture> {
  const callerSessionId = options.callerSessionId ?? SESSION
  const controllerSessionId = options.controllerSessionId ?? callerSessionId
  const canonical = await realpath(root)
  await mkdir(join(canonical, '.scratch', FEATURE), { recursive: true })
  await mkdir(dirname(workspaceStatePath()), { recursive: true })
  await writeFile(workspaceStatePath(), `${JSON.stringify({
    version: 1,
    workspaces: {
      [canonical]: {
        root: canonical,
        title: 'notify tool test',
        initEligible: false,
        origin: 'imported',
        planningSessionId: callerSessionId,
        createdAt: '2026-12-21T00:00:00.000Z',
        updatedAt: '2026-12-21T00:00:00.000Z',
      },
    },
  })}\n`, 'utf8')

  const definitions = new Map<string, ToolDefinition>()
  const ctx = {
    logger: { warn() {} },
    agents: { get: () => undefined, list: () => [] },
    on: () => () => {},
    effect: () => () => {},
    workingDirectory: { get: () => canonical },
    workspaceRegistry: { list: () => [] },
    tools: {
      register(definition: ToolDefinition) {
        definitions.set(definition.name, definition)
        return () => {}
      },
      guard: () => () => {},
      getAll: () => [],
      restrict: () => () => {},
    },
  } as unknown as Context
  const directory = createMemoryConversationDirectory([{
    conversation: { chatId: CHAT, threadId: THREAD },
    sessionId: controllerSessionId,
  }])
  const notifications = new NotificationStore()
  registerNotifyTools(ctx, {
    operations: createNotifyOperations({
      store: notifications,
      directory,
      language: 'en',
      now: () => NOW_MS,
      ...(options.controllerSessionId === undefined ? {} : { controllerSessionId: options.controllerSessionId }),
    }),
    workspace: createWorkspaceOperations(ctx, new WorkspaceStore()),
    language: 'en',
  })
  const definition = definitions.get(NOTIFY_TOOL_NAME)
  assert.ok(definition !== undefined, 'superagent_notify was registered')
  const agent = {
    id: callerSessionId,
    session: {
      header: {
        id: callerSessionId,
        ...(options.origin === undefined ? {} : { origin: options.origin }),
      },
    },
  } as unknown as Agent
  return { agent, definition, directory, workspace: canonical, notifications }
}

function execFor(agent: Agent): ToolRunContext {
  return { agent, signal: new AbortController().signal } as unknown as ToolRunContext
}

test('superagent_notify is registered with the three actions and every subscription input', async () => {
  await withHome('notify-tool-registration', async (root) => {
    const fixture = await toolFixture(root)
    const parameters = fixture.definition.parameters as {
      properties?: Record<string, { type?: string; enum?: unknown }>
    }
    assert.equal(fixture.definition.name, NOTIFY_TOOL_NAME)
    assert.deepEqual(parameters.properties?.action?.enum, ['on', 'off', 'status'])
    assert.deepEqual(parameters.properties?.by?.enum, ['human', 'agent'])
    assert.deepEqual(Object.keys(parameters.properties ?? {}).sort(), [
      'action', 'by', 'chatId', 'feature', 'threadId', 'workspace',
    ])
    assert.deepEqual([...NOTIFY_TOOL_ACTIONS], ['on', 'off', 'status'])
  })
})

test('superagent_notify on writes the subscription and status reads it back', async () => {
  await withHome('notify-tool-on-status', async (root) => {
    const fixture = await toolFixture(root)
    const exec = execFor(fixture.agent)
    const on = await fixture.definition.execute({ action: 'on', feature: FEATURE, by: 'human' }, exec) as {
      action: string
      message: string
      workspace: string
      subscription?: { chatId?: string; by?: string; workspace?: string }
      subscriptions: Array<{ chatId?: string }>
      lastSent: unknown[]
    }
    assert.equal(on.action, 'on')
    assert.match(on.message, /Notifications are on/)
    assert.equal(on.workspace, fixture.workspace)
    assert.equal(on.subscription?.chatId, CHAT)
    assert.equal(on.subscription?.by, 'human')
    assert.deepEqual(validateJsonSchemaValue(fixture.definition.output.schema, on), [])

    const status = await fixture.definition.execute({ action: 'status' }, exec) as {
      subscriptions: Array<{ feature?: string }>
      workspaceSwitch?: boolean
      featureSwitches?: Array<{ feature: string; enabled: boolean; effective: boolean }>
      lastSent: unknown[]
      message: string
    }
    assert.equal(status.subscriptions.length, 1)
    assert.equal(status.subscriptions[0]?.feature, FEATURE)
    assert.equal(status.workspaceSwitch, false, 'the tool status returns the default-off workspace switch')
    assert.deepEqual(status.featureSwitches, [
      { feature: FEATURE, enabled: true, effective: false },
    ], 'the tool status returns the default-on feature switch and its AND-gated effective value')
    assert.deepEqual(validateJsonSchemaValue(fixture.definition.output.schema, status), [])

    const off = await fixture.definition.execute({ action: 'off', feature: FEATURE }, exec) as {
      removed?: number
      enabled?: boolean
    }
    assert.equal(off.removed, 1)
    assert.equal(off.enabled, false)
    const state = await fixture.notifications.read()
    assert.deepEqual(state.subscriptions, [])
    assert.equal(
      state.featureSwitches.find(entry => entry.workspace === fixture.workspace && entry.feature === FEATURE)?.enabled,
      false,
      'superagent_notify off toggles the same per-feature switch the panel uses',
    )
  })
})

test('superagent_notify on from a Domain Lead Session resolves the controller\'s p2p binding', async () => {
  await withHome('notify-tool-domain-lead', async (root) => {
    const fixture = await toolFixture(root, {
      callerSessionId: 'domain-lead-session',
      controllerSessionId: 'controller-session',
    })
    const exec = execFor(fixture.agent)
    assert.deepEqual(await fixture.directory.listBySession('domain-lead-session'), [],
      'the Domain Lead Session has no binding of its own')
    const on = await fixture.definition.execute({ action: 'on', feature: FEATURE, by: 'human' }, exec) as {
      action: string
      message: string
      subscription?: { chatId?: string; by?: string }
    }
    assert.equal(on.action, 'on')
    assert.match(on.message, /Notifications are on/)
    assert.equal(on.subscription?.chatId, CHAT)
    assert.equal(on.subscription?.by, 'human')

    const status = await fixture.definition.execute({ action: 'status' }, exec) as {
      bound?: boolean
      target?: { sessionId?: string; conversation?: { chatId?: string; threadId?: string } }
      unboundReason?: unknown
      subscriptions: Array<{ chatId?: string; feature?: string }>
    }
    assert.equal(status.bound, true)
    assert.deepEqual(status.target, {
      sessionId: 'controller-session',
      conversation: { chatId: CHAT, threadId: THREAD },
    })
    assert.equal(status.unboundReason, undefined)
    assert.deepEqual(status.subscriptions.map(subscription => subscription.chatId), [CHAT])
    assert.equal(status.subscriptions[0]?.feature, FEATURE)
  })
})

test('superagent_notify status reports the controller unbound reason to a Domain Lead', async () => {
  await withHome('notify-tool-domain-lead-unbound', async (root) => {
    const fixture = await toolFixture(root, {
      callerSessionId: 'domain-lead-session',
      controllerSessionId: 'controller-session',
    })
    fixture.directory.unbind({ chatId: CHAT, threadId: THREAD })
    const exec = execFor(fixture.agent)
    const status = await fixture.definition.execute({ action: 'status' }, exec) as {
      bound?: boolean
      target?: unknown
      unboundReason?: { code?: string; kind?: string; message?: string; sessionId?: string }
    }
    assert.equal(status.bound, false)
    assert.equal(status.target, undefined)
    assert.equal(status.unboundReason?.code, 'notify-conversation-unbound')
    assert.equal(status.unboundReason?.kind, 'conversation-unbound')
    assert.equal(status.unboundReason?.sessionId, 'controller-session')
    assert.match(status.unboundReason?.message ?? '', /Portfolio Controller Session controller-session/)
    assert.match(status.unboundReason?.message ?? '', /not bound to any conversation/)

    await assert.rejects(
      fixture.definition.execute({ action: 'on', feature: FEATURE, by: 'human' }, exec),
      (error: unknown) => {
        assert.ok(error instanceof NotifyOperationError)
        assert.equal(error.code, 'notify-conversation-unbound')
        assert.match(error.message, /controller-session/)
        return true
      },
    )
    assert.equal(await exists(notificationStatePath()), false, 'an unbound controller writes no subscription')
  })
})

test('superagent_notify status refuses an unknown feature with a readable reason and writes nothing', async () => {
  await withHome('notify-tool-status-missing-feature', async (root) => {
    const fixture = await toolFixture(root)
    const exec = execFor(fixture.agent)
    await assert.rejects(
      fixture.definition.execute({ action: 'status', feature: 'missing-feature' }, exec),
      (error: unknown) => {
        assert.ok(error instanceof NotifyOperationError)
        assert.equal(error.code, 'notify-feature-not-found')
        assert.equal(error.details.feature, 'missing-feature')
        assert.equal(error.details.workspace, fixture.workspace)
        assert.deepEqual(error.details.available, [FEATURE])
        assert.match(error.message, /Feature "missing-feature" was not found/)
        assert.match(error.message, /no \.scratch\/missing-feature directory/)
        assert.match(error.message, new RegExp(`Existing features: ${FEATURE}`))
        return true
      },
    )
    assert.equal(await exists(notificationStatePath()), false, 'a refused status read wrote no state')

    // The same tool still reads an existing feature with nothing subscribed.
    const existing = await fixture.definition.execute({ action: 'status', feature: FEATURE }, exec) as {
      action: string
      feature?: string
      subscriptions: unknown[]
      message: string
    }
    assert.equal(existing.action, 'status')
    assert.equal(existing.feature, FEATURE)
    assert.deepEqual(existing.subscriptions, [])
    assert.match(existing.message, /Subscriptions: none/)
  })
})

test('superagent_notify refuses an agent-origin on and never writes a subscription', async () => {
  await withHome('notify-tool-agent', async (root) => {
    const fixture = await toolFixture(root, { origin: 'subagent' })
    const exec = execFor(fixture.agent)
    await assert.rejects(
      fixture.definition.execute({ action: 'on', feature: FEATURE, by: 'human' }, exec),
      (error: unknown) => {
        assert.ok(error instanceof NotifyOperationError)
        assert.equal(error.code, 'notify-non-human-source')
        return true
      },
    )
    await assert.rejects(
      fixture.definition.execute({ action: 'on', feature: FEATURE }, exec),
      /on requires by/,
    )
    assert.equal(await exists(notificationStatePath()), false)
  })
})

test('superagent_notify requires feature for on/off and chatId for threadId', async () => {
  await withHome('notify-tool-validation', async (root) => {
    const fixture = await toolFixture(root)
    const exec = execFor(fixture.agent)
    await assert.rejects(fixture.definition.execute({ action: 'on', by: 'human' }, exec), /requires the feature parameter/)
    await assert.rejects(fixture.definition.execute({ action: 'off' }, exec), /requires the feature parameter/)
    await assert.rejects(
      fixture.definition.execute({ action: 'on', feature: FEATURE, by: 'human', threadId: THREAD }, exec),
      /threadId requires chatId/,
    )
  })
})

/* ------------------------------------------------------------------ */
/* The read-only Feishu gateway ConversationDirectory adapter          */
/* ------------------------------------------------------------------ */

const GATEWAY_BOT = 'ou_gateway_bot'
const OTHER_BOT = 'ou_other_bot'

type GatewayRecord = Record<string, unknown>

function gatewayBind(
  chatId: string,
  sessionId: string,
  overrides: GatewayRecord = {},
): GatewayRecord {
  return {
    botId: GATEWAY_BOT,
    op: 'bind',
    key: chatId,
    chatId,
    sessionId,
    source: 'manual',
    at: 1,
    state: 'active',
    ...overrides,
  }
}

function gatewayUnbind(chatId: string, overrides: GatewayRecord = {}): GatewayRecord {
  return {
    botId: GATEWAY_BOT,
    op: 'unbind',
    key: chatId,
    chatId,
    source: 'auto',
    at: 2,
    state: 'unbound',
    ...overrides,
  }
}

async function writeGatewayState(
  stateDir: string,
  records: readonly GatewayRecord[],
  chats: Record<string, { kind?: string }>,
): Promise<void> {
  await mkdir(stateDir, { recursive: true })
  await writeFile(
    join(stateDir, 'binding-state.v2.jsonl'),
    `${records.map(record => JSON.stringify(record)).join('\n')}${records.length === 0 ? '' : '\n'}`,
    'utf8',
  )
  await writeFile(join(stateDir, 'chats.json'), JSON.stringify(chats), 'utf8')
}

function gatewayDirectory(
  stateDir: string,
  controllerSessionId: string | (() => string | undefined | Promise<string | undefined>) = SESSION,
): ConversationDirectory {
  return createFeishuConversationDirectory({
    stateDir,
    botOpenId: GATEWAY_BOT,
    controllerSessionId,
  })
}

async function gatewayOperations(
  root: string,
  stateDir: string,
): Promise<{
  operations: NotifyOperations
  store: NotificationStore
  workspace: string
}> {
  const workspace = join(root, 'workspace')
  await mkdir(join(workspace, '.scratch', FEATURE), { recursive: true })
  const store = new NotificationStore(join(root, 'notifications.json'))
  const operations = createNotifyOperations({
    store,
    directory: gatewayDirectory(stateDir),
    language: 'en',
    now: () => NOW_MS,
  })
  return { operations, store, workspace }
}

test('the gateway directory lists only the controller\'s gateway-bot p2p bindings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'notify-gateway-list-'))
  try {
    const stateDir = join(root, 'feishu-bot')
    await writeGatewayState(stateDir, [
      gatewayBind('oc_p2p', SESSION),
      gatewayBind('oc_group', SESSION),
      gatewayBind('oc_other_bot', SESSION, { botId: OTHER_BOT }),
      gatewayBind('oc_other_session', 'other-session'),
      gatewayBind('oc_candidate', SESSION, { op: 'candidate', state: 'candidate' }),
      gatewayBind('oc_replaced', SESSION, { state: 'replaced' }),
      gatewayBind('oc_unbound', SESSION),
      gatewayUnbind('oc_unbound'),
    ], {
      oc_p2p: { kind: 'p2p' },
      oc_group: { kind: 'group' },
      oc_other_bot: { kind: 'p2p' },
      oc_other_session: { kind: 'p2p' },
      oc_candidate: { kind: 'p2p' },
      oc_replaced: { kind: 'p2p' },
      oc_unbound: { kind: 'p2p' },
    })
    const directory = gatewayDirectory(stateDir)
    assert.deepEqual(await directory.listBySession(SESSION), [
      { conversation: { chatId: 'oc_p2p' }, sessionId: SESSION },
    ])
    assert.deepEqual(await directory.listBySession('other-session'), [],
      'another Session is always unbound')
    assert.deepEqual(await directory.listBySession('nobody'), [])

    assert.deepEqual(await directory.resolve({ chatId: 'oc_p2p' }), {
      conversation: { chatId: 'oc_p2p' },
      sessionId: SESSION,
    })
    for (const chatId of ['oc_group', 'oc_other_bot', 'oc_other_session', 'oc_candidate', 'oc_replaced', 'oc_unbound']) {
      assert.equal(await directory.resolve({ chatId }), undefined, `${chatId} is unbound`)
      assert.equal(await directory.canSend({ chatId }), false, `${chatId} is not sendable`)
    }
    assert.equal(await directory.canSend({ chatId: 'oc_p2p' }), true)
    assert.equal(await directory.canSend({ chatId: 'oc_unknown' }), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the gateway directory follows the latest journal operation and the gateway grant rules', async () => {
  const root = await mkdtemp(join(tmpdir(), 'notify-gateway-latest-'))
  try {
    const stateDir = join(root, 'feishu-bot')
    await writeGatewayState(stateDir, [
      // A bind that changes the owner resets the key's grants to the new owner.
      gatewayBind('oc_rebound', 'former-session', { botId: OTHER_BOT, at: 1 }),
      gatewayBind('oc_rebound', SESSION, { at: 2 }),
      // Any unbind clears the whole conversation, whichever bot wrote it.
      gatewayBind('oc_unbound_by_other', SESSION),
      gatewayUnbind('oc_unbound_by_other', { botId: OTHER_BOT, at: 3 }),
      // A later bind for another Session takes the key away from the controller.
      gatewayBind('oc_taken', SESSION),
      gatewayBind('oc_taken', 'other-session', { at: 4 }),
      // A bind by another bot for the same Session does not remove our grant.
      gatewayBind('oc_shared', SESSION),
      gatewayBind('oc_shared', SESSION, { botId: OTHER_BOT, at: 5 }),
      // A p2p thread binding stays a p2p binding of its chat.
      gatewayBind('oc_threaded::omt_topic', SESSION, {
        key: 'oc_threaded::omt_topic', chatId: 'oc_threaded', threadId: 'omt_topic',
      }),
    ], {
      oc_rebound: { kind: 'p2p' },
      oc_unbound_by_other: { kind: 'p2p' },
      oc_taken: { kind: 'p2p' },
      oc_shared: { kind: 'p2p' },
      oc_threaded: { kind: 'p2p' },
    })
    const directory = gatewayDirectory(stateDir)
    assert.deepEqual(await directory.listBySession(SESSION), [
      { conversation: { chatId: 'oc_rebound' }, sessionId: SESSION },
      { conversation: { chatId: 'oc_shared' }, sessionId: SESSION },
      { conversation: { chatId: 'oc_threaded', threadId: 'omt_topic' }, sessionId: SESSION },
    ])
    assert.equal(await directory.canSend({ chatId: 'oc_threaded', threadId: 'omt_topic' }), true)
    assert.equal(await directory.canSend({ chatId: 'oc_threaded' }), false)
    assert.equal(await directory.canSend({ chatId: 'oc_taken' }), false)
    assert.equal(await directory.canSend({ chatId: 'oc_unbound_by_other' }), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('superagent_notify on writes the controller p2p subscription through the gateway directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'notify-gateway-on-'))
  try {
    const stateDir = join(root, 'feishu-bot')
    await writeGatewayState(stateDir, [gatewayBind('oc_p2p', SESSION)], { oc_p2p: { kind: 'p2p' } })
    const { operations, store, workspace } = await gatewayOperations(root, stateDir)
    const result = await operations.on({
      sessionId: SESSION,
      workspace,
      feature: FEATURE,
      by: 'human',
    })
    assert.equal(result.created, true)
    assert.equal(result.subscription.chatId, 'oc_p2p')
    assert.deepEqual((await store.read()).subscriptions, [result.subscription])
    assert.equal(await exists(join(root, 'notifications.json')), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('superagent_notify on with only a group binding is unbound and writes no subscription', async () => {
  const root = await mkdtemp(join(tmpdir(), 'notify-gateway-group-'))
  try {
    const stateDir = join(root, 'feishu-bot')
    await writeGatewayState(stateDir, [gatewayBind('oc_group', SESSION)], { oc_group: { kind: 'group' } })
    const { operations, store, workspace } = await gatewayOperations(root, stateDir)
    await assert.rejects(operations.on({
      sessionId: SESSION,
      workspace,
      feature: FEATURE,
      by: 'human',
    }), (error: unknown) => {
      assert.equal(refusalCode(error), 'notify-conversation-unbound')
      return true
    })
    await assert.rejects(operations.on({
      sessionId: SESSION,
      workspace,
      feature: FEATURE,
      by: 'human',
      conversation: { chatId: 'oc_group' },
    }), (error: unknown) => refusalCode(error) === 'notify-conversation-unbound')
    assert.deepEqual((await store.read()).subscriptions, [])
    assert.equal(await exists(join(root, 'notifications.json')), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('superagent_notify on with several p2p bindings is ambiguous, lists candidates and writes nothing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'notify-gateway-ambiguous-'))
  try {
    const stateDir = join(root, 'feishu-bot')
    await writeGatewayState(stateDir, [
      gatewayBind('oc_first', SESSION),
      gatewayBind('oc_second', SESSION),
    ], {
      oc_first: { kind: 'p2p' },
      oc_second: { kind: 'p2p' },
    })
    const { operations, store, workspace } = await gatewayOperations(root, stateDir)
    await assert.rejects(operations.on({
      sessionId: SESSION,
      workspace,
      feature: FEATURE,
      by: 'human',
    }), (error: unknown) => {
      assert.equal(refusalCode(error), 'notify-conversation-ambiguous')
      const message = (error as Error).message
      assert.match(message, /chat oc_first/u)
      assert.match(message, /chat oc_second/u)
      assert.deepEqual((error as NotifyOperationError).details.conversations, [
        'chat oc_first',
        'chat oc_second',
      ])
      return true
    })
    assert.deepEqual((await store.read()).subscriptions, [])
    assert.equal(await exists(join(root, 'notifications.json')), false)

    const selected = await operations.on({
      sessionId: SESSION,
      workspace,
      feature: FEATURE,
      by: 'human',
      conversation: { chatId: 'oc_second' },
    })
    assert.equal(selected.subscription.chatId, 'oc_second')
    assert.deepEqual((await store.read()).subscriptions, [selected.subscription])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('gateway canSend is live and unreadable gateway state degrades to unbound without throwing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'notify-gateway-degrade-'))
  try {
    const stateDir = join(root, 'feishu-bot')
    const directory = gatewayDirectory(stateDir)
    // No files at all.
    assert.deepEqual(await directory.listBySession(SESSION), [])
    assert.equal(await directory.resolve({ chatId: 'oc_p2p' }), undefined)
    assert.equal(await directory.canSend({ chatId: 'oc_p2p' }), false)
    // Valid state, then an unbind appended: the next call sees it.
    await writeGatewayState(stateDir, [gatewayBind('oc_p2p', SESSION)], { oc_p2p: { kind: 'p2p' } })
    assert.equal(await directory.canSend({ chatId: 'oc_p2p' }), true)
    await writeFile(
      join(stateDir, 'binding-state.v2.jsonl'),
      `${JSON.stringify(gatewayBind('oc_p2p', SESSION))}\n${JSON.stringify(gatewayUnbind('oc_p2p'))}\n`,
      'utf8',
    )
    assert.equal(await directory.canSend({ chatId: 'oc_p2p' }), false)
    assert.deepEqual(await directory.listBySession(SESSION), [])
    // Unparseable journal / chats state is unbound, not an exception.
    await writeFile(join(stateDir, 'binding-state.v2.jsonl'), 'not json at all\n{"op":\n', 'utf8')
    await writeFile(join(stateDir, 'chats.json'), JSON.stringify({ oc_p2p: { kind: 'p2p' } }), 'utf8')
    assert.deepEqual(await directory.listBySession(SESSION), [])
    assert.equal(await directory.canSend({ chatId: 'oc_p2p' }), false)
    await writeGatewayState(stateDir, [gatewayBind('oc_p2p', SESSION)], { oc_p2p: { kind: 'p2p' } })
    await writeFile(join(stateDir, 'chats.json'), '{broken', 'utf8')
    assert.deepEqual(await directory.listBySession(SESSION), [])
    assert.equal(await directory.canSend({ chatId: 'oc_p2p' }), false)
    // Unknown / missing chat kind is not confirmed p2p.
    await writeGatewayState(stateDir, [gatewayBind('oc_p2p', SESSION)], {})
    assert.deepEqual(await directory.listBySession(SESSION), [])
    // A throwing controller reader and a missing bot id are unbound too.
    const throwing = gatewayDirectory(stateDir, () => { throw new Error('no controller') })
    assert.deepEqual(await throwing.listBySession(SESSION), [])
    assert.equal(await throwing.canSend({ chatId: 'oc_p2p' }), false)
    const noBot = createFeishuConversationDirectory({
      stateDir,
      controllerSessionId: SESSION,
    })
    assert.deepEqual(await noBot.listBySession(SESSION), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('configuredFeishuGateway reads the active habo-assistant loader entry', () => {
  const active = {
    options: { id: 'habo-assistant', name: 'habo-assistant', config: { botOpenId: GATEWAY_BOT, stateDir: '/tmp/gateway' } },
    fiber: { state: FiberState.ACTIVE, effectiveConfig: { botOpenId: GATEWAY_BOT, stateDir: '/tmp/gateway' } },
  }
  const fakeContext = (entries: readonly unknown[]): Context => ({
    get: (name: string) => name === 'loader' ? { entries: () => entries } : undefined,
  }) as unknown as Context
  assert.deepEqual(configuredFeishuGateway(fakeContext([active])), {
    botOpenId: GATEWAY_BOT,
    stateDir: '/tmp/gateway',
  })
  const inactive = {
    options: { id: 'habo-assistant', name: 'habo-assistant', config: { botOpenId: OTHER_BOT } },
    fiber: { state: FiberState.FAILED, effectiveConfig: { botOpenId: OTHER_BOT } },
  }
  const unrelated = {
    options: { id: 'other', name: 'other-plugin', config: { botOpenId: OTHER_BOT } },
    fiber: { state: FiberState.ACTIVE, effectiveConfig: { botOpenId: OTHER_BOT } },
  }
  assert.deepEqual(configuredFeishuGateway(fakeContext([inactive, unrelated])), {})
  assert.deepEqual(configuredFeishuGateway({} as Context), {})
})

test('a fiber-less disabled habo-assistant loader entry is unbound, not sendable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'notify-gateway-disabled-'))
  try {
    const stateDir = join(root, 'feishu-bot')
    await writeGatewayState(stateDir, [gatewayBind('oc_p2p', SESSION)], { oc_p2p: { kind: 'p2p' } })
    const fakeContext = (entries: readonly unknown[]): Context => ({
      get: (name: string) => name === 'loader' ? { entries: () => entries } : undefined,
    }) as unknown as Context
    const configured = { botOpenId: GATEWAY_BOT, stateDir }
    const directoryFor = (entries: readonly unknown[]): ConversationDirectory =>
      createFeishuConversationDirectory({
        controllerSessionId: SESSION,
        gatewayConfig: () => configuredFeishuGateway(fakeContext(entries)),
      })
    const active = {
      options: { id: 'habo-assistant', name: 'habo-assistant', config: configured },
      fiber: { state: FiberState.ACTIVE, effectiveConfig: configured },
    }
    // The active entry still resolves botOpenId / stateDir, so the grant is sendable.
    assert.deepEqual(configuredFeishuGateway(fakeContext([active])), configured)
    assert.equal(await directoryFor([active]).canSend({ chatId: 'oc_p2p' }), true)
    // A disabled entry is never instantiated: no fiber, but its raw options still carry stale config.
    const disabled = {
      options: { id: 'habo-assistant', name: 'habo-assistant', disabled: true, config: configured },
      disabled: true,
    }
    assert.deepEqual(configuredFeishuGateway(fakeContext([disabled])), {})
    const disabledDirectory = directoryFor([disabled])
    assert.deepEqual(await disabledDirectory.listBySession(SESSION), [])
    assert.equal(await disabledDirectory.resolve({ chatId: 'oc_p2p' }), undefined)
    assert.equal(await disabledDirectory.canSend({ chatId: 'oc_p2p' }), false)
    // Inherited disabled: the entry's own options stay enabled, and the loader's
    // computed getter reports the owning group's disabled flag.
    const inheritedDisabled = {
      options: { id: 'habo-assistant', name: 'habo-assistant', config: configured },
      get disabled() { return true },
    }
    assert.deepEqual(configuredFeishuGateway(fakeContext([inheritedDisabled])), {})
    assert.equal(await directoryFor([inheritedDisabled]).canSend({ chatId: 'oc_p2p' }), false)
    // A fiber that is not ACTIVE (e.g. disposed after disabling) also does not count.
    const disposed = {
      options: { id: 'habo-assistant', name: 'habo-assistant', config: configured },
      fiber: { state: FiberState.DISPOSED, effectiveConfig: configured },
    }
    assert.deepEqual(configuredFeishuGateway(fakeContext([disposed])), {})
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the gateway directory reads the default state dir and portfolio-controller.json', async () => {
  await withHome('notify-gateway-defaults', async (_root, home) => {
    await writeGatewayState(join(home, 'feishu-bot'), [gatewayBind('oc_p2p', SESSION)], {
      oc_p2p: { kind: 'p2p' },
    })
    const controllerFile = join(home, 'data', 'dsh-superagent-workbench', 'portfolio-controller.json')
    await mkdir(dirname(controllerFile), { recursive: true })
    await writeFile(controllerFile, JSON.stringify({
      version: 1,
      controller: { sessionId: SESSION, name: 'portfolio-controller' },
    }), 'utf8')
    const directory = createFeishuConversationDirectory({ botOpenId: GATEWAY_BOT })
    assert.deepEqual(await directory.listBySession(SESSION), [{
      conversation: { chatId: 'oc_p2p' },
      sessionId: SESSION,
    }])
    assert.equal(await directory.canSend({ chatId: 'oc_p2p' }), true)
    assert.deepEqual(await directory.listBySession('other-session'), [])
  })
})

function pendingNotification(workspace: string, feature: string, chatId: string): PendingNotification {
  return {
    chatId,
    workspace,
    feature,
    eventKind: 'run.completed',
    stateVersion: 'version-1',
    createdAt: NOW,
    dueAt: NOW,
  }
}

test('clearFeature removes every subscription and pending entry of the archived feature only', async () => {
  const fixture = await harness({ bindings: [] })
  try {
    const otherWorkspace = '/workspace/notify-other'
    await fixture.store.run((state) => {
      subscribe(state, { chatId: CHAT, threadId: THREAD, workspace: fixture.workspace, feature: FEATURE, by: 'human', at: NOW })
      subscribe(state, { chatId: 'oc_second_chat', workspace: fixture.workspace, feature: FEATURE, by: 'human', at: NOW })
      subscribe(state, { chatId: CHAT, workspace: fixture.workspace, feature: 'other', by: 'human', at: NOW })
      subscribe(state, { chatId: CHAT, workspace: otherWorkspace, feature: FEATURE, by: 'human', at: NOW })
      state.pending.push(
        pendingNotification(fixture.workspace, FEATURE, CHAT),
        pendingNotification(fixture.workspace, FEATURE, 'oc_second_chat'),
        pendingNotification(fixture.workspace, 'other', CHAT),
        pendingNotification(otherWorkspace, FEATURE, CHAT),
      )
    })

    const cleared = await fixture.operations.clearFeature({
      workspace: fixture.workspace,
      feature: FEATURE,
    })
    assert.equal(cleared.workspace, fixture.workspace)
    assert.equal(cleared.feature, FEATURE)
    assert.equal(cleared.removedSubscriptions.length, 2, 'all chats / threads of the feature are removed')
    assert.equal(cleared.removedPending, 2, 'all pending entries of the feature are dropped')

    const state = await fixture.store.read()
    assert.deepEqual(
      state.subscriptions.map(subscription => `${subscription.workspace}/${subscription.feature}/${subscription.chatId}`).sort(),
      [`${fixture.workspace}/other/${CHAT}`, `${otherWorkspace}/${FEATURE}/${CHAT}`].sort(),
      'another feature and another workspace keep their subscriptions',
    )
    assert.deepEqual(
      state.pending.map(entry => `${entry.workspace}/${entry.feature}/${entry.chatId}`).sort(),
      [`${fixture.workspace}/other/${CHAT}`, `${otherWorkspace}/${FEATURE}/${CHAT}`].sort(),
      'another feature and another workspace keep their pending entries',
    )

    const again = await fixture.operations.clearFeature({
      workspace: fixture.workspace,
      feature: FEATURE,
    })
    assert.deepEqual(again.removedSubscriptions, [])
    assert.equal(again.removedPending, 0, 'a second clear is an idempotent zero-count no-op')
  } finally {
    await fixture.close()
  }
})

test('the read-route notify-status helper returns the operation payload unchanged and writes nothing', async () => {
  const fixture = await harness()
  try {
    const root = await realpath(fixture.workspace)
    const sessionId = SESSION
    // The shared read helper authorizes a Domain Lead through the same durable
    // Workspace record the command uses (the bound Workspace is its own).
    const workspaceOperations = {
      list: async () => ({ workspaces: [{ root, planningSessionId: sessionId }] }),
    } as unknown as WorkspaceOperations
    const ctx = {
      get: (name: string) =>
        name === NOTIFY_OPERATIONS_SERVICE_NAME ? fixture.operations : undefined,
    } as unknown as Context
    const agent = { id: sessionId } as unknown as Agent

    const before = await fixture.subscriptions()
    const viaRead = await readPanelNotifyStatus(ctx, workspaceOperations, agent, { workspace: root })
    const direct = await fixture.operations.status({ sessionId, workspace: root })
    assert.deepEqual(viaRead, direct, 'the read route wrapper returns the same notify-status JSON')
    assert.deepEqual(await fixture.subscriptions(), before, 'the read helper writes no notification state')
  } finally {
    await fixture.close()
  }
})
