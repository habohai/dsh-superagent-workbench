/**
 * Model-facing Host-restart / plugin-reload recovery tool.
 *
 * Only the bound planning Session may invoke recovery; Workers are denied. The
 * tool applies valid final Worker Reports through the shared T12/T09 rules and
 * never dispatches a Worker, merges, or cleans up.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { localizeHostText, registerHostTool } from './host-i18n.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'
import type { RunRecoveryOperations } from './run-recovery-operations.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const RUN_RECOVERY_TOOL_NAME = 'superagent_recover'

/** Chinese text for the `superagent_recover` tool description. */
export const RUN_RECOVERY_TOOL_DESCRIPTION_ZH = "在 Host 重启或插件重载后，恢复被中断的 Superagent 运行中 Task。扫描已绑定 Workspace 的 feature，查找持久化执行为 running 且带有 Worker Session 引用的 Task，读取权威的 Worker Session 日志，校验最终结构化 Report，并应用它：有效的 Report 会被追加并按 T12 规则映射（done -> review，blocked/needs-decision/failed -> 各自状态）；无效或缺失的 Report 会将 Task 记为 failed。恢复是幂等的，会跳过已完成或未处于运行中的 Task，并且绝不派发第二个 Worker、合并、回滚合并、更改 triage Status 或清理 worktree、分支或未提交内容。结果会列出每个保留的现场以及人工后续跟进条件。只有已绑定的规划会话可以调用本工具；Worker 不能。"

const RECOVERY_TASK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    taskId: { type: 'string', required: true },
    title: { type: 'string', required: true },
    worker: { type: 'string', required: true },
    previousExecution: { type: 'string', required: true },
    execution: { type: 'string', required: true },
    outcome: { type: 'string', required: true, enum: ['recorded', 'failed'] },
    reportStatus: { type: 'string', required: true },
    executionNumber: { type: 'integer' },
    problem: { type: 'string' },
    contextRecordId: { type: 'string' },
    partialIntegration: { type: 'boolean', required: true },
    alreadyIntegratedRepos: { type: 'array', required: true, items: { type: 'string' } },
    pendingIntegrationRepos: { type: 'array', required: true, items: { type: 'string' } },
    preservedTaskRoot: { type: 'string', required: true },
    preservedBranch: { type: 'string', required: true },
    followUp: { type: 'array', required: true, items: { type: 'string' } },
    message: { type: 'string', required: true },
  },
} as const

const RECOVERY_SKIPPED_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    taskId: { type: 'string', required: true },
    execution: { type: 'string', required: true },
    reason: { type: 'string', required: true },
  },
} as const

const RECOVERY_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    message: { type: 'string', required: true },
    workspace: { type: 'string', required: true },
    feature: { type: 'string', required: true },
    runningTaskIds: { type: 'array', required: true, items: { type: 'string' } },
    tasks: { type: 'array', required: true, items: RECOVERY_TASK_SCHEMA },
    skipped: { type: 'array', required: true, items: RECOVERY_SKIPPED_SCHEMA },
    warnings: { type: 'array', required: true, items: { type: 'string' } },
    runStateReconciled: { type: 'boolean', required: true },
  },
} as const

/**
 * Register the plugin's recovery tool.
 * @param ctx - real DSH Host context.
 * @param operations - recovery operations bound to the real Host.
 */
export function registerRunRecoveryTools(ctx: Context, operations: RunRecoveryOperations): void {
  registerHostTool(ctx, defineTool({
    name: RUN_RECOVERY_TOOL_NAME,
    description: localizeHostText(ctx, 'Recover interrupted Superagent running Tasks after a Host restart or plugin reload. '
      + 'Scans the bound Workspace feature for Tasks whose persisted execution is running with a Worker Session reference, '
      + 'reads the authoritative Worker Session log, validates the final structured Report, and applies it: a valid Report is appended and mapped by the T12 rules (done -> review, blocked/needs-decision/failed -> their states); '
      + 'an invalid or missing Report records the Task as failed. Recovery is idempotent, skips Tasks that are already done or otherwise not running, and never dispatches a second Worker, merges, rolls back a merge, changes triage Status, or cleans up worktrees, branches, or uncommitted content. '
      + 'The result names every preserved scene and the human follow-up condition. Only the bound planning Session may call this tool; Workers cannot.', RUN_RECOVERY_TOOL_DESCRIPTION_ZH),
    parameters: {
      feature: {
        type: 'string',
        description: localizeHostText(ctx, 'Feature directory name under .scratch/. Omit only when the Workspace has exactly one feature.', ".scratch/ 下的 feature 目录名。仅当 Workspace 恰好只有一个 feature 时可省略。"),
      },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: RECOVERY_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error('superagent_recover requires a calling Agent (the Workspace planning Session).')
      }
      return await operations.recover({
        agent: exec.agent,
        ...(args.feature === undefined ? {} : { feature: args.feature }),
        signal: exec.signal,
      })
    },
  }))

  guardToolFromWorkers(ctx, {
    toolName: RUN_RECOVERY_TOOL_NAME,
    denialReason: 'Worker (subagent-origin) Sessions cannot use superagent_recover; only the bound planning Session can recover interrupted Tasks.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_RECOVERY_FORBIDDEN' },
  })
}
