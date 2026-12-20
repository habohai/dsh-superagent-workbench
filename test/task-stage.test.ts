import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  conflictingReportNeeds,
  deriveTaskStage,
  executionStateForReportStatus,
  latestWorkerReportEntry,
  runDispatchFailedNeedYouRow,
  RUN_DISPATCH_FAILED_ROW_PREFIX,
} from '../src/task-stage.js'
import type { ExecutionEntry } from '../src/task-tickets.js'

test('a done ticket is always ended, even when an old Report asked for a person', () => {
  assert.deepEqual(deriveTaskStage({ execution: 'done' }), { stage: 'ended' })
  assert.deepEqual(
    deriveTaskStage({ execution: 'done', reportStatus: 'done', needs: ['review'] }),
    { stage: 'ended' },
  )
  assert.deepEqual(
    deriveTaskStage({ execution: 'done', reportStatus: 'failed', needs: ['blocked'] }),
    { stage: 'ended' },
  )
})

test('draft is idle even when a legacy Report status or needs asks for a person', () => {
  assert.deepEqual(deriveTaskStage({ execution: 'draft' }), { stage: 'idle' })
  for (const reportStatus of ['done', 'blocked', 'needs-decision', 'failed']) {
    assert.deepEqual(
      deriveTaskStage({ execution: 'draft', reportStatus }),
      { stage: 'idle' },
      `draft ignores legacy reportStatus ${reportStatus}`,
    )
  }
  for (const needs of [['blocked'], ['answer'], ['review'], ['answer', 'blocked']] as const) {
    assert.deepEqual(
      deriveTaskStage({ execution: 'draft', needs: [...needs] }),
      { stage: 'idle' },
      `draft ignores legacy needs ${needs.join(',')}`,
    )
  }
  assert.deepEqual(
    deriveTaskStage({ execution: 'draft', reportStatus: 'blocked', needs: ['blocked'] }),
    { stage: 'idle' },
  )
  assert.deepEqual(
    deriveTaskStage({ execution: 'draft', reportStatus: 'needs-decision', needs: ['answer'] }),
    { stage: 'idle' },
  )
  assert.deepEqual(
    deriveTaskStage({ execution: 'draft', reportStatus: 'failed', needs: ['blocked'] }),
    { stage: 'idle' },
  )
})

test('pending is idle (waiting on dependencies) and never person, even with needs', () => {
  assert.deepEqual(deriveTaskStage({ execution: 'pending' }), { stage: 'idle' })
  assert.deepEqual(
    deriveTaskStage({ execution: 'pending', reportStatus: 'blocked', needs: ['blocked'] }),
    { stage: 'idle' },
  )
  assert.deepEqual(
    deriveTaskStage({ execution: 'pending', reportStatus: 'needs-decision', needs: ['answer'] }),
    { stage: 'idle' },
  )
})

test('running is working and never person, even while a Report already needs a person', () => {
  assert.deepEqual(deriveTaskStage({ execution: 'running' }), { stage: 'working' })
  assert.deepEqual(
    deriveTaskStage({ execution: 'running', reportStatus: 'done', needs: ['review'] }),
    { stage: 'working' },
  )
  assert.deepEqual(
    deriveTaskStage({ execution: 'running', reportStatus: 'needs-decision', needs: ['answer'] }),
    { stage: 'working' },
  )
})

test('needs-decision is person/answer from state or Report status without needs', () => {
  assert.deepEqual(
    deriveTaskStage({ execution: 'needs-decision' }),
    { stage: 'person', waitsFor: 'answer' },
  )
  assert.deepEqual(
    deriveTaskStage({ execution: 'needs-decision', reportStatus: 'needs-decision', needs: ['answer'] }),
    { stage: 'person', waitsFor: 'answer' },
  )
  // Old tickets without needs fall back to the execution state.
  assert.deepEqual(
    deriveTaskStage({ execution: 'needs-decision', reportStatus: 'needs-decision' }),
    { stage: 'person', waitsFor: 'answer' },
  )
})

test('review (waiting for Host auto-integration) is working from state, status, or needs', () => {
  assert.deepEqual(deriveTaskStage({ execution: 'review' }), { stage: 'working' })
  assert.deepEqual(
    deriveTaskStage({ execution: 'review', reportStatus: 'done' }),
    { stage: 'working' },
  )
  assert.deepEqual(
    deriveTaskStage({ execution: 'review', reportStatus: 'done', needs: ['review'] }),
    { stage: 'working' },
  )
})

test('blocked and failed are person/blocked from state or Report status', () => {
  assert.deepEqual(deriveTaskStage({ execution: 'blocked' }), { stage: 'person', waitsFor: 'blocked' })
  assert.deepEqual(
    deriveTaskStage({ execution: 'blocked', reportStatus: 'blocked' }),
    { stage: 'person', waitsFor: 'blocked' },
  )
  assert.deepEqual(
    deriveTaskStage({ execution: 'failed', reportStatus: 'failed', needs: ['blocked'] }),
    { stage: 'person', waitsFor: 'blocked' },
  )
  assert.deepEqual(deriveTaskStage({ execution: 'failed' }), { stage: 'person', waitsFor: 'blocked' })
})

test('structured needs are consulted before the execution-state fallback in fixed order', () => {
  assert.deepEqual(
    deriveTaskStage({ execution: 'blocked', reportStatus: 'blocked', needs: ['answer', 'blocked'] }),
    { stage: 'person', waitsFor: 'answer' },
  )
  assert.deepEqual(
    deriveTaskStage({ execution: 'blocked', reportStatus: 'blocked', needs: ['review', 'blocked'] }),
    { stage: 'person', waitsFor: 'blocked' },
    'a leftover review need never outranks the blocked execution state',
  )
  assert.deepEqual(
    deriveTaskStage({ execution: 'blocked', reportStatus: 'done', needs: ['review'] }),
    { stage: 'person', waitsFor: 'blocked' },
    'a review need alone is not a person signal; the blocked state still is',
  )
  assert.deepEqual(
    deriveTaskStage({ execution: 'review', reportStatus: 'done', needs: ['review'] }),
    { stage: 'working' },
  )
  assert.deepEqual(
    deriveTaskStage({ execution: 'review', reportStatus: 'done', needs: ['unknown'] as never }),
    { stage: 'working' },
  )
})

test('an unknown execution state is idle rather than a false person signal', () => {
  assert.deepEqual(
    deriveTaskStage({ execution: 'something-else', reportStatus: 'done', needs: ['review'] }),
    { stage: 'idle' },
  )
})

test('Report status maps to the documented execution state', () => {
  assert.equal(executionStateForReportStatus('done'), 'review')
  assert.equal(executionStateForReportStatus('blocked'), 'blocked')
  assert.equal(executionStateForReportStatus('needs-decision'), 'needs-decision')
  assert.equal(executionStateForReportStatus('failed'), 'failed')
})

test('conflicting needs are rejected with a clear reason', () => {
  for (const [status, needs] of [
    ['done', ['blocked']],
    ['done', ['answer']],
    ['blocked', ['review']],
    ['needs-decision', ['review']],
    ['failed', ['answer']],
  ] as const) {
    const reason = conflictingReportNeeds({
      needs: [...needs],
      reportStatus: status,
      execution: 'running',
    })
    assert.ok(reason !== undefined, `${status} + ${needs.join(',')} is rejected`)
    assert.match(reason, /conflicts with Report status/)
  }
  assert.equal(
    conflictingReportNeeds({ needs: ['review'], reportStatus: 'done', execution: 'running' }),
    undefined,
  )
})

test('needs conflicting with the ticket execution state are rejected', () => {
  const terminal = conflictingReportNeeds({ needs: ['review'], reportStatus: 'done', execution: 'done' })
  assert.ok(terminal !== undefined)
  assert.match(terminal, /done/)
  assert.match(terminal, /cannot reopen or reclassify/)

  const pending = conflictingReportNeeds({ needs: ['blocked'], reportStatus: 'blocked', execution: 'pending' })
  assert.ok(pending !== undefined)
  assert.match(pending, /pending/)

  const mismatched = conflictingReportNeeds({ needs: ['blocked'], reportStatus: 'blocked', execution: 'review' })
  assert.ok(mismatched !== undefined)
  assert.match(mismatched, /review/)
})

test('consistent needs for running or already-mapped tickets are accepted', () => {
  assert.equal(conflictingReportNeeds({ needs: ['review'], reportStatus: 'done', execution: 'running' }), undefined)
  assert.equal(conflictingReportNeeds({ needs: ['review'], reportStatus: 'done', execution: 'review' }), undefined)
  assert.equal(conflictingReportNeeds({ needs: ['answer'], reportStatus: 'needs-decision', execution: 'needs-decision' }), undefined)
  assert.equal(conflictingReportNeeds({ needs: ['blocked'], reportStatus: 'blocked', execution: 'blocked' }), undefined)
  assert.equal(conflictingReportNeeds({ needs: ['blocked'], reportStatus: 'failed', execution: 'failed' }), undefined)
  // Absent needs never conflict: old tickets need no backfill.
  assert.equal(conflictingReportNeeds({ needs: [], reportStatus: 'blocked', execution: 'pending' }), undefined)
  assert.equal(conflictingReportNeeds({ reportStatus: 'blocked', execution: 'pending' }), undefined)
})

test('the latest Worker Report is chosen by execution number and ignores non-Worker entries', () => {
  const entries: ExecutionEntry[] = [
    { execution: 1, status: 'blocked', worker: 'worker-1', verification: [] },
    { execution: 2, status: 'blocked', worker: 'none', verification: [] },
    { execution: 3, status: 'done', worker: 'worker-1', needs: ['review'], verification: [] },
  ]
  assert.equal(latestWorkerReportEntry(entries)?.execution, 3)
  assert.equal(latestWorkerReportEntry([entries[1]!]), undefined)
})

test('a run that stopped before dispatch derives a blocked need-you row carrying its stopMessage', () => {
  const row = runDispatchFailedNeedYouRow({
    feature: 'demo',
    message: 'Task demo/01 could not be prepared or dispatched: not clean: README.md',
  })
  assert.equal(row.id, `${RUN_DISPATCH_FAILED_ROW_PREFIX}demo`)
  assert.equal(row.feature, 'demo')
  assert.equal(row.waitsFor, 'blocked')
  assert.match(row.title, /README\.md/)
  assert.match(row.message, /README\.md/)
  const fallback = runDispatchFailedNeedYouRow({ feature: 'demo', message: '  ' })
  assert.match(fallback.message, /stopped before dispatch/i)
})
