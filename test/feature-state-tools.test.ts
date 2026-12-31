import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import {
  FEATURE_STATE_TOOL_NAME,
  HYGIENE_TOOL_NAME,
  createFeatureStateReader,
  registerFeatureStateTools,
} from '../src/feature-state-tools.js'
import type { HygieneSweepResult } from '../src/hygiene-sweep.js'
import type { FeatureStateReader } from '../src/feature-state-tools.js'
import { finalReviewStateKey, finalReviewStatePath } from '../src/final-review.js'
import { parseWorkspaceCommandInput } from '../src/command.js'
import { createFeatureStateOperations } from '../src/feature-state.js'
import type { FeatureState, HygieneSweepDetail, WorkspaceFeatureState } from '../src/feature-state.js'
import { createTaskOperations } from '../src/task-operations.js'
import { createWorkspaceOperations } from '../src/workspace-operations.js'
import { WorkspaceStore, workspaceStatePath } from '../src/workspace-store.js'

const TICKET_TEMPLATE = (number: string, execution: string, blockedBy: string) => `# ${number}: Task ${number}

**What to build:** Do the task.

**Blocked by:** ${blockedBy}

**Status:** ready-for-agent

**Execution:** ${execution}
**Worker:** none
**Reports:** none

- [ ] Done
`

interface TicketSpec {
  number: string
  execution?: string
  blockedBy?: string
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
    await writeFile(
      join(directory, `${ticket.number}-task.md`),
      TICKET_TEMPLATE(
        ticket.number,
        ticket.execution ?? 'pending',
        ticket.blockedBy ?? 'None (can start immediately)',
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

interface Fixture {
  ctx: Context
  agent: Agent
  definition: ToolDefinition
  hygieneDefinition: ToolDefinition
  reader: FeatureStateReader
  canonical: string
  workspaceOperations: ReturnType<typeof createWorkspaceOperations>
}

/**
 * Build the minimal real pieces of the Host seam the tool needs: a bound
 * Domain Lead record, the real WorkspaceOperations / TaskOperations and the
 * real feature-state reader. Only the Host service container is a lightweight
 * fake; every read path under test is the production one.
 */
async function fixture(root: string): Promise<Fixture> {
  const canonical = await realpath(root)
  await mkdir(join(canonical, '.scratch'), { recursive: true })
  await mkdir(dirname(workspaceStatePath()), { recursive: true })
  await writeFile(workspaceStatePath(), `${JSON.stringify({
    version: 1,
    workspaces: {
      [canonical]: {
        root: canonical,
        title: 'feature state tools test',
        initEligible: false,
        origin: 'imported',
        planningSessionId: 'main-session',
        createdAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z',
      },
    },
  })}\n`, 'utf8')

  const definitions = new Map<string, ToolDefinition>()
  const ctx = {
    logger: { warn() {} },
    agents: { get: () => undefined, list: () => [] },
    on: () => () => {},
    effect: () => () => {},
    workingDirectory: { get: () => canonical },
    workspaceRegistry: { list: () => [] },
    tools: {
      register(definition: ToolDefinition) {
        definitions.set(definition.name, definition)
        return () => {}
      },
      guard: () => () => {},
      getAll: () => [],
      restrict: () => () => {},
    },
  } as unknown as Context
  const agent = {
    id: 'main-session',
    session: { header: { id: 'main-session', origin: 'normal' } },
  } as unknown as Agent
  const workspaceOperations = createWorkspaceOperations(ctx, new WorkspaceStore())
  const tasks = createTaskOperations(ctx, workspaceOperations)
  const reader = createFeatureStateReader(ctx, { workspace: workspaceOperations, tasks })
  registerFeatureStateTools(ctx, reader)
  const definition = definitions.get(FEATURE_STATE_TOOL_NAME)
  assert.ok(definition !== undefined, 'superagent_status was registered')
  const hygieneDefinition = definitions.get(HYGIENE_TOOL_NAME)
  assert.ok(hygieneDefinition !== undefined, 'superagent_hygiene was registered')
  return { ctx, agent, definition, hygieneDefinition, reader, canonical, workspaceOperations }
}

function execFor(agent: Agent): ToolRunContext {
  return { agent, signal: new AbortController().signal } as unknown as ToolRunContext
}

test('superagent_status is registered with optional workspace and feature inputs and is read-only', async () => {
  await withHome('feature-state-tool-registration', async (root) => {
    const { definition } = await fixture(root)
    const parameters = definition.parameters as {
      properties?: Record<string, { type?: string }>
      required?: string[]
    }
    assert.equal(definition.name, 'superagent_status')
    assert.deepEqual(
      Object.keys(parameters.properties ?? {}).sort(),
      ['feature', 'workspace'],
    )
    assert.equal(parameters.properties?.workspace?.type, 'string')
    assert.equal(parameters.properties?.feature?.type, 'string')
    assert.deepEqual(parameters.required ?? [], [], 'both inputs are optional')
    assert.match(definition.description, /read-only|without writing/i)
    assert.equal(definition.isConcurrencySafe?.({}), true, 'the read may run concurrently')
    assert.equal(typeof definition.output.render, 'function')
    // The Workspace half of the output schema no longer declares an archived
    // section, and neither description promises one.
    const schema = definition.output.schema as {
      oneOf?: Array<{ properties?: Record<string, unknown>; required?: string[] }>
    }
    const workspaceSchema = schema.oneOf?.[1]
    assert.ok(workspaceSchema?.properties !== undefined, 'the Workspace output schema is declared')
    assert.equal('archived' in (workspaceSchema?.properties ?? {}), false,
      'the Workspace output schema has no archived property')
    assert.equal((workspaceSchema?.required ?? []).includes('archived'), false)
    assert.doesNotMatch(definition.description, /\{ workspace, features, archived|listed only in the read-only archived section|只读的 `archived` 段/u)
    assert.match(definition.description, /\{ workspace, features, sessions, verify, hygiene, retro \}/u)
  })
})

test('the tool returns the whole Workspace projection by default and one feature projection with feature', async () => {
  await withHome('feature-state-tool-results', async (root) => {
    await writeFeature(root, 'zeta', [{ number: '01', execution: 'pending' }])
    await writeFeature(root, 'alpha', [{ number: '01', execution: 'blocked' }])
    const { ctx, agent, definition, canonical } = await fixture(root)
    const exec = execFor(agent)
    const tasks = createTaskOperations(ctx, createWorkspaceOperations(ctx, new WorkspaceStore()))
    const states = createFeatureStateOperations(ctx, { tasks })

    const whole = await definition.execute({}, exec) as WorkspaceFeatureState
    assert.deepEqual(Object.keys(whole).sort(), ['features', 'hygiene', 'retro', 'sessions', 'verify', 'workspace'])
    assert.equal('archived' in whole, false, 'the status tool Workspace output carries no archived section')
    assert.deepEqual(validateJsonSchemaValue(definition.output.schema, whole), [])
    assert.deepEqual(whole.hygiene, { count: 0 }, 'the status read carries only the hygiene count')
    assert.equal(whole.workspace, canonical)
    assert.deepEqual(whole.features.map(feature => feature.feature), ['alpha', 'zeta'])
    assert.deepEqual(
      whole.features.map(feature => feature.stage),
      ['stalled', 'ready'],
    )
    assert.deepEqual(whole.features[0]?.flags, ['blocked', 'awaiting-human'])
    assert.deepEqual(whole.features[0]?.counts, { total: 1, done: 0, blocked: 1, ready: 0 })
    const shared = await states.workspace({ agent, workspace: canonical })
    assert.deepEqual(shared.archived, [], 'the shared projection keeps only the archived names')
    const { archived: _archived, ...sharedWithoutArchived } = shared
    assert.deepEqual(
      whole,
      sharedWithoutArchived,
      'the tool returns the feature-state.ts Workspace projection without its internal archived reference list',
    )

    const one = await definition.execute({ feature: 'zeta' }, exec) as FeatureState
    assert.deepEqual(
      Object.keys(one).sort(),
      ['counts', 'feature', 'flags', 'hasSpec', 'schedulability', 'specBudget', 'stage', 'tasks'],
    )
    assert.equal(one.feature, 'zeta')
    assert.equal(one.hasSpec, true)
    assert.equal(one.stage, 'ready')
    assert.deepEqual(one.flags, [])
    assert.deepEqual(one.counts, { total: 1, done: 0, blocked: 0, ready: 1 })
    assert.deepEqual(
      one,
      await states.feature({ agent, workspace: canonical, feature: 'zeta' }),
      'the tool returns exactly the feature-state.ts feature projection',
    )

    assert.deepEqual(
      await definition.execute({ workspace: canonical }, exec),
      whole,
      'naming the bound Workspace explicitly returns the same projection',
    )
    assert.deepEqual(
      await definition.execute({ workspace: canonical, feature: 'zeta' }, exec),
      one,
    )
  })
})

async function writePassReview(root: string, feature: string, taskId: string): Promise<void> {
  const data = dirname(finalReviewStatePath())
  await mkdir(data, { recursive: true })
  let state: { version: number; reviews: Record<string, unknown> } = { version: 1, reviews: {} }
  try {
    state = JSON.parse(await readFile(finalReviewStatePath(), 'utf8')) as typeof state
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
    reviewedTaskIds: [taskId],
    cycle: 1,
    recordedAt: '2026-12-18T00:00:00.000Z',
    file: `.scratch/${feature}/reviews/main-controller.md`,
    referenceTaskId: taskId,
    requestFingerprint: 'fp',
  }
  await writeFile(finalReviewStatePath(), `${JSON.stringify(state)}\n`, 'utf8')
}

test('archive-feature compacts a done feature into cold storage for a bound Domain Lead only', async () => {
  await withHome('feature-state-tool-archive', async (root) => {
    await writeFeature(root, 'done-feature', [{ number: '01', execution: 'done' }])
    await writeFeature(root, 'ready-feature', [{ number: '01', execution: 'pending' }])
    const { agent, definition, reader, workspaceOperations, canonical } = await fixture(root)
    await writePassReview(canonical, 'done-feature', 'done-feature/01')
    const markerPath = join(canonical, '.scratch', 'done-feature', '.archive.json')
    const before = await snapshotTree(root)

    // A normal Session that is not this Workspace's bound Domain Lead is refused.
    const otherAgent = {
      id: 'other-session',
      session: { header: { id: 'other-session', origin: 'normal' } },
    } as unknown as Agent
    await assert.rejects(
      () => workspaceOperations.archiveFeature({ agent: otherAgent, feature: 'done-feature' }),
      /not-main-session|bound to Domain Lead/u,
    )
    // A Worker (subagent-origin) Session is refused before any state is read.
    const workerAgent = {
      id: 'main-session',
      session: { header: { id: 'main-session', origin: 'subagent' } },
    } as unknown as Agent
    await assert.rejects(
      () => workspaceOperations.archiveFeature({ agent: workerAgent, feature: 'done-feature' }),
      /worker-not-eligible|subagent-origin/u,
    )

    // Only stage === 'done' qualifies: a ready feature gets a readable refusal.
    await assert.rejects(
      () => workspaceOperations.archiveFeature({ agent, feature: 'ready-feature' }),
      (error: Error) => {
        assert.equal((error as { code?: string }).code, 'invalid-request')
        assert.match(error.message, /Cannot archive feature "ready-feature"/u)
        assert.match(error.message, /only a feature in stage "done"/u)
        assert.match(error.message, /current stage is "ready"/u)
        return true
      },
    )
    assert.deepEqual(await snapshotTree(root), before, 'refused archives write no marker')
    await assert.rejects(() => stat(markerPath))

    const archived = await workspaceOperations.archiveFeature({ agent, feature: 'done-feature' })
    assert.equal(archived.feature, 'done-feature')
    assert.equal(archived.archived, true)
    assert.equal(archived.workspace.root, canonical)
    assert.match(archived.message, /Archived feature "done-feature"/u)
    assert.equal(typeof archived.archivedAt, 'string')
    assert.equal(archived.archivedBy, 'main-session')
    assert.equal(archived.archivedAt, new Date(archived.archivedAt as string).toISOString())

    const marker = JSON.parse(await readFile(markerPath, 'utf8')) as Record<string, string>
    assert.equal(marker.archivedAt, archived.archivedAt)
    assert.equal(marker.archivedBy, 'main-session')
    assert.equal(marker.feature, 'done-feature')
    assert.equal(marker.workspace, canonical)
    const afterArchive = await snapshotTree(root)
    assert.deepEqual(
      Object.keys(afterArchive).filter(key => afterArchive[key] !== before[key]).sort(),
      [
        '.scratch/archive/done-feature/SUMMARY.md',
        '.scratch/archive/done-feature/issues/01-task.md',
        '.scratch/archive/done-feature/spec.md',
        '.scratch/done-feature/.archive.json',
      ],
      'archiving compacts the spec / issues into the archive and writes the marker',
    )
    assert.equal(
      afterArchive['.scratch/archive/done-feature/issues/01-task.md'],
      before['.scratch/done-feature/issues/01-task.md'],
      'the cold-stored ticket keeps its exact bytes',
    )
    assert.equal(
      afterArchive['.scratch/archive/done-feature/spec.md'],
      before['.scratch/done-feature/spec.md'],
      'the cold-stored spec keeps its exact bytes',
    )
    assert.equal(afterArchive['.scratch/done-feature/issues/01-task.md'], undefined,
      'the live feature directory keeps no ticket file')
    assert.equal(afterArchive['.scratch/done-feature/spec.md'], undefined,
      'the live spec moved into cold storage')
    const summary = afterArchive['.scratch/archive/done-feature/SUMMARY.md'] ?? ''
    const summaryText = Buffer.from(summary, 'hex').toString('utf8')
    for (const heading of ['## 目标', '## 最终决策', '## 关键产出', '## 遗留', '## 统计']) {
      assert.match(summaryText, new RegExp(heading, 'u'))
    }
    assert.match(summaryText, /done-feature/u, 'SUMMARY.md stays searchable by feature name')

    // Projection: the explicit single-feature read still returns the archived
    // feature with its archived flag; the Workspace status output skips it and
    // carries no archived section at all. The shared projection retains only
    // the archived name for consumers such as run activity.
    const one = await definition.execute({ feature: 'done-feature' }, execFor(agent)) as FeatureState
    assert.equal(one.stage, 'done')
    assert.deepEqual(one.flags, ['archived'])
    const whole = await definition.execute({}, execFor(agent)) as WorkspaceFeatureState
    assert.deepEqual(Object.keys(whole).sort(), ['features', 'hygiene', 'retro', 'sessions', 'verify', 'workspace'])
    assert.equal('archived' in whole, false, 'the status tool Workspace output carries no archived section')
    assert.deepEqual(whole.features.map(feature => feature.feature), ['ready-feature'])
    const shared = await reader.read({ agent }) as WorkspaceFeatureState
    assert.deepEqual(shared.archived, [{ feature: 'done-feature' }],
      'the shared projection keeps only the name of an archived feature, never a full FeatureState or cold content')
    assert.deepEqual(Object.keys(shared.archived[0] ?? {}), ['feature'])
    assert.deepEqual(shared.features, whole.features, 'the tool and the shared reader agree on the active features')
    // The read route and the tool share this same explicit read projection.
    assert.deepEqual(
      await reader.read({ agent, feature: 'done-feature' }),
      one,
      'the shared reader returns the same explicit single-feature projection',
    )

    // Archiving the same feature again is a readable no-op that keeps the marker.
    const again = await workspaceOperations.archiveFeature({ agent, feature: 'done-feature' })
    assert.equal(again.archived, true)
    assert.match(again.message, /already archived/u)
    assert.equal((await readFile(markerPath, 'utf8')), `${JSON.stringify(marker, null, 2)}\n`)
    assert.deepEqual(await snapshotTree(root), afterArchive,
      're-archiving is idempotent: no second summary and no move')

    const restored = await workspaceOperations.unarchiveFeature({ agent, feature: 'done-feature' })
    assert.equal(restored.archived, false)
    assert.match(restored.message, /Unarchived feature "done-feature"/u)
    await assert.rejects(() => stat(markerPath))
    assert.deepEqual(await snapshotTree(root), before, 'unarchive removes only the marker and restores the tree')
    const afterRestore = await definition.execute({ feature: 'done-feature' }, execFor(agent)) as FeatureState
    assert.equal(afterRestore.stage, 'done')
    assert.deepEqual(afterRestore.flags, [])
    const wholeAfterRestore = await definition.execute({}, execFor(agent)) as WorkspaceFeatureState
    assert.deepEqual(wholeAfterRestore.features.map(feature => feature.feature), ['done-feature', 'ready-feature'])
    assert.equal('archived' in wholeAfterRestore, false)
    assert.deepEqual((await reader.read({ agent }) as WorkspaceFeatureState).archived, [])

    // Unarchiving a feature that has no marker is a readable no-op.
    const notArchived = await workspaceOperations.unarchiveFeature({ agent, feature: 'ready-feature' })
    assert.equal(notArchived.archived, false)
    assert.match(notArchived.message, /was not archived/u)
  })
})

test('the workspace command grammar accepts archive-feature and unarchive-feature with a feature name', () => {
  assert.deepEqual(parseWorkspaceCommandInput('{"action":"archive-feature","feature":"demo"}'), {
    action: 'archive-feature',
    feature: 'demo',
  })
  assert.deepEqual(parseWorkspaceCommandInput('{"action":"unarchive-feature","feature":"demo"}'), {
    action: 'unarchive-feature',
    feature: 'demo',
  })
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"archive-feature"}'),
    /feature is required for archive-feature/u,
  )
  assert.throws(
    () => parseWorkspaceCommandInput('{"action":"list","feature":"demo"}'),
    /accepts no path|feature is only supported/u,
  )
})

test('an unknown feature gives a readable error that names the feature and Workspace', async () => {
  await withHome('feature-state-tool-unknown-feature', async (root) => {
    await writeFeature(root, 'demo', [{ number: '01' }])
    const { agent, definition, canonical } = await fixture(root)
    await assert.rejects(
      () => definition.execute({ feature: 'missing' }, execFor(agent)),
      (error: Error) => {
        assert.equal((error as { code?: string }).code, 'feature-not-found')
        assert.match(error.message, /Unknown feature "missing"/)
        assert.match(error.message, /Workspace/)
        assert.ok(error.message.includes(canonical), 'the error names the Workspace it searched')
        assert.ok(error.message.includes('.scratch/missing'), 'the error names the directory it looked for')
        return true
      },
    )
  })
})

test('an unknown workspace gives a readable error and never creates anything', async () => {
  await withHome('feature-state-tool-unknown-workspace', async (root) => {
    await writeFeature(root, 'demo', [{ number: '01' }])
    const { agent, definition } = await fixture(root)
    const missing = join(root, 'not-a-workspace')
    await assert.rejects(
      () => definition.execute({ workspace: missing }, execFor(agent)),
      (error: Error) => {
        assert.match(error.message, /workspace-not-found|does not exist/i)
        assert.match(error.message, /Workspace/i)
        assert.ok(error.message.includes(missing), 'the error names the requested Workspace')
        return true
      },
    )
    // An existing directory that is not the bound Workspace is refused too.
    const other = join(root, 'other')
    await mkdir(other, { recursive: true })
    await assert.rejects(
      () => definition.execute({ workspace: other }, execFor(agent)),
      /not the bound Workspace|not-main-session/i,
    )
    await assert.rejects(
      () => definition.execute({ feature: '../escape' }, execFor(agent)),
      /Invalid feature name/,
    )
  })
})

test('the tool read is repeatable and does not change any file', async () => {
  await withHome('feature-state-tool-readonly', async (root, home) => {
    await writeFeature(root, 'demo', [
      { number: '01', execution: 'done' },
      { number: '02', execution: 'blocked' },
    ])
    const { agent, definition } = await fixture(root)
    const exec = execFor(agent)
    const before = await snapshotTree(home)

    const wholeFirst = await definition.execute({}, exec)
    const wholeSecond = await definition.execute({}, exec)
    const featureFirst = await definition.execute({ feature: 'demo' }, exec)
    const featureSecond = await definition.execute({ feature: 'demo' }, exec)
    assert.deepEqual(wholeSecond, wholeFirst, 'consecutive Workspace reads are stable')
    assert.deepEqual(featureSecond, featureFirst, 'consecutive feature reads are stable')

    assert.deepEqual(
      await snapshotTree(home),
      before,
      'no ticket, run, grant, repair request or Session state changed and no file was added',
    )
  })
})

test('the output schema accepts unknown stage and flag values and additional fields', async () => {
  await withHome('feature-state-tool-schema', async (root) => {
    await writeFeature(root, 'demo', [{ number: '01' }])
    const { agent, definition } = await fixture(root)
    const exec = execFor(agent)
    const feature = await definition.execute({ feature: 'demo' }, exec) as FeatureState
    const whole = await definition.execute({}, exec) as WorkspaceFeatureState

    assert.deepEqual(validateJsonSchemaValue(definition.output.schema, feature), [])
    assert.deepEqual(validateJsonSchemaValue(definition.output.schema, whole), [])

    const degraded = {
      ...feature,
      stage: 'a-future-stage',
      flags: ['a-future-flag'],
      futureField: { anything: true },
    }
    assert.deepEqual(
      validateJsonSchemaValue(definition.output.schema, degraded),
      [],
      'an unknown stage or flag value and a new field are accepted, so consumers degrade instead of crashing',
    )
    const degradedWhole = {
      ...whole,
      features: [degraded],
      sessions: {
        ...whole.sessions,
        workers: [{ feature: 'demo', taskId: 'demo/01', state: 'a-future-session-state' }],
      },
      futureField: 1,
    }
    assert.deepEqual(validateJsonSchemaValue(definition.output.schema, degradedWhole), [])
  })
})

test('superagent_hygiene is the on-demand detail of the same count and writes nothing', async () => {
  await withHome('feature-state-hygiene-tool', async (root) => {
    await writeFeature(root, 'alpha', [
      { number: '01', blockedBy: '09' },
      { number: '02', execution: 'done' },
    ])
    await writeFile(
      join(root, '.scratch', 'alpha', 'spec.md'),
      `# alpha\n\nSee \`src/gone.ts\`.\n`,
      'utf8',
    )
    const { definition: status, hygieneDefinition: detail, agent } = await fixture(root)
    const exec = execFor(agent)

    // Registration: optional workspace + positive-integer threshold, read-only.
    const parameters = detail.parameters as {
      properties?: Record<string, { type?: string }>
      required?: string[]
    }
    assert.equal(detail.name, HYGIENE_TOOL_NAME)
    assert.deepEqual(Object.keys(parameters.properties ?? {}).sort(), ['workspace', 'zombieDays'])
    assert.equal(parameters.properties?.zombieDays?.type, 'integer')
    assert.deepEqual(parameters.required ?? [], [], 'both inputs are optional')
    assert.equal(detail.isConcurrencySafe?.({}), true)
    assert.match(detail.description, /without writing a file or sending a message/i)

    const before = await snapshotTree(root)
    const whole = await status.execute({}, exec) as WorkspaceFeatureState
    const value = await detail.execute({}, exec) as HygieneSweepResult

    // The status read keeps only the count; the detail is the same derivation.
    assert.deepEqual(whole.hygiene, { count: 2 })
    assert.equal(value.count, whole.hygiene.count)
    assert.equal(value.zombieDays, 90)
    assert.deepEqual(Object.keys(value.groups).sort(), [
      'danglingReferences',
      'shouldArchive',
      'specOverBudget',
      'ticketOverBudget',
      'unconvertedCandidates',
      'zombieTickets',
    ])
    assert.deepEqual(
      value.groups.danglingReferences.map(row => row.kind).sort(),
      ['missing-path', 'missing-ticket'],
      'a missing ticket number and a deleted spec path are both named',
    )
    assert.ok(value.groups.danglingReferences.every(row => row.feature === 'alpha'))
    assert.deepEqual(value.groups.specOverBudget, [])

    // Every row names a feature/ticket, never just a number.
    for (const group of Object.values(value.groups)) {
      for (const row of group) {
        const record = row as unknown as Record<string, unknown>
        assert.ok(
          typeof record.feature === 'string' || typeof record.ticket === 'string'
            || typeof record.target === 'string' || Array.isArray(record.files),
          `row names something: ${JSON.stringify(row)}`,
        )
      }
    }

    // The declared output schema accepts the real value and stays open.
    assert.deepEqual(validateJsonSchemaValue(detail.output.schema, value), [])
    assert.deepEqual(
      validateJsonSchemaValue(detail.output.schema, {
        ...value,
        futureField: true,
        groups: { ...value.groups, aFutureGroup: [] },
      }),
      [],
    )

    // A non-positive threshold is refused with a readable reason.
    await assert.rejects(
      () => detail.execute({ zombieDays: 0 }, exec),
      /zombieDays must be a positive integer/,
    )
    assert.equal(
      (await detail.execute({ zombieDays: 30 }, exec) as HygieneSweepResult).zombieDays,
      30,
      'the threshold is configurable on the detail read',
    )

    // Both reads are stable and write no file.
    assert.deepEqual(await detail.execute({}, exec), value)
    assert.deepEqual(await status.execute({}, exec), whole)
    assert.deepEqual(await snapshotTree(root), before, 'neither entry wrote a file')
  })
})


test('superagent_status and superagent_hygiene carry the same retro read model and hint', async () => {
  await withHome('feature-state-retro-tool', async (root, home) => {
    await writeFeature(root, 'done-feature', [{ number: '01', execution: 'done' }])
    await writeFeature(root, 'pending-feature', [{ number: '01' }])
    const { definition, hygieneDefinition, agent, canonical } = await fixture(root)
    const exec = execFor(agent)

    await writeFile(finalReviewStatePath(), `${JSON.stringify({
      version: 1,
      reviews: {
        [finalReviewStateKey(canonical, 'done-feature')]: {
          workspace: canonical,
          feature: 'done-feature',
          reviewer: 'main-controller',
          reviewerKind: 'main-controller',
          verdict: 'pass',
          summary: 'Looks good.',
          findings: [],
          findingTaskIds: [],
          reviewedTaskIds: ['done-feature/01'],
          cycle: 1,
          recordedAt: '2026-12-20T00:00:00.000Z',
          file: '.scratch/done-feature/reviews/main-controller.md',
          referenceTaskId: 'done-feature/01',
          requestFingerprint: 'fp',
        },
      },
    })}\n`, 'utf8')

    // No ledger file yet: all done features are due and the hint is present.
    const whole = await definition.execute({}, exec) as WorkspaceFeatureState
    assert.equal(whole.retro?.lastRetroAt, null)
    assert.equal(whole.retro?.doneSince, 1)
    assert.equal(whole.retro?.hint,
      'Since the last retro, 1 feature became done; you can run /workspace-retro.')

    const hygiene = await hygieneDefinition.execute({}, exec) as HygieneSweepDetail
    assert.deepEqual(hygiene.retro, whole.retro,
      'the hygiene detail carries the same retro object as the status read')
    assert.deepEqual(Object.keys(hygiene.groups).sort(), [
      'danglingReferences',
      'shouldArchive',
      'specOverBudget',
      'ticketOverBudget',
      'unconvertedCandidates',
      'zombieTickets',
    ], 'hygiene.count still counts the same six groups')
    assert.deepEqual(validateJsonSchemaValue(definition.output.schema, whole), [])
    assert.deepEqual(validateJsonSchemaValue(hygieneDefinition.output.schema, hygiene), [])

    // The cursor at the latest doneAt leaves N=0: the object stays on both
    // read entries, the hint sentence disappears from both.
    await writeFile(
      join(home, 'data', 'dsh-superagent-workbench', 'retro.json'),
      `${JSON.stringify({
        version: 1,
        lastRetroAt: '2026-12-20T00:00:00.000Z',
        candidates: [],
      })}\n`,
      'utf8',
    )
    const atLatest = await definition.execute({}, exec) as WorkspaceFeatureState
    assert.deepEqual(atLatest.retro, {
      lastRetroAt: '2026-12-20T00:00:00.000Z',
      doneSince: 0,
    })
    const hygieneAtLatest = await hygieneDefinition.execute({}, exec) as HygieneSweepDetail
    assert.deepEqual(hygieneAtLatest.retro, atLatest.retro)

    // A cursor before the doneAt counts the feature again.
    await writeFile(
      join(home, 'data', 'dsh-superagent-workbench', 'retro.json'),
      `${JSON.stringify({
        version: 1,
        lastRetroAt: '2026-12-01T00:00:00.000Z',
        candidates: [],
      })}\n`,
      'utf8',
    )
    const dueAgain = await definition.execute({}, exec) as WorkspaceFeatureState
    assert.equal(dueAgain.retro?.doneSince, 1)
    assert.equal(dueAgain.retro?.hint, whole.retro?.hint)
  })
})
