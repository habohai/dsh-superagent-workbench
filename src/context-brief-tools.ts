/**
 * Model-facing read-only context brief tool for the bound planning Session.
 * It rebuilds the same filtered, budgeted brief the injection path uses and
 * never injects, wakes, or writes. Workers never receive the tool.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { localizeHostText, registerHostTool } from './host-i18n.js'
import type { ContextBriefOperations } from './context-brief-operations.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const CONTEXT_BRIEF_TOOL_NAME = 'superagent_context_brief'

/** Chinese text for the `superagent_context_brief` tool description. */
export const CONTEXT_BRIEF_TOOL_DESCRIPTION_ZH = "读取已绑定 Workspace 的当前有界上下文 brief：Workspace 标识与路径、仓库及当前分支、带完整索引指针的关键文档，以及最多五条最近的已确认或待补上下文记录（不超过 500 token）。只读：不会注入、唤醒 Session、更改工作目录或写入文件。只有已绑定的规划会话可以调用本工具；Worker/subagent Session 永远不会获得它。"

const BRIEF_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    workspaceRoot: { type: 'string', required: true },
    brief: { type: 'string', required: true },
    tokens: { type: 'integer', required: true },
  },
} as const

/**
 * Register the plugin's read-only context brief tool.
 * @param ctx - real DSH Host context.
 * @param operations - context brief operations.
 */
export function registerContextBriefTools(ctx: Context, operations: ContextBriefOperations): void {
  registerHostTool(ctx, defineTool({
    name: CONTEXT_BRIEF_TOOL_NAME,
    description: localizeHostText(ctx, 'Read the current bounded context brief for the bound Workspace: Workspace identity and path, repositories and current branches, key documents with the complete index pointer, and at most the five most recent confirmed or pending context records within 500 tokens. Read-only: it does not inject, wake the Session, change the working directory, or write files. Only the bound planning Session may call this tool; Worker/subagent Sessions never receive it.', CONTEXT_BRIEF_TOOL_DESCRIPTION_ZH),
    isConcurrencySafe: () => true,
    parameters: {},
    output: {
      schema: BRIEF_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.brief }],
    },
    async execute(_args, exec) {
      if (exec.agent === undefined) {
        throw new Error('superagent_context_brief requires a calling Agent (the bound Workspace planning Session).')
      }
      const result = await operations.get({ agent: exec.agent, signal: exec.signal })
      return {
        workspaceRoot: result.workspaceRoot,
        brief: result.text,
        tokens: result.tokens,
      }
    },
  }))

  guardToolFromWorkers(ctx, {
    toolName: CONTEXT_BRIEF_TOOL_NAME,
    denialReason: 'Worker (subagent-origin) Sessions never receive the context brief or its read-only tool; only the bound planning Session can read the context brief.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_CONTEXT_BRIEF_FORBIDDEN' },
  })
}
