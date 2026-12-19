/**
 * Orchestrator-facing run operations: grant issue/status/stop/delegate,
 * suspended-run wake messages, and orchestrator terminal report handling.
 *
 * Responsibility: the Session-facing API around a run (including the
 * delegated orchestrator's scope, reports and failure rows). The run loop
 * itself stays in `run-lifecycle.ts`.
 */

import { randomUUID } from 'node:crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentRunEndInfo } from '@deepseek-ai/dsh-subagent'
import type { IntegrationQueueRequest } from '../integration-queue.js'
import { issueRunGrant, revokeRunGrant } from '../run-grant.js'
import type { RunGrantRecord } from '../run-grant.js'
import { resolveTimeDisplay } from '../time-display.js'
import { workspaceRunStateKey } from '../workspace-run.js'
import type { WorkspaceRunRecord } from '../workspace-run.js'
import {
  ORCHESTRATOR_MIN_SUBAGENT_DEPTH,
  assistantOutputText,
  createOrchestratorReportMessage,
  orchestratorPrompt,
  orchestratorScopes,
  orchestratorSessionName,
  orchestratorWorkingDirectory,
  parseOrchestratorReport,
  readOrchestratorFailures,
  recordOrchestratorFailure,
  renderOrchestratorReport,
} from '../orchestrator.js'
import type { OrchestratorReport, OrchestratorReportState, OrchestratorScope } from '../orchestrator.js'
import { orchestratorActivationLabel } from '../subagent-labels.js'
import { portfolioControllerScopes } from '../portfolio-controller.js'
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
  latestInvocationSeq,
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
  const { boundRoot, orchestratorGrantRoot } = authority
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
      authorizedBy: record.mainSessionId,
      name: orchestratorSessionName(record.feature, record.grantId),
      plan: record.plan ?? [],
      startedAt: record.startedAt,
      started: true,
    })
  }

  /**
   * The Host wake-up for a suspended orchestrator run.
   *
   * The submission of the integration queue request recorded the orchestrator
   * Session as its `submitter`. When that request reaches a terminal status
   * and the run is persisted as `waiting-integration`, the Host sends that
   * Session a message telling it to call `superagent_run` start again under
   * the SAME grant. The message is sent through the subagent tree (from the
   * live main Session, the tree root) so a settled, cold orchestrator Session
   * is resumed as well.
   */
  async function wakeSuspendedRun(request: IntegrationQueueRequest): Promise<void> {
    try {
      const state = await store.read()
      const record = state.runs[workspaceRunStateKey(request.workspace, request.feature)]
      if (record === undefined || record.status !== 'waiting-integration') return
      if (record.owner !== request.submitter) return
      const progress = record.progress
      if (progress === undefined || !progress.pending.some(op => op.requestId === request.id)) return
      if (record.grantId === undefined) return
      const grant = (await grants.read()).grants[record.grantId]
      if (grant === undefined || grant.orchestrator === undefined || grant.orchestrator !== record.owner) return
      // A wake is already on its way for this suspension; a second terminal
      // request must not send a second message.
      if ((progress.wokenRequestIds ?? []).length > 0) return
      const outcome = request.result?.message ?? request.result?.outcome ?? request.status
      const text = [
        `The integration queue request ${request.id} for Task ${request.task} (${request.kind}) finished with status ${request.status}.`,
        `Result: ${outcome}`,
        `The Superagent run for feature ${record.feature} is still suspended in waiting-integration under the same run grant ${record.grantId}.`,
        `Call superagent_run with {"action": "start", "grantId": ${JSON.stringify(record.grantId)}} to continue under that same grant. Do not issue a new grant.`,
        'The queue result has already been applied to the Ticket; do not repeat the integration or dispatch a Worker again.',
      ].join('\n')
      // Record the wake before sending, so concurrent terminal notifications
      // cannot both deliver one. Clear it again if delivery itself failed.
      await store.run(async (runState) => {
        const current = runState.runs[workspaceRunStateKey(request.workspace, request.feature)]
        if (current === undefined || current.status !== 'waiting-integration') return
        if (current.owner !== request.submitter || current.grantId !== record.grantId) return
        if (current.progress === undefined) return
        current.progress.wokenRequestIds = [...new Set([...(current.progress.wokenRequestIds ?? []), request.id])]
        current.updatedAt = new Date().toISOString()
      })
      ensureSuspendedOrchestratorScope(record, grant)
      const mainAgent = ctx.agents.get(SessionId(record.mainSessionId))
      if (mainAgent === undefined) {
        ctx.logger.warn('superagent: cannot wake the suspended run orchestrator %s: the authorizing main Session is not live', record.owner)
        return
      }
      await ctx.subagents.sendMessage(
        mainAgent,
        SessionId(record.owner),
        [{ type: 'text', text }],
        { signal: new AbortController().signal },
      )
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

  async function issueGrantInternal(input: WorkspaceRunGrantIssueInput): Promise<WorkspaceRunGrantIssueResult> {
      input.signal?.throwIfAborted()
      const agent = input.agent
      const root = await boundRoot(agent, input.signal)
      const sessionId = String(agent.id)
      const invocationSeq = await latestInvocationSeq(ctx, agent)
      if (invocationSeq === undefined) {
        throw new WorkspaceRunError(
          'explicit-invocation-required',
          'A run grant is issued only after the human explicitly invokes /workspace-run or /workspace-implement-spec in this Session. '
            + 'The model cannot issue a grant on its own; ask the human to invoke /workspace-run or /workspace-implement-spec.',
        )
      }
      const feature = await resolveFeature(root, input.feature)
      const orchestrator = typeof input.orchestrator === 'string' && input.orchestrator.trim() !== ''
        ? input.orchestrator.trim()
        : undefined
      const now = Date.now()
      const outcome = await grants.run(async (grantState) => {
        const runState = await store.read()
        const consumed = runState.sessions[sessionId]?.consumedInvocationSeq ?? 0
        if (invocationSeq <= consumed) {
          return {
            ok: false as const,
            code: 'explicit-invocation-required' as const,
            message: 'This explicit run invocation was already consumed by an issued grant. '
              + 'A new run grant requires a new explicit human invocation of /workspace-run or /workspace-implement-spec.',
            details: { invocationSeq, consumedInvocationSeq: consumed },
          }
        }
        const issued = issueRunGrant(grantState, {
          workspace: root,
          feature,
          authorizedBy: sessionId,
          ...(orchestrator === undefined ? {} : { orchestrator }),
          invocationSeq,
          now,
        })
        if (!issued.ok) return issued
        await store.run(async (runStateToUpdate) => {
          const current = runStateToUpdate.sessions[sessionId]?.consumedInvocationSeq ?? 0
          if (invocationSeq <= current) {
            throw new WorkspaceRunError(
              'explicit-invocation-required',
              'This explicit run invocation was consumed by another grant issuance. '
                + 'A new run grant requires a new explicit human invocation of /workspace-run or /workspace-implement-spec.',
              { invocationSeq, consumedInvocationSeq: current },
            )
          }
          runStateToUpdate.sessions[sessionId] = { consumedInvocationSeq: invocationSeq }
        })
        return issued
      })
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
        message: `Issued run grant ${grant.id} for feature ${feature}, authorized by main Session ${sessionId}`
          + `${grant.orchestrator === undefined ? '' : ` for orchestrator Session ${grant.orchestrator}`}. `
          + `It expires at ${grant.expiresAt} unless the run starts first and is revoked when the run reaches a terminal state. `
          + 'Pass this grantId to a start action for this Workspace feature.',
      }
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
      const unfinished = taskSummaries.filter(task => task.execution !== 'done').map(task => task.id)
      const lines = [
        `Feature ${feature}: ${ready.length} ready, ${running.length} running, ${review.length} waiting for integration, `
          + `${unfinished.length} unfinished Task(s).`,
      ]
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
                mainSessionId: record.mainSessionId,
                maxConcurrent: record.maxConcurrent,
                ...(record.waitReason === undefined ? {} : { waitReason: record.waitReason }),
              },
            }),
        taskSummaries,
        ready,
        running,
        review,
        unfinished,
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
      ? await boundRoot(agent, input.signal)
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
   * grant's authorizer. The Host queues a normal user message with the plugin
   * report source, which wakes that Session without the orchestrator holding
   * any messaging tool.
   */
  function deliverOrchestratorReport(scope: OrchestratorScope, report: OrchestratorReport): void {
    const authorizer = ctx.agents.get(SessionId(scope.authorizedBy))
    if (authorizer === undefined) {
      ctx.logger.warn(
        'superagent: cannot deliver the report of orchestrator %s: the authorizing Session %s is not live',
        scope.sessionId,
        scope.authorizedBy,
      )
      return
    }
    try {
      authorizer.followup(createOrchestratorReportMessage(
        renderOrchestratorReport(report, {
          workspace: scope.workspace,
          feature: scope.feature,
          grantId: scope.grantId,
        }),
        { state: report.state, grantId: scope.grantId },
      ))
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
   * delivered to the grant's authorizer and recorded on the batch. With no
   * valid line and a terminal run, the Host records the
   * `orchestrator-report-missing` need_you row carrying the actual closing
   * text; a model crash keeps its existing model-error row.
   */
  async function handleOrchestratorEnd(info: SubagentRunEndInfo): Promise<void> {
    const scope = orchestratorScopes.get(String(info.id))
    if (scope === undefined) return
    const text = assistantOutputText(info.lastAssistantMessage)
    const report = parseOrchestratorReport(text)
    if (report !== undefined) {
      await recordBatchReport(scope, report.state)
      deliverOrchestratorReport(scope, report)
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
   * /workspace-run invocation in its Session log: the Host still records the
   * exact Workspace root on the grant, and the orchestrator validates it
   * through that root. There is no cwd resolution and no consumed invocation.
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
    const controller = portfolioControllerScopes.has(sessionId)
    let root: string
    if (controller) {
      const requested = typeof input.workspace === 'string' ? input.workspace.trim() : ''
      if (requested === '') {
        throw new WorkspaceRunError(
          'invalid-request',
          'The Portfolio Controller must name an explicit Workspace root for delegate; it is not bound to a Workspace and has no cwd to resolve from.',
        )
      }
      root = await boundRoot(agent, input.signal, requested)
    } else {
      root = await boundRoot(agent, input.signal)
      const invocationSeq = await latestInvocationSeq(ctx, agent)
      if (invocationSeq === undefined) {
        throw new WorkspaceRunError(
          'explicit-invocation-required',
          'A run grant is issued only after the human explicitly invokes /workspace-run or /workspace-implement-spec in this Session. '
            + 'The model cannot issue a grant on its own; ask the human to invoke /workspace-run or /workspace-implement-spec.',
        )
      }
    }
    const feature = await resolveFeature(root, input.feature)
    const listed = await tasks.list({
      agent,
      feature,
      ...(controller ? { workspace: root } : {}),
      ...signalOption(input.signal),
    })
    const planEntries = resolvePlanEntries(input.plan ?? [], feature, listed.tasks)

    // Depth budget: main Session (0) -> orchestrator (1) -> Worker (2).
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

    const orchestratorId = String(SessionId(randomUUID()))
    const issued = controller
      ? await issueControllerGrant(agent, root, feature, orchestratorId)
      : await issueGrantInternal({
        agent,
        ...(input.feature === undefined ? {} : { feature: input.feature }),
        orchestrator: orchestratorId,
        ...signalOption(input.signal),
      })
    const name = orchestratorSessionName(feature, issued.grantId)
    const delegatedPlan = JSON.parse(JSON.stringify(input.plan ?? [])) as WorkspaceRunTaskPlan[]
    // The Host delivers the orchestrator's final-answer report to the Session
    // recorded as the grant's authorizer (the Portfolio Controller for a batch
    // run, the main Session for a direct delegate); the orchestrator prompt
    // never names or addresses a recipient.
    orchestratorScopes.register({
      sessionId: orchestratorId,
      workspace: root,
      feature,
      grantId: issued.grantId,
      authorizedBy: issued.authorizedBy,
      name,
      plan: delegatedPlan,
      startedAt: new Date().toISOString(),
      started: false,
    })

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
        prompt: [{
          type: 'text',
          text: orchestratorPrompt({
            feature,
            grantId: issued.grantId,
            workspace: root,
            taskCount: planEntries.size,
          }),
        }] as ContentBlock[],
        delivery: 'caller',
        ...(typeof maxDepth === 'number' ? { maxDepth } : {}),
      })
    } catch (error) {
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
      const message = `The run orchestrator could not be launched: ${errorText(error)}. `
        + `Run grant ${issued.grantId} was revoked; re-authorize the run with a new /workspace-run invocation.`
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

    // Observe the orchestrator's terminal outcome without making the main
    // Session wait for it. A model error, or an orchestrator that finishes
    // without starting its granted run, becomes a derived need-you row.
    void activation.result.then(async (result) => {
      // The scope may be gone (the disposing Session released it before this
      // terminal observation); only the durable run/grant state can tell a
      // completed run from one that never started.
      let started = false
      try {
        started = await orchestratorRunStarted(root, feature, issued.grantId, orchestratorId)
        if (result.stopReason !== 'completed') {
          const diagnostic = result.diagnostic === undefined || result.diagnostic === ''
            ? ''
            : `: ${result.diagnostic}`
          const closing = assistantOutputText(result.output)
          await recordOrchestratorFailure({
            workspace: root,
            feature,
            kind: 'model-error',
            message: `Run orchestrator ${orchestratorId} stopped with reason ${result.stopReason}${diagnostic}.`
              + (closing === '' ? '' : ` Closing text: ${closing}`),
            grantId: issued.grantId,
            orchestrator: orchestratorId,
            at: new Date().toISOString(),
          })
        } else if (!started) {
          // A failed `start` may already have recorded the specific reason (for
          // example the Workspace check refusal) for this same orchestrator.
          // Never replace that actionable message with this generic one.
          const existing = (await readOrchestratorFailures(root)).find(row => (
            row.feature === feature
            && row.orchestrator === orchestratorId
            && (row.kind === 'run-start-failed' || row.kind === 'contract-tag-missing')
          ))
          if (existing === undefined) {
            await recordOrchestratorFailure({
              workspace: root,
              feature,
              kind: 'run-start-failed',
              message: `Run orchestrator ${orchestratorId} finished without starting its granted run.`,
              grantId: issued.grantId,
              orchestrator: orchestratorId,
              at: new Date().toISOString(),
            })
          }
        }
      } catch (error) {
        ctx.logger.warn('superagent: recording orchestrator model failure failed: %o', error)
      } finally {
        if (!started) {
          await revokeUnstartedGrant(issued.grantId, 'orchestrator-failed')
        }
        await releaseOrchestratorScopeIfSettled(orchestratorId, root, feature, issued.grantId)
      }
    }, async (error) => {
      let started = false
      try {
        started = await orchestratorRunStarted(root, feature, issued.grantId, orchestratorId)
        await recordOrchestratorFailure({
          workspace: root,
          feature,
          kind: 'model-error',
          message: `Run orchestrator ${orchestratorId} failed: ${errorText(error)}.`,
          grantId: issued.grantId,
          orchestrator: orchestratorId,
          at: new Date().toISOString(),
        })
      } catch (recordError) {
        ctx.logger.warn('superagent: recording orchestrator model failure failed: %o', recordError)
      } finally {
        if (!started) {
          await revokeUnstartedGrant(issued.grantId, 'orchestrator-failed')
        }
        await releaseOrchestratorScopeIfSettled(orchestratorId, root, feature, issued.grantId)
      }
    })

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
  }
}
