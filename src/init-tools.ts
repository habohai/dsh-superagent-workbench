/**
 * Model-facing initialization tool, kept under the `superagent_` prefix.
 *
 * The tool owns the fixed initialization questions. It has no range or source
 * parameters, so the model cannot choose a range or invent a questionnaire:
 * `prepare` resolves the persisted selection or asks the fixed plugin question,
 * and returns the fixed instruction for continuing the workspace-init skill.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { InitOperations } from './init-operations.js'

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
  ctx.tools.register(defineTool({
    name: INIT_TOOL_NAME,
    description: 'Resolve the Superagent Workbench initialization range for the bound Workspace. '
      + 'Call with action "prepare" to continue workspace initialization: it asks the user the fixed range question '
      + '(and the fixed optional requirement source question for range 2) only when no range is selected, and returns '
      + 'the fixed instruction to follow the workspace-init skill. Do not ask the initialization range or requirement '
      + 'source through any other tool and do not choose a range yourself. Action "status" reports the recorded state.',
    parameters: {
      action: {
        type: 'string',
        enum: ['prepare', 'status'],
        required: true,
        description: 'prepare resolves or asks the fixed range and returns the initialization instruction; status reports the recorded state.',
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
      throw new Error(`unsupported superagent_init action ${String(args.action)}`)
    },
  }))

  const workerMasks = new Map<string, () => void>()
  const hideFromWorker = (agent: Agent) => {
    if (agent.session.header.origin !== 'subagent') return
    if (workerMasks.has(agent.id)) return
    workerMasks.set(agent.id, agent.ctx.tools.restrict({ deny: [INIT_TOOL_NAME] }))
  }

  for (const agent of ctx.agents.list()) hideFromWorker(agent)

  ctx.on('agent/created', ({ agent }) => {
    hideFromWorker(agent)
    return undefined
  }, { global: true })

  ctx.on('agent/disposed', ({ agent }) => {
    const release = workerMasks.get(agent.id)
    if (release === undefined) return
    workerMasks.delete(agent.id)
    release()
  }, { global: true })

  ctx.effect(() => () => {
    for (const release of workerMasks.values()) release()
    workerMasks.clear()
  }, 'superagent: init tool visibility')

  ctx.tools.guard(exec => {
    if (exec.name !== INIT_TOOL_NAME) return undefined
    const agent = exec.agent
    if (agent === undefined || agent.session.header.origin !== 'subagent') return undefined
    return {
      reason: 'Worker (subagent-origin) Sessions cannot use superagent_init; only the bound main Session can initialize a Workspace.',
      info: { name: 'SuperagentError', code: 'WORKER_INIT_FORBIDDEN' },
    }
  })
}
