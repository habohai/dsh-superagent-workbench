import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  createMemoryConversationDirectory,
} from '../src/conversation-directory.js'
import type { ConversationBinding, MemoryConversationDirectory } from '../src/conversation-directory.js'
import type { NotifyEvent } from '../src/notification-events.js'
import {
  createNotificationSender,
  NOTIFY_SENDER_SERVICE_NAME,
  renderCoalescedNotification,
  renderDigestNotification,
  renderNotification,
} from '../src/notification-send.js'
import type { NotificationSender } from '../src/notification-send.js'
import { createNotifyOperations } from '../src/notify-operations.js'
import type { NotifyOperations } from '../src/notify-operations.js'
import { NotificationStore, setFeatureSwitch, setWorkspaceSwitch, subscribe } from '../src/notification-store.js'
import type { NotificationKey, NotificationSubscription } from '../src/notification-store.js'
import {
  createToolNotifyTransport,
  FEISHU_SEND_TOOL_NAME,
} from '../src/notification-transport.js'
import type {
  NotifyToolExecutor,
  NotifyTransport,
  NotifyTransportMessage,
} from '../src/notification-transport.js'

const SESSION = 'main-session'
const CHAT = 'oc_demo_chat'
const THREAD = 'om_demo_topic'
const FEATURE = 'demo'
const NOW = '2026-12-21T12:00:00.000Z'

type ExecuteInput = Parameters<NotifyToolExecutor['execute']>[0]

interface Harness {
  root: string
  workspace: string
  file: string
  directory: MemoryConversationDirectory
  store: NotificationStore
  operations: NotifyOperations
  subscribe: (overrides?: Partial<NotificationSubscription>) => Promise<void>
  close: () => Promise<void>
}

async function harness(options: {
  language?: 'zh' | 'en'
  bindings?: readonly ConversationBinding[]
} = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'notification-send-'))
  const workspace = join(root, 'workspace')
  const file = join(root, 'notifications.json')
  const directory = createMemoryConversationDirectory(options.bindings ?? [{
    conversation: { chatId: CHAT, threadId: THREAD },
    sessionId: SESSION,
  }])
  const store = new NotificationStore(file)
  const operations = createNotifyOperations({
    store,
    directory,
    language: options.language ?? 'en',
    now: () => Date.parse(NOW),
  })
  return {
    root,
    workspace,
    file,
    directory,
    store,
    operations,
    subscribe: async (overrides = {}) => {
      await store.run((state) => {
        setWorkspaceSwitch(state, { workspace, enabled: true })
        subscribe(state, {
          chatId: CHAT,
          threadId: THREAD,
          workspace,
          feature: FEATURE,
          by: 'human',
          at: NOW,
          ...overrides,
        })
      })
    },
    close: async () => {
      await rm(root, { recursive: true, force: true })
    },
  }
}

function key(harness: Harness, overrides: Partial<NotificationKey> = {}): NotificationKey {
  return {
    chatId: CHAT,
    threadId: THREAD,
    workspace: harness.workspace,
    feature: FEATURE,
    eventKind: 'run.completed',
    ...overrides,
  }
}

function completedEvent(workspace: string, overrides: Partial<NotifyEvent> = {}): NotifyEvent {
  return {
    kind: 'run.completed',
    workspace,
    feature: FEATURE,
    stateVersion: 'completed:review-2',
    tickets: [{ id: '01-first', title: 'First ticket', execution: 'done', file: `.scratch/${FEATURE}/issues/01-first.md` }],
    review: { verdict: 'pass', cycle: 2 },
    ...overrides,
  }
}

function needsHumanEvent(workspace: string, overrides: Partial<NotifyEvent> = {}): NotifyEvent {
  return {
    kind: 'run.needs-human',
    workspace,
    feature: FEATURE,
    stateVersion: 'needs-human:01-first@blocked#2',
    tickets: [{ id: '01-first', title: 'First ticket', execution: 'blocked', file: `.scratch/${FEATURE}/issues/01-first.md` }],
    ...overrides,
  }
}

function orchestratorFailedEvent(workspace: string, overrides: Partial<NotifyEvent> = {}): NotifyEvent {
  return {
    kind: 'run.orchestrator-failed',
    workspace,
    feature: FEATURE,
    stateVersion: 'orchestrator-failed:model-error:2026-12-22T10:00:00.000Z',
    tickets: [],
    orchestratorFailure: {
      kind: 'model-error',
      message: 'the orchestrator stopped on a model error',
      at: '2026-12-22T10:00:00.000Z',
    },
    ...overrides,
  }
}

interface RecordingTransport {
  transport: NotifyTransport
  sent: NotifyTransportMessage[]
  state: {
    delivered?: boolean
    code?: string
    detail?: string
    error?: Error
  }
}

function recordingTransport(state: RecordingTransport['state'] = {}): RecordingTransport {
  const sent: NotifyTransportMessage[] = []
  return {
    transport: {
      name: 'recording',
      async send(message) {
        if (state.error !== undefined) throw state.error
        sent.push(message)
        if (state.delivered === false) {
          return {
            delivered: false,
            ...(state.code === undefined ? {} : { code: state.code as 'tool-failed' }),
            ...(state.detail === undefined ? {} : { detail: state.detail }),
          }
        }
        return { delivered: true }
      },
    },
    sent,
    state,
  }
}

function sender(
  harness: Harness,
  transport: NotifyTransport,
  overrides: { operations?: Pick<NotifyOperations, 'needsSend' | 'markSent'>; warnings?: string[] } = {},
): NotificationSender {
  return createNotificationSender({
    store: harness.store,
    operations: overrides.operations ?? harness.operations,
    transport,
    language: 'en',
    warn: (message) => {
      overrides.warnings?.push(message)
    },
  })
}

test('the sender is provided under a stable Host service name', () => {
  assert.equal(NOTIFY_SENDER_SERVICE_NAME, 'superagentNotify')
})

test('the Chinese template states the feature, what happened, the human action and an entry', () => {
  const event = needsHumanEvent('/workspace/demo')
  const text = renderNotification(event, 'zh')
  assert.match(text, /\[Superagent 需要人处理\] demo/u)
  assert.match(text, /feature：demo/u)
  assert.match(text, /发生了什么：/u)
  assert.match(text, /需要你做什么：/u)
  assert.match(text, /01-first/u)
  assert.match(text, /被阻塞（blocked）/u)
  assert.match(text, /\/workspace\/demo\/\.scratch\/demo\/issues\/01-first\.md/u)
  assert.match(text, /按最新执行摘要里的阻塞原因处置/u)
  assert.match(text, /superagent_task/u)
  assert.doesNotMatch(text, /在这个对话里回一句你的处置意见/u)
  assert.doesNotMatch(text, /What happened/u)
})

test('the English template states the feature, what happened, the human action and an entry', () => {
  const event = needsHumanEvent('/workspace/demo')
  const text = renderNotification(event, 'en')
  assert.match(text, /\[Superagent needs a human\] demo/u)
  assert.match(text, /feature: demo/u)
  assert.match(text, /What happened:/u)
  assert.match(text, /What you need to do:/u)
  assert.match(text, /01-first/u)
  assert.match(text, /blocked/u)
  assert.match(text, /\/workspace\/demo\/\.scratch\/demo\/issues\/01-first\.md/u)
  assert.match(text, /act on the blocking cause in the latest execution summary/u)
  assert.match(text, /in this chat/u)
  assert.doesNotMatch(text, /需要你做什么/u)
})

test('the needs-human template names each ticket’s blocked cause, latest execution summary and next step', () => {
  const event = needsHumanEvent('/workspace/demo', {
    tickets: [
      {
        id: '01-first',
        title: 'First ticket',
        execution: 'blocked',
        blockedCause: 'integration-conflict',
        file: `.scratch/${FEATURE}/issues/01-first.md`,
        lastExecution: 4,
        lastExecutionStatus: 'blocked',
        lastExecutionSummary: 'the merge of task/01 conflicted in src/a.ts',
        lastExecutionUnresolved: ['resolve the conflict in src/a.ts'],
        lastExecutionContinuation: 'resolve the conflict, then requeue the integration',
      },
      {
        id: '02-second',
        title: 'Second ticket',
        execution: 'needs-decision',
        file: `.scratch/${FEATURE}/issues/02-second.md`,
        lastExecution: 3,
        lastExecutionStatus: 'needs-decision',
        lastExecutionSummary: 'needs a wider write scope: src/outside.ts',
      },
    ],
  })

  const zh = renderNotification(event, 'zh')
  assert.match(zh, /blocked 原因：合并冲突（integration-conflict）/u)
  assert.match(zh, /最新执行摘要 #4（blocked）：the merge of task\/01 conflicted in src\/a\.ts/u)
  assert.match(zh, /未决：resolve the conflict in src\/a\.ts/u)
  assert.match(zh, /后续建议：resolve the conflict, then requeue the integration/u)
  assert.match(zh, /最新执行摘要 #3（needs-decision）：needs a wider write scope: src\/outside\.ts/u)
  assert.match(zh, /需要你做什么：票 01-first（First ticket）：先解决合并冲突/u)
  assert.match(zh, /requeue_integration/u)
  assert.match(zh, /扩大写范围并 requeue/u)
  assert.equal((zh.match(/^入口：/gmu) ?? []).length, 1, 'exactly one entry link is kept')
  assert.doesNotMatch(zh, /回一句你的处置意见/u)

  const en = renderNotification(event, 'en')
  assert.match(en, /blocked cause: merge conflict \(integration-conflict\)/u)
  assert.match(en, /latest execution summary #4 \(blocked\): the merge of task\/01 conflicted in src\/a\.ts/u)
  assert.match(en, /unresolved: resolve the conflict in src\/a\.ts/u)
  assert.match(en, /suggested continuation: resolve the conflict, then requeue the integration/u)
  assert.match(en, /latest execution summary #3 \(needs-decision\): needs a wider write scope: src\/outside\.ts/u)
  assert.match(en, /ticket 01-first（First ticket）: resolve the merge conflict first/u)
  assert.match(en, /requeue_integration/u)
  assert.match(en, /widening the write scope and requeueing/u)
  assert.equal((en.match(/^Entry: /gmu) ?? []).length, 1, 'exactly one entry link is kept')
})

test('coalesced and digest templates carry the per-ticket cause, summary and next step', () => {
  const event = needsHumanEvent('/workspace/demo', {
    tickets: [{
      id: '01-first',
      title: 'First ticket',
      execution: 'blocked',
      blockedCause: 'integration-conflict',
      file: `.scratch/${FEATURE}/issues/01-first.md`,
      lastExecution: 4,
      lastExecutionStatus: 'blocked',
      lastExecutionSummary: 'the merge of task/01 conflicted in src/a.ts',
    }],
  })
  for (const text of [
    renderCoalescedNotification([event], 'en'),
    renderDigestNotification([event], 'en'),
  ]) {
    assert.match(text, /merge conflict \(integration-conflict\)/u)
    assert.match(text, /the merge of task\/01 conflicted in src\/a\.ts/u)
    assert.match(text, /resolve the merge conflict first/u)
    assert.match(text, /requeue_integration/u)
    assert.match(text, /What you need to do:/u)
    assert.equal((text.match(/^Entry: /gmu) ?? []).length, 1, 'one entry link only')
  }
})

test('the completed template says nothing is required', () => {
  const zh = renderNotification(completedEvent('/workspace/demo'), 'zh')
  assert.match(zh, /交付完成/u)
  assert.match(zh, /1 张票全部为 done/u)
  assert.match(zh, /第 2 轮整体评审为 pass/u)
  assert.match(zh, /无需处理/u)

  const en = renderNotification(completedEvent('/workspace/demo'), 'en')
  assert.match(en, /delivery complete/u)
  assert.match(en, /all 1 tickets of this feature are done/u)
  assert.match(en, /overall review cycle 2 passed/u)
  assert.match(en, /nothing to do/u)
})

test('the batch-advanced template names the batch and says the controller continues', () => {
  const event = completedEvent('/workspace/demo', {
    kind: 'batch.advanced',
    stateVersion: 'batch-advanced:batch-9:demo@2026-12-21T10:00:00.000Z',
    tickets: [],
    review: undefined,
    batch: { batchId: 'batch-9', reviewPassedAt: '2026-12-21T10:00:00.000Z' },
  })
  const zh = renderNotification(event, 'zh')
  assert.match(zh, /批次推进/u)
  assert.match(zh, /batch-9/u)
  assert.match(zh, /无需处理/u)
  const en = renderNotification(event, 'en')
  assert.match(en, /batch advanced/u)
  assert.match(en, /batch-9/u)
  assert.match(en, /nothing to do/u)
})

test('the failed template names the streak and asks for a decision', () => {
  const event = needsHumanEvent('/workspace/demo', {
    kind: 'run.failed',
    stateVersion: 'failed:01-first:4',
    tickets: [{ id: '01-first', title: 'First ticket', execution: 'blocked', file: `.scratch/${FEATURE}/issues/01-first.md` }],
    verificationFailures: 2,
  })
  const zh = renderNotification(event, 'zh')
  assert.match(zh, /连续验证失败/u)
  assert.match(zh, /连续 2 次集成后验证失败/u)
  assert.match(zh, /修代码还是只重跑验证/u)
  const en = renderNotification(event, 'en')
  assert.match(en, /verification failed twice/u)
  assert.match(en, /failed post-integration verification 2 times in a row/u)
  assert.match(en, /fix the code or only re-run verification/u)
})

test('the orchestrator-failed template names the failure kind and message and asks for a decision', () => {
  const event = orchestratorFailedEvent('/workspace/demo', {
    stateVersion: 'orchestrator-failed:contract-tag-missing:2026-12-22T10:00:00.000Z',
    orchestratorFailure: {
      kind: 'contract-tag-missing',
      message: 'repository "repo" has no contract tag',
      at: '2026-12-22T10:00:00.000Z',
    },
  })
  const zh = renderNotification(event, 'zh')
  assert.match(zh, /\[Superagent 编排者失败\] demo/u)
  assert.match(zh, /编排者失败（contract-tag-missing）：repository "repo" has no contract tag。/u)
  assert.match(zh, /待你处理/u)
  assert.match(zh, /重新授权或重试 run/u)
  assert.match(zh, /\/workspace\/demo\/\.scratch\/demo（也可直接回复这里）/u)

  const en = renderNotification(event, 'en')
  assert.match(en, /\[Superagent orchestrator failed\] demo/u)
  assert.match(en, /the orchestrator failed \(contract-tag-missing\): repository "repo" has no contract tag\./u)
  assert.match(en, /re-authorize or retry the run/u)
  assert.match(en, /reply in this chat/u)
})

test('the dispatch-failed template renders the stop reason and the feature entry', () => {
  const event = needsHumanEvent('/workspace/demo', {
    kind: 'run.needs-human',
    stateVersion: 'needs-human:run@dispatch-failed@2026-12-21T10:00:00.000Z',
    tickets: [],
    run: {
      status: 'stopped',
      stopReason: 'dispatch-failed',
      detail: 'the requirement worktree is dirty: src/a.ts',
    },
  })
  const text = renderNotification(event, 'en')
  assert.match(text, /dispatch-failed/u)
  assert.match(text, /src\/a\.ts/u)
  assert.match(text, /\/workspace\/demo\/\.scratch\/demo \(or just reply/u)
  assert.match(text, /no ticket needs to change/u)
})

test('the orchestrator-failed template is the fixed template and dedupes by state version', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport()
    const notifications = sender(h, transport.transport)
    const event = orchestratorFailedEvent(h.workspace)
    const first = await notifications.publish(event)
    assert.equal(first.results[0].outcome, 'sent')
    assert.equal(transport.sent[0].text, renderNotification(event, 'en'), 'the urgent failure is a pure template')
    assert.match(transport.sent[0].text, /orchestrator failed \(model-error\)/u)

    const second = await notifications.publish(event)
    assert.equal(second.results[0].outcome, 'suppressed')
    assert.equal(transport.sent.length, 1)
  } finally {
    await h.close()
  }
})

test('send, sendMany and publish deliver exactly the fixed templates', async () => {
  const h = await harness()
  try {
    await h.subscribe()

    const direct = recordingTransport()
    const event = completedEvent(h.workspace)
    const sent = await sender(h, direct.transport).send(event, { chatId: CHAT, threadId: THREAD })
    assert.equal(sent.outcome, 'sent')
    assert.equal(direct.sent[0].text, renderNotification(event, 'en'))

    const grouped = recordingTransport()
    const first = completedEvent(h.workspace, { stateVersion: 'completed:review-3' })
    const second = completedEvent(h.workspace, { stateVersion: 'completed:review-4' })
    const many = await sender(h, grouped.transport).sendMany([first, second], { chatId: CHAT, threadId: THREAD })
    assert.equal(many.outcome, 'sent')
    assert.equal(grouped.sent[0].text, renderCoalescedNotification([first, second], 'en'))

    const published = recordingTransport()
    const publishedEvent = completedEvent(h.workspace, { stateVersion: 'completed:review-5' })
    const result = await sender(h, published.transport).publish(publishedEvent)
    assert.equal(result.results[0].outcome, 'sent')
    assert.equal(published.sent[0].text, renderNotification(publishedEvent, 'en'))
  } finally {
    await h.close()
  }
})

test('a subscribed event is sent once and recorded in the dedupe table', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport()
    const notifications = sender(h, transport.transport)

    const result = await notifications.publish(completedEvent(h.workspace))
    assert.equal(result.results.length, 1)
    assert.equal(result.results[0].outcome, 'sent')
    assert.equal(transport.sent.length, 1)
    assert.equal(transport.sent[0].chatId, CHAT)
    assert.equal(transport.sent[0].threadId, THREAD)
    assert.match(transport.sent[0].text, /feature: demo/u)
    assert.equal(await h.operations.needsSend(key(h), 'completed:review-2'), false)
  } finally {
    await h.close()
  }
})

test('repeating the same state version is suppressed', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport()
    const notifications = sender(h, transport.transport)
    await notifications.publish(completedEvent(h.workspace))
    const second = await notifications.publish(completedEvent(h.workspace))
    assert.equal(second.results[0].outcome, 'suppressed')
    assert.equal(transport.sent.length, 1)
  } finally {
    await h.close()
  }
})

test('a changed state version is sent again', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport()
    const notifications = sender(h, transport.transport)
    await notifications.publish(completedEvent(h.workspace))
    await notifications.publish(completedEvent(h.workspace, { stateVersion: 'completed:review-3' }))
    assert.equal(transport.sent.length, 2)
  } finally {
    await h.close()
  }
})

test('no subscription means no send at all', async () => {
  const h = await harness()
  try {
    const transport = recordingTransport()
    const notifications = sender(h, transport.transport)
    const result = await notifications.publish(completedEvent(h.workspace))
    assert.deepEqual(result.results, [])
    assert.equal(transport.sent.length, 0)

    const direct = await notifications.send(completedEvent(h.workspace), { chatId: CHAT, threadId: THREAD })
    assert.equal(direct.outcome, 'suppressed')
    assert.equal(transport.sent.length, 0)
  } finally {
    await h.close()
  }
})

test('the workspace switch defaults off, so a subscription target alone sends nothing', async () => {
  const h = await harness()
  try {
    await h.store.run(state => subscribe(state, {
      chatId: CHAT,
      threadId: THREAD,
      workspace: h.workspace,
      feature: FEATURE,
      by: 'human',
      at: NOW,
    }))
    const transport = recordingTransport()
    const notifications = sender(h, transport.transport)
    const result = await notifications.publish(completedEvent(h.workspace))
    assert.deepEqual(result.results, [], 'the default-off workspace switch suppresses the event')
    assert.equal(transport.sent.length, 0)
    assert.equal(await h.operations.needsSend(key(h), 'completed:review-2'), false)
  } finally {
    await h.close()
  }
})

test('a workspace switch on with the feature switch off sends nothing, and turning the feature on sends', async () => {
  const h = await harness()
  try {
    await h.store.run((state) => {
      setWorkspaceSwitch(state, { workspace: h.workspace, enabled: true, chatId: CHAT, threadId: THREAD })
      setFeatureSwitch(state, { workspace: h.workspace, feature: FEATURE, enabled: false })
    })
    const transport = recordingTransport()
    const notifications = sender(h, transport.transport)
    const off = await notifications.publish(completedEvent(h.workspace))
    assert.deepEqual(off.results, [], 'the feature switch off suppresses even with the workspace switch on')
    assert.equal(transport.sent.length, 0)
    assert.equal(await h.operations.needsSend(key(h), 'completed:review-2'), false)

    await h.store.run(state => setFeatureSwitch(state, {
      workspace: h.workspace,
      feature: FEATURE,
      enabled: true,
    }))
    const on = await notifications.publish(completedEvent(h.workspace))
    assert.equal(on.results[0]?.outcome, 'sent')
    assert.equal(transport.sent.length, 1)
  } finally {
    await h.close()
  }
})

test('the workspace switch target notifies a default-on feature with no subscription record', async () => {
  const h = await harness()
  try {
    await h.store.run(state => setWorkspaceSwitch(state, {
      workspace: h.workspace,
      enabled: true,
      chatId: CHAT,
      threadId: THREAD,
    }))
    const transport = recordingTransport()
    const notifications = sender(h, transport.transport)
    const result = await notifications.publish(completedEvent(h.workspace))
    assert.equal(result.results.length, 1)
    assert.equal(result.results[0]?.outcome, 'sent')
    assert.equal(transport.sent.length, 1)
    assert.equal(transport.sent[0]?.chatId, CHAT)
    assert.equal(transport.sent[0]?.threadId, THREAD)

    await h.store.run(state => setWorkspaceSwitch(state, {
      workspace: h.workspace,
      enabled: false,
    }))
    const suppressed = await notifications.publish(completedEvent(h.workspace, { stateVersion: 'completed:review-3' }))
    assert.deepEqual(suppressed.results, [], 'turning the workspace switch off suppresses the next version')
    assert.equal(transport.sent.length, 1)
  } finally {
    await h.close()
  }
})

test('an empty target chat fails without throwing', async () => {
  const h = await harness()
  try {
    const transport = recordingTransport()
    const notifications = sender(h, transport.transport)
    const result = await notifications.send(completedEvent(h.workspace), { chatId: '   ' })
    assert.equal(result.outcome, 'failed')
    assert.match(result.reason ?? '', /non-empty chatId/u)
    assert.equal(transport.sent.length, 0)
  } finally {
    await h.close()
  }
})

test('an unbound conversation is suppressed before the transport is called', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    h.directory.unbind({ chatId: CHAT, threadId: THREAD })
    const transport = recordingTransport()
    const notifications = sender(h, transport.transport)
    const result = await notifications.send(completedEvent(h.workspace), { chatId: CHAT, threadId: THREAD })
    assert.equal(result.outcome, 'suppressed')
    assert.equal(transport.sent.length, 0)
  } finally {
    await h.close()
  }
})

test('several subscribed threads of one chat still receive one message', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    await h.subscribe({ chatId: CHAT, threadId: 'om_second_topic' })
    const transport = recordingTransport()
    const notifications = sender(h, transport.transport)
    const result = await notifications.publish(completedEvent(h.workspace))
    assert.equal(result.results.length, 1)
    assert.equal(transport.sent.length, 1)
  } finally {
    await h.close()
  }
})

test('two subscribed chats each receive the event', async () => {
  const h = await harness({
    bindings: [
      { conversation: { chatId: CHAT, threadId: THREAD }, sessionId: SESSION },
      { conversation: { chatId: 'oc_second_chat' }, sessionId: SESSION },
    ],
  })
  try {
    await h.subscribe()
    await h.subscribe({ chatId: 'oc_second_chat', threadId: undefined })
    const transport = recordingTransport()
    const notifications = sender(h, transport.transport)
    const result = await notifications.publish(completedEvent(h.workspace))
    assert.deepEqual(result.results.map(entry => [entry.chatId, entry.outcome]), [
      [CHAT, 'sent'],
      ['oc_second_chat', 'sent'],
    ])
    assert.equal(transport.sent.length, 2)
  } finally {
    await h.close()
  }
})

test('a failed transport logs a warning and leaves the version unsent for a retry', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport({ delivered: false, code: 'transport-unavailable', detail: 'no gateway' })
    const warnings: string[] = []
    const notifications = sender(h, transport.transport, { warnings })

    const first = await notifications.publish(completedEvent(h.workspace))
    assert.equal(first.results[0].outcome, 'failed')
    assert.equal(first.results[0].code, 'transport-unavailable')
    assert.match(first.results[0].reason ?? '', /no gateway/u)
    assert.equal(warnings.length, 1)
    assert.equal(await h.operations.needsSend(key(h), 'completed:review-2'), true)

    transport.state.delivered = true
    const second = await notifications.publish(completedEvent(h.workspace))
    assert.equal(second.results[0].outcome, 'sent')
    assert.equal(await h.operations.needsSend(key(h), 'completed:review-2'), false)
  } finally {
    await h.close()
  }
})

test('a throwing transport never escapes and leaves the version unsent', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport({ error: new Error('socket closed') })
    const warnings: string[] = []
    const notifications = sender(h, transport.transport, { warnings })
    const result = await notifications.publish(completedEvent(h.workspace))
    assert.equal(result.results[0].outcome, 'failed')
    assert.match(result.results[0].reason ?? '', /socket closed/u)
    assert.equal(warnings.length, 1)
    assert.equal(await h.operations.needsSend(key(h), 'completed:review-2'), true)
  } finally {
    await h.close()
  }
})

test('a failing dedupe check never sends and never throws', async () => {
  const h = await harness()
  try {
    const transport = recordingTransport()
    const warnings: string[] = []
    const notifications = sender(h, transport.transport, {
      warnings,
      operations: {
        needsSend: async () => {
          throw new Error('state file is corrupt')
        },
        markSent: async () => true,
      },
    })
    const result = await notifications.send(completedEvent(h.workspace), { chatId: CHAT, threadId: THREAD })
    assert.equal(result.outcome, 'failed')
    assert.match(result.reason ?? '', /state file is corrupt/u)
    assert.equal(transport.sent.length, 0)
    assert.equal(warnings.length, 1)
  } finally {
    await h.close()
  }
})

test('a failing markSent still reports the delivered message and warns', async () => {
  const h = await harness()
  try {
    const transport = recordingTransport()
    const warnings: string[] = []
    const notifications = sender(h, transport.transport, {
      warnings,
      operations: {
        needsSend: async () => true,
        markSent: async () => {
          throw new Error('disk full')
        },
      },
    })
    const result = await notifications.send(completedEvent(h.workspace), { chatId: CHAT, threadId: THREAD })
    assert.equal(result.outcome, 'sent')
    assert.equal(transport.sent.length, 1)
    assert.match(warnings[0] ?? '', /disk full/u)
  } finally {
    await h.close()
  }
})

test('a state read failure during publish warns and sends nothing', async () => {
  const h = await harness()
  try {
    const transport = recordingTransport()
    const warnings: string[] = []
    const notifications = createNotificationSender({
      store: {
        read: async () => {
          throw new Error('cannot read notifications.json')
        },
      } as unknown as NotificationStore,
      operations: h.operations,
      transport: transport.transport,
      language: 'en',
      warn: (message) => {
        warnings.push(message)
      },
    })
    const result = await notifications.publish(completedEvent(h.workspace))
    assert.deepEqual(result.results, [])
    assert.equal(transport.sent.length, 0)
    assert.match(warnings[0] ?? '', /cannot read notifications\.json/u)
  } finally {
    await h.close()
  }
})

test('the tool transport degrades quietly when no tool executor exists', async () => {
  const transport = createToolNotifyTransport()
  assert.equal(transport.name, `tool:${FEISHU_SEND_TOOL_NAME}`)
  const result = await transport.send({ chatId: CHAT, text: 'hello' })
  assert.equal(result.delivered, false)
  assert.equal(result.code, 'transport-unavailable')
  assert.match(result.detail ?? '', /no tool executor/u)
})

test('the tool transport calls feishu_send_to_chat with the chat and rendered text', async () => {
  const calls: ExecuteInput[] = []
  let resolvedAgent: unknown
  const executor: NotifyToolExecutor = {
    async execute(input) {
      calls.push(input)
      return { results: [{ result: { isError: false } }] }
    },
  }
  const transport = createToolNotifyTransport({
    tools: executor,
    agent: async (message: NotifyTransportMessage) => {
      resolvedAgent = `agent:${message.chatId}`
      return resolvedAgent
    },
  })
  const result = await transport.send({ chatId: CHAT, threadId: THREAD, text: 'body' })
  assert.deepEqual(result, { delivered: true })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].calls.length, 1)
  const call = calls[0].calls[0]
  assert.equal(call.name, FEISHU_SEND_TOOL_NAME)
  assert.equal(call.type, 'tool-call')
  assert.deepEqual(JSON.parse(call.arguments), { chat: THREAD, text: 'body' })
  assert.equal(calls[0].agent, resolvedAgent)
})

test('a chat-level send names the chat id in the gateway call', async () => {
  const calls: ExecuteInput[] = []
  const transport = createToolNotifyTransport({
    tools: {
      async execute(input) {
        calls.push(input)
        return { results: [{ result: { isError: false } }] }
      },
    },
  })
  await transport.send({ chatId: CHAT, text: 'body' })
  assert.deepEqual(JSON.parse(calls[0].calls[0].arguments), { chat: CHAT, text: 'body' })
})

test('the tool transport maps an unknown tool to tool-unavailable', async () => {
  const transport = createToolNotifyTransport({
    tools: {
      async execute() {
        return {
          results: [{
            result: {
              isError: true,
              error: { message: 'Unknown tool "feishu_send_to_chat"', info: { code: 'UNKNOWN_TOOL' } },
            },
          }],
        }
      },
    },
  })
  const result = await transport.send({ chatId: CHAT, text: 'body' })
  assert.equal(result.delivered, false)
  assert.equal(result.code, 'tool-unavailable')
  assert.match(result.detail ?? '', /Unknown tool/u)
})

test('the tool transport maps a thrown UNKNOWN_TOOL to tool-unavailable', async () => {
  const transport = createToolNotifyTransport({
    tools: {
      async execute() {
        throw Object.assign(new Error('no such tool'), { code: 'UNKNOWN_TOOL' })
      },
    },
  })
  const result = await transport.send({ chatId: CHAT, text: 'body' })
  assert.equal(result.delivered, false)
  assert.equal(result.code, 'tool-unavailable')
})

test('the tool transport maps a thrown failure and an empty result to tool-failed', async () => {
  const thrown = createToolNotifyTransport({
    tools: {
      async execute() {
        throw new Error('transport exploded')
      },
    },
  })
  const failed = await thrown.send({ chatId: CHAT, text: 'body' })
  assert.equal(failed.code, 'tool-failed')
  assert.match(failed.detail ?? '', /transport exploded/u)

  const empty = createToolNotifyTransport({
    tools: {
      async execute() {
        return { results: [] }
      },
    },
  })
  const missing = await empty.send({ chatId: CHAT, text: 'body' })
  assert.equal(missing.delivered, false)
  assert.equal(missing.code, 'tool-failed')
})

test('the tool transport rejects an invalid message before touching tools', async () => {
  let called = false
  const transport = createToolNotifyTransport({
    tools: {
      async execute() {
        called = true
        return { results: [{ result: { isError: false } }] }
      },
    },
  })
  const result = await transport.send({ chatId: CHAT, text: '   ' })
  assert.equal(result.delivered, false)
  assert.equal(result.code, 'invalid-message')
  assert.equal(called, false)
})

test('the sender renders and delivers through the tool transport end to end', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const calls: ExecuteInput[] = []
    const transport = createToolNotifyTransport({
      tools: {
        async execute(input) {
          calls.push(input)
          return { results: [{ result: { isError: false } }] }
        },
      },
    })
    const notifications = createNotificationSender({
      store: h.store,
      operations: h.operations,
      transport,
      language: 'zh',
      warn: () => undefined,
    })
    const result = await notifications.publish(needsHumanEvent(h.workspace))
    assert.equal(result.results[0].outcome, 'sent')
    assert.equal(calls.length, 1)
    const body = JSON.parse(calls[0].calls[0].arguments) as { chat: string; text: string }
    assert.equal(body.chat, THREAD, 'the thread-targeted event names the topic id')
    assert.match(body.text, /\[Superagent 需要人处理\] demo/u)
    assert.match(body.text, /需要你做什么/u)
    assert.match(body.text, /01-first/u)
    assert.equal(await h.operations.needsSend(key(h, { eventKind: 'run.needs-human' }), 'needs-human:01-first@blocked#2'), false)
  } finally {
    await h.close()
  }
})
