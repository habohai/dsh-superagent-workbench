/**
 * Model-facing Host run loop tool. Starting a run is mechanically
 * gated by a durable grant issued by the Portfolio Controller after a human
 * `/workspace-dispatch` authorization; the tool itself only issues/validates that grant and executes
 * the deterministic Host loop for one feature.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { FEATURE_DEPENDENCY_STATES } from './feature-schedulability.js'
import { localizeHostText, registerHostTool } from './host-i18n.js'
import { taskPacketInputParameters } from './task-packet-tools.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'
import type { WorkspaceRunOperations } from './workspace-run-operations.js'
import type { WorkspaceRunStopMode } from './workspace-run-operations.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const WORKSPACE_RUN_TOOL_NAME = 'superagent_run'

/** Chinese text for the `superagent_run` tool description. */
export const WORKSPACE_RUN_TOOL_DESCRIPTION_ZH = "为单个 Superagent feature 启动、委派、检查或停止一次确定性的 Host run。只有总控 Session 能签发或委派 grant；领域主责与 Worker 不能调用。action delegate（总控）签发 grant 并派生绑定它的 Run Orchestrator；编排者用 action start + 自己的 grantId 启动同一 run，并使用未改动的委派计划。action issue 不再自行授权 run：单条与批量都走 /workspace-dispatch，经 batch_authorize 然后 batch_open 授权。集成异步：task worktree、merge 与验证进入每 Workspace 串行的集成队列，循环继续派发；无 Worker 在飞、只剩队列时，start 记 status waiting-integration 并在同一次调用里长轮询到请求结束，编排者 turn 不结束；stop 会打断等待，turn abort 回到可恢复的 waiting-integration（grant 仍有效，不算 run-failed），重启后按 progress.pending 续等或补唤醒；重复 start 幂等（不会二次合并或派 Worker），grant 只在真正终态作废。为每个可能可派发的待补 Task 传 Task Packet 输入。Host 按 Task execution/Blocked by 调度就绪前沿，创建 worktree，校验 Task Packet，按每个 run 的 worker.maxConcurrent、Host 级 worker.globalMaxConcurrent 与子代理容量上限派 Worker（超限排队），收集 Report，集成并更新票与待补 Agent 推断 Context 记录；非 done Report 后最多应用一次预授权的有界修复（见 plan.repair），无适用修复即停止并保留现场。blocked/needs-decision/failed、缺授权、无就绪 Task 但仍有未完成工作或显式停止条件时停止并保留现场。它绝不写实现、不逐 Worker 征求确认、不创建 PR、不 push、不合并主干、不发布。存活 run 持有 feature 级活动租约（Workspace 根 + feature），同一 feature 的恢复或重叠启动被拒；同 Workspace 不同 feature 可并行。run 编排者要求 subagent.maxDepth >= 2（总控 -> 编排者 -> Worker），默认深度 1 会报可读错误。run 拥有者或其创建祖先链上任一祖先可停止，其他人被拒；action status 只读。全部 Task done 并集成后，Host 对总控委派的 run 做整体验收硬检查：没有当前 pass 整体 review 时返回 waiting-review 而非 completed，grant 仍有效，Host 在同一次 start 的同一 turn 里向编排者 steer「现在做整体验收」；记录 pass 后才完成，findings 令 run 标为 needs-decision（人工决定，不自动建票）；更早因票失败/阻塞停下的 run 不触发整体验收。"

/** Slash command the panel uses to stop the active run. */
export const WORKSPACE_RUN_COMMAND_NAME = 'superagent-run'

/** Chinese text for the `superagent-run` command description. */
export const WORKSPACE_RUN_COMMAND_DESCRIPTION_ZH = "停止本 Workspace 当前的 Superagent run：\"soft\"（默认）不再派发新 Task，并让在跑的 Worker 做完；\"hard\" 取消在跑的 Worker，并把其正在跑的票移入 blocked、保留现场。"

function runRepairParameters(ctx: Context) {
  return {
  facts: {
    type: 'array',
    items: taskPacketInputParameters(ctx).facts.items,
    description: localizeHostText(ctx, 'Additional confirmed human-origin Context record references to add to the retried Task Packet. Missing, pending, superseded, or agent-inferred records are refused by Task Packet validation; the repair cannot invent or rewrite facts.', "要加入重试 Task Packet 的额外已确认人工来源 Context 记录引用。缺失、待补、已取代或 Agent 推断的记录会被 Task Packet 校验拒绝；修复不能凭空生成或改写事实。"),
  },
  reEnsureWorktrees: {
    type: 'boolean',
    description: localizeHostText(ctx, 'Pre-authorize re-ensuring the Task worktrees already assigned by the plan (same repositories, branches, and write scope; T10 is idempotent).', "预授权重新确保计划已分配的 Task worktree（相同的仓库、分支和写入范围；T10 是幂等的）。"),
  },
} as const
}

/** Task Packet plan item parameters shared by `superagent_run` and the controller's `superagent_portfolio`. */
export function runPlanParameters(ctx: Context, options: { compact?: boolean } = {}) {
  const parameters = {
  task: taskPacketInputParameters(ctx).task,
  goal: taskPacketInputParameters(ctx).goal,
  acceptance: taskPacketInputParameters(ctx).acceptance,
  nonGoals: taskPacketInputParameters(ctx).nonGoals,
  readOnly: taskPacketInputParameters(ctx).readOnly,
  repos: taskPacketInputParameters(ctx).repos,
  facts: taskPacketInputParameters(ctx).facts,
  permissions: taskPacketInputParameters(ctx).permissions,
  repair: {
    type: 'object',
    additionalProperties: false,
    properties: runRepairParameters(ctx),
    description: localizeHostText(ctx, 'Pre-authorized bounded repair for the one automatic retry after the first non-done Report. Only confirmed fact references and re-ensuring the already-assigned Task worktrees are allowed; scope, acceptance criteria, permissions, repositories, read-only mode, and write boundaries cannot be changed by a repair.', "针对首次非 done Report 之后唯一一次自动重试的预授权有界修复。仅允许引用已确认事实和重新确保已分配的 Task worktree；修复不能更改范围、验收标准、权限、仓库、只读模式或写入边界。"),
  },
} as const
  if (options.compact !== true) return parameters
  // The same plan schema is embedded twice in superagent_portfolio. Strip only the
  // nested copy's prose so every field still has one authoritative description
  // (the top-level plan and superagent_run.plan keep it); names, types, enums,
  // required markers and defaults stay unchanged.
  return JSON.parse(JSON.stringify(parameters, (key, value) => key === 'description' ? undefined : value)) as typeof parameters
}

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

/**
 * The one shared schedulability verdict the run status returns. `reason` and
 * `nextStep` stay open strings; the controller message and the panel render
 * the same copy for them.
 */
const RUN_SCHEDULABILITY_PROBLEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ticket: { type: 'string', required: true },
    code: { type: 'string', required: true },
    detail: { type: 'string' },
  },
} as const

/**
 * One provider behind a feature dependency verdict (`FeatureDependencyProvider`).
 * `archived` / `reviewed` are present only when true; the progress counters are
 * always present.
 */
const RUN_DEPENDENCY_PROVIDER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    feature: { type: 'string', required: true },
    archived: { type: 'boolean' },
    done: { type: 'number', required: true },
    total: { type: 'number', required: true },
    reviewed: { type: 'boolean' },
  },
} as const

/** The one structured wait condition, present exactly for a waiting verdict. */
const RUN_DEPENDENCY_WAITING_ON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true },
    ref: { type: 'string', required: true },
  },
} as const

/**
 * The derived same-Workspace feature dependency behind a run status
 * schedulability verdict (`FeatureDependencyStatus`). `state` is always
 * present; `providers` accompanies `satisfied` / `waiting`, `path` a `cycle`,
 * `ref` an `unresolved` or `cross-workspace` declaration, and `waitingOn` a
 * `waiting` verdict.
 */
const RUN_DEPENDENCY_STATUS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    state: { type: 'string', required: true, enum: FEATURE_DEPENDENCY_STATES },
    providers: { type: 'array', items: RUN_DEPENDENCY_PROVIDER_SCHEMA },
    path: { type: 'array', items: { type: 'string' } },
    ref: { type: 'string' },
    waitingOn: RUN_DEPENDENCY_WAITING_ON_SCHEMA,
  },
} as const

const RUN_SCHEDULABILITY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    feature: { type: 'string', required: true },
    schedulable: { type: 'boolean', required: true },
    reason: { type: 'string', required: true },
    nextStep: { type: 'string', required: true },
    problems: { type: 'array', items: RUN_SCHEDULABILITY_PROBLEM_SCHEMA },
    dependency: RUN_DEPENDENCY_STATUS_SCHEMA,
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
    planningSessionId: { type: 'string', required: true },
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
    runTriggers: { type: 'array', items: { type: 'string' } },
    schedulability: RUN_SCHEDULABILITY_SCHEMA,
  },
} as const

/** JSON request accepted by the panel's run-control command. */
export interface WorkspaceRunCommandRequest {
  action: 'stop'
  mode?: WorkspaceRunStopMode
  feature?: string
  /** Explicit Workspace root for the unbound Portfolio Controller. */
  workspace?: string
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
    if (key !== 'action' && key !== 'mode' && key !== 'feature' && key !== 'workspace') {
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
  const workspace = record.workspace
  if (workspace !== undefined
    && (typeof workspace !== 'string' || workspace.trim() === '' || workspace.length > 4096)) {
    throw new Error('workspace must be a non-empty string of at most 4096 characters.')
  }
  return {
    action: 'stop',
    ...(mode === undefined ? {} : { mode }),
    ...(feature === undefined ? {} : { feature: (feature as string).trim() }),
    ...(workspace === undefined ? {} : { workspace: (workspace as string).trim() }),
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
    description: localizeHostText(ctx, 'Stop the active Superagent run for this Workspace: "soft" (the default) stops dispatching new Tasks and lets running Workers finish; "hard" cancels the running Workers and moves their running Tickets to blocked with the scene preserved.', WORKSPACE_RUN_COMMAND_DESCRIPTION_ZH),
    input: { hint: '<json>' },
    handler: async (invocation) => {
      try {
        const request = parseWorkspaceRunCommandInput(invocation.rawInput)
        const result = await operations.stop({
          agent: invocation.agent,
          ...(request.feature === undefined ? {} : { feature: request.feature }),
          ...(request.workspace === undefined ? {} : { workspace: request.workspace }),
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
    description: localizeHostText(ctx, "Start, delegate, inspect, or stop one deterministic Host run for a single Superagent feature. Only the Portfolio Controller Session may issue or delegate a run grant; a Domain Lead and Workers cannot call this tool. Action delegate issues the grant and spawns a Run Orchestrator bound to it; the orchestrator calls start with its grantId and the unchanged delegated plan. action issue no longer authorizes a run by itself: single and batch dispatch both go through /workspace-dispatch, via batch_authorize then batch_open. Integration is asynchronous: task-worktree, merge and verification work enters the per-Workspace serial integration queue while the loop keeps dispatching. When no Worker is in flight and only queue requests remain, start persists status waiting-integration and long-polls inside the same call until a request finishes, so the orchestrator turn stays open; stop interrupts the wait, a turn abort returns the recoverable waiting-integration state (grant still valid, not run-failed), and after a Host restart the pending progress decides whether to keep waiting or re-send the wake. Repeated starts are idempotent (no second merge or Worker dispatch), and the grant is revoked only at the real terminal state. Pass Task Packet inputs for every pending Task that may become dispatchable. The Host schedules the ready frontier from Task execution/Blocked by, creates worktrees, validates Task Packets, dispatches Workers under per-run worker.maxConcurrent, Host-wide worker.globalMaxConcurrent and subagent capacity (queueing above the global cap), collects Reports, integrates and updates tickets and pending agent-inferred Context records; after a non-done Report it applies at most one pre-authorized bounded repair (see plan.repair), otherwise stops and preserves the scene. It stops and preserves the scene on blocked/needs-decision/failed Tasks, missing authorization, no ready Task while unfinished work remains, or an explicit stop condition. It never writes implementation, asks each Worker for confirmation, creates PRs, pushes, merges a trunk branch or publishes. A live run holds a feature-level activity lease (Workspace root + feature), so recovery or overlapping starts for the same feature are refused while different features of one Workspace may run in parallel. A run orchestrator requires subagent.maxDepth >= 2 (Portfolio Controller -> orchestrator -> Worker); the default depth 1 fails readably. The run owner or any ancestor on its creation chain may stop it; others are refused. action status is read-only. After every Task is done and integrated, the Host applies an overall-review hard check to a controller-delegated run: without a current pass overall review the run returns waiting-review instead of completed with the grant still valid, and the Host steers the orchestrator in the same start turn to perform the overall review now; recording a pass completes the run and findings makes it needs-decision (a person decides, with no automatic ticket). A run that stopped earlier because a Task failed or was blocked triggers no overall review.", WORKSPACE_RUN_TOOL_DESCRIPTION_ZH),
    parameters: {
      action: {
        type: 'string',
        enum: ['start', 'status', 'issue', 'delegate', 'stop'],
        required: true,
        description: localizeHostText(ctx, 'Start a run, delegate it to an orchestrator Session, issue a run grant, read the current run/task status, or stop the active run.', "开始一次 run、把它委派给编排者 Session、签发 run grant、读取当前 run/task 状态，或停止当前 run。"),
      },
      mode: {
        type: 'string',
        enum: ['soft', 'hard'],
        description: localizeHostText(ctx, 'Stop mode for action stop: "soft" (the default) stops dispatching new Tasks and lets running Workers finish; "hard" also cancels the running Worker activations and moves their running Tickets to blocked with the scene preserved. Omit to use the default soft stop.', "action stop 的停止模式：\"soft\"（默认）不再派发新 Task，并让在跑的 Worker 做完；\"hard\" 还会取消在跑的 Worker activation，并把其正在跑的票移入 blocked、保留现场。省略时使用默认的柔和停。"),
      },
      feature: {
        type: 'string',
        description: localizeHostText(ctx, 'Feature directory name under .scratch/. Omit only when the Workspace has exactly one feature.', ".scratch/ 下的 feature 目录名。仅当 Workspace 恰好只有一个 feature 时可省略。"),
      },
      grantId: {
        type: 'string',
        description: localizeHostText(ctx, 'Run grant id presented at start. An orchestrator Session must pass the grantId bound to it; the Portfolio Controller issues a grant, and a Domain Lead cannot start one.', "start 时出示的 run grant id。编排者 Session 必须传入绑定给它的 grantId；grant 由总控签发，领域主责不能启动 grant。"),
      },
      orchestrator: {
        type: 'string',
        description: localizeHostText(ctx, 'Orchestrator Session id an issued grant is bound to. The Host sets this itself when the Portfolio Controller delegates a run; pass it only with action issue.', "签发的 grant 绑定的编排者 Session id。总控委派运行时由 Host 自行设置；仅在 action issue 时传入。"),
      },
      plan: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: runPlanParameters(ctx),
        },
        description: localizeHostText(ctx, 'Task Packet inputs for pending Tasks, each optionally carrying a pre-authorized bounded repair. Required for delegate and for a controller-authorized start when any pending Task may become dispatchable; a grant-bound orchestrator may omit it (the Host uses the delegated plan) but cannot change it. Optional for a status query.', "待补 Task 的 Task Packet 输入，每个可带一个预授权的有界修复。delegate 与总控授权的 start 时，当任一待补 Task 可能变为可派发时必填；受 grant 绑定的编排者可以省略（Host 使用委派计划）但不能更改它。status 查询时可省略。"),
      },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: RUN_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error('superagent_run requires a calling Agent (the Portfolio Controller, a Domain Lead, or a grant-bound orchestrator).')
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
          runTriggers: result.runTriggers,
          schedulability: result.schedulability,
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
    denialReason: 'Worker (subagent-origin) Sessions cannot use superagent_run; only a grant-bound orchestrator or the Portfolio Controller can start a run.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_RUN_FORBIDDEN' },
  })

  registerWorkspaceRunCommand(ctx, operations)
}
