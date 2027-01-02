import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  appendExecutionReport,
  parseTicketWriteScope,
  writeScopeOverlapFile,
} from '../src/task-tickets.js'
import { TaskOperationError, createTaskOperations, isLateDependencyTitle } from '../src/task-operations.js'
import type { TaskExperienceDeps, TaskOperations } from '../src/task-operations.js'
import { featureDependencyGraph } from '../src/feature-schedulability.js'
import {
  schedulabilityFromTasks,
  schedulabilityTickets,
} from '../src/feature-schedulability-read.js'
import {
  AUTHORIZATION_WORK_TITLE_LIMIT,
  HUMAN_DECISION_LINE_LIMIT,
  HUMAN_DECISION_TITLE_LIMIT,
  HumanDecisionError,
  HumanDecisionStore,
} from '../src/human-decisions.js'
import type { HumanDecisionOption } from '../src/human-decisions.js'
import { RepairRequestStore, requestRepair } from '../src/repair-requests.js'
import type { RepairRequestState } from '../src/repair-requests.js'
import { WorkspaceRunStore, workspaceRunStateKey } from '../src/workspace-run.js'
import { orchestratorSessionName, readFixedOrchestrator, recordOrchestratorFailure } from '../src/orchestrator.js'
import {
  readSchedulingWake,
  registerSchedulingWakeWaiter,
  schedulingWakeKey,
} from '../src/scheduling-wake.js'
import {
  registerLiveRunControl,
  unregisterLiveRunControl,
} from '../src/workspace-run/run-control.js'
import type { ActiveRunControl } from '../src/workspace-run/contracts.js'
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
  /** Custom ticket title; defaults to `Task <number>`. */
  title?: string
  execution?: string
  blockedBy?: string
  /** The backticked contents of one `**写范围：**` line (absent = no field). */
  writeScope?: string
  /** The active Worker for a `running` ticket. */
  worker?: string
  /** A blocked Worker Report left on the ticket while its execution stays pending. */
  blockedReport?: boolean
  /** Record the integration merge marker (`integration:<task>`) on a done ticket. */
  integrated?: boolean
}

/** One ticket body with an execution state, worker and optional write scope. */
function scopedTicket(number: string, execution: string, writeScope?: string, worker = 'none'): string {
  let content = TICKET_TEMPLATE(number, execution, 'None (can start immediately)')
    .replace('**Worker:** none', `**Worker:** ${worker}`)
  if (writeScope !== undefined) {
    content = content.replace('\n## Executions', `\n**写范围：** ${writeScope}\n\n## Executions`)
  }
  return content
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
    ).replace('**Worker:** none', `**Worker:** ${ticket.worker ?? 'none'}`)
    if (ticket.title !== undefined) {
      content = content.replace(
        `# ${ticket.number}: Task ${ticket.number}`,
        `# ${ticket.number}: ${ticket.title}`,
      )
    }
    if (ticket.writeScope !== undefined) {
      content = content.replace('\n## Executions', `\n**写范围：** ${ticket.writeScope}\n\n## Executions`)
    }
    if (ticket.blockedReport === true) {
      content = appendExecutionReport(content, {
        status: 'blocked',
        worker: 'worker-1',
        needs: ['blocked'],
        summary: 'A previous attempt could not finish.',
        time: '2026-12-22T00:00:00.000Z',
      }).content
    }
    if (ticket.integrated === true) {
      content = appendExecutionReport(content, {
        status: 'done',
        worker: 'none',
        reference: `integration:demo/${ticket.number}`,
        summary: 'Merged into the requirement branch.',
        time: '2026-12-22T00:00:00.000Z',
      }).content
    }
    await writeFile(join(directory, `${ticket.number}-task.md`), content, 'utf8')
  }
}

interface HomeOptions {
  language?: 'en' | 'zh'
  experience?: TaskExperienceDeps
  /** Extra Host services, for example a subagent interrupt spy. */
  services?: Record<string, unknown>
  /** Make the Workspace binding refuse the caller with this readable reason. */
  bindingError?: string
}

async function withHome<T>(
  label: string,
  run: (root: string, tasks: TaskOperations, agent: Agent, ctx: Context) => Promise<T>,
  options: HomeOptions = {},
): Promise<T> {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), `${label}-`))
  const root = join(home, 'workspace')
  await mkdir(root, { recursive: true })
  process.env.DSH_HOME = home
  try {
    const ctx = {
      logger: { warn() {} },
      reflect: {
        get(name: string) {
          if (name !== 'settings') return undefined
          return {
            describe: () => [
              { ns: 'locale', value: { preference: (options.language ?? 'en') === 'zh' ? 'zh-CN' : 'en-US' } },
            ],
          }
        },
      },
      agents: { get: () => undefined },
      ...(options.services ?? {}),
    } as unknown as Context
    const workspaceOperations = {
      async requireBoundMain() {
        if (options.bindingError !== undefined) throw new Error(options.bindingError)
        return { workspace: { root } }
      },
    } as unknown as WorkspaceOperations
    const tasks = createTaskOperations(
      ctx,
      workspaceOperations,
      undefined,
      options.experience ?? {},
    )
    const agent = {
      id: 'planning-session',
      session: { header: { id: 'planning-session', origin: 'normal' } },
    } as unknown as Agent
    return await run(root, tasks, agent, ctx)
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
    // while the explicitly blocked ticket is present. The ready ticket also
    // adds one derived authorization row (a human decision) for the feature.
    const needYou = await tasks.needYou({ agent })
    assert.deepEqual(needYou.tasks.map(task => task.id), ['demo/03', 'authorization:demo'])
    assert.equal(needYou.tasks.every(task => task.stage === 'person'), true)
    assert.equal(needYou.tasks.some(task => task.id === 'demo/02'), false, 'the waiting ticket is absent')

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
    assert.equal(
      needYou.tasks.some(task => task.id === 'demo/02'),
      false,
      'the blocked traces must not make the waiting ticket a person row',
    )
    assert.deepEqual(
      needYou.tasks.map(task => task.id),
      ['authorization:demo'],
      'the ready ticket only derives the authorization-class human row',
    )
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

    // A cleared wait is schedulable, not a ticket todo: only the derived
    // authorization-class human row for the newly ready feature remains.
    const needYou = await tasks.needYou({ agent })
    assert.equal(needYou.tasks.some(task => task.id === 'demo/02'), false)
    assert.deepEqual(needYou.tasks.map(task => task.id), ['authorization:demo'])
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

test('a failed Task retries to pending with a recorded reason and evidence, keeping its failed Report', async () => {
  await withHome('task-failed-retry', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [
      { number: '01', execution: 'failed', worker: 'worker-3' },
      { number: '02' },
      { number: '03', execution: 'needs-decision' },
      { number: '04', execution: 'blocked' },
      { number: '05', execution: 'done' },
    ])
    const ticketPath = join(root, '.scratch', 'demo', 'issues', '01-task.md')
    const failed = appendExecutionReport(await readFile(ticketPath, 'utf8'), {
      status: 'failed',
      worker: 'worker-3',
      summary: 'Worker failed to start: inactive context',
      reference: 'worker-session:worker-3',
      cause: 'environment',
      files: ['src/task-operations.ts'],
      needs: ['blocked'],
      time: '2026-12-22T00:00:00.000Z',
    }).content
    await writeFile(ticketPath, failed, 'utf8')
    const before = await readFile(ticketPath, 'utf8')

    // The reason and the evidence are both mandatory, and a refused retry
    // leaves the failed ticket byte-for-byte unchanged.
    await assert.rejects(
      tasks.retry({ agent, feature: 'demo', task: 'demo/01', reason: '   ', evidence: 'worker launch smoke: pass' }),
      /non-empty reason/iu,
    )
    await assert.rejects(
      tasks.retry({ agent, feature: 'demo', task: 'demo/01', reason: 'Environment recovered.', evidence: '  ' }),
      /non-empty evidence/iu,
    )
    assert.equal(await readFile(ticketPath, 'utf8'), before, 'a refused retry writes nothing')

    // Every other state stays outside this exit.
    for (const [task, state] of [
      ['demo/02', 'pending'],
      ['demo/03', 'needs-decision'],
      ['demo/04', 'blocked'],
      ['demo/05', 'done'],
    ] as const) {
      await assert.rejects(
        tasks.retry({ agent, feature: 'demo', task, reason: 'Try again.', evidence: 'done' }),
        new RegExp(`is ${state}, not failed`, 'u'),
      )
    }

    // The generic transition is still refused for failed -> pending, but the
    // refusal now names the explicit retry exit.
    await assert.rejects(
      tasks.setExecution({ agent, feature: 'demo', task: 'demo/01', state: 'pending' }),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /is failed and cannot go straight to pending/u)
        assert.match(error.message, /"retry" action/u)
        assert.equal((error as { code?: string }).code, 'invalid-transition')
        return true
      },
    )
    assert.equal(await readFile(ticketPath, 'utf8'), before, 'the refused set_execution changes nothing')

    const reason = 'Environment recovered: the inactive context is fixed.'
    const evidence = 'pnpm typecheck && pnpm build: pass; worker launch smoke: pass'
    const retried = await tasks.retry({ agent, feature: 'demo', task: 'demo/01', reason, evidence })
    assert.equal(retried.changed, true)
    assert.equal(retried.execution, 2)
    const task = retried.task
    assert.equal(task.execution, 'pending')
    assert.equal(task.worker, 'none')
    assert.equal(task.stage, 'idle')
    assert.equal(task.eligibility, 'ready')
    assert.equal(task.ready, true, 'the retried Task is eligible for scheduling again')
    assert.equal(task.reportsSummary, '1:failed; 2:retried')
    assert.deepEqual(task.executionEntries.map(entry => entry.status), ['failed', 'retried'])
    assert.deepEqual(task.executionEntries.map(entry => entry.worker), ['worker-3', 'none'])
    assert.equal(task.executionEntries[0].summary, 'Worker failed to start: inactive context')
    assert.equal(task.executionEntries[1].summary, reason)
    assert.equal(task.executionEntries[1].reference, 'retry:demo/01#2')
    assert.deepEqual(task.executionEntries[1].verification, [evidence])

    const after = await readFile(ticketPath, 'utf8')
    assert.match(after, /^\*\*Execution:\*\* pending$/m)
    assert.match(after, /^\*\*Worker:\*\* none$/m)
    assert.match(after, /^\*\*Reports:\*\* 1:failed; 2:retried$/m)
    assert.match(after, /^### Execution 1$/m)
    assert.match(after, /^### Execution 2$/m)
    assert.match(after, /^- \*\*Status:\*\* retried$/m)
    assert.match(after, /^- \*\*Reference:\*\* retry:demo\/01#2$/m)
    assert.match(after, /^- \*\*Summary:\*\* Environment recovered: the inactive context is fixed\.$/m)
    assert.ok(after.includes('- **Status:** failed'), 'the earlier failed Report stays in history')
    assert.ok(after.includes('Worker failed to start: inactive context'))
    assert.ok(after.includes('worker-session:worker-3'))
    assert.ok(!after.includes('**Execution:** running'), 'no fake running state is ever written')
    assert.ok(!after.includes('worker-9'), 'no Worker identity is invented')

    const readiness = await tasks.readiness({ agent, feature: 'demo' })
    assert.ok(readiness.ready.includes('demo/01'), 'the retried Task returns to the ready frontier')

    // A later failure can be retried again with the very same wording: the
    // retry record is a new event and is never deduplicated against history.
    await tasks.setExecution({ agent, feature: 'demo', task: 'demo/01', state: 'running', worker: 'worker-9' })
    await tasks.setExecution({ agent, feature: 'demo', task: 'demo/01', state: 'failed' })
    const again = await tasks.retry({ agent, feature: 'demo', task: 'demo/01', reason, evidence })
    assert.equal(again.execution, 3)
    assert.deepEqual(
      again.task.executionEntries.map(entry => entry.status),
      ['failed', 'retried', 'retried'],
    )
    assert.equal(again.task.executionEntries[2].reference, 'retry:demo/01#3')
    assert.match(await readFile(ticketPath, 'utf8'), /^\*\*Reports:\*\* 1:failed; 2:retried; 3:retried$/m)
  })
})

interface ExperienceSeed {
  task: string
  conclusion: string
  cause?: string
  files?: string[]
  convertedTo?: string
  createdAt?: string
}

/** Seed the plugin-owned repair-request ledger at the fixture's DSH home. */
async function seedExperience(root: string, seeds: readonly ExperienceSeed[]): Promise<void> {
  const store = new RepairRequestStore()
  await store.run(async (state) => {
    for (const [index, seed] of seeds.entries()) {
      const created = requestRepair(state, {
        workspace: root,
        feature: 'demo',
        task: seed.task,
        kind: 'ticket',
        risk: 'routine',
        phenomenon: seed.conclusion,
        suggestion: seed.conclusion,
        ...(seed.cause === undefined ? {} : { cause: seed.cause }),
        ...(seed.files === undefined ? {} : { files: seed.files }),
        actor: { role: 'portfolio-controller', sessionId: 'controller-session' },
        now: Date.parse(seed.createdAt ?? `2026-01-0${index + 1}T00:00:00.000Z`),
      })
      if (seed.convertedTo !== undefined) created.request.convertedTo = seed.convertedTo
    }
  })
}

const BUG_BASE = {
  feature: 'demo',
  title: 'Host fixture fails',
  phenomenon: 'The existing host fixture stops matching.',
  reproduction: '1) run the host test 2) observe the mismatch',
  expected: 'The fixture keeps matching.',
  actual: 'The fixture fails.',
  regressionOf: '无',
  discoverySource: 'a user report on 2026-12-22',
} as const

test('injection A returns at most three ranked history entries and silently creates the ticket on a miss', async () => {
  await withHome('task-experience-injection-a', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [{ number: '01' }])
    await seedExperience(root, [
      {
        task: 'demo/08',
        conclusion: 'The host fixture failed.',
        cause: 'definition',
        files: ['test/fixtures/x.ts'],
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        task: 'demo/09',
        conclusion: 'The host fixture failed.',
        cause: 'definition',
        files: ['test/fixtures/x.ts'],
        createdAt: '2026-01-02T00:00:00.000Z',
      },
      {
        task: 'demo/10',
        conclusion: 'The host fixture failed.',
        cause: 'code',
        files: ['test/fixtures/x.ts'],
        createdAt: '2026-01-03T00:00:00.000Z',
      },
      {
        task: 'demo/11',
        conclusion: 'The host fixture failed.',
        cause: 'code',
        files: ['test/fixtures/x.ts'],
        convertedTo: '写范围补全',
        createdAt: '2026-01-04T00:00:00.000Z',
      },
    ])

    const created = await tasks.reportBug({
      agent,
      ...BUG_BASE,
      title: 'Host fixture fails after the fixture change',
      files: ['test/fixtures/x.ts'],
    })
    assert.equal(created.changed, true)
    assert.equal(created.experience.length, 3, 'injection A never returns more than three entries')
    assert.deepEqual(
      created.experience.map(match => match.task),
      ['demo/11', 'demo/10', 'demo/09'],
      'equal relevance falls back to newest first',
    )
    for (const match of created.experience) {
      assert.ok(match.task.startsWith('demo/'), 'each entry carries its ticket/request id')
      assert.ok(match.conclusion.length > 0, 'each entry carries a one-line conclusion')
    }
    assert.ok(created.experienceHint.includes('这张票改的文件以前踩过（3 条）：') === false,
      'the default Host language is English')
    assert.ok(created.experienceHint.includes("This ticket's files were touched before (3 entries):"),
      created.experienceHint)
    assert.ok(created.experienceHint.includes('demo/08') === false, 'the capped fourth entry is absent')
    assert.ok(created.experienceHint.includes('fixed by "写范围补全"'), created.experienceHint)
    assert.ok(created.experienceHint.includes('已由') === false, 'the English hint uses the English clause')
    const ticket = await readFile(join(root, created.file), 'utf8')
    assert.match(ticket, /^\*\*Kind:\*\* bug$/m, 'the ticket was created despite the lookup')

    const misses = await tasks.reportBug({
      agent,
      ...BUG_BASE,
      title: 'Completely unrelated behaviour',
      files: ['src/unrelated.ts'],
    })
    assert.deepEqual(misses.experience, [], 'no match returns an empty list')
    assert.equal(misses.experienceHint, '', 'no match produces no output at all')
    const missTicket = await readFile(join(root, misses.file), 'utf8')
    assert.match(missTicket, /^\*\*Kind:\*\* bug$/m, 'a miss still creates the ticket')
  })
})

test('injection A renders the convertedTo clause in Chinese without blocking creation', async () => {
  await withHome('task-experience-injection-a-zh', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [{ number: '01' }])
    await seedExperience(root, [
      {
        task: 'demo/08',
        conclusion: 'test/fixtures 改动曾导致既有 host 夹具失效。',
        cause: 'definition',
        files: ['test/fixtures/x.ts'],
        convertedTo: '写范围补全',
      },
    ])
    const created = await tasks.reportBug({
      agent,
      ...BUG_BASE,
      title: 'host 夹具失效',
      files: ['test/fixtures/x.ts'],
    })
    assert.equal(created.experience.length, 1)
    assert.ok(created.experienceHint.includes('这张票改的文件以前踩过（1 条）：'), created.experienceHint)
    assert.ok(created.experienceHint.includes('已由「写范围补全」处理'), created.experienceHint)
    assert.ok(created.experienceHint.includes('demo/08'), created.experienceHint)
  }, { language: 'zh' })
})

test('a failed or timed-out experience lookup only warns and still creates the ticket', async () => {
  const warned: string[] = []
  const hanging: { read(): Promise<RepairRequestState> } = {
    read() {
      return new Promise<RepairRequestState>(() => undefined)
    },
  }
  await withHome('task-experience-injection-timeout', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [{ number: '01' }])
    const created = await tasks.reportBug({
      agent,
      ...BUG_BASE,
      files: ['test/fixtures/x.ts'],
    })
    assert.equal(created.changed, true, 'the ticket is created even when the lookup hangs')
    assert.deepEqual(created.experience, [])
    assert.equal(created.experienceHint, '')
    const ticket = await readFile(join(root, created.file), 'utf8')
    assert.match(ticket, /^\*\*Kind:\*\* bug$/m)
    assert.equal(warned.length, 1, 'the timeout is logged exactly once')
    assert.match(warned[0] ?? '', /reading the experience pool failed/u)
  }, { experience: { repairs: hanging, timeoutMs: 5, warn: message => warned.push(message) } })
})

test('report_bug hints at an unfinished regression/acceptance ticket that does not depend on the new ticket yet', async () => {
  await withHome('task-late-dependency-hint', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [
      { number: '01', execution: 'done' },
      { number: '11', title: 'Ordinary pending follow-up', execution: 'pending' },
      { number: '12', title: '回归与验收', execution: 'pending', blockedBy: '01' },
    ])
    const candidatePath = join(root, '.scratch', 'demo', 'issues', '12-task.md')
    const candidateBefore = await readFile(candidatePath, 'utf8')

    const created = await tasks.reportBug({
      agent,
      ...BUG_BASE,
      regressionOf: 'demo/01',
    })
    assert.equal(created.changed, true, 'the bug ticket is still created')
    assert.equal(created.task.id, 'demo/13')
    assert.equal(created.task.execution, 'draft')
    const hints = created.lateDependencyHints ?? []
    assert.equal(hints.length, 1)
    const hint = hints[0]!
    assert.equal(hint.newTicket, 'demo/13')
    assert.deepEqual(hint.candidates.map(candidate => candidate.id), ['demo/12'],
      'only the regression/acceptance ticket is named, not the ordinary pending ticket')
    assert.equal(hint.candidates[0]!.title, '回归与验收')
    assert.equal(hint.candidates[0]!.execution, 'pending')
    assert.equal(hint.candidates[0]!.file, '.scratch/demo/issues/12-task.md')
    assert.match(hint.hint, /demo\/12/)
    assert.match(hint.hint, /demo\/13/)
    assert.match(hint.hint, /Blocked by/)
    assert.equal(hint.hint.includes('demo/11'), false, 'an unrelated pending ticket is not noise')
    assert.equal(
      await readFile(candidatePath, 'utf8'),
      candidateBefore,
      'the hint is read-only: the candidate ticket is byte-identical (Blocked by is not rewritten)',
    )
  })
})

test('report_bug renders the late-dependency hint in Chinese when the Host prefers zh', async () => {
  await withHome('task-late-dependency-hint-zh', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [
      { number: '01', execution: 'done' },
      { number: '12', title: '回归与验收', execution: 'pending', blockedBy: '01' },
    ])
    const created = await tasks.reportBug({ agent, ...BUG_BASE, regressionOf: 'demo/01' })
    const hint = created.lateDependencyHints?.[0]
    assert.ok(hint)
    assert.match(hint.hint, /晚加票依赖提示（只读）/)
    assert.match(hint.hint, /手动/)
    assert.match(hint.hint, /demo\/13/)
    assert.equal(hint.hint.includes('Late-dependency'), false)
  }, { language: 'zh' })
})

test('report_bug does not hint when the candidate already depends on the new ticket, is done, or has an ordinary title', async () => {
  const cases: Array<{ label: string; tickets: TicketSpec[] }> = [
    {
      label: 'already-dependent',
      tickets: [
        { number: '01', execution: 'done' },
        { number: '12', title: '回归与验收', execution: 'pending', blockedBy: '13' },
      ],
    },
    {
      label: 'done',
      tickets: [
        { number: '01', execution: 'done' },
        { number: '12', title: '回归与验收', execution: 'done', blockedBy: '01' },
      ],
    },
    {
      label: 'ordinary-title',
      tickets: [
        { number: '01', execution: 'done' },
        { number: '12', title: 'Ordinary pending follow-up', execution: 'pending' },
      ],
    },
    {
      label: 'dropped',
      tickets: [
        { number: '01', execution: 'done' },
        { number: '12', title: '回归与验收', execution: 'dropped', blockedBy: '01' },
      ],
    },
  ]
  for (const testCase of cases) {
    await withHome(`task-late-dependency-${testCase.label}`, async (root, tasks, agent) => {
      await writeFeature(root, 'demo', testCase.tickets)
      const created = await tasks.reportBug({
        agent,
        ...BUG_BASE,
        regressionOf: 'demo/01',
      })
      assert.equal(created.changed, true, `${testCase.label}: the bug ticket is still created`)
      assert.equal(created.task.id, 'demo/13')
      assert.deepEqual(created.lateDependencyHints, [], `${testCase.label}: no candidate, no hint`)
    })
  }

  // With the blocker already naming the new ticket, the refreshed view really
  // resolves that dependency: 12 is not reported because it is no longer a gap.
  await withHome('task-late-dependency-resolved', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [
      { number: '01', execution: 'done' },
      { number: '12', title: '回归与验收', execution: 'pending', blockedBy: '13' },
    ])
    const created = await tasks.reportBug({ agent, ...BUG_BASE, regressionOf: 'demo/01' })
    const listed = await tasks.list({ agent, feature: 'demo' })
    const candidate = listed.tasks.find(task => task.id === 'demo/12')
    assert.ok(candidate)
    assert.ok(candidate.blockers.some(blocker => (
      blocker.resolved && blocker.taskId === created.task.id
    )), 'the candidate is blocked by the new ticket in the refreshed feature view')
  })
})

test('late-dependency title matching covers the five keywords case-insensitively and ignores ordinary titles', () => {
  for (const title of [
    '回归检查',
    '验收用例',
    'E2E suite',
    'e2e',
    'Verification pass',
    'acceptance criteria',
  ]) {
    assert.equal(isLateDependencyTitle(title), true, title)
  }
  for (const title of ['Fix the save button', 'Documentation update', '']) {
    assert.equal(isLateDependencyTitle(title), false, title)
  }
})

test('injection B appends the same-class summary to existing blocked copy and never adds a row', async () => {
  await withHome('task-experience-injection-b', async (root, tasks, agent) => {
    await seedExperience(root, [
      {
        task: 'demo/01',
        conclusion: 'Concurrent head move caused the merge conflict.',
        cause: 'race',
        files: ['src/race.ts'],
        convertedTo: '验证期 HEAD 移动',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        task: 'demo/02',
        conclusion: 'A second concurrent merge conflict.',
        cause: 'race',
        files: ['src/race.ts'],
        createdAt: '2026-01-02T00:00:00.000Z',
      },
      {
        task: 'demo/03',
        conclusion: 'A code bug in the same files.',
        cause: 'code',
        files: ['src/race.ts'],
        createdAt: '2026-01-03T00:00:00.000Z',
      },
    ])
    await writeFeature(root, 'demo', [{ number: '01', execution: 'running' }])
    await tasks.appendReport({
      agent,
      feature: 'demo',
      task: 'demo/01',
      status: 'blocked',
      worker: 'worker-1',
      summary: 'Integration stopped on a merge conflict.',
      cause: 'race',
      files: ['src/race.ts'],
    })
    await tasks.setExecution({ agent, feature: 'demo', task: 'demo/01', state: 'blocked' })

    const before = await tasks.needYou({ agent })
    assert.equal(before.tasks.length, 1, 'one blocked ticket stays exactly one row')
    const row = before.tasks[0]!
    assert.equal(row.reasons.length, 1, 'the summary is appended to the existing reason, not a new one')
    assert.match(row.reasons[0] ?? '', /execution is blocked/u, 'the existing copy is preserved')
    assert.match(row.reasons[0] ?? '', /同类历史 3 次，其中 2 次是竞态（已由「验证期 HEAD 移动」修复）/u)
    assert.match(row.hint, /^处置（resolve），或改票后重跑。 同类历史 3 次/u)
    assert.equal(before.tasks.length, 1, 'the message/row count is unchanged')
  }, { language: 'zh' })
})

test('injection B expands an existing run stop message without adding a derived row', async () => {
  await withHome('task-experience-run-b', async (root, tasks, agent) => {
    await seedExperience(root, [
      {
        task: 'demo/01',
        conclusion: 'An untracked file blocked dispatch.',
        cause: 'environment',
        files: ['README.md'],
      },
      {
        task: 'demo/02',
        conclusion: 'A dirty worktree blocked dispatch again.',
        cause: 'environment',
        files: ['README.md'],
      },
    ])
    await mkdir(join(root, '.scratch', 'alpha'), { recursive: true })
    const store = new WorkspaceRunStore()
    await store.run(async (state) => {
      state.runs[workspaceRunStateKey(root, 'alpha')] = {
        workspace: root,
        feature: 'alpha',
        planningSessionId: 'planning-session',
        status: 'stopped',
        stopReason: 'dispatch-failed',
        stopMessage: 'Task alpha/01 could not be prepared: README.md is untracked.',
        startedAt: '2026-12-21T00:00:00.000Z',
        updatedAt: '2026-12-21T00:00:00.000Z',
        maxConcurrent: 1,
        tasks: {},
      }
    })

    const result = await tasks.needYou({ agent })
    assert.equal(result.tasks.length, 1, 'the run stop still produces exactly one derived row')
    const row = result.tasks[0]!
    assert.equal(row.id, 'run-dispatch-failed:alpha')
    assert.match(row.title, /README\.md is untracked\./u, 'the existing stop copy is preserved')
    assert.match(row.title, /Same-class history 2 times/u)
    assert.equal(row.reasons.length, 1, 'no extra message row is added')
  })
})

test('every Task view carries the measured ticket size so the hygiene read never reopens the file', async () => {
  await withHome('task-view-size', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [{ number: '01' }])
    const listing = await tasks.list({ agent, feature: 'demo' })
    const task = listing.tasks[0]
    assert.ok(task)
    assert.ok(task.size, 'the additive size field is present')

    const content = await readFile(join(root, '.scratch', 'demo', 'issues', '01-task.md'), 'utf8')
    const lines = content.split('\n')
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    assert.equal(task.size?.lines, lines.length)
    assert.equal(task.size?.bytes, Buffer.byteLength(content, 'utf8'))
  })
})

/** Poll the durable wake sidecar until at least `minRevision`, then return it. */
async function wakeAtLeast(key: string, minRevision: number) {
  let record = await readSchedulingWake(key)
  for (let attempt = 0; attempt < 50 && (record?.revision ?? 0) < minRevision; attempt += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
    record = await readSchedulingWake(key)
  }
  return record
}

test('cancel drops a not-yet-started ticket and cascades direct and indirect dependents', async () => {
  await withHome('task-cancel-cascade', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [
      { number: '03' },
      { number: '05', blockedBy: '03' },
      { number: '06', blockedBy: '05' },
      { number: '07' },
    ])
    const release = registerSchedulingWakeWaiter({ workspace: root, feature: 'demo' })
    try {
      const result = await tasks.cancel({
        agent,
        feature: 'demo',
        task: '03',
        reason: 'The requirement no longer needs this slice.',
      })

      assert.equal(result.task.id, 'demo/03')
      assert.equal(result.task.execution, 'dropped', 'dropped is the new terminal state')
      assert.equal(result.cancelledTask, 'demo/03')
      assert.equal(result.changed, true)
      assert.equal(result.execution, 1, 'the cancellation is recorded as Execution 1')
      assert.deepEqual(result.cascade.map(row => row.taskId), ['demo/05', 'demo/06'],
        'the cascade covers the direct and the indirect dependent')
      assert.deepEqual(result.cascade.map(row => row.via), ['demo/03', 'demo/05'])
      assert.equal(result.hardStopped.length, 0, 'nothing was running')

      const listed = await tasks.list({ agent, feature: 'demo' })
      const byId = new Map(listed.tasks.map(task => [task.id, task]))
      assert.equal(byId.get('demo/03')?.execution, 'dropped')
      assert.equal(byId.get('demo/03')?.stage, 'ended', 'a dropped ticket is terminal, never a person row')
      for (const id of ['demo/05', 'demo/06']) {
        const task = byId.get(id)
        assert.ok(task)
        assert.equal(task.execution, 'blocked')
        assert.equal(task.blockedCause, 'prerequisite-dropped')
        assert.equal(task.stage, 'person')
        assert.equal(task.waitsFor, 'blocked')
      }
      assert.equal(byId.get('demo/07')?.ready, true, 'an unrelated ticket keeps running')
      assert.deepEqual((await tasks.readiness({ agent, feature: 'demo' })).ready, ['demo/07'])

      const needYou = await tasks.needYou({ agent })
      assert.deepEqual(needYou.tasks.map(task => task.id), ['demo/05', 'demo/06', 'authorization:demo'],
        'the affected tickets enter need_you, the dropped ticket does not, and the still-ready feature derives its authorization row')

      const targetFile = await readFile(join(root, '.scratch', 'demo', 'issues', '03-task.md'), 'utf8')
      assert.match(targetFile, /\*\*Execution:\*\* dropped/u)
      assert.match(targetFile, /The requirement no longer needs this slice\./u)
      assert.match(targetFile, /cancel:demo\/03/u)
      const dependentFile = await readFile(join(root, '.scratch', 'demo', 'issues', '06-task.md'), 'utf8')
      assert.match(dependentFile, /prerequisite-dropped:demo\/03/u)
      assert.match(dependentFile, /through demo\/05/u)

      // A hard-stopped Worker may append its own blocked Report after the
      // cascade entry; the cause must stay prerequisite-dropped.
      const fiveFile = join(root, '.scratch', 'demo', 'issues', '05-task.md')
      await writeFile(fiveFile, appendExecutionReport(await readFile(fiveFile, 'utf8'), {
        status: 'blocked',
        worker: 'worker-5',
        reference: 'worker-session:worker-5',
        needs: ['blocked'],
        summary: 'Hard stop cancelled the Worker.',
        time: '2026-12-22T00:00:00.000Z',
      }).content, 'utf8')
      const afterHardStop = await tasks.list({ agent, feature: 'demo' })
      assert.equal(
        afterHardStop.tasks.find(task => task.id === 'demo/05')?.blockedCause,
        'prerequisite-dropped',
        'the cascade cause stays sticky across the hard stop Report',
      )

      // dropped is terminal: no generic transition or reopen path may touch it.
      await assert.rejects(
        tasks.setExecution({ agent, feature: 'demo', task: '03', state: 'pending' }),
        /terminal/u,
      )
      await assert.rejects(
        tasks.setExecution({ agent, feature: 'demo', task: '03', state: 'dropped' }),
        /cancel/u,
      )

      // Cancel / revert / cascade all wrote the durable scheduling wake so an
      // in-flight run re-reads its frontier instead of using an old snapshot.
      const wake = await wakeAtLeast(schedulingWakeKey(root, 'demo'), 3)
      assert.ok(wake)
      assert.ok(wake.revision >= 3)
      assert.ok(wake.changes.some(change => change.kind === 'ticket-cancelled' && change.task === 'demo/03'))
      assert.equal(wake.changes.filter(change => change.kind === 'ticket-state').length, 2)
    } finally {
      release()
    }
  })
})

test('cancel hard-stops a running target and dependent, preserving the scene and the run', async () => {
  const interrupted: Array<{ id: string; kind: string }> = []
  await withHome('task-cancel-hard-stop', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [
      { number: '03', execution: 'running' },
      { number: '05', execution: 'running', blockedBy: '03' },
      { number: '06', blockedBy: '05' },
      { number: '07' },
    ])
    const targetScene = join(root, '.scratch', 'demo', 'worktrees', '03-task', 'repo-a')
    const dependentScene = join(root, '.scratch', 'demo', 'worktrees', '05-task', 'repo-a')
    await mkdir(targetScene, { recursive: true })
    await mkdir(dependentScene, { recursive: true })
    await writeFile(join(targetScene, 'scene.txt'), 'target work in progress', 'utf8')
    await writeFile(join(dependentScene, 'scene.txt'), 'dependent work in progress', 'utf8')

    const targetStop = new AbortController()
    const dependentStop = new AbortController()
    const control = {
      workspace: root,
      feature: 'demo',
      ownerSessionId: 'orchestrator',
      grantId: 'grant-1',
      hardStop: new AbortController(),
      stopInterrupt: new AbortController(),
      runningWorkers: new Set(['worker-3', 'worker-5']),
      taskStops: new Map([['demo/03', targetStop], ['demo/05', dependentStop]]),
      taskWorkers: new Map([['demo/03', 'worker-3'], ['demo/05', 'worker-5']]),
    } as ActiveRunControl
    registerLiveRunControl(control)
    try {
      const result = await tasks.cancel({
        agent,
        feature: 'demo',
        task: '03',
        reason: 'Stop the running slice now.',
      })

      assert.equal(targetStop.signal.aborted, true, 'the running target Worker is hard-stopped')
      assert.equal(dependentStop.signal.aborted, true, 'the running dependent Worker is hard-stopped')
      assert.deepEqual(interrupted.map(row => row.id).sort(), ['worker-3', 'worker-5'])
      assert.equal(interrupted.every(row => row.kind === 'ancestor'), true)
      assert.deepEqual([...result.hardStopped].sort(), ['demo/03', 'demo/05'])
      assert.deepEqual(result.warnings, [])

      const byId = new Map((await tasks.list({ agent, feature: 'demo' })).tasks.map(task => [task.id, task]))
      assert.equal(byId.get('demo/03')?.execution, 'dropped')
      assert.equal(byId.get('demo/05')?.execution, 'blocked')
      assert.equal(byId.get('demo/05')?.blockedCause, 'prerequisite-dropped')
      assert.equal(byId.get('demo/06')?.blockedCause, 'prerequisite-dropped')
      assert.equal(byId.get('demo/07')?.ready, true, 'the run continues with the unrelated ticket')

      // The task worktree and branch are deliberately untouched: cancel never
      // cleans them up, so the scene is still there for a later evaluation.
      assert.equal(await readFile(join(targetScene, 'scene.txt'), 'utf8'), 'target work in progress')
      assert.equal(await readFile(join(dependentScene, 'scene.txt'), 'utf8'), 'dependent work in progress')
    } finally {
      unregisterLiveRunControl(control)
    }
  }, {
    services: {
      agents: {
        get: () => ({ id: 'orchestrator', session: { header: { id: 'orchestrator' } } }),
      },
      subagents: {
        interrupt(id: unknown, options: { kind: string }) {
          interrupted.push({ id: String(id), kind: options.kind })
        },
      },
    },
  })
})

test('cancel refuses a ticket whose result is already merged into the requirement branch', async () => {
  await withHome('task-cancel-merged', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [
      { number: '04', execution: 'done', integrated: true },
      { number: '05' },
    ])

    await assert.rejects(
      tasks.cancel({ agent, feature: 'demo', task: '04', reason: 'Not needed after all.' }),
      (error: unknown) => {
        assert.ok(error instanceof TaskOperationError)
        assert.equal(error.code, 'task-not-cancellable')
        assert.match(error.message, /already merged into the requirement branch/u)
        assert.match(error.message, /never rolled back/u)
        assert.match(error.message, /corrective ticket/u)
        return true
      },
    )

    const ticket = await readFile(join(root, '.scratch', 'demo', 'issues', '04-task.md'), 'utf8')
    assert.match(ticket, /\*\*Execution:\*\* done/u, 'the merged ticket is unchanged')
    assert.doesNotMatch(ticket, /\*\*Execution:\*\* dropped/u)
    assert.doesNotMatch(ticket, /cancel:demo\/04/u)
    const listed = await tasks.list({ agent, feature: 'demo' })
    assert.equal(listed.tasks.find(task => task.id === 'demo/05')?.ready, true,
      'the refusal does not touch the unrelated ticket')
  })
})

test('write scopes parse backticked comma / 、 separated paths and fail conservatively', () => {
  const parsed = parseTicketWriteScope(
    '# 05: Scoped\n\n**写范围：** `src/a.ts`, `src/b.ts`、`docs/c.md`。\n',
  )
  assert.deepEqual(parsed.paths, ['src/a.ts', 'src/b.ts', 'docs/c.md'])
  assert.equal(parsed.warning, undefined)

  const inOneSpan = parseTicketWriteScope('**写范围：** `src/a.ts, src/b.ts`\n')
  assert.deepEqual(inOneSpan.paths, ['src/a.ts', 'src/b.ts'])

  const english = parseTicketWriteScope('**Write scope:** `repo-x/src/a.ts` `./docs/x.md`\n')
  assert.deepEqual(english.paths, ['repo-x/src/a.ts', 'docs/x.md'])

  const missing = parseTicketWriteScope('# 06: No scope\n')
  assert.deepEqual(missing.paths, [])
  assert.match(missing.warning ?? '', /no \*\*写范围/u)

  const empty = parseTicketWriteScope('**写范围：** 无\n')
  assert.deepEqual(empty.paths, [])
  assert.match(empty.warning ?? '', /no backticked path/u)

  for (const bad of ['`../outside.ts`', '`/abs/x.ts`', '`src/*.ts`']) {
    const failed = parseTicketWriteScope(`**写范围：** ${bad}\n`)
    assert.deepEqual(failed.paths, [], bad)
    assert.match(failed.warning ?? '', /not a parseable repo-relative path/u)
  }
})

test('write-scope overlap names the exact file and treats trailing-slash scopes as directories', () => {
  assert.equal(writeScopeOverlapFile(['src/a.ts', 'src/b.ts'], ['src/b.ts']), 'src/b.ts')
  assert.equal(writeScopeOverlapFile(['src/a.ts'], ['src/b.ts']), undefined)
  assert.equal(writeScopeOverlapFile(['test/'], ['test/a.test.ts']), 'test/a.test.ts')
  assert.equal(writeScopeOverlapFile(['test/a.test.ts'], ['test/']), 'test/a.test.ts')
})

test('overlapping write scopes no longer hold ready tickets; Blocked by still gates the DAG', async () => {
  await withHome('write-scope-not-a-hold', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [
      { number: '01', execution: 'running', worker: 'worker-1', writeScope: '`src/shared.ts`、`test/shared.test.ts`' },
      { number: '02', writeScope: '`src/shared.ts`' },
      { number: '03', writeScope: '`src/other.ts`' },
    ])
    const ticketDirectory = join(root, '.scratch', 'demo', 'issues')
    const before02 = await readFile(join(ticketDirectory, '02-task.md'), 'utf8')

    const readiness = await tasks.readiness({ agent, feature: 'demo' })
    assert.deepEqual([...readiness.ready].sort(), ['demo/02', 'demo/03'], 'an overlapping write scope is schedulable')
    const overlapping = readiness.tasks.find(task => task.id === 'demo/02')
    assert.ok(overlapping)
    assert.equal(overlapping.ready, true)
    assert.equal(overlapping.eligibility, 'ready')
    assert.equal(overlapping.stage, 'idle')
    assert.equal(overlapping.waitingOn, undefined)
    assert.equal(overlapping.reasons.some(reason => reason.includes('落地')), false)

    // The task list derives the same frontier.
    const listed = await tasks.list({ agent, feature: 'demo' })
    assert.equal(listed.tasks.find(task => task.id === 'demo/02')?.ready, true)

    // Read-only: readiness changed no ticket byte and no execution state.
    assert.equal(await readFile(join(ticketDirectory, '02-task.md'), 'utf8'), before02)
    assert.match(before02, /^\*\*Execution:\*\* pending$/mu)

    // A Blocked by edge is still the DAG condition that gates readiness.
    await writeFile(
      join(ticketDirectory, '03-task.md'),
      scopedTicket('03', 'pending', '`src/other.ts`').replace(
        '**Blocked by:** None (can start immediately)',
        '**Blocked by:** 01',
      ),
      'utf8',
    )
    const blocked = await tasks.readiness({ agent, feature: 'demo' })
    assert.deepEqual(blocked.ready, ['demo/02'], 'Blocked by still gates the DAG regardless of write scopes')
    const waiting = blocked.tasks.find(task => task.id === 'demo/03')
    assert.equal(waiting?.eligibility, 'waiting')
    assert.deepEqual(waiting?.waitingOn, { kind: 'ticket', ref: 'demo/01' })
  })
})

test('a write scope that cannot be parsed never blocks scheduling and records no warning', async () => {
  await withHome('write-scope-warning', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [
      { number: '01', execution: 'review', writeScope: '`src/shared.ts`' },
      { number: '02' },
      { number: '03', writeScope: '`src/*.ts`' },
      { number: '04', writeScope: '`src/disjoint.ts`' },
    ])
    const readiness = await tasks.readiness({ agent, feature: 'demo' })
    assert.deepEqual([...readiness.ready].sort(), ['demo/02', 'demo/03', 'demo/04'])
    assert.equal(readiness.warnings, undefined, 'write-scope parsing is not part of scheduling anymore')
  })
})

test('a running ticket write scope no longer holds a ready ticket of another feature', async () => {
  await withHome('write-scope-workspace', async (root, tasks, agent, ctx) => {
    await writeFeature(root, 'alpha', [
      { number: '01', execution: 'running', worker: 'worker-1', writeScope: '`src/shared.ts`' },
    ])
    await writeFeature(root, 'beta', [
      { number: '01', writeScope: '`src/shared.ts`' },
      { number: '02', writeScope: '`src/other.ts`' },
    ])
    const beta = await tasks.readiness({ agent, feature: 'beta' })
    assert.deepEqual([...beta.ready].sort(), ['beta/01', 'beta/02'])
    assert.equal(beta.tasks.find(task => task.id === 'beta/01')?.waitingOn, undefined)
    assert.equal(beta.tasks.find(task => task.id === 'beta/01')?.eligibility, 'ready')

    // Write scopes are per-Workspace ticket data for description and review;
    // another Workspace is neither more nor less blocked than this one.
    const otherRoot = join(root, '..', 'other-workspace')
    await mkdir(otherRoot, { recursive: true })
    await writeFeature(otherRoot, 'beta', [{ number: '01', writeScope: '`src/shared.ts`' }])
    const otherTasks = createTaskOperations(ctx, {
      async requireBoundMain() {
        return { workspace: { root: otherRoot } }
      },
    } as unknown as WorkspaceOperations)
    const other = await otherTasks.readiness({ agent, feature: 'beta' })
    assert.deepEqual(other.ready, ['beta/01'])
  })
})

test('an archived feature never reaches need_you, even through a surviving run record', async () => {
  await withHome('task-archived-need-you', async (root, tasks, agent) => {
    await writeFeature(root, 'live', [
      { number: '01', execution: 'blocked' },
      { number: '02' },
    ])
    await writeFeature(root, 'gone', [
      { number: '01', execution: 'blocked' },
      { number: '02' },
    ])
    await writeFile(
      join(root, '.scratch', 'gone', '.archive.json'),
      `${JSON.stringify({ archivedAt: '2026-12-22T00:00:00.000Z', archivedBy: 'planning-session' })}\n`,
      'utf8',
    )
    const store = new WorkspaceRunStore()
    await store.run(async (state) => {
      state.runs[workspaceRunStateKey(root, 'gone')] = {
        workspace: root,
        feature: 'gone',
        planningSessionId: 'planning-session',
        status: 'stopped',
        stopReason: 'dispatch-failed',
        stopMessage: 'Task gone/01 could not be prepared.',
        startedAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T00:00:00.000Z',
        maxConcurrent: 1,
        tasks: {},
      }
    })

    const needYou = await tasks.needYou({ agent })
    assert.deepEqual(
      needYou.tasks.map(task => task.id),
      ['live/01', 'authorization:live'],
      'neither the archived ticket / authorization row nor its derived run row is listed',
    )
  })
})

test('a live saturated run surfaces ready pending tickets as waiting on a slot and clears when capacity returns', async () => {
  await withHome('task-slot-wait', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [
      { number: '01', execution: 'running', worker: 'worker-1' },
      { number: '02' },
      { number: '03' },
    ])
    const control = {
      workspace: root,
      feature: 'demo',
      ownerSessionId: 'orchestrator',
      grantId: 'slot-grant',
      hardStop: new AbortController(),
      stopInterrupt: new AbortController(),
      runningWorkers: new Set(['worker-1']),
      taskStops: new Map(),
      taskWorkers: new Map([['demo/01', 'worker-1']]),
    } as ActiveRunControl
    const store = new WorkspaceRunStore()
    const writeRun = async (maxConcurrent: number): Promise<void> => {
      await store.run(async (state) => {
        state.runs[workspaceRunStateKey(root, 'demo')] = {
          workspace: root,
          feature: 'demo',
          planningSessionId: 'planning-session',
          owner: 'orchestrator',
          grantId: 'slot-grant',
          status: 'running',
          startedAt: '2026-12-22T00:00:00.000Z',
          updatedAt: '2026-12-22T00:00:00.000Z',
          maxConcurrent,
          tasks: { 'demo/01': { taskId: 'demo/01', attempts: 1, lastWorker: 'worker-1', execution: 'running' } },
        }
      })
    }
    registerLiveRunControl(control)
    try {
      await writeRun(1)
      const saturated = await tasks.list({ agent, feature: 'demo' })
      const waiting = saturated.tasks.find(task => task.id === 'demo/02')
      assert.ok(waiting)
      assert.equal(waiting.stage, 'waiting')
      assert.deepEqual(waiting.waitingOn, { kind: 'slot', ref: '' })
      assert.equal(waiting.eligibility, 'waiting')
      assert.equal(waiting.ready, false)
      assert.equal(waiting.execution, 'pending', 'the wait is derived, the ticket is not rewritten')
      assert.equal(saturated.tasks.find(task => task.id === 'demo/01')?.stage, 'working')
      assert.equal(saturated.tasks.find(task => task.id === 'demo/03')?.stage, 'waiting')

      const readiness = await tasks.readiness({ agent, feature: 'demo' })
      assert.deepEqual(readiness.ready, [], 'a slot-held ticket is not offered as dispatchable')
      const logical = await tasks.readiness({ agent, feature: 'demo', slotAvailable: true })
      assert.deepEqual(logical.ready, ['demo/02', 'demo/03'],
        'an explicit free-slot fact restores the logical frontier')

      // One slot frees up: the very next read no longer claims a slot wait.
      await writeRun(2)
      const relaxed = await tasks.readiness({ agent, feature: 'demo' })
      const freed = relaxed.tasks.find(task => task.id === 'demo/02')
      assert.ok(freed)
      assert.equal(freed.stage, 'idle')
      assert.equal(freed.waitingOn, undefined)
      assert.equal(freed.ready, true)
      assert.deepEqual(relaxed.ready, ['demo/02', 'demo/03'])
    } finally {
      unregisterLiveRunControl(control)
    }

    // The saturated record is now stale (no live run control): never fake a wait.
    const afterRun = await tasks.list({ agent, feature: 'demo' })
    assert.equal(afterRun.tasks.find(task => task.id === 'demo/02')?.stage, 'idle')
    assert.equal(afterRun.tasks.find(task => task.id === 'demo/02')?.ready, true)

    // An explicit slotAvailable:false still marks the ready pending tickets.
    const supplied = await tasks.list({ agent, feature: 'demo', slotAvailable: false })
    assert.deepEqual(supplied.tasks.find(task => task.id === 'demo/02')?.waitingOn, { kind: 'slot', ref: '' })
  })
})

test('the orchestrator-failure derived row is owned by a human; every other derived row stays with the Domain Lead', async () => {
  await withHome('task-orchestrator-failure-owner', async (root, tasks, agent) => {
    for (const feature of ['failed', 'missing', 'tag', 'decision', 'dispatch']) {
      await writeFeature(root, feature, [])
    }
    await recordOrchestratorFailure({
      workspace: root,
      feature: 'failed',
      kind: 'model-error',
      message: 'the model call failed',
      at: '2026-12-22T00:00:00.000Z',
    })
    await recordOrchestratorFailure({
      workspace: root,
      feature: 'missing',
      kind: 'report-missing',
      message: 'the orchestrator finished without a valid SUPERAGENT_REPORT line',
      at: '2026-12-22T00:00:00.000Z',
    })
    await recordOrchestratorFailure({
      workspace: root,
      feature: 'tag',
      kind: 'contract-tag-missing',
      message: 'the contract repository has no contract tag',
      at: '2026-12-22T00:00:00.000Z',
    })

    const store = new WorkspaceRunStore()
    await store.run(async (state) => {
      state.runs[workspaceRunStateKey(root, 'decision')] = {
        workspace: root,
        feature: 'decision',
        planningSessionId: 'planning-session',
        status: 'needs-decision',
        stopMessage: 'The overall review recorded findings.',
        startedAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T00:00:00.000Z',
        maxConcurrent: 1,
        tasks: {},
      }
      state.runs[workspaceRunStateKey(root, 'dispatch')] = {
        workspace: root,
        feature: 'dispatch',
        planningSessionId: 'planning-session',
        status: 'stopped',
        stopReason: 'dispatch-failed',
        stopMessage: 'Task dispatch/01 could not be prepared: the worktree is not clean.',
        startedAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T00:00:00.000Z',
        maxConcurrent: 1,
        tasks: {},
      }
    })

    const result = await tasks.needYou({ agent })
    const rows = new Map(result.tasks.map(row => [row.id, row]))
    assert.equal(rows.get('orchestrator-failure:failed')?.owner, 'human', 'the real orchestrator failure is in 待你处理')
    assert.equal(rows.get('orchestrator-failure:failed')?.stage, 'person')
    assert.equal(rows.get('orchestrator-failure:failed')?.waitsFor, 'blocked')
    assert.equal(rows.get('orchestrator-report-missing:missing')?.owner, 'domain-lead')
    assert.equal(rows.get('contract-tag-missing:tag')?.owner, 'domain-lead')
    assert.equal(rows.get('run-needs-decision:decision')?.owner, 'domain-lead')
    assert.equal(rows.get('run-dispatch-failed:dispatch')?.owner, 'domain-lead')
    assert.equal(rows.size, 5, 'the fixtures derive exactly the five rows under test')

    const human = await tasks.needYou({ agent, owner: 'human' })
    assert.deepEqual(human.tasks.map(row => row.id), ['orchestrator-failure:failed'])
    const domainLead = await tasks.needYou({ agent, owner: 'domain-lead' })
    assert.deepEqual(
      domainLead.tasks.map(row => row.id).sort(),
      [
        'contract-tag-missing:tag',
        'orchestrator-report-missing:missing',
        'run-dispatch-failed:dispatch',
        'run-needs-decision:decision',
      ],
    )
  })
})


test('the first finalisation names the fixed orchestrator and keeps it for the delegate fallback when no controller exists yet', async () => {
  await withHome('task-draft-fixed-orchestrator', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [{ number: '01', execution: 'draft' }])
    const finalised = await tasks.setExecution({
      agent,
      feature: 'demo',
      task: 'demo/01',
      state: 'pending',
    })
    assert.equal(finalised.changed, true)
    const record = await readFixedOrchestrator(root, 'demo')
    assert.ok(record, 'the first finalisation records the fixed orchestrator')
    assert.equal(record.name, orchestratorSessionName('demo', record.sessionId),
      'the fixed name is derived from its own Session id before any grant exists')
    assert.equal(record.spawnedAt, undefined,
      'with no Portfolio Controller yet, the first delegate materialises the reserved Session')
  })
})

/** Two concrete choices for a ticket escalation, in the shared 07 shape. */
const DECISION_OPTIONS: HumanDecisionOption[] = [
  { id: 'widen-scope', label: '扩大写范围', role: 'act', consequence: '允许改动 src/outside-scope.ts 后重跑。' },
  { id: 'keep-scope', label: '保持原范围', role: 'hold' },
]

/** Three concrete choices for a conversation question, in the shared 07 shape. */
const CONVERSATION_OPTIONS: HumanDecisionOption[] = [
  { id: 'open-repair', label: '另开修复票', role: 'act', consequence: '把集成脚本的修复放进单独的修复票。' },
  { id: 'skip-repair', label: '关闭本需求', role: 'decline' },
  { id: 'hold', label: '先放着', role: 'hold', consequence: '暂不决定，保持现状。' },
]

test('request_human_decision records the four lines, keeps the execution state and survives a restart', async () => {
  await withHome('task-human-decision-record', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [
      { number: '03', execution: 'needs-decision', title: 'Choose the write scope' },
    ])
    const ticketPath = join(root, '.scratch', 'demo', 'issues', '03-task.md')
    const before = await readFile(ticketPath, 'utf8')
    const text = {
      title: 'Choose the write scope',
      decide: 'Allow src/outside-scope.ts?',
      whyNow: 'The ticket stopped because the write scope is too narrow.',
      recommendation: 'Widen the write scope and rerun the ticket.',
      howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
    }
    const result = await tasks.requestHumanDecision({
      agent,
      feature: 'demo',
      task: 'demo/03',
      ...text,
    })
    assert.equal(result.created, true)
    assert.equal(result.versionChanged, true)
    assert.equal(result.changed, true)
    assert.equal(result.decision.task, 'demo/03')
    assert.equal(result.decision.version, 1)
    assert.equal(result.decision.source.kind, 'needs-decision')
    assert.equal(result.decision.source.task, 'demo/03')
    assert.equal(result.sourceKind, 'needs-decision')
    assert.equal(result.decision.details?.execution, 'needs-decision')
    assert.equal(result.decision.details?.file, '.scratch/demo/issues/03-task.md')
    assert.equal(result.task?.execution, 'needs-decision', 'the returned Task view is unchanged')

    const after = await readFile(ticketPath, 'utf8')
    assert.equal(after, before, 'the escalation never rewrites the ticket file')

    // A new store instance reads the same ledger: the record survives a restart.
    const reopened = await new HumanDecisionStore().read()
    const stored = reopened.requests[result.decision.id]
    assert.ok(stored)
    assert.deepEqual(
      {
        title: stored.title,
        decide: stored.decide,
        whyNow: stored.whyNow,
        recommendation: stored.recommendation,
        howToReply: stored.howToReply,
      },
      text,
    )
    assert.equal(Object.hasOwn(stored, 'options'), false,
      'a legacy call without options stores no options key and never fabricates choices')
    assert.equal(Object.hasOwn(stored, 'recommendedOptionId'), false)

    const again = await tasks.requestHumanDecision({ agent, feature: 'demo', task: 'demo/03', ...text })
    assert.equal(again.created, false)
    assert.equal(again.versionChanged, false)
    assert.equal(again.decision.version, 1, 'identical text does not notify again')

    const updated = await tasks.requestHumanDecision({
      agent,
      feature: 'demo',
      task: 'demo/03',
      ...text,
      recommendation: 'Widen the write scope to src/outside-scope.ts and rerun the ticket.',
    })
    assert.equal(updated.decision.id, result.decision.id, 'the stable id survives an update')
    assert.equal(updated.decision.version, 2)
    assert.equal(updated.versionChanged, true)
    assert.equal(updated.task?.execution, 'needs-decision')
  })
})

test('request_human_decision refuses every ticket that is not needs-decision', async () => {
  await withHome('task-human-decision-refuses', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [
      { number: '01', execution: 'pending' },
      { number: '02', execution: 'blocked' },
      { number: '04', execution: 'failed' },
      { number: '05', execution: 'done' },
    ])
    for (const task of ['demo/01', 'demo/02', 'demo/04', 'demo/05']) {
      await assert.rejects(
        () => tasks.requestHumanDecision({
          agent,
          feature: 'demo',
          task,
          title: 'A decision',
          decide: 'Decide this.',
          whyNow: 'It is needed now.',
          recommendation: 'Do the safe thing.',
          howToReply: 'Reply 1 or 2.',
          options: DECISION_OPTIONS,
          recommendedOptionId: 'widen-scope',
        }),
        (error: unknown) => error instanceof TaskOperationError
          && error.code === 'invalid-transition'
          && /only a needs-decision Task can be escalated/u.test(error.message),
        task,
      )
    }
    const state = await new HumanDecisionStore().read()
    assert.deepEqual(state.requests, {}, 'a refused escalation writes no record')
  })
})

test('request_human_decision refuses a caller that is not the bound Domain Lead', async () => {
  await withHome('task-human-decision-unbound', async (_root, tasks, agent) => {
    await assert.rejects(
      () => tasks.requestHumanDecision({
        agent,
        feature: 'demo',
        task: 'demo/03',
        title: 'A decision',
        decide: 'Decide this.',
        whyNow: 'It is needed now.',
        recommendation: 'Do the safe thing.',
        howToReply: 'Reply 1 or 2.',
        options: DECISION_OPTIONS,
        recommendedOptionId: 'widen-scope',
      }),
      /not-main-session/u,
    )
    await assert.rejects(
      () => tasks.requestHumanDecision({
        agent,
        feature: 'demo',
        topic: 'open-repair-ticket',
        title: 'A decision',
        decide: 'Decide this.',
        whyNow: 'It is needed now.',
        recommendation: 'Do the safe thing.',
        howToReply: 'Reply 1 or 2.',
        options: CONVERSATION_OPTIONS,
        recommendedOptionId: 'open-repair',
      }),
      /not-main-session/u,
      'a conversation question is refused for a caller that is not the bound Domain Lead, too',
    )
  }, { bindingError: 'not-main-session: Workspace is bound to Domain Lead session-other, not this session.' })
})

test('request_human_decision records a conversation question without a ticket and survives a restart', async () => {
  await withHome('task-human-decision-conversation', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [{ number: '01', execution: 'done', title: 'Delivered work' }])
    const ticketPath = join(root, '.scratch', 'demo', 'issues', '01-task.md')
    const before = await readFile(ticketPath, 'utf8')
    const text = {
      topic: 'open-repair-ticket',
      title: 'Open a separate repair ticket?',
      decide: 'Should this acceptance fix become its own repair ticket?',
      whyNow: 'The repair would touch the integration script, outside this feature.',
      recommendation: 'Open one repair ticket and keep this feature closed.',
      howToReply: 'Reply 1 to open it / 2 to skip it / 3 to hold.',
      detail: 'The repair touches the integration script.',
    }
    const result = await tasks.requestHumanDecision({ agent, feature: 'demo', ...text })
    assert.equal(result.sourceKind, 'conversation')
    assert.equal(result.task, undefined, 'a conversation question returns no Task view')
    assert.equal(result.created, true)
    assert.equal(result.decision.task, undefined, 'no ticket is attached')
    assert.equal(result.decision.topic, 'open-repair-ticket')
    assert.deepEqual(result.decision.source, { kind: 'conversation', topic: 'open-repair-ticket' })
    assert.equal(result.decision.details?.note, text.detail)
    assert.equal(await readFile(ticketPath, 'utf8'), before, 'the existing ticket file is untouched')

    // A new store instance reads the same ledger: the question survives a restart.
    const reopened = await new HumanDecisionStore().read()
    const stored = reopened.requests[result.decision.id]
    assert.ok(stored)
    assert.equal(stored.topic, 'open-repair-ticket')
    assert.equal(stored.title, text.title)
    assert.equal(stored.details?.note, text.detail)

    const again = await tasks.requestHumanDecision({ agent, feature: 'demo', ...text })
    assert.equal(again.created, false)
    assert.equal(again.decision.version, 1, 'identical text does not notify again')

    const updated = await tasks.requestHumanDecision({
      agent,
      feature: 'demo',
      ...text,
      recommendation: 'Open two repair tickets, one per failing check.',
    })
    assert.equal(updated.decision.id, result.decision.id, 'the same topic updates the same request')
    assert.equal(updated.decision.version, 2)
    assert.equal(updated.sourceKind, 'conversation')
  })
})

test('request_human_decision needs exactly one identity and a real feature for a conversation question', async () => {
  await withHome('task-human-decision-identity', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [{ number: '01', execution: 'done' }])
    const text = {
      title: 'A decision',
      decide: 'Decide this.',
      whyNow: 'It is needed now.',
      recommendation: 'Do the safe thing.',
      howToReply: 'Reply 1 or 2.',
      options: DECISION_OPTIONS,
      recommendedOptionId: 'widen-scope',
    }
    await assert.rejects(
      () => tasks.requestHumanDecision({ agent, feature: 'demo', ...text }),
      (error: unknown) => error instanceof TaskOperationError
        && error.code === 'invalid-request'
        && /or a conversation topic/u.test(error.message),
    )
    await assert.rejects(
      () => tasks.requestHumanDecision({
        agent,
        feature: 'demo',
        task: 'demo/01',
        topic: 'open-repair-ticket',
        ...text,
      }),
      (error: unknown) => error instanceof TaskOperationError
        && error.code === 'invalid-request'
        && /not both/u.test(error.message),
    )
    await assert.rejects(
      () => tasks.requestHumanDecision({
        agent,
        feature: 'missing-feature',
        topic: 'open-repair-ticket',
        ...text,
      }),
      (error: unknown) => error instanceof TaskOperationError && error.code === 'feature-not-found',
      'a question under a feature the observer never walks would never reach Feishu',
    )
    assert.deepEqual((await new HumanDecisionStore().read()).requests, {})
  })
})

test('request_human_decision requires a title and all four non-empty lines', async () => {
  await withHome('task-human-decision-fields', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [{ number: '03', execution: 'needs-decision' }])
    for (const field of ['title', 'decide', 'whyNow', 'recommendation', 'howToReply'] as const) {
      await assert.rejects(
        () => tasks.requestHumanDecision({
          agent,
          feature: 'demo',
          task: 'demo/03',
          title: 'A decision',
          decide: 'Decide this.',
          whyNow: 'It is needed now.',
          recommendation: 'Do the safe thing.',
          howToReply: 'Reply 1 or 2.',
          options: DECISION_OPTIONS,
          recommendedOptionId: 'widen-scope',
          [field]: '   ',
        }),
        (error: unknown) => error instanceof TaskOperationError
          && error.code === 'invalid-request'
          && new RegExp(`${field}`, 'u').test(error.message),
        field,
      )
    }
    assert.deepEqual((await new HumanDecisionStore().read()).requests, {})
  })
})

test('request_human_decision persists options and recommendation for a ticket, and only selection changes bump the version', async () => {
  await withHome('task-human-decision-options-ticket', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [
      { number: '03', execution: 'needs-decision', title: 'Choose the write scope' },
    ])
    const ticketPath = join(root, '.scratch', 'demo', 'issues', '03-task.md')
    const before = await readFile(ticketPath, 'utf8')
    const text = {
      title: 'Widen the write scope for demo/03?',
      decide: 'Allow src/outside-scope.ts?',
      whyNow: 'The ticket stopped because the write scope is too narrow.',
      recommendation: 'Widen the write scope and rerun the ticket.',
      howToReply: 'Reply 1 to widen it / 2 to keep it / 3 to hold.',
    }
    const first = await tasks.requestHumanDecision({
      agent,
      feature: 'demo',
      task: 'demo/03',
      ...text,
      options: DECISION_OPTIONS,
      recommendedOptionId: 'widen-scope',
    })
    assert.equal(first.created, true)
    assert.equal(first.versionChanged, true)
    assert.equal(first.changed, true)
    assert.equal(first.decision.version, 1)
    assert.deepEqual(first.decision.options, DECISION_OPTIONS)
    assert.equal(first.decision.recommendedOptionId, 'widen-scope')
    assert.equal(first.sourceKind, 'needs-decision')
    assert.equal(first.decision.source.kind, 'needs-decision')
    assert.equal(first.task?.execution, 'needs-decision', 'options never change the execution state')
    assert.equal(await readFile(ticketPath, 'utf8'), before, 'options are never written into the ticket file')

    // A fresh store reads the saved selection back: it survives a restart.
    const reopened = await new HumanDecisionStore().read()
    const stored = reopened.requests[first.decision.id]
    assert.ok(stored)
    assert.deepEqual(stored.options, DECISION_OPTIONS)
    assert.equal(stored.recommendedOptionId, 'widen-scope')
    assert.equal(stored.title, text.title)
    assert.equal(stored.howToReply, text.howToReply)

    const same = await tasks.requestHumanDecision({
      agent,
      feature: 'demo',
      task: 'demo/03',
      ...text,
      options: DECISION_OPTIONS,
      recommendedOptionId: 'widen-scope',
    })
    assert.equal(same.created, false)
    assert.equal(same.versionChanged, false)
    assert.equal(same.changed, false)
    assert.equal(same.decision.version, 1, 'identical options and recommendation do not notify again')

    // Refreshing only audit/detail data keeps the version: nothing is re-sent.
    const audited = await tasks.requestHumanDecision({
      agent,
      feature: 'demo',
      task: 'demo/03',
      ...text,
      options: DECISION_OPTIONS,
      recommendedOptionId: 'widen-scope',
      detail: '只进详情的补充说明',
    })
    assert.equal(audited.decision.version, 1)
    assert.equal(audited.versionChanged, false)
    assert.equal(audited.changed, true)
    assert.deepEqual(audited.decision.options, DECISION_OPTIONS)
    assert.equal(audited.decision.recommendedOptionId, 'widen-scope')

    // Moving only the recommendation bumps the version.
    const moved = await tasks.requestHumanDecision({
      agent,
      feature: 'demo',
      task: 'demo/03',
      ...text,
      options: DECISION_OPTIONS,
      recommendedOptionId: 'keep-scope',
    })
    assert.equal(moved.decision.id, first.decision.id, 'the stable id survives an options change')
    assert.equal(moved.decision.version, 2)
    assert.equal(moved.versionChanged, true)
    assert.equal(moved.decision.recommendedOptionId, 'keep-scope')
    assert.deepEqual(moved.decision.options, DECISION_OPTIONS)

    // Changing a label or consequence bumps the version again.
    const revised: HumanDecisionOption[] = [
      {
        ...DECISION_OPTIONS[0]!,
        label: '扩大这张票的写范围',
        consequence: '允许改动 src/outside-scope.ts 后重跑一次。',
      },
      DECISION_OPTIONS[1]!,
    ]
    const relabeled = await tasks.requestHumanDecision({
      agent,
      feature: 'demo',
      task: 'demo/03',
      ...text,
      options: revised,
      recommendedOptionId: 'keep-scope',
    })
    assert.equal(relabeled.decision.version, 3)
    assert.equal(relabeled.versionChanged, true)
    assert.deepEqual(relabeled.decision.options, revised)
    assert.equal(relabeled.task?.execution, 'needs-decision')

    // A third option is accepted and removing the recommendation is a change too.
    const three: HumanDecisionOption[] = [
      revised[0]!,
      revised[1]!,
      { id: 'decline-scope', label: '暂不扩大', role: 'decline' },
    ]
    const widened = await tasks.requestHumanDecision({
      agent,
      feature: 'demo',
      task: 'demo/03',
      ...text,
      options: three,
    })
    assert.equal(widened.decision.version, 4)
    assert.equal(widened.versionChanged, true)
    assert.deepEqual(widened.decision.options, three)
    assert.equal(Object.hasOwn(widened.decision, 'recommendedOptionId'), false,
      'omitting the recommendation stores no recommended id')
    const storedAfter = (await new HumanDecisionStore().read()).requests[first.decision.id]
    assert.ok(storedAfter)
    assert.deepEqual(storedAfter.options, three)
    assert.equal(Object.hasOwn(storedAfter, 'recommendedOptionId'), false)
    assert.equal(storedAfter.version, 4)
  })
})

test('request_human_decision persists two or three options and the recommendation for a conversation question', async () => {
  await withHome('task-human-decision-options-conversation', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [{ number: '01', execution: 'done', title: 'Delivered work' }])
    const text = {
      topic: 'open-repair-ticket',
      title: 'Open a separate repair ticket?',
      decide: 'Should this acceptance fix become its own repair ticket?',
      whyNow: 'The repair would touch the integration script, outside this feature.',
      recommendation: 'Open one repair ticket and keep this feature closed.',
      howToReply: 'Reply 1 to open it / 2 to skip it / 3 to hold.',
      detail: 'The repair touches the integration script.',
    }
    const first = await tasks.requestHumanDecision({
      agent,
      feature: 'demo',
      ...text,
      options: CONVERSATION_OPTIONS,
      recommendedOptionId: 'open-repair',
    })
    assert.equal(first.sourceKind, 'conversation')
    assert.equal(first.task, undefined, 'a conversation question returns no Task view')
    assert.equal(first.created, true)
    assert.equal(first.versionChanged, true)
    assert.equal(first.decision.version, 1)
    assert.equal(first.decision.topic, 'open-repair-ticket')
    assert.deepEqual(first.decision.options, CONVERSATION_OPTIONS, 'all three options are returned')
    assert.equal(first.decision.recommendedOptionId, 'open-repair')
    assert.equal(first.decision.details?.note, text.detail)

    // A fresh store reads the saved selection back: it survives a restart.
    const reopened = await new HumanDecisionStore().read()
    const stored = reopened.requests[first.decision.id]
    assert.ok(stored)
    assert.deepEqual(stored.options, CONVERSATION_OPTIONS)
    assert.equal(stored.recommendedOptionId, 'open-repair')
    assert.equal(stored.decide, text.decide)
    assert.equal(stored.details?.note, text.detail)

    const same = await tasks.requestHumanDecision({
      agent,
      feature: 'demo',
      ...text,
      options: CONVERSATION_OPTIONS,
      recommendedOptionId: 'open-repair',
    })
    assert.equal(same.created, false)
    assert.equal(same.versionChanged, false)
    assert.equal(same.decision.version, 1, 'identical options do not notify again')

    // Moving only the recommendation bumps the same conversation request.
    const moved = await tasks.requestHumanDecision({
      agent,
      feature: 'demo',
      ...text,
      options: CONVERSATION_OPTIONS,
      recommendedOptionId: 'hold',
    })
    assert.equal(moved.decision.id, first.decision.id, 'the same topic updates the same request')
    assert.equal(moved.decision.version, 2)
    assert.equal(moved.versionChanged, true)
    assert.equal(moved.decision.recommendedOptionId, 'hold')

    // Changing one consequence bumps it again; the two-option form is accepted.
    const revised: HumanDecisionOption[] = [
      { ...CONVERSATION_OPTIONS[0]!, consequence: '把集成脚本的修复放进单独的修复票并重跑一次。' },
      CONVERSATION_OPTIONS[2]!,
    ]
    const changed = await tasks.requestHumanDecision({
      agent,
      feature: 'demo',
      ...text,
      options: revised,
      recommendedOptionId: 'hold',
    })
    assert.equal(changed.decision.version, 3)
    assert.equal(changed.versionChanged, true)
    assert.deepEqual(changed.decision.options, revised)
    assert.equal(changed.sourceKind, 'conversation')
    const storedAfter = (await new HumanDecisionStore().read()).requests[first.decision.id]
    assert.ok(storedAfter)
    assert.deepEqual(storedAfter.options, revised)
    assert.equal(storedAfter.recommendedOptionId, 'hold')
    assert.equal(storedAfter.version, 3)
  })
})

test('request_human_decision refuses invalid options through the shared 07 validation for both entries without writing', async () => {
  await withHome('task-human-decision-options-invalid', async (root, tasks, agent) => {
    await writeFeature(root, 'demo', [{ number: '03', execution: 'needs-decision' }])
    interface InvalidCase {
      name: string
      options?: unknown
      recommendedOptionId?: unknown
      pattern: RegExp
    }
    const oneOption: HumanDecisionOption[] = [DECISION_OPTIONS[0]!]
    const fourOptions: HumanDecisionOption[] = [
      ...CONVERSATION_OPTIONS,
      { id: 'extra', label: '再多一个', role: 'hold' },
    ]
    const duplicateId: HumanDecisionOption[] = [
      DECISION_OPTIONS[0]!,
      { ...DECISION_OPTIONS[1]!, id: 'widen-scope' },
    ]
    const duplicateRole: HumanDecisionOption[] = [
      DECISION_OPTIONS[0]!,
      { ...DECISION_OPTIONS[1]!, role: 'act' },
    ]
    const invalidRole = [
      DECISION_OPTIONS[0]!,
      { ...DECISION_OPTIONS[1]!, role: 'approve' },
    ]
    const blankLabel: HumanDecisionOption[] = [
      DECISION_OPTIONS[0]!,
      { ...DECISION_OPTIONS[1]!, label: '   ' },
    ]
    const cases: InvalidCase[] = [
      { name: 'one option', options: oneOption, pattern: /between 2 and 3 options; got 1/u },
      { name: 'four options', options: fourOptions, pattern: /between 2 and 3 options; got 4/u },
      { name: 'non-array options', options: 'widen-scope', pattern: /must be an array/u },
      { name: 'duplicate option id', options: duplicateId, pattern: /cannot repeat option id/u },
      { name: 'duplicate role', options: duplicateRole, pattern: /role "act" at most once/u },
      { name: 'invalid role', options: invalidRole, pattern: /option role must be one of/u },
      { name: 'blank label', options: blankLabel, pattern: /non-empty options\[1\]\.label/u },
      {
        name: 'recommendation outside options',
        options: DECISION_OPTIONS,
        recommendedOptionId: 'missing-option',
        pattern: /not one of the request's options/u,
      },
      {
        name: 'recommendation without options',
        recommendedOptionId: 'widen-scope',
        pattern: /recommendation requires options/u,
      },
    ]
    const text = {
      title: 'A decision',
      decide: 'Decide this.',
      whyNow: 'It is needed now.',
      recommendation: 'Do the safe thing.',
      howToReply: 'Reply 1 or 2.',
    }
    for (const entry of [
      { name: 'ticket', identity: { task: 'demo/03' } },
      { name: 'conversation', identity: { topic: 'open-repair-ticket' } },
    ] as const) {
      for (const candidate of cases) {
        await assert.rejects(
          () => tasks.requestHumanDecision({
            agent,
            feature: 'demo',
            ...entry.identity,
            ...text,
            ...(candidate.options === undefined
              ? {}
              : { options: candidate.options as readonly HumanDecisionOption[] }),
            ...(candidate.recommendedOptionId === undefined
              ? {}
              : { recommendedOptionId: candidate.recommendedOptionId as string }),
          }),
          (error: unknown) => {
            assert.ok(error instanceof HumanDecisionError, `${entry.name}/${candidate.name}: shared 07 error`)
            assert.equal(error.code, 'invalid-request')
            assert.match(error.message, candidate.pattern)
            return true
          },
          `${entry.name}: ${candidate.name}`,
        )
      }
    }
    assert.deepEqual((await new HumanDecisionStore().read()).requests, {},
      'a refused invalid selection writes nothing for either entry')
  })
})

/* -------------------------------------------------------------------------- */
/* The authorization decision the notification observer reads                  */
/* (human-friendly-notifications/05)                                           */
/* -------------------------------------------------------------------------- */

/** Every character string a person would read in one authorization request. */
function authorizationMessage(request: {
  title: string
  decide: string
  whyNow: string
  recommendation: string
  howToReply: string
}): string {
  return [request.title, request.decide, request.whyNow, request.recommendation, request.howToReply].join('\n')
}

test('a ready feature without authorization yields the system-written decision and writes it exactly once', async () => {
  await withHome('task-authorization-decision', async (root, tasks) => {
    await writeFeature(root, 'demo', [{ number: '01', title: 'Ready ticket' }])
    const ticketFile = join(root, '.scratch', 'demo', 'issues', '01-task.md')
    const before = await readFile(ticketFile, 'utf8')

    const decision = await tasks.authorizationDecision({ workspace: root, feature: 'demo' })
    assert.equal(decision.workspace, root)
    assert.equal(decision.feature, 'demo')
    assert.equal(decision.needed, true)
    assert.equal(decision.reason, 'needs-authorization')
    const request = decision.request
    assert.ok(request, 'a needed authorization carries the system-written request')
    assert.equal(request.source.kind, 'authorization')
    assert.equal(request.task, 'authorization')
    assert.deepEqual(request.details?.scope, ['demo/01'])
    assert.deepEqual(
      [request.id.startsWith('hd-'), request.version],
      [true, 1],
    )

    // The card is generated from the real feature and the TaskView title: the
    // first work is in the heading, and the feature, ticket title and count are
    // directly visible without opening "see details". Ticket ids, paths, Worker
    // and other internal names still stay off it.
    assert.equal(request.title, '“Ready ticket” needs a run — authorize?')
    assert.equal(
      request.decide,
      'Requirement “demo” has 1 piece of ready work that needs your authorization for this one run: “Ready ticket”. Authorize it now?',
    )
    assert.equal(request.whyNow, 'Requirement “demo” has no run authorization yet, so I cannot start.')
    assert.equal(request.recommendation, 'My recommendation: authorize this one run so the listed ready work starts.')
    assert.match(request.howToReply, /"Act on the suggestion" to authorize this one run and start the listed ready work/u)
    assert.match(request.howToReply, /"I have another idea" and nothing is authorized yet/u)
    assert.match(request.howToReply, /"Leave it for now" and nothing runs yet, keeping the current state/u)
    assert.match(request.howToReply, /"See details" for the full list/u)
    const message = authorizationMessage(request)
    assert.equal(message.includes('demo'), true, 'the feature is directly visible on the card')
    assert.equal(message.includes('Ready ticket'), true, 'the ready ticket title is directly visible on the card')
    for (const technical of ['demo/01', '.scratch', '01-task', 'worker', 'feishu', 'lark', 'superagent_', 'session:', '/issues']) {
      assert.equal(message.toLowerCase().includes(technical.toLowerCase()), false, `${technical} stays off the card`)
    }
    assert.equal(Array.from(request.title).length <= HUMAN_DECISION_TITLE_LIMIT, true)
    for (const line of [request.decide, request.whyNow, request.recommendation, request.howToReply]) {
      assert.equal(Array.from(line).length <= HUMAN_DECISION_LINE_LIMIT, true)
    }

    // The record is durable; the second read keeps the id and version, so the
    // notification dedupe suppresses a repeat.
    const stored = await new HumanDecisionStore().read()
    assert.deepEqual(stored.requests[request.id], request)
    const again = await tasks.authorizationDecision({ workspace: root, feature: 'demo' })
    assert.equal(again.needed, true)
    assert.equal(again.request?.id, request.id)
    assert.equal(again.request?.version, 1)

    // Reading or writing the decision never changes the ticket.
    assert.equal(await readFile(ticketFile, 'utf8'), before)
  })
})

test('the authorization decision names several ready tickets, lists at most three and keeps every id in the detail scope', async () => {
  await withHome('task-authorization-multiple', async (root, tasks) => {
    const titles = ['First ready work', 'Second ready work', 'Third ready work', 'Fourth ready work', 'Fifth ready work']
    await writeFeature(root, 'demo', titles.map((title, index) => ({
      number: String(index + 1).padStart(2, '0'),
      title,
    })))

    const decision = await tasks.authorizationDecision({ workspace: root, feature: 'demo' })
    const request = decision.request
    assert.ok(request)
    assert.equal(request.title, '“First ready work” needs a run — authorize?')
    assert.match(request.decide, /Requirement “demo” has 5 pieces of ready work/u, 'the total count is visible')
    assert.match(request.decide, /here are the first 3:/u)
    for (const title of titles.slice(0, 3)) {
      assert.equal(request.decide.includes(`“${title}”`), true, `${title} is listed`)
    }
    for (const title of titles.slice(3)) {
      assert.equal(authorizationMessage(request).includes(title), false, `${title} stays in see-details`)
    }
    assert.match(request.decide, /The full list is under “See details”/u)
    assert.deepEqual(request.details?.scope, ['demo/01', 'demo/02', 'demo/03', 'demo/04', 'demo/05'],
      'the detail scope still carries every ready ticket id')
    for (const title of titles) {
      assert.equal(authorizationMessage(request).includes(`demo/${title}`), false)
    }
    assert.equal(request.version, 1)
    const again = await tasks.authorizationDecision({ workspace: root, feature: 'demo' })
    assert.equal(again.request?.version, 1, 'the same titles produce the same text and keep the version')
  })
})

test('the authorization decision truncates long TaskView titles to the card limits without losing the ask or the button consequences', async () => {
  await withHome('task-authorization-long-title', async (root, tasks) => {
    const longTitle = `A very long ready-ticket title about ${'concrete work '.repeat(8)}`.trim()
    const longSecond = `Another oversized title ${'that keeps going '.repeat(8)}`.trim()
    await writeFeature(root, 'demo', [
      { number: '01', title: longTitle },
      { number: '02', title: longSecond },
    ])

    const decision = await tasks.authorizationDecision({ workspace: root, feature: 'demo' })
    const request = decision.request
    assert.ok(request)
    const clip = (value: string): string => `${Array.from(value).slice(0, AUTHORIZATION_WORK_TITLE_LIMIT - 1).join('')}…`
    const clippedFirst = clip(longTitle)
    const clippedSecond = clip(longSecond)
    assert.equal(request.title, `“${clippedFirst}” needs a run — authorize?`)
    assert.equal(Array.from(request.title).length <= HUMAN_DECISION_TITLE_LIMIT, true)
    assert.match(request.title, /authorize\?$/u, 'the title still asks whether to authorize')
    assert.equal(request.decide.includes(clippedFirst), true)
    assert.equal(request.decide.includes(clippedSecond), true)
    for (const line of [request.decide, request.whyNow, request.recommendation, request.howToReply]) {
      assert.equal(Array.from(line).length <= HUMAN_DECISION_LINE_LIMIT, true, 'every line fits its limit')
      assert.equal(line.includes('\n'), false)
    }
    const message = authorizationMessage(request)
    assert.equal(message.includes(longTitle), false, 'the raw oversized title is not emitted')
    assert.equal(message.includes(longSecond), false, 'the raw oversized title is not emitted')
    assert.match(request.recommendation, /authorize this one run so the listed ready work starts/u)
    assert.match(request.howToReply, /"Act on the suggestion" to authorize this one run and start the listed ready work/u)
    assert.match(request.howToReply, /"I have another idea" and nothing is authorized yet/u)
    assert.match(request.howToReply, /"Leave it for now" and nothing runs yet, keeping the current state/u)
    assert.match(request.howToReply, /"See details" for the full list/u)
    assert.deepEqual(request.details?.scope, ['demo/01', 'demo/02'])
  })
})

test('an effective authorization, a revoked one or a feature that needs no run yields no decision', async () => {
  await withHome('task-authorization-gates', async (root, tasks) => {
    await writeFeature(root, 'demo', [{ number: '01', title: 'Ready ticket' }])

    const { PortfolioRunAuthorityStore, grantPortfolioRunAuthority, revokePortfolioRunAuthority } =
      await import('../src/portfolio-run-authority.js')
    await new PortfolioRunAuthorityStore().run(async (state) => {
      grantPortfolioRunAuthority(state, {
        scope: { kind: 'selected', items: [{ workspace: root, feature: 'demo' }] },
        grantedBy: 'human',
      })
    })
    const covered = await tasks.authorizationDecision({ workspace: root, feature: 'demo' })
    assert.deepEqual([covered.needed, covered.reason], [false, 'covered'])
    assert.equal(covered.request, undefined, 'an authorized feature has nothing to ask')

    await new PortfolioRunAuthorityStore().run(async (state) => {
      revokePortfolioRunAuthority(state, { revokedBy: 'human' })
    })
    const revoked = await tasks.authorizationDecision({ workspace: root, feature: 'demo' })
    assert.deepEqual([revoked.needed, revoked.reason], [false, 'revoked'],
      'a person who said no is never asked again')

    // A pending batch item for a fresh pair covers it exactly like the
    // authority does (the revoked authority above still governs the first).
    await writeFeature(root, 'second', [{ number: '01' }])
    const { BatchStore, createBatchRecord } = await import('../src/batch-authorization.js')
    const batch = createBatchRecord({
      authorizedBy: 'controller-session',
      invocationSeq: 1,
      items: [{ workspace: root, feature: 'second' }],
    })
    await new BatchStore().run(async (state) => {
      state.batches[batch.id] = batch
    })
    const batched = await tasks.authorizationDecision({ workspace: root, feature: 'second' })
    assert.deepEqual([batched.needed, batched.reason], [false, 'covered'])

    // An issued run grant covers it too.
    await writeFeature(root, 'third', [{ number: '01' }])
    const { RunGrantStore, issueRunGrant } = await import('../src/run-grant.js')
    await new RunGrantStore().run(async (state) => {
      const outcome = issueRunGrant(state, {
        workspace: root,
        feature: 'third',
        authorizedBy: 'controller-session',
      })
      assert.equal(outcome.ok, true)
    })
    const granted = await tasks.authorizationDecision({ workspace: root, feature: 'third' })
    assert.deepEqual([granted.needed, granted.reason], [false, 'covered'])

    // Nothing is written for a covered / revoked feature.
    const stored = await new HumanDecisionStore().read()
    assert.deepEqual(stored.requests, {})
  })
})

test('a feature with no run need or no spec produces no authorization decision', async () => {
  await withHome('task-authorization-none', async (root, tasks) => {
    // Every ticket is done: the feature needs no run.
    await writeFeature(root, 'demo', [{ number: '01', execution: 'done' }])
    const done = await tasks.authorizationDecision({ workspace: root, feature: 'demo' })
    assert.deepEqual([done.needed, done.reason], [false, 'no-run-needed'])

    // A pending ticket without the spec.md the controller's run checks require.
    await writeFeature(root, 'demo', [{ number: '02' }])
    await rm(join(root, '.scratch', 'demo', 'spec.md'))
    const noSpec = await tasks.authorizationDecision({ workspace: root, feature: 'demo' })
    assert.deepEqual([noSpec.needed, noSpec.reason], [false, 'no-spec'])

    // An unknown feature is simply not an authorization row.
    const missing = await tasks.authorizationDecision({ workspace: root, feature: 'absent' })
    assert.deepEqual([missing.needed, missing.reason], [false, 'no-run-needed'])

    // An archived feature is cold storage: the row producer skips it, so the
    // notification source must skip it too (a legacy marker-only archive still
    // has its live ticket files).
    const { writeFeatureArchiveMarker } = await import('../src/feature-archive.js')
    await writeFeature(root, 'wrapped', [{ number: '01' }])
    await writeFeatureArchiveMarker(root, 'wrapped', { archivedBy: 'planning-session' })
    const archived = await tasks.authorizationDecision({ workspace: root, feature: 'wrapped' })
    assert.deepEqual([archived.needed, archived.reason], [false, 'no-run-needed'])

    assert.deepEqual((await new HumanDecisionStore().read()).requests, {},
      'no request is written for a feature that needs no authorization')
  })
})

test('the authorization decision refuses an empty explicit workspace and unreadable coverage records', async () => {
  await withHome('task-authorization-invalid', async (root, tasks) => {
    await writeFeature(root, 'demo', [{ number: '01' }])
    await assert.rejects(
      () => tasks.authorizationDecision({ workspace: '   ', feature: 'demo' }),
      (error: unknown) => error instanceof TaskOperationError && error.code === 'invalid-request',
    )

    // A corrupt run-authority record makes the coverage question unanswerable:
    // the gate fails closed instead of inventing a decision (and writes nothing).
    const { portfolioRunAuthorityStatePath } = await import('../src/portfolio-run-authority.js')
    const authorityFile = portfolioRunAuthorityStatePath()
    await mkdir(join(authorityFile, '..'), { recursive: true })
    await writeFile(authorityFile, '{ not json', 'utf8')
    const unreadable = await tasks.authorizationDecision({ workspace: root, feature: 'demo' })
    assert.deepEqual([unreadable.needed, unreadable.reason], [false, 'state-unreadable'])
    assert.deepEqual((await new HumanDecisionStore().read()).requests, {})
  })
})
