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
import { registerHostTool } from './host-i18n.js'
import { initRangeDefinition } from './init-contract.js'
import type { InitOperations } from './init-operations.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const INIT_TOOL_NAME = 'superagent_init'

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
  },
} as const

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
    description: 'Resolve the Superagent Workbench initialization range for the bound Workspace. '
      + 'Call with action "prepare" to continue workspace initialization: it asks the user the fixed range question '
      + '(and the fixed optional requirement source question for range 2) only when no range is selected, and returns '
      + 'the fixed instruction to follow the workspace-init skill. Call with action "execute" to run the selected '
      + 'range: for range 1 the tool owns the fixed five-question interview plus the probed start-command '
      + 'confirmation, fills only fillable AGENTS.md slots, and appends the initialization context record. For range '
      + '2 it runs the same fixed interview and AGENTS.md completion, then drafts docs/prd.md and docs/design.md only '
      + 'when they are missing (existing files are never overwritten and are reported skipped), writes the recorded '
      + 'requirement source or 待补 into the missing drafts and the range-2 initialization context record, marks '
      + 'unknown items 待补, and asks no extra questions. Do not ask the initialization range, requirement source, '
      + 'or requirements interview through any other tool and do '
      + 'not choose a range yourself or write the source/PRD/design yourself. Action "recon" executes the selected range-3 '
      + 'reconnaissance: it reads existing repos and docs, writes a unique dated current-state note, and appends the '
      + 'range-3 initialization context record; it asks no interview questions and never changes PRD or design. '
      + 'Action "status" reports the recorded state.',
    parameters: {
      action: {
        type: 'string',
        enum: ['prepare', 'execute', 'status', 'recon'],
        required: true,
        description: 'prepare resolves or asks the fixed range and returns the initialization instruction; execute runs the selected range (ranges 1 and 2 run the fixed interview; range 2 also drafts missing PRD/design); recon executes the selected range-3 reconnaissance; status reports the recorded state.',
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
          throw new Error('superagent_init status requires the acting Session to be the bound main Session of a Workspace.')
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
    denialReason: 'Worker (subagent-origin) Sessions cannot use superagent_init; only the bound main Session can initialize a Workspace.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_INIT_FORBIDDEN' },
  })
}
