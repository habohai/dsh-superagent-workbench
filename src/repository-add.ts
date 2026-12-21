/**
 * Bulk repository onboarding: clone URL / local-path sources as worktrees
 * under the Workspace root and append them to the `WORKSPACE.md` repository
 * table in one all-or-nothing operation.
 *
 * The operation validates every row and slot before touching disk, clones the
 * sources one by one, and only then rewrites the table. Any failure removes
 * every directory this operation created and leaves `WORKSPACE.md` byte-for-
 * byte unchanged. Credentials stay with the local `git` process: the plugin
 * stores no token and never reads one.
 */

import { randomUUID } from 'node:crypto'
import { lstat, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { GitRunner } from './git-runner.js'
import { parseRepositoryTable, repositoryTableWriteBlocker, rewriteRepositoryTable } from './repository-table.js'
import type { RepositoryTableRow } from './repository-table.js'
import { isRepositoryKind } from './repository-state-contract.js'
import type { RepositoryKind } from './repository-state-contract.js'
import type { AddedRepository, RepositoryAddRequest } from './repository-add-contract.js'

/** Stable failure codes for the bulk repository add operation. */
export type RepositoryAddErrorCode =
  | 'repository-add-invalid'
  | 'repository-add-conflict'
  | 'repository-add-failed'
  | 'repository-add-branch-mismatch'

/** Typed bulk repository add failure carrying a stable code for callers. */
export class RepositoryAddError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable explanation.
   * @param details - optional structured facts, such as the offending row.
   */
  constructor(
    readonly code: RepositoryAddErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'RepositoryAddError'
  }
}

/** Input for one all-or-nothing bulk add. */
export interface AddWorkspaceRepositoriesInput {
  /** Canonical Workspace root that owns `WORKSPACE.md` and the worktrees. */
  workspaceRoot: string
  /** Rows of the bulk form, in submission order. */
  repositories: readonly RepositoryAddRequest[]
  /** Shared local Git runner (the only credential path used). */
  git: GitRunner
  /**
   * Migration applies set this: every row must carry the branch the preview
   * resolved, and a row without one is refused instead of silently cloning the
   * source's default branch.
   */
  requireBranch?: boolean
  signal?: AbortSignal
}

/** Result of a successful bulk add. */
export interface AddWorkspaceRepositoriesResult {
  /** Canonical Workspace root the repositories were added to. */
  workspace: string
  /** The rows appended to the table, in submission order. */
  repositories: AddedRepository[]
  /** Every repository-table row after the add, in table order. */
  rows: RepositoryTableRow[]
}

interface ResolvedSource {
  kind: 'url' | 'local'
  /** What is passed to `git clone`: the URL as given, or the canonical local path. */
  value: string
}

interface RepositoryPlan {
  index: number
  type: RepositoryKind
  /** The source exactly as the user gave it, recorded in the table. */
  sourceInput: string
  /** The source actually handed to `git clone`. */
  source: string
  slot: string
  target: string
  branch?: string
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Whether a slot is a single safe path segment for a repository worktree.
 * Mirrors the layout parser rule and also refuses the reserved `docs/` name.
 * @param slot - candidate slot name.
 * @returns true when the slot cannot escape the Workspace root.
 */
export function isSafeRepositorySlot(slot: string): boolean {
  return slot !== ''
    && slot !== '.'
    && slot !== '..'
    && slot !== 'docs'
    && !slot.startsWith('.')
    && !slot.includes('/')
    && !slot.includes('\\')
    && !/[\u0000-\u001f\u007f]/u.test(slot)
}

function looksLikeUrl(source: string): boolean {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(source)) return true
  // scp-like URL: git@github.com:owner/repo.git
  return /^[^/\\\s]+@[^:/\s]+:.+/u.test(source)
}

/**
 * Classify one source string. A local path is any non-URL string that exists
 * as a directory when resolved from the Workspace root; a path-looking string
 * (`/...`, `./...`, `../...`) that does not exist is an explicit error rather
 * than a silent URL guess.
 */
async function resolveRepositorySource(workspaceRoot: string, source: string): Promise<ResolvedSource> {
  if (looksLikeUrl(source)) return { kind: 'url', value: source }
  const candidate = isAbsolute(source) ? source : resolve(workspaceRoot, source)
  try {
    const info = await stat(candidate)
    if (info.isDirectory()) return { kind: 'local', value: await realpath(candidate) }
  } catch (error) {
    if (!(error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error
  }
  if (isAbsolute(source) || source.startsWith('./') || source.startsWith('../')) {
    throw new RepositoryAddError(
      'repository-add-invalid',
      `Local repository path does not exist or is not a directory: ${source}`,
      { source },
    )
  }
  return { kind: 'url', value: source }
}

function sanitizeSlotBase(raw: string): string {
  const base = raw
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .replace(/\s+/gu, '-')
    .replace(/[\\/:]+/gu, '-')
    .replace(/^\.+/u, '')
    .replace(/\.+$/u, '')
  if (base === '' || base === '.' || base === '..') return 'repository'
  if (base === 'docs') return 'docs-repo'
  return base
}

/**
 * Derive the default slot name from a repository source: the last path
 * segment without a trailing `.git`, with only path-safe characters kept.
 * @param source - Git URL or local path as the user gave it.
 * @returns the default slot name candidate.
 */
export function repositorySlotBaseFromSource(source: string): string {
  let path = source.trim()
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(path)) {
    try {
      path = new URL(path).pathname
    } catch {
      // Fall through to the plain path split below.
    }
  } else {
    path = path.replace(/[?#].*$/u, '')
  }
  const trimmed = path.replace(/[\\/]+$/u, '')
  const segments = trimmed.split(/[\\/:]/u)
  let last = segments[segments.length - 1] ?? ''
  try {
    last = decodeURIComponent(last)
  } catch {
    // Keep the raw segment when it is not valid percent-encoding.
  }
  last = last.replace(/\.git$/iu, '')
  return sanitizeSlotBase(last)
}

async function nextAvailableSlot(base: string, reserved: Set<string>, workspaceRoot: string): Promise<string> {
  if (!reserved.has(base) && !(await pathExists(join(workspaceRoot, base)))) return base
  for (let suffix = 2; suffix <= 9999; suffix += 1) {
    const candidate = `${base}-${suffix}`
    if (reserved.has(candidate)) continue
    if (await pathExists(join(workspaceRoot, candidate))) continue
    return candidate
  }
  throw new RepositoryAddError(
    'repository-add-conflict',
    `Could not find a free slot for repository name ${JSON.stringify(base)} after 9998 suffixes.`,
    { base },
  )
}

async function validateBranch(
  git: GitRunner,
  workspaceRoot: string,
  branch: string,
  signal?: AbortSignal,
): Promise<void> {
  let checked
  try {
    checked = await git.run(['check-ref-format', '--branch', branch], {
      cwd: workspaceRoot,
      ...(signal === undefined ? {} : { signal }),
    })
  } catch (error) {
    throw new RepositoryAddError(
      'repository-add-invalid',
      `Invalid branch name ${JSON.stringify(branch)}: ${failureMessage(error)}`,
      { branch },
    )
  }
  // `check-ref-format --branch` expands things like `@{-1}` to the previous
  // branch name; only an unchanged name is a literal branch we can clone.
  if (checked.stdout.trim() !== branch) {
    throw new RepositoryAddError(
      'repository-add-invalid',
      `Invalid branch name ${JSON.stringify(branch)}: it must be a literal branch name.`,
      { branch },
    )
  }
}

function defaultBranchOf(abbreviatedRef: string): string | undefined {
  const branch = abbreviatedRef.trim()
  if (branch === '' || branch === 'HEAD') return undefined
  return branch
}

/** Read the branch a cloned worktree actually has checked out. */
async function checkedOutBranch(
  git: GitRunner,
  target: string,
  signal?: AbortSignal,
): Promise<string> {
  const head = await git.run(['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: target,
    ...(signal === undefined ? {} : { signal }),
  })
  return head.stdout.trim()
}

/**
 * The mismatch a requested branch must never survive: `git clone --branch`
 * accepted the value (a tag, for example, clones into a detached HEAD) but the
 * checkout is not the requested branch. Writing the table would then record a
 * branch the worktree is not on.
 */
function branchMismatchError(
  plan: RepositoryPlan,
  actual: string,
  phase: 'clone' | 'table',
): RepositoryAddError {
  const expected = plan.branch ?? ''
  const actualLabel = actual === '' || actual === 'HEAD'
    ? `detached HEAD (${actual || 'unreadable'})`
    : JSON.stringify(actual)
  return new RepositoryAddError(
    'repository-add-branch-mismatch',
    `Repository ${JSON.stringify(plan.sourceInput)} (slot ${JSON.stringify(plan.slot)}, row ${plan.index + 1}) `
      + `was requested for branch ${JSON.stringify(expected)} but its HEAD is ${actualLabel} `
      + (phase === 'clone' ? 'right after cloning' : 'right before writing WORKSPACE.md')
      + '; refusing to write a table that would disagree with the checkout.',
    {
      row: plan.index + 1,
      slot: plan.slot,
      source: plan.sourceInput,
      requestedBranch: expected,
      actualBranch: actual,
    },
  )
}

async function cloneOne(
  git: GitRunner,
  workspaceRoot: string,
  plan: RepositoryPlan,
  signal?: AbortSignal,
): Promise<void> {
  const args: string[] = ['clone', '--quiet']
  if (plan.branch !== undefined) args.push('--branch', plan.branch)
  args.push('--', plan.source, plan.target)
  await git.run(args, {
    cwd: workspaceRoot,
    ...(signal === undefined ? {} : { signal }),
  })
  const actual = await checkedOutBranch(git, plan.target, signal)
  if (plan.branch !== undefined) {
    // Assert the checkout really is the requested branch. A tag (or any other
    // non-branch ref) named in `--branch` clones into a detached HEAD, so
    // trusting the command line would let the table and the worktree diverge.
    if (actual !== plan.branch) throw branchMismatchError(plan, actual, 'clone')
    return
  }
  const branch = defaultBranchOf(actual)
  if (branch === undefined) {
    throw new RepositoryAddError(
      'repository-add-invalid',
      `Repository ${JSON.stringify(plan.sourceInput)} has a detached HEAD and no branch was given; `
        + 'name a branch explicitly.',
      { source: plan.sourceInput },
    )
  }
  plan.branch = branch
}

async function writeTableAtomically(path: string, content: string): Promise<void> {
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, content, 'utf8')
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

async function rollback(paths: readonly string[]): Promise<string[]> {
  const failures: string[] = []
  for (const path of [...paths].reverse()) {
    try {
      await rm(path, { recursive: true, force: true })
    } catch (error) {
      failures.push(`${path}: ${failureMessage(error)}`)
    }
  }
  return failures
}

function validateRequest(request: RepositoryAddRequest, index: number): {
  type: RepositoryKind
  sourceInput: string
  branch?: string
  requestedSlot?: string
} {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    throw new RepositoryAddError('repository-add-invalid', `Repository row ${index + 1} must be an object.`, { row: index + 1 })
  }
  if (!isRepositoryKind(request.type)) {
    throw new RepositoryAddError(
      'repository-add-invalid',
      `Repository row ${index + 1} has invalid type ${JSON.stringify(request.type)}; expected dev, contract, or reference.`,
      { row: index + 1, type: request.type },
    )
  }
  const sourceInput = typeof request.source === 'string' ? request.source.trim() : ''
  if (sourceInput === '' || sourceInput.includes('\0')) {
    throw new RepositoryAddError(
      'repository-add-invalid',
      `Repository row ${index + 1} needs a non-empty URL or local path.`,
      { row: index + 1 },
    )
  }
  const branch = typeof request.branch === 'string' ? request.branch.trim() : ''
  const slot = typeof request.slot === 'string' ? request.slot.trim() : ''
  return {
    type: request.type,
    sourceInput,
    ...(branch === '' ? {} : { branch }),
    ...(slot === '' ? {} : { requestedSlot: slot }),
  }
}

/**
 * Add a batch of repositories to a Workspace, all-or-nothing.
 *
 * Every row is validated (type, source, branch, slot) before disk is touched.
 * Each source is cloned directly under the Workspace root at its slot; the
 * table is rewritten only after every clone succeeded. On any failure the
 * table stays byte-for-byte unchanged and all directories created by this
 * call are removed.
 * @param input - Workspace root, bulk rows, Git runner, and cancellation signal.
 * @returns the added rows and the whole resulting repository table.
 */
export async function addWorkspaceRepositories(
  input: AddWorkspaceRepositoriesInput,
): Promise<AddWorkspaceRepositoriesResult> {
  const workspaceRoot = resolve(input.workspaceRoot)
  const requests = input.repositories
  if (!Array.isArray(requests) || requests.length === 0) {
    throw new RepositoryAddError('repository-add-invalid', 'Add at least one repository row.')
  }
  const tablePath = join(workspaceRoot, 'WORKSPACE.md')
  let original: string
  try {
    original = await readFile(tablePath, 'utf8')
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      throw new RepositoryAddError(
        'repository-add-conflict',
        `WORKSPACE.md is missing at ${tablePath}; the repository table cannot be rewritten.`,
        { path: tablePath },
      )
    }
    throw error
  }
  const blocker = repositoryTableWriteBlocker(original)
  if (blocker !== undefined) {
    throw new RepositoryAddError('repository-add-conflict', blocker)
  }
  const parsed = parseRepositoryTable(original)

  const reserved = new Set(parsed.rows.map(row => row.slot))
  const plans: RepositoryPlan[] = []
  for (let index = 0; index < requests.length; index += 1) {
    const validated = validateRequest(requests[index] as RepositoryAddRequest, index)
    if (validated.branch === undefined && input.requireBranch === true) {
      throw new RepositoryAddError(
        'repository-add-invalid',
        `Repository row ${index + 1} (${JSON.stringify(validated.sourceInput)}) has no resolved branch; a migration `
          + "never falls back to the source's default branch. Check out a branch in the old worktree (or record one "
          + 'in its table / .dsh-workspace.json) and preview the migration again. Nothing was written.',
        { row: index + 1, source: validated.sourceInput },
      )
    }
    if (validated.branch !== undefined) {
      await validateBranch(input.git, workspaceRoot, validated.branch, input.signal)
    }
    const resolved = await resolveRepositorySource(workspaceRoot, validated.sourceInput)
    let slot: string
    if (validated.requestedSlot !== undefined) {
      slot = validated.requestedSlot
      if (!isSafeRepositorySlot(slot)) {
        throw new RepositoryAddError(
          'repository-add-invalid',
          `Repository slot ${JSON.stringify(slot)} is not a safe single path segment.`,
          { row: index + 1, slot },
        )
      }
      if (reserved.has(slot)) {
        throw new RepositoryAddError(
          'repository-add-conflict',
          `Repository slot ${JSON.stringify(slot)} already exists in the WORKSPACE.md repository table.`,
          { row: index + 1, slot },
        )
      }
      if (await pathExists(join(workspaceRoot, slot))) {
        throw new RepositoryAddError(
          'repository-add-conflict',
          `Repository slot ${JSON.stringify(slot)} already exists under the Workspace root; refusing to overwrite it.`,
          { row: index + 1, slot },
        )
      }
    } else {
      slot = await nextAvailableSlot(repositorySlotBaseFromSource(validated.sourceInput), reserved, workspaceRoot)
    }
    reserved.add(slot)
    plans.push({
      index,
      type: validated.type,
      sourceInput: validated.sourceInput,
      source: resolved.value,
      slot,
      target: join(workspaceRoot, slot),
      ...(validated.branch === undefined ? {} : { branch: validated.branch }),
    })
  }

  const attempted: RepositoryPlan[] = []
  try {
    for (const plan of plans) {
      if (input.signal?.aborted === true) throw new Error('Repository add was aborted.')
      attempted.push(plan)
      try {
        await cloneOne(input.git, workspaceRoot, plan, input.signal)
      } catch (error) {
        if (error instanceof RepositoryAddError) throw error
        throw new RepositoryAddError(
          'repository-add-failed',
          `Repository ${JSON.stringify(plan.sourceInput)} (row ${plan.index + 1}) could not be fetched: ${failureMessage(error)}`,
          { row: plan.index + 1, source: plan.sourceInput, slot: plan.slot },
        )
      }
    }

    const current = await readFile(tablePath, 'utf8')
    if (current !== original) {
      throw new RepositoryAddError(
        'repository-add-conflict',
        'WORKSPACE.md changed while repositories were being fetched; nothing was written and the fetched worktrees were removed.',
      )
    }
    // Last gate before the table write: re-read every slot's actual HEAD and
    // refuse to record a branch the checkout does not have. This also catches
    // a branch that moved between the clone and this line.
    for (const plan of plans) {
      if (plan.branch === undefined) {
        throw new RepositoryAddError(
          'repository-add-branch-mismatch',
          `Repository ${JSON.stringify(plan.sourceInput)} (slot ${JSON.stringify(plan.slot)}, row ${plan.index + 1}) `
            + 'has no resolved branch right before writing WORKSPACE.md; refusing to record a branch the checkout '
            + 'does not prove.',
          { row: plan.index + 1, slot: plan.slot, source: plan.sourceInput },
        )
      }
      const actual = await checkedOutBranch(input.git, plan.target, input.signal)
      if (actual !== plan.branch) throw branchMismatchError(plan, actual, 'table')
    }
    const rows: RepositoryTableRow[] = [
      ...parsed.rows,
      ...plans.map(plan => ({
        slot: plan.slot,
        type: plan.type,
        repository: plan.sourceInput,
        branch: plan.branch ?? '',
        directory: plan.slot,
      })),
    ]
    const rewritten = rewriteRepositoryTable(original, rows)
    await writeTableAtomically(tablePath, rewritten)
    return {
      workspace: workspaceRoot,
      repositories: plans.map(plan => ({
        slot: plan.slot,
        type: plan.type,
        repository: plan.sourceInput,
        branch: plan.branch ?? '',
        directory: plan.slot,
      })),
      rows,
    }
  } catch (error) {
    const failures = await rollback(attempted.map(plan => plan.target))
    const rollbackNote = failures.length === 0
      ? `The repository table was not written and ${attempted.length} fetched worktree(s) were removed.`
      : `The repository table was not written, but rollback could not remove: ${failures.join('; ')}`
    const reason = failureMessage(error)
    const code = error instanceof RepositoryAddError ? error.code : 'repository-add-failed'
    const details = error instanceof RepositoryAddError ? error.details : {}
    throw new RepositoryAddError(code, `${reason} ${rollbackNote}`, details)
  }
}
