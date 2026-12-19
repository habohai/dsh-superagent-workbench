/**
 * One-off data migration from the old planning-Session field name.
 *
 * The planning Session is the Session bound to a Workspace. Its binding was
 * stored under `mainSessionId` in both `workspaces.json` (the Workspace record)
 * and `runs.json` (the run record). The field is now `planningSessionId`;
 * ordinary reads use only the new name. This module rewrites the two existing
 * files once at plugin mount so the three existing Workspace bindings keep
 * working without any compatibility read branch.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'

/** The old field name. It appears only in this one-off migration. */
const LEGACY_FIELD = 'mainSessionId'
/** The field name every reader and writer uses now. */
const CURRENT_FIELD = 'planningSessionId'

/** How many records were rewritten in one file. */
export interface PlanningSessionMigrationReport {
  workspaces: number
  runs: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Absolute path of `workspaces.json`. */
function workspaceStateFile(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'workspaces.json')
}

/** Absolute path of `runs.json`. */
function runStateFile(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'runs.json')
}

async function readStateFile(path: string): Promise<Record<string, unknown> | undefined> {
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    throw new Error(`superagent-workbench: plugin state at ${path} is not valid JSON`)
  }
  if (!isRecord(parsed) || parsed.version !== 1) {
    throw new Error(`superagent-workbench: plugin state at ${path} has an unsupported shape`)
  }
  return parsed
}

async function writeStateFile(path: string, state: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  await rename(temporary, path)
}

/**
 * Rename the old field in every record of one state file's record map.
 * @param path - the state file to rewrite.
 * @param mapKey - `workspaces` or `runs`.
 * @returns the number of records that carried the old field.
 */
async function migrateStateFile(path: string, mapKey: 'workspaces' | 'runs'): Promise<number> {
  const state = await readStateFile(path)
  if (state === undefined) return 0
  const records = state[mapKey]
  if (!isRecord(records)) {
    throw new Error(`superagent-workbench: plugin state at ${path} has an unsupported shape`)
  }
  let changed = 0
  for (const record of Object.values(records)) {
    if (!isRecord(record)) continue
    if (!Object.prototype.hasOwnProperty.call(record, LEGACY_FIELD)) continue
    // The new name wins if a half-written record carries both. Normal records
    // carry exactly one of the two.
    if (!Object.prototype.hasOwnProperty.call(record, CURRENT_FIELD)) {
      record[CURRENT_FIELD] = record[LEGACY_FIELD]
    }
    delete record[LEGACY_FIELD]
    changed += 1
  }
  if (changed > 0) await writeStateFile(path, state)
  return changed
}

/**
 * Rewrite the old planning-Session field name in `workspaces.json` and
 * `runs.json` to the new one. Running it again on migrated files is a no-op.
 * @returns how many Workspace and run records were renamed.
 */
export async function migratePlanningSessionKeys(): Promise<PlanningSessionMigrationReport> {
  return {
    workspaces: await migrateStateFile(workspaceStateFile(), 'workspaces'),
    runs: await migrateStateFile(runStateFile(), 'runs'),
  }
}
