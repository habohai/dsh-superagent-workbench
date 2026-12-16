/**
 * Runtime skill registration for the plugin's `workspace-init` flow.
 *
 * The skill is invocable by the user (`/workspace-init`) and by the model. The
 * fixed range questions themselves stay in plugin tools; this asset only
 * tells the Agent to call `superagent_init` and execute the returned range.
 */

import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-skill'

/** Skill id fixed by the product spec. */
export const WORKSPACE_INIT_SKILL_NAME = 'workspace-init'

/** Human-only orchestration skill fixed by the product spec. */
export const WORKSPACE_RUN_SKILL_NAME = 'workspace-run'

/** Human-only pre-spec requirement grill fixed by the product spec. */
export const WORKSPACE_GRILL_WITH_DOCS_SKILL_NAME = 'workspace-grill-with-docs'

const DESCRIPTION = 'Initialize a Superagent Workbench Workspace with its fixed four-range choice. '
  + 'Call superagent_init to resolve the selected range (it asks the fixed question only when no range is stored), '
  + 'then execute only that range. Use for /workspace-init, the fixed panel initialization prompt, or after an Agent tool selection.'

const RUN_DESCRIPTION = 'Run one feature\'s Superagent Task graph after the human explicitly invokes /workspace-run. '
  + 'Prepare the Task Packet inputs, then call superagent_run to let the Host schedule and integrate Workers.'

const GRILL_DESCRIPTION = 'Optional requirement grill before a spec, run only after the human explicitly invokes /workspace-grill-with-docs. '
  + 'Grill one feature with the human, reusing the global grilling and domain-modeling skills when available or an embedded fallback, '
  + 'write confirmed decisions into spec.md, and record execution-affecting decisions as human-confirmed Context records.'

/**
 * Register the packaged `workspace-init` skill for the plugin's lifetime.
 * @param ctx - real DSH Host context carrying the skill registry.
 */
export function registerWorkspaceInitSkill(ctx: Context): void {
  const path = fileURLToPath(new URL('../assets/skills/workspace-init.md', import.meta.url))
  ctx.skills.register({
    name: WORKSPACE_INIT_SKILL_NAME,
    description: DESCRIPTION,
    source: 'runtime',
    provider: 'dsh-superagent-workbench',
    path,
    resourceBase: { kind: 'directory', path: dirname(path) },
    content: readFileSync(path, 'utf8').trimEnd(),
    invocation: {
      modelInvocable: true,
      userInvocable: true,
    },
  })
}

/**
 * Register the packaged `workspace-run` skill for the plugin's lifetime. It is
 * human-invocable only: the model must never start the orchestration loop on
 * its own.
 * @param ctx - real DSH Host context carrying the skill registry.
 */
export function registerWorkspaceRunSkill(ctx: Context): void {
  const path = fileURLToPath(new URL('../assets/skills/workspace-run.md', import.meta.url))
  ctx.skills.register({
    name: WORKSPACE_RUN_SKILL_NAME,
    description: RUN_DESCRIPTION,
    source: 'runtime',
    provider: 'dsh-superagent-workbench',
    path,
    resourceBase: { kind: 'directory', path: dirname(path) },
    content: readFileSync(path, 'utf8').trimEnd(),
    invocation: {
      modelInvocable: false,
      userInvocable: true,
    },
  })
}

/**
 * Register the packaged `workspace-grill-with-docs` skill for the plugin's
 * lifetime. It is human-invocable only: the model must never start a
 * requirement grill on its own.
 * @param ctx - real DSH Host context carrying the skill registry.
 */
export function registerWorkspaceGrillWithDocsSkill(ctx: Context): void {
  const path = fileURLToPath(new URL('../assets/skills/workspace-grill-with-docs.md', import.meta.url))
  ctx.skills.register({
    name: WORKSPACE_GRILL_WITH_DOCS_SKILL_NAME,
    description: GRILL_DESCRIPTION,
    source: 'runtime',
    provider: 'dsh-superagent-workbench',
    path,
    resourceBase: { kind: 'directory', path: dirname(path) },
    content: readFileSync(path, 'utf8').trimEnd(),
    invocation: {
      modelInvocable: false,
      userInvocable: true,
    },
  })
}
