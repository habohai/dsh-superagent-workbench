/**
 * Experience-pool injection: turn the repair-request ledger into the two
 * short hints a person needs at a decision moment.
 *
 * Injection A (writing a ticket) answers "have these files / this title been
 * touched before?" with at most {@link EXPERIENCE_MATCH_LIMIT} records, ranked
 * by write-scope overlap first and title overlap second. It is read-only: a
 * miss returns an empty list and {@link renderExperienceHint} returns the empty
 * string, so the caller never prints "nothing found".
 *
 * Injection B (troubleshooting) answers "how often has this class happened,
 * and was it governed?" with one sentence that the caller appends to copy it
 * already renders (a run stop message or a blocked-ticket hint). It never
 * produces a row, a notification or a call of its own.
 *
 * This module is pure except for {@link withExperienceTimeout}; the caller owns
 * the ledger read, the warning sink and the language. No clock is read here:
 * relative ordering uses the stored `createdAt` strings.
 */

import {
  isRepairCause,
  normalizeCausePath,
  readCause,
  readCauseFiles,
} from './cause-attribution.js'
import type { RepairCause } from './cause-attribution.js'
import type { RepairRequest } from './repair-requests.js'

/** Maximum number of history entries injection A may return. */
export const EXPERIENCE_MATCH_LIMIT = 3

/** Default budget for the best-effort ledger read; a timeout never fails a write. */
export const EXPERIENCE_TIMEOUT_MS = 250

/** Minimum title similarity for a title-only match. */
export const EXPERIENCE_TITLE_THRESHOLD = 0.2

/** Longest one-line conclusion injection A renders. */
export const EXPERIENCE_CONCLUSION_LIMIT = 160

/** Languages the injected copy covers. */
export type ExperienceLanguage = 'zh' | 'en'

/** One historical experience, reduced to what the injections render. */
export interface ExperienceRecord {
  /** Stable repair-request id, also the dedupe key. */
  id: string
  /** Ticket or request id the record names (`<feature>/<NN>`). */
  task: string
  /** What was observed, one line. */
  phenomenon: string
  /** One-line conclusion: resolution, then suggestion, then phenomenon. */
  conclusion: string
  /** Attribution category; `''` means unclassified. */
  cause: RepairCause | ''
  /** Files or modules involved, already normalized for lookup. */
  files: string[]
  /** Ticket id or check name this class was converted into, when governed. */
  convertedTo?: string
  /** Stored creation time, used only as a stable recency tiebreak. */
  createdAt: string
}

/** Retrieval key of injection A. */
export interface ExperienceQuery {
  /** Write-scope file paths; an empty list falls back to the title. */
  files?: readonly string[]
  /** Ticket title keywords. */
  title?: string
}

/** One ranked history entry returned by injection A. */
export interface ExperienceMatch {
  /** Stable repair-request id. */
  id: string
  /** Ticket or request id, printed next to the conclusion. */
  task: string
  /** One-line conclusion. */
  conclusion: string
  /** Attribution category when classified. */
  cause?: RepairCause
  /** Ticket id or check name this class was converted into, when governed. */
  convertedTo?: string
  /** Ranking score: write-scope hits weigh more than title similarity. */
  score: number
  /** Exact write-scope files the query and the record share. */
  fileHits: number
  /** Why this record matched ("same write scope", "similar title"). */
  reasons: string[]
}

/** Retrieval key of injection B. */
export interface ExperienceSummaryQuery {
  /** Attribution category of the current failure, when classified. */
  cause?: string
  /** Files or modules of the current failure, when known. */
  files?: readonly string[]
}

/** Counts behind one injection B sentence. */
export interface ExperienceSummary {
  /** Records of the same class (same normalized file set). */
  total: number
  /** Same-class records carrying the queried cause. */
  sameCause: number
  /** The queried cause, or `''` when unclassified. */
  cause: RepairCause | ''
  /** The newest same-class `convertedTo`, when the class was governed. */
  convertedTo?: string
}

/**
 * Readable cause labels used by injection B. Injection A prints the raw cause
 * token only in its structured match, never in the human hint.
 */
export const EXPERIENCE_CAUSE_LABELS: Readonly<Record<RepairCause, Readonly<Record<ExperienceLanguage, string>>>> = {
  environment: { zh: '环境', en: 'environment' },
  definition: { zh: '定义', en: 'definition' },
  code: { zh: '代码', en: 'code' },
  race: { zh: '竞态', en: 'race' },
  other: { zh: '其它', en: 'other' },
}

function oneLine(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : ''
}

function truncate(text: string): string {
  if (text.length <= EXPERIENCE_CONCLUSION_LIMIT) return text
  return `${text.slice(0, EXPERIENCE_CONCLUSION_LIMIT - 1)}…`
}

/**
 * The one-line conclusion of one repair request: the recorded resolution, then
 * the suggested action, then the phenomenon. Never empty for a valid record.
 * @param request - one ledger record.
 * @returns the first non-empty one-line text, truncated for display.
 */
export function experienceConclusion(request: Pick<RepairRequest, 'resolution' | 'suggestion' | 'phenomenon'>): string {
  const text = oneLine(request.resolution)
    || oneLine(request.suggestion)
    || oneLine(request.phenomenon)
  return truncate(text)
}

/**
 * Normalise one stored `convertedTo` value. A blank or non-string value means
 * "not governed"; a multi-line value degrades to one readable line instead of
 * making the ledger unreadable.
 * @param value - stored value.
 * @returns the one-line ticket id or check name, or undefined.
 */
export function readConvertedTo(value: unknown): string | undefined {
  const text = oneLine(value)
  return text === '' ? undefined : text
}

/**
 * Reduce repair requests to the experience records of one Workspace. A record
 * without a phenomenon or a conclusion is skipped: it cannot say anything.
 * @param requests - ledger records.
 * @param workspace - optional canonical Workspace root filter.
 * @returns the readable records in ledger order.
 */
export function experienceRecordsFromRepairs(
  requests: readonly RepairRequest[],
  workspace?: string,
): ExperienceRecord[] {
  const records: ExperienceRecord[] = []
  for (const request of requests) {
    if (workspace !== undefined && request.workspace !== workspace) continue
    const task = oneLine(request.task)
    const phenomenon = oneLine(request.phenomenon)
    const conclusion = experienceConclusion(request)
    if (task === '' || phenomenon === '' || conclusion === '') continue
    const convertedTo = readConvertedTo(request.convertedTo)
    records.push({
      id: request.id,
      task,
      phenomenon,
      conclusion,
      cause: readCause(request.cause),
      files: readCauseFiles(request.files).map(normalizeCausePath).filter(file => file !== ''),
      ...(convertedTo === undefined ? {} : { convertedTo }),
      createdAt: oneLine(request.createdAt),
    })
  }
  return records
}

/** ASCII words plus Han character bigrams, so zh and en compare without an index. */
function textTokens(text: string): Set<string> {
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

/** Token Jaccard similarity in 0..1; both languages share one implementation. */
function textSimilarity(left: string, right: string): number {
  const first = textTokens(left)
  const second = textTokens(right)
  if (first.size === 0 || second.size === 0) return 0
  let intersection = 0
  for (const token of first) {
    if (second.has(token)) intersection += 1
  }
  return intersection / (first.size + second.size - intersection)
}

/**
 * Rank the experience pool for one ticket's write scope and title.
 *
 * Exact normalized file overlap ranks first (weight 2 per shared file); title
 * similarity breaks ties and admits a title-only match at or above
 * {@link EXPERIENCE_TITLE_THRESHOLD}. Recency and then the stable record id
 * make the order deterministic for equal scores. At most
 * {@link EXPERIENCE_MATCH_LIMIT} entries are returned; no query key or no
 * match returns an empty list.
 * @param records - experience records of the same Workspace.
 * @param query - write-scope files and title keywords.
 * @param limit - maximum entries to return; defaults to the injection cap.
 * @returns the ranked, one-line matches.
 */
export function rankExperienceRecords(
  records: readonly ExperienceRecord[],
  query: ExperienceQuery,
  limit: number = EXPERIENCE_MATCH_LIMIT,
): ExperienceMatch[] {
  const files = new Set((query.files ?? []).map(normalizeCausePath).filter(file => file !== ''))
  const title = oneLine(query.title)
  if (files.size === 0 && title === '') return []
  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : EXPERIENCE_MATCH_LIMIT
  const scored: Array<{
    record: ExperienceRecord
    score: number
    fileHits: number
    titleScore: number
  }> = []
  for (const record of records) {
    const recordFiles = new Set(record.files.map(normalizeCausePath).filter(file => file !== ''))
    let fileHits = 0
    for (const file of files) {
      if (recordFiles.has(file)) fileHits += 1
    }
    const titleScore = title === ''
      ? 0
      : textSimilarity(title, `${record.task} ${record.conclusion} ${record.phenomenon}`)
    if (fileHits === 0 && titleScore < EXPERIENCE_TITLE_THRESHOLD) continue
    scored.push({ record, score: fileHits * 2 + titleScore, fileHits, titleScore })
  }
  scored.sort((left, right) => (
    right.score - left.score
    || right.fileHits - left.fileHits
    || right.record.createdAt.localeCompare(left.record.createdAt)
    || left.record.id.localeCompare(right.record.id)
  ))
  return scored.slice(0, cap).map(({ record, score, fileHits, titleScore }) => ({
    id: record.id,
    task: oneLine(record.task),
    conclusion: truncate(oneLine(record.conclusion)),
    ...(record.cause === '' ? {} : { cause: record.cause }),
    ...(record.convertedTo === undefined ? {} : { convertedTo: record.convertedTo }),
    score: Math.round(score * 1000) / 1000,
    fileHits,
    reasons: [
      ...(fileHits > 0 ? ['same write scope'] : []),
      ...(titleScore >= EXPERIENCE_TITLE_THRESHOLD ? ['similar title'] : []),
    ],
  }))
}

/**
 * Render injection A as the short block appended to a ticket write.
 *
 * Returns the empty string exactly when nothing matched, so a caller can test
 * the result and print absolutely nothing on a miss. Each line names the
 * ticket/request id and a one-line conclusion; the `已由 X 修复` clause is
 * appended only when the record carries `convertedTo`.
 * @param matches - ranked matches from {@link rankExperienceRecords}.
 * @param language - Host language.
 * @returns the hint block, or `''` when there is nothing to say.
 */
export function renderExperienceHint(
  matches: readonly ExperienceMatch[],
  language: ExperienceLanguage,
): string {
  if (matches.length === 0) return ''
  const withFiles = matches.some(match => match.fileHits > 0)
  const count = matches.length
  const heading = language === 'zh'
    ? withFiles
      ? `这张票改的文件以前踩过（${count} 条）：`
      : `同类历史（${count} 条）：`
    : withFiles
      ? `This ticket's files were touched before (${count} ${count === 1 ? 'entry' : 'entries'}):`
      : `Related history (${count} ${count === 1 ? 'entry' : 'entries'}):`
  const lines = matches.map((match) => {
    const fixed = match.convertedTo === undefined
      ? ''
      : language === 'zh'
        ? ` → 已由「${match.convertedTo}」处理`
        : ` → fixed by "${match.convertedTo}"`
    return `· ${match.conclusion}（${match.task}）${fixed}`
  })
  return [heading, ...lines].join('\n')
}

function normalizedFileSet(files: readonly string[] | undefined): string[] {
  return [...new Set((files ?? []).map(normalizeCausePath).filter(file => file !== ''))].sort()
}

function sameFileSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  return left.every((file, index) => file === right[index])
}

/**
 * Aggregate the experience pool for one failure class.
 *
 * The class is the exact normalized file set, so adding or removing a file
 * creates a different class. `sameCause` counts the members carrying the
 * queried cause, which is what the `其中 M 次是 X` clause reports. `convertedTo`
 * is the newest non-empty value of the class: the Domain Lead's single record
 * that this class has been governed. An unclassified query with no files
 * counts nothing.
 * @param records - experience records of the same Workspace.
 * @param query - the current failure's cause and files.
 * @returns the counts and the governing reference.
 */
export function summarizeExperience(
  records: readonly ExperienceRecord[],
  query: ExperienceSummaryQuery,
): ExperienceSummary {
  const files = normalizedFileSet(query.files)
  const cause = isRepairCause(query.cause) ? query.cause.trim() as RepairCause : ''
  if (files.length === 0 && cause === '') return { total: 0, sameCause: 0, cause: '' }
  const members = records.filter((record) => {
    if (files.length > 0) {
      return sameFileSet(normalizedFileSet(record.files), files)
    }
    return cause !== '' && record.cause === cause
  })
  const sameCause = cause === ''
    ? 0
    : members.filter(record => record.cause === cause).length
  const governed = members
    .filter(record => record.convertedTo !== undefined)
    .slice()
    .sort((left, right) => (
      right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id)
    ))[0]
  return {
    total: members.length,
    sameCause,
    cause,
    ...(governed?.convertedTo === undefined ? {} : { convertedTo: governed.convertedTo }),
  }
}

/**
 * Render injection B as one sentence.
 *
 * The `已由 X 修复` clause comes only from `convertedTo` and is omitted when
 * absent; the `其中 M 次是 X` clause is omitted for an unclassified or
 * zero-cause count. A class with no members renders nothing, so the caller's
 * existing copy stays byte-identical when there is no history.
 * @param summary - counts from {@link summarizeExperience}.
 * @param language - Host language.
 * @returns the sentence, or `''` when there is no history.
 */
export function renderExperienceSummary(
  summary: ExperienceSummary,
  language: ExperienceLanguage,
): string {
  if (summary.total <= 0) return ''
  const causeLabel = summary.cause === '' || summary.sameCause <= 0
    ? ''
    : EXPERIENCE_CAUSE_LABELS[summary.cause][language]
  const causeClause = causeLabel === ''
    ? ''
    : language === 'zh'
      ? `，其中 ${summary.sameCause} 次是${causeLabel}`
      : `, ${summary.sameCause} of them ${causeLabel}`
  const fixed = summary.convertedTo === undefined
    ? ''
    : language === 'zh'
      ? `（已由「${summary.convertedTo}」修复）`
      : ` (fixed by "${summary.convertedTo}")`
  return language === 'zh'
    ? `同类历史 ${summary.total} 次${causeClause}${fixed}`
    : `Same-class history ${summary.total} time${summary.total === 1 ? '' : 's'}${causeClause}${fixed}`
}

/**
 * Map a run stop reason onto the cause it most often carries. This is only a
 * retrieval key: an unclassified stop reason stays `''` and injection B then
 * prints nothing instead of guessing.
 * @param reason - the run record's `stopReason`.
 * @returns the cause key, or `''`.
 */
export function experienceCauseForRunStop(reason: string | undefined): RepairCause | '' {
  switch (oneLine(reason)) {
    case 'integration-blocked':
    case 'verification-superseded':
      return 'race'
    case 'verification-failed':
      return 'code'
    case 'dispatch-failed':
    case 'integration-failed':
    case 'integration-queue-stalled':
      return 'environment'
    default:
      return ''
  }
}

/**
 * Bound one best-effort ledger read. A failure or a timeout rejects, and the
 * caller turns that into a warning plus an empty result, so a ticket creation
 * is never blocked. The losing promise's rejection is swallowed so a late
 * failure cannot become an unhandled rejection.
 * @param read - the ledger read to bound.
 * @param timeoutMs - budget in milliseconds; non-positive falls back to the default.
 * @returns the read result, or a rejection on failure / timeout.
 */
export function withExperienceTimeout<T>(read: () => Promise<T>, timeoutMs: number): Promise<T> {
  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.floor(timeoutMs)
    : EXPERIENCE_TIMEOUT_MS
  const pending = read()
  pending.catch(() => undefined)
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`experience lookup timed out after ${budget}ms`)),
      budget,
    )
    const handle = timer as unknown as { unref?: () => void }
    if (typeof handle.unref === 'function') handle.unref()
  })
  return Promise.race([pending, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}
