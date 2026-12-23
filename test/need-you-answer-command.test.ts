import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { parseWorkspaceCommandInput, registerWorkspaceCommand } from '../src/command.js'
import { createTaskOperations } from '../src/task-operations.js'
import type { TaskOperations } from '../src/task-operations.js'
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
