/**
 * Shared Host notification cards for non-human Session messages.
 *
 * A notification the recipient must act on is delivered as a normal
 * `user/message` whose source is NOT `user`: DSH renders such a message as the
 * existing turn-trigger Host notification card. The model-facing text is one
 * compact JSON card with short keys: the action fields needed to decide what
 * to do, the next step, a bounded `preview` / `chars`, and a read pointer to
 * the Host state through an existing `superagent_*` tool. Long facts stay in
 * Host state; this module never summarises or rewrites them with a model and
 * never uses protobuf or a key=value protocol.
 *
 * Classification is by whether the recipient must act next. `informational`
 * notifications are never queued, delivered, or allowed to wake a Session —
 * they do not enter the model context. `actionable` notifications are queued
 * per `(lane, feature, action, decision)`: a newer version for the same key
 * replaces the queued older one, while different actions or decisions are
 * never merged. Immediately before delivery the queue checks that the card is
 * still the latest version for its key (and runs the caller's optional live
 * version check); a superseded card is dropped instead of delivered.
 *
 * The ordinary-Agent delivery seam is `resolveAgent` + `Agent.followup`: the
 * latter queues the next turn (keeping queue semantics and never steering the
 * current turn) and carries our non-user source. Orchestrator / subagent
 * delivery uses `ctx.subagents.sendMessage`, whose `agent-message` source is
 * also non-user; this module owns the compact content both paths send.
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm/types'
import { SessionId } from '@deepseek-ai/dsh-session'

/** Version of the compact card shape (the card's `v` field). */
export const SESSION_NOTIFICATION_SCHEMA_VERSION = 1 as const

/** Plugin-unique message source that renders as a Host notification card. */
export const SESSION_NOTIFICATION_SOURCE_KIND = 'superagent-session-notification' as const

/** Longest preview kept in a card; the rest is referenced through `chars` + `r`. */
export const SESSION_NOTIFICATION_PREVIEW_CHARS = 160

/** Whether the recipient must act on a notification or is only being told. */
export type SessionNotificationDisposition = 'actionable' | 'informational'

/** Whether a notification targets an ordinary Agent Session or a subagent member. */
export type SessionNotificationTargetKind = 'agent' | 'subagent'

/** JSON value accepted in a compact action field. */
export type SessionNotificationValue =
  | string
  | number
  | boolean
  | null
  | readonly SessionNotificationValue[]
  | { readonly [key: string]: SessionNotificationValue }

/**
 * Read pointer to the Host state a card names. `t` is an existing
 * `superagent_*` tool, `a` its optional action, and `w` / `f` optional
 * workspace / feature scoping.
 */
export interface SessionNotificationReadPointer {
  /** Existing Host tool, e.g. `superagent_repair`. */
  t: string
  /** Tool action, e.g. `read`. */
  a?: string
  /** Workspace root the tool reads. */
  w?: string
  /** Feature the tool reads. */
  f?: string
}

/**
 * The compact JSON card. Short keys are the wire contract:
 * `v` schema, `k` kind, `l` lane, `f` feature key, `a` necessary action
 * fields, `n` next step, `p` preview, `c` full character count, `r` read
 * pointer, `ver` Host state version, `at` ISO time the values were read.
 */
export interface SessionNotificationCard {
  v: typeof SESSION_NOTIFICATION_SCHEMA_VERSION
  k: string
  l: string
  f: string
  a: Record<string, SessionNotificationValue>
  n: string
  p: string
  c: number
  r: SessionNotificationReadPointer
  ver: string
  at: string
}

/** One notification the shared layer may turn into a Host notification card. */
export interface SessionNotificationInput {
  /** Short stable notification kind, e.g. `repair-wake`. */
  kind: string
  /** Chain / lane the notification travels on, e.g. `dl-repair:<workspace>`. */
  lane: string
  /** Feature key used for coalescing; `*` for a whole-workspace aggregate. */
  feature: string
  /** Action the recipient must take; different actions never merge. */
  action: string
  /** Optional decision identity; different decisions never merge either. */
  decision?: string
  /** Whether the recipient must act next. Pure information is never delivered. */
  disposition: SessionNotificationDisposition
  /** Version / fingerprint of the Host state this card was built from. */
  version: string
  /** Full human-readable preview source; truncated into `p`, never rewritten. */
  preview: string
  /** The next step for the recipient, written by the producer (no model call). */
  next: string
  /** Necessary action fields only; long detail stays behind `r`. */
  actions?: Record<string, SessionNotificationValue>
  /** Pointer to the Host state through an existing `superagent_*` tool. */
  read: SessionNotificationReadPointer
  /** ISO time the values were read; defaults to the build time. */
  at?: string
  /**
   * Optional live version check run immediately before delivery. Returning
   * false drops the card as stale (for example when the Host state moved on).
   */
  validate?: () => boolean | Promise<boolean>
}

/** The Session that receives one notification. */
export interface SessionNotificationTarget {
  sessionId: string
  kind: SessionNotificationTargetKind
}

/** One notification handed to a deliverer. */
export interface SessionNotificationDelivery {
  target: SessionNotificationTarget
  notification: SessionNotificationInput
  card: SessionNotificationCard
  text: string
  signal: AbortSignal
}

/** Delivery seam: an ordinary Agent inbox, a subagent tree, or a test double. */
export type SessionNotificationDeliverer = (
  delivery: SessionNotificationDelivery,
) => void | Promise<void>

/** Source carried by every Host notification card message. */
export interface SessionNotificationSource {
  readonly kind: typeof SESSION_NOTIFICATION_SOURCE_KIND
  /** Context form `notice` gives the row its one-line summary. */
  readonly form: 'notice'
  /** Short notification kind, also in the card's `k`. */
  readonly notification: string
  /** Chain / lane, also in the card's `l`. */
  readonly lane: string
  /** Host state version, also in the card's `ver`. */
  readonly version: string
  /** One-line account shown by the Host notification row. */
  readonly summary: string
}

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'superagent-session-notification': SessionNotificationSource
  }
}

function nonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`superagent-workbench: a session notification requires a non-empty ${field}`)
  }
  return value
}

/**
 * Collapse whitespace and truncate one preview without calling a model.
 * @param text - the producer's full human-readable text.
 * @param limit - maximum code units kept in the preview.
 * @returns the truncated preview and the full collapsed character count.
 */
export function sessionNotificationPreview(
  text: string,
  limit: number = SESSION_NOTIFICATION_PREVIEW_CHARS,
): { p: string; c: number } {
  const collapsed = text.replace(/\s+/gu, ' ').trim()
  const max = Math.max(1, Math.trunc(limit))
  if (collapsed.length <= max) return { p: collapsed, c: collapsed.length }
  return { p: `${collapsed.slice(0, max - 1)}…`, c: collapsed.length }
}

function assertReadPointer(pointer: SessionNotificationReadPointer): void {
  nonEmpty(pointer.t, 'read pointer tool')
  if (!/^superagent_[a-z0-9_]+$/u.test(pointer.t)) {
    throw new Error(
      `superagent-workbench: the read pointer must name an existing superagent_* tool, got ${JSON.stringify(pointer.t)}`,
    )
  }
}

/**
 * Build the compact card. The function is pure apart from the default clock:
 * it copies the necessary action fields, truncates the preview, and carries
 * the producer's Host state version. The long detail is never copied in.
 * @param input - the notification facts and Host read pointer.
 * @param now - optional build time (tests).
 * @returns the card; `preview` and `chars` describe the same source text.
 */
export function buildSessionNotificationCard(
  input: SessionNotificationInput,
  now: Date = new Date(),
): SessionNotificationCard {
  nonEmpty(input.kind, 'kind')
  nonEmpty(input.lane, 'lane')
  nonEmpty(input.feature, 'feature')
  nonEmpty(input.action, 'action')
  nonEmpty(input.version, 'version')
  nonEmpty(input.next, 'next step')
  assertReadPointer(input.read)
  const { p, c } = sessionNotificationPreview(input.preview)
  const at = input.at ?? now.toISOString()
  if (Number.isNaN(Date.parse(at))) {
    throw new Error(`superagent-workbench: the session notification time is not a valid ISO instant: ${at}`)
  }
  return {
    v: SESSION_NOTIFICATION_SCHEMA_VERSION,
    k: input.kind,
    l: input.lane,
    f: input.feature,
    a: { ...(input.actions ?? {}) },
    n: input.next,
    p,
    c,
    r: {
      t: input.read.t,
      ...(input.read.a === undefined ? {} : { a: input.read.a }),
      ...(input.read.w === undefined ? {} : { w: input.read.w }),
      ...(input.read.f === undefined ? {} : { f: input.read.f }),
    },
    ver: input.version,
    at,
  }
}

/**
 * Stable queue / merge key. The action and optional decision are part of the
 * key on purpose: only old versions of the same decision/action coalesce.
 * @param input - the notification facts.
 * @returns the coalescing key.
 */
export function sessionNotificationKey(
  input: Pick<SessionNotificationInput, 'lane' | 'feature' | 'action' | 'decision'>,
): string {
  return [input.lane, input.feature, input.action, input.decision ?? ''].join('\u0000')
}

/** One compact JSON card, exactly as it enters the model context. */
export function sessionNotificationText(card: SessionNotificationCard): string {
  return JSON.stringify(card)
}

/**
 * Build the non-user message source for one Host notification card. The
 * source is what makes DSH render the message as a Host notification instead
 * of an ordinary user bubble.
 * @param input - the notification facts.
 * @returns the source carrying the short account and the card identity.
 */
export function createSessionNotificationSource(input: SessionNotificationInput): SessionNotificationSource {
  return {
    kind: SESSION_NOTIFICATION_SOURCE_KIND,
    form: 'notice',
    notification: input.kind,
    lane: input.lane,
    version: input.version,
    summary: boundContextSummary(`Host notification: ${input.kind} (${input.feature})`),
  }
}

/**
 * Build the durable user-role message carrying the non-user source and the
 * compact card text.
 * @param card - the compact card.
 * @param input - the notification facts recorded on the source.
 * @returns the message to feed to `Agent.followup`.
 */
export function createSessionNotificationMessage(
  card: SessionNotificationCard,
  input: SessionNotificationInput,
): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text: sessionNotificationText(card) }],
    source: createSessionNotificationSource(input),
  })
}

/** Resolver seam for ordinary Agent Sessions (the Host session controller). */
export interface SessionNotificationAgentResolver {
  resolveAgent(sessionId: SessionId): Promise<{ agent: Agent } | { error: unknown }>
}

/**
 * Create the ordinary-Agent delivery seam: resolve (and if cold resume) the
 * Session, then queue the Host notification with `Agent.followup`. `followup`
 * always queues the next turn — it never steers or interrupts the current one.
 * @param resolver - the Host's ordinary Session Agent resolver.
 * @returns a deliverer that only accepts `agent` targets.
 */
export function createAgentSessionNotificationDeliverer(
  resolver: SessionNotificationAgentResolver,
): SessionNotificationDeliverer {
  return async (delivery) => {
    if (delivery.target.kind !== 'agent') {
      throw new Error('superagent-workbench: the Agent inbox deliverer accepts only agent Session targets')
    }
    if (delivery.signal.aborted) throw delivery.signal.reason ?? new Error('the notification delivery was aborted')
    const resolved = await resolver.resolveAgent(SessionId(delivery.target.sessionId))
    if ('error' in resolved) throw resolved.error
    resolved.agent.followup(createSessionNotificationMessage(delivery.card, delivery.notification))
  }
}

/** Minimal subagent-tree send seam (`ctx.subagents.sendMessage`). */
export interface SessionNotificationSubagentSender {
  sendMessage(
    sender: Agent,
    targetId: SessionId,
    content: readonly ContentBlock[],
    options: { signal: AbortSignal },
  ): Promise<unknown>
}

/**
 * Create the subagent delivery seam: one non-user `agent-message` Host
 * notification through the DSH subagent tree. DSH owns that source and its
 * `agent-message` rendering; the content stays our compact card.
 * @param deps - the live sending Agent (a live root or resident continuable member) and sendMessage.
 * @returns a deliverer that only accepts `subagent` targets.
 */
export function createSubagentSessionNotificationDeliverer(deps: {
  sender: Agent
  sendMessage: SessionNotificationSubagentSender['sendMessage']
}): SessionNotificationDeliverer {
  return async (delivery) => {
    if (delivery.target.kind !== 'subagent') {
      throw new Error('superagent-workbench: the subagent deliverer accepts only subagent Session targets')
    }
    if (delivery.signal.aborted) throw delivery.signal.reason ?? new Error('the notification delivery was aborted')
    await deps.sendMessage(
      deps.sender,
      SessionId(delivery.target.sessionId),
      [{ type: 'text', text: delivery.text }],
      { signal: delivery.signal },
    )
  }
}

/** Outcome of queueing one notification. */
export interface SessionNotificationEnqueueResult {
  /** False when the notification was pure information, a duplicate or stopped. */
  queued: boolean
  /** Why nothing was queued (absent when queued). */
  reason?: 'informational' | 'duplicate' | 'stopped'
  /** The coalescing key when the notification was built. */
  key?: string
  /** True when this replaced an older queued version for the same key. */
  replaced?: boolean
  /** The built card when one was built. */
  card?: SessionNotificationCard
}

/** One queued card the flush did not deliver, with a readable reason. */
export interface SessionNotificationSkip {
  key: string
  reason: 'superseded' | 'stale' | 'failed'
  error?: string
}

/** Outcome of one flush. */
export interface SessionNotificationFlushResult {
  delivered: SessionNotificationDelivery[]
  skipped: SessionNotificationSkip[]
}

interface QueuedNotification {
  key: string
  delivery: SessionNotificationDelivery
  validate?: () => boolean | Promise<boolean>
}

/**
 * Per-lane coalescing queue for actionable Host notifications.
 *
 * `enqueue` never delivers and never builds a message for pure information.
 * `flush` delivers each still-current card once; a newer enqueued version for
 * the same `(lane, feature, action, decision)` key supersedes the older one
 * either by replacing it in the queue or by failing the pre-delivery version
 * check. Different actions / decisions have different keys and are never
 * merged or dropped for one another.
 */
export class SessionNotificationQueue {
  private readonly entries = new Map<string, QueuedNotification>()
  private readonly latest = new Map<string, string>()
  private tail: Promise<unknown> = Promise.resolve()
  private stopped = false

  constructor(
    private readonly deliverer: SessionNotificationDeliverer,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * Queue one actionable notification without delivering it. A pure
   * informational notification is dropped before any card is built.
   * @param input - the target Session and notification facts.
   * @returns whether a card was queued and whether it replaced a queued older version.
   */
  enqueue(input: {
    target: SessionNotificationTarget
    notification: SessionNotificationInput
    signal?: AbortSignal
  }): SessionNotificationEnqueueResult {
    if (this.stopped) return { queued: false, reason: 'stopped' }
    const notification = input.notification
    if (notification.disposition !== 'actionable') return { queued: false, reason: 'informational' }
    const key = sessionNotificationKey(notification)
    const existing = this.entries.get(key)
    if (existing !== undefined && existing.delivery.card.ver === notification.version) {
      return { queued: false, reason: 'duplicate', key, card: existing.delivery.card }
    }
    const card = buildSessionNotificationCard(notification, this.now())
    const delivery: SessionNotificationDelivery = {
      target: input.target,
      notification,
      card,
      text: sessionNotificationText(card),
      signal: input.signal ?? new AbortController().signal,
    }
    this.entries.set(key, { key, delivery, validate: notification.validate })
    this.latest.set(key, notification.version)
    return {
      queued: true,
      key,
      ...(existing === undefined ? {} : { replaced: true }),
      card,
    }
  }

  /** Number of cards waiting for a flush. */
  size(): number {
    return this.entries.size
  }

  /** Deliver the queued cards in insertion order, serialized with other flushes. */
  flush(): Promise<SessionNotificationFlushResult> {
    const task = () => this.flushLocked()
    const next = this.tail.then(task, task)
    this.tail = next.then(() => undefined, () => undefined)
    return next
  }

  /** Stop accepting work and drop everything still queued. */
  stop(): void {
    this.stopped = true
    this.entries.clear()
  }

  private async flushLocked(): Promise<SessionNotificationFlushResult> {
    const result: SessionNotificationFlushResult = { delivered: [], skipped: [] }
    while (this.entries.size > 0) {
      const entry = this.entries.values().next().value as QueuedNotification
      const key = entry.key
      // Pre-delivery version check: the queued card must still be the latest
      // version enqueued for its (lane, feature, action, decision) key.
      if (this.latest.get(key) !== entry.delivery.card.ver) {
        if (this.entries.get(key) === entry) this.entries.delete(key)
        result.skipped.push({ key, reason: 'superseded' })
        continue
      }
      if (entry.validate !== undefined) {
        let valid = false
        try {
          valid = await entry.validate()
        } catch (error) {
          result.skipped.push({ key, reason: 'stale', error: errorText(error) })
          if (this.entries.get(key) === entry) this.entries.delete(key)
          continue
        }
        if (!valid) {
          if (this.entries.get(key) === entry) this.entries.delete(key)
          result.skipped.push({ key, reason: 'stale' })
          continue
        }
        // The live check awaited Host state; a newer version may have been
        // enqueued while it ran, so check the version again before sending.
        if (this.entries.get(key) !== entry || this.latest.get(key) !== entry.delivery.card.ver) {
          if (this.entries.get(key) === entry) this.entries.delete(key)
          result.skipped.push({ key, reason: 'superseded' })
          continue
        }
      }
      this.entries.delete(key)
      try {
        await this.deliverer(entry.delivery)
        result.delivered.push(entry.delivery)
      } catch (error) {
        result.skipped.push({ key, reason: 'failed', error: errorText(error) })
      }
    }
    return result
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
