/**
 * One-off startup migration of the stored notification targets to the
 * Workbench-owned controller Feishu p2p binding (controller-feishu-channel/02).
 *
 * The notification state was written while the controller p2p belonged to the
 * main Feishu bot. Once the Workbench owns a usable dedicated-bot binding, the
 * stored delivery targets move to that binding's p2p chat: every subscription
 * and every workspace-switch target points at the one bound chat and carries
 * no thread (a controller binding is a thread-less p2p).
 *
 * Changing the target chat changes two chat-keyed pieces of notification
 * memory that must not be lost with it:
 *
 * - `lastSent` is keyed by chat. Each dedupe slot is re-keyed to the bound
 *   p2p, so a state version that was already sent is not sent again merely
 *   because the chat changed. When two old slots collapse onto one target slot
 *   the value already recorded for the target wins; the state shape stores one
 *   version per slot, so a conflicting older version cannot be kept too.
 * - `pending` entries carry the chat they were captured for. They are
 *   re-targeted in place: facts, state version, reason and due time stay, so a
 *   waiting notification is still sent, once, to the new p2p.
 *
 * `featureSwitches` and the workspace switch's `enabled` value are left
 * untouched: the effective `workspace switch AND feature switch` judgement is
 * unchanged. `bucket` is a per-chat rate-limit ledger for tokens already spent
 * in the old chat and is not a delivery target; the new chat starts its own.
 * `cardActions` are deliberately NOT migrated: old main-bot cards must stop
 * working once the identity switches, and the new bot never learns the old
 * buttons.
 *
 * The migration is driven from what is on disk. A migrated state has no old
 * targets left, so the next startup is a strict no-op (no write at all). With
 * no dedicated-bot profile configured, no usable binding, an explicit unbind
 * or a binding belonging to another profile the notification data is not
 * read or written.
 */

import type { ControllerFeishuBindingStore } from './controller-feishu-binding.js'
import { readControllerFeishuBinding } from './controller-feishu-binding.js'
import type { NotificationState, NotificationSubscription } from './notification-store.js'
import { dedupeKey, parseDedupeKey } from './notification-store.js'
import type { NotificationStore } from './notification-store.js'

/** Why the migration left the stored notification data untouched. */
export type ControllerFeishuNotificationMigrationSkipReason = 'profile-unconfigured' | 'unbound'

/** How many notification records one migration rewrote (or would rewrite). */
export interface NotificationTargetMigrationResult {
  /** True when at least one stored notification record changed. */
  changed: boolean
  /** Subscription records whose chat / thread target was rewritten. */
  subscriptions: number
  /** Workspace-switch targets that were rewritten. */
  workspaceSwitches: number
  /** Dedupe slots whose chat identity was rewritten. */
  lastSent: number
  /** Buffered notifications whose target was rewritten. */
  pending: number
  /** Duplicate subscription records collapsed onto the single p2p target. */
  consolidatedSubscriptions: number
  /**
   * Dedupe slots where a different old state version collapsed onto a value
   * the target chat already recorded; that recorded value was kept.
   */
  lastSentConflicts: number
}

/** Report of the startup migration. */
export interface ControllerFeishuNotificationMigrationReport extends NotificationTargetMigrationResult {
  /** The dedicated-bot p2p chat that is now the notification target. */
  targetChatId?: string
  /** Set when there was no usable binding; the notification data was not touched. */
  skipped?: ControllerFeishuNotificationMigrationSkipReason
}

/** A result with every counter at zero. */
function emptyResult(): NotificationTargetMigrationResult {
  return {
    changed: false,
    subscriptions: 0,
    workspaceSwitches: 0,
    lastSent: 0,
    pending: 0,
    consolidatedSubscriptions: 0,
    lastSentConflicts: 0,
  }
}

/**
 * Rewrite the stored notification targets of one loaded state to one
 * controller p2p chat. The state is mutated in place; nothing is written.
 *
 * Running this on an already migrated state changes nothing and reports
 * `changed: false`; the transformation is idempotent.
 * @param state - loaded notification state, mutated in place.
 * @param targetChatId - the bound dedicated-bot p2p chat id.
 * @returns which records changed.
 */
export function migrateNotificationStateToControllerP2p(
  state: NotificationState,
  targetChatId: string,
): NotificationTargetMigrationResult {
  if (typeof targetChatId !== 'string' || targetChatId.trim() === '') {
    throw new Error('superagent-workbench: a controller Feishu p2p chat id is required for the notification migration.')
  }
  const result = emptyResult()

  // Subscriptions: the migrated tuple is (target, no thread, workspace,
  // feature). Several old chats for the same feature collapse to one record;
  // a subscription already on the target is the canonical one so its original
  // `at` / `by` survive repeated startups.
  const subscriptionKey = (entry: { workspace: string; feature: string }): string =>
    `${entry.workspace}\u0000${entry.feature}`
  const canonicalSubscriptions = new Map<string, NotificationSubscription>()
  for (const subscription of state.subscriptions) {
    if (subscription.chatId === targetChatId && subscription.threadId === undefined) {
      canonicalSubscriptions.set(subscriptionKey(subscription), subscription)
    }
  }
  const subscriptions: NotificationSubscription[] = []
  const seenSubscriptions = new Set<string>()
  for (const subscription of state.subscriptions) {
    const id = subscriptionKey(subscription)
    if (seenSubscriptions.has(id)) {
      result.consolidatedSubscriptions += 1
      continue
    }
    seenSubscriptions.add(id)
    if (subscription.chatId !== targetChatId || subscription.threadId !== undefined) {
      result.subscriptions += 1
    }
    const kept = canonicalSubscriptions.get(id) ?? subscription
    subscriptions.push({
      chatId: targetChatId,
      workspace: kept.workspace,
      feature: kept.feature,
      by: kept.by,
      at: kept.at,
    })
  }
  if (JSON.stringify(subscriptions) !== JSON.stringify(state.subscriptions)) {
    state.subscriptions = subscriptions
    result.changed = true
  }

  // Workspace switches: only an existing target is rewritten. A switch that
  // never had a chatId stays target-less; giving it the p2p would turn
  // default-on features from "no target" into notifications, changing the
  // effective semantics. The `enabled` value is never touched.
  const workspaceSwitches = state.workspaceSwitches.map((entry) => {
    if (entry.chatId === undefined) return entry
    if (entry.chatId === targetChatId && entry.threadId === undefined) return entry
    result.workspaceSwitches += 1
    return { workspace: entry.workspace, enabled: entry.enabled, chatId: targetChatId }
  })
  if (JSON.stringify(workspaceSwitches) !== JSON.stringify(state.workspaceSwitches)) {
    state.workspaceSwitches = workspaceSwitches
    result.changed = true
  }

  // Dedupe memory: the chat id is part of every lastSent key. Re-key the old
  // chat's slot under the bound chat and keep its recorded state version.
  const lastSent: Record<string, string> = {}
  const movedLastSent: Array<{ version: string; decoded: NonNullable<ReturnType<typeof parseDedupeKey>> }> = []
  for (const [key, version] of Object.entries(state.lastSent)) {
    const decoded = parseDedupeKey(key)
    if (decoded === undefined || decoded.chatId === targetChatId) {
      // A key this build cannot decode is kept verbatim instead of dropped.
      lastSent[key] = version
      continue
    }
    movedLastSent.push({ version, decoded })
  }
  for (const { version, decoded } of movedLastSent) {
    const movedKey = dedupeKey({
      chatId: targetChatId,
      workspace: decoded.workspace,
      feature: decoded.feature,
      eventKind: decoded.eventKind,
      ...(decoded.itemKey === undefined ? {} : { itemKey: decoded.itemKey }),
    })
    const existing = lastSent[movedKey]
    if (existing === undefined) {
      lastSent[movedKey] = version
      result.lastSent += 1
    } else if (existing !== version) {
      // One slot can only hold one version. The value already recorded for
      // the target chat (or the first old value seen) wins so a version sent
      // before the migration is never sent again simply because of the move.
      result.lastSentConflicts += 1
    }
  }
  if (JSON.stringify(lastSent) !== JSON.stringify(state.lastSent)) {
    state.lastSent = lastSent
    result.changed = true
  }

  // Pending: a buffered notification must survive the target switch and keep
  // every captured fact (state version, reason, due time, event snapshot).
  // Only its chat / thread target changes. Duplicate pending entries from
  // several old chats are kept: the sender's own state-version dedupe folds
  // them into one message.
  for (const entry of state.pending) {
    if (entry.chatId === targetChatId && entry.threadId === undefined) continue
    entry.chatId = targetChatId
    delete entry.threadId
    result.pending += 1
    result.changed = true
  }

  return result
}

/**
 * Startup wrapper: migrate the durable notification state only when the
 * configured dedicated-bot profile has a usable Workbench-owned controller
 * binding. A no-op (no profile, unbound, other-profile or malformed binding)
 * returns `changed: false` without reading or writing the notification file.
 * @param options - the notification store, binding store and configured profile.
 * @returns what was migrated, and the target chat when a binding was usable.
 */
export async function migrateControllerFeishuNotificationTargets(options: {
  notificationStore: NotificationStore
  bindingStore: ControllerFeishuBindingStore
  profile: string
}): Promise<ControllerFeishuNotificationMigrationReport> {
  const binding = await readControllerFeishuBinding({
    store: options.bindingStore,
    profile: options.profile,
  })
  if (binding === undefined) {
    return {
      ...emptyResult(),
      ...(typeof options.profile === 'string' && options.profile.trim() === ''
        ? { skipped: 'profile-unconfigured' as const }
        : { skipped: 'unbound' as const }),
    }
  }
  const targetChatId = binding.conversation.chatId

  // Read once without writing so an already migrated (or empty) state does
  // not get a new mtime / temporary file on every startup.
  const preview = await options.notificationStore.read()
  const previewResult = migrateNotificationStateToControllerP2p(preview, targetChatId)
  if (!previewResult.changed) return { ...previewResult, targetChatId }

  const applied = await options.notificationStore.run(state =>
    migrateNotificationStateToControllerP2p(state, targetChatId))
  return { ...applied, targetChatId }
}
