/**
 * Model-facing `/workspace-run` Host loop tool. Starting a run is mechanically
 * gated by a durable grant issued after a real human `/workspace-run`
 * invocation; the tool itself only issues/validates that grant and executes
 * the deterministic Host loop for one feature.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { localizeHostText, registerHostTool } from './host-i18n.js'
import { TASK_PACKET_INPUT_PARAMETERS } from './task-packet-tools.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'
import type { WorkspaceRunOperations } from './workspace-run-operations.js'
import type { WorkspaceRunStopMode } from './workspace-run-operations.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const WORKSPACE_RUN_TOOL_NAME = 'superagent_run'

/** Slash command the panel uses to stop the active run. */
export const WORKSPACE_RUN_COMMAND_NAME = 'superagent-run'

const RUN_REPAIR_PARAMETERS = {
  facts: {
    type: 'array',
    items: TASK_PACKET_INPUT_PARAMETERS.facts.items,
    description: 'Additional confirmed human-origin Context record references to add to the retried Task Packet. Missing, pending, superseded, or agent-inferred records are refused by Task Packet validation; the repair cannot invent or rewrite facts.',
  },
  reEnsureWorktrees: {
    type: 'boolean',
    description: 'Pre-authorize re-ensuring the Task worktrees already assigned by the plan (same repositories, branches, and write scope; T10 is idempotent).',
  },
} as const

/** Task Packet plan item parameters shared by `superagent_run` and the controller's `superagent_portfolio`. */
export const RUN_PLAN_PARAMETERS = {
  task: TASK_PACKET_INPUT_PARAMETERS.task,
  goal: TASK_PACKET_INPUT_PARAMETERS.goal,
  acceptance: TASK_PACKET_INPUT_PARAMETERS.acceptance,
  nonGoals: TASK_PACKET_INPUT_PARAMETERS.nonGoals,
  readOnly: TASK_PACKET_INPUT_PARAMETERS.readOnly,
  repos: TASK_PACKET_INPUT_PARAMETERS.repos,
  facts: TASK_PACKET_INPUT_PARAMETERS.facts,
  permissions: TASK_PACKET_INPUT_PARAMETERS.permissions,
  repair: {
    type: 'object',
    additionalProperties: false,
    properties: RUN_REPAIR_PARAMETERS,
    description: 'Pre-authorized bounded repair for the one automatic retry after the first non-done Report. Only confirmed fact references and re-ensuring the already-assigned Task worktrees are allowed; scope, acceptance criteria, permissions, repositories, read-only mode, and write boundaries cannot be changed by a repair.',
  },
} as const

const RUN_TASK_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    taskId: { type: 'string', required: true },
    execution: { type: 'string', required: true },
    outcome: { type: 'string', required: true },
    attempts: { type: 'integer', required: true },
    retried: { type: 'boolean', required: true },
    worker: { type: 'string' },
    workerReportStatus: { type: 'string' },
    integrationOutcome: { type: 'string' },
    contextRecordId: { type: 'string' },
    message: { type: 'string', required: true },
  },
} as const

const RUN_TASK_SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    title: { type: 'string', required: true },
    execution: { type: 'string', required: true },
    worker: { type: 'string', required: true },
    eligibility: { type: 'string', required: true },
    ready: { type: 'boolean', required: true },
  },
} as const

const RUN_STATUS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: { type: 'string', required: true },
    startedAt: { type: 'string', required: true },
    updatedAt: { type: 'string', required: true },
    stoppedAt: { type: 'string' },
    stopReason: { type: 'string' },
    stopTaskId: { type: 'string' },
    stopMessage: { type: 'string' },
    mainSessionId: { type: 'string', required: true },
    maxConcurrent: { type: 'integer', required: true },
    waitReason: { type: 'string' },
  },
} as const

const RUN_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', required: true },
    message: { type: 'string', required: true },
    workspace: { type: 'string', required: true },
    feature: { type: 'string', required: true },
    status: { type: 'string' },
    stopReason: { type: 'string' },
    stopTaskId: { type: 'string' },
    stopMessage: { type: 'string' },
    stopMode: { type: 'string' },
    stopRequested: { type: 'boolean' },
    grantId: { type: 'string' },
    authorizedBy: { type: 'string' },
    orchestrator: { type: 'string' },
    orchestratorName: { type: 'string' },
    issuedAt: { type: 'string' },
    expiresAt: { type: 'string' },
    invocationSeq: { type: 'integer' },
    maxConcurrent: { type: 'integer' },
    tasks: { type: 'array', items: RUN_TASK_RESULT_SCHEMA },
    taskSummaries: { type: 'array', items: RUN_TASK_SUMMARY_SCHEMA },
    dispatchedTaskIds: { type: 'array', items: { type: 'string' } },
    completedTaskIds: { type: 'array', items: { type: 'string' } },
    stoppedTaskIds: { type: 'array', items: { type: 'string' } },
    contextRecordIds: { type: 'array', items: { type: 'string' } },
    warnings: { type: 'array', items: { type: 'string' } },
    pendingIntegrationIds: { type: 'array', items: { type: 'string' } },
    run: RUN_STATUS_SCHEMA,
    ready: { type: 'array', items: { type: 'string' } },
    running: { type: 'array', items: { type: 'string' } },
    review: { type: 'array', items: { type: 'string' } },
    unfinished: { type: 'array', items: { type: 'string' } },
  },
} as const

/** JSON request accepted by the panel's run-control command. */
export interface WorkspaceRunCommandRequest {
  action: 'stop'
  mode?: WorkspaceRunStopMode
  feature?: string
}

/**
 * Validate the panel's JSON run-control request. The grammar is deliberately
 * narrow: one stop action with an explicit optional mode and feature.
 * @param rawInput - text after the command name.
 * @returns the validated request fields.
 */
export function parseWorkspaceRunCommandInput(rawInput: string): WorkspaceRunCommandRequest {
  const text = rawInput.trim()
  if (text === '') throw new Error('Expected a JSON run-control request after the command.')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('Run-control command input must be valid JSON.')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Run-control command input must be a JSON object.')
  }
  const record = parsed as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (key !== 'action' && key !== 'mode' && key !== 'feature') {
      throw new Error(`Unsupported run-control command field ${JSON.stringify(key)}.`)
    }
  }
  if (record.action !== 'stop') {
    throw new Error('Run-control action must be "stop".')
  }
  const mode = record.mode
  if (mode !== undefined && mode !== 'soft' && mode !== 'hard') {
    throw new Error('mode must be "soft" (the default) or "hard".')
  }
  const feature = record.feature
  if (feature !== undefined
    && (typeof feature !== 'string' || feature.trim() === '' || feature.length > 200)) {
    throw new Error('feature must be a non-empty string of at most 200 characters.')
  }
  return {
    action: 'stop',
    ...(mode === undefined ? {} : { mode }),
    ...(feature === undefined ? {} : { feature: (feature as string).trim() }),
  }
}

/**
 * Register the panel's run-control slash command. It is a thin bridge to the
 * same `operations.stop` the model-facing tool action calls, so the panel and
 * the tool share one authority check and one stop implementation.
 * @param ctx - real Host context carrying commands.
 * @param operations - shared run operations.
 */
export function registerWorkspaceRunCommand(ctx: Context, operations: WorkspaceRunOperations): void {
  ctx.commands.register({
    name: WORKSPACE_RUN_COMMAND_NAME,
    description: localizeHostText(ctx, 'Stop the active Superagent run for this Workspace: "soft" (the default) stops dispatching new Tasks and lets running Workers finish; "hard" cancels the running Workers and moves their running Tickets to blocked with the scene preserved.'),
    input: { hint: '<json>' },
    handler: async (invocation) => {
      try {
        const request = parseWorkspaceRunCommandInput(invocation.rawInput)
        const result = await operations.stop({
          agent: invocation.agent,
          ...(request.feature === undefined ? {} : { feature: request.feature }),
          ...(request.mode === undefined ? {} : { mode: request.mode }),
          signal: invocation.signal,
        })
        return { kind: 'success', text: JSON.stringify(result) }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },
  })
}

/**
 * Register the plugin's deterministic run tool.
 * @param ctx - real DSH Host context.
 * @param operations - shared run operations.
 */
export function registerWorkspaceRunTools(ctx: Context, operations: WorkspaceRunOperations): void {
  registerHostTool(ctx, defineTool({
    name: WORKSPACE_RUN_TOOL_NAME,
    description: 'Start, delegate, or inspect one deterministic /workspace-run loop for a single Superagent feature. '
      + 'A run starts only with a durable run grant issued after a real human /workspace-run or /workspace-implement-spec invocation in the invoking main Session log; the invocation is consumed once. '
      + 'Action "delegate" (the main Session default) issues the grant, spawns a fresh Run Orchestrator child Session bound to it, and returns immediately with the orchestrator Session id and grant id so the main Session can keep talking to the human. '
      + 'The orchestrator calls this same tool with action "start" and its grantId; the Host runs the loop under the grant, using the Task Packet plan the main Session delegated unchanged. '
      + 'Action "issue" only issues a grant; action "start" with a grantId bound to the calling main Session runs the loop synchronously for that grant. '
      + 'Integration is asynchronous: task-worktree, merge, and verification work is queued on the per-Workspace serial integration queue and the loop keeps dispatching other ready work; when no Worker is in flight and only queue requests remain, "start" returns status "waiting-integration" and persists that suspended state. The grant stays valid while suspended: when a queue request finishes, the Host sends the orchestrator Session a message and it calls "start" again with the same grantId. Repeated wakes or repeated starts are idempotent (no second merge or Worker dispatch), and the grant is revoked only at the real terminal state. '
      + 'After every Task is done and integrated, the Host applies an overall-review hard check to a delegated (orchestrator-owned) run: while the feature has no current pass overall review the run returns status "waiting-review" instead of "completed", its grant stays valid, and the Host sends the orchestrator a message to perform the overall review now. Recording a pass review completes the run; a findings verdict makes it "needs-decision" (a person decides, and no Task ticket is created automatically). A run that stops earlier because a Task failed or was blocked triggers no overall review. '
      + 'Pass Task Packet inputs for every pending Task that may become dispatchable. '
      + 'The Host schedules the ready frontier from Task execution/Blocked by, creates task worktrees, validates Task Packets, dispatches Workers up to Config worker.maxConcurrent per run, the Host-wide worker.globalMaxConcurrent cap, and DSH subagent capacity (over the global cap dispatch queues with a readable wait reason), collects Reports, integrates done Tasks, updates Task tickets and pending agent-inferred Context records, and after a non-done Report applies at most one pre-authorized bounded repair before the one automatic re-dispatch: the plan repair may add confirmed Context facts and/or re-ensure the already-assigned Task worktrees, and cannot widen scope, acceptance, permissions, repositories, or write boundaries. Without an applicable repair the run stops and preserves the scene. '
      + 'It stops and preserves the scene on blocked/needs-decision/failed Tasks, missing authorization, no ready Task with unfinished Tasks, or an explicit stop condition. '
      + 'It never writes implementation, requests per-Worker confirmation, creates PRs, pushes, merges a trunk branch, or publishes. A live run holds a feature-level activity lease (Workspace root + feature) so recovery or an overlapping start for the same feature is refused rather than duplicating a Worker or Report; different features of one Workspace can run in parallel. '
      + 'Only the bound main Session may delegate, issue, or start its own grant; a grant-bound orchestrator Session may only start that grant and inspect status. Workers cannot call this tool. '
      + 'A run orchestrator requires Host setting subagent.maxDepth >= 2 (main Session -> orchestrator -> Worker); with the default depth 1 the delegation fails with a readable error. '
      + 'Action "stop" stops the active run for this Workspace: mode "soft" (the default) stops dispatching new Tasks and lets running Workers finish; mode "hard" also cancels the running Worker activations through ancestor authority and moves their running Tickets to blocked with the worktree and task-branch commits preserved (never failed). '
      + 'The run owner or an ancestor on its creation chain may stop it; anyone else is refused. '
      + 'Use action status for a read-only view.',
    parameters: {
      action: {
        type: 'string',
        enum: ['start', 'status', 'issue', 'delegate', 'stop'],
        required: true,
        description: 'Start a run, delegate it to an orchestrator Session, issue a run grant, read the current run/task status, or stop the active run.',
      },
      mode: {
        type: 'string',
        enum: ['soft', 'hard'],
        description: 'Stop mode for action stop: "soft" (the default) stops dispatching new Tasks and lets running Workers finish; "hard" also cancels the running Worker activations and moves their running Tickets to blocked with the scene preserved. Omit to use the default soft stop.',
      },
      feature: {
        type: 'string',
        description: 'Feature directory name under .scratch/. Omit only when the Workspace has exactly one feature.',
      },
      grantId: {
        type: 'string',
        description: 'Run grant id presented at start. An orchestrator Session must pass the grantId bound to it; a main Session may start a grant it issued itself.',
      },
      orchestrator: {
        type: 'string',
        description: 'Orchestrator Session id an issued grant is bound to. The Host sets this itself when the main Session delegates a run; pass it only with action issue.',
      },
      plan: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: RUN_PLAN_PARAMETERS,
        },
        description: 'Task Packet inputs for pending Tasks, each optionally carrying a pre-authorized bounded repair. Required for delegate and for a main-Session start when any pending Task may become dispatchable; a grant-bound orchestrator may omit it (the Host uses the delegated plan) but cannot change it. Optional for a status query.',
      },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: RUN_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error('superagent_run requires a calling Agent (the Workspace main Session).')
      }
      if (args.action === 'stop') {
        const result = await operations.stop({
          agent: exec.agent,
          ...(args.feature === undefined ? {} : { feature: args.feature }),
          ...(args.mode === undefined ? {} : { mode: args.mode as WorkspaceRunStopMode }),
          signal: exec.signal,
        })
        return {
          action: 'stop',
          message: result.message,
          workspace: result.workspace,
          feature: result.feature ?? args.feature ?? '',
          stopMode: result.mode,
          stopRequested: result.stopRequested,
          status: result.stopRequested ? 'stopping' : 'idle',
        }
      }
      if (args.action === 'status') {
        const result = await operations.status({
          agent: exec.agent,
          ...(args.feature === undefined ? {} : { feature: args.feature }),
          signal: exec.signal,
        })
        return {
          action: 'status',
          message: result.message,
          workspace: result.workspace,
          feature: result.feature,
          ...(result.run === undefined ? {} : { run: result.run, status: result.run.status }),
          taskSummaries: result.taskSummaries,
          ready: result.ready,
          running: result.running,
          review: result.review,
          unfinished: result.unfinished,
        }
      }
      if (args.action === 'issue') {
        const result = await operations.issueGrant({
          agent: exec.agent,
          ...(args.feature === undefined ? {} : { feature: args.feature }),
          ...(args.orchestrator === undefined ? {} : { orchestrator: args.orchestrator }),
          signal: exec.signal,
        })
        return {
          action: 'issue',
          message: result.message,
          workspace: result.workspace,
          feature: result.feature,
          grantId: result.grantId,
          authorizedBy: result.authorizedBy,
          ...(result.orchestrator === undefined ? {} : { orchestrator: result.orchestrator }),
          issuedAt: result.issuedAt,
          expiresAt: result.expiresAt,
          status: result.status,
        }
      }
      if (args.action === 'delegate') {
        const result = await operations.delegate({
          agent: exec.agent,
          ...(args.feature === undefined ? {} : { feature: args.feature }),
          plan: args.plan ?? [],
          signal: exec.signal,
        })
        return {
          action: 'delegate',
          message: result.message,
          workspace: result.workspace,
          feature: result.feature,
          grantId: result.grantId,
          authorizedBy: result.authorizedBy,
          orchestrator: result.orchestrator,
          orchestratorName: result.orchestratorName,
          issuedAt: result.issuedAt,
          expiresAt: result.expiresAt,
          status: result.status,
        }
      }
      if (args.action === 'start') {
        const result = await operations.start({
          agent: exec.agent,
          ...(args.feature === undefined ? {} : { feature: args.feature }),
          ...(args.grantId === undefined ? {} : { grantId: args.grantId }),
          plan: args.plan ?? [],
          signal: exec.signal,
        })
        return {
          action: 'start',
          ...result,
        }
      }
      throw new Error(`unsupported action ${String(args.action)}`)
    },
  }))

  guardToolFromWorkers(ctx, {
    toolName: WORKSPACE_RUN_TOOL_NAME,
    denialReason: 'Worker (subagent-origin) Sessions cannot use superagent_run; only the bound main Session can start or inspect a run.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_RUN_FORBIDDEN' },
  })

  registerWorkspaceRunCommand(ctx, operations)
}
