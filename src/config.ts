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

/**
 * Default wall-clock limit for one Worker dispatch, in milliseconds.
 *
 * A Worker that has not produced its final Report within this limit is
 * cancelled by the Host watchdog; its Task becomes `blocked` with a
 * `worker-timeout` reason and its run stops without re-dispatch. `0` in
 * `worker.timeoutMs` disables the watchdog and keeps the pre-watchdog
 * behaviour (wait for the Worker indefinitely).
 */
export const DEFAULT_WORKER_TIMEOUT_MS = 1_800_000

/** Default number of trailing verification-output lines kept on a queue request. */
export const DEFAULT_OUTPUT_TAIL_LINES = 20

/** Default coalescing window: one feature's events inside ten minutes become one message. */
export const DEFAULT_NOTIFY_COALESCE_WINDOW_MS = 600_000

/**
 * Default safety cap on one feature's pending buffer. Reaching it flushes the
 * window early; it is deliberately generous because the ten-minute window is
 * the normal trigger.
 */
export const DEFAULT_NOTIFY_COALESCE_MAX_EVENTS = 10

/** Default per-chat token bucket capacity: thirty messages per hour. */
export const DEFAULT_NOTIFY_BUCKET_CAPACITY = 30

/** Default token refill cadence: one token every two minutes (thirty per hour). */
export const DEFAULT_NOTIFY_BUCKET_REFILL_MS = 120_000

/** Default quiet-hours start, local time and inclusive. */
export const DEFAULT_NOTIFY_QUIET_HOURS_START = '22:00'

/** Default quiet-hours end, local time and exclusive; `start > end` spans midnight. */
export const DEFAULT_NOTIFY_QUIET_HOURS_END = '08:00'

/** Default moment the overnight digest goes out; the spec defaults it to `end`. */
export const DEFAULT_NOTIFY_QUIET_HOURS_DIGEST_AT = '08:00'

/** Default IANA time zone quiet hours are judged in. */
export const DEFAULT_NOTIFY_QUIET_HOURS_TIME_ZONE = 'Asia/Shanghai'

/** Accepted notification transport choices; `lark-cli` is the default. */
export const NOTIFY_LARK_CLI_TRANSPORTS = ['lark-cli', 'tool'] as const

/** One accepted notification transport choice. */
export type NotifyLarkCliTransport = (typeof NOTIFY_LARK_CLI_TRANSPORTS)[number]

/** Default notification transport: the official lark-cli over ctx.subprocess. */
export const DEFAULT_NOTIFY_LARK_CLI_TRANSPORT: NotifyLarkCliTransport = 'lark-cli'

/** Default lark-cli executable; a Dock-launched Host may need an absolute path. */
export const DEFAULT_NOTIFY_LARK_CLI_COMMAND = 'lark-cli'

/** Default lark-cli profile: empty adds no `--profile` flag. */
export const DEFAULT_NOTIFY_LARK_CLI_PROFILE = ''

/**
 * Default interactive-card callback switch (needs-human-notifications/06).
 *
 * Off by default: the persistent `lark-cli event consume card.action.trigger`
 * consumer only runs when the sending Feishu app has subscribed and published
 * the callback. While off, every needs-human notification keeps the 04
 * Markdown text with its 1/2/3 reply options.
 */
export const DEFAULT_NOTIFY_LARK_CLI_CARD_CALLBACKS = false

/**
 * Accepted spellings of `notify.quietHours.allow`: short labels and event kinds.
 *
 * `batch-advanced` / `batch.advanced` / `failed` / `run.failed` stay accepted so
 * an existing Config still validates after human-friendly-notifications/01
 * retired those event kinds. They name no sendable event any more, so they can
 * never let a message through: the retired kinds are gone, not switched off.
 *
 * The key and its values are unchanged by human-friendly-notifications/04: a
 * human can still opt one event kind back into night delivery, but the default
 * is an empty list so no kind — including needs-human — bypasses quiet hours.
 */
export const QUIET_HOURS_ALLOW_VALUES = [
  'needs-human',
  'run.needs-human',
  'completed',
  'run.completed',
  'lifecycle',
  'run.lifecycle',
  'batch-advanced',
  'batch.advanced',
  'failed',
  'run.failed',
] as const

/** One accepted `quietHours.allow` value. */
export type QuietHoursAllowValue = (typeof QUIET_HOURS_ALLOW_VALUES)[number]

/**
 * Default events still delivered immediately inside quiet hours: none.
 *
 * human-friendly-notifications/04 removed the old `needs-human` exception: a
 * night decision is not more urgent than being left alone until the morning
 * digest, and the spec says every notification kind obeys quiet hours. The
 * `allow` key stays available for a chat that explicitly wants an exception.
 */
export const DEFAULT_NOTIFY_QUIET_HOURS_ALLOW: readonly QuietHoursAllowValue[] = []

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
  /** Event kinds still delivered immediately inside the window; empty by default. */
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
 * Outbound notification transport settings (needs-human-notifications/05).
 *
 * `lark-cli` is the default and required path: the official CLI is called
 * through the Host's `ctx.subprocess` as an already logged-in bot, without
 * `habo-assistant`, a gateway tool or a Session binding. `tool` keeps the old
 * `feishu_send_to_chat` gateway transport as an explicit opt-in fallback.
 *
 * `chatAllowlist` is fail closed: an empty list, or a chat id that is not in
 * it, never invokes `lark-cli` and therefore sends nothing.
 */
export interface NotificationLarkCliConfig {
  /** `lark-cli` (default) or the explicit-opt-in `tool` fallback. */
  transport: NotifyLarkCliTransport
  /** Executable name or absolute path of lark-cli. */
  command: string
  /** Optional lark-cli profile; empty means no `--profile` flag. */
  profile: string
  /** Chat ids the bot may post to; empty means fail closed. */
  chatAllowlist: string[]
  /**
   * Run the persistent `lark-cli event consume card.action.trigger --as bot`
   * consumer and send `run.needs-human` as an interactive card with buttons.
   * Default false: the 04 Markdown text with 1/2/3 options is sent instead.
   * Requires the Feishu app to have subscribed and published
   * `card.action.trigger`; without that the consumer reports its error and the
   * sender automatically falls back to Markdown.
   */
  cardCallbacks: boolean
}

/**
 * Progress-notification policy settings.
 *
 * Ticket 03 owns the coalescing window and the token bucket; ticket 05 extends
 * the same section with `quietHours`. needs-human-notifications/05 adds the
 * `larkCli` transport block. Every value is Config-overridable so the defaults
 * below can be tuned without changing code.
 */
export interface NotifyConfig {
  coalesce: NotificationCoalesceConfig
  bucket: NotificationBucketConfig
  quietHours: NotificationQuietHoursConfig
}

/** The plugin's validated `Config.notify`: the schema always fills `larkCli`. */
export interface ConfiguredNotifyConfig extends NotifyConfig {
  larkCli: NotificationLarkCliConfig
}

/** Spec defaults for the lark-cli transport block. */
export const DEFAULT_NOTIFY_LARK_CLI_CONFIG: NotificationLarkCliConfig = {
  transport: DEFAULT_NOTIFY_LARK_CLI_TRANSPORT,
  command: DEFAULT_NOTIFY_LARK_CLI_COMMAND,
  profile: DEFAULT_NOTIFY_LARK_CLI_PROFILE,
  chatAllowlist: [],
  cardCallbacks: DEFAULT_NOTIFY_LARK_CLI_CARD_CALLBACKS,
}

/** Spec defaults for the notification policy (coalescing, bucket, quiet hours). */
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

/** Defaults for the plugin's full `Config.notify`: the policy plus the lark-cli transport. */
export const DEFAULT_NOTIFY_SETTINGS: ConfiguredNotifyConfig = {
  ...DEFAULT_NOTIFY_CONFIG,
  larkCli: DEFAULT_NOTIFY_LARK_CLI_CONFIG,
}

/**
 * rtk BASH_ENV hook settings (token-effectiveness/02).
 *
 * When enabled, apply writes the generated shell-function library under the
 * plugin data directory and points the Host process's `BASH_ENV` at it, so
 * every DSH bash child routes its rtk-supported commands through `rtk
 * rewrite`. Turning it off leaves the Host environment untouched.
 */
export interface RtkConfig {
  /** Install the rtk BASH_ENV hook on apply (default true). */
  enabled: boolean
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
    /**
     * Wall-clock limit for one Worker dispatch, in milliseconds.
     *
     * Counting starts when the Worker activation is published: a Worker that
     * has not produced its final Report by then is interrupted by the Host
     * watchdog, its Task is recorded `blocked` (summary names the elapsed
     * time, the last observed progress and `worker-timeout`) and its run
     * stops without automatically re-dispatching it. `0` disables the
     * watchdog and restores the previous wait-until-settled behaviour.
     */
    timeoutMs: number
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
  /** Progress-notification coalescing, rate limiting, quiet hours and transport (tickets 03/05). */
  notify: ConfiguredNotifyConfig
  /** rtk rewrite hook installed through the Host process's BASH_ENV. */
  rtk: RtkConfig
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
 * Outbound transport block: lark-cli by default, with an explicit `tool`
 * opt-in fallback. `chatAllowlist` defaults to an empty list and is fail
 * closed; a blank `command` falls back to the default executable name.
 */
const larkCliSchema = z.object({
  transport: z.union([...NOTIFY_LARK_CLI_TRANSPORTS]).default(DEFAULT_NOTIFY_LARK_CLI_TRANSPORT),
  command: z.string().default(DEFAULT_NOTIFY_LARK_CLI_COMMAND),
  profile: z.string().default(DEFAULT_NOTIFY_LARK_CLI_PROFILE),
  chatAllowlist: z.array(z.string()).default([]),
  cardCallbacks: z.boolean().default(DEFAULT_NOTIFY_LARK_CLI_CARD_CALLBACKS),
}).default(DEFAULT_NOTIFY_LARK_CLI_CONFIG)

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
    timeoutMs: z.natural().default(DEFAULT_WORKER_TIMEOUT_MS),
  }).default({
    maxConcurrent: 3,
    globalMaxConcurrent: 6,
    timeoutMs: DEFAULT_WORKER_TIMEOUT_MS,
  }),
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
    larkCli: larkCliSchema,
  }).default(DEFAULT_NOTIFY_SETTINGS),
  rtk: z.object({
    enabled: z.boolean().default(true),
  }).default({ enabled: true }),
})
