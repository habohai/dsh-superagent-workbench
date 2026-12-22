import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readFeatureDependencyState, readFeatureSchedulability } from '../src/feature-schedulability-read.js'
import { createTranslator, en, zh } from '../src/client/messages.js'
import {
  renderExperienceSummary,
  summarizeExperience,
} from '../src/experience-injection.js'
import type { ExperienceRecord } from '../src/experience-injection.js'
import {
  FEATURE_SCHEDULABILITY_COPY,
  FEATURE_SCHEDULABILITY_COPY_EN,
  FEATURE_SCHEDULABILITY_COPY_ZH,
  FEATURE_SCHEDULABILITY_NEXT_STEPS,
  FEATURE_SCHEDULABILITY_REASONS,
  FeatureDependencyError,
  assertFeatureDependencies,
  buildFeatureDependencyGraph,
  classifyFeatureSchedulability,
  featureDependencyGraph,
  featureDependencyProviderSatisfied,
  featureDependencyStatus,
  formatDependencyCyclePath,
  parseFeatureDependsOn,
  renderSchedulabilityLine,
  schedulabilityTranslator,
} from '../src/feature-schedulability.js'
import type {
  FeatureDependencyGraph,
  TicketDependencyGraph,
  FeatureDependencyStatus,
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

function dependencyGraph(specs: Array<[string, string]>): FeatureDependencyGraph {
  return buildFeatureDependencyGraph(specs.map(([feature, spec]) => ({ feature, spec })))
}

function waitingDependency(): FeatureDependencyStatus {
  return {
    state: 'waiting',
    providers: [{ feature: 'alpha', done: 6, total: 9 }],
    waitingOn: { kind: 'feature', ref: 'alpha' },
  }
}

test('Depends on parses bare same-Workspace names and rejects qualified values', () => {
  const parsed = parseFeatureDependsOn([
    '# demo spec',
    '',
    '**Depends on:** alpha, beta, alpha',
    '**Depends on:** gamma；无',
  ].join('\n'))
  assert.deepEqual(parsed.dependsOn, ['alpha', 'beta', 'gamma'], 'deduped, both commas, None ignored')
  assert.deepEqual(parsed.problems, [])

  const none = parseFeatureDependsOn('# demo\n\n**Depends on:** None\n')
  assert.deepEqual(none, { dependsOn: [], problems: [] })

  const cross = parseFeatureDependsOn('**Depends on:** other-workspace/alpha, ../beta, ws:gamma\n')
  assert.deepEqual(cross.dependsOn, [])
  assert.equal(cross.problems.length, 3)
  for (const problem of cross.problems) {
    assert.equal(problem.kind, 'dependency-cross-workspace')
    assert.match(problem.message, /cross-Workspace|not a feature name/u)
  }
})

test('building the feature graph reports the full cycle path for every member', () => {
  const graph = dependencyGraph([
    ['bugs', '# bugs\n**Depends on:** ui-gaps\n'],
    ['ui-gaps', '# ui-gaps\n**Depends on:** bugs\n'],
    ['tech-debt', '# tech-debt\n'],
  ])
  assert.deepEqual(graph.features, ['bugs', 'tech-debt', 'ui-gaps'])
  const cycles = graph.diagnostics.filter(diagnostic => diagnostic.kind === 'dependency-cycle')
  assert.deepEqual(cycles.map(diagnostic => diagnostic.feature).sort(), ['bugs', 'ui-gaps'])
  for (const diagnostic of cycles) {
    assert.deepEqual(diagnostic.path, ['bugs', 'ui-gaps', 'bugs'])
    assert.match(diagnostic.message, /bugs -> ui-gaps -> bugs/u)
  }
  assert.deepEqual(graph.order, ['tech-debt', 'bugs', 'ui-gaps'], 'providers first; cycle members appended')
})

test('building the feature graph reports an unresolved same-Workspace reference', () => {
  const graph = dependencyGraph([
    ['demo', '# demo\n**Depends on:** missing-one, alpha\n'],
    ['alpha', '# alpha\n'],
  ])
  const unresolved = graph.diagnostics.filter(diagnostic => diagnostic.kind === 'dependency-unresolved')
  assert.equal(unresolved.length, 1)
  assert.equal(unresolved[0]?.feature, 'demo')
  assert.equal(unresolved[0]?.ref, 'missing-one')
  const status = featureDependencyStatus({ feature: 'demo', graph })
  assert.equal(status?.state, 'unresolved')
  assert.equal(status?.ref, 'missing-one')
})

test('a cross-Workspace Depends on is a construction-time error and is never silently dropped', () => {
  const specs = [
    { feature: 'demo', spec: '# demo\n**Depends on:** other-workspace/alpha\n' },
    { feature: 'alpha', spec: '# alpha\n' },
  ]
  assert.throws(
    () => assertFeatureDependencies(specs),
    (error: unknown) => {
      assert.ok(error instanceof FeatureDependencyError)
      assert.equal(error.code, 'dependency-cross-workspace')
      assert.deepEqual(error.details, { feature: 'demo', ref: 'other-workspace/alpha' })
      return true
    },
  )
  // The runtime graph still names the reason, so the scheduler reports it
  // instead of treating the feature as dependency-free.
  const status = featureDependencyStatus({ feature: 'demo', graph: dependencyGraph([
    ['demo', specs[0]!.spec],
    ['alpha', specs[1]!.spec],
  ]) })
  assert.equal(status?.state, 'cross-workspace')
  assert.equal(status?.ref, 'other-workspace/alpha')
})

test('an unfinished provider makes the dependent unschedulable with its progress', () => {
  const dependency = waitingDependency()
  const verdict = classify({ needsRun: true, dependency })
  assert.equal(verdict.schedulable, false)
  assert.equal(verdict.reason, 'dependency-waiting')
  assert.equal(verdict.nextStep, 'wait')
  assert.deepEqual(verdict.dependency?.waitingOn, { kind: 'feature', ref: 'alpha' })
  const en = renderSchedulabilityLine(verdict, 'en')
  assert.match(en, /alpha: 6\/9 tickets done, overall review not passed/u)
  const zh = renderSchedulabilityLine(verdict, 'zh')
  assert.match(zh, /alpha：6\/9 票 done/u)
  assert.match(zh, /整体评审未 pass/u)
})

test('a ready ticket does not make a waiting dependent schedulable', () => {
  const verdict = classify({ needsRun: true, dependency: waitingDependency() })
  assert.equal(verdict.reason, 'dependency-waiting')
  assert.notEqual(verdict.reason, 'runnable')
})

test('all tickets done plus a pass review satisfies the dependency and makes it schedulable', () => {
  const provider = { feature: 'alpha', done: 9, total: 9, reviewed: true }
  assert.equal(featureDependencyProviderSatisfied(provider), true)
  const dependency = featureDependencyStatus({
    feature: 'demo',
    graph: dependencyGraph([['demo', '**Depends on:** alpha\n'], ['alpha', '']]),
    providers: [provider],
  })
  assert.equal(dependency?.state, 'satisfied')
  const verdict = classify({ needsRun: true, dependency })
  assert.equal(verdict.schedulable, true)
  assert.equal(verdict.reason, 'runnable')
  const line = renderSchedulabilityLine(verdict, 'en')
  assert.match(line, /Dependencies satisfied: alpha: 9\/9 tickets done, overall review passed/u)
  assert.doesNotMatch(line, /overall review not passed/u)
})

test('all tickets done without a current pass review or archive does not satisfy the dependency', () => {
  const provider = { feature: 'alpha', done: 3, total: 3 }
  assert.equal(featureDependencyProviderSatisfied(provider), false)
  const dependency = featureDependencyStatus({
    feature: 'demo',
    graph: dependencyGraph([['demo', '**Depends on:** alpha\n'], ['alpha', '']]),
    providers: [provider],
  })
  assert.equal(dependency?.state, 'waiting')
  const verdict = classify({ needsRun: true, dependency })
  assert.equal(verdict.schedulable, false)
  assert.equal(verdict.reason, 'dependency-waiting')
  const line = renderSchedulabilityLine(verdict, 'en')
  assert.match(line, /alpha: 3\/3 tickets done, overall review not passed/u)
})

test('an archived provider satisfies the dependency and the line says it is archived', () => {
  const dependency = featureDependencyStatus({
    feature: 'demo',
    graph: dependencyGraph([['demo', '**Depends on:** alpha\n'], ['alpha', '']]),
    providers: [{ feature: 'alpha', archived: true, done: 9, total: 9 }],
  })
  assert.equal(dependency?.state, 'satisfied')
  const verdict = classify({ needsRun: true, dependency })
  assert.equal(verdict.schedulable, true)
  assert.match(renderSchedulabilityLine(verdict, 'en'), /alpha: archived/u)
  assert.match(renderSchedulabilityLine(verdict, 'zh'), /alpha：已归档/u)
})

test('the one-way lock keeps a satisfied dependency satisfied when the provider adds a ticket', () => {
  // The provider finished 01 and its pass review covers exactly that ticket.
  const before = featureDependencyStatus({
    feature: 'demo',
    graph: dependencyGraph([['demo', '**Depends on:** alpha\n'], ['alpha', '']]),
    providers: [{ feature: 'alpha', done: 1, total: 1, reviewed: true }],
  })
  assert.equal(before?.state, 'satisfied')
  // A later ticket makes the provider unfinished again, but the durable pass
  // review of the already-done ticket still satisfies the dependency.
  const after = featureDependencyStatus({
    feature: 'demo',
    graph: dependencyGraph([['demo', '**Depends on:** alpha\n'], ['alpha', '']]),
    providers: [{ feature: 'alpha', done: 1, total: 2, reviewed: true }],
  })
  assert.equal(after?.state, 'satisfied')
  assert.equal(classify({ needsRun: true, dependency: after }).reason, 'runnable')
})

test('an already running dependent is not pulled back by a newly unmet dependency', () => {
  const dependency = waitingDependency()
  assert.equal(classify({ needsRun: true, runActive: true, dependency }).reason, 'runnable')
  assert.equal(classify({ needsRun: false, runActive: true, dependency }).reason, 'run-active')
})

test('a feature-level cycle reports the full path and is unschedulable', () => {
  const graph = dependencyGraph([
    ['a', '**Depends on:** b\n'],
    ['b', '**Depends on:** a\n'],
  ])
  const dependency = featureDependencyStatus({ feature: 'a', graph })
  assert.equal(dependency?.state, 'cycle')
  assert.deepEqual(dependency?.path, ['a', 'b', 'a'])
  const verdict = classify({ needsRun: true, dependency })
  assert.equal(verdict.schedulable, false)
  assert.equal(verdict.reason, 'dependency-cycle')
  assert.equal(verdict.nextStep, 'fix-dependencies')
  assert.match(renderSchedulabilityLine(verdict, 'en'), /a -> b -> a/u)
  assert.match(renderSchedulabilityLine(verdict, 'zh'), /a -> b -> a/u)
})

test('a cross-Workspace and an unresolved declaration are distinct unschedulable reasons', () => {
  const cross = classify({
    needsRun: true,
    dependency: { state: 'cross-workspace', ref: 'other/alpha' },
  })
  assert.equal(cross.reason, 'dependency-cross-workspace')
  assert.match(renderSchedulabilityLine(cross, 'en'), /other\/alpha/u)
  const missing = classify({
    needsRun: true,
    dependency: { state: 'unresolved', ref: 'missing-one' },
  })
  assert.equal(missing.reason, 'dependency-unresolved')
  assert.match(renderSchedulabilityLine(missing, 'en'), /missing-one/u)
})

test('a dependency-free feature keeps exactly its previous verdict', () => {
  const plain = classify({ needsRun: true })
  assert.equal(plain.dependency, undefined)
  assert.equal(renderSchedulabilityLine(plain, 'en'), (() => {
    const t = schedulabilityTranslator('en')
    return t('schedulability.line', {
      feature: 'demo',
      verdict: t('schedulability.schedulable'),
      reason: t('schedulability.reason.runnable'),
      nextStep: t('schedulability.next.none'),
    })
  })())
})

async function workspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'feature-dependency-'))
}

async function featureSpec(
  root: string,
  feature: string,
  lines: { dependsOn?: string; tickets?: Array<{ number: string; execution?: string }> } = {},
): Promise<void> {
  const directory = join(root, '.scratch', feature)
  await mkdir(join(directory, 'issues'), { recursive: true })
  await writeFile(join(directory, 'spec.md'), [
    `# ${feature} spec`,
    '',
    ...(lines.dependsOn === undefined ? [] : [`**Depends on:** ${lines.dependsOn}`]),
    '',
  ].join('\n'), 'utf8')
  for (const ticket of lines.tickets ?? []) {
    await writeFile(join(directory, 'issues', `${ticket.number}-task.md`), [
      `# ${ticket.number}: task`,
      '',
      '**What to build:** something',
      '',
      `**Execution:** ${ticket.execution ?? 'pending'}`,
      '',
    ].join('\n'), 'utf8')
  }
}

test('the dependency reader reports an unfinished provider with its ticket progress', async () => {
  const root = await workspace()
  await featureSpec(root, 'demo', { dependsOn: 'alpha' })
  await featureSpec(root, 'alpha', {
    tickets: [
      { number: '01', execution: 'done' },
      { number: '02', execution: 'pending' },
    ],
  })
  const status = await readFeatureDependencyState({
    workspace: root,
    feature: 'demo',
    readReview: async () => undefined,
  })
  assert.equal(status?.state, 'waiting')
  assert.deepEqual(status?.waitingOn, { kind: 'feature', ref: 'alpha' })
  assert.deepEqual(status?.providers, [{ feature: 'alpha', done: 1, total: 2 }])
})

test('the dependency reader accepts a done provider only with a covering pass review', async () => {
  const root = await workspace()
  await featureSpec(root, 'demo', { dependsOn: 'alpha' })
  await featureSpec(root, 'alpha', { tickets: [{ number: '01', execution: 'done' }] })

  const noReview = await readFeatureDependencyState({
    workspace: root,
    feature: 'demo',
    readReview: async () => undefined,
  })
  assert.equal(noReview?.state, 'waiting')

  const findings = await readFeatureDependencyState({
    workspace: root,
    feature: 'demo',
    readReview: async () => ({ verdict: 'findings', reviewedTaskIds: ['alpha/01'] }),
  })
  assert.equal(findings?.state, 'waiting')

  const pass = await readFeatureDependencyState({
    workspace: root,
    feature: 'demo',
    readReview: async () => ({ verdict: 'pass', reviewedTaskIds: ['alpha/01'] }),
  })
  assert.equal(pass?.state, 'satisfied')
  assert.deepEqual(pass?.providers, [{ feature: 'alpha', done: 1, total: 1, reviewed: true }])
})

test('the dependency reader treats an archived provider as satisfied', async () => {
  const root = await workspace()
  await featureSpec(root, 'demo', { dependsOn: 'alpha' })
  await featureSpec(root, 'alpha', { tickets: [{ number: '01', execution: 'pending' }] })
  await writeFile(join(root, '.scratch', 'alpha', '.archive.json'), '{"version":1}\n', 'utf8')
  const status = await readFeatureDependencyState({
    workspace: root,
    feature: 'demo',
    readReview: async () => undefined,
  })
  assert.equal(status?.state, 'satisfied')
  assert.deepEqual(status?.providers, [{ feature: 'alpha', archived: true, done: 0, total: 1 }])
})

test('readFeatureSchedulability carries dependency-waiting and refuses the dependent', async () => {
  const root = await workspace()
  await featureSpec(root, 'demo', { dependsOn: 'alpha', tickets: [{ number: '01' }] })
  await featureSpec(root, 'alpha', { tickets: [{ number: '01', execution: 'pending' }] })
  const verdict = await readFeatureSchedulability({
    workspace: root,
    feature: 'demo',
    needsRun: true,
    dependencyReaders: {
      readReview: async () => undefined,
    },
  })
  assert.equal(verdict.schedulable, false)
  assert.equal(verdict.reason, 'dependency-waiting')
  assert.match(renderSchedulabilityLine(verdict, 'en'), /alpha: 0\/1 tickets done/u)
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


test('injection B\'s run/blocked summary flows through the existing schedulability copy in both languages', () => {
  const records: ExperienceRecord[] = [
    {
      id: 'one',
      task: 'demo/01',
      phenomenon: 'A concurrent head move caused a merge conflict.',
      conclusion: 'Fixed by re-running after the head moved.',
      cause: 'race',
      files: ['src/race.ts'],
      convertedTo: '验证期 HEAD 移动',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'two',
      task: 'demo/02',
      phenomenon: 'A concurrent head move caused a merge conflict.',
      conclusion: 'Fixed by re-running after the head moved.',
      cause: 'race',
      files: ['src/race.ts'],
      createdAt: '2026-01-02T00:00:00.000Z',
    },
    {
      id: 'three',
      task: 'demo/03',
      phenomenon: 'A code bug in the same files.',
      conclusion: 'Fixed the code bug.',
      cause: 'code',
      files: ['src/race.ts'],
      createdAt: '2026-01-03T00:00:00.000Z',
    },
  ]
  const zhSummary = renderExperienceSummary(
    summarizeExperience(records, { cause: 'race', files: ['src/race.ts'] }),
    'zh',
  )
  const enSummary = renderExperienceSummary(
    summarizeExperience(records, { cause: 'race', files: ['src/race.ts'] }),
    'en',
  )
  const zhVerdict = classify({
    ticketCount: 1,
    tickets: [{ id: 'demo/01', defects: ['ineligible'], detail: `execution is blocked; ${zhSummary}` }],
  })
  const enVerdict = classify({
    ticketCount: 1,
    tickets: [{ id: 'demo/01', defects: ['ineligible'], detail: `execution is blocked; ${enSummary}` }],
  })
  const zhLine = renderSchedulabilityLine(zhVerdict, 'zh')
  const enLine = renderSchedulabilityLine(enVerdict, 'en')
  assert.match(zhLine, /同类历史 3 次，其中 2 次是竞态（已由「验证期 HEAD 移动」修复）/u)
  assert.match(enLine, /Same-class history 3 times, 2 of them race \(fixed by "验证期 HEAD 移动"\)/u)
  assert.match(zhLine, /票的问题/u, 'the existing ticket-problems copy wraps the summary')
  assert.match(enLine, /Ticket problems/u)
})
