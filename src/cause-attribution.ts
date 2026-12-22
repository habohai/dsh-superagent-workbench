/**
 * Cause attribution for failure and rework records.
 *
 * A repair request and a failed execution record both carry the same fixed
 * vocabulary. The five categories are the whole legal set; the empty string is
 * the sixth legal state and means "unclassified". An empty cause is never
 * inferred, never guessed and never counted: aggregation only ever sees a
 * record whose cause is one of the five categories.
 *
 * Reading is deliberately more forgiving than writing. A hand-edited ledger (or
 * a ledger written by a newer Host) may contain an unknown value; reading it
 * degrades that record to unclassified instead of failing the whole ledger.
 *
 * `files` is the retrieval key for "has this part of the tree been broken
 * before?". It is a plain list of file or module paths, may be empty, and is
 * matched exactly (after normalising separators and a leading `./`).
 */

/** The five legal cause categories, in canonical order. */
export const REPAIR_CAUSES = ['environment', 'definition', 'code', 'race', 'other'] as const

/** One legal cause category. */
export type RepairCause = (typeof REPAIR_CAUSES)[number]

/** A stored cause: one legal category, or the empty string for unclassified. */
export type CauseValue = RepairCause | ''

/** The canonical unclassified value. */
export const UNCLASSIFIED_CAUSE = '' as const

/**
 * Rejected cause / files input. Callers that own a typed error (a repair-request
 * error or a Task-operation error) wrap this message in their own code.
 */
export class CauseAttributionError extends Error {
  /** Stable machine code for callers that do not wrap the error. */
  readonly code = 'invalid-cause'

  /**
   * @param message - readable reason naming the legal set.
   * @param details - optional structured facts for the caller.
   */
  constructor(
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'CauseAttributionError'
  }
}

/**
 * The readable legal set, shared by every rejection message.
 * @returns e.g. `environment, definition, code, race, other, or empty (unclassified)`.
 */
export function causeLegalSet(): string {
  return `${REPAIR_CAUSES.join(', ')}, or empty (unclassified)`
}

/**
 * Whether a raw value is one of the five legal categories. The empty value is
 * handled by {@link normalizeCause}, not here: `isRepairCause('')` is false.
 * @param value - candidate value.
 * @returns true for exactly the five canonical strings.
 */
export function isRepairCause(value: unknown): value is RepairCause {
  return typeof value === 'string' && (REPAIR_CAUSES as readonly string[]).includes(value.trim())
}

/**
 * Validate a cause supplied by a caller. A missing value and the empty string
 * are legal and stay unclassified; anything outside the five categories is
 * rejected with a message that lists the whole legal set.
 * @param value - raw cause from a tool call or record.
 * @returns the canonical cause, or `''` for unclassified.
 */
export function normalizeCause(value: unknown): CauseValue {
  if (value === undefined || value === null) return UNCLASSIFIED_CAUSE
  if (typeof value !== 'string') {
    throw new CauseAttributionError(
      `Cause must be one of ${causeLegalSet()}; got ${JSON.stringify(value)}.`,
      { legal: [...REPAIR_CAUSES], empty: true },
    )
  }
  const cause = value.trim()
  if (cause === '') return UNCLASSIFIED_CAUSE
  if (!(REPAIR_CAUSES as readonly string[]).includes(cause)) {
    throw new CauseAttributionError(
      `Unknown cause ${JSON.stringify(value)}. Legal causes: ${causeLegalSet()}.`,
      { legal: [...REPAIR_CAUSES], empty: true },
    )
  }
  return cause as RepairCause
}

/**
 * Read a stored cause without ever throwing. An unknown or malformed value
 * degrades to unclassified, so one bad record never makes the ledger unreadable.
 * @param value - stored value.
 * @returns a legal cause, or `''` when the value is illegal or absent.
 */
export function readCause(value: unknown): CauseValue {
  return isRepairCause(value) ? (value.trim() as RepairCause) : UNCLASSIFIED_CAUSE
}

/**
 * Validate the `files` list written by a caller. An absent list is legal and
 * means unknown; an explicitly empty list is also legal. Every entry must be a
 * non-empty single-line string.
 * @param value - raw files list.
 * @returns a de-duplicated list in input order.
 */
export function normalizeCauseFiles(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new CauseAttributionError(
      `files must be an array of non-empty path strings; got ${JSON.stringify(value)}.`,
      { field: 'files' },
    )
  }
  const files: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new CauseAttributionError(
        `files must contain only non-empty single-line path strings; got ${JSON.stringify(item)}.`,
        { field: 'files' },
      )
    }
    if (/[\r\n]/u.test(item)) {
      throw new CauseAttributionError(
        `files entries must be single-line path strings; got ${JSON.stringify(item)}.`,
        { field: 'files' },
      )
    }
    const file = item.trim()
    if (file === '') {
      throw new CauseAttributionError(
        'files must contain only non-empty path strings; an empty entry is not a file.',
        { field: 'files' },
      )
    }
    if (seen.has(file)) continue
    seen.add(file)
    files.push(file)
  }
  return files
}

/**
 * Read a stored files list without throwing. Anything that is not a list of
 * non-empty strings degrades to an empty list.
 * @param value - stored value.
 * @returns the readable file paths, de-duplicated in input order.
 */
export function readCauseFiles(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const files: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const file = item.trim()
    if (file === '' || /[\r\n]/u.test(file) || seen.has(file)) continue
    seen.add(file)
    files.push(file)
  }
  return files
}

/**
 * Normalise a path for exact lookup: forward slashes, no leading `./`, no
 * trailing slash.
 * @param value - a file or module path.
 * @returns the comparable form.
 */
export function normalizeCausePath(value: string): string {
  return value
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\.\//u, '')
    .replace(/\/+$/u, '')
}

/** The minimal shape aggregation and path lookup need. */
export interface CauseRecord {
  /** Attribution category; absent or `''` means unclassified. */
  cause?: string
  /** Files or modules involved; absent means unknown. */
  files?: readonly string[]
  /** Workspace root, used only by the optional workspace filter. */
  workspace?: string
}

/** Optional filters for one cause aggregation read. */
export interface CauseAggregationOptions {
  /**
   * Only count records touching at least one of these paths. An absent or empty
   * filter counts every record.
   */
  files?: readonly string[]
  /** Only count records of this Workspace root. */
  workspace?: string
}

/** Counts grouped by cause. Only categories that actually occur are present. */
export interface CauseAggregation {
  /** Records counted; excludes unclassified records and filtered-out records. */
  total: number
  /** Non-zero counts by legal cause. Unclassified records appear in no key. */
  counts: Partial<Record<RepairCause, number>>
}

/**
 * Aggregate records by cause, never counting an unclassified record.
 *
 * The optional `files` filter keeps a record when at least one of its files is
 * in the filter set; the optional `workspace` filter is applied first. An empty
 * filter list means "no filter", not "match nothing".
 * @param records - repair requests or execution entries.
 * @param options - optional files and workspace filters.
 * @returns the classified total and non-zero per-cause counts.
 */
export function aggregateCauseCounts(
  records: Iterable<CauseRecord>,
  options: CauseAggregationOptions = {},
): CauseAggregation {
  const workspace = typeof options.workspace === 'string' ? options.workspace.trim() : ''
  const filterFiles = new Set((options.files ?? []).map(normalizeCausePath).filter(file => file !== ''))
  const counts: Partial<Record<RepairCause, number>> = {}
  let total = 0
  for (const record of records) {
    if (workspace !== '' && record.workspace !== workspace) continue
    const cause = readCause(record.cause)
    if (cause === UNCLASSIFIED_CAUSE) continue
    if (filterFiles.size > 0) {
      const files = readCauseFiles(record.files)
      if (!files.some(file => filterFiles.has(normalizeCausePath(file)))) continue
    }
    counts[cause] = (counts[cause] ?? 0) + 1
    total += 1
  }
  return { total, counts }
}

/**
 * Records touching one exact path.
 * @param records - repair requests or execution entries.
 * @param file - file or module path to look up.
 * @returns matching records in input order.
 */
export function recordsByFile<T extends CauseRecord>(records: Iterable<T>, file: string): T[] {
  const target = normalizeCausePath(file)
  if (target === '') return []
  const matches: T[] = []
  for (const record of records) {
    if (readCauseFiles(record.files).some(candidate => normalizeCausePath(candidate) === target)) {
      matches.push(record)
    }
  }
  return matches
}
