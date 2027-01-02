/**
 * Durable notification state for the Superagent Workbench.
 *
 * One plugin-owned JSON file (`notifications.json` under the plugin data
 * directory) carries everything the notification feature must remember across
 * a Host restart:
 *
 * - `workspaceSwitches`: one workspace-level "send notifications" master
 *   switch per Workspace root. Its default is **off**, so a missing record
 *   means "send nothing". A record may also carry the controller-p2p
 *   conversation the panel resolved when the switch was turned on; that is
 *   the delivery target of the Workspace's default-on features.
 * - `featureSwitches`: per-feature switch overrides. The default is **on**,
 *   so a feature with no record (including a feature that did not exist when
 *   the Workspace switch was enabled) is on. A notification is effective only
 *   when `workspace switch AND feature switch` is true.
 * - `subscriptions`: recorded delivery targets, keyed by
 *   `(chatId, threadId, workspace, feature)`. A subscription record no longer
 *   means "notifications are on": the effective judgement above decides.
 *   `on` still records the controller-p2p target it resolved, so existing
 *   per-feature targets keep working.
 * - `lastSent`: the dedupe memory `(chatId, workspace, feature, eventKind)` ->
 *   state version. A version is a deterministic snapshot value (a run's
 *   `updatedAt`, a review cycle, a `need_you` content hash), never a wall
 *   clock, so the same state stays suppressed after a restart and only a real
 *   state change re-enables a send.
 * - `bucket`: the per-chat token bucket ticket 03 refills on the Host tick.
 * - `pending`: the coalescing / rate-limit / quiet-hours buffer (tickets 03
 *   and 05). Ticket 03 stores the captured event facts and a readable reason
 *   so a window or digest can be rendered after the live state has moved on.
 * - `decisionCards`: one durable record per delivered written decision main
 *   card that came back with a provider message id (notification-experience/14).
 *   Each record keeps the message id and the immutable snapshot of the version
 *   that card was rendered from, so a later version can be compared with what
 *   was actually sent, an unanswered card can be invalidated by message id,
 *   and a clarification-only change can refresh that same message. Whether a
 *   card was answered is never stored here: it stays the card action's
 *   existing `consumed` fact.
 *
 * A second, smaller plugin-data file (`notification-quiet-hours.json`) holds
 * the one global writable quiet-hours setting (`enabled` / `start` / `end`,
 * notify-ui/03). The policy re-reads it on every submit / tick and overlays it
 * on the Config quiet hours, so a panel save needs no restart.
 *
 * This module owns the durable shapes; the policy that fills and consumes
 * `bucket` / `pending` lives in `notification-policy.ts`.
 *
 * Writes use the plugin's existing convention: serialized read-modify-write
 * (`NotificationStore.run`) plus a temporary file renamed over the target, so
 * two consecutive writes and concurrent writers never lose a record.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import type { ConversationRef } from './conversation-directory.js'
import type { HostLanguage } from './host-language.js'
import type { NotifyEvent } from './notification-events.js'
import {
  QuietHoursSettingsError,
  validateQuietHoursSettings,
} from './notification-quiet-hours.js'
import type { NotificationQuietHoursSettings } from './notification-quiet-hours.js'

/**
 * The four event kinds the notification feature may ever send.
 *
 * `batch.advanced` and `run.failed` were retired by
 * human-friendly-notifications/01: a batch advancing is progress the Domain
 * Lead owns, and a verification-failure streak is retried or requeued by the
 * Domain Lead, so neither is a human decision. Their vocabularies are gone
 * rather than switched off, so no caller can re-enable them by configuration.
 *
 * `run.lifecycle` (feishu-human-loop/01) carries the key run milestones: the
 * single start notice, the generic terminal notice, and the interrupt notices
 * for a run that stopped / needs a decision. Its progress phases reuse the
 * quiet-hours / coalescing-window / dedupe / rate-limit path, while its
 * interrupt phases take the existing immediate path.
 */
export const NOTIFY_EVENT_KINDS = [
  'run.needs-human',
  'run.completed',
  'run.orchestrator-failed',
  'run.lifecycle',
] as const

/** One of the four sendable notification event kinds. */
export type NotifyEventKind = (typeof NOTIFY_EVENT_KINDS)[number]

/**
 * Who asked for a subscription. Only `human` may write one: an agent must
 * never be able to subscribe itself (and so amplify its own progress).
 */
export type NotifyActor = 'human' | 'agent'

/** Built-in value of the workspace-level notification master switch. */
export const NOTIFY_WORKSPACE_SWITCH_DEFAULT = false

/** Built-in value of a per-feature switch (new features are on by default). */
export const NOTIFY_FEATURE_SWITCH_DEFAULT = true

/**
 * One stored delivery target. The record is keyed by the four-key tuple
 * below; its *presence* no longer turns notifications on.
 */
export interface NotificationDeliveryTarget extends ConversationRef {
  /** Absolute Workspace root the feature belongs to. */
  workspace: string
  /** Feature directory name under `.scratch/`. */
  feature: string
}

/** One recorded subscription target; its identity is the four-key tuple below. */
export interface NotificationSubscription extends NotificationDeliveryTarget {
  /** Source of the subscription; only `human` is ever stored. */
  by: NotifyActor
  /** ISO time the subscription was first written. */
  at: string
}

/**
 * One stored workspace-level master switch. A missing record means the
 * default (`NOTIFY_WORKSPACE_SWITCH_DEFAULT`, off).
 */
export interface NotificationWorkspaceSwitch {
  /** Absolute Workspace root the switch belongs to. */
  workspace: string
  /** The workspace master switch value. */
  enabled: boolean
  /**
   * Controller-p2p conversation the panel resolved when the switch was turned
   * on. It is the target of the default-on features without a per-feature
   * subscription target; optional because the store-level switch may be set
   * without choosing a target.
   */
  chatId?: string
  /** Optional thread/topic inside `chatId`. */
  threadId?: string
}

/**
 * One stored per-feature switch override. A missing record means the default
 * (`NOTIFY_FEATURE_SWITCH_DEFAULT`, on).
 */
export interface NotificationFeatureSwitch {
  /** Absolute Workspace root the feature belongs to. */
  workspace: string
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** The per-feature switch value. */
  enabled: boolean
}

/** Identity of one subscription. */
export interface SubscriptionKey extends ConversationRef {
  workspace: string
  feature: string
}

/**
 * Identity of one dedupe slot: `(chatId, workspace, feature, eventKind)` plus
 * an optional `itemKey`.
 *
 * `itemKey` is the one extension (human-friendly-notifications/02): each
 * escalated human decision request is its own message, so without it two
 * requests of one feature would share a slot, overwrite each other's version
 * and be re-sent in a loop. Every other event leaves it absent, which keeps the
 * spec's four-tuple key unchanged.
 */
export interface NotificationKey {
  chatId: string
  /** Optional thread selector; it is not part of the dedupe identity. */
  threadId?: string
  workspace: string
  feature: string
  eventKind: NotifyEventKind
  /** Optional per-item slot (a human decision request id). */
  itemKey?: string
}

/** Per-chat token bucket record (ticket 03 rate limiting). */
export interface NotificationBucket {
  /** Tokens currently available to the chat. */
  tokens: number
  /** ISO time the bucket was last refilled. */
  updatedAt: string
}

/** Why one buffered event is waiting instead of having been sent. */
export type PendingNotificationReason = 'coalesce-window' | 'rate-limit' | 'quiet-hours'

/** One buffered event waiting for its coalescing window, rate-limit digest or quiet hours. */
export interface PendingNotification extends ConversationRef {
  workspace: string
  feature: string
  eventKind: NotifyEventKind
  /** State version captured when the event was observed. */
  stateVersion: string
  createdAt: string
  dueAt: string
  /**
   * The event facts captured at submission. Rendering a coalesced message or a
   * digest must not re-read run / ticket state, because the state may have
   * moved on by the time the window expires; the captured version is also what
   * dedupe records when the message is finally sent.
   */
  event?: NotifyEvent
  /**
   * Why this entry waits. Absent (or `coalesce-window`) is ticket 03's
   * ten-minute window; `rate-limit` marks overflow the token bucket folded and
   * will send as one digest; `quiet-hours` marks an event held until the next
   * `notify.quietHours.digestAt` (ticket 05).
   */
  reason?: PendingNotificationReason
}

/** The three choices a needs-human card button can send back. */
export type NotificationCardChoice = 'act' | 'decline' | 'hold'

/** Every card choice, in the order the three buttons are rendered. */
export const NOTIFICATION_CARD_CHOICES: readonly NotificationCardChoice[] = ['act', 'decline', 'hold']

/**
 * What one actionable needs-human card button row refers to.
 *
 * `human-decision` is the human-friendly-notifications/03 decision card: one
 * row per escalated request, with three choice buttons and a detail button.
 */
export type NotificationCardItemKind = 'ticket' | 'review-findings' | 'dispatch-failed' | 'human-decision'

/** One delivery attempt of the "see details" message of a decision card. */
export interface NotificationCardDetailSend {
  /** Callback event id that triggered the attempt; the other half of its dedupe. */
  eventId: string
  /** ISO time the attempt was claimed. */
  at: string
  /** True after the detail transport reported success. */
  sent: boolean
  /** Detail message id, when the transport reported one. */
  messageId?: string
}

/**
 * The "see details" button of one human decision card
 * (human-friendly-notifications/03).
 *
 * The main card never renders these facts; they exist so a click can send the
 * detailed version (ticket number, reason, handling record) in the same chat,
 * and so a stale card can be refused once the request's text moved on.
 */
export interface NotificationCardDetailAction {
  /** The visible button label. */
  label: string
  /** Stable id (`hd-…`) of the request the card was rendered from. */
  requestId: string
  /** The request version the card was rendered from; a newer one supersedes it. */
  version: number
  /**
   * Feature-qualified ticket number, named only in the detail message. Absent
   * for a conversation question, which belongs to no ticket.
   */
  task?: string
  /** The written title, repeated in the detail heading. */
  title: string
  /** Line 2 of the request; the detail reason. */
  whyNow: string
  /** Line 3, the fallback when the ledger is unreadable at click time. */
  recommendation: string
  /** Line 4. */
  howToReply: string
  /** Detail-message attempts, oldest first; the handler bounds the list. */
  sends?: NotificationCardDetailSend[]
}

/**
 * The persisted facts of one consumed card button.
 *
 * `eventId` is the other half of the idempotency key: a repeated callback (same
 * event id or the same actionId) is ignored without touching the session.
 */
export interface NotificationCardConsumption {
  /** Globally unique callback event id. */
  eventId: string
  /** The choice the operator clicked. */
  choice: NotificationCardChoice
  /** Clicking user's open_id, kept for the audit line of the injected message. */
  operatorId: string
  /** ISO time the callback was claimed. */
  at: string
  /** Feishu message id of the card, when the callback carried one. */
  messageId?: string
  /** True after the choice semantics were accepted by sessionController.prompt. */
  injected: boolean
  /** True after the delayed card update call succeeded. */
  cardUpdated: boolean
}

/**
 * One button item of a sent needs-human card, keyed by its opaque actionId.
 *
 * It keeps everything a later callback needs: the feature, the event state
 * version, the target chatId and the complete semantics of all three choices.
 * The entry is written only after the card transport reported success.
 */
export interface NotificationCardActionRecord {
  actionId: string
  workspace: string
  feature: string
  eventKind: NotifyEventKind
  stateVersion: string
  chatId: string
  threadId?: string
  /** Stable per-event key: `ticket:<id>`, `review:findings`, `run:dispatch-failed`. */
  itemKey: string
  itemKind: NotificationCardItemKind
  ticketId?: string
  /** Short label used to tell items apart in a multi-item card. */
  itemLabel: string
  /** The 04 heading, shown again on the selected card. */
  title: string
  /** Host language the card was rendered in (selected card copy). */
  language: HostLanguage
  /** The actual button labels of this item (they may carry the ticket id). */
  choiceLabels: Record<NotificationCardChoice, string>
  /** The complete sentence each choice means; injected as a user message. */
  choiceSemantics: Record<NotificationCardChoice, string>
  /** Present on a human decision card: the "see details" button of this request. */
  detail?: NotificationCardDetailAction
  createdAt: string
  expiresAt: string
  consumed?: NotificationCardConsumption
}

/**
 * One structured option captured in a delivered decision card's snapshot
 * (notification-experience/07 supplies `options` on written requests).
 *
 * The label, role and optional one-line consequence are the parts a later
 * substantive/clarification comparison needs. Unknown extra keys an option
 * carried are preserved verbatim so the persisted snapshot never loses data a
 * newer producer wrote.
 */
export interface NotificationDecisionCardOption {
  /** Stable option id inside the decision. */
  id: string
  /** Short human-readable button label. */
  label: string
  /** Existing callback semantics the option maps to. */
  role: NotificationCardChoice
  /** Optional one-line consequence of choosing this option. */
  consequence?: string
  [key: string]: unknown
}

/**
 * The facts of one sent version of a written decision's main card
 * (notification-experience/14).
 *
 * This is a snapshot, not a live view: later edits to the decision record do
 * not rewrite it. It carries everything a later sender needs to decide whether
 * a newer version is a substantive change (question title, readable
 * requirement name, options and recommendation) or only a clarification of the
 * supporting prose (`decide` / `whyNow` / `recommendation` / `howToReply`), and
 * to rebuild that card's visible content.
 */
export interface NotificationDecisionCardSnapshot {
  /** Stable written request id (`hd-…`, `rr-…`, `hd-auth`, …). */
  decisionId: string
  /** Written request version the card was rendered from. */
  decisionVersion: number
  /** Event state version the card was delivered under. */
  stateVersion: string
  /** Absolute Workspace root of the feature. */
  workspace: string
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** Chat the main card was delivered to. */
  chatId: string
  /** Thread the main card was delivered to, when it had one. */
  threadId?: string
  /**
   * Human-readable requirement name the card was rendered with
   * (`event.displayTitle`), when the event carried one. Never invented from a
   * feature slug.
   */
  requirementName?: string
  /** The question heading of the card. */
  title: string
  /** Line 1 of the written request (what the person must decide). */
  decide: string
  /** Line 2 (why this needs the person now). */
  whyNow: string
  /** Line 3 (the recommendation as written). */
  recommendation: string
  /** Line 4 (how to reply). */
  howToReply: string
  /**
   * Structured options the delivered version provided, when it had any.
   * Absent for records without options; never synthesized here.
   */
  options?: NotificationDecisionCardOption[]
  /** Id of the recommended option, when the delivered version named one. */
  recommendedOptionId?: string
}

/**
 * One delivered written decision main card (notification-experience/14).
 *
 * A record exists only for a delivery the transport confirmed with a non-empty
 * provider `messageId`: a card that fell back to text or whose receipt named
 * no message id leaves no record, so nothing ever fabricates an id to update.
 * Sending a newer version appends another record; older records stay in place
 * so the previous card can still be invalidated by its own message id.
 * Refreshing the same message in place (notification-experience/16) replaces
 * the record with the same `messageId`, so its snapshot describes what that
 * card now shows.
 */
export interface NotificationDecisionCardRecord {
  /** Provider message id of the delivered main card; always non-empty. */
  messageId: string
  /**
   * The actionId of the card's action mapping in `cardActions`. A later
   * sender checks that mapping's existing `consumed` fact to tell whether the
   * card was answered; there is no separate answered flag on this record.
   */
  actionId: string
  /** ISO time the delivery was accounted for. */
  sentAt: string
  /** The sent version's snapshot. */
  snapshot: NotificationDecisionCardSnapshot
}

/** The whole notification state file. */
export interface NotificationState {
  version: 1
  /** Recorded delivery targets; presence alone never means "on". */
  subscriptions: NotificationSubscription[]
  /** Workspace-level master switches; absent = off (the default). */
  workspaceSwitches: NotificationWorkspaceSwitch[]
  /** Per-feature switch overrides; absent = on (the default). */
  featureSwitches: NotificationFeatureSwitch[]
  /** Dedupe key (`dedupeKey`) -> the last state version sent for it. */
  lastSent: Record<string, string>
  /** Per-chat buckets, keyed by chatId, refilled by the notification policy. */
  bucket: Record<string, NotificationBucket>
  /** Buffered events waiting for a coalescing window, rate-limit digest or quiet hours. */
  pending: PendingNotification[]
  /** Sent needs-human card buttons, keyed by opaque actionId. */
  cardActions: Record<string, NotificationCardActionRecord>
  /** Delivered written decision main cards with a message id, oldest first. */
  decisionCards: NotificationDecisionCardRecord[]
}

/**
 * Record the button mappings of one just-delivered needs-human card.
 *
 * A re-send of the same mapping (same opaque actionId) is idempotent. An
 * already-consumed mapping is never overwritten: the durable click and its
 * audit facts are the source of truth for duplicate suppression.
 * @param state - loaded state, mutated in place.
 * @param records - one record per actionable item of the delivered card.
 * @returns how many new / refreshed records were written.
 */
export function recordNotificationCardActions(
  state: NotificationState,
  records: readonly NotificationCardActionRecord[],
): number {
  let written = 0
  for (const record of records) {
    const existing = state.cardActions[record.actionId]
    // A click and a detail send are both durable facts: a later re-send of the
    // same mapping must never erase them (that would allow a second injection
    // or a second detail message for the same card).
    if (existing?.consumed !== undefined) continue
    if ((existing?.detail?.sends?.length ?? 0) > 0) continue
    state.cardActions[record.actionId] = record
    written += 1
  }
  return written
}

/** Find one recorded card button action by its opaque actionId. */
export function findNotificationCardAction(
  state: NotificationState,
  actionId: string,
): NotificationCardActionRecord | undefined {
  return state.cardActions[actionId]
}

/**
 * Record one delivered written decision main card (notification-experience/14).
 *
 * The record is written only after the transport confirmed delivery and named
 * a non-empty message id; callers must not call this without one. A record
 * with the same `messageId` is replaced in place: that is how a
 * clarification-only refresh of the same card (notification-experience/16)
 * moves its snapshot to the content the card now shows. A different
 * `messageId` (a new version sent as a new card) is appended, leaving every
 * earlier snapshot and message id intact for invalidating the old card.
 * @param state - loaded state, mutated in place.
 * @param record - delivered message id, actionId, time and sent-version snapshot.
 * @returns the stored record.
 */
export function recordNotificationDecisionCard(
  state: NotificationState,
  record: NotificationDecisionCardRecord,
): NotificationDecisionCardRecord {
  const normalized = normalizeDecisionCardRecord(record)
  const index = state.decisionCards.findIndex(entry => entry.messageId === normalized.messageId)
  if (index === -1) {
    state.decisionCards.push(normalized)
    return normalized
  }
  state.decisionCards[index] = normalized
  return normalized
}

/** Which delivered main cards a lookup considers. Omitted fields match anything. */
export interface NotificationDecisionCardQuery {
  /** Written request id. */
  decisionId?: string
  /** Absolute Workspace root. */
  workspace?: string
  /** Feature directory name. */
  feature?: string
  /** Target chat id. */
  chatId?: string
  /** Target thread id (only matched when the query names one). */
  threadId?: string
  /** Provider message id of one delivered card. */
  messageId?: string
  /** Event state version the card was sent under. */
  stateVersion?: string
  /** Action id of the card's mapping in `cardActions`. */
  actionId?: string
}

/**
 * List the delivered decision main cards matching a decision/target query,
 * oldest first. With no query every recorded card is returned in send order.
 * @param state - loaded state.
 * @param query - decision identity and/or target to match.
 * @returns the matching records, oldest first.
 */
export function findNotificationDecisionCards(
  state: NotificationState,
  query: NotificationDecisionCardQuery = {},
): NotificationDecisionCardRecord[] {
  return state.decisionCards.filter((record) => {
    const snapshot = record.snapshot
    if (query.decisionId !== undefined && snapshot.decisionId !== query.decisionId) return false
    if (query.workspace !== undefined && snapshot.workspace !== query.workspace) return false
    if (query.feature !== undefined && snapshot.feature !== query.feature) return false
    if (query.chatId !== undefined && snapshot.chatId !== query.chatId) return false
    if (query.threadId !== undefined && snapshot.threadId !== query.threadId) return false
    if (query.messageId !== undefined && record.messageId !== query.messageId) return false
    if (query.stateVersion !== undefined && snapshot.stateVersion !== query.stateVersion) return false
    if (query.actionId !== undefined && record.actionId !== query.actionId) return false
    return true
  })
}

/**
 * Find the most recently delivered main card of one decision/target.
 * @param state - loaded state.
 * @param query - decision identity and/or target to match.
 * @returns the newest matching record, or undefined.
 */
export function findLatestNotificationDecisionCard(
  state: NotificationState,
  query: NotificationDecisionCardQuery = {},
): NotificationDecisionCardRecord | undefined {
  const matches = findNotificationDecisionCards(state, query)
  return matches[matches.length - 1]
}

/**
 * Find the card sent before the most recent one for the same decision/target.
 *
 * Once a newer version has been delivered as a new card, this is the older
 * card that may still need invalidation by its own message id: its snapshot
 * is kept untouched even though a newer record now exists. Returns undefined
 * when only one (or no) card matches. A refreshed card (same message id,
 * updated snapshot) is still one record, so it has no previous card.
 * @param state - loaded state.
 * @param query - decision identity and/or target to match.
 * @returns the second-newest matching record, or undefined.
 */
export function findPreviousNotificationDecisionCard(
  state: NotificationState,
  query: NotificationDecisionCardQuery = {},
): NotificationDecisionCardRecord | undefined {
  const matches = findNotificationDecisionCards(state, query)
  return matches.length < 2 ? undefined : matches[matches.length - 2]
}

/**
 * Whether a delivered decision main card was already answered.
 *
 * The answer is never duplicated on the decision record: this only reads the
 * existing `consumed` fact of the card action the delivered card recorded.
 * @param state - loaded state.
 * @param record - a recorded delivered card (or its actionId).
 * @returns true only when that action mapping carries `consumed`.
 */
export function isNotificationDecisionCardAnswered(
  state: NotificationState,
  record: NotificationDecisionCardRecord | string,
): boolean {
  const actionId = typeof record === 'string' ? record : record.actionId
  return state.cardActions[actionId]?.consumed !== undefined
}

/** Stable machine codes for notification data-layer refusals. */
export type NotificationErrorCode =
  | 'notify-non-human-source'
  | 'notify-invalid-subscription'
  | 'notify-invalid-version'
  | 'notify-state-invalid'

/** A readable notification data-layer refusal. */
export class NotificationError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable reason.
   * @param details - optional structured facts.
   */
  constructor(
    readonly code: NotificationErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'NotificationError'
  }
}

/** Absolute path of this plugin's notification state file. */
export function notificationStatePath(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'notifications.json')
}

/** A fresh state: the workspace switch defaults off, so nothing is sent. */
export function emptyNotificationState(): NotificationState {
  return {
    version: 1,
    subscriptions: [],
    workspaceSwitches: [],
    featureSwitches: [],
    lastSent: {},
    bucket: {},
    pending: [],
    cardActions: {},
    decisionCards: [],
  }
}

/**
 * Absolute path of the global writable quiet-hours setting. It lives beside
 * `notifications.json` in the plugin data directory, never in the profile
 * `cordis.patch.yml` Config file.
 */
export function notificationQuietHoursPath(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'notification-quiet-hours.json')
}

/**
 * Durable `enabled` / `start` / `end` quiet-hours setting (notify-ui/03).
 *
 * One global setting, shared by every Workspace and chat. The policy reads it
 * on each submit / tick and overlays it on `notify.quietHours` from Config, so
 * a save takes effect without a Host restart. A missing file is the normal
 * "never saved" state (the Config defaults still apply); a malformed file is
 * a readable error, never a silent reset.
 */
export class NotificationQuietHoursStore {
  private tail = Promise.resolve()

  /**
   * @param file - absolute settings file path; defaults to the plugin data file.
   */
  constructor(private readonly file: string = notificationQuietHoursPath()) {}

  /** Absolute path this store reads and writes. */
  path(): string {
    return this.file
  }

  /**
   * Read the saved setting without creating the file.
   * @returns the setting, or undefined when none has been saved yet.
   */
  async read(): Promise<NotificationQuietHoursSettings | undefined> {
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
      throw new QuietHoursSettingsError(
        `superagent-workbench: quiet-hours settings at ${this.file} are not valid JSON.`,
      )
    }
    try {
      return validateQuietHoursSettings(parsed)
    } catch (error) {
      if (error instanceof QuietHoursSettingsError) {
        throw new QuietHoursSettingsError(
          `superagent-workbench: quiet-hours settings at ${this.file} are invalid: ${error.message}`,
        )
      }
      throw error
    }
  }

  /**
   * Validate and persist one setting, serialized through this store instance
   * and written atomically (temporary file renamed over the target).
   * @param input - the `enabled` / `start` / `end` shape to save.
   * @returns the canonical setting that was written.
   */
  async save(input: unknown): Promise<NotificationQuietHoursSettings> {
    const settings = validateQuietHoursSettings(input)
    const task = async (): Promise<NotificationQuietHoursSettings> => {
      const target = this.file
      await mkdir(dirname(target), { recursive: true })
      const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
      await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
      await rename(temporary, target)
      return settings
    }
    const next = this.tail.then(task, task)
    this.tail = next.then(() => undefined, () => undefined)
    return next
  }
}

/**
 * Encode the dedupe identity of one event.
 *
 * The thread id is deliberately absent: the spec's key is
 * `(chatId, workspace, feature, eventKind)`, so one event is suppressed for a
 * whole chat even when several of its threads subscribed. That is the
 * anti-noise choice: two threads in one chat are still one person. The optional
 * `itemKey` only subdivides one kind into per-item slots (each human decision
 * request); without it the key is the spec's four-tuple.
 * @param key - the event identity.
 * @returns the stable `lastSent` map key.
 */
export function dedupeKey(key: NotificationKey): string {
  const parts: string[] = [
    requireText(key.chatId, 'chatId'),
    requireText(key.workspace, 'workspace'),
    requireText(key.feature, 'feature'),
    requireEventKind(key.eventKind),
  ]
  const itemKey = optionalText(key.itemKey, 'itemKey')
  if (itemKey !== undefined) parts.push(itemKey)
  return JSON.stringify(parts)
}

/** One decoded `lastSent` entry, as `status` reports it. */
export interface DecodedDedupeKey {
  chatId: string
  workspace: string
  feature: string
  eventKind: NotifyEventKind
  /** Present for a per-item slot such as one human decision request. */
  itemKey?: string
}

/**
 * Decode a `lastSent` map key. A key this build cannot decode is reported as
 * `undefined` so `status` can still show the raw entry instead of failing.
 * @param key - a `dedupeKey` result read back from the file.
 */
export function parseDedupeKey(key: string): DecodedDedupeKey | undefined {
  let parsed
  try {
    parsed = JSON.parse(key) as unknown
  } catch {
    return undefined
  }
  if (!Array.isArray(parsed) || (parsed.length !== 4 && parsed.length !== 5)) return undefined
  const [chatId, workspace, feature, eventKind, itemKey] = parsed
  if (typeof chatId !== 'string' || chatId.trim() === '') return undefined
  if (typeof workspace !== 'string' || workspace.trim() === '') return undefined
  if (typeof feature !== 'string' || feature.trim() === '') return undefined
  if (!(NOTIFY_EVENT_KINDS as readonly string[]).includes(eventKind as string)) return undefined
  if (itemKey !== undefined && (typeof itemKey !== 'string' || itemKey.trim() === '')) return undefined
  return {
    chatId,
    workspace,
    feature,
    eventKind: eventKind as NotifyEventKind,
    ...(itemKey === undefined ? {} : { itemKey }),
  }
}

/** Find the stored workspace master switch for one Workspace root. */
export function findWorkspaceSwitch(
  state: NotificationState,
  workspace: string,
): NotificationWorkspaceSwitch | undefined {
  return state.workspaceSwitches.find(entry => entry.workspace === workspace)
}

/**
 * Whether the workspace-level master switch is on. A missing record uses the
 * built-in default, which is off.
 */
export function workspaceSwitchEnabled(state: NotificationState, workspace: string): boolean {
  return findWorkspaceSwitch(state, workspace)?.enabled ?? NOTIFY_WORKSPACE_SWITCH_DEFAULT
}

/** Find the stored per-feature switch override for one feature. */
export function findFeatureSwitch(
  state: NotificationState,
  workspace: string,
  feature: string,
): NotificationFeatureSwitch | undefined {
  return state.featureSwitches.find(entry => entry.workspace === workspace && entry.feature === feature)
}

/**
 * Whether one feature's switch is on. A feature with no record uses the
 * built-in default, which is on (also for a feature created after the switch
 * was last written).
 */
export function featureSwitchEnabled(
  state: NotificationState,
  workspace: string,
  feature: string,
): boolean {
  return findFeatureSwitch(state, workspace, feature)?.enabled ?? NOTIFY_FEATURE_SWITCH_DEFAULT
}

/**
 * The effective notification judgement: the workspace master switch AND the
 * per-feature switch. Both sides default independently (workspace off,
 * feature on).
 */
export function notificationEnabled(
  state: NotificationState,
  workspace: string,
  feature: string,
): boolean {
  return workspaceSwitchEnabled(state, workspace) && featureSwitchEnabled(state, workspace, feature)
}

/** Input for writing the workspace-level master switch. */
export interface SetWorkspaceSwitchInput {
  workspace: string
  enabled: boolean
  /**
   * Controller-p2p target the panel resolved when turning the switch on.
   * Optional for a store-level switch; the operations layer resolves it.
   */
  chatId?: string
  threadId?: string
}

/** Outcome of `setWorkspaceSwitch`. */
export interface SetWorkspaceSwitchResult {
  workspaceSwitch: NotificationWorkspaceSwitch
  /** False when the stored switch value and target were already this value. */
  changed: boolean
}

/**
 * Upsert the workspace-level master switch (default off).
 * @param state - loaded state, mutated in place.
 * @param input - Workspace root, value and optional resolved target.
 * @returns the stored switch and whether this call changed it.
 */
export function setWorkspaceSwitch(
  state: NotificationState,
  input: SetWorkspaceSwitchInput,
): SetWorkspaceSwitchResult {
  const workspace = requireText(input.workspace, 'workspace')
  if (typeof input.enabled !== 'boolean') {
    throw new NotificationError(
      'notify-invalid-subscription',
      'The workspace notification switch requires an explicit boolean `enabled`.',
      { workspace },
    )
  }
  const chatId = input.chatId === undefined ? undefined : requireText(input.chatId, 'chatId')
  const threadId = optionalText(input.threadId, 'threadId')
  if (threadId !== undefined && chatId === undefined) {
    throw new NotificationError(
      'notify-invalid-subscription',
      'A notification switch threadId requires a chatId.',
      { workspace },
    )
  }
  const existing = findWorkspaceSwitch(state, workspace)
  const workspaceSwitch: NotificationWorkspaceSwitch = {
    workspace,
    enabled: input.enabled,
    ...(chatId === undefined ? {} : { chatId }),
    ...(threadId === undefined ? {} : { threadId }),
  }
  const changed = existing === undefined
    || existing.enabled !== workspaceSwitch.enabled
    || existing.chatId !== workspaceSwitch.chatId
    || existing.threadId !== workspaceSwitch.threadId
  if (existing === undefined) state.workspaceSwitches.push(workspaceSwitch)
  else state.workspaceSwitches[state.workspaceSwitches.indexOf(existing)] = workspaceSwitch
  return { workspaceSwitch, changed }
}

/** Input for writing one per-feature switch. */
export interface SetFeatureSwitchInput {
  workspace: string
  feature: string
  enabled: boolean
}

/** Outcome of `setFeatureSwitch`. */
export interface SetFeatureSwitchResult {
  featureSwitch: NotificationFeatureSwitch
  /** False when the effective feature switch value was already this value. */
  changed: boolean
}

/**
 * Upsert one per-feature switch override (default on).
 * @param state - loaded state, mutated in place.
 * @param input - Workspace root, feature directory name and switch value.
 * @returns the stored switch and whether the effective value changed.
 */
export function setFeatureSwitch(
  state: NotificationState,
  input: SetFeatureSwitchInput,
): SetFeatureSwitchResult {
  const workspace = requireText(input.workspace, 'workspace')
  const feature = requireText(input.feature, 'feature')
  if (typeof input.enabled !== 'boolean') {
    throw new NotificationError(
      'notify-invalid-subscription',
      'A feature notification switch requires an explicit boolean `enabled`.',
      { workspace, feature },
    )
  }
  const previous = featureSwitchEnabled(state, workspace, feature)
  const existing = findFeatureSwitch(state, workspace, feature)
  const featureSwitch: NotificationFeatureSwitch = { workspace, feature, enabled: input.enabled }
  if (existing === undefined) state.featureSwitches.push(featureSwitch)
  else state.featureSwitches[state.featureSwitches.indexOf(existing)] = featureSwitch
  return { featureSwitch, changed: previous !== input.enabled }
}

/**
 * The effective delivery targets of one `(workspace, feature)`.
 *
 * Returns nothing unless `workspace switch AND feature switch` is true. When
 * it is, explicit subscription targets for the feature come first (one per
 * chat, file order, exactly like the old `subscribedTargets`), followed by
 * the Workspace switch's resolved controller-p2p target when it names another
 * chat. That target is what lets a default-on feature with no subscription
 * record notify as soon as the workspace master switch is on.
 * @param state - loaded state.
 * @param workspace - absolute Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @returns the distinct delivery targets.
 */
export function notificationTargets(
  state: NotificationState,
  workspace: string,
  feature: string,
): NotificationDeliveryTarget[] {
  if (!notificationEnabled(state, workspace, feature)) return []
  const targets: NotificationDeliveryTarget[] = []
  const chats = new Set<string>()
  for (const subscription of state.subscriptions) {
    if (subscription.workspace !== workspace || subscription.feature !== feature) continue
    if (chats.has(subscription.chatId)) continue
    chats.add(subscription.chatId)
    targets.push(subscription)
  }
  const workspaceSwitch = findWorkspaceSwitch(state, workspace)
  if (workspaceSwitch?.enabled === true
    && workspaceSwitch.chatId !== undefined
    && !chats.has(workspaceSwitch.chatId)) {
    targets.push({
      chatId: workspaceSwitch.chatId,
      ...(workspaceSwitch.threadId === undefined ? {} : { threadId: workspaceSwitch.threadId }),
      workspace,
      feature,
    })
  }
  return targets
}

/**
 * Find the exact subscription for a four-key tuple.
 * @param state - loaded state.
 * @param key - chat / thread / workspace / feature.
 * @returns the record, or undefined.
 */
export function findSubscription(
  state: NotificationState,
  key: SubscriptionKey,
): NotificationSubscription | undefined {
  const chatId = requireText(key.chatId, 'chatId')
  const workspace = requireText(key.workspace, 'workspace')
  const feature = requireText(key.feature, 'feature')
  const threadId = optionalText(key.threadId, 'threadId')
  return state.subscriptions.find(subscription => subscription.chatId === chatId
    && subscription.threadId === threadId
    && subscription.workspace === workspace
    && subscription.feature === feature)
}

/**
 * Every effective delivery target that matches one event key. The workspace
 * switch AND feature switch must both be on; a missing switch uses its own
 * default. A key without a thread matches every thread of that chat; the
 * dedupe identity then suppresses the event for the whole chat.
 * @param state - loaded state.
 * @param key - the event identity.
 * @returns the matching delivery targets.
 */
export function matchingNotificationTargets(
  state: NotificationState,
  key: NotificationKey,
): NotificationDeliveryTarget[] {
  const chatId = requireText(key.chatId, 'chatId')
  const workspace = requireText(key.workspace, 'workspace')
  const feature = requireText(key.feature, 'feature')
  const threadId = optionalText(key.threadId, 'threadId')
  requireEventKind(key.eventKind)
  return notificationTargets(state, workspace, feature).filter(target => target.chatId === chatId
    && (threadId === undefined || target.threadId === threadId))
}

/**
 * Legacy name of {@link matchingNotificationTargets}. It now returns the
 * effective (AND-gated) delivery targets, never raw subscription records.
 */
export function matchingSubscriptions(
  state: NotificationState,
  key: NotificationKey,
): NotificationDeliveryTarget[] {
  return matchingNotificationTargets(state, key)
}

/** Input for writing one subscription. */
export interface SubscribeInput extends SubscriptionKey {
  /** Declared source; only `human` is accepted. */
  by: NotifyActor
  /** ISO time; the caller's clock makes tests deterministic. */
  at?: string
}

/** Outcome of `subscribe`. */
export interface SubscribeResult {
  subscription: NotificationSubscription
  /** False when an identical subscription already existed. */
  created: boolean
}

/**
 * Record a subscription on an already-loaded state.
 *
 * This is the single write gate for "who may subscribe": any source other
 * than `human` is refused with a readable reason before the state is touched.
 * Re-subscribing the same tuple is idempotent and keeps the original `at`.
 * Recording a target does **not** turn notifications on: the workspace switch
 * (default off) AND the feature switch (default on) still decide delivery.
 * @param state - loaded state, mutated in place.
 * @param input - subscription identity, source and time.
 * @returns the stored record and whether it was new.
 */
export function subscribe(state: NotificationState, input: SubscribeInput): SubscribeResult {
  const threadId = optionalText(input.threadId, 'threadId')
  const key: SubscriptionKey = {
    chatId: requireText(input.chatId, 'chatId'),
    ...(threadId === undefined ? {} : { threadId }),
    workspace: requireText(input.workspace, 'workspace'),
    feature: requireText(input.feature, 'feature'),
  }
  if (input.by !== 'human') {
    throw new NotificationError(
      'notify-non-human-source',
      `Notification subscriptions may only be created by a human. `
        + `The request for feature ${JSON.stringify(key.feature)} declared source ${JSON.stringify(input.by)}; `
        + 'a human must explicitly ask for notifications, and an agent never subscribes itself.',
      { ...key, by: input.by },
    )
  }
  const existing = findSubscription(state, key)
  if (existing !== undefined) return { subscription: existing, created: false }
  const at = input.at === undefined ? new Date().toISOString() : requireText(input.at, 'at')
  const subscription: NotificationSubscription = {
    chatId: key.chatId,
    ...(key.threadId === undefined ? {} : { threadId: key.threadId }),
    workspace: key.workspace,
    feature: key.feature,
    by: 'human',
    at,
  }
  state.subscriptions.push(subscription)
  return { subscription, created: true }
}

/**
 * Remove one subscription from an already-loaded state.
 * @param state - loaded state, mutated in place.
 * @param key - the exact chat / thread / workspace / feature tuple.
 * @returns the removed record, or undefined when there was none.
 */
export function unsubscribe(
  state: NotificationState,
  key: SubscriptionKey,
): NotificationSubscription | undefined {
  const existing = findSubscription(state, key)
  if (existing === undefined) return undefined
  state.subscriptions = state.subscriptions.filter(subscription => subscription !== existing)
  return existing
}

/** What closing one feature's notification state removed from the store. */
export interface FeatureNotificationCleanup {
  /** Every subscription removed for the `(workspace, feature)` pair; all chats / threads. */
  removedSubscriptions: NotificationSubscription[]
  /** How many pending entries were dropped for the same pair. */
  removedPending: number
}

/**
 * Close the notification state of one feature: drop every subscription and
 * every pending entry for exactly one `(workspace, feature)` pair.
 *
 * This is the archive cleanup, not a user `off`: every delivery target and
 * pending entry of the feature is removed at once, and the feature's switch
 * override is dropped so it is not left behind. No buffered or later event can
 * be delivered to a feature that left the panel and the scheduler. `lastSent`
 * keeps its dedupe memory and the token buckets stay per chat; other features,
 * other workspaces and the workspace master switch are left untouched.
 * @param state - loaded state, mutated in place.
 * @param workspace - canonical Workspace root of the archived feature.
 * @param feature - feature directory name under `.scratch/`.
 * @returns the removed subscriptions and the count of removed pending entries.
 */
export function clearFeatureNotifications(
  state: NotificationState,
  workspace: string,
  feature: string,
): FeatureNotificationCleanup {
  const matches = (entry: { workspace: string; feature: string }): boolean =>
    entry.workspace === workspace && entry.feature === feature
  const removedSubscriptions = state.subscriptions.filter(matches)
  if (removedSubscriptions.length > 0) {
    state.subscriptions = state.subscriptions.filter(entry => !matches(entry))
  }
  const removedPending = state.pending.filter(matches).length
  if (removedPending > 0) {
    state.pending = state.pending.filter(entry => !matches(entry))
  }
  state.featureSwitches = state.featureSwitches.filter(entry => !matches(entry))
  return { removedSubscriptions, removedPending }
}

/**
 * Decide whether one event still needs a send, from state alone.
 *
 * False when the workspace switch AND the feature switch are not both on (the
 * defaults are workspace off, feature on), false when no delivery target
 * matches the key, false when the same state version was already recorded,
 * true otherwise. This function only reads: it never records a send, so a
 * false answer has no side effect.
 * Conversation-level pre-send validation lives in `NotifyOperations`.
 * @param state - loaded state.
 * @param key - the event identity.
 * @param version - the event's state version (must be non-empty).
 * @returns whether the event would be sent.
 */
export function notificationNeedsSend(
  state: NotificationState,
  key: NotificationKey,
  version: string,
): boolean {
  const stateVersion = requireVersion(version)
  if (matchingNotificationTargets(state, key).length === 0) return false
  return state.lastSent[dedupeKey(key)] !== stateVersion
}

/**
 * Record that one event version was sent, from state alone.
 *
 * Refuses to record a send for an unsubscribed event: `markSent` never invents
 * subscription history. Returns false (and writes nothing via the caller's
 * decision) when there is nothing to record.
 * @param state - loaded state, mutated in place.
 * @param key - the event identity.
 * @param version - the sent state version (must be non-empty).
 * @returns whether a version was recorded.
 */
export function notificationMarkSent(
  state: NotificationState,
  key: NotificationKey,
  version: string,
): boolean {
  const stateVersion = requireVersion(version)
  if (matchingNotificationTargets(state, key).length === 0) return false
  state.lastSent[dedupeKey(key)] = stateVersion
  return true
}

/**
 * Serialized, atomic read-modify-write access to `notifications.json`.
 *
 * The file path is injectable so unit tests can point at a temporary file
 * without changing `DSH_HOME`; production always uses the plugin data path.
 */
export class NotificationStore {
  private tail = Promise.resolve()

  /**
   * @param file - absolute state file path; defaults to the plugin data file.
   */
  constructor(private readonly file: string = notificationStatePath()) {}

  /** Absolute path this store reads and writes. */
  path(): string {
    return this.file
  }

  /**
   * Read the state without creating the file. A missing file is the normal
   * default-off state; a malformed file is a readable error, never a silent
   * reset (which would re-send everything).
   * @returns a fresh copy of the state.
   */
  async read(): Promise<NotificationState> {
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if (isEnoent(error)) return emptyNotificationState()
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      throw new NotificationError(
        'notify-state-invalid',
        `superagent-workbench: notification state at ${this.file} is not valid JSON.`,
        { path: this.file },
      )
    }
    return parseState(parsed, this.file)
  }

  /**
   * Run one state mutation exclusively and persist it when the callback
   * settles. A callback that throws leaves the file unchanged.
   * @param mutate - callback that mutates the freshly loaded state.
   * @returns the callback's result.
   */
  run<T>(mutate: (state: NotificationState) => Promise<T> | T): Promise<T> {
    const task = async (): Promise<T> => {
      const state = await this.read()
      const result = await mutate(state)
      await this.write(state)
      return result
    }
    const next = this.tail.then(task, task)
    this.tail = next.then(() => undefined, () => undefined)
    return next
  }

  /** Write the state atomically through a temporary file and a rename. */
  private async write(state: NotificationState): Promise<void> {
    const target = this.file
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
}

function parseState(parsed: unknown, file: string): NotificationState {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw invalidState(file, 'the root must be an object')
  }
  const record = parsed as Record<string, unknown>
  if (record.version !== 1) {
    throw invalidState(file, `unsupported version ${JSON.stringify(record.version)}`)
  }
  if (!Array.isArray(record.subscriptions)) {
    throw invalidState(file, 'subscriptions must be an array')
  }
  const subscriptions = record.subscriptions.map((entry, index) => parseSubscription(entry, file, index))
  const workspaceSwitches = parseWorkspaceSwitches(record.workspaceSwitches, file)
  const featureSwitches = parseFeatureSwitches(record.featureSwitches, file)

  const lastSent = parseLastSent(record.lastSent, file)
  const bucket = parseBucket(record.bucket, file)
  const pending = parsePending(record.pending, file)
  const cardActions = parseCardActions(record.cardActions, file)
  const decisionCards = parseDecisionCards(record.decisionCards, file)
  return { version: 1, subscriptions, workspaceSwitches, featureSwitches, lastSent, bucket, pending, cardActions, decisionCards }
}

function parseWorkspaceSwitches(value: unknown, file: string): NotificationWorkspaceSwitch[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw invalidState(file, 'workspaceSwitches must be an array')
  return value.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw invalidState(file, `workspaceSwitches[${index}] must be an object`)
    }
    const record = entry as Record<string, unknown>
    const workspace = readText(record.workspace, file, `workspaceSwitches[${index}].workspace`)
    if (typeof record.enabled !== 'boolean') {
      throw invalidState(file, `workspaceSwitches[${index}].enabled must be a boolean`)
    }
    const chatId = record.chatId === undefined
      ? undefined
      : readText(record.chatId, file, `workspaceSwitches[${index}].chatId`)
    const threadId = record.threadId === undefined
      ? undefined
      : readText(record.threadId, file, `workspaceSwitches[${index}].threadId`)
    if (threadId !== undefined && chatId === undefined) {
      throw invalidState(file, `workspaceSwitches[${index}].threadId requires chatId`)
    }
    return {
      workspace,
      enabled: record.enabled,
      ...(chatId === undefined ? {} : { chatId }),
      ...(threadId === undefined ? {} : { threadId }),
    }
  })
}

function parseFeatureSwitches(value: unknown, file: string): NotificationFeatureSwitch[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw invalidState(file, 'featureSwitches must be an array')
  return value.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw invalidState(file, `featureSwitches[${index}] must be an object`)
    }
    const record = entry as Record<string, unknown>
    const workspace = readText(record.workspace, file, `featureSwitches[${index}].workspace`)
    const feature = readText(record.feature, file, `featureSwitches[${index}].feature`)
    if (typeof record.enabled !== 'boolean') {
      throw invalidState(file, `featureSwitches[${index}].enabled must be a boolean`)
    }
    return { workspace, feature, enabled: record.enabled }
  })
}

function parseSubscription(entry: unknown, file: string, index: number): NotificationSubscription {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    throw invalidState(file, `subscriptions[${index}] must be an object`)
  }
  const record = entry as Record<string, unknown>
  const chatId = readText(record.chatId, file, `subscriptions[${index}].chatId`)
  const workspace = readText(record.workspace, file, `subscriptions[${index}].workspace`)
  const feature = readText(record.feature, file, `subscriptions[${index}].feature`)
  const at = readText(record.at, file, `subscriptions[${index}].at`)
  const by = record.by === 'human' || record.by === 'agent' ? record.by : undefined
  if (by === undefined) {
    throw invalidState(file, `subscriptions[${index}].by must be "human" or "agent"`)
  }
  const threadId = record.threadId === undefined
    ? undefined
    : readText(record.threadId, file, `subscriptions[${index}].threadId`)
  return {
    chatId,
    ...(threadId === undefined ? {} : { threadId }),
    workspace,
    feature,
    by,
    at,
  }
}

function parseLastSent(value: unknown, file: string): Record<string, string> {
  if (value === undefined) return {}
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidState(file, 'lastSent must be an object mapping dedupe keys to versions')
  }
  const entries: Record<string, string> = {}
  for (const [key, version] of Object.entries(value)) {
    if (typeof version !== 'string' || version === '') {
      throw invalidState(file, `lastSent[${JSON.stringify(key)}] must be a non-empty version string`)
    }
    entries[key] = version
  }
  return entries
}

function parseBucket(value: unknown, file: string): Record<string, NotificationBucket> {
  if (value === undefined) return {}
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidState(file, 'bucket must be an object')
  }
  return { ...(value as Record<string, NotificationBucket>) }
}

function parsePending(value: unknown, file: string): PendingNotification[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw invalidState(file, 'pending must be an array')
  // A snapshot of a retired kind (`batch.advanced` / `run.failed`) may still
  // sit in an older Host's buffer. Drop it on read: those kinds no longer have
  // a template, and keeping it would make the tick render an empty message.
  return (value as PendingNotification[]).filter(entry => entry !== null
    && typeof entry === 'object'
    && (NOTIFY_EVENT_KINDS as readonly string[]).includes(entry.eventKind as string))
}

/**
 * Parse the durable card-action map. Older state files have no `cardActions`
 * key and simply read as empty; a malformed record is a readable error rather
 * than a silent reset (which would drop click idempotency).
 */
function parseCardActions(value: unknown, file: string): Record<string, NotificationCardActionRecord> {
  if (value === undefined) return {}
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidState(file, 'cardActions must be an object keyed by actionId')
  }
  const records: Record<string, NotificationCardActionRecord> = {}
  for (const [actionId, entry] of Object.entries(value)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw invalidState(file, `cardActions[${JSON.stringify(actionId)}] must be an object`)
    }
    const record = entry as Record<string, unknown>
    if (actionId.trim() === '') throw invalidState(file, 'cardActions keys must be non-empty actionIds')
    if (record.actionId !== actionId) {
      throw invalidState(file, `cardActions[${JSON.stringify(actionId)}].actionId must match its key`)
    }
    for (const field of ['workspace', 'feature', 'stateVersion', 'chatId', 'itemKey', 'itemLabel', 'title', 'createdAt', 'expiresAt'] as const) {
      if (typeof record[field] !== 'string' || (record[field] as string).trim() === '') {
        throw invalidState(file, `cardActions[${JSON.stringify(actionId)}].${field} must be a non-empty string`)
      }
    }
    if (record.eventKind !== 'run.needs-human') {
      throw invalidState(file, `cardActions[${JSON.stringify(actionId)}].eventKind must be "run.needs-human"`)
    }
    if (record.itemKind !== 'ticket'
      && record.itemKind !== 'review-findings'
      && record.itemKind !== 'dispatch-failed'
      && record.itemKind !== 'human-decision') {
      throw invalidState(file, `cardActions[${JSON.stringify(actionId)}].itemKind is not a card item kind`)
    }
    if (record.language !== 'zh' && record.language !== 'en') {
      throw invalidState(file, `cardActions[${JSON.stringify(actionId)}].language must be "zh" or "en"`)
    }
    if (!isChoiceMap(record.choiceLabels) || !isChoiceMap(record.choiceSemantics)) {
      throw invalidState(file, `cardActions[${JSON.stringify(actionId)}] must keep labels and semantics for all three choices`)
    }
    if (record.ticketId !== undefined && typeof record.ticketId !== 'string') {
      throw invalidState(file, `cardActions[${JSON.stringify(actionId)}].ticketId must be a string when present`)
    }
    if (record.threadId !== undefined && typeof record.threadId !== 'string') {
      throw invalidState(file, `cardActions[${JSON.stringify(actionId)}].threadId must be a string when present`)
    }
    if (record.detail !== undefined) {
      parseCardDetail(record.detail, file, actionId)
    }
    if (record.consumed !== undefined) {
      if (record.consumed === null || typeof record.consumed !== 'object' || Array.isArray(record.consumed)) {
        throw invalidState(file, `cardActions[${JSON.stringify(actionId)}].consumed must be an object when present`)
      }
      const consumed = record.consumed as Record<string, unknown>
      if (typeof consumed.eventId !== 'string' || consumed.eventId.trim() === ''
        || typeof consumed.operatorId !== 'string' || consumed.operatorId.trim() === ''
        || typeof consumed.at !== 'string' || consumed.at.trim() === ''
        || !NOTIFICATION_CARD_CHOICES.includes(consumed.choice as NotificationCardChoice)
        || typeof consumed.injected !== 'boolean'
        || typeof consumed.cardUpdated !== 'boolean') {
        throw invalidState(file, `cardActions[${JSON.stringify(actionId)}].consumed has an unsupported shape`)
      }
    }
    records[actionId] = record as unknown as NotificationCardActionRecord
  }
  return records
}

/**
 * Validate the optional "see details" payload of one card action record.
 *
 * A malformed payload is a readable state error (it would otherwise make a
 * detail click render an empty message), never a silent drop.
 */
function parseCardDetail(value: unknown, file: string, actionId: string): void {
  const label = `cardActions[${JSON.stringify(actionId)}].detail`
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidState(file, `${label} must be an object when present`)
  }
  const detail = value as Record<string, unknown>
  for (const field of ['label', 'requestId', 'title', 'whyNow', 'recommendation', 'howToReply'] as const) {
    if (typeof detail[field] !== 'string' || (detail[field] as string).trim() === '') {
      throw invalidState(file, `${label}.${field} must be a non-empty string`)
    }
  }
  // A ticket number is kept only for an escalated needs-decision request; a
  // conversation question has none and must not fabricate one.
  if (detail.task !== undefined && (typeof detail.task !== 'string' || detail.task.trim() === '')) {
    throw invalidState(file, `${label}.task must be a non-empty string when present`)
  }
  if (typeof detail.version !== 'number' || !Number.isInteger(detail.version) || detail.version < 1) {
    throw invalidState(file, `${label}.version must be a positive integer`)
  }
  if (detail.sends === undefined) return
  if (!Array.isArray(detail.sends)) throw invalidState(file, `${label}.sends must be an array when present`)
  for (const [index, entry] of detail.sends.entries()) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw invalidState(file, `${label}.sends[${index}] must be an object`)
    }
    const send = entry as Record<string, unknown>
    if (typeof send.eventId !== 'string' || send.eventId.trim() === '') {
      throw invalidState(file, `${label}.sends[${index}].eventId must be a non-empty string`)
    }
    if (typeof send.at !== 'string' || send.at.trim() === '') {
      throw invalidState(file, `${label}.sends[${index}].at must be a non-empty string`)
    }
    if (typeof send.sent !== 'boolean') {
      throw invalidState(file, `${label}.sends[${index}].sent must be a boolean`)
    }
    if (send.messageId !== undefined && typeof send.messageId !== 'string') {
      throw invalidState(file, `${label}.sends[${index}].messageId must be a string when present`)
    }
  }
}

function isChoiceMap(value: unknown): value is Record<NotificationCardChoice, string> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const map = value as Record<string, unknown>
  return NOTIFICATION_CARD_CHOICES.every(choice => typeof map[choice] === 'string' && (map[choice] as string).trim() !== '')
}

/**
 * Validate and normalize one in-memory decision-card record before writing.
 * The same rules as the on-disk parser apply, so the store never writes a
 * shape a later read would refuse.
 */
function normalizeDecisionCardRecord(record: NotificationDecisionCardRecord): NotificationDecisionCardRecord {
  return parseDecisionCardRecord(record, '<memory>', 'decisionCard')
}

/**
 * Parse the durable delivered-decision-card list. Older state files have no
 * `decisionCards` key and simply read as empty; existing card-action records
 * are untouched. A malformed entry is a readable state error rather than a
 * silent drop (which would lose the only message id able to update a card).
 */
function parseDecisionCards(value: unknown, file: string): NotificationDecisionCardRecord[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw invalidState(file, 'decisionCards must be an array')
  const records: NotificationDecisionCardRecord[] = []
  const seenMessageIds = new Set<string>()
  for (const [index, entry] of value.entries()) {
    const record = parseDecisionCardRecord(entry, file, `decisionCards[${index}]`)
    if (seenMessageIds.has(record.messageId)) {
      throw invalidState(file, `decisionCards[${index}].messageId duplicates another delivered card`)
    }
    seenMessageIds.add(record.messageId)
    records.push(record)
  }
  return records
}

/** Validate one delivered main-card record and return a detached copy. */
function parseDecisionCardRecord(entry: unknown, file: string, label: string): NotificationDecisionCardRecord {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    throw invalidState(file, `${label} must be an object`)
  }
  const record = entry as Record<string, unknown>
  const messageId = readText(record.messageId, file, `${label}.messageId`)
  const actionId = readText(record.actionId, file, `${label}.actionId`)
  const sentAt = readText(record.sentAt, file, `${label}.sentAt`)
  const snapshot = parseDecisionCardSnapshot(record.snapshot, file, `${label}.snapshot`)
  return { messageId, actionId, sentAt, snapshot }
}

/** Validate one sent-version snapshot and return a detached copy. */
function parseDecisionCardSnapshot(value: unknown, file: string, label: string): NotificationDecisionCardSnapshot {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidState(file, `${label} must be an object`)
  }
  const snapshot = value as Record<string, unknown>
  const decisionId = readText(snapshot.decisionId, file, `${label}.decisionId`)
  const stateVersion = readText(snapshot.stateVersion, file, `${label}.stateVersion`)
  const workspace = readText(snapshot.workspace, file, `${label}.workspace`)
  const feature = readText(snapshot.feature, file, `${label}.feature`)
  const chatId = readText(snapshot.chatId, file, `${label}.chatId`)
  const title = readText(snapshot.title, file, `${label}.title`)
  const decide = readText(snapshot.decide, file, `${label}.decide`)
  const whyNow = readText(snapshot.whyNow, file, `${label}.whyNow`)
  const recommendation = readText(snapshot.recommendation, file, `${label}.recommendation`)
  const howToReply = readText(snapshot.howToReply, file, `${label}.howToReply`)
  if (typeof snapshot.decisionVersion !== 'number'
    || !Number.isInteger(snapshot.decisionVersion)
    || snapshot.decisionVersion < 1) {
    throw invalidState(file, `${label}.decisionVersion must be a positive integer`)
  }
  const threadId = snapshot.threadId === undefined
    ? undefined
    : readText(snapshot.threadId, file, `${label}.threadId`)
  const requirementName = snapshot.requirementName === undefined
    ? undefined
    : readText(snapshot.requirementName, file, `${label}.requirementName`)
  const options = snapshot.options === undefined
    ? undefined
    : parseDecisionCardOptions(snapshot.options, file, `${label}.options`)
  const recommendedOptionId = snapshot.recommendedOptionId === undefined
    ? undefined
    : readText(snapshot.recommendedOptionId, file, `${label}.recommendedOptionId`)
  if (recommendedOptionId !== undefined
    && (options === undefined || !options.some(option => option.id === recommendedOptionId))) {
    throw invalidState(file, `${label}.recommendedOptionId must name one of the snapshot's options`)
  }
  return {
    decisionId,
    decisionVersion: snapshot.decisionVersion,
    stateVersion,
    workspace,
    feature,
    chatId,
    ...(threadId === undefined ? {} : { threadId }),
    ...(requirementName === undefined ? {} : { requirementName }),
    title,
    decide,
    whyNow,
    recommendation,
    howToReply,
    ...(options === undefined ? {} : { options }),
    ...(recommendedOptionId === undefined ? {} : { recommendedOptionId }),
  }
}

/**
 * Validate the optional structured options of a sent snapshot. Options are
 * only kept when the delivered version actually provided them; an absent
 * field is never filled with synthesized choices. Any extra keys on an option
 * are preserved verbatim for newer producers.
 */
function parseDecisionCardOptions(value: unknown, file: string, label: string): NotificationDecisionCardOption[] {
  if (!Array.isArray(value)) throw invalidState(file, `${label} must be an array when present`)
  if (value.length === 0 || value.length > 3) {
    throw invalidState(file, `${label} must hold between 1 and 3 options`)
  }
  const options: NotificationDecisionCardOption[] = []
  const ids = new Set<string>()
  for (const [index, entry] of value.entries()) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw invalidState(file, `${label}[${index}] must be an object`)
    }
    const raw = entry as Record<string, unknown>
    const id = readText(raw.id, file, `${label}[${index}].id`)
    if (ids.has(id)) throw invalidState(file, `${label}[${index}].id must be unique`)
    ids.add(id)
    const shortLabel = readText(raw.label, file, `${label}[${index}].label`)
    if (!NOTIFICATION_CARD_CHOICES.includes(raw.role as NotificationCardChoice)) {
      throw invalidState(file, `${label}[${index}].role must be one of ${NOTIFICATION_CARD_CHOICES.join(', ')}`)
    }
    const consequence = raw.consequence === undefined
      ? undefined
      : readText(raw.consequence, file, `${label}[${index}].consequence`)
    const option: NotificationDecisionCardOption = {
      ...raw,
      id,
      label: shortLabel,
      role: raw.role as NotificationCardChoice,
      ...(consequence === undefined ? {} : { consequence }),
    }
    options.push(option)
  }
  return options
}

function invalidState(file: string, reason: string): NotificationError {
  return new NotificationError(
    'notify-state-invalid',
    `superagent-workbench: notification state at ${file} has an unsupported shape: ${reason}.`,
    { path: file, reason },
  )
}

function readText(value: unknown, file: string, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalidState(file, `${label} must be a non-empty string`)
  }
  return value.trim()
}

function requireText(value: string, label: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') {
    throw new NotificationError(
      'notify-invalid-subscription',
      `A notification key requires a non-empty ${label}.`,
      { field: label },
    )
  }
  return text
}

function optionalText(value: string | undefined, label: string): string | undefined {
  if (value === undefined) return undefined
  return requireText(value, label)
}

function requireVersion(value: string): string {
  const version = typeof value === 'string' ? value.trim() : ''
  if (version === '') {
    throw new NotificationError(
      'notify-invalid-version',
      'A notification state version must be a non-empty string; an empty version would make every send look identical.',
    )
  }
  return version
}

function requireEventKind(value: string): NotifyEventKind {
  if (!(NOTIFY_EVENT_KINDS as readonly string[]).includes(value)) {
    throw new NotificationError(
      'notify-invalid-subscription',
      `Unknown notification event kind ${JSON.stringify(value)}. `
        + `Expected one of: ${NOTIFY_EVENT_KINDS.join(', ')}.`,
      { eventKind: value },
    )
  }
  return value as NotifyEventKind
}

function isEnoent(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
}
