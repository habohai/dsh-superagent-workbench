/**
 * Local Git command runner shared by the plugin's Task worktree operations.
 *
 * Every command is a real `git` process executed with the configured timeout
 * and a process-wide concurrency limit. No network or remote helpers are used.
 */

import { execFile } from 'node:child_process'

/** Git limits from the validated plugin configuration. */
export interface GitLimits {
  /** Per-command timeout in milliseconds. */
  timeoutMs: number
  /** Maximum concurrent Git processes. */
  concurrency: number
}

/** Options for one Git command. */
export interface GitRunOptions {
  cwd: string
  signal?: AbortSignal
}

/** Captured output of one successful Git command. */
export interface GitCommandResult {
  stdout: string
  stderr: string
}

/** Failure of one Git command, preserving exit facts for callers. */
export class GitCommandError extends Error {
  /**
   * @param args - arguments passed to Git.
   * @param cwd - working directory the command ran in.
   * @param message - human-readable failure reason.
   * @param stderr - captured standard error.
   * @param exitCode - numeric exit status or process error code.
   * @param timedOut - whether the configured timeout killed the command.
   */
  constructor(
    readonly args: readonly string[],
    readonly cwd: string,
    message: string,
    readonly stderr: string,
    readonly exitCode: string | number | null | undefined,
    readonly timedOut: boolean,
  ) {
    super(message)
    this.name = 'GitCommandError'
  }
}

/** Execute local Git commands with a shared concurrency limit. */
export interface GitRunner {
  run(args: readonly string[], options: GitRunOptions): Promise<GitCommandResult>
}

function envForGit(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  }
}

function abortError(signal: AbortSignal): Error {
  const reason = signal.reason
  if (reason instanceof Error) return reason
  const error = new Error('Git command aborted')
  error.name = 'AbortError'
  return error
}

/**
 * Create a Git runner bound to the plugin's configured limits.
 * @param limits - validated timeout and concurrency settings.
 * @returns a runner that executes real local `git` processes.
 */
export function createGitRunner(limits: GitLimits): GitRunner {
  const waiters: Array<() => void> = []
  let active = 0

  async function acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw abortError(signal)
    if (active < limits.concurrency) {
      active += 1
      return
    }
    await new Promise<void>((resolve, reject) => {
      const grant = (): void => {
        signal?.removeEventListener('abort', onAbort)
        active += 1
        resolve()
      }
      const onAbort = (): void => {
        const index = waiters.indexOf(grant)
        if (index !== -1) waiters.splice(index, 1)
        if (signal !== undefined) reject(abortError(signal))
      }
      waiters.push(grant)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  function release(): void {
    active -= 1
    while (active < limits.concurrency && waiters.length > 0) {
      const next = waiters.shift()
      if (next === undefined) break
      next()
    }
  }

  return {
    async run(args, options) {
      await acquire(options.signal)
      try {
        if (options.signal?.aborted) throw abortError(options.signal)
        return await new Promise<GitCommandResult>((resolve, reject) => {
          const fullArgs = ['-C', options.cwd, ...args]
          execFile(
            'git',
            fullArgs,
            {
              encoding: 'utf8',
              timeout: limits.timeoutMs,
              maxBuffer: 32 * 1024 * 1024,
              env: envForGit(),
              ...(options.signal === undefined ? {} : { signal: options.signal }),
            },
            (error, stdout, stderr) => {
              if (error === null) {
                resolve({ stdout, stderr })
                return
              }
              const timedOut = error.killed === true && error.signal !== null && error.signal !== undefined
              const detail = stderr.trim()
              const reason = timedOut
                ? `timed out after ${limits.timeoutMs}ms`
                : error.message
              reject(new GitCommandError(
                args,
                options.cwd,
                `git ${args.join(' ')} failed${detail === '' ? '' : `: ${detail}`} (${reason})`,
                stderr,
                error.code,
                timedOut,
              ))
            },
          )
        })
      } finally {
        release()
      }
    },
  }
}
