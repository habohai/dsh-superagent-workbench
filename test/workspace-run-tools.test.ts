import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import {
  buildFeatureDependencyGraph,
  featureDependencyStatus,
} from '../src/feature-schedulability.js'
import type {
  FeatureDependencyStatus,
  FeatureSchedulability,
} from '../src/feature-schedulability.js'
import { readFeatureSchedulability } from '../src/feature-schedulability-read.js'
import {
  registerWorkspaceRunTools,
  WORKSPACE_RUN_TOOL_NAME,
} from '../src/workspace-run-tools.js'
import type {
  WorkspaceRunOperations,
  WorkspaceRunStatusResult,
} from '../src/workspace-run-operations.js'

const WORKSPACE = '/workspace'

/** The status output the real tool returns for `action: "status"`. */
interface StatusOutput {
  action: string
  message: string
  workspace: string
  feature: string
  status?: string
  run?: { status: string }
  taskSummaries: unknown[]
  ready: string[]
  running: string[]
  review: string[]
  unfinished: string[]
  runTriggers: string[]
  schedulability: FeatureSchedulability
}

/**
 * Register the real run tool against a definition-capturing Host seam. Only
 * `operations.status` is read, so the fixture supplies that one read and
 * returns the status result the test derived from the real schedulability
 * producer.
 */
function registeredRunTool(
  status: WorkspaceRunStatusResult,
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
    commands: {
      register: () => () => {},
    },
    logger: { warn() {}, info() {}, error() {}, debug() {} },
  } as unknown as Context
  const operations = {
    status: async () => status,
  } as unknown as WorkspaceRunOperations
  registerWorkspaceRunTools(ctx, operations)
  const definition = definitions.get(WORKSPACE_RUN_TOOL_NAME)
  assert.ok(definition !== undefined, 'superagent_run is registered')
  const agent = { id: 'portfolio-controller' } as unknown as Agent
  const exec = { agent, signal: new AbortController().signal } as unknown as ToolRunContext
  return { definition, exec }
}

function dependencyGraph(specs: Record<string, string>) {
  return buildFeatureDependencyGraph(
    Object.entries(specs).map(([feature, spec]) => ({ feature, spec })),
  )
}

/** Read the verdict exactly as the run status does, with the given dependency. */
async function statusVerdict(
  feature: string,
  dependency: FeatureDependencyStatus | undefined,
  options: { needsRun?: boolean; ticketCount?: number } = {},
): Promise<FeatureSchedulability> {
  return readFeatureSchedulability({
    workspace: WORKSPACE,
    feature,
    hasSpec: true,
    archived: false,
    tasks: [],
    ticketCount: options.ticketCount ?? 0,
    needsRun: options.needsRun ?? false,
    ...(dependency === undefined ? { withoutDependencies: true } : { dependency }),
  })
}

/** The status result the run operations return for an idle feature. */
function statusResult(
  feature: string,
  schedulability: FeatureSchedulability,
): WorkspaceRunStatusResult {
  return {
    workspace: WORKSPACE,
    feature,
    run: {
      status: 'idle',
      startedAt: '2026-12-31T10:00:00.000Z',
      updatedAt: '2026-12-31T10:05:00.000Z',
      planningSessionId: 'orchestrator-session',
      maxConcurrent: 2,
    },
    taskSummaries: [],
    ready: [],
    running: [],
    review: [],
    unfinished: [],
    runTriggers: [],
    schedulability,
    message: `Feature ${feature}: 0 ready, 0 running, 0 waiting for integration, 0 unfinished Task(s).`,
  }
}

const WAITING_GRAPH = dependencyGraph({
  'feishu-human-loop': '# feishu-human-loop\n\n**Depends on:** dl-human-questions\n',
  'dl-human-questions': '# dl-human-questions\n',
})

test('superagent_run status accepts a dependency-waiting schedulability verdict through the registered output schema', async () => {
  const dependency = featureDependencyStatus({
    feature: 'feishu-human-loop',
    graph: WAITING_GRAPH,
    providers: [{ feature: 'dl-human-questions', done: 2, total: 5 }],
  })
  assert.ok(dependency !== undefined, 'a declared dependency has a status')
  assert.equal(dependency.state, 'waiting')
  assert.deepEqual(dependency.waitingOn, { kind: 'feature', ref: 'dl-human-questions' })

  const verdict = await statusVerdict('feishu-human-loop', dependency)
  assert.equal(verdict.schedulable, false)
  assert.equal(verdict.reason, 'dependency-waiting')
  assert.equal(verdict.nextStep, 'wait')
  assert.deepEqual(verdict.dependency, dependency)

  const { definition, exec } = registeredRunTool(statusResult('feishu-human-loop', verdict))
  const value = await definition.execute({ action: 'status' }, exec) as StatusOutput

  assert.equal(value.action, 'status')
  assert.equal(value.status, 'idle')
  assert.deepEqual(value.schedulability.dependency, dependency)
  assert.deepEqual(
    validateJsonSchemaValue(definition.output.schema, value),
    [],
    'the superagent_run output schema accepts the dependency-waiting status payload',
  )
})

test('the superagent_run output schema accepts satisfied providers, a cycle path, unresolved / cross-workspace refs and a dependency-free verdict', async () => {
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
  const satisfiedVerdict = await statusVerdict('consumer', satisfiedDependency, {
    needsRun: true,
    ticketCount: 2,
  })
  assert.equal(satisfiedVerdict.schedulable, true)
  assert.equal(satisfiedVerdict.reason, 'runnable')
  assert.deepEqual(satisfiedVerdict.dependency, satisfiedDependency)

  const cycleDependency = featureDependencyStatus({
    feature: 'cycle-a',
    graph: dependencyGraph({
      'cycle-a': '# cycle-a\n\n**Depends on:** cycle-b\n',
      'cycle-b': '# cycle-b\n\n**Depends on:** cycle-a\n',
    }),
  })
  assert.equal(cycleDependency?.state, 'cycle')
  assert.deepEqual(cycleDependency?.path, ['cycle-a', 'cycle-b', 'cycle-a'])
  const cycleVerdict = await statusVerdict('cycle-a', cycleDependency)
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
  const unresolvedVerdict = await statusVerdict('dangling', unresolvedDependency)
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
  const crossWorkspaceVerdict = await statusVerdict('foreign', crossWorkspaceDependency)
  assert.equal(crossWorkspaceVerdict.reason, 'dependency-cross-workspace')
  assert.equal(crossWorkspaceVerdict.nextStep, 'fix-dependencies')

  const scenarios: Array<{ feature: string; verdict: FeatureSchedulability; expected: FeatureDependencyStatus }> = [
    { feature: 'consumer', verdict: satisfiedVerdict, expected: satisfiedDependency },
    { feature: 'cycle-a', verdict: cycleVerdict, expected: cycleDependency },
    { feature: 'dangling', verdict: unresolvedVerdict, expected: unresolvedDependency },
    { feature: 'foreign', verdict: crossWorkspaceVerdict, expected: crossWorkspaceDependency },
  ]
  for (const scenario of scenarios) {
    const { definition, exec } = registeredRunTool(statusResult(scenario.feature, scenario.verdict))
    const value = await definition.execute({ action: 'status' }, exec) as StatusOutput
    assert.deepEqual(
      value.schedulability.dependency,
      scenario.expected,
      `${scenario.feature} keeps the real ${scenario.expected.state} dependency on the status output`,
    )
    assert.deepEqual(
      validateJsonSchemaValue(definition.output.schema, value),
      [],
      `the superagent_run output schema accepts the ${scenario.expected.state} dependency shape`,
    )
  }

  const dependencyFree = await statusVerdict('plain', undefined, { needsRun: true, ticketCount: 1 })
  assert.equal(dependencyFree.reason, 'runnable')
  assert.equal('dependency' in dependencyFree, false)
  const { definition, exec } = registeredRunTool(statusResult('plain', dependencyFree))
  const plainValue = await definition.execute({ action: 'status' }, exec) as StatusOutput
  assert.deepEqual(
    validateJsonSchemaValue(definition.output.schema, plainValue),
    [],
    'a dependency-free status payload still validates and omits the optional dependency',
  )
})

test('the run schedulability dependency declaration stays closed and requires its actual fields', async () => {
  const dependency = featureDependencyStatus({
    feature: 'feishu-human-loop',
    graph: WAITING_GRAPH,
    providers: [{ feature: 'dl-human-questions', done: 2, total: 5 }],
  })
  assert.ok(dependency !== undefined)
  const verdict = await statusVerdict('feishu-human-loop', dependency)
  const { definition, exec } = registeredRunTool(statusResult('feishu-human-loop', verdict))
  const value = await definition.execute({ action: 'status' }, exec) as StatusOutput
  const violationsOf = (candidate: unknown): string[] => validateJsonSchemaValue(definition.output.schema, candidate)
  type MutableDependencyOutput = { schedulability: { dependency: Record<string, unknown> } }
  const withDependency = (next: Record<string, unknown>): MutableDependencyOutput => {
    const clone = structuredClone(value) as unknown as MutableDependencyOutput
    clone.schedulability.dependency = next
    return clone
  }

  const withExtra = withDependency({
    ...(dependency as unknown as Record<string, unknown>),
    futureField: true,
  })
  assert.ok(
    violationsOf(withExtra).some(violation => (
      violation.includes('schedulability.dependency.futureField')
      && violation.includes('not a declared property')
    )),
    'an undeclared field on dependency is still rejected',
  )

  const withExtraProviderField = withDependency({
    ...(dependency as unknown as Record<string, unknown>),
    providers: [{ feature: 'dl-human-questions', done: 2, total: 5, futureField: true }],
  })
  assert.ok(
    violationsOf(withExtraProviderField).some(violation => (
      violation.includes('schedulability.dependency.providers[0].futureField')
      && violation.includes('not a declared property')
    )),
    'an undeclared field on a dependency provider is still rejected',
  )

  const withExtraWaitingOnField = withDependency({
    ...(dependency as unknown as Record<string, unknown>),
    waitingOn: { kind: 'feature', ref: 'dl-human-questions', futureField: true },
  })
  assert.ok(
    violationsOf(withExtraWaitingOnField).some(violation => (
      violation.includes('schedulability.dependency.waitingOn.futureField')
      && violation.includes('not a declared property')
    )),
    'an undeclared field on waitingOn is still rejected',
  )

  const { state: _state, ...withoutState } = dependency as unknown as Record<string, unknown>
  const missingState = withDependency(withoutState)
  assert.ok(
    violationsOf(missingState).some(violation => violation.includes('schedulability.dependency.state')),
    'dependency.state is required',
  )

  const unknownState = withDependency({
    ...(dependency as unknown as Record<string, unknown>),
    state: 'future-state',
  })
  assert.ok(
    violationsOf(unknownState).some(violation => violation.includes('schedulability.dependency.state')),
    'dependency.state only admits the states the Host emits',
  )

  const missingProviderField = withDependency({
    ...(dependency as unknown as Record<string, unknown>),
    providers: [{ feature: 'dl-human-questions', total: 5 }],
  })
  assert.ok(
    violationsOf(missingProviderField).some(violation => (
      violation.includes('schedulability.dependency.providers[0].done')
      && violation.includes('missing required property')
    )),
    'a provider requires done and total',
  )

  const missingWaitingRef = withDependency({
    ...(dependency as unknown as Record<string, unknown>),
    waitingOn: { kind: 'feature' },
  })
  assert.ok(
    violationsOf(missingWaitingRef).some(violation => (
      violation.includes('schedulability.dependency.waitingOn.ref')
      && violation.includes('missing required property')
    )),
    'waitingOn requires kind and ref',
  )
})
