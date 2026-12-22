/**
 * The read-only hygiene sweep: one count in the status read, six groups on
 * demand.
 *
 * The sweep never pushes, never schedules a timer and never writes a file or a
 * record. `computeHygieneSweep` is a pure function over facts the existing
 * readers already hold, so the Workspace status projection can carry only
 * `{ count }` while the detail entry asks for the same derivation's groups. One
 * implementation feeds both, which is what keeps the count and the detail in
 * step: fixing one anomaly changes both on the very next read.
 *
 * The six groups, in their fixed output order:
 *   specOverBudget       a `spec.md` over the 200-line / 8 KiB budget
 *   ticketOverBudget     a ticket over the 60-line budget
 *   danglingReferences   a `Blocked by` / `Depends on:` / spec path target
 *                        that no longer exists
 *   zombieTickets        a pending ticket untouched for more than 90 days
 *   shouldArchive        every ticket done and the overall review passed,
 *                        yet the feature is not archived
 *   unconvertedCandidates same cause + files seen >= 3 times without a
 *                        `convertedTo` pointer (process-hygiene/03)
 *
 * The zombie threshold is {@link HYGIENE_ZOMBIE_DAYS} and is configurable by
 * the caller. The comparison is strict (`>`), so a ticket unchanged for
 * exactly 90 days is not a zombie.
 *
 * Archived features are outside the sweep: their spec and tickets are cold
 * storage, already out of the scheduling view, so they are neither counted nor
 * re-flagged.
 */

import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { TICKET_LINE_BUDGET } from './task-tickets.js'

/** The six hygiene groups, in their fixed output order. */
export const HYGIENE_GROUPS = [
  'specOverBudget',
  'ticketOverBudget',
  'danglingReferences',
  'zombieTickets',
  'shouldArchive',
  'unconvertedCandidates',
] as const

/** One hygiene group. */
export type HygieneGroup = (typeof HYGIENE_GROUPS)[number]

/** The default zombie threshold: a pending ticket unchanged for over 90 days. */
export const HYGIENE_ZOMBIE_DAYS = 90

/** Milliseconds in one day, for the zombie age comparison. */
export const HYGIENE_DAY_MS = 24 * 60 * 60 * 1000

/**
 * Normalize a caller-supplied zombie threshold.
 *
 * Only a positive integer is meaningful; anything else is refused with a
 * readable reason instead of silently changing the sweep's meaning.
 * @param value - candidate threshold in days, or undefined for the default.
 * @returns the threshold to use.
 */
export function normalizeZombieDays(value: number | undefined): number {
  if (value === undefined) return HYGIENE_ZOMBIE_DAYS
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(
      `zombieDays must be a positive integer; received ${JSON.stringify(value)}.`,
    )
  }
  return value
}

/** The measured size part of one feature's spec budget. */
export interface HygieneSpecSize {
  lines: number
  bytes: number
  overBudget: boolean
  overLineBudget: boolean
  overByteBudget: boolean
  lineExcess: number
  byteExcess: number
}

/** One unresolved `Blocked by` reference of a ticket. */
export interface HygieneSweepUnresolvedBlocker {
  raw: string
  reason: string
}

/** The ticket facts the sweep reads. None of them is re-derived here. */
export interface HygieneSweepTicketFact {
  /** Ticket number as written in the ticket file, such as `07`. */
  number: string
  title?: string
  /** The ticket's recorded `**Execution:**` value. */
  execution: string
  /** Measured line count of the ticket, when the caller measured it. */
  lines?: number
  /** `Blocked by` references that no ticket of the feature resolved. */
  unresolvedBlockers?: readonly HygieneSweepUnresolvedBlocker[]
  /** Last modification time in epoch milliseconds, for pending tickets. */
  updatedAt?: number
}

/** The feature facts the sweep reads. */
export interface HygieneSweepFeatureFact {
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** Archived features are cold storage and outside the sweep. */
  archived?: boolean
  /**
   * The derived feature stage. `done` is exactly "every finalised ticket is
   * done and the overall review is a current pass", i.e. the should-archive
   * condition; `archived` features never reach this fact.
   */
  stage: string
  /** Whole `spec.md` content, when the feature has one. */
  spec?: string
  /** The measured spec budget, when the feature has a spec. */
  specBudget?: HygieneSpecSize
  /** The derived `**Depends on:**` status, when the spec declares one. */
  dependency?: { state: string; ref?: string }
  /** Every ticket of the feature, in ticket order. */
  tickets: readonly HygieneSweepTicketFact[]
  /** Spec path references whose target no longer exists, already checked. */
  missingPaths?: readonly string[]
}

/** One repair-request source of an unconverted check candidate. */
export interface HygieneCandidateSource {
  requestId: string
  ticket: string
  feature: string
  at: string
}

/** The check-candidate facts the sweep reads (process-hygiene/03). */
export interface HygieneCandidateFact {
  cause: string
  files: readonly string[]
  count: number
  sources: readonly HygieneCandidateSource[]
  latestAt: string
}

/** One feature whose spec is over its line and/or byte budget. */
export interface HygieneSpecOverBudgetRow {
  feature: string
  lines: number
  bytes: number
  lineExcess: number
  byteExcess: number
}

/** One ticket over the 60-line budget. */
export interface HygieneTicketOverBudgetRow {
  feature: string
  ticket: string
  title?: string
  lines: number
  excessLines: number
}

/** Every dangling-reference kind the sweep names. */
export const HYGIENE_DANGLING_KINDS = ['missing-ticket', 'missing-feature', 'missing-path'] as const

/** One dangling-reference kind. */
export type HygieneDanglingKind = (typeof HYGIENE_DANGLING_KINDS)[number]

/** One reference in a spec or ticket that points at something absent. */
export interface HygieneDanglingReferenceRow {
  feature: string
  /** The ticket carrying the reference, when the reference is in a ticket. */
  ticket?: string
  kind: HygieneDanglingKind
  /** The raw reference (a ticket number, a feature name or a path). */
  target: string
  detail?: string
}

/** One pending ticket untouched for longer than the threshold. */
export interface HygieneZombieTicketRow {
  feature: string
  ticket: string
  title?: string
  /** Whole days since the ticket file last changed. */
  days: number
  /** The threshold this row crossed. */
  thresholdDays: number
  /** ISO 8601 time of the measured last change. */
  lastChangedAt: string
}

/** One feature that is finished but not archived. */
export interface HygieneShouldArchiveRow {
  feature: string
  /** Finalised ticket count. */
  tickets: number
  /** Done ticket count (equal to `tickets` for a finished feature). */
  done: number
}

/** One same-cause class that keeps recurring without a conversion pointer. */
export interface HygieneUnconvertedCandidateRow {
  workspace: string
  cause: string
  files: string[]
  count: number
  /** Features the contributing requests belong to, sorted and de-duplicated. */
  features: string[]
  sources: HygieneCandidateSource[]
  latestAt: string
}

/** The six groups of one sweep. Every array is present and may be empty. */
export interface HygieneSweepGroups {
  specOverBudget: HygieneSpecOverBudgetRow[]
  ticketOverBudget: HygieneTicketOverBudgetRow[]
  danglingReferences: HygieneDanglingReferenceRow[]
  zombieTickets: HygieneZombieTicketRow[]
  shouldArchive: HygieneShouldArchiveRow[]
  unconvertedCandidates: HygieneUnconvertedCandidateRow[]
}

/** Input for one pure sweep. */
export interface HygieneSweepInput {
  /** Canonical Workspace root. */
  workspace: string
  features: readonly HygieneSweepFeatureFact[]
  candidates?: readonly HygieneCandidateFact[]
  /** Clock reading in epoch milliseconds; defaults to `Date.now()`. */
  now?: number
  /** Zombie threshold in days; defaults to {@link HYGIENE_ZOMBIE_DAYS}. */
  zombieDays?: number
}

/** One computed sweep: the count the status read carries plus the detail. */
export interface HygieneSweepResult {
  workspace: string
  /** Every anomaly row across the six groups. */
  count: number
  /** The threshold the zombie group used. */
  zombieDays: number
  groups: HygieneSweepGroups
}

function emptyGroups(): HygieneSweepGroups {
  return {
    specOverBudget: [],
    ticketOverBudget: [],
    danglingReferences: [],
    zombieTickets: [],
    shouldArchive: [],
    unconvertedCandidates: [],
  }
}

/**
 * Compute the sweep from facts that were already read.
 *
 * Pure: no I/O, no clock read beyond the supplied `now`, and no mutation of the
 * input. The count is the number of rows across all six groups, so it cannot
 * drift from the detail returned by the same call.
 * @param input - the feature / candidate facts and the optional clock/threshold.
 * @returns the count, the threshold and the six groups.
 */
export function computeHygieneSweep(input: HygieneSweepInput): HygieneSweepResult {
  const zombieDays = normalizeZombieDays(input.zombieDays)
  const now = typeof input.now === 'number' && Number.isFinite(input.now) ? input.now : Date.now()
  const groups = emptyGroups()

  for (const feature of input.features) {
    // Cold storage: an archived feature is already out of the scheduling view.
    if (feature.archived === true) continue

    const budget = feature.specBudget
    if (budget?.overBudget === true) {
      groups.specOverBudget.push({
        feature: feature.feature,
        lines: budget.lines,
        bytes: budget.bytes,
        lineExcess: budget.lineExcess,
        byteExcess: budget.byteExcess,
      })
    }

    for (const ticket of feature.tickets) {
      if (typeof ticket.lines === 'number' && ticket.lines > TICKET_LINE_BUDGET) {
        groups.ticketOverBudget.push({
          feature: feature.feature,
          ticket: ticket.number,
          ...(ticket.title === undefined ? {} : { title: ticket.title }),
          lines: ticket.lines,
          excessLines: ticket.lines - TICKET_LINE_BUDGET,
        })
      }

      for (const blocker of ticket.unresolvedBlockers ?? []) {
        groups.danglingReferences.push({
          feature: feature.feature,
          ticket: ticket.number,
          kind: 'missing-ticket',
          target: blocker.raw,
          detail: blocker.reason,
        })
      }

      // Zombie: a pending ticket unchanged for longer than the threshold. The
      // strict `>` is what makes exactly 90 days "not over".
      if (ticket.execution !== 'pending' || ticket.updatedAt === undefined) continue
      const ageMs = now - ticket.updatedAt
      if (!Number.isFinite(ageMs) || ageMs <= zombieDays * HYGIENE_DAY_MS) continue
      groups.zombieTickets.push({
        feature: feature.feature,
        ticket: ticket.number,
        ...(ticket.title === undefined ? {} : { title: ticket.title }),
        days: Math.floor(ageMs / HYGIENE_DAY_MS),
        thresholdDays: zombieDays,
        lastChangedAt: new Date(ticket.updatedAt).toISOString(),
      })
    }

    // A spec dependency that names a feature this Workspace does not have (or
    // a path-qualified value that can never be a same-Workspace feature) is a
    // dangling feature reference. A declared dependency cycle is a defect of
    // its own and is not a dangling reference.
    const dependency = feature.dependency
    if (dependency !== undefined
      && (dependency.state === 'unresolved' || dependency.state === 'cross-workspace')
      && dependency.ref !== undefined) {
      groups.danglingReferences.push({
        feature: feature.feature,
        kind: 'missing-feature',
        target: dependency.ref,
        detail: dependency.state === 'unresolved'
          ? 'The spec names a feature this Workspace does not have.'
          : 'The spec names a path-qualified / cross-Workspace feature, which cannot be a same-Workspace dependency.',
      })
    }

    for (const path of feature.missingPaths ?? []) {
      groups.danglingReferences.push({
        feature: feature.feature,
        kind: 'missing-path',
        target: path,
        detail: 'The spec references this path, but it no longer exists in the Workspace.',
      })
    }

    // `done` is all finalised tickets done plus a current pass review; an
    // archived feature never reaches this fact.
    if (feature.stage === 'done') {
      const done = feature.tickets.filter(ticket => ticket.execution === 'done').length
      groups.shouldArchive.push({
        feature: feature.feature,
        tickets: feature.tickets.filter(ticket => ticket.execution !== 'draft').length,
        done,
      })
    }
  }

  for (const candidate of input.candidates ?? []) {
    const features = [...new Set(candidate.sources.map(source => source.feature))].sort((left, right) => (
      left.localeCompare(right)
    ))
    groups.unconvertedCandidates.push({
      workspace: input.workspace,
      cause: candidate.cause,
      files: [...candidate.files],
      count: candidate.count,
      features,
      sources: candidate.sources.map(source => ({ ...source })),
      latestAt: candidate.latestAt,
    })
  }

  const count = HYGIENE_GROUPS.reduce((sum, group) => sum + groups[group].length, 0)
  return { workspace: input.workspace, count, zombieDays, groups }
}

/** Workspace-relative roots a spec path reference must start with. */
const SPEC_PATH_ROOTS = new Set(['src', 'test', 'docs', 'scripts', 'locale', 'assets'])

/** Workspace-root files a spec may reference by bare name. */
const SPEC_ROOT_FILES = new Set([
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.json',
  'tsconfig.client.json',
  'tsconfig.test.json',
  'cordis.patch.yml',
  'icon.svg',
  'README.md',
  'README.en.md',
  'AGENTS.md',
  'GLOSSARY.md',
  'WORKSPACE.md',
  'DETAIL.md',
  'PRD.md',
  'DESIGN.md',
])

/** Extensions a spec path reference must carry. */
const SPEC_PATH_EXTENSIONS = new Set([
  '.md', '.ts', '.tsx', '.mjs', '.js', '.json', '.yml', '.yaml', '.sh', '.css', '.svg', '.html',
])

/**
 * Whether one backticked token is a workspace-relative path reference.
 *
 * Conservative on purpose: only a token under a known source/docs root (or one
 * of the known root files) with a known extension counts. Glob patterns,
 * placeholders (`<feature>`), URLs, flags and prose are ignored, so the sweep
 * names a real deleted file instead of guessing.
 * @param token - the trimmed backtick content.
 * @returns the normalised path, or undefined when the token is not a path.
 */
function specPathCandidate(token: string): string | undefined {
  const raw = token.trim().replace(/^\.\//u, '').replace(/:\d+(?:-\d+)?$/u, '').replace(/[.,;:!?，。；：、]+$/u, '')
  if (raw === '' || /\s/u.test(raw) || /[`"'<>{}*?|#$]/u.test(raw) || raw.includes('://')) return undefined
  if (raw.startsWith('/') || raw.startsWith('~') || raw.startsWith('-')) return undefined
  if (SPEC_ROOT_FILES.has(raw)) return raw
  const segments = raw.split('/')
  if (segments.length < 2) return undefined
  if (!SPEC_PATH_ROOTS.has(segments[0] ?? '')) return undefined
  const name = segments[segments.length - 1] ?? ''
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return undefined
  if (!SPEC_PATH_EXTENSIONS.has(name.slice(dot).toLowerCase())) return undefined
  return raw
}

/**
 * Extract the workspace-relative path references of one spec.
 *
 * Only inline-code spans are considered, because that is how a spec points at
 * a concrete file; plain prose is never scanned. Duplicates keep their first
 * position.
 * @param content - whole `spec.md` content.
 * @returns the unique path references, in first-appearance order.
 */
export function specPathReferences(content: string): string[] {
  const paths: string[] = []
  const seen = new Set<string>()
  for (const match of content.matchAll(/`([^`\n]+)`/gu)) {
    const candidate = specPathCandidate(match[1] ?? '')
    if (candidate === undefined || seen.has(candidate)) continue
    seen.add(candidate)
    paths.push(candidate)
  }
  return paths
}

function isNotFound(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error
    && ((error as { code?: unknown }).code === 'ENOENT' || (error as { code?: unknown }).code === 'ENOTDIR')
}

/**
 * Check which path references of one spec no longer exist.
 *
 * Read-only: one `stat` per referenced path, no write and no cache. A spec
 * without content has no references.
 * @param workspace - canonical Workspace root.
 * @param content - whole `spec.md` content, or undefined when there is none.
 * @returns the missing paths, sorted.
 */
export async function readMissingSpecPaths(
  workspace: string,
  content: string | undefined,
): Promise<string[]> {
  if (content === undefined) return []
  const missing: string[] = []
  await Promise.all(specPathReferences(content).map(async (path) => {
    try {
      await stat(join(workspace, path))
    } catch (error) {
      if (!isNotFound(error)) throw error
      missing.push(path)
    }
  }))
  return missing.sort((left, right) => left.localeCompare(right))
}
