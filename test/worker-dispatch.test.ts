import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TaskView } from '../src/task-operations.js'
import type { WorkspaceRunTaskResult } from '../src/workspace-run/contracts.js'
import type { WorkspaceRunExecution, RunStateHelpers } from '../src/workspace-run/run-state.js'
import { createWorkerDispatch } from '../src/workspace-run/worker-dispatch.js'
import type { WorkerDispatchResult } from '../src/worker-operations.js'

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
}

function createFixture(execution: string): DispatchFixture {
  const results: WorkspaceRunTaskResult[] = []
  const appended: unknown[] = []
  const updated: Array<{ taskId: string; patch: Record<string, unknown> }> = []
  const ticket = settledTicket(execution)
  const run = {
    rt: {
      ctx: { logger: { warn: () => {} } },
      taskPackets: { validate: async () => {} },
      workers: { dispatch: async () => dispatchResult(execution) },
      tasks: { read: async () => ({ workspace: '/tmp/workspace', feature: 'demo', task: ticket }) },
      integration: {},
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
    runControl: {},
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
  return { run, dispatch: createWorkerDispatch(run, helpers), results, appended, updated }
}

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
