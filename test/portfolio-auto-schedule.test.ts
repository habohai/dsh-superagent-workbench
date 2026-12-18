import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionPromptRequest } from '@deepseek-ai/dsh-api-session-controller'
import {
  PORTFOLIO_AUTO_SCHEDULE_MARKER,
  PORTFOLIO_AUTO_SCHEDULE_PAIRS_PREFIX,
  buildPortfolioAutoSchedulePrompt,
  createPortfolioAutoScheduler,
  scanPortfolioAutoSchedule,
} from '../src/portfolio-auto-schedule.js'
import type {
  PortfolioAutoScheduleCandidate,
  PortfolioAutoSchedulerDeps,
} from '../src/portfolio-auto-schedule.js'
import {
  createPortfolioRunAuthority,
  revokePortfolioRunAuthority,
} from '../src/portfolio-run-authority.js'
import type { PortfolioRunAuthorityRecord } from '../src/portfolio-run-authority.js'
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
  assert.equal(reasons.get(`${inside}|not-ready`), 'no-ready-task')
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
        mainSessionId: 'main',
        status: 'running',
        startedAt: new Date(NOW).toISOString(),
        updatedAt: new Date(NOW).toISOString(),
        maxConcurrent: 1,
        tasks: {},
      },
      [`${two}\u0000done`]: {
        workspace: two,
        feature: 'done',
        mainSessionId: 'main',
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

test('the wake message names only the scanned candidates and restates the constraints', () => {
  const record = authority({
    kind: 'selected',
    items: [{ workspace: '/ws/one', feature: 'alpha' }],
  })
  const candidates: PortfolioAutoScheduleCandidate[] = [
    { workspace: '/ws/one', feature: 'alpha', ready: ['alpha/01'] },
  ]
  const text = buildPortfolioAutoSchedulePrompt({ authority: record, candidates })
  assert.ok(text.startsWith(PORTFOLIO_AUTO_SCHEDULE_MARKER))
  assert.match(text, /worker\.globalMaxConcurrent/u)
  assert.match(text, /worker\.maxConcurrent/u)
  assert.match(text, /feature-level lease/u)
  assert.match(text, /serial integration queue/u)
  assert.match(text, /Never name a pair outside this list/u)
  assert.match(text, /\/ws\/one alpha/u)
  const line = text.split('\n').find(row => row.startsWith(PORTFOLIO_AUTO_SCHEDULE_PAIRS_PREFIX))
  assert.ok(line, 'the message carries a machine-readable pairs line')
  assert.deepEqual(JSON.parse(line.slice(PORTFOLIO_AUTO_SCHEDULE_PAIRS_PREFIX.length)), [
    { workspace: '/ws/one', feature: 'alpha', ready: ['alpha/01'] },
  ])
  assert.equal(text.includes('gamma'), false)
})

function schedulerDeps(overrides: {
  authority?: PortfolioRunAuthorityRecord
  controllerSessionId?: string
  controllerStatus?: 'idle' | 'running'
  candidates?: PortfolioAutoScheduleCandidate[]
  prompts?: SessionPromptRequest[]
  warn?: unknown[]
  now?: () => number
} = {}): PortfolioAutoSchedulerDeps {
  const prompts = overrides.prompts ?? []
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
      readiness: async (input) => ({
        workspace: input.workspace ?? '',
        feature: input.feature,
        tasks: [],
        ready: candidates.some(candidate => candidate.feature === input.feature)
          ? candidates.find(candidate => candidate.feature === input.feature)?.ready ?? []
          : [],
        ineligible: [],
      }),
    },
    runs: runStore(),
    grants: grantStore(),
    hasSpec: async () => true,
    runtime: {
      agent: () => (overrides.controllerStatus === 'running'
        ? ({ id: 'portfolio-controller', status: 'running' } as unknown as Agent)
        : undefined),
      prompt: async (request) => {
        prompts.push(request)
        return { accepted: true }
      },
      warn: (...args) => {
        overrides.warn?.push(args)
      },
    },
  }
}

test('the scheduler wakes an idle or cold controller once per candidate signature', async () => {
  const prompts: SessionPromptRequest[] = []
  const active = authority({ kind: 'selected', items: [{ workspace: '/ws/one', feature: 'alpha' }] })
  const deps = schedulerDeps({ authority: active, prompts })
  const scheduler = createPortfolioAutoScheduler(deps, { now: () => NOW })

  const first = await scheduler.tick()
  assert.equal(first.status, 'prompted')
  assert.equal(prompts.length, 1)
  const text = prompts[0]!.content.map(part => part.type === 'text' ? part.text : '').join('')
  assert.ok(text.includes(PORTFOLIO_AUTO_SCHEDULE_MARKER))
  assert.ok(text.includes('/ws/one alpha'))

  const second = await scheduler.tick()
  assert.equal(second.status, 'already-prompted')
  assert.equal(prompts.length, 1, 'the same ready set is not prompted twice')

  // A busy controller is never interrupted; the next idle sweep retries.
  const busyPrompts: SessionPromptRequest[] = []
  const busy = createPortfolioAutoScheduler(schedulerDeps({
    authority: active,
    controllerStatus: 'running',
    prompts: busyPrompts,
  }), { now: () => NOW })
  assert.equal((await busy.tick()).status, 'busy')
  assert.equal(busyPrompts.length, 0)

  // Revoking stops the sweep. A later, different grant wakes again.
  const revokedState: { version: 1; authority: PortfolioRunAuthorityRecord } = {
    version: 1,
    authority: active,
  }
  revokePortfolioRunAuthority(revokedState, { revokedBy: 'human:owner', now: NOW + 1000 })
  const revokedDeps = schedulerDeps({ authority: revokedState.authority, prompts })
  const revokedScheduler = createPortfolioAutoScheduler(revokedDeps, { now: () => NOW + 1000 })
  assert.equal((await revokedScheduler.tick()).status, 'inactive')
  assert.equal(prompts.length, 1)

  deps.authorities.read = async () => ({
    version: 1,
    authority: authority({ kind: 'selected', items: [{ workspace: '/ws/one', feature: 'alpha' }] }),
  })
  const regranted = await scheduler.tick()
  assert.equal(regranted.status, 'prompted', 'a new grant/update time is a new signature')
  assert.equal(prompts.length, 2)
})

test('the scheduler never prompts when the authorized scope has no ready feature', async () => {
  const prompts: SessionPromptRequest[] = []
  const scheduler = createPortfolioAutoScheduler(schedulerDeps({
    authority: authority({ kind: 'selected', items: [{ workspace: '/ws/one', feature: 'alpha' }] }),
    candidates: [],
    prompts,
  }), { now: () => NOW })
  const result = await scheduler.tick()
  assert.equal(result.status, 'no-candidates')
  assert.equal(prompts.length, 0)
})

test('a failed wake is not retried for the same candidate set until the backoff elapses', async () => {
  const active = authority({ kind: 'selected', items: [{ workspace: '/ws/one', feature: 'alpha' }] })
  const warnings: unknown[] = []
  let attempts = 0
  const deps = schedulerDeps({ authority: active, warn: warnings })
  deps.runtime.prompt = async () => {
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
  const prompts: SessionPromptRequest[] = []
  const active = authority({ kind: 'selected', items: [{ workspace: '/ws/one', feature: 'alpha' }] })
  let clock = NOW
  const scheduler = createPortfolioAutoScheduler(schedulerDeps({ authority: active, prompts }), {
    now: () => clock,
    wakeRetryMs: 10_000,
    maxWakeAttempts: 3,
  })

  const first = await scheduler.tick()
  assert.equal(first.status, 'prompted')
  assert.equal(prompts.length, 1)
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
  assert.equal(prompts.length, 1)

  // The window elapses: the Host re-wakes the controller for the same candidates.
  clock += 1
  assert.equal((await scheduler.tick()).status, 'prompted')
  assert.equal(prompts.length, 2)
  assert.equal(scheduler.snapshot()?.wakeAttempts, 2)

  // Third and last attempt.
  clock += 10_000
  assert.equal((await scheduler.tick()).status, 'prompted')
  assert.equal(prompts.length, 3)

  // The retry budget is bounded: no further prompt is sent for this signature.
  clock += 10_000
  const exhausted = await scheduler.tick()
  assert.equal(exhausted.status, 'woken-not-started')
  assert.equal(prompts.length, 3)
  clock += 10 * 60_000
  assert.equal((await scheduler.tick()).status, 'woken-not-started')
  assert.equal(prompts.length, 3, 'the exhausted retry budget never prompts again')

  state = scheduler.snapshot()
  assert.equal(state?.status, 'woken-not-started')
  assert.equal(state?.awaitingStart, true, 'the exhausted state is still readable as not started')
  assert.equal(state?.wakeAttempts, 3)
  assert.equal(state?.nextRetryAt, undefined)
  assert.match(state?.message ?? '', /has not delegated/u)
  assert.deepEqual(state?.candidates.map(candidate => candidate.feature), ['alpha'])
})

test('a changed candidate set clears the woken-not-started state and starts a fresh bounded retry', async () => {
  const prompts: SessionPromptRequest[] = []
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
  const scheduler = createPortfolioAutoScheduler(schedulerDeps({ authority: active, prompts, candidates }), {
    now: () => clock,
    wakeRetryMs: 10_000,
    maxWakeAttempts: 1,
  })

  assert.equal((await scheduler.tick()).status, 'prompted')
  clock += 10_000
  assert.equal((await scheduler.tick()).status, 'woken-not-started')
  assert.equal(prompts.length, 1)

  // The controller delegated alpha and a newly ready beta appears: that is a
  // new candidate signature, so the wake budget resets and beta is prompted.
  candidates.splice(0, candidates.length, { workspace: '/ws/one', feature: 'beta', ready: ['beta/01'] })
  assert.equal((await scheduler.tick()).status, 'prompted')
  assert.equal(prompts.length, 2)
  assert.equal(scheduler.snapshot()?.wakeAttempts, 1)
  assert.equal(scheduler.snapshot()?.status, 'prompted')

  // Once no candidate is left the readable state says so and is not awaiting.
  candidates.splice(0, candidates.length)
  assert.equal((await scheduler.tick()).status, 'no-candidates')
  assert.equal(scheduler.snapshot()?.awaitingStart, false)
  assert.equal(scheduler.snapshot()?.wakeAttempts, 0)
})
