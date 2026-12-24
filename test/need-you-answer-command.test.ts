import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { parseWorkspaceCommandInput, registerWorkspaceCommand } from '../src/command.js'
import { createMemoryConversationDirectory } from '../src/conversation-directory.js'
import type { ConversationRef, MemoryConversationDirectory } from '../src/conversation-directory.js'
import { NotificationStore, notificationStatePath } from '../src/notification-store.js'
import { createNotifyOperations, NOTIFY_OPERATIONS_SERVICE_NAME } from '../src/notify-operations.js'
import { portfolioControllerStatePath } from '../src/portfolio-controller.js'
import { createTaskOperations } from '../src/task-operations.js'
import type { TaskOperations } from '../src/task-operations.js'
import { workspaceStatePath } from '../src/workspace-store.js'
import type { WorkspaceOperations } from '../src/workspace-operations.js'

/** A needs-decision ticket with one Worker Report already in its history. */
const NEEDS_DECISION_TICKET = `# 01: Build widget

**What to build:** Build the header widget.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** needs-decision
**Worker:** none
**Reports:** 1:needs-decision

- [ ] Preserve this checklist item

## Executions

<!-- Execution reports append below this line. -->

### Execution 1

- **Status:** needs-decision
- **Worker:** worker-1
- **Time:** 2026-12-20T01:00:00.000Z
- **Reference:** worker-session:worker-1
- **Summary:** Which colour should the widget use?
`

interface CommandResult {
  kind: string
  text?: string
}

/** A draft ticket with no execution history yet. */
const DRAFT_TICKET = `# 01: Build widget

**What to build:** Build the header widget.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

**Execution:** draft
**Worker:** none
**Reports:** none

- [ ] Preserve this checklist item

## Executions

<!-- Execution reports append below this line. -->
`

interface AnswerCommandFixture {
  root: string
  ticketPath: string
  tasks: TaskOperations
  agent: Agent
  /** The Workspace root the command's TaskOperations.answer saw, when it passed one. */
  readonly boundWorkspace?: string
  run(rawInput: string): Promise<CommandResult>
  cleanup(): Promise<void>
}

/**
 * A bound Domain Lead over a temporary Workspace and DSH home, with the real
 * `superagent-workspace` command handler registered from `src/command.ts`.
 */
async function fixture(
  label: string,
  ticketContent: string = NEEDS_DECISION_TICKET,
): Promise<AnswerCommandFixture> {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), `${label}-`))
  const root = join(home, 'workspace')
  await mkdir(join(root, '.scratch', 'demo', 'issues'), { recursive: true })
  const ticketPath = join(root, '.scratch', 'demo', 'issues', '01-build.md')
  await writeFile(ticketPath, ticketContent, 'utf8')
  process.env.DSH_HOME = home
  const ctx = {
    logger: { warn() {} },
    reflect: { get: () => undefined },
  } as unknown as Context
  const seen: { workspace?: string } = {}
  const workspaceOperations = {
    async requireBoundMain(input: { workspace?: string }) {
      seen.workspace = input.workspace
      return { workspace: { root } }
    },
  } as unknown as WorkspaceOperations
  const tasks = createTaskOperations(ctx, workspaceOperations)
  const agent = {
    id: 'planning-session',
    session: { header: { id: 'planning-session', origin: 'normal' } },
  } as unknown as Agent

  let handler: ((invocation: unknown) => Promise<CommandResult>) | undefined
  const commandCtx = {
    logger: { warn() {} },
    reflect: { get: () => undefined },
    commands: {
      register(spec: { handler: (invocation: unknown) => Promise<CommandResult> }) {
        handler = spec.handler
        return () => {}
      },
    },
  } as unknown as Context
  // Only the answer-task branch runs here; the other operation handles are
  // never reached. `answer` is the same TaskOperations.answer the
  // superagent_task answer action calls.
  registerWorkspaceCommand(
    commandCtx,
    workspaceOperations,
    {} as never,
    tasks,
    {} as never,
    {} as never,
    {} as never,
  )
  return {
    root,
    ticketPath,
    tasks,
    agent,
    get boundWorkspace() { return seen.workspace },
    async run(rawInput: string) {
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

test('answer-task records the human answer through TaskOperations.answer and returns the ticket to pending', async () => {
  const f = await fixture('need-you-answer-command')
  try {
    const before = await f.tasks.needYou({ agent: f.agent })
    assert.deepEqual(before.tasks.map(row => row.id), ['demo/01'])
    assert.equal(before.tasks[0]!.owner, 'human')
    assert.equal(before.tasks[0]!.waitsFor, 'answer')
    assert.equal(before.tasks[0]!.rowKind, 'ticket')

    const result = await f.run(JSON.stringify({
      action: 'answer-task',
      feature: 'demo',
      task: 'demo/01',
      answer: 'Use the blue widget',
      workspace: f.root,
    }))
    assert.equal(result.kind, 'success', result.text)
    const value = JSON.parse(result.text ?? '{}') as {
      root?: string
      workspace?: string
      feature: string
      task: { id: string; execution: string; ready: boolean }
      changed: boolean
      execution: number
    }
    assert.equal(value.feature, 'demo')
    assert.equal(value.task.id, 'demo/01')
    assert.equal(value.task.execution, 'pending', 'the answered ticket is back to pending')
    assert.equal(value.task.ready, true, 'the ticket is schedulable again')
    assert.equal(value.changed, true)
    assert.equal(value.execution, 2)
    assert.equal(f.boundWorkspace, f.root, 'the explicit Workspace root reaches the bound TaskOperations')

    const content = await readFile(f.ticketPath, 'utf8')
    assert.match(content, /^\*\*Execution:\*\* pending$/m)
    assert.match(content, /^- \*\*Status:\*\* answered$/m)
    assert.match(content, /Use the blue widget/u)

    const after = await f.tasks.needYou({ agent: f.agent })
    assert.deepEqual(after.tasks, [], 'the answered needs-decision row disappears from need-you')

    // The same answer can no longer write: the ticket is pending, not
    // needs-decision. The Host's readable refusal is returned as an error.
    const again = await f.run(JSON.stringify({
      action: 'answer-task',
      feature: 'demo',
      task: 'demo/01',
      answer: 'Use the blue widget',
    }))
    assert.equal(again.kind, 'error')
    assert.match(again.text ?? '', /pending, not needs-decision/u)
    const afterRetry = await readFile(f.ticketPath, 'utf8')
    assert.equal(afterRetry, content, 'the refused repeat leaves the answered ticket unchanged')
  } finally {
    await f.cleanup()
  }
})

test('answer-task rejects an empty answer and a missing ticket with a readable Host error', async () => {
  const f = await fixture('need-you-answer-command-errors')
  try {
    const empty = await f.run(JSON.stringify({
      action: 'answer-task',
      feature: 'demo',
      task: 'demo/01',
      answer: '   ',
    }))
    assert.equal(empty.kind, 'error')
    assert.match(empty.text ?? '', /A non-empty answer is required/u)

    const missing = await f.run(JSON.stringify({
      action: 'answer-task',
      feature: 'demo',
      task: 'demo/09',
      answer: 'Use the blue widget',
    }))
    assert.equal(missing.kind, 'error')
    assert.match(missing.text ?? '', /not found/u)

    // Neither refused call wrote the still needs-decision ticket.
    const content = await readFile(f.ticketPath, 'utf8')
    assert.equal(content, NEEDS_DECISION_TICKET)
    const still = await f.tasks.needYou({ agent: f.agent })
    assert.deepEqual(still.tasks.map(row => row.id), ['demo/01'])
  } finally {
    await f.cleanup()
  }
})

test('the workspace command grammar accepts answer-task and nothing else carries its fields', () => {
  assert.deepEqual(parseWorkspaceCommandInput(JSON.stringify({
    action: 'answer-task',
    feature: 'demo',
    task: 'demo/01',
    answer: 'Yes',
    workspace: '/w/one',
  })), {
    action: 'answer-task',
    feature: 'demo',
    task: 'demo/01',
    answer: 'Yes',
    workspace: '/w/one',
  })
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"answer-task","feature":"demo","task":"demo/01"}'),
    /answer is required for answer-task/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"answer-task","feature":"demo","answer":"Yes"}'),
    /task is required for answer-task/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"answer-task","task":"demo/01","answer":"Yes"}'),
    /feature is required for answer-task/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"list","task":"demo/01"}'),
    /task is only supported for answer-task/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"list","answer":"Yes"}'),
    /answer is only supported for answer-task/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"need-you","workspace":"/w/one"}'),
    /workspace is only supported for answer-task/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"answer-task","feature":"demo","task":"demo/01","answer":"Yes","path":"/w/one"}'),
    /answer-task accepts only/u,
  )
})


test('finalise-ticket moves a draft ticket to pending through the TaskOperations.setExecution path', async () => {
  const f = await fixture('finalise-ticket-command', DRAFT_TICKET)
  try {
    const before = await f.tasks.list({ agent: f.agent, feature: 'demo' })
    assert.equal(before.tasks[0]!.execution, 'draft')
    assert.equal(before.tasks[0]!.ready, false, 'a draft ticket is not on the ready frontier')

    const result = await f.run(JSON.stringify({
      action: 'finalise-ticket',
      feature: 'demo',
      task: 'demo/01',
      workspace: f.root,
    }))
    assert.equal(result.kind, 'success', result.text)
    const value = JSON.parse(result.text ?? '{}') as {
      feature: string
      task: { id: string; execution: string; ready: boolean; stage: string }
      changed: boolean
    }
    assert.equal(value.feature, 'demo')
    assert.equal(value.task.id, 'demo/01')
    assert.equal(value.task.execution, 'pending', '定稿 leaves the draft execution')
    assert.equal(value.task.stage, 'idle')
    assert.equal(value.task.ready, true, 'the finalised ticket is schedulable')
    assert.equal(value.changed, true)
    assert.equal(f.boundWorkspace, f.root, 'the explicit Workspace root reaches the bound TaskOperations')

    const content = await readFile(f.ticketPath, 'utf8')
    assert.match(content, /^\*\*Execution:\*\* pending$/m)
    assert.equal(content.includes('## Executions'), true, '定稿 appends no invented execution record')

    const after = await f.tasks.list({ agent: f.agent, feature: 'demo' })
    assert.equal(after.tasks[0]!.execution, 'pending', 'the ticket left the draft group')

    const missing = await f.run(JSON.stringify({
      action: 'finalise-ticket',
      feature: 'demo',
      task: 'demo/09',
    }))
    assert.equal(missing.kind, 'error')
    assert.match(missing.text ?? '', /not found/u)
    assert.equal(await readFile(f.ticketPath, 'utf8'), content, 'a refused finalise leaves the ticket unchanged')
  } finally {
    await f.cleanup()
  }
})

test('cancel-ticket requires a non-empty reason and drops the ticket through the TaskOperations.cancel path', async () => {
  const f = await fixture('cancel-ticket-command', DRAFT_TICKET)
  try {
    const blank = await f.run(JSON.stringify({
      action: 'cancel-ticket',
      feature: 'demo',
      task: 'demo/01',
      reason: '   ',
    }))
    assert.equal(blank.kind, 'error')
    assert.match(blank.text ?? '', /reason is required for cancel-ticket/u)
    assert.equal(await readFile(f.ticketPath, 'utf8'), DRAFT_TICKET, 'a blank reason never writes the ticket')

    const missingReason = await f.run(JSON.stringify({
      action: 'cancel-ticket',
      feature: 'demo',
      task: 'demo/01',
    }))
    assert.equal(missingReason.kind, 'error')
    assert.match(missingReason.text ?? '', /reason is required for cancel-ticket/u)

    const result = await f.run(JSON.stringify({
      action: 'cancel-ticket',
      feature: 'demo',
      task: 'demo/01',
      reason: 'Not needed any more',
      workspace: f.root,
    }))
    assert.equal(result.kind, 'success', result.text)
    const value = JSON.parse(result.text ?? '{}') as {
      workspace: string
      feature: string
      task: { id: string; execution: string; stage: string }
      changed: boolean
      cancelledTask: string
      cascade: unknown[]
      hardStopped: string[]
      preserved: string[]
    }
    assert.equal(value.workspace, f.root)
    assert.equal(value.feature, 'demo')
    assert.equal(value.task.id, 'demo/01')
    assert.equal(value.task.execution, 'dropped', '取消 drops the ticket')
    assert.equal(value.task.stage, 'ended')
    assert.equal(value.changed, true)
    assert.equal(value.cancelledTask, 'demo/01')
    assert.deepEqual(value.cascade, [], 'no dependent ticket is affected')
    assert.deepEqual(value.hardStopped, [])
    assert.deepEqual(value.preserved, [])
    assert.equal(f.boundWorkspace, f.root)

    const content = await readFile(f.ticketPath, 'utf8')
    assert.match(content, /^\*\*Execution:\*\* dropped$/m)
    assert.match(content, /Not needed any more/u, 'the reason is recorded under ## Executions')

    const after = await f.tasks.list({ agent: f.agent, feature: 'demo' })
    assert.equal(after.tasks[0]!.execution, 'dropped', 'the ticket entered the cancelled group')
    assert.equal(after.tasks[0]!.stage, 'ended')

    const again = await f.run(JSON.stringify({
      action: 'cancel-ticket',
      feature: 'demo',
      task: 'demo/01',
      reason: 'Not needed any more',
    }))
    assert.equal(again.kind, 'success', 'a repeated cancellation is idempotent')
    assert.equal(await readFile(f.ticketPath, 'utf8'), content, 'the repeat appends no duplicate cancellation record')
  } finally {
    await f.cleanup()
  }
})

test('the workspace command grammar accepts finalise-ticket / cancel-ticket and requires their fields', () => {
  assert.deepEqual(parseWorkspaceCommandInput(JSON.stringify({
    action: 'finalise-ticket',
    feature: 'demo',
    task: 'demo/01',
    workspace: '/w/one',
  })), {
    action: 'finalise-ticket',
    feature: 'demo',
    task: 'demo/01',
    workspace: '/w/one',
  })
  assert.deepEqual(parseWorkspaceCommandInput(JSON.stringify({
    action: 'cancel-ticket',
    feature: 'demo',
    task: 'demo/01',
    reason: 'Not needed',
  })), {
    action: 'cancel-ticket',
    feature: 'demo',
    task: 'demo/01',
    reason: 'Not needed',
  })

  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"finalise-ticket","task":"demo/01"}'),
    /feature is required for finalise-ticket/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"finalise-ticket","feature":"demo"}'),
    /task is required for finalise-ticket/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"cancel-ticket","feature":"demo","task":"demo/01"}'),
    /reason is required for cancel-ticket/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"cancel-ticket","feature":"demo","task":"demo/01","reason":"   "}'),
    /reason is required for cancel-ticket/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"cancel-ticket","task":"demo/01","reason":"Not needed"}'),
    /feature is required for cancel-ticket/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"cancel-ticket","feature":"demo","reason":"Not needed"}'),
    /task is required for cancel-ticket/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"finalise-ticket","feature":"demo","task":"demo/01","reason":"Not needed"}'),
    /finalise-ticket accepts only/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"list","reason":"Not needed"}'),
    /reason is only supported for cancel-ticket/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"answer-task","feature":"demo","task":"demo/01","answer":"Yes","reason":"Not needed"}'),
    /reason is only supported for cancel-ticket/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"need-you","workspace":"/w/one"}'),
    /workspace is only supported/u,
  )
})

/* ------------------------------------------------------------------ */
/* The panel notification command                                     */
/* ------------------------------------------------------------------ */

const NOTIFY_FEATURE = 'demo'
const NOTIFY_CHAT = 'oc_notify_chat'
const NOTIFY_THREAD = 'om_notify_topic'
const NOTIFY_NOW_MS = Date.parse('2026-12-22T12:00:00.000Z')

interface NotifyCommandFixture {
  root: string
  otherRoot: string
  controllerSessionId: string
  dlSessionId: string
  directory: MemoryConversationDirectory
  notificationsFile: string
  dlAgent: Agent
  controllerAgent: Agent
  run(rawInput: string): Promise<CommandResult>
  runAs(agent: Agent, rawInput: string): Promise<CommandResult>
  cleanup(): Promise<void>
}

/**
 * A real Workspace state + controller identity over a temporary DSH home and
 * the real `superagent-workspace` command handler, with a memory binding
 * directory owned by the controller Session (never by the Domain Lead).
 */
async function notifyCommandFixture(
  label: string,
  options: { chats?: readonly ConversationRef[] } = {},
): Promise<NotifyCommandFixture> {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), `${label}-`))
  const workspace = join(home, 'workspace')
  const otherWorkspace = join(home, 'other-workspace')
  await mkdir(join(workspace, '.scratch', NOTIFY_FEATURE), { recursive: true })
  await mkdir(join(otherWorkspace, '.scratch', NOTIFY_FEATURE), { recursive: true })
  const root = await realpath(workspace)
  const otherRoot = await realpath(otherWorkspace)
  process.env.DSH_HOME = home
  const controllerSessionId = `controller-${label}`
  const dlSessionId = `domain-lead-${label}`
  const otherDlSessionId = `other-domain-lead-${label}`

  await mkdir(dirname(workspaceStatePath()), { recursive: true })
  const record = (workspaceRoot: string, title: string, planningSessionId: string) => ({
    root: workspaceRoot,
    title,
    initEligible: false,
    origin: 'imported',
    planningSessionId,
    createdAt: '2026-12-21T00:00:00.000Z',
    updatedAt: '2026-12-21T00:00:00.000Z',
  })
  await writeFile(workspaceStatePath(), `${JSON.stringify({
    version: 1,
    workspaces: {
      [root]: record(root, 'notify workbench', dlSessionId),
      [otherRoot]: record(otherRoot, 'other workbench', otherDlSessionId),
    },
  })}\n`, 'utf8')
  await writeFile(portfolioControllerStatePath(), `${JSON.stringify({
    version: 1,
    controller: { sessionId: controllerSessionId, name: 'portfolio-controller' },
  })}\n`, 'utf8')

  const chats = options.chats ?? [{ chatId: NOTIFY_CHAT, threadId: NOTIFY_THREAD }]
  const directory = createMemoryConversationDirectory(chats.map(conversation => ({
    conversation,
    sessionId: controllerSessionId,
  })))
  const operations = createNotifyOperations({
    store: new NotificationStore(),
    directory,
    language: 'en',
    now: () => NOTIFY_NOW_MS,
    controllerSessionId,
  })
  const workspaceOperations = {
    async list() {
      const state = JSON.parse(await readFile(workspaceStatePath(), 'utf8')) as {
        workspaces: Record<string, unknown>
      }
      return { workspaces: Object.values(state.workspaces) }
    },
  } as unknown as WorkspaceOperations

  let handler: ((invocation: unknown) => Promise<CommandResult>) | undefined
  const commandCtx = {
    logger: { warn() {} },
    reflect: { get: () => undefined },
    get(name: string) {
      return name === NOTIFY_OPERATIONS_SERVICE_NAME ? operations : undefined
    },
    commands: {
      register(spec: { handler: (invocation: unknown) => Promise<CommandResult> }) {
        handler = spec.handler
        return () => {}
      },
    },
  } as unknown as Context
  // Only the notify branches run for these requests; the other handles are
  // never reached.
  registerWorkspaceCommand(
    commandCtx,
    workspaceOperations,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  )

  const makeAgent = (id: string): Agent => ({
    id,
    session: { header: { id, origin: 'normal' } },
  }) as unknown as Agent
  const dlAgent = makeAgent(dlSessionId)
  const controllerAgent = makeAgent(controllerSessionId)
  const runAs = async (agent: Agent, rawInput: string): Promise<CommandResult> => {
    assert.ok(handler, 'the workspace command registered a handler')
    const result = await handler({ rawInput, agent, signal: new AbortController().signal })
    return { kind: result.kind, text: result.text ?? '' }
  }
  return {
    root,
    otherRoot,
    controllerSessionId,
    dlSessionId,
    directory,
    notificationsFile: notificationStatePath(),
    dlAgent,
    controllerAgent,
    run: rawInput => runAs(dlAgent, rawInput),
    runAs,
    async cleanup() {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      await rm(home, { recursive: true, force: true })
    },
  }
}

test('the panel notify commands write a human subscription through the controller p2p binding and read it back', async () => {
  const f = await notifyCommandFixture('notify-command-write')
  try {
    const on = await f.run(JSON.stringify({
      action: 'notify-on',
      workspace: f.root,
      feature: NOTIFY_FEATURE,
    }))
    assert.equal(on.kind, 'success', on.text)
    const enabled = JSON.parse(on.text ?? '{}') as {
      action: string
      created: boolean
      subscription: { chatId: string; threadId?: string; workspace: string; feature: string; by: string }
    }
    assert.equal(enabled.action, 'on')
    assert.equal(enabled.created, true)
    assert.equal(enabled.subscription.chatId, NOTIFY_CHAT)
    assert.equal(enabled.subscription.threadId, NOTIFY_THREAD)
    assert.equal(enabled.subscription.workspace, f.root)
    assert.equal(enabled.subscription.feature, NOTIFY_FEATURE)
    assert.equal(enabled.subscription.by, 'human')

    const stored = JSON.parse(await readFile(f.notificationsFile, 'utf8')) as {
      subscriptions: Array<{ by: string; chatId: string; workspace: string }>
    }
    assert.equal(stored.subscriptions.length, 1)
    assert.equal(stored.subscriptions[0]?.by, 'human')
    assert.equal(stored.subscriptions[0]?.chatId, NOTIFY_CHAT)
    assert.equal(stored.subscriptions[0]?.workspace, f.root)

    const read = await f.run(JSON.stringify({
      action: 'notify-status',
      workspace: f.root,
      feature: NOTIFY_FEATURE,
    }))
    assert.equal(read.kind, 'success', read.text)
    const status = JSON.parse(read.text ?? '{}') as {
      bound: boolean
      target?: { sessionId: string; conversation: { chatId: string; threadId?: string } }
      unboundReason?: unknown
      subscriptions: Array<{ feature: string; chatId: string }>
    }
    assert.equal(status.bound, true)
    assert.deepEqual(status.target, {
      sessionId: f.controllerSessionId,
      conversation: { chatId: NOTIFY_CHAT, threadId: NOTIFY_THREAD },
    })
    assert.equal(status.unboundReason, undefined)
    assert.deepEqual(status.subscriptions.map(subscription => subscription.feature), [NOTIFY_FEATURE])
    assert.deepEqual(status.subscriptions.map(subscription => subscription.chatId), [NOTIFY_CHAT])

    const off = await f.run(JSON.stringify({
      action: 'notify-off',
      workspace: f.root,
      feature: NOTIFY_FEATURE,
    }))
    assert.equal(off.kind, 'success', off.text)
    const disabled = JSON.parse(off.text ?? '{}') as { removed: unknown[] }
    assert.equal(disabled.removed.length, 1)
    const after = JSON.parse(await readFile(f.notificationsFile, 'utf8')) as { subscriptions: unknown[] }
    assert.deepEqual(after.subscriptions, [])
  } finally {
    await f.cleanup()
  }
})

test('the controller workbench can act on any Workspace and pick one of several p2p candidates', async () => {
  const f = await notifyCommandFixture('notify-command-controller', {
    chats: [{ chatId: 'oc_first' }, { chatId: 'oc_second' }],
  })
  try {
    const read = await f.runAs(f.controllerAgent, JSON.stringify({
      action: 'notify-status',
      workspace: f.root,
      feature: NOTIFY_FEATURE,
    }))
    assert.equal(read.kind, 'success', read.text)
    const status = JSON.parse(read.text ?? '{}') as {
      bound: boolean
      target?: unknown
      unboundReason?: { code: string; kind: string; message: string; candidates?: string[] }
    }
    assert.equal(status.bound, false)
    assert.equal(status.target, undefined)
    assert.equal(status.unboundReason?.code, 'notify-conversation-ambiguous')
    assert.equal(status.unboundReason?.kind, 'conversation-ambiguous')
    assert.deepEqual(status.unboundReason?.candidates, ['chat oc_first', 'chat oc_second'])

    const refused = await f.runAs(f.controllerAgent, JSON.stringify({
      action: 'notify-on',
      workspace: f.root,
      feature: NOTIFY_FEATURE,
    }))
    assert.equal(refused.kind, 'error')
    assert.match(refused.text ?? '', /chat oc_first/)
    assert.match(refused.text ?? '', /chat oc_second/)
    await assert.rejects(readFile(f.notificationsFile), 'an ambiguous target wrote no subscription')

    const selected = await f.runAs(f.controllerAgent, JSON.stringify({
      action: 'notify-on',
      workspace: f.otherRoot,
      feature: NOTIFY_FEATURE,
      chatId: 'oc_second',
    }))
    assert.equal(selected.kind, 'success', selected.text)
    const value = JSON.parse(selected.text ?? '{}') as {
      subscription: { chatId: string; workspace: string }
    }
    assert.equal(value.subscription.chatId, 'oc_second')
    assert.equal(value.subscription.workspace, f.otherRoot)
  } finally {
    await f.cleanup()
  }
})

test('a Domain Lead may only act on its own Workspace and other Sessions are refused', async () => {
  const f = await notifyCommandFixture('notify-command-scope')
  try {
    const outside = await f.run(JSON.stringify({
      action: 'notify-on',
      workspace: f.otherRoot,
      feature: NOTIFY_FEATURE,
    }))
    assert.equal(outside.kind, 'error')
    assert.match(outside.text ?? '', /neither the Portfolio Controller nor the Domain Lead/)
    const envelope = JSON.parse(outside.text ?? '{}') as { error?: { code?: string } }
    assert.equal(envelope.error?.code, 'not-main-session')
    await assert.rejects(readFile(f.notificationsFile))

    const stranger = {
      id: 'stranger-session',
      session: { header: { id: 'stranger-session', origin: 'normal' } },
    } as unknown as Agent
    const refused = await f.runAs(stranger, JSON.stringify({
      action: 'notify-status',
      workspace: f.root,
    }))
    assert.equal(refused.kind, 'error')
    assert.match(refused.text ?? '', /neither the Portfolio Controller nor the Domain Lead/)
  } finally {
    await f.cleanup()
  }
})

test('the notify command reads the unbound reason and notify-on writes no subscription when unbound', async () => {
  const f = await notifyCommandFixture('notify-command-unbound', { chats: [] })
  try {
    const read = await f.run(JSON.stringify({
      action: 'notify-status',
      workspace: f.root,
      feature: NOTIFY_FEATURE,
    }))
    assert.equal(read.kind, 'success', read.text)
    const status = JSON.parse(read.text ?? '{}') as {
      bound: boolean
      target?: unknown
      unboundReason?: { code: string; kind: string; message: string; sessionId?: string }
    }
    assert.equal(status.bound, false)
    assert.equal(status.target, undefined)
    assert.equal(status.unboundReason?.code, 'notify-conversation-unbound')
    assert.equal(status.unboundReason?.kind, 'conversation-unbound')
    assert.equal(status.unboundReason?.sessionId, f.controllerSessionId)
    assert.match(status.unboundReason?.message ?? '', /not bound to any conversation/)
    assert.match(status.unboundReason?.message ?? '', new RegExp(f.controllerSessionId))

    const refused = await f.run(JSON.stringify({
      action: 'notify-on',
      workspace: f.root,
      feature: NOTIFY_FEATURE,
    }))
    assert.equal(refused.kind, 'error')
    assert.match(refused.text ?? '', /Portfolio Controller Session/)
    assert.match(refused.text ?? '', /not bound to any conversation/)
    await assert.rejects(readFile(f.notificationsFile), 'an unbound controller wrote no subscription')
  } finally {
    await f.cleanup()
  }
})

test('the panel notify-status refuses an unknown feature with a readable feature-not-found reason and writes nothing', async () => {
  const f = await notifyCommandFixture('notify-command-missing-feature')
  try {
    const read = await f.run(JSON.stringify({
      action: 'notify-status',
      workspace: f.root,
      feature: 'missing-feature',
    }))
    assert.equal(read.kind, 'error', read.text)
    assert.match(read.text ?? '', /Feature "missing-feature" was not found/)
    assert.match(read.text ?? '', /no \.scratch\/missing-feature directory/)
    assert.match(read.text ?? '', /Existing features: demo/)
    await assert.rejects(readFile(f.notificationsFile), 'a refused status read wrote no state')

    // A status read for an existing feature (even with no subscription) is
    // still a success: only the unknown-feature path is refused.
    const existing = await f.run(JSON.stringify({
      action: 'notify-status',
      workspace: f.root,
      feature: NOTIFY_FEATURE,
    }))
    assert.equal(existing.kind, 'success', existing.text)
    const status = JSON.parse(existing.text ?? '{}') as { subscriptions: unknown[]; message: string }
    assert.deepEqual(status.subscriptions, [])
    assert.match(status.message, /Subscriptions: none/)
    await assert.rejects(readFile(f.notificationsFile), 'status stays read-only')

    // The controller workbench goes through the same status read path.
    const controllerRead = await f.runAs(f.controllerAgent, JSON.stringify({
      action: 'notify-status',
      workspace: f.root,
      feature: 'missing-feature',
    }))
    assert.equal(controllerRead.kind, 'error', controllerRead.text)
    assert.match(controllerRead.text ?? '', /Feature "missing-feature" was not found/)
    assert.match(controllerRead.text ?? '', /Existing features: demo/)
  } finally {
    await f.cleanup()
  }
})

test('the workspace command grammar accepts the notify actions and requires their fields', () => {
  assert.deepEqual(parseWorkspaceCommandInput(JSON.stringify({
    action: 'notify-status',
    workspace: '/w/one',
  })), {
    action: 'notify-status',
    workspace: '/w/one',
  })
  assert.deepEqual(parseWorkspaceCommandInput(JSON.stringify({
    action: 'notify-on',
    workspace: '/w/one',
    feature: 'demo',
    chatId: 'oc_a',
    threadId: 'om_b',
  })), {
    action: 'notify-on',
    workspace: '/w/one',
    feature: 'demo',
    chatId: 'oc_a',
    threadId: 'om_b',
  })
  assert.deepEqual(parseWorkspaceCommandInput(JSON.stringify({
    action: 'notify-off',
    workspace: '/w/one',
    feature: 'demo',
  })), {
    action: 'notify-off',
    workspace: '/w/one',
    feature: 'demo',
  })

  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"notify-on","workspace":"/w/one"}'),
    /feature is required for notify-on/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"notify-off","workspace":"/w/one"}'),
    /feature is required for notify-off/u,
  )
  assert.deepEqual(parseWorkspaceCommandInput(JSON.stringify({
    action: 'notify-workspace',
    workspace: '/w/one',
    enabled: true,
  })), {
    action: 'notify-workspace',
    workspace: '/w/one',
    enabled: true,
  })
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"notify-workspace","workspace":"/w/one"}'),
    /notify-workspace requires enabled/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"notify-workspace","workspace":"/w/one","enabled":true,"path":"/w/two"}'),
    /notify-workspace accepts only/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"notify-on","feature":"demo"}'),
    /workspace is required for notify-on/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"notify-status"}'),
    /workspace is required for notify-status/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"notify-on","workspace":"/w/one","feature":"demo","threadId":"om_b"}'),
    /threadId requires chatId/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"notify-on","workspace":"/w/one","feature":"demo","answer":"Yes"}'),
    /notify-on accepts only/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"notify-status","workspace":"/w/one","path":"/w/two"}'),
    /notify-status accepts only/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"list","chatId":"oc_a"}'),
    /chatId is only supported for notify-status, notify-on, notify-off or notify-workspace/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"answer-task","feature":"demo","task":"demo/01","answer":"Yes","chatId":"oc_a"}'),
    /chatId is only supported for notify-status, notify-on, notify-off or notify-workspace/u,
  )
})
