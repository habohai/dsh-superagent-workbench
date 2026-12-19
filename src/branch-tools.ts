/**
 * Model-facing `superagent_git` tool: push assigned branches, open pull
 * requests (any target, including trunk), merge an intermediate branch into
 * the Workspace's own feature branch, and read the trunk boundary.
 *
 * The trunk boundary is enforced by the shared operations the tool calls, not
 * by the prompt: every operation that would advance a trunk branch (the
 * repository's recorded remote HEAD plus the reserved `main` / `master`
 * names) is refused with `trunk-advance-forbidden` and a clear message.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { localizeHostText, registerHostTool } from './host-i18n.js'
import type { BranchOperations } from './branch-operations.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const BRANCH_TOOL_NAME = 'superagent_git'

/** Chinese text for the `superagent_git` tool description. */
export const BRANCH_TOOL_DESCRIPTION_ZH = "仓库分支能力（带严格主干边界）。`status` 只读返回每个仓库槽位的主干分支（仓库 remote HEAD 记录的分支加上 main / master 保留字）、已分配分支与需求分支；`push` 把已分配分支推到远端；`create_pr` 为已分配分支创建 PR，目标可以是任意分支（包括 main / master）；`merge` 只把中间分支合进该槽位自己的 feat 分支（WORKSPACE.md 记录的分支）。任何会让主干前进的动作（merge / rebase / cherry-pick / push 到主干）都会被拒绝并返回 trunk-advance-forbidden；在主干上打 tag 不算推进内容。主干合并、最终 PR 审核始终由人决定。只有绑定 Workspace 的规划会话可以调用；Worker 与总控被禁用，编排者也不在白名单内。"

const BRANCH_REPOSITORY_STATUS_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    repo: { type: 'string', required: true },
    path: { type: 'string', required: true },
    branch: { type: 'string' },
    current: { type: 'string' },
    trunk: { type: 'array', required: true, items: { type: 'string' } },
    reserved: { type: 'array', required: true, items: { type: 'string' } },
    remoteHead: { type: 'array', required: true, items: { type: 'string' } },
    assigned: { type: 'array', required: true, items: { type: 'string' } },
  },
} as const

const BRANCH_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    action: { type: 'string', required: true },
    message: { type: 'string', required: true },
    workspace: { type: 'string' },
    repositories: { type: 'array', items: BRANCH_REPOSITORY_STATUS_SCHEMA },
    repository: { type: 'string' },
    branch: { type: 'string' },
    target: { type: 'string' },
    remote: { type: 'string' },
    head: { type: 'string' },
    previousHead: { type: 'string' },
    mergeCommit: { type: 'string' },
    status: { type: 'string' },
    output: { type: 'string' },
    platform: { type: 'string' },
    number: { type: 'string' },
    url: { type: 'string' },
    title: { type: 'string' },
    trunk: { type: 'array', items: { type: 'string' } },
  },
} as const

/**
 * Register the model-facing `superagent_git` tool.
 * @param ctx - real DSH Host context.
 * @param operations - the shared branch operations (trunk boundary enforced inside).
 */
export function registerBranchTools(ctx: Context, operations: BranchOperations): void {
  registerHostTool(ctx, defineTool({
    name: BRANCH_TOOL_NAME,
    description: localizeHostText(
      ctx,
      'Repository branch capability with a strict trunk boundary. `status` is read-only and reports each repository slot\'s trunk branches (the repository\'s recorded remote HEAD branch plus the reserved main/master names), assigned branches, and requirement branch. `push` pushes an assigned branch. `create_pr` opens a pull request for an assigned branch; its target may be any branch including main/master. `merge` merges an intermediate branch into the slot\'s own feature branch (the branch recorded in WORKSPACE.md). Any action that would advance the trunk (merge, rebase, cherry-pick or push to a trunk branch) is refused with trunk-advance-forbidden and a clear message; tagging on the trunk does not advance content. Trunk merges and the final pull request review are always left to a human. Only a planning Session bound to the Workspace may call this tool; Workers, the Portfolio Controller, and orchestrators are not in its allowlist.',
      BRANCH_TOOL_DESCRIPTION_ZH,
    ),
    isConcurrencySafe: args => args.action === 'status',
    parameters: {
      action: {
        type: 'string',
        enum: ['status', 'push', 'merge', 'create_pr'],
        required: true,
        description: localizeHostText(
          ctx,
          'Branch operation to perform: status (read-only trunk boundary), push an assigned branch, merge an intermediate branch into the own feature branch, or create a pull request.',
          '要执行的分支操作：status（只读主干边界）、push 已分配分支、merge 中间分支到自己的 feat 分支、create_pr 创建 PR。',
        ),
      },
      repo: {
        type: 'string',
        description: localizeHostText(ctx, 'Repository worktree slot from the WORKSPACE.md repository table; optional when the Workspace has one repository.', 'WORKSPACE.md 仓库表里的仓库槽位；Workspace 只有一个仓库时可省略。'),
      },
      branch: {
        type: 'string',
        description: localizeHostText(ctx, 'Branch to push, the source (head) branch of a pull request, or the intermediate branch to merge.', '要 push 的分支、PR 的源（head）分支，或要合并的中间分支。'),
      },
      target: {
        type: 'string',
        description: localizeHostText(ctx, 'Merge target (must be the own feature branch) or pull request target branch (any branch, including main/master).', 'merge 的目标（必须是自己的 feat 分支）或 PR 的目标分支（任意分支，包括 main/master）。'),
      },
      title: {
        type: 'string',
        description: localizeHostText(ctx, 'Pull request title for create_pr.', 'create_pr 的 PR 标题。'),
      },
      body: {
        type: 'string',
        description: localizeHostText(ctx, 'Pull request body for create_pr.', 'create_pr 的 PR 正文。'),
      },
      remote: {
        type: 'string',
        description: localizeHostText(ctx, 'Remote name for push or create_pr; defaults to origin, else the only configured remote.', 'push 或 create_pr 使用的远端名；默认 origin，否则使用唯一的远端。'),
      },
    },
    output: {
      schema: BRANCH_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: String(value.message) }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error(`${BRANCH_TOOL_NAME} requires a calling Agent (the bound Workspace planning Session).`)
      }
      const common = {
        agent: exec.agent,
        signal: exec.signal,
        ...(args.repo === undefined ? {} : { repo: args.repo }),
      }
      if (args.action === 'status') {
        const result = await operations.status(common)
        const lines = result.repositories.map(repo => (
          `- ${repo.repo}: trunk=${repo.trunk.join(', ') || 'none'}; `
            + `requirement=${repo.branch ?? 'unknown'}; current=${repo.current ?? 'detached'}; `
            + `assigned=${repo.assigned.join(', ') || 'none'}`
        ))
        return {
          action: 'status',
          message: `Trunk boundary for ${result.workspace} (reserved main/master plus each repository's recorded remote HEAD):\n${lines.join('\n')}`,
          workspace: result.workspace,
          repositories: result.repositories,
        } as never
      }
      if (args.action === 'push') {
        const result = await operations.push({
          ...common,
          ...(args.branch === undefined ? {} : { branch: args.branch }),
          ...(args.remote === undefined ? {} : { remote: args.remote }),
        })
        return {
          action: 'push',
          message: `Pushed branch ${JSON.stringify(result.branch)} in repository ${JSON.stringify(result.repository)} `
            + `to ${JSON.stringify(result.remote)} at ${result.head}.`,
          ...result,
        } as never
      }
      if (args.action === 'merge') {
        if (args.branch === undefined) throw new Error('branch is required for the merge action.')
        const result = await operations.merge({
          ...common,
          branch: args.branch,
          ...(args.target === undefined ? {} : { target: args.target }),
        })
        return {
          action: 'merge',
          message: result.status === 'up-to-date'
            ? `Branch ${JSON.stringify(result.branch)} is already contained in ${JSON.stringify(result.target)}; nothing to merge.`
            : `Merged branch ${JSON.stringify(result.branch)} into own feature branch ${JSON.stringify(result.target)} `
              + `in repository ${JSON.stringify(result.repository)} (merge commit ${result.head}).`,
          ...result,
        } as never
      }
      if (args.action === 'create_pr') {
        if (args.branch === undefined) throw new Error('branch is required for the create_pr action.')
        if (args.target === undefined) throw new Error('target is required for the create_pr action.')
        const result = await operations.createPullRequest({
          ...common,
          branch: args.branch,
          target: args.target,
          ...(args.title === undefined ? {} : { title: args.title }),
          ...(args.body === undefined ? {} : { body: args.body }),
          ...(args.remote === undefined ? {} : { remote: args.remote }),
        })
        return {
          action: 'create_pr',
          message: `Created ${result.platform} pull request #${result.number} in repository `
            + `${JSON.stringify(result.repository)}: ${JSON.stringify(result.branch)} → ${JSON.stringify(result.target)}. `
            + `${result.url} (the human still reviews and merges it).`,
          ...result,
        } as never
      }
      throw new Error(`Unknown ${BRANCH_TOOL_NAME} action: ${String(args.action)}`)
    },
  }))

  guardToolFromWorkers(ctx, {
    toolName: BRANCH_TOOL_NAME,
    denialReason: 'Superagent plugin tool "superagent_git" is unavailable to Worker subagent Sessions; only the bound Workspace planning Session can push branches, create pull requests, or merge into the own feature branch.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_BRANCH_OPERATION_FORBIDDEN' },
  })
}
