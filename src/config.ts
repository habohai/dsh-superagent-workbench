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
 * Progress-notification policy settings.
 *
 * Ticket 03 owns the coalescing window and the token bucket; ticket 05 extends
 * the same section with `quietHours`. Every value is Config-overridable so the
 * defaults below can be tuned without changing code.
 */
export interface NotifyConfig {
  coalesce: NotificationCoalesceConfig
  bucket: NotificationBucketConfig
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
  }
  /** Post-integration full verification from plugin Config, per repository slot. */
  verify: VerificationConfig
  /** Progress-notification coalescing and rate limiting (ticket 05 adds quiet hours). */
  notify: NotifyConfig
}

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
  }).default({ heartbeatIntervalMs: 10_000, heartbeatTimeoutMs: 30_000 }),
  verify: z.object({
    timing: z.union([...VERIFY_TIMINGS]).default('each'),
    repos: z.dict(z.object({
      command: z.string().default(''),
      timeoutMs: z.natural().min(1).default(DEFAULT_VERIFY_TIMEOUT_MS),
    })).default({}),
  }).default({ timing: 'each', repos: {} }),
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
  }).default(DEFAULT_NOTIFY_CONFIG),
})
