/**
 * The Workbench-owned Feishu binding for the current Portfolio Controller
 * role.
 *
 * The destination of a controller notification is no longer the binding table
 * of the Feishu gateway (`habo-assistant`).  The Workbench persists its own
 * answer to one question: *which dedicated-bot p2p chat belongs to the
 * current controller role?*  The role is the key, never a Session id: the
 * controller Session is resolved from `portfolio-controller.json` on every
 * read, so a rebuilt controller Session keeps reaching the same chat.
 *
 * The dedicated bot is identified by the existing `notify.larkCli.profile`
 * configuration.  An empty profile means "no dedicated bot configured" and
 * therefore stays unbound; the default (main) bot must never be picked up.
 * With a profile configured, the first start may seed the binding from the
 * dedicated bot's current owner p2p chat (`im +chat-list --as user` plus the
 * bot's own `/open-apis/bot/v3/info` open id).  Only a `chat_mode: "p2p"`
 * chat whose `p2p_target_type` is `bot` and whose target is that dedicated
 * bot is accepted: groups, other bots and user p2p chats are refused.
 *
 * Once a state is on disk - bound *or* explicitly unbound - it is the sole
 * truth: a restart never re-discovers or silently restores an old binding.
 * `createControllerFeishuConversationDirectory` exposes the saved p2p through
 * the existing `ConversationDirectory` seam for the current controller
 * Session only.  A missing binding, an explicit unbind, a non-p2p record, an
 * unconfigured profile or a binding that belongs to a different profile all
 * read as unbound (`[]` / `undefined` / `false`).
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { conversationKey } from './conversation-directory.js'
import type {
  ConversationBinding,
  ConversationDirectory,
  ConversationRef,
} from './conversation-directory.js'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionOrigin } from '@deepseek-ai/dsh-session'
import type {
  NotifySubprocessHandle,
  NotifySubprocessOutcome,
  NotifySubprocessRuntime,
} from './notification-lark.js'

/** Version of the Workbench-owned controller Feishu binding file. */
export const CONTROLLER_FEISHU_BINDING_VERSION = 1

/** The role a binding belongs to; Session ids are deliberately not stored. */
export const CONTROLLER_FEISHU_BINDING_ROLE = 'controller'

/** File name of the controller Feishu binding under the plugin data directory. */
export const CONTROLLER_FEISHU_BINDING_FILE = 'controller-feishu-binding.json'

/** How a binding came to be. */
export type ControllerFeishuBindingSource = 'initial' | 'manual'

/**
 * The bound target.  Only a dedicated-bot p2p chat is a binding:
 * `kind: 'p2p'` is persisted so a record that names any other target reads as
 * unbound instead of being handed to notification code.
 */
export interface ControllerFeishuBinding {
  readonly kind: 'p2p'
  readonly conversation: ConversationRef
  /** lark-cli profile that identified the dedicated bot when bound. */
  readonly profile: string
  /** The dedicated bot's open id, when discovery supplied it. */
  readonly botOpenId?: string
  readonly source: ControllerFeishuBindingSource
  /** ISO timestamp of the bind. */
  readonly boundAt: string
}

/** The persisted state when the controller role has a bound p2p chat. */
export interface ControllerFeishuBoundState {
  readonly version: 1
  readonly role: 'controller'
  readonly status: 'bound'
  readonly binding: ControllerFeishuBinding
}

/**
 * The persisted state after an explicit unbind.  It is a real state on disk:
 * an absent file means "never decided" and allows initial discovery, while
 * this record means "remembered unbound" and blocks it forever.
 */
export interface ControllerFeishuUnboundState {
  readonly version: 1
  readonly role: 'controller'
  readonly status: 'unbound'
  readonly unboundAt: string
}

export type ControllerFeishuBindingState =
  | ControllerFeishuBoundState
  | ControllerFeishuUnboundState

export type ControllerFeishuBindingErrorCode =
  | 'invalid-state'
  | 'invalid-request'
  | 'profile-unconfigured'
  | 'not-main-session'
  | 'not-human-source'
  | 'no-current-controller'
  | 'discovery-failed'
  | 'candidate-not-found'

/** A readable refusal of the controller Feishu binding data layer. */
export class ControllerFeishuBindingError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable reason.
   */
  constructor(
    readonly code: ControllerFeishuBindingErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'ControllerFeishuBindingError'
  }
}

/** Absolute path of the Workbench-owned controller Feishu binding file. */
export function controllerFeishuBindingPath(): string {
  return dshPath('data', 'dsh-superagent-workbench', CONTROLLER_FEISHU_BINDING_FILE)
}

/** Input of a bind / rebind.  A binding is one p2p chat, without a thread. */
export interface ControllerFeishuBindInput {
  /** Feishu p2p chat id (`oc_…`). */
  chatId: string
  /** The configured dedicated-bot lark-cli profile; must be non-empty. */
  profile: string
  /** Dedicated bot open id, when known (discovery supplies it). */
  botOpenId?: string
  /** Defaults to `manual` (an explicit bind). */
  source?: ControllerFeishuBindingSource
  /** Injectable clock for deterministic tests. */
  now?: number | string | Date
}

/**
 * Durable store of the controller Feishu binding.
 *
 * Reads are taken fresh from disk on every call; there is no in-process
 * cache, so a bind / unbind takes effect for the next notification question.
 * Writes are serialized and atomic (temporary file renamed over the target).
 */
export class ControllerFeishuBindingStore {
  private tail: Promise<void> = Promise.resolve()

  /**
   * @param file - absolute state file path; defaults to the plugin data file.
   */
  constructor(private readonly file: string = controllerFeishuBindingPath()) {}

  /** Absolute path this store reads and writes. */
  path(): string {
    return this.file
  }

  /**
   * Read the persisted state without creating the file.
   * @returns the state, or undefined when no state has been persisted yet.
   * @throws ControllerFeishuBindingError when the file is invalid.
   */
  async read(): Promise<ControllerFeishuBindingState | undefined> {
    await this.tail
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if (isEnoent(error)) return undefined
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      throw new ControllerFeishuBindingError(
        'invalid-state',
        `superagent-workbench: controller Feishu binding at ${this.file} is not valid JSON.`,
      )
    }
    try {
      return validateControllerFeishuBindingState(parsed)
    } catch (error) {
      if (error instanceof ControllerFeishuBindingError) {
        throw new ControllerFeishuBindingError(
          'invalid-state',
          `superagent-workbench: controller Feishu binding at ${this.file} is invalid: ${error.message}`,
        )
      }
      throw error
    }
  }

  /**
   * Bind (or rebind) the controller role to one dedicated-bot p2p chat.
   * @param input - p2p chat id, dedicated-bot profile and optional metadata.
   * @returns the canonical bound state that was written.
   */
  async bind(input: ControllerFeishuBindInput): Promise<ControllerFeishuBoundState> {
    const chatId = requireChatId(input.chatId)
    const profile = requireProfile(input.profile)
    const source = input.source ?? 'manual'
    if (source !== 'initial' && source !== 'manual') {
      throw new ControllerFeishuBindingError(
        'invalid-request',
        `Unknown controller Feishu binding source: ${String(source)}.`,
      )
    }
    const botOpenId = nonEmptyText(input.botOpenId)
    const state: ControllerFeishuBoundState = {
      version: 1,
      role: 'controller',
      status: 'bound',
      binding: {
        kind: 'p2p',
        conversation: { chatId },
        profile,
        ...(botOpenId === undefined ? {} : { botOpenId }),
        source,
        boundAt: isoTime(input.now),
      },
    }
    return this.enqueue(async () => {
      await this.writeState(state)
      return state
    })
  }

  /**
   * Persist the explicit "unbound" marker.  Later starts must not re-discover
   * the old binding; only an explicit bind may turn the state bound again.
   * @param now - injectable clock for deterministic tests.
   * @returns the unbound state that was written.
   */
  async unbind(now?: number | string | Date): Promise<ControllerFeishuUnboundState> {
    const state: ControllerFeishuUnboundState = {
      version: 1,
      role: 'controller',
      status: 'unbound',
      unboundAt: isoTime(now),
    }
    return this.enqueue(async () => {
      await this.writeState(state)
      return state
    })
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task, task)
    this.tail = next.then(() => undefined, () => undefined)
    return next
  }

  private async writeState(state: ControllerFeishuBindingState): Promise<void> {
    const target = this.file
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
}

/**
 * Validate one persisted controller Feishu binding state.
 * @param value - parsed JSON value from the state file.
 * @returns the canonical state.
 * @throws ControllerFeishuBindingError when the shape or target is invalid.
 */
export function validateControllerFeishuBindingState(value: unknown): ControllerFeishuBindingState {
  if (!isRecord(value)) throw invalidState('the state is not a JSON object')
  if (value.version !== CONTROLLER_FEISHU_BINDING_VERSION) {
    throw invalidState(`unsupported version ${String(value.version)}`)
  }
  if (value.role !== CONTROLLER_FEISHU_BINDING_ROLE) {
    throw invalidState('the record is not for the controller role')
  }
  if (value.status === 'unbound') {
    const unboundAt = nonEmptyText(value.unboundAt)
    if (unboundAt === undefined) throw invalidState('the unbound marker has no unboundAt')
    return { version: 1, role: 'controller', status: 'unbound', unboundAt }
  }
  if (value.status !== 'bound') throw invalidState(`unknown status ${String(value.status)}`)
  return {
    version: 1,
    role: 'controller',
    status: 'bound',
    binding: validateControllerFeishuBinding(value.binding),
  }
}

/**
 * Validate the bound target: only a p2p chat without a thread is accepted.
 * @param value - the persisted binding object.
 * @returns the canonical binding.
 */
export function validateControllerFeishuBinding(value: unknown): ControllerFeishuBinding {
  if (!isRecord(value)) throw invalidState('the binding is not a JSON object')
  if (value.kind !== 'p2p') {
    throw invalidState('only a p2p conversation can be bound to the controller')
  }
  const conversation = isRecord(value.conversation) ? value.conversation : undefined
  const chatId = nonEmptyText(conversation?.chatId)
  if (chatId === undefined) throw invalidState('the binding has no conversation.chatId')
  if (nonEmptyText(conversation?.threadId) !== undefined) {
    throw invalidState('a controller p2p binding cannot carry a threadId')
  }
  const profile = nonEmptyText(value.profile)
  if (profile === undefined) throw invalidState('the binding has no dedicated-bot profile')
  const source = value.source
  if (source !== 'initial' && source !== 'manual') {
    throw invalidState(`unknown binding source ${String(source)}`)
  }
  const boundAt = nonEmptyText(value.boundAt)
  if (boundAt === undefined) throw invalidState('the binding has no boundAt')
  const botOpenId = nonEmptyText(value.botOpenId)
  return {
    kind: 'p2p',
    conversation: { chatId },
    profile,
    ...(botOpenId === undefined ? {} : { botOpenId }),
    source,
    boundAt,
  }
}

/**
 * Read the controller binding that is usable for one configured dedicated-bot
 * profile.  Unbound, explicit-unbound, malformed, non-p2p and other-profile
 * states all read as undefined instead of throwing: a notification question
 * must never fail because the binding file is bad.
 * @param options - the binding store and the current `notify.larkCli.profile`.
 * @returns the usable p2p binding, or undefined when unbound.
 */
export async function readControllerFeishuBinding(options: {
  store: ControllerFeishuBindingStore
  profile: string
}): Promise<ControllerFeishuBinding | undefined> {
  const profile = nonEmptyText(options.profile)
  if (profile === undefined) return undefined
  let state: ControllerFeishuBindingState | undefined
  try {
    state = await options.store.read()
  } catch {
    return undefined
  }
  if (state === undefined || state.status !== 'bound') return undefined
  const binding = state.binding
  if (binding.kind !== 'p2p') return undefined
  if (binding.profile !== profile) return undefined
  return binding
}

/** Options of the Workbench-owned controller Feishu ConversationDirectory. */
export interface ControllerFeishuConversationDirectoryOptions {
  /** Durable controller binding state (read fresh on every call). */
  store: ControllerFeishuBindingStore
  /** Current dedicated-bot lark-cli profile; empty means unbound. */
  profile: string | (() => string)
  /** Current controller Session id, or a reader of portfolio-controller.json. */
  controllerSessionId: string | (() => string | undefined | Promise<string | undefined>)
}

/**
 * Build the Workbench-owned ConversationDirectory adapter.
 *
 * Only the current Portfolio Controller Session's persisted dedicated-bot p2p
 * binding is listed / resolved / sendable.  Every other Session, every other
 * conversation, an empty configured profile and any explicit unbind read as
 * unbound.  The store is read on every call, so bind / unbind changes apply
 * immediately and survive a restart.
 * @param options - binding store, profile reader and controller Session reader.
 * @returns the read-only directory over the Workbench's own binding.
 */
export function createControllerFeishuConversationDirectory(
  options: ControllerFeishuConversationDirectoryOptions,
): ConversationDirectory {
  const readProfile = (): string => {
    try {
      const value = options.profile
      return nonEmptyText(typeof value === 'function' ? value() : value) ?? ''
    } catch {
      return ''
    }
  }
  const readController = async (): Promise<string | undefined> => {
    try {
      const value = options.controllerSessionId
      return nonEmptyText(typeof value === 'function' ? await value() : value)
    } catch {
      return undefined
    }
  }
  const usable = async (): Promise<{ controller: string; binding: ControllerFeishuBinding } | undefined> => {
    const controller = await readController()
    if (controller === undefined) return undefined
    const binding = await readControllerFeishuBinding({ store: options.store, profile: readProfile() })
    if (binding === undefined) return undefined
    return { controller, binding }
  }

  const resolve = async (conversation: ConversationRef): Promise<ConversationBinding | undefined> => {
    try {
      const current = await usable()
      if (current === undefined) return undefined
      if (conversationKey(conversation) !== conversationKey(current.binding.conversation)) {
        return undefined
      }
      return {
        conversation: { chatId: current.binding.conversation.chatId },
        sessionId: current.controller,
      }
    } catch {
      return undefined
    }
  }

  return {
    async listBySession(sessionId): Promise<readonly ConversationBinding[]> {
      try {
        const owner = nonEmptyText(sessionId)
        if (owner === undefined) return []
        const current = await usable()
        if (current === undefined || current.controller !== owner) return []
        return [{
          conversation: { chatId: current.binding.conversation.chatId },
          sessionId: current.controller,
        }]
      } catch {
        return []
      }
    },
    resolve,
    async canSend(conversation: ConversationRef): Promise<boolean> {
      return (await resolve(conversation)) !== undefined
    },
  }
}

/* ------------------------------------------------------------------ */
/* Dedicated-bot owner p2p discovery through lark-cli                  */
/* ------------------------------------------------------------------ */

/** One candidate owner p2p chat of the dedicated bot. */
export interface ControllerFeishuP2pCandidate {
  /** Feishu p2p chat id (`oc_…`). */
  chatId: string
  /** Chat display name as reported by lark-cli, when present. */
  name?: string
}

export type ControllerFeishuDiscoveryFailureCode =
  | 'profile-unconfigured'
  | 'subprocess-unavailable'
  | 'command-not-found'
  | 'command-failed'
  | 'command-timeout'
  | 'invalid-output'

export interface ControllerFeishuDiscoverySuccess {
  readonly ok: true
  /** The dedicated bot's open id resolved from the configured profile. */
  readonly botOpenId: string
  /** Owner p2p chats with the dedicated bot, sorted by chat id. */
  readonly candidates: readonly ControllerFeishuP2pCandidate[]
}

export interface ControllerFeishuDiscoveryFailure {
  readonly ok: false
  readonly code: ControllerFeishuDiscoveryFailureCode
  readonly message: string
}

export type ControllerFeishuDiscoveryResult =
  | ControllerFeishuDiscoverySuccess
  | ControllerFeishuDiscoveryFailure

/** Options of the lark-cli based dedicated-bot p2p discovery. */
export interface ControllerFeishuDiscoveryOptions {
  /** `notify.larkCli.profile`; empty refuses without spawning anything. */
  profile: string
  /** lark-cli executable; defaults to `lark-cli`. */
  command?: string
  /** The Host's subprocess service (`ctx.subprocess`). */
  subprocess?: NotifySubprocessRuntime
  /** Per-invocation timeout in milliseconds. */
  timeoutMs?: number
  /** Working directory of the child; defaults to the Host's cwd. */
  cwd?: string
}

const DEFAULT_LARK_CLI_COMMAND = 'lark-cli'
const DEFAULT_DISCOVERY_TIMEOUT_MS = 15_000
const DISCOVERY_OUTPUT_MAX_BYTES = 8 * 1024 * 1024
const DISCOVERY_TERMINATION_GRACE_MS = 2_000

interface CliSuccess {
  ok: true
  stdout: string
  stderr: string
}

interface CliFailure {
  ok: false
  code: 'command-not-found' | 'command-failed' | 'command-timeout'
  message: string
}

type CliResult = CliSuccess | CliFailure

/**
 * Discover the dedicated bot's owner p2p chats through the official
 * `lark-cli`, without reading any `habo-assistant` data.
 *
 * `api GET /open-apis/bot/v3/info --as bot` resolves the bot's own open id;
 * `im +chat-list --as user --types=p2p` lists the profile owner's p2p chats.
 * A chat is a candidate only when it is a normal `p2p` chat whose
 * `p2p_target_type` is `bot` and whose `p2p_target_id` is that exact bot open
 * id, so groups, p2p chats with other bots or people and ambiguous kinds are
 * refused.  Every failure is a readable value instead of an exception.
 * @param options - profile, lark-cli command and Host subprocess service.
 * @returns candidates on success, or a readable failure code / message.
 */
export async function discoverControllerFeishuP2pCandidates(
  options: ControllerFeishuDiscoveryOptions,
): Promise<ControllerFeishuDiscoveryResult> {
  const profile = nonEmptyText(options.profile)
  if (profile === undefined) {
    return failure(
      'profile-unconfigured',
      'notify.larkCli.profile is not configured: the dedicated Feishu bot is unknown, so the controller Feishu binding stays unbound.',
    )
  }
  const subprocess = options.subprocess
  if (subprocess === undefined) {
    return failure(
      'subprocess-unavailable',
      'The Host has no subprocess service (ctx.subprocess), so lark-cli cannot discover the dedicated bot p2p chat.',
    )
  }
  const command = nonEmptyText(options.command) ?? DEFAULT_LARK_CLI_COMMAND
  const timeoutMs = positiveTimeout(options.timeoutMs)
  const cwd = nonEmptyText(options.cwd) ?? process.cwd()
  const prefix = [command, '--profile', profile]

  const botLookup = await runLarkCli(
    subprocess,
    [...prefix, 'api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot'],
    timeoutMs,
    cwd,
  )
  if (!botLookup.ok) return failure(botLookup.code, `lark-cli bot lookup failed: ${botLookup.message}`)
  const botDocument = parseJsonDocument(botLookup.stdout)
  const botEnvelopeError = envelopeError(botDocument)
  if (botEnvelopeError !== undefined) {
    return failure('command-failed', `lark-cli bot lookup failed: ${botEnvelopeError}`)
  }
  const botRoot = isRecord(botDocument) ? botDocument : undefined
  const botData = isRecord(botRoot?.data) ? botRoot.data : botRoot
  const botOpenId = nonEmptyText(botData?.open_id)
    ?? nonEmptyText(botData?.openId)
    ?? nonEmptyText(botRoot?.open_id)
  if (botOpenId === undefined) {
    return failure(
      'invalid-output',
      'lark-cli bot lookup returned no bot open id; cannot tell the dedicated bot from any other bot.',
    )
  }

  const chatList = await runLarkCli(
    subprocess,
    [
      ...prefix,
      'im', '+chat-list',
      '--as', 'user',
      '--types=p2p',
      '--page-all',
      '--page-size', '100',
      '--format', 'json',
    ],
    timeoutMs,
    cwd,
  )
  if (!chatList.ok) return failure(chatList.code, `lark-cli owner p2p lookup failed: ${chatList.message}`)
  const chatDocument = parseJsonDocument(chatList.stdout)
  const chatEnvelopeError = envelopeError(chatDocument)
  if (chatEnvelopeError !== undefined) {
    return failure('command-failed', `lark-cli owner p2p lookup failed: ${chatEnvelopeError}`)
  }
  const chatRoot = isRecord(chatDocument) ? chatDocument : undefined
  const chatData = isRecord(chatRoot?.data) ? chatRoot.data : chatRoot
  const chats = Array.isArray(chatData?.chats)
    ? chatData.chats
    : Array.isArray(chatRoot?.chats) ? chatRoot.chats : undefined
  if (chats === undefined) {
    return failure('invalid-output', 'lark-cli owner p2p lookup returned no chats list.')
  }

  const candidates = new Map<string, ControllerFeishuP2pCandidate>()
  for (const chat of chats) {
    const candidate = candidateFromChat(chat, botOpenId)
    if (candidate !== undefined && !candidates.has(candidate.chatId)) {
      candidates.set(candidate.chatId, candidate)
    }
  }
  return {
    ok: true,
    botOpenId,
    candidates: [...candidates.values()].sort((left, right) => (
      left.chatId < right.chatId ? -1 : left.chatId > right.chatId ? 1 : 0
    )),
  }
}

/** Result of the one-time initial controller Feishu binding seed. */
export type ControllerFeishuInitializationStatus =
  | 'bound'
  | 'already-bound'
  | 'already-unbound'
  | 'profile-unconfigured'
  | 'no-candidate'
  | 'ambiguous'
  | 'discovery-failed'
  | 'state-invalid'
  | 'write-failed'

/** Outcome of `initializeControllerFeishuBinding`; never an exception. */
export interface ControllerFeishuInitializationResult {
  readonly status: ControllerFeishuInitializationStatus
  readonly message?: string
  readonly binding?: ControllerFeishuBinding
  readonly candidates?: readonly ControllerFeishuP2pCandidate[]
  readonly botOpenId?: string
}

/** Options of the one-time initial controller Feishu binding seed. */
export interface ControllerFeishuInitializationOptions {
  /** Durable binding state. */
  store: ControllerFeishuBindingStore
  /** `notify.larkCli.profile`; empty disables the seed (stays unbound). */
  profile: string
  /** lark-cli executable; defaults to `lark-cli`. */
  command?: string
  subprocess?: NotifySubprocessRuntime
  timeoutMs?: number
  cwd?: string
  /** Injectable clock; defaults to the wall clock. */
  now?: () => number
}

/**
 * Seed the Workbench-owned controller binding once, from the dedicated bot's
 * current owner p2p chat.
 *
 * The seed only happens when **no state exists on disk yet**.  A persisted
 * bound state is kept as-is (no re-discovery), and a persisted unbound marker
 * from an explicit unbind is also kept as-is: the old binding is never
 * restored on a later start.  An empty profile keeps the state unbound.  A
 * discovery failure or a zero / multiple candidate result writes nothing, so
 * a later start may try again; only "exactly one owner p2p of the dedicated
 * bot" is seeded.  The function never throws.
 * @param options - store, profile, lark-cli command and Host subprocess.
 * @returns what happened, with the bound binding or readable reason.
 */
export async function initializeControllerFeishuBinding(
  options: ControllerFeishuInitializationOptions,
): Promise<ControllerFeishuInitializationResult> {
  const profile = nonEmptyText(options.profile)
  if (profile === undefined) return { status: 'profile-unconfigured' }

  let state: ControllerFeishuBindingState | undefined
  try {
    state = await options.store.read()
  } catch (error) {
    return { status: 'state-invalid', message: errorText(error) }
  }
  if (state !== undefined) {
    if (state.status === 'unbound') return { status: 'already-unbound' }
    return { status: 'already-bound', binding: state.binding }
  }

  const discovery = await discoverControllerFeishuP2pCandidates({
    profile,
    ...(options.command === undefined ? {} : { command: options.command }),
    ...(options.subprocess === undefined ? {} : { subprocess: options.subprocess }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  })
  if (!discovery.ok) return { status: 'discovery-failed', message: discovery.message }
  if (discovery.candidates.length === 0) {
    return {
      status: 'no-candidate',
      botOpenId: discovery.botOpenId,
      message: 'No owner p2p chat of the dedicated bot was found; the controller Feishu binding stays unbound.',
    }
  }
  if (discovery.candidates.length > 1) {
    return {
      status: 'ambiguous',
      botOpenId: discovery.botOpenId,
      candidates: discovery.candidates,
      message: 'Several owner p2p chats of the dedicated bot were found; refusing to guess the controller binding.',
    }
  }
  try {
    const written = await options.store.bind({
      chatId: discovery.candidates[0]!.chatId,
      profile,
      botOpenId: discovery.botOpenId,
      source: 'initial',
      ...(options.now === undefined ? {} : { now: options.now() }),
    })
    return { status: 'bound', binding: written.binding }
  } catch (error) {
    return { status: 'write-failed', message: errorText(error) }
  }
}

/* ------------------------------------------------------------------ */
/* Binding management actions (controller-feishu-channel/03)           */
/* ------------------------------------------------------------------ */

/** The Host-observed caller of a binding-management action. */
export interface ControllerFeishuBindingCaller {
  /** Session id the human command was sent to (the acting Session). */
  sessionId: string
  /**
   * Host-observed Session origin.  A `subagent` Session is never a human
   * command source and is refused even when it names the controller Session.
   */
  callerOrigin?: SessionOrigin
}

/** The persisted controller Feishu binding as the management actions expose it. */
export interface ControllerFeishuBindingView {
  chatId: string
  profile: string
  botOpenId?: string
  source: ControllerFeishuBindingSource
  boundAt: string
}

/**
 * Result of `controller-feishu-binding-status`: the current binding plus the
 * dedicated bot's owner p2p candidates.  A candidate discovery failure is a
 * readable `candidatesError` instead of a throw, so the panel can still show
 * the binding that is currently in effect.
 */
export interface ControllerFeishuBindingStatusResult {
  action: 'controller-feishu-binding-status'
  /** True when a dedicated-bot p2p chat is usable for the configured profile. */
  bound: boolean
  /** The persisted state on disk: bound, explicitly unbound, or never decided. */
  state: 'bound' | 'unbound' | 'unset'
  /** Present when `bound` is true: the chat notifications actually go to. */
  binding?: ControllerFeishuBindingView
  /** Present when `bound` is false: readable reason. */
  unboundReason?: string
  /** The configured dedicated-bot profile when non-empty. */
  profile?: string
  /** The dedicated bot's open id, when discovery succeeded. */
  botOpenId?: string
  /** Owner p2p chats of the dedicated bot, sorted by chat id; empty on failure. */
  candidates: readonly ControllerFeishuP2pCandidate[]
  /** Readable reason when the candidate list could not be discovered. */
  candidatesError?: {
    code: ControllerFeishuDiscoveryFailureCode
    message: string
  }
  message: string
}

/** Result of `controller-feishu-binding-bind` (a bind or rebind). */
export interface ControllerFeishuBindingBindResult {
  action: 'controller-feishu-binding-bind'
  bound: true
  state: 'bound'
  binding: ControllerFeishuBindingView
  /** The verified candidate list the chosen chatId was checked against. */
  candidates: readonly ControllerFeishuP2pCandidate[]
  botOpenId: string
  message: string
}

/** Result of `controller-feishu-binding-unbind` (an explicit unbound marker). */
export interface ControllerFeishuBindingUnbindResult {
  action: 'controller-feishu-binding-unbind'
  bound: false
  state: 'unbound'
  unboundAt: string
  message: string
}

/** Options of the controller Feishu binding-management actions. */
export interface ControllerFeishuBindingManagementOptions {
  /** Durable Workbench-owned binding state (read fresh on every call). */
  store: ControllerFeishuBindingStore
  /** `notify.larkCli.profile`; empty means no dedicated bot is configured. */
  profile: string | (() => string)
  /** Current Portfolio Controller Session id, or a reader of portfolio-controller.json. */
  controllerSessionId: string | (() => string | undefined | Promise<string | undefined>)
  /** lark-cli executable; defaults to `lark-cli`. */
  command?: string
  /** The Host's subprocess service (`ctx.subprocess`). */
  subprocess?: NotifySubprocessRuntime
  timeoutMs?: number
  cwd?: string
  /** Injectable clock for deterministic tests. */
  now?: () => number | string | Date
}

/**
 * The three controller Feishu binding-management actions the
 * `superagent-workspace` human command exposes.
 */
export interface ControllerFeishuBindingManagement {
  status(input: ControllerFeishuBindingCaller): Promise<ControllerFeishuBindingStatusResult>
  bind(input: ControllerFeishuBindingCaller & { chatId: string }): Promise<ControllerFeishuBindingBindResult>
  unbind(input: ControllerFeishuBindingCaller): Promise<ControllerFeishuBindingUnbindResult>
}

function readConfiguredProfile(profile: string | (() => string)): string | undefined {
  try {
    const value = profile
    return nonEmptyText(typeof value === 'function' ? value() : value)
  } catch {
    return undefined
  }
}

async function readControllerSessionId(
  controllerSessionId: ControllerFeishuBindingManagementOptions['controllerSessionId'] | undefined,
): Promise<string | undefined> {
  try {
    const value = controllerSessionId
    return nonEmptyText(typeof value === 'function' ? await value() : value)
  } catch {
    return undefined
  }
}

/** Options shared by every binding-operation gate; no caller is named here. */
type ControllerFeishuBindingCoreOptions = Pick<
  ControllerFeishuBindingManagementOptions,
  'store' | 'profile' | 'command' | 'subprocess' | 'timeoutMs' | 'cwd' | 'now'
>

/**
 * The shared status / bind / unbind implementation.  It performs no caller
 * authorization: each public path (the current-controller command and the
 * owner-settings settings route) applies its own gate before calling it.
 */
function createControllerFeishuBindingCore(options: ControllerFeishuBindingCoreOptions) {
  const discover = (profile: string | undefined): Promise<ControllerFeishuDiscoveryResult> => (
    discoverControllerFeishuP2pCandidates({
      profile: profile ?? '',
      ...(options.command === undefined ? {} : { command: options.command }),
      ...(options.subprocess === undefined ? {} : { subprocess: options.subprocess }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    })
  )

  return {
    async status(): Promise<ControllerFeishuBindingStatusResult> {
      const profile = readConfiguredProfile(options.profile)
      const state = await options.store.read()

      let binding: ControllerFeishuBinding | undefined
      let unboundReason: string | undefined
      if (state === undefined) {
        unboundReason = 'No controller Feishu binding has been saved yet.'
      } else if (state.status === 'unbound') {
        unboundReason = `The controller Feishu binding is explicitly unbound (since ${state.unboundAt}).`
      } else if (profile === undefined) {
        unboundReason = 'notify.larkCli.profile is not configured: the dedicated Feishu bot is unknown, so the saved '
          + 'binding is not usable.'
      } else if (state.binding.profile !== profile) {
        unboundReason = `The saved binding belongs to lark-cli profile ${JSON.stringify(state.binding.profile)}; the `
          + `configured dedicated-bot profile is ${JSON.stringify(profile)}.`
      } else {
        binding = state.binding
      }

      const discovery = await discover(profile)
      let candidates: readonly ControllerFeishuP2pCandidate[] = []
      let candidatesError: ControllerFeishuBindingStatusResult['candidatesError']
      let botOpenId: string | undefined
      if (discovery.ok) {
        candidates = discovery.candidates
        botOpenId = discovery.botOpenId
      } else {
        candidatesError = { code: discovery.code, message: discovery.message }
      }

      const parts: string[] = []
      if (binding !== undefined) {
        parts.push(
          `Controller Feishu binding: chat ${binding.conversation.chatId} (profile ${binding.profile}, `
            + `source ${binding.source}, bound at ${binding.boundAt}).`,
        )
      } else {
        parts.push(`Controller Feishu binding: unbound — ${unboundReason ?? 'unknown reason'}`)
      }
      if (candidatesError !== undefined) {
        parts.push(`Candidates unavailable: ${candidatesError.message}`)
      } else if (candidates.length === 0) {
        parts.push('Candidates: none — no owner p2p chat of the dedicated bot was found.')
      } else {
        parts.push(`Candidates: ${candidates.map(candidate => (
          candidate.name === undefined ? candidate.chatId : `${candidate.chatId} (${candidate.name})`
        )).join(', ')}.`)
      }
      return {
        action: 'controller-feishu-binding-status',
        bound: binding !== undefined,
        state: state === undefined ? 'unset' : state.status,
        ...(binding === undefined ? {} : { binding: controllerFeishuBindingView(binding) }),
        ...(unboundReason === undefined ? {} : { unboundReason }),
        ...(profile === undefined ? {} : { profile }),
        ...(botOpenId === undefined ? {} : { botOpenId }),
        candidates,
        ...(candidatesError === undefined ? {} : { candidatesError }),
        message: parts.join(' '),
      }
    },

    async bind(request: { chatId: string | undefined }): Promise<ControllerFeishuBindingBindResult> {
      const chatId = nonEmptyText(request.chatId)
      if (chatId === undefined) {
        throw new ControllerFeishuBindingError(
          'invalid-request',
          'invalid-request: controller-feishu-binding-bind requires a non-empty chatId.',
        )
      }
      const profile = readConfiguredProfile(options.profile)
      if (profile === undefined) {
        throw new ControllerFeishuBindingError(
          'profile-unconfigured',
          'notify.larkCli.profile is not configured: the dedicated Feishu bot is unknown, so the controller Feishu '
            + 'binding cannot be changed.',
        )
      }
      const discovery = await discover(profile)
      if (!discovery.ok) {
        throw new ControllerFeishuBindingError(
          'discovery-failed',
          `Cannot bind the controller Feishu chat: ${discovery.message}`,
        )
      }
      if (!discovery.candidates.some(candidate => candidate.chatId === chatId)) {
        throw new ControllerFeishuBindingError(
          'candidate-not-found',
          `chatId ${JSON.stringify(chatId)} is not an owner p2p chat of the dedicated bot for profile `
            + `${JSON.stringify(profile)}; the controller Feishu binding was not changed.`,
        )
      }
      const written = await options.store.bind({
        chatId,
        profile,
        botOpenId: discovery.botOpenId,
        source: 'manual',
        ...(options.now === undefined ? {} : { now: options.now() }),
      })
      return {
        action: 'controller-feishu-binding-bind',
        bound: true,
        state: 'bound',
        binding: controllerFeishuBindingView(written.binding),
        candidates: discovery.candidates,
        botOpenId: discovery.botOpenId,
        message: `Controller Feishu binding saved: chat ${chatId} (profile ${profile}).`,
      }
    },

    async unbind(): Promise<ControllerFeishuBindingUnbindResult> {
      const written = await options.store.unbind(options.now === undefined ? undefined : options.now())
      return {
        action: 'controller-feishu-binding-unbind',
        bound: false,
        state: 'unbound',
        unboundAt: written.unboundAt,
        message: 'Controller Feishu binding unbound: the explicit unbound marker is saved and stays after a restart '
          + 'until an explicit bind.',
      }
    },
  }
}

/**
 * Build the controller Feishu binding-management actions.
 *
 * These are **human slash-command** actions: the command registry is the only
 * entry point and no model-facing tool exposes them.  Every action still
 * re-checks the Host-observed facts: a subagent-origin Session is refused as a
 * non-human source, and only the *current* Portfolio Controller Session (read
 * from `portfolio-controller.json` on every call) may read or write the
 * binding.  Every other Session is refused before any discovery or write.
 *
 * `bind` (or rebind) only accepts a chatId that discovery just confirmed as a
 * dedicated-bot owner p2p chat: groups, other bots and user p2p chats can never
 * be bound.  A missing lark-cli, a failed list command or an unconfigured
 * profile is a readable refusal that changes nothing.  `unbind` needs no
 * discovery: it always writes the explicit unbound marker (which a later start
 * keeps instead of re-discovering an old binding).
 * @param options - durable store, current profile / controller Session and lark-cli access.
 * @returns the status / bind / unbind operations.
 */
export function createControllerFeishuBindingManagement(
  options: ControllerFeishuBindingManagementOptions,
): ControllerFeishuBindingManagement {
  const core = createControllerFeishuBindingCore(options)
  const authorize = async (input: ControllerFeishuBindingCaller): Promise<void> => {
    if (input.callerOrigin === 'subagent') {
      throw new ControllerFeishuBindingError(
        'not-human-source',
        'not-human-source: only a human superagent-workspace command in the current Portfolio Controller Session can '
          + 'read or change the controller Feishu binding; a subagent Session is refused.',
      )
    }
    const sessionId = nonEmptyText(input.sessionId)
    const controller = await readControllerSessionId(options.controllerSessionId)
    if (sessionId === undefined || controller === undefined || sessionId !== controller) {
      throw new ControllerFeishuBindingError(
        'not-main-session',
        `not-main-session: Session ${JSON.stringify(sessionId ?? '')} is not the current Portfolio Controller; only a `
          + 'human superagent-workspace command in the Portfolio Controller Session can read or change the controller '
          + 'Feishu binding.',
      )
    }
  }

  return {
    async status(input) {
      await authorize(input)
      return await core.status()
    },

    async bind(input) {
      await authorize(input)
      return await core.bind({ chatId: input.chatId })
    },

    async unbind(input) {
      await authorize(input)
      return await core.unbind()
    },
  }
}

/** Result of the owner-settings binding status read. */
export interface ControllerFeishuBindingOwnerStatusResult extends ControllerFeishuBindingStatusResult {
  /**
   * True when a current Portfolio Controller Session is recorded in
   * `portfolio-controller.json`.  Bind / rebind is refused while this is
   * false; the status itself stays readable.
   */
  controllerAvailable: boolean
  /** The current controller Session id, when one exists (the bind target). */
  controllerSessionId?: string
}

/**
 * The owner-settings binding operations used by the Host settings route.
 * They take no caller Session: the Host settings route enforces owner
 * authorization before calling them.
 */
export interface ControllerFeishuBindingOwnerSettings {
  /** Read the persisted binding and the dedicated-bot p2p candidates. */
  status(): Promise<ControllerFeishuBindingOwnerStatusResult>
  /** Bind / rebind the current controller role to one verified p2p candidate. */
  bind(input: { chatId: string }): Promise<ControllerFeishuBindingBindResult>
  /** Persist the explicit unbound marker (works even without a current controller). */
  unbind(): Promise<ControllerFeishuBindingUnbindResult>
}

/** Options of the owner-settings binding operations. */
export type ControllerFeishuBindingOwnerSettingsOptions =
  Omit<ControllerFeishuBindingManagementOptions, 'controllerSessionId'> & {
    /**
     * Current Portfolio Controller Session id, or a reader of
     * `portfolio-controller.json`.  Omitted / empty means no current
     * controller: status stays readable, bind is refused and unbind still
     * writes the explicit unbound marker.
     */
    controllerSessionId?: ControllerFeishuBindingManagementOptions['controllerSessionId']
  }

/**
 * Build the controller Feishu binding operations for the owner-facing Host
 * settings path.
 *
 * Unlike `createControllerFeishuBindingManagement`, no caller Session is
 * required: the binding still targets the **current** controller role (the
 * session id is read fresh from `portfolio-controller.json` on every call),
 * and owner authorization is enforced by the Host settings route that calls
 * these operations.  The bind / rebind / unbind semantics are the same shared
 * core as the command path: only a discovered dedicated-bot owner p2p chat can
 * be bound, and every failure leaves the persisted binding untouched.
 *
 * - `status` is always readable; it reports `controllerAvailable` so the
 *   settings UI can disable binding while no current controller exists.
 * - `bind` is refused with `no-current-controller` when no current controller
 *   is recorded, before any discovery or write.
 * - `unbind` needs neither a controller nor discovery and always writes the
 *   explicit unbound marker.
 * @param options - durable store, current profile / controller reader and lark-cli access.
 * @returns the owner-settings status / bind / unbind operations.
 */
export function createControllerFeishuBindingOwnerSettings(
  options: ControllerFeishuBindingOwnerSettingsOptions,
): ControllerFeishuBindingOwnerSettings {
  const core = createControllerFeishuBindingCore(options)
  const currentController = (): Promise<string | undefined> => readControllerSessionId(options.controllerSessionId)

  return {
    async status() {
      const result = await core.status()
      const controller = await currentController()
      if (controller === undefined) {
        return {
          ...result,
          controllerAvailable: false,
          message: `${result.message} No current Portfolio Controller is recorded, so the binding cannot be changed `
            + 'until one exists.',
        }
      }
      return { ...result, controllerAvailable: true, controllerSessionId: controller }
    },

    async bind(input) {
      const controller = await currentController()
      if (controller === undefined) {
        throw new ControllerFeishuBindingError(
          'no-current-controller',
          'no-current-controller: no current Portfolio Controller is recorded, so the controller Feishu binding '
            + 'cannot be bound or rebound; the saved binding was not changed.',
        )
      }
      return await core.bind({ chatId: input.chatId })
    },

    async unbind() {
      return await core.unbind()
    },
  }
}

/** The plugin settings needed by the binding-management actions. */
export interface ControllerFeishuBindingHostSettings {
  /** `notify.larkCli.profile`; empty when no dedicated bot is configured. */
  readonly profile: string
  /** `notify.larkCli.command`; undefined falls back to the `lark-cli` default. */
  readonly command?: string
}

function larkCliSettingsOf(config: unknown): ControllerFeishuBindingHostSettings | undefined {
  if (!isRecord(config)) return undefined
  const notify = config.notify
  if (!isRecord(notify)) return undefined
  const larkCli = notify.larkCli
  if (!isRecord(larkCli)) return undefined
  const profile = typeof larkCli.profile === 'string' ? larkCli.profile : ''
  const command = nonEmptyText(larkCli.command)
  return { profile, ...(command === undefined ? {} : { command }) }
}

/**
 * Read this plugin's `notify.larkCli` settings from the Host context.  The
 * command registrations live in the workspace domain, which was built before
 * the notification runtime, so the validated plugin config is read from the
 * Cordis fiber (`effectiveConfig`) with the loader entry as a fallback.  A
 * context that carries neither simply reports an unconfigured profile.
 * @param ctx - Host context the plugin was applied with.
 * @returns the dedicated-bot profile and lark-cli command, when configured.
 */
export function controllerFeishuBindingHostSettings(
  ctx: Context | undefined,
): ControllerFeishuBindingHostSettings {
  if (ctx === undefined) return { profile: '' }
  try {
    const own = larkCliSettingsOf(ctx.fiber?.effectiveConfig)
    if (own !== undefined) return own
  } catch {
    // Fall through to the loader lookup below.
  }
  try {
    const loader = ctx.get('loader') as {
      entries?: () => Iterable<{
        options?: { readonly name?: unknown; readonly config?: unknown }
        fiber?: { readonly effectiveConfig?: unknown }
      }>
    } | undefined
    if (loader !== undefined && typeof loader.entries === 'function') {
      for (const entry of loader.entries()) {
        const name = entry.options?.name
        if (typeof name !== 'string'
          || !(name === 'dsh-superagent-workbench' || name.endsWith('/dsh-superagent-workbench'))) continue
        const settings = larkCliSettingsOf(entry.fiber?.effectiveConfig ?? entry.options?.config)
        if (settings !== undefined) return settings
      }
    }
  } catch {
    // An unavailable loader falls back to an unconfigured profile.
  }
  return { profile: '' }
}

function controllerFeishuBindingView(binding: ControllerFeishuBinding): ControllerFeishuBindingView {
  return {
    chatId: binding.conversation.chatId,
    profile: binding.profile,
    ...(binding.botOpenId === undefined ? {} : { botOpenId: binding.botOpenId }),
    source: binding.source,
    boundAt: binding.boundAt,
  }
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function failure(code: ControllerFeishuDiscoveryFailureCode, message: string): ControllerFeishuDiscoveryFailure {
  return { ok: false, code, message }
}

function candidateFromChat(value: unknown, botOpenId: string): ControllerFeishuP2pCandidate | undefined {
  if (!isRecord(value)) return undefined
  const chatId = nonEmptyText(value.chat_id) ?? nonEmptyText(value.chatId)
  if (chatId === undefined) return undefined
  const mode = nonEmptyText(value.chat_mode) ?? nonEmptyText(value.chat_type)
    ?? nonEmptyText(value.chatMode) ?? nonEmptyText(value.chatType)
  if (mode !== 'p2p') return undefined
  const targetType = nonEmptyText(value.p2p_target_type) ?? nonEmptyText(value.p2pTargetType)
  if (targetType !== 'bot') return undefined
  const targetId = nonEmptyText(value.p2p_target_id) ?? nonEmptyText(value.p2pTargetId)
  if (targetId !== botOpenId) return undefined
  const status = nonEmptyText(value.chat_status) ?? nonEmptyText(value.chatStatus)
  if (status !== undefined && status !== 'normal') return undefined
  const name = nonEmptyText(value.name)
  return { chatId, ...(name === undefined ? {} : { name }) }
}

function parseJsonDocument(text: string): unknown {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    // Some CLIs write a log line before the JSON document. Try the outermost
    // object / array instead of giving up on the fallback.
  }
  const start = trimmed.search(/[{[]/u)
  if (start < 0) return undefined
  const end = Math.max(trimmed.lastIndexOf('}'), trimmed.lastIndexOf(']'))
  if (end < start) return undefined
  try {
    return JSON.parse(trimmed.slice(start, end + 1)) as unknown
  } catch {
    return undefined
  }
}

function envelopeError(document: unknown): string | undefined {
  if (!isRecord(document)) return 'lark-cli returned no JSON object'
  if (document.ok === false) {
    const error = isRecord(document.error) ? document.error : undefined
    return nonEmptyText(error?.message) ?? nonEmptyText(document.message) ?? 'lark-cli reported ok=false'
  }
  return undefined
}

async function runLarkCli(
  subprocess: NotifySubprocessRuntime,
  argv: readonly string[],
  timeoutMs: number,
  cwd: string,
): Promise<CliResult> {
  const controller = new AbortController()
  let handle: NotifySubprocessHandle
  try {
    handle = subprocess.spawn({
      argv,
      cwd,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: DISCOVERY_OUTPUT_MAX_BYTES },
        stderr: { maxBytes: DISCOVERY_OUTPUT_MAX_BYTES },
      },
      graceMs: DISCOVERY_TERMINATION_GRACE_MS,
      signal: controller.signal,
    })
  } catch (error) {
    return {
      ok: false,
      code: isNotFound(error) ? 'command-not-found' : 'command-failed',
      message: errorText(error),
    }
  }

  type Race =
    | { kind: 'done'; outcome: NotifySubprocessOutcome }
    | { kind: 'rejected'; error: unknown }
    | { kind: 'timeout' }

  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const completion: Promise<Race> = handle.done.then(
      outcome => ({ kind: 'done', outcome }),
      error => ({ kind: 'rejected', error }),
    )
    const timeout = new Promise<Race>((resolve) => {
      timer = setTimeout(() => {
        controller.abort()
        try {
          handle.terminate()
        } catch {
          // Termination is best effort; the aborted signal already started
          // the provider's own termination procedure.
        }
        resolve({ kind: 'timeout' })
      }, timeoutMs)
    })
    const raced = await Promise.race([completion, timeout])
    if (raced.kind === 'timeout') {
      return {
        ok: false,
        code: 'command-timeout',
        message: `lark-cli timed out after ${timeoutMs}ms`,
      }
    }
    if (raced.kind === 'rejected') {
      return {
        ok: false,
        code: isNotFound(raced.error) ? 'command-not-found' : 'command-failed',
        message: errorText(raced.error),
      }
    }
    const stdout = collectedText(handle, 'stdout')
    const stderr = collectedText(handle, 'stderr')
    if (raced.outcome.exitCode !== 0) {
      const output = [stderr.trim(), stdout.trim()].filter(part => part !== '').join('\n')
      return {
        ok: false,
        code: 'command-failed',
        message: output === ''
          ? `lark-cli exited with ${raced.outcome.exitCode === null
            ? `signal ${raced.outcome.signal ?? 'unknown'}`
            : `code ${raced.outcome.exitCode}`}`
          : output,
      }
    }
    return { ok: true, stdout, stderr }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function collectedText(handle: NotifySubprocessHandle, stream: 'stdout' | 'stderr'): string {
  try {
    return handle.collected[stream]?.readFrom(0).text ?? ''
  } catch {
    return ''
  }
}

function invalidState(message: string): ControllerFeishuBindingError {
  return new ControllerFeishuBindingError('invalid-state', message)
}

function requireChatId(value: unknown): string {
  const chatId = nonEmptyText(value)
  if (chatId === undefined) {
    throw new ControllerFeishuBindingError('invalid-request', 'A controller Feishu binding requires a non-empty chatId.')
  }
  return chatId
}

function requireProfile(value: unknown): string {
  const profile = nonEmptyText(value)
  if (profile === undefined) {
    throw new ControllerFeishuBindingError(
      'profile-unconfigured',
      'notify.larkCli.profile is not configured: the dedicated Feishu bot is unknown, so the controller cannot be bound.',
    )
  }
  return profile
}

function isoTime(value?: number | string | Date): string {
  const date = value === undefined ? new Date() : value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) {
    throw new ControllerFeishuBindingError('invalid-request', `Invalid controller Feishu binding timestamp: ${String(value)}.`)
  }
  return date.toISOString()
}

function positiveTimeout(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : DEFAULT_DISCOVERY_TIMEOUT_MS
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function isEnoent(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT'
}

function isNotFound(error: unknown): boolean {
  return isEnoent(error)
    || (error instanceof Error && /\bENOENT\b/u.test(error.message))
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
