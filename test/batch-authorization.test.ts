import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  BATCH_ITEM_TTL_MS,
  createBatchRecord,
  endFinishedBatches,
  findBatchItem,
  revokeUnstartedBatchItems,
  sweepExpiredBatchItems,
} from '../src/batch-authorization.js'
import type { BatchAuthorizationState, BatchRecord } from '../src/batch-authorization.js'

const NOW = Date.parse('2026-12-17T00:00:00.000Z')

function newBatch(): BatchRecord {
  return createBatchRecord({
    authorizedBy: 'controller-session',
    invocationSeq: 11,
    items: [
      { workspace: '/ws/one', feature: 'alpha' },
      { workspace: '/ws/two', feature: 'beta' },
    ],
    now: NOW,
  })
}

function stateOf(batch: BatchRecord): BatchAuthorizationState {
  return { version: 1, batches: { [batch.id]: batch }, sessions: {} }
}

test('one authorizing command creates a pending item per (workspace, feature) with its own 24 hour deadline', () => {
  const batch = newBatch()
  assert.equal(batch.authorizedBy, 'controller-session')
  assert.equal(batch.invocationSeq, 11)
  assert.equal(batch.allReady, false)
  assert.equal(batch.items.length, 2)
  assert.notEqual(batch.items[0]!.id, batch.items[1]!.id)
  for (const item of batch.items) {
    assert.equal(item.status, 'pending')
    assert.equal(item.submittedAt, new Date(NOW).toISOString())
    assert.equal(item.expiresAt, new Date(NOW + BATCH_ITEM_TTL_MS).toISOString())
  }
  assert.deepEqual(
    batch.items.map(item => [item.workspace, item.feature]),
    [['/ws/one', 'alpha'], ['/ws/two', 'beta']],
  )
  assert.equal(findBatchItem(batch, '/ws/two', 'beta'), batch.items[1])
  assert.equal(findBatchItem(batch, '/ws/two', 'alpha'), undefined)
})

test('expiry only moves unstarted items to expired', () => {
  const batch = newBatch()
  batch.items[0]!.status = 'started'
  batch.items[0]!.grantId = 'grant-1'
  const state = stateOf(batch)
  const at = NOW + BATCH_ITEM_TTL_MS

  const expired = sweepExpiredBatchItems(state, at)
  assert.deepEqual(expired.map(item => item.feature), ['beta'])
  assert.equal(batch.items[0]!.status, 'started', 'a started run is never expired')
  assert.equal(batch.items[0]!.grantId, 'grant-1')
  assert.equal(batch.items[1]!.status, 'expired')
  assert.equal(batch.items[1]!.expiredAt, new Date(at).toISOString())
  assert.equal(batch.items[1]!.result, 'expired')
  assert.equal(batch.updatedAt, new Date(at).toISOString())

  // Sweeping again is idempotent and does not re-list the item.
  assert.deepEqual(sweepExpiredBatchItems(state, at + 1000), [])
})

test('expiry leaves a not-yet-due pending item and terminal items untouched', () => {
  const batch = newBatch()
  batch.items[1]!.status = 'completed'
  const state = stateOf(batch)

  assert.deepEqual(sweepExpiredBatchItems(state, NOW + BATCH_ITEM_TTL_MS - 1), [])
  assert.equal(batch.items[0]!.status, 'pending')
  assert.equal(batch.items[1]!.status, 'completed')

  // At the deadline the unstarted item expires; the terminal item is left alone.
  const expired = sweepExpiredBatchItems(state, NOW + BATCH_ITEM_TTL_MS)
  assert.deepEqual(expired.map(item => item.feature), ['alpha'])
  assert.equal(batch.items[1]!.status, 'completed')
})

test('an unparsable deadline is treated as expired rather than pending forever', () => {
  const batch = newBatch()
  batch.items[0]!.expiresAt = 'not-a-date'
  const state = stateOf(batch)
  // An unparsable deadline is treated as expired rather than leaving the
  // item pending forever.
  const expired = sweepExpiredBatchItems(state, NOW)
  assert.deepEqual(expired.map(item => item.feature), ['alpha'])
})

test('revoke only moves pending items to revoked; started items continue', () => {
  const batch = newBatch()
  batch.items[0]!.status = 'started'
  batch.items[0]!.grantId = 'grant-1'
  const at = new Date(NOW + 1000).toISOString()

  const revoked = revokeUnstartedBatchItems(batch, { at, reason: 'human revoked' })
  assert.deepEqual(revoked.map(item => item.feature), ['beta'])
  assert.equal(batch.items[0]!.status, 'started', 'a started run is never revoked')
  assert.equal(batch.items[0]!.grantId, 'grant-1')
  assert.equal(batch.items[1]!.status, 'revoked')
  assert.equal(batch.items[1]!.revokedAt, at)
  assert.equal(batch.items[1]!.reason, 'human revoked')
  assert.equal(batch.revokedAt, at)
  assert.equal(batch.updatedAt, at)
})

test('allReady records whether the items were resolved from the human all-ready command', () => {
  const batch = createBatchRecord({
    authorizedBy: 'controller-session',
    invocationSeq: 12,
    allReady: true,
    items: [{ workspace: '/ws/one', feature: 'alpha' }],
    now: NOW,
  })
  assert.equal(batch.allReady, true)
  assert.equal(batch.items[0]!.status, 'pending')
})


test('a batch ends once no pending or started item remains and the end marker is idempotent', () => {
  const batch = newBatch()
  const state = stateOf(batch)
  assert.deepEqual(endFinishedBatches(state, NOW), [], 'a batch with pending items has not ended')
  batch.items[0]!.status = 'started'
  batch.items[1]!.status = 'completed'
  assert.deepEqual(endFinishedBatches(state, NOW + 1000), [], 'a started item keeps the batch open')
  batch.items[0]!.status = 'completed'
  const ended = endFinishedBatches(state, NOW + 2000)
  assert.equal(ended.length, 1)
  assert.equal(batch.endedAt, new Date(NOW + 2000).toISOString())
  assert.deepEqual(endFinishedBatches(state, NOW + 3000), [], 'a repeated call is a no-op')
  assert.equal(batch.endedAt, new Date(NOW + 2000).toISOString())
})
