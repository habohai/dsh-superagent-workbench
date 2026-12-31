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
import {
  NEED_YOU_HINT_KINDS,
  NEED_YOU_OWNER_BY_KIND,
  needYouOwner,
  needYouRowHint,
  needYouTicketKind,
} from '../src/task-stage.js'
import { WorkspaceRunStore, workspaceRunStateKey } from '../src/workspace-run.js'
import {
  createPortfolioControllerOperations,
  portfolioControllerScopes,
} from '../src/portfolio-controller.js'
import {
  PortfolioRunAuthorityStore,
  grantPortfolioRunAuthority,
  revokePortfolioRunAuthority,
} from '../src/portfolio-run-authority.js'
import { BatchStore, createBatchRecord, revokeUnstartedBatchItems } from '../src/batch-authorization.js'
import { RunGrantStore, issueRunGrant } from '../src/run-grant.js'

async function writeSpec(root: string, feature: string): Promise<void> {
  const directory = join(root, '.scratch', feature)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'spec.md'), `# ${feature} spec\n\n**Goal:** Exercise the authorization row.\n`, 'utf8')
}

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
  for (const kind of NEED_YOU_HINT_KINDS) {
    assert.notEqual(needYouRowHint(kind, 'en').trim(), '', `${kind}: en hint is readable`)
    assert.notEqual(needYouRowHint(kind, 'zh').trim(), '', `${kind}: zh hint is readable`)
    assert.notEqual(needYouRowHint(kind, 'en'), needYouRowHint(kind, 'zh'), `${kind}: en and zh differ`)
  }
  assert.equal(needYouTicketKind({ waitsFor: 'answer', execution: 'needs-decision' }), 'needs-decision')
  assert.equal(needYouTicketKind({ waitsFor: 'blocked', execution: 'failed' }), 'failed')
  assert.equal(needYouTicketKind({ waitsFor: 'blocked', execution: 'blocked' }), 'blocked')
})

test('the one kind-to-owner map covers every NeedYouHintKind: three human kinds, the rest domain-lead', () => {
  const human = new Set(['needs-decision', 'repair-request', 'authorization'])
  assert.deepEqual(
    [...Object.keys(NEED_YOU_OWNER_BY_KIND)].sort(),
    [...NEED_YOU_HINT_KINDS].sort(),
    'the map has exactly one entry for every kind and no orphan kind',
  )
  for (const kind of NEED_YOU_HINT_KINDS) {
    assert.equal(
      needYouOwner(kind),
      human.has(kind) ? 'human' : 'domain-lead',
      `${kind}: owner follows the confirmed kind-to-owner decision`,
    )
    assert.equal(
      NEED_YOU_OWNER_BY_KIND[kind],
      needYouOwner(kind),
      `${kind}: the map is the single source the function reads`,
    )
  }
  assert.deepEqual(
    NEED_YOU_HINT_KINDS.filter(kind => needYouOwner(kind) === 'human').sort(),
    [...human].sort(),
    'exactly the three human-only decisions are owned by a person',
  )
})

test('need-you rows carry the owner derived from their kind (tickets and derived rows)', async () => {
  const f = await fixture('need-you-row-owner')
  try {
    await writeTicket(f.root, 'demo', '01', 'Blocked ticket', 'blocked')
    await writeTicket(f.root, 'demo', '02', 'Decision ticket', 'needs-decision')
    await writeTicket(f.root, 'demo', '03', 'Failed ticket', 'failed')
    // A merge-conflict blocked ticket: the reference marker drives the
    // Host-only `conflict` kind, which is domain-lead too.
    await writeFile(
      join(f.root, '.scratch', 'demo', 'issues', '04-conflict-ticket.md'),
      '# 04: Conflict ticket\n\n**What to build:** Exercise the conflict owner.\n\n'
        + '**Blocked by:** None (can start immediately)\n\n**Status:** ready-for-agent\n\n'
        + '**Execution:** blocked\n\n## Executions\n\n### Execution 1\n\n'
        + '- **Status:** blocked\n- **Worker:** none\n- **Summary:** merge conflict.\n'
        + '- **Reference:** integration-conflict:demo/04\n',
      'utf8',
    )
    // A synthetic run row: derived state is domain-lead as well.
    await mkdir(join(f.root, '.scratch', 'beta'), { recursive: true })
    const store = new WorkspaceRunStore()
    await store.run(async (state) => {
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
    assert.equal(rows.get('demo/01')?.owner, 'domain-lead', 'blocked is domain-lead')
    assert.equal(rows.get('demo/01')?.owner, needYouOwner('blocked'))
    assert.equal(rows.get('demo/02')?.owner, 'human', 'needs-decision is human')
    assert.equal(rows.get('demo/02')?.owner, needYouOwner('needs-decision'))
    assert.equal(rows.get('demo/03')?.owner, 'domain-lead', 'failed is domain-lead')
    assert.equal(rows.get('demo/04')?.owner, 'domain-lead', 'conflict is domain-lead')
    assert.equal(rows.get('demo/04')?.owner, needYouOwner('conflict'))
    assert.equal(rows.get('run-needs-decision:beta')?.owner, 'domain-lead', 'derived run rows are domain-lead')
    assert.equal(rows.get('run-needs-decision:beta')?.owner, needYouOwner('derived'))
    for (const row of result.tasks) {
      assert.ok(row.owner === 'human' || row.owner === 'domain-lead', `${row.id}: owner is one of the two values`)
    }
  } finally {
    await f.cleanup()
  }
})

test('TaskOperations.needYou accepts the optional owner filter and keeps the unfiltered result unchanged', async () => {
  const f = await fixture('need-you-row-owner-filter')
  try {
    await writeTicket(f.root, 'demo', '01', 'Blocked ticket', 'blocked')
    await writeTicket(f.root, 'demo', '02', 'Decision ticket', 'needs-decision')
    await writeTicket(f.root, 'demo', '03', 'Failed ticket', 'failed')

    const all = await f.operations.needYou({ agent: f.agent, workspace: f.root })
    assert.deepEqual(all.tasks.map(row => row.id).sort(), ['demo/01', 'demo/02', 'demo/03'])
    assert.deepEqual(
      await f.operations.needYou({ agent: f.agent, workspace: f.root, owner: undefined }),
      all,
      'an explicit undefined owner filter is byte-identical to omitting it',
    )

    const human = await f.operations.needYou({ agent: f.agent, workspace: f.root, owner: 'human' })
    assert.deepEqual(human.tasks.map(row => row.id), ['demo/02'])
    assert.equal(human.tasks.every(row => row.owner === 'human'), true)
    assert.deepEqual(human.tasks, all.tasks.filter(row => row.owner === 'human'))

    const domainLead = await f.operations.needYou({ agent: f.agent, workspace: f.root, owner: 'domain-lead' })
    assert.deepEqual(domainLead.tasks.map(row => row.id), ['demo/01', 'demo/03'])
    assert.equal(domainLead.tasks.every(row => row.owner === 'domain-lead'), true)
    assert.deepEqual(domainLead.tasks, all.tasks.filter(row => row.owner === 'domain-lead'))
  } finally {
    await f.cleanup()
  }
})

test('the controller aggregate passes owner through and filters by owner without changing the default', async () => {
  const f = await fixture('need-you-row-owner-controller-filter')
  try {
    await writeTicket(f.root, 'demo', '01', 'Blocked ticket', 'blocked')
    await writeTicket(f.root, 'demo', '02', 'Decision ticket', 'needs-decision')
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

    const all = await operations.needYou({ agent: f.controllerAgent, workspace: f.root })
    const byId = new Map(all.tasks.map(row => [row.id, row]))
    assert.equal(byId.get('demo/01')?.owner, 'domain-lead')
    assert.equal(byId.get('demo/02')?.owner, 'human')
    assert.deepEqual(
      await operations.needYou({ agent: f.controllerAgent, workspace: f.root, owner: undefined }),
      all,
      'an explicit undefined owner filter is byte-identical to omitting it',
    )

    const human = await operations.needYou({ agent: f.controllerAgent, workspace: f.root, owner: 'human' })
    assert.deepEqual(human.tasks.map(row => row.id), ['demo/02'])
    assert.equal(human.tasks[0]?.owner, 'human')
    const domainLead = await operations.needYou({ agent: f.controllerAgent, workspace: f.root, owner: 'domain-lead' })
    assert.deepEqual(domainLead.tasks.map(row => row.id), ['demo/01'])
    assert.equal(domainLead.tasks[0]?.owner, 'domain-lead')
  } finally {
    await f.cleanup()
  }
})

test('a ready feature without authorization derives one human authorization row, and the row disappears after grant', async () => {
  const f = await fixture('need-you-authorization-rows')
  try {
    await writeTicket(f.root, 'demo', '01', 'Ready ticket', 'pending')
    await writeSpec(f.root, 'demo')

    const before = await f.operations.needYou({ agent: f.agent, workspace: f.root })
    const row = before.tasks.find(task => task.id === 'authorization:demo')
    assert.ok(row, 'a ready feature with no authorization is a human authorization row')
    assert.equal(row.owner, 'human')
    assert.equal(row.rowKind, 'derived')
    assert.equal(row.stage, 'person')
    assert.equal(row.waitsFor, 'blocked')
    assert.equal(row.hint, needYouRowHint('authorization', 'en'))
    assert.match(row.title, /Ready Task\(s\): demo\/01 — Ready ticket/u)
    assert.match(row.title, /what to build: Exercise the derived need-you row\./u)
    assert.match(row.title, /no authorization covers it/u)
    assert.match(row.title, /row disappears after authorizing/u)
    assert.match(row.title, /auto-start a run/u)
    assert.match(row.title, /dispatch these tickets/u)
    assert.match(row.title, /only blocks new starts/u)
    assert.match(row.hint, /auto-start a run/u)
    assert.match(row.hint, /dispatch these tickets/u)
    assert.match(row.hint, /only blocks new starts/u)
    assert.match(row.hint, /does not stop runs already in progress/u)
    assert.equal(
      before.tasks.some(task => task.id === 'demo/01'),
      false,
      'the ready ticket is not a person-stage ticket row of its own',
    )

    await new PortfolioRunAuthorityStore().run(async (state) => {
      grantPortfolioRunAuthority(state, {
        scope: { kind: 'selected', items: [{ workspace: f.root, feature: 'demo' }] },
        grantedBy: 'human',
      })
    })
    const granted = await f.operations.needYou({ agent: f.agent, workspace: f.root })
    assert.equal(
      granted.tasks.some(task => task.id === 'authorization:demo'),
      false,
      'the row disappears once the active authority covers the feature',
    )

    await new PortfolioRunAuthorityStore().run(async (state) => {
      revokePortfolioRunAuthority(state, { revokedBy: 'human' })
    })
    const revoked = await f.operations.needYou({ agent: f.agent, workspace: f.root })
    assert.equal(
      revoked.tasks.some(task => task.id === 'authorization:demo'),
      false,
      'a revoked authorization never produces the authorization row again',
    )
  } finally {
    await f.cleanup()
  }
})

test('the authorization row copy is Chinese too: the ready ticket title, what authorizing does and the revoke boundary', async () => {
  const f = await fixture('need-you-authorization-rows-zh', 'zh')
  try {
    await writeTicket(f.root, 'demo', '05', 'Ready ticket', 'pending')
    await writeSpec(f.root, 'demo')
    const before = await f.operations.needYou({ agent: f.agent, workspace: f.root })
    const row = before.tasks.find(task => task.id === 'authorization:demo')
    assert.ok(row, 'a ready feature with no authorization is an authorization row in Chinese')
    assert.equal(row.hint, needYouRowHint('authorization', 'zh'))
    assert.match(row.title, /就绪的 Task：demo\/05 — Ready ticket/u)
    assert.match(row.title, /要做什么：Exercise the derived need-you row\./u)
    assert.match(row.title, /授权后这行会消失/u)
    assert.match(row.title, /自动开 run/u)
    assert.match(row.title, /派发这些票/u)
    assert.match(row.title, /撤销只挡新开工/u)
    assert.match(row.hint, /自动开 run/u)
    assert.match(row.hint, /派发这些票/u)
    assert.match(row.hint, /撤销只挡新开工/u)
    assert.match(row.hint, /在跑的 run/u)
  } finally {
    await f.cleanup()
  }
})

test('a pending batch item or an issued run grant covers a ready feature; revoking the batch removes the row for good', async () => {
  const f = await fixture('need-you-authorization-batch')
  try {
    await writeTicket(f.root, 'demo', '01', 'Ready ticket', 'pending')
    await writeSpec(f.root, 'demo')

    const batch = createBatchRecord({
      authorizedBy: 'controller-session',
      invocationSeq: 1,
      items: [{ workspace: f.root, feature: 'demo' }],
    })
    await new BatchStore().run(async (state) => {
      state.batches[batch.id] = batch
    })
    const pending = await f.operations.needYou({ agent: f.agent, workspace: f.root })
    assert.equal(
      pending.tasks.some(task => task.id === 'authorization:demo'),
      false,
      'a pending item of an authorized batch already covers the pair',
    )

    await new BatchStore().run(async (state) => {
      const stored = state.batches[batch.id]
      assert.ok(stored)
      revokeUnstartedBatchItems(stored, { reason: 'not now' })
    })
    const revoked = await f.operations.needYou({ agent: f.agent, workspace: f.root })
    assert.equal(
      revoked.tasks.some(task => task.id === 'authorization:demo'),
      false,
      'a revoked batch item is not a pending authorization row',
    )

    // A brand-new feature with an issued run grant is covered as well.
    await writeTicket(f.root, 'second', '01', 'Ready ticket', 'pending')
    await writeSpec(f.root, 'second')
    const unclaimed = await f.operations.needYou({ agent: f.agent, workspace: f.root })
    assert.equal(unclaimed.tasks.some(task => task.id === 'authorization:second'), true)
    await new RunGrantStore().run(async (state) => {
      const outcome = issueRunGrant(state, {
        workspace: f.root,
        feature: 'second',
        authorizedBy: 'controller-session',
      })
      assert.equal(outcome.ok, true)
    })
    const granted = await f.operations.needYou({ agent: f.agent, workspace: f.root })
    assert.equal(
      granted.tasks.some(task => task.id === 'authorization:second'),
      false,
      'an issued run grant covers the pair',
    )
  } finally {
    await f.cleanup()
  }
})

test('only a feature that needs a run (with a spec) derives the authorization row; a blocked-only feature has none', async () => {
  const f = await fixture('need-you-authorization-scope')
  try {
    await writeTicket(f.root, 'blocked-only', '01', 'Blocked ticket', 'blocked')
    await writeSpec(f.root, 'blocked-only')
    await writeTicket(f.root, 'no-spec', '01', 'Ready ticket', 'pending')

    const result = await f.operations.needYou({ agent: f.agent, workspace: f.root })
    assert.deepEqual(
      result.tasks.filter(task => task.id.startsWith('authorization:')).map(task => task.id),
      [],
      'neither a blocked-only feature nor a feature without spec.md is an authorization todo',
    )

    // A spec plus a ready ticket is the authorization source; the human owner
    // filter includes it and the domain-lead filter excludes it.
    await writeSpec(f.root, 'no-spec')
    const human = await f.operations.needYou({ agent: f.agent, workspace: f.root, owner: 'human' })
    assert.deepEqual(human.tasks.map(task => task.id), ['authorization:no-spec'])
    assert.equal(human.tasks[0]?.owner, 'human')
    const lead = await f.operations.needYou({ agent: f.agent, workspace: f.root, owner: 'domain-lead' })
    assert.equal(lead.tasks.some(task => task.id.startsWith('authorization:')), false)
  } finally {
    await f.cleanup()
  }
})

test('the controller aggregate carries the derived authorization row with its Workspace root and human owner', async () => {
  const f = await fixture('need-you-authorization-controller')
  try {
    await writeTicket(f.root, 'demo', '01', 'Ready ticket', 'pending')
    await writeSpec(f.root, 'demo')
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
    const row = result.tasks.find(task => task.id === 'authorization:demo')
    assert.ok(row, 'the aggregate includes the authorization row')
    assert.equal(row!.workspace, root)
    assert.equal(row!.feature, 'demo')
    assert.equal(row!.owner, 'human')
    assert.equal(row!.rowKind, 'derived')
    assert.equal(row!.hint, needYouRowHint('authorization', 'en'))
    const human = await operations.needYou({ agent: f.controllerAgent, workspace: f.root, owner: 'human' })
    assert.deepEqual(human.tasks.map(task => task.id), ['authorization:demo'])
  } finally {
    await f.cleanup()
  }
})

test('the authorization row and the notification decision are the same gate (human-friendly-notifications/05)', async () => {
  const f = await fixture('need-you-authorization-decision')
  try {
    await writeTicket(f.root, 'demo', '01', 'Ready ticket', 'pending')
    await writeSpec(f.root, 'demo')

    // Row present <=> the observer's decision says the person must decide.
    const row = (await f.operations.needYou({ agent: f.agent, workspace: f.root }))
      .tasks.find(task => task.id === 'authorization:demo')
    assert.ok(row)
    assert.equal(row.owner, 'human')
    const open = await f.operations.authorizationDecision({ workspace: f.root, feature: 'demo' })
    assert.equal(open.needed, true)
    assert.equal(open.request?.source.kind, 'authorization')
    assert.equal(open.request?.details?.execution, row.execution,
      'the synthetic request repeats the row state instead of inventing a ticket')

    // An effective authorization removes the row and silences the source.
    await new PortfolioRunAuthorityStore().run(async (state) => {
      grantPortfolioRunAuthority(state, {
        scope: { kind: 'selected', items: [{ workspace: f.root, feature: 'demo' }] },
        grantedBy: 'human',
      })
    })
    const after = await f.operations.needYou({ agent: f.agent, workspace: f.root })
    assert.equal(after.tasks.some(task => task.id === 'authorization:demo'), false)
    const covered = await f.operations.authorizationDecision({ workspace: f.root, feature: 'demo' })
    assert.deepEqual([covered.needed, covered.reason], [false, 'covered'])

    // A revoked authorization removes the row for good and never asks again.
    await new PortfolioRunAuthorityStore().run(async (state) => {
      revokePortfolioRunAuthority(state, { revokedBy: 'human' })
    })
    const revokedRows = await f.operations.needYou({ agent: f.agent, workspace: f.root })
    assert.equal(revokedRows.tasks.some(task => task.id === 'authorization:demo'), false)
    const revoked = await f.operations.authorizationDecision({ workspace: f.root, feature: 'demo' })
    assert.deepEqual([revoked.needed, revoked.reason], [false, 'revoked'])
  } finally {
    await f.cleanup()
  }
})
