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

import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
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


/**
 * What the state / panel read knows about one Workspace's verification
 * configuration. It never changes config semantics: it only names whether the
 * Workspace file or the profile fallback supplies a config, or whether there
 * is none at all (verification would then silently not run).
 */
export interface WorkspaceVerifyVisibility {
  /** `configured` for a valid Workspace file or a non-empty profile fallback. */
  status: 'configured' | 'unconfigured' | 'invalid'
  /** Which side supplies the effective config; absent when unconfigured or invalid. */
  source?: 'workspace' | 'profile'
  /** Absolute path of the Workspace verification config file that was checked. */
  path: string
  /** True exactly when neither the Workspace file nor the profile fallback configures verification. */
  unconfigured: boolean
  /** Readable validation problem when the Workspace file exists but is invalid. */
  error?: string
  /** Readable problem message (the same wording the verification gate uses). */
  message?: string
  /**
   * Reminder for the Domain Lead (Host-facing, English): probe verification
   * candidates from the repository files and have the human confirm one before
   * writing the config. Present exactly when `unconfigured` is true. It never
   * blocks a run.
   */
  reminder?: string
  /** Machine-readable next step for the Domain Lead; present exactly when unconfigured. */
  nextStep?: 'probe-and-confirm'
}

/**
 * The Domain Lead reminder the state read carries when no verification is
 * configured. It names the probe + human-confirmation path (verify-config/03)
 * and says plainly that runs continue unaffected.
 */
export const WORKSPACE_VERIFY_UNCONFIGURED_REMINDER =
  'This Workspace has no verification configured: post-integration verification is skipped and the run still continues. '
  + 'Domain Lead: probe verification-command candidates from the repository files (package.json scripts, Makefile, CI, README) '
  + 'and have the human confirm one before writing .scratch/verify-config.json (for example through /workspace-init or '
  + 'superagent_workspace set-verify-config).'

/**
 * Classify one Workspace's verification configuration for the state / panel read.
 *
 * - a valid `.scratch/verify-config.json` -> configured (source: workspace),
 *   even when it only sets `timing`;
 * - an absent file with a non-empty profile `verify.repos` -> configured
 *   (source: profile);
 * - an invalid file -> invalid with the same readable problem the gate uses;
 * - no file and an empty (or absent) profile table -> unconfigured, with the
 *   Domain Lead reminder and the probe-and-confirm next step.
 *
 * Read-only and never throws for a missing file; it never changes any config
 * semantics and never blocks a run.
 * @param input - Workspace root and the profile `verify` fallback.
 * @returns the visibility the Workspace state / panel exposes.
 */
export async function readWorkspaceVerifyVisibility(input: {
  workspace: string
  /** Plugin profile verify config fallback; an empty repos table is no config. */
  profile?: VerificationConfig
}): Promise<WorkspaceVerifyVisibility> {
  const read = await readWorkspaceVerifyConfig(input.workspace)
  if (read.status === 'valid') {
    return { status: 'configured', source: 'workspace', path: read.path, unconfigured: false }
  }
  if (read.status === 'invalid') {
    return {
      status: 'invalid',
      path: read.path,
      unconfigured: false,
      error: read.error,
      message: read.message,
    }
  }
  if (Object.keys(input.profile?.repos ?? {}).length > 0) {
    return { status: 'configured', source: 'profile', path: read.path, unconfigured: false }
  }
  return {
    status: 'unconfigured',
    path: read.path,
    unconfigured: true,
    reminder: WORKSPACE_VERIFY_UNCONFIGURED_REMINDER,
    nextStep: 'probe-and-confirm',
  }
}

/**
 * Pull the `verify` table out of one already-resolved plugin config object.
 * Returns undefined for anything that does not carry the verification shape.
 */
function verifyConfigOf(value: unknown): VerificationConfig | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const verify = (value as { verify?: unknown }).verify
  if (verify === null || typeof verify !== 'object') return undefined
  const timing = (verify as { timing?: unknown }).timing
  const repos = (verify as { repos?: unknown }).repos
  if (timing !== 'each' && timing !== 'closeout') return undefined
  if (repos === null || typeof repos !== 'object' || Array.isArray(repos)) return undefined
  return verify as VerificationConfig
}

/** Minimal Cordis loader view used to find this plugin's own entry. */
interface LoaderEntryLike {
  options?: { readonly name?: unknown; readonly config?: unknown }
  fiber?: { readonly effectiveConfig?: unknown }
}

interface LoaderLike {
  entries(): Iterable<LoaderEntryLike>
}

/**
 * Read this plugin's own profile `verify` config from the active Host context.
 *
 * `apply(ctx, config)` receives the validated Config and the Cordis fiber keeps
 * it as `effectiveConfig`. When a context has no usable fiber config (a bare
 * test context), fall back to the Cordis loader entries and pick this plugin's
 * own entry by name. Returns undefined when neither carries the verify shape,
 * which is treated as an empty profile table (no fallback configured).
 * @param ctx - Host context the plugin was applied with.
 * @returns the profile verification config, or undefined when unavailable.
 */
export function profileVerifyConfigOf(ctx: Context | undefined): VerificationConfig | undefined {
  if (ctx === undefined) return undefined
  try {
    const fiber = (ctx as unknown as { fiber?: { effectiveConfig?: unknown } }).fiber
    const own = verifyConfigOf(fiber?.effectiveConfig)
    if (own !== undefined) return own
  } catch {
    // Fall through to the loader lookup below.
  }
  try {
    const get = (ctx as unknown as { get?: (name: string) => unknown }).get
    const loader = typeof get === 'function' ? get.call(ctx, 'loader') as LoaderLike | undefined : undefined
    if (loader === undefined || typeof loader.entries !== 'function') return undefined
    for (const entry of loader.entries()) {
      const name = entry.options?.name
      if (typeof name !== 'string'
        || !(name === 'dsh-superagent-workbench' || name.endsWith('/dsh-superagent-workbench'))) {
        continue
      }
      const config = verifyConfigOf(entry.fiber?.effectiveConfig ?? entry.options?.config)
      if (config !== undefined) return config
    }
  } catch {
    // An unavailable loader falls back to "no profile verify config".
  }
  return undefined
}


/** Workspace-relative path of the append-only verification-config audit trail. */
export const WORKSPACE_VERIFY_CONFIG_AUDIT_RELATIVE_PATH = '.scratch/verify-config-audit.jsonl'

/**
 * Absolute path of one Workspace's verification-config audit trail.
 * @param workspace - Workspace root.
 * @returns `<workspace>/.scratch/verify-config-audit.jsonl`.
 */
export function workspaceVerifyConfigAuditPath(workspace: string): string {
  return join(workspace, '.scratch', 'verify-config-audit.jsonl')
}

/** One per-slot verification command update passed to the Host write action. */
export interface WorkspaceVerifyConfigRepoUpdate {
  /** Repository slot named by the Workspace `WORKSPACE.md` repository table. */
  slot: string
  /** Full command to run in that repository's requirement worktree. */
  command: string
  /** Hard timeout in milliseconds; omitted keeps the read-path default. */
  timeoutMs?: number
}

/** A partial verification-config update: timing, slots, or both. */
export interface WorkspaceVerifyConfigUpdate {
  timing?: VerificationTiming
  repos?: readonly WorkspaceVerifyConfigRepoUpdate[]
}

/** One append-only record of a verification-config write. */
export interface WorkspaceVerifyConfigAuditEntry {
  /** ISO 8601 time the write completed. */
  at: string
  /** Session id of the bound Domain Lead that made the write. */
  by: string
  /** The human-confirmed reason supplied with the write. */
  reason: string
  /** Effective config before the write; `null` when no file existed yet. */
  before: VerificationConfig | null
  /** Effective config after the write (normalized, every timeout filled in). */
  after: VerificationConfig
}

/** What reading one Workspace's verification-config audit trail found. */
export type WorkspaceVerifyConfigAuditRead =
  | { status: 'absent'; path: string; entries: WorkspaceVerifyConfigAuditEntry[] }
  | { status: 'valid'; path: string; entries: WorkspaceVerifyConfigAuditEntry[] }
  | { status: 'invalid'; path: string; error: string; entries: WorkspaceVerifyConfigAuditEntry[] }

function normalizeAuditEntry(value: unknown): { ok: true; entry: WorkspaceVerifyConfigAuditEntry } | { ok: false; error: string } {
  if (!isPlainObject(value)) return { ok: false, error: 'the audit record is not a JSON object' }
  if (typeof value.at !== 'string' || value.at.trim() === '') {
    return { ok: false, error: 'the audit record has no "at" timestamp' }
  }
  if (typeof value.by !== 'string' || value.by.trim() === '') {
    return { ok: false, error: 'the audit record has no "by" writer' }
  }
  if (typeof value.reason !== 'string' || value.reason.trim() === '') {
    return { ok: false, error: 'the audit record has no "reason"' }
  }
  const after = parseWorkspaceVerifyConfig(JSON.stringify(value.after))
  if (!after.ok) return { ok: false, error: `the audit record's "after" is invalid: ${after.error}` }
  let before: VerificationConfig | null = null
  if (value.before !== null) {
    const parsed = parseWorkspaceVerifyConfig(JSON.stringify(value.before))
    if (!parsed.ok) return { ok: false, error: `the audit record's "before" is invalid: ${parsed.error}` }
    before = parsed.config
  }
  return {
    ok: true,
    entry: { at: value.at, by: value.by, reason: value.reason, before, after: after.config },
  }
}

/**
 * Read the append-only verification-config audit trail.
 *
 * A missing file is `absent` with no entries. Each non-empty line is one JSON
 * audit record; a malformed line or record makes the whole read `invalid` with
 * a readable error naming the line, never a silent partial history.
 * @param workspace - Workspace root.
 * @returns every audit record in write order, or the readable problem.
 */
export async function readWorkspaceVerifyConfigAudit(workspace: string): Promise<WorkspaceVerifyConfigAuditRead> {
  const path = workspaceVerifyConfigAuditPath(workspace)
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'absent', path, entries: [] }
    const reason = error instanceof Error ? error.message : String(error)
    return { status: 'invalid', path, entries: [], error: reason }
  }
  const entries: WorkspaceVerifyConfigAuditEntry[] = []
  const lines = text.split(/\r?\n/u)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (line.trim() === '') continue
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      return {
        status: 'invalid',
        path,
        entries,
        error: `line ${index + 1} is not valid JSON (${reason})`,
      }
    }
    const entry = normalizeAuditEntry(raw)
    if (!entry.ok) return { status: 'invalid', path, entries, error: `line ${index + 1} ${entry.error}` }
    entries.push(entry.entry)
  }
  return { status: 'valid', path, entries }
}

async function writeTextAtomically(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    await writeFile(temporary, text, 'utf8')
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

const verifyConfigWriteTails = new Map<string, Promise<unknown>>()

/** Serialize in-process writes per Workspace so updates and audit lines never interleave. */
function serializedVerifyConfigWrite<T>(workspace: string, task: () => Promise<T>): Promise<T> {
  const previous = verifyConfigWriteTails.get(workspace) ?? Promise.resolve()
  const next = previous.then(task, task)
  verifyConfigWriteTails.set(workspace, next)
  return next.finally(() => {
    if (verifyConfigWriteTails.get(workspace) === next) verifyConfigWriteTails.delete(workspace)
  })
}

/** Input for applying one Host verification-config update. */
export interface WorkspaceVerifyConfigUpdateInput extends WorkspaceVerifyConfigUpdate {
  /** Workspace root. */
  workspace: string
  /** Repository slots listed by the Workspace `WORKSPACE.md` repository table. */
  allowedSlots: readonly string[]
  /** The human-confirmed reason recorded in the audit trail. */
  reason: string
  /** Session id of the bound Domain Lead making the write. */
  by: string
  /** Override the clock; tests pin it, production leaves it undefined. */
  at?: string
}

/** Result of applying one Host verification-config update. */
export type WorkspaceVerifyConfigUpdateResult =
  | {
    ok: true
    before: VerificationConfig | null
    after: VerificationConfig
    entry: WorkspaceVerifyConfigAuditEntry
    configPath: string
    auditPath: string
  }
  | { ok: false; error: string }

/**
 * Validate and apply one partial verification-config update.
 *
 * This is the shared write body used by the Host action. The candidate config
 * is validated with `parseWorkspaceVerifyConfig` (the same parser the read path
 * uses); slots must be listed in `allowedSlots` (from `WORKSPACE.md`). Only the
 * supplied `timing` and supplied slots change; every other slot and the
 * previous timing stay as they are. The existing file is read first, so an
 * invalid existing file is never silently overwritten. The config is written
 * atomically, then one audit record with before / after / reason / by / at is
 * appended to the audit trail. If appending the audit record fails, the
 * previous config text is restored.
 * @param input - Workspace, allowed slots, partial update, and audit fields.
 * @returns the normalized before / after configs and the audit entry.
 */
export function applyWorkspaceVerifyConfigUpdate(
  input: WorkspaceVerifyConfigUpdateInput,
): Promise<WorkspaceVerifyConfigUpdateResult> {
  return serializedVerifyConfigWrite(input.workspace, async () => {
    if (typeof input.reason !== 'string' || input.reason.trim() === '') {
      return {
        ok: false,
        error: '"reason" is required: state why the human confirmed this verification-config change. '
          + 'The Host records it with who and when in the audit trail.',
      }
    }
    if (typeof input.by !== 'string' || input.by.trim() === '') {
      return { ok: false, error: 'a non-empty writer session id is required for the audit trail' }
    }
    if (!Array.isArray(input.allowedSlots)) {
      return { ok: false, error: 'the Workspace repository slot list is unavailable' }
    }
    const rows = input.repos === undefined ? [] : input.repos
    if (!Array.isArray(rows)) {
      return { ok: false, error: '"repos" must be an array of { slot, command, timeoutMs } rows' }
    }
    if (input.timing === undefined && rows.length === 0) {
      return {
        ok: false,
        error: 'nothing to change: pass "timing", at least one "repos" row, or both',
      }
    }
    if (input.timing !== undefined && !(VERIFY_TIMINGS as readonly string[]).includes(input.timing)) {
      return {
        ok: false,
        error: `"timing" must be one of ${VERIFY_TIMINGS.map(value => JSON.stringify(value)).join(' | ')}, `
          + `got ${JSON.stringify(input.timing)}`,
      }
    }
    const allowed = new Set(input.allowedSlots)
    const seen = new Set<string>()
    const updates: Array<{ slot: string; command: unknown; timeoutMs: unknown }> = []
    for (let index = 0; index < rows.length; index += 1) {
      const row: unknown = rows[index]
      if (!isPlainObject(row)) {
        return { ok: false, error: `"repos"[${index}] must be an object with slot, command and timeoutMs` }
      }
      if (typeof row.slot !== 'string' || row.slot.trim() === '') {
        return { ok: false, error: `"repos"[${index}] needs a non-empty string slot` }
      }
      const slot = row.slot.trim()
      if (!allowed.has(slot)) {
        const listed = [...allowed].sort().map(value => JSON.stringify(value)).join(', ') || '(none)'
        return {
          ok: false,
          error: `unknown repository slot ${JSON.stringify(slot)}: a verify-config slot must be a repository slot `
            + `listed in this Workspace's WORKSPACE.md repository table. Listed slots: ${listed}.`,
        }
      }
      if (seen.has(slot)) {
        return { ok: false, error: `duplicate repository slot ${JSON.stringify(slot)} in the verify-config update` }
      }
      seen.add(slot)
      updates.push({ slot, command: row.command, timeoutMs: row.timeoutMs })
    }

    const previous = await readWorkspaceVerifyConfig(input.workspace)
    if (previous.status === 'invalid') {
      return {
        ok: false,
        error: `cannot write the Workspace verification config because the existing file at ${previous.path} is `
          + `invalid: ${previous.error}. Fix or remove the invalid file before using the Host write action.`,
      }
    }
    const base: VerificationConfig = previous.status === 'valid'
      ? previous.config
      : { timing: 'each', repos: {} }
    const candidateRepos: Record<string, unknown> = { ...base.repos }
    for (const update of updates) {
      const entry: Record<string, unknown> = { command: update.command }
      if (update.timeoutMs !== undefined) entry.timeoutMs = update.timeoutMs
      candidateRepos[update.slot] = entry
    }
    const candidate = {
      timing: input.timing ?? base.timing,
      repos: candidateRepos,
    }
    const parsed = parseWorkspaceVerifyConfig(JSON.stringify(candidate))
    if (!parsed.ok) return { ok: false, error: parsed.error }

    const configPath = workspaceVerifyConfigPath(input.workspace)
    const auditPath = workspaceVerifyConfigAuditPath(input.workspace)
    let previousText: string | undefined
    try {
      previousText = await readFile(configPath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return {
          ok: false,
          error: `cannot read the existing Workspace verification config at ${configPath}: `
            + `${error instanceof Error ? error.message : String(error)}`,
        }
      }
    }
    const at = input.at ?? new Date().toISOString()
    const entry: WorkspaceVerifyConfigAuditEntry = {
      at,
      by: input.by.trim(),
      reason: input.reason.trim(),
      before: previous.status === 'valid' ? previous.config : null,
      after: parsed.config,
    }
    try {
      await writeTextAtomically(configPath, `${JSON.stringify(parsed.config, null, 2)}\n`)
      await mkdir(dirname(auditPath), { recursive: true })
      await appendFile(auditPath, `${JSON.stringify(entry)}\n`, 'utf8')
    } catch (error) {
      // The config write succeeded but the audit append failed: restore the
      // previous configuration so a change never exists without its record.
      try {
        if (previousText === undefined) await rm(configPath, { force: true })
        else await writeTextAtomically(configPath, previousText)
      } catch {
        // Keep the original failure readable; the caller still sees an error.
      }
      return {
        ok: false,
        error: `failed to write the Workspace verification config or its audit trail at ${configPath}: `
          + `${error instanceof Error ? error.message : String(error)}`,
      }
    }
    return {
      ok: true,
      before: entry.before,
      after: parsed.config,
      entry,
      configPath,
      auditPath,
    }
  })
}

// ---------------------------------------------------------------------------
// Initial discovery: verification-command candidates from repository files
// ---------------------------------------------------------------------------

/** One verification-command candidate read from a repository file. */
export interface WorkspaceVerifyCandidate {
  /** Exact command text, ready to run in that repository's requirement worktree. */
  command: string
  /** Repository-relative file the candidate was read from. */
  source: string
  /** Where inside that file it was read (for example `scripts.check`). */
  origin: string
  /** Whether this candidate is also the related-test entry for the slot. */
  tests: boolean
}

/** What probing one repository slot for verification candidates found. */
export interface WorkspaceVerifySlotProbe {
  slot: string
  /** Full-verification candidates, in preference order and de-duplicated. */
  candidates: WorkspaceVerifyCandidate[]
  /** Repository-relative files that were actually read for this slot. */
  readFiles: string[]
  /** Readable problems met while reading (missing directory, bad JSON, ...). */
  notes: string[]
}

/** Input for probing repository slots for verification candidates. */
export interface WorkspaceVerifyProbeInput {
  /** Workspace root. */
  workspace: string
  /** Repository slots named by the Workspace `WORKSPACE.md` repository table. */
  slots: readonly string[]
}

/** Maximum number of verification candidates offered for one slot. */
export const MAX_VERIFY_CANDIDATES = 6

/**
 * Rank a script or Make target name as a full-verification candidate.
 * @param name - package.json script or Make target name.
 * @returns lower is preferred; undefined when the name is not verification-like.
 */
function verificationNameRank(name: string): number | undefined {
  const value = name.toLowerCase()
  if (value === 'check') return 0
  if (value === 'verify') return 1
  if (value === 'validate') return 2
  if (value === 'ci') return 3
  if (value === 'all') return 4
  if (value === 'test' || value === 'tests') return 5
  if (/^test[:_-]/u.test(value)) return 6
  if (value === 'typecheck' || value === 'type-check' || value === 'types') return 7
  if (value === 'lint') return 8
  if (value === 'build') return 9
  if (/^(?:check|verify|validate|typecheck|lint)[:_-]/u.test(value)) return 10
  if (/test/u.test(value)) return 11
  if (/(?:check|verify|validate|lint|typecheck)/u.test(value)) return 12
  if (/build/u.test(value)) return 13
  return undefined
}

function isTestNamed(name: string): boolean {
  return /test/iu.test(name)
}

function safeVerifySlot(slot: string): boolean {
  return slot !== ''
    && slot !== '.'
    && slot !== '..'
    && !slot.startsWith('.')
    && !slot.includes('/')
    && !slot.includes('\\')
    && !slot.includes('\0')
}

async function isFileAt(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function packageManagerOf(directory: string): Promise<'pnpm' | 'npm' | 'yarn' | 'bun'> {
  if (await isFileAt(join(directory, 'pnpm-lock.yaml'))) return 'pnpm'
  if (await isFileAt(join(directory, 'yarn.lock'))) return 'yarn'
  if (await isFileAt(join(directory, 'bun.lock')) || await isFileAt(join(directory, 'bun.lockb'))) return 'bun'
  if (await isFileAt(join(directory, 'package-lock.json'))) return 'npm'
  return 'pnpm'
}

async function readRepositoryText(directory: string, relative: string): Promise<string | undefined> {
  try {
    return await readFile(join(directory, relative), 'utf8')
  } catch {
    return undefined
  }
}

function rankedNames(names: readonly string[]): Array<{ name: string; rank: number; index: number }> {
  return names
    .map((name, index) => ({ name, rank: verificationNameRank(name), index }))
    .filter((entry): entry is { name: string; rank: number; index: number } => entry.rank !== undefined)
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
}

async function packageJsonCandidates(
  directory: string,
  readFiles: string[],
  notes: string[],
): Promise<WorkspaceVerifyCandidate[]> {
  const text = await readRepositoryText(directory, 'package.json')
  if (text === undefined) return []
  readFiles.push('package.json')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    notes.push('package.json is not valid JSON')
    return []
  }
  if (!isPlainObject(parsed)) {
    notes.push('package.json is not a JSON object')
    return []
  }
  if (!isPlainObject(parsed.scripts)) return []
  const manager = await packageManagerOf(directory)
  return rankedNames(Object.keys(parsed.scripts)).map(entry => ({
    command: `${manager} run ${entry.name}`,
    source: 'package.json',
    origin: `scripts.${entry.name}`,
    tests: isTestNamed(entry.name),
  }))
}

const MAKEFILE_NAMES = ['GNUmakefile', 'Makefile', 'makefile'] as const

async function makefileCandidates(
  directory: string,
  readFiles: string[],
  notes: string[],
): Promise<WorkspaceVerifyCandidate[]> {
  for (const name of MAKEFILE_NAMES) {
    const text = await readRepositoryText(directory, name)
    if (text === undefined) continue
    readFiles.push(name)
    const targets: string[] = []
    const declared = new Set<string>()
    for (const line of text.split(/\r?\n/u)) {
      const match = /^([A-Za-z0-9_.-]+)\s*:(?!=)/u.exec(line)
      if (match === null) continue
      const target = match[1] as string
      if (target.startsWith('.') || declared.has(target)) continue
      declared.add(target)
      targets.push(target)
    }
    return rankedNames(targets).map(entry => ({
      command: `make ${entry.name}`,
      source: name,
      origin: `target ${entry.name}`,
      tests: isTestNamed(entry.name),
    }))
  }
  return []
}

const CI_SINGLE_FILES = [
  '.gitlab-ci.yml',
  '.circleci/config.yml',
  'azure-pipelines.yml',
  '.travis.yml',
  'Jenkinsfile',
  '.gitee-ci.yml',
  '.gitee-ci.yaml',
] as const

const CI_WORKFLOW_DIRECTORIES = ['.github/workflows', '.gitee/workflows'] as const

async function ciFilesOf(directory: string): Promise<string[]> {
  const files: string[] = []
  for (const relative of CI_SINGLE_FILES) {
    if (await isFileAt(join(directory, relative))) files.push(relative)
  }
  for (const relativeDirectory of CI_WORKFLOW_DIRECTORIES) {
    let entries
    try {
      entries = await readdir(join(directory, relativeDirectory), { withFileTypes: true })
    } catch {
      continue
    }
    const names = entries
      .filter(entry => entry.isFile() && /\.ya?ml$/iu.test(entry.name))
      .map(entry => entry.name)
      .sort()
    for (const name of names) files.push(`${relativeDirectory}/${name}`)
  }
  return [...new Set(files)]
}

async function readmeFilesOf(directory: string): Promise<string[]> {
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter(entry => entry.isFile() && /^readme(?:\.|$)/iu.test(entry.name))
    .map(entry => entry.name)
    .sort()
}

const PACKAGE_COMMAND_PATTERN = /\b(pnpm|npm|yarn|bun)\s+(?:run\s+)?([A-Za-z][\w:.-]*)/gu
const MAKE_COMMAND_PATTERN = /\b(?:make|gmake)\s+([A-Za-z][\w.-]*)/gu
const OTHER_COMMAND_PATTERNS: ReadonlyArray<{ pattern: RegExp; tests: boolean }> = [
  { pattern: /\bgo\s+test\b[^\r\n`]*/gu, tests: true },
  { pattern: /\bcargo\s+test\b[^\r\n`]*/gu, tests: true },
  { pattern: /\bpytest\b[^\r\n`]*/gu, tests: true },
  { pattern: /\bgo\s+(?:build|vet)\b[^\r\n`]*/gu, tests: false },
  { pattern: /\bcargo\s+(?:check|clippy)\b[^\r\n`]*/gu, tests: false },
]

function trimCommandText(value: string): string {
  return value.trim().replace(/[`"')\],;]+$/u, '').trim()
}

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split('\n').length
}

/**
 * Read verification-like command text out of a CI configuration or README.
 * Only command text that actually appears in the file is offered; nothing is
 * composed. The examples are package-manager script runs, Make targets, and a
 * few common test/build entry points.
 */
function commandsInText(text: string, source: string): WorkspaceVerifyCandidate[] {
  const found: WorkspaceVerifyCandidate[] = []
  const seen = new Set<string>()
  const add = (command: string, tests: boolean, index: number): void => {
    const value = trimCommandText(command)
    if (value === '' || seen.has(value)) return
    seen.add(value)
    found.push({ command: value, source, origin: `line ${lineOf(text, index)}`, tests })
  }
  for (const match of text.matchAll(PACKAGE_COMMAND_PATTERN)) {
    const name = match[2] ?? ''
    if (verificationNameRank(name) === undefined) continue
    add(match[0], isTestNamed(name), match.index ?? 0)
  }
  for (const match of text.matchAll(MAKE_COMMAND_PATTERN)) {
    const name = match[1] ?? ''
    if (verificationNameRank(name) === undefined) continue
    add(match[0], isTestNamed(name), match.index ?? 0)
  }
  for (const { pattern, tests } of OTHER_COMMAND_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      add(match[0], tests, match.index ?? 0)
    }
  }
  return found
}

async function ciCandidates(
  directory: string,
  readFiles: string[],
): Promise<WorkspaceVerifyCandidate[]> {
  const candidates: WorkspaceVerifyCandidate[] = []
  for (const relative of await ciFilesOf(directory)) {
    const text = await readRepositoryText(directory, relative)
    if (text === undefined) continue
    readFiles.push(relative)
    candidates.push(...commandsInText(text, relative))
  }
  return candidates
}

async function readmeCandidates(
  directory: string,
  readFiles: string[],
): Promise<WorkspaceVerifyCandidate[]> {
  const candidates: WorkspaceVerifyCandidate[] = []
  for (const relative of await readmeFilesOf(directory)) {
    const text = await readRepositoryText(directory, relative)
    if (text === undefined) continue
    readFiles.push(relative)
    candidates.push(...commandsInText(text, relative))
  }
  return candidates
}

async function probeOneSlot(workspace: string, slot: string): Promise<WorkspaceVerifySlotProbe> {
  const empty = (notes: string[]): WorkspaceVerifySlotProbe => ({ slot, candidates: [], readFiles: [], notes })
  if (!safeVerifySlot(slot)) {
    return empty([`repository slot ${JSON.stringify(slot)} is not a safe directory name and was not probed`])
  }
  const directory = join(workspace, slot)
  try {
    const info = await stat(directory)
    if (!info.isDirectory()) return empty([`repository directory ${slot} is not a directory`])
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return empty([`repository directory ${slot} could not be read (${reason})`])
  }
  const readFiles: string[] = []
  const notes: string[] = []
  const found: WorkspaceVerifyCandidate[] = []
  found.push(...await packageJsonCandidates(directory, readFiles, notes))
  found.push(...await makefileCandidates(directory, readFiles, notes))
  found.push(...await ciCandidates(directory, readFiles))
  found.push(...await readmeCandidates(directory, readFiles))
  const seen = new Set<string>()
  const deduped = found.filter((candidate) => {
    if (seen.has(candidate.command)) return false
    seen.add(candidate.command)
    return true
  })
  if (deduped.length > MAX_VERIFY_CANDIDATES) {
    notes.push(
      `${deduped.length - MAX_VERIFY_CANDIDATES} further candidate(s) were read but are not offered `
        + `(the first ${MAX_VERIFY_CANDIDATES} are shown)`,
    )
  }
  return { slot, candidates: deduped.slice(0, MAX_VERIFY_CANDIDATES), readFiles, notes }
}

/**
 * Probe each repository slot for verification-command candidates.
 *
 * Every candidate is read from a real repository file (`package.json` scripts,
 * `Makefile` targets, CI configuration commands, or README commands). The
 * probe is read-only: it writes nothing and invents nothing. A slot whose
 * directory cannot be read simply yields no candidates plus a readable note.
 * @param input - Workspace root and the repository slots to probe.
 * @returns one probe result per slot, in the given order.
 */
export async function probeWorkspaceVerifyCandidates(
  input: WorkspaceVerifyProbeInput,
): Promise<WorkspaceVerifySlotProbe[]> {
  const probes: WorkspaceVerifySlotProbe[] = []
  for (const slot of input.slots) probes.push(await probeOneSlot(input.workspace, slot))
  return probes
}
