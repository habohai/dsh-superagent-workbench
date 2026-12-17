/**
 * Model-facing Task Packet validation tool. Only the bound main Session may
 * validate a Task Packet; Worker/subagent-origin and non-main Sessions are
 * rejected through the shared Host operations.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { registerHostTool } from './host-i18n.js'
import type { TaskPacketOperations } from './task-packet-operations.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const TASK_PACKET_TOOL_NAME = 'superagent_task_packet'

const RESOURCE_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    repo: {
      type: 'string',
      required: true,
      description: 'Repository slot from the Workspace repository table (WORKSPACE.md).',
    },
    writablePaths: {
      type: 'array',
      items: { type: 'string' },
      description: 'Allowed write paths relative to this repository task worktree.',
    },
    writableModules: {
      type: 'array',
      items: { type: 'string' },
      description: 'Allowed write modules or module names within this repository.',
    },
    testEnvironment: {
      type: 'string',
      description: 'Test environment or command for this repository.',
    },
    testEvidence: {
      type: 'string',
      description: 'Existing evidence or baseline verification for this repository.',
    },
  },
} as const

const FACT_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: {
      type: 'string',
      required: true,
      description: 'Confirmed human-origin context record id from docs/notes/context.md.',
    },
    excerpt: {
      type: 'string',
      description: 'Optional necessary excerpt that must match the confirmed record statement.',
    },
  },
} as const

const MODEL_ROUTE_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    provider: { type: 'string', required: true },
    model: { type: 'string', required: true },
    reasoningEffort: { type: 'string' },
  },
} as const

const PERMISSIONS_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    tools: {
      type: 'array',
      required: true,
      items: { type: 'string' },
      description: 'Inherited tools allowed for this Worker; structured_output is added by the runtime.',
    },
    skills: {
      type: 'array',
      required: true,
      items: { type: 'string' },
      description: 'Skill ids supplied as Task Packet guidance (may be empty).',
    },
    readBoundary: {
      type: 'array',
      required: true,
      items: { type: 'string' },
      description: 'What the Worker may read.',
    },
    writeBoundary: {
      type: 'array',
      required: true,
      items: { type: 'string' },
      description: 'What the Worker may write.',
    },
    whenToReportOrAsk: {
      type: 'array',
      required: true,
      items: { type: 'string' },
      description: 'When the Worker reports back or asks a question instead of expanding scope.',
    },
    modelRoute: MODEL_ROUTE_INPUT_SCHEMA,
  },
} as const

const CONTRACT_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    title: { type: 'string', required: true },
    goal: { type: 'string', required: true },
    acceptance: { type: 'array', required: true, items: { type: 'string' } },
    nonGoals: { type: 'array', required: true, items: { type: 'string' } },
  },
} as const

const RESOURCE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    repo: { type: 'string', required: true },
    requirementWorktree: { type: 'string', required: true },
    taskWorktree: { type: 'string' },
    branch: { type: 'string' },
    baseline: { type: 'string' },
    writablePaths: { type: 'array', required: true, items: { type: 'string' } },
    writableModules: { type: 'array', required: true, items: { type: 'string' } },
    testEnvironment: { type: 'string' },
    testEvidence: { type: 'string' },
  },
} as const

const CONTEXT_FILES_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    directory: { type: 'string', required: true },
    ticket: { type: 'string', required: true },
    specExcerpt: { type: 'string', required: true },
    facts: { type: 'string', required: true },
    contracts: { type: 'string', required: true },
  },
} as const

const RESOURCES_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    readOnly: { type: 'boolean', required: true },
    repos: { type: 'array', required: true, items: RESOURCE_OUTPUT_SCHEMA },
    context: { ...CONTEXT_FILES_OUTPUT_SCHEMA, required: true },
  },
} as const

const FACT_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    path: { type: 'string', required: true },
  },
} as const

const MODEL_ROUTE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    provider: { type: 'string', required: true },
    model: { type: 'string', required: true },
    reasoningEffort: { type: 'string' },
  },
} as const

const PERMISSIONS_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    tools: { type: 'array', required: true, items: { type: 'string' } },
    skills: { type: 'array', required: true, items: { type: 'string' } },
    readBoundary: { type: 'array', required: true, items: { type: 'string' } },
    writeBoundary: { type: 'array', required: true, items: { type: 'string' } },
    whenToReportOrAsk: { type: 'array', required: true, items: { type: 'string' } },
    modelRoute: MODEL_ROUTE_OUTPUT_SCHEMA,
  },
} as const

const REGRESSION_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    protocolReference: { type: 'string', required: true },
    protocolSteps: { type: 'array', required: true, items: { type: 'string' } },
    phenomenon: { type: 'string' },
    reproduction: { type: 'string' },
    expected: { type: 'string' },
    actual: { type: 'string' },
    requirements: {
      type: 'object',
      required: true,
      additionalProperties: false,
      properties: {
        reproductionEvidence: { type: 'string', required: true },
        postFixResult: { type: 'string', required: true },
      },
    },
  },
} as const

const DELIVERY_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    report: {
      type: 'object',
      required: true,
      additionalProperties: false,
      properties: {
        tool: { type: 'string', required: true },
        fields: { type: 'array', required: true, items: { type: 'string' } },
        statuses: { type: 'array', required: true, items: { type: 'string' } },
        rules: { type: 'array', required: true, items: { type: 'string' } },
      },
    },
  },
} as const

const PACKET_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    contract: { ...CONTRACT_OUTPUT_SCHEMA, required: true },
    resources: { ...RESOURCES_OUTPUT_SCHEMA, required: true },
    context: { ...CONTEXT_FILES_OUTPUT_SCHEMA, required: true },
    facts: { type: 'array', required: true, items: FACT_OUTPUT_SCHEMA },
    permissions: { ...PERMISSIONS_OUTPUT_SCHEMA, required: true },
    regression: REGRESSION_OUTPUT_SCHEMA,
    delivery: { ...DELIVERY_OUTPUT_SCHEMA, required: true },
  },
} as const

const TASK_PACKET_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    message: { type: 'string', required: true },
    workspace: { type: 'string', required: true },
    feature: { type: 'string', required: true },
    taskId: { type: 'string', required: true },
    readOnly: { type: 'boolean', required: true },
    cwd: { type: 'string', required: true },
    context: { ...CONTEXT_FILES_OUTPUT_SCHEMA, required: true },
    packet: { ...PACKET_OUTPUT_SCHEMA, required: true },
    markdown: { type: 'string', required: true },
  },
} as const

/**
 * Model-facing Task Packet input parameters, shared by the validation tool and
 * the Worker dispatch tool so both validate the same five-block input instead
 * of maintaining two drifting schemas.
 */
export const TASK_PACKET_INPUT_PARAMETERS = {
  feature: {
    type: 'string',
    required: true,
    description: 'Feature directory name under .scratch/ whose issues/ tickets define the Task.',
  },
  task: {
    type: 'string',
    required: true,
    description: 'Feature-qualified task id <feature>/<NN> (or <NN> within the feature).',
  },
  goal: {
    type: 'string',
    required: true,
    description: 'One-sentence task goal for the Worker.',
  },
  acceptance: {
    type: 'array',
    required: true,
    items: { type: 'string' },
    description: 'Non-empty acceptance criteria for this execution.',
  },
  nonGoals: {
    type: 'array',
    required: true,
    items: { type: 'string' },
    description: 'Non-empty explicit non-goals that bound the task.',
  },
  readOnly: {
    type: 'boolean',
    description: 'Explicitly mark a read-only Task with no write repositories or task worktrees.',
  },
  repos: {
    type: 'array',
    required: true,
    items: RESOURCE_INPUT_SCHEMA,
    description: 'Assigned repositories. A write Task requires at least one; a read-only Task may list read-only repositories.',
  },
  facts: {
    type: 'array',
    items: FACT_INPUT_SCHEMA,
    description: 'Confirmed human-origin context record references (id, optional matching excerpt).',
  },
  permissions: {
    ...PERMISSIONS_INPUT_SCHEMA,
    required: true,
  },
} as const

/**
 * Register the plugin's Task Packet validation tool.
 * @param ctx - real DSH Host context.
 * @param operations - shared Task Packet operations.
 */
export function registerTaskPacketTools(ctx: Context, operations: TaskPacketOperations): void {
  registerHostTool(ctx, defineTool({
    name: TASK_PACKET_TOOL_NAME,
    description: 'Validate and build a transient Task Packet for a Superagent Task. The five fixed blocks are task contract, per-repository resources, confirmed human-origin context facts, permissions/tools, and the Report delivery contract. Only the main Session bound to the Workspace may call this tool; Worker/subagent and non-main Sessions are rejected. A Task Packet is not persisted: the Worker Session log is the actual input record. This tool never creates task worktrees, expands resources, changes task state, or starts a Worker.',
    parameters: TASK_PACKET_INPUT_PARAMETERS,
    output: {
      schema: TASK_PACKET_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error('superagent_task_packet requires a calling Agent (the Workspace main Session).')
      }
      const result = await operations.validate({
        agent: exec.agent,
        feature: args.feature,
        task: args.task,
        goal: args.goal,
        acceptance: args.acceptance,
        nonGoals: args.nonGoals,
        ...(args.readOnly === undefined ? {} : { readOnly: args.readOnly }),
        repos: args.repos,
        ...(args.facts === undefined ? {} : { facts: args.facts }),
        permissions: args.permissions,
        signal: exec.signal,
      })
      const mode = result.readOnly ? 'read-only Task' : 'write Task'
      return {
        ...result,
        message: `Validated Task Packet for ${result.taskId} (${mode}, cwd ${result.cwd}) with five blocks and the context subset at ${result.context.directory}; no Worker was started.`,
      }
    },
  }))

  guardToolFromWorkers(ctx, {
    toolName: TASK_PACKET_TOOL_NAME,
    denialReason: 'Worker (subagent-origin) Sessions cannot use superagent_task_packet; Task Packets are validated and dispatched by the main Session.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_TASK_PACKET_FORBIDDEN' },
  })
}
