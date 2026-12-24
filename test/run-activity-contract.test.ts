import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  isHumanStopReason,
  isWorkspaceRunActivityRead,
  runActivityStatusOf,
  ticketActivityStatusOf,
} from '../src/run-activity-contract.js'

const running = { stage: 'running', flags: [], runStatus: 'running' }

test('maps the feature-state projection onto the DSH seven activity states', () => {
  assert.equal(runActivityStatusOf(running), 'running')
  assert.equal(runActivityStatusOf({ stage: 'waiting', flags: [], runStatus: 'waiting-integration' }), 'waiting')
  assert.equal(runActivityStatusOf({ stage: 'unreviewed', flags: [], runStatus: 'waiting-review' }), 'waiting')
  assert.equal(runActivityStatusOf({ stage: 'done', flags: [], runStatus: 'completed' }), 'done')
  assert.equal(runActivityStatusOf({ stage: 'stopped', flags: [], runStatus: 'stopped', stopReason: 'run-failed' }), 'failed')
  assert.equal(runActivityStatusOf({ stage: 'stopped', flags: [], runStatus: 'stopped', stopReason: 'soft-stop' }), 'canceled')
  assert.equal(runActivityStatusOf({ stage: 'stopped', flags: [], runStatus: 'stopped', stopReason: 'hard-stop' }), 'canceled')
  assert.equal(runActivityStatusOf({ stage: 'empty', flags: [], runStatus: 'completed' }), 'done')
  assert.equal(runActivityStatusOf({ stage: 'ready', flags: [], runStatus: undefined }), 'inactive')
  assert.equal(runActivityStatusOf({ stage: 'empty', flags: [], runStatus: undefined }), 'inactive')
})

test('need_you and blocked flags map to attention', () => {
  assert.equal(runActivityStatusOf({ stage: 'ready', flags: ['blocked'], runStatus: undefined }), 'attention')
  assert.equal(runActivityStatusOf({ stage: 'ready', flags: ['awaiting-human'], runStatus: undefined }), 'attention')
  assert.equal(runActivityStatusOf({ stage: 'running', flags: ['awaiting-human'], runStatus: 'running' }), 'attention')
  assert.equal(runActivityStatusOf({ stage: 'stalled', flags: [], runStatus: undefined }), 'attention')
  assert.equal(runActivityStatusOf({ stage: 'unreviewed', flags: [], runStatus: 'needs-decision' }), 'attention')
})

test('a terminal run owns its outcome over ticket flags', () => {
  // A failed run normally has a person-stage ticket, hence awaiting-human.
  assert.equal(runActivityStatusOf({
    stage: 'stopped', flags: ['blocked', 'awaiting-human'], runStatus: 'stopped', stopReason: 'run-failed',
  }), 'failed')
  assert.equal(runActivityStatusOf({
    stage: 'stopped', flags: ['awaiting-human'], runStatus: 'stopped', stopReason: 'soft-stop',
  }), 'canceled')
})

test('a waiting-integration run is waiting, not done, even when the projection already says done', () => {
  const status = runActivityStatusOf({
    stage: 'waiting',
    flags: [],
    runStatus: 'waiting-integration',
  })
  assert.equal(status, 'waiting')
  assert.notEqual(status, 'done')
  // The acceptance scenario: while the run record is still waiting for its
  // integration queue request, a momentary done-shaped projection never wins.
  assert.equal(runActivityStatusOf({
    stage: 'done',
    flags: ['blocked'],
    runStatus: 'waiting-integration',
  }), 'waiting')
  assert.equal(runActivityStatusOf({
    stage: 'unreviewed',
    flags: [],
    runStatus: 'waiting-review',
  }), 'waiting')
})

test('human stop reasons are only the two superagent_run stop semantics', () => {
  assert.equal(isHumanStopReason('soft-stop'), true)
  assert.equal(isHumanStopReason('hard-stop'), true)
  assert.equal(isHumanStopReason('run-failed'), false)
  assert.equal(isHumanStopReason('review-findings'), false)
  assert.equal(isHumanStopReason(undefined), false)
})

test('ticket states derive from the recorded execution state for the status icon', () => {
  assert.equal(ticketActivityStatusOf('running'), 'running')
  assert.equal(ticketActivityStatusOf('review'), 'waiting')
  assert.equal(ticketActivityStatusOf('done'), 'done')
  assert.equal(ticketActivityStatusOf('blocked'), 'attention')
  assert.equal(ticketActivityStatusOf('needs-decision'), 'attention')
  assert.equal(ticketActivityStatusOf('failed'), 'attention')
  assert.equal(ticketActivityStatusOf('pending'), 'inactive')
  assert.equal(ticketActivityStatusOf('unknown'), 'inactive')
})

const validRead = {
  workspace: '/workspace/demo',
  sessionId: 'session-1',
  runs: [{
    id: 'run:demo',
    feature: 'demo',
    orchestrator: 'orchestrator-1',
    state: {
      feature: 'demo',
      hasSpec: true,
      stage: 'waiting',
      flags: [],
      counts: { total: 2, done: 1, blocked: 0, ready: 0 },
    },
    status: 'waiting',
    runStatus: 'waiting-integration',
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:05.000Z',
    waiting: {
      reason: 'waiting-integration',
      requests: [{ requestId: 'queue-1', kind: 'integrate', task: '02', status: 'running', startedAt: '2026-01-01T00:00:01.000Z' }],
    },
    tickets: [{
      id: 'demo/02', number: '02', title: 'Waiting ticket', execution: 'review', stage: 'working', state: 'waiting',
    }],
  }],
}

test('the activity read carries bounded queue-progress fallback entries and rejects malformed ones', () => {
  const entry = {
    at: '2026-01-01T00:00:02.000Z',
    requestId: 'queue-1',
    phase: 'verifying',
    text: '[queue] integrate 02 → verifying (pnpm check) · 4s elapsed',
  }
  const withActivity = {
    ...validRead,
    runs: [{ ...validRead.runs[0], activity: [entry] }],
  }
  assert.equal(isWorkspaceRunActivityRead(withActivity), true)
  const structured = {
    ...entry,
    kind: 'integrate',
    task: '02',
    detail: 'pnpm check',
    output: '✓ 512 tests passed',
    position: 3,
    ahead: 2,
  }
  assert.equal(
    isWorkspaceRunActivityRead({
      ...validRead,
      runs: [{ ...validRead.runs[0], activity: [structured] }],
    }),
    true,
    'the structured display fields of one progress line are part of the contract',
  )
  for (const [key, value] of [
    ['kind', 3],
    ['task', 3],
    ['detail', 3],
    ['output', 3],
    ['position', '3'],
    ['ahead', Number.NaN],
  ] as const) {
    assert.equal(
      isWorkspaceRunActivityRead({
        ...validRead,
        runs: [{ ...validRead.runs[0], activity: [{ ...structured, [key]: value }] }],
      }),
      false,
      `a half-understood progress ${key} is rejected rather than rendered`,
    )
  }
  assert.equal(
    isWorkspaceRunActivityRead({
      ...validRead,
      runs: [{ ...validRead.runs[0], activity: [{ ...entry, text: 42 }] }],
    }),
    false,
    'an entry without the recorded text is not half-rendered',
  )
  assert.equal(
    isWorkspaceRunActivityRead({ ...validRead, runs: [{ ...validRead.runs[0], activity: 'nope' }] }),
    false,
  )
})

test('the activity read validator accepts the contract shape and rejects half-understood runs', () => {
  assert.equal(isWorkspaceRunActivityRead(validRead), true)
  assert.equal(isWorkspaceRunActivityRead({ ...validRead, runs: 'nope' }), false)
  assert.equal(isWorkspaceRunActivityRead({ ...validRead, runs: [{ ...validRead.runs[0], status: 'mystery' }] }), false)
  assert.equal(isWorkspaceRunActivityRead({ ...validRead, runs: [{ ...validRead.runs[0], tickets: [{ number: '01' }] }] }), false)
  assert.equal(isWorkspaceRunActivityRead({ ...validRead, runs: [{ ...validRead.runs[0], state: { stage: 'waiting' } }] }), false)
  assert.equal(isWorkspaceRunActivityRead(null), false)
})

test('the activity contract carries the queue phase and position, and rejects a half-understood request', () => {
  const withProgress = {
    ...validRead,
    runs: [{
      ...validRead.runs[0],
      waiting: {
        reason: 'waiting-integration',
        requests: [{
          requestId: 'queue-1',
          kind: 'integrate',
          task: '02',
          status: 'running',
          startedAt: '2026-01-01T00:00:01.000Z',
          phase: 'verifying',
          detail: 'pnpm check',
          heartbeatAt: '2026-01-01T00:00:02.000Z',
        }],
      },
    }],
  }
  assert.equal(isWorkspaceRunActivityRead(withProgress), true)

  const queued = {
    ...validRead,
    runs: [{
      ...validRead.runs[0],
      waiting: {
        reason: 'waiting-integration',
        requests: [{ requestId: 'queue-1', kind: 'integrate', task: '02', status: 'queued', position: 3 }],
      },
    }],
  }
  assert.equal(isWorkspaceRunActivityRead(queued), true, 'a queued request carries its numeric position')

  const badPhase = {
    ...withProgress,
    runs: [{
      ...withProgress.runs[0],
      waiting: { reason: 'waiting-integration', requests: [{ ...withProgress.runs[0].waiting.requests[0], phase: 3 }] },
    }],
  }
  assert.equal(isWorkspaceRunActivityRead(badPhase), false)

  const badPosition = {
    ...queued,
    runs: [{
      ...queued.runs[0],
      waiting: { reason: 'waiting-integration', requests: [{ ...queued.runs[0].waiting.requests[0], position: 'third' }] },
    }],
  }
  assert.equal(isWorkspaceRunActivityRead(badPosition), false)
})
