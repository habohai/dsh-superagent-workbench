/**
 * Durable notification state for the Superagent Workbench.
 *
 * One plugin-owned JSON file (`notifications.json` under the plugin data
 * directory) carries everything the notification feature must remember across
 * a Host restart:
 *
 * - `subscriptions`: who asked to be told about which feature. The default is
 *   absence, so an empty file means "send nothing". A subscription is keyed by
 *   `(chatId, threadId, workspace, feature)`, records `by` (only `human` may
 *   subscribe) and `at`.
 * - `lastSent`: the dedupe memory `(chatId, workspace, feature, eventKind)` ->
 *   state version. A version is a deterministic snapshot value (a run's
 *   `updatedAt`, a review cycle, a `need_you` content hash), never a wall
 *   clock, so the same state stays suppressed after a restart and only a real
 *   state change re-enables a send.
 * - `bucket`: the per-chat token bucket ticket 03 refills on the Host tick.
 * - `pending`: the coalescing / rate-limit / quiet-hours buffer (tickets 03
 *   and 05). Ticket 03 stores the captured event facts and a readable reason
 *   so a window or digest can be rendered after the live state has moved on.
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
import type { NotifyEvent } from './notification-events.js'
import {
  QuietHoursSettingsError,
  validateQuietHoursSettings,
} from './notification-quiet-hours.js'
import type { NotificationQuietHoursSettings } from './notification-quiet-hours.js'

/** The five event kinds the notification feature may ever send. */
export const NOTIFY_EVENT_KINDS = [
  'run.needs-human',
  'run.completed',
  'batch.advanced',
  'run.failed',
  'run.orchestrator-failed',
] as const

/** One of the five sendable notification event kinds. */
export type NotifyEventKind = (typeof NOTIFY_EVENT_KINDS)[number]

/**
 * Who asked for a subscription. Only `human` may write one: an agent must
 * never be able to subscribe itself (and so amplify its own progress).
 */
export type NotifyActor = 'human' | 'agent'

/** One recorded subscription; its identity is the four-key tuple below. */
export interface NotificationSubscription {
  /** Provider chat id the subscription delivers to. */
  chatId: string
  /** Provider thread / topic id, when the subscription targets a thread. */
  threadId?: string
  /** Absolute Workspace root the feature belongs to. */
  workspace: string
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** Source of the subscription; only `human` is ever stored. */
  by: NotifyActor
  /** ISO time the subscription was first written. */
  at: string
}

/** Identity of one subscription. */
export interface SubscriptionKey extends ConversationRef {
  workspace: string
  feature: string
}

/** Identity of one dedupe slot: `(chatId, workspace, feature, eventKind)`. */
export interface NotificationKey {
  chatId: string
  /** Optional thread selector; it is not part of the dedupe identity. */
  threadId?: string
  workspace: string
  feature: string
  eventKind: NotifyEventKind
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

/** The whole notification state file. */
export interface NotificationState {
  version: 1
  subscriptions: NotificationSubscription[]
  /** Dedupe key (`dedupeKey`) -> the last state version sent for it. */
  lastSent: Record<string, string>
  /** Per-chat buckets, keyed by chatId, refilled by the notification policy. */
  bucket: Record<string, NotificationBucket>
  /** Buffered events waiting for a coalescing window, rate-limit digest or quiet hours. */
  pending: PendingNotification[]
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

/** A fresh, empty state: no subscription means nothing is ever sent. */
export function emptyNotificationState(): NotificationState {
  return { version: 1, subscriptions: [], lastSent: {}, bucket: {}, pending: [] }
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
 * anti-noise choice: two threads in one chat are still one person.
 * @param key - the event identity.
 * @returns the stable `lastSent` map key.
 */
export function dedupeKey(key: NotificationKey): string {
  return JSON.stringify([
    requireText(key.chatId, 'chatId'),
    requireText(key.workspace, 'workspace'),
    requireText(key.feature, 'feature'),
    requireEventKind(key.eventKind),
  ])
}

/** One decoded `lastSent` entry, as `status` reports it. */
export interface DecodedDedupeKey {
  chatId: string
  workspace: string
  feature: string
  eventKind: NotifyEventKind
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
  if (!Array.isArray(parsed) || parsed.length !== 4) return undefined
  const [chatId, workspace, feature, eventKind] = parsed
  if (typeof chatId !== 'string' || chatId.trim() === '') return undefined
  if (typeof workspace !== 'string' || workspace.trim() === '') return undefined
  if (typeof feature !== 'string' || feature.trim() === '') return undefined
  if (!(NOTIFY_EVENT_KINDS as readonly string[]).includes(eventKind as string)) return undefined
  return { chatId, workspace, feature, eventKind: eventKind as NotifyEventKind }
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
 * Every subscription that could deliver one event. A key without a thread
 * matches every thread of that chat; the dedupe identity then suppresses the
 * event for the whole chat.
 * @param state - loaded state.
 * @param key - the event identity.
 * @returns the matching subscriptions in file order.
 */
export function matchingSubscriptions(
  state: NotificationState,
  key: NotificationKey,
): NotificationSubscription[] {
  const chatId = requireText(key.chatId, 'chatId')
  const workspace = requireText(key.workspace, 'workspace')
  const feature = requireText(key.feature, 'feature')
  const threadId = optionalText(key.threadId, 'threadId')
  requireEventKind(key.eventKind)
  return state.subscriptions.filter(subscription => subscription.chatId === chatId
    && subscription.workspace === workspace
    && subscription.feature === feature
    && (threadId === undefined || subscription.threadId === threadId))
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
 * This is the archive cleanup, not a user `off`: every conversation that
 * subscribed to the feature is removed at once, so no buffered or later event
 * can be delivered to a feature that left the panel and the scheduler. Only
 * `subscriptions` and `pending` are touched — `lastSent` keeps its dedupe
 * memory (it never invents a subscription) and the token buckets stay per
 * chat. Other features and other workspaces are left untouched.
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
  return { removedSubscriptions, removedPending }
}

/**
 * Decide whether one event still needs a send, from state alone.
 *
 * False when nothing is subscribed (the default-off guarantee), false when the
 * same state version was already recorded, true otherwise. This function only
 * reads: it never records a send, so a false answer has no side effect.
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
  if (matchingSubscriptions(state, key).length === 0) return false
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
  if (matchingSubscriptions(state, key).length === 0) return false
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

  const lastSent = parseLastSent(record.lastSent, file)
  const bucket = parseBucket(record.bucket, file)
  const pending = parsePending(record.pending, file)
  return { version: 1, subscriptions, lastSent, bucket, pending }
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
  return value as PendingNotification[]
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
