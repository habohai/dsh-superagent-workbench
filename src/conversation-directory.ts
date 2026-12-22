import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { FiberState } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import { dshHomePath, dshPath } from '@deepseek-ai/dsh-home-paths'

/**
 * The binding seam between a notification subscription and the plugin that
 * actually owns conversations.
 *
 * A subscription stores only `{ chatId, threadId }`. Whether that conversation
 * exists, which Session currently owns it, and whether it may receive a
 * message are questions the Workbench must not answer from its own data
 * model: today the Feishu gateway (`habo-assistant`) owns the bindings, a
 * future transport may own its own table. Everything that resolves a
 * conversation or validates it before a send goes through this interface, so
 * moving the bindings never rewrites the notification state.
 *
 * `createFeishuConversationDirectory` is the directory the plugin installs: it
 * reports only the Portfolio Controller Session's active `p2p` grants for the
 * gateway's current bot (`botOpenId`), and treats groups, other Sessions and
 * other bots as unbound. `createMemoryConversationDirectory` is the in-memory
 * implementation tests use to simulate a bound or unbound conversation.
 */

/** One addressable conversation: a chat, optionally narrowed to a thread. */
export interface ConversationRef {
  /** Provider chat id (for Feishu, the `oc_…` chat id). */
  chatId: string
  /** Provider thread / topic id inside that chat, when the chat is threaded. */
  threadId?: string
}

/** One live `(conversation -> Session)` binding. */
export interface ConversationBinding {
  conversation: ConversationRef
  /** Session that currently owns the conversation. */
  sessionId: string
}

/**
 * The only surface notification code may use to resolve and validate
 * conversations. Implementations may be asynchronous because the owning
 * plugin may have to read its own store or call a service.
 */
export interface ConversationDirectory {
  /**
   * Every conversation currently bound to one Session, in the directory's
   * own deterministic order. An empty array means the Session is unbound.
   * @param sessionId - Session whose bindings are read.
   */
  listBySession(sessionId: string): Promise<readonly ConversationBinding[]>
  /**
   * The binding that owns one conversation, or undefined when it is unbound.
   * @param conversation - chat / thread to resolve.
   */
  resolve(conversation: ConversationRef): Promise<ConversationBinding | undefined>
  /**
   * Pre-send validation: whether this conversation is bound and may receive a
   * message right now. A conversation whose Session went away or whose binding
   * was removed is not sendable.
   * @param conversation - chat / thread a send would target.
   */
  canSend(conversation: ConversationRef): Promise<boolean>
}

/** In-memory directory with explicit bind / unbind controls. */
export interface MemoryConversationDirectory extends ConversationDirectory {
  /** Bind (or rebind) one conversation to a Session. */
  bind(conversation: ConversationRef, sessionId: string): void
  /** Remove one conversation's binding. */
  unbind(conversation: ConversationRef): void
  /** Snapshot every current binding. */
  bindings(): readonly ConversationBinding[]
}

/**
 * Canonical identity of one conversation. Mirrors the Feishu gateway's own
 * key convention (`<chatId>` or `<chatId>::<threadId>`), so an adapter can
 * hand a stored subscription key straight to it.
 * @param conversation - chat / thread to encode.
 * @returns the stable key.
 */
export function conversationKey(conversation: ConversationRef): string {
  const chatId = normalizeChatId(conversation.chatId)
  const threadId = normalizeThreadId(conversation.threadId)
  return threadId === undefined ? chatId : `${chatId}::${threadId}`
}

/**
 * Human-readable conversation reference for tool output and error messages.
 * @param conversation - chat / thread to describe.
 * @param language - Host output language; the provider ids never change.
 * @returns the readable label.
 */
export function conversationLabel(conversation: ConversationRef, language: 'zh' | 'en' = 'en'): string {
  const threadId = normalizeThreadId(conversation.threadId)
  const chat = language === 'zh' ? '群' : 'chat'
  const thread = language === 'zh' ? '话题' : 'thread'
  return threadId === undefined
    ? `${chat} ${normalizeChatId(conversation.chatId)}`
    : `${chat} ${normalizeChatId(conversation.chatId)} ${thread} ${threadId}`
}

/**
 * Compare two conversation references by canonical identity.
 * @param left - first reference.
 * @param right - second reference.
 * @returns true when both name the same chat / thread.
 */
export function sameConversation(left: ConversationRef, right: ConversationRef): boolean {
  return conversationKey(left) === conversationKey(right)
}

/**
 * Build a directory that reports every conversation as unbound.
 *
 * The plugin no longer installs this: the wired directory is
 * `createFeishuConversationDirectory`, which exposes only the Portfolio
 * Controller Session's active p2p grants for the gateway's current bot
 * (`botOpenId`). This all-unbound directory remains exported for callers that
 * explicitly want one; an unbound directory makes `superagent_notify on`
 * fail with a readable reason instead of recording a subscription that could
 * never send, which keeps the default-off guarantee intact even when no
 * transport is available.
 * @returns the empty directory.
 */
export function createEmptyConversationDirectory(): ConversationDirectory {
  return Object.freeze({
    async listBySession(): Promise<readonly ConversationBinding[]> {
      return []
    },
    async resolve(): Promise<ConversationBinding | undefined> {
      return undefined
    },
    async canSend(): Promise<boolean> {
      return false
    },
  })
}

/**
 * Build an in-memory directory: the fake used by tests, and a usable adapter
 * for a Host that keeps its bindings in memory.
 * @param initial - optional starting bindings.
 * @returns the mutable directory.
 */
export function createMemoryConversationDirectory(
  initial: readonly ConversationBinding[] = [],
): MemoryConversationDirectory {
  const bindings = new Map<string, ConversationBinding>()
  const put = (binding: ConversationBinding): void => {
    const key = conversationKey(binding.conversation)
    bindings.set(key, {
      conversation: {
        chatId: normalizeChatId(binding.conversation.chatId),
        ...(normalizeThreadId(binding.conversation.threadId) === undefined
          ? {}
          : { threadId: normalizeThreadId(binding.conversation.threadId) as string }),
      },
      sessionId: requireSessionId(binding.sessionId),
    })
  }
  for (const binding of initial) put(binding)

  return {
    bind(conversation, sessionId) {
      put({ conversation, sessionId })
    },
    unbind(conversation) {
      bindings.delete(conversationKey(conversation))
    },
    bindings() {
      return [...bindings.values()].map(binding => ({
        conversation: { ...binding.conversation },
        sessionId: binding.sessionId,
      }))
    },
    async listBySession(sessionId) {
      const owner = requireSessionId(sessionId)
      return [...bindings.values()]
        .filter(binding => binding.sessionId === owner)
        .map(binding => ({ conversation: { ...binding.conversation }, sessionId: binding.sessionId }))
    },
    async resolve(conversation) {
      const binding = bindings.get(conversationKey(conversation))
      if (binding === undefined) return undefined
      return { conversation: { ...binding.conversation }, sessionId: binding.sessionId }
    },
    async canSend(conversation) {
      return bindings.has(conversationKey(conversation))
    },
  }
}

/** Name of the Feishu gateway plugin entry in the Cordis loader. */
const FEISHU_GATEWAY_PLUGIN = 'habo-assistant'

/** Default gateway state directory (`$DSH_HOME/feishu-bot`). */
export function feishuGatewayStateDir(): string {
  return dshHomePath('feishu-bot')
}

/** The part of the Feishu gateway configuration this read-only adapter needs. */
export interface FeishuGatewayConfig {
  /** The primary bot's open id (`habo-assistant`'s `botOpenId`). */
  botOpenId?: string
  /** The gateway's state directory when it overrides the default. */
  stateDir?: string
}

/** One loader entry as far as the gateway config lookup needs it. */
interface FeishuGatewayLoaderEntry {
  readonly options?: { readonly id?: unknown; readonly name?: unknown; readonly disabled?: unknown; readonly config?: unknown }
  readonly fiber?: { readonly state?: unknown; readonly effectiveConfig?: unknown }
  /**
   * The Cordis loader's computed `disabled` getter: true when this entry's own
   * options or any owning group's options disable it.
   */
  readonly disabled?: unknown
}

/**
 * Read the Feishu gateway's configured bot and state directory from the
 * public Cordis loader. A missing loader, missing entry, disabled gateway or
 * invalid value all read as "not configured": the directory then stays
 * unbound instead of throwing. A disabled entry (including one disabled by an
 * owning group) has no active fiber, so it is skipped even though its raw
 * options still carry a stale `botOpenId` / `stateDir` pair. Only an ACTIVE
 * fiber counts as configured.
 * @param ctx - Host context.
 * @returns the configured gateway fields that are present.
 */
export function configuredFeishuGateway(ctx: Context): FeishuGatewayConfig {
  try {
    const candidate: unknown = typeof ctx.get === 'function' ? ctx.get('loader') : undefined
    if (candidate === null || typeof candidate !== 'object') return {}
    const entries = (candidate as { entries?: unknown }).entries
    if (typeof entries !== 'function') return {}
    for (const entry of (entries as () => Iterable<FeishuGatewayLoaderEntry>).call(candidate)) {
      const options = entry?.options
      if (options === undefined) continue
      if (options.id !== FEISHU_GATEWAY_PLUGIN && options.name !== FEISHU_GATEWAY_PLUGIN) continue
      if (entry.disabled === true) continue
      if (entry.fiber?.state !== FiberState.ACTIVE) continue
      const config = entry.fiber?.effectiveConfig ?? options.config
      if (config === null || typeof config !== 'object') continue
      const botOpenId = nonEmptyText((config as { botOpenId?: unknown }).botOpenId)
      const stateDir = nonEmptyText((config as { stateDir?: unknown }).stateDir)
      return {
        ...(botOpenId === undefined ? {} : { botOpenId }),
        ...(stateDir === undefined ? {} : { stateDir }),
      }
    }
  } catch {
    // A missing or failing loader reads as "no gateway", never as an exception.
  }
  return {}
}

/** A value that may be supplied directly or read lazily on each directory call. */
type LazyValue<T> = T | (() => T)

/** Options of the read-only Feishu gateway ConversationDirectory adapter. */
export interface FeishuConversationDirectoryOptions {
  /** Gateway state directory. Defaults to `$DSH_HOME/feishu-bot`. */
  stateDir?: LazyValue<string>
  /** The gateway bot's open id whose grants count. */
  botOpenId?: LazyValue<string | undefined>
  /** Controller Session id, or a reader; defaults to portfolio-controller.json. */
  controllerSessionId?: string | (() => string | undefined | Promise<string | undefined>)
  /** Lazy gateway config (botOpenId / stateDir), e.g. read from the Cordis loader. */
  gatewayConfig?: () => FeishuGatewayConfig
}

/** One live gateway grant parsed from the binding journal. */
interface GatewayActiveBinding {
  readonly conversation: ConversationRef
  readonly sessionId: string
  readonly botIds: Set<string>
}

/**
 * Build the read-only Feishu gateway adapter.
 *
 * The gateway journal (`binding-state.v2.jsonl`) is an append-only list of
 * `bind` / `unbind` operations; `chats.json` records each chat's kind. Only
 * the Portfolio Controller Session's active grant for the gateway's current
 * bot on a `kind: "p2p"` chat is a notifiable conversation. Group bindings,
 * other Sessions and other bots are reported as unbound, and an unreadable or
 * unparseable file is treated as unbound without throwing. Every call re-reads
 * the files, so a later bind / unbind is reflected immediately.
 * @param options - state directory, gateway bot, controller Session.
 * @returns the directory backed by the gateway files.
 */
export function createFeishuConversationDirectory(
  options: FeishuConversationDirectoryOptions = {},
): ConversationDirectory {
  const gatewayConfig = (): FeishuGatewayConfig => {
    try {
      return options.gatewayConfig?.() ?? {}
    } catch {
      return {}
    }
  }
  const readStateDir = (): string => {
    try {
      const configured = gatewayConfig().stateDir
        ?? (typeof options.stateDir === 'function' ? options.stateDir() : options.stateDir)
      return nonEmptyText(configured) ?? feishuGatewayStateDir()
    } catch {
      return feishuGatewayStateDir()
    }
  }
  const readBotOpenId = (): string | undefined => {
    try {
      const configured = gatewayConfig().botOpenId
        ?? (typeof options.botOpenId === 'function' ? options.botOpenId() : options.botOpenId)
      return nonEmptyText(configured)
    } catch {
      return undefined
    }
  }
  const readControllerSessionId = async (): Promise<string | undefined> => {
    try {
      const value = options.controllerSessionId
      const resolved = value === undefined
        ? await readPortfolioControllerSessionId()
        : typeof value === 'function' ? await value() : value
      return nonEmptyText(resolved)
    } catch {
      return undefined
    }
  }

  const list = async (): Promise<ConversationBinding[]> => {
    const controller = await readControllerSessionId()
    const botOpenId = readBotOpenId()
    if (controller === undefined || botOpenId === undefined) return []
    const stateDir = readStateDir()
    const [journal, chats] = await Promise.all([
      readOptionalText(join(stateDir, 'binding-state.v2.jsonl')),
      readOptionalText(join(stateDir, 'chats.json')),
    ])
    if (journal === undefined || chats === undefined) return []
    const p2pChats = p2pChatIds(chats)
    const matched: ConversationBinding[] = []
    for (const binding of activeGatewayBindings(journal, botOpenId)) {
      if (binding.sessionId !== controller) continue
      if (!binding.botIds.has(botOpenId)) continue
      if (!p2pChats.has(binding.conversation.chatId)) continue
      matched.push({
        conversation: { ...binding.conversation },
        sessionId: binding.sessionId,
      })
    }
    return matched.sort((left, right) => {
      const a = conversationKey(left.conversation)
      const b = conversationKey(right.conversation)
      return a < b ? -1 : a > b ? 1 : 0
    })
  }

  const resolve = async (conversation: ConversationRef): Promise<ConversationBinding | undefined> => {
    try {
      const key = conversationKey(conversation)
      return (await list()).find(binding => conversationKey(binding.conversation) === key)
    } catch {
      return undefined
    }
  }

  return {
    async listBySession(sessionId) {
      try {
        const owner = nonEmptyText(sessionId)
        if (owner === undefined) return []
        const controller = await readControllerSessionId()
        if (controller === undefined || controller !== owner) return []
        return await list()
      } catch {
        return []
      }
    },
    resolve,
    async canSend(conversation) {
      return (await resolve(conversation)) !== undefined
    },
  }
}

/** The default plugin-owned Portfolio Controller identity file. */
function portfolioControllerStateFile(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'portfolio-controller.json')
}

/** Read `controller.sessionId` from portfolio-controller.json, tolerating every error. */
async function readPortfolioControllerSessionId(): Promise<string | undefined> {
  try {
    const state = objectValue(JSON.parse(await readFile(portfolioControllerStateFile(), 'utf8')))
    return nonEmptyText(objectValue(state?.controller)?.sessionId)
  } catch {
    return undefined
  }
}

async function readOptionalText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return undefined
  }
}

function nonEmptyText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Chat ids whose `chats.json` record says `kind: "p2p"`; unknown kinds are ignored. */
function p2pChatIds(text: string): Set<string> {
  const ids = new Set<string>()
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return ids
  }
  const chats = objectValue(parsed)
  if (chats === undefined) return ids
  for (const [chatId, value] of Object.entries(chats)) {
    if (objectValue(value)?.kind === 'p2p') ids.add(chatId)
  }
  return ids
}

/** Read one journal record's conversation; `key` is `chatId` or `chatId::threadId`. */
function conversationFromRecord(record: Record<string, unknown>): ConversationRef | undefined {
  let chatId = nonEmptyText(record.chatId)
  let threadId = nonEmptyText(record.threadId)
  const key = typeof record.key === 'string' ? record.key : undefined
  if (key !== undefined) {
    const separator = key.indexOf('::')
    if (chatId === undefined) chatId = nonEmptyText(separator === -1 ? key : key.slice(0, separator))
    if (threadId === undefined && separator !== -1) threadId = nonEmptyText(key.slice(separator + 2))
  }
  if (chatId === undefined) return undefined
  return { chatId, ...(threadId === undefined ? {} : { threadId }) }
}

/**
 * Fold the append-only gateway journal into live conversation grants.
 * Candidate records and `replaced` history records are ignored. An `unbind`
 * clears every bot's grant on that conversation, and a bind for a different
 * Session resets the grants to the new owner, matching the gateway's own
 * BindingRegistry semantics.
 * @param text - Contents of binding-state.v2.jsonl.
 * @param defaultBotId - Bot id assigned to legacy records that omit `botId`.
 * @returns the active grants, in journal order.
 */
function activeGatewayBindings(text: string, defaultBotId: string | undefined): GatewayActiveBinding[] {
  const active = new Map<string, GatewayActiveBinding>()
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      continue
    }
    const record = objectValue(raw)
    if (record === undefined) continue
    const op = record.op
    if (op !== 'bind' && op !== 'unbind') continue
    const conversation = conversationFromRecord(record)
    if (conversation === undefined) continue
    let key: string
    try {
      key = conversationKey(conversation)
    } catch {
      continue
    }
    if (op === 'unbind') {
      active.delete(key)
      continue
    }
    if (record.state !== 'active') continue
    const sessionId = nonEmptyText(record.sessionId)
    if (sessionId === undefined) continue
    const botId = nonEmptyText(record.botId) ?? defaultBotId
    if (botId === undefined) continue
    const previous = active.get(key)
    if (previous !== undefined && previous.sessionId !== sessionId) active.delete(key)
    const current = active.get(key)
    if (current === undefined) {
      active.set(key, { conversation, sessionId, botIds: new Set([botId]) })
    } else {
      current.botIds.add(botId)
    }
  }
  return [...active.values()]
}

function normalizeChatId(value: string): string {
  const chatId = typeof value === 'string' ? value.trim() : ''
  if (chatId === '') {
    throw new TypeError('A conversation requires a non-empty chatId.')
  }
  return chatId
}

function normalizeThreadId(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const threadId = typeof value === 'string' ? value.trim() : ''
  if (threadId === '') {
    throw new TypeError('When set, a conversation threadId must be non-empty.')
  }
  return threadId
}

function requireSessionId(value: string): string {
  const sessionId = typeof value === 'string' ? value.trim() : ''
  if (sessionId === '') {
    throw new TypeError('A conversation binding requires a non-empty sessionId.')
  }
  return sessionId
}
