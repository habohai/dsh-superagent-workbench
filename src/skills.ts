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
import { localizeHostText } from './host-i18n.js'

/** Skill id fixed by the product spec. */
export const WORKSPACE_INIT_SKILL_NAME = 'workspace-init'

/** Human-only orchestration skill fixed by the product spec. */
export const WORKSPACE_RUN_SKILL_NAME = 'workspace-run'

/** Human-only pre-spec requirement grill fixed by the product spec. */
export const WORKSPACE_GRILL_WITH_DOCS_SKILL_NAME = 'workspace-grill-with-docs'

/** Human-only spec synthesis workflow. */
export const WORKSPACE_TO_SPEC_SKILL_NAME = 'workspace-to-spec'

/** Human-only local ticket split workflow. */
export const WORKSPACE_TO_TICKETS_SKILL_NAME = 'workspace-to-tickets'

/** Human-only thin alias of `workspace-run`. */
export const WORKSPACE_IMPLEMENT_SPEC_SKILL_NAME = 'workspace-implement-spec'

/** Human-only bug feedback intake that writes a local bug Task ticket. */
export const WORKSPACE_REPORT_BUG_SKILL_NAME = 'workspace-report-bug'

/** Human-only batch authorization command for the Portfolio Controller. */
export const WORKSPACE_BATCH_SKILL_NAME = 'workspace-batch'

/**
 * Skill ids whose explicit human invocation authorizes the same one-shot
 * `superagent_run` loop. They share one authorization and consumption record.
 */
export const WORKSPACE_RUN_AUTHORIZATION_SKILL_NAMES = [
  WORKSPACE_RUN_SKILL_NAME,
  WORKSPACE_IMPLEMENT_SPEC_SKILL_NAME,
] as const

const DESCRIPTION = 'Initialize a Superagent Workbench Workspace with its fixed four-range choice. '
  + 'Call superagent_init to resolve the selected range (it asks the fixed question only when no range is stored), '
  + 'then execute only that range. Use for /workspace-init, the fixed panel initialization prompt, or after an Agent tool selection.'

const RUN_DESCRIPTION = 'Run one feature\'s Superagent Task graph after the human explicitly invokes /workspace-run or /workspace-implement-spec. '
  + 'Prepare the Task Packet inputs, then call superagent_run to let the Host schedule and integrate Workers.'

const GRILL_DESCRIPTION = 'Optional requirement grill before a spec, run only after the human explicitly invokes /workspace-grill-with-docs. '
  + 'Grill one feature with the human, reusing the global grilling and domain-modeling skills when available or an embedded fallback, '
  + 'write confirmed decisions into spec.md, and record execution-affecting decisions as human-confirmed Context records.'

const TO_SPEC_DESCRIPTION = 'Plugin-local spec workflow: after the human explicitly invokes /workspace-to-spec, synthesize one feature\'s .scratch/<feature>/spec.md from the current conversation, Workspace documents, and existing grill decisions. '
  + 'Do not interview again; preserve confirmed Decisions / Non-goals, Impact on existing docs, and Open questions, fill missing spec sections, and mark unknown content 待补. '
  + 'This workflow uses only local Workspace files, never an external issue tracker or Gitee work items.'

const TO_TICKETS_DESCRIPTION = 'Plugin-local ticket workflow: after the human explicitly invokes /workspace-to-tickets, read one feature\'s spec and existing tickets, show a proposed vertical-slice breakdown with Blocked by, delivery scope, and granularity, wait for explicit human confirmation, then write one local .scratch/<feature>/issues/NN-*.md Task ticket per ticket. '
  + 'This ticket workflow never calls Gitee APIs, creates Gitee work items or PRs, or uses an external issue tracker.'

const IMPLEMENT_SPEC_DESCRIPTION = 'Plugin-local implement workflow: after the human explicitly invokes /workspace-implement-spec, follow the same Superagent Task graph loop through superagent_run as /workspace-run. '
  + 'It is a thin alias sharing the same run state, lease, integration, and review, not a second orchestrator. '
  + 'This workflow uses only the local .scratch loop, never an external issue tracker or Gitee work items.'

const REPORT_BUG_DESCRIPTION = 'Plugin-local bug feedback intake: after the human explicitly invokes /workspace-report-bug, turn one reported bug into a local Task ticket in .scratch/<feature>/issues/ carrying Kind: bug and Regression of: <feature>/<NN>. '
  + 'Validate that the originating Task exists and its execution is done, or accept an explicit 无 only together with a recorded discovery source; show near-duplicate tickets without blocking creation. '
  + 'The ticket body records the phenomenon, reproduction steps, expected vs actual behavior, and the originating Task, and embeds the plugin\'s compact diagnosis protocol (reproduce -> locate layer -> root-cause hypothesis -> minimal verification -> fix scope). '
  + 'A new ticket is written with Status: ready-for-agent and an empty Blocked by so it enters the dispatchable frontier; nothing is written to docs/bugs. '
  + 'Creating a ticket never pushes anywhere; only when the human explicitly asks does push_issue create or update one Gitee/GitHub/GitLab issue from the local ticket and write External back into its head. '
  + 'It also imports one existing Gitee/GitHub/GitLab issue when the human asks: import_issue_preview reads only the first post by default and returns a content-bound approval token without writing, the main Session judges yes/no/needs-more-info with reasoning and concrete code or document references, and only an explicitly confirmed import_issue_apply creates a local Kind: bug ticket with External or records a wontfix decision; the same platform + owner/repo + number is never imported twice and the external issue is never modified.'

const BATCH_DESCRIPTION = 'Human command that authorizes, opens, inspects or revokes one batch of (workspace, feature) pairs for the one persistent Portfolio Controller Session. '
  + 'After the human explicitly invokes /workspace-batch in the controller Session, call superagent_portfolio batch_authorize with the listed pairs (or allReady: true for "all ready"); the Host writes the batch record and each item\'s state and 24 hour deadline. '
  + 'Then call batch_open with each pending item\'s Task Packet plan: the Host issues that item\'s own run grant (authorizedBy = the controller) and spawns its Run Orchestrator, refusing anything outside the batch. '
  + 'batch_status reads progress and folds terminal run results; a human /workspace-batch revoke moves only unstarted items to revoked, and expiry never affects a started run.'

interface WorkspaceSkillRegistration {
  readonly name: string
  readonly description: string
  readonly assetFile: string
  readonly modelInvocable: boolean
}

const FRONTMATTER_DELIMITER = '---'

/**
 * Remove a leading YAML frontmatter block from one skill asset.
 *
 * Runtime registration takes `name` and `description` from this module, so the
 * frontmatter exists only for standalone skill-file discovery. A file without a
 * complete leading `---` block is returned unchanged.
 * @param content - raw skill asset text.
 * @returns the asset body without a leading frontmatter block.
 */
export function stripSkillFrontmatter(content: string): string {
  const source = content.startsWith('\uFEFF') ? content.slice(1) : content
  const openingEnd = source.indexOf('\n')
  if (openingEnd < 0 || source.slice(0, openingEnd).replace(/\r$/, '') !== FRONTMATTER_DELIMITER) {
    return content
  }
  let lineStart = openingEnd + 1
  while (lineStart <= source.length) {
    const nextNewline = source.indexOf('\n', lineStart)
    const lineEnd = nextNewline < 0 ? source.length : nextNewline
    if (source.slice(lineStart, lineEnd).replace(/\r$/, '') === FRONTMATTER_DELIMITER) {
      return source.slice(nextNewline < 0 ? source.length : nextNewline + 1)
    }
    if (nextNewline < 0) break
    lineStart = nextNewline + 1
  }
  return content
}

function registerWorkspaceSkill(ctx: Context, registration: WorkspaceSkillRegistration): void {
  const path = fileURLToPath(new URL(`../assets/skills/${registration.assetFile}`, import.meta.url))
  ctx.skills.register({
    name: registration.name,
    description: localizeHostText(ctx, registration.description),
    source: 'runtime',
    provider: 'dsh-superagent-workbench',
    path,
    resourceBase: { kind: 'directory', path: dirname(path) },
    content: stripSkillFrontmatter(readFileSync(path, 'utf8')).trimEnd(),
    invocation: {
      modelInvocable: registration.modelInvocable,
      userInvocable: true,
    },
  })
}

/**
 * Register the packaged `workspace-init` skill for the plugin's lifetime.
 * @param ctx - real DSH Host context carrying the skill registry.
 */
export function registerWorkspaceInitSkill(ctx: Context): void {
  registerWorkspaceSkill(ctx, {
    name: WORKSPACE_INIT_SKILL_NAME,
    description: DESCRIPTION,
    assetFile: 'workspace-init.md',
    modelInvocable: true,
  })
}

/**
 * Register the packaged `workspace-run` skill for the plugin's lifetime. It is
 * human-invocable only: the model must never start the orchestration loop on
 * its own.
 * @param ctx - real DSH Host context carrying the skill registry.
 */
export function registerWorkspaceRunSkill(ctx: Context): void {
  registerWorkspaceSkill(ctx, {
    name: WORKSPACE_RUN_SKILL_NAME,
    description: RUN_DESCRIPTION,
    assetFile: 'workspace-run.md',
    modelInvocable: false,
  })
}

/**
 * Register the packaged `workspace-grill-with-docs` skill for the plugin's
 * lifetime. It is human-invocable only: the model must never start a
 * requirement grill on its own.
 * @param ctx - real DSH Host context carrying the skill registry.
 */
export function registerWorkspaceGrillWithDocsSkill(ctx: Context): void {
  registerWorkspaceSkill(ctx, {
    name: WORKSPACE_GRILL_WITH_DOCS_SKILL_NAME,
    description: GRILL_DESCRIPTION,
    assetFile: 'workspace-grill-with-docs.md',
    modelInvocable: false,
  })
}

/**
 * Register the packaged `workspace-to-spec` skill. It is human-invocable only
 * and synthesizes one feature's spec from existing material without an
 * interview.
 * @param ctx - real DSH Host context carrying the skill registry.
 */
export function registerWorkspaceToSpecSkill(ctx: Context): void {
  registerWorkspaceSkill(ctx, {
    name: WORKSPACE_TO_SPEC_SKILL_NAME,
    description: TO_SPEC_DESCRIPTION,
    assetFile: 'workspace-to-spec.md',
    modelInvocable: false,
  })
}

/**
 * Register the packaged `workspace-to-tickets` skill. It is human-invocable
 * only and writes local `.scratch` Task tickets after human confirmation.
 * @param ctx - real DSH Host context carrying the skill registry.
 */
export function registerWorkspaceToTicketsSkill(ctx: Context): void {
  registerWorkspaceSkill(ctx, {
    name: WORKSPACE_TO_TICKETS_SKILL_NAME,
    description: TO_TICKETS_DESCRIPTION,
    assetFile: 'workspace-to-tickets.md',
    modelInvocable: false,
  })
}

/**
 * Register the packaged `workspace-implement-spec` skill. It is
 * human-invocable only and is a thin alias of the same `workspace-run` loop.
 * @param ctx - real DSH Host context carrying the skill registry.
 */
export function registerWorkspaceImplementSpecSkill(ctx: Context): void {
  registerWorkspaceSkill(ctx, {
    name: WORKSPACE_IMPLEMENT_SPEC_SKILL_NAME,
    description: IMPLEMENT_SPEC_DESCRIPTION,
    assetFile: 'workspace-implement-spec.md',
    modelInvocable: false,
  })
}

/**
 * Register the packaged `workspace-report-bug` skill. It is human-invocable
 * only: the model and Workers must never create bug tickets on their own.
 * @param ctx - real DSH Host context carrying the skill registry.
 */
export function registerWorkspaceReportBugSkill(ctx: Context): void {
  registerWorkspaceSkill(ctx, {
    name: WORKSPACE_REPORT_BUG_SKILL_NAME,
    description: REPORT_BUG_DESCRIPTION,
    assetFile: 'workspace-report-bug.md',
    modelInvocable: false,
  })
}

/**
 * Register the packaged `workspace-batch` skill. It is human-invocable only:
 * the model and Workers must never authorize or revoke a batch on their own.
 * @param ctx - real DSH Host context carrying the skill registry.
 */
export function registerWorkspaceBatchSkill(ctx: Context): void {
  registerWorkspaceSkill(ctx, {
    name: WORKSPACE_BATCH_SKILL_NAME,
    description: BATCH_DESCRIPTION,
    assetFile: 'workspace-batch.md',
    modelInvocable: false,
  })
}
