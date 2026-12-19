/**
 * Model-facing context-record write tool.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { localizeHostText, registerHostTool } from './host-i18n.js'
import type { ContextOperations } from './context-operations.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const CONTEXT_TOOL_NAME = 'superagent_context'

/** Chinese text for the `superagent_context` tool description. */
export const CONTEXT_TOOL_DESCRIPTION_ZH = "向已绑定 Workspace 的上下文台账（docs/notes/context.md）追加持久的上下文记录。只有已绑定的规划会话可以写入。使用 supersedes 可在同一次写入中原子地将较早记录标记为已取代；历史记录永不删除。Agent 推断的记录不能被确认，也不能取代已确认的记录。"

function scopeSchema(ctx: Context) {
  return {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: {
      type: 'string',
      enum: ['repo', 'module', 'doc'],
      required: true,
      description: localizeHostText(ctx, 'Impact scope kind: repository, module, or document.', "影响范围类型：repository、module 或 document。"),
    },
    value: {
      type: 'string',
      required: true,
      description: localizeHostText(ctx, 'Repository slot, module name, or document path.', "仓库槽位、模块名或文档路径。"),
    },
  },
} as const
}

const CONTEXT_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    ledgerPath: { type: 'string', required: true },
    status: { type: 'string', required: true },
    superseded: { type: 'array', required: true, items: { type: 'string' } },
    message: { type: 'string', required: true },
  },
} as const

/**
 * Register the plugin's context-record tool.
 * @param ctx - real DSH Host context.
 * @param operations - context record operations.
 */
export function registerContextTools(ctx: Context, operations: ContextOperations): void {
  registerHostTool(ctx, defineTool({
    name: CONTEXT_TOOL_NAME,
    description: localizeHostText(ctx, 'Append a durable context record to the bound Workspace ledger (docs/notes/context.md). Only the bound planning Session may write. Use supersedes to atomically mark older records superseded; history is never deleted. Agent-inferred records cannot be confirmed and cannot supersede a confirmed record.', CONTEXT_TOOL_DESCRIPTION_ZH),
    isConcurrencySafe: () => true,
    parameters: {
      id: {
        type: 'string',
        required: true,
        description: localizeHostText(ctx, 'Stable record id matching ^[a-z0-9][a-z0-9._-]{0,63}$ and unused in the ledger.', "稳定的记录 id，匹配 ^[a-z0-9][a-z0-9._-]{0,63}$ 且在台账中未被使用。"),
      },
      date: {
        type: 'string',
        required: true,
        description: localizeHostText(ctx, 'Record date in YYYY-MM-DD form.', "记录日期，格式为 YYYY-MM-DD。"),
      },
      author: {
        type: 'string',
        required: true,
        description: localizeHostText(ctx, 'Source or author of the record, such as user or workspace-init.', "记录的来源或作者，例如 user 或 workspace-init。"),
      },
      origin: {
        type: 'string',
        enum: ['human-confirmed', 'agent-inferred'],
        required: true,
        description: localizeHostText(ctx, 'Whether the record comes from a human confirmation or an agent inference.', "记录来自人工确认还是 Agent 推断。"),
      },
      status: {
        type: 'string',
        enum: ['pending', 'confirmed', 'superseded'],
        required: true,
        description: localizeHostText(ctx, 'Record status. confirmed requires human-confirmed origin; a newly appended record cannot already be superseded.', "记录状态。confirmed 要求来源为人工确认；新追加的记录不能已经处于 superseded 状态。"),
      },
      scope: {
        type: 'array',
        required: true,
        description: localizeHostText(ctx, 'Non-empty impact scope entries (repo/module/doc).', "非空的影响范围条目（repo/module/doc）。"),
        items: scopeSchema(ctx),
      },
      statement: {
        type: 'string',
        required: true,
        description: localizeHostText(ctx, 'The durable decision or open question statement.', "持久的决策或未决问题陈述。"),
      },
      openQuestions: {
        type: 'array',
        description: localizeHostText(ctx, 'Open questions carried by the record.', "该记录携带的未决问题。"),
        items: { type: 'string' },
      },
      supersedes: {
        type: 'array',
        description: localizeHostText(ctx, 'Existing record ids to mark superseded atomically in the same write.', "要在同一次写入中原子标记为已取代的现有记录 id。"),
        items: { type: 'string' },
      },
      links: {
        type: 'array',
        description: localizeHostText(ctx, 'Links supporting the record.', "支持该记录的链接。"),
        items: { type: 'string' },
      },
    },
    output: {
      schema: CONTEXT_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error('superagent_context requires a calling Agent.')
      }
      const result = await operations.append({
        agent: exec.agent,
        record: {
          id: args.id,
          date: args.date,
          author: args.author,
          origin: args.origin,
          status: args.status,
          scope: args.scope.map(entry => ({ kind: entry.kind, value: entry.value })),
          statement: args.statement,
          ...(args.openQuestions === undefined ? {} : { openQuestions: args.openQuestions }),
          ...(args.supersedes === undefined ? {} : { supersedes: args.supersedes }),
          ...(args.links === undefined ? {} : { links: args.links }),
        },
        signal: exec.signal,
      })
      const superseded = result.supersededIds.length === 0
        ? ''
        : ` Superseded: ${result.supersededIds.join(', ')}.`
      return {
        id: result.record.id,
        ledgerPath: result.ledgerPath,
        status: result.record.status,
        superseded: result.supersededIds,
        message: `Appended context record ${result.record.id} (${result.record.status}) to ${result.ledgerPath}.${superseded}`,
      }
    },
  }))

  guardToolFromWorkers(ctx, {
    toolName: CONTEXT_TOOL_NAME,
    denialReason: 'Worker (subagent-origin) Sessions cannot use superagent_context; only the bound planning Session can write context records.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_CONTEXT_FORBIDDEN' },
  })
}
