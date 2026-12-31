import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { TaskOperations, TaskView } from '../src/task-operations.js'
import type { TaskPacketOperations } from '../src/task-packet-operations.js'
import type { WorkerPolicyRegistry } from '../src/worker-policy.js'
import type { WorkspaceRunTaskResult } from '../src/workspace-run/contracts.js'
import type { WorkspaceRunExecution, RunStateHelpers } from '../src/workspace-run/run-state.js'
import { createWorkerDispatch } from '../src/workspace-run/worker-dispatch.js'
import { createWorkerOperations } from '../src/worker-operations.js'
import type { WorkerDispatchResult } from '../src/worker-operations.js'
import { parseWorkerReportOutput, validateWorkerReport } from '../src/worker-report.js'
import { verifyReportCommits } from '../src/task-integration.js'
import { readWorkerSessionEvidence } from '../src/worker-session-record.js'
import { TASK_PACKET_REPORT_RULES } from '../src/task-packet-operations.js'
import { WORKBENCH_SUBAGENT_AGENT_PRESET } from '../src/orchestrator.js'

/** The settled Ticket as the Worker left it: blocked, needs-decision or failed. */
function settledTicket(execution: string): TaskView {
  return {
    id: 'demo/01',
    feature: 'demo',
    number: '01',
    title: 'Task 01',
    file: '.scratch/demo/issues/01-task.md',
    execution,
    worker: 'none',
    reportsSummary: `1:${execution}`,
    blockedBy: '',
    blockers: [],
    unresolvedBlockers: [],
    executionEntries: [
      {
        execution: 1,
        status: execution as 'blocked',
        worker: 'worker-1',
        reference: 'worker-session:worker-1',
      },
    ],
    externals: [],
    eligibility: 'not-pending',
    ready: false,
    reasons: [`execution is ${execution}`],
    errors: [],
    stage: 'person',
    waitsFor: execution === 'needs-decision' ? 'answer' : 'blocked',
  }
}

function dispatchResult(execution: string): WorkerDispatchResult {
  return {
    workspace: '/tmp/workspace',
    feature: 'demo',
    taskId: 'demo/01',
    readOnly: false,
    cwd: '/tmp/workspace/.scratch/demo/worktrees/01-task/repo-a',
    worker: 'worker-1',
    outcome: execution as WorkerDispatchResult['outcome'],
    reportStatus: execution as WorkerDispatchResult['reportStatus'],
    execution: execution as WorkerDispatchResult['execution'],
    executionNumber: 1,
    message: `Task demo/01 ended ${execution}.`,
  }
}

interface DispatchFixture {
  run: WorkspaceRunExecution
  dispatch: ReturnType<typeof createWorkerDispatch>
  results: WorkspaceRunTaskResult[]
  appended: unknown[]
  updated: Array<{ taskId: string; patch: Record<string, unknown> }>
  workerCalls: string[]
  worktreeCalls: string[]
}

interface DispatchFixtureOptions {
  /** Fields overriding the settled Ticket view. */
  ticket?: Partial<TaskView>
  /** Offer a repair so a non-done outcome would retry without the guard. */
  repair?: boolean
}

function createFixture(execution: string, options: DispatchFixtureOptions = {}): DispatchFixture {
  const results: WorkspaceRunTaskResult[] = []
  const appended: unknown[] = []
  const updated: Array<{ taskId: string; patch: Record<string, unknown> }> = []
  const workerCalls: string[] = []
  const worktreeCalls: string[] = []
  const ticket = { ...settledTicket(execution), ...(options.ticket ?? {}) }
  const run = {
    rt: {
      ctx: { logger: { warn: () => {} } },
      taskPackets: { validate: async () => {} },
      workers: {
        dispatch: async (input: { taskId: string }) => {
          workerCalls.push(input.taskId)
          return dispatchResult(execution)
        },
      },
      tasks: { read: async () => ({ workspace: '/tmp/workspace', feature: 'demo', task: ticket }) },
      integration: {
        enqueueCreateWorktree: async (input: { task: string }) => {
          worktreeCalls.push(input.task)
          return { id: 'queue-1', status: 'queued' }
        },
      },
      context: {
        append: async (entry: unknown) => {
          appended.push(entry)
          return entry
        },
      },
    },
    input: {},
    agent: { id: 'test-agent' },
    feature: 'demo',
    runControl: {
      hardStop: new AbortController(),
      taskStops: new Map<string, AbortController>(),
      taskWorkers: new Map<string, string>(),
    },
    warnings: [],
    capacityWaits: new Map<string, string>(),
    attempts: new Map<string, number>([['demo/01', 1]]),
    plans: new Map(),
    settled: [],
    inFlight: new Map(),
    dispatchedTaskIds: ['demo/01'],
    pendingOps: [],
    integrationDue: new Set<string>(),
  } as unknown as WorkspaceRunExecution
  const helpers: RunStateHelpers = {
    syncCapacityWaitReason: async () => {},
    updateRunTask: async (taskId, patch) => {
      updated.push({ taskId, patch: patch as Record<string, unknown> })
    },
    persistProgress: async () => {},
    recordTaskResult: result => {
      results.push(result)
    },
  }
  return { run, dispatch: createWorkerDispatch(run, helpers), results, appended, updated, workerCalls, worktreeCalls }
}


/** A blocked dispatch result whose watchdog cancelled the Worker. */
function timedOutResult(): WorkerDispatchResult {
  const result = dispatchResult('blocked')
  return {
    ...result,
    outcome: 'blocked',
    reportStatus: 'blocked',
    execution: 'blocked',
    message: 'Worker worker-1 timed out after 260ms without a Report (worker.timeoutMs=250); '
      + 'reason: worker-timeout; last progress: tool call bash (turn 1, step 2) at 2026-12-25T00:00:00.000Z. '
      + 'Task demo/01 is blocked; the run stops and no Worker is re-dispatched automatically.',
    watchdog: {
      reason: 'worker-timeout',
      timeoutMs: 250,
      elapsedMs: 260,
      lastProgress: 'tool call bash (turn 1, step 2)',
      lastProgressAt: '2026-12-25T00:00:00.000Z',
    },
  }
}

test('a worker-timeout result stops the run, names the reason and never retries the same Worker', async () => {
  const fixture = createFixture('blocked')
  const plan = { ...planFor(), repair: { reEnsureWorktrees: true } }

  await fixture.dispatch.handleDispatchResult('demo/01', timedOutResult(), true, plan)

  assert.equal(fixture.run.stop?.reason, 'worker-timeout')
  assert.equal(fixture.run.stop?.taskId, 'demo/01')
  assert.match(fixture.run.stop?.message ?? '', /timed out after 260ms/u)
  assert.match(fixture.run.stop?.message ?? '', /worker-timeout/u)
  assert.match(fixture.run.stop?.message ?? '', /last progress: tool call bash/u)
  assert.equal(fixture.run.integrationDue.has('demo/01'), false, 'a blocked timeout is not integrated')
  assert.equal(fixture.workerCalls.length, 0)
  assert.equal(fixture.worktreeCalls.length, 0, 'the pre-authorized bounded repair is never enqueued')
  assert.equal(fixture.run.plans.has('demo/01'), false)
  assert.equal(fixture.results.length, 1)
  assert.equal(fixture.results[0]?.outcome, 'worker-timeout')
  assert.equal(fixture.results[0]?.execution, 'blocked')
  assert.match(fixture.results[0]?.message ?? '', /timed out after 260ms/u)
  assert.equal(fixture.run.warnings.some(warning => warning.includes('worker-timeout')), true)
  assert.deepEqual(fixture.updated.at(-1)?.patch, { execution: 'blocked', lastOutcome: 'worker-timeout' })
  assert.equal(fixture.appended.length, 1, 'the automatic Context record is still appended')
})

test('a worker-timeout result never overrides an explicit soft stop reason', async () => {
  const fixture = createFixture('blocked')
  fixture.run.stop = { reason: 'soft-stop', message: 'A human stopped dispatching new Tasks.' }

  await fixture.dispatch.handleDispatchResult('demo/01', timedOutResult(), true, planFor())

  assert.equal(fixture.run.stop.reason, 'soft-stop', 'the explicit stop reason keeps precedence')
  assert.equal(fixture.results[0]?.outcome, 'worker-timeout', 'the timed-out Ticket is still recorded')
  assert.deepEqual(fixture.updated.at(-1)?.patch.lastOutcome, 'worker-timeout')
})

/** Minimal real Worker-operations harness for the wall-clock watchdog. */
function createWatchdogHarness(options: {
  timeoutMs?: number
  result: (signal: AbortSignal) => Promise<{
    stopReason: string
    output?: readonly { type: 'text'; text: string }[]
  }>
  events?: Array<{ type: string; time: number; data?: unknown }>
  /** Fake DSH `agentPresets` service; omit it for a preset-less Host. */
  agentPresets?: { select: () => Promise<string> }
}) {
  const reports: Array<Record<string, unknown>> = []
  const executions: string[] = []
  const interrupts: string[] = []
  const discarded: string[] = []
  let activationSpec: { signal: AbortSignal; agentPreset?: string } | undefined
  const ctx = {
    logger: { warn: () => {} },
    get: (name: string) => (name === 'agentPresets' ? options.agentPresets : undefined),
    agents: options.events === undefined
      ? { get: () => undefined }
      : { get: () => ({ session: { readEvents: async () => options.events } }) },
    subagents: {
      startActivation: async (spec: { signal: AbortSignal; agentPreset?: string }) => {
        activationSpec = spec
        return { result: options.result(spec.signal), dispose: async () => {} }
      },
      interrupt: (workerId: unknown) => {
        interrupts.push(String(workerId))
      },
    },
  } as unknown as Context

  const tasks = {
    setExecution: async (input: { state: string }) => {
      executions.push(input.state)
      return { task: { execution: input.state } }
    },
    appendReport: async (input: Record<string, unknown>) => {
      reports.push(input)
      return { execution: reports.length, task: { executionEntries: [] } }
    },
  } as unknown as TaskOperations

  const taskPackets = {
    validate: async () => ({
      workspace: '/tmp/workspace',
      feature: 'demo',
      taskId: 'demo/01',
      readOnly: false,
      cwd: '/tmp/workspace',
      context: [],
      packet: { permissions: { tools: [], skills: [] } },
      markdown: '# Task Packet demo/01',
    }),
  } as unknown as TaskPacketOperations

  const policies = {
    registerRootWorker: () => {},
    discardWorker: (workerId: string) => {
      discarded.push(workerId)
    },
  } as unknown as WorkerPolicyRegistry

  const operations = createWorkerOperations(ctx, {
    tasks,
    taskPackets,
    policies,
    ...(options.timeoutMs === undefined ? {} : { workerTimeoutMs: options.timeoutMs }),
  })

  const dispatch = (extra: Record<string, unknown> = {}) => operations.dispatch({
    agent: { id: 'orchestrator' },
    feature: 'demo',
    task: 'demo/01',
    ...extra,
  } as never)

  return { dispatch, reports, executions, interrupts, discarded, activationSpec: () => activationSpec }
}

test('worker.timeoutMs aborts the in-flight Worker, records blocked with elapsed time and last progress', async () => {
  const harness = createWatchdogHarness({
    timeoutMs: 20,
    result: () => new Promise(() => {}),
    events: [{ type: 'tool/call', time: Date.now() - 5, data: { name: 'bash', turn: 1, step: 2 } }],
  })

  const result = await harness.dispatch()

  assert.equal(result.outcome, 'blocked', 'the public outcome stays inside the existing schema enum')
  assert.equal(result.execution, 'blocked')
  assert.equal(result.reportStatus, 'blocked')
  assert.equal(result.watchdog?.reason, 'worker-timeout')
  assert.equal(result.watchdog?.timeoutMs, 20)
  assert.equal(result.watchdog?.lastProgress, 'tool call bash (turn 1, step 2)')
  assert.match(result.message, /timed out after \d+ms without a Report/u)
  assert.match(result.message, /worker\.timeoutMs=20/u)
  assert.match(result.message, /reason: worker-timeout/u)
  assert.match(result.message, /last progress: tool call bash/u)
  assert.deepEqual(harness.interrupts, [result.worker], 'the live Worker activation is interrupted once')
  assert.equal(harness.activationSpec()?.signal.aborted, true, 'the activation start signal is aborted')
  assert.deepEqual(harness.executions, ['running', 'blocked'])
  assert.deepEqual(harness.discarded, [result.worker])
  assert.equal(harness.reports.length, 1)
  assert.equal(harness.reports[0]?.status, 'blocked')
  assert.deepEqual(harness.reports[0]?.needs, ['blocked'])
  assert.match(String(harness.reports[0]?.summary), /worker-timeout/u)
  assert.match(String(harness.reports[0]?.summary), /last progress: tool call bash/u)
  assert.match(String(harness.reports[0]?.summary), /timed out after \d+ms/u)
})

test('the Worker spawn passes the workbench agent preset when the Host composes presets', async () => {
  const presetService = { select: async () => 'selected' }
  const harness = createWatchdogHarness({
    timeoutMs: 0,
    agentPresets: presetService,
    result: async () => ({
      stopReason: 'completed',
      output: [{ type: 'text', text: JSON.stringify({
        status: 'blocked',
        artifacts: [],
        verification: [],
        unresolved: ['Blocked probe.'],
        continuation: 'Needs a person.',
      }) }],
    }),
  })

  const result = await harness.dispatch()

  assert.equal(harness.activationSpec()?.agentPreset, WORKBENCH_SUBAGENT_AGENT_PRESET,
    'the Worker spawn explicitly selects the CUA-free workbench preset')
  assert.equal(result.outcome, 'blocked', 'the preset deployment leaves the dispatch behavior unchanged')
})

test('a preset-less Host keeps the inherited Worker composition', async () => {
  const harness = createWatchdogHarness({
    timeoutMs: 0,
    result: async () => ({ stopReason: 'completed', output: [] }),
  })

  await harness.dispatch()

  assert.equal(harness.activationSpec()?.agentPreset, undefined,
    'without an agentPresets service the spawn spec carries no agentPreset field')
})

test('worker.timeoutMs=0 disables the watchdog and a normal Worker result is unchanged', async () => {
  const harness = createWatchdogHarness({
    timeoutMs: 0,
    result: async () => {
      await new Promise(resolve => setTimeout(resolve, 30))
      return {
        stopReason: 'completed',
        output: [{
          type: 'text',
          text: JSON.stringify({
            status: 'done',
            artifacts: ['repo-a: src/task-01.ts'],
            verification: ['pnpm test passes'],
            unresolved: [],
            continuation: 'Ready for integration.',
          }),
        }],
      }
    },
  })

  const result = await harness.dispatch()

  assert.equal(result.outcome, 'done')
  assert.equal(result.execution, 'review')
  assert.equal(result.watchdog, undefined)
  assert.deepEqual(harness.interrupts, [])
  assert.equal(harness.reports[0]?.status, 'done')
  assert.deepEqual(harness.executions, ['running', 'review'])
})

test('a fenced JSON object in the final assistant message is accepted as the Report', async () => {
  const report = {
    status: 'done',
    artifacts: ['repo-a: src/task-01.ts'],
    verification: ['pnpm test passes'],
    unresolved: [],
    continuation: 'Ready for integration.',
  }
  const harness = createWatchdogHarness({
    timeoutMs: 0,
    result: async () => ({
      stopReason: 'completed',
      output: [{ type: 'text', text: '```json\n' + JSON.stringify(report) + '\n```' }],
    }),
  })

  const result = await harness.dispatch()

  assert.equal(result.outcome, 'done')
  assert.equal(result.report?.status, 'done')
  assert.equal(result.execution, 'review')
})

test('a final assistant message that is not valid JSON is the existing invalid-report failure', async () => {
  const harness = createWatchdogHarness({
    timeoutMs: 0,
    result: async () => ({
      stopReason: 'completed',
      output: [{ type: 'text', text: 'The work is finished; no JSON was returned.' }],
    }),
  })

  const result = await harness.dispatch()

  assert.equal(result.outcome, 'invalid-report')
  assert.equal(result.reportStatus, 'failed')
  assert.equal(result.execution, 'failed')
  assert.equal(result.report, undefined)
  assert.match(result.message, /not valid JSON/u)
  assert.equal(harness.reports.length, 1)
  assert.equal(harness.reports[0]?.status, 'failed')
  assert.match(String(harness.reports[0]?.summary), /Invalid structured Report: .*not valid JSON/u)
})

test('a completed Worker with no final assistant output is the invalid-report failure', async () => {
  const harness = createWatchdogHarness({
    timeoutMs: 0,
    result: async () => ({ stopReason: 'completed', output: [] }),
  })

  const result = await harness.dispatch()

  assert.equal(result.outcome, 'invalid-report')
  assert.equal(result.reportStatus, 'failed')
  assert.match(result.message, /contains no Report JSON/u)
})

test('an existing hard stop still records its blocked hard-stop outcome with the watchdog enabled', async () => {
  const hardStop = new AbortController()
  hardStop.abort()
  const harness = createWatchdogHarness({
    timeoutMs: 20,
    result: () => new Promise(() => {}),
  })

  const result = await harness.dispatch({ hardStop: hardStop.signal })

  assert.equal(result.outcome, 'blocked')
  assert.equal(result.execution, 'blocked')
  assert.equal(result.watchdog, undefined, 'a hard stop is not re-labeled as a watchdog timeout')
  assert.match(result.message, /hard stop/u)
  assert.deepEqual(harness.interrupts, [], 'the hard-stop path owns its own interrupt')
  assert.match(String(harness.reports[0]?.summary), /Hard stop cancelled Worker/u)
  assert.deepEqual(harness.executions, ['running', 'blocked'])
})

test('a non-done Worker execution never stops the whole run', async () => {
  for (const execution of ['blocked', 'needs-decision', 'failed']) {
    const fixture = createFixture(execution)
    const plan = {
      task: 'demo/01',
      goal: 'Build it.',
      acceptance: ['It is built.'],
      nonGoals: [],
      repos: [{ repo: 'repo-a', writablePaths: ['src/task-01.ts'] }],
      permissions: { tools: [], skills: [] },
    } as unknown as Parameters<typeof fixture.dispatch.handleDispatchResult>[3]

    await fixture.dispatch.handleDispatchResult('demo/01', dispatchResult(execution), false, plan)

    assert.equal(
      fixture.run.stop,
      undefined,
      `${execution} must leave the run stopping decision to the no-progressable-work check`,
    )
    assert.equal(fixture.run.integrationDue.has('demo/01'), false, 'a person-stage Ticket is not queued for integration')
    assert.equal(fixture.results.length, 1, 'the Ticket result is still recorded for the final report')
    assert.equal(fixture.results[0]?.taskId, 'demo/01')
    assert.equal(fixture.results[0]?.execution, execution)
    assert.match(
      fixture.results[0]?.message ?? '',
      new RegExp(`Task demo/01 ended ${execution}`, 'u'),
      'the settle message keeps reporting the Ticket and its reason',
    )
    assert.equal(fixture.appended.length, 1, 'the automatic Context record is still appended')
    assert.match(JSON.stringify(fixture.appended[0]), new RegExp(`stopped at execution ${execution}`, 'u'))
    assert.deepEqual(
      fixture.updated.map(item => item.patch.execution),
      [execution, execution],
      'the run record first sees the dispatch result and then the final execution state',
    )
  }
})

/** A minimal valid Task Packet plan for the dispatch guards. */
function planFor(): Parameters<ReturnType<typeof createWorkerDispatch>['beginDispatch']>[1] {
  return {
    task: 'demo/01',
    goal: 'Build it.',
    acceptance: ['It is built.'],
    nonGoals: [],
    repos: [{ repo: 'repo-a', writablePaths: ['src/task-01.ts'] }],
    permissions: {
      tools: [],
      skills: [],
      readBoundary: [],
      writeBoundary: [],
      whenToReportOrAsk: [],
    },
  } as unknown as Parameters<ReturnType<typeof createWorkerDispatch>['beginDispatch']>[1]
}

test('beginDispatch never queues a Ticket cancelled before dispatch', async () => {
  const fixture = createFixture('dropped', { ticket: { stage: 'ended', waitsFor: undefined } })

  await fixture.dispatch.beginDispatch('demo/01', planFor(), false)

  assert.equal(fixture.worktreeCalls.length, 0, 'the cancelled Task gets no worktree request')
  assert.equal(fixture.workerCalls.length, 0, 'the cancelled Task gets no Worker')
  assert.equal(fixture.run.stop, undefined, 'the run keeps going for the other Tickets')
  assert.match(fixture.run.warnings.join(' '), /was cancelled \(dropped\)/u)
  assert.equal(fixture.run.plans.has('demo/01'), false)
})

test('a queued worktree request that completes after cancellation never dispatches a Worker', async () => {
  const fixture = createFixture('blocked', {
    ticket: { blockedCause: 'prerequisite-dropped' },
  })
  const request = {
    id: 'queue-1',
    status: 'done',
    kind: 'integration',
    repo: 'repo-a',
    createdAt: '2026-12-22T00:00:00.000Z',
  } as unknown as Parameters<ReturnType<typeof createWorkerDispatch>['applyWorktreeRequest']>[0]

  await fixture.dispatch.applyWorktreeRequest(request, {
    requestId: 'queue-1',
    purpose: 'worktree',
    taskId: 'demo/01',
  })

  assert.equal(fixture.workerCalls.length, 0, 'no Worker is started for the invalidated dependent')
  assert.equal(fixture.run.stop, undefined)
  assert.match(fixture.run.warnings.join(' '), /was cancelled \(prerequisite-dropped\)/u)
})

test('a worktree request that completes after a run stop never dispatches a Worker', async () => {
  const fixture = createFixture('pending')
  fixture.run.plans.set('demo/01', planFor())
  fixture.run.stop = { reason: 'worker-timeout', taskId: 'demo/01', message: 'Worker timed out.' }
  const request = {
    id: 'queue-1',
    status: 'done',
    kind: 'worktree',
  } as unknown as Parameters<ReturnType<typeof createWorkerDispatch>['applyWorktreeRequest']>[0]

  await fixture.dispatch.applyWorktreeRequest(request, {
    requestId: 'queue-1',
    purpose: 'worktree',
    taskId: 'demo/01',
  })

  assert.equal(fixture.workerCalls.length, 0, 'a stopped run dispatches no new Worker for the finished worktree')
  assert.equal(fixture.run.stop.reason, 'worker-timeout', 'the observed stop reason is kept')
  assert.match(fixture.run.warnings.join(' '), /finished after the run stopped \(worker-timeout\)/u)
  assert.match(fixture.run.warnings.join(' '), /worktree, branch and scene are preserved/u)
})

test('a dispatch error caused by cancellation is recorded, not turned into a run stop', async () => {
  const fixture = createFixture('dropped', { ticket: { stage: 'ended', waitsFor: undefined } })
  const item = {
    taskId: 'demo/01',
    error: new Error('Task demo/01 was cancelled before its Worker dispatch'),
    plan: planFor(),
  }

  await fixture.dispatch.handleSettled(item)

  assert.equal(fixture.run.stop, undefined, 'the cancellation must not stop the run')
  assert.equal(fixture.results.length, 1)
  assert.equal(fixture.results[0]?.outcome, 'cancelled')
  assert.equal(fixture.results[0]?.execution, 'dropped')
  assert.match(fixture.results[0]?.message ?? '', /hard-stopped/u)
  assert.deepEqual(fixture.updated.at(-1)?.patch.lastOutcome, 'cancelled')
})

test('a hard-stopped running dependent is not integrated or retried', async () => {
  const fixture = createFixture('blocked', {
    ticket: { blockedCause: 'prerequisite-dropped' },
  })

  await fixture.dispatch.handleDispatchResult('demo/01', dispatchResult('blocked'), true, planFor())

  assert.equal(fixture.run.stop, undefined, 'one cancelled dependent does not stop the run')
  assert.equal(fixture.run.integrationDue.has('demo/01'), false, 'a cancelled dependent is never integrated')
  assert.equal(fixture.results[0]?.outcome, 'cancelled')
  assert.equal(fixture.results[0]?.execution, 'blocked')
  assert.match(fixture.results[0]?.message ?? '', /prerequisite-dropped/u)
  assert.deepEqual(fixture.updated.at(-1)?.patch.lastOutcome, 'cancelled')
})

test('all-skipped verification is not a verification pass for a Worker Report', () => {
  const base = {
    status: 'done',
    artifacts: [],
    verification: ['Playwright: 8 skipped / 0 passed'],
    unresolved: [],
    continuation: 'Ready for integration.',
  }
  const skipped = validateWorkerReport(base)
  assert.equal(skipped.ok, false, 'a done Report may not claim a verification pass from all-skipped evidence')
  if (!skipped.ok) {
    assert.match(skipped.reason, /all-skipped/i)
    assert.match(skipped.reason, /not a verification pass/i)
  }

  for (const verification of [
    ['pnpm test: 12 passed, 0 failed'],
    ['pnpm test: 2 failed, 0 passed'],
    ['pnpm test: 12 passed, 0 skipped'],
  ]) {
    const valid = validateWorkerReport({ ...base, verification })
    assert.equal(valid.ok, true, `real pass/fail evidence stays valid: ${verification.join(' ')}`)
  }

  const blocked = validateWorkerReport({
    ...base,
    status: 'blocked',
    continuation: 'Blocked: Playwright 8 skipped / 0 passed because no browser is installed.',
  })
  assert.equal(blocked.ok, true, 'a non-done Report may carry all-skipped evidence with its reason')
})

test('the Task Packet Delivery contract carries the all-skipped rule', () => {
  assert.ok(TASK_PACKET_REPORT_RULES.some(rule => (
    /8 skipped \/ 0 passed/.test(rule) && /not a verification pass/i.test(rule)
  )))
})

const EMBEDDED_REPORT = {
  status: 'done',
  artifacts: ['repo-a: src/task-01.ts'],
  verification: ['node --test: 5 passed'],
  unresolved: [],
  continuation: 'Ready for integration.',
}

function textOutput(text: string) {
  return [{ type: 'text' as const, text }]
}

test('a pure JSON Report is parsed exactly as before, with or without a code fence', () => {
  const json = JSON.stringify(EMBEDDED_REPORT)
  for (const text of [json, '```json\n' + json + '\n```', '```\n' + json + '\n```']) {
    const parsed = parseWorkerReportOutput(textOutput(text))
    assert.equal(parsed.ok, true, text)
    if (parsed.ok) assert.deepEqual(parsed.report, EMBEDDED_REPORT)
  }
})

test('a natural-language prefix before the Report is tolerated (07 "All checks" / "All accept" regressions)', () => {
  const json = JSON.stringify(EMBEDDED_REPORT)
  for (const text of [
    'All checks passed and the change is ready for integration.\n\n' + json,
    'All acceptance criteria are satisfied.\n\n' + json,
    'All checks passed.\n\n' + json + '\n\nLet me know if you need anything else.',
    'All accept.\n\n' + json + '\n',
  ]) {
    const parsed = parseWorkerReportOutput(textOutput(text))
    assert.equal(parsed.ok, true, text)
    if (parsed.ok) {
      assert.equal(parsed.report.status, 'done')
      assert.deepEqual(parsed.report.verification, EMBEDDED_REPORT.verification)
    }
  }
})

test('a Markdown-fenced Report surrounded by prose is extracted and validated', () => {
  const text = 'Here is the final Report.\n\n```json\n'
    + JSON.stringify(EMBEDDED_REPORT)
    + '\n```\n\nThat concludes the Task.'
  const parsed = parseWorkerReportOutput(textOutput(text))
  assert.equal(parsed.ok, true)
  if (parsed.ok) assert.deepEqual(parsed.report, EMBEDDED_REPORT)
})

test('several top-level JSON objects: the last one is the Report and nested objects are not candidates', () => {
  const earlier = { ...EMBEDDED_REPORT, continuation: 'Earlier draft.' }
  const last = { ...EMBEDDED_REPORT, continuation: 'Final Report.' }
  const text = 'Earlier draft: ' + JSON.stringify(earlier)
    + '\n\nExample config: {"a":{"b":1}}\n\nFinal answer:\n' + JSON.stringify(last)
  const parsed = parseWorkerReportOutput(textOutput(text))
  assert.equal(parsed.ok, true)
  if (parsed.ok) assert.equal(parsed.report.continuation, 'Final Report.')
})

test('the last top-level object is validated and an earlier valid Report is never substituted', () => {
  const parsed = parseWorkerReportOutput(textOutput(
    JSON.stringify(EMBEDDED_REPORT) + '\n\nTrailing note: {"note":"not a Report"}',
  ))
  assert.equal(parsed.ok, false)
  if (!parsed.ok) assert.match(parsed.reason, /unexpected field "note"/u)
})

test('braces inside JSON strings and nested objects do not break the extraction walk', () => {
  const report = {
    ...EMBEDDED_REPORT,
    artifacts: ['repo-a: src/{widget}.ts'],
    unresolved: ['A note with } and { braces.'],
  }
  const parsed = parseWorkerReportOutput(textOutput(
    'Note: {"example":{"nested":true}}\n\n' + JSON.stringify(report),
  ))
  assert.equal(parsed.ok, true)
  if (parsed.ok) assert.equal(parsed.report.artifacts[0], 'repo-a: src/{widget}.ts')
})

test('malformed, missing or empty JSON still fails with a readable reason', () => {
  const malformed = parseWorkerReportOutput(textOutput(
    'All checks passed.\n\n{"status":"done","artifacts":[',
  ))
  assert.equal(malformed.ok, false)
  if (!malformed.ok) assert.match(malformed.reason, /not valid JSON/u)

  const proseOnly = parseWorkerReportOutput(textOutput('The work is finished; trust me.'))
  assert.equal(proseOnly.ok, false)
  if (!proseOnly.ok) assert.match(proseOnly.reason, /not valid JSON/u)

  const empty = parseWorkerReportOutput([])
  assert.equal(empty.ok, false)
  if (!empty.ok) assert.match(empty.reason, /contains no Report JSON/u)
})

test('extraction does not relax the Report schema or the needs/status rules', () => {
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['invalid status', { ...EMBEDDED_REPORT, status: 'complete' }, /status must be one of/u],
    ['invalid needs value', { ...EMBEDDED_REPORT, needs: ['maybe'] }, /needs\[0\] must be one of/u],
    ['needs conflicting with done', { ...EMBEDDED_REPORT, needs: ['answer'] }, /conflicts with Report status/u],
    ['non-array verification', { ...EMBEDDED_REPORT, verification: 'all good' }, /verification must be an array/u],
    ['unexpected field', { ...EMBEDDED_REPORT, extra: true }, /unexpected field/u],
  ]
  for (const [label, value, reason] of cases) {
    const parsed = parseWorkerReportOutput(textOutput('Prose.\n\n' + JSON.stringify(value)))
    assert.equal(parsed.ok, false, label)
    if (!parsed.ok) assert.match(parsed.reason, reason, label)
  }
  const missing = { ...EMBEDDED_REPORT } as Record<string, unknown>
  delete missing.artifacts
  const parsed = parseWorkerReportOutput(textOutput('Prose.\n\n' + JSON.stringify(missing)))
  assert.equal(parsed.ok, false)
  if (!parsed.ok) assert.match(parsed.reason, /artifacts must be an array/u)
})

test('a prose-wrapped done Report without commits still fails the commit gate', async () => {
  const parsed = parseWorkerReportOutput(textOutput(
    'All checks passed.\n\n' + JSON.stringify(EMBEDDED_REPORT),
  ))
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.equal(parsed.report.commits, undefined, 'extraction never invents commit evidence')
  const gate = await verifyReportCommits({
    commits: parsed.report.commits ?? [],
    repos: [],
    runner: {
      run: async () => {
        throw new Error('an empty commit list is refused before any git command runs')
      },
    },
  })
  assert.equal(gate.ok, false)
  assert.match(gate.problems.join(' '), /the done Report lists no commits in commits/u)
})


const RECOVERY_PACKET = [
  '# Task Packet demo/01 — Build widget',
  '',
  '## Assigned resources',
  '- Mode: read-only Task',
  '- Working directory: /ws',
  '- Repositories: (none assigned)',
  '',
  '## Confirmed facts',
  '- Facts file: /ctx/01/facts.md',
  '- Cited records: (none cited)',
  '',
].join('\n')

function recoverySnapshot(finalText: string | undefined, inherited: unknown[] = []) {
  const events: unknown[] = [
    ...inherited,
    { type: 'user/message', data: { content: [{ type: 'text', text: RECOVERY_PACKET }] } },
  ]
  if (finalText !== undefined) {
    events.push({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: finalText }] }, stream: [] },
    })
  }
  return {
    session: { origin: 'subagent' },
    inheritedEventCount: inherited.length,
    events,
  }
}

test('worker-session recovery reads the Report from the final assistant message, not a tool call', async () => {
  const report = {
    status: 'done',
    artifacts: ['repo-a: src/widget.ts'],
    verification: ['pnpm test: 12 passed'],
    unresolved: [],
    continuation: 'Ready for integration.',
  }
  const inherited = [{
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: JSON.stringify({ ...report, artifacts: ['inherited'] }) }] }, stream: [] },
  }]
  const snapshot = recoverySnapshot(
    `${JSON.stringify(report)}\n`,
    inherited,
  )
  const evidence = await readWorkerSessionEvidence(
    { readSession: async () => snapshot } as never,
    'worker-1',
    'demo/01',
  )
  assert.equal(evidence.workerId, 'worker-1')
  assert.equal(evidence.packet.taskId, 'demo/01')
  assert.deepEqual(evidence.report, report)
})

test('worker-session recovery falls back to a legacy accepted structured_output Report', async () => {
  const report = {
    status: 'done',
    artifacts: ['repo-a: src/widget.ts'],
    verification: ['pnpm test: 12 passed'],
    unresolved: [],
    continuation: 'Ready for integration.',
  }
  const snapshot = {
    session: { origin: 'subagent' },
    inheritedEventCount: 0,
    events: [
      { type: 'user/message', data: { content: [{ type: 'text', text: RECOVERY_PACKET }] } },
      {
        type: 'tool/call',
        data: { name: 'structured_output', callId: 'legacy-call', arguments: JSON.stringify(report) },
      },
      { type: 'tool/result', data: { message: { toolCallId: 'legacy-call', isError: false } } },
      {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: 'Report submitted.' }] }, stream: [] },
      },
    ],
  }
  const evidence = await readWorkerSessionEvidence(
    { readSession: async () => snapshot } as never,
    'worker-1',
    'demo/01',
  )
  assert.deepEqual(evidence.report, report)
})

test('worker-session recovery reports invalid and missing final assistant Reports with the existing codes', async () => {
  const invalid = recoverySnapshot('The work is finished, but this is not JSON.')
  await assert.rejects(
    readWorkerSessionEvidence(
      { readSession: async () => invalid } as never,
      'worker-1',
      'demo/01',
    ),
    (error: unknown) => error instanceof Error
      && 'code' in error
      && (error as { code: string }).code === 'worker-report-invalid',
  )

  const missing = recoverySnapshot(undefined)
  await assert.rejects(
    readWorkerSessionEvidence(
      { readSession: async () => missing } as never,
      'worker-1',
      'demo/01',
    ),
    (error: unknown) => error instanceof Error
      && 'code' in error
      && (error as { code: string }).code === 'worker-report-missing',
  )
})
