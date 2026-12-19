/**
 * Model-facing `superagent_contract_tag` tool: list the contract repositories
 * with their recorded tag and local tag list, and record one contract tag in
 * `WORKSPACE.md` — typed by hand or chosen from the listed tags.
 *
 * Only a main Session bound to the Workspace may call it. Workers, the
 * orchestrator and the Portfolio Controller are denied; a missing or
 * non-existent tag is refused and the table is left unchanged.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { localizeHostText, registerHostTool } from './host-i18n.js'
import type { ContractTagOperations } from './contract-tag-operations.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const CONTRACT_TAG_TOOL_NAME = 'superagent_contract_tag'

/** Chinese text for the `superagent_contract_tag` tool description. */
export const CONTRACT_TAG_TOOL_DESCRIPTION_ZH = "读取并填写契约仓的契约 tag。`list` 只读列出仓库表中每个契约仓（类型为 contract）当前记录的契约 tag、该 tag 是否存在于本地，以及该契约仓已有的本地 tag 列表（不 fetch，供人从中选择）；`set` 把一个 tag 写进该契约仓在 WORKSPACE.md 仓库表里的 `契约 tag` 单元格（可人工填写任意 tag，也可从 list 给出的已有 tag 中选择）。写入前校验该 tag 在契约仓的本地 tag 中真实存在；缺失或不存在的 tag 一律拒绝且不改仓库表，绝不创建、移动或删除 tag。只有绑定 Workspace 的主会话可以调用；Worker、编排者与总控不可用。"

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
    description: localizeHostText(
      ctx,
      'Read and record a contract repository\'s contract tag. `list` is read-only: it returns every contract repository (type contract) in the Workspace repository table with the tag currently recorded, whether that tag exists locally, and the contract repository\'s existing local tag list (no fetch) to choose from. `set` writes one tag into that row\'s 契约 tag cell in WORKSPACE.md — any tag typed by hand, or one chosen from the list. Before writing it checks the tag really exists as a local tag of the contract repository; a missing or non-existent tag is refused and the table is left unchanged. It never creates, moves or deletes a tag. Only the main Session bound to the Workspace may call this tool; Workers, the orchestrator and the Portfolio Controller are denied.',
      CONTRACT_TAG_TOOL_DESCRIPTION_ZH,
    ),
    isConcurrencySafe: args => args.action === 'list',
    parameters: {
      action: {
        type: 'string',
        enum: ['list', 'set'],
        required: true,
        description: localizeHostText(
          ctx,
          'Contract-tag operation: list (read-only contract repositories, recorded tags and available local tags) or set (record one tag in the repository table).',
          '契约 tag 操作：list（只读列出契约仓、已记录 tag 与可用本地 tag）或 set（把一个 tag 写进仓库表）。',
        ),
      },
      repo: {
        type: 'string',
        description: localizeHostText(
          ctx,
          'Contract repository slot from the WORKSPACE.md repository table; required for set.',
          'WORKSPACE.md 仓库表里的契约仓库槽位；set 必填。',
        ),
      },
      tag: {
        type: 'string',
        description: localizeHostText(
          ctx,
          'Contract tag to record for set: typed by hand or chosen from the list action\'s existing local tags. It must exist in the contract repository.',
          'set 要记录的契约 tag：可人工填写，或从 list 返回的已有本地 tag 中选择；必须在契约仓里存在。',
        ),
      },
    },
    output: {
      schema: CONTRACT_TAG_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: String(value.message) }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error(`${CONTRACT_TAG_TOOL_NAME} requires a calling Agent (the bound Workspace main Session).`)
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
      throw new Error(`unsupported action ${String(args.action)}`)
    },
  }))

  guardToolFromWorkers(ctx, {
    toolName: CONTRACT_TAG_TOOL_NAME,
    denialReason: 'Superagent plugin tool "superagent_contract_tag" is unavailable to Worker subagent Sessions; the contract tag in the Workspace repository table is maintained by the bound Workspace main Session only.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_CONTRACT_TAG_FORBIDDEN' },
  })
}
