/**
 * The default outbound notification transport: the official `lark-cli`.
 *
 * Every controller notification goes through the DSH Host's `ctx.subprocess`
 * service to the locally installed, already logged-in `lark-cli` bot. The
 * transport does not need `habo-assistant`, a Feishu gateway tool or any
 * Session binding: only the Host subprocess service and the CLI's own login.
 *
 * Normal sends build the exact Feishu post JSON and pass it through
 *
 *   lark-cli [--profile <p>] im +messages-send --as bot \
 *     --chat-id <chatId> --msg-type post --content - --idempotency-key <key>
 *
 * with `{"zh_cn":{"title":"…","content":[[{"tag":"md","text":"…"}]]}}` on
 * stdin. The title is the first Markdown heading of the rendered text; that
 * heading line and the blank lines after it are removed from the Markdown
 * body, so the title is not repeated. A message without a heading keeps its
 * text unchanged as the body and sends an empty title. `--markdown -` is not
 * used: it leaves the post title empty and only puts the heading in the `md`
 * text.
 *
 * A thread target first asks `im +threads-messages-list` for the thread's
 * latest message and replies with `im +messages-reply --message-id <id>
 * --reply-in-thread --msg-type post --content -`; when the thread
 * cannot be resolved the same notice is sent to `chatId` instead, with the
 * thread id appended to the body. The thread fallback is deliberately visible
 * in the message, because it then appears in the main chat rather than under
 * the topic.
 *
 * Sending is fail closed: an empty `chatAllowlist`, or a target chat that is
 * not in it, never invokes `lark-cli`. Missing command, missing login, a
 * non-zero exit and a timeout all return `delivered: false` with one stable
 * code and a readable detail; none of these paths throws. The sender logs the
 * one warning and leaves the state version unsent, so a later attempt can retry
 * with the same idempotency key.
 */

import { createHash } from 'node:crypto'
import type {
  NotifyTransport,
  NotifyTransportFailureCode,
  NotifyTransportMessage,
  NotifyTransportResult,
} from './notification-transport.js'
import { validateNotifyTransportMessage } from './notification-transport.js'

/** Default executable name; a Dock-launched Host may need an absolute path. */
export const DEFAULT_LARK_CLI_COMMAND = 'lark-cli'

/** Wall-clock limit for one `lark-cli` invocation. */
export const DEFAULT_LARK_CLI_TIMEOUT_MS = 15_000

/** `lark-cli --idempotency-key` accepts at most this many characters. */
export const LARK_CLI_IDEMPOTENCY_KEY_LIMIT = 50

/** Bounded collected stdout / stderr per CLI call. */
const LARK_CLI_OUTPUT_MAX_BYTES = 64 * 1024

/** Grace period the subprocess service has to terminate a timed-out child. */
const LARK_CLI_TERMINATION_GRACE_MS = 2_000

/** Longest error detail kept on a failed result. */
const LARK_CLI_DETAIL_LIMIT = 2_000

/** One rendered Markdown notification split into a Feishu post title and body. */
export interface LarkPostParts {
  /** Text of the first Markdown heading, or '' when the message has none. */
  title: string
  /** The Markdown body with that heading line and the blank lines after it removed. */
  body: string
}

/** The exact Feishu post payload accepted by `lark-cli --msg-type post --content -`. */
export interface LarkPostPayload {
  zh_cn: {
    title: string
    content: Array<Array<{ tag: 'md'; text: string }>>
  }
}

/**
 * The structural subset of one DSH subprocess outcome this transport reads.
 * The real `ctx.subprocess` outcome also carries `signal`; both fields match
 * the service definition in `@deepseek-ai/dsh-subprocess`.
 */
export interface NotifySubprocessOutcome {
  exitCode: number | null
  signal?: string | null
}

/** One collected-output read: this transport only needs its text. */
export interface NotifySubprocessOutputRead {
  text: string
}

/** Offset-based collected output reader from the subprocess service. */
export interface NotifySubprocessOutputReader {
  readFrom(offset: number): NotifySubprocessOutputRead
}

/** Collected stdout/stderr readers of one process handle. */
export interface NotifySubprocessCollectedOutputs {
  stdout?: NotifySubprocessOutputReader
  stderr?: NotifySubprocessOutputReader
}

/** The structural subset of one live subprocess handle this transport uses. */
export interface NotifySubprocessHandle {
  readonly collected: NotifySubprocessCollectedOutputs
  /** Resolves with the direct command's exit facts; rejects on spawn failure. */
  readonly done: Promise<NotifySubprocessOutcome>
  /** Ask the provider to terminate the child's managed process range. */
  terminate(): void
}

/** The stdio dispositions this transport asks for. */
export interface NotifySubprocessStdio {
  stdin: 'ignore' | { readonly data: string }
  stdout: { maxBytes: number }
  stderr: { maxBytes: number }
}

/** The structural subset of one `ctx.subprocess.spawn` spec this transport builds. */
export interface NotifySubprocessSpawnSpec {
  argv: readonly string[]
  cwd: string
  stdio: NotifySubprocessStdio
  graceMs: number
  signal?: AbortSignal
  env?: NodeJS.ProcessEnv
}

/**
 * The structural subset of DSH Host's `ctx.subprocess` the transport needs.
 *
 * The service is resolved (not imported) from the Host, so a test can inject a
 * fake with the same `spawn` shape. A missing service returns
 * `transport-unavailable` instead of throwing.
 */
export interface NotifySubprocessRuntime {
  spawn(spec: NotifySubprocessSpawnSpec): NotifySubprocessHandle
}

/** Options of the lark-cli transport. */
export interface LarkCliNotifyTransportOptions {
  /** The Host's subprocess service (`ctx.subprocess`). */
  subprocess?: NotifySubprocessRuntime
  /** lark-cli executable; an absolute path is useful when the Host lacks the shell PATH. */
  command?: string
  /** Optional lark-cli profile; empty (the default) adds no `--profile` flag. */
  profile?: string
  /** Chats the bot may send to; empty means fail closed. */
  chatAllowlist?: readonly string[]
  /** Per-invocation timeout in milliseconds. */
  timeoutMs?: number
  /** Working directory of the child; defaults to the Host process cwd. */
  cwd?: string
  /** Explicit environment overrides layered on the subprocess service's scrubbed base. */
  env?: NodeJS.ProcessEnv
}

interface CommandSuccess {
  kind: 'ok'
  stdout: string
  stderr: string
}

interface CommandFailure {
  kind: 'failed'
  code: NotifyTransportFailureCode
  detail: string
}

type CommandOutcome = CommandSuccess | CommandFailure

interface TimedRace {
  timedOut: boolean
  outcome?: NotifySubprocessOutcome
}

/**
 * Carry notifications through the official `lark-cli` over `ctx.subprocess`.
 *
 * The class never throws. A missing subprocess service, an empty or
 * non-matching allowlist, a missing CLI, a missing login, a non-zero exit and
 * a timeout are all `delivered: false` values; the sender turns that into one
 * warning and leaves the state version unsent for a later retry.
 */
export class LarkCliNotifyTransport implements NotifyTransport {
  readonly name = 'lark-cli'

  private readonly subprocess: NotifySubprocessRuntime | undefined
  private readonly command: string
  private readonly profile: string
  private readonly chatAllowlist: ReadonlySet<string>
  private readonly timeoutMs: number
  private readonly cwd: string
  private readonly env: NodeJS.ProcessEnv | undefined

  /**
   * @param options - subprocess service, command/profile, allowlist and timeout.
   */
  constructor(options: LarkCliNotifyTransportOptions = {}) {
    this.subprocess = options.subprocess
    this.command = nonEmpty(options.command, DEFAULT_LARK_CLI_COMMAND)
    this.profile = typeof options.profile === 'string' ? options.profile.trim() : ''
    this.chatAllowlist = new Set(
      (options.chatAllowlist ?? [])
        .filter((entry): entry is string => typeof entry === 'string')
        .map(entry => entry.trim())
        .filter(entry => entry !== ''),
    )
    this.timeoutMs = positiveTimeout(options.timeoutMs)
    this.cwd = nonEmpty(options.cwd, process.cwd())
    this.env = options.env
  }

  /**
   * Deliver one message through lark-cli.
   * @param message - chat/thread, rendered Markdown and stable idempotency key.
   * @returns the delivery outcome; every failure is a value, never an exception.
   */
  async send(message: NotifyTransportMessage): Promise<NotifyTransportResult> {
    const invalid = validateNotifyTransportMessage(message)
    if (invalid !== undefined) {
      return { delivered: false, code: 'invalid-message', detail: invalid }
    }

    const chatId = message.chatId.trim()
    if (!this.chatAllowlist.has(chatId)) {
      return {
        delivered: false,
        code: 'chat-not-allowed',
        detail: this.chatAllowlist.size === 0
          ? 'notify.larkCli.chatAllowlist is empty; refusing to call lark-cli (fail closed)'
          : `chat ${chatId} is not in notify.larkCli.chatAllowlist; refusing to call lark-cli (fail closed)`,
      }
    }

    if (this.subprocess === undefined) {
      return {
        delivered: false,
        code: 'transport-unavailable',
        detail: 'the Host has no subprocess service (ctx.subprocess), so lark-cli cannot be called',
      }
    }

    const idempotencyKey = larkCliIdempotencyKey(message)
    const threadId = typeof message.threadId === 'string' ? message.threadId.trim() : ''
    if (threadId !== '') {
      const latestMessageId = await this.resolveThreadMessage(threadId)
      if (latestMessageId !== undefined) {
        return await this.invoke({
          argv: this.commandArgs(
            'im',
            '+messages-reply',
            '--as',
            'bot',
            '--message-id',
            latestMessageId,
            '--reply-in-thread',
            '--msg-type',
            'post',
            '--content',
            '-',
            '--idempotency-key',
            idempotencyKey,
          ),
          stdin: JSON.stringify(buildLarkPostPayload(message.text)),
          label: 'lark-cli im +messages-reply',
        })
      }
      // No thread message could be resolved: post the same content to the chat
      // and make the fallback (and its thread) visible in the message itself.
      const fallbackText = annotateThreadFallback(message.text, threadId)
      return await this.invoke({
        argv: this.commandArgs(
          'im',
          '+messages-send',
          '--as',
          'bot',
          '--chat-id',
          chatId,
          '--msg-type',
          'post',
          '--content',
          '-',
          '--idempotency-key',
          idempotencyKey,
        ),
        stdin: JSON.stringify(buildLarkPostPayload(fallbackText)),
        label: 'lark-cli im +messages-send',
      })
    }

    return await this.invoke({
      argv: this.commandArgs(
        'im',
        '+messages-send',
        '--as',
        'bot',
        '--chat-id',
        chatId,
        '--msg-type',
        'post',
        '--content',
        '-',
        '--idempotency-key',
        idempotencyKey,
      ),
      stdin: JSON.stringify(buildLarkPostPayload(message.text)),
      label: 'lark-cli im +messages-send',
    })
  }

  /**
   * Find the thread's latest message id for a threaded reply.
   *
   * Any failure here (non-zero exit, timeout, unreadable output, no message)
   * returns `undefined`; the caller then falls back to a chat-level send with
   * the thread id marked in the body. The fallback is intentional and visible.
   * @param threadId - `omt_…` / `om_…` thread id.
   * @returns the latest message id, or `undefined` when it cannot be resolved.
   */
  private async resolveThreadMessage(threadId: string): Promise<string | undefined> {
    const outcome = await this.run(
      this.commandArgs(
        'im',
        '+threads-messages-list',
        '--as',
        'bot',
        '--thread',
        threadId,
        '--order',
        'desc',
        '--page-size',
        '1',
        '--no-reactions',
        '--format',
        'json',
      ),
      undefined,
      'lark-cli im +threads-messages-list',
    )
    if (outcome.kind !== 'ok') return undefined
    return latestThreadMessageId(outcome.stdout)
  }

  private async invoke(input: {
    argv: readonly string[]
    stdin: string | undefined
    label: string
  }): Promise<NotifyTransportResult> {
    const outcome = await this.run(input.argv, input.stdin, input.label)
    if (outcome.kind === 'ok') return { delivered: true }
    return { delivered: false, code: outcome.code, detail: outcome.detail }
  }

  /** Build argv with the program, optional profile and the given command arguments. */
  private commandArgs(...args: string[]): string[] {
    return [
      this.command,
      ...(this.profile === '' ? [] : ['--profile', this.profile]),
      ...args,
    ]
  }

  /**
   * Run one lark-cli invocation through `ctx.subprocess` and classify its
   * outcome. Never throws; a spawn error, a rejected `done`, a non-zero exit
   * and a timeout are distinct failure values.
   */
  private async run(
    argv: readonly string[],
    stdin: string | undefined,
    label: string,
  ): Promise<CommandOutcome> {
    const subprocess = this.subprocess
    if (subprocess === undefined) {
      return {
        kind: 'failed',
        code: 'transport-unavailable',
        detail: 'the Host has no subprocess service (ctx.subprocess), so lark-cli cannot be called',
      }
    }

    const controller = new AbortController()
    let handle: NotifySubprocessHandle
    try {
      handle = subprocess.spawn({
        argv,
        cwd: this.cwd,
        stdio: {
          stdin: stdin === undefined ? 'ignore' : { data: stdin },
          stdout: { maxBytes: LARK_CLI_OUTPUT_MAX_BYTES },
          stderr: { maxBytes: LARK_CLI_OUTPUT_MAX_BYTES },
        },
        graceMs: LARK_CLI_TERMINATION_GRACE_MS,
        signal: controller.signal,
        ...(this.env === undefined ? {} : { env: this.env }),
      })
    } catch (error) {
      return spawnFailure(error)
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    try {
      const timeout = new Promise<TimedRace>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true
          controller.abort()
          try {
            handle.terminate()
          } catch {
            // Termination is best effort; the aborted signal already started
            // the provider's own termination procedure.
          }
          resolve({ timedOut: true })
        }, this.timeoutMs)
      })
      const completed = handle.done.then((outcome): TimedRace => ({ timedOut: false, outcome }))
      const raced = await Promise.race([completed, timeout])
      if (raced.timedOut || timedOut) {
        return {
          kind: 'failed',
          code: 'command-timeout',
          detail: `${label} timed out after ${this.timeoutMs}ms`,
        }
      }

      const outcome = raced.outcome
      const stdout = readCollected(handle, 'stdout')
      const stderr = readCollected(handle, 'stderr')
      if (outcome === undefined) {
        return {
          kind: 'failed',
          code: 'command-failed',
          detail: `${label} returned no outcome`,
        }
      }
      if (outcome.exitCode !== 0) {
        const output = [stderr.trim(), stdout.trim()].filter(part => part !== '').join('\n')
        const detail = clip(
          output === ''
            ? `${label} exited with ${outcome.exitCode === null
              ? `signal ${outcome.signal ?? 'unknown'}`
              : `code ${outcome.exitCode}`}`
            : output,
        )
        return {
          kind: 'failed',
          code: isAuthenticationFailure(output) ? 'not-authenticated' : 'command-failed',
          detail: clip(`${label} failed: ${detail}`),
        }
      }
      return { kind: 'ok', stdout, stderr }
    } catch (error) {
      if (timedOut) {
        return {
          kind: 'failed',
          code: 'command-timeout',
          detail: `${label} timed out after ${this.timeoutMs}ms`,
        }
      }
      return spawnFailure(error)
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}

/**
 * Build the lark-cli transport over the Host's `ctx.subprocess`.
 * @param options - subprocess service, command/profile, allowlist and timeout.
 * @returns the transport; usable even when the subprocess is absent (it then
 *   reports `transport-unavailable` instead of throwing).
 */
export function createLarkCliNotifyTransport(
  options: LarkCliNotifyTransportOptions = {},
): LarkCliNotifyTransport {
  return new LarkCliNotifyTransport(options)
}

/**
 * Derive the idempotency key sent to lark-cli.
 *
 * The sender passes a key already derived from the notification dedupe key
 * plus its `stateVersion`. A direct caller that omits it gets the same stable
 * fallback (a hash of the chat, thread and text). A supplied key longer than
 * the provider's 50-character limit is hashed down, so the emitted key is
 * always at most 50 characters.
 * @param message - the rendered notification message.
 * @returns a stable key of at most {@link LARK_CLI_IDEMPOTENCY_KEY_LIMIT} characters.
 */
export function larkCliIdempotencyKey(message: NotifyTransportMessage): string {
  const supplied = typeof message.idempotencyKey === 'string' ? message.idempotencyKey.trim() : ''
  if (supplied !== '' && supplied.length <= LARK_CLI_IDEMPOTENCY_KEY_LIMIT) return supplied
  const material = supplied !== ''
    ? supplied
    : [message.chatId, message.threadId ?? '', message.text].join('\u0000')
  return `sa-${createHash('sha256').update(material).digest('hex').slice(0, LARK_CLI_IDEMPOTENCY_KEY_LIMIT - 3)}`
}

/**
 * Split rendered Markdown into the Feishu post title and the Markdown body.
 *
 * The first ATX heading (`#` … `######`) becomes the title. Its marker,
 * optional closing hashes and the blank lines after it are removed from the
 * body; everything else (bold labels, lists, inline code) stays verbatim.
 * Headings inside fenced code blocks are ignored. A message without a heading
 * has an empty title and its text is the body unchanged.
 * @param text - rendered notification Markdown.
 * @returns the title and the remaining Markdown body.
 */
export function splitPostMarkdown(text: string): LarkPostParts {
  const lines = text.split('\n')
  let fence: string | undefined
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/u.exec(line)
    if (fenceMatch !== null) {
      const marker = fenceMatch[1] ?? ''
      const kind = marker.charAt(0)
      if (fence === undefined) fence = kind
      else if (fence === kind) fence = undefined
      continue
    }
    if (fence !== undefined) continue
    const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/u.exec(line)
    if (heading === null) continue
    const rawTitle = heading[2] ?? ''
    const title = rawTitle.replace(/[ \t]+#+[ \t]*$/u, '').trim()
    let bodyStart = index + 1
    while (bodyStart < lines.length && (lines[bodyStart] ?? '').trim() === '') bodyStart += 1
    const body = [...lines.slice(0, index), ...lines.slice(bodyStart)].join('\n')
    return { title, body }
  }
  return { title: '', body: text }
}

/**
 * Build the exact Feishu post payload for one rendered notification.
 *
 * `--markdown -` only fills the `md` content and leaves the post's `title`
 * empty, so the transport builds the payload itself instead.
 * @param text - rendered notification Markdown.
 * @returns the `zh_cn` post payload with the extracted title and md content.
 */
export function buildLarkPostPayload(text: string): LarkPostPayload {
  const { title, body } = splitPostMarkdown(text)
  return { zh_cn: { title, content: [[{ tag: 'md', text: body }]] } }
}

/**
 * Mark a chat-level fallback with the thread the notice was aimed at.
 *
 * The original rendered Markdown is kept verbatim; the marker is appended as a
 * new paragraph so the message still renders as Markdown and a reader can see
 * that the topic reply could not be resolved.
 * @param text - rendered notification body.
 * @param threadId - the thread id that could not be resolved.
 * @returns the body with the thread marker appended.
 */
export function annotateThreadFallback(text: string, threadId: string): string {
  return `${text}\n\n---\nThread: \`${threadId}\` (the latest thread message could not be resolved; this notification was sent to the chat).`
}

/**
 * Extract the latest message id from `+threads-messages-list` JSON output.
 *
 * The CLI is called with `--order desc --page-size 1`, so the first message is
 * the latest. The parser tolerates the output shapes seen in use: a top-level
 * array, `items` / `messages`, or those under `data` / `result`. Missing or
 * unreadable output returns `undefined`, which selects the chat fallback.
 * @param stdout - captured stdout of `lark-cli im +threads-messages-list`.
 * @returns the latest message id, when present.
 */
export function latestThreadMessageId(stdout: string): string | undefined {
  const parsed = parseJsonOutput(stdout)
  if (parsed === undefined) return undefined
  const items = findMessageItems(parsed, 0)
  if (items === undefined) return undefined
  for (const item of items) {
    if (!isRecord(item)) continue
    const id = firstString(item, ['message_id', 'messageId', 'id'])
    if (id !== undefined) return id
  }
  return undefined
}

function findMessageItems(value: unknown, depth: number): unknown[] | undefined {
  if (depth > 4) return undefined
  if (Array.isArray(value)) {
    return value.some(isMessageRecord) ? value : undefined
  }
  if (!isRecord(value)) return undefined
  for (const key of ['items', 'messages']) {
    const child = value[key]
    if (Array.isArray(child) && child.some(isMessageRecord)) return child
  }
  for (const key of ['data', 'result', 'payload']) {
    const child = value[key]
    if (child !== undefined && child !== null && typeof child === 'object') {
      const found = findMessageItems(child, depth + 1)
      if (found !== undefined) return found
    }
  }
  return undefined
}

function isMessageRecord(value: unknown): boolean {
  if (!isRecord(value)) return false
  return typeof value.message_id === 'string'
    || typeof value.messageId === 'string'
    || typeof value.id === 'string'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function firstString(value: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const candidate = value[key]
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return undefined
}

function parseJsonOutput(stdout: string): unknown {
  const trimmed = stdout.trim()
  if (trimmed === '') return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    // Some CLIs write a log line before the JSON document. Try the outermost
    // object / array in the output rather than giving up on the fallback.
  }
  const start = trimmed.search(/[{[]/u)
  if (start < 0) return undefined
  const end = Math.max(trimmed.lastIndexOf('}'), trimmed.lastIndexOf(']'))
  if (end < start) return undefined
  try {
    return JSON.parse(trimmed.slice(start, end + 1))
  } catch {
    return undefined
  }
}

function readCollected(
  handle: NotifySubprocessHandle,
  stream: 'stdout' | 'stderr',
): string {
  try {
    return handle.collected[stream]?.readFrom(0).text ?? ''
  } catch {
    return ''
  }
}

function spawnFailure(error: unknown): CommandFailure {
  const detail = clip(errorText(error))
  const code = errorCode(error)
  if (
    code === 'ENOENT'
    || code === 'SUBPROCESS_EXECUTABLE_NOT_FOUND'
    || /ENOENT|not found|no such file/iu.test(detail)
  ) {
    return { kind: 'failed', code: 'command-not-found', detail }
  }
  return { kind: 'failed', code: 'command-failed', detail }
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function errorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

function isAuthenticationFailure(output: string): boolean {
  return /not\s+(?:logged|signed)\s+in|login\s+required|please\s+(?:log|sign)\s+in|auth(?:entication)?\s+(?:required|failed|expired)|unauthori[sz]ed|token\s+(?:expired|invalid)|未登录|请先登录|授权/iu
    .test(output)
}

function clip(text: string): string {
  return text.length <= LARK_CLI_DETAIL_LIMIT ? text : `${text.slice(0, LARK_CLI_DETAIL_LIMIT)}…`
}

function nonEmpty(value: string | undefined, fallback: string): string {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

function positiveTimeout(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : DEFAULT_LARK_CLI_TIMEOUT_MS
}
