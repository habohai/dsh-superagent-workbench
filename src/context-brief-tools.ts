/**
 * Model-facing read-only context brief tool for the bound Domain Lead.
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
export const CONTEXT_BRIEF_TOOL_DESCRIPTION_ZH = "读取已绑定 Workspace 的当前有界上下文 brief：Workspace 标识与路径、仓库及当前分支、关键文档与完整索引指针，以及最多五条最近已确认 / 待补 Context 记录（不超过 500 token）。只读，不注入、不唤醒 Session、不更改工作目录或文件。只有绑定的领域主责可调用；Worker 与 subagent 永远不可用。"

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
    description: localizeHostText(ctx, "Read the current bounded context brief for the bound Workspace: Workspace identity and path, repositories and current branches, key documents with the complete index pointer, and at most the five most recent confirmed or pending context records within 500 tokens. Read-only: it does not inject, wake the Session, change the working directory or write files. Only the bound Domain Lead may call it; Workers and subagents never get it.", CONTEXT_BRIEF_TOOL_DESCRIPTION_ZH),
    isConcurrencySafe: () => true,
    parameters: {},
    output: {
      schema: BRIEF_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.brief }],
    },
    async execute(_args, exec) {
      if (exec.agent === undefined) {
        throw new Error('superagent_context_brief requires a calling Agent (the bound Workspace Domain Lead).')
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
    denialReason: 'Worker (subagent-origin) Sessions never receive the context brief or its read-only tool; only the bound Domain Lead can read the context brief.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_CONTEXT_BRIEF_FORBIDDEN' },
  })
}
