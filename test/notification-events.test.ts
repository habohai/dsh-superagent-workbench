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
import type { RepairRequest } from '../src/repair-requests.js'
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

test('the sendable vocabulary is needs-human, completed, orchestrator-failed and run.lifecycle', () => {
  assert.deepEqual([...NOTIFY_EVENT_KINDS], [
    'run.needs-human',
    'run.completed',
    'run.orchestrator-failed',
    'run.lifecycle',
  ], 'batch.advanced and run.failed are retired, not switched off; run.lifecycle is the key run milestone kind')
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

test('a new overall-review findings conclusion is one immediate run.lifecycle interrupt keyed by cycle', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'done' })],
    review: { verdict: 'findings', cycle: 3, reviewedTaskIds: ['01-first'] },
    run: { status: 'needs-decision', grantId: 'grant-run-1', stopReason: 'review-findings' },
  }))
  assert.equal(events.length, 1, 'the findings notice and the generic run stop are one message, not two')
  const event = events[0]!
  assert.equal(event.kind, 'run.lifecycle')
  assert.equal(event.lifecycle?.phase, 'findings')
  assert.equal(event.lifecycle?.cycle, 3)
  assert.equal(event.stateVersion, 'run-lifecycle:review:findings:cycle-3')
  assert.equal(event.itemKey, 'run-lifecycle:review:findings:cycle-3')
  assert.deepEqual(event.tickets, [], 'a findings interrupt never carries ticket rows')
  assert.equal(event.deferred, undefined, 'it is an interrupt on the immediate path, not deferred work')
  assert.equal(event.lifecycle?.stopReason, undefined, 'the same-fact stop is not repeated on the findings notice')
  assert.equal(event.lifecycle?.detail, undefined)

  const text = renderNotification(event, 'en')
  assert.match(text, /^## The overall review still has issues to address$/mu,
    'the findings notice leads with its event-first human title')
  assert.match(text, /^\*\*What happened:\*\* The overall review \(cycle 3\) found issues that still need to be addressed, so this work cannot be delivered yet\.$/mu)
  assert.match(text, /^\*\*Next:\*\* The Domain Lead is looking into these review issues first/mu)
  assert.match(text, /^\*\*Do you need to do anything:\*\* Nothing is needed from you right now; if your decision is needed, a separate decision card with the context will follow\.$/mu)
  assert.doesNotMatch(text, /overall review findings|recorded findings|Domain Lead is handling it|`review-findings`|`findings`/u,
    'the old findings wording and raw phase tokens never reach the human message')
  assert.equal(text.includes('"tag"'), false)
})

test('findings notify without any run record, and the same cycle always derives the same version', () => {
  const base = {
    tickets: [ticket({ id: '01-first', execution: 'done' })],
    review: { verdict: 'findings' as const, cycle: 4, reviewedTaskIds: ['01-first'] },
  }
  const first = detectNotificationEvents(observation(base))
  assert.equal(first.length, 1)
  assert.equal(first[0]!.lifecycle?.phase, 'findings')
  assert.equal(first[0]!.stateVersion, 'run-lifecycle:review:findings:cycle-4')
  const repeated = detectNotificationEvents(observation(base))
  assert.equal(repeated[0]!.stateVersion, first[0]!.stateVersion,
    'repeat observations, recovery and restarts re-derive one stable version')

  const next = detectNotificationEvents(observation({
    ...base,
    review: { verdict: 'findings', cycle: 5, reviewedTaskIds: ['01-first'] },
  }))
  assert.equal(next.length, 1)
  assert.equal(next[0]!.stateVersion, 'run-lifecycle:review:findings:cycle-5')
  assert.notEqual(next[0]!.itemKey, first[0]!.itemKey, 'a new findings cycle gets its own dedupe slot')

  const missingCycle = detectNotificationEvents(observation({
    ...base,
    review: { verdict: 'findings', reviewedTaskIds: ['01-first'] },
  }))
  assert.equal(missingCycle.length, 1)
  assert.equal(missingCycle[0]!.stateVersion, 'run-lifecycle:review:findings')
})

test('pass, old findings superseded by a pass, and a delivery never produce a findings interrupt', () => {
  const findingsReview = { verdict: 'findings' as const, cycle: 3, reviewedTaskIds: ['01-first'] }
  const passReview = { verdict: 'pass' as const, cycle: 4, reviewedTaskIds: ['01-first'] }
  // A stale findings record is not the latest review any more: the pass is.
  const passOnly = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'done' })],
    review: passReview,
  }))
  assert.deepEqual(passOnly, [], 'a pass without delivery text emits no findings event')

  // Even when the old findings stop fields linger on the run record, a pass
  // record is not a findings conclusion and no findings event is synthesized.
  const staleRun = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'done' })],
    review: passReview,
    run: { status: 'needs-decision', grantId: 'grant-run-1', stopReason: 'review-findings' },
  }))
  assert.equal(staleRun.length, 1)
  assert.equal(staleRun[0]!.lifecycle?.phase, 'needs-decision', 'only the generic run stop remains for an uncovered pass')
  assert.notEqual(staleRun[0]!.lifecycle?.phase, 'findings')

  const delivered = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'done' })],
    review: passReview,
    run: { status: 'completed', grantId: 'grant-run-1' },
    deliverySummary: { title: 'Delivery title', summary: 'What was delivered.' },
  }))
  assert.deepEqual(delivered.map(event => event.kind), ['run.completed'],
    'the delivered pass is only the three-line delivery message')
  assert.equal(delivered[0]!.stateVersion, 'completed:review-4')

  const findingsEvents = detectNotificationEvents(observation({ review: findingsReview }))
  assert.equal(findingsEvents.every(event => event.lifecycle?.phase === 'findings'), true)
})

test('an existing run.orchestrator-failed alert stays the only interrupt even when findings are recorded', () => {
  const events = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'done' })],
    review: { verdict: 'findings', cycle: 3, reviewedTaskIds: ['01-first'] },
    run: { status: 'stopped', grantId: 'grant-run-1', stopReason: 'orchestrator-failed' },
    orchestratorFailure: {
      kind: 'model-error',
      message: 'the orchestrator crashed',
      at: '2026-12-21T11:40:00.000Z',
      grantId: 'grant-run-1',
    },
  }))
  assert.deepEqual(events.map(event => event.kind), ['run.orchestrator-failed'],
    'one observation produces one interrupt; the short failure alert already expresses it')
})

test('findings and another run stop in one observation are one interrupt that names both facts', () => {
  for (const status of ['stopped', 'needs-decision'] as const) {
    const events = detectNotificationEvents(observation({
      tickets: [ticket({ id: '01-first', execution: 'done' })],
      review: { verdict: 'findings', cycle: 3, reviewedTaskIds: ['01-first'] },
      run: {
        status,
        grantId: 'grant-run-1',
        stopReason: 'no-progressable-work',
        stopMessage: 'the last ticket needs the Domain Lead',
      },
    }))
    assert.equal(events.length, 1, `${status}: never two interrupt messages for one observation`)
    const event = events[0]!
    assert.equal(event.kind, 'run.lifecycle')
    assert.equal(event.lifecycle?.phase, 'findings')
    assert.equal(event.lifecycle?.cycle, 3)
    assert.equal(event.lifecycle?.stopReason, 'no-progressable-work')
    assert.equal(event.lifecycle?.detail, 'the last ticket needs the Domain Lead')
    assert.equal(event.stateVersion,
      `run-lifecycle:review:findings:cycle-3:stop:grant:grant-run-1:${status}`,
      'the version also anchors the run stop so another stop is never deduped away by the findings cycle')
    const text = renderNotification(event, 'en')
    assert.match(text, /^## The overall review still has issues to address$/mu,
      `${status}: one human findings title for the merged interrupt`)
    assert.match(text, /^\*\*What happened:\*\* The overall review \(cycle 3\) found issues that still need to be addressed, so this work cannot be delivered yet\. There is no work that can move forward right now; it is waiting for other work to finish or for a free slot\.$/mu,
      `${status}: the same notice names both the findings and the run stop in plain sentences`)
    assert.match(text, /^\*\*Next:\*\* The Domain Lead is looking into these review issues first/mu)
    assert.match(text, /^\*\*Do you need to do anything:\*\* Nothing is needed from you right now;/mu)
    assert.doesNotMatch(text, /overall review findings|recorded findings|run also stopped for another reason|`no-progressable-work`/u,
      `${status}: no old wording or raw stop reason leaks into the human message`)
    const zh = renderNotification(event, 'zh')
    assert.match(zh, /^## 整体评审还有问题待处理$/mu)
    assert.match(zh, /^\*\*发生了什么：\*\* 整体评审（第 3 轮）发现还有一些问题需要处理，所以这次工作还不能交付。另外，目前没有可以继续推进的工作，正在等待其他工作完成或资源空出来。$/mu)
    assert.match(zh, /^\*\*接下来：\*\* 领域主责会先处理这些发现的问题/mu)
    assert.match(zh, /^\*\*需要你操作吗：\*\* 暂时不需要你操作；/mu)
    assert.doesNotMatch(zh, /结论为 findings|run 也已经停住|`no-progressable-work`/u)
  }
})

test('other run stops keep their 01 coverage: a generic stop without findings still notifies, and a later stop is a new event', () => {
  const generic = detectNotificationEvents(observation({
    tickets: [ticket({ id: '01-first', execution: 'failed' })],
    run: {
      status: 'stopped',
      grantId: 'grant-run-9',
      stopReason: 'no-progressable-work',
      stopMessage: 'ticket 01 failed',
    },
  }))
  assert.equal(generic.length, 1)
  assert.equal(generic[0]!.lifecycle?.phase, 'stopped')
  assert.equal(generic[0]!.stateVersion, 'run-lifecycle:grant:grant-run-9:stopped')
  assert.equal(generic[0]!.lifecycle?.stopReason, 'no-progressable-work')

  // Same findings cycle, but the run went on and later stopped for a new
  // reason: the new interrupt version differs from both the earlier findings
  // notice and the earlier stop, so 01's coverage of the other stop stays open.
  const earlier = detectNotificationEvents(observation({
    review: { verdict: 'findings', cycle: 3 },
    run: { status: 'needs-decision', grantId: 'grant-run-1', stopReason: 'review-findings' },
  }))
  const later = detectNotificationEvents(observation({
    review: { verdict: 'findings', cycle: 3 },
    run: { status: 'stopped', grantId: 'grant-run-2', stopReason: 'soft-stop' },
  }))
  assert.equal(earlier[0]!.stateVersion, earlier[0]!.itemKey)
  assert.equal(later[0]!.stateVersion, later[0]!.itemKey)
  assert.notEqual(later[0]!.itemKey, earlier[0]!.itemKey)
  assert.equal(later[0]!.lifecycle?.stopReason, 'soft-stop')

  // A recovered run still announces its own start while the already-sent
  // findings cycle keeps its stable version (and is deduped by the sender).
  const recovered = detectNotificationEvents(observation({
    review: { verdict: 'findings', cycle: 3 },
    run: { status: 'running', grantId: 'grant-run-2', startedAt: '2026-12-21T12:00:00.000Z' },
  }))
  assert.deepEqual(recovered.map(event => event.lifecycle?.phase), ['findings', 'started'])
  assert.equal(recovered[0]!.stateVersion, earlier[0]!.stateVersion)
  assert.equal(recovered[1]!.stateVersion, 'run-lifecycle:grant:grant-run-2:started')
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


// --- feishu-human-loop/01: run start / end / stop key milestones ---

test('a running run produces one start milestone anchored to grantId, preferring it over startedAt', () => {
  const events = detectNotificationEvents(observation({
    run: {
      status: 'running',
      grantId: 'grant-run-1',
      startedAt: '2026-12-21T11:00:00.000Z',
    },
  }))
  assert.equal(events.length, 1)
  const event = events[0]!
  assert.equal(event.kind, 'run.lifecycle')
  assert.equal(event.stateVersion, 'run-lifecycle:grant:grant-run-1:started')
  assert.equal(event.itemKey, 'run-lifecycle:grant:grant-run-1:started')
  assert.deepEqual(event.tickets, [])
  assert.deepEqual(event.lifecycle, { phase: 'started' })
  assert.equal(event.deferred, undefined, 'pure progress is windowed by the policy, not an interrupt')

  const legacy = detectNotificationEvents(observation({
    run: { status: 'running', startedAt: '2026-12-21T11:00:00.000Z' },
  }))
  assert.equal(legacy.length, 1)
  assert.equal(legacy[0]!.stateVersion, 'run-lifecycle:started:2026-12-21T11:00:00.000Z:started')
  assert.equal(legacy[0]!.lifecycle?.phase, 'started')
})

test('each terminal status is a distinct milestone of the same run identity and carries its stop facts', () => {
  for (const [status, phase] of [
    ['completed', 'completed'],
    ['stopped', 'stopped'],
    ['needs-decision', 'needs-decision'],
  ] as const) {
    const events = detectNotificationEvents(observation({
      run: {
        status,
        grantId: 'grant-run-1',
        startedAt: '2026-12-21T11:00:00.000Z',
        stopReason: 'review-findings',
        stopMessage: 'the overall review recorded findings',
      },
    }))
    assert.equal(events.length, 1, status)
    assert.equal(events[0]!.kind, 'run.lifecycle')
    assert.equal(events[0]!.stateVersion, `run-lifecycle:grant:grant-run-1:${phase}`)
    assert.equal(events[0]!.lifecycle?.phase, phase)
    assert.equal(events[0]!.lifecycle?.stopReason, 'review-findings')
    assert.equal(events[0]!.lifecycle?.detail, 'the overall review recorded findings')
    assert.deepEqual(events[0]!.tickets, [])
  }
})

test('waiting states and missing / unknown statuses produce no milestone', () => {
  for (const status of ['waiting-integration', 'waiting-review', '', 'unknown-status']) {
    const events = detectNotificationEvents(observation({
      run: { status, grantId: 'grant-run-1', startedAt: '2026-12-21T11:00:00.000Z' },
    }))
    assert.deepEqual(events, [], `status ${JSON.stringify(status)} is not a milestone`)
  }
})

test('legacy run records with neither grantId nor startedAt fail closed and never crash or alarm', () => {
  for (const run of [
    { status: 'running' },
    { status: 'stopped', stopReason: 'soft-stop' },
    { status: 'completed' },
    { status: 'needs-decision' },
    { status: 'stopped', grantId: '   ', startedAt: '  ' },
    { status: 'stopped', grantId: undefined, startedAt: undefined },
  ]) {
    assert.deepEqual(detectNotificationEvents(observation({ run })), [],
      'no stable identity means no milestone and no false alarm')
  }
})

test('a terminal milestone is suppressed when run.completed or run.orchestrator-failed already expresses the same terminal fact', () => {
  const completedBase = {
    tickets: [ticket({ id: '01-first', execution: 'done', title: 'First ticket' })],
    review: {
      verdict: 'pass' as const,
      cycle: 2,
      reviewedTaskIds: ['01-first'],
    },
    deliverySummary: {
      title: '交付完成',
      summary: '把改动交付并验证通过。',
    },
  }
  const run = { status: 'completed', grantId: 'grant-run-1', startedAt: '2026-12-21T11:00:00.000Z' }
  const completedEvents = detectNotificationEvents(observation({ ...completedBase, run }))
  assert.deepEqual(completedEvents.map(event => event.kind), ['run.completed'],
    'the delivery three-line message is the only terminal notice')

  const failure = {
    kind: 'model-error' as const,
    message: 'the orchestrator crashed',
    at: '2026-12-21T11:40:00.000Z',
    grantId: 'grant-run-1',
  }
  for (const status of ['completed', 'stopped', 'needs-decision']) {
    const events = detectNotificationEvents(observation({
      run: { ...run, status },
      orchestratorFailure: failure,
    }))
    assert.deepEqual(events.map(event => event.kind), ['run.orchestrator-failed'],
      'the short orchestrator failure alert already expresses the terminal fact')
  }
})

test('a terminal milestone stays available when the same observation does not qualify for run.completed', () => {
  // A stopped run with unfinished tickets is not a delivery; the generic stop
  // milestone must still fire even though a pass review record exists.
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
  assert.equal(events.length, 1)
  assert.equal(events[0]!.kind, 'run.lifecycle')
  assert.equal(events[0]!.lifecycle?.phase, 'stopped')
  assert.equal(events[0]!.lifecycle?.stopReason, 'no-progressable-work')
})

test('a terminal stop with neither stopReason nor stopMessage still yields a readable minimal milestone', () => {
  const events = detectNotificationEvents(observation({
    run: { status: 'stopped', grantId: 'grant-run-1' },
  }))
  assert.equal(events.length, 1)
  assert.deepEqual(events[0]!.lifecycle, { phase: 'stopped' })
  const text = renderNotification(events[0]!, 'en')
  assert.match(text, /^## This work has paused for now$/mu,
    'a generic human title, never the feature slug')
  assert.match(text, /^\*\*What happened:\*\* This work has paused for now; the exact cause is still being checked\.$/mu,
    'without a stop reason or message the notice uses the generic pause explanation')
  assert.match(text, /^\*\*Next:\*\* The Domain Lead is looking into this stop first/mu)
  assert.match(text, /^\*\*Do you need to do anything:\*\* Nothing is needed from you right now;/mu)
  assert.doesNotMatch(text, /the run for feature `demo` stopped|stopped for another reason/u,
    'the old raw stop description never appears in the human message')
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

test('every event construction path carries displayTitle without changing kind, state version or dedupe key', () => {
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
    ['run.orchestrator-failed', { orchestratorFailure: orchestratorFailure() }],
    ['run.lifecycle started', { run: { status: 'running', grantId: 'grant-run-1' } }],
    ['run.lifecycle completed', { run: { status: 'completed', grantId: 'grant-run-1' } }],
    ['run.lifecycle stopped', {
      run: { status: 'stopped', grantId: 'grant-run-2', stopReason: 'no-progressable-work' },
    }],
    ['run.lifecycle needs-decision', {
      run: { status: 'needs-decision', grantId: 'grant-run-3', stopReason: 'ticket-needs-decision' },
    }],
    ['run.lifecycle findings', {
      review: { verdict: 'findings', cycle: 3, reviewedTaskIds: ['01-first'] },
      run: { status: 'needs-decision', grantId: 'grant-run-4', stopReason: 'review-findings' },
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
