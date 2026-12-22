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
  recordIntegrationQueueStallRepair,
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
import type { IntegrationQueueStallEvidence } from '../src/integration-queue.js'
import {
  createPortfolioControllerOperations,
  portfolioControllerScopes,
} from '../src/portfolio-controller.js'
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

test('a stalled integration queue item leaves one config repair request with the same evidence', async () => {
  const state = emptyState()
  const store = {
    async read() { return state },
    async run<T>(mutate: (current: RepairRequestState) => Promise<T> | T): Promise<T> {
      return await mutate(state)
    },
  } as unknown as RepairRequestStore
  const evidence: IntegrationQueueStallEvidence = {
    reasons: ['duration', 'heartbeat'],
    requestId: 'req-stalled',
    kind: 'verify' as const,
    task: 'alpha/01',
    elapsedMs: 16 * 60_000,
    startedAt: '2026-12-18T00:00:00.000Z',
    heartbeatAt: '2026-12-18T00:12:55.000Z',
    heartbeatAgeMs: 3 * 60_000 + 5_000,
    thresholdMs: 15 * 60_000,
    heartbeatThresholdMs: 3 * 60_000,
    outputTail: 'line 1\n✓ 512 tests passed',
    stalledAt: '2026-12-18T00:16:00.000Z',
  }
  const first = await recordIntegrationQueueStallRepair({
    store,
    workspace: '/ws/one',
    feature: 'alpha',
    request: { id: 'req-stalled', kind: 'verify', task: 'alpha/01' },
    evidence,
    requestedBy: 'orchestrator-session',
    now: NOW,
  })
  assert.equal(first.created, true)
  assert.equal(first.request.kind, 'config', 'a stall is a config-class observation')
  assert.equal(first.request.risk, 'routine')
  assert.equal(first.request.status, 'open')
  assert.equal(first.request.cause, 'environment', 'a stall may be an environment problem')
  assert.equal(first.request.requestedBy, 'orchestrator-session')
  assert.match(first.request.phenomenon, /verify alpha\/01 \(request req-stalled\) stalled/u)
  assert.match(first.request.phenomenon, /16m 0s elapsed \(threshold 15m 0s\)/u)
  assert.match(first.request.evidence, /Last heartbeat: .*\(3m 5s ago\); heartbeat threshold 3m 0s/u)
  assert.match(first.request.evidence, /Recent output tail: line 1\n✓ 512 tests passed/u)
  assert.match(first.request.evidence, /cancel-queue-request/u, 'the Domain Lead is told the human exit')

  // The ledger dedupe key refreshes the same open row, not a second one.
  const again = await recordIntegrationQueueStallRepair({
    store,
    workspace: '/ws/one',
    feature: 'alpha',
    request: { id: 'req-stalled', kind: 'verify', task: 'alpha/01' },
    evidence,
    requestedBy: 'orchestrator-session',
    now: NOW + 1_000,
  })
  assert.equal(again.created, false)
  assert.equal(Object.keys(state.requests).length, 1)

  // The Host may write an observation but never settle: that stays the Domain Lead's.
  assert.throws(
    () => settleRepairRequest(state, {
      id: first.request.id,
      status: 'accepted',
      actor: { role: 'host', sessionId: 'orchestrator-session' },
      workspaceMainSessionId: 'planning-session',
      now: NOW + 2_000,
    }),
    /Domain Lead/u,
  )
})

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

        const ledger = await store.read()
        assert.equal(ledger.requests[major.request.id]?.status, 'open')
        assert.equal(openMajorRepairRequests(ledger, root).length, 1)
        assert.equal(delegateCalls, 0, 'requesting a repair never calls the run delegate')

        const needYou = await operations.needYou({ agent, workspace: root })
        const repairRows = needYou.tasks.filter(row => row.source === 'repair-request')
        assert.equal(repairRows.length, 1)
        assert.equal(repairRows[0]?.id, major.request.id)
        assert.equal(repairRows[0]?.execution, 'needs-approval')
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
