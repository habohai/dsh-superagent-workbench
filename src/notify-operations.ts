/**
 * Notification operations: the policy layer between the model-facing
 * `superagent_notify` tool and the durable `NotificationStore`.
 *
 * This module owns the four rules ticket 01 must get right:
 *
 * 1. **Default off** — `needsSend` is false with no subscription, and it only
 *    reads state, so a suppressed event has no send side effect.
 * 2. **Human-only subscriptions** — `on` refuses a declared non-human source
 *    *and* a Session the Host observed as `subagent`, with a readable reason.
 * 3. **Bindings live behind `ConversationDirectory`** — subscription
 *    resolution (`on`) and pre-send validation (`needsSend`) ask the
 *    directory, never the notification data model.
 * 4. **Dedupe by state version** — the same
 *    `(chatId, workspace, feature, eventKind)` is suppressed while its state
 *    version is unchanged, including after a restart because `lastSent` is
 *    persisted.
 *
 * Sending, event detection, coalescing, rate limiting and quiet hours are
 * tickets 02–05; nothing here renders or sends a message.
 */

import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isFeatureArchiveDirectoryName } from './feature-archive.js'
import type { SessionOrigin } from '@deepseek-ai/dsh-session'
import {
  conversationKey,
  conversationLabel,
} from './conversation-directory.js'
import type { ConversationBinding, ConversationDirectory, ConversationRef } from './conversation-directory.js'
import type { HostLanguage } from './host-language.js'
import {
  findSubscription,
  matchingSubscriptions,
  notificationMarkSent,
  notificationNeedsSend,
  parseDedupeKey,
  subscribe,
  unsubscribe,
} from './notification-store.js'
import type {
  NotificationKey,
  NotificationStore,
  NotificationSubscription,
  NotifyActor,
  NotifyEventKind,
} from './notification-store.js'
import { normalizeTaskFeature } from './task-operations.js'

/** Stable machine codes for notification policy refusals. */
export type NotifyOperationCode =
  | 'notify-non-human-source'
  | 'notify-invalid-request'
  | 'notify-feature-not-found'
  | 'notify-conversation-unbound'
  | 'notify-conversation-ambiguous'

/** A readable notification policy refusal. */
export class NotifyOperationError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable, already localized reason.
   * @param details - optional structured facts.
   */
  constructor(
    readonly code: NotifyOperationCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'NotifyOperationError'
  }
}

/** Dependencies of the notification operations. */
export interface NotifyOperationsDeps {
  /** Durable notification state. */
  store: NotificationStore
  /** The only binding/resolution surface used here. */
  directory: ConversationDirectory
  /** Output language for messages and refusals; defaults to English. */
  language?: HostLanguage
  /** Injectable clock, used by tests and deterministic callers. */
  now?: () => number
}

/** Common input of `on` / `off` / `status`. */
export interface NotifyRequestBase {
  /** Session that owns the conversation binding (`superagent_notify` caller). */
  sessionId: string
  /** Absolute bound Workspace root. */
  workspace: string
  /** Optional explicit conversation; otherwise the Session's single bound one is used. */
  conversation?: ConversationRef
}

/** Input for `on`. */
export interface EnableNotifyInput extends NotifyRequestBase {
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** Declared source of the subscription. */
  by: NotifyActor
  /**
   * Host-observed Session origin. `subagent` is never a human source, so the
   * subscription is refused even when the argument claims `by: 'human'`.
   */
  callerOrigin?: SessionOrigin
}

/** Result of `on`. */
export interface EnableNotifyResult {
  action: 'on'
  created: boolean
  workspace: string
  feature: string
  subscription: NotificationSubscription
  message: string
}

/** Input for `off`. */
export interface DisableNotifyInput extends NotifyRequestBase {
  /** Feature directory name under `.scratch/`. */
  feature: string
}

/** Result of `off`. */
export interface DisableNotifyResult {
  action: 'off'
  workspace: string
  feature: string
  removed: NotificationSubscription[]
  message: string
}

/** Input for `status` (always read-only). */
export interface NotifyStatusInput extends NotifyRequestBase {
  /** Optional feature filter. */
  feature?: string
}

/** One `lastSent` entry as `status` reports it. */
export interface NotifyLastSentEntry {
  /** Raw `lastSent` map key. */
  key: string
  /** The state version last sent for that key. */
  version: string
  /** Decoded dedupe identity; `status` only reports decodable entries. */
  chatId: string
  workspace: string
  feature: string
  eventKind: NotifyEventKind
}

/** Result of `status`. */
export interface NotifyStatusResult {
  action: 'status'
  workspace: string
  feature?: string
  subscriptions: NotificationSubscription[]
  lastSent: NotifyLastSentEntry[]
  message: string
}

/** The notification policy surface used by the tool and by later tickets. */
export interface NotifyOperations {
  /** Enable notifications for one feature in one bound conversation. */
  on(input: EnableNotifyInput): Promise<EnableNotifyResult>
  /** Disable notifications for one feature (all its conversations when unqualified). */
  off(input: DisableNotifyInput): Promise<DisableNotifyResult>
  /** Read subscriptions and the recorded send versions; never writes. */
  status(input: NotifyStatusInput): Promise<NotifyStatusResult>
  /** Whether one event still needs a send (subscription + binding + version). */
  needsSend(key: NotificationKey, version: string): Promise<boolean>
  /** Record the state version sent for one subscribed event. */
  markSent(key: NotificationKey, version: string): Promise<boolean>
}

/**
 * Build the notification operations bound to a store and a directory.
 * @param deps - durable store, binding directory, language and clock.
 * @returns the operations surface.
 */
export function createNotifyOperations(deps: NotifyOperationsDeps): NotifyOperations {
  const language: HostLanguage = deps.language ?? 'en'
  const now = deps.now ?? (() => Date.now())

  return {
    async on(input) {
      const workspace = requireWorkspace(input.workspace, language)
      const feature = requireFeature(input.feature, language)
      const sessionId = requireSession(input.sessionId, language)
      if (input.by !== 'human' || input.callerOrigin === 'subagent') {
        throw nonHumanRefusal(language, feature, input.by, input.callerOrigin)
      }
      const available = await availableFeatures(workspace)
      if (!(await featureExists(workspace, feature))) {
        throw new NotifyOperationError(
          'notify-feature-not-found',
          language === 'zh'
            ? `未找到 feature ${JSON.stringify(feature)}：${workspace} 下没有 .scratch/${feature} 目录。现有 feature：${available.length === 0 ? '（无）' : available.join('、')}。`
            : `Feature ${JSON.stringify(feature)} was not found: ${workspace} has no .scratch/${feature} directory. Existing features: ${available.length === 0 ? '(none)' : available.join(', ')}.`,
          { workspace, feature, available },
        )
      }
      const selected = await resolveConversation(deps.directory, sessionId, input.conversation, language)
      const at = new Date(now()).toISOString()
      const result = await deps.store.run(state => subscribe(state, {
        chatId: selected.conversation.chatId,
        ...(selected.conversation.threadId === undefined ? {} : { threadId: selected.conversation.threadId }),
        workspace,
        feature,
        by: 'human',
        at,
      }))
      const target = conversationLabel(selected.conversation, language)
      return {
        action: 'on',
        created: result.created,
        workspace,
        feature,
        subscription: result.subscription,
        message: language === 'zh'
          ? (result.created
            ? `已为 feature ${JSON.stringify(feature)} 在 ${target}（${workspace}）开启通知；订阅来源 human。`
            : `feature ${JSON.stringify(feature)} 在 ${target}（${workspace}）已经订阅过通知，未重复写入；订阅来源 human。`)
          : (result.created
            ? `Notifications are on for feature ${JSON.stringify(feature)} in ${target} (${workspace}); the subscription source is human.`
            : `Feature ${JSON.stringify(feature)} was already subscribed in ${target} (${workspace}); no duplicate record was written. The subscription source is human.`),
      }
    },

    async off(input) {
      const workspace = requireWorkspace(input.workspace, language)
      const feature = requireFeature(input.feature, language)
      const conversation = input.conversation === undefined
        ? undefined
        : requireConversation(input.conversation, language)
      const removed = await deps.store.run((state) => {
        const targets = conversation === undefined
          ? state.subscriptions.filter(subscription => subscription.workspace === workspace
            && subscription.feature === feature)
          : [findSubscription(state, {
            chatId: conversation.chatId,
            ...(conversation.threadId === undefined ? {} : { threadId: conversation.threadId }),
            workspace,
            feature,
          })].filter((subscription): subscription is NotificationSubscription => subscription !== undefined)
        for (const target of targets) {
          unsubscribe(state, {
            chatId: target.chatId,
            ...(target.threadId === undefined ? {} : { threadId: target.threadId }),
            workspace: target.workspace,
            feature: target.feature,
          })
        }
        return targets
      })
      const scope = language === 'zh'
        ? `feature ${JSON.stringify(feature)}（${workspace}）`
        : `feature ${JSON.stringify(feature)} (${workspace})`
      return {
        action: 'off',
        workspace,
        feature,
        removed,
        message: removed.length === 0
          ? (language === 'zh'
            ? `${scope} 没有通知订阅，无需关闭；通知仍保持默认关闭。`
            : `There was no notification subscription for ${scope}; nothing to turn off. Notifications stay off by default.`)
          : (language === 'zh'
            ? `已关闭 ${scope} 的 ${removed.length} 条通知订阅。`
            : `Turned off ${removed.length} notification subscription(s) for ${scope}.`),
      }
    },

    async status(input) {
      const workspace = requireWorkspace(input.workspace, language)
      const feature = input.feature === undefined ? undefined : requireFeature(input.feature, language)
      const conversation = input.conversation === undefined
        ? undefined
        : requireConversation(input.conversation, language)
      const state = await deps.store.read()
      const chatFilter = conversation?.chatId
      const threadFilter = conversation?.threadId
      const subscriptions = state.subscriptions.filter(subscription => subscription.workspace === workspace
        && (feature === undefined || subscription.feature === feature)
        && (chatFilter === undefined || subscription.chatId === chatFilter)
        && (threadFilter === undefined || subscription.threadId === threadFilter))
      const lastSent: NotifyLastSentEntry[] = []
      for (const [key, version] of Object.entries(state.lastSent)) {
        const decoded = parseDedupeKey(key)
        if (decoded === undefined) continue
        if (decoded.workspace !== workspace) continue
        if (feature !== undefined && decoded.feature !== feature) continue
        if (chatFilter !== undefined && decoded.chatId !== chatFilter) continue
        lastSent.push({
          key,
          version,
          chatId: decoded.chatId,
          workspace: decoded.workspace,
          feature: decoded.feature,
          eventKind: decoded.eventKind,
        })
      }
      lastSent.sort((left, right) => left.key.localeCompare(right.key))

      const lines: string[] = []
      if (language === 'zh') {
        lines.push(`通知状态（${workspace}）：`)
        if (subscriptions.length === 0) {
          lines.push('- 订阅：无。通知默认关闭，不会产生任何发送。')
        } else {
          lines.push(`- 订阅：${subscriptions.length} 条（来源均为 human）。`)
          for (const subscription of subscriptions) {
            lines.push(`  - feature ${JSON.stringify(subscription.feature)} → ${conversationLabel(subscription, language)}（${subscription.at}）`)
          }
        }
        if (lastSent.length === 0) {
          lines.push('- 最近发送记录：无（去重表为空）。')
        } else {
          lines.push(`- 最近发送记录：${lastSent.length} 条（同一状态版本不会重发）。`)
          for (const entry of lastSent) {
            lines.push(`  - ${conversationLabel({ chatId: entry.chatId }, language)} · feature ${JSON.stringify(entry.feature)} · ${entry.eventKind} · 版本 ${entry.version}`)
          }
        }
      } else {
        lines.push(`Notification status (${workspace}):`)
        if (subscriptions.length === 0) {
          lines.push('- Subscriptions: none. Notifications are off by default and nothing is sent.')
        } else {
          lines.push(`- Subscriptions: ${subscriptions.length} (all recorded with source human).`)
          for (const subscription of subscriptions) {
            lines.push(`  - feature ${JSON.stringify(subscription.feature)} -> ${conversationLabel(subscription, language)} (${subscription.at})`)
          }
        }
        if (lastSent.length === 0) {
          lines.push('- Recent sends: none (the dedupe table is empty).')
        } else {
          lines.push(`- Recent sends: ${lastSent.length} recorded state version(s); an unchanged version is not re-sent.`)
          for (const entry of lastSent) {
            lines.push(`  - ${conversationLabel({ chatId: entry.chatId }, language)} · feature ${JSON.stringify(entry.feature)} · ${entry.eventKind} · version ${entry.version}`)
          }
        }
      }
      return {
        action: 'status',
        workspace,
        ...(feature === undefined ? {} : { feature }),
        subscriptions,
        lastSent,
        message: lines.join('\n'),
      }
    },

    async needsSend(key, version) {
      const state = await deps.store.read()
      if (!notificationNeedsSend(state, key, version)) return false
      const sendable = await Promise.all(matchingSubscriptions(state, key)
        .map(subscription => deps.directory.canSend({
          chatId: subscription.chatId,
          ...(subscription.threadId === undefined ? {} : { threadId: subscription.threadId }),
        })))
      return sendable.some(Boolean)
    },

    async markSent(key, version) {
      return await deps.store.run(state => notificationMarkSent(state, key, version))
    },
  }
}

/**
 * Resolve the delivery conversation for `on` through the directory.
 *
 * An explicit chat/thread must be one of the calling Session's bindings; with
 * no explicit choice the Session must have exactly one binding, so an
 * ambiguous Session is asked to name it instead of guessing a recipient.
 */
async function resolveConversation(
  directory: ConversationDirectory,
  sessionId: string,
  requested: ConversationRef | undefined,
  language: HostLanguage,
): Promise<ConversationBinding> {
  const bindings = await directory.listBySession(sessionId)
  if (bindings.length === 0) {
    throw new NotifyOperationError(
      'notify-conversation-unbound',
      language === 'zh'
        ? `当前会话（${sessionId}）没有绑定任何群/话题，无法开启通知。请先把该会话绑定到一个群或话题，再由人显式要求开启通知。`
        : `Session ${sessionId} is not bound to any conversation, so notifications cannot be enabled. Bind this Session to a chat or thread first, then ask a human to enable notifications explicitly.`,
      { sessionId },
    )
  }
  const labels = bindings.map(binding => conversationLabel(binding.conversation, language))
  if (requested === undefined) {
    if (bindings.length > 1) {
      throw new NotifyOperationError(
        'notify-conversation-ambiguous',
        language === 'zh'
          ? `当前会话绑定了多个群/话题（${labels.join('、')}），请用 chatId（和 threadId）指定要通知哪一个。`
          : `Session ${sessionId} is bound to several conversations (${labels.join(', ')}); name chatId (and threadId) to choose the one to notify.`,
        { sessionId, conversations: labels },
      )
    }
    const only = bindings[0]
    if (!(await directory.canSend(only.conversation))) {
      throw new NotifyOperationError(
        'notify-conversation-unbound',
        language === 'zh'
          ? `会话绑定的 ${conversationLabel(only.conversation, language)} 当前不可发送，无法开启通知。`
          : `The Session's bound ${conversationLabel(only.conversation, language)} is not sendable right now, so notifications cannot be enabled.`,
        { sessionId, ...only.conversation },
      )
    }
    return only
  }
  const conversation = requireConversation(requested, language)
  const match = bindings.find(binding => conversationKey(binding.conversation) === conversationKey(conversation))
  if (match === undefined || !(await directory.canSend(conversation))) {
    throw new NotifyOperationError(
      'notify-conversation-unbound',
      language === 'zh'
        ? `${conversationLabel(conversation, language)} 未绑定到当前会话（${sessionId}），无法开启通知。当前会话绑定：${labels.join('、') || '（无）'}。`
        : `${conversationLabel(conversation, language)} is not bound to Session ${sessionId}, so notifications cannot be enabled. Current bindings: ${labels.join(', ') || '(none)'}.`,
      { sessionId, ...conversation, conversations: labels },
    )
  }
  return match
}

function nonHumanRefusal(
  language: HostLanguage,
  feature: string,
  by: NotifyActor,
  origin: SessionOrigin | undefined,
): NotifyOperationError {
  const source = origin === 'subagent'
    ? (language === 'zh' ? 'subagent 会话' : 'subagent Session')
    : (language === 'zh' ? `来源 ${JSON.stringify(by)}` : `source ${JSON.stringify(by)}`)
  return new NotifyOperationError(
    'notify-non-human-source',
    language === 'zh'
      ? `未开启 feature ${JSON.stringify(feature)} 的通知：只有人类可以创建通知订阅。Host 检测到非人类来源（${source}）；必须由人显式要求开启通知，agent 不能自行订阅。`
      : `Notifications for feature ${JSON.stringify(feature)} were not enabled: only a human may create a notification subscription. The Host observed a non-human source (${source}); a human must explicitly ask for notifications, and an agent never subscribes itself.`,
    { feature, by, origin },
  )
}

function requireWorkspace(value: string, language: HostLanguage): string {
  const workspace = typeof value === 'string' ? value.trim() : ''
  if (workspace === '') {
    throw new NotifyOperationError(
      'notify-invalid-request',
      language === 'zh'
        ? '通知操作需要一个已绑定 Workspace 的根路径。'
        : 'A notification operation requires the root of a bound Workspace.',
    )
  }
  return workspace
}

function requireSession(value: string, language: HostLanguage): string {
  const sessionId = typeof value === 'string' ? value.trim() : ''
  if (sessionId === '') {
    throw new NotifyOperationError(
      'notify-invalid-request',
      language === 'zh' ? '通知操作需要一个调用会话 id。' : 'A notification operation requires the calling Session id.',
    )
  }
  return sessionId
}

function requireFeature(value: string, language: HostLanguage): string {
  try {
    return normalizeTaskFeature(value)
  } catch (error) {
    throw new NotifyOperationError(
      'notify-invalid-request',
      error instanceof Error ? error.message : String(error),
      { feature: value },
    )
  }
}

function requireConversation(value: ConversationRef, language: HostLanguage): ConversationRef {
  const chatId = typeof value.chatId === 'string' ? value.chatId.trim() : ''
  if (chatId === '') {
    throw new NotifyOperationError(
      'notify-invalid-request',
      language === 'zh' ? 'conversation 需要一个非空的 chatId。' : 'A conversation requires a non-empty chatId.',
    )
  }
  if (value.threadId === undefined) return { chatId }
  const threadId = typeof value.threadId === 'string' ? value.threadId.trim() : ''
  if (threadId === '') {
    throw new NotifyOperationError(
      'notify-invalid-request',
      language === 'zh' ? 'threadId 若提供则必须非空。' : 'When provided, threadId must be non-empty.',
    )
  }
  return { chatId, threadId }
}

async function featureExists(workspace: string, feature: string): Promise<boolean> {
  try {
    return (await stat(join(workspace, '.scratch', feature))).isDirectory()
  } catch (error) {
    if (isEnoent(error)) return false
    throw error
  }
}

async function availableFeatures(workspace: string): Promise<string[]> {
  let entries
  try {
    entries = await readdir(join(workspace, '.scratch'), { withFileTypes: true })
  } catch (error) {
    if (isEnoent(error)) return []
    throw error
  }
  return entries
    .filter(entry => entry.isDirectory()
      && !entry.name.startsWith('.')
      && !isFeatureArchiveDirectoryName(entry.name))
    .map(entry => entry.name)
    .sort((left, right) => left.localeCompare(right))
}

function isEnoent(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
}
