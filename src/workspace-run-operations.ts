/**
 * Deterministic `/workspace-run` orchestration for one Workspace feature.
 *
 * The loop is Host logic, not a model-authored schedule. A human explicitly
 * invokes the `workspace-run` skill; the main Session then issues a durable
 * run grant and the run presents that grant to this operation with Task Packet
 * inputs. The Host picks the ready frontier from T09,
 * creates task worktrees through T10, validates/builds Task Packets through
 * T11, dispatches real Workers through T12, integrates done Reports through
 * T13, and records the Task outcome through the shared Task/Context
 * operations. It never writes implementation, pushes, opens PRs, or merges a
 * trunk branch, and it never asks for per-Worker confirmation.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session-query'
import { delegationDepthOf } from '@deepseek-ai/dsh-subagent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { randomUUID } from 'node:crypto'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isIntegrationQueueTerminal } from './integration-queue.js'
import type { IntegrationQueueRequest } from './integration-queue.js'
import type { ContextOperations } from './context-operations.js'
import { FinalReviewStore, finalReviewStateKey } from './final-review.js'
import type { FinalReviewRecord } from './final-review.js'
import type { ContextScopeEntry } from './context-record.js'
import { WORKSPACE_RUN_AUTHORIZATION_SKILL_NAMES } from './skills.js'
import {
  integrationQueueFailure,
  isVerificationBlockedTask,
  isWorkerReportEntry,
} from './task-integration-operations.js'
import type {
  TaskIntegrationOperations,
  TaskIntegrationResult,
  TaskVerificationResult,
} from './task-integration-operations.js'
import type { VerificationTiming } from './config.js'
import type { TaskOperations, TaskView } from './task-operations.js'
import type { TaskPacketFactInput, TaskPacketInput, TaskPacketOperations } from './task-packet-operations.js'
import { normalizeNumberKey } from './task-tickets.js'
import type { TaskWorktreeOperations } from './task-worktree-operations.js'
import { resolveTimeDisplay } from './time-display.js'
import type { WorkerDispatchResult, WorkerOperations } from './worker-operations.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import {
  DEFAULT_WORKSPACE_RUN_HEARTBEAT_INTERVAL_MS,
  DEFAULT_WORKSPACE_RUN_HEARTBEAT_TIMEOUT_MS,
  WorkspaceRunActivity,
} from './workspace-run-activity.js'
import type { WorkspaceRunActivityLease } from './workspace-run-activity.js'
import {
  expireRunGrants,
  issueRunGrant,
  revokeRunGrant,
  RunGrantStore,
  validateRunGrantStart,
} from './run-grant.js'
import type { RunGrantRecord, RunGrantStatus } from './run-grant.js'
import { WorkspaceRunStore, workspaceRunStateKey } from './workspace-run.js'
import type {
  WorkspaceRunPendingRequest,
  WorkspaceRunProgress,
  WorkspaceRunProgressTaskResult,
  WorkspaceRunRecord,
  WorkspaceRunStatus,
  WorkspaceRunTaskState,
} from './workspace-run.js'
import {
  ORCHESTRATOR_MIN_SUBAGENT_DEPTH,
  assistantOutputText,
  clearOrchestratorFailures,
  createOrchestratorReportMessage,
  orchestratorPrompt,
  orchestratorScopes,
  orchestratorSessionName,
  parseOrchestratorReport,
  readOrchestratorFailures,
  recordOrchestratorFailure,
  renderOrchestratorReport,
  sameTaskPlan,
} from './orchestrator.js'
import type { OrchestratorReport, OrchestratorReportState, OrchestratorScope } from './orchestrator.js'
import type { SubagentRunEndInfo } from '@deepseek-ai/dsh-subagent'
import { BatchStore } from './batch-authorization.js'
import {
  isPortfolioControllerSession,
  portfolioControllerScopes,
} from './portfolio-controller.js'

/** Pre-authorized bounded repair applied only to the one automatic retry. */
export interface WorkspaceRunTaskRepair {
  /**
   * Additional confirmed human-origin Context record references for the
   * retried Task Packet. The Host validates each through T11; pending,
   * superseded, or agent-inferred records are refused rather than widened.
   */
  facts?: TaskPacketFactInput[]
  /**
   * Explicitly re-ensure the Task worktrees already assigned by the plan
   * (T10 is idempotent and never expands the repository list or write scope).
   */
  reEnsureWorktrees?: boolean
}

/** Task Packet input for one Task in a run, without the acting Agent/feature. */
export type WorkspaceRunTaskPlan = Omit<TaskPacketInput, 'agent' | 'feature' | 'signal'> & {
  repair?: WorkspaceRunTaskRepair
}

/** Input for starting one explicit `/workspace-run` loop. */
export interface WorkspaceRunStartInput {
  agent: Agent
  /** Feature directory; omittable only when the Workspace has exactly one feature. */
  feature?: string
  /** Run grant id issued by the main Session after the human invocation. */
  grantId?: string
  /** Task Packet input for every pending Task that may become dispatchable. */
  plan: WorkspaceRunTaskPlan[]
  signal?: AbortSignal
}

/** Input for issuing one run grant after a real human invocation. */
export interface WorkspaceRunGrantIssueInput {
  agent: Agent
  feature?: string
  /** Optional orchestrator Session the grant is bound to. */
  orchestrator?: string
  signal?: AbortSignal
}

/** Result of issuing one run grant. */
export interface WorkspaceRunGrantIssueResult {
  workspace: string
  feature: string
  grantId: string
  authorizedBy: string
  orchestrator?: string
  issuedAt: string
  expiresAt: string
  status: RunGrantStatus
  message: string
}

/** Input for delegating one authorized run to a fresh orchestrator child Session. */
export interface WorkspaceRunDelegateInput {
  agent: Agent
  feature?: string
  /** The Task Packet plan chosen by the main Session; the Host fixes it for the run. */
  plan: WorkspaceRunTaskPlan[]
  /**
   * Explicit Workspace root for the Portfolio Controller's delegate. The
   * controller is never bound to a Workspace, so it always names the root;
   * a bound main Session omits it.
   */
  workspace?: string
  signal?: AbortSignal
}

/** Result of delegating a run: the main Session gets the orchestrator and grant identity immediately. */
export interface WorkspaceRunDelegateResult {
  workspace: string
  feature: string
  grantId: string
  authorizedBy: string
  /** Orchestrator Session id the grant is bound to. */
  orchestrator: string
  /** Deterministic orchestrator Session name. */
  orchestratorName: string
  issuedAt: string
  expiresAt: string
  status: 'delegated'
  message: string
}

/** Input for reading the current run/task state. */
export interface WorkspaceRunStatusInput {
  agent: Agent
  feature?: string
  /** Explicit Workspace root for a Portfolio Controller read (no cwd binding). */
  workspace?: string
  signal?: AbortSignal
}

/**
 * How an explicit stop treats the Workers that are already running.
 *
 * `soft` (the default) stops dispatching new Tasks and lets the running
 * Workers finish; `hard` also cancels the running Worker activations and
 * moves their running Tickets to `blocked` with the scene preserved.
 */
export type WorkspaceRunStopMode = 'soft' | 'hard'

/** Input for stopping the one active run of a Workspace feature. */
export interface WorkspaceRunStopInput {
  agent: Agent
  /** Feature of the run to stop; omittable when the Workspace has one active run. */
  feature?: string
  /** Stop mode; omitted means the soft stop (no new dispatch). */
  mode?: WorkspaceRunStopMode
  signal?: AbortSignal
}

/** Result of an explicit stop request. */
export interface WorkspaceRunStopResult {
  workspace: string
  feature?: string
  mode: WorkspaceRunStopMode
  /** Whether an active run accepted the request (false when none was active). */
  stopRequested: boolean
  message: string
}

/** Stable run failure codes before the loop starts. */
export type WorkspaceRunErrorCode =
  | 'invalid-request'
  | 'workspace-changed'
  | 'feature-required'
  | 'feature-not-found'
  | 'explicit-invocation-required'
  | 'grant-missing'
  | 'grant-expired'
  | 'grant-mismatch'
  | 'grant-revoked'
  | 'grant-already-started'
  | 'grant-duplicate'
  | 'run-in-progress'
  | 'workspace-busy'
  | 'plan-required'
  | 'invalid-plan'
  | 'subagent-depth-insufficient'
  | 'orchestrator-launch-failed'
  | 'invalid-stop-mode'
  | 'stop-not-authorized'

/** Typed run failure for request, authorization, or plan problems. */
export class WorkspaceRunError extends HarnessError {
  /**
   * @param code - stable machine code.
   * @param message - human-readable reason.
   * @param details - optional structured facts.
   */
  constructor(
    override readonly code: WorkspaceRunErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(`${message} [${code}]`, code)
    this.name = 'WorkspaceRunError'
  }
}

/** One Task's result in the run summary. */
export interface WorkspaceRunTaskResult {
  taskId: string
  execution: string
  outcome: string
  attempts: number
  retried: boolean
  worker?: string
  workerReportStatus?: string
  integrationOutcome?: string
  contextRecordId?: string
  message: string
}

/** Compact status view of a Task for `superagent_run` status. */
export interface WorkspaceRunTaskSummary {
  id: string
  title: string
  execution: string
  worker: string
  eligibility: string
  ready: boolean
}

/** Result of one started run. */
export interface WorkspaceRunResult {
  workspace: string
  feature: string
  /**
   * `waiting-integration` and `waiting-review` mean the run is suspended and
   * the same grant stays valid; `needs-decision` means the overall review
   * recorded findings and a person must decide.
   */
  status: 'completed' | 'stopped' | 'needs-decision' | 'waiting-integration' | 'waiting-review'
  stopReason?: string
  stopTaskId?: string
  stopMessage?: string
  grantId: string
  invocationSeq: number
  maxConcurrent: number
  tasks: WorkspaceRunTaskResult[]
  dispatchedTaskIds: string[]
  completedTaskIds: string[]
  stoppedTaskIds: string[]
  contextRecordIds: string[]
  warnings: string[]
  /** Queue requests a suspended run is still waiting for. */
  pendingIntegrationIds?: string[]
  message: string
}

/** Result of a read-only status query. */
export interface WorkspaceRunStatusResult {
  workspace: string
  feature: string
  run?: {
    status: string
    startedAt: string
    updatedAt: string
    stoppedAt?: string
    stopReason?: string
    stopTaskId?: string
    stopMessage?: string
    mainSessionId: string
    maxConcurrent: number
    /** Readable reason while a dispatch is queued behind the global Worker cap. */
    waitReason?: string
  }
  taskSummaries: WorkspaceRunTaskSummary[]
  ready: string[]
  running: string[]
  review: string[]
  unfinished: string[]
  message: string
}

/** Operations exposed through the run tool and reusable by T15/T16. */
export interface WorkspaceRunOperations {
  start(input: WorkspaceRunStartInput): Promise<WorkspaceRunResult>
  status(input: WorkspaceRunStatusInput): Promise<WorkspaceRunStatusResult>
  issueGrant(input: WorkspaceRunGrantIssueInput): Promise<WorkspaceRunGrantIssueResult>
  delegate(input: WorkspaceRunDelegateInput): Promise<WorkspaceRunDelegateResult>
  stop(input: WorkspaceRunStopInput): Promise<WorkspaceRunStopResult>
}

interface StopState {
  reason: string
  taskId?: string
  message: string
}

/**
 * In-process control block of one active run loop. The run loop and the stop
 * entry in the same Host share this object: a stop flips `stopMode` (and, for
 * a hard stop, aborts `hardStop`) so the loop observes it at its next
 * checkpoint instead of blocking inside a wait.
 */
interface ActiveRunControl {
  workspace: string
  feature: string
  /** Session that called start and is running the loop. */
  ownerSessionId: string
  grantId: string
  stopMode?: WorkspaceRunStopMode
  stopRequestedAt?: string
  stopRequestedBy?: string
  /** Aborted exactly once, when a hard stop is accepted. */
  readonly hardStop: AbortController
  /** Worker Session ids whose dispatch has not settled yet. */
  readonly runningWorkers: Set<string>
}

interface SettledDispatch {
  taskId: string
  result?: WorkerDispatchResult
  error?: unknown
  /** Plan used for this dispatch (the repaired plan for the one bounded retry). */
  plan?: WorkspaceRunTaskPlan
  /** Whether this settled dispatch is the single pre-authorized repair retry. */
  retry?: boolean
  /** The previous Worker outcome a repair retry follows. */
  retryResult?: WorkspaceRunPendingRequest['retryResult']
}

/** Fresh accumulated progress for a new run. */
function emptyRunProgress(): WorkspaceRunProgress {
  return {
    dispatchedTaskIds: [],
    completedTaskIds: [],
    stoppedTaskIds: [],
    contextRecordIds: [],
    warnings: [],
    tasks: {},
    attempts: {},
    launched: [],
    closeoutRepos: [],
    pending: [],
    verificationTaskIds: [],
    closeoutVerifiedRepos: [],
    wokenRequestIds: [],
    reviewWoken: false,
  }
}

/** Copy a persisted progress object into a complete shape (tolerant of older records). */
function normalizeRunProgress(raw: Partial<WorkspaceRunProgress> | undefined): WorkspaceRunProgress {
  return {
    dispatchedTaskIds: [...(raw?.dispatchedTaskIds ?? [])],
    completedTaskIds: [...(raw?.completedTaskIds ?? [])],
    stoppedTaskIds: [...(raw?.stoppedTaskIds ?? [])],
    contextRecordIds: [...(raw?.contextRecordIds ?? [])],
    warnings: [...(raw?.warnings ?? [])],
    tasks: { ...(raw?.tasks ?? {}) },
    attempts: { ...(raw?.attempts ?? {}) },
    launched: [...(raw?.launched ?? [])],
    closeoutRepos: [...(raw?.closeoutRepos ?? [])],
    pending: [...(raw?.pending ?? [])],
    verificationTaskIds: [...(raw?.verificationTaskIds ?? [])],
    closeoutVerifiedRepos: [...(raw?.closeoutVerifiedRepos ?? [])],
    wokenRequestIds: [...(raw?.wokenRequestIds ?? [])],
    ...(raw?.reviewWoken === true ? { reviewWoken: true } : {}),
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Whether one Task carries the integration record every completed run requires. */
function isIntegratedTask(task: TaskView): boolean {
  return task.executionEntries.some(entry => (
    entry.status === 'done' && entry.reference === `integration:${task.id}`
  ))
}

function sameTaskIdSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const leftSorted = [...left].sort()
  const rightSorted = [...right].sort()
  return leftSorted.every((value, index) => value === rightSorted[index])
}

/** Host-side result of the overall-review hard check at run completion. */
type RunReviewGate =
  | { kind: 'pass' }
  | { kind: 'findings'; record: FinalReviewRecord }
  | { kind: 'missing' }

function isEnoent(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
}

function contentText(content: readonly unknown[]): string {
  const lines: string[] = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const candidate = block as { type?: unknown; text?: unknown }
    if (candidate.type === 'text' && typeof candidate.text === 'string') lines.push(candidate.text)
  }
  return lines.join('')
}

async function featureDirectories(root: string): Promise<string[]> {
  let entries
  try {
    entries = await readdir(join(root, '.scratch'), { withFileTypes: true })
  } catch (error) {
    if (isEnoent(error)) return []
    throw error
  }
  const features: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    try {
      const info = await stat(join(root, '.scratch', entry.name, 'issues'))
      if (info.isDirectory()) features.push(entry.name)
    } catch (error) {
      if (!isEnoent(error)) throw error
    }
  }
  return features.sort((left, right) => left.localeCompare(right))
}

async function resolveFeature(root: string, requested: string | undefined): Promise<string> {
  const features = await featureDirectories(root)
  if (typeof requested === 'string' && requested.trim() !== '') {
    const feature = requested.trim()
    if (!features.includes(feature)) {
      throw new WorkspaceRunError(
        'feature-not-found',
        `Feature ${JSON.stringify(feature)} has no issues directory under .scratch/. `
          + `Available features: ${features.length === 0 ? '(none)' : features.join(', ')}.`,
        { feature, available: features },
      )
    }
    return feature
  }
  if (features.length === 0) {
    throw new WorkspaceRunError(
      'feature-not-found',
      'No feature with an .scratch/<feature>/issues directory exists in this Workspace.',
      { available: [] },
    )
  }
  if (features.length > 1) {
    throw new WorkspaceRunError(
      'feature-required',
      `Multiple features exist (${features.join(', ')}); select exactly one feature for /workspace-run or /workspace-implement-spec. `
        + 'The run never crosses features automatically.',
      { available: features },
    )
  }
  return features[0] as string
}

async function latestInvocationSeq(
  ctx: Context,
  agent: Agent,
): Promise<number | undefined> {
  const snapshot = await ctx.sessionQuery.readSession(agent.id)
  let latest: number | undefined
  for (const event of snapshot.events) {
    if (event.type !== 'user/message') continue
    const message = event.data as {
      source?: { kind?: unknown; name?: unknown }
      content?: readonly unknown[]
    }
    const source = message.source
    if (source === undefined || source === null || typeof source !== 'object') continue
    let matches = false
    if (source.kind === 'skill-invocation' && typeof source.name === 'string') {
      matches = WORKSPACE_RUN_AUTHORIZATION_SKILL_NAMES.some(name => name === source.name)
    } else if (source.kind === 'user') {
      const text = contentText(message.content ?? []).trim()
      const firstLine = (text.split(/\r?\n/u)[0] ?? '').trim()
      matches = WORKSPACE_RUN_AUTHORIZATION_SKILL_NAMES.some(name => (
        firstLine === `/${name}` || firstLine.startsWith(`/${name} `)
      ))
    }
    if (!matches) continue
    const seq = Number(event.seq)
    if (!Number.isFinite(seq)) continue
    latest = latest === undefined ? seq : Math.max(latest, seq)
  }
  return latest
}

function resolvePlanEntries(
  plans: readonly WorkspaceRunTaskPlan[],
  feature: string,
  tasks: readonly TaskView[],
): Map<string, WorkspaceRunTaskPlan> {
  if (!Array.isArray(plans)) {
    throw new WorkspaceRunError('invalid-plan', 'The run plan must be an array of Task Packet inputs.')
  }
  const resolved = new Map<string, WorkspaceRunTaskPlan>()
  for (const [index, entry] of plans.entries()) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new WorkspaceRunError('invalid-plan', `plan[${index}] must be a Task Packet input object.`)
    }
    const rawTask = typeof entry.task === 'string' ? entry.task.trim() : ''
    if (rawTask === '') {
      throw new WorkspaceRunError('invalid-plan', `plan[${index}].task must be a feature-qualified task id or ticket number.`)
    }
    let numberKey: string | undefined
    const qualified = /^([^/\s]+)\/(\d+)$/u.exec(rawTask)
    if (qualified !== null) {
      if (qualified[1] !== feature) {
        throw new WorkspaceRunError(
          'invalid-plan',
          `plan[${index}] names Task ${JSON.stringify(rawTask)} outside feature ${JSON.stringify(feature)}; one run handles one feature.`,
          { task: rawTask, feature },
        )
      }
      numberKey = normalizeNumberKey(qualified[2] ?? '')
    } else if (/^\d+$/u.test(rawTask)) {
      numberKey = normalizeNumberKey(rawTask)
    } else {
      throw new WorkspaceRunError(
        'invalid-plan',
        `plan[${index}].task ${JSON.stringify(rawTask)} must be <feature>/<NN> or <NN>.`,
        { task: rawTask },
      )
    }
    const matches = tasks.filter(task => normalizeNumberKey(task.number) === numberKey)
    if (matches.length === 0) {
      throw new WorkspaceRunError(
        'invalid-plan',
        `plan[${index}] names Task ${JSON.stringify(rawTask)}, which does not exist in feature ${JSON.stringify(feature)}.`,
        { task: rawTask, feature },
      )
    }
    if (matches.length > 1) {
      throw new WorkspaceRunError(
        'invalid-plan',
        `plan[${index}] names ambiguous Task number ${JSON.stringify(rawTask)} in feature ${JSON.stringify(feature)}.`,
        { task: rawTask, feature },
      )
    }
    const taskId = matches[0]!.id
    if (resolved.has(taskId)) {
      throw new WorkspaceRunError(
        'invalid-plan',
        `plan includes more than one Task Packet input for ${taskId}.`,
        { task: taskId },
      )
    }
    const repair = normalizeRepair((entry as { repair?: unknown }).repair, index)
    resolved.set(taskId, repair === undefined ? entry : { ...entry, repair })
  }
  return resolved
}

function packetInput(
  agent: Agent,
  feature: string,
  taskId: string,
  plan: WorkspaceRunTaskPlan,
  signal: AbortSignal | undefined,
): TaskPacketInput {
  return {
    agent,
    feature,
    task: taskId,
    goal: plan.goal,
    acceptance: plan.acceptance,
    nonGoals: plan.nonGoals,
    ...(plan.readOnly === undefined ? {} : { readOnly: plan.readOnly }),
    repos: plan.repos,
    ...(plan.facts === undefined ? {} : { facts: plan.facts }),
    permissions: plan.permissions,
    ...(signal === undefined ? {} : { signal }),
  }
}

function slugForId(value: string): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '')
  return slug.slice(0, 20) === '' ? 'x' : slug.slice(0, 20)
}

function uniqueContextId(feature: string, taskId: string): string {
  const number = taskId.split('/').pop() ?? 'task'
  const random = randomUUID().replaceAll('-', '').slice(0, 8)
  return `run-${slugForId(feature)}-${slugForId(number)}-${Date.now().toString(36)}-${random}`
}

function workerReportCount(task: TaskView): number {
  return task.executionEntries.filter(entry => isWorkerReportEntry(entry)).length
}

function normalizeRepair(raw: unknown, planIndex: number): WorkspaceRunTaskRepair | undefined {
  if (raw === undefined) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new WorkspaceRunError('invalid-plan', `plan[${planIndex}].repair must be an object when provided.`)
  }
  const record = raw as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (key !== 'facts' && key !== 'reEnsureWorktrees') {
      throw new WorkspaceRunError(
        'invalid-plan',
        `plan[${planIndex}].repair cannot change ${JSON.stringify(key)}. A bounded repair may only add confirmed Context facts or re-ensure the Task worktrees already assigned by the plan; changing scope, acceptance, permissions, repositories, or write boundaries requires new authorization.`,
      )
    }
  }
  let facts: TaskPacketFactInput[] | undefined
  if (record.facts !== undefined) {
    if (!Array.isArray(record.facts)) {
      throw new WorkspaceRunError('invalid-plan', `plan[${planIndex}].repair.facts must be an array of confirmed Context record references.`)
    }
    facts = record.facts.map((entry, factIndex) => {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new WorkspaceRunError('invalid-plan', `plan[${planIndex}].repair.facts[${factIndex}] must reference an existing confirmed Context record id.`)
      }
      const fact = entry as Record<string, unknown>
      for (const key of Object.keys(fact)) {
        if (key !== 'id' && key !== 'excerpt') {
          throw new WorkspaceRunError(
            'invalid-plan',
            `plan[${planIndex}].repair.facts[${factIndex}] may only carry id and excerpt; it cannot add or rewrite Context record content.`,
          )
        }
      }
      if (typeof fact.id !== 'string' || fact.id.trim() === '') {
        throw new WorkspaceRunError('invalid-plan', `plan[${planIndex}].repair.facts[${factIndex}].id must be a non-empty Context record id.`)
      }
      if (fact.excerpt !== undefined && typeof fact.excerpt !== 'string') {
        throw new WorkspaceRunError('invalid-plan', `plan[${planIndex}].repair.facts[${factIndex}].excerpt must be a string when provided.`)
      }
      return {
        id: fact.id.trim(),
        ...(typeof fact.excerpt === 'string' ? { excerpt: fact.excerpt } : {}),
      }
    })
  }
  let reEnsureWorktrees: boolean | undefined
  if (record.reEnsureWorktrees !== undefined) {
    if (typeof record.reEnsureWorktrees !== 'boolean') {
      throw new WorkspaceRunError('invalid-plan', `plan[${planIndex}].repair.reEnsureWorktrees must be a boolean when provided.`)
    }
    reEnsureWorktrees = record.reEnsureWorktrees
  }
  return {
    ...(facts === undefined ? {} : { facts }),
    ...(reEnsureWorktrees === undefined ? {} : { reEnsureWorktrees }),
  }
}

function repairHasEffect(plan: WorkspaceRunTaskPlan): boolean {
  const repair = plan.repair
  if (repair === undefined) return false
  if (repair.reEnsureWorktrees === true) return true
  const existing = new Set((plan.facts ?? []).map(fact => fact.id))
  return (repair.facts ?? []).some(fact => !existing.has(fact.id))
}

function applyRepair(plan: WorkspaceRunTaskPlan): WorkspaceRunTaskPlan {
  const repair = plan.repair
  if (repair === undefined) return plan
  const facts: TaskPacketFactInput[] = [...(plan.facts ?? [])]
  const seen = new Set(facts.map(fact => fact.id))
  for (const fact of repair.facts ?? []) {
    if (seen.has(fact.id)) continue
    seen.add(fact.id)
    facts.push(fact.excerpt === undefined ? { id: fact.id } : { id: fact.id, excerpt: fact.excerpt })
  }
  const { repair: _repair, ...base } = plan
  return {
    ...base,
    ...(facts.length === 0 ? {} : { facts }),
  }
}

/**
 * Create the Host-bound run operation surface.
 * @param ctx - real Host context with session query and subagent capacity.
 * @param deps - shared Workspace, Task, Worker, integration, and Context operations.
 * @returns run operations for the bound main Session.
 */
export function createWorkspaceRunOperations(
  ctx: Context,
  deps: {
    workspace: WorkspaceOperations
    tasks: TaskOperations
    worktrees: TaskWorktreeOperations
    taskPackets: TaskPacketOperations
    workers: WorkerOperations
    integration: TaskIntegrationOperations
    context: ContextOperations
    maxConcurrent: number
    store?: WorkspaceRunStore
    grants?: RunGrantStore
    activity?: WorkspaceRunActivity
    /** Heartbeat cadence while a run is live; falls back to the Config default. */
    heartbeatIntervalMs?: number
    /** Age after which a lease heartbeat is stale; falls back to the Config default. */
    heartbeatTimeoutMs?: number
    /** Configured post-integration verification timing; omitted means `each`. */
    verifyTiming?: VerificationTiming
    /** Plugin-owned overall-review state read by the completion hard check. */
    reviews?: FinalReviewStore
    /** Shared batch store, annotated with each Host-parsed orchestrator report. */
    batches?: BatchStore
  },
): WorkspaceRunOperations {
  const { workspace, tasks, taskPackets, workers, integration, context } = deps
  const batches = deps.batches
  const verifyTiming: VerificationTiming = deps.verifyTiming ?? 'each'
  const store = deps.store ?? new WorkspaceRunStore()
  const reviews = deps.reviews ?? new FinalReviewStore()
  const grants = deps.grants ?? new RunGrantStore()
  const activity = deps.activity ?? new WorkspaceRunActivity({
    heartbeatTimeoutMs: deps.heartbeatTimeoutMs ?? DEFAULT_WORKSPACE_RUN_HEARTBEAT_TIMEOUT_MS,
    isHolderActive: holder => ctx.agents.get(SessionId(holder)) !== undefined,
  })
  const heartbeatIntervalMs = deps.heartbeatIntervalMs
    ?? DEFAULT_WORKSPACE_RUN_HEARTBEAT_INTERVAL_MS
  /** One control block per Workspace root while its run loop is active. */
  const activeRuns = new Map<string, ActiveRunControl>()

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

  // A Host restart dropped the in-memory orchestrator scopes. Rebuild them from
  // the persisted suspended run records so a resumed Session keeps its policy.
  void (async () => {
    try {
      const state = await store.read()
      const grantState = await grants.read()
      for (const record of Object.values(state.runs)) {
        if ((record.status !== 'waiting-integration' && record.status !== 'waiting-review')
          || record.grantId === undefined) continue
        const grant = grantState.grants[record.grantId]
        if (grant !== undefined) ensureSuspendedOrchestratorScope(record, grant)
      }
    } catch (error) {
      ctx.logger.warn('superagent: restoring suspended orchestrator scopes failed: %o', error)
    }
  })()

  const signalOption = (signal: AbortSignal | undefined) => (
    signal === undefined ? {} : { signal }
  )

  /**
   * The StopState the loop should adopt at this checkpoint: an explicit stop
   * request (hard wins over soft) or a caller abort signal. All three stop
   * dispatching; a soft stop and a caller abort let the running Workers finish,
   * while a hard stop has already cancelled their activations.
   */
  function stopStateAtCheckpoint(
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
  function isOwnerOrAncestor(control: ActiveRunControl, caller: Agent): boolean {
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

  async function boundRoot(
    agent: Agent,
    signal: AbortSignal | undefined,
    workspaceRoot?: string,
  ): Promise<string> {
    const bound = await workspace.requireBoundMain({
      agent,
      ...(workspaceRoot === undefined ? {} : { workspace: workspaceRoot }),
      ...signalOption(signal),
    })
    return bound.workspace.root
  }

  /**
   * Resolve the Workspace root of one orchestrator start THROUGH the grant it
   * presents: the grant's `workspace` must still be a Superagent Workspace
   * bound to the authorizing main Session, and its layout must still be valid.
   * The orchestrator is a subagent-origin Session and is never itself bound as
   * a main Session. A failed check throws before the lease or any write, so it
   * can never start a run.
   */
  async function orchestratorGrantRoot(
    agent: Agent,
    grantId: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const sessionId = String(agent.id)
    const requested = typeof grantId === 'string' ? grantId.trim() : ''
    if (requested === '') {
      throw new WorkspaceRunError(
        'grant-missing',
        'An orchestrator Session starts only with the run grant id the main Session issued and bound to it. '
          + 'The run was not started.',
      )
    }
    const state = await grants.read()
    const grant = state.grants[requested]
    if (grant === undefined) {
      throw new WorkspaceRunError(
        'grant-missing',
        `Run grant ${JSON.stringify(requested)} does not exist. The run was not started.`,
        { grantId: requested },
      )
    }
    if (grant.orchestrator !== sessionId) {
      throw new WorkspaceRunError(
        'grant-mismatch',
        `Run grant ${grant.id} is bound to orchestrator Session ${grant.orchestrator ?? '(none)'}, `
          + `not the calling orchestrator Session ${sessionId}. The run was not started.`,
        { grantId: grant.id, expectedOrchestrator: grant.orchestrator, orchestrator: sessionId },
      )
    }
    const listed = await workspace.list()
    const record = listed.workspaces.find(candidate => candidate.root === grant.workspace)
    if (record === undefined) {
      throw new WorkspaceRunError(
        'workspace-changed',
        `Run grant ${grant.id} carries Workspace root ${grant.workspace}, which is not a Superagent Workspace. `
          + 'The orchestrator Workspace check failed and the run was not started.',
        { grantId: grant.id, workspace: grant.workspace },
      )
    }
    if (record.mainSessionId !== grant.authorizedBy
      && !(await isPortfolioControllerSession(grant.authorizedBy))) {
      throw new WorkspaceRunError(
        'workspace-changed',
        `Run grant ${grant.id} was authorized by Session ${grant.authorizedBy}, but Workspace ${grant.workspace} `
          + `is now bound to main Session ${record.mainSessionId ?? 'none'}. The orchestrator Workspace check failed `
          + 'and the run was not started; re-authorize from the bound main Session.',
        { grantId: grant.id, authorizedBy: grant.authorizedBy, mainSessionId: record.mainSessionId },
      )
    }
    let inspected
    try {
      inspected = await workspace.inspect({ agent, path: grant.workspace, ...signalOption(signal) })
    } catch (error) {
      throw new WorkspaceRunError(
        'workspace-changed',
        `Run grant ${grant.id} Workspace root ${grant.workspace} failed the Workspace check: ${errorText(error)}. `
          + 'The run was not started.',
        { grantId: grant.id, workspace: grant.workspace },
      )
    }
    if (!inspected.layout.valid) {
      throw new WorkspaceRunError(
        'workspace-changed',
        `Run grant ${grant.id} Workspace root ${grant.workspace} failed the Workspace layout check `
          + `(missing: ${inspected.layout.missing.join(', ')}). The run was not started.`,
        { grantId: grant.id, workspace: grant.workspace, missing: inspected.layout.missing },
      )
    }
    return grant.workspace
  }

  /**
   * The plan an orchestrator may run: exactly the plan its main Session
   * delegated. Omitting the plan uses the delegated plan; presenting a
   * changed plan is refused (an orchestrator cannot change acceptance
   * criteria, goals, non-goals, permissions or write boundaries).
   */
  function delegatedPlanFor(
    scope: OrchestratorScope,
    provided: WorkspaceRunTaskPlan[] | undefined,
  ): WorkspaceRunTaskPlan[] {
    if (provided !== undefined && provided.length > 0 && !sameTaskPlan(scope.plan, provided)) {
      throw new WorkspaceRunError(
        'invalid-plan',
        'An orchestrator cannot change the Task Packet plan the main Session delegated '
          + '(goal, acceptance criteria, non-goals, permissions, repositories, facts, read-only mode, or write boundaries). '
          + 'Call superagent_run action start without a plan, or with the exact delegated plan.',
      )
    }
    return scope.plan
  }

  async function recordContext(
    agent: Agent,
    feature: string,
    taskId: string,
    ticketFile: string | undefined,
    repoScope: readonly string[],
    statement: string,
    openQuestions: readonly string[],
    links: readonly string[],
    warnings: string[],
  ): Promise<string | undefined> {
    const scope: ContextScopeEntry[] = [
      ...repoScope.map(repo => ({ kind: 'repo' as const, value: repo })),
      ...(ticketFile === undefined ? [] : [{ kind: 'doc' as const, value: ticketFile }]),
    ]
    if (scope.length === 0) {
      scope.push({ kind: 'doc', value: `.scratch/${feature}/issues` })
    }
    const id = uniqueContextId(feature, taskId)
    try {
      await context.append({
        agent,
        record: {
          id,
          date: new Date().toISOString().slice(0, 10),
          author: 'workspace-run',
          origin: 'agent-inferred',
          status: 'pending',
          scope,
          statement,
          ...(openQuestions.length === 0 ? {} : { openQuestions: [...openQuestions] }),
          ...(links.length === 0 ? {} : { links: [...links] }),
        },
      })
      return id
    } catch (error) {
      warnings.push(`Context record for ${taskId} could not be appended: ${errorText(error)}`)
      return undefined
    }
  }

  async function runStart(input: WorkspaceRunStartInput): Promise<WorkspaceRunResult> {
      input.signal?.throwIfAborted()
      const agent = input.agent
      const sessionId = String(agent.id)
      const orchestratorScope = orchestratorScopes.get(sessionId)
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

      // Ownership starts with the feature lease: the orchestrator Session (or,
      // on the legacy direct path, the main Session) is the holder. A stale
      // lease left by a dead holder or an expired heartbeat is reclaimed with
      // its reason. A legacy {root} record is still read: a valid one blocks
      // every feature, a stale one is reclaimed.
      const lease: WorkspaceRunActivityLease | undefined = await activity.tryAcquire(root, 'run', sessionId, feature)
      if (lease === undefined) {
        const snapshot = await activity.snapshot(root, feature)
        const active = snapshot?.kind ?? activity.activeKind(root, feature)
        const holder = snapshot === undefined
          ? ''
          : ` It is held by Session ${snapshot.holder} (${snapshot.kind}); `
            + `heartbeat ${snapshot.heartbeatAt} is ${Number.isFinite(snapshot.heartbeatAgeMs) ? `${snapshot.heartbeatAgeMs}ms` : 'an unreadable age'} old `
            + `and the holder is ${snapshot.holderActive ? 'live' : 'not live'}.`
        throw new WorkspaceRunError(
          active === 'recovery' ? 'workspace-busy' : 'run-in-progress',
          active === 'recovery'
            ? `A recovery pass is active for feature ${feature} of this Workspace; wait for it to finish before starting /workspace-run.${holder}`
            : `A /workspace-run loop is already active for feature ${feature} of this Workspace.${holder}`,
          {
            active,
            ...(snapshot === undefined
              ? {}
              : {
                  holder: snapshot.holder,
                  heartbeatAt: snapshot.heartbeatAt,
                  heartbeatAgeMs: snapshot.heartbeatAgeMs,
                  holderActive: snapshot.holderActive,
                }),
          },
        )
      }
      let startedGrantId: string | undefined
      let grantRevoked = false
      let activeControl: ActiveRunControl | undefined
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined
      try {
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
        const listed = await tasks.list({ agent, feature, ...signalOption(input.signal) })
        const runningTasks = listed.tasks.filter(task => task.execution === 'running')
        const planEntries = resolvePlanEntries(effectivePlan, feature, listed.tasks)

        if (runningTasks.length === 0) {
          const missing = listed.tasks
            .filter(task => task.execution === 'pending' && task.eligibility !== 'ineligible' && !planEntries.has(task.id))
            .map(task => task.id)
          if (missing.length > 0) {
            throw new WorkspaceRunError(
              'plan-required',
              `Provide Task Packet inputs for every pending Task before starting the run: ${missing.join(', ')}.`,
              { missing },
            )
          }
        }

        let capacityLimit = deps.maxConcurrent
        let capacityRunning = 0
        try {
          const capacity = ctx.subagents.capacityOf(agent)
          capacityLimit = capacity.limit
          capacityRunning = capacity.running
        } catch (error) {
          ctx.logger.warn('superagent: reading DSH subagent capacity failed: %o', error)
        }
        const maxConcurrent = Math.max(0, Math.min(
          deps.maxConcurrent,
          capacityLimit,
          Math.max(0, capacityLimit - capacityRunning),
        ))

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
                mainSessionId: orchestratorScope === undefined ? sessionId : grant.authorizedBy,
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
        const heartbeat = async (): Promise<void> => {
          const at = await lease.heartbeat()
          if (at === undefined) return
          await store.run(async (state) => {
            const record = state.runs[key]
            if (record === undefined || record.grantId !== runGrantId || record.status !== 'running') return
            record.heartbeatAt = at
            record.heartbeatCount = (record.heartbeatCount ?? 0) + 1
          })
        }
        heartbeatTimer = setInterval(() => {
          void heartbeat().catch((error) => {
            ctx.logger.warn('superagent: writing the run heartbeat failed: %o', error)
          })
        }, heartbeatIntervalMs)
        heartbeatTimer.unref?.()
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

        /** Persist (or clear) the current global-cap wait reason on the run record. */
        const syncCapacityWaitReason = async (): Promise<void> => {
          const waitReason = capacityWaits.size === 0
            ? undefined
            : [...capacityWaits.entries()]
                .map(([taskId, reason]) => `Task ${taskId}: ${reason}`)
                .join(' ')
          await store.run(async (state) => {
            const record = state.runs[key]
            if (record === undefined || record.grantId !== runGrantId) return
            if (waitReason === undefined) delete record.waitReason
            else record.waitReason = waitReason
            record.updatedAt = new Date().toISOString()
          })
        }
        if (lease.reclaimed !== undefined) {
          warnings.push(`Reclaimed a stale run lease for feature ${feature} before starting: ${lease.reclaimed.reason}.`)
        }
        let stop: StopState | undefined
        const runControl: ActiveRunControl = {
          workspace: root,
          feature,
          ownerSessionId: sessionId,
          grantId: runGrantId,
          hardStop: new AbortController(),
          runningWorkers: new Set<string>(),
        }
        activeRuns.set(key, runControl)
        activeControl = runControl

        /**
         * Fold any stop signal visible at this checkpoint into the loop's
         * StopState. A hard stop supersedes an earlier soft stop.
         */
        const observeStop = (): void => {
          const checkpointStop = stopStateAtCheckpoint(runControl, input.signal)
          if (checkpointStop === undefined) return
          if (stop === undefined
            || (checkpointStop.reason === 'hard-stop' && stop.reason !== 'hard-stop')) {
            stop = checkpointStop
          }
        }

        const updateRunTask = async (taskId: string, patch: Partial<WorkspaceRunTaskState>): Promise<void> => {
          await store.run(async (state) => {
            const record = state.runs[key]
            if (record === undefined) return
            const current: WorkspaceRunTaskState = record.tasks[taskId]
              ?? { taskId, attempts: attempts.get(taskId) ?? 0 }
            record.tasks[taskId] = { ...current, ...patch }
            record.updatedAt = new Date().toISOString()
          })
        }

        /**
         * Persist the accumulated loop progress (summary, attempts, launched
         * set and pending queue requests) with the run record. Called before a
         * suspension and at the terminal state so a wake can resume exactly
         * where this invocation stopped.
         */
        const persistProgress = async (): Promise<void> => {
          progress.dispatchedTaskIds = dispatchedTaskIds
          progress.completedTaskIds = completedTaskIds
          progress.stoppedTaskIds = stoppedTaskIds
          progress.contextRecordIds = contextRecordIds
          progress.warnings = warnings
          const tasks: Record<string, WorkspaceRunProgressTaskResult> = {}
          for (const [taskId, result] of taskResults) tasks[taskId] = { ...result }
          progress.tasks = tasks
          progress.attempts = Object.fromEntries(attempts)
          progress.launched = [...launched]
          progress.closeoutRepos = [...closeoutRepos.values()].map(item => ({ ...item }))
          progress.pending = pendingOps
          progress.verificationTaskIds = verificationTaskIds
          progress.closeoutVerifiedRepos = closeoutVerifiedRepos
          await store.run(async (state) => {
            const record = state.runs[key]
            if (record === undefined || record.grantId !== runGrantId) return
            record.progress = progress
            record.updatedAt = new Date().toISOString()
          })
        }

        /** The single Worker dispatch after its worktree exists and the packet validates. */
        const dispatchWorker = async (
          taskId: string,
          plan: WorkspaceRunTaskPlan,
          signal: AbortSignal | undefined,
        ): Promise<WorkerDispatchResult> => {
          const packet = packetInput(agent, feature, taskId, plan, signal)
          let reservedWorker: string | undefined
          try {
            await taskPackets.validate(packet)
            // The caller abort signal is a soft stop: the loop above stops
            // dispatching, but a Worker that is already running is left alone
            // to finish. Only an explicit hard stop cancels its activation.
            const { signal: _callerSignal, ...dispatchPacket } = packet
            return await workers.dispatch({
              ...dispatchPacket,
              hardStop: runControl.hardStop.signal,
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

        const recordTaskResult = (result: WorkspaceRunTaskResult): void => {
          taskResults.set(result.taskId, result)
          if (result.outcome === 'integrated') {
            if (!completedTaskIds.includes(result.taskId)) completedTaskIds.push(result.taskId)
          } else if (!stoppedTaskIds.includes(result.taskId)) {
            stoppedTaskIds.push(result.taskId)
          }
          if (result.contextRecordId !== undefined && !contextRecordIds.includes(result.contextRecordId)) {
            contextRecordIds.push(result.contextRecordId)
          }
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
            stop = stop ?? { reason: 'integration-failed', taskId, message }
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
            const contextRecordId = await recordContext(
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
          stop = stop ?? {
            reason: verificationFailure ? 'verification-failed' : 'integration-blocked',
            taskId,
            message,
          }
          const contextRecordId = await recordContext(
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

        const handleDispatchResult = async (
          taskId: string,
          result: WorkerDispatchResult,
          allowRetry: boolean,
          plan: WorkspaceRunTaskPlan,
        ): Promise<void> => {
          const attempt = attempts.get(taskId) ?? 1
          await updateRunTask(taskId, {
            attempts: attempt,
            lastWorker: result.worker,
            lastOutcome: result.outcome,
            execution: result.execution,
          })
          const read = await tasks.read({
            agent,
            feature,
            task: taskId,
            ...signalOption(input.signal),
          })
          if (result.outcome === 'done' || result.execution === 'review') {
            // The Ticket is in `review` now. The loop's integration scheduler
            // enqueues the request on the Workspace serial queue without
            // blocking this loop, and may keep dispatching other ready work.
            integrationDue.add(taskId)
            return
          }

          const reports = workerReportCount(read.task)
          const canRepair = repairHasEffect(plan)
          if (allowRetry && stop === undefined && reports <= 1 && canRepair) {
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
          const message = `Task ${taskId} ended ${result.execution} ${repairDetail}; the scene is preserved for follow-up.`
          const reason = result.execution === 'needs-decision'
            ? 'task-needs-decision'
            : result.execution === 'failed'
              ? 'task-failed'
              : 'task-blocked'
          stop = stop ?? { reason, taskId, message }
          const contextRecordId = await recordContext(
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

        /** Record the failure of the one pre-authorized bounded repair retry. */
        const recordRepairDispatchFailure = async (
          taskId: string,
          error: unknown,
          retryResult: NonNullable<WorkspaceRunPendingRequest['retryResult']>,
          plan: WorkspaceRunTaskPlan | undefined,
        ): Promise<void> => {
          const message = `Bounded repair retry for Task ${taskId} could not be dispatched without new authorization: ${errorText(error)}`
          stop = stop ?? { reason: 'repair-failed', taskId, message }
          let file: string | undefined
          try {
            file = (await tasks.read({
              agent,
              feature,
              task: taskId,
              ...signalOption(input.signal),
            })).task.file
          } catch {
            file = undefined
          }
          const contextRecordId = await recordContext(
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
            execution: retryResult.execution,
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
            execution: retryResult.execution,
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
          if (basePlan === undefined) {
            const message = `Task ${taskId} became ready without a Task Packet input; describe its plan and start a new explicit run.`
            stop = stop ?? { reason: 'plan-required', taskId, message }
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
          attempts.set(taskId, (attempts.get(taskId) ?? 0) + 1)
          if (!retry) dispatchedTaskIds.push(taskId)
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
            stop = stop ?? { reason: 'integration-failed', taskId: task.id, message }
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
            // After a stop no NEW integration starts, but the reviewed result
            // of a Worker that was allowed to finish is still integrated, as
            // the synchronous loop did before a soft stop.
            && (stop === undefined || integrationDue.has(task.id)))
          if (reviewed === undefined) return false
          await enqueueIntegration(reviewed)
          return true
        }

        const handleSettled = async (item: SettledDispatch): Promise<void> => {
          const plan = item.plan ?? plans.get(item.taskId)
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
            stop = stop ?? { reason: 'dispatch-failed', taskId: item.taskId, message }
            let task: TaskView | undefined
            try {
              task = (await tasks.read({
                agent,
                feature,
                task: item.taskId,
                ...signalOption(input.signal),
              })).task
            } catch {
              task = undefined
            }
            recordTaskResult({
              taskId: item.taskId,
              execution: task?.execution ?? 'pending',
              outcome: 'dispatch-error',
              attempts: attempts.get(item.taskId) ?? 1,
              retried: (attempts.get(item.taskId) ?? 1) > 1,
              message,
            })
            await updateRunTask(item.taskId, {
              attempts: attempts.get(item.taskId) ?? 1,
              lastOutcome: 'dispatch-error',
              ...(task === undefined ? {} : { execution: task.execution }),
            })
            return
          }
          if (plan === undefined) {
            const message = `Task ${item.taskId} became ready without a Task Packet input; describe its plan and start a new explicit run.`
            stop = stop ?? { reason: 'plan-required', taskId: item.taskId, message }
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
              item.retry === true ? false : stop === undefined,
              plan,
            )
          } catch (error) {
            const message = `Task ${item.taskId} outcome handling failed: ${errorText(error)}`
            stop = stop ?? { reason: 'run-failed', taskId: item.taskId, message }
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

        /**
         * Whether this run is owned by a delegated Run Orchestrator (the
         * product path). Only a real orchestrator scope returns to a separate
         * Session that must perform the feature's overall review; a legacy
         * main-Session-owned start (even one that names itself as the grant
         * orchestrator) finishes in the same call and the main Session records
         * the review through the same review tool, so the Host completion gate
         * does not apply to it.
         */
        const reviewGateApplies = orchestratorScope !== undefined

        /**
         * The Host's hard overall-review check: every Task is done and
         * integrated, and the feature's latest recorded review covers exactly
         * this Task id set. A missing or stale review is never a completion.
         */
        const readReviewGate = async (tasksNow: readonly TaskView[]): Promise<RunReviewGate> => {
          const everyTaskIntegrated = tasksNow.length > 0
            && tasksNow.every(task => task.execution === 'done' && isIntegratedTask(task))
          if (!everyTaskIntegrated) return { kind: 'missing' }
          try {
            const state = await reviews.read()
            const record = state.reviews[finalReviewStateKey(root, feature)]
            if (record === undefined) return { kind: 'missing' }
            const taskIds = tasksNow.map(task => task.id).sort()
            if (!sameTaskIdSet(record.reviewedTaskIds, taskIds)) return { kind: 'missing' }
            return record.verdict === 'pass' ? { kind: 'pass' } : { kind: 'findings', record }
          } catch (error) {
            ctx.logger.warn('superagent: reading the overall review state for the run completion check failed: %o', error)
            return { kind: 'missing' }
          }
        }

        /**
         * Prompt the orchestrator to perform the overall review now, through
         * the same tree message mechanism that wakes a suspended integration
         * run. The run is persisted as `waiting-review` and its grant stays
         * valid; recording the review (or `auxiliary`) closes the run on the
         * Host side. At most one prompt is sent per suspension.
         */
        const sendReviewWake = async (): Promise<boolean> => {
          if (progress.reviewWoken === true) return true
          let record: WorkspaceRunRecord | undefined
          try {
            record = (await store.read()).runs[key]
          } catch (error) {
            ctx.logger.warn('superagent: reading the run state for the overall-review prompt failed: %o', error)
            return false
          }
          if (record === undefined || record.grantId !== runGrantId || record.owner === undefined) return false
          let grant: RunGrantRecord | undefined
          try {
            grant = (await grants.read()).grants[runGrantId]
          } catch (error) {
            ctx.logger.warn('superagent: reading the run grant for the overall-review prompt failed: %o', error)
            return false
          }
          if (grant === undefined || grant.orchestrator !== record.owner) return false
          progress.reviewWoken = true
          await persistProgress()
          const text = [
            `SUPERAGENT_REVIEW_REQUIRED: the run for feature ${record.feature} is not complete.`,
            `Every Task of feature ${record.feature} is done and integrated, but the feature has no current pass overall review.`,
            'Perform the overall review now, before anything else.',
            `Call superagent_review action "status" for feature ${record.feature}, then action "record" with verdict "pass" `
              + '(or verdict "findings" with the findings text) or action "auxiliary" for the official read-only reviewer.',
            'Do not final-reply while the run is waiting-review, and do not start a new run: the grant stays valid and the Host closes the run when the review is recorded.',
            'A pass review completes the run; a findings verdict marks the run needs-decision and leaves the decision to the human (no Task ticket is created automatically).',
          ].join('\n')
          const mainAgent = ctx.agents.get(SessionId(record.mainSessionId))
          const owner = record.owner
          if (mainAgent === undefined) {
            progress.reviewWoken = false
            try {
              await persistProgress()
            } catch {
              // The run record is already persisted; a later start retries.
            }
            ctx.logger.warn(
              'superagent: cannot prompt the run orchestrator %s for the overall review: the authorizing main Session is not live',
              record.owner,
            )
            return false
          }
          // Deliver the prompt as its own turn instead of steering the turn
          // that is still inside this start call. The delayed send is what lets
          // an orchestrator that final-replies right after start get a fresh
          // turn from the Host; the delivery re-reads the run and skips when the
          // review was already recorded in the meantime.
          const timer = setTimeout(() => {
            void (async () => {
              try {
                const current = (await store.read()).runs[key]
                if (current === undefined
                  || current.status !== 'waiting-review'
                  || current.grantId !== runGrantId) {
                  return
                }
                await ctx.subagents.sendMessage(
                  mainAgent,
                  SessionId(owner),
                  [{ type: 'text', text }],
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
              }
            })()
          }, 250)
          timer.unref?.()
          return true
        }

        const finalize = async (finalStop: StopState | undefined): Promise<WorkspaceRunResult> => {
          let status: WorkspaceRunStatus = finalStop === undefined ? 'completed' : 'stopped'
          let stopState: StopState | undefined = finalStop
          let waitingReview = false
          let reviewWakeSent = false
          if (finalStop === undefined && reviewGateApplies) {
            try {
              const listed = await tasks.list({ agent, feature, ...signalOption(input.signal) })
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
              const listed = await tasks.list({ agent, feature, ...signalOption(input.signal) })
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
            reviewWakeSent = await sendReviewWake()
            const taskSummary = [...taskResults.values()].sort((left, right) => left.taskId.localeCompare(right.taskId))
            const lines: string[] = [
              `Workspace run for feature ${feature} is suspended in waiting-review: every Task is done and integrated, `
                + 'but the feature has no current pass overall review.',
              'The run is not complete. '
                + (reviewWakeSent
                  ? 'The Host prompted the run orchestrator to perform the overall review now.'
                  : 'The Host could not deliver the prompt; the orchestrator must perform the overall review before the run can complete.'),
              `Record it with superagent_review action "status" then action "record" (verdict pass or findings) or action "auxiliary" for feature ${feature}.`,
              `The grant ${runGrantId} is still valid; the Host closes the run when the review is recorded.`,
            ]
            if (warnings.length > 0) lines.push(`Warnings: ${warnings.join(' ')}`)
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
              const stillReview = (await tasks.list({ agent, feature })).tasks
                .filter(task => task.execution === 'review')
              for (const task of stillReview) {
                await tasks.setExecution({ agent, feature, task: task.id, state: 'blocked' })
                warnings.push(
                  `Task ${task.id} was still in review when the run stopped (${stopState.reason}); `
                    + 'it is now blocked and enters need_you for a human decision.',
                )
              }
            } catch (error) {
              warnings.push(
                `Tasks still in review when the run stopped could not be moved to blocked: ${errorText(error)}`,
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
          stop = {
            reason: 'running-task',
            taskId: runningTasks[0]?.id,
            message: `Running Task(s) already reference active Worker Sessions: ${names}. `
              + 'The run will not launch a duplicate Worker; recover or finish those Tasks before starting another run.',
          }
          return await finalize(stop)
        }

        if (maxConcurrent === 0) {
          const readiness = await tasks.readiness({ agent, feature, ...signalOption(input.signal) })
          if (readiness.tasks.some(task => task.execution !== 'done')) {
            stop = {
              reason: 'capacity-exhausted',
              message: 'No Worker slot is available under Config worker.maxConcurrent and the DSH subagent capacity; no Task was dispatched.',
            }
          }
          return await finalize(stop)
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
            stop = stop ?? { reason: 'verification-failed', taskId, message }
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
            stop = stop ?? { reason: 'verification-failed', taskId, message }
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
              stop = stop ?? {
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
          if (stop !== undefined) return false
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
            stop = stop ?? { reason: 'verification-failed', taskId: blocked.id, message }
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
          if (stop !== undefined || verifyTiming !== 'closeout' || closeoutRepos.size === 0) return false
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
              stop = stop ?? { reason: 'verification-failed', taskId: target.taskId, message }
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
         * the main Session (the legacy direct path) waits here for the queue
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
          if (stop === undefined && orchestratorOwned) return 'suspended'
          // Legacy direct main-Session start: wait for one in-process terminal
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

        try {
          while (true) {
            observeStop()
            if (settled.length > 0) {
              const item = settled.shift()!
              inFlight.delete(item.taskId)
              await handleSettled(item)
              continue
            }

            if (await applyPendingResults()) continue

            if (await integrateReviewed()) continue

            if (stop === undefined) {
              if (await scheduleVerificationRetry()) continue

              // A Task whose worktree request is still pending already holds
              // its concurrency slot, even before the Worker dispatch begins.
              const pendingWorktreeCount = pendingOps.filter(op => op.purpose === 'worktree').length
              const slots = maxConcurrent - inFlight.size - pendingWorktreeCount
              if (slots > 0) {
                const readiness = await tasks.readiness({ agent, feature, ...signalOption(input.signal) })
                const ready = readiness.tasks
                  .filter(task => task.ready && task.execution === 'pending'
                    && !inFlight.has(task.id) && !launched.has(task.id))
                  .slice(0, slots)
                for (const task of ready) {
                  const plan = plans.get(task.id)
                  if (plan === undefined) {
                    stop = {
                      reason: 'plan-required',
                      taskId: task.id,
                      message: `Task ${task.id} is ready without a Task Packet input; the run stopped before dispatch.`,
                    }
                    break
                  }
                  launched.add(task.id)
                  await beginDispatch(task.id, plan, false)
                }
              }
            }

            if (inFlight.size === 0) {
              if (pendingOps.length > 0) {
                if (await suspendOrWait() === 'suspended') return await suspendedResult()
                continue
              }
              if (stop !== undefined) break
              const readiness = await tasks.readiness({ agent, feature, ...signalOption(input.signal) })
              const stillReady = readiness.tasks.some(task => task.ready && task.execution === 'pending'
                && !inFlight.has(task.id) && !launched.has(task.id))
              if (stillReady) continue
              const unfinished = readiness.tasks.filter(task => task.execution !== 'done')
              if (unfinished.length > 0) {
                stop = {
                  reason: 'no-ready-tasks',
                  message: `No ready Task remains, but unfinished Tasks exist: ${unfinished.map(task => `${task.id} (${task.execution})`).join(', ')}. The scene is preserved.`,
                }
                break
              }
              if (await scheduleCloseout()) continue
              break
            }

            observeStop()
            await Promise.race([
              ...inFlight.values(),
              ...pendingOps.map(op => integration.waitQueueRequest(op.requestId, input.signal)),
            ])
          }
        } catch (error) {
          stop = stop ?? {
            reason: 'run-failed',
            message: `The run loop stopped on an error: ${errorText(error)}`,
          }
          await Promise.allSettled([...inFlight.values()])
        }

        return await finalize(stop)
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
      if (scope !== undefined) {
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
    if (!isOwnerOrAncestor(control, agent)) {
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
        label: `superagent orchestrator ${feature}`,
        name,
        childId: SessionId(orchestratorId),
        parent: agent,
        signal: new AbortController().signal,
        cwd: root,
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
            row.feature === feature && row.orchestrator === orchestratorId && row.kind === 'run-start-failed'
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

/** Resolve one `/workspace-run` feature; reused by run recovery without duplicating selection rules. */
export { resolveFeature as resolveWorkspaceFeature }
