import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import {
  createMemoryConversationDirectory,
} from '../src/conversation-directory.js'
import type { ConversationBinding, MemoryConversationDirectory } from '../src/conversation-directory.js'
import { createNotifyOperations, NotifyOperationError } from '../src/notify-operations.js'
import type { NotifyOperations } from '../src/notify-operations.js'
import { NotificationStore, notificationStatePath } from '../src/notification-store.js'
import type { NotificationKey } from '../src/notification-store.js'
import {
  NOTIFY_TOOL_ACTIONS,
  NOTIFY_TOOL_NAME,
  registerNotifyTools,
} from '../src/notification-tools.js'
import { createWorkspaceOperations } from '../src/workspace-operations.js'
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
}

/**
 * A real temporary Workspace (features are real `.scratch/<feature>`
 * directories), a real file-backed store, and a memory binding directory.
 */
async function harness(
  options: {
    language?: 'zh' | 'en'
    bindings?: readonly ConversationBinding[]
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
  })
  return {
    directory,
    store,
    operations,
    workspace,
    file,
    subscriptions: async () => store.read(),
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
    assert.match(off.message, /Turned off 2 notification subscription/)
    const after = await fixture.operations.status({ sessionId: SESSION, workspace: fixture.workspace })
    assert.deepEqual(after.subscriptions, [])
    assert.match(after.message, /Subscriptions: none/)

    const again = await fixture.operations.off({
      sessionId: SESSION,
      workspace: fixture.workspace,
      feature: FEATURE,
    })
    assert.equal(again.removed.length, 0)
    assert.match(again.message, /nothing to turn off/)
  } finally {
    await fixture.close()
  }
})

test('off can close only one conversation of a feature', async () => {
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
    assert.deepEqual(off.removed.map(subscription => subscription.chatId), [CHAT])
    const state = await fixture.subscriptions()
    assert.deepEqual(state.subscriptions.map(subscription => subscription.chatId), ['oc_second_chat'])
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

async function toolFixture(root: string, options: { origin?: 'subagent' } = {}): Promise<ToolFixture> {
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
        planningSessionId: SESSION,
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
    sessionId: SESSION,
  }])
  const notifications = new NotificationStore()
  registerNotifyTools(ctx, {
    operations: createNotifyOperations({
      store: notifications,
      directory,
      language: 'en',
      now: () => NOW_MS,
    }),
    workspace: createWorkspaceOperations(ctx, new WorkspaceStore()),
    language: 'en',
  })
  const definition = definitions.get(NOTIFY_TOOL_NAME)
  assert.ok(definition !== undefined, 'superagent_notify was registered')
  const agent = {
    id: SESSION,
    session: {
      header: {
        id: SESSION,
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
      lastSent: unknown[]
      message: string
    }
    assert.equal(status.subscriptions.length, 1)
    assert.equal(status.subscriptions[0]?.feature, FEATURE)
    assert.deepEqual(validateJsonSchemaValue(fixture.definition.output.schema, status), [])

    const off = await fixture.definition.execute({ action: 'off', feature: FEATURE }, exec) as {
      removed?: number
    }
    assert.equal(off.removed, 1)
    const state = await fixture.notifications.read()
    assert.deepEqual(state.subscriptions, [])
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
