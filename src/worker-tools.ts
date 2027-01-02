/**
 * Model-facing Worker dispatch tool. Only a grant-bound run orchestrator may
 * dispatch — a Domain Lead never does. The official subagent runtime launches a fresh temporary Worker with the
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
export const WORKER_TOOL_DESCRIPTION_ZH = "把已校验的 Task Packet 派发给新的临时 Worker：新 spawn subagent（绝不是 fork），在 Task 根目录（只读 Task 为 Workspace 根目录）执行，初始输入只含 Task Packet，并要求提交结构化 Report。工具等待、校验 Report，写入票的 Executions 并推进执行状态；无效或缺失记为 failed，绝不伪造成功，也不清理 worktree / 分支。只有总控委派、绑定该 grant 的 run 编排者可调用；领域主责与 Worker 不可用。"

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
    description: localizeHostText(ctx, "Dispatch one validated Superagent Task Packet to a fresh temporary Worker: a new spawn subagent (never a fork) at the Task root (or the Workspace root for a read-only Task), with the Task Packet as its initial input and a structured Report as its required output. The tool waits, validates the Report, appends it to the ticket's Executions and advances execution; an invalid or missing Report is failed, never faked success, and worktrees and branches are kept. It never cleans up successful Tasks or integrates. Only the run orchestrator delegated by the Portfolio Controller with a grant bound to it may call it; Domain Lead and Worker cannot.", WORKER_TOOL_DESCRIPTION_ZH),
    parameters: taskPacketInputParameters(ctx),
    isConcurrencySafe: () => true,
    output: {
      schema: WORKER_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error('superagent_worker requires a calling Agent (the Workspace Domain Lead).')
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

  // A Domain Lead keeps its definition and observation authority, but
  // it never dispatches Workers. Only a grant-bound run orchestrator (the
  // role delegated by the Portfolio Controller) may call this tool.
  ctx.tools.guard(exec => {
    if (exec.name !== WORKER_TOOL_NAME) return undefined
    const agent = exec.agent
    if (agent === undefined) return undefined
    if (agent.session.header.origin === 'subagent') return undefined
    if (orchestratorScopes.has(String(agent.id))) return undefined
    return {
      reason: 'A Domain Lead cannot call superagent_worker: only a run orchestrator delegated by the Portfolio Controller '
        + 'may dispatch Workers. Tickets, acceptance criteria, Context authority and review stay with the Domain Lead; '
        + 'hand the run to the Portfolio Controller instead.',
      info: { name: 'SuperagentError', code: 'PLANNING_WORKER_FORBIDDEN' },
    }
  })
}
