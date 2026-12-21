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
 * `createMemoryConversationDirectory` is the reference implementation: it is
 * what tests use to simulate a bound or unbound conversation, and it is the
 * default the plugin installs until the gateway adapter lands.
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
 * The plugin installs this until the gateway adapter is wired (ticket 02): an
 * unbound directory makes `superagent_notify on` fail with a readable reason
 * instead of recording a subscription that could never send, which keeps the
 * default-off guarantee intact even when no transport is available.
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
