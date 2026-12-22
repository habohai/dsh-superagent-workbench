import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTranslator, en, zh } from '../src/client/messages.js'
import {
  FEATURE_SCHEDULABILITY_COPY,
  FEATURE_SCHEDULABILITY_COPY_EN,
  FEATURE_SCHEDULABILITY_COPY_ZH,
  FEATURE_SCHEDULABILITY_NEXT_STEPS,
  FEATURE_SCHEDULABILITY_REASONS,
  classifyFeatureSchedulability,
  featureDependencyGraph,
  formatDependencyCyclePath,
  renderSchedulabilityLine,
  schedulabilityTranslator,
} from '../src/feature-schedulability.js'
import type {
  FeatureSchedulability,
  FeatureSchedulabilityInput,
} from '../src/feature-schedulability.js'

function classify(overrides: Partial<FeatureSchedulabilityInput> = {}): FeatureSchedulability {
  return classifyFeatureSchedulability({
    feature: 'demo',
    hasSpec: true,
    needsRun: false,
    ticketCount: 1,
    tickets: [{ id: 'demo/01' }],
    ...overrides,
  })
}

test('a feature with a spec and a run entry is schedulable', () => {
  const verdict = classify({ needsRun: true })
  assert.equal(verdict.schedulable, true)
  assert.equal(verdict.reason, 'runnable')
  assert.equal(verdict.nextStep, 'none')
  assert.equal(verdict.problems, undefined)
})

test('a missing spec is its own reason with the /workspace-to-spec next step', () => {
  const verdict = classify({ hasSpec: false, needsRun: false, ticketCount: 4 })
  assert.equal(verdict.schedulable, false)
  assert.equal(verdict.reason, 'spec-missing')
  assert.equal(verdict.nextStep, 'write-spec')
  assert.match(renderSchedulabilityLine(verdict, 'en'), /\/workspace-to-spec/u)
  assert.match(renderSchedulabilityLine(verdict, 'zh'), /workspace-to-spec/u)
})

test('no tickets is a different reason from non-compliant tickets and from no ready ticket', () => {
  const noTickets = classify({ ticketCount: 0, tickets: [] })
  assert.equal(noTickets.reason, 'no-tickets')
  assert.equal(noTickets.nextStep, 'write-tickets')

  const nonCompliant = classify({
    tickets: [
      { id: 'demo/01', defects: ['missing-docs-domain'] },
      { id: 'demo/02', defects: ['invalid-execution'] },
    ],
  })
  assert.equal(nonCompliant.reason, 'tickets-non-compliant')
  assert.equal(nonCompliant.nextStep, 'fix-tickets')
  assert.deepEqual(nonCompliant.problems, [
    { ticket: 'demo/01', code: 'missing-docs-domain' },
    { ticket: 'demo/02', code: 'invalid-execution' },
  ])

  const noReady = classify({ tickets: [{ id: 'demo/01' }] })
  assert.equal(noReady.reason, 'no-ready-ticket')
  assert.equal(noReady.nextStep, 'advance-tickets')
  assert.equal(noReady.problems, undefined)

  const reasons = new Set([noTickets.reason, nonCompliant.reason, noReady.reason])
  assert.equal(reasons.size, 3, 'the three causes never collapse into one reason')
})

test('the verdict order is fixed: archived, spec, runnable, run-active, tickets', () => {
  assert.equal(classify({ archived: true, hasSpec: false }).reason, 'archived')
  assert.equal(classify({ hasSpec: false, needsRun: true }).reason, 'spec-missing')
  assert.equal(classify({ needsRun: true, runActive: true, ticketCount: 0 }).reason, 'runnable')
  assert.equal(classify({ runActive: true, ticketCount: 0 }).reason, 'run-active')
  assert.equal(classify({ ticketCount: 0 }).reason, 'no-tickets')
})

test('a non-compliant verdict names the offending ticket fields in both languages', () => {
  const verdict = classify({ tickets: [{ id: 'demo/01', defects: ['missing-docs-domain'] }] })
  assert.match(renderSchedulabilityLine(verdict, 'en'), /Docs domain/u)
  assert.match(renderSchedulabilityLine(verdict, 'en'), /demo\/01/u)
  assert.match(renderSchedulabilityLine(verdict, 'zh'), /Docs domain/u)
  assert.match(renderSchedulabilityLine(verdict, 'zh'), /不合规/u)
})

test('every reason and next step has non-empty zh and en copy', () => {
  for (const reason of FEATURE_SCHEDULABILITY_REASONS) {
    const key = `schedulability.reason.${reason}`
    assert.ok(FEATURE_SCHEDULABILITY_COPY_EN[key as keyof typeof FEATURE_SCHEDULABILITY_COPY_EN])
    assert.ok(FEATURE_SCHEDULABILITY_COPY_ZH[key as keyof typeof FEATURE_SCHEDULABILITY_COPY_ZH])
    assert.notEqual(
      FEATURE_SCHEDULABILITY_COPY_EN[key as keyof typeof FEATURE_SCHEDULABILITY_COPY_EN],
      FEATURE_SCHEDULABILITY_COPY_ZH[key as keyof typeof FEATURE_SCHEDULABILITY_COPY_ZH],
      `${key} is translated, not copied`,
    )
  }
  for (const nextStep of FEATURE_SCHEDULABILITY_NEXT_STEPS) {
    const key = `schedulability.next.${nextStep}`
    assert.ok(FEATURE_SCHEDULABILITY_COPY_EN[key as keyof typeof FEATURE_SCHEDULABILITY_COPY_EN])
    assert.ok(FEATURE_SCHEDULABILITY_COPY_ZH[key as keyof typeof FEATURE_SCHEDULABILITY_COPY_ZH])
  }
})

test('the panel dictionary carries the exact shared copy', () => {
  for (const key of Object.keys(FEATURE_SCHEDULABILITY_COPY_EN) as Array<keyof typeof FEATURE_SCHEDULABILITY_COPY_EN>) {
    assert.equal(en[key], FEATURE_SCHEDULABILITY_COPY_EN[key], `en ${key}`)
    assert.equal(zh[key], FEATURE_SCHEDULABILITY_COPY_ZH[key], `zh ${key}`)
  }
})

test('the controller line and the panel line for one verdict are the same string', () => {
  const verdicts: FeatureSchedulability[] = [
    classify({ hasSpec: false, ticketCount: 4 }),
    classify({ ticketCount: 0, tickets: [] }),
    classify({ tickets: [{ id: 'demo/01', defects: ['missing-docs-domain'] }] }),
    classify({ tickets: [{ id: 'demo/01' }] }),
    classify({ needsRun: true }),
  ]
  for (const verdict of verdicts) {
    for (const language of ['en', 'zh'] as const) {
      const dictionary = language === 'en' ? en : zh
      const t = createTranslator(dictionary)
      // The panel composes the same sentence from its dictionary.
      const panel = t('schedulability.line', {
        feature: verdict.feature,
        verdict: t(verdict.schedulable ? 'schedulability.schedulable' : 'schedulability.notSchedulable'),
        reason: t(`schedulability.reason.${verdict.reason}`),
        nextStep: t(`schedulability.next.${verdict.nextStep}`),
      })
      const host = renderSchedulabilityLine(verdict, language)
      assert.ok(host.startsWith(panel), `the Host line starts with the panel sentence (${language})`)
      if (verdict.problems === undefined) assert.equal(host, panel)
    }
  }
})

test('the shared copy renders the workspace-level missing-spec guidance', () => {
  const t = schedulabilityTranslator('en')
  assert.match(t('schedulability.workspace.empty'), /spec/u)
  assert.match(t('schedulability.workspace.empty'), /\/workspace-to-spec/u)
  assert.match(t('schedulability.workspace.empty'), /not the tickets/u)
  const zhCopy = schedulabilityTranslator('zh')
  assert.match(zhCopy('schedulability.workspace.empty'), /spec/u)
  assert.match(zhCopy('schedulability.workspace.empty'), /不是票/u)
})

test('the shared copy is complete in both languages', () => {
  assert.deepEqual(
    Object.keys(FEATURE_SCHEDULABILITY_COPY_EN).sort(),
    Object.keys(FEATURE_SCHEDULABILITY_COPY_ZH).sort(),
  )
  assert.deepEqual(FEATURE_SCHEDULABILITY_COPY.en, FEATURE_SCHEDULABILITY_COPY_EN)
  assert.deepEqual(FEATURE_SCHEDULABILITY_COPY.zh, FEATURE_SCHEDULABILITY_COPY_ZH)
})

test('a three-ticket cycle is a dependency-cycle with the full path and refuses the run', () => {
  // 01 is blocked by 02, 02 by 03 and 03 by 01: the closed path is 01 → 02 → 03 → 01.
  const tickets = [
    { id: 'demo/01', blockedBy: ['demo/02'] },
    { id: 'demo/02', blockedBy: ['demo/03'] },
    { id: 'demo/03', blockedBy: ['demo/01'] },
  ]
  const verdict = classify({ tickets, needsRun: true })
  assert.equal(verdict.schedulable, false, 'a cycle refuses the run even when another trigger is present')
  assert.equal(verdict.reason, 'dependency-cycle')
  assert.equal(verdict.nextStep, 'fix-dependencies')
  assert.deepEqual(verdict.problems?.map(problem => problem.code), ['dependency-cycle'])
  assert.equal(verdict.problems?.[0]?.detail, '01 → 02 → 03 → 01')
  for (const language of ['en', 'zh'] as const) {
    const line = renderSchedulabilityLine(verdict, language)
    assert.match(line, /01 → 02 → 03 → 01/u, `the ${language} line carries the whole path`)
  }
  assert.deepEqual(featureDependencyGraph(tickets).cycles, [['demo/01', 'demo/02', 'demo/03', 'demo/01']])
})

test('a self-reference is a dependency-cycle', () => {
  const verdict = classify({ tickets: [{ id: 'demo/01', blockedBy: ['demo/01'] }] })
  assert.equal(verdict.reason, 'dependency-cycle')
  assert.equal(verdict.problems?.[0]?.detail, '01 → 01')
  assert.match(renderSchedulabilityLine(verdict, 'en'), /01 → 01/u)
})

test('a dangling or ambiguous reference is dependency-unresolved and keeps the raw blocker readable', () => {
  const verdict = classify({
    tickets: [{
      id: 'demo/02',
      unresolvedBlockers: [{
        raw: '99',
        reason: 'ticket 99 was not found in feature demo and no unique title matches',
      }],
    }],
  })
  assert.equal(verdict.schedulable, false)
  assert.equal(verdict.reason, 'dependency-unresolved')
  assert.equal(verdict.nextStep, 'fix-dependencies')
  assert.deepEqual(verdict.problems, [{
    ticket: 'demo/02',
    code: 'dependency-unresolved',
    detail: 'unresolved blocker "99": ticket 99 was not found in feature demo and no unique title matches',
  }])
  assert.match(renderSchedulabilityLine(verdict, 'en'), /unresolved blocker "99"/u)
})

test('a cycle is checked before runnable so a broken graph always refuses the run', () => {
  const cyclic = classify({
    needsRun: true,
    runActive: true,
    tickets: [
      { id: 'demo/01', ready: true, blockedBy: ['demo/02'] },
      { id: 'demo/02', blockedBy: ['demo/01'] },
    ],
  })
  assert.equal(cyclic.reason, 'dependency-cycle')
})

test('an all-done declared cycle is a stale notice, never a deadlock', () => {
  const cyclic = classify({
    tickets: [
      { id: 'demo/01', done: true, blockedBy: ['demo/02'] },
      { id: 'demo/02', done: true, blockedBy: ['demo/01'] },
    ],
  })
  assert.notEqual(cyclic.reason, 'dependency-cycle')
  assert.equal(cyclic.problems?.[0]?.code, 'stale-dependency-cycle')
  assert.equal(cyclic.problems?.[0]?.detail, '01 → 02 → 01')
  assert.match(renderSchedulabilityLine(cyclic, 'en'), /stale dependency cycle/u)
  assert.match(renderSchedulabilityLine(cyclic, 'zh'), /陈旧的循环声明/u)

  // A stale declaration never stands in the way of a ticket that can start.
  const runnable = classify({
    needsRun: true,
    tickets: [
      { id: 'demo/01', done: true, blockedBy: ['demo/02'] },
      { id: 'demo/02', done: true, blockedBy: ['demo/01'] },
      { id: 'demo/03', ready: true },
    ],
  })
  assert.equal(runnable.schedulable, true)
  assert.equal(runnable.reason, 'runnable')
  assert.deepEqual(runnable.problems?.map(problem => problem.code), ['stale-dependency-cycle'])
})

test('a done ticket is pruned from the graph and its dependents become ready', () => {
  // The declared cycle was 01 → 03 → 02 → 01. Once 01 is done its edge is
  // gone and the edge into it is satisfied, so no live cycle remains.
  const tasks = [
    { id: 'demo/01', done: true, blockedBy: ['demo/03'] },
    { id: 'demo/02', ready: true, blockedBy: ['demo/01'] },
    { id: 'demo/03', blockedBy: ['demo/02'] },
  ]
  const graph = featureDependencyGraph(tasks)
  assert.deepEqual(graph.cycles, [], 'the done ticket no longer participates in cycle detection')
  // The same declarations are kept only as a stale notice, never as a refusal.
  assert.deepEqual(graph.staleCycles, [['demo/01', 'demo/03', 'demo/02', 'demo/01']])
  const verdict = classify({ tickets: tasks, needsRun: true })
  assert.equal(verdict.schedulable, true)
  assert.equal(verdict.reason, 'runnable')
  assert.deepEqual(verdict.problems?.map(problem => problem.code), ['stale-dependency-cycle'])
  assert.equal(formatDependencyCyclePath(['demo/02', 'demo/02']), '02 → 02')
})

test('the graph has no cache: breaking the cycle changes the very next verdict', () => {
  const cyclic = [
    { id: 'demo/01', blockedBy: ['demo/02'] },
    { id: 'demo/02', blockedBy: ['demo/01'] },
  ]
  assert.equal(classify({ tickets: cyclic }).reason, 'dependency-cycle')
  const broken = [
    { id: 'demo/01', blockedBy: ['demo/02'] },
    { id: 'demo/02' },
  ]
  const recovered = classify({ tickets: broken, needsRun: true })
  assert.equal(recovered.reason, 'runnable')
  assert.equal(recovered.schedulable, true)
  assert.equal(recovered.problems, undefined)
})

test('a normal acyclic feature keeps its old verdict', () => {
  const verdict = classify({
    needsRun: true,
    tickets: [
      { id: 'demo/01', done: true },
      { id: 'demo/02', ready: true, blockedBy: ['demo/01'] },
      { id: 'demo/03', blockedBy: ['demo/02'] },
    ],
  })
  assert.equal(verdict.reason, 'runnable')
  assert.equal(verdict.schedulable, true)
  assert.equal(verdict.problems, undefined)
})
