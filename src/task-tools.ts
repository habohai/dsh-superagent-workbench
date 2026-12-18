/**
 * Model-facing Task tool for the bound main Session. It reads Task tickets and
 * their readiness, changes execution state, and appends Report summaries.
 * Worker (subagent-origin) Sessions and Sessions that are not the Workspace's
 * bound main Session are rejected by the shared Host operations.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { registerHostTool } from './host-i18n.js'
import type { ExecutionState, ReportStatus } from './task-tickets.js'
import type {
  TaskBugMatchResult,
  TaskListResult,
  TaskNeedYouResult,
  TaskOperations,
  TaskReadinessResult,
  TaskView,
} from './task-operations.js'
import type { TaskIntegrationOperations } from './task-integration-operations.js'
import type { TaskWorktreeOperations } from './task-worktree-operations.js'
import type { ExternalIssueOperations } from './external-issue-operations.js'
import type { ExternalIssueImportOperations } from './external-issue-import-operations.js'
import type { ImportVerdict } from './external-issue-import.js'
import { TRACKER_LABELS } from './issue-tracker.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const TASK_TOOL_NAME = 'superagent_task'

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
    eligibility: { type: 'string', required: true },
    ready: { type: 'boolean', required: true },
    reasons: { type: 'array', required: true, items: { type: 'string' } },
    errors: { type: 'array', required: true, items: { type: 'string' } },
    stage: { type: 'string', required: true },
    waitsFor: { type: 'string' },
    needs: { type: 'array', items: { type: 'string' } },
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
    changed: { type: 'boolean' },
    execution: { type: 'integer' },
    file: { type: 'string' },
    matches: { type: 'array', items: BUG_MATCH_SCHEMA },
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
  },
} as const

function describeTask(task: TaskView): string {
  const triage = task.triageStatus === undefined ? '' : `, triage Status ${task.triageStatus}`
  return `${task.id} ${JSON.stringify(task.title)}: execution=${task.execution}, worker=${task.worker}, `
    + `eligibility=${task.eligibility}${triage}`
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
    for (const blocker of task.unresolvedBlockers) {
      parts.push(`Unresolved blocker on ${task.id}: ${JSON.stringify(blocker.raw)} — ${blocker.reason}`)
    }
    for (const error of task.errors) {
      parts.push(`Ticket error on ${task.id}: ${error}`)
    }
  }
  return parts.join('\n')
}

function describeNeedYou(result: TaskNeedYouResult): string {
  if (result.tasks.length === 0) {
    return 'No tickets in this Workspace are waiting for a person.'
  }
  const lines = result.tasks.map(task => (
    `- ${task.id} ${JSON.stringify(task.title)} (feature ${task.feature}): `
      + `${task.waitsFor ?? 'unknown'}; execution=${task.execution}`
  ))
  return `${result.tasks.length} ticket(s) in this Workspace are waiting for a person `
    + '(answer = a human answer, review = human acceptance, blocked = human handling):'
    + `\n${lines.join('\n')}`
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
    description: 'Read Superagent Task tickets and their ready frontier, list near-duplicate tickets for a reported bug, create a local bug ticket carrying Kind: bug and a validated Regression of, change a Task execution state, append a Report summary/reference, create/clean up a Task\'s temporary Git worktrees and task branch, or integrate a reviewed Task by merging its task branches into the requirement worktrees with non-fast-forward merge commits. Integration recovers the Task Packet from the Worker Session log, refuses dirty/out-of-scope/conflicting merges without rollback, marks failed Tasks blocked, and only cleans clean task worktrees after successful verification. The explicit push_issue action pushes one local bug ticket to a Gitee, GitHub, or GitLab issue only when a human asks: it detects the platform and owner/repo from the target repository Git remote, reuses a recorded External entry instead of duplicating an issue, resolves the token from DSH credentials/environment or a local gitee/gh/glab CLI login, and writes External back into the ticket head. Creating a ticket never pushes, and push_issue never closes or changes external issue state or work items. The import_issue_preview and import_issue_apply actions bring one external Gitee/GitHub/GitLab issue into the same bug workflow: preview accepts an issue URL or <owner>/<repo>#<number>, reads only the first post by default (comments only when includeComments is explicitly true), returns the title, body, author and a content-bound approval token without writing anything, and reports an already imported issue instead of fetching or duplicating it. The main Session must judge the previewed issue with a verdict of yes, no, or needs-more-info plus reasoning and concrete code or document references, not a restatement. import_issue_apply writes nothing unless the human confirmed and it receives confirmed: true with the preview approvalToken: yes creates one local bug ticket carrying Kind: bug and External, no records a local wontfix decision with the reasoning, needs-more-info writes nothing, and the same platform + owner/repo + number is never imported twice. Import only reads the external issue (no label, comment, assignment, or state change) and reuses the same credential resolver and HTTP transport as push_issue. Only the main Session bound to the Workspace whose root is its working directory may call this tool; Worker/subagent Sessions are rejected. Triage Status and Blocked by are never rewritten. The read-only need_you action returns every person-stage ticket in the current Workspace, with what each waits for.',
    parameters: {
      action: {
        type: 'string',
        enum: ['list', 'need_you', 'readiness', 'set_execution', 'answer', 'resolve', 'append_report', 'bug_matches', 'report_bug', 'push_issue', 'import_issue_preview', 'import_issue_apply', 'create_worktree', 'cleanup_worktree', 'integrate'],
        required: true,
        description: 'Task operation to perform. answer records the human answer to a needs-decision Task as an answered Execution entry and returns the Task to pending so it can be scheduled again. resolve records the human resolution of a blocked Task (disposition done or needs-decision, a resolution note, and an evidence reference) as an Execution entry and moves the Task to the disposition without a fake running hop. need_you is read-only: it returns every person-stage ticket in the whole Workspace, with what each waits for.',
      },
      feature: {
        type: 'string',
        description: 'Feature directory name under .scratch/ whose issues/ tickets are read. Required for every action except need_you, which reads every feature in the Workspace.',
      },
      task: {
        type: 'string',
        description: 'Feature-qualified task id <feature>/<NN> (or <NN> within the feature) for mutations.',
      },
      state: {
        type: 'string',
        enum: ['pending', 'running', 'review', 'done', 'blocked', 'needs-decision', 'failed'],
        description: 'Target execution state for set_execution. Legal transitions only.',
      },
      worker: {
        type: 'string',
        description: 'Active Worker name/id when setting running; must be omitted or none otherwise. Also the Worker name for append_report when not defaulted.',
      },
      answer: {
        type: 'string',
        description: 'Human answer recorded by the answer action; mandatory. It is appended under ## Executions and the needs-decision Task returns to pending.',
      },
      disposition: {
        type: 'string',
        enum: ['done', 'needs-decision'],
        description: 'Target state for the resolve action: done when the person resolved the blocked Task, or needs-decision when the resolution needs a human decision next.',
      },
      resolution: {
        type: 'string',
        description: 'What the person did to resolve the blocked Task, for the resolve action; mandatory and appended as the Execution Summary.',
      },
      evidence: {
        type: 'string',
        description: 'Merge commit, verification output, or other proof of the resolution, for the resolve action; mandatory and appended as the Execution Verification evidence.',
      },
      reportStatus: {
        type: 'string',
        enum: ['done', 'blocked', 'needs-decision', 'failed'],
        description: 'Report status for append_report.',
      },
      summary: {
        type: 'string',
        description: 'Short Report summary appended under ## Executions for append_report.',
      },
      reference: {
        type: 'string',
        description: 'Reference (path, commit, or link) for append_report or answer.',
      },
      needs: {
        type: 'array',
        items: { type: 'string', enum: ['answer', 'review', 'blocked'] },
        description: 'Optional structured human needs for append_report: answer (a human answer), review (human acceptance), or blocked (human handling). Must agree with reportStatus: done -> review, needs-decision -> answer, blocked/failed -> blocked; a conflicting value is rejected.',
      },
      title: {
        type: 'string',
        description: 'Concise bug title for bug_matches and report_bug.',
      },
      phenomenon: {
        type: 'string',
        description: 'What the human observed, for bug_matches and report_bug.',
      },
      reproduction: {
        type: 'string',
        description: 'Reproduction steps for report_bug; summarize numbered steps on one line.',
      },
      expected: {
        type: 'string',
        description: 'Expected behavior for report_bug.',
      },
      actual: {
        type: 'string',
        description: 'Actual behavior for report_bug.',
      },
      regressionOf: {
        type: 'string',
        description: 'Regression of target <feature>/<NN> whose Task execution is done, or 无 with discoverySource for report_bug/bug_matches.',
      },
      discoverySource: {
        type: 'string',
        description: 'Who/when/where the bug was discovered; required when Regression of is 无.',
      },
      issue: {
        type: 'string',
        description: 'Gitee, GitHub, or GitLab issue URL, or <owner>/<repo>#<number>, for import_issue_preview and import_issue_apply.',
      },
      includeComments: {
        type: 'boolean',
        description: 'Set true to fetch issue comments too; the default false fetches only the first post.',
      },
      verdict: {
        type: 'string',
        enum: ['yes', 'no', 'needs-more-info'],
        description: 'Main Session judgement for the previewed issue: yes, no, or needs-more-info.',
      },
      reasoning: {
        type: 'string',
        description: 'Why the issue is or is not a real problem, with evidence; never a restatement of the issue.',
      },
      references: {
        type: 'array',
        items: { type: 'string' },
        description: 'Concrete code or document locations used for the verdict, such as src/task-tools.ts:517 or docs/DETAIL.md.',
      },
      approvalToken: {
        type: 'string',
        description: 'Content-bound token returned by import_issue_preview; required for a yes/no import_issue_apply.',
      },
      confirmed: {
        type: 'boolean',
        description: 'Set true only after the human explicitly confirmed this verdict and write; required for yes/no.',
      },
      repo: {
        type: 'string',
        description: 'Repository worktree slot from WORKSPACE.md for push_issue or a short import reference; optional when the Workspace has exactly one repository.',
      },
      repos: {
        type: 'array',
        items: { type: 'string' },
        description: 'Assigned repository names from the Workspace repository table (WORKSPACE.md); required for create_worktree.',
      },
    },
    output: {
      schema: TASK_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error('superagent_task requires a calling Agent (the Workspace main Session).')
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
        return {
          action,
          message: `Task ${result.task.id} execution is ${result.task.execution} (Worker ${result.task.worker}).`
            + (result.changed ? ' Ticket fields updated.' : ' No ticket changes were needed.'),
          workspace: result.workspace,
          feature: result.feature,
          task: result.task,
          changed: result.changed,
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
          signal: exec.signal,
        })
        return {
          action,
          message: describeBugMatches(result, args.title),
          workspace: result.workspace,
          feature: result.feature,
          matches: result.matches,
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
          signal: exec.signal,
        })
        const matchNote = result.matches.length === 0
          ? 'No near-duplicate tickets were found.'
          : `Near-duplicate tickets were listed for the human: ${result.matches.map(match => match.id).join(', ')}.`
        return {
          action,
          message: `Created bug ticket ${result.task.id} (${result.file}) with Kind: bug and `
            + `Regression of: ${result.task.regressionOf ?? '无'}; Status: ready-for-agent and an empty Blocked by. `
            + matchNote,
          workspace: result.workspace,
          feature: result.feature,
          task: result.task,
          changed: result.changed,
          file: result.file,
          matches: result.matches,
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
              + `#${result.external.number} ${result.external.url} after human confirmation.`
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
          changed: true,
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
            ...(result.recordExecution === undefined ? {} : { recordExecution: result.recordExecution }),
          },
        }
      }
      throw new Error(`unsupported action ${String(action)}`)
    },
  }))

  guardToolFromWorkers(ctx, {
    toolName: TASK_TOOL_NAME,
    denialReason: 'Worker (subagent-origin) Sessions cannot use superagent_task; Task tickets are written by the main Session.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_TASK_FORBIDDEN' },
  })
}
