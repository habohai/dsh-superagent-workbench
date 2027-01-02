/**
 * The notification policy between event detection and sending.
 *
 * Only two active sources reach this layer (notification-experience/01):
 * written decision requests (`run.needs-human` carrying a written title and
 * four lines) and delivery completions (`run.completed` with written delivery
 * notes). Everything else — every `run.lifecycle` phase including findings,
 * `run.orchestrator-failed` and ticket-shaped legacy `run.needs-human`
 * snapshots — is refused before scheduling: no send, no pending entry and no
 * dedupe record. Historical rendering and card callbacks remain in the sender
 * for messages already delivered to a chat.
 *
 * Sending every detected event would still be noise, so this layer owns the
 * anti-noise rules:
 *
 * 1. **Written decisions are individual priority cards** — every active
 *    `run.needs-human` (a written title + four lines, `humanDecision` or
 *    `majorRepair`) is its own message, immediately by day. A card never
 *    enters the coalescing window, never spends a token, never waits in
 *    `rate-limit` and is never folded into a coalesced message or digest
 *    (notification-experience/02). Several decisions are several cards, and
 *    the `deferred` flag no longer routes a written decision into the window.
 * 2. **Delivery results keep the anti-noise rules** — by day a delivery result
 *    is one two-line plain-text message of its own (notification-experience/03)
 *    and still obeys the per-chat token bucket. A delivery that is due while
 *    the bucket is empty is marked `rate-limit`, held until the next window
 *    and retried then as its own message; it is never folded into a digest.
 *    Deliveries that waited together for quiet hours to end are the one
 *    exception: several of them leave at `digestAt` as one plain-text delivery
 *    summary, one send and one token for the whole batch
 *    (notification-experience/04). A lone quiet-held delivery keeps the 03
 *    two-line message, and a delivery that was only rate limited or never
 *    waited for quiet hours is never merged. Generic non-decision events keep
 *    the coalescing window (ten minutes by default) and the digest path.
 * 3. **Per-chat token bucket** — one chat may send six non-decision messages
 *    per hour by default (capacity 6, one token refilled every ten minutes).
 *    Only non-decision notifications spend or are limited by tokens.
 * 4. **Quiet hours** — every active kind, including a written decision and a
 *    delivery result, waits for `digestAt` unless a chat's `allow` list
 *    explicitly names its kind. Retired kinds cannot be let through by an old
 *    allow spelling. A written decision held by quiet hours leaves at
 *    `digestAt` as its own clickable card, never merged with other decisions
 *    or with a delivery summary; queued decisions an older Host left under
 *    the old `rate-limit`, coalesce or quiet-hours rules are recognised and
 *    sent as independent cards too (old `rate-limit` / coalesce entries when
 *    due, quiet entries at `digestAt`). Queued `run.completed` deliveries that
 *    an older Host held under `quiet-hours` join the same dawn batch and are
 *    merged into that one summary; old `rate-limit` delivery entries stay
 *    separate messages.
 * 5. **Immediate recalculation after a settings change** — saving quiet hours
 *    (`notify-quiet-hours-set`, notification-experience/05) calls
 *    `recalculate` on the running policy right after the setting is written.
 *    Every entry currently held as `quiet-hours` is judged again at that
 *    instant under the new window / time zone / switch: an entry the new
 *    setting already allows is sent immediately through the same decision-card
 *    and delivery-summary paths, while an entry still covered by quiet hours
 *    gets its `dueAt` moved to the new end (the next `digestAt`). The Host
 *    tick keeps working as before for entries whose time simply arrives.
 *
 * Upgrade cleanup: `pending` snapshots written by older Hosts are pruned as
 * soon as the policy reads the state (`submit`, `tick`, `flush` and
 * `retractDeferred`). Only snapshots that still reconstruct an active written
 * decision or delivery completion are retained; retired or malformed snapshots
 * are removed without sending, folding into a digest or rescheduling.
 *
 * Both rules are driven by the existing Host tick: this module exposes
 * `tick(now?)` and never starts a timer. `src/index.ts` hands that tick to the
 * Portfolio scheduler's already-running interval, so `dueAt` and token refill
 * are evaluated on the Host's existing cadence.
 *
 * Delivery still goes through the ticket-02 sender. `sendMany` checks every
 * contained state version and records every version after one successful
 * transport call, so coalescing never weakens "same state is not re-sent".
 * The policy only owns eligibility and timing.
 */
import {
  DEFAULT_NOTIFY_BUCKET_CAPACITY,
  DEFAULT_NOTIFY_BUCKET_REFILL_MS,
  DEFAULT_NOTIFY_COALESCE_MAX_EVENTS,
  DEFAULT_NOTIFY_COALESCE_WINDOW_MS,
} from './config.js'
import type {
  NotificationBucketConfig,
  NotificationCoalesceConfig,
  NotificationQuietHoursConfig,
  NotifyConfig,
} from './config.js'
import {
  applyQuietHoursSettings,
  assessQuietHours,
  normalizeQuietHoursConfig,
  quietHoursAllowsKind,
} from './notification-quiet-hours.js'
import { NOTIFY_EVENT_KINDS } from './notification-store.js'
import type {
  NotificationBucket,
  NotificationQuietHoursStore,
  NotificationState,
  NotificationStore,
  NotificationDeliveryTarget,
  NotifyEventKind,
  PendingNotification,
  PendingNotificationReason,
} from './notification-store.js'
import { writtenHumanRequest } from './notification-events.js'
import type { NotifyEvent } from './notification-events.js'
import type { NotifyOperations } from './notify-operations.js'
import { eventKey, subscribedTargets } from './notification-send.js'
import type {
  NotificationBatchSendResult,
  NotificationSendResult,
  NotificationSender,
  NotificationTarget,
  NotificationWarn,
} from './notification-send.js'

/** Host service name of the ticket-03 policy (`ctx.get('superagentNotifyPolicy')`). */
export const NOTIFY_POLICY_SERVICE_NAME = 'superagentNotifyPolicy'

/** Minimum spacing between notification policy ticks on the auto-scheduler's interval. */
export const NOTIFICATION_POLICY_TICK_INTERVAL_MS = 60_000

/** Injectable clock and interval for {@link createNotificationPolicyTickThrottle}. */
export interface NotificationPolicyTickThrottleOptions {
  /** Clock in epoch milliseconds; defaults to `Date.now`. */
  now?: () => number
  /** Minimum spacing between calls; defaults to {@link NOTIFICATION_POLICY_TICK_INTERVAL_MS}. */
  intervalMs?: number
}

/**
 * Throttle the notification policy tick handed to the auto-scheduler's
 * one-second `onTick`: the first scheduler tick calls the policy immediately,
 * while later scheduler ticks reach it at most once per minute. A skipped tick
 * returns `undefined` without calling the policy. The auto-scheduler's own
 * one-second cadence is untouched, and event detection / `submitAll` never go
 * through this throttle. The clock is injectable so tests can prove the window
 * without waiting.
 * @param tick - the policy tick, called with the throttle's clock.
 * @param options - injectable clock and interval overrides.
 * @returns an `onTick` callback for `createPortfolioAutoScheduler`.
 */
export function createNotificationPolicyTickThrottle(
  tick: NotificationPolicy['tick'],
  options: NotificationPolicyTickThrottleOptions = {},
): () => Promise<NotificationPolicyTickResult> | undefined {
  const now = options.now ?? (() => Date.now())
  const intervalMs = positiveInteger(options.intervalMs, NOTIFICATION_POLICY_TICK_INTERVAL_MS)
  let lastTickAt: number | undefined
  return () => {
    const nowMs = now()
    if (lastTickAt !== undefined && nowMs - lastTickAt < intervalMs) return undefined
    lastTickAt = nowMs
    return tick({ now: nowMs })
  }
}

/** A partial `Config.notify` accepted by tests and hand-built callers. */
export interface NotifyConfigInput {
  coalesce?: Partial<NotificationCoalesceConfig>
  bucket?: Partial<NotificationBucketConfig>
  quietHours?: Partial<NotificationQuietHoursConfig>
}

/** Outcome of submitting one event to the policy. */
export type NotificationPolicyOutcome = 'sent' | 'buffered' | 'folded' | 'suppressed' | 'failed'

/** What happened to one submitted event. */
export interface NotificationPolicySubmitResult {
  event: NotifyEvent
  /**
   * `sent` when a message went out now or an early flush covered it,
   * `buffered` while it waits for its window, `folded` when the empty bucket
   * moved it to the next digest, `suppressed` when nobody needs it.
   */
  outcome: NotificationPolicyOutcome
  /** Messages sent while submitting (immediate bypass or a buffer-cap flush). */
  sends: NotificationBatchSendResult[]
  /** Pending entries this submission added across the event's target chats. */
  buffered: number
  /** Readable reason for `suppressed` / `failed`. */
  reason?: string
}

/** Result of one Host tick. */
export interface NotificationPolicyTickResult {
  /** ISO time the tick used. */
  now: string
  /** Coalesced messages sent by this tick. */
  sent: NotificationBatchSendResult[]
  /**
   * Rate-limit digests sent by this tick (at most one per chat) for residual
   * non-decision entries. Active decision cards and delivery results (including
   * a merged quiet-hours delivery summary) leave as messages in `sent`, so
   * this stays empty for them.
   */
  digests: NotificationBatchSendResult[]
  /** Pending entries still waiting after the tick. */
  pending: number
  /** Tokens available per chat after the tick. */
  buckets: Record<string, number>
  /** Present when the tick failed before it could settle; the Host logs it and carries on. */
  error?: string
}

/** Optional inputs for {@link NotificationPolicy.recalculate}. */
export interface NotificationPolicyRecalculateInput {
  /** Clock override for deterministic callers; defaults to the policy clock. */
  now?: number
  /**
   * Updated quiet-hours Config values (for example a new `timeZone`) for the
   * running policy instance. Merged over the current quiet-hours settings and
   * never persisted: the saved global setting still overlays `enabled` /
   * `start` / `end`, while `allow`, `timeZone` and `perChat` keep coming from
   * Config.
   */
  quietHours?: Partial<NotificationQuietHoursConfig>
}

/** The policy surface the Host and later tickets use. */
export interface NotificationPolicy {
  /** Submit one detected event: send it now or buffer it for its window. */
  submit(event: NotifyEvent): Promise<NotificationPolicySubmitResult>
  /** Submit several events in order; each gets the same window / bucket rules. */
  submitAll(events: readonly NotifyEvent[]): Promise<NotificationPolicySubmitResult[]>
  /**
   * Drop buffered snapshots of one feature that a fresh observation no longer
   * produces: the `deferred` needs-human entries whose state version is not in
   * `keep`, and the `run.lifecycle` `findings` interrupt snapshots (buffered by
   * quiet hours or by an empty token bucket) whose state version is not in
   * `keepFindings`. Every other pending kind keeps its existing semantics.
   * Called by the observer after a fresh observation: finalising the last
   * draft, recording a pass / `run.completed`, or a newer findings cycle must
   * stop the waiting snapshot from being sent later.
   * @param input - the feature, the deferred needs-human versions still current,
   *   and the findings-interrupt versions the current observation still produces.
   * @returns how many pending entries were removed.
   */
  retractDeferred(input: {
    workspace: string
    feature: string
    keep: readonly string[]
    /** `run.lifecycle` `findings` state versions still current; omitted means none. */
    keepFindings?: readonly string[]
  }): Promise<number>
  /**
   * Evaluate due windows and refill buckets. It never starts a timer; the Host
   * calls this from its existing tick.
   * @param input - optional clock override for deterministic callers.
   */
  tick(input?: { now?: number }): Promise<NotificationPolicyTickResult>
  /**
   * Re-judge the buffered quiet-hours entries immediately after the quiet-hours
   * setting changed (notification-experience/05), without waiting for the next
   * scheduler tick. Entries the new setting already allows are sent now
   * (written decisions as independent cards, quiet-held deliveries as the one
   * merged summary of ticket 04, spending the same tokens as a morning
   * release); entries still covered by quiet hours get their `dueAt` moved to
   * the new end. Entries already sent are no longer pending and are never
   * re-sent; a repeated call with the same setting only rewrites the same
   * `dueAt` for whatever is still waiting. Other pending entries keep their
   * own due times and rules.
   * @param input - optional clock and updated Config quiet-hours values.
   * @returns the same summary shape as a tick, including `error` instead of throwing.
   */
  recalculate(input?: NotificationPolicyRecalculateInput): Promise<NotificationPolicyTickResult>
}

/** Dependencies of the notification policy. */
export interface NotificationPolicyDeps {
  /** Durable pending buffer and token buckets (ticket 01's state file). */
  store: NotificationStore
  /** Dedupe gate used before buffering and before a bucket token is spent. */
  operations: Pick<NotifyOperations, 'needsSend' | 'markSent'>
  /** The ticket-02 sender; the policy never builds a transport of its own. */
  sender: Pick<NotificationSender, 'send' | 'sendMany'>
  /** Validated `Config.notify`; defaults apply when omitted. */
  config?: NotifyConfigInput
  /**
   * Writable global quiet-hours setting in the plugin data directory. Read on
   * every submit and tick so a panel save takes effect without a restart.
   * Omitted means the Config quiet hours alone apply.
   */
  quietHoursStore?: Pick<NotificationQuietHoursStore, 'read'>
  /** Injectable clock, used by tests and deterministic callers. */
  now?: () => number
  /** Readable warning sink (the Host logger). */
  warn?: NotificationWarn
}

/**
 * Event kinds that skip the coalescing window on the generic path.
 *
 * Only two kinds are active any more (notification-experience/01):
 * `run.needs-human` is handled earlier by the written-decision priority path
 * (notification-experience/02), and `run.completed` because a delivery result
 * is sent immediately by day as its own message and must never be merged into
 * a progress summary (notification-experience/03; a quiet-hours backlog is
 * handled separately by the dedicated delivery summary of
 * notification-experience/04). The retired `run.lifecycle` and
 * `run.orchestrator-failed` kinds are refused before any scheduling happens.
 */
const IMMEDIATE_KINDS: readonly NotifyEventKind[] = [
  'run.needs-human',
  'run.completed',
]

/**
 * Whether one event is still an active notification source.
 *
 * Active sources are exactly two (notification-experience/01):
 *
 * - `run.needs-human` produced by a written decision request: the event
 *   carries the written title + four lines as `humanDecision` or
 *   `majorRepair`. A legacy ticket-shaped needs-human snapshot has neither and
 *   is not a written decision.
 * - `run.completed`, the delivery result.
 *
 * `run.lifecycle` (every phase, including findings), `run.orchestrator-failed`
 * and legacy ticket-shaped `run.needs-human` events are retired: detection no
 * longer produces them, and the policy neither sends a late submission nor a
 * queued snapshot of one. Their historical rendering and card callbacks stay
 * available for messages already delivered to a chat.
 * @param event - one detected or stored notification event.
 * @returns true only for a written decision request or a delivery completion.
 */
export function isActiveNotificationEvent(event: NotifyEvent): boolean {
  if (event.kind === 'run.completed') return true
  if (event.kind !== 'run.needs-human') return false
  const written = writtenHumanRequest(event)
  if (written === undefined) return false
  return hasWrittenText(written)
}

/**
 * Whether one active event is a written decision card.
 *
 * Every active `run.needs-human` (a written title + four lines carried as
 * `humanDecision` or `majorRepair`) is a decision card. These events take the
 * independent priority path (notification-experience/02): each card is its
 * own message, sends immediately by day, never spends a token, never waits in
 * `rate-limit`, never enters the coalescing window and never joins a digest.
 * `run.completed` and every retired kind are not decision cards.
 * @param event - one detected or stored notification event.
 * @returns true only for a written decision request.
 */
export function isDecisionCardEvent(event: NotifyEvent): boolean {
  return event.kind === 'run.needs-human' && isActiveNotificationEvent(event)
}

/** Whether all five written values of a decision request are readable text. */
function hasWrittenText(request: {
  title?: unknown
  decide?: unknown
  whyNow?: unknown
  recommendation?: unknown
  howToReply?: unknown
}): boolean {
  return [request.title, request.decide, request.whyNow, request.recommendation, request.howToReply]
    .every(value => typeof value === 'string' && value.trim() !== '')
}

/** Readable reason a retired or legacy event is not sent any more. */
function retiredEventReason(event: NotifyEvent): string {
  if (event.kind === 'run.needs-human') {
    return 'a ticket-shaped needs-human snapshot is no longer an active notification source'
  }
  return `${event.kind} notifications are no longer produced or sent`
}

/**
 * Whether a `run.lifecycle` phase is pure progress.
 *
 * `started` and `completed` reuse the coalescing-window / quiet-hours /
 * rate-limit path. Every other lifecycle phase is an interrupt and takes the
 * existing immediate path (still subject to quiet-hours `allow`); keeping this
 * allow-list of progress phases means a future interrupt phase cannot silently
 * fall into the coalescing window.
 */
export function isProgressRunLifecyclePhase(phase: string | undefined): boolean {
  return phase === 'started' || phase === 'completed'
}

/**
 * Whether one event skips the coalescing window.
 *
 * A written decision is already routed to its independent priority card before
 * this check, so the reserved `deferred` flag only affects residual generic
 * events here. No observation sets it any more (the deferred states — drafts
 * and overall-review findings — were retired by human-friendly-notifications/01).
 */
function eventIsImmediate(event: NotifyEvent): boolean {
  if (event.deferred === true) return false
  if (event.kind === 'run.lifecycle') {
    return !isProgressRunLifecyclePhase(event.lifecycle?.phase)
  }
  return IMMEDIATE_KINDS.includes(event.kind)
}

/** Whether the chat's quiet-hours `allow` list lets this event through now. */
function quietHoursLetsEventThrough(
  allow: readonly string[],
  kind: NotifyEventKind,
  deferred: boolean | undefined,
  lifecyclePhase?: string,
): boolean {
  if (deferred === true) return false
  // An explicit `lifecycle` allow lets the interrupt phases through at night;
  // the pure-progress phases (`started` / `completed`) always stay inside quiet
  // hours and wait for the morning digest (feishu-human-loop/01).
  if (kind === 'run.lifecycle' && isProgressRunLifecyclePhase(lifecyclePhase)) return false
  return quietHoursAllowsKind(allow, kind)
}

/**
 * Fill every omitted policy value from the spec defaults.
 *
 * The plugin's Config schema already fills them; this keeps a hand-built
 * caller (tests, another Host) on the same values instead of an empty window.
 * @param config - partial notification settings.
 * @returns the complete, positive-integer configuration.
 */
export function normalizeNotifyConfig(config?: NotifyConfigInput): NotifyConfig {
  return {
    coalesce: {
      windowMs: positiveInteger(config?.coalesce?.windowMs, DEFAULT_NOTIFY_COALESCE_WINDOW_MS),
      maxEvents: positiveInteger(config?.coalesce?.maxEvents, DEFAULT_NOTIFY_COALESCE_MAX_EVENTS),
    },
    bucket: {
      capacity: positiveInteger(config?.bucket?.capacity, DEFAULT_NOTIFY_BUCKET_CAPACITY),
      refillMs: positiveInteger(config?.bucket?.refillMs, DEFAULT_NOTIFY_BUCKET_REFILL_MS),
    },
    quietHours: normalizeQuietHoursConfig(config?.quietHours),
  }
}

/**
 * Refill one chat's token bucket from the elapsed time.
 *
 * Whole tokens only: a partial refill interval stays banked in `updatedAt`, so
 * the Host's throttled once-a-minute tick does not lose progress and does not
 * change the file until a token actually appears. A full bucket keeps its
 * record untouched so an idle Host performs no writes. A missing record means
 * a fresh chat, which starts full.
 * @param bucket - the stored bucket, or undefined for a fresh chat.
 * @param config - capacity and refill cadence.
 * @param nowMs - current epoch milliseconds.
 * @returns the refilled bucket; the same object when nothing changed.
 */
export function refillNotificationBucket(
  bucket: NotificationBucket | undefined,
  config: NotificationBucketConfig,
  nowMs: number,
): NotificationBucket {
  if (bucket === undefined) {
    return { tokens: config.capacity, updatedAt: new Date(nowMs).toISOString() }
  }
  if (!Number.isFinite(bucket.tokens)) {
    return { tokens: config.capacity, updatedAt: new Date(nowMs).toISOString() }
  }
  if (bucket.tokens >= config.capacity) {
    // A lowered Config capacity clamps an older, larger bucket immediately.
    return bucket.tokens === config.capacity
      ? bucket
      : { tokens: config.capacity, updatedAt: bucket.updatedAt }
  }
  const updatedAt = Date.parse(bucket.updatedAt)
  if (!Number.isFinite(updatedAt) || nowMs <= updatedAt) return bucket
  const gained = Math.floor((nowMs - updatedAt) / config.refillMs)
  if (gained < 1) return bucket
  const tokens = Math.min(config.capacity, bucket.tokens + gained)
  return {
    tokens,
    // A full bucket needs no banked time; otherwise keep the remainder so the
    // next refill lands on the original cadence.
    updatedAt: tokens >= config.capacity
      ? new Date(nowMs).toISOString()
      : new Date(updatedAt + gained * config.refillMs).toISOString(),
  }
}

/**
 * Build the notification policy.
 * @param deps - durable state, dedupe gates, sender, config, clock and warnings.
 * @returns the policy surface.
 */
export function createNotificationPolicy(deps: NotificationPolicyDeps): NotificationPolicy {
  const config = normalizeNotifyConfig(deps.config)
  const warn = deps.warn ?? (() => undefined)
  const now = deps.now ?? (() => Date.now())
  let configuredQuietHours = config.quietHours

  /**
   * The quiet hours effective for this call: the Config block (`allow`,
   * `timeZone`, `perChat`) overlaid with the saved global setting when one
   * exists. The file is read fresh each time, so saving 22:00–08:00 or turning
   * quiet hours off from the panel affects the very next submit or tick.
   */
  async function currentQuietHours(): Promise<typeof configuredQuietHours> {
    if (deps.quietHoursStore === undefined) return configuredQuietHours
    const stored = await deps.quietHoursStore.read()
    return stored === undefined
      ? configuredQuietHours
      : applyQuietHoursSettings(configuredQuietHours, stored)
  }
  // Every submit/tick mutates the same pending buffer and buckets. One
  // in-process queue keeps the read-decide-send-write sequence coherent without
  // holding `NotificationStore.run` across a transport call (which would
  // deadlock against the sender's own markSent write).
  let tail: Promise<unknown> = Promise.resolve()

  function exclusive<T>(task: () => Promise<T>): Promise<T> {
    const next = tail.then(task, task)
    tail = next.then(() => undefined, () => undefined)
    return next
  }

  /**
   * Read the state once and resolve which subscribed conversations still need
   * this state version. Both the quiet-hours split and the daytime branches
   * start from this single answer, so a retry cannot double-count a target.
   */
  async function neededTargets(event: NotifyEvent): Promise<{
    subscribed: NotificationDeliveryTarget[]
    needed: NotificationDeliveryTarget[]
  }> {
    const state = await deps.store.read()
    const subscribed = subscribedTargets(state, event)
    const needed: NotificationDeliveryTarget[] = []
    for (const target of subscribed) {
      if (await deps.operations.needsSend(eventKey(event, target), event.stateVersion)) {
        needed.push(target)
      }
    }
    return { subscribed, needed }
  }

  /**
   * Drop every pending snapshot that is no longer an active notification.
   *
   * Upgrade cleanup (notification-experience/01): older Hosts could leave
   * `run.lifecycle`, findings, `run.orchestrator-failed` or ticket-shaped
   * `run.needs-human` snapshots in `notifications.json`. They are removed
   * without sending, folding into a digest or rescheduling; queued written
   * decision requests and delivery completions stay untouched. Missing a
   * snapshot for a kind that cannot be sent is the same as dropping it, so an
   * absent event payload is retired too. Returns how many entries were
   * removed; nothing is written when the queue is already clean.
   */
  async function pruneRetiredPending(): Promise<number> {
    const state = await deps.store.read()
    if (state.pending.every(isRetainedPendingEntry)) return 0
    return await deps.store.run((fresh) => {
      const before = fresh.pending.length
      fresh.pending = fresh.pending.filter(isRetainedPendingEntry)
      return before - fresh.pending.length
    })
  }

  /**
   * Submit one event, splitting its target chats by their effective quiet
   * hours. A chat inside its quiet window buffers every event not named in its
   * `allow` list. For the other chats a written decision takes the independent
   * priority path: one card per message, sent immediately, never spending a
   * token and never entering pending (notification-experience/02). Non-decision
   * events keep the existing rules: an immediate kind spends a token and an
   * empty bucket holds it as `rate-limit`, while a deferred generic event uses
   * the coalescing window.
   */
  async function submitOne(
    event: NotifyEvent,
    nowMs: number,
    quietHours: NotificationQuietHoursConfig,
  ): Promise<NotificationPolicySubmitResult> {
    assertEvent(event)
    if (!isActiveNotificationEvent(event)) {
      return suppressedResult(event, retiredEventReason(event))
    }
    const { subscribed, needed } = await neededTargets(event)
    if (subscribed.length === 0) {
      return suppressedResult(event, 'no conversation subscribed to this feature')
    }
    if (needed.length === 0) {
      return suppressedResult(event, 'no subscribed conversation still needs this state version')
    }

    const quietTargets: NotificationDeliveryTarget[] = []
    const quietDueAt = new Map<string, number>()
    const decisionTargets: NotificationDeliveryTarget[] = []
    const immediateTargets: NotificationDeliveryTarget[] = []
    const windowTargets: NotificationDeliveryTarget[] = []
    for (const target of needed) {
      const assessment = assessQuietHours(quietHours, nowMs, target.chatId)
      if (assessment.quiet
        && !quietHoursLetsEventThrough(assessment.resolved.allow, event.kind, event.deferred, event.lifecycle?.phase)) {
        quietTargets.push(target)
        quietDueAt.set(target.chatId, assessment.digestAtMs)
      } else if (isDecisionCardEvent(event)) {
        // A written decision is an individual priority card: no token, no
        // window and no pending entry. Quiet hours above still hold it first.
        decisionTargets.push(target)
      } else if (eventIsImmediate(event)) {
        immediateTargets.push(target)
      } else {
        windowTargets.push(target)
      }
    }

    const sends: NotificationBatchSendResult[] = []
    let buffered = 0

    if (quietTargets.length > 0) {
      await deps.store.run((fresh) => {
        for (const target of quietTargets) {
          const dueAtMs = quietDueAt.get(target.chatId)
          if (addPending(fresh, event, target, nowMs, 'quiet-hours', config.coalesce.windowMs, dueAtMs)) {
            buffered += 1
          }
        }
      })
    }

    let decisionOutcome: NotificationPolicyOutcome | undefined
    if (decisionTargets.length > 0) {
      const cards = await deliverDecisionCards(event, decisionTargets)
      sends.push(...cards.sends)
      decisionOutcome = cards.outcome
    }

    let immediateOutcome: NotificationPolicyOutcome | undefined
    if (immediateTargets.length > 0) {
      const immediate = await deliverImmediate(event, nowMs, immediateTargets)
      sends.push(...immediate.sends)
      buffered += immediate.buffered
      immediateOutcome = immediate.outcome
    }
    if (windowTargets.length > 0) {
      // A windowed event for a chat that is not quiet still coalesces; the
      // early-flush cap deliberately ignores quiet-hours entries.
      const windowed = await bufferWindowEvent(event, nowMs, quietHours, windowTargets)
      sends.push(...windowed.sends)
      buffered += windowed.buffered
    }

    const delivered = sends.some(result => result.outcome === 'sent')
    const failed = sends.some(result => result.outcome === 'failed')
    const waiting = quietTargets.length > 0 || windowTargets.length > 0
    const outcome: NotificationPolicyOutcome = delivered
      ? 'sent'
      : (immediateOutcome === 'folded' && !waiting
        ? 'folded'
        : (waiting || buffered > 0 ? 'buffered' : (failed ? 'failed' : 'suppressed')))
    return {
      event,
      outcome,
      sends,
      buffered,
      ...(outcome === 'sent' || outcome === 'buffered' || outcome === 'folded'
        ? {}
        : {
          reason: failed
            ? 'the notification transport or dedupe check failed'
            : (decisionOutcome === 'suppressed'
              ? 'the decision card could not be sent to any subscribed conversation'
              : 'the token bucket is empty'),
        }),
    }
  }

  /**
   * Send one written decision to each target as its own priority card.
   *
   * No token bucket is read, reserved, spent or refunded and nothing is
   * written to `pending`: a decision card is never rate limited, never waits in
   * `rate-limit` and is never folded into a digest. A failed or suppressed
   * transport call leaves the state version unsent so the next observation can
   * retry the same card.
   */
  async function deliverDecisionCards(
    event: NotifyEvent,
    targets: readonly NotificationDeliveryTarget[],
  ): Promise<NotificationPolicySubmitResult> {
    const sends: NotificationBatchSendResult[] = []
    for (const target of targets) {
      const result = await deps.sender.send(event, targetOf(target))
      sends.push(batchResultOfSingle(result))
    }
    const delivered = sends.some(result => result.outcome === 'sent')
    const failed = sends.some(result => result.outcome === 'failed')
    return {
      event,
      outcome: delivered ? 'sent' : (failed ? 'failed' : 'suppressed'),
      sends,
      buffered: 0,
      ...(delivered
        ? {}
        : { reason: failed ? 'the notification transport or dedupe check failed' : 'the decision card was not sent' }),
    }
  }

  /**
   * Send an immediate non-decision event (a delivery result) at once, subject
   * to the same per-chat bucket. An empty bucket does not drop the event: it is
   * held as `rate-limit` and retried as its own message once a token returns.
   * Written decisions never come here; they use {@link deliverDecisionCards}.
   */
  async function deliverImmediate(
    event: NotifyEvent,
    nowMs: number,
    needed: readonly NotificationDeliveryTarget[],
  ): Promise<NotificationPolicySubmitResult> {
    const reserved: NotificationDeliveryTarget[] = []
    const overflow: NotificationDeliveryTarget[] = []
    await deps.store.run((fresh) => {
      for (const target of needed) {
        const taken = takeToken(fresh.bucket[target.chatId], config.bucket, nowMs)
        fresh.bucket[target.chatId] = taken.bucket
        if (taken.taken) reserved.push(target)
        else overflow.push(target)
      }
    })

    const sends: NotificationBatchSendResult[] = []
    const refund: string[] = []
    for (const target of reserved) {
      const result = await deps.sender.send(event, targetOf(target))
      sends.push(batchResultOfSingle(result))
      // A suppressed or failed send must not spend the chat's token; the next
      // observation can retry the same version.
      if (result.outcome !== 'sent') refund.push(target.chatId)
    }

    let buffered = 0
    if (overflow.length > 0 || refund.length > 0) {
      await deps.store.run((fresh) => {
        for (const chatId of refund) {
          const bucket = fresh.bucket[chatId]
          if (bucket === undefined) continue
          fresh.bucket[chatId] = {
            tokens: Math.min(config.bucket.capacity, bucket.tokens + 1),
            updatedAt: bucket.updatedAt,
          }
        }
        for (const target of overflow) {
          if (addPending(fresh, event, target, nowMs, 'rate-limit', config.coalesce.windowMs)) buffered += 1
        }
      })
    }

    const delivered = sends.some(result => result.outcome === 'sent')
    const failed = sends.some(result => result.outcome === 'failed')
    return {
      event,
      outcome: delivered ? 'sent' : (buffered > 0 ? 'folded' : (failed ? 'failed' : 'suppressed')),
      sends,
      buffered,
      ...(delivered || buffered > 0
        ? {}
        : { reason: failed ? 'the notification transport or dedupe check failed' : 'the token bucket is empty' }),
    }
  }

  /** Buffer a windowed event (or flush early when the feature's buffer is full). */
  async function bufferWindowEvent(
    event: NotifyEvent,
    nowMs: number,
    quietHours: NotificationQuietHoursConfig,
    needed: readonly NotificationDeliveryTarget[],
  ): Promise<NotificationPolicySubmitResult> {
    const earlyFlush = new Set<string>()
    let buffered = 0
    await deps.store.run((fresh) => {
      for (const target of needed) {
        if (addPending(fresh, event, target, nowMs, 'coalesce-window', config.coalesce.windowMs)) buffered += 1
        const key = pendingGroupKey({
          chatId: target.chatId,
          ...(target.threadId === undefined ? {} : { threadId: target.threadId }),
          workspace: event.workspace,
          feature: event.feature,
        })
        const pendingInGroup = fresh.pending.filter(entry => pendingGroupKey(entry) === key
          && entry.reason !== 'rate-limit'
          && entry.reason !== 'quiet-hours').length
        if (pendingInGroup >= config.coalesce.maxEvents) earlyFlush.add(key)
      }
    })

    let sends: NotificationBatchSendResult[] = []
    if (earlyFlush.size > 0) {
      const flushed = await flush(nowMs, quietHours, earlyFlush)
      sends = [...flushed.sent, ...flushed.digests]
    }
    return {
      event,
      outcome: sends.some(result => result.outcome === 'sent') ? 'sent' : 'buffered',
      sends,
      buffered,
    }
  }

  /**
   * Refill every stored bucket without sending anything. Bundled into the tick
   * so "the bucket refills on the Host tick" is observable even in a quiet
   * period; the write happens only when a token actually appeared.
   */
  async function refillStoredBuckets(nowMs: number): Promise<NotificationState> {
    const state = await deps.store.read()
    const refilled = new Map<string, NotificationBucket>()
    for (const [chatId, bucket] of Object.entries(state.bucket)) {
      const next = refillNotificationBucket(bucket, config.bucket, nowMs)
      if (next.tokens !== bucket.tokens || next.updatedAt !== bucket.updatedAt) {
        refilled.set(chatId, next)
      }
    }
    if (refilled.size === 0) return state
    await deps.store.run((fresh) => {
      for (const [chatId, bucket] of refilled) {
        if (fresh.bucket[chatId] !== undefined) fresh.bucket[chatId] = bucket
      }
    })
    for (const [chatId, bucket] of refilled) state.bucket[chatId] = bucket
    return state
  }

  /**
   * Send every pending entry whose window is due.
   *
   * Written decisions always leave as independent priority cards: each due
   * decision entry (whether an older Host queued it as `rate-limit`,
   * `coalesce-window` or `quiet-hours`) is sent as its own clickable card,
   * never spends a token and never joins a digest. Quiet hours still decide
   * when it may go out: a quiet entry waits for its `digestAt`, and a
   * rate-limit / window entry that comes due inside quiet hours waits for the
   * morning unless the chat's `allow` list explicitly lets it through.
   *
   * Delivery results and any residual non-decision entries spend at most the
   * chat's available tokens. Daytime and rate-limit delivery backlog leaves as
   * its own message; deliveries held by quiet hours leave at `digestAt` as one
   * plain-text delivery summary per chat (or the two-line message when only one
   * waited), one send and one token for the whole batch, and keep that batch
   * together when no token is available yet. Generic windowed entries keep the
   * coalesced / digest rules. When no token is available, those entries survive
   * with a new `dueAt` instead of being silently dropped.
   * @param nowMs - current epoch milliseconds.
   * @param forceGroups - group keys whose window must be treated as due now.
   */
  async function flush(
    nowMs: number,
    quietHours: NotificationQuietHoursConfig,
    forceGroups: ReadonlySet<string> = new Set(),
    recalculateQuietHours = false,
  ): Promise<{ sent: NotificationBatchSendResult[]; digests: NotificationBatchSendResult[] }> {
    const state = await deps.store.read()
    const due = state.pending.filter((entry) => {
      // Retired snapshots are never sent or folded, even if an early window
      // flush runs before the next tick has pruned the buffer.
      if (!isRetainedPendingEntry(entry)) return false
      // Recalculation after a quiet-hours save (notification-experience/05)
      // judges every entry that was held by the old setting, regardless of
      // the old `dueAt`: the per-chat branch below either sends it now (the
      // new setting already allows it) or moves `dueAt` to the new end (it is
      // still covered). Entries held by rate limiting keep their own due time.
      if (recalculateQuietHours && entry.reason === 'quiet-hours') return true
      // A written decision an older Host left queued as `rate-limit` (or in
      // the coalescing window) is no longer rate limited or windowed: release
      // it as an independent card on the next tick instead of waiting out a
      // bucket window the new rules no longer apply to it.
      if (isDecisionPendingEntry(entry) && entry.reason !== 'quiet-hours') return true
      // Quiet entries are due only by their own digest time; an early window
      // flush must never pull a night event into a daytime message.
      if (entry.reason !== 'rate-limit'
        && entry.reason !== 'quiet-hours'
        && forceGroups.has(pendingGroupKey(entry))) return true
      const dueAt = Date.parse(entry.dueAt)
      return Number.isFinite(dueAt) && dueAt <= nowMs
    })
    if (due.length === 0) return { sent: [], digests: [] }

    // Decision cards never touch the token bucket, so only chats with a
    // non-decision entry get a refilled bucket written back.
    const buckets = new Map<string, NotificationBucket>()
    for (const entry of due) {
      if (isDecisionPendingEntry(entry)) continue
      if (buckets.has(entry.chatId)) continue
      buckets.set(entry.chatId, refillNotificationBucket(state.bucket[entry.chatId], config.bucket, nowMs))
    }
    const removals = new Set<string>()
    const reschedules = new Map<string, { dueAt: number; reason?: PendingNotificationReason }>()
    const sent: NotificationBatchSendResult[] = []
    const digests: NotificationBatchSendResult[] = []

    const byChat = groupBy(due, entry => entry.chatId)
    for (const [chatId, entries] of byChat) {
      const assessment = assessQuietHours(quietHours, nowMs, chatId)
      const quietNow = assessment.quiet
      // Written decisions are independent clickable cards: one message per
      // card, no token spent and no rate-limit pending. This includes the
      // decisions an older Host left queued under the old rate-limit or digest
      // rules. Quiet hours and the allow list are unchanged.
      const decisionEntries = entries.filter(isDecisionPendingEntry)
      for (const entry of decisionEntries) {
        const event = eventOf(entry)
        if (event === undefined) {
          removals.add(pendingKey(entry))
          continue
        }
        if (quietNow) {
          // A decision already held for quiet hours always waits for the next
          // digest time. An old rate-limit / window entry that comes due
          // inside quiet hours may leave only when the chat explicitly allows
          // its kind now (the same rule as before).
          const allowedAtNight = entry.reason !== 'quiet-hours' && quietHoursLetsEventThrough(
            assessment.resolved.allow, entry.eventKind, entry.event?.deferred, entry.event?.lifecycle?.phase)
          if (!allowedAtNight) {
            reschedules.set(pendingKey(entry), {
              dueAt: assessment.digestAtMs,
              reason: 'quiet-hours',
            })
            continue
          }
        }
        const result = await deps.sender.sendMany([event], targetOf(entry), { mode: 'coalesced' })
        if (result.outcome === 'sent') {
          removals.add(pendingKey(entry))
          sent.push(result)
        } else if (result.outcome === 'suppressed') {
          // Unsubscribed or already sent: keeping it would retry forever.
          removals.add(pendingKey(entry))
        } else {
          reschedules.set(pendingKey(entry), { dueAt: nowMs + config.coalesce.windowMs })
        }
      }
      const bucket = buckets.get(chatId)
      if (bucket === undefined) continue
      // Quiet entries due at digestAt join the rate-limit overflow in the one
      // digest a chat may receive this tick. If the chat is quiet again (a
      // missed digest after a long Host stop), the quiet entries wait for the
      // next digest instead of leaking out at night.
      // A delivery result is never folded into a digest: it is handled
      // separately from every other kind. Several deliveries that were held by
      // quiet hours and become due in the same batch leave as one plain-text
      // delivery summary (notification-experience/04); a lone quiet-held
      // delivery keeps the two-line 03 message, and a delivery that was only
      // rate limited (or never waited at all) is never merged.
      const deliveryEntries = entries.filter(entry => entry.eventKind === 'run.completed')
      const otherEntries = entries.filter(entry => entry.eventKind !== 'run.completed'
        && !isDecisionPendingEntry(entry))
      const quietDeliveries = deliveryEntries.filter(entry => entry.reason === 'quiet-hours')
      let quietBatchHandled = false
      for (const entry of deliveryEntries) {
        if (entry.reason === 'quiet-hours') {
          // Every quiet-hours delivery due in this tick is one batch with the
          // other quiet-hours deliveries of the same chat, across features.
          // It is sent once, at the position of its first entry, and spends
          // exactly one token for the whole summary.
          if (quietBatchHandled) continue
          quietBatchHandled = true
          const events = eventsOf(quietDeliveries)
          if (events.length === 0) {
            for (const held of quietDeliveries) removals.add(pendingKey(held))
            continue
          }
          if (quietNow) {
            // The chat is still inside quiet hours (for example a saved
            // setting extended the window after these entries became due):
            // keep the whole batch for the next digest time, never leak it
            // during quiet hours.
            for (const held of quietDeliveries) {
              reschedules.set(pendingKey(held), {
                dueAt: assessment.digestAtMs,
                reason: 'quiet-hours',
              })
            }
            continue
          }
          if (bucket.tokens < 1) {
            // No token yet: keep the whole quiet batch together, still marked
            // `quiet-hours` so the retry after the next window is still one
            // delivery summary instead of falling apart into separate sends.
            for (const held of quietDeliveries) {
              reschedules.set(pendingKey(held), {
                dueAt: nowMs + config.coalesce.windowMs,
                reason: 'quiet-hours',
              })
            }
            continue
          }
          const result = await deps.sender.sendMany(events, targetOf(quietDeliveries[0]), {
            mode: events.length > 1 ? 'delivery-summary' : 'coalesced',
          })
          if (result.outcome === 'sent') {
            bucket.tokens -= 1
            for (const held of quietDeliveries) removals.add(pendingKey(held))
            sent.push(result)
          } else if (result.outcome === 'suppressed') {
            // Unsubscribed or every version already sent: keeping any entry of
            // the batch would retry forever.
            for (const held of quietDeliveries) removals.add(pendingKey(held))
          } else {
            // Transport or dedupe failure: keep every entry waiting together
            // with their quiet-hours origin and retry the same batch later.
            for (const held of quietDeliveries) {
              reschedules.set(pendingKey(held), { dueAt: nowMs + config.coalesce.windowMs })
            }
          }
          continue
        }
        const event = eventOf(entry)
        if (event === undefined) {
          removals.add(pendingKey(entry))
          continue
        }
        if (quietNow) {
          // A delivery that was already out of quiet hours (for example a
          // daytime rate-limit backlog) is held until the morning digest, but
          // keeps its non-quiet origin so it is not merged into that morning's
          // quiet-hours delivery summary.
          reschedules.set(pendingKey(entry), {
            dueAt: assessment.digestAtMs,
            reason: 'rate-limit',
          })
          continue
        }
        if (bucket.tokens < 1) {
          reschedules.set(pendingKey(entry), {
            dueAt: nowMs + config.coalesce.windowMs,
            reason: 'rate-limit',
          })
          continue
        }
        const result = await deps.sender.sendMany([event], targetOf(entry), { mode: 'coalesced' })
        if (result.outcome === 'sent') {
          bucket.tokens -= 1
          removals.add(pendingKey(entry))
          sent.push(result)
        } else if (result.outcome === 'suppressed') {
          // Unsubscribed or already sent: keeping it would retry forever.
          removals.add(pendingKey(entry))
        } else {
          reschedules.set(pendingKey(entry), { dueAt: nowMs + config.coalesce.windowMs })
        }
      }
      const rateLimitEntries = otherEntries.filter(entry => entry.reason === 'rate-limit')
      const allowedRateLimit = quietNow
        ? rateLimitEntries.filter(entry => quietHoursLetsEventThrough(
          assessment.resolved.allow, entry.eventKind, entry.event?.deferred, entry.event?.lifecycle?.phase))
        : rateLimitEntries
      const deferredRateLimit = quietNow
        ? rateLimitEntries.filter(entry => !quietHoursLetsEventThrough(
          assessment.resolved.allow, entry.eventKind, entry.event?.deferred, entry.event?.lifecycle?.phase))
        : []
      const digestEntries = otherEntries.filter(entry => allowedRateLimit.includes(entry)
        || (entry.reason === 'quiet-hours' && !quietNow))
      const deferredQuiet = otherEntries.filter(entry => entry.reason === 'quiet-hours' && quietNow)
      const windowEntries = otherEntries.filter(entry => entry.reason !== 'rate-limit'
        && entry.reason !== 'quiet-hours')
      const quietWindows = quietNow
        ? windowEntries.filter(entry => !quietHoursLetsEventThrough(
          assessment.resolved.allow, entry.eventKind, entry.event?.deferred, entry.event?.lifecycle?.phase))
        : []
      const sendableWindows = quietNow
        ? windowEntries.filter(entry => quietHoursLetsEventThrough(
          assessment.resolved.allow, entry.eventKind, entry.event?.deferred, entry.event?.lifecycle?.phase))
        : windowEntries
      for (const entry of deferredQuiet) {
        reschedules.set(pendingKey(entry), {
          dueAt: assessment.digestAtMs,
          reason: 'quiet-hours',
        })
      }
      for (const entry of quietWindows) {
        // A daytime window that came due after 22:00 becomes a quiet-hours
        // entry, so the night still emits exactly one digest.
        reschedules.set(pendingKey(entry), {
          dueAt: assessment.digestAtMs,
          reason: 'quiet-hours',
        })
      }
      for (const entry of deferredRateLimit) {
        // A rate-limit digest due at night keeps only the kinds the chat
        // allows now; the rest wait for the morning digest.
        reschedules.set(pendingKey(entry), {
          dueAt: assessment.digestAtMs,
          reason: 'quiet-hours',
        })
      }

      // Digest first: overflow that already waited one window should not be
      // starved by newly due feature groups competing for the same token.
      if (digestEntries.length > 0) {
        const events = eventsOf(digestEntries)
        if (events.length === 0) {
          for (const entry of digestEntries) removals.add(pendingKey(entry))
        } else if (bucket.tokens < 1) {
          for (const entry of digestEntries) {
            reschedules.set(pendingKey(entry), { dueAt: nowMs + config.coalesce.windowMs })
          }
        } else {
          const result = await deps.sender.sendMany(events, targetOf(digestEntries[0]), { mode: 'digest' })
          if (result.outcome === 'sent') {
            bucket.tokens -= 1
            for (const entry of digestEntries) removals.add(pendingKey(entry))
            digests.push(result)
          } else if (result.outcome === 'suppressed') {
            // Unsubscribed or already sent: keeping it would retry forever.
            for (const entry of digestEntries) removals.add(pendingKey(entry))
          } else {
            for (const entry of digestEntries) {
              reschedules.set(pendingKey(entry), { dueAt: nowMs + config.coalesce.windowMs })
            }
          }
        }
      }

      const groups = groupBy(sendableWindows, pendingGroupKey)
      const ordered = [...groups.values()].sort(comparePendingGroups)
      for (const group of ordered) {
        const events = eventsOf(group)
        if (events.length === 0) {
          for (const entry of group) removals.add(pendingKey(entry))
          continue
        }
        if (bucket.tokens < 1) {
          // The bucket is empty: keep the facts and fold them into the next
          // window's digest instead of sending one message per event.
          for (const entry of group) {
            reschedules.set(pendingKey(entry), {
              dueAt: nowMs + config.coalesce.windowMs,
              reason: 'rate-limit',
            })
          }
          continue
        }
        const result = await deps.sender.sendMany(events, targetOf(group[0]), { mode: 'coalesced' })
        if (result.outcome === 'sent') {
          bucket.tokens -= 1
          for (const entry of group) removals.add(pendingKey(entry))
          sent.push(result)
        } else if (result.outcome === 'suppressed') {
          for (const entry of group) removals.add(pendingKey(entry))
        } else {
          for (const entry of group) {
            reschedules.set(pendingKey(entry), { dueAt: nowMs + config.coalesce.windowMs })
          }
        }
      }
    }

    // Apply the pending/removal decisions to the freshest state: the sender's
    // markSent writes may have landed between the read above and this write.
    await deps.store.run((fresh) => {
      for (const [chatId, bucket] of buckets) fresh.bucket[chatId] = bucket
      fresh.pending = fresh.pending
        .filter(entry => !removals.has(pendingKey(entry)) && isRetainedPendingEntry(entry))
        .map((entry) => {
          const reschedule = reschedules.get(pendingKey(entry))
          if (reschedule === undefined) return entry
          return {
            ...entry,
            dueAt: new Date(reschedule.dueAt).toISOString(),
            ...(reschedule.reason === undefined ? {} : { reason: reschedule.reason }),
          }
        })
    })
    return { sent, digests }
  }

  const submit: NotificationPolicy['submit'] = async (event) => {
    assertEvent(event)
    return exclusive(async () => {
      const nowMs = now()
      try {
        // A submission is also a chance to clear old snapshots before an
        // early window flush could look at them.
        await pruneRetiredPending()
        const quietHours = await currentQuietHours()
        return await submitOne(event, nowMs, quietHours)
      } catch (error) {
        const reason = `the notification policy failed: ${errorText(error)}`
        warn(
          `superagent-workbench: the ${event.kind} notification for feature ${event.feature} was not `
            + `buffered or sent: ${reason}.`,
        )
        return { event, outcome: 'failed', sends: [], buffered: 0, reason }
      }
    })
  }

  const retractDeferred: NotificationPolicy['retractDeferred'] = async (input) => {
    return await exclusive(async () => {
      const keep = new Set(input.keep)
      const keepFindings = new Set(input.keepFindings ?? [])
      return await deps.store.run((state) => {
        const before = state.pending.length
        state.pending = state.pending.filter((entry) => {
          if (entry.workspace !== input.workspace || entry.feature !== input.feature) return true
          // Retired kinds (run.lifecycle / findings / run.orchestrator-failed)
          // and legacy ticket-shaped needs-human snapshots are dropped here
          // too, whatever the keep sets say.
          if (!isRetainedPendingEntry(entry)) return false
          if (entry.eventKind === 'run.needs-human'
            && entry.event?.deferred === true
            && !keep.has(entry.stateVersion)) return false
          if (isFindingsLifecycleEntry(entry) && !keepFindings.has(entry.stateVersion)) return false
          return true
        })
        return before - state.pending.length
      })
    })
  }

  const tick: NotificationPolicy['tick'] = async (input = {}) => {
    const nowMs = input.now ?? now()
    return exclusive(async () => {
      try {
        // Upgrade cleanup happens before anything can be sent: old-type
        // snapshots leave the queue silently and are never folded or retried.
        await pruneRetiredPending()
        // Read the saved setting before deciding anything, so the tick's
        // quiet-hours split and any digest it sends use the latest values.
        const quietHours = await currentQuietHours()
        const state = await refillStoredBuckets(nowMs)
        if (state.pending.length === 0) {
          // The common quiet tick: one read, no write, no second read.
          return {
            now: new Date(nowMs).toISOString(),
            sent: [],
            digests: [],
            pending: 0,
            buckets: tokenSnapshot(state.bucket),
          }
        }
        const flushed = await flush(nowMs, quietHours)
        const after = await deps.store.read()
        return {
          now: new Date(nowMs).toISOString(),
          sent: flushed.sent,
          digests: flushed.digests,
          pending: after.pending.length,
          buckets: tokenSnapshot(after.bucket),
        }
      } catch (error) {
        const reason = `the notification policy tick failed: ${errorText(error)}`
        warn(`superagent-workbench: ${reason}.`)
        return {
          now: new Date(nowMs).toISOString(),
          sent: [],
          digests: [],
          pending: 0,
          buckets: {},
          error: reason,
        }
      }
    })
  }

  const recalculate: NotificationPolicy['recalculate'] = async (input = {}) => {
    const nowMs = input.now ?? now()
    return exclusive(async () => {
      try {
        // A caller that changed Config's quiet hours (a new time zone, a new
        // allow / perChat override) hands the changed values to the running
        // instance here; nothing is written to the saved setting or profile.
        if (input.quietHours !== undefined) {
          configuredQuietHours = normalizeQuietHoursConfig({
            ...configuredQuietHours,
            ...input.quietHours,
          })
        }
        await pruneRetiredPending()
        // Read the setting the save command just wrote before judging a
        // single entry, so the recalculation uses the new window / end.
        const quietHours = await currentQuietHours()
        const state = await refillStoredBuckets(nowMs)
        if (state.pending.length === 0) {
          return {
            now: new Date(nowMs).toISOString(),
            sent: [],
            digests: [],
            pending: 0,
            buckets: tokenSnapshot(state.bucket),
          }
        }
        const flushed = await flush(nowMs, quietHours, new Set(), true)
        const after = await deps.store.read()
        return {
          now: new Date(nowMs).toISOString(),
          sent: flushed.sent,
          digests: flushed.digests,
          pending: after.pending.length,
          buckets: tokenSnapshot(after.bucket),
        }
      } catch (error) {
        const reason = `the notification policy recalculation failed: ${errorText(error)}`
        warn(`superagent-workbench: ${reason}.`)
        return {
          now: new Date(nowMs).toISOString(),
          sent: [],
          digests: [],
          pending: 0,
          buckets: {},
          error: reason,
        }
      }
    })
  }

  return {
    submit,
    async submitAll(events) {
      const results: NotificationPolicySubmitResult[] = []
      for (const event of events) results.push(await submit(event))
      return results
    },
    retractDeferred,
    tick,
    recalculate,
  }
}

function suppressedResult(event: NotifyEvent, reason: string): NotificationPolicySubmitResult {
  return { event, outcome: 'suppressed', sends: [], buffered: 0, reason }
}

function batchResultOfSingle(result: NotificationSendResult): NotificationBatchSendResult {
  return {
    chatId: result.chatId,
    ...(result.threadId === undefined ? {} : { threadId: result.threadId }),
    eventKinds: [result.eventKind],
    stateVersions: [result.stateVersion],
    outcome: result.outcome,
    ...(result.reason === undefined ? {} : { reason: result.reason }),
    ...(result.code === undefined ? {} : { code: result.code }),
  }
}

/**
 * Take one token from a bucket, refilling first.
 * @returns the possibly refilled bucket and whether a token was available.
 */
function takeToken(
  bucket: NotificationBucket | undefined,
  config: NotificationBucketConfig,
  nowMs: number,
): { bucket: NotificationBucket; taken: boolean } {
  const refilled = refillNotificationBucket(bucket, config, nowMs)
  if (refilled.tokens < 1) return { bucket: refilled, taken: false }
  return {
    bucket: { tokens: refilled.tokens - 1, updatedAt: refilled.updatedAt },
    taken: true,
  }
}

/**
 * Add one event to the durable pending buffer unless the same
 * `(chat, feature, kind, version)` is already there.
 * @returns whether a new entry was written.
 */
function addPending(
  state: { pending: PendingNotification[] },
  event: NotifyEvent,
  target: NotificationTarget,
  nowMs: number,
  reason: PendingNotificationReason,
  windowMs: number,
  dueAtMs?: number,
): boolean {
  const duplicate = state.pending.some(entry => entry.chatId === target.chatId
    && (entry.threadId ?? '') === (target.threadId ?? '')
    && entry.workspace === event.workspace
    && entry.feature === event.feature
    && entry.eventKind === event.kind
    && entry.stateVersion === event.stateVersion)
  if (duplicate) return false
  const dueAt = dueAtMs !== undefined && Number.isFinite(dueAtMs)
    ? dueAtMs
    : (reason === 'rate-limit'
      ? nowMs + windowMs
      : earliestDueAt(state, target, event, nowMs, windowMs))
  state.pending.push({
    chatId: target.chatId,
    ...(target.threadId === undefined ? {} : { threadId: target.threadId }),
    workspace: event.workspace,
    feature: event.feature,
    eventKind: event.kind,
    stateVersion: event.stateVersion,
    createdAt: new Date(nowMs).toISOString(),
    dueAt: new Date(dueAt).toISOString(),
    event,
    reason,
  })
  return true
}

/** Earliest due time already waiting for the same feature, or a fresh window. */
function earliestDueAt(
  state: { pending: PendingNotification[] },
  target: NotificationTarget,
  event: NotifyEvent,
  nowMs: number,
  windowMs: number,
): number {
  let earliest = nowMs + windowMs
  for (const entry of state.pending) {
    if (entry.chatId !== target.chatId) continue
    if ((entry.threadId ?? '') !== (target.threadId ?? '')) continue
    if (entry.workspace !== event.workspace || entry.feature !== event.feature) continue
    const dueAt = Date.parse(entry.dueAt)
    if (Number.isFinite(dueAt) && dueAt < earliest) earliest = dueAt
  }
  return earliest
}

/** Stable identity of one `(chat, thread, workspace, feature)` window. */
function pendingGroupKey(entry: {
  chatId: string
  threadId?: string
  workspace: string
  feature: string
}): string {
  return [entry.chatId, entry.threadId ?? '', entry.workspace, entry.feature].join('\u0000')
}

/** Stable identity of one pending entry, used across store read/write cycles. */
function pendingKey(entry: PendingNotification): string {
  return [
    pendingGroupKey(entry),
    entry.eventKind,
    entry.stateVersion,
    entry.createdAt,
  ].join('\u0000')
}

/**
 * Whether one pending entry is an overall-review findings interrupt snapshot.
 *
 * Only `run.lifecycle` in its `findings` phase is retractable this way; the
 * pure-progress milestones, generic stop / needs-decision interrupts and every
 * other event kind keep their existing pending semantics. The phase on the
 * captured event is authoritative; the stable version prefix is a fallback for
 * an older snapshot whose event payload is incomplete.
 */
function isFindingsLifecycleEntry(entry: PendingNotification): boolean {
  if (entry.eventKind !== 'run.lifecycle') return false
  return entry.event?.lifecycle?.phase === 'findings'
    || entry.stateVersion.startsWith('run-lifecycle:review:findings')
}

/**
 * Whether one stored pending snapshot is still a notification the policy may
 * send. Only a complete captured event of an active source qualifies; an old
 * or incomplete retired snapshot is dropped by upgrade cleanup.
 */
function isRetainedPendingEntry(entry: PendingNotification): boolean {
  const event = eventOf(entry)
  return event !== undefined && isActiveNotificationEvent(event)
}

/** Whether one pending snapshot is a written decision card (priority path). */
function isDecisionPendingEntry(entry: PendingNotification): boolean {
  const event = eventOf(entry)
  return event !== undefined && isDecisionCardEvent(event)
}

/** The captured event of one pending entry, when it is complete enough to render. */
function eventOf(entry: PendingNotification): NotifyEvent | undefined {
  const event = entry.event
  if (event === undefined) return undefined
  if (event.workspace !== entry.workspace
    || event.feature !== entry.feature
    || event.kind !== entry.eventKind
    || event.stateVersion !== entry.stateVersion) {
    return undefined
  }
  return event
}

function eventsOf(entries: readonly PendingNotification[]): NotifyEvent[] {
  const events: NotifyEvent[] = []
  for (const entry of entries) {
    const event = eventOf(entry)
    if (event !== undefined) events.push(event)
  }
  return events
}

function targetOf(entry: { chatId: string; threadId?: string }): NotificationTarget {
  return {
    chatId: entry.chatId,
    ...(entry.threadId === undefined ? {} : { threadId: entry.threadId }),
  }
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const groupKey = key(item)
    const group = groups.get(groupKey)
    if (group === undefined) groups.set(groupKey, [item])
    else group.push(item)
  }
  return groups
}

/** Order window groups by the earliest due entry, then by creation. */
function comparePendingGroups(left: readonly PendingNotification[], right: readonly PendingNotification[]): number {
  const leftDue = earliestDueInGroup(left)
  const rightDue = earliestDueInGroup(right)
  if (leftDue !== rightDue) return leftDue < rightDue ? -1 : 1
  return pendingKey(left[0]).localeCompare(pendingKey(right[0]))
}

function earliestDueInGroup(group: readonly PendingNotification[]): number {
  let earliest = Number.POSITIVE_INFINITY
  for (const entry of group) {
    const dueAt = Date.parse(entry.dueAt)
    if (Number.isFinite(dueAt) && dueAt < earliest) earliest = dueAt
  }
  return earliest
}

function tokenSnapshot(buckets: Record<string, NotificationBucket>): Record<string, number> {
  const tokens: Record<string, number> = {}
  for (const [chatId, bucket] of Object.entries(buckets)) tokens[chatId] = bucket.tokens
  return tokens
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback
}

function assertEvent(event: NotifyEvent): void {
  if (event === null || typeof event !== 'object') {
    throw new TypeError('superagent-workbench: the notification policy requires a notification event object.')
  }
  requireText(event.workspace, 'workspace')
  requireText(event.feature, 'feature')
  requireText(event.stateVersion, 'stateVersion')
  if (!(NOTIFY_EVENT_KINDS as readonly string[]).includes(event.kind)) {
    throw new TypeError(
      `superagent-workbench: unknown notification event kind ${JSON.stringify(event.kind)}. `
        + `Expected one of: ${NOTIFY_EVENT_KINDS.join(', ')}.`,
    )
  }
  if (!Array.isArray(event.tickets)) {
    throw new TypeError('superagent-workbench: a notification event must carry a tickets array.')
  }
  if (event.kind === 'run.lifecycle') {
    const phase = event.lifecycle?.phase
    if (typeof phase !== 'string' || phase.trim() === '') {
      throw new TypeError('superagent-workbench: a run.lifecycle event requires a non-empty lifecycle phase.')
    }
  }
}

function requireText(value: string, label: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') {
    throw new TypeError(`superagent-workbench: a notification event requires a non-empty ${label}.`)
  }
  return text
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
