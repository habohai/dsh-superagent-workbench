import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import {
  REPAIR_REQUEST_KINDS,
  RepairRequestStore,
  openMajorRepairRequests,
  repairRequestKey,
  repairRequestStatePath,
  requestRepair,
  settleRepairRequest,
} from '../src/repair-requests.js'
import type {
  RepairRequestActor,
  RepairRequestState,
} from '../src/repair-requests.js'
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

test('only the owning planning Session may settle, and only forward from open', () => {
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
    /Only the owning Workspace planning Session may settle/u,
  )
  // A planning Session that is not the Workspace's recorded planning Session cannot settle.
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
  // A Workspace with no recorded planning Session has no planning Session to settle.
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
