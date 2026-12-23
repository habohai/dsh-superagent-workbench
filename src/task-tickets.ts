/**
 * Markdown Task ticket parsing and editing.
 *
 * Tickets live in `.scratch/<feature>/issues/NN-slug.md`. Triage fields
 * (`What to build`, `Blocked by`, `Status`) are read-only for this module; the
 * plugin-owned execution fields, the human-triggered `External` links, and the
 * `## Executions` section are the only regions it rewrites. All other lines are
 * preserved in place.
 */

import { Buffer } from 'node:buffer'
import type { TrackerPlatform } from './issue-tracker.js'
import { TRACKER_PLATFORMS } from './issue-tracker.js'
import { readCause } from './cause-attribution.js'
import type { CauseValue } from './cause-attribution.js'

export const EXECUTION_STATES = [
  'draft',
  'pending',
  'running',
  'review',
  'done',
  'blocked',
  'needs-decision',
  'failed',
  'dropped',
] as const

/** Persistent execution state stored in `**Execution:**`. */
export type ExecutionState = (typeof EXECUTION_STATES)[number]

/**
 * The six documentation domains a ticket's mandatory `**Docs domain:**` line
 * may name. A cross-domain ticket lists several, comma-separated.
 */
export const TICKET_DOCS_DOMAINS = ['runs', 'tasks', 'portfolio', 'verify', 'repos', 'client'] as const

/** One documentation domain recorded by a ticket's `**Docs domain:**` line. */
export type TicketDocsDomain = (typeof TICKET_DOCS_DOMAINS)[number]

/**
 * Parse one `**Docs domain:**` value.
 *
 * Splits on commas (ASCII or full width), semicolons, slashes and whitespace,
 * lowercases each token and keeps only the six known domains, in the order
 * written and without duplicates. An empty result means the line is missing or
 * names no legal domain; the value is never guessed from the ticket title.
 * @param value - the text after the `**Docs domain:**` marker.
 * @returns the recognized domains, possibly empty.
 */
export function parseDocsDomains(value: string): string[] {
  const domains: string[] = []
  for (const token of value.split(/[,，;；、/\s]+/u)) {
    const normalized = token.trim().toLowerCase()
    if (normalized === '') continue
    if (!(TICKET_DOCS_DOMAINS as readonly string[]).includes(normalized)) continue
    if (!domains.includes(normalized)) domains.push(normalized)
  }
  return domains
}

/**
 * The state a ticket is read as when it has no `**Execution:**` field yet.
 * A newly created ticket starts as a draft: it is not dispatchable until the
 * Domain Lead finalises it with `set_execution` (draft -> pending).
 */
export const DEFAULT_EXECUTION_STATE: ExecutionState = 'draft'

export const REPORT_STATUSES = ['done', 'blocked', 'needs-decision', 'failed'] as const

/** Report status a Worker can submit. */
export type ReportStatus = (typeof REPORT_STATUSES)[number]

/**
 * Structured human need a Worker Report can declare. The value says what a
 * person still has to do: answer a question, review/accept the result, or
 * handle a blocked/failed ticket. The Host validates the value against the
 * Report status and ticket execution state; it is never inferred from prose.
 */
export const REPORT_NEEDS = ['answer', 'review', 'blocked'] as const

/** One structured human need declared by a Worker Report. */
export type ReportNeed = (typeof REPORT_NEEDS)[number]

/**
 * Normalize a structured Report `needs` value.
 * @param value - candidate array of need kinds.
 * @returns the deduplicated needs, or a human-readable invalidity reason.
 */
export function normalizeReportNeeds(
  value: unknown,
): { ok: true; needs: ReportNeed[] } | { ok: false; reason: string } {
  if (value === undefined) return { ok: true, needs: [] }
  if (!Array.isArray(value)) {
    return { ok: false, reason: 'Report needs must be an array of answer, review, or blocked.' }
  }
  const needs: ReportNeed[] = []
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== 'string' || !(REPORT_NEEDS as readonly string[]).includes(entry)) {
      return {
        ok: false,
        reason: `Report needs[${index}] must be one of ${REPORT_NEEDS.join(', ')}; received ${JSON.stringify(entry)}.`,
      }
    }
    if (!needs.includes(entry as ReportNeed)) needs.push(entry as ReportNeed)
  }
  return { ok: true, needs }
}

function parseReportNeedsText(value: string): ReportNeed[] {
  const needs: ReportNeed[] = []
  for (const raw of value.split(/[\s,，;；]+/u)) {
    const token = raw.trim().toLowerCase()
    if (token === '' || !(REPORT_NEEDS as readonly string[]).includes(token)) continue
    if (!needs.includes(token as ReportNeed)) needs.push(token as ReportNeed)
  }
  return needs
}

/**
 * The ticket line budget: at most 60 lines.
 *
 * The comparison is strictly greater-than, so a ticket of exactly 60 lines is
 * within budget. The size is measured from the content the ticket reader
 * already has; it never triggers a second scan, a timer or a cache, and an
 * over-budget ticket stays fully schedulable.
 */
export const TICKET_LINE_BUDGET = 60

/** Measured size of one markdown text: line count and UTF-8 byte length. */
export interface TextSize {
  /**
   * Physical lines. A final newline terminates the last line instead of
   * adding an empty one, so a 60-line ticket with a trailing newline is 60.
   */
  lines: number
  /** UTF-8 byte length, so Chinese / emoji count their real bytes. */
  bytes: number
}

/**
 * One ticket that exceeds the {@link TICKET_LINE_BUDGET} budget.
 *
 * It always names the ticket number and the measured line count, plus the
 * excess, so a hygiene detail can name exactly which ticket grew and by how
 * much instead of reporting only a total.
 */
export interface TicketBudgetOverrun {
  /** Ticket number as written in the ticket file, such as `07`. */
  number: string
  /** Measured line count. */
  lines: number
  /** The line budget this ticket crossed. */
  budgetLines: number
  /** How many lines above the budget; always greater than zero. */
  excessLines: number
}

export const EXECUTIONS_HEADING = '## Executions'
export const EXECUTIONS_PLACEHOLDER = '<!-- Execution reports append below this line. -->'

/** One append-only execution report entry under `## Executions`. */
export interface ExecutionEntry {
  execution: number
  status: string
  worker: string
  time?: string
  summary?: string
  reference?: string
  artifacts?: string[]
  verification?: string[]
  unresolved?: string[]
  continuation?: string
  needs?: ReportNeed[]
  /**
   * Attribution category of a failed or rework entry. Absent or `''` means
   * unclassified: the ledger never infers a cause for it.
   */
  cause?: CauseValue
  /** Files or modules the entry touches, used for path lookup; may be empty. */
  files?: string[]
}

/** The ticket's optional explicit post-integration verification directive. */
export interface TicketVerifyDirective {
  /** True only for the explicit `**Verify:** skip` marker. */
  skip: boolean
  /** Reason written after `skip` on the same line, when given. */
  reason?: string
}

/** Parsed fields of one Task ticket. */
export interface ParsedTicket {
  heading?: string
  title: string
  whatToBuild?: string
  /** Parsed `**Docs domain:**` values, limited to the six documentation domains. */
  docsDomain?: string[]
  blockedBy: string
  triageStatus?: string
  kind?: string
  regressionOf?: string
  phenomenon?: string
  reproduction?: string
  expected?: string
  actual?: string
  originatingTask?: string
  discoverySource?: string
  execution?: string
  worker?: string
  reports?: string
  verify?: TicketVerifyDirective
  executionEntries: ExecutionEntry[]
  externals: TicketExternalReference[]
  /**
   * Measured size of the whole ticket content, taken from the text the parser
   * already holds. The ticket budget reads `lines`; multibyte text makes
   * `bytes` larger than the character count.
   */
  size: TextSize
}

/** Ticket kinds the plugin understands; an absent Kind is a normal Task. */
export const TICKET_KINDS = ['bug'] as const

/** Recognized ticket kind value. */
export type TicketKind = (typeof TICKET_KINDS)[number]

/** One resolved feature-qualified regression reference. */
export interface RegressionReference {
  feature: string
  number: string
  id: string
}

/**
 * One `**External:**` issue link recorded in a ticket head.
 *
 * The local ticket may carry several entries, one per remote repository. The
 * `platform + owner/repo + number` triple is the idempotency key for pushes.
 */
export interface TicketExternalReference {
  platform: TrackerPlatform
  ownerRepo: string
  number: string
  url: string
}

const EXTERNAL_LINE_PATTERN = /^\*\*External:\*\*\s+([A-Za-z][A-Za-z0-9_-]*):(\S+?)#(\d+)\s+(\S+)\s*$/u

function isTrackerPlatform(value: string): value is TrackerPlatform {
  return (TRACKER_PLATFORMS as readonly string[]).includes(value)
}

function validOwnerRepo(value: string): boolean {
  const segments = value.split('/')
  if (segments.length < 2) return false
  return segments.every(segment => segment !== '' && segment !== '.' && segment !== '..'
    && !/[\s#]/u.test(segment))
}

function validExternalUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Normalize and validate one external issue reference.
 * @param value - candidate reference.
 * @returns the normalized reference, or undefined when invalid.
 */
export function normalizeTicketExternalReference(
  value: TicketExternalReference,
): TicketExternalReference | undefined {
  if (!isTrackerPlatform(value.platform)) return undefined
  if (!validOwnerRepo(value.ownerRepo)) return undefined
  if (!/^\d+$/u.test(value.number)) return undefined
  if (!validExternalUrl(value.url)) return undefined
  return {
    platform: value.platform,
    ownerRepo: value.ownerRepo,
    number: normalizeNumberKey(value.number),
    url: value.url,
  }
}

/**
 * Parse one `**External:**` line.
 * @param line - one ticket line.
 * @returns the normalized reference, or undefined for any other line.
 */
export function parseExternalReferenceLine(line: string): TicketExternalReference | undefined {
  const match = EXTERNAL_LINE_PATTERN.exec(line.trim())
  if (match === null) return undefined
  const platform = (match[1] ?? '').toLocaleLowerCase()
  if (!isTrackerPlatform(platform)) return undefined
  return normalizeTicketExternalReference({
    platform,
    ownerRepo: match[2] ?? '',
    number: match[3] ?? '',
    url: match[4] ?? '',
  })
}

/**
 * Format one external link exactly as it is stored in the ticket head.
 * @param reference - normalized external reference.
 * @returns the `**External:**` line.
 */
export function formatExternalReference(reference: TicketExternalReference): string {
  return `**External:** ${reference.platform}:${reference.ownerRepo}#${reference.number} ${reference.url}`
}

/**
 * Idempotency key for one external issue reference.
 * @param reference - platform, owner/repo, and number of a recorded issue.
 * @returns a case-insensitive key used to detect duplicates.
 */
export function ticketExternalKey(
  reference: Pick<TicketExternalReference, 'platform' | 'ownerRepo' | 'number'>,
): string {
  return [
    reference.platform.toLocaleLowerCase(),
    reference.ownerRepo.toLocaleLowerCase(),
    normalizeNumberKey(reference.number),
  ].join('\u0000')
}

/**
 * Normalize a `**Kind:**` value. An absent or blank Kind stays undefined so
 * every pre-existing ticket keeps parsing as a normal Task.
 * @param value - raw Kind field value.
 * @returns the lowercase kind, or undefined.
 */
export function normalizeTicketKind(value: string | undefined): string | undefined {
  const text = value?.trim().toLowerCase()
  return text === undefined || text === '' ? undefined : text
}

/**
 * Whether a ticket is explicitly marked as a bug.
 * @param value - parsed Kind field value.
 * @returns true only for `Kind: bug`.
 */
export function isBugKind(value: string | undefined): boolean {
  return normalizeTicketKind(value) === 'bug'
}

/**
 * Whether a `**Regression of:**` value explicitly opts out of a target.
 * @param value - raw Regression of field value.
 * @returns true for the explicit "无"/none forms.
 */
export function isNoRegression(value: string | undefined): boolean {
  const text = value?.trim() ?? ''
  if (text === '') return false
  return /^(?:无|none|n\/a|—|–|-+)[.。]?$/iu.test(text)
    || /^无\s*(?:[（(][^）)]*[）)])?[.。]?$/u.test(text)
}

/**
 * Parse a `<feature>/<NN>` regression reference. A bare `<NN>` resolves
 * against the ticket's own feature.
 * @param value - raw Regression of field value.
 * @param feature - feature owning the ticket.
 * @returns the normalized reference, or undefined when the value is not a
 *   ticket id.
 */
export function parseRegressionReference(
  value: string,
  feature: string,
): RegressionReference | undefined {
  const raw = value.trim()
  const qualified = /^([^/\s]+)\/(\d+)$/u.exec(raw)
  if (qualified !== null) {
    const referencedFeature = qualified[1] ?? ''
    const number = qualified[2] ?? ''
    return { feature: referencedFeature, number, id: `${referencedFeature}/${number}` }
  }
  const numeric = /^#?(\d+)$/u.exec(raw)
  if (numeric !== null) {
    const number = numeric[1] ?? ''
    return { feature, number, id: `${feature}/${number}` }
  }
  return undefined
}

/**
 * Build the file-name slug for a new ticket title. Unicode letters and digits
 * are kept so a Chinese bug title still yields a stable file name.
 * @param title - ticket title.
 * @returns a non-empty lowercase slug.
 */
export function ticketSlug(title: string): string {
  const slug = title
    .toLocaleLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 60)
    .replace(/-+$/u, '')
  return slug === '' ? 'bug' : slug
}

/** Input for rendering one new bug ticket. */
export interface BugTicketDraft {
  number: string
  title: string
  phenomenon: string
  reproduction: string
  expected: string
  actual: string
  regressionOf: string
  originatingTask: string
  discoverySource?: string
  /** External issue this ticket was imported from, recorded in the head. */
  external?: TicketExternalReference
  /** The Domain Lead's verdict recorded for an imported bug issue. */
  verdict?: ImportedBugVerdict
}

/** The verdict recorded on an imported bug ticket. */
export interface ImportedBugVerdict {
  verdict: string
  reasoning: string
  references: string[]
}

/**
 * Render a new local bug Task ticket as a draft. The ticket carries
 * `Status: ready-for-agent` and an empty `Blocked by`, but no `**Execution:**`
 * field, so it reads as `draft` and is not dispatchable until the Domain Lead
 * finalises it with `set_execution` (`draft -> pending`).
 * @param draft - normalized bug report fields.
 * @returns the whole ticket markdown.
 */
export function renderBugTicket(draft: BugTicketDraft): string {
  return [
    `# ${draft.number}: ${draft.title}`,
    '',
    `**What to build:** Fix the reported bug: ${draft.title}`,
    '',
    '**Blocked by:** None (can start immediately)',
    '',
    '**Status:** ready-for-agent',
    '',
    '**Kind:** bug',
    `**Regression of:** ${draft.regressionOf}`,
    ...(draft.discoverySource === undefined ? [] : [`**Discovery source:** ${draft.discoverySource}`]),
    ...(draft.external === undefined ? [] : [formatExternalReference(draft.external)]),
    '',
    '## Bug report',
    '',
    `**Phenomenon:** ${draft.phenomenon}`,
    `**Reproduction:** ${draft.reproduction}`,
    `**Expected:** ${draft.expected}`,
    `**Actual:** ${draft.actual}`,
    `**Originating Task:** ${draft.originatingTask}`,
    '',
    ...(draft.verdict === undefined ? [] : [
      '## Import verdict',
      '',
      `**Verdict:** ${draft.verdict.verdict}`,
      `**Reasoning:** ${draft.verdict.reasoning}`,
      '**References:**',
      ...draft.verdict.references.map(reference => `- ${reference}`),
      '',
    ]),
    '- [ ] Reproduce the reported phenomenon.',
    '- [ ] Fix the root cause within the fix Task scope.',
    '- [ ] Verify the fix with the reproduction steps and record the result.',
    '',
  ].join('\n')
}

function similarityTokens(text: string): Set<string> {
  const normalized = text.toLocaleLowerCase()
  const tokens = new Set<string>()
  for (const word of normalized.match(/[a-z0-9]+/gu) ?? []) {
    if (word.length > 1) tokens.add(word)
  }
  const han = normalized.replace(/[^\p{Script=Han}]/gu, '')
  for (let index = 0; index < han.length - 1; index += 1) {
    tokens.add(han.slice(index, index + 2))
  }
  if (han.length === 1) tokens.add(han)
  return tokens
}

/**
 * Token Jaccard similarity used for near-duplicate bug hints. ASCII words and
 * Chinese character bigrams are compared so both languages work without an
 * external search dependency.
 * @param left - one text block.
 * @param right - the other text block.
 * @returns 0..1 similarity.
 */
export function bugTextSimilarity(left: string, right: string): number {
  const first = similarityTokens(left)
  const second = similarityTokens(right)
  if (first.size === 0 || second.size === 0) return 0
  let intersection = 0
  for (const token of first) {
    if (second.has(token)) intersection += 1
  }
  return intersection / (first.size + second.size - intersection)
}

interface DocumentLines {
  newline: string
  trailingNewline: boolean
  lines: string[]
}

function splitDocument(content: string): DocumentLines {
  const newline = content.includes('\r\n') ? '\r\n' : '\n'
  const trailingNewline = /(?:\r?\n)$/u.test(content)
  const lines = content.split(/\r?\n/u)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return { newline, trailingNewline, lines }
}

function joinDocument(document: DocumentLines): string {
  if (document.lines.length === 0) return ''
  return `${document.lines.join(document.newline)}${document.trailingNewline ? document.newline : ''}`
}

function sizeOf(document: DocumentLines, content: string): TextSize {
  return { lines: document.lines.length, bytes: Buffer.byteLength(content, 'utf8') }
}

/**
 * Measure one markdown text for the documentation size budget.
 *
 * Lines follow the document's own split: a trailing newline terminates the
 * last line instead of adding an empty one. Bytes are the UTF-8 byte length,
 * so a Chinese or emoji character counts as several bytes, not one.
 * @param content - the whole markdown text.
 * @returns its line and byte counts.
 */
export function measureTextSize(content: string): TextSize {
  return sizeOf(splitDocument(content), content)
}

/**
 * Flag one ticket that exceeds the {@link TICKET_LINE_BUDGET} line budget.
 *
 * The boundary is strict: 60 lines is within budget and 61 is flagged. The
 * measurement is pure and cheap (one pass over content the caller already
 * read), and an over-budget ticket never changes scheduling.
 * @param number - ticket number as written in the ticket file.
 * @param content - whole ticket markdown.
 * @returns the overrun facts, or undefined when the ticket is within budget.
 */
export function ticketBudgetOverrun(
  number: string,
  content: string,
): TicketBudgetOverrun | undefined {
  const { lines } = measureTextSize(content)
  if (lines <= TICKET_LINE_BUDGET) return undefined
  return {
    number,
    lines,
    budgetLines: TICKET_LINE_BUDGET,
    excessLines: lines - TICKET_LINE_BUDGET,
  }
}

function normalizeNumberKey(number: string): string {
  return number.replace(/^0+(?=\d)/u, '')
}

/**
 * Derive a human title from a heading, falling back to the file slug.
 * @param heading - ticket heading without the leading `# `.
 * @param fileName - ticket file name, when known.
 * @returns the title used by `Blocked by` unique-title resolution.
 */
export function titleFromHeading(heading: string | undefined, fileName?: string): string {
  if (heading !== undefined) {
    const stripped = heading.replace(/^\d+\s*[:：.\-—)]\s*/u, '').trim()
    if (stripped !== '') return stripped
  }
  if (fileName !== undefined) {
    return fileName.replace(/\.md$/u, '').replace(/^\d+-/u, '').replace(/-/gu, ' ').trim()
  }
  return ''
}

function parseExecutions(lines: string[]): ExecutionEntry[] {
  const headingIndex = lines.findIndex(line => /^## Executions\s*$/u.test(line))
  if (headingIndex === -1) return []
  let end = lines.length
  for (let index = headingIndex + 1; index < lines.length; index += 1) {
    if (/^## /u.test(lines[index] ?? '')) {
      end = index
      break
    }
  }
  const entries: ExecutionEntry[] = []
  let current: ExecutionEntry | undefined
  let listField: 'artifacts' | 'verification' | 'unresolved' | 'files' | undefined
  for (let index = headingIndex + 1; index < end; index += 1) {
    const line = lines[index] ?? ''
    const heading = /^### Execution (\d+)\s*$/u.exec(line)
    if (heading !== null) {
      if (current !== undefined) entries.push(current)
      current = { execution: Number(heading[1]), status: '', worker: '' }
      listField = undefined
      continue
    }
    if (current === undefined) continue
    const field = /^- \*\*(Status|Worker|Time|Summary|Reference|Needs|Cause|Files|Artifacts|Verification|Unresolved|Continuation):\*\*\s*(.*)$/u.exec(line)
    if (field !== null) {
      listField = undefined
      const value = field[2] ?? ''
      const trimmed = value.trim()
      const listValue = trimmed === '' || /^\(none\)$/iu.test(trimmed) ? [] : [trimmed]
      switch (field[1]) {
        case 'Status': current.status = value; break
        case 'Worker': current.worker = value; break
        case 'Time': current.time = value; break
        case 'Summary': current.summary = value; break
        case 'Reference': current.reference = value; break
        case 'Needs': {
          const needs = parseReportNeedsText(value)
          if (needs.length > 0) current.needs = needs
          break
        }
        case 'Artifacts':
          current.artifacts = listValue
          if (trimmed === '') listField = 'artifacts'
          break
        case 'Verification':
          current.verification = listValue
          if (trimmed === '') listField = 'verification'
          break
        case 'Unresolved':
          current.unresolved = listValue
          if (trimmed === '') listField = 'unresolved'
          break
        case 'Cause': current.cause = readCause(trimmed); break
        case 'Files':
          current.files = listValue
          if (trimmed === '') listField = 'files'
          break
        case 'Continuation': current.continuation = value; break
      }
      continue
    }
    if (listField !== undefined) {
      const item = /^\s{2,}-\s+(.*)$/u.exec(line)
      if (item !== null) {
        current[listField]?.push((item[1] ?? '').trim())
        continue
      }
      if (line.trim() !== '') listField = undefined
    }
  }
  if (current !== undefined) entries.push(current)
  return entries
}

/**
 * Parse one `**Verify:** ...` ticket line. Only the explicit `skip` directive
 * is meaningful: everything after the word `skip` is the reason the ticket
 * must state. Other values (including `**Verify:** yes`) leave the default
 * (run) behavior untouched.
 * @param line - one ticket line.
 * @returns the directive, or undefined when the line is not a skip marker.
 */
export function parseVerifyDirectiveLine(line: string): TicketVerifyDirective | undefined {
  const field = /^\*\*Verify:\*\*\s*(.*?)\s*$/u.exec(line.trim())
  if (field === null) return undefined
  const value = (field[1] ?? '').replace(/^`+|`+$/gu, '').trim()
  const marker = /^skip\b/iu.exec(value)
  if (marker === null) return undefined
  const reason = value
    .slice(marker[0].length)
    .replace(/^[\s—–\-:：,，.。]+/u, '')
    .trim()
  return { skip: true, ...(reason === '' ? {} : { reason }) }
}

/**
 * Parse one Task ticket's triage and execution fields.
 * @param content - whole ticket markdown.
 * @param fileName - ticket file name used for the fallback title.
 * @returns parsed ticket fields and execution entries.
 */
export function parseTicketContent(content: string, fileName?: string): ParsedTicket {
  const document = splitDocument(content)
  let heading: string | undefined
  let whatToBuild: string | undefined
  let docsDomain: string[] | undefined
  let blockedBy = ''
  let triageStatus: string | undefined
  let kind: string | undefined
  let regressionOf: string | undefined
  let phenomenon: string | undefined
  let reproduction: string | undefined
  let expected: string | undefined
  let actual: string | undefined
  let originatingTask: string | undefined
  let discoverySource: string | undefined
  let execution: string | undefined
  let worker: string | undefined
  let reports: string | undefined
  let verify: TicketVerifyDirective | undefined
  const externals: TicketExternalReference[] = []
  let inHead = true
  let inExecutions = false
  for (const [lineIndex, line] of document.lines.entries()) {
    if (/^## Executions\s*$/u.test(line)) inExecutions = true
    if (!inExecutions && verify === undefined) {
      const directive = parseVerifyDirectiveLine(line)
      if (directive !== undefined) {
        if (directive.reason === undefined) {
          for (let look = lineIndex + 1; look < Math.min(document.lines.length, lineIndex + 5); look += 1) {
            const candidate = document.lines[look] ?? ''
            if (candidate.trim() === '') continue
            const reason = /^(?:\*\*(?:Verify\s+)?reason:\*\*|(?:skip\s+)?reason[:：]|(?:跳过)?原因[:：])\s*(.+)$/iu.exec(candidate.trim())
            if (reason !== null) {
              const text = (reason[1] ?? '').trim()
              if (text !== '') verify = { skip: true, reason: text }
              break
            }
            if (/^\*\*[^*\n]+:\*\*/u.test(candidate)) break
          }
        }
        if (verify === undefined) verify = directive
      }
    }
    if (/^## /u.test(line)) inHead = false
    if (inHead) {
      const external = parseExternalReferenceLine(line)
      if (external !== undefined) {
        externals.push(external)
        continue
      }
    }
    if (heading === undefined) {
      const titleMatch = /^#\s+(.+?)\s*$/u.exec(line)
      if (titleMatch !== null) {
        heading = titleMatch[1]
        continue
      }
    }
    const fieldMatch = /^\*\*(What to build|Docs domain|Blocked by|Status|Kind|Regression of|Phenomenon|Reproduction|Expected|Actual|Originating Task|Discovery source|Execution|Worker|Reports):\*\*\s*(.*)$/u.exec(line)
    if (fieldMatch === null) continue
    const key = fieldMatch[1]
    const value = (fieldMatch[2] ?? '').trim()
    switch (key) {
      case 'What to build': if (whatToBuild === undefined) whatToBuild = value; break
      case 'Docs domain':
        if (docsDomain === undefined) docsDomain = parseDocsDomains(value)
        break
      case 'Blocked by': if (blockedBy === '') blockedBy = value; break
      case 'Status': if (triageStatus === undefined && value !== '') triageStatus = value; break
      case 'Kind': if (kind === undefined && value !== '') kind = value; break
      case 'Regression of': if (regressionOf === undefined && value !== '') regressionOf = value; break
      case 'Phenomenon': if (phenomenon === undefined && value !== '') phenomenon = value; break
      case 'Reproduction': if (reproduction === undefined && value !== '') reproduction = value; break
      case 'Expected': if (expected === undefined && value !== '') expected = value; break
      case 'Actual': if (actual === undefined && value !== '') actual = value; break
      case 'Originating Task': if (originatingTask === undefined && value !== '') originatingTask = value; break
      case 'Discovery source': if (discoverySource === undefined && value !== '') discoverySource = value; break
      case 'Execution': if (execution === undefined && value !== '') execution = value; break
      case 'Worker': if (worker === undefined && value !== '') worker = value; break
      case 'Reports': if (reports === undefined && value !== '') reports = value; break
    }
  }
  return {
    ...(heading === undefined ? {} : { heading }),
    title: titleFromHeading(heading, fileName),
    ...(whatToBuild === undefined ? {} : { whatToBuild }),
    ...(docsDomain === undefined ? {} : { docsDomain }),
    blockedBy,
    ...(triageStatus === undefined ? {} : { triageStatus }),
    ...(kind === undefined ? {} : { kind }),
    ...(regressionOf === undefined ? {} : { regressionOf }),
    ...(phenomenon === undefined ? {} : { phenomenon }),
    ...(reproduction === undefined ? {} : { reproduction }),
    ...(expected === undefined ? {} : { expected }),
    ...(actual === undefined ? {} : { actual }),
    ...(originatingTask === undefined ? {} : { originatingTask }),
    ...(discoverySource === undefined ? {} : { discoverySource }),
    ...(execution === undefined ? {} : { execution }),
    ...(worker === undefined ? {} : { worker }),
    ...(reports === undefined ? {} : { reports }),
    ...(verify === undefined ? {} : { verify }),
    executionEntries: parseExecutions(document.lines),
    externals,
    size: sizeOf(document, content),
  }
}

/**
 * Insert or replace one `**External:**` line in the ticket head. Other content
 * is preserved byte-for-byte, and repeating the same triple/title/url is
 * idempotent.
 * @param content - current ticket markdown.
 * @param reference - normalized external reference to record.
 * @returns updated content and whether anything changed.
 */
export function upsertExternalReference(
  content: string,
  reference: TicketExternalReference,
): { content: string; changed: boolean } {
  const normalized = normalizeTicketExternalReference(reference)
  if (normalized === undefined) {
    throw new TypeError('External reference must name a supported platform, owner/repo, number, and http(s) URL.')
  }
  const document = splitDocument(content)
  const formatted = formatExternalReference(normalized)
  const key = ticketExternalKey(normalized)
  for (let index = 0; index < document.lines.length; index += 1) {
    const existing = parseExternalReferenceLine(document.lines[index] ?? '')
    if (existing === undefined || ticketExternalKey(existing) !== key) continue
    if (document.lines[index] === formatted) return { content, changed: false }
    document.lines[index] = formatted
    return { content: joinDocument(document), changed: true }
  }
  let headEnd = document.lines.findIndex(line => /^## /u.test(line))
  if (headEnd === -1) headEnd = document.lines.length
  let lastField = -1
  for (let index = 0; index < headEnd; index += 1) {
    if (/^\*\*[^*\n]+:\*\*/u.test(document.lines[index] ?? '')) lastField = index
  }
  let at = lastField === -1 ? 1 : lastField + 1
  if (at > document.lines.length) at = document.lines.length
  if (at > 0 && document.lines[at - 1] !== '') {
    document.lines.splice(at, 0, '')
    at += 1
  }
  document.lines.splice(at, 0, formatted)
  if (document.lines[at + 1] !== undefined && document.lines[at + 1] !== '') {
    document.lines.splice(at + 1, 0, '')
  }
  return { content: joinDocument(document), changed: true }
}

const RELATED_FIELDS = ['Execution', 'Worker', 'Reports'] as const

function relatedFieldPattern(field: string): RegExp {
  return new RegExp(`^\\*\\*${field}:\\*\\*\\s*(.*)$`, 'u')
}

function isRelatedFieldLine(line: string): boolean {
  return RELATED_FIELDS.some(field => relatedFieldPattern(field).test(line))
}

function relatedFieldName(line: string): (typeof RELATED_FIELDS)[number] | undefined {
  return RELATED_FIELDS.find(field => relatedFieldPattern(field).test(line))
}

function insertExecutionBlock(lines: string[], fields: Record<(typeof RELATED_FIELDS)[number], string>): void {
  const fieldLines = [
    `**Execution:** ${fields.Execution}`,
    `**Worker:** ${fields.Worker}`,
    `**Reports:** ${fields.Reports}`,
  ]
  let anchor = lines.findIndex(line => /^\*\*Status:\*\*/u.test(line))
  if (anchor === -1) anchor = lines.findIndex(line => /^\*\*Blocked by:\*\*/u.test(line))
  if (anchor === -1) anchor = lines.findIndex(line => /^\*\*What to build:\*\*/u.test(line))
  if (anchor === -1) anchor = lines.findIndex(line => /^#\s+/u.test(line))
  if (anchor === -1) {
    lines.unshift(...fieldLines, '')
    return
  }
  let at = anchor + 1
  if (lines[at] !== '') lines.splice(at, 0, '')
  at = anchor + 2
  lines.splice(at, 0, ...fieldLines)
  const after = at + fieldLines.length
  if (lines[after] !== undefined && lines[after] !== '') lines.splice(after, 0, '')
}

function upsertExecutionFields(
  lines: string[],
  fields: Record<(typeof RELATED_FIELDS)[number], string>,
): void {
  const seen = new Set<(typeof RELATED_FIELDS)[number]>()
  for (let index = 0; index < lines.length;) {
    const name = relatedFieldName(lines[index] ?? '')
    if (name === undefined) {
      index += 1
      continue
    }
    if (seen.has(name)) {
      lines.splice(index, 1)
      continue
    }
    seen.add(name)
    lines[index] = `**${name}:** ${fields[name]}`
    index += 1
  }
  const missing = RELATED_FIELDS.filter(field => !seen.has(field))
  if (missing.length === 0) return
  let lastRelated = -1
  for (let index = 0; index < lines.length; index += 1) {
    if (isRelatedFieldLine(lines[index] ?? '')) lastRelated = index
  }
  if (lastRelated !== -1) {
    lines.splice(lastRelated + 1, 0, ...missing.map(field => `**${field}:** ${fields[field]}`))
    return
  }
  insertExecutionBlock(lines, fields)
}

function ensureExecutionsSection(lines: string[]): void {
  if (lines.some(line => /^## Executions\s*$/u.test(line))) return
  if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('')
  lines.push(EXECUTIONS_HEADING, '', EXECUTIONS_PLACEHOLDER)
}

/**
 * Write the plugin-owned execution fields in place and reserve the
 * `## Executions` section. Triage fields and all other content stay byte-for-byte
 * unchanged except for line placement of the execution fields themselves.
 * @param content - current ticket markdown.
 * @param values - execution state, Worker, and Reports summary field values.
 * @returns updated ticket markdown.
 */
export function writeExecutionState(
  content: string,
  values: { execution: string; worker: string; reports: string },
): string {
  const document = splitDocument(content)
  upsertExecutionFields(document.lines, {
    Execution: values.execution,
    Worker: values.worker,
    Reports: values.reports,
  })
  ensureExecutionsSection(document.lines)
  return joinDocument(document)
}

function appendExecutionEntryBlock(lines: string[], entry: ExecutionEntry): void {
  const headingIndex = lines.findIndex(line => /^## Executions\s*$/u.test(line))
  if (headingIndex === -1) return
  let end = lines.length
  for (let index = headingIndex + 1; index < lines.length; index += 1) {
    if (/^## /u.test(lines[index] ?? '')) {
      end = index
      break
    }
  }
  let at = end
  while (at > headingIndex + 1 && lines[at - 1] === '') at -= 1
  const block = [
    '',
    `### Execution ${entry.execution}`,
    '',
    `- **Status:** ${entry.status}`,
    `- **Worker:** ${entry.worker}`,
    ...(entry.time === undefined ? [] : [`- **Time:** ${entry.time}`]),
    ...(entry.summary === undefined ? [] : [`- **Summary:** ${entry.summary}`]),
    ...(entry.reference === undefined ? [] : [`- **Reference:** ${entry.reference}`]),
    ...(entry.needs === undefined ? [] : [`- **Needs:** ${entry.needs.join(', ')}`]),
    ...(entry.cause === undefined || entry.cause === '' ? [] : [`- **Cause:** ${entry.cause}`]),
    ...reportListLines('Files', entry.files),
    ...reportListLines('Artifacts', entry.artifacts),
    ...reportListLines('Verification', entry.verification),
    ...reportListLines('Unresolved', entry.unresolved),
    ...(entry.continuation === undefined ? [] : [`- **Continuation:** ${entry.continuation}`]),
  ]
  lines.splice(at, 0, ...block)
}

function reportListLines(label: string, values: string[] | undefined): string[] {
  if (values === undefined) return []
  if (values.length === 0) return [`- **${label}:** (none)`]
  return [`- **${label}:**`, ...values.map(item => `  - ${item}`)]
}

function reportIdentity(entry: {
  status: string
  worker: string
  summary?: string
  reference?: string
  artifacts?: string[]
  verification?: string[]
  unresolved?: string[]
  continuation?: string
  needs?: ReportNeed[]
  cause?: CauseValue
  files?: readonly string[]
}): string {
  return [
    entry.status,
    entry.worker,
    entry.summary ?? '',
    entry.reference ?? '',
    JSON.stringify(entry.artifacts ?? null),
    JSON.stringify(entry.verification ?? null),
    JSON.stringify(entry.unresolved ?? null),
    entry.continuation ?? '',
    JSON.stringify(entry.needs ?? null),
    entry.cause ?? '',
    JSON.stringify(entry.files ?? null),
  ].join('\u0000')
}

function singleLine(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const cleaned = value.replace(/\s*\r?\n\s*/gu, ' ').trim()
  return cleaned === '' ? undefined : cleaned
}

function singleLineList(values: string[] | undefined): string[] | undefined {
  if (values === undefined) return undefined
  return values
    .map(item => singleLine(item))
    .filter((item): item is string => item !== undefined)
}

/** One execution entry draft before its execution number and timestamp are assigned. */
type ExecutionEntryDraft = Omit<ExecutionEntry, 'execution' | 'time'>

/**
 * Append one entry under `## Executions` and refresh the `**Reports:**`
 * summary. Repeating an identical entry is idempotent and returns the existing
 * entry without changing the ticket.
 * @param content - current ticket markdown.
 * @param candidate - entry fields other than its execution number and time.
 * @param time - timestamp recorded on a newly appended entry.
 * @param options - `reuseIdentical: false` always appends a new entry, even when
 *   an earlier entry has the same fields (used by human answers, where the same
 *   text can legitimately answer two separate needs-decision rounds).
 * @returns updated content, the execution entry, and the Reports summary.
 */
function appendExecutionEntry(
  content: string,
  candidate: ExecutionEntryDraft,
  time: string,
  options: { reuseIdentical?: boolean } = {},
): { content: string; entry: ExecutionEntry; changed: boolean; reports: string } {
  const parsed = parseTicketContent(content)
  const entries = [...parsed.executionEntries]
  let entry = options.reuseIdentical === false
    ? undefined
    : entries.find(existing => reportIdentity(existing) === reportIdentity(candidate))
  let appended = false
  if (entry === undefined) {
    const nextExecution = entries.reduce((max, existing) => Math.max(max, existing.execution), 0) + 1
    entry = {
      execution: nextExecution,
      status: candidate.status,
      worker: candidate.worker,
      time,
      ...(candidate.summary === undefined ? {} : { summary: candidate.summary }),
      ...(candidate.reference === undefined ? {} : { reference: candidate.reference }),
      ...(candidate.artifacts === undefined ? {} : { artifacts: candidate.artifacts }),
      ...(candidate.verification === undefined ? {} : { verification: candidate.verification }),
      ...(candidate.unresolved === undefined ? {} : { unresolved: candidate.unresolved }),
      ...(candidate.continuation === undefined ? {} : { continuation: candidate.continuation }),
      ...(candidate.needs === undefined ? {} : { needs: candidate.needs }),
      ...(candidate.cause === undefined ? {} : { cause: candidate.cause }),
      ...(candidate.files === undefined ? {} : { files: candidate.files }),
    }
    entries.push(entry)
    appended = true
  }
  const reports = entries.length === 0
    ? 'none'
    : [...entries]
      .sort((left, right) => left.execution - right.execution)
      .map(existing => `${existing.execution}:${existing.status || 'unknown'}`)
      .join('; ')
  const document = splitDocument(content)
  upsertExecutionFields(document.lines, {
    Execution: parsed.execution ?? DEFAULT_EXECUTION_STATE,
    Worker: parsed.worker ?? 'none',
    Reports: reports,
  })
  ensureExecutionsSection(document.lines)
  if (appended) appendExecutionEntryBlock(document.lines, entry)
  const output = joinDocument(document)
  return { content: output, entry, changed: output !== content, reports }
}

/**
 * Append a Report under `## Executions` and update the
 * `**Reports:**` summary field. Repeating an identical Report is idempotent and
 * returns the existing execution entry without changing the ticket.
 * @param content - current ticket markdown.
 * @param values - Worker Report fields plus the timestamp to record.
 * @returns updated content, the execution entry (new or existing), and the Reports summary.
 */
export function appendExecutionReport(
  content: string,
  values: {
    status: string
    worker: string
    summary?: string
    reference?: string
    artifacts?: string[]
    verification?: string[]
    unresolved?: string[]
    continuation?: string
    needs?: ReportNeed[]
    cause?: CauseValue
    files?: string[]
    time: string
  },
): { content: string; entry: ExecutionEntry; changed: boolean; reports: string } {
  const artifacts = singleLineList(values.artifacts)
  const verification = singleLineList(values.verification)
  const unresolved = singleLineList(values.unresolved)
  const continuation = singleLine(values.continuation)
  const normalizedNeeds = normalizeReportNeeds(values.needs)
  if (!normalizedNeeds.ok) throw new TypeError(normalizedNeeds.reason)
  return appendExecutionEntry(content, {
    status: values.status,
    worker: values.worker,
    summary: singleLine(values.summary),
    reference: singleLine(values.reference),
    ...(artifacts === undefined ? {} : { artifacts }),
    ...(verification === undefined ? {} : { verification }),
    ...(unresolved === undefined ? {} : { unresolved }),
    ...(continuation === undefined ? {} : { continuation }),
    ...(normalizedNeeds.needs.length === 0 ? {} : { needs: normalizedNeeds.needs }),
    ...(values.cause === undefined ? {} : { cause: values.cause }),
    ...(values.files === undefined ? {} : { files: singleLineList(values.files) }),
  }, values.time)
}

/**
 * Status recorded for the human answer that reopens a `needs-decision` Task.
 * The entry names a person, not a Worker Report, so stage derivation keeps
 * reading the latest Worker Report while the `Execution` field decides
 * readiness.
 */
export const ANSWER_EXECUTION_STATUS = 'answered'

/**
 * Append the human answer that reopens a `needs-decision` Task to
 * `## Executions`. The entry carries `Status: answered`, `Worker: none`, the
 * answer as `Summary`, and an optional `Reference`. Every earlier entry stays
 * untouched; the caller flips the execution field back to `pending`.
 * @param content - current ticket markdown.
 * @param values - the human answer, an optional reference, and the timestamp.
 * @returns updated content, the new or existing entry, and the Reports summary.
 */
export function appendExecutionAnswer(
  content: string,
  values: { answer: string; reference?: string; time: string },
): { content: string; entry: ExecutionEntry; changed: boolean; reports: string } {
  const answer = singleLine(values.answer)
  if (answer === undefined) {
    throw new TypeError('A human answer must be non-empty to reopen a needs-decision Task.')
  }
  const reference = singleLine(values.reference)
  return appendExecutionEntry(content, {
    status: ANSWER_EXECUTION_STATUS,
    worker: 'none',
    summary: answer,
    ...(reference === undefined ? {} : { reference }),
  }, values.time, { reuseIdentical: false })
}

/** Target states a human resolution of a blocked Task may record. */
export const RESOLUTION_DISPOSITIONS = ['done', 'needs-decision'] as const

/** One human-resolution disposition for a blocked Task. */
export type ResolutionDisposition = (typeof RESOLUTION_DISPOSITIONS)[number]

/**
 * Append the human resolution of a `blocked` Task to `## Executions`.
 *
 * The entry names no Worker (`Worker: none`), records what the person did as
 * `Summary`, and records the merge commit / verification output as
 * `Verification` evidence. A `done` disposition also carries the
 * `reference: integration:<taskId>` marker that the integration-completeness
 * gates (`isIntegrated`) read, so a hand-merged and hand-verified Task counts
 * as integrated without fabricating a Worker or an integration run. A
 * resolution is a human event and is always appended, never deduplicated, so
 * two resolution rounds with the same wording both stay in history. Every
 * earlier entry stays untouched; the caller moves the execution field to the
 * disposition.
 * @param content - current ticket markdown.
 * @param values - disposition, resolution note, evidence, task id, and timestamp.
 * @returns updated content, the new or existing entry, and the Reports summary.
 */
export function appendExecutionResolution(
  content: string,
  values: {
    disposition: ResolutionDisposition
    resolution: string
    evidence: string
    taskId: string
    time: string
  },
): { content: string; entry: ExecutionEntry; changed: boolean; reports: string } {
  const resolution = singleLine(values.resolution)
  if (resolution === undefined) {
    throw new TypeError('A human resolution must be non-empty to resolve a blocked Task.')
  }
  const evidence = singleLine(values.evidence)
  if (evidence === undefined) {
    throw new TypeError('A human resolution must record non-empty evidence to resolve a blocked Task.')
  }
  return appendExecutionEntry(content, {
    status: values.disposition,
    worker: 'none',
    summary: resolution,
    ...(values.disposition === 'done' ? { reference: `integration:${values.taskId}` } : {}),
    verification: [evidence],
  }, values.time, { reuseIdentical: false })
}

/**
 * Execution `Status` of the readable record `superagent_task cancel` appends to
 * the ticket the human decided not to build. `dropped` is a terminal execution
 * state: unlike a Worker `failed`/`blocked` Report it is a person's decision,
 * not a fault, and nothing may schedule or reopen the ticket.
 */
export const DROPPED_EXECUTION_STATUS = 'dropped'

/** Prefix of the Execution `Reference` a cancellation entry writes. */
export const CANCEL_REFERENCE_PREFIX = 'cancel:'

/**
 * Prefix of the Execution `Reference` a cascade writes on a dependent ticket
 * that can never run because a prerequisite was dropped. It is the machine
 * marker `TaskView.blockedCause: 'prerequisite-dropped'` is derived from.
 */
export const PREREQUISITE_DROPPED_REFERENCE_PREFIX = 'prerequisite-dropped:'

/**
 * Append the human cancellation of one Task to `## Executions`.
 *
 * The entry names no Worker (`Worker: none`), records the human's reason as
 * `Summary`, and carries `Reference: cancel:<taskId>`. The caller flips
 * `**Execution:**` to `dropped`, which is terminal. A cancellation is a human
 * event and is always appended, never deduplicated.
 * @param content - current ticket markdown.
 * @param values - the reason, the feature-qualified task id, and the timestamp.
 * @returns updated content, the new entry, and the Reports summary.
 */
export function appendExecutionCancellation(
  content: string,
  values: { reason: string; taskId: string; time: string },
): { content: string; entry: ExecutionEntry; changed: boolean; reports: string } {
  const reason = singleLine(values.reason)
  if (reason === undefined) {
    throw new TypeError('A cancellation must record a non-empty reason.')
  }
  return appendExecutionEntry(content, {
    status: DROPPED_EXECUTION_STATUS,
    worker: 'none',
    summary: reason,
    reference: `${CANCEL_REFERENCE_PREFIX}${values.taskId}`,
  }, values.time, { reuseIdentical: false })
}

/**
 * Append the cascade entry that blocks one dependent because a prerequisite was
 * dropped. The ticket moves to `blocked` with
 * `blockedCause: prerequisite-dropped`: its prerequisite can never finish, so
 * it must be redefined or cancelled by the Domain Lead, never left waiting.
 * @param content - current ticket markdown.
 * @param values - the cancelled root prerequisite, the direct edge that carried
 *   the invalidation, the cancellation reason, and the timestamp.
 * @returns updated content, the new entry, and the Reports summary.
 */
export function appendExecutionPrerequisiteDropped(
  content: string,
  values: {
    cancelledTaskId: string
    viaTaskId: string
    reason: string
    time: string
  },
): { content: string; entry: ExecutionEntry; changed: boolean; reports: string } {
  const reason = singleLine(values.reason) ?? 'the prerequisite ticket was cancelled'
  const relation = values.viaTaskId === values.cancelledTaskId
    ? `Prerequisite ${values.cancelledTaskId} was cancelled`
    : `Prerequisite ${values.cancelledTaskId} was cancelled through ${values.viaTaskId}`
  return appendExecutionEntry(content, {
    status: 'blocked',
    worker: 'none',
    summary: `${relation} (dropped): ${reason}`,
    reference: `${PREREQUISITE_DROPPED_REFERENCE_PREFIX}${values.cancelledTaskId}`,
  }, values.time, { reuseIdentical: false })
}

/** Result of parsing one ticket's `**写范围：**` / `**Write scope:**` field. */
export interface TicketWriteScopeParse {
  /** Normalized repo-relative paths in file order; empty when the parse failed. */
  paths: string[]
  /**
   * Why the field could not be parsed cleanly. The write scope no longer
   * participates in scheduling; description and review consumers may surface
   * the warning, but it never blocks a ticket.
   */
  warning?: string
}

/**
 * Normalize one write-scope path, or undefined when it cannot be trusted.
 *
 * Backslashes become slashes and a leading `./` is dropped. Absolute, parent
 * traversing, whitespace-carrying and glob-shaped tokens are rejected: the
 * comparison must never guess a path it cannot compare exactly.
 * @param raw - one backticked token (or comma-separated piece).
 * @returns the normalized repo-relative path, or undefined.
 */
function normalizeWriteScopePath(raw: string): string | undefined {
  let value = raw.trim().replace(/\\/gu, '/')
  if (value === '' || /[\s\0]/u.test(value)) return undefined
  if (value.startsWith('/') || value.startsWith('~') || /^[A-Za-z]:\//u.test(value)) return undefined
  if (value.includes('://') || /[*?[\]{}]/u.test(value)) return undefined
  while (value.startsWith('./')) value = value.slice(2)
  value = value.replace(/\/{2,}/gu, '/')
  if (value === '' || value === '.' || value.split('/').includes('..')) return undefined
  return value
}

/**
 * Parse the `**写范围：**` / `**Write scope:**` paths a ticket declares.
 *
 * Paths live inside backticks and may be separated by `,` / `、` (also inside
 * one code span). The one-line field is read as the ticket states it; every
 * token must be a clean repo-relative path, otherwise the whole parse fails.
 * A missing field, an empty field and a malformed token all yield no paths and
 * a warning. Scheduling no longer reads this field, so the warning never
 * blocks a ticket; the parsed paths remain available for description/review.
 * @param content - the whole ticket file text.
 * @returns the parsed paths, or the warning describing why parsing failed.
 */
export function parseTicketWriteScope(content: string): TicketWriteScopeParse {
  const tokens: string[] = []
  let found = false
  for (const line of content.split(/\r?\n/u)) {
    const trimmed = line.trim()
    const match = /^\*\*(?:写范围|Write scope)\s*[:：]?\s*\*\*(.*)$/u.exec(trimmed)
      ?? /^\*\*(?:写范围|Write scope)\*\*\s*[:：]?\s*(.*)$/u.exec(trimmed)
    if (match === null) continue
    found = true
    const tokenPattern = /`([^`\n]+)`/gu
    let token: RegExpExecArray | null
    while ((token = tokenPattern.exec(match[1] ?? '')) !== null) {
      for (const piece of (token[1] ?? '').split(/[,，、]/u)) {
        const trimmedPiece = piece.trim()
        if (trimmedPiece !== '') tokens.push(trimmedPiece)
      }
    }
  }
  if (!found) {
    return { paths: [], warning: 'the ticket has no **写范围：** / **Write scope:** field' }
  }
  if (tokens.length === 0) {
    return { paths: [], warning: 'the **写范围：** / **Write scope:** field has no backticked path' }
  }
  const paths: string[] = []
  for (const token of tokens) {
    const normalized = normalizeWriteScopePath(token)
    if (normalized === undefined) {
      return {
        paths: [],
        warning: `the **写范围：** path ${JSON.stringify(token)} is not a parseable repo-relative path`,
      }
    }
    if (!paths.includes(normalized)) paths.push(normalized)
  }
  return { paths }
}

/** Whether one scope path names the other: an exact file or a trailing-slash directory. */
function writeScopePathCovers(scope: string, path: string): boolean {
  if (scope === path) return true
  return scope.endsWith('/') && path.startsWith(scope)
}

/**
 * The first file two parsed write scopes intersect on, or undefined.
 *
 * Comparison is exact after normalization; a scope ending in `/` is a
 * directory and covers every file below it. The returned path is the more
 * specific of the two so a review can name the actual file.
 * @param left - one parsed write scope.
 * @param right - the other parsed write scope.
 * @returns the conflicting file, or undefined when the scopes are disjoint.
 */
export function writeScopeOverlapFile(
  left: readonly string[],
  right: readonly string[],
): string | undefined {
  for (const first of left) {
    for (const second of right) {
      if (writeScopePathCovers(first, second)) return second
      if (writeScopePathCovers(second, first)) return first
    }
  }
  return undefined
}

export { normalizeNumberKey }
