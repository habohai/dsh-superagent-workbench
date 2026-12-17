/**
 * Model-facing overall code review and closeout tool. The bound main Session
 * and the feature's run orchestrator may use it; Workers, auxiliary reviewers,
 * and other Sessions are rejected. An orchestrator may only use status,
 * record (without findingTasks) and auxiliary: findingTasks and close_issues
 * are refused for it. The review is recorded only after every Task is done
 * and integrated, once per completed Task set. It never edits implementation,
 * creates a PR, pushes, or merges a trunk branch.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { registerHostTool } from './host-i18n.js'
import type { FinalReviewOperations } from './final-review-operations.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const FINAL_REVIEW_TOOL_NAME = 'superagent_review'

const REVIEW_TASK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    title: { type: 'string', required: true },
    execution: { type: 'string', required: true },
    file: { type: 'string', required: true },
    integrated: { type: 'boolean', required: true },
  },
} as const

const REVIEW_SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    reviewer: { type: 'string', required: true },
    reviewerKind: { type: 'string', required: true },
    verdict: { type: 'string', required: true },
    summary: { type: 'string', required: true },
    findings: { type: 'array', required: true, items: { type: 'string' } },
    findingTaskIds: { type: 'array', required: true, items: { type: 'string' } },
    reviewedTaskIds: { type: 'array', required: true, items: { type: 'string' } },
    cycle: { type: 'integer', required: true },
    recordedAt: { type: 'string', required: true },
    file: { type: 'string', required: true },
    referenceTaskId: { type: 'string', required: true },
    referenceExecution: { type: 'integer' },
    reviewerSessionId: { type: 'string' },
    pr: { type: 'string' },
  },
} as const

const CLOSEOUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    message: { type: 'string', required: true },
    completedTasks: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          title: { type: 'string', required: true },
          file: { type: 'string', required: true },
        },
      },
    },
    unresolved: { type: 'array', required: true, items: { type: 'string' } },
    preservedWorktrees: { type: 'array', required: true, items: { type: 'string' } },
    preservedBranches: { type: 'array', required: true, items: { type: 'string' } },
    nextActions: { type: 'array', required: true, items: { type: 'string' } },
    unrepairedBugs: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          title: { type: 'string', required: true },
          regressionOf: { type: 'string' },
        },
      },
    },
    closeableExternalIssues: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          task: { type: 'string', required: true },
          platform: { type: 'string', required: true },
          ownerRepo: { type: 'string', required: true },
          number: { type: 'string', required: true },
          url: { type: 'string', required: true },
        },
      },
    },
  },
} as const

const CLOSE_ISSUE_SELECTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    task: { type: 'string', required: true },
    platform: { type: 'string', enum: ['gitee', 'github', 'gitlab'], required: true },
    ownerRepo: { type: 'string', required: true },
    number: { type: 'string', required: true },
  },
} as const

const CLOSE_OUTCOME_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    task: { type: 'string', required: true },
    issue: { type: 'string', required: true },
    url: { type: 'string', required: true },
    status: { type: 'string', required: true },
    reason: { type: 'string' },
    writtenBack: { type: 'boolean', required: true },
  },
} as const

const REVIEW_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', required: true },
    message: { type: 'string', required: true },
    workspace: { type: 'string', required: true },
    feature: { type: 'string', required: true },
    allDone: { type: 'boolean', required: true },
    reviewable: { type: 'boolean', required: true },
    reviewStale: { type: 'boolean', required: true },
    tasks: { type: 'array', required: true, items: REVIEW_TASK_SCHEMA },
    review: REVIEW_SUMMARY_SCHEMA,
    closeout: { type: 'object', required: true, properties: CLOSEOUT_SCHEMA.properties, additionalProperties: false },
    alreadyRecorded: { type: 'boolean' },
    changed: { type: 'boolean' },
    createdTaskIds: { type: 'array', items: { type: 'string' } },
    outcome: { type: 'string' },
    reviewerSessionId: { type: 'string' },
    authorized: { type: 'boolean' },
    externalClose: {
      type: 'object',
      additionalProperties: false,
      properties: {
        outcomes: { type: 'array', required: true, items: CLOSE_OUTCOME_SCHEMA },
        message: { type: 'string', required: true },
      },
    },
  },
} as const

/**
 * Register the plugin's overall review tool.
 * @param ctx - real DSH Host context.
 * @param operations - shared final-review operations.
 */
export function registerFinalReviewTools(ctx: Context, operations: FinalReviewOperations): void {
  registerHostTool(ctx, defineTool({
    name: FINAL_REVIEW_TOOL_NAME,
    description: 'Inspect, perform, and record the single overall code review for a Superagent feature after every Task is done and integrated, and close external issues only after explicit human authorization. '
      + 'Use action status for the all-done gate, review state, and the human-readable closeout summary (completed Tasks, unresolved items, unrepaired bug tickets with their Regression of target, external issues attached to locally fixed bug tickets that are closeable, preserved worktrees/branches, next actions). '
      + 'Use action record to record a review the main Session or the feature\'s run orchestrator performed itself with verdict pass or findings and findings text; findings can create new Task tickets from findingTasks (main Session only) and never fake a pass. '
      + 'Use action auxiliary to dispatch the official read-only auxiliary reviewer: it has no Task ticket, is not a formal Worker, is restricted to read-only tools plus structured_output, and cannot write tickets or Context records. '
      + 'Use action close_issues (main Session only) only after the human explicitly selects issues or approves the closeable batch: it closes those external Gitee/GitHub/GitLab issues, writes the close result or failure reason back onto the local ticket, and never closes an issue twice. Without that explicit authorization nothing external changes. '
      + 'The review is recorded at most once per completed Task set; a new Task reopens it and never lets the feature be reported all-done. '
      + 'The bound main Session and the feature\'s run orchestrator may call this tool. An orchestrator may use only action status, record without findingTasks, and auxiliary; findingTasks and close_issues are refused for an orchestrator. It never edits implementation, opens a PR, pushes, merges a trunk branch, or creates a Review Task.',
    parameters: {
      action: {
        type: 'string',
        enum: ['status', 'record', 'auxiliary', 'close_issues'],
        required: true,
        description: 'Read the gate/closeout, record a review by the main Session or the run orchestrator, dispatch a read-only auxiliary reviewer, or close explicitly authorized external issues.',
      },
      feature: {
        type: 'string',
        required: true,
        description: 'Feature directory name under .scratch/ whose Task tickets are reviewed.',
      },
      reviewer: {
        type: 'string',
        description: 'Reviewer label used in the review file name; defaults to main-controller (record) or auxiliary-review (auxiliary).',
      },
      verdict: {
        type: 'string',
        enum: ['pass', 'findings'],
        description: 'Record: pass with no findings, or findings with at least one finding.',
      },
      summary: {
        type: 'string',
        description: 'Record: non-empty human-readable review conclusion.',
      },
      findings: {
        type: 'array',
        items: { type: 'string' },
        description: 'Record: concrete findings. Required for verdict findings; must be empty for pass.',
      },
      findingTasks: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            title: { type: 'string', required: true },
            whatToBuild: { type: 'string' },
          },
        },
        description: 'Record: optional new Task ticket drafts that turn findings into follow-up Tasks (main Session only; refused for an orchestrator).',
      },
      pr: {
        type: 'string',
        description: 'Optional existing PR identifier; when present the review is written to docs/pr/<pr>/review-<reviewer>.md.',
      },
      focus: {
        type: 'string',
        description: 'Auxiliary: optional review focus passed to the read-only reviewer.',
      },
      closeIssues: {
        type: 'array',
        items: CLOSE_ISSUE_SELECTION_SCHEMA,
        description: 'Close_issues: the exact external issues the human selected from the closeout; only these are closed.',
      },
      closeAllCloseable: {
        type: 'boolean',
        description: 'Close_issues: set true only after the human explicitly approves closing the whole closeable batch listed in the closeout; issues on unfinished bug tickets are still never closed.',
      },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: REVIEW_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error('superagent_review requires a calling Agent (the Workspace main Session).')
      }
      const agent = exec.agent
      const { action, feature } = args
      if (action === 'status') {
        const result = await operations.status({
          agent,
          feature,
          ...(exec.signal === undefined ? {} : { signal: exec.signal }),
        })
        return { action, ...result }
      }
      if (action === 'record') {
        if (args.verdict !== 'pass' && args.verdict !== 'findings') {
          throw new Error('verdict is required for superagent_review record and must be pass or findings.')
        }
        if (typeof args.summary !== 'string') {
          throw new Error('summary is required for superagent_review record.')
        }
        const result = await operations.record({
          agent,
          feature,
          verdict: args.verdict,
          summary: args.summary,
          ...(args.reviewer === undefined ? {} : { reviewer: args.reviewer }),
          ...(args.findings === undefined ? {} : { findings: args.findings }),
          ...(args.findingTasks === undefined ? {} : { findingTasks: args.findingTasks }),
          ...(args.pr === undefined ? {} : { pr: args.pr }),
          ...(exec.signal === undefined ? {} : { signal: exec.signal }),
        })
        return { action, ...result }
      }
      if (action === 'auxiliary') {
        const result = await operations.auxiliary({
          agent,
          feature,
          ...(args.reviewer === undefined ? {} : { reviewer: args.reviewer }),
          ...(args.pr === undefined ? {} : { pr: args.pr }),
          ...(args.focus === undefined ? {} : { focus: args.focus }),
          ...(exec.signal === undefined ? {} : { signal: exec.signal }),
        })
        return { action, ...result }
      }
      if (action === 'close_issues') {
        const result = await operations.closeIssues({
          agent,
          feature,
          ...(args.closeIssues === undefined ? {} : { issues: args.closeIssues }),
          ...(args.closeAllCloseable === undefined ? {} : { closeAllCloseable: args.closeAllCloseable }),
          ...(exec.signal === undefined ? {} : { signal: exec.signal }),
        })
        return { action, ...result }
      }
      throw new Error(`unsupported action ${String(action)}`)
    },
  }))

  guardToolFromWorkers(ctx, {
    toolName: FINAL_REVIEW_TOOL_NAME,
    denialReason: 'Worker and auxiliary Sessions cannot use superagent_review; only the bound main Session or the feature\'s run orchestrator records the overall code review.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_REVIEW_FORBIDDEN' },
  })
}
