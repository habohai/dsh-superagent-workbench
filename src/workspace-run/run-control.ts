/**
 * Run-loop control checks: which stop a checkpoint observes, and whether the
 * caller is the loop owner or an ancestor on its creation chain (the same
 * authority the Host applies to subagent interruption).
 *
 * Responsibility: pure stop/ownership decisions over the in-process
 * `ActiveRunControl`; no durable state is read or written here.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ActiveRunControl, StopState } from './contracts.js'

export function stopStateAtCheckpoint(
  control: ActiveRunControl,
  signal: AbortSignal | undefined,
): StopState | undefined {
  if (control.stopMode === 'hard') {
    return {
      reason: 'hard-stop',
      message: 'A human requested a hard stop: running Worker activations were cancelled and their running Tasks '
        + 'are blocked with the task-branch commits and scene preserved; no new Task will be dispatched. '
        + 'Start a new run to continue from the preserved scene.',
    }
  }
  if (control.stopMode === 'soft') {
    return {
      reason: 'soft-stop',
      message: 'A human requested a soft stop: no new Task will be dispatched and the running Workers are allowed '
        + 'to finish before the run ends.',
    }
  }
  if (signal?.aborted === true) {
    return {
      reason: 'aborted',
      message: 'The run was aborted by its caller signal: no new Task will be dispatched and the running Workers '
        + 'are allowed to finish before the run ends.',
    }
  }
  return undefined
}

/**
 * Whether the caller may control this run: the Session that owns the loop,
 * or an agent on its creation-ancestor chain. Walking the durable parent
 * chain is the same authority the Host applies to subagent interruption.
 */
export function isOwnerOrAncestor(ctx: Context, control: ActiveRunControl, caller: Agent): boolean {
  const callerId = String(caller.id)
  const seen = new Set<string>()
  let cursor: string | undefined = control.ownerSessionId
  while (cursor !== undefined && !seen.has(cursor)) {
    seen.add(cursor)
    if (cursor === callerId) return true
    const current = ctx.agents.get(SessionId(cursor))
    const parent = current?.session.header.parentSession
    cursor = parent === undefined ? undefined : String(parent)
  }
  return false
}
