import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DISPLAY_TITLE_HEADER_LINES,
  detectNotificationEvents,
  notificationRepairRequestState,
  notificationTicketState,
  parseDisplayTitle,
  writtenHumanRequest,
} from '../src/notification-events.js'
import type {
  NotificationHumanDecisionState,
  NotificationObservation,
  NotificationTicketState,
  NotificationTicketViewLike,
} from '../src/notification-events.js'
import { requestRepair } from '../src/repair-requests.js'
import type { RepairRequest, RepairRequestState } from '../src/repair-requests.js'
import type { HumanDecisionOption } from '../src/human-decisions.js'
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

/** One escalated human decision request, the only production needs-human source. */
function decision(overrides: Partial<NotificationHumanDecisionState> = {}): NotificationHumanDecisionState {
  return {
    id: 'hd-aaa',
    version: 1,
    source: 'needs-decision',
    sourceKind: 'needs-decision',
    task: '03-decide',
    title: 'Choose the write scope',
    decide: '是否允许改动 src/outside-scope.ts',
    whyNow: '这张票已经因为写范围不足停下，再跑一次仍会被拒。',
    recommendation: '扩大写范围到 src/outside-scope.ts 后重跑这张票。',
    howToReply: '回复 1 同意扩大范围 / 2 保持原范围 / 3 先挂起',
    ...overrides,
  }
}

test('the stored vocabulary keeps the retired kinds readable for history beside the two active kinds', () => {
  assert.deepEqual([...NOTIFY_EVENT_KINDS], [
    'run.needs-human',
    'run.completed',
    'run.orchestrator-failed',
    'run.lifecycle',
  ], 'the stored shapes stay readable for old queued snapshots and historical cards; detection only emits needs-human and completed')
})

test('a needs-decision ticket on its own is not a human notification', () => {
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
  assert.deepEqual(events, [],
    'a Worker report or a Domain Lead state write is answered by the Domain Lead, not escalated to a person')
})

test('an escalated decision request is one run.needs-human event', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '03-decide', execution: 'needs-decision', lastExecution: 2 })],
    humanDecisions: [decision()],
  }))
  assert.equal(events.length, 1)
  const [event] = events
  assert.equal(event.kind, 'run.needs-human')
  assert.equal(event.workspace, WORKSPACE)
  assert.equal(event.feature, FEATURE)
  assert.equal(event.deferred, undefined, 'an escalated request takes the immediate needs-human path')
  assert.equal(event.itemKey, 'decision:hd-aaa', 'each request owns its dedupe slot')
  assert.deepEqual(event.tickets, [], 'no ticket fact travels with the message')
  assert.deepEqual(event.humanDecision, {
    id: 'hd-aaa',
    version: 1,
    source: 'needs-decision',
    sourceKind: 'needs-decision',
    task: '03-decide',
    title: 'Choose the write scope',
    decide: '是否允许改动 src/outside-scope.ts',
    whyNow: '这张票已经因为写范围不足停下，再跑一次仍会被拒。',
    recommendation: '扩大写范围到 src/outside-scope.ts 后重跑这张票。',
    howToReply: '回复 1 同意扩大范围 / 2 保持原范围 / 3 先挂起',
  })
  assert.equal(event.stateVersion, 'needs-human:hd-aaa@v1')
  assert.equal(event.run, undefined, 'no run fact is attached to a decision event')
})

test('the decision version is stable on replay and changes for a new record or version', () => {
  const needsDecision = {
    tickets: [ticket({ id: '03-decide', execution: 'needs-decision', lastExecution: 2 })],
    humanDecisions: [decision()],
  }
  const first = detectNotificationEvents(observation(needsDecision))
  const replay = detectNotificationEvents(observation(needsDecision))
  assert.equal(first[0].stateVersion, replay[0].stateVersion,
    'the same request and version replay the same state version')

  const nextVersion = detectNotificationEvents(observation({
    ...needsDecision,
    humanDecisions: [decision({ version: 2 })],
  }))
  assert.equal(nextVersion[0].stateVersion, 'needs-human:hd-aaa@v2',
    'a text update is a new version and notifies once more')

  const another = detectNotificationEvents(observation({
    humanDecisions: [decision({ id: 'hd-bbb', task: '04-second' })],
    tickets: [ticket({ id: '04-second', execution: 'needs-decision' })],
  }))
  assert.equal(another[0].stateVersion, 'needs-human:hd-bbb@v1',
    'a new record is a new state version')
})

test('several open requests produce one event each and are never merged', () => {
  const events = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '03-decide', execution: 'needs-decision', lastExecution: 2 }),
      ticket({ id: '04-second', execution: 'needs-decision', lastExecution: 5 }),
    ],
    humanDecisions: [
      decision(),
      decision({
        id: 'hd-bbb',
        task: '04-second',
        title: 'Pick the release branch',
        decide: '这次修复进 dev 还是 hotfix 分支？',
        whyNow: '两条分支都需要这个修复，但验证只能跑一条。',
        recommendation: '先进 hotfix，再由 dev 合并。',
        howToReply: '回复 1 hotfix / 2 dev / 3 挂起',
      }),
    ],
  }))
  assert.deepEqual(events.map(event => event.itemKey), ['decision:hd-aaa', 'decision:hd-bbb'])
  assert.deepEqual(events.map(event => event.stateVersion), ['needs-human:hd-aaa@v1', 'needs-human:hd-bbb@v1'])
  assert.deepEqual(events.map(event => event.humanDecision?.title), [
    'Choose the write scope',
    'Pick the release branch',
  ], 'each request keeps its own written text; no progress summary is produced')
})

test('a request whose ticket left needs-decision is silent', () => {
  for (const execution of ['pending', 'running', 'blocked', 'done', 'dropped']) {
    const events = detectNotificationEvents(observation({
      tickets: [ticket({ id: '03-decide', execution })],
      humanDecisions: [decision()],
    }))
    assert.deepEqual(events, [], `a ${execution} ticket is not waiting for the escalated decision`)
  }
})

test('a request for another ticket or feature is not attached to this ticket', () => {
  const mismatch = detectNotificationEvents(observation({
    tickets: [ticket({ id: '03-decide', execution: 'needs-decision' })],
    humanDecisions: [decision({ task: '04-other' })],
  }))
  assert.deepEqual(mismatch, [], 'the request must name the ticket it was escalated for')
})

test('a conversation question notifies without any needs-decision ticket', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'done' })],
    humanDecisions: [decision({
      id: 'hd-conv',
      sourceKind: 'conversation',
      task: undefined,
      topic: 'open-repair-ticket',
      title: 'Open a separate repair ticket?',
      decide: 'Should this acceptance fix become its own repair ticket?',
      whyNow: 'The repair would touch the integration script, outside this feature.',
      recommendation: 'Open one repair ticket and keep this feature closed.',
      howToReply: 'Reply 1 to open it / 2 to skip it / 3 to hold.',
    })],
  }))
  assert.equal(events.length, 1, 'the explicit conversation request is the whole event')
  const [event] = events
  assert.equal(event.kind, 'run.needs-human')
  assert.equal(event.itemKey, 'decision:hd-conv')
  assert.equal(event.stateVersion, 'needs-human:hd-conv@v1')
  assert.deepEqual(event.tickets, [], 'no ticket fact travels with a conversation question')
  assert.equal(event.humanDecision?.sourceKind, 'conversation')
  assert.equal(event.humanDecision?.task, undefined)
  assert.equal(event.humanDecision?.topic, 'open-repair-ticket')
})

test('a conversation question stays open after the tickets move on, and each version is its own event', () => {
  const conversation = decision({
    id: 'hd-conv',
    sourceKind: 'conversation',
    task: undefined,
    topic: 'open-repair-ticket',
  })
  const done = detectNotificationEvents(observation({
    tickets: [ticket({ id: '03-decide', execution: 'done' })],
    humanDecisions: [conversation],
  }))
  assert.equal(done.length, 1, 'a conversation question has no ticket state to leave')

  const replay = detectNotificationEvents(observation({
    tickets: [ticket({ id: '03-decide', execution: 'done' })],
    humanDecisions: [conversation],
  }))
  assert.equal(replay[0].stateVersion, done[0].stateVersion, 'the same request and version replay the same event')

  const updated = detectNotificationEvents(observation({
    tickets: [ticket({ id: '03-decide', execution: 'done' })],
    humanDecisions: [{ ...conversation, version: 2 }],
  }))
  assert.equal(updated[0].stateVersion, 'needs-human:hd-conv@v2', 'a new written version notifies once more')
})

test('plain conversation with no written request produces no event at all', () => {
  // Nothing in ticket state, run state or review state is read as a question:
  // only a request written through the DL entry can notify.
  const events = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'done' }),
      ticket({ id: '02-second', execution: 'pending' }),
    ],
    run: { status: 'stopped', stopReason: 'no-ready-tasks', stopMessage: 'nothing left to do' },
  }))
  assert.deepEqual(events, [])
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

test('a findings review conclusion no longer produces any notification', () => {
  const cases: Array<[string, Partial<NotificationObservation>]> = [
    ['with a needs-decision run stop', {
      tickets: [ticket({ id: '01-first', execution: 'done' })],
      review: { verdict: 'findings', cycle: 3, reviewedTaskIds: ['01-first'] },
      run: { status: 'needs-decision', grantId: 'grant-run-1', stopReason: 'review-findings' },
    }],
    ['without any run record', {
      tickets: [ticket({ id: '01-first', execution: 'done' })],
      review: { verdict: 'findings', cycle: 4, reviewedTaskIds: ['01-first'] },
    }],
    ['alongside another stop reason', {
      tickets: [ticket({ id: '01-first', execution: 'done' })],
      review: { verdict: 'findings', cycle: 3, reviewedTaskIds: ['01-first'] },
      run: {
        status: 'stopped',
        grantId: 'grant-run-1',
        stopReason: 'no-progressable-work',
        stopMessage: 'the last ticket needs the Domain Lead',
      },
    }],
  ]
  for (const [label, extra] of cases) {
    assert.deepEqual(detectNotificationEvents(observation(extra)), [],
      `${label}: findings stay on the workbench instead of becoming a push notification`)
  }
})

test('a generic run stop no longer notifies, and a later stop or a recovered start stays silent too', () => {
  const stopped = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'failed' })],
    run: {
      status: 'stopped',
      grantId: 'grant-run-9',
      stopReason: 'no-progressable-work',
      stopMessage: 'ticket 01 failed',
    },
  }))
  assert.deepEqual(stopped, [], 'a stopped run is progress the Domain Lead owns')
  for (const run of [
    { status: 'stopped', grantId: 'grant-run-2', stopReason: 'soft-stop' },
    { status: 'needs-decision', grantId: 'grant-run-3', stopReason: 'ticket-needs-decision' },
    { status: 'running', grantId: 'grant-run-2', startedAt: '2026-12-21T12:00:00.000Z' },
    { status: 'completed', grantId: 'grant-run-2' },
    { status: 'waiting-integration', grantId: 'grant-run-2' },
    { status: 'waiting-review', grantId: 'grant-run-2' },
  ]) {
    assert.deepEqual(detectNotificationEvents(observation({ run })), [],
      `run status ${run.status} is not pushed`)
  }
})

test('a delivery is still run.completed whatever terminal facts the run record carries', () => {
  const delivered = {
    tickets: [ticket({ id: '01-first', execution: 'done', lastExecution: 9 })],
    review: { verdict: 'pass' as const, cycle: 4, reviewedTaskIds: ['01-first'] },
    deliverySummary: { title: 'Delivery title', summary: 'What was delivered.' },
  }
  for (const run of [
    { status: 'completed', grantId: 'grant-run-1' },
    { status: 'stopped', grantId: 'grant-run-1', stopReason: 'no-progressable-work' },
    { status: 'needs-decision', grantId: 'grant-run-1', stopReason: 'ticket-needs-decision' },
    { status: 'running', grantId: 'grant-run-1' },
    { status: 'completed', grantId: 'grant-run-1', stopReason: 'review-findings' },
  ]) {
    const events = detectNotificationEvents(observation({ ...delivered, run }))
    assert.deepEqual(events.map(event => event.kind), ['run.completed'],
      `the old run lifecycle facts (${run.status}) never drop or replace the real delivery result`)
    assert.equal(events[0]!.stateVersion, 'completed:review-4')
  }
  const passOnly = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'done' })],
    review: { verdict: 'pass', cycle: 4, reviewedTaskIds: ['01-first'] },
    run: { status: 'completed', grantId: 'grant-run-1' },
  }))
  assert.deepEqual(passOnly, [], 'a pass without written delivery text emits nothing at all')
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

test('Domain-Lead-owned states beside a needs-decision ticket still never notify', () => {
  const events = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'blocked', lastExecution: 2 }),
      ticket({ id: '02-second', execution: 'needs-decision', lastExecution: 3 }),
      ticket({ id: '03-third', execution: 'draft' }),
    ],
  }))
  assert.deepEqual(events, [],
    'a blocked or draft ticket is Domain-Lead-owned and the needs-decision ticket was not escalated')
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
    deliverySummary: { title: 'Delivery title', summary: 'What was delivered.' },
    run: { status: 'completed', updatedAt: '2026-12-21T11:00:00.000Z' },
  }))
  assert.equal(events.length, 1)
  const [event] = events
  assert.equal(event.kind, 'run.completed')
  assert.equal(event.review?.verdict, 'pass')
  assert.equal(event.review?.cycle, 3)
  assert.equal(event.stateVersion, 'completed:review-3')
  assert.deepEqual(event.tickets, [], 'the delivery message names no ticket')
  assert.deepEqual(event.delivery, { title: 'Delivery title', summary: 'What was delivered.' })
})

test('a pass review without a written delivery summary produces no delivery event at all', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'done', lastExecution: 9 })],
    review: { verdict: 'pass', cycle: 3, reviewedTaskIds: ['01-first'] },
  }))
  assert.deepEqual(events, [],
    'the Host never falls back to a feature name, a ticket id or an automatic summary')
})

test('the delivery event carries exactly the written title and summary', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'done' })],
    review: { verdict: 'pass', cycle: 5, reviewedTaskIds: ['01-first'] },
    deliverySummary: {
      title: '  登录改造已完成  ',
      summary: '新的登录流程已经上线，旧入口仍然可用。',
    },
  }))
  assert.equal(events.length, 1)
  assert.deepEqual(events[0].delivery, {
    title: '登录改造已完成',
    summary: '新的登录流程已经上线，旧入口仍然可用。',
  })
  assert.deepEqual(events[0].tickets, [])
})

test('a pass review that misses a ticket is not a completion', () => {
  const events = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'done' }),
      ticket({ id: '02-second', execution: 'done' }),
    ],
    review: { verdict: 'pass', cycle: 4, reviewedTaskIds: ['01-first'] },
    deliverySummary: { title: 'Delivery title', summary: 'What was delivered.' },
  }))
  assert.deepEqual(events, [])
})

test('a pass review covering an extra ticket is not a completion', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'done' })],
    review: { verdict: 'pass', cycle: 4, reviewedTaskIds: ['01-first', '02-removed'] },
    deliverySummary: { title: 'Delivery title', summary: 'What was delivered.' },
  }))
  assert.deepEqual(events, [])
})

test('a pass review of a feature with no tickets is not a completion', () => {
  const events = detectNotificationEvents(observation({
    tickets: [],
    review: { verdict: 'pass', cycle: 1 },
    deliverySummary: { title: 'Delivery title', summary: 'What was delivered.' },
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
    deliverySummary: { title: 'Delivery title', summary: 'What was delivered.' },
    run: { status: 'completed' },
  }))
  assert.equal(events.length, 1)
  const [event] = events
  assert.equal(event.kind, 'run.completed')
  assert.equal(event.stateVersion, 'completed:review-7')
  assert.deepEqual(event.tickets, [], 'no ticket fact travels with a delivery result')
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
    deliverySummary: { title: 'Delivery title', summary: 'What was delivered.' },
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
    deliverySummary: { title: 'Delivery title', summary: 'What was delivered.' },
  })), [], 'a pass reviewing nothing completes nothing')
  assert.deepEqual(detectNotificationEvents(observation({
    tickets,
    review: { verdict: 'pass', cycle: 7 },
    deliverySummary: { title: 'Delivery title', summary: 'What was delivered.' },
  })), [], 'a pass without reviewedTaskIds completes nothing either')
})

test('the pass review must cover exactly the non-dropped tickets', () => {
  assert.deepEqual(detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'done' }),
      ticket({ id: '06-dropped', execution: 'dropped' }),
    ],
    review: { verdict: 'pass', cycle: 7, reviewedTaskIds: ['01-first', '06-dropped'] },
    deliverySummary: { title: 'Delivery title', summary: 'What was delivered.' },
  })), [], 'a review that still counts the cancelled ticket is stale')
  assert.deepEqual(detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'done' }),
      ticket({ id: '02-second', execution: 'done' }),
      ticket({ id: '06-dropped', execution: 'dropped' }),
    ],
    review: { verdict: 'pass', cycle: 7, reviewedTaskIds: ['01-first'] },
    deliverySummary: { title: 'Delivery title', summary: 'What was delivered.' },
  })), [], 'ignoring dropped tickets does not ignore a missing done ticket')
})

test('a pass review is run.completed only; no needs-human findings event is added', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'done', lastExecution: 4 })],
    review: { verdict: 'pass', cycle: 3, reviewedTaskIds: ['01-first'] },
    deliverySummary: { title: 'Delivery title', summary: 'What was delivered.' },
    run: { status: 'completed' },
  }))
  assert.deepEqual(events.map(event => event.kind), ['run.completed'])
  assert.equal(events[0].stateVersion, 'completed:review-3')
  assert.equal(events[0].deferred, undefined)
})

test('a decision event carries no ticket facts at all', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({
      id: '03-decide',
      title: 'First ticket',
      execution: 'needs-decision',
      lastExecution: 4,
      lastExecutionStatus: 'needs-decision',
      lastExecutionSummary: 'the change needs src/outside-scope.ts',
      lastExecutionUnresolved: ['src/outside-scope.ts is outside the write scope'],
      lastExecutionContinuation: 'widen the write scope and rerun',
      lastExecutionNeeds: ['answer'],
    })],
    humanDecisions: [decision({ task: '03-decide' })],
  }))
  assert.equal(events.length, 1)
  assert.deepEqual(events[0].tickets, [],
    'the notification body may not name a ticket, a Worker, a stack trace or a tool')
  assert.equal(events[0].humanDecision?.task, '03-decide',
    'the source ticket stays in the stored record, not in the message facts')
})

test('the decision template is the written title plus the four lines and nothing else', () => {
  const [event] = detectNotificationEvents(observation({
    tickets: [ticket({ id: '03-decide', execution: 'needs-decision', lastExecution: 2 })],
    humanDecisions: [decision()],
  }))
  for (const language of ['zh', 'en'] as const) {
    const message = renderNotification(event, language)
    const lines = message.trimEnd().split('\n')
    assert.equal(lines[0], '## Choose the write scope', `${language}: the written title is the heading`)
    assert.equal(lines[1], '', `${language}: one blank line separates the heading`)
    assert.deepEqual(lines.slice(2).map(line => line.replace(/^\*\*[^*]+\*\* /u, '')), [
      '是否允许改动 src/outside-scope.ts',
      '这张票已经因为写范围不足停下，再跑一次仍会被拒。',
      '扩大写范围到 src/outside-scope.ts 后重跑这张票。',
      '回复 1 同意扩大范围 / 2 保持原范围 / 3 先挂起',
    ], `${language}: exactly the four written lines follow, verbatim`)
  }
  const english = renderNotification(event, 'en')
  assert.match(english, /^\*\*What you need to decide:\*\* /mu)
  assert.match(english, /^\*\*Why this needs you now:\*\* /mu)
  assert.match(english, /^\*\*My recommendation:\*\* /mu)
  assert.match(english, /^\*\*How you can reply:\*\* /mu)
  const chinese = renderNotification(event, 'zh')
  assert.match(chinese, /^\*\*要你决定什么：\*\* /mu)
  assert.match(chinese, /^\*\*为什么现在需要你：\*\* /mu)
  assert.match(chinese, /^\*\*我的建议：\*\* /mu)
  assert.match(chinese, /^\*\*你可以怎么回：\*\* /mu)
})

test('the decision message never contains a ticket id, Worker, UUID, stack trace or tool name', () => {
  const [event] = detectNotificationEvents(observation({
    tickets: [ticket({ id: '03-decide', execution: 'needs-decision' })],
    humanDecisions: [decision()],
  }))
  const message = renderNotification(event, 'en')
  for (const technical of ['03-decide', 'demo/03', 'Worker', 'worker-1', 'uuid', 'superagent_task', 'at src/', 'stack']) {
    assert.equal(message.includes(technical), false, `${technical} is not part of the human message`)
  }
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

test('none of the five orchestrator-failure kinds produce a notification any more', () => {
  for (const kind of ORCHESTRATOR_FAILURE_KINDS) {
    const events = detectNotificationEvents(observation({
      tickets: [ticket({ id: '01-first', execution: 'pending' })],
      orchestratorFailure: orchestratorFailure({ kind }),
    }))
    assert.deepEqual(events, [], `${kind}: orchestrator failures are handled by the Domain Lead on the workbench`)
  }
  const record = orchestratorFailure()
  for (const changed of [
    { ...record },
    orchestratorFailure({ at: '2026-12-22T11:00:00.000Z' }),
    orchestratorFailure({ kind: 'report-missing' }),
  ]) {
    assert.deepEqual(detectNotificationEvents(observation({ orchestratorFailure: changed })), [],
      'no failure record, old or new, is turned into an event')
  }
})

test('written decisions and deliveries are kept when an orchestrator failure is also present', () => {
  const cases: Array<[string, Partial<NotificationObservation>]> = [
    ['run.needs-human', {
      tickets: [ticket({ id: '03-decide', execution: 'needs-decision', lastExecution: 2 })],
      humanDecisions: [decision({ task: '03-decide' })],
    }],
    ['run.completed', {
      tickets: [ticket({ id: '01-first', execution: 'done', lastExecution: 9 })],
      review: { verdict: 'pass', cycle: 3, reviewedTaskIds: ['01-first'] },
      deliverySummary: { title: 'Delivery title', summary: 'What was delivered.' },
    }],
  ]
  for (const [label, extra] of cases) {
    const without = detectNotificationEvents(observation(extra))
    assert.deepEqual(without.map(event => event.kind), [label], label)
    const withFailure = detectNotificationEvents(observation({ ...extra, orchestratorFailure: orchestratorFailure() }))
    assert.deepEqual(withFailure, without, `${label} is unchanged and adds no failure alert`)
  }
})

test('a malformed orchestrator-failure record is ignored because it is no longer a trigger', () => {
  for (const record of [
    orchestratorFailure({ kind: 'not-a-kind' as 'model-error' }),
    orchestratorFailure({ message: ' ' }),
    orchestratorFailure({ at: ' ' }),
  ]) {
    assert.deepEqual(detectNotificationEvents(observation({ orchestratorFailure: record })), [],
      'retired failure facts never throw or notify')
  }
})

/** One open major repair request carrying the controller's written title + four lines. */
function majorRepair(overrides: Partial<RepairRequest> = {}): RepairRequest {
  return {
    id: 'rr-aaa',
    workspace: WORKSPACE,
    feature: FEATURE,
    task: 'demo/06',
    kind: 'authorization',
    risk: 'major',
    status: 'open',
    phenomenon: 'The requested change moves an authorization boundary (src/private/scope.ts).',
    evidence: '.scratch/demo/issues/06.md line 42: TypeError: cannot read properties of undefined',
    suggestion: 'Ask the human before changing the boundary; see superagent_task.',
    createdAt: '2026-12-21T11:00:00.000Z',
    requestedBy: 'controller-session',
    human: {
      title: '这处改动要不要扩大授权范围',
      decide: '是否允许这次修复改到授权边界之外的代码。',
      whyNow: '不扩大范围，这次修复重跑仍会被拒绝。',
      recommendation: '先扩大这一处范围，再由领域主责收尾。',
      howToReply: '回复 1 同意扩大 / 2 保持现状 / 3 先挂起。',
      version: 1,
    },
    ...overrides,
  }
}

function repairObservation(request: RepairRequest): NotificationObservation {
  const state = notificationRepairRequestState(request)
  return observation(state === undefined ? {} : { majorRepairRequests: [state] })
}

test('an open major repair request with written text is one needs-human event that never reads the technical fields', () => {
  const request = majorRepair()
  const state = notificationRepairRequestState(request)
  assert.ok(state)
  const events = detectNotificationEvents(observation({ majorRepairRequests: [state] }))
  assert.equal(events.length, 1)
  const [event] = events
  assert.equal(event.kind, 'run.needs-human')
  assert.equal(event.workspace, WORKSPACE)
  assert.equal(event.feature, FEATURE)
  assert.equal(event.deferred, undefined, 'a repair request takes the immediate needs-human path')
  assert.equal(event.itemKey, 'repair:rr-aaa')
  assert.equal(event.stateVersion, 'needs-human:repair:rr-aaa@v1')
  assert.deepEqual(event.tickets, [], 'no ticket fact travels with the message')
  assert.equal(event.humanDecision, undefined)
  assert.deepEqual(event.majorRepair, {
    id: 'rr-aaa',
    version: 1,
    task: 'demo/06',
    title: '这处改动要不要扩大授权范围',
    decide: '是否允许这次修复改到授权边界之外的代码。',
    whyNow: '不扩大范围，这次修复重跑仍会被拒绝。',
    recommendation: '先扩大这一处范围，再由领域主责收尾。',
    howToReply: '回复 1 同意扩大 / 2 保持现状 / 3 先挂起。',
  })
  const rendered = renderNotification(event, 'zh')
  for (const technical of [
    FEATURE,
    'demo/06',
    'controller-session',
    'src/private/scope.ts',
    'TypeError',
    'superagent_task',
  ]) {
    assert.equal(rendered.includes(technical), false, `${technical} stays out of the message`)
  }
})

test('only an open major request with a complete written block notifies', () => {
  for (const [label, request] of [
    ['routine', majorRepair({ risk: 'routine' })],
    ['accepted', majorRepair({ status: 'accepted' })],
    ['rejected', majorRepair({ status: 'rejected' })],
    ['stale', majorRepair({ status: 'stale' })],
    ['without written text', majorRepair({ human: undefined })],
    ['with a partial block', majorRepair({
      human: { ...majorRepair().human!, decide: '' },
    })],
  ] as [string, RepairRequest][]) {
    assert.equal(notificationRepairRequestState(request), undefined, `${label} is not a notification source`)
    assert.deepEqual(detectNotificationEvents(repairObservation(request)), [], `${label} produces no event`)
  }
})

test('a repair request version is stable on replay and a new version or request notifies once more', () => {
  const base = notificationRepairRequestState(majorRepair())!
  const replay = notificationRepairRequestState(majorRepair())!
  assert.equal(
    detectNotificationEvents(observation({ majorRepairRequests: [base] }))[0].stateVersion,
    detectNotificationEvents(observation({ majorRepairRequests: [replay] }))[0].stateVersion,
    'the same request and version replay the same state version',
  )
  const next = notificationRepairRequestState(majorRepair({
    human: { ...majorRepair().human!, recommendation: '改成先进 hotfix。', version: 2 },
  }))!
  assert.equal(
    detectNotificationEvents(observation({ majorRepairRequests: [next] }))[0].stateVersion,
    'needs-human:repair:rr-aaa@v2',
    'a rewritten line is a new version and notifies once more',
  )
  const another = notificationRepairRequestState(majorRepair({ id: 'rr-bbb', task: 'demo/07' }))!
  assert.equal(
    detectNotificationEvents(observation({ majorRepairRequests: [another] }))[0].stateVersion,
    'needs-human:repair:rr-bbb@v1',
    'a new request is a new state version',
  )
})

test('an escalated decision and an open major repair request are two separate events', () => {
  const repair = notificationRepairRequestState(majorRepair())!
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '03-decide', execution: 'needs-decision' })],
    humanDecisions: [decision()],
    majorRepairRequests: [repair],
  }))
  assert.deepEqual(events.map(event => event.itemKey), ['decision:hd-aaa', 'repair:rr-aaa'])
  assert.deepEqual(events.map(event => event.stateVersion), [
    'needs-human:hd-aaa@v1',
    'needs-human:repair:rr-aaa@v1',
  ])
  assert.equal(writtenHumanRequest(events[0])?.title, 'Choose the write scope')
  assert.equal(writtenHumanRequest(events[1])?.title, '这处改动要不要扩大授权范围')
})

test('a repair request task is named feature-qualified once', () => {
  const qualified = notificationRepairRequestState(majorRepair({ task: 'demo/09' }))
  assert.equal(qualified?.task, 'demo/09')
  const bare = notificationRepairRequestState(majorRepair({ task: '09' }))
  assert.equal(bare?.task, 'demo/09', 'a bare number is qualified with the feature')
})

/* -------------------------------------------------------------------------- */
/* The authorization source (human-friendly-notifications/05)                  */
/* -------------------------------------------------------------------------- */

/** The system-written authorization request, as the observer hands it over. */
function authorizationDecision(
  overrides: Partial<NotificationHumanDecisionState> = {},
): NotificationHumanDecisionState {
  return {
    id: 'hd-auth',
    version: 1,
    source: 'authorization',
    task: 'authorization',
    title: 'Run authorization needed',
    decide: 'Should I authorize one run for this work now?',
    whyNow: 'The work is ready, but no run authorization covers it, so I cannot start yet.',
    recommendation: 'My recommendation: authorize one run so the ready work can start.',
    howToReply: 'Tap "Act on the suggestion" to agree; "I have another idea" to change the scope; '
      + '"Leave it for now" to hold.',
    ...overrides,
  }
}

test('an unauthorized feature that needs a run produces one human-decision event', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'pending' })],
    humanDecisions: [authorizationDecision()],
    authorization: { needed: true },
  }))
  assert.equal(events.length, 1)
  const [event] = events
  assert.equal(event.kind, 'run.needs-human')
  assert.equal(event.itemKey, 'decision:hd-auth', 'the authorization request owns its own dedupe slot')
  assert.equal(event.stateVersion, 'needs-human:hd-auth@v1')
  assert.deepEqual(event.tickets, [], 'no ticket fact travels with the message')
  assert.equal(event.deferred, undefined, 'it takes the immediate needs-human path unless quiet hours hold it')
  assert.equal(event.humanDecision?.source, 'authorization')
  assert.equal(event.humanDecision?.task, 'authorization')
  assert.equal(event.humanDecision?.title, 'Run authorization needed')
  assert.equal(event.humanDecision?.decide, 'Should I authorize one run for this work now?')
})

test('the authorization event is suppressed once the feature is authorized, revoked or needs no run', () => {
  const base = {
    tickets: [ticket({ id: '01-first', execution: 'pending' })],
    humanDecisions: [authorizationDecision()],
  }
  assert.deepEqual(
    detectNotificationEvents(observation({ ...base, authorization: { needed: false } })),
    [],
    'an effective authorization (or a revoked / no-run observation) produces no new event',
  )
  assert.deepEqual(
    detectNotificationEvents(observation(base)),
    [],
    'without the observed authorization fact detection fails closed: the record alone never notifies',
  )
})

test('the authorization event stays silent when the observation needs no ticket and dedupes by id and version', () => {
  // The synthetic request names no ticket: it is the ready Task set that makes
  // the feature need a run, and the observer already resolved that. No
  // needs-decision ticket has to exist.
  const base = {
    tickets: [] as NotificationTicketState[],
    humanDecisions: [authorizationDecision()],
    authorization: { needed: true },
  }
  const first = detectNotificationEvents(observation(base))
  assert.equal(first.length, 1, 'the request does not need a needs-decision ticket')
  const replay = detectNotificationEvents(observation(base))
  assert.equal(replay[0].stateVersion, first[0].stateVersion,
    're-observing the same request and version replays the same state version (no nagging)')

  const nextVersion = detectNotificationEvents(observation({
    ...base,
    humanDecisions: [authorizationDecision({ version: 2 })],
  }))
  assert.equal(nextVersion.length, 1, 'a rewritten request is one new message')
  assert.equal(nextVersion[0].stateVersion, 'needs-human:hd-auth@v2')

  const two = detectNotificationEvents(observation({
    ...base,
    humanDecisions: [
      authorizationDecision(),
      decision({ id: 'hd-bbb', task: '03-decide' }),
    ],
    tickets: [ticket({ id: '03-decide', execution: 'needs-decision' })],
  }))
  assert.deepEqual(two.map(event => event.itemKey), ['decision:hd-auth', 'decision:hd-bbb'],
    'the two sources keep separate dedupe slots and are never merged')
})

test('an authorization request whose needed flag flips back on is the same request, not a new nag', () => {
  const base = {
    tickets: [ticket({ id: '01-first', execution: 'pending' })],
    humanDecisions: [authorizationDecision()],
  }
  const sent = detectNotificationEvents(observation({ ...base, authorization: { needed: true } }))
  const authorized = detectNotificationEvents(observation({ ...base, authorization: { needed: false } }))
  const again = detectNotificationEvents(observation({ ...base, authorization: { needed: true } }))
  assert.equal(sent[0].stateVersion, again[0].stateVersion,
    'the same request id and version recur, so the existing dedupe suppresses the second message')
  assert.deepEqual(authorized, [])
})


// --- run.lifecycle notices were retired by notification-experience/01 ---

test('every retired run milestone (start, end, stop, needs-decision) stays silent', () => {
  for (const run of [
    { status: 'running', grantId: 'grant-run-1', startedAt: '2026-12-21T11:00:00.000Z' },
    { status: 'running', startedAt: '2026-12-21T11:00:00.000Z' },
    { status: 'completed', grantId: 'grant-run-1' },
    { status: 'stopped', grantId: 'grant-run-1' },
    { status: 'stopped', grantId: 'grant-run-1', stopReason: 'review-findings', stopMessage: 'the overall review recorded findings' },
    { status: 'needs-decision', grantId: 'grant-run-1', stopReason: 'no-progressable-work' },
    { status: 'stopped', grantId: 'grant-run-1', stopReason: 'dispatch-failed' },
    { status: 'stopped', grantId: 'grant-run-1', stopReason: 'verification-failed' },
  ]) {
    assert.deepEqual(detectNotificationEvents(observation({ run })), [],
      `run status ${run.status} never becomes a run.lifecycle notice`)
  }
})

test('waiting states, unknown statuses and legacy run records fail closed and never notify', () => {
  for (const status of ['waiting-integration', 'waiting-review', '', 'unknown-status']) {
    assert.deepEqual(detectNotificationEvents(observation({
      run: { status, grantId: 'grant-run-1', startedAt: '2026-12-21T11:00:00.000Z' },
    })), [], `status ${JSON.stringify(status)} is silent`)
  }
  for (const run of [
    { status: 'running' },
    { status: 'stopped', stopReason: 'soft-stop' },
    { status: 'completed' },
    { status: 'needs-decision' },
    { status: 'stopped', grantId: '   ', startedAt: '  ' },
    { status: 'stopped', grantId: undefined, startedAt: undefined },
  ]) {
    assert.deepEqual(detectNotificationEvents(observation({ run })), [],
      'no run record, old or new, produces a notification')
  }
})

test('a stopped run that did not deliver still produces nothing even beside a pass review record', () => {
  const events = detectNotificationEvents(observation({
    tickets: [
      ticket({ id: '01-first', execution: 'done' }),
      ticket({ id: '02-second', execution: 'pending' }),
    ],
    review: { verdict: 'pass', cycle: 1, reviewedTaskIds: ['01-first', '02-second'] },
    deliverySummary: { title: 'not delivered yet', summary: 'this run stopped before delivery.' },
    run: {
      status: 'stopped',
      grantId: 'grant-run-1',
      startedAt: '2026-12-21T11:00:00.000Z',
      stopReason: 'no-progressable-work',
    },
  }))
  assert.deepEqual(events, [], 'an unfinished ticket is not a delivery and the generic stop milestone is retired')
})


/* ------------------------------------------------------------------------- *
 * Optional spec display title (notification-readability/01)
 * ------------------------------------------------------------------------- */

test('parseDisplayTitle reads only the trimmed single-line field from the spec header', () => {
  const spec = [
    '# notification-readability',
    '',
    '**Display title:**   飞书通知更清楚，更像给人看的消息   ',
    '',
    'Status: draft',
    '',
    '**Depends on:** 无',
    '',
    '## Problem Statement',
    '',
    '**Display title:** 正文里的这一行不是标题',
    '',
  ].join('\n')
  assert.equal(parseDisplayTitle(spec), '飞书通知更清楚，更像给人看的消息',
    'the header value is trimmed and a field inside the body is never read')

  assert.equal(parseDisplayTitle('\uFEFF# demo\r\n\r\n**Display title:**\t  A readable title \r\n\r\nStatus: draft\r\n'),
    'A readable title', 'a BOM, CRLF line endings and leading/trailing tabs do not hide the value')
  assert.equal(parseDisplayTitle('  **Display title:**  Indented label  \n'),
    'Indented label', 'an indented header line is still the same single-line field')

  assert.equal(parseDisplayTitle('# demo\n\nStatus: draft\n\n## Solution\n'),
    undefined, 'a spec without the field has no display title')
  assert.equal(parseDisplayTitle(''),
    undefined, 'an empty spec has no display title')
  for (const blank of [
    '**Display title:**',
    '**Display title:**    ',
    '**Display title:**\t',
    '**Display title:**\r',
  ]) {
    assert.equal(parseDisplayTitle(`# demo\n\n${blank}\n\nStatus: draft\n`), undefined,
      `a blank value has no display title: ${JSON.stringify(blank)}`)
  }
})

test('parseDisplayTitle never injects multi-line content and only recognizes the first matching header line', () => {
  assert.equal(parseDisplayTitle('# demo\n\n**Display title:**\n飞书通知更清楚\n\nStatus: draft\n'), undefined,
    'a label with no value on its own line does not take the next line as its title')
  assert.equal(parseDisplayTitle('# demo\n\n**Display title:** 飞书通知\n更清楚，更像给人看的消息\n\nStatus: draft\n'),
    '飞书通知', 'only the rest of the same line is the title; continuation lines are never joined')
  assert.equal(parseDisplayTitle('# demo\n\n**Display title:** 第一行标题\n**Display title:** 第二行标题\n'),
    '第一行标题', 'only the first matching line is recognized')
  assert.equal(parseDisplayTitle('# demo\n\n**Display title:** 第一行标题\n\n## Details\n\n**Display title:** 第二行标题\n'),
    '第一行标题')
  assert.equal(parseDisplayTitle('# demo\n\n## Problem Statement\n\n**Display title:** 只在正文出现\n'), undefined,
    'the field is read from the header before the first level-2 heading only')
  const preamble = ['# demo', '', ...Array.from({ length: DISPLAY_TITLE_HEADER_LINES - 1 }, (_, index) => `line ${index}`), '']
  assert.equal(parseDisplayTitle([...preamble.slice(0, DISPLAY_TITLE_HEADER_LINES), '**Display title:** 超出文首区域', ''].join('\n')),
    undefined, 'a field past the header line window is body text, not a display title')
})

test('every active event construction path carries displayTitle without changing kind, state version or dedupe key', () => {
  const title = '飞书通知更清楚，更像给人看的消息'
  const cases: Array<[string, Partial<NotificationObservation>]> = [
    ['run.needs-human decision', {
      tickets: [ticket({ id: '03-decide', execution: 'needs-decision', lastExecution: 2 })],
      humanDecisions: [decision({ task: '03-decide' })],
    }],
    ['run.needs-human major repair', {
      majorRepairRequests: [notificationRepairRequestState(majorRepair())!],
    }],
    ['run.completed delivery', {
      tickets: [ticket({ id: '01-first', execution: 'done', lastExecution: 9 })],
      review: { verdict: 'pass', cycle: 3, reviewedTaskIds: ['01-first'] },
      deliverySummary: { title: 'Delivery title', summary: 'What was delivered.' },
    }],
  ]
  for (const [label, extra] of cases) {
    const without = detectNotificationEvents(observation(extra))
    assert.equal(without.length, 1, `${label}: one event without a display title`)
    assert.equal(Object.hasOwn(without[0]!, 'displayTitle'), false,
      `${label}: no displayTitle property when the observation has none`)

    const withTitle = detectNotificationEvents(observation({ ...extra, displayTitle: `  ${title}  ` }))
    assert.equal(withTitle.length, 1, `${label}: the title never adds or removes an event`)
    const [base] = without
    const [titled] = withTitle
    assert.equal(titled!.kind, base!.kind, `${label}: event kind is unchanged`)
    assert.equal(titled!.stateVersion, base!.stateVersion,
      `${label}: the display title is not part of the state version`)
    assert.equal(titled!.itemKey, base!.itemKey, `${label}: the dedupe item key is unchanged`)
    assert.deepEqual(titled!.tickets, base!.tickets, `${label}: ticket facts are unchanged`)
    assert.equal(titled!.deferred, base!.deferred, `${label}: the immediate/pending classification is unchanged`)
    assert.equal(titled!.displayTitle, title, `${label}: the trimmed title travels on the event`)

    // A blank title is the same as no title at all.
    const blank = detectNotificationEvents(observation({ ...extra, displayTitle: '   \t  ' }))
    assert.deepEqual(blank, without, `${label}: a blank display title produces the exact title-less event`)
  }
})

test('a display title never overwrites delivery, human decision or major repair written titles', () => {
  const title = '这是需求的可读标题'

  const decisionEvents = detectNotificationEvents(observation({
    displayTitle: title,
    tickets: [ticket({ id: '03-decide', execution: 'needs-decision', lastExecution: 2 })],
    humanDecisions: [decision({ task: '03-decide', title: '书面决策标题' })],
  }))
  assert.equal(decisionEvents.length, 1)
  assert.equal(decisionEvents[0]!.displayTitle, title)
  assert.equal(decisionEvents[0]!.humanDecision?.title, '书面决策标题')
  assert.equal(decisionEvents[0]!.stateVersion, 'needs-human:hd-aaa@v1')

  const repairState = notificationRepairRequestState(majorRepair({
    human: { ...majorRepair().human!, title: '书面修复标题', version: 2 },
  }))
  const repairEvents = detectNotificationEvents(observation({
    displayTitle: title,
    majorRepairRequests: [repairState!],
  }))
  assert.equal(repairEvents.length, 1)
  assert.equal(repairEvents[0]!.displayTitle, title)
  assert.equal(repairEvents[0]!.majorRepair?.title, '书面修复标题')
  assert.equal(repairEvents[0]!.stateVersion, 'needs-human:repair:rr-aaa@v2')

  const deliveryEvents = detectNotificationEvents(observation({
    displayTitle: title,
    tickets: [ticket({ id: '01-first', execution: 'done', lastExecution: 9 })],
    review: { verdict: 'pass', cycle: 3, reviewedTaskIds: ['01-first'] },
    deliverySummary: { title: '交付完成', summary: '把改动交付并验证通过。' },
  }))
  assert.equal(deliveryEvents.length, 1)
  assert.equal(deliveryEvents[0]!.displayTitle, title)
  assert.equal(deliveryEvents[0]!.delivery?.title, '交付完成')
  assert.equal(deliveryEvents[0]!.delivery?.summary, '把改动交付并验证通过。')
  assert.equal(deliveryEvents[0]!.stateVersion, 'completed:review-3')
  // The renderer keeps rendering the written title; the display hint is additive only.
  assert.match(renderNotification(deliveryEvents[0]!, 'zh'), /交付完成/u)
})

/* ------------------------------------------------------------------------- *
 * Structured options and recommendation pass-through (notification-experience/07)
 * ------------------------------------------------------------------------- */

/** Two concrete decision choices in the shared shape. */
const DECISION_OPTIONS: HumanDecisionOption[] = [
  { id: 'widen-scope', label: '扩大写范围', role: 'act', consequence: '允许改动 src/outside-scope.ts 后重跑。' },
  { id: 'keep-scope', label: '保持原范围', role: 'hold' },
]

test('a decision event keeps the structured options and recommendation, and its state version follows the record version', () => {
  const tickets = [ticket({ id: '03-decide', execution: 'needs-decision', lastExecution: 2 })]
  const events = detectNotificationEvents(observation({
    tickets,
    humanDecisions: [decision({ options: DECISION_OPTIONS, recommendedOptionId: 'widen-scope' })],
  }))
  assert.equal(events.length, 1)
  assert.deepEqual(events[0]!.humanDecision?.options, DECISION_OPTIONS,
    'options travel on the humanDecision event unchanged')
  assert.equal(events[0]!.humanDecision?.recommendedOptionId, 'widen-scope')
  assert.equal(events[0]!.stateVersion, 'needs-human:hd-aaa@v1')

  // The model bumps the record version when an option changes; the event state
  // version is derived from it, so the changed choice is one new notification.
  const relabeled: HumanDecisionOption[] = [
    { ...DECISION_OPTIONS[0]!, label: '扩大这张票的写范围' },
    DECISION_OPTIONS[1]!,
  ]
  const bumped = detectNotificationEvents(observation({
    tickets,
    humanDecisions: [decision({ version: 2, options: relabeled, recommendedOptionId: 'widen-scope' })],
  }))
  assert.equal(bumped[0]!.stateVersion, 'needs-human:hd-aaa@v2')
  assert.deepEqual(bumped[0]!.humanDecision?.options, relabeled)
  assert.equal(bumped[0]!.itemKey, events[0]!.itemKey, 'the request keeps its dedupe slot across the bump')

  // A legacy record without options keeps the exact old event shape: nothing is invented.
  const legacy = detectNotificationEvents(observation({ tickets, humanDecisions: [decision()] }))
  assert.equal(legacy.length, 1)
  assert.equal(Object.hasOwn(legacy[0]!.humanDecision!, 'options'), false)
  assert.equal(Object.hasOwn(legacy[0]!.humanDecision!, 'recommendedOptionId'), false)
})

test('an authorization decision event keeps its generated concrete options and recommended option', () => {
  const options: HumanDecisionOption[] = [
    { id: 'authorize', label: 'Authorize this run', role: 'act', consequence: 'Start the listed ready work.' },
    { id: 'decline', label: "Don't authorize", role: 'decline', consequence: 'Nothing is authorized yet.' },
    { id: 'hold', label: 'Leave it for now', role: 'hold', consequence: 'Nothing runs yet; keep the current state.' },
  ]
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'pending' })],
    humanDecisions: [authorizationDecision({ options, recommendedOptionId: 'authorize' })],
    authorization: { needed: true },
  }))
  assert.equal(events.length, 1)
  assert.deepEqual(events[0]!.humanDecision?.options, options)
  assert.equal(events[0]!.humanDecision?.recommendedOptionId, 'authorize')
  assert.equal(events[0]!.stateVersion, 'needs-human:hd-auth@v1')

  // Legacy authorization events without options keep their old shape.
  const legacy = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'pending' })],
    humanDecisions: [authorizationDecision()],
    authorization: { needed: true },
  }))
  assert.equal(Object.hasOwn(legacy[0]!.humanDecision!, 'options'), false)
  assert.equal(Object.hasOwn(legacy[0]!.humanDecision!, 'recommendedOptionId'), false)
})

test('structured options written through requestRepair reach the repair event unchanged without entering the human text', () => {
  const options: HumanDecisionOption[] = [
    { id: 'widen', label: '扩大授权范围', role: 'act', consequence: '允许这次修复改到原边界之外的代码。' },
    { id: 'keep', label: '保持原边界', role: 'decline' },
    { id: 'hold', label: '先放着', role: 'hold', consequence: '这次修复暂不继续。' },
  ]
  const state: RepairRequestState = { version: 1, requests: {} }
  const written = requestRepair(state, {
    workspace: WORKSPACE,
    feature: FEATURE,
    task: 'demo/06',
    kind: 'authorization',
    risk: 'major',
    phenomenon: 'The requested change moves an authorization boundary (src/private/scope.ts).',
    evidence: '.scratch/demo/issues/06.md line 42: TypeError: cannot read properties of undefined',
    suggestion: 'Ask the human before changing the boundary; see superagent_task.',
    human: {
      ...majorRepair().human!,
      options,
      recommendedOptionId: 'widen',
    },
    actor: { role: 'portfolio-controller', sessionId: 'controller-session' },
    now: Date.parse('2026-12-21T11:00:00.000Z'),
  })
  // Simulate the ledger round trip through JSON: the stored fields are plain
  // data and come back exactly as written.
  const persisted = JSON.parse(JSON.stringify(state)) as RepairRequestState
  const stored = persisted.requests[written.request.id]!
  assert.deepEqual(stored.human?.options, options)
  assert.equal(stored.human?.recommendedOptionId, 'widen')

  const repairState = notificationRepairRequestState(stored)
  assert.ok(repairState)
  assert.deepEqual(repairState.options, options, 'the adapter passes the stored choices through unchanged')
  assert.equal(repairState.recommendedOptionId, 'widen')
  const events = detectNotificationEvents(observation({ majorRepairRequests: [repairState] }))
  assert.equal(events.length, 1)
  const [event] = events
  assert.equal(event.stateVersion, `needs-human:repair:${written.request.id}@v1`)
  assert.deepEqual(event.majorRepair?.options, options, 'the event keeps the structured choices verbatim')
  assert.equal(event.majorRepair?.recommendedOptionId, 'widen')
  assert.deepEqual(writtenHumanRequest(event)?.options, options)
  assert.equal(writtenHumanRequest(event)?.recommendedOptionId, 'widen')
  // No technical field is promoted into the message body, and no option is
  // invented or dropped: the rendered body is still the written title + lines.
  const rendered = renderNotification(event, 'zh')
  for (const technical of [
    'widen',
    'keep',
    'hold',
    'act',
    'decline',
    'options',
    FEATURE,
    'demo/06',
    'controller-session',
    'src/private/scope.ts',
    'TypeError',
    'authorization',
  ]) {
    assert.equal(rendered.includes(technical), false, `${technical} stays out of the written message`)
  }
  assert.equal(rendered.includes(majorRepair().human!.title), true)
  assert.equal(rendered.includes(majorRepair().human!.decide), true)
})

test('a repair request human block keeps the structured options and recommendedOptionId written by ticket 08', () => {
  const options: HumanDecisionOption[] = [
    { id: 'widen', label: '扩大授权范围', role: 'act', consequence: '允许这次修复改到原边界之外的代码。' },
    { id: 'keep', label: '保持原边界', role: 'decline' },
    { id: 'hold', label: '先放着', role: 'hold', consequence: '这次修复暂不继续。' },
  ]
  const human = {
    ...majorRepair().human!,
    options,
    recommendedOptionId: 'widen',
  }
  const state = notificationRepairRequestState(majorRepair({ human }))
  assert.ok(state)
  assert.deepEqual(state.options, options)
  assert.equal(state.recommendedOptionId, 'widen')
  const events = detectNotificationEvents(observation({ majorRepairRequests: [state] }))
  assert.equal(events.length, 1)
  assert.deepEqual(events[0]!.majorRepair?.options, options)
  assert.equal(events[0]!.majorRepair?.recommendedOptionId, 'widen')
  assert.deepEqual(writtenHumanRequest(events[0]!)?.options, options)
  assert.equal(writtenHumanRequest(events[0]!)?.recommendedOptionId, 'widen')
  assert.equal(events[0]!.stateVersion, 'needs-human:repair:rr-aaa@v1')

  // A repair human block without the future fields keeps the exact legacy shape.
  const legacyState = notificationRepairRequestState(majorRepair())
  assert.ok(legacyState)
  assert.equal(Object.hasOwn(legacyState, 'options'), false)
  assert.equal(Object.hasOwn(legacyState, 'recommendedOptionId'), false)
  const legacyEvent = detectNotificationEvents(observation({ majorRepairRequests: [legacyState] }))
  assert.equal(Object.hasOwn(legacyEvent[0]!.majorRepair!, 'options'), false)
  assert.equal(Object.hasOwn(legacyEvent[0]!.majorRepair!, 'recommendedOptionId'), false)
})

test('a ticket-less conversation question carrying options and a recommendation keeps them on its event and state version', () => {
  const options: HumanDecisionOption[] = [
    { id: 'open-repair', label: '另开修复票', role: 'act', consequence: '把集成脚本的修复放进单独的修复票。' },
    { id: 'skip-repair', label: '关闭本需求', role: 'decline' },
    { id: 'hold', label: '先放着', role: 'hold' },
  ]
  const conversation = {
    id: 'hd-conv',
    version: 1,
    source: 'conversation' as const,
    sourceKind: 'conversation' as const,
    topic: 'open-repair-ticket',
    title: 'Open a separate repair ticket?',
    decide: 'Should this acceptance fix become its own repair ticket?',
    whyNow: 'The repair would touch the integration script, outside this feature.',
    recommendation: 'Open one repair ticket and keep this feature closed.',
    howToReply: 'Reply 1 to open it / 2 to close / 3 to hold.',
    options,
    recommendedOptionId: 'open-repair',
  }
  const events = detectNotificationEvents(observation({ humanDecisions: [conversation] }))
  assert.equal(events.length, 1)
  assert.equal(events[0]!.kind, 'run.needs-human')
  assert.equal(events[0]!.itemKey, 'decision:hd-conv')
  assert.equal(events[0]!.humanDecision?.topic, 'open-repair-ticket')
  assert.deepEqual(events[0]!.humanDecision?.options, options)
  assert.equal(events[0]!.humanDecision?.recommendedOptionId, 'open-repair')
  assert.equal(events[0]!.stateVersion, 'needs-human:hd-conv@v1')

  // The record writer (request_human_decision) bumps the stored version when
  // only the recommendation moves; the event state version follows it.
  const moved = detectNotificationEvents(observation({
    humanDecisions: [{ ...conversation, version: 2, recommendedOptionId: 'hold' }],
  }))
  assert.equal(moved.length, 1)
  assert.equal(moved[0]!.itemKey, events[0]!.itemKey, 'the conversation keeps its dedupe slot across versions')
  assert.equal(moved[0]!.stateVersion, 'needs-human:hd-conv@v2')
  assert.deepEqual(moved[0]!.humanDecision?.options, options)
  assert.equal(moved[0]!.humanDecision?.recommendedOptionId, 'hold')
})
