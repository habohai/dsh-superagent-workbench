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
  notificationBatchIdempotencyKey,
  notificationIdempotencyKey,
  renderCoalescedNotification,
  renderDigestNotification,
  renderNotification,
} from '../src/notification-send.js'
import type { NotificationSender } from '../src/notification-send.js'
import { createNotifyOperations } from '../src/notify-operations.js'
import type { NotifyOperations } from '../src/notify-operations.js'
import { NotificationStore, dedupeKey, setFeatureSwitch, setWorkspaceSwitch, subscribe } from '../src/notification-store.js'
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
import {
  createLarkCliNotifyTransport,
  LARK_CLI_IDEMPOTENCY_KEY_LIMIT,
  larkCliIdempotencyKey,
  splitPostMarkdown,
} from '../src/notification-lark.js'
import type {
  LarkPostPayload,
  NotifySubprocessHandle,
  NotifySubprocessRuntime,
  NotifySubprocessSpawnSpec,
} from '../src/notification-lark.js'
import {
  createCardRoutingNotifyTransport,
  createLarkCliInteractiveCardTransport,
} from '../src/notification-card.js'
import type { FeishuCardJson } from '../src/notification-card.js'
import { Config as ConfigSchema } from '../src/config.js'

const SESSION = 'main-session'
const CHAT = 'oc_demo_chat'
const THREAD = 'om_demo_topic'
const FEATURE = 'demo'
const NOW = '2026-12-21T12:00:00.000Z'

type ExecuteInput = Parameters<NotifyToolExecutor['execute']>[0]

interface DecisionButton {
  tag?: string
  type?: string
  width?: string
  disabled?: boolean
  text: { content: string }
  value: Record<string, unknown>
  behaviors?: Array<{ type?: string; value?: Record<string, unknown> }>
}

interface DecisionColumn {
  tag?: string
  width?: string
  weight?: number
  elements?: DecisionButton[]
}

interface DecisionColumnSet {
  tag: string
  flex_mode?: string
  content?: string
  columns?: DecisionColumn[]
}

/**
 * Assert a decision card's 2×2 grid is two explicit equal-width `column_set`
 * rows of direct buttons (Card 2.0, `flex_mode: 'none'`, weight 1 each) and
 * every button fills its column (`width: 'fill'`).
 */
function assertEqualColumnGrid(elements: readonly DecisionColumnSet[], message: string): DecisionColumn[][] {
  const rows = elements.filter(element => element.tag === 'column_set')
  assert.equal(rows.length, 2, `${message}: two button rows`)
  assert.equal(elements.some(element => element.tag === 'action'), false, `${message}: no legacy action + bisected rows`)
  for (const row of rows) {
    assert.equal(row.flex_mode, 'none', `${message}: weighted widths stay in effect`)
    assert.deepEqual(row.columns?.map(column => column.width), ['weighted', 'weighted'], `${message}: weighted columns`)
    assert.deepEqual(row.columns?.map(column => column.weight), [1, 1], `${message}: equal column weights`)
    assert.deepEqual(
      row.columns?.map(column => (column.elements ?? []).map(element => element.tag)),
      [['button'], ['button']],
      `${message}: one direct button per column`,
    )
    assert.deepEqual(
      row.columns?.map(column => (column.elements ?? []).map(element => element.width)),
      [['fill'], ['fill']],
      `${message}: every button fills its equal-width column`,
    )
  }
  const layout = rows.map(row => (row.columns ?? []).map(column => `${column.width}:${column.weight}`))
  assert.deepEqual(layout[1], layout[0], `${message}: both rows share the same column edges`)
  return rows.map(row => row.columns ?? [])
}

function columnButtons(columns: DecisionColumn[][]): DecisionButton[] {
  return columns
    .flatMap(row => row.flatMap(column => (column.elements ?? []).filter(element => element.tag === 'button')))
    .map(button => button.value === undefined && button.behaviors?.[0]?.value !== undefined
      ? { ...button, value: button.behaviors[0].value }
      : button)
}


/**
 * The legacy per-ticket card's three-button rows: one Card 2.0 `column_set`
 * per actionable item with `flex_mode: 'none'`, three `weighted` columns of
 * weight 1 and one `width: 'fill'` button per column. Callback payloads are
 * read from `behaviors[0].value` by `columnButtons`.
 */
function assertNeedsHumanButtonRows(
  elements: readonly DecisionColumnSet[],
  expectedRows: number,
  message: string,
): DecisionButton[] {
  const rows = elements.filter(element => element.tag === 'column_set')
  assert.equal(rows.length, expectedRows, `${message}: one row per actionable item`)
  assert.equal(elements.some(element => element.tag === 'action'), false, `${message}: no Card 1.0 action row`)
  for (const row of rows) {
    assert.equal(row.flex_mode, 'none', `${message}: weighted widths stay in effect`)
    assert.deepEqual(row.columns?.map(column => column.width), ['weighted', 'weighted', 'weighted'], `${message}: weighted columns`)
    assert.deepEqual(row.columns?.map(column => column.weight), [1, 1, 1], `${message}: equal column weights`)
    assert.deepEqual(
      row.columns?.map(column => (column.elements ?? []).map(element => element.tag)),
      [['button'], ['button'], ['button']],
      `${message}: one direct button per column`,
    )
    assert.deepEqual(
      row.columns?.map(column => (column.elements ?? []).map(element => element.width)),
      [['fill'], ['fill'], ['fill']],
      `${message}: every button fills its equal-width column`,
    )
    for (const button of (row.columns ?? []).flatMap(column => column.elements ?? [])) {
      assert.equal(button.value, undefined, `${message}: Card 2.0 buttons use behaviors, not a top-level value`)
      assert.equal(button.behaviors?.[0]?.type, 'callback', `${message}: callback behaviors`)
      assert.notEqual(button.behaviors?.[0]?.value, undefined, `${message}: callback payload in behaviors[0].value`)
    }
  }
  return columnButtons(rows.map(row => row.columns ?? []))
}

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
    tickets: [],
    review: { verdict: 'pass', cycle: 2 },
    delivery: {
      title: '登录改造已完成',
      summary: '新的登录流程已经上线，旧入口仍然可用。',
    },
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

/**
 * Mirror of habo-assistant's `decideReply` markers (`src/format/decide.ts`).
 *
 * The gateway repository is outside this workspace, so the test copies only the
 * pure decision table: supported Markdown markers turn a reply into a Feishu
 * `post`; a header + delimiter table would be a table, which Feishu `post`
 * cannot render and this ticket forbids.
 */
const GATEWAY_MARKERS: ReadonlyArray<readonly [string, RegExp]> = [
  ['bold', /\*\*[^*\n]+\*\*/],
  ['italic', /(?:^|[^*\w])\*[^*\n]+\*(?!\*)/],
  ['strike', /~~[^~\n]+~~/],
  ['inline-code', /`[^`\n]+`/],
  ['code-block', /```/],
  ['heading', /^#{1,6}\s+\S/m],
  ['list', /^\s*(?:[-*+]|\d+\.)\s+\S/m],
  ['quote', /^\s*>\s+\S/m],
  ['link', /\[[^\]\n]+\]\([^)\n]+\)/],
]

function gatewayMarkdownMarkers(text: string): string[] {
  return GATEWAY_MARKERS.filter(([, pattern]) => pattern.test(text)).map(([name]) => name)
}

function gatewayHasMarkdownTable(text: string): boolean {
  const lines = text.split('\n')
  for (let index = 1; index < lines.length; index += 1) {
    const header = lines[index - 1] ?? ''
    const delimiter = lines[index] ?? ''
    if ((header.match(/\|/g) ?? []).length < 2) continue
    if (!/^\s*\|?[\s:-]*-[\s|:-]*\|?\s*$/.test(delimiter)) continue
    if (!/[-]{2,}/.test(delimiter)) continue
    return true
  }
  return false
}

/** Same post/text decision as the gateway's `decideReply`. */
function gatewayReplyKind(text: string): 'text' | 'post' {
  if (text.trim() === '') return 'text'
  const hasMarker = gatewayMarkdownMarkers(text).length > 0
  if (!hasMarker && !gatewayHasMarkdownTable(text)) return 'text'
  return 'post'
}

interface RecordingTransport {
  transport: NotifyTransport
  sent: NotifyTransportMessage[]
  state: {
    delivered?: boolean
    code?: string
    detail?: string
    error?: Error
    messageId?: string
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
        return {
          delivered: true,
          ...(state.messageId === undefined ? {} : { messageId: state.messageId }),
        }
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

test('the Chinese template is a concise one-screen summary without local paths or an entry field', () => {
  const event = needsHumanEvent('/workspace/demo')
  const text = renderNotification(event, 'zh')
  assert.match(text, /^## \[Superagent 需要人处理\] demo$/mu)
  assert.match(text, /^- `01-first` · First ticket — 被阻塞（blocked）：等待人工处置$/mu)
  assert.match(text, /^\*\*下一步：\*\* ./mu)
  assert.match(text, /^\*\*回复选项\*\*：回复 `1` 按建议 \/ `2` 拒绝 \/ `3` 挂起$/mu)
  assert.match(text, /^1\. \*\*按建议处理\*\*/mu)
  assert.match(text, /^2\. \*\*拒绝\*\*/mu)
  assert.match(text, /^3\. \*\*挂起\*\*/mu)
  assert.doesNotMatch(text, /\/Users\/|\.scratch\/|worker-session:/u)
  assert.doesNotMatch(text, /^入口：|^Entry: /mu)
  assert.doesNotMatch(text, /What happened/u)
  assert.equal((text.match(/First ticket/gu) ?? []).length, 1, 'the ticket title appears only once')
})

test('the English template is a concise one-screen summary without local paths or an entry field', () => {
  const event = needsHumanEvent('/workspace/demo')
  const text = renderNotification(event, 'en')
  assert.match(text, /^## \[Superagent needs a human\] demo$/mu)
  assert.match(text, /^- `01-first` · First ticket — blocked: waiting for a human$/mu)
  assert.match(text, /^\*\*Next step:\*\* ./mu)
  assert.match(text, /^\*\*Reply options\*\*: reply `1` to act on the suggestion \/ `2` to decline \/ `3` to hold$/mu)
  assert.match(text, /^1\. \*\*Act on the suggestion\*\*/mu)
  assert.match(text, /^2\. \*\*Decline\*\*/mu)
  assert.match(text, /^3\. \*\*Hold\*\*/mu)
  assert.doesNotMatch(text, /\/Users\/|\.scratch\/|worker-session:/u)
  assert.doesNotMatch(text, /^Entry: /mu)
  assert.doesNotMatch(text, /需要你做什么/u)
  assert.equal((text.match(/First ticket/gu) ?? []).length, 1, 'the ticket title appears only once')
})

test('needs-human notifications are Feishu post Markdown: heading, bold, list and inline code, with no table', () => {
  const blocked = needsHumanEvent('/workspace/demo', {
    tickets: [{
      id: '01-first',
      title: 'First ticket',
      execution: 'blocked',
      blockedCause: 'integration-conflict',
      file: `.scratch/${FEATURE}/issues/01-first.md`,
    }],
  })
  const review = needsHumanEvent('/workspace/demo', {
    stateVersion: 'needs-human:review@findings@cycle-3',
    deferred: true,
    tickets: [{ id: '02-draft', title: 'Draft follow-up', execution: 'draft' }],
    review: { verdict: 'findings', cycle: 3 },
    run: { status: 'needs-decision' },
  })
  const dispatch = needsHumanEvent('/workspace/demo', {
    stateVersion: 'needs-human:run@dispatch-failed@2026-12-21T10:00:00.000Z',
    tickets: [],
    run: { status: 'stopped', stopReason: 'dispatch-failed', detail: 'the requirement worktree is dirty: src/a.ts' },
  })
  const draftOnly = needsHumanEvent('/workspace/demo', {
    stateVersion: 'needs-human:02-draft@draft#0~Draft follow-up',
    deferred: true,
    tickets: [{ id: '02-draft', title: 'Draft follow-up', execution: 'draft' }],
  })
  for (const [name, event] of [
    ['blocked', blocked],
    ['review findings', review],
    ['dispatch failed', dispatch],
    ['draft', draftOnly],
  ] as const) {
    for (const language of ['zh', 'en'] as const) {
      const text = renderNotification(event, language)
      const markers = gatewayMarkdownMarkers(text)
      assert.ok(markers.includes('heading'), `${name}/${language}: a heading marker is present`)
      assert.ok(markers.includes('bold'), `${name}/${language}: a bold marker is present`)
      assert.ok(markers.includes('list'), `${name}/${language}: a list marker is present`)
      assert.ok(markers.includes('inline-code'), `${name}/${language}: an inline-code marker is present`)
      assert.equal(gatewayHasMarkdownTable(text), false, `${name}/${language}: no table syntax`)
      assert.equal(gatewayReplyKind(text), 'post', `${name}/${language}: the gateway routes this to a post`)
    }
  }
})

test('the non-needs-human readable text fallbacks also keep Feishu post Markdown formatting', () => {
  const workspace = '/workspace/demo'
  const completed = completedEvent(workspace)
  const orchestrator = orchestratorFailedEvent(workspace)
  const events: NotifyEvent[] = [completed, orchestrator]

  for (const event of events) {
    for (const language of ['zh', 'en'] as const) {
      const label = `${event.kind}/${language}`
      const text = renderNotification(event, language)
      const markers = gatewayMarkdownMarkers(text)
      assert.ok(markers.includes('heading'), `${label}: a heading marker is present`)
      assert.ok(markers.includes('bold'), `${label}: a bold marker is present`)
      assert.equal(gatewayHasMarkdownTable(text), false, `${label}: no table syntax`)
      assert.equal(gatewayReplyKind(text), 'post', `${label}: the gateway routes this to a post`)
      assert.doesNotMatch(text, /\/workspace\/demo|\.scratch\//u, `${label}: no local path`)
    }
  }

  for (const language of ['zh', 'en'] as const) {
    for (const text of [
      renderCoalescedNotification([orchestrator, needsHumanEvent(workspace)], language),
      renderDigestNotification([orchestrator, needsHumanEvent(workspace)], language),
    ]) {
      const label = `grouped/${language}`
      const markers = gatewayMarkdownMarkers(text)
      assert.ok(markers.includes('heading'), `${label}: a heading marker is present`)
      assert.ok(markers.includes('bold'), `${label}: a bold marker is present`)
      assert.ok(markers.includes('list'), `${label}: a list marker is present`)
      assert.ok(markers.includes('inline-code'), `${label}: an inline-code marker is present`)
      assert.equal(gatewayHasMarkdownTable(text), false, `${label}: no table syntax`)
      assert.equal(gatewayReplyKind(text), 'post', `${label}: the gateway routes this to a post`)
      assert.doesNotMatch(text, /\/workspace\/demo|\.scratch\//u, `${label}: no local path`)
    }
  }
})

test('the reply options stay specific to this event and explain one short consequence per choice', () => {
  const blocked = renderNotification(needsHumanEvent('/workspace/demo', {
    tickets: [{
      id: '01-first',
      title: 'First ticket',
      execution: 'blocked',
      blockedCause: 'integration-conflict',
      file: `.scratch/${FEATURE}/issues/01-first.md`,
    }],
  }), 'zh')
  assert.match(blocked, /^1\. \*\*按建议处理\*\*：解冲突后 `requeue_integration`.*票回到 `review`/mu)
  assert.match(blocked, /^2\. \*\*拒绝\*\*：不按建议处理.*`cancel`.*`dropped`/mu)
  assert.match(blocked, /^3\. \*\*挂起\*\*：.*不会重复提醒/mu)
  const blockedOptions = blocked.split('\n').filter(line => /^\d\. \*\*/.test(line)).join('\n')
  assert.doesNotMatch(blockedOptions, /01-first|First ticket/u, 'reply options do not repeat the ticket title')
  assert.doesNotMatch(blockedOptions, /^.*票 `01-first`/mu)
  assert.doesNotMatch(blocked, /回一句处置意见/u)

  const review = renderNotification(needsHumanEvent('/workspace/demo', {
    stateVersion: 'needs-human:review@findings@cycle-3',
    deferred: true,
    tickets: [{ id: '02-draft', title: 'Draft follow-up', execution: 'draft' }],
    review: { verdict: 'findings', cycle: 3 },
    run: { status: 'needs-decision' },
  }), 'en')
  assert.match(review, /^1\. \*\*Act on the suggestion\*\*: .*The overall review findings \(cycle 3\): edit or add tickets/mu)
  assert.match(review, /^2\. \*\*Decline\*\*: .*The overall review findings \(cycle 3\): do not adopt them/mu)
  assert.match(review, /`superagent_review`/u)
  const reviewOne = review.split('\n').find(line => line.startsWith('1. ')) ?? ''
  assert.doesNotMatch(reviewOne, /Draft follow-up|02-draft/u, 'option 1 does not repeat the draft ticket title')

  const dispatch = renderNotification(needsHumanEvent('/workspace/demo', {
    stateVersion: 'needs-human:run@dispatch-failed@2026-12-21T10:00:00.000Z',
    tickets: [],
    run: { status: 'stopped', stopReason: 'dispatch-failed', detail: 'the requirement worktree is dirty: src/a.ts' },
  }), 'en')
  assert.match(dispatch, /^1\. \*\*Act on the suggestion\*\*: Fix the failure.*re-authorizes or retries the run/mu)
  assert.match(dispatch, /^2\. \*\*Decline\*\*: Do not retry; the run stays stopped/mu)

  const draft = renderNotification(needsHumanEvent('/workspace/demo', {
    stateVersion: 'needs-human:02-draft@draft#0~Draft follow-up',
    deferred: true,
    tickets: [{ id: '02-draft', title: 'Draft follow-up', execution: 'draft' }],
  }), 'zh')
  assert.match(draft, /^1\. \*\*按建议处理\*\*：审阅后用.*`set_execution` 把它定稿为 `pending`.*可调度/mu)
  assert.match(draft, /^2\. \*\*拒绝\*\*：不定稿.*`cancel`/mu)
  const draftOptions = draft.split('\n').filter(line => /^\d\. \*\*/.test(line)).join('\n')
  assert.doesNotMatch(draftOptions, /02-draft|Draft follow-up/u, 'reply options do not repeat the draft ticket title')
})

test('the needs-human template shows one short ticket line, a single next step and no raw execution sections', () => {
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
        lastExecutionSummary: 'the merge of task/01 conflicted in src/a.ts. This second sentence is not shown.',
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
  assert.match(zh, /^- `01-first` · First ticket — 被阻塞（blocked）：合并冲突（integration-conflict）；the merge of task\/01 conflicted in src\/a\.ts\.$/mu)
  assert.match(zh, /^- `02-second` · Second ticket — 等待决策（needs-decision）：needs a wider write scope: src\/outside\.ts$/mu)
  assert.match(zh, /^\*\*下一步：\*\* resolve the conflict, then requeue the integration；在对话里回答待决问题，由领域主责用 `superagent_task` 的 `answer` 写进票并回到 `pending` 重跑。$/mu)
  assert.match(zh, /requeue_integration/u)
  assert.match(zh, /`answer`/u)
  assert.doesNotMatch(zh, /未决|后续建议|最新执行摘要/u)
  assert.doesNotMatch(zh, /resolve the conflict in src\/a\.ts/u, 'the unresolved item stays in the ticket')
  assert.doesNotMatch(zh, /This second sentence is not shown/u, 'only the summary first sentence is quoted')
  assert.doesNotMatch(zh, /^入口：/mu)
  assert.equal((zh.match(/First ticket/gu) ?? []).length, 1, 'the first ticket title appears once')
  assert.equal((zh.match(/Second ticket/gu) ?? []).length, 1, 'the second ticket title appears once')
  assert.doesNotMatch(zh, /回一句你的处置意见/u)

  const en = renderNotification(event, 'en')
  assert.match(en, /^- `01-first` · First ticket — blocked: merge conflict \(integration-conflict\); the merge of task\/01 conflicted in src\/a\.ts\.$/mu)
  assert.match(en, /^- `02-second` · Second ticket — needs-decision: needs a wider write scope: src\/outside\.ts$/mu)
  assert.match(en, /^\*\*Next step:\*\* resolve the conflict, then requeue the integration; answer the open question/mu)
  assert.match(en, /`answer`/u)
  assert.doesNotMatch(en, /unresolved|suggested continuation|latest execution summary/iu)
  assert.doesNotMatch(en, /resolve the conflict in src\/a\.ts/u, 'the unresolved item stays in the ticket')
  assert.doesNotMatch(en, /This second sentence is not shown/u, 'only the summary first sentence is quoted')
  assert.doesNotMatch(en, /^Entry: /mu)
  assert.equal((en.match(/First ticket/gu) ?? []).length, 1, 'the first ticket title appears once')
  assert.equal((en.match(/Second ticket/gu) ?? []).length, 1, 'the second ticket title appears once')
})

test('coalesced and digest templates reuse the concise ticket line, next step and reply block', () => {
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
    assert.match(text, /resolve the merge conflict, then have the Domain Lead `requeue_integration`; the ticket returns to `review`/u)
    assert.match(text, /^  - \*\*What you need to do:\*\* /mu)
    assert.match(text, /^\*\*Reply options\*\*/mu)
    assert.match(text, /^1\. \*\*Act on the suggestion\*\*/mu)
    assert.match(text, /^3\. \*\*Hold\*\*/mu)
    assert.match(text, /`01-first` · First ticket/u)
    assert.doesNotMatch(text, /^Entry: /mu)
    assert.doesNotMatch(text, /\/workspace\/demo|\.scratch\//u)
    assert.doesNotMatch(text, /\[Superagent|event\(s\)|folded|coalescing window|合并窗口|被折叠|feature /u,
      'no internal scheduling wording or counts survive')
    assert.match(text, /^\*\*Needs your decision or action\*\*$/mu, 'items needing a person come first')
    assert.match(text, /^### Some items need your attention · requirement `demo`$/mu,
      'no displayTitle: the event title is the requirement heading and the slug stays secondary')
    assert.equal(/目前不需要你操作|Nothing is needed from you right now/u.test(text), false,
      'a summary with an action item never claims no action is needed')
    assert.equal((text.match(/First ticket/gu) ?? []).length, 1, 'the ticket title appears once in the grouped message')
  }
})

test('the delivery template is three lines built from the written title and summary', () => {
  const zh = renderNotification(completedEvent('/workspace/demo'), 'zh')
  assert.equal(zh, [
    '## 登录改造已完成',
    '',
    '**交付了什么：** 新的登录流程已经上线，旧入口仍然可用。',
    '**结果如何：** 整体验收通过。',
    '**是否需要人操作：** 无需处理。',
    '',
  ].join('\n'))
  assert.doesNotMatch(zh, /回复选项|Reply options|demo|01-first|\.scratch\//u,
    'no reply options, no feature directory and no ticket id')

  const en = renderNotification(completedEvent('/workspace/demo'), 'en')
  assert.equal(en, [
    '## 登录改造已完成',
    '',
    '**What was delivered:** 新的登录流程已经上线，旧入口仍然可用。',
    '**The result:** the overall review passed.',
    '**Do you need to do anything:** nothing to do.',
    '',
  ].join('\n'))
})

test('the orchestrator-failed template is a short alert: what happened and what you need to do', () => {
  const event = orchestratorFailedEvent('/workspace/demo', {
    stateVersion: 'orchestrator-failed:contract-tag-missing:2026-12-22T10:00:00.000Z',
    orchestratorFailure: {
      kind: 'contract-tag-missing',
      message: 'repository "repo" has no contract tag',
      at: '2026-12-22T10:00:00.000Z',
    },
  })
  const zh = renderNotification(event, 'zh')
  assert.match(zh, /^## 这次自动推进没有成功$/mu)
  assert.match(zh, /^\*\*发生了什么：\*\* 这项工作的仓库还没有登记约定标记，所以暂时不能自动开始。$/mu)
  assert.match(zh, /^\*\*需要你做什么：\*\* 请到「待你处理」/mu)
  assert.doesNotMatch(zh, /\/workspace\/demo|\.scratch\/|^入口：|`contract-tag-missing`|repository "repo"|demo|\[Superagent|编排者失败/u,
    'the human alert names no feature directory, no raw kind token and no raw Worker message')

  const en = renderNotification(event, 'en')
  assert.match(en, /^## The automated work did not complete$/mu)
  assert.match(en, /^\*\*What happened:\*\* A repository for this work has no contract tag yet, so it cannot start automatically\.$/mu)
  assert.match(en, /^\*\*What you need to do:\*\* Open "waiting for you"/mu)
  assert.match(en, /re-authorize or retry the run/u)
  assert.match(en, /reply in this chat/u)
  assert.doesNotMatch(en, /\[Superagent|orchestrator failed|contract-tag-missing|repository "repo"|\bfeature\b|demo/u,
    'the English alert keeps raw diagnostics out of the title and body')
})

test('the dispatch-failed template renders the stop reason without a local entry', () => {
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
  assert.match(text, /^- run stopped before dispatching a Worker \(`dispatch-failed`\): the requirement worktree is dirty: src\/a\.ts$/mu)
  assert.match(text, /^\*\*Next step:\*\* fix the failure/mu)
  assert.match(text, /no ticket change needed/u)
  assert.doesNotMatch(text, /Entry: |\/workspace\/demo|\.scratch\/|worker-session:/u)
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
    assert.match(transport.sent[0].text, /^## The automated work did not complete$/mu)
    assert.match(transport.sent[0].text, /^\*\*What happened:\*\* The assistant hit a model error and could not continue\.$/mu)
    assert.equal(transport.sent[0].text.includes('the orchestrator stopped on a model error'), false,
      'the raw orchestrator diagnostic stays out of the alert body')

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

    // A delivery result is never grouped, so the coalesced case uses two
    // human-waiting events.
    const grouped = recordingTransport()
    const first = needsHumanEvent(h.workspace, { stateVersion: 'needs-human:01-first@blocked#3' })
    const second = needsHumanEvent(h.workspace, { stateVersion: 'needs-human:02-second@blocked#4' })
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
    assert.match(transport.sent[0].text, /^## 登录改造已完成$/mu)
    assert.match(transport.sent[0].text, /^\*\*What was delivered:\*\*/mu)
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

test('a failed display-card transport falls back to readable text, logs warnings and retries as a card', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport({ delivered: false, code: 'transport-unavailable', detail: 'no gateway' })
    const warnings: string[] = []
    const notifications = sender(h, transport.transport, { warnings })

    const event = completedEvent(h.workspace)
    const first = await notifications.publish(event)
    assert.equal(first.results[0].outcome, 'failed')
    assert.equal(first.results[0].code, 'transport-unavailable')
    assert.match(first.results[0].reason ?? '', /no gateway/u)
    assert.equal(transport.sent.length, 2, 'the failed card is followed by one readable text attempt')
    assert.ok(transport.sent[0].card !== undefined, 'the first attempt is the display card')
    assert.equal(transport.sent[1].card, undefined, 'the fallback carries no card')
    assert.equal(transport.sent[1].text, renderNotification(event, 'en'))
    assert.match(transport.sent[1].idempotencyKey ?? '', /:text$/u)
    assert.equal(warnings.length, 2, 'one warning for the card fallback and one for the failed delivery')
    assert.match(warnings[0] ?? '', /display card/u)
    assert.match(warnings[0] ?? '', /Sending the readable text instead/u)
    assert.equal(await h.operations.needsSend(key(h), 'completed:review-2'), true)

    transport.state.delivered = true
    const second = await notifications.publish(event)
    assert.equal(second.results[0].outcome, 'sent')
    assert.ok(transport.sent[2].card !== undefined, 'a retry of the same version asks for the display card again')
    assert.equal(transport.sent[2].idempotencyKey, transport.sent[0].idempotencyKey)
    assert.equal(await h.operations.needsSend(key(h), 'completed:review-2'), false)
  } finally {
    await h.close()
  }
})

test('a failed display card falls back to the readable text in the same delivery and records no action', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const sent: NotifyTransportMessage[] = []
    const transport: NotifyTransport = {
      name: 'card-channel-down',
      async send(message) {
        sent.push(message)
        if (message.card !== undefined) {
          return { delivered: false, code: 'transport-unavailable', detail: 'interactive channel unavailable' }
        }
        return { delivered: true }
      },
    }
    const warnings: string[] = []
    const notifications = createNotificationSender({
      store: h.store,
      operations: h.operations,
      transport,
      language: 'en',
      cards: { isReady: () => true },
      warn: (message) => {
        warnings.push(message)
      },
    })
    const event = lifecycleEvent('stopped', {
      workspace: h.workspace,
      stateVersion: 'run-lifecycle:grant:grant-run-1:stopped',
      lifecycle: { phase: 'stopped', stopReason: 'worker-blocked', detail: 'Worker wrote: retry after fixing src/a.ts' },
    })
    const result = await notifications.send(event, { chatId: CHAT, threadId: THREAD })
    assert.equal(result.outcome, 'sent')
    assert.equal(sent.length, 2, 'one failed card attempt plus one readable text fallback')
    assert.ok(sent[0].card !== undefined, 'the first attempt is the display card')
    assert.equal(sent[1].card, undefined, 'the fallback carries no card payload')
    assert.equal(sent[1].text, renderNotification(event, 'en'), 'the fallback is the 02 readable text')
    assert.match(sent[1].text, /^\*\*What happened:\*\*/mu)
    assert.match(sent[1].text, /^\*\*Next:\*\*/mu)
    assert.match(sent[1].text, /^\*\*Do you need to do anything:\*\*/mu)
    assert.equal(sent[1].idempotencyKey, `${sent[0].idempotencyKey}:text`)
    assert.equal(sent[1].chatId, CHAT)
    assert.equal(sent[1].threadId, THREAD)
    assert.equal(warnings.length, 1, 'only the card fallback is warned; the delivered text adds none')
    assert.match(warnings[0] ?? '', /display card/u)
    assert.match(warnings[0] ?? '', /transport-unavailable/u)
    assert.match(warnings[0] ?? '', /Sending the readable text instead/u)
    assert.equal(/callback consumer is not ready/u.test(warnings[0] ?? ''), false)
    const state = await h.store.read()
    assert.deepEqual(state.cardActions, {}, 'a button-less display card never writes an action record')
    assert.equal(Object.values(state.lastSent).includes(event.stateVersion), true,
      'the fallback delivery records the state version as sent')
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
    assert.match(body.text, /^\*\*下一步：\*\*/mu)
    assert.match(body.text, /01-first/u)
    assert.equal(await h.operations.needsSend(key(h, { eventKind: 'run.needs-human' }), 'needs-human:01-first@blocked#2'), false)
  } finally {
    await h.close()
  }
})

/** Fake DSH subprocess for the lark-cli transport in the sender tests. */
class RecordingLarkSubprocess implements NotifySubprocessRuntime {
  readonly calls: NotifySubprocessSpawnSpec[] = []

  spawn(spec: NotifySubprocessSpawnSpec): NotifySubprocessHandle {
    this.calls.push(spec)
    const reader = { readFrom: () => ({ text: '' }) }
    return {
      collected: { stdout: reader, stderr: reader },
      done: Promise.resolve({ exitCode: 0, signal: null }),
      terminate: () => undefined,
    }
  }
}

function larkBody(spec: NotifySubprocessSpawnSpec): string {
  return typeof spec.stdio.stdin === 'object' ? spec.stdio.stdin.data : ''
}

function larkPost(spec: NotifySubprocessSpawnSpec): LarkPostPayload {
  return JSON.parse(larkBody(spec)) as LarkPostPayload
}

function larkCard(spec: NotifySubprocessSpawnSpec): FeishuCardJson {
  return JSON.parse(larkBody(spec)) as FeishuCardJson
}

/** Top-level card markdown only: the default-collapsed technical panel is not part of the main text. */
function cardMarkdown(card: FeishuCardJson): string {
  const elements = (card.body as { elements?: Array<{ tag?: string; content?: string }> } | undefined)?.elements ?? []
  return elements.filter(element => element.tag === 'markdown').map(element => element.content ?? '').join('\n')
}

function cardHeaderTitle(card: FeishuCardJson): string {
  return (card.header as { title: { content: string } }).title.content
}

/** A card-routing transport over one fake lark-cli subprocess: text goes to `post`, card to `interactive`. */
function larkCardRoutingTransport(fake: RecordingLarkSubprocess): NotifyTransport {
  const options = {
    subprocess: fake,
    command: 'lark-cli',
    profile: '',
    chatAllowlist: [CHAT],
  }
  return createCardRoutingNotifyTransport(
    createLarkCliNotifyTransport(options),
    createLarkCliInteractiveCardTransport(options),
  )
}

function lifecycleEvent(
  phase: 'started' | 'completed' | 'stopped' | 'needs-decision' | 'findings',
  overrides: Partial<NotifyEvent> = {},
): NotifyEvent {
  const key = `run-lifecycle:test:${phase}`
  return {
    kind: 'run.lifecycle',
    workspace: '/workspace/demo',
    feature: FEATURE,
    stateVersion: key,
    itemKey: key,
    tickets: [],
    lifecycle: { phase },
    ...overrides,
  }
}

function larkFlag(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag)
  return index === -1 ? undefined : argv[index + 1]
}

function simpleOperations(): Pick<NotifyOperations, 'needsSend' | 'markSent'> {
  return {
    async needsSend() {
      return true
    },
    async markSent() {
      return true
    },
  }
}

function simpleSender(
  transport: NotifyTransport,
  language: 'en' | 'zh' = 'en',
  warnings: string[] = [],
): NotificationSender {
  return createNotificationSender({
    store: {} as NotificationStore,
    operations: simpleOperations(),
    transport,
    language,
    warn: (message) => {
      warnings.push(message)
    },
  })
}

test('the sender attaches a stable, bounded idempotency key derived from the dedupe key and stateVersion', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport()
    const notifications = sender(h, transport.transport)
    const first = needsHumanEvent(h.workspace)
    const target = { chatId: CHAT, threadId: THREAD }
    const result = await notifications.send(first, target)
    assert.equal(result.outcome, 'sent')
    const key = transport.sent[0].idempotencyKey
    assert.ok(key !== undefined)
    assert.equal(key, notificationIdempotencyKey(first, target))
    assert.ok(key.length <= LARK_CLI_IDEMPOTENCY_KEY_LIMIT)

    const another = needsHumanEvent(h.workspace, { stateVersion: 'needs-human:01-first@blocked#3' })
    assert.notEqual(notificationIdempotencyKey(another, target), key,
      'a new state version gets a new key')
    assert.notEqual(notificationIdempotencyKey(first, { chatId: 'oc_other_chat', threadId: THREAD }), key,
      'a different target chat gets a different key')
    assert.equal(notificationIdempotencyKey(first, target), key, 'the same event and target are stable')

    const repeated = await notifications.send(first, target)
    assert.equal(repeated.outcome, 'suppressed')
    assert.equal(transport.sent.length, 1, 'the sender still dedupes a delivered state version')
  } finally {
    await h.close()
  }
})

test('a coalesced or digest send carries one stable key covering every contained state version', () => {
  const target = { chatId: CHAT, threadId: THREAD }
  const a = completedEvent('/workspace/demo', { stateVersion: 'completed:review-2' })
  const b = completedEvent('/workspace/demo', { stateVersion: 'completed:review-3' })
  const key = notificationBatchIdempotencyKey([a, b], target)
  assert.ok(key.length <= LARK_CLI_IDEMPOTENCY_KEY_LIMIT)
  assert.equal(notificationBatchIdempotencyKey([b, a], target), key, 'event order does not change the key')
  assert.notEqual(notificationBatchIdempotencyKey([a], target), key,
    'a grouped message differs from a single-event message')
  assert.equal(notificationBatchIdempotencyKey([a], target), notificationIdempotencyKey(a, target),
    'a batch of one event uses the single-event key')
})

test('the default notify config is lark-cli and delivers without any feishu_send_to_chat tool', async () => {
  const validate = ConfigSchema as unknown as (value: unknown) => {
    notify: { larkCli: { transport: string; command: string; profile: string; chatAllowlist: string[]; cardCallbacks: boolean } }
  }
  const config = validate({})
  assert.equal(config.notify.larkCli.transport, 'lark-cli')
  assert.deepEqual(config.notify.larkCli, {
    transport: 'lark-cli',
    command: 'lark-cli',
    profile: '',
    chatAllowlist: [],
    cardCallbacks: false,
  })

  let gatewayCalls = 0
  const gateway: NotifyToolExecutor = {
    async execute() {
      gatewayCalls += 1
      return { results: [{ result: { isError: false } }] }
    },
  }
  // The gateway transport still exists, but the default path never receives it.
  createToolNotifyTransport({ tools: gateway })
  const fake = new RecordingLarkSubprocess()
  const transport = larkCardRoutingTransport(fake)
  const notifications = simpleSender(transport)
  const result = await notifications.send(completedEvent('/workspace/demo'), { chatId: CHAT })
  assert.equal(result.outcome, 'sent')
  assert.equal(gatewayCalls, 0, 'the default path never calls feishu_send_to_chat')
  assert.equal(fake.calls.length, 1)
  assert.equal(fake.calls[0].argv.includes('+messages-send'), true)
  assert.equal(larkFlag(fake.calls[0].argv, '--msg-type'), 'interactive',
    'the default transport routes a delivery to the interactive card channel without a callback consumer')
  assert.equal(cardHeaderTitle(larkCard(fake.calls[0])), '登录改造已完成')
})

test('delivery, orchestrator failure and lifecycle interrupts route to interactive display cards while plain needs-human stays post', async () => {
  const fake = new RecordingLarkSubprocess()
  const notifications = simpleSender(larkCardRoutingTransport(fake))
  const workspace = '/workspace/demo'
  const stopped = lifecycleEvent('stopped', {
    workspace,
    lifecycle: { phase: 'stopped', stopReason: 'no-progressable-work' },
  })
  const events: NotifyEvent[] = [
    needsHumanEvent(workspace),
    completedEvent(workspace),
    orchestratorFailedEvent(workspace),
    stopped,
  ]
  for (const event of events) {
    const result = await notifications.send(event, { chatId: CHAT })
    assert.equal(result.outcome, 'sent', event.kind)
  }
  assert.equal(fake.calls.length, events.length)

  // A needs-human event without a ready callback consumer keeps the safe post
  // path: its buttons must never be advertised when they cannot be clicked.
  const needsHumanSpec = fake.calls[0]
  assert.equal(larkFlag(needsHumanSpec.argv, '--msg-type'), 'post')
  const needsHumanPost = larkPost(needsHumanSpec)
  assert.equal(needsHumanPost.zh_cn.title, '[Superagent needs a human] demo')
  const needsHumanBody = needsHumanPost.zh_cn.content[0][0].text
  assert.doesNotMatch(needsHumanBody, /^## /mu, 'the title heading is not repeated in the body')
  assert.match(needsHumanBody, /^\*\*Next step:\*\*/mu)
  assert.match(needsHumanBody, /^\*\*Reply options\*\*: reply `1`/mu)
  assert.match(needsHumanBody, /^1\. \*\*Act on the suggestion\*\*/mu)

  const expectedCards = [
    { index: 1, title: '登录改造已完成', template: 'green' },
    { index: 2, title: 'The automated work did not complete', template: 'red' },
    { index: 3, title: 'This work has paused for now', template: 'orange' },
  ]
  for (const expected of expectedCards) {
    const spec = fake.calls[expected.index]
    assert.equal(spec.argv.includes('+messages-send'), true)
    assert.equal(larkFlag(spec.argv, '--as'), 'bot')
    assert.equal(larkFlag(spec.argv, '--chat-id'), CHAT)
    assert.equal(larkFlag(spec.argv, '--msg-type'), 'interactive',
      `${events[expected.index].kind}: the display card goes out on the interactive channel`)
    assert.equal(larkFlag(spec.argv, '--content'), '-')
    assert.equal(spec.argv.includes('--markdown'), false)
    const key = larkFlag(spec.argv, '--idempotency-key')
    assert.ok(key !== undefined && key.length <= LARK_CLI_IDEMPOTENCY_KEY_LIMIT)
    const card = larkCard(spec)
    assert.equal(card.schema, '2.0')
    assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' })
    assert.equal(cardHeaderTitle(card), expected.title)
    assert.equal((card.header as { template: string }).template, expected.template)
    const serialized = JSON.stringify(card)
    assert.equal(serialized.includes('"tag":"button"'), false, `${events[expected.index].kind}: no button`)
    assert.equal(serialized.includes('"tag":"action"'), false, `${events[expected.index].kind}: no action row`)
    assert.equal(serialized.includes('behaviors'), false, `${events[expected.index].kind}: no callback behavior`)
    assert.equal(serialized.includes('actionId'), false, `${events[expected.index].kind}: no action value`)
  }

  const delivery = larkCard(fake.calls[1])
  assert.deepEqual(cardMarkdown(delivery).split('\n'), [
    '**What was delivered:** 新的登录流程已经上线，旧入口仍然可用。',
    '**The result:** the overall review passed.',
    '**Do you need to do anything:** nothing to do.',
  ], 'the delivery card keeps exactly the three fixed lines')
  assert.equal(JSON.stringify(delivery).includes('demo'), false, 'the slug stays out of the delivery card')

  const failure = larkCard(fake.calls[2])
  const failureBody = cardMarkdown(failure)
  assert.match(failureBody, /^\*\*What happened:\*\* The assistant hit a model error and could not continue\.$/mu)
  assert.match(failureBody, /^\*\*Next:\*\* Once you re-authorize or retry/mu)
  assert.match(failureBody, /^\*\*Do you need to do anything:\*\* Open "waiting for you"/mu)
  for (const raw of ['model-error', 'the orchestrator stopped on a model error', 'demo']) {
    assert.equal(failureBody.includes(raw), false, `${raw} stays out of the card main text`)
  }
  const failurePanel = (failure.body as { elements: Array<{ tag: string; expanded?: boolean }> }).elements
    .find(element => element.tag === 'collapsible_panel')
  assert.equal(failurePanel?.expanded, false, 'the raw failure facts are in the default-collapsed technical panel')
  assert.ok(JSON.stringify(failurePanel).includes('model-error'))
  assert.ok(JSON.stringify(failurePanel).includes('the orchestrator stopped on a model error'))

  const stoppedCard = larkCard(fake.calls[3])
  const stoppedBody = cardMarkdown(stoppedCard)
  assert.match(stoppedBody, /^\*\*What happened:\*\* There is no work that can move forward right now/mu)
  assert.match(stoppedBody, /^\*\*Next:\*\* The Domain Lead is looking into this stop first/mu)
  assert.match(stoppedBody, /^\*\*Do you need to do anything:\*\* Nothing is needed from you right now;/mu)
  assert.doesNotMatch(stoppedBody, /no-progressable-work|`stopped`|\[Superagent|\bfeature\b|demo/u,
    'raw stop reason, status token and feature slug stay out of the interrupt card main text')
})

test('started and completed progress phases stay plain posts on the card-routing transport', async () => {
  for (const phase of ['started', 'completed'] as const) {
    const fake = new RecordingLarkSubprocess()
    const notifications = simpleSender(larkCardRoutingTransport(fake))
    const event = lifecycleEvent(phase)
    const result = await notifications.send(event, { chatId: CHAT })
    assert.equal(result.outcome, 'sent')
    assert.equal(fake.calls.length, 1)
    const spec = fake.calls[0]
    assert.equal(larkFlag(spec.argv, '--msg-type'), 'post', `${phase}: pure progress keeps the light post`)
    const payload = larkPost(spec)
    const expected = splitPostMarkdown(renderNotification(event, 'en'))
    assert.equal(payload.zh_cn.title, expected.title)
    assert.deepEqual(payload.zh_cn.content, [[{ tag: 'md', text: expected.body }]])
    assert.equal(larkBody(spec).includes('"schema":"2.0"'), false, `${phase}: no card JSON`)
    assert.match(payload.zh_cn.content[0][0].text, /^\*\*Now:\*\*/mu)
    assert.match(payload.zh_cn.content[0][0].text, /^\*\*What you need to do:\*\* Nothing is needed from you right now/mu)
  }
})

test('a single display event delivered through sendMany as its own message is a card; merged groups and digests stay post', async () => {
  const singleFake = new RecordingLarkSubprocess()
  const single = simpleSender(larkCardRoutingTransport(singleFake))
  const completed = completedEvent('/workspace/demo')
  const singleResult = await single.sendMany([completed], { chatId: CHAT }, { mode: 'coalesced' })
  assert.equal(singleResult.outcome, 'sent')
  assert.equal(larkFlag(singleFake.calls[0].argv, '--msg-type'), 'interactive',
    'the quiet-hours morning delivery leaves as its own display card')
  assert.equal(cardHeaderTitle(larkCard(singleFake.calls[0])), '登录改造已完成')

  const mergedEvents = [
    lifecycleEvent('findings', { lifecycle: { phase: 'findings', cycle: 3 } }),
    orchestratorFailedEvent('/workspace/demo'),
  ]
  for (const mode of ['coalesced', 'digest'] as const) {
    const fake = new RecordingLarkSubprocess()
    const notifications = simpleSender(larkCardRoutingTransport(fake))
    const result = await notifications.sendMany(mergedEvents, { chatId: CHAT }, { mode })
    assert.equal(result.outcome, 'sent')
    assert.equal(larkFlag(fake.calls[0].argv, '--msg-type'), 'post',
      `${mode}: a genuinely grouped message stays a post`)
    const payload = larkPost(fake.calls[0])
    assert.equal(payload.zh_cn.title, mode === 'digest' ? 'Progress summary' : 'Recent progress')
    assert.equal(larkBody(fake.calls[0]).includes('"tag":"button"'), false)
  }

  const digestFake = new RecordingLarkSubprocess()
  const digest = simpleSender(larkCardRoutingTransport(digestFake))
  const digestEvent = orchestratorFailedEvent('/workspace/demo')
  const digestResult = await digest.sendMany([digestEvent], { chatId: CHAT }, { mode: 'digest' })
  assert.equal(digestResult.outcome, 'sent')
  assert.equal(larkFlag(digestFake.calls[0].argv, '--msg-type'), 'post',
    'a digest never becomes a card, even with one event')
  assert.equal(larkPost(digestFake.calls[0]).zh_cn.title, 'Progress summary')
})

test('the tool transport keeps the readable text fallback for display events it cannot send as cards', async () => {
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
    const warnings: string[] = []
    const notifications = sender(h, transport, { warnings })
    const event = completedEvent(h.workspace)
    const result = await notifications.publish(event)
    assert.equal(result.results[0].outcome, 'sent')
    assert.equal(calls.length, 1)
    const body = JSON.parse(calls[0].calls[0].arguments) as { chat: string; text: string }
    assert.equal(body.chat, THREAD)
    assert.equal(body.text, renderNotification(event, 'en'), 'the gateway receives the readable text, never card JSON')
    assert.equal(body.text.includes('"schema"'), false)
    assert.match(body.text, /^\*\*What was delivered:\*\*/mu)
    assert.equal(warnings.length, 0, 'the tool channel is a normal text fallback, not a warning')
    assert.deepEqual((await h.store.read()).cardActions, {})
  } finally {
    await h.close()
  }
})

test('a findings interrupt is a button-less interactive card whose raw details are collapsed', async () => {
  const fake = new RecordingLarkSubprocess()
  const notifications = simpleSender(larkCardRoutingTransport(fake))
  const workspace = '/workspace/demo'
  const key = 'run-lifecycle:review:findings:cycle-3'
  const findings: NotifyEvent = {
    kind: 'run.lifecycle',
    workspace,
    feature: 'demo',
    stateVersion: key,
    itemKey: key,
    tickets: [],
    lifecycle: { phase: 'findings', cycle: 3 },
  }
  const result = await notifications.send(findings, { chatId: CHAT })
  assert.equal(result.outcome, 'sent')
  assert.equal(result.eventKind, 'run.lifecycle')
  assert.equal(fake.calls.length, 1)
  const spec = fake.calls[0]!
  assert.equal(spec.argv.includes('+messages-send'), true)
  assert.equal(larkFlag(spec.argv, '--msg-type'), 'interactive', 'the interrupt is an interactive card')
  const card = larkCard(spec)
  assert.equal(card.schema, '2.0')
  assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' })
  assert.equal((card.header as { template: string }).template, 'orange', 'interrupt cards use the reminder colour')
  assert.equal(cardHeaderTitle(card), 'The overall review still has issues to address')
  const body = cardMarkdown(card)
  assert.match(body, /^\*\*What happened:\*\* The overall review \(cycle 3\) found issues that still need to be addressed, so this work cannot be delivered yet\.$/mu)
  assert.match(body, /^\*\*Next:\*\* The Domain Lead is looking into these review issues first/mu)
  assert.match(body, /^\*\*Do you need to do anything:\*\* Nothing is needed from you right now;/mu)
  assert.match(body, /separate decision card with the context will follow/u)
  assert.doesNotMatch(body, /\[Superagent|\bfindings\b|\bfeature\b|review-findings|demo/u,
    'no raw phase word, internal status token or feature slug in the card main text')
  const elements = (card.body as { elements: Array<{ tag: string; expanded?: boolean }> }).elements
  const panel = elements.find(element => element.tag === 'collapsible_panel')
  assert.ok(panel !== undefined, 'the requirement identifier sits in the technical-details panel')
  assert.equal(panel?.expanded, false)
  assert.match(JSON.stringify(panel), /`demo`/u)
  const serialized = JSON.stringify(card)
  assert.equal(serialized.includes('"tag":"button"'), false, 'a display card has no button')
  assert.equal(serialized.includes('"tag":"action"'), false, 'a display card has no action row')
  assert.equal(serialized.includes('behaviors'), false, 'the interrupt carries no button callbacks')
  assert.equal(serialized.includes('actionId'), false, 'no action value reaches the card')
  assert.ok(larkFlag(spec.argv, '--idempotency-key') !== undefined)
})

test('coalesced and digest texts keep their Markdown when sent through lark-cli', async () => {
  const workspace = '/workspace/demo'
  const first = needsHumanEvent(workspace)
  // A delivery result is never grouped, so this grouped message carries two
  // human-waiting events.
  const second = needsHumanEvent(workspace, {
    stateVersion: 'needs-human:02-second@blocked#3',
    tickets: [
      { id: '02-second', title: 'Second ticket', execution: 'blocked', file: '.scratch/demo/issues/02-second.md' },
    ],
  })

  const coalescedFake = new RecordingLarkSubprocess()
  const coalesced = simpleSender(createLarkCliNotifyTransport({
    subprocess: coalescedFake,
    command: 'lark-cli',
    chatAllowlist: [CHAT],
  }))
  const coalescedResult = await coalesced.sendMany([first, second], { chatId: CHAT }, { mode: 'coalesced' })
  assert.equal(coalescedResult.outcome, 'sent')
  assert.equal(coalescedFake.calls.length, 1)
  const coalescedSpec = coalescedFake.calls[0]
  assert.equal(larkFlag(coalescedSpec.argv, '--msg-type'), 'post')
  assert.equal(larkFlag(coalescedSpec.argv, '--content'), '-')
  assert.equal(coalescedSpec.argv.includes('--markdown'), false)
  const coalescedKey = larkFlag(coalescedSpec.argv, '--idempotency-key')
  assert.ok(coalescedKey !== undefined && coalescedKey.length <= LARK_CLI_IDEMPOTENCY_KEY_LIMIT)
  const coalescedExpected = splitPostMarkdown(renderCoalescedNotification([first, second], 'en'))
  const coalescedPayload = larkPost(coalescedSpec)
  assert.equal(coalescedPayload.zh_cn.title, 'Recent progress')
  assert.equal(coalescedPayload.zh_cn.title, coalescedExpected.title)
  assert.deepEqual(coalescedPayload.zh_cn.content, [[{ tag: 'md', text: coalescedExpected.body }]],
    'the exact coalesced Markdown body is on stdin')
  const coalescedBody = coalescedPayload.zh_cn.content[0][0].text
  assert.equal(coalescedBody.includes(coalescedPayload.zh_cn.title), false, 'the title is not in the body')
  assert.match(coalescedBody, /^\*\*Needs your decision or action\*\*$/mu, 'items needing a person come first')
  assert.match(coalescedBody, /^### Some items need your attention · requirement `demo`$/mu,
    'the requirement heading is readable and the slug stays secondary')
  assert.doesNotMatch(coalescedBody, /\[Superagent|event\(s\)|folded|coalescing window|合并窗口|被折叠|feature /u,
    'no legacy heading, counts or scheduling wording')
  assert.match(coalescedBody, /`superagent_task`/u, 'the needs-human Markdown options survive')
  assert.match(coalescedBody, /^\*\*Reply options\*\*/mu)
  assert.equal(/目前不需要你操作|Nothing is needed from you right now/u.test(coalescedBody), false,
    'a summary with an action item never says no action is needed')

  const digestFake = new RecordingLarkSubprocess()
  const digest = simpleSender(createLarkCliNotifyTransport({
    subprocess: digestFake,
    command: 'lark-cli',
    chatAllowlist: [CHAT],
  }))
  const digestResult = await digest.sendMany([second, first], { chatId: CHAT }, { mode: 'digest' })
  assert.equal(digestResult.outcome, 'sent')
  assert.equal(digestFake.calls.length, 1)
  const digestSpec = digestFake.calls[0]
  assert.equal(larkFlag(digestSpec.argv, '--msg-type'), 'post')
  assert.equal(larkFlag(digestSpec.argv, '--content'), '-')
  assert.equal(digestSpec.argv.includes('--markdown'), false)
  const digestKey = larkFlag(digestSpec.argv, '--idempotency-key')
  assert.ok(digestKey !== undefined && digestKey.length <= LARK_CLI_IDEMPOTENCY_KEY_LIMIT)
  const digestExpected = splitPostMarkdown(renderDigestNotification([second, first], 'en'))
  const digestPayload = larkPost(digestSpec)
  assert.equal(digestPayload.zh_cn.title, 'Progress summary')
  assert.equal(digestPayload.zh_cn.title, digestExpected.title)
  assert.deepEqual(digestPayload.zh_cn.content, [[{ tag: 'md', text: digestExpected.body }]])
  const digestBody = digestPayload.zh_cn.content[0][0].text
  assert.match(digestBody, /^\*\*Needs your decision or action\*\*$/mu)
  assert.equal(digestBody.includes('folded'), false, 'the digest no longer explains folding')
  assert.equal(digestBody.includes('event(s)'), false, 'the digest no longer counts events')
  assert.match(digestBody, /`superagent_task`/u)
  assert.match(digestBody, /^\*\*Reply options\*\*/mu)
})

/* -------------------------------------------------------------------------- */
/* needs-human interactive cards (needs-human-notifications/06)               */
/* -------------------------------------------------------------------------- */

test('a ready card callback sends the needs-human card and records its action mapping after delivery', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport()
    const warnings: string[] = []
    const clock = Date.parse(NOW)
    const notifications = createNotificationSender({
      store: h.store,
      operations: h.operations,
      transport: transport.transport,
      language: 'en',
      warn: (message) => {
        warnings.push(message)
      },
      cards: { isReady: () => true },
      now: () => clock,
    })
    const event = needsHumanEvent(h.workspace)
    const result = await notifications.send(event, { chatId: CHAT, threadId: THREAD })
    assert.equal(result.outcome, 'sent')
    assert.equal(transport.sent.length, 1)
    const message = transport.sent[0]
    assert.ok(message.card !== undefined, 'the ready consumer turns the needs-human message into a card')

    const card = message.card as Record<string, unknown>
    const header = card.header as { title: { content: string } }
    assert.equal(header.title.content, '[Superagent needs a human] demo')
    assert.equal(card.schema, '2.0')
    assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' })
    assert.equal(card.elements, undefined, 'Card 2.0 elements live in body.elements')
    const cardBody = (card.body as { elements?: DecisionColumnSet[] } | undefined)?.elements ?? []
    const buttons = assertNeedsHumanButtonRows(cardBody, 1, 'needs-human card')
    assert.equal(buttons.length, 3)
    assert.deepEqual(buttons.map(button => button.value.choice), ['act', 'decline', 'hold'])
    assert.equal(buttons.every(button => button.value.kind === 'superagent-needs-human'), true)

    assert.equal(message.text, renderNotification(event, 'en'), 'the 04 Markdown fallback stays in the message')
    assert.match(message.text, /\*\*Reply options\*\*/u)

    const state = await h.store.read()
    const records = Object.values(state.cardActions)
    assert.equal(records.length, 1)
    const record = records[0]
    assert.equal(record.actionId, buttons[0].value.actionId)
    assert.equal(record.feature, event.feature)
    assert.equal(record.workspace, event.workspace)
    assert.equal(record.stateVersion, event.stateVersion)
    assert.equal(record.chatId, CHAT)
    assert.equal(record.threadId, THREAD)
    assert.equal(record.eventKind, 'run.needs-human')
    assert.equal(record.itemKind, 'ticket')
    assert.equal(record.ticketId, '01-first')
    assert.equal(record.consumed, undefined)
    assert.equal(record.createdAt, new Date(clock).toISOString())
    assert.equal(record.expiresAt, new Date(clock + 30 * 24 * 60 * 60 * 1000).toISOString())
    assert.match(record.choiceSemantics.act, /follow the next step|superagent_task|按上面的下一步处置/u)
    assert.match(record.choiceSemantics.decline, /cancel|dropped/u)
    assert.match(record.choiceSemantics.hold, /不改票|no ticket change/u)
    assert.equal(record.choiceLabels.act, 'Act on the suggestion')
    assert.deepEqual(Object.keys(state.lastSent), [JSON.stringify([CHAT, event.workspace, event.feature, event.kind])])
  } finally {
    await h.close()
  }
})

test('a card receipt carrying message_id still settles the notification and records its action mapping', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport({ messageId: 'om_card_sent' })
    const notifications = createNotificationSender({
      store: h.store,
      operations: h.operations,
      transport: transport.transport,
      language: 'en',
      cards: { isReady: () => true },
      warn: () => undefined,
    })
    const event = needsHumanEvent(h.workspace)
    const result = await notifications.send(event, { chatId: CHAT, threadId: THREAD })
    assert.equal(result.outcome, 'sent')
    assert.deepEqual(Object.keys(result).sort(), ['chatId', 'eventKind', 'outcome', 'stateVersion', 'threadId'],
      'the sender result shape is unchanged by the additive transport messageId')
    assert.equal(transport.sent.length, 1)
    assert.ok(transport.sent[0].card !== undefined, 'the interactive card was the delivered message')
    const state = await h.store.read()
    assert.equal(Object.values(state.cardActions).length, 1, 'the delivered card still records its buttons')
    assert.equal(
      await h.operations.needsSend(key(h, { eventKind: 'run.needs-human' }), event.stateVersion),
      false,
      'the delivered card still marks the state version as sent',
    )
    assert.equal(transport.state.messageId, 'om_card_sent')
  } finally {
    await h.close()
  }
})

test('a not-ready card consumer falls back to the 04 Markdown with 1/2/3 options and one warning', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport()
    const warnings: string[] = []
    const notifications = createNotificationSender({
      store: h.store,
      operations: h.operations,
      transport: transport.transport,
      language: 'en',
      warn: (message) => {
        warnings.push(message)
      },
      cards: { isReady: () => false },
    })
    const event = needsHumanEvent(h.workspace)
    const result = await notifications.send(event, { chatId: CHAT, threadId: THREAD })
    assert.equal(result.outcome, 'sent')
    assert.equal(transport.sent.length, 1)
    assert.equal(transport.sent[0].card, undefined, 'no interactive card is sent before the consumer is ready')
    assert.equal(transport.sent[0].text, renderNotification(event, 'en'))
    assert.match(transport.sent[0].text, /^\*\*Reply options\*\*: reply `1`/mu)
    assert.match(transport.sent[0].text, /^1\. \*\*Act on the suggestion\*\*/mu)
    assert.match(transport.sent[0].text, /^2\. \*\*Decline\*\*/mu)
    assert.match(transport.sent[0].text, /^3\. \*\*Hold\*\*/mu)
    assert.ok(warnings.some(message => /callback consumer is not ready/u.test(message)))
    assert.ok(warnings.some(message => /falls back to the Markdown text with 1\/2\/3 options/u.test(message)))
    assert.deepEqual((await h.store.read()).cardActions, {}, 'no dead button mapping is recorded')
  } finally {
    await h.close()
  }
})

test('with cards disabled no warning is logged; needs-human stays text while display cards still send without actions', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport()
    const warnings: string[] = []
    const notifications = createNotificationSender({
      store: h.store,
      operations: h.operations,
      transport: transport.transport,
      language: 'en',
      warn: (message) => {
        warnings.push(message)
      },
    })
    const human = await notifications.send(needsHumanEvent(h.workspace), { chatId: CHAT, threadId: THREAD })
    assert.equal(human.outcome, 'sent')
    assert.equal(transport.sent[0].card, undefined)
    assert.match(transport.sent[0].text, /^\*\*Reply options\*\*/mu)
    assert.equal(warnings.length, 0, 'cards disabled is the normal 04 text path, not a fallback warning')

    // A display-only card needs no callback consumer at all: with `cards`
    // absent or not ready it is still attached, while the readable text stays
    // in the message as the transport fallback.
    for (const [label, cards] of [
      ['not injected', undefined],
      ['not ready', { isReady: () => false }],
    ] as const) {
      const displayTransport = recordingTransport()
      const displayWarnings: string[] = []
      const displaySender = createNotificationSender({
        store: h.store,
        operations: h.operations,
        transport: displayTransport.transport,
        language: 'en',
        warn: (message) => {
          displayWarnings.push(message)
        },
        ...(cards === undefined ? {} : { cards }),
      })
      const done = completedEvent(h.workspace, {
        stateVersion: label === 'not injected' ? 'completed:review-5' : 'completed:review-6',
      })
      const doneResult = await displaySender.send(done, { chatId: CHAT, threadId: THREAD })
      assert.equal(doneResult.outcome, 'sent', label)
      const card = displayTransport.sent[0].card as Record<string, unknown>
      assert.equal(card?.schema, '2.0', `${label}: run.completed goes out as a display Card 2.0`)
      assert.equal(displayTransport.sent[0].text, renderNotification(done, 'en'), `${label}: readable text stays alongside`)
      assert.equal(displayWarnings.length, 0, `${label}: no callback-not-ready warning for a button-less card`)
      assert.deepEqual((await h.store.read()).cardActions, {}, `${label}: no action record is written`)
    }
  } finally {
    await h.close()
  }
})

test('a failed card delivery records no action mapping and leaves the state version unsent', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport({ delivered: false, code: 'command-failed', detail: 'interactive send failed' })
    const warnings: string[] = []
    const notifications = createNotificationSender({
      store: h.store,
      operations: h.operations,
      transport: transport.transport,
      language: 'en',
      warn: (message) => {
        warnings.push(message)
      },
      cards: { isReady: () => true },
    })
    const event = needsHumanEvent(h.workspace)
    const result = await notifications.send(event, { chatId: CHAT, threadId: THREAD })
    assert.equal(result.outcome, 'failed')
    assert.ok(transport.sent[0].card !== undefined, 'the failed attempt was a card')
    const state = await h.store.read()
    assert.deepEqual(state.cardActions, {}, 'buttons from an undelivered card are never recorded')
    assert.equal(state.lastSent[dedupeKey({
      chatId: CHAT,
      threadId: THREAD,
      workspace: h.workspace,
      feature: FEATURE,
      eventKind: 'run.needs-human',
    })], undefined)
    assert.ok(warnings.some(message => /was not delivered/u.test(message)))
  } finally {
    await h.close()
  }
})

test('an all-needs-human group uses one card; a mixed group keeps the 04 coalesced Markdown text', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const first = needsHumanEvent(h.workspace, { stateVersion: 'needs-human:01-first@blocked#30' })
    const second = needsHumanEvent(h.workspace, {
      stateVersion: 'needs-human:02-second@failed#1',
      tickets: [{ id: '02-second', title: 'Second ticket', execution: 'failed' }],
    })
    const cardTransport = recordingTransport()
    const cardSender = createNotificationSender({
      store: h.store,
      operations: h.operations,
      transport: cardTransport.transport,
      language: 'en',
      cards: { isReady: () => true },
    })
    const grouped = await cardSender.sendMany([first, second], { chatId: CHAT, threadId: THREAD }, { mode: 'coalesced' })
    assert.equal(grouped.outcome, 'sent')
    assert.equal(cardTransport.sent.length, 1)
    assert.ok(cardTransport.sent[0].card !== undefined, 'an all-needs-human group renders one card')
    const groupedCard = cardTransport.sent[0].card as Record<string, unknown>
    assert.equal(groupedCard.schema, '2.0')
    assert.deepEqual(groupedCard.config, { update_multi: true, width_mode: 'default' })
    assert.equal(groupedCard.elements, undefined, 'Card 2.0 elements live in body.elements')
    const groupButtons = assertNeedsHumanButtonRows(
      (groupedCard.body as { elements?: DecisionColumnSet[] } | undefined)?.elements ?? [],
      2,
      'grouped needs-human card',
    )
    assert.equal(groupButtons.length, 6, 'two actionable tickets give two rows of three buttons')
    assert.equal(groupButtons.some(button => button.text.content.startsWith('01-first · ')), true)
    assert.equal(groupButtons.some(button => button.text.content.startsWith('02-second · ')), true)
    const groupedState = await h.store.read()
    assert.equal(Object.keys(groupedState.cardActions).length, 2)
    assert.deepEqual(groupedState.cardActions[groupButtons[0].value.actionId as string].stateVersion, first.stateVersion)

    const mixedTransport = recordingTransport()
    const mixedSender = createNotificationSender({
      store: h.store,
      operations: h.operations,
      transport: mixedTransport.transport,
      language: 'en',
      cards: { isReady: () => true },
    })
    const third = needsHumanEvent(h.workspace, { stateVersion: 'needs-human:03-third@blocked#1', tickets: [{ id: '03-third', title: 'Third ticket', execution: 'blocked' }] })
    const failure = orchestratorFailedEvent(h.workspace, { stateVersion: 'orchestrator-failed:model-error:2026-12-22T11:00:00.000Z' })
    const mixed = await mixedSender.sendMany([third, failure], { chatId: CHAT, threadId: THREAD }, { mode: 'coalesced' })
    assert.equal(mixed.outcome, 'sent')
    assert.equal(mixedTransport.sent.length, 1)
    assert.equal(mixedTransport.sent[0].card, undefined, 'a mixed group is not partially turned into a card')
    assert.equal(mixedTransport.sent[0].text, renderCoalescedNotification([third, failure], 'en'))
    assert.match(mixedTransport.sent[0].text, /^\*\*Reply options\*\*/mu)
    const mixedState = await h.store.read()
    assert.equal(mixedState.cardActions[groupButtons[0].value.actionId as string].stateVersion, first.stateVersion)
    assert.equal(Object.values(mixedState.cardActions).some(record => record.stateVersion === third.stateVersion), false)
  } finally {
    await h.close()
  }
})

/** One escalated human decision request event. */
function decisionEvent(
  workspace: string,
  id: string,
  version: number,
  title: string,
): NotifyEvent {
  return {
    kind: 'run.needs-human',
    workspace,
    feature: FEATURE,
    stateVersion: `needs-human:${id}@v${version}`,
    itemKey: `decision:${id}`,
    tickets: [],
    humanDecision: {
      id,
      version,
      source: 'needs-decision',
      task: '03-decide',
      title,
      decide: 'Allow src/outside-scope.ts?',
      whyNow: 'The ticket stopped because the write scope is too narrow.',
      recommendation: 'Widen the write scope and rerun the ticket.',
      howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
    },
  }
}

test('each escalated request is its own message and keeps its own dedupe slot', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const recording = recordingTransport()
    const notify = sender(h, recording.transport)
    const first = decisionEvent(h.workspace, 'hd-aaa', 1, 'Choose the write scope')
    const second = decisionEvent(h.workspace, 'hd-bbb', 1, 'Pick the release branch')

    assert.equal((await notify.publish(first)).results[0]?.outcome, 'sent')
    assert.equal(recording.sent.length, 1)
    assert.equal(recording.sent[0]?.text, renderNotification(first, 'en'))
    assert.match(recording.sent[0]?.text ?? '', /## Choose the write scope/u)

    // A second request is a second message, not a merged progress summary.
    assert.equal((await notify.publish(second)).results[0]?.outcome, 'sent')
    assert.equal(recording.sent.length, 2)
    assert.match(recording.sent[1]?.text ?? '', /## Pick the release branch/u)

    // Publishing the first request again must stay suppressed: the second
    // request's slot did not overwrite its version.
    assert.equal((await notify.publish(first)).results[0]?.outcome, 'suppressed')
    assert.equal(recording.sent.length, 2)
    assert.equal((await notify.publish(second)).results[0]?.outcome, 'suppressed')

    // A real update of one request sends exactly one new message.
    const updated = decisionEvent(h.workspace, 'hd-aaa', 2, 'Choose the write scope')
    assert.equal((await notify.publish(updated)).results[0]?.outcome, 'sent')
    assert.equal(recording.sent.length, 3)
    assert.match(recording.sent[2]?.text ?? '', /## Choose the write scope/u)
  } finally {
    await h.close()
  }
})

test('a decision card keeps the four-line text, the 2×2 buttons and its detail payload', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport()
    const notifications = createNotificationSender({
      store: h.store,
      operations: h.operations,
      transport: transport.transport,
      language: 'en',
      cards: { isReady: () => true },
    })
    const event = decisionEvent(h.workspace, 'hd-aaa', 1, 'Choose the write scope')
    const result = await notifications.send(event, { chatId: CHAT, threadId: THREAD })
    assert.equal(result.outcome, 'sent')
    assert.equal(transport.sent.length, 1)
    const message = transport.sent[0]
    assert.ok(message.card !== undefined, 'a ready consumer turns a decision request into a card')
    const card = message.card as {
      config: Record<string, unknown>
      header: { title: { content: string } }
      elements: Array<{ tag: string; layout?: string; actions?: Array<{ type?: string; text: { content: string }; value: Record<string, unknown> }> }>
      body?: { elements: Array<{ tag: string; layout?: string; actions?: Array<{ type?: string; text: { content: string }; value: Record<string, unknown> }> }> }
    }
    assert.equal(card.header.title.content, 'Choose the write scope')
    assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' })
    const columns = assertEqualColumnGrid(card.body?.elements ?? card.elements, 'decision card')
    const buttons = columnButtons(columns)
    assert.deepEqual(buttons.map(button => button.text.content), [
      'Act on the suggestion', 'See details', 'I have another idea', 'Leave it for now',
    ])
    assert.equal(buttons[0].type, 'primary')
    assert.equal(buttons.some(button => button.type === 'danger'), false, 'no red button')
    assert.equal(buttons.filter(button => button.value.kind === 'superagent-human-decision-detail').length, 1)

    assert.equal(message.text, renderNotification(event, 'en'), 'the four-line text stays the fallback')
    assert.equal(message.text.trimEnd().split('\n').length, 6, 'a heading, a blank line and four lines')
    for (const deadButton of ['按建议办', '看详情', '我有其他想法', '先放着', 'See details']) {
      assert.equal(message.text.includes(deadButton), false, 'the text fallback carries no button label')
    }
    const serializedCard = JSON.stringify(card)
    for (const technical of ['03-decide', 'needs-decision', '.scratch/', 'demo']) {
      assert.equal(serializedCard.includes(technical), false, `${technical} stays off the card`)
    }

    const state = await h.store.read()
    const records = Object.values(state.cardActions)
    assert.equal(records.length, 1)
    assert.equal(records[0].itemKind, 'human-decision')
    assert.equal(records[0].itemKey, 'decision:hd-aaa')
    assert.equal(records[0].detail?.task, 'demo/03-decide')
    assert.equal(records[0].detail?.version, 1)
    assert.equal(records[0].detail?.label, 'See details')
    assert.equal(records[0].consumed, undefined)
    assert.equal(records[0].detail?.sends, undefined)
  } finally {
    await h.close()
  }
})

test('a conversation decision card records no ticket number and stays a four-line message', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport()
    const notifications = createNotificationSender({
      store: h.store,
      operations: h.operations,
      transport: transport.transport,
      language: 'en',
      cards: { isReady: () => true },
    })
    const event: NotifyEvent = {
      ...decisionEvent(h.workspace, 'hd-conv', 1, 'Open a separate repair ticket?'),
      humanDecision: {
        id: 'hd-conv',
        version: 1,
        sourceKind: 'conversation',
        topic: 'open-repair-ticket',
        title: 'Open a separate repair ticket?',
        decide: 'Should this acceptance fix become its own repair ticket?',
        whyNow: 'The repair would touch the integration script, outside this feature.',
        recommendation: 'Open one repair ticket and keep this feature closed.',
        howToReply: 'Reply 1 to open it / 2 to skip it / 3 to hold.',
      },
    }
    const result = await notifications.send(event, { chatId: CHAT, threadId: THREAD })
    assert.equal(result.outcome, 'sent')
    assert.equal(transport.sent.length, 1)
    const message = transport.sent[0]
    assert.equal(message.text, renderNotification(event, 'en'))
    assert.equal(message.text.trimEnd().split('\n').length, 6, 'a heading, a blank line and four lines')
    assert.ok(message.card !== undefined, 'the four-line card is still offered')
    const serialized = JSON.stringify(message.card)
    for (const technical of ['open-repair-ticket', 'conversation', 'demo', '.scratch/', '/Users/']) {
      assert.equal(serialized.includes(technical), false, `${technical} stays off the conversation card`)
    }
    const state = await h.store.read()
    const record = Object.values(state.cardActions)[0]
    assert.equal(record.itemKind, 'human-decision')
    assert.equal(record.detail?.requestId, 'hd-conv')
    assert.equal(record.detail?.version, 1)
    assert.equal(record.detail?.task, undefined, 'a conversation card records no ticket number')
  } finally {
    await h.close()
  }
})

test('a failed decision card send degrades to clean four-line text in the same delivery', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const sent: NotifyTransportMessage[] = []
    const transport: NotifyTransport = {
      name: 'card-then-text',
      async send(message) {
        sent.push(message)
        return message.card === undefined
          ? { delivered: true }
          : { delivered: false, code: 'command-failed', detail: 'the interactive card was rejected' }
      },
    }
    const warnings: string[] = []
    const notifications = createNotificationSender({
      store: h.store,
      operations: h.operations,
      transport,
      language: 'en',
      cards: { isReady: () => true },
      warn: (message) => { warnings.push(message) },
    })
    const event = decisionEvent(h.workspace, 'hd-aaa', 1, 'Choose the write scope')
    const result = await notifications.send(event, { chatId: CHAT, threadId: THREAD })
    assert.equal(result.outcome, 'sent')
    assert.equal(sent.length, 2, 'the card attempt and then the text fallback')
    assert.ok(sent[0].card !== undefined)
    assert.equal(sent[1].card, undefined, 'no buttons on the fallback message')
    assert.equal(sent[1].text, renderNotification(event, 'en'))
    assert.equal(sent[1].text.trimEnd().split('\n').length, 6)
    for (const deadButton of ['Act on the suggestion', 'See details', 'I have another idea', 'Leave it for now']) {
      assert.equal(sent[1].text.includes(deadButton), false, 'no dead button hint in the text')
    }
    assert.match(sent[1].idempotencyKey ?? '', /:text$/u, 'the fallback derives its own stable key')
    assert.notEqual(sent[1].idempotencyKey, sent[0].idempotencyKey, 'the fallback is its own message')
    assert.ok(
      larkCliIdempotencyKey(sent[1]).length <= LARK_CLI_IDEMPOTENCY_KEY_LIMIT,
      'the transport still emits a key within the provider limit',
    )
    assert.ok(warnings.some(message => /could not be delivered/u.test(message)))
    assert.ok(warnings.some(message => /four written lines as text/u.test(message)))
    const state = await h.store.read()
    assert.deepEqual(state.cardActions, {}, 'a card that never went out records no clickable buttons')
    assert.equal(
      await h.operations.needsSend(
        key(h, { eventKind: 'run.needs-human', itemKey: 'decision:hd-aaa' }),
        event.stateVersion,
      ),
      false,
      'the delivered text still records the state version',
    )
  } finally {
    await h.close()
  }
})

test('a decision request without a ready consumer is clean four-line text with no dead buttons', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport()
    const warnings: string[] = []
    const notifications = createNotificationSender({
      store: h.store,
      operations: h.operations,
      transport: transport.transport,
      language: 'en',
      cards: { isReady: () => false },
      warn: (message) => { warnings.push(message) },
    })
    const event = decisionEvent(h.workspace, 'hd-aaa', 1, 'Choose the write scope')
    const result = await notifications.send(event, { chatId: CHAT, threadId: THREAD })
    assert.equal(result.outcome, 'sent')
    assert.equal(transport.sent.length, 1)
    assert.equal(transport.sent[0].card, undefined)
    assert.equal(transport.sent[0].text, renderNotification(event, 'en'))
    assert.equal(transport.sent[0].text.trimEnd().split('\n').length, 6)
    for (const deadButton of ['Act on the suggestion', 'See details', 'I have another idea', 'Leave it for now']) {
      assert.equal(transport.sent[0].text.includes(deadButton), false)
    }
    assert.deepEqual((await h.store.read()).cardActions, {}, 'no fake detail entry is recorded')
    assert.ok(warnings.some(message => /callback consumer is not ready/u.test(message)))
    assert.ok(warnings.some(message => /four written lines/u.test(message)))
  } finally {
    await h.close()
  }
})

test('two decision requests never share one card, even on a coalesced send', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport()
    const notifications = createNotificationSender({
      store: h.store,
      operations: h.operations,
      transport: transport.transport,
      language: 'en',
      cards: { isReady: () => true },
    })
    const first = decisionEvent(h.workspace, 'hd-aaa', 1, 'Choose the write scope')
    const second = decisionEvent(h.workspace, 'hd-bbb', 1, 'Pick the release branch')
    const result = await notifications.sendMany([first, second], { chatId: CHAT, threadId: THREAD }, { mode: 'coalesced' })
    assert.equal(result.outcome, 'sent')
    assert.equal(transport.sent.length, 1)
    assert.equal(transport.sent[0].card, undefined, 'one message per decision; the grouped text is used')
    assert.equal(transport.sent[0].text, renderCoalescedNotification([first, second], 'en'))
    assert.ok(transport.sent[0].text.includes('Choose the write scope'))
    assert.ok(transport.sent[0].text.includes('Pick the release branch'))
    assert.deepEqual((await h.store.read()).cardActions, {})
  } finally {
    await h.close()
  }
})

test('the decision message has no technical field even when the event carries one', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const recording = recordingTransport()
    const notify = sender(h, recording.transport)
    const event = decisionEvent(h.workspace, 'hd-aaa', 1, 'Choose the write scope')
    event.tickets = [{
      id: '03-decide',
      title: 'Choose the write scope',
      execution: 'needs-decision',
      file: `.scratch/${FEATURE}/issues/03-decide.md`,
    }]
    assert.equal((await notify.publish(event)).results[0]?.outcome, 'sent')
    const text = recording.sent[0]?.text ?? ''
    for (const technical of ['03-decide', 'superagent', 'needs-decision', '.scratch/']) {
      assert.equal(text.includes(technical), false, `${technical} stays out of the sent body`)
    }
    assert.match(text, /^## Choose the write scope$/mu)
  } finally {
    await h.close()
  }
})

/** One open major repair request event carrying the controller's written text. */
function repairEvent(workspace: string, id: string, version: number, title: string): NotifyEvent {
  return {
    kind: 'run.needs-human',
    workspace,
    feature: FEATURE,
    stateVersion: `needs-human:repair:${id}@v${version}`,
    itemKey: `repair:${id}`,
    tickets: [],
    majorRepair: {
      id,
      version,
      task: '06',
      title,
      decide: 'May this repair touch code outside the ticket write scope?',
      whyNow: 'Without it the rerun is refused again.',
      recommendation: 'Widen this one scope, then let the Domain Lead close it.',
      howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
    },
  }
}
/** The system-written authorization request event. */
function authorizationEvent(workspace: string, version: number): NotifyEvent {
  return {
    kind: 'run.needs-human',
    workspace,
    feature: FEATURE,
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

test('an authorization request is sent as its four-line card and deduped by id and version', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport()
    const notifications = createNotificationSender({
      store: h.store,
      operations: h.operations,
      transport: transport.transport,
      language: 'en',
      cards: { isReady: () => true },
    })
    const event = authorizationEvent(h.workspace, 1)
    const result = await notifications.send(event, { chatId: CHAT, threadId: THREAD })
    assert.equal(result.outcome, 'sent')
    assert.equal(transport.sent.length, 1)
    const message = transport.sent[0]
    assert.ok(message.card !== undefined, 'the authorization request is one interactive card')
    const card = message.card as {
      header: { title: { content: string } }
      elements: Array<{ tag: string; content?: string; layout?: string; actions?: Array<{ type?: string; text: { content: string } }> }>
      body?: { elements: Array<{ tag: string; content?: string; layout?: string; actions?: Array<{ type?: string; text: { content: string } }> }> }
    }
    const elements = card.body?.elements ?? card.elements
    assert.equal(card.header.title.content, 'Run authorization needed')
    assert.deepEqual(elements[0].content?.split('\n'), [
      '**What you need to decide:** Should I authorize one run for this work now?',
      '**Why this needs you now:** The work is ready, but no run authorization covers it, so I cannot start yet.',
      '**My recommendation:** My recommendation: authorize one run so the ready work can start.',
      '**How you can reply:** Tap "Act on the suggestion" to agree; "I have another idea" to change the scope; '
        + '"Leave it for now" to hold.',
    ])
    assertEqualColumnGrid(elements, 'authorization card')
    for (const technical of [FEATURE, '.scratch/', '/workspace/', 'superagent_', 'demo/']) {
      assert.equal(JSON.stringify(card).includes(technical), false, `${technical} stays off the card`)
    }

    const state = await h.store.read()
    const records = Object.values(state.cardActions)
    assert.equal(records.length, 1)
    assert.equal(records[0].itemKind, 'human-decision')
    assert.equal(records[0].itemKey, 'decision:hd-auth')

    // Repeating the same version sends nothing; a rewritten request (a new
    // version) sends exactly one more message.
    assert.equal((await notifications.send(event, { chatId: CHAT, threadId: THREAD })).outcome, 'suppressed')
    assert.equal(transport.sent.length, 1)
    assert.equal(
      (await notifications.send(authorizationEvent(h.workspace, 2), { chatId: CHAT, threadId: THREAD })).outcome,
      'sent',
    )
    assert.equal(transport.sent.length, 2)
    assert.equal(
      (await notifications.send(authorizationEvent(h.workspace, 2), { chatId: CHAT, threadId: THREAD })).outcome,
      'suppressed',
    )
    assert.equal(transport.sent.length, 2, 'a new version is sent once, never repeatedly')
  } finally {
    await h.close()
  }
})
test('a major repair request is one card plus its four-line text with its own click slot', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport()
    const notifications = createNotificationSender({
      store: h.store,
      operations: h.operations,
      transport: transport.transport,
      language: 'en',
      cards: { isReady: () => true },
    })
    const event = repairEvent(h.workspace, 'rr-aaa', 1, 'Allow the extra write scope')
    const result = await notifications.send(event, { chatId: CHAT, threadId: THREAD })
    assert.equal(result.outcome, 'sent')
    assert.equal(transport.sent.length, 1)
    const message = transport.sent[0]
    assert.ok(message.card !== undefined, 'a written repair request reuses the decision card')
    const card = message.card as {
      config: Record<string, unknown>
      header: { title: { content: string } }
      elements: Array<{ tag: string; layout?: string; actions?: Array<{ text: { content: string }; value: Record<string, unknown> }> }>
      body?: { elements: Array<{ tag: string; layout?: string; actions?: Array<{ text: { content: string }; value: Record<string, unknown> }> }> }
    }
    assert.equal(card.header.title.content, 'Allow the extra write scope')
    assert.deepEqual(card.config, { update_multi: true, width_mode: 'default' })
    assertEqualColumnGrid(card.body?.elements ?? card.elements, 'the same 2x2 equal-width layout')
    assert.equal(message.text, renderNotification(event, 'en'))
    assert.equal(message.text.trimEnd().split('\n').length, 6)
    // Opaque action ids are a digest of the event identity; a short task
    // number like "06" can legitimately appear inside the hex digest.
    const serializedCard = JSON.stringify(card).replace(/nh_[0-9a-f]+/gu, '')
    for (const technical of ['06', 'demo', '.scratch/', 'needs-decision', 'superagent_task']) {
      assert.equal(serializedCard.includes(technical), false, `${technical} stays off the card`)
    }

    const records = Object.values((await h.store.read()).cardActions)
    assert.equal(records.length, 1)
    assert.equal(records[0].itemKind, 'human-decision')
    assert.equal(records[0].itemKey, 'repair:rr-aaa', 'the repair source keeps its own dedupe slot')
    assert.equal(records[0].detail?.requestId, 'rr-aaa')
    assert.equal(records[0].detail?.task, 'demo/06')
    assert.equal(
      await h.operations.needsSend(
        key(h, { eventKind: 'run.needs-human', itemKey: 'repair:rr-aaa' }),
        event.stateVersion,
      ),
      false,
      'the delivered version is recorded under the repair slot',
    )
  } finally {
    await h.close()
  }
})

test('a major repair request without a ready consumer is clean four-line text with no dead buttons', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport()
    const warnings: string[] = []
    const notifications = createNotificationSender({
      store: h.store,
      operations: h.operations,
      transport: transport.transport,
      language: 'en',
      cards: { isReady: () => false },
      warn: (message) => { warnings.push(message) },
    })
    const event = repairEvent(h.workspace, 'rr-aaa', 1, 'Allow the extra write scope')
    const result = await notifications.send(event, { chatId: CHAT, threadId: THREAD })
    assert.equal(result.outcome, 'sent')
    assert.equal(transport.sent.length, 1)
    assert.equal(transport.sent[0].card, undefined)
    assert.equal(transport.sent[0].text, renderNotification(event, 'en'))
    for (const deadButton of ['Act on the suggestion', 'See details', 'I have another idea', 'Leave it for now']) {
      assert.equal(transport.sent[0].text.includes(deadButton), false)
    }
    assert.deepEqual((await h.store.read()).cardActions, {}, 'no fake detail entry is recorded')
    assert.ok(warnings.some(message => /callback consumer is not ready/u.test(message)))
    assert.ok(warnings.some(message => /four written lines/u.test(message)),
      'the warning names the four written lines, not the legacy 1/2/3 block')
  } finally {
    await h.close()
  }
})
