/**
 * Model-facing initialization tool, kept under the `superagent_` prefix.
 *
 * The tool owns the fixed initialization questions. It has no range or source
 * parameters, so the model cannot choose a range or invent a questionnaire:
 * `prepare` resolves the persisted selection or asks the fixed plugin question,
 * and returns the fixed instruction for continuing the workspace-init skill.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { localizeHostText, registerHostTool } from './host-i18n.js'
import { initRangeDefinition } from './init-contract.js'
import type { InitOperations } from './init-operations.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const INIT_TOOL_NAME = 'superagent_init'

/** Chinese text for the `superagent_init` tool description. */
export const INIT_TOOL_DESCRIPTION_ZH = "解析已绑定 Workspace 的 Superagent 工作台初始化范围。以 action \"prepare\" 调用可继续 workspace 初始化：仅当尚未选择范围时，才向用户询问固定的范围问题（以及范围 2 的固定可选需求来源问题），并返回遵循 workspace-init skill 的固定指令。以 action \"execute\" 调用可执行选定范围：对于范围 1，本工具负责固定的五问访谈以及探测得到的启动命令确认，只填充可填充的 AGENTS.md 槽位，并追加初始化上下文记录。对于范围 2，它执行相同的固定访谈和 AGENTS.md 补全，然后仅在缺失时起草 docs/prd.md 和 docs/design.md（已有文件绝不覆盖，并报告为已跳过），把已记录的需求来源或 待补 写入缺失的草稿和范围 2 的初始化上下文记录，将未知项标记为 待补，且不提出额外的需求问题。执行范围 1 和 2 时，它还会从真实文件（package.json scripts、Makefile、CI 配置、README）探测每个 WORKSPACE.md 仓库槽位的验证命令候选，请人为每个尚未配置的槽位确认一条命令，并且只在人确认后通过共享的 verify-config 写入口写入 .scratch/verify-config.json；绝不覆盖已有槽位，探测不到时明说。在 verify 命令探测后，它还会只读每个仓库的 .mise.toml、uv.lock、pyproject.toml、package.json 的 packageManager 与仓库本地 dev 文档，给出环境搭建约定候选，用固定 ask_user_question 卡片让每个尚未配置 setup 的槽位由人确认，并且只在人确认后通过同一 verify-config 写入口写入 repos[slot].setup；跳过不写、已有 setup 不覆盖、探测不到时明说不编造。不得通过任何其他工具询问初始化范围、需求来源或需求访谈，也不得自行选择范围或自行编写需求来源/PRD/design。Action \"recon\" 执行选定的范围 3 侦察：读取现有仓库和文档，写入一份唯一的、带日期的现状笔记，并追加范围 3 的初始化上下文记录；它不提出访谈问题，也绝不更改 PRD 或 design。Action \"status\" 报告已记录的状态。"

const INIT_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', required: true },
    outcome: { type: 'string', required: true },
    message: { type: 'string', required: true },
    workspaceRoot: { type: 'string' },
    workspaceTitle: { type: 'string' },
    range: { type: 'integer' },
    rangeLabel: { type: 'string' },
    requirementSource: { type: 'string' },
    requirementSourcePending: { type: 'boolean' },
    promptShown: { type: 'boolean' },
    autoPrompt: { type: 'boolean' },
    instruction: { type: 'string' },
    nextSkill: { type: 'string' },
    conflictMessage: { type: 'string' },
    notePath: { type: 'string' },
    recordId: { type: 'string' },
    links: { type: 'array', items: { type: 'string' } },
    generatedDocs: { type: 'array', items: { type: 'string' } },
    skippedDocs: { type: 'array', items: { type: 'string' } },
    pending: { type: 'boolean' },
    recordPath: { type: 'string' },
    askedSlots: { type: 'array', items: { type: 'string' } },
    filledSlots: { type: 'array', items: { type: 'string' } },
    skippedSlots: { type: 'array', items: { type: 'string' } },
    answeredSlots: { type: 'array', items: { type: 'string' } },
    createdAgents: { type: 'boolean' },
    verifyDiscovery: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string' },
        message: { type: 'string' },
        configPath: { type: 'string' },
        auditPath: { type: 'string' },
        written: { type: 'array', items: { type: 'string' } },
        slots: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              slot: { type: 'string' },
              status: { type: 'string' },
              command: { type: 'string' },
              message: { type: 'string' },
              relatedTests: { type: 'array', items: { type: 'string' } },
              candidates: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    command: { type: 'string' },
                    source: { type: 'string' },
                    origin: { type: 'string' },
                    tests: { type: 'boolean' },
                  },
                },
              },
            },
          },
        },
      },
    },
    setupDiscovery: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string' },
        message: { type: 'string' },
        configPath: { type: 'string' },
        auditPath: { type: 'string' },
        written: { type: 'array', items: { type: 'string' } },
        slots: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              slot: { type: 'string' },
              status: { type: 'string' },
              setup: { type: 'string' },
              message: { type: 'string' },
              candidates: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    command: { type: 'string' },
                    source: { type: 'string' },
                    origin: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
} as const

/** Loose mirror of the verifyDiscovery output schema (all fields optional). */
type InitToolVerifyDiscovery = {
  status?: string
  message?: string
  configPath?: string
  auditPath?: string
  written?: string[]
  slots?: Array<{
    slot?: string
    status?: string
    command?: string
    message?: string
    relatedTests?: string[]
    candidates?: Array<{ command?: string; source?: string; origin?: string; tests?: boolean }>
  }>
}

/** Loose mirror of the setupDiscovery output schema (all fields optional). */
type InitToolSetupDiscovery = {
  status?: string
  message?: string
  configPath?: string
  auditPath?: string
  written?: string[]
  slots?: Array<{
    slot?: string
    status?: string
    setup?: string
    message?: string
    candidates?: Array<{ command?: string; source?: string; origin?: string }>
  }>
}

type InitToolResult = {
  action: string
  outcome: string
  message: string
  workspaceRoot?: string
  workspaceTitle?: string
  range?: number
  rangeLabel?: string
  requirementSource?: string
  requirementSourcePending?: boolean
  promptShown?: boolean
  autoPrompt?: boolean
  instruction?: string
  nextSkill?: string
  conflictMessage?: string
  notePath?: string
  recordId?: string
  links?: string[]
  generatedDocs?: string[]
  skippedDocs?: string[]
  pending?: boolean
  recordPath?: string
  askedSlots?: string[]
  filledSlots?: string[]
  skippedSlots?: string[]
  answeredSlots?: string[]
  createdAgents?: boolean
  verifyDiscovery?: InitToolVerifyDiscovery
  setupDiscovery?: InitToolSetupDiscovery
}

function render(result: InitToolResult): string {
  return result.instruction === undefined
    ? result.message
    : `${result.message}\n\n${result.instruction}`
}

/**
 * Register the initialization tool and hide it from Worker Sessions.
 * @param ctx - real DSH Host context.
 * @param operations - shared initialization operations.
 */
export function registerInitTools(ctx: Context, operations: InitOperations): void {
  registerHostTool(ctx, defineTool({
    name: INIT_TOOL_NAME,
    description: localizeHostText(ctx, 'Resolve the Superagent Workbench initialization range for the bound Workspace. '
      + 'Call with action "prepare" to continue workspace initialization: it asks the user the fixed range question '
      + '(and the fixed optional requirement source question for range 2) only when no range is selected, and returns '
      + 'the fixed instruction to follow the workspace-init skill. Call with action "execute" to run the selected '
      + 'range: for range 1 the tool owns the fixed five-question interview plus the probed start-command '
      + 'confirmation, fills only fillable AGENTS.md slots, and appends the initialization context record. For range '
      + '2 it runs the same fixed interview and AGENTS.md completion, then drafts docs/prd.md and docs/design.md only '
      + 'when they are missing (existing files are never overwritten and are reported skipped), writes the recorded '
      + 'requirement source or 待补 into the missing drafts and the range-2 initialization context record, marks '
      + 'unknown items 待补, and asks no extra requirements questions. During range 1 and 2 execution the tool also probes every WORKSPACE.md repository slot for verification-command candidates read from package.json scripts, Makefile, CI configuration, and README, asks the human to confirm one command for each slot that is not already configured, and writes .scratch/verify-config.json through the shared verify-config entry only after that confirmation. It never overwrites an existing slot, reports plainly when nothing is detected, and does not let the model author the command or the file. After that verification-command probe it also reads each repository local .mise.toml, uv.lock, pyproject.toml, package.json packageManager, and repository-local dev documentation for environment setup-convention candidates, asks the human through a fixed ask_user_question card for every slot that has no setup yet, and writes repos[slot].setup through the same verify-config entry only after that confirmation; a skip writes nothing, an existing setup is never overwritten, and it reports plainly instead of inventing a command when nothing is detected. Do not ask the initialization range, requirement source, '
      + 'or requirements interview through any other tool and do '
      + 'not choose a range yourself or write the source/PRD/design yourself. Action "recon" executes the selected range-3 '
      + 'reconnaissance: it reads existing repos and docs, writes a unique dated current-state note, and appends the '
      + 'range-3 initialization context record; it asks no interview questions and never changes PRD or design. '
      + 'Action "status" reports the recorded state.', INIT_TOOL_DESCRIPTION_ZH),
    parameters: {
      action: {
        type: 'string',
        enum: ['prepare', 'execute', 'status', 'recon'],
        required: true,
        description: localizeHostText(ctx, 'prepare resolves or asks the fixed range and returns the initialization instruction; execute runs the selected range (ranges 1 and 2 run the fixed interview; range 2 also drafts missing PRD/design); recon executes the selected range-3 reconnaissance; status reports the recorded state.', "prepare 解析或询问固定范围并返回初始化指令；execute 执行选定范围（范围 1 和 2 执行固定访谈；范围 2 还会起草缺失的 PRD/design）；recon 执行选定的范围 3 侦察；status 报告已记录的状态。"),
      },
    },
    output: {
      schema: INIT_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: render(value) }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('superagent_init requires a calling Agent.')
      if (args.action === 'prepare') {
        const result = await operations.prepareFromAgent({ agent: exec.agent, signal: exec.signal })
        return {
          action: 'prepare',
          outcome: result.outcome,
          message: result.message,
          workspaceRoot: result.workspace.root,
          workspaceTitle: result.workspace.title,
          ...(result.range === undefined ? {} : { range: result.range }),
          ...(result.rangeLabel === undefined ? {} : { rangeLabel: result.rangeLabel }),
          ...(result.requirementSource === undefined ? {} : { requirementSource: result.requirementSource }),
          ...(result.requirementSourcePending === undefined
            ? {}
            : { requirementSourcePending: result.requirementSourcePending }),
          promptShown: result.init.promptShown,
          autoPrompt: result.init.autoPrompt,
          ...(result.instruction === undefined ? {} : { instruction: result.instruction }),
          ...(result.nextSkill === undefined ? {} : { nextSkill: result.nextSkill }),
          ...(result.init.conflict === undefined ? {} : { conflictMessage: result.init.conflict.message }),
        }
      }
      if (args.action === 'status') {
        const result = await operations.status({ agent: exec.agent, signal: exec.signal })
        if (!result.found || result.workspace === undefined || result.init === undefined) {
          throw new Error('superagent_init status requires the acting Session to be the bound Domain Lead of a Workspace.')
        }
        const init = result.init
        const parts: string[] = []
        if (init.range === undefined) {
          parts.push(`No initialization range is selected for ${result.workspace.title}.`)
        } else {
          parts.push(`Initialization range ${init.range} (${init.rangeLabel ?? ''}) is recorded for ${result.workspace.title}.`)
          if (init.range === 2) {
            parts.push(`Requirement source: ${init.requirementSource ?? '待补'}.`)
          }
        }
        if (init.selection !== undefined
          && (init.selection.range !== init.range
            || (init.selection.range === 2
              && (init.selection.requirementSource ?? '') !== (init.requirementSource ?? '')))) {
          parts.push(
            `Latest user selection: range ${init.selection.range} `
            + `(${initRangeDefinition(init.selection.range).label})`
            + (init.selection.range === 2
              ? `, requirement source: ${init.selection.requirementSource ?? '待补'}.`
              : '.'),
          )
        }
        if (init.conflict !== undefined) parts.push(init.conflict.message)
        return {
          action: 'status',
          outcome: 'inspected',
          message: parts.join(' '),
          workspaceRoot: result.workspace.root,
          workspaceTitle: result.workspace.title,
          ...(init.range === undefined ? {} : { range: init.range }),
          ...(init.rangeLabel === undefined ? {} : { rangeLabel: init.rangeLabel }),
          ...(init.requirementSource === undefined ? {} : { requirementSource: init.requirementSource }),
          promptShown: init.promptShown,
          autoPrompt: init.autoPrompt,
          ...(init.conflict === undefined ? {} : { conflictMessage: init.conflict.message }),
        }
      }
      if (args.action === 'execute') {
        const result = await operations.executeFromAgent({ agent: exec.agent, signal: exec.signal })
        return {
          action: 'execute',
          outcome: result.outcome,
          message: result.message,
          workspaceRoot: result.workspace.root,
          workspaceTitle: result.workspace.title,
          ...(result.range === undefined ? {} : { range: result.range }),
          ...(result.rangeLabel === undefined ? {} : { rangeLabel: result.rangeLabel }),
          promptShown: result.init.promptShown,
          autoPrompt: result.init.autoPrompt,
          ...(result.recordId === undefined ? {} : { recordId: result.recordId }),
          ...(result.recordPath === undefined ? {} : { recordPath: result.recordPath }),
          ...(result.requirementSource === undefined ? {} : { requirementSource: result.requirementSource }),
          ...(result.requirementSourcePending === undefined
            ? {}
            : { requirementSourcePending: result.requirementSourcePending }),
          ...(result.generatedDocs === undefined ? {} : { generatedDocs: result.generatedDocs }),
          ...(result.skippedDocs === undefined ? {} : { skippedDocs: result.skippedDocs }),
          ...(result.links === undefined ? {} : { links: result.links }),
          ...(result.asked === undefined ? {} : { askedSlots: result.asked }),
          ...(result.filled === undefined ? {} : { filledSlots: result.filled }),
          ...(result.skipped === undefined ? {} : { skippedSlots: result.skipped }),
          ...(result.answered === undefined ? {} : { answeredSlots: result.answered }),
          ...(result.createdAgents === undefined ? {} : { createdAgents: result.createdAgents }),
          ...(result.pending === undefined ? {} : { pending: result.pending }),
          ...(result.verifyDiscovery === undefined ? {} : { verifyDiscovery: result.verifyDiscovery }),
          ...(result.setupDiscovery === undefined ? {} : { setupDiscovery: result.setupDiscovery }),
          ...(result.init.conflict === undefined ? {} : { conflictMessage: result.init.conflict.message }),
        }
      }
      if (args.action === 'recon') {
        const result = await operations.reconFromAgent({ agent: exec.agent, signal: exec.signal })
        return {
          action: 'recon',
          outcome: result.outcome,
          message: result.message,
          workspaceRoot: result.workspace.root,
          workspaceTitle: result.workspace.title,
          range: result.range,
          rangeLabel: result.rangeLabel,
          notePath: result.notePath,
          recordId: result.recordId,
          links: result.links,
        }
      }
      throw new Error(`unsupported superagent_init action ${String(args.action)}`)
    },
  }))

  guardToolFromWorkers(ctx, {
    toolName: INIT_TOOL_NAME,
    denialReason: 'Worker (subagent-origin) Sessions cannot use superagent_init; only the bound Domain Lead can initialize a Workspace.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_INIT_FORBIDDEN' },
  })
}
