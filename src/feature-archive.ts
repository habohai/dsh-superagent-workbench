/**
 * The explicit feature archive marker plus its cold-storage compaction.
 *
 * Archiving one feature is a compaction, not a flag:
 *
 * 1. its `spec.md` and `issues/` move into `.scratch/archive/<feature>/`, so
 *    the live feature directory keeps no ticket file and stops costing a
 *    scheduling scan;
 * 2. the same archive directory gets a one-page `SUMMARY.md` with the five
 *    required sections (goal / final decisions / outputs / leftovers /
 *    statistics), so the cold copy stays searchable by feature name;
 * 3. `.scratch/<feature>/.archive.json` is written after the move is complete
 *    and is still the one existence predicate every full read uses to skip the
 *    feature. The marker stays in the live directory on purpose: archived
 *    content is only moved, never deleted, and a legacy marker (written by an
 *    older Host that did not compact) keeps working. `workspace-operations.ts`
 *    then asks the Host session archive to archive the feature's orchestrator
 *    and every Worker Session; a Host refusal is reported there without
 *    undoing this archive.
 *
 * Unarchiving restores the moved `spec.md` / `issues/` and removes the marker.
 * Reading an archived feature is archive-aware (see `feature-state.ts`), so an
 * explicit single-feature projection still reports its stage, counts and
 * searchable content instead of degrading to `empty`.
 *
 * The archive directory is a reserved `.scratch/` entry: feature listings skip
 * it, so the compaction never appears as a phantom feature in status, the
 * scheduling view or `need_you`.
 */

import { mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Name of the marker file inside `.scratch/<feature>/`. */
export const FEATURE_ARCHIVE_MARKER_NAME = '.archive.json'

/** Reserved `.scratch/` directory holding every archived feature. */
export const FEATURE_ARCHIVE_ROOT_DIRECTORY = 'archive'

/** One-page compaction file written inside `.scratch/archive/<feature>/`. */
export const FEATURE_ARCHIVE_SUMMARY_NAME = 'SUMMARY.md'

/** Cold-stored spec file name inside `.scratch/archive/<feature>/`. */
export const FEATURE_ARCHIVE_SPEC_NAME = 'spec.md'

/** Cold-stored ticket directory name inside `.scratch/archive/<feature>/`. */
export const FEATURE_ARCHIVE_ISSUES_NAME = 'issues'

/** Facts carried by the archive marker file. */
export interface FeatureArchiveMarker {
  /** ISO 8601 time the feature was archived. */
  archivedAt?: string
  /** The operator: the Session id of the bound Domain Lead that archived it. */
  archivedBy?: string
  /** Feature directory name the marker was written for. */
  feature?: string
  /** Workspace root the marker was written under. */
  workspace?: string
  /**
   * Session ids archived together with the feature: its fixed orchestrator and
   * every Worker Session known at archive time. Unarchiving replays this list.
   */
  sessionIds?: string[]
}

/** What writing one archive marker needs. */
export interface FeatureArchiveWrite {
  /** ISO 8601 time; defaults to the current time. */
  archivedAt?: string
  /** The operator (the bound Domain Lead Session id). */
  archivedBy: string
  /** Session ids to remember on the marker (the archived orchestrator and Workers). */
  sessionIds?: readonly string[]
}

/** Whether `.scratch/<name>` is the reserved archive root rather than a feature. */
export function isFeatureArchiveDirectoryName(name: string): boolean {
  return name === FEATURE_ARCHIVE_ROOT_DIRECTORY
}

/**
 * Absolute marker path of one feature.
 * @param workspaceRoot - canonical Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @returns the marker file path inside the live feature directory.
 */
export function featureArchiveMarkerPath(workspaceRoot: string, feature: string): string {
  return join(workspaceRoot, '.scratch', feature, FEATURE_ARCHIVE_MARKER_NAME)
}

/**
 * Absolute cold-storage directory of one archived feature.
 * @param workspaceRoot - canonical Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @returns `.scratch/archive/<feature>`.
 */
export function featureArchiveDirectoryPath(workspaceRoot: string, feature: string): string {
  return join(workspaceRoot, '.scratch', FEATURE_ARCHIVE_ROOT_DIRECTORY, feature)
}

/**
 * Absolute path of one archived feature's one-page summary.
 * @param workspaceRoot - canonical Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @returns `.scratch/archive/<feature>/SUMMARY.md`.
 */
export function featureArchiveSummaryPath(workspaceRoot: string, feature: string): string {
  return join(featureArchiveDirectoryPath(workspaceRoot, feature), FEATURE_ARCHIVE_SUMMARY_NAME)
}

/**
 * Absolute path of one archived feature's cold-stored spec.
 * @param workspaceRoot - canonical Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @returns `.scratch/archive/<feature>/spec.md`.
 */
export function featureArchivedSpecPath(workspaceRoot: string, feature: string): string {
  return join(featureArchiveDirectoryPath(workspaceRoot, feature), FEATURE_ARCHIVE_SPEC_NAME)
}

/**
 * Absolute path of one archived feature's cold-stored ticket directory.
 * @param workspaceRoot - canonical Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @returns `.scratch/archive/<feature>/issues`.
 */
export function featureArchivedIssuesPath(workspaceRoot: string, feature: string): string {
  return join(featureArchiveDirectoryPath(workspaceRoot, feature), FEATURE_ARCHIVE_ISSUES_NAME)
}

function isNotFound(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
}

function isRenameConflict(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error
    && ((error as { code?: unknown }).code === 'ENOTEMPTY'
      || (error as { code?: unknown }).code === 'EEXIST'
      || (error as { code?: unknown }).code === 'ENOTDIR')
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch (error) {
    if (isNotFound(error)) return false
    throw error
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch (error) {
    if (isNotFound(error)) return false
    throw error
  }
}

/**
 * Read the archive marker of one feature.
 *
 * The mere existence of the marker file means the feature is archived, so a
 * malformed marker still reports `{}` (archived) instead of silently making
 * the feature active again. The readable fields are only used for display.
 * @param workspaceRoot - canonical Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @returns the marker facts, or undefined when the marker file does not exist.
 */
export async function readFeatureArchiveMarker(
  workspaceRoot: string,
  feature: string,
): Promise<FeatureArchiveMarker | undefined> {
  let text: string
  try {
    text = await readFile(featureArchiveMarkerPath(workspaceRoot, feature), 'utf8')
  } catch (error) {
    if (isNotFound(error)) return undefined
    throw error
  }
  try {
    const value: unknown = JSON.parse(text)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
    const record = value as Record<string, unknown>
    return {
      ...(typeof record.archivedAt === 'string' ? { archivedAt: record.archivedAt } : {}),
      ...(typeof record.archivedBy === 'string' ? { archivedBy: record.archivedBy } : {}),
      ...(typeof record.feature === 'string' ? { feature: record.feature } : {}),
      ...(typeof record.workspace === 'string' ? { workspace: record.workspace } : {}),
      ...(Array.isArray(record.sessionIds)
        ? {
            sessionIds: record.sessionIds.filter(
              (id): id is string => typeof id === 'string' && id.trim() !== '',
            ),
          }
        : {}),
    }
  } catch {
    // The marker exists but its content is not readable JSON: it still marks
    // the feature as archived.
    return {}
  }
}

/**
 * Whether one feature currently carries the archive marker.
 * @param workspaceRoot - canonical Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @returns true when `.scratch/<feature>/.archive.json` exists.
 */
export async function isFeatureArchived(workspaceRoot: string, feature: string): Promise<boolean> {
  return (await readFeatureArchiveMarker(workspaceRoot, feature)) !== undefined
}

/**
 * Write the archive marker inside one feature directory.
 *
 * The marker is written only after the caller's guards passed (bound Domain
 * Lead, `stage === 'done'`, not already archived) and after the cold-storage
 * move succeeded, so a failure never leaves a feature looking archived while
 * its content is still live.
 * @param workspaceRoot - canonical Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @param input - the archive time and operator.
 * @returns the written marker facts.
 */
export async function writeFeatureArchiveMarker(
  workspaceRoot: string,
  feature: string,
  input: FeatureArchiveWrite,
): Promise<FeatureArchiveMarker & { archivedAt: string; archivedBy: string; feature: string; workspace: string }> {
  const marker = {
    archivedAt: input.archivedAt ?? new Date().toISOString(),
    archivedBy: input.archivedBy,
    feature,
    workspace: workspaceRoot,
    ...(input.sessionIds !== undefined && input.sessionIds.length > 0
      ? { sessionIds: [...input.sessionIds] }
      : {}),
  }
  await writeFile(
    featureArchiveMarkerPath(workspaceRoot, feature),
    `${JSON.stringify(marker, null, 2)}\n`,
    'utf8',
  )
  return marker
}

/**
 * Remove the archive marker of one feature, restoring it to every full read.
 * @param workspaceRoot - canonical Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @returns whether a marker existed and was removed.
 */
export async function removeFeatureArchiveMarker(
  workspaceRoot: string,
  feature: string,
): Promise<boolean> {
  const existed = await isFeatureArchived(workspaceRoot, feature)
  await rm(featureArchiveMarkerPath(workspaceRoot, feature), { force: true })
  return existed
}

/** What one cold-storage move touched. */
export interface FeatureArchiveMove {
  /** Whether the live `spec.md` was moved into the archive directory. */
  spec: boolean
  /** Whether the live `issues/` directory was moved into the archive directory. */
  issues: boolean
}

/** What one restore moved back. */
export interface FeatureArchiveRestore extends FeatureArchiveMove {
  /** Whether the generated `SUMMARY.md` was removed with the archive directory. */
  summary: boolean
}

/**
 * Move one directory, merging into an existing target instead of failing.
 *
 * A normal archive renames in one step. A stale target (for example a leftover
 * `SUMMARY.md` from an earlier unarchive) is merged file by file, with the live
 * copy winning; no file is deleted before its replacement exists.
 * @param source - existing directory.
 * @param target - destination directory, possibly already present.
 */
async function moveDirectory(source: string, target: string): Promise<void> {
  if (!(await isDirectory(target))) {
    try {
      await rename(source, target)
      return
    } catch (error) {
      if (!isRenameConflict(error)) throw error
    }
  }
  await mkdir(target, { recursive: true })
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    if (entry.isDirectory()) await moveDirectory(from, to)
    else await rename(from, to)
  }
  await rm(source, { recursive: true, force: true })
}

/**
 * Move one feature's live spec and tickets into its cold-storage directory.
 *
 * Only existing entries are touched: a spec-only feature moves its spec, a
 * ticket-only feature moves its `issues/`. The live feature directory itself
 * is kept (the archive marker is written there last).
 * @param workspaceRoot - canonical Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @returns which entries were moved.
 */
export async function moveFeatureContentToArchive(
  workspaceRoot: string,
  feature: string,
): Promise<FeatureArchiveMove> {
  const sourceDirectory = join(workspaceRoot, '.scratch', feature)
  const archiveDirectory = featureArchiveDirectoryPath(workspaceRoot, feature)
  await mkdir(archiveDirectory, { recursive: true })
  const moved: FeatureArchiveMove = { spec: false, issues: false }

  const sourceSpec = join(sourceDirectory, FEATURE_ARCHIVE_SPEC_NAME)
  if (await isFile(sourceSpec)) {
    await rename(sourceSpec, join(archiveDirectory, FEATURE_ARCHIVE_SPEC_NAME))
    moved.spec = true
  }

  const sourceIssues = join(sourceDirectory, FEATURE_ARCHIVE_ISSUES_NAME)
  if (await isDirectory(sourceIssues)) {
    await moveDirectory(sourceIssues, join(archiveDirectory, FEATURE_ARCHIVE_ISSUES_NAME))
    moved.issues = true
  }
  return moved
}

/**
 * Restore one feature's cold-stored spec and tickets to its live directory.
 *
 * The generated `SUMMARY.md` is not restored; when nothing else remains the
 * archive directory is removed. A live file that already exists is left
 * untouched, so an interrupted restore never overwrites newer content.
 * @param workspaceRoot - canonical Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @returns which entries were restored and whether the summary was removed.
 */
export async function restoreFeatureContentFromArchive(
  workspaceRoot: string,
  feature: string,
): Promise<FeatureArchiveRestore> {
  const archiveDirectory = featureArchiveDirectoryPath(workspaceRoot, feature)
  const liveDirectory = join(workspaceRoot, '.scratch', feature)
  await mkdir(liveDirectory, { recursive: true })
  const restored: FeatureArchiveRestore = { spec: false, issues: false, summary: false }

  const archivedSpec = join(archiveDirectory, FEATURE_ARCHIVE_SPEC_NAME)
  const liveSpec = join(liveDirectory, FEATURE_ARCHIVE_SPEC_NAME)
  if (await isFile(archivedSpec) && !(await isFile(liveSpec))) {
    await rename(archivedSpec, liveSpec)
    restored.spec = true
  }

  const archivedIssues = join(archiveDirectory, FEATURE_ARCHIVE_ISSUES_NAME)
  const liveIssues = join(liveDirectory, FEATURE_ARCHIVE_ISSUES_NAME)
  if (await isDirectory(archivedIssues) && !(await isDirectory(liveIssues))) {
    await rename(archivedIssues, liveIssues)
    restored.issues = true
  }

  // The summary is a derived page, not archived data: on unarchive it is
  // regenerated from the restored spec, so it is removed on its own and the cold
  // directory is only dropped when nothing else is left in it.
  const summaryPath = join(archiveDirectory, FEATURE_ARCHIVE_SUMMARY_NAME)
  if (await isFile(summaryPath)) {
    await rm(summaryPath, { force: true })
    restored.summary = true
  }
  try {
    await rmdir(archiveDirectory)
  } catch (error) {
    if (!isNotFound(error) && !isRenameConflict(error)) throw error
  }
  return restored
}

/** One ticket fact the compaction summary reads (the Task view subset). */
export interface FeatureSummaryTaskFact {
  /** Task id `<feature>/<number>`. */
  id: string
  /** The ticket's recorded `**Execution:**` value. */
  execution: string
  /** Every recorded Execution entry, so outputs and rework can be counted. */
  executionEntries?: readonly {
    status?: string
    reference?: string
    artifacts?: readonly string[]
    time?: string
  }[]
}

/** Ticket / review / rework statistics of one archived feature. */
export interface FeatureSummaryStatistics {
  tickets: number
  done: number
  blocked: number
  ready: number
  reviewCycles: number
  reworkCount: number
}

/** Input for the one-page archive summary. */
export interface FeatureSummaryInput {
  feature: string
  /** ISO 8601 archive time. */
  archivedAt: string
  /** Whole `spec.md` content read before the move. */
  spec: string
  /** Ticket facts read before the move. */
  tasks: readonly FeatureSummaryTaskFact[]
  /** Pre-computed statistics; missing fields are derived from `tasks`. */
  statistics?: Partial<FeatureSummaryStatistics>
}

/** The five required SUMMARY.md section headings, in order. */
export const FEATURE_SUMMARY_SECTIONS = ['目标', '最终决策', '关键产出', '遗留', '统计'] as const

function cleanLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`
}

function isNoneValue(value: string): boolean {
  const text = value.trim()
  return text === '' || /^(?:none|n\/a|no|无)$/iu.test(text) || /^[—–-]+$/u.test(text)
}

function isMetadataLine(line: string): boolean {
  return /^(?:\*\*|#|\||>|```)/u.test(line.trim())
}

function headingText(line: string): { level: number; text: string } | undefined {
  const match = /^(#{1,6})\s+(.*)$/u.exec(line.trim())
  if (match === null) return undefined
  return { level: match[1]?.length ?? 1, text: cleanLine(match[2] ?? '') }
}

/**
 * The goal sentence of a spec: an explicit `Goal:` line when present, else the
 * first real paragraph. The fallback keeps the section non-empty for a
 * minimal spec (`# feature` only).
 * @param spec - whole spec content.
 * @param feature - feature name used by the fallback.
 * @returns one readable sentence.
 */
function extractGoal(spec: string, feature: string): string {
  const lines = spec.split(/\r?\n/u)
  for (const line of lines) {
    const explicit = /^\s*(?:\*\*)?(?:goal|目标)(?:\*\*)?\s*[:：]\s*(.+)$/iu.exec(line)
    if (explicit !== null && !isNoneValue(explicit[1] ?? '')) return truncate(cleanLine(explicit[1] ?? ''), 300)
  }
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (line.trim() === '' || isMetadataLine(line)) continue
    const paragraph: string[] = [line.trim()]
    for (let next = index + 1; next < lines.length; next += 1) {
      const candidate = lines[next] ?? ''
      if (candidate.trim() === '' || isMetadataLine(candidate)) break
      paragraph.push(candidate.trim())
    }
    const text = cleanLine(paragraph.join(' '))
    if (text !== '') return truncate(text, 300)
  }
  return `Feature ${feature}.`
}

/**
 * Read one section's bullet points (or its first non-empty lines when it uses
 * paragraphs). Stops at the next heading of the same or a higher level.
 * @param spec - whole spec content.
 * @param pattern - heading matcher.
 * @returns at most `limit` cleaned lines.
 */
function extractSectionLines(spec: string, pattern: RegExp, limit = 8): string[] {
  const lines = spec.split(/\r?\n/u)
  const collected: string[] = []
  let activeLevel: number | undefined
  for (const raw of lines) {
    const heading = headingText(raw)
    if (heading !== undefined) {
      if (activeLevel !== undefined && heading.level <= activeLevel) break
      if (pattern.test(heading.text)) {
        activeLevel = heading.level
      }
      continue
    }
    if (activeLevel === undefined) continue
    const text = raw.trim()
    if (text === '') continue
    const bullet = /^(?:[-*+]|\d+[.)])\s+(.*)$/u.exec(text)
    const value = cleanLine(bullet?.[1] ?? text)
    if (value === '' || isNoneValue(value) || value.startsWith('```')) continue
    collected.push(value)
    if (collected.length >= limit) break
  }
  return collected
}

/** A dated decision line; an existing leading date is kept as-is. */
function formatDecision(date: string, decision: string): string {
  if (/^\d{4}-\d{2}-\d{2}/u.test(decision)) return `- ${decision}`
  return `- ${date} — ${decision}`
}

/** Whether one reference already looks like a commit / PR reference. */
function normalizeOutputReference(reference: string): string | undefined {
  const text = cleanLine(reference)
  if (isNoneValue(text)) return undefined
  const sha = /\b([0-9a-f]{7,40})\b/iu.exec(text)
  if (sha !== null && /commit|sha|merge/iu.test(text) && !/https?:/iu.test(text)) {
    return `commit ${sha[1]}`
  }
  if (/^[0-9a-f]{7,40}$/iu.test(text)) return `commit ${text}`
  const pull = /\b(?:PR|pull request|merge request|merge)\s*#?\s*(\d+)\b/iu.exec(text)
  if (pull !== null) return `PR #${pull[1]}`
  const url = /(https?:\/\/\S+)/u.exec(text)
  if (url !== null) return url[1] ?? undefined
  return undefined
}

/**
 * Collect merged commit / PR references from the ticket Execution entries and
 * the spec, deduplicated in first-seen order.
 * @param tasks - ticket facts.
 * @param spec - whole spec content.
 * @returns readable output lines.
 */
function collectOutputs(tasks: readonly FeatureSummaryTaskFact[], spec: string): string[] {
  const outputs: string[] = []
  const seen = new Set<string>()
  const add = (label: string): void => {
    if (seen.has(label)) return
    seen.add(label)
    outputs.push(label)
  }
  for (const task of tasks) {
    for (const entry of task.executionEntries ?? []) {
      for (const reference of [entry.reference, ...(entry.artifacts ?? [])]) {
        if (typeof reference !== 'string') continue
        const normalized = normalizeOutputReference(reference)
        if (normalized !== undefined) add(`${normalized} (${task.id})`)
      }
    }
  }
  const specPattern = /\b(?:commit|sha|pr|pull request|merge request)\s*#?\s*([0-9a-f]{7,40}|\d+)\b/giu
  for (const match of spec.matchAll(specPattern)) {
    const token = match[1] ?? ''
    if (token === '') continue
    add(/^\d+$/u.test(token) ? `PR #${token} (spec.md)` : `commit ${token} (spec.md)`)
  }
  return outputs.slice(0, 12)
}

/**
 * Build the one-page `SUMMARY.md` content.
 *
 * Pure: it reads only the values it is given. Every one of the five sections
 * is emitted with a non-empty body, including for a minimal spec and a feature
 * whose tickets recorded no commit / PR.
 * @param input - feature, archive time, spec and ticket facts.
 * @returns complete markdown content.
 */
export function buildFeatureSummary(input: FeatureSummaryInput): string {
  const feature = input.feature
  const archivedAt = input.archivedAt
  const date = archivedAt.slice(0, 10)
  const statistics: FeatureSummaryStatistics = {
    tickets: input.statistics?.tickets ?? input.tasks.length,
    done: input.statistics?.done
      ?? input.tasks.filter(task => task.execution === 'done').length,
    blocked: input.statistics?.blocked
      ?? input.tasks.filter(task => task.execution === 'blocked').length,
    ready: input.statistics?.ready ?? 0,
    reviewCycles: input.statistics?.reviewCycles ?? 0,
    reworkCount: input.statistics?.reworkCount
      ?? input.tasks.reduce((total, task) => (
        total + Math.max(0, (task.executionEntries?.length ?? 0) - 1)
      ), 0),
  }

  const goal = extractGoal(input.spec, feature)
  const decisions = extractSectionLines(
    input.spec,
    /(?:decision|implementation decisions?|决策|方案)/iu,
  )
  const decisionLines = decisions.length === 0
    ? [`- ${date} — No explicit decision section was recorded in spec.md.`]
    : decisions.map(decision => formatDecision(date, decision))

  const outputs = collectOutputs(input.tasks, input.spec)
  const outputLines = outputs.length === 0
    ? ['- No merged commit or PR was recorded in the tickets or spec.']
    : outputs.map(output => `- ${output}`)

  const leftoverLines = extractSectionLines(
    input.spec,
    /(?:leftover|open questions?|known (?:debt|issues?|risks?)|risks?|遗留|未决|已知债|风险)/iu,
  )
  const unfinished = input.tasks
    .filter(task => task.execution !== 'done')
    .map(task => `Ticket ${task.id} is still ${task.execution}.`)
  const leftovers = [...leftoverLines, ...unfinished]
  const leftoverSection = leftovers.length === 0
    ? ['- No unfinished ticket remains; known debt and follow-up tickets stay tracked in the backlog.']
    : leftovers.map(leftover => `- ${leftover}`)

  const statisticsLines = [
    `- Tickets: ${statistics.tickets} total, ${statistics.done} done, `
      + `${statistics.blocked} blocked, ${statistics.ready} ready.`,
    `- 评审 cycle / Review cycles: ${statistics.reviewCycles}.`,
    `- 返工 / Rework entries: ${statistics.reworkCount}.`,
  ]

  return [
    `# 归档总结：${feature}`,
    '',
    `- 归档时间 / Archived at: ${archivedAt}`,
    `- 归档位置 / Location: .scratch/${FEATURE_ARCHIVE_ROOT_DIRECTORY}/${feature}/`,
    '',
    '## 目标',
    '',
    goal,
    '',
    '## 最终决策',
    '',
    ...decisionLines,
    '',
    '## 关键产出',
    '',
    ...outputLines,
    '',
    '## 遗留',
    '',
    ...leftoverSection,
    '',
    '## 统计',
    '',
    ...statisticsLines,
    '',
  ].join('\n')
}

/**
 * Write one feature's `SUMMARY.md`, creating the archive directory.
 * @param workspaceRoot - canonical Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @param content - complete summary markdown.
 * @returns the written summary path.
 */
export async function writeFeatureArchiveSummary(
  workspaceRoot: string,
  feature: string,
  content: string,
): Promise<string> {
  const path = featureArchiveSummaryPath(workspaceRoot, feature)
  await mkdir(featureArchiveDirectoryPath(workspaceRoot, feature), { recursive: true })
  await writeFile(path, content, 'utf8')
  return path
}

/**
 * Whether the cold-storage directory holds an archived spec or ticket set.
 *
 * A legacy marker (written before compaction existed) has neither, so readers
 * fall back to the live directory and keep the old behaviour.
 * @param workspaceRoot - canonical Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @returns true when `archive/<feature>/spec.md` or `issues/` exists.
 */
export async function hasArchivedFeatureContent(
  workspaceRoot: string,
  feature: string,
): Promise<boolean> {
  return (await isFile(featureArchivedSpecPath(workspaceRoot, feature)))
    || (await isDirectory(featureArchivedIssuesPath(workspaceRoot, feature)))
}

/** Facts one feature contributes to its archive Session set. */
export interface FeatureArchiveSessionFacts {
  /** The feature's fixed orchestrator Session id, when one is recorded. */
  orchestratorId?: string
  /** Worker Session ids read from the feature's tickets or run records. */
  workerIds?: readonly (string | undefined)[]
  /** Session ids found below the orchestrator in the DSH subagent catalogs. */
  descendantIds?: readonly (string | undefined)[]
}

/**
 * Build the ordered, de-duplicated Session id list archived with one feature:
 * its fixed orchestrator first, then every known Worker Session.
 *
 * A Worker is known from three durable facts — the ticket `## Executions`
 * entries (including historical runs), the run record's Worker references and
 * the orchestrator's DSH subagent catalogs. The values are filtered so the
 * `none` placeholder and malformed / blank references never become Session ids.
 * @param facts - orchestrator and Worker references collected for the feature.
 * @returns Session ids in stable first-seen order; empty when none is known.
 */
export function featureArchiveSessionIds(facts: FeatureArchiveSessionFacts): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  const add = (value: string | undefined): void => {
    if (typeof value !== 'string') return
    const id = value.trim()
    if (id === '' || id.toLowerCase() === 'none' || seen.has(id)) return
    seen.add(id)
    ids.push(id)
  }
  add(facts.orchestratorId)
  for (const worker of facts.workerIds ?? []) add(worker)
  for (const descendant of facts.descendantIds ?? []) add(descendant)
  return ids
}

/** One grant fact used to rank a feature's legacy orchestrator Sessions. */
export interface LegacyOrchestratorGrantFact {
  /** Grant id, used to derive the old subagent name and to break ties. */
  id?: string
  /** Orchestrator Session id the grant was bound to. */
  orchestrator?: string
  /** ISO 8601 issue time of the grant. */
  issuedAt?: string
}

/** One legacy orchestrator Session summarized from its grant history. */
export interface LegacyOrchestratorHistoryEntry {
  sessionId: string
  /** Earliest ISO 8601 time a grant named this Session. */
  firstIssuedAt?: string
  /** Latest ISO 8601 time a grant named this Session. */
  lastIssuedAt?: string
  /** Grant id of the most recent grant naming this Session. */
  lastGrantId?: string
  /** Grant id of the earliest grant naming this Session. */
  firstGrantId?: string
}

function issuedAtValue(value: string | undefined): number {
  if (value === undefined) return Number.NEGATIVE_INFINITY
  const time = Date.parse(value)
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time
}

/**
 * Summarize a feature's historical orchestrator Sessions from its grants.
 *
 * One run used to get its own orchestrator Session, so the historical grants
 * name every orchestrator the feature ever had. The same Session may appear
 * on several grants after the fixed-orchestrator change; those rows are folded
 * into one entry whose recency is the latest grant that named it. The result
 * is ordered most-recently-used first, with a deterministic id tie-break.
 * @param facts - grant records (or just their id / orchestrator / issuedAt).
 * @returns one entry per distinct orchestrator Session, newest first.
 */
export function legacyOrchestratorHistory(
  facts: readonly LegacyOrchestratorGrantFact[],
): LegacyOrchestratorHistoryEntry[] {
  const bySession = new Map<string, LegacyOrchestratorHistoryEntry>()
  for (const fact of facts) {
    const sessionId = typeof fact.orchestrator === 'string' ? fact.orchestrator.trim() : ''
    if (sessionId === '' || sessionId.toLowerCase() === 'none') continue
    const issuedAt = typeof fact.issuedAt === 'string' ? fact.issuedAt : undefined
    const existing = bySession.get(sessionId)
    if (existing === undefined) {
      bySession.set(sessionId, {
        sessionId,
        ...(issuedAt === undefined ? {} : { firstIssuedAt: issuedAt, lastIssuedAt: issuedAt }),
        ...(fact.id === undefined ? {} : { firstGrantId: fact.id, lastGrantId: fact.id }),
      })
      continue
    }
    if (issuedAt !== undefined
      && (existing.firstIssuedAt === undefined || issuedAtValue(issuedAt) < issuedAtValue(existing.firstIssuedAt))) {
      existing.firstIssuedAt = issuedAt
      existing.firstGrantId = fact.id
    }
    if (issuedAt !== undefined
      && (existing.lastIssuedAt === undefined || issuedAtValue(issuedAt) >= issuedAtValue(existing.lastIssuedAt))) {
      existing.lastIssuedAt = issuedAt
      existing.lastGrantId = fact.id
    }
  }
  return [...bySession.values()].sort((left, right) => {
    const rightLast = issuedAtValue(right.lastIssuedAt)
    const leftLast = issuedAtValue(left.lastIssuedAt)
    if (rightLast !== leftLast) return rightLast > leftLast ? 1 : -1
    const rightFirst = issuedAtValue(right.firstIssuedAt)
    const leftFirst = issuedAtValue(left.firstIssuedAt)
    if (rightFirst !== leftFirst) return rightFirst > leftFirst ? 1 : -1
    return left.sessionId.localeCompare(right.sessionId)
  })
}

/**
 * Pick the feature's most recently used legacy orchestrator Session.
 * @param facts - grant records for one Workspace feature.
 * @returns the newest orchestrator entry, or undefined when there is none.
 */
export function latestLegacyOrchestrator(
  facts: readonly LegacyOrchestratorGrantFact[],
): LegacyOrchestratorHistoryEntry | undefined {
  return legacyOrchestratorHistory(facts)[0]
}

/** One Session plus the direct creator named by its header. */
export interface SessionParentLink {
  sessionId: string
  parentSessionId?: string
}

/**
 * Collect every Session below the given roots through Session header
 * `parentSession` links, breadth-first and transitively.
 *
 * This is the durable counterpart of a subagent catalog walk: it also finds
 * historical Workers whose parent catalog is unreadable. Roots are never part
 * of the result and a cycle cannot make the walk repeat.
 * @param links - Session ids and their direct creator, from the session query.
 * @param rootIds - orchestrator Session ids whose descendants are wanted.
 * @returns descendant Session ids in first-seen breadth-first order.
 */
export function sessionDescendantIds(
  links: readonly SessionParentLink[],
  rootIds: readonly string[],
): string[] {
  const children = new Map<string, string[]>()
  for (const link of links) {
    if (link.parentSessionId === undefined) continue
    const siblings = children.get(link.parentSessionId)
    if (siblings === undefined) children.set(link.parentSessionId, [link.sessionId])
    else if (!siblings.includes(link.sessionId)) siblings.push(link.sessionId)
  }
  const result: string[] = []
  const seen = new Set(rootIds)
  const queue = [...rootIds]
  for (let index = 0; index < queue.length; index += 1) {
    const parent = queue[index] as string
    for (const child of children.get(parent) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      result.push(child)
      queue.push(child)
    }
  }
  return result
}
