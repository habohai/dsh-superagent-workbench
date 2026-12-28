import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TaskView } from '../src/task-operations.js'
import type { WorkspaceRunTaskResult } from '../src/workspace-run/contracts.js'
import type { WorkerDispatchResult } from '../src/worker-operations.js'
import { workerTimeoutStop } from '../src/workspace-run/worker-dispatch.js'
import {
  noProgressableWorkStop,
  personStageStopReason,
} from '../src/workspace-run/plan.js'
import { absorbTicketFrontier, planWaitingStop } from '../src/scheduling-wake.js'
import { takeReviewedIntegration } from '../src/workspace-run/integration-queue.js'
import {
  recordVerificationLog,
  runVerificationCommand,
  verificationGateResult,
} from '../src/task-verification.js'
import type { VerificationRepoResult } from '../src/task-verification.js'

/** One TaskView with the fields the stop decision reads; everything else is inert. */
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

/** The persisted per-Task result summary this run records for one dispatch. */
function taskResult(
  taskId: string,
  execution: string,
  message: string,
): WorkspaceRunTaskResult {
  return { taskId, execution, outcome: execution, attempts: 1, retried: false, message }
}

test('a blocked Ticket with a dependent waiting Ticket stops once and names both reasons', () => {
  const blocked = taskView('demo/01', {
    execution: 'blocked',
    eligibility: 'not-pending',
    ready: false,
    stage: 'person',
    waitsFor: 'blocked',
    reasons: ['execution is blocked'],
  })
  const dependent = taskView('demo/05', {
    blockedBy: '01',
    eligibility: 'waiting',
    ready: false,
    stage: 'waiting',
    waitingOn: { kind: 'ticket', ref: 'demo/01' },
    reasons: ['blocked by demo/01 (blocked)'],
  })
  const stop = noProgressableWorkStop({
    tasks: [blocked, dependent],
    results: new Map([['demo/01', taskResult('demo/01', 'blocked', 'Task demo/01 ended blocked; the scene is preserved.')]]),
  })

  assert.ok(stop, 'all remaining work is person or waiting, so the run must stop')
  assert.equal(stop.reason, 'no-progressable-work')
  assert.equal(stop.taskId, undefined, 'the aggregate stop names no single Task')
  assert.match(stop.message, /No progressable work remains/u)
  assert.match(stop.message, /demo\/01 \(blocked\) needs a person \(blocked\)/u)
  assert.match(stop.message, /demo\/05 \(pending\) is waiting for ticket demo\/01 \(blocked\)/u)
  assert.match(stop.message, /person-stage Task\(s\) demo\/01/u)
  assert.match(stop.message, /The scene is preserved\./u)
})

test('a ready non-dependent Ticket keeps the run alive instead of stopping', () => {
  const blocked = taskView('demo/01', {
    execution: 'blocked',
    eligibility: 'not-pending',
    ready: false,
    stage: 'person',
    waitsFor: 'blocked',
  })
  const ready = taskView('demo/02')
  const stop = noProgressableWorkStop({
    tasks: [blocked, ready],
    results: new Map([['demo/01', taskResult('demo/01', 'blocked', 'Task demo/01 ended blocked.')]]),
  })

  assert.equal(stop, undefined, 'a dispatchable ready Task is progressable work')
})

test('single-ticket blocked / needs-decision / failed reporting keeps its legacy reason and message', () => {
  const cases = [
    ['blocked', 'task-blocked'],
    ['needs-decision', 'task-needs-decision'],
    ['failed', 'task-failed'],
  ] as const
  for (const [execution, reason] of cases) {
    const message = `Task demo/01 ended ${execution} without another automatic re-dispatch; the scene is preserved for follow-up.`
    const only = taskView('demo/01', {
      execution,
      eligibility: 'not-pending',
      ready: false,
      stage: 'person',
      waitsFor: execution === 'needs-decision' ? 'answer' : 'blocked',
    })
    const stop = noProgressableWorkStop({
      tasks: [only],
      results: new Map([['demo/01', taskResult('demo/01', execution, message)]]),
    })

    assert.ok(stop)
    assert.equal(stop.reason, reason)
    assert.equal(stop.taskId, 'demo/01', 'the single-Ticket stop still names the Ticket')
    assert.equal(stop.message, message, 'the single-Ticket message is unchanged')
  }
})

test('a single person Ticket this run never settled stops with the aggregate reason', () => {
  const blocked = taskView('demo/01', {
    execution: 'blocked',
    eligibility: 'not-pending',
    ready: false,
    stage: 'person',
    waitsFor: 'blocked',
  })
  const stop = noProgressableWorkStop({ tasks: [blocked], results: new Map() })

  assert.ok(stop)
  assert.equal(stop.reason, 'no-progressable-work')
  assert.equal(stop.taskId, undefined)
  assert.match(stop.message, /demo\/01 \(blocked\) needs a person \(blocked\)/u)
})

test('a draft-only feature keeps the no-ready-tasks path', () => {
  const draft = taskView('demo/01', {
    execution: 'draft',
    eligibility: 'not-pending',
    ready: false,
    stage: 'idle',
  })
  assert.equal(noProgressableWorkStop({ tasks: [draft], results: new Map() }), undefined)
})

test('drafts are named beside the unfinished person and waiting Tasks', () => {
  const blocked = taskView('demo/01', {
    execution: 'blocked',
    eligibility: 'not-pending',
    ready: false,
    stage: 'person',
    waitsFor: 'blocked',
  })
  const waiting = taskView('demo/02', {
    execution: 'pending',
    blockedBy: '01',
    eligibility: 'waiting',
    ready: false,
    stage: 'waiting',
    waitingOn: { kind: 'ticket', ref: 'demo/01' },
  })
  const draft = taskView('demo/03', {
    execution: 'draft',
    eligibility: 'not-pending',
    ready: false,
    stage: 'idle',
  })
  const stop = noProgressableWorkStop({
    tasks: [blocked, waiting, draft],
    results: new Map([['demo/01', taskResult('demo/01', 'blocked', 'Task demo/01 ended blocked.')]]),
  })

  assert.ok(stop)
  assert.match(stop.message, /1 draft \(unfinalised\) Task\(s\) are outside the current Task set: demo\/03 \(draft\)/u)
})

test('feature and slot waits are reported with their own reasons', () => {
  const featureWait = taskView('demo/01', {
    blockedBy: 'other-feature release',
    eligibility: 'waiting',
    ready: false,
    stage: 'waiting',
    waitingOn: { kind: 'feature', ref: 'ui-gaps' },
  })
  const slotWait = taskView('demo/02', {
    eligibility: 'waiting',
    ready: false,
    stage: 'waiting',
    waitingOn: { kind: 'slot', ref: '' },
  })
  const stop = noProgressableWorkStop({ tasks: [featureWait, slotWait], results: new Map() })

  assert.ok(stop)
  assert.match(stop.message, /demo\/01 \(pending\) is waiting for feature ui-gaps/u)
  assert.match(stop.message, /demo\/02 \(pending\) is waiting for a free Worker slot/u)
  assert.match(stop.message, /the remaining wait clears on its own/u)
})

test('personStageStopReason only maps the three person-stage Worker executions', () => {
  assert.equal(personStageStopReason('blocked'), 'task-blocked')
  assert.equal(personStageStopReason('needs-decision'), 'task-needs-decision')
  assert.equal(personStageStopReason('failed'), 'task-failed')
  for (const execution of ['pending', 'running', 'review', 'done', 'draft', undefined]) {
    assert.equal(personStageStopReason(execution), undefined)
  }
})

test('a ticket outside the delegated plan with a clean write scope is planned, not stopped as plan-required', () => {
  const absorbed = absorbTicketFrontier({
    feature: 'demo',
    repoSlots: ['repo-a'],
    tickets: [{
      id: 'demo/06',
      title: 'Task 06',
      execution: 'pending',
      planned: false,
      content: `# 06: Mid-run ticket

**What to build:** Absorb the ticket finalised while the run waits.

**Blocked by:** None

**写范围：** \`src/mid-run.ts\`

## 验收

- [ ] The ticket is dispatched by the live run

## Executions
`,
    }],
  })
  assert.deepEqual(absorbed.planned.map(item => item.taskId), ['demo/06'])
  assert.equal(absorbed.waiting.length, 0)
  assert.equal(absorbed.planned[0]?.plan.repos[0]?.repo, 'repo-a')
})

test('an un-mappable write scope holds the ticket as waiting and never stops with plan-required', () => {
  const waiting = new Map([['demo/06', 'the ticket has no **写范围：** / **Write scope:** path to map to a repository slot']])
  const stop = planWaitingStop({
    waiting,
    unfinished: [taskView('demo/06', { execution: 'pending' })],
  })

  assert.ok(stop, 'the only remaining ticket is a plan wait, so no progressable work remains')
  assert.equal(stop.reason, 'no-progressable-work')
  assert.notEqual(stop.reason, 'plan-required')
  assert.equal(stop.taskId, undefined, 'the aggregate stop names no single Task')
  assert.match(stop.message, /demo\/06 \(pending\) waits for a new run with an explicit Task Packet plan/u)
  assert.match(stop.message, /no \*\*写范围/u)
  assert.match(stop.message, /the scene is preserved\./u)
})

test('a plan wait beside another unfinished ticket does not stop the run', () => {
  const waiting = new Map([['demo/06', 'the ticket has no write scope']])
  const stop = planWaitingStop({
    waiting,
    unfinished: [
      taskView('demo/06', { execution: 'pending' }),
      taskView('demo/07', { execution: 'running' }),
    ],
  })
  assert.equal(stop, undefined, 'another ticket can still advance, so the run keeps going')
})

test('a dropped ticket is terminal and never a person-stage stop reason', () => {
  assert.equal(personStageStopReason('dropped'), undefined)
  const dropped = taskView('demo/03', {
    execution: 'dropped',
    eligibility: 'not-pending',
    ready: false,
    stage: 'ended',
  })
  const blocked = taskView('demo/05', {
    execution: 'blocked',
    eligibility: 'not-pending',
    ready: false,
    stage: 'person',
    waitsFor: 'blocked',
  })
  const unrelated = taskView('demo/07')
  assert.equal(
    noProgressableWorkStop({ tasks: [dropped, blocked, unrelated], results: new Map() }),
    undefined,
    'the unrelated ready ticket keeps the run alive after a cancellation cascade',
  )
  // A dropped ticket is cancelled and no longer counts as unfinished: the
  // aggregate helper now fires on the remaining person-stage ticket instead of
  // falling to the loop's no-ready-tasks stop.
  const onlyBlocked = noProgressableWorkStop({ tasks: [dropped, blocked], results: new Map() })
  assert.ok(onlyBlocked, 'the remaining person-stage ticket still stops the run')
  assert.equal(onlyBlocked.reason, 'no-progressable-work')
  assert.match(onlyBlocked.message, /demo\/05 \(blocked\) needs a person/u)
})

test('a Blocked by ticket wait is named in the no-progressable stop', () => {
  const held = taskView('demo/05', {
    execution: 'pending',
    blockedBy: '01',
    eligibility: 'waiting',
    ready: false,
    stage: 'waiting',
    waitingOn: { kind: 'ticket', ref: 'demo/01' },
  })
  const stop = noProgressableWorkStop({ tasks: [held], results: new Map() })

  assert.ok(stop, 'a DAG ticket wait is a self-healing wait, not person-stage work')
  assert.equal(stop.reason, 'no-progressable-work')
  assert.equal(stop.taskId, undefined)
  assert.match(stop.message, /demo\/05 \(pending\) is waiting for ticket demo\/01/u)
  assert.match(stop.message, /The scene is preserved\./u)
})

test('a dropped Ticket is cancelled, not unfinished work: the run does not stop as no-progressable-work', () => {
  const dropped = taskView('demo/02', {
    execution: 'dropped',
    eligibility: 'not-pending',
    ready: false,
    stage: 'ended',
  })
  const stop = noProgressableWorkStop({ tasks: [dropped], results: new Map() })
  assert.equal(stop, undefined, 'a dropped ticket must not block the run from reaching the overall review')
})

test('an integrate failure consumes the reviewed Task entitlement so run.stop is not bypassed again', () => {
  const reviewed = taskView('demo/01', { execution: 'review', eligibility: 'not-pending', ready: false, stage: 'ended' })
  const integrationDue = new Set(['demo/01'])
  const noWork = { inFlight: new Set<string>(), pendingOps: [] }

  const first = takeReviewedIntegration([reviewed], { stop: undefined, integrationDue, ...noWork })
  assert.equal(first?.id, 'demo/01', 'the freshly reviewed Task starts its integration')
  assert.equal(integrationDue.has('demo/01'), false,
    'the submission consumed the one-shot integrationDue entitlement')

  // The request ended failed: applyIntegrationResult records integration-failed.
  const stop = {
    reason: 'integration-failed',
    taskId: 'demo/01',
    message: 'Task demo/01 integration could not run: dirty-task-worktree',
  }
  assert.equal(takeReviewedIntegration([reviewed], { stop, integrationDue, ...noWork }), undefined,
    'the same review ticket is not requeued through integrationDue after run.stop')
})

test('a Worker that finished before a soft stop is still integrated once, and only once', () => {
  const reviewed = taskView('demo/01', { execution: 'review', eligibility: 'not-pending', ready: false, stage: 'ended' })
  const integrationDue = new Set(['demo/01'])
  const stop = { reason: 'soft-stop', message: 'A human requested a soft stop.' }
  const noWork = { inFlight: new Set<string>(), pendingOps: [] }

  assert.equal(takeReviewedIntegration([reviewed], { stop, integrationDue, ...noWork })?.id, 'demo/01',
    'the reviewed result of the allowed-to-finish Worker is integrated')
  assert.equal(takeReviewedIntegration([reviewed], { stop, integrationDue, ...noWork }), undefined,
    'after that submission the stop blocks any further new integration')
})

test('run.stop without an integrationDue entitlement never starts a new integration', () => {
  const reviewed = taskView('demo/01', { execution: 'review', eligibility: 'not-pending', ready: false, stage: 'ended' })
  const stop = { reason: 'soft-stop', message: 'A human requested a soft stop.' }

  assert.equal(takeReviewedIntegration([reviewed], {
    stop,
    integrationDue: new Set<string>(),
    inFlight: new Set<string>(),
    pendingOps: [],
  }), undefined)
})

test('a reviewed Task with a pending integrate request or an in-flight dispatch is not submitted twice', () => {
  const reviewed = taskView('demo/01', { execution: 'review', eligibility: 'not-pending', ready: false, stage: 'ended' })

  assert.equal(takeReviewedIntegration([reviewed], {
    stop: undefined,
    integrationDue: new Set(['demo/01']),
    inFlight: new Set<string>(),
    pendingOps: [{ purpose: 'integrate', taskId: 'demo/01' }],
  }), undefined, 'the pending request already covers the ticket')
  assert.equal(takeReviewedIntegration([reviewed], {
    stop: undefined,
    integrationDue: new Set(['demo/01']),
    inFlight: new Set(['demo/01']),
    pendingOps: [],
  }), undefined, 'the in-flight dispatch already owns the ticket')
})


test('a worker-timeout result is a run-wide stop with a readable reason, not a person-stage Task reason', () => {
  const message = 'Worker worker-1 timed out after 35ms without a Report (worker.timeoutMs=30); '
    + 'reason: worker-timeout; last progress: tool call bash (turn 1, step 2) at 2026-12-25T00:00:00.000Z.'
  const result = {
    taskId: 'demo/01',
    worker: 'worker-1',
    execution: 'blocked',
    outcome: 'blocked',
    reportStatus: 'blocked',
    message,
    watchdog: {
      reason: 'worker-timeout',
      timeoutMs: 30,
      elapsedMs: 35,
      lastProgress: 'tool call bash (turn 1, step 2)',
      lastProgressAt: '2026-12-25T00:00:00.000Z',
    },
  } as unknown as WorkerDispatchResult

  const stop = workerTimeoutStop('demo/01', result)
  assert.deepEqual(stop, { reason: 'worker-timeout', taskId: 'demo/01', message })
  assert.match(stop?.message ?? '', /timed out after 35ms/u)
  assert.match(stop?.message ?? '', /last progress: tool call bash/u)
  assert.equal(
    personStageStopReason('blocked'),
    'task-blocked',
    'the ordinary blocked-Ticket path still keeps its legacy reason',
  )
  assert.equal(workerTimeoutStop('demo/01', { ...result, watchdog: undefined }), undefined,
    'a plain blocked result is not promoted to a worker-timeout run stop')
  assert.deepEqual(workerTimeoutStop('demo/01', { ...result, execution: 'review' }), stop,
    'the watchdog reason comes from the watchdog record, never from the execution alone')
})


test('a verification command streams output before it exits, not only once after exit', async () => {
  const script = "process.stdout.write('early line\\n'); setTimeout(() => { process.stdout.write('late line\\n') }, 600)"
  const snapshots: string[] = []
  let settled = false
  let resolveEarly: (() => void) | undefined
  const earlySeen = new Promise<void>((resolve) => { resolveEarly = resolve })
  const pending = runVerificationCommand({
    command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`,
    cwd: process.cwd(),
    timeoutMs: 20_000,
    onOutput: (output) => {
      snapshots.push(output.stdout)
      if (output.stdout.includes('early line') && !output.stdout.includes('late line')) resolveEarly?.()
    },
  })
  void pending.then(() => { settled = true })

  // The first snapshot must arrive while the command is still running: the
  // late line is written 600ms after the early one.
  await Promise.race([
    earlySeen,
    pending.then(() => { throw new Error('the verification output was only reported after exit') }),
  ])
  assert.equal(settled, false, 'the live snapshot arrived before the command settled')
  assert.equal(snapshots[0]?.includes('early line'), true)
  assert.equal(snapshots[0]?.includes('late line'), false, 'the tail is the output captured so far')

  const result = await pending
  assert.equal(result.status, 'passed')
  assert.match(result.stdout, /early line/)
  assert.match(result.stdout, /late line/)
  assert.equal(snapshots.at(-1)?.includes('late line'), true, 'the final snapshot carries the last output')
  assert.equal(snapshots.length >= 2, true, 'output arrived in more than one snapshot')
})

test('recordVerificationLog persists and names the log of a passing verification', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'verification-log-pass-'))
  try {
    const results: VerificationRepoResult[] = [{
      repo: 'repo-a',
      requirementPath: workspace,
      status: 'passed',
      command: 'pnpm check',
      durationMs: 1_234,
      exitCode: 0,
      summary: 'all checks passed',
    }]
    const path = await recordVerificationLog({
      workspace,
      feature: 'demo',
      task: 'demo/01',
      results,
      outputs: new Map([['repo-a', { stdout: 'all green\n', stderr: '' }]]),
      now: new Date('2026-12-28T09:00:00.000Z'),
    })
    assert.equal(path, '.scratch/demo/verifications/01-2026-12-28T09-00-00-000Z.log')
    assert.equal(results[0]?.logPath, path, 'the passing repository result carries its log path')
    const text = await readFile(join(workspace, path ?? ''), 'utf8')
    assert.match(text, /outcome: passed/)
    assert.match(text, /all green/)
    const gate = verificationGateResult(results)
    assert.match(gate.verification.join('\n'), /Post-integration verification passed/)
    assert.match(gate.verification.join('\n'), /full output: \.scratch\/demo\/verifications\//,
      'the success evidence also names the complete log path')
    assert.match(gate.verification.join('\n'), /duration 1234ms/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})
