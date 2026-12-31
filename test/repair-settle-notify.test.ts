import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  buildRepairReport,
  readRepairReport,
  settleWorkspaceRepairRequest,
} from '../src/repair-command.js'
import type { WorkspaceRepairDeps } from '../src/repair-command.js'
import { SessionNotificationQueue, buildSessionNotificationCard } from '../src/session-notifications.js'
import type { RepairRequest, RepairRequestState } from '../src/repair-requests.js'

const WORKSPACE = '/ws/repair-notify'
const PLANNING_SESSION = 'planning-session'
const CONTROLLER_SESSION = 'controller-session'

function request(overrides: Partial<RepairRequest> & { id: string }): RepairRequest {
  return {
    workspace: WORKSPACE,
    feature: 'demo',
    task: 'demo/01',
    kind: 'ticket',
    risk: 'routine',
    status: 'open',
    phenomenon: 'The acceptance contradicts the spec.',
    evidence: '.scratch/demo/issues/01.md line 12',
    suggestion: 'Reconcile the acceptance with the spec.',
    createdAt: '2026-12-19T06:00:00.000Z',
    requestedBy: CONTROLLER_SESSION,
    ...overrides,
  }
}

function ledger(...requests: RepairRequest[]): RepairRequestState {
  return {
    version: 1,
    requests: Object.fromEntries(requests.map(entry => [entry.id, entry])),
  }
}

function planningAgent(): Agent {
  return { id: PLANNING_SESSION } as unknown as Agent
}

/** Serialize the settle write the way `RepairRequestStore.run` does. */
function settleDeps(state: RepairRequestState, workspaceRoot: string = WORKSPACE): WorkspaceRepairDeps {
  let tail: Promise<unknown> = Promise.resolve()
  return {
    tasks: {
      async needYou() {
        return { workspace: workspaceRoot, tasks: [] }
      },
    },
    workspace: {
      async requireBoundMain() {
        return {
          workspace: {
            root: workspaceRoot,
            planningSessionId: PLANNING_SESSION,
          },
        }
      },
    },
    repairRequests: {
      async read() {
        return state
      },
      run<T>(mutate: (current: RepairRequestState) => Promise<T>): Promise<T> {
        const next = tail.then(() => mutate(state))
        tail = next.then(() => undefined, () => undefined)
        return next
      },
    },
  } as unknown as WorkspaceRepairDeps
}

test('settling writes the terminal Host state and sends no notification at all', async () => {
  const state = ledger(request({ id: 'open-1' }))
  const deps = settleDeps(state)

  const settled = await settleWorkspaceRepairRequest(deps, {
    agent: planningAgent(),
    requestId: 'open-1',
    status: 'accepted',
    resolution: 'Applied the acceptance fix.',
    reference: 'commit abc123',
  })

  assert.equal(settled.status, 'accepted')
  assert.equal(settled.resolution, 'Applied the acceptance fix.')
  assert.equal(settled.reference, 'commit abc123')
  assert.equal(settled.settledBy, PLANNING_SESSION)
  assert.equal(typeof settled.settledAt, 'string')
  assert.equal(state.requests['open-1']?.status, 'accepted', 'the Host ledger is the durable terminal state')

  // No `sessionController.prompt` seam exists on the settle path and no
  // notifier is installed by default. The only way anything is called is an
  // explicitly injected test hook, which production does not pass.
  assert.equal(Object.hasOwn(deps, 'notifySettled'), false)
})

test('the settled request stays readable from Host state (read report and ledger)', async () => {
  // A real Workspace whose `.scratch/demo` is an active feature: the live
  // directory exists and carries no `.archive.json` marker, so the read view
  // must keep the settled request visible.
  const workspace = await mkdtemp(join(tmpdir(), 'repair-settle-notify-'))
  try {
    await mkdir(join(workspace, '.scratch', 'demo'), { recursive: true })
    const state = ledger(request({ id: 'open-1', workspace }))
    const deps = settleDeps(state, workspace)
    const settled = await settleWorkspaceRepairRequest(deps, {
      agent: planningAgent(),
      requestId: 'open-1',
      status: 'rejected',
      resolution: 'The proposed change contradicts the spec.',
    })

    const report = await readRepairReport(deps, { agent: planningAgent() })
    assert.equal(state.requests['open-1']?.workspace, workspace)
    assert.equal(report.workspace, workspace)
    assert.equal(report.open.length, 0, 'the terminal request is no longer an open request')
    assert.equal(report.recent.rejected?.task, settled.task)
    assert.equal(report.recent.rejected?.status, 'rejected')
    assert.equal(report.recent.rejected?.resolution, 'The proposed change contradicts the spec.')

    const rebuilt = buildRepairReport({
      workspace,
      tickets: [],
      requests: Object.values(state.requests),
    })
    assert.equal(rebuilt.open.length, 0)
    assert.equal(rebuilt.recent.rejected?.task, settled.task)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('the pure informational settlement path cannot enter the shared actionable card queue', async () => {
  const deliveries: unknown[] = []
  const queue = new SessionNotificationQueue((delivery) => {
    deliveries.push(delivery)
  })
  const informational = {
    kind: 'repair-settled',
    lane: `dl-repair:${WORKSPACE}`,
    feature: '*',
    action: 'settle',
    disposition: 'informational' as const,
    version: 'settled-1',
    preview: 'Repair request open-1 was settled as accepted.',
    next: 'Nothing to do: the Host already handled this settle.',
    read: { t: 'superagent_repair', a: 'read', w: WORKSPACE },
  }
  const result = queue.enqueue({
    target: { sessionId: CONTROLLER_SESSION, kind: 'agent' },
    notification: informational,
  })
  assert.deepEqual(result, { queued: false, reason: 'informational' })
  assert.equal(queue.size(), 0)
  const flushed = await queue.flush()
  assert.deepEqual(flushed, { delivered: [], skipped: [] })
  assert.deepEqual(deliveries, [], 'pure information is never sent, never wakes, never enters context')

  // The same facts would build a valid card only if someone deliberately
  // classified them as actionable; production no longer does.
  const card = buildSessionNotificationCard({ ...informational, disposition: 'actionable' }, new Date(0))
  assert.equal(card.k, 'repair-settled')
  assert.equal(card.r.t, 'superagent_repair')
})

test('the old repair-settle notification surface is gone from planning-wakeup', async () => {
  const planning = await import('../src/planning-wakeup.js')
  for (const name of [
    'REPAIR_SETTLE_NOTIFICATION_MARKER',
    'REPAIR_SETTLE_NOTIFICATION_REQUEST_PREFIX',
    'buildRepairSettleNotificationPrompt',
    'createRepairSettlementNotifier',
    'RepairSettleNotificationStore',
    'repairSettleNotificationStatePath',
    'repairSettleNotificationKey',
  ]) {
    assert.equal(Object.hasOwn(planning, name), false, `${name} must no longer be exported`)
  }
})
