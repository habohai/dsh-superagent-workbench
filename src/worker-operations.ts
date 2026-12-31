/**
 * Worker dispatch operations.
 *
 * A dispatch validates a Task Packet through T11's exported operation, marks
 * the Task `running` with a pre-minted Worker Session id, launches a fresh
 * `spawn` subagent at the Task Packet cwd with only the Task Packet markdown
 * as its initial input, then captures and validates the structured Report.
 * Valid Reports append under `## Executions` and move the Task to the mapped
 * execution state (`done` Report -> `review`); invalid or failed Reports are
 * recorded as failures without faking success. Worktrees and branches are
 * never cleaned here.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import type { ContentBlock, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import { randomUUID } from 'node:crypto'
import type { ExecutionState, ReportStatus } from './task-tickets.js'
import type { TaskOperations, TaskQueryInput } from './task-operations.js'
import type {
  TaskPacketInput,
  TaskPacketModelRoute,
  TaskPacketOperations,
  TaskPacketResult,
} from './task-packet-operations.js'
import type { WorkerPolicyRegistry } from './worker-policy.js'
import type { GlobalWorkerCapacity, WorkerCapacityWait } from './worker-capacity.js'
import { parseWorkerReportOutput } from './worker-report.js'
import type { WorkerReport } from './worker-report.js'
import { executionStateForReportStatus } from './task-stage.js'
export { executionStateForReportStatus } from './task-stage.js'
import { workerActivationLabel, workerSessionName } from './subagent-labels.js'
import { workbenchSubagentAgentPreset } from './orchestrator.js'
import { DEFAULT_WORKER_TIMEOUT_MS } from './config.js'

/** Outcome of one Worker dispatch attempt. */
export type WorkerDispatchOutcome =
  | 'done'
  | 'blocked'
  | 'needs-decision'
  | 'failed'
  | 'invalid-report'
  | 'launch-failed'

/** Wall-clock watchdog result recorded when `worker.timeoutMs` cancels one dispatch. */
export interface WorkerDispatchWatchdog {
  /** Stable reason shared by the Ticket execution summary and the run stop. */
  reason: 'worker-timeout'
  /** Effective wall-clock limit, `worker.timeoutMs`. */
  timeoutMs: number
  /** Milliseconds from Worker activation to the watchdog firing. */
  elapsedMs: number
  /** Last progress observed in the Worker Session before the deadline. */
  lastProgress: string
  /** ISO time of that last progress (or of the activation when none was seen). */
  lastProgressAt: string
}

/** Result of one Worker dispatch and ticket update. */
export interface WorkerDispatchResult {
  workspace: string
  feature: string
  taskId: string
  readOnly: boolean
  cwd: string
  /** Pre-minted Worker Session id; the ticket Worker field while running. */
  worker: string
  outcome: WorkerDispatchOutcome
  /** Report status recorded in the ticket (valid Report status or failed). */
  reportStatus: ReportStatus
  /** Validated Report, present only when the Worker produced a valid one. */
  report?: WorkerReport
  /** Final ticket execution state. */
  execution: ExecutionState
  /** Execution entry number recorded under `## Executions`. */
  executionNumber: number
  message: string
  /**
   * Present when the wall-clock watchdog cancelled this dispatch. The Ticket is
   * `blocked`; a run turns this into a `worker-timeout` stop and never retries
   * the same Worker. The tool-facing `outcome` stays `blocked` so its public
   * result schema is unchanged.
   */
  watchdog?: WorkerDispatchWatchdog
}

/** Worker dispatch input with an optional reservation observer for run handoff. */
export interface WorkerDispatchInput extends TaskPacketInput {
  /**
   * Best-effort observer called after the Task ticket is reserved as running
   * and before the Worker is launched. Orchestration may persist the Worker
   * Session id from here so a Host restart can recover without a duplicate.
   */
  onWorkerReserved?: (workerId: string) => void | Promise<void>
  /**
   * Set when the owning run requests a hard stop. Its abort is the deliberate
   * cancellation cause: an aborted Worker records its Task `blocked` (never
   * `failed`) and preserves the worktree, task-branch commits and scene. The
   * run reaches the Worker through the owning Session's ancestor authority;
   * this signal lets a dispatch that has not published yet observe the stop.
   */
  hardStop?: AbortSignal
  /**
   * Called when this dispatch has to queue because the Host-wide
   * `worker.globalMaxConcurrent` cap is reached. The wait is a queue, not an
   * error: the dispatch proceeds as soon as a slot frees.
   */
  onCapacityWait?: (wait: WorkerCapacityWait) => void | Promise<void>
}

/** Operations exposed through the Worker tool and reusable by later tickets. */
export interface WorkerOperations {
  dispatch(input: WorkerDispatchInput): Promise<WorkerDispatchResult>
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Read this plugin's validated `worker.timeoutMs` from the Context that owns it.
 *
 * `createWorkerOperations` receives the plugin Context, whose fiber carries the
 * effective Config; using it avoids threading another settings field through
 * the registration layers. A Context without a readable Config returns
 * `undefined` so the schema default applies.
 * @param ctx - Host context that owns the Worker operations.
 * @returns the configured limit in milliseconds, or undefined.
 */
function configuredWorkerTimeoutMs(ctx: Context): number | undefined {
  try {
    const config = (ctx as { fiber?: { effectiveConfig?: unknown } }).fiber?.effectiveConfig
    if (config === null || typeof config !== 'object') return undefined
    const worker = (config as { worker?: unknown }).worker
    if (worker === null || typeof worker !== 'object') return undefined
    const timeoutMs = (worker as { timeoutMs?: unknown }).timeoutMs
    return typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs >= 0
      ? timeoutMs
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Describe one Worker Session event as the readable last progress/stage.
 * @param event - Session event observed in the Worker Session.
 * @returns a short one-line stage description.
 */
function describeWorkerProgress(event: { type: string; data?: unknown }): string {
  const data = (event.data ?? {}) as Record<string, unknown>
  const turn = typeof data.turn === 'number' ? data.turn : undefined
  const step = typeof data.step === 'number' ? data.step : undefined
  const where = turn === undefined || step === undefined ? '' : ` (turn ${turn}, step ${step})`
  switch (event.type) {
    case 'turn/start': return `turn ${String(turn)} started`
    case 'turn/end': return `turn ${String(turn)} ended (${String(data.reason)})`
    case 'step/start': return `step ${String(step)} of turn ${String(turn)} started`
    case 'step/end': return `step ${String(step)} of turn ${String(turn)} ended`
    case 'assistant/message': return `assistant message committed${where}`
    case 'assistant/attempt': return `assistant attempt${where}`
    case 'tool/call': return `tool call ${String(data.name)}${where}`
    case 'tool/result': return `tool result${where}`
    case 'user/message': return `user message${where}`
    default: return `${event.type}${where}`
  }
}

/**
 * Read the last Worker Session progress committed at or before `deadline`.
 *
 * Read only at the moment the watchdog fires, so a long Worker wait costs no
 * live listener. A missing Session or a failed read degrades to a readable
 * fallback instead of failing the timeout record.
 * @param ctx - Host context carrying the Agent registry.
 * @param workerId - Worker Session id reserved for this dispatch.
 * @param deadline - Watchdog firing time (Unix epoch ms).
 * @returns the readable last progress and its ISO time.
 */
async function lastWorkerProgress(
  ctx: Context,
  workerId: string,
  deadline: number,
): Promise<{ stage: string; at: string }> {
  try {
    const worker = ctx.agents.get(SessionId(workerId))
    if (worker !== undefined) {
      const events = await worker.session.readEvents()
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index]
        if (event !== undefined && event.time <= deadline) {
          return { stage: describeWorkerProgress(event), at: new Date(event.time).toISOString() }
        }
      }
    }
  } catch {
    // Fall through to the readable fallback below.
  }
  return {
    stage: 'Worker activation published; no Worker session event observed before the deadline',
    at: new Date(deadline).toISOString(),
  }
}

function modelOptions(route: TaskPacketModelRoute | undefined): AgentOptions | undefined {
  if (route === undefined) return undefined
  return {
    provider: route.provider,
    model: route.model,
    ...(route.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: route.reasoningEffort as ReasoningEffortId }),
  }
}

function failureReason(result: {
  stopReason?: string
  diagnostic?: string
  output?: readonly ContentBlock[]
}): { report?: WorkerReport; reason?: string } {
  if (result.stopReason !== 'completed') {
    const diagnostic = result.diagnostic === undefined || result.diagnostic === ''
      ? ''
      : `: ${result.diagnostic}`
    return { reason: `Worker stopped with reason ${String(result.stopReason)}${diagnostic}.` }
  }
  const validation = parseWorkerReportOutput(result.output ?? [])
  if (!validation.ok) return { reason: validation.reason ?? 'the structured Report is invalid' }
  return { report: validation.report }
}

/**
 * Create the Worker dispatch operation surface.
 * @param ctx - real Host context carrying the official subagent service.
 * @param deps - shared Task, Task Packet, and Worker policy operations.
 * @returns Worker dispatch operations for the bound Domain Lead.
 */
export function createWorkerOperations(
  ctx: Context,
  deps: {
    tasks: TaskOperations
    taskPackets: TaskPacketOperations
    policies: WorkerPolicyRegistry
    /**
     * Host-wide cap shared by every Worker dispatch. Omitted means no global
     * cap (tests that construct WorkerOperations directly).
     */
    capacity?: GlobalWorkerCapacity
    /**
     * Wall-clock Worker timeout override, in milliseconds. Omitted means the
     * plugin Config's `worker.timeoutMs` read from this Context's fiber. `0`
     * disables the watchdog.
     */
    workerTimeoutMs?: number
  },
): WorkerOperations {
  const { tasks, taskPackets, policies } = deps

  async function recordReport(
    agent: Agent,
    packet: TaskPacketResult,
    workerId: string,
    values: {
      status: ReportStatus
      summary?: string
      reference?: string
      artifacts?: string[]
      verification?: string[]
      unresolved?: string[]
      continuation?: string
      needs?: WorkerReport['needs']
    },
    state: ExecutionState,
  ): Promise<{ execution: ExecutionState; executionNumber: number }> {
    const query: TaskQueryInput = { agent, feature: packet.feature }
    const appended = await tasks.appendReport({
      ...query,
      task: packet.taskId,
      status: values.status,
      worker: workerId,
      ...(values.summary === undefined ? {} : { summary: values.summary }),
      ...(values.reference === undefined ? {} : { reference: values.reference }),
      ...(values.artifacts === undefined ? {} : { artifacts: values.artifacts }),
      ...(values.verification === undefined ? {} : { verification: values.verification }),
      ...(values.unresolved === undefined ? {} : { unresolved: values.unresolved }),
      ...(values.continuation === undefined ? {} : { continuation: values.continuation }),
      ...(values.needs === undefined ? {} : { needs: values.needs }),
    })
    const mutated = await tasks.setExecution({
      ...query,
      task: packet.taskId,
      state,
    })
    return {
      execution: mutated.task.execution as ExecutionState,
      executionNumber: appended.execution ?? appended.task.executionEntries.length,
    }
  }

  return {
    async dispatch(input) {
      input.signal?.throwIfAborted()
      const agent = input.agent
      const packet = await taskPackets.validate(input)
      const workerId = String(SessionId(randomUUID()))
      const hardStop = input.hardStop
      const hardStopped = (): boolean => hardStop?.aborted === true
      // Wall-clock watchdog for this dispatch; `0` keeps the pre-watchdog wait.
      const workerTimeoutMs = deps.workerTimeoutMs ?? configuredWorkerTimeoutMs(ctx) ?? DEFAULT_WORKER_TIMEOUT_MS

      /**
       * Record a Worker cancelled by a hard stop. The Task moves
       * running -> blocked with the existing scene preserved; it never
       * records `failed`.
       */
      const recordHardStop = async (): Promise<WorkerDispatchResult> => {
        policies.discardWorker(workerId)
        const recorded = await recordReport(
          agent,
          packet,
          workerId,
          {
            status: 'blocked',
            summary: `Hard stop cancelled Worker ${workerId}; Task ${packet.taskId} is blocked with its worktree, task-branch commits and scene preserved.`,
            reference: `worker-session:${workerId}`,
            artifacts: [],
            verification: [],
            unresolved: ['The Worker was cancelled by a hard stop before it could report; continue from the preserved scene in a later run.'],
            continuation: `Scene preserved by the hard stop at ${new Date().toISOString()}; the Task is blocked and can continue on a later run.`,
            needs: ['blocked'],
          },
          'blocked',
        )
        return {
          workspace: packet.workspace,
          feature: packet.feature,
          taskId: packet.taskId,
          readOnly: packet.readOnly,
          cwd: packet.cwd,
          worker: workerId,
          outcome: 'blocked',
          reportStatus: 'blocked',
          execution: recorded.execution,
          executionNumber: recorded.executionNumber,
          message: `Worker ${workerId} was cancelled by a hard stop; Task ${packet.taskId} execution is blocked and the worktree, task-branch commits and scene are preserved (no failed state was recorded).`,
        }
      }

      // Wait for a Host-wide Worker slot first: over worker.globalMaxConcurrent
      // the dispatch queues (never fails) and reports a readable wait reason.
      const capacity = deps.capacity
      const slot = capacity === undefined
        ? undefined
        : await capacity.acquire({
            ...(input.onCapacityWait === undefined
              ? {}
              : {
                  onQueued: (wait: WorkerCapacityWait) => {
                    try {
                      const observed = input.onCapacityWait?.(wait)
                      void Promise.resolve(observed).catch((error: unknown) => {
                        ctx.logger.warn('superagent: recording a global Worker wait reason failed: %o', error)
                      })
                    } catch (error) {
                      ctx.logger.warn('superagent: recording a global Worker wait reason failed: %o', error)
                    }
                  },
                }),
          })
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined
      try {
        // Reserve the active Worker before launch so a second dispatch for the
        // same Task is rejected by T09's transition rules.
        await tasks.setExecution({
          agent,
          feature: packet.feature,
          task: packet.taskId,
          state: 'running',
          worker: workerId,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })

        policies.registerRootWorker(workerId, {
          allowedTools: new Set(packet.packet.permissions.tools),
          allowedSkills: new Set(packet.packet.permissions.skills),
        })

        if (input.onWorkerReserved !== undefined) {
          try {
            await input.onWorkerReserved(workerId)
          } catch (error) {
            ctx.logger.warn('superagent: Worker reservation observer failed: %o', error)
          }
        }

        if (hardStopped()) return await recordHardStop()

        const baseSignal = input.signal ?? new AbortController().signal
        // A hard stop or the watchdog also cancels an activation that is still
        // being published.
        const watchdogStop = new AbortController()
        const signal = AbortSignal.any(
          hardStop === undefined ? [baseSignal, watchdogStop.signal] : [baseSignal, hardStop, watchdogStop.signal],
        )
        let watchdogStartedAt = Date.now()
        let timeoutFiredAt: number | undefined
        let interruptFailure: string | undefined

        /**
         * Record a Worker cancelled by the wall-clock watchdog: the Ticket moves
         * to blocked with the elapsed time, the last observed progress and the
         * readable `worker-timeout` reason. It never records `failed`.
         */
        const recordTimeout = async (): Promise<WorkerDispatchResult> => {
          policies.discardWorker(workerId)
          const firedAt = timeoutFiredAt ?? Date.now()
          const elapsedMs = Math.max(0, firedAt - watchdogStartedAt)
          const progress = await lastWorkerProgress(ctx, workerId, firedAt)
          const summary = `Worker ${workerId} timed out after ${elapsedMs}ms without a Report `
            + `(worker.timeoutMs=${workerTimeoutMs}); reason: worker-timeout; last progress: ${progress.stage} at ${progress.at}.`
            + (interruptFailure === undefined ? '' : ` The live Worker interrupt failed: ${interruptFailure}.`)
            + ` Task ${packet.taskId} is blocked with its worktree, task-branch commits and scene preserved; `
            + 'the run stops and no Worker is re-dispatched automatically.'
          const recorded = await recordReport(
            agent,
            packet,
            workerId,
            {
              status: 'blocked',
              summary,
              reference: `worker-session:${workerId}`,
              artifacts: [],
              verification: [],
              unresolved: [`Worker ${workerId} was cancelled by the worker.timeoutMs watchdog; the Task is blocked until a person decides how to continue.`],
              continuation: `Scene preserved when the watchdog cancelled Worker ${workerId} at ${new Date(firedAt).toISOString()}; `
                + `last progress: ${progress.stage} at ${progress.at}. Continue in a later explicit run, not by automatic re-dispatch.`,
              needs: ['blocked'],
            },
            'blocked',
          )
          return {
            workspace: packet.workspace,
            feature: packet.feature,
            taskId: packet.taskId,
            readOnly: packet.readOnly,
            cwd: packet.cwd,
            worker: workerId,
            outcome: 'blocked',
            reportStatus: 'blocked',
            execution: recorded.execution,
            executionNumber: recorded.executionNumber,
            message: summary,
            watchdog: {
              reason: 'worker-timeout',
              timeoutMs: workerTimeoutMs,
              elapsedMs,
              lastProgress: progress.stage,
              lastProgressAt: progress.at,
            },
          }
        }
        let activation
        const agentPreset = workbenchSubagentAgentPreset(ctx)
        try {
          activation = await ctx.subagents.startActivation({
            provider: 'spawn',
            label: workerActivationLabel(ctx, packet.taskId),
            name: workerSessionName(packet.taskId, workerId),
            childId: SessionId(workerId),
            parent: agent,
            signal,
            cwd: packet.cwd,
            prompt: [{ type: 'text', text: packet.markdown }] as ContentBlock[],
            delivery: 'caller',
            ...(agentPreset === undefined ? {} : { agentPreset }),
            ...(packet.packet.permissions.modelRoute === undefined
              ? {}
              : { agentOptions: modelOptions(packet.packet.permissions.modelRoute) }),
          })
        } catch (error) {
          policies.discardWorker(workerId)
          if (hardStopped()) return await recordHardStop()
          const reason = errorText(error)
          const recorded = await recordReport(
            agent,
            packet,
            workerId,
            {
              status: 'failed',
              summary: `Worker launch failed: ${reason}`,
              artifacts: [],
              verification: [],
              unresolved: [],
              continuation: `Worker ${workerId} was not started: ${reason}`,
            },
            'failed',
          )
          return {
            workspace: packet.workspace,
            feature: packet.feature,
            taskId: packet.taskId,
            readOnly: packet.readOnly,
            cwd: packet.cwd,
            worker: workerId,
            outcome: 'launch-failed',
            reportStatus: 'failed',
            execution: recorded.execution,
            executionNumber: recorded.executionNumber,
            message: `Worker ${workerId} could not be launched: ${reason}. Task ${packet.taskId} execution is failed and the worktrees/branch are preserved.`,
          }
        }

        // The wall-clock count starts at publication. Queueing behind the
        // global capacity cap is a Host queue, not Worker execution.
        watchdogStartedAt = Date.now()
        let wakeTimeout: (() => void) | undefined
        const timeoutReached = new Promise<'worker-timeout'>((resolve) => {
          wakeTimeout = () => resolve('worker-timeout')
        })
        if (workerTimeoutMs > 0) {
          timeoutTimer = setTimeout(() => {
            if (timeoutFiredAt !== undefined) return
            timeoutFiredAt = Date.now()
            // Abort a still-publishing activation through its start signal and
            // interrupt the live Worker activation through the caller's exact
            // ancestor authority (the same authority a hard stop uses).
            watchdogStop.abort()
            try {
              ctx.subagents.interrupt(SessionId(workerId), { kind: 'ancestor', agent })
            } catch (error) {
              interruptFailure = errorText(error)
              ctx.logger.warn('superagent: interrupting the timed-out Worker %s failed: %o', workerId, error)
            }
            wakeTimeout?.()
          }, workerTimeoutMs)
          timeoutTimer.unref?.()
        }
        let result
        try {
          result = workerTimeoutMs > 0
            ? await Promise.race([activation.result, timeoutReached])
            : await activation.result
        } catch (error) {
          if (timeoutFiredAt !== undefined) {
            if (hardStopped()) return await recordHardStop()
            return await recordTimeout()
          }
          if (hardStopped()) return await recordHardStop()
          const reason = errorText(error)
          const recorded = await recordReport(
            agent,
            packet,
            workerId,
            {
              status: 'failed',
              summary: `Worker result failed: ${reason}`,
              reference: `worker-session:${workerId}`,
              artifacts: [],
              verification: [],
              unresolved: [],
              continuation: `Worker ${workerId} ended without a valid Report: ${reason}`,
            },
            'failed',
          )
          return {
            workspace: packet.workspace,
            feature: packet.feature,
            taskId: packet.taskId,
            readOnly: packet.readOnly,
            cwd: packet.cwd,
            worker: workerId,
            outcome: 'invalid-report',
            reportStatus: 'failed',
            execution: recorded.execution,
            executionNumber: recorded.executionNumber,
            message: `Worker ${workerId} ended without a valid Report (${reason}). Task ${packet.taskId} execution is failed and the worktrees/branch are preserved.`,
          }
        } finally {
          if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
        }

        if (result === 'worker-timeout') {
          if (hardStopped()) return await recordHardStop()
          return await recordTimeout()
        }
        if (hardStopped() && result.stopReason !== 'completed') return await recordHardStop()

        const outcome = failureReason(result)
        if (outcome.report !== undefined) {
          const validated = outcome.report
          const nextState = executionStateForReportStatus(validated.status)
          const recorded = await recordReport(
            agent,
            packet,
            workerId,
            {
              status: validated.status,
              reference: `worker-session:${workerId}`,
              artifacts: validated.artifacts,
              verification: validated.verification,
              unresolved: validated.unresolved,
              continuation: validated.continuation,
              ...(validated.needs === undefined ? {} : { needs: validated.needs }),
            },
            nextState,
          )
          return {
            workspace: packet.workspace,
            feature: packet.feature,
            taskId: packet.taskId,
            readOnly: packet.readOnly,
            cwd: packet.cwd,
            worker: workerId,
            outcome: validated.status,
            reportStatus: validated.status,
            report: validated,
            execution: recorded.execution,
            executionNumber: recorded.executionNumber,
            message: `Worker ${workerId} returned a valid ${validated.status} Report; Task ${packet.taskId} execution is ${recorded.execution} (Report execution ${recorded.executionNumber} recorded).`,
          }
        }

        const reason = outcome.reason ?? 'the structured Report is invalid'
        const recorded = await recordReport(
          agent,
          packet,
          workerId,
          {
            status: 'failed',
            summary: `Invalid structured Report: ${reason}`,
            reference: `worker-session:${workerId}`,
            artifacts: [],
            verification: [],
            unresolved: [],
            continuation: `Worker ${workerId} ended without a valid Report: ${reason}`,
          },
          'failed',
        )
        return {
          workspace: packet.workspace,
          feature: packet.feature,
          taskId: packet.taskId,
          readOnly: packet.readOnly,
          cwd: packet.cwd,
          worker: workerId,
          outcome: 'invalid-report',
          reportStatus: 'failed',
          execution: recorded.execution,
          executionNumber: recorded.executionNumber,
          message: `Worker ${workerId} did not return a valid Report (${reason}). Task ${packet.taskId} execution is failed and the worktrees/branch are preserved; no success was recorded.`,
        }
      } finally {
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
        slot?.release()
      }
    },
  }
}
