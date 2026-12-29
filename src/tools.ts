/**
 * Model-facing Workspace entry tool. Every action calls the same Host operation
 * implementation the panel route uses.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { localizeHostText, registerHostTool } from './host-i18n.js'
import type { InitOperations } from './init-operations.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import type { DomainLeadBinding, DomainLeadChoice } from './workspace-operations.js'
import type { PortfolioControllerOperations } from './portfolio-controller.js'
import { isRepositoryAddRequest } from './repository-add-contract.js'
import type { RepositoryAddRequest } from './repository-add-contract.js'
import { DeliverySummaryStore } from './delivery-notes.js'
import { notifyFeatureChanged } from './notification-observer.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'
import type { WorkspaceVerificationConfig, WorkspaceVerifyConfigAuditEntry } from './workspace-verify-config.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const WORKSPACE_TOOL_NAME = 'superagent_workspace'

/** Chinese text for the `superagent_workspace` tool description. */
export const WORKSPACE_TOOL_DESCRIPTION_ZH = "识别、创建、导入、进入、查看、列出、释放一个 Superagent 需求 Workspace，判别一个入口路径的形态（空 / v2 / v1 / 其它）并给出建议动作（detect：只读，不存在按空处理，v1 只允许迁移），向已绑定的 Workspace 批量接入仓库（类型、URL 或本地路径、分支、slot），只读预览从旧 workbench 目录迁移（migrate：返回将建的新 Workspace 与识别出的仓库行，不写任何字节），并在人类确认该预览后按其结果建新 Workspace 并落地仓库（migrate + confirmed: true + 预览返回的 approvalToken：路径须不存在或为空目录，复用 add-repositories 把每行 clone 到根目录 slot，任一行失败整体回滚且不留半成品新 Workspace；旧目录全程只读），归档 / 恢复一个 feature（archive-feature / unarchive-feature；只有绑定该 Workspace 的领域主责、且只有 stage=done 的 feature 可归档），或在人类于领域主责会话调用 /workspace-dispatch 后，把一条可运行需求交给总控（run-requirement；只有绑定该 Workspace 的领域主责；领域主责不出 grant，授权仍归总控）。create / import / migrate 完成后由 Host 给该 Workspace 解析领域主责：没有存活的领域主责就新建一个会话并绑定、同时给它排队接手提示；发起这些动作的会话永不被绑定、cwd 不变。已有存活领域主责时返回「复用 / 新立」选择点，调用方带 binding: reuse / new 再调一次：reuse 沿用，new 新建并把旧会话解绑（历史保留）。get-verify-config 只读返回本 Workspace 的验证配置与留痕（旧 → 新、理由、谁、什么时候）；set-verify-config 在人类确认候选后才写入 / 部分修改该配置的 timing、逐 slot 的 command / timeoutMs 与可选 setup（环境搭建约定，命令文本）以及可选 affected（按 changed paths 选测的 command / timeoutMs / map），并把非空 reason 连同谁、什么时候记入留痕；只有绑定该 Workspace 的领域主责可调用（非法输入或未知仓库槽位会给出可读拒绝）。面板与本工具共用同一套 Host 操作。set-delivery-summary 由绑定的领域主责写入某个 feature 交付消息的人话标题与一句说明（title + summary，均为单行；不写内部目录名、票号、状态或统计），这是交付完成消息唯一的文案来源：没有该记录就不会发出交付消息，也不会自动摘票摘要或调用模型润色。本工具不能接管已绑定到另一个 Session 的 Workspace；用户必须使用面板上的 \"Take over\" 控件。"

const WORKSPACE_SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    root: { type: 'string', required: true },
    title: { type: 'string', required: true },
    initEligible: { type: 'boolean', required: true },
    origin: { type: 'string', required: true },
    planningSessionId: { type: 'string' },
    projectId: { type: 'string' },
    registered: { type: 'boolean', required: true },
  },
} as const

const REPO_WORKTREE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    slot: { type: 'string', required: true },
    path: { type: 'string', required: true },
    branch: { type: 'string' },
    listed: { type: 'boolean', required: true },
    isWorktree: { type: 'boolean', required: true },
    type: { type: 'string' },
    contract: { type: 'string' },
  },
} as const

const WORKSPACE_LAYOUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    root: { type: 'string', required: true },
    title: { type: 'string' },
    valid: { type: 'boolean', required: true },
    missing: { type: 'array', required: true, items: { type: 'string' } },
    repos: { type: 'array', required: true, items: REPO_WORKTREE_SCHEMA },
    repositoryTableVersion: { type: 'number' },
    warnings: { type: 'array', required: true, items: { type: 'string' } },
  },
} as const

const ADDED_REPOSITORY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    slot: { type: 'string', required: true },
    type: { type: 'string', required: true },
    repository: { type: 'string', required: true },
    branch: { type: 'string', required: true },
    directory: { type: 'string', required: true },
  },
} as const

const REPOSITORY_ADD_REQUEST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    type: { type: 'string', required: true, enum: ['dev', 'contract', 'reference'] },
    source: { type: 'string', required: true },
    branch: { type: 'string' },
    slot: { type: 'string' },
  },
} as const

const VERIFY_CONFIG_AFFECTED_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    command: { type: 'string', required: true },
    timeoutMs: { type: 'number' },
    map: { type: 'object', additionalProperties: true },
  },
} as const

const VERIFY_CONFIG_REPO_UPDATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    slot: { type: 'string', required: true },
    command: { type: 'string' },
    timeoutMs: { type: 'number' },
    setup: { type: 'string' },
    affected: VERIFY_CONFIG_AFFECTED_SCHEMA,
  },
} as const

const VERIFY_CONFIG_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    timing: { type: 'string', required: true },
    repos: { type: 'object', required: true, additionalProperties: true },
  },
} as const

const WORKSPACE_ENTRY_DETECTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', required: true },
    exists: { type: 'boolean', required: true },
    shape: { type: 'string', required: true },
    suggestedAction: { type: 'string', required: true },
    traits: { type: 'array', required: true, items: { type: 'string' } },
    reason: { type: 'string', required: true },
  },
} as const

const MIGRATION_CANDIDATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    rawSlot: { type: 'string', required: true },
    slot: { type: 'string', required: true },
    type: { type: 'string', required: true },
    directory: { type: 'string' },
    source: { type: 'string' },
    branch: { type: 'string' },
    ref: { type: 'string' },
  },
} as const

const MIGRATION_RECOGNITION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    priority: { type: 'number', required: true },
    id: { type: 'string', required: true },
    present: { type: 'boolean', required: true },
    candidates: { type: 'array', required: true, items: MIGRATION_CANDIDATE_SCHEMA },
  },
} as const

const MIGRATION_REPOSITORY_ROW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    slot: { type: 'string', required: true },
    type: { type: 'string', required: true },
    source: { type: 'string', required: true },
    branch: { type: 'string', required: true },
    branchSource: { type: 'string' },
    directory: { type: 'string', required: true },
    contractTag: { type: 'string', required: true },
    priority: { type: 'number', required: true },
    recognizedBy: { type: 'string', required: true },
    ref: { type: 'string' },
  },
} as const

const MIGRATION_PREVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sourceRoot: { type: 'string', required: true },
    sourceTitle: { type: 'string', required: true },
    workspace: {
      type: 'object',
      required: true,
      additionalProperties: false,
      properties: {
        path: { type: 'string' },
        title: { type: 'string', required: true },
      },
    },
    targetExists: { type: 'boolean', required: true },
    rows: { type: 'array', required: true, items: MIGRATION_REPOSITORY_ROW_SCHEMA },
    recognitions: { type: 'array', required: true, items: MIGRATION_RECOGNITION_SCHEMA },
    warnings: { type: 'array', required: true, items: { type: 'string' } },
    approvalToken: { type: 'string' },
    wrote: { type: 'boolean', required: true },
  },
} as const

const DOMAIN_LEAD_BINDING_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: { type: 'string', required: true },
    planningSessionId: { type: 'string' },
    previousPlanningSessionId: { type: 'string' },
    choices: { type: 'array', items: { type: 'string' } },
    handoverPrompted: { type: 'boolean' },
  },
} as const

const DELIVERY_SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: { type: 'string', required: true },
    summary: { type: 'string', required: true },
    updatedAt: { type: 'string', required: true },
    by: { type: 'string', required: true },
  },
} as const

const WORKSPACE_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', required: true },
    message: { type: 'string', required: true },
    workspaces: { type: 'array', items: WORKSPACE_SUMMARY_SCHEMA },
    workspace: WORKSPACE_SUMMARY_SCHEMA,
    binding: DOMAIN_LEAD_BINDING_SCHEMA,
    layout: WORKSPACE_LAYOUT_SCHEMA,
    entry: WORKSPACE_ENTRY_DETECTION_SCHEMA,
    repositories: { type: 'array', items: ADDED_REPOSITORY_SCHEMA },
    migration: MIGRATION_PREVIEW_SCHEMA,
    wrote: { type: 'boolean' },
    feature: { type: 'string' },
    archived: { type: 'boolean' },
    archivedAt: { type: 'string' },
    archivedBy: { type: 'string' },
    status: { type: 'string' },
    workspaceTitle: { type: 'string' },
    controllerSessionId: { type: 'string' },
    verifyConfig: VERIFY_CONFIG_SCHEMA,
    verifyConfigStatus: { type: 'string' },
    verifyConfigAudit: { type: 'array', items: { type: 'string' } },
    verifyConfigAuditError: { type: 'string' },
    deliverySummary: DELIVERY_SUMMARY_SCHEMA,
  },
} as const

/**
 * Convert the verification config into a plain JSON value for the tool output.
 * @param config - normalized verification config.
 * @returns the same timing / repos data with a JSON-value shape.
 */
function plainVerifyConfig(config: WorkspaceVerificationConfig) {
  return {
    timing: config.timing,
    repos: Object.fromEntries(Object.entries(config.repos).map(([slot, entry]) => [
      slot,
      {
        ...(entry.command === undefined ? {} : { command: entry.command }),
        timeoutMs: entry.timeoutMs,
        ...(entry.setup === undefined ? {} : { setup: entry.setup }),
        ...(entry.affected === undefined ? {} : {
          affected: {
            command: entry.affected.command,
            timeoutMs: entry.affected.timeoutMs,
            map: entry.affected.map,
          },
        }),
      },
    ])),
  }
}

/**
 * Render one verification-config audit record as a readable line.
 * @param entry - audit record returned by the Workspace operation.
 * @returns time, writer, reason, and the old -> new configs.
 */
function verifyConfigAuditLine(entry: WorkspaceVerifyConfigAuditEntry): string {
  return `${entry.at} by ${entry.by}: ${entry.reason}. `
    + `Before: ${entry.before === null ? '(no file)' : JSON.stringify(entry.before)} `
    + `-> After: ${JSON.stringify(entry.after)}`
}

/**
 * Render one Domain Lead binding outcome as a readable sentence.
 * @param binding - Host resolution result.
 * @returns the sentence appended to the action message.
 */
function bindingMessage(binding: DomainLeadBinding): string {
  const planning = binding.planningSessionId ?? 'none'
  switch (binding.status) {
    case 'choice-required':
      return `Workspace already has a live Domain Lead ${planning}; nothing was changed. Ask the human to choose: `
        + 'call this action again with binding: "reuse" to keep that Session, or binding: "new" to create and bind a '
        + 'new Domain Lead (the old one is unbound and its history stays readable).'
    case 'reused':
      return `Reused the live Domain Lead ${planning}; nothing was changed.`
    case 'rebound':
      return `Bound new Domain Lead ${planning}; previous Domain Lead ${binding.previousPlanningSessionId ?? 'none'} `
        + 'is unbound and its history stays readable. The new Domain Lead received a handover prompt.'
    case 'created':
      return `Bound new Domain Lead ${planning}; it received a handover prompt.`
    default:
      return ''
  }
}

/**
 * Register the plugin's Workspace tool.
 * @param ctx - real DSH Host context.
 * @param operations - shared Workspace operations.
 * @param _initOperations - reserved for the shared registration signature; the
 *   create action no longer selects an initialization range in the caller,
 *   because the caller is not the Workspace's Domain Lead.
 */
export function registerWorkspaceTools(
  ctx: Context,
  operations: WorkspaceOperations,
  _initOperations: InitOperations,
  controller?: Pick<PortfolioControllerOperations, 'runRequirement'>,
): void {
  // The delivery title + summary the Domain Lead writes through
  // set-delivery-summary. It is a plugin-data record (never a ticket or a
  // model summary) that the notification observer reads when it decides
  // whether a delivery completion may produce a message.
  const deliverySummaries = new DeliverySummaryStore()

  registerHostTool(ctx, defineTool({
    name: WORKSPACE_TOOL_NAME,
    description: localizeHostText(ctx, 'Recognize, create, import, enter, inspect, list, release, detect the shape of a Workspace entry path (empty / v2 / v1 / other) with a suggested action, preview a migration from an old Workbench directory (migrate; read-only: returns the new Workspace plan and the recognized rows without writing anything), apply that preview after the human confirms it (migrate with confirmed: true and the preview approvalToken: creates the new Workspace at the confirmed missing or empty path and lands every recognized row through add-repositories, all-or-nothing, without writing the old directory), or add repositories to a Superagent requirement Workspace, archive / restore one of its features (archive-feature / unarchive-feature; only the bound Domain Lead, and only a feature in stage done can be archived), or hand one requirement that needs a run (ready, awaiting integration, or a verification retry) to the Portfolio Controller after the human invokes /workspace-dispatch for it in the bound Domain Lead Session (run-requirement; only the bound Domain Lead, and the Domain Lead issues no grant). After create, import or migrate the Host resolves the Workspace Domain Lead: when no live one exists it creates and binds a new Domain Lead Session and queues a handover prompt, and the Session that asked is never bound and keeps its working directory. When a live Domain Lead exists the action returns a reuse / new choice point; call it again with binding: reuse to keep that Session or binding: new to bind a new one and unbind the old (its history stays readable). The panel and this tool share the same Host operations. set-delivery-summary records the human-readable delivery title and one-sentence summary (title + summary, both single-line) for one feature; only the bound Domain Lead may write it, and it is the only source of the delivery-complete message text: without that record no delivery message is sent, and no model summary or ticket digest is ever generated. get-verify-config reads this Workspace\'s verification config (including the optional per-slot setup environment convention and optional affected selection) and its audit trail (old -> new, reason, who, when); set-verify-config writes or partially updates the config\'s timing and per-slot command / timeoutMs / optional setup / optional affected (changed-path -> test selection: command, timeoutMs, map) only after the human confirmed the candidate, records the non-empty reason with who and when, and only the bound Domain Lead may call it (invalid input or an unknown repository slot is refused readably). This tool cannot take over a Workspace bound to another Session; the user must use the panel\'s Take over control.', WORKSPACE_TOOL_DESCRIPTION_ZH),
    parameters: {
      action: {
        type: 'string',
        enum: [
          'list',
          'inspect',
          'detect',
          'create',
          'import',
          'enter',
          'release',
          'add-repositories',
          'migrate',
          'archive-feature',
          'unarchive-feature',
          'run-requirement',
          'get-verify-config',
          'set-verify-config',
          'set-delivery-summary',
        ],
        required: true,
        description: localizeHostText(ctx, 'Workspace operation to perform.', "要执行的 Workspace 操作。"),
      },
      path: {
        type: 'string',
        description: localizeHostText(ctx, 'Workspace directory path; for migrate it is the old Workbench directory to read. Relative paths resolve from the Session working directory.', "Workspace 目录路径；migrate 时为要读取的旧 workbench 目录。相对路径从 Session 工作目录解析。"),
      },
      title: {
        type: 'string',
        description: localizeHostText(ctx, 'Display title used when creating, importing or migrating a new Workspace (it must be unique among known Workspaces; a duplicate is refused and asks for a rename), or the human-readable delivery title for set-delivery-summary.', "创建、导入或迁移新 Workspace 时使用的显示标题（须在已有 Workspace 中唯一；重复时拒绝并要求改名），或 set-delivery-summary 的交付人话标题。"),
      },
      binding: {
        type: 'string',
        enum: ['reuse', 'new'],
        description: localizeHostText(ctx, 'Answer the Domain Lead choice when the Workspace already has a live one: reuse keeps that Session, new creates and binds a new Domain Lead Session and unbinds the old one (its history stays readable). Omit it to receive the choice point; create and migrate normally bind a new Session automatically.', '当该 Workspace 已有存活的领域主责时，回答「复用 / 新立」选择：reuse 沿用该会话；new 新建并绑定一个领域主责会话，旧会话解绑（历史仍可读）。省略时返回选择点；create 与 migrate 通常会自动新建并绑定会话。'),
      },
      target: {
        type: 'string',
        description: localizeHostText(ctx, 'New Workspace path for migrate. The preview only echoes it; a confirmed apply (confirmed: true) creates it, so it must be missing or an empty directory outside the old Workbench directory. Relative paths resolve from the Session working directory.', 'migrate 中新 Workspace 的路径。预览仅回显；confirmed: true 的落地会创建它，因此它必须不存在或是旧 workbench 目录之外的空目录。相对路径从 Session 工作目录解析。'),
      },
      confirmed: {
        type: 'boolean',
        description: localizeHostText(ctx, 'Set true only after the human explicitly confirmed the migrate preview rows and the new Workspace path. With confirmed: true, migrate applies the migration; without it the call only previews and writes nothing.', '仅当人类显式确认 migrate 预览的仓库行与新 Workspace 路径后才设为 true。confirmed: true 时 migrate 执行落地；否则只预览、不写任何字节。'),
      },
      approvalToken: {
        type: 'string',
        description: localizeHostText(ctx, 'The approvalToken the migrate preview returned. Required with confirmed: true; it binds the confirmation to that exact old directory, target, title, and rows, so a changed preview is refused instead of applied.', 'migrate 预览返回的 approvalToken。与 confirmed: true 一起必填；它把确认绑定到当时的旧目录、target、标题与仓库行，预览变化时拒绝落地而不是照旧写。'),
      },
      repositories: {
        type: 'array',
        items: REPOSITORY_ADD_REQUEST_SCHEMA,
        description: localizeHostText(ctx, 'Bulk repository rows for the add-repositories action: each row has type (dev/contract/reference), source (Git URL or local path), and optional branch and slot.', 'add-repositories 操作的批量仓库行：每行给出类型（dev/contract/reference）、来源（Git URL 或本地路径），以及可选的分支和 slot。'),
      },
      feature: {
        type: 'string',
        description: localizeHostText(ctx, 'Feature directory name under .scratch/. Required for the archive-feature, unarchive-feature, run-requirement and set-delivery-summary actions. run-requirement also accepts the bound Workspace qualified id {workspaceTitle}.{feature}.', 'archive-feature、unarchive-feature、run-requirement 与 set-delivery-summary 操作必填：.scratch/ 下的 feature 目录名。run-requirement 也接受绑定 Workspace 的限定 id {workspaceTitle}.{feature}。'),
      },
      summary: {
        type: 'string',
        description: localizeHostText(ctx, 'One human sentence saying what was delivered, for set-delivery-summary. It must be a single line (no line break) and is rendered verbatim as the first line of the three-line delivery message; it must not name internal directories, ticket ids, statuses or statistics. Required for set-delivery-summary; only the bound Domain Lead can write it.', 'set-delivery-summary 使用的一句话，说明交付了什么。必须单行（不能换行），会原样作为三行交付消息的第一行；不要写内部目录名、票号、状态或统计。set-delivery-summary 必填；只有绑定该 Workspace 的领域主责可写。'),
      },
      timing: {
        type: 'string',
        enum: ['each', 'closeout'],
        description: localizeHostText(ctx, 'Verification timing for set-verify-config: each runs the commands after every Ticket integration, closeout runs them once after all integrations. Omitted on a set keeps the current timing.', 'set-verify-config 用的验证时机：each 每张票集成后运行命令，closeout 在所有集成后统一运行一次。写入时省略则保持当前 timing。'),
      },
      repos: {
        type: 'array',
        items: VERIFY_CONFIG_REPO_UPDATE_SCHEMA,
        description: localizeHostText(ctx, 'Per-slot verification updates for set-verify-config: rows of { slot, command, timeoutMs, setup, affected }. Only the listed slots change; every other slot stays as it is. A row is a partial update of its slot: fields supplied replace the current value and omitted fields keep the existing value (a new slot needs a non-empty command or setup; an omitted timeoutMs on a new slot takes the read-path default). setup is the optional human-confirmed environment setup command text for that slot. affected is the optional changed-path -> test selection for that slot: { command, timeoutMs?, map }, where map maps a changed-path pattern to a non-empty test-path array; omitting affected on a row keeps the existing affected selection of that slot. A slot must be listed in the Workspace WORKSPACE.md repository table.', 'set-verify-config 的逐 slot 验证更新：每行 { slot, command, timeoutMs, setup, affected }。只改列出的 slot，其它 slot 保持不变。每行是对该 slot 的部分更新：传入的字段替换当前值，省略的字段保持已有值（新 slot 需要非空的 command 或 setup；新 slot 省略 timeoutMs 时取读路径的默认值）。setup 是该 slot 可选的人类确认过的环境搭建命令文本。affected 是该 slot 可选的按 changed paths 选测配置：{ command, timeoutMs?, map }，map 把 changed-path pattern 映射到非空 test path 数组；一行省略 affected 时保持该 slot 已有的 affected 选择。slot 必须是该 Workspace 的 WORKSPACE.md 仓库表里列出的槽位。'),
      },
      reason: {
        type: 'string',
        description: localizeHostText(ctx, 'Why the human confirmed this verification-config change. Required for set-verify-config; the Host records it with who and when in the audit trail.', '人类确认这次验证配置改动的理由。set-verify-config 必填；Host 会把它与谁、什么时候一起记入留痕。'),
      },
    },
    output: {
      schema: WORKSPACE_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute({ action, path, title, binding, target, confirmed, approvalToken, repositories, feature, timing, repos, reason, summary: deliverySummaryText }, exec) {
      if (action === 'list') {
        const result = await operations.list()
        const message = result.workspaces.length === 0
          ? 'No Workspaces are known to Superagent Workbench.'
          : `${result.workspaces.length} Workspace(s) known to Superagent Workbench:\n`
            + result.workspaces.map(workspace => (
              `- ${workspace.title} (${workspace.root}) — ${workspace.initEligible ? 'new, initialization eligible' : 'existing'}`
              + (workspace.planningSessionId === undefined ? '' : `, Domain Lead ${workspace.planningSessionId}`)
            )).join('\n')
        return {
          action,
          message,
          workspaces: result.workspaces,
        }
      }
      if (exec.agent === undefined) {
        throw new Error('superagent_workspace requires a calling Agent for this action.')
      }
      const agent = exec.agent
      if (binding !== undefined && action !== 'create' && action !== 'import' && action !== 'migrate') {
        throw new Error('binding is only supported for create, import or migrate')
      }
      if (action === 'migrate' && confirmed !== true && binding !== undefined) {
        throw new Error(
          'binding is only accepted with confirmed: true; the migrate preview writes nothing and resolves no '
            + 'Domain Lead',
        )
      }
      const choice: DomainLeadChoice | undefined = binding
      if (action === 'run-requirement') {
        if (controller === undefined) {
          throw new Error('run-requirement is unavailable: the Portfolio Controller operations are not registered.')
        }
        if (feature === undefined || feature.trim() === '') {
          throw new Error('feature is required for run-requirement')
        }
        const result = await controller.runRequirement({
          agent,
          feature,
          signal: exec.signal,
        })
        return {
          action,
          message: result.message,
          feature: result.feature,
          workspaceTitle: result.workspaceTitle,
          controllerSessionId: result.controllerSessionId,
          status: result.status,
        }
      }
      if (action === 'get-verify-config') {
        const result = await operations.readVerifyConfig({
          agent,
          ...(path === undefined ? {} : { path }),
          signal: exec.signal,
        })
        return {
          action,
          message: result.message,
          workspace: result.workspace,
          verifyConfigStatus: result.status,
          ...(result.config === undefined ? {} : { verifyConfig: plainVerifyConfig(result.config) }),
          verifyConfigAudit: result.audit.map(verifyConfigAuditLine),
          ...(result.auditError === undefined ? {} : { verifyConfigAuditError: result.auditError }),
        }
      }
      if (action === 'set-verify-config') {
        const result = await operations.setVerifyConfig({
          agent,
          ...(path === undefined ? {} : { path }),
          ...(timing === undefined ? {} : { timing }),
          ...(repos === undefined ? {} : { repos }),
          reason: reason ?? '',
          signal: exec.signal,
        })
        return {
          action,
          message: result.message,
          workspace: result.workspace,
          verifyConfigStatus: 'valid',
          verifyConfig: plainVerifyConfig(result.config),
          verifyConfigAudit: [verifyConfigAuditLine({
            at: result.at,
            by: result.by,
            reason: result.reason,
            before: result.before,
            after: result.config,
          })],
        }
      }
      if (action === 'set-delivery-summary') {
        if (feature === undefined || feature.trim() === '') {
          throw new Error('feature is required for set-delivery-summary')
        }
        if (title === undefined || title.trim() === '') {
          throw new Error(
            'title is required for set-delivery-summary: write one human-readable delivery heading',
          )
        }
        if (deliverySummaryText === undefined || deliverySummaryText.trim() === '') {
          throw new Error(
            'summary is required for set-delivery-summary: write one human sentence saying what was delivered',
          )
        }
        // Only the Domain Lead bound to this Workspace may write the delivery
        // text; the Host resolves the binding from the calling Agent itself.
        const bindingResult = await operations.requireBoundMain({
          agent,
          ...(path === undefined ? {} : { workspace: path }),
          ...(exec.signal === undefined ? {} : { signal: exec.signal }),
        })
        const written = await deliverySummaries.upsert({
          workspace: bindingResult.workspace.root,
          feature,
          title,
          summary: deliverySummaryText,
          by: String(agent.session.header.id),
        })
        // A successful write re-observes the feature through the installed
        // notification observer, like every other durable state transition.
        // That observation reuses the existing detection, state-version dedupe,
        // quiet hours and policy: a completed, review-passed feature that had no
        // delivery text before can now emit its one three-line run.completed, a
        // repeat of the same summary is suppressed by its unchanged version, and
        // a quiet-hours write waits for the morning digest. The hook is
        // fire-and-forget, so a notification failure never fails this write.
        notifyFeatureChanged(bindingResult.workspace.root, feature)
        return {
          action,
          message: `Recorded the delivery summary for feature ${feature} (${written.created ? 'created' : 'updated'}): `
            + `"${written.summary.title}". The next delivery-complete notification uses exactly this title and `
            + 'summary; no model summary is generated.',
          deliverySummary: {
            title: written.summary.title,
            summary: written.summary.summary,
            updatedAt: written.summary.updatedAt,
            by: written.summary.by,
          },
        }
      }
      if (action === 'archive-feature' || action === 'unarchive-feature') {
        if (feature === undefined || feature.trim() === '') {
          throw new Error(`feature is required for ${action}`)
        }
        const archiveInput = {
          agent,
          feature,
          ...(path === undefined ? {} : { path }),
          signal: exec.signal,
        }
        const result = action === 'archive-feature'
          ? await operations.archiveFeature(archiveInput)
          : await operations.unarchiveFeature(archiveInput)
        return {
          action,
          message: result.message,
          workspace: result.workspace,
          feature: result.feature,
          archived: result.archived,
          ...(result.archivedAt === undefined ? {} : { archivedAt: result.archivedAt }),
          ...(result.archivedBy === undefined ? {} : { archivedBy: result.archivedBy }),
        }
      }
      if (action === 'migrate') {
        if (path === undefined) {
          throw new Error('path is required for migrate: it names the old Workbench directory to read')
        }
        if (confirmed === true) {
          if (target === undefined || target.trim() === '') {
            throw new Error(
              'target is required to apply a migration: it names the new Workspace path the human confirmed',
            )
          }
          const result = await operations.migrateApply({
            agent,
            path,
            target,
            ...(title === undefined ? {} : { title }),
            ...(approvalToken === undefined ? {} : { approvalToken }),
            ...(choice === undefined ? {} : { binding: choice }),
            confirmed: true,
            signal: exec.signal,
          })
          return {
            action,
            message: `${result.message}\n\n${bindingMessage(result.binding)}`,
            migration: result.preview,
            workspace: result.workspace,
            binding: result.binding,
            repositories: result.repositories,
            wrote: true,
          }
        }
        if (approvalToken !== undefined) {
          throw new Error(
            'approvalToken is only accepted with confirmed: true; without confirmation migrate only previews '
              + 'and writes nothing',
          )
        }
        const result = await operations.migratePreview({
          agent,
          path,
          ...(target === undefined || target.trim() === '' ? {} : { target }),
          ...(title === undefined ? {} : { title }),
          signal: exec.signal,
        })
        return {
          action,
          message: result.message,
          migration: result.preview,
          wrote: false,
        }
      }
      if (action === 'add-repositories') {
        if (repositories === undefined || repositories.length === 0) {
          throw new Error('repositories is required for add-repositories')
        }
        const rows: RepositoryAddRequest[] = repositories.map((row, index) => {
          if (!isRepositoryAddRequest(row)) {
            throw new Error(`repositories[${index}] is not a valid repository add row`)
          }
          return {
            type: row.type,
            source: row.source.trim(),
            ...(row.branch === undefined || row.branch.trim() === '' ? {} : { branch: row.branch.trim() }),
            ...(row.slot === undefined || row.slot.trim() === '' ? {} : { slot: row.slot.trim() }),
          }
        })
        const result = await operations.addRepositories({
          agent,
          repositories: rows,
          signal: exec.signal,
          ...(path === undefined ? {} : { path }),
        })
        const added = result.repositories
          .map(repo => `${repo.slot} (${repo.type}, ${repo.branch})`)
          .join(', ')
        return {
          action,
          message: `Added ${result.repositories.length} repository row(s) to Workspace ${result.workspace.title}: ${added}.`,
          workspace: result.workspace,
          repositories: result.repositories,
        }
      }
      if (action === 'detect') {
        if (path === undefined) throw new Error('path is required for detect: it names the Workspace path to classify')
        const result = await operations.detectEntry({
          path,
          agent,
          signal: exec.signal,
        })
        return {
          action,
          message: result.message,
          entry: result.entry,
          wrote: false,
        }
      }
      if (action === 'inspect') {
        if (path === undefined) throw new Error('path is required for inspect')
        const result = await operations.inspect({
          path,
          agent,
          signal: exec.signal,
        })
        const layout = result.layout
        const repos = layout.repos.length === 0
          ? 'no repository worktrees'
          : layout.repos
            .map(repo => `${repo.slot}@${repo.branch ?? 'unknown'}${repo.listed ? '' : ' (unlisted)'}`)
            .join(', ')
        const warnings = layout.warnings.length === 0 ? '' : ` Warning: ${layout.warnings.join(' ')}`
        return {
          action,
          message: (layout.valid
            ? `Workspace layout valid at ${layout.root}: ${repos}.`
            : `Workspace layout at ${layout.root} is incomplete: missing ${layout.missing.join(', ')}.`) + warnings,
          layout,
        }
      }
      if (action === 'import') {
        if (path === undefined) throw new Error('path is required for import')
        const result = await operations.importWorkspace({
          path,
          ...(title === undefined ? {} : { title }),
          ...(choice === undefined ? {} : { binding: choice }),
          agent,
          signal: exec.signal,
        })
        return {
          action,
          message: `Imported Workspace ${result.workspace.title} at ${result.workspace.root}. `
            + (result.binding === undefined ? '' : bindingMessage(result.binding)),
          workspace: result.workspace,
          ...(result.binding === undefined ? {} : { binding: result.binding }),
        }
      }
      if (action === 'create') {
        if (path === undefined) throw new Error('path is required for create')
        const result = await operations.create({
          path,
          ...(title === undefined ? {} : { title }),
          ...(choice === undefined ? {} : { binding: choice }),
          agent,
          signal: exec.signal,
        })
        return {
          action,
          message: `Created Workspace ${result.workspace.title} at ${result.workspace.root}. `
            + (result.binding === undefined ? '' : bindingMessage(result.binding)),
          workspace: result.workspace,
          ...(result.binding === undefined ? {} : { binding: result.binding }),
        }
      }
      if (action === 'enter') {
        if (path === undefined) throw new Error('path is required for enter')
        const result = await operations.enter({
          path,
          agent,
          signal: exec.signal,
        })
        return {
          action,
          message: `Entered Workspace ${result.workspace.title} at ${result.workspace.root}.`,
          workspace: result.workspace,
        }
      }
      if (action === 'release') {
        if (path === undefined) throw new Error('path is required for release')
        const result = await operations.release({
          path,
          agent,
          signal: exec.signal,
        })
        return {
          action,
          message: `Released Workspace ${result.workspace.title} at ${result.workspace.root}.`,
          workspace: result.workspace,
        }
      }
      throw new Error(`unsupported action ${action}`)
    },
  }))

  guardToolFromWorkers(ctx, {
    toolName: WORKSPACE_TOOL_NAME,
    denialReason: 'Worker (subagent-origin) Sessions cannot use superagent_workspace; Workspace entry and ownership stay with the Domain Lead.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_WORKSPACE_FORBIDDEN' },
  })
}
