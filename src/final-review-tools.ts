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
export const FINAL_REVIEW_TOOL_DESCRIPTION_ZH = "在每个 Task 完成并集成后，检查、执行并记录该 Superagent feature 的唯一一次总体代码评审，并且仅在人类显式授权后才关闭外部 issue。使用 action status 获取全部完成门禁、评审状态以及人类可读的收尾摘要（已完成的 Task、未决事项、被排除出本次评审的 draft 票及其票号、带 Regression of 目标的未修复 bug 票、挂在本地已修复 bug 票上的可关闭外部 issue、保留的 worktree/分支、后续动作）。当 Workspace 的 retro 读模型显示自上次 retro 后有 feature done 时，status 的 nextActions 会带上与 superagent_status 的 retro 字段同一句本地化提示（自上次 retro 后 N 个 feature done，可 /workspace-retro，仅 N>0）。draft 不属于当前 Task 集、不阻塞评审；全部票都是 draft 时拒绝评审并给出可读原因。使用 action record 记录领域主责或该 feature 的 run 编排者自己执行的评审，verdict 为 pass 或 findings 并提供 findings 文本；findings 可通过 findingTasks 创建新的 Task 票（仅领域主责可用），且绝不伪造 pass；每个 findingTasks 条目必须给出 docsDomain、writeScope 与 acceptance（分别落成 **Docs domain:** 行、**写范围：** 行与 ## 验收 小节），缺任何一项都会被拒绝，绝不猜写范围。使用 action auxiliary 派发官方的只读辅助评审者：它没有 Task 票，不是正式 Worker，仅限使用只读工具，并以最终 assistant 消息返回 JSON 评审结果，且不能写入票或 Context 记录。仅领域主责可在人类显式勾选 issue 或同意可关闭批次后使用 action close_issues：它关闭所选的外部 Gitee/GitHub/GitLab issue，把关闭结果或失败原因回写到本地票，并且绝不重复关闭。没有该显式授权时不会改动任何外部状态。每个已完成的 Task 集合最多记录一次评审；新增 Task 会重新打开评审，并绝不允许将该 feature 报告为全部完成。已绑定的领域主责与该 feature 的 run 编排者可以调用本工具；编排者只能使用 action status、不带 findingTasks 的 record 以及 auxiliary，findingTasks 与 close_issues 会被拒绝。它绝不编辑实现、打开 PR、推送、合并主干分支或创建 Review Task。record 的 findingTasks 建票成功后同样附带只读的 lateDependencyHints：点名未终态、标题像回归/验收（回归 / 验收 / E2E / verification / acceptance）且 Blocked by 尚未包含新 finding 票的既有票，请领域主责手动把新票补进它的 Blocked by（不自动改票；无候选时为空且不输出任何提示）。"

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
    description: localizeHostText(ctx, 'Inspect, perform, and record the single overall code review for a Superagent feature after every Task is done and integrated, and close external issues only after explicit human authorization. '
      + 'Use action status for the all-done gate, review state, and the human-readable closeout summary (completed Tasks, unresolved items, draft Tasks excluded from the review with their numbers, unrepaired bug tickets with their Regression of target, external issues attached to locally fixed bug tickets that are closeable, preserved worktrees/branches, next actions). When the Workspace retro read model reports features done since the last retro, the status nextActions carry the same localized hint sentence as the superagent_status retro field (since the last retro, N features became done; you can run /workspace-retro — only when the count is positive). '
      + 'Use action record to record a review the Domain Lead or the feature\'s run orchestrator performed itself with verdict pass or findings and findings text; findings can create new Task tickets from findingTasks (Domain Lead only) and never fake a pass; every findingTasks entry must carry docsDomain, writeScope and acceptance (written as the **Docs domain:** line, the **写范围：** line and the ## 验收 section) and an entry missing any of them is refused, never guessed. '
      + 'Use action auxiliary to dispatch the official read-only auxiliary reviewer: it has no Task ticket, is not a formal Worker, is restricted to read-only tools and returns its JSON review as the final assistant message, and cannot write tickets or Context records. '
      + 'Use action close_issues (Domain Lead only) only after the human explicitly selects issues or approves the closeable batch: it closes those external Gitee/GitHub/GitLab issues, writes the close result or failure reason back onto the local ticket, and never closes an issue twice. Without that explicit authorization nothing external changes. '
      + 'The review is recorded at most once per completed Task set; a new Task reopens it and never lets the feature be reported all-done. '
      + 'The bound Domain Lead and the feature\'s run orchestrator may call this tool. An orchestrator may use only action status, record without findingTasks, and auxiliary; findingTasks and close_issues are refused for an orchestrator. It never edits implementation, opens a PR, pushes, merges a trunk branch, or creates a Review Task. After record creates finding Tasks, the result also carries read-only lateDependencyHints naming unfinished regression/acceptance tickets whose Blocked by does not include a new finding Task yet, so the Domain Lead can add it by hand (nothing is changed automatically; empty when there are no candidates).', FINAL_REVIEW_TOOL_DESCRIPTION_ZH),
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
