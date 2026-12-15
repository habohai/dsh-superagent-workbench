/**
 * Markdown Task ticket parsing and editing.
 *
 * Tickets live in `.scratch/<feature>/issues/NN-slug.md`. Triage fields
 * (`What to build`, `Blocked by`, `Status`) are read-only for this module; the
 * plugin-owned execution fields and the `## Executions` section are the only
 * regions it rewrites. All other lines are preserved in place.
 */

export const EXECUTION_STATES = [
  'pending',
  'running',
  'review',
  'done',
  'blocked',
  'needs-decision',
  'failed',
] as const

/** Persistent execution state stored in `**Execution:**`. */
export type ExecutionState = (typeof EXECUTION_STATES)[number]

export const REPORT_STATUSES = ['done', 'blocked', 'needs-decision', 'failed'] as const

/** Report status a Worker can submit. */
export type ReportStatus = (typeof REPORT_STATUSES)[number]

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
}

/** Parsed fields of one Task ticket. */
export interface ParsedTicket {
  heading?: string
  title: string
  whatToBuild?: string
  blockedBy: string
  triageStatus?: string
  execution?: string
  worker?: string
  reports?: string
  executionEntries: ExecutionEntry[]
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
  let listField: 'artifacts' | 'verification' | 'unresolved' | undefined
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
    const field = /^- \*\*(Status|Worker|Time|Summary|Reference|Artifacts|Verification|Unresolved|Continuation):\*\*\s*(.*)$/u.exec(line)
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
 * Parse one Task ticket's triage and execution fields.
 * @param content - whole ticket markdown.
 * @param fileName - ticket file name used for the fallback title.
 * @returns parsed ticket fields and execution entries.
 */
export function parseTicketContent(content: string, fileName?: string): ParsedTicket {
  const document = splitDocument(content)
  let heading: string | undefined
  let whatToBuild: string | undefined
  let blockedBy = ''
  let triageStatus: string | undefined
  let execution: string | undefined
  let worker: string | undefined
  let reports: string | undefined
  for (const line of document.lines) {
    if (heading === undefined) {
      const titleMatch = /^#\s+(.+?)\s*$/u.exec(line)
      if (titleMatch !== null) {
        heading = titleMatch[1]
        continue
      }
    }
    const fieldMatch = /^\*\*(What to build|Blocked by|Status|Execution|Worker|Reports):\*\*\s*(.*)$/u.exec(line)
    if (fieldMatch === null) continue
    const key = fieldMatch[1]
    const value = (fieldMatch[2] ?? '').trim()
    switch (key) {
      case 'What to build': if (whatToBuild === undefined) whatToBuild = value; break
      case 'Blocked by': if (blockedBy === '') blockedBy = value; break
      case 'Status': if (triageStatus === undefined && value !== '') triageStatus = value; break
      case 'Execution': if (execution === undefined && value !== '') execution = value; break
      case 'Worker': if (worker === undefined && value !== '') worker = value; break
      case 'Reports': if (reports === undefined && value !== '') reports = value; break
    }
  }
  return {
    ...(heading === undefined ? {} : { heading }),
    title: titleFromHeading(heading, fileName),
    ...(whatToBuild === undefined ? {} : { whatToBuild }),
    blockedBy,
    ...(triageStatus === undefined ? {} : { triageStatus }),
    ...(execution === undefined ? {} : { execution }),
    ...(worker === undefined ? {} : { worker }),
    ...(reports === undefined ? {} : { reports }),
    executionEntries: parseExecutions(document.lines),
  }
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

/**
 * Append a Report under `## Executions` and update the
 * `**Reports:**` summary field. Repeating an identical Report is idempotent and
 * returns the existing execution entry without changing the ticket.
 * @param content - current ticket markdown.
 * @param values - Worker Report fields plus the timestamp to record.
 * @returns updated content and the execution entry (new or existing).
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
    time: string
  },
): { content: string; entry: ExecutionEntry; changed: boolean } {
  const parsed = parseTicketContent(content)
  const entries = [...parsed.executionEntries]
  const artifacts = singleLineList(values.artifacts)
  const verification = singleLineList(values.verification)
  const unresolved = singleLineList(values.unresolved)
  const continuation = singleLine(values.continuation)
  const candidate = {
    status: values.status,
    worker: values.worker,
    summary: singleLine(values.summary),
    reference: singleLine(values.reference),
    ...(artifacts === undefined ? {} : { artifacts }),
    ...(verification === undefined ? {} : { verification }),
    ...(unresolved === undefined ? {} : { unresolved }),
    ...(continuation === undefined ? {} : { continuation }),
  }
  let entry = entries.find(existing => reportIdentity(existing) === reportIdentity(candidate))
  let appended = false
  if (entry === undefined) {
    const nextExecution = entries.reduce((max, existing) => Math.max(max, existing.execution), 0) + 1
    entry = {
      execution: nextExecution,
      status: candidate.status,
      worker: candidate.worker,
      time: values.time,
      ...(candidate.summary === undefined ? {} : { summary: candidate.summary }),
      ...(candidate.reference === undefined ? {} : { reference: candidate.reference }),
      ...(candidate.artifacts === undefined ? {} : { artifacts: candidate.artifacts }),
      ...(candidate.verification === undefined ? {} : { verification: candidate.verification }),
      ...(candidate.unresolved === undefined ? {} : { unresolved: candidate.unresolved }),
      ...(candidate.continuation === undefined ? {} : { continuation: candidate.continuation }),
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
    Execution: parsed.execution ?? 'pending',
    Worker: parsed.worker ?? 'none',
    Reports: reports,
  })
  ensureExecutionsSection(document.lines)
  if (appended) appendExecutionEntryBlock(document.lines, entry)
  const output = joinDocument(document)
  return { content: output, entry, changed: output !== content }
}

export { normalizeNumberKey }
