/**
 * The durable context-record format for `docs/notes/context.md`.
 *
 * Records are human-readable Markdown sections with stable, fixed fields. Each
 * section starts with a machine marker so existing Workspace prose can stay
 * untouched around managed records.
 */

import { join } from 'node:path'

/** Path of the context ledger relative to a Workspace root. */
export const CONTEXT_LEDGER_RELATIVE_PATH = 'docs/notes/context.md'

/** Whether a record came from a human decision or was inferred by an agent. */
export type ContextOrigin = 'human-confirmed' | 'agent-inferred'

/** Lifecycle status of one context record. */
export type ContextStatus = 'pending' | 'confirmed' | 'superseded'

/** Kind of impact scope named by a context record. */
export type ContextScopeKind = 'repo' | 'module' | 'doc'

/** One impact-scope entry. */
export interface ContextScopeEntry {
  kind: ContextScopeKind
  value: string
}

/** Caller-supplied fields when appending one record. */
export interface ContextRecordInput {
  id: string
  date: string
  author: string
  origin: ContextOrigin
  status: ContextStatus
  scope: ContextScopeEntry[]
  statement: string
  openQuestions?: string[]
  supersedes?: string[]
  links?: string[]
}

/** One record as persisted in the ledger. */
export interface StoredContextRecord {
  id: string
  date: string
  author: string
  origin: ContextOrigin
  status: ContextStatus
  scope: ContextScopeEntry[]
  statement: string
  openQuestions: string[]
  supersedes: string[]
  supersededBy?: string
  links: string[]
}

/** Marker used to identify a managed record section. */
export const RECORD_MARKER_PREFIX = '<!-- superagent:context-record '

/** Allowed record id grammar. */
export const CONTEXT_RECORD_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u

const CONTEXT_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u
const ORIGINS: readonly ContextOrigin[] = ['human-confirmed', 'agent-inferred']
const STATUSES: readonly ContextStatus[] = ['pending', 'confirmed', 'superseded']
const SCOPE_KINDS: readonly ContextScopeKind[] = ['repo', 'module', 'doc']

/** A rejected context record write with a human-readable reason. */
export class ContextRecordError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ContextRecordError'
  }
}

/** Fixed field labels in rendered records. */
export const CONTEXT_RECORD_FIELDS = [
  'Id',
  'Date',
  'Author',
  'Origin',
  'Status',
  'Scope',
  'Statement',
  'Open questions',
  'Supersedes',
  'Superseded by',
  'Links',
] as const

/** Absolute ledger path for one Workspace root. */
export function contextLedgerPath(workspaceRoot: string): string {
  return join(workspaceRoot, CONTEXT_LEDGER_RELATIVE_PATH)
}

function normalizeText(value: string): string {
  return value.replace(/\r\n?/gu, '\n').trim()
}

function isAllowedOrigin(value: unknown): value is ContextOrigin {
  return typeof value === 'string' && ORIGINS.includes(value as ContextOrigin)
}

function isAllowedStatus(value: unknown): value is ContextStatus {
  return typeof value === 'string' && STATUSES.includes(value as ContextStatus)
}

function isAllowedScopeKind(value: unknown): value is ContextScopeKind {
  return typeof value === 'string' && SCOPE_KINDS.includes(value as ContextScopeKind)
}

function isValidDate(value: string): boolean {
  if (!CONTEXT_DATE_PATTERN.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

function requireText(field: string, value: unknown): string {
  if (typeof value !== 'string') {
    throw new ContextRecordError(`Context record ${field} must be a string.`)
  }
  if (value.includes('\0')) {
    throw new ContextRecordError(`Context record ${field} must not contain NUL characters.`)
  }
  const text = normalizeText(value)
  if (text === '') {
    throw new ContextRecordError(`Context record ${field} must be a non-empty string.`)
  }
  return text
}

function requireTextList(field: string, value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    throw new ContextRecordError(`Context record ${field} must be an array of strings.`)
  }
  return value.map((item, index) => requireText(`${field}[${index}]`, item))
}

function normalizeScope(value: unknown): ContextScopeEntry[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ContextRecordError('Context record scope must contain at least one repo, module, or doc entry.')
  }
  return value.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new ContextRecordError(`Context record scope[${index}] must be a { kind, value } entry.`)
    }
    const candidate = entry as { kind?: unknown; value?: unknown }
    if (!isAllowedScopeKind(candidate.kind)) {
      throw new ContextRecordError(
        `Context record scope[${index}].kind must be one of repo, module, or doc; got ${JSON.stringify(candidate.kind)}.`,
      )
    }
    const entryValue = requireText(`scope[${index}].value`, candidate.value)
    return { kind: candidate.kind, value: entryValue }
  })
}

/**
 * Validate and normalize caller-supplied record fields.
 * @param input - raw tool input.
 * @returns normalized record fields ready for persistence.
 */
export function normalizeContextRecordInput(input: ContextRecordInput): StoredContextRecord {
  if (input === null || typeof input !== 'object') {
    throw new ContextRecordError('Context record input must be an object.')
  }
  const id = input.id
  if (typeof id !== 'string' || !CONTEXT_RECORD_ID_PATTERN.test(id)) {
    throw new ContextRecordError(
      `Invalid context record id ${JSON.stringify(id)}: ids must match ${CONTEXT_RECORD_ID_PATTERN.source}.`,
    )
  }
  const date = input.date
  if (typeof date !== 'string' || !CONTEXT_DATE_PATTERN.test(date) || !isValidDate(date)) {
    throw new ContextRecordError(
      `Invalid context record date ${JSON.stringify(date)}: expected a real calendar date in YYYY-MM-DD format.`,
    )
  }
  const author = requireText('author', input.author)
  if (!isAllowedOrigin(input.origin)) {
    throw new ContextRecordError(
      `Invalid context record origin ${JSON.stringify(input.origin)}: expected human-confirmed or agent-inferred.`,
    )
  }
  if (!isAllowedStatus(input.status)) {
    throw new ContextRecordError(
      `Invalid context record status ${JSON.stringify(input.status)}: expected pending, confirmed, or superseded.`,
    )
  }
  if (input.status === 'superseded') {
    throw new ContextRecordError(
      'A new context record cannot be appended with status superseded; append a record with supersedes to mark older records superseded atomically.',
    )
  }
  if (input.origin === 'agent-inferred' && input.status === 'confirmed') {
    throw new ContextRecordError(
      'Agent-inferred context records cannot be confirmed; only a human-confirmed record may have status confirmed.',
    )
  }
  const scope = normalizeScope(input.scope)
  const statement = requireText('statement', input.statement)
  const openQuestions = requireTextList('openQuestions', input.openQuestions)
  const links = requireTextList('links', input.links)
  const supersedes = requireTextList('supersedes', input.supersedes)
  const seen = new Set<string>()
  for (const supersededId of supersedes) {
    if (!CONTEXT_RECORD_ID_PATTERN.test(supersededId)) {
      throw new ContextRecordError(
        `Invalid supersedes id ${JSON.stringify(supersededId)}: ids must match ${CONTEXT_RECORD_ID_PATTERN.source}.`,
      )
    }
    if (supersededId === id) {
      throw new ContextRecordError('A context record cannot supersede itself.')
    }
    if (seen.has(supersededId)) {
      throw new ContextRecordError(`Duplicate supersedes id ${JSON.stringify(supersededId)}.`)
    }
    seen.add(supersededId)
  }
  return {
    id,
    date,
    author,
    origin: input.origin,
    status: input.status,
    scope,
    statement,
    openQuestions,
    supersedes,
    links,
  }
}

/** Render one scalar field block. */
export function fieldLines(label: string, value: string): string[] {
  const lines = value.split('\n')
  return [
    `- **${label}**: ${lines[0] ?? ''}`,
    ...lines.slice(1).map(line => `  ${line}`),
  ]
}

function listFieldLines(label: string, items: readonly string[]): string[] {
  if (items.length === 0) return [`- **${label}**: (none)`]
  return [
    `- **${label}**:`,
    ...items.flatMap((item) => {
      const lines = item.split('\n')
      return [
        `  - ${lines[0] ?? ''}`,
        ...lines.slice(1).map(line => `    ${line}`),
      ]
    }),
  ]
}

/**
 * Render one record section in the stable ledger format.
 * @param record - record to render.
 * @returns Markdown lines, each without a trailing newline.
 */
export function renderContextRecordLines(record: StoredContextRecord): string[] {
  return [
    `${RECORD_MARKER_PREFIX}${record.id} -->`,
    `## ${record.id}`,
    '',
    ...fieldLines('Id', record.id),
    ...fieldLines('Date', record.date),
    ...fieldLines('Author', record.author),
    ...fieldLines('Origin', record.origin),
    ...fieldLines('Status', record.status),
    ...listFieldLines('Scope', record.scope.map(entry => `${entry.kind}: ${entry.value}`)),
    ...fieldLines('Statement', record.statement),
    ...listFieldLines('Open questions', record.openQuestions),
    ...fieldLines('Supersedes', record.supersedes.length === 0 ? '(none)' : record.supersedes.join(', ')),
    ...fieldLines('Superseded by', record.supersededBy ?? '(none)'),
    ...listFieldLines('Links', record.links),
  ]
}

/** Ledger heading written when the file is first created. */
export function defaultLedgerHeader(): string[] {
  return [
    '# Context Records',
    '',
    '> Durable decisions and open questions for this Workspace. Only the bound planning Session writes this ledger through Superagent Workbench.',
    '',
  ]
}
