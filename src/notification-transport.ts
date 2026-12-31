/**
 * The outbound transport seam for progress notifications.
 *
 * The Workbench decides *when* and *what* to send; it never owns Feishu
 * authentication, chat bindings or the send API. The default transport is the
 * official `lark-cli` adapter in `notification-lark.ts`, which runs through
 * the Host's `ctx.subprocess` and needs no `habo-assistant` gateway, tool or
 * Session binding.
 *
 * This module keeps the older tool-backed implementation (implementation A):
 * a `NotifyTransport` that hands one message to the Feishu gateway's
 * already-registered `feishu_send_to_chat` tool through `ctx.tools.execute`.
 * It is an explicit opt-in fallback (`notify.larkCli.transport: 'tool'`), not
 * the default and not a prerequisite. The gateway keeps its own "you may only
 * send to a conversation bound to this Session" check, so the Workbench
 * neither imports a `habo-assistant` symbol nor bypasses that check.
 *
 * Every failure path degrades quietly, as the spec requires: no send, one
 * warning through the injected logger, and no thrown error. Callers (the
 * sender in `notification-send.ts`) therefore never let a notification failure
 * affect a run or a ticket state.
 */

/** Tool the Feishu gateway registers for one outbound message. */
export const FEISHU_SEND_TOOL_NAME = 'feishu_send_to_chat'

/** One message the Host wants delivered to a conversation. */
export interface NotifyTransportMessage {
  /** Provider chat id (for Feishu, the `oc_…` chat id). */
  chatId: string
  /** Optional thread / topic inside that chat. */
  threadId?: string
  /** Plain-text body, already rendered in the Host language. */
  text: string
  /**
   * Optional Feishu interactive card JSON (needs-human-notifications/06).
   *
   * When present, a card-capable transport (the `CardRoutingNotifyTransport`
   * around the 05 lark-cli transport) sends this JSON as an `interactive`
   * message and ignores `text`. Transports that predate cards keep treating
   * the message as text, which is why the sender always fills `text` with the
   * 04 Markdown fallback too.
   */
  card?: unknown
  /**
   * Stable delivery idempotency key for this notification version.
   *
   * The sender derives it from the notification dedupe key plus the
   * `stateVersion`, so retrying the same version uses the same key and a new
   * version uses a new one. The `lark-cli` transport passes it through as
   * `--idempotency-key` (it exceeds neither 50 characters nor the provider's
   * limit). Transports that have no such concept may ignore it.
   */
  idempotencyKey?: string
}

/** Why a transport could not deliver a message. */
export type NotifyTransportFailureCode =
  | 'transport-unavailable'
  | 'tool-unavailable'
  | 'tool-failed'
  | 'invalid-message'
  | 'chat-not-allowed'
  | 'command-not-found'
  | 'not-authenticated'
  | 'command-failed'
  | 'command-timeout'

/** Outcome of one transport attempt; it never throws. */
export interface NotifyTransportResult {
  delivered: boolean
  /**
   * Stable failure code. `transport-unavailable` means the transport backend
   * was not injected, `tool-unavailable` means the gateway tool is not
   * registered, `tool-failed` means the registered tool refused or threw.
   * The lark-cli codes are `chat-not-allowed` (fail-closed allowlist),
   * `command-not-found`, `not-authenticated`, `command-failed` and
   * `command-timeout`.
   */
  code?: NotifyTransportFailureCode
  /** Readable failure detail for logs and tests. */
  detail?: string
  /**
   * Provider message id of a delivered interactive card, when the transport
   * can read it from the send result (the lark-cli interactive-card path).
   *
   * It is present only on success; text transports and failed results keep
   * their existing shape without this field. Callers can use it to update the
   * delivered card later (for example to disable its buttons after the person
   * answered somewhere else).
   */
  messageId?: string
}

/**
 * The standalone transport interface every sender depends on.
 *
 * A sender must never import a concrete gateway, Feishu SDK or CLI; a future
 * backend only has to implement this one method.
 */
export interface NotifyTransport {
  /** Stable backend name, for logs. */
  readonly name: string
  /**
   * Deliver one message.
   * @param message - chat/thread and rendered text.
   * @returns the delivery outcome; failures are values, not exceptions.
   */
  send(message: NotifyTransportMessage): Promise<NotifyTransportResult>
}

/**
 * The structural subset of one tool call this module builds. `ctx.tools.execute`
 * accepts exactly this shape (a model-issued call needs a JSON-string
 * `arguments` payload and a correlation id), so the transport can depend on the
 * Host's tools service without importing any gateway package.
 */
export interface NotifyToolCall {
  type: 'tool-call'
  id: string
  name: string
  arguments: string
}

/** The structural subset of one settled tool result. */
export interface NotifyToolOutcome {
  isError: boolean
  error?: {
    message?: string
    info?: { code?: string }
  }
}

/** One settled call result. */
export interface NotifyToolCallResult {
  result: NotifyToolOutcome
}

/** The structural subset of `ctx.tools.execute`'s batch result. */
export interface NotifyToolBatchResult {
  results: readonly NotifyToolCallResult[]
}

/**
 * The structural subset of `ctx.tools` the transport needs. `ToolsService`
 * satisfies it; a test can pass a fake with the same `execute` shape.
 */
export interface NotifyToolExecutor {
  execute(input: {
    calls: readonly NotifyToolCall[]
    signal: AbortSignal
    /** Optional owning Agent; the gateway validates its bindings against it. */
    agent?: unknown
  }): Promise<NotifyToolBatchResult>
}

/** Options of the tool-backed transport (implementation A). */
export interface ToolNotifyTransportOptions {
  /**
   * The Host's tool registry (`ctx.tools`). Absent means no gateway is
   * available; sends then report `transport-unavailable` and warn.
   */
  tools?: NotifyToolExecutor
  /**
   * Agent the tool call runs as, or a resolver that maps the target
   * conversation to the Session that owns it. The gateway uses this identity
   * for its own "bound conversation" check.
   */
  agent?: unknown | ((message: NotifyTransportMessage) => unknown | Promise<unknown>)
  /** Cancellation signal forwarded to the tool call; a live one by default. */
  signal?: AbortSignal
  /** Tool name; defaults to {@link FEISHU_SEND_TOOL_NAME}. */
  toolName?: string
  /** Injectable clock for the synthetic call id; defaults to `Date.now`. */
  now?: () => number
}

/** Process-local counter keeping synthetic tool-call ids unique. */
let callSequence = 0

/**
 * Implementation A: deliver through the Feishu gateway's tool.
 *
 * The class never throws. A missing tools service, a missing tool, a thrown
 * execution and a refused execution all return `delivered: false` with a
 * stable code and a readable detail. Logging is the sender's job: it is the
 * one place that knows the feature, event kind and target chat, so a failed
 * send logs one warning instead of one per layer.
 */
export class ToolNotifyTransport implements NotifyTransport {
  readonly name: string

  private readonly tools: NotifyToolExecutor | undefined
  private readonly agent: ToolNotifyTransportOptions['agent']
  private readonly signal: AbortSignal
  private readonly toolName: string
  private readonly now: () => number

  /**
   * @param options - tool registry, agent resolver, cancellation and tool name.
   */
  constructor(options: ToolNotifyTransportOptions = {}) {
    this.tools = options.tools
    this.agent = options.agent
    this.signal = options.signal ?? new AbortController().signal
    this.toolName = options.toolName ?? FEISHU_SEND_TOOL_NAME
    this.now = options.now ?? (() => Date.now())
    this.name = `tool:${this.toolName}`
  }

  /**
   * Deliver one message through the gateway tool.
   * @param message - chat/thread and rendered text.
   * @returns the delivery outcome; a failure is reported, never thrown.
   */
  async send(message: NotifyTransportMessage): Promise<NotifyTransportResult> {
    const invalid = validateNotifyTransportMessage(message)
    if (invalid !== undefined) {
      return { delivered: false, code: 'invalid-message', detail: invalid }
    }
    if (this.tools === undefined) {
      return {
        delivered: false,
        code: 'transport-unavailable',
        detail: 'the Host has no tool executor (ctx.tools is absent), so no Feishu gateway is available',
      }
    }

    let agent: unknown
    try {
      agent = await this.resolveAgent(message)
    } catch {
      // The gateway validates the binding itself; without an agent it will
      // refuse, and the sender reports that one warning.
      agent = undefined
    }

    callSequence += 1
    const call: NotifyToolCall = {
      type: 'tool-call',
      id: `notification-${this.now()}-${callSequence}`,
      name: this.toolName,
      // The gateway accepts a chat id (`oc_…`) or a topic id (`omt_…`) as
      // `chat`; a thread-targeted notification therefore names the topic.
      arguments: JSON.stringify({ chat: message.threadId ?? message.chatId, text: message.text }),
    }
    let batch: NotifyToolBatchResult
    try {
      batch = await this.tools.execute({
        calls: [call],
        signal: this.signal,
        ...(agent === undefined ? {} : { agent }),
      })
    } catch (error) {
      const detail = errorText(error)
      const code = toolErrorCode(error) === 'UNKNOWN_TOOL' ? 'tool-unavailable' : 'tool-failed'
      return { delivered: false, code, detail }
    }

    const outcome = batch.results[0]?.result
    if (outcome === undefined) {
      return { delivered: false, code: 'tool-failed', detail: `tool ${this.toolName} returned no result` }
    }
    if (outcome.isError) {
      const detail = outcome.error?.message ?? 'the gateway reported an unspecified failure'
      const code = outcome.error?.info?.code === 'UNKNOWN_TOOL' ? 'tool-unavailable' : 'tool-failed'
      return { delivered: false, code, detail }
    }
    return { delivered: true }
  }

  private async resolveAgent(message: NotifyTransportMessage): Promise<unknown> {
    if (typeof this.agent === 'function') {
      return await (this.agent as (message: NotifyTransportMessage) => unknown | Promise<unknown>)(message)
    }
    return this.agent
  }
}

/**
 * Build implementation A over `ctx.tools`.
 * @param options - tool registry, agent resolver, cancellation and tool name.
 * @returns the transport; usable even when no gateway is installed.
 */
export function createToolNotifyTransport(options: ToolNotifyTransportOptions = {}): ToolNotifyTransport {
  return new ToolNotifyTransport(options)
}

/**
 * Validate the one message shape every transport accepts.
 * @param message - candidate message.
 * @returns a readable reason, or `undefined` when the message is usable.
 */
export function validateNotifyTransportMessage(message: NotifyTransportMessage): string | undefined {
  if (message === null || typeof message !== 'object') return 'the message must be an object'
  if (typeof message.chatId !== 'string' || message.chatId.trim() === '') return 'chatId must be non-empty'
  if (typeof message.text !== 'string' || message.text.trim() === '') return 'text must be non-empty'
  if (message.threadId !== undefined && (typeof message.threadId !== 'string' || message.threadId.trim() === '')) {
    return 'threadId must be non-empty when present'
  }
  return undefined
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function toolErrorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}
