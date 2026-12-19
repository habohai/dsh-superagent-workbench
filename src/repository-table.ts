/**
 * Schema, parsing, and guarded rewriting of the `WORKSPACE.md` repository table.
 *
 * v2 adds a `类型` (type: dev / contract / reference) and a `契约 tag` column to
 * the original four columns, and marks the table with an HTML comment:
 *
 *     <!-- workbench-repo-table: v2 -->
 *     | Worktree | 类型 | 真实仓库 | 分支 | 契约 tag | 目录 |
 *
 * A legacy four-column table without the marker stays readable without any
 * migration: every row is a writable `dev` repository. A table that carries
 * v2 columns but lost its marker (or carries a different marker) is still read
 * for compatibility, but a rewrite is refused so an externally overwritten
 * table never loses its columns silently.
 */

import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { REPOSITORY_KINDS } from './repository-state-contract.js'
import type { RepositoryKind } from './repository-state-contract.js'

/** Heading of the repository-table section in `WORKSPACE.md`. */
export const REPOSITORY_TABLE_HEADING = '## 仓库工作树'

/** Version token of the current repository-table schema. */
export const REPOSITORY_TABLE_VERSION = 'v2'

/** HTML comment that marks a v2 repository table. */
export const REPOSITORY_TABLE_MARKER = '<!-- workbench-repo-table: v2 -->'

/** Canonical v2 columns, in their canonical order. */
export const REPOSITORY_TABLE_COLUMNS = ['Worktree', '类型', '真实仓库', '分支', '契约 tag', '目录'] as const

/** Columns of the legacy four-column table that is still read as all-`dev`. */
export const LEGACY_REPOSITORY_TABLE_COLUMNS = ['Worktree', '真实仓库', '分支', '目录'] as const

/** Stable failure codes for the repository table write guard. */
export type RepositoryTableErrorCode =
  | 'invalid-repository-type'
  | 'repository-table-missing'
  | 'repository-table-conflict'

/** Typed repository-table failure carrying a stable code for callers. */
export class RepositoryTableError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable explanation.
   * @param details - optional structured facts, such as the offending type.
   */
  constructor(
    readonly code: RepositoryTableErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'RepositoryTableError'
  }
}

/** One parsed repository-table row with its type and optional contract tag. */
export interface RepositoryTableRow {
  slot: string
  type: RepositoryKind
  repository: string
  branch: string
  directory: string
  contract?: string
}

/** Why a readable table still cannot be rewritten safely. */
export type RepositoryTableWarningCode =
  | 'missing-version-marker'
  | 'unknown-version-marker'
  | 'malformed-v2-table'

/** One read-compatible repository-table warning. */
export interface RepositoryTableWarning {
  code: RepositoryTableWarningCode
  message: string
}

/** Result of parsing the repository table out of `WORKSPACE.md`. */
export interface ParsedRepositoryTable {
  /** Whether a table with a Worktree column was found at all. */
  present: boolean
  /**
   * `2` for a table with the current marker, `1` for a legacy table without
   * one, and undefined when the marker names a version this plugin does not
   * know. Extended columns without a marker are version `1` but carry a
   * `missing-version-marker` warning.
   */
  version?: 1 | 2
  /** The version token of the marker, when a marker was found. */
  markerVersion?: string
  hasTypeColumn: boolean
  hasContractColumn: boolean
  rows: RepositoryTableRow[]
  warnings: RepositoryTableWarning[]
}

/** Options for rewriting the repository table. */
export interface RewriteRepositoryTableOptions {
  /** Called with the conflict explanation right before the write is refused. */
  warn?: (message: string) => void
}

interface ColumnIndexes {
  slot: number
  repository: number
  branch: number
  directory: number
  type: number
  contract: number
}

interface VersionMarker {
  token: string
  line: number
}

interface LocatedRepositoryTable {
  lines: string[]
  headerIndex: number
  /** Exclusive end of the table (header, separator, and data rows). */
  endIndex: number
  columns: ColumnIndexes
  marker?: VersionMarker
}

const VERSION_MARKER_PATTERN = /^<!--\s*workbench-repo-table\s*:\s*(\S+)\s*-->$/u

const PLACEHOLDER_PATTERN = /^(?:[-–—]+|n\/?a|none|\(none\)|null|无|暂无|\(无\)|…|\.{3})$/iu

function tableCells(line: string): string[] | undefined {
  const trimmed = line.trim()
  if (!trimmed.startsWith('|')) return undefined
  const inner = trimmed.replace(/^\|/u, '').replace(/\|$/u, '')
  const cells: string[] = []
  let current = ''
  for (let index = 0; index < inner.length; index += 1) {
    const character = inner[index] ?? ''
    if (character === '\\' && index + 1 < inner.length) {
      current += inner[index + 1] ?? ''
      index += 1
      continue
    }
    if (character === '|') {
      cells.push(current)
      current = ''
      continue
    }
    current += character
  }
  cells.push(current)
  return cells.map(cell => cell.trim())
}

function unquoteCell(cell: string): string {
  return cell.trim().replace(/^`+/u, '').replace(/`+$/u, '').replace(/^\*\*|\*\*$/gu, '').trim()
}

function isSeparatorRow(cells: readonly string[]): boolean {
  return cells.length > 0 && cells.every(cell => /^:?-{2,}:?$/u.test(cell.trim()))
}

function normalizedHeaderName(cell: string): string {
  return unquoteCell(cell).toLocaleLowerCase().replace(/\s+/gu, ' ')
}

function isPlaceholderValue(cell: string): boolean {
  const value = unquoteCell(cell)
  return value === '' || PLACEHOLDER_PATTERN.test(value)
}

function columnsOf(header: readonly string[]): ColumnIndexes | undefined {
  const names = header.map(normalizedHeaderName)
  const slot = names.findIndex(name => name.includes('worktree') || name === 'slot' || name.includes('槽位'))
  if (slot === -1) return undefined
  const repository = names.findIndex(name =>
    name.includes('真实仓库') || name === 'repository' || name === 'repo' || name === 'real repository')
  const branch = names.findIndex(name => name.includes('分支') || name === 'branch')
  const directory = names.findIndex(name => name.includes('目录') || name === 'directory' || name === 'dir')
  const type = names.findIndex(name => name.includes('类型') || name === 'type' || name === 'kind')
  const contract = names.findIndex(name => name.includes('契约') || name.includes('contract'))
  return { slot, repository, branch, directory, type, contract }
}

function findVersionMarker(lines: readonly string[], headerIndex: number): VersionMarker | undefined {
  let index = headerIndex - 1
  while (index >= 0 && (lines[index] ?? '').trim() === '') index -= 1
  if (index < 0) return undefined
  const match = VERSION_MARKER_PATTERN.exec((lines[index] ?? '').trim())
  if (match === null) return undefined
  return { token: match[1] ?? '', line: index }
}

function locateRepositoryTable(content: string): LocatedRepositoryTable | undefined {
  const lines = content.replace(/\r\n?/gu, '\n').split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const header = tableCells(lines[index] ?? '')
    if (header === undefined) continue
    const columns = columnsOf(header)
    if (columns === undefined) continue
    const separator = tableCells(lines[index + 1] ?? '')
    if (separator === undefined || !isSeparatorRow(separator)) continue
    let endIndex = index + 2
    while (endIndex < lines.length && tableCells(lines[endIndex] ?? '') !== undefined) endIndex += 1
    const marker = findVersionMarker(lines, index)
    return {
      lines,
      headerIndex: index,
      endIndex,
      columns,
      ...(marker === undefined ? {} : { marker }),
    }
  }
  return undefined
}

function warningsFor(marker: VersionMarker | undefined, columns: ColumnIndexes): RepositoryTableWarning[] {
  const warnings: RepositoryTableWarning[] = []
  if (marker === undefined) {
    if (columns.type !== -1 || columns.contract !== -1) {
      warnings.push({
        code: 'missing-version-marker',
        message: `The WORKSPACE.md repository table has 类型 / 契约 tag columns but no ${REPOSITORY_TABLE_MARKER} `
          + 'version marker; it may have been edited or overwritten externally. Reading continues, but rewriting '
          + 'the table is refused so its columns are not dropped silently.',
      })
    }
    return warnings
  }
  if (marker.token !== REPOSITORY_TABLE_VERSION) {
    warnings.push({
      code: 'unknown-version-marker',
      message: `The WORKSPACE.md repository table version marker is ${JSON.stringify(marker.token)}, not `
        + `${REPOSITORY_TABLE_VERSION}; reading continues, but rewriting the table is refused so it is not `
        + 'overwritten with a schema this plugin does not own.',
    })
    return warnings
  }
  if (columns.type === -1 || columns.contract === -1) {
    warnings.push({
      code: 'malformed-v2-table',
      message: `The WORKSPACE.md repository table is marked ${REPOSITORY_TABLE_VERSION} but its 类型 / 契约 tag `
        + 'columns are missing; rewriting the table is refused.',
    })
  }
  return warnings
}

function repositoryKindOf(cell: string, slot: string): RepositoryKind {
  if (isPlaceholderValue(cell)) return 'dev'
  const normalized = unquoteCell(cell).toLocaleLowerCase()
  if ((REPOSITORY_KINDS as readonly string[]).includes(normalized)) return normalized as RepositoryKind
  const alias: Record<string, RepositoryKind> = {
    development: 'dev',
    开发: 'dev',
    开发仓: 'dev',
    契约: 'contract',
    契约仓: 'contract',
    ref: 'reference',
    参考: 'reference',
    参考仓: 'reference',
  }
  const aliased = alias[normalized]
  if (aliased !== undefined) return aliased
  throw new RepositoryTableError(
    'invalid-repository-type',
    `Repository ${JSON.stringify(slot)} declares invalid type ${JSON.stringify(unquoteCell(cell))} in the `
      + 'WORKSPACE.md repository table; expected dev, contract, or reference.',
    { repo: slot, type: unquoteCell(cell) },
  )
}

/**
 * Parse the repository table out of a whole `WORKSPACE.md` document (or any
 * text containing the table). The first table whose header has a Worktree
 * column is the repository table.
 *
 * Both the legacy four-column table and the v2 six-column table are accepted;
 * a missing type column or an empty type cell is `dev`, while any other type
 * cell must be `dev`, `contract`, or `reference` or a clear
 * {@link RepositoryTableError} is thrown.
 * @param content - WORKSPACE.md content.
 * @returns parsed rows, column facts, version facts, and write-guard warnings.
 */
export function parseRepositoryTable(content: string): ParsedRepositoryTable {
  const located = locateRepositoryTable(content)
  if (located === undefined) {
    return { present: false, hasTypeColumn: false, hasContractColumn: false, rows: [], warnings: [] }
  }
  const { lines, headerIndex, endIndex, columns, marker } = located
  const rows: RepositoryTableRow[] = []
  for (let index = headerIndex + 2; index < endIndex; index += 1) {
    const cells = tableCells(lines[index] ?? '')
    if (cells === undefined || isSeparatorRow(cells)) continue
    const slot = unquoteCell(cells[columns.slot] ?? '')
    if (isPlaceholderValue(slot)) continue
    const repositoryCell = columns.repository === -1 ? '' : unquoteCell(cells[columns.repository] ?? '')
    const branchCell = columns.branch === -1 ? '' : unquoteCell(cells[columns.branch] ?? '')
    const directoryCell = columns.directory === -1 ? '' : unquoteCell(cells[columns.directory] ?? '')
    const contractCell = columns.contract === -1 ? '' : unquoteCell(cells[columns.contract] ?? '')
    const rawType = columns.type === -1 ? '' : (cells[columns.type] ?? '')
    const row: RepositoryTableRow = {
      slot,
      type: repositoryKindOf(rawType, slot),
      repository: isPlaceholderValue(repositoryCell) ? '' : repositoryCell,
      branch: isPlaceholderValue(branchCell) ? '' : branchCell,
      directory: isPlaceholderValue(directoryCell) ? '' : directoryCell,
    }
    if (!isPlaceholderValue(contractCell)) row.contract = contractCell
    rows.push(row)
  }
  const version = marker === undefined
    ? 1
    : marker.token === REPOSITORY_TABLE_VERSION ? 2 : undefined
  return {
    present: true,
    ...(version === undefined ? {} : { version }),
    ...(marker === undefined ? {} : { markerVersion: marker.token }),
    hasTypeColumn: columns.type !== -1,
    hasContractColumn: columns.contract !== -1,
    rows,
    warnings: warningsFor(marker, columns),
  }
}

function headerNamesOf(lines: readonly string[], headerIndex: number): string[] {
  return (tableCells(lines[headerIndex] ?? '') ?? []).map(normalizedHeaderName)
}

function sameColumnSet(actual: readonly string[], expected: readonly string[]): boolean {
  if (actual.length !== expected.length) return false
  const left = [...actual].sort((a, b) => a.localeCompare(b))
  const right = expected.map(name => normalizedHeaderName(name)).sort((a, b) => a.localeCompare(b))
  return left.every((name, index) => name === right[index])
}

/**
 * Explain why the repository table must not be rewritten, or return undefined
 * when a rewrite is safe.
 *
 * A current v2 table (marker + canonical v2 columns) may be rewritten, and so
 * may an untouched legacy four-column table (its rewrite upgrades it to v2).
 * Any other shape - v2 columns without the marker, a different marker version,
 * or a header whose columns were changed externally - is refused so columns
 * are never dropped silently.
 * @param content - WORKSPACE.md content.
 * @returns the conflict explanation, or undefined when writing is allowed.
 */
export function repositoryTableWriteBlocker(content: string): string | undefined {
  const located = locateRepositoryTable(content)
  if (located === undefined) {
    return 'WORKSPACE.md has no repository table to update; the repository table cannot be rewritten.'
  }
  const names = headerNamesOf(located.lines, located.headerIndex)
  const { marker } = located
  if (marker === undefined) {
    if (sameColumnSet(names, LEGACY_REPOSITORY_TABLE_COLUMNS)) return undefined
    return 'The WORKSPACE.md repository table has no workbench-repo-table version marker and its columns are '
      + `not the legacy four-column schema (${LEGACY_REPOSITORY_TABLE_COLUMNS.join(' | ')}); it may have been `
      + 'edited or overwritten externally. Writing is stopped instead of dropping or guessing columns.'
  }
  if (marker.token !== REPOSITORY_TABLE_VERSION) {
    return `The WORKSPACE.md repository table version marker is ${JSON.stringify(marker.token)}, not `
      + `${REPOSITORY_TABLE_VERSION}; it may have been edited or overwritten externally. Writing is stopped `
      + 'instead of overwriting a schema this plugin does not own.'
  }
  if (!sameColumnSet(names, REPOSITORY_TABLE_COLUMNS)) {
    return `The WORKSPACE.md repository table is marked ${REPOSITORY_TABLE_VERSION} but its header does not `
      + `match the v2 columns (${REPOSITORY_TABLE_COLUMNS.join(' | ')}); it may have been edited externally. `
      + 'Writing is stopped instead of dropping columns.'
  }
  return undefined
}

function codeCell(value: string): string {
  return `\`${value.replace(/\|/gu, '\\|')}\``
}

/**
 * Render one canonical v2 repository table block (marker + header + rows).
 * An empty row list renders the placeholder row the Workspace template uses.
 * @param rows - repository rows to serialize in table order.
 * @returns markdown lines without a trailing newline.
 */
export function renderRepositoryTable(rows: readonly RepositoryTableRow[]): string {
  const header = `| ${REPOSITORY_TABLE_COLUMNS.join(' | ')} |`
  const separator = `| ${REPOSITORY_TABLE_COLUMNS.map(() => '---').join(' | ')} |`
  const body = rows.length === 0
    ? `| ${REPOSITORY_TABLE_COLUMNS.map(() => '—').join(' | ')} |`
    : rows.map((row) => {
      const repository = row.repository === '' ? '-' : codeCell(row.repository)
      const branch = row.branch === '' ? '-' : codeCell(row.branch)
      const contract = row.contract === undefined || row.contract === '' ? '-' : codeCell(row.contract)
      const directory = row.directory === '' ? '-' : codeCell(row.directory)
      return `| ${codeCell(row.slot)} | ${row.type} | ${repository} | ${branch} | ${contract} | ${directory} |`
    }).join('\n')
  return [REPOSITORY_TABLE_MARKER, header, separator, body].join('\n')
}

/**
 * Rewrite the repository table of `WORKSPACE.md` content with new rows,
 * leaving everything outside the table untouched. Refuses (throws
 * {@link RepositoryTableError}) when {@link repositoryTableWriteBlocker}
 * reports a conflict; the input content is never modified.
 * @param content - WORKSPACE.md content.
 * @param rows - replacement rows in table order.
 * @param options - optional warning sink invoked before refusing the write.
 * @returns the rewritten content.
 */
export function rewriteRepositoryTable(
  content: string,
  rows: readonly RepositoryTableRow[],
  options: RewriteRepositoryTableOptions = {},
): string {
  const blocker = repositoryTableWriteBlocker(content)
  if (blocker !== undefined) {
    options.warn?.(blocker)
    throw new RepositoryTableError('repository-table-conflict', blocker)
  }
  const normalized = content.replace(/\r\n?/gu, '\n')
  const located = locateRepositoryTable(normalized)
  if (located === undefined) {
    const message = 'WORKSPACE.md has no repository table to update; the repository table cannot be rewritten.'
    options.warn?.(message)
    throw new RepositoryTableError('repository-table-conflict', message)
  }
  const from = located.marker === undefined ? located.headerIndex : located.marker.line
  const lines = located.lines.slice()
  lines.splice(from, located.endIndex - from, ...renderRepositoryTable(rows).split('\n'))
  const rewritten = lines.join('\n')
  return content.includes('\r\n') ? rewritten.replace(/\n/gu, '\r\n') : rewritten
}

/**
 * Read `WORKSPACE.md`, rewrite its repository table, and write it back.
 * The write only happens after the conflict guard passes, so a refused table
 * is left byte-for-byte untouched.
 * @param workspaceRoot - Workspace root containing `WORKSPACE.md`.
 * @param rows - replacement rows in table order.
 * @param options - optional warning sink invoked before refusing the write.
 * @returns the rewritten content that was written.
 */
export async function writeWorkspaceRepositoryTable(
  workspaceRoot: string,
  rows: readonly RepositoryTableRow[],
  options: RewriteRepositoryTableOptions = {},
): Promise<string> {
  const path = join(workspaceRoot, 'WORKSPACE.md')
  let content: string
  try {
    content = await readFile(path, 'utf8')
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      throw new RepositoryTableError(
        'repository-table-missing',
        `WORKSPACE.md is missing at ${path}; the repository table cannot be rewritten.`,
        { path },
      )
    }
    throw error
  }
  const rewritten = rewriteRepositoryTable(content, rows, options)
  await writeFile(path, rewritten, 'utf8')
  return rewritten
}
