/**
 * Recognition and scaffolding of the Workbench layout.
 *
 * Inspection is read-only: it recognizes the root entry files, `docs/`, the
 * `WORKSPACE.md` repository table, and the repository worktrees beside them.
 */

import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const AGENTS_FILE = 'AGENTS.md'
export const WORKSPACE_INDEX = 'WORKSPACE.md'
export const GLOSSARY_FILE = 'GLOSSARY.md'
export const DOCS_DIR = 'docs'

export const REQUIRED_FILES = [AGENTS_FILE, WORKSPACE_INDEX, GLOSSARY_FILE] as const
export const REPOSITORY_TABLE_HEADING = '## 仓库工作树'
export const REPOSITORY_TABLE_COLUMNS = ['Worktree', '真实仓库', '分支', '目录'] as const

export interface WorkspaceIndexRepo {
  slot: string
  repository: string
  branch: string
}

export interface ParsedWorkspaceIndex {
  title?: string
  tablePresent: boolean
  repos: WorkspaceIndexRepo[]
}

export interface RepoWorktree {
  slot: string
  path: string
  branch?: string
  listed: boolean
  isWorktree: boolean
}

export interface WorkspaceLayoutReport {
  root: string
  title?: string
  valid: boolean
  missing: string[]
  repos: RepoWorktree[]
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
  const repos: WorkspaceIndexRepo[] = []
  const header = `| ${REPOSITORY_TABLE_COLUMNS.join(' | ')} |`
  let inSection = false
  let headerSeen = false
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
    if (!inSection) continue
    if (trimmed === header) {
      headerSeen = true
      continue
    }
    if (!headerSeen) continue
    const match = /^\|\s*`([^`]+)`\s*\|\s*`([^`]*)`\s*\|\s*`([^`]*)`\s*\|/u.exec(trimmed)
    if (match === null) continue
    repos.push({
      slot: match[1] ?? '',
      repository: match[2] ?? '',
      branch: match[3] ?? '',
    })
  }
  return {
    ...(title === undefined || title === '' ? {} : { title }),
    tablePresent: headerSeen,
    repos,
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

  let index: ParsedWorkspaceIndex = { tablePresent: false, repos: [] }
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

/** Render the generated Workspace index before any repository worktree exists. */
export function workspaceIndexTemplate(title: string): string {
  return `# ${title}

## 仓库工作树

| ${REPOSITORY_TABLE_COLUMNS.join(' | ')} |
| ${REPOSITORY_TABLE_COLUMNS.map(() => '---').join(' | ')} |
| — | — | — | — |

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
