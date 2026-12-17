import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  RUN_GRANT_TTL_MS,
  expireRunGrants,
  issueRunGrant,
  revokeRunGrant,
  validateRunGrantStart,
} from '../src/run-grant.js'
import type { RunGrantRecord, RunGrantState } from '../src/run-grant.js'

const NOW = Date.parse('2026-12-17T00:00:00.000Z')
const WORKSPACE = '/workspace/example'

function emptyState(): RunGrantState {
  return { version: 1, grants: {} }
}

function issue(state: RunGrantState, feature = 'demo', now = NOW, orchestrator?: string) {
  const result = issueRunGrant(state, {
    workspace: WORKSPACE,
    feature,
    authorizedBy: 'main-session',
    ...(orchestrator === undefined ? {} : { orchestrator }),
    invocationSeq: 7,
    now,
  })
  if (!result.ok) throw new Error(result.message)
  return result.grant
}

function start(state: RunGrantState, grant: RunGrantRecord, overrides: Record<string, unknown> = {}) {
  return validateRunGrantStart(state, {
    grantId: grant.id,
    workspace: WORKSPACE,
    feature: grant.feature,
    orchestrator: 'main-session',
    now: NOW,
    ...overrides,
  })
}

function failureCode(result: ReturnType<typeof start>): string {
  assert.equal(result.ok, false)
  if (result.ok) throw new Error('expected a grant failure')
  return result.code
}

test('issues a durable grant record with the required fields and a 24 hour expiry', () => {
  const state = emptyState()
  const grant = issue(state, 'demo', NOW, 'orchestrator-1')
  assert.deepEqual(Object.keys(grant).sort(), [
    'authorizedBy',
    'expiresAt',
    'feature',
    'id',
    'invocationSeq',
    'issuedAt',
    'orchestrator',
    'status',
    'workspace',
  ])
  assert.equal(grant.workspace, WORKSPACE)
  assert.equal(grant.feature, 'demo')
  assert.equal(grant.authorizedBy, 'main-session')
  assert.equal(grant.orchestrator, 'orchestrator-1')
  assert.equal(grant.status, 'issued')
  assert.equal(grant.issuedAt, new Date(NOW).toISOString())
  assert.equal(grant.expiresAt, new Date(NOW + RUN_GRANT_TTL_MS).toISOString())
  assert.equal(state.grants[grant.id], grant)
})

test('start validation rejects a missing, expired, revoked, mismatched or already-started grant with stable codes', () => {
  const state = emptyState()
  const grant = issue(state, 'demo', NOW, 'orchestrator-1')

  assert.equal(failureCode(start(state, grant, { grantId: undefined })), 'grant-missing')
  assert.equal(failureCode(start(state, grant, { grantId: 'does-not-exist' })), 'grant-missing')
  assert.equal(failureCode(start(state, grant, { workspace: '/workspace/other' })), 'grant-mismatch')
  assert.equal(failureCode(start(state, grant, { feature: 'other' })), 'grant-mismatch')
  assert.equal(failureCode(start(state, grant, { orchestrator: 'another-session' })), 'grant-mismatch')
  assert.equal(start(state, grant, { orchestrator: 'orchestrator-1' }).ok, true)

  const expired = issue(state, 'expired', NOW)
  assert.equal(failureCode(start(state, expired, { now: NOW + RUN_GRANT_TTL_MS })), 'grant-expired')
  assert.equal(expireRunGrants(state, NOW + RUN_GRANT_TTL_MS).some(entry => entry.id === expired.id), true)
  assert.equal(state.grants[expired.id]?.status, 'expired')

  const revoked = issue(state, 'revoked', NOW)
  revokeRunGrant(state, revoked.id, { at: new Date(NOW).toISOString(), reason: 'completed' })
  assert.equal(failureCode(start(state, revoked)), 'grant-revoked')

  const started = issue(state, 'started', NOW)
  started.status = 'started'
  started.startedAt = new Date(NOW).toISOString()
  assert.equal(failureCode(start(state, started)), 'grant-already-started')
})

test('expiry only blocks an unstarted grant and never turns a started grant into expired', () => {
  const state = emptyState()
  const grant = issue(state, 'demo', NOW)
  grant.status = 'started'
  grant.startedAt = new Date(NOW).toISOString()
  grant.startedBy = 'main-session'

  expireRunGrants(state, NOW + RUN_GRANT_TTL_MS * 10)
  assert.equal(grant.status, 'started')
  const result = start(state, grant, { now: NOW + RUN_GRANT_TTL_MS * 10 })
  assert.equal(result.ok, false)
  if (result.ok) throw new Error('a started grant cannot start a second run')
  assert.equal(result.code, 'grant-already-started')
})

test('a started grant resumes its suspended run only through the explicit suspended-resume path', () => {
  const state = emptyState()
  const grant = issue(state, 'demo', NOW, 'orchestrator-1')
  grant.status = 'started'
  grant.startedAt = new Date(NOW).toISOString()
  grant.startedBy = 'orchestrator-1'

  // Without the explicit suspended-run confirmation a started grant is still
  // exactly one run and cannot be started again.
  assert.equal(
    failureCode(start(state, grant, { orchestrator: 'orchestrator-1' })),
    'grant-already-started',
  )
  const resumed = start(state, grant, { orchestrator: 'orchestrator-1', allowSuspendedResume: true })
  assert.equal(resumed.ok, true, 'the same grant resumes a waiting-integration run')
  assert.equal(state.grants[grant.id]?.status, 'started')

  // Resumption never bypasses the binding checks.
  assert.equal(
    failureCode(start(state, grant, { orchestrator: 'another-session', allowSuspendedResume: true })),
    'grant-mismatch',
  )
  assert.equal(
    failureCode(start(state, grant, { workspace: '/workspace/other', allowSuspendedResume: true })),
    'grant-mismatch',
  )

  revokeRunGrant(state, grant.id, { at: new Date(NOW).toISOString(), reason: 'completed' })
  assert.equal(
    failureCode(start(state, grant, { orchestrator: 'orchestrator-1', allowSuspendedResume: true })),
    'grant-revoked',
  )
})

test('only one active grant may exist per feature', () => {
  const state = emptyState()
  const first = issue(state, 'demo', NOW)

  const duplicate = issueRunGrant(state, {
    workspace: WORKSPACE,
    feature: 'demo',
    authorizedBy: 'main-session',
    invocationSeq: 8,
    now: NOW + 1,
  })
  assert.equal(duplicate.ok, false)
  if (duplicate.ok) throw new Error('a feature cannot have two active grants')
  assert.equal(duplicate.code, 'grant-duplicate')
  assert.equal(duplicate.details.grantId, first.id)
  assert.equal(Object.keys(state.grants).length, 1)

  const otherFeature = issue(state, 'other', NOW)
  assert.equal(otherFeature.status, 'issued')
  assert.equal(Object.keys(state.grants).length, 2)

  first.status = 'started'
  const whileStarted = issueRunGrant(state, {
    workspace: WORKSPACE,
    feature: 'demo',
    authorizedBy: 'main-session',
    invocationSeq: 9,
    now: NOW + 2,
  })
  assert.equal(whileStarted.ok, false)
  assert.equal(whileStarted.code, 'grant-duplicate')
})

test('a revoked or expired grant allows a new grant for the feature', () => {
  const state = emptyState()
  const first = issue(state, 'demo', NOW)
  revokeRunGrant(state, first.id, { at: new Date(NOW).toISOString(), reason: 'stopped' })
  const second = issue(state, 'demo', NOW + 1)
  assert.notEqual(second.id, first.id)

  revokeRunGrant(state, second.id)
  const third = issue(state, 'demo', NOW + 2)
  assert.equal(start(state, third, { now: NOW + 2 }).ok, true)

  // An expired unstarted grant is swept by the next issuance.
  const expired = issue(state, 'expired', NOW + 3)
  const next = issue(state, 'expired', NOW + 3 + RUN_GRANT_TTL_MS + 1)
  assert.notEqual(next.id, expired.id)
  assert.equal(state.grants[expired.id]?.status, 'expired')
})

test('a grant is bound to its authorizing Session and optional orchestrator', () => {
  const state = emptyState()
  const unbound = issue(state, 'demo', NOW)
  assert.equal('orchestrator' in unbound, false)
  assert.equal(start(state, unbound, { orchestrator: 'any-session' }).ok, true)
  assert.equal(start(state, unbound, { orchestrator: undefined }).ok, true)

  const bound = issue(state, 'bound', NOW, 'orchestrator-2')
  assert.equal(start(state, bound, { orchestrator: 'orchestrator-2' }).ok, true)
  const mismatch = start(state, bound, { orchestrator: 'orchestrator-1' })
  assert.equal(mismatch.ok, false)
  if (!mismatch.ok) assert.equal(mismatch.code, 'grant-mismatch')
})
