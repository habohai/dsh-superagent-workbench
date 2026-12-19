/**
 * Model-facing Workspace entry tool. Every action calls the same Host operation
 * implementation the panel route uses.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { localizeHostText, registerHostTool } from './host-i18n.js'
import type { InitOperations } from './init-operations.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const WORKSPACE_TOOL_NAME = 'superagent_workspace'

/** Chinese text for the `superagent_workspace` tool description. */
export const WORKSPACE_TOOL_DESCRIPTION_ZH = "识别、创建、导入、进入、查看、列出或释放一个 Superagent 需求 Workspace。面板与本工具共用同一套 Host 操作。本工具不能接管已绑定到另一个 Session 的 Workspace；用户必须使用面板上的 \"Take over\" 控件。"

const WORKSPACE_SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    root: { type: 'string', required: true },
    title: { type: 'string', required: true },
    initEligible: { type: 'boolean', required: true },
    origin: { type: 'string', required: true },
    mainSessionId: { type: 'string' },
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

const WORKSPACE_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', required: true },
    message: { type: 'string', required: true },
    workspaces: { type: 'array', items: WORKSPACE_SUMMARY_SCHEMA },
    workspace: WORKSPACE_SUMMARY_SCHEMA,
    layout: WORKSPACE_LAYOUT_SCHEMA,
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
): void {
  registerHostTool(ctx, defineTool({
    name: WORKSPACE_TOOL_NAME,
    description: localizeHostText(ctx, 'Recognize, create, import, enter, inspect, list, or release a Superagent requirement Workspace. The panel and this tool share the same Host operations. This tool cannot take over a Workspace bound to another Session; the user must use the panel\'s Take over control.', WORKSPACE_TOOL_DESCRIPTION_ZH),
    parameters: {
      action: {
        type: 'string',
        enum: ['list', 'inspect', 'create', 'import', 'enter', 'release'],
        required: true,
        description: localizeHostText(ctx, 'Workspace operation to perform.', "要执行的 Workspace 操作。"),
      },
      path: {
        type: 'string',
        description: localizeHostText(ctx, 'Workspace directory path. Relative paths resolve from the Session working directory.', "Workspace 目录路径。相对路径从 Session 工作目录解析。"),
      },
      title: {
        type: 'string',
        description: localizeHostText(ctx, 'Display title used when creating a new Workspace.', "创建新 Workspace 时使用的显示标题。"),
      },
    },
    output: {
      schema: WORKSPACE_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute({ action, path, title }, exec) {
      if (action === 'list') {
        const result = await operations.list()
        const message = result.workspaces.length === 0
          ? 'No Workspaces are known to Superagent Workbench.'
          : `${result.workspaces.length} Workspace(s) known to Superagent Workbench:\n`
            + result.workspaces.map(workspace => (
              `- ${workspace.title} (${workspace.root}) — ${workspace.initEligible ? 'new, initialization eligible' : 'existing'}`
              + (workspace.mainSessionId === undefined ? '' : `, main Session ${workspace.mainSessionId}`)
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
    denialReason: 'Worker (subagent-origin) Sessions cannot use superagent_workspace; Workspace entry and ownership stay with the main Session.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_WORKSPACE_FORBIDDEN' },
  })
}
