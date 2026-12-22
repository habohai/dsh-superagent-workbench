/**
 * process-hygiene/06 — the read-only hygiene sweep.
 *
 * These tests drive the real `feature-state.ts` derivation against fixture
 * files: the status projection must carry only a count, the detail entry must
 * return six named groups, and both must come from the same derivation so
 * fixing one anomaly moves them together. Every read is asserted to leave the
 * Workspace and the plugin data directory byte-identical (no file written, no
 * notification stored).
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  createFeatureStateOperations,
} from '../src/feature-state.js'
import type { FeatureStateOperations } from '../src/feature-state.js'
import {
  HYGIENE_GROUPS,
  HYGIENE_ZOMBIE_DAYS,
  computeHygieneSweep,
  specPathReferences,
} from '../src/hygiene-sweep.js'
import type { HygieneSweepResult } from '../src/hygiene-sweep.js'
import { finalReviewStateKey, finalReviewStatePath } from '../src/final-review.js'
import {
  RepairRequestStore,
  convertRepairRequest,
  requestRepair,
} from '../src/repair-requests.js'
import { createTaskOperations } from '../src/task-operations.js'
import { measureTextSize } from '../src/task-tickets.js'
import type { WorkspaceOperations } from '../src/workspace-operations.js'
import { featureArchiveMarkerPath } from '../src/feature-archive.js'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse('2026-12-22T12:00:00.000Z')

interface TicketSpec {
  number: string
  execution?: string
  blockedBy?: string
  lines?: number
}

/** One ticket whose measured line count can be requested exactly. */
function ticketText(spec: TicketSpec): string {
  let text = `# ${spec.number}: Task ${spec.number}

**What to build:** Do the task.

**Blocked by:** ${spec.blockedBy ?? 'None (can start immediately)'}

**Status:** ready-for-agent

**Execution:** ${spec.execution ?? 'pending'}
**Worker:** none
**Reports:** none

`
  while (spec.lines !== undefined && measureTextSize(text).lines < spec.lines) {
    text += `- task detail ${measureTextSize(text).lines}\n`
  }
  return text
}

/** One spec whose measured line count can be requested exactly. */
function specText(feature: string, options: { lines?: number; body?: string } = {}): string {
  let text = `# ${feature}\n`
  if (options.body !== undefined) text += `\n${options.body.endsWith('\n') ? options.body : `${options.body}\n`}`
  while (options.lines !== undefined && measureTextSize(text).lines < options.lines) {
    text += `- spec line ${measureTextSize(text).lines}\n`
  }
  return text
}

async function writeFeature(
  root: string,
  feature: string,
  tickets: readonly TicketSpec[],
  options: { specLines?: number; specBody?: string; noSpec?: boolean; archived?: boolean } = {},
): Promise<string> {
  const issues = join(root, '.scratch', feature, 'issues')
  await mkdir(issues, { recursive: true })
  if (options.noSpec !== true) {
    await writeFile(
      join(root, '.scratch', feature, 'spec.md'),
      specText(feature, {
        ...(options.specLines === undefined ? {} : { lines: options.specLines }),
        ...(options.specBody === undefined ? {} : { body: options.specBody }),
      }),
      'utf8',
    )
  }
  for (const ticket of tickets) {
    await writeFile(join(issues, `${ticket.number}-task.md`), ticketText(ticket), 'utf8')
  }
  if (options.archived === true) {
    await writeFile(featureArchiveMarkerPath(root, feature), '{}\n', 'utf8')
  }
  return issues
}

async function writePassReview(root: string, feature: string, ticketNumber: string): Promise<void> {
  const path = finalReviewStatePath()
  await mkdir(dirname(path), { recursive: true })
  let state: { version: number; reviews: Record<string, unknown> } = { version: 1, reviews: {} }
  try {
    state = JSON.parse(await readFile(path, 'utf8')) as typeof state
  } catch {
    // first review in this fixture
  }
  state.reviews[finalReviewStateKey(root, feature)] = {
    workspace: root,
    feature,
    reviewer: 'main-controller',
    reviewerKind: 'main-controller',
    verdict: 'pass',
    summary: 'Looks good.',
    findings: [],
    findingTaskIds: [],
    reviewedTaskIds: [`${feature}/${ticketNumber}`],
    cycle: 1,
    recordedAt: '2026-12-20T00:00:00.000Z',
    file: `.scratch/${feature}/reviews/main-controller.md`,
    referenceTaskId: `${feature}/${ticketNumber}`,
    requestFingerprint: 'fp',
  }
  await writeFile(path, `${JSON.stringify(state)}\n`, 'utf8')
}

const CONTROLLER = { role: 'portfolio-controller', sessionId: 'controller-session' } as const
const PLANNING = { role: 'workspace-planning', sessionId: 'planning-session' } as const

/** Seed one same-cause, same-files class of `count` repair requests. */
async function seedCandidate(root: string, count = 3): Promise<string[]> {
  const store = new RepairRequestStore()
  const ids: string[] = []
  for (let index = 0; index < count; index += 1) {
    await store.run(async (state) => {
      const result = requestRepair(state, {
        workspace: root,
        feature: 'alpha',
        task: `alpha/0${index + 1}`,
        kind: 'ticket',
        risk: 'routine',
        phenomenon: 'The same validation race showed up again.',
        files: ['src/a.ts', 'src/b.ts'],
        cause: 'code',
        actor: { role: CONTROLLER.role, sessionId: CONTROLLER.sessionId },
        now: NOW + index * 1000,
      })
      ids.push(result.request.id)
    })
  }
  return ids
}

async function convertCandidate(root: string, id: string): Promise<void> {
  const store = new RepairRequestStore()
  await store.run(async (state) => {
    convertRepairRequest(state, {
      id,
      convertedTo: 'agent-robustness/40',
      actor: { role: PLANNING.role, sessionId: PLANNING.sessionId },
      workspaceMainSessionId: PLANNING.sessionId,
    })
  })
}

function makeReader(root: string, options: { now?: number; zombieDays?: number } = {}): {
  agent: Agent
  reader: FeatureStateOperations
} {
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
  const hygiene = options.now === undefined && options.zombieDays === undefined
    ? undefined
    : {
      ...(options.now === undefined ? {} : { now: () => options.now as number }),
      ...(options.zombieDays === undefined ? {} : { zombieDays: options.zombieDays }),
    }
  const reader = createFeatureStateOperations(ctx, {
    tasks,
    ...(hygiene === undefined ? {} : { hygiene }),
  })
  return { agent, reader }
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

/** Every row must name a feature and/or a ticket, never just a number. */
function assertRowsNameSomething(result: HygieneSweepResult): void {
  for (const group of HYGIENE_GROUPS) {
    for (const row of result.groups[group]) {
      const record = row as unknown as Record<string, unknown>
      const names = [
        record.feature,
        record.ticket,
        record.target,
        ...(Array.isArray(record.features) ? record.features : []),
        ...(Array.isArray(record.files) ? record.files : []),
      ].filter(value => typeof value === 'string' && value !== '')
      assert.ok(names.length > 0, `${group} row names nothing: ${JSON.stringify(row)}`)
    }
  }
}

test('the sweep always returns the six groups, each possibly empty, and a zero count', async () => {
  await withHome('hygiene-empty', async (root) => {
    await writeFeature(root, 'alpha', [{ number: '01' }], { specLines: 12 })
    const { agent, reader } = makeReader(root, { now: NOW })

    const status = await reader.workspace({ agent, workspace: root })
    assert.deepEqual(status.hygiene, { count: 0 })

    const detail = await reader.hygiene({ agent, workspace: root })
    assert.deepEqual(Object.keys(detail.groups).sort(), [...HYGIENE_GROUPS].sort())
    for (const group of HYGIENE_GROUPS) {
      assert.deepEqual(detail.groups[group], [], `${group} is present and empty`)
    }
    assert.equal(detail.count, 0)
    assert.equal(detail.zombieDays, HYGIENE_ZOMBIE_DAYS)
    assert.equal(detail.workspace, root)
  })
})

test('an over-budget spec is counted and named with both excesses', async () => {
  await withHome('hygiene-spec-budget', async (root) => {
    await writeFeature(root, 'alpha', [{ number: '01' }], { specLines: 220 })
    await writeFeature(root, 'beta', [{ number: '01' }], { specLines: 150 })
    const { agent, reader } = makeReader(root, { now: NOW })

    const content = await readFile(join(root, '.scratch', 'alpha', 'spec.md'), 'utf8')
    const size = measureTextSize(content)
    assert.equal(size.lines, 220)

    const detail = await reader.hygiene({ agent, workspace: root })
    assert.deepEqual(detail.groups.specOverBudget, [{
      feature: 'alpha',
      lines: 220,
      bytes: size.bytes,
      lineExcess: 20,
      byteExcess: 0,
    }])
    assert.equal(detail.count, 1)
    assert.equal((await reader.workspace({ agent, workspace: root })).hygiene.count, 1)
    assertRowsNameSomething(detail)
  })
})

test('an over-budget ticket is named by ticket number and line count; 60 lines is fine', async () => {
  await withHome('hygiene-ticket-budget', async (root) => {
    await writeFeature(root, 'alpha', [
      { number: '01', lines: 60 },
      { number: '02', lines: 61 },
    ], { specLines: 12 })
    const { agent, reader } = makeReader(root, { now: NOW })

    const detail = await reader.hygiene({ agent, workspace: root })
    assert.deepEqual(detail.groups.ticketOverBudget, [{
      feature: 'alpha',
      ticket: '02',
      title: 'Task 02',
      lines: 61,
      excessLines: 1,
    }])
    assert.equal(detail.count, 1)
    assertRowsNameSomething(detail)
  })
})

test('dangling references cover a missing ticket number, a missing feature and a deleted spec path', async () => {
  await withHome('hygiene-dangling', async (root) => {
    await writeFeature(root, 'alpha', [{ number: '01', blockedBy: '09' }], {
      specBody: 'The helper lived in `src/gone.ts` and `docs/missing.md`.',
    })
    await writeFeature(root, 'beta', [{ number: '01' }], {
      specBody: '**Depends on:** ghost',
    })
    const { agent, reader } = makeReader(root, { now: NOW })

    const detail = await reader.hygiene({ agent, workspace: root })
    const rows = detail.groups.danglingReferences
    assert.equal(rows.length, 4)
    assert.deepEqual(rows.map(row => row.kind), ['missing-ticket', 'missing-path', 'missing-path', 'missing-feature'])
    assert.equal(rows[0]?.feature, 'alpha')
    assert.equal(rows[0]?.ticket, '01')
    assert.equal(rows[0]?.kind, 'missing-ticket')
    assert.equal(rows[0]?.target, '09')
    assert.match(rows[0]?.detail ?? '', /ticket 09 was not found in feature alpha/u)
    assert.deepEqual(
      rows.filter(row => row.kind === 'missing-path').map(row => row.target).sort(),
      ['docs/missing.md', 'src/gone.ts'],
    )
    const missingFeature = detail.groups.danglingReferences.find(row => row.feature === 'beta')
    assert.ok(missingFeature, 'the missing feature reference is listed')
    assert.equal(missingFeature.kind, 'missing-feature')
    assert.equal(missingFeature.target, 'ghost')
    assert.equal(detail.count, 4)
    assertRowsNameSomething(detail)
  })
})

test('the zombie threshold is 90 days by default, configurable, and exactly 90 days is not over', async () => {
  await withHome('hygiene-zombie', async (root) => {
    const issues = await writeFeature(root, 'alpha', [
      { number: '01' },
      { number: '02' },
      { number: '03', execution: 'done' },
      { number: '04', execution: 'blocked' },
    ], { specLines: 12 })

    // Anchor the clock to the boundary file's own measured mtime, so "exactly
    // 90 days" is exact and not a filesystem rounding guess.
    await utimes(join(issues, '01-task.md'), new Date(NOW - 400 * DAY), new Date(NOW - 400 * DAY))
    const boundary = (await stat(join(issues, '01-task.md'))).mtimeMs
    const now = boundary + HYGIENE_ZOMBIE_DAYS * DAY
    await utimes(join(issues, '02-task.md'), new Date(now - 91 * DAY), new Date(now - 91 * DAY))
    await utimes(join(issues, '03-task.md'), new Date(now - 300 * DAY), new Date(now - 300 * DAY))
    await utimes(join(issues, '04-task.md'), new Date(now - 300 * DAY), new Date(now - 300 * DAY))

    const { agent, reader } = makeReader(root, { now })
    const detail = await reader.hygiene({ agent, workspace: root })
    assert.deepEqual(detail.groups.zombieTickets.map(row => row.ticket), ['02'],
      'exactly 90 days is not over; a done or blocked old ticket is never a zombie')
    assert.equal(detail.groups.zombieTickets[0]?.days, 91)
    assert.equal(detail.groups.zombieTickets[0]?.thresholdDays, 90)

    // The threshold is configurable on the detail read itself.
    const narrower = await reader.hygiene({ agent, workspace: root, zombieDays: 30 })
    assert.deepEqual(narrower.groups.zombieTickets.map(row => row.ticket), ['01', '02'])
    assert.ok(narrower.groups.zombieTickets.every(row => row.thresholdDays === 30))
    assert.equal(narrower.zombieDays, 30)
    assertRowsNameSomething(detail)
  })
})

test('a finished feature is listed as should archive; reviewed or archived states are respected', async () => {
  await withHome('hygiene-should-archive', async (root) => {
    await writeFeature(root, 'alpha', [{ number: '01', execution: 'done' }], { specLines: 12 })
    await writePassReview(root, 'alpha', '01')
    await writeFeature(root, 'beta', [{ number: '01', execution: 'done' }], { specLines: 12 })
    await writeFeature(root, 'gamma', [{ number: '01', execution: 'done' }], {
      specLines: 12,
      archived: true,
    })
    await writePassReview(root, 'gamma', '01')

    const { agent, reader } = makeReader(root, { now: NOW })
    const status = await reader.workspace({ agent, workspace: root })
    assert.deepEqual(status.features.map(feature => feature.feature), ['alpha', 'beta'])
    assert.deepEqual(status.archived.map(feature => feature.feature), ['gamma'])

    const detail = await reader.hygiene({ agent, workspace: root })
    assert.deepEqual(detail.groups.shouldArchive, [{ feature: 'alpha', tickets: 1, done: 1 }])
    assert.equal(detail.count, 1, 'the archived and unreviewed features are outside the group')
    assertRowsNameSomething(detail)
  })
})

test('unconverted check candidates are listed until convertedTo is filled', async () => {
  await withHome('hygiene-candidates', async (root) => {
    await writeFeature(root, 'alpha', [{ number: '01' }], { specLines: 12 })
    const ids = await seedCandidate(root)
    const { agent, reader } = makeReader(root, { now: NOW })

    const before = await reader.hygiene({ agent, workspace: root })
    assert.equal(before.groups.unconvertedCandidates.length, 1)
    const row = before.groups.unconvertedCandidates[0]!
    assert.equal(row.cause, 'code')
    assert.deepEqual(row.files, ['src/a.ts', 'src/b.ts'])
    assert.deepEqual(row.features, ['alpha'])
    assert.equal(row.count, 3)
    assert.deepEqual(row.sources.map(source => source.ticket), ['alpha/03', 'alpha/02', 'alpha/01'])
    assert.equal(before.count, 1)
    assert.equal((await reader.workspace({ agent, workspace: root })).hygiene.count, 1)

    await convertCandidate(root, ids[0]!)

    const after = await reader.hygiene({ agent, workspace: root })
    assert.deepEqual(after.groups.unconvertedCandidates, [])
    assert.equal(after.count, 0)
    assert.equal((await reader.workspace({ agent, workspace: root })).hygiene.count, 0)
    assertRowsNameSomething(before)
  })
})

test('fixing one anomaly changes the status count and the detail together (increase and decrease)', async () => {
  await withHome('hygiene-sync', async (root) => {
    await writeFeature(root, 'alpha', [{ number: '01', lines: 12 }], { specLines: 20 })
    const { agent, reader } = makeReader(root, { now: NOW })

    async function readBoth(): Promise<{ count: number; detail: HygieneSweepResult }> {
      const status = await reader.workspace({ agent, workspace: root })
      const detail = await reader.hygiene({ agent, workspace: root })
      assert.equal(status.hygiene.count, detail.count,
        'the status count is the detail total on every read')
      return { count: status.hygiene.count, detail }
    }

    const clean = await readBoth()
    assert.equal(clean.count, 0)

    // Add one over-budget spec: both entries increase together.
    await writeFile(
      join(root, '.scratch', 'alpha', 'spec.md'),
      specText('alpha', { lines: 220 }),
      'utf8',
    )
    const withSpec = await readBoth()
    assert.equal(withSpec.count, 1)
    assert.equal(withSpec.detail.groups.specOverBudget.length, 1)

    // Add one over-budget ticket: both entries increase together.
    await writeFile(
      join(root, '.scratch', 'alpha', 'issues', '02-task.md'),
      ticketText({ number: '02', lines: 61 }),
      'utf8',
    )
    const withTicket = await readBoth()
    assert.equal(withTicket.count, 2)
    assert.equal(withTicket.detail.groups.ticketOverBudget.length, 1)

    // Fix the spec anomaly: both entries decrease together.
    await writeFile(
      join(root, '.scratch', 'alpha', 'spec.md'),
      specText('alpha', { lines: 20 }),
      'utf8',
    )
    const fixed = await readBoth()
    assert.equal(fixed.count, 1)
    assert.deepEqual(fixed.detail.groups.specOverBudget, [])
    assert.equal(fixed.detail.groups.ticketOverBudget.length, 1)
    assertRowsNameSomething(fixed.detail)

    // Fix the ticket too: back to a clean sweep.
    await writeFile(
      join(root, '.scratch', 'alpha', 'issues', '02-task.md'),
      ticketText({ number: '02', lines: 20 }),
      'utf8',
    )
    const cleanAgain = await readBoth()
    assert.equal(cleanAgain.count, 0)
    assert.deepEqual(cleanAgain.detail.groups.ticketOverBudget, [])
  })
})

test('the sweep is read-only: status and detail write no file and store no notification', async () => {
  await withHome('hygiene-read-only', async (root, home) => {
    await writeFeature(root, 'alpha', [{ number: '01', blockedBy: '09' }], {
      specLines: 220,
      specBody: 'See `src/gone.ts`.',
    })
    await writeFeature(root, 'beta', [{ number: '01', execution: 'done' }], { specLines: 12 })
    await writePassReview(root, 'beta', '01')
    await seedCandidate(root)
    const { agent, reader } = makeReader(root, { now: NOW })

    const data = join(home, 'data', 'dsh-superagent-workbench')
    const workspaceBefore = await snapshotTree(root)
    const dataBefore = await snapshotTree(data)
    const notificationsBefore = await snapshotTree(join(home, 'data'))

    const status = await reader.workspace({ agent, workspace: root })
    const detail = await reader.hygiene({ agent, workspace: root })
    const statusAgain = await reader.workspace({ agent, workspace: root })

    assert.ok(status.hygiene.count > 0, 'the fixture does contain anomalies')
    assert.equal(status.hygiene.count, detail.count)
    assert.deepEqual(status, statusAgain, 'repeated reads are stable')

    assert.deepEqual(await snapshotTree(root), workspaceBefore,
      'no ticket, spec or .scratch file changed bytes and no file was added')
    assert.deepEqual(await snapshotTree(data), dataBefore,
      'no run, review, repair-request or Session state file changed')
    assert.deepEqual(await snapshotTree(join(home, 'data')), notificationsBefore,
      'no notification state file was created or changed')
  })
})

test('unwrap the zombie default: computeHygieneSweep is pure and needs no fixture', () => {
  const tickets = [
    { number: '01', execution: 'pending', lines: 10, updatedAt: NOW - 90 * DAY },
    { number: '02', execution: 'pending', lines: 61, updatedAt: NOW - 91 * DAY },
  ]
  const result = computeHygieneSweep({
    workspace: '/ws',
    now: NOW,
    features: [{
      feature: 'alpha',
      stage: 'ready',
      tickets,
      specBudget: {
        lines: 201,
        bytes: 9000,
        overBudget: true,
        overLineBudget: true,
        overByteBudget: true,
        lineExcess: 1,
        byteExcess: 808,
      },
    }],
  })
  assert.equal(result.count, 3)
  assert.deepEqual(result.groups.specOverBudget.map(row => row.feature), ['alpha'])
  assert.deepEqual(result.groups.ticketOverBudget.map(row => row.ticket), ['02'])
  assert.deepEqual(result.groups.zombieTickets.map(row => row.ticket), ['02'])
  const changed = computeHygieneSweep({
    workspace: '/ws',
    now: NOW,
    features: [{
      feature: 'alpha',
      stage: 'ready',
      tickets: [tickets[0]!],
    }],
  })
  assert.equal(changed.count, 0)
})

test('spec path references ignore prose, globs, placeholders and URLs', () => {
  const content = [
    'The code lives in `src/a.ts` and `src/a.ts:12`, documented in `docs/x.md`.',
    'Also `src/*.ts`, `<feature>`, `https://example.com/x.ts`, `.scratch/foo` and `package.json`.',
    'Plain src/not-backticked.ts is prose and is never scanned.',
  ].join('\n')
  assert.deepEqual(specPathReferences(content), [
    'src/a.ts',
    'docs/x.md',
    'package.json',
  ])
})
