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
import { isFeatureArchiveDirectoryName, isFeatureArchived } from './feature-archive.js'
import type { SessionOrigin } from '@deepseek-ai/dsh-session'
import {
  conversationKey,
  conversationLabel,
} from './conversation-directory.js'
import type { ConversationDirectory, ConversationRef } from './conversation-directory.js'
import type { HostLanguage } from './host-language.js'
import {
  clearFeatureNotifications,
  featureSwitchEnabled,
  findWorkspaceSwitch,
  matchingNotificationTargets,
  notificationMarkSent,
  notificationNeedsSend,
  parseDedupeKey,
  setFeatureSwitch,
  setWorkspaceSwitch,
  subscribe,
  unsubscribe,
  workspaceSwitchEnabled,
} from './notification-store.js'
import type {
  NotificationKey,
  NotificationStore,
  NotificationSubscription,
  NotifyActor,
  NotifyEventKind,
} from './notification-store.js'
import { normalizeTaskFeature } from './task-operations.js'

/** Host service name under which the plugin publishes the notification operations. */
export const NOTIFY_OPERATIONS_SERVICE_NAME = 'superagentNotifyOperations'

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

/** The Portfolio Controller Session id, or a lazy reader of it. */
export type NotifyControllerSessionResolver =
  | string
  | (() => string | undefined | Promise<string | undefined>)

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
  /**
   * The Portfolio Controller Session whose gateway-bot p2p binding is the
   * one notification target (`portfolio-controller.json`'s
   * `controller.sessionId`). Every `on` / `status` resolution asks the
   * directory for this Session's bindings, never the caller's. When omitted
   * (single-Session fixtures with a memory directory) the request's
   * `sessionId` is treated as the controller Session.
   */
  controllerSessionId?: NotifyControllerSessionResolver
}

/** Common input of `on` / `off` / `status`. */
export interface NotifyRequestBase {
  /**
   * Session that asks (`superagent_notify` caller or the panel command's
   * acting Session). It is only a fallback target owner when no
   * `controllerSessionId` dependency is configured.
   */
  sessionId: string
  /** Absolute bound Workspace root. */
  workspace: string
  /** Optional explicit conversation; otherwise the controller's single p2p binding is used. */
  conversation?: ConversationRef
}

/** The conversation a new subscription will be written to. */
export interface NotifyTarget {
  /** Portfolio Controller Session that owns the binding. */
  sessionId: string
  /** Its single gateway-bot p2p conversation. */
  conversation: ConversationRef
}

/** Machine kind of a missing notification target. */
export type NotifyUnboundKind =
  | 'controller-unconfigured'
  | 'conversation-unbound'
  | 'conversation-ambiguous'

/** Why no notification target can be resolved; a read never throws for it. */
export interface NotifyUnboundReason {
  /** Stable policy code that matches the refusal an `on` throws. */
  code: 'notify-conversation-unbound' | 'notify-conversation-ambiguous'
  /** Machine-readable kind of the missing target. */
  kind: NotifyUnboundKind
  /** Readable, already localized reason. */
  message: string
  /** Controller Session whose bindings were consulted, when one is configured. */
  sessionId?: string
  /** Readable candidate labels when several p2p bindings compete. */
  candidates?: string[]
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
  /** Whether this call added a new delivery target record. */
  created: boolean
  /** Whether this call changed the per-feature switch value. */
  changed: boolean
  /** The per-feature switch value after the call. */
  enabled: boolean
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
  /** Whether this call changed the per-feature switch value. */
  changed: boolean
  /** The per-feature switch value after the call. */
  enabled: boolean
  workspace: string
  feature: string
  /** Delivery target records removed with the feature switch. */
  removed: NotificationSubscription[]
  message: string
}

/** Input for changing the workspace-level notification master switch (panel only). */
export interface SetWorkspaceNotifyInput extends NotifyRequestBase {
  /** The workspace master switch value to write. */
  enabled: boolean
  /** Declared source; only `human` is accepted. */
  by: NotifyActor
  /** Host-observed Session origin; `subagent` is refused. */
  callerOrigin?: SessionOrigin
}

/** Result of changing the workspace-level notification master switch. */
export interface SetWorkspaceNotifyResult {
  action: 'workspace-switch'
  workspace: string
  /** The workspace master switch after the call. */
  workspaceSwitch: boolean
  /** Whether this call changed the stored switch (or its target). */
  changed: boolean
  /** The resolved controller-p2p target when the switch is on. */
  target?: NotifyTarget
  message: string
}

/** Input for closing the notification state of one archived feature. */
export interface ClearFeatureNotifyInput {
  /** Absolute canonical Workspace root of the archived feature. */
  workspace: string
  /** Feature directory name under `.scratch/`. */
  feature: string
}

/** Result of closing every notification record of one archived feature. */
export interface ClearFeatureNotifyResult {
  workspace: string
  feature: string
  /** Every subscription removed for this `(workspace, feature)`; all chats / threads. */
  removedSubscriptions: NotificationSubscription[]
  /** How many pending entries were dropped for the same pair. */
  removedPending: number
}

/** Input for `status` (always read-only). */
export interface NotifyStatusInput extends NotifyRequestBase {
  /**
   * Optional feature filter. When named, the feature must exist under
   * `.scratch/`; a missing feature is refused readably with
   * `notify-feature-not-found` instead of reading as an empty subscription.
   */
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

/** One per-feature switch value, as `status` reports it. */
export interface NotifyFeatureSwitchState {
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** The per-feature switch value (default on). */
  enabled: boolean
  /** Effective judgement: workspace switch AND this feature switch. */
  effective: boolean
}

/** Result of `status`. */
export interface NotifyStatusResult {
  action: 'status'
  workspace: string
  feature?: string
  /** The workspace-level master switch (default off). */
  workspaceSwitch: boolean
  /** Every feature switch under `.scratch/`, or the single requested feature. */
  featureSwitches: NotifyFeatureSwitchState[]
  /** Recorded delivery targets (a record no longer means "on"). */
  subscriptions: NotificationSubscription[]
  lastSent: NotifyLastSentEntry[]
  /** True when one conversation can be written to right now. */
  bound: boolean
  /** The notification target: the controller's single gateway-bot p2p binding. */
  target?: NotifyTarget
  /** Why no target resolves; present exactly when `bound` is false. */
  unboundReason?: NotifyUnboundReason
  message: string
}

/** The notification policy surface used by the tool and by later tickets. */
export interface NotifyOperations {
  /** Turn one feature's switch on (and record its controller-p2p target). */
  on(input: EnableNotifyInput): Promise<EnableNotifyResult>
  /** Turn one feature's switch off and drop its delivery targets. */
  off(input: DisableNotifyInput): Promise<DisableNotifyResult>
  /**
   * Read or change the workspace-level master switch (default off). Enabling
   * resolves and stores the controller-p2p target; the workspace switch is
   * only exposed to the panel, never to the model-facing tool.
   */
  setWorkspaceSwitch(input: SetWorkspaceNotifyInput): Promise<SetWorkspaceNotifyResult>
  /**
   * Close the notification state of one archived feature: remove every
   * subscription and every pending entry for exactly this `(workspace, feature)`,
   * across all chats / threads. Called by the shared `archiveFeature` path after
   * the feature archive succeeded. Does not require a notification target to
   * still be bound, and leaves other features / workspaces, `lastSent` and the
   * token buckets untouched.
   */
  clearFeature(input: ClearFeatureNotifyInput): Promise<ClearFeatureNotifyResult>
  /**
   * Read subscriptions and the recorded send versions; never writes.
   * A named `feature` that does not exist is refused with
   * `notify-feature-not-found`.
   */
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
      await requireExistingFeature(workspace, feature, language)
      const requestedConversation = input.conversation === undefined
        ? undefined
        : requireConversation(input.conversation, language)
      // A workspace switch that already resolved its controller-p2p target
      // supplies that target when the caller names none. This keeps a
      // per-feature toggle usable after the panel picked one of several p2p
      // candidates for the Workspace.
      const current = await deps.store.read()
      const workspaceSwitch = findWorkspaceSwitch(current, workspace)
      const switchConversation = workspaceSwitch?.enabled === true && workspaceSwitch.chatId !== undefined
        ? {
          chatId: workspaceSwitch.chatId,
          ...(workspaceSwitch.threadId === undefined ? {} : { threadId: workspaceSwitch.threadId }),
        }
        : undefined
      const resolution = await resolveTarget(
        deps,
        sessionId,
        requestedConversation ?? switchConversation,
        language,
      )
      if (resolution.unboundReason !== undefined) throw unboundRefusal(resolution.unboundReason)
      const selected = resolution.target as NotifyTarget
      const at = new Date(now()).toISOString()
      const result = await deps.store.run((state) => {
        const subscribed = subscribe(state, {
          chatId: selected.conversation.chatId,
          ...(selected.conversation.threadId === undefined ? {} : { threadId: selected.conversation.threadId }),
          workspace,
          feature,
          by: 'human',
          at,
        })
        const switched = setFeatureSwitch(state, { workspace, feature, enabled: true })
        return { subscribed, changed: switched.changed }
      })
      const target = conversationLabel(selected.conversation, language)
      return {
        action: 'on',
        created: result.subscribed.created,
        changed: result.changed,
        enabled: true,
        workspace,
        feature,
        subscription: result.subscribed.subscription,
        message: language === 'zh'
          ? (result.subscribed.created
            ? `已为 feature ${JSON.stringify(feature)} 在 ${target}（${workspace}）开启通知；订阅来源 human，feature 开关为开（生效还需 workspace 总开关）。`
            : `feature ${JSON.stringify(feature)} 在 ${target}（${workspace}）已经有通知目标，未重复写入；订阅来源 human，feature 开关为开（生效还需 workspace 总开关）。`)
          : (result.subscribed.created
            ? `Notifications are on for feature ${JSON.stringify(feature)} in ${target} (${workspace}); the subscription source is human and the feature switch is on (the workspace switch still has to be on for delivery).`
            : `Feature ${JSON.stringify(feature)} already had a notification target in ${target} (${workspace}); no duplicate record was written. The subscription source is human and the feature switch is on (the workspace switch still has to be on for delivery).`),
      }
    },

    async off(input) {
      const workspace = requireWorkspace(input.workspace, language)
      const feature = requireFeature(input.feature, language)
      // `off` is the per-feature switch now: it turns the whole feature off
      // (the switch is per feature, not per chat) and drops its delivery
      // targets. A supplied conversation is validated but no longer narrows
      // the switch operation.
      if (input.conversation !== undefined) requireConversation(input.conversation, language)
      const result = await deps.store.run((state) => {
        const targets = state.subscriptions.filter(subscription => subscription.workspace === workspace
          && subscription.feature === feature)
        for (const target of targets) {
          unsubscribe(state, {
            chatId: target.chatId,
            ...(target.threadId === undefined ? {} : { threadId: target.threadId }),
            workspace: target.workspace,
            feature: target.feature,
          })
        }
        const switched = setFeatureSwitch(state, { workspace, feature, enabled: false })
        return { targets, changed: switched.changed }
      })
      const scope = language === 'zh'
        ? `feature ${JSON.stringify(feature)}（${workspace}）`
        : `feature ${JSON.stringify(feature)} (${workspace})`
      return {
        action: 'off',
        changed: result.changed,
        enabled: false,
        workspace,
        feature,
        removed: result.targets,
        message: result.changed
          ? (language === 'zh'
            ? `已关闭 ${scope} 的 feature 开关（删除了 ${result.targets.length} 条通知目标）。`
            : `Turned off the feature switch for ${scope} (removed ${result.targets.length} notification target(s)).`)
          : (language === 'zh'
            ? `${scope} 的 feature 开关已经关闭，无需再关。`
            : `The feature switch for ${scope} was already off; nothing changed.`),
      }
    },

    async setWorkspaceSwitch(input) {
      const workspace = requireWorkspace(input.workspace, language)
      const sessionId = requireSession(input.sessionId, language)
      if (input.by !== 'human' || input.callerOrigin === 'subagent') {
        throw new NotifyOperationError(
          'notify-non-human-source',
          language === 'zh'
            ? `未修改 workspace ${JSON.stringify(workspace)} 的通知总开关：只有人类可以修改它。`
            : `The notification master switch of workspace ${JSON.stringify(workspace)} was not changed: only a human may change it.`,
          { workspace, by: input.by, origin: input.callerOrigin },
        )
      }
      const conversation = input.conversation === undefined
        ? undefined
        : requireConversation(input.conversation, language)
      if (!input.enabled) {
        const result = await deps.store.run(state => setWorkspaceSwitch(state, { workspace, enabled: false }))
        return {
          action: 'workspace-switch',
          workspace,
          workspaceSwitch: false,
          changed: result.changed,
          message: language === 'zh'
            ? `已关闭 workspace ${JSON.stringify(workspace)} 的通知总开关；该 workspace 不会再发送任何通知。`
            : `Turned off the notification master switch for workspace ${JSON.stringify(workspace)}; it will send no notification.`,
        }
      }
      const resolution = await resolveTarget(deps, sessionId, conversation, language)
      if (resolution.unboundReason !== undefined) throw unboundRefusal(resolution.unboundReason)
      const selected = resolution.target as NotifyTarget
      const result = await deps.store.run(state => setWorkspaceSwitch(state, {
        workspace,
        enabled: true,
        chatId: selected.conversation.chatId,
        ...(selected.conversation.threadId === undefined ? {} : { threadId: selected.conversation.threadId }),
      }))
      return {
        action: 'workspace-switch',
        workspace,
        workspaceSwitch: true,
        changed: result.changed,
        target: selected,
        message: language === 'zh'
          ? `已开启 workspace ${JSON.stringify(workspace)} 的通知总开关；目标会话：${conversationLabel(selected.conversation, language)}。各 feature 的开关仍默认开，可单独关闭。`
          : `Turned on the notification master switch for workspace ${JSON.stringify(workspace)}; target conversation: ${conversationLabel(selected.conversation, language)}. Feature switches stay on by default and can be turned off individually.`,
      }
    },

    async clearFeature(input) {
      const workspace = requireWorkspace(input.workspace, language)
      const feature = requireFeature(input.feature, language)
      const cleared = await deps.store.run(state => clearFeatureNotifications(state, workspace, feature))
      return {
        workspace,
        feature,
        removedSubscriptions: cleared.removedSubscriptions,
        removedPending: cleared.removedPending,
      }
    },

    async status(input) {
      const workspace = requireWorkspace(input.workspace, language)
      const feature = input.feature === undefined ? undefined : requireFeature(input.feature, language)
      if (feature !== undefined) await requireExistingFeature(workspace, feature, language)
      const conversation = input.conversation === undefined
        ? undefined
        : requireConversation(input.conversation, language)
      const resolution = await resolveTarget(deps, input.sessionId, conversation, language)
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

      const workspaceSwitch = workspaceSwitchEnabled(state, workspace)
      const available = await availableFeatures(workspace)
      const featureNames = feature === undefined
        ? available
        : available.includes(feature) ? [feature] : []
      const featureSwitches: NotifyFeatureSwitchState[] = featureNames.map(name => {
        const enabled = featureSwitchEnabled(state, workspace, name)
        return { feature: name, enabled, effective: workspaceSwitch && enabled }
      })

      const lines: string[] = []
      const switchLabel = (value: boolean): string => language === 'zh'
        ? (value ? '开' : '关')
        : (value ? 'on' : 'off')
      const switchLines = language === 'zh'
        ? [
          `- 工作区总开关：${switchLabel(workspaceSwitch)}（默认关）。`,
          featureSwitches.length === 0
            ? '- feature 开关（默认开）：无。'
            : `- feature 开关（默认开）：${featureSwitches.map(entry => `${JSON.stringify(entry.feature)} ${switchLabel(entry.enabled)}（生效${switchLabel(entry.effective)}）`).join('、')}。生效 = 工作区总开关 AND feature 开关。`,
        ]
        : [
          `- Workspace switch: ${switchLabel(workspaceSwitch)} (default off).`,
          featureSwitches.length === 0
            ? '- Feature switches (default on): none.'
            : `- Feature switches (default on): ${featureSwitches.map(entry => `${JSON.stringify(entry.feature)} ${switchLabel(entry.enabled)} (effective ${switchLabel(entry.effective)})`).join(', ')}. Effective = workspace switch AND feature switch.`,
        ]
      if (language === 'zh') {
        lines.push(`通知状态（${workspace}）：`)
        lines.push(...switchLines)
        if (subscriptions.length === 0) {
          lines.push('- 订阅：无。通知默认关闭，不会产生任何发送。')
        } else {
          lines.push(`- 订阅：${subscriptions.length} 条（来源均为 human）。`)
          for (const subscription of subscriptions) {
            lines.push(`  - feature ${JSON.stringify(subscription.feature)} → ${conversationLabel(subscription, language)}（${subscription.at}）`)
          }
        }
        if (resolution.target !== undefined) {
          lines.push(`- 目标会话：${conversationLabel(resolution.target.conversation, language)}（总控会话 ${resolution.target.sessionId} 的 gateway bot p2p 绑定）。`)
        } else if (resolution.unboundReason !== undefined) {
          lines.push(`- 目标会话：未绑定 — ${resolution.unboundReason.message}`)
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
        lines.push(...switchLines)
        if (subscriptions.length === 0) {
          lines.push('- Subscriptions: none. Notifications are off by default and nothing is sent.')
        } else {
          lines.push(`- Subscriptions: ${subscriptions.length} (all recorded with source human).`)
          for (const subscription of subscriptions) {
            lines.push(`  - feature ${JSON.stringify(subscription.feature)} -> ${conversationLabel(subscription, language)} (${subscription.at})`)
          }
        }
        if (resolution.target !== undefined) {
          lines.push(`- Target: ${conversationLabel(resolution.target.conversation, language)} (the gateway-bot p2p binding of Portfolio Controller Session ${resolution.target.sessionId}).`)
        } else if (resolution.unboundReason !== undefined) {
          lines.push(`- Target: unbound — ${resolution.unboundReason.message}`)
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
        workspaceSwitch,
        featureSwitches,
        subscriptions,
        lastSent,
        bound: resolution.target !== undefined,
        ...(resolution.target === undefined ? {} : { target: resolution.target }),
        ...(resolution.unboundReason === undefined ? {} : { unboundReason: resolution.unboundReason }),
        message: lines.join('\n'),
      }
    },

    async needsSend(key, version) {
      const state = await deps.store.read()
      if (!notificationNeedsSend(state, key, version)) return false
      const sendable = await Promise.all(matchingNotificationTargets(state, key)
        .map(target => deps.directory.canSend({
          chatId: target.chatId,
          ...(target.threadId === undefined ? {} : { threadId: target.threadId }),
        })))
      return sendable.some(Boolean)
    },

    async markSent(key, version) {
      return await deps.store.run(state => notificationMarkSent(state, key, version))
    },
  }
}

/** Result of resolving the one notification target for a request. */
interface TargetResolution {
  bound: boolean
  target?: NotifyTarget
  unboundReason?: NotifyUnboundReason
}

/**
 * Resolve the notification target through the directory.
 *
 * The target is always the Portfolio Controller Session's gateway-bot p2p
 * binding, never the calling Session's. An explicit chat/thread must be one
 * of the controller's bindings; with no explicit choice the controller must
 * have exactly one usable binding, so an ambiguous controller is asked to
 * name the recipient instead of guessing one.
 */
async function resolveTarget(
  deps: NotifyOperationsDeps,
  fallbackSessionId: string,
  requested: ConversationRef | undefined,
  language: HostLanguage,
): Promise<TargetResolution> {
  const controller = await controllerSessionId(deps, fallbackSessionId)
  if (controller === undefined) {
    return { bound: false, unboundReason: controllerUnconfiguredReason(language) }
  }
  const bindings = await deps.directory.listBySession(controller)
  const labels = bindings.map(binding => conversationLabel(binding.conversation, language))
  if (requested !== undefined) {
    const conversation = requireConversation(requested, language)
    const match = bindings.find(binding => conversationKey(binding.conversation) === conversationKey(conversation))
    if (match === undefined || !(await deps.directory.canSend(conversation))) {
      return {
        bound: false,
        unboundReason: notBoundToControllerReason(controller, conversation, labels, language),
      }
    }
    return { bound: true, target: { sessionId: controller, conversation: { ...match.conversation } } }
  }
  if (bindings.length === 0) {
    return { bound: false, unboundReason: controllerUnboundReason(controller, language) }
  }
  if (bindings.length > 1) {
    return { bound: false, unboundReason: controllerAmbiguousReason(controller, labels, language) }
  }
  const only = bindings[0] as (typeof bindings)[number]
  if (!(await deps.directory.canSend(only.conversation))) {
    return { bound: false, unboundReason: controllerNotSendableReason(controller, only.conversation, language) }
  }
  return { bound: true, target: { sessionId: controller, conversation: { ...only.conversation } } }
}

/**
 * Read the configured Portfolio Controller Session id.
 * @returns the non-empty id, or undefined when no controller is configured / readable.
 */
async function controllerSessionId(
  deps: NotifyOperationsDeps,
  fallbackSessionId: string,
): Promise<string | undefined> {
  const value = deps.controllerSessionId
  if (value === undefined) return nonEmptyText(fallbackSessionId)
  try {
    return nonEmptyText(typeof value === 'function' ? await value() : value)
  } catch {
    // An unreadable controller record reads as "no target", never as a throw.
    return undefined
  }
}

function unboundRefusal(reason: NotifyUnboundReason): NotifyOperationError {
  return new NotifyOperationError(reason.code, reason.message, {
    kind: reason.kind,
    ...(reason.sessionId === undefined ? {} : { sessionId: reason.sessionId }),
    ...(reason.candidates === undefined ? {} : { conversations: reason.candidates }),
  })
}

function controllerUnconfiguredReason(language: HostLanguage): NotifyUnboundReason {
  return {
    code: 'notify-conversation-unbound',
    kind: 'controller-unconfigured',
    message: language === 'zh'
      ? '还没有可用的通知目标：总控会话未配置（portfolio-controller.json 中没有 controller.sessionId）。请先配置总控会话，并把它绑定到 gateway bot 的私聊（p2p）。'
      : 'No notification target is available: the Portfolio Controller Session is not configured (portfolio-controller.json has no controller.sessionId). Configure the controller Session and bind it to the gateway bot\'s p2p chat first.',
  }
}

function controllerUnboundReason(controllerSessionId: string, language: HostLanguage): NotifyUnboundReason {
  return {
    code: 'notify-conversation-unbound',
    kind: 'conversation-unbound',
    sessionId: controllerSessionId,
    message: language === 'zh'
      ? `总控会话（${controllerSessionId}）没有绑定任何 gateway bot 私聊（p2p），无法开启通知。请先把总控会话绑定到机器人的 p2p 私聊，再由人重试。`
      : `The Portfolio Controller Session ${controllerSessionId} is not bound to any conversation: no gateway-bot p2p chat is bound to it, so notifications cannot be enabled. Bind the controller Session's p2p chat first, then try again.`,
  }
}

function controllerAmbiguousReason(
  controllerSessionId: string,
  labels: readonly string[],
  language: HostLanguage,
): NotifyUnboundReason {
  return {
    code: 'notify-conversation-ambiguous',
    kind: 'conversation-ambiguous',
    sessionId: controllerSessionId,
    candidates: [...labels],
    message: language === 'zh'
      ? `总控会话绑定了多个 gateway bot 私聊（${labels.join('、')}），通知目标不唯一；请用 chatId（和 threadId）指定要通知哪一个。`
      : `The Portfolio Controller Session ${controllerSessionId} is bound to several gateway-bot p2p conversations (${labels.join(', ')}); name chatId (and threadId) to choose the one to notify.`,
  }
}

function notBoundToControllerReason(
  controllerSessionId: string,
  conversation: ConversationRef,
  labels: readonly string[],
  language: HostLanguage,
): NotifyUnboundReason {
  return {
    code: 'notify-conversation-unbound',
    kind: 'conversation-unbound',
    sessionId: controllerSessionId,
    message: language === 'zh'
      ? `${conversationLabel(conversation, language)} 未绑定到总控会话（${controllerSessionId}），无法开启通知。当前通知目标：${labels.join('、') || '（无）'}。`
      : `${conversationLabel(conversation, language)} is not bound to Session ${controllerSessionId} (the Portfolio Controller Session), so notifications cannot be enabled. Current notification targets: ${labels.join(', ') || '(none)'}.`,
  }
}

function controllerNotSendableReason(
  controllerSessionId: string,
  conversation: ConversationRef,
  language: HostLanguage,
): NotifyUnboundReason {
  return {
    code: 'notify-conversation-unbound',
    kind: 'conversation-unbound',
    sessionId: controllerSessionId,
    message: language === 'zh'
      ? `总控会话绑定的 ${conversationLabel(conversation, language)} 当前不可发送，无法开启通知。`
      : `The Portfolio Controller Session's bound ${conversationLabel(conversation, language)} is not sendable right now, so notifications cannot be enabled.`,
  }
}

function nonEmptyText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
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

/**
 * Refuse a feature name that has no `.scratch/<feature>` directory.
 *
 * Shared by `on` and by `status` when a feature filter is named: both refer
 * to a real feature, so a typo reads as "feature not found" (naming the
 * existing features) rather than as an empty subscription or a silent no-op.
 */
async function requireExistingFeature(
  workspace: string,
  feature: string,
  language: HostLanguage,
): Promise<void> {
  if (await featureExists(workspace, feature)) {
    // An archived feature keeps its live `.scratch/<feature>` directory (only
    // spec / issues are moved to `.scratch/archive/`). It has no notification
    // switch until it is unarchived; the archive marker is the truth.
    if (await isFeatureArchived(workspace, feature)) {
      const available = await availableFeatures(workspace)
      throw new NotifyOperationError(
        'notify-feature-not-found',
        language === 'zh'
          ? `feature ${JSON.stringify(feature)} 已归档，没有通知开关，先解除归档再设置。现有 feature：${available.length === 0 ? '（无）' : available.join('、')}。`
          : `Feature ${JSON.stringify(feature)} is archived and has no notification switch until it is unarchived. Existing features: ${available.length === 0 ? '(none)' : available.join(', ')}.`,
        { workspace, feature, available, archived: true },
      )
    }
    return
  }
  const available = await availableFeatures(workspace)
  throw new NotifyOperationError(
    'notify-feature-not-found',
    language === 'zh'
      ? `未找到 feature ${JSON.stringify(feature)}：${workspace} 下没有 .scratch/${feature} 目录。现有 feature：${available.length === 0 ? '（无）' : available.join('、')}。`
      : `Feature ${JSON.stringify(feature)} was not found: ${workspace} has no .scratch/${feature} directory. Existing features: ${available.length === 0 ? '(none)' : available.join(', ')}.`,
    { workspace, feature, available },
  )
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
  const names = entries
    .filter(entry => entry.isDirectory()
      && !entry.name.startsWith('.')
      && !isFeatureArchiveDirectoryName(entry.name))
    .map(entry => entry.name)
    .sort((left, right) => left.localeCompare(right))
  const active: string[] = []
  for (const name of names) {
    if (!(await isFeatureArchived(workspace, name))) active.push(name)
  }
  return active
}

function isEnoent(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
}
