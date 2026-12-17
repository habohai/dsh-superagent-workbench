/**
 * The shared Worker hiding pattern for plugin tools: subagent-origin Sessions
 * never see the tool in their tool list, pre-existing Workers are masked when
 * the plugin activates, and a monotonic guard denies direct calls by name.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { orchestratorScopes } from './orchestrator.js'

/** Per-tool facts used for the Worker mask and denial. */
export interface WorkerToolVisibility {
  toolName: string
  denialReason: string
  denialInfo: { name: string; code: string }
}

/**
 * Hide one plugin tool from every Worker (subagent-origin) Session for the
 * plugin's lifetime and deny direct Worker calls.
 * @param ctx - real DSH Host context.
 * @param options - tool name and denial details.
 */
export function guardToolFromWorkers(ctx: Context, options: WorkerToolVisibility): void {
  const workerMasks = new Map<string, () => void>()
  const hideFromWorker = (agent: Agent): void => {
    if (agent.session.header.origin !== 'subagent') return
    // A live run orchestrator is a subagent-origin Session by construction,
    // but it is not a Worker: its own role-aware whitelist (worker-policy)
    // decides which plugin tools it may see and call.
    if (orchestratorScopes.has(String(agent.id))) return
    if (workerMasks.has(agent.id)) return
    workerMasks.set(agent.id, agent.ctx.tools.restrict({ deny: [options.toolName] }))
  }

  // Hide the tool from Workers that were already alive when the plugin
  // activated, as well as every Worker created afterwards.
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
  }, `superagent: ${options.toolName} visibility`)

  ctx.tools.guard(exec => {
    if (exec.name !== options.toolName) return undefined
    const agent = exec.agent
    if (agent === undefined || agent.session.header.origin !== 'subagent') return undefined
    if (orchestratorScopes.has(String(agent.id))) return undefined
    return {
      reason: options.denialReason,
      info: options.denialInfo,
    }
  })
}
