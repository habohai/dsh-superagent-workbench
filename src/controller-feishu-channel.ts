/**
 * Feishu private-chat inbound channel for the Portfolio Controller
 * (controller-feishu-channel/05, 06, 07).
 *
 * The Workbench owns one persistent `lark-cli event consume
 * im.message.receive_v1 --as bot` subprocess, separate from (and never a
 * replacement for) the existing `card.action.trigger` consumer.  It is only
 * started when the dedicated-bot `notify.larkCli.profile` is configured and
 * ticket 01 has a usable controller p2p binding on disk.  The binding is read
 * fresh for every inbound event: a rebind takes effect immediately, an unbind
 * makes every inbound event ignored, and the consumer is never restarted for
 * a binding change.
 *
 * Only messages of the current bound owner p2p chat, sent by a human, are
 * accepted: `text` / `post`, and (ticket 07) `image` / `file` plus posts
 * carrying image / file markers.  A text-less attachment message is still
 * accepted; its resources are downloaded through lark-cli
 * `im +messages-resources-download --as bot`, staged through the Host
 * `fileUploads` service and queued as native image / file content blocks of
 * that same human message.  Group / other chats, bot messages, unsupported
 * message types and empty text are ignored.  Every accepted Feishu
 * `message_id` is claimed in a durable dedupe ledger before it is injected, so
 * a redelivered event - even across a Host restart - can never inject a
 * second prompt.  Inbound events are handled strictly in arrival order (the
 * consumer serializes its NDJSON lines) and injected with
 * `sessionController.prompt` in `queue` mode, so a running answer is never
 * interrupted.
 *
 * The Host publishes this channel as the `superagentControllerFeishu` service.
 * It exposes the current binding, consumer readiness, Feishu turn-origin
 * query / marking, the reply path and the inbound-text extension point later
 * tickets use:
 *
 *   - 06 folds the final assistant text of each Feishu-originated turn and
 *     sends it back to the exact Feishu message that triggered that turn
 *     (`lark-cli im +messages-reply`, text or rich-text post, split on the
 *     existing 3500-character habit); DSH-origin and internal turns are never
 *     mirrored;
 *   - 08 / 10 gate native-interaction bridging on `isFeishuTurn(sessionId)`;
 *   - 11 registers `registerInboundTextHandler(...)` to turn `/` commands
 *     into real DSH commands instead of a plain prompt, and calls
 *     `markFeishuTurn(sessionId, ...)` for the model turn a command starts;
 *   - 17 puts one randomly chosen "received / working on it" reaction on the
 *     human message of every accepted inbound event, immediately after its
 *     dedupe claim and without ever waiting for it; a failed or slow reaction
 *     is one warning and never delays the attachment / command / queue work.
 *
 * The channel never bridges native interactions itself and does not call
 * habo-assistant.
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import type { PromptContentPart } from '@deepseek-ai/dsh-api-session-controller'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { readControllerFeishuBinding } from './controller-feishu-binding.js'
import type { ControllerFeishuBinding, ControllerFeishuBindingStore } from './controller-feishu-binding.js'
import {
  ControllerFeishuAttachmentError,
  controllerFeishuAttachmentFailureCode,
  controllerFeishuAttachmentFailureIdempotencyKey,
  controllerFeishuAttachmentFailureText,
  controllerFeishuAttachmentHostFromSubprocess,
  controllerFeishuImageMediaType,
  controllerFeishuInboundAttachments,
  createControllerFeishuAttachmentDownloader,
  stripControllerFeishuAttachmentMarkers,
} from './controller-feishu-attachments.js'
import type {
  ControllerFeishuAttachmentDownloader,
  ControllerFeishuAttachmentHost,
  ControllerFeishuAttachmentSubprocessRuntime,
  ControllerFeishuInboundAttachment,
} from './controller-feishu-attachments.js'

/** Host service name of the controller Feishu inbound channel (`ctx.get`). */
export const CONTROLLER_FEISHU_SERVICE_NAME = 'superagentControllerFeishu'

/** The lark-cli EventKey this channel consumes (never `card.action.trigger`). */
export const CONTROLLER_FEISHU_INBOUND_EVENT_TYPE = 'im.message.receive_v1'

/**
 * stderr line lark-cli prints once the event-bus consumer is subscribed and
 * ready.  Readiness is set only after this exact marker was observed.
 */
export const CONTROLLER_FEISHU_INBOUND_CONSUMER_READY_MARKER = '[event] ready event_key=im.message.receive_v1'

/** File name of the durable Feishu message_id dedupe ledger. */
export const CONTROLLER_FEISHU_INBOUND_DEDUPE_FILE = 'controller-feishu-inbound.json'

/** Version of the persisted dedupe ledger. */
export const CONTROLLER_FEISHU_INBOUND_DEDUPE_VERSION = 1

/** Message types this ticket accepts; every other type is ignored. */
export const CONTROLLER_FEISHU_INBOUND_MESSAGE_TYPES = ['text', 'post', 'image', 'file'] as const

/** One accepted inbound message type. */
export type ControllerFeishuInboundMessageType = (typeof CONTROLLER_FEISHU_INBOUND_MESSAGE_TYPES)[number]

/** How many message_id records the dedupe ledger keeps (oldest dropped first). */
export const CONTROLLER_FEISHU_INBOUND_DEDUPE_LIMIT = 2_000

/** Absolute path of the durable Feishu inbound dedupe ledger. */
export function controllerFeishuInboundDedupePath(): string {
  return dshPath('data', 'dsh-superagent-workbench', CONTROLLER_FEISHU_INBOUND_DEDUPE_FILE)
}

/* -------------------------------------------------------------------------- */
/* Inbound event parsing                                                      */
/* -------------------------------------------------------------------------- */

/** A normalized `im.message.receive_v1` message. */
export interface ControllerFeishuInboundMessage {
  /** Feishu message id (`om_…`): the durable dedupe key. */
  messageId: string
  chatId: string
  /** `p2p` / `group`, when the event carried it. */
  chatType?: string
  messageType: string
  /** The human-readable text used for the prompt (flattened for `post`). */
  text: string
  /** Image / file resources this message carries (ticket 07), in content order. */
  attachments?: readonly ControllerFeishuInboundAttachment[]
  senderId?: string
  senderType?: string
  eventId?: string
  createTime?: string
  threadId?: string
  replyTo?: string
  rootId?: string
}

/** Result of parsing one `im.message.receive_v1` NDJSON line. */
export type ControllerFeishuInboundParseResult =
  | { ok: true; message: ControllerFeishuInboundMessage }
  | { ok: false; reason: string }

/**
 * Parse one inbound event line.  The lark-cli event bus emits a flat object
 * (`type: 'im.message.receive_v1'`, `message_id`, `chat_id`, pre-rendered
 * `content`, …); the raw Feishu V2 `{header, event}` envelope is accepted
 * too, in which case `message.content` is the JSON text and is flattened for
 * `text` / `post`.
 * @param raw - the parsed NDJSON payload.
 * @returns the normalized message or a readable reason it is not one.
 */
export function parseControllerFeishuInboundMessage(raw: unknown): ControllerFeishuInboundParseResult {
  if (!isRecord(raw)) return { ok: false, reason: 'the event payload is not a JSON object' }
  const header = isRecord(raw.header) ? raw.header : undefined
  const inner = isRecord(raw.event) ? raw.event : raw
  const eventType = firstString(inner.type) ?? firstString(header?.event_type) ?? firstString(header?.type)
  if (eventType !== CONTROLLER_FEISHU_INBOUND_EVENT_TYPE) {
    return { ok: false, reason: 'the event is not im.message.receive_v1' }
  }
  const message = isRecord(inner.message) ? inner.message : inner
  const sender = isRecord(inner.sender) ? inner.sender : undefined
  const messageId = firstString(message.message_id) ?? firstString(message.id) ?? firstString(inner.message_id)
  if (messageId === undefined) return { ok: false, reason: 'the message has no message_id' }
  const chatId = firstString(message.chat_id) ?? firstString(inner.chat_id)
  if (chatId === undefined) return { ok: false, reason: 'the message has no chat_id' }
  const messageType = firstString(message.message_type) ?? firstString(inner.message_type) ?? ''
  const chatType = firstString(message.chat_type) ?? firstString(inner.chat_type)
  const senderType = firstString(sender?.sender_type) ?? firstString(inner.sender_type)
  const senderId = firstString(inner.sender_id)
    ?? senderOpenId(sender?.sender_id)
    ?? firstString(sender?.sender_id)
    ?? firstString(message.sender_id)
  const eventId = firstString(inner.event_id) ?? firstString(header?.event_id) ?? firstString(raw.event_id)
  const createTime = firstString(inner.create_time) ?? firstString(message.create_time)
  const threadId = firstString(inner.thread_id) ?? firstString(message.thread_id)
  const replyTo = firstString(inner.reply_to) ?? firstString(message.reply_to)
  const rootId = firstString(inner.root_id) ?? firstString(message.root_id)
  const content = message.content ?? inner.content
  const attachments = controllerFeishuInboundAttachments(messageType, content)
  const rawText = renderedContentText(messageType, content)
  // The rendered post text carries `![Image](…)` / `<file …/>` placeholders.
  // They are replaced by native content blocks, so the human text stays clean.
  const text = attachments.length === 0 || rawText === ''
    ? rawText
    : stripControllerFeishuAttachmentMarkers(rawText)

  return {
    ok: true,
    message: {
      messageId,
      chatId,
      messageType,
      text,
      ...(attachments.length === 0 ? {} : { attachments }),
      ...(chatType === undefined ? {} : { chatType }),
      ...(senderId === undefined ? {} : { senderId }),
      ...(senderType === undefined ? {} : { senderType }),
      ...(eventId === undefined ? {} : { eventId }),
      ...(createTime === undefined ? {} : { createTime }),
      ...(threadId === undefined ? {} : { threadId }),
      ...(replyTo === undefined ? {} : { replyTo }),
      ...(rootId === undefined ? {} : { rootId }),
    },
  }
}

function senderOpenId(value: unknown): string | undefined {
  if (!isRecord(value)) return firstString(value)
  return firstString(value.open_id) ?? firstString(value.user_id) ?? firstString(value.union_id)
}

/**
 * Turn the `content` field of one message into plain text.
 *
 * The lark-cli event bus pre-renders `content` as human-readable text, so the
 * flat payload is used verbatim.  A raw Feishu V2 `message.content` is a JSON
 * string (`{"text":…}` for text, a localized post document for post); those
 * are flattened here.
 */
function renderedContentText(messageType: string, content: unknown): string {
  if (typeof content === 'string') {
    if (content.trim() === '') return ''
    if (messageType === 'text' || messageType === 'post') {
      const parsed = parseJsonObject(content)
      if (parsed !== undefined) {
        const structured = structuredText(messageType, parsed)
        if (structured !== undefined) return structured
      }
      return content
    }
    return ''
  }
  if (isRecord(content)) return structuredText(messageType, content) ?? ''
  return ''
}

function structuredText(messageType: string, value: Record<string, unknown>): string | undefined {
  if (messageType === 'text') {
    return typeof value.text === 'string' ? value.text : undefined
  }
  if (messageType === 'post') return postText(value)
  return undefined
}

/** Flatten a Feishu `post` document (with or without a locale wrapper) to text. */
function postText(value: Record<string, unknown>): string | undefined {
  let body = value
  for (const locale of ['zh_cn', 'en_us', 'ja_jp'] as const) {
    const localized = value[locale]
    if (isRecord(localized)) {
      body = localized
      break
    }
  }
  const lines: string[] = []
  if (Array.isArray(body.content)) {
    for (const paragraph of body.content) {
      if (!Array.isArray(paragraph)) continue
      const parts: string[] = []
      for (const element of paragraph) {
        if (!isRecord(element)) continue
        const tag = firstString(element.tag)
        if (tag === 'at') {
          const name = firstString(element.user_name) ?? firstString(element.name)
          if (name !== undefined) parts.push(`@${name}`)
        } else if (tag === 'img' || tag === 'media') {
          // Attachments are out of this ticket's scope; keep only the text.
        } else if (typeof element.text === 'string') {
          parts.push(element.text)
        }
      }
      lines.push(parts.join(''))
    }
  }
  const bodyText = lines.join('\n').trim()
  const title = typeof body.title === 'string' ? body.title.trim() : ''
  if (title !== '' && bodyText !== '') return `${title}\n${bodyText}`
  return title !== '' ? title : bodyText
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text) as unknown
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/* -------------------------------------------------------------------------- */
/* Durable message_id dedupe ledger                                            */
/* -------------------------------------------------------------------------- */

/** One dedupe ledger entry: a Feishu message that was accepted exactly once. */
export interface ControllerFeishuInboundRecord {
  messageId: string
  chatId: string
  messageType: string
  sessionId: string
  receivedAt: string
  /** `claimed` before the prompt/settle step, then the settled outcome. */
  state: 'claimed' | 'injected' | 'handled' | 'failed'
  requestId?: string
  senderId?: string
  error?: string
}

/** The persisted dedupe ledger. */
export interface ControllerFeishuInboundDedupeState {
  version: 1
  messages: Record<string, ControllerFeishuInboundRecord>
}

/**
 * Durable, atomic ledger of accepted Feishu `message_id`s.
 *
 * `claim` is the single admission gate: it reads the file, refuses an id that
 * is already present and otherwise writes the new record before the caller
 * may prompt the controller.  Writes are serialized and atomic (temp file +
 * rename), reads always go to disk, so the ledger survives restarts and
 * concurrent handlers cannot claim the same id twice.
 */
export class ControllerFeishuInboundDedupeStore {
  private tail: Promise<void> = Promise.resolve()

  /** @param file - absolute ledger path; defaults to the plugin data file. */
  constructor(private readonly file: string = controllerFeishuInboundDedupePath()) {}

  /** Absolute path this ledger reads and writes. */
  path(): string {
    return this.file
  }

  /** Read the ledger without creating the file. */
  async read(): Promise<ControllerFeishuInboundDedupeState> {
    await this.tail
    return this.readFromDisk()
  }

  /** Whether this message_id was already accepted (or claimed). */
  async has(messageId: string): Promise<boolean> {
    const state = await this.read()
    return state.messages[messageId] !== undefined
  }

  /**
   * Atomically claim one message_id before injecting its prompt.
   * @returns true when the record was new and is now persisted.
   */
  async claim(record: ControllerFeishuInboundRecord): Promise<boolean> {
    return this.enqueue(async () => {
      const state = await this.readFromDisk()
      if (state.messages[record.messageId] !== undefined) return false
      state.messages[record.messageId] = { ...record }
      this.prune(state)
      await this.writeState(state)
      return true
    })
  }

  /** Record the settled outcome of one previously claimed message_id. */
  async settle(
    messageId: string,
    patch: Partial<Pick<ControllerFeishuInboundRecord, 'state' | 'requestId' | 'error'>>,
  ): Promise<void> {
    return this.enqueue(async () => {
      const state = await this.readFromDisk()
      const existing = state.messages[messageId]
      if (existing === undefined) return
      state.messages[messageId] = { ...existing, ...patch }
      await this.writeState(state)
    })
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task, task)
    this.tail = next.then(() => undefined, () => undefined)
    return next
  }

  private prune(state: ControllerFeishuInboundDedupeState): void {
    const keys = Object.keys(state.messages)
    const excess = keys.length - CONTROLLER_FEISHU_INBOUND_DEDUPE_LIMIT
    if (excess <= 0) return
    for (const key of keys.slice(0, excess)) delete state.messages[key]
  }

  private async readFromDisk(): Promise<ControllerFeishuInboundDedupeState> {
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if (isEnoent(error)) return { version: CONTROLLER_FEISHU_INBOUND_DEDUPE_VERSION, messages: {} }
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      throw new Error(
        `superagent-workbench: the Feishu inbound dedupe ledger at ${this.file} is not valid JSON; `
          + 'refusing to admit any inbound message until it is repaired.',
      )
    }
    return validateControllerFeishuInboundDedupeState(parsed, this.file)
  }

  private async writeState(state: ControllerFeishuInboundDedupeState): Promise<void> {
    const target = this.file
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
}

/**
 * Validate one parsed dedupe ledger.
 * @throws Error with a readable message when the ledger cannot be trusted.
 */
export function validateControllerFeishuInboundDedupeState(
  value: unknown,
  file?: string,
): ControllerFeishuInboundDedupeState {
  const where = file === undefined ? '' : ` at ${file}`
  if (!isRecord(value)) {
    throw new Error(`superagent-workbench: the Feishu inbound dedupe ledger${where} is not a JSON object.`)
  }
  if (value.version !== CONTROLLER_FEISHU_INBOUND_DEDUPE_VERSION) {
    throw new Error(
      `superagent-workbench: the Feishu inbound dedupe ledger${where} has unsupported version ${String(value.version)}.`,
    )
  }
  if (!isRecord(value.messages)) {
    throw new Error(`superagent-workbench: the Feishu inbound dedupe ledger${where} has no messages map.`)
  }
  const messages: Record<string, ControllerFeishuInboundRecord> = {}
  for (const [key, entry] of Object.entries(value.messages)) {
    if (!isRecord(entry)) {
      throw new Error(`superagent-workbench: the Feishu inbound dedupe record ${key}${where} is not an object.`)
    }
    const messageId = firstString(entry.messageId)
    if (messageId === undefined || messageId !== key) {
      throw new Error(`superagent-workbench: the Feishu inbound dedupe record ${key}${where} has no matching messageId.`)
    }
    const state = entry.state
    if (state !== 'claimed' && state !== 'injected' && state !== 'handled' && state !== 'failed') {
      throw new Error(`superagent-workbench: the Feishu inbound dedupe record ${key}${where} has an unknown state.`)
    }
    messages[key] = {
      messageId,
      chatId: typeof entry.chatId === 'string' ? entry.chatId : '',
      messageType: typeof entry.messageType === 'string' ? entry.messageType : '',
      sessionId: typeof entry.sessionId === 'string' ? entry.sessionId : '',
      receivedAt: typeof entry.receivedAt === 'string' ? entry.receivedAt : '',
      state,
      ...(typeof entry.requestId === 'string' ? { requestId: entry.requestId } : {}),
      ...(typeof entry.senderId === 'string' ? { senderId: entry.senderId } : {}),
      ...(typeof entry.error === 'string' ? { error: entry.error } : {}),
    }
  }
  return { version: 1, messages }
}

/* -------------------------------------------------------------------------- */
/* Feishu turn-origin tracking                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Where one Feishu-originated controller turn came from.
 *
 * `requestId` is the client-minted `sessionController.prompt` identity; the
 * durable user message records it as `source.rpcId`, which is how the turn is
 * attributed even when several messages were queued (and therefore promoted
 * one turn later).
 */
export interface ControllerFeishuTurnOrigin {
  readonly sessionId: string
  readonly chatId: string
  readonly messageId: string
  readonly messageType: ControllerFeishuInboundMessageType
  readonly requestId?: string
  readonly senderId?: string
  readonly receivedAt: string
  /** Human text of the triggering message, for auditing / reply pairing. */
  readonly text?: string
}

/** A caller-provided Feishu mark (ticket 11: a command-triggered turn). */
export interface ControllerFeishuTurnMark {
  readonly chatId: string
  readonly messageId: string
  readonly messageType?: ControllerFeishuInboundMessageType
  readonly senderId?: string
  readonly receivedAt?: string
  readonly text?: string
  /** When present, attribute the future user message carrying this rpcId. */
  readonly requestId?: string
}

/** Structural session event shape observed by the origin tracker. */
export interface ControllerFeishuObservedSessionEvent {
  readonly type: string
  readonly data?: unknown
}

interface OpenTurn {
  open: boolean
  origin?: ControllerFeishuTurnOrigin
}

/**
 * In-memory Feishu turn-origin tracker.
 *
 * A prompt sent through `sessionController.prompt` carries its requestId into
 * the durable user message's `source.rpcId`; the tracker remembers the origin
 * per requestId (from the inbound handler) and attributes it to the turn whose
 * user message carries that rpcId.  Ticket 11 may also mark the next turn of
 * a session directly for a command-triggered model turn.
 *
 * The tracker observes the real `session/event` stream: `turn/start` opens a
 * turn, `user/message` attributes it and `turn/end` closes it.  The origin of
 * the just-finished turn stays readable through `originOf(sessionId)` until
 * the next turn starts (so a final-answer hook running at `turn/end` still
 * sees it), while `isFeishuTurn(sessionId)` is true only while that turn is
 * open.
 */
export class ControllerFeishuTurnOrigins {
  private readonly byRequest = new Map<string, ControllerFeishuTurnOrigin>()
  private readonly nextBySession = new Map<string, ControllerFeishuTurnOrigin>()
  private readonly current = new Map<string, OpenTurn>()
  private readonly last = new Map<string, ControllerFeishuTurnOrigin>()

  /** Remember an origin associated with one prompt requestId. */
  markPrompt(origin: ControllerFeishuTurnOrigin): void {
    const requestId = nonEmptyText(origin.requestId)
    if (requestId === undefined) return
    this.byRequest.set(requestId, origin)
  }

  /** Drop a pending prompt origin (the prompt was refused). */
  forgetPrompt(requestId: string): void {
    this.byRequest.delete(requestId)
  }

  /** Attribute the next turn of a session without a prompt rpcId (ticket 11). */
  markNextTurn(origin: ControllerFeishuTurnOrigin): void {
    this.nextBySession.set(origin.sessionId, origin)
  }

  /** Observe one real session event (`session/event`). */
  observe(sessionId: string, event: ControllerFeishuObservedSessionEvent): void {
    if (event.type === 'turn/start') {
      const next = this.nextBySession.get(sessionId)
      this.nextBySession.delete(sessionId)
      this.current.set(sessionId, next === undefined ? { open: true } : { open: true, origin: next })
      return
    }
    if (event.type === 'user/message') {
      const data = isRecord(event.data) ? event.data : undefined
      const source = data !== undefined && isRecord(data.source) ? data.source : undefined
      if (source === undefined || source.kind !== 'user') return
      const rpcId = nonEmptyText(source.rpcId)
      if (rpcId === undefined) return
      const origin = this.byRequest.get(rpcId)
      if (origin === undefined) return
      this.byRequest.delete(rpcId)
      const turn = this.current.get(sessionId) ?? { open: true }
      this.current.set(sessionId, { ...turn, origin })
      return
    }
    if (event.type === 'turn/end') {
      const turn = this.current.get(sessionId)
      if (turn === undefined) return
      if (turn.origin !== undefined) this.last.set(sessionId, turn.origin)
      this.current.set(sessionId, { ...turn, open: false })
    }
  }

  /** True only while the session's open turn was Feishu-originated. */
  isFeishuTurn(sessionId: string): boolean {
    const turn = this.current.get(sessionId)
    return turn !== undefined && turn.open && turn.origin !== undefined
  }

  /** The origin of the session's current (or latest finished) turn. */
  originOf(sessionId: string): ControllerFeishuTurnOrigin | undefined {
    return this.current.get(sessionId)?.origin
  }

  /** The origin of the most recently finished Feishu turn of the session. */
  lastOriginOf(sessionId: string): ControllerFeishuTurnOrigin | undefined {
    return this.last.get(sessionId)
  }

  /** Forget all origin state of one session. */
  clear(sessionId: string): void {
    this.current.delete(sessionId)
    this.last.delete(sessionId)
    this.nextBySession.delete(sessionId)
  }
}

/* -------------------------------------------------------------------------- */
/* Reply back to the triggering Feishu message                                 */
/* -------------------------------------------------------------------------- */

/**
 * Longest controller reply part, in characters.  This is habo-assistant's
 * long-standing `maxReplyChars` habit: a long answer is split on line
 * boundaries and posted as several Feishu messages instead of one over-long
 * message.
 */
export const CONTROLLER_FEISHU_REPLY_CHUNK_LIMIT = 3_500

/** Wall-clock limit of one `lark-cli im +messages-reply` invocation. */
export const CONTROLLER_FEISHU_REPLY_TIMEOUT_MS = 15_000

/** Bounded collected stdout / stderr per reply invocation. */
const CONTROLLER_FEISHU_REPLY_OUTPUT_MAX_BYTES = 64 * 1024

/** Longest failure detail kept on a reply error. */
const CONTROLLER_FEISHU_REPLY_DETAIL_LIMIT = 2_000

/** Grace period the subprocess service has to terminate a timed-out reply. */
const CONTROLLER_FEISHU_REPLY_TERMINATION_GRACE_MS = 2_000

/** The shape one reply part is sent with. */
export type ControllerFeishuReplyFormat = 'text' | 'post'

/** One part of a controller reply addressed to the triggering Feishu message. */
export interface ControllerFeishuReplyPart {
  readonly chatId: string
  readonly messageId: string
  readonly sessionId: string
  readonly text: string
  readonly partIndex: number
  readonly partCount: number
  readonly format: ControllerFeishuReplyFormat
  readonly idempotencyKey: string
}

/**
 * Sends one reply part.  A thrown error / rejected promise is turned into one
 * readable warning by the channel, and the following queued reply continues.
 */
export type ControllerFeishuReplySender = (
  part: ControllerFeishuReplyPart,
) => Promise<unknown> | unknown

/**
 * Split a controller answer on line boundaries for one Feishu message.
 *
 * This is the existing habo-assistant reply habit: trim the text, keep whole
 * lines together while they fit, and hard-split a single line longer than the
 * limit.  An empty answer yields no part.
 * @param text - final assistant text.
 * @param limit - characters per part; defaults to the 3500-character habit.
 * @returns the answer's parts in order.
 */
export function splitControllerFeishuReply(
  text: string,
  limit: number = CONTROLLER_FEISHU_REPLY_CHUNK_LIMIT,
): string[] {
  const normalized = typeof text === 'string' ? text.trim() : ''
  if (normalized === '') return []
  const maxChars = Number.isFinite(limit) && limit > 0
    ? Math.floor(limit)
    : CONTROLLER_FEISHU_REPLY_CHUNK_LIMIT
  if (normalized.length <= maxChars) return [normalized]
  const chunks: string[] = []
  let current = ''
  const flush = (): void => {
    if (current !== '') {
      chunks.push(current)
      current = ''
    }
  }
  for (const line of normalized.split('\n')) {
    if (line.length > maxChars) {
      flush()
      let rest = line
      while (rest.length > maxChars) {
        chunks.push(rest.slice(0, maxChars))
        rest = rest.slice(maxChars)
      }
      current = rest
      continue
    }
    if (current === '') {
      current = line
      continue
    }
    if (current.length + 1 + line.length <= maxChars) {
      current += `\n${line}`
      continue
    }
    flush()
    current = line
  }
  flush()
  return chunks
}

/**
 * Markdown markers habo-assistant recognises when routing a reply.  A plain
 * answer stays a plain `text` message (Feishu's cheapest transport); one with
 * Markdown becomes a rich-text `post`.
 */
const CONTROLLER_FEISHU_REPLY_MARKDOWN: readonly RegExp[] = [
  /\*\*[^*\n]+\*\*/u,
  /(?:^|[^*\w])\*[^*\n]+\*(?!\*)/u,
  /~~[^~\n]+~~/u,
  /`[^`\n]+`/u,
  /```/u,
  /^#{1,6}\s+\S/mu,
  /^\s*(?:[-*+]|\d+\.)\s+\S/mu,
  /^\s*>\s+\S/mu,
  /\[[^\]\n]+\]\([^)\n]+\)/u,
]

/** Route one reply part to plain `text` or a rich-text `post`. */
export function controllerFeishuReplyFormat(text: string): ControllerFeishuReplyFormat {
  return CONTROLLER_FEISHU_REPLY_MARKDOWN.some(pattern => pattern.test(text)) ? 'post' : 'text'
}

/**
 * Stable idempotency key for one part of the reply to one Feishu message.
 *
 * Derived only from the triggering message id and the part index, so a retry
 * of the same logical part reuses the key (Feishu deduplicates it) while two
 * different parts of the same answer cannot collide.  Always at most 50
 * characters (Feishu's limit).
 * @param messageId - the triggering Feishu message id.
 * @param partIndex - zero-based part index.
 */
export function controllerFeishuReplyIdempotencyKey(messageId: string, partIndex: number): string {
  const digest = createHash('sha256')
    .update(`controller-feishu-reply\u0000${messageId}\u0000${partIndex}`)
    .digest('hex')
  return `sa-fr-${digest.slice(0, 40)}`
}

/** Collected-output reader subset of the Host subprocess handle. */
export interface ControllerFeishuReplyOutputReader {
  readFrom(offset: number): { text: string }
}

/** One collected-output handle of a reply-subprocess invocation. */
export interface ControllerFeishuReplySubprocessHandle {
  readonly collected?: {
    readonly stdout?: ControllerFeishuReplyOutputReader
    readonly stderr?: ControllerFeishuReplyOutputReader
  }
  readonly done: Promise<{ exitCode: number | null; signal?: string | null }>
  terminate(): void
}

/** Structural subset of the Host subprocess service's collect-mode spawn. */
export interface ControllerFeishuReplySubprocessRuntime {
  spawn(spec: {
    argv: readonly string[]
    cwd: string
    stdio: {
      stdin: { readonly data: string }
      stdout: { readonly maxBytes: number }
      stderr: { readonly maxBytes: number }
    }
    graceMs: number
    signal?: AbortSignal
    env?: NodeJS.ProcessEnv
  }): ControllerFeishuReplySubprocessHandle
}

/** Options of the default `lark-cli im +messages-reply` reply sender. */
export interface ControllerFeishuReplySenderOptions {
  subprocess?: ControllerFeishuReplySubprocessRuntime
  command?: string
  profile?: string | (() => string)
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

/**
 * Build the default reply sender: one `lark-cli im +messages-reply` call per
 * part, `--as bot`, on the dedicated-bot profile.
 *
 * A Markdown part is sent with `--markdown -` (wrapped as a rich-text post by
 * lark-cli) and a plain part with `--text -`, matching habo-assistant's reply
 * presentation.  Every call carries the stable idempotency key of its part.
 * The sender throws a readable Error on a spawn failure, timeout or non-zero
 * exit; the channel catches it and warns.
 */
export function createControllerFeishuReplySender(
  options: ControllerFeishuReplySenderOptions = {},
): ControllerFeishuReplySender {
  const command = nonEmptyText(options.command) ?? 'lark-cli'
  const cwd = nonEmptyText(options.cwd) ?? process.cwd()
  const timeoutMs = positiveMs(options.timeoutMs, CONTROLLER_FEISHU_REPLY_TIMEOUT_MS)
  const profileValue = (): string => {
    try {
      const value = options.profile
      return typeof value === 'function' ? nonEmptyText(value()) ?? '' : nonEmptyText(value) ?? ''
    } catch {
      return ''
    }
  }

  return async (part: ControllerFeishuReplyPart): Promise<void> => {
    const subprocess = options.subprocess
    if (subprocess === undefined) {
      throw new Error(
        'the Host has no subprocess service (ctx.subprocess), so lark-cli im +messages-reply cannot be called',
      )
    }
    const profile = profileValue()
    const argv = [
      command,
      ...(profile === '' ? [] : ['--profile', profile]),
      'im',
      '+messages-reply',
      '--as',
      'bot',
      '--message-id',
      part.messageId,
      ...(part.format === 'post' ? ['--markdown', '-'] : ['--text', '-']),
      '--idempotency-key',
      part.idempotencyKey,
    ]
    const controller = new AbortController()
    let handle: ControllerFeishuReplySubprocessHandle
    try {
      handle = subprocess.spawn({
        argv,
        cwd,
        stdio: {
          stdin: { data: part.text },
          stdout: { maxBytes: CONTROLLER_FEISHU_REPLY_OUTPUT_MAX_BYTES },
          stderr: { maxBytes: CONTROLLER_FEISHU_REPLY_OUTPUT_MAX_BYTES },
        },
        graceMs: CONTROLLER_FEISHU_REPLY_TERMINATION_GRACE_MS,
        signal: controller.signal,
        ...(options.env === undefined ? {} : { env: options.env }),
      })
    } catch (error) {
      throw new Error(`lark-cli im +messages-reply could not start: ${errorText(error)}`)
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    try {
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true
          controller.abort()
          try {
            handle.terminate()
          } catch {
            // Termination is best effort; the abort signal already started it.
          }
          resolve('timeout')
        }, timeoutMs)
      })
      const completed = handle.done.then(outcome => ({ outcome }))
      const raced = await Promise.race([completed, timeout])
      if (raced === 'timeout' || timedOut) {
        throw new Error(`lark-cli im +messages-reply timed out after ${timeoutMs}ms`)
      }
      const outcome = raced.outcome
      if (outcome.exitCode === 0) return
      const stderr = readCollectedReplyOutput(handle, 'stderr').trim()
      const stdout = readCollectedReplyOutput(handle, 'stdout').trim()
      const detail = clipDetail([stderr, stdout].filter(text => text !== '').join('\n'))
      const exit = outcome.exitCode === null
        ? `signal ${outcome.signal ?? 'unknown'}`
        : `exit code ${outcome.exitCode}`
      throw new Error(
        `lark-cli im +messages-reply failed (${exit})${detail === '' ? '' : `: ${detail}`}`,
      )
    } catch (error) {
      if (timedOut) throw new Error(`lark-cli im +messages-reply timed out after ${timeoutMs}ms`)
      if (error instanceof Error && error.message.startsWith('lark-cli im +messages-reply')) throw error
      throw new Error(`lark-cli im +messages-reply failed: ${errorText(error)}`)
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}

function readCollectedReplyOutput(
  handle: ControllerFeishuReplySubprocessHandle,
  stream: 'stdout' | 'stderr',
): string {
  try {
    return handle.collected?.[stream]?.readFrom(0).text ?? ''
  } catch {
    return ''
  }
}

function clipDetail(text: string): string {
  return text.length <= CONTROLLER_FEISHU_REPLY_DETAIL_LIMIT
    ? text
    : `${text.slice(0, CONTROLLER_FEISHU_REPLY_DETAIL_LIMIT)}…`
}

/* -------------------------------------------------------------------------- */
/* Inbound reaction acknowledgement (ticket 17)                                */
/* -------------------------------------------------------------------------- */

/**
 * The hand-picked "received / working on it" reaction emoji set.
 *
 * One random member is put on an accepted human message as soon as its
 * `message_id` claim succeeded, so the acknowledgement does not look like a
 * fixed bot stamp.  Every member is a valid Feishu
 * `reaction_type.emoji_type` value.
 */
export const CONTROLLER_FEISHU_INBOUND_REACTION_EMOJIS = [
  'OnIt',
  'OK',
  'THUMBSUP',
  'CheckMark',
  'OneSecond',
  'Typing',
  'Get',
  'SMILE',
] as const

/** One accepted "received / working on it" reaction emoji. */
export type ControllerFeishuInboundReactionEmoji =
  (typeof CONTROLLER_FEISHU_INBOUND_REACTION_EMOJIS)[number]

/** Wall-clock limit of one `lark-cli im reactions create` invocation. */
export const CONTROLLER_FEISHU_REACTION_TIMEOUT_MS = 5_000

/** Bounded collected stdout / stderr per reaction invocation. */
const CONTROLLER_FEISHU_REACTION_OUTPUT_MAX_BYTES = 16 * 1024

/** Grace period the subprocess service has to terminate a timed-out reaction. */
const CONTROLLER_FEISHU_REACTION_TERMINATION_GRACE_MS = 2_000

/** Longest failure detail kept on a reaction error. */
const CONTROLLER_FEISHU_REACTION_DETAIL_LIMIT = 500

/**
 * Pick the reaction emoji of one acknowledgement.
 *
 * The default `Math.random` source makes the acknowledgement vary from message
 * to message; tests pass a deterministic source instead.
 * @param random - uniform `[0, 1)` source.
 * @returns one member of {@link CONTROLLER_FEISHU_INBOUND_REACTION_EMOJIS}.
 */
export function pickControllerFeishuInboundReactionEmoji(
  random: () => number = Math.random,
): ControllerFeishuInboundReactionEmoji {
  const value = random()
  const safe = Number.isFinite(value) ? Math.min(Math.max(value, 0), 0.999_999_999) : 0
  const index = Math.floor(safe * CONTROLLER_FEISHU_INBOUND_REACTION_EMOJIS.length)
  return CONTROLLER_FEISHU_INBOUND_REACTION_EMOJIS[index] as ControllerFeishuInboundReactionEmoji
}

/** One reaction acknowledgement addressed to an accepted inbound message. */
export interface ControllerFeishuReactionRequest {
  /** The human message the reaction is put on. */
  readonly messageId: string
  /** The bound p2p chat that message belongs to. */
  readonly chatId: string
  /** The randomly picked member of the acknowledgement set. */
  readonly emojiType: ControllerFeishuInboundReactionEmoji
}

/**
 * Puts one reaction acknowledgement on one human message.  A thrown error /
 * rejected promise is turned into one readable warning by the channel; the
 * message itself keeps flowing either way.
 */
export type ControllerFeishuReactionSender = (
  request: ControllerFeishuReactionRequest,
) => Promise<unknown> | unknown

/** Structural subset of the Host subprocess service's collect-mode spawn. */
export type ControllerFeishuReactionSubprocessRuntime = ControllerFeishuReplySubprocessRuntime

/** One collected-output handle of a reaction-subprocess invocation. */
export type ControllerFeishuReactionSubprocessHandle = ControllerFeishuReplySubprocessHandle

/** Options of the default `lark-cli im reactions create` reaction sender. */
export interface ControllerFeishuReactionSenderOptions {
  subprocess?: ControllerFeishuReactionSubprocessRuntime
  command?: string
  profile?: string | (() => string)
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

/**
 * Build the default reaction sender: one
 * `lark-cli im reactions create --as bot --message-id <id> --data
 * '{"reaction_type":{"emoji_type":"…"}}'` call on the dedicated-bot profile.
 *
 * It only adds a reaction to the human message: no chat message is sent, and
 * the original message is never edited or recalled.  The sender throws a
 * readable Error on a spawn failure, timeout or non-zero exit; the channel
 * catches it and logs one warning, because the acknowledgement is best effort.
 */
export function createControllerFeishuReactionSender(
  options: ControllerFeishuReactionSenderOptions = {},
): ControllerFeishuReactionSender {
  const command = nonEmptyText(options.command) ?? 'lark-cli'
  const cwd = nonEmptyText(options.cwd) ?? process.cwd()
  const timeoutMs = positiveMs(options.timeoutMs, CONTROLLER_FEISHU_REACTION_TIMEOUT_MS)
  const profileValue = (): string => {
    try {
      const value = options.profile
      return typeof value === 'function' ? nonEmptyText(value()) ?? '' : nonEmptyText(value) ?? ''
    } catch {
      return ''
    }
  }

  return async (request: ControllerFeishuReactionRequest): Promise<void> => {
    const subprocess = options.subprocess
    if (subprocess === undefined) {
      throw new Error(
        'the Host has no subprocess service (ctx.subprocess), so lark-cli im reactions create cannot be called',
      )
    }
    const profile = profileValue()
    const argv = [
      command,
      ...(profile === '' ? [] : ['--profile', profile]),
      'im',
      'reactions',
      'create',
      '--as',
      'bot',
      '--message-id',
      request.messageId,
      '--data',
      JSON.stringify({ reaction_type: { emoji_type: request.emojiType } }),
    ]
    const controller = new AbortController()
    let handle: ControllerFeishuReactionSubprocessHandle
    try {
      handle = subprocess.spawn({
        argv,
        cwd,
        stdio: {
          stdin: { data: '' },
          stdout: { maxBytes: CONTROLLER_FEISHU_REACTION_OUTPUT_MAX_BYTES },
          stderr: { maxBytes: CONTROLLER_FEISHU_REACTION_OUTPUT_MAX_BYTES },
        },
        graceMs: CONTROLLER_FEISHU_REACTION_TERMINATION_GRACE_MS,
        signal: controller.signal,
        ...(options.env === undefined ? {} : { env: options.env }),
      })
    } catch (error) {
      throw new Error(`lark-cli im reactions create could not start: ${errorText(error)}`)
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    try {
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true
          controller.abort()
          try {
            handle.terminate()
          } catch {
            // Termination is best effort; the abort signal already started it.
          }
          resolve('timeout')
        }, timeoutMs)
      })
      const completed = handle.done.then(outcome => ({ outcome }))
      const raced = await Promise.race([completed, timeout])
      if (raced === 'timeout' || timedOut) {
        throw new Error(`lark-cli im reactions create timed out after ${timeoutMs}ms`)
      }
      const outcome = raced.outcome
      if (outcome.exitCode === 0) return
      const stderr = readCollectedReplyOutput(handle, 'stderr').trim()
      const stdout = readCollectedReplyOutput(handle, 'stdout').trim()
      const detail = clipReactionDetail([stderr, stdout].filter(text => text !== '').join('\n'))
      const exit = outcome.exitCode === null
        ? `signal ${outcome.signal ?? 'unknown'}`
        : `exit code ${outcome.exitCode}`
      throw new Error(
        `lark-cli im reactions create failed (${exit})${detail === '' ? '' : `: ${detail}`}`,
      )
    } catch (error) {
      if (timedOut) throw new Error(`lark-cli im reactions create timed out after ${timeoutMs}ms`)
      if (error instanceof Error && error.message.startsWith('lark-cli im reactions create')) throw error
      throw new Error(`lark-cli im reactions create failed: ${errorText(error)}`)
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}

function clipReactionDetail(text: string): string {
  return text.length <= CONTROLLER_FEISHU_REACTION_DETAIL_LIMIT
    ? text
    : `${text.slice(0, CONTROLLER_FEISHU_REACTION_DETAIL_LIMIT)}…`
}

/**
 * Folds the final assistant text of the session's open turn from its real
 * `session/event` stream.
 *
 * It applies the same selection rule as DSH's canonical `AssistantOutputFold`:
 * the text blocks of the last non-empty `assistant/message` win, and only when
 * no such message exists does the accumulated text of the embedded stream
 * serve as the fallback.  Reasoning and tool-call blocks are never included.
 * A `turn/start` discards the previous turn's fold; `take` consumes the folded
 * text at `turn/end` together with its Feishu origin.
 */
export class ControllerFeishuAssistantAnswers {
  private readonly turns = new Map<string, { answer?: string; partial: string }>()

  /** Observe one real session event. */
  observe(sessionId: string, event: ControllerFeishuObservedSessionEvent): void {
    if (event.type === 'turn/start') {
      this.turns.set(sessionId, { partial: '' })
      return
    }
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return
    const data = isRecord(event.data) ? event.data : undefined
    if (data === undefined) return
    const state = this.turns.get(sessionId) ?? { partial: '' }
    if (event.type === 'assistant/message') {
      const message = isRecord(data.message) ? data.message : undefined
      const content = Array.isArray(message?.content) ? message.content : []
      if (content.length > 0) {
        state.answer = assistantTextOfContent(content)
        state.partial = ''
      }
    }
    const streamed = assistantTextOfStream(data.stream)
    if (streamed !== '') state.partial += streamed
    this.turns.set(sessionId, state)
  }

  /** The folded, trimmed final text of a just-ended turn; consumes the fold. */
  take(sessionId: string): string | undefined {
    const state = this.turns.get(sessionId)
    this.turns.delete(sessionId)
    if (state === undefined) return undefined
    const text = (state.answer ?? state.partial).trim()
    return text === '' ? undefined : text
  }

  /** Forget the fold state of one session. */
  clear(sessionId: string): void {
    this.turns.delete(sessionId)
  }
}

function assistantTextOfContent(content: readonly unknown[]): string {
  let text = ''
  for (const block of content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') text += block.text
  }
  return text
}

function assistantTextOfStream(stream: unknown): string {
  if (!Array.isArray(stream)) return ''
  let text = ''
  for (const record of stream) {
    if (!isRecord(record)) continue
    if (record.type === 'text-chunks' && Array.isArray(record.texts)) {
      for (const piece of record.texts) {
        if (typeof piece === 'string') text += piece
      }
    } else if (
      record.type === 'chunk'
      && isRecord(record.chunk)
      && record.chunk.type === 'text-delta'
      && typeof record.chunk.text === 'string'
    ) {
      text += record.chunk.text
    }
  }
  return text
}

/* -------------------------------------------------------------------------- */
/* Inbound text extension point                                                */
/* -------------------------------------------------------------------------- */

/** One validated inbound text handed to the ticket 11 extension point. */
export interface ControllerFeishuInboundText {
  readonly chatId: string
  readonly messageId: string
  readonly text: string
  readonly messageType: 'text' | 'post'
  readonly sessionId: string
  readonly receivedAt: string
  readonly senderId?: string
  readonly eventId?: string
  readonly threadId?: string
}

/**
 * Inbound text handler registered by ticket 11 (human `/` command bridge).
 * Return `true` when the handler took ownership of the message (no ordinary
 * prompt is injected); `false` / `undefined` falls through to the queue
 * prompt.  A throwing handler is logged and falls through.
 */
export type ControllerFeishuInboundTextHandler = (
  inbound: ControllerFeishuInboundText,
) => boolean | void | Promise<boolean | void>

/**
 * The queue-mode prompt request the channel submits.
 *
 * `content` is DSH's own prompt content vocabulary: a text block, an encoded
 * image upload, or a `file` upload receipt staged through the Host
 * `fileUploads` service.  `sessionController.prompt` admits the receipt into
 * a native image / file content block of the one human message.
 */
export interface ControllerFeishuPromptRequest {
  readonly requestId: string
  readonly sessionId: string
  readonly mode: 'queue'
  readonly content: readonly PromptContentPart[]
}

/** `sessionController.prompt` seam (the Host brands the ids at its seam). */
export type ControllerFeishuPrompt = (
  request: ControllerFeishuPromptRequest,
  signal: AbortSignal,
) => Promise<unknown>

/** What one inbound event did, for logs and tests. */
export type ControllerFeishuInboundOutcome =
  | {
    outcome: 'injected'
    messageId: string
    chatId: string
    sessionId: string
    requestId: string
  }
  | { outcome: 'handled'; messageId: string; chatId: string; sessionId: string }
  | { outcome: 'ignored'; reason: string; messageId?: string; chatId?: string }
  | { outcome: 'failed'; reason: string; messageId?: string; chatId?: string }

/* -------------------------------------------------------------------------- */
/* Persistent event consume subprocess                                         */
/* -------------------------------------------------------------------------- */

/** One stdout/stderr-capable handle from `ctx.subprocess.spawn`. */
export interface ControllerFeishuConsumerSubprocessHandle {
  readonly stdout?: Readable | null
  readonly stderr?: Readable | null
  readonly stdin?: Writable | null
  readonly done: Promise<{ exitCode: number | null; signal?: string | null }>
  terminate(): void
}

/** Structural subset of `ctx.subprocess` the persistent consumer needs. */
export interface ControllerFeishuConsumerSubprocessRuntime {
  spawn(spec: {
    argv: readonly string[]
    cwd: string
    stdio: { stdin: 'pipe'; stdout: 'pipe'; stderr: 'pipe' }
    graceMs: number
    signal?: AbortSignal
    env?: NodeJS.ProcessEnv
  }): ControllerFeishuConsumerSubprocessHandle
}

/** Dependencies of the persistent `im.message.receive_v1` consumer. */
export interface ControllerFeishuMessageConsumerDeps {
  subprocess: ControllerFeishuConsumerSubprocessRuntime
  handler: { handleEvent(raw: unknown): Promise<unknown> }
  command?: string
  profile?: string
  cwd?: string
  env?: NodeJS.ProcessEnv
  reconnectBaseMs?: number
  reconnectMaxMs?: number
  warn?: (message: string, detail?: unknown) => void
}

/** Observable state of the message consumer (tests and diagnostics). */
export interface ControllerFeishuConsumerState {
  started: boolean
  stopped: boolean
  ready: boolean
  fatal: boolean
  attempts: number
  /** The last child exit / spawn failure reason, when one occurred. */
  lastError?: string
}

const CONSUMER_TERMINATION_GRACE_MS = 2_000
const DEFAULT_RECONNECT_BASE_MS = 400
const DEFAULT_RECONNECT_MAX_MS = 30_000
const MAX_RECONNECT_EXPONENT = 8

/**
 * The persistent `lark-cli event consume im.message.receive_v1 --as bot`
 * consumer.
 *
 * Readiness is set only after the ready marker arrived on stderr.  Every
 * stdout NDJSON line is handed to the inbound handler in arrival order (the
 * queue is serialized so two messages cannot overtake each other).  On exit it
 * reconnects with exponential backoff unless stopped or a fatal
 * "not subscribed / app has no published version" message was seen.
 *
 * This class only owns this EventKey; it never touches the
 * `card.action.trigger` consumer.
 */
export class ControllerFeishuMessageConsumer {
  private readonly subprocess: ControllerFeishuConsumerSubprocessRuntime
  private readonly handler: { handleEvent(raw: unknown): Promise<unknown> }
  private readonly command: string
  private readonly profile: string
  private readonly cwd: string
  private readonly env: NodeJS.ProcessEnv | undefined
  private readonly reconnectBaseMs: number
  private readonly reconnectMaxMs: number
  private readonly warn: (message: string, detail?: unknown) => void

  private started = false
  private stopped = false
  private ready = false
  private fatal = false
  private attempts = 0
  private lastError: string | undefined
  private handle: ControllerFeishuConsumerSubprocessHandle | undefined
  private attemptAbort: AbortController | undefined
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private queue: Promise<void> = Promise.resolve()

  /** @param deps - subprocess seam, handler and reconnect settings. */
  constructor(deps: ControllerFeishuMessageConsumerDeps) {
    this.subprocess = deps.subprocess
    this.handler = deps.handler
    this.command = typeof deps.command === 'string' && deps.command.trim() !== ''
      ? deps.command.trim()
      : 'lark-cli'
    this.profile = typeof deps.profile === 'string' ? deps.profile.trim() : ''
    this.cwd = deps.cwd ?? process.cwd()
    this.env = deps.env
    this.reconnectBaseMs = positiveMs(deps.reconnectBaseMs, DEFAULT_RECONNECT_BASE_MS)
    this.reconnectMaxMs = positiveMs(deps.reconnectMaxMs, DEFAULT_RECONNECT_MAX_MS)
    this.warn = deps.warn ?? (() => undefined)
  }

  /** Start the first consume attempt (idempotent). */
  start(): void {
    if (this.started || this.stopped) return
    this.started = true
    this.launch()
  }

  /** Stop the child and cancel any pending reconnect; never throws. */
  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.ready = false
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
    const handle = this.handle
    this.handle = undefined
    try {
      this.attemptAbort?.abort()
    } catch {
      // The provider also terminates when the abort listener runs.
    }
    this.attemptAbort = undefined
    try {
      handle?.stdin?.end()
    } catch {
      // Best effort: terminate() below still asks the provider to stop it.
    }
    try {
      handle?.terminate()
    } catch {
      // The child may already be gone.
    }
  }

  /** True only after the current child printed its ready marker. */
  isReady(): boolean {
    return this.ready
  }

  state(): ControllerFeishuConsumerState {
    return {
      started: this.started,
      stopped: this.stopped,
      ready: this.ready,
      fatal: this.fatal,
      attempts: this.attempts,
      ...(this.lastError === undefined ? {} : { lastError: this.lastError }),
    }
  }

  private commandArgs(): string[] {
    return [
      this.command,
      ...(this.profile === '' ? [] : ['--profile', this.profile]),
      'event',
      'consume',
      CONTROLLER_FEISHU_INBOUND_EVENT_TYPE,
      '--as',
      'bot',
    ]
  }

  private launch(): void {
    if (this.stopped || this.fatal) return
    this.ready = false
    const abort = new AbortController()
    this.attemptAbort = abort
    let handle: ControllerFeishuConsumerSubprocessHandle
    try {
      handle = this.subprocess.spawn({
        argv: this.commandArgs(),
        cwd: this.cwd,
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
        graceMs: CONSUMER_TERMINATION_GRACE_MS,
        signal: abort.signal,
        ...(this.env === undefined ? {} : { env: this.env }),
      })
    } catch (error) {
      this.attemptEnded(`could not start lark-cli event consume im.message.receive_v1: ${errorText(error)}`)
      return
    }
    this.handle = handle

    attachLineReader(handle.stderr, line => this.readStderrLine(line))
    attachLineReader(handle.stdout, line => this.readStdoutLine(line))
    handle.done.then(
      (outcome) => {
        const detail = outcome.exitCode === null
          ? `signal ${outcome.signal ?? 'unknown'}`
          : `exit code ${outcome.exitCode}`
        this.attemptEnded(`lark-cli event consume im.message.receive_v1 exited (${detail})`)
      },
      (error: unknown) => {
        this.attemptEnded(`lark-cli event consume im.message.receive_v1 failed: ${errorText(error)}`)
      },
    )
  }

  private readStderrLine(line: string): void {
    if (this.stopped) return
    if (line.includes(CONTROLLER_FEISHU_INBOUND_CONSUMER_READY_MARKER)) {
      this.ready = true
      this.attempts = 0
      this.lastError = undefined
      return
    }
    if (isFatalConsumerError(line) && !this.fatal) {
      // The Feishu console has not subscribed im.message.receive_v1 or the app
      // has no published version. Retrying cannot fix that; warn and stop.
      this.fatal = true
      this.ready = false
      this.lastError = line.trim()
      this.warn(
        `superagent-workbench: lark-cli event consume im.message.receive_v1 is unavailable: ${line.trim()}. `
          + 'Controller Feishu private-chat messages will not be admitted until the consumer is fixed.',
      )
      const handle = this.handle
      try {
        handle?.stdin?.end()
      } catch {
        // The provider's terminate() call below also stops the child.
      }
      try {
        handle?.terminate()
      } catch {
        // The child may already be gone.
      }
    }
  }

  private readStdoutLine(line: string): void {
    if (this.stopped) return
    let payload: unknown
    try {
      payload = JSON.parse(line) as unknown
    } catch {
      this.warn('superagent-workbench: ignored a non-JSON line from lark-cli event consume im.message.receive_v1.')
      return
    }
    this.queue = this.queue.then(async () => {
      if (this.stopped) return
      try {
        await this.handler.handleEvent(payload)
      } catch (error) {
        this.warn(`superagent-workbench: the controller Feishu inbound handler threw: ${errorText(error)}`)
      }
    })
  }

  private attemptEnded(detail: string): void {
    this.handle = undefined
    this.ready = false
    this.attemptAbort = undefined
    if (this.stopped || this.fatal) return
    this.lastError = detail
    this.warn(
      `superagent-workbench: ${detail}; reconnecting the controller Feishu message consumer`
        + (this.attempts === 0 ? '.' : ` (attempt ${this.attempts + 1}).`),
    )
    this.scheduleRetry()
  }

  private scheduleRetry(): void {
    if (this.stopped || this.fatal) return
    const exponent = Math.min(this.attempts, MAX_RECONNECT_EXPONENT)
    const delay = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * (2 ** exponent))
    this.attempts += 1
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      this.launch()
    }, delay)
    // A pending reconnect should never keep the Host process alive on its own.
    this.retryTimer.unref?.()
  }
}

/** Build the persistent controller Feishu message consumer. */
export function createControllerFeishuMessageConsumer(
  deps: ControllerFeishuMessageConsumerDeps,
): ControllerFeishuMessageConsumer {
  return new ControllerFeishuMessageConsumer(deps)
}

/** A fatal Feishu console configuration error (retrying cannot fix it). */
function isFatalConsumerError(line: string): boolean {
  return /not subscribed/iu.test(line) || /app has no published version/iu.test(line)
}

/* -------------------------------------------------------------------------- */
/* The channel service                                                         */
/* -------------------------------------------------------------------------- */

/** Lifecycle status of the controller Feishu inbound channel. */
export type ControllerFeishuChannelStatus =
  | 'profile-unconfigured'
  | 'unbound'
  | 'idle'
  | 'starting'
  | 'ready'
  | 'reconnecting'
  | 'fatal'
  | 'stopped'

/** Snapshot of the controller Feishu inbound channel. */
export interface ControllerFeishuChannelState {
  status: ControllerFeishuChannelStatus
  /** Whether `notify.larkCli.profile` is configured. */
  configured: boolean
  /** Whether a usable current controller p2p binding exists for that profile. */
  bound: boolean
  /** Consumer readiness (the im.message.receive_v1 ready marker was seen). */
  ready: boolean
  chatId?: string
  consumer: ControllerFeishuConsumerState
}

/** Dependencies of the Workbench-owned controller Feishu inbound channel. */
export interface ControllerFeishuChannelOptions {
  bindingStore: ControllerFeishuBindingStore
  /** `notify.larkCli.profile` (a reader keeps a rebind / config reload current). */
  profile: string | (() => string)
  /** Resolve the current Portfolio Controller Session id at delivery time. */
  controllerSessionId: () => Promise<string | undefined> | string | undefined
  /** `ctx.sessionController.prompt` seam, always called with `mode: 'queue'`. */
  prompt: ControllerFeishuPrompt
  /** Durable message_id ledger; defaults to the plugin data file. */
  dedupeStore?: ControllerFeishuInboundDedupeStore
  /** The Host subprocess service; required only to start the consumer. */
  subprocess?: ControllerFeishuConsumerSubprocessRuntime
  command?: string
  cwd?: string
  env?: NodeJS.ProcessEnv
  reconnectBaseMs?: number
  reconnectMaxMs?: number
  now?: () => number
  newRequestId?: () => string
  warn?: (message: string, detail?: unknown) => void
  /** Sends one reply part; defaults to the lark-cli `im +messages-reply` transport. */
  reply?: ControllerFeishuReplySender
  /** Per-invocation timeout of the default reply transport. */
  replyTimeoutMs?: number
  /** Downloads one Feishu message resource; defaults to the lark-cli downloader. */
  downloadAttachment?: ControllerFeishuAttachmentDownloader
  /**
   * DSH attachment host used to stage a downloaded resource.  Defaults to the
   * Host `fileUploads` service discovered from the Host subprocess service's
   * Cordis context.
   */
  attachmentHost?: ControllerFeishuAttachmentHost
  /** Per-invocation timeout of the default lark-cli attachment download. */
  attachmentTimeoutMs?: number
  /** Puts the "received / working on it" reaction on an accepted human message. */
  reaction?: ControllerFeishuReactionSender
  /** Picks the reaction emoji of one acknowledgement; defaults to a random member. */
  pickReactionEmoji?: () => ControllerFeishuInboundReactionEmoji
  /** Per-invocation timeout of the default lark-cli reaction transport. */
  reactionTimeoutMs?: number
}

/**
 * The Host `superagentControllerFeishu` service: current binding, consumer
 * readiness, Feishu turn-origin query / marking and the inbound-text
 * extension point.
 */
export interface ControllerFeishuService {
  /** The usable current controller p2p binding, or undefined when unbound. */
  binding(): Promise<ControllerFeishuBinding | undefined>
  /** Consumer readiness (the `im.message.receive_v1` ready marker was seen). */
  isReady(): boolean
  /** Consumer state without disk I/O. */
  consumerState(): ControllerFeishuConsumerState
  /** Channel state snapshot (binding + consumer). */
  state(): Promise<ControllerFeishuChannelState>
  /** True only while the session's open turn is Feishu-originated. */
  isFeishuTurn(sessionId: string): boolean
  /** Origin of the session's current (or latest finished) turn. */
  feishuTurnOrigin(sessionId: string): ControllerFeishuTurnOrigin | undefined
  /** Origin of the most recently finished Feishu turn. */
  lastFeishuTurnOrigin(sessionId: string): ControllerFeishuTurnOrigin | undefined
  /** Mark the next turn of one session as Feishu-originated (ticket 11). */
  markFeishuTurn(sessionId: string, mark: ControllerFeishuTurnMark): void
  /** Forget the tracked origin state of one session. */
  clearFeishuTurn(sessionId: string): void
  /** Register the ticket 11 inbound-text handler; returns a disposer. */
  registerInboundTextHandler(handler: ControllerFeishuInboundTextHandler): () => void
  /** Resolves once every reply queued so far has been attempted. */
  whenRepliesSettled(): Promise<void>
  /** Resolves once every reaction acknowledgement started so far was attempted. */
  whenReactionsSettled(): Promise<void>
}

/**
 * The controller Feishu inbound channel.
 *
 * One instance belongs to the plugin fiber: `start()` creates and starts the
 * single `im.message.receive_v1` consumer when the profile is configured and
 * a controller binding exists, `stop()` tears it down, and every inbound event
 * is filtered against the binding read fresh from disk.
 */
export class ControllerFeishuChannel implements ControllerFeishuService {
  private readonly bindingStore: ControllerFeishuBindingStore
  private readonly profile: string | (() => string)
  private readonly controllerSessionId: () => Promise<string | undefined> | string | undefined
  private readonly prompt: ControllerFeishuPrompt
  private readonly dedupeStore: ControllerFeishuInboundDedupeStore
  private readonly subprocess: ControllerFeishuConsumerSubprocessRuntime | undefined
  private readonly command: string | undefined
  private readonly cwd: string | undefined
  private readonly env: NodeJS.ProcessEnv | undefined
  private readonly reconnectBaseMs: number | undefined
  private readonly reconnectMaxMs: number | undefined
  private readonly now: () => number
  private readonly newRequestId: () => string
  private readonly warn: (message: string, detail?: unknown) => void
  private readonly origins: ControllerFeishuTurnOrigins
  private readonly finalAnswers = new ControllerFeishuAssistantAnswers()
  private readonly replySender: ControllerFeishuReplySender
  private readonly downloadAttachment: ControllerFeishuAttachmentDownloader
  private readonly attachmentHost: ControllerFeishuAttachmentHost | undefined
  private readonly reactionSender: ControllerFeishuReactionSender
  private readonly pickReactionEmoji: () => ControllerFeishuInboundReactionEmoji
  private replyTail: Promise<void> = Promise.resolve()
  private readonly pendingReactions = new Set<Promise<void>>()
  private readonly textHandlers: ControllerFeishuInboundTextHandler[] = []

  private consumer: ControllerFeishuMessageConsumer | undefined
  private stopped = false

  /** @param options - stores, Host seams and consumer settings. */
  constructor(options: ControllerFeishuChannelOptions) {
    this.bindingStore = options.bindingStore
    this.profile = options.profile
    this.controllerSessionId = options.controllerSessionId
    this.prompt = options.prompt
    this.dedupeStore = options.dedupeStore ?? new ControllerFeishuInboundDedupeStore()
    this.subprocess = options.subprocess
    this.command = options.command
    this.cwd = options.cwd
    this.env = options.env
    this.reconnectBaseMs = options.reconnectBaseMs
    this.reconnectMaxMs = options.reconnectMaxMs
    this.now = options.now ?? (() => Date.now())
    this.newRequestId = options.newRequestId ?? (() => randomUUID())
    this.warn = options.warn ?? (() => undefined)
    this.origins = new ControllerFeishuTurnOrigins()
    this.replySender = options.reply ?? createControllerFeishuReplySender({
      ...(options.subprocess === undefined
        ? {}
        : { subprocess: options.subprocess as unknown as ControllerFeishuReplySubprocessRuntime }),
      ...(options.command === undefined ? {} : { command: options.command }),
      profile: () => this.profileValue(),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.replyTimeoutMs === undefined ? {} : { timeoutMs: options.replyTimeoutMs }),
    })
    this.downloadAttachment = options.downloadAttachment ?? createControllerFeishuAttachmentDownloader({
      ...(options.subprocess === undefined
        ? {}
        : { subprocess: options.subprocess as unknown as ControllerFeishuAttachmentSubprocessRuntime }),
      ...(options.command === undefined ? {} : { command: options.command }),
      profile: () => this.profileValue(),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.attachmentTimeoutMs === undefined ? {} : { timeoutMs: options.attachmentTimeoutMs }),
    })
    this.attachmentHost = options.attachmentHost
      ?? controllerFeishuAttachmentHostFromSubprocess(options.subprocess)
    this.reactionSender = options.reaction ?? createControllerFeishuReactionSender({
      ...(options.subprocess === undefined
        ? {}
        : { subprocess: options.subprocess as unknown as ControllerFeishuReactionSubprocessRuntime }),
      ...(options.command === undefined ? {} : { command: options.command }),
      profile: () => this.profileValue(),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.reactionTimeoutMs === undefined ? {} : { timeoutMs: options.reactionTimeoutMs }),
    })
    this.pickReactionEmoji = options.pickReactionEmoji
      ?? (() => pickControllerFeishuInboundReactionEmoji())
  }

  /** Current configured dedicated-bot profile ('' when unconfigured). */
  private profileValue(): string {
    try {
      const value = this.profile
      return typeof value === 'function' ? nonEmptyText(value()) ?? '' : nonEmptyText(value) ?? ''
    } catch {
      return ''
    }
  }

  async binding(): Promise<ControllerFeishuBinding | undefined> {
    const profile = this.profileValue()
    if (profile === '') return undefined
    return readControllerFeishuBinding({ store: this.bindingStore, profile })
  }

  isReady(): boolean {
    return this.consumer?.isReady() === true
  }

  consumerState(): ControllerFeishuConsumerState {
    return this.consumer?.state() ?? {
      started: false,
      stopped: this.stopped,
      ready: false,
      fatal: false,
      attempts: 0,
    }
  }

  async state(): Promise<ControllerFeishuChannelState> {
    const profile = this.profileValue()
    const configured = profile !== ''
    const binding = configured ? await this.binding() : undefined
    const bound = binding !== undefined
    const consumer = this.consumerState()
    let status: ControllerFeishuChannelStatus
    if (!configured) status = 'profile-unconfigured'
    else if (!bound) status = 'unbound'
    else if (consumer.stopped) status = 'stopped'
    else if (consumer.fatal) status = 'fatal'
    else if (consumer.ready) status = 'ready'
    else if (!consumer.started) status = 'idle'
    else if (consumer.attempts > 0) status = 'reconnecting'
    else status = 'starting'
    return {
      status,
      configured,
      bound,
      ready: consumer.ready,
      ...(bound ? { chatId: binding.conversation.chatId } : {}),
      consumer,
    }
  }

  isFeishuTurn(sessionId: string): boolean {
    return this.origins.isFeishuTurn(sessionId)
  }

  feishuTurnOrigin(sessionId: string): ControllerFeishuTurnOrigin | undefined {
    return this.origins.originOf(sessionId)
  }

  lastFeishuTurnOrigin(sessionId: string): ControllerFeishuTurnOrigin | undefined {
    return this.origins.lastOriginOf(sessionId)
  }

  markFeishuTurn(sessionId: string, mark: ControllerFeishuTurnMark): void {
    const origin: ControllerFeishuTurnOrigin = {
      sessionId,
      chatId: mark.chatId,
      messageId: mark.messageId,
      messageType: mark.messageType ?? 'text',
      receivedAt: mark.receivedAt ?? new Date(this.now()).toISOString(),
      ...(mark.requestId === undefined ? {} : { requestId: mark.requestId }),
      ...(mark.senderId === undefined ? {} : { senderId: mark.senderId }),
      ...(mark.text === undefined ? {} : { text: mark.text }),
    }
    if (nonEmptyText(mark.requestId) !== undefined) this.origins.markPrompt(origin)
    else this.origins.markNextTurn(origin)
  }

  clearFeishuTurn(sessionId: string): void {
    this.origins.clear(sessionId)
    this.finalAnswers.clear(sessionId)
  }

  registerInboundTextHandler(handler: ControllerFeishuInboundTextHandler): () => void {
    this.textHandlers.push(handler)
    let removed = false
    return () => {
      if (removed) return
      removed = true
      const index = this.textHandlers.indexOf(handler)
      if (index >= 0) this.textHandlers.splice(index, 1)
    }
  }

  /**
   * Feed one real `session/event` into the Feishu turn-origin tracker and the
   * final-answer fold.
   *
   * On the `turn/end` of a Feishu-originated turn the folded final assistant
   * text is queued as a reply to the exact Feishu message that triggered the
   * turn.  A turn without that origin (DSH-origin or an internal turn) never
   * queues anything.  Replies are delivered strictly one after another in
   * turn-completion order; a failure is one readable warning and the queue
   * continues with the following reply.
   */
  observeSessionEvent(sessionId: string, event: ControllerFeishuObservedSessionEvent): void {
    try {
      this.origins.observe(sessionId, event)
      this.finalAnswers.observe(sessionId, event)
      if (event.type !== 'turn/end') return
      const text = this.finalAnswers.take(sessionId)
      const origin = this.origins.originOf(sessionId)
      if (origin === undefined || text === undefined) return
      this.enqueueControllerReply(origin, text)
    } catch (error) {
      this.warnSafely(
        `superagent-workbench: folding the controller Feishu turn for session ${sessionId} failed: `
          + `${errorText(error)}`,
      )
    }
  }

  /** Queue one reply.  The tail settles even when a delivery failed. */
  private enqueueControllerReply(origin: ControllerFeishuTurnOrigin, text: string): void {
    const run = this.replyTail.then(() => this.deliverControllerReply(origin, text))
    this.replyTail = run.then(
      () => undefined,
      (error: unknown) => {
        this.warnSafely(
          `superagent-workbench: the controller reply to Feishu message ${origin.messageId} failed: `
            + errorText(error),
        )
      },
    )
  }

  /** Send one answer's parts in order; warn and move on when one part fails. */
  private async deliverControllerReply(origin: ControllerFeishuTurnOrigin, text: string): Promise<void> {
    let parts: string[]
    try {
      parts = splitControllerFeishuReply(text)
    } catch (error) {
      this.warnSafely(
        `superagent-workbench: splitting the controller reply to Feishu message ${origin.messageId} failed: `
          + errorText(error),
      )
      return
    }
    for (let index = 0; index < parts.length; index += 1) {
      const partText = parts[index] as string
      const part: ControllerFeishuReplyPart = {
        chatId: origin.chatId,
        messageId: origin.messageId,
        sessionId: origin.sessionId,
        text: partText,
        partIndex: index,
        partCount: parts.length,
        format: controllerFeishuReplyFormat(partText),
        idempotencyKey: controllerFeishuReplyIdempotencyKey(origin.messageId, index),
      }
      try {
        await this.replySender(part)
      } catch (error) {
        const remaining = parts.length - index - 1
        this.warnSafely(
          `superagent-workbench: sending the controller reply to Feishu message ${origin.messageId} `
            + `(chat ${origin.chatId}, part ${index + 1}/${parts.length}) failed: ${errorText(error)}`
            + (remaining > 0 ? `; the remaining ${remaining} part(s) of this reply were not sent.` : ''),
        )
        return
      }
    }
  }

  /** Resolves after every reply queued so far has been attempted. */
  whenRepliesSettled(): Promise<void> {
    return this.replyTail
  }

  /** Resolves after every reaction acknowledgement started so far was attempted. */
  whenReactionsSettled(): Promise<void> {
    return Promise.all([...this.pendingReactions]).then(() => undefined)
  }

  /**
   * Put the "received / working on it" reaction on one accepted message.
   *
   * Best effort by design: the send is started and never awaited, so a slow or
   * failing `lark-cli im reactions create` cannot delay or fail the attachment
   * download, command dispatch or queue injection that follows.  The emoji is
   * drawn from the hand-picked acknowledgement set, so the reaction varies per
   * message.  A failure is one warning; it is never retried, never rolled back
   * and never replaced by a "done" reaction - the reaction stays on the
   * message after the turn finished.
   */
  private startReaction(message: ControllerFeishuInboundMessage): void {
    let emojiType: ControllerFeishuInboundReactionEmoji
    try {
      emojiType = this.pickReactionEmoji()
    } catch {
      emojiType = pickControllerFeishuInboundReactionEmoji()
    }
    const request: ControllerFeishuReactionRequest = {
      messageId: message.messageId,
      chatId: message.chatId,
      emojiType,
    }
    const run = (async () => {
      try {
        await this.reactionSender(request)
      } catch (error) {
        this.warnSafely(
          `superagent-workbench: the ${request.emojiType} reaction acknowledgement on Feishu message `
            + `${message.messageId} failed: ${errorText(error)}`,
        )
      }
    })()
    this.pendingReactions.add(run)
    void run.then(() => {
      this.pendingReactions.delete(run)
    })
  }

  /** Call the warning seam without letting a throwing logger break the event stream. */
  private warnSafely(message: string): void {
    try {
      this.warn(message)
    } catch {
      // A broken logger must never interrupt session event handling.
    }
  }

  /**
   * Start the single `im.message.receive_v1` consumer.
   *
   * Nothing is spawned when the dedicated-bot profile is not configured, when
   * no usable controller p2p binding exists, or when the Host has no
   * subprocess service.  Idempotent: a started channel keeps its one consumer
   * across rebind / unbind (the binding is re-read for every event).
   * @returns whether a consumer is running (or was already).
   */
  async start(): Promise<boolean> {
    if (this.stopped) return false
    if (this.consumer !== undefined) return true
    if (this.profileValue() === '') return false
    if (this.subprocess === undefined) {
      this.warn(
        'superagent-workbench: the Host has no subprocess service, so the controller Feishu '
          + 'im.message.receive_v1 consumer cannot start.',
      )
      return false
    }
    const binding = await this.binding()
    if (binding === undefined) return false
    const consumer = new ControllerFeishuMessageConsumer({
      subprocess: this.subprocess,
      handler: { handleEvent: raw => this.handleEvent(raw) },
      ...(this.command === undefined ? {} : { command: this.command }),
      profile: this.profileValue(),
      ...(this.cwd === undefined ? {} : { cwd: this.cwd }),
      ...(this.env === undefined ? {} : { env: this.env }),
      ...(this.reconnectBaseMs === undefined ? {} : { reconnectBaseMs: this.reconnectBaseMs }),
      ...(this.reconnectMaxMs === undefined ? {} : { reconnectMaxMs: this.reconnectMaxMs }),
      warn: this.warn,
    })
    this.consumer = consumer
    consumer.start()
    return true
  }

  /** Stop the consumer and cancel any pending reconnect. */
  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.consumer?.stop()
  }

  /**
   * Handle one inbound `im.message.receive_v1` payload.
   *
   * Filters against the binding read fresh from disk, claims the message_id
   * in the durable ledger, offers the text to the ticket 11 extension point
   * and otherwise injects one `queue` prompt into the current controller
   * Session.  Never throws.
   */
  async handleEvent(raw: unknown): Promise<ControllerFeishuInboundOutcome> {
    const parsed = parseControllerFeishuInboundMessage(raw)
    if (!parsed.ok) return { outcome: 'ignored', reason: parsed.reason }
    const message = parsed.message
    const ids = { messageId: message.messageId, chatId: message.chatId }
    const ignored = (reason: string): ControllerFeishuInboundOutcome => ({ outcome: 'ignored', reason, ...ids })

    if (this.profileValue() === '') return ignored('profile-unconfigured')
    const binding = await this.binding()
    if (binding === undefined) return ignored('no-binding')
    if (message.chatId !== binding.conversation.chatId) return ignored('chat-not-bound')
    if (message.chatType !== undefined && message.chatType !== 'p2p') return ignored('not-p2p')
    if (isBotSender(message, binding)) return ignored('bot-sender')
    if (!(CONTROLLER_FEISHU_INBOUND_MESSAGE_TYPES as readonly string[]).includes(message.messageType)) {
      return ignored('unsupported-message-type')
    }
    const text = message.text.trim()
    const attachments = message.attachments ?? []
    // A plain text/post message still needs some text; an image / file (or a
    // post with only an attachment) is injected with no text block.
    if (text === '' && attachments.length === 0) return ignored('empty-text')

    const sessionId = await this.readControllerSessionId()
    if (sessionId === undefined) return ignored('no-controller-session')

    const receivedAt = new Date(this.now()).toISOString()
    const record: ControllerFeishuInboundRecord = {
      messageId: message.messageId,
      chatId: message.chatId,
      messageType: message.messageType,
      sessionId,
      receivedAt,
      state: 'claimed',
      ...(message.senderId === undefined ? {} : { senderId: message.senderId }),
    }
    try {
      if (!(await this.dedupeStore.claim(record))) return ignored('duplicate')
    } catch (error) {
      const reason = `the Feishu inbound dedupe ledger could not be read or written: ${errorText(error)}`
      this.warn(`superagent-workbench: ${reason}; refusing to inject Feishu message ${message.messageId}.`)
      return { outcome: 'failed', reason, ...ids }
    }

    // Ticket 17: acknowledge reception on the human message itself.  It is
    // started after the claim above (so a duplicate delivery, including one
    // redelivered after a Host restart, never reacts twice) and before the
    // attachment / command / queue work below, and it is never awaited: a slow
    // or failing reaction never delays, blocks or rolls back that work.
    this.startReaction(message)

    let content: readonly PromptContentPart[]
    if (attachments.length > 0) {
      // The attachment path shares the binding gate and the message_id claim
      // above with text messages, and queues behind the same prompt seam.
      const staged = await this.stageAttachments(message, sessionId)
      if (!staged.ok) {
        await this.settle(message.messageId, { state: 'failed', error: staged.reason })
        this.warn(`superagent-workbench: Feishu message ${message.messageId} was not injected: ${staged.reason}`)
        this.enqueueAttachmentFailureReply(message, sessionId, staged.feedback)
        return { outcome: 'failed', reason: staged.reason, ...ids }
      }
      content = [
        ...(text === '' ? [] : [{ type: 'text' as const, text }]),
        ...staged.parts,
      ]
    } else {
      const inbound: ControllerFeishuInboundText = {
        chatId: message.chatId,
        messageId: message.messageId,
        text,
        messageType: message.messageType as 'text' | 'post',
        sessionId,
        receivedAt,
        ...(message.senderId === undefined ? {} : { senderId: message.senderId }),
        ...(message.eventId === undefined ? {} : { eventId: message.eventId }),
        ...(message.threadId === undefined ? {} : { threadId: message.threadId }),
      }
      for (const handler of [...this.textHandlers]) {
        let handled = false
        try {
          handled = (await handler(inbound)) === true
        } catch (error) {
          this.warn(
            `superagent-workbench: the controller Feishu inbound text handler threw for message `
              + `${message.messageId}: ${errorText(error)}; falling through to a normal queue prompt.`,
          )
        }
        if (handled) {
          await this.settle(message.messageId, { state: 'handled' })
          return { outcome: 'handled', ...ids, sessionId }
        }
      }
      content = [{ type: 'text', text }]
    }

    const requestId = this.newRequestId()
    this.origins.markPrompt({
      sessionId,
      chatId: message.chatId,
      messageId: message.messageId,
      messageType: message.messageType as ControllerFeishuInboundMessageType,
      requestId,
      ...(message.senderId === undefined ? {} : { senderId: message.senderId }),
      receivedAt,
      text,
    })
    try {
      await this.prompt(
        {
          requestId,
          sessionId,
          mode: 'queue',
          content,
        },
        new AbortController().signal,
      )
    } catch (error) {
      this.origins.forgetPrompt(requestId)
      await this.settle(message.messageId, { state: 'failed', error: errorText(error) })
      this.warn(
        `superagent-workbench: injecting Feishu message ${message.messageId} into controller Session `
          + `${sessionId} failed: ${errorText(error)}`,
      )
      if (attachments.length > 0) {
        const kind = attachments.length === 1 ? attachments[0]?.kind : undefined
        this.enqueueAttachmentFailureReply(
          message,
          sessionId,
          controllerFeishuAttachmentFailureText(kind, 'storage', errorText(error)),
        )
      }
      return { outcome: 'failed', reason: errorText(error), ...ids }
    }
    await this.settle(message.messageId, { state: 'injected', requestId })
    return { outcome: 'injected', ...ids, sessionId, requestId }
  }

  /**
   * Download one inbound message's resources and stage them in the target
   * Session through the DSH attachment host.
   *
   * A failure is returned (never thrown) as a readable Chinese feedback text
   * for the triggering Feishu message.  The caller marks the message_id failed
   * and queues that feedback; following messages keep flowing.
   */
  private async stageAttachments(
    message: ControllerFeishuInboundMessage,
    sessionId: string,
  ): Promise<
    | { ok: true; parts: PromptContentPart[] }
    | { ok: false; reason: string; feedback: string }
  > {
    const attachments = message.attachments ?? []
    const parts: PromptContentPart[] = []
    const host = this.attachmentHost
    for (const attachment of attachments) {
      let downloaded: Uint8Array
      try {
        const result = await this.downloadAttachment({
          messageId: message.messageId,
          kind: attachment.kind,
          fileKey: attachment.key,
          ...(attachment.name === undefined ? {} : { name: attachment.name }),
        })
        downloaded = result.data
      } catch (error) {
        const code = controllerFeishuAttachmentFailureCode(error, 'download')
        return {
          ok: false,
          reason: `downloading the Feishu ${attachment.kind} attachment ${attachment.key} failed: ${errorText(error)}`,
          feedback: controllerFeishuAttachmentFailureText(attachment.kind, code, errorText(error)),
        }
      }
      if (host === undefined) {
        return {
          ok: false,
          reason: 'the Host has no DSH attachment capability (fileUploads) to stage the Feishu attachment',
          feedback: controllerFeishuAttachmentFailureText(attachment.kind, 'attachment-unavailable'),
        }
      }
      try {
        const receiptId = attachment.kind === 'image'
          ? await this.stageImageAttachment(host, sessionId, attachment, downloaded)
          : (await host.uploadFile({
            sessionId,
            data: downloaded,
            ...(attachment.name === undefined ? {} : { name: attachment.name }),
          })).receiptId
        if (typeof receiptId !== 'string' || receiptId.trim() === '') {
          throw new Error('the Host attachment host returned an empty upload receipt')
        }
        // A DSH prompt `file` part names a staged upload receipt.  The staged
        // attachment behind it may be an image; prompt admission turns it into
        // the matching native image content block.
        parts.push({
          type: 'file',
          receiptId: receiptId as Extract<PromptContentPart, { type: 'file' }>['receiptId'],
        })
      } catch (error) {
        const code = controllerFeishuAttachmentFailureCode(error, 'storage')
        return {
          ok: false,
          reason: `staging the Feishu ${attachment.kind} attachment ${attachment.key} as a DSH attachment failed: `
            + `${errorText(error)}`,
          feedback: controllerFeishuAttachmentFailureText(attachment.kind, code, errorText(error)),
        }
      }
    }
    return { ok: true, parts }
  }

  /** Sniff an image's media type and stage it in the Session's upload scope. */
  private async stageImageAttachment(
    host: ControllerFeishuAttachmentHost,
    sessionId: string,
    attachment: ControllerFeishuInboundAttachment,
    data: Uint8Array,
  ): Promise<string> {
    const mediaType = controllerFeishuImageMediaType(data)
    if (mediaType === undefined) {
      throw new ControllerFeishuAttachmentError(
        'unsupported-format',
        `Feishu image ${attachment.key} is not a PNG, JPEG, WebP or GIF image`,
      )
    }
    const staged = await host.uploadImage({
      sessionId,
      data,
      mediaType,
      ...(attachment.name === undefined ? {} : { name: attachment.name }),
    })
    return staged.receiptId
  }

  /**
   * Queue the readable failure feedback for one message as a plain reply to
   * the exact triggering Feishu message.  It never blocks the inbound stream:
   * the reply is appended to the serialized reply tail and awaited there.
   */
  private enqueueAttachmentFailureReply(
    message: ControllerFeishuInboundMessage,
    sessionId: string,
    text: string,
  ): void {
    const part: ControllerFeishuReplyPart = {
      chatId: message.chatId,
      messageId: message.messageId,
      sessionId,
      text,
      partIndex: 0,
      partCount: 1,
      format: 'text',
      idempotencyKey: controllerFeishuAttachmentFailureIdempotencyKey(message.messageId),
    }
    const run = this.replyTail.then(async () => {
      try {
        await this.replySender(part)
      } catch (error) {
        this.warnSafely(
          `superagent-workbench: sending the attachment failure feedback to Feishu message `
            + `${message.messageId} failed: ${errorText(error)}`,
        )
      }
    })
    this.replyTail = run.then(() => undefined, () => undefined)
  }

  private async readControllerSessionId(): Promise<string | undefined> {
    try {
      return nonEmptyText(await this.controllerSessionId())
    } catch (error) {
      this.warn(`superagent-workbench: reading the current controller Session id failed: ${errorText(error)}`)
      return undefined
    }
  }

  private async settle(
    messageId: string,
    patch: Partial<Pick<ControllerFeishuInboundRecord, 'state' | 'requestId' | 'error'>>,
  ): Promise<void> {
    try {
      await this.dedupeStore.settle(messageId, patch)
    } catch (error) {
      this.warn(
        `superagent-workbench: recording the outcome of Feishu message ${messageId} in the dedupe ledger failed: `
          + `${errorText(error)}`,
      )
    }
  }
}

/** Build the Host `superagentControllerFeishu` channel service. */
export function createControllerFeishuChannel(options: ControllerFeishuChannelOptions): ControllerFeishuChannel {
  return new ControllerFeishuChannel(options)
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

function isBotSender(message: ControllerFeishuInboundMessage, binding: ControllerFeishuBinding): boolean {
  const kind = message.senderType?.toLowerCase()
  if (kind === 'bot' || kind === 'app') return true
  if (binding.botOpenId !== undefined && message.senderId === binding.botOpenId) return true
  return false
}

/** Push complete lines of a Readable to `onLine`; tolerate partial chunks. */
function attachLineReader(stream: Readable | null | undefined, onLine: (line: string) => void): void {
  if (stream === null || stream === undefined) return
  let buffer = ''
  stream.setEncoding('utf8')
  stream.on('data', (chunk: string | Buffer) => {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    for (;;) {
      const index = buffer.indexOf('\n')
      if (index < 0) break
      const line = buffer.slice(0, index).replace(/\r$/u, '')
      buffer = buffer.slice(index + 1)
      if (line.trim() !== '') onLine(line)
    }
  })
  stream.on('end', () => {
    const line = buffer.replace(/\r$/u, '')
    buffer = ''
    if (line.trim() !== '') onLine(line)
  })
}

function positiveMs(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function firstString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function nonEmptyText(value: unknown): string | undefined {
  return firstString(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isEnoent(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT'
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
