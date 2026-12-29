import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  consecutiveVerificationFailures,
  detectNotificationEvents,
  notificationTicketState,
  verificationOutcomeOfEntry,
} from '../src/notification-events.js'
import type {
  NotificationExecutionEntryLike,
  NotificationObservation,
  NotificationTicketState,
  NotificationTicketViewLike,
} from '../src/notification-events.js'
import { renderNotification } from '../src/notification-render.js'

const WORKSPACE = '/workspace/progress-notify'
const FEATURE = 'demo'

function ticket(overrides: Partial<NotificationTicketState> = {}): NotificationTicketState {
  return {
    id: '01-first',
    execution: 'pending',
    ...overrides,
  }
}

function observation(overrides: Partial<NotificationObservation> = {}): NotificationObservation {
  return {
    workspace: WORKSPACE,
    feature: FEATURE,
    tickets: [ticket()],
    ...overrides,
  }
}

test('a ticket that turned blocked is one run.needs-human event', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '02-event-detection', title: '检测事件', execution: 'blocked', lastExecution: 4 })],
  }))
  assert.equal(events.length, 1)
  const [event] = events
  assert.equal(event.kind, 'run.needs-human')
  assert.equal(event.workspace, WORKSPACE)
  assert.equal(event.feature, FEATURE)
  assert.equal(event.tickets.length, 1)
  assert.equal(event.tickets[0].id, '02-event-detection')
  assert.equal(event.tickets[0].execution, 'blocked')
  assert.match(event.stateVersion, /02-event-detection@blocked#4/u)
  assert.equal(event.run, undefined)
})

test('a ticket that turned needs-decision is one run.needs-human event', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '03-decide', execution: 'needs-decision', lastExecution: 2 })],
  }))
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'run.needs-human')
  assert.equal(events[0].tickets[0].execution, 'needs-decision')
})

test('a ticket that turned failed is one immediate run.needs-human event', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({
      id: 'model-distillation-v2/51',
      title: 'Distil the loop',
      execution: 'failed',
      lastExecution: 4,
      lastExecutionStatus: 'failed',
      lastExecutionSummary: 'Invalid structured Report: Worker stopped with reason aborted.',
    })],
  }))
  assert.equal(events.length, 1)
  const [event] = events
  assert.equal(event.kind, 'run.needs-human')
  assert.equal(event.deferred, undefined, 'a failed ticket is on the immediate needs-human path')
  assert.equal(event.tickets.length, 1)
  assert.equal(event.tickets[0].id, 'model-distillation-v2/51')
  assert.equal(event.tickets[0].execution, 'failed')
  assert.equal(event.stateVersion, 'needs-human:model-distillation-v2/51@failed#4')
  assert.equal(event.verificationFailures, undefined, 'a failed Worker report is not a verification streak')
})

test('44 blocked plus 51 failed is one run.needs-human event naming both tickets', () => {
  const events = detectNotificationEvents(observation({
    feature: 'model-distillation-v2',
    tickets: [
      ticket({ id: 'model-distillation-v2/44', execution: 'blocked', lastExecution: 1 }),
      ticket({
        id: 'model-distillation-v2/51',
        execution: 'failed',
        lastExecution: 4,
        lastExecutionSummary: 'Invalid structured Report: Worker stopped with reason aborted.',
      }),
    ],
    run: { status: 'stopped', stopReason: 'no-progressable-work' },
  }))
  assert.equal(events.length, 1, 'the failed ticket never opens a second needs-human event or a run.failed')
  const [event] = events
  assert.equal(event.kind, 'run.needs-human')
  assert.equal(event.deferred, undefined)
  assert.deepEqual(event.tickets.map(candidate => candidate.id), [
    'model-distillation-v2/44',
    'model-distillation-v2/51',
  ])
  assert.equal(event.stateVersion,
    'needs-human:model-distillation-v2/44@blocked#1,model-distillation-v2/51@failed#4')
})

test('a failed ticket versions needs-human by appearance and last execution, and stays stable otherwise', () => {
  const failed = (lastExecution: number) => observation({
    tickets: [ticket({ id: '51-failed', execution: 'failed', lastExecution })],
  })
  const atFour = detectNotificationEvents(failed(4))
  const again = detectNotificationEvents(failed(4))
  assert.equal(atFour.length, 1)
  assert.equal(atFour[0].stateVersion, again[0].stateVersion,
    'the same failed ticket state replays the same version')

  const atFive = detectNotificationEvents(failed(5))
  assert.notEqual(atFour[0].stateVersion, atFive[0].stateVersion,
    'a new execution entry on the failed ticket is a different state')

  const blockedOnly = detectNotificationEvents(observation({
    tickets: [ticket({ id: '44-blocked', execution: 'blocked', lastExecution: 1 })],
  }))
  const blockedAndFailed = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '44-blocked', execution: 'blocked', lastExecution: 1 }),
      ticket({ id: '51-failed', execution: 'failed', lastExecution: 4 }),
    ],
  }))
  assert.notEqual(blockedOnly[0].stateVersion, blockedAndFailed[0].stateVersion,
    'a newly observed failed ticket changes the person state version')
  assert.match(blockedAndFailed[0].stateVersion, /51-failed@failed#4/u)
})

test('the model-distillation-v2/51 fixture renders ticket 51 and its failure reason', () => {
  const events = detectNotificationEvents(observation({
    feature: 'model-distillation-v2',
    tickets: [ticket({
      id: 'model-distillation-v2/51',
      title: 'Distil the loop',
      execution: 'failed',
      lastExecution: 4,
      lastExecutionStatus: 'failed',
      lastExecutionSummary: 'Invalid structured Report: Worker stopped with reason aborted.',
    })],
  }))
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'run.needs-human')
  assert.equal(events[0].tickets[0].lastExecution, 4)
  assert.equal(events[0].tickets[0].lastExecutionStatus, 'failed')
  assert.equal(
    events[0].tickets[0].lastExecutionSummary,
    'Invalid structured Report: Worker stopped with reason aborted.',
  )
  for (const language of ['zh', 'en'] as const) {
    const message = renderNotification(events[0], language)
    assert.match(message, /model-distillation-v2\/51/u)
    assert.match(message, /Invalid structured Report: Worker stopped with reason aborted\./u)
  }
})

test('a failed ticket never feeds run.failed; the blocked verification streak still does', () => {
  const failedOnly = detectNotificationEvents(observation({
    tickets: [ticket({
      id: '51-failed',
      execution: 'failed',
      verificationFailures: 2,
      verificationFailureSince: 2,
      lastExecution: 4,
    })],
  }))
  assert.deepEqual(failedOnly.map(event => event.kind), ['run.needs-human'],
    'run.failed still only looks at blocked tickets, even when a failed ticket carries a streak-like number')

  const mixed = detectNotificationEvents(observation({
    tickets: [
      ticket({
        id: '44-blocked',
        execution: 'blocked',
        verificationFailures: 2,
        verificationFailureSince: 1,
        lastExecution: 2,
      }),
      ticket({ id: '51-failed', execution: 'failed', lastExecution: 4 }),
    ],
  }))
  assert.deepEqual(mixed.map(event => event.kind), ['run.needs-human', 'run.failed'])
  const needsHuman = mixed.find(event => event.kind === 'run.needs-human')
  const failed = mixed.find(event => event.kind === 'run.failed')
  assert.deepEqual(needsHuman?.tickets.map(candidate => candidate.id), ['51-failed'],
    'the verification-blocked ticket keeps its old run.failed route, not the needs-human one')
  assert.deepEqual(failed?.tickets.map(candidate => candidate.id), ['44-blocked'])
  assert.equal(failed?.verificationFailures, 2)
})

test('a dispatch-failed run is one run.needs-human event carrying the stop message', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'review' })],
    run: {
      status: 'stopped',
      stopReason: 'dispatch-failed',
      stopMessage: 'the requirement worktree has uncommitted changes: src/a.ts',
      updatedAt: '2026-12-21T10:00:00.000Z',
    },
  }))
  assert.equal(events.length, 1)
  const [event] = events
  assert.equal(event.kind, 'run.needs-human')
  assert.equal(event.tickets.length, 0)
  assert.equal(event.run?.stopReason, 'dispatch-failed')
  assert.match(event.run?.detail ?? '', /uncommitted changes/u)
  assert.match(event.stateVersion, /dispatch-failed@2026-12-21T10:00:00\.000Z/u)
})

test('a blocked ticket and a dispatch-failed run share one needs-human event', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'blocked', lastExecution: 1 })],
    run: { status: 'stopped', stopReason: 'dispatch-failed', updatedAt: '2026-12-21T10:00:00.000Z' },
  }))
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'run.needs-human')
  assert.equal(events[0].tickets.length, 1)
  assert.equal(events[0].run?.stopReason, 'dispatch-failed')
  assert.match(events[0].stateVersion, /dispatch-failed/u)
  assert.match(events[0].stateVersion, /01-first@blocked#1/u)
})

test('all tickets done plus a current pass review is run.completed', () => {
  const events = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'done', lastExecution: 9 }),
      ticket({ id: '02-second', execution: 'done', lastExecution: 7 }),
    ],
    review: { verdict: 'pass', cycle: 3, reviewedTaskIds: ['02-second', '01-first'] },
    run: { status: 'completed', updatedAt: '2026-12-21T11:00:00.000Z' },
  }))
  assert.equal(events.length, 1)
  const [event] = events
  assert.equal(event.kind, 'run.completed')
  assert.equal(event.review?.verdict, 'pass')
  assert.equal(event.review?.cycle, 3)
  assert.equal(event.stateVersion, 'completed:review-3')
  assert.equal(event.tickets.length, 2)
})

test('a pass review that misses a ticket is not a completion', () => {
  const events = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'done' }),
      ticket({ id: '02-second', execution: 'done' }),
    ],
    review: { verdict: 'pass', cycle: 4, reviewedTaskIds: ['01-first'] },
  }))
  assert.deepEqual(events, [])
})

test('a pass review covering an extra ticket is not a completion', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'done' })],
    review: { verdict: 'pass', cycle: 4, reviewedTaskIds: ['01-first', '02-removed'] },
  }))
  assert.deepEqual(events, [])
})

test('a pass review of a feature with no tickets is not a completion', () => {
  const events = detectNotificationEvents(observation({
    tickets: [],
    review: { verdict: 'pass', cycle: 1 },
  }))
  assert.deepEqual(events, [])
})

test('done tickets plus a dropped ticket and a pass review covering the done tickets is run.completed', () => {
  const events = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'done', lastExecution: 9 }),
      ticket({ id: '02-second', execution: 'done', lastExecution: 7 }),
      ticket({ id: '06-dropped', execution: 'dropped', lastExecution: 3 }),
    ],
    review: { verdict: 'pass', cycle: 7, reviewedTaskIds: ['02-second', '01-first'] },
    run: { status: 'completed' },
  }))
  assert.equal(events.length, 1)
  const [event] = events
  assert.equal(event.kind, 'run.completed')
  assert.equal(event.review?.verdict, 'pass')
  assert.equal(event.review?.cycle, 7)
  assert.equal(event.stateVersion, 'completed:review-7')
  assert.deepEqual(event.tickets.map(candidate => candidate.id), ['01-first', '02-second'],
    'the cancelled ticket is not reported as a done ticket')
})

test('a dropped ticket does not let another non-done ticket count as complete', () => {
  for (const execution of ['pending', 'blocked', 'needs-decision', 'failed', 'draft', 'review', 'running']) {
    const events = detectNotificationEvents(observation({
      tickets: [
        ticket({ id: '01-first', execution: 'done' }),
        ticket({ id: '02-second', execution, lastExecution: 2 }),
        ticket({ id: '06-dropped', execution: 'dropped', lastExecution: 3 }),
      ],
      review: { verdict: 'pass', cycle: 7, reviewedTaskIds: ['01-first', '02-second'] },
    }))
    assert.equal(
      events.filter(event => event.kind === 'run.completed').length,
      0,
      `${execution} still blocks run.completed`,
    )
  }
})

test('a pending ticket plus a dropped ticket produces nothing at all', () => {
  const events = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'done' }),
      ticket({ id: '02-second', execution: 'pending' }),
      ticket({ id: '06-dropped', execution: 'dropped' }),
    ],
    review: { verdict: 'pass', cycle: 7, reviewedTaskIds: ['01-first', '02-second'] },
  }))
  assert.deepEqual(events, [])
})

test('an all-dropped feature never produces run.completed', () => {
  const tickets = [
    ticket({ id: '01-first', execution: 'dropped' }),
    ticket({ id: '02-second', execution: 'dropped' }),
  ]
  assert.deepEqual(detectNotificationEvents(observation({
    tickets,
    review: { verdict: 'pass', cycle: 7, reviewedTaskIds: [] },
  })), [], 'a pass reviewing nothing completes nothing')
  assert.deepEqual(detectNotificationEvents(observation({
    tickets,
    review: { verdict: 'pass', cycle: 7 },
  })), [], 'a pass without reviewedTaskIds completes nothing either')
})

test('the pass review must cover exactly the non-dropped tickets', () => {
  assert.deepEqual(detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'done' }),
      ticket({ id: '06-dropped', execution: 'dropped' }),
    ],
    review: { verdict: 'pass', cycle: 7, reviewedTaskIds: ['01-first', '06-dropped'] },
  })), [], 'a review that still counts the cancelled ticket is stale')
  assert.deepEqual(detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'done' }),
      ticket({ id: '02-second', execution: 'done' }),
      ticket({ id: '06-dropped', execution: 'dropped' }),
    ],
    review: { verdict: 'pass', cycle: 7, reviewedTaskIds: ['01-first'] },
  })), [], 'ignoring dropped tickets does not ignore a missing done ticket')
})

test('a findings review with a needs-decision run is a deferred run.needs-human event, not run.completed', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'done' })],
    review: { verdict: 'findings', cycle: 1, reviewedTaskIds: ['01-first'] },
    run: { status: 'needs-decision', stopReason: 'review-findings' },
  }))
  assert.deepEqual(events.map(event => event.kind), ['run.needs-human'])
  assert.equal(events[0].deferred, true, 'review findings wait for the coalescing window / quiet-hours digest')
  assert.equal(events[0].review?.verdict, 'findings')
  assert.equal(events[0].review?.cycle, 1)
  assert.equal(events[0].run?.status, 'needs-decision')
  assert.equal(events[0].run?.stopReason, 'review-findings')
  assert.deepEqual(events[0].tickets, [])
})

test('a findings review on a run that is not needs-decision waits for no human notification yet', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'done' })],
    review: { verdict: 'findings', cycle: 1, reviewedTaskIds: ['01-first'] },
    run: { status: 'waiting-review' },
  }))
  assert.deepEqual(events, [])
})

test('the review-findings version names the cycle and findings marker; a new cycle notifies again', () => {
  const base = observation({
    tickets: [ticket({ id: '01-first', execution: 'done' })],
    review: { verdict: 'findings', cycle: 3, reviewedTaskIds: ['01-first'] },
    run: { status: 'needs-decision', stopReason: 'review-findings' },
  })
  const first = detectNotificationEvents(base)
  const again = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'done' })],
    review: { verdict: 'findings', cycle: 3, reviewedTaskIds: ['01-first'] },
    run: { status: 'needs-decision', stopReason: 'review-findings' },
  }))
  assert.equal(first.length, 1)
  assert.equal(first[0].kind, 'run.needs-human')
  assert.equal(first[0].stateVersion, 'needs-human:review@findings@cycle-3')
  assert.match(first[0].stateVersion, /findings/u)
  assert.match(first[0].stateVersion, /cycle-3/u)
  assert.equal(first[0].stateVersion, again[0].stateVersion)

  const nextCycle = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'done' })],
    review: { verdict: 'findings', cycle: 4, reviewedTaskIds: ['01-first'] },
    run: { status: 'needs-decision', stopReason: 'review-findings' },
  }))
  assert.notEqual(first[0].stateVersion, nextCycle[0].stateVersion)
})

test('a pass review is still only run.completed; no needs-human findings event is added', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'done', lastExecution: 4 })],
    review: { verdict: 'pass', cycle: 3, reviewedTaskIds: ['01-first'] },
    run: { status: 'completed' },
  }))
  assert.deepEqual(events.map(event => event.kind), ['run.completed'])
  assert.equal(events[0].stateVersion, 'completed:review-3')
  assert.equal(events[0].deferred, undefined)
})

test('draft tickets awaiting finalisation are one deferred run.needs-human event naming every draft', () => {
  const events = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'done', lastExecution: 4 }),
      ticket({ id: 'demo/06-finding', title: 'Fix the finding', execution: 'draft' }),
      ticket({ id: 'demo/07-second-finding', title: 'Second finding', execution: 'draft' }),
    ],
  }))
  assert.equal(events.length, 1)
  const [event] = events
  assert.equal(event.kind, 'run.needs-human')
  assert.equal(event.deferred, true, 'a draft waits for the coalescing window / quiet-hours digest')
  assert.deepEqual(event.tickets.map(candidate => candidate.id), ['demo/06-finding', 'demo/07-second-finding'])
  assert.ok(event.tickets.every(candidate => candidate.execution === 'draft'))
  assert.match(event.stateVersion, /demo\/06-finding/u)
  assert.match(event.stateVersion, /demo\/07-second-finding/u)
  assert.match(event.stateVersion, /@draft#/u)
})

test('a new or changed draft changes the needs-human version; finalising it stops the event', () => {
  const one = detectNotificationEvents(observation({
    tickets: [ticket({ id: 'demo/06-finding', title: 'Fix the finding', execution: 'draft' })],
  }))
  const same = detectNotificationEvents(observation({
    tickets: [ticket({ id: 'demo/06-finding', title: 'Fix the finding', execution: 'draft' })],
  }))
  assert.equal(one[0].stateVersion, same[0].stateVersion)

  const newer = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: 'demo/06-finding', title: 'Fix the finding', execution: 'draft' }),
      ticket({ id: 'demo/07-another', title: 'Another finding', execution: 'draft' }),
    ],
  }))
  assert.notEqual(one[0].stateVersion, newer[0].stateVersion, 'a newly added draft notifies again')

  const changed = detectNotificationEvents(observation({
    tickets: [ticket({ id: 'demo/06-finding', title: 'Fix the finding (revised)', execution: 'draft' })],
  }))
  assert.notEqual(one[0].stateVersion, changed[0].stateVersion, 'a changed draft notifies again')

  const finalised = detectNotificationEvents(observation({
    tickets: [ticket({ id: 'demo/06-finding', title: 'Fix the finding', execution: 'pending' })],
  }))
  assert.deepEqual(finalised, [], 'a finalised draft is no longer a draft-pending trigger')
})

test('a blocked ticket and a draft share one urgent needs-human event and one dedupe slot', () => {
  const events = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'blocked', lastExecution: 2 }),
      ticket({ id: 'demo/06-finding', title: 'Fix the finding', execution: 'draft' }),
    ],
  }))
  assert.equal(events.length, 1, 'the draft never opens a second needs-human event next to the blocked ticket')
  assert.equal(events[0].kind, 'run.needs-human')
  assert.equal(events[0].deferred, undefined, 'a blocked ticket keeps the immediate needs-human path')
  assert.deepEqual(events[0].tickets.map(candidate => candidate.id), ['01-first', 'demo/06-finding'])
  assert.match(events[0].stateVersion, /01-first@blocked#2/u)
  assert.doesNotMatch(events[0].stateVersion, /draft/u, 'draft facts do not version a blocked reminder')

  const finalised = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'blocked', lastExecution: 2 })],
  }))
  assert.equal(finalised[0].stateVersion, events[0].stateVersion,
    'finalising the draft keeps the same blocked state version')

  const changedDraftSet = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'blocked', lastExecution: 2 }),
      ticket({ id: 'demo/07-another', title: 'Another finding', execution: 'draft' }),
    ],
  }))
  assert.equal(changedDraftSet[0].stateVersion, events[0].stateVersion,
    'a changed draft set does not reopen the same blocked reminder')
  assert.deepEqual(changedDraftSet[0].tickets.map(candidate => candidate.id), ['01-first', 'demo/07-another'])
})

test('a needs-decision reminder stays stable when the draft set changes', () => {
  const withDraft = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'needs-decision', lastExecution: 3 }),
      ticket({ id: 'demo/06-finding', title: 'Fix the finding', execution: 'draft' }),
    ],
  }))
  const withoutDraft = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'needs-decision', lastExecution: 3 })],
  }))
  assert.equal(withDraft[0].stateVersion, 'needs-human:01-first@needs-decision#3')
  assert.equal(withoutDraft[0].stateVersion, withDraft[0].stateVersion)

  const retitled = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'needs-decision', lastExecution: 3 }),
      ticket({ id: 'demo/06-finding', title: 'Fix the finding (revised)', execution: 'draft' }),
    ],
  }))
  assert.equal(retitled[0].stateVersion, withDraft[0].stateVersion,
    'a retitled draft does not change the needs-decision version')
})

test('a different person state still changes the needs-human version', () => {
  const blockedAtTwo = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'blocked', lastExecution: 2 })],
  }))
  const blockedAtThree = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'blocked', lastExecution: 3 })],
  }))
  const needsDecision = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'needs-decision', lastExecution: 2 })],
  }))
  assert.notEqual(blockedAtTwo[0].stateVersion, blockedAtThree[0].stateVersion,
    'a new execution entry on the blocked ticket is a different state')
  assert.notEqual(blockedAtTwo[0].stateVersion, needsDecision[0].stateVersion,
    'blocked and needs-decision stay different states')
})

test('a findings review plus its generated draft is one deferred needs-human event carrying both facts', () => {
  const events = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'done', lastExecution: 4 }),
      ticket({ id: 'demo/06-finding', title: 'Fix the finding', execution: 'draft' }),
    ],
    review: { verdict: 'findings', cycle: 3, reviewedTaskIds: ['01-first'] },
    run: { status: 'needs-decision', stopReason: 'review-findings' },
  }))
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'run.needs-human')
  assert.equal(events[0].deferred, true)
  assert.equal(events[0].review?.verdict, 'findings')
  assert.equal(events[0].review?.cycle, 3)
  assert.deepEqual(events[0].tickets.map(candidate => candidate.id), ['demo/06-finding'])
  assert.equal(events[0].stateVersion, 'needs-human:review@findings@cycle-3')
  assert.doesNotMatch(events[0].stateVersion, /draft/u,
    'draft facts do not version a review-findings reminder')

  const newerDraft = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'done', lastExecution: 4 }),
      ticket({ id: 'demo/06-finding', title: 'Fix the finding (revised)', execution: 'draft' }),
      ticket({ id: 'demo/07-second', title: 'Second finding', execution: 'draft' }),
    ],
    review: { verdict: 'findings', cycle: 3, reviewedTaskIds: ['01-first'] },
    run: { status: 'needs-decision', stopReason: 'review-findings' },
  }))
  assert.equal(newerDraft[0].stateVersion, events[0].stateVersion,
    'changing the draft set keeps the findings cycle version')
})

test('a needs-human event carries the blocked cause and the latest execution summary for its ticket', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({
      id: '01-first',
      title: 'First ticket',
      execution: 'blocked',
      blockedCause: 'integration-conflict',
      lastExecution: 4,
      lastExecutionStatus: 'blocked',
      lastExecutionSummary: 'the merge of task/01 conflicted in src/a.ts',
      lastExecutionUnresolved: ['resolve the conflict in src/a.ts'],
      lastExecutionContinuation: 'resolve the conflict and requeue the integration',
      lastExecutionNeeds: ['blocked'],
    })],
  }))
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'run.needs-human')
  const [eventTicket] = events[0].tickets
  assert.equal(eventTicket.blockedCause, 'integration-conflict')
  assert.equal(eventTicket.lastExecution, 4)
  assert.equal(eventTicket.lastExecutionStatus, 'blocked')
  assert.equal(eventTicket.lastExecutionSummary, 'the merge of task/01 conflicted in src/a.ts')
  assert.deepEqual(eventTicket.lastExecutionUnresolved, ['resolve the conflict in src/a.ts'])
  assert.equal(eventTicket.lastExecutionContinuation, 'resolve the conflict and requeue the integration')
  assert.deepEqual(eventTicket.lastExecutionNeeds, ['blocked'])
})

test('a draft-only state has a stable needs-human version across repeated observations', () => {
  const state = observation({
    tickets: [ticket({ id: 'demo/06-finding', title: 'Fix the finding', execution: 'draft' })],
  })
  const first = detectNotificationEvents(state)
  const again = detectNotificationEvents(state)
  assert.equal(first[0].stateVersion, again[0].stateVersion)
})

test('a batch_advance pass for this feature is batch.advanced', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'done' })],
    batchAdvance: {
      batchId: 'batch-7',
      newlyPassed: [
        { workspace: WORKSPACE, feature: 'other', reviewPassedAt: '2026-12-21T09:00:00.000Z' },
        { workspace: WORKSPACE, feature: FEATURE, reviewPassedAt: '2026-12-21T10:00:00.000Z' },
      ],
    },
  }))
  assert.equal(events.length, 1)
  const [event] = events
  assert.equal(event.kind, 'batch.advanced')
  assert.equal(event.batch?.batchId, 'batch-7')
  assert.equal(event.batch?.reviewPassedAt, '2026-12-21T10:00:00.000Z')
  assert.equal(event.tickets.length, 0)
  assert.equal(event.stateVersion, 'batch-advanced:batch-7:demo@2026-12-21T10:00:00.000Z')
})

test('re-observing the same batch_advance facts keeps one state version; an empty newlyPassed emits nothing', () => {
  const advance = {
    batchId: 'batch-7',
    newlyPassed: [{ workspace: WORKSPACE, feature: FEATURE, reviewPassedAt: '2026-12-21T10:00:00.000Z' }],
  }
  const first = detectNotificationEvents(observation({ tickets: [], batchAdvance: advance }))
  const second = detectNotificationEvents(observation({ tickets: [], batchAdvance: advance }))
  assert.equal(first.length, 1)
  assert.equal(first[0].stateVersion, second[0].stateVersion)
  assert.equal(first[0].stateVersion, 'batch-advanced:batch-7:demo@2026-12-21T10:00:00.000Z')
  assert.deepEqual(detectNotificationEvents(observation({
    tickets: [],
    batchAdvance: { batchId: 'batch-7', newlyPassed: [] },
  })), [])
})

test('a batch_advance pass for another feature does not emit', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'done' })],
    batchAdvance: {
      batchId: 'batch-7',
      newlyPassed: [{ workspace: WORKSPACE, feature: 'other', reviewPassedAt: '2026-12-21T10:00:00.000Z' }],
    },
  }))
  assert.deepEqual(events, [])
})

test('two consecutive verification failures on one blocked ticket are run.failed', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({
      id: '02-event-detection',
      title: '四类事件',
      execution: 'blocked',
      verificationFailures: 2,
      verificationFailureSince: 5,
      lastExecution: 6,
    })],
    run: { status: 'stopped', stopReason: 'verification-failed', updatedAt: '2026-12-21T11:00:00.000Z' },
  }))
  assert.equal(events.length, 1)
  const [event] = events
  assert.equal(event.kind, 'run.failed')
  assert.equal(event.verificationFailures, 2)
  assert.equal(event.tickets[0].id, '02-event-detection')
  assert.equal(event.stateVersion, 'failed:02-event-detection:5')
})

test('one verification failure emits neither run.failed nor run.needs-human', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({
      id: '02-event-detection',
      execution: 'blocked',
      blockedCause: 'verification-failed',
      verificationFailures: 1,
      lastExecution: 3,
    })],
    run: { status: 'stopped', stopReason: 'verification-failed' },
  }))
  assert.deepEqual(events, [])
})

test('a conflict-blocked ticket still needs a human', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({
      id: '02-event-detection',
      execution: 'blocked',
      blockedCause: 'integration-conflict',
      lastExecution: 4,
    })],
  }))
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'run.needs-human')
})

test('a growing streak keeps the first-failure version, so it sends once', () => {
  const atTwo = detectNotificationEvents(observation({
    tickets: [ticket({
      id: '01-first',
      execution: 'blocked',
      verificationFailures: 2,
      verificationFailureSince: 4,
      lastExecution: 5,
    })],
  }))
  const atThree = detectNotificationEvents(observation({
    tickets: [ticket({
      id: '01-first',
      execution: 'blocked',
      verificationFailures: 3,
      verificationFailureSince: 4,
      lastExecution: 7,
    })],
  }))
  assert.equal(atTwo[0].stateVersion, atThree[0].stateVersion)
})

test('several failing tickets lead with the longest streak and list every one', () => {
  const events = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'blocked', verificationFailures: 2, verificationFailureSince: 3 }),
      ticket({ id: '02-second', execution: 'blocked', verificationFailures: 4, verificationFailureSince: 2 }),
    ],
  }))
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'run.failed')
  assert.equal(events[0].tickets[0].id, '02-second')
  assert.equal(events[0].tickets.length, 2)
  assert.equal(events[0].verificationFailures, 4)
  assert.equal(events[0].stateVersion, 'failed:02-second:2')
})

test('process noise never produces an event', () => {
  const noise: Array<[string, NotificationObservation]> = [
    ['a single ticket starts (running)', observation({
      tickets: [ticket({ id: '01-first', execution: 'running', lastExecution: 1 })],
      run: { status: 'running', updatedAt: '2026-12-21T10:00:00.000Z' },
    })],
    ['a single ticket finishes (done, no review yet)', observation({
      tickets: [ticket({ id: '01-first', execution: 'done', lastExecution: 3 })],
      run: { status: 'waiting-review', updatedAt: '2026-12-21T10:05:00.000Z' },
    })],
    ['a successful integration (all done, no review)', observation({
      tickets: [
        ticket({ id: '01-first', execution: 'done', lastExecution: 5 }),
        ticket({ id: '02-second', execution: 'done', lastExecution: 4 }),
      ],
      run: { status: 'waiting-review', updatedAt: '2026-12-21T10:10:00.000Z' },
    })],
    ['a passing post-integration verification (done, streak reset)', observation({
      tickets: [ticket({ id: '01-first', execution: 'done', verificationFailures: 0, lastExecution: 6 })],
      run: { status: 'waiting-integration', updatedAt: '2026-12-21T10:15:00.000Z' },
    })],
    ['an orchestrator starting (run running)', observation({
      tickets: [ticket({ id: '01-first', execution: 'pending' })],
      run: { status: 'running', updatedAt: '2026-12-21T10:20:00.000Z' },
    })],
    ['a Worker dispatch (ticket running)', observation({
      tickets: [ticket({ id: '01-first', execution: 'running', lastExecution: 2 })],
      run: { status: 'running' },
    })],
    ['a task-worktree creation (pending ticket, no run)', observation({
      tickets: [ticket({ id: '01-first', execution: 'pending' })],
    })],
    ['a run stopped for a soft stop', observation({
      tickets: [ticket({ id: '01-first', execution: 'review' })],
      run: { status: 'stopped', stopReason: 'soft-stop' },
    })],
  ]
  for (const [label, value] of noise) {
    assert.deepEqual(detectNotificationEvents(value), [], label)
  }
})

test('the needs-human version is stable regardless of ticket order', () => {
  const first = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'blocked', lastExecution: 2 }),
      ticket({ id: '02-second', execution: 'needs-decision', lastExecution: 4 }),
    ],
  }))
  const second = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '02-second', execution: 'needs-decision', lastExecution: 4 }),
      ticket({ id: '01-first', execution: 'blocked', lastExecution: 2 }),
    ],
  }))
  assert.equal(first[0].stateVersion, second[0].stateVersion)
})

test('a newly blocked ticket changes the needs-human version', () => {
  const before = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'blocked', lastExecution: 2 })],
  }))
  const after = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'blocked', lastExecution: 2 }),
      ticket({ id: '02-second', execution: 'blocked', lastExecution: 3 }),
    ],
  }))
  assert.notEqual(before[0].stateVersion, after[0].stateVersion)
})

test('consecutiveVerificationFailures counts the trailing streak', () => {
  assert.equal(consecutiveVerificationFailures([]), 0)
  assert.equal(consecutiveVerificationFailures(['failed']), 1)
  assert.equal(consecutiveVerificationFailures(['failed', 'failed']), 2)
  assert.equal(consecutiveVerificationFailures(['failed', 'passed']), 0)
  assert.equal(consecutiveVerificationFailures(['passed', 'failed']), 1)
  assert.equal(consecutiveVerificationFailures(['failed', 'superseded', 'failed']), 2)
  assert.equal(consecutiveVerificationFailures(['superseded']), 0)
})

test('verificationOutcomeOfEntry maps only this ticket’s verification entries', () => {
  assert.equal(verificationOutcomeOfEntry(entry({ status: 'done' }), '01-first'), 'passed')
  assert.equal(verificationOutcomeOfEntry(entry({ status: 'blocked' }), '01-first'), 'failed')
  assert.equal(
    verificationOutcomeOfEntry(entry({ status: 'blocked', summary: 'Post-integration verification superseded for Task 01-first' }), '01-first'),
    'superseded',
  )
  assert.equal(verificationOutcomeOfEntry(entry({ reference: 'integration:01-first', status: 'done' }), '01-first'), undefined)
  assert.equal(verificationOutcomeOfEntry(entry({ reference: 'verification:02-second', status: 'blocked' }), '01-first'), undefined)
  assert.equal(verificationOutcomeOfEntry(entry({ status: 'running' }), '01-first'), undefined)
})

test('notificationTicketState derives the streak, ticket facts and last execution', () => {
  const state = notificationTicketState(view({
    executionEntries: [
      { execution: 1, status: 'done', reference: 'integration:01-first' },
      { execution: 2, status: 'blocked', reference: 'verification:01-first', summary: 'Post-integration verification failed' },
      {
        execution: 3,
        status: 'blocked',
        reference: 'verification:01-first',
        summary: 'Post-integration verification superseded',
        verification: ['Post-integration verification for repository "repo" is superseded: HEAD moved'],
      },
      { execution: 4, status: 'blocked', reference: 'verification:01-first', summary: 'Post-integration verification failed again' },
    ],
  }))
  assert.equal(state.id, '01-first')
  assert.equal(state.title, 'First ticket')
  assert.equal(state.execution, 'blocked')
  assert.equal(state.blockedCause, 'verification-failed')
  assert.equal(state.file, '.scratch/demo/issues/01-first.md')
  assert.equal(state.verificationFailures, 2)
  assert.equal(state.verificationFailureSince, 2)
  assert.equal(state.lastExecution, 4)
  assert.equal(state.lastExecutionStatus, 'blocked')
  assert.equal(state.lastExecutionSummary, 'Post-integration verification failed again')
  assert.equal(state.lastExecutionContinuation, undefined)
})

test('notificationTicketState carries the latest execution summary, unresolved items and continuation', () => {
  const state = notificationTicketState(view({
    execution: 'needs-decision',
    blockedCause: undefined,
    executionEntries: [
      { execution: 1, status: 'done', summary: 'first attempt' },
      {
        execution: 2,
        status: 'needs-decision',
        summary: 'the change needs src/outside-scope.ts',
        unresolved: ['src/outside-scope.ts is outside the write scope'],
        continuation: 'widen the write scope and rerun',
        needs: ['answer'],
      },
    ],
  }))
  assert.equal(state.execution, 'needs-decision')
  assert.equal(state.blockedCause, undefined)
  assert.equal(state.lastExecution, 2)
  assert.equal(state.lastExecutionStatus, 'needs-decision')
  assert.equal(state.lastExecutionSummary, 'the change needs src/outside-scope.ts')
  assert.deepEqual(state.lastExecutionUnresolved, ['src/outside-scope.ts is outside the write scope'])
  assert.equal(state.lastExecutionContinuation, 'widen the write scope and rerun')
  assert.deepEqual(state.lastExecutionNeeds, ['answer'])
})

test('a passing verification resets the derived streak', () => {
  const state = notificationTicketState(view({
    execution: 'done',
    executionEntries: [
      { execution: 1, status: 'blocked', reference: 'verification:01-first', summary: 'failed' },
      { execution: 2, status: 'blocked', reference: 'verification:01-first', summary: 'failed' },
      { execution: 3, status: 'done', reference: 'verification:01-first', summary: 'passed' },
    ],
  }))
  assert.equal(state.verificationFailures, undefined)
  assert.equal(state.verificationFailureSince, undefined)
  assert.equal(state.lastExecution, 3)
})

test('detection rejects a blank Workspace and a negative streak', () => {
  assert.throws(() => detectNotificationEvents(observation({ workspace: ' ' })), /non-empty workspace/u)
  assert.throws(
    () => detectNotificationEvents(observation({
      tickets: [ticket({ id: '01-first', execution: 'blocked', verificationFailures: -1 })],
    })),
    /non-negative integer/u,
  )
})

function entry(overrides: Partial<NotificationExecutionEntryLike> = {}): NotificationExecutionEntryLike {
  return {
    execution: 1,
    status: 'done',
    reference: 'verification:01-first',
    ...overrides,
  }
}

function view(overrides: Partial<NotificationTicketViewLike> = {}): NotificationTicketViewLike {
  return {
    id: '01-first',
    title: 'First ticket',
    execution: 'blocked',
    blockedCause: 'verification-failed',
    file: '.scratch/demo/issues/01-first.md',
    ...overrides,
  }
}

const ORCHESTRATOR_FAILURE_KINDS = [
  'launch-failed',
  'run-start-failed',
  'model-error',
  'report-missing',
  'contract-tag-missing',
] as const

function orchestratorFailure(
  overrides: Partial<NonNullable<NotificationObservation['orchestratorFailure']>> = {},
): NonNullable<NotificationObservation['orchestratorFailure']> {
  return {
    kind: 'model-error',
    message: 'the orchestrator stopped on a model error',
    at: '2026-12-22T10:00:00.000Z',
    grantId: 'grant-7',
    orchestrator: 'orchestrator-session-7',
    ...overrides,
  }
}

test('all five orchestrator-failure kinds produce run.orchestrator-failed', () => {
  for (const kind of ORCHESTRATOR_FAILURE_KINDS) {
    const events = detectNotificationEvents(observation({
      tickets: [ticket({ id: '01-first', execution: 'pending' })],
      orchestratorFailure: orchestratorFailure({ kind }),
    }))
    assert.equal(events.length, 1, kind)
    const [event] = events
    assert.equal(event.kind, 'run.orchestrator-failed', kind)
    assert.equal(event.workspace, WORKSPACE)
    assert.equal(event.feature, FEATURE)
    assert.equal(event.orchestratorFailure?.kind, kind)
    assert.equal(event.orchestratorFailure?.message, 'the orchestrator stopped on a model error')
    assert.equal(event.orchestratorFailure?.at, '2026-12-22T10:00:00.000Z')
    assert.equal(event.orchestratorFailure?.grantId, 'grant-7')
    assert.equal(event.orchestratorFailure?.orchestrator, 'orchestrator-session-7')
    assert.deepEqual(event.tickets, [], 'an orchestrator failure belongs to the feature, not one ticket')
    assert.equal(event.stateVersion, `orchestrator-failed:${kind}:2026-12-22T10:00:00.000Z`)
  }
})

test('the orchestrator-failed version is stable per record and changes for a new record', () => {
  const record = orchestratorFailure()
  const first = detectNotificationEvents(observation({ orchestratorFailure: record }))
  const again = detectNotificationEvents(observation({ orchestratorFailure: { ...record } }))
  assert.equal(first.length, 1)
  assert.equal(again.length, 1)
  assert.equal(first[0].stateVersion, again[0].stateVersion, 'the same failure record keeps its version across observations')

  const newer = detectNotificationEvents(observation({
    orchestratorFailure: orchestratorFailure({ at: '2026-12-22T11:00:00.000Z' }),
  }))
  assert.notEqual(first[0].stateVersion, newer[0].stateVersion, 'a newer failure record notifies again')

  const anotherKind = detectNotificationEvents(observation({
    orchestratorFailure: orchestratorFailure({ kind: 'report-missing' }),
  }))
  assert.notEqual(first[0].stateVersion, anotherKind[0].stateVersion, 'a different failure kind is a different version')
})

test('orchestrator-failed is separate from run.failed and adds to the existing four events', () => {
  const cases: Array<[string, Partial<NotificationObservation>]> = [
    ['run.needs-human', {
      tickets: [ticket({ id: '01-first', execution: 'blocked', lastExecution: 2 })],
    }],
    ['run.failed', {
      tickets: [ticket({
        id: '01-first',
        execution: 'blocked',
        verificationFailures: 2,
        verificationFailureSince: 4,
        lastExecution: 5,
      })],
    }],
    ['run.completed', {
      tickets: [ticket({ id: '01-first', execution: 'done', lastExecution: 9 })],
      review: { verdict: 'pass', cycle: 3, reviewedTaskIds: ['01-first'] },
    }],
    ['batch.advanced', {
      tickets: [ticket({ id: '01-first', execution: 'done', lastExecution: 9 })],
      batchAdvance: {
        batchId: 'batch-7',
        newlyPassed: [{ workspace: WORKSPACE, feature: FEATURE, reviewPassedAt: '2026-12-21T10:00:00.000Z' }],
      },
    }],
  ]
  for (const [label, extra] of cases) {
    const without = detectNotificationEvents(observation(extra))
    assert.deepEqual(without.map(event => event.kind), [label], label)
    const withFailure = detectNotificationEvents(observation({ ...extra, orchestratorFailure: orchestratorFailure() }))
    assert.deepEqual(
      withFailure.filter(event => event.kind !== 'run.orchestrator-failed'),
      without,
      `${label} keeps its previous semantics when an orchestrator failure is also present`,
    )
    const orchestrator = withFailure.filter(event => event.kind === 'run.orchestrator-failed')
    assert.equal(orchestrator.length, 1, `${label} adds exactly one run.orchestrator-failed`)
    assert.equal(orchestrator[0].verificationFailures, undefined, 'the new kind never carries the run.failed streak')
    assert.equal(orchestrator[0].orchestratorFailure?.kind, 'model-error')
  }
})

test('detection rejects a malformed orchestrator-failure record', () => {
  assert.throws(
    () => detectNotificationEvents(observation({
      orchestratorFailure: orchestratorFailure({ kind: 'not-a-kind' as 'model-error' }),
    })),
    /unknown orchestrator failure kind/u,
  )
  assert.throws(
    () => detectNotificationEvents(observation({
      orchestratorFailure: orchestratorFailure({ message: ' ' }),
    })),
    /non-empty orchestrator failure message/u,
  )
  assert.throws(
    () => detectNotificationEvents(observation({
      orchestratorFailure: orchestratorFailure({ at: ' ' }),
    })),
    /non-empty orchestrator failure time/u,
  )
})

test('the detected needs-human facts drive the per-event reply options', () => {
  const blocked = detectNotificationEvents(observation({
    tickets: [ticket({
      id: '02-event',
      title: 'Detect events',
      execution: 'blocked',
      blockedCause: 'integration-conflict',
      lastExecution: 4,
    })],
  }))[0]
  assert.equal(blocked.kind, 'run.needs-human')
  const blockedText = renderNotification(blocked, 'en')
  assert.match(blockedText, /^- `02-event` · Detect events — blocked: merge conflict \(integration-conflict\)$/mu)
  assert.match(blockedText, /^1\. \*\*Act on the suggestion\*\*: Resolve the conflict and `requeue_integration`.*returns to `review`/mu)
  assert.match(blockedText, /integration-conflict/u)
  assert.match(blockedText, /^2\. \*\*Decline\*\*: Do not act on the suggestion;.*`cancel`/mu)

  const findings = detectNotificationEvents(observation({
    tickets: [ticket({ id: '02-draft', title: 'Draft follow-up', execution: 'draft' })],
    review: { verdict: 'findings', cycle: 5 },
    run: { status: 'needs-decision' },
  }))[0]
  assert.equal(findings.kind, 'run.needs-human')
  assert.equal(findings.deferred, true)
  const findingsText = renderNotification(findings, 'zh')
  assert.match(findingsText, /^- 整体评审 findings（第 5 轮）$/mu)
  assert.match(findingsText, /^\*\*下一步：\*\* .*按整体评审的 findings 改票或补票（新 draft 定稿才算数）/mu)
  assert.match(findingsText, /^1\. \*\*按建议处理\*\*：.*`superagent_review`/mu)
  assert.notEqual(findingsText, blockedText, 'a different event gets different options')
  assert.notEqual(findings.stateVersion, blocked.stateVersion, 'the options change without touching the state version')
})
