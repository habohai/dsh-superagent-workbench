/**
 * Model-facing overall code review and closeout tool. The bound Domain Lead
 * and the feature's run orchestrator may use it; Workers, auxiliary reviewers,
 * and other Sessions are rejected. An orchestrator may only use status,
 * record (without findingTasks) and auxiliary: findingTasks and close_issues
 * are refused for it. The review is recorded only after every Task is done
 * and integrated, once per completed Task set. It never edits implementation,
 * creates a PR, pushes, or merges a trunk branch.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { localizeHostText, registerHostTool } from './host-i18n.js'
import type { FinalReviewOperations } from './final-review-operations.js'
import { TICKET_DOCS_DOMAINS } from './task-tickets.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const FINAL_REVIEW_TOOL_NAME = 'superagent_review'

/** Chinese text for the `superagent_review` tool description. */
export const FINAL_REVIEW_TOOL_DESCRIPTION_ZH = "在每个 Task 完成并集成后，检查、执行并记录该 feature 的唯一一次总体代码评审；只有人类显式授权后才关闭外部 issue。status 读取完成门禁、评审状态、收尾摘要（已完成 Task、未决事项、draft 票、未修复 bug、可关闭外部 issue、保留的 worktree / 分支、后续动作），以及 Workspace retro 到期提示（自上次 retro 后 N 个 feature done，可 /workspace-retro；仅 N>0）。draft 不阻塞评审，但全部是 draft 时拒绝。record 记录领域主责或该 feature 编排者的评审，verdict 为 pass 或 findings；findingTasks 可建后续 Task 票（仅领域主责；每条须给 docsDomain、writeScope、acceptance）。auxiliary 派发只读辅助评审者。close_issues 仅领域主责可用，且只关闭人类显式选择或同意的 issue。每个已完成 Task 集合最多记录一次评审；新增 Task 会重新打开评审。绑定 Workspace 的领域主责与该 feature 的 run 编排者可调用；编排者只能 status、不带 findingTasks 的 record 与 auxiliary。它绝不编辑实现、开 PR、推送、合并主干分支或创建 Review Task；findingTasks 还会附带 lateDependencyHints，点名未终态、像回归/验收且 Blocked by 尚未包含新票的候选。"

const REVIEW_TASK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    title: { type: 'string', required: true },
    execution: { type: 'string', required: true },
    file: { type: 'string', required: true },
    integrated: { type: 'boolean', required: true },
    finalised: { type: 'boolean', required: true },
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
    excludedDrafts: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          number: { type: 'string', required: true },
          title: { type: 'string', required: true },
          file: { type: 'string', required: true },
          reason: { type: 'string', required: true },
        },
      },
    },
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

const LATE_DEPENDENCY_HINT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    newTicket: { type: 'string', required: true },
    candidates: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          title: { type: 'string', required: true },
          execution: { type: 'string', required: true },
          file: { type: 'string', required: true },
        },
      },
    },
    hint: { type: 'string', required: true },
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
    unfinishedTaskIds: { type: 'array', required: true, items: { type: 'string' } },
    unfinalisedTaskIds: { type: 'array', required: true, items: { type: 'string' } },
    tasks: { type: 'array', required: true, items: REVIEW_TASK_SCHEMA },
    review: REVIEW_SUMMARY_SCHEMA,
    closeout: { type: 'object', required: true, properties: CLOSEOUT_SCHEMA.properties, additionalProperties: false },
    alreadyRecorded: { type: 'boolean' },
    changed: { type: 'boolean' },
    createdTaskIds: { type: 'array', items: { type: 'string' } },
    lateDependencyHints: { type: 'array', items: LATE_DEPENDENCY_HINT_SCHEMA },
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
    description: localizeHostText(ctx, "After every Task is done and integrated, inspect, perform and record the feature's single overall code review, and close external issues only after explicit human authorization. status returns the all-done gate, review state, a closeout summary and the Workspace retro due hint (N features done since the last retro; /workspace-retro when N > 0). record records the Domain Lead's or run orchestrator's review with verdict pass or findings; findingTasks creates follow-up Task tickets (Domain Lead only; each needs docsDomain, writeScope and acceptance). auxiliary dispatches a read-only auxiliary reviewer. close_issues (Domain Lead only) closes only explicitly selected or approved issues. All-draft features are refused; otherwise drafts do not block review. At most one review is recorded per completed Task set; a new Task reopens it. The bound Domain Lead and that feature's run orchestrator may call it; the orchestrator may only use status, record without findingTasks, and auxiliary. It never edits implementation, opens pull requests, pushes, merges a trunk branch or creates Review Tasks; findingTasks also returns lateDependencyHints for unfinished regression/acceptance tickets whose Blocked by omits the new ticket.", FINAL_REVIEW_TOOL_DESCRIPTION_ZH),
    parameters: {
      action: {
        type: 'string',
        enum: ['status', 'record', 'auxiliary', 'close_issues'],
        required: true,
        description: localizeHostText(ctx, 'Read the gate/closeout, record a review by the Domain Lead or the run orchestrator, dispatch a read-only auxiliary reviewer, or close explicitly authorized external issues.', "读取门禁/收尾信息，记录领域主责或 run 编排者的评审，派发只读辅助评审者，或关闭已获显式授权的外部 issue。"),
      },
      feature: {
        type: 'string',
        required: true,
        description: localizeHostText(ctx, 'Feature directory name under .scratch/ whose Task tickets are reviewed.', ".scratch/ 下的 feature 目录名，评审其 Task 票。"),
      },
      reviewer: {
        type: 'string',
        description: localizeHostText(ctx, 'Reviewer label used in the review file name; defaults to main-controller (record) or auxiliary-review (auxiliary).', "评审文件名中使用的评审者标签；默认为 main-controller（record）或 auxiliary-review（auxiliary）。"),
      },
      verdict: {
        type: 'string',
        enum: ['pass', 'findings'],
        description: localizeHostText(ctx, 'Record: pass with no findings, or findings with at least one finding.', "Record：pass 无问题，或 findings 至少有一条发现。"),
      },
      summary: {
        type: 'string',
        description: localizeHostText(ctx, 'Record: non-empty human-readable review conclusion.', "Record：非空的人类可读评审结论。"),
      },
      findings: {
        type: 'array',
        items: { type: 'string' },
        description: localizeHostText(ctx, 'Record: concrete findings. Required for verdict findings; must be empty for pass.', "Record：具体发现。verdict 为 findings 时必填；为 pass 时必须为空。"),
      },
      findingTasks: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            title: {
              type: 'string',
              required: true,
              description: localizeHostText(ctx, 'Title of the finding-derived Task.', 'finding 派生 Task 的标题。'),
            },
            whatToBuild: {
              type: 'string',
              description: localizeHostText(ctx, 'Optional What to build text; defaults to the title.', '可选的 What to build 文本；默认使用标题。'),
            },
            docsDomain: {
              type: 'array',
              required: true,
              items: { type: 'string', enum: [...TICKET_DOCS_DOMAINS] },
              description: localizeHostText(ctx, 'Required: one or more Docs domains (runs, tasks, portfolio, verify, repos, client). Written into the ticket as the **Docs domain:** line.', '必填：一个或多个文档域（runs、tasks、portfolio、verify、repos、client），写入票的 **Docs domain:** 行。'),
            },
            writeScope: {
              type: 'array',
              required: true,
              items: { type: 'string' },
              description: localizeHostText(ctx, 'Required: every repository-relative path the Task may write (for example src/client/run-activity.tsx). Written into the ticket as the **写范围：** line and becomes the Task Packet writablePaths.', '必填：该 Task 可写的全部仓库相对路径（例如 src/client/run-activity.tsx），写入票的 **写范围：** 行，并成为 Task Packet 的 writablePaths。'),
            },
            acceptance: {
              type: 'array',
              required: true,
              items: { type: 'string' },
              description: localizeHostText(ctx, 'Required: the acceptance checklist items written into the ticket ## 验收 section.', '必填：验收清单条目，写入票的 ## 验收 小节。'),
            },
          },
        },
        description: localizeHostText(ctx, 'Record: optional new Task ticket drafts that turn findings into follow-up Tasks (Domain Lead only; refused for an orchestrator). Each draft must carry docsDomain, writeScope and acceptance; an entry missing any of them is refused instead of creating an incomplete ticket.', "Record：可选的新 Task 票草稿，将发现转化为后续 Task（仅领域主责可用；对编排者拒绝）。每个草稿必须给出 docsDomain、writeScope 与 acceptance；缺字段的条目会被拒绝，绝不生成残缺的票。"),
      },
      pr: {
        type: 'string',
        description: localizeHostText(ctx, 'Optional existing PR identifier; when present the review is written to docs/pr/<pr>/review-<reviewer>.md.', "可选的现有 PR 标识；存在时评审写入 docs/pr/<pr>/review-<reviewer>.md。"),
      },
      focus: {
        type: 'string',
        description: localizeHostText(ctx, 'Auxiliary: optional review focus passed to the read-only reviewer.', "Auxiliary：传递给只读评审者的可选评审重点。"),
      },
      closeIssues: {
        type: 'array',
        items: CLOSE_ISSUE_SELECTION_SCHEMA,
        description: localizeHostText(ctx, 'Close_issues: the exact external issues the human selected from the closeout; only these are closed.', "Close_issues：人类从收尾信息中勾选的确切外部 issue；只关闭这些。"),
      },
      closeAllCloseable: {
        type: 'boolean',
        description: localizeHostText(ctx, 'Close_issues: set true only after the human explicitly approves closing the whole closeable batch listed in the closeout; issues on unfinished bug tickets are still never closed.', "Close_issues：仅当人类显式同意关闭收尾信息中列出的整批可关闭 issue 时才设为 true；未完成 bug 票上的 issue 仍然绝不关闭。"),
      },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: REVIEW_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error('superagent_review requires a calling Agent (the Workspace Domain Lead).')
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
    denialReason: 'Worker and auxiliary Sessions cannot use superagent_review; only the bound Domain Lead or the feature\'s run orchestrator records the overall code review.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_REVIEW_FORBIDDEN' },
  })
}
