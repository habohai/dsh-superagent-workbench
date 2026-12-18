/**
 * Model-facing Portfolio Controller tool. Only the one persistent, Workspace-
 * unbound Portfolio Controller Session may call it: it reads need_you / run
 * status across Workspaces and delegates one (workspace, feature) with an
 * explicit Workspace root. It never creates tickets, changes acceptance
 * criteria, writes Context authority, or changes a permission boundary.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { registerHostTool } from './host-i18n.js'
import { HOST_DESCRIPTION_ZH } from './host-description-zh.js'
import { hostLanguage } from './host-language.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'
import {
  PORTFOLIO_CONTROLLER_TOOL_NAME,
} from './portfolio-controller.js'
import type { PortfolioControllerOperations } from './portfolio-controller.js'
import type { RepairRequestPlanningSignal } from './planning-wakeup.js'
import { RUN_PLAN_PARAMETERS } from './workspace-run-tools.js'

const PORTFOLIO_WORKSPACE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    root: { type: 'string', required: true },
    title: { type: 'string', required: true },
    mainSessionId: { type: 'string' },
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
    settledAt: { type: 'string' },
    settledBy: { type: 'string' },
    resolution: { type: 'string' },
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
const PORTFOLIO_REQUEST_REPAIR_DESCRIPTION_EN = ' '
  + 'Action "requestRepair" leaves one structured repair request for the owning Workspace planning Session: '
  + 'workspace, feature, task, kind (ticket / spec / docs / conflict / config / authorization / refactor / branch), '
  + 'risk (routine or major), phenomenon, evidence and suggestion. It dedupes on (workspace, feature, task, kind) '
  + 'and refreshes the existing open request instead of adding a row. A routine request only records open; a major '
  + 'request also produces a need_you row marked as needing approval and never enters any execution queue until a '
  + 'human explicitly approves it. The controller may create open only; accepted / rejected / stale belong to the '
  + 'owning Workspace planning Session. It writes repair-requests.json and never edits a ticket, file or code.'

/** Chinese tail documenting the repair-request action. */
const PORTFOLIO_REQUEST_REPAIR_DESCRIPTION_ZH = ' '
  + 'action "requestRepair" 为所属 Workspace 的规划会话留下一条结构化修复请求：'
  + 'workspace、feature、task、kind（ticket / spec / docs / conflict / config / authorization / refactor / branch）、'
  + 'risk（routine 或 major）、phenomenon、evidence 与 suggestion。它按 (workspace, feature, task, kind) 去重，'
  + '同键再来会刷新现有 open 请求而不是新增条目。routine 只记 open；major 还会产出一条标记为需审批的 need_you 行，'
  + '且在人类明确批准前绝不进入任何执行队列。总控只能创建 open；accepted / rejected / stale 只能由所属 Workspace '
  + '的规划会话写。它写 repair-requests.json，绝不改票、改文件或改代码。'

/**
 * Register the Portfolio Controller scheduling tool.
 * @param ctx - real DSH Host context.
 * @param operations - shared controller operations.
 */
export function registerPortfolioControllerTools(
  ctx: Context,
  operations: PortfolioControllerOperations,
  planningWakeup?: RepairRequestPlanningSignal,
): void {
  const zh = hostLanguage(ctx) === 'zh'
  const text = (english: string, chinese: string): string => (zh ? chinese : english)
  const definition = defineTool({
    name: PORTFOLIO_CONTROLLER_TOOL_NAME,
    description: 'Cross-Workspace scheduling for the one persistent Portfolio Controller Session. '
      + 'The controller is not bound to any Workspace: every cross-Workspace call names the Workspace root explicitly and never resolves one from a working directory. '
      + 'Action "workspaces" lists the Superagent Workspaces and their roots. '
      + 'Action "need_you" reads the person-stage tickets across Workspaces, optionally filtered by workspace root (read-only, derived). '
      + 'Action "status" reads run status across Workspaces, optionally filtered by workspace root and feature (read-only). '
      + 'Action "authority_status" reads the durable human-granted run authority (active or revoked, its scope, who granted it and when; it never expires) plus the spec\'s still-undecided items; the controller can read it but never grant, widen or revoke it. '
      + 'Action "batch_authorize" is called after the human explicitly invokes /workspace-batch in this Session: it authorizes the listed (workspace, feature) items, or every ready feature across the known Workspaces with allReady: true, and the Host writes batches.json with each item\'s pending state, submission time and 24 hour deadline. '
      + 'Action "batch_status" reads all batches (or one by batchId), sweeps unstarted items past their deadline to expired, and folds terminal run results. '
      + 'Action "batch_open" opens pending items of one authorized batch by batchId with their Task Packet plans: each item gets its own run grant (authorizedBy = this Session) and Run Orchestrator, and an item outside the batch is refused. '
      + 'Action "batch_revoke" is called after a human /workspace-batch revoke and revokes only still-pending items; started runs continue. '
      + 'Action "batch_advance" is called after an orchestration report says a feature passed its overall review: it records that pass once (a duplicate report is a no-op), returns the newly passed items to report to the human, and names the next pending ready item of that batch — or that the batch ended. Open the next item with batch_open and its Task Packet plan; a repeated advance never opens an item twice. '
      + 'Action "delegate" schedules one (workspace, feature): the controller may start it when the active run authority covers it or an authorized batch names it (the union of both sources; a pair outside both is refused with a readable reason). The Host issues the Portfolio Controller\'s own run grant whose workspace is that root and whose authorizedBy is the controller Session, then spawns a Run Orchestrator bound to the grant using the given Task Packet plan unchanged; it returns immediately with the grant and orchestrator identity. '
      + 'The controller schedules only: it cannot create or edit tickets, change acceptance criteria, goals, non-goals or permissions, write Context authority, or change a permission boundary; those stay with each Workspace main Session and over-privileged calls are refused. '
      + 'Pass the Workspace root explicitly for delegate; before delegating, read-only verify the feature has a spec and ready tickets. '
      + 'Only the recorded Portfolio Controller Session may call this tool; Workers, orchestrators, auxiliary reviewers and ordinary main Sessions are refused.',
    parameters: {
      action: {
        type: 'string',
        enum: [
          'workspaces',
          'need_you',
          'status',
          'authority_status',
          'requestRepair',
          'delegate',
          'batch_authorize',
          'batch_status',
          'batch_open',
          'batch_revoke',
          'batch_advance',
        ],
        required: true,
        description: 'Read Workspaces, aggregate need_you, read run status, read the durable run authority, delegate one authorized (workspace, feature) to a Run Orchestrator, or authorize, open, inspect, advance and revoke a batch of (workspace, feature) items.',
      },
      workspace: {
        type: 'string',
        description: 'Explicit Workspace root path. Required for delegate; optional filter for need_you and status. The Portfolio Controller never resolves a Workspace from its cwd.',
      },
      feature: {
        type: 'string',
        description: 'Feature directory name under .scratch/. Required for delegate; optional filter for status.',
      },
      task: {
        type: 'string',
        description: text(
          'Feature-qualified task id <feature>/<NN> (or <NN>) the repair request names. Required for requestRepair.',
          '修复请求所指的带 feature 限定的 task id <feature>/<NN>（或 <NN>）。requestRepair 必填。',
        ),
      },
      kind: {
        type: 'string',
        description: text(
          'Repair-request kind for requestRepair: ticket, spec, docs, conflict, config, authorization, refactor or branch.',
          'requestRepair 的修复请求类型：ticket、spec、docs、conflict、config、authorization、refactor 或 branch。',
        ),
      },
      risk: {
        type: 'string',
        description: text(
          'Repair-request risk for requestRepair: routine records open only; major also produces a need_you row marked as needing approval and never enters an execution queue until a human approves it.',
          'requestRepair 的风险档：routine 只记 open；major 还会产出一条标记为需审批的 need_you 行，且在人类批准前绝不进入执行队列。',
        ),
      },
      phenomenon: {
        type: 'string',
        description: text(
          'What the controller observed. Required and non-empty for requestRepair.',
          '总控观察到的现象。requestRepair 必填且不能为空。',
        ),
      },
      evidence: {
        type: 'string',
        description: text(
          'Evidence the Workspace planning Session can check: paths, logs, ticket entries or commands.',
          '所属 Workspace 规划会话可核查的证据：路径、日志、票内记录或命令。',
        ),
      },
      suggestion: {
        type: 'string',
        description: text(
          'Suggested repair action. It is a suggestion; the Workspace planning Session decides whether to follow it.',
          '建议的修复动作。它只是建议；是否采纳由所属 Workspace 的规划会话决定。',
        ),
      },
      plan: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: RUN_PLAN_PARAMETERS,
        },
        description: 'Task Packet inputs for pending Tasks, for delegate. The Host fixes this plan for the run; the controller cannot widen acceptance, permissions, repositories, or write boundaries.',
      },
      batchId: {
        type: 'string',
        description: 'Batch id returned by batch_authorize. Required for delegate, batch_open and batch_revoke; optional filter for batch_status.',
      },
      allReady: {
        type: 'boolean',
        description: 'Use true with batch_authorize to authorize every feature that has a spec and at least one ready ticket across the known Workspaces (the human\'s "all ready" command). Do not combine with items.',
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
                properties: RUN_PLAN_PARAMETERS,
              },
            },
          },
        },
        description: 'Batch items. For batch_authorize: the exact (workspace, feature) pairs the human listed. For batch_open: the pending items to open, each with its Task Packet plan. Never name an item outside the authorized batch.',
      },
      reason: {
        type: 'string',
        description: 'Optional human reason recorded on the revoked items of batch_revoke.',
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
          signal: exec.signal,
        })
        // The ledger was written above. Tell the Host to wake the owning
        // planning Session with the summarised inventory; a signal failure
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

  registerHostTool(ctx, {
    ...definition,
    description: zh
      ? `${HOST_DESCRIPTION_ZH[definition.description] ?? definition.description}${PORTFOLIO_REQUEST_REPAIR_DESCRIPTION_ZH}`
      : `${definition.description}${PORTFOLIO_REQUEST_REPAIR_DESCRIPTION_EN}`,
  })

  guardToolFromWorkers(ctx, {
    toolName: PORTFOLIO_CONTROLLER_TOOL_NAME,
    denialReason: 'Worker and auxiliary reviewer Sessions cannot use the Portfolio Controller scheduling tool.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_PORTFOLIO_TOOL_FORBIDDEN' },
  })
}
