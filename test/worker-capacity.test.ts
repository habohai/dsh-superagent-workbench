import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GlobalWorkerCapacityLimiter, hostWorkerCapacity } from '../src/worker-capacity.js'
import type { WorkerCapacityWait } from '../src/worker-capacity.js'

test('queues over the global Worker cap with a readable reason and hands freed slots out FIFO', async () => {
  const capacity = new GlobalWorkerCapacityLimiter(2)
  const first = capacity.tryAcquire()
  const second = capacity.tryAcquire()
  assert.ok(first)
  assert.ok(second)
  assert.equal(capacity.tryAcquire(), undefined, 'the cap refuses a third immediate slot')
  assert.equal(capacity.active, 2)

  const waits: WorkerCapacityWait[] = []
  const third = capacity.acquire({ onQueued: wait => waits.push(wait) })
  const fourth = capacity.acquire({ onQueued: wait => waits.push(wait) })
  assert.equal(waits.length, 2, 'both over-cap dispatches queue instead of failing')
  assert.match(waits[0]?.reason ?? '', /worker\.globalMaxConcurrent=2/u)
  assert.match(waits[0]?.reason ?? '', /queued at position 1/u)
  assert.equal(waits[0]?.active, 2)
  assert.equal(waits[0]?.limit, 2)
  assert.equal(waits[1]?.queued, 2)
  assert.equal(capacity.queued, 2)

  first.release()
  const thirdSlot = await third
  assert.equal(capacity.active, 2, 'the freed slot went to the first queued dispatch')
  assert.equal(capacity.queued, 1)

  thirdSlot.release()
  thirdSlot.release()
  assert.equal(capacity.active, 2, 'releasing a slot is idempotent')
  second.release()
  const fourthSlot = await fourth
  assert.equal(capacity.active, 1)
  fourthSlot.release()
  assert.equal(capacity.active, 0)
})

test('rejects a non-positive or non-integer global Worker cap', () => {
  assert.throws(() => new GlobalWorkerCapacityLimiter(0), /globalMaxConcurrent/u)
  assert.throws(() => new GlobalWorkerCapacityLimiter(1.5), /globalMaxConcurrent/u)
  assert.throws(() => new GlobalWorkerCapacityLimiter(Number.NaN), /globalMaxConcurrent/u)
})

test('publishes the current Host-wide limiter snapshot for run capacity accounting', () => {
  const capacity = new GlobalWorkerCapacityLimiter(3)
  assert.equal(hostWorkerCapacity(), capacity, 'the newest Host-wide limiter is the observed one')
  assert.equal(hostWorkerCapacity()?.active, 0)
  const slot = capacity.tryAcquire()
  assert.ok(slot)
  assert.equal(hostWorkerCapacity()?.active, 1, 'active is GlobalWorkerCapacity.active, not a Worker estimate')
  assert.equal(hostWorkerCapacity()?.limit, 3)
  slot.release()
  assert.equal(hostWorkerCapacity()?.active, 0)

  const replacement = new GlobalWorkerCapacityLimiter(5)
  assert.equal(hostWorkerCapacity(), replacement, 'a later plugin mount replaces the published limiter')
})
