/**
 * Model-facing Task tool for the bound Domain Lead. It reads Task tickets and
 * their readiness, changes execution state, and appends Report summaries.
 * Worker (subagent-origin) Sessions and Sessions that are not the Workspace's
 * bound Domain Lead are rejected by the shared Host operations.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { localizeHostText, registerHostTool } from './host-i18n.js'
import { EXECUTION_STATES } from './task-tickets.js'
import { REPAIR_CAUSES } from './cause-attribution.js'
import { taskBranchName, taskRootPath } from './task-worktrees.js'
import { ticketStem } from './task-worktree-operations.js'
import type { ExecutionState, ReportStatus } from './task-tickets.js'
import type {
  LateDependencyHint,
  TaskBugMatchResult,
  TaskHumanDecisionResult,
  TaskListResult,
  TaskNeedYouResult,
  TaskOperations,
  TaskReadinessResult,
  TaskView,
} from './task-operations.js'
import type { TaskIntegrationCleanupResult, TaskIntegrationOperations } from './task-integration-operations.js'
import type { TaskWorktreeOperations } from './task-worktree-operations.js'
import type { ExternalIssueOperations } from './external-issue-operations.js'
import type { ExternalIssueImportOperations } from './external-issue-import-operations.js'
import type { ImportVerdict } from './external-issue-import.js'
import { TRACKER_LABELS } from './issue-tracker.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'
import { HUMAN_DECISION_OPTION_ROLES } from './human-decisions.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const TASK_TOOL_NAME = 'superagent_task'

/** Chinese text for the `superagent_task` tool description. */
export const TASK_TOOL_DESCRIPTION_ZH = "读取 Superagent Task 票及其就绪前沿，为已报告的 bug 列出相近票、创建带 Kind: bug 且 Regression of 已校验的本地 bug 票，更改 Task 执行状态，追加 Report 摘要/引用，创建/清理 Task 的临时 Git worktree 和 task 分支，或通过使用非快进合并提交将 Task 的 task 分支合并到需求 worktree 来集成已评审的 Task。集成会从 Worker Session 日志恢复 Task Packet，拒绝存在未提交改动/超出范围/冲突的合并且不回滚，将失败的 Task 标记为 blocked（merge 冲突记为冲突类 blocked 成因，本身不会被判定为需要 run），并且只在验证成功后才清理干净的任务 worktree；显式的 requeue_integration 把领域主责「冲突已解」的声明记录为一条可读执行记录，并把票放回 review（待集成），不伪造 running；显式的 retry 要求非空的 reason 与 evidence，追加一条可读的 retried 执行记录（Worker: none）并把 failed 票放回 pending（可再次调度），不伪造 running 或 Worker，之前的 failed Report 历史原样保留；显式的 cancel 记录人的取消理由并把票置为终态 dropped，沿 Blocked by 的传递闭包把直接与间接依赖票转 blocked(prerequisite-dropped) 并送入 need_you；在跑的目标票或依赖票会被硬停 Worker 但保留 worktree 与分支、run 不停；已合并的票拒绝取消并提示新开修正票；把票的 set_execution 设为 done 后也会尝试同样的带守卫任务 worktree 清理（清理被拒时会报告原因，不回滚成功的 done）。显式的 push_issue 操作仅在人类要求时，把一张本地 bug 票推送到 Gitee、GitHub 或 GitLab issue：从目标仓库的 Git remote 识别平台与 owner/repo，复用已记录的 External 条目而不是重复创建 issue，从 DSH 凭据/环境或本机 gitee/gh/glab CLI 登录解析 token，并把 External 回写票头。建票绝不推送，push_issue 也绝不关闭或更改外部 issue 状态，不调用工作项。bug_matches 与 report_bug 还会读取经验池：按可选的写范围文件与标题返回最多 3 条相关修复请求历史，每条带票号/请求号与一句话结论；无命中时返回空列表与空 hint，不打印任何内容，检索失败或超时只记 warning，绝不阻塞建票。report_bug 建票成功后会附带只读的 lateDependencyHints：本 feature 里若有未终态、标题像回归/验收（回归 / 验收 / E2E / verification / acceptance）且 Blocked by 尚未包含新票的票，每条提示会点名候选并请领域主责手动把新票补进它的 Blocked by；不会自动改票、不阻断创建，无候选时为空且不输出任何提示。只有绑定到 Workspace 且其根目录为当前工作目录的领域主责可以调用本工具；Worker/subagent Session 会被拒绝。Triage Status 和 Blocked by 永远不会被改写。 import_issue_preview 与 import_issue_apply 把外部 Gitee/GitHub/GitLab issue 带入同一套 bug 流程：preview 接受 issue URL 或 <owner>/<repo>#<number>，默认只读首帖（仅当 includeComments 显式为 true 时才取评论），返回标题、正文、作者与内容绑定的 approvalToken，且不写任何文件，已导入的 issue 只报告而不重复拉取或建票。领域主责必须给出 yes、no 或 needs-more-info 的预判，并附理由与具体代码/文档位置，不能只复述 issue。import_issue_apply 只有在人确认并收到 confirmed: true 与 preview 的 approvalToken 后才写：yes 建一张带 Kind: bug 与 External 的本地 bug 票，no 记录带理由的本地 wontfix 决定，needs-more-info 不写，同一 platform + owner/repo + number 永不重复导入。导入只读外部 issue（不改标签、评论、指派或状态），并复用 push_issue 的同一套凭据解析与 HTTP 传输。 只读的 need_you action 返回当前 Workspace 中每张 person 阶段的票，以及各票在等什么。 显式的 request_human_decision 是领域主责处理持久人类决定的显式入口；人类升级并非只有这一条路：运行授权、needs-decision 票、重大修复请求等持久人类决定仍走这条入口或现有的飞书授权卡/决策卡与总控。它只写入一条可持久的人类决定请求——直接写出要人决定的问题的卡片标题（title）加四行（要你决定什么 / 为什么现在需要你 / 我的建议 / 你可以怎么回），连同来源引用与可选详情。为了让决策卡可点击，还可选提供 2–3 个具体选项的结构化 options（每项含请求内稳定 id、简短 label，以及 act / decline / hold 之一的 role，同一 role 至多出现一次；不要重复第四行已有的 role）与 recommendedOptionId（推荐项的 id，未推荐时省略）。无论是否提供选项，四个文本行仍然全部必填；不提供 options 与推荐项时旧调用照常有效，绝不要求或替调用方补造选项。带 task 时升级那张 needs-decision 票，绝不改变票的执行状态；不带 task 时按稳定 topic 记录一条会话提问，不碰任何票、run 或授权。只有这条明确的请求（而不是 Worker 报 needs-decision 本身，也不是普通会话文本）才会发出持久决定通知；重复写入相同文本不换版本，标题、四行、结构化选项或推荐项变化才再发一条，只在对话里说一遍不会发飞书。 DL 在会话里拍板、需要用户实时决定的提问（如定稿、重定稿、改范围等）不走这个持久入口，而走显式决策提问双通道：用原生 ask_user_question 提问，并把问题的 header 设为 [DL-DECISION]（或位于 header 开头的被认可本地化标记），同一问题同时出现在 DSH 与飞书，先答生效；普通 grill、澄清、选候选与初始化提问不得带该标记。定稿提问列出本次待定稿的票并至少提供「定稿」「先放着」；只有用户明确选择或回答「定稿」后才用 set_execution 把票改为 pending，拆票/建票确认、选择「先放着」、沉默、跳过或时间流逝都不算同意；定稿只把 draft 推为 pending，与运行授权分开，提问里不并入 /workspace-dispatch、派发选择或运行授权问题。 验证分层：Worker 只跑与改动相关的测试和 build/typecheck；Host 按 verify 配置在集成后跑全量验证（verify.timing 为 closeout 时在全部集成后、整体评审前跑一次全量）。"

const EXECUTION_ENTRY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    execution: { type: 'integer', required: true },
    status: { type: 'string', required: true },
    worker: { type: 'string', required: true },
    time: { type: 'string' },
    summary: { type: 'string' },
    reference: { type: 'string' },
    artifacts: { type: 'array', items: { type: 'string' } },
    verification: { type: 'array', items: { type: 'string' } },
    unresolved: { type: 'array', items: { type: 'string' } },
    continuation: { type: 'string' },
    needs: { type: 'array', items: { type: 'string' } },
    cause: { type: 'string', enum: [...REPAIR_CAUSES, ''] },
    files: { type: 'array', items: { type: 'string' } },
  },
} as const

const VERIFICATION_HEAD_MOVE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    from: { type: 'string', required: true },
    to: { type: 'string', required: true },
  },
} as const

const VERIFICATION_REPO_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    repo: { type: 'string', required: true },
    requirementPath: { type: 'string', required: true },
    status: { type: 'string', required: true },
    command: { type: 'string' },
    timeoutMs: { type: 'number' },
    durationMs: { type: 'number', required: true },
    exitCode: { type: 'number' },
    headBefore: { type: 'string' },
    headAfter: { type: 'string' },
    verifiedCommit: { type: 'string' },
    attempts: { type: 'number' },
    headMoves: { type: 'array', items: VERIFICATION_HEAD_MOVE_SCHEMA },
    supersedeReason: { type: 'string' },
    dirtyPaths: { type: 'array', items: { type: 'string' } },
    logPath: { type: 'string' },
    summary: { type: 'string', required: true },
  },
} as const

const VERIFICATION_GATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    outcome: { type: 'string', required: true },
    repos: { type: 'array', required: true, items: VERIFICATION_REPO_SCHEMA },
    verification: { type: 'array', required: true, items: { type: 'string' } },
    unresolved: { type: 'array', required: true, items: { type: 'string' } },
    message: { type: 'string', required: true },
    verifiedCommit: { type: 'string' },
    verifiedCommits: { type: 'object', additionalProperties: true },
  },
} as const

const TICKET_VERIFY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    skip: { type: 'boolean', required: true },
    reason: { type: 'string' },
  },
} as const

const BLOCKER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    raw: { type: 'string', required: true },
    resolved: { type: 'boolean', required: true },
    taskId: { type: 'string' },
    title: { type: 'string' },
    execution: { type: 'string' },
    reason: { type: 'string' },
  },
} as const

const UNRESOLVED_BLOCKER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    raw: { type: 'string', required: true },
    reason: { type: 'string', required: true },
  },
} as const

const EXTERNAL_REFERENCE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    platform: { type: 'string', required: true },
    ownerRepo: { type: 'string', required: true },
    number: { type: 'string', required: true },
    url: { type: 'string', required: true },
  },
} as const

const IMPORT_AUTHOR_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    login: { type: 'string', required: true },
    name: { type: 'string' },
  },
} as const

const IMPORT_COMMENT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    author: { type: 'string', required: true },
    body: { type: 'string', required: true },
    createdAt: { type: 'string' },
  },
} as const

const HUMAN_DECISION_OPTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    label: { type: 'string', required: true },
    role: { type: 'string', required: true },
    consequence: { type: 'string' },
  },
} as const

const EXISTING_TICKET_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    feature: { type: 'string', required: true },
    number: { type: 'string', required: true },
    title: { type: 'string', required: true },
    file: { type: 'string', required: true },
    kind: { type: 'string' },
    execution: { type: 'string', required: true },
    external: { ...EXTERNAL_REFERENCE_SCHEMA, required: true },
  },
} as const

const WONTFIX_RECORD_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    feature: { type: 'string', required: true },
    file: { type: 'string', required: true },
    title: { type: 'string', required: true },
    reasoning: { type: 'string' },
    external: { ...EXTERNAL_REFERENCE_SCHEMA, required: true },
  },
} as const

const TASK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    feature: { type: 'string', required: true },
    number: { type: 'string', required: true },
    title: { type: 'string', required: true },
    file: { type: 'string', required: true },
    triageStatus: { type: 'string' },
    docsDomain: { type: 'array', items: { type: 'string' } },
    kind: { type: 'string' },
    regressionOf: { type: 'string' },
    phenomenon: { type: 'string' },
    reproduction: { type: 'string' },
    expected: { type: 'string' },
    actual: { type: 'string' },
    originatingTask: { type: 'string' },
    execution: { type: 'string', required: true },
    worker: { type: 'string', required: true },
    reportsSummary: { type: 'string', required: true },
    blockedBy: { type: 'string', required: true },
    blockers: { type: 'array', required: true, items: BLOCKER_SCHEMA },
    unresolvedBlockers: { type: 'array', required: true, items: UNRESOLVED_BLOCKER_SCHEMA },
    verify: TICKET_VERIFY_SCHEMA,
    executionEntries: { type: 'array', required: true, items: EXECUTION_ENTRY_SCHEMA },
    externals: { type: 'array', required: true, items: EXTERNAL_REFERENCE_SCHEMA },
    // The measured ticket size is additive: the hygiene sweep reads `lines`
    // from the same parse, so the tool output must admit the field.
    size: {
      type: 'object',
      additionalProperties: false,
      properties: {
        lines: { type: 'integer', required: true },
        bytes: { type: 'integer', required: true },
      },
    },
    eligibility: { type: 'string', required: true },
    ready: { type: 'boolean', required: true },
    reasons: { type: 'array', required: true, items: { type: 'string' } },
    errors: { type: 'array', required: true, items: { type: 'string' } },
    stage: { type: 'string', required: true },
    waitsFor: { type: 'string' },
    // Ticket 30 made `waiting` a first-class stage; its structured reason is
    // part of the Task view, so the tool output schema must admit it.
    waitingOn: {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string', required: true },
        ref: { type: 'string', required: true },
      },
    },
    blockedCause: { type: 'string' },
    needs: { type: 'array', items: { type: 'string' } },
    rowKind: { type: 'string' },
    hint: { type: 'string' },
    // The need_you owner is additive: only a need_you row carries it.
    owner: { type: 'string', enum: ['human', 'domain-lead'] },
  },
} as const

const BUG_MATCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    feature: { type: 'string', required: true },
    title: { type: 'string', required: true },
    kind: { type: 'string' },
    regressionOf: { type: 'string' },
    execution: { type: 'string', required: true },
    score: { type: 'number', required: true },
    sameRegression: { type: 'boolean', required: true },
    reasons: { type: 'array', required: true, items: { type: 'string' } },
  },
} as const

const EXPERIENCE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    task: { type: 'string', required: true },
    conclusion: { type: 'string', required: true },
    cause: { type: 'string' },
    convertedTo: { type: 'string' },
    score: { type: 'number', required: true },
    fileHits: { type: 'integer', required: true },
    reasons: { type: 'array', required: true, items: { type: 'string' } },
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

const INTEGRATION_REPO_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    repo: { type: 'string', required: true },
    requirementPath: { type: 'string', required: true },
    requirementBranch: { type: 'string' },
    taskWorktree: { type: 'string' },
    taskBranch: { type: 'string' },
    baseline: { type: 'string' },
    taskHead: { type: 'string' },
    previousHead: { type: 'string' },
    mergeCommit: { type: 'string' },
    status: { type: 'string', required: true },
    reason: { type: 'string' },
    verification: VERIFICATION_REPO_SCHEMA,
  },
} as const

const INTEGRATION_CLEANUP_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    changed: { type: 'boolean' },
    taskRoot: { type: 'string' },
    branch: { type: 'string' },
    error: { type: 'string' },
    repos: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          repo: { type: 'string', required: true },
          requirementPath: { type: 'string', required: true },
          worktreePath: { type: 'string', required: true },
          branch: { type: 'string', required: true },
          baseline: { type: 'string' },
          status: { type: 'string', required: true },
        },
      },
    },
  },
} as const

const INTEGRATION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    taskId: { type: 'string', required: true },
    outcome: { type: 'string', required: true },
    execution: { type: 'string', required: true },
    integratedRepos: { type: 'array', required: true, items: { type: 'string' } },
    notIntegratedRepos: { type: 'array', required: true, items: { type: 'string' } },
    repos: { type: 'array', required: true, items: INTEGRATION_REPO_SCHEMA },
    cleanup: INTEGRATION_CLEANUP_SCHEMA,
    verification: VERIFICATION_GATE_SCHEMA,
    verifiedCommit: { type: 'string' },
    verifiedCommits: { type: 'object', additionalProperties: true },
    recordExecution: { type: 'integer' },
  },
} as const

const TASK_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', required: true },
    message: { type: 'string', required: true },
    workspace: { type: 'string' },
    feature: { type: 'string' },
    tasks: { type: 'array', items: TASK_SCHEMA },
    ready: { type: 'array', items: { type: 'string' } },
    ineligible: { type: 'array', items: { type: 'string' } },
    task: TASK_SCHEMA,
    humanDecision: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', required: true },
        version: { type: 'integer', required: true },
        sourceKind: { type: 'string', required: true },
        task: { type: 'string' },
        topic: { type: 'string' },
        title: { type: 'string', required: true },
        decide: { type: 'string', required: true },
        whyNow: { type: 'string', required: true },
        recommendation: { type: 'string', required: true },
        howToReply: { type: 'string', required: true },
        options: { type: 'array', items: HUMAN_DECISION_OPTION_SCHEMA },
        recommendedOptionId: { type: 'string' },
        created: { type: 'boolean', required: true },
        versionChanged: { type: 'boolean', required: true },
      },
    },
    changed: { type: 'boolean' },
    execution: { type: 'integer' },
    cancelledTask: { type: 'string' },
    cascade: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          taskId: { type: 'string', required: true },
          via: { type: 'string', required: true },
          execution: { type: 'string', required: true },
          changed: { type: 'boolean', required: true },
          hardStopped: { type: 'boolean', required: true },
        },
      },
    },
    hardStopped: { type: 'array', items: { type: 'string' } },
    preserved: { type: 'array', items: { type: 'string' } },
    warnings: { type: 'array', items: { type: 'string' } },
    file: { type: 'string' },
    matches: { type: 'array', items: BUG_MATCH_SCHEMA },
    experience: { type: 'array', items: EXPERIENCE_SCHEMA },
    experienceHint: { type: 'string' },
    lateDependencyHints: { type: 'array', items: LATE_DEPENDENCY_HINT_SCHEMA },
    external: EXTERNAL_REFERENCE_SCHEMA,
    status: { type: 'string' },
    title: { type: 'string' },
    body: { type: 'string' },
    author: IMPORT_AUTHOR_SCHEMA,
    state: { type: 'string' },
    createdAt: { type: 'string' },
    comments: { type: 'array', items: IMPORT_COMMENT_SCHEMA },
    commentsFetched: { type: 'boolean' },
    truncated: { type: 'boolean' },
    approvalToken: { type: 'string' },
    outcome: { type: 'string' },
    host: { type: 'string' },
    ownerRepo: { type: 'string' },
    number: { type: 'string' },
    url: { type: 'string' },
    existingTicket: EXISTING_TICKET_SCHEMA,
    wontfix: WONTFIX_RECORD_SCHEMA,
    created: { type: 'boolean' },
    updated: { type: 'boolean' },
    repo: { type: 'string' },
    credentialSource: { type: 'string' },
    worktree: {
      type: 'object',
      additionalProperties: false,
      properties: {
        taskId: { type: 'string', required: true },
        taskRoot: { type: 'string', required: true },
        branch: { type: 'string', required: true },
        repos: {
          type: 'array',
          required: true,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              repo: { type: 'string', required: true },
              requirementPath: { type: 'string', required: true },
              worktreePath: { type: 'string', required: true },
              branch: { type: 'string', required: true },
              baseline: { type: 'string' },
              status: { type: 'string', required: true },
            },
          },
        },
        changed: { type: 'boolean', required: true },
      },
    },
    integration: INTEGRATION_SCHEMA,
    cleanup: INTEGRATION_CLEANUP_SCHEMA,
  },
} as const

function describeTask(task: TaskView): string {
  const triage = task.triageStatus === undefined ? '' : `, triage Status ${task.triageStatus}`
  const cause = task.blockedCause === undefined ? '' : `, blockedCause=${task.blockedCause}`
  return `${task.id} ${JSON.stringify(task.title)}: execution=${task.execution}, worker=${task.worker}, `
    + `eligibility=${task.eligibility}${triage}${cause}`
}

function describeList(result: TaskListResult): string {
  if (result.tasks.length === 0) {
    return `Feature ${result.feature} has no Task tickets.`
  }
  const lines = result.tasks.map(task => `- ${describeTask(task)}`)
  for (const task of result.tasks) {
    for (const blocker of task.unresolvedBlockers) {
      lines.push(`  unresolved blocker on ${task.id}: ${JSON.stringify(blocker.raw)} — ${blocker.reason}`)
    }
    for (const error of task.errors) {
      lines.push(`  ticket error on ${task.id}: ${error}`)
    }
  }
  return `Feature ${result.feature} has ${result.tasks.length} Task ticket(s):\n${lines.join('\n')}`
}

function describeReadiness(result: TaskReadinessResult): string {
  const parts: string[] = []
  if (result.ready.length === 0) {
    parts.push(`No tasks are ready in feature ${result.feature}.`)
  } else {
    parts.push(`Ready tasks in feature ${result.feature}: ${result.ready.join(', ')}.`)
  }
  if (result.ineligible.length > 0) {
    parts.push(`Ineligible tasks: ${result.ineligible.join(', ')}.`)
  }
  for (const task of result.tasks) {
    if (task.blockedCause !== undefined) {
      parts.push(`Task ${task.id} is blocked (blockedCause=${task.blockedCause}): `
        + (task.blockedCause === 'integration-conflict'
          ? 'resolve the merge conflict first, then requeue the integration with requeue_integration; '
            + 'it is not a run entry before that declaration.'
          : 'the existing verification retry re-runs verification without re-dispatching the Worker.'))
    }
    for (const blocker of task.unresolvedBlockers) {
      parts.push(`Unresolved blocker on ${task.id}: ${JSON.stringify(blocker.raw)} — ${blocker.reason}`)
    }
    for (const error of task.errors) {
      parts.push(`Ticket error on ${task.id}: ${error}`)
    }
    for (const reason of task.reasons) {
      if (reason.startsWith('等 ')) parts.push(`Task ${task.id} is waiting: ${reason}.`)
    }
  }
  for (const warning of result.warnings ?? []) {
    parts.push(`Write-scope warning: ${warning}`)
  }
  return parts.join('\n')
}

function describeNeedYou(result: TaskNeedYouResult): string {
  if (result.tasks.length === 0) {
    return 'No tickets in this Workspace are waiting for a person.'
  }
  const lines = result.tasks.map((task) => {
    const cause = task.blockedCause === undefined ? '' : `; blockedCause=${task.blockedCause}`
    return `- ${task.id} ${JSON.stringify(task.title)} (feature ${task.feature}): `
      + `${task.waitsFor ?? 'unknown'}; execution=${task.execution}${cause} — ${task.hint}`
  })
  return `${result.tasks.length} ticket(s) in this Workspace are waiting for a person `
    + '(answer = a human answer, review = human acceptance, blocked = human handling; '
    + 'blockedCause=integration-conflict means the merge conflict must be resolved first and the integration '
    + 'requeued with requeue_integration):'
    + `\n${lines.join('\n')}`
}

/**
 * One-line summary of a written human decision request for the tool result.
 *
 * The notification body is rendered from the record alone; this tool message
 * may name the request id, the Task and its (unchanged) execution state because
 * it is the Domain Lead's own confirmation, never the person's message.
 */
function describeHumanDecision(result: TaskHumanDecisionResult): string {
  const action = result.created
    ? 'Created'
    : result.versionChanged
      ? 'Updated with a new version of'
      : 'Reused the unchanged'
  if (result.task === undefined) {
    return `${action} human decision request ${result.decision.id} v${result.decision.version} for `
      + `conversation topic ${JSON.stringify(result.decision.topic ?? '')} (no ticket, run or grant was changed). `
      + 'Only this written request notifies a person; ordinary conversation text does not.'
  }
  return `${action} human decision request ${result.decision.id} v${result.decision.version} for `
    + `Task ${result.task.id} (execution stays ${result.task.execution}). `
    + 'Only this written request notifies a person; the Ticket itself was not changed.'
}

function describeBugMatches(result: TaskBugMatchResult, title: string): string {
  if (result.matches.length === 0) {
    return `No near-duplicate tickets found in feature ${result.feature} for ${JSON.stringify(title)}.`
  }
  const lines = result.matches.map(match => (
    `- ${match.id} ${JSON.stringify(match.title)} (execution=${match.execution}, `
      + `score=${match.score}, ${match.reasons.join('; ')})`
  ))
  return `Near-duplicate tickets in feature ${result.feature} for ${JSON.stringify(title)} `
    + '(same Regression of first, then title/phenomenon similarity; informational only, creation is not blocked):'
    + `\n${lines.join('\n')}`
}

/**
 * Append injection A to an existing message only when it found something. On a
 * miss the hint is `''`, so the message stays byte-identical and nothing is
 * printed (no "no related history" noise).
 */
function withExperienceHint(message: string, hint: string): string {
  return hint === '' ? message : `${message}\n${hint}`
}

/**
 * Append the read-only late-dependency reminder blocks to a task tool message.
 * An empty list is a byte-identical message: no candidate is no noise.
 */
function withLateDependencyHints(
  message: string,
  hints: readonly LateDependencyHint[],
): string {
  const blocks = hints.map(hint => hint.hint).filter(hint => hint !== '')
  return blocks.length === 0 ? message : `${message}\n${blocks.join('\n')}`
}

/**
 * Register the plugin's Task tool.
 * @param ctx - real DSH Host context.
 * @param operations - shared Task operations.
 * @param worktrees - shared Task worktree operations.
 * @param integration - shared Task integration operations.
 * @param externalIssues - explicit bug-ticket push operations.
 * @param issueImports - read-only external issue preview and confirmed import.
 */
export function registerTaskTools(
  ctx: Context,
  operations: TaskOperations,
  worktrees: TaskWorktreeOperations,
  integration: TaskIntegrationOperations,
  externalIssues: ExternalIssueOperations,
  issueImports: ExternalIssueImportOperations,
): void {
  registerHostTool(ctx, defineTool({
    name: TASK_TOOL_NAME,
    description: localizeHostText(ctx, 'Read Superagent Task tickets and their ready frontier, list near-duplicate tickets for a reported bug, create a local bug ticket carrying Kind: bug and a validated Regression of, change a Task execution state, append a Report summary/reference, create/clean up a Task\'s temporary Git worktrees and task branch, or integrate a reviewed Task by merging its task branches into the requirement worktrees with non-fast-forward merge commits. Integration recovers the Task Packet from the Worker Session log, refuses dirty/out-of-scope/conflicting merges without rollback, marks failed Tasks blocked (an aborted merge conflict is recorded as the conflict-class blocked cause, which is never a run entry on its own), and only cleans clean task worktrees after successful verification; the explicit requeue_integration action records the Domain Lead declaration that the conflict is resolved as a readable Execution entry and returns the Task to review (awaiting integration) without a fake running state; the explicit retry action requires a non-empty reason and evidence, appends one readable retried Execution entry (Worker: none) and returns a failed Task to pending (ready for scheduling) without a fake running state or an invented Worker, preserving every earlier failed Report in history, the explicit cancel action records the human reason, moves the Task to the terminal dropped state, cascades every direct and indirect dependent to blocked(prerequisite-dropped) in need_you, hard-stops a running target or dependent while preserving its task worktree and branch without stopping the run, and refuses a Task whose result is already merged (a new corrective ticket is required instead), and setting a Task execution to done also attempts the same guarded task worktree cleanup (a refused cleanup is reported without undoing done). The explicit push_issue action pushes one local bug ticket to a Gitee, GitHub, or GitLab issue only when a human asks: it detects the platform and owner/repo from the target repository Git remote, reuses a recorded External entry instead of duplicating an issue, resolves the token from DSH credentials/environment or a local gitee/gh/glab CLI login, and writes External back into the ticket head. Creating a ticket never pushes, and push_issue never closes or changes external issue state or work items. The import_issue_preview and import_issue_apply actions bring one external Gitee/GitHub/GitLab issue into the same bug workflow: preview accepts an issue URL or <owner>/<repo>#<number>, reads only the first post by default (comments only when includeComments is explicitly true), returns the title, body, author and a content-bound approval token without writing anything, and reports an already imported issue instead of fetching or duplicating it. The Domain Lead must judge the previewed issue with a verdict of yes, no, or needs-more-info plus reasoning and concrete code or document references, not a restatement. import_issue_apply writes nothing unless the human confirmed and it receives confirmed: true with the preview approvalToken: yes creates one local bug ticket carrying Kind: bug and External, no records a local wontfix decision with the reasoning, needs-more-info writes nothing, and the same platform + owner/repo + number is never imported twice. Import only reads the external issue (no label, comment, assignment, or state change) and reuses the same credential resolver and HTTP transport as push_issue. The bug_matches and report_bug actions also read the experience pool: they return at most three related repair-request history entries ranked by the optional write-scope files and the title, each naming its ticket/request id and a one-line conclusion; a miss returns an empty list and an empty hint, so nothing is printed, and a failed or timed-out lookup only logs a warning and never blocks ticket creation. After report_bug creates a ticket, the result also carries read-only lateDependencyHints: each names an unfinished ticket in the same feature whose title looks like a regression/acceptance ticket (回归 / 验收 / E2E / verification / acceptance) and whose Blocked by does not include the new ticket yet, and it tells the Domain Lead to add the new ticket to its Blocked by by hand; it changes nothing, does not block creation, and is empty (with no extra message text) when there are no candidates. Only the Domain Lead bound to the Workspace whose root is its working directory may call this tool; Worker/subagent Sessions are rejected. Triage Status and Blocked by are never rewritten. The explicit request_human_decision action is the Domain Lead\'s explicit durable human-decision entry — not the sole human escalation route — for a needs-decision ticket, run authorization, a major repair request, or another persistent question that needs a person\'s call in the session (for example whether to open a repair ticket or change the scope): it writes a durable human decision request with a title that directly states the question the person must decide (the card heading) plus exactly four lines (what you need to decide, why this needs you now, my recommendation, how you can reply), a source reference and optional detail data. To make the decision card clickable, also pass the optional structured options (2-3 concrete choices, each with a stable id, a short label and a role of act, decline or hold, each role at most once; do not repeat the roles already named in the fourth line) and recommendedOptionId (the id of the recommended option, omitted when there is none). The four lines stay mandatory with or without options; omitting options and the recommendation keeps the old call valid and never asks you to invent choices. With a task it escalates that needs-decision ticket and never changes its execution state; without a task it records a conversation question under a stable topic and touches no ticket, run or grant. Only that written request (not a Worker reporting needs-decision, and not ordinary conversation text) notifies a person for these persistent decisions; prose alone only reaches the session and never Feishu; re-writing identical text keeps the version while a changed title, line, option or recommendation sends one new message. A Domain Lead real-time decision question that needs the human to settle on the spot (for example whether to finalise or re-finalise tickets, or to change the scope of the current step) is not a request_human_decision call. Such a real-time question is an explicit decision question offered on both DSH and Feishu (dual channel) through the native ask_user_question tool, whose header carries the explicit decision marker [DL-DECISION] (or an accepted localized marker at the start of the header), and the first answer on either side wins. Ordinary grill, clarification, candidate-selection and initialization questions must not carry the marker. A finalisation question lists the tickets it asks to finalise and offers at least a Finalise option and a Leave-for-now option; only an explicit choice or answer of Finalise lets the Domain Lead call set_execution to move those drafts to pending, while choosing Leave-for-now, silence, a skip, an unanswered or timed-out question, or time passing is not consent. Finalising only moves draft to pending and stays separate from run authorization, so a finalisation question never includes /workspace-dispatch, a dispatch choice, or an authorization question. The read-only need_you action returns every person-stage ticket in the current Workspace, with what each waits for. Verification layers: a Worker runs only the tests relevant to its change plus build/typecheck; the Host runs full verification per verify config after integration (with verify.timing closeout, once after all integration and before the overall review).', TASK_TOOL_DESCRIPTION_ZH),
    parameters: {
      action: {
        type: 'string',
        enum: ['list', 'need_you', 'readiness', 'set_execution', 'answer', 'request_human_decision', 'resolve', 'requeue_integration', 'retry', 'cancel', 'append_report', 'bug_matches', 'report_bug', 'push_issue', 'import_issue_preview', 'import_issue_apply', 'create_worktree', 'cleanup_worktree', 'integrate'],
        required: true,
        description: localizeHostText(ctx, 'Task operation to perform. answer records the human answer to a needs-decision Task as an answered Execution entry and returns the Task to pending so it can be scheduled again. resolve records the human resolution of a blocked Task (disposition done or needs-decision, a resolution note, and an evidence reference) as an Execution entry and moves the Task to the disposition without a fake running hop. requeue_integration records the Domain Lead declaration that a merge conflict is resolved as a requeued Execution entry and returns the conflict-blocked Task to review (awaiting integration) without a fake running state; it refuses a verification-failed or otherwise blocked Task. retry records why a failed Task can be retried, plus evidence, as a retried Execution entry and returns the Task to pending (ready for scheduling) without a fake running state or an invented Worker; it refuses every state except failed. need_you is read-only: it returns every person-stage ticket in the whole Workspace, with what each waits for. request_human_decision is the Domain Lead\'s explicit durable human-decision entry: with a needs-decision Task it writes the durable title plus four lines without changing the Ticket, and without a Task (with a stable topic) it records a question asked in the session without touching any ticket, run or grant. The title directly states the question the person must decide (the card heading); both forms may also carry the optional structured options (2-3 concrete choices) and recommendedOptionId, while the four lines stay mandatory and old calls without options remain valid. It covers persistent human decisions such as run authorization, a needs-decision ticket, or a major repair request; plain conversation never notifies a person, and a real-time decision question (for example whether to finalise tickets) instead uses the marked native ask_user_question dual-channel entry.', "要执行的 Task 操作。answer 把人对 needs-decision 票的回答记录为一条 answered 执行记录，并把票放回 pending 以便再次调度。resolve 把人对 blocked 票的人工处置（disposition 为 done 或 needs-decision、处置说明、证据引用）记录为一条执行记录，并把票直接推到处置目标状态，不经过虚假的 running 中间态。requeue_integration 把领域主责「merge 冲突已解」的声明记录为一条 requeued 执行记录，并把冲突类 blocked 票放回 review（待集成），不伪造 running；验证失败类或其他 blocked 票会被拒绝。retry 把 failed 票可重试的理由与证据记录为一条 retried 执行记录，并把票放回 pending（可再次调度），不伪造 running 或 Worker；非 failed 的票会被拒绝。need_you 是只读操作：返回整个 Workspace 中每张处于 person 阶段的票，以及每张票在等什么。request_human_decision 是领域主责处理持久人类决定的显式入口：带 needs-decision 票时写入可持久的人话标题与四行、票的执行状态不变；不带票（给出稳定 topic）时记录一条会话里的提问，不碰任何票、run 或授权。title 直接写出要人决定的问题（卡片标题）；两种形式都可选携带 2–3 个具体选项的结构化 options 与推荐项 recommendedOptionId，四行仍全部必填，不带选项的旧调用保持有效。运行授权、needs-decision 票、重大修复等持久人类决定走本入口或现有飞书卡与总控；普通对话不会通知人，定稿、重定稿、改范围等需要用户实时拍板的提问改走带 [DL-DECISION] 标记的原生 ask_user_question 显式决策提问双通道（DSH 与飞书同时呈现、先答生效）。"),
      },
      feature: {
        type: 'string',
        description: localizeHostText(ctx, 'Feature directory name under .scratch/ whose issues/ tickets are read. Required for every action except need_you, which reads every feature in the Workspace.', ".scratch/ 下的 feature 目录名，读取其中 issues/ 的票。除 need_you 外的每个 action 都必填；need_you 读取 Workspace 中所有 feature。"),
      },
      task: {
        type: 'string',
        description: localizeHostText(ctx, 'Feature-qualified task id <feature>/<NN> (or <NN> within the feature) for mutations. For request_human_decision it names the needs-decision ticket; omit it and pass topic instead for a conversation question.', "用于变更的带 feature 限定的 task id <feature>/<NN>（或在 feature 内使用 <NN>）。request_human_decision 带票时用它；会话提问则省略它并改用 topic。"),
      },
      state: {
        type: 'string',
        enum: [...EXECUTION_STATES].filter(state => state !== 'dropped'),
        description: localizeHostText(ctx, 'Target execution state for set_execution. Legal transitions only. draft is the initial state; setting a draft to pending finalises it onto the ready frontier. Finalise a Domain Lead-created draft only after the human explicitly selects or answers the finalise option of the marked explicit decision question that lists the tickets; finalising only moves draft to pending and does not authorize a run.', "set_execution 的目标执行状态。仅限合法转换。draft 是初始状态；把 draft 设为 pending 即完成定稿，使其进入就绪前沿。领域主责自建的 draft 票只有在用户对带 [DL-DECISION] 标记、列出待定稿票的显式决策提问明确选择或回答「定稿」（至少提供「定稿」「先放着」）之后才定稿；定稿只把 draft 推为 pending，不等于运行授权。"),
      },
      worker: {
        type: 'string',
        description: localizeHostText(ctx, 'Active Worker name/id when setting running; must be omitted or none otherwise. Also the Worker name for append_report when not defaulted.', "设置为 running 时的活动 Worker 名称/id；其他情况下必须省略或为 none。也是 append_report 未使用默认值时的 Worker 名称。"),
      },
      answer: {
        type: 'string',
        description: localizeHostText(ctx, 'Human answer recorded by the answer action; mandatory. It is appended under ## Executions and the needs-decision Task returns to pending.', "answer 操作记录的人工回答；必填。它会追加在 ## Executions 下，并把 needs-decision 票放回 pending。"),
      },
      decide: {
        type: 'string',
        description: localizeHostText(ctx, 'First of the four request_human_decision lines: what the person must decide. Mandatory, one line, shown verbatim in the notification.', "request_human_decision 四行中的第一行：要你决定什么。必填，单行，通知里原样显示。"),
      },
      whyNow: {
        type: 'string',
        description: localizeHostText(ctx, 'Second of the four request_human_decision lines: why this needs the person now. Mandatory, one line, shown verbatim.', "request_human_decision 四行中的第二行：为什么现在需要你。必填，单行，原样显示。"),
      },
      recommendation: {
        type: 'string',
        description: localizeHostText(ctx, 'Third of the four request_human_decision lines: the Domain Lead recommendation. Mandatory, one line, shown verbatim.', "request_human_decision 四行中的第三行：我的建议。必填，单行，原样显示。"),
      },
      howToReply: {
        type: 'string',
        description: localizeHostText(ctx, 'Fourth of the four request_human_decision lines: how the person can reply, with at most three options. Mandatory, one line, shown verbatim; it stays mandatory when structured options are provided.', "request_human_decision 四行中的第四行：你可以怎么回（最多 3 个选项）。必填，单行，原样显示；即使提供了结构化选项也仍然必填。"),
      },
      options: {
        type: 'array',
        description: localizeHostText(ctx, 'Optional structured choices for request_human_decision: when provided, 2-3 concrete options a person can click on the decision card. Each option has a stable id inside the request, a short label, a role (act, decline or hold, each used at most once; do not repeat the roles already named in the fourth line) and an optional one-sentence consequence. The four lines stay mandatory with or without options; omit options for the old call and never invent choices.', "request_human_decision 的可选结构化选项：提供时为 2–3 个供人在决策卡上点选的具体选项。每项含请求内稳定 id、简短 label、role（act / decline / hold 之一，同一 role 至多一次；不要重复第四行已有的 role）与可选的一句 consequence。无论是否提供选项，四个文本行仍然全部必填；不提供时保持旧调用，绝不补造选项。"),
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: {
              type: 'string',
              required: true,
              description: localizeHostText(ctx, 'Stable short id of this option inside the request; recommendedOptionId refers to it. 1-64 single-line characters.', "该选项在请求内的稳定短标识，recommendedOptionId 会引用它。1–64 个单行字符。"),
            },
            label: {
              type: 'string',
              required: true,
              description: localizeHostText(ctx, 'Short human-readable button label for this option, written in the person\'s language. 1-40 single-line characters.', "该选项显示在按钮上的简短人话标签，用提问对象的语言写。1–40 个单行字符。"),
            },
            role: {
              type: 'string',
              enum: [...HUMAN_DECISION_OPTION_ROLES],
              required: true,
              description: localizeHostText(ctx, 'Which existing callback semantics choosing this option carries: act, decline or hold. Each role may appear at most once in one request.', "选择该选项对应的现有回调语义：act、decline 或 hold。同一请求内每个 role 至多出现一次。"),
            },
            consequence: {
              type: 'string',
              description: localizeHostText(ctx, 'Optional one-sentence consequence of choosing this option, up to 200 single-line characters; it explains what happens next without adding a new callback kind.', "可选的一句后果说明，解释选择该选项后会发生什么，最多 200 个单行字符；不新增回调类型。"),
            },
          },
        },
      },
      recommendedOptionId: {
        type: 'string',
        description: localizeHostText(ctx, 'Optional stable id of the option recommended in request_human_decision.options; when given it must name one of the provided options. Omit it when no option is recommended and never point at an option that was not provided.', "request_human_decision.options 中推荐项的稳定 id；给出时必须命中某个已提供的选项。没有推荐项时省略，绝不指向未提供的选项。"),
      },
      topic: {
        type: 'string',
        description: localizeHostText(ctx, 'Stable short handle of a conversation question asked through request_human_decision, for example open-repair-ticket. Pass it without task to record a question that belongs to no ticket; the same topic updates the same request (a new version notifies once more) and another topic is another question. It is not rendered in the notification body.', "request_human_decision 会话提问的稳定短标识（例如 open-repair-ticket）。不带 task 时用它记录一条不属于任何票的提问；同一 topic 再次提问会更新同一条请求（新版本再发一次），不同 topic 是另一件事。它不会出现在通知正文里。"),
      },
      detail: {
        type: 'string',
        description: localizeHostText(ctx, 'Optional one-line supplementary detail for request_human_decision; it is shown only in the see-details view, never in the notification body.', "request_human_decision 的可选一行补充详情，只在「看详情」里显示，不进通知正文。"),
      },
      disposition: {
        type: 'string',
        enum: ['done', 'needs-decision'],
        description: localizeHostText(ctx, 'Target state for the resolve action: done when the person resolved the blocked Task, or needs-decision when the resolution needs a human decision next.', "resolve 操作的目标状态：人已解决 blocked 票时用 done；解决后仍需人决策时用 needs-decision。"),
      },
      resolution: {
        type: 'string',
        description: localizeHostText(ctx, 'What the person did to resolve the blocked Task, for the resolve action; also what the Domain Lead did to resolve the merge conflict, for requeue_integration. Mandatory and appended as the Execution Summary.', "resolve 操作中人对 blocked 票所做的处置说明；也是 requeue_integration 中领域主责解决 merge 冲突的说明。必填，作为执行记录的 Summary 追加。"),
      },
      evidence: {
        type: 'string',
        description: localizeHostText(ctx, 'Merge commit, verification output, or other proof of the resolution, for the resolve action; for requeue_integration, the new task-branch head, the merge commit that resolved the conflict, or the verification output. For the retry action, the proof that the failure cause is fixed (verification output, a commit, or an environment check). Mandatory and appended as the Execution Verification evidence. Verification layers: after resolving a merge conflict, run that repository\'s own build plus the tests relevant to the change (commands come from that repository\'s testEnvironment / verify config — do not hard-code pnpm check; record the commands and results in evidence); do not repeat that repository\'s full verification — the Host runs full verification per verify config (with verify.timing closeout, once after all integration and before the overall review).', "resolve 操作中证明处置结果的证据引用（merge commit、验证输出等）；requeue_integration 中则是解决冲突后的新 task 分支 HEAD、merge commit 或验证输出。retry 操作中则是证明失败原因已修的证据（验证输出、commit 或环境检查）。必填，作为执行记录的 Verification 证据追加。 验证分层：解完 merge 冲突后跑该仓库自己的 build + 与改动相关的测试（命令来自该仓库的 testEnvironment / verify 配置，不要写死 pnpm check；把命令与结果写进 evidence），不要重复跑该仓库的全量验证——集成后验证由 Host 按 verify 配置运行（verify.timing 为 closeout 时在全部集成后、整体评审前跑一次全量）。"),
      },
      reason: {
        type: 'string',
        description: localizeHostText(ctx, 'Why the human / Domain Lead decided to drop the Task, for the cancel action; mandatory. It is appended under ## Executions as the cancellation record and explains the cascade to the affected dependents. Also the reason a failed Task can be retried (for example the failure cause is fixed or the environment recovered), for the retry action; mandatory and appended as the Execution Summary.', "人 / 领域主责决定不做这张票的理由，用于 cancel 操作；必填。它作为取消记录追加在 ## Executions 下，并解释为什么连带影响依赖它的票。也是 retry 操作中 failed 票可以重试的理由（例如原因已修、环境已恢复）；必填，作为执行记录的 Summary 追加。"),
      },
      reportStatus: {
        type: 'string',
        enum: ['done', 'blocked', 'needs-decision', 'failed'],
        description: localizeHostText(ctx, 'Report status for append_report.', "append_report 的 Report 状态。"),
      },
      summary: {
        type: 'string',
        description: localizeHostText(ctx, 'Short Report summary appended under ## Executions for append_report.', "为 append_report 追加在 ## Executions 下的简短 Report 摘要。"),
      },
      reference: {
        type: 'string',
        description: localizeHostText(ctx, 'Reference (path, commit, or link) for append_report or answer.', "append_report 或 answer 的引用（路径、commit 或链接）。"),
      },
      needs: {
        type: 'array',
        items: { type: 'string', enum: ['answer', 'review', 'blocked'] },
        description: localizeHostText(ctx, 'Optional structured human needs for append_report: answer (a human answer), review (human acceptance), or blocked (human handling). Must agree with reportStatus: done -> review, needs-decision -> answer, blocked/failed -> blocked; a conflicting value is rejected.', "append_report 的可选结构化人工需求：answer（等人回答）、review（等人验收）或 blocked（等人处置）。必须与 reportStatus 一致：done -> review，needs-decision -> answer，blocked/failed -> blocked；冲突的取值会被拒绝。"),
      },
      cause: {
        type: 'string',
        description: localizeHostText(ctx, 'Optional attribution for a failed or rework Report: environment (dirty worktree, network, machine load), definition (ticket missing fields, wrong write scope, ambiguous acceptance), code (a real bug), race (something else moved dev), other (cannot tell). Omit it for unclassified: an empty cause is legal, is never inferred, and is never counted by aggregation. Any other value is rejected with the legal set.', "失败或返工 Report 的可选归因：environment（脏工作区、网络、机器负载）、definition（票面缺字段、写范围不对、验收含糊）、code（真 bug）、race（别人动了 dev）、other（分不清）。未分类时省略：空 cause 合法、绝不推断、也不计入聚合。其他值会被拒绝并列出合法集合。"),
      },
      files: {
        type: 'array',
        items: { type: 'string' },
        description: localizeHostText(ctx, 'Optional files or modules involved: for a failed or rework Report they are the attribution files, and for bug_matches / report_bug they are the ticket write scope injection A uses to retrieve at most three earlier records ranked by shared files and title. May be empty; entries must be non-empty single-line paths.', "涉及的文件或模块：失败或返工 Report 用作归因，bug_matches / report_bug 则作为票的写范围，供注入点 A 按共享文件与标题检索最多 3 条同类历史。允许为空；每个条目必须是非空单行路径。"),
      },
      title: {
        type: 'string',
        description: localizeHostText(ctx, 'Concise bug title for bug_matches and report_bug; also the card title of a request_human_decision, which directly states the question the person must decide (for example "Authorize this run?"), shown as the notification heading.', "bug_matches 和 report_bug 使用的简短 bug 标题；也是 request_human_decision 的卡片标题，直接写出要人决定的问题（例如「是否授权这次运行？」），作为通知标题显示。"),
      },
      phenomenon: {
        type: 'string',
        description: localizeHostText(ctx, 'What the human observed, for bug_matches and report_bug.', "人类观察到的现象，用于 bug_matches 和 report_bug。"),
      },
      reproduction: {
        type: 'string',
        description: localizeHostText(ctx, 'Reproduction steps for report_bug; summarize numbered steps on one line.', "report_bug 的复现步骤；请把编号步骤概括在一行内。"),
      },
      expected: {
        type: 'string',
        description: localizeHostText(ctx, 'Expected behavior for report_bug.', "report_bug 的期望行为。"),
      },
      actual: {
        type: 'string',
        description: localizeHostText(ctx, 'Actual behavior for report_bug.', "report_bug 的实际行为。"),
      },
      regressionOf: {
        type: 'string',
        description: localizeHostText(ctx, 'Regression of target <feature>/<NN> whose Task execution is done, or 无 with discoverySource for report_bug/bug_matches.', "report_bug/bug_matches 的 Regression of 目标 <feature>/<NN>（其 Task 执行状态须为 done），或配合 discoverySource 写 无。"),
      },
      discoverySource: {
        type: 'string',
        description: localizeHostText(ctx, 'Who/when/where the bug was discovered; required when Regression of is 无.', "bug 的发现来源（谁、何时、何处）；Regression of 为 无 时必填。"),
      },
      issue: {
        type: 'string',
        description: localizeHostText(ctx, 'Gitee, GitHub, or GitLab issue URL, or <owner>/<repo>#<number>, for import_issue_preview and import_issue_apply.', "import_issue_preview 与 import_issue_apply 使用的 Gitee/GitHub/GitLab issue URL，或 <owner>/<repo>#<number>。"),
      },
      includeComments: {
        type: 'boolean',
        description: localizeHostText(ctx, 'Set true to fetch issue comments too; the default false fetches only the first post.', "设为 true 时同时拉取 issue 评论；默认 false 只取首帖。"),
      },
      verdict: {
        type: 'string',
        enum: ['yes', 'no', 'needs-more-info'],
        description: localizeHostText(ctx, 'Domain Lead judgement for the previewed issue: yes, no, or needs-more-info.', "领域主责对已预览 issue 的预判：yes、no 或 needs-more-info。"),
      },
      reasoning: {
        type: 'string',
        description: localizeHostText(ctx, 'Why the issue is or is not a real problem, with evidence; never a restatement of the issue.', "说明该 issue 是否真是问题及依据；不得只复述 issue。"),
      },
      references: {
        type: 'array',
        items: { type: 'string' },
        description: localizeHostText(ctx, 'Concrete code or document locations used for the verdict, such as src/task-tools.ts:517 or docs/DETAIL.md.', "支撑预判的具体代码或文档位置，例如 src/task-tools.ts:517 或 docs/DETAIL.md。"),
      },
      approvalToken: {
        type: 'string',
        description: localizeHostText(ctx, 'Content-bound token returned by import_issue_preview; required for a yes/no import_issue_apply.', "import_issue_preview 返回的内容绑定 token；yes/no 的 import_issue_apply 必填。"),
      },
      confirmed: {
        type: 'boolean',
        description: localizeHostText(ctx, 'Set true only after the human explicitly confirmed this verdict and write; required for yes/no.', "仅当人类显式确认该预判与写入后才设为 true；yes/no 必填。"),
      },
      repo: {
        type: 'string',
        description: localizeHostText(ctx, 'Repository worktree slot from WORKSPACE.md for push_issue or a short import reference; optional when the Workspace has exactly one repository.', "push_issue 或短导入引用使用的 WORKSPACE.md 仓库 worktree 槽位；Workspace 只有一个仓库时可省略。"),
      },
      repos: {
        type: 'array',
        items: { type: 'string' },
        description: localizeHostText(ctx, 'Assigned repository names from the Workspace repository table (WORKSPACE.md); required for create_worktree.', "来自 Workspace 仓库表（WORKSPACE.md）的已分配仓库名；create_worktree 必填。"),
      },
    },
    output: {
      schema: TASK_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error('superagent_task requires a calling Agent (the Workspace Domain Lead).')
      }
      const agent = exec.agent
      const { action } = args
      if (action === 'need_you') {
        const result = await operations.needYou({ agent, signal: exec.signal })
        return {
          action,
          message: describeNeedYou(result),
          workspace: result.workspace,
          tasks: result.tasks,
        }
      }
      const feature = args.feature
      if (feature === undefined) {
        throw new Error(`feature is required for ${String(action)}.`)
      }
      if (action === 'list') {
        const result = await operations.list({ agent, feature, signal: exec.signal })
        return {
          action,
          message: describeList(result),
          workspace: result.workspace,
          feature: result.feature,
          tasks: result.tasks,
        }
      }
      if (action === 'readiness') {
        const result = await operations.readiness({ agent, feature, signal: exec.signal })
        return {
          action,
          message: describeReadiness(result),
          workspace: result.workspace,
          feature: result.feature,
          tasks: result.tasks,
          ready: result.ready,
          ineligible: result.ineligible,
          ...(result.warnings === undefined || result.warnings.length === 0
            ? {}
            : { warnings: result.warnings }),
        }
      }
      if (action === 'request_human_decision') {
        if (args.task === undefined && args.topic === undefined) {
          throw new Error(
            'task or topic is required for request_human_decision: a needs-decision ticket id, or a stable '
              + 'topic for a question asked in the session.',
          )
        }
        if (args.task !== undefined && args.topic !== undefined) {
          throw new Error(
            'request_human_decision takes either task or topic, not both: a conversation question belongs '
              + 'to no ticket.',
          )
        }
        if (args.title === undefined) {
          throw new Error('title is required for request_human_decision (the notification heading).')
        }
        if (args.decide === undefined) throw new Error('decide is required for request_human_decision.')
        if (args.whyNow === undefined) throw new Error('whyNow is required for request_human_decision.')
        if (args.recommendation === undefined) {
          throw new Error('recommendation is required for request_human_decision.')
        }
        if (args.howToReply === undefined) {
          throw new Error('howToReply is required for request_human_decision.')
        }
        const result = await operations.requestHumanDecision({
          agent,
          feature,
          ...(args.task === undefined ? {} : { task: args.task }),
          ...(args.topic === undefined ? {} : { topic: args.topic }),
          ...(args.detail === undefined ? {} : { detail: args.detail }),
          ...(args.options === undefined ? {} : { options: args.options }),
          ...(args.recommendedOptionId === undefined
            ? {}
            : { recommendedOptionId: args.recommendedOptionId }),
          title: args.title,
          decide: args.decide,
          whyNow: args.whyNow,
          recommendation: args.recommendation,
          howToReply: args.howToReply,
          signal: exec.signal,
        })
        return {
          action,
          message: describeHumanDecision(result),
          workspace: result.workspace,
          feature: result.feature,
          ...(result.task === undefined ? {} : { task: result.task }),
          changed: result.changed,
          humanDecision: {
            id: result.decision.id,
            version: result.decision.version,
            sourceKind: result.sourceKind,
            ...(result.decision.task === undefined ? {} : { task: result.decision.task }),
            ...(result.decision.topic === undefined ? {} : { topic: result.decision.topic }),
            title: result.decision.title,
            decide: result.decision.decide,
            whyNow: result.decision.whyNow,
            recommendation: result.decision.recommendation,
            howToReply: result.decision.howToReply,
            ...(result.decision.options === undefined ? {} : { options: result.decision.options }),
            ...(result.decision.recommendedOptionId === undefined
              ? {}
              : { recommendedOptionId: result.decision.recommendedOptionId }),
            created: result.created,
            versionChanged: result.versionChanged,
          },
        }
      }
      if (action === 'set_execution') {
        if (args.task === undefined) throw new Error('task is required for set_execution.')
        if (args.state === undefined) throw new Error('state is required for set_execution.')
        const result = await operations.setExecution({
          agent,
          feature,
          task: args.task,
          state: args.state as ExecutionState,
          ...(args.worker === undefined ? {} : { worker: args.worker }),
          signal: exec.signal,
        })
        // Turning a ticket done is also the manual integration path's final
        // step: attempt the same cleanup the integrate-success path runs. Its
        // guards stay in charge (unmerged branches, dirty worktrees, and
        // foreign scenes are preserved), and a failed attempt must never turn
        // the already-written done state into a failed set_execution.
        let cleanup: TaskIntegrationCleanupResult | undefined
        if (result.task.execution === 'done') {
          const stem = ticketStem(result.task.file, result.feature)
          const taskRoot = taskRootPath(result.workspace, result.feature, stem)
          const branch = taskBranchName(result.feature, stem)
          try {
            const cleaned = await worktrees.cleanup({
              agent,
              feature,
              task: result.task.id,
              signal: exec.signal,
            })
            cleanup = {
              changed: cleaned.changed,
              taskRoot: cleaned.taskRoot,
              branch: cleaned.branch,
              repos: cleaned.repos,
            }
          } catch (error) {
            cleanup = {
              changed: false,
              taskRoot,
              branch,
              error: error instanceof Error ? error.message : String(error),
            }
          }
        }
        const cleanupText = cleanup === undefined
          ? ''
          : cleanup.error !== undefined
            ? ` Cleanup did not remove the scene: ${cleanup.error}`
            : cleanup.changed === true
              ? ' Task worktrees and task branches were cleaned up.'
              : ' No task worktree or branch needed cleanup.'
        return {
          action,
          message: `Task ${result.task.id} execution is ${result.task.execution} (Worker ${result.task.worker}).`
            + (result.changed ? ' Ticket fields updated.' : ' No ticket changes were needed.')
            + cleanupText,
          workspace: result.workspace,
          feature: result.feature,
          task: result.task,
          changed: result.changed,
          ...(cleanup === undefined ? {} : { cleanup }),
        }
      }
      if (action === 'answer') {
        if (args.task === undefined) throw new Error('task is required for answer.')
        if (args.answer === undefined) throw new Error('answer is required for answer.')
        const result = await operations.answer({
          agent,
          feature,
          task: args.task,
          answer: args.answer,
          ...(args.reference === undefined ? {} : { reference: args.reference }),
          signal: exec.signal,
        })
        return {
          action,
          message: `Task ${result.task.id} recorded the human answer as Execution `
            + `${result.execution ?? result.task.executionEntries.length} and is ${result.task.execution} again `
            + '(ready for scheduling).'
            + (result.changed ? ' The answer was appended under ## Executions.' : ' The same answer was already recorded.'),
          workspace: result.workspace,
          feature: result.feature,
          task: result.task,
          changed: result.changed,
          ...(result.execution === undefined ? {} : { execution: result.execution }),
        }
      }
      if (action === 'resolve') {
        if (args.task === undefined) throw new Error('task is required for resolve.')
        if (args.disposition === undefined) throw new Error('disposition is required for resolve.')
        const result = await operations.resolve({
          agent,
          feature,
          task: args.task,
          disposition: args.disposition,
          resolution: args.resolution ?? '',
          evidence: args.evidence ?? '',
          signal: exec.signal,
        })
        return {
          action,
          message: `Task ${result.task.id} recorded the human resolution as Execution `
            + `${result.execution ?? result.task.executionEntries.length} and is ${result.task.execution} `
            + '(Worker none).'
            + (result.changed ? ' The resolution and evidence were appended under ## Executions.' : ' The same resolution was already recorded.'),
          workspace: result.workspace,
          feature: result.feature,
          task: result.task,
          changed: result.changed,
          ...(result.execution === undefined ? {} : { execution: result.execution }),
        }
      }
      if (action === 'requeue_integration') {
        if (args.task === undefined) throw new Error('task is required for requeue_integration.')
        const result = await operations.requeueIntegration({
          agent,
          feature,
          task: args.task,
          resolution: args.resolution ?? '',
          evidence: args.evidence ?? '',
          signal: exec.signal,
        })
        return {
          action,
          message: `Task ${result.task.id} recorded the resolved-conflict declaration as Execution `
            + `${result.execution ?? result.task.executionEntries.length} and is ${result.task.execution} again `
            + '(review = awaiting integration, Worker none).'
            + (result.changed ? ' The declaration and evidence were appended under ## Executions.' : ' No ticket changes were needed.'),
          workspace: result.workspace,
          feature: result.feature,
          task: result.task,
          changed: result.changed,
          ...(result.execution === undefined ? {} : { execution: result.execution }),
        }
      }
      if (action === 'retry') {
        if (args.task === undefined) throw new Error('task is required for retry.')
        const result = await operations.retry({
          agent,
          feature,
          task: args.task,
          reason: args.reason ?? '',
          evidence: args.evidence ?? '',
          signal: exec.signal,
        })
        return {
          action,
          message: `Task ${result.task.id} recorded the retry reason and evidence as Execution `
            + `${result.execution ?? result.task.executionEntries.length} and is ${result.task.execution} again `
            + '(ready for scheduling, Worker none).'
            + (result.changed
              ? ' The retry record was appended under ## Executions; earlier failed Reports stay in history.'
              : ' No ticket changes were needed.'),
          workspace: result.workspace,
          feature: result.feature,
          task: result.task,
          changed: result.changed,
          ...(result.execution === undefined ? {} : { execution: result.execution }),
        }
      }
      if (action === 'cancel') {
        if (args.task === undefined) throw new Error('task is required for cancel.')
        if (args.reason === undefined) throw new Error('reason is required for cancel.')
        const result = await operations.cancel({
          agent,
          feature,
          task: args.task,
          reason: args.reason,
          signal: exec.signal,
        })
        const cascadeText = result.cascade.length === 0
          ? ' No dependent Task was affected.'
          : ` Cascaded to ${result.cascade.length} dependent Task(s): `
            + result.cascade.map(row => `${row.taskId} (via ${row.via})`).join(', ') + '.'
        const hardStopText = result.hardStopped.length === 0
          ? ''
          : ` Hard-stopped the running Worker(s) of ${result.hardStopped.join(', ')}; `
            + 'their task worktrees and branches are preserved.'
        const preservedText = result.preserved.length === 0
          ? ''
          : ` Merged dependent(s) kept their integration result: ${result.preserved.join(', ')} (never rolled back).`
        const warningText = result.warnings.length === 0 ? '' : ` Warnings: ${result.warnings.join(' ')}`
        return {
          action,
          message: `Task ${result.cancelledTask} was cancelled and is dropped (terminal`
            + `${result.execution === undefined ? '' : `, Execution ${result.execution}`}). `
            + 'Dependents are blocked(prerequisite-dropped) and enter need_you; the Domain Lead must redefine or '
            + 'cancel each one.'
            + cascadeText
            + hardStopText
            + preservedText
            + warningText,
          workspace: result.workspace,
          feature: result.feature,
          task: result.task,
          changed: result.changed,
          ...(result.execution === undefined ? {} : { execution: result.execution }),
          cancelledTask: result.cancelledTask,
          cascade: result.cascade,
          hardStopped: result.hardStopped,
          preserved: result.preserved,
          warnings: result.warnings,
        }
      }
      if (action === 'append_report') {
        if (args.task === undefined) throw new Error('task is required for append_report.')
        if (args.reportStatus === undefined) throw new Error('reportStatus is required for append_report.')
        const result = await operations.appendReport({
          agent,
          feature,
          task: args.task,
          status: args.reportStatus as ReportStatus,
          ...(args.worker === undefined ? {} : { worker: args.worker }),
          ...(args.summary === undefined ? {} : { summary: args.summary }),
          ...(args.reference === undefined ? {} : { reference: args.reference }),
          ...(args.needs === undefined ? {} : { needs: args.needs }),
          ...(args.cause === undefined ? {} : { cause: args.cause }),
          ...(args.files === undefined ? {} : { files: args.files }),
          signal: exec.signal,
        })
        return {
          action,
          message: `Task ${result.task.id} recorded Report execution ${result.execution ?? result.task.executionEntries.length} `
            + `(${result.task.reportsSummary}).`
            + (result.changed ? ' Report appended under ## Executions.' : ' The same Report was already recorded.'),
          workspace: result.workspace,
          feature: result.feature,
          task: result.task,
          changed: result.changed,
          ...(result.execution === undefined ? {} : { execution: result.execution }),
        }
      }
      if (action === 'bug_matches') {
        if (args.title === undefined) throw new Error('title is required for bug_matches.')
        const result = await operations.findBugMatches({
          agent,
          feature,
          title: args.title,
          ...(args.phenomenon === undefined ? {} : { phenomenon: args.phenomenon }),
          ...(args.regressionOf === undefined ? {} : { regressionOf: args.regressionOf }),
          ...(args.files === undefined ? {} : { files: args.files }),
          signal: exec.signal,
        })
        return {
          action,
          message: withExperienceHint(describeBugMatches(result, args.title), result.experienceHint),
          workspace: result.workspace,
          feature: result.feature,
          matches: result.matches,
          experience: result.experience,
          experienceHint: result.experienceHint,
        }
      }
      if (action === 'report_bug') {
        if (args.title === undefined) throw new Error('title is required for report_bug.')
        if (args.phenomenon === undefined) throw new Error('phenomenon is required for report_bug.')
        if (args.reproduction === undefined) throw new Error('reproduction is required for report_bug.')
        if (args.expected === undefined) throw new Error('expected is required for report_bug.')
        if (args.actual === undefined) throw new Error('actual is required for report_bug.')
        if (args.regressionOf === undefined) throw new Error('regressionOf is required for report_bug.')
        const result = await operations.reportBug({
          agent,
          feature,
          title: args.title,
          phenomenon: args.phenomenon,
          reproduction: args.reproduction,
          expected: args.expected,
          actual: args.actual,
          regressionOf: args.regressionOf,
          ...(args.discoverySource === undefined ? {} : { discoverySource: args.discoverySource }),
          ...(args.files === undefined ? {} : { files: args.files }),
          signal: exec.signal,
        })
        const matchNote = result.matches.length === 0
          ? 'No near-duplicate tickets were found.'
          : `Near-duplicate tickets were listed for the human: ${result.matches.map(match => match.id).join(', ')}.`
        const message = `Created bug ticket ${result.task.id} (${result.file}) with Kind: bug and `
          + `Regression of: ${result.task.regressionOf ?? '无'}; Status: ready-for-agent and an empty Blocked by. `
          + `The ticket is Execution: draft, and it stays draft until the human explicitly says 「定稿」 to the `
          + `marked explicit decision question: ask the human whether ${result.task.id} is OK to finalise with the native `
          + `ask_user_question card whose header carries [DL-DECISION] and which lists this ticket and offers at least `
          + `「定稿」 and 「先放着」; only after the human explicitly selects or answers 「定稿」 call `
          + `superagent_task action set_execution with task ${result.task.id} and state `
          + `pending to finalise it. Finalising only moves it from draft to pending and does not authorize a run; `
          + `do not present /workspace-dispatch as the next step until it is pending. `
          + matchNote
        const lateDependencyHints = result.lateDependencyHints ?? []
        return {
          action,
          message: withLateDependencyHints(
            withExperienceHint(message, result.experienceHint),
            lateDependencyHints,
          ),
          workspace: result.workspace,
          feature: result.feature,
          task: result.task,
          changed: result.changed,
          file: result.file,
          matches: result.matches,
          experience: result.experience,
          experienceHint: result.experienceHint,
          lateDependencyHints,
        }
      }
      if (action === 'import_issue_preview') {
        if (args.issue === undefined) throw new Error('issue is required for import_issue_preview.')
        const result = await issueImports.preview({
          agent,
          feature,
          issue: args.issue,
          ...(args.repo === undefined ? {} : { repo: args.repo }),
          ...(args.includeComments === undefined ? {} : { includeComments: args.includeComments }),
          signal: exec.signal,
        })
        const label = TRACKER_LABELS[result.platform]
        if (result.status === 'already-imported') {
          const match = result.existingTicket
          const message = match === undefined
            ? `${label} issue ${result.ownerRepo}#${result.number} is already imported; no duplicate ticket was created.`
            : `${label} issue ${result.ownerRepo}#${result.number} is already imported as ticket ${match.id} `
              + `(${match.file}); no duplicate ticket was created and nothing was fetched or written.`
          return {
            action,
            message,
            workspace: result.workspace,
            feature: result.feature,
            status: result.status,
            external: result.external,
            host: result.host,
            ownerRepo: result.ownerRepo,
            number: result.number,
            url: result.url,
            ...(result.existingTicket === undefined ? {} : { existingTicket: result.existingTicket }),
            ...(result.existingWontfix === undefined ? {} : { wontfix: result.existingWontfix }),
          }
        }
        const author = result.author?.name ?? result.author?.login ?? 'unknown'
        const parts = [
          `Fetched ${label} issue ${result.ownerRepo}#${result.number} ${JSON.stringify(result.title)} by ${author}.`,
          'Read-only preview: nothing was written.',
        ]
        if (result.truncated) parts.push('The issue body was truncated before it was returned.')
        if (!result.commentsFetched) {
          parts.push('Only the first post was fetched; comments were not requested.')
        }
        if (result.existingWontfix !== undefined) {
          parts.push(`A wontfix record already exists at ${result.existingWontfix.file}.`)
        }
        parts.push(
          'Judge whether this is a real problem with a verdict of yes, no, or needs-more-info, '
            + 'give reasoning and concrete code or document references (not a restatement of the issue), '
            + 'show the verdict to the human, and only after explicit confirmation call '
            + 'import_issue_apply with confirmed: true and the approvalToken.',
        )
        return {
          action,
          message: parts.join(' '),
          workspace: result.workspace,
          feature: result.feature,
          status: result.status,
          external: result.external,
          host: result.host,
          ownerRepo: result.ownerRepo,
          number: result.number,
          url: result.url,
          title: result.title,
          body: result.body,
          author: result.author,
          state: result.state,
          createdAt: result.createdAt,
          comments: result.comments,
          commentsFetched: result.commentsFetched,
          truncated: result.truncated,
          approvalToken: result.approvalToken,
          credentialSource: result.credentialSource,
          ...(result.existingWontfix === undefined ? {} : { wontfix: result.existingWontfix }),
        }
      }
      if (action === 'import_issue_apply') {
        if (args.issue === undefined) throw new Error('issue is required for import_issue_apply.')
        if (args.verdict === undefined) throw new Error('verdict is required for import_issue_apply.')
        if (args.reasoning === undefined) throw new Error('reasoning is required for import_issue_apply.')
        if (args.references === undefined) throw new Error('references is required for import_issue_apply.')
        const result = await issueImports.apply({
          agent,
          feature,
          issue: args.issue,
          verdict: args.verdict as ImportVerdict,
          reasoning: args.reasoning,
          references: args.references,
          ...(args.repo === undefined ? {} : { repo: args.repo }),
          ...(args.includeComments === undefined ? {} : { includeComments: args.includeComments }),
          ...(args.approvalToken === undefined ? {} : { approvalToken: args.approvalToken }),
          ...(args.confirmed === undefined ? {} : { confirmed: args.confirmed }),
          ...(args.regressionOf === undefined ? {} : { regressionOf: args.regressionOf }),
          ...(args.discoverySource === undefined ? {} : { discoverySource: args.discoverySource }),
          signal: exec.signal,
        })
        const label = TRACKER_LABELS[result.platform]
        let message: string
        switch (result.outcome) {
          case 'created':
            message = `Created local bug ticket ${result.task?.id ?? '(unknown)'} (${result.file ?? '(unknown)'}) `
              + `with Kind: bug and External ${result.external.platform}:${result.external.ownerRepo}`
              + `#${result.external.number} ${result.external.url} after human confirmation. `
              + 'The ticket is Execution: draft, and it stays draft until the human explicitly says 「定稿」 to the '
              + 'marked explicit decision question: ask the human whether it is OK to finalise with the native '
              + 'ask_user_question card whose header carries [DL-DECISION] and which lists this ticket and offers at least '
              + '「定稿」 and 「先放着」; only after the human explicitly selects or answers 「定稿」 call '
              + `superagent_task action set_execution with task ${result.task?.id ?? '(unknown)'} and state `
              + 'pending to finalise it. Finalising only moves it from draft to pending and does not authorize a run; '
              + 'do not present /workspace-dispatch as the next step until it is pending.'
            break
          case 'wontfix':
            message = `Recorded ${label} issue ${result.ownerRepo}#${result.number} as wontfix at `
              + `${result.wontfix?.file ?? result.file ?? '(unknown)'} with the confirmed reasoning. `
              + 'No local bug ticket was created and the external issue was not modified.'
            break
          case 'already-imported':
            message = `Issue ${result.ownerRepo}#${result.number} is already imported as ticket `
              + `${result.existingTicket?.id ?? '(unknown)'} (${result.existingTicket?.file ?? '(unknown)'}); `
              + 'no duplicate ticket was created.'
            break
          case 'already-wontfix':
            message = `Issue ${result.ownerRepo}#${result.number} is already recorded as wontfix at `
              + `${result.wontfix?.file ?? '(unknown)'}; nothing was written.`
            break
          case 'needs-more-info':
            message = `No files were written. The verdict is needs-more-info for ${label} issue `
              + `${result.ownerRepo}#${result.number}; ask the human for the missing facts, then preview `
              + 'and apply again. The external issue was only read.'
            break
        }
        return {
          action,
          message,
          workspace: result.workspace,
          feature: result.feature,
          outcome: result.outcome,
          external: result.external,
          host: result.host,
          ownerRepo: result.ownerRepo,
          number: result.number,
          url: result.url,
          ...(result.task === undefined ? {} : { task: result.task }),
          ...(result.file === undefined ? {} : { file: result.file }),
          ...(result.existingTicket === undefined ? {} : { existingTicket: result.existingTicket }),
          ...(result.wontfix === undefined ? {} : { wontfix: result.wontfix }),
          ...(result.credentialSource === undefined ? {} : { credentialSource: result.credentialSource }),
        }
      }
      if (action === 'push_issue') {
        if (args.task === undefined) throw new Error('task is required for push_issue.')
        const result = await externalIssues.push({
          agent,
          feature,
          task: args.task,
          ...(args.repo === undefined ? {} : { repo: args.repo }),
          signal: exec.signal,
        })
        const label = TRACKER_LABELS[result.platform]
        const message = result.created
          ? `Created ${label} issue ${result.ownerRepo}#${result.external.number} from bug ticket `
            + `${result.task.id} and wrote External: ${result.platform}:${result.ownerRepo}`
            + `#${result.external.number} ${result.external.url} back into the ticket head.`
          : `Updated existing ${label} issue ${result.ownerRepo}#${result.external.number} for bug ticket `
            + `${result.task.id} instead of creating a duplicate; External: ${result.platform}:`
            + `${result.ownerRepo}#${result.external.number} ${result.external.url} is recorded.`
        return {
          action,
          message,
          workspace: result.workspace,
          feature: result.feature,
          task: result.task,
          changed: result.changed,
          external: result.external,
          created: result.created,
          updated: result.updated,
          repo: result.repo,
          credentialSource: result.credentialSource,
        }
      }
      if (action === 'create_worktree') {
        if (args.task === undefined) throw new Error('task is required for create_worktree.')
        const result = await integration.createWorktree({
          agent,
          feature,
          task: args.task,
          repos: args.repos ?? [],
          signal: exec.signal,
        })
        const summary = result.repos.map(repo => `${repo.repo} (${repo.status})`).join(', ')
        return {
          action,
          message: `Task ${result.taskId} worktrees at ${result.taskRoot} on branch ${result.branch}: ${summary}.`,
          workspace: result.workspace,
          feature: result.feature,
          changed: result.changed,
          worktree: {
            taskId: result.taskId,
            taskRoot: result.taskRoot,
            branch: result.branch,
            repos: result.repos,
            changed: result.changed,
          },
        }
      }
      if (action === 'cleanup_worktree') {
        if (args.task === undefined) throw new Error('task is required for cleanup_worktree.')
        const result = await worktrees.cleanup({
          agent,
          feature,
          task: args.task,
          signal: exec.signal,
        })
        const summary = result.repos.map(repo => `${repo.repo} (${repo.status})`).join(', ')
        return {
          action,
          message: result.changed
            ? `Cleaned task worktrees for ${result.taskId}: ${summary}.`
            : `No task worktrees or branches to clean for ${result.taskId}: ${summary}.`,
          workspace: result.workspace,
          feature: result.feature,
          changed: result.changed,
          worktree: {
            taskId: result.taskId,
            taskRoot: result.taskRoot,
            branch: result.branch,
            repos: result.repos,
            changed: result.changed,
          },
        }
      }
      if (action === 'integrate') {
        if (args.task === undefined) throw new Error('task is required for integrate.')
        const result = await integration.integrate({
          agent,
          feature,
          task: args.task,
          signal: exec.signal,
        })
        const integrated = result.integratedRepos.length === 0
          ? 'none'
          : result.integratedRepos.join(', ')
        const notIntegrated = result.notIntegratedRepos.length === 0
          ? 'none'
          : result.notIntegratedRepos.join(', ')
        return {
          action,
          message: `${result.message} Integrated repositories: ${integrated}. Not integrated: ${notIntegrated}.`,
          workspace: result.workspace,
          feature: result.feature,
          task: result.task,
          changed: result.outcome !== 'superseded',
          execution: result.recordExecution,
          integration: {
            taskId: result.taskId,
            outcome: result.outcome,
            execution: result.execution,
            integratedRepos: result.integratedRepos,
            notIntegratedRepos: result.notIntegratedRepos,
            repos: result.repos,
            ...(result.cleanup === undefined ? {} : { cleanup: result.cleanup }),
            ...(result.verification === undefined ? {} : { verification: result.verification }),
            ...(result.verifiedCommit === undefined ? {} : { verifiedCommit: result.verifiedCommit }),
            ...(result.verifiedCommits === undefined ? {} : { verifiedCommits: result.verifiedCommits }),
            ...(result.recordExecution === undefined ? {} : { recordExecution: result.recordExecution }),
          },
        }
      }
      throw new Error(`unsupported action ${String(action)}`)
    },
  }))

  guardToolFromWorkers(ctx, {
    toolName: TASK_TOOL_NAME,
    denialReason: 'Worker (subagent-origin) Sessions cannot use superagent_task; Task tickets are written by the Domain Lead.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_TASK_FORBIDDEN' },
  })
}
