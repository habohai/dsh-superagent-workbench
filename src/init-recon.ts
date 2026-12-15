/**
 * Range 3 reconnaissance: read the existing Workspace repos and docs and
 * write one dated current-state note without touching PRD or design.
 *
 * The note is agent-inferred reconnaissance, not a confirmed decision. It is
 * written with exclusive creation so an existing same-name note is never
 * overwritten; a later run picks the next date/sequence filename.
 */

import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { currentRepoBranch } from './context-brief.js'
import { inspectWorkspaceLayout } from './workspace-layout.js'

/** Stable filename stem for current-state notes. */
export const CURRENT_STATE_NOTE_STEM = 'current-state'

const NOTES_DIRECTORY = 'docs/notes'

/** Key Workspace documents considered by reconnaissance. */
const RECON_KEY_DOCS = [
  'AGENTS.md',
  'WORKSPACE.md',
  'GLOSSARY.md',
  'docs/README.md',
  'docs/prd.md',
  'docs/design.md',
] as const

const UNRESOLVED_MARKER_DOCS = ['docs/prd.md', 'docs/design.md', 'docs/README.md'] as const

const MAX_DOC_ENTRIES = 100
const MAX_NOTE_SEQUENCE = 1000

/** One repository worktree as reconnaissance sees it. */
export interface ReconRepo {
  slot: string
  branch?: string
  listed: boolean
  isWorktree: boolean
}

/** Existing Workspace facts gathered by reconnaissance. */
export interface ReconFacts {
  title: string
  repos: ReconRepo[]
  presentDocs: string[]
  missingDocs: string[]
  docsUnderDocs: string[]
  unfilledAgentSlots: string[]
  unknownItems: string[]
}

/** Result of writing one unique current-state note. */
export interface ReconNoteResult {
  /** Workspace-relative note path. */
  relativePath: string
  /** Absolute path of the newly created note. */
  absolutePath: string
  /** Date/sequence number used by the filename. */
  sequence: number
  /** Facts the note analyzed. */
  facts: ReconFacts
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

async function readTextIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

async function collectDocs(root: string): Promise<string[]> {
  const results: string[] = []
  async function walk(relativeDir: string): Promise<void> {
    let entries
    try {
      entries = await readdir(join(root, relativeDir), { withFileTypes: true })
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return
      throw error
    }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (results.length >= MAX_DOC_ENTRIES) return
      const relative = `${relativeDir}/${entry.name}`
      if (entry.isDirectory()) await walk(relative)
      else if (entry.isFile()) results.push(relative)
    }
  }
  await walk('docs')
  return results
}

/**
 * Find `AGENTS.md` slot markers that still carry no human value.
 * @param content - whole AGENTS.md content.
 * @returns unfilled slot keys, sorted and unique.
 */
export function findUnfilledAgentSlots(content: string): string[] {
  const slots = new Set<string>()
  for (const line of content.split(/\r?\n/u)) {
    const marker = /<!--\s*wb:([^\s>]+)\s*-->/u.exec(line)
    if (marker === null) continue
    const slot = marker[1] ?? ''
    const before = line.slice(0, marker.index)
    const separator = Math.max(before.lastIndexOf('：'), before.lastIndexOf(':'))
    const value = (separator === -1 ? before : before.slice(separator + 1))
      .replace(/^\s*[-*]\s*/u, '')
      .trim()
    const hasTodo = /\bTODO\b|待补/u.test(line)
    if (value === '' || value === '待补' || hasTodo) slots.add(slot)
  }
  return [...slots].sort((left, right) => left.localeCompare(right))
}

/**
 * Gather the existing repos, docs, and unknown items a range-3 note analyzes.
 * @param root - canonical Workspace root.
 * @param title - Workspace display title.
 * @returns reconnaissance facts.
 */
export async function gatherReconFacts(root: string, title: string): Promise<ReconFacts> {
  const layout = await inspectWorkspaceLayout(root)
  const repos: ReconRepo[] = []
  for (const repo of layout.repos) {
    const current = repo.isWorktree ? await currentRepoBranch(repo.path) : undefined
    const branch = current ?? repo.branch
    repos.push({
      slot: repo.slot,
      ...(branch === undefined ? {} : { branch }),
      listed: repo.listed,
      isWorktree: repo.isWorktree,
    })
  }
  const presentDocs: string[] = []
  const missingDocs: string[] = []
  for (const candidate of RECON_KEY_DOCS) {
    if (await isFile(join(root, candidate))) presentDocs.push(candidate)
    else missingDocs.push(candidate)
  }
  const docsUnderDocs = await collectDocs(root)
  const agents = await readTextIfExists(join(root, 'AGENTS.md'))
  const unfilledAgentSlots = agents === undefined ? [] : findUnfilledAgentSlots(agents)

  const unknownItems: string[] = []
  for (const missing of layout.missing) unknownItems.push(`Workspace layout item is missing: ${missing}.`)
  for (const repo of repos) {
    if (!repo.listed) {
      unknownItems.push(`Repository worktree \`${repo.slot}\` exists but is not listed in WORKSPACE.md.`)
    }
    if (!repo.isWorktree) {
      unknownItems.push(`Repository slot \`${repo.slot}\` is not a detectable Git worktree.`)
    }
  }
  if (repos.length === 0) {
    unknownItems.push('No repository worktrees were found (the Workspace is docs-only).')
  }
  for (const doc of ['docs/prd.md', 'docs/design.md']) {
    if (missingDocs.includes(doc)) unknownItems.push(`${doc} does not exist yet; the requirement is not documented there.`)
  }
  for (const slot of unfilledAgentSlots) {
    unknownItems.push(`AGENTS.md slot \`${slot}\` is still unfilled (待补).`)
  }
  for (const doc of UNRESOLVED_MARKER_DOCS) {
    if (!presentDocs.includes(doc)) continue
    const content = await readTextIfExists(join(root, doc))
    if (content !== undefined && /\bTODO\b|待补/u.test(content)) {
      unknownItems.push(`${doc} still contains unresolved TODO/待补 markers.`)
    }
  }
  return {
    title,
    repos,
    presentDocs,
    missingDocs,
    docsUnderDocs,
    unfilledAgentSlots,
    unknownItems,
  }
}

function renderList(items: readonly string[], empty: string): string {
  return items.length === 0 ? empty : items.join(', ')
}

/**
 * Render one current-state note. Every finding is explicitly agent-inferred.
 * @param facts - Workspace facts gathered for reconnaissance.
 * @param date - local calendar date in YYYY-MM-DD form.
 * @param relativePath - Workspace-relative path of the note itself.
 * @returns the note body.
 */
export function renderCurrentStateNote(facts: ReconFacts, date: string, relativePath: string): string {
  const lines: string[] = [
    `# Current state — ${facts.title}`,
    '',
    `- Date: ${date}`,
    '- Initialization range: 3 (Reconnaissance / current-state notes only)',
    `- Note: ${relativePath}`,
    '',
    '> Agent-inferred reconnaissance. Every finding, observation, and unknown item in this note is an agent inference, not a confirmed decision, until a human confirms it. This reconnaissance creates no PRD and changes no design.',
    '',
    '## Repositories',
    '',
  ]
  if (facts.repos.length === 0) {
    lines.push('- No repository worktrees were found (docs-only Workspace).')
  } else {
    for (const repo of facts.repos) {
      lines.push(
        `- \`${repo.slot}\`: branch \`${repo.branch ?? 'unknown'}\`; `
        + `${repo.listed ? 'listed in WORKSPACE.md' : 'not listed in WORKSPACE.md'}; `
        + `${repo.isWorktree ? 'Git worktree detected' : 'Git worktree not detected'}`,
      )
    }
  }
  lines.push(
    '',
    '## Documents',
    '',
    `- Present: ${renderList(facts.presentDocs, '(none)')}`,
    `- Missing: ${renderList(facts.missingDocs, '(none)')}`,
    `- Docs under docs/: ${renderList(facts.docsUnderDocs, '(none)')}`,
    `- Unfilled AGENTS.md slots: ${renderList(facts.unfilledAgentSlots, '(none)')}`,
    '',
    '## Unknown items',
    '',
  )
  if (facts.unknownItems.length === 0) {
    lines.push('- No unknown items were detected by this static reconnaissance; a human should still confirm the state.')
  } else {
    for (const item of facts.unknownItems) lines.push(`- [agent-inferred] ${item}`)
  }
  lines.push(
    '',
    '> Findings remain agent-inferred until a human confirms them; no confirmed Context record was created for them.',
    '',
  )
  return lines.join('\n')
}

/**
 * Write one unique dated current-state note with exclusive creation.
 * @param root - canonical Workspace root.
 * @param title - Workspace display title.
 * @param date - local calendar date in YYYY-MM-DD form.
 * @returns the newly created note path and the facts it analyzed.
 */
export async function writeCurrentStateNote(
  root: string,
  title: string,
  date: string,
): Promise<ReconNoteResult> {
  const facts = await gatherReconFacts(root, title)
  const notesDir = join(root, NOTES_DIRECTORY)
  await mkdir(notesDir, { recursive: true })
  for (let sequence = 1; sequence <= MAX_NOTE_SEQUENCE; sequence += 1) {
    const fileName = sequence === 1
      ? `${date}-${CURRENT_STATE_NOTE_STEM}.md`
      : `${date}-${CURRENT_STATE_NOTE_STEM}-${sequence}.md`
    const relativePath = `${NOTES_DIRECTORY}/${fileName}`
    const absolutePath = join(notesDir, fileName)
    const content = renderCurrentStateNote(facts, date, relativePath)
    try {
      await writeFile(absolutePath, content, { encoding: 'utf8', flag: 'wx' })
      return { relativePath, absolutePath, sequence, facts }
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') continue
      throw error
    }
  }
  throw new Error(`Could not allocate a unique current-state note filename for ${date}.`)
}
