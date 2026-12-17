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
import { guardToolFromWorkers } from './worker-tool-visibility.js'
import {
  PORTFOLIO_CONTROLLER_TOOL_NAME,
} from './portfolio-controller.js'
import type { PortfolioControllerOperations } from './portfolio-controller.js'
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

const PORTFOLIO_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', required: true },
    message: { type: 'string', required: true },
    workspaces: { type: 'array', items: PORTFOLIO_WORKSPACE_SCHEMA },
    tasks: { type: 'array', items: PORTFOLIO_NEED_YOU_ROW_SCHEMA },
    runs: { type: 'array', items: PORTFOLIO_RUN_ROW_SCHEMA },
    warnings: { type: 'array', items: { type: 'string' } },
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

/**
 * Register the Portfolio Controller scheduling tool.
 * @param ctx - real DSH Host context.
 * @param operations - shared controller operations.
 */
export function registerPortfolioControllerTools(
  ctx: Context,
  operations: PortfolioControllerOperations,
): void {
  registerHostTool(ctx, defineTool({
    name: PORTFOLIO_CONTROLLER_TOOL_NAME,
    description: 'Cross-Workspace scheduling for the one persistent Portfolio Controller Session. '
      + 'The controller is not bound to any Workspace: every cross-Workspace call names the Workspace root explicitly and never resolves one from a working directory. '
      + 'Action "workspaces" lists the Superagent Workspaces and their roots. '
      + 'Action "need_you" reads the person-stage tickets across Workspaces, optionally filtered by workspace root (read-only, derived). '
      + 'Action "status" reads run status across Workspaces, optionally filtered by workspace root and feature (read-only). '
      + 'Action "delegate" schedules one (workspace, feature): the Host issues the Portfolio Controller\'s own run grant whose workspace is that root and whose authorizedBy is the controller Session, then spawns a Run Orchestrator bound to the grant using the given Task Packet plan unchanged; it returns immediately with the grant and orchestrator identity. '
      + 'The controller schedules only: it cannot create or edit tickets, change acceptance criteria, goals, non-goals or permissions, write Context authority, or change a permission boundary; those stay with each Workspace main Session and over-privileged calls are refused. '
      + 'Pass the Workspace root explicitly for delegate; before delegating, read-only verify the feature has a spec and ready tickets. '
      + 'Only the recorded Portfolio Controller Session may call this tool; Workers, orchestrators, auxiliary reviewers and ordinary main Sessions are refused.',
    parameters: {
      action: {
        type: 'string',
        enum: ['workspaces', 'need_you', 'status', 'delegate'],
        required: true,
        description: 'Read Workspaces, aggregate need_you, read run status, or delegate one (workspace, feature) to a Run Orchestrator.',
      },
      workspace: {
        type: 'string',
        description: 'Explicit Workspace root path. Required for delegate; optional filter for need_you and status. The Portfolio Controller never resolves a Workspace from its cwd.',
      },
      feature: {
        type: 'string',
        description: 'Feature directory name under .scratch/. Required for delegate; optional filter for status.',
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
  }))

  guardToolFromWorkers(ctx, {
    toolName: PORTFOLIO_CONTROLLER_TOOL_NAME,
    denialReason: 'Worker and auxiliary reviewer Sessions cannot use the Portfolio Controller scheduling tool.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_PORTFOLIO_TOOL_FORBIDDEN' },
  })
}
