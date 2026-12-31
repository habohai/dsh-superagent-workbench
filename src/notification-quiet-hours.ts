/**
 * Quiet-hours judgement for progress notifications (progress-notify/05).
 *
 * The policy in `notification-policy.ts` decides *what* to do with an event;
 * this module only answers *when* "night" is. Keeping the clock arithmetic
 * separate makes the three rules the spec cares about directly testable:
 *
 * 1. **Cross-midnight windows** — `start > end` means the window covers
 *    midnight (the default `22:00`–`08:00` is quiet at 23:30, 02:00 and
 *    05:00). A window with `start < end` is an ordinary same-day window.
 * 2. **Boundary semantics** — `start` is inclusive and `end` is exclusive, so
 *    22:00 is already quiet while 08:00 is not (the digest goes out at 08:00).
 *    A window whose start equals its end is empty, never quiet.
 * 3. **Local time** — the wall clock is read in `notify.quietHours.timeZone`
 *    (default `Asia/Shanghai`) through `Intl`, never from the process time
 *    zone. The same module converts the next local `digestAt` to an epoch
 *    millisecond, which is what a queued event stores as its `dueAt`.
 *
 * Every function is pure: it reads no state, sends nothing and starts no
 * timer. The policy calls {@link assessQuietHours} while submitting and while
 * flushing on the Host's existing tick.
 */

import {
  DEFAULT_NOTIFY_QUIET_HOURS_ALLOW,
  DEFAULT_NOTIFY_QUIET_HOURS_END,
  DEFAULT_NOTIFY_QUIET_HOURS_START,
  DEFAULT_NOTIFY_QUIET_HOURS_TIME_ZONE,
} from './config.js'
import type {
  NotificationQuietHoursChatConfig,
  NotificationQuietHoursConfig,
  QuietHoursAllowValue,
} from './config.js'
import type { NotifyEventKind } from './notification-store.js'

/**
 * Short labels accepted in `allow`, mapped to the real event kinds.
 *
 * The `batch-advanced` / `failed` spellings are no longer mapped: their event
 * kinds were retired by human-friendly-notifications/01, so an allow entry
 * naming them lets nothing through (while `Config` still accepts the spelling
 * so an older Config keeps validating).
 */
const QUIET_HOURS_EVENT_ALIASES: Readonly<Record<string, NotifyEventKind>> = {
  'needs-human': 'run.needs-human',
  'run.needs-human': 'run.needs-human',
  completed: 'run.completed',
  'run.completed': 'run.completed',
  // feishu-human-loop/01: run start / end / stop milestones. The kind is the
  // same for the pure-progress and interrupt phases; a chat that explicitly
  // allows `lifecycle` lets interrupt notices through at night and keeps the
  // progress phases on the coalescing-window path. The default allow stays
  // empty, so nothing bypasses quiet hours by default.
  lifecycle: 'run.lifecycle',
  'run.lifecycle': 'run.lifecycle',
}

/** Effective quiet-hours settings after the per-chat override is applied. */
export interface ResolvedQuietHours {
  /** Master switch after the per-chat override. */
  enabled: boolean
  /** Local start time (`HH:MM`), inclusive. */
  start: string
  /** Local end time (`HH:MM`), exclusive. */
  end: string
  /** Events still delivered immediately. */
  allow: readonly QuietHoursAllowValue[]
  /** Local time the overnight digest is sent. */
  digestAt: string
  /** IANA time zone the clock is read in. */
  timeZone: string
}

/** One instant read as a wall clock in the configured time zone. */
export interface QuietHoursLocalTime {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  /** Minutes since local midnight, 0..1439. */
  minuteOfDay: number
  timeZone: string
}

/** The full answer the policy needs for one chat at one instant. */
export interface QuietHoursAssessment {
  /** Effective settings for this chat. */
  resolved: ResolvedQuietHours
  /** Wall clock at `now`. */
  local: QuietHoursLocalTime
  /** Whether the instant is inside the quiet window. */
  quiet: boolean
  /** Epoch milliseconds of the next `digestAt` for this chat. */
  digestAtMs: number
}

/**
 * The one global, writable quiet-hours setting (`notification-quiet-hours.json`
 * in the plugin data directory). It holds only the three fields the Controller
 * workbench may edit; `allow`, `timeZone` and `perChat` stay Config values.
 */
export interface NotificationQuietHoursSettings {
  /** Global switch: false uses the daytime rules for every chat. */
  enabled: boolean
  /** Local start time (`HH:MM`), inclusive. */
  start: string
  /** Local end time (`HH:MM`), exclusive; `start > end` crosses midnight. */
  end: string
}

/** Defaults shown before a setting has ever been saved (22:00–08:00). */
export const DEFAULT_NOTIFY_QUIET_HOURS_SETTINGS: Readonly<NotificationQuietHoursSettings> = {
  enabled: true,
  start: DEFAULT_NOTIFY_QUIET_HOURS_START,
  end: DEFAULT_NOTIFY_QUIET_HOURS_END,
}

/** A readable refusal for a malformed writable quiet-hours setting. */
export class QuietHoursSettingsError extends Error {
  /** Stable machine code the Host command and tests can match. */
  readonly code = 'notify-quiet-hours-invalid'

  /** @param message - human-readable reason. */
  constructor(message: string) {
    super(message)
    this.name = 'QuietHoursSettingsError'
  }
}

/**
 * Validate and canonicalize the writable global quiet-hours setting.
 *
 * `start` and `end` must be 24-hour `HH:MM` clock times (a one-digit hour is
 * accepted and padded). A start later than the end is the valid cross-midnight
 * window (22:00–08:00). `start === end` is rejected: it would be an empty
 * window, so a human saving "enabled" would silently get no quiet hours.
 * @param value - the parsed `notification-quiet-hours.json` object or a
 *   hand-built save request.
 * @returns the canonical `enabled` / `start` / `end` setting.
 */
export function validateQuietHoursSettings(value: unknown): NotificationQuietHoursSettings {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new QuietHoursSettingsError(
      'The quiet-hours setting must be an object with enabled, start and end.',
    )
  }
  const record = value as Record<string, unknown>
  if (typeof record.enabled !== 'boolean') {
    throw new QuietHoursSettingsError('The quiet-hours enabled value must be true or false.')
  }
  const start = validateQuietHoursClock(record.start, 'start')
  const end = validateQuietHoursClock(record.end, 'end')
  if (start === end) {
    throw new QuietHoursSettingsError(
      `The quiet-hours start and end are both ${start}; choose two different times. `
        + 'A start later than the end is a valid window that crosses midnight.',
    )
  }
  return { enabled: record.enabled, start, end }
}

/**
 * Validate one `HH:MM` field and return its canonical two-digit form.
 * @param value - candidate clock string.
 * @param field - which field is being read, for the readable error.
 */
function validateQuietHoursClock(value: unknown, field: 'start' | 'end'): string {
  const parsed = typeof value === 'string' ? parseClockTime(value) : undefined
  if (parsed === undefined) {
    throw new QuietHoursSettingsError(
      `The quiet-hours ${field} ${JSON.stringify(value)} is not a valid HH:MM time; `
        + 'use a 24-hour clock from 00:00 to 23:59 (for example 22:00).',
    )
  }
  return formatClockTime(parsed)
}

/**
 * Cache one `Intl` formatter per time zone; ticks are frequent.
 */
const formatters = new Map<string, Intl.DateTimeFormat>()

/**
 * Parse `HH:MM` into minutes since midnight.
 * @param value - a local clock string.
 * @returns 0..1439, or undefined for an invalid value.
 */
export function parseClockTime(value: string | undefined): number | undefined {
  if (typeof value !== 'string') return undefined
  const match = /^(\d{1,2}):(\d{2})$/u.exec(value.trim())
  if (match === null) return undefined
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return undefined
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return undefined
  return hour * 60 + minute
}

/**
 * Format minutes since midnight as the canonical `HH:MM`.
 * @param minutes - 0..1439.
 */
export function formatClockTime(minutes: number): string {
  const hour = Math.floor(minutes / 60)
  const minute = minutes % 60
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

/**
 * Normalize a clock value to `HH:MM`, falling back when it is invalid.
 * @param value - candidate value from Config.
 * @param fallback - valid fallback (a spec default).
 */
export function normalizeClockTime(value: string | undefined, fallback: string): string {
  const parsed = parseClockTime(value)
  return parsed === undefined ? fallback : formatClockTime(parsed)
}

/**
 * Normalize the allow list: trim, drop unknown spellings and duplicates.
 *
 * An explicitly empty array stays empty (the spec's "suppress everything"
 * case); only a missing value falls back to the default allow list.
 * @param allow - raw `allow` values from Config or a test.
 */
export function normalizeQuietHoursAllow(
  allow: readonly string[] | undefined,
): QuietHoursAllowValue[] {
  if (allow === undefined) return [...DEFAULT_NOTIFY_QUIET_HOURS_ALLOW]
  if (!Array.isArray(allow)) return [...DEFAULT_NOTIFY_QUIET_HOURS_ALLOW]
  const values: QuietHoursAllowValue[] = []
  for (const entry of allow) {
    if (typeof entry !== 'string') continue
    const label = entry.trim()
    if (!Object.hasOwn(QUIET_HOURS_EVENT_ALIASES, label)) continue
    const value = label as QuietHoursAllowValue
    if (!values.includes(value)) values.push(value)
  }
  return values
}

/**
 * The real event kinds an allow list lets through.
 * @param allow - normalized or raw allow values.
 */
export function quietHoursEventKinds(allow: readonly string[]): Set<NotifyEventKind> {
  const kinds = new Set<NotifyEventKind>()
  for (const entry of allow) {
    if (typeof entry !== 'string') continue
    const label = entry.trim()
    if (!Object.hasOwn(QUIET_HOURS_EVENT_ALIASES, label)) continue
    kinds.add(QUIET_HOURS_EVENT_ALIASES[label] as NotifyEventKind)
  }
  return kinds
}

/**
 * Whether an allow list lets one event kind through.
 * @param allow - raw or normalized allow values.
 * @param kind - the detected event kind.
 */
export function quietHoursAllowsKind(allow: readonly string[], kind: NotifyEventKind): boolean {
  return quietHoursEventKinds(allow).has(kind)
}

/**
 * Judge one wall-clock minute against a quiet window.
 *
 * `start` is inclusive, `end` is exclusive, and `start > end` spans midnight.
 * A start equal to the end is an empty window (never quiet), which keeps the
 * end-exclusive rule consistent instead of inventing an all-day window.
 * @param minuteOfDay - local minutes since midnight (0..1439).
 * @param start - local `HH:MM` start, inclusive.
 * @param end - local `HH:MM` end, exclusive.
 */
export function isQuietHoursMinute(minuteOfDay: number, start: string, end: string): boolean {
  const startMinute = parseClockTime(start)
  const endMinute = parseClockTime(end)
  if (startMinute === undefined || endMinute === undefined) return false
  if (startMinute === endMinute) return false
  if (!Number.isFinite(minuteOfDay)) return false
  const minute = ((Math.floor(minuteOfDay) % 1440) + 1440) % 1440
  return startMinute < endMinute
    ? minute >= startMinute && minute < endMinute
    : minute >= startMinute || minute < endMinute
}

/**
 * Normalize a time zone, falling back when `Intl` rejects it.
 * @param value - candidate IANA name from Config.
 */
export function normalizeTimeZone(value: string | undefined): string {
  const zone = typeof value === 'string' ? value.trim() : ''
  if (zone === '') return DEFAULT_NOTIFY_QUIET_HOURS_TIME_ZONE
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
    return zone
  } catch {
    return DEFAULT_NOTIFY_QUIET_HOURS_TIME_ZONE
  }
}

/**
 * Fill every omitted quiet-hours value from the spec defaults.
 * @param config - partial quiet-hours settings from Config or a test.
 * @returns the complete settings, including normalized per-chat overrides.
 */
export function normalizeQuietHoursConfig(
  config?: Partial<NotificationQuietHoursConfig>,
): NotificationQuietHoursConfig {
  const end = normalizeClockTime(config?.end, DEFAULT_NOTIFY_QUIET_HOURS_END)
  const perChat: Record<string, NotificationQuietHoursChatConfig> = {}
  const rawPerChat = config?.perChat
  if (rawPerChat !== undefined && rawPerChat !== null && typeof rawPerChat === 'object') {
    for (const [rawChatId, rawOverride] of Object.entries(rawPerChat)) {
      const chatId = rawChatId.trim()
      if (chatId === '') continue
      if (rawOverride === null || typeof rawOverride !== 'object') continue
      const override: NotificationQuietHoursChatConfig = {}
      if (rawOverride.enabled !== undefined) override.enabled = rawOverride.enabled === true
      if (rawOverride.start !== undefined) {
        override.start = normalizeClockTime(rawOverride.start, DEFAULT_NOTIFY_QUIET_HOURS_START)
      }
      if (rawOverride.end !== undefined) override.end = normalizeClockTime(rawOverride.end, end)
      if (rawOverride.allow !== undefined) {
        override.allow = normalizeQuietHoursAllow(rawOverride.allow)
      }
      perChat[chatId] = override
    }
  }
  return {
    enabled: config?.enabled !== false,
    start: normalizeClockTime(config?.start, DEFAULT_NOTIFY_QUIET_HOURS_START),
    end,
    allow: normalizeQuietHoursAllow(config?.allow),
    digestAt: normalizeClockTime(config?.digestAt, end),
    timeZone: normalizeTimeZone(config?.timeZone),
    perChat,
  }
}

/**
 * Overlay the saved global setting on the Config quiet hours.
 *
 * Only the three editable fields are replaced. `digestAt` follows the new
 * `end` (the spec's "defaults to end"), while `allow`, `timeZone` and
 * `perChat` keep the values from Config. The caller decides whether a setting
 * was saved at all (no file keeps the Config quiet hours untouched).
 * @param config - the Config-derived quiet-hours block.
 * @param settings - the saved global setting.
 */
export function applyQuietHoursSettings(
  config: NotificationQuietHoursConfig,
  settings: NotificationQuietHoursSettings,
): NotificationQuietHoursConfig {
  return {
    ...config,
    enabled: settings.enabled,
    start: settings.start,
    end: settings.end,
    digestAt: settings.end,
  }
}

/**
 * Merge the global quiet-hours settings with one chat's override.
 *
 * Only `enabled`, `start`, `end` and `allow` are per-chat; `digestAt` and
 * `timeZone` stay global so one digest schedule serves every chat.
 * @param config - complete quiet-hours settings.
 * @param chatId - delivery chat, or undefined for the global values.
 */
export function resolveQuietHours(
  config: NotificationQuietHoursConfig,
  chatId?: string,
): ResolvedQuietHours {
  const baseEnd = normalizeClockTime(config.end, DEFAULT_NOTIFY_QUIET_HOURS_END)
  const base: ResolvedQuietHours = {
    enabled: config.enabled !== false,
    start: normalizeClockTime(config.start, DEFAULT_NOTIFY_QUIET_HOURS_START),
    end: baseEnd,
    allow: normalizeQuietHoursAllow(config.allow),
    digestAt: normalizeClockTime(config.digestAt, baseEnd),
    timeZone: normalizeTimeZone(config.timeZone),
  }
  const override = chatId === undefined ? undefined : config.perChat?.[chatId]
  if (override === undefined || override === null) return base
  return {
    // The global switch is the master: a per-chat `enabled: true` cannot turn
    // quiet hours back on when `notify.quietHours.enabled` is false.
    enabled: base.enabled && (override.enabled === undefined ? true : override.enabled),
    start: normalizeClockTime(override.start, base.start),
    end: normalizeClockTime(override.end, base.end),
    allow: override.allow === undefined ? base.allow : normalizeQuietHoursAllow(override.allow),
    digestAt: base.digestAt,
    timeZone: base.timeZone,
  }
}

/**
 * Read one epoch instant as a wall clock in a time zone.
 * @param nowMs - epoch milliseconds.
 * @param timeZone - IANA time zone; invalid names fall back to the default.
 */
export function quietHoursLocalTime(nowMs: number, timeZone: string): QuietHoursLocalTime {
  const zone = normalizeTimeZone(timeZone)
  const parts = formatterFor(zone).formatToParts(new Date(nowMs))
  const values: Record<string, number> = {}
  for (const part of parts) {
    if (part.type === 'year' || part.type === 'month' || part.type === 'day'
      || part.type === 'hour' || part.type === 'minute') {
      values[part.type] = Number(part.value)
    }
  }
  const hour = Number.isFinite(values.hour) ? values.hour : 0
  const minute = Number.isFinite(values.minute) ? values.minute : 0
  return {
    year: values.year ?? 1970,
    month: values.month ?? 1,
    day: values.day ?? 1,
    hour,
    minute,
    minuteOfDay: hour * 60 + minute,
    timeZone: zone,
  }
}

/**
 * Convert a wall-clock time in a time zone to epoch milliseconds.
 *
 * The offset is discovered by formatting a UTC guess back in the target zone
 * and correcting the guess until it is stable; this handles a fixed offset and
 * ordinary DST zones without a time-zone dependency.
 * @param year - local year.
 * @param month - local month (1-based).
 * @param day - local day.
 * @param hour - local hour.
 * @param minute - local minute.
 * @param timeZone - IANA time zone.
 */
export function zonedTimeToEpochMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const zone = normalizeTimeZone(timeZone)
  const desiredUtc = Date.UTC(year, month - 1, day, hour, minute)
  let guess = desiredUtc
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const actual = quietHoursLocalTime(guess, zone)
    const actualUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute)
    const delta = desiredUtc - actualUtc
    if (delta === 0) break
    guess += delta
  }
  return guess
}

/**
 * The next local occurrence of a daily clock time, strictly after `nowMs`.
 * @param nowMs - current epoch milliseconds.
 * @param clock - local `HH:MM`.
 * @param timeZone - IANA time zone.
 */
export function nextDailyOccurrenceMs(nowMs: number, clock: string, timeZone: string): number {
  const minutes = parseClockTime(clock)
  if (minutes === undefined) return nowMs
  const zone = normalizeTimeZone(timeZone)
  const local = quietHoursLocalTime(nowMs, zone)
  const hour = Math.floor(minutes / 60)
  const minute = minutes % 60
  let candidate = zonedTimeToEpochMs(local.year, local.month, local.day, hour, minute, zone)
  if (candidate <= nowMs) {
    const nextDay = new Date(Date.UTC(local.year, local.month - 1, local.day + 1))
    candidate = zonedTimeToEpochMs(
      nextDay.getUTCFullYear(),
      nextDay.getUTCMonth() + 1,
      nextDay.getUTCDate(),
      hour,
      minute,
      zone,
    )
  }
  return candidate
}

/**
 * The next `digestAt` instant for one chat.
 * @param config - complete quiet-hours settings.
 * @param nowMs - current epoch milliseconds.
 * @param chatId - delivery chat, when a per-chat override applies.
 */
export function nextDigestAtMs(
  config: NotificationQuietHoursConfig,
  nowMs: number,
  chatId?: string,
): number {
  const resolved = resolveQuietHours(config, chatId)
  return nextDailyOccurrenceMs(nowMs, resolved.digestAt, resolved.timeZone)
}

/**
 * The full quiet-hours answer for one chat at one instant.
 * @param config - complete quiet-hours settings.
 * @param nowMs - current epoch milliseconds.
 * @param chatId - delivery chat, when a per-chat override applies.
 */
export function assessQuietHours(
  config: NotificationQuietHoursConfig,
  nowMs: number,
  chatId?: string,
): QuietHoursAssessment {
  const resolved = resolveQuietHours(config, chatId)
  const local = quietHoursLocalTime(nowMs, resolved.timeZone)
  const quiet = resolved.enabled && isQuietHoursMinute(local.minuteOfDay, resolved.start, resolved.end)
  return {
    resolved,
    local,
    quiet,
    digestAtMs: nextDailyOccurrenceMs(nowMs, resolved.digestAt, resolved.timeZone),
  }
}

/** One formatter per zone, created lazily and reused by every tick. */
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const existing = formatters.get(timeZone)
  if (existing !== undefined) return existing
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
  formatters.set(timeZone, formatter)
  return formatter
}
