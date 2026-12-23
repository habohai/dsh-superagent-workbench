import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TaskView } from '../src/task-operations.js'
import {
  markSlotWaiting,
  runSlotCapacityFacts,
  runSlotsSaturated,
} from '../src/task-slot-waits.js'

/** One TaskView carrying the fields the slot-wait derivation reads. */
function taskView(id: string, overrides: Partial<TaskView> = {}): TaskView {
  const number = id.split('/')[1] ?? '01'
  return {
    id,
    feature: 'demo',
    number,
    title: `Task ${number}`,
    file: `.scratch/demo/issues/${number}-task.md`,
    execution: 'pending',
    worker: 'none',
    reportsSummary: 'none',
    blockedBy: '',
    blockers: [],
    unresolvedBlockers: [],
    executionEntries: [],
    externals: [],
    eligibility: 'ready',
    ready: true,
    reasons: [],
    errors: [],
    stage: 'idle',
    ...overrides,
  }
}

test('a live run is saturated once its running Workers and pending worktree requests fill maxConcurrent', () => {
  const base = {
    status: 'running',
    maxConcurrent: 2,
    activeWorkers: 1,
    pendingWorktreeRequests: 1,
    globalSlotWait: false,
  }
  assert.equal(runSlotsSaturated(base), true, 'one running Worker + one pending worktree request fills two slots')
  assert.equal(runSlotsSaturated({ ...base, activeWorkers: 0, pendingWorktreeRequests: 0 }), false,
    'free capacity never fakes a slot wait')
  assert.equal(runSlotsSaturated({ ...base, status: 'stopped' }), false, 'a stopped run holds nothing')
  assert.equal(runSlotsSaturated({ ...base, status: 'completed' }), false)
  assert.equal(runSlotsSaturated({ ...base, status: 'waiting-review' }), false)
  assert.equal(runSlotsSaturated({ ...base, status: 'waiting-integration', activeWorkers: 1 }), true,
    'a suspended run waiting on its pending worktree request still holds the slot')
})

test('a Host-wide Worker cap wait is the same slot wait; zero capacity is saturated', () => {
  assert.equal(runSlotsSaturated({
    status: 'running',
    maxConcurrent: 3,
    activeWorkers: 1,
    pendingWorktreeRequests: 0,
    globalSlotWait: true,
  }), true, 'a dispatch queued behind the global cap still waits for a Worker slot')
  assert.equal(runSlotsSaturated({
    status: 'running',
    maxConcurrent: 0,
    activeWorkers: 0,
    pendingWorktreeRequests: 0,
    globalSlotWait: false,
  }), true, 'maxConcurrent 0 leaves no slot for ready work')
})

test('runSlotCapacityFacts reads the run record and current running tickets', () => {
  const facts = runSlotCapacityFacts({
    status: 'running',
    maxConcurrent: 2,
    waitReason: 'Task demo/02: Global Worker cap reached',
    progress: {
      dispatchedTaskIds: [],
      completedTaskIds: [],
      stoppedTaskIds: [],
      contextRecordIds: [],
      warnings: [],
      tasks: {},
      attempts: {},
      launched: [],
      closeoutRepos: [],
      pending: [
        { requestId: 'r1', purpose: 'worktree', taskId: 'demo/02' },
        { requestId: 'r2', purpose: 'integrate', taskId: 'demo/01' },
      ],
      verificationTaskIds: [],
      closeoutVerifiedRepos: [],
      wokenRequestIds: [],
    },
  }, [
    { execution: 'running' },
    { execution: 'pending' },
    { execution: 'done' },
  ])
  assert.deepEqual(facts, {
    status: 'running',
    maxConcurrent: 2,
    activeWorkers: 1,
    pendingWorktreeRequests: 1,
    globalSlotWait: true,
  })
  assert.equal(runSlotsSaturated(facts), true)
})

test('only ready pending tickets become slot waits; their derived fields flip together', () => {
  const ready = taskView('demo/02')
  const running = taskView('demo/01', { execution: 'running', worker: 'worker-1', stage: 'working', eligibility: 'not-pending', ready: false })
  const blocked = taskView('demo/03', {
    execution: 'blocked',
    eligibility: 'not-pending',
    ready: false,
    stage: 'person',
    waitsFor: 'blocked',
  })
  const ticketWait = taskView('demo/04', {
    blockedBy: '01',
    eligibility: 'waiting',
    ready: false,
    stage: 'waiting',
    waitingOn: { kind: 'ticket', ref: 'demo/01' },
  })
  const draft = taskView('demo/05', { execution: 'draft', eligibility: 'not-pending', ready: false })
  const before = JSON.stringify([ready, running, blocked, ticketWait, draft])

  const marked = markSlotWaiting([ready, running, blocked, ticketWait, draft])
  assert.equal(JSON.stringify([ready, running, blocked, ticketWait, draft]), before, 'the input views are not mutated')

  const waiting = marked.find(task => task.id === 'demo/02')
  assert.ok(waiting)
  assert.equal(waiting.stage, 'waiting')
  assert.deepEqual(waiting.waitingOn, { kind: 'slot', ref: '' })
  assert.equal(waiting.eligibility, 'waiting')
  assert.equal(waiting.ready, false)
  assert.equal(waiting.execution, 'pending')

  for (const id of ['demo/01', 'demo/03', 'demo/04', 'demo/05']) {
    assert.deepEqual(marked.find(task => task.id === id), [ready, running, blocked, ticketWait, draft].find(task => task.id === id),
      `${id} keeps its own derived stage`)
  }
})
