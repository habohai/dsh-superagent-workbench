/**
 * Feishu bridge for DSH's human slash-command registry
 * (controller-feishu-channel/11).
 *
 * The bound controller p2p text arrives through the channel's inbound-text
 * extension point (05).  A line that DSH's own command syntax recognises is
 * handed to the DSH `commands` service exactly as a human client would send
 * it: the service (never a local name list) decides whether a command is
 * registered on the current controller Agent, appends the `command/run`
 * record with owner source `{ kind: 'user' }`, runs the handler and settles
 * its `command/done` result.  An unknown name or malformed line is not
 * admitted by the service and falls through to the channel's ordinary queue
 * prompt unchanged; the command text is never also injected as a human
 * message.
 *
 * The settled `success` / `error` text is replied to the exact Feishu message
 * that carried the command (the same text / rich-text split the channel uses
 * for a final answer, with its own idempotency-key namespace so a command
 * result and a model turn answer for one message cannot collide).  A success
 * without text sends nothing.
 *
 * A model turn a command starts (for example `/plan <message>` steering the
 * controller, or a producer that queues a follow-up) must keep the Feishu
 * origin so tickets 08 / 10 bridge that turn's native questions and
 * approvals.  The bridge marks the next turn of the controller Session with
 * `superagentControllerFeishu.markFeishuTurn` before running the command and
 * leaves the mark only when the command really opened a turn; a command that
 * opened no turn (or a name the registry did not admit) has its unused mark
 * cleared again, so a later DSH-origin turn is not misattributed.  While a
 * Feishu-originated turn is already open the bridge does not add a new mark:
 * that turn already owns the origin and a command that steers it stays part
 * of it.
 *
 * Only the channel's validated bound-p2p inbound text reaches this module;
 * the binding is read fresh once more here, as the other Feishu bridges do,
 * so an unbind / rebind applies at once.  No tool is registered and no
 * permanent command button exists: commands are typed text only.
 */

import { createHash } from 'node:crypto'
import { parseCommand } from '@deepseek-ai/dsh-commands'
import {
  controllerFeishuReplyFormat,
  splitControllerFeishuReply,
} from './controller-feishu-channel.js'
import type {
  ControllerFeishuInboundText,
  ControllerFeishuInboundTextHandler,
  ControllerFeishuReplyPart,
  ControllerFeishuReplySender,
  ControllerFeishuTurnMark,
} from './controller-feishu-channel.js'
import type { ControllerFeishuBinding } from './controller-feishu-binding.js'

/** Prefix of the Feishu idempotency key of a command-result reply part. */
export const CONTROLLER_FEISHU_COMMAND_REPLY_KEY_PREFIX = 'sa-fc'

/**
 * Stable idempotency key for one part of one command-result reply.
 *
 * Its own namespace (not the final-answer `sa-fr-` key) is important: a
 * command may start a model turn whose final answer is replied to the very
 * same Feishu message.  Both texts must be delivered.  Derived only from the
 * triggering message id and the part index, so a retry of one part reuses the
 * key while two parts cannot collide.  Always at most 50 characters.
 * @param messageId - the triggering Feishu message id.
 * @param partIndex - zero-based part index.
 */
export function controllerFeishuCommandReplyIdempotencyKey(messageId: string, partIndex: number): string {
  const digest = createHash('sha256')
    .update(`controller-feishu-command-reply\u0000${messageId}\u0000${partIndex}`)
    .digest('hex')
  return `${CONTROLLER_FEISHU_COMMAND_REPLY_KEY_PREFIX}-${digest.slice(0, 40)}`
}

/** One settled result of a DSH commands-service execution. */
export interface ControllerFeishuCommandResult {
  /** The registry result kind (`success` / `error`). */
  readonly kind: 'success' | 'error'
  /** The UI text to reply; a success without text sends no extra message. */
  readonly text?: string
}

/** The structural subset of the DSH `CommandExecution` this bridge reads. */
export interface ControllerFeishuCommandExecution {
  /** Lifecycle pairing id of the admitted command run. */
  readonly commandId: string
  readonly result: ControllerFeishuCommandResult
}

/** One candidate command line and the exact Session it must run in. */
export interface ControllerFeishuCommandRequest {
  readonly sessionId: string
  readonly line: string
  readonly signal: AbortSignal
}

/**
 * Run one candidate line through the DSH commands service for the exact
 * controller Agent.
 *
 * Resolves `undefined` when the service does not admit the line (invalid
 * syntax or an unknown name) — the caller must let it fall through to the
 * ordinary prompt.  A thrown error is an execution failure and is replied as
 * the command's error text.
 */
export type ControllerFeishuCommandExecutor = (
  request: ControllerFeishuCommandRequest,
) =>
  | Promise<ControllerFeishuCommandExecution | undefined>
  | ControllerFeishuCommandExecution
  | undefined

/** The origin fields the bridge reads back from the channel. */
export interface ControllerFeishuCommandTurnOrigin {
  readonly messageId: string
}

/**
 * Structural subset of the `superagentControllerFeishu` turn-origin face the
 * bridge uses to mark / verify / clear the turn a command starts.
 */
export interface ControllerFeishuCommandChannel {
  markFeishuTurn(sessionId: string, mark: ControllerFeishuTurnMark): void
  isFeishuTurn(sessionId: string): boolean
  feishuTurnOrigin(sessionId: string): ControllerFeishuCommandTurnOrigin | undefined
  lastFeishuTurnOrigin(sessionId: string): ControllerFeishuCommandTurnOrigin | undefined
  clearFeishuTurn(sessionId: string): void
}

/** Dependencies of the controller Feishu human-command bridge. */
export interface ControllerFeishuCommandsDeps {
  /** DSH commands service seam (resolves the exact controller Agent). */
  execute: ControllerFeishuCommandExecutor
  /** The existing reply sender (`lark-cli im +messages-reply` by default). */
  reply: ControllerFeishuReplySender
  /** The channel's turn-origin face. */
  channel: ControllerFeishuCommandChannel
  /**
   * Current controller binding, read fresh at command time.  The channel has
   * already gated the message; this second check keeps the bridge itself
   * strictly p2p-only.  Defaults to treating the channel's validated input as
   * bound when omitted.
   */
  binding?: () => Promise<ControllerFeishuBinding | undefined> | ControllerFeishuBinding | undefined
  now?: () => number
  warn?: (message: string) => void
}

/** The controller Feishu human-command bridge. */
export interface ControllerFeishuCommandBridge {
  /**
   * Offer one validated inbound text to the human-command bridge.
   *
   * `true` means the text was a registered command that the registry ran (no
   * ordinary prompt may be injected); `false` / no return means it was not a
   * command and belongs to the channel's ordinary queue prompt.
   */
  handleInboundText: ControllerFeishuInboundTextHandler
}

/**
 * Build the controller Feishu human-command bridge.
 * @param deps - the commands seam, reply sender, channel turn-origin face and binding.
 * @returns the inbound-text handler the channel registers.
 */
export function createControllerFeishuCommandBridge(
  deps: ControllerFeishuCommandsDeps,
): ControllerFeishuCommandBridge {
  const warn = (message: string): void => {
    try {
      deps.warn?.(message)
    } catch {
      // A broken logger must never break the inbound text path.
    }
  }

  /** True when the marked command actually opened a controller turn. */
  function openedBy(inbound: ControllerFeishuInboundText): boolean {
    if (deps.channel.feishuTurnOrigin(inbound.sessionId)?.messageId === inbound.messageId) return true
    return deps.channel.lastFeishuTurnOrigin(inbound.sessionId)?.messageId === inbound.messageId
  }

  /**
   * Drop a next-turn mark no command turn consumed.
   *
   * Cleared only when the mark is still pending: the channel's origin query
   * already names this message once a mark was used (open or just finished),
   * and an open Feishu turn must never be cleared.  The previous finished
   * Feishu origin is the only state this also forgets, which no live bridge
   * reads (they gate on `isFeishuTurn`).
   */
  function releaseUnusedMark(inbound: ControllerFeishuInboundText, marked: boolean): void {
    if (!marked || openedBy(inbound)) return
    try {
      if (deps.channel.isFeishuTurn(inbound.sessionId)) return
      deps.channel.clearFeishuTurn(inbound.sessionId)
    } catch (error) {
      warn(
        `superagent-workbench: clearing the unused Feishu command turn mark of Session `
          + `${inbound.sessionId} failed: ${errorText(error)}`,
      )
    }
  }

  /** Reply one command text to the exact triggering Feishu message. */
  async function replyText(inbound: ControllerFeishuInboundText, text: string): Promise<void> {
    let parts: string[]
    try {
      parts = splitControllerFeishuReply(text)
    } catch (error) {
      warn(
        `superagent-workbench: splitting the command result for Feishu message ${inbound.messageId} failed: `
          + errorText(error),
      )
      return
    }
    for (let index = 0; index < parts.length; index += 1) {
      const partText = parts[index] as string
      const part: ControllerFeishuReplyPart = {
        chatId: inbound.chatId,
        messageId: inbound.messageId,
        sessionId: inbound.sessionId,
        text: partText,
        partIndex: index,
        partCount: parts.length,
        format: controllerFeishuReplyFormat(partText),
        idempotencyKey: controllerFeishuCommandReplyIdempotencyKey(inbound.messageId, index),
      }
      try {
        await deps.reply(part)
      } catch (error) {
        const remaining = parts.length - index - 1
        warn(
          `superagent-workbench: sending the command result to Feishu message ${inbound.messageId} `
            + `(part ${index + 1}/${parts.length}) failed: ${errorText(error)}`
            + (remaining > 0 ? `; the remaining ${remaining} part(s) of this result were not sent.` : ''),
        )
        return
      }
    }
  }

  async function handleInboundText(inbound: ControllerFeishuInboundText): Promise<boolean> {
    if (inbound === null || typeof inbound !== 'object') return false
    const chatId = typeof inbound.chatId === 'string' ? inbound.chatId.trim() : ''
    const sessionId = typeof inbound.sessionId === 'string' ? inbound.sessionId.trim() : ''
    const messageId = typeof inbound.messageId === 'string' ? inbound.messageId.trim() : ''
    const text = typeof inbound.text === 'string' ? inbound.text.trim() : ''
    if (chatId === '' || sessionId === '' || messageId === '' || text === '') return false
    // DSH's own parser: only a syntactically valid slash line is a candidate;
    // every ordinary message returns before touching the commands service.
    if (parseCommand(text) === undefined) return false

    // The channel already checked the binding; read it fresh again so a
    // rebind / unbind between the two checks still settles correctly.
    if (deps.binding !== undefined) {
      let binding: ControllerFeishuBinding | undefined
      try {
        binding = await deps.binding()
      } catch (error) {
        warn(`superagent-workbench: reading the controller Feishu binding for a command failed: ${errorText(error)}`)
        return false
      }
      if (binding === undefined || binding.kind !== 'p2p' || binding.conversation.chatId !== chatId) return false
    }

    // An already-open Feishu turn owns the origin; a command that steers it
    // belongs to that turn, so a fresh next-turn mark would only go stale.
    const marked = !deps.channel.isFeishuTurn(sessionId)
    if (marked) {
      deps.channel.markFeishuTurn(sessionId, {
        chatId,
        messageId,
        messageType: inbound.messageType === 'post' ? 'post' : 'text',
        ...(inbound.senderId === undefined ? {} : { senderId: inbound.senderId }),
        receivedAt: typeof inbound.receivedAt === 'string' && inbound.receivedAt !== ''
          ? inbound.receivedAt
          : new Date(deps.now?.() ?? Date.now()).toISOString(),
        text,
      })
    }

    let execution: ControllerFeishuCommandExecution | undefined
    try {
      execution = await deps.execute({ sessionId, line: text, signal: new AbortController().signal })
    } catch (error) {
      releaseUnusedMark(inbound, marked)
      await replyText(inbound, commandFailureText(error, text))
      return true
    }

    if (execution === undefined) {
      // Invalid syntax or a name the registry does not know: nothing ran, so
      // drop the mark and let the channel inject the text as an ordinary prompt.
      releaseUnusedMark(inbound, marked)
      return false
    }

    releaseUnusedMark(inbound, marked)
    const resultText = typeof execution.result.text === 'string' ? execution.result.text.trim() : ''
    // A success may carry no text; never send an extra "done" message for it.
    if (resultText !== '') await replyText(inbound, resultText)
    return true
  }

  return { handleInboundText }
}

/** Readable error text for a throwing commands service / registry call. */
function commandFailureText(error: unknown, line: string): string {
  const text = errorText(error).trim()
  return text === '' ? `The command ${line.split(/\s/u, 1)[0] ?? '/'} failed.` : text
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
