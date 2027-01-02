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
export const INIT_TOOL_DESCRIPTION_ZH = "解析并执行已绑定 Workspace 的 Superagent 工作台初始化范围。prepare 仅在尚未选择范围时询问固定的范围问题（范围 2 还问固定的可选需求来源问题），并返回 workspace-init skill 的固定指令。execute 执行选定范围：范围 1 / 2 运行固定访谈并只补全可填充的 AGENTS.md 槽位；范围 2 仅在缺失时起草 docs/prd.md 与 docs/design.md（已有文件绝不覆盖），把已记录的需求来源或 待补 写入缺失草稿与范围 2 上下文记录，并标记未知项 待补。执行范围 1 / 2 时还探测每个 WORKSPACE.md 仓库槽位的验证命令与环境搭建候选，只在人确认后写入 .scratch/verify-config.json，绝不覆盖已有槽位。recon 执行范围 3：写一份唯一带日期的现状笔记并追加范围 3 上下文记录，不问访谈问题，也绝不改 PRD 或 design。status 报告已记录状态。不得通过其它工具询问初始化问题，也不得自行选择范围、需求来源、PRD 或 design。"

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
    description: localizeHostText(ctx, "Resolve and execute the Superagent Workbench initialization range for the bound Workspace. prepare asks the fixed range question (and, for range 2, the fixed optional requirement-source question) only when no range is selected, and returns the instruction for the workspace-init skill. execute runs the selected range: ranges 1 and 2 run the fixed interview and fill only fillable AGENTS.md slots; range 2 also drafts missing docs/prd.md and docs/design.md (never overwriting existing files) and writes the recorded requirement source or a pending marker, marking unknown items pending. During ranges 1 and 2 it probes verification-command and environment-setup candidates for each WORKSPACE.md repository slot and writes .scratch/verify-config.json only after the human confirms each slot; existing slots are never overwritten. recon writes one unique dated current-state note and appends the range-3 context record without changing PRD or design. status reports the recorded state. Do not ask initialization questions through other tools or choose the range, requirement source, PRD or design yourself.", INIT_TOOL_DESCRIPTION_ZH),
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
