import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  FEATURE_FLAGS,
  FEATURE_STAGES,
  createFeatureStateOperations,
  deriveFeatureState,
  deriveWorkspaceSessions,
} from '../src/feature-state.js'
import type {
  FeatureState,
  FeatureStateInput,
  FeatureStateOperations,
  WorkspaceSessionsInput,
} from '../src/feature-state.js'
import { finalReviewStateKey, finalReviewStatePath } from '../src/final-review.js'
import {
  featureArchivedIssuesPath,
  featureArchivedSpecPath,
  moveFeatureContentToArchive,
  writeFeatureArchiveMarker,
} from '../src/feature-archive.js'
import { portfolioControllerStatePath } from '../src/portfolio-controller.js'
import { repairRequestStatePath } from '../src/repair-requests.js'
import { createTaskOperations } from '../src/task-operations.js'
import type { TaskOperations, TaskView } from '../src/task-operations.js'
import type { FeatureDependencyStatus } from '../src/feature-schedulability.js'
import {
  SPEC_BYTE_BUDGET,
  SPEC_LINE_BUDGET,
  measureSpecBudget,
  readFeatureSchedulability,
  readFeatureSpecBudget,
  readFeatureSpecContent,
} from '../src/feature-schedulability-read.js'
import type { WorkspaceOperations } from '../src/workspace-operations.js'
import type { VerificationConfig } from '../src/config.js'
import { workspaceStatePath } from '../src/workspace-store.js'
import { WorkspaceRunStore, workspaceRunStateKey, workspaceRunStatePath } from '../src/workspace-run.js'
import { retroDueHint } from '../src/retro-ledger.js'
import type { WorkspaceRunRecord, WorkspaceRunStatus } from '../src/workspace-run.js'

function taskView(overrides: Partial<TaskView> = {}): TaskView {
  const number = overrides.number ?? '01'
  return {
    id: `demo/${number}`,
    feature: 'demo',
    number,
    title: `Task ${number}`,
    file: `.scratch/demo/issues/${number}-task.md`,
    execution: 'pending',
    worker: 'none',
    reportsSummary: 'none',
    blockedBy: 'None (can start immediately)',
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

function input(overrides: Partial<FeatureStateInput> = {}): FeatureStateInput {
  return {
    feature: 'demo',
    hasSpec: true,
    tasks: [taskView()],
    ...overrides,
  }
}

function stageOf(overrides: Partial<FeatureStateInput>): string {
  return deriveFeatureState(input(overrides)).stage
}

test('the stage list and flag list are the specified eight and four, in order', () => {
  assert.deepEqual([...FEATURE_STAGES], [
    'empty',
    'done',
    'unreviewed',
    'running',
    'waiting',
    'ready',
    'stalled',
    'stopped',
  ])
  assert.deepEqual([...FEATURE_FLAGS], ['blocked', 'awaiting-human', 'repair-request', 'archived'])
})

test('archived is an independent flag and leaves the stage done', () => {
  const archived = deriveFeatureState(input({
    tasks: [taskView({ execution: 'done', ready: false, stage: 'ended' })],
    review: { verdict: 'pass', reviewedTaskIds: ['demo/01'] },
    archived: true,
  }))
  assert.equal(archived.stage, 'done')
  assert.deepEqual(archived.flags, ['archived'])
  const active = deriveFeatureState(input({
    tasks: [taskView({ execution: 'done', ready: false, stage: 'ended' })],
    review: { verdict: 'pass', reviewedTaskIds: ['demo/01'] },
  }))
  assert.equal(active.stage, 'done')
  assert.deepEqual(active.flags, [])
})

test('stage: empty is no spec.md or a spec without any ticket', () => {
  assert.equal(stageOf({ hasSpec: false }), 'empty')
  assert.equal(stageOf({ hasSpec: false, tasks: [taskView({ execution: 'done' })] }), 'empty')
  assert.equal(stageOf({ hasSpec: true, tasks: [] }), 'empty')
})

test('stage: done is every ticket execution=done with a current pass review', () => {
  const state = deriveFeatureState(input({
    tasks: [taskView({ execution: 'done', ready: false, stage: 'ended' })],
    review: { verdict: 'pass', reviewedTaskIds: ['demo/01'] },
  }))
  assert.equal(state.stage, 'done')
  assert.deepEqual(state.counts, { total: 1, done: 1, blocked: 0, ready: 0 })
})

test('stage: unreviewed is every ticket done without a current pass review', () => {
  assert.equal(stageOf({ tasks: [taskView({ execution: 'done' })] }), 'unreviewed')
})

test('stage: running is a running run record', () => {
  const state = deriveFeatureState(input({
    tasks: [taskView({ ready: false, execution: 'running', worker: 'worker-1', stage: 'working' })],
    run: { status: 'running' },
  }))
  assert.equal(state.stage, 'running')
})

test('stage: waiting is a waiting-integration run record', () => {
  assert.equal(stageOf({
    tasks: [taskView({ ready: false, execution: 'running', worker: 'worker-1', stage: 'working' })],
    run: { status: 'waiting-integration' },
  }), 'waiting')
})

test('stage: ready is at least one ready pending ticket', () => {
  const state = deriveFeatureState(input({
    tasks: [
      taskView({ number: '01', ready: true }),
      taskView({ number: '02', ready: false, execution: 'blocked', stage: 'person' }),
    ],
  }))
  assert.equal(state.stage, 'ready')
})

test('stage: stalled is all blocked with no ready ticket and no run', () => {
  const state = deriveFeatureState(input({
    tasks: [
      taskView({ number: '01', execution: 'blocked', ready: false, stage: 'person' }),
      taskView({ number: '02', execution: 'blocked', ready: false, stage: 'person' }),
    ],
  }))
  assert.equal(state.stage, 'stalled')
})

test('stage: stopped is a stopped or failed run with no new ready ticket', () => {
  assert.equal(stageOf({
    tasks: [taskView({ ready: false, execution: 'failed', stage: 'person' })],
    run: { status: 'stopped' },
  }), 'stopped')
  assert.equal(stageOf({
    tasks: [taskView({ ready: false, execution: 'failed', stage: 'person' })],
    run: { status: 'failed' as unknown as WorkspaceRunStatus },
  }), 'stopped')
})

test('stage order: done wins over unreviewed when the review is a current pass', () => {
  assert.equal(stageOf({
    tasks: [taskView({ execution: 'done' })],
    review: { verdict: 'pass', reviewedTaskIds: ['demo/01'] },
    // A stale run status must not override the fixed stage order either.
    run: { status: 'running' },
  }), 'done')
})

test('stage order: waiting-review is unreviewed, not waiting', () => {
  assert.equal(stageOf({
    tasks: [taskView({ execution: 'done' })],
    run: { status: 'waiting-review' },
  }), 'unreviewed')
})

test('stage order: a ready ticket wins over a stopped run and over a recorded stop', () => {
  assert.equal(stageOf({
    tasks: [taskView({ ready: true })],
    run: { status: 'stopped' },
  }), 'ready')
  assert.equal(stageOf({
    tasks: [taskView({ ready: true })],
    run: { status: 'failed' as unknown as WorkspaceRunStatus },
  }), 'ready')
})

test('stage order: empty wins over every later rule', () => {
  assert.equal(stageOf({
    hasSpec: true,
    tasks: [],
    review: { verdict: 'pass', reviewedTaskIds: [] },
    run: { status: 'running' },
  }), 'empty')
  assert.equal(stageOf({
    hasSpec: false,
    tasks: [taskView({ execution: 'done' })],
    review: { verdict: 'pass', reviewedTaskIds: ['demo/01'] },
  }), 'empty')
})

test('stage order: ready wins over stalled when both a ready and a blocked ticket exist', () => {
  assert.equal(stageOf({
    tasks: [
      taskView({ number: '01', ready: true }),
      taskView({ number: '02', execution: 'blocked', ready: false, stage: 'person' }),
    ],
  }), 'ready')
})

test('a stale or findings review is not a current pass and stays unreviewed', () => {
  assert.equal(stageOf({
    tasks: [taskView({ execution: 'done' })],
    review: { verdict: 'pass', reviewedTaskIds: ['demo/01', 'demo/02'] },
  }), 'unreviewed')
  assert.equal(stageOf({
    tasks: [taskView({ execution: 'done' })],
    review: { verdict: 'findings', reviewedTaskIds: ['demo/01'] },
  }), 'unreviewed')
})

test('flags: blocked, awaiting-human and repair-request are independent of the stage', () => {
  const readyWithBlocked = deriveFeatureState(input({
    tasks: [
      taskView({ number: '01', ready: true }),
      taskView({ number: '02', execution: 'blocked', ready: false, stage: 'person' }),
    ],
  }))
  assert.equal(readyWithBlocked.stage, 'ready')
  assert.deepEqual(readyWithBlocked.flags, ['blocked', 'awaiting-human'])

  const runningWithPerson = deriveFeatureState(input({
    tasks: [taskView({ execution: 'needs-decision', ready: false, stage: 'person' })],
    run: { status: 'running' },
  }))
  assert.equal(runningWithPerson.stage, 'running')
  assert.deepEqual(runningWithPerson.flags, ['awaiting-human'])

  const doneWithRepairRequest = deriveFeatureState(input({
    tasks: [taskView({ execution: 'done' })],
    review: { verdict: 'pass', reviewedTaskIds: ['demo/01'] },
    repairRequests: [{ status: 'open' }],
  }))
  assert.equal(doneWithRepairRequest.stage, 'done')
  assert.deepEqual(doneWithRepairRequest.flags, ['repair-request'])

  const allThree = deriveFeatureState(input({
    tasks: [
      taskView({ number: '01', execution: 'blocked', ready: false, stage: 'person' }),
      taskView({ number: '02', execution: 'blocked', ready: false, stage: 'person' }),
    ],
    repairRequests: [{ status: 'open' }, { status: 'accepted' }],
  }))
  assert.equal(allThree.stage, 'stalled')
  assert.deepEqual(allThree.flags, ['blocked', 'awaiting-human', 'repair-request'])
})

test('a settled repair request never raises the repair-request flag', () => {
  for (const status of ['accepted', 'rejected', 'stale'] as const) {
    const state = deriveFeatureState(input({ repairRequests: [{ status }] }))
    assert.deepEqual(state.flags, [], `${status} is not open`)
  }
})

test('counts are ticket counts; done, blocked and ready use their exact predicates', () => {
  const state = deriveFeatureState(input({
    tasks: [
      taskView({ number: '01', execution: 'done', ready: false, stage: 'ended' }),
      taskView({ number: '02', execution: 'blocked', ready: false, stage: 'person' }),
      taskView({ number: '03', execution: 'pending', ready: true }),
      taskView({ number: '04', execution: 'pending', ready: false, stage: 'idle' }),
      taskView({ number: '05', execution: 'needs-decision', ready: false, stage: 'person' }),
    ],
  }))
  assert.deepEqual(state.counts, { total: 5, done: 1, blocked: 1, ready: 1 })
  assert.equal(state.stage, 'ready')
  assert.deepEqual(state.flags, ['blocked', 'awaiting-human'])
})

function waitingDependency(): FeatureDependencyStatus {
  return {
    state: 'waiting',
    providers: [{ feature: 'provider', done: 1, total: 3 }],
    waitingOn: { kind: 'feature', ref: 'provider' },
  }
}

test('an unmet feature dependency makes the feature waiting, never a person row', () => {
  const state = deriveFeatureState(input({ dependency: waitingDependency() }))
  assert.equal(state.stage, 'waiting')
  assert.equal(state.schedulability?.reason, 'dependency-waiting')
  assert.deepEqual(state.flags, [], 'a dependency wait is self-healing, not a person flag')
  assert.deepEqual(state.tasks?.map(task => task.stage), ['idle'])
  assert.equal(state.tasks?.some(task => task.stage === 'person'), false, 'never in need_you')
})

test('a satisfied feature dependency leaves the stage ready', () => {
  const state = deriveFeatureState(input({
    dependency: { state: 'satisfied', providers: [{ feature: 'provider', done: 3, total: 3, reviewed: true }] },
  }))
  assert.equal(state.stage, 'ready')
  assert.equal(state.schedulability?.reason, 'runnable')
  assert.match(state.schedulability?.dependency?.state ?? '', /^satisfied$/u)
})

test('an already running feature is not pulled back to waiting by its dependency', () => {
  const state = deriveFeatureState(input({
    tasks: [taskView({ execution: 'running', worker: 'worker-1', ready: false, stage: 'working' })],
    run: { status: 'running' },
    dependency: waitingDependency(),
  }))
  assert.equal(state.stage, 'running')
})

function sessionsInput(overrides: Partial<WorkspaceSessionsInput> = {}): WorkspaceSessionsInput {
  return {
    controllerSessionId: 'controller-session',
    planningSessionId: 'planning-session',
    features: [],
    sessionStatus: () => undefined,
    ...overrides,
  }
}

test('sessions: controller and planning are classified from live agent status', () => {
  const statuses: Record<string, string> = {
    'controller-session': 'idle',
    'planning-session': 'running',
  }
  const sessions = deriveWorkspaceSessions(sessionsInput({ sessionStatus: id => statuses[id] }))
  assert.deepEqual(sessions.controller, { sessionId: 'controller-session', state: 'idle' })
  assert.deepEqual(sessions.planning, { sessionId: 'planning-session', state: 'busy' })
  assert.deepEqual(sessions.orchestrators, [])
  assert.deepEqual(sessions.workers, [])

  const cold = deriveWorkspaceSessions(sessionsInput())
  assert.deepEqual(cold.controller, { sessionId: 'controller-session', state: 'cold' })
  assert.deepEqual(cold.planning, { sessionId: 'planning-session', state: 'cold' })

  const unrecorded = deriveWorkspaceSessions(sessionsInput({
    controllerSessionId: undefined,
    planningSessionId: undefined,
  }))
  assert.deepEqual(unrecorded.controller, { state: 'unrecorded' })
  assert.deepEqual(unrecorded.planning, { state: 'unrecorded' })
})

test('sessions: orchestrators and active Workers are listed once, sorted by feature then task', () => {
  const sessions = deriveWorkspaceSessions(sessionsInput({
    features: [
      {
        feature: 'zeta',
        tasks: [taskView({ id: 'zeta/01', feature: 'zeta', number: '01', execution: 'running', worker: 'worker-z' })],
        run: { owner: 'orchestrator-z', planningSessionId: 'planning-session' },
      },
      {
        feature: 'alpha',
        tasks: [
          taskView({ id: 'alpha/02', feature: 'alpha', number: '02', execution: 'running', worker: 'worker-a2' }),
          taskView({ id: 'alpha/01', feature: 'alpha', number: '01', execution: 'running', worker: 'worker-a1' }),
          taskView({ id: 'alpha/03', feature: 'alpha', number: '03', execution: 'pending', worker: 'worker-idle' }),
          taskView({
            id: 'alpha/04', feature: 'alpha', number: '04', execution: 'running', worker: 'none', stage: 'working',
          }),
        ],
        run: { owner: 'orchestrator-a', planningSessionId: 'planning-session' },
      },
      {
        feature: 'legacy',
        tasks: [],
        run: { planningSessionId: 'main-session' },
      },
      { feature: 'no-run', tasks: [] },
    ],
    sessionStatus: () => 'idle',
  }))

  assert.deepEqual(sessions.orchestrators.map(item => item.feature), ['alpha', 'legacy', 'zeta'])
  assert.deepEqual(sessions.orchestrators.map(item => item.sessionId), [
    'orchestrator-a',
    'main-session',
    'orchestrator-z',
  ])
  assert.deepEqual(sessions.workers.map(item => item.taskId), ['alpha/01', 'alpha/02', 'zeta/01'])
  assert.deepEqual(new Set(sessions.workers.map(item => item.sessionId)), new Set([
    'worker-a1',
    'worker-a2',
    'worker-z',
  ]))
  assert.ok(sessions.workers.every(item => item.state === 'idle'))
  assert.ok(sessions.orchestrators.every(item => item.state === 'idle'))
})

const TICKET_TEMPLATE = (number: string, execution: string, blockedBy: string, worker: string) => `# ${number}: Task ${number}

**What to build:** Do the task.

**Blocked by:** ${blockedBy}

**Status:** ready-for-agent

**Execution:** ${execution}
**Worker:** ${worker}
**Reports:** none

- [ ] Done
`

interface TicketSpec {
  number: string
  execution?: string
  blockedBy?: string
  worker?: string
}

async function writeFeature(
  root: string,
  feature: string,
  tickets: readonly TicketSpec[],
  options: { spec?: boolean } = {},
): Promise<void> {
  const directory = join(root, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  if (options.spec !== false) {
    await writeFile(join(root, '.scratch', feature, 'spec.md'), `# ${feature}\n`, 'utf8')
  }
  for (const ticket of tickets) {
    const path = join(directory, `${ticket.number}-task.md`)
    await writeFile(
      path,
      TICKET_TEMPLATE(
        ticket.number,
        ticket.execution ?? 'pending',
        ticket.blockedBy ?? 'None (can start immediately)',
        ticket.worker ?? 'none',
      ),
      'utf8',
    )
  }
}

async function withHome<T>(
  label: string,
  run: (root: string, home: string) => Promise<T>,
): Promise<T> {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), `${label}-`))
  const root = join(home, 'workspace')
  await mkdir(root, { recursive: true })
  process.env.DSH_HOME = home
  try {
    return await run(root, home)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
}

interface LiveAgent {
  status: string
}

interface FixtureVerifyOptions {
  /** Profile verify fallback (the plugin Config.verify shape). */
  profile?: VerificationConfig
  /** Put the profile on the fake context fiber instead of deps.verify. */
  viaFiber?: boolean
}

function makeFixture(
  root: string,
  live: Record<string, LiveAgent> = {},
  verifyOptions: FixtureVerifyOptions = {},
) {
  const ctx = {
    logger: { warn() {} },
    agents: {
      get(sessionId: string): Agent | undefined {
        const agent = live[sessionId]
        return agent === undefined ? undefined : (agent as unknown as Agent)
      },
    },
    // Production reads the profile verify table from the plugin's own active
    // fiber; the fake context can carry the same effectiveConfig shape.
    ...(verifyOptions.viaFiber === true && verifyOptions.profile !== undefined
      ? { fiber: { effectiveConfig: { verify: verifyOptions.profile } } }
      : {}),
  } as unknown as Context
  const workspaceOperations = {
    async requireBoundMain() {
      return { workspace: { root } }
    },
  } as unknown as WorkspaceOperations
  const tasks = createTaskOperations(ctx, workspaceOperations)
  const agent = {
    id: 'planning-session',
    session: { header: { id: 'planning-session', origin: 'normal' } },
  } as unknown as Agent
  const reader = createFeatureStateOperations(ctx, {
    tasks,
    ...(verifyOptions.profile !== undefined && verifyOptions.viaFiber !== true
      ? { verify: { profile: verifyOptions.profile } }
      : {}),
  })
  return { ctx, tasks, agent, reader }
}

async function readWorkspace(reader: FeatureStateOperations, agent: Agent, workspace: string) {
  return await reader.workspace({ agent, workspace })
}

async function snapshotTree(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {}
  async function walk(directory: string, prefix: string): Promise<void> {
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await walk(path, relative)
      else result[relative] = (await readFile(path)).toString('hex')
    }
  }
  await walk(root, '')
  return result
}

test('the Workspace aggregate lists every feature sorted, with the Workspace sessions section', async () => {
  await withHome('feature-state-aggregate', async (root, home) => {
    await writeFeature(root, 'zeta', [{ number: '01', execution: 'blocked' }])
    await writeFeature(root, 'alpha', [{ number: '01', execution: 'done' }])
    const review = {
      workspace: root,
      feature: 'alpha',
      reviewer: 'main-controller',
      reviewerKind: 'main-controller',
      verdict: 'pass',
      summary: 'Looks good.',
      findings: [],
      findingTaskIds: [],
      reviewedTaskIds: ['alpha/01'],
      cycle: 1,
      recordedAt: '2026-12-18T00:00:00.000Z',
      file: '.scratch/alpha/reviews/main-controller.md',
      referenceTaskId: 'alpha/01',
      requestFingerprint: 'fp',
    }
    const data = join(home, 'data', 'dsh-superagent-workbench')
    await mkdir(data, { recursive: true })
    await writeFile(
      join(data, 'reviews.json'),
      `${JSON.stringify({ version: 1, reviews: { [finalReviewStateKey(root, 'alpha')]: review } })}\n`,
      'utf8',
    )
    await writeFile(
      join(data, 'portfolio-controller.json'),
      `${JSON.stringify({
        version: 1,
        controller: {
          sessionId: 'controller-session',
          name: 'superagent-portfolio-controller',
          createdAt: '2026-12-18T00:00:00.000Z',
          updatedAt: '2026-12-18T00:00:00.000Z',
        },
      })}\n`,
      'utf8',
    )
    await writeFile(
      join(data, 'workspaces.json'),
      `${JSON.stringify({
        version: 1,
        workspaces: {
          [root]: {
            root,
            title: 'demo',
            initEligible: false,
            origin: 'imported',
            planningSessionId: 'planning-session',
            createdAt: '2026-12-18T00:00:00.000Z',
            updatedAt: '2026-12-18T00:00:00.000Z',
          },
        },
      })}\n`,
      'utf8',
    )
    await writeFile(
      join(data, 'runs.json'),
      `${JSON.stringify({
        version: 1,
        sessions: {},
        leases: {},
        runs: {
          [workspaceRunStateKey(root, 'zeta')]: {
            workspace: root,
            feature: 'zeta',
            planningSessionId: 'planning-session',
            owner: 'orchestrator-session',
            status: 'stopped',
            startedAt: '2026-12-18T00:00:00.000Z',
            updatedAt: '2026-12-18T00:00:00.000Z',
            maxConcurrent: 1,
            tasks: {},
          },
        },
      })}\n`,
      'utf8',
    )

    const live: Record<string, LiveAgent> = {
      'controller-session': { status: 'idle' },
      'planning-session': { status: 'running' },
      'orchestrator-session': { status: 'idle' },
    }
    const { agent, reader } = makeFixture(root, live)
    const state = await readWorkspace(reader, agent, root)
    assert.equal(state.workspace, root)
    assert.deepEqual(state.features.map(feature => feature.feature), ['alpha', 'zeta'])
    assert.deepEqual(state.features.map(feature => feature.stage), ['done', 'stopped'])
    assert.equal(state.features[0]?.hasSpec, true)
    assert.deepEqual(state.features[1]?.flags, ['blocked', 'awaiting-human'])
    assert.deepEqual(state.sessions.controller, { sessionId: 'controller-session', state: 'idle' })
    assert.deepEqual(state.sessions.planning, { sessionId: 'planning-session', state: 'busy' })
    assert.deepEqual(state.sessions.orchestrators, [
      { feature: 'zeta', sessionId: 'orchestrator-session', state: 'idle' },
    ])
    assert.deepEqual(state.sessions.workers, [])
  })
})

test('a feature directory without an issues directory is empty rather than a failed aggregate', async () => {
  await withHome('feature-state-spec-only', async (root) => {
    await mkdir(join(root, '.scratch', 'spec-only'), { recursive: true })
    await writeFile(join(root, '.scratch', 'spec-only', 'spec.md'), '# spec-only\n', 'utf8')
    const { agent, reader } = makeFixture(root)
    const state = await readWorkspace(reader, agent, root)
    assert.deepEqual(state.features.map(feature => feature.feature), ['spec-only'])
    assert.equal(state.features[0]?.stage, 'empty')
    assert.equal(state.features[0]?.hasSpec, true)
    assert.deepEqual(state.features[0]?.counts, { total: 0, done: 0, blocked: 0, ready: 0 })
  })
})

test('an archived done feature is skipped by the Workspace full read yet still returned by an explicit single read', async () => {
  await withHome('feature-state-archived', async (root, home) => {
    await writeFeature(root, 'alpha', [{ number: '01', execution: 'done' }])
    await writeFeature(root, 'beta', [{ number: '01', execution: 'pending' }])
    const data = join(home, 'data', 'dsh-superagent-workbench')
    await mkdir(data, { recursive: true })
    await writeFile(finalReviewStatePath(), `${JSON.stringify({
      version: 1,
      reviews: {
        [finalReviewStateKey(root, 'alpha')]: {
          workspace: root,
          feature: 'alpha',
          reviewer: 'main-controller',
          reviewerKind: 'main-controller',
          verdict: 'pass',
          summary: 'Looks good.',
          findings: [],
          findingTaskIds: [],
          reviewedTaskIds: ['alpha/01'],
          cycle: 1,
          recordedAt: '2026-12-18T00:00:00.000Z',
          file: '.scratch/alpha/reviews/main-controller.md',
          referenceTaskId: 'alpha/01',
          requestFingerprint: 'fp',
        },
      },
    })}\n`, 'utf8')
    await writeFile(workspaceRunStatePath(), `${JSON.stringify({
      version: 1,
      sessions: {},
      leases: {},
      runs: {
        [workspaceRunStateKey(root, 'alpha')]: {
          workspace: root,
          feature: 'alpha',
          planningSessionId: 'planning-session',
          owner: 'orchestrator-alpha',
          status: 'stopped',
          startedAt: '2026-12-18T00:00:00.000Z',
          updatedAt: '2026-12-18T00:00:00.000Z',
          maxConcurrent: 1,
          tasks: {},
        },
      },
    })}\n`, 'utf8')
    await writeFile(
      join(root, '.scratch', 'alpha', '.archive.json'),
      `${JSON.stringify({
        archivedAt: '2026-12-19T10:00:00.000Z',
        archivedBy: 'planning-session',
        feature: 'alpha',
        workspace: root,
      })}\n`,
      'utf8',
    )
    const markerBefore = await readFile(join(root, '.scratch', 'alpha', '.archive.json'), 'utf8')
    const { agent, reader } = makeFixture(root, { 'orchestrator-alpha': { status: 'idle' } })

    const whole = await readWorkspace(reader, agent, root)
    assert.deepEqual(whole.features.map(feature => feature.feature), ['beta'])
    assert.deepEqual(whole.archived, [{ feature: 'alpha' }],
      'the shared projection keeps only the name of an archived feature: no stage, flags, counts or tasks')
    assert.deepEqual(Object.keys(whole.archived[0] ?? {}), ['feature'],
      'the archived reference is name-only, never a full FeatureState')
    assert.deepEqual(whole.sessions.orchestrators, [], 'an archived feature also drops out of the Workspace sessions section')

    const one = await reader.feature({ agent, workspace: root, feature: 'alpha' })
    assert.equal(one.stage, 'done')
    assert.deepEqual(one.flags, ['archived'])
    assert.equal(await readFile(join(root, '.scratch', 'alpha', '.archive.json'), 'utf8'), markerBefore,
      'reading the projection leaves the archive marker unchanged')
    assert.equal((await stat(join(root, '.scratch', 'alpha', 'spec.md'))).isFile(), true,
      'the feature directory itself is still in place')
  })
})

test('a compacted archived feature still projects done and its cold tickets stay readable', async () => {
  await withHome('feature-state-compacted', async (root, home) => {
    await writeFeature(root, 'alpha', [{ number: '01', execution: 'done' }])
    await writeFeature(root, 'beta', [{ number: '01', execution: 'pending' }])
    const data = join(home, 'data', 'dsh-superagent-workbench')
    await mkdir(data, { recursive: true })
    await writeFile(finalReviewStatePath(), `${JSON.stringify({
      version: 1,
      reviews: {
        [finalReviewStateKey(root, 'alpha')]: {
          workspace: root,
          feature: 'alpha',
          reviewer: 'main-controller',
          reviewerKind: 'main-controller',
          verdict: 'pass',
          summary: 'Looks good.',
          findings: [],
          findingTaskIds: [],
          reviewedTaskIds: ['alpha/01'],
          cycle: 2,
          recordedAt: '2026-12-18T00:00:00.000Z',
          file: '.scratch/alpha/reviews/main-controller.md',
          referenceTaskId: 'alpha/01',
          requestFingerprint: 'fp',
        },
      },
    })}\n`, 'utf8')

    // Compact exactly like WorkspaceOperations.archiveFeature: move the spec
    // and issues into .scratch/archive/alpha, then write the marker last.
    const moved = await moveFeatureContentToArchive(root, 'alpha')
    assert.deepEqual(moved, { spec: true, issues: true })
    await writeFeatureArchiveMarker(root, 'alpha', {
      archivedAt: '2026-12-19T10:00:00.000Z',
      archivedBy: 'planning-session',
    })

    const { agent, reader } = makeFixture(root)
    const whole = await readWorkspace(reader, agent, root)
    assert.deepEqual(whole.features.map(feature => feature.feature), ['beta'])
    assert.deepEqual(whole.archived, [{ feature: 'alpha' }],
      'the full Workspace read keeps only the archived name; the cold copy is not read for it')

    const one = await reader.feature({ agent, workspace: root, feature: 'alpha' })
    assert.equal(one.stage, 'done')
    assert.deepEqual(one.flags, ['archived'])
    assert.deepEqual(one.counts, { total: 1, done: 1, blocked: 0, ready: 0 })
    assert.equal((await stat(featureArchivedSpecPath(root, 'alpha'))).isFile(), true)
    assert.equal((await stat(join(featureArchivedIssuesPath(root, 'alpha'), '01-task.md'))).isFile(), true)
    await assert.rejects(() => stat(join(root, '.scratch', 'alpha', 'spec.md')))
  })
})

test('Workspace full reads skip archived features before any ticket or spec read (modern cold and legacy marker-only)', async () => {
  await withHome('feature-state-skip-archived-reads', async (root) => {
    // A normal active feature still derives exactly as before.
    await writeFeature(root, 'normal', [{ number: '01', execution: 'pending' }])
    // Modern archive: spec and tickets live only in cold storage under
    // `.scratch/archive/<feature>/`, with the marker last.
    await writeFeature(root, 'cold-archived', [{ number: '01', execution: 'done' }])
    const moved = await moveFeatureContentToArchive(root, 'cold-archived')
    assert.deepEqual(moved, { spec: true, issues: true })
    await writeFeatureArchiveMarker(root, 'cold-archived', {
      archivedAt: '2026-12-19T10:00:00.000Z',
      archivedBy: 'planning-session',
    })
    // Legacy archive: only the marker was added; spec and tickets stayed in
    // the live feature directory and are still readable there.
    await writeFeature(root, 'legacy-archived', [{ number: '01', execution: 'done' }])
    await writeFeatureArchiveMarker(root, 'legacy-archived', {
      archivedAt: '2026-12-19T10:00:00.000Z',
      archivedBy: 'planning-session',
    })
    assert.equal((await stat(featureArchivedSpecPath(root, 'cold-archived'))).isFile(), true)
    assert.equal((await stat(join(root, '.scratch', 'legacy-archived', 'spec.md'))).isFile(), true)
    assert.equal((await stat(join(root, '.scratch', 'legacy-archived', 'issues', '01-task.md'))).isFile(), true)

    const ctx = {
      logger: { warn() {} },
      agents: { get: () => undefined },
    } as unknown as Context
    const workspaceOperations = {
      async requireBoundMain() {
        return { workspace: { root } }
      },
    } as unknown as WorkspaceOperations
    const tasks = createTaskOperations(ctx, workspaceOperations)
    const agent = {
      id: 'planning-session',
      session: { header: { id: 'planning-session', origin: 'normal' } },
    } as unknown as Agent
    const ticketReads: string[] = []
    const specReads: string[] = []
    let forbidArchivedReads = true
    const archivedNames = new Set(['cold-archived', 'legacy-archived'])
    const reader = createFeatureStateOperations(ctx, {
      tasks: {
        async list(input) {
          ticketReads.push(input.feature)
          if (forbidArchivedReads && archivedNames.has(input.feature)) {
            throw new Error(`archived tickets must not be read: ${input.feature}`)
          }
          return await tasks.list(input)
        },
      },
      dependencyReaders: {
        async readSpec(workspace, feature) {
          specReads.push(feature)
          if (forbidArchivedReads && archivedNames.has(feature)) {
            throw new Error(`archived spec must not be read: ${feature}`)
          }
          return await readFeatureSpecContent(workspace, feature)
        },
      },
    })

    const whole = await reader.workspace({ agent, workspace: root })
    assert.deepEqual(whole.features.map(feature => feature.feature), ['normal'])
    assert.deepEqual(whole.archived, [{ feature: 'cold-archived' }, { feature: 'legacy-archived' }],
      'both modern cold-stored and legacy marker-only archives stay in the shared projection as names only')
    for (const entry of whole.archived) {
      assert.deepEqual(Object.keys(entry), ['feature'],
        'an archived reference carries no tasks, counts, flags or derived state')
    }
    assert.deepEqual(ticketReads, ['normal'],
      'the full Workspace read never reads the tickets of a modern or legacy archived feature')
    assert.deepEqual(specReads, ['normal'],
      'the full Workspace read never reads the spec of a modern or legacy archived feature')

    // superagent_hygiene / superagent_retro share this same derivation: the
    // sweep and retro facts skip archived features before reading anything.
    ticketReads.length = 0
    specReads.length = 0
    const detail = await reader.hygiene({ agent, workspace: root })
    assert.deepEqual(ticketReads, ['normal'])
    assert.deepEqual(specReads, ['normal'])
    assert.equal(JSON.stringify(detail).includes('cold-archived'), false)
    assert.equal(JSON.stringify(detail).includes('legacy-archived'), false)

    // The explicit single-feature read keeps its existing archive-aware
    // behavior for both kinds: cold storage and the legacy live directory are
    // still read when the caller names the feature.
    forbidArchivedReads = false
    ticketReads.length = 0
    const modern = await reader.feature({ agent, workspace: root, feature: 'cold-archived' })
    assert.deepEqual(modern.flags, ['archived'])
    assert.deepEqual(modern.counts, { total: 1, done: 1, blocked: 0, ready: 0 })
    assert.ok(ticketReads.includes('cold-archived'), 'the explicit read still reads the cold tickets')

    const legacy = await reader.feature({ agent, workspace: root, feature: 'legacy-archived' })
    assert.deepEqual(legacy.flags, ['archived'])
    assert.deepEqual(legacy.counts, { total: 1, done: 1, blocked: 0, ready: 0 })
    assert.ok(ticketReads.includes('legacy-archived'), 'the explicit read still reads the legacy live tickets')
  })
})

test('feature() reads the real ticket views and derives the blocked + awaiting-human flags', async () => {
  await withHome('feature-state-feature', async (root) => {
    await writeFeature(root, 'demo', [
      { number: '01', execution: 'blocked' },
      { number: '02', execution: 'pending' },
    ])
    const { agent, reader } = makeFixture(root)
    const state = await reader.feature({ agent, workspace: root, feature: 'demo' })
    assert.equal(state.stage, 'ready', 'ticket 02 is pending and unblocked')
    assert.deepEqual(state.flags, ['blocked', 'awaiting-human'])
    assert.deepEqual(state.counts, { total: 2, done: 0, blocked: 1, ready: 1 })
    assert.equal(state.hasSpec, true)
  })
})

test('stage=ready implies readiness().ready non-empty; with no run the converse also holds', async () => {
  await withHome('feature-state-readiness', async (root) => {
    // ready: a pending ticket with no unfinished blocker.
    await writeFeature(root, 'ready-feature', [
      { number: '01', execution: 'pending' },
      { number: '02', execution: 'blocked' },
    ])
    // not ready: the only pending ticket waits on an unfinished blocker.
    await writeFeature(root, 'waiting-feature', [
      { number: '01', execution: 'blocked' },
      { number: '02', execution: 'pending', blockedBy: '01' },
    ])
    // all done with a pass review is done, never ready.
    await writeFeature(root, 'done-feature', [{ number: '01', execution: 'done' }])
    const { agent, tasks, reader } = makeFixture(root)

    for (const feature of ['ready-feature', 'waiting-feature', 'done-feature']) {
      const readiness = await tasks.readiness({ agent, workspace: root, feature })
      const state = await reader.feature({ agent, workspace: root, feature })
      // With no run in flight, stage=ready and a non-empty readiness.ready imply
      // each other. The run-in-flight case below shows that this converse does
      // not hold once a run is in flight.
      assert.equal(
        state.stage === 'ready',
        readiness.ready.length > 0,
        `${feature}: without a run, stage ${state.stage} must agree with readiness.ready (${JSON.stringify(readiness.ready)})`,
      )
      assert.equal(state.counts.ready, readiness.ready.length)
    }
    const readyState = await reader.feature({ agent, workspace: root, feature: 'ready-feature' })
    assert.equal(readyState.stage, 'ready')
    const waitingState = await reader.feature({ agent, workspace: root, feature: 'waiting-feature' })
    assert.notEqual(waitingState.stage, 'ready')
    // Ticket 02 waits on ticket 01, which is still blocked: the feature is
    // waiting on a condition inside its own ticket graph, not silently stalled.
    assert.equal(waitingState.stage, 'waiting')
    const doneState = await reader.feature({ agent, workspace: root, feature: 'done-feature' })
    assert.equal(doneState.stage, 'unreviewed')
  })
})

test('a run in flight with a ready pending ticket keeps readiness().ready non-empty while stage is running/waiting', async () => {
  await withHome('feature-state-ready-run-in-flight', async (root) => {
    const cases = [
      { feature: 'running-feature', status: 'running', stage: 'running' },
      { feature: 'waiting-feature', status: 'waiting-integration', stage: 'waiting' },
    ] as const

    for (const { feature, status, stage } of cases) {
      // The run in flight does not remove the ready pending ticket from the
      // readiness frontier; the run status simply outranks `ready` in the
      // fixed stage order.
      await writeFeature(root, feature, [
        { number: '01', execution: 'pending' },
        { number: '02', execution: 'blocked' },
      ])
      const store = new WorkspaceRunStore()
      await store.run(async (state) => {
        state.runs[workspaceRunStateKey(root, feature)] = {
          workspace: root,
          feature,
          planningSessionId: 'planning-session',
          status,
          startedAt: '2026-12-18T00:00:00.000Z',
          updatedAt: '2026-12-18T00:00:00.000Z',
          maxConcurrent: 1,
          tasks: {},
        }
      })

      const { agent, tasks, reader } = makeFixture(root)
      const readiness = await tasks.readiness({ agent, workspace: root, feature })
      const state = await reader.feature({ agent, workspace: root, feature })

      assert.ok(
        readiness.ready.length > 0,
        `${feature}: ticket 01 is a ready pending ticket while the run is in flight`,
      )
      assert.equal(state.stage, stage, `${feature}: the in-flight run outranks ready in the stage order`)
      assert.notEqual(state.stage, 'ready')
      assert.equal(state.counts.ready, readiness.ready.length)
    }
  })
})

test('the projection is read-only: ticket, run, review and repair bytes stay unchanged and no file is added', async () => {
  await withHome('feature-state-readonly', async (root, home) => {
    await writeFeature(root, 'demo', [
      { number: '01', execution: 'done' },
      { number: '02', execution: 'blocked' },
    ])
    const data = join(home, 'data', 'dsh-superagent-workbench')
    await mkdir(data, { recursive: true })
    await writeFile(workspaceRunStatePath(), `${JSON.stringify({
      version: 1,
      sessions: {},
      leases: {},
      runs: {
        [workspaceRunStateKey(root, 'demo')]: {
          workspace: root,
          feature: 'demo',
          planningSessionId: 'planning-session',
          status: 'running',
          startedAt: '2026-12-18T00:00:00.000Z',
          updatedAt: '2026-12-18T00:00:00.000Z',
          maxConcurrent: 1,
          tasks: {},
        },
      },
    })}\n`, 'utf8')
    await writeFile(finalReviewStatePath(), `${JSON.stringify({
      version: 1,
      reviews: {
        [finalReviewStateKey(root, 'demo')]: {
          workspace: root,
          feature: 'demo',
          reviewer: 'main-controller',
          reviewerKind: 'main-controller',
          verdict: 'findings',
          summary: 'One finding.',
          findings: ['Fix it.'],
          findingTaskIds: [],
          reviewedTaskIds: ['demo/01'],
          cycle: 1,
          recordedAt: '2026-12-18T00:00:00.000Z',
          file: '.scratch/demo/reviews/main-controller.md',
          referenceTaskId: 'demo/01',
          requestFingerprint: 'fp',
        },
      },
    })}\n`, 'utf8')
    await writeFile(repairRequestStatePath(), `${JSON.stringify({
      version: 1,
      requests: {
        'request-1': {
          id: 'request-1',
          workspace: root,
          feature: 'demo',
          task: 'demo/01',
          kind: 'ticket',
          risk: 'routine',
          status: 'open',
          phenomenon: 'The ticket contradicts the spec.',
          evidence: '.scratch/demo/issues/01-task.md',
          suggestion: 'Reconcile them.',
          createdAt: '2026-12-18T00:00:00.000Z',
          requestedBy: 'controller-session',
        },
      },
    })}\n`, 'utf8')
    await writeFile(workspaceStatePath(), `${JSON.stringify({
      version: 1,
      workspaces: {
        [root]: {
          root,
          title: 'demo',
          initEligible: false,
          origin: 'imported',
          planningSessionId: 'planning-session',
          createdAt: '2026-12-18T00:00:00.000Z',
          updatedAt: '2026-12-18T00:00:00.000Z',
        },
      },
    })}\n`, 'utf8')
    await writeFile(portfolioControllerStatePath(), `${JSON.stringify({ version: 1 })}\n`, 'utf8')

    const { agent, reader } = makeFixture(root)
    const before = await snapshotTree(home)
    assert.ok(before['workspace/.scratch/demo/issues/01-task.md'], 'ticket fixture exists')
    assert.ok(before['data/dsh-superagent-workbench/runs.json'], 'run state fixture exists')

    const first = await readWorkspace(reader, agent, root)
    const second = await readWorkspace(reader, agent, root)
    assert.deepEqual(second, first, 'two consecutive calls return the same projection')

    const after = await snapshotTree(home)
    assert.deepEqual(after, before, 'no byte changed and no file was added under the Workspace or DSH_HOME')
    assert.deepEqual(first.features.map(feature => feature.stage), ['running'])
    assert.deepEqual(first.features[0]?.flags, ['blocked', 'awaiting-human', 'repair-request'])
  })
})

test('an unknown feature keeps the readable feature-not-found error', async () => {
  await withHome('feature-state-unknown', async (root) => {
    await writeFeature(root, 'demo', [{ number: '01' }])
    const { agent, reader } = makeFixture(root)
    await assert.rejects(
      () => reader.feature({ agent, workspace: root, feature: 'missing' }),
      /has no issues directory|not found/u,
    )
  })
})

test('a ticket state change is reflected on the very next call (no cross-call cache)', async () => {
  await withHome('feature-state-fresh', async (root) => {
    await writeFeature(root, 'demo', [{ number: '01', execution: 'blocked' }])
    const { agent, reader } = makeFixture(root)
    const before = await reader.feature({ agent, workspace: root, feature: 'demo' })
    assert.equal(before.stage, 'stalled')

    await writeFeature(root, 'demo', [{ number: '01', execution: 'pending' }])
    const after = await reader.feature({ agent, workspace: root, feature: 'demo' })
    assert.equal(after.stage, 'ready')
    assert.deepEqual(after.flags, [])
  })
})

test('the workspace reader reads the current review record from the existing review store', async () => {
  await withHome('feature-state-review-store', async (root, home) => {
    await writeFeature(root, 'demo', [{ number: '01', execution: 'done' }])
    const data = join(home, 'data', 'dsh-superagent-workbench')
    await mkdir(data, { recursive: true })
    const writeReview = async (verdict: string, reviewedTaskIds: string[]) => {
      await writeFile(finalReviewStatePath(), `${JSON.stringify({
        version: 1,
        reviews: {
          [finalReviewStateKey(root, 'demo')]: {
            workspace: root,
            feature: 'demo',
            reviewer: 'main-controller',
            reviewerKind: 'main-controller',
            verdict,
            summary: 'Review summary.',
            findings: verdict === 'pass' ? [] : ['One finding.'],
            findingTaskIds: [],
            reviewedTaskIds,
            cycle: 1,
            recordedAt: '2026-12-18T00:00:00.000Z',
            file: '.scratch/demo/reviews/main-controller.md',
            referenceTaskId: 'demo/01',
            requestFingerprint: 'fp',
          },
        },
      })}\n`, 'utf8')
    }
    const { agent, reader } = makeFixture(root)

    await writeReview('pass', ['demo/01'])
    assert.equal((await reader.feature({ agent, workspace: root, feature: 'demo' })).stage, 'done')

    await writeReview('pass', ['demo/01', 'demo/02'])
    assert.equal((await reader.feature({ agent, workspace: root, feature: 'demo' })).stage, 'unreviewed')

    await writeReview('findings', ['demo/01'])
    assert.equal((await reader.feature({ agent, workspace: root, feature: 'demo' })).stage, 'unreviewed')
  })
})

test('the run reader maps waiting-review to unreviewed and reads run state via WorkspaceRunStore', async () => {
  await withHome('feature-state-run-store', async (root) => {
    await writeFeature(root, 'demo', [{ number: '01', execution: 'done' }])
    const store = new WorkspaceRunStore()
    const record: WorkspaceRunRecord = {
      workspace: root,
      feature: 'demo',
      planningSessionId: 'planning-session',
      status: 'waiting-review',
      startedAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z',
      maxConcurrent: 1,
      tasks: {},
    }
    await store.run(async (state) => {
      state.runs[workspaceRunStateKey(root, 'demo')] = record
    })
    const { agent, reader } = makeFixture(root)
    assert.equal((await reader.feature({ agent, workspace: root, feature: 'demo' })).stage, 'unreviewed')
  })
})

test('all files under the data directory exist before and after the aggregate call', async () => {
  await withHome('feature-state-no-new-files', async (root, home) => {
    await writeFeature(root, 'demo', [{ number: '01' }])
    const { agent, reader } = makeFixture(root)
    // Nothing is seeded yet; reading must not create the plugin data directory either.
    const before = await snapshotTree(home)
    await readWorkspace(reader, agent, root)
    const after = await snapshotTree(home)
    assert.deepEqual(after, before)
    await assert.rejects(() => stat(join(home, 'data', 'dsh-superagent-workbench')))
  })
})

test('a feature state has the stable projection shape plus its ticket rows', () => {
  const state: FeatureState = deriveFeatureState(input())
  assert.deepEqual(
    Object.keys(state).sort(),
    ['counts', 'feature', 'flags', 'hasSpec', 'schedulability', 'stage', 'tasks'],
  )
  assert.equal(typeof state.feature, 'string')
  assert.equal(typeof state.hasSpec, 'boolean')
  assert.deepEqual(state.tasks, [{
    id: 'demo/01',
    number: '01',
    title: 'Task 01',
    execution: 'pending',
    stage: 'idle',
  }])
})

test('the projection carries ticket stages and waitingOn, and re-derives after the wait clears', async () => {
  await withHome('feature-state-waiting-tickets', async (root) => {
    await writeFeature(root, 'demo', [
      { number: '01', execution: 'blocked' },
      { number: '02', blockedBy: '01' },
    ])
    const { agent, reader } = makeFixture(root)
    const before = await reader.feature({ agent, workspace: root, feature: 'demo' })
    assert.equal(before.stage, 'waiting')
    const waiting = before.tasks?.find(task => task.id === 'demo/02')
    assert.equal(waiting?.stage, 'waiting')
    assert.deepEqual(waiting?.waitingOn, { kind: 'ticket', ref: 'demo/01' })

    // The next read reflects the cleared condition: no cached waiting row.
    await writeFeature(root, 'demo', [{ number: '01', execution: 'done' }])
    const after = await reader.feature({ agent, workspace: root, feature: 'demo' })
    assert.equal(after.stage, 'ready')
    const ready = after.tasks?.find(task => task.id === 'demo/02')
    assert.equal(ready?.stage, 'idle')
    assert.equal(ready?.waitingOn, undefined)
  })
})

test('a draft ticket is not a ready pending ticket until set_execution pending', async () => {
  await withHome('feature-state-draft', async (root) => {
    await writeFeature(root, 'demo', [{ number: '01', execution: 'draft' }])
    const { agent, tasks, reader } = makeFixture(root)

    const readiness = await tasks.readiness({ agent, workspace: root, feature: 'demo' })
    assert.deepEqual(readiness.ready, [], 'a draft ticket is not on the dispatchable frontier')
    assert.equal(readiness.tasks[0]?.execution, 'draft')
    assert.equal(readiness.tasks[0]?.eligibility, 'not-pending')

    const before = await reader.feature({ agent, workspace: root, feature: 'demo' })
    assert.equal(before.stage, 'stalled', 'a draft-only feature has no ready ticket and no run')
    assert.deepEqual(before.counts, { total: 1, done: 0, blocked: 0, ready: 0 })
    assert.equal(before.flags.includes('awaiting-human'), false, 'draft is never a need_you person row')
    const needYou = await tasks.needYou({ agent, workspace: root })
    assert.deepEqual(needYou.tasks, [])

    const finalised = await tasks.setExecution({
      agent,
      feature: 'demo',
      task: 'demo/01',
      state: 'pending',
    })
    assert.equal(finalised.task.execution, 'pending')
    assert.equal(finalised.task.ready, true)

    const after = await reader.feature({ agent, workspace: root, feature: 'demo' })
    assert.equal(after.stage, 'ready')
    assert.equal(after.counts.ready, 1)
  })
})

test('counts.ready excludes a draft even when a TaskView fixture says ready', () => {
  const state = deriveFeatureState(input({
    tasks: [taskView({ number: '01', execution: 'draft', ready: true })],
  }))
  assert.equal(state.counts.total, 1)
  assert.equal(state.counts.ready, 0, 'draft is never counted as a ready pending ticket')
  assert.notEqual(state.stage, 'ready')
})

test('stage: done with a current pass over the finalised Task set while a draft remains', () => {
  const state = deriveFeatureState(input({
    tasks: [
      taskView({ number: '01', execution: 'done', ready: false, stage: 'ended' }),
      taskView({ number: '02', execution: 'draft', ready: false, eligibility: 'not-pending', stage: 'idle' }),
    ],
    review: { verdict: 'pass', reviewedTaskIds: ['demo/01'] },
  }))
  assert.equal(state.stage, 'done', 'a draft is not part of the current Task set and does not keep the feature unreviewed')
  assert.deepEqual(state.counts, { total: 2, done: 1, blocked: 0, ready: 0 })
})

test('stage: finalising a draft rejoins the current Task set and makes the old pass stale', () => {
  const finalisedDraft = taskView({
    number: '02',
    execution: 'pending',
    eligibility: 'ready',
    ready: true,
    stage: 'idle',
  })
  const review = { verdict: 'pass', reviewedTaskIds: ['demo/01'] }
  assert.equal(stageOf({
    tasks: [taskView({ number: '01', execution: 'done', ready: false, stage: 'ended' }), finalisedDraft],
    review,
  }), 'ready', 'draft -> pending puts the ticket back on the ready frontier at once')

  assert.equal(stageOf({
    tasks: [
      taskView({ number: '01', execution: 'done', ready: false, stage: 'ended' }),
      taskView({ number: '02', execution: 'done', ready: false, stage: 'ended' }),
    ],
    review,
  }), 'unreviewed', 'the old pass covered only the formerly finalised set')
})

const specLines = (count: number): string => Array.from(
  { length: count },
  (_, index) => `- spec line ${index + 1}`,
).join('\n')

test('the spec budget uses the strict 200-line and 8 KiB boundaries and reports each excess', () => {
  assert.equal(SPEC_LINE_BUDGET, 200)
  assert.equal(SPEC_BYTE_BUDGET, 8 * 1024)

  const exactlyLines = measureSpecBudget('demo', `${specLines(200)}\n`)
  assert.equal(exactlyLines.lines, 200, 'a trailing newline does not add a line')
  assert.equal(exactlyLines.bytes, Buffer.byteLength(`${specLines(200)}\n`))
  assert.equal(exactlyLines.overLineBudget, false, 'exactly 200 lines is fine')
  assert.equal(exactlyLines.lineExcess, 0)
  assert.equal(exactlyLines.overBudget, false)

  const overLines = measureSpecBudget('demo', specLines(220))
  assert.equal(overLines.lines, 220)
  assert.equal(overLines.overLineBudget, true)
  assert.equal(overLines.lineExcess, 20, 'the line excess is exact')
  assert.equal(overLines.overByteBudget, false)
  assert.equal(overLines.byteExcess, 0)
  assert.equal(overLines.overBudget, true)

  const exactlyBytes = measureSpecBudget('demo', 'x'.repeat(SPEC_BYTE_BUDGET))
  assert.equal(exactlyBytes.bytes, SPEC_BYTE_BUDGET)
  assert.equal(exactlyBytes.overByteBudget, false, 'exactly 8 KiB is fine')
  assert.equal(exactlyBytes.byteExcess, 0)
  assert.equal(exactlyBytes.overBudget, false)

  const overBytes = measureSpecBudget('demo', 'x'.repeat(SPEC_BYTE_BUDGET + 1))
  assert.equal(overBytes.overByteBudget, true)
  assert.equal(overBytes.byteExcess, 1, 'the byte excess is exact')
  assert.equal(overBytes.overLineBudget, false)
  assert.equal(overBytes.overBudget, true)
})

test('a spec over both budgets reports both dimensions', () => {
  const budget = measureSpecBudget('demo', `${specLines(220)}${'x'.repeat(SPEC_BYTE_BUDGET)}`)
  assert.equal(budget.lines, 220)
  assert.equal(budget.overLineBudget, true)
  assert.equal(budget.lineExcess, 20)
  assert.equal(budget.overByteBudget, true)
  assert.ok(budget.byteExcess > 0, 'the byte dimension reports its own excess')
})

test('a Chinese spec is measured in UTF-8 bytes, not characters', () => {
  const chineseLine = '这是中文规格说明的正文内容。'
  const content = Array.from({ length: 200 }, () => chineseLine).join('\n')
  const budget = measureSpecBudget('cn', content)
  assert.equal(budget.lines, 200)
  assert.equal(budget.bytes, Buffer.byteLength(content, 'utf8'))
  assert.ok(content.length < SPEC_BYTE_BUDGET, 'the character count alone stays under 8 KiB')
  assert.ok(budget.bytes > SPEC_BYTE_BUDGET, 'the UTF-8 byte count is over 8 KiB')
  assert.equal(budget.overLineBudget, false)
  assert.equal(budget.overByteBudget, true)
  assert.equal(budget.lineExcess, 0)
  assert.equal(budget.byteExcess, budget.bytes - SPEC_BYTE_BUDGET)
})

test('reading a spec returns line and byte counts without writing a cache and never blocks scheduling', async () => {
  await withHome('feature-state-spec-budget', async (root, home) => {
    await writeFeature(root, 'demo', [{ number: '01', execution: 'pending' }])
    const specPath = join(root, '.scratch', 'demo', 'spec.md')
    const overBudgetSpec = `${specLines(220)}\n`
    await writeFile(specPath, overBudgetSpec, 'utf8')
    const { agent, reader, tasks } = makeFixture(root)

    const before = await snapshotTree(root)
    const homeBefore = await snapshotTree(home)
    const state = await reader.feature({ agent, workspace: root, feature: 'demo' })
    const budget = await readFeatureSpecBudget(root, 'demo')
    assert.deepEqual(await snapshotTree(root), before, 'the budget read writes no cache file')
    assert.deepEqual(await snapshotTree(home), homeBefore, 'the budget read writes nothing under DSH_HOME either')

    assert.deepEqual(budget, {
      feature: 'demo',
      lines: 220,
      bytes: Buffer.byteLength(overBudgetSpec, 'utf8'),
      overBudget: true,
      overLineBudget: true,
      overByteBudget: false,
      lineExcess: 20,
      byteExcess: 0,
    })
    assert.deepEqual(state.specBudget, budget)

    assert.equal(state.stage, 'ready')
    assert.equal(state.schedulability?.schedulable, true)
    assert.equal(state.schedulability?.reason, 'runnable')

    // The scheduler's own read path ignores the budget too: the same
    // over-budget spec is still runnable for the controller.
    const listing = await tasks.list({ agent, feature: 'demo', workspace: root })
    const verdict = await readFeatureSchedulability({
      workspace: root,
      feature: 'demo',
      tasks: listing.tasks,
    })
    assert.equal(verdict.schedulable, true)
    assert.equal(verdict.reason, 'runnable')

    // Compressing the spec into budget changes only the budget facts; the
    // scheduling verdict must stay field-for-field identical.
    await writeFile(specPath, `${specLines(150)}\n`, 'utf8')
    const compressed = await reader.feature({ agent, workspace: root, feature: 'demo' })
    assert.equal(compressed.specBudget?.lines, 150)
    assert.equal(compressed.specBudget?.overBudget, false)
    assert.equal(compressed.stage, state.stage)
    assert.deepEqual(
      compressed.schedulability,
      state.schedulability,
      'an over-budget spec never changes scheduling',
    )
  })
})

test('a feature without spec.md reports no spec budget', async () => {
  await withHome('feature-state-spec-budget-missing', async (root) => {
    await writeFeature(root, 'demo', [{ number: '01' }], { spec: false })
    const { agent, reader } = makeFixture(root)
    const state = await reader.feature({ agent, workspace: root, feature: 'demo' })
    assert.equal(state.hasSpec, false)
    assert.equal(state.specBudget, undefined)
    assert.equal(await readFeatureSpecBudget(root, 'demo'), undefined)
  })
})

test('the Workspace projection carries the hygiene count and the detail is the same derivation', async () => {
  await withHome('feature-state-hygiene-count', async (root, home) => {
    // alpha: over-budget spec. beta: finished with a current pass review.
    // archived-done: finished, reviewed and archived, and deliberately over
    // budget — cold storage must stay outside the sweep.
    await writeFeature(root, 'alpha', [{ number: '01' }])
    await writeFile(join(root, '.scratch', 'alpha', 'spec.md'), `${specLines(220)}\n`, 'utf8')
    await writeFeature(root, 'beta', [{ number: '01', execution: 'done' }])
    await writeFeature(root, 'archived-done', [{ number: '01', execution: 'done' }])
    await writeFile(
      join(root, '.scratch', 'archived-done', 'spec.md'),
      `${specLines(220)}\n`,
      'utf8',
    )
    await writeFeatureArchiveMarker(root, 'archived-done', { archivedBy: 'planning-session' })

    const data = join(home, 'data', 'dsh-superagent-workbench')
    await mkdir(data, { recursive: true })
    const review = (feature: string): Record<string, unknown> => ({
      workspace: root,
      feature,
      reviewer: 'main-controller',
      reviewerKind: 'main-controller',
      verdict: 'pass',
      summary: 'Looks good.',
      findings: [],
      findingTaskIds: [],
      reviewedTaskIds: [`${feature}/01`],
      cycle: 1,
      recordedAt: '2026-12-20T00:00:00.000Z',
      file: `.scratch/${feature}/reviews/main-controller.md`,
      referenceTaskId: `${feature}/01`,
      requestFingerprint: 'fp',
    })
    await writeFile(
      join(data, 'reviews.json'),
      `${JSON.stringify({
        version: 1,
        reviews: {
          [finalReviewStateKey(root, 'beta')]: review('beta'),
          [finalReviewStateKey(root, 'archived-done')]: review('archived-done'),
        },
      })}\n`,
      'utf8',
    )

    const { agent, reader } = makeFixture(root)
    const before = await snapshotTree(root)
    const state = await readWorkspace(reader, agent, root)
    const detail = await reader.hygiene({ agent, workspace: root })

    assert.deepEqual(state.archived.map(feature => feature.feature), ['archived-done'])
    assert.deepEqual(state.features.map(feature => feature.feature), ['alpha', 'beta'])
    assert.equal(state.hygiene.count, 2, 'the count is the one integer added to the status read')
    assert.equal(detail.count, state.hygiene.count, 'the detail total is the same derivation')
    assert.deepEqual(detail.groups.specOverBudget.map(row => row.feature), ['alpha'])
    assert.deepEqual(detail.groups.shouldArchive.map(row => row.feature), ['beta'])
    assert.deepEqual(detail.groups.zombieTickets, [])
    assert.equal(detail.zombieDays, 90)
    assert.deepEqual(await snapshotTree(root), before,
      'the status read and the detail write no file')
  })
})

test('a dropped ticket is cancelled, not part of the current Task set: counts and stage ignore it', () => {
  const state = deriveFeatureState(input({
    tasks: [
      taskView({ number: '01', execution: 'done', ready: false, stage: 'ended' }),
      taskView({ number: '02', execution: 'dropped', ready: false, stage: 'ended' }),
    ],
  }))
  assert.equal(state.counts.total, 1, 'the cancelled ticket is not counted in the total')
  assert.equal(state.counts.done, 1)
  assert.equal(state.stage, 'unreviewed', 'the remaining done ticket reaches the review gate')
})

test('an unconfigured Workspace exposes the unconfigured verification state and the Domain Lead reminder without blocking the run', async () => {
  await withHome('feature-state-verify-unconfigured', async (root) => {
    await writeFeature(root, 'demo', [{ number: '01' }])
    const { agent, reader } = makeFixture(root)
    const state = await readWorkspace(reader, agent, root)
    const verify = state.verify
    assert.ok(verify, 'the Workspace projection carries the verification visibility')
    assert.equal(verify.status, 'unconfigured')
    assert.equal(verify.unconfigured, true)
    assert.equal(verify.path, join(root, '.scratch', 'verify-config.json'))
    assert.equal(verify.nextStep, 'probe-and-confirm')
    assert.match(verify.reminder ?? '', /Domain Lead/, 'the reminder addresses the Domain Lead')
    assert.match(verify.reminder ?? '', /human confirm/i, 'the reminder names the human confirmation step')
    assert.match(verify.reminder ?? '', /probe/i, 'the reminder names the candidate probe')
    assert.match(verify.reminder ?? '', /run still continues/i, 'the reminder says the run is not blocked')
    // Informational only: the same feature stays ready / schedulable.
    assert.equal(state.features[0]?.stage, 'ready')
    assert.equal(state.features[0]?.schedulability?.schedulable, true,
      'an unconfigured verification never blocks the run')
    assert.deepEqual(await reader.verify({ workspace: root }), verify,
      'the dedicated verify read is the same derivation the state exposes')
  })
})

test('a valid Workspace verify-config.json suppresses the unconfigured notice', async () => {
  await withHome('feature-state-verify-workspace-file', async (root) => {
    await writeFeature(root, 'demo', [{ number: '01' }])
    await mkdir(join(root, '.scratch'), { recursive: true })
    await writeFile(
      join(root, '.scratch', 'verify-config.json'),
      `${JSON.stringify({
        timing: 'closeout',
        repos: { demo: { command: 'pnpm check', timeoutMs: 600_000 } },
      })}\n`,
      'utf8',
    )
    const { agent, reader } = makeFixture(root)
    const state = await readWorkspace(reader, agent, root)
    assert.equal(state.verify?.status, 'configured')
    assert.equal(state.verify?.source, 'workspace')
    assert.equal(state.verify?.unconfigured, false)
    assert.equal(state.verify?.reminder, undefined, 'the reminder is tied to the unconfigured state')
  })
})

test('a timing-only Workspace file counts as configured, like any present Workspace file', async () => {
  await withHome('feature-state-verify-timing-only', async (root) => {
    await writeFeature(root, 'demo', [{ number: '01' }])
    await mkdir(join(root, '.scratch'), { recursive: true })
    await writeFile(join(root, '.scratch', 'verify-config.json'), '{"timing":"each"}\n', 'utf8')
    const { agent, reader } = makeFixture(root)
    const state = await readWorkspace(reader, agent, root)
    assert.equal(state.verify?.status, 'configured')
    assert.equal(state.verify?.source, 'workspace')
    assert.equal(state.verify?.unconfigured, false)
  })
})

test('an invalid Workspace verify file is reported as invalid, never as unconfigured', async () => {
  await withHome('feature-state-verify-invalid', async (root) => {
    await writeFeature(root, 'demo', [{ number: '01' }])
    await mkdir(join(root, '.scratch'), { recursive: true })
    await writeFile(join(root, '.scratch', 'verify-config.json'), '{ not json', 'utf8')
    const { agent, reader } = makeFixture(root)
    const state = await readWorkspace(reader, agent, root)
    assert.equal(state.verify?.status, 'invalid')
    assert.equal(state.verify?.unconfigured, false)
    assert.match(state.verify?.error ?? '', /not valid JSON/i)
    assert.match(state.verify?.message ?? '', /verify-config\.json/)
    assert.equal(state.features[0]?.stage, 'ready', 'the state read still succeeds; scheduling is untouched')
  })
})

test('the profile verify.repos fallback suppresses the unconfigured notice; an empty profile does not', async () => {
  await withHome('feature-state-verify-profile', async (root) => {
    await writeFeature(root, 'demo', [{ number: '01' }])
    const profile: VerificationConfig = {
      timing: 'each',
      repos: { demo: { command: 'pnpm check', timeoutMs: 600_000 } },
    }
    const configured = makeFixture(root, {}, { profile })
    const configuredState = await readWorkspace(configured.reader, configured.agent, root)
    assert.equal(configuredState.verify?.status, 'configured')
    assert.equal(configuredState.verify?.source, 'profile')
    assert.equal(configuredState.verify?.unconfigured, false)
    assert.equal(configuredState.verify?.reminder, undefined)

    const empty = makeFixture(root, {}, { profile: { timing: 'each', repos: {} } })
    const emptyState = await readWorkspace(empty.reader, empty.agent, root)
    assert.equal(emptyState.verify?.status, 'unconfigured')
    assert.equal(emptyState.verify?.unconfigured, true)
  })
})

test('the profile verify fallback is read from the Host context fiber when no dependency is injected', async () => {
  await withHome('feature-state-verify-fiber', async (root) => {
    await writeFeature(root, 'demo', [{ number: '01' }])
    const { agent, reader } = makeFixture(root, {}, {
      viaFiber: true,
      profile: {
        timing: 'closeout',
        repos: { demo: { command: 'pnpm check', timeoutMs: 600_000 } },
      },
    })
    const state = await readWorkspace(reader, agent, root)
    assert.equal(state.verify?.status, 'configured')
    assert.equal(state.verify?.source, 'profile')
    assert.equal(state.verify?.unconfigured, false)
  })
})


test('the Workspace retro read model counts features whose stage turned done after the ledger cursor', async () => {
  await withHome('feature-state-retro-read', async (root, home) => {
    await writeFeature(root, 'done-after', [{ number: '01', execution: 'done' }])
    await writeFeature(root, 'done-before', [{ number: '01', execution: 'done' }])
    await writeFeature(root, 'pending-feature', [{ number: '01' }])
    await writeFeature(root, 'archived-done', [{ number: '01', execution: 'done' }])
    await writeFeatureArchiveMarker(root, 'archived-done', { archivedBy: 'planning-session' })

    const data = join(home, 'data', 'dsh-superagent-workbench')
    await mkdir(data, { recursive: true })
    const review = (feature: string, recordedAt: string): Record<string, unknown> => ({
      workspace: root,
      feature,
      reviewer: 'main-controller',
      reviewerKind: 'main-controller',
      verdict: 'pass',
      summary: 'Looks good.',
      findings: [],
      findingTaskIds: [],
      reviewedTaskIds: [`${feature}/01`],
      cycle: 1,
      recordedAt,
      file: `.scratch/${feature}/reviews/main-controller.md`,
      referenceTaskId: `${feature}/01`,
      requestFingerprint: 'fp',
    })
    await writeFile(
      join(data, 'reviews.json'),
      `${JSON.stringify({
        version: 1,
        reviews: {
          [finalReviewStateKey(root, 'done-after')]: review('done-after', '2026-12-20T00:00:00.000Z'),
          [finalReviewStateKey(root, 'done-before')]: review('done-before', '2026-12-10T00:00:00.000Z'),
          [finalReviewStateKey(root, 'archived-done')]: review('archived-done', '2026-12-20T00:00:00.000Z'),
        },
      })}\n`,
      'utf8',
    )

    const { agent, reader } = makeFixture(root)
    // No ledger file at all: the defaults mean "no retro yet", so every active
    // done feature is due. Archived features stay outside the working set.
    const plan = await readWorkspace(reader, agent, root)
    assert.deepEqual(plan.archived.map(feature => feature.feature), ['archived-done'])
    assert.equal(plan.retro?.lastRetroAt, null)
    assert.equal(plan.retro?.doneSince, 2)
    assert.equal(plan.retro?.hint, retroDueHint(2, 'en'))
    assert.equal(plan.features.find(feature => feature.feature === 'done-after')?.stage, 'done')
    assert.equal(plan.features.find(feature => feature.feature === 'pending-feature')?.stage, 'ready')

    // The hygiene detail is the same derivation and carries the same retro object.
    const detail = await reader.hygiene({ agent, workspace: root })
    assert.deepEqual(detail.retro, plan.retro)
    assert.equal(detail.count, plan.hygiene.count, 'the six-group count is unchanged')

    const ledgerPath = join(data, 'retro.json')
    await writeFile(ledgerPath, `${JSON.stringify({
      version: 1,
      lastRetroAt: '2026-12-15T00:00:00.000Z',
      candidates: [],
    })}\n`, 'utf8')
    const afterCursor = await readWorkspace(reader, agent, root)
    assert.equal(afterCursor.retro?.lastRetroAt, '2026-12-15T00:00:00.000Z')
    assert.equal(afterCursor.retro?.doneSince, 1, 'only the feature done after the cursor is due')
    assert.equal(afterCursor.retro?.hint, retroDueHint(1, 'en'))
    assert.match(afterCursor.retro?.hint ?? '', /\/workspace-retro/)

    // A cursor at (or after) the latest doneAt leaves nothing due, and the
    // hint disappears completely.
    const ledgerBeforeLatestRead = await readFile(ledgerPath, 'utf8')
    await writeFile(ledgerPath, `${JSON.stringify({
      version: 1,
      lastRetroAt: '2026-12-20T00:00:00.000Z',
      candidates: [],
    })}\n`, 'utf8')
    const atLatest = await readWorkspace(reader, agent, root)
    assert.equal(atLatest.retro?.hint, undefined)
    assert.deepEqual(atLatest.retro, {
      lastRetroAt: '2026-12-20T00:00:00.000Z',
      doneSince: 0,
    })
    const detailAtLatest = await reader.hygiene({ agent, workspace: root })
    assert.deepEqual(detailAtLatest.retro, atLatest.retro)
    assert.notEqual(ledgerBeforeLatestRead, await readFile(ledgerPath, 'utf8'))

    await writeFile(ledgerPath, '{ not json', 'utf8')
    await assert.rejects(
      () => readWorkspace(reader, agent, root),
      /not valid JSON|retro ledger|retro\.json/i,
      'an invalid ledger surfaces instead of silently counting as due',
    )
  })
})

test('the retro read model does not count a feature that is only unreviewed', async () => {
  await withHome('feature-state-retro-unreviewed', async (root, home) => {
    await writeFeature(root, 'done-ticket', [{ number: '01', execution: 'done' }])
    const { agent, reader } = makeFixture(root)
    const state = await readWorkspace(reader, agent, root)
    assert.equal(state.features[0]?.stage, 'unreviewed')
    assert.equal(state.retro?.hint, undefined)
    assert.deepEqual(state.retro, { lastRetroAt: null, doneSince: 0 })
    assert.equal(await readFile(join(home, 'data', 'dsh-superagent-workbench', 'retro.json'), 'utf8')
      .catch(() => 'missing'), 'missing')
  })
})
