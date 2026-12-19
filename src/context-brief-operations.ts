/**
 * Context brief operations for the bound Workspace planning Session.
 *
 * The brief is injected once per (Session, Workspace) pair through
 * `agent.inject` with the plugin-unique `superagent-context-brief` source, and
 * the existing `agent/inbox/spliced` Session event is the durable proof. The
 * same builder serves the on-demand read-only tool without injecting.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-token-meter'
import {
  CONTEXT_BRIEF_BUDGET_TOKENS,
  CONTEXT_BRIEF_SOURCE_KIND,
  createContextBriefMessage,
  fitContextBrief,
  isContextBriefSource,
  loadContextBriefData,
} from './context-brief.js'
import type { ContextBriefFitResult } from './context-brief.js'
import { WorkspaceOperationError } from './workspace-operations.js'
import type { WorkspaceOperations, WorkspaceSummary } from './workspace-operations.js'

/** Result of building the current brief for one Workspace. */
export interface ContextBriefResult {
  workspaceRoot: string
  workspaceTitle: string
  text: string
  tokens: number
}

/** Input shared by on-demand reads and injection checks. */
export interface ContextBriefInput {
  agent: Agent
  signal?: AbortSignal
}

/** Operations exposed to the brief tool and the injection triggers. */
export interface ContextBriefOperations {
  /** Build the current brief for the bound planning Session without injecting or writing. */
  get(input: ContextBriefInput): Promise<ContextBriefResult>
  /** Inject the brief if this bound (Session, Workspace) pair has not received it yet. */
  maybeInject(input: ContextBriefInput): Promise<boolean>
}

/**
 * Create the plugin's context-brief operation surface.
 * @param ctx - real DSH Host context carrying the official token meter.
 * @param workspaces - shared Workspace operations and binding store.
 * @returns brief operations.
 */
export function createContextBriefOperations(
  ctx: Context,
  workspaces: WorkspaceOperations,
): ContextBriefOperations {
  const queues = new Map<string, Promise<void>>()

  function enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = queues.get(key) ?? Promise.resolve()
    const result = previous.then(task, task)
    const settled = result.then(() => undefined, () => undefined)
    queues.set(key, settled)
    void settled.then(() => {
      if (queues.get(key) === settled) queues.delete(key)
    })
    return result
  }

  function measureFor(workspaceRoot: string): (text: string) => number {
    return (text: string) => ctx.tokenMeter.estimateMessage(
      createContextBriefMessage(text, workspaceRoot),
    )
  }

  async function build(workspace: WorkspaceSummary): Promise<ContextBriefResult> {
    const data = await loadContextBriefData(workspace.root, workspace.title)
    const fitted: ContextBriefFitResult = fitContextBrief(data, measureFor(workspace.root))
    if (fitted.tokens > CONTEXT_BRIEF_BUDGET_TOKENS) {
      throw new Error(
        `Context brief for ${workspace.root} measured ${fitted.tokens} tokens, above the ${CONTEXT_BRIEF_BUDGET_TOKENS} budget.`,
      )
    }
    return {
      workspaceRoot: workspace.root,
      workspaceTitle: workspace.title,
      text: fitted.text,
      tokens: fitted.tokens,
    }
  }

  async function alreadyInjected(agent: Agent, workspaceRoot: string): Promise<boolean> {
    const events = await agent.session.readEvents()
    return events.some(event => (
      event.type === 'agent/inbox/spliced'
      && event.data.inserted.some(message => (
        isContextBriefSource(message.source)
        && message.source.workspaceRoot === workspaceRoot
      ))
    ))
  }

  return {
    async get(input) {
      input.signal?.throwIfAborted()
      const { workspace } = await workspaces.requireBoundMain({ agent: input.agent, signal: input.signal })
      input.signal?.throwIfAborted()
      return await build(workspace)
    },

    async maybeInject(input) {
      const agent = input.agent
      if (agent.session.header.origin === 'subagent') return false
      return await enqueue(agent.id, async () => {
        input.signal?.throwIfAborted()
        if (ctx.agents.get(agent.id) !== agent) return false
        let workspace: WorkspaceSummary
        try {
          workspace = (await workspaces.requireBoundMain({ agent, signal: input.signal })).workspace
        } catch (error) {
          if (error instanceof WorkspaceOperationError) return false
          ctx.logger.warn('superagent: context brief binding check failed: %o', error)
          return false
        }
        if (await alreadyInjected(agent, workspace.root)) return false
        let result: ContextBriefResult
        try {
          result = await build(workspace)
        } catch (error) {
          ctx.logger.warn('superagent: context brief build failed for %s: %o', workspace.root, error)
          return false
        }
        const message = createContextBriefMessage(result.text, workspace.root)
        agent.inject(message)
        return true
      }).catch((error: unknown) => {
        if (error instanceof WorkspaceOperationError) return false
        ctx.logger.warn('superagent: context brief injection failed: %o', error)
        return false
      })
    },
  }
}

/**
 * Wire brief injection to Session activation and Workspace entry.
 * @param ctx - real DSH Host context.
 * @param operations - context brief operations.
 */
export function registerContextBriefInjection(ctx: Context, operations: ContextBriefOperations): void {
  const schedule = (agent: Agent): void => {
    void operations.maybeInject({ agent })
  }

  // Bound planning Sessions that are already alive when the plugin activates.
  for (const agent of ctx.agents.list()) schedule(agent)

  ctx.on('agent/created', async ({ agent }) => {
    await operations.maybeInject({ agent })
    return undefined
  }, { global: true })

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'workspace-root/change') return
    const agent = ctx.agents.get(session.id)
    if (agent !== undefined) schedule(agent)
  }, { global: true })
}
