/**
 * Model-facing Host-restart / plugin-reload recovery tool.
 *
 * Only the bound main Session may invoke recovery; Workers are denied. The
 * tool applies valid final Worker Reports through the shared T12/T09 rules and
 * never dispatches a Worker, merges, or cleans up.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { registerHostTool } from './host-i18n.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'
import type { RunRecoveryOperations } from './run-recovery-operations.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const RUN_RECOVERY_TOOL_NAME = 'superagent_recover'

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
    description: 'Recover interrupted Superagent running Tasks after a Host restart or plugin reload. '
      + 'Scans the bound Workspace feature for Tasks whose persisted execution is running with a Worker Session reference, '
      + 'reads the authoritative Worker Session log, validates the final structured Report, and applies it: a valid Report is appended and mapped by the T12 rules (done -> review, blocked/needs-decision/failed -> their states); '
      + 'an invalid or missing Report records the Task as failed. Recovery is idempotent, skips Tasks that are already done or otherwise not running, and never dispatches a second Worker, merges, rolls back a merge, changes triage Status, or cleans up worktrees, branches, or uncommitted content. '
      + 'The result names every preserved scene and the human follow-up condition. Only the bound main Session may call this tool; Workers cannot.',
    parameters: {
      feature: {
        type: 'string',
        description: 'Feature directory name under .scratch/. Omit only when the Workspace has exactly one feature.',
      },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: RECOVERY_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error('superagent_recover requires a calling Agent (the Workspace main Session).')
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
    denialReason: 'Worker (subagent-origin) Sessions cannot use superagent_recover; only the bound main Session can recover interrupted Tasks.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_RECOVERY_FORBIDDEN' },
  })
}
