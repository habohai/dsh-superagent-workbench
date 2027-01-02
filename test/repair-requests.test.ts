import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import {
  CHECK_CANDIDATE_THRESHOLD,
  REPAIR_CAUSES,
  REPAIR_REQUEST_KINDS,
  RepairRequestStore,
  convertRepairRequest,
  openMajorRepairRequests,
  readRepairRequestHuman,
  repairRequestKey,
  repairRequestStatePath,
  requestRepair,
  settleRepairRequest,
} from '../src/repair-requests.js'
import type {
  RepairRequest,
  RepairRequestActor,
  RepairRequestState,
} from '../src/repair-requests.js'
import type { HumanDecisionOption } from '../src/human-decisions.js'
import {
  createPortfolioControllerOperations,
  portfolioControllerScopes,
} from '../src/portfolio-controller.js'
import { settleRepairRequestFromPanel } from '../src/repair-command.js'
import type { WorkspaceRepairDeps } from '../src/repair-command.js'
import type { PortfolioControllerOperations } from '../src/portfolio-controller.js'
import type { TaskOperations } from '../src/task-operations.js'
import type { WorkspaceOperations } from '../src/workspace-operations.js'
import type { WorkspaceRunOperations } from '../src/workspace-run-operations.js'

const NOW = Date.parse('2026-12-18T00:00:00.000Z')

const controller: RepairRequestActor = { role: 'portfolio-controller', sessionId: 'controller-session' }
const planner: RepairRequestActor = { role: 'workspace-planning', sessionId: 'planning-session' }
const otherPlanner: RepairRequestActor = { role: 'workspace-planning', sessionId: 'other-planning' }

function emptyState(): RepairRequestState {
  return { version: 1, requests: {} }
}

function requested(overrides: Partial<Parameters<typeof requestRepair>[1]> = {}) {
  return requestRepair(emptyState(), {
    workspace: '/ws/one',
    feature: 'alpha',
    task: 'alpha/01',
    kind: 'ticket',
    risk: 'routine',
    phenomenon: 'The ticket acceptance contradicts the spec.',
    evidence: '.scratch/alpha/issues/01.md line 12',
    suggestion: 'Reconcile the acceptance with the spec before dispatch.',
    actor: controller,
    now: NOW,
    ...overrides,
  })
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

test('the repair-request ledger lives beside runs.json and batches.json with version 1', async () => {
  assert.match(
    repairRequestStatePath().replaceAll('\\', '/'),
    /data\/dsh-superagent-workbench\/repair-requests\.json$/u,
  )
})

test('the ledger is written atomically and survives a fresh store', async () => {
  await withHome('repair-ledger', async (home) => {
    const directory = join(home, 'data', 'dsh-superagent-workbench')
    const store = new RepairRequestStore()
    assert.deepEqual(await store.read(), { version: 1, requests: {} }, 'no file yet means no request')

    const created = await store.run(async (state) => requestRepair(state, {
      workspace: '/ws/one',
      feature: 'alpha',
      task: 'alpha/01',
      kind: 'ticket',
      risk: 'routine',
      phenomenon: 'The ticket acceptance contradicts the spec.',
      evidence: '.scratch/alpha/issues/01.md line 12',
      suggestion: 'Reconcile the acceptance with the spec before dispatch.',
      actor: controller,
      now: NOW,
    }))
    assert.equal(created.created, true)
    assert.equal(created.request.status, 'open')
    assert.equal(created.request.requestedBy, 'controller-session')
    assert.equal(created.request.createdAt, new Date(NOW).toISOString())

    const reread = await new RepairRequestStore().read()
    assert.equal(reread.requests[created.request.id]?.id, created.request.id)
    assert.equal(reread.requests[created.request.id]?.phenomenon, 'The ticket acceptance contradicts the spec.')

    const entries = await readdir(directory)
    assert.deepEqual(entries.sort(), ['repair-requests.json'])
    const body = await readFile(join(directory, 'repair-requests.json'), 'utf8')
    const parsed = JSON.parse(body) as RepairRequestState
    assert.equal(parsed.version, 1)
    assert.equal(parsed.requests[created.request.id]?.risk, 'routine')
    assert.equal(body.endsWith('\n'), true, 'the atomic write keeps the trailing newline convention')

    // A throwing mutation leaves the previous ledger untouched.
    await assert.rejects(store.run(async (state) => {
      state.requests = {}
      throw new Error('boom')
    }), /boom/u)
    assert.equal((await store.read()).requests[created.request.id]?.id, created.request.id)
  })
})

test('a corrupt or unsupported ledger is reported instead of ignored', async () => {
  await withHome('repair-corrupt', async (home) => {
    const target = repairRequestStatePath()
    await mkdir(join(home, 'data', 'dsh-superagent-workbench'), { recursive: true })
    const store = new RepairRequestStore()

    await writeFile(target, '{not json', 'utf8')
    await assert.rejects(store.read(), /not valid JSON/u)

    await writeFile(target, JSON.stringify({ version: 2, requests: {} }), 'utf8')
    await assert.rejects(store.read(), /unsupported shape/u)

    await writeFile(target, JSON.stringify({
      version: 1,
      requests: { x: { id: 'x', status: 'open' } },
    }), 'utf8')
    await assert.rejects(store.read(), /unsupported shape/u)
  })
})

test('the same (workspace, feature, task, kind) refreshes the existing open request', () => {
  const state = emptyState()
  const first = requestRepair(state, {
    workspace: '/ws/one',
    feature: 'alpha',
    task: 'alpha/01',
    kind: 'ticket',
    risk: 'routine',
    phenomenon: 'First phenomenon.',
    evidence: 'first evidence',
    suggestion: 'first suggestion',
    actor: controller,
    now: NOW,
  })
  const second = requestRepair(state, {
    workspace: '/ws/one',
    feature: 'alpha',
    task: 'alpha/01',
    kind: 'ticket',
    risk: 'routine',
    phenomenon: 'Second phenomenon.',
    evidence: 'second evidence',
    suggestion: 'second suggestion',
    actor: controller,
    now: NOW + 1000,
  })

  assert.equal(second.created, false)
  assert.equal(second.request.id, first.request.id)
  assert.equal(Object.keys(state.requests).length, 1, 'a repeat never adds a row')
  assert.equal(second.request.phenomenon, 'Second phenomenon.')
  assert.equal(second.request.evidence, 'second evidence')
  assert.equal(second.request.suggestion, 'second suggestion')
  assert.equal(second.request.createdAt, new Date(NOW + 1000).toISOString())
  assert.equal(second.request.requestedBy, 'controller-session')
  assert.equal(
    repairRequestKey('/ws/one', 'alpha', 'alpha/01', 'ticket'),
    repairRequestKey('/ws/one', 'alpha', 'alpha/01', 'ticket'),
  )

  // A different kind is a different key and therefore a second open request.
  const otherKind = requestRepair(state, {
    workspace: '/ws/one',
    feature: 'alpha',
    task: 'alpha/01',
    kind: 'spec',
    risk: 'routine',
    phenomenon: 'The spec names an acceptance the ticket does not cover.',
    evidence: 'spec.md section 3',
    suggestion: 'Add the missing acceptance to the ticket.',
    actor: controller,
    now: NOW + 2000,
  })
  assert.equal(otherKind.created, true)
  assert.equal(Object.keys(state.requests).length, 2)

  // Escalating the risk of the same key is safe: a major request is never
  // hidden behind an earlier routine row. A downgrade never happens.
  const escalated = requestRepair(state, {
    workspace: '/ws/one',
    feature: 'alpha',
    task: 'alpha/01',
    kind: 'ticket',
    risk: 'major',
    phenomenon: 'The contradiction now needs a human decision.',
    evidence: 'second evidence',
    suggestion: 'Ask the human before changing acceptance.',
    actor: controller,
    now: NOW + 3000,
  })
  assert.equal(escalated.created, false)
  assert.equal(escalated.request.risk, 'major')
  const downgraded = requestRepair(state, {
    workspace: '/ws/one',
    feature: 'alpha',
    task: 'alpha/01',
    kind: 'ticket',
    risk: 'routine',
    phenomenon: 'Still major in the ledger.',
    evidence: 'second evidence',
    suggestion: 'Keep the approval requirement.',
    actor: controller,
    now: NOW + 4000,
  })
  assert.equal(downgraded.request.risk, 'major', 'a routine repeat never downgrades a major request')
})

test('only the owning Domain Lead may settle, and only forward from open', () => {
  const state = emptyState()
  const created = requestRepair(state, {
    workspace: '/ws/one',
    feature: 'alpha',
    task: 'alpha/01',
    kind: 'ticket',
    risk: 'routine',
    phenomenon: 'Needs a planning decision.',
    evidence: 'evidence',
    suggestion: 'Decide.',
    actor: controller,
    now: NOW,
  }).request

  // The controller cannot settle its own request.
  assert.throws(
    () => settleRepairRequest(state, {
      id: created.id,
      status: 'accepted',
      actor: controller,
      workspaceMainSessionId: 'controller-session',
      now: NOW,
    }),
    /Only the owning Workspace Domain Lead may settle/u,
  )
  // A Domain Lead that is not the Workspace's recorded Domain Lead cannot settle.
  assert.throws(
    () => settleRepairRequest(state, {
      id: created.id,
      status: 'accepted',
      actor: otherPlanner,
      workspaceMainSessionId: 'planning-session',
      now: NOW,
    }),
    /not other-planning/u,
  )
  // A Workspace with no recorded Domain Lead has no Domain Lead to settle.
  assert.throws(
    () => settleRepairRequest(state, {
      id: created.id,
      status: 'accepted',
      actor: planner,
      workspaceMainSessionId: undefined,
      now: NOW,
    }),
    /Session none/u,
  )
  // The controller role cannot be used to create a settled row either.
  assert.throws(
    () => requestRepair(state, {
      workspace: '/ws/one',
      feature: 'alpha',
      task: 'alpha/02',
      kind: 'ticket',
      risk: 'routine',
      phenomenon: 'Nope.',
      actor: planner,
      now: NOW,
    }),
    /Only the Portfolio Controller Session may create or refresh an open repair request/u,
  )

  const accepted = settleRepairRequest(state, {
    id: created.id,
    status: 'accepted',
    actor: planner,
    workspaceMainSessionId: 'planning-session',
    resolution: 'Reconciled the acceptance with the spec.',
    now: NOW + 1000,
  })
  assert.equal(accepted.status, 'accepted')
  assert.equal(accepted.settledBy, 'planning-session')
  assert.equal(accepted.settledAt, new Date(NOW + 1000).toISOString())
  assert.equal(accepted.resolution, 'Reconciled the acceptance with the spec.')

  // A terminal request is never reopened or settled twice.
  assert.throws(
    () => settleRepairRequest(state, {
      id: created.id,
      status: 'rejected',
      actor: planner,
      workspaceMainSessionId: 'planning-session',
      now: NOW + 2000,
    }),
    /already accepted; only open -> accepted \/ rejected \/ stale is legal/u,
  )
  assert.throws(
    () => settleRepairRequest(state, {
      id: created.id,
      status: 'open',
      actor: planner,
      workspaceMainSessionId: 'planning-session',
      now: NOW + 2000,
    }),
    /may settle a repair request only as accepted, rejected, stale/u,
  )

  // rejected and stale are the other legal forward transitions.
  const rejected = requested({ task: 'alpha/02', phenomenon: 'Reject me.' }).request
  Object.assign(state.requests, { [rejected.id]: rejected })
  assert.equal(settleRepairRequest(state, {
    id: rejected.id,
    status: 'rejected',
    actor: planner,
    workspaceMainSessionId: 'planning-session',
    resolution: 'The spec is right; no change is needed.',
    now: NOW + 3000,
  }).status, 'rejected')

  const stale = requested({ task: 'alpha/03', phenomenon: 'Stale me.' }).request
  Object.assign(state.requests, { [stale.id]: stale })
  assert.equal(settleRepairRequest(state, {
    id: stale.id,
    status: 'stale',
    actor: planner,
    workspaceMainSessionId: 'planning-session',
    now: NOW + 4000,
  }).status, 'stale')
})

test('a major request produces a need_you approval row without entering any execution queue', async () => {
  await withHome('repair-major', async (home) => {
    const root = await mkdtemp(join(tmpdir(), 'repair-major-workspace-'))
    try {
      await mkdir(join(root, '.scratch', 'alpha'), { recursive: true })
      const store = new RepairRequestStore()
      let delegateCalls = 0
      const workspace = {
        async list() {
          return {
            workspaces: [{
              root,
              title: 'Alpha',
              initEligible: false,
              origin: 'discovered' as const,
              planningSessionId: 'planning-session',
              registered: true,
            }],
          }
        },
      } as unknown as WorkspaceOperations
      const tasks = {
        async needYou() {
          return { workspace: root, tasks: [] }
        },
      } as unknown as TaskOperations
      const runs = {
        async delegate() {
          delegateCalls += 1
          throw new Error('a repair request must never enter an execution queue')
        },
      } as unknown as WorkspaceRunOperations
      const ctx = { logger: { warn() {} } } as unknown as Context
      const operations: PortfolioControllerOperations = createPortfolioControllerOperations(ctx, {
        workspace,
        tasks,
        runs,
        repairRequests: store,
      })
      const agent = { id: 'controller-session' } as unknown as Agent
      portfolioControllerScopes.set('controller-session')
      try {
        const routine = await operations.requestRepair({
          agent,
          workspace: root,
          feature: 'alpha',
          task: 'alpha/01',
          kind: 'ticket',
          risk: 'routine',
          phenomenon: 'Routine observation.',
          evidence: 'evidence',
          suggestion: 'suggestion',
        })
        assert.equal(routine.created, true)
        assert.equal(routine.approvalRequired, false)
        assert.equal(routine.needYou, undefined)

        const major = await operations.requestRepair({
          agent,
          workspace: root,
          feature: 'alpha',
          task: 'alpha/02',
          kind: 'authorization',
          risk: 'major',
          phenomenon: 'The requested change moves an authorization boundary.',
          evidence: 'spec open decision 3',
          suggestion: 'Ask the human before changing the boundary.',
        })
        assert.equal(major.created, true)
        assert.equal(major.request.status, 'open')
        assert.equal(major.approvalRequired, true)
        assert.ok(major.needYou)
        assert.equal(major.needYou?.execution, 'needs-approval')
        assert.equal(major.needYou?.risk, 'major')
        assert.equal(major.needYou?.approvalRequired, true)
        assert.equal(major.needYou?.source, 'repair-request')
        assert.equal(major.needYou?.owner, 'human', 'a major repair request is a human-owned row')

        const ledger = await store.read()
        assert.equal(ledger.requests[major.request.id]?.status, 'open')
        assert.equal(openMajorRepairRequests(ledger, root).length, 1)
        assert.equal(delegateCalls, 0, 'requesting a repair never calls the run delegate')

        const needYou = await operations.needYou({ agent, workspace: root })
        const repairRows = needYou.tasks.filter(row => row.source === 'repair-request')
        assert.equal(repairRows.length, 1)
        assert.equal(repairRows[0]?.id, major.request.id)
        assert.equal(repairRows[0]?.execution, 'needs-approval')
        assert.equal(repairRows[0]?.owner, 'human', 'the controller need_you read keeps the human owner')
        assert.match(needYou.message, /need human approval/u)
        assert.match(needYou.message, /not in any execution queue/u)

        // Reading need_you is read-only: the major request stays open.
        assert.equal((await store.read()).requests[major.request.id]?.status, 'open')
      } finally {
        portfolioControllerScopes.clear()
      }
      assert.deepEqual(
        (await readdir(join(home, 'data', 'dsh-superagent-workbench'))).sort(),
        ['repair-requests.json'],
        'the ledger is the only file requestRepair writes',
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

test('requestRepair refuses unknown input with a readable reason', async () => {
  await withHome('repair-invalid', async () => {
    const root = await mkdtemp(join(tmpdir(), 'repair-invalid-workspace-'))
    try {
      await mkdir(join(root, '.scratch', 'alpha'), { recursive: true })
      const store = new RepairRequestStore()
      const workspace = {
        async list() {
          return {
            workspaces: [{
              root,
              title: 'Alpha',
              initEligible: false,
              origin: 'discovered' as const,
              planningSessionId: 'planning-session',
              registered: true,
            }],
          }
        },
      } as unknown as WorkspaceOperations
      const tasks = { async needYou() { return { workspace: root, tasks: [] } } } as unknown as TaskOperations
      const runs = {} as unknown as WorkspaceRunOperations
      const ctx = { logger: { warn() {} } } as unknown as Context
      const operations = createPortfolioControllerOperations(ctx, { workspace, tasks, runs, repairRequests: store })
      const agent = { id: 'controller-session' } as unknown as Agent
      portfolioControllerScopes.set('controller-session')
      const base = {
        agent,
        workspace: root,
        feature: 'alpha',
        task: 'alpha/01',
        kind: 'ticket',
        risk: 'routine',
        phenomenon: 'Observed.',
        evidence: 'evidence',
        suggestion: 'suggestion',
      }
      try {
        await assert.rejects(
          operations.requestRepair({ ...base, workspace: '/not/a/workspace' }),
          /not a Superagent Workspace known to this plugin/u,
        )
        await assert.rejects(
          operations.requestRepair({ ...base, feature: 'missing-feature' }),
          /Unknown feature "missing-feature"/u,
        )
        await assert.rejects(
          operations.requestRepair({ ...base, risk: 'critical' }),
          /Unknown repair-request risk "critical"\. Supported risks: routine, major\./u,
        )
        await assert.rejects(
          operations.requestRepair({ ...base, kind: 'nonsense' }),
          new RegExp(`Unknown repair-request kind "nonsense"\\. Supported kinds: ${REPAIR_REQUEST_KINDS.join(', ')}\\.`, 'u'),
        )
        await assert.rejects(
          operations.requestRepair({ ...base, phenomenon: '   ' }),
          /non-empty phenomenon/u,
        )
        assert.deepEqual((await store.read()).requests, {}, 'a refused call writes nothing')
      } finally {
        portfolioControllerScopes.clear()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

test('repair requests carry cause and files: empty is accepted but never counted, five causes aggregate, path lookup works', async () => {
  await withHome('repair-cause', async (home) => {
    const store = new RepairRequestStore()
    const causes = [...REPAIR_CAUSES]
    for (const [index, cause] of causes.entries()) {
      await store.run(async (state) => requestRepair(state, {
        workspace: '/ws/one',
        feature: 'alpha',
        task: `alpha/0${index + 1}`,
        kind: 'ticket',
        risk: 'routine',
        phenomenon: `Observed ${cause} failure.`,
        evidence: 'evidence',
        suggestion: 'suggestion',
        cause,
        files: [`src/module-${index + 1}.ts`, 'shared/common.ts'],
        actor: controller,
        now: NOW + index * 1000,
      }))
    }
    await store.run(async (state) => requestRepair(state, {
      workspace: '/ws/one',
      feature: 'alpha',
      task: 'alpha/09',
      kind: 'ticket',
      risk: 'routine',
      phenomenon: 'The cause was not determined.',
      actor: controller,
      now: NOW + 9000,
    }))

    const state = await store.read()
    const unclassified = Object.values(state.requests).find(request => request.task === 'alpha/09')
    assert.ok(unclassified)
    assert.equal(unclassified.cause, '', 'a request without a cause is accepted as unclassified')
    assert.deepEqual(unclassified.files, [], 'files is readable as an empty array')

    const aggregation = await store.aggregate()
    assert.equal(aggregation.total, 5)
    assert.deepEqual(aggregation.counts, {
      environment: 1,
      definition: 1,
      code: 1,
      race: 1,
      other: 1,
    }, 'each of the five legal causes gets its own count; the empty cause appears nowhere')

    const byFile = await store.byFile('./src/module-3.ts')
    assert.deepEqual(byFile.map(request => request.task), ['alpha/03'])
    assert.equal(byFile[0]?.cause, 'code')
    assert.equal((await store.byFile('shared/common.ts')).length, 5)
    assert.deepEqual(await store.byFile('src/unknown.ts'), [])

    assert.deepEqual(await store.aggregate({ files: ['src/module-3.ts'] }), {
      total: 1,
      counts: { code: 1 },
    })
    assert.equal((await store.aggregate({ files: [] })).total, 5, 'an empty files filter is not a filter')

    await assert.rejects(
      store.run(async (state) => requestRepair(state, {
        workspace: '/ws/one',
        feature: 'alpha',
        task: 'alpha/10',
        kind: 'ticket',
        risk: 'routine',
        phenomenon: 'Unknown cause attempt.',
        cause: 'hardware',
        actor: controller,
      })),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /Unknown cause "hardware"/u)
        for (const cause of REPAIR_CAUSES) assert.match(error.message, new RegExp(cause, 'u'))
        assert.match(error.message, /empty \(unclassified\)/u)
        assert.equal((error as { code?: string }).code, 'invalid-request')
        return true
      },
    )
    const afterReject = await store.read()
    assert.equal(
      Object.values(afterReject.requests).some(request => request.task === 'alpha/10'),
      false,
      'the rejected write added no record',
    )
    assert.equal(Object.keys(afterReject.requests).length, 6, 'the rejected write changed nothing')

    // A refresh without attribution keeps the stored classification; an explicit
    // value replaces it. Refreshing must never silently erase a person's cause.
    await store.run(async (state) => requestRepair(state, {
      workspace: '/ws/one',
      feature: 'alpha',
      task: 'alpha/01',
      kind: 'ticket',
      risk: 'routine',
      phenomenon: 'Refreshed observation.',
      actor: controller,
      now: NOW + 20000,
    }))
    const preserved = Object.values((await store.read()).requests).find(request => request.task === 'alpha/01')
    assert.equal(preserved?.cause, 'environment')
    assert.deepEqual(preserved?.files, ['src/module-1.ts', 'shared/common.ts'])
    await store.run(async (state) => requestRepair(state, {
      workspace: '/ws/one',
      feature: 'alpha',
      task: 'alpha/01',
      kind: 'ticket',
      risk: 'routine',
      phenomenon: 'Refreshed with a new cause.',
      cause: 'race',
      files: ['src/module-1.ts'],
      actor: controller,
      now: NOW + 30000,
    }))
    const replaced = Object.values((await store.read()).requests).find(request => request.task === 'alpha/01')
    assert.equal(replaced?.cause, 'race')
    assert.deepEqual(replaced?.files, ['src/module-1.ts'])
  })
})

test('an illegal stored cause degrades to unclassified on read and never breaks aggregation or path lookup', async () => {
  await withHome('repair-cause-degrade', async () => {
    const store = new RepairRequestStore()
    const created = await store.run(async (state) => requestRepair(state, {
      workspace: '/ws/one',
      feature: 'alpha',
      task: 'alpha/01',
      kind: 'ticket',
      risk: 'routine',
      phenomenon: 'Observed code failure.',
      cause: 'code',
      files: ['src/degraded.ts'],
      actor: controller,
      now: NOW,
    }))
    const target = repairRequestStatePath()
    const parsed = JSON.parse(await readFile(target, 'utf8')) as RepairRequestState
    parsed.requests[created.request.id]!.cause = 'hardware' as never
    await writeFile(target, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8')

    const reread = await new RepairRequestStore().read()
    assert.equal(reread.requests[created.request.id]?.cause, '', 'an unknown stored value reads as unclassified')
    assert.deepEqual(await new RepairRequestStore().aggregate(), {
      total: 0,
      counts: {},
    })
    assert.deepEqual(
      (await new RepairRequestStore().byFile('src/degraded.ts')).map(request => request.id),
      [created.request.id],
      'files remain readable even when the cause degraded',
    )
  })
})

/**
 * Create one repair request in the check-candidate fixture shape. Different
 * `task`s keep the ledger de-duplication key distinct while cause + files stay
 * shared, which is exactly one recurring class.
 */
async function seedCandidate(
  store: RepairRequestStore,
  options: {
    workspace?: string
    feature?: string
    task: string
    cause?: string
    files?: string[]
    at?: number
  },
): Promise<RepairRequest> {
  const created = await store.run(async (state) => requestRepair(state, {
    workspace: options.workspace ?? '/ws/one',
    feature: options.feature ?? 'alpha',
    task: options.task,
    kind: 'ticket',
    risk: 'routine',
    phenomenon: `Recurring failure on ${options.task}.`,
    cause: options.cause ?? 'code',
    files: options.files ?? ['src/a.ts'],
    actor: controller,
    now: options.at ?? NOW,
  }))
  return created.request
}

test('three same-cause same-file requests become one check candidate; two do not', async () => {
  await withHome('check-candidate-threshold', async () => {
    const store = new RepairRequestStore()
    const first = await seedCandidate(store, {
      task: 'alpha/01',
      files: ['src/b.ts', 'src/a.ts', './src/a.ts'],
      at: NOW,
    })
    const second = await seedCandidate(store, {
      task: 'alpha/02',
      files: ['src/a.ts', 'src/b.ts'],
      at: NOW + 1000,
    })
    assert.deepEqual(await store.checkCandidates(), [], 'two occurrences stay below the threshold')

    const third = await seedCandidate(store, {
      task: 'alpha/03',
      files: ['src/b.ts', 'src/a.ts', 'src/b.ts'],
      at: NOW + 2000,
    })

    const rows = await store.checkCandidates()
    assert.equal(rows.length, 1)
    const row = rows[0]!
    assert.equal(row.workspace, '/ws/one')
    assert.equal(row.cause, 'code')
    assert.deepEqual(
      row.files,
      ['src/a.ts', 'src/b.ts'],
      'file order, duplicates and a leading ./ never split a class',
    )
    assert.equal(row.count, CHECK_CANDIDATE_THRESHOLD)
    assert.deepEqual(
      row.sources.map(source => source.requestId),
      [third.id, second.id, first.id],
      'every occurrence is a source, newest first',
    )
    assert.deepEqual(row.sources.map(source => source.ticket), ['alpha/03', 'alpha/02', 'alpha/01'])
    assert.deepEqual(row.sources.map(source => source.feature), ['alpha', 'alpha', 'alpha'])
    assert.equal(row.latestAt, new Date(NOW + 2000).toISOString(), 'the row carries the latest occurrence time')
    assert.deepEqual(await store.checkCandidates({ workspace: '/ws/one' }), rows)
    assert.deepEqual(await store.checkCandidates({ workspace: '/ws/other' }), [])

    // Unclassified requests never form a class, even at the threshold.
    for (let index = 0; index < 3; index += 1) {
      await store.run(async (state) => requestRepair(state, {
        workspace: '/ws/one',
        feature: 'alpha',
        task: `alpha/1${index}`,
        kind: 'ticket',
        risk: 'routine',
        phenomenon: 'The cause is unknown.',
        files: ['src/unknown.ts'],
        actor: controller,
        now: NOW + 3000 + index,
      }))
    }
    assert.equal(
      (await store.checkCandidates()).length,
      1,
      'unclassified records never enter the list',
    )
  })
})

test('the same cause with different files stays a different class', async () => {
  await withHome('check-candidate-files', async () => {
    const store = new RepairRequestStore()
    await seedCandidate(store, { task: 'alpha/01', files: ['src/a.ts'], at: NOW })
    await seedCandidate(store, { task: 'alpha/02', files: ['src/a.ts'], at: NOW + 1000 })
    await seedCandidate(store, { task: 'alpha/03', files: ['src/b.ts'], at: NOW + 2000 })
    await seedCandidate(store, { task: 'alpha/04', files: ['src/b.ts'], at: NOW + 3000 })
    assert.deepEqual(await store.checkCandidates(), [], 'two classes of two are below the threshold')

    await seedCandidate(store, { task: 'alpha/05', files: ['src/b.ts'], at: NOW + 4000 })
    const rows = await store.checkCandidates()
    assert.equal(rows.length, 1)
    assert.deepEqual(rows[0]!.files, ['src/b.ts'])
    assert.equal(rows[0]!.count, CHECK_CANDIDATE_THRESHOLD)
  })
})

test('filling convertedTo on one member retires the class; clearing it brings the class back', async () => {
  await withHome('check-candidate-convert', async () => {
    const store = new RepairRequestStore()
    const target = await seedCandidate(store, { task: 'alpha/01', files: ['src/a.ts'], at: NOW })
    await seedCandidate(store, { task: 'alpha/02', files: ['src/a.ts'], at: NOW + 1000 })
    await seedCandidate(store, { task: 'alpha/03', files: ['src/a.ts'], at: NOW + 2000 })
    assert.equal((await store.checkCandidates()).length, 1)

    // The controller and a foreign Domain Lead may not record the exit.
    await assert.rejects(
      store.run(async (state) => convertRepairRequest(state, {
        id: target.id,
        convertedTo: 'check/code-a',
        actor: controller,
        workspaceMainSessionId: 'planning-session',
      })),
      /Only the owning Workspace Domain Lead may settle/u,
    )
    await assert.rejects(
      store.run(async (state) => convertRepairRequest(state, {
        id: target.id,
        convertedTo: 'check/code-a',
        actor: otherPlanner,
        workspaceMainSessionId: 'planning-session',
      })),
      /not other-planning/u,
    )
    await assert.rejects(
      store.run(async (state) => convertRepairRequest(state, {
        id: 'missing-request',
        convertedTo: 'check/code-a',
        actor: planner,
        workspaceMainSessionId: 'planning-session',
      })),
      /No repair request "missing-request" is recorded/u,
    )
    await assert.rejects(
      store.run(async (state) => convertRepairRequest(state, {
        id: target.id,
        convertedTo: 'check/two\nlines',
        actor: planner,
        workspaceMainSessionId: 'planning-session',
      })),
      /single-line/u,
    )
    assert.equal((await store.checkCandidates()).length, 1, 'a refused conversion changes nothing')

    await store.run(async (state) => convertRepairRequest(state, {
      id: target.id,
      convertedTo: 'check/code-a',
      actor: planner,
      workspaceMainSessionId: 'planning-session',
    }))
    assert.deepEqual(
      await store.checkCandidates(),
      [],
      'one filled pointer retires the whole (cause, files) class',
    )
    const stored = (await store.read()).requests[target.id]
    assert.equal(stored?.convertedTo, 'check/code-a')
    assert.equal(stored?.status, 'open', 'recording the exit never settles or reopens the request')

    // The pointer is the only credential: clearing it puts the class back.
    await store.run(async (state) => convertRepairRequest(state, {
      id: target.id,
      convertedTo: '',
      actor: planner,
      workspaceMainSessionId: 'planning-session',
    }))
    assert.equal((await store.checkCandidates()).length, 1)
    assert.equal((await store.read()).requests[target.id]?.convertedTo, undefined)
  })
})

test('settling with convertedTo retires only that class', async () => {
  await withHome('check-candidate-settle-convert', async () => {
    const store = new RepairRequestStore()
    const target = await seedCandidate(store, { task: 'alpha/01', files: ['src/a.ts'], at: NOW })
    await seedCandidate(store, { task: 'alpha/02', files: ['src/a.ts'], at: NOW + 1000 })
    await seedCandidate(store, { task: 'alpha/03', files: ['src/a.ts'], at: NOW + 2000 })
    await seedCandidate(store, { task: 'alpha/04', cause: 'race', files: ['src/b.ts'], at: NOW + 3000 })
    await seedCandidate(store, { task: 'alpha/05', cause: 'race', files: ['src/b.ts'], at: NOW + 4000 })
    await seedCandidate(store, { task: 'alpha/06', cause: 'race', files: ['src/b.ts'], at: NOW + 5000 })
    assert.equal((await store.checkCandidates()).length, 2)

    let rejectedState: RepairRequestState | undefined
    await assert.rejects(store.run(async (state) => {
      rejectedState = state
      return settleRepairRequest(state, {
        id: target.id,
        status: 'accepted',
        actor: planner,
        workspaceMainSessionId: 'planning-session',
        resolution: 'Added the missing check.',
        convertedTo: 'check/two\nlines',
        now: NOW + 6000,
      })
    }), /single-line/u)
    assert.equal(
      rejectedState?.requests[target.id]?.status,
      'open',
      'a refused conversion leaves the request untouched',
    )

    await store.run(async (state) => settleRepairRequest(state, {
      id: target.id,
      status: 'accepted',
      actor: planner,
      workspaceMainSessionId: 'planning-session',
      resolution: 'Added the missing check.',
      convertedTo: 'check/code-a',
      now: NOW + 6000,
    }))
    const rows = await store.checkCandidates()
    assert.deepEqual(rows.map(row => row.cause), ['race'])
    const stored = (await store.read()).requests[target.id]
    assert.equal(stored?.convertedTo, 'check/code-a')
    assert.equal(stored?.status, 'accepted')
  })
})

test('check candidates are aggregated per Workspace and never mixed', async () => {
  await withHome('check-candidate-workspace', async () => {
    const store = new RepairRequestStore()
    for (let index = 0; index < 3; index += 1) {
      await seedCandidate(store, {
        workspace: '/ws/one',
        task: `alpha/0${index + 1}`,
        files: ['src/shared.ts'],
        at: NOW + index * 1000,
      })
      await seedCandidate(store, {
        workspace: '/ws/two',
        feature: 'beta',
        task: `beta/0${index + 1}`,
        files: ['src/shared.ts'],
        at: NOW + 10_000 + index * 1000,
      })
    }
    const rows = await store.checkCandidates()
    assert.deepEqual(
      rows.map(row => [row.workspace, row.count]),
      [['/ws/two', 3], ['/ws/one', 3]],
      'identical cause + files in another Workspace is its own class, not merged',
    )
    const one = await store.checkCandidates({ workspace: '/ws/one' })
    assert.equal(one.length, 1)
    assert.equal(one[0]!.workspace, '/ws/one')
    assert.deepEqual(
      one[0]!.sources.map(source => source.ticket),
      ['alpha/03', 'alpha/02', 'alpha/01'],
      'a filtered read only carries that Workspace sources',
    )
    assert.deepEqual(await store.checkCandidates({ workspace: '/ws/three' }), [])
  })
})

test('reading the check-candidate list never creates or rewrites the ledger', async () => {
  await withHome('check-candidate-readonly', async (home) => {
    const target = repairRequestStatePath()
    const store = new RepairRequestStore()
    assert.deepEqual(await store.checkCandidates(), [], 'a missing ledger reads as an empty list')
    await assert.rejects(readFile(target, 'utf8'), /ENOENT/u)

    await seedCandidate(store, { task: 'alpha/01', at: NOW })
    await seedCandidate(store, { task: 'alpha/02', at: NOW + 1000 })
    await seedCandidate(store, { task: 'alpha/03', at: NOW + 2000 })
    const before = await readFile(target, 'utf8')
    const first = await store.checkCandidates()
    assert.equal(first.length, 1)
    assert.deepEqual(
      await new RepairRequestStore().checkCandidates(),
      first,
      'a fresh store reads the same list',
    )
    assert.equal(
      await readFile(target, 'utf8'),
      before,
      'reading the list leaves the ledger byte-identical',
    )
    assert.deepEqual(
      (await readdir(join(home, 'data', 'dsh-superagent-workbench'))).sort(),
      ['repair-requests.json'],
      'reading creates no side files',
    )
  })
})

test('a stored convertedTo survives a fresh read, degrades to one line, and a blank value means not governed', async () => {
  await withHome('repair-converted-to', async () => {
    const store = new RepairRequestStore()
    const governed = await store.run(async (state) => requestRepair(state, {
      workspace: '/ws/one',
      feature: 'alpha',
      task: 'alpha/01',
      kind: 'ticket',
      risk: 'routine',
      phenomenon: 'A merge conflict was caused by a concurrent head move.',
      cause: 'race',
      files: ['src/race.ts'],
      actor: controller,
      now: NOW,
    }))
    const blank = await store.run(async (state) => requestRepair(state, {
      workspace: '/ws/one',
      feature: 'alpha',
      task: 'alpha/02',
      kind: 'ticket',
      risk: 'routine',
      phenomenon: 'Still open.',
      actor: controller,
      now: NOW + 1000,
    }))
    await store.run(async (state) => {
      state.requests[governed.request.id]!.convertedTo = '「验证期 HEAD 移动」修复\nsecond line'
      state.requests[blank.request.id]!.convertedTo = '   '
    })

    const reread = await new RepairRequestStore().read()
    assert.equal(
      reread.requests[governed.request.id]?.convertedTo,
      '「验证期 HEAD 移动」修复 second line',
      'a multi-line stored value degrades to one readable line',
    )
    assert.equal(
      reread.requests[blank.request.id]?.convertedTo,
      undefined,
      'a blank convertedTo means the class is not governed',
    )

    // A refresh without a conversion keeps the person-supplied value.
    await store.run(async (state) => requestRepair(state, {
      workspace: '/ws/one',
      feature: 'alpha',
      task: 'alpha/01',
      kind: 'ticket',
      risk: 'routine',
      phenomenon: 'Refreshed observation.',
      actor: controller,
      now: NOW + 2000,
    }))
    const refreshed = (await store.read()).requests[governed.request.id]
    assert.equal(refreshed?.convertedTo, '「验证期 HEAD 移动」修复 second line')
  })
})

test('the panel approve / reject settles through the shared write, records the resolution and hides the row', async () => {
  const state = emptyState()
  const major = requestRepair(state, {
    workspace: '/ws/one',
    feature: 'alpha',
    task: 'alpha/01',
    kind: 'ticket',
    risk: 'major',
    phenomenon: 'The change moves an authorization boundary.',
    actor: controller,
    now: NOW,
  }).request
  const toReject = requestRepair(state, {
    workspace: '/ws/one',
    feature: 'alpha',
    task: 'alpha/02',
    kind: 'spec',
    risk: 'major',
    phenomenon: 'The spec contradicts itself.',
    actor: controller,
    now: NOW,
  }).request

  const notified: RepairRequest[] = []
  let boundCalls = 0
  const deps = {
    tasks: { async needYou() { return { workspace: '/ws/one', tasks: [] } } },
    workspace: {
      async requireBoundMain() {
        boundCalls += 1
        throw new Error('the panel path must not require a bound caller Session')
      },
      async list() {
        return {
          workspaces: [{
            root: '/ws/one',
            title: 'One',
            initEligible: false,
            origin: 'imported',
            planningSessionId: 'planning-session',
            registered: true,
          }],
        }
      },
    },
    repairRequests: {
      async read() { return state },
      async run<T>(mutate: (current: RepairRequestState) => Promise<T>): Promise<T> {
        return await mutate(state)
      },
    },
    notifySettled: async (request: RepairRequest) => { notified.push(request) },
  } as unknown as WorkspaceRepairDeps

  const accepted = await settleRepairRequestFromPanel(deps, {
    requestId: major.id,
    status: 'accepted',
    resolution: 'Approved after checking the spec.',
    now: NOW + 1000,
  })
  assert.equal(accepted.status, 'accepted')
  assert.equal(accepted.resolution, 'Approved after checking the spec.')
  assert.equal(accepted.settledBy, 'planning-session', 'the owning Workspace Domain Lead is the recorded actor')
  assert.equal(accepted.settledAt, new Date(NOW + 1000).toISOString())
  assert.equal(boundCalls, 0, 'the panel path resolves the owning Domain Lead from the Workspace record')
  assert.deepEqual(notified.map(request => request.id), [major.id], 'the same reverse notification runs')
  assert.deepEqual(
    openMajorRepairRequests(state, '/ws/one').map(request => request.id),
    [toReject.id],
    'the accepted request leaves the open major list (its need_you row disappears)',
  )

  const declined = await settleRepairRequestFromPanel(deps, {
    requestId: toReject.id,
    status: 'rejected',
    resolution: 'The spec explicitly forbids this change.',
    now: NOW + 2000,
  })
  assert.equal(declined.status, 'rejected')
  assert.equal(declined.resolution, 'The spec explicitly forbids this change.')
  assert.equal(openMajorRepairRequests(state, '/ws/one').length, 0, 'no major need-you row is left open')

  const fresh = requestRepair(state, {
    workspace: '/ws/one',
    feature: 'alpha',
    task: 'alpha/03',
    kind: 'config',
    risk: 'major',
    phenomenon: 'A configuration decision needs approval.',
    actor: controller,
    now: NOW,
  }).request
  const before = JSON.stringify(state)

  // An empty (or whitespace) resolution is refused before any ledger write.
  await assert.rejects(
    settleRepairRequestFromPanel(deps, { requestId: fresh.id, status: 'accepted', resolution: '   ' }),
    /resolution must be a non-empty settle note/u,
  )
  assert.equal(JSON.stringify(state), before, 'the empty-resolution refusal writes nothing')

  // stale stays on the Domain Lead's tool; the panel only offers accept / reject.
  await assert.rejects(
    settleRepairRequestFromPanel(deps, { requestId: fresh.id, status: 'stale', resolution: 'No longer relevant.' }),
    /only as accepted or rejected/u,
  )
  // A terminal request is never settled twice.
  await assert.rejects(
    settleRepairRequestFromPanel(deps, { requestId: major.id, status: 'accepted', resolution: 'Again.' }),
    /already accepted/u,
  )
  // An unknown request is refused readably.
  await assert.rejects(
    settleRepairRequestFromPanel(deps, { requestId: 'missing', status: 'accepted', resolution: 'x' }),
    /No repair request "missing" is recorded/u,
  )
  assert.equal(JSON.stringify(state), before, 'every refused panel call leaves the ledger untouched')

  const noLead = {
    ...deps,
    workspace: {
      ...deps.workspace,
      async list() {
        return {
          workspaces: [{
            root: '/ws/one',
            title: 'One',
            initEligible: false,
            origin: 'imported',
            registered: true,
          }],
        }
      },
    },
  } as unknown as WorkspaceRepairDeps
  await assert.rejects(
    settleRepairRequestFromPanel(noLead, { requestId: fresh.id, status: 'accepted', resolution: 'Approve.' }),
    /no recorded Domain Lead Session/u,
  )
  assert.equal(JSON.stringify(state), before, 'a Workspace without a Domain Lead writes nothing')
})

/** The written human text a major repair request carries. */
function humanText(overrides: Record<string, string> = {}) {
  return {
    title: 'Allow the extra write scope',
    decide: '是否允许这张票改 src/outside-scope.ts',
    whyNow: '不改这一处，这次修复重跑仍会被拒。',
    recommendation: '扩大写范围到 src/outside-scope.ts 后重跑。',
    howToReply: '回复 1 同意 / 2 保持原范围 / 3 先挂起',
    ...overrides,
  }
}

test('a major request persists the written title and four lines; a routine request never needs them', () => {
  const routine = requested()
  assert.equal(routine.request.human, undefined, 'a routine request carries no human text and is not refused')

  const major = requested({ risk: 'major', human: humanText() })
  assert.equal(major.request.risk, 'major')
  assert.deepEqual(major.request.human, { ...humanText(), version: 1 })
  assert.equal(major.request.phenomenon, 'The ticket acceptance contradicts the spec.',
    'the technical fields stay untouched beside the written block')
})

test('the written block is validated as a whole: a partial, blank, multi-line or oversized value is refused', () => {
  const cases: [Partial<ReturnType<typeof humanText>>, RegExp][] = [
    [{ title: '' }, /non-empty humanTitle/u],
    [{ decide: '   ' }, /non-empty humanDecide/u],
    [{ whyNow: 'first line\nsecond line' }, /humanWhyNow.*one line/u],
    [{ recommendation: 'x'.repeat(601) }, /humanRecommendation.*longer than 600/u],
    [{ title: 'x'.repeat(121) }, /humanTitle.*longer than 120/u],
  ]
  for (const [overrides, reason] of cases) {
    assert.throws(
      () => requested({ risk: 'major', human: humanText(overrides) }),
      reason,
      `expected a readable refusal for ${JSON.stringify(overrides).slice(0, 40)}`,
    )
  }
  // A caller that passes only part of the block is refused instead of storing a
  // half-written notification.
  assert.throws(
    () => requested({ risk: 'major', human: { ...humanText(), whyNow: undefined as unknown as string } }),
    /requires humanWhyNow: write humanTitle, humanDecide, humanWhyNow/u,
  )
})

test('the written version bumps only when a written value changes; a refresh without the block keeps it', () => {
  const state = emptyState()
  const first = requestRepair(state, {
    workspace: '/ws/one',
    feature: 'alpha',
    task: 'alpha/01',
    kind: 'ticket',
    risk: 'major',
    phenomenon: 'Observed once.',
    human: humanText(),
    actor: controller,
    now: NOW,
  })
  assert.equal(first.created, true)
  const created = requestRepair(state, {
    workspace: '/ws/one',
    feature: 'alpha',
    task: 'alpha/01',
    kind: 'ticket',
    risk: 'major',
    phenomenon: 'Observed again.',
    human: humanText(),
    actor: controller,
    now: NOW + 1000,
  })
  assert.equal(created.created, false)
  assert.equal(created.request.id, first.request.id)
  assert.equal(created.request.human?.version, 1, 'the same text is not a new version')

  const changed = requestRepair(state, {
    workspace: '/ws/one',
    feature: 'alpha',
    task: 'alpha/01',
    kind: 'ticket',
    risk: 'major',
    phenomenon: 'Observed again.',
    human: humanText({ recommendation: '先进 hotfix，再由 dev 合并。' }),
    actor: controller,
    now: NOW + 2000,
  })
  assert.equal(changed.request.human?.version, 2, 'a changed line is a new version')
  assert.equal(changed.request.human?.recommendation, '先进 hotfix，再由 dev 合并。')

  const withoutBlock = requestRepair(state, {
    workspace: '/ws/one',
    feature: 'alpha',
    task: 'alpha/01',
    kind: 'ticket',
    risk: 'major',
    phenomenon: 'Observed a third time.',
    actor: controller,
    now: NOW + 3000,
  })
  assert.equal(withoutBlock.request.human?.version, 2, 'a refresh without the block keeps the stored text')
  assert.equal(withoutBlock.request.human?.title, 'Allow the extra write scope')
})

test('the written block survives a fresh store and an incomplete hand-edited block reads as no human text', async () => {
  await withHome('repair-human', async () => {
    const store = new RepairRequestStore()
    const created = await store.run(async (state) => requestRepair(state, {
      workspace: '/ws/one',
      feature: 'alpha',
      task: 'alpha/01',
      kind: 'ticket',
      risk: 'major',
      phenomenon: 'The ticket acceptance contradicts the spec.',
      human: humanText(),
      actor: controller,
      now: NOW,
    }))
    const reread = await new RepairRequestStore().read()
    assert.deepEqual(reread.requests[created.request.id].human, { ...humanText(), version: 1 })

    // A hand-edited row that lost one line is not a notification source: it
    // reads as "no human text" instead of making the ledger unreadable or
    // falling back to phenomenon / evidence.
    const path = repairRequestStatePath()
    const raw = JSON.parse(await readFile(path, 'utf8'))
    delete raw.requests[created.request.id].human.decide
    await writeFile(path, `${JSON.stringify(raw, null, 2)}\n`, 'utf8')
    const degraded = await new RepairRequestStore().read()
    const record = degraded.requests[created.request.id]
    assert.equal(record.human, undefined)
    assert.equal(record.status, 'open')
    assert.equal(readRepairRequestHuman(record), undefined,
      'the technical fields are never used as a substitute for the written text')
  })
})

test('readRepairRequestHuman returns only a complete written block', () => {
  const major = requested({ risk: 'major', human: humanText() }).request
  assert.deepEqual(readRepairRequestHuman(major), { ...humanText(), version: 1 })
  assert.equal(readRepairRequestHuman(requested().request), undefined)
  const handBuilt = { ...major, human: { ...humanText(), version: 0 } } as RepairRequest
  assert.equal(readRepairRequestHuman(handBuilt), undefined, 'an invalid version is not notifiable')
})

/** Concrete structured choices in the shared 07 shape, written in the Host language. */
function repairOptions(): HumanDecisionOption[] {
  return [
    { id: 'widen', label: '扩大授权范围', role: 'act', consequence: '允许这次修复改到原边界之外的代码。' },
    { id: 'keep', label: '保持原边界', role: 'decline' },
    { id: 'hold', label: '先放着', role: 'hold', consequence: '这次修复暂不继续。' },
  ]
}

test('a major request persists structured options and a recommendation beside the four lines; routine requests never carry them', () => {
  const options = repairOptions()
  const major = requested({
    risk: 'major',
    human: { ...humanText(), options, recommendedOptionId: 'widen' },
  })
  assert.deepEqual(major.request.human, {
    ...humanText(),
    options,
    recommendedOptionId: 'widen',
    version: 1,
  })
  assert.equal(major.request.human?.options?.length, 3)
  assert.equal(major.request.phenomenon, 'The ticket acceptance contradicts the spec.',
    'the structured choices never replace or leak into the technical fields')

  // The legacy four-line contract is unchanged and never invents choices.
  const legacy = requested({ risk: 'major', human: humanText() }).request
  assert.deepEqual(legacy.human, { ...humanText(), version: 1 })
  assert.equal(Object.hasOwn(legacy.human!, 'options'), false)
  assert.equal(Object.hasOwn(legacy.human!, 'recommendedOptionId'), false)

  // A routine request never notifies, so structured choices are refused
  // readably instead of being stored silently without a consumer.
  assert.throws(
    () => requested({
      risk: 'routine',
      human: { ...humanText(), options, recommendedOptionId: 'widen' },
    }),
    /routine repair request cannot carry structured options/u,
  )
  assert.throws(
    () => requested({
      risk: 'routine',
      human: { ...humanText(), recommendedOptionId: 'widen' },
    }),
    /routine repair request cannot carry structured options/u,
  )
})

test('repair options follow the shared 07 validation and a refused selection stores nothing', () => {
  const options = repairOptions()
  const cases: [string, unknown, unknown, RegExp][] = [
    ['one option', [options[0]], undefined, /between 2 and 3 options; got 1/u],
    ['four options', [...options, { id: 'extra', label: '再来一个', role: 'act' }], undefined, /between 2 and 3 options; got 4/u],
    ['duplicate id', [options[0], { ...options[1], id: 'widen' }], undefined, /cannot repeat option id "widen"/u],
    ['duplicate role', [options[0], { ...options[1], role: 'act' }], undefined, /role "act" at most once/u],
    ['unknown role', [options[0], { ...options[1], role: 'approve' }], undefined, /role must be one of/u],
    ['dangling recommendation', options, 'missing', /recommended option "missing" is not one of/u],
    ['recommendation without options', undefined, 'widen', /requires options/u],
    ['oversized label', [options[0], { ...options[1], label: 'x'.repeat(41) }], undefined, /label.*longer than 40/u],
    ['multi-line consequence', [{ ...options[0], consequence: 'first\nsecond' }, options[1]], undefined, /must be one line/u],
  ]
  for (const [label, badOptions, recommendedOptionId, reason] of cases) {
    const state = emptyState()
    assert.throws(
      () => requestRepair(state, {
        workspace: '/ws/one',
        feature: 'alpha',
        task: 'alpha/01',
        kind: 'ticket',
        risk: 'major',
        phenomenon: 'The ticket acceptance contradicts the spec.',
        human: {
          ...humanText(),
          ...(badOptions === undefined
            ? {}
            : { options: badOptions as readonly HumanDecisionOption[] }),
          ...(recommendedOptionId === undefined
            ? {}
            : { recommendedOptionId: String(recommendedOptionId) }),
        },
        actor: controller,
        now: NOW,
      }),
      reason,
      `expected the shared 07 refusal for ${label}`,
    )
    assert.deepEqual(state, emptyState(), `${label} writes nothing`)
  }
})

test('repair option or recommendation changes bump the human version; identical choices do not', () => {
  const state = emptyState()
  const write = (human: Record<string, unknown>, at: number) => requestRepair(state, {
    workspace: '/ws/one',
    feature: 'alpha',
    task: 'alpha/01',
    kind: 'ticket',
    risk: 'major',
    phenomenon: 'Observed again.',
    human: { ...humanText(), ...human },
    actor: controller,
    now: NOW + at,
  })
  const options = repairOptions()
  const created = write({ options, recommendedOptionId: 'widen' }, 0)
  assert.equal(created.request.human?.version, 1)

  const same = write({ options: repairOptions(), recommendedOptionId: 'widen' }, 1000)
  assert.equal(same.request.human?.version, 1, 'the same choices and recommendation are not a new version')

  const withoutBlock = requestRepair(state, {
    workspace: '/ws/one',
    feature: 'alpha',
    task: 'alpha/01',
    kind: 'ticket',
    risk: 'major',
    phenomenon: 'Observed without a human block.',
    actor: controller,
    now: NOW + 2000,
  })
  assert.equal(withoutBlock.request.human?.version, 1, 'a refresh without the block keeps the stored choices')
  assert.deepEqual(withoutBlock.request.human?.options, options)
  assert.equal(withoutBlock.request.human?.recommendedOptionId, 'widen')

  const movedRecommendation = write({ options: repairOptions(), recommendedOptionId: 'keep' }, 3000)
  assert.equal(movedRecommendation.request.human?.version, 2, 'a changed recommendation is a new version')
  assert.equal(movedRecommendation.request.human?.recommendedOptionId, 'keep')

  const relabeled = repairOptions()
  relabeled[0]!.label = '扩大这张票的写范围'
  const changedLabel = write({ options: relabeled, recommendedOptionId: 'keep' }, 4000)
  assert.equal(changedLabel.request.human?.version, 3, 'a changed option label is a new version')
  assert.equal(changedLabel.request.human?.options?.[0]?.label, '扩大这张票的写范围')

  const reconsequence = repairOptions()
  reconsequence[0]!.consequence = '允许这次修复改到原边界之外的代码后重跑一次。'
  const changedConsequence = write({ options: reconsequence, recommendedOptionId: 'keep' }, 5000)
  assert.equal(changedConsequence.request.human?.version, 4, 'a changed consequence is a new version')
  assert.equal(changedConsequence.request.human?.options?.[0]?.consequence, reconsequence[0]!.consequence)

  const rerolled = repairOptions()
  rerolled[1] = { ...rerolled[1]!, role: 'hold' }
  // Keep roles unique: the third option becomes the decline choice.
  rerolled[2] = { ...rerolled[2]!, role: 'decline' }
  const changedRole = write({ options: rerolled, recommendedOptionId: 'keep' }, 6000)
  assert.equal(changedRole.request.human?.version, 5, 'a changed role is a new version')
  assert.deepEqual(changedRole.request.human?.options?.map(option => option.role), ['act', 'hold', 'decline'])

  const renamed = repairOptions().map(option => (
    option.id === 'widen' ? { ...option, id: 'expand' } : option
  ))
  const changedId = write({ options: renamed, recommendedOptionId: 'expand' }, 7000)
  assert.equal(changedId.request.human?.version, 6, 'a changed option id and recommendation bump once')
  assert.equal(changedId.request.human?.recommendedOptionId, 'expand')

  const removed = write({ recommendedOptionId: undefined }, 8000)
  assert.equal(removed.request.human?.version, 7, 'removing the structured choices is a visible change')
  assert.equal(Object.hasOwn(removed.request.human!, 'options'), false)
  assert.equal(Object.hasOwn(removed.request.human!, 'recommendedOptionId'), false)
  assert.equal(removed.request.human?.title, humanText().title, 'the four lines themselves stay intact')
})

test('structured choices survive a fresh store read and an invalid stored selection degrades to no human text', async () => {
  await withHome('repair-human-options', async () => {
    const options = repairOptions()
    const store = new RepairRequestStore()
    const created = await store.run(async (state) => requestRepair(state, {
      workspace: '/ws/one',
      feature: 'alpha',
      task: 'alpha/01',
      kind: 'ticket',
      risk: 'major',
      phenomenon: 'The ticket acceptance contradicts the spec.',
      human: { ...humanText(), options, recommendedOptionId: 'widen' },
      actor: controller,
      now: NOW,
    }))
    const reread = await new RepairRequestStore().read()
    const record = reread.requests[created.request.id]!
    assert.deepEqual(record.human, {
      ...humanText(),
      options,
      recommendedOptionId: 'widen',
      version: 1,
    })
    assert.deepEqual(readRepairRequestHuman(record)?.options, options)
    assert.equal(readRepairRequestHuman(record)?.recommendedOptionId, 'widen')

    // A hand-edited selection that no longer passes the shared 07 rules makes
    // the written block unreadable as human text instead of crashing the
    // ledger read or handing the notification adapter invalid choices.
    const path = repairRequestStatePath()
    const raw = JSON.parse(await readFile(path, 'utf8'))
    raw.requests[created.request.id].human.recommendedOptionId = 'missing'
    await writeFile(path, `${JSON.stringify(raw, null, 2)}\n`, 'utf8')
    const degraded = await new RepairRequestStore().read()
    const degradedRecord = degraded.requests[created.request.id]!
    assert.equal(degradedRecord.human, undefined)
    assert.equal(degradedRecord.status, 'open')
    assert.equal(degradedRecord.risk, 'major')
    assert.equal(degradedRecord.phenomenon, 'The ticket acceptance contradicts the spec.',
      'the technical fields stay readable and are never used as human text')
    assert.equal(readRepairRequestHuman(degradedRecord), undefined)
  })
})
