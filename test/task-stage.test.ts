import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  TASK_STAGES,
  TASK_WAITING_ON_KINDS,
  authorizationNeedYouRow,
  conflictingReportNeeds,
  CONTRACT_TAG_MISSING_ROW_PREFIX,
  deriveTaskStage,
  deriveWaitingOn,
  derivedNeedYouRowOwner,
  executionStateForReportStatus,
  latestWorkerReportEntry,
  normalizeWaitingOn,
  needYouRowHint,
  needYouTicketKind,
  ORCHESTRATOR_FAILURE_ROW_PREFIX,
  ORCHESTRATOR_REPORT_MISSING_ROW_PREFIX,
  orchestratorFailureNeedYouRow,
  runDispatchFailedNeedYouRow,
  RUN_DISPATCH_FAILED_ROW_PREFIX,
  runNeedsDecisionNeedYouRow,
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

test('the stage set includes waiting and names the three waiting kinds', () => {
  assert.deepEqual([...TASK_STAGES], ['person', 'working', 'waiting', 'idle', 'ended'])
  assert.deepEqual([...TASK_WAITING_ON_KINDS], ['ticket', 'feature', 'slot'])
})

test('a ticket blocked by an unfinished ticket derives waitingOn.kind=ticket', () => {
  const waitingOn = deriveWaitingOn({
    blockedBy: [
      { raw: '01', resolved: true, taskId: 'demo/01', execution: 'done' },
      { raw: '03', resolved: true, taskId: 'demo/03', execution: 'pending' },
    ],
  })
  assert.deepEqual(waitingOn, { kind: 'ticket', ref: 'demo/03' })
  assert.deepEqual(
    deriveTaskStage({ execution: 'pending', waitingOn }),
    { stage: 'waiting', waitingOn: { kind: 'ticket', ref: 'demo/03' } },
  )
})

test('a ticket waiting for another feature derives waitingOn.kind=feature', () => {
  const waitingOn = deriveWaitingOn({ feature: 'alpha', ready: false })
  assert.deepEqual(waitingOn, { kind: 'feature', ref: 'alpha' })
  assert.deepEqual(
    deriveTaskStage({ execution: 'pending', waitingOn }),
    { stage: 'waiting', waitingOn: { kind: 'feature', ref: 'alpha' } },
  )
})

test('a ready ticket with no free Worker slot derives waitingOn.kind=slot', () => {
  const waitingOn = deriveWaitingOn({ ready: true, slotAvailable: false })
  assert.deepEqual(waitingOn, { kind: 'slot', ref: '' })
  assert.deepEqual(
    deriveTaskStage({ execution: 'pending', waitingOn }),
    { stage: 'waiting', waitingOn: { kind: 'slot', ref: '' } },
  )
  // A ready ticket with a free slot has no wait condition at all.
  assert.equal(deriveWaitingOn({ ready: true, slotAvailable: true }), undefined)
})

test('deriveTaskStage checks waiting before person, even with blocked traces on the ticket', () => {
  const waitingOn = { kind: 'ticket' as const, ref: 'demo/03' }
  // Execution-state blocked evidence, a blocked Report status, and blocked
  // needs are all present: the self-healing wait still wins.
  assert.deepEqual(
    deriveTaskStage({ execution: 'blocked', reportStatus: 'blocked', needs: ['blocked'], waitingOn }),
    { stage: 'waiting', waitingOn },
  )
  assert.deepEqual(
    deriveTaskStage({ execution: 'pending', reportStatus: 'failed', needs: ['blocked'], waitingOn }),
    { stage: 'waiting', waitingOn },
  )
  // Without waiting evidence those same traces are a person row.
  assert.deepEqual(
    deriveTaskStage({ execution: 'blocked', reportStatus: 'blocked', needs: ['blocked'] }),
    { stage: 'person', waitsFor: 'blocked' },
  )
})

test('a malformed waitingOn is dropped so it cannot hide a real person row', () => {
  assert.equal(normalizeWaitingOn({ kind: 'ticket', ref: '  ' }), undefined)
  assert.equal(normalizeWaitingOn({ kind: 'unknown', ref: '03' }), undefined)
  assert.deepEqual(normalizeWaitingOn({ kind: 'slot', ref: '' }), { kind: 'slot', ref: '' })
  assert.deepEqual(
    deriveTaskStage({
      execution: 'blocked',
      needs: ['blocked'],
      waitingOn: { kind: 'ticket', ref: '' },
    }),
    { stage: 'person', waitsFor: 'blocked' },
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

test('only the orchestrator-failure derived row is owned by a human; its sibling derived rows stay domain-lead', () => {
  for (const kind of ['launch-failed', 'run-start-failed', 'model-error'] as const) {
    const row = orchestratorFailureNeedYouRow({ feature: 'demo', kind, message: 'the orchestrator could not run' })
    assert.equal(row.id, `${ORCHESTRATOR_FAILURE_ROW_PREFIX}demo`, `${kind}: the real failure row id`)
    assert.equal(derivedNeedYouRowOwner(row.id), 'human', `${kind}: the real failure row goes to 待你处理`)
  }
  const reportMissing = orchestratorFailureNeedYouRow({
    feature: 'demo',
    kind: 'report-missing',
    message: 'the orchestrator finished without a report',
  })
  assert.equal(reportMissing.id, `${ORCHESTRATOR_REPORT_MISSING_ROW_PREFIX}demo`)
  assert.equal(derivedNeedYouRowOwner(reportMissing.id), 'domain-lead')
  const tagMissing = orchestratorFailureNeedYouRow({
    feature: 'demo',
    kind: 'contract-tag-missing',
    message: 'the contract repository has no contract tag',
  })
  assert.equal(tagMissing.id, `${CONTRACT_TAG_MISSING_ROW_PREFIX}demo`)
  assert.equal(derivedNeedYouRowOwner(tagMissing.id), 'domain-lead')

  const runDecision = runNeedsDecisionNeedYouRow({ feature: 'demo', message: 'the overall review recorded findings' })
  assert.equal(derivedNeedYouRowOwner(runDecision.id), 'domain-lead')
  const dispatchFailed = runDispatchFailedNeedYouRow({ feature: 'demo', message: 'the worktree is not clean' })
  assert.equal(dispatchFailed.id, `${RUN_DISPATCH_FAILED_ROW_PREFIX}demo`)
  assert.equal(derivedNeedYouRowOwner(dispatchFailed.id), 'domain-lead')
  assert.equal(derivedNeedYouRowOwner('verify-lock-stalled:request-1'), 'domain-lead')
})

test('a dropped ticket is terminal and never a person row or a self-healing wait', () => {
  assert.deepEqual(deriveTaskStage({ execution: 'dropped' }), { stage: 'ended' })
  assert.deepEqual(
    deriveTaskStage({ execution: 'dropped', reportStatus: 'blocked', needs: ['blocked'] }),
    { stage: 'ended' },
    'a dropped ticket is a human decision, not a blocked report',
  )
  assert.equal(
    deriveWaitingOn({
      blockedBy: [{ raw: '03', resolved: true, taskId: 'demo/03', execution: 'dropped' }],
    }),
    undefined,
    'a dropped prerequisite can never finish, so it is not a self-healing wait',
  )
})

test('the prerequisite-dropped blocked cause has its own need-you guidance', () => {
  assert.equal(
    needYouTicketKind({ waitsFor: 'blocked', execution: 'blocked', blockedCause: 'prerequisite-dropped' }),
    'prerequisite-dropped',
  )
  assert.match(needYouRowHint('prerequisite-dropped', 'zh'), /前置票已取消/u)
  assert.match(needYouRowHint('prerequisite-dropped', 'en'), /prerequisite was cancelled/u)
})

test('the authorization need-you row names the ready ticket and explains authorizing and revoking', () => {
  const ready = [{
    id: 'verify-config/05',
    title: 'Verify failure attribution',
    whatToBuild: 'Attribute a failed verification to its command.',
  }]
  const en = authorizationNeedYouRow({ feature: 'verify-config', ready, language: 'en' })
  assert.equal(en.id, 'authorization:verify-config')
  assert.match(en.title, /verify-config\/05/u)
  assert.match(en.title, /Verify failure attribution/u)
  assert.match(en.title, /what to build: Attribute a failed verification to its command\./u)
  assert.match(en.title, /row disappears after authorizing/u)
  assert.match(en.title, /auto-start a run/u)
  assert.match(en.title, /dispatch these tickets/u)
  assert.match(en.title, /only blocks new starts/u)
  assert.match(en.hint, /auto-start a run/u)
  assert.match(en.hint, /dispatch these tickets/u)
  assert.match(en.hint, /revoke/u)
  assert.match(en.hint, /only blocks new starts/u)
  assert.match(en.hint, /does not stop runs already in progress/u)
  assert.match(en.hint, /row disappears after authorizing/u)

  const zh = authorizationNeedYouRow({ feature: 'verify-config', ready, language: 'zh' })
  assert.match(zh.title, /verify-config\/05 — Verify failure attribution/u)
  assert.match(zh.title, /要做什么：Attribute a failed verification to its command\./u)
  assert.match(zh.title, /授权后这行会消失/u)
  assert.match(zh.title, /自动开 run/u)
  assert.match(zh.title, /派发这些票/u)
  assert.match(zh.title, /撤销只挡新开工/u)
  assert.match(zh.hint, /自动开 run/u)
  assert.match(zh.hint, /派发这些票/u)
  assert.match(zh.hint, /撤销只挡新开工/u)
  assert.match(zh.hint, /在跑的 run/u)
  assert.match(zh.hint, /授权后这行会消失/u)

  // A bare ready id is still accepted and renders exactly the id.
  const idsOnly = authorizationNeedYouRow({ feature: 'demo', ready: ['demo/01'], language: 'en' })
  assert.match(idsOnly.title, /Ready Task\(s\): demo\/01\./u)
})
