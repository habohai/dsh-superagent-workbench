/**
 * Post-integration verification for one requirement worktree.
 *
 * Workers run only the tests relevant to their change. After a Task integrates
 * successfully the Host runs the configured full verification command on the
 * requirement worktree of each repository the Task touched. The command comes
 * from the plugin Config (per repository slot with its own timeout) and never
 * from the Task Packet's free-text testEnvironment. A verification run never
 * changes the git scene: the requirement worktree must still be clean and on
 * the same HEAD afterwards. A moved HEAD or a worktree that became dirty while
 * a passing command ran is a superseded verdict, not a code failure: nothing
 * was proven about the merged result, so the Host re-runs verification once
 * (shared one-re-run budget) and only a second consecutive dirty verdict falls
 * back to a failure.
 */

import { spawn } from 'node:child_process'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { GitRunner } from './git-runner.js'
import type { VerificationRepoConfig } from './config.js'
import type { WorkspaceVerificationAffectedConfig } from './workspace-verify-config.js'

/** Output kept from one verification command (tail of stdout+stderr). */
const OUTPUT_LIMIT = 8_000_000
/** Length of the one-line summary written to a ticket Execution record. */
const SUMMARY_LIMIT = 1_200
/**
 * Length budget for a failed verification summary. It is larger than the
 * success budget because it must keep the failing test names; a success
 * record keeps the smaller SUMMARY_LIMIT.
 */
const FAILURE_SUMMARY_LIMIT = 2_000
/** Raw output tail kept after the extracted failing tests in a failure summary. */
const FAILURE_TAIL_LIMIT = 400
/** Failing tests named in one summary; further failures are counted, not listed. */
const MAX_REPORTED_FAILURES = 10
/** Failing tests that also get their first error line; the rest keep only the name. */
const MAX_ERROR_LINES = 4
/** Per-failure cap so every listed failure keeps its `test at` header and name. */
const FAILURE_ITEM_LIMIT = 300
/**
 * Command runs one repository verification may consume. The first run is the
 * normal attempt; the second is the single automatic requeue the Host performs
 * when another feature advanced the requirement HEAD while the command ran.
 */
const VERIFICATION_ATTEMPTS = 2

/** How often a running verification reports its accumulated output while it runs. */
const OUTPUT_STREAM_INTERVAL_MS = 250

/** One captured verification command output for the persisted failure log. */
export interface VerificationOutput {
  stdout: string
  stderr: string
}

/** Stable reference prefix for a ticket Execution entry written by the gate. */
export const VERIFICATION_REFERENCE_PREFIX = 'verification:'
/** First words of every evidence line the gate writes into a ticket. */
export const VERIFICATION_EVIDENCE_PREFIX = 'Post-integration verification'

/**
 * Readable Chinese line for a verification failure: a suspected wrong
 * verification command is attributed by the Domain Lead (DL), confirmed by a
 * human, written through the 02 `set-verify-config` entry, and re-run through
 * the existing verification-only retry path. The config is never edited
 * automatically. Written together with the English line below so every
 * persistent failure record and stop message stays readable in both languages.
 */
export const VERIFICATION_COMMAND_FIX_HINT_ZH =
  '若怀疑验证命令/路径不对（命令错，不是代码错）：由领域主责 DL 提新命令 + 证据 → 人确认 → '
  + '用 superagent_workspace set-verify-config 改 verify-config（.scratch/verify-config.json）→ 走现有验证重跑路径'
  + '（下一次新授权只重跑验证）；不会自动改配置。'

/** Readable English line for the same verification-command fix path. */
export const VERIFICATION_COMMAND_FIX_HINT_EN =
  'If you suspect the verification command or path is wrong (a command problem, not a code failure): '
  + 'the Domain Lead (DL) proposes a new command + evidence → a human confirms → change verify-config '
  + '(.scratch/verify-config.json) via superagent_workspace set-verify-config → use the existing verification '
  + 're-run path (the next new authorization re-runs verification only); the config is never changed automatically.'

/**
 * Both languages of the command-attribution hint, exactly as written into the
 * failure record and stopMessage. It deliberately contains no state change:
 * nothing in the gate ever edits the verification config.
 * @returns the bilingual readable hint.
 */
export function verificationCommandFixHint(): string {
  return `${VERIFICATION_COMMAND_FIX_HINT_ZH} ${VERIFICATION_COMMAND_FIX_HINT_EN}`
}

/**
 * The facts a person needs to attribute a verification failure to the code or
 * to the command: the command that ran, its exit code, and where the complete
 * output was persisted.
 * @param result - one failed repository verification result.
 * @returns a one-line summary of the command, exit code, and output path.
 */
export function verificationFailureFacts(result: VerificationRepoResult): string {
  const command = result.command === undefined ? '(none)' : JSON.stringify(result.command)
  const exitCode = result.exitCode === undefined ? 'none' : String(result.exitCode)
  const output = result.logPath === undefined ? '(not persisted)' : result.logPath
  return `command ${command}; exit code: ${exitCode}; full output: ${output}`
}

/**
 * Stable phrase the gate writes when the judged command exited 0 but the
 * requirement worktree was dirty afterwards. The next verification reads it
 * from the ticket's Execution entries to spend the one dirty-worktree re-run.
 */
export const DIRTY_WORKTREE_AFTER_VERIFICATION = 'the requirement worktree is not clean after verification'

/** Why a repository verification verdict is superseded. */
export type VerificationSupersedeReason = 'head-move' | 'dirty-worktree'

/** Outcome of one repository verification attempt. */
export type VerificationRepoStatus =
  | 'passed'
  | 'failed'
  | 'timeout'
  /**
   * The requirement worktree was already dirty before the command could run,
   * so nothing was verified. Kept as a failure: no passing verdict exists.
   */
  | 'dirty'
  | 'invalid-config'
  | 'not-configured'
  | 'skipped'
  /**
   * The verdict was invalidated while the command ran, so it belongs to a
   * scene that no longer exists. Not a code failure: another feature advanced
   * the requirement HEAD (`head-move`) or a concurrent change left the
   * worktree dirty after a passing command (`dirty-worktree`); the result
   * needs the one automatic re-run.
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
  /**
   * The requirement HEAD of the judged (last) verification attempt: the commit
   * the verdict is about (the HEAD the last command run started from). Without
   * a HEAD move that is the HEAD before the first command ran; after an
   * automatic requeue it is the new HEAD the last attempt started from. A
   * superseded verdict names the target of its invalidated last attempt.
   */
  verifiedCommit?: string
  /**
   * The requirement HEAD this verdict is about. Same value as `verifiedCommit`;
   * the explicit `verifiedHead` name is what the reuse/report wording uses.
   */
  verifiedHead?: string
  /**
   * What the gate decided to run for this repository: the full command, a set of
   * impacted tests selected from the changed paths, or a prior passing result
   * reused without running a command. Carries the changed paths, selected tests
   * and the readable reason (verify-efficiency/02).
   */
  selection?: VerificationSelectionEvidence
  /** Selected impacted test paths when `selection.mode` is `affected`. */
  selectedTests?: string[]
  /** How many times the configured command ran (2 when a moved HEAD requeued it). */
  attempts?: number
  /**
   * Every requirement-HEAD move observed while verification ran, oldest first.
   * Present when another feature advanced the same requirement worktree during
   * the command; the verdict then belongs to the last attempt only.
   */
  headMoves?: VerificationHeadMove[]
  /**
   * Why the verdict is superseded: another feature advanced the requirement
   * HEAD, or a concurrent change dirtied the worktree after a passing command.
   * Present exactly for a `superseded` status.
   */
  supersedeReason?: VerificationSupersedeReason
  /**
   * Workspace-relative changed paths that made a `superseded` (or the
   * two-strike `failed`) verdict dirty. Present only when a passing command
   * left the worktree dirty; a genuine failure keeps its old summary shape.
   */
  dirtyPaths?: string[]
  /** One-line, human-readable result summary. */
  summary: string
  /**
   * Workspace-relative path of the persisted full-output log. Present for a
   * failed, timed-out, dirty or superseded run whose output was saved, and for
   * a passing verify request (closeout / verification retry), which also writes
   * a log so its result stays locatable. Inline integration verification still
   * writes a log only on failure.
   */
  logPath?: string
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
  /**
   * The verified target commit, present when every repository the gate judged
   * was pinned to the same commit (the common single-repository case).
   */
  verifiedCommit?: string
  /** Same as verifiedCommit: the verified requirement HEAD when every repo agreed. */
  verifiedHead?: string
  /** The verified target commit per repository slot, whenever one was recorded. */
  verifiedCommits?: Record<string, string>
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

/** One failing test extracted from node:test output. */
export interface VerificationFailureDetail {
  /** `file:line:column` from the node:test `test at` header, when present. */
  testAt?: string
  /** Test name from the `✖ <name> (Nms)` line. */
  name: string
  /** First `AssertionError: …` / `Error: …` line below the failure, when present. */
  errorLine?: string
}

const ANSI_ESCAPE = /\u001b\[[0-9;]*m/gu

/** Read one `AssertionError: …` / `Error: …` line, when the line is one. */
function errorLineOf(line: string): string | undefined {
  const trimmed = line.trim()
  if (trimmed === '') return undefined
  const match = /^(?:[A-Z][A-Za-z0-9]*Error|Error|Exception)(?:\s*\[[^\]]*\])?:/u.exec(trimmed)
  return match === null ? undefined : trimmed
}

/**
 * Extract failing test names and their first error line from a node:test run.
 * The `✖ failing tests:` section is authoritative; without one (for example a
 * plain shell error) no `test at` header exists and the list stays empty.
 * @param stdout - captured stdout.
 * @param stderr - captured stderr.
 * @returns failing tests in report order, de-duplicated by location and name.
 */
export function extractVerificationFailures(
  stdout: string,
  stderr: string,
): VerificationFailureDetail[] {
  const lines = `${stdout}\n${stderr}`.replace(ANSI_ESCAPE, '').split(/\r?\n/u)
  const section = lines.findIndex(line => line.trim() === '✖ failing tests:')
  const failures: VerificationFailureDetail[] = []
  const seen = new Set<string>()
  for (let index = section + 1; index < lines.length; index += 1) {
    const header = /^\s*test at (.+?)\s*$/u.exec(lines[index] ?? '')
    if (header === null) continue
    const testAt = header[1] ?? ''
    let name: string | undefined
    let errorLine: string | undefined
    let cursor = index + 1
    for (; cursor < lines.length; cursor += 1) {
      const line = lines[cursor] ?? ''
      if (/^\s*test at /u.test(line)) break
      if (name === undefined) {
        const marker = /^\s*✖\s+(.*?)(?:\s+\(\d+(?:\.\d+)?ms\))?\s*$/u.exec(line)
        if (marker !== null) {
          const candidate = (marker[1] ?? '').trim()
          if (candidate !== '' && candidate !== 'failing tests:') name = candidate
        }
        continue
      }
      if (errorLine === undefined) {
        const error = errorLineOf(line)
        if (error !== undefined) errorLine = error
      }
    }
    if (name !== undefined) {
      const key = `${testAt}\u0000${name}`
      if (!seen.has(key)) {
        seen.add(key)
        failures.push({
          ...(testAt === '' ? {} : { testAt }),
          name,
          ...(errorLine === undefined ? {} : { errorLine }),
        })
      }
    }
    index = cursor - 1
  }
  return failures
}

/**
 * Keep only the diagnostic lines of a failed run for the summary tail:
 * pass/progress lines (`✔`, `ℹ`, `▶`) and the `✖` failure headers are
 * dropped because the structured failing-test list already carries them.
 * @param stdout - captured stdout.
 * @param stderr - captured stderr.
 * @param limit - maximum flattened length.
 * @returns one-line diagnostic tail, or an empty string.
 */
export function diagnosticOutputTail(
  stdout: string,
  stderr: string,
  limit = FAILURE_TAIL_LIMIT,
): string {
  const kept = [stderr, stdout]
    .filter(part => part.trim() !== '')
    .join('\n')
    .split(/\r?\n/u)
    .filter((line) => {
      const trimmed = line.trim()
      return trimmed !== '' && !/^[✔ℹ▶✖]/u.test(trimmed)
    })
  return kept.length === 0 ? '' : oneLine(kept.join('\n'), limit)
}

/**
 * Render the failing tests as one Execution-record summary line. Every listed
 * failure keeps its `test at <file>:<line>` header, name and first error line;
 * the per-item cap only trims an unusually long error message.
 * @param failures - extracted failing tests.
 * @returns one-line text within FAILURE_SUMMARY_LIMIT.
 */
export function failureSummaryText(failures: readonly VerificationFailureDetail[]): string {
  const header = `${failures.length} failing test${failures.length === 1 ? '' : 's'}:`
  const listed = failures.slice(0, MAX_REPORTED_FAILURES).map((failure, index) => {
    const location = failure.testAt === undefined ? '' : `test at ${failure.testAt}: `
    // Every listed failure keeps its name; only the first few also carry the
    // error line, so a large failure count still fits the summary budget.
    const error = index >= MAX_ERROR_LINES || failure.errorLine === undefined
      ? ''
      : ` — ${failure.errorLine}`
    const item = `${location}${failure.name}${error}`
    return item.length <= FAILURE_ITEM_LIMIT ? item : `${item.slice(0, FAILURE_ITEM_LIMIT - 1)}…`
  })
  const more = failures.length > MAX_REPORTED_FAILURES
    ? ` … (+${failures.length - MAX_REPORTED_FAILURES} more)`
    : ''
  return oneLine(`${header} ${listed.join(' | ')}${more}`, FAILURE_SUMMARY_LIMIT)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Execute one verification command through the platform shell with a hard
 * timeout and optional abort signal. The whole process group is killed on
 * timeout/abort so a lingering child cannot keep the gate waiting.
 *
 * `onOutput` is called while the command is still running (throttled to one
 * snapshot per `OUTPUT_STREAM_INTERVAL_MS`) and once more with the final
 * output before this promise resolves, so a person watching the wait sees the
 * live tail rather than only the post-exit output.
 * @param input - command text, working directory, timeout, signal, and output callback.
 * @returns captured output and a readable outcome.
 */
export async function runVerificationCommand(input: {
  command: string
  cwd: string
  timeoutMs: number
  signal?: AbortSignal
  /** Extra environment variables (the affected selection exports its changed paths). */
  env?: Record<string, string>
  /** Receives the output captured so far while the command runs, and the final output. */
  onOutput?: (output: VerificationOutput) => void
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
    let reportTimer: ReturnType<typeof setTimeout> | undefined
    let lastReportAt = 0

    const reportOutput = (): void => {
      if (input.onOutput === undefined) return
      lastReportAt = Date.now()
      try {
        input.onOutput({ stdout, stderr })
      } catch {
        // A progress consumer must never break the verification command.
      }
    }

    /** Coalesce the chunk bursts: at most one live report per interval. */
    const scheduleReport = (): void => {
      if (input.onOutput === undefined || reportTimer !== undefined) return
      const wait = Math.max(0, OUTPUT_STREAM_INTERVAL_MS - (Date.now() - lastReportAt))
      reportTimer = setTimeout(() => {
        reportTimer = undefined
        reportOutput()
      }, wait)
      reportTimer.unref?.()
    }

    const finish = (status: 'passed' | 'failed' | 'timeout', exitCode: number | null): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      if (reportTimer !== undefined) {
        clearTimeout(reportTimer)
        reportTimer = undefined
      }
      removeAbort()
      const durationMs = Date.now() - started
      const tail = summarizeCommandOutput(stdout, stderr)
      // A failed run keeps the failing test names and their first error lines
      // ahead of the raw output tail; a passing run keeps the old tail shape.
      const failures = status === 'failed' ? extractVerificationFailures(stdout, stderr) : []
      const diagnostics = failures.length === 0 ? '' : diagnosticOutputTail(stdout, stderr)
      const detail = failures.length === 0
        ? tail
        : `${failureSummaryText(failures)}${diagnostics === '' ? '' : `; output tail: ${diagnostics}`}`
      let summary = timedOut
        ? `timed out after ${input.timeoutMs}ms; ${tail}`
        : aborted
          ? `aborted after ${durationMs}ms; ${tail}`
          : `exit ${exitCode ?? 'none'} in ${durationMs}ms; ${detail}`
      // The whole failure summary, not only its failing-test list, stays inside
      // the failure budget; the list comes first so a cut only drops the tail.
      if (status === 'failed' && !aborted) summary = oneLine(summary, FAILURE_SUMMARY_LIMIT)
      // The last live snapshot is always the complete captured output.
      reportOutput()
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
        env: input.env === undefined ? process.env : { ...process.env, ...input.env },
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
      scheduleReport()
    })
    child.stderr?.on('data', (chunk: string) => {
      stderr = appendOutput(stderr, chunk)
      scheduleReport()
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

/** The subset of one Execution entry the dirty-worktree re-run budget reads. */
export interface VerificationVerdictEntryLike {
  /** Entry number; the highest-numbered matching entry wins. */
  execution?: number
  status: string
  reference?: string
  summary?: string
  verification?: readonly string[]
  continuation?: string
}

/**
 * Whether the Task's latest verification verdict already ended with a passing
 * command on a dirty requirement worktree. Such a Task has spent its one
 * automatic dirty-worktree re-run: another dirty verdict is the failure
 * fallback instead of a second supersede, so the rescheduling loop is bounded.
 * @param taskId - Task id the verification entry belongs to.
 * @param entries - the Task's append-only Execution entries.
 * @returns true when the latest `verification:<Task>` verdict is a dirty pass.
 */
export function previousDirtyWorktreeVerdict(
  taskId: string,
  entries: readonly VerificationVerdictEntryLike[],
): boolean {
  const reference = `${VERIFICATION_REFERENCE_PREFIX}${taskId}`
  let latest: VerificationVerdictEntryLike | undefined
  for (const entry of entries) {
    if ((typeof entry.reference === 'string' ? entry.reference : '') !== reference) continue
    if (latest === undefined || (entry.execution ?? 0) >= (latest.execution ?? 0)) latest = entry
  }
  return latest !== undefined && isDirtyWorktreeVerdict(latest)
}

/**
 * Whether one verification verdict says the command passed yet the worktree
 * was dirty. The gate writes both the stable phrase and the explicit
 * `exitCode: 0`, so a genuine non-zero-exit failure with dirty paths is never
 * mistaken for the re-runnable case.
 * @param entry - one ticket Execution entry.
 * @returns true for a dirty-worktree verdict.
 */
function isDirtyWorktreeVerdict(entry: VerificationVerdictEntryLike): boolean {
  if (entry.status !== 'blocked') return false
  const haystack = [entry.summary ?? '', entry.continuation ?? '', ...(entry.verification ?? [])].join('\n')
  return haystack.includes(DIRTY_WORKTREE_AFTER_VERIFICATION) && haystack.includes('exitCode: 0')
}

/**
 * Explain a dirty-worktree verdict in one line for a ticket record. The first
 * verdict says the result is superseded and that the Host re-runs verification
 * once; the two-strike fallback says the automatic re-run also found the
 * worktree dirty. Both name the changed files and the exit code, and neither
 * reads as a code failure.
 * @param paths - changed paths observed after the command.
 * @param rerun - true when this is the second consecutive dirty verdict.
 * @returns the sentence.
 */
function dirtyWorktreeVerdictText(paths: readonly string[], rerun: boolean): string {
  const facts = `${DIRTY_WORKTREE_AFTER_VERIFICATION} (exitCode: 0); changed files: ${dirtyText(paths)}`
  return rerun
    ? `the command exited 0 but ${facts}; the automatic re-run also found the worktree dirty, `
      + 'so the Host reports this as a failure and stops: it is an environment problem, not a code failure, '
      + 'the merged scene is preserved, and a person must clean the named paths before the next verification'
    : `the command exited 0 but ${facts}; this is not a code failure: a concurrent change dirtied the `
      + 'requirement worktree while the command ran, so the Host re-runs verification once after the next '
      + 'authorization and the merged scene is preserved'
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
  config: (VerificationRepoConfig & { affected?: WorkspaceVerificationAffectedConfig }) | undefined
  git: GitRunner
  signal?: AbortSignal
  /**
   * Receives the judged command run's captured output: streamed while the
   * command runs (throttled) and once with the final output for the log.
   */
  onOutput?: (output: VerificationOutput) => void
  /**
   * True when this Task's previous verification verdict already ended with a
   * passing command on a dirty worktree. The one automatic re-run is spent, so
   * a second dirty verdict is the failure fallback instead of a supersede.
   */
  dirtyWorktreeRerun?: boolean
  /**
   * This repository's ledger entry (last passing full verdict and last passing
   * verdict) used for same-HEAD reuse, docs-only skip and affected selection.
   * Absent means nothing is known → the full command runs.
   */
  ledgerEntry?: VerificationLedgerRepoEntry
  /** Readable ledger-read problem; the full command runs when set. */
  ledgerWarning?: string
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
      dirtyPaths: before.dirtyPaths ?? [],
      ...(before.head === undefined ? {} : { verifiedCommit: before.head, verifiedHead: before.head }),
      summary: `The requirement worktree is not clean before verification: ${dirtyText(before.dirtyPaths ?? [])}. The command did not run.`,
    }
  }

  // Decide between reusing a passing verdict, running only the impacted tests,
  // or running the full configured command (verify-efficiency/02). Every
  // undecidable case is the safe full-command fallback. The same planner runs
  // again for after.head when a concurrent merge moves HEAD mid-verification
  // (verify-efficiency/04), so a requeued attempt never runs a selection that
  // was derived from the old HEAD's changed paths.
  const planForHead = async (head: string): Promise<VerificationSelectionPlan> => await planVerificationSelection({
    repo: input.repo,
    requirementPath: input.requirementPath,
    head,
    config: {
      command,
      timeoutMs,
      ...(config.affected === undefined ? {} : { affected: config.affected }),
    },
    ...(input.ledgerEntry === undefined ? {} : { ledgerEntry: input.ledgerEntry }),
    ...(input.ledgerWarning === undefined ? {} : { ledgerWarning: input.ledgerWarning }),
    git: input.git,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
  let plan: VerificationSelectionPlan | undefined
  if (before.head !== undefined && before.head !== '') {
    plan = await planForHead(before.head)
  }
  let selection: VerificationSelectionEvidence | undefined = plan?.evidence

  if (plan?.evidence.mode === 'reused' && before.head !== undefined) {
    // Confirm the clean, unchanged scene one more time before returning a
    // passing verdict without running a command.
    const check = await readWorktreeState(input.git, input.requirementPath, input.signal)
    if (check.error === undefined && check.head === before.head && (check.dirtyPaths ?? []).length === 0) {
      return {
        ...base,
        status: 'passed',
        command,
        timeoutMs,
        durationMs: 0,
        attempts: 0,
        verifiedCommit: before.head,
        verifiedHead: before.head,
        selection: plan.evidence,
        summary: `reused the passing ${plan.evidence.reusedKind ?? 'full'} verification of verified head `
          + `${plan.evidence.reusedVerifiedHead ?? 'unknown'}; no command ran; ${plan.evidence.reason}`,
      }
    }
    if (check.error === undefined && (check.dirtyPaths ?? []).length > 0) {
      return {
        ...base,
        status: 'dirty',
        command,
        timeoutMs,
        durationMs: 0,
        dirtyPaths: check.dirtyPaths ?? [],
        verifiedCommit: before.head,
        verifiedHead: before.head,
        selection: plan.evidence,
        summary: `The requirement worktree is not clean before verification: ${dirtyText(check.dirtyPaths ?? [])}. `
          + 'The command did not run and the previous pass was not reused.',
      }
    }
    // The scene changed between the before read and the reuse decision: do not
    // reuse; run the command instead and let the normal state checks judge it.
    selection = {
      mode: 'full',
      verifiedHead: before.head,
      reason: 'the requirement worktree state changed before the reused result could be confirmed; '
        + 'the configured full verification runs instead',
      fallback: true,
    }
  }

  // Run the commands of one selection plan: the affected command selected for
  // this HEAD, or the configured full command. A replanned attempt can change
  // both the command and its environment.
  const runFor = async (chosen: VerificationSelectionPlan | undefined): Promise<{
    run: VerificationCommandResult
    command: string
    timeoutMs: number
  }> => {
    const affectedRun = chosen?.evidence.mode === 'affected' ? chosen.affected : undefined
    const chosenCommand = affectedRun?.command ?? command
    const chosenTimeoutMs = affectedRun?.timeoutMs ?? timeoutMs
    const result = await runVerificationCommand({
      command: chosenCommand,
      cwd: input.requirementPath,
      timeoutMs: chosenTimeoutMs,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...(input.onOutput === undefined ? {} : { onOutput: input.onOutput }),
      ...(affectedRun?.env === undefined ? {} : { env: affectedRun.env }),
    })
    return { run: result, command: chosenCommand, timeoutMs: chosenTimeoutMs }
  }

  const problems: string[] = []
  const headMoves: VerificationHeadMove[] = []
  let headBefore = before.head
  let attempts = 1
  let attempt = await runFor(plan)
  let run = attempt.run
  let runCommand = attempt.command
  let runTimeoutMs = attempt.timeoutMs
  let after = await readWorktreeState(input.git, input.requirementPath, input.signal)
  // A concurrent merge by another feature advances the same requirement
  // worktree while the command runs, so the verdict belongs to a tree that no
  // longer exists. Never judge that run: re-plan for after.head and re-run the
  // verification once on the new HEAD (the automatic requeue), judging only the
  // last attempt. The new plan is derived from after.head — new HEAD, new
  // changed paths, new selected tests — and an undecidable new HEAD falls back
  // to the full command. The old HEAD's selection is never judged as a pass.
  while (
    attempts < VERIFICATION_ATTEMPTS
    && after.error === undefined
    && headBefore !== undefined
    && after.head !== undefined
    && headBefore !== after.head
  ) {
    headMoves.push({ from: headBefore, to: after.head })
    headBefore = after.head
    const replanned = await planForHead(headBefore)
    if (replanned.evidence.mode === 'reused') {
      // The new HEAD is already covered by a passing ledger verdict (the same
      // HEAD, or documentation-only changes since it). A requeued attempt
      // must not report "reused; no command ran" for a HEAD that just moved
      // under it, so re-verify this HEAD with the full configured command.
      plan = {
        evidence: {
          mode: 'full',
          verifiedHead: headBefore,
          reason: `the requeued HEAD ${headBefore} matches a passing ledger verdict, but after a HEAD move `
            + 'during verification the full command re-verifies it instead of reusing a command result',
          ...(replanned.evidence.changedPaths === undefined
            ? {}
            : { changedPaths: replanned.evidence.changedPaths }),
          fallback: true,
        },
      }
    } else {
      plan = replanned
    }
    selection = plan.evidence
    attempts += 1
    attempt = await runFor(plan)
    run = attempt.run
    runCommand = attempt.command
    runTimeoutMs = attempt.timeoutMs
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
  const dirtyAfter = superseded ? [] : (after.dirtyPaths ?? [])
  // A command that exited 0 but left the worktree dirty proves nothing about the
  // merged result: someone or something touched the requirement worktree while
  // the command ran. The first such verdict is superseded and spends the one
  // automatic re-run; a second consecutive dirty verdict is the failure
  // fallback that stops the rescheduling loop. The check itself is unchanged
  // (tracked modifications plus untracked files); only the verdict word is.
  const dirtyWorktreeVerdict: 'superseded' | 'failed' | undefined = !superseded
    && after.error === undefined
    && run.status === 'passed'
    && dirtyAfter.length > 0
    ? (input.dirtyWorktreeRerun === true ? 'failed' : 'superseded')
    : undefined
  if (dirtyWorktreeVerdict === undefined && dirtyAfter.length > 0) {
    // A non-zero exit already fails on its own; its summary keeps naming the
    // dirty paths exactly as before.
    problems.push(
      `${DIRTY_WORKTREE_AFTER_VERIFICATION}: ${dirtyText(dirtyAfter)}`,
    )
  }
  const headMoveText = verificationHeadMoveText(headMoves, superseded)
  const dirtySummary = dirtyWorktreeVerdict === undefined
    ? ''
    : dirtyWorktreeVerdictText(dirtyAfter, dirtyWorktreeVerdict === 'failed')
  const status: VerificationRepoStatus = superseded
    ? 'superseded'
    : dirtyWorktreeVerdict ?? (run.status === 'timeout'
      ? 'timeout'
      : run.status === 'failed'
        ? 'failed'
        : problems.length > 0 ? 'failed' : 'passed')
  const supersedeReason: VerificationSupersedeReason | undefined = status !== 'superseded'
    ? undefined
    : superseded ? 'head-move' : 'dirty-worktree'
  // The invalidation fact comes first so a truncated summary still says why the
  // verdict is unusable and that this is not a code problem.
  const summary = [headMoveText, dirtySummary, run.summary, ...problems]
    .filter(part => part !== '')
    .join('; ')
  return {
    ...base,
    status,
    command: runCommand,
    timeoutMs: runTimeoutMs,
    durationMs: run.durationMs,
    ...(run.exitCode === null || run.exitCode === undefined ? {} : { exitCode: run.exitCode }),
    // The judged (last) attempt is about the HEAD it started from: after a
    // requeue that is the new after.head, never the target the invalidated
    // first attempt started from.
    ...(headBefore === undefined ? {} : { verifiedCommit: headBefore, verifiedHead: headBefore }),
    ...(selection === undefined ? {} : { selection }),
    ...(selection?.mode === 'affected' && selection.selectedTests !== undefined
      ? { selectedTests: selection.selectedTests }
      : {}),
    ...(headBefore === undefined ? {} : { headBefore }),
    ...(after.head === undefined ? {} : { headAfter: after.head }),
    attempts,
    ...(headMoves.length === 0 ? {} : { headMoves }),
    ...(supersedeReason === undefined ? {} : { supersedeReason }),
    ...(dirtyWorktreeVerdict === undefined ? {} : { dirtyPaths: dirtyAfter }),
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

/** Filesystem-safe segment for a verification log file name. */
function logSafeSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '')
  return cleaned === '' ? 'task' : cleaned
}

/** One repository's captured output, matched by repository slot. */
interface VerificationOutputEntry {
  repo: string
  result: VerificationRepoResult
  output: VerificationOutput
}

/** Render the full-output log body, keeping each repository's raw streams. */
function verificationLogContent(
  input: { feature: string; task: string; now: Date; outcome: string },
  entries: readonly VerificationOutputEntry[],
): string {
  const lines = [
    `# Post-integration verification output — ${input.task}`,
    '',
    `feature: ${input.feature}`,
    `task: ${input.task}`,
    `written: ${input.now.toISOString()}`,
    `outcome: ${input.outcome}`,
    '',
  ]
  for (const { repo, result, output } of entries) {
    lines.push(
      `## repository ${JSON.stringify(repo)} — ${result.status}`,
      '',
      `command: ${result.command ?? ''}`,
      `status: ${result.status}`,
      `durationMs: ${result.durationMs}`,
      `exitCode: ${result.exitCode ?? 'none'}`,
      '',
      '### stdout',
      '',
      output.stdout,
      '',
      '### stderr',
      '',
      output.stderr,
      '',
    )
  }
  return lines.join('\n')
}

/** Input of the persistent verification-output log writer. */
export interface VerificationLogInput {
  workspace: string
  feature: string
  task: string
  results: VerificationRepoResult[]
  outputs: ReadonlyMap<string, VerificationOutput>
  now?: Date
}

/**
 * Persist the full output of a failed verification so a person never has to
 * re-run a multi-minute suite to read it. The file lives under
 * `.scratch/<feature>/verifications/<task>-<timestamp>.log`; the same path is
 * attached to each failed repository result (workspace-relative) so the
 * ticket Execution record can name it. A passing verification never calls this
 * and never writes a log, so the success-path record does not grow; the verify
 * request path uses {@link recordVerificationLog} to include a pass.
 * @param input - workspace root, feature, task id, results and captured output.
 * @returns the workspace-relative log path, or undefined when nothing failed
 *   or the log could not be written (the verification verdict still stands).
 */
export async function recordVerificationFailureLog(input: VerificationLogInput): Promise<string | undefined> {
  const failed = input.results.filter(result => result.status === 'failed'
    || result.status === 'timeout' || result.status === 'dirty' || result.status === 'superseded')
  const entries: VerificationOutputEntry[] = []
  for (const result of failed) {
    const output = input.outputs.get(result.repo)
    if (output !== undefined) entries.push({ repo: result.repo, result, output })
  }
  return await writeVerificationLog(input, entries)
}

/**
 * Persist the full output of one verification request. Unlike
 * {@link recordVerificationFailureLog} this includes a passing result too, so
 * the success is locatable under `.scratch/<feature>/verifications/...` as
 * well; a verify request (closeout or verification retry) calls this.
 * @param input - workspace root, feature, task id, results and captured output.
 * @returns the workspace-relative log path, or undefined when no result
 *   produced output or the log could not be written (the verdict still stands).
 */
export async function recordVerificationLog(input: VerificationLogInput): Promise<string | undefined> {
  const entries: VerificationOutputEntry[] = []
  for (const result of input.results) {
    const output = input.outputs.get(result.repo)
    if (output !== undefined) entries.push({ repo: result.repo, result, output })
  }
  return await writeVerificationLog(input, entries)
}

/** Write the log body for the given output entries and attach its path to each result. */
async function writeVerificationLog(
  input: VerificationLogInput,
  entries: readonly VerificationOutputEntry[],
): Promise<string | undefined> {
  if (entries.length === 0) return undefined
  const now = input.now ?? new Date()
  const stem = logSafeSegment((input.task.split('/').pop() ?? input.task).trim())
  const stamp = now.toISOString().replace(/[:.]/gu, '-')
  const fileName = `${stem}-${stamp}.log`
  const relative = `.scratch/${input.feature}/verifications/${fileName}`
  const absolute = join(input.workspace, '.scratch', input.feature, 'verifications', fileName)
  const outcome = entries.some(({ result }) => result.status === 'failed' || result.status === 'timeout')
    ? 'failed'
    : entries.some(({ result }) => result.status === 'superseded')
      ? 'superseded'
      : entries.some(({ result }) => result.status === 'dirty') ? 'dirty' : 'passed'
  try {
    await mkdir(dirname(absolute), { recursive: true })
    await writeFile(absolute, verificationLogContent({
      feature: input.feature,
      task: input.task,
      now,
      outcome,
    }, entries), 'utf8')
  } catch {
    // A log write must never replace the verification verdict with an
    // integration error; the record still names the failing tests.
    return undefined
  }
  for (const { result } of entries) result.logPath = relative
  return relative
}

/**
 * Format one repository verification result as one-line evidence for a ticket
 * Execution record. Command, duration, pass/fail, and summary are all present.
 * @param result - one repository's verification result.
 * @returns evidence lines (always at least one).
 */
export function verificationEvidence(result: VerificationRepoResult): string[] {
  const repo = JSON.stringify(result.repo)
  const selectionSuffix = result.selection === undefined
    ? ''
    : `; ${verificationSelectionText(result.selection)}`
  switch (result.status) {
    case 'passed': {
      const log = result.logPath === undefined ? '' : `; full output: ${result.logPath}`
      if (result.selection?.mode === 'reused') {
        return [
          `${VERIFICATION_EVIDENCE_PREFIX} passed (reused; no command ran) for repository ${repo}: `
            + `verified head ${result.selection.verifiedHead}; summary: ${oneLine(result.summary)}${log}`
            + selectionSuffix,
        ]
      }
      const verifiedHead = result.verifiedHead !== undefined && result.verifiedHead !== result.verifiedCommit
        ? `verified head ${result.verifiedHead}; `
        : ''
      return [
        `${VERIFICATION_EVIDENCE_PREFIX} passed for repository ${repo}: `
          + `command ${JSON.stringify(result.command ?? '')}; duration ${result.durationMs}ms; exit 0; `
          + `${result.verifiedCommit === undefined ? '' : `verified commit ${result.verifiedCommit}; `}`
          + verifiedHead
          + `summary: ${oneLine(result.summary)}${log}${selectionSuffix}`,
      ]
    }
    case 'failed':
    case 'timeout':
    case 'dirty':
    case 'invalid-config': {
      const command = result.command === undefined ? '' : `command ${JSON.stringify(result.command)}; `
      const duration = `duration ${result.durationMs}ms; `
      const exit = `exit code: ${result.exitCode === undefined ? 'none' : result.exitCode}; `
      const log = result.logPath === undefined ? '' : `; full output: ${result.logPath}`
      return [
        `${VERIFICATION_EVIDENCE_PREFIX} failed for repository ${repo}: ${command}${duration}${exit}`
          + `${result.verifiedCommit === undefined ? '' : `verified commit ${result.verifiedCommit}; `}`
          + `summary: ${oneLine(result.summary, FAILURE_SUMMARY_LIMIT)}${log}; `
          + verificationCommandFixHint() + selectionSuffix,
      ]
    }
    case 'superseded': {
      const command = result.command === undefined ? '' : `command ${JSON.stringify(result.command)}; `
      const duration = `duration ${result.durationMs}ms; `
      const exit = `exit code: ${result.exitCode === undefined ? 'none' : result.exitCode}; `
      const log = result.logPath === undefined ? '' : `; full output: ${result.logPath}`
      return [
        `${VERIFICATION_EVIDENCE_PREFIX} superseded for repository ${repo}: ${command}${duration}${exit}`
          + `${result.verifiedCommit === undefined ? '' : `verified commit ${result.verifiedCommit}; `}`
          + `attempts ${result.attempts ?? 1}; summary: ${oneLine(result.summary, FAILURE_SUMMARY_LIMIT)}${log}`
          + selectionSuffix,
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
 * Build the per-repository results for a verification configuration that
 * could not be read or validated (for example an invalid Workspace
 * `.scratch/verify-config.json`). Every repository the gate would have judged
 * becomes `invalid-config` with the same readable summary — never
 * `not-configured` and never skipped.
 * @param repos - the repositories the gate would have judged.
 * @param summary - readable reason, naming the invalid file.
 * @returns one invalid-config result per repository.
 */
export function invalidVerificationConfigResults(
  repos: ReadonlyArray<{ repo: string; requirementWorktree: string }>,
  summary: string,
): VerificationRepoResult[] {
  return repos.map(resource => ({
    repo: resource.repo,
    requirementPath: resource.requirementWorktree,
    status: 'invalid-config' as const,
    durationMs: 0,
    summary,
  }))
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
      `${VERIFICATION_EVIDENCE_PREFIX} failed for repository ${JSON.stringify(repo.repo)}: `
        + `${verificationFailureFacts(repo)}; ${repo.summary}`
    ))
  const superseded = repos.filter(repo => repo.status === 'superseded')
  let outcome: VerificationGateOutcome = 'passed'
  if (unresolved.length > 0) outcome = 'failed'
  else if (superseded.length > 0) outcome = 'superseded'
  else if (repos.length > 0 && repos.every(repo => repo.status === 'not-configured')) outcome = 'not-configured'
  else if (repos.length > 0 && repos.every(repo => repo.status === 'skipped')) outcome = 'skipped'
  let message = outcome === 'failed'
    ? `${unresolved.join('; ')}. ${verificationCommandFixHint()}`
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
  // The selection / reuse / fallback decision is user-visible: a reader of the
  // record or of the run message sees which verified head was used, which
  // tests were selected and why, without opening the ledger.
  const selectionNotes = repos
    .filter(repo => repo.selection !== undefined)
    .map(repo => `${JSON.stringify(repo.repo)}: ${verificationSelectionText(repo.selection!)}`)
  if (selectionNotes.length > 0) {
    message = `${message} Selection: ${oneLine(selectionNotes.join('; '), 4_000)}`
  }
  const verifiedCommits: Record<string, string> = {}
  for (const repo of repos) {
    if (repo.verifiedCommit !== undefined) verifiedCommits[repo.repo] = repo.verifiedCommit
  }
  const distinct = [...new Set(Object.values(verifiedCommits))]
  return {
    outcome,
    repos,
    verification,
    unresolved,
    message,
    ...(distinct.length === 1 ? { verifiedCommit: distinct[0]!, verifiedHead: distinct[0]! } : {}),
    ...(Object.keys(verifiedCommits).length === 0 ? {} : { verifiedCommits }),
  }
}

// ---------------------------------------------------------------------------
// Verified-HEAD reuse, docs-only skip and changed-path affected selection
// (verify-efficiency/02)
// ---------------------------------------------------------------------------

/** Version of the per-feature verification ledger file. */
export const VERIFICATION_LEDGER_VERSION = 1

/**
 * Workspace-relative path of the per-feature verification ledger: the durable
 * per-repository record of the last passing full verification
 * (`lastFullVerifiedHead` / `lastFullVerified`) and of the most recent passing
 * verdict (`lastPassed`), used for same-HEAD and docs-only reuse.
 * @param feature - feature directory name under `.scratch/`.
 * @returns the workspace-relative ledger path.
 */
export function verificationLedgerRelativePath(feature: string): string {
  return `.scratch/${feature}/verification-ledger.json`
}

/**
 * Absolute path of a feature's verification ledger.
 * @param workspace - Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @returns the absolute ledger path.
 */
export function verificationLedgerPath(workspace: string, feature: string): string {
  return join(workspace, '.scratch', feature, 'verification-ledger.json')
}

/** One passing verification verdict remembered in the ledger. */
export interface VerificationLedgerPass {
  /** Requirement HEAD the pass is about. */
  head: string
  /** `full` ran the configured full command; `affected` ran only selected impacted tests. */
  kind: 'full' | 'affected'
  /**
   * The repository's configured full verification command the pass is valid
   * for. A later pass with a different full command invalidates reuse.
   */
  fullCommand: string
  /** The command that actually ran and passed. */
  command: string
  /** Test paths selected by the changed-path mapping when `kind` is `affected`. */
  selectedTests?: string[]
  /**
   * Signature of the affected selection config the pass was produced with.
   * Changing the mapping or the affected command invalidates an affected pass.
   */
  affectedSignature?: string
  /** ISO timestamp the pass was recorded. */
  at: string
  /** Task whose verification produced the pass. */
  taskId: string
  /** Workspace-relative log of the passing output, when one was written. */
  logPath?: string
}

/** The ledger facts for one repository slot of one feature. */
export interface VerificationLedgerRepoEntry {
  /** Requirement HEAD of the last passing full verification (the changed-path baseline). */
  lastFullVerifiedHead?: string
  /** The full pass behind `lastFullVerifiedHead`. */
  lastFullVerified?: VerificationLedgerPass
  /**
   * The most recent passing verdict (full or affected). Same-HEAD reuse and the
   * docs-only skip read this; a code change is selected against the last
   * fully verified head above.
   */
  lastPassed?: VerificationLedgerPass
}

/** Persisted per-feature verification ledger, keyed by repository slot. */
export interface VerificationLedger {
  version: typeof VERIFICATION_LEDGER_VERSION
  repos: Record<string, VerificationLedgerRepoEntry>
}

/** What reading one feature's verification ledger found. */
export interface VerificationLedgerRead {
  ledger: VerificationLedger
  path: string
  /** Readable problem when the file was unreadable or invalid; the ledger is then empty. */
  warning?: string
}

function emptyVerificationLedger(): VerificationLedger {
  return { version: VERIFICATION_LEDGER_VERSION, repos: {} }
}

function isLedgerRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeLedgerPass(value: unknown): VerificationLedgerPass | undefined {
  if (!isLedgerRecord(value)) return undefined
  if (typeof value.head !== 'string' || value.head.trim() === '') return undefined
  if (value.kind !== 'full' && value.kind !== 'affected') return undefined
  if (typeof value.fullCommand !== 'string' || typeof value.command !== 'string') return undefined
  if (typeof value.at !== 'string' || value.at === '') return undefined
  if (typeof value.taskId !== 'string' || value.taskId === '') return undefined
  let selectedTests: string[] | undefined
  if (value.selectedTests !== undefined) {
    if (!Array.isArray(value.selectedTests)
      || value.selectedTests.some(item => typeof item !== 'string' || item.trim() === '')) return undefined
    selectedTests = value.selectedTests.map(item => String(item))
  }
  if (value.logPath !== undefined && typeof value.logPath !== 'string') return undefined
  if (value.affectedSignature !== undefined && typeof value.affectedSignature !== 'string') return undefined
  return {
    head: value.head,
    kind: value.kind,
    // Normalize on read as well: older ledgers recorded the raw configured
    // command while planning compares the trimmed one.
    fullCommand: value.fullCommand.trim(),
    command: value.command,
    ...(selectedTests === undefined ? {} : { selectedTests }),
    ...(typeof value.affectedSignature === 'string' ? { affectedSignature: value.affectedSignature } : {}),
    at: value.at,
    taskId: value.taskId,
    ...(typeof value.logPath === 'string' ? { logPath: value.logPath } : {}),
  }
}

/**
 * Read `<workspace>/.scratch/<feature>/verification-ledger.json`.
 *
 * A missing ledger is an empty ledger (nothing can be reused, so the next
 * verification runs the full command). A ledger that cannot be read or parsed
 * is also an empty ledger plus a readable `warning`: an unreadable ledger
 * never skips verification.
 * @param input - Workspace root and feature directory name.
 * @returns the ledger and the readable read problem, when any.
 */
export async function readVerificationLedger(input: {
  workspace: string
  feature: string
}): Promise<VerificationLedgerRead> {
  const path = verificationLedgerPath(input.workspace, input.feature)
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ledger: emptyVerificationLedger(), path }
    }
    const reason = error instanceof Error ? error.message : String(error)
    return {
      ledger: emptyVerificationLedger(),
      path,
      warning: `the verification ledger at ${path} could not be read (${reason})`,
    }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return {
      ledger: emptyVerificationLedger(),
      path,
      warning: `the verification ledger at ${path} is not valid JSON (${reason})`,
    }
  }
  if (!isLedgerRecord(raw) || raw.version !== VERIFICATION_LEDGER_VERSION || !isLedgerRecord(raw.repos)) {
    return {
      ledger: emptyVerificationLedger(),
      path,
      warning: `the verification ledger at ${path} has an unsupported shape`,
    }
  }
  const repos: Record<string, VerificationLedgerRepoEntry> = {}
  for (const [repo, value] of Object.entries(raw.repos)) {
    if (!isLedgerRecord(value)) continue
    const lastPassed = normalizeLedgerPass(value.lastPassed)
    const lastFullVerified = normalizeLedgerPass(value.lastFullVerified)
    const lastFullVerifiedHead = typeof value.lastFullVerifiedHead === 'string'
      ? value.lastFullVerifiedHead
      : undefined
    if (lastPassed === undefined && lastFullVerified === undefined) continue
    repos[repo] = {
      ...(lastFullVerifiedHead === undefined ? {} : { lastFullVerifiedHead }),
      ...(lastFullVerified === undefined ? {} : { lastFullVerified }),
      ...(lastPassed === undefined ? {} : { lastPassed }),
    }
  }
  return { ledger: { version: VERIFICATION_LEDGER_VERSION, repos }, path }
}

const verificationLedgerWriteTails = new Map<string, Promise<unknown>>()

/** Serialize in-process ledger writes per file so concurrent passes never lose an entry. */
function serializedVerificationLedgerWrite<T>(path: string, task: () => Promise<T>): Promise<T> {
  const previous = verificationLedgerWriteTails.get(path) ?? Promise.resolve()
  const next = previous.then(task, task)
  verificationLedgerWriteTails.set(path, next)
  return next.finally(() => {
    if (verificationLedgerWriteTails.get(path) === next) verificationLedgerWriteTails.delete(path)
  })
}

async function writeVerificationLedger(
  workspace: string,
  feature: string,
  ledger: VerificationLedger,
): Promise<void> {
  const path = verificationLedgerPath(workspace, feature)
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    await writeFile(temporary, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

/**
 * Record one passing verification verdict in the feature ledger.
 *
 * Only a real pass is recorded: a failed / superseded / reused result writes
 * nothing (a reuse does not create a new verification). A full pass also moves
 * `lastFullVerifiedHead` / `lastFullVerified`; an affected pass only moves
 * `lastPassed`, so the changed-path baseline stays the last FULL verification.
 * @param input - Workspace, feature, repository slot, task, result and the
 *   configured full command the pass is valid for.
 * @returns the recorded pass, or undefined when this result records nothing.
 */
export async function recordVerificationLedgerPass(input: {
  workspace: string
  feature: string
  repo: string
  taskId: string
  result: VerificationRepoResult
  /** The repository's configured full verification command the pass is valid for. */
  fullCommand: string
  /** Signature of the affected selection config, when the pass is an affected pass. */
  affectedSignature?: string
  now?: Date
}): Promise<VerificationLedgerPass | undefined> {
  const result = input.result
  if (result.status !== 'passed') return undefined
  if (result.selection?.mode === 'reused') return undefined
  const head = result.verifiedHead ?? result.verifiedCommit
  if (head === undefined || head === '') return undefined
  const kind: 'full' | 'affected' = result.selection?.mode === 'affected' ? 'affected' : 'full'
  const selectedTests = kind === 'affected' ? result.selection?.selectedTests : undefined
  const pass: VerificationLedgerPass = {
    head,
    kind,
    // The configured full command is compared after trimming (the planning
    // side trims too), so store the same normalized value. Otherwise a
    // command with leading/trailing whitespace never hits same-HEAD or
    // docs-only reuse.
    fullCommand: input.fullCommand.trim(),
    command: result.command ?? input.fullCommand,
    ...(selectedTests === undefined ? {} : { selectedTests: [...selectedTests] }),
    ...(kind === 'affected' && input.affectedSignature !== undefined
      ? { affectedSignature: input.affectedSignature }
      : {}),
    at: (input.now ?? new Date()).toISOString(),
    taskId: input.taskId,
    ...(result.logPath === undefined ? {} : { logPath: result.logPath }),
  }
  const path = verificationLedgerPath(input.workspace, input.feature)
  await serializedVerificationLedgerWrite(path, async () => {
    const read = await readVerificationLedger({ workspace: input.workspace, feature: input.feature })
    const ledger = read.ledger
    const entry: VerificationLedgerRepoEntry = { ...(ledger.repos[input.repo] ?? {}) }
    if (kind === 'full') {
      entry.lastFullVerifiedHead = head
      entry.lastFullVerified = pass
    }
    entry.lastPassed = pass
    ledger.repos[input.repo] = entry
    await writeVerificationLedger(input.workspace, input.feature, ledger)
  })
  return pass
}

/** What the gate decided for one repository's verification. */
export interface VerificationSelectionEvidence {
  /** `full`: the configured command; `affected`: selected impacted tests; `reused`: a prior pass reused. */
  mode: 'full' | 'affected' | 'reused'
  /** Requirement HEAD this decision is about. */
  verifiedHead: string
  /** Human-readable why: why reuse, why affected, why the full fallback. */
  reason: string
  /** Changed paths since the baseline that drove the decision. */
  changedPaths?: string[]
  /** Selected impacted test paths when mode is `affected`. */
  selectedTests?: string[]
  /** For `reused`: the head whose passing verdict is reused. */
  reusedVerifiedHead?: string
  /** For `reused`: whether the requirement HEAD is unchanged or only docs/non-code changed. */
  reuseBasis?: 'same-head' | 'docs-only'
  /** For `reused`: the reused pass kind. */
  reusedKind?: 'full' | 'affected'
  /** For `reused`: the source task, timestamp and log path of the reused pass. */
  reusedFromTask?: string
  reusedAt?: string
  reusedLogPath?: string
  /** For `full`: true when this is the safe fallback because selection could not be determined. */
  fallback?: boolean
}

/** The gate's selection decision for one repository verification. */
export interface VerificationSelectionPlan {
  /** Facts attached to the repo result and its evidence. */
  evidence: VerificationSelectionEvidence
  /** When evidence.mode is `affected`: the command to run, its timeout and its environment. */
  affected?: { command: string; timeoutMs: number; env: Record<string, string> }
}

const DOCUMENTATION_EXTENSIONS = new Set(['.md', '.mdx', '.markdown', '.rst', '.txt', '.adoc', '.asciidoc'])
const DOCUMENTATION_BASENAMES = new Set([
  'readme', 'license', 'licence', 'notice', 'changelog', 'contributing', 'authors',
])
const DOCUMENTATION_DIRECTORIES = new Set(['docs', 'doc', 'documentation'])

/**
 * Whether one repository-relative path is documentation / non-code: a
 * documentation extension (`.md`, `.mdx`, `.rst`, `.txt`, ...), a documentation
 * basename (`README`, `LICENSE`, ...) or any file inside a `docs/` directory.
 * Everything else (source, tests, config, lockfiles, build scripts) counts as
 * code and needs a real verification decision.
 * @param path - repository-relative path, POSIX or platform separators.
 * @returns true only for a documentation / non-code path.
 */
export function isDocumentationPath(path: string): boolean {
  const normalized = path.replace(/\\/gu, '/').replace(/^\.\//u, '').trim()
  if (normalized === '') return false
  const segments = normalized.split('/').filter(segment => segment !== '')
  if (segments.length === 0) return false
  const base = (segments[segments.length - 1] ?? '').toLowerCase()
  const dot = base.lastIndexOf('.')
  const extension = dot === -1 ? '' : base.slice(dot)
  if (DOCUMENTATION_EXTENSIONS.has(extension)) return true
  if (DOCUMENTATION_BASENAMES.has(base)) return true
  return segments.slice(0, -1).some(segment => DOCUMENTATION_DIRECTORIES.has(segment.toLowerCase()))
}

function segmentMatchesPattern(segment: string, pattern: string): boolean {
  let expression = '^'
  for (const character of pattern) {
    if (character === '*') expression += '[^/]*'
    else if (character === '?') expression += '[^/]'
    else expression += character.replace(/[.+^${}()|[\]\\]/gu, '\\$&')
  }
  return new RegExp(`${expression}$`, 'u').test(segment)
}

/**
 * Match one repository-relative path against a POSIX glob pattern: `*` and `?`
 * inside one path segment, `**` across zero or more segments.
 * @param path - repository-relative path.
 * @param pattern - configured changed-path pattern.
 * @returns true when the path matches the pattern.
 */
export function pathMatchesAffectedPattern(path: string, pattern: string): boolean {
  const pathSegments = path.replace(/\\/gu, '/').replace(/^\.\//u, '').split('/').filter(segment => segment !== '')
  const patternSegments = pattern.replace(/\\/gu, '/').replace(/^\.\//u, '').split('/').filter(segment => segment !== '')
  const memo = new Map<string, boolean>()
  const match = (pathIndex: number, patternIndex: number): boolean => {
    const key = `${pathIndex}:${patternIndex}`
    const cached = memo.get(key)
    if (cached !== undefined) return cached
    let result: boolean
    if (patternIndex === patternSegments.length) {
      result = pathIndex === pathSegments.length
    } else if (patternSegments[patternIndex] === '**') {
      result = match(pathIndex, patternIndex + 1)
        || (pathIndex < pathSegments.length && match(pathIndex + 1, patternIndex))
    } else if (pathIndex === pathSegments.length) {
      result = false
    } else {
      result = segmentMatchesPattern(pathSegments[pathIndex] ?? '', patternSegments[patternIndex] ?? '')
        && match(pathIndex + 1, patternIndex + 1)
    }
    memo.set(key, result)
    return result
  }
  return patternSegments.length > 0 && match(0, 0)
}

/** Result of mapping changed paths to impacted test paths. */
export type AffectedTestSelection =
  | { ok: true; tests: string[] }
  | { ok: false; reason: string; unmatched: string[] }

/**
 * Select impacted test paths from the changed paths and the configured
 * changed-path → test-paths mapping. ANY changed path without a mapping makes
 * the selection undecidable (`ok: false`) so the caller falls back to the full
 * command; an empty selection is never a pass.
 * @param changedPaths - repository-relative changed paths since the baseline.
 * @param affected - the repository's affected config (pattern → test paths).
 * @returns the selected test paths, or the readable reason it cannot be decided.
 */
export function selectAffectedTests(
  changedPaths: readonly string[],
  affected: Pick<WorkspaceVerificationAffectedConfig, 'map'> | undefined,
): AffectedTestSelection {
  const map = affected?.map ?? {}
  const patterns = Object.keys(map)
  if (patterns.length === 0) {
    return { ok: false, reason: 'no affected-test mapping is configured', unmatched: [...changedPaths] }
  }
  const selected: string[] = []
  const unmatched: string[] = []
  for (const changed of changedPaths) {
    const matched = patterns.filter(pattern => pathMatchesAffectedPattern(changed, pattern))
    if (matched.length === 0) {
      unmatched.push(changed)
      continue
    }
    for (const pattern of matched) {
      for (const test of map[pattern] ?? []) {
        if (!selected.includes(test)) selected.push(test)
      }
    }
  }
  if (unmatched.length > 0) {
    return {
      ok: false,
      reason: `changed path(s) without an affected-test mapping: ${unmatched.join(', ')}`,
      unmatched,
    }
  }
  if (selected.length === 0) {
    return { ok: false, reason: 'the affected-test mapping selected no test path', unmatched: [] }
  }
  return { ok: true, tests: selected }
}

function shellQuoteArgument(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/**
 * Fill the affected command template: every `{tests}` occurrence becomes the
 * shell-quoted selected test paths; without the placeholder the quoted list is
 * appended. The changed paths are also passed in the environment by the gate.
 * @param template - configured `affected.command`.
 * @param tests - selected impacted test paths.
 * @returns the shell command text to run.
 */
export function renderAffectedCommand(template: string, tests: readonly string[]): string {
  const quoted = tests.map(shellQuoteArgument).join(' ')
  if (template.includes('{tests}')) return template.split('{tests}').join(quoted)
  return `${template} ${quoted}`
}

/** Resolve after the changed paths since `from` when `from` is an ancestor of `to`. */
async function changedPathsSince(
  git: GitRunner,
  cwd: string,
  from: string,
  to: string,
  signal?: AbortSignal,
): Promise<{ ok: true; paths: string[] } | { ok: false; error: string }> {
  const options = { cwd, ...(signal === undefined ? {} : { signal }) }
  try {
    await git.run(['merge-base', '--is-ancestor', from, to], options)
  } catch (error) {
    return { ok: false, error: `cannot prove ${from} is an ancestor of ${to}: ${errorText(error)}` }
  }
  try {
    // --no-renames lists a rename as a deletion of the old path plus an
    // addition of the new one. With rename detection on, git reports only the
    // destination, so moving a source file into docs/ would look like a
    // docs-only change and be reused without running any test.
    const diff = await git.run(['diff', '--name-only', '--no-renames', from, to], options)
    return {
      ok: true,
      paths: diff.stdout.split(/\r?\n/u).map(line => line.trim()).filter(line => line !== ''),
    }
  } catch (error) {
    return { ok: false, error: errorText(error) }
  }
}

/**
 * Stable signature of an affected selection config. An affected pass recorded
 * with a different signature (mapping / affected command / timeout changed)
 * is not reused: the mapping that selected its tests no longer applies.
 * @param affected - the repository's affected config, when present.
 * @returns the signature, or undefined when there is no affected config.
 */
export function affectedConfigSignature(
  affected: WorkspaceVerificationAffectedConfig | undefined,
): string | undefined {
  if (affected === undefined) return undefined
  const map = Object.keys(affected.map).sort().map(pattern => [
    pattern,
    [...(affected.map[pattern] ?? [])].sort(),
  ])
  return JSON.stringify({ command: affected.command, timeoutMs: affected.timeoutMs, map })
}

/**
 * Decide how one repository verification should run:
 *
 * 1. the requirement HEAD equals the last passing verdict's head → reuse it;
 * 2. only documentation/non-code paths changed since that head → reuse it;
 * 3. otherwise (code changed) map `git diff --name-only <lastFullVerifiedHead>..HEAD`
 *    through the configured affected mapping and run only the selected tests;
 * 4. anything undecidable (no ledger / no full pass / changed command /
 *    non-ancestor / unknown changed path / missing mapped test) → the full
 *    configured command.
 *
 * A reuse is only valid while the configured FULL command is unchanged: a new
 * command invalidates the old pass.
 * @param input - repository, current HEAD, config, ledger entry and git runner.
 * @returns the decision plus the affected command when it should run.
 */
export async function planVerificationSelection(input: {
  repo: string
  requirementPath: string
  /** Current requirement HEAD, read from the clean worktree before planning. */
  head: string
  config: VerificationRepoConfig & { affected?: WorkspaceVerificationAffectedConfig }
  ledgerEntry?: VerificationLedgerRepoEntry | undefined
  ledgerWarning?: string | undefined
  git: GitRunner
  signal?: AbortSignal | undefined
  /** Test whether a repo-relative path exists (defaults to stat in requirementPath). */
  pathExists?: (relativePath: string) => Promise<boolean>
}): Promise<VerificationSelectionPlan> {
  const head = input.head
  const configCommand = input.config.command.trim()
  const entry = input.ledgerEntry
  const pathExists = input.pathExists ?? (async (relativePath: string): Promise<boolean> => {
    try {
      await stat(join(input.requirementPath, relativePath))
      return true
    } catch {
      return false
    }
  })

  const reused = (
    basis: 'same-head' | 'docs-only',
    source: VerificationLedgerPass,
    changedPaths?: readonly string[],
  ): VerificationSelectionPlan => {
    const paths = changedPaths === undefined ? undefined : [...changedPaths]
    const reason = basis === 'same-head'
      ? `requirement HEAD ${head} is the same HEAD as the last passing ${source.kind} verification `
        + `(task ${source.taskId}, ${source.at}); its result is reused without running a command`
      : `only documentation/non-code paths changed since the passing ${source.kind} verification at `
        + `verified head ${source.head}${paths === undefined || paths.length === 0 ? '' : ` (${paths.join(', ')})`}; `
        + 'its result is reused without running a command'
    return {
      evidence: {
        mode: 'reused',
        verifiedHead: head,
        reason,
        ...(paths === undefined ? {} : { changedPaths: paths }),
        reusedVerifiedHead: source.head,
        reuseBasis: basis,
        reusedKind: source.kind,
        reusedFromTask: source.taskId,
        reusedAt: source.at,
        ...(source.logPath === undefined ? {} : { reusedLogPath: source.logPath }),
      },
    }
  }

  const full = (reason: string, changedPaths?: readonly string[], fallback = false): VerificationSelectionPlan => ({
    evidence: {
      mode: 'full',
      verifiedHead: head,
      reason,
      ...(changedPaths === undefined ? {} : { changedPaths: [...changedPaths] }),
      ...(fallback ? { fallback: true } : {}),
    },
  })

  // The last passing verdict is only reusable when its full command still
  // matches, and — for an affected pass — the selection config that produced
  // it is unchanged (a changed mapping invalidates the old selection).
  const lastPassed = entry?.lastPassed
  const lastPassedSignature = lastPassed?.kind === 'affected' ? lastPassed.affectedSignature : undefined
  const lastPassedValid = lastPassed !== undefined
    && lastPassed.fullCommand.trim() === configCommand
    && (lastPassed.kind === 'full'
      || (lastPassedSignature !== undefined
        && lastPassedSignature === affectedConfigSignature(input.config.affected)))

  // 1. Same requirement HEAD: reuse the last passing verdict as-is.
  if (lastPassedValid && lastPassed !== undefined && lastPassed.head === head) {
    return reused('same-head', lastPassed)
  }

  // 2. Only documentation / non-code changes since the last passing verdict:
  //    reuse it without running anything.
  if (lastPassedValid && lastPassed !== undefined) {
    const diff = await changedPathsSince(input.git, input.requirementPath, lastPassed.head, head, input.signal)
    if (diff.ok && diff.paths.every(isDocumentationPath)) {
      return reused('docs-only', lastPassed, diff.paths)
    }
  }

  // 3. Code changed (or nothing reusable): select impacted tests against the
  //    last FULLY verified head. Undecidable → the full command.
  const lastFull = entry?.lastFullVerified
  if (lastFull === undefined || entry?.lastFullVerifiedHead !== lastFull.head) {
    return full(input.ledgerWarning === undefined
      ? 'no passing full verification is recorded for this repository; the full verification must run'
      : `${input.ledgerWarning}; no previous passing full verification can be used, so the full verification must run`)
  }
  if (lastFull.fullCommand.trim() !== configCommand) {
    return full('the configured verification command changed since the last full verification; '
      + 'the old pass is not valid for the current command, so the full verification must run')
  }
  const diff = await changedPathsSince(input.git, input.requirementPath, lastFull.head, head, input.signal)
  if (!diff.ok) {
    return full(`cannot determine the changed paths since the last fully verified head ${lastFull.head} `
      + `(${diff.error}); safe fallback to the full verification`, undefined, true)
  }
  const changedPaths = diff.paths
  if (changedPaths.every(isDocumentationPath)) {
    return reused('docs-only', lastFull, changedPaths)
  }
  // Documentation paths never affect the verification result; only the code
  // paths have to be covered by the affected-test mapping. A code path with no
  // mapping is "unknown" and makes the gate fall back to the full command.
  const codePaths = changedPaths.filter(path => !isDocumentationPath(path))
  const affected = input.config.affected
  if (affected === undefined) {
    return full(`code changed since the last fully verified head ${lastFull.head} `
      + `(${codePaths.join(', ')}) and no affected-test selection is configured; safe fallback to the full verification`, changedPaths, true)
  }
  const selection = selectAffectedTests(codePaths, affected)
  if (!selection.ok) {
    return full(`${selection.reason}; safe fallback to the full verification`, changedPaths, true)
  }
  const missing: string[] = []
  for (const test of selection.tests) {
    if (!(await pathExists(test))) missing.push(test)
  }
  if (missing.length > 0) {
    return full(`the affected-test mapping selected test path(s) that do not exist in the requirement worktree `
      + `(${missing.join(', ')}); safe fallback to the full verification`, changedPaths, true)
  }
  return {
    evidence: {
      mode: 'affected',
      verifiedHead: head,
      reason: `changed code paths since the last fully verified head ${lastFull.head} (${codePaths.join(', ')}) `
        + `map to the selected impacted tests: ${selection.tests.join(', ')}`,
      changedPaths: [...changedPaths],
      selectedTests: [...selection.tests],
    },
    affected: {
      command: renderAffectedCommand(affected.command, selection.tests),
      timeoutMs: affected.timeoutMs,
      env: {
        SUPERAGENT_VERIFY_CHANGED_PATHS: changedPaths.join('\n'),
        SUPERAGENT_VERIFY_SELECTED_TESTS: selection.tests.join('\n'),
        SUPERAGENT_VERIFY_BASE_HEAD: lastFull.head,
        SUPERAGENT_VERIFY_HEAD: head,
      },
    },
  }
}

/**
 * Render the selection decision as one-line readable text: the verified head,
 * the selected tests, and whether / why the gate reused a pass or fell back to
 * the full command. Used in the ticket evidence and the visible gate message.
 * @param selection - the decision evidence carried by a repo result.
 * @returns the readable one-line text.
 */
export function verificationSelectionText(selection: VerificationSelectionEvidence): string {
  const changed = selection.changedPaths === undefined || selection.changedPaths.length === 0
    ? ''
    : `; changed paths: ${selection.changedPaths.join(', ')}`
  if (selection.mode === 'reused') {
    const source = selection.reusedFromTask === undefined
      ? ''
      : ` (source task ${selection.reusedFromTask}${selection.reusedAt === undefined ? '' : `, ${selection.reusedAt}`})`
    return `verification reused for verified head ${selection.verifiedHead}: reused the passing `
      + `${selection.reusedKind ?? 'full'} verification recorded for verified head `
      + `${selection.reusedVerifiedHead ?? 'unknown'}${source}; basis: ${selection.reuseBasis ?? 'same-head'}; `
      + `no command ran; reason: ${selection.reason}${changed}`
  }
  if (selection.mode === 'affected') {
    return `verification selection: affected tests for verified head ${selection.verifiedHead}; selected tests: `
      + `${(selection.selectedTests ?? []).join(', ')}; reason: ${selection.reason}${changed}`
  }
  return `verification selection: full${selection.fallback === true ? ' (fallback)' : ''} for verified head `
    + `${selection.verifiedHead}; reason: ${selection.reason}${changed}`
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
