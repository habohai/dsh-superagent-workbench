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
export const WORKSPACE_RUN_TOOL_DESCRIPTION_ZH = "为单个 Superagent feature 启动、委派或检查一次确定性的 Host run 循环。run 只能由总控 Session 授权（走总控的 run 权限与批次路径）；领域主责不能签发 run grant、不能委派 run、不能启动 run，调用 superagent_run 会被拒绝并给出指向总控的可读错误。action delegate（仅总控可用）会签发 grant、派生一个绑定该 grant 的编排者子 Session，并立即返回编排者 Session id 与 grant id，总控可继续与人对话。编排者用 action start 加它的 grantId 调用同一个工具；Host 在 grant 下运行循环，并使用总控委派且未经改动的 Task Packet 计划。action issue 不再自行授权一次 run：单条与批量都走 /workspace-dispatch 与 Host 批次记录（batch_authorize 然后 batch_open）；action start 出示绑定调用方编排者 Session 的 grantId 时同步运行该 grant 的循环。集成是异步的：建 task worktree、merge 与验证都提交到每 Workspace 一条的串行集成队列，循环继续派发其它就绪工作；当没有在飞的 Worker、只剩队列请求时，action start 持久化 status \"waiting-integration\" 并在同一次调用里继续等待（长轮询）到某个队列请求结束——编排者的 turn 不结束，DSH 子智能体栏继续显示 running。等待不设时间上限（靠队列请求自己的硬超时）。本进程内有阻塞等待者时 Host 不发过期的「请再调 start」唤醒；stop（soft / hard）会打断等待，调用方 turn 被 abort 则回到可恢复的 waiting-integration 状态（grant 仍有效、不记 run-failed），之后普通终态唤醒会用同一个 grantId 恢复；Host 重启时启动扫描对 progress.pending 仍有未决请求的 run 继续等待，否则补发唤醒。重复唤醒或重复 start 是幂等的（不会二次 merge 或重复派 Worker），grant 只在真正的终态才作废。为每个可能变为可派发的待补 Task 传入 Task Packet 输入。Host 依据 Task execution/Blocked by 调度就绪前沿，创建任务 worktree，校验 Task Packet，按 Config worker.maxConcurrent（每个 run）与 Host 级 worker.globalMaxConcurrent 上限以及 DSH 子代理容量上限派发 Worker（超过全局上限时排队并给出可读等待原因），收集 Report，集成已完成的 Task，更新 Task 票和待补的 Agent 推断 Context 记录，并在收到非 done 的 Report 后、唯一一次自动重新派发之前，最多应用一次预授权的有界修复：计划修复可以添加已确认的 Context 事实和/或重新确保已分配的 Task worktree，且不能扩大范围、验收标准、权限、仓库或写入边界。没有适用的修复时，run 停止并保留现场。在 blocked/needs-decision/failed Task、缺少授权、没有就绪 Task 但仍有未完成工作，或遇到显式停止条件时停止并保留现场。它绝不写实现、不就每个 Worker 征求确认、不创建 PR、不 push、不合并主干分支、不发布。存活的 run 持有 feature 级活动租约（Workspace 根路径 + feature），因此同一 feature 的恢复或重叠启动会被拒绝，而不会重复派发 Worker 或 Report；同一 Workspace 的不同 feature 可以并行。只有总控 Session 可以签发或委派 run grant；绑定 grant 的编排者 Session 只能启动该 grant 并查看 status。领域主责不能调用本工具，Worker 也不能调用本工具。run 编排者要求 Host 设置 subagent.maxDepth >= 2（总控 Session -> 编排者 -> Worker）；默认深度 1 时委派会给出可读错误。action stop 停止本 Workspace 当前的 run：mode \"soft\"（默认）不再派发新 Task，并让在跑的 Worker 做完；mode \"hard\" 还会通过祖先权限取消在跑的 Worker activation，并把正在跑的票移入 blocked，任务 worktree 与任务分支提交保留（绝不写 failed）。run 的拥有者或其创建祖先链上的任一祖先可以停止它；其他人会被拒绝。用 action status 做只读查看。 每张 Task 都 done 且集成后，Host 会对委派（编排者拥有）的 run 做整体验收硬检查：只要该 feature 还没有当前 pass 的整体 review，run 就返回状态 \"waiting-review\" 而不是 \"completed\"，其 grant 仍然有效，Host 会在同一次 start 的同一个 turn 里把「现在做整体验收」的提示 steer 给正在运行的编排者（在该 turn 的下一步送达）。记录 pass review 后 run 才完成；verdict 为 findings 时 run 标为 \"needs-decision\"（由人决定，不自动建 Task 票）。更早因票失败/阻塞停下的 run 不触发整体验收。"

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
export function runPlanParameters(ctx: Context) {
  return {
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
    description: localizeHostText(ctx, 'Start, delegate, or inspect one deterministic Host run loop for a single Superagent feature. '
      + 'A run is authorized only by the Portfolio Controller Session (through the controller run-authority and batch paths); a Domain Lead cannot issue a run grant, delegate a run, or start one, and its superagent_run call is refused with a readable error pointing at the Portfolio Controller. '
      + 'Action "delegate" (Portfolio Controller only) issues the grant, spawns a fresh Run Orchestrator child Session bound to it, and returns immediately with the orchestrator Session id and grant id so the controller can keep talking to the human. '
      + 'The orchestrator calls this same tool with action "start" and its grantId; the Host runs the loop under the grant, using the Task Packet plan the Portfolio Controller delegated unchanged. '
      + 'Action "issue" no longer authorizes a run on its own: single and batch dispatch both go through /workspace-dispatch and the Host batch record (batch_authorize then batch_open); action "start" with a grantId bound to the calling orchestrator Session runs the loop synchronously for that grant. '
      + 'Integration is asynchronous: task-worktree, merge, and verification work is queued on the per-Workspace serial integration queue and the loop keeps dispatching other ready work; when no Worker is in flight and only queue requests remain, "start" persists status "waiting-integration" and keeps waiting (long-polls) inside the same call until a queue request finishes — the orchestrator turn stays open and the DSH Subagents column shows running. The wait has no time limit (the queue request has its own hard timeout). While an in-process waiter blocks, the Host suppresses the stale "call start again" wake; a stop (soft or hard) interrupts the wait, and aborting the calling turn returns the run to the recoverable waiting-integration state (grant still valid, not run-failed) so the ordinary terminal wake can resume it with the same grantId. After a Host restart the startup scan keeps waiting while progress.pending still has pending requests and otherwise re-sends the wake. Repeated wakes or repeated starts are idempotent (no second merge or Worker dispatch), and the grant is revoked only at the real terminal state. '
      + 'After every Task is done and integrated, the Host applies an overall-review hard check to a delegated (orchestrator-owned) run: while the feature has no current pass overall review the run returns status "waiting-review" instead of "completed", its grant stays valid, and the Host steers the running orchestrator in the same turn (delivering the review prompt at the next step of that turn) to perform the overall review now. Recording a pass review completes the run; a findings verdict makes it "needs-decision" (a person decides, and no Task ticket is created automatically). A run that stops earlier because a Task failed or was blocked triggers no overall review. '
      + 'Pass Task Packet inputs for every pending Task that may become dispatchable. '
      + 'The Host schedules the ready frontier from Task execution/Blocked by, creates task worktrees, validates Task Packets, dispatches Workers up to Config worker.maxConcurrent per run, the Host-wide worker.globalMaxConcurrent cap, and DSH subagent capacity (over the global cap dispatch queues with a readable wait reason), collects Reports, integrates done Tasks, updates Task tickets and pending agent-inferred Context records, and after a non-done Report applies at most one pre-authorized bounded repair before the one automatic re-dispatch: the plan repair may add confirmed Context facts and/or re-ensure the already-assigned Task worktrees, and cannot widen scope, acceptance, permissions, repositories, or write boundaries. Without an applicable repair the run stops and preserves the scene. '
      + 'It stops and preserves the scene on blocked/needs-decision/failed Tasks, missing authorization, no ready Task with unfinished Tasks, or an explicit stop condition. '
      + 'It never writes implementation, requests per-Worker confirmation, creates PRs, pushes, merges a trunk branch, or publishes. A live run holds a feature-level activity lease (Workspace root + feature) so recovery or an overlapping start for the same feature is refused rather than duplicating a Worker or Report; different features of one Workspace can run in parallel. '
      + 'Only the Portfolio Controller Session may issue or delegate a run grant; a grant-bound orchestrator Session may only start that grant and inspect status. A Domain Lead cannot call this tool, and Workers cannot call this tool. '
      + 'A run orchestrator requires Host setting subagent.maxDepth >= 2 (Portfolio Controller -> orchestrator -> Worker); with the default depth 1 the delegation fails with a readable error. '
      + 'Action "stop" stops the active run for this Workspace: mode "soft" (the default) stops dispatching new Tasks and lets running Workers finish; mode "hard" also cancels the running Worker activations through ancestor authority and moves their running Tickets to blocked with the worktree and task-branch commits preserved (never failed). '
      + 'The run owner or an ancestor on its creation chain may stop it; anyone else is refused. '
      + 'Use action status for a read-only view.', WORKSPACE_RUN_TOOL_DESCRIPTION_ZH),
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
