/**
 * Superagent Workbench Host entry.
 *
 * The foundation ticket deliberately exposes only a probe tool and skill so the
 * official bundle, schema, skill registration and real Host harness can be
 * exercised before product features are layered on top.
 */

import { readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type { Config } from './config.js'
import { Config as ConfigSchema } from './config.js'

export { Config } from './config.js'

/** Cordis plugin name. */
export const name = 'superagent-workbench'

/** Host services this bundle needs before it activates. */
export const inject = ['tools', 'skills'] as const

/**
 * Mount the plugin's model-facing tools and packaged skill contributions.
 * @param ctx - real DSH Host context.
 * @param config - validated plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  // The loader validates Config, but direct mounting must not silently accept a
  // hand-built invalid object and fall back to defaults.
  const effective = ConfigSchema(config)
  ctx.tools.register(defineTool({
    name: 'superagent_probe',
    description: 'Report that the Superagent Workbench plugin is loaded and its effective settings.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    execute: async () => (
      `Superagent Workbench ready; worker.maxConcurrent=${effective.worker.maxConcurrent}; `
      + `git.timeoutMs=${effective.git.timeoutMs}; git.concurrency=${effective.git.concurrency}`
    ),
  }))

  ctx.skills.register({
    name: 'superagent-probe',
    description: 'Internal probe skill used to verify Superagent Workbench skill registration.',
    source: 'runtime',
    provider: 'dsh-superagent-workbench',
    invocation: { modelInvocable: false, userInvocable: false },
    content: readFileSync(new URL('../assets/skills/superagent-probe.md', import.meta.url), 'utf8').trimEnd(),
  })
}
