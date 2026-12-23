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
async function fixture(label: string): Promise<AnswerCommandFixture> {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), `${label}-`))
  const root = join(home, 'workspace')
  await mkdir(join(root, '.scratch', 'demo', 'issues'), { recursive: true })
  const ticketPath = join(root, '.scratch', 'demo', 'issues', '01-build.md')
  await writeFile(ticketPath, NEEDS_DECISION_TICKET, 'utf8')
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
