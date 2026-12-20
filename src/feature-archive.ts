/**
 * The explicit feature archive marker.
 *
 * Archiving one feature writes a small JSON marker file inside its own
 * `.scratch/<feature>/` directory. The directory itself is left untouched:
 * no ticket, spec, worktree or record moves, so every existing path reference
 * keeps working. Unarchiving removes exactly that marker file.
 *
 * The marker lives next to the feature's other files and is not a new
 * persistent record store: no plugin data file, schema or cache is added.
 * Every reader looks at the marker on the filesystem, so a Host restart sees
 * the same archive state without migration.
 *
 * `isFeatureArchived` is the single existence predicate every full read uses
 * to skip an archived feature (`superagent_status`'s Workspace list,
 * `dispatch_options`, the run-authority `options` and the auto-schedule
 * scan). The explicit single-feature projection still returns the feature,
 * with the `archived` flag set.
 */

import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Name of the marker file inside `.scratch/<feature>/`. */
export const FEATURE_ARCHIVE_MARKER_NAME = '.archive.json'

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
}

/** What writing one archive marker needs. */
export interface FeatureArchiveWrite {
  /** ISO 8601 time; defaults to the current time. */
  archivedAt?: string
  /** The operator (the bound Domain Lead Session id). */
  archivedBy: string
}

/**
 * Absolute marker path of one feature.
 * @param workspaceRoot - canonical Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @returns the marker file path inside the feature directory.
 */
export function featureArchiveMarkerPath(workspaceRoot: string, feature: string): string {
  return join(workspaceRoot, '.scratch', feature, FEATURE_ARCHIVE_MARKER_NAME)
}

function isNotFound(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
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
 * Lead, `stage === 'done'`, not already archived). Nothing outside the marker
 * file is created, moved or removed.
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
