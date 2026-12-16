/**
 * Model-facing context-record write tool.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { registerHostTool } from './host-i18n.js'
import type { ContextOperations } from './context-operations.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const CONTEXT_TOOL_NAME = 'superagent_context'

const SCOPE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: {
      type: 'string',
      enum: ['repo', 'module', 'doc'],
      required: true,
      description: 'Impact scope kind: repository, module, or document.',
    },
    value: {
      type: 'string',
      required: true,
      description: 'Repository slot, module name, or document path.',
    },
  },
} as const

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
    description: 'Append a durable context record to the bound Workspace ledger (docs/notes/context.md). Only the bound main Session may write. Use supersedes to atomically mark older records superseded; history is never deleted. Agent-inferred records cannot be confirmed and cannot supersede a confirmed record.',
    isConcurrencySafe: () => true,
    parameters: {
      id: {
        type: 'string',
        required: true,
        description: 'Stable record id matching ^[a-z0-9][a-z0-9._-]{0,63}$ and unused in the ledger.',
      },
      date: {
        type: 'string',
        required: true,
        description: 'Record date in YYYY-MM-DD form.',
      },
      author: {
        type: 'string',
        required: true,
        description: 'Source or author of the record, such as user or workspace-init.',
      },
      origin: {
        type: 'string',
        enum: ['human-confirmed', 'agent-inferred'],
        required: true,
        description: 'Whether the record comes from a human confirmation or an agent inference.',
      },
      status: {
        type: 'string',
        enum: ['pending', 'confirmed', 'superseded'],
        required: true,
        description: 'Record status. confirmed requires human-confirmed origin; a newly appended record cannot already be superseded.',
      },
      scope: {
        type: 'array',
        required: true,
        description: 'Non-empty impact scope entries (repo/module/doc).',
        items: SCOPE_SCHEMA,
      },
      statement: {
        type: 'string',
        required: true,
        description: 'The durable decision or open question statement.',
      },
      openQuestions: {
        type: 'array',
        description: 'Open questions carried by the record.',
        items: { type: 'string' },
      },
      supersedes: {
        type: 'array',
        description: 'Existing record ids to mark superseded atomically in the same write.',
        items: { type: 'string' },
      },
      links: {
        type: 'array',
        description: 'Links supporting the record.',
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
    denialReason: 'Worker (subagent-origin) Sessions cannot use superagent_context; only the bound main Session can write context records.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_CONTEXT_FORBIDDEN' },
  })
}
