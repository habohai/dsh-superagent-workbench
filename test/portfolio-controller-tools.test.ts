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
import {
  PORTFOLIO_REQUEST_REPAIR_DESCRIPTION_EN,
  PORTFOLIO_REQUEST_REPAIR_DESCRIPTION_ZH,
  registerPortfolioControllerTools,
  selectActiveRepairRequests,
  selectRepairLedgerRequests,
} from '../src/portfolio-controller-tools.js'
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
  options: {
    ledgerStore?: { read(): Promise<unknown> }
    agentId?: string
    requestRepair?: (input: unknown) => Promise<unknown>
  } = {},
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
    ...(options.requestRepair === undefined ? {} : { requestRepair: options.requestRepair }),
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

test('superagent_portfolio requestRepair exposes optional options and recommendedOptionId and describes humanTitle as the direct-question card title', () => {
  const { definition } = registeredPortfolioTool(statusWith({}))
  const properties = definition.parameters.properties as Record<string, {
    type?: string
    enum?: readonly string[]
    description?: string
    items?: {
      type?: string
      required?: readonly string[]
      properties?: Record<string, {
        type?: string
        enum?: readonly string[]
      }>
      additionalProperties?: boolean
    }
  }>
  const options = properties.options
  assert.ok(options, 'the requestRepair schema exposes options')
  assert.equal(options.type, 'array')
  assert.equal(options.items?.type, 'object')
  assert.equal(options.items?.additionalProperties, false)
  assert.deepEqual(Object.keys(options.items?.properties ?? {}).sort(), ['consequence', 'id', 'label', 'role'])
  assert.deepEqual([...(options.items?.required ?? [])].sort(), ['id', 'label', 'role'],
    'id, label and role are required on one structured option; consequence is optional')
  for (const field of ['id', 'label', 'role']) {
    assert.equal(options.items?.properties?.[field]?.type, 'string')
  }
  assert.deepEqual(options.items?.properties?.role?.enum, ['act', 'decline', 'hold'],
    'an option role reuses the three existing callback semantics')
  assert.equal(options.items?.properties?.consequence?.type, 'string')
  assert.equal(properties.recommendedOptionId?.type, 'string')

  assert.match(properties.humanTitle?.description ?? '', /direct(?:ly)? (?:as )?the question the person must decide/iu)
  assert.match(properties.humanTitle?.description ?? '', /decision card title/u)
  assert.match(options.description ?? '', /2–3 concrete options/u)
  assert.match(options.description ?? '', /act \/ decline \/ hold/u)
  assert.match(options.description ?? '', /Routine requests never carry options/u)
  assert.match(properties.recommendedOptionId?.description ?? '', /must name one of options/u)

  // The exported copy the tool embeds carries the same contract in both languages.
  for (const text of ['options', 'recommendedOptionId', '2–3 concrete options', 'recommendedOptionId', 'legacy four-line contract', 'routine request never notifies']) {
    assert.ok(PORTFOLIO_REQUEST_REPAIR_DESCRIPTION_EN.includes(text), `the English repair description carries ${text}`)
  }
  assert.match(PORTFOLIO_REQUEST_REPAIR_DESCRIPTION_EN, /humanTitle as the direct question the person must decide/u)
  assert.match(PORTFOLIO_REQUEST_REPAIR_DESCRIPTION_EN, /read-only card without choices/u)
  for (const text of ['options', 'recommendedOptionId', '2–3 个具体选项', '旧四行契约', '只读卡降级', 'routine 请求永远不通知', 'routine 请求永远不通知，也不带选项']) {
    assert.ok(PORTFOLIO_REQUEST_REPAIR_DESCRIPTION_ZH.includes(text), `the Chinese repair description carries ${text}`)
  }
  assert.match(PORTFOLIO_REQUEST_REPAIR_DESCRIPTION_ZH, /humanTitle 直接写要人决定的问题/u)
  assert.match(PORTFOLIO_REQUEST_REPAIR_DESCRIPTION_ZH, /不会把 id、role 这类技术字段写进人话正文/u)
})

test('superagent_portfolio items[].plan keeps the plan schema while dropping only its duplicate descriptions', () => {
  const { definition } = registeredPortfolioTool(statusWith({}))
  const properties = definition.parameters.properties as Record<string, unknown>
  const topPlan = (properties.plan as { items?: { properties?: unknown } }).items?.properties
  const nestedPlan = (properties.items as {
    items?: { properties?: { plan?: { items?: { properties?: unknown } } } }
  }).items?.properties?.plan?.items?.properties
  assert.ok(topPlan !== undefined && nestedPlan !== undefined)

  function withoutDescriptions(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(withoutDescriptions)
    if (value === null || typeof value !== 'object') return value
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== 'description')
        .map(([key, child]) => [key, withoutDescriptions(child)]),
    )
  }

  assert.deepEqual(nestedPlan, withoutDescriptions(topPlan),
    'the nested plan copy changes only descriptions, never names, types, enums or defaults')
  assert.ok(!JSON.stringify(nestedPlan).includes('"description"'),
    'the nested plan copy carries no duplicate prose')
  assert.ok(JSON.stringify(nestedPlan).length < JSON.stringify(topPlan).length)
})

test('superagent_portfolio requestRepair forwards options and the recommendation inside the human block, and omits them on legacy calls', async () => {
  const calls: Array<Record<string, unknown>> = []
  const { definition, exec } = registeredPortfolioTool(statusWith({}), {
    requestRepair: async (input) => {
      const forwarded = input as Record<string, unknown>
      calls.push(forwarded)
      return {
        request: {
          id: 'rr-forwarded',
          workspace: forwarded.workspace,
          feature: forwarded.feature,
          task: forwarded.task,
          kind: forwarded.kind,
          risk: forwarded.risk,
          status: 'open',
          phenomenon: forwarded.phenomenon,
          evidence: forwarded.evidence ?? '',
          suggestion: forwarded.suggestion ?? '',
          createdAt: '2026-12-21T11:00:00.000Z',
          requestedBy: 'portfolio-controller',
          payload: { human: forwarded.human },
        },
        created: true,
        approvalRequired: forwarded.risk === 'major',
        message: 'Recorded.',
      }
    },
  })
  const options = [
    { id: 'widen', label: '扩大授权范围', role: 'act', consequence: '允许这次修复改到原边界之外的代码。' },
    { id: 'keep', label: '保持原边界', role: 'decline' },
    { id: 'hold', label: '先放着', role: 'hold', consequence: '这次修复暂不继续。' },
  ]
  const base = {
    action: 'requestRepair',
    workspace: '/workspace',
    feature: 'demo',
    task: 'demo/06',
    kind: 'authorization',
    risk: 'major',
    phenomenon: 'The requested change moves an authorization boundary.',
    humanTitle: '是否允许这次修复改到授权边界之外的代码',
    humanDecide: '是否允许这次修复改到授权边界之外的代码。',
    humanWhyNow: '不扩大范围，这次修复重跑仍会被拒绝。',
    humanRecommendation: '先扩大这一处范围，再由领域主责收尾。',
    humanHowToReply: '回复 1 同意扩大 / 2 保持现状 / 3 先挂起。',
  }
  const structured = await definition.execute({
    ...base,
    options,
    recommendedOptionId: 'widen',
  }, exec) as { request: { id: string } ; created: boolean }
  assert.equal(structured.request.id, 'rr-forwarded')
  assert.equal(structured.created, true)
  assert.deepEqual((calls[0]!.human as { options?: unknown }).options, options,
    'the structured options are forwarded to the repair request writer unchanged')
  assert.equal((calls[0]!.human as { recommendedOptionId?: unknown }).recommendedOptionId, 'widen')
  assert.equal((calls[0]!.human as { title?: unknown }).title, base.humanTitle)
  assert.equal(calls[0]!.risk, 'major')

  // A legacy call passes exactly the old four-line block: no options key is
  // added by the tool, so the stored record and its version stay as before.
  await definition.execute({ ...base, task: 'demo/07' }, exec)
  const legacyHuman = calls[1]!.human as Record<string, unknown>
  assert.equal(Object.hasOwn(legacyHuman, 'options'), false)
  assert.equal(Object.hasOwn(legacyHuman, 'recommendedOptionId'), false)
  assert.deepEqual(Object.keys(legacyHuman).sort(), [
    'decide', 'howToReply', 'recommendation', 'title', 'whyNow',
  ])
  assert.equal(legacyHuman.version, undefined, 'the tool never supplies the stored version')

  // Passing options without the written lines still forwards a human block, so
  // the writer refuses the missing title readably instead of dropping options.
  await definition.execute({
    action: 'requestRepair',
    workspace: '/workspace',
    feature: 'demo',
    task: 'demo/08',
    kind: 'authorization',
    risk: 'major',
    phenomenon: 'Observed.',
    options,
    recommendedOptionId: 'widen',
  }, exec)
  const optionsOnly = calls[2]!.human as Record<string, unknown>
  assert.deepEqual(optionsOnly.options, options)
  assert.equal(optionsOnly.title, undefined)
  assert.equal(optionsOnly.recommendedOptionId, 'widen')
})
