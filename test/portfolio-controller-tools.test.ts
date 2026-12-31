import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import {
  buildFeatureDependencyGraph,
  classifyFeatureSchedulability,
  featureDependencyStatus,
} from '../src/feature-schedulability.js'
import type {
  FeatureDependencyStatus,
  FeatureSchedulability,
} from '../src/feature-schedulability.js'
import { registerPortfolioControllerTools, selectActiveRepairRequests, selectRepairLedgerRequests } from '../src/portfolio-controller-tools.js'
import { portfolioControllerScopes } from '../src/portfolio-controller.js'
import type {
  PortfolioControllerOperations,
  PortfolioControllerRunRow,
  PortfolioControllerStatusResult,
} from '../src/portfolio-controller.js'
import type {
  PortfolioAutoScheduleState,
  PortfolioAutoScheduleUnschedulable,
} from '../src/portfolio-auto-schedule.js'

const WORKSPACE = '/workspace'

/** The status output the real tool returns for `action: "status"`. */
interface StatusOutput {
  action: string
  message: string
  runs: PortfolioControllerRunRow[]
  warnings: string[]
  autoSchedule: PortfolioAutoScheduleState
}

/**
 * Register the real portfolio tool against a definition-capturing Host seam.
 * Only `operations.status` is read, so the fixture supplies that one read and
 * returns whatever status result the test derived from the real dependency and
 * schedulability producers.
 */
function registeredPortfolioTool(
  status: PortfolioControllerStatusResult,
  options: { ledgerStore?: { read(): Promise<unknown> }; agentId?: string } = {},
): { definition: ToolDefinition; exec: ToolRunContext } {
  const definitions = new Map<string, ToolDefinition>()
  const ctx = {
    reflect: { get: () => undefined },
    agents: { list: () => [] },
    on: () => () => {},
    effect: () => () => {},
    tools: {
      register(definition: ToolDefinition) {
        definitions.set(definition.name, definition)
        return () => {}
      },
      guard: () => () => {},
    },
    logger: { warn() {} },
  } as unknown as Context
  const operations = {
    status: async () => status,
  } as unknown as PortfolioControllerOperations
  registerPortfolioControllerTools(
    ctx,
    operations,
    undefined,
    options.ledgerStore as never,
  )
  const definition = definitions.get('superagent_portfolio')
  assert.ok(definition !== undefined, 'superagent_portfolio is registered')
  const agent = { id: options.agentId ?? 'portfolio-controller' } as unknown as Agent
  const exec = { agent, signal: new AbortController().signal } as unknown as ToolRunContext
  return { definition, exec }
}

function dependencyGraph(specs: Record<string, string>) {
  return buildFeatureDependencyGraph(
    Object.entries(specs).map(([feature, spec]) => ({ feature, spec })),
  )
}

/** Run the shared classifier exactly as the auto-scheduler does for a dependency. */
function dependencyVerdict(
  feature: string,
  dependency: FeatureDependencyStatus,
): FeatureSchedulability {
  return classifyFeatureSchedulability({
    feature,
    hasSpec: true,
    needsRun: false,
    ticketCount: 0,
    dependency,
  })
}

function autoScheduleState(
  unschedulable: PortfolioAutoScheduleUnschedulable[],
): PortfolioAutoScheduleState {
  return {
    status: 'no-candidates',
    awaitingStart: false,
    wakeAttempts: 0,
    maxWakeAttempts: 3,
    candidates: [],
    unschedulable,
    message: 'No feature inside the authorized scope needs a run right now.',
  }
}

function runRow(
  feature: string,
  schedulability: FeatureSchedulability,
  planRequired: string[] = [],
): PortfolioControllerRunRow {
  return {
    workspace: WORKSPACE,
    feature,
    status: 'idle',
    ready: [],
    running: [],
    review: [],
    unfinished: [],
    runTriggers: [],
    schedulability,
    planRequired,
    message: `${feature} status`,
  }
}

function statusWith(input: {
  runs?: PortfolioControllerRunRow[]
  unschedulable?: PortfolioAutoScheduleUnschedulable[]
}): PortfolioControllerStatusResult {
  const runs = input.runs ?? []
  const autoSchedule = autoScheduleState(input.unschedulable ?? [])
  return {
    runs,
    warnings: [],
    autoSchedule,
    message: runs.map(row => `${row.workspace} ${row.feature}: ${row.status}`).join('; ')
      + ` ${autoSchedule.message}`,
  }
}

const WAITING_GRAPH = dependencyGraph({
  'feishu-human-loop': '# feishu-human-loop\n\n**Depends on:** dl-human-questions\n',
  'dl-human-questions': '# dl-human-questions\n',
})

test('superagent_portfolio status accepts a dependency-waiting unschedulable row and keeps planRequired readable', async () => {
  const dependency = featureDependencyStatus({
    feature: 'feishu-human-loop',
    graph: WAITING_GRAPH,
    providers: [{ feature: 'dl-human-questions', done: 2, total: 5 }],
  })
  assert.ok(dependency !== undefined, 'a declared dependency has a status')
  assert.equal(dependency.state, 'waiting')
  assert.deepEqual(dependency.waitingOn, { kind: 'feature', ref: 'dl-human-questions' })

  const verdict = dependencyVerdict('feishu-human-loop', dependency)
  assert.equal(verdict.schedulable, false)
  assert.equal(verdict.reason, 'dependency-waiting')
  assert.equal(verdict.nextStep, 'wait')
  assert.deepEqual(verdict.dependency, dependency)

  const { definition, exec } = registeredPortfolioTool(statusWith({
    runs: [runRow('feishu-human-loop', verdict, ['feishu-human-loop/06'])],
    unschedulable: [{
      workspace: WORKSPACE,
      feature: 'feishu-human-loop',
      schedulability: verdict,
    }],
  }))
  const value = await definition.execute({ action: 'status' }, exec) as StatusOutput

  assert.equal(value.autoSchedule.unschedulable[0]?.schedulability.dependency?.state, 'waiting')
  assert.deepEqual(
    validateJsonSchemaValue(definition.output.schema, value),
    [],
    'the superagent_portfolio output schema accepts the dependency-waiting status payload',
  )
  assert.deepEqual(
    value.runs[0]?.planRequired,
    ['feishu-human-loop/06'],
    'the controller can still read the plan frontier from the validated status',
  )
})

test('the superagent_portfolio output schema accepts satisfied providers, a cycle path and unresolved / cross-workspace refs', async () => {
  const satisfiedDependency = featureDependencyStatus({
    feature: 'consumer',
    graph: dependencyGraph({
      consumer: '# consumer\n\n**Depends on:** alpha, beta\n',
      alpha: '# alpha\n',
      beta: '# beta\n',
    }),
    providers: [
      { feature: 'alpha', archived: true, done: 9, total: 9 },
      { feature: 'beta', done: 4, total: 4, reviewed: true },
    ],
  })
  assert.equal(satisfiedDependency?.state, 'satisfied')
  assert.deepEqual(satisfiedDependency?.providers, [
    { feature: 'alpha', archived: true, done: 9, total: 9 },
    { feature: 'beta', done: 4, total: 4, reviewed: true },
  ])
  const satisfiedVerdict = classifyFeatureSchedulability({
    feature: 'consumer',
    hasSpec: true,
    needsRun: true,
    ticketCount: 2,
    dependency: satisfiedDependency,
  })
  assert.equal(satisfiedVerdict.schedulable, true)
  assert.equal(satisfiedVerdict.reason, 'runnable')

  const cycleDependency = featureDependencyStatus({
    feature: 'cycle-a',
    graph: dependencyGraph({
      'cycle-a': '# cycle-a\n\n**Depends on:** cycle-b\n',
      'cycle-b': '# cycle-b\n\n**Depends on:** cycle-a\n',
    }),
  })
  assert.equal(cycleDependency?.state, 'cycle')
  assert.deepEqual(cycleDependency?.path, ['cycle-a', 'cycle-b', 'cycle-a'])
  const cycleVerdict = dependencyVerdict('cycle-a', cycleDependency)
  assert.equal(cycleVerdict.reason, 'dependency-cycle')
  assert.equal(cycleVerdict.nextStep, 'fix-dependencies')

  const unresolvedDependency = featureDependencyStatus({
    feature: 'dangling',
    graph: dependencyGraph({
      dangling: '# dangling\n\n**Depends on:** ghost\n',
    }),
  })
  assert.equal(unresolvedDependency?.state, 'unresolved')
  assert.equal(unresolvedDependency?.ref, 'ghost')
  const unresolvedVerdict = dependencyVerdict('dangling', unresolvedDependency)
  assert.equal(unresolvedVerdict.reason, 'dependency-unresolved')
  assert.equal(unresolvedVerdict.nextStep, 'fix-dependencies')

  const crossWorkspaceDependency = featureDependencyStatus({
    feature: 'foreign',
    graph: dependencyGraph({
      foreign: '# foreign\n\n**Depends on:** other-workspace/alpha\n',
    }),
  })
  assert.equal(crossWorkspaceDependency?.state, 'cross-workspace')
  assert.equal(crossWorkspaceDependency?.ref, 'other-workspace/alpha')
  const crossWorkspaceVerdict = dependencyVerdict('foreign', crossWorkspaceDependency)
  assert.equal(crossWorkspaceVerdict.reason, 'dependency-cross-workspace')
  assert.equal(crossWorkspaceVerdict.nextStep, 'fix-dependencies')

  const { definition, exec } = registeredPortfolioTool(statusWith({
    runs: [runRow('consumer', satisfiedVerdict, ['consumer/02'])],
    unschedulable: [
      { workspace: WORKSPACE, feature: 'cycle-a', schedulability: cycleVerdict },
      { workspace: WORKSPACE, feature: 'dangling', schedulability: unresolvedVerdict },
      { workspace: WORKSPACE, feature: 'foreign', schedulability: crossWorkspaceVerdict },
    ],
  }))
  const value = await definition.execute({ action: 'status' }, exec) as StatusOutput

  assert.deepEqual(
    value.runs[0]?.schedulability.dependency,
    satisfiedDependency,
    'a satisfied dependency carries its archived / reviewed providers on the run row',
  )
  assert.deepEqual(
    value.autoSchedule.unschedulable.map(row => row.schedulability.dependency),
    [cycleDependency, unresolvedDependency, crossWorkspaceDependency],
    'the unschedulable rows carry the real cycle path and refs',
  )
  assert.deepEqual(
    validateJsonSchemaValue(definition.output.schema, value),
    [],
    'every actual FeatureDependencyStatus shape passes the superagent_portfolio output schema',
  )
})

test('the schedulability dependency declaration stays closed and requires its actual fields', async () => {
  const dependency = featureDependencyStatus({
    feature: 'feishu-human-loop',
    graph: WAITING_GRAPH,
    providers: [{ feature: 'dl-human-questions', done: 2, total: 5 }],
  })
  assert.ok(dependency !== undefined)
  const verdict = dependencyVerdict('feishu-human-loop', dependency)
  const { definition, exec } = registeredPortfolioTool(statusWith({
    unschedulable: [{
      workspace: WORKSPACE,
      feature: 'feishu-human-loop',
      schedulability: verdict,
    }],
  }))
  const value = await definition.execute({ action: 'status' }, exec) as StatusOutput
  const violationsOf = (candidate: unknown): string[] => validateJsonSchemaValue(definition.output.schema, candidate)

  const withExtra = structuredClone(value) as unknown as {
    autoSchedule: { unschedulable: Array<{ schedulability: { dependency: Record<string, unknown> } }> }
  }
  withExtra.autoSchedule.unschedulable[0]!.schedulability.dependency = {
    ...withExtra.autoSchedule.unschedulable[0]!.schedulability.dependency,
    futureField: true,
  }
  assert.ok(
    violationsOf(withExtra).some(violation => (
      violation.includes('autoSchedule.unschedulable[0].schedulability.dependency.futureField')
      && violation.includes('not a declared property')
    )),
    'an undeclared field on dependency is still rejected',
  )

  const { state: _state, ...withoutState } = dependency as unknown as Record<string, unknown>
  const missingState = structuredClone(value) as unknown as {
    autoSchedule: { unschedulable: Array<{ schedulability: { dependency: Record<string, unknown> } }> }
  }
  missingState.autoSchedule.unschedulable[0]!.schedulability.dependency = withoutState
  assert.ok(
    violationsOf(missingState).some(violation => violation.includes('dependency.state')),
    'dependency.state is required',
  )

  const missingProviderField = structuredClone(value) as unknown as {
    autoSchedule: { unschedulable: Array<{ schedulability: { dependency: Record<string, unknown> } }> }
  }
  missingProviderField.autoSchedule.unschedulable[0]!.schedulability.dependency = {
    ...dependency,
    providers: [{ feature: 'dl-human-questions', total: 5 }],
  }
  assert.ok(
    violationsOf(missingProviderField).some(violation => (
      violation.includes('schedulability.dependency.providers[0].done')
      && violation.includes('missing required property')
    )),
    'a provider requires done and total',
  )

  const missingWaitingRef = structuredClone(value) as unknown as {
    autoSchedule: { unschedulable: Array<{ schedulability: { dependency: Record<string, unknown> } }> }
  }
  missingWaitingRef.autoSchedule.unschedulable[0]!.schedulability.dependency = {
    ...dependency,
    waitingOn: { kind: 'feature' },
  }
  assert.ok(
    violationsOf(missingWaitingRef).some(violation => (
      violation.includes('schedulability.dependency.waitingOn.ref')
      && violation.includes('missing required property')
    )),
    'waitingOn requires kind and ref',
  )
})

async function seedRepairLedgerFixture(): Promise<{
  root: string
  realRoot: string
  otherRoot: string
  requests: Array<Record<string, unknown>>
}> {
  const root = await mkdtemp(join(tmpdir(), 'portfolio-repair-ledger-reads-'))
  const otherRoot = await mkdtemp(join(tmpdir(), 'portfolio-repair-ledger-other-'))
  const realRoot = await realpath(root)
  const realOtherRoot = await realpath(otherRoot)
  const marker = `${JSON.stringify({ archivedAt: '2026-12-19T10:00:00.000Z', archivedBy: 'planning-session' })}\n`
  for (const workspace of [root, otherRoot]) {
    for (const feature of ['active', 'legacy-archived', 'cold-archived']) {
      await mkdir(join(workspace, '.scratch', feature, 'issues'), { recursive: true })
      await writeFile(join(workspace, '.scratch', feature, 'spec.md'), `# ${feature}\n`, 'utf8')
    }
  }
  await writeFile(join(root, '.scratch', 'legacy-archived', '.archive.json'), marker, 'utf8')
  const coldArchive = join(root, '.scratch', 'archive', 'cold-archived')
  await mkdir(coldArchive, { recursive: true })
  await writeFile(join(coldArchive, 'spec.md'), '# cold-archived\n', 'utf8')
  await writeFile(join(root, '.scratch', 'cold-archived', '.archive.json'), marker, 'utf8')
  const request = (
    id: string,
    workspace: string,
    feature: string,
    status: string,
    createdAt: string,
  ) => ({
    id,
    workspace,
    feature,
    task: `${feature}/01`,
    kind: 'ticket',
    risk: 'major',
    status,
    phenomenon: `Phenomenon for ${feature}`,
    createdAt,
  })
  return {
    root,
    realRoot,
    otherRoot: realOtherRoot,
    requests: [
      request('active-open', realRoot, 'active', 'open', '2026-12-30T01:00:00.000Z'),
      request('active-accepted', realRoot, 'active', 'accepted', '2026-12-30T02:00:00.000Z'),
      request('legacy-open', realRoot, 'legacy-archived', 'open', '2026-12-30T03:00:00.000Z'),
      request('cold-open', realRoot, 'cold-archived', 'open', '2026-12-30T04:00:00.000Z'),
      request('deleted-open', realRoot, 'deleted-feature', 'open', '2026-12-30T05:00:00.000Z'),
      request('other-open', realOtherRoot, 'active', 'open', '2026-12-30T06:00:00.000Z'),
    ],
  }
}

test('repair_requests returns only records of existing unarchived features and keeps workspace/status filters', async () => {
  const fixture = await seedRepairLedgerFixture()
  const previousController = portfolioControllerScopes.sessionId()
  try {
    const agentId = 'repair-ledger-read-controller'
    portfolioControllerScopes.set(agentId)
    const state = {
      version: 1 as const,
      requests: Object.fromEntries(fixture.requests.map(row => [String(row.id), row])),
    }
    const before = JSON.stringify(state)
    const ledgerStore = { async read() { return state } }
    const { definition, exec } = registeredPortfolioTool(statusWith({}), { ledgerStore, agentId })

    const scoped = await definition.execute({ action: 'repair_requests', workspace: fixture.realRoot }, exec) as {
      action: string
      message: string
      requests: Array<{ id: string }>
    }
    assert.equal(scoped.action, 'repair_requests')
    assert.deepEqual(scoped.requests.map(row => row.id), ['active-accepted', 'active-open'])
    assert.match(scoped.message, /2 repair request\(s\): 1 open, 1 accepted, 0 rejected, 0 stale\./u)

    const accepted = await definition.execute({
      action: 'repair_requests',
      workspace: fixture.realRoot,
      requestStatus: 'accepted',
    }, exec) as { requests: Array<{ id: string }> }
    assert.deepEqual(accepted.requests.map(row => row.id), ['active-accepted'],
      'the requestStatus filter still narrows the active read view')

    const open = await definition.execute({
      action: 'repair_requests',
      requestStatus: 'open',
    }, exec) as { requests: Array<{ id: string }> }
    assert.deepEqual(open.requests.map(row => row.id), ['other-open', 'active-open'],
      'without a workspace filter every active feature record stays visible in newest-first order')

    const all = await definition.execute({ action: 'repair_requests' }, exec) as {
      requests: Array<{ id: string }>
    }
    assert.deepEqual(
      all.requests.map(row => row.id),
      ['other-open', 'active-accepted', 'active-open'],
      'archived and deleted feature records are omitted from the default read view',
    )
    assert.equal(JSON.stringify(state), before, 'the ledger object is neither rewritten nor pruned')
    assert.equal(fixture.requests.some(row => row.id === 'legacy-open'), true)
    assert.equal(fixture.requests.some(row => row.id === 'cold-open'), true)
    assert.equal(fixture.requests.some(row => row.id === 'deleted-open'), true)

    // The pure selectors keep their original workspace/status semantics; only
    // the active-feature liveness check removes archived and deleted records.
    const selected = selectRepairLedgerRequests(fixture.requests as never, {
      workspace: fixture.realRoot,
      status: 'open',
    })
    assert.deepEqual(selected.map(row => row.id), [
      'deleted-open', 'cold-open', 'legacy-open', 'active-open',
    ])
    const active = await selectActiveRepairRequests(selected)
    assert.deepEqual(active.map(row => row.id), ['active-open'])
  } finally {
    portfolioControllerScopes.set(previousController)
    await rm(fixture.root, { recursive: true, force: true })
    await rm(fixture.otherRoot, { recursive: true, force: true })
  }
})
