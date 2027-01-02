/**
 * Model-facing `superagent_contract_tag` tool: list the contract repositories
 * with their recorded tag and local tag list, record one contract tag in
 * `WORKSPACE.md` — typed by hand or chosen from the listed tags — and sign a
 * contract after a human merged its pull request: verify the merge result on
 * the trunk and create the tag there.
 *
 * Only a Domain Lead bound to the Workspace may call it. Workers, the
 * orchestrator and the Portfolio Controller are denied; a missing or
 * non-existent tag is refused and the table is left unchanged. The `tag`
 * action never merges the trunk and never moves an existing tag.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { localizeHostText, registerHostTool } from './host-i18n.js'
import type { ContractTagOperations } from './contract-tag-operations.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const CONTRACT_TAG_TOOL_NAME = 'superagent_contract_tag'

/** Chinese text for the `superagent_contract_tag` tool description. */
export const CONTRACT_TAG_TOOL_DESCRIPTION_ZH = "读取、填写并定稿契约仓的契约 tag。list 只读列出 Workspace 仓库表中每个契约仓（type contract）当前记录的 tag、该 tag 是否在本地存在及已有本地 tag 列表（不 fetch）。set 把一个 tag 写进仓库表，要求该 tag 在契约仓本地已存在。tag 在人工审核并合并契约 PR 后，按主干判定校验合并结果，在该主干提交上创建人给名的新 tag 并写入仓库表。它绝不移动已有 tag、合并主干、推送分支或修改主干内容；只有绑定 Workspace 的领域主责可调用，Worker、编排者与总控不可用。"

const CONTRACT_TAG_REPOSITORY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    repo: { type: 'string', required: true },
    contract: { type: 'string' },
    tagExists: { type: 'boolean' },
    tags: { type: 'array', required: true, items: { type: 'string' } },
    error: { type: 'string' },
  },
} as const

const CONTRACT_TAG_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', required: true },
    message: { type: 'string', required: true },
    workspace: { type: 'string', required: true },
    repositories: { type: 'array', items: CONTRACT_TAG_REPOSITORY_SCHEMA },
    repo: { type: 'string' },
    contract: { type: 'string' },
    changed: { type: 'boolean' },
    tags: { type: 'array', items: { type: 'string' } },
    tag: { type: 'string' },
    commit: { type: 'string' },
    branch: { type: 'string' },
    trunk: { type: 'string' },
    created: { type: 'boolean' },
    warning: { type: 'string' },
  },
} as const

/**
 * Register the model-facing `superagent_contract_tag` tool.
 * @param ctx - real DSH Host context.
 * @param operations - shared contract-tag operations.
 */
export function registerContractTagTools(ctx: Context, operations: ContractTagOperations): void {
  registerHostTool(ctx, defineTool({
    name: CONTRACT_TAG_TOOL_NAME,
    description: localizeHostText(ctx, "Read, record and sign a contract repository's contract tag. list is read-only and returns each contract repository (type contract) in the Workspace repository table with the recorded tag, whether it exists locally and its existing local tags (without fetching). set writes one tag into the repository table and requires the tag to exist locally. tag verifies, after a human merged the contract PR, that the contract branch result is in the trunk, creates a new human-named tag on that trunk commit and records it. It never moves an existing tag, merges to the trunk, pushes a branch or changes trunk content. Only the bound Domain Lead may call it; Workers, the orchestrator and the Portfolio Controller cannot.", CONTRACT_TAG_TOOL_DESCRIPTION_ZH),
    isConcurrencySafe: args => args.action === 'list',
    parameters: {
      action: {
        type: 'string',
        enum: ['list', 'set', 'tag'],
        required: true,
        description: localizeHostText(
          ctx,
          'Contract-tag operation: list (read-only contract repositories, recorded tags and available local tags), set (record one tag in the repository table) or tag (after the human merged the contract PR, verify the merge and create the tag on the trunk).',
          '契约 tag 操作：list（只读列出契约仓、已记录 tag 与可用本地 tag）、set（把一个 tag 写进仓库表）或 tag（人工合并契约 PR 后校验合并结果并在主干上打 tag）。',
        ),
      },
      repo: {
        type: 'string',
        description: localizeHostText(
          ctx,
          'Contract repository slot from the WORKSPACE.md repository table; required for set and tag.',
          'WORKSPACE.md 仓库表里的契约仓库槽位；set 与 tag 必填。',
        ),
      },
      tag: {
        type: 'string',
        description: localizeHostText(
          ctx,
          'Contract tag for set or tag: typed by hand or chosen from the list action\'s existing local tags. For set it must already exist in the contract repository; for tag it is the new tag name the human gave (or chose), created on the verified trunk commit.',
          'set 或 tag 的契约 tag：可人工填写，或从 list 返回的已有本地 tag 中选择。set 要求该 tag 在契约仓里已存在；tag 则是人给名（或选定的名字）的新 tag，创建在校验通过的主干提交上。',
        ),
      },
      remote: {
        type: 'string',
        description: localizeHostText(
          ctx,
          'tag only: remote to refresh the trunk from before verifying the merge. Defaults to origin, else the only configured remote.',
          '仅 tag：校验合并结果前从哪个远端刷新主干；默认 origin，否则取唯一的远端。',
        ),
      },
      refresh: {
        type: 'boolean',
        description: localizeHostText(
          ctx,
          'tag only: set false to verify against the local refs without a remote fetch (default true).',
          '仅 tag：设为 false 时不 fetch，直接用本地 ref 校验（默认 true）。',
        ),
      },
    },
    output: {
      schema: CONTRACT_TAG_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: String(value.message) }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error(`${CONTRACT_TAG_TOOL_NAME} requires a calling Agent (the bound Workspace Domain Lead).`)
      }
      const agent = exec.agent
      if (args.action === 'list') {
        const result = await operations.list({ agent, ...(exec.signal === undefined ? {} : { signal: exec.signal }) })
        const lines = result.repositories.length === 0
          ? ['No contract repository (type contract) is listed in the WORKSPACE.md repository table.']
          : result.repositories.map((repository) => {
            const recorded = repository.contract === undefined
              ? 'no contract tag recorded'
              : `recorded ${JSON.stringify(repository.contract)} `
                + `(${repository.tagExists === true ? 'exists locally' : 'does not exist locally'})`
            const tags = repository.tags.length === 0 ? '(none)' : repository.tags.join(', ')
            const error = repository.error === undefined ? '' : ` Could not read the tag list: ${repository.error}`
            return `- ${repository.repo}: ${recorded}; available local tags: ${tags}.${error}`
          })
        return {
          action: args.action,
          message: `Contract repositories in ${result.workspace}:\n${lines.join('\n')}`,
          workspace: result.workspace,
          repositories: result.repositories,
        }
      }
      if (args.action === 'set') {
        if (args.repo === undefined || args.tag === undefined) {
          throw new Error('superagent_contract_tag set requires both repo and tag.')
        }
        const result = await operations.set({
          agent,
          repo: args.repo,
          tag: args.tag,
          ...(exec.signal === undefined ? {} : { signal: exec.signal }),
        })
        return {
          action: args.action,
          message: result.message,
          workspace: result.workspace,
          repo: result.repo,
          contract: result.contract,
          changed: result.changed,
          tags: result.tags,
        }
      }
      if (args.action === 'tag') {
        if (args.repo === undefined || args.tag === undefined) {
          throw new Error('superagent_contract_tag tag requires both repo and tag.')
        }
        const result = await operations.tag({
          agent,
          repo: args.repo,
          tag: args.tag,
          ...(args.remote === undefined ? {} : { remote: args.remote }),
          ...(args.refresh === undefined ? {} : { refresh: args.refresh }),
          ...(exec.signal === undefined ? {} : { signal: exec.signal }),
        })
        return {
          action: args.action,
          message: result.message,
          workspace: result.workspace,
          repo: result.repo,
          tag: result.tag,
          commit: result.commit,
          branch: result.branch,
          trunk: result.trunk,
          created: result.created,
          changed: result.changed,
          tags: result.tags,
          ...(result.warning === undefined ? {} : { warning: result.warning }),
        }
      }
      throw new Error(`unsupported action ${String(args.action)}`)
    },
  }))

  guardToolFromWorkers(ctx, {
    toolName: CONTRACT_TAG_TOOL_NAME,
    denialReason: 'Superagent plugin tool "superagent_contract_tag" is unavailable to Worker subagent Sessions; the contract tag in the Workspace repository table is maintained by the bound Workspace Domain Lead only.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_CONTRACT_TAG_FORBIDDEN' },
  })
}
