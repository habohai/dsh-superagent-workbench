/**
 * Workspace-level verification configuration.
 *
 * A Workspace may declare its own post-integration verification in
 * `<workspace>/.scratch/verify-config.json`:
 *
 *   {
 *     "timing": "closeout",
 *     "repos": { "<slot>": { "command": "...", "timeoutMs": 600000 } }
 *   }
 *
 * The file describes the whole verification config for that Workspace: when
 * present, its `timing` and its per-slot `command` / `timeoutMs` are
 * authoritative and the plugin profile's `verify.repos` / `verify.timing` is
 * not merged into it. When the file is absent the profile table stays the
 * fallback (backwards compatible).
 *
 * A present-but-invalid file is never treated as absent: the read returns a
 * readable problem (`status: 'invalid'`) so the verification gate fails with
 * that reason instead of silently skipping. The parser below is shared by the
 * read path and any future writer so both sides reject the same shapes.
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  DEFAULT_VERIFY_TIMEOUT_MS,
  VERIFY_TIMINGS,
  type VerificationConfig,
  type VerificationRepoConfig,
  type VerificationTiming,
} from './config.js'

/** Workspace-relative path of the Workspace verification configuration. */
export const WORKSPACE_VERIFY_CONFIG_RELATIVE_PATH = '.scratch/verify-config.json'

/**
 * Absolute path of one Workspace's verification configuration file.
 * @param workspace - Workspace root.
 * @returns `<workspace>/.scratch/verify-config.json`.
 */
export function workspaceVerifyConfigPath(workspace: string): string {
  return join(workspace, '.scratch', 'verify-config.json')
}

/** Result of validating `.scratch/verify-config.json` text. */
export type WorkspaceVerifyConfigParse =
  | { ok: true; config: VerificationConfig }
  | { ok: false; error: string }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Parse and validate one Workspace verification configuration text.
 *
 * `timing` is optional and defaults to `each` (the same default the plugin
 * profile uses). `repos` is optional (a timing-only file leaves every slot
 * unconfigured). Every repo entry needs a non-empty `command`; `timeoutMs`
 * defaults to the profile default when omitted and must otherwise be a
 * positive finite number. Unknown top-level fields are ignored.
 * @param text - UTF-8 file content.
 * @returns the normalized config, or a readable reason it is invalid.
 */
export function parseWorkspaceVerifyConfig(text: string): WorkspaceVerifyConfigParse {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { ok: false, error: `it is not valid JSON (${reason})` }
  }
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'it must be a JSON object with "timing" and/or "repos"' }
  }
  let timing: VerificationTiming = 'each'
  if (raw.timing !== undefined) {
    if (typeof raw.timing !== 'string'
      || !(VERIFY_TIMINGS as readonly string[]).includes(raw.timing)) {
      return {
        ok: false,
        error: `"timing" must be one of ${VERIFY_TIMINGS.map(value => JSON.stringify(value)).join(' | ')}, `
          + `got ${JSON.stringify(raw.timing)}`,
      }
    }
    timing = raw.timing as VerificationTiming
  }
  const repos: Record<string, VerificationRepoConfig> = {}
  if (raw.repos !== undefined) {
    if (!isPlainObject(raw.repos)) {
      return { ok: false, error: '"repos" must be an object mapping repository slots to { command, timeoutMs }' }
    }
    for (const [slot, entry] of Object.entries(raw.repos)) {
      if (slot.trim() === '') {
        return { ok: false, error: '"repos" must not contain an empty repository slot' }
      }
      if (!isPlainObject(entry)) {
        return { ok: false, error: `"repos" entry for slot ${JSON.stringify(slot)} must be an object with command and timeoutMs` }
      }
      const command = entry.command
      if (typeof command !== 'string' || command.trim() === '') {
        return {
          ok: false,
          error: `"repos" entry for slot ${JSON.stringify(slot)} needs a non-empty string command`,
        }
      }
      let timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS
      if (entry.timeoutMs !== undefined) {
        if (typeof entry.timeoutMs !== 'number' || !Number.isFinite(entry.timeoutMs) || entry.timeoutMs <= 0) {
          return {
            ok: false,
            error: `"repos" entry for slot ${JSON.stringify(slot)} needs a positive number timeoutMs, `
              + `got ${JSON.stringify(entry.timeoutMs)}`,
          }
        }
        timeoutMs = entry.timeoutMs
      }
      repos[slot] = { command, timeoutMs }
    }
  }
  return { ok: true, config: { timing, repos } }
}

/** What reading one Workspace's verification configuration found. */
export type WorkspaceVerifyConfigRead =
  | { status: 'absent'; path: string }
  | { status: 'valid'; path: string; config: VerificationConfig }
  | { status: 'invalid'; path: string; error: string; message: string }

/**
 * Read `<workspace>/.scratch/verify-config.json`.
 *
 * A missing file is `absent` (the caller falls back to the profile). Any other
 * outcome — invalid JSON, a bad command / timeoutMs / timing, or a file that
 * cannot be read — is `invalid` with a readable message that names the file.
 * An unreadable file is never reported as `absent`.
 * @param workspace - Workspace root.
 * @returns the read outcome.
 */
export async function readWorkspaceVerifyConfig(workspace: string): Promise<WorkspaceVerifyConfigRead> {
  const path = workspaceVerifyConfigPath(workspace)
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'absent', path }
    const reason = error instanceof Error ? error.message : String(error)
    return {
      status: 'invalid',
      path,
      error: reason,
      message: `Invalid Workspace verification config at ${path}: it could not be read (${reason}). `
        + 'Verification did not run and was not skipped.',
    }
  }
  const parsed = parseWorkspaceVerifyConfig(text)
  if (!parsed.ok) {
    return {
      status: 'invalid',
      path,
      error: parsed.error,
      message: `Invalid Workspace verification config at ${path}: ${parsed.error}. `
        + 'Verification did not run and was not skipped.',
    }
  }
  return { status: 'valid', path, config: parsed.config }
}

/** The effective verification config for one Workspace and where it came from. */
export type WorkspaceVerifyConfigResolution =
  | { source: 'workspace'; path: string; config: VerificationConfig }
  | { source: 'profile'; config: VerificationConfig }
  | { source: 'invalid'; path: string; error: string; message: string }

/**
 * Resolve which verification config one Workspace uses.
 *
 * The Workspace file wins whenever it exists and is valid, even when it only
 * covers some slots: there is no per-slot merge with the profile. Only an
 * absent file falls back to the profile config. An invalid file resolves to
 * `invalid` (with the readable message) so the caller fails the gate instead
 * of falling back or skipping.
 * @param input - Workspace root and the plugin profile verification config.
 * @returns the effective config or the invalid-file problem.
 */
export async function resolveWorkspaceVerifyConfig(input: {
  workspace: string
  profile: VerificationConfig
}): Promise<WorkspaceVerifyConfigResolution> {
  const read = await readWorkspaceVerifyConfig(input.workspace)
  if (read.status === 'absent') return { source: 'profile', config: input.profile }
  if (read.status === 'invalid') {
    return { source: 'invalid', path: read.path, error: read.error, message: read.message }
  }
  return { source: 'workspace', path: read.path, config: read.config }
}
