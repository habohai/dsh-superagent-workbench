import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  PORTFOLIO_AUTHORITY_ACTIONS,
  PORTFOLIO_AUTHORITY_COMMAND_NAME,
  PORTFOLIO_AUTHORITY_HUMAN_GRANTER,
  PortfolioAuthorityError,
  createPortfolioRunAuthorityOperations,
  parsePortfolioAuthorityCommandInput,
  removeArchivedFeatureFromPortfolioRunAuthority,
} from '../src/portfolio-run-authority-operations.js'
import { finalReviewStateKey } from '../src/final-review.js'
import {
  PORTFOLIO_RUN_AUTHORITY_OPEN_DECISIONS,
  PortfolioRunAuthorityStore,
  portfolioRunAuthorityStatePath,
  runAuthorityCovers,
} from '../src/portfolio-run-authority.js'
import type { TaskOperations, TaskView } from '../src/task-operations.js'
import { WorkspaceOperationError } from '../src/workspace-operations.js'
import type { WorkspaceOperations } from '../src/workspace-operations.js'

const AGENT = { id: 'authority-session' } as unknown as Agent
const HUMAN_COMMAND_ID = 'cmd-human-authority'
const SECOND_COMMAND_ID = 'cmd-human-authority-2'

function contextWith(events: readonly unknown[]): Context {
  return {
    sessionQuery: {
      async readSession() {
        return { events }
      },
    },
  } as unknown as Context
}

function humanCommandEvent(commandId: string, sourceKind = 'user'): unknown {
  return {
    type: 'command/run',
    seq: 1,
    data: {
      commandId,
      name: PORTFOLIO_AUTHORITY_COMMAND_NAME,
      source: { kind: sourceKind },
    },
  }
}

function workspaceOperations(root: string): Pick<WorkspaceOperations, 'list'> {
  return {
    async list() {
      return {
        workspaces: [{
          root,
          title: 'Authority fixture',
          initEligible: false,
          origin: 'discovered',
          registered: true,
        }],
      }
    },
  }
}

async function withHome<T>(label: string, run: (home: string) => Promise<T>): Promise<T> {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), `${label}-`))
  process.env.DSH_HOME = home
  try {
    return await run(home)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
}

test('the human command grants, reads, and revokes the one run authority record', async () => {
  await withHome('authority-ops-human', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'authority-ops-human-workspace-')))
    try {
      const events = [humanCommandEvent(HUMAN_COMMAND_ID), humanCommandEvent(SECOND_COMMAND_ID)]
      const operations = createPortfolioRunAuthorityOperations(contextWith(events), {
        workspace: workspaceOperations(root),
        store: new PortfolioRunAuthorityStore(),
      })

      const granted = await operations.grant({
        agent: AGENT,
        commandId: HUMAN_COMMAND_ID,
        scope: { kind: 'selected', items: [{ workspace: root, feature: 'alpha' }] },
      })
      assert.equal(granted.status, 'granted')
      assert.equal(granted.authority.status, 'active')
      assert.equal(granted.authority.grantedBy, PORTFOLIO_AUTHORITY_HUMAN_GRANTER)
      assert.equal('expiresAt' in granted.authority, false, 'the authority never expires')
      assert.deepEqual(granted.authority.scope, {
        kind: 'selected',
        items: [{ workspace: root, feature: 'alpha' }],
      })
      assert.equal(runAuthorityCovers(granted.authority, root, 'alpha'), true)
      assert.match(granted.message, /never expires/u)
      assert.deepEqual(granted.workspaces, [{ root, title: 'Authority fixture' }],
        'the result carries the titles the console needs for the shared short id')
      assert.match(granted.message, /Authority fixture\.alpha/u,
        'the readable grant message uses the workspace-dispatch short id')
      assert.equal(granted.message.includes(`${root} alpha`), false,
        'the grant message no longer repeats the absolute root for the pair')

      // The panel status read returns the same record and the open items.
      const status = await operations.status()
      assert.equal(status.authority?.id, granted.authority.id)
      assert.deepEqual(status.openDecisions, [...PORTFOLIO_RUN_AUTHORITY_OPEN_DECISIONS])
      assert.equal(status.openDecisions.length, 5)
      assert.deepEqual(status.workspaces, [{ root, title: 'Authority fixture' }])
      assert.match(status.message, /Authority fixture\.alpha/u)

      // A second human command replaces the one record (no accumulation).
      const replaced = await operations.grant({
        agent: AGENT,
        commandId: SECOND_COMMAND_ID,
        scope: { kind: 'all' },
      })
      assert.equal(replaced.authority.id === granted.authority.id, false)
      assert.deepEqual((await operations.status()).authority?.scope, { kind: 'all' })

      const revoked = await operations.revoke({ agent: AGENT, commandId: SECOND_COMMAND_ID })
      assert.equal(revoked.status, 'revoked')
      assert.equal(revoked.authority?.status, 'revoked')
      assert.equal(revoked.authority?.revokedBy, PORTFOLIO_AUTHORITY_HUMAN_GRANTER)
      assert.ok(revoked.authority?.revokedAt)
      assert.equal(runAuthorityCovers(revoked.authority, root, 'alpha'), false)

      // A repeated revoke is idempotent and keeps the first revoke time.
      const again = await operations.revoke({ agent: AGENT, commandId: SECOND_COMMAND_ID })
      assert.equal(again.status, 'revoked')
      assert.equal(again.authority?.revokedAt, revoked.authority?.revokedAt)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

test('selected Workspace roots are canonicalized at grant time and unknown roots are refused', async () => {
  await withHome('authority-ops-canonical-root', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'authority-ops-canonical-workspace-')))
    const aliasBase = await mkdtemp(join(tmpdir(), 'authority-ops-canonical-alias-'))
    const alias = join(aliasBase, 'workspace-link')
    await symlink(root, alias)
    const outside = await realpath(await mkdtemp(join(tmpdir(), 'authority-ops-canonical-outside-')))
    try {
      const commandIds = ['cmd-slash', 'cmd-symlink', 'cmd-relative', 'cmd-unknown', 'cmd-missing']
      const events = commandIds.map(commandId => humanCommandEvent(commandId))
      const operations = createPortfolioRunAuthorityOperations(contextWith(events), {
        workspace: workspaceOperations(root),
        store: new PortfolioRunAuthorityStore(),
      })
      const variants = [
        { commandId: 'cmd-slash', root: `${root}/`, label: 'trailing slash' },
        { commandId: 'cmd-symlink', root: alias, label: 'symlink' },
        { commandId: 'cmd-relative', root: relative(process.cwd(), root), label: 'relative path' },
      ]
      let previousId: string | undefined
      for (const variant of variants) {
        const granted = await operations.grant({
          agent: AGENT,
          commandId: variant.commandId,
          scope: { kind: 'selected', items: [{ workspace: variant.root, feature: 'alpha' }] },
        })
        assert.deepEqual(
          granted.authority.scope,
          { kind: 'selected', items: [{ workspace: root, feature: 'alpha' }] },
          `${variant.label} is stored as the canonical Workspace root`,
        )
        assert.equal(runAuthorityCovers(granted.authority, root, 'alpha'), true)
        const stored = await new PortfolioRunAuthorityStore().read()
        assert.deepEqual(
          stored.authority?.scope,
          { kind: 'selected', items: [{ workspace: root, feature: 'alpha' }] },
          `${variant.label} is persisted canonically`,
        )
        assert.notEqual(granted.authority.id, previousId)
        previousId = granted.authority.id
      }

      // An unknown root is refused before the one stored record is replaced.
      const beforeRefusal = (await new PortfolioRunAuthorityStore().read()).authority
      await assert.rejects(
        operations.grant({
          agent: AGENT,
          commandId: 'cmd-unknown',
          scope: { kind: 'selected', items: [{ workspace: outside, feature: 'alpha' }] },
        }),
        (error: unknown) => error instanceof PortfolioAuthorityError
          && error.code === 'invalid-request'
          && /not a Superagent Workspace known/u.test(error.message),
      )
      await assert.rejects(
        operations.grant({
          agent: AGENT,
          commandId: 'cmd-missing',
          scope: { kind: 'selected', items: [{ workspace: join(root, 'does-not-exist'), feature: 'alpha' }] },
        }),
        (error: unknown) => error instanceof PortfolioAuthorityError
          && error.code === 'invalid-request'
          && /the path does not exist/u.test(error.message),
      )
      const afterRefusal = (await new PortfolioRunAuthorityStore().read()).authority
      assert.equal(afterRefusal?.id, beforeRefusal?.id, 'a refused grant never replaces the stored record')
      assert.deepEqual(afterRefusal?.scope, {
        kind: 'selected',
        items: [{ workspace: root, feature: 'alpha' }],
      })
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(aliasBase, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })
})

test('a model-originated grant or revoke is refused and writes no record', async () => {
  await withHome('authority-ops-model', async (home) => {
    // No command/run record exists for the forged id: a model path cannot
    // obtain the human command evidence the command handler receives.
    const operations = createPortfolioRunAuthorityOperations(
      contextWith([{ type: 'assistant/message', seq: 1, data: {} }]),
      { workspace: workspaceOperations('/ws/one'), store: new PortfolioRunAuthorityStore() },
    )
    await assert.rejects(
      operations.grant({ agent: AGENT, commandId: 'cmd-model-forged', scope: { kind: 'all' } }),
      (error: unknown) => error instanceof PortfolioAuthorityError
        && error.code === 'human-command-required'
        && /model cannot grant itself/u.test(error.message),
    )
    await assert.rejects(
      operations.revoke({ agent: AGENT, commandId: 'cmd-model-forged' }),
      (error: unknown) => error instanceof PortfolioAuthorityError
        && error.code === 'human-command-required',
    )
    await assert.rejects(
      operations.grant({ agent: AGENT, commandId: '', scope: { kind: 'all' } }),
      (error: unknown) => error instanceof PortfolioAuthorityError
        && error.code === 'human-command-required',
    )

    // A command record for a different name, or one whose source is not the
    // human UI, is not enough either.
    const wrongCommand = createPortfolioRunAuthorityOperations(
      contextWith([{
        type: 'command/run',
        seq: 1,
        data: { commandId: 'cmd-wrong', name: 'superagent-run', source: { kind: 'user' } },
      }]),
      { workspace: workspaceOperations('/ws/one'), store: new PortfolioRunAuthorityStore() },
    )
    await assert.rejects(
      wrongCommand.grant({ agent: AGENT, commandId: 'cmd-wrong', scope: { kind: 'all' } }),
      /human-issued/u,
    )
    const wrongSource = createPortfolioRunAuthorityOperations(
      contextWith([humanCommandEvent('cmd-source', 'assistant')]),
      { workspace: workspaceOperations('/ws/one'), store: new PortfolioRunAuthorityStore() },
    )
    await assert.rejects(
      wrongSource.grant({ agent: AGENT, commandId: 'cmd-source', scope: { kind: 'all' } }),
      /human-issued/u,
    )

    // Nothing was written by any refused call.
    const directory = join(home, 'data', 'dsh-superagent-workbench')
    const entries = await readdir(directory).catch(() => [] as string[])
    assert.deepEqual(entries, [], 'a refused grant never creates the authority file')
  })
})

test('the option query lists known feature directories and ignores hidden or non-directory entries', async () => {
  await withHome('authority-ops-options', async () => {
    const root = await mkdtemp(join(tmpdir(), 'authority-options-workspace-'))
    try {
      for (const feature of ['beta', 'alpha', '.hidden']) {
        await mkdir(join(root, '.scratch', feature), { recursive: true })
      }
      await writeFile(join(root, '.scratch', 'not-a-feature.txt'), 'not a directory\n', 'utf8')
      const operations = createPortfolioRunAuthorityOperations(contextWith([]), {
        workspace: workspaceOperations(root),
        store: new PortfolioRunAuthorityStore(),
      })
      const options = await operations.options()
      assert.equal(options.workspaces.length, 1)
      assert.equal(options.workspaces[0].root, root)
      // The original name list keeps its shape for older consumers.
      assert.deepEqual(options.workspaces[0].features, ['alpha', 'beta'])
      // Without a calling Agent no projection can be computed: each feature
      // degrades to an empty stage with a readable reason instead of throwing.
      assert.deepEqual(
        options.workspaces[0].featureStates.map(option => ({
          name: option.name,
          hasSpec: option.hasSpec,
          stage: option.stage,
          flags: option.flags,
          counts: option.counts,
        })),
        [
          {
            name: 'alpha',
            hasSpec: false,
            stage: 'empty',
            flags: [],
            counts: { total: 0, done: 0, blocked: 0, ready: 0 },
          },
          {
            name: 'beta',
            hasSpec: false,
            stage: 'empty',
            flags: [],
            counts: { total: 0, done: 0, blocked: 0, ready: 0 },
          },
        ],
      )
      assert.match(options.workspaces[0].featureStates[0]?.degraded ?? '', /no calling Agent/u)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

/**
 * The projection fields without the schedulability verdict and the additive
 * ticket rows. Both are asserted separately so these tests keep their focus on
 * stage / flags / counts while still proving the shared projection rides along.
 */
function withoutSchedulability<T extends { schedulability?: unknown; tasks?: unknown }>(
  state: T,
): Omit<T, 'schedulability' | 'tasks'> {
  const { schedulability: _verdict, tasks: _tasks, ...rest } = state
  return rest
}

function optionTask(
  feature: string,
  number: string,
  overrides: Partial<TaskView>,
): TaskView {
  return {
    id: `${feature}/${number}`,
    feature,
    number,
    title: `Task ${number}`,
    file: `.scratch/${feature}/issues/${number}-task.md`,
    docsDomain: ['tasks'],
    execution: 'pending',
    worker: 'none',
    reportsSummary: 'none',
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
  } as TaskView
}

test('option feature projections carry stage, flags and counts from feature-state for three features', async () => {
  await withHome('authority-ops-options-state', async (home) => {
    const root = await mkdtemp(join(tmpdir(), 'authority-options-state-workspace-'))
    try {
      for (const feature of ['blocked-feature', 'done-feature', 'mixed-feature']) {
        await mkdir(join(root, '.scratch', feature, 'issues'), { recursive: true })
        await writeFile(join(root, '.scratch', feature, 'spec.md'), `# ${feature}\n`, 'utf8')
      }

      // The ticket views are the same shape `TaskOperations.list` returns.
      const views: Record<string, TaskView[]> = {
        // all done, and a current review pass covers exactly the ticket set.
        'done-feature': [
          optionTask('done-feature', '01', {
            execution: 'done',
            ready: false,
            eligibility: 'not-pending',
            stage: 'ended',
          }),
        ],
        // all blocked, nothing ready, no run in flight.
        'blocked-feature': [
          optionTask('blocked-feature', '01', {
            execution: 'blocked',
            ready: false,
            eligibility: 'not-pending',
            stage: 'person',
          }),
        ],
        // a ready ticket next to a blocked one: stage ready, blocked flag set.
        'mixed-feature': [
          optionTask('mixed-feature', '01', { execution: 'pending', ready: true, stage: 'idle' }),
          optionTask('mixed-feature', '02', {
            execution: 'blocked',
            ready: false,
            eligibility: 'not-pending',
            stage: 'person',
          }),
        ],
      }
      const tasks: Pick<TaskOperations, 'list' | 'listForProjection'> = {
        async list(input) {
          return {
            workspace: root,
            feature: input.feature,
            tasks: views[input.feature] ?? [],
          }
        },
        // The same ticket views through the read-only cross-Workspace path
        // the authority options list uses for every Workspace.
        async listForProjection(input) {
          return {
            workspace: input.workspace,
            feature: input.feature,
            tasks: views[input.feature] ?? [],
          }
        },
      }

      // The current pass review the projection reads from FinalReviewStore.
      const data = join(home, 'data', 'dsh-superagent-workbench')
      await mkdir(data, { recursive: true })
      await writeFile(
        join(data, 'reviews.json'),
        `${JSON.stringify({
          version: 1,
          reviews: {
            [finalReviewStateKey(root, 'done-feature')]: {
              workspace: root,
              feature: 'done-feature',
              reviewer: 'main-controller',
              reviewerKind: 'main-controller',
              verdict: 'pass',
              summary: 'Looks good.',
              findings: [],
              findingTaskIds: [],
              reviewedTaskIds: ['done-feature/01'],
              cycle: 1,
              recordedAt: '2026-12-18T00:00:00.000Z',
              file: '.scratch/done-feature/reviews/main-controller.md',
              referenceTaskId: 'done-feature/01',
              requestFingerprint: 'fp',
            },
          },
        })}\n`,
        'utf8',
      )

      const operations = createPortfolioRunAuthorityOperations(contextWith([]), {
        workspace: workspaceOperations(root),
        store: new PortfolioRunAuthorityStore(),
        tasks,
      })
      const options = await operations.options({ agent: AGENT })
      const option = options.workspaces[0]
      assert.deepEqual(option?.features, ['blocked-feature', 'done-feature', 'mixed-feature'])
      assert.deepEqual(option?.featureStates.map(withoutSchedulability), [
        {
          name: 'blocked-feature',
          hasSpec: true,
          stage: 'stalled',
          flags: ['blocked', 'awaiting-human'],
          counts: { total: 1, done: 0, blocked: 1, ready: 0 },
        },
        {
          name: 'done-feature',
          hasSpec: true,
          stage: 'done',
          flags: [],
          counts: { total: 1, done: 1, blocked: 0, ready: 0 },
        },
        {
          name: 'mixed-feature',
          hasSpec: true,
          stage: 'ready',
          flags: ['blocked', 'awaiting-human'],
          counts: { total: 2, done: 0, blocked: 1, ready: 1 },
        },
      ])
      // The same projection also carries the shared schedulability verdict.
      assert.deepEqual(
        option?.featureStates.map(state => state.schedulability?.reason),
        ['no-ready-ticket', 'no-ready-ticket', 'runnable'],
      )
      assert.equal(
        option?.featureStates.some(candidate => candidate.degraded !== undefined),
        false,
        'a computed projection carries no degradation reason',
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

test('option counts use the ticket total and the done / blocked / ready predicates', async () => {
  await withHome('authority-ops-options-counts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'authority-options-counts-workspace-'))
    try {
      await mkdir(join(root, '.scratch', 'counts-feature', 'issues'), { recursive: true })
      await writeFile(join(root, '.scratch', 'counts-feature', 'spec.md'), '# counts-feature\n', 'utf8')
      const views = [
        optionTask('counts-feature', '01', {
          execution: 'done',
          ready: false,
          eligibility: 'not-pending',
          stage: 'ended',
        }),
        optionTask('counts-feature', '02', {
          execution: 'blocked',
          ready: false,
          eligibility: 'not-pending',
          stage: 'person',
        }),
        optionTask('counts-feature', '03', { execution: 'pending', ready: true, stage: 'idle' }),
        optionTask('counts-feature', '04', { execution: 'pending', ready: true, stage: 'idle' }),
      ]
      const tasks: Pick<TaskOperations, 'list' | 'listForProjection'> = {
        async list(input) {
          return { workspace: root, feature: input.feature, tasks: views }
        },
        async listForProjection(input) {
          return { workspace: input.workspace, feature: input.feature, tasks: views }
        },
      }
      const operations = createPortfolioRunAuthorityOperations(contextWith([]), {
        workspace: workspaceOperations(root),
        store: new PortfolioRunAuthorityStore(),
        tasks,
      })
      const options = await operations.options({ agent: AGENT })
      const option = options.workspaces[0]
      assert.equal(option?.featureStates?.length, option?.features.length)
      assert.equal(option?.featureStates?.[0]?.name, option?.features[0])
      assert.deepEqual(option?.featureStates.map(withoutSchedulability), [{
        name: 'counts-feature',
        hasSpec: true,
        stage: 'ready',
        flags: ['blocked', 'awaiting-human'],
        counts: { total: 4, done: 1, blocked: 1, ready: 2 },
      }])
      assert.equal(option?.featureStates[0]?.schedulability?.reason, 'runnable')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

test('options projects a non-bound Workspace through the read-only cross-Workspace path', async () => {
  await withHome('authority-ops-options-cross-workspace', async () => {
    const base = await mkdtemp(join(tmpdir(), 'authority-options-cross-'))
    const rootA = join(base, 'bound-workspace')
    const rootB = join(base, 'other-workspace')
    try {
      for (const root of [rootA, rootB]) {
        for (const feature of ['bound-feature', 'other-feature']) {
          await mkdir(join(root, '.scratch', feature, 'issues'), { recursive: true })
          await writeFile(join(root, '.scratch', feature, 'spec.md'), `# ${feature}\n`, 'utf8')
        }
      }
      const boundViews = [optionTask('bound-feature', '01', { execution: 'pending', ready: true })]
      const otherViews = [
        optionTask('other-feature', '01', {
          execution: 'blocked',
          ready: false,
          eligibility: 'not-pending',
          stage: 'person',
        }),
      ]
      const calls: Array<{ via: 'list' | 'projection'; workspace: string | undefined; feature: string }> = []
      const tasks: Pick<TaskOperations, 'list' | 'listForProjection'> = {
        async list(input) {
          calls.push({ via: 'list', workspace: input.workspace, feature: input.feature })
          if (input.workspace === rootB) {
            // The bound path refuses a Workspace this Session is not bound
            // to; this is the refusal that used to be swallowed as `empty`.
            throw new WorkspaceOperationError(
              'not-main-session',
              `not-main-session: The explicitly named Workspace ${rootB} is not the bound Workspace of this Session (${rootA}).`,
            )
          }
          return {
            workspace: rootA,
            feature: input.feature,
            tasks: input.feature === 'bound-feature' ? boundViews : [],
          }
        },
        async listForProjection(input) {
          calls.push({ via: 'projection', workspace: input.workspace, feature: input.feature })
          return {
            workspace: input.workspace,
            feature: input.feature,
            tasks: input.workspace === rootB
              ? (input.feature === 'other-feature' ? otherViews : [])
              : (input.feature === 'bound-feature' ? boundViews : []),
          }
        },
      }
      const operations = createPortfolioRunAuthorityOperations(contextWith([]), {
        workspace: {
          async list() {
            return {
              workspaces: [rootA, rootB].map((root, index) => ({
                root,
                title: index === 0 ? 'Bound Workspace' : 'Other Workspace',
                initEligible: false,
                origin: 'discovered' as const,
                registered: true,
              })),
            }
          },
        },
        store: new PortfolioRunAuthorityStore(),
        tasks,
      })

      const options = await operations.options({ agent: AGENT })
      const bound = options.workspaces.find(workspace => workspace.root === rootA)
      const other = options.workspaces.find(workspace => workspace.root === rootB)
      assert.ok(bound, 'the bound Workspace is listed')
      assert.ok(other, 'the non-bound Workspace is listed')

      // The bound Workspace keeps the projection the bound path returned before.
      assert.deepEqual(bound.featureStates.map(withoutSchedulability), [
        {
          name: 'bound-feature',
          hasSpec: true,
          stage: 'ready',
          flags: [],
          counts: { total: 1, done: 0, blocked: 0, ready: 1 },
        },
        {
          name: 'other-feature',
          hasSpec: true,
          stage: 'empty',
          flags: [],
          counts: { total: 0, done: 0, blocked: 0, ready: 0 },
        },
      ])

      // The non-bound Workspace gets the real projection, not a misleading
      // empty with a swallowed `not-main-session` reason.
      assert.deepEqual(other.featureStates.map(withoutSchedulability), [
        {
          name: 'bound-feature',
          hasSpec: true,
          stage: 'empty',
          flags: [],
          counts: { total: 0, done: 0, blocked: 0, ready: 0 },
        },
        {
          name: 'other-feature',
          hasSpec: true,
          stage: 'stalled',
          flags: ['blocked', 'awaiting-human'],
          counts: { total: 1, done: 0, blocked: 1, ready: 0 },
        },
      ])
      assert.equal(
        other.featureStates.some(feature => feature.degraded !== undefined),
        false,
        'a computed cross-Workspace projection carries no degradation reason',
      )
      // A ready ticket is schedulable; an empty / blocked one names its reason.
      assert.deepEqual(
        [...bound.featureStates, ...other.featureStates].map(state => state.schedulability?.reason),
        ['runnable', 'no-tickets', 'no-tickets', 'no-ready-ticket'],
      )
      // Every feature of both Workspaces went through the read-only explicit
      // projection path, never through a bound `list` that would refuse it.
      assert.equal(calls.length, 4)
      assert.equal(calls.every(call => call.via === 'projection'), true)
      assert.deepEqual(new Set(calls.map(call => call.workspace)), new Set([rootA, rootB]))
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })
})

test('one unreadable feature degrades to empty without failing the whole options query', async () => {
  await withHome('authority-ops-options-degraded', async () => {
    const root = await mkdtemp(join(tmpdir(), 'authority-options-degraded-workspace-'))
    try {
      for (const feature of ['broken-feature', 'healthy-feature']) {
        await mkdir(join(root, '.scratch', feature, 'issues'), { recursive: true })
        await writeFile(join(root, '.scratch', feature, 'spec.md'), `# ${feature}\n`, 'utf8')
      }
      const tasks: Pick<TaskOperations, 'list' | 'listForProjection'> = {
        async list(input) {
          if (input.feature === 'broken-feature') {
            throw new Error('EACCES: ticket 01 is unreadable')
          }
          return {
            workspace: root,
            feature: input.feature,
            tasks: [optionTask('healthy-feature', '01', { execution: 'pending', ready: true })],
          }
        },
        async listForProjection(input) {
          if (input.feature === 'broken-feature') {
            throw new Error('EACCES: ticket 01 is unreadable')
          }
          return {
            workspace: input.workspace,
            feature: input.feature,
            tasks: [optionTask('healthy-feature', '01', { execution: 'pending', ready: true })],
          }
        },
      }
      const operations = createPortfolioRunAuthorityOperations(contextWith([]), {
        workspace: workspaceOperations(root),
        store: new PortfolioRunAuthorityStore(),
        tasks,
      })
      const options = await operations.options({ agent: AGENT })
      const option = options.workspaces[0]
      assert.deepEqual(option?.features, ['broken-feature', 'healthy-feature'])
      assert.equal(option?.featureStates[0]?.name, 'broken-feature')
      assert.equal(option?.featureStates[0]?.stage, 'empty')
      assert.deepEqual(option?.featureStates[0]?.flags, [])
      assert.deepEqual(option?.featureStates[0]?.counts, { total: 0, done: 0, blocked: 0, ready: 0 })
      assert.match(option?.featureStates[0]?.degraded ?? '', /could not be computed.*EACCES/u)
      assert.deepEqual(
        option?.featureStates[1] === undefined ? undefined : withoutSchedulability(option.featureStates[1]),
        {
          name: 'healthy-feature',
          hasSpec: true,
          stage: 'ready',
          flags: [],
          counts: { total: 1, done: 0, blocked: 0, ready: 1 },
        },
      )
      assert.equal(option?.featureStates[1]?.schedulability?.reason, 'runnable')
      assert.equal(
        option?.featureStates[0]?.schedulability,
        undefined,
        'a degraded projection never guesses a verdict',
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

test('the authority command grammar is narrow and rejects a malformed grant', () => {
  assert.deepEqual(parsePortfolioAuthorityCommandInput('{"action":"status"}'), { action: 'status' })
  assert.deepEqual(parsePortfolioAuthorityCommandInput('{"action":"options"}'), { action: 'options' })
  assert.deepEqual(
    parsePortfolioAuthorityCommandInput('{"action":"revoke","reason":"  human decision  "}'),
    { action: 'revoke', reason: 'human decision' },
  )
  assert.deepEqual(
    parsePortfolioAuthorityCommandInput(JSON.stringify({
      action: 'grant',
      scope: { kind: 'selected', items: [{ workspace: ' /ws/one ', feature: ' alpha ' }] },
    })),
    {
      action: 'grant',
      scope: { kind: 'selected', items: [{ workspace: '/ws/one', feature: 'alpha' }] },
    },
  )

  assert.throws(() => parsePortfolioAuthorityCommandInput(''), /expected a json/i)
  assert.throws(() => parsePortfolioAuthorityCommandInput('{'), /valid json/i)
  assert.throws(() => parsePortfolioAuthorityCommandInput('[]'), /json object/i)
  assert.throws(
    () => parsePortfolioAuthorityCommandInput('{"action":"grant"}'),
    /scope is required/u,
  )
  assert.throws(
    () => parsePortfolioAuthorityCommandInput('{"action":"grant","scope":{"kind":"selected","items":[]}}'),
    /at least one/u,
  )
  assert.throws(
    () => parsePortfolioAuthorityCommandInput('{"action":"status","scope":{"kind":"all"}}'),
    /only supported for grant/u,
  )
  assert.throws(
    () => parsePortfolioAuthorityCommandInput('{"action":"grant","scope":{"kind":"all"},"extra":true}'),
    /unsupported run-authority command field/i,
  )
  assert.throws(
    () => parsePortfolioAuthorityCommandInput('{"action":"grant","scope":{"kind":"all"},"reason":"because"}'),
    /reason is only supported for revoke/u,
  )
  assert.throws(
    () => parsePortfolioAuthorityCommandInput('{"action":"widen"}'),
    /unsupported run-authority action/i,
  )
  assert.deepEqual([...PORTFOLIO_AUTHORITY_ACTIONS], ['status', 'options', 'grant', 'revoke'])
})

test('options narrows to one exact Workspace root for the Domain Lead read', async () => {
  await withHome('authority-ops-options-root', async () => {
    const rootA = await mkdtemp(join(tmpdir(), 'authority-options-root-a-'))
    const rootB = await mkdtemp(join(tmpdir(), 'authority-options-root-b-'))
    try {
      await mkdir(join(rootA, '.scratch', 'alpha'), { recursive: true })
      await mkdir(join(rootB, '.scratch', 'beta'), { recursive: true })
      const summary = (root: string, title: string) => ({
        root,
        title,
        initEligible: false,
        origin: 'discovered' as const,
        registered: true,
      })
      const operations = createPortfolioRunAuthorityOperations(contextWith([]), {
        workspace: {
          async list() {
            return { workspaces: [summary(rootA, 'A'), summary(rootB, 'B')] }
          },
        },
        store: new PortfolioRunAuthorityStore(),
      })

      const all = await operations.options()
      assert.deepEqual(all.workspaces.map(workspace => workspace.root), [rootA, rootB])
      const own = await operations.options({ workspaceRoot: rootA })
      assert.deepEqual(own.workspaces.map(workspace => workspace.root), [rootA])
      assert.deepEqual(own.workspaces[0].features, ['alpha'], 'only the own Workspace features are listed')
      const unknown = await operations.options({ workspaceRoot: join(rootA, 'not-known') })
      assert.deepEqual(unknown.workspaces, [], 'an unknown root narrows to an empty list')
    } finally {
      await rm(rootA, { recursive: true, force: true })
      await rm(rootB, { recursive: true, force: true })
    }
  })
})

test('authority options skip archived features and expose them only in the read-only archived list', async () => {
  await withHome('authority-ops-options-archived', async (home) => {
    const root = await mkdtemp(join(tmpdir(), 'authority-options-archived-workspace-'))
    try {
      for (const feature of ['alpha', 'beta']) {
        await mkdir(join(root, '.scratch', feature, 'issues'), { recursive: true })
        await writeFile(join(root, '.scratch', feature, 'spec.md'), `# ${feature}\n`, 'utf8')
      }
      await writeFile(
        join(root, '.scratch', 'alpha', '.archive.json'),
        `${JSON.stringify({ archivedAt: '2026-12-19T10:00:00.000Z', archivedBy: 'authority-session' })}\n`,
        'utf8',
      )
      const views: Record<string, TaskView[]> = {
        alpha: [optionTask('alpha', '01', {
          execution: 'done',
          ready: false,
          eligibility: 'not-pending',
          stage: 'ended',
        })],
        beta: [optionTask('beta', '01', { execution: 'pending', ready: true, stage: 'idle' })],
      }
      const tasks: Pick<TaskOperations, 'list' | 'listForProjection'> = {
        async list(input) {
          return { workspace: root, feature: input.feature, tasks: views[input.feature] ?? [] }
        },
        async listForProjection(input) {
          return { workspace: input.workspace, feature: input.feature, tasks: views[input.feature] ?? [] }
        },
      }
      const data = join(home, 'data', 'dsh-superagent-workbench')
      await mkdir(data, { recursive: true })
      await writeFile(
        join(data, 'reviews.json'),
        `${JSON.stringify({
          version: 1,
          reviews: {
            [finalReviewStateKey(root, 'alpha')]: {
              workspace: root,
              feature: 'alpha',
              reviewer: 'main-controller',
              reviewerKind: 'main-controller',
              verdict: 'pass',
              summary: 'Looks good.',
              findings: [],
              findingTaskIds: [],
              reviewedTaskIds: ['alpha/01'],
              cycle: 1,
              recordedAt: '2026-12-18T00:00:00.000Z',
              file: '.scratch/alpha/reviews/main-controller.md',
              referenceTaskId: 'alpha/01',
              requestFingerprint: 'fp',
            },
          },
        })}\n`,
        'utf8',
      )

      const operations = createPortfolioRunAuthorityOperations(contextWith([]), {
        workspace: workspaceOperations(root),
        store: new PortfolioRunAuthorityStore(),
        tasks,
      })

      const options = await operations.options({ agent: AGENT })
      const option = options.workspaces[0]
      assert.deepEqual(option?.features, ['beta'], 'archived alpha is not an authority option')
      assert.deepEqual(option?.featureStates.map(feature => feature.name), ['beta'])
      assert.deepEqual(option?.archived.map(state => state.feature), ['alpha'])
      assert.equal(option?.archived[0]?.stage, 'done')
      assert.deepEqual(option?.archived[0]?.flags, ['archived'])
      assert.equal(option?.archived[0]?.hasSpec, true)

      // Without a calling Agent the active feature still degrades and the
      // archived feature is still listed (with the archived flag) instead of
      // slipping back into the active scope options.
      const noAgent = await operations.options()
      const legacy = noAgent.workspaces[0]
      assert.deepEqual(legacy?.features, ['beta'])
      assert.deepEqual(legacy?.featureStates.map(feature => feature.name), ['beta'])
      assert.deepEqual(legacy?.archived.map(state => state.feature), ['alpha'])
      assert.deepEqual(legacy?.archived[0]?.flags, ['archived'])

      // A narrowed Domain Lead read keeps the same split for its own Workspace.
      const own = await operations.options({ agent: AGENT, workspaceRoot: root })
      assert.deepEqual(own.workspaces[0]?.features, ['beta'])
      assert.deepEqual(own.workspaces[0]?.archived.map(state => state.feature), ['alpha'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})


test('an archived feature leaves the selected run-authority scope without touching grant facts or status', async () => {
  await withHome('authority-ops-archive-clear', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'authority-ops-archive-workspace-')))
    try {
      const events = [humanCommandEvent(HUMAN_COMMAND_ID)]
      const store = new PortfolioRunAuthorityStore()
      const operations = createPortfolioRunAuthorityOperations(contextWith(events), {
        workspace: workspaceOperations(root),
        store,
      })
      const granted = await operations.grant({
        agent: AGENT,
        commandId: HUMAN_COMMAND_ID,
        scope: {
          kind: 'selected',
          items: [
            { workspace: root, feature: 'alpha' },
            { workspace: root, feature: 'beta' },
          ],
        },
      })

      // archive-feature removes only its (workspace, feature) pair.
      assert.equal(await removeArchivedFeatureFromPortfolioRunAuthority(store, root, 'alpha'), true)
      const afterAlpha = (await store.read()).authority
      assert.deepEqual(afterAlpha?.scope, {
        kind: 'selected',
        items: [{ workspace: root, feature: 'beta' }],
      })
      assert.equal(afterAlpha?.id, granted.authority.id)
      assert.equal(afterAlpha?.grantedBy, granted.authority.grantedBy, 'grantedBy is untouched')
      assert.equal(afterAlpha?.grantedAt, granted.authority.grantedAt, 'grantedAt is untouched')
      assert.equal(afterAlpha?.status, 'active', 'status is untouched')
      assert.equal(runAuthorityCovers(afterAlpha, root, 'alpha'), false)
      const statusText = (await operations.status()).message
      assert.match(statusText, /Authority fixture\.beta/u, 'the narrowed scope is what status reports')
      assert.doesNotMatch(statusText, /Authority fixture\.alpha/u)

      // Unarchive does not restore the pair: the archive writes nothing back.
      assert.deepEqual((await store.read()).authority?.scope, {
        kind: 'selected',
        items: [{ workspace: root, feature: 'beta' }],
      }, 'unarchiving leaves the archived pair out of scope')

      // Removing the last pair keeps the record active with an empty selected
      // scope (it does not revoke). A repeated archive is a no-op.
      assert.equal(await removeArchivedFeatureFromPortfolioRunAuthority(store, root, 'beta'), true)
      const empty = (await store.read()).authority
      assert.deepEqual(empty?.scope, { kind: 'selected', items: [] })
      assert.equal(empty?.status, 'active')
      assert.equal(empty?.grantedBy, granted.authority.grantedBy)
      assert.equal(empty?.grantedAt, granted.authority.grantedAt)
      assert.equal(await removeArchivedFeatureFromPortfolioRunAuthority(store, root, 'beta'), false)
      assert.deepEqual((await store.read()).authority?.scope, { kind: 'selected', items: [] })

      // The one active record is still there, so the human revoke still ends it.
      const revoked = await operations.revoke({ agent: AGENT, commandId: HUMAN_COMMAND_ID })
      assert.equal(revoked.status, 'revoked')
      assert.equal(revoked.authority?.status, 'revoked')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

test('the archive consequence leaves an all scope untouched and writes nothing without a record', async () => {
  await withHome('authority-ops-archive-all', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'authority-ops-archive-all-workspace-')))
    try {
      const store = new PortfolioRunAuthorityStore()
      // No record: archiving creates no authority file and removes nothing.
      assert.equal(await removeArchivedFeatureFromPortfolioRunAuthority(store, root, 'alpha'), false)
      await assert.rejects(() => readFile(portfolioRunAuthorityStatePath(), 'utf8'),
        'the archive consequence never creates an authority record')

      const operations = createPortfolioRunAuthorityOperations(
        contextWith([humanCommandEvent(HUMAN_COMMAND_ID)]),
        { workspace: workspaceOperations(root), store },
      )
      const granted = await operations.grant({
        agent: AGENT,
        commandId: HUMAN_COMMAND_ID,
        scope: { kind: 'all' },
      })
      const before = await store.read()
      assert.equal(await removeArchivedFeatureFromPortfolioRunAuthority(store, root, 'alpha'), false)
      assert.deepEqual(await store.read(), before,
        'an all scope, the grant facts, updatedAt and status are completely untouched')
      assert.equal(granted.authority.scope.kind, 'all')
      assert.equal(runAuthorityCovers((await store.read()).authority, root, 'alpha'), true,
        'an all scope keeps covering every feature after an archive')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})


function deferredVoid(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

/**
 * Hold the first `store.run` mutation that reports a successful archive
 * cleanup after its callback changed the state but before `store.run` writes
 * it. A concurrent authority mutation then has to wait behind this shared
 * store instead of reading the pre-cleanup record through a second store.
 */
function holdFirstTrueMutation(store: PortfolioRunAuthorityStore): {
  reached: Promise<void>
  release: () => void
  restore: () => void
} {
  const reached = deferredVoid()
  const gate = deferredVoid()
  const originalRun = store.run.bind(store)
  let held = false
  store.run = (mutate) => originalRun(async (state) => {
    const result = await mutate(state)
    if (!held && result === true) {
      held = true
      reached.resolve()
      await gate.promise
    }
    return result
  })
  return {
    reached: reached.promise,
    release: () => gate.resolve(),
    restore: () => {
      store.run = originalRun
    },
  }
}

test('the archive scope cleanup decides existence inside its one serialized store mutation', async () => {
  await withHome('authority-ops-archive-serial', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'authority-ops-archive-serial-workspace-')))
    try {
      const store = new PortfolioRunAuthorityStore()
      const operations = createPortfolioRunAuthorityOperations(
        contextWith([humanCommandEvent(HUMAN_COMMAND_ID)]),
        { workspace: workspaceOperations(root), store },
      )
      await operations.grant({
        agent: AGENT,
        commandId: HUMAN_COMMAND_ID,
        scope: {
          kind: 'selected',
          items: [
            { workspace: root, feature: 'alpha' },
            { workspace: root, feature: 'beta' },
          ],
        },
      })

      const originalRead = store.read.bind(store)
      const originalRun = store.run.bind(store)
      let reads = 0
      let callbacks = 0
      store.read = async () => {
        reads += 1
        return await originalRead()
      }
      store.run = (mutate) => originalRun(async (state) => {
        callbacks += 1
        return await mutate(state)
      })

      assert.equal(await removeArchivedFeatureFromPortfolioRunAuthority(store, root, 'alpha'), true)
      assert.equal(callbacks, 1, 'the existence check and removal are one store.run callback')
      assert.equal(reads, 1, 'store.run performs the only read; the helper does no pre-read outside it')
      assert.deepEqual((await store.read()).authority?.scope, {
        kind: 'selected',
        items: [{ workspace: root, feature: 'beta' }],
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

test('an archive cleanup interleaved with a union grant keeps the new grant and never restores the archived pair', async () => {
  await withHome('authority-ops-archive-grant-race', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'authority-ops-archive-grant-workspace-')))
    try {
      const store = new PortfolioRunAuthorityStore()
      const operations = createPortfolioRunAuthorityOperations(
        contextWith([humanCommandEvent(HUMAN_COMMAND_ID)]),
        { workspace: workspaceOperations(root), store },
      )
      const granted = await operations.grant({
        agent: AGENT,
        commandId: HUMAN_COMMAND_ID,
        scope: {
          kind: 'selected',
          items: [
            { workspace: root, feature: 'alpha' },
            { workspace: root, feature: 'beta' },
          ],
        },
      })

      const gate = holdFirstTrueMutation(store)
      try {
        const cleanup = removeArchivedFeatureFromPortfolioRunAuthority(store, root, 'alpha')
        await gate.reached
        let grantSettled = false
        const grant = operations.grant({
          agent: AGENT,
          commandId: HUMAN_COMMAND_ID,
          mode: 'union',
          scope: { kind: 'selected', items: [{ workspace: root, feature: 'gamma' }] },
        })
        void grant.then(() => {
          grantSettled = true
        })
        await new Promise(resolve => setTimeout(resolve, 25))
        assert.equal(grantSettled, false, 'the union grant waits behind the held shared-store cleanup')
        gate.release()
        assert.equal(await cleanup, true)
        const grantedWhileArchiving = await grant
        assert.equal(grantedWhileArchiving.status, 'granted')

        const after = (await store.read()).authority
        assert.equal(after?.status, 'active')
        assert.equal(after?.id, granted.authority.id, 'the union keeps the active record and its grant facts')
        assert.deepEqual(after?.scope, {
          kind: 'selected',
          items: [
            { workspace: root, feature: 'beta' },
            { workspace: root, feature: 'gamma' },
          ],
        }, 'the new grant survives and the archived pair is not restored')
        assert.equal(runAuthorityCovers(after, root, 'gamma'), true)
        assert.equal(runAuthorityCovers(after, root, 'alpha'), false)
      } finally {
        gate.release()
        gate.restore()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

test('an archive cleanup interleaved with a revoke cannot turn the revoked record active again', async () => {
  await withHome('authority-ops-archive-revoke-race', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'authority-ops-archive-revoke-workspace-')))
    try {
      const store = new PortfolioRunAuthorityStore()
      const operations = createPortfolioRunAuthorityOperations(
        contextWith([humanCommandEvent(HUMAN_COMMAND_ID)]),
        { workspace: workspaceOperations(root), store },
      )
      await operations.grant({
        agent: AGENT,
        commandId: HUMAN_COMMAND_ID,
        scope: {
          kind: 'selected',
          items: [
            { workspace: root, feature: 'alpha' },
            { workspace: root, feature: 'beta' },
          ],
        },
      })

      const gate = holdFirstTrueMutation(store)
      try {
        const cleanup = removeArchivedFeatureFromPortfolioRunAuthority(store, root, 'alpha')
        await gate.reached
        let revokeSettled = false
        const revoke = operations.revoke({ agent: AGENT, commandId: HUMAN_COMMAND_ID })
        void revoke.then(() => {
          revokeSettled = true
        })
        await new Promise(resolve => setTimeout(resolve, 25))
        assert.equal(revokeSettled, false, 'the revoke waits behind the held shared-store cleanup')
        gate.release()
        assert.equal(await cleanup, true)
        const revoked = await revoke
        assert.equal(revoked.status, 'revoked')

        const after = (await store.read()).authority
        assert.equal(after?.status, 'revoked', 'the cleanup did not write back its pre-revoke active record')
        assert.ok(after?.revokedAt)
        assert.deepEqual(after?.scope, {
          kind: 'selected',
          items: [{ workspace: root, feature: 'beta' }],
        }, 'the cleanup removed only the archived pair. It did not undo the revoke')
        assert.equal(runAuthorityCovers(after, root, 'beta'), false)

        // A revoked record still has a selected scope: a later archive cleanup
        // may remove the pair but must keep the record revoked with its
        // revocation fields intact.
        const revokedAt = after?.revokedAt
        const revokedBy = after?.revokedBy
        assert.equal(await removeArchivedFeatureFromPortfolioRunAuthority(store, root, 'beta'), true)
        const emptied = (await store.read()).authority
        assert.deepEqual(emptied?.scope, { kind: 'selected', items: [] })
        assert.equal(emptied?.status, 'revoked')
        assert.equal(emptied?.revokedAt, revokedAt)
        assert.equal(emptied?.revokedBy, revokedBy)
      } finally {
        gate.release()
        gate.restore()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
