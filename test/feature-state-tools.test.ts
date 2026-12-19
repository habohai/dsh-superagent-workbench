import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import {
  FEATURE_STATE_TOOL_NAME,
  createFeatureStateReader,
  registerFeatureStateTools,
} from '../src/feature-state-tools.js'
import type { FeatureStateReader } from '../src/feature-state-tools.js'
import { createFeatureStateOperations } from '../src/feature-state.js'
import type { FeatureState, WorkspaceFeatureState } from '../src/feature-state.js'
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
  reader: FeatureStateReader
  canonical: string
}

/**
 * Build the minimal real pieces of the Host seam the tool needs: a bound
 * planning Session record, the real WorkspaceOperations / TaskOperations and the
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
  return { ctx, agent, definition, reader, canonical }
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
    assert.deepEqual(Object.keys(whole).sort(), ['features', 'sessions', 'workspace'])
    assert.equal(whole.workspace, canonical)
    assert.deepEqual(whole.features.map(feature => feature.feature), ['alpha', 'zeta'])
    assert.deepEqual(
      whole.features.map(feature => feature.stage),
      ['stalled', 'ready'],
    )
    assert.deepEqual(whole.features[0]?.flags, ['blocked', 'awaiting-human'])
    assert.deepEqual(whole.features[0]?.counts, { total: 1, done: 0, blocked: 1, ready: 0 })
    assert.deepEqual(
      whole,
      await states.workspace({ agent, workspace: canonical }),
      'the tool returns exactly the feature-state.ts Workspace projection',
    )

    const one = await definition.execute({ feature: 'zeta' }, exec) as FeatureState
    assert.deepEqual(Object.keys(one).sort(), ['counts', 'feature', 'flags', 'hasSpec', 'stage'])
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
