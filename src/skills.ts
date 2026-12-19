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

/** Chinese text for the workspace-init skill description. */
export const WORKSPACE_INIT_SKILL_DESCRIPTION_ZH = "使用固定的四范围选择初始化 Superagent 工作台的 Workspace。调用 superagent_init 解析所选范围（仅当没有存储任何范围时才询问固定问题），然后只执行该范围。用于 /workspace-init、固定的面板初始化提示，或在 Agent 选择工具之后。"

const RUN_DESCRIPTION = 'Reference for one feature\'s Superagent Task graph and the Host run loop that only the Portfolio Controller may authorize. '
  + 'A planning Session cannot issue a run grant or call superagent_worker; it keeps definition and observation authority. '
  + 'The delegated orchestrator runs the Host loop.'

/** Chinese text for workspace-run skill description. */
export const WORKSPACE_RUN_SKILL_DESCRIPTION_ZH = "一个 feature 的 Superagent Task 图与 Host run 循环的参考契约：run 授权只来自总控 Session。规划会话不能签发 run grant，也不能调用 superagent_worker，只保留定义与观察权；Host 循环由总控派生的编排者运行。"

const GRILL_DESCRIPTION = 'Optional requirement grill before a spec, run only after the human explicitly invokes /workspace-grill-with-docs. '
  + 'Grill one feature with the human, reusing the global grilling and domain-modeling skills when available or an embedded fallback, '
  + 'write confirmed decisions into spec.md, and record execution-affecting decisions as human-confirmed Context records.'

/** Chinese text for workspace-grill-with-docs skill description. */
export const WORKSPACE_GRILL_WITH_DOCS_SKILL_DESCRIPTION_ZH = "在 spec 之前可选的需求 Grill，仅在人类显式调用 /workspace-grill-with-docs 后运行。与人类一起 Grill 一个 feature，可用时复用全局的 grilling 和 domain-modeling skill，否则使用内置回退；将已确认的决策写入 spec.md，并将影响执行的决策记录为人工确认的 Context 记录。"

const TO_SPEC_DESCRIPTION = 'Plugin-local spec workflow: after the human explicitly invokes /workspace-to-spec, synthesize one feature\'s .scratch/<feature>/spec.md from the current conversation, Workspace documents, and existing grill decisions. '
  + 'Do not interview again; preserve confirmed Decisions / Non-goals, Impact on existing docs, and Open questions, fill missing spec sections, and mark unknown content 待补. '
  + 'Then draft the feature\'s short .scratch/<feature>/AGENTS.md (about 2KB or less) from the existing spec and tickets only: one-line goal, confirmed decisions and non-goals, key paths, current state, and verification requirement, with 待补 for anything unsupported. '
  + 'Never overwrite an existing AGENTS.md automatically; regenerating needs explicit human confirmation. When there is no spec, summarize the existing tickets instead. '
  + 'This workflow uses only local Workspace files, never an external issue tracker or Gitee work items.'

/** Chinese text for workspace-to-spec skill description. */
export const WORKSPACE_TO_SPEC_SKILL_DESCRIPTION_ZH = "插件本地的 spec 工作流：在人类显式调用 /workspace-to-spec 后，根据当前对话、Workspace 文档和已有 grill 决定整理一个 feature 的 .scratch/<feature>/spec.md。不重新访谈；保留已确认的「决策 / 非目标」「对既有文档的影响」和「未决问题」，补全缺失的 spec 章节，未知内容标 待补。补全 spec 后再从现有 spec 与票生成该 feature 的短 .scratch/<feature>/AGENTS.md 初稿（约 ≤2KB：目标一句、已确认决策/非目标、关键路径、当前状态、验证要求；无依据写 待补）；已存在的文件绝不自动覆盖，重生成需人类显式确认；没有 spec 的 feature 从现有票摘要生成。只使用本地 Workspace 文件，绝不使用外部 issue tracker 或 Gitee 工作项。"

const TO_TICKETS_DESCRIPTION = 'Plugin-local ticket workflow: after the human explicitly invokes /workspace-to-tickets, read one feature\'s spec and existing tickets, show a proposed vertical-slice breakdown with Blocked by, delivery scope, and granularity, wait for explicit human confirmation, then write one local .scratch/<feature>/issues/NN-*.md Task ticket per ticket. '
  + 'This ticket workflow never calls Gitee APIs, creates Gitee work items or PRs, or uses an external issue tracker.'

/** Chinese text for workspace-to-tickets skill description. */
export const WORKSPACE_TO_TICKETS_SKILL_DESCRIPTION_ZH = "插件本地的拆票工作流：在人类显式调用 /workspace-to-tickets 后，读取一个 feature 的 spec 和现有 tickets，展示包含 Blocked by、交付范围和粒度的垂直切片拆票方案，等待人类明确确认，然后为每张票写一个本地 .scratch/<feature>/issues/NN-*.md Task 票。绝不调用 Gitee API、创建 Gitee 工作项或 PR，也不使用外部 issue tracker。"

const IMPLEMENT_SPEC_DESCRIPTION = 'Plugin-local reference for the thin workspace-implement-spec alias of workspace-run. '
  + 'It describes the same Host superagent_run loop, state, lease, integration, and review, not a second orchestrator. '
  + 'Only the Portfolio Controller may authorize a run; a planning Session call is refused. '
  + 'This workflow uses only the local .scratch loop, never an external issue tracker or Gitee work items.'

/** Chinese text for workspace-implement-spec skill description. */
export const WORKSPACE_IMPLEMENT_SPEC_SKILL_DESCRIPTION_ZH = "插件本地的 workspace-run 薄别名 workspace-implement-spec 的参考：与 workspace-run 描述同一个 Host superagent_run 循环、状态、租约、集成与 review，不是第二套 orchestrator。run 授权只来自总控 Session；规划会话调用会被拒绝。只使用本地 .scratch 工作流，绝不使用外部 issue tracker 或 Gitee 工作项。"

const REPORT_BUG_DESCRIPTION = 'Plugin-local bug feedback intake: after the human explicitly invokes /workspace-report-bug, turn one reported bug into a local Task ticket in .scratch/<feature>/issues/ carrying Kind: bug and Regression of: <feature>/<NN>. '
  + 'Validate that the originating Task exists and its execution is done, or accept an explicit 无 only together with a recorded discovery source; show near-duplicate tickets without blocking creation. '
  + 'The ticket body records the phenomenon, reproduction steps, expected vs actual behavior, and the originating Task, and embeds the plugin\'s compact diagnosis protocol (reproduce -> locate layer -> root-cause hypothesis -> minimal verification -> fix scope). '
  + 'A new ticket is written with Status: ready-for-agent and an empty Blocked by so it enters the dispatchable frontier; nothing is written to docs/bugs. '
  + 'Creating a ticket never pushes anywhere; only when the human explicitly asks does push_issue create or update one Gitee/GitHub/GitLab issue from the local ticket and write External back into its head. '
  + 'It also imports one existing Gitee/GitHub/GitLab issue when the human asks: import_issue_preview reads only the first post by default and returns a content-bound approval token without writing, the planning Session judges yes/no/needs-more-info with reasoning and concrete code or document references, and only an explicitly confirmed import_issue_apply creates a local Kind: bug ticket with External or records a wontfix decision; the same platform + owner/repo + number is never imported twice and the external issue is never modified.'

/** Chinese text for workspace-report-bug skill description. */
export const WORKSPACE_REPORT_BUG_SKILL_DESCRIPTION_ZH = "插件本地的 bug 反馈入口：在人类显式调用 /workspace-report-bug 后，把一个已报告的 bug 变成 .scratch/<feature>/issues/ 下的本地 Task 票，票头带 Kind: bug 与 Regression of: <feature>/<NN>。校验原 Task 存在且执行状态为 done，或仅在记录发现来源时接受显式的 无；列出相近票但不阻断建票。票内记录现象、复现步骤、期望与实际行为以及原 Task，并内置插件自己的精简诊断协议（复现 -> 定位层级 -> 根因假设 -> 最小验证 -> 定修复范围）。新票以 Status: ready-for-agent 和空 Blocked by 写入，直接进入可派发前沿；不写 docs/bugs。建票绝不推送；仅当人类显式要求时，push_issue 才从本地票创建或更新一个 Gitee/GitHub/GitLab issue，并把 External 回写票头。 人类要求时也可导入一个已有的 Gitee/GitHub/GitLab issue：import_issue_preview 默认只读首帖并返回内容绑定的 approval token，不写任何文件；规划会话给出 yes/no/needs-more-info 预判及理由与具体代码/文档位置；只有人显式确认后的 import_issue_apply 才创建带 External 的本地 Kind: bug 票或记录 wontfix；同一 platform + owner/repo + number 不重复导入，外部 issue 永不被修改。"

const BATCH_DESCRIPTION = 'Human command that authorizes, opens, inspects or revokes one batch of (workspace, feature) pairs for the one persistent Portfolio Controller Session. '
  + 'After the human explicitly invokes /workspace-batch in the controller Session, call superagent_portfolio batch_authorize with the listed pairs (or allReady: true for "all ready"); the Host writes the batch record and each item\'s state and 24 hour deadline. '
  + 'Then call batch_open with each pending item\'s Task Packet plan: the Host issues that item\'s own run grant (authorizedBy = the controller) and spawns its Run Orchestrator, refusing anything outside the batch. '
  + 'batch_status reads progress and folds terminal run results; a human /workspace-batch revoke moves only unstarted items to revoked, and expiry never affects a started run.'

/** Chinese text for workspace-batch skill description. */
export const WORKSPACE_BATCH_SKILL_DESCRIPTION_ZH = "长期常驻总控 Session 的人类命令：授权、开工、查看或撤销一批 (workspace, feature)。人类于总控 Session 显式调用 /workspace-batch 后，用列出的对调用 superagent_portfolio batch_authorize（或 allReady: true 表示“所有 ready”）；Host 写入批次记录及每条的状态与 24 小时期限。随后按每个待办条目的 Task Packet 计划调用 batch_open：Host 签发该条目自己的 run grant（authorizedBy = 总控）并派生其 Run Orchestrator，批次之外的条目一律拒绝。batch_status 读取进度并折入终态 run 结果；人类 /workspace-batch revoke 只把未开工条目变为 revoked，过期绝不会影响已开始的 run。"

interface WorkspaceSkillRegistration {
  readonly name: string
  readonly description: string
  readonly descriptionZh: string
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
    description: localizeHostText(ctx, registration.description, registration.descriptionZh),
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
    descriptionZh: WORKSPACE_INIT_SKILL_DESCRIPTION_ZH,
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
    descriptionZh: WORKSPACE_RUN_SKILL_DESCRIPTION_ZH,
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
    descriptionZh: WORKSPACE_GRILL_WITH_DOCS_SKILL_DESCRIPTION_ZH,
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
    descriptionZh: WORKSPACE_TO_SPEC_SKILL_DESCRIPTION_ZH,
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
    descriptionZh: WORKSPACE_TO_TICKETS_SKILL_DESCRIPTION_ZH,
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
    descriptionZh: WORKSPACE_IMPLEMENT_SPEC_SKILL_DESCRIPTION_ZH,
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
    descriptionZh: WORKSPACE_REPORT_BUG_SKILL_DESCRIPTION_ZH,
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
    descriptionZh: WORKSPACE_BATCH_SKILL_DESCRIPTION_ZH,
    assetFile: 'workspace-batch.md',
    modelInvocable: false,
  })
}
