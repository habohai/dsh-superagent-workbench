/**
 * Model-facing Workspace entry tool. Every action calls the same Host operation
 * implementation the panel route uses.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { localizeHostText, registerHostTool } from './host-i18n.js'
import type { InitOperations } from './init-operations.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import type { PortfolioControllerOperations } from './portfolio-controller.js'
import { isRepositoryAddRequest } from './repository-add-contract.js'
import type { RepositoryAddRequest } from './repository-add-contract.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const WORKSPACE_TOOL_NAME = 'superagent_workspace'

/** Chinese text for the `superagent_workspace` tool description. */
export const WORKSPACE_TOOL_DESCRIPTION_ZH = "识别、创建、导入、进入、查看、列出、释放一个 Superagent 需求 Workspace，判别一个入口路径的形态（空 / v2 / v1 / 其它）并给出建议动作（detect：只读，不存在按空处理，v1 只允许迁移），向已绑定的 Workspace 批量接入仓库（类型、URL 或本地路径、分支、slot），只读预览从旧 workbench 目录迁移（migrate：返回将建的新 Workspace 与识别出的仓库行，不写任何字节），并在人类确认该预览后按其结果建新 Workspace 并落地仓库（migrate + confirmed: true + 预览返回的 approvalToken：路径须不存在或为空目录，复用 add-repositories 把每行 clone 到根目录 slot，任一行失败整体回滚且不留半成品新 Workspace；旧目录全程只读），归档 / 恢复一个 feature（archive-feature / unarchive-feature；只有绑定该 Workspace 的领域主责、且只有 stage=done 的 feature 可归档），或在人类于领域主责会话调用 /workspace-dispatch 后，把一条可运行需求交给总控（run-requirement；只有绑定该 Workspace 的领域主责；领域主责不出 grant，授权仍归总控）。面板与本工具共用同一套 Host 操作。本工具不能接管已绑定到另一个 Session 的 Workspace；用户必须使用面板上的 \"Take over\" 控件。"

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

const WORKSPACE_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', required: true },
    message: { type: 'string', required: true },
    workspaces: { type: 'array', items: WORKSPACE_SUMMARY_SCHEMA },
    workspace: WORKSPACE_SUMMARY_SCHEMA,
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
  },
} as const

/**
 * Register the plugin's Workspace tool.
 * @param ctx - real DSH Host context.
 * @param operations - shared Workspace operations.
 */
export function registerWorkspaceTools(
  ctx: Context,
  operations: WorkspaceOperations,
  initOperations: InitOperations,
  controller?: Pick<PortfolioControllerOperations, 'runRequirement'>,
): void {
  registerHostTool(ctx, defineTool({
    name: WORKSPACE_TOOL_NAME,
    description: localizeHostText(ctx, 'Recognize, create, import, enter, inspect, list, release, detect the shape of a Workspace entry path (empty / v2 / v1 / other) with a suggested action, preview a migration from an old Workbench directory (migrate; read-only: returns the new Workspace plan and the recognized rows without writing anything), apply that preview after the human confirms it (migrate with confirmed: true and the preview approvalToken: creates the new Workspace at the confirmed missing or empty path and lands every recognized row through add-repositories, all-or-nothing, without writing the old directory), or add repositories to a Superagent requirement Workspace, archive / restore one of its features (archive-feature / unarchive-feature; only the bound Domain Lead, and only a feature in stage done can be archived), or hand one ready requirement to the Portfolio Controller after the human invokes /workspace-dispatch for it in the bound Domain Lead Session (run-requirement; only the bound Domain Lead, and the Domain Lead issues no grant). The panel and this tool share the same Host operations. This tool cannot take over a Workspace bound to another Session; the user must use the panel\'s Take over control.', WORKSPACE_TOOL_DESCRIPTION_ZH),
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
        description: localizeHostText(ctx, 'Display title used when creating, importing or migrating a new Workspace. It must be unique among known Workspaces; a duplicate is refused and asks for a rename.', "创建、导入或迁移新 Workspace 时使用的显示标题。须在已有 Workspace 中唯一；重复时拒绝并要求改名。"),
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
        description: localizeHostText(ctx, 'Feature directory name under .scratch/. Required for the archive-feature, unarchive-feature and run-requirement actions. run-requirement also accepts the bound Workspace qualified id {workspaceTitle}.{feature}.', 'archive-feature、unarchive-feature 与 run-requirement 操作必填：.scratch/ 下的 feature 目录名。run-requirement 也接受绑定 Workspace 的限定 id {workspaceTitle}.{feature}。'),
      },
    },
    output: {
      schema: WORKSPACE_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute({ action, path, title, target, confirmed, approvalToken, repositories, feature }, exec) {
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
            confirmed: true,
            signal: exec.signal,
          })
          return {
            action,
            message: result.message,
            migration: result.preview,
            workspace: result.workspace,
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
          agent,
          signal: exec.signal,
        })
        return {
          action,
          message: `Imported Workspace ${result.workspace.title} at ${result.workspace.root}.`,
          workspace: result.workspace,
        }
      }
      if (action === 'create') {
        if (path === undefined) throw new Error('path is required for create')
        const result = await operations.create({
          path,
          ...(title === undefined ? {} : { title }),
          agent,
          signal: exec.signal,
        })
        let message = `Created Workspace ${result.workspace.title} at ${result.workspace.root}.`
        try {
          const prepared = await initOperations.prepareFromAgent({ agent, signal: exec.signal })
          message += `\n\n${prepared.message}`
          if (prepared.instruction !== undefined) message += `\n\n${prepared.instruction}`
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          message += `\n\nInitialization selection could not start: ${reason}`
        }
        return {
          action,
          message,
          workspace: result.workspace,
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
