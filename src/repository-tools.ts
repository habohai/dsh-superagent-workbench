/**
 * Model-facing `superagent_repository` tool: remove one repository worktree
 * from the bound Workspace repository table.
 *
 * The tool is a thin entry point: both the panel's `superagent-workspace`
 * command and this tool call the same `RepositoryRemovalOperations.remove`,
 * so the running/review Task guard and the dirty-worktree guard cannot drift
 * between the two surfaces.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { localizeHostText, registerHostTool } from './host-i18n.js'
import type { RepositoryRemovalOperations } from './repository-removal.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const REPOSITORY_TOOL_NAME = 'superagent_repository'

/** Chinese text for the `superagent_repository` tool description. */
export const REPOSITORY_TOOL_DESCRIPTION_ZH = "移除绑定 Workspace 仓库表里的一个仓库 worktree。开发仓、契约仓、参考仓用同一套护栏：有 running / review 的 Task 引用它，或 worktree 有未提交改动，就以清晰错误拒绝并完整保留现场；两者都通过时删除 worktree 并只移除 WORKSPACE.md 里该仓库的表行，其它仓库与表行不受影响。面板与 Agent 工具共用同一 Host 操作。只有绑定 Workspace 的规划会话可以调用；Worker、总控与编排者被禁用。"

const REPOSITORY_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', required: true },
    message: { type: 'string', required: true },
    workspace: { type: 'string' },
    repo: { type: 'string' },
    type: { type: 'string' },
    worktreePath: { type: 'string' },
    worktreeRemoved: { type: 'boolean' },
    remaining: { type: 'array', items: { type: 'string' } },
  },
} as const

/**
 * Register the model-facing `superagent_repository` tool.
 * @param ctx - real DSH Host context.
 * @param operations - shared guarded repository removal operations.
 */
export function registerRepositoryTools(
  ctx: Context,
  operations: RepositoryRemovalOperations,
): void {
  registerHostTool(ctx, defineTool({
    name: REPOSITORY_TOOL_NAME,
    description: localizeHostText(
      ctx,
      'Remove one repository worktree from the bound Workspace repository table. Development, contract, and reference repositories all use the same guard: refuse with a clear explanation when a running or review Task still references the repository or when its worktree has uncommitted changes, preserving the worktree, its changes, and the table row; otherwise delete the worktree and remove only its WORKSPACE.md table row without touching other repositories or rows. The panel and this tool share the same Host operation. Only the planning Session bound to the Workspace may call this tool; Workers, the Portfolio Controller, and orchestrators are denied.',
      REPOSITORY_TOOL_DESCRIPTION_ZH,
    ),
    parameters: {
      action: {
        type: 'string',
        enum: ['remove'],
        required: true,
        description: localizeHostText(ctx, 'Repository operation to perform: remove one repository worktree and its table row after the shared guards pass.', '要执行的仓库操作：通过共享护栏后移除一个仓库 worktree 及其表行。'),
      },
      repo: {
        type: 'string',
        required: true,
        description: localizeHostText(ctx, 'Repository worktree slot from the WORKSPACE.md repository table (the first column), for example "api".', 'WORKSPACE.md 仓库表里的仓库 worktree 槽位（第一列），例如 "api"。'),
      },
    },
    output: {
      schema: REPOSITORY_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: String(value.message) }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error(`${REPOSITORY_TOOL_NAME} requires a calling Agent (the bound Workspace planning Session).`)
      }
      if (args.action !== 'remove') {
        throw new Error(`Unknown ${REPOSITORY_TOOL_NAME} action: ${String(args.action)}`)
      }
      const result = await operations.remove({
        agent: exec.agent,
        repo: args.repo,
        ...(exec.signal === undefined ? {} : { signal: exec.signal }),
      })
      return {
        action: 'remove',
        message: result.message,
        workspace: result.workspace,
        repo: result.repo,
        type: result.type,
        worktreePath: result.worktreePath,
        worktreeRemoved: result.worktreeRemoved,
        remaining: result.remaining,
      } as never
    },
  }))

  guardToolFromWorkers(ctx, {
    toolName: REPOSITORY_TOOL_NAME,
    denialReason: 'Superagent plugin tool "superagent_repository" is unavailable to Worker subagent Sessions; only the bound Workspace planning Session can remove a repository.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_REPOSITORY_OPERATION_FORBIDDEN' },
  })
}
