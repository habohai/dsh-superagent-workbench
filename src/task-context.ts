/**
 * Per-ticket context subset materialization.
 *
 * Each Task owns a small, persistent context directory beside the task
 * worktrees: `<workspace>/.scratch/<feature>/context/<NN>/`. It holds the
 * ticket, a deterministic excerpt of the feature spec, the confirmed Context
 * records the ticket cites, and the repository-table contract information.
 *
 * The directory is a sibling of `worktrees/`, never a child of a task root:
 * task worktree cleanup removes only the per-task worktree directory and must
 * never reject or delete the context subset as a foreign task-root entry.
 *
 * This module never invents a semantic summary. The spec excerpt is selected
 * deterministically from text the ticket itself carries (title, What to build,
 * checklist) using keyword overlap; unmatched specs produce an explicit
 * placeholder that points at the full spec.
 */

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { contextLedgerPath } from './context-record.js'
import type { RepositoryKind } from './repository-state-contract.js'
import { parseTicketContent } from './task-tickets.js'

/** Name of the directory that holds all per-ticket context subsets. */
export const TASK_CONTEXT_DIRECTORY = 'context'

/** Fixed file names inside one ticket's context directory. */
export const TASK_CONTEXT_FILE_NAMES = {
  ticket: 'ticket.md',
  specExcerpt: 'spec.excerpt.md',
  facts: 'facts.md',
  contracts: 'contracts.md',
} as const

/** Stable failure codes for Task context materialization. */
export type TaskContextErrorCode = 'context-missing' | 'context-write-failed'

/** Typed Task context materialization failure. */
export class TaskContextError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable explanation.
   * @param details - optional structured facts.
   */
  constructor(
    readonly code: TaskContextErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'TaskContextError'
  }
}

/** Absolute paths of one ticket's four context files. */
export interface TaskContextFiles {
  directory: string
  ticket: string
  specExcerpt: string
  facts: string
  contracts: string
}

/** One confirmed Context record cited by a Task Packet, as written to facts.md. */
export interface TaskContextFact {
  id: string
  text: string
  status: string
  origin: string
  date: string
  author: string
}

/** One repository-table row, its declared kind, and its optional contract tag. */
export interface RepositoryContractRow {
  repo: string
  /** Declared repository kind; a table without a type column defaults to `dev`. */
  type: RepositoryKind
  /** Branch declared by the table, when its branch column names one. */
  branch?: string
  contract?: string
}

/** Repository-table contract information read from WORKSPACE.md. */
export interface RepositoryContractTable {
  /** Absolute path of WORKSPACE.md. */
  path: string
  /** Whether the file exists. */
  present: boolean
  /** Whether the table carries a contract column at all. */
  hasContractColumn: boolean
  /** Whether the table carries a type column at all. */
  hasTypeColumn: boolean
  rows: RepositoryContractRow[]
}

/** Input for materializing one ticket's context subset. */
export interface MaterializeTaskContextInput {
  workspaceRoot: string
  feature: string
  taskId: string
  /** Ticket number (`01`, `10`, ...) used as the context directory name. */
  ticketNumber: string
  ticketContent: string
  facts: readonly TaskContextFact[]
  /** Repositories assigned to the ticket; contracts.md covers these rows. */
  repos: readonly string[]
}

/**
 * Derive the absolute context directory for one ticket.
 * @param workspaceRoot - canonical Workspace root.
 * @param feature - feature directory under `.scratch/`.
 * @param ticketNumber - ticket number without feature qualification (`01`).
 * @returns the context directory, a sibling of `worktrees/`.
 */
export function taskContextDirectoryPath(
  workspaceRoot: string,
  feature: string,
  ticketNumber: string,
): string {
  return join(workspaceRoot, '.scratch', feature, TASK_CONTEXT_DIRECTORY, ticketNumber)
}

/** Alias of {@link taskContextDirectoryPath}. */
export const taskContextDirPath = taskContextDirectoryPath

/**
 * Derive the four absolute context file paths for one ticket.
 * @param workspaceRoot - canonical Workspace root.
 * @param feature - feature directory under `.scratch/`.
 * @param ticketNumber - ticket number without feature qualification (`01`).
 * @returns absolute paths of the context directory and its four files.
 */
export function taskContextFilePaths(
  workspaceRoot: string,
  feature: string,
  ticketNumber: string,
): TaskContextFiles {
  const directory = taskContextDirectoryPath(workspaceRoot, feature, ticketNumber)
  return {
    directory,
    ticket: join(directory, TASK_CONTEXT_FILE_NAMES.ticket),
    specExcerpt: join(directory, TASK_CONTEXT_FILE_NAMES.specExcerpt),
    facts: join(directory, TASK_CONTEXT_FILE_NAMES.facts),
    contracts: join(directory, TASK_CONTEXT_FILE_NAMES.contracts),
  }
}

/** Alias of {@link taskContextFilePaths}. */
export const taskContextPaths = taskContextFilePaths

function missingFileError(error: unknown): boolean {
  return error !== null
    && typeof error === 'object'
    && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
}

async function optionalText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (missingFileError(error)) return undefined
    throw error
  }
}

const STOP_WORDS = new Set([
  'about', 'above', 'after', 'again', 'against', 'all', 'also', 'among', 'and', 'any', 'are',
  'because', 'been', 'before', 'being', 'below', 'between', 'both', 'but', 'by', 'can', 'could',
  'did', 'do', 'does', 'doing', 'down', 'during', 'each', 'few', 'for', 'from', 'further', 'had',
  'has', 'have', 'having', 'here', 'how', 'if', 'in', 'into', 'is', 'it', 'its', 'itself', 'just',
  'may', 'me', 'more', 'most', 'must', 'my', 'no', 'nor', 'not', 'now', 'of', 'off', 'on', 'once',
  'only', 'or', 'other', 'our', 'out', 'over', 'own', 'per', 'same', 'she', 'should', 'so', 'some',
  'such', 'than', 'that', 'the', 'their', 'them', 'then', 'there', 'these', 'they', 'this', 'those',
  'through', 'to', 'too', 'under', 'until', 'up', 'very', 'was', 'we', 'were', 'what', 'when',
  'where', 'which', 'while', 'who', 'whom', 'why', 'will', 'with', 'would', 'you', 'your',
  // Ticket head metadata that is never a useful spec keyword.
  'blocked', 'status', 'ready', 'agent', 'execution', 'worker', 'reports', 'report', 'none',
  'ticket', 'issue', 'todo', 'tbd',
  // Common Chinese function words (as Han bigrams).
  '这个', '那个', '这些', '那些', '我们', '他们', '它们', '你们', '以及', '或者', '如果', '因为',
  '所以', '但是', '然后', '一个', '一些', '没有', '不是', '可以', '需要', '进行', '通过', '对于',
  '关于', '其中', '已经', '还是', '就是', '这样', '那样', '时候', '之后', '之前', '以上', '以下',
  '什么', '怎么', '如何', '的是', '并且', '而且', '同时', '每个', '所有',
])

function addWordTokens(target: Set<string>, word: string): void {
  if (word.length < 2 || STOP_WORDS.has(word)) return
  target.add(word)
  if (word.length <= 4) return
  // Very small, language-agnostic stemming so "widgets"/"widget" and
  // "limiting"/"limit" meet without a semantic model.
  if (word.endsWith('ies')) target.add(`${word.slice(0, -3)}y`)
  else if (word.endsWith('s') && !word.endsWith('ss')) target.add(word.slice(0, -1))
  if (word.endsWith('ing')) target.add(word.slice(0, -3))
  if (word.endsWith('ed')) target.add(word.slice(0, -2))
}

/**
 * Tokenize text for deterministic keyword-overlap matching. ASCII words and
 * Chinese character bigrams are both supported without an external index.
 * @param text - ticket or spec text.
 * @returns lowercase keyword tokens (stop words removed).
 */
export function contextTextTokens(text: string): Set<string> {
  const tokens = new Set<string>()
  const normalized = text.toLocaleLowerCase()
  for (const word of normalized.match(/[a-z0-9]+/gu) ?? []) addWordTokens(tokens, word)
  for (const run of normalized.match(/\p{Script=Han}+/gu) ?? []) {
    if (run.length === 1) {
      if (!STOP_WORDS.has(run)) tokens.add(run)
      continue
    }
    for (let index = 0; index < run.length - 1; index += 1) {
      const bigram = run.slice(index, index + 2)
      if (!STOP_WORDS.has(bigram)) tokens.add(bigram)
    }
  }
  return tokens
}

interface SpecHeading {
  level: number
  text: string
}

interface SpecBlock {
  headings: SpecHeading[]
  text: string
  tokens: Set<string>
}

const HEADING_PATTERN = /^(#{1,6})[ \t]+(.+?)[ \t]*$/u

function ignorableSpecBlock(text: string): boolean {
  const stripped = text.replace(/<!--[\s\S]*?-->/gu, '').trim()
  return stripped === '' || /^[-*_]{3,}$/u.test(stripped)
}

const LIST_ITEM_PATTERN = /^(?:[-*+]|\d+[.)])[ \t]+/

/**
 * Split a blank-line-delimited block into list items so one relevant bullet
 * does not drag its unrelated sibling bullets into the excerpt. Indented
 * continuation lines stay with their item; a fenced code block is never split.
 * @param text - one trimmed spec block.
 * @returns paragraph-sized pieces in original order.
 */
function splitSpecListItems(text: string): string[] {
  if (text.includes('```') || text.includes('~~~')) return [text]
  const lines = text.split('\n')
  if (!lines.some(line => LIST_ITEM_PATTERN.test(line))) return [text]
  const pieces: string[] = []
  let current: string[] = []
  let inItem = false
  const push = (): void => {
    if (current.length === 0) return
    const piece = current.join('\n').trim()
    if (piece !== '') pieces.push(piece)
    current = []
  }
  for (const line of lines) {
    if (LIST_ITEM_PATTERN.test(line)) {
      push()
      current.push(line)
      inItem = true
      continue
    }
    if (inItem && /^[ \t]+\S/u.test(line)) {
      current.push(line)
      continue
    }
    push()
    inItem = false
    current.push(line)
  }
  push()
  return pieces
}

function parseSpecBlocks(content: string): SpecBlock[] {
  const lines = content.replace(/\r\n?/gu, '\n').split('\n')
  const blocks: SpecBlock[] = []
  const headings: SpecHeading[] = []
  let buffer: string[] = []
  let fenced = false

  const flush = (): void => {
    const text = buffer.join('\n').trim()
    buffer = []
    if (text === '' || ignorableSpecBlock(text)) return
    for (const piece of splitSpecListItems(text)) {
      blocks.push({ headings: [...headings], text: piece, tokens: contextTextTokens(piece) })
    }
  }

  for (const line of lines) {
    const fence = /^\s*(```|~~~)/u.test(line)
    if (fence) {
      fenced = !fenced
      buffer.push(line)
      continue
    }
    if (!fenced) {
      const heading = HEADING_PATTERN.exec(line)
      if (heading !== null) {
        flush()
        const level = (heading[1] ?? '#').length
        while (headings.length > 0 && (headings[headings.length - 1]?.level ?? 0) >= level) headings.pop()
        headings.push({ level, text: (heading[2] ?? '').trim() })
        continue
      }
      if (line.trim() === '') {
        flush()
        continue
      }
    }
    buffer.push(line)
  }
  flush()
  return blocks
}

function ticketSelectionText(ticketContent: string): string {
  const match = /^## Executions\s*$/mu.exec(ticketContent)
  return match === null ? ticketContent : ticketContent.slice(0, match.index)
}

/**
 * Select the spec paragraphs that match a ticket by deterministic keyword
 * overlap. Tokens shared with the ticket title carry a much larger weight than
 * tokens shared with the rest of the ticket, and a paragraph is selected when
 * its weighted overlap is a fixed fraction of the best paragraph. When no
 * body overlap exists at all the selection falls back to a heading match.
 * @param ticketContent - full ticket markdown.
 * @param blocks - parsed spec paragraphs.
 * @returns the selected paragraphs in spec order.
 */
function selectSpecBlocks(ticketContent: string, blocks: readonly SpecBlock[]): SpecBlock[] {
  const ticketTokens = contextTextTokens(ticketSelectionText(ticketContent))
  if (ticketTokens.size === 0 || blocks.length === 0) return []
  const frequencies = new Map<string, number>()
  for (const block of blocks) {
    for (const token of block.tokens) frequencies.set(token, (frequencies.get(token) ?? 0) + 1)
  }
  const weight = (token: string): number => 1 / (frequencies.get(token) ?? 1)
  const titleTokens = contextTextTokens(parseTicketContent(ticketContent).title)
  const titleWeight = 10
  const scores = blocks.map((block) => {
    let score = 0
    for (const token of block.tokens) {
      if (ticketTokens.has(token)) score += weight(token)
      if (titleTokens.has(token)) score += titleWeight * weight(token)
    }
    // A deeper section heading is part of the paragraph's topic (a section
    // named after the ticket makes all its bullets relevant). The document
    // title (H1) is deliberately excluded: a shared feature name there must
    // not pull the whole spec into every excerpt.
    const headingTokens = contextTextTokens(
      block.headings.filter(heading => heading.level > 1).map(heading => heading.text).join(' '),
    )
    for (const token of headingTokens) {
      if (ticketTokens.has(token)) score += weight(token)
      if (titleTokens.has(token)) score += titleWeight * weight(token)
    }
    return score
  })
  const best = Math.max(...scores)
  if (best > 0) {
    const threshold = best * 0.3
    return blocks.filter((_block, index) => (scores[index] ?? 0) >= threshold)
  }

  // No paragraph shares a keyword with the ticket body: an explicit section
  // heading may still name the ticket's topic.
  const headingTokens = titleTokens.size > 0 ? titleTokens : ticketTokens
  return blocks.filter((block) => {
    const tokens = contextTextTokens(block.headings.map(heading => heading.text).join(' '))
    for (const token of tokens) if (headingTokens.has(token)) return true
    return false
  })
}

function renderSpecBlocks(blocks: readonly SpecBlock[]): string[] {
  const lines: string[] = []
  let previous: SpecHeading[] = []
  for (const block of blocks) {
    const headings = block.headings
    let common = 0
    while (
      common < headings.length
      && common < previous.length
      && headings[common]?.level === previous[common]?.level
      && headings[common]?.text === previous[common]?.text
    ) common += 1
    for (let index = common; index < headings.length; index += 1) {
      const heading = headings[index]
      if (heading === undefined) continue
      lines.push(`${'#'.repeat(heading.level)} ${heading.text}`, '')
    }
    lines.push(block.text, '')
    previous = headings
  }
  return lines
}

/** Input for rendering one ticket's `spec.excerpt.md`. */
export interface SpecExcerptInput {
  taskId: string
  ticketContent: string
  specContent?: string
  specPath?: string
}

/**
 * Render the deterministic spec excerpt for one ticket. Only matched
 * paragraphs are included; an empty or unmatched spec yields an explicit
 * placeholder that names the full spec path instead of copying it.
 * @param input - ticket text, optional spec text, and source paths.
 * @returns markdown content for `spec.excerpt.md`.
 */
export function renderSpecExcerpt(input: SpecExcerptInput): string {
  const lines = [`# Spec excerpt — ${input.taskId}`, '']
  if (input.specPath !== undefined) lines.push(`Source: ${input.specPath}`, '')
  if (input.specContent === undefined || input.specContent.trim() === '') {
    lines.push(
      'No feature spec is available for this ticket'
        + (input.specPath === undefined ? '' : ` at ${input.specPath}`)
        + '. This excerpt is an explicit placeholder and contains no spec text.',
    )
    return `${lines.join('\n').trimEnd()}\n`
  }
  const blocks = parseSpecBlocks(input.specContent)
  const selected = selectSpecBlocks(input.ticketContent, blocks)
  lines.push(
    'Selection: deterministic keyword overlap with the ticket title, What to build, and checklist; '
      + 'paragraphs outside the selection are omitted.',
    '',
  )
  if (selected.length === 0) {
    lines.push(
      'No spec paragraph matched this ticket by deterministic keyword overlap. '
        + `Read the full spec at ${input.specPath ?? '.scratch/<feature>/spec.md'}.`,
    )
    return `${lines.join('\n').trimEnd()}\n`
  }
  lines.push(...renderSpecBlocks(selected))
  return `${lines.join('\n').trimEnd()}\n`
}

function renderFactsMarkdown(
  taskId: string,
  ledgerPath: string,
  facts: readonly TaskContextFact[],
): string {
  const lines = [`# Confirmed facts — ${taskId}`, '', `Source: ${ledgerPath}`, '']
  if (facts.length === 0) {
    lines.push(
      'No confirmed human-origin Context record is cited by this Task Packet. '
        + 'This file is an explicit placeholder; other ledger records are intentionally omitted.',
    )
    return `${lines.join('\n').trimEnd()}\n`
  }
  lines.push('Only the confirmed human-origin Context records cited by this Task Packet are included.', '')
  for (const fact of facts) {
    lines.push(`## \`${fact.id}\``, '')
    lines.push(`- Status: ${fact.status}`)
    lines.push(`- Origin: ${fact.origin}`)
    lines.push(`- Date: ${fact.date}`)
    lines.push(`- Author: ${fact.author}`)
    const statement = fact.text.replace(/\r\n?/gu, '\n').split('\n')
    lines.push(`- Statement: ${statement[0] ?? ''}`)
    for (const continuation of statement.slice(1)) lines.push(`  ${continuation}`)
    lines.push('')
  }
  return `${lines.join('\n').trimEnd()}\n`
}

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

function placeholderContract(value: string): boolean {
  return value === ''
    || /^(?:[-–—]+|n\/?a|none|\(none\)|null|无|暂无|\(无\))$/iu.test(value)
}

/** Parsed repository table information without file-system facts. */
export interface ParsedRepositoryContractTable {
  hasContractColumn: boolean
  /** Whether the table has a `类型` / `Type` column; absent means every row is `dev`. */
  hasTypeColumn: boolean
  rows: RepositoryContractRow[]
}

function repositoryKindCell(value: string): RepositoryKind {
  const normalized = unquoteCell(value).toLocaleLowerCase()
  if (normalized.includes('契约') || normalized.startsWith('contract')) return 'contract'
  if (normalized.includes('参考') || normalized.startsWith('reference') || normalized === 'ref') return 'reference'
  // A missing or unrecognized type falls back to the writable development kind.
  return 'dev'
}

/**
 * Parse the Workspace repository table for its optional type, contract, and
 * branch columns. Both the legacy four-column table and a table with appended
 * or extended columns (for example `类型`, `契约 tag`, `Contract`) are
 * accepted; a missing or unrecognized type is `dev`, and a missing contract
 * or branch cell stays absent.
 * @param content - WORKSPACE.md content.
 * @returns parsed rows, plus whether contract and type columns exist.
 */
export function parseRepositoryContractTable(content: string): ParsedRepositoryContractTable {
  const lines = content.replace(/\r\n?/gu, '\n').split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const header = tableCells(lines[index] ?? '')
    if (header === undefined) continue
    const headerNames = header.map(cell => unquoteCell(cell).toLocaleLowerCase())
    const slotIndex = headerNames.findIndex(name => name.includes('worktree') || name === 'slot')
    if (slotIndex === -1) continue
    const separator = tableCells(lines[index + 1] ?? '')
    if (separator === undefined || !isSeparatorRow(separator)) continue
    const contractIndex = headerNames.findIndex(
      name => name.includes('契约') || name.includes('contract'),
    )
    const typeIndex = headerNames.findIndex(name => name === 'type' || name.includes('类型'))
    const branchIndex = headerNames.findIndex(name => name === 'branch' || name.includes('分支'))
    const rows: RepositoryContractRow[] = []
    for (let rowIndex = index + 2; rowIndex < lines.length; rowIndex += 1) {
      const cells = tableCells(lines[rowIndex] ?? '')
      if (cells === undefined) break
      if (isSeparatorRow(cells)) continue
      const repo = unquoteCell(cells[slotIndex] ?? '')
      if (repo === '' || repo === '—' || repo === '-') continue
      const row: RepositoryContractRow = {
        repo,
        type: typeIndex === -1 ? 'dev' : repositoryKindCell(cells[typeIndex] ?? ''),
      }
      const branch = branchIndex === -1 ? '' : unquoteCell(cells[branchIndex] ?? '')
      if (branch !== '' && !placeholderContract(branch)) row.branch = branch
      if (contractIndex !== -1) {
        const rawContract = unquoteCell(cells[contractIndex] ?? '')
        if (!placeholderContract(rawContract)) row.contract = rawContract
      }
      rows.push(row)
    }
    return {
      hasContractColumn: contractIndex !== -1,
      hasTypeColumn: typeIndex !== -1,
      rows,
    }
  }
  return { hasContractColumn: false, hasTypeColumn: false, rows: [] }
}

/**
 * Read WORKSPACE.md and parse its repository-table contract column.
 * @param workspaceRoot - canonical Workspace root.
 * @returns the table path, presence, contract column fact, and rows.
 */
export async function readRepositoryContractTable(workspaceRoot: string): Promise<RepositoryContractTable> {
  const path = join(workspaceRoot, 'WORKSPACE.md')
  const content = await optionalText(path)
  if (content === undefined) {
    return { path, present: false, hasContractColumn: false, hasTypeColumn: false, rows: [] }
  }
  const parsed = parseRepositoryContractTable(content)
  return { path, present: true, ...parsed }
}

function renderContractsMarkdown(
  taskId: string,
  table: RepositoryContractTable,
  assignedRepos: readonly string[],
): string {
  const lines = [`# Contracts — ${taskId}`, '', `Source: ${table.path} (Workspace repository table)`, '']
  if (!table.present) {
    lines.push('The Workspace repository table WORKSPACE.md is missing; no contract information is available.')
    return `${lines.join('\n').trimEnd()}\n`
  }
  if (!table.hasContractColumn) {
    lines.push(
      'No contract column is present in the Workspace repository table yet. '
        + 'This is an explicit placeholder: no contract tag is recorded for this Task.',
    )
    return `${lines.join('\n').trimEnd()}\n`
  }
  const rows: RepositoryContractRow[] = assignedRepos.length === 0
    ? [...table.rows]
    : assignedRepos.map((repo) => {
      const row = table.rows.find(candidate => candidate.repo === repo)
      return row === undefined
        ? { repo, type: 'dev' }
        : {
          repo: row.repo,
          type: row.type,
          ...(row.branch === undefined ? {} : { branch: row.branch }),
          ...(row.contract === undefined ? {} : { contract: row.contract }),
        }
    })
  if (rows.length === 0) {
    lines.push('The Workspace repository table has no rows; no contract tag is recorded for this Task.')
    return `${lines.join('\n').trimEnd()}\n`
  }
  lines.push('| Repository | Contract |')
  lines.push('| --- | --- |')
  let anyContract = false
  for (const row of rows) {
    if (row.contract !== undefined) anyContract = true
    lines.push(`| \`${row.repo}\` | ${row.contract ?? '(no contract tag recorded)'} |`)
  }
  if (!anyContract) {
    lines.push('', 'No contract tag is recorded for the repositories covered by this Task.')
  }
  return `${lines.join('\n').trimEnd()}\n`
}

/**
 * Return context file paths that are missing or are not regular files.
 * @param files - the four absolute context file paths.
 * @returns missing paths in a stable order.
 */
export async function missingTaskContextFiles(files: TaskContextFiles): Promise<string[]> {
  const missing: string[] = []
  for (const path of [files.ticket, files.specExcerpt, files.facts, files.contracts]) {
    try {
      const info = await stat(path)
      if (!info.isFile()) missing.push(path)
    } catch (error) {
      if (missingFileError(error)) missing.push(path)
      else throw error
    }
  }
  return missing
}

/**
 * Require every Task Packet context reference to exist as a regular file.
 * @param files - the four absolute context file paths.
 */
export async function assertTaskContextFiles(files: TaskContextFiles): Promise<void> {
  const missing = await missingTaskContextFiles(files)
  if (missing.length > 0) {
    throw new TaskContextError(
      'context-missing',
      `Task Packet context reference is missing or is not a file: ${missing.join(', ')}. `
        + 'The Task Packet will not cite a context path that does not exist.',
      { missing },
    )
  }
}

/**
 * Materialize (generate or refresh) one ticket's complete context subset.
 *
 * Every file is rewritten from the current ticket, spec, confirmed facts, and
 * repository table, so repeated runs replace content instead of appending
 * duplicates. The four files are verified to exist before returning.
 * @param input - ticket text, cited facts, repositories, and Workspace identity.
 * @returns the absolute paths of the written context files.
 */
export async function materializeTaskContext(input: MaterializeTaskContextInput): Promise<TaskContextFiles> {
  const files = taskContextFilePaths(input.workspaceRoot, input.feature, input.ticketNumber)
  const specPath = join(input.workspaceRoot, '.scratch', input.feature, 'spec.md')
  const [specContent, contractTable] = await Promise.all([
    optionalText(specPath),
    readRepositoryContractTable(input.workspaceRoot),
  ])
  const contents: Array<{ path: string; body: string }> = [
    { path: files.ticket, body: input.ticketContent },
    {
      path: files.specExcerpt,
      body: renderSpecExcerpt({
        taskId: input.taskId,
        ticketContent: input.ticketContent,
        ...(specContent === undefined ? {} : { specContent }),
        specPath,
      }),
    },
    {
      path: files.facts,
      body: renderFactsMarkdown(input.taskId, contextLedgerPath(input.workspaceRoot), input.facts),
    },
    {
      path: files.contracts,
      body: renderContractsMarkdown(input.taskId, contractTable, input.repos),
    },
  ]

  try {
    await mkdir(files.directory, { recursive: true })
    for (const content of contents) {
      try {
        await writeFile(content.path, content.body, 'utf8')
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        throw new TaskContextError(
          'context-write-failed',
          `Task Packet context file ${content.path} could not be written: ${reason}. `
            + 'The context reference is missing or unavailable, so validation cannot cite it.',
          { path: content.path },
        )
      }
    }
  } catch (error) {
    if (error instanceof TaskContextError) throw error
    const reason = error instanceof Error ? error.message : String(error)
    throw new TaskContextError(
      'context-write-failed',
      `Task Packet context directory ${files.directory} could not be created: ${reason}. `
        + 'The context reference is missing or unavailable, so validation cannot cite it.',
      { directory: files.directory },
    )
  }

  await assertTaskContextFiles(files)
  return files
}
