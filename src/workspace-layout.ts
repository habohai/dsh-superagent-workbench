/**
 * Recognition and scaffolding of the Workbench layout.
 *
 * Inspection is read-only: it recognizes the root entry files, `docs/`, the
 * `WORKSPACE.md` repository table, and the repository worktrees beside them.
 */

import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { RepositoryKind } from './repository-state-contract.js'
import {
  REPOSITORY_TABLE_HEADING,
  parseRepositoryTable,
  renderRepositoryTable,
} from './repository-table.js'

export const AGENTS_FILE = 'AGENTS.md'
export const WORKSPACE_INDEX = 'WORKSPACE.md'
export const GLOSSARY_FILE = 'GLOSSARY.md'
export const DOCS_DIR = 'docs'

export const REQUIRED_FILES = [AGENTS_FILE, WORKSPACE_INDEX, GLOSSARY_FILE] as const

export {
  LEGACY_REPOSITORY_TABLE_COLUMNS,
  REPOSITORY_TABLE_COLUMNS,
  REPOSITORY_TABLE_HEADING,
  REPOSITORY_TABLE_MARKER,
  REPOSITORY_TABLE_VERSION,
} from './repository-table.js'

/** One repository row as read from `WORKSPACE.md` (v2 type + contract tag). */
export interface WorkspaceIndexRepo {
  slot: string
  repository: string
  branch: string
  /** Declared repository kind; a legacy four-column row is `dev`. */
  type: RepositoryKind
  /** Contract tag declared in the v2 `契约 tag` column, when one is recorded. */
  contract?: string
}

export interface ParsedWorkspaceIndex {
  title?: string
  tablePresent: boolean
  repos: WorkspaceIndexRepo[]
  /** Repository table schema version: `2` with the v2 marker, `1` for legacy. */
  tableVersion?: 1 | 2
  /** Read-compatible warnings (for example a missing v2 version marker). */
  warnings: string[]
}

export interface RepoWorktree {
  slot: string
  path: string
  branch?: string
  listed: boolean
  isWorktree: boolean
  /** Declared kind for a listed repository; unlisted worktrees have no table row. */
  type?: RepositoryKind
  /** Contract tag of a listed contract repository, when the table records one. */
  contract?: string
}

export interface WorkspaceLayoutReport {
  root: string
  title?: string
  valid: boolean
  missing: string[]
  repos: RepoWorktree[]
  /** Repository table schema version recognized during layout detection. */
  repositoryTableVersion?: 1 | 2
  /** Read-compatible repository-table warnings; they never make a layout invalid. */
  warnings: string[]
}

type EntryKind = 'file' | 'directory' | 'missing' | 'other'

async function entryKind(path: string): Promise<EntryKind> {
  try {
    const info = await stat(path)
    if (info.isFile()) return 'file'
    if (info.isDirectory()) return 'directory'
    return 'other'
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return 'missing'
    throw error
  }
}

function safeSlot(slot: string): boolean {
  return slot !== ''
    && slot !== '.'
    && slot !== '..'
    && slot !== DOCS_DIR
    && !slot.includes('/')
    && !slot.includes('\\')
    && !slot.startsWith('.')
}

/**
 * Read the title and repository table from `WORKSPACE.md`.
 * @param content - whole index document.
 * @returns parsed title, table presence, and listed repositories.
 */
export function parseWorkspaceIndex(content: string): ParsedWorkspaceIndex {
  let title
  const sectionLines: string[] = []
  let inSection = false
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (title === undefined && trimmed.startsWith('# ')) {
      title = trimmed.slice(2).trim()
      continue
    }
    if (trimmed.startsWith('## ')) {
      inSection = trimmed === REPOSITORY_TABLE_HEADING
      continue
    }
    if (inSection) sectionLines.push(line)
  }
  const parsed = parseRepositoryTable(sectionLines.join('\n'))
  return {
    ...(title === undefined || title === '' ? {} : { title }),
    tablePresent: parsed.present,
    repos: parsed.rows.map(row => ({
      slot: row.slot,
      repository: row.repository,
      branch: row.branch,
      type: row.type,
      ...(row.contract === undefined ? {} : { contract: row.contract }),
    })),
    ...(parsed.version === undefined ? {} : { tableVersion: parsed.version }),
    warnings: parsed.warnings.map(warning => warning.message),
  }
}

/**
 * Inspect one existing directory as a Workbench Workspace without writing.
 * @param root - existing Workspace root.
 * @returns presence, missing-item, and repository-worktree facts.
 */
export async function inspectWorkspaceLayout(root: string): Promise<WorkspaceLayoutReport> {
  if (await entryKind(root) !== 'directory') {
    throw new Error(`Workspace root is not a directory: ${root}`)
  }
  const missing: string[] = []
  for (const file of REQUIRED_FILES) {
    if (await entryKind(join(root, file)) !== 'file') missing.push(file)
  }
  if (await entryKind(join(root, DOCS_DIR)) !== 'directory') missing.push(`${DOCS_DIR}/`)

  let index: ParsedWorkspaceIndex = { tablePresent: false, repos: [], warnings: [] }
  if (!missing.includes(WORKSPACE_INDEX)) {
    index = parseWorkspaceIndex(await readFile(join(root, WORKSPACE_INDEX), 'utf8'))
    if (!index.tablePresent) missing.push('WORKSPACE.md repository table')
  }

  const discovered = new Set<string>()
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === DOCS_DIR || entry.name.startsWith('.')) continue
    const gitKind = await entryKind(join(root, entry.name, '.git'))
    if (gitKind === 'file' || gitKind === 'directory') discovered.add(entry.name)
  }

  const listed = new Set<string>()
  const repos: RepoWorktree[] = []
  for (const row of index.repos) {
    if (listed.has(row.slot)) continue
    listed.add(row.slot)
    if (!safeSlot(row.slot)) {
      missing.push(`repository worktree ${JSON.stringify(row.slot)} is not a safe slot name`)
      continue
    }
    const path = join(root, row.slot)
    let isWorktree = false
    if (await entryKind(path) !== 'directory') {
      missing.push(`repository worktree ${row.slot}`)
    } else if (await entryKind(join(path, '.git')) !== 'file' && await entryKind(join(path, '.git')) !== 'directory') {
      missing.push(`repository worktree ${row.slot} is not a Git worktree`)
    } else {
      isWorktree = true
    }
    repos.push({
      slot: row.slot,
      path,
      ...(row.branch === '' ? {} : { branch: row.branch }),
      listed: true,
      isWorktree,
      type: row.type,
      ...(row.contract === undefined ? {} : { contract: row.contract }),
    })
  }
  for (const slot of [...discovered].sort((left, right) => left.localeCompare(right))) {
    if (listed.has(slot)) continue
    repos.push({ slot, path: join(root, slot), listed: false, isWorktree: true })
  }

  return {
    root,
    ...(index.title === undefined ? {} : { title: index.title }),
    valid: missing.length === 0,
    missing,
    repos,
    ...(index.tableVersion === undefined ? {} : { repositoryTableVersion: index.tableVersion }),
    warnings: index.warnings,
  }
}

/** Render the minimal Workspace entry file with unanswered slots. */
export function agentsTemplate(title: string): string {
  return `# ${title}

> 仓库表见 \`WORKSPACE.md\`，文档见 \`docs/\`。

## 它是什么

<!-- 一到三句：谁在什么场景下用它，解决什么问题。 -->

## 产品原型

- 原型：<!-- wb:proto.link --> <!-- TODO -->

## 测试环境

- 前端：<!-- wb:test.env.front --> <!-- TODO -->
- 后端：<!-- wb:test.env.back --> <!-- TODO -->
- 账号：<!-- wb:test.env.creds --> <!-- TODO -->

## 怎么启动

<!-- wb:repo.start --> <!-- TODO -->

## 约定与禁忌

<!-- wb:conventions --> <!-- TODO -->
`
}

/** Render the minimal glossary convention file. */
export function glossaryTemplate(): string {
  return `# 词汇表

> 项目里容易被说岔的词，只在这里定义。
`
}

/**
 * Render the generated Workspace index before any repository worktree exists.
 * The table carries the v2 version marker, the type column, and the contract
 * tag column; an empty table uses one placeholder row.
 */
export function workspaceIndexTemplate(title: string): string {
  return `# ${title}

## 仓库工作树

${renderRepositoryTable([])}

## 文档

- （尚未写入文档）

## 目录约定

- PR 评审与提问：\`docs/pr/<pr>/review-<agent>.md\`
- 文档统一放在 \`docs/\`。
`
}

async function writeIfMissing(path: string, content: string): Promise<void> {
  try {
    await writeFile(path, content, { encoding: 'utf8', flag: 'wx' })
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')) throw error
  }
}

/**
 * Write the minimal layout of a new Workspace without creating PRD/design
 * drafts or initialization content.
 * @param root - new Workspace directory.
 * @param title - display title.
 */
export async function scaffoldWorkspace(root: string, title: string): Promise<void> {
  await mkdir(root, { recursive: true })
  await mkdir(join(root, DOCS_DIR), { recursive: true })
  await writeIfMissing(join(root, AGENTS_FILE), agentsTemplate(title))
  await writeIfMissing(join(root, WORKSPACE_INDEX), workspaceIndexTemplate(title))
  await writeIfMissing(join(root, GLOSSARY_FILE), glossaryTemplate())
}
