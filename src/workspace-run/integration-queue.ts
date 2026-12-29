/**
 * Integration-queue consumption and result application for one run.
 *
 * Responsibility: submitting review integration requests, reaping terminal
 * worktree/integrate/verify/closeout requests, applying their results to the
 * Task and run progress (including automatic Context records), scheduling
 * verification retries and closeout verification, and the waiting-integration
 * suspend/resume summary.
 */

import type { VerificationConfig, VerificationTiming } from '../config.js'
import { isIntegrationQueueTerminal } from '../integration-queue.js'
import type { IntegrationQueueRequest } from '../integration-queue.js'
import {
  DEFAULT_SCHEDULING_WAKE_INTERVAL_MS,
  createSchedulingWakeTicker,
} from '../scheduling-wake.js'
import type { SchedulingWakeClock } from '../scheduling-wake.js'
import { integratedTaskRepos, integrationQueueFailure, isVerificationBlockedTask } from '../task-integration-operations.js'
import type { TaskIntegrationResult, TaskVerificationResult } from '../task-integration-operations.js'
import type { TaskView } from '../task-operations.js'
import type { WorkspaceRunPendingRequest } from '../workspace-run.js'
import { resolveWorkspaceVerifyConfig } from '../workspace-verify-config.js'
import type { StopState, WorkspaceRunResult } from './contracts.js'
import { appendRunProgressActivity, errorText, recordContext, signalOption } from './plan.js'
import type { RunStateHelpers, WorkspaceRunExecution } from './run-state.js'
import type { createWorkerDispatch } from './worker-dispatch.js'

/** Worker-dispatch helpers used by the queue consumer (worktree completion). */
type WorkerDispatch = ReturnType<typeof createWorkerDispatch>

/**
 * The reviewed Task the run loop may integrate in this round.
 *
 * After a `run.stop` no NEW integration starts, but the reviewed result of a
 * Worker that was allowed to finish is still integrated once (a soft stop lets
 * its running Worker finish, as the synchronous loop did). That
 * `integrationDue` entitlement is ONE-SHOT: it is consumed by the submission
 * it authorises. A request that ends `failed` sets `run.stop`; the consumed
 * entitlement then cannot bypass that stop and requeue the same review ticket
 * in a tight loop. If the ticket goes back to `pending` (for example a
 * superseded integration) and is dispatched again, the next Worker finish adds
 * a fresh entitlement.
 *
 * @param tasks - the readiness view of the feature's Tasks.
 * @param state - the run loop's stop, entitlement and in-flight bookkeeping.
 * @returns the Task to submit to `enqueueIntegration`, or undefined.
 */
export function takeReviewedIntegration(
  tasks: readonly TaskView[],
  state: {
    stop: StopState | undefined
    integrationDue: Set<string>
    inFlight: { has(taskId: string): boolean }
    pendingOps: readonly Pick<WorkspaceRunPendingRequest, 'purpose' | 'taskId'>[]
  },
): TaskView | undefined {
  const reviewed = tasks.find(task => task.execution === 'review'
    && !state.inFlight.has(task.id)
    && !state.pendingOps.some(op => op.purpose === 'integrate' && op.taskId === task.id)
    && (state.stop === undefined || state.integrationDue.has(task.id)))
  if (reviewed === undefined) return undefined
  // The submission this call authorises spends the entitlement.
  state.integrationDue.delete(reviewed.id)
  return reviewed
}

/**
 * Whether one pending op is a worktree request no queue consumer has claimed
 * yet: the persisted request is still `queued` and its `attempts` is 0.
 *
 * A stopped or timed-out run must not keep waiting for such a request. The
 * request itself stays in the queue (nothing is cancelled, deleted or rolled
 * back); the stopped run simply stops treating it as integration work it has
 * to wait for, finalizes, and lets the queue consumer finish the work later.
 * A claimed worktree request (`attempts > 0`) and every integrate / verify /
 * closeout request are NOT matched: those keep the existing waiting semantics.
 *
 * @param op - the run's pending op.
 * @param request - the persisted queue request, when it still exists.
 * @returns true for an unclaimed worktree request.
 */
export function isUnclaimedWorktreeRequest(
  op: Pick<WorkspaceRunPendingRequest, 'purpose'>,
  request: Pick<IntegrationQueueRequest, 'status' | 'attempts'> | undefined,
): boolean {
  return op.purpose === 'worktree'
    && request !== undefined
    && request.status === 'queued'
    && request.attempts === 0
}

/**
 * Optional scheduling-wake seams of the blocked wait.
 *
 * `pollWake` re-reads the derived graph for a ticket finalised while the run
 * waits on integration/verification and returns true when it absorbed work.
 * `clock` drives the poll cadence (unit tests pass a fake clock); production
 * uses the configured `run.heartbeatIntervalMs` and the real timer.
 */
export interface SchedulingWaitOptions {
  pollWake?: () => Promise<boolean>
  clock?: SchedulingWakeClock
}

/**
 * Build the integration-queue helpers for one run execution.
 * @param run - shared per-invocation run state.
 * @param helpers - bound state mutation helpers.
 * @param dispatch - Worker-dispatch helpers.
 */
export function createIntegrationQueue(
  run: WorkspaceRunExecution,
  helpers: RunStateHelpers,
  dispatch: WorkerDispatch,
) {
  const rt = run.rt
  const { store, tasks, integration, context, verifyTiming } = rt
  const { applyWorktreeRequest } = dispatch
  const {
    agent,
    feature,
    input,
    key,
    root,
    runControl,
    runGrantId,
    invocationSeq,
    maxConcurrent,
    warnings,
    attempts,
    taskResults,
    dispatchedTaskIds,
    completedTaskIds,
    stoppedTaskIds,
    contextRecordIds,
    closeoutRepos,
    pendingOps,
    integrationDue,
    verificationTaskIds,
    closeoutVerifiedRepos,
    inFlight,
    progress,
  } = run
  const { persistProgress, updateRunTask, recordTaskResult } = helpers

  /**
   * The plugin profile's timing is only the fallback for a Workspace with no
   * `.scratch/verify-config.json`; the resolver itself owns the
   * Workspace-file-wins rule shared with the verification entry.
   */
  const profileVerify: VerificationConfig = { timing: verifyTiming, repos: {} }

  /**
   * Resolve this Workspace's verification timing through the same resolver the
   * verification gate uses. Every scheduling decision (collecting closeout
   * repositories after an integration and scheduling the closeout pass) reads
   * it, so the Workspace file's timing governs the run loop too.
   *
   * A present-but-invalid file is never treated as absent: the gate reports
   * the readable invalid-config failure, and no profile timing is silently
   * substituted for closeout scheduling here.
   */
  const workspaceVerifyTiming = async (): Promise<VerificationTiming | undefined> => {
    const resolved = await resolveWorkspaceVerifyConfig({ workspace: root, profile: profileVerify })
    return resolved.source === 'invalid' ? undefined : resolved.config.timing
  }

  /**
   * Apply the terminal result of one integration queue request to the run
   * summary. Called exactly once per request: the pending request is
   * removed before this runs, so a repeated wake or start cannot apply it
   * (and therefore cannot record/merge) a second time.
   */
  const applyIntegrationResult = async (
    request: IntegrationQueueRequest,
    task: TaskView,
  ): Promise<void> => {
    const taskId = task.id
    const integrated = request.status === 'failed'
      ? undefined
      : request.result?.payload as TaskIntegrationResult | undefined
    if (integrated === undefined) {
      const detail = request.status === 'failed'
        ? integrationQueueFailure(request).message
        : `the integration queue request ${request.id} finished without a result payload`
      const message = `Task ${taskId} integration could not run: ${detail}`
      run.stop = run.stop ?? { reason: 'integration-failed', taskId, message }
      recordTaskResult({
        taskId,
        execution: task.execution,
        outcome: 'integration-error',
        attempts: attempts.get(taskId) ?? 0,
        retried: (attempts.get(taskId) ?? 0) > 1,
        message,
      })
      return
    }
    const execution = integrated.execution
    if (integrated.outcome === 'superseded') {
      // The ticket left review while the request was in flight (an answer
      // returned it to pending). The stale integration wrote nothing to the
      // ticket; keep the run alive so the reopened pending Task is dispatched
      // again in this run.
      const message = `Task ${taskId} integration result was superseded: the Task left review while the integration was in flight, nothing was written to the ticket.`
      if (!warnings.includes(message)) warnings.push(message)
      await updateRunTask(taskId, { execution, lastOutcome: 'integration-superseded' })
      return
    }
    if (integrated.outcome === 'integrated') {
      if ((await workspaceVerifyTiming()) === 'closeout' && integrated.verification?.outcome !== 'skipped') {
        for (const repo of integrated.repos) {
          if (repo.status !== 'integrated') continue
          closeoutRepos.set(repo.repo, {
            repo: repo.repo,
            requirementPath: repo.requirementPath,
            taskId: taskId,
          })
        }
      }
      const contextRecordId = await recordContext(context,
        agent,
        feature,
        taskId,
        task.file,
        integrated.repos.map(repo => repo.repo),
        `Automatic run record for Task ${taskId}: integrated into the requirement worktrees and verified. `
          + `Integrated repositories: ${integrated.integratedRepos.length === 0 ? 'none (read-only Task)' : integrated.integratedRepos.join(', ')}.`,
        [],
        [task.file, `integration:${taskId}`],
        warnings,
      )
      recordTaskResult({
        taskId,
        execution,
        outcome: 'integrated',
        attempts: attempts.get(taskId) ?? 0,
        retried: (attempts.get(taskId) ?? 0) > 1,
        ...(integrated.cleanup?.error === undefined ? {} : { message: `Cleanup: ${integrated.cleanup.error}` }),
        ...(contextRecordId === undefined ? {} : { contextRecordId }),
        message: integrated.message,
      })
      await updateRunTask(taskId, { execution, lastOutcome: 'integrated' })
      return
    }
    const verificationFailure = integrated.verification?.outcome === 'failed'
    // A superseded verification is a concurrent-merge race, not a code
    // failure: the Task is blocked only for a verification-only re-run, so the
    // run reports its own stop reason instead of `verification-failed`.
    const verificationSuperseded = integrated.verification?.outcome === 'superseded'
    const message = verificationSuperseded
      ? `Task ${taskId} integration is blocked only for a verification-only re-run: ${integrated.message}`
      : `Task ${taskId} integration stopped and the Task is blocked: ${integrated.message}`
    run.stop = run.stop ?? {
      reason: verificationSuperseded
        ? 'verification-superseded'
        : verificationFailure ? 'verification-failed' : 'integration-blocked',
      taskId,
      message,
    }
    const contextRecordId = await recordContext(context,
      agent,
      feature,
      taskId,
      task.file,
      integrated.repos.map(repo => repo.repo),
      `Automatic run record for Task ${taskId}: integration blocked. ${integrated.message}`,
      integrated.notIntegratedRepos.map(repo => `Not integrated: ${repo}`),
      [task.file, `integration:${taskId}`],
      warnings,
    )
    recordTaskResult({
      taskId,
      execution,
      outcome: verificationSuperseded
        ? 'verification-superseded'
        : verificationFailure ? 'verification-blocked' : 'integration-blocked',
      attempts: attempts.get(taskId) ?? 0,
      retried: (attempts.get(taskId) ?? 0) > 1,
      ...(contextRecordId === undefined ? {} : { contextRecordId }),
      message,
    })
    await updateRunTask(taskId, {
      execution,
      lastOutcome: verificationSuperseded
        ? 'verification-superseded'
        : verificationFailure ? 'verification-blocked' : 'integration-blocked',
    })
  }

  /**
   * Submit one reviewed Task's integration request without waiting for
   * the Host queue consumer. A request that is already terminal (a
   * duplicate submission joined a completed integration) is applied at
   * once; a queued/running request is recorded and the loop keeps going.
   */
  const enqueueIntegration = async (task: TaskView): Promise<void> => {
    let request: IntegrationQueueRequest
    try {
      request = await integration.enqueueIntegrate({
        agent,
        feature,
        task: task.id,
        ...signalOption(input.signal),
      })
    } catch (error) {
      const message = `Task ${task.id} integration could not run: ${errorText(error)}`
      run.stop = run.stop ?? { reason: 'integration-failed', taskId: task.id, message }
      recordTaskResult({
        taskId: task.id,
        execution: task.execution,
        outcome: 'integration-error',
        attempts: attempts.get(task.id) ?? 0,
        retried: (attempts.get(task.id) ?? 0) > 1,
        message,
      })
      return
    }
    if (isIntegrationQueueTerminal(request.status)) {
      await applyIntegrationResult(request, task)
      return
    }
    pendingOps.push({ requestId: request.id, purpose: 'integrate', taskId: task.id })
  }

  const integrateReviewed = async (): Promise<boolean> => {
    const readiness = await tasks.readiness({ agent, feature, slotAvailable: true, ...signalOption(input.signal) })
    const reviewed = takeReviewedIntegration(readiness.tasks, {
      stop: run.stop,
      integrationDue,
      inFlight,
      pendingOps,
    })
    if (reviewed === undefined) return false
    await enqueueIntegration(reviewed)
    return true
  }

  /**
   * Apply one terminal verification queue request: the verification
   * re-run of a verification-blocked Task, or one repository's closeout
   * pass. It records the same outcome the old synchronous loop did.
   */
  const applyVerificationResult = async (
    request: IntegrationQueueRequest,
    op: WorkspaceRunPendingRequest,
  ): Promise<void> => {
    const taskId = op.taskId
    const closeout = op.purpose === 'closeout'
    const repo = op.repos?.[0]
    const readTask = async (): Promise<TaskView | undefined> => {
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
    let verified: TaskVerificationResult | undefined
    if (request.status !== 'failed') {
      verified = request.result?.payload as TaskVerificationResult | undefined
    }
    if (verified === undefined) {
      const detail = request.status === 'failed'
        ? integrationQueueFailure(request).message
        : `the verification queue request ${request.id} finished without a result payload`
      const message = closeout
        ? `Closeout verification for repository ${JSON.stringify(repo ?? '')} could not run: ${detail}`
        : `Post-integration verification for Task ${taskId} could not be re-run: ${detail}`
      run.stop = run.stop ?? { reason: 'verification-failed', taskId, message }
      const task = await readTask()
      recordTaskResult({
        taskId,
        execution: closeout ? 'blocked' : (task?.execution ?? 'blocked'),
        outcome: 'verification-error',
        attempts: attempts.get(taskId) ?? 0,
        retried: (attempts.get(taskId) ?? 0) > 1,
        message,
      })
      if (closeout && repo !== undefined && !closeoutVerifiedRepos.includes(repo)) {
        closeoutVerifiedRepos.push(repo)
      }
      return
    }
    if (verified.outcome === 'superseded') {
      // The requeued verification raced again (or a closeout pass did): this is
      // not a code failure, but the verdict is unusable, so the run stops with
      // its own reason and the Task stays blocked for the verification retry.
      const message = closeout
        ? `Closeout verification for repository ${JSON.stringify(repo ?? '')} is superseded, not failed: ${verified.message}`
        : `Post-integration verification for Task ${taskId} is superseded, not failed: ${verified.message}`
      run.stop = run.stop ?? { reason: 'verification-superseded', taskId, message }
      if (closeout) {
        const completedIndex = completedTaskIds.indexOf(taskId)
        if (completedIndex !== -1) completedTaskIds.splice(completedIndex, 1)
      }
      recordTaskResult({
        taskId,
        execution: verified.task.execution,
        outcome: 'verification-superseded',
        attempts: attempts.get(taskId) ?? 0,
        retried: closeout ? (attempts.get(taskId) ?? 0) > 1 : false,
        message,
      })
      await updateRunTask(taskId, {
        execution: verified.task.execution,
        lastOutcome: 'verification-superseded',
      })
      return
    }
    if (verified.outcome === 'failed') {
      const message = closeout
        ? `Closeout verification failed for repository ${JSON.stringify(repo ?? '')}: ${verified.message}`
        : `Post-integration verification failed again for Task ${taskId}: ${verified.message}`
      run.stop = run.stop ?? { reason: 'verification-failed', taskId, message }
      if (closeout) {
        const completedIndex = completedTaskIds.indexOf(taskId)
        if (completedIndex !== -1) completedTaskIds.splice(completedIndex, 1)
      }
      recordTaskResult({
        taskId,
        execution: verified.task.execution,
        outcome: 'verification-blocked',
        attempts: attempts.get(taskId) ?? 0,
        retried: closeout ? (attempts.get(taskId) ?? 0) > 1 : false,
        message,
      })
      await updateRunTask(taskId, {
        execution: verified.task.execution,
        lastOutcome: 'verification-blocked',
      })
      if (closeout && repo !== undefined && !closeoutVerifiedRepos.includes(repo)) {
        closeoutVerifiedRepos.push(repo)
      }
      return
    }
    recordTaskResult({
      taskId,
      execution: verified.task.execution,
      outcome: 'integrated',
      attempts: attempts.get(taskId) ?? 0,
      retried: closeout ? (attempts.get(taskId) ?? 0) > 1 : false,
      message: verified.message,
    })
    await updateRunTask(taskId, {
      execution: verified.task.execution,
      lastOutcome: 'verification-passed',
    })
    if (closeout && repo !== undefined && !closeoutVerifiedRepos.includes(repo)) {
      closeoutVerifiedRepos.push(repo)
    }
  }

  /**
   * Reap terminal integration queue requests for the pending ops this
   * run persisted. The op is removed BEFORE its result is applied, so a
   * repeated wake/start can never apply (or merge/dispatch) twice.
   */
  const applyPendingResults = async (): Promise<boolean> => {
    let applied = false
    for (const op of [...pendingOps]) {
      const request = await integration.queueRequest(op.requestId)
      const index = pendingOps.indexOf(op)
      if (request === undefined) {
        if (index !== -1) pendingOps.splice(index, 1)
        applied = true
        run.stop = run.stop ?? {
          reason: 'integration-failed',
          taskId: op.taskId,
          message: `The integration queue request ${op.requestId} for Task ${op.taskId} was not found; the scene is preserved.`,
        }
        continue
      }
      if (!isIntegrationQueueTerminal(request.status)) continue
      if (index !== -1) pendingOps.splice(index, 1)
      applied = true
      if (op.purpose === 'integrate') {
        const task = (await tasks.read({
          agent,
          feature,
          task: op.taskId,
          ...signalOption(input.signal),
        })).task
        await applyIntegrationResult(request, task)
      } else if (op.purpose === 'worktree') {
        await applyWorktreeRequest(request, op)
      } else {
        await applyVerificationResult(request, op)
      }
    }
    if (applied) await persistProgress()
    return applied
  }

  /**
   * A new explicit authorization (a new grant) may re-run the
   * post-integration verification for Tasks an earlier verification
   * blocked. This retry only runs the configured verification command;
   * it never dispatches a Worker again.
   */
  const scheduleVerificationRetry = async (): Promise<boolean> => {
    if (run.stop !== undefined) return false
    const readiness = await tasks.readiness({ agent, feature, slotAvailable: true, ...signalOption(input.signal) })
    const blocked = readiness.tasks.find(task => isVerificationBlockedTask(task)
      && !verificationTaskIds.includes(task.id)
      && !pendingOps.some(op => op.purpose === 'verify' && op.taskId === task.id))
    if (blocked === undefined) return false
    verificationTaskIds.push(blocked.id)
    // Retry verification only for the repositories this Task actually
    // integrated: a 0-commit no-op repository that was never merged is not
    // verified and cannot block or dirty the retry.
    const retryRepos = integratedTaskRepos(blocked)
    let request: IntegrationQueueRequest
    try {
      request = await integration.enqueueVerify({
        agent,
        feature,
        task: blocked.id,
        ...(retryRepos === undefined ? {} : { repos: retryRepos }),
        ...signalOption(input.signal),
      })
    } catch (error) {
      const message = `Post-integration verification for Task ${blocked.id} could not be re-run: ${errorText(error)}`
      run.stop = run.stop ?? { reason: 'verification-failed', taskId: blocked.id, message }
      recordTaskResult({
        taskId: blocked.id,
        execution: blocked.execution,
        outcome: 'verification-error',
        attempts: attempts.get(blocked.id) ?? 0,
        retried: false,
        message,
      })
      return true
    }
    const op = { requestId: request.id, purpose: 'verify' as const, taskId: blocked.id }
    if (isIntegrationQueueTerminal(request.status)) {
      await applyVerificationResult(request, op)
      return true
    }
    pendingOps.push(op)
    return true
  }

  /**
   * Closeout timing: after every Task integrated and the rest of the run
   * is complete, run the configured verification once per requirement
   * worktree. The request goes through the same queue and suspend/wake
   * path as every other integration stage.
   */
  const scheduleCloseout = async (): Promise<boolean> => {
    if (run.stop !== undefined || closeoutRepos.size === 0) return false
    if ((await workspaceVerifyTiming()) !== 'closeout') return false
    for (const target of closeoutRepos.values()) {
      if (closeoutVerifiedRepos.includes(target.repo)) continue
      if (pendingOps.some(op => op.purpose === 'closeout'
        && op.taskId === target.taskId && op.repos?.[0] === target.repo)) continue
      let request: IntegrationQueueRequest
      try {
        request = await integration.enqueueVerify({
          agent,
          feature,
          task: target.taskId,
          repos: [target.repo],
          closeout: true,
          ...signalOption(input.signal),
        })
      } catch (error) {
        const message = `Closeout verification for repository ${JSON.stringify(target.repo)} could not run: ${errorText(error)}`
        run.stop = run.stop ?? { reason: 'verification-failed', taskId: target.taskId, message }
        recordTaskResult({
          taskId: target.taskId,
          execution: 'blocked',
          outcome: 'verification-error',
          attempts: attempts.get(target.taskId) ?? 0,
          retried: (attempts.get(target.taskId) ?? 0) > 1,
          message,
        })
        return true
      }
      const op: WorkspaceRunPendingRequest = {
        requestId: request.id,
        purpose: 'closeout',
        taskId: target.taskId,
        repos: [target.repo],
        closeout: true,
      }
      if (isIntegrationQueueTerminal(request.status)) {
        await applyVerificationResult(request, op)
        return true
      }
      pendingOps.push(op)
      return true
    }
    return false
  }

  /**
   * Ask the Host-side queue to re-arm the lane consumer of every request this
   * run still waits for. The waiting-integration tick calls it on every poll so
   * a request left `queued` with `attempts === 0` because its pump was lost
   * (for example an exception while claiming) is picked up again without a
   * Host restart. Idempotent: a lane whose pump is alive is left alone.
   */
  const ensurePendingScheduled = async (): Promise<void> => {
    for (const op of pendingOps) {
      try {
        await integration.ensureQueueScheduled?.(op.requestId)
      } catch (error) {
        // A failed self-heal attempt must not abort the wait; the next tick retries.
        rt.ctx.logger.warn(
          'superagent: ensuring the integration queue consumer for request %s failed: %o',
          op.requestId,
          error,
        )
      }
    }
  }

  /**
   * Release the pending waits of a stopped run for worktree requests that no
   * queue consumer has claimed yet (`queued`, `attempts === 0`).
   *
   * The run already observed a stop (worker timeout, soft / hard stop, or any
   * other `run.stop`). A new ticket's worktree request that is still unclaimed
   * at that moment is not integration work the stopped run has to wait for:
   * the op is removed from this run's pending list, the queue request itself
   * is left untouched (not cancelled, deleted or rolled back), and its lane
   * consumer is re-armed so the queued work can still be drained without the
   * stopped run's wait loop. The run then finalizes `stopped` and releases its
   * feature lease instead of sitting in `waiting-integration`.
   *
   * A claimed worktree request and every integrate / verify / closeout request
   * are never released here: the existing waiting semantics stay unchanged.
   *
   * @returns whether at least one pending wait was released.
   */
  const releaseUnclaimedWorktreeWaits = async (): Promise<boolean> => {
    const stop = run.stop
    if (stop === undefined) return false
    let released = false
    for (const op of [...pendingOps]) {
      if (op.purpose !== 'worktree') continue
      let request: IntegrationQueueRequest | undefined
      try {
        request = await integration.queueRequest(op.requestId)
      } catch (error) {
        rt.ctx.logger.warn(
          'superagent: reading the integration queue request %s for Task %s failed: %o',
          op.requestId,
          op.taskId,
          error,
        )
        continue
      }
      if (!isUnclaimedWorktreeRequest(op, request)) continue
      const index = pendingOps.indexOf(op)
      if (index !== -1) pendingOps.splice(index, 1)
      released = true
      warnings.push(
        `Task ${op.taskId} worktree queue request ${op.requestId} was still queued and unclaimed when the run stopped `
          + `(${stop.reason}); the run no longer waits for it. The request stays in the queue and the Task worktree, `
          + 'branch and scene are preserved; this stopped run dispatches no Worker for it.',
      )
      // Re-arm the lane consumer here, without waiting for another wait-loop
      // tick: after this release the stopped run finalizes and its wait loop
      // is gone. Idempotent when a live pump already exists.
      try {
        await integration.ensureQueueScheduled?.(op.requestId)
      } catch (error) {
        rt.ctx.logger.warn(
          'superagent: re-arming the integration queue consumer for request %s failed: %o',
          op.requestId,
          error,
        )
      }
    }
    if (released) await persistProgress()
    return released
  }

  /**
   * Wait until one pending integration queue request reaches a terminal
   * status, or until a stop / abort interrupts the wait.
   *
   * Without `watchStop` (a stop was already observed at an earlier
   * checkpoint) only the caller's abort signal can interrupt the wait: the
   * loop keeps consuming the queue work it already submitted before it
   * finalizes as stopped. With `watchStop`, a soft or hard stop accepted now
   * interrupts the wait so the loop can end the run.
   */
  const waitForPendingTerminal = async (
    watchStop: boolean,
    options?: SchedulingWaitOptions,
  ): Promise<'terminal' | 'wake' | 'stopped' | 'aborted'> => {
    const interrupt = new AbortController()
    // The queue wait observes `queueAbort`, which mirrors every interrupt and is
    // also aborted when this wait ends for another reason (a wake tick). An
    // aborted queue *wait* never touches the request itself; it only stops this
    // loop's 250ms poller from dangling until the request settles.
    const queueAbort = new AbortController()
    const onQueueInterrupt = (): void => {
      queueAbort.abort()
    }
    const onAbort = (): void => {
      interrupt.abort()
    }
    const stopSignal = runControl.stopInterrupt.signal
    if (watchStop) {
      if (stopSignal.aborted) interrupt.abort()
      else stopSignal.addEventListener('abort', onAbort, { once: true })
    }
    if (input.signal?.aborted === true) interrupt.abort()
    else input.signal?.addEventListener('abort', onAbort, { once: true })
    if (interrupt.signal.aborted) queueAbort.abort()
    else interrupt.signal.addEventListener('abort', onQueueInterrupt, { once: true })
    // While the run waits on the queue it keeps re-reading the derived graph:
    // a ticket finalised mid-run is absorbed at the next tick without touching
    // the pending integration/verification request. Only the wake ticker is
    // stopped here; the queue request itself keeps running Host-side.
    const ticker = options?.pollWake === undefined
      ? undefined
      : createSchedulingWakeTicker({
          intervalMs: rt.heartbeatIntervalMs > 0
            ? rt.heartbeatIntervalMs
            : DEFAULT_SCHEDULING_WAKE_INTERVAL_MS,
          poll: async () => {
            await ensurePendingScheduled()
            return await options.pollWake!()
          },
          ...(options.clock === undefined ? {} : { clock: options.clock }),
        })
    try {
      const queueDone = Promise.race(
        pendingOps.map(op => integration.waitQueueRequest(op.requestId, queueAbort.signal)),
      ).then((): 'terminal' => 'terminal')
      const first = ticker === undefined
        ? await queueDone
        : await Promise.race([queueDone, ticker.wake])
      return first === 'wake' ? 'wake' : 'terminal'
    } catch (error) {
      if (!interrupt.signal.aborted) throw error
      if (input.signal?.aborted === true) return 'aborted'
      return 'stopped'
    } finally {
      ticker?.stop()
      queueAbort.abort()
      interrupt.signal.removeEventListener('abort', onQueueInterrupt)
      stopSignal.removeEventListener('abort', onAbort)
      input.signal?.removeEventListener('abort', onAbort)
    }
  }

  /** Persist the record back to `running` before the loop continues. */
  const markRunning = async (): Promise<void> => {
    await store.run(async (state) => {
      const record = state.runs[key]
      if (record !== undefined && record.grantId === runGrantId) {
        record.status = 'running'
        record.updatedAt = new Date().toISOString()
      }
    })
  }

  /**
   * Record detailed queue progress on the run record while this invocation
   * waits. The lines are for a person reading the run; they are never a
   * Session message, event or prompt, so they cannot wake the model or enter
   * its context. The run record is the durable fallback for the orchestrator
   * Session event stream, which this plugin cannot safely append to without
   * the Session-store plugin-record API.
   */
  const createQueueProgressRecorder = () => {
    const seen = new Map<string, { phase?: string; output?: string; position?: number }>()
    let chain = Promise.resolve()
    const record = (request: IntegrationQueueRequest, position?: { position: number; ahead: number }): void => {
      chain = chain.then(async () => {
        try {
          const op = pendingOps.find(entry => entry.requestId === request.id)
          if (op === undefined) return
          const state = seen.get(request.id) ?? {}
          const now = Date.now()
          const started = Date.parse(request.heartbeatAt ?? request.startedAt ?? '')
          const elapsed = Number.isFinite(started) ? Math.max(0, Math.floor((now - started) / 1000)) : undefined
          const elapsedText = elapsed === undefined ? '' : ` · ${elapsed}s elapsed`
          let changed = false
          const at = new Date(now).toISOString()
          const phaseKey = `${request.phase ?? ''}|${request.detail ?? ''}`
          if (request.phase !== undefined && phaseKey !== state.phase) {
            state.phase = phaseKey
            changed = appendRunProgressActivity(progress, {
              at,
              requestId: request.id,
              phase: request.phase,
              kind: request.kind,
              task: request.task,
              ...(request.detail === undefined ? {} : { detail: request.detail }),
              text: `[queue] ${request.kind} ${request.task} → ${request.phase}`
                + `${request.detail === undefined ? '' : ` (${request.detail})`}${elapsedText}`,
            }) || changed
          }
          if (request.outputTail !== undefined && request.outputTail !== state.output) {
            state.output = request.outputTail
            const lastLine = request.outputTail.split('\n').filter(line => line.trim() !== '').at(-1) ?? ''
            if (lastLine !== '') {
              changed = appendRunProgressActivity(progress, {
                at,
                requestId: request.id,
                phase: request.phase ?? 'verifying',
                task: request.task,
                output: lastLine,
                text: `[queue] ${request.task} output: ${lastLine}${elapsedText}`,
              }) || changed
            }
          }
          if (position !== undefined && position.position !== state.position) {
            state.position = position.position
            changed = appendRunProgressActivity(progress, {
              at,
              requestId: request.id,
              phase: request.phase ?? 'preparing',
              task: request.task,
              position: position.position,
              ahead: position.ahead,
              text: `[queue] ${request.task} is at queue position ${position.position}`
                + `${position.ahead === 0 ? '' : ` (${position.ahead} ahead)`}`,
            }) || changed
          }
          if (changed) await persistProgress()
        } catch (error) {
          rt.ctx.logger.warn('superagent: recording integration queue progress on the run failed: %o', error)
        }
      })
    }
    return {
      record,
      async flush(): Promise<void> {
        await chain
      },
    }
  }

  /**
   * Enter the persisted `waiting-integration` state and keep waiting inside
   * this same `start` call until a pending queue request finishes.
   *
   * The delegated orchestrator and the legacy direct owner share this path:
   * the turn stays open while the Host drains the serial queue, so DSH keeps
   * showing the orchestrator as running. The persisted record still says
   * `waiting-integration` (the activity section shows the real wait and a
   * Host restart can resume under the same grant). An in-process marker
   * records the blocked waiter so the Host wake-up does not send a stale
   * "still suspended, call start again" message to an orchestrator that is
   * still inside its start call.
   *
   * There is no wait time limit: the wait relies on the queue request's own
   * hard timeout. A stop request (soft or hard) interrupts the wait so the
   * loop observes it; the caller's abort signal returns the run to the
   * recoverable suspended state (waiting-integration, grant still valid)
   * instead of failing it.
   */
  const suspendOrWait = async (
    options?: SchedulingWaitOptions,
  ): Promise<'suspended' | 'continue' | 'stopped'> => {
    // A stopped run does not treat an unclaimed worktree request as
    // integration work it must wait for: release it and finalize `stopped`
    // (the caller breaks out of the loop when no pending op remains).
    await releaseUnclaimedWorktreeWaits()
    if (pendingOps.length === 0) return 'continue'
    await persistProgress()
    // The marker is in place before the record is persisted as
    // waiting-integration: a terminal notification arriving between the two
    // writes must already see the blocked waiter and stay quiet.
    rt.blockedIntegrationWaits.add(key)
    const recorder = createQueueProgressRecorder()
    const pendingIds = new Set(pendingOps.map(op => op.requestId))
    const unsubscribeProgress = integration.onQueueProgress?.((request) => {
      if (!pendingIds.has(request.id)) return
      recorder.record(request)
    })
    try {
      await store.run(async (state) => {
        const record = state.runs[key]
        if (record === undefined || record.grantId !== runGrantId) return
        record.status = 'waiting-integration'
        record.updatedAt = new Date().toISOString()
      })
      if (input.signal?.aborted === true) {
        // The wait loop is gone: make sure the lane consumer is still armed
        // so the pending request can finish and wake the suspended run.
        await ensurePendingScheduled()
        return 'suspended'
      }
      // Close the race with a request that terminated between the previous
      // poll and the persisted suspended state: observe it without waiting.
      const settledNow = await Promise.all(
        pendingOps.map(op => integration.queueRequest(op.requestId)),
      )
      if (settledNow.some(request => request !== undefined && isIntegrationQueueTerminal(request.status))) {
        await markRunning()
        return 'continue'
      }
      // Record the queue's current stage/position before blocking, so a run
      // that starts waiting shows what it waits for immediately.
      const recordPosition = async (): Promise<void> => {
        for (const op of pendingOps) {
          const [request, position] = await Promise.all([
            integration.queueRequest(op.requestId),
            integration.queuePosition?.(op.requestId),
          ])
          if (request !== undefined) recorder.record(request, position)
        }
        await recorder.flush()
      }
      await recordPosition()
      // A queued request's position changes when another lane item settles;
      // the existing wake tick is the read that notices it (no new timer).
      const waitOptions = options?.pollWake === undefined
        ? options
        : {
            ...options,
            pollWake: async () => {
              await recordPosition()
              return await options.pollWake!()
            },
          }
      // A stop that was already observed before this wait (for example a soft
      // stop let a running Worker finish and its integration is still queued)
      // keeps waiting for the pending requests and applies their results, as
      // before, then finalizes stopped.
      const outcome = await waitForPendingTerminal(run.stop === undefined, waitOptions)
      await recorder.flush()
      if (outcome === 'aborted') {
        // The caller's abort ended the wait loop; re-arm the lane consumer so
        // the suspended run is woken by the request's terminal notification.
        await ensurePendingScheduled()
        return 'suspended'
      }
      if (outcome === 'stopped' && run.stop === undefined) return 'stopped'
      // `wake` means the poll absorbed a ticket finalised mid-run; the queued
      // request is still pending and stays so. Continue the loop with it.
      await markRunning()
      return 'continue'
    } finally {
      unsubscribeProgress?.()
      await recorder.flush()
      rt.blockedIntegrationWaits.delete(key)
    }
  }

  /** The result returned to the orchestrator when a blocked wait is aborted. */
  const suspendedResult = async (): Promise<WorkspaceRunResult> => {
    await persistProgress()
    const taskSummary = [...taskResults.values()].sort((left, right) => left.taskId.localeCompare(right.taskId))
    const pendingIds = pendingOps.map(op => op.requestId)
    const lines: string[] = [
      `Workspace run for feature ${feature} is suspended in waiting-integration; the grant ${runGrantId} is still valid.`,
      `Pending integration queue requests: ${pendingIds.length === 0 ? 'none' : pendingIds.join(', ')}.`,
      'The waiting start call was interrupted before the queue work finished; the run stays recoverable. '
        + 'The Host will send this Session a wake message when a request finishes. Call superagent_run with '
        + `{"action": "start", "grantId": ${JSON.stringify(runGrantId)}} to continue under the same grant; do not issue a new grant.`,
    ]
    if (warnings.length > 0) lines.push(`Warnings: ${warnings.join(' ')}`)
    return {
      workspace: root,
      feature,
      status: 'waiting-integration',
      grantId: runGrantId,
      invocationSeq,
      maxConcurrent,
      tasks: taskSummary,
      dispatchedTaskIds: [...dispatchedTaskIds],
      completedTaskIds: [...completedTaskIds],
      stoppedTaskIds: [...stoppedTaskIds],
      contextRecordIds: [...contextRecordIds],
      warnings: [...warnings],
      pendingIntegrationIds: pendingIds,
      message: lines.join('\n'),
    }
  }

  return {
    applyIntegrationResult,
    enqueueIntegration,
    integrateReviewed,
    applyVerificationResult,
    applyPendingResults,
    scheduleVerificationRetry,
    scheduleCloseout,
    suspendOrWait,
    suspendedResult,
    ensurePendingScheduled,
    releaseUnclaimedWorktreeWaits,
  }
}
