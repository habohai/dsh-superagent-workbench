import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createTaskOperations, featureRunIntent, featureNeedsRun } from '../src/task-operations.js'
import {
  moveFeatureContentToArchive,
  writeFeatureArchiveMarker,
} from '../src/feature-archive.js'
import type { TaskView } from '../src/task-operations.js'
import type { WorkspaceOperations } from '../src/workspace-operations.js'
import {
  PORTFOLIO_AUTO_SCHEDULE_MARKER,
  buildPortfolioAutoScheduleNotification,
  createPortfolioAutoScheduler,
  dependencyGraphRepairFacts,
  portfolioAutoScheduleStateVersion,
  recordDependencyGraphRepairs,
  scanPortfolioAutoSchedule,
} from '../src/portfolio-auto-schedule.js'
import type {
  PortfolioAutoScheduleCandidate,
  PortfolioAutoSchedulerDeps,
} from '../src/portfolio-auto-schedule.js'
import {
  buildSessionNotificationCard,
  sessionNotificationText,
} from '../src/session-notifications.js'
import type {
  SessionNotificationDelivery,
  SessionNotificationValue,
} from '../src/session-notifications.js'
import {
  createPortfolioRunAuthority,
  describePortfolioRunAuthorityScope,
  revokePortfolioRunAuthority,
} from '../src/portfolio-run-authority.js'
import type { PortfolioRunAuthorityRecord } from '../src/portfolio-run-authority.js'
import type { RepairRequestState } from '../src/repair-requests.js'
import type { RunGrantState } from '../src/run-grant.js'
import type { WorkspaceRunState } from '../src/workspace-run.js'

const NOW = Date.parse('2026-12-18T00:00:00.000Z')
const AGENT = { id: 'portfolio-controller' } as unknown as Agent

async function feature(root: string, name: string, options: {
  spec?: boolean
  issues?: boolean
  tickets?: string[]
} = {}): Promise<void> {
  const directory = join(root, '.scratch', name)
  if (options.issues !== false) await mkdir(join(directory, 'issues'), { recursive: true })
  else await mkdir(directory, { recursive: true })
  if (options.spec !== false) {
    await writeFile(join(directory, 'spec.md'), `# ${name} spec\n`, 'utf8')
  }
  for (const id of options.tickets ?? []) {
    await writeFile(join(directory, 'issues', `${id}-task.md`), `# ${id}: task\n`, 'utf8')
  }
}

function authority(
  scope: Parameters<typeof createPortfolioRunAuthority>[0]['scope'],
): PortfolioRunAuthorityRecord {
  return createPortfolioRunAuthority({ scope, grantedBy: 'human:owner', now: NOW })
}

function workspaceList(roots: string[]): Awaited<ReturnType<PortfolioAutoSchedulerDeps['workspace']['list']>> {
  return {
    workspaces: roots.map((root, index) => ({
      root,
      title: `workspace-${index}`,
      initEligible: false,
      origin: 'imported' as const,
      registered: true,
    })),
  }
}

function readiness(ready: Record<string, string[]>): PortfolioAutoSchedulerDeps['tasks']['readiness'] {
  return async (input) => ({
    workspace: input.workspace ?? '',
    feature: input.feature,
    tasks: [],
    ready: ready[input.feature] ?? [],
    ineligible: [],
  })
}

function runStore(state: WorkspaceRunState = { version: 1, sessions: {}, runs: {}, leases: {} }) {
  return { read: async () => state }
}

function grantStore(state: RunGrantState = { version: 1, grants: {} }) {
  return { read: async () => state }
}

/** The exact text that enters the controller's model context for one wake. */
function cardText(delivery: SessionNotificationDelivery): string {
  return delivery.text
}

/** The candidate pairs the card names in its necessary action fields. */
function cardPairs(delivery: SessionNotificationDelivery): SessionNotificationValue[] {
  const pairs = delivery.card.a.ws
  return Array.isArray(pairs) ? pairs : []
}

/**
 * Assert one wake is the shared compact card, not the old prose protocol
 * message: one JSON object, the expected notification kind and no old payload
 * line or protocol marker anywhere in the body.
 */
function assertCompactWakeCard(delivery: SessionNotificationDelivery): void {
  const card = delivery.card
  assert.equal(card.v, 1)
  assert.equal(card.k, PORTFOLIO_AUTO_SCHEDULE_MARKER)
  assert.equal(card.l, `controller-schedule:${delivery.target.sessionId}`)
  assert.equal(card.f, '*')
  assert.match(card.ver, /^[0-9a-f]{64}$/u)
  assert.ok(card.c >= card.p.length, 'the card carries the full character count of its preview source')
  assert.equal(card.r.t, 'superagent_portfolio')
  assert.equal(card.r.a, 'status')
  const body = cardText(delivery)
  assert.equal(body.split('\n').length, 1, 'the model-facing body is one compact JSON line')
  assert.deepEqual(JSON.parse(body), card, 'the delivered text is exactly the card')
  assert.equal(body.includes('SUPERAGENT_AUTO_SCHEDULE_PAIRS'), false, 'the old pairs line is gone')
  assert.equal(body.includes('SUPERAGENT_AUTO_SCHEDULE_STATE'), false, 'the old state line is gone')
  assert.equal(
    body.includes('After scheduling, reply with one short report'),
    false,
    'the old free-text closing instruction is not carried into the card',
  )
  assert.equal(
    body.includes('never expect a second merge'),
    false,
    'the old long plan-rule prose is replaced by the card fields and the read pointer',
  )
  assert.ok(body.length < 1_600, `the card stays compact (${body.length} characters)`)
}

test('automatic scheduling is inactive without an active run authority', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-inactive-'))
  await feature(root, 'alpha', { tickets: ['01'] })
  const scan = await scanPortfolioAutoSchedule({
    authority: undefined,
    agent: AGENT,
    workspace: { list: async () => workspaceList([root]) },
    tasks: { readiness: readiness({ alpha: ['alpha/01'] }) },
    runs: runStore(),
    grants: grantStore(),
  })
  assert.equal(scan.active, false)
  assert.deepEqual(scan.candidates, [])
  assert.match(scan.message, /No Portfolio Controller run authority/u)

  const revoked = authority({ kind: 'all' })
  revokePortfolioRunAuthority({ version: 1, authority: revoked }, {
    revokedBy: 'human:owner',
    now: NOW + 1000,
  })
  const revokedScan = await scanPortfolioAutoSchedule({
    authority: revoked,
    agent: AGENT,
    workspace: { list: async () => workspaceList([root]) },
    tasks: { readiness: readiness({ alpha: ['alpha/01'] }) },
    runs: runStore(),
    grants: grantStore(),
  })
  assert.equal(revokedScan.active, false)
  assert.deepEqual(revokedScan.candidates, [])
  assert.match(revokedScan.message, /revoked/u)
})

test('a selected scope only scans its pairs and names ready features with no active run', async () => {
  const inside = await mkdtemp(join(tmpdir(), 'auto-schedule-inside-'))
  const outside = await mkdtemp(join(tmpdir(), 'auto-schedule-outside-'))
  await feature(inside, 'alpha', { tickets: ['01', '02'] })
  await feature(inside, 'beta', { tickets: ['01'] })
  await feature(inside, 'no-spec', { spec: false, tickets: ['01'] })
  await feature(inside, 'not-ready', { tickets: [] })
  await feature(outside, 'gamma', { tickets: ['01'] })

  const scan = await scanPortfolioAutoSchedule({
    authority: authority({
      kind: 'selected',
      items: [
        { workspace: inside, feature: 'alpha' },
        { workspace: inside, feature: 'beta' },
        { workspace: inside, feature: 'no-spec' },
        { workspace: inside, feature: 'not-ready' },
        { workspace: inside, feature: 'missing' },
        { workspace: join(outside, 'unknown'), feature: 'gamma' },
      ],
    }),
    agent: AGENT,
    workspace: { list: async () => workspaceList([inside, outside]) },
    tasks: {
      readiness: readiness({
        alpha: ['alpha/01', 'alpha/02'],
        beta: ['beta/01'],
        'no-spec': ['no-spec/01'],
        'not-ready': [],
        gamma: ['gamma/01'],
        missing: ['missing/01'],
      }),
    },
    runs: runStore(),
    grants: grantStore(),
  })

  assert.equal(scan.active, true)
  assert.deepEqual(scan.candidates, [
    { workspace: inside, feature: 'alpha', ready: ['alpha/01', 'alpha/02'] },
    { workspace: inside, feature: 'beta', ready: ['beta/01'] },
  ])
  const reasons = new Map(scan.skipped.map(row => [`${row.workspace}|${row.feature}`, row.reason]))
  assert.equal(reasons.get(`${inside}|no-spec`), 'spec-missing')
  assert.equal(reasons.get(`${inside}|not-ready`), 'no-tickets', 'a spec with no ticket files is missing tickets')
  assert.equal(reasons.get(`${inside}|missing`), 'spec-missing')
  assert.equal(reasons.get(`${join(outside, 'unknown')}|gamma`), 'workspace-not-found')
  assert.equal(
    scan.candidates.some(candidate => candidate.feature === 'gamma'),
    false,
    'a feature outside the selected scope is never scanned',
  )
})

test('an all scope scans every known Workspace feature and skips active runs and grants', async () => {
  const one = await mkdtemp(join(tmpdir(), 'auto-schedule-all-one-'))
  const two = await mkdtemp(join(tmpdir(), 'auto-schedule-all-two-'))
  await feature(one, 'alpha', { tickets: ['01'] })
  await feature(one, 'running', { tickets: ['01'] })
  await feature(two, 'granted', { tickets: ['01'] })
  await feature(two, 'leased', { tickets: ['01'] })
  await feature(two, 'done', { tickets: ['01'] })
  await mkdir(join(one, '.scratch', 'context'), { recursive: true })

  const runState: WorkspaceRunState = {
    version: 1,
    sessions: {},
    leases: {},
    runs: {
      [`${one}\u0000running`]: {
        workspace: one,
        feature: 'running',
        planningSessionId: 'main',
        status: 'running',
        startedAt: new Date(NOW).toISOString(),
        updatedAt: new Date(NOW).toISOString(),
        maxConcurrent: 1,
        tasks: {},
      },
      [`${two}\u0000done`]: {
        workspace: two,
        feature: 'done',
        planningSessionId: 'main',
        status: 'completed',
        startedAt: new Date(NOW - 5000).toISOString(),
        updatedAt: new Date(NOW).toISOString(),
        maxConcurrent: 1,
        tasks: {},
      },
    },
  }
  const grantState: RunGrantState = {
    version: 1,
    grants: {
      active: {
        id: 'grant-active',
        workspace: two,
        feature: 'granted',
        authorizedBy: 'portfolio-controller',
        issuedAt: new Date(NOW).toISOString(),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        status: 'issued',
      },
    },
  }

  const scan = await scanPortfolioAutoSchedule({
    authority: authority({ kind: 'all' }),
    agent: AGENT,
    workspace: { list: async () => workspaceList([one, two]) },
    tasks: {
      readiness: readiness({
        alpha: ['alpha/01'],
        running: ['running/01'],
        granted: ['granted/01'],
        leased: ['leased/01'],
        done: ['done/01'],
      }),
    },
    runs: runStore(runState),
    grants: grantStore(grantState),
    leaseActive: async (workspace, name) => workspace === two && name === 'leased',
  })

  assert.deepEqual(scan.candidates, [
    { workspace: one, feature: 'alpha', ready: ['alpha/01'] },
    { workspace: two, feature: 'done', ready: ['done/01'] },
  ])
  const reasons = new Map(scan.skipped.map(row => [`${row.workspace}|${row.feature}`, row.reason]))
  assert.equal(reasons.get(`${one}|running`), 'run-active')
  assert.equal(reasons.get(`${two}|granted`), 'grant-active')
  assert.equal(reasons.get(`${two}|leased`), 'lease-active')
  assert.equal(
    reasons.has(`${two}|done`),
    false,
    'a completed run does not block a feature that is ready again',
  )
})

test('the wake card names only the scanned candidates and keeps the necessary fields', () => {
  const record = authority({
    kind: 'selected',
    items: [{ workspace: '/ws/one', feature: 'alpha' }],
  })
  const candidates: PortfolioAutoScheduleCandidate[] = [
    { workspace: '/ws/one', feature: 'alpha', ready: ['alpha/01'] },
  ]
  const notification = buildPortfolioAutoScheduleNotification({
    authority: record,
    controllerSessionId: 'portfolio-controller',
    candidates,
  })
  assert.equal(notification.kind, PORTFOLIO_AUTO_SCHEDULE_MARKER)
  assert.equal(notification.disposition, 'actionable')
  assert.equal(notification.lane, 'controller-schedule:portfolio-controller')
  assert.equal(notification.feature, '*')
  assert.equal(notification.action, 'schedule')
  assert.equal(notification.version, portfolioAutoScheduleStateVersion(candidates))
  assert.match(notification.version, /^[0-9a-f]{64}$/u)
  assert.deepEqual(notification.actions, {
    auth: record.id,
    authScope: describePortfolioRunAuthorityScope(record.scope),
    ws: [{ w: '/ws/one', f: 'alpha', r: ['alpha/01'] }],
    un: [],
  }, 'only the necessary pair fields and the authority identity are copied into the card')
  assert.deepEqual(notification.read, { t: 'superagent_portfolio', a: 'status' })
  // The preview is capped at 160 characters: the feature and trigger come
  // before any long Workspace path so the reason survives truncation; the
  // paths stay in the action fields.
  assert.match(notification.preview, /alpha \[ready Tasks: alpha\/01\]/u)
  assert.match(notification.next, /planRequired/u, 'the card tells the controller to re-read the current plan frontier')
  assert.match(notification.next, /plan-stale/u, 'the card names the pre-grant stale-plan refusal')
  assert.match(notification.next, /empty plan/u, 'the card names the empty-plan case for a review-only pair')
  assert.equal(notification.preview.includes('gamma'), false)

  const card = buildSessionNotificationCard(notification, new Date(NOW))
  assert.equal(card.at, new Date(NOW).toISOString())
  assert.ok(card.c >= card.p.length)
  assert.equal(JSON.parse(sessionNotificationText(card)).k, PORTFOLIO_AUTO_SCHEDULE_MARKER)
})

test('the auto-schedule state version is a deterministic content fingerprint of the candidate snapshot', () => {
  const candidates: PortfolioAutoScheduleCandidate[] = [
    { workspace: '/ws/one', feature: 'alpha', ready: ['alpha/01', 'alpha/02'] },
    { workspace: '/ws/two', feature: 'beta', ready: ['beta/01'] },
  ]
  const version = portfolioAutoScheduleStateVersion(candidates)
  assert.match(version, /^[0-9a-f]{64}$/u)
  assert.equal(
    portfolioAutoScheduleStateVersion([...candidates].reverse()),
    version,
    'the version is order-independent',
  )
  assert.equal(
    portfolioAutoScheduleStateVersion([
      { ...candidates[0]!, ready: ['alpha/02', 'alpha/01'] },
      candidates[1]!,
    ]),
    version,
    'the ready Task ids are a set, so reordering them does not change the version',
  )
  assert.notEqual(
    portfolioAutoScheduleStateVersion([
      candidates[0]!,
      { ...candidates[1]!, ready: ['beta/01', 'beta/02'] },
    ]),
    version,
    'a changed ready Task set changes the version',
  )
  assert.notEqual(
    portfolioAutoScheduleStateVersion([
      candidates[0]!,
      { ...candidates[1]!, feature: 'gamma' },
    ]),
    version,
    'a changed candidate feature changes the version',
  )
})

function schedulerDeps(overrides: {
  authority?: PortfolioRunAuthorityRecord
  controllerSessionId?: string
  controllerStatus?: 'idle' | 'running'
  candidates?: PortfolioAutoScheduleCandidate[]
  deliveries?: SessionNotificationDelivery[]
  warn?: unknown[]
  now?: () => number
} = {}): PortfolioAutoSchedulerDeps {
  const deliveries = overrides.deliveries ?? []
  const candidates = overrides.candidates ?? [
    { workspace: '/ws/one', feature: 'alpha', ready: ['alpha/01'] },
  ]
  return {
    controller: {
      read: async () => ({
        version: 1,
        controller: {
          sessionId: overrides.controllerSessionId ?? 'portfolio-controller',
          name: 'portfolio-controller',
          createdAt: new Date(NOW).toISOString(),
          updatedAt: new Date(NOW).toISOString(),
        },
      }),
    },
    authorities: {
      read: async () => (overrides.authority === undefined
        ? { version: 1 }
        : { version: 1, authority: overrides.authority }),
    },
    workspace: { list: async () => workspaceList(['/ws/one']) },
    tasks: {
      readiness: async (input) => {
        const candidate = candidates.find(row => row.feature === input.feature)
        const taskViews: TaskView[] = [
          ...(candidate?.ready ?? []).map(id => ({
            id,
            execution: 'pending',
            ready: true,
            executionEntries: [],
          }) as unknown as TaskView),
          ...(candidate?.awaitingIntegration ?? []).map(id => ({
            id,
            execution: 'review',
            ready: false,
            executionEntries: [{ execution: 1, status: 'done', worker: 'worker-1', reference: `worker-session:${id}` }],
          }) as unknown as TaskView),
          ...(candidate?.verificationRetry ?? []).map(id => ({
            id,
            execution: 'blocked',
            ready: false,
            executionEntries: [
              { execution: 1, status: 'done', worker: 'worker-1', reference: `worker-session:${id}` },
              { execution: 2, status: 'blocked', worker: 'none', reference: `verification:${id}` },
            ],
          }) as unknown as TaskView),
        ]
        return {
          workspace: input.workspace ?? '',
          feature: input.feature,
          tasks: taskViews,
          ready: candidate?.ready ?? [],
          ineligible: [],
        }
      },
    },
    runs: runStore(),
    grants: grantStore(),
    hasSpec: async () => true,
    runtime: {
      agent: () => (overrides.controllerStatus === 'running'
        ? ({ id: 'portfolio-controller', status: 'running' } as unknown as Agent)
        : undefined),
      deliver: async (delivery) => {
        deliveries.push(delivery)
      },
      warn: (...args) => {
        overrides.warn?.push(args)
      },
    },
  }
}

test('the scheduler wakes the controller for a review-only or verification-retry-only feature', async () => {
  for (const candidate of [
    {
      workspace: '/ws/one',
      feature: 'alpha',
      ready: [] as string[],
      awaitingIntegration: ['alpha/01'],
    },
    {
      workspace: '/ws/one',
      feature: 'beta',
      ready: [] as string[],
      verificationRetry: ['beta/01'],
    },
  ]) {
    const deliveries: SessionNotificationDelivery[] = []
    const active = authority({ kind: 'selected', items: [{ workspace: '/ws/one', feature: candidate.feature }] })
    const deps = schedulerDeps({ authority: active, deliveries, candidates: [candidate] })
    const scheduler = createPortfolioAutoScheduler(deps, { now: () => NOW })
    const tick = await scheduler.tick()
    assert.equal(tick.status, 'prompted', `${candidate.feature} must wake the controller`)
    assert.deepEqual(tick.candidates, [candidate])
    assert.equal(deliveries.length, 1)
    const delivery = deliveries[0]!
    assertCompactWakeCard(delivery)
    assert.equal(delivery.target.kind, 'agent')
    assert.match(delivery.card.p, /need a run/u)
    assert.deepEqual(cardPairs(delivery), [
      {
        w: '/ws/one',
        f: candidate.feature,
        r: [],
        ...(candidate.awaitingIntegration === undefined ? {} : { i: ['alpha/01'] }),
        ...(candidate.verificationRetry === undefined ? {} : { y: ['beta/01'] }),
      },
    ], 'the card action fields carry the unchanged pending-only ready list plus the run trigger ids')
    if (candidate.awaitingIntegration !== undefined) {
      assert.match(delivery.card.p, /awaiting integration \(review\): alpha\/01/u)
    } else {
      assert.match(delivery.card.p, /awaiting verification retry: beta\/01/u)
      assert.match(delivery.card.n, /empty plan/u, 'the card tells the controller an empty plan is right for this pair')
    }
  }
})

test('the scheduler wakes an idle or cold controller once per candidate signature', async () => {
  const deliveries: SessionNotificationDelivery[] = []
  const active = authority({ kind: 'selected', items: [{ workspace: '/ws/one', feature: 'alpha' }] })
  const deps = schedulerDeps({ authority: active, deliveries })
  const scheduler = createPortfolioAutoScheduler(deps, { now: () => NOW })

  const first = await scheduler.tick()
  assert.equal(first.status, 'prompted')
  assert.equal(deliveries.length, 1)
  const delivery = deliveries[0]!
  assertCompactWakeCard(delivery)
  assert.match(delivery.card.p, /alpha \[ready Tasks: alpha\/01\]/u)

  const second = await scheduler.tick()
  assert.equal(second.status, 'already-prompted')
  assert.equal(deliveries.length, 1, 'the same ready set is not prompted twice')

  // A busy controller is never interrupted; the next idle sweep retries.
  const busyDeliveries: SessionNotificationDelivery[] = []
  const busy = createPortfolioAutoScheduler(schedulerDeps({
    authority: active,
    controllerStatus: 'running',
    deliveries: busyDeliveries,
  }), { now: () => NOW })
  assert.equal((await busy.tick()).status, 'busy')
  assert.equal(busyDeliveries.length, 0)

  // Revoking stops the sweep. A later, different grant wakes again.
  const revokedState: { version: 1; authority: PortfolioRunAuthorityRecord } = {
    version: 1,
    authority: active,
  }
  revokePortfolioRunAuthority(revokedState, { revokedBy: 'human:owner', now: NOW + 1000 })
  const revokedDeps = schedulerDeps({ authority: revokedState.authority, deliveries })
  const revokedScheduler = createPortfolioAutoScheduler(revokedDeps, { now: () => NOW + 1000 })
  assert.equal((await revokedScheduler.tick()).status, 'inactive')
  assert.equal(deliveries.length, 1)

  // A re-grant is one durable record (a new id and update time), not a new
  // record per read: the scheduler must deliver it as a fresh wake.
  const regrantedAuthority = authority({ kind: 'selected', items: [{ workspace: '/ws/one', feature: 'alpha' }] })
  deps.authorities.read = async () => ({ version: 1, authority: regrantedAuthority })
  const regranted = await scheduler.tick()
  assert.equal(regranted.status, 'prompted', 'a new grant/update time is a new signature')
  assert.equal(deliveries.length, 2)
})

test('a wake carries the state version and capturedAt of the live candidates at message generation', async () => {
  const deliveries: SessionNotificationDelivery[] = []
  const active = authority({ kind: 'selected', items: [{ workspace: '/ws/one', feature: 'alpha' }] })
  const candidates: PortfolioAutoScheduleCandidate[] = [
    { workspace: '/ws/one', feature: 'alpha', ready: ['alpha/01'] },
  ]
  const deps = schedulerDeps({ authority: active, deliveries, candidates })
  let clock = NOW
  const scheduler = createPortfolioAutoScheduler(deps, { now: () => clock, wakeRetryMs: 10_000 })

  assert.equal((await scheduler.tick()).status, 'prompted')
  const first = deliveries[0]!
  assertCompactWakeCard(first)
  assert.equal(first.card.ver, portfolioAutoScheduleStateVersion(candidates))
  assert.equal(first.card.at, new Date(NOW).toISOString())

  // After the tick scanned the state, and before the next message is
  // generated, the live readiness moves on: alpha/02 becomes ready. The next
  // wake must carry the post-change ready set, its version and the time those
  // values were read, never the snapshot the earlier scan saw.
  candidates[0] = { workspace: '/ws/one', feature: 'alpha', ready: ['alpha/01', 'alpha/02'] }
  clock += 10_000
  assert.equal((await scheduler.tick()).status, 'prompted')
  const second = deliveries[1]!
  assertCompactWakeCard(second)
  assert.equal(second.card.ver, portfolioAutoScheduleStateVersion(candidates))
  assert.notEqual(second.card.ver, first.card.ver, 'the changed state yields a different version')
  assert.equal(second.card.at, new Date(clock).toISOString())
  assert.match(second.card.p, /alpha\/01, alpha\/02/u, 'the card names the post-change ready Tasks')
  assert.deepEqual(cardPairs(second), [
    { w: '/ws/one', f: 'alpha', r: ['alpha/01', 'alpha/02'] },
  ])
})

test('the scheduler never wakes anyone when the authorized scope has no ready feature', async () => {
  const deliveries: SessionNotificationDelivery[] = []
  const scheduler = createPortfolioAutoScheduler(schedulerDeps({
    authority: authority({ kind: 'selected', items: [{ workspace: '/ws/one', feature: 'alpha' }] }),
    candidates: [],
    deliveries,
  }), { now: () => NOW })
  const result = await scheduler.tick()
  assert.equal(result.status, 'no-candidates')
  assert.equal(deliveries.length, 0)
})

test('a failed wake is not retried for the same candidate set until the backoff elapses', async () => {
  const active = authority({ kind: 'selected', items: [{ workspace: '/ws/one', feature: 'alpha' }] })
  const warnings: unknown[] = []
  let attempts = 0
  const deps = schedulerDeps({ authority: active, warn: warnings })
  deps.runtime.deliver = async () => {
    attempts += 1
    throw new Error('controller session is not resumable')
  }
  let clock = NOW
  const scheduler = createPortfolioAutoScheduler(deps, { now: () => clock })
  assert.equal((await scheduler.tick()).status, 'failed')
  assert.equal(attempts, 1)
  clock += 1000
  assert.equal((await scheduler.tick()).status, 'failed')
  assert.equal(attempts, 1, 'the identical wake is not retried during the backoff')
  clock += 31_000
  await scheduler.tick()
  assert.equal(attempts, 2, 'a later tick retries after the backoff')
  assert.equal(warnings.length, 2)
})

test('an unanswered wake is retried a bounded number of times and then exposed as woken-not-started', async () => {
  const deliveries: SessionNotificationDelivery[] = []
  const active = authority({ kind: 'selected', items: [{ workspace: '/ws/one', feature: 'alpha' }] })
  let clock = NOW
  const scheduler = createPortfolioAutoScheduler(schedulerDeps({ authority: active, deliveries }), {
    now: () => clock,
    wakeRetryMs: 10_000,
    maxWakeAttempts: 3,
  })

  const first = await scheduler.tick()
  assert.equal(first.status, 'prompted')
  assert.equal(deliveries.length, 1)
  let state = scheduler.snapshot()
  assert.equal(state?.awaitingStart, true, 'a delivered wake is readable as woken but not started')
  assert.equal(state?.wakeAttempts, 1)
  assert.equal(state?.maxWakeAttempts, 3)
  assert.equal(state?.lastWokenAt, new Date(NOW).toISOString())
  assert.equal(state?.nextRetryAt, new Date(NOW + 10_000).toISOString())
  assert.match(state?.message ?? '', /has not delegated/u)

  // Inside the retry window the same signature is not prompted again.
  clock += 9_999
  assert.equal((await scheduler.tick()).status, 'already-prompted')
  assert.equal(deliveries.length, 1)

  // The window elapses: the Host re-wakes the controller for the same candidates.
  clock += 1
  assert.equal((await scheduler.tick()).status, 'prompted')
  assert.equal(deliveries.length, 2)
  assert.equal(scheduler.snapshot()?.wakeAttempts, 2)

  // Third and last attempt.
  clock += 10_000
  assert.equal((await scheduler.tick()).status, 'prompted')
  assert.equal(deliveries.length, 3)

  // The retry budget is bounded: no further prompt is sent for this signature.
  clock += 10_000
  const exhausted = await scheduler.tick()
  assert.equal(exhausted.status, 'woken-not-started')
  assert.equal(deliveries.length, 3)
  clock += 10 * 60_000
  assert.equal((await scheduler.tick()).status, 'woken-not-started')
  assert.equal(deliveries.length, 3, 'the exhausted retry budget never deliveries again')

  state = scheduler.snapshot()
  assert.equal(state?.status, 'woken-not-started')
  assert.equal(state?.awaitingStart, true, 'the exhausted state is still readable as not started')
  assert.equal(state?.wakeAttempts, 3)
  assert.equal(state?.nextRetryAt, undefined)
  assert.match(state?.message ?? '', /has not delegated/u)
  assert.deepEqual(state?.candidates.map(candidate => candidate.feature), ['alpha'])
})

test('a changed candidate set clears the woken-not-started state and starts a fresh bounded retry', async () => {
  const deliveries: SessionNotificationDelivery[] = []
  const candidates: PortfolioAutoScheduleCandidate[] = [
    { workspace: '/ws/one', feature: 'alpha', ready: ['alpha/01'] },
  ]
  const active = authority({
    kind: 'selected',
    items: [
      { workspace: '/ws/one', feature: 'alpha' },
      { workspace: '/ws/one', feature: 'beta' },
    ],
  })
  let clock = NOW
  const scheduler = createPortfolioAutoScheduler(schedulerDeps({ authority: active, deliveries, candidates }), {
    now: () => clock,
    wakeRetryMs: 10_000,
    maxWakeAttempts: 1,
  })

  assert.equal((await scheduler.tick()).status, 'prompted')
  clock += 10_000
  assert.equal((await scheduler.tick()).status, 'woken-not-started')
  assert.equal(deliveries.length, 1)

  // The controller delegated alpha and a newly ready beta appears: that is a
  // new candidate signature, so the wake budget resets and beta is prompted.
  candidates.splice(0, candidates.length, { workspace: '/ws/one', feature: 'beta', ready: ['beta/01'] })
  // A newly ready feature is only noticed after a sweep; the budget-spent
  // state holds the idle backoff window open, so step past it first.
  clock += 1000
  assert.equal((await scheduler.tick()).status, 'prompted')
  assert.equal(deliveries.length, 2)
  assert.equal(scheduler.snapshot()?.wakeAttempts, 1)
  assert.equal(scheduler.snapshot()?.status, 'prompted')

  // Once no candidate is left the readable state says so and is not awaiting.
  candidates.splice(0, candidates.length)
  assert.equal((await scheduler.tick()).status, 'no-candidates')
  assert.equal(scheduler.snapshot()?.awaitingStart, false)
  assert.equal(scheduler.snapshot()?.wakeAttempts, 0)

test('the idle backoff skips duplicate scans yet still rescans when scheduling state changes', async () => {
  const deliveries: SessionNotificationDelivery[] = []
  const active = authority({
    kind: 'selected',
    items: [
      { workspace: '/ws/one', feature: 'alpha' },
      { workspace: '/ws/one', feature: 'beta' },
    ],
  })
  const candidates: PortfolioAutoScheduleCandidate[] = [
    { workspace: '/ws/one', feature: 'alpha', ready: ['alpha/01'] },
  ]
  const deps = schedulerDeps({ authority: active, deliveries, candidates })
  let specProbes = 0
  let readinessProbes = 0
  deps.hasSpec = async () => {
    specProbes += 1
    return true
  }
  const readiness = deps.tasks.readiness
  deps.tasks.readiness = async (input) => {
    readinessProbes += 1
    return readiness(input)
  }
  let clock = NOW
  const scheduler = createPortfolioAutoScheduler(deps, { now: () => clock })

  assert.equal((await scheduler.tick()).status, 'prompted')
  clock += 1000
  assert.equal((await scheduler.tick()).status, 'already-prompted')
  clock += 1000
  assert.equal((await scheduler.tick()).status, 'already-prompted')
  clock += 1000
  const idleProbes = { spec: specProbes, readiness: readinessProbes }
  assert.equal((await scheduler.tick()).status, 'already-prompted')
  assert.deepEqual(
    { spec: specProbes, readiness: readinessProbes },
    idleProbes,
    'a tick inside the idle backoff window does not probe the scope',
  )

  // A durable run-state change invalidates the backoff immediately: the run
  // record appears and the next tick scans without waiting for the timer.
  deps.runs.read = async () => ({
    version: 1,
    sessions: {},
    leases: {},
    runs: {
      '/ws/one\u0000alpha': {
        workspace: '/ws/one',
        feature: 'alpha',
        planningSessionId: 'main',
        status: 'running',
        startedAt: new Date(NOW).toISOString(),
        updatedAt: new Date(NOW).toISOString(),
        maxConcurrent: 1,
        tasks: {},
      },
    },
  })
  assert.equal((await scheduler.tick()).status, 'no-candidates')
  assert.equal(specProbes, idleProbes.spec + 2, 'the changed run state triggered a scan of both in-scope features')
  assert.equal(
    readinessProbes,
    idleProbes.readiness + 1,
    'the active run is skipped before readiness is read, beta is still checked',
  )

  // A candidate-set change on disk is still found once the backoff elapses.
  candidates.push({ workspace: '/ws/one', feature: 'beta', ready: ['beta/01'] })
  assert.equal((await scheduler.tick()).status, 'no-candidates', 'the backoff window still suppresses the probe')
  assert.equal(specProbes, idleProbes.spec + 2)
  clock += 60_000
  assert.equal((await scheduler.tick()).status, 'prompted')
  assert.equal(deliveries.length, 2, 'the newly ready in-scope feature was woken after the backoff')
  assert.equal(specProbes, idleProbes.spec + 4, 'the post-backoff sweep probed alpha and beta')

  // A changed ready Task set for the same feature is a changed wake signature:
  // the prompt names the ready Task ids, so it must not be swallowed as a
  // duplicate of the earlier prompt for the same pair.
  candidates[1] = { workspace: '/ws/one', feature: 'beta', ready: ['beta/01', 'beta/02'] }
  clock += 60_000
  assert.equal((await scheduler.tick()).status, 'prompted')
  assert.equal(deliveries.length, 3)
  assert.match(deliveries[2]!.card.p, /beta\/01, beta\/02/u, 'the new wake names the newly ready Task')
})

test('an idle sweep with no ready candidate also backs off', async () => {
  const deliveries: SessionNotificationDelivery[] = []
  const active = authority({ kind: 'selected', items: [{ workspace: '/ws/one', feature: 'alpha' }] })
  const deps = schedulerDeps({ authority: active, deliveries, candidates: [] })
  let specProbes = 0
  deps.hasSpec = async () => {
    specProbes += 1
    return true
  }
  let clock = NOW
  const scheduler = createPortfolioAutoScheduler(deps, { now: () => clock })

  assert.equal((await scheduler.tick()).status, 'no-candidates')
  for (let second = 0; second < 10; second += 1) {
    clock += 1000
    assert.equal((await scheduler.tick()).status, 'no-candidates')
  }
  assert.equal(deliveries.length, 0)
  assert.ok(
    specProbes <= 5,
    `ten idle seconds probed spec.md ${specProbes} times; without a backoff it is 11`,
  )
})
})

test('a draft ticket makes a feature ready only after set_execution pending', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-draft-'))
  const issues = join(root, '.scratch', 'demo', 'issues')
  await mkdir(issues, { recursive: true })
  await writeFile(join(root, '.scratch', 'demo', 'spec.md'), '# demo\n', 'utf8')
  await writeFile(
    join(issues, '01-draft.md'),
    '# 01: Draft task\n\n**What to build:** Build it.\n\n**Docs domain:** tasks\n\n'
      + '**Blocked by:** None\n\n**Status:** ready-for-agent\n',
    'utf8',
  )
  const ctx = { logger: { warn() {} } } as unknown as Context
  const workspace = {
    async requireBoundMain() {
      return { workspace: { root } }
    },
  } as unknown as WorkspaceOperations
  const tasks = createTaskOperations(ctx, workspace)
  const deps = {
    authority: authority({
      kind: 'selected' as const,
      items: [{ workspace: root, feature: 'demo' }],
    }),
    agent: AGENT,
    workspace: { list: async () => workspaceList([root]) },
    tasks,
    runs: runStore(),
    grants: grantStore(),
  }

  const draftScan = await scanPortfolioAutoSchedule(deps)
  assert.deepEqual(draftScan.candidates, [], 'a draft ticket is not a schedulable candidate')
  assert.equal(
    draftScan.skipped.find(row => row.workspace === root && row.feature === 'demo')?.reason,
    'no-ready-task',
  )

  const finalised = await tasks.setExecution({
    agent: AGENT,
    feature: 'demo',
    task: 'demo/01',
    state: 'pending',
    workspace: root,
  })
  assert.equal(finalised.task.ready, true)

  const readyScan = await scanPortfolioAutoSchedule(deps)
  assert.deepEqual(readyScan.candidates, [
    { workspace: root, feature: 'demo', ready: ['demo/01'] },
  ], 'the same feature becomes a candidate only after draft -> pending')
})

test('the shared predicate accepts review-only and verification-retry features without changing the ready list', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-run-intent-'))
  const reviewDir = join(root, '.scratch', 'review-only', 'issues')
  const verifyDir = join(root, '.scratch', 'verify-only', 'issues')
  const pendingDir = join(root, '.scratch', 'pending-only', 'issues')
  for (const directory of [reviewDir, verifyDir, pendingDir]) await mkdir(directory, { recursive: true })
  for (const name of ['review-only', 'verify-only', 'pending-only']) {
    await writeFile(join(root, '.scratch', name, 'spec.md'), `# ${name} spec\n`, 'utf8')
  }
  // A reviewed Task awaiting the run's integration step: no pending Task.
  await writeFile(
    join(reviewDir, '01-reviewed.md'),
    '# 01: Reviewed task\n\n**What to build:** Build it.\n\n**Blocked by:** None\n\n'
      + '**Status:** ready-for-agent\n\n**Execution:** review\n**Worker:** none\n**Reports:** 1:done\n\n'
      + '## Executions\n\n<!-- Execution reports append below this line. -->\n\n### Execution 1\n\n'
      + '- **Status:** done\n- **Worker:** worker-1\n- **Summary:** Built it.\n'
      + '- **Reference:** worker-session:review-only-worker\n',
    'utf8',
  )
  // A verification-failed blocked Task awaiting only a verification re-run.
  await writeFile(
    join(verifyDir, '01-verify.md'),
    '# 01: Verify task\n\n**What to build:** Build it.\n\n**Blocked by:** None\n\n'
      + '**Status:** ready-for-agent\n\n**Execution:** blocked\n**Worker:** none\n**Reports:** 2:blocked\n\n'
      + '## Executions\n\n<!-- Execution reports append below this line. -->\n\n### Execution 1\n\n'
      + '- **Status:** done\n- **Worker:** worker-1\n- **Summary:** Built it.\n'
      + '- **Reference:** worker-session:verify-only-worker\n\n### Execution 2\n\n'
      + '- **Status:** blocked\n- **Worker:** none\n- **Summary:** Post-integration verification failed.\n'
      + '- **Reference:** verification:verify-only/01\n',
    'utf8',
  )
  await writeFile(
    join(pendingDir, '01-pending.md'),
    '# 01: Pending task\n\n**What to build:** Build it.\n\n**Blocked by:** None\n\n'
      + '**Status:** ready-for-agent\n\n**Execution:** pending\n',
    'utf8',
  )
  const ctx = { logger: { warn() {} } } as unknown as Context
  const workspace = {
    async requireBoundMain() {
      return { workspace: { root } }
    },
  } as unknown as WorkspaceOperations
  const tasks = createTaskOperations(ctx, workspace)

  const readinessOf = (feature: string) => tasks.readiness({ agent: AGENT, feature, workspace: root })
  const review = await readinessOf('review-only')
  const verify = await readinessOf('verify-only')
  const pending = await readinessOf('pending-only')
  assert.equal(featureNeedsRun(review), true, 'a review-only feature needs a run')
  assert.equal(featureNeedsRun(verify), true, 'a verification-failed blocked feature needs a run')
  assert.equal(featureNeedsRun(pending), true)
  assert.deepEqual(featureRunIntent(review), {
    needsRun: true,
    triggers: ['awaiting-integration'],
    ready: [],
    awaitingIntegration: ['review-only/01'],
    verificationRetry: [],
  })
  assert.deepEqual(featureRunIntent(verify).triggers, ['verification-retry'])
  assert.deepEqual(featureRunIntent(verify).ready, [])
  assert.deepEqual(featureRunIntent(verify).verificationRetry, ['verify-only/01'])

  const scan = await scanPortfolioAutoSchedule({
    authority: authority({
      kind: 'selected',
      items: [
        { workspace: root, feature: 'pending-only' },
        { workspace: root, feature: 'review-only' },
        { workspace: root, feature: 'verify-only' },
      ],
    }),
    agent: AGENT,
    workspace: { list: async () => workspaceList([root]) },
    tasks,
    runs: runStore(),
    grants: grantStore(),
  })
  assert.deepEqual(scan.candidates, [
    { workspace: root, feature: 'pending-only', ready: ['pending-only/01'] },
    {
      workspace: root,
      feature: 'review-only',
      ready: [],
      awaitingIntegration: ['review-only/01'],
    },
    {
      workspace: root,
      feature: 'verify-only',
      ready: [],
      verificationRetry: ['verify-only/01'],
    },
  ], 'the snapshot ready list stays pending-only while the triggers name the reviewed / retried Tasks')
})

test('a conflict-blocked feature needs no run until requeue_integration moves it to review', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-conflict-'))
  const conflictDir = join(root, '.scratch', 'conflict-only', 'issues')
  const verifyDir = join(root, '.scratch', 'verify-only', 'issues')
  for (const directory of [conflictDir, verifyDir]) await mkdir(directory, { recursive: true })
  for (const name of ['conflict-only', 'verify-only']) {
    await writeFile(join(root, '.scratch', name, 'spec.md'), `# ${name} spec\n`, 'utf8')
  }
  // A Task blocked by an aborted merge conflict: nothing was merged, and the
  // conflict marker is the only thing that tells it apart from a verification
  // block.
  await writeFile(
    join(conflictDir, '01-conflict.md'),
    '# 01: Conflict task\n\n**What to build:** Build it.\n\n**Docs domain:** tasks\n\n**Blocked by:** None\n\n'
      + '**Status:** ready-for-agent\n\n**Execution:** blocked\n**Worker:** none\n**Reports:** 1:done; 2:blocked\n\n'
      + '## Executions\n\n<!-- Execution reports append below this line. -->\n\n### Execution 1\n\n'
      + '- **Status:** done\n- **Worker:** worker-1\n- **Summary:** Built it.\n'
      + '- **Reference:** worker-session:conflict-only-worker\n\n### Execution 2\n\n'
      + '- **Status:** blocked\n- **Worker:** none\n- **Summary:** Integration stopped for Task conflict-only/01: '
      + 'merge conflict for repository "repo-a".\n'
      + '- **Reference:** integration-conflict:conflict-only/01\n',
    'utf8',
  )
  // A verification-failed block keeps its own cause and its own run trigger.
  await writeFile(
    join(verifyDir, '01-verify.md'),
    '# 01: Verify task\n\n**What to build:** Build it.\n\n**Blocked by:** None\n\n'
      + '**Status:** ready-for-agent\n\n**Execution:** blocked\n**Worker:** none\n**Reports:** 2:blocked\n\n'
      + '## Executions\n\n<!-- Execution reports append below this line. -->\n\n### Execution 1\n\n'
      + '- **Status:** done\n- **Worker:** worker-1\n- **Summary:** Built it.\n'
      + '- **Reference:** worker-session:verify-only-worker\n\n### Execution 2\n\n'
      + '- **Status:** blocked\n- **Worker:** none\n- **Summary:** Post-integration verification failed.\n'
      + '- **Reference:** verification:verify-only/01\n',
    'utf8',
  )
  const ctx = { logger: { warn() {} } } as unknown as Context
  const workspace = {
    async requireBoundMain() {
      return { workspace: { root } }
    },
  } as unknown as WorkspaceOperations
  const tasks = createTaskOperations(ctx, workspace)

  const conflict = await tasks.readiness({ agent: AGENT, feature: 'conflict-only', workspace: root })
  assert.equal(conflict.tasks[0].blockedCause, 'integration-conflict')
  assert.equal(featureNeedsRun(conflict), false,
    'a conflict-class blocked feature is not a run entry before the explicit declaration')
  assert.deepEqual(featureRunIntent(conflict), {
    needsRun: false,
    triggers: [],
    ready: [],
    awaitingIntegration: [],
    verificationRetry: [],
  })
  const verify = await tasks.readiness({ agent: AGENT, feature: 'verify-only', workspace: root })
  assert.equal(verify.tasks[0].blockedCause, 'verification-failed',
    'the verification block keeps its own, distinct cause')
  assert.equal(featureNeedsRun(verify), true, 'the verification retry path is unchanged')

  const deps = () => ({
    authority: authority({
      kind: 'selected' as const,
      items: [{ workspace: root, feature: 'conflict-only' }],
    }),
    agent: AGENT,
    workspace: { list: async () => workspaceList([root]) },
    tasks,
    runs: runStore(),
    grants: grantStore(),
  })
  const blockedScan = await scanPortfolioAutoSchedule(deps())
  assert.deepEqual(blockedScan.candidates, [], 'a conflict-blocked feature is not auto-scheduled')
  assert.equal(
    blockedScan.skipped.find(row => row.workspace === root && row.feature === 'conflict-only')?.reason,
    'no-ready-task',
  )

  // A verification block can never be requeued through the conflict exit.
  await assert.rejects(
    tasks.requeueIntegration({
      agent: AGENT,
      feature: 'verify-only',
      task: 'verify-only/01',
      resolution: 'Resolved the conflict.',
      evidence: 'merge commit 0123456',
      workspace: root,
    }),
    /verification retry|not a merge conflict/u,
    'requeue_integration refuses a verification-failed block',
  )

  const resolution = 'Merged the requirement branch into the task branch and resolved src/widget.ts by hand.'
  const evidence = 'task branch head 89abcdef; pnpm typecheck && pnpm test: pass'
  const requeued = await tasks.requeueIntegration({
    agent: AGENT,
    feature: 'conflict-only',
    task: 'conflict-only/01',
    resolution,
    evidence,
    workspace: root,
  })
  assert.equal(requeued.task.execution, 'review', 'the declaration pushes the ticket back to awaiting integration')
  assert.equal(requeued.task.worker, 'none')
  assert.equal(requeued.task.blockedCause, undefined, 'review is not a blocked state')
  assert.equal(requeued.task.executionEntries.length, 3)
  const entry = requeued.task.executionEntries[2]
  assert.equal(entry.status, 'requeued', 'the declaration is a readable event, not a Worker report')
  assert.equal(entry.worker, 'none', 'no invented Worker and no fake running hop')
  assert.equal(entry.summary, resolution)
  assert.equal(entry.reference, 'integration-requeue:conflict-only/01')
  assert.deepEqual(entry.verification, [evidence])
  assert.equal(requeued.task.reportsSummary, '1:done; 2:blocked; 3:requeued')

  const after = await tasks.readiness({ agent: AGENT, feature: 'conflict-only', workspace: root })
  assert.equal(featureNeedsRun(after), true, 'the explicit declaration makes the feature a run entry')
  assert.deepEqual(featureRunIntent(after), {
    needsRun: true,
    triggers: ['awaiting-integration'],
    ready: [],
    awaitingIntegration: ['conflict-only/01'],
    verificationRetry: [],
  })
  const requeuedScan = await scanPortfolioAutoSchedule(deps())
  assert.deepEqual(requeuedScan.candidates, [
    {
      workspace: root,
      feature: 'conflict-only',
      ready: [],
      awaitingIntegration: ['conflict-only/01'],
    },
  ], 'the same feature becomes an auto-schedule candidate only after the declaration')

  // The exit is one-way: the ticket is no longer blocked, so a second
  // declaration cannot append a duplicate record.
  await assert.rejects(
    tasks.requeueIntegration({
      agent: AGENT,
      feature: 'conflict-only',
      task: 'conflict-only/01',
      resolution,
      evidence,
      workspace: root,
    }),
    /is review, not blocked/u,
  )
})

test('the auto-schedule scan skips archived features in both all and selected scopes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-archived-'))
  await feature(root, 'alpha', { tickets: ['01'] })
  await feature(root, 'beta', { tickets: ['01'] })
  await writeFile(
    join(root, '.scratch', 'alpha', '.archive.json'),
    `${JSON.stringify({ archivedAt: '2026-12-19T10:00:00.000Z', archivedBy: 'planning-session' })}\n`,
    'utf8',
  )

  const all = await scanPortfolioAutoSchedule({
    authority: authority({ kind: 'all' }),
    agent: AGENT,
    workspace: { list: async () => workspaceList([root]) },
    tasks: { readiness: readiness({ alpha: ['alpha/01'], beta: ['beta/01'] }) },
    runs: runStore(),
    grants: grantStore(),
  })
  assert.deepEqual(all.candidates.map(candidate => candidate.feature), ['beta'])
  assert.deepEqual(all.skipped.filter(skip => skip.reason === 'archived'), [
    { workspace: root, feature: 'alpha', reason: 'archived' },
  ])

  // A selected authority scope that names the archived pair still skips it.
  const selected = await scanPortfolioAutoSchedule({
    authority: authority({
      kind: 'selected',
      items: [
        { workspace: root, feature: 'alpha' },
        { workspace: root, feature: 'beta' },
      ],
    }),
    agent: AGENT,
    workspace: { list: async () => workspaceList([root]) },
    tasks: { readiness: readiness({ alpha: ['alpha/01'], beta: ['beta/01'] }) },
    runs: runStore(),
    grants: grantStore(),
  })
  assert.deepEqual(selected.candidates.map(candidate => candidate.feature), ['beta'])
  assert.deepEqual(selected.skipped.filter(skip => skip.reason === 'archived'), [
    { workspace: root, feature: 'alpha', reason: 'archived' },
  ])
})

/**
 * The workspace-bound Task operations used by the schedulability tests: the
 * real ticket parser reads the real `.scratch/` files, so the verdict is
 * computed from the same inputs the controller uses.
 */
function realTasks(root: string) {
  const ctx = { logger: { warn() {} } } as unknown as Context
  const workspace = {
    async requireBoundMain() {
      return { workspace: { root } }
    },
  } as unknown as WorkspaceOperations
  return createTaskOperations(ctx, workspace)
}

function ticket(options: {
  number: string
  title: string
  docsDomain?: string
  execution?: string
  blockedBy?: string
}): string {
  return [
    `# ${options.number}: ${options.title}`,
    '',
    `**What to build:** Build ${options.title}.`,
    '',
    ...(options.docsDomain === undefined ? [] : [`**Docs domain:** ${options.docsDomain}`, '']),
    `**Blocked by:** ${options.blockedBy ?? 'None (can start immediately)'}`,
    '',
    '**Status:** ready-for-agent',
    '',
    ...(options.execution === undefined ? [] : [`**Execution:** ${options.execution}`, '']),
  ].join('\n')
}

test('a migrated feature with tickets but no spec.md is reported as missing its spec, not silently skipped', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-migrated-'))
  const issues = join(root, '.scratch', 'demo', 'issues')
  await mkdir(issues, { recursive: true })
  for (const number of ['01', '02', '03', '04']) {
    await writeFile(
      join(issues, `${number}-task.md`),
      ticket({ number, title: `Migrated task ${number}`, execution: 'pending' }),
      'utf8',
    )
  }
  const deps: PortfolioAutoSchedulerDeps = {
    ...schedulerDeps({
      authority: authority({ kind: 'all' }),
      candidates: [
        { workspace: root, feature: 'demo', ready: ['demo/01', 'demo/02', 'demo/03', 'demo/04'] },
      ],
    }),
    workspace: { list: async () => workspaceList([root]) },
    hasSpec: async () => false,
  }

  const scan = await scanPortfolioAutoSchedule({
    authority: authority({ kind: 'all' }),
    agent: AGENT,
    workspace: deps.workspace,
    tasks: deps.tasks,
    runs: deps.runs,
    grants: deps.grants,
    hasSpec: async () => false,
  })
  assert.deepEqual(scan.candidates, [], 'four pending tickets are not enough without a spec')
  assert.equal(scan.skipped[0]?.reason, 'spec-missing')
  assert.match(scan.skipped[0]?.detail ?? '', /demo.*no spec\.md.*\/workspace-to-spec/u)
  assert.deepEqual(scan.unschedulable, [{
    workspace: root,
    feature: 'demo',
    schedulability: {
      feature: 'demo',
      schedulable: false,
      reason: 'spec-missing',
      nextStep: 'write-spec',
    },
  }])
  assert.match(scan.message, /Not schedulable/u)
  assert.match(scan.message, /spec\.md/u)
  assert.match(scan.message, /\/workspace-to-spec/u)

  // The scheduler's readable state carries the same verdict instead of the
  // old silent "No feature ... needs a run right now".
  const warnings: unknown[] = []
  deps.runtime.warn = (...args) => { warnings.push(args) }
  let clock = NOW
  const scheduler = createPortfolioAutoScheduler(deps, { now: () => clock })
  const first = await scheduler.tick()
  assert.equal(first.status, 'no-candidates')
  assert.match(first.message, /Not schedulable/u)
  assert.match(first.message, /\/workspace-to-spec/u)
  assert.deepEqual(first.unschedulable.map(row => row.schedulability.reason), ['spec-missing'])
  assert.deepEqual(scheduler.snapshot()?.unschedulable.map(row => row.feature), ['demo'])
  assert.equal(warnings.length, 1, 'the unschedulable feature is logged once')
  clock += 1000
  await scheduler.tick()
  assert.equal(warnings.length, 1, 'the same unschedulable set is not re-logged every tick')
  scheduler.stop()
})

test('an empty Workspace says the missing piece is the spec, not the tickets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-empty-workspace-'))
  await mkdir(join(root, '.scratch'), { recursive: true })
  const authorityRecord = authority({ kind: 'all' })
  const deps: PortfolioAutoSchedulerDeps = {
    controller: {
      read: async () => ({
        version: 1,
        controller: {
          sessionId: 'portfolio-controller',
          name: 'portfolio-controller',
          createdAt: new Date(NOW).toISOString(),
          updatedAt: new Date(NOW).toISOString(),
        },
      }),
    },
    authorities: { read: async () => ({ version: 1, authority: authorityRecord }) },
    workspace: { list: async () => workspaceList([root]) },
    tasks: { readiness: readiness({}) },
    runs: runStore(),
    grants: grantStore(),
    runtime: {
      agent: () => undefined,
      deliver: async () => {
        throw new Error('an empty Workspace must never be woken for a run')
      },
      warn: () => {},
    },
  }
  const scan = await scanPortfolioAutoSchedule({
    authority: authorityRecord,
    agent: AGENT,
    workspace: deps.workspace,
    tasks: deps.tasks,
    runs: deps.runs,
    grants: deps.grants,
  })
  assert.deepEqual(scan.candidates, [])
  assert.deepEqual(scan.unschedulable.map(row => [row.workspace, row.feature, row.schedulability.reason]), [
    [root, '*', 'spec-missing'],
  ])
  assert.match(scan.message, /no feature\/spec under \.scratch\//u)
  assert.match(scan.message, /missing piece is the spec, not the tickets/u)
  assert.match(scan.message, /\/workspace-to-spec/u)

  const scheduler = createPortfolioAutoScheduler(deps, { now: () => NOW })
  const tick = await scheduler.tick()
  assert.equal(tick.status, 'no-candidates')
  assert.match(tick.message, /missing piece is the spec, not the tickets/u)
  assert.deepEqual(tick.unschedulable.map(row => row.feature), ['*'])
  scheduler.stop()
})

test('non-compliant tickets are reported by field, not merged into "no ready task"', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-non-compliant-'))
  const issues = join(root, '.scratch', 'demo', 'issues')
  await mkdir(issues, { recursive: true })
  await writeFile(join(root, '.scratch', 'demo', 'spec.md'), '# demo spec\n', 'utf8')
  // An illegal Execution value and no Docs domain line: two named defects.
  await writeFile(
    join(issues, '01-broken.md'),
    ticket({ number: '01', title: 'Broken task', execution: 'started' }),
    'utf8',
  )
  const tasks = realTasks(root)
  const scan = await scanPortfolioAutoSchedule({
    authority: authority({
      kind: 'selected',
      items: [{ workspace: root, feature: 'demo' }],
    }),
    agent: AGENT,
    workspace: { list: async () => workspaceList([root]) },
    tasks,
    runs: runStore(),
    grants: grantStore(),
  })
  assert.deepEqual(scan.candidates, [])
  assert.equal(scan.skipped[0]?.reason, 'tickets-non-compliant')
  const verdict = scan.unschedulable[0]?.schedulability
  assert.equal(verdict?.reason, 'tickets-non-compliant')
  assert.equal(verdict?.nextStep, 'fix-tickets')
  assert.deepEqual(verdict?.problems, [
    { ticket: 'demo/01', code: 'invalid-execution' },
    { ticket: 'demo/01', code: 'missing-docs-domain' },
  ])
  assert.match(scan.message, /Docs domain/u)
  assert.match(scan.message, /Execution/u)
})

test('a spec with no ticket files is reported as missing tickets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-no-tickets-'))
  await mkdir(join(root, '.scratch', 'demo', 'issues'), { recursive: true })
  await writeFile(join(root, '.scratch', 'demo', 'spec.md'), '# demo spec\n', 'utf8')
  const scan = await scanPortfolioAutoSchedule({
    authority: authority({
      kind: 'selected',
      items: [{ workspace: root, feature: 'demo' }],
    }),
    agent: AGENT,
    workspace: { list: async () => workspaceList([root]) },
    tasks: realTasks(root),
    runs: runStore(),
    grants: grantStore(),
  })
  assert.equal(scan.skipped[0]?.reason, 'no-tickets')
  assert.equal(scan.unschedulable[0]?.schedulability.reason, 'no-tickets')
  assert.match(scan.message, /no tickets/u)
  assert.match(scan.message, /\/workspace-to-tickets/u)
})

test('a spec-only feature without an issues directory is listed and reported as missing tickets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-spec-only-'))
  await mkdir(join(root, '.scratch', 'spec-only'), { recursive: true })
  await writeFile(join(root, '.scratch', 'spec-only', 'spec.md'), '# spec-only spec\n', 'utf8')
  const scan = await scanPortfolioAutoSchedule({
    authority: authority({ kind: 'all' }),
    agent: AGENT,
    workspace: { list: async () => workspaceList([root]) },
    tasks: realTasks(root),
    runs: runStore(),
    grants: grantStore(),
  })
  assert.deepEqual(scan.candidates, [])
  assert.equal(scan.skipped[0]?.reason, 'no-tickets')
  assert.equal(scan.unschedulable[0]?.schedulability.reason, 'no-tickets')
  assert.match(scan.message, /\/workspace-to-tickets/u)
})

test('a compliant pending ticket keeps scheduling unchanged and its Docs domain is not a gate', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-compliant-'))
  const issues = join(root, '.scratch', 'demo', 'issues')
  await mkdir(issues, { recursive: true })
  await writeFile(join(root, '.scratch', 'demo', 'spec.md'), '# demo spec\n', 'utf8')
  await writeFile(
    join(issues, '01-ready.md'),
    ticket({ number: '01', title: 'Ready task', docsDomain: 'tasks', execution: 'pending' }),
    'utf8',
  )
  const scan = await scanPortfolioAutoSchedule({
    authority: authority({
      kind: 'selected',
      items: [{ workspace: root, feature: 'demo' }],
    }),
    agent: AGENT,
    workspace: { list: async () => workspaceList([root]) },
    tasks: realTasks(root),
    runs: runStore(),
    grants: grantStore(),
  })
  assert.deepEqual(scan.candidates, [
    { workspace: root, feature: 'demo', ready: ['demo/01'] },
  ], 'a spec plus one ready compliant ticket is still exactly what admission requires')
  assert.deepEqual(scan.unschedulable, [])
})

test('the wake card names the unschedulable features without making them candidates', () => {
  const record = authority({
    kind: 'selected',
    items: [{ workspace: '/ws/one', feature: 'alpha' }],
  })
  const notification = buildPortfolioAutoScheduleNotification({
    authority: record,
    controllerSessionId: 'portfolio-controller',
    candidates: [{ workspace: '/ws/one', feature: 'alpha', ready: ['alpha/01'] }],
    unschedulable: [{
      workspace: '/ws/one',
      feature: 'demo',
      schedulability: {
        feature: 'demo',
        schedulable: false,
        reason: 'spec-missing',
        nextStep: 'write-spec',
      },
    }],
    language: 'zh',
  })
  assert.match(notification.preview, /cannot start a run right now/u)
  assert.match(notification.preview, /demo/u)
  assert.match(notification.preview, /workspace-to-spec/u)
  assert.deepEqual(notification.actions?.ws, [
    { w: '/ws/one', f: 'alpha', r: ['alpha/01'] },
  ], 'the candidate field names ready pairs only')
  assert.deepEqual(notification.actions?.un, [
    { w: '/ws/one', f: 'demo', why: 'spec-missing' },
  ], 'the unschedulable pair appears in its own field with the shared reason')
})

async function dependencyFeature(
  root: string,
  name: string,
  options: { dependsOn?: string; tickets?: Array<[string, string]> } = {},
): Promise<void> {
  const directory = join(root, '.scratch', name)
  await mkdir(join(directory, 'issues'), { recursive: true })
  await writeFile(join(directory, 'spec.md'), [
    `# ${name} spec`,
    '',
    ...(options.dependsOn === undefined ? [] : [`**Depends on:** ${options.dependsOn}`]),
    '',
  ].join('\n'), 'utf8')
  for (const [number, execution] of options.tickets ?? []) {
    await writeFile(join(directory, 'issues', `${number}-task.md`), [
      `# ${number}: task`,
      '',
      `**Execution:** ${execution}`,
      '',
    ].join('\n'), 'utf8')
  }
}

function dependencyScan(
  root: string,
  ready: Record<string, string[]>,
  readers: {
    readReview?: (workspace: string, feature: string) => Promise<{ verdict: string; reviewedTaskIds: readonly string[] } | undefined>
    isArchived?: (workspace: string, feature: string) => Promise<boolean>
  } = {},
) {
  return {
    authority: authority({ kind: 'all' }),
    agent: AGENT,
    workspace: { list: async () => workspaceList([root]) },
    tasks: { readiness: readiness(ready) },
    runs: runStore(),
    grants: grantStore(),
    dependencyReaders: {
      readReview: readers.readReview ?? (async () => undefined),
      ...(readers.isArchived === undefined ? {} : { isArchived: readers.isArchived }),
    },
  }
}

test('an unfinished provider keeps the dependent out of the sweep with dependency-waiting', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-dependency-waiting-'))
  await dependencyFeature(root, 'demo', { dependsOn: 'alpha', tickets: [['01', 'pending']] })
  await dependencyFeature(root, 'alpha', { tickets: [['01', 'done'], ['02', 'pending']] })
  const scan = await scanPortfolioAutoSchedule(dependencyScan(root, { demo: ['demo/01'] }))

  assert.equal(scan.candidates.some(candidate => candidate.feature === 'demo'), false)
  const skipped = scan.skipped.find(row => row.feature === 'demo')
  assert.equal(skipped?.reason, 'dependency-waiting')
  assert.match(skipped?.detail ?? '', /alpha: 1\/2 tickets done, overall review not passed/u)
  const row = scan.unschedulable.find(candidate => candidate.feature === 'demo')
  assert.equal(row?.schedulability.reason, 'dependency-waiting')
  assert.match(scan.message, /alpha: 1\/2 tickets done/u)
})

test('a done provider with a pass review makes the dependent schedulable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-dependency-satisfied-'))
  await dependencyFeature(root, 'demo', { dependsOn: 'alpha', tickets: [['01', 'pending']] })
  await dependencyFeature(root, 'alpha', { tickets: [['01', 'done']] })
  const scan = await scanPortfolioAutoSchedule(dependencyScan(
    root,
    { demo: ['demo/01'] },
    { readReview: async (_workspace, feature) => (feature === 'alpha'
      ? { verdict: 'pass', reviewedTaskIds: ['alpha/01'] }
      : undefined) },
  ))
  assert.deepEqual(scan.candidates.map(candidate => candidate.feature), ['demo'])
  assert.equal(scan.skipped.some(row => row.reason.startsWith('dependency-')), false)
})

test('an archived provider satisfies the dependency', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-dependency-archived-'))
  await dependencyFeature(root, 'demo', { dependsOn: 'alpha', tickets: [['01', 'pending']] })
  await dependencyFeature(root, 'alpha', { tickets: [['01', 'pending']] })
  const scan = await scanPortfolioAutoSchedule(dependencyScan(
    root,
    { demo: ['demo/01'] },
    { isArchived: async (_workspace, feature) => feature === 'alpha' },
  ))
  assert.deepEqual(scan.candidates.map(candidate => candidate.feature), ['demo'])
})

test('a compacted feature is skipped by both scopes and the archive root is never a feature', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-compacted-'))
  await feature(root, 'alpha', { tickets: ['01'] })
  await feature(root, 'beta', { tickets: ['01'] })
  // Compact exactly like WorkspaceOperations.archiveFeature: the live
  // directory keeps only the marker, the spec / issues move to .scratch/archive.
  await moveFeatureContentToArchive(root, 'alpha')
  await writeFeatureArchiveMarker(root, 'alpha', {
    archivedAt: '2026-12-19T10:00:00.000Z',
    archivedBy: 'planning-session',
  })

  const all = await scanPortfolioAutoSchedule({
    authority: authority({ kind: 'all' }),
    agent: AGENT,
    workspace: { list: async () => workspaceList([root]) },
    tasks: { readiness: readiness({ alpha: ['alpha/01'], beta: ['beta/01'] }) },
    runs: runStore(),
    grants: grantStore(),
  })
  assert.deepEqual(all.candidates.map(candidate => candidate.feature), ['beta'])
  assert.equal(
    all.skipped.some(row => row.feature === 'alpha'),
    false,
    'the compacted feature has no live spec / issues, so the all scan never even enumerates it',
  )
  assert.equal(
    all.skipped.some(row => row.feature === 'archive'),
    false,
    'the reserved archive root is not a feature',
  )

  // A selected scope that still names the compacted pair skips it by marker.
  const selected = await scanPortfolioAutoSchedule({
    authority: authority({
      kind: 'selected',
      items: [
        { workspace: root, feature: 'alpha' },
        { workspace: root, feature: 'beta' },
      ],
    }),
    agent: AGENT,
    workspace: { list: async () => workspaceList([root]) },
    tasks: { readiness: readiness({ alpha: ['alpha/01'], beta: ['beta/01'] }) },
    runs: runStore(),
    grants: grantStore(),
  })
  assert.deepEqual(selected.candidates.map(candidate => candidate.feature), ['beta'])
  assert.deepEqual(selected.skipped.filter(skip => skip.reason === 'archived'), [
    { workspace: root, feature: 'alpha', reason: 'archived' },
  ])
})

test('the one-way lock keeps the dependent schedulable after the provider adds a ticket', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-dependency-lock-'))
  await dependencyFeature(root, 'demo', { dependsOn: 'alpha', tickets: [['01', 'pending']] })
  // 01 was done and reviewed; 02 is the later ticket that makes the provider
  // unfinished again. The durable pass review on 01 is the one-way lock.
  await dependencyFeature(root, 'alpha', { tickets: [['01', 'done'], ['02', 'pending']] })
  const scan = await scanPortfolioAutoSchedule(dependencyScan(
    root,
    { demo: ['demo/01'] },
    { readReview: async (_workspace, feature) => (feature === 'alpha'
      ? { verdict: 'pass', reviewedTaskIds: ['alpha/01'] }
      : undefined) },
  ))
  assert.deepEqual(scan.candidates.map(candidate => candidate.feature), ['demo'])
})

test('a feature dependency cycle reports the full path and schedules neither feature', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-dependency-cycle-'))
  await dependencyFeature(root, 'a', { dependsOn: 'b', tickets: [['01', 'pending']] })
  await dependencyFeature(root, 'b', { dependsOn: 'a', tickets: [['01', 'pending']] })
  const scan = await scanPortfolioAutoSchedule(dependencyScan(root, { a: ['a/01'], b: ['b/01'] }))

  assert.deepEqual(scan.candidates, [])
  const reasons = scan.skipped.filter(row => row.feature === 'a' || row.feature === 'b')
  assert.equal(reasons.length, 2)
  for (const row of reasons) {
    assert.equal(row.reason, 'dependency-cycle')
    assert.match(row.detail ?? '', /a -> b -> a/u)
  }
  for (const row of scan.unschedulable) {
    assert.equal(row.schedulability.reason, 'dependency-cycle')
    assert.deepEqual(row.schedulability.dependency?.path, ['a', 'b', 'a'])
  }
})

test('a feature dependency cycle leaves one spec repair request naming the path and involved features, and recovers after the spec edit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-feature-cycle-repair-'))
  await dependencyFeature(root, 'a', { dependsOn: 'b', tickets: [['01', 'pending']] })
  await dependencyFeature(root, 'b', { dependsOn: 'a', tickets: [['01', 'pending']] })
  const scan = await scanPortfolioAutoSchedule(dependencyScan(root, { a: ['a/01'], b: ['b/01'] }))
  assert.deepEqual(scan.candidates, [])
  assert.deepEqual(
    scan.unschedulable.map(row => row.schedulability.reason),
    ['dependency-cycle', 'dependency-cycle'],
  )
  const facts = dependencyGraphRepairFacts(scan.unschedulable[0]!.schedulability)
  assert.ok(facts, 'the exported projection covers a feature-level cycle')
  assert.match(facts.phenomenon, /a -> b -> a/u)
  assert.match(facts.phenomenon, /Features involved: a, b\./u)
  assert.match(facts.evidence, /Depends on/u)
  assert.match(facts.suggestion, /Depends on/u)
  assert.doesNotMatch(facts.suggestion, /Blocked by/u)

  const ledger: RepairRequestState = { version: 1, requests: {} }
  let writes = 0
  const store = {
    read: async () => ({ version: 1 as const, requests: { ...ledger.requests } }),
    run: async <T>(mutate: (state: RepairRequestState) => Promise<T>): Promise<T> => {
      writes += 1
      return await mutate(ledger)
    },
  }
  const recorded = await recordDependencyGraphRepairs({
    unschedulable: scan.unschedulable,
    requestedBy: 'portfolio-controller',
    store,
    now: NOW,
  })
  assert.equal(recorded.length, 1, 'the cycle is one defect and leaves one row for the Domain Lead')
  assert.equal(Object.keys(ledger.requests).length, 1)
  const request = recorded[0]!
  assert.equal(request.workspace, root)
  assert.equal(request.feature, 'a', 'the request is anchored on the first member present')
  assert.equal(request.task, 'a')
  assert.equal(request.kind, 'spec')
  assert.equal(request.risk, 'routine')
  assert.equal(request.status, 'open')
  assert.match(request.phenomenon, /a -> b -> a/u)
  assert.match(request.phenomenon, /Features involved: a, b\./u)
  assert.match(request.evidence, /\.scratch\/a\/spec\.md/u)
  assert.match(request.evidence, /\.scratch\/b\/spec\.md/u)
  assert.match(request.suggestion, /Depends on/u)

  await recordDependencyGraphRepairs({
    unschedulable: scan.unschedulable,
    requestedBy: 'portfolio-controller',
    store,
    now: NOW + 1000,
  })
  assert.equal(writes, 1, 'an unchanged cycle request is not rewritten')

  // The Domain Lead removes the declarations: the very next judgement recovers.
  await writeFile(join(root, '.scratch', 'a', 'spec.md'), '# a spec\n\n**Depends on:** None\n', 'utf8')
  await writeFile(join(root, '.scratch', 'b', 'spec.md'), '# b spec\n\n**Depends on:** None\n', 'utf8')
  const recovered = await scanPortfolioAutoSchedule(dependencyScan(root, { a: ['a/01'], b: ['b/01'] }))
  assert.deepEqual(recovered.candidates, [
    { workspace: root, feature: 'a', ready: ['a/01'] },
    { workspace: root, feature: 'b', ready: ['b/01'] },
  ])
  assert.deepEqual(recovered.unschedulable, [])
})

test('an unresolved feature dependency leaves one spec repair request naming the missing feature, and recovers after the spec edit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-feature-missing-repair-'))
  await dependencyFeature(root, 'demo', { dependsOn: 'missing-feature', tickets: [['01', 'pending']] })
  const scan = await scanPortfolioAutoSchedule(dependencyScan(root, { demo: ['demo/01'] }))
  assert.deepEqual(scan.candidates, [])
  const row = scan.unschedulable.find(candidate => candidate.feature === 'demo')
  assert.equal(row?.schedulability.reason, 'dependency-unresolved')
  const facts = dependencyGraphRepairFacts(row!.schedulability)
  assert.ok(facts, 'the exported projection covers a feature-level unresolved reference')
  assert.match(facts.phenomenon, /Missing feature: missing-feature\./u)
  assert.match(facts.phenomenon, /Features involved: demo, missing-feature\./u)
  assert.match(facts.evidence, /\.scratch\/demo\/spec\.md/u)
  assert.match(facts.evidence, /\.scratch\/missing-feature/u)
  assert.match(facts.suggestion, /Depends on/u)
  assert.doesNotMatch(facts.suggestion, /Blocked by/u)

  const ledger: RepairRequestState = { version: 1, requests: {} }
  const store = {
    read: async () => ({ version: 1 as const, requests: { ...ledger.requests } }),
    run: async <T>(mutate: (state: RepairRequestState) => Promise<T>): Promise<T> => await mutate(ledger),
  }
  const recorded = await recordDependencyGraphRepairs({
    unschedulable: scan.unschedulable,
    requestedBy: 'portfolio-controller',
    store,
    now: NOW,
  })
  assert.equal(recorded.length, 1)
  const request = recorded[0]!
  assert.equal(request.feature, 'demo')
  assert.equal(request.kind, 'spec')
  assert.equal(request.risk, 'routine')
  assert.match(request.phenomenon, /Missing feature: missing-feature\./u)
  assert.match(request.phenomenon, /Features involved: demo, missing-feature\./u)
  assert.match(request.evidence, /\.scratch\/missing-feature/u)
  assert.match(request.suggestion, /Depends on/u)

  // The Domain Lead removes the missing declaration: the next judgement recovers.
  await writeFile(join(root, '.scratch', 'demo', 'spec.md'), '# demo spec\n\n**Depends on:** None\n', 'utf8')
  const recovered = await scanPortfolioAutoSchedule(dependencyScan(root, { demo: ['demo/01'] }))
  assert.deepEqual(recovered.candidates, [
    { workspace: root, feature: 'demo', ready: ['demo/01'] },
  ])
  assert.deepEqual(recovered.unschedulable, [])
})

test('a cross-Workspace Depends on is reported, never silently skipped', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-dependency-cross-'))
  await dependencyFeature(root, 'demo', { dependsOn: 'other-workspace/alpha', tickets: [['01', 'pending']] })
  const scan = await scanPortfolioAutoSchedule(dependencyScan(root, { demo: ['demo/01'] }))
  assert.deepEqual(scan.candidates, [])
  const skipped = scan.skipped.find(row => row.feature === 'demo')
  assert.equal(skipped?.reason, 'dependency-cross-workspace')
  assert.match(skipped?.detail ?? '', /other-workspace\/alpha/u)
  assert.equal(scan.unschedulable.find(row => row.feature === 'demo')?.schedulability.reason, 'dependency-cross-workspace')
})

test('an unresolved Depends on is dependency-unresolved, not no-ready-ticket', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-dependency-missing-'))
  await dependencyFeature(root, 'demo', { dependsOn: 'missing-feature', tickets: [['01', 'pending']] })
  const scan = await scanPortfolioAutoSchedule(dependencyScan(root, { demo: ['demo/01'] }))
  assert.deepEqual(scan.candidates, [])
  const skipped = scan.skipped.find(row => row.feature === 'demo')
  assert.equal(skipped?.reason, 'dependency-unresolved')
  assert.match(skipped?.detail ?? '', /missing-feature/u)
})

/** Write three pending tickets that form the cycle 01 → 02 → 03 → 01. */
async function writeCycle(root: string): Promise<void> {
  const issues = join(root, '.scratch', 'demo', 'issues')
  await mkdir(issues, { recursive: true })
  await writeFile(join(root, '.scratch', 'demo', 'spec.md'), '# demo spec\n', 'utf8')
  await writeFile(
    join(issues, '01-task.md'),
    ticket({ number: '01', title: 'Cycle one', docsDomain: 'tasks', execution: 'pending', blockedBy: '02' }),
    'utf8',
  )
  await writeFile(
    join(issues, '02-task.md'),
    ticket({ number: '02', title: 'Cycle two', docsDomain: 'tasks', execution: 'pending', blockedBy: '03' }),
    'utf8',
  )
  await writeFile(
    join(issues, '03-task.md'),
    ticket({ number: '03', title: 'Cycle three', docsDomain: 'tasks', execution: 'pending', blockedBy: '01' }),
    'utf8',
  )
}

test('a dependency cycle is skipped with the same verdict and full path the panel shows', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-cycle-'))
  await writeCycle(root)
  const scan = await scanPortfolioAutoSchedule({
    authority: authority({
      kind: 'selected',
      items: [{ workspace: root, feature: 'demo' }],
    }),
    agent: AGENT,
    workspace: { list: async () => workspaceList([root]) },
    tasks: realTasks(root),
    runs: runStore(),
    grants: grantStore(),
  })

  assert.deepEqual(scan.candidates, [], 'a cycle is never an auto-schedule candidate')
  const skipped = scan.skipped.find(row => row.feature === 'demo')
  assert.equal(skipped?.reason, 'dependency-cycle')
  const verdict = scan.unschedulable[0]?.schedulability
  assert.equal(verdict?.schedulable, false)
  assert.equal(verdict?.reason, skipped?.reason, 'the skip reason and the panel verdict are one check')
  assert.equal(verdict?.nextStep, 'fix-dependencies')
  assert.equal(verdict?.problems?.[0]?.detail, '01 → 02 → 03 → 01')
  assert.match(skipped?.detail ?? '', /01 → 02 → 03 → 01/u)
  assert.match(scan.message, /dependency cycle/u)
})

test('breaking the cycle on the ticket restores schedulability on the next scan (no cache)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-cycle-recovery-'))
  await writeCycle(root)
  const deps = {
    authority: authority({
      kind: 'selected' as const,
      items: [{ workspace: root, feature: 'demo' }],
    }),
    agent: AGENT,
    workspace: { list: async () => workspaceList([root]) },
    tasks: realTasks(root),
    runs: runStore(),
    grants: grantStore(),
  }
  const blocked = await scanPortfolioAutoSchedule(deps)
  assert.equal(blocked.skipped[0]?.reason, 'dependency-cycle')

  // The Domain Lead removes one declared edge; the graph is derived again.
  await writeFile(
    join(root, '.scratch', 'demo', 'issues', '03-task.md'),
    ticket({ number: '03', title: 'Cycle three', docsDomain: 'tasks', execution: 'pending' }),
    'utf8',
  )
  const recovered = await scanPortfolioAutoSchedule(deps)
  assert.deepEqual(recovered.candidates, [
    { workspace: root, feature: 'demo', ready: ['demo/03'] },
  ])
  assert.deepEqual(recovered.unschedulable, [])
})

test('a done ticket leaves the cycle graph and its dependent becomes schedulable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-cycle-done-'))
  await writeCycle(root)
  const deps = {
    authority: authority({
      kind: 'selected' as const,
      items: [{ workspace: root, feature: 'demo' }],
    }),
    agent: AGENT,
    workspace: { list: async () => workspaceList([root]) },
    tasks: realTasks(root),
    runs: runStore(),
    grants: grantStore(),
  }
  assert.equal((await scanPortfolioAutoSchedule(deps)).skipped[0]?.reason, 'dependency-cycle')

  // 01 finishes: 03 (blocked by 01) is immediately ready, and 01 itself no
  // longer takes part in the cycle.
  await writeFile(
    join(root, '.scratch', 'demo', 'issues', '01-task.md'),
    ticket({ number: '01', title: 'Cycle one', docsDomain: 'tasks', execution: 'done', blockedBy: '02' }),
    'utf8',
  )
  const recovered = await scanPortfolioAutoSchedule(deps)
  assert.deepEqual(recovered.candidates, [
    { workspace: root, feature: 'demo', ready: ['demo/03'] },
  ])
  const verdict = recovered.unschedulable[0]?.schedulability
  assert.equal(verdict, undefined, 'the done ticket broke the live cycle')
  const readiness = await realTasks(root).readiness({ agent: AGENT, feature: 'demo', workspace: root })
  assert.equal(readiness.ready.includes('demo/03'), true)
  assert.equal(readiness.tasks.find(task => task.id === 'demo/01')?.execution, 'done')
})

test('a dependency cycle leaves one structured repair request and recovers after the ticket edit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-cycle-repair-'))
  await writeCycle(root)
  const ledger: RepairRequestState = { version: 1, requests: {} }
  let writes = 0
  const store = {
    read: async () => ({ version: 1 as const, requests: { ...ledger.requests } }),
    run: async <T>(mutate: (state: RepairRequestState) => Promise<T>): Promise<T> => {
      writes += 1
      return await mutate(ledger)
    },
  }
  const deliveries: SessionNotificationDelivery[] = []
  const warnings: unknown[] = []
  let clock = NOW
  // One durable record, like the real store: a fresh record per read would
  // look like a replaced authority to the pre-delivery version check.
  const cycleAuthority = authority({ kind: 'selected', items: [{ workspace: root, feature: 'demo' }] })
  const deps: PortfolioAutoSchedulerDeps = {
    controller: {
      read: async () => ({
        version: 1,
        controller: {
          sessionId: 'portfolio-controller',
          name: 'portfolio-controller',
          createdAt: new Date(NOW).toISOString(),
          updatedAt: new Date(NOW).toISOString(),
        },
      }),
    },
    authorities: {
      read: async () => ({
        version: 1,
        authority: cycleAuthority,
      }),
    },
    workspace: { list: async () => workspaceList([root]) },
    tasks: realTasks(root),
    runs: runStore(),
    grants: grantStore(),
    repairRequests: store,
    runtime: {
      agent: () => undefined,
      deliver: async (delivery) => { deliveries.push(delivery) },
      warn: (...args) => { warnings.push(args) },
    },
  }
  const scheduler = createPortfolioAutoScheduler(deps, { now: () => clock })
  const first = await scheduler.tick()
  assert.equal(first.status, 'no-candidates')
  assert.equal(deliveries.length, 0, 'a cycle is refused, not woken as a candidate')
  assert.equal(
    warnings.some(args => String((args as unknown[])[0] ?? '').includes('recording a dependency-graph repair request failed')),
    false,
    'the ledger write succeeded, so no ledger warning was logged',
  )

  const requests = Object.values(ledger.requests)
  assert.equal(requests.length, 1, 'one structured repair request for the feature domain lead')
  const request = requests[0]!
  assert.equal(request.workspace, root)
  assert.equal(request.feature, 'demo')
  assert.equal(request.kind, 'ticket')
  assert.equal(request.risk, 'routine')
  assert.equal(request.status, 'open')
  assert.equal(request.requestedBy, 'portfolio-controller')
  assert.match(request.phenomenon, /01 → 02 → 03 → 01/u)
  assert.match(request.phenomenon, /demo\/01/u)
  assert.match(request.phenomenon, /demo\/02/u)
  assert.match(request.phenomenon, /demo\/03/u)
  assert.match(request.suggestion, /Blocked by/u)
  assert.match(request.suggestion, /removing one redundant/u)

  // An unchanged graph is not rewritten on the next sweep.
  clock += 5000
  await scheduler.tick()
  assert.equal(writes, 1, 'the unchanged repair request is not refreshed over and over')

  // The Domain Lead fixes the ticket: the very next judgement is schedulable.
  await writeFile(
    join(root, '.scratch', 'demo', 'issues', '03-task.md'),
    ticket({ number: '03', title: 'Cycle three', docsDomain: 'tasks', execution: 'pending' }),
    'utf8',
  )
  clock += 5000
  const recovered = await scheduler.tick()
  assert.equal(recovered.status, 'prompted')
  assert.deepEqual(recovered.candidates, [
    { workspace: root, feature: 'demo', ready: ['demo/03'] },
  ])
  assert.deepEqual(recovered.unschedulable, [])
  assert.equal(deliveries.length, 1, 'the recovered feature is woken exactly once')
  scheduler.stop()
})

test('a feature whose only ready ticket overlaps another feature\'s running write scope is still a candidate', async () => {
  const root = await mkdtemp(join(tmpdir(), 'auto-schedule-write-scope-'))
  for (const feature of ['alpha', 'beta']) {
    await mkdir(join(root, '.scratch', feature, 'issues'), { recursive: true })
    await writeFile(join(root, '.scratch', feature, 'spec.md'), `# ${feature}\n`, 'utf8')
  }
  const alphaTicket = (execution: string, worker: string): string => [
    '# 01: Alpha task',
    '',
    '**What to build:** Build the alpha widget.',
    '',
    '**Docs domain:** runs',
    '',
    '**Blocked by:** None (can start immediately)',
    '',
    '**Status:** ready-for-agent',
    '',
    `**Execution:** ${execution}`,
    `**Worker:** ${worker}`,
    '**Reports:** none',
    '',
    '**写范围：** `src/shared.ts`',
    '',
  ].join('\n')
  const alphaPath = join(root, '.scratch', 'alpha', 'issues', '01-alpha.md')
  await writeFile(alphaPath, alphaTicket('running', 'worker-1'), 'utf8')
  await writeFile(
    join(root, '.scratch', 'beta', 'issues', '01-beta.md'),
    [
      '# 01: Beta task',
      '',
      '**What to build:** Build the beta widget.',
      '',
      '**Docs domain:** runs',
      '',
      '**Blocked by:** None (can start immediately)',
      '',
      '**Status:** ready-for-agent',
      '',
      '**Execution:** pending',
      '**Worker:** none',
      '**Reports:** none',
      '',
      '**写范围：** `src/shared.ts`',
      '',
    ].join('\n'),
    'utf8',
  )
  const ctx = { logger: { warn() {} } } as unknown as Context
  const workspace = {
    async requireBoundMain() {
      return { workspace: { root } }
    },
  } as unknown as WorkspaceOperations
  const tasks = createTaskOperations(ctx, workspace)
  const deps = {
    authority: authority({
      kind: 'selected' as const,
      items: [{ workspace: root, feature: 'beta' }],
    }),
    agent: AGENT,
    workspace: { list: async () => workspaceList([root]) },
    tasks,
    runs: runStore(),
    grants: grantStore(),
  }

  const scheduled = await scanPortfolioAutoSchedule(deps)
  assert.deepEqual(scheduled.candidates, [
    { workspace: root, feature: 'beta', ready: ['beta/01'] },
  ], 'an overlapping write scope no longer holds the ready ticket of beta back')
  assert.equal(
    scheduled.skipped.some(row => row.workspace === root && row.feature === 'beta'),
    false,
    'beta is not skipped as no-ready-task while alpha/01 runs on the same file',
  )

  // alpha/01 lands: the next sweep re-derives readiness with no cache.
  await writeFile(alphaPath, alphaTicket('done', 'none'), 'utf8')
  const after = await scanPortfolioAutoSchedule(deps)
  assert.deepEqual(after.candidates, [
    { workspace: root, feature: 'beta', ready: ['beta/01'] },
  ])
})
