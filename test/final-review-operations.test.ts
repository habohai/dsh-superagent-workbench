import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import {
  FinalReviewError,
  auxiliaryReviewPrompt,
  createFinalReviewOperations,
} from '../src/final-review-operations.js'
import type { FinalReviewFindingTaskInput } from '../src/final-review-operations.js'
import { deriveTaskPlanFromTicket } from '../src/scheduling-wake.js'
import type { FinalReviewRecord, FinalReviewState, FinalReviewStore } from '../src/final-review.js'
import { finalReviewStateKey } from '../src/final-review.js'
import type { ExternalIssueCloseOperations } from '../src/external-issue-operations.js'
import type { GitRunner } from '../src/git-runner.js'
import type { RunGrantRecord, RunGrantState, RunGrantStore } from '../src/run-grant.js'
import type {
  TaskAppendReportInput,
  TaskMutationResult,
  TaskOperations,
  TaskView,
} from '../src/task-operations.js'
import type { ExecutionEntry } from '../src/task-tickets.js'
import { REVIEWER_READ_ONLY_TOOLS } from '../src/worker-policy.js'
import type { WorkerPolicyRegistry } from '../src/worker-policy.js'
import { WORKBENCH_SUBAGENT_AGENT_PRESET } from '../src/orchestrator.js'
import type { WorkspaceOperations } from '../src/workspace-operations.js'
import type { WorkspaceRunRecord, WorkspaceRunState, WorkspaceRunStore } from '../src/workspace-run.js'
import { workspaceRunStateKey } from '../src/workspace-run.js'
import type { RetroLedger } from '../src/retro-ledger.js'
import { noReadyTasksStopMessage } from '../src/workspace-run/plan.js'
import {
  DELIVERY_SUMMARY_WAKE_FEATURE_PREFIX,
  DELIVERY_SUMMARY_WAKE_MARKER,
  DELIVERY_SUMMARY_WAKE_SOURCE_KIND,
  DeliverySummaryWakeStore,
  buildDeliverySummaryWakePrompt,
  createDeliverySummaryWake,
} from '../src/planning-wakeup.js'
import type { DeliverySummaryWakeTarget } from '../src/planning-wakeup.js'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { emptyDeliverySummaryState, upsertDeliverySummary } from '../src/delivery-notes.js'
import type { DeliverySummaryState, DeliverySummaryStore } from '../src/delivery-notes.js'
import type { SessionPromptRequest } from '@deepseek-ai/dsh-api-session-controller'

const PASS_SUMMARY = 'The completed Tasks match the spec and the repository standards; no findings.'

/** A complete finding-task draft: a review ticket missing any field is refused. */
function findingTask(
  title: string,
  overrides: Partial<FinalReviewFindingTaskInput> = {},
): FinalReviewFindingTaskInput {
  return {
    title,
    docsDomain: ['runs'],
    writeScope: ['src/example.ts'],
    acceptance: ['The finding is resolved and covered by a test.'],
    ...overrides,
  }
}

function task(overrides: Partial<TaskView> = {}): TaskView {
  const number = overrides.number ?? '01'
  return {
    id: `demo/${number}`,
    feature: 'demo',
    number,
    title: `Task ${number}`,
    file: `.scratch/demo/issues/${number}-task.md`,
    execution: 'done',
    worker: 'none',
    reportsSummary: 'none',
    blockedBy: 'None (can start immediately)',
    blockers: [],
    unresolvedBlockers: [],
    executionEntries: [],
    externals: [],
    eligibility: 'not-pending',
    ready: false,
    reasons: [],
    errors: [],
    stage: 'idle',
    ...overrides,
  }
}

function doneTask(number: string): TaskView {
  return task({
    number,
    execution: 'done',
    executionEntries: [{
      execution: 1,
      status: 'done',
      worker: 'none',
      reference: `integration:demo/${number}`,
    }],
  })
}

function draftTask(number: string): TaskView {
  return task({
    number,
    execution: 'draft',
    eligibility: 'not-pending',
    ready: false,
    reasons: ['execution is draft'],
  })
}

/** The retired generic finalisation wording that the closeout must not use. */
const OLD_FINALISATION_WORDING = /OK to finalise|explicit yes|after human approval|explicitly approves|explicitly says they are OK/i

/**
 * Assert one closeout `nextActions` entry states the marked explicit decision
 * question for finalising drafts: the tickets it lists, the two options, the
 * non-consent cases, the draft-only transition's separation from run
 * authorization, and the persistent-decision entry that stays separate.
 */
function assertMarkedFinalisationGuidance(action: string, ticketIds: readonly string[], label: string): void {
  assert.ok(action.includes('ask_user_question'), `${label}: names the native ask_user_question`)
  assert.ok(action.includes('[DL-DECISION]'), `${label}: names the canonical [DL-DECISION] marker`)
  assert.match(action, /accepted localized marker at the start of the header/, `${label}: accepts a localized marker`)
  for (const id of ticketIds) {
    assert.ok(action.includes(id), `${label}: lists the ticket ${id} to finalise`)
  }
  assert.ok(action.includes('「定稿」'), `${label}: offers the explicit 「定稿」 choice`)
  assert.ok(action.includes('「先放着」'), `${label}: offers the 「先放着」 choice`)
  assert.match(action, /Only after the human explicitly selects or answers 「定稿」/, `${label}: requires an explicit 「定稿」`)
  assert.match(action, /superagent_task action set_execution/, `${label}: names the set_execution transition`)
  assert.match(action, /state pending/, `${label}: moves the listed tickets to pending`)
  assert.match(
    action,
    /choosing 「先放着」, silence, a skip, an unanswered or timed-out question, or time passing is not consent/,
    `${label}: every non-consent case (leave-for-now, silence, skip, timeout, time passing) is named`,
  )
  assert.match(action, /stay draft/, `${label}: the tickets stay draft without an explicit 「定稿」`)
  assert.match(
    action,
    /Finalising only moves draft to pending and is separate from run authorization/,
    `${label}: finalising is only draft -> pending and separate from run authorization`,
  )
  assert.match(
    action,
    /never includes \/workspace-dispatch, a dispatch choice, or an authorization question/,
    `${label}: the finalisation question excludes dispatch and authorization`,
  )
  assert.match(
    action,
    /request_human_decision/,
    `${label}: persistent human decisions still use request_human_decision`,
  )
  assert.match(
    action,
    /existing Feishu authorization\/decision cards/,
    `${label}: persistent human decisions still use the existing cards`,
  )
  assert.match(action, /never through the finalisation question/, `${label}: persistent decisions stay out of the finalisation question`)
  assert.doesNotMatch(action, OLD_FINALISATION_WORDING, `${label}: the retired generic wording is gone`)
}

function cloneTask(entry: TaskView): TaskView {
  return {
    ...entry,
    blockers: [...entry.blockers],
    unresolvedBlockers: [...entry.unresolvedBlockers],
    executionEntries: [...entry.executionEntries],
    externals: [...entry.externals],
    reasons: [...entry.reasons],
    errors: [...entry.errors],
    ...(entry.needs === undefined ? {} : { needs: [...entry.needs] }),
  }
}

interface FakeTasks {
  operations: Pick<TaskOperations, 'list' | 'appendReport'>
  current: TaskView[]
}

function fakeTasks(initial: TaskView[], root: string): FakeTasks {
  const current = initial.map(cloneTask)
  const operations: Pick<TaskOperations, 'list' | 'appendReport'> = {
    async list() {
      return {
        workspace: root,
        feature: 'demo',
        tasks: current.map(cloneTask),
      }
    },
    async appendReport(input: TaskAppendReportInput): Promise<TaskMutationResult> {
      const target = current.find(entry => entry.id === input.task)
      if (target === undefined) throw new Error(`ticket ${input.task} not found`)
      const existing = target.executionEntries.find(entry => (
        entry.status === input.status
        && entry.worker === (input.worker ?? 'none')
        && (entry.summary ?? '') === (input.summary ?? '')
        && (entry.reference ?? '') === (input.reference ?? '')
      ))
      if (existing !== undefined) {
        return {
          workspace: root,
          feature: 'demo',
          task: target,
          changed: false,
          execution: existing.execution,
        }
      }
      const execution = target.executionEntries.reduce((max, entry) => Math.max(max, entry.execution), 0) + 1
      const entry: ExecutionEntry = {
        execution,
        status: input.status,
        worker: input.worker ?? 'none',
        ...(input.summary === undefined ? {} : { summary: input.summary }),
        ...(input.reference === undefined ? {} : { reference: input.reference }),
        ...(input.artifacts === undefined ? {} : { artifacts: input.artifacts }),
      }
      target.executionEntries = [...target.executionEntries, entry]
      return {
        workspace: root,
        feature: 'demo',
        task: target,
        changed: true,
        execution,
      }
    },
  }
  return { operations, current }
}

interface Harness {
  operations: ReturnType<typeof createFinalReviewOperations>
  tasks: FakeTasks
  root: string
  runState: WorkspaceRunState
  reviewState: FinalReviewState
  grantState: RunGrantState
  /** Every delivery-summary wake prompt the review write path delivered. */
  wakes: SessionPromptRequest[]
  /** The delivery-summary state the wake reads (a test may seed a record). */
  summaryState: DeliverySummaryState
}

async function harness(options: {
  tasks: TaskView[]
  run?: Partial<WorkspaceRunRecord>
  review?: FinalReviewRecord
  grant?: Partial<RunGrantRecord>
  retroLedger?: RetroLedger
  /** Create `.scratch/demo/spec.md` so the shared Workspace projection sees demo. */
  scratch?: boolean
  /** Seed the Domain Lead's written delivery summary before the review runs. */
  deliverySummary?: boolean
  /** Fake DSH `agentPresets` service; omit it for a preset-less Host. */
  agentPresets?: unknown
  /** Fake subagent runtime observing the auxiliary reviewer spawn spec. */
  subagents?: unknown
  /** Receives every read-only reviewer policy registration. */
  reviewerRegistrations?: Array<{ reviewerId: string; allowedTools: readonly string[] }>
}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'superagent-final-review-'))
  if (options.scratch === true) {
    await mkdir(join(root, '.scratch', 'demo'), { recursive: true })
    await writeFile(join(root, '.scratch', 'demo', 'spec.md'), '# demo\n', 'utf8')
  }
  const tasks = fakeTasks(options.tasks, root)
  const key = finalReviewStateKey(root, 'demo')
  const reviewState: FinalReviewState = { version: 1, reviews: {} }
  if (options.review !== undefined) {
    reviewState.reviews[key] = { ...options.review, workspace: root }
  }
  const runState: WorkspaceRunState = { version: 1, sessions: {}, leases: {}, runs: {} }
  runState.runs[workspaceRunStateKey(root, 'demo')] = {
    workspace: root,
    feature: 'demo',
    planningSessionId: 'main',
    owner: 'main',
    grantId: 'grant-1',
    status: 'waiting-review',
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    maxConcurrent: 1,
    tasks: {},
    ...options.run,
  }
  const grantState: RunGrantState = {
    version: 1,
    grants: {
      'grant-1': {
        id: 'grant-1',
        workspace: root,
        feature: 'demo',
        authorizedBy: 'main',
        orchestrator: 'main',
        issuedAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2099-01-01T00:00:00.000Z',
        status: 'started',
        ...options.grant,
      },
    },
  }
  const store = {
    async read() {
      return { version: 1 as const, reviews: { ...reviewState.reviews } }
    },
    async run<T>(mutate: (state: FinalReviewState) => Promise<T>): Promise<T> {
      return await mutate(reviewState)
    },
  } as unknown as FinalReviewStore
  const runStore = {
    async read() {
      return runState
    },
    async run<T>(mutate: (state: WorkspaceRunState) => Promise<T>): Promise<T> {
      return await mutate(runState)
    },
  } as unknown as WorkspaceRunStore
  const grants = {
    async run<T>(mutate: (state: RunGrantState) => Promise<T>): Promise<T> {
      return await mutate(grantState)
    },
  } as unknown as RunGrantStore
  const wakes: SessionPromptRequest[] = []
  const summaryState = emptyDeliverySummaryState()
  if (options.deliverySummary === true) {
    upsertDeliverySummary(summaryState, {
      workspace: root,
      feature: 'demo',
      title: 'The demo feature is delivered',
      summary: 'The demo feature now works end to end.',
      by: 'main',
    })
  }
  const operations = createFinalReviewOperations(
    {
      get: (name: string) => (name === 'agentPresets' ? options.agentPresets : undefined),
      logger: { warn() {} },
      ...(options.subagents === undefined ? {} : { subagents: options.subagents }),
    } as unknown as Context,
    {
      workspace: {
        async requireBoundMain() {
          return { workspace: { root } } as never
        },
      } as unknown as WorkspaceOperations,
      tasks: tasks.operations as unknown as TaskOperations,
      git: { async run() { return { stdout: '', stderr: '' } } } as unknown as GitRunner,
      policies: {
        registerReadOnlyReviewer(reviewerId: string, allowedTools: readonly string[]) {
          options.reviewerRegistrations?.push({ reviewerId, allowedTools })
        },
        discardReadOnlyReviewer() {},
      } as unknown as WorkerPolicyRegistry,
      store,
      runStore,
      grants,
      retro: {
        async read() {
          return options.retroLedger ?? { version: 1 as const, candidates: [] }
        },
      },
      externalIssues: {
        async close() {
          throw new Error('the review settlement tests never close external issues')
        },
      } as unknown as Pick<ExternalIssueCloseOperations, 'close'>,
      // The real delivery-summary wake over a temporary journal and a fake
      // prompt seam: a unit test can assert the exact message and its at-most-
      // once behaviour without touching the plugin data directory.
      deliveryWake: createDeliverySummaryWake({
        workspaces: {
          async list() {
            return { workspaces: [{ root, planningSessionId: 'main' }] }
          },
        },
        summaries: {
          async read() {
            return summaryState
          },
        },
        runtime: {
          // The unit harness models a cold Domain Lead: the wake falls back to
          // the ordinary queued prompt, whose request this test records.
          followup: () => false,
          async prompt(request) {
            wakes.push(request)
            return {}
          },
          warn() {},
        },
        store: new DeliverySummaryWakeStore(join(root, 'delivery-summary-wakes.json')),
      }),
    },
  )
  return { operations, tasks, root, runState, reviewState, grantState, wakes, summaryState }
}

function agent(): Agent {
  return { sessionId: 'test-main' } as unknown as Agent
}

function runOf(h: Harness): WorkspaceRunRecord {
  const run = h.runState.runs[workspaceRunStateKey(h.root, 'demo')]
  assert.ok(run, 'the test seeded a run record')
  return run
}

function earlierFindingsReview(
  reviewed: string[],
  findingTaskNumbers: string[],
): FinalReviewRecord {
  return {
    workspace: '',
    feature: 'demo',
    reviewer: 'code-review',
    reviewerKind: 'main-controller',
    verdict: 'findings',
    summary: 'The first overall review cycle recorded findings.',
    findings: ['The first overall review cycle recorded a finding.'],
    findingTaskIds: findingTaskNumbers.map(number => `demo/${number}`),
    reviewedTaskIds: reviewed.map(number => `demo/${number}`),
    cycle: 1,
    recordedAt: '2026-01-02T00:00:00.000Z',
    file: '.scratch/demo/reviews/code-review.md',
    referenceTaskId: `demo/${reviewed.at(-1) ?? '01'}`,
    requestFingerprint: 'earlier-findings-review',
  }
}

test('a pass review covering every current ticket settles a run left in needs-decision by findings', async () => {
  const h = await harness({
    tasks: [doneTask('01'), doneTask('02')],
    run: {
      status: 'needs-decision',
      stoppedAt: '2026-01-02T00:00:00.000Z',
      stopReason: 'review-findings',
      stopTaskId: 'demo/01',
      stopMessage: 'The earlier findings review left the run needs-decision.',
      updatedAt: '2026-01-02T00:00:00.000Z',
    },
    review: earlierFindingsReview(['01'], ['02']),
    grant: { status: 'revoked', revokedAt: '2026-01-02T00:00:00.000Z', revokedReason: 'review-findings' },
  })
  try {
    assert.equal(runOf(h).status, 'needs-decision')
    const result = await h.operations.record({
      agent: agent(),
      feature: 'demo',
      reviewer: 'code-review',
      verdict: 'pass',
      summary: PASS_SUMMARY,
      findings: [],
    })
    assert.equal(result.alreadyRecorded, false)
    assert.equal(result.review?.verdict, 'pass')
    assert.equal(result.review?.cycle, 2)
    assert.deepEqual([...result.review!.reviewedTaskIds].sort(), ['demo/01', 'demo/02'])

    const run = runOf(h)
    assert.equal(run.status, 'completed', 'the stale needs-decision run record is advanced')
    assert.equal(run.stopReason, undefined)
    assert.equal(run.stopTaskId, undefined)
    assert.equal(run.stopMessage, undefined)
    assert.equal(run.stoppedAt, undefined)
    assert.equal(run.grantId, 'grant-1')
    assert.notEqual(run.updatedAt, '2026-01-02T00:00:00.000Z')
    // The grant was already revoked at the earlier terminal needs-decision state.
    assert.equal(h.grantState.grants['grant-1']?.status, 'revoked')
    assert.equal(h.grantState.grants['grant-1']?.revokedReason, 'review-findings')
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('an idempotent retry of the pass record settles a needs-decision run that was left behind', async () => {
  const h = await harness({ tasks: [doneTask('01')] })
  try {
    const first = await h.operations.record({
      agent: agent(),
      feature: 'demo',
      reviewer: 'code-review',
      verdict: 'pass',
      summary: PASS_SUMMARY,
      findings: [],
    })
    assert.equal(first.review?.cycle, 1)
    assert.equal(runOf(h).status, 'completed')

    // Simulate a crash between writing the pass review and settling the run:
    // the pass record covers the current tickets, but the run is still
    // needs-decision from an earlier findings verdict.
    const run = runOf(h)
    run.status = 'needs-decision'
    run.stoppedAt = '2026-01-03T00:00:00.000Z'
    run.stopReason = 'review-findings'
    run.stopMessage = 'The earlier findings review left the run needs-decision.'

    const retry = await h.operations.record({
      agent: agent(),
      feature: 'demo',
      reviewer: 'code-review',
      verdict: 'pass',
      summary: PASS_SUMMARY,
      findings: [],
    })
    assert.equal(retry.alreadyRecorded, true)
    assert.equal(retry.changed, false)
    assert.equal(runOf(h).status, 'completed', 'the retry settles the stale run record')
    assert.equal(runOf(h).stopReason, undefined)
    assert.equal(runOf(h).stopMessage, undefined)
    assert.equal(runOf(h).stoppedAt, undefined)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('a pass review that does not cover every current ticket leaves a needs-decision run alone', async () => {
  const h = await harness({ tasks: [doneTask('01')] })
  try {
    const first = await h.operations.record({
      agent: agent(),
      feature: 'demo',
      reviewer: 'code-review',
      verdict: 'pass',
      summary: PASS_SUMMARY,
      findings: [],
    })
    assert.equal(first.review?.cycle, 1)
    assert.equal(runOf(h).status, 'completed')

    // Simulate a later, still-pending Task plus a stale pass record that only
    // covers the previous ticket set, with the run put back in needs-decision.
    h.tasks.current.push(task({ number: '02', execution: 'pending' }))
    const existing = h.reviewState.reviews[finalReviewStateKey(h.root, 'demo')]
    assert.ok(existing, 'the first pass review was recorded')
    existing.findingTaskIds = ['demo/02']
    const run = runOf(h)
    run.status = 'needs-decision'
    run.stoppedAt = '2026-01-03T00:00:00.000Z'
    run.stopReason = 'review-findings'
    run.stopMessage = 'A later review put the run back in needs-decision.'

    const repeat = await h.operations.record({
      agent: agent(),
      feature: 'demo',
      reviewer: 'code-review',
      verdict: 'pass',
      summary: PASS_SUMMARY,
      findings: [],
    })
    assert.equal(repeat.alreadyRecorded, true, 'the old pass record is the idempotent answer')
    assert.equal(repeat.changed, false)
    assert.equal(runOf(h).status, 'needs-decision', 'an uncovered pass never settles the run')
    assert.equal(runOf(h).stopReason, 'review-findings')
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('a findings review on a needs-decision run keeps needs-decision and its old stop message', async () => {
  const h = await harness({
    tasks: [doneTask('01'), doneTask('02')],
    run: {
      status: 'needs-decision',
      stoppedAt: '2026-01-02T00:00:00.000Z',
      stopReason: 'review-findings',
      stopMessage: 'The earlier findings review left the run needs-decision.',
      updatedAt: '2026-01-02T00:00:00.000Z',
    },
    review: earlierFindingsReview(['01'], ['02']),
    grant: { status: 'revoked', revokedAt: '2026-01-02T00:00:00.000Z', revokedReason: 'review-findings' },
  })
  try {
    const result = await h.operations.record({
      agent: agent(),
      feature: 'demo',
      reviewer: 'code-review',
      verdict: 'findings',
      summary: 'A later review still finds a problem.',
      findings: ['Another concrete finding.'],
      findingTasks: [findingTask('Resolve the next finding')],
    })
    assert.equal(result.review?.verdict, 'findings')
    assert.equal(result.review?.cycle, 2)
    assert.equal(result.createdTaskIds.length, 1, 'the findings review creates one follow-up Task')

    const run = runOf(h)
    assert.equal(run.status, 'needs-decision')
    assert.equal(run.stopReason, 'review-findings')
    assert.equal(run.stopMessage, 'The earlier findings review left the run needs-decision.')
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('the waiting-review path is unchanged: pass completes the run and revokes the grant', async () => {
  const h = await harness({ tasks: [doneTask('01')] })
  try {
    const result = await h.operations.record({
      agent: agent(),
      feature: 'demo',
      reviewer: 'code-review',
      verdict: 'pass',
      summary: PASS_SUMMARY,
      findings: [],
    })
    assert.equal(result.review?.verdict, 'pass')
    const run = runOf(h)
    assert.equal(run.status, 'completed')
    assert.equal(run.stopReason, undefined)
    assert.equal(h.grantState.grants['grant-1']?.status, 'revoked')
    assert.equal(h.grantState.grants['grant-1']?.revokedReason, 'completed')
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('the waiting-review path is unchanged: findings marks needs-decision and revokes the grant', async () => {
  const h = await harness({ tasks: [doneTask('01')] })
  try {
    const result = await h.operations.record({
      agent: agent(),
      feature: 'demo',
      reviewer: 'code-review',
      verdict: 'findings',
      summary: 'The overall review recorded findings.',
      findings: ['The header test is missing.'],
      findingTasks: [findingTask('Add the header test')],
    })
    assert.equal(result.review?.verdict, 'findings')
    const run = runOf(h)
    assert.equal(run.status, 'needs-decision')
    assert.equal(run.stopReason, 'review-findings')
    assert.ok(run.stopMessage?.includes(result.review!.file))
    assert.equal(h.grantState.grants['grant-1']?.status, 'revoked')
    assert.equal(h.grantState.grants['grant-1']?.revokedReason, 'review-findings')
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('a pass review converges a stopped verification-failed run and records the trace', async () => {
  const h = await harness({
    tasks: [doneTask('01'), doneTask('02')],
    run: {
      status: 'stopped',
      stoppedAt: '2026-01-02T00:00:00.000Z',
      stopReason: 'verification-failed',
      stopTaskId: 'demo/02',
      stopMessage: 'The post-integration verification failed for repository "repo-a".',
      updatedAt: '2026-01-02T00:00:00.000Z',
    },
    grant: { status: 'revoked', revokedAt: '2026-01-02T00:00:00.000Z', revokedReason: 'verification-failed' },
  })
  try {
    const result = await h.operations.record({
      agent: agent(),
      feature: 'demo',
      reviewer: 'code-review',
      verdict: 'pass',
      summary: PASS_SUMMARY,
      findings: [],
    })
    assert.equal(result.review?.verdict, 'pass')
    assert.equal(result.review?.cycle, 1)

    const run = runOf(h)
    assert.equal(run.status, 'completed', 'the stale stopped run record is converged')
    assert.equal(run.stopReason, undefined)
    assert.equal(run.stopTaskId, undefined)
    assert.equal(run.stopMessage, undefined)
    assert.equal(run.stoppedAt, undefined)
    assert.notEqual(run.updatedAt, '2026-01-02T00:00:00.000Z')
    const convergence = run.convergence
    assert.ok(convergence, 'the converged record carries its trace')
    assert.equal(convergence.by, 'review-pass')
    assert.equal(convergence.convergedAt, run.updatedAt)
    assert.equal(convergence.reviewCycle, 1)
    assert.equal(convergence.reviewFile, result.review!.file)
    assert.equal(convergence.previousStatus, 'stopped')
    assert.equal(convergence.previousStopReason, 'verification-failed')
    assert.equal(convergence.previousStopTaskId, 'demo/02')
    assert.equal(convergence.previousStoppedAt, '2026-01-02T00:00:00.000Z')
    assert.equal(convergence.previousStopMessage, 'The post-integration verification failed for repository "repo-a".')
    assert.match(convergence.reason, /overall review pass for cycle 1/u)
    assert.match(convergence.reason, /verification-failed/u)
    assert.ok(convergence.reason.includes(result.review!.file), 'the trace names the review file')
    // The earlier terminal state already revoked the grant; converging keeps it.
    assert.equal(h.grantState.grants['grant-1']?.status, 'revoked')
    assert.equal(h.grantState.grants['grant-1']?.revokedReason, 'verification-failed')

    // The closeout no longer lists the covered failure as unresolved and it
    // surfaces the trace instead.
    assert.equal(result.closeout.unresolved.some(item => /Last run stopped/u.test(item)), false)
    assert.match(result.closeout.message, /converged to completed by the overall review pass in cycle 1/u)
    assert.match(result.closeout.message, /previous stopped: verification-failed/u)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('a pass review converges a stopped dispatch-failed run', async () => {
  const h = await harness({
    tasks: [doneTask('01')],
    run: {
      status: 'stopped',
      stoppedAt: '2026-01-02T00:00:00.000Z',
      stopReason: 'dispatch-failed',
      stopTaskId: 'demo/01',
      stopMessage: 'The requirement worktree is not clean.',
    },
    grant: { status: 'revoked', revokedAt: '2026-01-02T00:00:00.000Z', revokedReason: 'dispatch-failed' },
  })
  try {
    await h.operations.record({
      agent: agent(),
      feature: 'demo',
      reviewer: 'code-review',
      verdict: 'pass',
      summary: PASS_SUMMARY,
      findings: [],
    })
    const run = runOf(h)
    assert.equal(run.status, 'completed')
    assert.equal(run.convergence?.previousStopReason, 'dispatch-failed')
    assert.equal(run.convergence?.previousStopTaskId, 'demo/01')
    assert.equal(run.convergence?.previousStopMessage, 'The requirement worktree is not clean.')
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('a findings review never converges a stopped verification-failed run', async () => {
  const h = await harness({
    tasks: [doneTask('01')],
    run: {
      status: 'stopped',
      stoppedAt: '2026-01-02T00:00:00.000Z',
      stopReason: 'verification-failed',
      stopTaskId: 'demo/01',
      stopMessage: 'The earlier verification failed.',
    },
    grant: { status: 'revoked', revokedAt: '2026-01-02T00:00:00.000Z', revokedReason: 'verification-failed' },
  })
  try {
    const result = await h.operations.record({
      agent: agent(),
      feature: 'demo',
      reviewer: 'code-review',
      verdict: 'findings',
      summary: 'The review still finds a gap.',
      findings: ['The header test is missing.'],
      findingTasks: [findingTask('Add the header test')],
    })
    assert.equal(result.review?.verdict, 'findings')
    const run = runOf(h)
    assert.equal(run.status, 'stopped', 'a findings verdict does not converge the run')
    assert.equal(run.stopReason, 'verification-failed')
    assert.equal(run.stopMessage, 'The earlier verification failed.')
    assert.equal(run.stoppedAt, '2026-01-02T00:00:00.000Z')
    assert.equal(run.convergence, undefined)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('a pass review leaves a person-initiated stop alone', async () => {
  const h = await harness({
    tasks: [doneTask('01')],
    run: {
      status: 'stopped',
      stoppedAt: '2026-01-02T00:00:00.000Z',
      stopReason: 'hard-stop',
      stopMessage: 'A person hard-stopped this run.',
    },
    grant: { status: 'revoked', revokedAt: '2026-01-02T00:00:00.000Z', revokedReason: 'hard-stop' },
  })
  try {
    await h.operations.record({
      agent: agent(),
      feature: 'demo',
      reviewer: 'code-review',
      verdict: 'pass',
      summary: PASS_SUMMARY,
      findings: [],
    })
    const run = runOf(h)
    assert.equal(run.status, 'stopped', 'a human stop is not reinterpreted by a review pass')
    assert.equal(run.stopReason, 'hard-stop')
    assert.equal(run.convergence, undefined)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('the status path converges a stale failure covered by an already recorded pass', async () => {
  const pass: FinalReviewRecord = {
    workspace: '',
    feature: 'demo',
    reviewer: 'code-review',
    reviewerKind: 'main-controller',
    verdict: 'pass',
    summary: PASS_SUMMARY,
    findings: [],
    findingTaskIds: [],
    reviewedTaskIds: ['demo/01'],
    cycle: 1,
    recordedAt: '2026-01-02T00:00:00.000Z',
    file: '.scratch/demo/reviews/code-review.md',
    referenceTaskId: 'demo/01',
    requestFingerprint: 'earlier-pass-review',
  }
  const h = await harness({
    tasks: [doneTask('01')],
    run: {
      status: 'stopped',
      stoppedAt: '2026-01-02T00:00:00.000Z',
      stopReason: 'verification-failed',
      stopTaskId: 'demo/01',
      stopMessage: 'The earlier verification failed.',
    },
    review: pass,
    grant: { status: 'revoked', revokedAt: '2026-01-02T00:00:00.000Z', revokedReason: 'verification-failed' },
  })
  try {
    const result = await h.operations.status({ agent: agent(), feature: 'demo' })
    assert.equal(result.review?.verdict, 'pass')
    assert.equal(
      result.closeout.unresolved.some(item => /Last run stopped/u.test(item)),
      false,
      'a pass recorded before this rule existed must not keep a false Unresolved',
    )
    const run = runOf(h)
    assert.equal(run.status, 'completed', 'the closeout read path converges the stale record')
    assert.equal(run.convergence?.reviewCycle, 1)
    assert.equal(run.convergence?.previousStopReason, 'verification-failed')
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('the status path leaves a stale failure the recorded findings review does not cover', async () => {
  const findings = earlierFindingsReview(['01'], [])
  const h = await harness({
    tasks: [doneTask('01')],
    run: {
      status: 'stopped',
      stoppedAt: '2026-01-02T00:00:00.000Z',
      stopReason: 'verification-failed',
      stopMessage: 'The earlier verification failed.',
    },
    review: findings,
    grant: { status: 'revoked', revokedAt: '2026-01-02T00:00:00.000Z', revokedReason: 'verification-failed' },
  })
  try {
    const result = await h.operations.status({ agent: agent(), feature: 'demo' })
    assert.equal(result.review?.verdict, 'findings')
    assert.equal(
      result.closeout.unresolved.some(item => /Last run stopped/u.test(item)),
      true,
      'a findings review never hides the stopped run',
    )
    const run = runOf(h)
    assert.equal(run.status, 'stopped')
    assert.equal(run.stopReason, 'verification-failed')
    assert.equal(run.convergence, undefined)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('a pass review covers the finalised Task set and lists the excluded draft with its number', async () => {
  const h = await harness({
    tasks: [
      doneTask('01'),
      doneTask('02'),
      doneTask('03'),
      doneTask('04'),
      doneTask('05'),
      draftTask('06'),
    ],
  })
  try {
    const result = await h.operations.record({
      agent: agent(),
      feature: 'demo',
      reviewer: 'code-review',
      verdict: 'pass',
      summary: PASS_SUMMARY,
      findings: [],
    })
    assert.equal(result.alreadyRecorded, false)
    assert.equal(result.review?.verdict, 'pass')
    assert.deepEqual(
      [...result.review!.reviewedTaskIds].sort(),
      ['demo/01', 'demo/02', 'demo/03', 'demo/04', 'demo/05'],
      'the review covers the finalised Task set, not the draft',
    )
    assert.equal(result.allDone, true)
    assert.deepEqual([...result.unfinishedTaskIds], [], 'a draft is not an unfinished Task')
    assert.deepEqual([...result.unfinalisedTaskIds], ['demo/06'])
    assert.equal(result.tasks.find(entry => entry.id === 'demo/06')?.finalised, false)

    assert.deepEqual(result.closeout.excludedDrafts.map(draft => draft.number), ['06'])
    assert.equal(result.closeout.excludedDrafts[0]?.id, 'demo/06')
    assert.match(result.closeout.message, /Excluded draft Tasks \(1;/)
    assert.match(
      result.closeout.message,
      /demo\/06 \(06\) — Task 06: draft; did not take part in this review\./,
      'the closeout names the draft number and says it took no part',
    )
    const draftGuidance = result.closeout.nextActions.find(action => action.includes('Finalise the draft Tasks (demo/06)'))
    assert.ok(draftGuidance, 'the closeout keeps the draft as an explicit next action')
    assertMarkedFinalisationGuidance(draftGuidance, ['demo/06'], 'leftover draft beside a recorded pass')
    for (const action of result.closeout.nextActions) {
      assert.doesNotMatch(action, OLD_FINALISATION_WORDING, 'no closeout next action uses the retired generic finalisation wording')
    }
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('a pending draft beside an unfinished finalised Task gets the marked explicit decision guidance', async () => {
  const h = await harness({
    tasks: [
      task({ number: '01', execution: 'pending', eligibility: 'ready', ready: true }),
      draftTask('02'),
    ],
  })
  try {
    const status = await h.operations.status({ agent: agent(), feature: 'demo' })
    assert.equal(status.allDone, false)
    assert.equal(status.reviewable, false)
    assert.deepEqual([...status.unfinalisedTaskIds], ['demo/02'])
    const draftGuidance = status.closeout.nextActions.find(action => action.includes('Finalise the draft Tasks (demo/02)'))
    assert.ok(draftGuidance, 'the pending draft is an explicit next action even while other work is unfinished')
    assertMarkedFinalisationGuidance(draftGuidance, ['demo/02'], 'pending draft beside unfinished work')
    for (const action of status.closeout.nextActions) {
      assert.doesNotMatch(action, OLD_FINALISATION_WORDING, 'no closeout next action uses the retired generic finalisation wording')
    }
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('review-generated finding Tasks that are still draft get the marked explicit decision guidance', async () => {
  const h = await harness({
    tasks: [doneTask('01'), draftTask('02'), draftTask('03')],
    review: earlierFindingsReview(['01'], ['02', '03']),
  })
  try {
    const status = await h.operations.status({ agent: agent(), feature: 'demo' })
    assert.equal(status.review?.verdict, 'findings')
    assert.equal(status.reviewStale, false)
    assert.equal(status.allDone, true, 'the finalised Task set is still done and integrated')
    assert.deepEqual([...status.unfinalisedTaskIds], ['demo/02', 'demo/03'])

    const findingGuidance = status.closeout.nextActions.find(action => action.includes('The new finding Tasks (demo/02, demo/03)'))
    assert.ok(findingGuidance, 'the findings closeout keeps the finding Tasks as an explicit finalisation action')
    assertMarkedFinalisationGuidance(findingGuidance, ['demo/02', 'demo/03'], 'finding Tasks still draft')
    assert.match(
      findingGuidance,
      /start as drafts and stay draft until the human explicitly selects or answers 「定稿」/,
      'the finding Tasks stay draft until an explicit 「定稿」',
    )
    assert.match(findingGuidance, /record the next overall review cycle before the final PR\/merge/)
    const findingDraftGuidance = status.closeout.nextActions.find(action => action.includes('Finalise the draft Tasks (demo/02, demo/03)'))
    assert.ok(findingDraftGuidance, 'the same drafts are listed by the general draft next action')
    assertMarkedFinalisationGuidance(findingDraftGuidance, ['demo/02', 'demo/03'], 'draft finding Tasks listed as drafts')
    for (const action of status.closeout.nextActions) {
      assert.doesNotMatch(action, OLD_FINALISATION_WORDING, 'no findings closeout next action uses the retired generic wording')
    }
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('an all-draft feature is refused with no finalised Task tickets, not unfinished Tasks', async () => {
  const h = await harness({ tasks: [draftTask('01'), draftTask('02')] })
  try {
    const status = await h.operations.status({ agent: agent(), feature: 'demo' })
    assert.equal(status.allDone, false)
    assert.equal(status.reviewable, false)
    assert.deepEqual([...status.unfinishedTaskIds], [])
    assert.deepEqual([...status.unfinalisedTaskIds], ['demo/01', 'demo/02'])
    assert.match(status.message, /no finalised Task tickets/)
    assert.doesNotMatch(status.message, /Not done:/, 'nothing is reported as an unfinished Task')
    assert.match(status.message, /Excluded draft Tasks \(2;/)
    const allDraftGuidance = status.closeout.nextActions.find(action => action.includes('Finalise at least one draft'))
    assert.ok(allDraftGuidance, 'the all-draft closeout tells the Domain Lead how to finalise at least one draft')
    assertMarkedFinalisationGuidance(allDraftGuidance, ['demo/01', 'demo/02'], 'all-draft closeout')
    for (const action of status.closeout.nextActions) {
      assert.doesNotMatch(action, OLD_FINALISATION_WORDING, 'no all-draft closeout next action uses the retired generic wording')
    }

    await assert.rejects(
      h.operations.record({
        agent: agent(),
        feature: 'demo',
        reviewer: 'code-review',
        verdict: 'pass',
        summary: PASS_SUMMARY,
        findings: [],
      }),
      (error: unknown) => {
        assert.ok(error instanceof FinalReviewError)
        assert.equal(error.code, 'no-finalised-tasks')
        assert.match(error.message, /no finalised Task tickets/)
        assert.doesNotMatch(error.message, /Not done:/, 'the reason is unfinalised, not unfinished')
        assertMarkedFinalisationGuidance(error.message, ['demo/01', 'demo/02'], 'no-finalised-tasks review refusal')
        assert.deepEqual(error.details.draftTaskIds, ['demo/01', 'demo/02'])
        return true
      },
    )
    assert.deepEqual(h.reviewState.reviews, {}, 'the refused review records nothing')
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('status separates unfinished finalised Tasks from unfinalised drafts', async () => {
  const h = await harness({
    tasks: [
      doneTask('01'),
      task({ number: '02', execution: 'pending', eligibility: 'ready', ready: true }),
      draftTask('03'),
    ],
  })
  try {
    const status = await h.operations.status({ agent: agent(), feature: 'demo' })
    assert.equal(status.allDone, false)
    assert.equal(status.reviewable, false)
    assert.deepEqual([...status.unfinishedTaskIds], ['demo/02'])
    assert.deepEqual([...status.unfinalisedTaskIds], ['demo/03'])
    assert.equal(status.tasks.find(entry => entry.id === 'demo/02')?.finalised, true)
    assert.equal(status.tasks.find(entry => entry.id === 'demo/03')?.finalised, false)
    assert.match(status.closeout.message, /demo\/02 \(Task 02\) is pending;/)
    assert.match(status.closeout.message, /demo\/03 \(03\) — Task 03: draft; did not take part in this review\./)
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('a dropped ticket is a human cancellation and does not block the overall review', async () => {
  const h = await harness({
    tasks: [
      doneTask('01'),
      task({ number: '02', execution: 'dropped', eligibility: 'not-pending', ready: false }),
    ],
  })
  try {
    const status = await h.operations.status({ agent: agent(), feature: 'demo' })
    assert.equal(status.reviewable, true, 'a dropped ticket does not keep the review gate closed')
    assert.deepEqual([...status.unfinishedTaskIds], [], 'a dropped ticket is not unfinished work')
    const result = await h.operations.record({
      agent: agent(),
      feature: 'demo',
      reviewer: 'code-review',
      verdict: 'pass',
      summary: PASS_SUMMARY,
      findings: [],
    })
    assert.equal(result.review?.verdict, 'pass')
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('draft -> pending immediately rejoins the review gate and the next pass covers it', async () => {
  const h = await harness({ tasks: [doneTask('01'), draftTask('02')] })
  try {
    const first = await h.operations.record({
      agent: agent(),
      feature: 'demo',
      reviewer: 'code-review',
      verdict: 'pass',
      summary: PASS_SUMMARY,
      findings: [],
    })
    assert.deepEqual([...first.review!.reviewedTaskIds], ['demo/01'])
    assert.equal(first.allDone, true)

    // Simulate the Domain Lead's set_execution draft -> pending on the ticket.
    const draft = h.tasks.current.find(entry => entry.id === 'demo/02')!
    draft.execution = 'pending'
    draft.eligibility = 'ready'
    draft.ready = true

    const pending = await h.operations.status({ agent: agent(), feature: 'demo' })
    assert.equal(pending.allDone, false, 'the finalised set is no longer all done')
    assert.equal(pending.reviewStale, true, 'the old pass no longer covers the current Task set')
    assert.equal(pending.reviewable, false)
    assert.deepEqual([...pending.unfinishedTaskIds], ['demo/02'])
    assert.deepEqual([...pending.unfinalisedTaskIds], [], 'the ticket is finalised now')

    // Finish and integrate the newly finalised Task: a fresh review cycle is
    // allowed and covers both finalised tickets.
    draft.execution = 'done'
    draft.ready = false
    draft.executionEntries = [{
      execution: 1,
      status: 'done',
      worker: 'none',
      reference: 'integration:demo/02',
    }]
    const ready = await h.operations.status({ agent: agent(), feature: 'demo' })
    assert.equal(ready.reviewable, true)
    assert.equal(ready.reviewStale, true)

    const second = await h.operations.record({
      agent: agent(),
      feature: 'demo',
      reviewer: 'code-review',
      verdict: 'pass',
      summary: 'The newly finalised Task is covered by the second review cycle.',
      findings: [],
    })
    assert.equal(second.review?.cycle, 2)
    assert.deepEqual([...second.review!.reviewedTaskIds].sort(), ['demo/01', 'demo/02'])
    assert.equal(second.allDone, true)
    assert.equal(second.reviewStale, false)
    assert.deepEqual(second.closeout.excludedDrafts, [], 'nothing is excluded any more')
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('a review-generated finding ticket carries Docs domain, write scope and acceptance, and its Task Packet covers the files', async () => {
  const h = await harness({ tasks: [doneTask('01')] })
  try {
    const writeScope = ['src/run-activity.ts', 'src/client/run-activity.tsx', 'test/client-run-activity.test.ts']
    const acceptance = [
      'Non-terminal tickets sort before done or dropped tickets.',
      'The client list uses the same ordering.',
    ]
    const result = await h.operations.record({
      agent: agent(),
      feature: 'demo',
      reviewer: 'code-review',
      verdict: 'findings',
      summary: 'The ordering fix is incomplete.',
      findings: ['The run activity ordering is wrong in the client component.'],
      findingTasks: [{
        title: 'Fix the run activity ordering',
        whatToBuild: 'Sort tickets in both the reader and the client component.',
        docsDomain: ['client', 'runs'],
        writeScope,
        acceptance,
      }],
    })
    assert.deepEqual(result.createdTaskIds, ['demo/01'])
    const ticketPath = join(h.root, '.scratch', 'demo', 'issues', '01-fix-the-run-activity-ordering.md')
    const content = await readFile(ticketPath, 'utf8')
    assert.match(content, /^\*\*Docs domain:\*\* client, runs$/m)
    assert.match(
      content,
      /^\*\*写范围：\*\* `src\/run-activity\.ts`、`src\/client\/run-activity\.tsx`、`test\/client-run-activity\.test\.ts`$/m,
    )
    assert.match(content, /^## 验收$/m)
    for (const criterion of acceptance) assert.ok(content.includes(`- [ ] ${criterion}`))

    const derived = deriveTaskPlanFromTicket({
      feature: 'demo',
      taskId: 'demo/01',
      title: 'Fix the run activity ordering',
      content,
      repoSlots: ['dsh-superagent-workbench'],
    })
    assert.equal(derived.kind, 'plan', 'the review-generated ticket derives a complete Task Packet')
    if (derived.kind !== 'plan') return
    assert.deepEqual(derived.plan.acceptance, acceptance)
    assert.deepEqual(derived.plan.repos[0]?.writablePaths, [...writeScope].sort())
    assert.ok(
      derived.plan.repos[0]?.writablePaths.includes('src/client/run-activity.tsx'),
      'the derived writablePaths cover every file the ticket mentions',
    )
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('a findings review hints at an unfinished regression/acceptance ticket that does not depend on the new finding Task yet', async () => {
  const h = await harness({
    tasks: [
      doneTask('01'),
      task({
        number: '12',
        title: '回归与验收',
        execution: 'draft',
        eligibility: 'not-pending',
        ready: false,
        reasons: ['execution is draft'],
      }),
    ],
  })
  try {
    // Force the next finding ticket number to 02 so it does not collide with
    // the seeded done Task 01 in the fake Task list.
    await mkdir(join(h.root, '.scratch', 'demo', 'issues'), { recursive: true })
    await writeFile(join(h.root, '.scratch', 'demo', 'issues', '01-done.md'), '# 01: done\n', 'utf8')
    const result = await h.operations.record({
      agent: agent(),
      feature: 'demo',
      reviewer: 'code-review',
      verdict: 'findings',
      summary: 'A finding needs a follow-up Task.',
      findings: ['The header validation is missing.'],
      findingTasks: [findingTask('Add the header test')],
    })
    assert.deepEqual(result.createdTaskIds, ['demo/02'])
    assert.equal(result.lateDependencyHints?.length, 1,
      'the new finding Task gets a late-dependency reminder')
    const hint = result.lateDependencyHints![0]!
    assert.equal(hint.newTicket, 'demo/02')
    assert.deepEqual(hint.candidates.map(candidate => candidate.id), ['demo/12'])
    assert.equal(hint.candidates[0]!.execution, 'draft')
    assert.match(hint.hint, /demo\/12/)
    assert.match(hint.hint, /demo\/02/)
    assert.match(hint.hint, /Blocked by/)
    assert.ok(result.message.includes(hint.hint), 'the reminder is part of the record message')
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('a findings review does not hint when the candidate already depends on the new finding Task, is done, or has an ordinary title', async () => {
  const candidate = (overrides: Partial<TaskView>): TaskView => task({
    number: '12',
    title: '回归与验收',
    execution: 'draft',
    eligibility: 'not-pending',
    ready: false,
    reasons: ['execution is draft'],
    ...overrides,
  })
  const cases: Array<{ label: string; tasks: TaskView[] }> = [
    {
      label: 'already-dependent',
      tasks: [
        doneTask('01'),
        candidate({
          blockedBy: '02',
          blockers: [{ raw: '02', resolved: true, taskId: 'demo/02' }],
        }),
      ],
    },
    {
      label: 'done',
      tasks: [doneTask('01'), { ...doneTask('12'), title: '回归与验收' }],
    },
    {
      label: 'ordinary-title',
      tasks: [doneTask('01'), candidate({ title: 'Ordinary follow-up' })],
    },
  ]
  for (const testCase of cases) {
    const h = await harness({ tasks: testCase.tasks })
    try {
      await mkdir(join(h.root, '.scratch', 'demo', 'issues'), { recursive: true })
      await writeFile(join(h.root, '.scratch', 'demo', 'issues', '01-done.md'), '# 01: done\n', 'utf8')
      const result = await h.operations.record({
        agent: agent(),
        feature: 'demo',
        reviewer: 'code-review',
        verdict: 'findings',
        summary: 'A finding needs a follow-up Task.',
        findings: ['The header validation is missing.'],
        findingTasks: [findingTask('Add the header test')],
      })
      assert.deepEqual(result.createdTaskIds, ['demo/02'], testCase.label)
      assert.deepEqual(result.lateDependencyHints, [], `${testCase.label}: no candidate, no hint`)
      assert.equal(result.message.includes('Late-dependency'), false, testCase.label)
    } finally {
      await rm(h.root, { recursive: true, force: true })
    }
  }
})

test('a findingTask missing Docs domain, write scope or acceptance is refused before any ticket is written', async () => {
  const complete = {
    title: 'Complete the finding',
    whatToBuild: 'Fix the finding.',
    docsDomain: ['runs'],
    writeScope: ['src/widget.ts'],
    acceptance: ['The finding is fixed and covered by a test.'],
  }
  const omissions: Array<[keyof typeof complete, Record<string, unknown>]> = [
    ['docsDomain', { ...complete, docsDomain: undefined }],
    ['writeScope', { ...complete, writeScope: undefined }],
    ['acceptance', { ...complete, acceptance: undefined }],
    ['docsDomain', { ...complete, docsDomain: [] }],
    ['writeScope', { ...complete, writeScope: [] }],
    ['acceptance', { ...complete, acceptance: [] }],
  ]
  for (const [field, draft] of omissions) {
    const h = await harness({ tasks: [doneTask('01')] })
    try {
      await assert.rejects(
        h.operations.record({
          agent: agent(),
          feature: 'demo',
          reviewer: 'code-review',
          verdict: 'findings',
          summary: 'A review finding needs a follow-up Task.',
          findings: ['The header validation is missing.'],
          findingTasks: [draft as unknown as FinalReviewFindingTaskInput],
        }),
        (error: unknown) => {
          assert.ok(error instanceof FinalReviewError)
          assert.equal(error.code, 'invalid-finding-task')
          assert.match(error.message, new RegExp(field))
          assert.match(error.message, /required|non-empty/)
          return true
        },
      )
      assert.deepEqual(h.reviewState.reviews, {}, 'the refused review records nothing')
      await assert.rejects(readdir(join(h.root, '.scratch', 'demo', 'issues')),
        'no ticket is written for a refused findingTask')
    } finally {
      await rm(h.root, { recursive: true, force: true })
    }
  }

  const malformed: Array<[string, Record<string, unknown>, RegExp]> = [
    ['docsDomain', { ...complete, docsDomain: ['unknown-domain'] }, /unknown domain/],
    ['writeScope', { ...complete, writeScope: ['README.md'] }, /repository-relative path/],
    ['writeScope', { ...complete, writeScope: ['../outside.ts'] }, /repository-relative path/],
    ['writeScope', { ...complete, writeScope: ['src/*.ts'] }, /repository-relative path/],
    ['acceptance', { ...complete, acceptance: ['   '] }, /non-empty/],
  ]
  for (const [field, draft, reason] of malformed) {
    const h = await harness({ tasks: [doneTask('01')] })
    try {
      await assert.rejects(
        h.operations.record({
          agent: agent(),
          feature: 'demo',
          reviewer: 'code-review',
          verdict: 'findings',
          summary: 'A review finding needs a follow-up Task.',
          findings: ['The header validation is missing.'],
          findingTasks: [draft as unknown as FinalReviewFindingTaskInput],
        }),
        (error: unknown) => {
          assert.ok(error instanceof FinalReviewError)
          assert.equal(error.code, 'invalid-finding-task')
          assert.match(error.message, new RegExp(field))
          assert.match(error.message, reason)
          return true
        },
      )
      assert.deepEqual(h.reviewState.reviews, {}, 'the refused review records nothing')
    } finally {
      await rm(h.root, { recursive: true, force: true })
    }
  }
})

test('the no-ready-tasks stop message does not call a dropped ticket unfinished', () => {
  const message = noReadyTasksStopMessage([
    doneTask('01'),
    task({ number: '02', execution: 'dropped', eligibility: 'not-pending', ready: false }),
  ])
  assert.doesNotMatch(message, /unfinished Tasks exist/)
  assert.doesNotMatch(message, /demo\/02 \(dropped\)/)
})

test('the no-ready-tasks stop message names the draft count and set_execution next step', () => {
  const unfinishedAndDraft = noReadyTasksStopMessage([
    task({ number: '01', execution: 'blocked' }),
    draftTask('02'),
  ])
  assert.match(unfinishedAndDraft, /No ready Task remains, but unfinished Tasks exist: demo\/01 \(blocked\)\./)
  assert.match(unfinishedAndDraft, /There is 1 draft \(unfinalised\) Task\(s\): demo\/02 \(draft\)\./)
  assert.match(unfinishedAndDraft, /superagent_task action set_execution and state pending/)
  assert.match(unfinishedAndDraft, /The scene is preserved\.$/)

  const onlyDraft = noReadyTasksStopMessage([draftTask('03'), draftTask('04')])
  assert.doesNotMatch(onlyDraft, /unfinished Tasks exist/)
  assert.match(onlyDraft, /all 2 remaining ticket\(s\) are still draft/)
  assert.match(onlyDraft, /There are 2 draft \(unfinalised\) Task\(s\): demo\/03 \(draft\), demo\/04 \(draft\)\./)
  assert.match(onlyDraft, /draft -> pending/)
})


function passReviewForDemo(recordedAt: string): FinalReviewRecord {
  return {
    workspace: '',
    feature: 'demo',
    reviewer: 'code-review',
    reviewerKind: 'main-controller',
    verdict: 'pass',
    summary: PASS_SUMMARY,
    findings: [],
    findingTaskIds: [],
    reviewedTaskIds: ['demo/01'],
    cycle: 1,
    recordedAt,
    file: '.scratch/demo/reviews/code-review.md',
    referenceTaskId: 'demo/01',
    requestFingerprint: 'pass-review-for-demo',
  }
}

test('superagent_review status nextActions carries the shared retro hint only when a feature is due', async () => {
  // One done feature: its current pass review recorded the stage turning done.
  const due = await harness({
    tasks: [doneTask('01')],
    review: passReviewForDemo('2026-12-20T00:00:00.000Z'),
    scratch: true,
  })
  try {
    const status = await due.operations.status({ agent: agent(), feature: 'demo' })
    assert.equal(status.allDone, true)
    assert.ok(status.review, 'the current pass review makes the feature stage done')
    const hint = 'Since the last retro, 1 feature became done; you can run /workspace-retro.'
    assert.ok(status.closeout.nextActions.includes(hint),
      'the same localized sentence the status retro.hint carries is a next action')
    assert.ok(status.message.includes(hint), 'the closeout message lists the same next action')
  } finally {
    await rm(due.root, { recursive: true, force: true })
  }

  // A cursor at the latest doneAt means N=0: no retro sentence at all.
  const satisfied = await harness({
    tasks: [doneTask('01')],
    review: passReviewForDemo('2026-12-20T00:00:00.000Z'),
    scratch: true,
    retroLedger: {
      version: 1,
      lastRetroAt: '2026-12-20T00:00:00.000Z',
      candidates: [],
    },
  })
  try {
    const status = await satisfied.operations.status({ agent: agent(), feature: 'demo' })
    assert.equal(status.allDone, true)
    assert.equal(
      status.closeout.nextActions.some(action => action.includes('/workspace-retro')),
      false,
      'no retro hint when doneSince is zero',
    )
  } finally {
    await rm(satisfied.root, { recursive: true, force: true })
  }

  // A cursor before the doneAt makes one feature due again.
  const older = await harness({
    tasks: [doneTask('01')],
    review: passReviewForDemo('2026-12-20T00:00:00.000Z'),
    scratch: true,
    retroLedger: {
      version: 1,
      lastRetroAt: '2026-12-01T00:00:00.000Z',
      candidates: [],
    },
  })
  try {
    const status = await older.operations.status({ agent: agent(), feature: 'demo' })
    assert.ok(
      status.closeout.nextActions.includes(
        'Since the last retro, 1 feature became done; you can run /workspace-retro.',
      ),
    )
  } finally {
    await rm(older.root, { recursive: true, force: true })
  }
})

test('the read-only auxiliary review prompt does not accept all-skipped verification as a pass', () => {
  const prompt = auxiliaryReviewPrompt('/tmp/workspace', 'demo', [doneTask('01')], undefined)
  assert.match(prompt, /8 skipped \/ 0 passed/)
  assert.match(prompt, /not a verification pass/)
  assert.match(prompt, /verdict "findings"/)
  assert.match(prompt, /missing environment or condition/)
  assert.match(prompt, /demo\/01/, 'the prompt still lists the Tasks under review')
})

function wakeText(request: SessionPromptRequest): string {
  const block = request.content[0]
  return block !== undefined && block.type === 'text' ? block.text : ''
}

test('a pass review asks the bound Domain Lead once for the missing delivery summary', async () => {
  const h = await harness({ tasks: [doneTask('01'), doneTask('02')] })
  try {
    const first = await h.operations.record({
      agent: agent(),
      feature: 'demo',
      reviewer: 'code-review',
      verdict: 'pass',
      summary: PASS_SUMMARY,
      findings: [],
    })
    assert.equal(first.alreadyRecorded, false)
    assert.equal(first.review?.verdict, 'pass')
    assert.equal(h.wakes.length, 1, 'the recorded pass asks the Domain Lead for the delivery text')

    const request = h.wakes[0]!
    assert.equal(request.sessionId, 'main', 'only the Workspace-bound Domain Lead is prompted')
    assert.equal(request.mode, 'queue')
    const text = wakeText(request)
    assert.equal(text.split('\n')[0], DELIVERY_SUMMARY_WAKE_MARKER)
    assert.match(text, /superagent_workspace action set-delivery-summary/u)
    assert.match(text, /feature demo/u)
    const featureLine = text.split('\n')[1] ?? ''
    assert.ok(featureLine.startsWith(DELIVERY_SUMMARY_WAKE_FEATURE_PREFIX))
    assert.deepEqual(JSON.parse(featureLine.slice(DELIVERY_SUMMARY_WAKE_FEATURE_PREFIX.length)), {
      workspace: h.root,
      feature: 'demo',
      cycle: 1,
      reviewFile: '.scratch/demo/reviews/code-review.md',
    })

    // A repeated review record reaches the wake again, but its durable journal
    // keeps the same feature / review cycle silent: never a second message.
    const retry = await h.operations.record({
      agent: agent(),
      feature: 'demo',
      reviewer: 'code-review',
      verdict: 'pass',
      summary: PASS_SUMMARY,
      findings: [],
    })
    assert.equal(retry.alreadyRecorded, true)
    assert.equal(h.wakes.length, 1, 'a repeated review record does not wake the Domain Lead again')
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('findings, an unfinished Task and an existing delivery summary never ask for delivery text', async () => {
  const findings = await harness({ tasks: [doneTask('01')] })
  try {
    const result = await findings.operations.record({
      agent: agent(),
      feature: 'demo',
      reviewer: 'code-review',
      verdict: 'findings',
      summary: 'The overall review recorded one gap.',
      findings: ['The header validation is missing.'],
    })
    assert.equal(result.review?.verdict, 'findings')
    assert.deepEqual(findings.wakes, [], 'a findings verdict is not a delivery completion')
  } finally {
    await rm(findings.root, { recursive: true, force: true })
  }

  const summarised = await harness({ tasks: [doneTask('01')], deliverySummary: true })
  try {
    const result = await summarised.operations.record({
      agent: agent(),
      feature: 'demo',
      reviewer: 'code-review',
      verdict: 'pass',
      summary: PASS_SUMMARY,
      findings: [],
    })
    assert.equal(result.review?.verdict, 'pass')
    assert.deepEqual(summarised.wakes, [], 'a feature that already has a delivery summary is not asked again')
  } finally {
    await rm(summarised.root, { recursive: true, force: true })
  }

  const unfinished = await harness({
    tasks: [doneTask('01'), task({ number: '02', execution: 'review' })],
  })
  try {
    await assert.rejects(
      unfinished.operations.record({
        agent: agent(),
        feature: 'demo',
        reviewer: 'code-review',
        verdict: 'pass',
        summary: PASS_SUMMARY,
        findings: [],
      }),
      (error: unknown) => error instanceof FinalReviewError && error.code === 'tasks-not-done',
    )
    assert.deepEqual(unfinished.wakes, [], 'a review that cannot be recorded asks for nothing')
  } finally {
    await rm(unfinished.root, { recursive: true, force: true })
  }
})

test('the delivery-summary wake prompts only the Workspace-bound Domain Lead and never repeats after a restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'delivery-summary-wake-'))
  try {
    const journal = join(root, 'delivery-summary-wakes.json')
    const summaries = emptyDeliverySummaryState()
    const prompts: SessionPromptRequest[] = []
    const workspaces = {
      async list() {
        return {
          workspaces: [
            { root: '/work/a', planningSessionId: 'dl-a' },
            { root: '/work/b', planningSessionId: 'dl-b' },
            { root: '/work/unbound' },
          ],
        }
      },
    }
    const build = () => createDeliverySummaryWake({
      workspaces,
      summaries: { async read() { return summaries } },
      runtime: {
        followup: () => false,
        async prompt(request: SessionPromptRequest) {
          prompts.push(request)
          return {}
        },
        warn() {},
      },
      store: new DeliverySummaryWakeStore(journal),
    })
    const target: DeliverySummaryWakeTarget = {
      workspace: '/work/a',
      feature: 'demo',
      cycle: 1,
      reviewFile: '.scratch/demo/reviews/code-review.md',
    }

    assert.deepEqual(await build().notice(target), { kind: 'delivered', planningSessionId: 'dl-a' })
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0]?.sessionId, 'dl-a', 'the other Workspace Domain Lead is never prompted')
    assert.equal(wakeText(prompts[0]!), buildDeliverySummaryWakePrompt(target))

    assert.deepEqual(await build().notice(target), { kind: 'duplicate' })
    // A fresh service instance on the same journal is a Host restart: the same
    // feature / review cycle is never woken twice, even across processes.
    assert.deepEqual(await build().notice(target), { kind: 'duplicate' })
    assert.equal(prompts.length, 1)

    assert.deepEqual(
      await build().notice({ ...target, cycle: 2 }),
      { kind: 'delivered', planningSessionId: 'dl-a' },
    )
    assert.equal(prompts.length, 2, 'a new review cycle may wake once more')

    assert.deepEqual(
      await build().notice({ ...target, workspace: '/work/b' }),
      { kind: 'delivered', planningSessionId: 'dl-b' },
    )
    assert.equal(prompts.length, 3)
    assert.equal(prompts[2]?.sessionId, 'dl-b', 'each Workspace wakes its own Domain Lead')

    upsertDeliverySummary(summaries, {
      workspace: '/work/b',
      feature: 'demo',
      title: 'The other feature is delivered',
      summary: 'The other feature is done.',
      by: 'dl-b',
    })
    assert.deepEqual(
      await build().notice({ ...target, workspace: '/work/b', cycle: 2 }),
      { kind: 'summary-recorded' },
    )
    assert.deepEqual(
      await build().notice({ ...target, workspace: '/work/unbound', cycle: 1 }),
      { kind: 'skipped', reason: 'no-planning-session' },
    )
    assert.deepEqual(
      await build().notice({ ...target, workspace: '/work/missing', cycle: 1 }),
      { kind: 'skipped', reason: 'workspace-not-found' },
    )
    assert.equal(prompts.length, 3, 'a recorded summary and an unbound Workspace add no message')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a failed delivery-summary wake is logged and retried instead of being recorded as delivered', async () => {
  const root = await mkdtemp(join(tmpdir(), 'delivery-summary-wake-fail-'))
  try {
    const journal = join(root, 'delivery-summary-wakes.json')
    const prompts: SessionPromptRequest[] = []
    const warnings: string[] = []
    let fail = true
    const wake = createDeliverySummaryWake({
      workspaces: {
        async list() {
          return { workspaces: [{ root: '/work/a', planningSessionId: 'dl-a' }] }
        },
      },
      summaries: { async read() { return emptyDeliverySummaryState() } },
      runtime: {
        followup: () => false,
        async prompt(request: SessionPromptRequest) {
          if (fail) throw new Error('the Domain Lead Session could not be resumed')
          prompts.push(request)
          return {}
        },
        warn(message: string) {
          warnings.push(message)
        },
      },
      store: new DeliverySummaryWakeStore(journal),
    })
    const target: DeliverySummaryWakeTarget = {
      workspace: '/work/a',
      feature: 'demo',
      cycle: 1,
      reviewFile: '.scratch/demo/reviews/code-review.md',
    }
    assert.deepEqual(await wake.notice(target), { kind: 'skipped', reason: 'prompt-failed' })
    assert.equal(prompts.length, 0)
    assert.equal(warnings.length, 1, 'the failure is readable, never silent')

    fail = false
    assert.deepEqual(await wake.notice(target), { kind: 'delivered', planningSessionId: 'dl-a' })
    assert.equal(prompts.length, 1, 'the undelivered wake is retried by the next attempt')
    assert.deepEqual(await wake.notice(target), { kind: 'duplicate' })
    assert.equal(prompts.length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

function hostMessageText(message: UserMessage): string {
  return message.content
    .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('')
}

test('a live Domain Lead receives the wake as a Host-authored follow-up turn, not a human prompt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'delivery-summary-wake-live-'))
  try {
    const messages: Array<{ sessionId: string; message: UserMessage }> = []
    const prompts: SessionPromptRequest[] = []
    const wake = createDeliverySummaryWake({
      workspaces: {
        async list() {
          return { workspaces: [{ root: '/work/a', planningSessionId: 'dl-a' }] }
        },
      },
      summaries: { async read() { return emptyDeliverySummaryState() } },
      runtime: {
        followup(sessionId: string, message: UserMessage) {
          messages.push({ sessionId, message })
          return true
        },
        async prompt(request: SessionPromptRequest) {
          prompts.push(request)
          return {}
        },
        warn() {},
      },
      store: new DeliverySummaryWakeStore(join(root, 'delivery-summary-wakes.json')),
    })
    const target: DeliverySummaryWakeTarget = {
      workspace: '/work/a',
      feature: 'demo',
      cycle: 1,
      reviewFile: '.scratch/demo/reviews/code-review.md',
    }
    assert.deepEqual(await wake.notice(target), { kind: 'delivered', planningSessionId: 'dl-a' })
    assert.equal(prompts.length, 0, 'a live Domain Lead needs no cold-resume prompt')
    assert.equal(messages.length, 1)
    assert.equal(messages[0]?.sessionId, 'dl-a')
    assert.equal(messages[0]?.message.role, 'user')
    assert.deepEqual(messages[0]?.message.source, {
      kind: DELIVERY_SUMMARY_WAKE_SOURCE_KIND,
      workspace: '/work/a',
      feature: 'demo',
      cycle: 1,
    }, 'the wake is the plugin source, never a human-issued message')
    assert.equal(hostMessageText(messages[0]!.message), buildDeliverySummaryWakePrompt(target))

    assert.deepEqual(await wake.notice(target), { kind: 'duplicate' })
    assert.equal(messages.length, 1, 'a live delivery is journaled exactly once too')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})


test('the read-only auxiliary reviewer spawns under the workbench preset and keeps its read-only policy', async () => {
  const activations: Array<Record<string, unknown>> = []
  const registrations: Array<{ reviewerId: string; allowedTools: readonly string[] }> = []
  const h = await harness({
    tasks: [doneTask('01')],
    agentPresets: { select: async () => 'selected' },
    reviewerRegistrations: registrations,
    subagents: {
      async startActivation(spec: Record<string, unknown>) {
        activations.push(spec)
        return {
          result: Promise.resolve({
            stopReason: 'completed',
            output: [{
              type: 'text',
              text: JSON.stringify({ verdict: 'pass', summary: PASS_SUMMARY, findings: [] }),
            }],
          }),
          dispose: async () => {},
        }
      },
    },
  })
  try {
    const result = await h.operations.auxiliary({
      agent: agent(),
      feature: 'demo',
      reviewer: 'aux-review',
    })

    assert.equal(activations.length, 1, 'exactly one auxiliary reviewer was spawned')
    const spec = activations[0]!
    assert.equal(spec.provider, 'spawn', 'the reviewer still uses the official spawn provider')
    assert.equal(spec.agentPreset, WORKBENCH_SUBAGENT_AGENT_PRESET,
      'the auxiliary reviewer spawn explicitly selects the CUA-free workbench preset')
    assert.equal(spec.cwd, h.root, 'the reviewer cwd is still the Workspace root')
    assert.equal(spec.delivery, 'caller', 'the reviewer result still returns to the caller')
    assert.deepEqual(registrations, [{
      reviewerId: String(spec.childId),
      allowedTools: REVIEWER_READ_ONLY_TOOLS,
    }], 'the reviewer policy is still restricted to the read-only tools')
    assert.equal(result.outcome, 'recorded')
    assert.equal(result.review?.reviewerKind, 'auxiliary-read-only')
    assert.equal(result.review?.verdict, 'pass')
    assert.equal(result.review?.reviewer, 'aux-review')
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})

test('a preset-less Host keeps the inherited auxiliary reviewer composition', async () => {
  const activations: Array<Record<string, unknown>> = []
  const h = await harness({
    tasks: [doneTask('01')],
    subagents: {
      async startActivation(spec: Record<string, unknown>) {
        activations.push(spec)
        return {
          result: Promise.resolve({ stopReason: 'completed', output: [] }),
          dispose: async () => {},
        }
      },
    },
  })
  try {
    const result = await h.operations.auxiliary({
      agent: agent(),
      feature: 'demo',
      reviewer: 'aux-review',
    })
    assert.equal(activations.length, 1)
    assert.equal('agentPreset' in activations[0]!, false,
      'without an agentPresets service the auxiliary spawn spec carries no agentPreset field')
    assert.equal(result.outcome, 'invalid-report')
  } finally {
    await rm(h.root, { recursive: true, force: true })
  }
})
