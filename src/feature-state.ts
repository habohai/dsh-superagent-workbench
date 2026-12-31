/**
 * Pure derived feature-state projection.
 *
 * One feature's `stage`, `flags` and `counts` are computed from the records
 * that already exist: the ticket views (`TaskOperations.list`), the feature's
 * run record (`WorkspaceRunStore.read()`), its overall review record
 * (`FinalReviewStore.read()`), the live Session registry (`ctx.agents.get`)
 * and the repair-request ledger (`RepairRequestStore.read()`).
 *
 * Nothing here is persisted, cached, or written back: every call re-reads the
 * existing readers and returns a fresh plain object. There is no state file
 * and no new persistent field.
 *
 * Stage order is fixed and first hit wins:
 *   empty -> done -> unreviewed -> running -> waiting -> ready -> stalled -> stopped
 *
 * `waiting` covers both a run suspended at `waiting-integration` and a feature
 * whose only remaining tickets are themselves waiting on a self-healing
 * condition (a ticket of the same feature, a dependent feature, or a Worker
 * slot). A waiting ticket is never a person row, so a feature with waiting work
 * is visible instead of looking silently stalled.
 *
 * `flags` are independent of the stage. `counts` count tickets, never
 * sub-states, and `counts.ready` is exactly `TaskView.ready` /
 * `TaskOperations.readiness().ready`.
 */

import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  featureArchivedIssuesPath,
  featureArchivedSpecPath,
  isFeatureArchiveDirectoryName,
  isFeatureArchived,
} from './feature-archive.js'
import {
  measureSpecBudget,
  readFeatureDependencyState,
  readFeatureSpecContent,
  schedulabilityFromTasks,
} from './feature-schedulability-read.js'
import type { FeatureDependencyReaders, SpecBudget } from './feature-schedulability-read.js'
import type { FeatureDependencyStatus, FeatureSchedulability } from './feature-schedulability.js'
import { FinalReviewStore, finalReviewStateKey } from './final-review.js'
import type { FinalReviewRecord, FinalReviewState } from './final-review.js'
import { HYGIENE_ZOMBIE_DAYS, computeHygieneSweep, readMissingSpecPaths } from './hygiene-sweep.js'
import type {
  HygieneSweepFeatureFact,
  HygieneSweepResult,
  HygieneSweepTicketFact,
} from './hygiene-sweep.js'
import { hostLanguage } from './host-language.js'
import { PortfolioControllerStore } from './portfolio-controller.js'
import { RepairRequestStore, checkCandidates } from './repair-requests.js'
import { RetroLedgerStore, retroReadModel } from './retro-ledger.js'
import type { RetroDoneFeatureFact, WorkspaceRetroRead } from './retro-ledger.js'
import type { RepairRequest, RepairRequestState } from './repair-requests.js'
import { TaskOperationError, normalizeTaskFeature, partitionFinalisedTasks } from './task-operations.js'
import type { TaskOperations, TaskView } from './task-operations.js'
import type { TaskStage, TaskWaitingOn } from './task-stage.js'
import { WorkspaceStore } from './workspace-store.js'
import { WorkspaceRunStore, workspaceRunStateKey } from './workspace-run.js'
import type { WorkspaceRunRecord, WorkspaceRunState } from './workspace-run.js'
import { profileVerifyConfigOf, readWorkspaceVerifyVisibility } from './workspace-verify-config.js'
import type { WorkspaceVerifyVisibility } from './workspace-verify-config.js'
import type { VerificationConfig } from './config.js'

/** The eight derived feature stages, written in their fixed decision order. */
export const FEATURE_STAGES = [
  'empty',
  'done',
  'unreviewed',
  'running',
  'waiting',
  'ready',
  'stalled',
  'stopped',
] as const

/** One derived feature stage. */
export type FeatureStage = (typeof FEATURE_STAGES)[number]

/** The four independent feature flags, in their fixed output order. */
export const FEATURE_FLAGS = ['blocked', 'awaiting-human', 'repair-request', 'archived'] as const

/** One independent feature flag. */
export type FeatureFlag = (typeof FEATURE_FLAGS)[number]

/**
 * One ticket row of the feature projection, for the panel's stage board.
 *
 * It is copied verbatim from the same `TaskView` the readiness read uses, so
 * the panel never re-derives a stage or a wait condition. The field is
 * additive: an older consumer that only reads `stage` / `flags` / `counts`
 * keeps working, and an older Host may omit it entirely.
 */
export interface FeatureStateTask {
  /** Task id `<feature>/<number>`. */
  id: string
  /** Ticket number as written in the ticket file (such as `01`). */
  number: string
  title: string
  /** The ticket's recorded `**Execution:**` value. */
  execution: string
  /** Derived Task stage; `waiting` is self-healing, never a person row. */
  stage: TaskStage
  /** What the ticket waits for; present exactly when `stage` is `waiting`. */
  waitingOn?: TaskWaitingOn
}

/** Ticket counts exposed by the projection. */
export interface FeatureStateCounts {
  total: number
  done: number
  blocked: number
  ready: number
}

/** The derived state of one feature. */
export interface FeatureState {
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** Whether `.scratch/<feature>/spec.md` exists (the `empty` gate uses it). */
  hasSpec: boolean
  stage: FeatureStage
  flags: FeatureFlag[]
  counts: FeatureStateCounts
  /**
   * The feature's tickets as the shared Task views describe them, in ticket
   * order. Additive: the panel's 进行中 / 等待中 board reads it, while an older
   * Host may omit it. Every call re-reads the tickets, so a cleared wait
   * condition shows up on the very next projection.
   */
  tasks?: FeatureStateTask[]
  /**
   * The one readable schedulability verdict of this feature: whether a run may
   * start under the existing admission rules, and when not, the single reason
   * (missing spec / no tickets / non-compliant tickets / no ticket can start)
   * plus the next step. Derived by the same check the controller uses, never
   * recomputed by the Client. Optional so an older Host response and a test
   * fixture stay valid; this Host always fills it.
   */
  schedulability?: FeatureSchedulability
  /**
   * The spec size budget measured from the same `spec.md` the projection
   * reads: line and byte counts, plus each dimension's excess when over the
   * 200-line / 8 KiB budget. It is a hygiene flag only and never changes the
   * stage, the flags or the schedulability verdict. Absent when the feature
   * has no spec, and optional so an older Host response stays valid.
   */
  specBudget?: SpecBudget
}

/** The review facts read from the current overall-review record. */
export interface FeatureStateReviewInput {
  verdict: string
  reviewedTaskIds: readonly string[]
}

/**
 * Everything needed to derive one feature's state, as plain data.
 *
 * The production reader fills this from the existing readers; tests can build
 * the same shape directly from `TaskView` fixtures. Deriving from this input
 * performs no I/O.
 */
export interface FeatureStateInput {
  feature: string
  hasSpec: boolean
  /** The same ticket views `TaskOperations.list` returns. */
  tasks: readonly TaskView[]
  /** The feature's latest run record, when any. */
  run?: Pick<WorkspaceRunRecord, 'status'>
  /** The feature's current overall-review record, when any. */
  review?: FeatureStateReviewInput
  /** The repair requests recorded for this feature (any status). */
  repairRequests?: readonly Pick<RepairRequest, 'status'>[]
  /** Whether the explicit archive marker exists in the feature directory. */
  archived?: boolean
  /**
   * The derived same-Workspace dependency status, when the feature declares a
   * `**Depends on:**` line. Absent keeps every dependency-free feature exactly
   * as before; the reader fills it from the same specs / tickets / reviews.
   */
  dependency?: FeatureDependencyStatus
  /**
   * The measured spec budget, when the caller already read the spec. It is
   * copied into the projection as-is; deriveFeatureState never lets it change
   * a stage, a flag or the schedulability verdict.
   */
  specBudget?: SpecBudget
}

function sameTaskIdSet(reviewed: readonly string[], taskIds: readonly string[]): boolean {
  const left = new Set(reviewed)
  const right = new Set(taskIds)
  if (left.size !== right.size) return false
  for (const id of left) {
    if (!right.has(id)) return false
  }
  return true
}

/**
 * Whether the recorded overall review is the *current* pass for this Task set:
 * its `reviewedTaskIds` cover exactly the feature's current finalised ticket
 * ids (a draft is outside the current Task set) and its verdict is `pass`.
 *
 * This is the same currentness the run completion gate uses
 * (`reviewedTaskIds` equals the current finalised id set), so a review recorded
 * before a ticket was added is stale and never yields `done`; finalising a
 * draft adds it to the set, so the older pass becomes stale in exactly the
 * same way.
 * @param tasks - the feature's current ticket views.
 * @param review - the recorded overall-review summary, when any.
 * @returns true only for a current `pass` review.
 */
export function isCurrentPassReview(
  tasks: readonly Pick<TaskView, 'id' | 'execution'>[],
  review: FeatureStateReviewInput | undefined,
): boolean {
  if (review === undefined || review.verdict !== 'pass') return false
  // The overall review covers the finalised Task set only: a draft ticket is
  // outside the current Task set, so it neither invalidates nor extends a pass.
  // Once it is finalised it joins this id set and the old pass becomes stale.
  const { finalised } = partitionFinalisedTasks(tasks)
  // A dropped ticket is cancelled, not reviewed: the pass covers the finalised
  // tickets that still count.
  const covered = finalised.filter(task => task.execution !== 'dropped')
  return sameTaskIdSet(review.reviewedTaskIds, covered.map(task => task.id))
}

/**
 * Derive one feature's `{ stage, flags, counts }` from already-loaded records.
 *
 * Pure: no file access, no cache, no mutation of the input.
 * @param input - ticket views and the feature's run / review / repair records.
 * @returns the derived feature state.
 */
export function deriveFeatureState(input: FeatureStateInput): FeatureState {
  const tasks = input.tasks
  // A dropped ticket is a human decision to cancel it and is no longer part of
  // the current Task set: counting it would leave a cancelled feature at
  // "42/43 done" forever and keep its stage from ever reaching done.
  const active = tasks.filter(task => task.execution !== 'dropped')
  const counts: FeatureStateCounts = {
    total: active.length,
    done: active.filter(task => task.execution === 'done').length,
    blocked: active.filter(task => task.execution === 'blocked').length,
    // `TaskView.ready` is already true only for a pending, unblocked ticket;
    // keep the pending check here so a draft never counts as a ready ticket.
    ready: active.filter(task => task.execution === 'pending' && task.ready).length,
  }

  const flags: FeatureFlag[] = []
  if (counts.blocked > 0) flags.push('blocked')
  if (tasks.some(task => task.stage === 'person')) flags.push('awaiting-human')
  if ((input.repairRequests ?? []).some(request => request.status === 'open')) {
    flags.push('repair-request')
  }
  if (input.archived === true) flags.push('archived')

  const stage = deriveStage(input, counts)
  const runStatus = input.run?.status
  const schedulability = schedulabilityFromTasks({
    feature: input.feature,
    hasSpec: input.hasSpec,
    archived: input.archived === true,
    ...(runStatus === 'running' || runStatus === 'waiting-integration' || runStatus === 'waiting-review'
      ? { runActive: true }
      : {}),
    tasks,
    ...(input.dependency === undefined ? {} : { dependency: input.dependency }),
  })
  return {
    feature: input.feature,
    hasSpec: input.hasSpec,
    stage,
    flags,
    counts,
    tasks: tasks.map(task => ({
      id: task.id,
      number: task.number,
      title: task.title,
      execution: task.execution,
      stage: task.stage,
      ...(task.waitingOn === undefined ? {} : { waitingOn: task.waitingOn }),
    })),
    schedulability,
    ...(input.specBudget === undefined ? {} : { specBudget: input.specBudget }),
  }
}

/**
 * Apply the fixed stage order; the first rule that matches wins.
 * @param input - derivation input.
 * @param counts - the ticket counts already computed for the same input.
 * @returns the stage.
 */
function deriveStage(input: FeatureStateInput, counts: FeatureStateCounts): FeatureStage {
  // 1. empty: no spec.md, or a spec without any ticket.
  if (!input.hasSpec || counts.total === 0) return 'empty'

  // A draft is not part of the current Task set. The done/unreviewed stages
  // look at the finalised tickets only, matching the overall-review gate; draft
  // tickets stay visible through counts/flags and the review closeout.
  const { finalised: finalisedAll } = partitionFinalisedTasks(input.tasks)
  const finalised = finalisedAll.filter(task => task.execution !== 'dropped')
  const allDone = finalised.length > 0 && finalised.every(task => task.execution === 'done')

  // 2. done: every finalised ticket is execution=done and the overall review
  //    is a current pass for exactly this finalised ticket set.
  if (allDone && isCurrentPassReview(input.tasks, input.review)) return 'done'

  // 3. unreviewed: every finalised ticket is done but there is no current pass
  //    review (this includes a run suspended at `waiting-review`).
  if (allDone) return 'unreviewed'

  const status: string | undefined = input.run?.status

  // 4. running: the run record is currently running. A dependency that became
  //    unmet after the run started never pulls a running feature back.
  if (status === 'running') return 'running'

  // 4b. waiting on another feature: the spec's `**Depends on:**` is not
  //     satisfied (or forms a cycle / names a feature this Workspace lacks).
  //     A dependency wait is self-healing, never a person row, so the feature
  //     shows as waiting instead of ready-and-refused or silently stalled.
  if (input.dependency !== undefined && input.dependency.state !== 'satisfied') return 'waiting'

  // 5. waiting: the run is waiting for an integration queue request, or the
  //    only remaining finalised tickets wait on a self-healing condition.
  if (status === 'waiting-integration') return 'waiting'
  if (counts.ready === 0 && finalised.some(task => task.stage === 'waiting')) return 'waiting'

  // 6. ready: at least one pending ticket is unblocked. `TaskView.ready` is the
  //    exact predicate `TaskOperations.readiness().ready` filters on. A draft
  //    ticket is not pending, so it never makes the feature ready.
  if (counts.ready > 0) return 'ready'

  const runInFlight = status === 'running' || status === 'waiting-integration'
  const runStopped = status === 'stopped' || status === 'failed'

  // 7. stalled: nothing can advance and no run is in flight. A run that ended
  //    stopped/failed is not "stalled": rule 8 names that state.
  if (!runInFlight && !runStopped) return 'stalled'

  // 8. stopped: the run ended stopped/failed and no newer ready ticket exists
  //    (a ready ticket would already have hit rule 6).
  return 'stopped'
}

/** How a Session looks right now, as derived from `ctx.agents.get()`. */
export type FeatureSessionState = 'idle' | 'busy' | 'cold' | 'unrecorded'

/** One Session slot of the Workspace-level `sessions` section. */
export interface FeatureSessionView {
  sessionId?: string
  state: FeatureSessionState
}

/** The feature orchestrator Session slot. */
export interface OrchestratorSessionView extends FeatureSessionView {
  feature: string
}

/** One active Worker Session slot. */
export interface WorkerSessionView extends FeatureSessionView {
  feature: string
  taskId: string
}

/** The Workspace-level `sessions` section (not repeated per feature). */
export interface WorkspaceSessionsView {
  controller: FeatureSessionView
  planning: FeatureSessionView
  orchestrators: OrchestratorSessionView[]
  workers: WorkerSessionView[]
}

/** The Session facts of one feature used by the Workspace `sessions` section. */
export interface FeatureSessionsInput {
  feature: string
  tasks: readonly Pick<TaskView, 'id' | 'execution' | 'worker'>[]
  run?: Pick<WorkspaceRunRecord, 'owner' | 'planningSessionId'>
}

/** Input for deriving the Workspace-level `sessions` section. */
export interface WorkspaceSessionsInput {
  /** Controller Session id from `portfolio-controller.json`, when recorded. */
  controllerSessionId?: string
  /** Domain Lead id from the Workspace record's `planningSessionId`, when recorded. */
  planningSessionId?: string
  features: readonly FeatureSessionsInput[]
  /**
   * Status of a live Session (`ctx.agents.get(sessionId)?.status`), or
   * undefined when the Session is not live (cold).
   */
  sessionStatus(sessionId: string): string | undefined
}

function sessionView(
  sessionId: string | undefined,
  sessionStatus: (sessionId: string) => string | undefined,
): FeatureSessionView {
  const id = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (id === '') return { state: 'unrecorded' }
  const status = sessionStatus(id)
  if (status === undefined) return { sessionId: id, state: 'cold' }
  return { sessionId: id, state: status === 'idle' ? 'idle' : 'busy' }
}

/**
 * Derive the Workspace-level `sessions` section from Session ids and live
 * Session status. This is a pure function: the caller supplies the lookup.
 *
 * - controller: from `portfolio-controller.json` (idle / busy / cold / unrecorded)
 * - planning: from the Workspace record's `planningSessionId`
 * - orchestrators: one per feature whose run record names `owner` (or, for a
 *   legacy record, the Domain Lead), ordered by feature name
 * - workers: the live Worker of every ticket whose execution is `running`,
 *   ordered by feature name then ticket id
 * @param input - Session ids and the live-status lookup.
 * @returns the sessions section.
 */
export function deriveWorkspaceSessions(input: WorkspaceSessionsInput): WorkspaceSessionsView {
  const features = [...input.features].sort((left, right) => left.feature.localeCompare(right.feature))
  const orchestrators: OrchestratorSessionView[] = []
  const workers: WorkerSessionView[] = []

  for (const feature of features) {
    const owner = typeof feature.run?.owner === 'string' && feature.run.owner.trim() !== ''
      ? feature.run.owner
      : feature.run?.planningSessionId
    const orchestratorId = owner
    if (orchestratorId !== undefined && orchestratorId.trim() !== '') {
      orchestrators.push({
        feature: feature.feature,
        ...sessionView(orchestratorId, input.sessionStatus),
      })
    }
    const active = feature.tasks
      .filter(task => task.execution === 'running')
      .filter(task => typeof task.worker === 'string' && task.worker.trim() !== '' && task.worker !== 'none')
      .sort((left, right) => left.id.localeCompare(right.id))
    for (const task of active) {
      workers.push({
        feature: feature.feature,
        taskId: task.id,
        ...sessionView(task.worker, input.sessionStatus),
      })
    }
  }

  return {
    controller: sessionView(input.controllerSessionId, input.sessionStatus),
    planning: sessionView(input.planningSessionId, input.sessionStatus),
    orchestrators,
    workers,
  }
}

/**
 * Name-only reference to one archived feature of the shared Workspace
 * projection.
 *
 * Archived features are skipped as soon as the `.archive.json` marker is
 * found, before any ticket, spec, run, review or repair projection is derived
 * or any cold-storage content is read. This reference therefore carries the
 * feature name and nothing else: no `tasks`, no `counts`, no `flags` and no
 * spec budget. It only lets consumers that must exclude archived runs (run
 * activity) know which feature names are archived; the model-facing
 * `superagent_status` Workspace output drops the list entirely.
 */
export interface WorkspaceArchivedFeature {
  /** Feature directory name under `.scratch/`. */
  feature: string
}

/** The Workspace-level aggregate returned by the projection reader. */
export interface WorkspaceFeatureState {
  workspace: string
  /** Every non-archived feature projection, sorted by feature name. */
  features: FeatureState[]
  /**
   * Name-only references to the archived features of this Workspace, sorted
   * by feature name. Archived features are left out of `features`, out of
   * `sessions`, out of the hygiene sweep and out of the retro facts; deriving
   * them never reads tickets, spec, run, review or repair projections, so this
   * list is only `{ feature }` per archived name and never cold content. The
   * `superagent_status` tool omits it from its Workspace output.
   */
  archived: WorkspaceArchivedFeature[]
  /** The Workspace-level Session section (not repeated per feature). */
  sessions: WorkspaceSessionsView
  /**
   * Whether this Workspace has any post-integration verification configured:
   * a valid `.scratch/verify-config.json` or a non-empty profile fallback.
   * When neither exists the status is `unconfigured` with a Domain Lead
   * reminder (probe candidates -> human confirmation -> write the config).
   * It is purely informational: it never changes scheduling and never blocks a
   * run. Optional so an older Host response stays valid.
   */
  verify?: WorkspaceVerifyVisibility
  /**
   * The hygiene count: how many anomalies the read-only sweep found right now.
   * It is a count only — nothing is pushed, scheduled or written — and it is
   * the same derivation the on-demand detail entry (`hygiene()`) lists. The
   * object stays open so a newer Host may add a field.
   */
  hygiene: WorkspaceHygieneCount
  /**
   * The Workspace retro read model: the ledger cursor plus how many features
   * turned `done` after it, and the one localized hint sentence when that
   * count is positive. Additive/optional so an older Host response and a test
   * fixture stay valid; this Host always fills it. It is a read only — no
   * message, timer, `need_you` row or file write is created for it.
   */
  retro?: WorkspaceRetroRead
}

/** The count the Workspace status read carries. */
export interface WorkspaceHygieneCount {
  /** Every anomaly row across the six hygiene groups. */
  count: number
}

/** Query for one feature's projection. */
export interface FeatureStateQuery {
  agent: Agent
  workspace: string
  feature: string
  signal?: AbortSignal
  /**
   * Read the explicit `workspace` root as a cross-Workspace read-only
   * projection through `TaskOperations.listForProjection`, without requiring
   * the calling Session's bound Domain Lead admission.
   *
   * Only the human run-authority `options` list, which spans every known
   * Workspace, sets this. Omitted or false keeps the bound Workspace path
   * through `TaskOperations.list` exactly as before, and the tool / read
   * route still run their own `requireBoundMain` admission before calling
   * the projection.
   */
  crossWorkspace?: boolean
}

/** Query for the whole Workspace's projections. */
export interface WorkspaceFeatureStateQuery {
  agent: Agent
  workspace: string
  signal?: AbortSignal
  /** Same cross-Workspace read-only switch as `FeatureStateQuery.crossWorkspace`. */
  crossWorkspace?: boolean
}

/**
 * Existing readers the projection reuses. Only `tasks` is required; the stores
 * default to the same plugin-owned store classes the rest of the Host uses.
 */
export interface FeatureStateDependencies {
  /**
   * `TaskOperations` (or the `list` / `listForProjection` subset) used for
   * ticket loading. `listForProjection` is required for a `crossWorkspace`
   * read: it is the read-only explicit-Workspace ticket listing.
   */
  tasks: Pick<TaskOperations, 'list'>
    & Partial<Pick<TaskOperations, 'listForProjection'>>
  runs?: Pick<WorkspaceRunStore, 'read'>
  reviews?: Pick<FinalReviewStore, 'read'>
  repairs?: Pick<RepairRequestStore, 'read'>
  controller?: Pick<PortfolioControllerStore, 'read'>
  workspaces?: Pick<WorkspaceStore, 'read'>
  /**
   * Readers for the same-Workspace dependency graph. They default to the real
   * filesystem / plugin stores; a test injects provider ticket, review and run
   * facts instead of writing those records.
   */
  dependencyReaders?: FeatureDependencyReaders
  /**
   * Optional hygiene-sweep options. The plugin passes nothing (the default is
   * 90 days and `Date.now()`); tests inject a fixed clock and threshold.
   */
  hygiene?: {
    /** Clock reading in epoch milliseconds; defaults to `Date.now()`. */
    now?: () => number
    /** Zombie threshold in days; defaults to 90. */
    zombieDays?: number
  }
  /**
   * Verification-config basis for the Workspace-level `verify` visibility.
   * `profile` defaults to this plugin's own effective profile `verify` config
   * (read from the Host context). Tests pass it explicitly instead of building
   * a Cordis fiber; an explicit `verify: {}` means an empty profile table.
   */
  verify?: {
    /** Plugin profile verify fallback; absent means no profile fallback. */
    profile?: VerificationConfig
  }
  /**
   * Retro ledger reader; defaults to the plugin-owned `retro.json` store.
   * Tests inject a ledger instead of writing the real DSH home.
   */
  retro?: Pick<RetroLedgerStore, 'read'>
}

/**
 * The on-demand hygiene detail read: the same six-group sweep plus the
 * Workspace retro read model, so the detail entry carries the same
 * `retro` object the status read does.
 */
export interface HygieneSweepDetail extends HygieneSweepResult {
  retro: WorkspaceRetroRead
}

/** The projection entry points used by tools and the panel read route. */
export interface FeatureStateOperations {
  /** Derive one feature's projection. */
  feature(input: FeatureStateQuery): Promise<FeatureState>
  /** Derive every feature plus the Workspace-level `sessions` section. */
  workspace(input: WorkspaceFeatureStateQuery): Promise<WorkspaceFeatureState>
  /**
   * Run the read-only hygiene sweep and return its six groups. The status
   * read's `hygiene.count` is this result's `count`, from the same single
   * derivation, so fixing one anomaly moves both together.
   */
  hygiene(input: HygieneSweepQuery): Promise<HygieneSweepDetail>
  /**
   * Whether this Workspace has any verification configured (Workspace file or
   * profile fallback), from the same read the Workspace state exposes.
   */
  verify(input: { workspace: string }): Promise<WorkspaceVerifyVisibility>
}

/** Query for the on-demand hygiene detail. */
export interface HygieneSweepQuery extends WorkspaceFeatureStateQuery {
  /**
   * Zombie threshold in days. Omitted uses the plugin default (90) or the
   * `FeatureStateDependencies.hygiene.zombieDays` override.
   */
  zombieDays?: number
}

function isEnoent(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch (error) {
    if (isEnoent(error)) return false
    throw error
  }
}

async function hasSpecFile(root: string, feature: string, archived: boolean): Promise<boolean> {
  try {
    if ((await stat(join(root, '.scratch', feature, 'spec.md'))).isFile()) return true
  } catch (error) {
    if (!isEnoent(error)) throw error
  }
  if (!archived) return false
  try {
    return (await stat(featureArchivedSpecPath(root, feature))).isFile()
  } catch (error) {
    if (isEnoent(error)) return false
    throw error
  }
}

/** Feature directories under `.scratch/` (sorted), including spec-only ones. */
async function listFeatureNames(root: string): Promise<string[]> {
  let entries
  try {
    entries = await readdir(join(root, '.scratch'), { withFileTypes: true })
  } catch (error) {
    if (isEnoent(error)) return []
    throw error
  }
  const names: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    // `.scratch/archive/` is the cold-storage root, never a feature.
    if (isFeatureArchiveDirectoryName(entry.name)) continue
    try {
      // Reject directory names `TaskOperations` would reject, instead of
      // letting one odd directory fail the whole Workspace projection.
      names.push(normalizeTaskFeature(entry.name))
    } catch {
      // Not a valid feature directory name: skip it.
    }
  }
  return names.sort((left, right) => left.localeCompare(right))
}

function runRecordFor(root: string, feature: string, state: WorkspaceRunState): WorkspaceRunRecord | undefined {
  const direct = state.runs[workspaceRunStateKey(root, feature)]
  if (direct !== undefined) return direct
  // Tolerate a key written for an earlier spelling of the same root: the record
  // itself carries the Workspace and feature it belongs to.
  return Object.values(state.runs).find(record => record.workspace === root && record.feature === feature)
}

function reviewRecordFor(root: string, feature: string, state: FinalReviewState): FinalReviewRecord | undefined {
  const direct = state.reviews[finalReviewStateKey(root, feature)]
  if (direct !== undefined) return direct
  return Object.values(state.reviews).find(record => record.workspace === root && record.feature === feature)
}

/** One feature's derivation plus the facts the hygiene sweep reads. */
interface DerivedFeature {
  state: FeatureState
  tasks: TaskView[]
  run?: WorkspaceRunRecord
  /** The feature's current overall-review record, when any. */
  review?: FinalReviewRecord
  dependency?: FeatureDependencyStatus
  /** Whole `spec.md` content, absent when the feature has no live spec. */
  specContent?: string
}

/** The Workspace projection together with the sweep from the same pass. */
interface WorkspaceDerivation {
  state: WorkspaceFeatureState
  sweep: HygieneSweepResult
  /** The same retro read model the state carries, for the hygiene detail. */
  retro: WorkspaceRetroRead
}

/**
 * Create the read-only feature-state projection operations.
 *
 * Every call reads the existing readers again (no cross-call cache). The
 * function never writes a file: it calls `TaskOperations.list`, the run /
 * review / repair / controller / workspace stores' `read()` methods and
 * `ctx.agents.get()` only.
 * @param ctx - Host context carrying the live Agent registry.
 * @param deps - the existing readers; the stores default to the plugin-owned ones.
 * @returns the feature / workspace projection entry points.
 */
export function createFeatureStateOperations(
  ctx: Context,
  deps: FeatureStateDependencies,
): FeatureStateOperations {
  const runs = deps.runs ?? new WorkspaceRunStore()
  const reviews = deps.reviews ?? new FinalReviewStore()
  const repairs = deps.repairs ?? new RepairRequestStore()
  const controller = deps.controller ?? new PortfolioControllerStore()
  const workspaces = deps.workspaces ?? new WorkspaceStore()
  const retroStore = deps.retro ?? new RetroLedgerStore()
  // The profile verify fallback: an injected one wins (tests), otherwise the
  // plugin's own effective Config.verify on the active Host context.
  const profileVerify = deps.verify !== undefined ? deps.verify.profile : profileVerifyConfigOf(ctx)
  function verifyVisibility(workspace: string): Promise<WorkspaceVerifyVisibility> {
    return readWorkspaceVerifyVisibility({
      workspace,
      ...(profileVerify === undefined ? {} : { profile: profileVerify }),
    })
  }

  async function readTickets(
    agent: Agent,
    workspace: string,
    feature: string,
    crossWorkspace: boolean,
    archived: boolean,
    signal?: AbortSignal,
  ): Promise<TaskView[]> {
    // An archived feature keeps its real tickets under `.scratch/archive/`;
    // read that cold copy so the explicit single-feature projection still
    // reports its stage and counts. A legacy marker without a cold copy keeps
    // reading the live directory.
    const archivedTickets = archived
      && await isDirectory(featureArchivedIssuesPath(workspace, feature))
    try {
      let listing
      if (crossWorkspace) {
        // The cross-Workspace read-only projection path: an explicit Workspace
        // root with no binding admission. This is the same ticket read
        // `TaskOperations.list` performs for a bound Domain Lead, so the
        // derived projection cannot diverge; it never writes.
        if (deps.tasks.listForProjection === undefined) {
          throw new TaskOperationError(
            'invalid-request',
            'The cross-Workspace feature-state projection requires TaskOperations.listForProjection.',
          )
        }
        listing = await deps.tasks.listForProjection({
          workspace,
          feature,
          ...(archivedTickets ? { archived: true } : {}),
          ...(signal === undefined ? {} : { signal }),
        })
      } else {
        listing = await deps.tasks.list({
          agent,
          feature,
          workspace,
          ...(archivedTickets ? { archived: true } : {}),
          ...(signal === undefined ? {} : { signal }),
        })
      }
      return listing.tasks
    } catch (error) {
      // A real feature directory without an `issues/` directory has no ticket
      // views; it is a valid `empty` feature. A missing feature directory is a
      // real "feature not found" and keeps propagating.
      if (error instanceof TaskOperationError && error.code === 'feature-not-found'
        && (await isDirectory(join(workspace, '.scratch', feature))
          || await isDirectory(featureArchivedIssuesPath(workspace, feature)))) {
        return []
      }
      throw error
    }
  }

  function repairRequestsFor(
    state: RepairRequestState,
    workspace: string,
    feature: string,
  ): Array<Pick<RepairRequest, 'status'>> {
    return Object.values(state.requests)
      .filter(request => request.workspace === workspace && request.feature === feature)
  }

  async function deriveOne(
    agent: Agent,
    workspace: string,
    feature: string,
    runState: WorkspaceRunState,
    reviewState: FinalReviewState,
    repairState: RepairRequestState,
    crossWorkspace: boolean,
    features: readonly string[] | undefined,
    signal?: AbortSignal,
  ): Promise<DerivedFeature> {
    const archived = await isFeatureArchived(workspace, feature)
    const tasks = await readTickets(
      agent,
      workspace,
      feature,
      crossWorkspace,
      archived,
      signal,
    )
    const hasSpec = await hasSpecFile(workspace, feature, archived)
    const run = runRecordFor(workspace, feature, runState)
    const review = reviewRecordFor(workspace, feature, reviewState)
    // One spec read per feature per call: the dependency graph, the size budget
    // and the hygiene sweep's path references all measure the exact same
    // content. A caller-injected reader is still the only source.
    const readSpec = deps.dependencyReaders?.readSpec ?? readFeatureSpecContent
    const specContent = await readSpec(workspace, feature)
    // The same-Workspace dependency graph is derived from the specs on disk;
    // nothing is cached or written, so a fixed `Depends on:` line is seen by
    // the very next projection. A feature that declares none returns undefined
    // after one spec read and keeps its previous verdict.
    const dependency = await readFeatureDependencyState({
      workspace,
      feature,
      ...(features === undefined ? {} : { features }),
      ...(deps.dependencyReaders ?? {}),
      readSpec: (targetWorkspace, targetFeature) => (
        targetWorkspace === workspace && targetFeature === feature
          ? Promise.resolve(specContent)
          : readSpec(targetWorkspace, targetFeature)
      ),
      ...(signal === undefined ? {} : { signal }),
    })
    // A missing spec means there is no budget to report.
    const specBudget = specContent === undefined ? undefined : measureSpecBudget(feature, specContent)
    const state = deriveFeatureState({
      feature,
      hasSpec,
      tasks,
      ...(run === undefined ? {} : { run }),
      ...(review === undefined ? {} : { review }),
      repairRequests: repairRequestsFor(repairState, workspace, feature),
      archived,
      ...(dependency === undefined ? {} : { dependency }),
      ...(specBudget === undefined ? {} : { specBudget }),
    })
    return {
      state,
      tasks,
      ...(run === undefined ? {} : { run }),
      ...(review === undefined ? {} : { review }),
      ...(dependency === undefined ? {} : { dependency }),
      ...(specContent === undefined ? {} : { specContent }),
    }
  }

  /** Read one feature's ticket modification times, only for pending tickets. */
  async function pendingTicketUpdatedAt(
    workspace: string,
    tasks: readonly TaskView[],
  ): Promise<Map<string, number>> {
    const updated = new Map<string, number>()
    await Promise.all(tasks
      .filter(task => task.execution === 'pending')
      .map(async (task) => {
        try {
          const info = await stat(join(workspace, task.file))
          updated.set(task.number, info.mtimeMs)
        } catch (error) {
          // A ticket that disappeared between the list and the stat simply has
          // no measured last change; it is not a zombie row and never fails
          // the read.
          if (!isEnoent(error)) throw error
        }
      }))
    return updated
  }

  /** Project one already-derived feature into the pure sweep's facts. */
  async function hygieneFeatureFact(
    workspace: string,
    derived: DerivedFeature,
  ): Promise<HygieneSweepFeatureFact> {
    const updatedAt = await pendingTicketUpdatedAt(workspace, derived.tasks)
    const missingPaths = await readMissingSpecPaths(workspace, derived.specContent)
    const tickets: HygieneSweepTicketFact[] = derived.tasks.map(task => ({
      number: task.number,
      title: task.title,
      execution: task.execution,
      ...(task.size === undefined ? {} : { lines: task.size.lines }),
      ...(task.unresolvedBlockers.length === 0
        ? {}
        : { unresolvedBlockers: task.unresolvedBlockers.map(blocker => ({ ...blocker })) }),
      ...(updatedAt.has(task.number) ? { updatedAt: updatedAt.get(task.number)! } : {}),
    }))
    return {
      feature: derived.state.feature,
      stage: derived.state.stage,
      tickets,
      ...(derived.specContent === undefined ? {} : { spec: derived.specContent }),
      ...(derived.state.specBudget === undefined ? {} : { specBudget: derived.state.specBudget }),
      ...(derived.dependency === undefined ? {} : { dependency: derived.dependency }),
      ...(missingPaths.length === 0 ? {} : { missingPaths }),
    }
  }

  /** Resolve the clock / threshold once per derivation. */
  function hygieneNow(): number {
    const now = deps.hygiene?.now
    return typeof now === 'function' ? now() : Date.now()
  }

  /** The per-call override wins over the injected default; invalid values refuse. */
  function resolveZombieDays(override: number | undefined): number {
    const value = override ?? deps.hygiene?.zombieDays
    if (value === undefined) return HYGIENE_ZOMBIE_DAYS
    if (!Number.isInteger(value) || value < 1) {
      throw new TaskOperationError(
        'invalid-request',
        `zombieDays must be a positive integer; received ${JSON.stringify(value)}.`,
      )
    }
    return value
  }

  async function deriveWorkspace(
    input: WorkspaceFeatureStateQuery,
    zombieDaysOverride?: number,
  ): Promise<WorkspaceDerivation> {
    const [
      runState,
      reviewState,
      repairState,
      controllerState,
      workspaceState,
      verify,
      retroLedger,
    ] = await Promise.all([
      runs.read(),
      reviews.read(),
      repairs.read(),
      controller.read(),
      workspaces.read(),
      verifyVisibility(input.workspace),
      retroStore.read(),
    ])
    const zombieDays = resolveZombieDays(zombieDaysOverride)
    const names = await listFeatureNames(input.workspace)
    const features: FeatureState[] = []
    const archived: WorkspaceArchivedFeature[] = []
    const sessionFacts: FeatureSessionsInput[] = []
    const hygieneFacts: HygieneSweepFeatureFact[] = []
    // The retro due count reads the same derived stage (and the current pass
    // review's recordedAt that made it done) this pass already computed.
    const retroFacts: RetroDoneFeatureFact[] = []
    for (const name of names) {
      // Check the archive marker before deriving anything for this feature.
      // An archived feature (modern cold storage, or a legacy marker whose
      // spec / tickets still sit in the live directory) must not cost a
      // ticket, spec, run, review or repair projection read. Only its name
      // stays in the shared Workspace projection for run activity.
      if (await isFeatureArchived(input.workspace, name)) {
        archived.push({ feature: name })
        continue
      }
      const derived = await deriveOne(
        input.agent,
        input.workspace,
        name,
        runState,
        reviewState,
        repairState,
        input.crossWorkspace === true,
        names,
        input.signal,
      )
      if (derived.state.flags.includes('archived')) {
        // The marker appeared between the check above and the derivation:
        // keep the full read's skip semantics, but never retain the derived
        // state for an archived feature.
        archived.push({ feature: name })
        continue
      }
      features.push(derived.state)
      retroFacts.push({
        feature: name,
        stage: derived.state.stage,
        ...(derived.review === undefined ? {} : { doneAt: derived.review.recordedAt }),
      })
      sessionFacts.push({
        feature: name,
        tasks: derived.tasks,
        ...(derived.run === undefined ? {} : { run: derived.run }),
      })
      hygieneFacts.push(await hygieneFeatureFact(input.workspace, derived))
    }
    const retro = retroReadModel({
      lastRetroAt: retroLedger.lastRetroAt ?? null,
      features: retroFacts,
      language: hostLanguage(ctx),
    })
    const record = workspaceState.workspaces[input.workspace]
      ?? Object.values(workspaceState.workspaces).find(candidate => candidate.root === input.workspace)
    const sessions = deriveWorkspaceSessions({
      ...(controllerState.controller?.sessionId === undefined
        ? {}
        : { controllerSessionId: controllerState.controller.sessionId }),
      ...(record?.planningSessionId === undefined ? {} : { planningSessionId: record.planningSessionId }),
      features: sessionFacts,
      sessionStatus: sessionId => ctx.agents?.get(sessionId as Agent['id'])?.status,
    })
    // One sweep feeds both entries: the status read keeps only the count, the
    // detail entry returns these same groups. No message, timer or file write
    // happens here.
    const sweep = computeHygieneSweep({
      workspace: input.workspace,
      features: hygieneFacts,
      candidates: checkCandidates(Object.values(repairState.requests), {
        workspace: input.workspace,
      }),
      now: hygieneNow(),
      zombieDays,
    })
    return {
      state: {
        workspace: input.workspace,
        features,
        archived,
        sessions,
        verify,
        hygiene: { count: sweep.count },
        retro,
      },
      sweep,
      retro,
    }
  }

  return {
    async feature(input) {
      const [runState, reviewState, repairState] = await Promise.all([
        runs.read(),
        reviews.read(),
        repairs.read(),
      ])
      const derived = await deriveOne(
        input.agent,
        input.workspace,
        normalizeTaskFeature(input.feature),
        runState,
        reviewState,
        repairState,
        input.crossWorkspace === true,
        undefined,
        input.signal,
      )
      return derived.state
    },

    async workspace(input) {
      return (await deriveWorkspace(input)).state
    },

    async hygiene(input) {
      const derivation = await deriveWorkspace(input, input.zombieDays)
      // The detail read keeps the sweep's six groups and count exactly as the
      // pure sweep returned them; it only adds the Workspace retro read model.
      return { ...derivation.sweep, retro: derivation.retro }
    },

    async verify(input) {
      return await verifyVisibility(input.workspace)
    },
  }
}
