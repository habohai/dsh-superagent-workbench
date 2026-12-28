/**
 * Host wiring for progress notifications: observation -> detection -> submission.
 *
 * Until this module existed `detectNotificationEvents` and
 * `notificationPolicy.submit` had no production caller: the policy's tick only
 * drained an already-buffered `pending` list, so no event was ever produced.
 * This module closes that gap without adding a timer:
 *
 * - `buildObservation(workspace, feature)` reads the durable facts the Host
 *   already keeps (the feature's Task tickets, its run record, the recorded
 *   overall review and the open orchestrator-failure row) and assembles the
 *   pure `NotificationObservation` that `detectNotificationEvents` consumes.
 * - `observe(workspace, feature)` runs that pure detection and hands every
 *   event to `notificationPolicy.submitAll`, which owns coalescing, token
 *   buckets, quiet hours and the `lastSent` state-version dedupe.
 * - `observeBatchAdvance(batchId, newlyPassed)` carries the transient
 *   `newlyPassed` fact from the `batch_advance` call site; it deliberately is
 *   not re-derived by any scan.
 * - `reconcile()` runs once at Host startup. The very first run after the
 *   wiring ships is a **silent seed**: every currently detected state version
 *   is recorded in `lastSent` as already seen, so the 24 completed runs and 37
 *   pass reviews already on disk never turn into a group message. Later
 *   startups only submit versions whose `lastSent` value differs.
 *
 * The Host's state transitions call the module-level `notifyFeatureChanged`
 * (or `notifyBatchAdvanced`) right after their mutation succeeded. Those
 * helpers are fire-and-forget and never throw: a notification failure must not
 * fail the run, ticket or review write that triggered it. The installed
 * observer is published by `src/index.ts`; module tests can supply their own
 * deps through `createNotificationObserver`.
 */

import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { isFeatureArchiveDirectoryName } from './feature-archive.js'
import { finalReviewStateKey } from './final-review.js'
import type { FinalReviewStore } from './final-review.js'
import {
  detectNotificationEvents,
  notificationTicketState,
} from './notification-events.js'
import type {
  NotificationBatchAdvanceItem,
  NotificationBatchAdvanceState,
  NotificationObservation,
  NotificationOrchestratorFailureState,
  NotificationReviewState,
  NotificationRunState,
  NotificationTicketViewLike,
  NotifyEvent,
} from './notification-events.js'
import type { NotificationPolicy, NotificationPolicySubmitResult } from './notification-policy.js'
import {
  notificationMarkSent,
  notificationNeedsSend,
  notificationTargets,
} from './notification-store.js'
import type { NotificationState, NotificationStore } from './notification-store.js'
import { eventKey } from './notification-send.js'
import { workspaceRunStateKey } from './workspace-run.js'
import type { WorkspaceRunStore } from './workspace-run.js'
import type { WorkspaceStore } from './workspace-store.js'

/** Host service name of the notification observer (`ctx.get('superagentNotifyObserver')`). */
export const NOTIFY_OBSERVER_SERVICE_NAME = 'superagentNotifyObserver'

/**
 * The minimal Task read the observer needs: the explicit-root ticket listing
 * (`listForProjection`) that never resolves a calling Session's binding.
 */
export interface NotificationTicketReader {
  listForProjection(input: {
    workspace: string
    feature: string
    signal?: AbortSignal
  }): Promise<{ tasks: readonly NotificationTicketViewLike[] }>
}

/** One open orchestrator-failure row: the fact plus the feature it belongs to. */
export type NotificationOrchestratorFailureRow = NotificationOrchestratorFailureState & {
  workspace: string
  feature: string
}

/** Dependencies of the notification observer. */
export interface NotificationObserverDeps {
  /** Read the feature's Task tickets (the Host's explicit-root listing). */
  tasks: NotificationTicketReader
  /** Durable run records. */
  runs: Pick<WorkspaceRunStore, 'read'>
  /** Durable overall-review records. */
  reviews: Pick<FinalReviewStore, 'read'>
  /** The known Workspace roots (startup reconcile walks them). */
  workspaces: Pick<WorkspaceStore, 'read'>
  /** Durable notification state; its `lastSent` is the dedupe memory. */
  notifications: NotificationStore
  /** The policy that owns coalescing / buckets / quiet hours / dedupe. */
  policy: Pick<NotificationPolicy, 'submitAll' | 'retractDeferred'>
  /** Open orchestrator-failure rows; defaults to there being none. */
  failures?: () => Promise<readonly NotificationOrchestratorFailureRow[]>
  /** Readable warning sink (the Host logger). */
  warn?: (message: string, detail?: unknown) => void
}

/** Optional transient facts supplied only by the call that observed them. */
export interface NotificationObservationOptions {
  /** Present only for the observation that follows a `batch_advance`. */
  batchAdvance?: NotificationBatchAdvanceState
}

/** Outcome of one `observe` call. It never throws: an error is reported, the transition is not. */
export interface NotificationObserveResult {
  /** The assembled observation (before detection). */
  observation: NotificationObservation
  /** The events detection produced for this observation. */
  events: NotifyEvent[]
  /** What the policy did with each event. */
  results: NotificationPolicySubmitResult[]
  /** Readable reason when observation, detection or submission failed. */
  error?: string
}

/** Outcome of the startup reconcile. */
export interface NotificationReconcileResult {
  /** True when this call performed the first wiring run's silent baseline seed. */
  seeded: boolean
  /** State versions recorded as seen without sending. */
  seededVersions: number
  /** Events submitted to the policy after the baseline was already seeded. */
  submitted: number
  /** What the policy did with the submitted events. */
  results: NotificationPolicySubmitResult[]
  /** Features that could not be observed; the Host logs these and continues. */
  errors: string[]
}

/** The notification observer surface the Host and later tickets use. */
export interface NotificationObserver {
  /**
   * Assemble one feature's observation from the durable Host state.
   * @param workspace - absolute Workspace root.
   * @param feature - feature directory name under `.scratch/`.
   * @param options - transient facts (only `batch_advance` supplies any).
   */
  buildObservation(
    workspace: string,
    feature: string,
    options?: NotificationObservationOptions,
  ): Promise<NotificationObservation>
  /**
   * Observe one feature, detect its events and submit them to the policy.
   * Errors are reported in the result and through `warn`; this never throws.
   */
  observe(
    workspace: string,
    feature: string,
    options?: NotificationObservationOptions,
  ): Promise<NotificationObserveResult>
  /** Submit the transient `batch.advanced` facts recorded by one `batch_advance` call. */
  observeBatchAdvance(input: {
    batchId: string
    newlyPassed: readonly NotificationBatchAdvanceItem[]
  }): Promise<NotificationObserveResult[]>
  /**
   * One startup reconcile: silently seed the first wiring run's baseline, and
   * afterwards submit only state versions whose `lastSent` value differs.
   */
  reconcile(): Promise<NotificationReconcileResult>
}

/**
 * Build the notification observer over the Host's durable state.
 * @param deps - task / run / review / notification stores and the policy.
 * @returns the observer surface.
 */
export function createNotificationObserver(deps: NotificationObserverDeps): NotificationObserver {
  const warn = deps.warn ?? (() => undefined)
  const failures = deps.failures ?? (async () => [])

  async function runOf(
    state: Awaited<ReturnType<WorkspaceRunStore['read']>>,
    workspace: string,
    feature: string,
  ): Promise<NotificationRunState | undefined> {
    const record = state.runs[workspaceRunStateKey(workspace, feature)]
      ?? Object.values(state.runs).find(candidate => candidate.workspace === workspace
        && candidate.feature === feature)
    if (record === undefined) return undefined
    return {
      ...(record.status === undefined ? {} : { status: record.status }),
      ...(record.stopReason === undefined ? {} : { stopReason: record.stopReason }),
      ...(record.stopMessage === undefined ? {} : { stopMessage: record.stopMessage }),
      ...(record.updatedAt === undefined ? {} : { updatedAt: record.updatedAt }),
    }
  }

  async function buildObservation(
    workspace: string,
    feature: string,
    options: NotificationObservationOptions = {},
  ): Promise<NotificationObservation> {
    const [listed, runState, reviewState, failureRows] = await Promise.all([
      deps.tasks.listForProjection({ workspace, feature }),
      deps.runs.read(),
      deps.reviews.read(),
      failures(),
    ])
    const run = await runOf(runState, workspace, feature)
    const review = reviewState.reviews[finalReviewStateKey(workspace, feature)]
    const failure = failureRows.find(row => row.workspace === workspace && row.feature === feature)
    const reviewFact: NotificationReviewState | undefined = review === undefined
      ? undefined
      : {
        verdict: review.verdict,
        cycle: review.cycle,
        reviewedTaskIds: review.reviewedTaskIds,
      }
    return {
      workspace,
      feature,
      tickets: listed.tasks.map(view => notificationTicketState(view)),
      ...(run === undefined ? {} : { run }),
      ...(reviewFact === undefined ? {} : { review: reviewFact }),
      ...(options.batchAdvance === undefined ? {} : { batchAdvance: options.batchAdvance }),
      ...(failure === undefined
        ? {}
        : {
          orchestratorFailure: {
            kind: failure.kind,
            message: failure.message,
            at: failure.at,
            ...(failure.grantId === undefined ? {} : { grantId: failure.grantId }),
            ...(failure.orchestrator === undefined ? {} : { orchestrator: failure.orchestrator }),
          },
        }),
    }
  }

  /**
   * Drop buffered deferred needs-human snapshots that a fresh observation no
   * longer supports (a draft was finalised, or its state version changed).
   * Only `run.needs-human` events marked `deferred` are retractable, so the
   * existing event kinds keep their previous pending semantics.
   */
  async function retractStaleDeferred(
    workspace: string,
    feature: string,
    events: readonly NotifyEvent[],
  ): Promise<void> {
    const keep = events
      .filter(event => event.kind === 'run.needs-human' && event.deferred === true)
      .map(event => event.stateVersion)
    try {
      await deps.policy.retractDeferred({ workspace, feature, keep })
    } catch (error) {
      warn(`superagent-workbench: retracting stale deferred notifications for feature ${feature} failed: ${errorText(error)}`)
    }
  }

  async function observe(
    workspace: string,
    feature: string,
    options: NotificationObservationOptions = {},
  ): Promise<NotificationObserveResult> {
    let observation: NotificationObservation
    try {
      observation = await buildObservation(workspace, feature, options)
    } catch (error) {
      const reason = `observing the notification state of feature ${feature} failed: ${errorText(error)}`
      warn(`superagent-workbench: ${reason}.`)
      return {
        observation: { workspace, feature, tickets: [], ...(options.batchAdvance === undefined ? {} : { batchAdvance: options.batchAdvance }) },
        events: [],
        results: [],
        error: reason,
      }
    }
    let events: NotifyEvent[]
    try {
      events = detectNotificationEvents(observation)
    } catch (error) {
      const reason = `detecting notification events for feature ${feature} failed: ${errorText(error)}`
      warn(`superagent-workbench: ${reason}.`)
      return { observation, events: [], results: [], error: reason }
    }
    await retractStaleDeferred(workspace, feature, events)
    if (events.length === 0) return { observation, events, results: [] }
    try {
      const results = await deps.policy.submitAll(events)
      return { observation, events, results }
    } catch (error) {
      const reason = `submitting notification events for feature ${feature} failed: ${errorText(error)}`
      warn(`superagent-workbench: ${reason}.`)
      return { observation, events, results: [], error: reason }
    }
  }

  async function observeBatchAdvance(input: {
    batchId: string
    newlyPassed: readonly NotificationBatchAdvanceItem[]
  }): Promise<NotificationObserveResult[]> {
    const outcomes: NotificationObserveResult[] = []
    const seen = new Set<string>()
    for (const item of input.newlyPassed) {
      const key = `${item.workspace}\u0000${item.feature}`
      if (seen.has(key)) continue
      seen.add(key)
      outcomes.push(await observe(item.workspace, item.feature, {
        batchAdvance: { batchId: input.batchId, newlyPassed: input.newlyPassed },
      }))
    }
    return outcomes
  }

  /**
   * Record every currently detected state version for its subscribed targets as
   * seen, without sending anything or touching the pending buffer.
   */
  async function seed(events: readonly NotifyEvent[]): Promise<number> {
    if (events.length === 0) return 0
    return await deps.notifications.run((state) => {
      let recorded = 0
      for (const event of events) {
        for (const target of notificationTargets(state, event.workspace, event.feature)) {
          if (notificationMarkSent(state, eventKey(event, target), event.stateVersion)) recorded += 1
        }
      }
      return recorded
    })
  }

  async function reconcile(): Promise<NotificationReconcileResult> {
    const errors: string[] = []
    let seededVersions = 0
    let submitted = 0
    const results: NotificationPolicySubmitResult[] = []
    let seeded = false
    try {
      const state = await deps.notifications.read()
      seeded = !hasNotificationBaseline(state)
      const roots = await workspaceRoots(deps, state, errors, warn)
      for (const root of roots) {
        const features = await featureNames(root, warn, errors)
        for (const feature of features) {
          try {
            const observation = await buildObservation(root, feature)
            const events = detectNotificationEvents(observation)
            await retractStaleDeferred(root, feature, events)
            if (events.length === 0) continue
            if (seeded) {
              seededVersions += await seed(events)
              continue
            }
            const latest = await deps.notifications.read()
            const needed = events.filter(event => needsAnyTarget(latest, event))
            if (needed.length === 0) continue
            submitted += needed.length
            results.push(...await deps.policy.submitAll(needed))
          } catch (error) {
            if (isFeatureNotFound(error)) continue
            const reason = `reconciling notifications for ${root} / ${feature} failed: ${errorText(error)}`
            errors.push(reason)
            warn(`superagent-workbench: ${reason}.`)
          }
        }
      }
    } catch (error) {
      const reason = `reconciling notifications at startup failed: ${errorText(error)}`
      errors.push(reason)
      warn(`superagent-workbench: ${reason}.`)
    }
    return { seeded, seededVersions, submitted, results, errors }
  }

  return { buildObservation, observe, observeBatchAdvance, reconcile }
}

/**
 * Whether the notification state already has notification history.
 *
 * The first run after the wiring ships starts from a `notifications.json`
 * whose `lastSent`, `pending` and `bucket` are all empty; that run silently
 * seeds every state version the baseline already contains. Any recorded send,
 * queued event or spent token proves the baseline was already handled, so a
 * later startup may submit versions that are missing from `lastSent`.
 */
function hasNotificationBaseline(state: NotificationState): boolean {
  return Object.keys(state.lastSent).length > 0
    || state.pending.length > 0
    || Object.keys(state.bucket).length > 0
}

/** Whether at least one subscribed chat still needs this state version. */
function needsAnyTarget(state: NotificationState, event: NotifyEvent): boolean {
  return notificationTargets(state, event.workspace, event.feature)
    .some(target => notificationNeedsSend(state, eventKey(event, target), event.stateVersion))
}

async function workspaceRoots(
  deps: NotificationObserverDeps,
  state: NotificationState,
  errors: string[],
  warn: (message: string, detail?: unknown) => void,
): Promise<string[]> {
  const roots = new Set<string>()
  try {
    const store = await deps.workspaces.read()
    for (const [key, record] of Object.entries(store.workspaces)) {
      roots.add(record.root === '' ? key : record.root)
    }
  } catch (error) {
    const reason = `reading Workspaces for the notification reconcile failed: ${errorText(error)}`
    errors.push(reason)
    warn(`superagent-workbench: ${reason}.`)
  }
  // Workspace switches and subscriptions name roots too; include them so a
  // switched-on Workspace the registry no longer lists is still reconciled.
  for (const entry of state.workspaceSwitches) roots.add(entry.workspace)
  for (const subscription of state.subscriptions) roots.add(subscription.workspace)
  return [...roots].filter(root => typeof root === 'string' && root.trim() !== '').sort()
}

async function featureNames(
  root: string,
  warn: (message: string, detail?: unknown) => void,
  errors: string[],
): Promise<string[]> {
  let entries
  try {
    entries = await readdir(join(root, '.scratch'), { withFileTypes: true })
  } catch (error) {
    if (isEnoent(error)) return []
    const reason = `reading features of ${root} for the notification reconcile failed: ${errorText(error)}`
    errors.push(reason)
    warn(`superagent-workbench: ${reason}.`)
    return []
  }
  return entries
    .filter(entry => entry.isDirectory() && !isFeatureArchiveDirectoryName(entry.name))
    .map(entry => entry.name)
    .sort((left, right) => left.localeCompare(right))
}

function isFeatureNotFound(error: unknown): boolean {
  return error !== null && typeof error === 'object'
    && (error as { code?: unknown }).code === 'feature-not-found'
}

function isEnoent(error: unknown): boolean {
  return error !== null && typeof error === 'object'
    && (error as { code?: unknown }).code === 'ENOENT'
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/* ------------------------------------------------------------------------- *
 * Host-installed observer and event-triggered entry points
 * ------------------------------------------------------------------------- */

let installedObserver: NotificationObserver | undefined

/**
 * Install the observer the Host's state-transition hooks call.
 * @param observer - the observer built by `src/index.ts`, or undefined to clear.
 * @returns an idempotent uninstall function.
 */
export function installNotificationObserver(observer: NotificationObserver | undefined): () => void {
  const previous = installedObserver
  installedObserver = observer
  let released = false
  return () => {
    if (released) return
    released = true
    if (installedObserver === observer) installedObserver = previous
  }
}

/**
 * Tell the observer that one feature's durable state just changed.
 *
 * Called by the Host after a ticket / review / run / orchestrator-failure
 * mutation was written. Fire-and-forget: the observer reports its own errors
 * and never turns a successful transition into a failed operation.
 */
export function notifyFeatureChanged(workspace: string, feature: string): void {
  const observer = installedObserver
  if (observer === undefined) return
  void observer.observe(workspace, feature).catch(() => undefined)
}

/**
 * Submit the transient `newlyPassed` facts recorded by one `batch_advance`.
 *
 * The `batch_advance` call site awaits this so the batch.advanced event is
 * buffered before the tool returns. An absent observer resolves immediately.
 */
export async function notifyBatchAdvanced(input: {
  batchId: string
  newlyPassed: readonly NotificationBatchAdvanceItem[]
}): Promise<void> {
  const observer = installedObserver
  if (observer === undefined) return
  try {
    await observer.observeBatchAdvance(input)
  } catch {
    // The observer reports its own failures; a notification must never fail
    // the batch advance that produced the transient facts.
  }
}
