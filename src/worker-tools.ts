/**
 * Model-facing Worker dispatch tool. Only a grant-bound run orchestrator may
 * dispatch — a planning Session never does. The official subagent runtime launches a fresh temporary Worker with the
 * validated Task Packet, and this tool records the structured Report back on
 * the Task ticket through T09 operations.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { localizeHostText, registerHostTool } from './host-i18n.js'
import { taskPacketInputParameters } from './task-packet-tools.js'
import type { WorkerOperations } from './worker-operations.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'
import { orchestratorScopes } from './orchestrator.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const WORKER_TOOL_NAME = 'superagent_worker'

/** Chinese text for the `superagent_worker` tool description. */
export const WORKER_TOOL_DESCRIPTION_ZH = "将已校验的 Superagent Task Packet 派发给一个新的临时 Worker。Worker 是新建的 spawn subagent（绝不是 fork），在 Task 根目录（只读 Task 则为 Workspace 根目录）执行，初始输入只接收 Task Packet，并且必须提交包含状态、产物、验证证据、未决问题/风险和延续信息的结构化 Report。本工具等待 Report，校验它，将其追加到 Task 票的 ## Executions 部分下，并推进 Task 执行状态（done Report -> review；blocked/needs-decision/failed 映射到各自状态）。无效或缺失的 Report 会被记为 failed，而不会伪造成功；此处绝不清理 worktree 或分支。只有总控委派、绑定该 grant 的 run 编排者可以调用本工具；规划会话不能派 Worker，Worker 及其辅助子代理也不能。"

const REPORT_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: { type: 'string', required: true },
    artifacts: { type: 'array', required: true, items: { type: 'string' } },
    verification: { type: 'array', required: true, items: { type: 'string' } },
    unresolved: { type: 'array', required: true, items: { type: 'string' } },
    continuation: { type: 'string', required: true },
    commits: { type: 'array', items: { type: 'string' } },
    needs: { type: 'array', items: { type: 'string' } },
  },
} as const

const WORKER_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    message: { type: 'string', required: true },
    workspace: { type: 'string', required: true },
    feature: { type: 'string', required: true },
    taskId: { type: 'string', required: true },
    readOnly: { type: 'boolean', required: true },
    cwd: { type: 'string', required: true },
    worker: { type: 'string', required: true },
    outcome: {
      type: 'string',
      required: true,
      enum: ['done', 'blocked', 'needs-decision', 'failed', 'invalid-report', 'launch-failed'],
    },
    reportStatus: { type: 'string', required: true },
    report: REPORT_OUTPUT_SCHEMA,
    execution: { type: 'string', required: true },
    executionNumber: { type: 'integer', required: true },
  },
} as const

/**
 * Register the plugin's Worker dispatch tool.
 * @param ctx - real DSH Host context.
 * @param operations - shared Worker operations.
 */
export function registerWorkerTools(ctx: Context, operations: WorkerOperations): void {
  registerHostTool(ctx, defineTool({
    name: WORKER_TOOL_NAME,
    description: localizeHostText(ctx, 'Dispatch a validated Superagent Task Packet to a fresh temporary Worker. The Worker is a new spawn subagent (never a fork), executes at the Task root (or the Workspace root for a read-only Task), receives only the Task Packet as initial input, and must submit a structured Report with status, artifacts, verification evidence, unresolved questions/risks, and continuation information. The tool waits for the Report, validates it, appends it under the Task ticket ## Executions section, and moves the Task execution state (done Report -> review; blocked/needs-decision/failed map to their states). Invalid or missing Reports are recorded as failed without faking success; worktrees and branches are never cleaned here. Only a run orchestrator delegated by the Portfolio Controller may call this tool; a planning Session cannot dispatch Workers, and Workers and their auxiliary subagents cannot.', WORKER_TOOL_DESCRIPTION_ZH),
    parameters: taskPacketInputParameters(ctx),
    isConcurrencySafe: () => true,
    output: {
      schema: WORKER_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error('superagent_worker requires a calling Agent (the Workspace planning Session).')
      }
      const result = await operations.dispatch({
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
      return {
        message: result.message,
        workspace: result.workspace,
        feature: result.feature,
        taskId: result.taskId,
        readOnly: result.readOnly,
        cwd: result.cwd,
        worker: result.worker,
        outcome: result.outcome,
        reportStatus: result.reportStatus,
        ...(result.report === undefined ? {} : { report: result.report }),
        execution: result.execution,
        executionNumber: result.executionNumber,
      }
    },
  }))

  guardToolFromWorkers(ctx, {
    toolName: WORKER_TOOL_NAME,
    denialReason: 'Worker (subagent-origin) Sessions cannot use superagent_worker; only the run orchestrator dispatches Workers.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_DISPATCH_FORBIDDEN' },
  })

  // A planning Session keeps its definition and observation authority, but
  // it never dispatches Workers. Only a grant-bound run orchestrator (the
  // role delegated by the Portfolio Controller) may call this tool.
  ctx.tools.guard(exec => {
    if (exec.name !== WORKER_TOOL_NAME) return undefined
    const agent = exec.agent
    if (agent === undefined) return undefined
    if (agent.session.header.origin === 'subagent') return undefined
    if (orchestratorScopes.has(String(agent.id))) return undefined
    return {
      reason: 'A planning Session cannot call superagent_worker: only a run orchestrator delegated by the Portfolio Controller '
        + 'may dispatch Workers. Tickets, acceptance criteria, Context authority and review stay with the planning Session; '
        + 'hand the run to the Portfolio Controller instead.',
      info: { name: 'SuperagentError', code: 'PLANNING_WORKER_FORBIDDEN' },
    }
  })
}
