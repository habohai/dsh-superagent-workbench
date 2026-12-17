/**
 * Human-facing time display for `superagent_run` messages.
 *
 * Stored timestamps stay ISO UTC. Only message text formats them, through the
 * display zone DSH resolves for the current turn:
 *
 * 1. the single `source.clientTimeZone` reported by the current turn's user
 *    messages;
 * 2. the `timeZone` configured for `@deepseek-ai/dsh-time-context`;
 * 3. the process zone.
 *
 * A missing, invalid, or mixed client zone falls through in that order. No
 * fixed UTC offset is assumed.
 */

import { FiberState } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'

/** Package name whose configured `timeZone` is the DSH fallback display zone. */
const TIME_CONTEXT_PACKAGE = '@deepseek-ai/dsh-time-context'

/** UTC or IANA Area/Location names accepted as a display zone, matching DSH's zone profile. */
const IANA_TIME_ZONE = /^[A-Za-z][A-Za-z0-9_+.-]*(?:\/[A-Za-z0-9_+.-]+)+$/u

/** One user message source field observed by the resolver. */
interface UserMessageSourceLike {
  readonly kind?: unknown
  readonly clientTimeZone?: unknown
}

/** One session event field observed by the resolver. */
export interface SessionEventLike {
  readonly type: string
  readonly data?: unknown
}

/** One loader entry, as far as the display-zone lookup needs it. */
interface LoaderEntryLike {
  readonly options?: { readonly name?: unknown; readonly config?: unknown }
  readonly fiber?: { readonly state?: unknown; readonly effectiveConfig?: unknown }
}

/** The public Cordis loader surface used to find the time-context plugin's config. */
interface LoaderLike {
  entries(): Iterable<LoaderEntryLike>
}

/** Inputs to the pure display-zone decision. */
export interface DisplayZoneSources {
  /** Raw `source.clientTimeZone` values from the current turn's user messages. */
  readonly currentTurnClientTimeZones?: readonly unknown[]
  /** The `timeZone` configured for `@deepseek-ai/dsh-time-context`. */
  readonly configuredTimeZone?: unknown
  /** The process zone; defaults to this runtime's resolved zone. */
  readonly processTimeZone?: string
}

/** A resolved display zone and its single human-facing time formatter. */
export interface TimeDisplay {
  readonly timeZone: string
  /** Format one stored ISO UTC timestamp; an unparseable value is returned unchanged. */
  format(iso: string): string
}

/** Cached formatter per resolved IANA zone. */
const formatters = new Map<string, Intl.DateTimeFormat>()

/** Resolve the runtime process zone once. */
let runtimeZone: string | undefined

/**
 * Validate and canonicalize a candidate `UTC` or IANA Area/Location zone.
 * @param value - Candidate display zone.
 * @returns The platform-canonical zone name, or undefined when it is unusable.
 */
export function canonicalTimeZone(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) return undefined
  if (value !== 'UTC' && !IANA_TIME_ZONE.test(value)) return undefined
  try {
    const canonical = new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone
    if (canonical !== 'UTC' && !IANA_TIME_ZONE.test(canonical)) return undefined
    return canonical
  } catch {
    return undefined
  }
}

/** The process zone, used only when neither the turn nor time-context names a usable zone. */
function processTimeZone(): string {
  if (runtimeZone !== undefined) return runtimeZone
  runtimeZone = new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone || 'UTC'
  return runtimeZone
}

/**
 * Pick the one client-reported zone from the current turn.
 * @param values - Raw `source.clientTimeZone` values in encounter order.
 * @returns The single valid zone, or undefined when the reports are missing, mixed, or invalid.
 */
function uniqueClientTimeZone(values: readonly unknown[]): string | undefined {
  const zones = new Set<string>()
  for (const value of values) {
    // Only a user message whose source carries a string zone contributes, as in DSH.
    if (typeof value !== 'string') continue
    const zone = canonicalTimeZone(value)
    if (zone === undefined) return undefined
    zones.add(zone)
  }
  return zones.size === 1 ? [...zones][0] : undefined
}

/**
 * Resolve the display zone from already collected sources.
 * @param sources - Current-turn client zones, configured time-context zone, and optional process zone.
 * @returns A canonical IANA zone name.
 */
export function resolveDisplayZone(sources: DisplayZoneSources = {}): string {
  const clientZone = uniqueClientTimeZone(sources.currentTurnClientTimeZones ?? [])
  if (clientZone !== undefined) return clientZone
  const configuredZone = canonicalTimeZone(sources.configuredTimeZone)
  if (configuredZone !== undefined) return configuredZone
  return canonicalTimeZone(sources.processTimeZone) ?? processTimeZone()
}

/**
 * Return the raw `source.clientTimeZone` values of the latest turn's user messages.
 *
 * The turn boundary is the last `turn/start` event: DSH's time-context keeps the
 * browser zones of that turn, including a turn that has just ended, until the
 * next `turn/start` resets them. A session with no turn boundary contributes no
 * client zone.
 * @param events - Session events in log order.
 * @returns Raw string zone reports in encounter order.
 */
export function currentTurnClientTimeZones(events: readonly SessionEventLike[]): string[] {
  let turnStart = -1
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type === 'turn/start') {
      turnStart = index
      break
    }
  }
  if (turnStart < 0) return []
  const zones: string[] = []
  for (const event of events.slice(turnStart)) {
    if (event.type !== 'user/message') continue
    const data = event.data
    if (data === null || typeof data !== 'object') continue
    const source = (data as { source?: unknown }).source
    if (source === null || typeof source !== 'object') continue
    const candidate = source as UserMessageSourceLike
    if (candidate.kind !== 'user') continue
    if (typeof candidate.clientTimeZone === 'string') zones.push(candidate.clientTimeZone)
  }
  return zones
}

/**
 * Read the current turn's reported client zones from the live-preferred Session log.
 * @param ctx - Host context with `sessionQuery`.
 * @param sessionId - The calling Agent's Session.
 * @returns Raw string zone reports, or an empty list when the log cannot be read.
 */
export async function readCurrentTurnClientTimeZones(
  ctx: Context,
  sessionId: SessionId,
): Promise<readonly string[]> {
  try {
    const snapshot = await ctx.sessionQuery.readSession(sessionId)
    return currentTurnClientTimeZones(snapshot.events)
  } catch {
    // Display is best-effort: a session read failure falls back to the configured zone.
    return []
  }
}

/** Read the public Cordis loader without making it a required service. */
function loaderOf(ctx: Context): LoaderLike | undefined {
  if (typeof ctx.get !== 'function') return undefined
  try {
    const candidate: unknown = ctx.get('loader')
    if (candidate === null || typeof candidate !== 'object') return undefined
    if (typeof (candidate as { entries?: unknown }).entries !== 'function') return undefined
    return candidate as LoaderLike
  } catch {
    return undefined
  }
}

/**
 * Read the `timeZone` configured for the active `@deepseek-ai/dsh-time-context` plugin.
 *
 * The plugin exposes no service, so this uses the public Cordis loader entry
 * list and the active Fiber's `effectiveConfig` (the same official pattern as
 * other DSH plugins that read a sibling plugin's config). A missing loader,
 * missing entry, or absent field returns undefined.
 * @param ctx - Host context.
 * @returns The configured or effective zone string, or undefined when not configured.
 */
export function configuredTimeContextZone(ctx: Context): string | undefined {
  const loader = loaderOf(ctx)
  if (loader === undefined) return undefined
  try {
    for (const entry of loader.entries()) {
      if (entry.options?.name !== TIME_CONTEXT_PACKAGE) continue
      const fiber = entry.fiber
      if (fiber === undefined || fiber.state !== FiberState.ACTIVE) continue
      const config = fiber.effectiveConfig ?? entry.options?.config
      if (config === null || typeof config !== 'object') continue
      const timeZone = (config as { timeZone?: unknown }).timeZone
      if (typeof timeZone === 'string') return timeZone
    }
  } catch {
    // An unavailable loader or entry tree falls back to the process zone.
  }
  return undefined
}

/** Get or build the one `longOffset` formatter for a zone. */
function displayFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone)
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'longOffset',
    })
    formatters.set(timeZone, formatter)
  }
  return formatter
}

/** Render the numeric offset answered by `longOffset`, including the UTC `GMT` form. */
function offsetText(timeZoneName: string): string {
  const offset = timeZoneName.startsWith('GMT') ? timeZoneName.slice(3) : timeZoneName
  if (offset === '') {
    const zero = String(0).padStart(2, '0')
    return `+${zero}:${zero}`
  }
  return offset.replace(/\u2212/gu, '-')
}

/**
 * Format one stored ISO UTC instant for human-facing message text.
 * @param iso - Stored ISO UTC timestamp.
 * @param timeZone - Already resolved display zone.
 * @returns `YYYY-MM-DD HH:mm:ss +HH:MM (IANA zone)`; an unparseable value is returned unchanged.
 */
export function formatDisplayTime(iso: string, timeZone: string): string {
  const epoch = Date.parse(iso)
  if (!Number.isFinite(epoch)) return iso
  const formatter = displayFormatter(timeZone)
  const parts = Object.fromEntries(
    formatter.formatToParts(epoch).map(part => [part.type, part.value]),
  ) as Record<string, string>
  return `${parts.year ?? ''}-${parts.month ?? ''}-${parts.day ?? ''} `
    + `${parts.hour ?? ''}:${parts.minute ?? ''}:${parts.second ?? ''} `
    + `${offsetText(parts.timeZoneName ?? '')} (${formatter.resolvedOptions().timeZone})`
}

/**
 * Resolve the display zone for the calling Agent's current turn and return its formatter.
 * @param ctx - Host context with `sessionQuery` and the optional loader service.
 * @param agent - Agent whose current turn supplies `source.clientTimeZone`.
 * @returns The resolved zone and the single formatter used for every message time.
 */
export async function resolveTimeDisplay(ctx: Context, agent: Agent): Promise<TimeDisplay> {
  const currentTurnClientTimeZones = await readCurrentTurnClientTimeZones(ctx, agent.id)
  const timeZone = resolveDisplayZone({
    currentTurnClientTimeZones,
    configuredTimeZone: configuredTimeContextZone(ctx),
  })
  return {
    timeZone,
    format: (iso: string) => formatDisplayTime(iso, timeZone),
  }
}
