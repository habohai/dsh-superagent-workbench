import z from '@deepseek-ai/schemastery'

/** Deployment-facing settings for the Superagent Workbench plugin. */
export interface Config {
  /** Formal Worker scheduling. */
  worker: {
    /** Maximum formal Workers active in one Workspace run. */
    maxConcurrent: number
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
  }).default({ maxConcurrent: 3 }),
  git: z.object({
    timeoutMs: z.natural().min(5_000).default(120_000),
    concurrency: z.natural().min(1).max(32).default(4),
  }).default({ timeoutMs: 120_000, concurrency: 4 }),
  run: z.object({
    heartbeatIntervalMs: z.natural().min(100).default(10_000),
    heartbeatTimeoutMs: z.natural().min(200).default(30_000),
  }).default({ heartbeatIntervalMs: 10_000, heartbeatTimeoutMs: 30_000 }),
})
