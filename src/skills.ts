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

/** Human-only pre-spec requirement grill fixed by the product spec. */
export const WORKSPACE_GRILL_WITH_DOCS_SKILL_NAME = 'workspace-grill-with-docs'

/** Human-only spec synthesis workflow. */
export const WORKSPACE_TO_SPEC_SKILL_NAME = 'workspace-to-spec'

/** Human-only local ticket split workflow. */
export const WORKSPACE_TO_TICKETS_SKILL_NAME = 'workspace-to-tickets'

/** Human-only bug feedback intake that writes a local bug Task ticket. */
export const WORKSPACE_REPORT_BUG_SKILL_NAME = 'workspace-report-bug'

/** Human-only Workspace-level retrospective over the retro ledger. */
export const WORKSPACE_RETRO_SKILL_NAME = 'workspace-retro'

/**
 * The one human-only dispatch command for the Portfolio Controller. Its
 * explicit invocation is the authorization evidence for a one-item or a
 * multi-item batch; the model can never invoke it on its own.
 */
export const WORKSPACE_DISPATCH_SKILL_NAME = 'workspace-dispatch'

const RETRO_DESCRIPTION = 'Human-only Workspace retrospective: after the human explicitly invokes /workspace-retro, read the superagent_status retro read model and the existing Workbench records from lastRetroAt (or --since) across all features (or one --feature), propose at most five environment-improvement candidates with evidence, landing and cost, ask the human per candidate with ask_user_question, record accepted/rejected with reasons through superagent_retro, and set lastRetroAt at the end. '
  + 'Reuse superagent_hygiene unconvertedCandidates; never read session logs, never call the global retro skill, and never change files other than the retro ledger. A decided fingerprint is not a new candidate without a new instance; a new instance is re-raised with the previous decision and reason.'

/** Chinese text for workspace-retro skill description. */
export const WORKSPACE_RETRO_SKILL_DESCRIPTION_ZH = "人类专用的 Workspace 级 retro：在人类显式调用 /workspace-retro 后，读取 superagent_status 的 retro 读模型与工作台已有记录，默认自 lastRetroAt 以来、全部 feature（可用 --since 覆盖起点、--feature 只看一个 feature），给出至多 5 条带证据 / 落点 / 代价的环境改进候选，用 ask_user_question 逐条问人，经 superagent_retro 记录 accepted / rejected 及理由，结束时置 lastRetroAt。复用 superagent_hygiene 的 unconvertedCandidates；绝不读 session 日志、不调用全局 retro skill、除 retro 台账外不改任何文件。已决定的 fingerprint 无新实例时不再当新候选，出现新实例则以「重提」带上上次决定与理由。"

const DESCRIPTION = 'Initialize a Superagent Workbench Workspace with its fixed four-range choice. '
  + 'Call superagent_init to resolve the selected range (it asks the fixed question only when no range is stored), '
  + 'then execute only that range. Use for /workspace-init, the fixed panel initialization prompt, or after an Agent tool selection.'

/** Chinese text for the workspace-init skill description. */
export const WORKSPACE_INIT_SKILL_DESCRIPTION_ZH = "使用固定的四范围选择初始化 Superagent 工作台的 Workspace。调用 superagent_init 解析所选范围（仅当没有存储任何范围时才询问固定问题），然后只执行该范围。用于 /workspace-init、固定的面板初始化提示，或在 Agent 选择工具之后。"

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
  + 'Every new ticket stays a draft after creation: the Domain Lead asks the human whether to finalise the listed tickets with one explicit decision question through the native ask_user_question tool, whose header carries the explicit decision marker [DL-DECISION] (or an accepted localized marker at the start of the header; the marker belongs in the header, never only in the question body), so the same question is offered on both DSH and Feishu as a dual-channel explicit decision question and the first answer wins. '
  + 'The question lists every ticket it asks to finalise and offers at least the two options 「定稿」 and 「先放着」. Only when the human explicitly selects or answers 「定稿」 does the Domain Lead call superagent_task action set_execution with state pending for each listed ticket; the earlier breakdown confirmation, a /workspace-dispatch selection, choosing 「先放着」, silence, a skip, an unanswered question, or time passing is not that approval. '
  + 'Finalising only moves draft to pending and stays separate from run authorization: the finalisation question never includes /workspace-dispatch, a dispatch choice, or an authorization question. Only after the listed tickets are finalised does the Domain Lead report /workspace-dispatch as the next step. '
  + 'Ordinary grill, clarification, candidate-selection and initialization questions must not carry the marker. '
  + 'Persistent human decisions — run authorization, a needs-decision ticket, a major repair request, and similar durable calls — still go through superagent_task action request_human_decision with a stable topic and the four written lines (what to decide, why now, my recommendation, how to reply), or the existing Feishu authorization/decision cards and controller. '
  + 'The marked native question is the dual-channel entry only for the DL\'s real-time decisions such as finalisation or re-finalisation. request_human_decision covers only these persistent human decisions and is not the sole escalation route; a question left as plain conversation text only reaches the session and never Feishu. '
  + 'This ticket workflow never calls Gitee APIs, creates Gitee work items or PRs, or uses an external issue tracker.'

/** Chinese text for workspace-to-tickets skill description. */
export const WORKSPACE_TO_TICKETS_SKILL_DESCRIPTION_ZH = "插件本地的拆票工作流：在人类显式调用 /workspace-to-tickets 后，读取一个 feature 的 spec 和现有 tickets，展示包含 Blocked by、交付范围和粒度的垂直切片拆票方案，等待人类明确确认，然后为每张票写一个本地 .scratch/<feature>/issues/NN-*.md Task 票。每张新票写完后先留 draft：领域主责用一张原生 ask_user_question 卡片问用户是否定稿这些票，并把该问题的 header 设为显式决策标记 `[DL-DECISION]`（或位于 header 开头的被认可本地化标记；标记只放在 header，不能只写在题面里），同一问题会同时出现在 DSH 与飞书，是显式决策提问双通道、先答生效。提问必须列出本次待定稿的每一张票，并至少提供「定稿」「先放着」两个选项。只有用户明确选择或回答「定稿」之后，才对每张列出的票调用 superagent_task 的 set_execution（state: pending）定稿；此前的拆票确认、/workspace-dispatch 勾选、选择「先放着」、沉默、跳过、未作答或时间流逝都不算同意。定稿只把 draft 推为 pending，与运行授权分开：定稿提问里不并入 /workspace-dispatch、派发选择或运行授权问题；只有全部定稿后才把 /workspace-dispatch 作为下一步。普通 grill、澄清、选候选与初始化提问不得带该标记。运行授权、needs-decision 票、重大修复等持久拍板仍走 superagent_task 的 request_human_decision（稳定 topic + 写好的四行）或现有的飞书授权卡/决策卡与总控。带标记的原生提问只是 DL 需要用户实时拍板（定稿、重定稿、改范围等）的显式决策提问双通道入口。request_human_decision 只负责这些持久人类决定，不覆盖上面的实时拍板，也不再把所有人类升级都说成走它；只在对话里说一遍不会产生飞书通知。绝不调用 Gitee API、创建 Gitee 工作项或 PR，也不使用外部 issue tracker。"

const REPORT_BUG_DESCRIPTION = 'Plugin-local bug feedback intake: after the human explicitly invokes /workspace-report-bug, turn one reported bug into a local Task ticket in .scratch/<feature>/issues/ carrying Kind: bug and Regression of: <feature>/<NN>. '
  + 'Validate that the originating Task exists and its execution is done, or accept an explicit 无 only together with a recorded discovery source; show near-duplicate tickets without blocking creation. '
  + 'The ticket body records the phenomenon, reproduction steps, expected vs actual behavior, and the originating Task, and embeds the plugin\'s compact diagnosis protocol (reproduce -> locate layer -> root-cause hypothesis -> minimal verification -> fix scope). '
  + 'A new ticket is written with Status: ready-for-agent and an empty Blocked by but no Execution field, so it stays a draft; the Domain Lead asks the human whether to finalise the listed ticket with one explicit decision question through the native ask_user_question tool, whose header carries the explicit decision marker [DL-DECISION] (or an accepted localized marker at the start of the header; the marker belongs in the header, never only in the question body), so the same question is offered on both DSH and Feishu as a dual-channel explicit decision question and the first answer wins. '
  + 'The question lists every ticket it asks to finalise (a reported bug ticket or an imported bug ticket) and offers at least the two options 「定稿」 and 「先放着」. Only when the human explicitly selects or answers 「定稿」 does the Domain Lead call superagent_task action set_execution with state pending to finalise it before reporting /workspace-dispatch as the next step; the ticket-creation or import confirmation, choosing 「先放着」, silence, a skip, an unanswered question, or time passing is not that approval. '
  + 'Finalising only moves the ticket from draft to pending and stays separate from run authorization: the finalisation question never includes /workspace-dispatch, a dispatch choice, or an authorization question. Nothing is written to docs/bugs. '
  + 'Ordinary grill, clarification, candidate-selection and initialization questions must not carry the marker. '
  + 'Persistent human decisions — run authorization, a needs-decision ticket, a major repair request, and similar durable calls — still go through superagent_task action request_human_decision with a stable topic and the four written lines (what to decide, why now, my recommendation, how to reply), or the existing Feishu authorization/decision cards and controller. '
  + 'The marked native question is the dual-channel entry only for the DL\'s real-time decisions such as finalisation or re-finalisation. request_human_decision covers only these persistent human decisions and is not the sole escalation route; a question left as plain conversation text only reaches the session and never Feishu. '
  + 'Creating a ticket never pushes anywhere; only when the human explicitly asks does push_issue create or update one Gitee/GitHub/GitLab issue from the local ticket and write External back into its head. '
  + 'It also imports one existing Gitee/GitHub/GitLab issue when the human asks: import_issue_preview reads only the first post by default and returns a content-bound approval token without writing, the Domain Lead judges yes/no/needs-more-info with reasoning and concrete code or document references, and only an explicitly confirmed import_issue_apply creates a local Kind: bug ticket with External or records a wontfix decision; the same platform + owner/repo + number is never imported twice and the external issue is never modified.'

/** Chinese text for workspace-report-bug skill description. */
export const WORKSPACE_REPORT_BUG_SKILL_DESCRIPTION_ZH = "插件本地的 bug 反馈入口：在人类显式调用 /workspace-report-bug 后，把一个已报告的 bug 变成 .scratch/<feature>/issues/ 下的本地 Task 票，票头带 Kind: bug 与 Regression of: <feature>/<NN>。校验原 Task 存在且执行状态为 done，或仅在记录发现来源时接受显式的 无；列出相近票但不阻断建票。票内记录现象、复现步骤、期望与实际行为以及原 Task，并内置插件自己的精简诊断协议（复现 -> 定位层级 -> 根因假设 -> 最小验证 -> 定修复范围）。新票以 Status: ready-for-agent 和空 Blocked by 写入但不带 Execution 字段，因此先留 draft；领域主责用一张原生 ask_user_question 卡片问用户是否定稿这张票（导入生成的 bug 票同样处理），并把该问题的 header 设为显式决策标记 `[DL-DECISION]`（或位于 header 开头的被认可本地化标记；标记只放在 header，不能只写在题面里），同一问题会同时出现在 DSH 与飞书，是显式决策提问双通道、先答生效。提问必须列出本次待定稿的票，并至少提供「定稿」「先放着」两个选项；只有用户明确选择或回答「定稿」之后才调用 superagent_task 的 set_execution（state: pending）定稿，之后才把 /workspace-dispatch 作为下一步；建票/导入确认、选择「先放着」、沉默、跳过、未作答或时间流逝都不算同意；定稿只把 draft 推为 pending，与运行授权分开，定稿提问不并入 /workspace-dispatch、派发选择或运行授权问题；不写 docs/bugs。普通 grill、澄清、选候选与初始化提问不得带该标记。运行授权、needs-decision 票、重大修复等持久拍板仍走 superagent_task 的 request_human_decision（稳定 topic + 写好的四行）或现有的飞书授权卡/决策卡与总控。带标记的原生提问只是 DL 需要用户实时拍板（定稿、重定稿、改范围等）的显式决策提问双通道入口。request_human_decision 只负责这些持久人类决定，不覆盖上面的实时拍板，也不再把所有人类升级都说成走它；只在对话里说一遍不会产生飞书通知。建票绝不推送；仅当人类显式要求时，push_issue 才从本地票创建或更新一个 Gitee/GitHub/GitLab issue，并把 External 回写票头。 人类要求时也可导入一个已有的 Gitee/GitHub/GitLab issue：import_issue_preview 默认只读首帖并返回内容绑定的 approval token，不写任何文件；领域主责给出 yes/no/needs-more-info 预判及理由与具体代码/文档位置；只有人显式确认后的 import_issue_apply 才创建带 External 的本地 Kind: bug 票或记录 wontfix；同一 platform + owner/repo + number 不重复导入，外部 issue 永不被修改。"

const DISPATCH_DESCRIPTION = 'The one human /workspace-dispatch command. In the Portfolio Controller Session it authorizes one or several (workspace, feature) items for the one persistent controller Session; in a Workspace Domain Lead Session it only hands one requirement that needs a run (ready, awaiting integration, or a verification retry) to the controller through the superagent_workspace run-requirement action (the Domain Lead issues no grant; the controller still authorizes). '
  + 'With no arguments, list the known Workspaces and requirements read-only, then show them on one multi-select ask_user_question card: one chosen item is a one-item batch, several are a multi-item batch. '
  + 'With arguments, resolve {workspace}.{feature} short ids by Workspace title (never a directory path); a short id matching several same-named Workspaces expands its candidates with full paths and proceeds only after the human chooses. '
  + 'Both paths write the Host batch record with its 24 hour expiry and revoke semantics, then open the pending items with their Task Packet plans and per-item run grants. '
  + 'Persistent decisions a person has to settle — whether to open a repair ticket, whether to change the scope, a needs-decision ticket, an authorization, or any other durable call of that kind — still require the Domain Lead to call superagent_task action request_human_decision with a stable topic and the four written lines (what to decide, why now, my recommendation, how to reply); a question left as plain conversation text only reaches the session and never Feishu. '
  + 'A transient finalisation or re-finalisation question is different: when the Domain Lead asks with the native ask_user_question whether to finalise or re-finalise tickets, it sets the question header to the explicit decision marker [DL-DECISION] (or an accepted localized marker at the start of the header), so the same question is offered on both DSH and Feishu; ordinary grill, clarification, candidate-selection and initialization questions must not carry the marker.'

/** Chinese text for workspace-dispatch skill description. */
export const WORKSPACE_DISPATCH_SKILL_DESCRIPTION_ZH = "唯一的人类 /workspace-dispatch 调度命令。在总控 Session 里授权一个或多个 (workspace, feature) 条目；在绑定 Workspace 的领域主责 Session 里只经 superagent_workspace 的 run-requirement action 把一条需要 run 的需求（ready、待集成 review，或待重验 blocked）交给总控（领域主责不出 grant，授权仍归总控）。不带参数时只读列出已知 Workspace 与需求，用一张 ask_user_question 多选卡呈现：选 1 个是单条批次，选多个是批量批次。带参数时按 Workspace title 解析 {workspace}.{feature} 短标识（绝不用目录路径）；短标识命中多个同名 Workspace 时展开带完整路径的候选，人选择后才执行。两条路径都写 Host 批次记录，沿用 24 小时过期与撤销语义，再用各自的 Task Packet 计划与 run grant 开工 pending 条目。凡需要人在会话里持久拍板的事（是否另开一张修复票、是否调整范围、needs-decision 票、授权或任何同类持久决定），仍必须调用 superagent_task 的 request_human_decision，给出稳定 topic 与写好的四行（要你决定什么 / 为什么现在需要你 / 我的建议 / 你可以怎么回）；只在对话里说一遍不会产生飞书通知。短暂的定稿/重定稿提问不同：领域主责用原生 ask_user_question 问人是否定稿/重定稿时，必须把问题的 header 设为显式决策标记 `[DL-DECISION]`（或位于 header 开头的被认可本地化标记），同一问题会同时出现在 DSH 与飞书；普通 grill、澄清、选候选与初始化提问不得带该标记。"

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
 * Register the packaged `workspace-dispatch` skill. It is human-invocable only:
 * the model, a Worker or a Domain Lead must never schedule a run on its
 * own. It is the one command that authorizes a one-item or a multi-item batch
 * for the Portfolio Controller.
 * @param ctx - real DSH Host context carrying the skill registry.
 */
export function registerWorkspaceDispatchSkill(ctx: Context): void {
  registerWorkspaceSkill(ctx, {
    name: WORKSPACE_DISPATCH_SKILL_NAME,
    description: DISPATCH_DESCRIPTION,
    descriptionZh: WORKSPACE_DISPATCH_SKILL_DESCRIPTION_ZH,
    assetFile: 'workspace-dispatch.md',
    modelInvocable: false,
  })
}

/**
 * Register the packaged `workspace-retro` skill. It is human-invocable only:
 * only the human can start a Workspace retrospective, and Workers never
 * receive it.
 * @param ctx - real DSH Host context carrying the skill registry.
 */
export function registerWorkspaceRetroSkill(ctx: Context): void {
  registerWorkspaceSkill(ctx, {
    name: WORKSPACE_RETRO_SKILL_NAME,
    description: RETRO_DESCRIPTION,
    descriptionZh: WORKSPACE_RETRO_SKILL_DESCRIPTION_ZH,
    assetFile: 'workspace-retro.md',
    modelInvocable: false,
  })
}
