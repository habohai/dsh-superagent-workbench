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
  /** Ownership heartbeat for a live `/workspace-run` activity lease. */
  run: {
    /** Milliseconds between run-state heartbeats written by the live run loop. */
    heartbeatIntervalMs: number
    /** Milliseconds without a heartbeat after which a lease is stale and reclaimable. */
    heartbeatTimeoutMs: number
  }
  /** Post-integration full verification from plugin Config, per repository slot. */
  verify: VerificationConfig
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
})
