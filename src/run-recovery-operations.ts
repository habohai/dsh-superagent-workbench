/**
 * Host-restart / plugin-reload recovery for interrupted Host run loop Tasks.
 *
 * Recovery scans the bound Workspace feature for Tasks whose persisted
 * execution is `running` with a Worker Session reference. For each Task it
 * reads the authoritative Worker Session log, validates the final structured
 * Report through T12, and applies it with T09's Report/state operations:
 * a valid Report is appended and mapped (`done` -> `review`, others to their
 * own state); an invalid or missing Report is recorded as `failed`. Recovery
 * never dispatches a Worker, merges, rolls back a merge, changes triage
 * `Status`, or cleans up a worktree/branch, so uncommitted content and the
 * existing integration scene stay exactly as they were.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { randomUUID } from 'node:crypto'
import type {} from '@deepseek-ai/dsh-session-query'
import type { ContextOperations } from './context-operations.js'
import type { ContextScopeEntry } from './context-record.js'
import type { GitRunner } from './git-runner.js'
import type { TaskOperations, TaskView } from './task-operations.js'
import type { ExecutionEntry, ExecutionState, ReportStatus } from './task-tickets.js'
import { TaskPacketError } from './task-packet-operations.js'
import { isWorkerReportEntry } from './task-integration-operations.js'
import { ticketStem } from './task-worktree-operations.js'
import { taskBranchName, taskRootPath } from './task-worktrees.js'
import { taskBranchMergeState } from './task-integration.js'
import { executionStateForReportStatus } from './worker-operations.js'
import { WorkerSessionRecordError, readWorkerSessionEvidence } from './worker-session-record.js'
import type { WorkerSessionEvidence } from './worker-session-record.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import {
  DEFAULT_WORKSPACE_RUN_HEARTBEAT_TIMEOUT_MS,
  WorkspaceRunActivity,
  workspaceRunLeaseKey,
} from './workspace-run-activity.js'
import { WorkspaceRunStore, workspaceRunStateKey } from './workspace-run.js'
import { resolveWorkspaceFeature } from './workspace-run-operations.js'

/** Input for one recovery pass over the bound Workspace feature. */
export interface RunRecoveryInput {
  agent: Agent
  /** Feature directory; omittable only when the Workspace has exactly one feature. */
  feature?: string
  signal?: AbortSignal
}

/** Stable failure codes for recovery request failures. */
export type RunRecoveryErrorCode = 'workspace-changed' | 'workspace-busy'

/** Typed recovery failure. */
export class RunRecoveryError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable reason.
   */
  constructor(
    readonly code: RunRecoveryErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'RunRecoveryError'
  }
}

/** One recovered running Task. */
export interface RunRecoveryTaskResult {
  taskId: string
  title: string
  worker: string
  previousExecution: string
  execution: string
  outcome: 'recorded' | 'failed'
  reportStatus: string
  executionNumber?: number
  problem?: string
  contextRecordId?: string
  partialIntegration: boolean
  alreadyIntegratedRepos: string[]
  pendingIntegrationRepos: string[]
  preservedTaskRoot: string
  preservedBranch: string
  followUp: string[]
  message: string
}

/** One non-running Task skipped by recovery. */
export interface RunRecoverySkippedTask {
  taskId: string
  execution: string
  reason: string
}

/** Result of one recovery pass. */
export interface RunRecoveryResult {
  workspace: string
  feature: string
  runningTaskIds: string[]
  tasks: RunRecoveryTaskResult[]
  skipped: RunRecoverySkippedTask[]
  warnings: string[]
  runStateReconciled: boolean
  message: string
}

/** Operations exposed through the recovery tool. */
export interface RunRecoveryOperations {
  recover(input: RunRecoveryInput): Promise<RunRecoveryResult>
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function workerReferenceEntryId(entry: ExecutionEntry): string {
  const reference = typeof entry.reference === 'string' ? entry.reference.trim() : ''
  const referenceId = reference.startsWith('worker-session:')
    ? reference.slice('worker-session:'.length).trim()
    : ''
  if (referenceId !== '') return referenceId
  const field = typeof entry.worker === 'string' ? entry.worker.trim() : ''
  return field === '' || field === 'none' ? '' : field
}

function latestFailedWorkerEntry(task: TaskView, workerId: string): ExecutionEntry | undefined {
  let latest: ExecutionEntry | undefined
  for (const entry of task.executionEntries) {
    if (!isWorkerReportEntry(entry)) continue
    if (workerId !== '' && workerReferenceEntryId(entry) !== workerId) continue
    if (entry.status !== 'failed') continue
    if (latest === undefined || entry.execution >= latest.execution) latest = entry
  }
  return latest
}

function slugForId(value: string): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '')
  return slug.slice(0, 12) === '' ? 'x' : slug.slice(0, 12)
}

function uniqueRecoveryContextId(feature: string, taskId: string): string {
  const number = taskId.split('/').pop() ?? 'task'
  const random = randomUUID().replaceAll('-', '').slice(0, 8)
  return `recovery-${slugForId(feature)}-${slugForId(number)}-${Date.now().toString(36)}-${random}`
}

function describeEvidenceProblem(error: unknown): string {
  if (error instanceof WorkerSessionRecordError || error instanceof TaskPacketError) {
    return error.message
  }
  return errorText(error)
}

/**
 * Create the Host-bound recovery operations.
 * @param ctx - real Host context providing the official session query service.
 * @param deps - shared Workspace, Task, Git, and T14 run-state dependencies.
 * @returns recovery operations for the bound planning Session.
 */
export function createRunRecoveryOperations(
  ctx: Context,
  deps: {
    workspace: WorkspaceOperations
    tasks: TaskOperations
    context: ContextOperations
    git: GitRunner
    store?: WorkspaceRunStore
    activity?: WorkspaceRunActivity
    /** Age after which a lease heartbeat is stale; falls back to the Config default. */
    heartbeatTimeoutMs?: number
  },
): RunRecoveryOperations {
  const { workspace, tasks } = deps
  const store = deps.store ?? new WorkspaceRunStore()
  const activity = deps.activity ?? new WorkspaceRunActivity({
    heartbeatTimeoutMs: deps.heartbeatTimeoutMs ?? DEFAULT_WORKSPACE_RUN_HEARTBEAT_TIMEOUT_MS,
    isHolderActive: holder => ctx.agents.get(SessionId(holder)) !== undefined,
  })

  async function boundRoot(agent: Agent, signal: AbortSignal | undefined): Promise<string> {
    return (await workspace.requireBoundMain({
      agent,
      ...(signal === undefined ? {} : { signal }),
    })).workspace.root
  }

  async function recoverTask(
    agent: Agent,
    root: string,
    feature: string,
    task: TaskView,
    signal: AbortSignal | undefined,
    warnings: string[],
  ): Promise<RunRecoveryTaskResult> {
    const stem = ticketStem(task.file, feature)
    const preservedTaskRoot = taskRootPath(root, feature, stem)
    const preservedBranch = taskBranchName(feature, stem)
    const worker = task.worker
    const followUp: string[] = []
    const signalOption = signal === undefined ? {} : { signal }

    const applyState = async (state: ExecutionState) => {
      const mutated = await tasks.setExecution({
        agent,
        feature,
        task: task.id,
        state,
        ...signalOption,
      })
      return mutated
    }

    const finalizeResult = async (
      result: RunRecoveryTaskResult,
      scopeRepos: readonly string[],
    ): Promise<RunRecoveryTaskResult> => {
      const scope: ContextScopeEntry[] = [
        ...scopeRepos.map(repo => ({ kind: 'repo' as const, value: repo })),
        { kind: 'doc' as const, value: task.file },
      ]
      const id = uniqueRecoveryContextId(feature, task.id)
      try {
        await deps.context.append({
          agent,
          record: {
            id,
            date: new Date().toISOString().slice(0, 10),
            author: 'run-recovery',
            origin: 'agent-inferred',
            status: 'pending',
            scope,
            statement: `Task ${task.id} recovered after a Host restart or plugin reload: ${result.message} `
              + `Follow-up: ${result.followUp.join(' ')}`,
            ...(result.followUp.length === 0 ? {} : { openQuestions: [...result.followUp] }),
            links: [
              task.file,
              ...(result.worker === 'none' ? [] : [`worker-session:${result.worker}`]),
            ],
          },
          ...(signal === undefined ? {} : { signal }),
        })
        return { ...result, contextRecordId: id }
      } catch (error) {
        warnings.push(`Context record for recovered Task ${task.id} could not be appended: ${errorText(error)}`)
        return result
      }
    }

    if (worker === 'none' || worker.trim() === '') {
      const reason = `Task ${task.id} is execution running but has no Worker Session reference; the Host cannot recover a Report.`
      const existing = latestFailedWorkerEntry(task, '')
      let executionNumber: number | undefined
      if (existing !== undefined) {
        executionNumber = existing.execution
      } else {
        const appended = await tasks.appendReport({
          agent,
          feature,
          task: task.id,
          status: 'failed',
          worker: 'none',
          summary: `Recovery found no valid final Worker Report: ${reason}`,
          reference: `recovery:${task.id}`,
          artifacts: [],
          verification: [],
          unresolved: [reason],
          continuation: `Task ${task.id} was recovered without a valid final Worker Report. The Task is failed and the scene is preserved; recovery did not dispatch another Worker or merge.`,
          ...signalOption,
        })
        executionNumber = appended.execution
      }
      const mutated = await applyState('failed')
      followUp.push(
        `Task ${task.id} is failed because no Worker Session reference was persisted; inspect the preserved scene at ${preservedTaskRoot} (branch ${preservedBranch}) and follow up. Recovery did not dispatch another Worker, merge, or clean up.`,
      )
      return await finalizeResult({
        taskId: task.id,
        title: task.title,
        worker,
        previousExecution: 'running',
        execution: mutated.task.execution,
        outcome: 'failed',
        reportStatus: 'failed',
        ...(executionNumber === undefined ? {} : { executionNumber }),
        problem: reason,
        partialIntegration: false,
        alreadyIntegratedRepos: [],
        pendingIntegrationRepos: [],
        preservedTaskRoot,
        preservedBranch,
        followUp,
        message: `Recovered Task ${task.id} as failed: ${reason}`,
      }, [])
    }

    let evidence: WorkerSessionEvidence | undefined
    try {
      evidence = await readWorkerSessionEvidence(ctx.sessionQuery, worker, task.id)
    } catch (error) {
      const problem = describeEvidenceProblem(error)
      const existing = latestFailedWorkerEntry(task, worker)
      let executionNumber: number | undefined
      if (existing !== undefined) {
        executionNumber = existing.execution
      } else {
        const appended = await tasks.appendReport({
          agent,
          feature,
          task: task.id,
          status: 'failed',
          worker,
          summary: `Recovery found no valid final Worker Report: ${problem}`,
          reference: `worker-session:${worker}`,
          artifacts: [],
          verification: [],
          unresolved: [problem],
          continuation: `Task ${task.id} was recovered after a Host restart or plugin reload without a valid final Worker Report from Worker ${worker}: ${problem}. The Task is failed and the scene is preserved; recovery did not dispatch another Worker or merge.`,
          ...signalOption,
        })
        executionNumber = appended.execution
      }
      const mutated = await applyState('failed')
      followUp.push(
        `Task ${task.id} is failed because Worker ${worker} has no usable final structured Report (${problem}). The task worktrees and branch ${preservedBranch} at ${preservedTaskRoot} are preserved, including any uncommitted content. Inspect the scene and decide the next step; recovery did not dispatch another Worker, merge, or clean up.`,
      )
      return await finalizeResult({
        taskId: task.id,
        title: task.title,
        worker,
        previousExecution: 'running',
        execution: mutated.task.execution,
        outcome: 'failed',
        reportStatus: 'failed',
        ...(executionNumber === undefined ? {} : { executionNumber }),
        problem,
        partialIntegration: false,
        alreadyIntegratedRepos: [],
        pendingIntegrationRepos: [],
        preservedTaskRoot,
        preservedBranch,
        followUp,
        message: `Recovered Task ${task.id} as failed without a valid final Worker Report: ${problem}`,
      }, [])
    }

    const report = evidence.report
    const nextState = executionStateForReportStatus(report.status)
    const appended = await tasks.appendReport({
      agent,
      feature,
      task: task.id,
      status: report.status,
      worker,
      reference: `worker-session:${worker}`,
      artifacts: report.artifacts,
      verification: report.verification,
      unresolved: report.unresolved,
      continuation: report.continuation,
      ...(report.needs === undefined ? {} : { needs: report.needs }),
      ...signalOption,
    })
    const mutated = await applyState(nextState)
    const execution = mutated.task.execution

    const alreadyIntegratedRepos: string[] = []
    const pendingIntegrationRepos: string[] = []
    const integrationProblems: string[] = []
    if (!evidence.packet.readOnly) {
      for (const resource of evidence.packet.resources.repos) {
        if (resource.branch === undefined) {
          integrationProblems.push(`repository ${JSON.stringify(resource.repo)} has no task branch in the Task Packet`)
          continue
        }
        try {
          const mergeState = await taskBranchMergeState(
            deps.git,
            resource.requirementWorktree,
            resource.branch,
            signal,
          )
          if (mergeState.state === 'merged') {
            alreadyIntegratedRepos.push(resource.repo)
          } else if (mergeState.state === 'not-merged') {
            pendingIntegrationRepos.push(resource.repo)
          } else {
            integrationProblems.push(
              `repository ${JSON.stringify(resource.repo)} integration state is ${mergeState.state}`
                + `${mergeState.reason === undefined ? '' : `: ${mergeState.reason}`}`,
            )
          }
        } catch (error) {
          integrationProblems.push(
            `repository ${JSON.stringify(resource.repo)} integration state could not be read: ${errorText(error)}`,
          )
        }
      }
    }
    if (integrationProblems.length > 0) {
      warnings.push(
        `Task ${task.id} integration state could not be fully determined: ${integrationProblems.join('; ')}`,
      )
      followUp.push(
        `Task ${task.id} integration state could not be fully determined (${integrationProblems.join('; ')}); inspect the requirement worktrees manually. Recovery did not merge, roll back, or clean up.`,
      )
    }
    const partialIntegration = alreadyIntegratedRepos.length > 0 && pendingIntegrationRepos.length > 0
    if (alreadyIntegratedRepos.length > 0) {
      if (pendingIntegrationRepos.length > 0) {
        followUp.push(
          `Task ${task.id} has partial integration: already merged repositories: ${alreadyIntegratedRepos.join(', ')}; `
            + `not yet integrated: ${pendingIntegrationRepos.join(', ')}. Recovery did not merge, roll back, or clean up; `
            + 'verify the requirement worktrees before continuing the integration.',
        )
      } else {
        followUp.push(
          `Task ${task.id} already has merged task branch(es) for: ${alreadyIntegratedRepos.join(', ')}. `
            + 'Recovery did not verify, re-merge, roll back, or clean up; confirm the integration state before marking the Task done.',
        )
      }
    }
    if (nextState === 'review') {
      followUp.push(
        `Task ${task.id} is in review with a recovered valid done Report; the planning Session/human must review and integrate it explicitly (a new /workspace-dispatch authorization from the Portfolio Controller). Recovery did not merge, mark the Task done, or clean up; the task worktrees and branch ${preservedBranch} at ${preservedTaskRoot} are preserved.`,
      )
    } else {
      followUp.push(
        `Task ${task.id} ended ${execution} with a recovered valid ${report.status} Report; inspect the Report and follow up. Recovery did not re-dispatch a Worker, merge, or clean up; the scene at ${preservedTaskRoot} (branch ${preservedBranch}) is preserved.`,
      )
    }
    return await finalizeResult({
      taskId: task.id,
      title: task.title,
      worker,
      previousExecution: 'running',
      execution,
      outcome: 'recorded',
      reportStatus: report.status,
      ...(appended.execution === undefined ? {} : { executionNumber: appended.execution }),
      partialIntegration,
      alreadyIntegratedRepos,
      pendingIntegrationRepos,
      preservedTaskRoot,
      preservedBranch,
      followUp,
      message: `Recovered valid ${report.status} Report for Task ${task.id}; execution is ${execution}.`
        + (partialIntegration
          ? ` Partial integration detected (already merged: ${alreadyIntegratedRepos.join(', ')}; pending: ${pendingIntegrationRepos.join(', ')}); nothing was merged or rolled back.`
          : ''),
    }, evidence.packet.resources.repos.map(resource => resource.repo))
  }

  return {
    async recover(input) {
      input.signal?.throwIfAborted()
      const agent = input.agent
      const signal = input.signal
      const root = await boundRoot(agent, signal)
      // The recovery lease is feature-level too: recovering one feature must
      // not block a run of a different feature in the same Workspace.
      const feature = await resolveWorkspaceFeature(root, input.feature)
      return await activity.serialize(workspaceRunLeaseKey(root, feature), async () => {
        const current = await boundRoot(agent, signal)
        if (current !== root) {
          throw new RunRecoveryError(
            'workspace-changed',
            `The Session's bound Workspace changed from ${root} to ${current} while recovery was waiting.`,
          )
        }
        const lease = await activity.tryAcquire(root, 'recovery', String(agent.id), feature)
        if (lease === undefined) {
          const snapshot = await activity.snapshot(root, feature)
          const active = snapshot?.kind ?? activity.activeKind(root, feature)
          const holder = snapshot === undefined
            ? ''
            : ` It is held by Session ${snapshot.holder} (${snapshot.kind}); `
              + `heartbeat ${snapshot.heartbeatAt} is ${Number.isFinite(snapshot.heartbeatAgeMs) ? `${snapshot.heartbeatAgeMs}ms` : 'an unreadable age'} old `
              + `and the holder is ${snapshot.holderActive ? 'live' : 'not live'}.`
          throw new RunRecoveryError(
            'workspace-busy',
            `Cannot recover feature ${feature} while a live ${active === 'run' ? 'run loop' : 'Workspace activity'} is active for this feature. `
              + 'Wait for it to finish; recovery will not reclassify a running Task with a live Worker or duplicate its Report.'
              + holder,
          )
        }
        try {
          const listed = await tasks.list({
            agent,
            feature,
            ...(signal === undefined ? {} : { signal }),
          })
          const running = listed.tasks.filter(task => task.execution === 'running')
          const skipped: RunRecoverySkippedTask[] = listed.tasks
            .filter(task => task.execution !== 'running')
            .map(task => ({
              taskId: task.id,
              execution: task.execution,
              reason: task.execution === 'done'
                ? 'execution is done; terminal Tasks are never processed again'
                : `execution is ${task.execution}; recovery only scans running Tasks`,
            }))
          const warnings: string[] = []
          if (lease.reclaimed !== undefined) {
            warnings.push(`Reclaimed a stale Workspace recovery lease: ${lease.reclaimed.reason}.`)
          }
          const results: RunRecoveryTaskResult[] = []

          const key = workspaceRunStateKey(root, feature)
          const state = await store.read()
          const record = state.runs[key]

          for (const task of running) {
            const taskRecord = record?.tasks[task.id]
            if (taskRecord?.lastWorker !== undefined
              && taskRecord.lastWorker !== 'none'
              && taskRecord.lastWorker !== task.worker) {
              warnings.push(
                `Task ${task.id} names Worker ${task.worker} on the ticket but the persisted run state names `
                  + `${taskRecord.lastWorker}; the ticket Worker reference is authoritative.`,
              )
            }
            results.push(await recoverTask(agent, root, feature, task, signal, warnings))
          }

          let runStateReconciled = false
          const now = new Date().toISOString()
          let needsRunStateWrite = record !== undefined && record.status === 'running'
          if (!needsRunStateWrite && record !== undefined) {
            for (const result of results) {
              const taskRecord = record.tasks[result.taskId]
              if (taskRecord?.execution !== result.execution) needsRunStateWrite = true
            }
          }
          if (needsRunStateWrite) {
            await store.run(async (currentState) => {
              const currentRecord = currentState.runs[key]
              if (currentRecord === undefined) return
              let changed = false
              for (const result of results) {
                const existing = currentRecord.tasks[result.taskId]
                const next = {
                  ...(existing ?? { taskId: result.taskId, attempts: 0 }),
                  taskId: result.taskId,
                  execution: result.execution,
                  lastOutcome: result.outcome,
                }
                if (existing?.execution !== next.execution || existing?.lastOutcome !== next.lastOutcome) {
                  currentRecord.tasks[result.taskId] = next
                  changed = true
                }
              }
              if (currentRecord.status === 'running') {
                currentRecord.status = 'stopped'
                currentRecord.updatedAt = now
                if (currentRecord.stoppedAt === undefined) currentRecord.stoppedAt = now
                currentRecord.stopReason = 'host-restart-recovery'
                if (results.length > 0) {
                  currentRecord.stopTaskId = results[0]!.taskId
                  currentRecord.stopMessage = results
                    .map(result => `${result.taskId}: ${result.outcome} (${result.execution})`)
                    .join('; ')
                } else {
                  currentRecord.stopMessage = 'Recovered after a Host restart or plugin reload; no running Task was found.'
                }
                changed = true
              }
              if (changed) currentRecord.updatedAt = now
            })
            runStateReconciled = record?.status === 'running'
          }
          const followUpCount = results.reduce((count, result) => count + result.followUp.length, 0)
          const lines: string[] = [
            `Recovered feature ${feature} after a Host restart or plugin reload: `
              + `${results.length} running Task(s) handled, ${skipped.length} non-running Task(s) skipped.`,
          ]
          for (const result of results) lines.push(result.message)
          if (followUpCount > 0) lines.push('Human follow-up is required for the recovered Task(s); see each followUp list.')
          if (warnings.length > 0) lines.push(`Warnings: ${warnings.join(' ')}`)
          lines.push(
            'No orchestrator Session was rebuilt, no Worker was launched, no merge or rollback was performed, '
              + 'no worktree, branch, or uncommitted content was deleted, and no triage Status was changed.',
          )
          return {
            workspace: root,
            feature,
            runningTaskIds: running.map(task => task.id),
            tasks: results,
            skipped,
            warnings,
            runStateReconciled,
            message: lines.join('\n'),
          }
        } finally {
          try {
            await lease.release()
          } catch (error) {
            // The in-process entry is already gone; the durable heartbeat will
            // go stale and become reclaimable. Preserve the recovery result.
            ctx.logger.warn('superagent: releasing the Workspace recovery lease failed: %o', error)
          }
        }
      })
    },
  }
}
