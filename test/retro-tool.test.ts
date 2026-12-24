import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import {
  RETRO_TOOL_NAME,
  RetroToolError,
  registerRetroTools,
} from '../src/retro-tools.js'
import type { RetroOperations } from '../src/retro-tools.js'
import { createFeatureStateReader } from '../src/feature-state-tools.js'
import { createTaskOperations } from '../src/task-operations.js'
import { createWorkspaceOperations } from '../src/workspace-operations.js'
import { WorkspaceStore, workspaceStatePath } from '../src/workspace-store.js'
import { finalReviewStatePath } from '../src/final-review.js'
import { retroLedgerPath } from '../src/retro-ledger.js'
import { PLUGIN_SKILL_IDS } from '../src/worker-policy.js'
import { WORKSPACE_RETRO_SKILL_NAME } from '../src/skills.js'
import type { RetroLedger } from '../src/retro-ledger.js'

const TICKET_TEMPLATE = (number: string, execution: string) => `# ${number}: Task ${number}

**What to build:** Do the task.

**Blocked by:** None

**Status:** ready-for-agent

**Execution:** ${execution}
**Worker:** none
**Reports:** none

- [ ] Done
`

interface TicketSpec {
  number: string
  execution?: string
}

async function writeFeature(
  root: string,
  feature: string,
  tickets: readonly TicketSpec[],
): Promise<void> {
  const directory = join(root, '.scratch', feature, 'issues')
  await mkdir(directory, { recursive: true })
  await writeFile(join(root, '.scratch', feature, 'spec.md'), `# ${feature}\n`, 'utf8')
  for (const ticket of tickets) {
    await writeFile(
      join(directory, `${ticket.number}-task.md`),
      TICKET_TEMPLATE(ticket.number, ticket.execution ?? 'pending'),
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

async function writeLedger(value: unknown): Promise<void> {
  await mkdir(dirname(retroLedgerPath()), { recursive: true })
  await writeFile(retroLedgerPath(), typeof value === 'string' ? value : `${JSON.stringify(value)}\n`, 'utf8')
}

async function readLedgerFile(): Promise<RetroLedger> {
  return JSON.parse(await readFile(retroLedgerPath(), 'utf8')) as RetroLedger
}

async function writeReview(
  canonical: string,
  feature: string,
  recordedAt: string,
  taskId: string,
): Promise<void> {
  await mkdir(dirname(finalReviewStatePath()), { recursive: true })
  let state: { version: 1; reviews: Record<string, unknown> } = { version: 1, reviews: {} }
  try {
    state = JSON.parse(await readFile(finalReviewStatePath(), 'utf8'))
  } catch {
    // A missing review state starts empty; the ledger test writes the only entry.
  }
  state.reviews[`${canonical}\u0000${feature}`] = {
    workspace: canonical,
    feature,
    reviewer: 'main-controller',
    reviewerKind: 'main-controller',
    verdict: 'pass',
    summary: 'Looks good.',
    findings: [],
    findingTaskIds: [],
    reviewedTaskIds: [taskId],
    cycle: 1,
    recordedAt,
    file: `.scratch/${feature}/reviews/main-controller.md`,
    referenceTaskId: taskId,
    requestFingerprint: `fp-${feature}`,
  }
  await writeFile(finalReviewStatePath(), `${JSON.stringify(state)}\n`, 'utf8')
}

/** Put every file of one feature directory before any later window start. */
async function ageFeature(root: string, feature: string, when: Date): Promise<void> {
  async function walk(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await walk(path)
      else await utimes(path, when, when)
    }
  }
  await walk(join(root, '.scratch', feature))
}

interface Fixture {
  ctx: Context
  agent: Agent
  canonical: string
  definition: ToolDefinition
  operations: RetroOperations
  guards: Array<(exec: { name: string; agent?: Agent; arguments?: unknown }) => unknown>
}

/**
 * Build the real Workspace admission, Task reader, feature-state reader and
 * retro operations. Only the Host service container is a lightweight fake.
 */
async function fixture(root: string, now?: () => string): Promise<Fixture> {
  const canonical = await realpath(root)
  await mkdir(join(canonical, '.scratch'), { recursive: true })
  await mkdir(dirname(workspaceStatePath()), { recursive: true })
  await writeFile(workspaceStatePath(), `${JSON.stringify({
    version: 1,
    workspaces: {
      [canonical]: {
        root: canonical,
        title: 'retro tool test',
        initEligible: false,
        origin: 'imported',
        planningSessionId: 'main-session',
        createdAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z',
      },
    },
  })}\n`, 'utf8')

  const definitions = new Map<string, ToolDefinition>()
  const guards: Fixture['guards'] = []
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
      guard(guard: (exec: { name: string; agent?: Agent; arguments?: unknown }) => unknown) {
        guards.push(guard)
        return () => {}
      },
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
  const states = createFeatureStateReader(ctx, { workspace: workspaceOperations, tasks })
  const operations = registerRetroTools(ctx, {
    workspace: workspaceOperations,
    states,
    ...(now === undefined ? {} : { now }),
  })
  const definition = definitions.get(RETRO_TOOL_NAME)
  assert.ok(definition !== undefined, 'superagent_retro was registered')
  return { ctx, agent, canonical, definition, operations, guards }
}

function execFor(agent: Agent): ToolRunContext {
  return { agent, signal: new AbortController().signal } as unknown as ToolRunContext
}

test('superagent_retro is registered with the read / record / finish surface', async () => {
  await withHome('retro-tool-registration', async (root) => {
    const { definition, operations } = await fixture(root)
    assert.equal(definition.name, 'superagent_retro')
    const parameters = definition.parameters as {
      properties?: Record<string, { type?: string; enum?: string[]; items?: { type?: string } }>
      required?: string[]
    }
    const properties = parameters.properties ?? {}
    for (const name of [
      'action', 'workspace', 'since', 'feature', 'show', 'all', 'id',
      'fingerprint', 'evidence', 'landing', 'cost', 'instances', 'status', 'reason',
    ]) {
      assert.ok(properties[name] !== undefined, `superagent_retro has the ${name} parameter`)
    }
    assert.deepEqual(properties.action?.enum, ['read', 'record', 'finish'])
    assert.deepEqual(properties.status?.enum, ['open', 'accepted', 'rejected'])
    assert.equal(properties.instances?.type, 'array')
    assert.deepEqual(parameters.required ?? [], ['action'], 'only the action is mandatory for every action')
    assert.match(definition.description, /Domain Lead/i)
    assert.match(definition.description, /duplicate|re-raised/)
    assert.equal(definition.isConcurrencySafe?.({ action: 'read' } as never), true)
    assert.equal(definition.isConcurrencySafe?.({ action: 'record' } as never), false)
    assert.equal(typeof definition.output.render, 'function')
    assert.equal(typeof operations.read, 'function')
    assert.equal(typeof operations.record, 'function')
    assert.equal(typeof operations.finish, 'function')
    assert.ok(
      (PLUGIN_SKILL_IDS as readonly string[]).includes(WORKSPACE_RETRO_SKILL_NAME),
      'the workspace-retro skill id is in PLUGIN_SKILL_IDS, so Workers never receive it',
    )
  })
})

test('read defaults to lastRetroAt across all features and honours since / feature / all', async () => {
  await withHome('retro-tool-window', async (root) => {
    await writeFeature(root, 'alpha', [{ number: '01', execution: 'pending' }])
    await writeFeature(root, 'beta', [{ number: '01', execution: 'done' }])
    await writeFeature(root, 'gamma', [{ number: '01', execution: 'done' }])
    const canonical = await realpath(root)
    await writeReview(canonical, 'beta', '2026-12-20T00:00:00.000Z', 'beta/01')
    await writeReview(canonical, 'gamma', '2026-12-01T00:00:00.000Z', 'gamma/01')
    await ageFeature(root, 'alpha', new Date('2026-12-05T00:00:00.000Z'))
    await ageFeature(root, 'gamma', new Date('2026-12-05T00:00:00.000Z'))
    await writeLedger({ version: 1, lastRetroAt: '2026-12-10T00:00:00.000Z', candidates: [] })

    const { definition, agent } = await fixture(root)
    const exec = execFor(agent)

    const defaultRead = await definition.execute({ action: 'read' }, exec) as any
    assert.equal(defaultRead.action, 'read')
    assert.equal(defaultRead.lastRetroAt, '2026-12-10T00:00:00.000Z')
    assert.equal(defaultRead.since, '2026-12-10T00:00:00.000Z', 'the default start is lastRetroAt')
    assert.equal(defaultRead.feature, null, 'no feature filter by default')
    assert.deepEqual(defaultRead.features.map((entry: any) => entry.feature), ['beta'],
      'features whose records are older than the cursor leave the window')
    assert.deepEqual(defaultRead.dueFeatures, ['beta'])
    assert.equal(defaultRead.features[0].due, true)
    assert.equal(defaultRead.features[0].doneAt, '2026-12-20T00:00:00.000Z')
    assert.equal(defaultRead.retro.doneSince, 1, 'the shared due read model is carried')
    assert.equal(defaultRead.retro.hint, 'Since the last retro, 1 feature became done; you can run /workspace-retro.')

    const since = await definition.execute({
      action: 'read', since: '2026-12-01T00:00:00.000Z',
    }, exec) as any
    assert.equal(since.since, '2026-12-01T00:00:00.000Z')
    assert.deepEqual(since.features.map((entry: any) => entry.feature), ['alpha', 'beta', 'gamma'])
    assert.deepEqual(since.dueFeatures, ['beta'],
      'gamma reached done exactly at the window start, which is not after it')

    const oneFeature = await definition.execute({
      action: 'read', since: '2026-12-01T00:00:00.000Z', feature: 'alpha',
    }, exec) as any
    assert.equal(oneFeature.feature, 'alpha')
    assert.deepEqual(oneFeature.features.map((entry: any) => entry.feature), ['alpha'])
    assert.deepEqual(oneFeature.dueFeatures, [])

    const all = await definition.execute({ action: 'read', all: true }, exec) as any
    assert.equal(all.all, true)
    assert.equal(all.since, null, 'all ignores the cursor')
    assert.deepEqual(all.features.map((entry: any) => entry.feature), ['alpha', 'beta', 'gamma'])
    assert.deepEqual(all.dueFeatures, ['beta', 'gamma'])

    assert.deepEqual(validateJsonSchemaValue(definition.output.schema, defaultRead), [])
    assert.deepEqual(validateJsonSchemaValue(definition.output.schema, all), [])
  })
})

test('show and all expose candidate history with the previous decision of a re-raise', async () => {
  await withHome('retro-tool-history', async (root) => {
    await writeFeature(root, 'alpha', [{ number: '01', execution: 'pending' }])
    await writeLedger({
      version: 1,
      lastRetroAt: '2026-12-10T00:00:00.000Z',
      candidates: [
        {
          id: 'candidate-01',
          fingerprint: 'AGENTS.md#scope:missing-file',
          evidence: 'alpha/01',
          landing: 'AGENTS.md write-scope paragraph',
          cost: 'one paragraph',
          status: 'accepted',
          reason: 'human accepted the wording',
          time: '2026-12-20T00:00:00.000Z',
          instances: ['alpha/01'],
        },
        {
          id: 'candidate-02',
          fingerprint: 'skill:evidence-format',
          evidence: 'beta/01',
          landing: 'workspace-retro evidence format',
          cost: 'one sentence',
          status: 'open',
          time: '2026-12-21T00:00:00.000Z',
          instances: ['beta'],
        },
        {
          id: 'candidate-03',
          fingerprint: 'AGENTS.md#scope:missing-file',
          evidence: 'alpha/02 repeats it',
          landing: 'AGENTS.md write-scope paragraph',
          cost: 'one paragraph',
          status: 'rejected',
          reason: 'not worth another round',
          time: '2026-12-22T00:00:00.000Z',
          instances: ['alpha/02'],
          reRaisedFrom: 'candidate-01',
        },
      ],
    })
    const { definition, agent } = await fixture(root)
    const exec = execFor(agent)

    const plain = await definition.execute({ action: 'read' }, exec) as any
    assert.deepEqual(plain.candidates.map((entry: any) => entry.id), ['candidate-02'],
      'without show only still-open candidates are candidates again')

    const shown = await definition.execute({ action: 'read', show: true }, exec) as any
    assert.equal(shown.show, true)
    assert.deepEqual(shown.candidates.map((entry: any) => entry.id), [
      'candidate-01', 'candidate-02', 'candidate-03',
    ])
    assert.equal(shown.candidates[0].status, 'accepted')
    assert.equal(shown.candidates[0].reason, 'human accepted the wording')
    const reRaised = shown.candidates[2]
    assert.deepEqual(reRaised.previous, {
      id: 'candidate-01',
      status: 'accepted',
      reason: 'human accepted the wording',
      time: '2026-12-20T00:00:00.000Z',
    })
    assert.deepEqual(reRaised.newInstances, ['alpha/02'])

    const byFeature = await definition.execute({
      action: 'read', show: true, feature: 'alpha',
    }, exec) as any
    assert.deepEqual(byFeature.candidates.map((entry: any) => entry.id), ['candidate-01', 'candidate-03'],
      'feature filters candidates through their instances')

    const bySince = await definition.execute({
      action: 'read', show: true, since: '2026-12-21T00:00:00.000Z',
    }, exec) as any
    assert.deepEqual(bySince.candidates.map((entry: any) => entry.id), ['candidate-03'],
      'an explicit since limits candidate time strictly after the boundary')

    const all = await definition.execute({
      action: 'read', all: true, since: '2027-01-01T00:00:00.000Z',
    }, exec) as any
    assert.equal(all.since, null)
    assert.deepEqual(all.candidates.map((entry: any) => entry.id), [
      'candidate-01', 'candidate-02', 'candidate-03',
    ], 'all ignores the window and implies show')

    assert.deepEqual(validateJsonSchemaValue(definition.output.schema, shown), [])
  })
})

test('record stores accepted / rejected with a reason and dedupes by fingerprint and new instance', async () => {
  await withHome('retro-tool-record', async (root) => {
    await writeFeature(root, 'alpha', [{ number: '01', execution: 'pending' }])
    let clock = '2026-12-25T10:00:00.000Z'
    const { definition, agent } = await fixture(root, () => clock)
    const exec = execFor(agent)

    const created = await definition.execute({
      action: 'record',
      fingerprint: 'AGENTS.md#scope:missing-file',
      evidence: 'alpha/01 lost the write-scope file',
      landing: 'AGENTS.md write-scope paragraph',
      cost: 'one paragraph',
      instances: ['alpha/01'],
      status: 'accepted',
      reason: 'human accepted the wording',
    }, exec) as any
    assert.equal(created.outcome, 'created')
    assert.equal(created.recorded, true)
    assert.equal(created.candidate.id, 'candidate-01')
    assert.equal(created.candidate.status, 'accepted')
    assert.equal(created.previous, undefined)
    let ledger = await readLedgerFile()
    assert.equal(ledger.candidates.length, 1)
    assert.equal(ledger.candidates[0]!.reason, 'human accepted the wording')
    assert.deepEqual(ledger.candidates[0]!.instances, ['alpha/01'])

    const duplicate = await definition.execute({
      action: 'record',
      fingerprint: 'AGENTS.md#scope:missing-file',
      evidence: 'alpha/01 again',
      landing: 'AGENTS.md write-scope paragraph',
      cost: 'one paragraph',
      instances: ['alpha/01'],
      status: 'rejected',
      reason: 'changed mind',
    }, exec) as any
    assert.equal(duplicate.outcome, 'duplicate')
    assert.equal(duplicate.recorded, false)
    assert.equal(duplicate.previous.status, 'accepted')
    assert.equal(duplicate.previous.reason, 'human accepted the wording')
    assert.deepEqual(duplicate.newInstances, [])
    assert.equal((await readLedgerFile()).candidates.length, 1,
      'a duplicate is not a new candidate')

    clock = '2026-12-25T11:00:00.000Z'
    const reRaised = await definition.execute({
      action: 'record',
      fingerprint: 'AGENTS.md#scope:missing-file',
      evidence: 'alpha/01 and beta/03 both lost it',
      landing: 'AGENTS.md write-scope paragraph',
      cost: 'one paragraph',
      instances: ['alpha/01', 'alpha/03'],
      status: 'accepted',
      reason: 'a new instance makes it worth landing',
    }, exec) as any
    assert.equal(reRaised.outcome, 're-raised')
    assert.equal(reRaised.recorded, true)
    assert.equal(reRaised.candidate.id, 'candidate-02')
    assert.equal(reRaised.candidate.reRaisedFrom, 'candidate-01')
    assert.deepEqual(reRaised.newInstances, ['alpha/03'])
    assert.equal(reRaised.previous.status, 'accepted')
    assert.equal(reRaised.previous.reason, 'human accepted the wording')
    assert.equal(reRaised.previous.time, '2026-12-25T10:00:00.000Z')
    ledger = await readLedgerFile()
    assert.equal(ledger.candidates.length, 2)
    assert.equal(ledger.candidates[1]!.reRaisedFrom, 'candidate-01')

    await assert.rejects(
      () => definition.execute({
        action: 'record',
        fingerprint: 'skill:no-reason',
        evidence: 'x',
        landing: 'a skill',
        cost: 'one line',
        status: 'rejected',
      }, exec),
      (error: unknown) => error instanceof RetroToolError && error.code === 'reason-required',
    )

    const open = await definition.execute({
      action: 'record',
      fingerprint: 'skill:evidence-format',
      evidence: 'beta/01',
      landing: 'workspace-retro evidence format',
      cost: 'one sentence',
      instances: ['beta/01'],
    }, exec) as any
    assert.equal(open.outcome, 'created')
    assert.equal(open.candidate.status, 'open')
    assert.equal(open.candidate.reason, undefined)
    const decided = await definition.execute({
      action: 'record',
      fingerprint: 'skill:evidence-format',
      evidence: 'beta/01',
      landing: 'workspace-retro evidence format',
      cost: 'one sentence',
      instances: ['beta/01'],
      status: 'rejected',
      reason: 'the current evidence line is enough',
    }, exec) as any
    assert.equal(decided.outcome, 'updated', 'an open candidate is updated, not duplicated')
    assert.equal(decided.candidate.id, open.candidate.id)
    assert.equal((await readLedgerFile()).candidates.length, 3)

    assert.deepEqual(
      validateJsonSchemaValue(definition.output.schema, created),
      [],
    )
    assert.deepEqual(validateJsonSchemaValue(definition.output.schema, reRaised), [])
    assert.deepEqual(validateJsonSchemaValue(definition.output.schema, duplicate), [])
  })
})

test('finish sets lastRetroAt and clears the due window and hint', async () => {
  await withHome('retro-tool-finish', async (root) => {
    await writeFeature(root, 'done-feature', [{ number: '01', execution: 'done' }])
    const canonical = await realpath(root)
    await writeReview(canonical, 'done-feature', '2026-12-20T00:00:00.000Z', 'done-feature/01')
    const { definition, agent } = await fixture(root, () => '2030-01-01T00:00:00.000Z')
    const exec = execFor(agent)

    const before = await definition.execute({ action: 'read' }, exec) as any
    assert.equal(before.lastRetroAt, null)
    assert.equal(before.since, null)
    assert.deepEqual(before.dueFeatures, ['done-feature'])
    assert.equal(before.retro.doneSince, 1)

    const finished = await definition.execute({ action: 'finish' }, exec) as any
    assert.equal(finished.action, 'finish')
    assert.equal(finished.lastRetroAt, '2030-01-01T00:00:00.000Z')
    assert.equal(finished.counts.total, 0)
    assert.equal((await readLedgerFile()).lastRetroAt, '2030-01-01T00:00:00.000Z')

    const after = await definition.execute({ action: 'read' }, exec) as any
    assert.equal(after.lastRetroAt, '2030-01-01T00:00:00.000Z')
    assert.equal(after.since, '2030-01-01T00:00:00.000Z')
    assert.deepEqual(after.dueFeatures, [])
    assert.deepEqual(after.features, [])
    assert.equal(after.retro.doneSince, 0)
    assert.equal(after.retro.hint, undefined)

    assert.deepEqual(validateJsonSchemaValue(definition.output.schema, finished), [])
    assert.deepEqual(validateJsonSchemaValue(definition.output.schema, after), [])
  })
})

test('superagent_retro is Domain-Lead-only: outsider and Worker Sessions are refused', async () => {
  await withHome('retro-tool-admission', async (root) => {
    await writeFeature(root, 'alpha', [{ number: '01', execution: 'pending' }])
    const { operations, guards } = await fixture(root)
    const outsider = {
      id: 'outsider',
      session: { header: { id: 'outsider', origin: 'normal' } },
    } as unknown as Agent
    await assert.rejects(
      () => operations.read({ agent: outsider }),
      (error: unknown) => (error as { code?: string }).code === 'not-main-session',
    )
    const worker = {
      id: 'worker-1',
      session: { header: { id: 'worker-1', origin: 'subagent' } },
    } as unknown as Agent
    await assert.rejects(
      () => operations.record({
        agent: worker,
        fingerprint: 'fp',
        evidence: 'e',
        landing: 'l',
        cost: 'c',
      }),
      (error: unknown) => (error as { code?: string }).code === 'worker-not-eligible',
    )

    assert.equal(guards.length, 1, 'the tool installs one Worker guard')
    const denial = guards[0]!({ name: RETRO_TOOL_NAME, agent: worker }) as
      | { reason?: string; info?: { code?: string } }
      | undefined
    assert.match(denial?.reason ?? '', /unavailable to Worker/i)
    assert.equal(denial?.info?.code, 'WORKER_RETRO_FORBIDDEN')
    assert.equal(guards[0]!({ name: 'not_retro', agent: worker }), undefined)
  })
})
