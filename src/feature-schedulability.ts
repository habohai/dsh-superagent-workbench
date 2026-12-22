/**
 * The one schedulability verdict shared by the panel and the controller.
 *
 * A feature is schedulable only when the existing admission rules are met: it
 * has a `spec.md` and its ticket frontier carries a run entry (a ready pending
 * ticket, a reviewed ticket awaiting integration, or a verification-failed
 * blocked ticket). This module does **not** change those rules; it only names
 * *why* a feature cannot start right now, as one readable reason, so the
 * panel and the Portfolio Controller stop silently skipping it.
 *
 * The reason order is fixed and first hit wins:
 *   archived -> spec-missing -> dependency-cycle -> dependency-unresolved
 *   -> dependency-cross-workspace -> dependency-waiting
 *   -> runnable -> run-active -> no-tickets -> tickets-non-compliant
 *   -> no-ready-ticket
 *
 * `spec-missing`, `no-tickets`, `tickets-non-compliant` and the four dependency
 * reasons are the distinct unschedulable causes someone must act on (the wait
 * itself is self-healing); `no-ready-ticket` and `run-active` say the feature is
 * merely between runs. A feature that is already running is never pulled back
 * by a dependency that became unmet: its run continues, and the dependency
 * verdict only gates the next start.
 *
 * Both dependency graphs are derived, never stored: the ticket graph is rebuilt
 * from the current ticket views on every call and the feature graph from the
 * `Depends on` declarations, so a ticket or spec edit re-sorts the frontier by
 * itself. The ticket graph contains only unfinished tickets, because `done` is
 * terminal and a done ticket's `Blocked by` line no longer gates anything. A
 * declared cycle whose tickets are all `done` is a stale declaration, not a
 * deadlock: it is reported as a notice and never refuses a run.
 *
 * The zh/en copy lives here too, so the Host (controller status, wake and
 * refusal messages) and the Client panel render one set of copy instead of
 * two wordings of the same verdict. This module is free of Node-only imports
 * and DSH runtime packages so the browser bundle can share it.
 */

/** Every schedulability reason, in the fixed decision order. */
export const FEATURE_SCHEDULABILITY_REASONS = [
  'runnable',
  'spec-missing',
  'no-tickets',
  'tickets-non-compliant',
  'no-ready-ticket',
  'run-active',
  'archived',
  'dependency-cycle',
  'dependency-unresolved',
  'dependency-cross-workspace',
  'dependency-waiting',
] as const

/** One readable schedulability reason. */
export type FeatureSchedulabilityReason = (typeof FEATURE_SCHEDULABILITY_REASONS)[number]

/** Every next step the verdict can name. */
export const FEATURE_SCHEDULABILITY_NEXT_STEPS = [
  'none',
  'write-spec',
  'write-tickets',
  'fix-tickets',
  'fix-dependencies',
  'advance-tickets',
  'wait',
  'fix-dependencies',
] as const

/** One actionable next step for an unschedulable feature. */
export type FeatureSchedulabilityNextStep = (typeof FEATURE_SCHEDULABILITY_NEXT_STEPS)[number]

/**
 * One ticket-field defect that keeps a ticket off the ready frontier or blocks
 * the feature's dependency graph.
 *
 * `missing-docs-domain` and `invalid-execution` are the two compliance defects
 * the schedulability check names; `ineligible` covers every other Task-view
 * error (an unresolved `Blocked by`, a Worker mismatch, ...). The three
 * `dependency-*` codes name problems in the derived ticket graph itself rather
 * than in one ticket's fields.
 */
export type FeatureSchedulabilityTicketDefect =
  | 'missing-docs-domain'
  | 'invalid-execution'
  | 'ineligible'
  | 'dependency-cycle'
  | 'dependency-unresolved'
  | 'stale-dependency-cycle'

/** One named ticket problem behind a non-runnable verdict. */
export interface FeatureSchedulabilityTicketProblem {
  /** Task id `<feature>/<number>` (the first ticket of the cycle for a cycle problem). */
  ticket: string
  code: FeatureSchedulabilityTicketDefect
  /** Readable detail: the full cycle path, the raw blocker, or the ticket view reason. */
  detail?: string
}

/** One unresolved or ambiguous `Blocked by` reference, kept readable. */
export interface FeatureSchedulabilityUnresolvedBlocker {
  /** The raw `Blocked by` segment the ticket writer used. */
  raw: string
  /** Why it could not be resolved (missing ticket, ambiguous title, ...). */
  reason: string
}

/**
 * The per-ticket facts the verdict needs.
 *
 * The defects are computed by the caller from the ticket parse (the parser
 * owns field validation); the classifier only decides which reason wins and
 * what the caller should do next. The graph fields are derived by the caller
 * from the same ticket views, so the classifier has no filesystem access.
 */
export interface FeatureSchedulabilityTicket {
  /** Task id `<feature>/<number>`. */
  id: string
  /** Whether the shared readiness frontier lists this ticket as ready. */
  ready?: boolean
  /** Whether the ticket is `done`: terminal, and therefore outside the graph. */
  done?: boolean
  defects?: readonly FeatureSchedulabilityTicketDefect[]
  /** Readable detail for an `ineligible` defect. */
  detail?: string
  /**
   * Declared dependency edges of this ticket: every blocker that resolved to
   * a ticket of the same feature. The classifier prunes `done` sources and
   * targets from the live graph; the declared edges are kept so an all-`done`
   * cycle can still be named as stale.
   */
  blockedBy?: readonly string[]
  /**
   * Unresolved / ambiguous `Blocked by` references of this ticket, exactly as
   * the Task view reports them. Empty for a `done` ticket.
   */
  unresolvedBlockers?: readonly FeatureSchedulabilityUnresolvedBlocker[]
}

/** The derived dependency graph of one feature's tickets. */
export interface TicketDependencyGraph {
  /**
   * Live cycles made only of unfinished tickets, as closed paths
   * (`['demo/03', 'demo/05', 'demo/03']`). These are deadlocks.
   */
  cycles: string[][]
  /**
   * Declared cycles that are not live because at least one member is `done`.
   * They are stale declarations, never a deadlock.
   */
  staleCycles: string[][]
  /** Unresolved / ambiguous references declared on unfinished tickets. */
  unresolved: Array<{ ticket: string; raw: string; reason: string }>
}

/* ------------------------------------------------------------------------- *
 * Same-Workspace feature dependencies (`**Depends on:**` in spec.md)
 * ------------------------------------------------------------------------- */

/** The one spec line that declares same-Workspace feature dependencies. */
export const FEATURE_DEPENDS_ON_FIELD = 'Depends on'

/** Every state of one feature's declared dependencies, first hit wins. */
export const FEATURE_DEPENDENCY_STATES = [
  'satisfied',
  'waiting',
  'cycle',
  'unresolved',
  'cross-workspace',
] as const

/** One state of a feature's declared same-Workspace dependencies. */
export type FeatureDependencyState = (typeof FEATURE_DEPENDENCY_STATES)[number]

/** One spec declaration the constructor refuses outright. */
export interface FeatureDependencySpecProblem {
  kind: 'dependency-cross-workspace'
  /** The value as written after `**Depends on:**`. */
  raw: string
  /** Readable reason naming the rule that rejected it. */
  message: string
}

/** The parsed `**Depends on:**` declarations of one spec. */
export interface FeatureDependencyParse {
  /** Bare feature names of this Workspace, in declaration order, deduplicated. */
  dependsOn: string[]
  /** Qualified / cross-Workspace values the constructor refuses. */
  problems: FeatureDependencySpecProblem[]
}

/** One feature spec as the dependency graph constructor receives it. */
export interface FeatureDependencySpec {
  feature: string
  /** Whole `spec.md` content. */
  spec: string
}

/**
 * One dependency-graph diagnostic for one dependent feature.
 *
 * `dependency-cycle` carries the full path (`bugs -> ui-gaps -> bugs`), so a
 * person reads the whole loop instead of one edge; `dependency-unresolved`
 * names the reference that matches no feature directory; and
 * `dependency-cross-workspace` names the qualified value a spec may not use.
 */
export interface FeatureDependencyDiagnostic {
  kind: 'dependency-cycle' | 'dependency-unresolved' | 'dependency-cross-workspace'
  /** The dependent feature the diagnostic belongs to. */
  feature: string
  /** The reference as written (unresolved / cross-Workspace). */
  ref?: string
  /** The full cycle path for a `dependency-cycle`, first element repeated last. */
  path?: string[]
  /** Readable one-sentence reason. */
  message: string
}

/** The derived same-Workspace feature dependency graph. */
export interface FeatureDependencyGraph {
  /** Every feature known to the graph, sorted. */
  features: string[]
  /** Provider-first topological order; cycle members are appended sorted. */
  order: string[]
  /** Declared same-Workspace providers per feature, in declaration order. */
  dependsOn: Record<string, string[]>
  /** Every cycle / unresolved / cross-Workspace diagnostic the constructor found. */
  diagnostics: FeatureDependencyDiagnostic[]
}

/** The construction-time rejection of an illegal `**Depends on:**` value. */
export class FeatureDependencyError extends Error {
  /**
   * @param code - the stable machine reason.
   * @param message - readable reason naming the feature, the value and the rule.
   * @param details - the dependent feature and the rejected reference.
   */
  constructor(
    readonly code: 'dependency-cross-workspace',
    message: string,
    readonly details: { feature: string; ref: string },
  ) {
    super(message)
    this.name = 'FeatureDependencyError'
  }
}

const DEPENDS_ON_LINE = /^\*\*Depends on:\*\*\s*(.*)$/u

function isNoneDependency(value: string): boolean {
  return /^(?:none|n\/a|无|没有|—|-)$/iu.test(value)
}

/**
 * Whether one `**Depends on:**` value is a bare feature name of this Workspace.
 *
 * Only the directory name is accepted. A path (`../x`, `/abs/x`,
 * `other-workspace/feature`), a Workspace-qualified form (`ws:feature`) and a
 * URL all name something this Workspace cannot see: cross-Workspace
 * dependencies are refused when the graph is constructed, never silently
 * dropped at scheduling time.
 * @param value - one trimmed declaration value.
 * @returns true only for a bare feature directory name.
 */
export function isSameWorkspaceFeatureName(value: string): boolean {
  if (value === '' || value === '.' || value === '..') return false
  if (value.startsWith('.') || value.startsWith('~') || value.startsWith('/')) return false
  if (value.includes('/') || value.includes('\\') || value.includes('\0')) return false
  if (value.includes(':')) return false
  return true
}

/**
 * Parse the `**Depends on:**` line(s) of one `spec.md`.
 *
 * Values are comma separated (both ASCII and full-width commas, plus
 * semicolons). A value that is not a bare feature name is a construction-time
 * problem, not a dependency: the caller either refuses the spec or reports it
 * as `dependency-cross-workspace`. `None` / `无` / `-` declares no dependency.
 * The parser is pure: it reads no file and knows no feature list.
 * @param specContent - whole `spec.md` content.
 * @returns the accepted bare names plus every rejected qualified value.
 */
export function parseFeatureDependsOn(specContent: string): FeatureDependencyParse {
  const dependsOn: string[] = []
  const problems: FeatureDependencySpecProblem[] = []
  const seen = new Set<string>()
  const text = typeof specContent === 'string' ? specContent : ''
  for (const line of text.split(/\r?\n/u)) {
    const match = DEPENDS_ON_LINE.exec(line.trim())
    if (match === null) continue
    for (const segment of (match[1] ?? '').split(/[,，;；]+/u)) {
      const raw = segment.trim().replace(/^[`"']+|[`"']+$/gu, '').trim()
      if (raw === '' || isNoneDependency(raw)) continue
      if (!isSameWorkspaceFeatureName(raw)) {
        problems.push({
          kind: 'dependency-cross-workspace',
          raw,
          message: `**${FEATURE_DEPENDS_ON_FIELD}:** ${JSON.stringify(raw)} is not a feature name of this `
            + 'Workspace: a cross-Workspace or path-qualified dependency is refused when the dependency graph is '
            + 'built. Name a feature directory of the same Workspace instead.',
        })
        continue
      }
      if (seen.has(raw)) continue
      seen.add(raw)
      dependsOn.push(raw)
    }
  }
  return { dependsOn, problems }
}

/**
 * Build the same-Workspace feature dependency graph from every feature spec.
 *
 * Pure: no I/O. One pass over the declared edges yields the unresolved
 * references and every cycle path; a feature that declares nothing is still a
 * graph node (so another feature may legally depend on it). A qualified value
 * becomes a `dependency-cross-workspace` diagnostic here and a
 * {@link FeatureDependencyError} in {@link assertFeatureDependencies}: the
 * runtime must *report* it as unschedulable instead of silently dropping it,
 * while a constructor refuses the spec outright.
 * @param specs - every feature of one Workspace with its whole `spec.md`.
 * @returns the providers-first order, the declared edges and all diagnostics.
 */
export function buildFeatureDependencyGraph(
  specs: readonly FeatureDependencySpec[],
): FeatureDependencyGraph {
  const features = [...new Set(specs.map(spec => spec.feature))].sort((left, right) => left.localeCompare(right))
  const known = new Set(features)
  const dependsOn: Record<string, string[]> = {}
  const diagnostics: FeatureDependencyDiagnostic[] = []
  const parsed = new Map<string, FeatureDependencyParse>()
  for (const spec of specs) {
    if (!parsed.has(spec.feature)) parsed.set(spec.feature, parseFeatureDependsOn(spec.spec))
  }
  for (const feature of features) {
    const declaration = parsed.get(feature) ?? { dependsOn: [], problems: [] }
    dependsOn[feature] = [...declaration.dependsOn]
    for (const problem of declaration.problems) {
      diagnostics.push({ kind: problem.kind, feature, ref: problem.raw, message: problem.message })
    }
    for (const ref of declaration.dependsOn) {
      if (known.has(ref)) continue
      diagnostics.push({
        kind: 'dependency-unresolved',
        feature,
        ref,
        message: `${feature} **${FEATURE_DEPENDS_ON_FIELD}:** ${JSON.stringify(ref)}, which is not a feature of this `
          + 'Workspace (no .scratch/' + ref + '/ directory). Name an existing feature or remove the line.',
      })
    }
  }

  // Cycles over the resolvable edges only: an unresolved reference is already
  // its own diagnostic and must not hide the loop on the rest of the graph.
  const edges = new Map<string, string[]>()
  for (const feature of features) {
    edges.set(feature, (dependsOn[feature] ?? []).filter(ref => known.has(ref)))
  }
  const cycles = findDependencyCycles(features, edges)
  const reported = new Set<string>()
  for (const path of cycles) {
    const involved = path.slice(0, -1)
    const message = `Feature dependency cycle: ${path.join(' -> ')}. `
      + 'A feature may not wait on itself directly or through other features; fix the '
      + `**${FEATURE_DEPENDS_ON_FIELD}:** lines of ${involved.join(', ')}.`
    for (const member of involved) {
      if (reported.has(member)) continue
      reported.add(member)
      diagnostics.push({ kind: 'dependency-cycle', feature: member, path: [...path], message })
    }
  }

  return { features, order: topologicalOrder(features, edges), dependsOn, diagnostics }
}

/**
 * Construction-time validation of every `**Depends on:**` declaration.
 *
 * This is the gate a spec-writing / feature-construction path calls: a value
 * that names another Workspace (or a path) throws instead of becoming a
 * runtime no-op, exactly like a malformed feature directory name. Cycles and
 * unresolved same-Workspace references are returned as diagnostics: they are
 * repair-able declarations that the scheduler reports and refuses to run.
 * @param specs - every feature of one Workspace with its whole `spec.md`.
 * @returns the same graph {@link buildFeatureDependencyGraph} builds.
 * @throws FeatureDependencyError for the first qualified / cross-Workspace value.
 */
export function assertFeatureDependencies(
  specs: readonly FeatureDependencySpec[],
): FeatureDependencyGraph {
  const graph = buildFeatureDependencyGraph(specs)
  for (const diagnostic of graph.diagnostics) {
    if (diagnostic.kind !== 'dependency-cross-workspace') continue
    throw new FeatureDependencyError(
      'dependency-cross-workspace',
      diagnostic.message,
      { feature: diagnostic.feature, ref: diagnostic.ref ?? '' },
    )
  }
  return graph
}

function findDependencyCycles(
  features: readonly string[],
  edges: ReadonlyMap<string, readonly string[]>,
): string[][] {
  const cycles: string[][] = []
  const visiting = new Set<string>()
  const done = new Set<string>()
  const stack: string[] = []
  const visit = (node: string): void => {
    if (done.has(node)) return
    if (visiting.has(node)) {
      const at = stack.indexOf(node)
      if (at !== -1) cycles.push([...stack.slice(at), node])
      return
    }
    visiting.add(node)
    stack.push(node)
    for (const next of edges.get(node) ?? []) visit(next)
    stack.pop()
    visiting.delete(node)
    done.add(node)
  }
  for (const feature of features) visit(feature)
  return cycles
}

function topologicalOrder(
  features: readonly string[],
  edges: ReadonlyMap<string, readonly string[]>,
): string[] {
  const incoming = new Map<string, number>(features.map(feature => [feature, 0]))
  for (const feature of features) {
    for (const next of edges.get(feature) ?? []) {
      incoming.set(next, (incoming.get(next) ?? 0) + 1)
    }
  }
  const ready = features.filter(feature => (incoming.get(feature) ?? 0) === 0).sort((left, right) => left.localeCompare(right))
  const order: string[] = []
  while (ready.length > 0) {
    const feature = ready.shift() as string
    order.push(feature)
    for (const next of edges.get(feature) ?? []) {
      const remaining = (incoming.get(next) ?? 0) - 1
      incoming.set(next, remaining)
      if (remaining === 0) {
        ready.push(next)
        ready.sort((left, right) => left.localeCompare(right))
      }
    }
  }
  // Cycle members never lose their incoming edge; still name every feature so
  // the caller can report against the whole set instead of a truncated graph.
  for (const feature of features) {
    if (!order.includes(feature)) order.push(feature)
  }
  return order
}

/** The ticket facts of one dependency provider the satisfaction rule reads. */
export interface FeatureDependencyProviderFacts {
  /** Provider feature directory name. */
  feature: string
  /** Whether the provider carries the explicit archive marker. */
  archived?: boolean
  /** Finalised tickets of the provider that are `done`. */
  done: number
  /** Finalised tickets of the provider (drafts are outside the current Task set). */
  total: number
  /**
   * Whether a recorded `pass` overall review covers only tickets that are
   * `done` now. A later new ticket is not in that reviewed set, so the pass
   * stays a one-way lock instead of regressing the dependent.
   */
  reviewed?: boolean
  /** Whether the provider's latest run record finished `completed`. */
  finished?: boolean
}

/** One provider of a declared dependency, for the readable progress line. */
export type FeatureDependencyProvider = FeatureDependencyProviderFacts

/** The structured feature-level wait condition of an unmet dependency. */
export interface FeatureDependencyWaitingOn {
  kind: 'feature'
  /** The provider feature this dependent waits for. */
  ref: string
}

/** One feature's derived same-Workspace dependency status. */
export interface FeatureDependencyStatus {
  state: FeatureDependencyState
  /**
   * The providers behind the verdict, in declaration order: every provider for
   * `satisfied`, only the unsatisfied ones for `waiting`.
   */
  providers?: FeatureDependencyProvider[]
  /** The full cycle path for a `cycle` state, first element repeated last. */
  path?: string[]
  /** The unresolved / cross-Workspace reference for those states. */
  ref?: string
  /** The one structured wait condition, present exactly for `waiting`. */
  waitingOn?: FeatureDependencyWaitingOn
}

/**
 * Whether one provider satisfies the dependency on it.
 *
 * Satisfied means "全部票 done + 整体评审 pass" or "已归档" (a stronger
 * precondition). `reviewed` is the durable lock: a `pass` review whose
 * reviewed tickets are all done keeps satisfying the dependency after the
 * provider adds a new ticket, so the dependent never falls back to waiting.
 * @param provider - the provider's derived ticket / review / archive facts.
 * @returns true when the dependency on this provider is satisfied.
 */
export function featureDependencyProviderSatisfied(provider: FeatureDependencyProviderFacts): boolean {
  if (provider.archived === true) return true
  if (provider.reviewed === true) return true
  if (provider.finished === true) return true
  return false
}

/** Input for deriving one feature's dependency status. */
export interface FeatureDependencyStatusInput {
  /** The dependent feature. */
  feature: string
  /** The Workspace dependency graph. */
  graph: FeatureDependencyGraph
  /** Provider facts, in declaration order; a missing provider counts as unfinished. */
  providers?: readonly FeatureDependencyProviderFacts[]
}

/**
 * Derive one feature's dependency status from the graph and provider facts.
 *
 * First hit wins: a cross-Workspace declaration, then a cycle, then an
 * unresolved reference, then the satisfaction rule over every declared
 * provider. A feature that declares nothing has no status at all (undefined),
 * so every existing feature keeps exactly its previous schedulability.
 * @param input - the dependent feature, the graph and the provider facts.
 * @returns the dependency status, or undefined when nothing is declared.
 */
export function featureDependencyStatus(
  input: FeatureDependencyStatusInput,
): FeatureDependencyStatus | undefined {
  const declared = input.graph.dependsOn[input.feature] ?? []
  const diagnostics = input.graph.diagnostics.filter(diagnostic => diagnostic.feature === input.feature)
  const crossWorkspace = diagnostics.find(diagnostic => diagnostic.kind === 'dependency-cross-workspace')
  if (crossWorkspace !== undefined) {
    return { state: 'cross-workspace', ...(crossWorkspace.ref === undefined ? {} : { ref: crossWorkspace.ref }) }
  }
  const cycle = diagnostics.find(diagnostic => diagnostic.kind === 'dependency-cycle')
  if (cycle !== undefined) {
    return { state: 'cycle', ...(cycle.path === undefined ? {} : { path: [...cycle.path] }) }
  }
  const unresolved = diagnostics.find(diagnostic => diagnostic.kind === 'dependency-unresolved')
  if (unresolved !== undefined) {
    return { state: 'unresolved', ...(unresolved.ref === undefined ? {} : { ref: unresolved.ref }) }
  }
  if (declared.length === 0) return undefined
  const facts = new Map((input.providers ?? []).map(provider => [provider.feature, provider]))
  const providers = declared.map(ref => facts.get(ref) ?? { feature: ref, done: 0, total: 0 })
  const waiting = providers.filter(provider => !featureDependencyProviderSatisfied(provider))
  if (waiting.length === 0) return { state: 'satisfied', providers }
  return {
    state: 'waiting',
    providers: waiting,
    waitingOn: { kind: 'feature', ref: waiting[0]?.feature ?? declared[0] ?? '' },
  }
}

/** Everything the pure classifier reads. */
export interface FeatureSchedulabilityInput {
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** Whether `.scratch/<feature>/spec.md` is a regular file. */
  hasSpec: boolean
  /** Whether the feature carries the explicit archive marker. */
  archived?: boolean
  /** Whether the shared run-entry predicate found work to start. */
  needsRun: boolean
  /** Whether a run record currently holds the feature. */
  runActive?: boolean
  /** How many ticket files live in `.scratch/<feature>/issues/`. */
  ticketCount: number
  /** Per-ticket detail when the readiness read is available. */
  tickets?: readonly FeatureSchedulabilityTicket[]
  /**
   * The derived same-Workspace dependency status. Absent when the feature
   * declares no `**Depends on:**` line (or the caller cannot read the graph),
   * which keeps every dependency-free feature exactly as before.
   */
  dependency?: FeatureDependencyStatus
}

/** One feature's schedulability verdict. */
export interface FeatureSchedulability {
  feature: string
  /** True only when a run may start under the existing admission rules. */
  schedulable: boolean
  reason: FeatureSchedulabilityReason
  nextStep: FeatureSchedulabilityNextStep
  /**
   * Named ticket problems: the offending fields of a `tickets-non-compliant`
   * verdict, the full cycle paths / raw blockers of a dependency verdict, and
   * the stale-cycle notice attached to an otherwise runnable feature.
   */
  problems?: FeatureSchedulabilityTicketProblem[]
  /**
   * The same-Workspace dependency status behind the verdict, when the feature
   * declares one. It carries the provider names and their progress, so the
   * panel, the controller and the wake message can name whom the feature waits
   * for without re-reading the graph.
   */
  dependency?: FeatureDependencyStatus
}

function verdictOf(
  feature: string,
  reason: FeatureSchedulabilityReason,
  nextStep: FeatureSchedulabilityNextStep,
  problems?: readonly FeatureSchedulabilityTicketProblem[],
  dependency?: FeatureDependencyStatus,
): FeatureSchedulability {
  return {
    feature,
    schedulable: reason === 'runnable',
    reason,
    nextStep,
    ...(problems === undefined || problems.length === 0 ? {} : { problems: [...problems] }),
    ...(dependency === undefined ? {} : { dependency }),
  }
}

/** The verdict reason each unmet dependency state maps to. */
const DEPENDENCY_REASON: Readonly<Record<Exclude<FeatureDependencyState, 'satisfied'>, FeatureSchedulabilityReason>> = {
  waiting: 'dependency-waiting',
  cycle: 'dependency-cycle',
  unresolved: 'dependency-unresolved',
  'cross-workspace': 'dependency-cross-workspace',
}

/** The next step each unmet dependency state names. */
function dependencyNextStep(state: Exclude<FeatureDependencyState, 'satisfied'>): FeatureSchedulabilityNextStep {
  return state === 'waiting' ? 'wait' : 'fix-dependencies'
}

function ticketProblems(tickets: readonly FeatureSchedulabilityTicket[]): FeatureSchedulabilityTicketProblem[] {
  const problems: FeatureSchedulabilityTicketProblem[] = []
  for (const ticket of tickets) {
    for (const code of ticket.defects ?? []) {
      problems.push({
        ticket: ticket.id,
        code,
        ...(code === 'ineligible' && ticket.detail !== undefined && ticket.detail !== ''
          ? { detail: ticket.detail }
          : {}),
      })
    }
  }
  return problems
}

/** One cycle path as the ticket numbers a person reads in the ticket files. */
export function formatDependencyCyclePath(cycle: readonly string[]): string {
  return cycle
    .map(ticket => {
      const slash = ticket.lastIndexOf('/')
      return slash === -1 ? ticket : ticket.slice(slash + 1)
    })
    .join(' → ')
}

function canonicalCycleKey(cycle: readonly string[]): string {
  // Drop the repeated closing node, then rotate so the smallest ticket id is
  // first: the same declared cycle always produces the same key, whatever
  // ticket the depth-first walk started from.
  const nodes = cycle.length > 1 ? cycle.slice(0, -1) : [...cycle]
  let best = nodes
  for (let index = 1; index < nodes.length; index += 1) {
    const rotated = [...nodes.slice(index), ...nodes.slice(0, index)]
    if (rotated.join('\u0000') < best.join('\u0000')) best = rotated
  }
  return best.join('\u0000')
}

function findCycles(edges: ReadonlyMap<string, readonly string[]>): string[][] {
  const state = new Map<string, 0 | 1 | 2>()
  const stack: string[] = []
  const depth = new Map<string, number>()
  const seen = new Set<string>()
  const cycles: string[][] = []
  const visit = (node: string): void => {
    state.set(node, 1)
    depth.set(node, stack.length)
    stack.push(node)
    for (const next of edges.get(node) ?? []) {
      const nextState = state.get(next) ?? 0
      if (nextState === 0) {
        visit(next)
      } else if (nextState === 1) {
        // The edge closes a cycle over the current path.
        const start = depth.get(next)
        if (start === undefined) continue
        const cycle = [...stack.slice(start), next]
        const key = canonicalCycleKey(cycle)
        if (seen.has(key)) continue
        seen.add(key)
        cycles.push(cycle)
      }
    }
    stack.pop()
    depth.delete(node)
    state.set(node, 2)
  }
  for (const node of edges.keys()) {
    if ((state.get(node) ?? 0) === 0) visit(node)
  }
  return cycles
}

function uniqueEdges(ids: readonly string[]): string[] {
  return [...new Set(ids)]
}

/**
 * Derive one feature's ticket dependency graph from the current ticket views.
 *
 * Pure and uncached: callers invoke it on every schedulability read, so a
 * ticket edited (`Blocked by` changed, or moved to `done`) changes the answer
 * on the very next call. The live graph keeps only unfinished tickets; a
 * `done` blocker is satisfied and a `done` dependent declares nothing live.
 * The stale pass looks at the raw declared edges, so an all-`done` cycle is
 * still named as a stale declaration instead of vanishing silently.
 * @param tickets - the feature's tickets, with their resolved / unresolved blockers.
 * @returns the live cycles, the stale declared cycles and the unresolved references.
 */
export function featureDependencyGraph(
  tickets: readonly FeatureSchedulabilityTicket[],
): TicketDependencyGraph {
  const byId = new Map(tickets.map(ticket => [ticket.id, ticket]))
  const rawEdges = new Map<string, string[]>()
  const liveEdges = new Map<string, string[]>()
  for (const ticket of tickets) {
    const declared = uniqueEdges((ticket.blockedBy ?? []).filter(id => byId.has(id)))
    rawEdges.set(ticket.id, declared)
    if (ticket.done === true) continue
    liveEdges.set(
      ticket.id,
      declared.filter(id => byId.get(id)?.done !== true),
    )
  }
  const cycles = findCycles(liveEdges)
  const liveKeys = new Set(cycles.map(canonicalCycleKey))
  const staleCycles = findCycles(rawEdges).filter(cycle => !liveKeys.has(canonicalCycleKey(cycle)))
  const unresolved: TicketDependencyGraph['unresolved'] = []
  for (const ticket of tickets) {
    if (ticket.done === true) continue
    for (const blocker of ticket.unresolvedBlockers ?? []) {
      unresolved.push({ ticket: ticket.id, raw: blocker.raw, reason: blocker.reason })
    }
  }
  return { cycles, staleCycles, unresolved }
}

function dependencyGraphProblems(
  tickets: readonly FeatureSchedulabilityTicket[],
): FeatureSchedulabilityTicketProblem[] {
  const graph = featureDependencyGraph(tickets)
  const problems: FeatureSchedulabilityTicketProblem[] = []
  for (const cycle of graph.cycles) {
    problems.push({
      ticket: cycle[0] ?? '',
      code: 'dependency-cycle',
      detail: formatDependencyCyclePath(cycle),
    })
  }
  for (const blocker of graph.unresolved) {
    problems.push({
      ticket: blocker.ticket,
      code: 'dependency-unresolved',
      detail: `unresolved blocker ${JSON.stringify(blocker.raw)}: ${blocker.reason}`,
    })
  }
  for (const cycle of graph.staleCycles) {
    problems.push({
      ticket: cycle[0] ?? '',
      code: 'stale-dependency-cycle',
      detail: formatDependencyCyclePath(cycle),
    })
  }
  return problems
}

/**
 * Name one feature's schedulability as a single readable reason.
 *
 * Pure: no I/O, no mutation. The caller supplies the same facts the existing
 * admission paths use (hasSpec, the shared run-entry predicate, the ticket
 * views), so the panel, the controller status and the automatic sweep cannot
 * disagree. The dependency graph is checked before `runnable`, so a real
 * cycle or a dangling `Blocked by` refuses the run instead of deadlocking it
 * silently. When the feature is runnable, ticket-field defects are ignored:
 * they do not block this run, and reporting them as the reason would be a lie.
 * A stale all-`done` cycle stays a notice on the runnable verdict.
 * @param input - the feature facts, ticket count and optional ticket detail.
 * @returns the verdict with exactly one reason and one next step.
 */
export function classifyFeatureSchedulability(input: FeatureSchedulabilityInput): FeatureSchedulability {
  const feature = input.feature
  if (input.archived === true) return verdictOf(feature, 'archived', 'none')
  if (!input.hasSpec) return verdictOf(feature, 'spec-missing', 'write-spec')
  const dependency = input.dependency
  const graphProblems = dependencyGraphProblems(input.tickets ?? [])
  if (graphProblems.some(problem => problem.code === 'dependency-cycle')) {
    return verdictOf(feature, 'dependency-cycle', 'fix-dependencies', graphProblems, dependency)
  }
  if (graphProblems.some(problem => problem.code === 'dependency-unresolved')) {
    return verdictOf(feature, 'dependency-unresolved', 'fix-dependencies', graphProblems, dependency)
  }
  // A dependency that is not satisfied keeps the feature off the ready frontier
  // even when it has a ready ticket: that is the whole point of the ordering.
  // A feature whose run is already active is never pulled back into waiting by
  // a provider's later ticket, so the dependency rules are skipped for it.
  if (input.runActive !== true && dependency !== undefined && dependency.state !== 'satisfied') {
    return verdictOf(
      feature,
      DEPENDENCY_REASON[dependency.state],
      dependencyNextStep(dependency.state),
      undefined,
      dependency,
    )
  }
  if (input.needsRun) return verdictOf(feature, 'runnable', 'none', graphProblems, dependency)
  if (input.runActive === true) return verdictOf(feature, 'run-active', 'wait', graphProblems, dependency)
  if (input.ticketCount <= 0) return verdictOf(feature, 'no-tickets', 'write-tickets', graphProblems, dependency)
  const problems = [...ticketProblems(input.tickets ?? []), ...graphProblems]
  if (problems.length > 0) {
    // A stale declared cycle alone is a notice, not a compliance defect: it
    // must not turn a feature without a ready ticket into "non-compliant".
    const compliance = problems.some(problem => problem.code !== 'stale-dependency-cycle')
    if (compliance) return verdictOf(feature, 'tickets-non-compliant', 'fix-tickets', problems, dependency)
    return verdictOf(feature, 'no-ready-ticket', 'advance-tickets', problems, dependency)
  }
  return verdictOf(feature, 'no-ready-ticket', 'advance-tickets', undefined, dependency)
}

/** Languages the schedulability copy covers. */
export type SchedulabilityLanguage = 'zh' | 'en'

/**
 * English copy of the schedulability verdict.
 *
 * `line` is the one sentence both surfaces render; the Host composes it with
 * {@link renderSchedulabilityLine} and the Client composes it with the same
 * template through the panel translator, so the wording cannot drift.
 */
export const FEATURE_SCHEDULABILITY_COPY_EN = {
  'schedulability.title': 'Requirement schedulability',
  'schedulability.hint': 'Whether each feature can start a run now, with the one reason it cannot and the next step. A run still needs a spec.md and a ticket that can start (ready, awaiting integration, or awaiting a verification retry).',
  'schedulability.schedulable': 'Schedulable',
  'schedulability.notSchedulable': 'Not schedulable',
  'schedulability.reason.runnable': 'a ticket can start now',
  'schedulability.reason.spec-missing': 'no spec.md',
  'schedulability.reason.no-tickets': 'no tickets',
  'schedulability.reason.tickets-non-compliant': 'the tickets are not compliant',
  'schedulability.reason.no-ready-ticket': 'no ticket can start now',
  'schedulability.reason.run-active': 'a run is already active',
  'schedulability.reason.archived': 'the feature is archived',
  'schedulability.reason.dependency-waiting': 'it waits for another feature',
  'schedulability.reason.dependency-cycle': 'its declared dependencies form a cycle',
  'schedulability.reason.dependency-unresolved': 'a declared dependency cannot be resolved',
  'schedulability.reason.dependency-cross-workspace': 'it depends on a feature outside this Workspace',
  'schedulability.next.none': 'nothing to do.',
  'schedulability.next.write-spec': 'run /workspace-to-spec to write .scratch/<feature>/spec.md.',
  'schedulability.next.write-tickets': 'run /workspace-to-tickets to slice the spec into .scratch/<feature>/issues/.',
  'schedulability.next.fix-tickets': 'fix the named ticket fields: add **Docs domain:** (one of runs, tasks, portfolio, verify, repos, client) and set a legal **Execution:**; never guess.',
  'schedulability.next.fix-dependencies': '改掉被点名的依赖：票图去掉 **Blocked by** 里的一条冗余边，feature 图去掉 **Depends on:** 里的一条冗余边，只引用存在且唯一的票或本 Workspace 的 feature；下一次判定立即生效。',
  'schedulability.next.advance-tickets': 'finalise a draft with superagent_task set_execution, resolve a Blocked by, or add the next ticket.',
  'schedulability.next.wait': 'wait for the active run to finish.',
  'schedulability.line': '{feature}: {verdict} ({reason}). Next step: {nextStep}',
  'schedulability.problem.missing-docs-domain': '{ticket} has no **Docs domain:** line',
  'schedulability.problem.invalid-execution': '{ticket} has an illegal **Execution:** state',
  'schedulability.problem.ineligible': '{ticket} is not compliant: {detail}',
  'schedulability.problems': 'Ticket problems: {problems}.',
  'schedulability.problem.dependency-cycle': '{ticket} is in a dependency cycle: {detail}',
  'schedulability.problem.dependency-unresolved': '{ticket} has an unresolved dependency: {detail}',
  'schedulability.problem.stale-dependency-cycle': '{ticket} declares a stale dependency cycle that no unfinished ticket is stuck on: {detail}',
  'schedulability.dependency.waiting': 'Dependency waiting: {providers}.',
  'schedulability.dependency.satisfied': 'Dependencies satisfied: {providers}.',
  'schedulability.dependency.provider': '{feature}: {done}/{total} tickets done, {review}',
  'schedulability.dependency.providerArchived': '{feature}: archived',
  'schedulability.dependency.reviewPassed': 'overall review passed',
  'schedulability.dependency.reviewPending': 'overall review not passed',
  'schedulability.dependency.cycle': 'Feature dependency cycle: {path}.',
  'schedulability.dependency.unresolved': 'Unresolved dependency: {ref} is not a feature in this Workspace.',
  'schedulability.dependency.crossWorkspace': 'Cross-Workspace dependency: {ref}; only a feature of this Workspace may be named.',
  'schedulability.workspace.empty': 'This Workspace has no feature/spec under .scratch/: the missing piece is the spec, not the tickets. Next step: run /workspace-to-spec to write .scratch/<feature>/spec.md.',
  'schedulability.workspace.noSpec': 'None of this Workspace\'s {count} feature(s) has a spec.md yet: the missing piece is the spec, not the tickets.',
} as const

/** Chinese copy of the same verdict, key for key. */
export const FEATURE_SCHEDULABILITY_COPY_ZH: Record<keyof typeof FEATURE_SCHEDULABILITY_COPY_EN, string> = {
  'schedulability.title': '需求可调度性',
  'schedulability.hint': '每个 feature 现在能否开 run，不能时的唯一原因和下一步。开 run 仍然需要 spec.md 和一张能开工的票（ready、待集成或待重跑验收）。',
  'schedulability.schedulable': '可调度',
  'schedulability.notSchedulable': '不可调度',
  'schedulability.reason.runnable': '有票可以开工',
  'schedulability.reason.spec-missing': '缺 spec.md',
  'schedulability.reason.no-tickets': '没有票',
  'schedulability.reason.tickets-non-compliant': '票不合规',
  'schedulability.reason.no-ready-ticket': '没有可开工的票',
  'schedulability.reason.run-active': '已有 run 在跑',
  'schedulability.reason.archived': 'feature 已归档',
  'schedulability.reason.dependency-waiting': '在等另一个 feature',
  'schedulability.reason.dependency-cycle': '声明的依赖成环',
  'schedulability.reason.dependency-unresolved': '声明的依赖无法解析',
  'schedulability.reason.dependency-cross-workspace': '依赖了别的 Workspace 的 feature',
  'schedulability.next.none': '无需操作。',
  'schedulability.next.write-spec': '先写 spec：用 /workspace-to-spec 生成 .scratch/<feature>/spec.md。',
  'schedulability.next.write-tickets': '先拆票：用 /workspace-to-tickets 把 spec 切成 .scratch/<feature>/issues/ 下的票。',
  'schedulability.next.fix-tickets': '补齐被点名的票字段：加 **Docs domain:**（runs、tasks、portfolio、verify、repos、client 之一），并把 **Execution:** 改成合法值；不要猜。',
  'schedulability.next.fix-dependencies': '改掉被点名的依赖：每个环去掉一条冗余边，票只指向存在且唯一的票，spec 只写本 Workspace 的 feature；下一次判定立即生效。',
  'schedulability.next.advance-tickets': '用 superagent_task set_execution 定稿 draft 票，或解除 Blocked by、补下一张票。',
  'schedulability.next.wait': '等这次 run 结束。',
  'schedulability.line': '{feature}：{verdict}（{reason}）。下一步：{nextStep}',
  'schedulability.problem.missing-docs-domain': '{ticket} 缺 **Docs domain:** 行',
  'schedulability.problem.invalid-execution': '{ticket} 的 **Execution:** 不是合法状态',
  'schedulability.problem.ineligible': '{ticket} 不合规：{detail}',
  'schedulability.problems': '票的问题：{problems}。',
  'schedulability.problem.dependency-cycle': '{ticket} 处在依赖环里：{detail}',
  'schedulability.problem.dependency-unresolved': '{ticket} 的依赖无法解析：{detail}',
  'schedulability.problem.stale-dependency-cycle': '{ticket} 有一条陈旧的循环声明（已无未完成票被它卡住）：{detail}',
  'schedulability.dependency.waiting': '依赖等待：{providers}。',
  'schedulability.dependency.satisfied': '依赖已满足：{providers}。',
  'schedulability.dependency.provider': '{feature}：{done}/{total} 票 done，{review}',
  'schedulability.dependency.providerArchived': '{feature}：已归档',
  'schedulability.dependency.reviewPassed': '整体评审已 pass',
  'schedulability.dependency.reviewPending': '整体评审未 pass',
  'schedulability.dependency.cycle': 'feature 依赖成环：{path}。',
  'schedulability.dependency.unresolved': '依赖无法解析：{ref} 不是本 Workspace 的 feature。',
  'schedulability.dependency.crossWorkspace': '跨 Workspace 依赖：{ref}；只允许写本 Workspace 的 feature。',
  'schedulability.workspace.empty': '这个 Workspace 的 .scratch/ 下还没有 feature/spec：缺的是 spec，不是票。下一步：用 /workspace-to-spec 写出 .scratch/<feature>/spec.md。',
  'schedulability.workspace.noSpec': '这个 Workspace 的 {count} 个 feature 都还没有 spec.md：缺的是 spec，不是票。',
}

/** One key of the shared schedulability copy. */
export type SchedulabilityMessageKey = keyof typeof FEATURE_SCHEDULABILITY_COPY_EN

/** Both languages of the shared copy, keyed the way the panel dictionaries are. */
export const FEATURE_SCHEDULABILITY_COPY: Record<SchedulabilityLanguage, Record<SchedulabilityMessageKey, string>> = {
  en: FEATURE_SCHEDULABILITY_COPY_EN,
  zh: FEATURE_SCHEDULABILITY_COPY_ZH,
}

function interpolate(template: string, params?: Record<string, string | number>): string {
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (
    name in params ? String(params[name]) : match
  ))
}

/**
 * Build a translator over the shared copy for one Host language.
 * @param language - Host description language.
 * @returns a `(key, params)` translator with the same interpolation shape the panel uses.
 */
export function schedulabilityTranslator(
  language: SchedulabilityLanguage,
): (key: SchedulabilityMessageKey, params?: Record<string, string | number>) => string {
  const dictionary = FEATURE_SCHEDULABILITY_COPY[language]
  return (key, params) => interpolate(dictionary[key] ?? key, params)
}

/** The readable label of one ticket problem code. */
export function schedulabilityProblemText(
  problem: FeatureSchedulabilityTicketProblem,
  translate: (key: SchedulabilityMessageKey, params?: Record<string, string | number>) => string,
): string {
  return translate(`schedulability.problem.${problem.code}` as SchedulabilityMessageKey, {
    ticket: problem.ticket,
    detail: problem.detail ?? '',
  })
}

function dependencyProviderText(
  provider: FeatureDependencyProvider,
  translate: (key: SchedulabilityMessageKey, params?: Record<string, string | number>) => string,
): string {
  if (provider.archived === true) {
    return translate('schedulability.dependency.providerArchived', { feature: provider.feature })
  }
  return translate('schedulability.dependency.provider', {
    feature: provider.feature,
    done: provider.done,
    total: provider.total,
    review: translate(provider.reviewed === true
      ? 'schedulability.dependency.reviewPassed'
      : 'schedulability.dependency.reviewPending'),
  })
}

/**
 * Render the dependency part of one verdict: whom the feature waits for and how
 * far the provider got, or the full cycle path / the rejected reference.
 *
 * The Host (`renderSchedulabilityLine`) and the Client panel call this same
 * function with their own translator, so the wait reason and the provider
 * progress cannot be worded twice. A satisfied dependency renders its archived
 * provider as "X: archived", which is the one sentence the ticket requires.
 * @param dependency - the derived dependency status.
 * @param translate - a translator over the shared dictionary.
 * @returns one sentence, or an empty string when there is nothing to say.
 */
export function renderFeatureDependency(
  dependency: FeatureDependencyStatus,
  translate: (key: SchedulabilityMessageKey, params?: Record<string, string | number>) => string,
): string {
  const providers = (dependency.providers ?? [])
    .map(provider => dependencyProviderText(provider, translate))
    .join('; ')
  switch (dependency.state) {
    case 'satisfied':
      return translate('schedulability.dependency.satisfied', { providers })
    case 'waiting':
      return translate('schedulability.dependency.waiting', { providers })
    case 'cycle':
      return translate('schedulability.dependency.cycle', {
        path: (dependency.path ?? []).join(' -> '),
      })
    case 'unresolved':
      return translate('schedulability.dependency.unresolved', { ref: dependency.ref ?? '' })
    case 'cross-workspace':
      return translate('schedulability.dependency.crossWorkspace', { ref: dependency.ref ?? '' })
  }
}

/**
 * Render the one readable sentence for a verdict.
 *
 * This is the exact text the panel shows for the same verdict: the panel
 * composes `schedulability.line` from the same dictionary entries, so a Host
 * message and the panel can never word the same state differently.
 * @param schedulability - the verdict to render.
 * @param language - Host description language.
 * @returns one sentence naming the feature, the verdict, the reason, the next
 *   step and (for a non-runnable verdict) the named ticket problems.
 */
export function renderSchedulabilityLine(
  schedulability: FeatureSchedulability,
  language: SchedulabilityLanguage,
): string {
  const translate = schedulabilityTranslator(language)
  const line = translate('schedulability.line', {
    feature: schedulability.feature,
    verdict: translate(schedulability.schedulable
      ? 'schedulability.schedulable'
      : 'schedulability.notSchedulable'),
    reason: translate(`schedulability.reason.${schedulability.reason}` as SchedulabilityMessageKey),
    nextStep: translate(`schedulability.next.${schedulability.nextStep}` as SchedulabilityMessageKey),
  })
  const dependency = schedulability.dependency === undefined
    ? ''
    : renderFeatureDependency(schedulability.dependency, translate)
  if (schedulability.problems === undefined || schedulability.problems.length === 0) {
    return dependency === '' ? line : `${line} ${dependency}`
  }
  const problems = `${translate('schedulability.problems', {
    problems: schedulability.problems.map(problem => schedulabilityProblemText(problem, translate)).join(' '),
  })}`
  return [line, dependency, problems].filter(part => part !== '').join(' ')
}
