/**
 * Read-only recognition of an old Workbench directory for the
 * `superagent_workspace migrate` preview, plus the pure helpers its confirmed
 * apply (`migrate` with `confirmed: true`) needs.
 *
 * The preview never writes. It only stats directories and reads text files
 * (`WORKSPACE.md`, `.dsh-workspace.json`, and Git metadata such as `HEAD`), so
 * neither a directory nor a table row is created and the old directory's bytes
 * stay unchanged. No Git process runs either, which keeps even the index and
 * stat cache untouched.
 *
 * Applying a preview is a separate Host operation: it creates the new
 * Workspace and lands these rows through `add-repositories`. The token helper
 * here binds a human confirmation to the exact old directory, target, title,
 * and rows that were previewed.
 *
 * The recognized rows follow the five-level priority of the specification
 * (an earlier level wins on a conflict; later levels only fill facts an earlier
 * one did not state):
 *
 * 1. A `WORKSPACE.md` repository table marked `<!-- workbench-repo-table: v2 -->`
 *    (its `类型` column decides the type).
 * 2. `.dsh-workspace.json`: every `refs[]` item is a `reference`, and
 *    `repos{<slot>}.kind` decides that slot's type; `integrationBranch` is a
 *    branch hint.
 * 3. The legacy `参考仓库（只读）` table of the old `WORKSPACE.md` (its slots are
 *    `reference`).
 * 4. Git repositories under `refs/` (worktree or clone) are `reference`.
 * 5. Every other Git worktree/clone under the old directory root is `dev`.
 *
 * Source resolution follows the specification too: `repos{}.source` /
 * `refs[].source` first, then the real repository a `gitdir:` gitfile points
 * at, then the old table's `真实仓库` column.
 *
 * The branch is resolved exactly once per row, in this order, and that one
 * result is what the preview renders, what `git clone --branch` receives, and
 * what the new `WORKSPACE.md` records:
 *
 * 1. the branch the old directory's repository stood on at read time (its
 *    `HEAD`; a migration reuses the branch of the old worktree);
 * 2. an explicit `repos{}.branch` / `refs[].branch` in `.dsh-workspace.json`;
 * 3. the old v2-marked table's `分支` column;
 * 4. the legacy `参考仓库（只读）` table's branch cell;
 * 5. `repos{}.integrationBranch`, only when no other source names a branch.
 *
 * A row resolved from `integrationBranch` is marked as such
 * (`branchSource: 'integration-branch'`) and the preview says it will check
 * out the integration branch, so it is never mixed unlabelled into the same
 * branch column as the worktree's current branch. A row with no resolved
 * branch stays empty and is refused by the apply instead of silently cloning
 * the source's default branch.
 */

import { createHash } from 'node:crypto'
import { readFile, readdir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isSafeRepositorySlot } from './repository-add.js'
import type { RepositoryAddRequest } from './repository-add-contract.js'
import { parseRepositoryTable, REPOSITORY_TABLE_MARKER } from './repository-table.js'
import { isRepositoryKind } from './repository-state-contract.js'
import type { RepositoryKind } from './repository-state-contract.js'
import { DOCS_DIR, WORKSPACE_INDEX } from './workspace-layout.js'

/** Name of the old plugin's machine-readable Workspace metadata file. */
export const WORKSPACE_METADATA_FILE = '.dsh-workspace.json'

/** Directory of read-only reference repositories in an old Workbench layout. */
export const LEGACY_REFS_DIR = 'refs'

/** Priority of the recognition source: 1 is the highest, 5 the fallback. */
export type MigrationPriority = 1 | 2 | 3 | 4 | 5

/** Stable identifier of one recognition source. */
export type MigrationRecognitionId =
  | 'workbench-repo-table-v2'
  | 'dsh-workspace-json'
  | 'legacy-reference-table'
  | 'refs-layout'
  | 'root-git-repositories'

/** One recognition level, highest priority first. */
export interface MigrationPriorityLevel {
  priority: MigrationPriority
  id: MigrationRecognitionId
  /** Human-readable name of the recognition source. */
  title: string
}

/** The five recognition sources in priority order. */
export const MIGRATION_PRIORITY_LEVELS: readonly MigrationPriorityLevel[] = [
  { priority: 1, id: 'workbench-repo-table-v2', title: 'WORKSPACE.md v2 repository table (类型 column)' },
  { priority: 2, id: 'dsh-workspace-json', title: '.dsh-workspace.json (refs[] and repos{}.kind)' },
  { priority: 3, id: 'legacy-reference-table', title: 'legacy WORKSPACE.md 参考仓库（只读） table' },
  { priority: 4, id: 'refs-layout', title: 'Git repositories under refs/' },
  { priority: 5, id: 'root-git-repositories', title: 'other Git worktrees under the old directory root (dev)' },
]

/** Stable failure codes for the read-only migration preview. */
export type RepositoryMigrationErrorCode = 'migration-source-missing' | 'migration-source-invalid'

/** Typed migration recognition failure carrying a stable code for callers. */
export class RepositoryMigrationError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable reason.
   * @param details - optional structured facts, such as the offending path.
   */
  constructor(
    readonly code: RepositoryMigrationErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'RepositoryMigrationError'
  }
}

/** One repository candidate found at one recognition level. */
export interface MigrationCandidate {
  /** Slot exactly as the recognition source spelled it (`x.git` keeps its suffix). */
  rawSlot: string
  /** Flat slot in the new Workspace: one path segment, no trailing `.git`. */
  slot: string
  /** Repository type this source declares. */
  type: RepositoryKind
  /** Path of the repository inside the old directory (`/` separators). */
  directory?: string
  /** Clone source this source states, when it states one. */
  source?: string
  /** Branch this source states, when it states one. */
  branch?: string
  /** Recorded fixed ref of a reference repository (for example `origin/master`). */
  ref?: string
}

/** Recognition result of one priority level. */
export interface MigrationRecognition {
  priority: MigrationPriority
  id: MigrationRecognitionId
  /** Whether the recognition source exists in the old directory at all. */
  present: boolean
  /** Rows this level recognized, in source order. */
  candidates: MigrationCandidate[]
}

/** Where a preview row's checkout branch was resolved from. */
export type MigrationBranchSource =
  | 'worktree'
  | 'metadata-branch'
  | 'v2-table'
  | 'legacy-table'
  | 'integration-branch'

/** One repository row of the migration preview (and of a later apply). */
export interface MigrationRepositoryRow {
  /** Flat slot the new Workspace would use. */
  slot: string
  type: RepositoryKind
  /** Clone source (URL or local path); empty when the old directory has no clue. */
  source: string
  /**
   * The one branch this row is checked out on: the branch the preview shows,
   * `git clone --branch` receives, and `WORKSPACE.md` records. Empty when no
   * source named a branch.
   */
  branch: string
  /** Where {@link branch} came from; absent when no branch could be resolved. */
  branchSource?: MigrationBranchSource
  /** Path of the repository inside the old directory. */
  directory: string
  /** The contract tag is unknown in a preview, so it is always `-`. */
  contractTag: string
  /** Priority of the recognition source that decided this row's type. */
  priority: MigrationPriority
  /** Identifier of the recognition source that decided this row's type. */
  recognizedBy: MigrationRecognitionId
  /** Recorded fixed ref of a reference repository, when the metadata states one. */
  ref?: string
}

/** New Workspace a migration would create (the preview never creates it). */
export interface MigrationWorkspacePlan {
  /** Path the human gave for the new Workspace; absent when none was given. */
  path?: string
  /** Title for the new Workspace; the old directory name by default. */
  title: string
}

/** Result of the read-only migration preview. */
export interface WorkspaceMigrationPreview {
  /** Canonical path of the old Workbench directory that was read. */
  sourceRoot: string
  /** Title of the old directory (its `WORKSPACE.md` heading, else its name). */
  sourceTitle: string
  /** New Workspace the human asked for; it is echoed only, never created. */
  workspace: MigrationWorkspacePlan
  /** Whether the given new Workspace path already exists on disk. */
  targetExists: boolean
  /** Recognized repository rows, in priority then slot order. */
  rows: MigrationRepositoryRow[]
  /** Recognition result of every priority level, highest first. */
  recognitions: MigrationRecognition[]
  /** Read-compatibility notes the human should check before applying. */
  warnings: string[]
  /**
   * Content-bound token the confirmed apply must echo. It covers the old
   * directory, the target, the title, and every recognized row, so a changed
   * old directory or target invalidates it. Absent when no target was given.
   */
  approvalToken?: string
  /**
   * Always false for a preview; true only when a confirmed apply returns the
   * recognized rows it just landed.
   */
  wrote: boolean
}

/** Input for one read-only migration preview. */
export interface InspectWorkbenchMigrationInput {
  /** Old Workbench directory to read; never written. */
  root: string
  /** New Workspace path the human chose; echoed only, never created. */
  target?: string
  /** New Workspace title; the old directory name by default. */
  title?: string
}

type EntryKind = 'file' | 'directory' | 'missing' | 'other'

interface PhysicalRepository {
  /** Path inside the old directory with `/` separators. */
  directory: string
  /** Directory name as the old directory spells it. */
  rawSlot: string
  /** Flat slot for the new Workspace. */
  slot: string
  /** Whether the repository sits under `refs/`. */
  underRefs: boolean
  /** Real repository a `gitdir:` gitfile points at (a clone is its own root). */
  source?: string
  /** Branch the repository stood on, from its `HEAD` (absent when detached). */
  branch?: string
}

interface WorkspaceMetadataRef {
  slot: string
  source?: string
  branch?: string
  ref?: string
}

interface WorkspaceMetadataRepo {
  slot: string
  kind?: RepositoryKind
  source?: string
  branch?: string
  integrationBranch?: string
}

interface WorkspaceMetadata {
  refs: WorkspaceMetadataRef[]
  repos: WorkspaceMetadataRepo[]
}

interface MergedCandidate {
  slot: string
  type: RepositoryKind
  priority: MigrationPriority
  id: MigrationRecognitionId
  directory?: string
  ref?: string
}

const PLACEHOLDER_PATTERN = /^(?:[-–—]+|n\/?a|none|\(none\)|null|无|暂无|\(无\)|…|\.{3})$/iu

async function entryKind(path: string): Promise<EntryKind> {
  try {
    const info = await stat(path)
    if (info.isFile()) return 'file'
    if (info.isDirectory()) return 'directory'
    return 'other'
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return 'missing'
    throw error
  }
}

async function readTextFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error) {
      const code = error.code
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return undefined
    }
    throw error
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * Flatten one slot to the new Workspace convention: the last path segment with
 * a trailing `.git` removed (`refs/x.git` → `x`).
 * @param raw - slot as a recognition source spells it.
 * @returns the flat slot candidate.
 */
export function flattenMigrationSlot(raw: string): string {
  const trimmed = raw.trim().replace(/[\\/]+$/u, '')
  const last = trimmed.split(/[\\/]/u).pop() ?? trimmed
  return last.replace(/\.git$/iu, '')
}

async function gitDirectoryOf(directory: string): Promise<string | undefined> {
  const dotGit = join(directory, '.git')
  const kind = await entryKind(dotGit)
  if (kind === 'directory') return dotGit
  if (kind !== 'file') return undefined
  const text = await readTextFile(dotGit)
  if (text === undefined) return undefined
  const line = text.split(/\r?\n/u)
    .map(candidate => candidate.trim())
    .find(candidate => candidate.startsWith('gitdir:'))
  if (line === undefined) return undefined
  const raw = line.slice('gitdir:'.length).trim()
  if (raw === '') return undefined
  return isAbsolute(raw) ? raw : resolve(dirname(dotGit), raw)
}

/**
 * Reverse a Git directory path to the real repository it belongs to.
 * `<repo>/.git/worktrees/<name>` and `<repo>/.git` both resolve to `<repo>`.
 * @param gitDir - absolute Git directory.
 * @returns the repository root, or undefined for an unrecognized layout.
 */
export function migrationSourceFromGitDir(gitDir: string): string | undefined {
  const marker = `${sep}.git${sep}`
  const index = gitDir.indexOf(marker)
  if (index > 0) return gitDir.slice(0, index)
  const suffix = `${sep}.git`
  if (gitDir.endsWith(suffix) && gitDir.length > suffix.length) return gitDir.slice(0, gitDir.length - suffix.length)
  return undefined
}

async function headBranchOf(gitDir: string): Promise<string | undefined> {
  const head = await readTextFile(join(gitDir, 'HEAD'))
  if (head === undefined) return undefined
  const match = /^ref:\s*refs\/heads\/(.+)$/u.exec(head.split(/\r?\n/u)[0]?.trim() ?? '')
  const branch = match?.[1]?.trim() ?? ''
  return branch === '' ? undefined : branch
}

async function scanGitRepositories(sourceRoot: string, warnings: string[]): Promise<PhysicalRepository[]> {
  const found: PhysicalRepository[] = []

  async function collect(directory: string, rawSlot: string, underRefs: boolean): Promise<void> {
    const gitDir = await gitDirectoryOf(join(sourceRoot, directory))
    if (gitDir === undefined) return
    const slot = flattenMigrationSlot(rawSlot)
    if (!isSafeRepositorySlot(slot)) {
      warnings.push(
        `Repository directory ${JSON.stringify(directory)} maps to the unsafe slot ${JSON.stringify(slot)}; it was skipped.`,
      )
      return
    }
    const source = migrationSourceFromGitDir(gitDir)
    const branch = await headBranchOf(gitDir)
    found.push({
      directory,
      rawSlot,
      slot,
      underRefs,
      ...(source === undefined ? {} : { source }),
      ...(branch === undefined ? {} : { branch }),
    })
  }

  const rootEntries = await readdir(sourceRoot, { withFileTypes: true })
  for (const entry of [...rootEntries].sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    if (entry.name === LEGACY_REFS_DIR) continue
    if (entry.name === DOCS_DIR) {
      if (await gitDirectoryOf(join(sourceRoot, entry.name)) !== undefined) {
        warnings.push(
          `${DOCS_DIR}/ is a Git repository in the old directory; it is ignored because ${DOCS_DIR}/ holds the `
            + "new Workspace's documentation.",
        )
      }
      continue
    }
    await collect(entry.name, entry.name, false)
  }

  const refsRoot = join(sourceRoot, LEGACY_REFS_DIR)
  if (await entryKind(refsRoot) === 'directory') {
    const refsEntries = await readdir(refsRoot, { withFileTypes: true })
    for (const entry of [...refsEntries].sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      await collect(`${LEGACY_REFS_DIR}/${entry.name}`, entry.name, true)
    }
  }
  return found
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

function isSeparatorRow(cells: readonly string[]): boolean {
  return cells.length > 0 && cells.every(cell => /^:?-{2,}:?$/u.test(cell.trim()))
}

function unquoteCell(cell: string): string {
  return cell.trim().replace(/^`+/u, '').replace(/`+$/u, '').replace(/^\*\*|\*\*$/gu, '').trim()
}

function cellValue(cells: readonly string[], index: number): string {
  if (index === -1) return ''
  const value = unquoteCell(cells[index] ?? '')
  return PLACEHOLDER_PATTERN.test(value) ? '' : value
}

/**
 * Read the legacy `参考仓库（只读）` table of an old `WORKSPACE.md`.
 * @param content - old `WORKSPACE.md` content.
 * @returns one row per table row, or an empty list when the table is absent.
 */
function legacyReferenceRows(content: string): { present: boolean; rows: MigrationCandidate[] } {
  const lines = content.replace(/\r\n?/gu, '\n').split('\n')
  let start = -1
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? '').trim()
    if (!trimmed.startsWith('## ')) continue
    if (start !== -1) break
    if (/参考仓库/u.test(trimmed)) start = index
  }
  if (start === -1) return { present: false, rows: [] }
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    if ((lines[index] ?? '').trim().startsWith('## ')) {
      end = index
      break
    }
  }
  const section = lines.slice(start + 1, end)
  let headerIndex = -1
  for (let index = 0; index < section.length - 1; index += 1) {
    const header = tableCells(section[index] ?? '')
    const separator = tableCells(section[index + 1] ?? '')
    if (header === undefined || separator === undefined || !isSeparatorRow(separator)) continue
    if (!header.some(cell => /^(?:slot|worktree|槽位)/iu.test(unquoteCell(cell)))) continue
    headerIndex = index
    break
  }
  if (headerIndex === -1) return { present: true, rows: [] }
  const header = (tableCells(section[headerIndex] ?? '') ?? []).map(cell => unquoteCell(cell))
  const slotColumn = header.findIndex(cell => /^(?:slot|worktree|槽位)/iu.test(cell))
  const branchColumn = header.findIndex(cell => /分支|branch/iu.test(cell))
  const repositoryColumn = header.findIndex(cell => /真实仓库|repository|repo/iu.test(cell))
  const rows: MigrationCandidate[] = []
  for (let index = headerIndex + 2; index < section.length; index += 1) {
    const cells = tableCells(section[index] ?? '')
    if (cells === undefined) break
    if (isSeparatorRow(cells)) continue
    const rawSlot = cellValue(cells, slotColumn)
    if (rawSlot === '') continue
    const slot = flattenMigrationSlot(rawSlot)
    if (!isSafeRepositorySlot(slot)) continue
    const branch = cellValue(cells, branchColumn)
    const source = cellValue(cells, repositoryColumn)
    rows.push({
      rawSlot,
      slot,
      type: 'reference',
      ...(source === '' ? {} : { source }),
      ...(branch === '' ? {} : { branch }),
    })
  }
  return { present: true, rows }
}

/**
 * Read the v2-marked repository table of an old `WORKSPACE.md`.
 * Only a table that carries the `<!-- workbench-repo-table: v2 -->` marker is a
 * level-1 source; a type column without the marker is reported as a warning and
 * left to the lower levels.
 * @param content - old `WORKSPACE.md` content.
 * @param warnings - warning sink.
 * @returns the table rows, or an empty list when no v2-marked table exists.
 */
function v2TableRows(content: string, warnings: string[]): { present: boolean; rows: MigrationCandidate[] } {
  let parsed
  try {
    parsed = parseRepositoryTable(content)
  } catch (error) {
    warnings.push(
      `The old WORKSPACE.md repository table could not be parsed (${error instanceof Error ? error.message : String(error)}); `
        + 'the lower recognition levels were used instead.',
    )
    return { present: false, rows: [] }
  }
  if (!parsed.present) return { present: false, rows: [] }
  if (parsed.version !== 2) {
    if (parsed.hasTypeColumn) {
      warnings.push(
        'The old WORKSPACE.md repository table has a 类型 column but no v2 version marker; '
          + 'its types were not trusted and the lower recognition levels were used instead.',
      )
    }
    return { present: false, rows: [] }
  }
  const rows: MigrationCandidate[] = []
  for (const row of parsed.rows) {
    const slot = row.slot
    if (!isSafeRepositorySlot(slot)) {
      warnings.push(`Repository slot ${JSON.stringify(slot)} of the old WORKSPACE.md is not a safe slot name; it was skipped.`)
      continue
    }
    const directory = row.directory
    const escapes = directory !== ''
      && (isAbsolute(directory) || directory.split(/[\\/]/u).some(segment => segment === '..' || segment === ''))
    const safeDirectory = directory === '' || escapes ? undefined : directory
    if (directory !== '' && safeDirectory === undefined) {
      warnings.push(`Repository ${JSON.stringify(slot)} has an unusable 目录 value ${JSON.stringify(directory)}; it was ignored.`)
    }
    rows.push({
      rawSlot: row.slot,
      slot: flattenMigrationSlot(slot),
      type: row.type,
      ...(safeDirectory === undefined ? {} : { directory: safeDirectory }),
      ...(row.repository === '' ? {} : { source: row.repository }),
      ...(row.branch === '' ? {} : { branch: row.branch }),
    })
  }
  return { present: true, rows }
}

function readWorkspaceMetadata(text: string, warnings: string[]): WorkspaceMetadata | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    warnings.push(`${WORKSPACE_METADATA_FILE} is not valid JSON; it was ignored.`)
    return undefined
  }
  if (!isRecord(parsed)) {
    warnings.push(`${WORKSPACE_METADATA_FILE} is not a JSON object; it was ignored.`)
    return undefined
  }
  const refs: WorkspaceMetadataRef[] = []
  if (Array.isArray(parsed.refs)) {
    parsed.refs.forEach((item, index) => {
      if (!isRecord(item)) {
        warnings.push(`${WORKSPACE_METADATA_FILE} refs[${index}] is not an object; it was ignored.`)
        return
      }
      const rawSlot = stringField(item, 'slot')
      const source = stringField(item, 'source')
      if (rawSlot === undefined && source === undefined) {
        warnings.push(`${WORKSPACE_METADATA_FILE} refs[${index}] has neither a slot nor a source; it was ignored.`)
        return
      }
      const slot = rawSlot ?? (source === undefined ? '' : flattenMigrationSlot(source))
      if (slot === '') return
      const branch = stringField(item, 'branch')
      const ref = stringField(item, 'ref')
      refs.push({
        slot,
        ...(source === undefined ? {} : { source }),
        ...(branch === undefined ? {} : { branch }),
        ...(ref === undefined ? {} : { ref }),
      })
    })
  }
  const repos: WorkspaceMetadataRepo[] = []
  if (isRecord(parsed.repos)) {
    for (const [rawSlot, value] of Object.entries(parsed.repos)) {
      const slot = rawSlot.trim()
      if (slot === '') continue
      if (!isRecord(value)) {
        warnings.push(`${WORKSPACE_METADATA_FILE} repos[${JSON.stringify(slot)}] is not an object; it was ignored.`)
        continue
      }
      const rawKind = value.kind
      let kind: RepositoryKind | undefined
      if (rawKind !== undefined) {
        if (isRepositoryKind(rawKind)) kind = rawKind
        else {
          warnings.push(
            `${WORKSPACE_METADATA_FILE} repos[${JSON.stringify(slot)}].kind ${JSON.stringify(rawKind)} is not `
              + 'dev, contract, or reference; it was ignored.',
          )
        }
      }
      const source = stringField(value, 'source')
      const branch = stringField(value, 'branch')
      const integrationBranch = stringField(value, 'integrationBranch')
      repos.push({
        slot,
        ...(kind === undefined ? {} : { kind }),
        ...(source === undefined ? {} : { source }),
        ...(branch === undefined ? {} : { branch }),
        ...(integrationBranch === undefined ? {} : { integrationBranch }),
      })
    }
  }
  return { refs, repos }
}

function metadataCandidates(metadata: WorkspaceMetadata): MigrationCandidate[] {
  const candidates: MigrationCandidate[] = []
  for (const ref of metadata.refs) {
    const slot = flattenMigrationSlot(ref.slot)
    if (!isSafeRepositorySlot(slot)) continue
    candidates.push({
      rawSlot: ref.slot,
      slot,
      type: 'reference',
      ...(ref.source === undefined ? {} : { source: ref.source }),
      ...(ref.branch === undefined ? {} : { branch: ref.branch }),
      ...(ref.ref === undefined ? {} : { ref: ref.ref }),
    })
  }
  for (const repo of metadata.repos) {
    if (repo.kind === undefined) continue
    const slot = flattenMigrationSlot(repo.slot)
    if (!isSafeRepositorySlot(slot)) continue
    candidates.push({
      rawSlot: repo.slot,
      slot,
      type: repo.kind,
      ...(repo.source === undefined ? {} : { source: repo.source }),
      ...(repo.branch === undefined ? {} : { branch: repo.branch }),
    })
  }
  return candidates
}

function titleFromIndex(content: string | undefined, fallback: string): string {
  if (content === undefined) return fallback
  for (const line of content.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed.startsWith('# ')) {
      const title = trimmed.slice(2).trim()
      if (title !== '') return title
    }
  }
  return fallback
}

/**
 * Whether one path is the root itself or sits below it.
 * @param root - canonical directory path.
 * @param candidate - path to test.
 * @returns true when `candidate` is inside `root`.
 */
export function isWithinMigrationRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * Resolve a not-yet-existing target path through the real path of its nearest
 * existing parent, so a symlinked temporary root (macOS `/var` → `/private/var`)
 * does not defeat the containment check.
 * @param target - absolute or relative target path that may not exist yet.
 * @returns the canonical path a containment check can use.
 */
export async function canonicalMigrationTargetPath(target: string): Promise<string> {
  try {
    return await realpath(target)
  } catch {
    try {
      return join(await realpath(dirname(target)), basename(target))
    } catch {
      return target
    }
  }
}

function setHint(map: Map<string, string>, slot: string, value: string | undefined): void {
  if (value === undefined || value === '') return
  if (!map.has(slot)) map.set(slot, value)
}

/** Shape of a Workspace entry path, decided only from disk facts. */
export type WorkspaceEntryShape = 'empty' | 'v2' | 'v1' | 'other'

/** Action an entry path suggests to the panel and the Agent tool. */
export type WorkspaceEntrySuggestedAction = 'create' | 'reuse' | 'migrate' | 'reject'

/** Stable identifier of one old-workbench (v1) trait. */
export type WorkspaceEntryV1Trait =
  | 'legacy-repository-table'
  | 'workspace-metadata-json'
  | 'legacy-reference-table'
  | 'refs-directory'

/** Human-readable title of every old-workbench (v1) trait. */
export const WORKSPACE_ENTRY_V1_TRAIT_TITLES: Readonly<Record<WorkspaceEntryV1Trait, string>> = {
  'legacy-repository-table': 'an unmarked four-column WORKSPACE.md repository table',
  'workspace-metadata-json': `a ${WORKSPACE_METADATA_FILE} metadata file`,
  'legacy-reference-table': 'a legacy 参考仓库（只读） table in WORKSPACE.md',
  'refs-directory': `a ${LEGACY_REFS_DIR}/ directory`,
}

/** Detection result of one Workspace entry path. */
export interface WorkspaceEntryDetection {
  /** Resolved path; canonical when something exists there. */
  path: string
  /** Whether anything exists at the path. */
  exists: boolean
  /** Shape the path has today. */
  shape: WorkspaceEntryShape
  /** Action the shape suggests: create, reuse, migrate, or reject. */
  suggestedAction: WorkspaceEntrySuggestedAction
  /** Every old-workbench (v1) trait that matched; empty for the other shapes. */
  traits: WorkspaceEntryV1Trait[]
  /** One readable sentence explaining the shape and the suggested action. */
  reason: string
}

function entryDetection(
  path: string,
  exists: boolean,
  shape: WorkspaceEntryShape,
  suggestedAction: WorkspaceEntrySuggestedAction,
  reason: string,
  traits: WorkspaceEntryV1Trait[] = [],
): WorkspaceEntryDetection {
  return { path, exists, shape, suggestedAction, traits: [...traits], reason }
}

/**
 * Decide the shape of a Workspace entry path from disk facts only, in the
 * specification's order: missing/empty → `empty`, a v2-marked repository table
 * → `v2`, any old-workbench (v1) trait → `v1`, everything else → `other`.
 *
 * Detection is strictly read-only: it stats entries and reads `WORKSPACE.md`
 * and `.dsh-workspace.json`, so it never creates a directory, writes a file,
 * or repairs an old directory in place. The panel and the Agent tool both call
 * this one implementation, so their predicates cannot drift.
 * @param root - Workspace path given by a human; it may not exist yet.
 * @returns shape, suggested action, matched v1 traits, and a readable reason.
 */
export async function detectWorkspaceEntryShape(root: string): Promise<WorkspaceEntryDetection> {
  const requested = resolve(root)
  let info
  try {
    info = await stat(requested)
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return entryDetection(
        requested,
        false,
        'empty',
        'create',
        'The path does not exist; a new Workspace can be created there.',
      )
    }
    throw error
  }
  if (!info.isDirectory()) {
    return entryDetection(
      requested,
      true,
      'other',
      'reject',
      'The path is not a directory, so it cannot be a Workspace root.',
    )
  }
  const canonical = await realpath(requested)
  const entries = await readdir(canonical)
  if (entries.length === 0) {
    return entryDetection(
      canonical,
      true,
      'empty',
      'create',
      'The directory is empty; a new Workspace can be created there.',
    )
  }

  const indexContent = await readTextFile(join(canonical, WORKSPACE_INDEX))
  let table: ReturnType<typeof parseRepositoryTable> | undefined
  if (indexContent !== undefined) {
    try {
      table = parseRepositoryTable(indexContent)
    } catch {
      // An unreadable type cell must not make detection throw: fall through to
      // the v1 traits and then to `other`, where the caller gets a readable
      // rejection instead of a parser error.
      table = undefined
    }
  }
  const v2Marked = indexContent !== undefined && indexContent.includes(REPOSITORY_TABLE_MARKER)
  if (v2Marked || table?.version === 2) {
    return entryDetection(
      canonical,
      true,
      'v2',
      'reuse',
      'WORKSPACE.md carries the v2 repository-table marker; the existing Workspace can be reused without '
        + 'rebuilding it.',
    )
  }

  const traits: WorkspaceEntryV1Trait[] = []
  if (table?.present === true && table.version === 1 && !table.hasTypeColumn && !table.hasContractColumn) {
    traits.push('legacy-repository-table')
  }
  if (await entryKind(join(canonical, WORKSPACE_METADATA_FILE)) !== 'missing') {
    traits.push('workspace-metadata-json')
  }
  if (indexContent !== undefined && legacyReferenceRows(indexContent).present) {
    traits.push('legacy-reference-table')
  }
  if (await entryKind(join(canonical, LEGACY_REFS_DIR)) === 'directory') {
    traits.push('refs-directory')
  }
  if (traits.length > 0) {
    const names = traits.map(trait => WORKSPACE_ENTRY_V1_TRAIT_TITLES[trait]).join('; ')
    return entryDetection(
      canonical,
      true,
      'v1',
      'migrate',
      `This is an old workbench (v1) directory: it has ${names}. Migrate it into a new Workspace; an in-place `
        + 'takeover would read contract repositories as dev and lose reference repositories.',
      traits,
    )
  }

  return entryDetection(
    canonical,
    true,
    'other',
    'reject',
    'The directory is not a Superagent Workspace: its WORKSPACE.md has no v2 repository-table marker and it '
      + 'shows no old-workbench (v1) trait (for example a directory with only .git and no WORKSPACE.md).',
  )
}

/**
 * Render one entry detection as the human-readable message of the tool and the
 * panel command.
 * @param entry - detection returned by {@link detectWorkspaceEntryShape}.
 * @returns a one-line summary naming the shape and the suggested action.
 */
export function renderWorkspaceEntryDetection(entry: WorkspaceEntryDetection): string {
  const presence = entry.exists ? 'exists' : 'does not exist'
  return `Workspace entry ${entry.path} ${presence}: shape ${entry.shape}; suggested action `
    + `${entry.suggestedAction}. ${entry.reason}`
}

/**
 * Resolve a row's one checkout branch from the ordered candidates. The first
 * non-empty candidate wins, and its source is carried along so the preview can
 * label an integration-branch checkout explicitly.
 * @param candidates - branch values with their provenance, highest priority first.
 * @returns the resolved branch and where it came from (empty/absent when none).
 */
function resolveMigrationBranch(
  candidates: ReadonlyArray<readonly [string | undefined, MigrationBranchSource]>,
): { branch: string; branchSource?: MigrationBranchSource } {
  for (const [branch, source] of candidates) {
    if (branch === undefined || branch === '') continue
    return { branch, branchSource: source }
  }
  return { branch: '' }
}

/**
 * Recognize the repositories of an old Workbench directory without writing
 * anything. Every priority level is reported, and each final row records the
 * level that decided its type.
 * @param input - old directory root and the new Workspace path/title to echo.
 * @returns the migration preview: new Workspace plan plus per-repository rows.
 */
export async function inspectWorkbenchMigration(
  input: InspectWorkbenchMigrationInput,
): Promise<WorkspaceMigrationPreview> {
  const requested = resolve(input.root)
  let info
  try {
    info = await stat(requested)
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      throw new RepositoryMigrationError(
        'migration-source-missing',
        `The old Workbench directory does not exist: ${requested}`,
        { path: requested },
      )
    }
    throw error
  }
  if (!info.isDirectory()) {
    throw new RepositoryMigrationError(
      'migration-source-invalid',
      `The old Workbench path is not a directory: ${requested}`,
      { path: requested },
    )
  }
  const sourceRoot = await realpath(requested)
  const warnings: string[] = []
  const recognitions: MigrationRecognition[] = []
  const merged = new Map<string, MergedCandidate>()
  const metadataSources = new Map<string, string>()
  const metadataBranches = new Map<string, string>()
  const metadataIntegrationBranches = new Map<string, string>()
  const metadataRefs = new Map<string, string>()
  const v2Sources = new Map<string, string>()
  const v2Branches = new Map<string, string>()
  const legacySources = new Map<string, string>()
  const legacyBranches = new Map<string, string>()

  const indexContent = await readTextFile(join(sourceRoot, WORKSPACE_INDEX))
  const metadataText = await readTextFile(join(sourceRoot, WORKSPACE_METADATA_FILE))
  const metadata = metadataText === undefined
    ? undefined
    : readWorkspaceMetadata(metadataText, warnings)
  const physical = await scanGitRepositories(sourceRoot, warnings)

  function record(
    priority: MigrationPriority,
    id: MigrationRecognitionId,
    present: boolean,
    candidates: readonly MigrationCandidate[],
  ): void {
    recognitions.push({ priority, id, present, candidates: candidates.map(candidate => ({ ...candidate })) })
    for (const candidate of candidates) {
      const existing = merged.get(candidate.slot)
      if (existing === undefined) {
        merged.set(candidate.slot, {
          slot: candidate.slot,
          type: candidate.type,
          priority,
          id,
          ...(candidate.directory === undefined ? {} : { directory: candidate.directory }),
          ...(candidate.ref === undefined ? {} : { ref: candidate.ref }),
        })
        continue
      }
      // An earlier level already decided the type; a later one only fills facts.
      if (existing.directory === undefined && candidate.directory !== undefined) existing.directory = candidate.directory
      if (existing.ref === undefined && candidate.ref !== undefined) existing.ref = candidate.ref
    }
  }

  const v2 = indexContent === undefined
    ? { present: false, rows: [] as MigrationCandidate[] }
    : v2TableRows(indexContent, warnings)
  for (const candidate of v2.rows) {
    setHint(v2Sources, candidate.slot, candidate.source)
    setHint(v2Branches, candidate.slot, candidate.branch)
  }
  record(1, 'workbench-repo-table-v2', v2.present, v2.rows)

  if (metadata !== undefined) {
    for (const ref of metadata.refs) {
      const slot = flattenMigrationSlot(ref.slot)
      setHint(metadataSources, slot, ref.source)
      setHint(metadataBranches, slot, ref.branch)
      setHint(metadataRefs, slot, ref.ref)
    }
    for (const repo of metadata.repos) {
      const slot = flattenMigrationSlot(repo.slot)
      setHint(metadataSources, slot, repo.source)
      // An explicit branch and the old metadata's integrationBranch are two
      // different facts: keep them in separate hints so the preview can mark
      // an integration-branch checkout instead of silently mixing it in.
      setHint(metadataBranches, slot, repo.branch)
      setHint(metadataIntegrationBranches, slot, repo.integrationBranch)
    }
  }
  record(2, 'dsh-workspace-json', metadata !== undefined, metadata === undefined ? [] : metadataCandidates(metadata))

  const legacy = indexContent === undefined
    ? { present: false, rows: [] as MigrationCandidate[] }
    : legacyReferenceRows(indexContent)
  for (const candidate of legacy.rows) {
    setHint(legacySources, candidate.slot, candidate.source)
    setHint(legacyBranches, candidate.slot, candidate.branch)
  }
  record(3, 'legacy-reference-table', legacy.present, legacy.rows)

  const refsPhysical = physical.filter(repository => repository.underRefs)
  record(4, 'refs-layout', await entryKind(join(sourceRoot, LEGACY_REFS_DIR)) === 'directory', refsPhysical.map(repository => ({
    rawSlot: repository.rawSlot,
    slot: repository.slot,
    type: 'reference' as const,
    directory: repository.directory,
    ...(repository.source === undefined ? {} : { source: repository.source }),
    ...(repository.branch === undefined ? {} : { branch: repository.branch }),
  })))

  const rootPhysical = physical.filter(repository => !repository.underRefs)
  record(5, 'root-git-repositories', rootPhysical.length > 0, rootPhysical.map(repository => ({
    rawSlot: repository.rawSlot,
    slot: repository.slot,
    type: 'dev' as const,
    directory: repository.directory,
    ...(repository.source === undefined ? {} : { source: repository.source }),
    ...(repository.branch === undefined ? {} : { branch: repository.branch }),
  })))

  const physicalByDirectory = new Map<string, PhysicalRepository>()
  const physicalBySlot = new Map<string, PhysicalRepository>()
  for (const repository of physical) {
    if (!physicalByDirectory.has(repository.directory)) physicalByDirectory.set(repository.directory, repository)
    if (!physicalBySlot.has(repository.slot)) physicalBySlot.set(repository.slot, repository)
  }

  const rows: MigrationRepositoryRow[] = []
  for (const candidate of merged.values()) {
    const found = (candidate.directory === undefined ? undefined : physicalByDirectory.get(candidate.directory))
      ?? physicalBySlot.get(candidate.slot)
    if (found === undefined) {
      warnings.push(
        `No Git worktree was found for ${JSON.stringify(candidate.slot)} inside the old directory; `
          + 'the row was recognized from metadata only.',
      )
    }
    const directory = candidate.directory ?? found?.directory ?? candidate.slot
    const ref = candidate.ref ?? metadataRefs.get(candidate.slot)
    const resolved = resolveMigrationBranch([
      [found?.branch, 'worktree'],
      [metadataBranches.get(candidate.slot), 'metadata-branch'],
      [v2Branches.get(candidate.slot), 'v2-table'],
      [legacyBranches.get(candidate.slot), 'legacy-table'],
      [metadataIntegrationBranches.get(candidate.slot), 'integration-branch'],
    ])
    const recordedIntegration = metadataIntegrationBranches.get(candidate.slot)
    if (resolved.branch === '') {
      warnings.push(
        `Row ${JSON.stringify(candidate.slot)} has no resolvable branch: the old worktree has no current branch and `
          + `neither the old table nor ${WORKSPACE_METADATA_FILE} names one. A migration apply refuses to fall back to `
          + "the source's default branch, so check out a branch in the old directory or record one before applying.",
      )
    } else if (resolved.branchSource === 'integration-branch') {
      warnings.push(
        `Row ${JSON.stringify(candidate.slot)} will check out the integration branch `
          + `${JSON.stringify(resolved.branch)} recorded as integrationBranch in ${WORKSPACE_METADATA_FILE}; the preview `
          + 'marks it as an integration branch instead of the old worktree\'s current branch.',
      )
    } else if (recordedIntegration !== undefined && recordedIntegration !== resolved.branch) {
      warnings.push(
        `Row ${JSON.stringify(candidate.slot)} stays on the old worktree's branch ${JSON.stringify(resolved.branch)}; `
          + `the recorded integrationBranch ${JSON.stringify(recordedIntegration)} was not used because a migration `
          + 'reuses the branch the old worktree was on.',
      )
    }
    rows.push({
      slot: candidate.slot,
      type: candidate.type,
      source: metadataSources.get(candidate.slot)
        ?? found?.source
        ?? v2Sources.get(candidate.slot)
        ?? legacySources.get(candidate.slot)
        ?? '',
      branch: resolved.branch,
      ...(resolved.branchSource === undefined ? {} : { branchSource: resolved.branchSource }),
      directory,
      contractTag: '-',
      priority: candidate.priority,
      recognizedBy: candidate.id,
      ...(ref === undefined ? {} : { ref }),
    })
  }
  rows.sort((left, right) => left.priority - right.priority || left.slot.localeCompare(right.slot))

  const targetInput = input.target === undefined ? '' : input.target.trim()
  const target = targetInput === '' ? undefined : resolve(targetInput)
  let targetExists = false
  if (target === undefined) {
    warnings.push('No new Workspace path was given; the human must choose it before the Workspace is created.')
  } else {
    const targetKind = await entryKind(target)
    targetExists = targetKind !== 'missing'
    if (targetKind === 'directory') {
      const entries = await readdir(target)
      if (entries.length > 0) {
        warnings.push(`The new Workspace path ${target} already exists and is not empty; creating it would be refused.`)
      }
    } else if (targetKind !== 'missing') {
      warnings.push(`The new Workspace path ${target} exists and is not a directory.`)
    }
    if (isWithinMigrationRoot(sourceRoot, await canonicalMigrationTargetPath(target))) {
      warnings.push(
        `The new Workspace path ${target} is inside the old Workbench directory; choose a path outside it so the `
          + 'old directory stays untouched.',
      )
    }
  }

  const workspace: MigrationWorkspacePlan = {
    ...(target === undefined ? {} : { path: target }),
    title: typeof input.title === 'string' && input.title.trim() !== ''
      ? input.title.trim().split(/\r?\n/u)[0]?.trim() ?? input.title.trim()
      : basename(sourceRoot),
  }
  const approvalToken = target === undefined
    ? undefined
    : migrationApprovalToken({ sourceRoot, workspace, rows })
  return {
    sourceRoot,
    sourceTitle: titleFromIndex(indexContent, basename(sourceRoot)),
    workspace,
    targetExists,
    rows,
    recognitions,
    warnings,
    ...(approvalToken === undefined ? {} : { approvalToken }),
    wrote: false,
  }
}

/** Prefix of every migration approval token. */
export const MIGRATION_APPROVAL_TOKEN_PREFIX = 'migration-apply:v1:'

/**
 * Content-bound token returned by the preview and required by the confirmed
 * apply. A changed source directory, target, title, or row invalidates it, so
 * the human confirmation always refers to the rows that were actually shown.
 * @param preview - the parts of a preview the apply depends on.
 * @returns the approval token.
 */
export function migrationApprovalToken(
  preview: Pick<WorkspaceMigrationPreview, 'sourceRoot' | 'workspace' | 'rows'>,
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify({
      sourceRoot: preview.sourceRoot,
      target: preview.workspace.path ?? '',
      title: preview.workspace.title,
      rows: preview.rows.map(row => [
        row.slot,
        row.type,
        row.source,
        row.branch,
        row.directory,
        row.ref ?? '',
      ]),
    }))
    .digest('hex')
  return `${MIGRATION_APPROVAL_TOKEN_PREFIX}${digest}`
}

/**
 * Turn recognized migration rows into the bulk add-repositories rows the
 * confirmed apply submits: type, source, branch, and the flat new slot.
 * The branch is the row's resolved `branch`, never a second read of the old
 * metadata: this request list is exactly what the preview showed.
 * @param rows - recognized rows, in recognition order.
 * @returns one bulk add request per row (a branch is omitted only when the old
 *   directory named none, which a migration apply refuses rather than silently
 *   cloning the source's default branch).
 */
export function migrationRepositoryRequests(
  rows: readonly MigrationRepositoryRow[],
): RepositoryAddRequest[] {
  return rows.map(row => ({
    type: row.type,
    source: row.source,
    slot: row.slot,
    ...(row.branch === '' ? {} : { branch: row.branch }),
  }))
}

/**
 * Render one migration preview as the human-readable message of the tool and
 * the command.
 * @param preview - preview returned by {@link inspectWorkbenchMigration}.
 * @returns a multi-line message naming every row, level, and warning.
 */
export function renderMigrationPreview(preview: WorkspaceMigrationPreview): string {
  const lines: string[] = []
  const target = preview.workspace.path ?? '(no target path given yet)'
  lines.push(
    `Migration preview: read ${preview.sourceRoot} (${preview.sourceTitle}). `
      + 'Preview only: nothing was created, cloned, or written, and the old directory was not modified.',
  )
  lines.push(`New Workspace: ${target} — title ${JSON.stringify(preview.workspace.title)}.`)
  if (preview.rows.length === 0) {
    lines.push('No Git repository was recognized; the new Workspace would start with an empty repository table.')
  } else {
    lines.push(`${preview.rows.length} repository row(s) recognized:`)
    for (const row of preview.rows) {
      const source = row.source === '' ? 'unknown source' : row.source
      const branch = row.branch === ''
        ? 'unknown branch'
        : row.branchSource === 'integration-branch'
          ? `${row.branch} (integration branch: will check out integration branch ${row.branch})`
          : row.branch
      const ref = row.ref === undefined ? '' : ` [ref ${row.ref}]`
      lines.push(
        `- ${row.slot} (${row.type}) ← ${source} @ ${branch}${ref} `
          + `[priority ${row.priority}: ${row.recognizedBy}; directory ${row.directory}; contract tag ${row.contractTag}]`,
      )
    }
    lines.push(
      'Contract repositories have no recorded contract tag in the preview (`-`); record it with '
        + 'superagent_contract_tag after the migration.',
    )
  }
  const levels = preview.recognitions
    .map(level => `${level.priority}.${level.id}: ${level.present ? 'present' : 'absent'}, ${level.candidates.length} candidate(s)`)
    .join('; ')
  lines.push(`Recognition levels: ${levels}.`)
  for (const warning of preview.warnings) lines.push(`Warning: ${warning}`)
  if (preview.approvalToken === undefined) {
    lines.push(
      'No new Workspace path is set yet, so no approval token was issued. Give the target path and run migrate '
        + 'again to get one before applying.',
    )
  } else {
    lines.push(
      `Approval token: ${preview.approvalToken} (bound to this old directory, target, title, and rows).`,
    )
  }
  lines.push(
    'This call wrote nothing. After the human confirms the rows and the new Workspace path, call migrate again '
      + 'with confirmed: true and this approvalToken to create the new Workspace and land every row through '
      + 'add-repositories.',
  )
  return lines.join('\n')
}
