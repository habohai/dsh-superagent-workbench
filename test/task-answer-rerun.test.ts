import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createTaskOperations } from '../src/task-operations.js'
import type { TaskOperations, TaskView } from '../src/task-operations.js'
import type { WorkspaceOperations } from '../src/workspace-operations.js'
import { dispatchablePendingTasks } from '../src/workspace-run/plan.js'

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

async function withHome<T>(label: string, run: (root: string) => Promise<T>): Promise<T> {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), `${label}-`))
  const root = join(home, 'workspace')
  await mkdir(root, { recursive: true })
  process.env.DSH_HOME = home
  try {
    return await run(root)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
}

function makeTasks(root: string): { tasks: TaskOperations; agent: Agent } {
  const ctx = {
    logger: { warn() {} },
    agents: { get: () => undefined },
  } as unknown as Context
  const workspaceOperations = {
    async requireBoundMain() {
      return { workspace: { root } }
    },
  } as unknown as WorkspaceOperations
  return {
    tasks: createTaskOperations(ctx, workspaceOperations),
    agent: {
      id: 'planning-session',
      session: { header: { id: 'planning-session', origin: 'normal' } },
    } as unknown as Agent,
  }
}

async function writeTicket(root: string): Promise<string> {
  const directory = join(root, '.scratch', 'demo', 'issues')
  await mkdir(directory, { recursive: true })
  const path = join(directory, '01-build.md')
  await writeFile(path, NEEDS_DECISION_TICKET, 'utf8')
  return path
}

test('answered -> pending -> running -> review -> done stays legal through the normal state machine', async () => {
  await withHome('task-answer-rerun', async (root) => {
    const ticketPath = await writeTicket(root)
    const { tasks, agent } = makeTasks(root)

    const answered = await tasks.answer({
      agent,
      feature: 'demo',
      task: 'demo/01',
      answer: 'Use the blue widget and redo the implementation.',
    })
    assert.equal(answered.task.execution, 'pending')
    assert.equal(answered.task.worker, 'none')
    assert.equal(answered.task.ready, true, 'the answered Task is back on the ready frontier')
    assert.equal(answered.execution, 2)
    const afterAnswer = await readFile(ticketPath, 'utf8')
    assert.match(afterAnswer, /^\*\*Execution:\*\* pending$/m)
    assert.match(afterAnswer, /^\*\*Reports:\*\* 1:needs-decision; 2:answered$/m)

    // The state machine still refuses the illegal one-hop pending -> done.
    await assert.rejects(
      () => tasks.setExecution({ agent, feature: 'demo', task: 'demo/01', state: 'done' }),
      (error: unknown) => {
        assert.match(String(error), /Illegal execution transition[\s\S]*pending -> done/)
        return true
      },
    )
    assert.equal(await readFile(ticketPath, 'utf8'), afterAnswer,
      'the refused transition leaves the answered ticket unchanged')

    // Re-dispatch: a normal Worker dispatch moves pending -> running first.
    const running = await tasks.setExecution({
      agent,
      feature: 'demo',
      task: 'demo/01',
      state: 'running',
      worker: 'worker-2',
    })
    assert.equal(running.task.execution, 'running')
    assert.equal(running.task.worker, 'worker-2')

    const reported = await tasks.appendReport({
      agent,
      feature: 'demo',
      task: 'demo/01',
      status: 'done',
      worker: 'worker-2',
      summary: 'The blue widget is implemented again.',
      verification: ['pnpm test passes'],
      continuation: 'Ready for integration.',
      needs: ['review'],
    })
    assert.equal(reported.execution, 3)

    const review = await tasks.setExecution({
      agent,
      feature: 'demo',
      task: 'demo/01',
      state: 'review',
    })
    assert.equal(review.task.execution, 'review')
    assert.equal(review.task.worker, 'none')

    const integrated = await tasks.appendReport({
      agent,
      feature: 'demo',
      task: 'demo/01',
      status: 'done',
      worker: 'none',
      summary: 'Integration verified for Task demo/01.',
      reference: 'integration:demo/01',
      verification: ['merged and verified'],
      continuation: 'Task integrated and verified.',
    })
    assert.equal(integrated.execution, 4)

    const done = await tasks.setExecution({
      agent,
      feature: 'demo',
      task: 'demo/01',
      state: 'done',
    })
    assert.equal(done.task.execution, 'done')

    const final = await readFile(ticketPath, 'utf8')
    assert.match(final, /^\*\*Execution:\*\* done$/m)
    assert.match(final, /^\*\*Reports:\*\* 1:needs-decision; 2:answered; 3:done; 4:done$/m)
    assert.match(final, /^### Execution 2$/m)
    assert.match(final, /^- \*\*Status:\*\* answered$/m)
    assert.equal((final.match(/^- \*\*Reference:\*\* integration:demo\/01$/gm) ?? []).length, 1,
      'the integration evidence is recorded exactly once')
  })
})

function taskView(overrides: Partial<TaskView> = {}): TaskView {
  return {
    id: 'demo/01',
    feature: 'demo',
    number: '01',
    title: 'Build widget',
    file: '.scratch/demo/issues/01-build.md',
    execution: 'pending',
    worker: 'none',
    reportsSummary: '1:needs-decision; 2:answered',
    blockedBy: 'None (can start immediately)',
    blockers: [],
    unresolvedBlockers: [],
    executionEntries: [],
    externals: [],
    eligibility: 'ready',
    ready: true,
    reasons: [],
    errors: [],
    stage: 'idle',
    ...overrides,
  }
}

test('a reopened pending Task is dispatchable again once no dispatch or queue request is outstanding', () => {
  const reopened = taskView({ execution: 'pending', ready: true })
  const running = taskView({ execution: 'running', ready: false, worker: 'worker-2' })
  const review = taskView({ execution: 'review', ready: false })
  const waiting = taskView({ execution: 'pending', ready: false, eligibility: 'waiting' })
  const all = [reopened, running, review, waiting]

  assert.deepEqual(
    dispatchablePendingTasks(all, () => false).map(task => task.id),
    ['demo/01'],
    'the Task answered back to pending is on the dispatch frontier again, even though this run launched it before',
  )
  assert.deepEqual(
    dispatchablePendingTasks(all, id => id === 'demo/01'),
    [],
    'a Task whose dispatch or worktree/integration request is still outstanding is not dispatched twice',
  )
})
