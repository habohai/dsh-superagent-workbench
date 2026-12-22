/**
 * Run-loop control checks: which stop a checkpoint observes, whether the
 * caller is the loop owner or an ancestor on its creation chain (the same
 * authority the Host applies to subagent interruption), and the in-process
 * registry that lets a single-ticket cancel hard-stop one running dependent.
 *
 * Responsibility: pure stop/ownership decisions over the in-process
 * `ActiveRunControl` plus the registry lookup; no durable state is read or
 * written here.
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

/* ------------------------------------------------------------------------- *
 * In-process registry of live run controls
 * ------------------------------------------------------------------------- */

/**
 * One live run control per `(workspace, feature)`.
 *
 * `activeRuns` itself lives inside the run domain; the Task domain only needs
 * this lookup so a single-ticket cancel can hard-stop one running dependent
 * without stopping the run. The key is a JSON tuple to avoid an import cycle
 * with the run store's own key helper.
 */
const liveRunControls = new Map<string, ActiveRunControl>()

function liveRunControlKey(workspace: string, feature: string): string {
  return JSON.stringify([workspace, feature])
}

/**
 * Register a run control while its loop is live. Idempotent for the same
 * instance; a newer control of the same key replaces an older stale one.
 * @param control - the active run's control block.
 */
export function registerLiveRunControl(control: ActiveRunControl): void {
  liveRunControls.set(liveRunControlKey(control.workspace, control.feature), control)
}

/**
 * Unregister a run control in the run's `finally`. Only removes the entry when
 * it is still the same instance, so a newer run's control is never deleted by
 * an older loop shutting down.
 * @param control - the run control being released.
 */
export function unregisterLiveRunControl(control: ActiveRunControl): void {
  const key = liveRunControlKey(control.workspace, control.feature)
  if (liveRunControls.get(key) === control) liveRunControls.delete(key)
}

/**
 * The live run control of one Workspace feature, when a run is in flight.
 * @param workspace - absolute Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @returns the control block, or undefined when no run is active.
 */
export function liveRunControl(workspace: string, feature: string): ActiveRunControl | undefined {
  return liveRunControls.get(liveRunControlKey(workspace, feature))
}

/** Result of one single-Task hard-stop request. */
export interface TaskHardStopOutcome {
  /** Whether a live run of that Workspace feature was found. */
  activeRun: boolean
  /** Whether a running Worker activation was asked to stop. */
  hardStopped: boolean
  /** Worker Session id, when the run already published the reservation. */
  worker?: string
  /** A readable interrupt failure; the signal abort still happened. */
  error?: string
}

/**
 * Hard-stop one Task's running Worker inside a live run, leaving the run and
 * every other Worker alone.
 *
 * The per-Task abort controller cancels an activation that is still being
 * published (the same signal the explicit hard stop uses); the explicit
 * `ctx.subagents.interrupt(kind: ancestor)` additionally cancels an activation
 * already running. The Domain Lead invokes the cancel, but it is the run's
 * owning Session (the orchestrator, the Worker's direct parent) that holds the
 * live ancestor authority the Host checks — so the Host issues the interrupt
 * with the owner's identity, never with a caller that is off the Worker's
 * creation chain. The Task worktree and task branch are deliberately untouched.
 * @param ctx - real Host context carrying the agent and subagent services.
 * @param input - Workspace root, feature and Task id.
 * @returns what the live run stopped, or that no run was active.
 */
export function requestTaskHardStop(
  ctx: Context,
  input: { workspace: string; feature: string; taskId: string },
): TaskHardStopOutcome {
  const control = liveRunControl(input.workspace, input.feature)
  if (control === undefined) return { activeRun: false, hardStopped: false }
  const controller = control.taskStops.get(input.taskId)
  let hardStopped = false
  if (controller !== undefined && !controller.signal.aborted) {
    controller.abort()
    hardStopped = true
  }
  const worker = control.taskWorkers.get(input.taskId)
  let error: string | undefined
  if (worker !== undefined) {
    hardStopped = true
    // The run owner is the Worker's direct parent; the calling Domain Lead may
    // be off that Session's creation chain, so never pass it as the actor.
    const owner = ctx.agents.get(SessionId(control.ownerSessionId))
    if (owner !== undefined) {
      try {
        // Exact live ancestor authority: the Host refuses a caller that is not
        // on the Worker's creation chain.
        ctx.subagents.interrupt(SessionId(worker), { kind: 'ancestor', agent: owner })
      } catch (caught) {
        error = caught instanceof Error ? caught.message : String(caught)
      }
    }
  }
  return {
    activeRun: true,
    hardStopped,
    ...(worker === undefined ? {} : { worker }),
    ...(error === undefined ? {} : { error }),
  }
}
