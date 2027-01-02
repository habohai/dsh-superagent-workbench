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
  classifyDecisionCardChange,
  createNotificationSender,
  NOTIFY_SENDER_SERVICE_NAME,
  notificationBatchIdempotencyKey,
  notificationIdempotencyKey,
  renderCoalescedNotification,
  renderDeliverySummaryNotification,
  renderDigestNotification,
  renderNotification,
} from '../src/notification-send.js'
import type { DecisionCardChangeKind, NotificationSender } from '../src/notification-send.js'
import { createNotifyOperations } from '../src/notify-operations.js'
import type { NotifyOperations } from '../src/notify-operations.js'
import {
  NotificationStore,
  dedupeKey,
  findLatestNotificationDecisionCard,
  findNotificationDecisionCards,
  findPreviousNotificationDecisionCard,
  isNotificationDecisionCardAnswered,
  setFeatureSwitch,
  setWorkspaceSwitch,
  subscribe,
} from '../src/notification-store.js'
import type {
  NotificationDecisionCardOption,
  NotificationDecisionCardSnapshot,
  NotificationKey,
  NotificationSubscription,
} from '../src/notification-store.js'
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
  NEEDS_HUMAN_CARD_ACTION_KIND,
  createCardRoutingNotifyTransport,
  createLarkCliInteractiveCardTransport,
  renderSupersededHumanDecisionCard,
} from '../src/notification-card.js'
import type { FeishuCardJson, LarkCliCardMessageUpdater, LarkCliCardUpdateResult } from '../src/notification-card.js'
import { createNeedsHumanCardCallbackHandler } from '../src/notification-card-callback.js'
import type { HumanDecisionRequest } from '../src/human-decisions.js'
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
 * Assert a written decision card's single responsive option row: Card 2.0
 * `column_set` with `flex_mode: 'flow'`, one `auto` column per real option and
 * one direct natural-width (`default`) button per column.
 */
function assertOptionFlowRow(
  elements: readonly DecisionColumnSet[],
  message: string,
  expectedOptions: number,
): DecisionColumn[][] {
  const rows = elements.filter(element => element.tag === 'column_set')
  assert.equal(rows.length, 1, `${message}: one responsive option row`)
  assert.equal(elements.some(element => element.tag === 'action'), false, `${message}: no legacy action + bisected rows`)
  const row = rows[0]
  assert.equal(row.flex_mode, 'flow', `${message}: columns flow side by side and auto-wrap when narrow`)
  const columns = row.columns ?? []
  assert.equal(columns.length, expectedOptions, `${message}: one column per real option`)
  for (const column of columns) {
    assert.equal(column.width, 'auto', `${message}: column sizes to its button`)
    assert.equal(column.weight, undefined, `${message}: no weighted or device-specific layout`)
    assert.deepEqual((column.elements ?? []).map(element => element.tag), ['button'], `${message}: one direct button per column`)
    assert.equal(column.elements?.[0]?.width, 'default', `${message}: natural button width for responsive wrapping`)
  }
  return [columns]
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

test('a completed delivery is plain two-line text with no Markdown markers; historical alert fallbacks keep their Feishu post formatting', () => {
  const workspace = '/workspace/demo'
  const completed = completedEvent(workspace)
  const orchestrator = orchestratorFailedEvent(workspace)

  for (const language of ['zh', 'en'] as const) {
    const label = `run.completed/${language}`
    const text = renderNotification(completed, language)
    assert.equal(text, language === 'zh'
      ? '已交付：登录改造已完成\n新的登录流程已经上线，旧入口仍然可用。'
      : 'Delivered: 登录改造已完成\n新的登录流程已经上线，旧入口仍然可用。')
    assert.deepEqual(gatewayMarkdownMarkers(text), [], `${label}: no Markdown heading, bold, list or inline-code marker`)
    assert.equal(gatewayHasMarkdownTable(text), false, `${label}: no table syntax`)
    assert.equal(gatewayReplyKind(text), 'text', `${label}: the gateway routes it as plain text, never a post card body`)
    assert.doesNotMatch(text, /\/workspace\/demo|\.scratch\/|"schema"|"tag"|button|behaviors|actionId/u, `${label}: no local path or card JSON`)
  }

  for (const language of ['zh', 'en'] as const) {
    const label = `${orchestrator.kind}/${language}`
    const text = renderNotification(orchestrator, language)
    const markers = gatewayMarkdownMarkers(text)
    assert.ok(markers.includes('heading'), `${label}: a heading marker is present`)
    assert.ok(markers.includes('bold'), `${label}: a bold marker is present`)
    assert.equal(gatewayHasMarkdownTable(text), false, `${label}: no table syntax`)
    assert.equal(gatewayReplyKind(text), 'post', `${label}: the historical alert fallback still routes as a post`)
    assert.doesNotMatch(text, /\/workspace\/demo|\.scratch\//u, `${label}: no local path`)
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

test('the delivery template is exactly two plain-text lines built from the written title and summary', () => {
  const zh = renderNotification(completedEvent('/workspace/demo'), 'zh')
  assert.equal(zh, '已交付：登录改造已完成\n新的登录流程已经上线，旧入口仍然可用。')
  assert.equal(zh.split('\n').length, 2, 'exactly two lines, no heading, blank lines or trailing newline')
  assert.doesNotMatch(zh, /回复选项|Reply options|demo|01-first|\.scratch\/|^#|\*\*|交付了什么|结果如何|是否需要人操作|整体验收通过|无需处理/u,
    'no reply options, fixed three labels, heading, bold, feature directory or ticket id')

  const en = renderNotification(completedEvent('/workspace/demo'), 'en')
  assert.equal(en, 'Delivered: 登录改造已完成\n新的登录流程已经上线，旧入口仍然可用。')
  assert.equal(en.split('\n').length, 2, 'English keeps the same two-line structure')
  assert.doesNotMatch(en, /^#|\*\*|What was delivered|The result|Do you need to do anything|overall review passed|nothing to do|reply options|demo|01-first|\.scratch\//u,
    'no heading, three fixed labels, reply options, feature directory or ticket id')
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

test('the written decision message is sent immediately and dedupes by state version', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport()
    const notifications = sender(h, transport.transport)
    const event = decisionEvent(h.workspace, 'hd-aaa', 1, 'Choose the write scope')
    const first = await notifications.publish(event)
    assert.equal(first.results[0].outcome, 'sent')
    assert.equal(transport.sent[0].text, renderNotification(event, 'en'), 'the written decision is a pure four-line template')
    assert.match(transport.sent[0].text, /^## Choose the write scope$/mu)
    assert.match(transport.sent[0].text, /^\*\*What you need to decide:\*\* Allow src\/outside-scope\.ts\?$/mu)
    assert.match(transport.sent[0].text, /^\*\*How you can reply:\*\* Reply 1 to widen it \/ 2 to keep it \/ 3 to hold\.$/mu)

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
    const first = decisionEvent(h.workspace, 'hd-first', 1, 'Choose the write scope')
    const second = decisionEvent(h.workspace, 'hd-second', 1, 'Pick the release branch')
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
    assert.equal(transport.sent[0].card, undefined, 'a completed delivery is never attached as a card')
    assert.equal(transport.sent[0].text, 'Delivered: 登录改造已完成\n新的登录流程已经上线，旧入口仍然可用。')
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

    // A historical button-less display event keeps the existing card fallback
    // semantics; a completed delivery no longer takes this path.
    const event = orchestratorFailedEvent(h.workspace)
    const eventKey = key(h, { eventKind: 'run.orchestrator-failed' })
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
    assert.equal(await h.operations.needsSend(eventKey, event.stateVersion), true)

    transport.state.delivered = true
    const second = await notifications.publish(event)
    assert.equal(second.results[0].outcome, 'sent')
    assert.ok(transport.sent[2].card !== undefined, 'a retry of the same version asks for the display card again')
    assert.equal(transport.sent[2].idempotencyKey, transport.sent[0].idempotencyKey)
    assert.equal(await h.operations.needsSend(eventKey, event.stateVersion), false)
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
    // A historical button-less display event keeps the existing card fallback
    // semantics; a completed delivery no longer takes this path.
    const event = orchestratorFailedEvent(h.workspace)
    const result = await notifications.send(event, { chatId: CHAT, threadId: THREAD })
    assert.equal(result.outcome, 'sent')
    assert.equal(sent.length, 2, 'one failed card attempt plus one readable text fallback')
    assert.ok(sent[0].card !== undefined, 'the first attempt is the display card')
    assert.equal(sent[1].card, undefined, 'the fallback carries no card payload')
    assert.equal(sent[1].text, renderNotification(event, 'en'), 'the fallback is the readable alert text')
    assert.match(sent[1].text, /^## The automated work did not complete$/mu)
    assert.match(sent[1].text, /^\*\*What happened:\*\* /mu)
    assert.match(sent[1].text, /^\*\*What you need to do:\*\* /mu)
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
    const event = decisionEvent(h.workspace, 'hd-aaa', 1, 'Choose the write scope')
    const result = await notifications.publish(event)
    assert.equal(result.results[0].outcome, 'sent')
    assert.equal(calls.length, 1)
    const body = JSON.parse(calls[0].calls[0].arguments) as { chat: string; text: string }
    assert.equal(body.chat, THREAD, 'the thread-targeted event names the topic id')
    assert.equal(body.text, renderNotification(event, 'zh'), 'the gateway receives the four-line written decision')
    assert.match(body.text, /^## Choose the write scope$/mu)
    assert.match(body.text, /Allow src\/outside-scope\.ts\?/u)
    assert.doesNotMatch(body.text, /\[Superagent|01-first/u)
    assert.equal(await h.operations.needsSend(
      key(h, { eventKind: 'run.needs-human', itemKey: 'decision:hd-aaa' }),
      'needs-human:hd-aaa@v1',
    ), false)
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
    const first = decisionEvent(h.workspace, 'hd-aaa', 1, 'Choose the write scope')
    const target = { chatId: CHAT, threadId: THREAD }
    const result = await notifications.send(first, target)
    assert.equal(result.outcome, 'sent')
    const key = transport.sent[0].idempotencyKey
    assert.ok(key !== undefined)
    assert.equal(key, notificationIdempotencyKey(first, target))
    assert.ok(key.length <= LARK_CLI_IDEMPOTENCY_KEY_LIMIT)

    const another = decisionEvent(h.workspace, 'hd-aaa', 2, 'Choose the write scope')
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
  assert.equal(larkFlag(fake.calls[0].argv, '--msg-type'), 'post',
    'the default transport routes a completed delivery as a text post, never an interactive card')
  const deliveryPost = larkPost(fake.calls[0])
  assert.equal(deliveryPost.zh_cn.title, '', 'no heading becomes a post title')
  assert.deepEqual(deliveryPost.zh_cn.content, [[{
    tag: 'md',
    text: 'Delivered: 登录改造已完成\n新的登录流程已经上线，旧入口仍然可用。',
  }]], 'the delivery body is exactly the two plain-text lines')
  assert.equal(larkBody(fake.calls[0]).includes('"schema":"2.0"'), false, 'no card JSON is sent')
  assert.equal(larkBody(fake.calls[0]).includes('interactive'), false)
})

test('a written decision stays a four-line post while a delivery routes to a two-line text post, never an interactive display card', async () => {
  const fake = new RecordingLarkSubprocess()
  const notifications = simpleSender(larkCardRoutingTransport(fake))
  const workspace = '/workspace/demo'
  const decision = decisionEvent(workspace, 'hd-aaa', 1, 'Choose the write scope')
  const completed = completedEvent(workspace)
  for (const event of [decision, completed]) {
    const result = await notifications.send(event, { chatId: CHAT })
    assert.equal(result.outcome, 'sent', event.kind)
  }
  assert.equal(fake.calls.length, 2)

  // Without a ready callback consumer the written decision keeps the safe
  // post path: no dead buttons and only the title plus four written lines.
  const decisionSpec = fake.calls[0]
  assert.equal(larkFlag(decisionSpec.argv, '--msg-type'), 'post')
  const decisionExpected = splitPostMarkdown(renderNotification(decision, 'en'))
  const decisionPost = larkPost(decisionSpec)
  assert.equal(decisionPost.zh_cn.title, decisionExpected.title)
  assert.deepEqual(decisionPost.zh_cn.content, [[{ tag: 'md', text: decisionExpected.body }]])
  const decisionBody = decisionPost.zh_cn.content[0][0].text
  assert.doesNotMatch(decisionBody, /^## /mu, 'the title heading is not repeated in the body')
  assert.match(decisionBody, /^\*\*What you need to decide:\*\* Allow src\/outside-scope\.ts\?$/mu)
  assert.match(decisionBody, /^\*\*How you can reply:\*\* Reply 1 to widen it \/ 2 to keep it \/ 3 to hold\.$/mu)
  assert.doesNotMatch(decisionBody, /\[Superagent|Reply options|`superagent_task`/u)

  const deliverySpec = fake.calls[1]
  assert.equal(deliverySpec.argv.includes('+messages-send'), true)
  assert.equal(larkFlag(deliverySpec.argv, '--as'), 'bot')
  assert.equal(larkFlag(deliverySpec.argv, '--chat-id'), CHAT)
  assert.equal(larkFlag(deliverySpec.argv, '--msg-type'), 'post',
    'the completed delivery stays on the text post channel, not the interactive card channel')
  assert.equal(larkFlag(deliverySpec.argv, '--content'), '-')
  assert.equal(deliverySpec.argv.includes('--markdown'), false)
  const key = larkFlag(deliverySpec.argv, '--idempotency-key')
  assert.ok(key !== undefined && key.length <= LARK_CLI_IDEMPOTENCY_KEY_LIMIT)
  const deliveryPost = larkPost(deliverySpec)
  const expected = splitPostMarkdown(renderNotification(completed, 'en'))
  assert.equal(deliveryPost.zh_cn.title, '', 'the delivery has no Markdown heading to lift into a title')
  assert.deepEqual(deliveryPost.zh_cn.content, [[{ tag: 'md', text: expected.body }]])
  assert.deepEqual(deliveryPost.zh_cn.content[0][0].text.split('\n'), [
    'Delivered: 登录改造已完成',
    '新的登录流程已经上线，旧入口仍然可用。',
  ], 'the text post carries exactly the two plain-text lines: prefix + written title, then the written summary')
  assert.equal(deliveryPost.zh_cn.content[0][0].text, renderNotification(completed, 'en'))
  const serialized = larkBody(deliverySpec)
  for (const forbidden of ['"schema":"2.0"', '"tag":"button"', '"tag":"action"', 'behaviors', 'actionId', 'What was delivered', 'The result:', 'Do you need to do anything', '交付了什么', '结果如何', '是否需要人操作', 'demo']) {
    assert.equal(serialized.includes(forbidden), false, `the delivery text carries no ${forbidden}`)
  }
})

test('a written decision without a ready callback consumer stays a plain post on the card-routing transport', async () => {
  const fake = new RecordingLarkSubprocess()
  const notifications = simpleSender(larkCardRoutingTransport(fake))
  const event = decisionEvent('/workspace/demo', 'hd-aaa', 1, 'Choose the write scope')
  const result = await notifications.send(event, { chatId: CHAT })
  assert.equal(result.outcome, 'sent')
  assert.equal(fake.calls.length, 1)
  const spec = fake.calls[0]
  assert.equal(larkFlag(spec.argv, '--msg-type'), 'post', 'a decision without a callback consumer keeps the light post')
  const payload = larkPost(spec)
  const expected = splitPostMarkdown(renderNotification(event, 'en'))
  assert.equal(payload.zh_cn.title, expected.title)
  assert.deepEqual(payload.zh_cn.content, [[{ tag: 'md', text: expected.body }]])
  assert.equal(larkBody(spec).includes('"schema":"2.0"'), false, 'no card JSON')
  assert.match(payload.zh_cn.content[0][0].text, /^\*\*What you need to decide:\*\*/mu)
  assert.match(payload.zh_cn.content[0][0].text, /^\*\*How you can reply:\*\*/mu)
})

test('a single historical display event delivered through sendMany as its own message is a card; a completed delivery stays two-line text and merged groups and digests stay post', async () => {
  const singleFake = new RecordingLarkSubprocess()
  const single = simpleSender(larkCardRoutingTransport(singleFake))
  const failure = orchestratorFailedEvent('/workspace/demo')
  const singleResult = await single.sendMany([failure], { chatId: CHAT }, { mode: 'coalesced' })
  assert.equal(singleResult.outcome, 'sent')
  assert.equal(larkFlag(singleFake.calls[0].argv, '--msg-type'), 'interactive',
    'a single historical display event still leaves as its own display card')
  assert.equal(cardHeaderTitle(larkCard(singleFake.calls[0])), 'The automated work did not complete')

  const deliveryFake = new RecordingLarkSubprocess()
  const deliverySender = simpleSender(larkCardRoutingTransport(deliveryFake))
  const completed = completedEvent('/workspace/demo')
  const deliveryResult = await deliverySender.sendMany([completed], { chatId: CHAT }, { mode: 'coalesced' })
  assert.equal(deliveryResult.outcome, 'sent')
  assert.equal(larkFlag(deliveryFake.calls[0].argv, '--msg-type'), 'post',
    'a completed delivery delivered through sendMany stays on the text post channel')
  const deliveryBody = larkPost(deliveryFake.calls[0]).zh_cn.content[0][0].text
  assert.equal(deliveryBody, renderNotification(completed, 'en'))
  assert.equal(deliveryBody.split('\n').length, 2, 'exactly two plain-text lines')
  assert.equal(larkBody(deliveryFake.calls[0]).includes('"schema":"2.0"'), false, 'never interactive card JSON')

  const mergedEvents = [
    decisionEvent('/workspace/demo', 'hd-merged-a', 1, 'Choose the write scope'),
    decisionEvent('/workspace/demo', 'hd-merged-b', 1, 'Pick the release branch'),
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
  const digestEvent = decisionEvent('/workspace/demo', 'hd-digest', 1, 'Choose the write scope')
  const digestResult = await digest.sendMany([digestEvent], { chatId: CHAT }, { mode: 'digest' })
  assert.equal(digestResult.outcome, 'sent')
  assert.equal(larkFlag(digestFake.calls[0].argv, '--msg-type'), 'post',
    'a digest never becomes a card, even with one event')
  assert.equal(larkPost(digestFake.calls[0]).zh_cn.title, 'Progress summary')
})

test('sendMany in delivery-summary mode makes one plain-text post for a quiet-hours delivery backlog and spends one call', async () => {
  const fake = new RecordingLarkSubprocess()
  const notifications = simpleSender(larkCardRoutingTransport(fake))
  const workspace = '/workspace/demo'
  const first = completedEvent(workspace, {
    feature: 'login-flow',
    stateVersion: 'completed:review-2',
    delivery: { title: '登录改造已完成', summary: '新的登录流程已经上线，旧入口仍然可用。' },
  })
  const second = completedEvent(workspace, {
    feature: 'export-center',
    stateVersion: 'completed:review-3',
    delivery: { title: '导出中心支持断点续传', summary: '大文件导出中断后可以从上次的位置继续。' },
  })
  const result = await notifications.sendMany([first, second], { chatId: CHAT }, { mode: 'delivery-summary' })
  assert.equal(result.outcome, 'sent')
  assert.deepEqual(result.eventKinds, ['run.completed', 'run.completed'])
  assert.deepEqual(result.stateVersions, ['completed:review-2', 'completed:review-3'],
    'one message covers both state versions for dedupe')
  assert.equal(fake.calls.length, 1, 'the whole quiet-hours backlog is one transport call')
  const spec = fake.calls[0]
  assert.equal(larkFlag(spec.argv, '--msg-type'), 'post', 'the delivery summary stays on the plain-text post channel')
  assert.equal(larkFlag(spec.argv, '--content'), '-')
  const payload = larkPost(spec)
  assert.equal(payload.zh_cn.title, '', 'the plain-text summary has no Markdown heading to lift into a title')
  const body = payload.zh_cn.content[0][0].text
  assert.equal(body, renderDeliverySummaryNotification([first, second], 'en'))
  assert.deepEqual(body.split('\n'), [
    'Delivered: 登录改造已完成',
    '新的登录流程已经上线，旧入口仍然可用。',
    '',
    'Delivered: 导出中心支持断点续传',
    '大文件导出中断后可以从上次的位置继续。',
  ], 'both deliveries keep their written title and summary verbatim in one plain-text message')
  const serialized = larkBody(spec)
  for (const forbidden of ['"schema":"2.0"', '"tag":"button"', '"tag":"action"', 'behaviors', 'actionId', 'What was delivered', 'The result:', 'Do you need to do anything', '交付了什么', '结果如何', '是否需要人操作', 'Progress summary', 'Recent progress', 'login-flow', 'export-center']) {
    assert.equal(serialized.includes(forbidden), false, `the delivery summary carries no ${forbidden}`)
  }

  // A decision card is never accepted by the delivery summary template: the
  // send fails closed without a transport call instead of mixing it in.
  const refusedFake = new RecordingLarkSubprocess()
  const refused = simpleSender(larkCardRoutingTransport(refusedFake))
  const decision = decisionEvent(workspace, 'hd-never-a-summary', 1, 'Choose the write scope')
  const mixed = await refused.sendMany([first, decision], { chatId: CHAT }, { mode: 'delivery-summary' })
  assert.equal(mixed.outcome, 'failed')
  assert.match(mixed.reason ?? '', /may carry only run\.completed/u)
  assert.equal(refusedFake.calls.length, 0, 'no mixed message is sent')
})

test('the tool transport keeps readable text for a historical display event and for a completed delivery, with no card JSON or warnings', async () => {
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
    const failure = orchestratorFailedEvent(h.workspace)
    const failed = await notifications.publish(failure)
    assert.equal(failed.results[0].outcome, 'sent')
    assert.equal(calls.length, 1)
    const failureBody = JSON.parse(calls[0].calls[0].arguments) as { chat: string; text: string }
    assert.equal(failureBody.chat, THREAD)
    assert.equal(failureBody.text, renderNotification(failure, 'en'),
      'the gateway receives the readable alert text for the historical display event, never card JSON')
    assert.equal(failureBody.text.includes('"schema"'), false)
    assert.match(failureBody.text, /^## The automated work did not complete$/mu)

    const event = completedEvent(h.workspace)
    const result = await notifications.publish(event)
    assert.equal(result.results[0].outcome, 'sent')
    assert.equal(calls.length, 2)
    const body = JSON.parse(calls[1].calls[0].arguments) as { chat: string; text: string }
    assert.equal(body.chat, THREAD)
    assert.equal(body.text, renderNotification(event, 'en'), 'the gateway receives the readable two-line text, never card JSON')
    assert.equal(body.text, 'Delivered: 登录改造已完成\n新的登录流程已经上线，旧入口仍然可用。')
    assert.equal(body.text.includes('"schema"'), false)
    assert.equal(warnings.length, 0, 'the tool channel is a normal text fallback, not a warning')
    assert.deepEqual((await h.store.read()).cardActions, {})
  } finally {
    await h.close()
  }
})

test('coalesced and digest texts keep their Markdown when sent through lark-cli', async () => {
  const workspace = '/workspace/demo'
  const first = decisionEvent(workspace, 'hd-first', 1, 'Choose the write scope')
  const second = decisionEvent(workspace, 'hd-second', 1, 'Pick the release branch')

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
  assert.match(coalescedBody, /^### Choose the write scope · requirement `demo`$/mu,
    'the requirement heading is readable and the slug stays secondary')
  assert.match(coalescedBody, /^- \*\*Choose the write scope\*\*$/mu)
  assert.match(coalescedBody, /^- \*\*Pick the release branch\*\*$/mu)
  assert.match(coalescedBody, /^  - \*\*What you need to decide:\*\* Allow src\/outside-scope\.ts\?$/mu)
  assert.match(coalescedBody, /^  - \*\*How you can reply:\*\* Reply 1 to widen it \/ 2 to keep it \/ 3 to hold\.$/mu)
  assert.doesNotMatch(coalescedBody, /\[Superagent|Reply options|`superagent_task`|event\(s\)|folded|coalescing window|合并窗口|被折叠|feature /u,
    'no legacy heading, ticket reply options, counts or scheduling wording')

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
  assert.match(digestBody, /^### Pick the release branch · requirement `demo`$/mu)
  assert.match(digestBody, /^- \*\*Pick the release branch\*\*$/mu)
  assert.match(digestBody, /^- \*\*Choose the write scope\*\*$/mu)
  assert.match(digestBody, /^  - \*\*What you need to decide:\*\* Allow src\/outside-scope\.ts\?$/mu)
  assert.equal(digestBody.includes('folded'), false, 'the digest no longer explains folding')
  assert.equal(digestBody.includes('event(s)'), false, 'the digest no longer counts events')
  assert.doesNotMatch(digestBody, /\[Superagent|Reply options|`superagent_task`/u)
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

test('with cards disabled no warning is logged; needs-human stays text while a completed delivery is always two-line text, never a display card', async () => {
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

    // A completed delivery never depends on a card callback consumer at all:
    // whether `cards` is absent, not ready or ready, it is sent as exactly two
    // plain-text lines and never attached as a card payload or action record.
    for (const [label, cards] of [
      ['not injected', undefined],
      ['not ready', { isReady: () => false }],
      ['ready', { isReady: () => true }],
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
        stateVersion: label === 'not injected'
          ? 'completed:review-5'
          : label === 'not ready' ? 'completed:review-6' : 'completed:review-7',
      })
      const doneResult = await displaySender.send(done, { chatId: CHAT, threadId: THREAD })
      assert.equal(doneResult.outcome, 'sent', label)
      assert.equal(displayTransport.sent.length, 1, `${label}: one text message, no card attempt or fallback retry`)
      assert.equal(displayTransport.sent[0].card, undefined, `${label}: run.completed never carries a card payload`)
      assert.equal(displayTransport.sent[0].text, renderNotification(done, 'en'), `${label}: the message is the readable text`)
      assert.equal(displayTransport.sent[0].text, 'Delivered: 登录改造已完成\n新的登录流程已经上线，旧入口仍然可用。')
      assert.equal(displayTransport.sent[0].text.split('\n').length, 2, `${label}: exactly two plain-text lines`)
      assert.equal(displayWarnings.length, 0, `${label}: no card warning or callback-not-ready warning for a delivery`)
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
      options: [
        { id: 'widen', label: 'Widen the write scope', role: 'act', consequence: 'The ticket can rerun.' },
        { id: 'keep', label: 'Keep the current scope', role: 'decline' },
        { id: 'later', label: 'Decide later', role: 'hold' },
      ],
      recommendedOptionId: 'widen',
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

test('a decision card sends the short body with its real options in a responsive flow row and keeps the four-line text fallback', async () => {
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
    const event = { ...decisionEvent(h.workspace, 'hd-aaa', 1, 'Choose the write scope'), displayTitle: '登录改造' }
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
    const cardElements = card.body?.elements ?? card.elements
    assert.equal((cardElements[0] as { content?: string }).content, 'You need to decide about “登录改造”. The ticket stopped because the write scope is too narrow.')
    const columns = assertOptionFlowRow(cardElements, 'decision card', 3)
    const buttons = columnButtons(columns)
    assert.deepEqual(buttons.map(button => button.text.content), [
      'Widen the write scope (Recommended)', 'Keep the current scope', 'Decide later',
    ])
    assert.equal(buttons[0].type, 'primary')
    assert.deepEqual(buttons.slice(1).map(button => button.type), ['default', 'default'])
    assert.equal(buttons.some(button => button.type === 'danger'), false, 'no red button')
    assert.deepEqual(buttons.map(button => button.value.choice), ['act', 'decline', 'hold'])
    assert.equal(buttons.some(button => button.value.kind === 'superagent-human-decision-detail'), false,
      'no detail button is rendered on the new card')
    for (const generic of ['Act on the suggestion', 'See details', 'I have another idea', 'Leave it for now']) {
      assert.equal(JSON.stringify(card).includes(generic), false, `the card does not render generic label ${generic}`)
    }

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
    assert.deepEqual((records[0] as unknown as { choiceLabels?: unknown }).choiceLabels, {
      act: 'Widen the write scope', decline: 'Keep the current scope', hold: 'Decide later',
    }, 'the persisted action maps each role to its real option label for a later real-label receipt')
    assert.equal((records[0] as unknown as { recommendedOptionId?: unknown }).recommendedOptionId, 'widen')
    assert.equal(records[0].detail?.label, 'See details', 'legacy detail metadata stays available without a rendered detail button')
    assert.equal(records[0].consumed, undefined)
    assert.equal(records[0].detail?.sends, undefined)
  } finally {
    await h.close()
  }
})

test('a conversation decision without structured options is delivered as a button-less read-only card and records no ticket number', async () => {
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
    assert.ok(message.card !== undefined, 'the old no-options record still degrades to a read-only card')
    const card = message.card as { header: { template?: string }; body?: { elements?: DecisionColumnSet[] } }
    assert.equal(card.header.template, 'grey')
    assert.deepEqual((card.body?.elements ?? []).map(element => element.tag), ['markdown'],
      'only the short body renders: no buttons, no detail button and no callback row')
    assert.equal((card.body?.elements?.[0] as { content?: string }).content, 'The repair would touch the integration script, outside this feature.')
    const serialized = JSON.stringify(message.card)
    for (const technical of ['open-repair-ticket', 'conversation', 'demo', '.scratch/', '/Users/']) {
      assert.equal(serialized.includes(technical), false, `${technical} stays off the conversation card`)
    }
    for (const forbidden of ['behaviors', 'callback', 'superagent-needs-human', 'superagent-human-decision-detail', 'button']) {
      assert.equal(serialized.includes(forbidden), false, `a read-only card contains no ${forbidden}`)
    }
    const state = await h.store.read()
    const record = Object.values(state.cardActions)[0]
    assert.equal(record.itemKind, 'human-decision')
    assert.equal((record as unknown as { readOnly?: unknown }).readOnly, true, 'only an inert bookkeeping record exists')
    assert.equal(record.detail?.requestId, 'hd-conv')
    assert.equal(record.detail?.version, 1)
    assert.equal(record.detail?.task, undefined, 'a conversation card records no ticket number')
  } finally {
    await h.close()
  }
})

test('a previously written request with no options is delivered as a grey read-only card, with only an inert id record for later invalidation', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport({ messageId: 'om_readonly_old' })
    const notifications = createNotificationSender({
      store: h.store,
      operations: h.operations,
      transport: transport.transport,
      language: 'en',
      cards: { isReady: () => true },
    })
    const base = decisionEvent(h.workspace, 'hd-old', 1, 'Choose the old write scope')
    const old = {
      ...base,
      humanDecision: {
        id: 'hd-old',
        version: 1,
        source: 'needs-decision' as const,
        task: '03-decide',
        title: 'Choose the old write scope',
        decide: 'Allow src/outside-scope.ts?',
        whyNow: 'The ticket stopped on an older request with no structured options.',
        recommendation: 'Widen the write scope and rerun the ticket.',
        howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
      },
    }
    const result = await notifications.send(old, { chatId: CHAT, threadId: THREAD })
    assert.equal(result.outcome, 'sent')
    assert.equal(transport.sent.length, 1)
    const message = transport.sent[0]
    assert.ok(message.card !== undefined, 'the old record still produces a card rather than being dropped')
    const card = message.card as {
      header: { template?: string }
      body?: { elements?: Array<{ tag: string; content?: string }> }
    }
    assert.equal(card.header.template, 'grey')
    assert.deepEqual((card.body?.elements ?? []).map(element => element.tag), ['markdown'])
    assert.equal(card.body?.elements?.[0].content, 'The ticket stopped on an older request with no structured options.')
    const serialized = JSON.stringify(card)
    for (const forbidden of ['behaviors', 'callback', 'superagent-needs-human', 'superagent-human-decision-detail', 'button', 'Widen the write scope']) {
      assert.equal(serialized.includes(forbidden), false, `a read-only card never invents ${forbidden}`)
    }
    assert.equal(message.text, renderNotification(old, 'en'), 'the readable four-line text fallback is unchanged')

    const state = await h.store.read()
    const actions = Object.values(state.cardActions)
    assert.equal(actions.length, 1)
    const record = actions[0] as unknown as Record<string, unknown>
    assert.equal(record.readOnly, true)
    assert.equal(record.options, undefined)
    assert.equal(record.recommendedOptionId, undefined)
    assert.equal('consumed' in record, false)
    assert.equal(state.decisionCards.length, 1, 'the delivered read-only card still records its real message id for invalidation')
    assert.equal(state.decisionCards[0].messageId, 'om_readonly_old')
    assert.equal(state.decisionCards[0].actionId, record.actionId)
    assert.equal('options' in state.decisionCards[0].snapshot, false)
    assert.equal('recommendedOptionId' in state.decisionCards[0].snapshot, false)
    assert.equal('requirementName' in state.decisionCards[0].snapshot, false)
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
      options: [
        { id: 'widen', label: 'Extend the repair scope', role: 'act' },
        { id: 'keep', label: 'Keep the current scope', role: 'decline' },
        { id: 'later', label: 'Decide later', role: 'hold' },
      ],
      recommendedOptionId: 'widen',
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
      options: [
        { id: 'authorize', label: 'Authorize this run', role: 'act', consequence: 'Start the ready work.' },
        { id: 'decline', label: "Don't authorize", role: 'decline' },
        { id: 'hold', label: 'Leave it for now', role: 'hold' },
      ],
      recommendedOptionId: 'authorize',
    },
  }
}

test('an authorization request is sent as the unified real-options card and deduped by id and version', async () => {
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
    assert.equal(elements[0].content, 'The work is ready, but no run authorization covers it, so I cannot start yet.',
      'without a readable requirement name the body is the shorter whyNow, not four labelled lines')
    const columns = assertOptionFlowRow(elements, 'authorization card', 3)
    const buttons = columnButtons(columns)
    assert.deepEqual(buttons.map(button => button.text.content), [
      'Authorize this run (Recommended)', "Don't authorize", 'Leave it for now',
    ])
    assert.deepEqual(buttons.map(button => button.type), ['primary', 'default', 'default'])
    assert.deepEqual(buttons.map(button => button.value.choice), ['act', 'decline', 'hold'])
    for (const generic of ['Act on the suggestion', 'See details', 'I have another idea']) {
      assert.equal(JSON.stringify(card).includes(generic), false, `the authorization card renders no generic ${generic}`)
    }
    for (const technical of [FEATURE, '.scratch/', '/workspace/', 'superagent_', 'demo/']) {
      assert.equal(JSON.stringify(card).includes(technical), false, `${technical} stays off the card`)
    }

    const state = await h.store.read()
    const records = Object.values(state.cardActions)
    assert.equal(records.length, 1)
    assert.equal(records[0].itemKind, 'human-decision')
    assert.equal(records[0].itemKey, 'decision:hd-auth')
    assert.deepEqual((records[0] as unknown as { choiceLabels?: unknown }).choiceLabels, {
      act: 'Authorize this run', decline: "Don't authorize", hold: 'Leave it for now',
    })
    assert.equal((records[0] as unknown as { recommendedOptionId?: unknown }).recommendedOptionId, 'authorize')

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
test('a major repair request is one real-options card plus its four-line text fallback with its own click slot', async () => {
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
    const cardElements = card.body?.elements ?? card.elements as Array<{ tag: string; content?: string }>
    assert.equal((cardElements[0] as { content?: string }).content, 'Without it the rerun is refused again.',
      'no readable requirement name was supplied, so no first sentence is invented')
    const columns = assertOptionFlowRow(cardElements, 'the same responsive option row', 3)
    const buttons = columnButtons(columns)
    assert.deepEqual(buttons.map(button => button.text.content), [
      'Extend the repair scope (Recommended)', 'Keep the current scope', 'Decide later',
    ])
    assert.deepEqual(buttons.map(button => button.type), ['primary', 'default', 'default'])
    assert.deepEqual(buttons.map(button => button.value.choice), ['act', 'decline', 'hold'])
    for (const generic of ['Act on the suggestion', 'See details', 'I have another idea', 'Leave it for now']) {
      assert.equal(JSON.stringify(card).includes(generic), false, `the repair card renders no generic ${generic}`)
    }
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
    assert.deepEqual((records[0] as unknown as { choiceLabels?: unknown }).choiceLabels, {
      act: 'Extend the repair scope', decline: 'Keep the current scope', hold: 'Decide later',
    })
    assert.equal((records[0] as unknown as { recommendedOptionId?: unknown }).recommendedOptionId, 'widen')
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

/**
 * One written decision whose request carries the optional structured options
 * and recommendation (notification-experience/07) plus a readable requirement
 * name, as a later sender will receive it.
 */
function structuredDecisionEvent(
  workspace: string,
  id: string,
  version: number,
  title: string,
): NotifyEvent {
  const written = {
    id,
    version,
    source: 'needs-decision',
    task: '03-decide',
    title,
    decide: 'Allow src/outside-scope.ts?',
    whyNow: 'The ticket stopped because the write scope is too narrow.',
    recommendation: 'Widen the write scope and rerun the ticket.',
    howToReply: 'Reply in the conversation if you want another option.',
    options: [
      { id: 'widen', label: 'Widen this one scope', role: 'act', consequence: 'The rerun can touch that file.', sourceRef: 'scope-1' },
      { id: 'keep', label: 'Keep the scope', role: 'hold' },
    ],
    recommendedOptionId: 'widen',
  }
  return {
    kind: 'run.needs-human',
    workspace,
    feature: FEATURE,
    displayTitle: '登录改造',
    stateVersion: `needs-human:${id}@v${version}`,
    itemKey: `decision:${id}`,
    tickets: [],
    humanDecision: written as unknown as NotifyEvent['humanDecision'],
  }
}

test('a delivered written decision card with a message id persists the id and sent-version snapshot across a restart', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport({ messageId: 'om_decision_main_1' })
    const warnings: string[] = []
    const clock = Date.parse(NOW)
    const notifications = createNotificationSender({
      store: h.store,
      operations: h.operations,
      transport: transport.transport,
      language: 'en',
      cards: { isReady: () => true },
      now: () => clock,
      warn: (message) => { warnings.push(message) },
    })
    const event = structuredDecisionEvent(h.workspace, 'hd-aaa', 1, 'Should the write scope be widened?')
    const result = await notifications.send(event, { chatId: CHAT, threadId: THREAD })
    assert.equal(result.outcome, 'sent')
    assert.deepEqual(Object.keys(result).sort(), ['chatId', 'eventKind', 'outcome', 'stateVersion', 'threadId'],
      'the sender result shape is unchanged by decision-card persistence')
    assert.equal(transport.sent.length, 1)
    assert.ok(transport.sent[0].card !== undefined)
    assert.deepEqual(warnings, [], 'persisting the snapshot logs no warning')

    const state = await h.store.read()
    const cardActions = Object.values(state.cardActions)
    assert.equal(cardActions.length, 1)
    assert.equal(cardActions[0].itemKind, 'human-decision')
    assert.equal(cardActions[0].consumed, undefined)
    assert.equal(state.decisionCards.length, 1)
    const record = state.decisionCards[0]
    assert.deepEqual(record, {
      messageId: 'om_decision_main_1',
      actionId: cardActions[0].actionId,
      sentAt: new Date(clock).toISOString(),
      snapshot: {
        decisionId: 'hd-aaa',
        decisionVersion: 1,
        stateVersion: 'needs-human:hd-aaa@v1',
        workspace: h.workspace,
        feature: FEATURE,
        chatId: CHAT,
        threadId: THREAD,
        requirementName: '登录改造',
        title: 'Should the write scope be widened?',
        decide: 'Allow src/outside-scope.ts?',
        whyNow: 'The ticket stopped because the write scope is too narrow.',
        recommendation: 'Widen the write scope and rerun the ticket.',
        howToReply: 'Reply in the conversation if you want another option.',
        options: [
          { id: 'widen', label: 'Widen this one scope', role: 'act', consequence: 'The rerun can touch that file.', sourceRef: 'scope-1' },
          { id: 'keep', label: 'Keep the scope', role: 'hold' },
        ],
        recommendedOptionId: 'widen',
      },
    })
    assert.equal('answered' in record, false, 'answered is never duplicated on the decision record')
    assert.equal(isNotificationDecisionCardAnswered(state, record), false)
    assert.equal(
      Object.values(state.cardActions)[0].detail?.requestId,
      record.snapshot.decisionId,
      'the snapshot belongs to the same main card action',
    )

    // A fresh store over the same file is a simulated Host restart.
    const reloaded = await new NotificationStore(h.file).read()
    assert.deepEqual(reloaded.decisionCards, state.decisionCards)
    const query = { workspace: h.workspace, feature: FEATURE, decisionId: 'hd-aaa', chatId: CHAT, threadId: THREAD }
    assert.equal(findLatestNotificationDecisionCard(reloaded, query)?.messageId, 'om_decision_main_1')
    assert.equal(findNotificationDecisionCards(reloaded, query).length, 1)

    // Replaying the same version is still suppressed and appends nothing.
    assert.equal((await notifications.send(event, { chatId: CHAT, threadId: THREAD })).outcome, 'suppressed')
    assert.equal(transport.sent.length, 1)
    assert.equal((await h.store.read()).decisionCards.length, 1)
  } finally {
    await h.close()
  }
})

test('a delivered decision card without a message id leaves no record and never fabricates one', async () => {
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
    const first = structuredDecisionEvent(h.workspace, 'hd-aaa', 1, 'Should the write scope be widened?')
    assert.equal((await notifications.send(first, { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    // A blank id is as unusable as an absent one.
    transport.state.messageId = '   '
    const second = structuredDecisionEvent(h.workspace, 'hd-bbb', 1, 'Pick the release branch')
    assert.equal((await notifications.send(second, { chatId: CHAT, threadId: THREAD })).outcome, 'sent')

    const state = await h.store.read()
    assert.equal(transport.sent.length, 2)
    assert.deepEqual(state.decisionCards, [], 'no message id: no decision-card record and no invented identifier')
    assert.equal(Object.values(state.cardActions).length, 2, 'the delivered cards still keep their button mappings')
    assert.equal(state.lastSent[dedupeKey(key(h, { eventKind: 'run.needs-human', itemKey: 'decision:hd-aaa' }))], first.stateVersion)
  } finally {
    await h.close()
  }
})

test('a text fallback after a failed decision card records no decision-card state even when the text receipt has an id', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const sent: NotifyTransportMessage[] = []
    const transport: NotifyTransport = {
      name: 'card-then-text',
      async send(message) {
        sent.push(message)
        return message.card === undefined
          ? { delivered: true, messageId: 'om_text_fallback' }
          : { delivered: false, code: 'command-failed', detail: 'the interactive card was rejected' }
      },
    }
    const notifications = createNotificationSender({
      store: h.store,
      operations: h.operations,
      transport,
      language: 'en',
      cards: { isReady: () => true },
      warn: () => undefined,
    })
    const event = structuredDecisionEvent(h.workspace, 'hd-aaa', 1, 'Should the write scope be widened?')
    assert.equal((await notifications.send(event, { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    assert.equal(sent.length, 2)
    assert.ok(sent[0].card !== undefined)
    assert.equal(sent[1].card, undefined)
    const state = await h.store.read()
    assert.deepEqual(state.cardActions, {}, 'the failed card left no clickable mapping')
    assert.deepEqual(state.decisionCards, [], 'a text fallback has no decision card message id to update')
  } finally {
    await h.close()
  }
})

test('a new decision version keeps the previous card snapshot usable and answers still come from consumed', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport({ messageId: 'om_decision_v1' })
    const notifications = createNotificationSender({
      store: h.store,
      operations: h.operations,
      transport: transport.transport,
      language: 'en',
      cards: { isReady: () => true },
    })
    const query = { workspace: h.workspace, feature: FEATURE, decisionId: 'hd-aaa', chatId: CHAT, threadId: THREAD }
    const first = structuredDecisionEvent(h.workspace, 'hd-aaa', 1, 'Should the write scope be widened?')
    assert.equal((await notifications.send(first, { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    const firstRecord = (await h.store.read()).decisionCards[0]
    assert.equal(firstRecord.messageId, 'om_decision_v1')

    transport.state.messageId = 'om_decision_v2'
    const second = structuredDecisionEvent(h.workspace, 'hd-aaa', 2, 'Should the write scope be widened now?')
    assert.equal((await notifications.send(second, { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    assert.equal(transport.sent.length, 2)

    const state = await h.store.read()
    assert.deepEqual(state.decisionCards.map(record => record.messageId), ['om_decision_v1', 'om_decision_v2'])
    const latest = findLatestNotificationDecisionCard(state, query)
    assert.equal(latest?.messageId, 'om_decision_v2')
    assert.equal(latest?.snapshot.decisionVersion, 2)
    assert.equal(latest?.snapshot.stateVersion, 'needs-human:hd-aaa@v2')
    assert.equal(latest?.snapshot.title, 'Should the write scope be widened now?')
    const previous = findPreviousNotificationDecisionCard(state, query)
    assert.equal(previous?.messageId, 'om_decision_v1', 'the old message id is still available for invalidation')
    assert.deepEqual(previous?.snapshot, firstRecord.snapshot, 'the old snapshot still describes the old card')
    assert.notEqual(previous?.actionId, latest?.actionId, 'a new state version is a new click slot')

    // Answering the old card is recorded only on its existing card action.
    await h.store.run((draft) => {
      draft.cardActions[firstRecord.actionId].consumed = {
        eventId: 'evt-old-answer',
        choice: 'act',
        operatorId: 'ou_operator_1',
        at: NOW,
        injected: true,
        cardUpdated: true,
      }
    })
    const answered = await h.store.read()
    const oldCard = findNotificationDecisionCards(answered, query)[0]
    assert.equal(isNotificationDecisionCardAnswered(answered, oldCard), true)
    assert.equal(isNotificationDecisionCardAnswered(answered, findLatestNotificationDecisionCard(answered, query)!), false,
      'the new card is still unanswered')
    assert.equal('answered' in oldCard, false, 'the consumed fact lives on the card action, not the decision record')
    assert.equal(findPreviousNotificationDecisionCard(answered, query)?.messageId, 'om_decision_v1')
  } finally {
    await h.close()
  }
})

test('authorization and major repair written requests persist their own main-card snapshots with only their real options and recommendation', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport({ messageId: 'om_auth_card' })
    const notifications = createNotificationSender({
      store: h.store,
      operations: h.operations,
      transport: transport.transport,
      language: 'en',
      cards: { isReady: () => true },
    })
    assert.equal((await notifications.send(authorizationEvent(h.workspace, 1), { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    transport.state.messageId = 'om_repair_card'
    const repair = repairEvent(h.workspace, 'rr-aaa', 1, 'Allow the extra write scope')
    assert.equal((await notifications.send(repair, { chatId: CHAT, threadId: THREAD })).outcome, 'sent')

    const state = await h.store.read()
    assert.deepEqual(state.decisionCards.map(record => [record.messageId, record.snapshot.decisionId]), [
      ['om_auth_card', 'hd-auth'],
      ['om_repair_card', 'rr-aaa'],
    ])
    const auth = state.decisionCards[0]
    assert.equal(auth.snapshot.title, 'Run authorization needed')
    assert.equal(auth.snapshot.decisionVersion, 1)
    assert.equal(isNotificationDecisionCardAnswered(state, auth), false)
    assert.deepEqual(auth.snapshot.options, [
      { id: 'authorize', label: 'Authorize this run', role: 'act', consequence: 'Start the ready work.' },
      { id: 'decline', label: "Don't authorize", role: 'decline' },
      { id: 'hold', label: 'Leave it for now', role: 'hold' },
    ], 'the authorization snapshot records exactly the rendered real options')
    assert.equal(auth.snapshot.recommendedOptionId, 'authorize')
    assert.equal('requirementName' in auth.snapshot, false, 'no readable requirement name is invented')
    assert.equal(state.cardActions[auth.actionId].itemKey, 'decision:hd-auth')
    assert.deepEqual((state.cardActions[auth.actionId] as unknown as { options?: unknown }).options, auth.snapshot.options)
    assert.equal((state.cardActions[auth.actionId] as unknown as { recommendedOptionId?: string }).recommendedOptionId, 'authorize')

    const repairRecord = state.decisionCards[1]
    assert.equal(repairRecord.snapshot.title, 'Allow the extra write scope')
    assert.equal(repairRecord.snapshot.stateVersion, repair.stateVersion)
    assert.equal(repairRecord.snapshot.recommendation, 'Widen this one scope, then let the Domain Lead close it.')
    assert.equal(state.cardActions[repairRecord.actionId].itemKey, 'repair:rr-aaa')
    assert.deepEqual(repairRecord.snapshot.options, [
      { id: 'widen', label: 'Extend the repair scope', role: 'act' },
      { id: 'keep', label: 'Keep the current scope', role: 'decline' },
      { id: 'later', label: 'Decide later', role: 'hold' },
    ])
    assert.equal(repairRecord.snapshot.recommendedOptionId, 'widen')
    assert.deepEqual(findNotificationDecisionCards(state, { decisionId: 'rr-aaa', chatId: CHAT }).map(entry => entry.messageId), ['om_repair_card'])
  } finally {
    await h.close()
  }
})

/* -------------------------------------------------------------------------- */
/* notification-experience/15: new card on substantive change + old invalidated */
/* -------------------------------------------------------------------------- */

interface DecisionVersionOverrides {
  title?: string
  /** `null` removes the readable requirement name entirely. */
  requirementName?: string | null
  decide?: string
  whyNow?: string
  recommendation?: string
  howToReply?: string
  options?: unknown
  /** `null` removes the recommendation entirely. */
  recommendedOptionId?: string | null
}

/** One version of the same written decision `hd-aaa` with selected fields changed. */
function decisionVersionEvent(
  workspace: string,
  version: number,
  overrides: DecisionVersionOverrides = {},
): NotifyEvent {
  const base = structuredDecisionEvent(
    workspace,
    'hd-aaa',
    version,
    overrides.title ?? 'Should the write scope be widened?',
  )
  const written = { ...(base.humanDecision as unknown as Record<string, unknown>) }
  if (overrides.decide !== undefined) written.decide = overrides.decide
  if (overrides.whyNow !== undefined) written.whyNow = overrides.whyNow
  if (overrides.recommendation !== undefined) written.recommendation = overrides.recommendation
  if (overrides.howToReply !== undefined) written.howToReply = overrides.howToReply
  if ('options' in overrides) written.options = overrides.options
  if ('recommendedOptionId' in overrides) {
    if (overrides.recommendedOptionId === null) delete written.recommendedOptionId
    else written.recommendedOptionId = overrides.recommendedOptionId
  }
  const event: NotifyEvent = {
    ...base,
    humanDecision: written as unknown as NotifyEvent['humanDecision'],
  }
  if (overrides.requirementName === null) delete event.displayTitle
  else if (overrides.requirementName !== undefined) event.displayTitle = overrides.requirementName
  return event
}

interface RecordedCardUpdate {
  messageId: string
  card: FeishuCardJson
  chatId?: string
}

/** A recording fake of the by-message-id card updater dependency. */
function recordingCardUpdater(
  behaviour: (input: RecordedCardUpdate) => LarkCliCardUpdateResult | Promise<LarkCliCardUpdateResult> =
    () => ({ updated: true }),
): { updateCard: LarkCliCardMessageUpdater; calls: RecordedCardUpdate[]; result: { updated?: boolean; code?: string; detail?: string } } {
  const calls: RecordedCardUpdate[] = []
  return {
    calls,
    updateCard: async (input) => {
      calls.push({
        messageId: input.messageId,
        card: input.card,
        ...(input.chatId === undefined ? {} : { chatId: input.chatId }),
      })
      return await behaviour(input)
    },
    result: { updated: true },
  }
}

/** The real option buttons of one active written-decision card, in rendered order. */
function decisionCardButtons(card: FeishuCardJson): Array<{
  label: string
  type: string
  actionId: string
  choice: string
}> {
  const elements = (card.body as {
    elements?: Array<{ tag?: string; columns?: Array<{ elements?: Array<Record<string, unknown>> }> }>
  } | undefined)?.elements ?? []
  return elements
    .filter(element => element.tag === 'column_set')
    .flatMap(element => (element.columns ?? []).flatMap(column =>
      (column.elements ?? []).filter(button => button.tag === 'button').map((button) => {
        const behavior = (button.behaviors as Array<{ value?: Record<string, unknown> }> | undefined)?.[0]
        const value = behavior?.value ?? {}
        return {
          label: String((button.text as { content?: unknown } | undefined)?.content ?? ''),
          type: String(button.type ?? ''),
          actionId: String(value.actionId ?? ''),
          choice: String(value.choice ?? ''),
        }
      })))
}

function decisionSender(
  h: Harness,
  transport: NotifyTransport,
  options: {
    updater?: LarkCliCardMessageUpdater
    warnings?: string[]
  } = {},
): NotificationSender {
  return createNotificationSender({
    store: h.store,
    operations: h.operations,
    transport,
    language: 'en',
    cards: { isReady: () => true },
    warn: (message) => { options.warnings?.push(message) },
    ...(options.updater === undefined ? {} : { updateCard: options.updater }),
  })
}

test('a substantive change sends the new card and only then invalidates the previous unanswered card in place by its old message id', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport({ messageId: 'om_decision_v1' })
    const warnings: string[] = []
    const sentAtUpdate: number[] = []
    const updater = recordingCardUpdater(() => {
      sentAtUpdate.push(transport.sent.length)
      return { updated: true }
    })
    const notifications = decisionSender(h, transport.transport, { updater: updater.updateCard, warnings })

    const first = decisionVersionEvent(h.workspace, 1)
    assert.equal((await notifications.send(first, { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    assert.equal(transport.sent.length, 1)
    assert.equal(updater.calls.length, 0, 'the first card has no previous card to invalidate')
    assert.deepEqual(warnings, [])

    transport.state.messageId = 'om_decision_v2'
    const second = decisionVersionEvent(h.workspace, 2, { title: 'Should the write scope be widened now?' })
    const result = await notifications.send(second, { chatId: CHAT, threadId: THREAD })
    assert.equal(result.outcome, 'sent', 'the existing send result is unchanged')
    assert.deepEqual(Object.keys(result).sort(), ['chatId', 'eventKind', 'outcome', 'stateVersion', 'threadId'])
    assert.deepEqual(sentAtUpdate, [2], 'the old card is updated only after the new card was delivered')
    assert.equal(transport.sent.length, 2, 'no recall and no extra replacement message is sent')
    assert.deepEqual(warnings, [])

    // The new card itself keeps the normal 10 content and a new dedupe version.
    const newCard = transport.sent[1].card as FeishuCardJson
    assert.equal((newCard.header as { title: { content: string } }).title.content, 'Should the write scope be widened now?')
    assert.equal((newCard.header as { template: string }).template, 'blue')
    assert.notEqual(transport.sent[0].idempotencyKey, transport.sent[1].idempotencyKey, 'the new version is a distinct delivery')
    assert.equal(transport.sent[1].idempotencyKey, notificationIdempotencyKey(second, { chatId: CHAT, threadId: THREAD }))

    // The old card is patched by its persisted message id to the button-less terminal state.
    assert.equal(updater.calls.length, 1)
    assert.equal(updater.calls[0].messageId, 'om_decision_v1')
    assert.equal(updater.calls[0].chatId, CHAT)
    assert.deepEqual(
      updater.calls[0].card,
      renderSupersededHumanDecisionCard({ title: 'Should the write scope be widened?', requirementName: '登录改造', language: 'en' }),
    )
    const invalidated = JSON.stringify(updater.calls[0].card)
    assert.equal(/button|behaviors|callback|column_set|actionId/iu.test(invalidated), false,
      'the invalidated card has no button, callback or action record')

    const state = await h.store.read()
    assert.deepEqual(state.decisionCards.map(record => record.messageId), ['om_decision_v1', 'om_decision_v2'])
    assert.equal(state.decisionCards[0].snapshot.title, 'Should the write scope be widened?', 'the old snapshot stays intact')
    assert.equal(state.decisionCards[1].snapshot.title, 'Should the write scope be widened now?')
    const stored = key(h, { eventKind: 'run.needs-human', itemKey: 'decision:hd-aaa' })
    assert.equal(state.lastSent[dedupeKey(stored)], second.stateVersion, 'the new version is recorded for dedupe as before')

    // Replaying the new version is still suppressed and updates nothing again.
    assert.equal((await notifications.send(second, { chatId: CHAT, threadId: THREAD })).outcome, 'suppressed')
    assert.equal(transport.sent.length, 2)
    assert.equal(updater.calls.length, 1)
  } finally {
    await h.close()
  }
})

test('an old card already answered through consumed is never invalidated; only the new unanswered card is recorded', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport({ messageId: 'om_answered_v1' })
    const warnings: string[] = []
    const updater = recordingCardUpdater()
    const notifications = decisionSender(h, transport.transport, { updater: updater.updateCard, warnings })

    assert.equal((await notifications.send(decisionVersionEvent(h.workspace, 1), { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    const before = await h.store.read()
    const oldRecord = before.decisionCards[0]
    await h.store.run((state) => {
      state.cardActions[oldRecord.actionId].consumed = {
        eventId: 'evt-answered-old',
        choice: 'act',
        operatorId: 'ou_operator_1',
        at: NOW,
        injected: true,
        cardUpdated: true,
      }
    })

    transport.state.messageId = 'om_answered_v2'
    const changed = decisionVersionEvent(h.workspace, 2, {
      title: 'Should the write scope be widened now?',
      options: [
        { id: 'widen', label: 'Widen the whole module', role: 'act', consequence: 'The rerun can touch more files.' },
        { id: 'keep', label: 'Keep the scope', role: 'hold' },
      ],
      recommendedOptionId: 'keep',
    })
    const result = await notifications.send(changed, { chatId: CHAT, threadId: THREAD })
    assert.equal(result.outcome, 'sent')
    assert.equal(updater.calls.length, 0, 'an answered old card keeps its receipt and is never overwritten')
    assert.deepEqual(warnings, [])
    assert.equal(transport.sent.length, 2)

    const state = await h.store.read()
    assert.deepEqual(state.decisionCards.map(record => record.messageId), ['om_answered_v1', 'om_answered_v2'])
    assert.deepEqual(state.decisionCards[0], oldRecord, 'the answered old card record is untouched')
    assert.notEqual(state.decisionCards[0].actionId, state.decisionCards[1].actionId)
    assert.equal(isNotificationDecisionCardAnswered(state, state.decisionCards[0]), true)
    assert.equal(isNotificationDecisionCardAnswered(state, state.decisionCards[1]), false)
  } finally {
    await h.close()
  }
})

test('old history without recorded card state or a message id is skipped and never batch-rewritten', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    // The transport returns no message id, so the first card leaves no state
    // (the same shape as a card sent before ticket 14 existed).
    const transport = recordingTransport()
    const warnings: string[] = []
    const updater = recordingCardUpdater()
    const notifications = decisionSender(h, transport.transport, { updater: updater.updateCard, warnings })

    assert.equal((await notifications.send(decisionVersionEvent(h.workspace, 1), { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    assert.deepEqual((await h.store.read()).decisionCards, [])

    transport.state.messageId = 'om_history_v2'
    const changed = decisionVersionEvent(h.workspace, 2, {
      title: 'Should the write scope be widened now?',
      options: [
        { id: 'widen', label: 'Widen this one scope', role: 'act', consequence: 'The rerun can touch that file.' },
        { id: 'keep', label: 'Keep the scope', role: 'hold' },
      ],
      recommendedOptionId: 'keep',
    })
    assert.equal((await notifications.send(changed, { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    assert.equal(updater.calls.length, 0, 'no old message id was recorded, so nothing is guessed or updated')
    assert.deepEqual(warnings, [])
    assert.equal(transport.sent.length, 2, 'only the two requested cards were sent')
    assert.deepEqual((await h.store.read()).decisionCards.map(record => record.messageId), ['om_history_v2'])
  } finally {
    await h.close()
  }
})

test('a newer card for another decision or target never invalidates an unrelated recorded card', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport({ messageId: 'om_other_decision' })
    const warnings: string[] = []
    const updater = recordingCardUpdater()
    const notifications = decisionSender(h, transport.transport, { updater: updater.updateCard, warnings })

    const other = structuredDecisionEvent(h.workspace, 'hd-other', 1, 'Pick the release branch')
    assert.equal((await notifications.send(other, { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    transport.state.messageId = 'om_decision_aaa_v1'
    assert.equal((await notifications.send(decisionVersionEvent(h.workspace, 1), { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    transport.state.messageId = 'om_decision_aaa_v2'
    assert.equal(
      (await notifications.send(decisionVersionEvent(h.workspace, 2, { title: 'Should the write scope be widened now?' }), { chatId: CHAT, threadId: THREAD })).outcome,
      'sent',
    )
    assert.equal(updater.calls.length, 1)
    assert.equal(updater.calls[0].messageId, 'om_decision_aaa_v1', 'only the same decision and target previous card is invalidated')
    const state = await h.store.read()
    assert.equal(state.decisionCards.length, 3)
    assert.equal(findNotificationDecisionCards(state, { decisionId: 'hd-other' })[0].messageId, 'om_other_decision')
    assert.equal(isNotificationDecisionCardAnswered(state, findNotificationDecisionCards(state, { decisionId: 'hd-other' })[0]), false)
  } finally {
    await h.close()
  }
})

test('when the new card fails to deliver the old card is not invalidated first and a later retry still works', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport({ messageId: 'om_first_card' })
    const warnings: string[] = []
    const updater = recordingCardUpdater()
    const notifications = decisionSender(h, transport.transport, { updater: updater.updateCard, warnings })

    assert.equal((await notifications.send(decisionVersionEvent(h.workspace, 1), { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    assert.equal(updater.calls.length, 0)

    // The new card (and its text fallback) cannot be delivered.
    transport.state.delivered = false
    transport.state.code = 'command-failed'
    transport.state.detail = 'the interactive card was rejected'
    const second = decisionVersionEvent(h.workspace, 2, { title: 'Should the write scope be widened now?' })
    const failed = await notifications.send(second, { chatId: CHAT, threadId: THREAD })
    assert.equal(failed.outcome, 'failed')
    assert.equal(updater.calls.length, 0, 'a failed new card must not invalidate the old card first')
    assert.ok(warnings.length > 0)
    let state = await h.store.read()
    assert.deepEqual(state.decisionCards.map(record => record.messageId), ['om_first_card'])
    assert.equal(
      state.lastSent[dedupeKey(key(h, { eventKind: 'run.needs-human', itemKey: 'decision:hd-aaa' }))],
      decisionVersionEvent(h.workspace, 1).stateVersion,
      'the failed new version is not recorded as sent',
    )

    // Restoring the transport lets the same new version go out and then invalidate the old card once.
    transport.state.delivered = true
    transport.state.detail = undefined
    transport.state.messageId = 'om_second_card'
    const retried = await notifications.send(second, { chatId: CHAT, threadId: THREAD })
    assert.equal(retried.outcome, 'sent')
    assert.equal(updater.calls.length, 1)
    assert.equal(updater.calls[0].messageId, 'om_first_card')
    state = await h.store.read()
    assert.deepEqual(state.decisionCards.map(record => record.messageId), ['om_first_card', 'om_second_card'])
  } finally {
    await h.close()
  }
})

test('a refused invalidation update only warns and never rolls back, resends or replaces the delivered new card', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport({ messageId: 'om_keep_v1' })
    const warnings: string[] = []
    const updater = recordingCardUpdater(() => ({
      updated: false,
      code: 'command-failed',
      detail: 'the provider rejected the card patch',
    }))
    const notifications = decisionSender(h, transport.transport, { updater: updater.updateCard, warnings })

    assert.equal((await notifications.send(decisionVersionEvent(h.workspace, 1), { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    transport.state.messageId = 'om_keep_v2'
    const second = decisionVersionEvent(h.workspace, 2, {
      title: 'Should the write scope be widened now?',
      recommendedOptionId: 'keep',
    })
    const result = await notifications.send(second, { chatId: CHAT, threadId: THREAD })
    assert.equal(result.outcome, 'sent', 'the new card keeps its sent result')
    assert.equal(updater.calls.length, 1, 'the old card update is attempted exactly once, with no retry')
    assert.equal(updater.calls[0].messageId, 'om_keep_v1')
    assert.equal(transport.sent.length, 2, 'the new card is not re-sent and no replacement message is added')
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /om_keep_v1/u)
    assert.match(warnings[0], /command-failed/u)
    assert.match(warnings[0], /the provider rejected the card patch/u)
    const state = await h.store.read()
    assert.deepEqual(state.decisionCards.map(record => record.messageId), ['om_keep_v1', 'om_keep_v2'])
    assert.equal(
      state.lastSent[dedupeKey(key(h, { eventKind: 'run.needs-human', itemKey: 'decision:hd-aaa' }))],
      second.stateVersion,
      'the new version stays recorded as sent',
    )
    assert.equal((await notifications.send(second, { chatId: CHAT, threadId: THREAD })).outcome, 'suppressed')
    assert.equal(updater.calls.length, 1, 'the suppressed replay never retries the failed invalidation')
  } finally {
    await h.close()
  }
})

test('an invalidation update that throws only warns and leaves the sent new card and its state intact', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport({ messageId: 'om_throw_v1' })
    const warnings: string[] = []
    const updater = recordingCardUpdater(() => {
      throw new Error('the patch subprocess exploded')
    })
    const notifications = decisionSender(h, transport.transport, { updater: updater.updateCard, warnings })

    assert.equal((await notifications.send(decisionVersionEvent(h.workspace, 1), { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    transport.state.messageId = 'om_throw_v2'
    const second = decisionVersionEvent(h.workspace, 2, { title: 'Should the write scope be widened now?' })
    const result = await notifications.send(second, { chatId: CHAT, threadId: THREAD })
    assert.equal(result.outcome, 'sent')
    assert.equal(updater.calls.length, 1)
    assert.equal(transport.sent.length, 2, 'a throwing update does not trigger a resend or an alternative message')
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /om_throw_v1/u)
    assert.match(warnings[0], /the patch subprocess exploded/u)
    const state = await h.store.read()
    assert.deepEqual(state.decisionCards.map(record => record.messageId), ['om_throw_v1', 'om_throw_v2'])
    assert.equal(state.decisionCards[1].snapshot.title, 'Should the write scope be widened now?')
    assert.equal(
      state.lastSent[dedupeKey(key(h, { eventKind: 'run.needs-human', itemKey: 'decision:hd-aaa' }))],
      second.stateVersion,
    )
  } finally {
    await h.close()
  }
})

test('without the optional by-id updater the old send path still sends new versions with no update and no warning', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport({ messageId: 'om_optional_v1' })
    const warnings: string[] = []
    const notifications = decisionSender(h, transport.transport, { warnings })
    assert.equal((await notifications.send(decisionVersionEvent(h.workspace, 1), { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    transport.state.messageId = 'om_optional_v2'
    assert.equal(
      (await notifications.send(decisionVersionEvent(h.workspace, 2, { title: 'Should the write scope be widened now?' }), { chatId: CHAT, threadId: THREAD })).outcome,
      'sent',
    )
    assert.equal(transport.sent.length, 2)
    assert.deepEqual(warnings, [], 'an absent update capability is not a failure')
    assert.deepEqual((await h.store.read()).decisionCards.map(record => record.messageId), ['om_optional_v1', 'om_optional_v2'])
  } finally {
    await h.close()
  }
})

/* -------------------------------------------------------------------------- */
/* notification-experience/16: clarification-only refresh of the original card */
/* -------------------------------------------------------------------------- */

const CLARIFIED_WHY_NOW = 'The ticket stopped because the write scope needs one additional file.'

test('a clarification-only change refreshes the original unanswered card in place without sending a new message', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport({ messageId: 'om_prose_v1' })
    const warnings: string[] = []
    const updater = recordingCardUpdater()
    const notifications = decisionSender(h, transport.transport, { updater: updater.updateCard, warnings })

    const first = decisionVersionEvent(h.workspace, 1)
    assert.equal((await notifications.send(first, { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    assert.equal(transport.sent.length, 1)
    assert.equal(updater.calls.length, 0, 'the first card has no previous card to refresh')
    const originalButtons = decisionCardButtons(transport.sent[0].card as FeishuCardJson)
    assert.deepEqual(originalButtons.map(button => [button.label, button.type, button.choice]), [
      ['Widen this one scope (Recommended)', 'primary', 'act'],
      ['Keep the scope', 'default', 'hold'],
    ])
    const before = await h.store.read()
    const originalRecord = before.decisionCards[0]
    assert.equal(before.decisionCards.length, 1)
    assert.ok(originalButtons.every(button => button.actionId === originalRecord.actionId))

    // Only whyNow changes: same title, readable name, options, consequences and recommendation.
    const clarified = decisionVersionEvent(h.workspace, 2, { whyNow: CLARIFIED_WHY_NOW })
    const result = await notifications.send(clarified, { chatId: CHAT, threadId: THREAD })
    assert.equal(result.outcome, 'sent')
    assert.deepEqual(Object.keys(result).sort(), ['chatId', 'eventKind', 'outcome', 'stateVersion', 'threadId'])
    assert.equal(transport.sent.length, 1, 'no new message goes through the transport and no new card is produced')
    assert.equal(updater.calls.length, 1, 'the original card is updated in place exactly once')
    assert.deepEqual(warnings, [])

    const update = updater.calls[0]
    assert.equal(update.messageId, 'om_prose_v1', 'the original persisted message id is patched')
    assert.equal(update.chatId, CHAT)
    const refreshed = update.card
    assert.equal(cardHeaderTitle(refreshed), 'Should the write scope be widened?', 'the question title stays the same')
    assert.equal((refreshed.header as { template?: string }).template, 'blue', 'the refreshed card stays the active blue card')
    assert.ok(cardMarkdown(refreshed).includes(CLARIFIED_WHY_NOW), 'the body shows the clarified whyNow')
    assert.equal(cardMarkdown(refreshed).includes('the write scope is too narrow'), false)
    assert.deepEqual(decisionCardButtons(refreshed), originalButtons,
      'same option buttons, labels, styles, roles, callback choices and original actionId')

    const state = await h.store.read()
    assert.equal(state.decisionCards.length, 1, 'refreshing appends no new decision-card record')
    const refreshedRecord = state.decisionCards[0]
    assert.equal(refreshedRecord.messageId, 'om_prose_v1')
    assert.equal(refreshedRecord.actionId, originalRecord.actionId)
    assert.equal(refreshedRecord.snapshot.stateVersion, clarified.stateVersion)
    assert.equal(refreshedRecord.snapshot.decisionVersion, 2)
    assert.equal(refreshedRecord.snapshot.whyNow, CLARIFIED_WHY_NOW, 'the sent snapshot moves to the content the card shows')
    assert.equal(refreshedRecord.snapshot.title, originalRecord.snapshot.title)
    assert.deepEqual(refreshedRecord.snapshot.options, originalRecord.snapshot.options)
    assert.equal(refreshedRecord.snapshot.recommendedOptionId, originalRecord.snapshot.recommendedOptionId)
    assert.equal(Object.keys(state.cardActions).length, 1, 'no second actionId is recorded')
    const refreshedAction = state.cardActions[originalRecord.actionId]
    assert.equal(refreshedAction.detail?.version, 2, 'the same action now answers the refreshed request version')
    assert.equal(refreshedAction.detail?.whyNow, CLARIFIED_WHY_NOW)
    assert.equal(refreshedAction.consumed, undefined)
    assert.equal(refreshedAction.stateVersion, clarified.stateVersion)
    const refreshedOptions = (refreshedAction as unknown as { options?: Array<{ label: string }> }).options
    assert.deepEqual(refreshedOptions?.map(option => option.label), originalRecord.snapshot.options?.map(option => option.label))
    const stored = key(h, { eventKind: 'run.needs-human', itemKey: 'decision:hd-aaa' })
    assert.equal(state.lastSent[dedupeKey(stored)], clarified.stateVersion, 'the clarified version is recorded for dedupe')

    // Replaying the clarified version is suppressed and patches the card nothing again.
    assert.equal((await notifications.send(clarified, { chatId: CHAT, threadId: THREAD })).outcome, 'suppressed')
    assert.equal(transport.sent.length, 1)
    assert.equal(updater.calls.length, 1)
  } finally {
    await h.close()
  }
})

test('each supporting prose field alone refreshes the original card in place and updates what answers use', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport({ messageId: 'om_support_v1' })
    const warnings: string[] = []
    const updater = recordingCardUpdater()
    const notifications = decisionSender(h, transport.transport, { updater: updater.updateCard, warnings })
    const first = decisionVersionEvent(h.workspace, 1)
    assert.equal((await notifications.send(first, { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    const actionId = (await h.store.read()).decisionCards[0].actionId
    const newDecide = 'Allow src/outside-scope.ts to be edited for this rerun?'
    const newRecommendation = 'Widen the write scope for this file and rerun the ticket.'
    const newHowToReply = 'Reply in the conversation if you want to discuss another option.'
    const versions = [
      { event: decisionVersionEvent(h.workspace, 2, { decide: newDecide }), field: 'decide', value: newDecide },
      { event: decisionVersionEvent(h.workspace, 3, { decide: newDecide, recommendation: newRecommendation }), field: 'recommendation', value: newRecommendation },
      { event: decisionVersionEvent(h.workspace, 4, { decide: newDecide, recommendation: newRecommendation, howToReply: newHowToReply }), field: 'howToReply', value: newHowToReply },
    ] as const
    let cards = updater.calls.length
    for (const version of versions) {
      assert.equal((await notifications.send(version.event, { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
      cards += 1
      assert.equal(transport.sent.length, 1, `${version.field}: no new message is sent`)
      assert.equal(updater.calls.length, cards, `${version.field}: the original card is refreshed once more`)
      assert.ok(updater.calls.every(call => call.messageId === 'om_support_v1'))
      const state = await h.store.read()
      assert.equal(state.decisionCards.length, 1)
      assert.equal(state.decisionCards[0].messageId, 'om_support_v1')
      assert.equal(state.decisionCards[0].actionId, actionId)
      assert.equal(state.decisionCards[0].snapshot[version.field], version.value)
      assert.equal(state.decisionCards[0].snapshot.decisionVersion, version.event.humanDecision?.version)
      const action = state.cardActions[actionId]
      assert.equal(action.detail?.version, version.event.humanDecision?.version)
      assert.equal(state.lastSent[dedupeKey(key(h, { eventKind: 'run.needs-human', itemKey: 'decision:hd-aaa' }))], version.event.stateVersion)
    }
    const finalState = await h.store.read()
    const finalAction = finalState.cardActions[actionId]
    assert.equal(finalAction.detail?.recommendation, newRecommendation)
    assert.equal(finalAction.detail?.howToReply, newHowToReply)
    assert.ok(finalAction.choiceSemantics.act.includes(newRecommendation),
      'the refreshed action carries the updated recommendation wording')
    assert.equal(finalState.decisionCards[0].snapshot.decide, newDecide)
    assert.deepEqual(warnings, [])
  } finally {
    await h.close()
  }
})

test('after a refresh later versions compare against the card actual content, and a substantive change still sends a new card', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport({ messageId: 'om_snapshot_v1' })
    const warnings: string[] = []
    const updater = recordingCardUpdater()
    const notifications = decisionSender(h, transport.transport, { updater: updater.updateCard, warnings })
    const first = decisionVersionEvent(h.workspace, 1)
    assert.equal((await notifications.send(first, { chatId: CHAT, threadId: THREAD })).outcome, 'sent')

    const second = decisionVersionEvent(h.workspace, 2, { whyNow: CLARIFIED_WHY_NOW })
    assert.equal((await notifications.send(second, { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    assert.equal(transport.sent.length, 1)
    assert.equal(updater.calls.length, 1)

    // whyNow returns to the original v1 wording. Against the refreshed snapshot
    // (v2) that is still only a clarification, so the original card is refreshed
    // again; comparing against the stale v1 snapshot would wrongly see no change.
    const third = decisionVersionEvent(h.workspace, 3, { whyNow: 'The ticket stopped because the write scope is too narrow.' })
    assert.equal((await notifications.send(third, { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    assert.equal(transport.sent.length, 1, 'the later clarification still produces no new message')
    assert.equal(updater.calls.length, 2)
    assert.ok(updater.calls.every(call => call.messageId === 'om_snapshot_v1'))
    assert.ok(cardMarkdown(updater.calls[1].card).includes('the write scope is too narrow'))
    let state = await h.store.read()
    assert.equal(state.decisionCards.length, 1)
    assert.equal(state.decisionCards[0].snapshot.whyNow, 'The ticket stopped because the write scope is too narrow.')
    assert.equal(state.decisionCards[0].snapshot.stateVersion, third.stateVersion)

    // A title change is substantive against the refreshed snapshot: new card,
    // then the original (now previous) card is invalidated by its own message id.
    transport.state.messageId = 'om_snapshot_v4'
    const fourth = decisionVersionEvent(h.workspace, 4, { title: 'Should the write scope be widened now?' })
    assert.equal((await notifications.send(fourth, { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    assert.equal(transport.sent.length, 2, 'a substantive change is delivered as a new message')
    assert.equal(cardHeaderTitle(transport.sent[1].card as FeishuCardJson), 'Should the write scope be widened now?')
    assert.equal(updater.calls.length, 3)
    assert.equal(updater.calls[2].messageId, 'om_snapshot_v1')
    assert.deepEqual(updater.calls[2].card, renderSupersededHumanDecisionCard({
      title: 'Should the write scope be widened?',
      requirementName: '登录改造',
      language: 'en',
    }))
    state = await h.store.read()
    assert.deepEqual(state.decisionCards.map(record => record.messageId), ['om_snapshot_v1', 'om_snapshot_v4'])
    assert.equal(state.decisionCards[0].snapshot.whyNow, 'The ticket stopped because the write scope is too narrow.',
      'the refreshed snapshot stays with the original card')
    assert.equal(state.decisionCards[1].snapshot.title, 'Should the write scope be widened now?')
    assert.deepEqual(warnings, [])
  } finally {
    await h.close()
  }
})

test('an answered old card keeps its receipt when a clarification-only version arrives', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport({ messageId: 'om_answered_prose_v1' })
    const warnings: string[] = []
    const updater = recordingCardUpdater()
    const notifications = decisionSender(h, transport.transport, { updater: updater.updateCard, warnings })
    assert.equal((await notifications.send(decisionVersionEvent(h.workspace, 1), { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    const before = await h.store.read()
    const oldRecord = before.decisionCards[0]
    await h.store.run((state) => {
      state.cardActions[oldRecord.actionId].consumed = {
        eventId: 'evt-answered-old',
        choice: 'act',
        operatorId: 'ou_operator_1',
        at: NOW,
        injected: true,
        cardUpdated: true,
      }
    })
    const answered = await h.store.read()

    transport.state.messageId = 'om_answered_prose_v2'
    const clarified = decisionVersionEvent(h.workspace, 2, { whyNow: CLARIFIED_WHY_NOW })
    assert.equal((await notifications.send(clarified, { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    assert.equal(updater.calls.length, 0, 'the answered old card keeps its receipt and is never refreshed')
    assert.deepEqual(warnings, [])
    assert.equal(transport.sent.length, 2, 'the new version keeps the existing new-card behaviour')
    const state = await h.store.read()
    assert.deepEqual(state.decisionCards.map(record => record.messageId), ['om_answered_prose_v1', 'om_answered_prose_v2'])
    assert.deepEqual(state.decisionCards[0], oldRecord)
    assert.deepEqual(state.cardActions[oldRecord.actionId], answered.cardActions[oldRecord.actionId])
    assert.equal(isNotificationDecisionCardAnswered(state, state.decisionCards[0]), true)
    assert.equal(isNotificationDecisionCardAnswered(state, state.decisionCards[1]), false)
    assert.equal(state.decisionCards[1].snapshot.whyNow, CLARIFIED_WHY_NOW)
  } finally {
    await h.close()
  }
})

test('a clarification with no recorded card state or no update capability keeps the existing new-version behaviour', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    // No state: the first card returned no message id, so nothing was recorded.
    const transport = recordingTransport()
    const warnings: string[] = []
    const updater = recordingCardUpdater()
    const notifications = decisionSender(h, transport.transport, { updater: updater.updateCard, warnings })
    assert.equal((await notifications.send(decisionVersionEvent(h.workspace, 1), { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    assert.deepEqual((await h.store.read()).decisionCards, [])
    transport.state.messageId = 'om_stateless_prose_v2'
    assert.equal(
      (await notifications.send(decisionVersionEvent(h.workspace, 2, { whyNow: CLARIFIED_WHY_NOW }), { chatId: CHAT, threadId: THREAD })).outcome,
      'sent',
    )
    assert.equal(updater.calls.length, 0, 'without recorded state no message id is guessed or updated')
    assert.equal(transport.sent.length, 2)
    assert.deepEqual(warnings, [])
    assert.deepEqual((await h.store.read()).decisionCards.map(record => record.messageId), ['om_stateless_prose_v2'])

    // No update capability: the old send path keeps working unchanged.
    const noCapability = recordingTransport({ messageId: 'om_no_capability_v1' })
    const noCapabilityWarnings: string[] = []
    const legacy = decisionSender(h, noCapability.transport, { warnings: noCapabilityWarnings })
    assert.equal((await legacy.send(decisionVersionEvent(h.workspace, 10), { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    noCapability.state.messageId = 'om_no_capability_v2'
    assert.equal(
      (await legacy.send(decisionVersionEvent(h.workspace, 11, { whyNow: CLARIFIED_WHY_NOW }), { chatId: CHAT, threadId: THREAD })).outcome,
      'sent',
    )
    assert.equal(noCapability.sent.length, 2, 'without the optional updater the version is still sent as a new card')
    assert.deepEqual(noCapabilityWarnings, [])
    const state = await h.store.read()
    assert.deepEqual(state.decisionCards.map(record => record.messageId), [
      'om_stateless_prose_v2',
      'om_no_capability_v1',
      'om_no_capability_v2',
    ])
    assert.equal(state.decisionCards[1].snapshot.whyNow, 'The ticket stopped because the write scope is too narrow.')
    assert.equal(state.decisionCards[2].snapshot.whyNow, CLARIFIED_WHY_NOW)
  } finally {
    await h.close()
  }
})

test('a refused clarification refresh only warns: no new card, no recall, no state change, and a later retry refreshes the same card', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport({ messageId: 'om_refused_prose_v1' })
    const warnings: string[] = []
    let refuse = true
    const updater = recordingCardUpdater(() => (refuse
      ? { updated: false, code: 'command-failed', detail: 'the provider rejected the card patch' }
      : { updated: true }))
    const notifications = decisionSender(h, transport.transport, { updater: updater.updateCard, warnings })
    const first = decisionVersionEvent(h.workspace, 1)
    assert.equal((await notifications.send(first, { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    const before = await h.store.read()
    const originalRecord = before.decisionCards[0]
    const originalAction = before.cardActions[originalRecord.actionId]
    transport.state.messageId = 'om_refused_should_not_be_sent'
    const clarified = decisionVersionEvent(h.workspace, 2, { whyNow: CLARIFIED_WHY_NOW })

    const failed = await notifications.send(clarified, { chatId: CHAT, threadId: THREAD })
    assert.equal(failed.outcome, 'failed', 'the version is not reported as delivered when the original card could not be updated')
    assert.equal(failed.code, 'command-failed')
    assert.equal(transport.sent.length, 1, 'a failed refresh never falls back to sending a new card or text')
    assert.equal(updater.calls.length, 1, 'the update is attempted exactly once')
    assert.equal(updater.calls[0].messageId, 'om_refused_prose_v1')
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /om_refused_prose_v1/u)
    assert.match(warnings[0], /command-failed/u)
    assert.match(warnings[0], /the provider rejected the card patch/u)
    assert.match(warnings[0], /No new card was sent and the old message was not recalled/u)
    let state = await h.store.read()
    assert.deepEqual(state.decisionCards, before.decisionCards, 'the snapshot stays at what the original card still shows')
    assert.deepEqual(state.cardActions[originalRecord.actionId], originalAction, 'the old answer path stays unchanged')
    assert.equal(
      state.lastSent[dedupeKey(key(h, { eventKind: 'run.needs-human', itemKey: 'decision:hd-aaa' }))],
      first.stateVersion,
      'the failed clarified version stays unsent so it can be retried',
    )

    // A later observation/retry of the same version refreshes the same original
    // card once the provider accepts the patch again.
    refuse = false
    const retried = await notifications.send(clarified, { chatId: CHAT, threadId: THREAD })
    assert.equal(retried.outcome, 'sent')
    assert.equal(transport.sent.length, 1, 'even the successful retry sends no new message')
    assert.equal(updater.calls.length, 2)
    assert.ok(updater.calls.every(call => call.messageId === 'om_refused_prose_v1'))
    assert.equal(warnings.length, 1, 'the successful retry adds no warning')
    state = await h.store.read()
    assert.equal(state.decisionCards.length, 1)
    assert.equal(state.decisionCards[0].snapshot.whyNow, CLARIFIED_WHY_NOW)
    assert.equal(state.cardActions[originalRecord.actionId].detail?.version, 2)
    assert.equal(
      state.lastSent[dedupeKey(key(h, { eventKind: 'run.needs-human', itemKey: 'decision:hd-aaa' }))],
      clarified.stateVersion,
    )
    assert.equal((await notifications.send(clarified, { chatId: CHAT, threadId: THREAD })).outcome, 'suppressed')
    assert.equal(updater.calls.length, 2)
  } finally {
    await h.close()
  }
})

test('a throwing clarification update only warns and leaves the original card state and send result without a new message', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport({ messageId: 'om_throwing_prose_v1' })
    const warnings: string[] = []
    const updater = recordingCardUpdater(() => {
      throw new Error('the clarification patch subprocess exploded')
    })
    const notifications = decisionSender(h, transport.transport, { updater: updater.updateCard, warnings })
    const first = decisionVersionEvent(h.workspace, 1)
    assert.equal((await notifications.send(first, { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    const before = await h.store.read()
    const clarified = decisionVersionEvent(h.workspace, 2, { whyNow: CLARIFIED_WHY_NOW })
    const failed = await notifications.send(clarified, { chatId: CHAT, threadId: THREAD })
    assert.equal(failed.outcome, 'failed')
    assert.equal(updater.calls.length, 1)
    assert.equal(updater.calls[0].messageId, 'om_throwing_prose_v1')
    assert.equal(transport.sent.length, 1, 'a throwing update sends no replacement message and no text fallback')
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /om_throwing_prose_v1/u)
    assert.match(warnings[0], /the clarification patch subprocess exploded/u)
    assert.match(warnings[0], /No new card was sent and the old message was not recalled/u)
    const state = await h.store.read()
    assert.deepEqual(state.decisionCards, before.decisionCards)
    assert.deepEqual(state.cardActions, before.cardActions)
    assert.equal(
      state.lastSent[dedupeKey(key(h, { eventKind: 'run.needs-human', itemKey: 'decision:hd-aaa' }))],
      first.stateVersion,
    )
  } finally {
    await h.close()
  }
})

test('the refreshed original card still authorizes the handoff once and duplicate clicks stay idempotent', async () => {
  const h = await harness()
  try {
    await h.subscribe()
    const transport = recordingTransport({ messageId: 'om_auth_refresh_v1' })
    const warnings: string[] = []
    const updater = recordingCardUpdater()
    const notifications = decisionSender(h, transport.transport, { updater: updater.updateCard, warnings })
    assert.equal((await notifications.send(authorizationEvent(h.workspace, 1), { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    const before = await h.store.read()
    const actionId = before.decisionCards[0].actionId

    const clarified: NotifyEvent = {
      ...authorizationEvent(h.workspace, 2),
      humanDecision: {
        ...(authorizationEvent(h.workspace, 2).humanDecision as NonNullable<NotifyEvent['humanDecision']>),
        whyNow: 'The work is ready and the clarification only explains why authorization is needed now.',
      },
    }
    assert.equal((await notifications.send(clarified, { chatId: CHAT, threadId: THREAD })).outcome, 'sent')
    assert.equal(transport.sent.length, 1, 'the clarification is refreshed in place, not sent as a new authorization card')
    assert.equal(updater.calls.length, 1)
    assert.equal(updater.calls[0].messageId, 'om_auth_refresh_v1')
    assert.deepEqual(decisionCardButtons(updater.calls[0].card).map(button => button.actionId), [actionId, actionId, actionId],
      'every refreshed button still carries the original actionId')

    const prompts: unknown[] = []
    const handoffs: Array<{ decisionId: string; version: number; eventId: string; controllerSessionId: string }> = []
    const receiptUpdates: FeishuCardJson[] = []
    const callbackWarnings: string[] = []
    const handler = createNeedsHumanCardCallbackHandler({
      store: h.store,
      chatAllowlist: [CHAT],
      sessionController: {
        async prompt(request) {
          prompts.push(request)
        },
      },
      controllerSessionId: async () => 'controller-session',
      updateCard: async (input) => {
        receiptUpdates.push(input.card)
        return { updated: true }
      },
      readDecision: async (requestId) => (requestId === 'hd-auth'
        ? {
            id: 'hd-auth',
            version: 2,
            workspace: h.workspace,
            feature: FEATURE,
            source: { kind: 'authorization', task: 'authorization', title: 'Run authorization needed' },
          } as unknown as HumanDecisionRequest
        : undefined),
      handoffAuthorizationCardClick: async (input) => {
        handoffs.push({
          decisionId: input.decisionId,
          version: input.version,
          eventId: input.eventId,
          controllerSessionId: input.controllerSessionId,
        })
        return {
          status: 'handed-to-controller',
          delivered: true,
          workspace: input.workspace,
          workspaceTitle: 'Demo Workspace',
          feature: input.feature,
          controllerSessionId: input.controllerSessionId,
          message: 'Delivered the human authorization-card handoff.',
        }
      },
      now: () => Date.parse(NOW),
      warn: (message) => { callbackWarnings.push(message) },
    })
    const click = (eventId: string): Record<string, unknown> => ({
      type: 'card.action.trigger',
      event_id: eventId,
      operator_id: 'ou_operator_1',
      chat_id: CHAT,
      message_id: 'om_auth_refresh_v1',
      token: 'callback-token-refreshed',
      action_tag: 'button',
      action_value: JSON.stringify({
        kind: NEEDS_HUMAN_CARD_ACTION_KIND,
        actionId,
        choice: 'act',
      }),
    })

    const accepted = await handler.handleEvent(click('evt-refreshed-1'))
    assert.deepEqual(accepted, {
      outcome: 'injected',
      actionId,
      eventId: 'evt-refreshed-1',
      choice: 'act',
      cardUpdated: true,
    })
    assert.equal(handoffs.length, 1)
    assert.deepEqual(handoffs[0], {
      decisionId: 'hd-auth',
      version: 2,
      eventId: 'evt-refreshed-1',
      controllerSessionId: 'controller-session',
    }, 'the refreshed original card authorizes the current request version through the existing handoff path')
    assert.equal(prompts.length, 0, 'an authorization act is relayed, never injected as an ordinary reply')
    assert.equal(receiptUpdates.length, 1, 'the answered original card becomes a receipt once')
    assert.equal(JSON.stringify(receiptUpdates[0]).includes('"button"'), false)
    assert.deepEqual(callbackWarnings, [])

    assert.deepEqual(await handler.handleEvent(click('evt-refreshed-1')), {
      outcome: 'ignored',
      reason: 'action-already-consumed',
      actionId,
      eventId: 'evt-refreshed-1',
    })
    assert.deepEqual(await handler.handleEvent(click('evt-refreshed-2')), {
      outcome: 'ignored',
      reason: 'action-already-consumed',
      actionId,
      eventId: 'evt-refreshed-2',
    })
    assert.equal(handoffs.length, 1, 'repeated clicks never relay the handoff twice')
    assert.equal(prompts.length, 0)
    assert.equal(receiptUpdates.length, 1, 'repeated clicks never update the card again')
    const state = await h.store.read()
    assert.equal(state.cardActions[actionId].consumed?.injected, true)
    assert.equal(state.cardActions[actionId].consumed?.cardUpdated, true)
    assert.equal(isNotificationDecisionCardAnswered(state, state.decisionCards[0]), true)
  } finally {
    await h.close()
  }
})

test('classifyDecisionCardChange treats only title, readable name, option label/role/consequence and recommendation as substantive', () => {
  const options: NotificationDecisionCardOption[] = [
    { id: 'widen', label: 'Widen this one scope', role: 'act', consequence: 'The rerun can touch that file.', sourceRef: 'scope-1' },
    { id: 'keep', label: 'Keep the scope', role: 'hold' },
  ]
  const base: NotificationDecisionCardSnapshot = {
    decisionId: 'hd-aaa',
    decisionVersion: 1,
    stateVersion: 'needs-human:hd-aaa@v1',
    workspace: '/workspace/demo',
    feature: FEATURE,
    chatId: CHAT,
    threadId: THREAD,
    requirementName: '登录改造',
    title: 'Should the write scope be widened?',
    decide: 'Allow src/outside-scope.ts?',
    whyNow: 'The ticket stopped because the write scope is too narrow.',
    recommendation: 'Widen the write scope and rerun the ticket.',
    howToReply: 'Reply in the conversation if you want another option.',
    options,
    recommendedOptionId: 'widen',
  }
  const withOptions = (next: NotificationDecisionCardOption[]): NotificationDecisionCardSnapshot => ({ ...base, options: next })
  const changed = (name: string, next: NotificationDecisionCardSnapshot, expected: DecisionCardChangeKind): void => {
    assert.equal(classifyDecisionCardChange(base, next), expected, name)
    assert.equal(classifyDecisionCardChange(next, base), expected, `${name} is symmetric for substantive fields`)
  }

  // Nothing or only bookkeeping / non-rendered extras changed.
  changed('identical snapshot is none', { ...base }, 'none')
  changed('state version and decision version alone are not substantive', {
    ...base,
    decisionVersion: 2,
    stateVersion: 'needs-human:hd-aaa@v2',
  }, 'none')
  changed('extra non-rendered option key only is not substantive', withOptions([
    { ...options[0], sourceRef: 'scope-2', internalNote: 'changed' },
    options[1],
  ]), 'none')

  // Supporting prose only -> clarification, never substantive.
  changed('decide only is a clarification', { ...base, decide: 'Allow src/another.ts as well?' }, 'clarification')
  changed('whyNow only is a clarification', { ...base, whyNow: 'The ticket stopped because one more file is needed.' }, 'clarification')
  changed('recommendation prose only is a clarification', { ...base, recommendation: 'Widen the scope and rerun.' }, 'clarification')
  changed('howToReply only is a clarification', { ...base, howToReply: 'Reply here with another idea.' }, 'clarification')
  changed('all supporting prose changed is still a clarification', {
    ...base,
    decide: 'Another decide line',
    whyNow: 'Another whyNow line',
    recommendation: 'Another recommendation line',
    howToReply: 'Another howToReply line',
  }, 'clarification')

  // Substantive fields.
  changed('title change is substantive', { ...base, title: 'Should the write scope be widened now?' }, 'substantive')
  changed('requirement name change is substantive', { ...base, requirementName: '登录改造二期' }, 'substantive')
  changed('requirement name removed is substantive', { ...base, requirementName: undefined }, 'substantive')
  changed('option label change is substantive', withOptions([
    { ...options[0], label: 'Widen the whole module' },
    options[1],
  ]), 'substantive')
  changed('option role change is substantive', withOptions([
    options[0],
    { ...options[1], role: 'decline' },
  ]), 'substantive')
  changed('option consequence change is substantive', withOptions([
    { ...options[0], consequence: 'The rerun can touch several files.' },
    options[1],
  ]), 'substantive')
  changed('option consequence removed is substantive', withOptions([
    { id: 'widen', label: 'Widen this one scope', role: 'act' },
    options[1],
  ]), 'substantive')
  changed('option consequence added is substantive', withOptions([
    options[0],
    { ...options[1], consequence: 'The scope stays as it is.' },
  ]), 'substantive')
  changed('option id change is substantive', withOptions([
    { ...options[0], id: 'widen-scope' },
    options[1],
  ]), 'substantive')
  changed('option order change is substantive', withOptions([options[1], options[0]]), 'substantive')
  changed('options removed is substantive', { ...base, options: undefined, recommendedOptionId: undefined }, 'substantive')
  changed('recommended option change is substantive', { ...base, recommendedOptionId: 'keep' }, 'substantive')
  changed('recommended option removed is substantive', { ...base, recommendedOptionId: undefined }, 'substantive')

  const noRequirement: NotificationDecisionCardSnapshot = {
    ...base,
    requirementName: undefined,
    recommendedOptionId: undefined,
  }
  assert.equal(
    classifyDecisionCardChange(noRequirement, { ...noRequirement, requirementName: '登录改造' }),
    'substantive',
    'adding a readable requirement name is substantive',
  )
  assert.equal(
    classifyDecisionCardChange({ ...base, recommendedOptionId: undefined }, base),
    'substantive',
    'adding a recommended option is substantive',
  )
  assert.equal(
    classifyDecisionCardChange(noRequirement, { ...noRequirement, requirementName: FEATURE }),
    'none',
    'a display title equal to the feature slug is not a readable name the card renders',
  )
})
