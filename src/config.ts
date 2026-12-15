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
}

/**
 * Official schema for the plugin's configuration row.
 *
 * Defaults are also repeated in `cordis.patch.yml` for discoverability; the
 * schema is the validation authority and invalid values fail plugin load.
 */
export const Config: z<Config> = z.object({
  worker: z.object({
    maxConcurrent: z.natural().min(1).max(32).default(3),
  }).default({ maxConcurrent: 3 }),
  git: z.object({
    timeoutMs: z.natural().min(5_000).max(600_000).default(120_000),
    concurrency: z.natural().min(1).max(32).default(4),
  }).default({ timeoutMs: 120_000, concurrency: 4 }),
})
