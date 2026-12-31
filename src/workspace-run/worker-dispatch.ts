/**
 * Worker dispatch and Task Packet execution.
 *
 * Responsibility: validating the Task Packet, submitting the worktree queue
 * request and continuing it after a wake, dispatching the real Worker,
 * handling settled dispatch results, the single pre-authorized repair retry,
 * and applying worktree-queue terminal results to the run state.
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import { randomUUID } from 'node:crypto'
import { isIntegrationQueueTerminal } from '../integration-queue.js'
import type { IntegrationQueueRequest } from '../integration-queue.js'
import { orchestratorScopes } from '../orchestrator.js'
import { integrationQueueFailure } from '../task-integration-operations.js'
import type { TaskView } from '../task-operations.js'
import type { WorkerDispatchResult } from '../worker-operations.js'
import type { WorkspaceRunPendingRequest } from '../workspace-run.js'
import type { SettledDispatch, StopState, WorkspaceRunTaskPlan } from './contracts.js'
import {
  applyRepair,
  errorText,
  packetInput,
  recordContext,
  repairHasEffect,
  signalOption,
  workerReportCount,
} from './plan.js'
import type { RunStateHelpers, WorkspaceRunExecution } from './run-state.js'

/**
 * The run stop state for a Worker cancelled by the wall-clock watchdog, or
 * undefined for every other dispatch result. The Ticket is already `blocked`
 * (with the elapsed time, last progress and `worker-timeout` summary); the run
 * stops with the same readable reason and never retries the same Worker.
 * @param taskId - the Task whose Worker timed out.
 * @param result - the settled dispatch result.
 * @returns the `worker-timeout` stop state, or undefined.
 */
export function workerTimeoutStop(taskId: string, result: WorkerDispatchResult): StopState | undefined {
  if (result.watchdog?.reason !== 'worker-timeout') return undefined
  return { reason: 'worker-timeout', taskId, message: result.message }
}

/**
 * Build the Worker-dispatch helpers for one run execution.
 * @param run - shared per-invocation run state.
 * @param helpers - bound state mutation helpers.
 */
export function createWorkerDispatch(run: WorkspaceRunExecution, helpers: RunStateHelpers) {
  const { ctx, taskPackets, workers, tasks, integration, context } = run.rt
  const {
    agent,
    feature,
    input,
    runControl,
    warnings,
    capacityWaits,
    attempts,
    plans,
    settled,
    inFlight,
    dispatchedTaskIds,
    pendingOps,
    integrationDue,
  } = run
  const { updateRunTask, recordTaskResult, syncCapacityWaitReason } = helpers

  /**
   * Why a Task must not be (or no longer be) dispatched: it was cancelled
   * (`dropped`) or a cancellation cascade blocked it because its prerequisite
   * was dropped. Both are terminal for this run's scheduling: the Ticket is
   * never dispatched again and the run must keep dispatching other Tickets.
   */
  type DispatchInvalidation = 'dropped' | 'prerequisite-dropped'

  /** Read the Ticket's current state; a read failure alone never invalidates. */
  const readCurrentTask = async (taskId: string): Promise<TaskView | undefined> => {
    try {
      return (await tasks.read({
        agent,
        feature,
        task: taskId,
        ...signalOption(input.signal),
      })).task
    } catch {
      return undefined
    }
  }

  /** The invalidation marker of one current Ticket view, when it has one. */
  const invalidationOf = (task: TaskView | undefined): DispatchInvalidation | undefined => {
    if (task === undefined) return undefined
    if (task.execution === 'dropped') return 'dropped'
    if (task.execution === 'blocked' && task.blockedCause === 'prerequisite-dropped') {
      return 'prerequisite-dropped'
    }
    return undefined
  }

  /**
   * Check one Task right before a dispatch and warn/skip when the Ticket was
   * cancelled while its request was queued. The queued worktree/integration
   * request is not cancelled (Host-side work), but no Worker is dispatched for
   * a Ticket that can no longer run.
   * @param taskId - the Task about to be dispatched.
   * @returns true when the dispatch must be skipped.
   */
  const skipInvalidatedDispatch = async (taskId: string): Promise<boolean> => {
    const current = await readCurrentTask(taskId)
    const invalidation = invalidationOf(current)
    if (current === undefined || invalidation === undefined) return false
    const message = `Task ${taskId} was cancelled (${invalidation}) while its dispatch was queued; `
      + 'no Worker is dispatched for it and its worktree and task branch are preserved.'
    if (!warnings.includes(message)) warnings.push(message)
    try {
      await updateRunTask(taskId, { execution: current.execution, lastOutcome: 'cancelled' })
    } catch (error) {
      ctx.logger.warn('superagent: recording the cancelled dispatch of Task %s failed: %o', taskId, error)
    }
    return true
  }

  /** The single Worker dispatch after its worktree exists and the packet validates. */
  const dispatchWorker = async (
    taskId: string,
    plan: WorkspaceRunTaskPlan,
    signal: AbortSignal | undefined,
  ): Promise<WorkerDispatchResult> => {
    if (await skipInvalidatedDispatch(taskId)) {
      throw new Error(`Task ${taskId} was cancelled before its Worker dispatch; no Worker was started.`)
    }
    const packet = packetInput(agent, feature, taskId, plan, signal)
    let reservedWorker: string | undefined
    // One abort controller per Task: a single-ticket cancel aborts exactly this
    // dispatch without stopping the run's other Workers.
    const taskStop = new AbortController()
    runControl.taskStops?.set(taskId, taskStop)
    const hardStop = AbortSignal.any([runControl.hardStop.signal, taskStop.signal])
    try {
      await taskPackets.validate(packet)
      // The caller abort signal is a soft run.stop: the loop above stops
      // dispatching, but a Worker that is already running is left alone
      // to finish. Only an explicit hard run.stop cancels its activation.
      const { signal: _callerSignal, ...dispatchPacket } = packet
      return await workers.dispatch({
        ...dispatchPacket,
        hardStop,
        onCapacityWait: (wait) => {
          const message = `Task ${taskId} is queued behind the global Worker cap: ${wait.reason}`
          if (!warnings.includes(message)) warnings.push(message)
          capacityWaits.set(taskId, wait.reason)
          void syncCapacityWaitReason().catch((error) => {
            ctx.logger.warn('superagent: persisting the global Worker wait reason failed: %o', error)
          })
        },
        onWorkerReserved: async (workerId) => {
          reservedWorker = workerId
          runControl.runningWorkers.add(workerId)
          runControl.taskWorkers?.set(taskId, workerId)
          await updateRunTask(taskId, {
            attempts: attempts.get(taskId) ?? 1,
            lastWorker: workerId,
            execution: 'running',
          })
          if (capacityWaits.delete(taskId)) {
            try {
              await syncCapacityWaitReason()
            } catch (error) {
              ctx.logger.warn('superagent: clearing the global Worker wait reason failed: %o', error)
            }
          }
        },
      })
    } finally {
      runControl.taskStops?.delete(taskId)
      runControl.taskWorkers?.delete(taskId)
      if (reservedWorker !== undefined) runControl.runningWorkers.delete(reservedWorker)
      if (capacityWaits.delete(taskId)) {
        try {
          await syncCapacityWaitReason()
        } catch (error) {
          ctx.logger.warn('superagent: clearing the global Worker wait reason failed: %o', error)
        }
      }
    }
  }

  const handleDispatchResult = async (
    taskId: string,
    result: WorkerDispatchResult,
    allowRetry: boolean,
    plan: WorkspaceRunTaskPlan,
  ): Promise<void> => {
    const attempt = attempts.get(taskId) ?? 1
    const timedOut = result.watchdog?.reason === 'worker-timeout'
    await updateRunTask(taskId, {
      attempts: attempt,
      lastWorker: result.worker,
      lastOutcome: timedOut ? 'worker-timeout' : result.outcome,
      execution: result.execution,
    })
    const read = await tasks.read({
      agent,
      feature,
      task: taskId,
      ...signalOption(input.signal),
    })
    // A Ticket cancelled while its Worker was running (or a dependent whose
    // prerequisite was dropped) must not be integrated or retried: the Worker
    // was hard-stopped, the scene is preserved, and the rest of the run keeps
    // going. The Ticket state, not the (possibly stale) dispatch result, wins.
    const invalidation = invalidationOf(read.task)
    if (invalidation !== undefined) {
      const message = `Task ${taskId} was cancelled (${invalidation}) while its Worker was running; `
        + 'the Worker was hard-stopped and the worktree, task branch and scene are preserved. '
        + 'The run continues with the other Tickets.'
      if (!warnings.includes(message)) warnings.push(message)
      recordTaskResult({
        taskId,
        execution: read.task.execution,
        outcome: 'cancelled',
        attempts: attempt,
        retried: attempt > 1,
        worker: result.worker,
        ...(result.reportStatus === undefined ? {} : { workerReportStatus: result.reportStatus }),
        message,
      })
      await updateRunTask(taskId, { execution: read.task.execution, lastOutcome: 'cancelled' })
      return
    }
    if (result.outcome === 'done' || result.execution === 'review') {
      // The Ticket is in `review` now. The loop's integration scheduler
      // enqueues the request on the Workspace serial queue without
      // blocking this loop, and may keep dispatching other ready work.
      integrationDue.add(taskId)
      return
    }

    const timeoutStop = workerTimeoutStop(taskId, result)
    if (timeoutStop !== undefined) {
      // The watchdog already cancelled the Worker and recorded the Ticket
      // `blocked` (elapsed time, last progress, `worker-timeout`). The run stops
      // with the same readable reason and never re-dispatches this Worker: this
      // branch returns before the one pre-authorized repair retry below.
      const message = result.message
      run.stop = run.stop ?? timeoutStop
      if (!warnings.includes(message)) warnings.push(message)
      const contextRecordId = await recordContext(context,
        agent,
        feature,
        taskId,
        read.task.file,
        plan.repos.map(resource => resource.repo),
        `Automatic run record for Task ${taskId}: Worker ${result.worker} was cancelled by the worker.timeoutMs watchdog; the Task is blocked and the run stops. ${message}`,
        result.report?.unresolved ?? [],
        [read.task.file, `worker-session:${result.worker}`],
        warnings,
      )
      recordTaskResult({
        taskId,
        execution: result.execution,
        outcome: 'worker-timeout',
        attempts: attempt,
        retried: attempt > 1,
        worker: result.worker,
        workerReportStatus: result.reportStatus,
        ...(contextRecordId === undefined ? {} : { contextRecordId }),
        message,
      })
      await updateRunTask(taskId, { execution: result.execution, lastOutcome: 'worker-timeout' })
      return
    }

    const reports = workerReportCount(read.task)
    const canRepair = repairHasEffect(plan)
    if (allowRetry && run.stop === undefined && reports <= 1 && canRepair) {
      const retryPlan = applyRepair(plan)
      // Enqueue the retry's worktree instead of awaiting the queue: the
      // retry continues through the same suspend/resume path.
      await beginDispatch(taskId, retryPlan, true, {
        execution: result.execution,
        outcome: result.outcome,
        worker: result.worker,
        reportStatus: result.reportStatus,
      })
      return
    }

    const repairDetail = attempt > 1
      ? 'after the one pre-authorized bounded repair retry'
      : canRepair
        ? 'without another automatic re-dispatch (retry bound or run already stopping)'
        : 'with no pre-authorized bounded repair'
    // A non-done execution is a person's row for this Ticket, not a run-wide
    // stop: the loop keeps dispatching Tickets that do not depend on it, and
    // its dependents are `waiting` on the ticket graph. The run stops only when
    // the loop finds no progressable work left, and reports every unfinished
    // Ticket then (single-ticket reporting keeps the legacy reason/message).
    const message = `Task ${taskId} ended ${result.execution} ${repairDetail}; the scene is preserved for follow-up.`
    const contextRecordId = await recordContext(context,
      agent,
      feature,
      taskId,
      read.task.file,
      plan.repos.map(resource => resource.repo),
      `Automatic run record for Task ${taskId}: stopped at execution ${result.execution}. ${message}`,
      result.report?.unresolved ?? [],
      [read.task.file, `worker-session:${result.worker}`],
      warnings,
    )
    recordTaskResult({
      taskId,
      execution: result.execution,
      outcome: result.outcome,
      attempts: attempt,
      retried: attempt > 1,
      worker: result.worker,
      workerReportStatus: result.reportStatus,
      ...(contextRecordId === undefined ? {} : { contextRecordId }),
      message,
    })
    await updateRunTask(taskId, { execution: result.execution, lastOutcome: result.outcome })
  }

  /**
   * The run already validated its Workspace root from its grant. When the
   * caller's own binding disappears mid-dispatch (scope gone and no durable
   * grant left), this short-lived internal principal still lets the ghost-row
   * correction read and settle the Ticket. It is keyed by a random Session id,
   * never reaches a model, and is released in `finally`.
   */
  const withRunPrincipal = async <T>(work: (principal: Agent) => Promise<T>): Promise<T> => {
    const sessionId = `superagent-run-recovery:${randomUUID()}`
    orchestratorScopes.register({
      sessionId,
      workspace: run.root,
      feature: run.feature,
      grantId: run.runGrantId,
      authorizedBy: '',
      name: sessionId,
      plan: [],
      startedAt: new Date().toISOString(),
      started: true,
    })
    try {
      return await work({ id: sessionId, session: { header: { id: sessionId } } } as unknown as Agent)
    } finally {
      orchestratorScopes.release(sessionId)
    }
  }

  /**
   * A dispatch failure can arrive after the Worker reservation already moved
   * the Ticket to `running` (the activation, the Report write or the
   * reservation observer failed). Nothing else would ever settle that ghost
   * row: it holds a ready-frontier slot and never reaches need_you. Move
   * exactly `running` to `blocked`, preserving the scene, and report the
   * execution the run should record. The correction deliberately runs without
   * the caller abort signal: a stop must not preserve a ghost running row.
   */
  const blockTaskLeftRunning = async (
    taskId: string,
    known?: TaskView,
  ): Promise<{ task: TaskView | undefined; execution: string }> => {
    let task = known
    if (task === undefined) {
      try {
        task = (await tasks.read({ agent, feature, task: taskId })).task
      } catch {
        try {
          task = (await withRunPrincipal(principal => tasks.read({ agent: principal, feature, task: taskId }))).task
        } catch {
          task = undefined
        }
      }
    }
    if (task === undefined) return { task, execution: 'pending' }
    if (task.execution !== 'running') return { task, execution: task.execution }
    try {
      const blocked = await tasks.setExecution({ agent, feature, task: taskId, state: 'blocked' })
      warnings.push(
        `Task ${taskId} was still running when its dispatch failed; it is now blocked with its scene preserved `
          + 'and enters need_you.',
      )
      return { task: blocked.task, execution: blocked.task.execution ?? 'blocked' }
    } catch (error) {
      try {
        const blocked = await withRunPrincipal(principal => tasks.setExecution({
          agent: principal,
          feature,
          task: taskId,
          state: 'blocked',
        }))
        warnings.push(
          `Task ${taskId} was still running when its dispatch failed; it is now blocked with its scene preserved `
            + 'and enters need_you.',
        )
        return { task: blocked.task, execution: blocked.task.execution ?? 'blocked' }
      } catch (fallbackError) {
        warnings.push(
          `Task ${taskId} was still running when its dispatch failed and could not be moved to blocked: `
            + `${errorText(error)}; the internal recovery also failed: ${errorText(fallbackError)}`,
        )
        return { task, execution: task.execution }
      }
    }
  }

  /** Record the failure of the one pre-authorized bounded repair retry. */
  const recordRepairDispatchFailure = async (
    taskId: string,
    error: unknown,
    retryResult: NonNullable<WorkspaceRunPendingRequest['retryResult']>,
    plan: WorkspaceRunTaskPlan | undefined,
  ): Promise<void> => {
    const message = `Bounded repair retry for Task ${taskId} could not be dispatched without new authorization: ${errorText(error)}`
    run.stop = run.stop ?? { reason: 'repair-failed', taskId, message }
    const ghost = await blockTaskLeftRunning(taskId)
    // A Ticket that could not even be read keeps the retry result's state;
    // a readable Ticket reports the state the correction actually left.
    const execution = ghost.task === undefined ? retryResult.execution : ghost.execution
    const file = ghost.task?.file
    const contextRecordId = await recordContext(context,
      agent,
      feature,
      taskId,
      file,
      (plan?.repos ?? []).map(resource => resource.repo),
      `Automatic run record for Task ${taskId}: the pre-authorized bounded repair could not be applied. ${message}`,
      [message],
      file === undefined
        ? []
        : [file, ...(retryResult.worker === undefined ? [] : [`worker-session:${retryResult.worker}`])],
      warnings,
    )
    recordTaskResult({
      taskId,
      execution,
      outcome: retryResult.outcome,
      attempts: attempts.get(taskId) ?? 1,
      retried: true,
      ...(retryResult.worker === undefined ? {} : { worker: retryResult.worker }),
      ...(retryResult.reportStatus === undefined ? {} : { workerReportStatus: retryResult.reportStatus }),
      ...(contextRecordId === undefined ? {} : { contextRecordId }),
      message,
    })
    await updateRunTask(taskId, {
      attempts: attempts.get(taskId) ?? 1,
      lastOutcome: 'repair-failed',
      execution,
    })
  }

  /** Dispatch one Worker (packet validation + Host dispatch) in flight. */
  const runWorker = (
    taskId: string,
    plan: WorkspaceRunTaskPlan,
    retry: boolean,
    retryResult?: WorkspaceRunPendingRequest['retryResult'],
  ): void => {
    const promise = (async () => {
      try {
        const result = await dispatchWorker(taskId, plan, input.signal)
        settled.push({ taskId, result, plan, retry, ...(retryResult === undefined ? {} : { retryResult }) })
      } catch (error) {
        settled.push({ taskId, error, plan, retry, ...(retryResult === undefined ? {} : { retryResult }) })
      }
    })()
    inFlight.set(taskId, promise)
  }

  /**
   * Apply the terminal result of one worktree queue request. A success
   * continues the dispatch (packet validation then Worker dispatch); a
   * failure becomes a dispatch error or the bounded-repair failure.
   */
  const applyWorktreeRequest = async (
    request: IntegrationQueueRequest,
    op: WorkspaceRunPendingRequest,
  ): Promise<void> => {
    const taskId = op.taskId
    if (request.status === 'done' && await skipInvalidatedDispatch(taskId)) return
    const basePlan = plans.get(taskId)
    if (request.status !== 'done') {
      const detail = request.status === 'failed'
        ? integrationQueueFailure(request).message
        : (request.result?.message ?? `the worktree request ${request.id} ended ${request.status}`)
      const error = new Error(detail)
      if (op.retry === true) {
        await recordRepairDispatchFailure(
          taskId,
          error,
          op.retryResult ?? { execution: 'pending', outcome: 'failed' },
          basePlan,
        )
      } else {
        settled.push({ taskId, error, ...(basePlan === undefined ? {} : { plan: basePlan }) })
      }
      return
    }
    if (run.stop !== undefined) {
      // A worktree request that settles after the run stopped does not start a
      // new Worker: a stop dispatches no new Task, and the created worktree,
      // task branch and scene stay preserved for the next run to reuse.
      const message = `Task ${taskId} worktree request ${request.id} finished after the run stopped `
        + `(${run.stop.reason}); no Worker is dispatched for it by this stopped run. `
        + 'The Task worktree, branch and scene are preserved.'
      if (!warnings.includes(message)) warnings.push(message)
      return
    }
    if (basePlan === undefined) {
      const message = `Task ${taskId} became ready without a Task Packet input; describe its plan and start a new explicit run.`
      run.stop = run.stop ?? { reason: 'plan-required', taskId, message }
      recordTaskResult({
        taskId,
        execution: 'pending',
        outcome: 'plan-required',
        attempts: attempts.get(taskId) ?? 1,
        retried: true,
        message,
      })
      return
    }
    runWorker(
      taskId,
      op.retry === true ? applyRepair(basePlan) : basePlan,
      op.retry === true,
      op.retryResult,
    )
  }

  /**
   * Begin one dispatch: bump the attempt, submit the worktree request to
   * the serial integration queue and return immediately. When the
   * worktree exists (maybe after a suspend/wake) the Worker dispatch
   * continues. Read-only Tasks have no worktree stage.
   */
  const beginDispatch = async (
    taskId: string,
    plan: WorkspaceRunTaskPlan,
    retry: boolean,
    retryResult?: NonNullable<WorkspaceRunPendingRequest['retryResult']>,
  ): Promise<void> => {
    if (await skipInvalidatedDispatch(taskId)) return
    attempts.set(taskId, (attempts.get(taskId) ?? 0) + 1)
    // A Task answered back to pending is dispatched again in the same run;
    // the run summary lists each dispatched Task once.
    if (!retry && !dispatchedTaskIds.includes(taskId)) dispatchedTaskIds.push(taskId)
    if (plan.readOnly === true) {
      runWorker(taskId, plan, retry, retryResult)
      return
    }
    let request: IntegrationQueueRequest
    try {
      request = await integration.enqueueCreateWorktree({
        agent,
        feature,
        task: taskId,
        repos: plan.repos.map(resource => resource.repo),
        ...signalOption(input.signal),
      })
    } catch (error) {
      if (retry) {
        await recordRepairDispatchFailure(
          taskId,
          error,
          retryResult ?? { execution: 'pending', outcome: 'failed' },
          plan,
        )
      } else {
        settled.push({ taskId, error, plan })
      }
      return
    }
    const op: WorkspaceRunPendingRequest = {
      requestId: request.id,
      purpose: 'worktree',
      taskId,
      ...(retry
        ? { retry: true, ...(retryResult === undefined ? {} : { retryResult }) }
        : {}),
    }
    if (isIntegrationQueueTerminal(request.status)) {
      await applyWorktreeRequest(request, op)
      return
    }
    pendingOps.push(op)
  }

  const handleSettled = async (item: SettledDispatch): Promise<void> => {
    const plan = item.plan ?? plans.get(item.taskId)
    // A dispatch that failed *because* the Ticket was cancelled must not stop
    // the run: the hard stop is the expected outcome, not a dispatch failure.
    const current = await readCurrentTask(item.taskId)
    const cancellation = invalidationOf(current)
    if (current !== undefined && cancellation !== undefined) {
      const message = `Task ${item.taskId} was cancelled (${cancellation}) while its dispatch was in flight; `
        + 'its Worker was hard-stopped and the worktree, task branch and scene are preserved. '
        + 'The run continues with the other Tickets.'
      if (!warnings.includes(message)) warnings.push(message)
      recordTaskResult({
        taskId: item.taskId,
        execution: current.execution,
        outcome: 'cancelled',
        attempts: attempts.get(item.taskId) ?? 1,
        retried: (attempts.get(item.taskId) ?? 1) > 1,
        ...(item.result?.worker === undefined ? {} : { worker: item.result.worker }),
        ...(item.result?.reportStatus === undefined ? {} : { workerReportStatus: item.result.reportStatus }),
        message,
      })
      await updateRunTask(item.taskId, { execution: current.execution, lastOutcome: 'cancelled' })
      return
    }
    if (item.error !== undefined || item.result === undefined) {
      if (item.retry === true) {
        await recordRepairDispatchFailure(
          item.taskId,
          item.error,
          item.retryResult ?? { execution: 'pending', outcome: 'failed' },
          plan,
        )
        return
      }
      const message = `Task ${item.taskId} could not be prepared or dispatched: ${errorText(item.error)}`
      run.stop = run.stop ?? { reason: 'dispatch-failed', taskId: item.taskId, message }
      const ghost = await blockTaskLeftRunning(item.taskId)
      recordTaskResult({
        taskId: item.taskId,
        execution: ghost.execution,
        outcome: 'dispatch-error',
        attempts: attempts.get(item.taskId) ?? 1,
        retried: (attempts.get(item.taskId) ?? 1) > 1,
        message,
      })
      await updateRunTask(item.taskId, {
        attempts: attempts.get(item.taskId) ?? 1,
        lastOutcome: 'dispatch-error',
        execution: ghost.execution,
      })
      return
    }
    if (plan === undefined) {
      const message = `Task ${item.taskId} became ready without a Task Packet input; describe its plan and start a new explicit run.`
      run.stop = run.stop ?? { reason: 'plan-required', taskId: item.taskId, message }
      recordTaskResult({
        taskId: item.taskId,
        execution: item.result.execution,
        outcome: item.result.outcome,
        attempts: attempts.get(item.taskId) ?? 1,
        retried: (attempts.get(item.taskId) ?? 1) > 1,
        worker: item.result.worker,
        workerReportStatus: item.result.reportStatus,
        message,
      })
      return
    }
    try {
      await handleDispatchResult(
        item.taskId,
        item.result,
        item.retry === true ? false : run.stop === undefined,
        plan,
      )
    } catch (error) {
      const message = `Task ${item.taskId} outcome handling failed: ${errorText(error)}`
      run.stop = run.stop ?? { reason: 'run-failed', taskId: item.taskId, message }
      recordTaskResult({
        taskId: item.taskId,
        execution: item.result.execution,
        outcome: 'handling-error',
        attempts: attempts.get(item.taskId) ?? 1,
        retried: (attempts.get(item.taskId) ?? 1) > 1,
        worker: item.result.worker,
        workerReportStatus: item.result.reportStatus,
        message,
      })
    }
  }

  return {
    dispatchWorker,
    handleDispatchResult,
    recordRepairDispatchFailure,
    runWorker,
    applyWorktreeRequest,
    beginDispatch,
    handleSettled,
  }
}
