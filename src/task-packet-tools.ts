/**
 * Model-facing Task Packet validation tool. Only the bound planning Session may
 * validate a Task Packet; Worker/subagent-origin and non-planning Sessions are
 * rejected through the shared Host operations.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { localizeHostText, registerHostTool } from './host-i18n.js'
import type { TaskPacketOperations } from './task-packet-operations.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const TASK_PACKET_TOOL_NAME = 'superagent_task_packet'

/** Chinese text for the `superagent_task_packet` tool description. */
export const TASK_PACKET_TOOL_DESCRIPTION_ZH = "校验并为 Superagent Task 构建一个临时的 Task Packet。五个固定块是任务契约、按仓库划分的资源、已确认的人工来源上下文事实、权限/工具，以及 Report 交付契约。只有绑定到 Workspace 的规划会话可以调用本工具；Worker/subagent 和非规划会话会被拒绝。Task Packet 不会被持久化：Worker Session 日志才是实际的输入记录。本工具绝不创建任务 worktree、展开资源、更改任务状态或启动 Worker。"

function resourceInputSchema(ctx: Context) {
  return {
  type: 'object',
  additionalProperties: false,
  properties: {
    repo: {
      type: 'string',
      required: true,
      description: localizeHostText(ctx, 'Repository slot from the Workspace repository table (WORKSPACE.md).', "来自 Workspace 仓库表（WORKSPACE.md）的仓库槽位。"),
    },
    writablePaths: {
      type: 'array',
      items: { type: 'string' },
      description: localizeHostText(ctx, 'Allowed write paths relative to this repository task worktree.', "允许的写入路径，相对于该仓库的任务 worktree。"),
    },
    writableModules: {
      type: 'array',
      items: { type: 'string' },
      description: localizeHostText(ctx, 'Allowed write modules or module names within this repository.', "允许写入的模块或该仓库内的模块名。"),
    },
    testEnvironment: {
      type: 'string',
      description: localizeHostText(ctx, 'Test environment for this repository: runtime, toolchain, or a command for the change-relevant tests only. Do not put a full-suite verification command such as `pnpm check` here; the Host runs the configured full verification after integration.', "该仓库的测试环境：运行时、工具链，或只跑本次改动相关测试的命令。不要把 `pnpm check` 之类的全量验证命令放在这里；集成后由 Host 运行配置的全量验证。"),
    },
    testEvidence: {
      type: 'string',
      description: localizeHostText(ctx, 'Existing evidence or baseline result for the change-relevant tests of this repository (not a full-suite verification command).', "该仓库与本次改动相关测试已有的证据或基线结果（不是全量验证命令）。"),
    },
  },
} as const
}

function factInputSchema(ctx: Context) {
  return {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: {
      type: 'string',
      required: true,
      description: localizeHostText(ctx, 'Confirmed human-origin context record id from docs/notes/context.md.', "来自 docs/notes/context.md 的已确认人工来源上下文记录 id。"),
    },
    excerpt: {
      type: 'string',
      description: localizeHostText(ctx, 'Optional necessary excerpt that must match the confirmed record statement.', "可选的必要摘录，必须与已确认记录的陈述匹配。"),
    },
  },
} as const
}

const MODEL_ROUTE_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    provider: { type: 'string', required: true },
    model: { type: 'string', required: true },
    reasoningEffort: { type: 'string' },
  },
} as const

function permissionsInputSchema(ctx: Context) {
  return {
  type: 'object',
  additionalProperties: false,
  properties: {
    tools: {
      type: 'array',
      required: true,
      items: { type: 'string' },
      description: localizeHostText(ctx, 'Inherited tools allowed for this Worker; structured_output is added by the runtime.', "允许该 Worker 使用的继承工具；structured_output 由运行时添加。"),
    },
    skills: {
      type: 'array',
      required: true,
      items: { type: 'string' },
      description: localizeHostText(ctx, 'Skill ids supplied as Task Packet guidance (may be empty).', "作为 Task Packet 指引提供的 skill id（可以为空）。"),
    },
    readBoundary: {
      type: 'array',
      required: true,
      items: { type: 'string' },
      description: localizeHostText(ctx, 'What the Worker may read.', "Worker 可以读取的内容。"),
    },
    writeBoundary: {
      type: 'array',
      required: true,
      items: { type: 'string' },
      description: localizeHostText(ctx, 'What the Worker may write.', "Worker 可以写入的内容。"),
    },
    whenToReportOrAsk: {
      type: 'array',
      required: true,
      items: { type: 'string' },
      description: localizeHostText(ctx, 'When the Worker reports back or asks a question instead of expanding scope.', "Worker 何时应回报或提问，而不是扩大范围。"),
    },
    modelRoute: MODEL_ROUTE_INPUT_SCHEMA,
  },
} as const
}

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
    contractTag: { type: 'string' },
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
export function taskPacketInputParameters(ctx: Context) {
  return {
  feature: {
    type: 'string',
    required: true,
    description: localizeHostText(ctx, 'Feature directory name under .scratch/ whose issues/ tickets define the Task.', ".scratch/ 下的 feature 目录名，其 issues/ 的票定义该 Task。"),
  },
  task: {
    type: 'string',
    required: true,
    description: localizeHostText(ctx, 'Feature-qualified task id <feature>/<NN> (or <NN> within the feature).', "带 feature 限定的 task id <feature>/<NN>（或在 feature 内使用 <NN>）。"),
  },
  goal: {
    type: 'string',
    required: true,
    description: localizeHostText(ctx, 'One-sentence task goal for the Worker.', "给 Worker 的一句话任务目标。"),
  },
  acceptance: {
    type: 'array',
    required: true,
    items: { type: 'string' },
    description: localizeHostText(ctx, 'Non-empty acceptance criteria for this execution.', "本次执行的非空验收标准。"),
  },
  nonGoals: {
    type: 'array',
    required: true,
    items: { type: 'string' },
    description: localizeHostText(ctx, 'Non-empty explicit non-goals that bound the task.', "约束该任务的非空显式非目标。"),
  },
  readOnly: {
    type: 'boolean',
    description: localizeHostText(ctx, 'Explicitly mark a read-only Task with no write repositories or task worktrees.', "显式将 Task 标记为只读，不包含写入仓库或任务 worktree。"),
  },
  repos: {
    type: 'array',
    required: true,
    items: resourceInputSchema(ctx),
    description: localizeHostText(ctx, 'Assigned repositories. A write Task requires at least one; a read-only Task may list read-only repositories.', "已分配的仓库。写入型 Task 至少需要一个；只读 Task 可以列出只读仓库。"),
  },
  facts: {
    type: 'array',
    items: factInputSchema(ctx),
    description: localizeHostText(ctx, 'Confirmed human-origin context record references (id, optional matching excerpt).', "已确认人工来源上下文记录的引用（id，可选匹配摘录）。"),
  },
  permissions: {
    ...permissionsInputSchema(ctx),
    required: true,
  },
} as const
}

/**
 * Register the plugin's Task Packet validation tool.
 * @param ctx - real DSH Host context.
 * @param operations - shared Task Packet operations.
 */
export function registerTaskPacketTools(ctx: Context, operations: TaskPacketOperations): void {
  registerHostTool(ctx, defineTool({
    name: TASK_PACKET_TOOL_NAME,
    description: localizeHostText(ctx, 'Validate and build a transient Task Packet for a Superagent Task. The five fixed blocks are task contract, per-repository resources, confirmed human-origin context facts, permissions/tools, and the Report delivery contract. Only the planning Session bound to the Workspace may call this tool; Worker/subagent and non-planning Sessions are rejected. A Task Packet is not persisted: the Worker Session log is the actual input record. This tool never creates task worktrees, expands resources, changes task state, or starts a Worker.', TASK_PACKET_TOOL_DESCRIPTION_ZH),
    parameters: taskPacketInputParameters(ctx),
    output: {
      schema: TASK_PACKET_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error('superagent_task_packet requires a calling Agent (the Workspace planning Session).')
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
    denialReason: 'Worker (subagent-origin) Sessions cannot use superagent_task_packet; Task Packets are validated and dispatched by the planning Session.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_TASK_PACKET_FORBIDDEN' },
  })
}
