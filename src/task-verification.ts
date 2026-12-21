/**
 * Post-integration verification for one requirement worktree.
 *
 * Workers run only the tests relevant to their change. After a Task integrates
 * successfully the Host runs the configured full verification command on the
 * requirement worktree of each repository the Task touched. The command comes
 * from the plugin Config (per repository slot with its own timeout) and never
 * from the Task Packet's free-text testEnvironment. A verification run never
 * changes the git scene: the requirement worktree must still be clean and on
 * the same HEAD afterwards, otherwise the gate reports failure instead of
 * counting as passed.
 */

import { spawn } from 'node:child_process'
import type { GitRunner } from './git-runner.js'
import type { VerificationRepoConfig } from './config.js'

/** Output kept from one verification command (tail of stdout+stderr). */
const OUTPUT_LIMIT = 16_000
/** Length of the one-line summary written to a ticket Execution record. */
const SUMMARY_LIMIT = 1_200
/**
 * Command runs one repository verification may consume. The first run is the
 * normal attempt; the second is the single automatic requeue the Host performs
 * when another feature advanced the requirement HEAD while the command ran.
 */
const VERIFICATION_ATTEMPTS = 2

/** Stable reference prefix for a ticket Execution entry written by the gate. */
export const VERIFICATION_REFERENCE_PREFIX = 'verification:'
/** First words of every evidence line the gate writes into a ticket. */
export const VERIFICATION_EVIDENCE_PREFIX = 'Post-integration verification'

/** Outcome of one repository verification attempt. */
export type VerificationRepoStatus =
  | 'passed'
  | 'failed'
  | 'timeout'
  | 'dirty'
  | 'invalid-config'
  | 'not-configured'
  | 'skipped'
  /**
   * The requirement HEAD moved while the command ran (another feature merged
   * into the same requirement worktree), so the verdict belongs to a tree that
   * no longer exists. Not a code failure: the result needs a re-run.
   */
  | 'superseded'

/** One observed requirement-HEAD move during verification. */
export interface VerificationHeadMove {
  /** HEAD when the command run started. */
  from: string
  /** HEAD after the command run; advanced by another feature's merge. */
  to: string
}

/** One repository's verification facts. */
export interface VerificationRepoResult {
  repo: string
  requirementPath: string
  status: VerificationRepoStatus
  /** The configured command, when one was configured. */
  command?: string
  timeoutMs?: number
  durationMs: number
  /** Exit status when the command produced one; absent for timeouts/signals. */
  exitCode?: number
  /** Requirement HEAD when the judged (last) command run started. */
  headBefore?: string
  /** Requirement HEAD after the judged (last) command run. */
  headAfter?: string
  /** How many times the configured command ran (2 when a moved HEAD requeued it). */
  attempts?: number
  /**
   * Every requirement-HEAD move observed while verification ran, oldest first.
   * Present when another feature advanced the same requirement worktree during
   * the command; the verdict then belongs to the last attempt only.
   */
  headMoves?: VerificationHeadMove[]
  /** One-line, human-readable result summary. */
  summary: string
}

/** Aggregated verification outcome for one Task. */
export type VerificationGateOutcome = 'passed' | 'failed' | 'skipped' | 'not-configured' | 'superseded'

/** Aggregated verification result for one Task. */
export interface VerificationGateResult {
  outcome: VerificationGateOutcome
  repos: VerificationRepoResult[]
  /** Evidence lines ready for an Execution entry's Verification list. */
  verification: string[]
  /** Readable failure reasons; empty when the gate passed or was superseded. */
  unresolved: string[]
  message: string
}

/** Outcome of one configured verification command. */
export interface VerificationCommandResult {
  status: 'passed' | 'failed' | 'timeout'
  exitCode?: number | null
  durationMs: number
  stdout: string
  stderr: string
  summary: string
}

function appendOutput(previous: string, chunk: string): string {
  const next = previous + chunk
  return next.length <= OUTPUT_LIMIT ? next : next.slice(next.length - OUTPUT_LIMIT)
}

/** Collapse all whitespace so a value fits one Execution-record list item. */
export function oneLine(text: string, limit = SUMMARY_LIMIT): string {
  const flat = text.replace(/\s+/gu, ' ').trim()
  if (flat.length <= limit) return flat
  return `${flat.slice(0, Math.max(0, limit - 1))}…`
}

/** Stable, readable summary of a command's captured output. */
export function summarizeCommandOutput(stdout: string, stderr: string, limit = SUMMARY_LIMIT): string {
  const output = [stderr.trim(), stdout.trim()].filter(part => part !== '').join('\n')
  return oneLine(output === '' ? '(no output)' : output, limit)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Execute one verification command through the platform shell with a hard
 * timeout and optional abort signal. The whole process group is killed on
 * timeout/abort so a lingering child cannot keep the gate waiting.
 * @param input - command text, working directory, timeout, and signal.
 * @returns captured output and a readable outcome.
 */
export async function runVerificationCommand(input: {
  command: string
  cwd: string
  timeoutMs: number
  signal?: AbortSignal
}): Promise<VerificationCommandResult> {
  return await new Promise<VerificationCommandResult>((resolve) => {
    const started = Date.now()
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let aborted = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let removeAbort = (): void => {}

    const finish = (status: 'passed' | 'failed' | 'timeout', exitCode: number | null): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      removeAbort()
      const durationMs = Date.now() - started
      const tail = summarizeCommandOutput(stdout, stderr)
      const summary = timedOut
        ? `timed out after ${input.timeoutMs}ms; ${tail}`
        : aborted
          ? `aborted after ${durationMs}ms; ${tail}`
          : `exit ${exitCode ?? 'none'} in ${durationMs}ms; ${tail}`
      resolve({
        status,
        exitCode,
        durationMs,
        stdout,
        stderr,
        summary,
      })
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(input.command, {
        cwd: input.cwd,
        shell: true,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        // A separate process group lets the timeout kill the shell's children too.
        detached: process.platform !== 'win32',
      })
    } catch (error) {
      stderr = errorText(error)
      finish('failed', null)
      return
    }

    const kill = (): void => {
      if (child.pid === undefined) return
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch {
        try {
          child.kill('SIGKILL')
        } catch {
          // The process may already be gone.
        }
      }
    }

    timer = setTimeout(() => {
      timedOut = true
      kill()
    }, Math.max(1, input.timeoutMs))
    timer.unref?.()

    const onAbort = (): void => {
      aborted = true
      kill()
    }
    removeAbort = (): void => {
      input.signal?.removeEventListener('abort', onAbort)
    }
    input.signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout = appendOutput(stdout, chunk)
    })
    child.stderr?.on('data', (chunk: string) => {
      stderr = appendOutput(stderr, chunk)
    })
    child.on('error', (error) => {
      stderr = appendOutput(stderr, `\n${error.message}`)
      finish('failed', null)
    })
    child.on('close', (code) => {
      if (timedOut) {
        finish('timeout', code ?? null)
      } else if (aborted) {
        finish('failed', code ?? null)
      } else if (code === 0) {
        finish('passed', 0)
      } else {
        finish('failed', code ?? null)
      }
    })

    if (input.signal?.aborted === true) {
      aborted = true
      kill()
    }
  })
}

interface WorktreeState {
  head?: string
  dirtyPaths?: string[]
  error?: string
}

async function readWorktreeState(
  git: GitRunner,
  requirementPath: string,
  signal: AbortSignal | undefined,
): Promise<WorktreeState> {
  try {
    const head = await git.run(['rev-parse', 'HEAD'], {
      cwd: requirementPath,
      ...(signal === undefined ? {} : { signal }),
    })
    const status = await git.run(['status', '--porcelain', '--untracked-files=normal'], {
      cwd: requirementPath,
      ...(signal === undefined ? {} : { signal }),
    })
    const dirtyPaths = status.stdout
      .split('\n')
      .map(line => line.trim())
      .filter(line => line !== '')
    return { head: head.stdout.trim(), dirtyPaths }
  } catch (error) {
    return { error: errorText(error) }
  }
}

function dirtyText(paths: readonly string[]): string {
  const shown = paths.slice(0, 5)
  const more = paths.length > shown.length ? ` (and ${paths.length - shown.length} more)` : ''
  return `${shown.join('; ')}${more}`
}

/**
 * Run the configured verification for one requirement worktree and check that
 * the worktree is still clean and on the same HEAD afterwards.
 * @param input - repository slot, requirement worktree, config entry, git runner.
 * @returns the repository's verification result.
 */
export async function verifyRequirementWorktree(input: {
  repo: string
  requirementPath: string
  config: VerificationRepoConfig | undefined
  git: GitRunner
  signal?: AbortSignal
}): Promise<VerificationRepoResult> {
  const base = {
    repo: input.repo,
    requirementPath: input.requirementPath,
  }
  const config = input.config
  if (config === undefined) {
    return {
      ...base,
      status: 'not-configured',
      durationMs: 0,
      summary: `No verify.repos entry is configured for repository ${JSON.stringify(input.repo)}; verification did not run.`,
    }
  }
  const command = typeof config.command === 'string' ? config.command.trim() : ''
  const timeoutMs = config.timeoutMs
  if (command === '' || typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return {
      ...base,
      status: 'invalid-config',
      ...(command === '' ? {} : { command }),
      ...(typeof timeoutMs === 'number' ? { timeoutMs } : {}),
      durationMs: 0,
      summary: `Invalid verify.repos entry for repository ${JSON.stringify(input.repo)}: `
        + 'command must be a non-empty string and timeoutMs a positive number. Verification did not run.',
    }
  }

  const before = await readWorktreeState(input.git, input.requirementPath, input.signal)
  if (before.error !== undefined) {
    return {
      ...base,
      status: 'failed',
      command,
      timeoutMs,
      durationMs: 0,
      summary: `Cannot read the requirement worktree before verification: ${before.error}`,
    }
  }
  if ((before.dirtyPaths ?? []).length > 0) {
    return {
      ...base,
      status: 'dirty',
      command,
      timeoutMs,
      durationMs: 0,
      summary: `The requirement worktree is not clean before verification: ${dirtyText(before.dirtyPaths ?? [])}. The command did not run.`,
    }
  }

  const problems: string[] = []
  const headMoves: VerificationHeadMove[] = []
  let headBefore = before.head
  let attempts = 1
  let run = await runVerificationCommand({
    command,
    cwd: input.requirementPath,
    timeoutMs,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
  let after = await readWorktreeState(input.git, input.requirementPath, input.signal)
  // A concurrent merge by another feature advances the same requirement
  // worktree while the command runs, so the verdict belongs to a tree that no
  // longer exists. Never judge that run: re-run the verification once on the
  // new HEAD (the automatic requeue) and judge only the last attempt.
  while (
    attempts < VERIFICATION_ATTEMPTS
    && after.error === undefined
    && headBefore !== undefined
    && after.head !== undefined
    && headBefore !== after.head
  ) {
    headMoves.push({ from: headBefore, to: after.head })
    headBefore = after.head
    attempts += 1
    run = await runVerificationCommand({
      command,
      cwd: input.requirementPath,
      timeoutMs,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    after = await readWorktreeState(input.git, input.requirementPath, input.signal)
  }
  if (after.error !== undefined) {
    problems.push(`cannot check the requirement worktree after verification: ${after.error}`)
  }
  let superseded = false
  if (headBefore !== undefined && after.head !== undefined && headBefore !== after.head) {
    // The requeue itself raced: the result is not a verdict, only a rerun need.
    headMoves.push({ from: headBefore, to: after.head })
    superseded = true
  }
  if (!superseded && (after.dirtyPaths ?? []).length > 0) {
    problems.push(
      `the requirement worktree is not clean after verification: ${dirtyText(after.dirtyPaths ?? [])}`,
    )
  }
  const headMoveText = verificationHeadMoveText(headMoves, superseded)
  const status: VerificationRepoStatus = superseded
    ? 'superseded'
    : run.status === 'timeout'
      ? 'timeout'
      : run.status === 'failed'
        ? 'failed'
        : problems.length > 0
          ? ((after.dirtyPaths ?? []).length > 0 ? 'dirty' : 'failed')
          : 'passed'
  // The HEAD-race fact comes first so a truncated summary still says this is a
  // concurrent-merge race, not a code problem.
  const summary = [headMoveText, run.summary, ...problems].filter(part => part !== '').join('; ')
  return {
    ...base,
    status,
    command,
    timeoutMs,
    durationMs: run.durationMs,
    ...(run.exitCode === null || run.exitCode === undefined ? {} : { exitCode: run.exitCode }),
    ...(headBefore === undefined ? {} : { headBefore }),
    ...(after.head === undefined ? {} : { headAfter: after.head }),
    attempts,
    ...(headMoves.length === 0 ? {} : { headMoves }),
    summary,
  }
}

/**
 * Explain a requirement-HEAD move in one line for a ticket record. It always
 * says `HEAD moved from <old> to <new>` so a person reading the record sees a
 * concurrent merge, not a code failure.
 * @param moves - observed moves, oldest first.
 * @param superseded - true when the requeued run advanced HEAD again.
 * @returns the sentence, or an empty string when HEAD did not move.
 */
function verificationHeadMoveText(
  moves: readonly VerificationHeadMove[],
  superseded: boolean,
): string {
  if (moves.length === 0) return ''
  const steps = moves
    .map((move, index) => (index === 0
      ? `from ${move.from} to ${move.to}`
      : `, then from ${move.from} to ${move.to}`))
    .join('')
  const moved = `HEAD moved ${steps} while verification ran`
  return superseded
    ? `${moved}; the Host requeued verification once but the requirement HEAD kept moving, `
      + 'so the result is superseded, not a failure, and another verification run is needed'
    : `${moved}; the Host requeued verification once and re-ran it against the new HEAD`
}

/**
 * Format one repository verification result as one-line evidence for a ticket
 * Execution record. Command, duration, pass/fail, and summary are all present.
 * @param result - one repository's verification result.
 * @returns evidence lines (always at least one).
 */
export function verificationEvidence(result: VerificationRepoResult): string[] {
  const repo = JSON.stringify(result.repo)
  switch (result.status) {
    case 'passed':
      return [
        `${VERIFICATION_EVIDENCE_PREFIX} passed for repository ${repo}: `
          + `command ${JSON.stringify(result.command ?? '')}; duration ${result.durationMs}ms; exit 0; `
          + `summary: ${oneLine(result.summary)}`,
      ]
    case 'failed':
    case 'timeout':
    case 'dirty':
    case 'invalid-config': {
      const command = result.command === undefined ? '' : `command ${JSON.stringify(result.command)}; `
      const duration = `duration ${result.durationMs}ms; `
      const exit = result.exitCode === undefined ? '' : `exit ${result.exitCode}; `
      return [
        `${VERIFICATION_EVIDENCE_PREFIX} failed for repository ${repo}: ${command}${duration}${exit}`
          + `summary: ${oneLine(result.summary)}`,
      ]
    }
    case 'superseded': {
      const command = result.command === undefined ? '' : `command ${JSON.stringify(result.command)}; `
      const duration = `duration ${result.durationMs}ms; `
      const exit = result.exitCode === undefined ? '' : `exit ${result.exitCode}; `
      return [
        `${VERIFICATION_EVIDENCE_PREFIX} superseded for repository ${repo}: ${command}${duration}${exit}`
          + `attempts ${result.attempts ?? 1}; summary: ${oneLine(result.summary)}`,
      ]
    }
    case 'not-configured':
      return [
        `${VERIFICATION_EVIDENCE_PREFIX} not configured for repository ${repo}: ${oneLine(result.summary)}`,
      ]
    case 'skipped':
      return [
        `${VERIFICATION_EVIDENCE_PREFIX} skipped for repository ${repo}: ${oneLine(result.summary)}`,
      ]
  }
}

/**
 * Aggregate repository results into one Task-level gate outcome.
 * @param repos - per-repository verification results in execution order.
 * @returns the gate outcome plus evidence and readable unresolved reasons.
 */
export function verificationGateResult(repos: VerificationRepoResult[]): VerificationGateResult {
  const verification = repos.flatMap(verificationEvidence)
  const unresolved = repos
    .filter(repo => repo.status === 'failed' || repo.status === 'timeout'
      || repo.status === 'dirty' || repo.status === 'invalid-config')
    .map(repo => (
      `${VERIFICATION_EVIDENCE_PREFIX} failed for repository ${JSON.stringify(repo.repo)}: ${repo.summary}`
    ))
  const superseded = repos.filter(repo => repo.status === 'superseded')
  let outcome: VerificationGateOutcome = 'passed'
  if (unresolved.length > 0) outcome = 'failed'
  else if (superseded.length > 0) outcome = 'superseded'
  else if (repos.length > 0 && repos.every(repo => repo.status === 'not-configured')) outcome = 'not-configured'
  else if (repos.length > 0 && repos.every(repo => repo.status === 'skipped')) outcome = 'skipped'
  const message = outcome === 'failed'
    ? unresolved.join('; ')
    : outcome === 'superseded'
      ? superseded
        .map(repo => (
          `${VERIFICATION_EVIDENCE_PREFIX} for repository ${JSON.stringify(repo.repo)} is superseded: ${repo.summary}`
        ))
        .join('; ')
      : outcome === 'not-configured'
        ? 'Post-integration verification is not configured for the assigned repositories; no command ran.'
        : outcome === 'skipped'
          ? 'Post-integration verification was skipped by the ticket.'
          : `Post-integration verification passed for ${repos.map(repo => JSON.stringify(repo.repo)).join(', ')}.`
  return { outcome, repos, verification, unresolved, message }
}

/**
 * Whether a ticket Execution entry was written by the post-integration
 * verification gate (a pass or a failure).
 * @param reference - Execution entry reference.
 * @returns true for the gate's stable `verification:<task>` reference.
 */
export function isVerificationReference(reference: string | undefined): boolean {
  return typeof reference === 'string' && reference.startsWith(VERIFICATION_REFERENCE_PREFIX)
}
