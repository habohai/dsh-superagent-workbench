/**
 * Orchestrator-facing run operations: grant issue/status/stop/delegate,
 * suspended-run wake messages, and orchestrator terminal report handling.
 *
 * Responsibility: the Session-facing API around a run (including the
 * delegated orchestrator's scope, reports and failure rows). The run loop
 * itself stays in `run-lifecycle.ts`.
 */

import { randomUUID } from 'node:crypto'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentRunEndInfo } from '@deepseek-ai/dsh-subagent'
import { isIntegrationQueueTerminal } from '../integration-queue.js'
import type { IntegrationQueueRequest } from '../integration-queue.js'
import { issueRunGrant, revokeRunGrant } from '../run-grant.js'
import type { RunGrantRecord } from '../run-grant.js'
import { resolveTimeDisplay } from '../time-display.js'
import { workspaceRunStateKey } from '../workspace-run.js'
import type { WorkspaceRunRecord } from '../workspace-run.js'
import {
  ORCHESTRATOR_MIN_SUBAGENT_DEPTH,
  agentPresetSelection,
  assistantOutputText,
  ensureFixedOrchestratorSession,
  fixedOrchestratorRecordedPreset,
  markFixedOrchestratorSpawned,
  orchestratorIntegrationWakeNotification,
  orchestratorNotificationVersion,
  orchestratorNotifications,
  orchestratorPrompt,
  orchestratorReportNotification,
  orchestratorScopes,
  orchestratorSessionName,
  orchestratorStartNotification,
  orchestratorWorkingDirectory,
  parseOrchestratorReport,
  pinFixedOrchestratorName,
  readOrchestratorFailures,
  recordOrchestratorFailure,
  rotateFixedOrchestratorPresetSession,
  workbenchSubagentAgentPreset,
} from '../orchestrator.js'
import type {
  FixedOrchestratorRecord,
  OrchestratorReport,
  OrchestratorReportState,
  OrchestratorScope,
} from '../orchestrator.js'
import { agentModelOptions, sameModelSelection } from '../agent-model.js'
import { orchestratorActivationLabel } from '../subagent-labels.js'
import type { SessionNotificationInput } from '../session-notifications.js'
import { isPortfolioControllerSession } from '../portfolio-controller.js'
import { featureRunIntent, partitionFinalisedTasks } from '../task-operations.js'
import { readFeatureSchedulability } from '../feature-schedulability-read.js'
import { renderSchedulabilityLine } from '../feature-schedulability.js'
import { hostLanguage } from '../host-language.js'
import { WorkspaceRunError } from './contracts.js'
import type {
  WorkspaceRunDelegateInput,
  WorkspaceRunDelegateResult,
  WorkspaceRunGrantIssueInput,
  WorkspaceRunGrantIssueResult,
  WorkspaceRunRuntime,
  WorkspaceRunStartInput,
  WorkspaceRunResult,
  WorkspaceRunTaskSummary,
  WorkspaceRunStopMode,
  ActiveRunControl,
  WorkspaceRunStatusInput,
  WorkspaceRunStatusResult,
  WorkspaceRunStopInput,
  WorkspaceRunStopResult,
  WorkspaceRunTaskPlan,
} from './contracts.js'
import {
  errorText,
  resolveFeature,
  resolvePlanEntries,
  signalOption,
} from './plan.js'
import { isOwnerOrAncestor } from './run-control.js'
import type { createGrantAuthority } from './grant-authority.js'
import type { createRunLifecycle } from './run-lifecycle.js'

/** Resolved grant-authority helpers bound to this runtime. */
type GrantAuthority = ReturnType<typeof createGrantAuthority>
/** Run lifecycle helper bound to this runtime. */
type RunLifecycle = ReturnType<typeof createRunLifecycle>

/**
 * Build the orchestrator-facing run operations for one runtime.
 * @param rt - resolved Host dependencies and shared control map.
 * @param authority - grant/root authorization helpers.
 * @param lifecycle - the run-start entry point.
 */
export function createOrchestratorOperations(
  rt: WorkspaceRunRuntime,
  authority: GrantAuthority,
  lifecycle: RunLifecycle,
) {
  const { ctx, tasks, store, grants, batches, activeRuns, integration } = rt
  const { boundRoot, orchestratorGrantRoot, requireControllerAuthorization } = authority
  const { runStart } = lifecycle

  /**
   * Re-register the durable orchestrator scope of a suspended run. The scope
   * is in memory only and is legitimately dropped when the orchestrator's
   * turn ended; a Host restart or a cold resume needs it rebuilt from the
   * persisted run record before the orchestrator Session calls any tool again.
   */
  function ensureSuspendedOrchestratorScope(record: WorkspaceRunRecord, grant: RunGrantRecord): void {
    if (record.owner === undefined || record.grantId === undefined) return
    if (grant.orchestrator !== record.owner) return
    if (orchestratorScopes.has(record.owner)) return
    orchestratorScopes.register({
      sessionId: record.owner,
      workspace: record.workspace,
      feature: record.feature,
      grantId: record.grantId,
      authorizedBy: record.planningSessionId,
      name: orchestratorSessionName(record.feature, record.grantId),
      plan: record.plan ?? [],
      startedAt: record.startedAt,
      started: true,
    })
  }

  /**
   * Persist the one-wake-per-suspension claim, re-register the suspended
   * orchestrator scope, and deliver one wake message to the orchestrator
   * Session. The caller has already decided that the record is
   * waiting-integration under the same grant and that no in-process blocked
   * waiter owns the terminal result.
   *
   * The claim is taken before sending so concurrent terminal notifications
   * cannot both deliver one; it is rolled back when delivery fails. Returns
   * false when the authorizing Session is not live (the wake is not claimed
   * then, so a later scan / terminal notification can retry) or the claim was
   * already taken by another wake.
   */
  async function deliverSuspendedWake(
    key: string,
    record: WorkspaceRunRecord,
    grant: RunGrantRecord,
    requestIds: string[],
    notification: SessionNotificationInput,
  ): Promise<boolean> {
    if (record.owner === undefined) return false
    const mainAgent = ctx.agents.get(SessionId(record.planningSessionId))
    if (mainAgent === undefined) {
      ctx.logger.warn('superagent: cannot wake the suspended run orchestrator %s: the authorizing Domain Lead is not live', record.owner)
      return false
    }
    const claimed = await store.run(async (runState) => {
      const current = runState.runs[key]
      if (current === undefined || current.status !== 'waiting-integration') return false
      if (current.owner !== record.owner || current.grantId !== record.grantId) return false
      if (current.progress === undefined) return false
      const existing = new Set(current.progress.wokenRequestIds ?? [])
      const before = existing.size
      for (const id of requestIds) existing.add(id)
      if (requestIds.length > 0 && existing.size === before) return false
      current.progress.wokenRequestIds = [...existing]
      current.updatedAt = new Date().toISOString()
      return true
    })
    if (!claimed) return false
    ensureSuspendedOrchestratorScope(record, grant)
    try {
      const delivery = await orchestratorNotifications(ctx).toOrchestrator({
        sender: mainAgent,
        sessionId: record.owner,
        notification,
        signal: new AbortController().signal,
      })
      if (!delivery.delivered) {
        throw new Error(delivery.error
          ?? `the Host notification was not delivered (${delivery.reason ?? 'unknown'})`)
      }
      return true
    } catch (error) {
      try {
        await store.run(async (runState) => {
          const current = runState.runs[key]
          if (current?.progress === undefined) return
          current.progress.wokenRequestIds = (current.progress.wokenRequestIds ?? [])
            .filter(id => !requestIds.includes(id))
        })
      } catch {
        // The original delivery error is already reported.
      }
      throw error
    }
  }

  /**
   * The Host wake-up for a suspended orchestrator run.
   *
   * The submission of the integration queue request recorded the orchestrator
   * Session as its `submitter`. When that request reaches a terminal status
   * and the run is persisted as `waiting-integration`, the Host sends that
   * Session a message telling it to call `superagent_run` start again under
   * the SAME grant. The message is sent through the subagent tree (from the
   * live authorizing Session, the tree root) so a settled, cold orchestrator Session
   * is resumed as well.
   *
   * While an in-process blocked waiter exists it owns the terminal result;
   * this stale "still suspended, call start again" wake is suppressed then.
   */
  async function wakeSuspendedRun(request: IntegrationQueueRequest): Promise<void> {
    try {
      const state = await store.read()
      const key = workspaceRunStateKey(request.workspace, request.feature)
      const record = state.runs[key]
      if (record === undefined || record.status !== 'waiting-integration') return
      if (record.owner !== request.submitter) return
      const progress = record.progress
      if (progress === undefined || !progress.pending.some(op => op.requestId === request.id)) return
      if (record.grantId === undefined) return
      const grant = (await grants.read()).grants[record.grantId]
      if (grant === undefined || grant.orchestrator === undefined || grant.orchestrator !== record.owner) return
      // An in-process blocked waiter is still inside its start call: that loop
      // will apply the terminal result itself, so the "still suspended, call
      // start again" wake would be stale. The wake path stays available when
      // no waiter exists (aborted wait / Host restart).
      if (rt.blockedIntegrationWaits.has(key)) return
      // A wake is already on its way for this suspension; a second terminal
      // request must not send a second message.
      if ((progress.wokenRequestIds ?? []).length > 0) return
      const outcome = request.result?.message ?? request.result?.outcome ?? request.status
      const notification = orchestratorIntegrationWakeNotification({
        workspace: request.workspace,
        feature: record.feature,
        grantId: record.grantId,
        reason: 'terminal',
        request: {
          id: request.id,
          task: request.task,
          kind: request.kind,
          status: request.status,
          ...(outcome === undefined ? {} : { outcome }),
        },
        version: orchestratorNotificationVersion([
          'integration-wake',
          request.id,
          request.status,
          outcome ?? '',
          record.updatedAt,
        ]),
      })
      await deliverSuspendedWake(key, record, grant, [request.id], notification)
    } catch (error) {
      ctx.logger.warn('superagent: waking the suspended run orchestrator failed: %o', error)
      try {
        await store.run(async (runState) => {
          const current = runState.runs[workspaceRunStateKey(request.workspace, request.feature)]
          if (current?.progress === undefined) return
          current.progress.wokenRequestIds = (current.progress.wokenRequestIds ?? []).filter(id => id !== request.id)
        })
      } catch {
        // The original error is already reported; a later terminal result may wake.
      }
    }
  }

  // Serialize wake handling so two terminal notifications cannot both pass the
  // `wokenRequestIds` check and send two messages for one suspension.
  let wakeTail: Promise<void> = Promise.resolve()
  const queueWake = (request: IntegrationQueueRequest): void => {
    wakeTail = wakeTail.then(() => wakeSuspendedRun(request), () => wakeSuspendedRun(request))
  }
  const stopQueueWake = integration.onQueueTerminal(queueWake)
  ctx.effect(() => () => stopQueueWake(), 'superagent: integration queue wake')

  /**
   * Re-send the waiting-integration wake for one run after a Host restart.
   * The in-process blocked waiter is gone, but the run record still says
   * waiting-integration; every pending request is terminal (or gone), so no
   * future queue terminal notification will ever arrive for it.
   */
  async function wakeSuspendedRunAfterRestart(key: string, record: WorkspaceRunRecord): Promise<void> {
    if (record.grantId === undefined || record.owner === undefined) return
    const grant = (await grants.read()).grants[record.grantId]
    if (grant === undefined || grant.orchestrator === undefined || grant.orchestrator !== record.owner) return
    const current = (await store.read()).runs[key]
    if (current === undefined || current.status !== 'waiting-integration'
      || current.grantId !== record.grantId || current.owner !== record.owner) return
    if (rt.blockedIntegrationWaits.has(key)) return
    const requestIds = (current.progress?.pending ?? []).map(op => op.requestId)
    const notification = orchestratorIntegrationWakeNotification({
      workspace: current.workspace,
      feature: current.feature,
      grantId: current.grantId,
      reason: 'restart',
      requestIds,
      version: orchestratorNotificationVersion(['integration-restart', current.updatedAt, ...requestIds]),
    })
    await deliverSuspendedWake(key, current, grant, requestIds, notification)
  }

  /**
   * Host startup inventory for runs left in `waiting-integration`.
   *
   * A Host restart drops every in-process blocked waiter. For each
   * waiting-integration run: while a pending request is still queued/running
   * the Host queue consumer keeps draining it and the normal terminal
   * notification wakes the Session when it finishes; otherwise (every
   * pending request is terminal, or none remains) the wake is re-sent now.
   * `initial` (the once-per-Host startup scan) also clears the old
   * one-wake-per-suspension claim, because the process that made it is gone
   * and must not suppress the fresh wake. Later scans triggered when a
   * Session is created again respect a claim taken in this process.
   */
  async function recoverWaitingIntegrationRuns(options: { initial?: boolean } = {}): Promise<void> {
    const initial = options.initial === true
    let state
    try {
      state = await store.read()
    } catch (error) {
      ctx.logger.warn('superagent: reading the run state for the waiting-integration restart scan failed: %o', error)
      return
    }
    for (const [key, record] of Object.entries(state.runs)) {
      if (record.status !== 'waiting-integration') continue
      if (record.owner === undefined || record.grantId === undefined) continue
      if (rt.blockedIntegrationWaits.has(key)) continue
      const pending = record.progress?.pending ?? []
      let stillPending = false
      try {
        for (const op of pending) {
          const request = await integration.queueRequest(op.requestId)
          if (request === undefined || isIntegrationQueueTerminal(request.status)) continue
          stillPending = true
          // This scan runs without an in-process blocked waiter (Host restart /
          // Session re-creation), so it is a self-heal path of its own: re-arm
          // the request's lane consumer instead of relying on a wait-loop tick
          // that is no longer running. Idempotent when the pump is alive.
          try {
            await integration.ensureQueueScheduled(op.requestId)
          } catch (error) {
            ctx.logger.warn(
              'superagent: re-arming the integration queue consumer for request %s during the waiting-integration scan failed: %o',
              op.requestId,
              error,
            )
          }
        }
      } catch (error) {
        ctx.logger.warn('superagent: checking the pending integration queue requests during the startup scan failed: %o', error)
        continue
      }
      if (initial) {
        try {
          await store.run(async (runState) => {
            const current = runState.runs[key]
            if (current === undefined || current.status !== 'waiting-integration') return
            if (current.grantId !== record.grantId) return
            if (current.progress !== undefined) current.progress.wokenRequestIds = []
          })
        } catch (error) {
          ctx.logger.warn('superagent: clearing the stale wake claim during the startup scan failed: %o', error)
        }
      }
      // The queue consumer is still draining a pending request: its terminal
      // notification (the normal wake path) resumes the orchestrator.
      if (stillPending) continue
      if (!initial) {
        // A later scan must not send a second wake while this process still
        // holds the one-wake-per-suspension claim.
        try {
          const latest = (await store.read()).runs[key]
          if (latest === undefined || latest.status !== 'waiting-integration') continue
          if ((latest.progress?.wokenRequestIds ?? []).length > 0) continue
        } catch (error) {
          ctx.logger.warn('superagent: re-reading the wake claim during the startup scan failed: %o', error)
          continue
        }
      }
      try {
        await wakeSuspendedRunAfterRestart(key, record)
      } catch (error) {
        ctx.logger.warn('superagent: re-sending the waiting-integration wake after the Host restart failed: %o', error)
      }
    }
  }

  // A restart usually repopulates Sessions lazily: the authorizing Session may
  // not be live when the startup scan runs. Re-run the same idempotent scan
  // when a Session appears so a waiting run gets its wake once it can be sent.
  ctx.on('agent/created', () => {
    void recoverWaitingIntegrationRuns().catch((error: unknown) => {
      ctx.logger.warn('superagent: the waiting-integration recovery scan after a Session was created failed: %o', error)
    })
    return undefined
  }, { global: true })

  async function issueGrantInternal(input: WorkspaceRunGrantIssueInput): Promise<WorkspaceRunGrantIssueResult> {
      input.signal?.throwIfAborted()
      const agent = input.agent
      await requireControllerAuthorization(agent, 'issue')
      // The old per-run commands are gone. A single item and a batch both go
      // through /workspace-dispatch and the Host batch record, so there is no
      // standalone grant issuance path left.
      throw new WorkspaceRunError(
        'explicit-invocation-required',
        'Single and batch dispatch both go through /workspace-dispatch and the Host batch record: '
          + 'call superagent_portfolio batch_authorize for the chosen items, then batch_open with their Task Packet plans. '
          + 'superagent_run action issue no longer authorizes a run on its own.',
      )
  }

  async function statusInternal(input: WorkspaceRunStatusInput): Promise<WorkspaceRunStatusResult> {
      const root = await boundRoot(input.agent, input.signal, input.workspace)
      const feature = await resolveFeature(root, input.feature)
      const listed = await tasks.list({
        agent: input.agent,
        feature,
        workspace: root,
        ...signalOption(input.signal),
      })
      const state = await store.read()
      const record = state.runs[workspaceRunStateKey(root, feature)]
      const taskSummaries: WorkspaceRunTaskSummary[] = listed.tasks.map(task => ({
        id: task.id,
        title: task.title,
        execution: task.execution,
        worker: task.worker,
        eligibility: task.eligibility,
        ready: task.ready,
      }))
      const ready = taskSummaries.filter(task => task.ready).map(task => task.id)
      const running = taskSummaries.filter(task => task.execution === 'running').map(task => task.id)
      const review = taskSummaries.filter(task => task.execution === 'review').map(task => task.id)
      // A draft is not part of the current Task set: it is reported as an
      // unfinalised draft, never as an unfinished Task. This mirrors the
      // overall-review gate and the no-ready-tasks stop message.
      const { finalised, drafts } = partitionFinalisedTasks(listed.tasks)
      const finalisedIds = new Set(finalised.map(task => task.id))
      const unfinished = taskSummaries
        .filter(task => finalisedIds.has(task.id) && task.execution !== 'done' && task.execution !== 'dropped')
        .map(task => task.id)
      const draftIds = drafts.map(task => task.id)
      const intent = featureRunIntent({ ready, tasks: listed.tasks })
      const schedulability = await readFeatureSchedulability({
        workspace: root,
        feature,
        tasks: listed.tasks,
        needsRun: intent.needsRun,
        runActive: record !== undefined
          && (record.status === 'running'
            || record.status === 'waiting-integration'
            || record.status === 'waiting-review'),
      })
      const lines = [
        `Feature ${feature}: ${ready.length} ready, ${running.length} running, ${review.length} waiting for integration, `
          + `${unfinished.length} unfinished Task(s).`,
      ]
      if (draftIds.length > 0) {
        lines.push(
          `${draftIds.length} draft (unfinalised) Task(s): ${draftIds.join(', ')}; `
            + 'a draft is outside the current Task set and never counts as unfinished.',
        )
      }
      // Name the one reason a feature cannot start, with the same sentence the
      // panel renders. A busy feature is not reported: it is not blocked.
      if (!schedulability.schedulable && schedulability.reason !== 'run-active'
        && schedulability.reason !== 'archived') {
        lines.push(renderSchedulabilityLine(schedulability, hostLanguage(ctx)))
      }
      if (ready.length === 0 && intent.needsRun) {
        lines.push(
          `Run entry without a ready Task: ${intent.awaitingIntegration.length} Task(s) awaiting integration`
            + `${intent.awaitingIntegration.length === 0 ? '' : ` (${intent.awaitingIntegration.join(', ')})`}, `
            + `${intent.verificationRetry.length} Task(s) awaiting a post-integration verification retry`
            + `${intent.verificationRetry.length === 0 ? '' : ` (${intent.verificationRetry.join(', ')})`}.`,
        )
      }
      if (record !== undefined) {
        const display = await resolveTimeDisplay(ctx, input.agent)
        lines.push(
          `Last run ${record.status}${record.stopReason === undefined ? '' : ` (${record.stopReason})`}`
            + `${record.stopMessage === undefined ? '' : `: ${record.stopMessage}`}`,
        )
        if (record.owner !== undefined || record.heartbeatAt !== undefined) {
          lines.push(
            `Run owner: ${record.owner ?? '(not recorded)'}; last heartbeat: `
              + `${record.heartbeatAt === undefined ? '(none)' : display.format(record.heartbeatAt)}`
              + `${record.heartbeatCount === undefined ? '' : ` (${record.heartbeatCount} total)`}.`,
          )
        }
        lines.push(
          `Run times: started ${display.format(record.startedAt)}; updated ${display.format(record.updatedAt)}`
            + `${record.stoppedAt === undefined ? '' : `; stopped ${display.format(record.stoppedAt)}`}.`,
        )
        if (record.waitReason !== undefined) {
          lines.push(`Waiting for a Worker slot: ${record.waitReason}`)
        }
      }
      return {
        workspace: root,
        feature,
        ...(record === undefined
          ? {}
          : {
              run: {
                status: record.status,
                startedAt: record.startedAt,
                updatedAt: record.updatedAt,
                ...(record.stoppedAt === undefined ? {} : { stoppedAt: record.stoppedAt }),
                ...(record.stopReason === undefined ? {} : { stopReason: record.stopReason }),
                ...(record.stopTaskId === undefined ? {} : { stopTaskId: record.stopTaskId }),
                ...(record.stopMessage === undefined ? {} : { stopMessage: record.stopMessage }),
                planningSessionId: record.planningSessionId,
                maxConcurrent: record.maxConcurrent,
                ...(record.waitReason === undefined ? {} : { waitReason: record.waitReason }),
              },
            }),
        taskSummaries,
        ready,
        running,
        review,
        unfinished,
        runTriggers: [...intent.triggers],
        schedulability,
        message: lines.join('\n'),
      }
  }

  async function startWithFailureRecord(input: WorkspaceRunStartInput): Promise<WorkspaceRunResult> {
    const scope = orchestratorScopes.get(String(input.agent.id))
    try {
      return await runStart(input)
    } catch (error) {
      // A contract-tag refusal already recorded its own `contract-tag-missing`
      // need_you row inside runStart; do not overwrite it with a generic
      // run-start-failed row that no longer says which repository lacks which tag.
      const contractTagRefusal = error instanceof WorkspaceRunError && error.code === 'contract-tag-missing'
      if (scope !== undefined && !contractTagRefusal) {
        try {
          await recordOrchestratorFailure({
            workspace: scope.workspace,
            feature: scope.feature,
            kind: 'run-start-failed',
            message: errorText(error),
            grantId: scope.grantId,
            orchestrator: scope.sessionId,
            at: new Date().toISOString(),
          })
        } catch (recordError) {
          ctx.logger.warn('superagent: recording orchestrator start failure failed: %o', recordError)
        }
      }
      throw error
    }
  }

  /**
   * Stop the one active run of the caller's Workspace. The default is the
   * soft stop: no new Task is dispatched, the running Workers finish, and the
   * loop then ends. An explicit hard stop also cancels the running Worker
   * activations through the ancestor authority of the calling live Agent.
   */
  async function stopInternal(input: WorkspaceRunStopInput): Promise<WorkspaceRunStopResult> {
    input.signal?.throwIfAborted()
    const agent = input.agent
    const sessionId = String(agent.id)
    const mode: WorkspaceRunStopMode = input.mode ?? 'soft'
    if (mode !== 'soft' && mode !== 'hard') {
      throw new WorkspaceRunError(
        'invalid-stop-mode',
        `Unknown stop mode ${JSON.stringify(mode)}. Use "soft" (the default) or "hard".`,
        { mode },
      )
    }
    const scope = orchestratorScopes.get(sessionId)
    const root = scope === undefined
      ? await boundRoot(agent, input.signal, input.workspace)
      : await orchestratorGrantRoot(agent, scope.grantId, input.signal)
    const requestedFeature = typeof input.feature === 'string' ? input.feature.trim() : ''
    let control: ActiveRunControl | undefined
    if (requestedFeature === '') {
      const controls = [...activeRuns.values()].filter(candidate => candidate.workspace === root)
      if (controls.length > 1) {
        throw new WorkspaceRunError(
          'feature-required',
          `Multiple runs are active for this Workspace (${controls.map(candidate => candidate.feature).join(', ')}); `
            + 'name the feature to stop. Nothing was stopped.',
          { features: controls.map(candidate => candidate.feature) },
        )
      }
      control = controls[0]
    } else {
      control = activeRuns.get(workspaceRunStateKey(root, requestedFeature))
    }
    if (control === undefined) {
      return {
        workspace: root,
        ...(requestedFeature === '' ? {} : { feature: requestedFeature }),
        mode,
        stopRequested: false,
        message: requestedFeature === ''
          ? 'No run is active for this Workspace; nothing was stopped.'
          : `No run is active for feature ${requestedFeature} of this Workspace; nothing was stopped.`,
      }
    }
    if (!isOwnerOrAncestor(ctx, control, agent)) {
      throw new WorkspaceRunError(
        'stop-not-authorized',
        `Only the Session that owns run ${control.grantId} or an ancestor on its creation chain may stop it. `
          + `Session ${sessionId} is neither. Nothing was stopped.`,
        { owner: control.ownerSessionId, caller: sessionId, grantId: control.grantId },
      )
    }

    if (mode === 'hard' && control.stopMode !== 'hard') {
      control.stopMode = 'hard'
      control.stopRequestedAt = new Date().toISOString()
      control.stopRequestedBy = sessionId
      // Abort before interrupting so a Worker whose activation is not
      // published yet observes the hard stop when it checks its start signal.
      control.hardStop.abort()
      // A blocked waiting-integration start call observes this too.
      control.stopInterrupt.abort()
      const failures: string[] = []
      for (const workerId of [...control.runningWorkers]) {
        try {
          // Exact live ancestor authority: the Host refuses a caller that is
          // not on the Worker's creation chain.
          ctx.subagents.interrupt(SessionId(workerId), { kind: 'ancestor', agent })
        } catch (error) {
          failures.push(`${workerId}: ${errorText(error)}`)
        }
      }
      return {
        workspace: root,
        feature: control.feature,
        mode,
        stopRequested: true,
        message: `Hard stop requested by Session ${control.stopRequestedBy ?? sessionId} for feature ${control.feature}: no new Task will be dispatched; `
          + `${control.runningWorkers.size} running Worker activation(s) will be cancelled and their running Tasks `
          + 'will become blocked with the worktree, task-branch commits and scene preserved (never failed). '
          + (failures.length === 0 ? '' : `Some Worker interrupts could not be issued: ${failures.join('; ')}.`),
      }
    }

    if (control.stopMode === undefined) {
      control.stopMode = 'soft'
      control.stopRequestedAt = new Date().toISOString()
      control.stopRequestedBy = sessionId
    }
    // Interrupt a start call blocked on the integration queue; the loop then
    // observes the stop at its next checkpoint and finalizes as stopped.
    control.stopInterrupt.abort()
    const effective = control.stopMode
    return {
      workspace: root,
      feature: control.feature,
      mode: effective,
      stopRequested: true,
      message: effective === 'hard'
        ? `A hard stop is already requested for feature ${control.feature}; no new Task will be dispatched and the `
          + 'running Worker activations are being cancelled.'
        : `Soft stop requested by Session ${control.stopRequestedBy ?? sessionId} for feature ${control.feature}: no new Task will be dispatched; the `
          + `${control.runningWorkers.size} running Worker(s) are allowed to finish before the run ends.`,
    }
  }

  /**
   * Whether the orchestrator ever started its granted run.
   *
   * The in-memory scope is the fast path, but it is legitimately dropped when
   * the subagent activation disposes the orchestrator Session before
   * `activation.result` settles (the `agent/disposed` handler releases a scope
   * whose run is already terminal). The persisted run record and the started
   * grant survive that release, so a normally completed run is never mistaken
   * for an orchestrator that never started.
   */
  async function orchestratorRunStarted(
    workspace: string,
    feature: string,
    grantId: string,
    orchestratorId: string,
  ): Promise<boolean> {
    if (orchestratorScopes.get(orchestratorId)?.started === true) return true
    try {
      const record = (await store.read()).runs[workspaceRunStateKey(workspace, feature)]
      if (record !== undefined && record.grantId === grantId && record.owner === orchestratorId) return true
    } catch (error) {
      ctx.logger.warn('superagent: reading the run state for the orchestrator terminal check failed: %o', error)
    }
    try {
      const grant = (await grants.read()).grants[grantId]
      if (grant !== undefined && grant.startedAt !== undefined && grant.startedBy === orchestratorId) return true
    } catch (error) {
      ctx.logger.warn('superagent: reading the grant for the orchestrator terminal check failed: %o', error)
    }
    return false
  }

  /**
   * Revoke a grant whose orchestrator ended without ever starting the run.
   * Without this, an unstarted failed grant would keep the feature's single
   * active grant slot for 24 hours and the human could not re-authorize.
   */
  async function revokeUnstartedGrant(grantId: string, reason: string): Promise<void> {
    try {
      await grants.run(async (grantState) => {
        const grant = grantState.grants[grantId]
        if (grant !== undefined && grant.status === 'issued') {
          revokeRunGrant(grantState, grantId, { at: new Date().toISOString(), reason })
        }
      })
    } catch (error) {
      ctx.logger.warn('superagent: revoking unused orchestrator grant failed: %o', error)
    }
  }

  /**
   * Record what a person must know about the end of one orchestrator
   * activation: a model error, or a completed orchestrator that never started
   * its granted run. An orchestrator grant that never started is revoked so
   * the feature's single active-grant slot is free again.
   *
   * The first activation of a fixed Session is observed through its
   * `activation.result`; a Session resumed by a later delegate has no result
   * promise and calls this from the `subagent/end` lifecycle event instead.
   */
  async function observeOrchestratorTerminal(
    scope: OrchestratorScope,
    outcome: { stopReason: string; diagnostic?: string; closingText: string },
  ): Promise<void> {
    let started = false
    try {
      // The scope may be gone (the disposing Session released it before this
      // terminal observation); only the durable run/grant state can tell a
      // completed run from one that never started.
      started = await orchestratorRunStarted(scope.workspace, scope.feature, scope.grantId, scope.sessionId)
      if (outcome.stopReason !== 'completed') {
        const diagnostic = outcome.diagnostic === undefined || outcome.diagnostic === ''
          ? ''
          : `: ${outcome.diagnostic}`
        await recordOrchestratorFailure({
          workspace: scope.workspace,
          feature: scope.feature,
          kind: 'model-error',
          message: `Run orchestrator ${scope.sessionId} stopped with reason ${outcome.stopReason}${diagnostic}.`
            + (outcome.closingText === '' ? '' : ` Closing text: ${outcome.closingText}`),
          grantId: scope.grantId,
          orchestrator: scope.sessionId,
          at: new Date().toISOString(),
        })
      } else if (!started) {
        // A failed `start` may already have recorded the specific reason (for
        // example the Workspace check refusal) for this same orchestrator and
        // grant. Never replace that actionable message with this generic one.
        const existing = (await readOrchestratorFailures(scope.workspace)).find(row => (
          row.feature === scope.feature
          && row.orchestrator === scope.sessionId
          && row.grantId === scope.grantId
          && (row.kind === 'run-start-failed' || row.kind === 'contract-tag-missing')
        ))
        if (existing === undefined) {
          await recordOrchestratorFailure({
            workspace: scope.workspace,
            feature: scope.feature,
            kind: 'run-start-failed',
            message: `Run orchestrator ${scope.sessionId} finished without starting its granted run.`,
            grantId: scope.grantId,
            orchestrator: scope.sessionId,
            at: new Date().toISOString(),
          })
        }
      }
    } catch (error) {
      ctx.logger.warn('superagent: recording orchestrator model failure failed: %o', error)
    } finally {
      if (!started) {
        await revokeUnstartedGrant(scope.grantId, 'orchestrator-failed')
      }
      await releaseOrchestratorScopeIfSettled(scope.sessionId, scope.workspace, scope.feature, scope.grantId)
    }
  }

  /**
   * Observe the end of a reused orchestrator activation. `sendMessage`
   * returns only the accepted message id, so the `subagent/end` lifecycle
   * event is the terminal signal of the continuation it started: the same
   * stop reason and closing text the first activation's result carries.
   */
  function watchReusedOrchestratorEnd(scope: OrchestratorScope): void {
    let stop: (() => boolean) | undefined
    stop = ctx.on('subagent/end', (info) => {
      if (String(info.id) !== scope.sessionId) return
      const current = orchestratorScopes.get(scope.sessionId)
      if (current === undefined || current.grantId !== scope.grantId) return
      const dispose = stop
      stop = undefined
      dispose?.()
      void observeOrchestratorTerminal(scope, {
        stopReason: info.stopReason,
        closingText: assistantOutputText(info.lastAssistantMessage),
      }).catch((error: unknown) => {
        ctx.logger.warn('superagent: recording the reused orchestrator outcome failed: %o', error)
      })
    }, { global: true })
  }

  /**
   * Record on the matching batch item that the Host parsed a report state from
   * the orchestrator's final answer. The item lifecycle itself stays derived
   * from the run record; this marker is the Host-side proof that the report
   * path ran and is what `batch_status` shows.
   */
  async function recordBatchReport(
    scope: OrchestratorScope,
    state: OrchestratorReportState,
  ): Promise<void> {
    if (batches === undefined) return
    const at = new Date().toISOString()
    try {
      await batches.run(async (batchState) => {
        let changed = false
        for (const batch of Object.values(batchState.batches)) {
          for (const item of batch.items) {
            if (item.grantId !== scope.grantId) continue
            if (item.workspace !== scope.workspace || item.feature !== scope.feature) continue
            item.reportState = state
            item.reportedAt = at
            batch.updatedAt = at
            changed = true
          }
        }
        if (!changed) return
      })
    } catch (error) {
      ctx.logger.warn('superagent: recording the orchestrator report on the batch failed: %o', error)
    }
  }

  /**
   * Deliver one Host-parsed orchestrator report to the Session recorded as the
   * grant's authorizer.
   *
   * The report travels as one compact Host notification card on the shared
   * per-feature lane: the card keeps the parsed state, the grant and a bounded
   * preview of the orchestrator's closing text, while the authoritative run
   * state stays behind the `superagent_run` `status` read pointer. Delivery
   * goes through the ordinary Agent inbox of the authorizing Session, so queue
   * semantics are unchanged: the current turn is never steered, and a busy
   * controller receives the card on its next turn.
   */
  async function deliverOrchestratorReport(scope: OrchestratorScope, report: OrchestratorReport): Promise<void> {
    if (ctx.agents.get(SessionId(scope.authorizedBy)) === undefined) {
      ctx.logger.warn(
        'superagent: cannot deliver the report of orchestrator %s: the authorizing Session %s is not live',
        scope.sessionId,
        scope.authorizedBy,
      )
      return
    }
    try {
      const delivery = await orchestratorNotifications(ctx).toAuthorizer({
        sessionId: scope.authorizedBy,
        notification: orchestratorReportNotification({
          workspace: scope.workspace,
          feature: scope.feature,
          grantId: scope.grantId,
          report,
        }),
      })
      if (!delivery.delivered) {
        ctx.logger.warn(
          'superagent: delivering the report of orchestrator %s failed: %s',
          scope.sessionId,
          delivery.error ?? String(delivery.reason ?? 'unknown'),
        )
      }
    } catch (error) {
      ctx.logger.warn('superagent: delivering the orchestrator report failed: %o', error)
    }
  }

  /**
   * Whether the run this orchestrator owns is already terminal. An interim
   * final answer while the run is running or suspended is not a missing
   * report: the Host can still wake the same orchestrator under the grant.
   */
  async function orchestratorRunTerminal(scope: OrchestratorScope): Promise<boolean> {
    try {
      const record = (await store.read()).runs[workspaceRunStateKey(scope.workspace, scope.feature)]
      return record !== undefined
        && record.grantId === scope.grantId
        && record.owner === scope.sessionId
        && (record.status === 'completed'
          || record.status === 'stopped'
          || record.status === 'needs-decision')
    } catch (error) {
      ctx.logger.warn('superagent: reading the run state for the orchestrator report check failed: %o', error)
      return false
    }
  }

  /**
   * Handle the terminal answer of any orchestrator activation, including cold
   * resumes woken by a Host message. A valid `SUPERAGENT_REPORT` line is
   * delivered to the grant's authorizer and recorded on the batch. `waiting`
   * takes the same path; the controller records it only, as a self-healing
   * wait (no notification, no need_you row). With no valid line and a terminal
   * run, the Host records the `orchestrator-report-missing` need_you row
   * carrying the actual closing text; a model crash keeps its existing
   * model-error row.
   */
  async function handleOrchestratorEnd(info: SubagentRunEndInfo): Promise<void> {
    const scope = orchestratorScopes.get(String(info.id))
    if (scope === undefined) return
    // The first-finalisation standby activation ends before any run grant
    // exists: its placeholder scope has an empty grantId and no run to report.
    if (scope.grantId === '') return
    const text = assistantOutputText(info.lastAssistantMessage)
    const report = parseOrchestratorReport(text)
    if (report !== undefined) {
      await recordBatchReport(scope, report.state)
      await deliverOrchestratorReport(scope, report)
      return
    }
    if (info.stopReason !== 'completed') return
    if (!(await orchestratorRunTerminal(scope))) return
    try {
      await recordOrchestratorFailure({
        workspace: scope.workspace,
        feature: scope.feature,
        kind: 'report-missing',
        message: `orchestrator-report-missing: run orchestrator ${scope.sessionId} finished without a valid `
          + `SUPERAGENT_REPORT line. Closing text: ${text === '' ? '(empty)' : text}`,
        grantId: scope.grantId,
        orchestrator: scope.sessionId,
        at: new Date().toISOString(),
      })
    } catch (error) {
      ctx.logger.warn('superagent: recording the missing orchestrator report failed: %o', error)
    }
  }

  ctx.on('subagent/end', (info) => {
    void handleOrchestratorEnd(info).catch((error: unknown) => {
      ctx.logger.warn('superagent: handling the orchestrator terminal report failed: %o', error)
    })
  }, { global: true })

  // DSH cold-resumes a continuable child with `delivery: 'parent'`: after the
  // first finalisation spawned the fixed orchestrator with `delivery: 'caller'`,
  // every later `sendMessage` restoration makes the subagent runtime queue its
  // own `subagent-settled` notice (summary + the whole closing text) to the
  // Portfolio Controller just before it emits `subagent/end`. The Host then
  // follows up with the same answer as `superagent-orchestrator-report`, so
  // the controller would see the report twice. Mark such a notice when it is
  // inserted (the orchestrator scope still proves the sender and the closing
  // text parses as a report, so the Host will deliver that report), then drop
  // only the marked notice at the step boundary before it becomes a
  // `user/message`. A report-less closing answer keeps its DSH notice.
  const duplicatedOrchestratorNotices = new WeakSet<UserMessage>()
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (message.source.kind !== 'subagent-settled') return
    const scope = orchestratorScopes.get(String(message.source.senderSessionId))
    if (scope === undefined || scope.grantId === '') return
    // The notice is a list of text blocks: the summary, the closing-message
    // heading, then the closing text. A newline join restores the line the
    // report parser looks for (assistantOutputText joins blocks without one).
    const closingText = message.content
      .flatMap(block => block.type === 'text' ? [block.text] : [])
      .join('\n')
    if (parseOrchestratorReport(closingText) === undefined) return
    duplicatedOrchestratorNotices.add(message)
    // When the controller is busy the runtime steers the notice into
    // next-step. Drop that copy at insertion; waiting for `agent/pre-step`
    // leaves a window where the in-flight turn consumes the raw report before
    // the structured Host card arrives. A next-turn notice keeps the existing
    // pre-step filter, which also covers removal losing to a claim.
    if (agent.inbox.nextStep.some(candidate => candidate.id === message.id)) {
      agent.inbox.remove(message.id)
    }
  }, { global: true, prepend: true })

  ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const kept = decision.messages.filter(message => !duplicatedOrchestratorNotices.has(message as UserMessage))
    if (kept.length === decision.messages.length) return decision
    // Only when the settlement notice was the whole claimed batch is there no
    // real input to feed a step. Injected context that `next()` added to the
    // same decision (runtime-context, skill catalog, …) is not a user message,
    // so the empty decision closes the turn without a model call.
    const noticeOnly = messages.every(message => duplicatedOrchestratorNotices.has(message as UserMessage))
    for (const message of messages) duplicatedOrchestratorNotices.delete(message as UserMessage)
    if (noticeOnly) {
      // An empty decision returns before the driver's own pending-inbox check,
      // so a Host report that arrives while this step is being assembled would
      // stay parked. Wake again once this turn has reached idle.
      void agent.whenIdle().then(() => {
        if (agent.status === 'idle' && (agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0)) agent.wake()
      })
      return { ...decision, messages: [] }
    }
    return { ...decision, messages: kept }
  }, { global: true })

  /**
   * Release an orchestrator scope only when its run no longer needs a wake.
   * A run suspended in `waiting-integration` or `waiting-review` (or still
   * active) keeps its scope so the Host message can resume the same Session
   * under the same grant.
   */
  async function releaseOrchestratorScopeIfSettled(
    sessionId: string,
    workspace: string,
    feature: string,
    grantId: string,
  ): Promise<void> {
    // The fixed Session may already be delegated again under a fresh grant:
    // the end of the previous run's activation must not drop the new scope.
    const registered = orchestratorScopes.get(sessionId)
    if (registered !== undefined && registered.grantId !== grantId) return
    try {
      const record = (await store.read()).runs[workspaceRunStateKey(workspace, feature)]
      if (record !== undefined && record.grantId === grantId && record.owner === sessionId
        && (record.status === 'waiting-integration'
          || record.status === 'waiting-review'
          || record.status === 'running')) {
        return
      }
    } catch {
      // Release when the state cannot be read; the next start/wake re-registers.
    }
    orchestratorScopes.release(sessionId)
  }

  /**
   * Issue the Portfolio Controller's own grant for one (workspace, feature).
   * The controller's authority is the durable controller identity, not a
   * Session log: the Host still records the exact Workspace root on the grant,
   * and the orchestrator validates it through that root. There is no cwd
   * resolution and no consumed invocation.
   */
  async function issueControllerGrant(
    agent: Agent,
    root: string,
    feature: string,
    orchestrator: string,
  ): Promise<WorkspaceRunGrantIssueResult> {
    const sessionId = String(agent.id)
    const outcome = await grants.run(async (grantState) => (
      issueRunGrant(grantState, {
        workspace: root,
        feature,
        authorizedBy: sessionId,
        orchestrator,
        now: Date.now(),
      })
    ))
    if (!outcome.ok) {
      throw new WorkspaceRunError(outcome.code, outcome.message, outcome.details)
    }
    const grant: RunGrantRecord = outcome.grant
    return {
      workspace: root,
      feature,
      grantId: grant.id,
      authorizedBy: grant.authorizedBy,
      ...(grant.orchestrator === undefined ? {} : { orchestrator: grant.orchestrator }),
      issuedAt: grant.issuedAt,
      expiresAt: grant.expiresAt,
      status: grant.status,
      message: `Portfolio Controller Session ${sessionId} issued run grant ${grant.id} for Workspace ${root} `
        + `feature ${feature}${grant.orchestrator === undefined ? '' : ` for orchestrator Session ${grant.orchestrator}`}. `
        + `It expires at ${grant.expiresAt} unless the run starts first and is revoked when the run reaches a terminal state.`,
    }
  }

  /**
   * Bring the fixed orchestrator's next model step onto the caller's current
   * model before continuing it. A live Agent records the selection directly;
   * a cold one uses the subagent service's maintenance restore, which validates
   * the route and never changes the user's default model. An already identical
   * selection is left untouched so repeated delegates do not append another
   * `model/selection` event.
   * @param controller - live Portfolio Controller delegating the run.
   * @param orchestratorId - the feature's fixed orchestrator Session.
   * @param selection - the controller's current model choice, when it names one.
   * @param signal - cancellation for the maintenance restore.
   */
  async function syncFixedOrchestratorModel(
    controller: Agent,
    orchestratorId: SessionId,
    selection: Readonly<ModelSelection> | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    if (selection === undefined) return
    const live = ctx.agents.get(orchestratorId)
    if (live !== undefined) {
      if (sameModelSelection(live.model.current(), selection)) return
      live.model.select(selection)
      return
    }
    // Read the cold child's folded next choice before restoring it for
    // maintenance: a matching selection needs no write at all.
    try {
      const observation = await ctx.sessionQuery.observeSession(orchestratorId)
      try {
        if (sameModelSelection(observation.projections?.values.modelSelection?.next ?? undefined, selection)) return
      } finally {
        observation[Symbol.dispose]()
      }
    } catch (error) {
      ctx.logger.warn('superagent: reading the fixed orchestrator %s model before syncing it failed: %o', orchestratorId, error)
    }
    await ctx.subagents.selectModel(
      orchestratorId,
      selection,
      { kind: 'ancestor', agent: controller },
      signal,
    )
  }

  /** Whether an agent-preset selection failed because the Session already started a turn. */
  function presetSelectionLocked(error: unknown): boolean {
    return error !== null && typeof error === 'object' && 'code' in error
      && (error as { code?: unknown }).code === 'agent-preset/locked'
  }

  /**
   * Move an existing fixed orchestrator onto the workbench child preset when
   * it was recorded under the parent's preset (for example `standard`).
   *
   * DSH can re-compose a live Session only while no turn is running and none
   * has started under its recorded preset. When that is still possible the
   * live Agent is selected in place (its history is kept). A Session that
   * already started a turn is locked, and a cold Session would first have to
   * be resumed just to be re-selected, so the workbench rotates the fixed
   * record to a fresh Session id instead; the old Session stays in the store
   * and remains readable. A live Agent whose turn is still open is left alone
   * for this delegate so an in-flight grant keeps its Session; the next
   * delegate after it settles migrates.
   * @param input - current fixed record and feature identity.
   * @returns the record to reuse, possibly rotated to a fresh Session id.
   */
  async function syncFixedOrchestratorPreset(input: {
    record: FixedOrchestratorRecord
    workspace: string
    feature: string
  }): Promise<FixedOrchestratorRecord> {
    const preset = workbenchSubagentAgentPreset(ctx)
    if (preset === undefined) return input.record
    const sessionId = input.record.sessionId
    const recorded = await fixedOrchestratorRecordedPreset(ctx, sessionId)
    if (recorded === preset) return input.record
    const live = ctx.agents.get(SessionId(sessionId))
    if (live !== undefined) {
      const boundary = ctx.agents.turnBoundaryOf(live.session)
      if (boundary.openTurnStartSeq !== null) {
        ctx.logger.warn(
          'superagent: fixed orchestrator %s is still running a turn under preset %s; deferring the move to %s',
          sessionId,
          String(recorded ?? '(none)'),
          preset,
        )
        return input.record
      }
      try {
        await agentPresetSelection(ctx)?.select(live, preset)
        ctx.logger.info('superagent: selected preset %s on fixed orchestrator %s in place', preset, sessionId)
        return input.record
      } catch (error) {
        if (!presetSelectionLocked(error)) {
          ctx.logger.warn(
            'superagent: selecting preset %s on fixed orchestrator %s failed; rotating instead: %o',
            preset,
            sessionId,
            error,
          )
        }
      }
    }
    const rotated = await rotateFixedOrchestratorPresetSession({
      workspace: input.workspace,
      feature: input.feature,
      fromSessionId: sessionId,
    })
    if (rotated === undefined || rotated.sessionId === sessionId) {
      ctx.logger.warn('superagent: rotating fixed orchestrator %s for preset %s changed nothing', sessionId, preset)
      return input.record
    }
    ctx.logger.info(
      'superagent: rotated fixed orchestrator %s to %s to adopt preset %s (old Session stays readable)',
      sessionId,
      rotated.sessionId,
      preset,
    )
    return rotated
  }

  async function delegate(input: WorkspaceRunDelegateInput): Promise<WorkspaceRunDelegateResult> {
    input.signal?.throwIfAborted()
    const agent = input.agent
    const sessionId = String(agent.id)
    if (orchestratorScopes.has(sessionId)) {
      throw new WorkspaceRunError(
        'invalid-request',
        'An orchestrator Session cannot delegate another orchestrator. Call superagent_run action start with its grantId instead.',
      )
    }
    const controller = await isPortfolioControllerSession(sessionId)
    if (!controller) {
      await requireControllerAuthorization(agent, 'delegate')
    }
    const requested = typeof input.workspace === 'string' ? input.workspace.trim() : ''
    if (requested === '') {
      throw new WorkspaceRunError(
        'invalid-request',
        'The Portfolio Controller must name an explicit Workspace root for delegate; it is not bound to a Workspace and has no cwd to resolve from.',
      )
    }
    const root = await boundRoot(agent, input.signal, requested)
    const feature = await resolveFeature(root, input.feature)
    const listed = await tasks.list({
      agent,
      feature,
      workspace: root,
      ...signalOption(input.signal),
    })
    const planEntries = resolvePlanEntries(input.plan ?? [], feature, listed.tasks)

    // Depth budget: Portfolio Controller (0) -> orchestrator (1) -> Worker (2).
    // Refuse loudly when the Host budget is too small instead of spawning an
    // orchestrator whose every dispatch would fail later.
    const maxDepth = ctx.subagents.resolveMaxDepth()
    if (typeof maxDepth === 'number' && maxDepth < ORCHESTRATOR_MIN_SUBAGENT_DEPTH) {
      const message = `Cannot delegate the run to an orchestrator: the orchestrator sits at subagent delegation depth 1 `
        + `and must dispatch Workers at depth 2, but Host setting subagent.maxDepth is ${maxDepth}. `
        + `Raise subagent.maxDepth to at least ${ORCHESTRATOR_MIN_SUBAGENT_DEPTH} `
        + '(for example in the profile cordis.patch.yml) and retry.'
      try {
        await recordOrchestratorFailure({
          workspace: root,
          feature,
          kind: 'launch-failed',
          message,
          at: new Date().toISOString(),
        })
      } catch (recordError) {
        ctx.logger.warn('superagent: recording orchestrator launch failure failed: %o', recordError)
      }
      throw new WorkspaceRunError('subagent-depth-insufficient', message, {
        maxDepth,
        required: ORCHESTRATOR_MIN_SUBAGENT_DEPTH,
      })
    }

    // Legacy session history: adopt this feature's most recently used
    // orchestrator as its fixed Session and archive the older orchestrators
    // and their Worker Sessions before the fixed record is read. Running the
    // migration here also covers a Host whose startup migration already ran
    // or whose legacy grants were written afterwards; it checks the Host
    // archive set first, so a repeated call archives nothing twice. A
    // migration failure must never block the delegate itself.
    try {
      await rt.workspace.migrateLegacySessions({ workspace: root, feature })
    } catch (error) {
      ctx.logger.warn('superagent: migrating legacy orchestrator sessions for %s failed: %o', feature, error)
    }

    // One fixed orchestrator Session per feature. Its first finalisation
    // already spawned and named it as a child of the Portfolio Controller;
    // a feature with no such hook materialises it on demand here. Either way
    // every delegate issues its own fresh grant for that same Session.
    const fixed = await ensureFixedOrchestratorSession({
      workspace: root,
      feature,
      sessionId: String(SessionId(randomUUID())),
    })
    // Re-compose an existing fixed Session onto the workbench child preset
    // (or rotate it to a fresh Session when DSH reports the old one locked).
    let fixedRecord = fixed.record
    try {
      fixedRecord = await syncFixedOrchestratorPreset({ record: fixedRecord, workspace: root, feature })
    } catch (error) {
      ctx.logger.warn('superagent: aligning the fixed orchestrator preset for %s failed: %o', feature, error)
    }
    const orchestratorId = fixedRecord.sessionId
    const controllerModel = agent.model.current()
    const controllerModelOptions = agentModelOptions(agent)
    const issued = await issueControllerGrant(agent, root, feature, orchestratorId)
    const name = await pinFixedOrchestratorName({
      workspace: root,
      feature,
      sessionId: orchestratorId,
      name: fixedRecord.name ?? orchestratorSessionName(feature, orchestratorId),
    })
    // The fixed Session is created at first finalisation in the normal flow.
    // A record without spawnedAt is the legacy on-demand fallback. Guard that
    // fallback against a Session that already exists anyway (a previous
    // spawn whose bookkeeping write failed, or a legacy record raced by the
    // finalisation hook): reuse its catalog entry instead of spawning a
    // duplicate child with the same childId.
    let materialised = fixedRecord.spawnedAt !== undefined
    if (!materialised) {
      try {
        const rows = await ctx.subagents.listDescendants(agent.id)
        materialised = rows.some(row => row.kind === 'child' && String(row.id) === orchestratorId)
      } catch (error) {
        ctx.logger.warn('superagent: checking the controller catalog for fixed orchestrator %s failed: %o', orchestratorId, error)
      }
      if (materialised) {
        try {
          await markFixedOrchestratorSpawned({ workspace: root, feature, sessionId: orchestratorId })
        } catch (error) {
          ctx.logger.warn('superagent: recording an existing fixed orchestrator Session as spawned failed: %o', error)
        }
      }
    }
    const delegatedPlan = JSON.parse(JSON.stringify(input.plan ?? [])) as WorkspaceRunTaskPlan[]
    // The Host delivers the orchestrator's final-answer report to the Session
    // recorded as the grant's authorizer (the Portfolio Controller for a batch
    // run, the Portfolio Controller); the orchestrator prompt
    // never names or addresses a recipient.
    const scope: OrchestratorScope = {
      sessionId: orchestratorId,
      workspace: root,
      feature,
      grantId: issued.grantId,
      authorizedBy: issued.authorizedBy,
      name,
      plan: delegatedPlan,
      startedAt: new Date().toISOString(),
      started: false,
    }
    // This prompt is this Session's FIRST activation when the on-demand
    // fallback materialises it below, so it carries the whole role and report
    // contract once, followed by this run's grant facts and the one loop action
    // (`orchestratorPrompt`). A reused Session never receives it again: the
    // delegate wakes it with the compact start card instead, so the contract is
    // delivered exactly once on every first-start path.
    const prompt = [{
      type: 'text',
      text: orchestratorPrompt({
        feature,
        grantId: issued.grantId,
        workspace: root,
        taskCount: planEntries.size,
      }),
    }] as ContentBlock[]

    /** Undo a delegate that could not spawn or resume its orchestrator. */
    async function failOrchestratorLaunch(cause: unknown): Promise<never> {
      orchestratorScopes.release(orchestratorId)
      try {
        await grants.run(async (grantState) => {
          revokeRunGrant(grantState, issued.grantId, {
            at: new Date().toISOString(),
            reason: 'orchestrator-launch-failed',
          })
        })
      } catch (revokeError) {
        ctx.logger.warn('superagent: revoking grant after orchestrator launch failure failed: %o', revokeError)
      }
      const message = `The run orchestrator could not be launched: ${errorText(cause)}. `
        + `Run grant ${issued.grantId} was revoked; ask the Portfolio Controller to delegate the run again.`
      try {
        await recordOrchestratorFailure({
          workspace: root,
          feature,
          kind: 'launch-failed',
          message,
          grantId: issued.grantId,
          orchestrator: orchestratorId,
          at: new Date().toISOString(),
        })
      } catch (recordError) {
        ctx.logger.warn('superagent: recording orchestrator launch failure failed: %o', recordError)
      }
      throw new WorkspaceRunError('orchestrator-launch-failed', message, {
        grantId: issued.grantId,
        orchestrator: orchestratorId,
      })
    }

    if (materialised) {
      // Reuse: carry the controller's current model onto the existing fixed
      // Session before the new grant prompt can wake its next model step.
      try {
        await syncFixedOrchestratorModel(
          agent,
          SessionId(orchestratorId),
          controllerModel,
          input.signal ?? new AbortController().signal,
        )
      } catch (error) {
        return await failOrchestratorLaunch(error)
      }
      orchestratorScopes.register(scope)
    }

    if (!materialised) {
      orchestratorScopes.register(scope)
      // First materialisation of this feature's fixed orchestrator (the
      // on-demand fallback: no first-finalisation hook ran for this feature):
      // spawn the Session with the reserved id, as the controller's child.
      const agentPreset = workbenchSubagentAgentPreset(ctx)
      let activation
      try {
        activation = await ctx.subagents.startActivation({
          provider: 'spawn',
          label: orchestratorActivationLabel(ctx, feature),
          name,
          childId: SessionId(orchestratorId),
          parent: agent,
          signal: new AbortController().signal,
          // DSH's AGENTS.md chain follows the Session cwd: the feature directory
          // lets the orchestrator load the feature-level instructions next to the
          // Workspace-level file. Workspace resolution stays on the grant root
          // (withOrchestratorWorkspaceBinding) and the Worker cwd is unchanged.
          cwd: orchestratorWorkingDirectory(root, feature),
          prompt,
          delivery: 'caller',
          ...(agentPreset === undefined ? {} : { agentPreset }),
          ...(controllerModelOptions === undefined ? {} : { agentOptions: controllerModelOptions }),
          ...(typeof maxDepth === 'number' ? { maxDepth } : {}),
        })
      } catch (error) {
        return await failOrchestratorLaunch(error)
      }
      try {
        await markFixedOrchestratorSpawned({ workspace: root, feature, sessionId: orchestratorId })
      } catch (error) {
        ctx.logger.warn('superagent: recording that the fixed orchestrator session was spawned failed: %o', error)
      }

      // Observe the orchestrator's terminal outcome without making the
      // Portfolio Controller wait for it. A model error, or an orchestrator
      // that finishes without starting its granted run, becomes a derived
      // need-you row.
      void activation.result.then(async (result) => {
        await observeOrchestratorTerminal(scope, {
          stopReason: String(result.stopReason),
          ...(result.diagnostic === undefined ? {} : { diagnostic: result.diagnostic }),
          closingText: assistantOutputText(result.output),
        })
      }, async (error) => {
        await observeOrchestratorTerminal(scope, {
          stopReason: 'error',
          diagnostic: errorText(error),
          closingText: '',
        })
      })
    } else {
      // The fixed Session already exists: wake it with the new grant instead
      // of spawning a second orchestrator, and do not repeat the role
      // contract it received from its first activation. The start card
      // reaches it through the authorizing Controller's subagent tree and
      // cold-resumes a settled Session under the same identity; `sendMessage`
      // is non-steering for a busy Session.
      try {
        const delivery = await orchestratorNotifications(ctx).toOrchestrator({
          sender: agent,
          sessionId: orchestratorId,
          notification: orchestratorStartNotification({
            workspace: root,
            feature,
            grantId: issued.grantId,
            taskCount: planEntries.size,
          }),
          signal: new AbortController().signal,
        })
        if (!delivery.delivered) {
          throw new Error(delivery.error
            ?? `the Host notification carrying the run grant was not delivered (${delivery.reason ?? 'unknown'})`)
        }
      } catch (error) {
        return await failOrchestratorLaunch(error)
      }
      watchReusedOrchestratorEnd(scope)
    }

    return {
      workspace: root,
      feature,
      grantId: issued.grantId,
      authorizedBy: issued.authorizedBy,
      orchestrator: orchestratorId,
      orchestratorName: name,
      issuedAt: issued.issuedAt,
      expiresAt: issued.expiresAt,
      status: 'delegated',
      message: `Delegated the run for feature ${feature} to orchestrator Session ${orchestratorId} (${name}) `
        + `under run grant ${issued.grantId}. The authorizing Session is free immediately; the orchestrator runs the same `
        + 'superagent_run Host loop in its own Session and the grant is revoked when that run reaches a terminal state.',
    }
  }

  return {
    start: startWithFailureRecord,
    status: statusInternal,
    issueGrant: issueGrantInternal,
    delegate,
    stop: stopInternal,
    recoverWaitingIntegrationRuns,
  }
}
