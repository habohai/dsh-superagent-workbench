/**
 * Integration-queue consumption and result application for one run.
 *
 * Responsibility: submitting review integration requests, reaping terminal
 * worktree/integrate/verify/closeout requests, applying their results to the
 * Task and run progress (including automatic Context records), scheduling
 * verification retries and closeout verification, and the waiting-integration
 * suspend/resume summary.
 */

import { isIntegrationQueueTerminal } from '../integration-queue.js'
import type { IntegrationQueueRequest } from '../integration-queue.js'
import { integrationQueueFailure, isVerificationBlockedTask } from '../task-integration-operations.js'
import type { TaskIntegrationResult, TaskVerificationResult } from '../task-integration-operations.js'
import type { TaskView } from '../task-operations.js'
import type { WorkspaceRunPendingRequest } from '../workspace-run.js'
import type { WorkspaceRunResult } from './contracts.js'
import { errorText, recordContext, signalOption } from './plan.js'
import type { RunStateHelpers, WorkspaceRunExecution } from './run-state.js'
import type { createWorkerDispatch } from './worker-dispatch.js'

/** Worker-dispatch helpers used by the queue consumer (worktree completion). */
type WorkerDispatch = ReturnType<typeof createWorkerDispatch>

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
  const { store, tasks, integration, context, verifyTiming } = run.rt
  const { applyWorktreeRequest } = dispatch
  const {
    agent,
    feature,
    input,
    key,
    root,
    runGrantId,
    invocationSeq,
    maxConcurrent,
    orchestratorScope,
    grantOutcome,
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
    sessionId,
  } = run
  const { persistProgress, updateRunTask, recordTaskResult } = helpers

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
      if (verifyTiming === 'closeout' && integrated.verification?.outcome !== 'skipped') {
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
    const message = `Task ${taskId} integration stopped and the Task is blocked: ${integrated.message}`
    run.stop = run.stop ?? {
      reason: verificationFailure ? 'verification-failed' : 'integration-blocked',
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
      outcome: verificationFailure ? 'verification-blocked' : 'integration-blocked',
      attempts: attempts.get(taskId) ?? 0,
      retried: (attempts.get(taskId) ?? 0) > 1,
      ...(contextRecordId === undefined ? {} : { contextRecordId }),
      message,
    })
    await updateRunTask(taskId, {
      execution,
      lastOutcome: verificationFailure ? 'verification-blocked' : 'integration-blocked',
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
    const readiness = await tasks.readiness({ agent, feature, ...signalOption(input.signal) })
    const reviewed = readiness.tasks.find(task => task.execution === 'review'
      && !inFlight.has(task.id)
      && !pendingOps.some(op => op.purpose === 'integrate' && op.taskId === task.id)
      // After a run.stop no NEW integration starts, but the reviewed result
      // of a Worker that was allowed to finish is still integrated, as
      // the synchronous loop did before a soft run.stop.
      && (run.stop === undefined || integrationDue.has(task.id)))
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
    const readiness = await tasks.readiness({ agent, feature, ...signalOption(input.signal) })
    const blocked = readiness.tasks.find(task => isVerificationBlockedTask(task)
      && !verificationTaskIds.includes(task.id)
      && !pendingOps.some(op => op.purpose === 'verify' && op.taskId === task.id))
    if (blocked === undefined) return false
    verificationTaskIds.push(blocked.id)
    let request: IntegrationQueueRequest
    try {
      request = await integration.enqueueVerify({
        agent,
        feature,
        task: blocked.id,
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
    if (run.stop !== undefined || verifyTiming !== 'closeout' || closeoutRepos.size === 0) return false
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
   * Enter the persisted `waiting-integration` state.
   *
   * A delegated-orchestrator run returns to its Session: the Host sends
   * that Session a wake message when a request finishes, and it calls
   * `superagent_run` start again under the same grant. A run owned by
   * the Domain Lead (the legacy direct path) waits here for the queue
   * result inside the same call so no other Session has to be woken; the
   * persisted suspended state is the same.
   */
  const suspendOrWait = async (): Promise<'suspended' | 'continue'> => {
    await persistProgress()
    await store.run(async (state) => {
      const record = state.runs[key]
      if (record === undefined || record.grantId !== runGrantId) return
      record.status = 'waiting-integration'
      record.updatedAt = new Date().toISOString()
    })
    // Close the race with a request that terminated between the previous
    // poll and the persisted suspended state: observe it without waiting.
    const settledNow = await Promise.all(
      pendingOps.map(op => integration.queueRequest(op.requestId)),
    )
    if (settledNow.some(request => request !== undefined && isIntegrationQueueTerminal(request.status))) {
      await store.run(async (state) => {
        const record = state.runs[key]
        if (record !== undefined && record.grantId === runGrantId) {
          record.status = 'running'
          record.updatedAt = new Date().toISOString()
        }
      })
      return 'continue'
    }
    const orchestratorOwned = orchestratorScope !== undefined
      || grantOutcome.grant.orchestrator === sessionId
    // A stopping run does not return to its Session: it waits for the
    // integration it already started, then finalizes as stopped.
    if (run.stop === undefined && orchestratorOwned) return 'suspended'
    // Legacy direct Domain Lead start: wait for one in-process terminal
    // notification, then resume the same loop with the same grant.
    await Promise.race(pendingOps.map(op => integration.waitQueueRequest(
      op.requestId,
      input.signal,
    )))
    await store.run(async (state) => {
      const record = state.runs[key]
      if (record !== undefined && record.grantId === runGrantId) {
        record.status = 'running'
        record.updatedAt = new Date().toISOString()
      }
    })
    return 'continue'
  }

  /** The result returned to the orchestrator when the run suspends. */
  const suspendedResult = async (): Promise<WorkspaceRunResult> => {
    await persistProgress()
    const taskSummary = [...taskResults.values()].sort((left, right) => left.taskId.localeCompare(right.taskId))
    const pendingIds = pendingOps.map(op => op.requestId)
    const lines: string[] = [
      `Workspace run for feature ${feature} is suspended in waiting-integration; the grant ${runGrantId} is still valid.`,
      `Pending integration queue requests: ${pendingIds.length === 0 ? 'none' : pendingIds.join(', ')}.`,
      'The Host will send this Session a wake message when a request finishes. Call superagent_run with '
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
  }
}
