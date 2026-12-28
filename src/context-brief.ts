/**
 * The bounded context brief for a bound Workspace Domain Lead.
 *
 * A brief has four fixed parts: Workspace identity/path, repositories and
 * their current branches, key documents plus a complete index pointer, and at
 * most the five most recent context records. Only human-confirmed decisions
 * may enter the confirmed area; pending questions keep their origin; superseded
 * records never appear; PR state, chat logs, and Worker content are never read.
 *
 * Budget enforcement uses the official Host token meter (through the caller's
 * `measure` callback) and truncates in this fixed order: the oldest records
 * first (keeping at least the newest), then the key-document detail, then the
 * remaining record bodies, and only as a last resort the record section and
 * skeleton fields. The docs-index and full-ledger pointers are always kept.
 *
 * Product decision (T03 residual): an agent-inferred records may not remove a
 * human-confirmed decision. The write path rejects an agent-inferred record
 * superseding a confirmed record. Legacy files may still contain such a
 * supersession; the brief then treats the human-confirmed record as active and
 * reports the inconsistency, because a confirmed record is superseded only by
 * a human-confirmed record.
 */

import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm/types'
import { parseContextLedger } from './context-ledger-format.js'
import { CONTEXT_LEDGER_RELATIVE_PATH } from './context-record.js'
import type { ContextOrigin, StoredContextRecord } from './context-record.js'
import { inspectWorkspaceLayout } from './workspace-layout.js'

/** Hard token budget for one context brief. */
export const CONTEXT_BRIEF_BUDGET_TOKENS = 500

/** Plugin-unique message source kind used to prove one injection in the Session log. */
export const CONTEXT_BRIEF_SOURCE_KIND = 'superagent-context-brief' as const

/** Maximum number of recent context records shown in one brief. */
export const CONTEXT_BRIEF_MAX_RECORDS = 5

/** Workspace document index pointer kept in every brief. */
export const CONTEXT_BRIEF_DOCS_INDEX = 'WORKSPACE.md'

/** Candidate key documents, in display order; only existing ones are listed. */
export const CONTEXT_BRIEF_KEY_DOCS = [
  'AGENTS.md',
  'WORKSPACE.md',
  'GLOSSARY.md',
  'docs/README.md',
  'docs/prd.md',
  'docs/design.md',
] as const

/** Source carried by every injected context brief. */
export interface ContextBriefSource {
  readonly kind: 'superagent-context-brief'
  readonly workspaceRoot: string
}

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'superagent-context-brief': ContextBriefSource
  }
}

/**
 * Recognize the plugin's own brief source on a logged message.
 * @param source - message source from a Session log or inbox.
 * @returns whether it is the plugin's context brief source.
 */
export function isContextBriefSource(source: unknown): source is ContextBriefSource {
  if (source === null || typeof source !== 'object') return false
  const candidate = source as { kind?: unknown; workspaceRoot?: unknown }
  return candidate.kind === CONTEXT_BRIEF_SOURCE_KIND && typeof candidate.workspaceRoot === 'string'
}

/**
 * Construct the exact message that injection and token measurement use.
 * @param text - rendered brief text.
 * @param workspaceRoot - canonical Workspace root stored on the source.
 * @returns a frozen user message with the plugin-unique source.
 */
export function createContextBriefMessage(text: string, workspaceRoot: string): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: CONTEXT_BRIEF_SOURCE_KIND, workspaceRoot },
  })
}

/** Repository entry shown in a brief. */
export interface ContextBriefRepo {
  slot: string
  branch?: string
}

/** Facts gathered from the Workspace used to render one brief. */
export interface ContextBriefData {
  root: string
  title: string
  repos: ContextBriefRepo[]
  keyDocs: string[]
  records: StoredContextRecord[]
  ledgerWarnings: string[]
}

/** One active context record as the brief shows it. */
export interface ContextBriefRecord {
  id: string
  date: string
  origin: ContextOrigin
  status: 'confirmed' | 'pending'
  statement: string
  area: 'confirmed' | 'pending'
  /** Ledger position used to order records with the same date. */
  order: number
}

/** Classified records and any legacy inconsistency warnings. */
export interface ContextBriefRecordSelection {
  entries: ContextBriefRecord[]
  warnings: string[]
}

/** Rendering controls used by the budget-fitting loop. */
export interface ContextBriefRenderOptions {
  /** Include the key-document detail list (the docs index pointer stays). */
  includeDocsDetail?: boolean
  /** How many of the newest entries to show. */
  recordCount?: number
  /** Maximum characters kept from each record statement; 0 omits it. */
  maxStatementChars?: number
  /** Maximum repositories shown in the repo line; omitted means all. */
  repoLimit?: number
  /** Maximum characters kept from the Workspace title. */
  titleMaxChars?: number
  /** Maximum characters kept from the Workspace root path. */
  rootMaxChars?: number
}

/** Result of fitting one brief to the token budget. */
export interface ContextBriefFitResult {
  text: string
  tokens: number
}

/** Normalize one record statement for single-line display. */
function compactStatement(statement: string): string {
  return statement.replace(/\s+/gu, ' ').trim()
}

/**
 * Truncate display text to a character bound, marking the cut.
 * @param text - source text.
 * @param maxChars - maximum retained characters; 0 drops all text.
 * @returns the source or a bounded prefix ending in an ellipsis.
 */
export function truncateBriefText(text: string, maxChars: number | undefined): string {
  if (maxChars === undefined) return text
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`
}

async function readGitRef(gitDir: string): Promise<string | undefined> {
  try {
    const head = (await readFile(join(gitDir, 'HEAD'), 'utf8')).trim()
    if (head.startsWith('ref: ')) {
      const ref = head.slice(5).trim()
      return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
    }
    return /^[0-9a-f]{7,40}$/iu.test(head) ? head.slice(0, 12) : undefined
  } catch {
    return undefined
  }
}

/**
 * Read the branch currently checked out in one repository worktree. Linked
 * worktrees store a `gitdir:` pointer; main checkouts store a `.git` directory.
 * @param repoPath - repository worktree directory.
 * @returns the current branch (or short detached commit), or undefined.
 */
export async function currentRepoBranch(repoPath: string): Promise<string | undefined> {
  try {
    const dotGit = join(repoPath, '.git')
    const info = await stat(dotGit)
    if (info.isFile()) {
      const content = await readFile(dotGit, 'utf8')
      const match = /^gitdir:\s*(.+?)\s*$/mu.exec(content)
      if (match === null) return undefined
      const raw = match[1] ?? ''
      const gitDir = isAbsolute(raw) ? raw : resolve(repoPath, raw)
      return await readGitRef(gitDir)
    }
    if (!info.isDirectory()) return undefined
    return await readGitRef(dotGit)
  } catch {
    return undefined
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

/**
 * Gather the current Workspace facts used by injection and on-demand reads.
 * @param root - canonical Workspace root.
 * @param title - Workspace display title.
 * @returns repositories, key documents, raw context records, and warnings.
 */
export async function loadContextBriefData(root: string, title: string): Promise<ContextBriefData> {
  const layout = await inspectWorkspaceLayout(root)
  const repos: ContextBriefRepo[] = []
  for (const repo of layout.repos) {
    const branch = repo.isWorktree ? await currentRepoBranch(repo.path) : undefined
    const effective = branch ?? repo.branch
    repos.push({ slot: repo.slot, ...(effective === undefined ? {} : { branch: effective }) })
  }
  const keyDocs: string[] = []
  for (const candidate of CONTEXT_BRIEF_KEY_DOCS) {
    if (await fileExists(join(root, candidate))) keyDocs.push(candidate)
  }

  let content = ''
  try {
    content = await readFile(join(root, CONTEXT_LEDGER_RELATIVE_PATH), 'utf8')
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) {
      return {
        root,
        title,
        repos,
        keyDocs,
        records: [],
        ledgerWarnings: [`Context ledger could not be read: ${error instanceof Error ? error.message : String(error)}`],
      }
    }
  }

  let records: StoredContextRecord[] = []
  const ledgerWarnings: string[] = []
  if (content !== '') {
    try {
      records = parseContextLedger(content).records.map(entry => entry.record)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      ledgerWarnings.push(`Context ledger could not be parsed: ${message.slice(0, 200)}`)
    }
  }
  return { root, title, repos, keyDocs, records, ledgerWarnings }
}

/**
 * Apply the brief's authority and status filter to ledger records.
 *
 * A human-confirmed record marked superseded is active unless its superseding
 * record is itself human-confirmed; an inconsistent legacy supersession is
 * flagged. Agent-inferred records never enter the confirmed area, and a legacy
 * agent-inferred record marked confirmed is excluded with a warning.
 * @param records - records in ledger order.
 * @returns active entries sorted newest first and warnings.
 */
export function classifyContextRecords(
  records: readonly StoredContextRecord[],
): ContextBriefRecordSelection {
  const byId = new Map<string, StoredContextRecord>()
  for (const record of records) byId.set(record.id, record)
  const entries: ContextBriefRecord[] = []
  const warnings: string[] = []
  records.forEach((record, order) => {
    if (record.status === 'superseded') {
      if (record.origin !== 'human-confirmed') return
      const superseder = record.supersededBy === undefined ? undefined : byId.get(record.supersededBy)
      if (superseder !== undefined && superseder.origin === 'human-confirmed') return
      const by = record.supersededBy === undefined ? 'unknown' : record.supersededBy
      const origin = superseder?.origin ?? 'missing'
      warnings.push(
        `Legacy flag: ${record.id} was marked superseded by ${by} (${origin}); treated as an active human-confirmed decision.`,
      )
      entries.push({
        id: record.id,
        date: record.date,
        origin: record.origin,
        status: 'confirmed',
        statement: record.statement,
        area: 'confirmed',
        order,
      })
      return
    }
    if (record.status === 'confirmed') {
      if (record.origin !== 'human-confirmed') {
        warnings.push(
          `Legacy flag: agent-inferred record ${record.id} has confirmed status and is excluded from confirmed decisions.`,
        )
        return
      }
      entries.push({
        id: record.id,
        date: record.date,
        origin: record.origin,
        status: 'confirmed',
        statement: record.statement,
        area: 'confirmed',
        order,
      })
      return
    }
    entries.push({
      id: record.id,
      date: record.date,
      origin: record.origin,
      status: 'pending',
      statement: record.statement,
      area: 'pending',
      order,
    })
  })
  entries.sort((left, right) => (
    left.date === right.date ? right.order - left.order : right.date.localeCompare(left.date)
  ))
  return { entries, warnings }
}

function repoLine(repos: readonly ContextBriefRepo[], repoLimit: number | undefined): string {
  const limit = repoLimit === undefined ? repos.length : Math.max(0, Math.min(repoLimit, repos.length))
  const shown = repos.slice(0, limit).map(repo => (
    repo.branch === undefined ? repo.slot : `${repo.slot}@${repo.branch}`
  ))
  const hidden = repos.length - limit
  if (shown.length === 0) {
    return hidden === 0 ? 'none' : `(${repos.length} total; see ${CONTEXT_BRIEF_DOCS_INDEX})`
  }
  return `${shown.join('; ')}${hidden > 0 ? ` (+${hidden} more; see ${CONTEXT_BRIEF_DOCS_INDEX})` : ''}`
}

function renderRecordLine(record: ContextBriefRecord, maxStatementChars: number | undefined): string {
  const statement = truncateBriefText(compactStatement(record.statement), maxStatementChars)
  const head = `- ${record.id} [${record.status}, ${record.origin}]`
  return statement === '' ? head : `${head} ${statement}`
}

/**
 * Render a brief from gathered facts under the given budget controls.
 * @param data - Workspace facts.
 * @param selection - classified context records and legacy warnings.
 * @param options - truncation controls.
 * @returns the rendered brief text.
 */
export function renderContextBrief(
  data: ContextBriefData,
  selection: ContextBriefRecordSelection,
  options: ContextBriefRenderOptions = {},
): string {
  const lines: string[] = []
  lines.push('[superagent context brief] Not authorization or a task assignment.')
  const title = truncateBriefText(data.title, options.titleMaxChars)
  const root = truncateBriefText(data.root, options.rootMaxChars)
  lines.push(`Workspace: ${title}`)
  lines.push(`Root: ${root}`)
  lines.push(`Repos: ${repoLine(data.repos, options.repoLimit)}`)
  if (options.includeDocsDetail !== false) {
    lines.push(`Key docs: ${data.keyDocs.length === 0 ? 'none' : data.keyDocs.join(', ')}`)
  }
  lines.push(`Docs index: ${CONTEXT_BRIEF_DOCS_INDEX}`)
  lines.push(`Context ledger (full records): ${CONTEXT_LEDGER_RELATIVE_PATH}`)

  const warnings = [...data.ledgerWarnings, ...selection.warnings]
  if (warnings.length > 0) {
    lines.push(`Warnings: ${warnings.join(' ')}`)
  }

  const recordCount = options.recordCount ?? Math.min(CONTEXT_BRIEF_MAX_RECORDS, selection.entries.length)
  const shown = selection.entries.slice(0, Math.max(0, recordCount))
  const confirmed = shown.filter(record => record.area === 'confirmed')
  const pending = shown.filter(record => record.area === 'pending')
  if (confirmed.length > 0) {
    lines.push('Confirmed decisions (human-confirmed only):')
    for (const record of confirmed) lines.push(renderRecordLine(record, options.maxStatementChars))
  }
  if (pending.length > 0) {
    lines.push('Pending questions (with origin):')
    for (const record of pending) lines.push(renderRecordLine(record, options.maxStatementChars))
  }
  return `${lines.join('\n')}\n`
}

function clampToBudget(text: string, measure: (text: string) => number, budget: number): string {
  let low = 0
  let high = text.length
  let best = 0
  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    if (measure(text.slice(0, middle)) <= budget) {
      best = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return text.slice(0, best)
}

/**
 * Fit one brief to the hard token budget in the documented truncation order.
 * @param data - Workspace facts.
 * @param measure - official token meter measurement of the exact candidate message.
 * @param budget - maximum tokens; defaults to 500.
 * @returns fitted brief text and its measured token count.
 */
export function fitContextBrief(
  data: ContextBriefData,
  measure: (text: string) => number,
  budget: number = CONTEXT_BRIEF_BUDGET_TOKENS,
): ContextBriefFitResult {
  const selection = classifyContextRecords(data.records)
  const render = (options: ContextBriefRenderOptions): string => renderContextBrief(data, selection, options)
  const state: ContextBriefRenderOptions = {
    includeDocsDetail: true,
    recordCount: Math.min(CONTEXT_BRIEF_MAX_RECORDS, selection.entries.length),
  }
  let text = render(state)
  let tokens = measure(text)

  // 1. Drop the oldest records first, keeping at least the newest record.
  while (tokens > budget && (state.recordCount ?? 0) > 1) {
    state.recordCount = (state.recordCount ?? 0) - 1
    text = render(state)
    tokens = measure(text)
  }

  // 2. Compress the key-document detail while keeping the docs index pointer.
  if (tokens > budget) {
    state.includeDocsDetail = false
    text = render(state)
    tokens = measure(text)
  }

  // 3. Compress the remaining record body, keeping id, status, and origin.
  if (tokens > budget && (state.recordCount ?? 0) > 0) {
    const longest = Math.max(
      0,
      ...selection.entries
        .slice(0, state.recordCount ?? 0)
        .map(record => compactStatement(record.statement).length),
    )
    let low = 0
    let high = longest
    let best = 0
    while (low <= high) {
      const middle = Math.floor((low + high) / 2)
      state.maxStatementChars = middle
      if (measure(render(state)) <= budget) {
        best = middle
        low = middle + 1
      } else {
        high = middle - 1
      }
    }
    state.maxStatementChars = best
    text = render(state)
    tokens = measure(text)
  }

  // 4. Drop the record section entirely; all records stay reachable through the ledger pointer.
  if (tokens > budget && (state.recordCount ?? 0) > 0) {
    state.recordCount = 0
    text = render(state)
    tokens = measure(text)
  }

  // 5. Last-resort skeleton compression: repositories, then title/root length.
  if (tokens > budget && data.repos.length > 0) {
    for (let limit = data.repos.length - 1; limit >= 0 && tokens > budget; limit -= 1) {
      state.repoLimit = limit
      text = render(state)
      tokens = measure(text)
    }
  }
  if (tokens > budget) {
    let low = 0
    let high = data.title.length
    let best = 0
    while (low <= high) {
      const middle = Math.floor((low + high) / 2)
      state.titleMaxChars = middle
      if (measure(render(state)) <= budget) {
        best = middle
        low = middle + 1
      } else {
        high = middle - 1
      }
    }
    state.titleMaxChars = best
    text = render(state)
    tokens = measure(text)
  }
  if (tokens > budget) {
    let low = 0
    let high = data.root.length
    let best = 0
    while (low <= high) {
      const middle = Math.floor((low + high) / 2)
      state.rootMaxChars = middle
      if (measure(render(state)) <= budget) {
        best = middle
        low = middle + 1
      } else {
        high = middle - 1
      }
    }
    state.rootMaxChars = best
    text = render(state)
    tokens = measure(text)
  }

  // Absolute safeguard for pathological path or title lengths.
  if (tokens > budget) {
    text = clampToBudget(text, measure, budget)
    tokens = measure(text)
  }
  return { text, tokens }
}
