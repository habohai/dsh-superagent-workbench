import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createTaskOperations } from '../src/task-operations.js'
import type { TaskOperations } from '../src/task-operations.js'
import type { WorkspaceOperations } from '../src/workspace-operations.js'

const DRAFT_TICKET = `# 01: Draft task

**What to build:** Finish the task after the Domain Lead finalises it.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Do the task
`

const DRAFT_WITH_REPORT_NEEDS = `# 01: Draft with an old report

**What to build:** Finish the task after the Domain Lead finalises it.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

## Executions

<!-- Execution reports append below this line. -->

### Execution 1

- **Status:** blocked
- **Worker:** worker-7
- **Needs:** blocked
- **Summary:** A human must resolve this before the draft can continue.
`

interface Fixture {
  root: string
  operations: TaskOperations
  agent: Agent
  cleanup(): Promise<void>
}

async function fixture(label: string, ticket: string): Promise<Fixture> {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), `${label}-`))
  const root = join(home, 'workspace')
  const issues = join(root, '.scratch', 'demo', 'issues')
  await mkdir(issues, { recursive: true })
  await writeFile(join(root, '.scratch', 'demo', 'spec.md'), '# demo\n', 'utf8')
  await writeFile(join(issues, '01-draft.md'), ticket, 'utf8')
  process.env.DSH_HOME = home
  const ctx = { logger: { warn() {} } } as unknown as Context
  const workspace = {
    async requireBoundMain() {
      return { workspace: { root } }
    },
  } as unknown as WorkspaceOperations
  const agent = {
    id: 'planning-session',
    session: { header: { id: 'planning-session', origin: 'normal' } },
  } as unknown as Agent
  const operations = createTaskOperations(ctx, workspace)
  return {
    root,
    operations,
    agent,
    async cleanup() {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      await rm(home, { recursive: true, force: true })
    },
  }
}

test('a ticket missing Execution is a draft: not ready, no need_you, and only pending finalises it', async () => {
  const f = await fixture('task-draft-default', DRAFT_TICKET)
  try {
    const listed = await f.operations.list({ agent: f.agent, feature: 'demo', workspace: f.root })
    const draft = listed.tasks[0]
    assert.equal(draft?.execution, 'draft')
    assert.equal(draft?.eligibility, 'not-pending')
    assert.equal(draft?.ready, false)
    assert.equal(draft?.stage, 'idle')
    assert.match(draft?.reasons.join(' ') ?? '', /execution is draft/)

    const readiness = await f.operations.readiness({ agent: f.agent, feature: 'demo', workspace: f.root })
    assert.deepEqual(readiness.ready, [], 'a draft is not on the dispatchable frontier')
    assert.deepEqual(readiness.ineligible, [], 'draft is not-pending, not ineligible')
    assert.equal(readiness.tasks[0]?.execution, 'draft')

    const needYou = await f.operations.needYou({ agent: f.agent, workspace: f.root })
    assert.deepEqual(needYou.tasks, [], 'a draft ticket never produces a need_you row')

    for (const [state, worker] of [['running', 'worker-1'], ['done', undefined], ['review', undefined], ['blocked', undefined]]) {
      await assert.rejects(
        f.operations.setExecution({
          agent: f.agent,
          feature: 'demo',
          task: 'demo/01',
          state: state as 'running',
          ...(worker === undefined ? {} : { worker }),
        }),
        /Illegal execution transition[\s\S]*draft -> /,
      )
    }

    const pending = await f.operations.setExecution({
      agent: f.agent,
      feature: 'demo',
      task: 'demo/01',
      state: 'pending',
    })
    assert.equal(pending.task.execution, 'pending')
    assert.equal(pending.task.ready, true)
    assert.equal(pending.task.eligibility, 'ready')
    assert.match(await readFile(join(f.root, '.scratch', 'demo', 'issues', '01-draft.md'), 'utf8'),
      /^\*\*Execution:\*\* pending$/m)

    const readinessAfter = await f.operations.readiness({ agent: f.agent, feature: 'demo', workspace: f.root })
    assert.deepEqual(readinessAfter.ready, ['demo/01'], 'the finalised ticket enters the ready frontier')

    // Other legal transitions stay unchanged: pending no longer goes to draft.
    await assert.rejects(
      f.operations.setExecution({
        agent: f.agent,
        feature: 'demo',
        task: 'demo/01',
        state: 'draft',
      }),
      /Illegal execution transition[\s\S]*pending -> draft/,
    )
    const running = await f.operations.setExecution({
      agent: f.agent,
      feature: 'demo',
      task: 'demo/01',
      state: 'running',
      worker: 'worker-1',
    })
    assert.equal(running.task.execution, 'running')
  } finally {
    await f.cleanup()
  }
})

test('a draft ticket never reaches need_you even when an older Worker Report declares needs', async () => {
  const f = await fixture('task-draft-need-you', DRAFT_WITH_REPORT_NEEDS)
  try {
    const listed = await f.operations.list({ agent: f.agent, feature: 'demo', workspace: f.root })
    const draft = listed.tasks[0]
    assert.equal(draft?.execution, 'draft')
    assert.equal(draft?.stage, 'idle', 'historical Worker Report needs cannot turn a draft into person')
    assert.equal(draft?.waitsFor, undefined)
    const needYou = await f.operations.needYou({ agent: f.agent, workspace: f.root })
    assert.deepEqual(needYou.tasks, [])
  } finally {
    await f.cleanup()
  }
})
