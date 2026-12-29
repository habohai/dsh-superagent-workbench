import assert from 'node:assert/strict'
import { test } from 'node:test'
import { detectNotificationEvents, notificationTicketState } from '../src/notification-events.js'
import type {
  NotificationObservation,
  NotificationTicketState,
  NotificationTicketViewLike,
} from '../src/notification-events.js'
import { renderNotification } from '../src/notification-render.js'
import { NOTIFY_EVENT_KINDS } from '../src/notification-store.js'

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

test('the sendable vocabulary is only needs-human, completed and orchestrator-failed', () => {
  assert.deepEqual([...NOTIFY_EVENT_KINDS], [
    'run.needs-human',
    'run.completed',
    'run.orchestrator-failed',
  ], 'batch.advanced and run.failed are retired, not switched off')
})

test('a needs-decision ticket is one run.needs-human event', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({
      id: '03-decide',
      title: 'Choose the write scope',
      execution: 'needs-decision',
      lastExecution: 2,
      lastExecutionStatus: 'needs-decision',
      lastExecutionSummary: 'the change needs src/outside-scope.ts',
      lastExecutionContinuation: 'widen the write scope and rerun',
      lastExecutionNeeds: ['answer'],
    })],
    run: { status: 'needs-decision', stopReason: 'ticket-needs-decision' },
  }))
  assert.equal(events.length, 1)
  const [event] = events
  assert.equal(event.kind, 'run.needs-human')
  assert.equal(event.workspace, WORKSPACE)
  assert.equal(event.feature, FEATURE)
  assert.equal(event.deferred, undefined, 'a needs-decision ticket is the immediate needs-human path')
  assert.equal(event.tickets.length, 1)
  assert.equal(event.tickets[0].id, '03-decide')
  assert.equal(event.tickets[0].execution, 'needs-decision')
  assert.equal(event.tickets[0].lastExecutionSummary, 'the change needs src/outside-scope.ts')
  assert.equal(event.tickets[0].lastExecutionContinuation, 'widen the write scope and rerun')
  assert.deepEqual(event.tickets[0].lastExecutionNeeds, ['answer'])
  assert.equal(event.stateVersion, 'needs-human:03-decide@needs-decision#2')
  assert.equal(event.run, undefined, 'no current trigger attaches a run fact')
})

test('the needs-decision version is stable, changes on a new execution entry, and is order independent', () => {
  const atTwo = detectNotificationEvents(observation({
    tickets: [ticket({ id: '03-decide', execution: 'needs-decision', lastExecution: 2 })],
  }))
  const again = detectNotificationEvents(observation({
    tickets: [ticket({ id: '03-decide', execution: 'needs-decision', lastExecution: 2 })],
  }))
  assert.equal(atTwo[0].stateVersion, again[0].stateVersion,
    'the same needs-decision state replays the same version')

  const atThree = detectNotificationEvents(observation({
    tickets: [ticket({ id: '03-decide', execution: 'needs-decision', lastExecution: 3 })],
  }))
  assert.notEqual(atTwo[0].stateVersion, atThree[0].stateVersion,
    'a new execution entry on the needs-decision ticket is a different state')

  const first = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'needs-decision', lastExecution: 2 }),
      ticket({ id: '02-second', execution: 'needs-decision', lastExecution: 4 }),
    ],
  }))
  const second = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '02-second', execution: 'needs-decision', lastExecution: 4 }),
      ticket({ id: '01-first', execution: 'needs-decision', lastExecution: 2 }),
    ],
  }))
  assert.equal(first[0].stateVersion, second[0].stateVersion)
  assert.equal(first[0].stateVersion, 'needs-human:01-first@needs-decision#2,02-second@needs-decision#4')
})

test('a newly observed needs-decision ticket changes the version', () => {
  const before = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'needs-decision', lastExecution: 2 })],
  }))
  const after = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'needs-decision', lastExecution: 2 }),
      ticket({ id: '02-second', execution: 'needs-decision', lastExecution: 3 }),
    ],
  }))
  assert.notEqual(before[0].stateVersion, after[0].stateVersion)
})

test('the 44-blocked / 51-failed fixture produces no human notification at all', () => {
  const events = detectNotificationEvents(observation({
    feature: 'model-distillation-v2',
    tickets: [
      ticket({
        id: 'model-distillation-v2/44',
        title: 'Blocked worker report',
        execution: 'blocked',
        blockedCause: 'integration-conflict',
        lastExecution: 1,
        lastExecutionStatus: 'blocked',
        lastExecutionSummary: 'the merge of task/44 conflicted in src/a.ts',
      }),
      ticket({
        id: 'model-distillation-v2/51',
        title: 'Distil the loop',
        execution: 'failed',
        lastExecution: 4,
        lastExecutionStatus: 'failed',
        lastExecutionSummary: 'Invalid structured Report: Worker stopped with reason aborted.',
      }),
    ],
    run: {
      status: 'stopped',
      stopReason: 'no-progressable-work',
      stopMessage: '44 blocked and 51 failed both need a person',
      updatedAt: '2026-12-21T12:00:00.000Z',
    },
  }))
  assert.deepEqual(events, [], 'the Domain Lead owns both tickets: no message, no run.failed')
})

test('a blocked ticket never notifies, whatever its cause', () => {
  for (const blockedCause of [undefined, 'integration-conflict', 'verification-failed', 'prerequisite-dropped']) {
    const events = detectNotificationEvents(observation({
      tickets: [ticket({
        id: '44-blocked',
        execution: 'blocked',
        lastExecution: 1,
        ...(blockedCause === undefined ? {} : { blockedCause }),
      })],
    }))
    assert.deepEqual(events, [], `a blocked ticket (${blockedCause ?? 'no cause'}) is Domain-Lead-owned`)
  }
})

test('a failed Worker report never notifies', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({
      id: '51-failed',
      title: 'Distil the loop',
      execution: 'failed',
      lastExecution: 4,
      lastExecutionStatus: 'failed',
      lastExecutionSummary: 'Invalid structured Report: Worker stopped with reason aborted.',
    })],
  }))
  assert.deepEqual(events, [], 'a failed Worker report is the Domain Lead retry decision')
})

test('unfinalised draft tickets never notify', () => {
  const events = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'done', lastExecution: 4 }),
      ticket({ id: 'demo/06-finding', title: 'Fix the finding', execution: 'draft' }),
      ticket({ id: 'demo/07-second-finding', title: 'Second finding', execution: 'draft' }),
    ],
  }))
  assert.deepEqual(events, [], 'a draft is finalised or cancelled by the Domain Lead, not a human message')
})

test('a dispatch-failed run never notifies', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'review' })],
    run: {
      status: 'stopped',
      stopReason: 'dispatch-failed',
      stopMessage: 'the requirement worktree has uncommitted changes: src/a.ts',
      updatedAt: '2026-12-21T10:00:00.000Z',
    },
  }))
  assert.deepEqual(events, [], 'a dispatch failure is repaired and retried by the Domain Lead')
})

test('overall-review findings never notify, even with a needs-decision run', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'done' })],
    review: { verdict: 'findings', cycle: 3, reviewedTaskIds: ['01-first'] },
    run: { status: 'needs-decision', stopReason: 'review-findings' },
  }))
  assert.deepEqual(events, [], 'review findings are re-worked by the Domain Lead, not escalated here')
})

test('a post-integration verification streak never notifies', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({
      id: '02-event-detection',
      title: '四类事件',
      execution: 'blocked',
      blockedCause: 'verification-failed',
      lastExecution: 6,
      lastExecutionStatus: 'blocked',
      lastExecutionSummary: 'Post-integration verification failed again',
    })],
    run: { status: 'stopped', stopReason: 'verification-failed', updatedAt: '2026-12-21T11:00:00.000Z' },
  }))
  assert.deepEqual(events, [], 'the Domain Lead requeues verification; no run.failed exists any more')
})

test('a needs-decision ticket and a Domain-Lead-owned state share one needs-human event', () => {
  const events = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'blocked', lastExecution: 2 }),
      ticket({ id: '02-second', execution: 'needs-decision', lastExecution: 3 }),
      ticket({ id: '03-third', execution: 'draft' }),
    ],
  }))
  assert.equal(events.length, 1)
  assert.deepEqual(events[0].tickets.map(candidate => candidate.id), ['02-second'],
    'only the needs-decision ticket is a human-waiting state')
  assert.equal(events[0].stateVersion, 'needs-human:02-second@needs-decision#3')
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
    ['a passing post-integration verification (done)', observation({
      tickets: [ticket({ id: '01-first', execution: 'done', lastExecution: 6 })],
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
    ['a blocked ticket waiting for the Domain Lead', observation({
      tickets: [ticket({ id: '01-first', execution: 'blocked', lastExecution: 2 })],
      run: { status: 'stopped', stopReason: 'no-progressable-work' },
    })],
    ['a failed Worker report', observation({
      tickets: [ticket({ id: '01-first', execution: 'failed', lastExecution: 4 })],
    })],
    ['a draft awaiting finalisation', observation({
      tickets: [ticket({ id: '01-first', execution: 'draft' })],
    })],
  ]
  for (const [label, value] of noise) {
    assert.deepEqual(detectNotificationEvents(value), [], label)
  }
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

test('a pass review is run.completed only; no needs-human findings event is added', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'done', lastExecution: 4 })],
    review: { verdict: 'pass', cycle: 3, reviewedTaskIds: ['01-first'] },
    run: { status: 'completed' },
  }))
  assert.deepEqual(events.map(event => event.kind), ['run.completed'])
  assert.equal(events[0].stateVersion, 'completed:review-3')
  assert.equal(events[0].deferred, undefined)
})

test('a needs-human event carries the latest execution summary, continuation and unresolved items', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({
      id: '01-first',
      title: 'First ticket',
      execution: 'needs-decision',
      lastExecution: 4,
      lastExecutionStatus: 'needs-decision',
      lastExecutionSummary: 'the change needs src/outside-scope.ts',
      lastExecutionUnresolved: ['src/outside-scope.ts is outside the write scope'],
      lastExecutionContinuation: 'widen the write scope and rerun',
      lastExecutionNeeds: ['answer'],
    })],
  }))
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'run.needs-human')
  const [eventTicket] = events[0].tickets
  assert.equal(eventTicket.lastExecution, 4)
  assert.equal(eventTicket.lastExecutionStatus, 'needs-decision')
  assert.equal(eventTicket.lastExecutionSummary, 'the change needs src/outside-scope.ts')
  assert.deepEqual(eventTicket.lastExecutionUnresolved, ['src/outside-scope.ts is outside the write scope'])
  assert.equal(eventTicket.lastExecutionContinuation, 'widen the write scope and rerun')
  assert.deepEqual(eventTicket.lastExecutionNeeds, ['answer'])
})

test('the needs-human template renders the needs-decision question and its reply options', () => {
  const [event] = detectNotificationEvents(observation({
    tickets: [ticket({
      id: '03-decide',
      title: 'Choose the write scope',
      execution: 'needs-decision',
      lastExecution: 2,
      lastExecutionSummary: 'the change needs src/outside-scope.ts',
      lastExecutionContinuation: 'widen the write scope and rerun',
    })],
  }))
  for (const language of ['zh', 'en'] as const) {
    const message = renderNotification(event, language)
    assert.match(message, /03-decide/u)
    assert.match(message, /the change needs src\/outside-scope\.ts/u)
    assert.match(message, /widen the write scope and rerun/u)
  }
  const english = renderNotification(event, 'en')
  assert.match(english, /^\*\*Reply options\*\*/mu)
  assert.match(english, /^1\. \*\*Act on the suggestion\*\*/mu)
})

test('notificationTicketState carries the latest execution facts', () => {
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
  assert.equal(state.id, '01-first')
  assert.equal(state.title, 'First ticket')
  assert.equal(state.execution, 'needs-decision')
  assert.equal(state.blockedCause, undefined)
  assert.equal(state.lastExecution, 2)
  assert.equal(state.lastExecutionStatus, 'needs-decision')
  assert.equal(state.lastExecutionSummary, 'the change needs src/outside-scope.ts')
  assert.deepEqual(state.lastExecutionUnresolved, ['src/outside-scope.ts is outside the write scope'])
  assert.equal(state.lastExecutionContinuation, 'widen the write scope and rerun')
  assert.deepEqual(state.lastExecutionNeeds, ['answer'])
})

test('notificationTicketState reads the newest execution entry whatever its status', () => {
  const state = notificationTicketState(view({
    execution: 'blocked',
    executionEntries: [
      { execution: 1, status: 'blocked', summary: 'failed' },
      { execution: 3, status: 'blocked', summary: 'failed again' },
      { execution: 2, status: 'blocked', summary: 'failed twice' },
    ],
  }))
  assert.equal(state.lastExecution, 3)
  assert.equal(state.lastExecutionSummary, 'failed again')
})

test('detection rejects a blank Workspace or ticket execution state', () => {
  assert.throws(() => detectNotificationEvents(observation({ workspace: ' ' })), /non-empty workspace/u)
  assert.throws(
    () => detectNotificationEvents(observation({ tickets: [ticket({ execution: ' ' })] })),
    /non-empty execution state/u,
  )
})

function view(overrides: Partial<NotificationTicketViewLike> = {}): NotificationTicketViewLike {
  return {
    id: '01-first',
    title: 'First ticket',
    execution: 'needs-decision',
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

test('orchestrator-failed adds to the current needs-human and completed events', () => {
  const cases: Array<[string, Partial<NotificationObservation>]> = [
    ['run.needs-human', {
      tickets: [ticket({ id: '01-first', execution: 'needs-decision', lastExecution: 2 })],
    }],
    ['run.completed', {
      tickets: [ticket({ id: '01-first', execution: 'done', lastExecution: 9 })],
      review: { verdict: 'pass', cycle: 3, reviewedTaskIds: ['01-first'] },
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
