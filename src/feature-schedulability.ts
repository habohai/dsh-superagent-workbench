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
 *   archived -> spec-missing -> runnable -> run-active -> no-tickets
 *   -> tickets-non-compliant -> no-ready-ticket
 *
 * `spec-missing`, `no-tickets` and `tickets-non-compliant` are the three
 * distinct unschedulable causes a person must act on; `no-ready-ticket` and
 * `run-active` say the feature is merely between runs.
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
] as const

/** One readable schedulability reason. */
export type FeatureSchedulabilityReason = (typeof FEATURE_SCHEDULABILITY_REASONS)[number]

/** Every next step the verdict can name. */
export const FEATURE_SCHEDULABILITY_NEXT_STEPS = [
  'none',
  'write-spec',
  'write-tickets',
  'fix-tickets',
  'advance-tickets',
  'wait',
] as const

/** One actionable next step for an unschedulable feature. */
export type FeatureSchedulabilityNextStep = (typeof FEATURE_SCHEDULABILITY_NEXT_STEPS)[number]

/**
 * One ticket-field defect that keeps a ticket off the ready frontier.
 *
 * `missing-docs-domain` and `invalid-execution` are the two compliance
 * defects the schedulability check names; `ineligible` covers every other
 * Task-view error (an unresolved `Blocked by`, a Worker mismatch, ...).
 */
export type FeatureSchedulabilityTicketDefect = 'missing-docs-domain' | 'invalid-execution' | 'ineligible'

/** One named ticket problem behind a `tickets-non-compliant` verdict. */
export interface FeatureSchedulabilityTicketProblem {
  /** Task id `<feature>/<number>`. */
  ticket: string
  code: FeatureSchedulabilityTicketDefect
  /** Readable detail, when the ticket view carries one. */
  detail?: string
}

/**
 * The per-ticket facts the verdict needs.
 *
 * The defects are computed by the caller from the ticket parse (the parser
 * owns field validation); the classifier only decides which reason wins and
 * what the caller should do next.
 */
export interface FeatureSchedulabilityTicket {
  /** Task id `<feature>/<number>`. */
  id: string
  /** Whether the shared readiness frontier lists this ticket as ready. */
  ready?: boolean
  defects?: readonly FeatureSchedulabilityTicketDefect[]
  /** Readable detail for an `ineligible` defect. */
  detail?: string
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
}

/** One feature's schedulability verdict. */
export interface FeatureSchedulability {
  feature: string
  /** True only when a run may start under the existing admission rules. */
  schedulable: boolean
  reason: FeatureSchedulabilityReason
  nextStep: FeatureSchedulabilityNextStep
  /** Named ticket problems, only for a `tickets-non-compliant` verdict. */
  problems?: FeatureSchedulabilityTicketProblem[]
}

function verdictOf(
  feature: string,
  reason: FeatureSchedulabilityReason,
  nextStep: FeatureSchedulabilityNextStep,
  problems?: readonly FeatureSchedulabilityTicketProblem[],
): FeatureSchedulability {
  return {
    feature,
    schedulable: reason === 'runnable',
    reason,
    nextStep,
    ...(problems === undefined || problems.length === 0 ? {} : { problems: [...problems] }),
  }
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

/**
 * Name one feature's schedulability as a single readable reason.
 *
 * Pure: no I/O, no mutation. The caller supplies the same facts the existing
 * admission paths use (hasSpec, the shared run-entry predicate, the ticket
 * views), so the panel, the controller status and the automatic sweep cannot
 * disagree. When the feature is runnable, ticket defects are ignored: they do
 * not block this run, and reporting them as the reason would be a lie.
 * @param input - the feature facts, ticket count and optional ticket detail.
 * @returns the verdict with exactly one reason and one next step.
 */
export function classifyFeatureSchedulability(input: FeatureSchedulabilityInput): FeatureSchedulability {
  const feature = input.feature
  if (input.archived === true) return verdictOf(feature, 'archived', 'none')
  if (!input.hasSpec) return verdictOf(feature, 'spec-missing', 'write-spec')
  if (input.needsRun) return verdictOf(feature, 'runnable', 'none')
  if (input.runActive === true) return verdictOf(feature, 'run-active', 'wait')
  if (input.ticketCount <= 0) return verdictOf(feature, 'no-tickets', 'write-tickets')
  const problems = ticketProblems(input.tickets ?? [])
  if (problems.length > 0) return verdictOf(feature, 'tickets-non-compliant', 'fix-tickets', problems)
  return verdictOf(feature, 'no-ready-ticket', 'advance-tickets')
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
  'schedulability.next.none': 'nothing to do.',
  'schedulability.next.write-spec': 'run /workspace-to-spec to write .scratch/<feature>/spec.md.',
  'schedulability.next.write-tickets': 'run /workspace-to-tickets to slice the spec into .scratch/<feature>/issues/.',
  'schedulability.next.fix-tickets': 'fix the named ticket fields: add **Docs domain:** (one of runs, tasks, portfolio, verify, repos, client) and set a legal **Execution:**; never guess.',
  'schedulability.next.advance-tickets': 'finalise a draft with superagent_task set_execution, resolve a Blocked by, or add the next ticket.',
  'schedulability.next.wait': 'wait for the active run to finish.',
  'schedulability.line': '{feature}: {verdict} ({reason}). Next step: {nextStep}',
  'schedulability.problem.missing-docs-domain': '{ticket} has no **Docs domain:** line',
  'schedulability.problem.invalid-execution': '{ticket} has an illegal **Execution:** state',
  'schedulability.problem.ineligible': '{ticket} is not compliant: {detail}',
  'schedulability.problems': 'Non-compliant tickets: {problems}.',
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
  'schedulability.next.none': '无需操作。',
  'schedulability.next.write-spec': '先写 spec：用 /workspace-to-spec 生成 .scratch/<feature>/spec.md。',
  'schedulability.next.write-tickets': '先拆票：用 /workspace-to-tickets 把 spec 切成 .scratch/<feature>/issues/ 下的票。',
  'schedulability.next.fix-tickets': '补齐被点名的票字段：加 **Docs domain:**（runs、tasks、portfolio、verify、repos、client 之一），并把 **Execution:** 改成合法值；不要猜。',
  'schedulability.next.advance-tickets': '用 superagent_task set_execution 定稿 draft 票，或解除 Blocked by、补下一张票。',
  'schedulability.next.wait': '等这次 run 结束。',
  'schedulability.line': '{feature}：{verdict}（{reason}）。下一步：{nextStep}',
  'schedulability.problem.missing-docs-domain': '{ticket} 缺 **Docs domain:** 行',
  'schedulability.problem.invalid-execution': '{ticket} 的 **Execution:** 不是合法状态',
  'schedulability.problem.ineligible': '{ticket} 不合规：{detail}',
  'schedulability.problems': '不合规的票：{problems}。',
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

/**
 * Render the one readable sentence for a verdict.
 *
 * This is the exact text the panel shows for the same verdict: the panel
 * composes `schedulability.line` from the same dictionary entries, so a Host
 * message and the panel can never word the same state differently.
 * @param schedulability - the verdict to render.
 * @param language - Host description language.
 * @returns one sentence naming the feature, the verdict, the reason, the next
 *   step and (for a non-compliant verdict) the named ticket problems.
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
  if (schedulability.problems === undefined || schedulability.problems.length === 0) return line
  return `${line} ${translate('schedulability.problems', {
    problems: schedulability.problems.map(problem => schedulabilityProblemText(problem, translate)).join(' '),
  })}`
}
