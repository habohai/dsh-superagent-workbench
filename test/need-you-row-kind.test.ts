import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createTaskOperations } from '../src/task-operations.js'
import type { TaskOperations } from '../src/task-operations.js'
import type { WorkspaceOperations } from '../src/workspace-operations.js'
import { needYouRowHint, needYouTicketKind } from '../src/task-stage.js'
import { WorkspaceRunStore, workspaceRunStateKey } from '../src/workspace-run.js'
import {
  createPortfolioControllerOperations,
  portfolioControllerScopes,
} from '../src/portfolio-controller.js'

/** A person-stage ticket with no dependencies. */
function ticket(number: string, title: string, execution: string): string {
  return `# ${number}: ${title}\n\n`
    + '**What to build:** Exercise the derived need-you row.\n\n'
    + '**Blocked by:** None (can start immediately)\n\n'
    + '**Status:** ready-for-agent\n\n'
    + `**Execution:** ${execution}\n`
}

interface Fixture {
  root: string
  ctx: Context
  operations: TaskOperations
  agent: Agent
  controllerAgent: Agent
  cleanup(): Promise<void>
}

/**
 * A bound Domain Lead fixture over a temporary Workspace and DSH home. The
 * Workspace binding accepts an explicit root so the controller-style reads can
 * address one Workspace without a cwd.
 */
async function fixture(label: string, language: 'en' | 'zh' = 'en'): Promise<Fixture> {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), `${label}-`))
  const root = join(home, 'workspace')
  await mkdir(join(root, '.scratch'), { recursive: true })
  process.env.DSH_HOME = home
  const ctx = {
    logger: { warn() {} },
    reflect: {
      get(name: string) {
        if (name !== 'settings') return undefined
        return {
          describe: () => [
            { ns: 'locale', value: { preference: language === 'zh' ? 'zh-CN' : 'en-US' } },
          ],
        }
      },
    },
  } as unknown as Context
  const workspace = {
    async requireBoundMain(input: { workspace?: string }) {
      return { workspace: { root: input.workspace ?? root } }
    },
  } as unknown as WorkspaceOperations
  const agent = {
    id: 'planning-session',
    session: { header: { id: 'planning-session', origin: 'normal' } },
  } as unknown as Agent
  const controllerAgent = {
    id: 'controller-session',
    session: { header: { id: 'controller-session', origin: 'normal' } },
  } as unknown as Agent
  return {
    root,
    ctx,
    operations: createTaskOperations(ctx, workspace),
    agent,
    controllerAgent,
    async cleanup() {
      portfolioControllerScopes.clear()
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      await rm(home, { recursive: true, force: true })
    },
  }
}

async function writeTicket(
  root: string,
  feature: string,
  number: string,
  title: string,
  execution: string,
): Promise<void> {
  const issues = join(root, '.scratch', feature, 'issues')
  await mkdir(issues, { recursive: true })
  await writeFile(join(issues, `${number}-${title.toLowerCase().replace(/\s+/gu, '-')}.md`), ticket(number, title, execution), 'utf8')
}

test('need-you ticket rows carry rowKind ticket and per-kind Host guidance', async () => {
  const f = await fixture('need-you-row-kind-tickets')
  try {
    await writeTicket(f.root, 'demo', '01', 'Blocked ticket', 'blocked')
    await writeTicket(f.root, 'demo', '02', 'Decision ticket', 'needs-decision')
    await writeTicket(f.root, 'demo', '03', 'Failed ticket', 'failed')

    const result = await f.operations.needYou({ agent: f.agent, workspace: f.root })
    const rows = new Map(result.tasks.map(row => [row.id, row]))
    assert.deepEqual([...rows.keys()].sort(), ['demo/01', 'demo/02', 'demo/03'])
    for (const row of result.tasks) {
      assert.equal(row.rowKind, 'ticket', `${row.id}: a real ticket is a ticket row`)
      assert.equal(row.hint, needYouRowHint(needYouTicketKind(row)), `${row.id}: Host hint follows the row kind`)
      assert.notEqual(row.hint.trim(), '', `${row.id}: the hint is readable guidance`)
    }
    assert.equal(rows.get('demo/01')?.hint, 'Resolve it, or change the ticket and rerun.')
    assert.equal(
      rows.get('demo/02')?.hint,
      'Answer in this conversation; the ticket returns to pending after the answer.',
    )
    assert.equal(rows.get('demo/03')?.hint, 'Fix the failure, or change the ticket and rerun.')
  } finally {
    await f.cleanup()
  }
})

test('the Host hint follows a Chinese Host language', async () => {
  const f = await fixture('need-you-row-kind-zh', 'zh')
  try {
    await writeTicket(f.root, 'demo', '01', 'Blocked ticket', 'blocked')
    const result = await f.operations.needYou({ agent: f.agent, workspace: f.root })
    assert.equal(result.tasks[0]?.rowKind, 'ticket')
    assert.equal(result.tasks[0]?.hint, '处置（resolve），或改票后重跑。')
  } finally {
    await f.cleanup()
  }
})

test('derived run rows carry rowKind derived and the derived guidance', async () => {
  const f = await fixture('need-you-row-kind-derived')
  try {
    // The features only need a .scratch directory: their rows are derived from
    // the run record, never from a ticket.
    await mkdir(join(f.root, '.scratch', 'alpha'), { recursive: true })
    await mkdir(join(f.root, '.scratch', 'beta'), { recursive: true })
    const store = new WorkspaceRunStore()
    await store.run(async (state) => {
      state.runs[workspaceRunStateKey(f.root, 'alpha')] = {
        workspace: f.root,
        feature: 'alpha',
        planningSessionId: 'planning-session',
        status: 'stopped',
        stopReason: 'dispatch-failed',
        stopMessage: 'Task alpha/01 could not be prepared: not clean: README.md',
        startedAt: '2026-12-21T00:00:00.000Z',
        updatedAt: '2026-12-21T00:00:00.000Z',
        maxConcurrent: 1,
        tasks: {},
      }
      state.runs[workspaceRunStateKey(f.root, 'beta')] = {
        workspace: f.root,
        feature: 'beta',
        planningSessionId: 'planning-session',
        status: 'needs-decision',
        stopMessage: 'The overall review recorded findings.',
        startedAt: '2026-12-21T00:00:00.000Z',
        updatedAt: '2026-12-21T00:00:00.000Z',
        maxConcurrent: 1,
        tasks: {},
      }
    })

    const result = await f.operations.needYou({ agent: f.agent, workspace: f.root })
    const rows = new Map(result.tasks.map(row => [row.id, row]))
    assert.deepEqual(
      [...rows.keys()].sort(),
      ['run-dispatch-failed:alpha', 'run-needs-decision:beta'],
    )
    for (const row of result.tasks) {
      assert.equal(row.rowKind, 'derived', `${row.id}: a synthetic run row is derived`)
      assert.equal(row.hint, 'From the run record; a retry or the next run clears it.')
    }
    assert.match(rows.get('run-dispatch-failed:alpha')?.title ?? '', /README\.md/u)
    assert.match(rows.get('run-needs-decision:beta')?.title ?? '', /overall review/u)
  } finally {
    await f.cleanup()
  }
})

test('the controller cross-Workspace aggregate passes rowKind and hint through', async () => {
  const f = await fixture('need-you-row-kind-controller')
  try {
    await writeTicket(f.root, 'demo', '01', 'Blocked ticket', 'blocked')
    const root = await realpath(f.root)
    const operations = createPortfolioControllerOperations(f.ctx, {
      workspace: {
        async list() {
          return { workspaces: [{ root, title: 'Controller fixture', initEligible: false, origin: 'imported', registered: true }] }
        },
      } as never,
      tasks: f.operations,
      runs: {} as never,
    })
    portfolioControllerScopes.set(f.controllerAgent.id)
    const result = await operations.needYou({ agent: f.controllerAgent, workspace: f.root })
    assert.equal(result.tasks.length, 1)
    const row = result.tasks[0]!
    assert.equal(row.workspace, root)
    assert.equal(row.id, 'demo/01')
    assert.equal(row.rowKind, 'ticket')
    assert.equal(row.hint, 'Resolve it, or change the ticket and rerun.')
  } finally {
    await f.cleanup()
  }
})

test('the hint table covers every guidance category in both Host languages', () => {
  for (const kind of ['needs-decision', 'blocked', 'failed', 'review', 'derived', 'repair-request'] as const) {
    assert.notEqual(needYouRowHint(kind, 'en').trim(), '')
    assert.notEqual(needYouRowHint(kind, 'zh').trim(), '')
    assert.notEqual(needYouRowHint(kind, 'en'), needYouRowHint(kind, 'zh'))
  }
  assert.equal(needYouTicketKind({ waitsFor: 'answer', execution: 'needs-decision' }), 'needs-decision')
  assert.equal(needYouTicketKind({ waitsFor: 'blocked', execution: 'failed' }), 'failed')
  assert.equal(needYouTicketKind({ waitsFor: 'blocked', execution: 'blocked' }), 'blocked')
})
