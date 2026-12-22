import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { appendExecutionReport } from '../src/task-tickets.js'
import { createTaskOperations } from '../src/task-operations.js'
import { featureDependencyGraph } from '../src/feature-schedulability.js'
import {
  schedulabilityFromTasks,
  schedulabilityTickets,
} from '../src/feature-schedulability-read.js'
import type { TaskOperations } from '../src/task-operations.js'
import type { WorkspaceOperations } from '../src/workspace-operations.js'

const TICKET_TEMPLATE = (number: string, execution: string, blockedBy: string) => `# ${number}: Task ${number}

**What to build:** Do the task.

**Blocked by:** ${blockedBy}

**Status:** ready-for-agent

**Execution:** ${execution}
**Worker:** none
**Reports:** none

## Executions

<!-- Execution reports append below this line. -->
`

interface TicketSpec {
  number: string
  execution?: string
  blockedBy?: string
  /** A blocked Worker Report left on the ticket while its execution stays pending. */
  blockedReport?: boolean
}

async function writeFeature(
  root: string,
  feature: string,
  tickets: readonly TicketSpec[],
): Promise<void> {
  const directory = join(root, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  await writeFile(join(root, '.scratch', feature, 'spec.md'), `# ${feature}\n`, 'utf8')
  for (const ticket of tickets) {
    let content = TICKET_TEMPLATE(
      ticket.number,
      ticket.execution ?? 'pending',
      ticket.blockedBy ?? 'None (can start immediately)',
    )
    if (ticket.blockedReport === true) {
      content = appendExecutionReport(content, {
        status: 'blocked',
        worker: 'worker-1',
        needs: ['blocked'],
        summary: 'A previous attempt could not finish.',
        time: '2026-12-22T00:00:00.000Z',
      }).content
    }
    await writeFile(join(directory, `${ticket.number}-task.md`), content, 'utf8')
  }
}

async function withHome<T>(
  label: string,
  run: (root: string, tasks: TaskOperations, agent: Agent) => Promise<T>,
): Promise<T> {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), `${label}-`))
  const root = join(home, 'workspace')
  await mkdir(root, { recursive: true })
  process.env.DSH_HOME = home
  try {
    const ctx = {
      logger: { warn() {} },
      agents: { get: () => undefined },
    } as unknown as Context
    const workspaceOperations = {
      async requireBoundMain() {
        return { workspace: { root } }
      },
    } as unknown as WorkspaceOperations
    const tasks = createTaskOperations(ctx, workspaceOperations)
    const agent = {
      id: 'planning-session',
      session: { header: { id: 'planning-session', origin: 'normal' } },
    } as unknown as Agent
    return await run(root, tasks, agent)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
}

test('a pending ticket blocked by an unfinished ticket is waiting with a ticket ref and is not in need_you', async () => {
  await withHome('task-waiting-stage', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [
      { number: '01' },
      { number: '02', blockedBy: '01' },
      { number: '03', execution: 'blocked' },
    ])
    const listing = await tasks.list({ agent, feature: 'demo' })
    const waiting = listing.tasks.find(task => task.id === 'demo/02')
    assert.ok(waiting)
    assert.equal(waiting.stage, 'waiting')
    assert.deepEqual(waiting.waitingOn, { kind: 'ticket', ref: 'demo/01' })
    assert.equal(waiting.eligibility, 'waiting')
    assert.equal(waiting.ready, false)

    // need_you only ever collects person rows: the waiting ticket is absent,
    // while the explicitly blocked ticket is present.
    const needYou = await tasks.needYou({ agent })
    assert.deepEqual(needYou.tasks.map(task => task.id), ['demo/03'])
    assert.equal(needYou.tasks.every(task => task.stage === 'person'), true)

    // The panel reads the same TaskView stage through the feature projection.
    const readiness = await tasks.readiness({ agent, feature: 'demo' })
    assert.deepEqual(readiness.ready, ['demo/01'])
  })
})

test('a waiting ticket carrying blocked traces is never classified as person', async () => {
  await withHome('task-waiting-blocked-traces', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [
      { number: '01' },
      { number: '02', blockedBy: '01', blockedReport: true },
    ])
    const listing = await tasks.list({ agent, feature: 'demo' })
    const waiting = listing.tasks.find(task => task.id === 'demo/02')
    assert.ok(waiting)
    // The blocked Report is visible on the view, but the self-healing wait wins.
    assert.deepEqual(waiting.needs, ['blocked'])
    assert.equal(waiting.stage, 'waiting')
    assert.deepEqual(waiting.waitingOn, { kind: 'ticket', ref: 'demo/01' })

    const needYou = await tasks.needYou({ agent })
    assert.deepEqual(needYou.tasks, [], 'the blocked traces must not make the waiting ticket a person row')
  })
})

test('a cleared wait condition shows up on the very next read (no caching)', async () => {
  await withHome('task-waiting-clears', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [
      { number: '01' },
      { number: '02', blockedBy: '01' },
    ])
    const before = await tasks.list({ agent, feature: 'demo' })
    assert.equal(before.tasks.find(task => task.id === 'demo/02')?.stage, 'waiting')

    // The blocker finishes: the next read derives the new frontier from the
    // current ticket files, with no cached waiting row.
    const blocker = join(root, '.scratch', 'demo', 'issues', '01-task.md')
    await writeFile(
      blocker,
      TICKET_TEMPLATE('01', 'done', 'None (can start immediately)'),
      'utf8',
    )
    const after = await tasks.list({ agent, feature: 'demo' })
    const ready = after.tasks.find(task => task.id === 'demo/02')
    assert.ok(ready)
    assert.equal(ready.stage, 'idle')
    assert.equal(ready.waitingOn, undefined)
    assert.equal(ready.ready, true)
    assert.equal(ready.eligibility, 'ready')
    assert.deepEqual((await tasks.readiness({ agent, feature: 'demo' })).ready, ['demo/02'])

    // Still nothing for a person: a cleared wait is schedulable, not a todo.
    assert.deepEqual((await tasks.needYou({ agent })).tasks, [])
  })
})

test('the schedulability projection derives the live graph and keeps every raw blocker readable', async () => {
  await withHome('task-dependency-graph-projection', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [
      { number: '01', blockedBy: '03' },
      { number: '02', blockedBy: '01' },
      { number: '03', blockedBy: '02' },
      { number: '04', blockedBy: '99' },
      // A done self-reference is terminal: it must not count as a live cycle.
      { number: '05', execution: 'done', blockedBy: '05' },
    ])
    const listing = await tasks.list({ agent, feature: 'demo' })
    const projected = schedulabilityTickets(listing.tasks)
    const graph = featureDependencyGraph(projected)

    assert.deepEqual(graph.cycles, [['demo/01', 'demo/03', 'demo/02', 'demo/01']])
    assert.equal(
      graph.unresolved.some(row => row.ticket === 'demo/04' && row.raw === '99'),
      true,
      'the raw dangling reference survives the projection',
    )
    assert.deepEqual(
      projected.find(ticket => ticket.id === 'demo/05')?.blockedBy,
      ['demo/05'],
      'the declared edge is kept, while the live graph below prunes the done ticket',
    )
    assert.deepEqual(
      graph.staleCycles,
      [['demo/05', 'demo/05']],
      'the done self-reference is only a stale declaration',
    )

    const verdict = schedulabilityFromTasks({
      feature: 'demo',
      hasSpec: true,
      tasks: listing.tasks,
    })
    assert.equal(verdict.schedulable, false)
    assert.equal(verdict.reason, 'dependency-cycle')
    assert.deepEqual(verdict.problems?.map(problem => problem.code), [
      'dependency-cycle',
      'dependency-unresolved',
      'stale-dependency-cycle',
    ])

    // Breaking one declared edge restores schedulability on the next read: no
    // cached graph and no ticket write beyond the one the person made.
    await writeFeature(root, 'demo', [
      { number: '01', blockedBy: '03' },
      { number: '02', blockedBy: '01' },
      { number: '03' },
      { number: '04', blockedBy: '99' },
      { number: '05', execution: 'done', blockedBy: '05' },
    ])
    const broken = await tasks.list({ agent, feature: 'demo' })
    const recovered = schedulabilityFromTasks({
      feature: 'demo',
      hasSpec: true,
      tasks: broken.tasks,
    })
    assert.equal(recovered.reason, 'dependency-unresolved', 'the cycle is gone, the dangling reference remains')
  })
})

test('a failed Report records cause and files, and an illegal cause is rejected before any ticket write', async () => {
  await withHome('task-report-cause', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [
      { number: '01', execution: 'running' },
      { number: '02' },
    ])

    const recorded = await tasks.appendReport({
      agent,
      feature: 'demo',
      task: 'demo/01',
      status: 'blocked',
      worker: 'worker-1',
      summary: 'The run hit an untracked file in the requirement worktree.',
      cause: 'environment',
      files: ['src/loop-ledger.ts', 'scripts/backfill-repair-cause.mjs'],
    })
    const entry = recorded.task.executionEntries.at(-1)
    assert.equal(entry?.status, 'blocked')
    assert.equal(entry?.cause, 'environment')
    assert.deepEqual(entry?.files, ['src/loop-ledger.ts', 'scripts/backfill-repair-cause.mjs'])

    const reread = await tasks.list({ agent, feature: 'demo' })
    const rereadEntry = reread.tasks.find(task => task.id === 'demo/01')?.executionEntries.at(-1)
    assert.equal(rereadEntry?.cause, 'environment', 'cause survives a fresh parse of ## Executions')
    assert.deepEqual(rereadEntry?.files, ['src/loop-ledger.ts', 'scripts/backfill-repair-cause.mjs'])

    // An omitted cause is legal: the entry is recorded as unclassified, not guessed.
    const plain = await tasks.appendReport({
      agent,
      feature: 'demo',
      task: 'demo/02',
      status: 'failed',
      summary: 'The cause was not determined.',
    })
    assert.equal(plain.task.executionEntries.at(-1)?.cause, undefined)
    assert.equal(plain.task.executionEntries.at(-1)?.files, undefined)

    // An illegal cause is rejected with the legal set and writes no entry.
    await assert.rejects(
      tasks.appendReport({
        agent,
        feature: 'demo',
        task: 'demo/01',
        status: 'blocked',
        summary: 'A second attempt.',
        cause: 'hardware',
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /Unknown cause "hardware"/u)
        assert.match(error.message, /environment, definition, code, race, other, or empty \(unclassified\)/u)
        assert.equal((error as { code?: string }).code, 'invalid-report')
        return true
      },
    )
    const afterReject = await tasks.list({ agent, feature: 'demo' })
    const task = afterReject.tasks.find(candidate => candidate.id === 'demo/01')
    assert.equal(task?.executionEntries.length, 1, 'the rejected Report appended nothing')
    assert.equal(task?.executionEntries.at(-1)?.cause, 'environment')
  })
})
