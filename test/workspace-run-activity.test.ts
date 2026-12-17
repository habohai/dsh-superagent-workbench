import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DEFAULT_WORKSPACE_RUN_HEARTBEAT_TIMEOUT_MS,
  WorkspaceRunActivity,
  workspaceRunLeaseKey,
} from '../src/workspace-run-activity.js'
import type { WorkspaceRunActivityStore } from '../src/workspace-run-activity.js'
import type { WorkspaceRunState } from '../src/workspace-run.js'

const ROOT = '/workspace/example'
const NOW = Date.parse('2026-12-17T00:00:00.000Z')

/** In-memory stand-in for the serialized run state store. */
class MemoryRunStateStore implements WorkspaceRunActivityStore {
  state: WorkspaceRunState = { version: 1, sessions: {}, runs: {}, leases: {} }
  private tail: Promise<void> = Promise.resolve()

  async read(): Promise<WorkspaceRunState> {
    return structuredClone(this.state)
  }

  run<T>(mutate: (state: WorkspaceRunState) => Promise<T>): Promise<T> {
    const task = async () => {
      const next = structuredClone(this.state)
      const result = await mutate(next)
      this.state = next
      return result
    }
    const scheduled = this.tail.then(task, task)
    this.tail = scheduled.then(() => undefined, () => undefined)
    return scheduled
  }
}

function clock(start = NOW) {
  const state = { now: start }
  return {
    state,
    now: () => state.now,
    advance(ms: number) { state.now += ms },
  }
}

test('the durable lease records holder, kind and heartbeat and refuses while the holder is active and fresh', async () => {
  const store = new MemoryRunStateStore()
  const time = clock()
  const held = new WorkspaceRunActivity({
    store,
    heartbeatTimeoutMs: 1_000,
    now: time.now,
    isHolderActive: () => true,
  })
  const lease = await held.tryAcquire(ROOT, 'run', 'orchestrator-1')
  assert.ok(lease, 'the first activity acquires the lease')
  assert.equal(lease.holder, 'orchestrator-1')

  const record = (await store.read()).leases[ROOT]
  assert.equal(record?.kind, 'run')
  assert.equal(record?.holder, 'orchestrator-1')
  assert.equal(record?.heartbeatAt, new Date(NOW).toISOString())
  assert.equal(record?.heartbeatCount, 0)

  assert.equal(await held.tryAcquire(ROOT, 'recovery', 'main-session'), undefined,
    'the in-process map refuses a second activity')
  const other = new WorkspaceRunActivity({
    store,
    heartbeatTimeoutMs: 1_000,
    now: time.now,
    isHolderActive: () => true,
  })
  assert.equal(await other.tryAcquire(ROOT, 'recovery', 'main-session'), undefined,
    'a fresh durable lease with a live holder refuses even without a shared in-process map')

  time.advance(600)
  assert.equal(await lease.heartbeat(), new Date(time.state.now).toISOString())
  time.advance(700)
  assert.equal(await other.tryAcquire(ROOT, 'recovery', 'main-session'), undefined,
    'the refreshed heartbeat keeps a live holder active past the original deadline')
  assert.equal((await store.read()).leases[ROOT]?.heartbeatCount, 1)
})

test('a stale heartbeat is reclaimed with its stated reason and the old lease can no longer write', async () => {
  const store = new MemoryRunStateStore()
  const time = clock()
  const held = new WorkspaceRunActivity({
    store,
    heartbeatTimeoutMs: 1_000,
    now: time.now,
    isHolderActive: () => true,
  })
  const first = await held.tryAcquire(ROOT, 'run', 'orchestrator-1')
  assert.ok(first)
  time.advance(1_001)

  const other = new WorkspaceRunActivity({
    store,
    heartbeatTimeoutMs: 1_000,
    now: time.now,
    isHolderActive: () => true,
  })
  const reclaimed = await other.tryAcquire(ROOT, 'recovery', 'main-session')
  assert.ok(reclaimed, 'an expired heartbeat is reclaimable')
  assert.ok(reclaimed.reclaimed, 'the reclaim carries its reason')
  assert.match(reclaimed.reclaimed.reason, /heartbeat/iu)
  assert.match(reclaimed.reclaimed.reason, /exceeds/iu)
  assert.match(reclaimed.reclaimed.reason, /timeout/iu)
  assert.equal(reclaimed.reclaimed.heartbeatExpired, true)
  assert.equal(reclaimed.reclaimed.holderActive, true)
  assert.equal(reclaimed.reclaimed.holder, 'orchestrator-1')
  assert.equal(reclaimed.reclaimed.heartbeatTimeoutMs, 1_000)
  assert.equal(reclaimed.reclaimed.leaseId, first.id)

  const record = (await store.read()).leases[ROOT]
  assert.equal(record?.holder, 'main-session')
  assert.equal(record?.kind, 'recovery')
  assert.notEqual(record?.id, first.id)

  const before = record?.heartbeatAt
  time.advance(100)
  assert.equal(await first.heartbeat(), undefined, 'a reclaimed lease heartbeat is a no-op')
  assert.equal((await store.read()).leases[ROOT]?.heartbeatAt, before)
  await first.release()
  assert.equal((await store.read()).leases[ROOT]?.holder, 'main-session',
    'the old lease release cannot delete the new holder')

  await reclaimed.release()
  assert.equal((await store.read()).leases[ROOT], undefined)
})

test('a stale in-process lease can be reclaimed after its heartbeat expires', async () => {
  const store = new MemoryRunStateStore()
  const time = clock()
  const activity = new WorkspaceRunActivity({
    store,
    heartbeatTimeoutMs: 1_000,
    now: time.now,
    isHolderActive: () => true,
  })
  const first = await activity.tryAcquire(ROOT, 'run', 'orchestrator-1')
  assert.ok(first)
  time.advance(1_001)

  const second = await activity.tryAcquire(ROOT, 'run', 'orchestrator-2')
  assert.ok(second)
  assert.match(second.reclaimed?.reason ?? '', /heartbeat/iu)
  assert.equal(second.reclaimed?.holder, 'orchestrator-1')
  assert.equal(await activity.activeHolder(ROOT), 'orchestrator-2')
})

test('a live-but-idle holder is refused and a dead holder is reclaimed even with a fresh heartbeat', async () => {
  const store = new MemoryRunStateStore()
  const time = clock()
  const holderActive = (holder: string) => holder === 'live-main'
  const first = new WorkspaceRunActivity({
    store,
    heartbeatTimeoutMs: DEFAULT_WORKSPACE_RUN_HEARTBEAT_TIMEOUT_MS,
    now: time.now,
    isHolderActive: holderActive,
  })
  const dead = await first.tryAcquire(ROOT, 'run', 'orchestrator-gone')
  assert.ok(dead)

  const second = new WorkspaceRunActivity({
    store,
    heartbeatTimeoutMs: DEFAULT_WORKSPACE_RUN_HEARTBEAT_TIMEOUT_MS,
    now: time.now,
    isHolderActive: holderActive,
  })
  const reclaimed = await second.tryAcquire(ROOT, 'recovery', 'live-main')
  assert.ok(reclaimed, 'an inactive holder makes the lease stale without waiting for the timeout')
  assert.equal(reclaimed.reclaimed?.holderActive, false)
  assert.equal(reclaimed.reclaimed?.heartbeatExpired, false)
  assert.match(reclaimed.reclaimed?.reason ?? '', /not live/iu)
  assert.match(reclaimed.reclaimed?.reason ?? '', /within/iu)

  const snapshot = await second.snapshot(ROOT)
  assert.equal(snapshot?.holder, 'live-main')
  assert.equal(snapshot?.valid, true, 'the live holder and fresh heartbeat make the new lease valid')
  assert.equal(snapshot?.holderActive, true)

  const refused = await new WorkspaceRunActivity({
    store,
    heartbeatTimeoutMs: DEFAULT_WORKSPACE_RUN_HEARTBEAT_TIMEOUT_MS,
    now: time.now,
    isHolderActive: holderActive,
  }).tryAcquire(ROOT, 'run', 'someone-else')
  assert.equal(refused, undefined, 'the live replacement holder still blocks')
})

test('releasing a lease is idempotent and clears the durable record', async () => {
  const store = new MemoryRunStateStore()
  const activity = new WorkspaceRunActivity({ store, isHolderActive: () => true })
  const lease = await activity.tryAcquire(ROOT, 'run', 'orchestrator-1')
  assert.ok(lease)
  await lease.release()
  await lease.release()
  assert.equal((await store.read()).leases[ROOT], undefined)
  assert.equal(activity.activeKind(ROOT), undefined)
  assert.ok(await activity.tryAcquire(ROOT, 'run', 'orchestrator-2'),
    'the released Workspace can be acquired again immediately')
})

test('the lease is feature-level: two features of one Workspace run in parallel and the same feature only once', async () => {
  const store = new MemoryRunStateStore()
  const time = clock()
  const activity = new WorkspaceRunActivity({
    store,
    heartbeatTimeoutMs: 1_000,
    now: time.now,
    isHolderActive: () => true,
  })
  const alpha = await activity.tryAcquire(ROOT, 'run', 'orchestrator-alpha', 'alpha')
  const beta = await activity.tryAcquire(ROOT, 'run', 'orchestrator-beta', 'beta')
  assert.ok(alpha, 'feature alpha acquires its lease')
  assert.ok(beta, 'feature beta acquires its lease in the same Workspace')

  const state = await store.read()
  assert.equal(state.leases[workspaceRunLeaseKey(ROOT, 'alpha')]?.holder, 'orchestrator-alpha')
  assert.equal(state.leases[workspaceRunLeaseKey(ROOT, 'beta')]?.holder, 'orchestrator-beta')
  assert.equal(state.leases[ROOT], undefined, 'no legacy Workspace-level record is written')
  assert.equal(await activity.tryAcquire(ROOT, 'run', 'another-alpha', 'alpha'), undefined,
    'the same feature still allows only one run')
  assert.equal(await activity.activeHolder(ROOT, 'alpha'), 'orchestrator-alpha')
  assert.equal((await activity.snapshot(ROOT, 'beta'))?.holder, 'orchestrator-beta')

  // A second activity instance sees the same durable feature leases.
  const other = new WorkspaceRunActivity({
    store,
    heartbeatTimeoutMs: 1_000,
    now: time.now,
    isHolderActive: () => true,
  })
  assert.equal(await other.tryAcquire(ROOT, 'run', 'other-alpha', 'alpha'), undefined,
    'a fresh durable alpha lease refuses an overlapping started run')
  const gamma = await other.tryAcquire(ROOT, 'run', 'orchestrator-gamma', 'gamma')
  assert.ok(gamma, 'a third feature still runs in parallel')

  await alpha.release()
  assert.ok(await activity.tryAcquire(ROOT, 'run', 'another-alpha', 'alpha'),
    'releasing alpha allows the next alpha run while beta keeps its lease')
  assert.equal((await store.read()).leases[workspaceRunLeaseKey(ROOT, 'beta')]?.holder, 'orchestrator-beta')
})

test('a legacy {root} lease record is still read: a valid record blocks every feature and a stale one is reclaimed', async () => {
  const store = new MemoryRunStateStore()
  const time = clock()
  await store.run(async (state) => {
    state.leases[ROOT] = {
      id: 'legacy-lease',
      kind: 'run',
      holder: 'legacy-holder',
      acquiredAt: new Date(NOW - 500).toISOString(),
      heartbeatAt: new Date(NOW).toISOString(),
      heartbeatCount: 1,
    }
  })
  const activity = new WorkspaceRunActivity({
    store,
    heartbeatTimeoutMs: 1_000,
    now: time.now,
    isHolderActive: () => true,
  })
  assert.equal(await activity.tryAcquire(ROOT, 'run', 'new-holder', 'alpha'), undefined,
    'a valid legacy Workspace lease blocks any feature')
  const legacySnapshot = await activity.snapshot(ROOT, 'alpha')
  assert.equal(legacySnapshot?.holder, 'legacy-holder', 'a feature snapshot reads the legacy record')
  assert.equal(legacySnapshot?.valid, true)

  time.advance(1_001)
  const reclaimed = await activity.tryAcquire(ROOT, 'run', 'new-holder', 'alpha')
  assert.ok(reclaimed, 'an expired legacy Workspace lease is reclaimable')
  assert.equal(reclaimed.reclaimed?.leaseId, 'legacy-lease')
  assert.match(reclaimed.reclaimed?.reason ?? '', /heartbeat/iu)
  const state = await store.read()
  assert.equal(state.leases[ROOT], undefined, 'the stale legacy Workspace lease was removed')
  assert.equal(state.leases[workspaceRunLeaseKey(ROOT, 'alpha')]?.holder, 'new-holder')
  assert.ok(await activity.tryAcquire(ROOT, 'run', 'beta-holder', 'beta'),
    'another feature still runs after the legacy record was reclaimed')
})
