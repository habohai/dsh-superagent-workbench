/**
 * Run lifecycle and state machine for one explicit run start.
 *
 * Responsibility: bound-root + grant validation before the lease, run record
 * creation/resume, state initialisation, the deterministic dispatch loop, the
 * overall-review completion gate and the terminal finalize/cleanup path.
 * Worker dispatch, integration-queue consumption, lease/capacity and
 * orchestrator grant surfaces live in their own domain modules.
 */

import type {} from '@deepseek-ai/dsh-session-query'
import { delegationDepthOf } from '@deepseek-ai/dsh-subagent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { finalReviewStateKey } from '../final-review.js'
import { featureRunIntent, partitionFinalisedTasks } from '../task-operations.js'
import type { TaskView } from '../task-operations.js'
import { parseTicketWriteScope, writeScopeOverlapFile } from '../task-tickets.js'
import type { WorkspaceRunActivityLease } from '../workspace-run-activity.js'
import { checkContractTags } from '../contract-tags.js'
import {
  expireRunGrants,
  revokeRunGrant,
  validateRunGrantStart,
} from '../run-grant.js'
import type { RunGrantRecord } from '../run-grant.js'
import { workspaceRunStateKey } from '../workspace-run.js'
import {
  DEFAULT_SCHEDULING_WAKE_INTERVAL_MS,
  absorbTicketFrontier,
  consumeSchedulingWake,
  createSchedulingWakeTicker,
  deriveTaskPlanFromTicketFile,
  diffSchedulingSnapshots,
  readSchedulingGraphSnapshot,
  planWaitingStop,
  readSchedulingWake,
  recordSchedulingWake,
  registerSchedulingWakeWaiter,
  schedulingWakeKey,
} from '../scheduling-wake.js'
import type { AbsorbableTicket, SchedulingGraphSnapshot } from '../scheduling-wake.js'
import { inspectWorkspaceLayout } from '../workspace-layout.js'
import type {
  WorkspaceRunPendingRequest,
  WorkspaceRunProgress,
  WorkspaceRunRecord,
  WorkspaceRunStatus,
} from '../workspace-run.js'
import {
  ORCHESTRATOR_MIN_SUBAGENT_DEPTH,
  clearOrchestratorFailures,
  orchestratorScopes,
  recordOrchestratorFailure,
  restoreOrchestratorScope,
} from '../orchestrator.js'
import type { WorkspaceRunStartInput, WorkspaceRunResult, WorkspaceRunTaskResult, WorkspaceRunRuntime, ActiveRunControl, StopState, SettledDispatch } from './contracts.js'
import { WorkspaceRunError } from './contracts.js'
import {
  dispatchablePendingTasks,
  emptyRunProgress,
  errorText,
  isIntegratedTask,
  noProgressableWorkStop,
  noReadyTasksStopMessage,
  normalizeRunProgress,
  resolveFeature,
  resolvePlanEntries,
  sameTaskIdSet,
  signalOption,
} from './plan.js'
import type { RunReviewGate } from './plan.js'
import { acquireRunLease, resolveRunCapacity, startRunHeartbeat } from './lease-capacity.js'
import { registerLiveRunControl, stopStateAtCheckpoint, unregisterLiveRunControl } from './run-control.js'
import { createRunStateHelpers } from './run-state.js'
import type { WorkspaceRunExecution } from './run-state.js'
import { createWorkerDispatch } from './worker-dispatch.js'
import { createIntegrationQueue } from './integration-queue.js'
import type { createGrantAuthority } from './grant-authority.js'

/** Resolved grant-authority helpers bound to this runtime. */
type GrantAuthority = ReturnType<typeof createGrantAuthority>

/**
 * Repository slots a Worker may be given: listed, existing Git worktrees that
 * are not `reference` (read-only) rows. Derivation maps a ticket write scope
 * onto exactly these slots; nothing is guessed beyond them.
 * @param root - absolute Workspace root.
 * @returns the writable slot names, sorted.
 */
async function writableRepoSlots(root: string): Promise<string[]> {
  const layout = await inspectWorkspaceLayout(root)
  return layout.repos
    .filter(repo => repo.listed && repo.isWorktree && repo.type !== 'reference')
    .map(repo => repo.slot)
    .sort((left, right) => left.localeCompare(right))
}

/**
 * Build the run-lifecycle entry point for one operations runtime.
 * @param rt - resolved Host dependencies and shared control map.
 * @param authority - grant/root authorization helpers.
 */
export function createRunLifecycle(rt: WorkspaceRunRuntime, authority: GrantAuthority) {
  const { ctx, tasks, store, reviews, grants, activity, heartbeatIntervalMs, activeRuns, integration } = rt
  const { boundRoot, orchestratorGrantRoot, delegatedPlanFor, requireControllerAuthorization } = authority

  async function runStart(input: WorkspaceRunStartInput): Promise<WorkspaceRunResult> {
      input.signal?.throwIfAborted()
      const agent = input.agent
      const sessionId = String(agent.id)
      // The in-memory scope is process memory: a Host restart, a settle race
      // or a suspension boundary can drop it while this Session is still the
      // run's orchestrator. Re-derive it from the durable grant by agent id
      // before deciding this call is a non-orchestrator start.
      const orchestratorScope = orchestratorScopes.get(sessionId)
        ?? (agent.session.header.origin === 'subagent' ? await restoreOrchestratorScope(sessionId) : undefined)
      if (orchestratorScope === undefined) {
        // The direct "main" path is the Portfolio Controller's alone now. A
        // Domain Lead cannot authorize a run, even with an old grant.
        await requireControllerAuthorization(agent, 'start')
      }
      const root = orchestratorScope === undefined
        ? await boundRoot(agent, input.signal)
        : await orchestratorGrantRoot(agent, input.grantId, input.signal)
      const requestedFeature = orchestratorScope === undefined
        ? input.feature
        : (input.feature ?? orchestratorScope.feature)
      const requestedPlan = orchestratorScope === undefined
        ? (input.plan ?? [])
        : delegatedPlanFor(orchestratorScope, input.plan)
      // Resolve the feature before the lease: the lease is feature-level
      // (Workspace root + feature), so different features of one Workspace
      // can run in parallel while the same feature still allows one run.
      const feature = await resolveFeature(root, requestedFeature)

      // A run suspended in `waiting-integration` or `waiting-review` may resume
      // under its SAME started grant after the Host wake message. Only that
      // exact persisted state (same grant, same owner) re-opens start
      // validation; any other second start of a started grant stays
      // `grant-already-started`.
      const suspendedResume = typeof input.grantId === 'string'
        ? await (async () => {
            const candidate = (await grants.read()).grants[input.grantId!.trim()]
            if (candidate === undefined || candidate.status !== 'started') return false
            const record = (await store.read()).runs[workspaceRunStateKey(candidate.workspace, candidate.feature)]
            return record !== undefined
              && (record.status === 'waiting-integration' || record.status === 'waiting-review')
              && record.grantId === candidate.id
              && record.owner === sessionId
          })()
        : false

      // Validate the grant before touching the lease or the feature plan.
      const preview = await grants.run(async (grantState) => {
        expireRunGrants(grantState, Date.now())
        return validateRunGrantStart(grantState, {
          ...(input.grantId === undefined ? {} : { grantId: input.grantId }),
          workspace: root,
          feature,
          orchestrator: sessionId,
          allowSuspendedResume: suspendedResume,
        })
      })
      if (!preview.ok) {
        throw new WorkspaceRunError(preview.code, preview.message, preview.details)
      }

      if (orchestratorScope !== undefined) {
        // The orchestrator sits at delegation depth 1 and must be able to
        // dispatch a Worker at depth 2. Refuse loudly when the Host budget is
        // too small instead of letting every dispatch fail silently.
        const maxDepth = ctx.subagents.resolveMaxDepth()
        const depth = delegationDepthOf(agent)
        if (typeof maxDepth === 'number' && depth + 1 > maxDepth) {
          throw new WorkspaceRunError(
            'subagent-depth-insufficient',
            `The run orchestrator at delegation depth ${depth} must dispatch Workers at depth ${depth + 1}, `
              + `but Host setting subagent.maxDepth is ${maxDepth}. Raise subagent.maxDepth to at least `
              + `${ORCHESTRATOR_MIN_SUBAGENT_DEPTH} (for example in the profile cordis.patch.yml) and retry. The run was not started.`,
            { depth, maxDepth, required: depth + 1 },
          )
        }
      }

      // Plan resolution is read-only and happens before the lease: the
      // contract-tag preflight below must refuse to start without touching
      // any run state.
      const key = workspaceRunStateKey(root, feature)
      const priorRecord = (await store.read()).runs[key]
      const requestedGrantId = typeof input.grantId === 'string' ? input.grantId.trim() : ''
      const resuming = priorRecord !== undefined
        && priorRecord.grantId === requestedGrantId
        && priorRecord.owner === sessionId
        && (priorRecord.status === 'waiting-integration' || priorRecord.status === 'waiting-review')
      // A resumed run uses the plan it was started with when the caller does
      // not repeat it (the Orchestrator omits the plan by contract).
      const effectivePlan = resuming && requestedPlan.length === 0
        ? (priorRecord.plan ?? [])
        : requestedPlan
      const listed = await tasks.list({ agent, feature, slotAvailable: true, ...signalOption(input.signal) })
      const runningTasks = listed.tasks.filter(task => task.execution === 'running')
      const planEntries = resolvePlanEntries(effectivePlan, feature, listed.tasks)
      // A fresh run can start without a pending ready Task: the shared entry
      // predicate also accepts a reviewed Task awaiting integration or a
      // verification-failed blocked Task. Record which path this run took so
      // the final report explains why no Worker may be dispatched.
      const startIntent = featureRunIntent({
        ready: listed.tasks.filter(task => task.execution === 'pending' && task.ready).map(task => task.id),
        tasks: listed.tasks,
      })
      const runStartNote = !resuming && startIntent.ready.length === 0
        ? startIntent.awaitingIntegration.length > 0
          ? `This run was started to integrate ${startIntent.awaitingIntegration.length} reviewed Task(s) `
            + `(${startIntent.awaitingIntegration.join(', ')}); it does not dispatch a new Worker for them.`
          : startIntent.verificationRetry.length > 0
            ? `This run was started to re-run post-integration verification for `
              + `${startIntent.verificationRetry.length} blocked Task(s) (${startIntent.verificationRetry.join(', ')}); `
              + 'their Worker is not re-dispatched and nothing is merged again.'
            : undefined
        : undefined

      // A pending ticket the delegated plan does not name no longer refuses the
      // start: the ticket's own text is derived into a Task Packet plan when its
      // write scope maps cleanly onto repository slots. An unclean one is left
      // for the run loop to hold as waiting, so the other tickets still run.
      if (runningTasks.length === 0) {
        const missing = listed.tasks
          .filter(task => task.execution === 'pending' && task.eligibility !== 'ineligible' && !planEntries.has(task.id))
        let startRepoSlots: string[] = []
        if (missing.length > 0) {
          try {
            startRepoSlots = await writableRepoSlots(root)
          } catch (error) {
            ctx.logger.warn('superagent: reading the Workspace repository slots for plan derivation failed: %o', error)
          }
        }
        for (const ticket of missing) {
          const derived = await deriveTaskPlanFromTicketFile({
            root,
            feature,
            task: ticket,
            repoSlots: startRepoSlots,
          })
          if (derived.kind === 'plan') planEntries.set(ticket.id, derived.plan)
        }
      }

      // Contract-tag preflight: every contract repository referenced by the
      // delegated plan must record a tag that exists in that repository.
      // A missing tag refuses the start before the lease, the grant start and
      // any run record write, and leaves one need_you row naming the
      // repository (and the missing tag) for a person to fix.
      const contractTagRepos = new Set<string>()
      for (const entry of planEntries.values()) {
        if (!Array.isArray(entry.repos)) continue
        for (const resource of entry.repos) {
          if (resource === null || typeof resource !== 'object') continue
          const repo = typeof resource.repo === 'string' ? resource.repo.trim() : ''
          if (repo !== '') contractTagRepos.add(repo)
        }
      }
      if (contractTagRepos.size > 0) {
        const contractTagCheck = await checkContractTags({
          workspaceRoot: root,
          repos: [...contractTagRepos],
          git: rt.git,
          ...signalOption(input.signal),
        })
        if (!contractTagCheck.ok) {
          const message = `The run for feature ${feature} did not start. ${contractTagCheck.message}`
          try {
            await recordOrchestratorFailure({
              workspace: root,
              feature,
              kind: 'contract-tag-missing',
              message,
              ...(orchestratorScope === undefined
                ? {}
                : { grantId: orchestratorScope.grantId, orchestrator: orchestratorScope.sessionId }),
              at: new Date().toISOString(),
            })
          } catch (error) {
            ctx.logger.warn('superagent: recording the contract-tag need_you row failed: %o', error)
          }
          throw new WorkspaceRunError('contract-tag-missing', message, {
            feature,
            problems: contractTagCheck.problems.map(problem => ({
              repo: problem.repo,
              ...(problem.tag === undefined ? {} : { tag: problem.tag }),
              reason: problem.reason,
            })),
          })
        }
      }

      const maxConcurrent = resolveRunCapacity(ctx, rt.maxConcurrent, agent)

      const lease: WorkspaceRunActivityLease = await acquireRunLease(activity, root, feature, sessionId)
      let startedGrantId: string | undefined
      let grantRevoked = false
      let activeControl: ActiveRunControl | undefined
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined
      // Registered while this run is live: ticket writes of the same Workspace
      // feature record a durable wake the waiting loop re-reads.
      let releaseWakeWaiter: (() => void) | undefined
      try {
        const startedAt = new Date().toISOString()
        const grantOutcome = await grants.run(async (grantState) => {
          expireRunGrants(grantState, Date.now())
          const validation = validateRunGrantStart(grantState, {
            ...(input.grantId === undefined ? {} : { grantId: input.grantId }),
            workspace: root,
            feature,
            orchestrator: sessionId,
            allowSuspendedResume: resuming,
          })
          if (!validation.ok) return validation
          const grant = grantState.grants[validation.grant.id]!
          if (resuming) {
            await store.run(async (state) => {
              const record = state.runs[key]
              if (record === undefined) return
              record.status = 'running'
              record.updatedAt = startedAt
              record.heartbeatAt = startedAt
            })
          } else {
            await store.run(async (state) => {
              const record: WorkspaceRunRecord = {
                workspace: root,
                feature,
                planningSessionId: orchestratorScope === undefined ? sessionId : grant.authorizedBy,
                owner: sessionId,
                grantId: grant.id,
                status: 'running',
                startedAt,
                updatedAt: startedAt,
                heartbeatAt: startedAt,
                heartbeatCount: 0,
                maxConcurrent,
                tasks: {},
                plan: effectivePlan,
                progress: emptyRunProgress(),
              }
              state.runs[key] = record
            })
            grant.status = 'started'
            grant.startedAt = startedAt
            grant.startedBy = sessionId
          }
          return { ok: true as const, grant: { ...grant } }
        })
        if (!grantOutcome.ok) {
          throw new WorkspaceRunError(grantOutcome.code, grantOutcome.message, grantOutcome.details)
        }
        const runGrantId = grantOutcome.grant.id
        startedGrantId = runGrantId
        const invocationSeq = grantOutcome.grant.invocationSeq ?? 0
        if (orchestratorScope !== undefined) orchestratorScopes.markStarted(sessionId)
        // A successful start clears the feature's recorded orchestrator failure
        // on both the orchestrator path and the legacy direct path. A failure
        // to clear the sidecar must not fail the started run.
        try {
          await clearOrchestratorFailures(root, feature)
        } catch (error) {
          ctx.logger.warn('superagent: clearing the orchestrator failure record after a successful run start failed: %o', error)
        }

        // The live run loop refreshes both the run record heartbeat and the
        // durable lease heartbeat. The timer is independent of loop progress so
        // a long Worker wait does not let the lease go stale, and it is cleared
        // in the finally block on every exit path.
        heartbeatTimer = startRunHeartbeat({
          ctx,
          store,
          lease,
          key,
          runGrantId,
          intervalMs: heartbeatIntervalMs,
        })
        // Resume from the persisted progress of a suspended run; a fresh run
        // starts from an empty accumulator.
        const progress: WorkspaceRunProgress = resuming && priorRecord?.progress !== undefined
          ? normalizeRunProgress(priorRecord.progress)
          : emptyRunProgress()
        // A new suspension cycle may send a fresh Host wake message.
        progress.wokenRequestIds = []
        const taskResults = new Map<string, WorkspaceRunTaskResult>()
        for (const [taskId, result] of Object.entries(progress.tasks)) {
          taskResults.set(taskId, { ...result })
        }
        const dispatchedTaskIds = progress.dispatchedTaskIds
        const completedTaskIds = progress.completedTaskIds
        const stoppedTaskIds = progress.stoppedTaskIds
        const contextRecordIds = progress.contextRecordIds
        const attempts = new Map<string, number>(Object.entries(progress.attempts))
        const launched = new Set<string>(progress.launched)
        const inFlight = new Map<string, Promise<void>>()
        const settled: SettledDispatch[] = []
        const plans = planEntries
        /** Last Task that integrated each repository in this run (closeout timing). */
        const closeoutRepos = new Map<string, { repo: string; requirementPath: string; taskId: string }>(
          progress.closeoutRepos.map(item => [item.repo, { ...item }]),
        )
        const pendingOps: WorkspaceRunPendingRequest[] = progress.pending
        /** Tasks whose Worker just finished in `review`; integrated even after a soft stop. */
        const integrationDue = new Set<string>()
        const warnings: string[] = progress.warnings
        const verificationTaskIds = progress.verificationTaskIds
        const closeoutVerifiedRepos = progress.closeoutVerifiedRepos
        /** Tasks queued behind the Host-wide Worker cap, with the readable reason. */
        const capacityWaits = new Map<string, string>()
        if (lease.reclaimed !== undefined) {
          warnings.push(`Reclaimed a stale run lease for feature ${feature} before starting: ${lease.reclaimed.reason}.`)
        }
        const runControl: ActiveRunControl = {
          workspace: root,
          feature,
          ownerSessionId: sessionId,
          grantId: runGrantId,
          hardStop: new AbortController(),
          stopInterrupt: new AbortController(),
          runningWorkers: new Set<string>(),
          taskStops: new Map<string, AbortController>(),
          taskWorkers: new Map<string, string>(),
        }
        activeRuns.set(key, runControl)
        registerLiveRunControl(runControl)
        activeControl = runControl
        releaseWakeWaiter = registerSchedulingWakeWaiter({ workspace: root, feature })

        const run: WorkspaceRunExecution = {
          rt,
          input,
          agent,
          sessionId,
          root,
          feature,
          key,
          runGrantId,
          invocationSeq,
          maxConcurrent,
          orchestratorScope,
          grantOutcome,
          lease,
          runControl,
          progress,
          taskResults,
          dispatchedTaskIds,
          completedTaskIds,
          stoppedTaskIds,
          contextRecordIds,
          attempts,
          launched,
          inFlight,
          settled,
          plans,
          closeoutRepos,
          pendingOps,
          integrationDue,
          warnings,
          verificationTaskIds,
          closeoutVerifiedRepos,
          capacityWaits,
          stop: undefined,
        }
        const stateHelpers = createRunStateHelpers(run)
        const { persistProgress } = stateHelpers
        const workerDispatch = createWorkerDispatch(run, stateHelpers)
        const { beginDispatch, handleSettled } = workerDispatch
        const integrationQueue = createIntegrationQueue(run, stateHelpers, workerDispatch)
        const {
          integrateReviewed,
          applyPendingResults,
          scheduleVerificationRetry,
          scheduleCloseout,
          suspendOrWait,
          suspendedResult,
        } = integrationQueue

        /* ------------------------------------------------------------------ *
         * Mid-run absorption (agent-robustness/34)
         *
         * The derived graph (tickets + spec Depends on) is re-read while the run
         * waits on integration/verification and whenever a ticket's own plan
         * could not be derived. A change recorded as a durable wake (or noticed
         * by the snapshot diff itself) only makes this live run re-read the
         * frontier; it never becomes run control data. A ticket outside the
         * delegated plan is dispatched from its own text when the write scope
         * maps cleanly, otherwise it waits for a new run instead of stopping
         * this one.
         * ------------------------------------------------------------------ */
        const wakeKey = schedulingWakeKey(root, feature)
        /** Latest derived-graph snapshot this invocation saw. */
        let graphSnapshot: SchedulingGraphSnapshot | undefined
        let repoSlotsCache: string[] | undefined
        /** Tickets whose own plan could not be derived; cleared when the graph moves. */
        const waitingPlans = new Map<string, string>()

        const repoSlotsOf = async (): Promise<string[]> => {
          repoSlotsCache ??= await writableRepoSlots(root)
          return repoSlotsCache
        }

        /**
         * Re-read the derived graph once and record/consume the wake it implies.
         *
         * The ticket write path already records a wake; this snapshot diff is the
         * backstop for edits no tool made (a hand-edited Blocked by line, a spec
         * Depends on, a deleted ticket). Consuming the revision here is the
         * acknowledgement that this run re-read the graph; a Host restart still
         * sees an unhandled record because the revision only advances on a write.
         * @returns whether the run must re-read its frontier.
         */
        const observeSchedulingChanges = async (): Promise<boolean> => {
          const readiness = await tasks.readiness({ agent, feature, slotAvailable: true, ...signalOption(input.signal) })
          let snapshot: SchedulingGraphSnapshot
          try {
            snapshot = await readSchedulingGraphSnapshot({ root, feature, tasks: readiness.tasks })
          } catch (error) {
            ctx.logger.warn('superagent: reading the derived scheduling graph of feature %s failed: %o', feature, error)
            return false
          }
          const changes = graphSnapshot === undefined
            ? []
            : diffSchedulingSnapshots(graphSnapshot, snapshot)
          graphSnapshot = snapshot
          let woke = changes.length > 0
          try {
            if (changes.length > 0) {
              await recordSchedulingWake({ workspace: root, feature, changes })
            }
            const record = await readSchedulingWake(wakeKey)
            if (record !== undefined && record.revision > record.consumedRevision) {
              woke = true
              await consumeSchedulingWake(wakeKey, record.revision)
            }
          } catch (error) {
            // The wake sidecar is a hint for this run; a corrupt or unwritable
            // file must never fail the run or its queued verification.
            ctx.logger.warn('superagent: reading or recording the scheduling wake of feature %s failed: %o', feature, error)
          }
          if (woke) waitingPlans.clear()
          return woke
        }

        /**
         * Derive a Task Packet plan for every ready ticket the delegated plan
         * does not cover. Clean tickets dispatch at once; unclean ones wait.
         * @param candidates - ready, unoccupied tickets in readiness order.
         */
        const deriveMissingPlans = async (candidates: readonly TaskView[]): Promise<void> => {
          const unplanned = candidates.filter(task => !plans.has(task.id) && !waitingPlans.has(task.id))
          if (unplanned.length === 0) return
          let repoSlots: string[]
          try {
            repoSlots = await repoSlotsOf()
          } catch (error) {
            for (const task of unplanned) {
              waitingPlans.set(task.id, `the Workspace repository table could not be read: ${errorText(error)}`)
            }
            return
          }
          const tickets: AbsorbableTicket[] = []
          for (const task of unplanned) {
            let content: string
            try {
              content = await readFile(join(root, task.file), 'utf8')
            } catch (error) {
              waitingPlans.set(task.id, `the ticket file ${task.file} could not be read: ${errorText(error)}`)
              continue
            }
            tickets.push({ id: task.id, title: task.title, execution: task.execution, content, planned: false })
          }
          const absorbed = absorbTicketFrontier({ feature, tickets, repoSlots })
          for (const item of absorbed.planned) plans.set(item.taskId, item.plan)
          for (const item of absorbed.waiting) {
            waitingPlans.set(item.taskId, item.message)
            const message = `Task ${item.taskId} is on the ready frontier without a Task Packet plan; it waits for a new `
              + `run with an explicit plan instead of stopping this run: ${item.message}.`
            if (!warnings.includes(message)) warnings.push(message)
            try {
              await stateHelpers.updateRunTask(item.taskId, { execution: 'pending', lastOutcome: 'plan-waiting' })
            } catch (error) {
              // The persisted per-Task row is a readable trace, not run control:
              // a failed write must not fail the loop that keeps other tickets going.
              ctx.logger.warn('superagent: recording the plan-waiting state of Task %s failed: %o', item.taskId, error)
            }
          }
        }

        /**
         * Read one ticket's write scope fresh from its ticket file for the
         * dispatch gate. Strictly read-only: a missing or unparseable field is
         * a conservative pass (never a block) with a recorded warning.
         * @param taskId - the feature-qualified Task id to read.
         * @returns the parsed scope, or undefined when it cannot be trusted.
         */
        const ticketWriteScopeFor = async (
          taskId: string,
        ): Promise<{ id: string; paths: string[] } | undefined> => {
          try {
            const current = await tasks.read({
              agent,
              feature,
              task: taskId,
              ...signalOption(input.signal),
            })
            const content = await readFile(join(root, current.task.file), 'utf8')
            const scope = parseTicketWriteScope(content)
            if (scope.warning !== undefined) {
              const message = `Task ${taskId} write-scope overlap was not checked (conservative pass): ${scope.warning}.`
              if (!warnings.includes(message)) warnings.push(message)
              return undefined
            }
            return { id: taskId, paths: scope.paths }
          } catch (error) {
            const message = `Task ${taskId} write scope could not be read for the dispatch overlap check: ${errorText(error)}`
            if (!warnings.includes(message)) warnings.push(message)
            return undefined
          }
        }

        /**
         * Wait for any in-flight dispatch or queue request, and for the next
         * scheduling change of the derived graph. A Worker can run for minutes;
         * a ticket finalised meanwhile is absorbed at the configured cadence
         * instead of waiting for that Worker to settle.
         */
        const waitForProgressOrWake = async (): Promise<void> => {
          const ticker = createSchedulingWakeTicker({
            intervalMs: rt.heartbeatIntervalMs > 0
              ? rt.heartbeatIntervalMs
              : DEFAULT_SCHEDULING_WAKE_INTERVAL_MS,
            poll: observeSchedulingChanges,
          })
          try {
            await Promise.race([
              ...inFlight.values(),
              ...pendingOps.map(op => integration.waitQueueRequest(op.requestId, input.signal)),
              ticker.wake,
            ])
          } finally {
            ticker.stop()
          }
        }

        /**
         * Fold any stop signal visible at this checkpoint into the loop's
         * StopState. A hard stop supersedes an earlier soft stop.
         */
        const observeStop = (): void => {
          const checkpointStop = stopStateAtCheckpoint(runControl, input.signal)
          if (checkpointStop === undefined) return
          if (run.stop === undefined
            || (checkpointStop.reason === 'hard-stop' && run.stop.reason !== 'hard-stop')) {
            run.stop = checkpointStop
          }
        }
        /**
         * Whether this run is owned by a delegated Run Orchestrator (the
         * product path). Only a real orchestrator scope returns to a separate
         * Session that must perform the feature's overall review; a legacy
         * Domain Lead-owned start (even one that names itself as the grant
         * orchestrator) finishes in the same call and the Domain Lead records
         * the review through the same review tool, so the Host completion gate
         * does not apply to it.
         */
        const reviewGateApplies = orchestratorScope !== undefined

        /**
         * The Host's hard overall-review check: every finalised Task is done
         * and integrated (drafts are outside the current Task set), and the
         * feature's latest recorded review covers exactly this finalised id
         * set. A missing or stale review is never a completion.
         */
        const readReviewGate = async (tasksNow: readonly TaskView[]): Promise<RunReviewGate> => {
          // The completion gate looks at the finalised Task set only: a draft
          // is outside it, exactly as on the ready frontier, so a leftover
          // draft never keeps a completed run in waiting-review forever.
          const { finalised } = partitionFinalisedTasks(tasksNow)
          const everyTaskIntegrated = finalised.length > 0
            && finalised.every(task => task.execution === 'done' && isIntegratedTask(task))
          if (!everyTaskIntegrated) return { kind: 'missing' }
          try {
            const state = await reviews.read()
            const record = state.reviews[finalReviewStateKey(root, feature)]
            if (record === undefined) return { kind: 'missing' }
            const taskIds = finalised.map(task => task.id).sort()
            if (!sameTaskIdSet(record.reviewedTaskIds, taskIds)) return { kind: 'missing' }
            return record.verdict === 'pass' ? { kind: 'pass' } : { kind: 'findings', record }
          } catch (error) {
            ctx.logger.warn('superagent: reading the overall review state for the run completion check failed: %o', error)
            return { kind: 'missing' }
          }
        }

        /** Text of the waiting-review prompt. `wake` selects the old post-turn marker. */
        const reviewPromptText = (featureName: string, wake: boolean): string => [
          ...(wake ? [`SUPERAGENT_REVIEW_REQUIRED: the run for feature ${featureName} is not complete.`] : []),
          `Every finalised Task of feature ${featureName} is done and integrated (draft tickets are not part of the current Task set), but the feature has no current pass overall review.`,
          wake ? 'Perform the overall review now, before anything else.' : 'Perform the overall review now, in this same turn, before anything else.',
          `Call superagent_review action "status" for feature ${featureName}, then action "record" with verdict "pass" `
            + '(or verdict "findings" with the findings text) or action "auxiliary" for the official read-only reviewer.',
          'Do not final-reply while the run is waiting-review, and do not start a new run: the grant stays valid and the Host closes the run when the review is recorded.',
          'A pass review completes the run; a findings verdict marks the run needs-decision and leaves the decision to the human (no Task ticket is created automatically).',
        ].join('\n')

        /**
         * Prompt the orchestrator to perform the overall review now, in the
         * SAME turn of its `start` call.
         *
         * The waiting-review gate runs inside the orchestrator's own `start`
         * tool call, so the prompt is delivered as steering to the running
         * driver: it is consumed at the next step boundary of the same turn
         * instead of waiting for the Host to wake the Session with a new turn.
         * The model still has to do the review itself (the loop cannot judge
         * it); recording the review (or `auxiliary`) closes the run on the
         * Host side. At most one prompt is delivered per suspension:
         * `progress.reviewWoken` survives the suspended state, so an
         * already-woken run (for example one resumed after a Host restart)
         * is never prompted again.
         */
        const sendReviewPrompt = async (): Promise<'sent' | 'already-woken' | 'unavailable'> => {
          if (progress.reviewWoken === true) return 'already-woken'
          let record: WorkspaceRunRecord | undefined
          try {
            record = (await store.read()).runs[key]
          } catch (error) {
            ctx.logger.warn('superagent: reading the run state for the overall-review prompt failed: %o', error)
            return 'unavailable'
          }
          if (record === undefined || record.grantId !== runGrantId || record.owner === undefined) return 'unavailable'
          let grant: RunGrantRecord | undefined
          try {
            grant = (await grants.read()).grants[runGrantId]
          } catch (error) {
            ctx.logger.warn('superagent: reading the run grant for the overall-review prompt failed: %o', error)
            return 'unavailable'
          }
          if (grant === undefined || grant.orchestrator !== record.owner) return 'unavailable'
          const mainAgent = ctx.agents.get(SessionId(record.planningSessionId))
          const owner = record.owner
          if (mainAgent === undefined) {
            ctx.logger.warn(
              'superagent: cannot prompt the run orchestrator %s for the overall review: the authorizing Domain Lead is not live',
              record.owner,
            )
            return 'unavailable'
          }
          progress.reviewWoken = true
          await persistProgress()
          try {
            // The orchestrator is inside the start tool call that produced the
            // waiting-review gate. `sendMessage` steers the running Session,
            // so the prompt is announced at the next step of this turn —
            // there is no delayed wake and no ended turn in between.
            await ctx.subagents.sendMessage(
              mainAgent,
              SessionId(owner),
              [{ type: 'text', text: reviewPromptText(record.feature, false) }],
              { signal: new AbortController().signal },
            )
          } catch (error) {
            progress.reviewWoken = false
            try {
              await persistProgress()
            } catch {
              // Preserve the original delivery failure.
            }
            ctx.logger.warn('superagent: prompting the run orchestrator for the overall review failed: %o', error)
            return 'unavailable'
          }
          return 'sent'
        }

        /**
         * Old waiting-review wake, kept only as a fallback for a model that
         * ends its turn without recording the review after the same-turn
         * prompt. It waits for the orchestrator's turn to end and re-reads the
         * run: when the same-turn prompt worked (the review settled the run)
         * nothing is sent, so the two paths never prompt twice. A run already
         * woken before (reviewWoken) does not reach here.
         */
        const wakeReviewAfterTurn = (): void => {
          void agent.whenIdle().then(async () => {
            try {
              const current = (await store.read()).runs[key]
              if (current === undefined || current.status !== 'waiting-review'
                || current.grantId !== runGrantId || current.owner !== sessionId) return
              const mainAgent = ctx.agents.get(SessionId(current.planningSessionId))
              if (mainAgent === undefined) {
                ctx.logger.warn(
                  'superagent: cannot prompt the run orchestrator %s for the overall review: the authorizing Domain Lead is not live',
                  current.owner,
                )
                return
              }
              await ctx.subagents.sendMessage(
                mainAgent,
                SessionId(current.owner),
                [{ type: 'text', text: reviewPromptText(current.feature, true) }],
                { signal: new AbortController().signal },
              )
            } catch (error) {
              ctx.logger.warn('superagent: re-prompting the run orchestrator for the overall review after its turn ended failed: %o', error)
              try {
                await store.run(async (runState) => {
                  const current = runState.runs[key]
                  if (current === undefined || current.grantId !== runGrantId) return
                  if (current.progress !== undefined) current.progress.reviewWoken = false
                })
              } catch {
                // Preserve the original delivery failure.
              }
            }
          }, (error: unknown) => {
            ctx.logger.warn('superagent: waiting for the run orchestrator turn to end for the overall-review fallback failed: %o', error)
          })
        }

        const finalize = async (finalStop: StopState | undefined): Promise<WorkspaceRunResult> => {
          let status: WorkspaceRunStatus = finalStop === undefined ? 'completed' : 'stopped'
          let stopState: StopState | undefined = finalStop
          let waitingReview = false
          let reviewPrompt: 'sent' | 'already-woken' | 'unavailable' = 'unavailable'
          if (finalStop === undefined && reviewGateApplies) {
            try {
              const listed = await tasks.list({ agent, feature, slotAvailable: true, ...signalOption(input.signal) })
              const gate = await readReviewGate(listed.tasks)
              if (gate.kind === 'missing') {
                status = 'waiting-review'
                waitingReview = true
              } else if (gate.kind === 'findings') {
                status = 'needs-decision'
                stopState = {
                  reason: 'review-findings',
                  message: `The overall review for feature ${feature} recorded findings in ${gate.record.file}. `
                    + 'The run is not complete and needs a human decision; no Task ticket was created automatically.',
                }
              }
            } catch (error) {
              status = 'stopped'
              stopState = {
                reason: 'run-failed',
                message: `The overall review check could not read the Task list: ${errorText(error)}`,
              }
            }
          }
          const now = new Date().toISOString()
          if (waitingReview) {
            await persistProgress()
            await store.run(async (state) => {
              const record = state.runs[key]
              if (record === undefined || record.grantId !== runGrantId) return
              record.status = 'waiting-review'
              record.updatedAt = now
              delete record.stoppedAt
              delete record.stopReason
              delete record.stopTaskId
              delete record.stopMessage
            })
            // Close the race with a review recorded while this finalize was
            // deciding: re-read the gate before prompting, and settle directly
            // when the review arrived in the meantime.
            let lateGate: RunReviewGate | undefined
            try {
              const listed = await tasks.list({ agent, feature, slotAvailable: true, ...signalOption(input.signal) })
              lateGate = await readReviewGate(listed.tasks)
            } catch (error) {
              ctx.logger.warn('superagent: re-reading the overall review after suspending failed: %o', error)
            }
            if (lateGate?.kind === 'pass') {
              status = 'completed'
              stopState = undefined
              waitingReview = false
            } else if (lateGate?.kind === 'findings') {
              status = 'needs-decision'
              stopState = {
                reason: 'review-findings',
                message: `The overall review for feature ${feature} recorded findings in ${lateGate.record.file}. `
                  + 'The run is not complete and needs a human decision; no Task ticket was created automatically.',
              }
              waitingReview = false
            }
          }
          if (waitingReview) {
            reviewPrompt = await sendReviewPrompt()
            const taskSummary = [...taskResults.values()].sort((left, right) => left.taskId.localeCompare(right.taskId))
            const lines: string[] = [
              `Workspace run for feature ${feature} is in waiting-review: every finalised Task is done and integrated `
                + '(draft tickets are not part of the current Task set), but the feature has no current pass overall review.',
              ...(runStartNote === undefined ? [] : [runStartNote]),
              'The run is not complete. '
                + (reviewPrompt === 'sent'
                  ? 'The Host steered the overall-review prompt into this same turn (it is delivered at your next step); do the review now, before anything else.'
                  : reviewPrompt === 'already-woken'
                    ? 'The Host already prompted the run orchestrator for the overall review for this suspension.'
                    : 'The Host could not deliver the prompt; the orchestrator must perform the overall review before the run can complete.'),
              `The review itself is the model's judgement: call superagent_review action "status" then action "record" `
                + `(verdict pass or findings) or action "auxiliary" for feature ${feature}.`,
              `The grant ${runGrantId} is still valid; the Host closes the run when the review is recorded. Do not start a new run.`,
            ]
            if (warnings.length > 0) lines.push(`Warnings: ${warnings.join(' ')}`)
            if (reviewPrompt === 'sent') wakeReviewAfterTurn()
            return {
              workspace: root,
              feature,
              status: 'waiting-review',
              grantId: runGrantId,
              invocationSeq,
              maxConcurrent,
              tasks: taskSummary,
              dispatchedTaskIds: [...dispatchedTaskIds],
              completedTaskIds: [...completedTaskIds],
              stoppedTaskIds: [...stoppedTaskIds],
              contextRecordIds: [...contextRecordIds],
              warnings: [...warnings],
              message: lines.join('\n'),
            }
          }
          // A run stopped for a reason other than automatic integration must not
          // leave a Task in `review`: review is the Host's auto-integration
          // intermediate state, never a person's row. Move every Task still in
          // review to `blocked` so it enters need_you and a person decides
          // whether to continue or end (need-you-review-removed-20261217).
          if (stopState !== undefined) {
            try {
              const listed = (await tasks.list({ agent, feature, slotAvailable: true })).tasks
              const stillReview = listed.filter(task => task.execution === 'review')
              for (const task of stillReview) {
                await tasks.setExecution({ agent, feature, task: task.id, state: 'blocked' })
                warnings.push(
                  `Task ${task.id} was still in review when the run stopped (${stopState.reason}); `
                    + 'it is now blocked and enters need_you for a human decision.',
                )
              }
              // A dispatch failure can happen after the Worker reservation
              // already wrote `running` (for example the activation or the
              // Report write fails). The worker-dispatch layer corrects that
              // immediately; this is the last safety net for the same state,
              // so the ready frontier is never held by a Task with no Worker.
              if (stopState.reason === 'dispatch-failed') {
                const stillRunning = listed.filter(task => task.execution === 'running')
                for (const task of stillRunning) {
                  await tasks.setExecution({ agent, feature, task: task.id, state: 'blocked' })
                  warnings.push(
                    `Task ${task.id} was still running after a dispatch failure (${stopState.reason}); `
                      + 'it is now blocked with its scene preserved and enters need_you.',
                  )
                }
              }
            } catch (error) {
              warnings.push(
                `Tasks still in review or running when the run stopped could not be moved to blocked: ${errorText(error)}`,
              )
            }
          }
          await persistProgress()
          await store.run(async (state) => {
            const record = state.runs[key]
            if (record === undefined) return
            record.status = status
            record.updatedAt = now
            if (stopState !== undefined) {
              record.stoppedAt = now
              record.stopReason = stopState.reason
              if (stopState.taskId !== undefined) record.stopTaskId = stopState.taskId
              record.stopMessage = stopState.message
            } else {
              delete record.stoppedAt
              delete record.stopReason
              delete record.stopTaskId
              delete record.stopMessage
            }
          })
          await grants.run(async (grantState) => {
            revokeRunGrant(grantState, runGrantId, {
              at: now,
              reason: status === 'completed' ? 'completed' : stopState?.reason ?? status,
            })
          })
          grantRevoked = true
          // A completed or reviewed-needs-decision run is proof that the
          // feature's orchestrator did start and finish its granted run: drop
          // any older run-start-failed / model-error row for the feature.
          // Clearing must never turn a completed run into a failed one.
          if (status !== 'stopped') {
            try {
              await clearOrchestratorFailures(root, feature)
            } catch (error) {
              ctx.logger.warn('superagent: clearing the orchestrator failure record after run completion failed: %o', error)
            }
          }
          const taskSummary = [...taskResults.values()].sort((left, right) => left.taskId.localeCompare(right.taskId))
          const lines: string[] = [
            `Workspace run for feature ${feature} finished: ${status}${stopState === undefined ? '' : ` (${stopState.reason})`}.`,
            ...(runStartNote === undefined ? [] : [runStartNote]),
            `Workers dispatched: ${dispatchedTaskIds.length === 0 ? 'none' : dispatchedTaskIds.join(', ')}; `
              + `integrated: ${completedTaskIds.length === 0 ? 'none' : completedTaskIds.join(', ')}; `
              + `stopped: ${stoppedTaskIds.length === 0 ? 'none' : stoppedTaskIds.join(', ')}.`,
          ]
          if (stopState !== undefined) lines.push(stopState.message)
          if (contextRecordIds.length > 0) {
            lines.push(`Context records appended (agent-inferred, pending): ${contextRecordIds.join(', ')}.`)
          }
          if (warnings.length > 0) lines.push(`Warnings: ${warnings.join(' ')}`)
          lines.push('No PR was opened, nothing was pushed, no trunk branch was merged, and final review remains separate.')
          return {
            workspace: root,
            feature,
            status,
            ...(stopState === undefined ? {} : { stopReason: stopState.reason }),
            ...(stopState?.taskId === undefined ? {} : { stopTaskId: stopState.taskId }),
            ...(stopState === undefined ? {} : { stopMessage: stopState.message }),
            grantId: runGrantId,
            invocationSeq,
            maxConcurrent,
            tasks: taskSummary,
            dispatchedTaskIds: [...dispatchedTaskIds],
            completedTaskIds: [...completedTaskIds],
            stoppedTaskIds: [...stoppedTaskIds],
            contextRecordIds: [...contextRecordIds],
            warnings: [...warnings],
            ...(pendingOps.length === 0 ? {} : { pendingIntegrationIds: pendingOps.map(op => op.requestId) }),
            message: lines.join('\n'),
          }
        }
        if (runningTasks.length > 0) {
          const names = runningTasks.map(task => `${task.id} (Worker ${task.worker})`).join(', ')
          run.stop = {
            reason: 'running-task',
            taskId: runningTasks[0]?.id,
            message: `Running Task(s) already reference active Worker Sessions: ${names}. `
              + 'The run will not launch a duplicate Worker; recover or finish those Tasks before starting another run.',
          }
          return await finalize(run.stop)
        }

        if (maxConcurrent === 0) {
          // No Worker slot at all: every ready pending ticket is genuinely
          // waiting on a slot. Surface that as the regular no-progressable-work
          // report naming each ticket, instead of the old bare capacity stop.
          const readiness = await tasks.readiness({
            agent,
            feature,
            slotAvailable: false,
            ...signalOption(input.signal),
          })
          if (readiness.tasks.some(task => task.execution !== 'done' && task.execution !== 'dropped')) {
            run.stop = noProgressableWorkStop({
              tasks: readiness.tasks,
              results: taskResults,
            }) ?? {
              reason: 'capacity-exhausted',
              message: 'No Worker slot is available under Config worker.maxConcurrent and the DSH subagent capacity; no Task was dispatched.',
            }
          }
          return await finalize(run.stop)
        }
        try {
          // Baseline the derived graph with no diff: a wake recorded before a
          // restart is still pending (revision > consumedRevision) and is
          // consumed by this first read, which also re-derives every plan below.
          await observeSchedulingChanges()
          while (true) {
            observeStop()
            // Every round re-reads the derived graph, so a ticket edited outside
            // the tools (a hand-edited Blocked by / Depends on, a deleted ticket)
            // records its wake and a ticket held for a new plan is retried as
            // soon as its write scope becomes mappable.
            await observeSchedulingChanges()
            if (settled.length > 0) {
              const item = settled.shift()!
              inFlight.delete(item.taskId)
              await handleSettled(item)
              continue
            }

            if (await applyPendingResults()) continue

            if (await integrateReviewed()) continue

            if (run.stop === undefined) {
              if (await scheduleVerificationRetry()) continue

              // A Task whose worktree request is still pending already holds
              // its concurrency slot, even before the Worker dispatch begins.
              const pendingWorktreeCount = pendingOps.filter(op => op.purpose === 'worktree').length
              const slots = maxConcurrent - inFlight.size - pendingWorktreeCount
              if (slots > 0) {
                const readiness = await tasks.readiness({
                  agent,
                  feature,
                  slotAvailable: true,
                  ...signalOption(input.signal),
                })
                for (const warning of readiness.warnings ?? []) {
                  if (!warnings.includes(warning)) warnings.push(warning)
                }
                for (const task of readiness.tasks) {
                  for (const reason of task.reasons) {
                    if (!reason.startsWith('等 ')) continue
                    const message = `Task ${task.id} is waiting: ${reason}.`
                    if (!warnings.includes(message)) warnings.push(message)
                  }
                }
                // `launched` is not a permanent blocker: `answer` returns a
                // Task to pending so the same run can dispatch it again. Only a
                // Task with a dispatch/queue request still outstanding, or one
                // already held as waiting for a new plan, is excluded.
                const occupied = (taskId: string): boolean => inFlight.has(taskId)
                  || pendingOps.some(op => op.taskId === taskId)
                  || waitingPlans.has(taskId)
                const candidates = dispatchablePendingTasks(readiness.tasks, occupied)
                // A ticket finalised mid-run (or one the delegated plan never
                // named) is absorbed here: its own text becomes the Task Packet
                // when the write scope maps cleanly, otherwise it waits.
                await deriveMissingPlans(candidates)
                const ready = candidates.filter(task => plans.has(task.id)).slice(0, slots)
                // A ticket whose write scope intersects one already being
                // dispatched in this run is not dispatched concurrently. The
                // ticket file is still `pending` while its worktree request is
                // queued, so readiness alone cannot see this holder yet: the
                // in-flight dispatch and the earlier candidates of this batch
                // contribute their write scopes here. Read fresh every round.
                const heldScopes: Array<{ id: string; paths: string[] }> = []
                const heldTaskIds = new Set<string>([
                  ...inFlight.keys(),
                  ...pendingOps.map(op => op.taskId),
                ])
                for (const taskId of heldTaskIds) {
                  const scope = await ticketWriteScopeFor(taskId)
                  if (scope !== undefined) heldScopes.push(scope)
                }
                for (const task of ready) {
                  const scope = await ticketWriteScopeFor(task.id)
                  if (scope !== undefined) {
                    const conflict = heldScopes
                      .map(holder => ({ holder, file: writeScopeOverlapFile(scope.paths, holder.paths) }))
                      .find(item => item.file !== undefined)
                    if (conflict !== undefined) {
                      const message = `Task ${task.id} is not dispatched this round: 等 ${conflict.holder.id} 的 ${conflict.file} 落地 (write-scope overlap).`
                      if (!warnings.includes(message)) warnings.push(message)
                      continue
                    }
                    heldScopes.push(scope)
                  }
                  const plan = plans.get(task.id)!
                  launched.add(task.id)
                  await beginDispatch(task.id, plan, false)
                }
              }
            }

            if (inFlight.size === 0) {
              if (pendingOps.length > 0) {
                const waiting = await suspendOrWait({ pollWake: observeSchedulingChanges })
                if (waiting === 'suspended') return await suspendedResult()
                if (waiting === 'stopped') {
                  // A stop interrupted the blocked integration wait. Apply any
                  // terminal queue results observed so far, then end the run
                  // as stopped without waiting for the remaining requests.
                  observeStop()
                  await applyPendingResults()
                  break
                }
                continue
              }
              if (run.stop !== undefined) break
              const readiness = await tasks.readiness({
                agent,
                feature,
                slotAvailable: true,
                ...signalOption(input.signal),
              })
              const stillReady = dispatchablePendingTasks(
                readiness.tasks,
                taskId => inFlight.has(taskId)
                  || pendingOps.some(op => op.taskId === taskId)
                  || waitingPlans.has(taskId),
              ).length > 0
              if (stillReady) continue
              // The stop condition is "no progressable work", not "one Ticket
              // stopped": a Ticket blocked/needs-decision/failed no longer sets
              // run.stop when it settles. Reaching this point with only person
              // and waiting Tickets means nothing can advance on its own, so the
              // run stops once and names every unfinished Ticket and its reason.
              const noProgressable = noProgressableWorkStop({
                tasks: readiness.tasks,
                results: taskResults,
              })
              if (noProgressable !== undefined) {
                run.stop = noProgressable
                break
              }
              // Drafts are excluded from the current Task set: an unfinished
              // finalised Task still stops the run, but a leftover draft never
              // prevents the overall-review closeout. A feature with only
              // drafts has nothing to review yet and stops with a readable,
              // draft-aware message instead.
              const { finalised, drafts } = partitionFinalisedTasks(readiness.tasks)
              const unfinished = finalised.filter(task => task.execution !== 'done' && task.execution !== 'dropped')
              // A ticket held as waiting for a new plan is no progressable work.
              // When it (or they) is all that remains, stop with the same
              // `no-progressable-work` reason and name the un-mappable write
              // scope; never `plan-required`, and never before the other tickets
              // of this run had their chance.
              const planWaiting = planWaitingStop({ waiting: waitingPlans, unfinished })
              if (planWaiting !== undefined) {
                run.stop = planWaiting
                break
              }
              if (unfinished.length > 0 || (drafts.length > 0 && finalised.length === 0)) {
                run.stop = {
                  reason: 'no-ready-tasks',
                  message: noReadyTasksStopMessage(readiness.tasks),
                }
                break
              }
              if (await scheduleCloseout()) continue
              break
            }

            observeStop()
            await waitForProgressOrWake()
          }
        } catch (error) {
          run.stop = run.stop ?? {
            reason: 'run-failed',
            message: `The run loop stopped on an error: ${errorText(error)}`,
          }
          await Promise.allSettled([...inFlight.values()])
        }

        return await finalize(run.stop)
      } catch (error) {
        if (startedGrantId !== undefined && !grantRevoked) {
          try {
            await grants.run(async (grantState) => {
              revokeRunGrant(grantState, startedGrantId!, {
                at: new Date().toISOString(),
                reason: 'run-start-failed',
              })
            })
          } catch {
            // Preserve the original start failure; the grant still cannot be reused
            // because its run record exists beside it.
          }
        }
        throw error
      } finally {
        if (activeControl !== undefined && activeRuns.get(workspaceRunStateKey(root, feature)) === activeControl) {
          activeRuns.delete(workspaceRunStateKey(root, feature))
        }
        if (activeControl !== undefined) unregisterLiveRunControl(activeControl)
        releaseWakeWaiter?.()
        if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer)
        try {
          await lease.release()
        } catch (error) {
          // The in-process entry is already gone; the durable heartbeat will
          // go stale and become reclaimable. Preserve the run outcome.
          ctx.logger.warn('superagent: releasing the Workspace run lease failed: %o', error)
        }
      }
  }

  return { runStart }
}
