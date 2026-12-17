/**
 * Tracker credential resolution for the explicit bug-ticket push.
 *
 * Resolution order matches the plugin's security contract: the DSH credential
 * store and its environment layers first, then the ambient process
 * environment, then a local CLI login that is already configured (`gitee`,
 * `gh`, or `glab`). Values are returned to the caller only; they are never
 * written to the repository, a ticket, or a log.
 */

import type { Context } from '@deepseek-ai/cordis'
import { execFile } from 'node:child_process'
import { trackerCredentialRefs } from './issue-tracker.js'
import type { TrackerPlatform } from './issue-tracker.js'

/** One resolved credential and a safe description of where it came from. */
export interface TrackerCredential {
  value: string
  source: string
}

/** Resolve one platform token for a host, or undefined when none is configured. */
export type TrackerTokenResolver = (
  platform: TrackerPlatform,
  host: string,
  signal?: AbortSignal,
) => Promise<TrackerCredential | undefined>

/** Captured output of one credential CLI command. */
export interface CredentialCommandResult {
  stdout: string
  stderr: string
}

/** Run one local CLI command for the credential fallback. */
export type CredentialCommandRunner = (
  command: string,
  args: readonly string[],
  options: { signal?: AbortSignal; timeoutMs: number },
) => Promise<CredentialCommandResult>

/** The credential-store surface this module consumes from `ctx.credentials`. */
interface CredentialReader {
  resolve(ref: string): Promise<{ value: string; source?: string } | undefined>
}

/** Options for the default resolver. */
export interface TrackerTokenResolverOptions {
  /** Local command runner; tests inject a stub so no CLI is executed. */
  command?: CredentialCommandRunner
  /** Environment to read; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv
  /** Per-CLI timeout; defaults to 10 seconds. */
  timeoutMs?: number
}

const CLI_TIMEOUT_MS = 10_000

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text === '' ? undefined : text
}

function tokenFromOutput(stdout: string): string | undefined {
  const statusMatch = /Token:\s*(\S+)/iu.exec(stdout)
  if (statusMatch !== null) return nonEmpty(statusMatch[1])
  for (const line of stdout.split(/\r?\n/u)) {
    const text = line.trim()
    if (text === '' || text.startsWith('Warning:') || text.startsWith('warning:')) continue
    if (!/\s/u.test(text)) return text
  }
  return undefined
}

function createDefaultCommandRunner(): CredentialCommandRunner {
  return async (command, args, options) => {
    return await new Promise<CredentialCommandResult>((resolve, reject) => {
      execFile(
        command,
        [...args],
        {
          encoding: 'utf8',
          timeout: options.timeoutMs,
          maxBuffer: 1024 * 1024,
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: '0',
            GH_PROMPT_DISABLED: '1',
            NO_COLOR: '1',
          },
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
        (error, stdout, stderr) => {
          if (error === null) {
            resolve({ stdout, stderr })
            return
          }
          // Never attach stdout/stderr: either can contain a token.
          reject(new Error(`${command} did not provide a usable login.`))
        },
      )
    })
  }
}

function credentialReaderFor(ctx: Context): CredentialReader | undefined {
  const service = ctx.get('credentials') as CredentialReader | undefined
  return service === undefined ? undefined : service
}

async function resolveCliToken(
  platform: TrackerPlatform,
  host: string,
  command: CredentialCommandRunner,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<TrackerCredential | undefined> {
  const options = { timeoutMs, ...(signal === undefined ? {} : { signal }) }
  const attempts: Array<{ command: string; args: string[]; source: string }> = []
  switch (platform) {
    case 'gitee':
      attempts.push({
        command: 'gitee',
        args: ['auth', 'token', '--hostname', host],
        source: 'gitee CLI login',
      })
      break
    case 'github':
      attempts.push({
        command: 'gh',
        args: ['auth', 'token', '--hostname', host],
        source: 'gh CLI login',
      })
      break
    case 'gitlab':
      attempts.push({
        command: 'glab',
        args: ['auth', 'token', '--hostname', host],
        source: 'glab CLI login',
      })
      attempts.push({
        command: 'glab',
        args: ['auth', 'status', '--show-token', '--hostname', host],
        source: 'glab CLI login',
      })
      break
  }
  for (const attempt of attempts) {
    try {
      const result = await command(attempt.command, attempt.args, options)
      const token = tokenFromOutput(result.stdout)
      if (token !== undefined) return { value: token, source: attempt.source }
    } catch {
      // A missing or signed-out CLI is a normal fallback miss, not an error.
    }
  }
  return undefined
}

/**
 * Create the platform-token resolver used by the external issue push.
 *
 * The DSH credentials service is asked first; its own provider layers the
 * managed store over the launch environment and dotenv files. The process
 * environment is read directly as a second path for hosts that mount no
 * credentials service. A local CLI login is the last fallback. The returned
 * source string is safe to show because it names only the layer, never the
 * value.
 * @param ctx - real Host context, used to reach `credentials` when mounted.
 * @param options - optional command runner and environment overrides.
 * @returns a resolver that never throws for a missing token.
 */
export function createTrackerTokenResolver(
  ctx: Context,
  options: TrackerTokenResolverOptions = {},
): TrackerTokenResolver {
  const command = options.command ?? createDefaultCommandRunner()
  const env = options.env ?? process.env
  const timeoutMs = options.timeoutMs ?? CLI_TIMEOUT_MS
  return async (platform, host, signal) => {
    // Resolve the service per call: the credentials provider may activate
    // after this plugin, and a changed credential must reach the next push.
    const credentials = credentialReaderFor(ctx)
    const refs = trackerCredentialRefs(platform)
    for (const ref of refs) {
      if (credentials !== undefined) {
        try {
          const resolved = await credentials.resolve(ref)
          const value = nonEmpty(resolved?.value)
          if (value !== undefined) {
            return {
              value,
              source: resolved?.source === undefined
                ? `DSH credential store (${ref})`
                : `DSH credential store (${ref}, ${resolved.source})`,
            }
          }
        } catch {
          // A store read failure falls through to the ambient layers.
        }
      }
      const ambient = nonEmpty(env[ref])
      if (ambient !== undefined) return { value: ambient, source: `environment ${ref}` }
    }
    return await resolveCliToken(platform, host, command, timeoutMs, signal)
  }
}
