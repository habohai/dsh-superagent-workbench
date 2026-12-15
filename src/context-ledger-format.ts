/**
 * Parsing and targeted updating of `docs/notes/context.md`.
 *
 * Only sections introduced by the plugin's machine marker are managed. The
 * rest of an existing file is never rewritten.
 */

import {
  CONTEXT_RECORD_ID_PATTERN,
  ContextRecordError,
  fieldLines,
} from './context-record.js'
import type {
  ContextOrigin,
  ContextScopeEntry,
  ContextStatus,
  StoredContextRecord,
} from './context-record.js'

/** One physical line with its position and original line ending. */
export interface LedgerLine {
  text: string
  start: number
  end: number
  next: number
  eol: string
}

/** Field keys managed inside each record section. */
export type ContextFieldKey =
  | 'id'
  | 'date'
  | 'author'
  | 'origin'
  | 'status'
  | 'scope'
  | 'statement'
  | 'openQuestions'
  | 'supersedes'
  | 'supersededBy'
  | 'links'

/** Location and decoded value of one field in one record section. */
export interface ParsedContextField {
  label: string
  key: ContextFieldKey
  startLine: number
  endLine: number
  scalar?: string
  items?: string[]
}

/** One managed record parsed from the ledger. */
export interface ParsedContextRecord {
  id: string
  markerLine: number
  sectionEndLine: number
  fields: Partial<Record<ContextFieldKey, ParsedContextField>>
  record: StoredContextRecord
}

/** Whole parsed ledger. */
export interface ParsedContextLedger {
  content: string
  lines: LedgerLine[]
  eol: string
  records: ParsedContextRecord[]
  byId: Map<string, ParsedContextRecord>
}

const FIELD_LABELS: Record<string, ContextFieldKey> = {
  'Id': 'id',
  'Date': 'date',
  'Author': 'author',
  'Origin': 'origin',
  'Status': 'status',
  'Scope': 'scope',
  'Statement': 'statement',
  'Open questions': 'openQuestions',
  'Supersedes': 'supersedes',
  'Superseded by': 'supersededBy',
  'Links': 'links',
}

const SCALAR_KEYS: ReadonlySet<ContextFieldKey> = new Set([
  'id',
  'date',
  'author',
  'origin',
  'status',
  'statement',
  'supersedes',
  'supersededBy',
])

const REQUIRED_KEYS: readonly ContextFieldKey[] = [
  'id',
  'date',
  'author',
  'origin',
  'status',
  'scope',
  'statement',
  'openQuestions',
  'supersedes',
  'supersededBy',
  'links',
]

const MARKER_PATTERN = /^<!-- superagent:context-record ([a-z0-9][a-z0-9._-]{0,63}) -->\s*$/u
const FIELD_PATTERN = /^- \*\*([^*]+)\*\*:(.*)$/u
const ITEM_PATTERN = /^  - (.*)$/u
const ITEM_CONTINUATION_PATTERN = /^    (.*)$/u

function malformed(message: string): ContextRecordError {
  return new ContextRecordError(`Context ledger is malformed: ${message}`)
}

/**
 * Split content into lines while remembering original offsets and endings.
 * @param content - whole file content.
 * @returns lines with offsets.
 */
export function scanLedgerLines(content: string): LedgerLine[] {
  const lines: LedgerLine[] = []
  let start = 0
  while (start < content.length) {
    let end = start
    while (end < content.length && content[end] !== '\n' && content[end] !== '\r') end += 1
    let next = end
    let eol = ''
    if (content[next] === '\r') {
      if (content[next + 1] === '\n') {
        next += 2
        eol = '\r\n'
      } else {
        next += 1
        eol = '\r'
      }
    } else if (content[next] === '\n') {
      next += 1
      eol = '\n'
    }
    lines.push({ text: content.slice(start, end), start, end, next, eol })
    start = next
  }
  return lines
}

function detectEol(content: string, lines: readonly LedgerLine[]): string {
  if (content.includes('\r\n')) return '\r\n'
  const first = lines.find(line => line.eol !== '')
  return first?.eol ?? '\n'
}

function parseScalar(lines: readonly LedgerLine[], startLine: number, endLine: number, rest: string): string {
  let value = rest
  for (let index = startLine + 1; index < endLine; index += 1) {
    const text = lines[index]?.text ?? ''
    if (text.startsWith('  ')) {
      value += `\n${text.slice(2)}`
    } else if (text.trim() === '') {
      // A blank separator after a field is not part of its value.
    }
  }
  return value.trim()
}

function parseList(lines: readonly LedgerLine[], startLine: number, endLine: number, rest: string): string[] {
  if (rest.trim() === '(none)') return []
  const items: string[] = []
  if (rest.trim() !== '') items.push(rest.trim())
  for (let index = startLine + 1; index < endLine; index += 1) {
    const text = lines[index]?.text ?? ''
    const itemMatch = ITEM_PATTERN.exec(text)
    if (itemMatch !== null) {
      items.push(itemMatch[1] ?? '')
      continue
    }
    const continuation = ITEM_CONTINUATION_PATTERN.exec(text)
    if (continuation !== null && items.length > 0) {
      items[items.length - 1] = `${items[items.length - 1]}\n${continuation[1] ?? ''}`
    }
  }
  return items
}

function parseScope(items: readonly string[]): ContextScopeEntry[] {
  if (items.length === 0) throw malformed('record scope is empty')
  return items.map((item) => {
    const match = /^(repo|module|doc): ([\s\S]*)$/u.exec(item)
    if (match === null) throw malformed(`scope entry ${JSON.stringify(item)} is not "kind: value"`)
    const value = (match[2] ?? '').trim()
    if (value === '') throw malformed(`scope entry ${JSON.stringify(item)} has an empty value`)
    return { kind: match[1] as ContextScopeEntry['kind'], value }
  })
}

function parseIdList(value: string, label: string): string[] {
  if (value === '(none)' || value === '') return []
  return value.split(',').map((item) => {
    const id = item.trim()
    if (!CONTEXT_RECORD_ID_PATTERN.test(id)) {
      throw malformed(`${label} contains invalid id ${JSON.stringify(id)}`)
    }
    return id
  })
}

function parseRecordFields(
  lines: readonly LedgerLine[],
  markerLine: number,
  sectionEndLine: number,
  markerId: string,
): ParsedContextRecord {
  const starts: Array<{ key: ContextFieldKey; label: string; line: number; rest: string }> = []
  for (let index = markerLine + 1; index < sectionEndLine; index += 1) {
    const text = lines[index]?.text ?? ''
    const match = FIELD_PATTERN.exec(text)
    if (match === null) continue
    const label = (match[1] ?? '').trim()
    const key = FIELD_LABELS[label]
    if (key === undefined) continue
    if (starts.some(entry => entry.key === key)) {
      throw malformed(`record ${markerId} repeats field ${label}`)
    }
    const rest = (match[2] ?? '').startsWith(' ') ? (match[2] ?? '').slice(1) : (match[2] ?? '')
    starts.push({ key, label, line: index, rest })
  }

  const fields: Partial<Record<ContextFieldKey, ParsedContextField>> = {}
  for (const [offset, entry] of starts.entries()) {
    const endLine = starts[offset + 1]?.line ?? sectionEndLine
    if (SCALAR_KEYS.has(entry.key)) {
      fields[entry.key] = {
        label: entry.label,
        key: entry.key,
        startLine: entry.line,
        endLine,
        scalar: parseScalar(lines, entry.line, endLine, entry.rest),
      }
    } else {
      fields[entry.key] = {
        label: entry.label,
        key: entry.key,
        startLine: entry.line,
        endLine,
        items: parseList(lines, entry.line, endLine, entry.rest),
      }
    }
  }

  for (const key of REQUIRED_KEYS) {
    if (fields[key] === undefined) {
      throw malformed(`record ${markerId} is missing field ${key}`)
    }
  }

  const id = fields.id?.scalar ?? ''
  if (id !== markerId) {
    throw malformed(`record marker ${markerId} has mismatched Id field ${JSON.stringify(id)}`)
  }
  const date = fields.date?.scalar ?? ''
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) {
    throw malformed(`record ${markerId} has invalid date ${JSON.stringify(date)}`)
  }
  const origin = fields.origin?.scalar ?? ''
  if (origin !== 'human-confirmed' && origin !== 'agent-inferred') {
    throw malformed(`record ${markerId} has invalid origin ${JSON.stringify(origin)}`)
  }
  const status = fields.status?.scalar ?? ''
  if (status !== 'pending' && status !== 'confirmed' && status !== 'superseded') {
    throw malformed(`record ${markerId} has invalid status ${JSON.stringify(status)}`)
  }
  const supersedesValue = fields.supersedes?.scalar ?? '(none)'
  const supersedes = parseIdList(supersedesValue, `record ${markerId} Supersedes`)
  const supersededByIds = parseIdList(fields.supersededBy?.scalar ?? '(none)', `record ${markerId} Superseded by`)
  if (supersededByIds.length > 1) {
    throw malformed(`record ${markerId} names more than one Superseded by id`)
  }
  const record: StoredContextRecord = {
    id,
    date,
    author: fields.author?.scalar ?? '',
    origin: origin as ContextOrigin,
    status: status as ContextStatus,
    scope: parseScope(fields.scope?.items ?? []),
    statement: fields.statement?.scalar ?? '',
    openQuestions: fields.openQuestions?.items ?? [],
    supersedes,
    ...(supersededByIds[0] === undefined ? {} : { supersededBy: supersededByIds[0] }),
    links: fields.links?.items ?? [],
  }
  return {
    id,
    markerLine,
    sectionEndLine,
    fields,
    record,
  }
}

/**
 * Parse all managed records from ledger content. Unmanaged prose is ignored.
 * @param content - whole file content.
 * @returns parsed records and their line locations.
 */
export function parseContextLedger(content: string): ParsedContextLedger {
  const lines = scanLedgerLines(content)
  const markers: Array<{ line: number; id: string }> = []
  for (const [index, line] of lines.entries()) {
    const match = MARKER_PATTERN.exec(line.text)
    if (match !== null) markers.push({ line: index, id: match[1] ?? '' })
  }
  const records: ParsedContextRecord[] = []
  const byId = new Map<string, ParsedContextRecord>()
  for (const [offset, marker] of markers.entries()) {
    const sectionEndLine = markers[offset + 1]?.line ?? lines.length
    const parsed = parseRecordFields(lines, marker.line, sectionEndLine, marker.id)
    if (byId.has(parsed.id)) {
      throw malformed(`record ${parsed.id} appears more than once`)
    }
    records.push(parsed)
    byId.set(parsed.id, parsed)
  }
  return {
    content,
    lines,
    eol: detectEol(content, lines),
    records,
    byId,
  }
}

/**
 * Replace selected fields inside one managed record without touching the rest
 * of the file.
 * @param parsed - parsed ledger before modification.
 * @param recordId - record to update.
 * @param updates - scalar field values to replace, keyed by field key.
 * @returns updated file content.
 */
export function replaceContextRecordFields(
  parsed: ParsedContextLedger,
  recordId: string,
  updates: Partial<Record<'status' | 'supersededBy', string>>,
): string {
  const record = parsed.byId.get(recordId)
  if (record === undefined) throw new Error(`Context record ${recordId} does not exist.`)
  const modifications: Array<{ start: number; end: number; replacement: string }> = []
  for (const [key, value] of Object.entries(updates) as Array<['status' | 'supersededBy', string]>) {
    const field = record.fields[key]
    if (field === undefined) throw malformed(`record ${recordId} is missing field ${key}`)
    const first = parsed.lines[field.startLine]
    const last = parsed.lines[field.endLine - 1]
    if (first === undefined || last === undefined) throw malformed(`record ${recordId} has an empty ${key} field`)
    const eol = last.eol === '' ? parsed.eol : last.eol
    const label = key === 'status' ? 'Status' : 'Superseded by'
    const replacement = `${fieldLines(label, value).join(eol)}${eol}`
    modifications.push({ start: first.start, end: last.next, replacement })
  }
  modifications.sort((left, right) => right.start - left.start)
  let content = parsed.content
  for (const modification of modifications) {
    content = `${content.slice(0, modification.start)}${modification.replacement}${content.slice(modification.end)}`
  }
  return content
}
