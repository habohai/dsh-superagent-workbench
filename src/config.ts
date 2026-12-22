import z from '@deepseek-ai/schemastery'

/** Allowed post-integration verification timings. */
export const VERIFY_TIMINGS = ['each', 'closeout'] as const

/** When the Host runs the configured full verification after integration. */
export type VerificationTiming = (typeof VERIFY_TIMINGS)[number]

/** One repository slot's verification command and timeout. */
export interface VerificationRepoConfig {
  /** Shell command run in the repository's requirement worktree. */
  command: string
  /** Per-command timeout in milliseconds. */
  timeoutMs: number
}

/** Plugin-level post-integration verification settings, keyed by repo slot. */
export interface VerificationConfig {
  /** `each` runs after every integration; `closeout` runs once after all integrations. */
  timing: VerificationTiming
  /** Repository slot to verification command and timeout. */
  repos: Record<string, VerificationRepoConfig>
}

/** Default per-command verification timeout in milliseconds. */
export const DEFAULT_VERIFY_TIMEOUT_MS = 600_000

/** Default number of trailing verification-output lines kept on a queue request. */
export const DEFAULT_OUTPUT_TAIL_LINES = 20

/** Default duration threshold for a `verify` queue request: 15 minutes. */
export const DEFAULT_QUEUE_STALL_VERIFY_MS = 900_000

/** Default duration threshold for an `integrate` queue request: 5 minutes. */
export const DEFAULT_QUEUE_STALL_INTEGRATE_MS = 300_000

/** Default duration threshold for a `worktree` queue request: 2 minutes. */
export const DEFAULT_QUEUE_STALL_WORKTREE_MS = 120_000

/** Default age at which a queue request's heartbeat is stale: 3 minutes. */
export const DEFAULT_QUEUE_STALL_HEARTBEAT_TIMEOUT_MS = 180_000

/** Default cadence of the stalled-queue watchdog scan. */
export const DEFAULT_QUEUE_STALL_CHECK_INTERVAL_MS = 30_000

/** Default cadence a live queue consumer refreshes the heartbeat while it runs. */
export const DEFAULT_QUEUE_STALL_HEARTBEAT_INTERVAL_MS = 30_000

/**
 * Stalled-request detection for the per-Workspace integration queue.
 *
 * A request is `stalled` (never `failed`) when it has been running longer than
 * its kind's duration threshold, or when its heartbeat has not been refreshed
 * within the heartbeat threshold. Both thresholds are Config-overridable so a
 * Workspace can tune them without a code change.
 */
export interface IntegrationQueueStallConfig {
  /** Maximum wall-clock duration of a `verify` request before it is stalled. */
  verifyTimeoutMs: number
  /** Maximum wall-clock duration of an `integrate` request before it is stalled. */
  integrateTimeoutMs: number
  /** Maximum wall-clock duration of a `worktree` request before it is stalled. */
  worktreeTimeoutMs: number
  /** Maximum time since the last heartbeat before any running request is stalled. */
  heartbeatTimeoutMs: number
  /** How often the Host watchdog scans running requests. */
  checkIntervalMs: number
  /** How often a live consumer refreshes a running request's heartbeat. */
  heartbeatIntervalMs: number
}

/** Ticket defaults for stalled-request detection. */
export const DEFAULT_INTEGRATION_QUEUE_STALL_CONFIG: IntegrationQueueStallConfig = {
  verifyTimeoutMs: DEFAULT_QUEUE_STALL_VERIFY_MS,
  integrateTimeoutMs: DEFAULT_QUEUE_STALL_INTEGRATE_MS,
  worktreeTimeoutMs: DEFAULT_QUEUE_STALL_WORKTREE_MS,
  heartbeatTimeoutMs: DEFAULT_QUEUE_STALL_HEARTBEAT_TIMEOUT_MS,
  checkIntervalMs: DEFAULT_QUEUE_STALL_CHECK_INTERVAL_MS,
  heartbeatIntervalMs: DEFAULT_QUEUE_STALL_HEARTBEAT_INTERVAL_MS,
}

/** Default coalescing window: one feature's events inside ten minutes become one message. */
export const DEFAULT_NOTIFY_COALESCE_WINDOW_MS = 600_000

/**
 * Default safety cap on one feature's pending buffer. Reaching it flushes the
 * window early; it is deliberately generous because the ten-minute window is
 * the normal trigger.
 */
export const DEFAULT_NOTIFY_COALESCE_MAX_EVENTS = 10

/** Default per-chat token bucket capacity: six messages per hour. */
export const DEFAULT_NOTIFY_BUCKET_CAPACITY = 6

/** Default token refill cadence: one token every ten minutes (six per hour). */
export const DEFAULT_NOTIFY_BUCKET_REFILL_MS = 600_000

/** Default quiet-hours start, local time and inclusive. */
export const DEFAULT_NOTIFY_QUIET_HOURS_START = '22:00'

/** Default quiet-hours end, local time and exclusive; `start > end` spans midnight. */
export const DEFAULT_NOTIFY_QUIET_HOURS_END = '08:00'

/** Default moment the overnight digest goes out; the spec defaults it to `end`. */
export const DEFAULT_NOTIFY_QUIET_HOURS_DIGEST_AT = '08:00'

/** Default IANA time zone quiet hours are judged in. */
export const DEFAULT_NOTIFY_QUIET_HOURS_TIME_ZONE = 'Asia/Shanghai'

/** Accepted spellings of `notify.quietHours.allow`: short labels and event kinds. */
export const QUIET_HOURS_ALLOW_VALUES = [
  'needs-human',
  'run.needs-human',
  'completed',
  'run.completed',
  'batch-advanced',
  'batch.advanced',
  'failed',
  'run.failed',
] as const

/** One accepted `quietHours.allow` value. */
export type QuietHoursAllowValue = (typeof QUIET_HOURS_ALLOW_VALUES)[number]

/** Default events still delivered immediately inside quiet hours: a person is waiting. */
export const DEFAULT_NOTIFY_QUIET_HOURS_ALLOW: readonly QuietHoursAllowValue[] = ['needs-human']

/** Coalescing-window settings (progress-notify/03). */
export interface NotificationCoalesceConfig {
  /** Milliseconds one feature's first buffered event waits before it is sent. */
  windowMs: number
  /** Pending events for one feature that flush the window early. */
  maxEvents: number
}

/** Per-chat token-bucket settings (progress-notify/03). */
export interface NotificationBucketConfig {
  /** Messages one chat may send before overflow is folded. */
  capacity: number
  /** Milliseconds between two refilled tokens. */
  refillMs: number
}

/**
 * Per-chat quiet-hours override (progress-notify/05).
 *
 * Only the window and the allow list are overridable per chat, as the spec
 * requires (for example an on-call group that even suppresses needs-human).
 * Every omitted field inherits the global `notify.quietHours` value.
 */
export interface NotificationQuietHoursChatConfig {
  /** `false` makes this one chat use the daytime rules. */
  enabled?: boolean
  /** Local start time, inclusive; defaults to the global start. */
  start?: string
  /** Local end time, exclusive; defaults to the global end. */
  end?: string
  /** Events still delivered immediately to this chat; defaults to the global allow list. */
  allow?: QuietHoursAllowValue[]
}

/**
 * Quiet-hours settings (progress-notify/05).
 *
 * The window is judged in `timeZone` local time. `start` is inclusive and
 * `end` is exclusive; `start > end` covers midnight (22:00–08:00). Events not
 * listed in `allow` wait in `pending` and leave as exactly one digest at
 * `digestAt`, which defaults to `end`.
 */
export interface NotificationQuietHoursConfig {
  /** Master switch; `false` makes every chat use the daytime rules. */
  enabled: boolean
  /** Local start time (`HH:MM`), inclusive. */
  start: string
  /** Local end time (`HH:MM`), exclusive. */
  end: string
  /** Event kinds still delivered immediately inside the window. */
  allow: QuietHoursAllowValue[]
  /**
   * Local time the overnight digest is sent. Omitted means `end`: the policy
   * normalizer fills it from the (possibly overridden) end of the window.
   */
  digestAt?: string
  /** IANA time zone the clock is read in. */
  timeZone: string
  /** Optional per-`chatId` overrides of the window and allow list. */
  perChat: Record<string, NotificationQuietHoursChatConfig>
}

/**
 * Progress-notification policy settings.
 *
 * Ticket 03 owns the coalescing window and the token bucket; ticket 05 extends
 * the same section with `quietHours`. Every value is Config-overridable so the
 * defaults below can be tuned without changing code.
 */
export interface NotifyConfig {
  coalesce: NotificationCoalesceConfig
  bucket: NotificationBucketConfig
  quietHours: NotificationQuietHoursConfig
}

/** Spec defaults for the notification policy. */
export const DEFAULT_NOTIFY_CONFIG: NotifyConfig = {
  coalesce: {
    windowMs: DEFAULT_NOTIFY_COALESCE_WINDOW_MS,
    maxEvents: DEFAULT_NOTIFY_COALESCE_MAX_EVENTS,
  },
  bucket: {
    capacity: DEFAULT_NOTIFY_BUCKET_CAPACITY,
    refillMs: DEFAULT_NOTIFY_BUCKET_REFILL_MS,
  },
  quietHours: {
    enabled: true,
    start: DEFAULT_NOTIFY_QUIET_HOURS_START,
    end: DEFAULT_NOTIFY_QUIET_HOURS_END,
    allow: [...DEFAULT_NOTIFY_QUIET_HOURS_ALLOW],
    digestAt: DEFAULT_NOTIFY_QUIET_HOURS_DIGEST_AT,
    timeZone: DEFAULT_NOTIFY_QUIET_HOURS_TIME_ZONE,
    perChat: {},
  },
}

/** Deployment-facing settings for the Superagent Workbench plugin. */
export interface Config {
  /** Formal Worker scheduling. */
  worker: {
    /** Maximum formal Workers active in one Workspace run. */
    maxConcurrent: number
    /**
     * Maximum formal Workers active across all runs in this Host (and a
     * direct Worker dispatch). Over the cap a dispatch queues with a readable
     * wait reason instead of failing.
     */
    globalMaxConcurrent: number
  }
  /** Git process limits shared by the plugin's local Git operations. */
  git: {
    /** Per-command timeout in milliseconds. */
    timeoutMs: number
    /** Maximum concurrent Git processes. */
    concurrency: number
  }
  /** Ownership heartbeat for a live run activity lease. */
  run: {
    /** Milliseconds between run-state heartbeats written by the live run loop. */
    heartbeatIntervalMs: number
    /** Milliseconds without a heartbeat after which a lease is stale and reclaimable. */
    heartbeatTimeoutMs: number
    /**
     * Trailing verification-output lines kept on a running integration queue
     * request (`outputTail`). The tail is bounded so the queue file never grows
     * with the command's whole output.
     */
    outputTailLines: number
  }
  /** Post-integration full verification from plugin Config, per repository slot. */
  verify: VerificationConfig
  /** Stalled-request detection for the serial integration queue. */
  integrationQueue: {
    stall: IntegrationQueueStallConfig
  }
  /** Progress-notification coalescing, rate limiting and quiet hours (tickets 03/05). */
  notify: NotifyConfig
}

/** `HH:MM` in 24-hour local time. */
const clockTimeSchema = z.string().pattern(/^(?:[01]?\d|2[0-3]):[0-5]\d$/u)

/** `quietHours.allow` accepts short labels and full event-kind spellings. */
const quietHoursAllowSchema = z.array(z.union([...QUIET_HOURS_ALLOW_VALUES]))

/** IANA-shaped time-zone name; the runtime additionally verifies it with `Intl`. */
const timeZoneSchema = z.string().pattern(/^[A-Za-z][A-Za-z0-9_+\-]*(?:\/[A-Za-z0-9_+\-]+)*$/u)

/**
 * One chat's quiet-hours override; omitted fields inherit the global values.
 *
 * An array schema defaults to `[]`, which would mean "suppress everything"
 * when the field is simply absent. Wrapping it in a union with `undefined`
 * keeps an omitted `allow` absent (so the global list is inherited) while an
 * explicit list, including `[]`, is still validated.
 */
const quietHoursChatSchema = z.object({
  enabled: z.boolean(),
  start: clockTimeSchema,
  end: clockTimeSchema,
  allow: z.union([z.const(undefined), quietHoursAllowSchema]),
})

/** Quiet-hours block with the spec defaults (22:00–08:00 Asia/Shanghai). */
const quietHoursSchema = z.object({
  enabled: z.boolean().default(true),
  start: clockTimeSchema.default(DEFAULT_NOTIFY_QUIET_HOURS_START),
  end: clockTimeSchema.default(DEFAULT_NOTIFY_QUIET_HOURS_END),
  allow: quietHoursAllowSchema.default([...DEFAULT_NOTIFY_QUIET_HOURS_ALLOW]),
  // No static default: the spec ties `digestAt` to `end`, so the policy
  // normalizer derives it after this schema has filled the end value.
  digestAt: clockTimeSchema,
  timeZone: timeZoneSchema.default(DEFAULT_NOTIFY_QUIET_HOURS_TIME_ZONE),
  perChat: z.dict(quietHoursChatSchema).default({}),
}).default(DEFAULT_NOTIFY_CONFIG.quietHours)

/**
 * Official schema for the plugin's configuration row.
 *
 * Defaults are also repeated in `cordis.patch.yml` for discoverability; the
 * schema is the validation authority and invalid values fail plugin load.
 */
export const Config: z<Config> = z.object({
  worker: z.object({
    maxConcurrent: z.natural().min(1).default(3),
    globalMaxConcurrent: z.natural().min(1).default(6),
  }).default({ maxConcurrent: 3, globalMaxConcurrent: 6 }),
  git: z.object({
    timeoutMs: z.natural().min(5_000).default(120_000),
    concurrency: z.natural().min(1).max(32).default(4),
  }).default({ timeoutMs: 120_000, concurrency: 4 }),
  run: z.object({
    heartbeatIntervalMs: z.natural().min(100).default(10_000),
    heartbeatTimeoutMs: z.natural().min(200).default(30_000),
    outputTailLines: z.natural().min(1).max(200).default(DEFAULT_OUTPUT_TAIL_LINES),
  }).default({
    heartbeatIntervalMs: 10_000,
    heartbeatTimeoutMs: 30_000,
    outputTailLines: DEFAULT_OUTPUT_TAIL_LINES,
  }),
  verify: z.object({
    timing: z.union([...VERIFY_TIMINGS]).default('each'),
    repos: z.dict(z.object({
      command: z.string().default(''),
      timeoutMs: z.natural().min(1).default(DEFAULT_VERIFY_TIMEOUT_MS),
    })).default({}),
  }).default({ timing: 'each', repos: {} }),
  integrationQueue: z.object({
    stall: z.object({
      verifyTimeoutMs: z.natural().min(1_000).default(DEFAULT_QUEUE_STALL_VERIFY_MS),
      integrateTimeoutMs: z.natural().min(1_000).default(DEFAULT_QUEUE_STALL_INTEGRATE_MS),
      worktreeTimeoutMs: z.natural().min(1_000).default(DEFAULT_QUEUE_STALL_WORKTREE_MS),
      heartbeatTimeoutMs: z.natural().min(1_000).default(DEFAULT_QUEUE_STALL_HEARTBEAT_TIMEOUT_MS),
      checkIntervalMs: z.natural().min(100).default(DEFAULT_QUEUE_STALL_CHECK_INTERVAL_MS),
      heartbeatIntervalMs: z.natural().min(100).default(DEFAULT_QUEUE_STALL_HEARTBEAT_INTERVAL_MS),
    }).default(DEFAULT_INTEGRATION_QUEUE_STALL_CONFIG),
  }).default({ stall: DEFAULT_INTEGRATION_QUEUE_STALL_CONFIG }),
  notify: z.object({
    coalesce: z.object({
      windowMs: z.natural().min(1_000).default(DEFAULT_NOTIFY_COALESCE_WINDOW_MS),
      maxEvents: z.natural().min(1).default(DEFAULT_NOTIFY_COALESCE_MAX_EVENTS),
    }).default({
      windowMs: DEFAULT_NOTIFY_COALESCE_WINDOW_MS,
      maxEvents: DEFAULT_NOTIFY_COALESCE_MAX_EVENTS,
    }),
    bucket: z.object({
      capacity: z.natural().min(1).default(DEFAULT_NOTIFY_BUCKET_CAPACITY),
      refillMs: z.natural().min(1_000).default(DEFAULT_NOTIFY_BUCKET_REFILL_MS),
    }).default({
      capacity: DEFAULT_NOTIFY_BUCKET_CAPACITY,
      refillMs: DEFAULT_NOTIFY_BUCKET_REFILL_MS,
    }),
    quietHours: quietHoursSchema,
  }).default(DEFAULT_NOTIFY_CONFIG),
})
