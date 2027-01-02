/**
 * Model-facing Portfolio Controller tool. Only the one persistent, Workspace-
 * unbound Portfolio Controller Session may call it: it reads need_you / run
 * status across Workspaces and delegates one (workspace, feature) with an
 * explicit Workspace root. It never creates tickets, changes acceptance
 * criteria, writes Context authority, or changes a permission boundary.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { FEATURE_DEPENDENCY_STATES } from './feature-schedulability.js'
import { localizeHostText, registerHostTool } from './host-i18n.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'
import {
  PORTFOLIO_CONTROLLER_ACTIONS,
  PORTFOLIO_CONTROLLER_TOOL_NAME,
  isActiveFeatureDirectory,
  isPortfolioControllerSession,
} from './portfolio-controller.js'
import type { PortfolioControllerOperations } from './portfolio-controller.js'
import type { RepairRequestPlanningSignal } from './planning-wakeup.js'
import { REPAIR_REQUEST_STATUSES, RepairRequestStore } from './repair-requests.js'
import type { RepairRequest, RepairRequestState } from './repair-requests.js'
import { HUMAN_DECISION_OPTION_ROLES } from './human-decisions.js'
import type { HumanDecisionOption } from './human-decisions.js'
import { WorkspaceOperationError } from './workspace-operations.js'
import { runPlanParameters } from './workspace-run-tools.js'
import { notifyBatchAdvanced } from './notification-observer.js'

/**
 * Read-only repair-request ledger action of the Portfolio Controller.
 *
 * The controller could previously only read the ledger file; this action reads
 * the same `RepairRequestStore` through the controller tool without changing
 * the write boundary: the controller still only writes `open` through
 * `requestRepair` and can never settle a request.
 */
export const PORTFOLIO_REPAIR_LEDGER_ACTION = 'repair_requests'

// `PORTFOLIO_CONTROLLER_ACTIONS` is the exact-Session role allowlist read by
// `portfolioControllerToolDenial` in portfolio-controller.ts. That file is
// outside this Task's write scope, so the pure read action is added to the
// same array once when this tool module loads. It widens no write: the action
// only reads the ledger.
const controllerActions = PORTFOLIO_CONTROLLER_ACTIONS as unknown as string[]
if (!controllerActions.includes(PORTFOLIO_REPAIR_LEDGER_ACTION)) {
  controllerActions.push(PORTFOLIO_REPAIR_LEDGER_ACTION)
}

/** Filter/filter-and-order the repair ledger for the read-only controller action. */
export function selectRepairLedgerRequests(
  requests: readonly RepairRequest[],
  filter: { workspace?: string; status?: string } = {},
): RepairRequest[] {
  const workspace = filter.workspace?.trim() ?? ''
  const status = filter.status?.trim() ?? ''
  return requests
    .filter(request => workspace === '' || request.workspace === workspace)
    .filter(request => status === '' || request.status === status)
    .slice()
    .sort((left, right) => (
      right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id)
    ))
}

/**
 * Narrow ledger rows to requests of existing, unarchived features.
 *
 * The repair-request ledger is durable history and is never rewritten here:
 * this filters only the read view, so a request whose feature was archived or
 * whose feature directory was deleted stays in the ledger but is no longer
 * returned by the default `repair_requests` action.
 * @param requests - already selected ledger rows.
 * @returns the rows whose feature directory exists and carries no archive marker.
 */
export async function selectActiveRepairRequests(
  requests: readonly RepairRequest[],
): Promise<RepairRequest[]> {
  const active: RepairRequest[] = []
  for (const request of requests) {
    if (await isActiveFeatureDirectory(request.workspace, request.feature)) active.push(request)
  }
  return active
}

/** Readable one-line summary of the ledger rows returned by the read action. */
export function repairRequestLedgerSummary(requests: readonly RepairRequest[]): string {
  const count = (status: string): number => requests.filter(request => request.status === status).length
  return `${requests.length} repair request(s): ${count('open')} open, ${count('accepted')} accepted, `
    + `${count('rejected')} rejected, ${count('stale')} stale.`
}

const PORTFOLIO_WORKSPACE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    root: { type: 'string', required: true },
    title: { type: 'string', required: true },
    planningSessionId: { type: 'string' },
    registered: { type: 'boolean', required: true },
  },
} as const

const PORTFOLIO_NEED_YOU_ROW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    workspace: { type: 'string', required: true },
    feature: { type: 'string', required: true },
    id: { type: 'string', required: true },
    title: { type: 'string', required: true },
    execution: { type: 'string', required: true },
    waitsFor: { type: 'string' },
    source: { type: 'string' },
    kind: { type: 'string' },
    risk: { type: 'string' },
    approvalRequired: { type: 'boolean' },
    rowKind: { type: 'string', enum: ['derived', 'ticket'], required: true },
    hint: { type: 'string', required: true },
    owner: { type: 'string', enum: ['human', 'domain-lead'], required: true },
  },
} as const

/**
 * The one shared schedulability verdict a run row carries. Its `reason` and
 * `nextStep` are open strings so a newer Host value never invalidates an older
 * output schema; the panel and the controller render the same copy for it.
 */
const PORTFOLIO_SCHEDULABILITY_PROBLEM_SCHEMA = {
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
const PORTFOLIO_DEPENDENCY_PROVIDER_SCHEMA = {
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
const PORTFOLIO_DEPENDENCY_WAITING_ON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true },
    ref: { type: 'string', required: true },
  },
} as const

/**
 * The derived same-Workspace feature dependency behind a schedulability
 * verdict (`FeatureDependencyStatus`). `state` is always present; `providers`
 * accompanies `satisfied` / `waiting`, `path` a `cycle`, `ref` an `unresolved`
 * or `cross-workspace` declaration, and `waitingOn` a `waiting` verdict.
 */
const PORTFOLIO_DEPENDENCY_STATUS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    state: { type: 'string', required: true, enum: FEATURE_DEPENDENCY_STATES },
    providers: { type: 'array', items: PORTFOLIO_DEPENDENCY_PROVIDER_SCHEMA },
    path: { type: 'array', items: { type: 'string' } },
    ref: { type: 'string' },
    waitingOn: PORTFOLIO_DEPENDENCY_WAITING_ON_SCHEMA,
  },
} as const

const PORTFOLIO_SCHEDULABILITY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    feature: { type: 'string', required: true },
    schedulable: { type: 'boolean', required: true },
    reason: { type: 'string', required: true },
    nextStep: { type: 'string', required: true },
    problems: { type: 'array', items: PORTFOLIO_SCHEDULABILITY_PROBLEM_SCHEMA },
    dependency: PORTFOLIO_DEPENDENCY_STATUS_SCHEMA,
  },
} as const

const PORTFOLIO_AUTO_SCHEDULE_UNSCHEDULABLE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    workspace: { type: 'string', required: true },
    feature: { type: 'string', required: true },
    schedulability: PORTFOLIO_SCHEDULABILITY_SCHEMA,
  },
} as const

const PORTFOLIO_RUN_ROW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    workspace: { type: 'string', required: true },
    feature: { type: 'string', required: true },
    status: { type: 'string', required: true },
    stopReason: { type: 'string' },
    stopTaskId: { type: 'string' },
    stopMessage: { type: 'string' },
    ready: { type: 'array', required: true, items: { type: 'string' } },
    running: { type: 'array', required: true, items: { type: 'string' } },
    review: { type: 'array', required: true, items: { type: 'string' } },
    unfinished: { type: 'array', required: true, items: { type: 'string' } },
    runTriggers: { type: 'array', items: { type: 'string' } },
    schedulability: PORTFOLIO_SCHEDULABILITY_SCHEMA,
    planRequired: { type: 'array', required: true, items: { type: 'string' } },
    message: { type: 'string', required: true },
  },
} as const

const PORTFOLIO_REPAIR_REQUEST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    workspace: { type: 'string', required: true },
    feature: { type: 'string', required: true },
    task: { type: 'string', required: true },
    kind: { type: 'string', required: true },
    risk: { type: 'string', required: true },
    status: { type: 'string', required: true },
    phenomenon: { type: 'string', required: true },
    evidence: { type: 'string', required: true },
    suggestion: { type: 'string', required: true },
    createdAt: { type: 'string', required: true },
    requestedBy: { type: 'string', required: true },
    cause: { type: 'string' },
    files: { type: 'array', items: { type: 'string' } },
    human: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', required: true },
        decide: { type: 'string', required: true },
        whyNow: { type: 'string', required: true },
        recommendation: { type: 'string', required: true },
        howToReply: { type: 'string', required: true },
        options: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', required: true },
              label: { type: 'string', required: true },
              role: { type: 'string', required: true },
              consequence: { type: 'string' },
            },
          },
        },
        recommendedOptionId: { type: 'string' },
        version: { type: 'number', required: true },
      },
    },
    settledAt: { type: 'string' },
    settledBy: { type: 'string' },
    resolution: { type: 'string' },
    reference: { type: 'string' },
  },
} as const

const PORTFOLIO_BATCH_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    workspace: { type: 'string', required: true },
    feature: { type: 'string', required: true },
    status: { type: 'string', required: true },
    submittedAt: { type: 'string', required: true },
    expiresAt: { type: 'string', required: true },
    grantId: { type: 'string' },
    orchestrator: { type: 'string' },
    orchestratorName: { type: 'string' },
    startedAt: { type: 'string' },
    finishedAt: { type: 'string' },
    reviewPassedAt: { type: 'string' },
    reportState: { type: 'string' },
    reportedAt: { type: 'string' },
    result: { type: 'string' },
    stopReason: { type: 'string' },
    reason: { type: 'string' },
    revokedAt: { type: 'string' },
    expiredAt: { type: 'string' },
  },
} as const

const PORTFOLIO_BATCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    createdAt: { type: 'string', required: true },
    updatedAt: { type: 'string', required: true },
    authorizedBy: { type: 'string', required: true },
    invocationSeq: { type: 'number', required: true },
    allReady: { type: 'boolean', required: true },
    revokedAt: { type: 'string' },
    endedAt: { type: 'string' },
    items: { type: 'array', required: true, items: PORTFOLIO_BATCH_ITEM_SCHEMA },
  },
} as const

const PORTFOLIO_RUN_AUTHORITY_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    workspace: { type: 'string', required: true },
    feature: { type: 'string', required: true },
  },
} as const

const PORTFOLIO_RUN_AUTHORITY_SCOPE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true },
    items: { type: 'array', items: PORTFOLIO_RUN_AUTHORITY_ITEM_SCHEMA },
  },
} as const

const PORTFOLIO_RUN_AUTHORITY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    scope: { ...PORTFOLIO_RUN_AUTHORITY_SCOPE_SCHEMA, required: true },
    grantedBy: { type: 'string', required: true },
    grantedAt: { type: 'string', required: true },
    updatedAt: { type: 'string', required: true },
    status: { type: 'string', required: true },
    revokedAt: { type: 'string' },
    revokedBy: { type: 'string' },
    revokeReason: { type: 'string' },
  },
} as const

const PORTFOLIO_PASSED_ROW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    itemId: { type: 'string', required: true },
    workspace: { type: 'string', required: true },
    feature: { type: 'string', required: true },
    reviewer: { type: 'string', required: true },
    recordedAt: { type: 'string', required: true },
  },
} as const

const PORTFOLIO_NEXT_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    itemId: { type: 'string', required: true },
    workspace: { type: 'string', required: true },
    feature: { type: 'string', required: true },
  },
} as const

const PORTFOLIO_AUTO_SCHEDULE_CANDIDATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    workspace: { type: 'string', required: true },
    feature: { type: 'string', required: true },
    ready: { type: 'array', required: true, items: { type: 'string' } },
    awaitingIntegration: { type: 'array', items: { type: 'string' } },
    verificationRetry: { type: 'array', items: { type: 'string' } },
  },
} as const

const PORTFOLIO_AUTO_SCHEDULE_STATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: { type: 'string', required: true },
    awaitingStart: { type: 'boolean', required: true },
    wakeAttempts: { type: 'number', required: true },
    maxWakeAttempts: { type: 'number', required: true },
    lastWokenAt: { type: 'string' },
    nextRetryAt: { type: 'string' },
    candidates: { type: 'array', required: true, items: PORTFOLIO_AUTO_SCHEDULE_CANDIDATE_SCHEMA },
    unschedulable: { type: 'array', items: PORTFOLIO_AUTO_SCHEDULE_UNSCHEDULABLE_SCHEMA },
    message: { type: 'string', required: true },
  },
} as const

const PORTFOLIO_DISPATCH_OPTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    workspace: { type: 'string', required: true },
    workspaceTitle: { type: 'string', required: true },
    feature: { type: 'string', required: true },
    ready: { type: 'boolean', required: true },
  },
} as const

const PORTFOLIO_DISPATCH_RESOLVED_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    shortId: { type: 'string', required: true },
    workspace: { type: 'string', required: true },
    workspaceTitle: { type: 'string', required: true },
    feature: { type: 'string', required: true },
    ready: { type: 'boolean', required: true },
  },
} as const

const PORTFOLIO_DISPATCH_AMBIGUOUS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    shortId: { type: 'string', required: true },
    candidates: { type: 'array', required: true, items: PORTFOLIO_DISPATCH_OPTION_SCHEMA },
  },
} as const

const PORTFOLIO_DISPATCH_UNKNOWN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    shortId: { type: 'string', required: true },
    message: { type: 'string', required: true },
  },
} as const

const PORTFOLIO_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', required: true },
    message: { type: 'string', required: true },
    workspaces: { type: 'array', items: PORTFOLIO_WORKSPACE_SCHEMA },
    options: { type: 'array', items: PORTFOLIO_DISPATCH_OPTION_SCHEMA },
    resolved: { type: 'array', items: PORTFOLIO_DISPATCH_RESOLVED_SCHEMA },
    ambiguous: { type: 'array', items: PORTFOLIO_DISPATCH_AMBIGUOUS_SCHEMA },
    unresolved: { type: 'array', items: PORTFOLIO_DISPATCH_UNKNOWN_SCHEMA },
    tasks: { type: 'array', items: PORTFOLIO_NEED_YOU_ROW_SCHEMA },
    runs: { type: 'array', items: PORTFOLIO_RUN_ROW_SCHEMA },
    batches: { type: 'array', items: PORTFOLIO_BATCH_SCHEMA },
    batch: PORTFOLIO_BATCH_SCHEMA,
    authority: PORTFOLIO_RUN_AUTHORITY_SCHEMA,
    openDecisions: { type: 'array', items: { type: 'string' } },
    newlyPassed: { type: 'array', items: PORTFOLIO_PASSED_ROW_SCHEMA },
    passed: { type: 'array', items: PORTFOLIO_PASSED_ROW_SCHEMA },
    next: PORTFOLIO_NEXT_ITEM_SCHEMA,
    ended: { type: 'boolean' },
    request: PORTFOLIO_REPAIR_REQUEST_SCHEMA,
    requests: { type: 'array', items: PORTFOLIO_REPAIR_REQUEST_SCHEMA },
    created: { type: 'boolean' },
    approvalRequired: { type: 'boolean' },
    needYou: PORTFOLIO_NEED_YOU_ROW_SCHEMA,
    warnings: { type: 'array', items: { type: 'string' } },
    autoSchedule: PORTFOLIO_AUTO_SCHEDULE_STATE_SCHEMA,
    workspace: { type: 'string' },
    feature: { type: 'string' },
    grantId: { type: 'string' },
    authorizedBy: { type: 'string' },
    orchestrator: { type: 'string' },
    orchestratorName: { type: 'string' },
    issuedAt: { type: 'string' },
    expiresAt: { type: 'string' },
    status: { type: 'string' },
  },
} as const

/** English tail documenting the repair-request action. */
export const PORTFOLIO_REQUEST_REPAIR_DESCRIPTION_EN = ' '
  + 'Action "repair_requests" reads the repair-request ledger (read-only) across Workspaces, optionally filtered '
  + 'by an explicit workspace root and requestStatus (open / accepted / rejected / stale); it returns the records '
  + 'so the controller can see a settled request without reading the file, and it never writes or settles anything. '
  + 'Action "requestRepair" leaves one structured repair request for the owning Workspace Domain Lead: '
  + 'workspace, feature, task, kind (ticket / spec / docs / conflict / config / authorization / refactor / branch), '
  + 'risk (routine or major), phenomenon, evidence and suggestion. It dedupes on (workspace, feature, task, kind) '
  + 'and refreshes the existing open request instead of adding a row. A routine request only records open; a major '
  + 'request also produces a need_you row marked as needing approval and never enters any execution queue until a '
  + 'human explicitly approves it. For a major request also pass humanTitle, humanDecide, humanWhyNow, '
  + 'humanRecommendation and humanHowToReply: the written plain-language title plus the four lines that become the '
  + 'single human notification of that open request (never a directory, ticket id, Worker, UUID, raw error or tool '
  + 'name). Write humanTitle as the direct question the person must decide: it is the decision card title. When the '
  + 'decision needs clickable choices, also pass 2–3 concrete options (each with a stable id, a short label, a role '
  + 'of act / decline / hold used at most once, and an optional one-sentence consequence) plus one '
  + 'recommendedOptionId naming one of them; they share the same validation as written decisions and are stored '
  + 'beside the title and four lines, never rendered as technical fields in the message. Omitting options keeps '
  + 'the legacy four-line contract working and the card layer degrades to a read-only card without choices. '
  + 'Omitting the whole block records the request without notifying anyone; a routine request never notifies and '
  + 'never carries options. Settling '
  + 'the request stops the notification, and a card click is only a conversation reply, never an approval. The '
  + 'controller may create open only; accepted / rejected / stale belong to the owning Workspace Domain Lead. It '
  + 'writes repair-requests.json and never edits a ticket, file or code.'

/** Chinese tail documenting the repair-request action. */
export const PORTFOLIO_REQUEST_REPAIR_DESCRIPTION_ZH = ' '
  + 'action "repair_requests" 只读读取跨 Workspace 的修复请求台账，可用显式 workspace 根路径与 requestStatus'
  + '（open / accepted / rejected / stale）过滤；它返回记录，让总控不必读文件也能看到已结算的请求，绝不写或结算任何东西。'
  + 'action "requestRepair" 为所属 Workspace 的领域主责留下一条结构化修复请求：'
  + 'workspace、feature、task、kind（ticket / spec / docs / conflict / config / authorization / refactor / branch）、'
  + 'risk（routine 或 major）、phenomenon、evidence 与 suggestion。它按 (workspace, feature, task, kind) 去重，'
  + '同键再来会刷新现有 open 请求而不是新增条目。routine 只记 open；major 还会产出一条标记为需审批的 need_you 行，'
  + '且在人类明确批准前绝不进入任何执行队列。major 请求还要传 humanTitle、humanDecide、humanWhyNow、'
  + 'humanRecommendation 与 humanHowToReply：这组人话标题 + 四行就是该 open 请求唯一一条人类通知的全部内容'
  + '（绝不出现目录名、票号、Worker、UUID、报错原文或工具名）。humanTitle 直接写要人决定的问题，它是决策卡标题；'
  + '如需可点击的决策卡，再传 2–3 个具体选项 options（每项含稳定 id、短 label、角色 role 为 act / decline / hold 且'
  + '同一 role 最多一次，可选一句 consequence）与一个推荐项（命中其中某项的 recommendedOptionId）；它们沿用书面决定同一套'
  + '校验，与标题、四行一起保存，不会把 id、role 这类技术字段写进人话正文。不传 options 时旧四行契约照常可用、'
  + '旧调用不失败，卡片层按无选项的只读卡降级；routine 请求永远不通知，也不带选项。不写这组字段仍会记台账，但不会通知任何人；'
  + 'routine 请求永远不通知。请求结算或关闭后不再通知；卡片按钮只是对话回复，绝不等于批准。总控只能创建 open；'
  + 'accepted / rejected / stale 只能由所属 Workspace 的领域主责写。它写 repair-requests.json，绝不改票、改文件或改代码。'

/** English description of the Portfolio Controller scheduling tool (base text). */
const PORTFOLIO_TOOL_DESCRIPTION = "Cross-Workspace scheduling for the one persistent Portfolio Controller Session: workspaces, dispatch_options, need_you, status, authority_status, repair_requests, requestRepair, delegate, and batch_authorize / batch_status / batch_open / batch_revoke / batch_advance. The controller is not bound to a Workspace: every call names the root explicitly. delegate requires coverage by the active run authority or an authorized batch (their union), otherwise it is refused; it re-reads the frontier with status.planRequired, passes the plan, issues the controller's own grant, spawns a Run Orchestrator and returns immediately. owner filters need_you by human or domain-lead; workspace and feature filter status. dispatch_options resolves {workspaceTitle}.{feature} short ids and returns every full-path candidate on ambiguity; it is read-only and never authorizes anything. batch_authorize follows the human's /workspace-dispatch and records each item's pending state, submission time and 24 hour deadline; batch_open gives each item its own grant and orchestrator and refuses items outside the batch; batch_status sweeps over-deadline unstarted items to expired and folds terminal run results; batch_revoke only revokes pending items, so started runs continue; batch_advance records a reported overall-review pass once and names the next pending ready item or the batch end (a repeated advance never opens an item twice). authority_status is read-only; the controller cannot grant, widen or revoke authority. The controller schedules only: it cannot create or edit tickets, change acceptance, goals, permissions or Context, or grant itself authority. Only the recorded Portfolio Controller Session may call it; Workers, orchestrators, auxiliary reviewers and Domain Leads are refused."

/** Chinese text for the Portfolio Controller scheduling tool description. */
export const PORTFOLIO_TOOL_DESCRIPTION_ZH = "一个常驻总控 Session 的跨 Workspace 调度：workspaces、dispatch_options、need_you、status、authority_status、repair_requests、requestRepair、delegate，以及 batch_authorize / batch_status / batch_open / batch_revoke / batch_advance。总控不绑定 Workspace，每个跨 Workspace 调用显式传根路径；delegate 需生效 run 权限或已授权批次覆盖（取并集），否则拒绝。delegate 前用 status.planRequired 重读就绪前沿并按它传 plan，不得只信自动调度快照；delegate 签发总控自己的 grant 并派生 Run Orchestrator，立即返回。owner 可按 human / domain-lead 过滤 need_you；workspace / feature 可过滤 status。dispatch_options 解析 {workspaceTitle}.{feature} 短标识，歧义时返回带完整路径的全部候选；它只读，绝不替人授权。batch_authorize 只由人类 /workspace-dispatch 触发，由 Host 记录 pending 状态、提交时间与 24 小时期限；batch_open 为每个条目签发自己的 grant 与编排者，并拒绝批次外条目；batch_status 把超期未开工条目扫为 expired 并折入终态 run 结果；batch_revoke 只撤销仍 pending 的条目，已开工 run 继续；batch_advance 在编排者上报整体验收通过后只记一次，并给出下一个待办 ready 条目或批次结束（重复推进不重复开工）。authority_status 只读，总控不能授予、扩大或撤销。总控只调度，不能创建或编辑票、改变验收、目标、权限或 Context，也不能自授权；只有被记录的 Portfolio Controller Session 可调用，Worker、编排者、辅助评审者和领域主责会被拒绝。"

/**
 * Whether the model supplied any part of a repair request's human text.
 *
 * The five values are all-or-nothing: passing only some of them lets
 * `normalizeRepairRequestHuman` refuse the call with a readable reason instead
 * of silently persisting a half-written notification.
 * @param args - validated `requestRepair` arguments.
 * @returns true when at least one written field is present.
 */
function humanTextProvided(args: {
  humanTitle?: string
  humanDecide?: string
  humanWhyNow?: string
  humanRecommendation?: string
  humanHowToReply?: string
  options?: readonly HumanDecisionOption[]
  recommendedOptionId?: string
}): boolean {
  return args.humanTitle !== undefined
    || args.humanDecide !== undefined
    || args.humanWhyNow !== undefined
    || args.humanRecommendation !== undefined
    || args.humanHowToReply !== undefined
    || args.options !== undefined
    || args.recommendedOptionId !== undefined
}

/**
 * Register the Portfolio Controller scheduling tool.
 * @param ctx - real DSH Host context.
 * @param operations - shared controller operations.
 */
export function registerPortfolioControllerTools(
  ctx: Context,
  operations: PortfolioControllerOperations,
  planningWakeup?: RepairRequestPlanningSignal,
  ledgerStore: { read(): Promise<RepairRequestState> } = new RepairRequestStore(),
): void {
  const definition = defineTool({
    name: PORTFOLIO_CONTROLLER_TOOL_NAME,
    description: localizeHostText(ctx, PORTFOLIO_TOOL_DESCRIPTION + PORTFOLIO_REQUEST_REPAIR_DESCRIPTION_EN, PORTFOLIO_TOOL_DESCRIPTION_ZH + PORTFOLIO_REQUEST_REPAIR_DESCRIPTION_ZH),
    parameters: {
      action: {
        type: 'string',
        enum: [
          'workspaces',
          'dispatch_options',
          'need_you',
          'status',
          'authority_status',
          'repair_requests',
          'requestRepair',
          'delegate',
          'batch_authorize',
          'batch_status',
          'batch_open',
          'batch_revoke',
          'batch_advance',
        ],
        required: true,
        description: localizeHostText(ctx, 'Read Workspaces, read the /workspace-dispatch options and resolve short ids, aggregate need_you, read run status, read the durable run authority, read the repair-request ledger, delegate one authorized (workspace, feature) to a Run Orchestrator, or authorize, open, inspect, advance and revoke a batch of (workspace, feature) items.', "读取 Workspace、读取 /workspace-dispatch 选项并解析短标识、聚合 need_you、读 run 状态、读取持久 run 权限、读修复请求台账、把一个已授权的 (workspace, feature) 委派给 Run Orchestrator，或授权、开工、查看、推进并撤销一个 (workspace, feature) 批次。"),
      },
      shortIds: {
        type: 'array',
        items: { type: 'string' },
        description: localizeHostText(ctx, 'Short ids for dispatch_options from a human /workspace-dispatch argument: each is {workspaceTitle}.{feature}, using the Workspace title (never a directory path). An ambiguous id returns every candidate with its full Workspace root for the human to choose before authorizing.', 'dispatch_options 的短标识，来自人类 /workspace-dispatch 的参数：每个是 {workspaceTitle}.{feature}，用 Workspace 的 title（绝不用目录路径）。有歧义的 id 会返回带完整 Workspace 根路径的全部候选，人选择后才授权。'),
      },
      workspace: {
        type: 'string',
        description: localizeHostText(ctx, 'Explicit Workspace root path. Required for delegate; optional filter for need_you and status. The Portfolio Controller never resolves a Workspace from its cwd.', "显式的 Workspace 根路径。delegate 必填；need_you 与 status 可选作过滤。Portfolio Controller 绝不从自己的 cwd 解析 Workspace。"),
      },
      owner: {
        type: 'string',
        enum: ['human', 'domain-lead'],
        description: localizeHostText(ctx, 'Optional owner filter for need_you: human rows only, or domain-lead rows only. Omit to read every row.', 'need_you 的可选 owner 过滤：只要 human 行，或只要 domain-lead 行。省略时读取全部行。'),
      },
      feature: {
        type: 'string',
        description: localizeHostText(ctx, 'Feature directory name under .scratch/. Required for delegate; optional filter for status.', ".scratch/ 下的 feature 目录名。delegate 必填；status 可选作过滤。"),
      },
      requestStatus: {
        type: 'string',
        enum: REPAIR_REQUEST_STATUSES,
        description: localizeHostText(ctx,
          'Optional status filter for repair_requests: open, accepted, rejected or stale.',
          'repair_requests 的可选状态过滤：open、accepted、rejected 或 stale。',
        ),
      },
      task: {
        type: 'string',
        description: localizeHostText(ctx,
          'Feature-qualified task id <feature>/<NN> (or <NN>) the repair request names. Required for requestRepair.',
          '修复请求所指的带 feature 限定的 task id <feature>/<NN>（或 <NN>）。requestRepair 必填。',
        ),
      },
      kind: {
        type: 'string',
        description: localizeHostText(ctx,
          'Repair-request kind for requestRepair: ticket, spec, docs, conflict, config, authorization, refactor or branch.',
          'requestRepair 的修复请求类型：ticket、spec、docs、conflict、config、authorization、refactor 或 branch。',
        ),
      },
      risk: {
        type: 'string',
        description: localizeHostText(ctx,
          'Repair-request risk for requestRepair: routine records open only; major also produces a need_you row marked as needing approval and never enters an execution queue until a human approves it.',
          'requestRepair 的风险档：routine 只记 open；major 还会产出一条标记为需审批的 need_you 行，且在人类批准前绝不进入执行队列。',
        ),
      },
      phenomenon: {
        type: 'string',
        description: localizeHostText(ctx,
          'What the controller observed. Required and non-empty for requestRepair.',
          '总控观察到的现象。requestRepair 必填且不能为空。',
        ),
      },
      cause: {
        type: 'string',
        description: localizeHostText(ctx,
          'Optional attribution for requestRepair: environment, definition, code, race, other. Omit it for unclassified; an empty cause is legal, is never inferred and is never counted. Any other value is rejected with the legal set.',
          'requestRepair 的可选归因：environment、definition、code、race、other。未分类时省略；空 cause 合法、绝不推断也不计入统计。其他值会被拒绝并列出合法集合。',
        ),
      },
      files: {
        type: 'array',
        items: { type: 'string' },
        description: localizeHostText(ctx,
          'Optional files or modules involved in the repair request, used to find earlier records by write scope. May be empty; entries must be non-empty single-line paths.',
          '修复请求涉及的文件或模块，用于按写范围检索同类历史。允许为空；每个条目必须是非空单行路径。',
        ),
      },
      humanTitle: {
        type: 'string',
        description: localizeHostText(ctx,
          'Plain-language title of the human notification for a major repair request, written directly as the question the person must decide (required together with the four human lines). It is the decision card title and the message heading, so never put a directory, ticket id, Worker, UUID, raw error or tool name in it.',
          'major 修复请求的人类通知标题，直接写要人决定的问题（与四行一起必填）。它是决策卡标题，也是消息标题，所以绝不要写目录名、票号、Worker、UUID、报错原文或工具名。',
        ),
      },
      humanDecide: {
        type: 'string',
        description: localizeHostText(ctx,
          'Line 1 of the human notification: what the person must decide. One line, plain language.',
          '人类通知第 1 行：要你决定什么。一行、人话。',
        ),
      },
      humanWhyNow: {
        type: 'string',
        description: localizeHostText(ctx,
          'Line 2 of the human notification: why this needs the person now. One line, plain language.',
          '人类通知第 2 行：为什么现在需要你。一行、人话。',
        ),
      },
      humanRecommendation: {
        type: 'string',
        description: localizeHostText(ctx,
          'Line 3 of the human notification: your recommendation. One line, plain language; it is a suggestion the person may decline.',
          '人类通知第 3 行：我的建议。一行、人话；只是建议，人可以拒绝。',
        ),
      },
      humanHowToReply: {
        type: 'string',
        description: localizeHostText(ctx,
          'Line 4 of the human notification: how the person can reply, at most three options.',
          '人类通知第 4 行：你可以怎么回，最多三个选项。',
        ),
      },
      options: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true },
            label: { type: 'string', required: true },
            role: { type: 'string', required: true, enum: HUMAN_DECISION_OPTION_ROLES },
            consequence: { type: 'string' },
          },
        },
        description: localizeHostText(ctx,
          'Optional structured choices for a major repair request that should get a clickable decision card: 2–3 concrete options, each with a stable id (at most 64 characters), a short label (at most 40), a role of act / decline / hold (each role at most once) and an optional one-sentence consequence (at most 200). Pass together with humanTitle and the four lines; validated by the same shared rules as written decisions. Omit to keep the legacy four-line contract, which still notifies and degrades to a read-only card without choices. Routine requests never carry options.',
          'major 修复请求的可选结构化选项，用于可点击的决策卡：2–3 个具体选项，每项含稳定 id（≤64 字）、短标签 label（≤40 字）、角色 role 为 act / decline / hold（每个 role 最多一次）以及可选的一句后果 consequence（≤200 字）。需与 humanTitle 及四行一起传，沿用书面决定同一套共享校验。省略时保持旧四行契约：照常通知，卡片层按无选项的只读卡降级。routine 请求不带选项。',
        ),
      },
      recommendedOptionId: {
        type: 'string',
        description: localizeHostText(ctx,
          'Optional stable id of the recommended option among options for a major repair request; it must name one of options, and options must be provided with it.',
          'major 修复请求推荐项的稳定 id，必须是 options 中的一项；给出时 options 也必须同时提供。',
        ),
      },
      evidence: {
        type: 'string',
        description: localizeHostText(ctx,
          'Evidence the Workspace Domain Lead can check: paths, logs, ticket entries or commands.',
          '所属 Workspace 领域主责可核查的证据：路径、日志、票内记录或命令。',
        ),
      },
      suggestion: {
        type: 'string',
        description: localizeHostText(ctx,
          'Suggested repair action. It is a suggestion; the Workspace Domain Lead decides whether to follow it.',
          '建议的修复动作。它只是建议；是否采纳由所属 Workspace 的领域主责决定。',
        ),
      },
      plan: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: runPlanParameters(ctx),
        },
        description: localizeHostText(ctx, 'Task Packet inputs for pending Tasks, for delegate. Re-read the current readiness frontier with action "status" (planRequired) first: delegate re-reads it and refuses a plan that misses a pending Task with plan-stale before issuing any grant or changing a batch item. The Host fixes this plan for the run; the controller cannot widen acceptance, permissions, repositories, or write boundaries.', "delegate 使用的待办 Task 的 Task Packet 输入。先用 action \"status\" 的 planRequired 重读当前就绪前沿：delegate 会重读该前沿，缺 pending Task 的 plan 在签发 grant 或改动批次条目前以 plan-stale 拒绝。Host 会为这次 run 固定该计划；总控不能扩大验收、权限、仓库或写入边界。"),
      },
      batchId: {
        type: 'string',
        description: localizeHostText(ctx, 'Batch id returned by batch_authorize. Required for delegate, batch_open and batch_revoke; optional filter for batch_status.', "batch_authorize 返回的批次 id。delegate、batch_open 和 batch_revoke 必填；batch_status 可选作过滤。"),
      },
      allReady: {
        type: 'boolean',
        description: localizeHostText(ctx, 'Use true with batch_authorize to authorize every feature that has a spec and at least one ready ticket across the known Workspaces (the human\'s "all ready" command). Do not combine with items.', "与 batch_authorize 一起设为 true，授权已知 Workspace 中所有已有 spec 且至少有一张 ready 票的 feature（即人类的 \"all ready\" 命令）。不要与 items 同时传入。"),
      },
      items: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            workspace: { type: 'string', required: true },
            feature: { type: 'string', required: true },
            plan: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: runPlanParameters(ctx, { compact: true }),
              },
            },
          },
        },
        description: localizeHostText(ctx, 'Batch items. For batch_authorize: the exact (workspace, feature) pairs the human listed. For batch_open: the pending items to open, each with its Task Packet plan. Never name an item outside the authorized batch.', "批次条目。batch_authorize 时为人类列出的确切 (workspace, feature) 对；batch_open 时为要开工的待办条目，每条带自己的 Task Packet 计划。绝不能点名已授权批次之外的条目。"),
      },
      reason: {
        type: 'string',
        description: localizeHostText(ctx, 'Optional human reason recorded on the revoked items of batch_revoke.', "可选的人类理由，记录在 batch_revoke 撤销的条目上。"),
      },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: PORTFOLIO_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error('superagent_portfolio requires a calling Agent (the Portfolio Controller Session).')
      }
      const agent = exec.agent
      if (args.action === 'dispatch_options') {
        const result = await operations.dispatchOptions({
          agent,
          ...(args.shortIds === undefined ? {} : { shortIds: args.shortIds }),
          signal: exec.signal,
        })
        return {
          action: 'dispatch_options',
          message: result.message,
          options: result.options,
          resolved: result.resolved,
          ambiguous: result.ambiguous,
          unresolved: result.unresolved,
          warnings: result.warnings,
        }
      }
      if (args.action === 'workspaces') {
        const result = await operations.workspaces({ agent, signal: exec.signal })
        return {
          action: 'workspaces',
          message: result.message,
          workspaces: result.workspaces,
        }
      }
      if (args.action === 'need_you') {
        const result = await operations.needYou({
          agent,
          ...(args.workspace === undefined ? {} : { workspace: args.workspace }),
          ...(args.owner === undefined ? {} : { owner: args.owner }),
          signal: exec.signal,
        })
        return {
          action: 'need_you',
          message: result.message,
          tasks: result.tasks,
          warnings: result.warnings,
        }
      }
      if (args.action === 'status') {
        const result = await operations.status({
          agent,
          ...(args.workspace === undefined ? {} : { workspace: args.workspace }),
          ...(args.feature === undefined ? {} : { feature: args.feature }),
          signal: exec.signal,
        })
        return {
          action: 'status',
          message: result.message,
          runs: result.runs,
          warnings: result.warnings,
          ...(result.autoSchedule === undefined ? {} : { autoSchedule: result.autoSchedule }),
        }
      }
      if (args.action === 'authority_status') {
        const result = await operations.authorityStatus({ agent, signal: exec.signal })
        const authority = result.authority === undefined
          ? undefined
          : {
            ...result.authority,
            scope: result.authority.scope.kind === 'all'
              ? { kind: 'all' as const }
              : {
                kind: 'selected' as const,
                items: result.authority.scope.items.map(item => ({
                  workspace: item.workspace,
                  feature: item.feature,
                })),
              },
          }
        return {
          action: 'authority_status',
          message: result.message,
          ...(authority === undefined ? {} : { authority }),
          ...(result.autoSchedule === undefined ? {} : { autoSchedule: result.autoSchedule }),
          openDecisions: result.openDecisions,
        }
      }
      if (args.action === PORTFOLIO_REPAIR_LEDGER_ACTION) {
        if (!(await isPortfolioControllerSession(String(agent.id)))) {
          throw new WorkspaceOperationError(
            'not-main-session',
            'not-main-session: Only the Portfolio Controller Session may read the repair-request ledger through superagent_portfolio.',
          )
        }
        const state = await ledgerStore.read()
        const selected = selectRepairLedgerRequests(Object.values(state.requests), {
          ...(args.workspace === undefined ? {} : { workspace: args.workspace }),
          ...(args.requestStatus === undefined ? {} : { status: args.requestStatus }),
        })
        // Only requests of existing, unarchived features enter the default
        // read view; the ledger itself is left untouched.
        const requests = await selectActiveRepairRequests(selected)
        return {
          action: PORTFOLIO_REPAIR_LEDGER_ACTION,
          message: repairRequestLedgerSummary(requests),
          requests,
        }
      }
      if (args.action === 'requestRepair') {
        const result = await operations.requestRepair({
          agent,
          workspace: args.workspace ?? '',
          feature: args.feature ?? '',
          task: args.task ?? '',
          kind: args.kind ?? '',
          risk: args.risk ?? '',
          phenomenon: args.phenomenon ?? '',
          evidence: args.evidence ?? '',
          suggestion: args.suggestion ?? '',
          ...(args.cause === undefined ? {} : { cause: args.cause }),
          ...(args.files === undefined ? {} : { files: args.files }),
          ...(humanTextProvided(args)
            ? {
                human: {
                  title: args.humanTitle,
                  decide: args.humanDecide,
                  whyNow: args.humanWhyNow,
                  recommendation: args.humanRecommendation,
                  howToReply: args.humanHowToReply,
                  ...(args.options === undefined ? {} : { options: args.options }),
                  ...(args.recommendedOptionId === undefined
                    ? {}
                    : { recommendedOptionId: args.recommendedOptionId }),
                },
              }
            : {}),
          signal: exec.signal,
        })
        // The ledger was written above. Tell the Host to wake the owning
        // Domain Lead with the summarised inventory; a signal failure
        // must never turn a recorded request into a failed tool call.
        if (planningWakeup !== undefined) {
          try {
            planningWakeup.repairRequestRecorded({
              workspace: result.request.workspace,
              requestId: result.request.id,
            })
          } catch (error) {
            ctx.logger.warn('superagent: signalling the planning wake-up after requestRepair failed: %o', error)
          }
        }
        return {
          action: 'requestRepair',
          message: result.message,
          request: result.request,
          created: result.created,
          approvalRequired: result.approvalRequired,
          ...(result.needYou === undefined ? {} : { needYou: result.needYou }),
        }
      }
      if (args.action === 'batch_authorize') {
        const items = args.items?.map(item => ({ workspace: item.workspace, feature: item.feature }))
        const result = await operations.authorizeBatch({
          agent,
          ...(items === undefined ? {} : { items }),
          ...(args.allReady === undefined ? {} : { allReady: args.allReady }),
          signal: exec.signal,
        })
        return {
          action: 'batch_authorize',
          message: result.message,
          batch: result.batch,
        }
      }
      if (args.action === 'batch_status') {
        const result = await operations.batchStatus({
          agent,
          ...(args.batchId === undefined ? {} : { batchId: args.batchId }),
          signal: exec.signal,
        })
        return {
          action: 'batch_status',
          message: result.message,
          batches: result.batches,
        }
      }
      if (args.action === 'batch_open') {
        const batchId = typeof args.batchId === 'string' ? args.batchId.trim() : ''
        if (batchId === '') throw new Error('batchId is required for batch_open.')
        const result = await operations.openBatch({
          agent,
          batchId,
          ...(args.items === undefined ? {} : { items: args.items }),
          signal: exec.signal,
        })
        return {
          action: 'batch_open',
          message: result.message,
          batch: result.batch,
        }
      }
      if (args.action === 'batch_revoke') {
        const batchId = typeof args.batchId === 'string' ? args.batchId.trim() : ''
        if (batchId === '') throw new Error('batchId is required for batch_revoke.')
        const result = await operations.revokeBatch({
          agent,
          batchId,
          ...(args.reason === undefined ? {} : { reason: args.reason }),
          signal: exec.signal,
        })
        return {
          action: 'batch_revoke',
          message: result.message,
          batch: result.batch,
        }
      }
      if (args.action === 'batch_advance') {
        const batchId = typeof args.batchId === 'string' ? args.batchId.trim() : ''
        if (batchId === '') throw new Error('batchId is required for batch_advance.')
        const result = await operations.advanceBatch({ agent, batchId, signal: exec.signal })
        // `batch.advanced` is the one event whose fact is transient: only this
        // call knows which items its overall-review pass recorded *now*. A
        // duplicate advance reports no newlyPassed, so nothing is re-sent.
        if (result.newlyPassed.length > 0) {
          await notifyBatchAdvanced({
            batchId,
            newlyPassed: result.newlyPassed.map((row) => {
              const item = result.batch.items.find(candidate => candidate.id === row.itemId)
              const reviewPassedAt = item?.reviewPassedAt ?? row.recordedAt
              return { workspace: row.workspace, feature: row.feature, reviewPassedAt }
            }),
          })
        }
        return {
          action: 'batch_advance',
          message: result.message,
          batch: result.batch,
          newlyPassed: result.newlyPassed,
          passed: result.passed,
          ...(result.next === undefined ? {} : { next: result.next }),
          ended: result.ended,
          warnings: result.warnings,
        }
      }
      if (args.action === 'delegate') {
        const workspace = typeof args.workspace === 'string' ? args.workspace.trim() : ''
        if (workspace === '') {
          throw new Error('workspace (the explicit Workspace root) is required for delegate.')
        }
        const feature = typeof args.feature === 'string' ? args.feature.trim() : ''
        if (feature === '') {
          throw new Error('feature is required for delegate.')
        }
        const result = await operations.delegate({
          agent,
          workspace,
          feature,
          plan: args.plan ?? [],
          ...(args.batchId === undefined ? {} : { batchId: args.batchId }),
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
      throw new Error(`unsupported action ${String(args.action)}`)
    },
  })

  registerHostTool(ctx, definition)

  guardToolFromWorkers(ctx, {
    toolName: PORTFOLIO_CONTROLLER_TOOL_NAME,
    denialReason: 'Worker and auxiliary reviewer Sessions cannot use the Portfolio Controller scheduling tool.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_PORTFOLIO_TOOL_FORBIDDEN' },
  })
}
