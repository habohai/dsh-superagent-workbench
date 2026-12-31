/**
 * Host wiring for progress notifications: observation -> detection -> submission.
 *
 * Until this module existed `detectNotificationEvents` and
 * `notificationPolicy.submit` had no production caller: the policy's tick only
 * drained an already-buffered `pending` list, so no event was ever produced.
 * This module closes that gap without adding a timer:
 *
 * - `buildObservation(workspace, feature)` reads the durable facts the Host
 *   already keeps (the feature's Task tickets, its escalated human decision
 *   requests, its open major repair requests that carry the controller's
 *   written title + four lines, its run record, the recorded overall review,
 *   the open orchestrator-failure row and the Domain Lead's written delivery
 *   summary, plus the optional display title from the header of `spec.md`)
 *   and assembles the pure `NotificationObservation` that
 *   `detectNotificationEvents` consumes.
 * - `observe(workspace, feature)` runs that pure detection and hands every
 *   event to `notificationPolicy.submitAll`, which owns coalescing, token
 *   buckets, quiet hours and the `lastSent` state-version dedupe.
 * - `observeBatchAdvance(batchId, newlyPassed)` is the `batch_advance` call
 *   site's entry point. A batch advancing is no longer a human notification
 *   (human-friendly-notifications/01), but the call site still announces which
 *   features it just passed, and the observer re-observes those features so a
 *   delivery completion (`run.completed`) is detected on the same transition.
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

import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { isFeatureArchiveDirectoryName, isFeatureArchived } from './feature-archive.js'
import { finalReviewStateKey } from './final-review.js'
import type { FinalReviewStore } from './final-review.js'
import { DeliverySummaryStore, findDeliverySummary } from './delivery-notes.js'
import { HumanDecisionStore, humanDecisionsForFeature } from './human-decisions.js'
import type { HumanDecisionRequest } from './human-decisions.js'
import {
  detectNotificationEvents,
  notificationHumanDecisionState,
  notificationRepairRequestState,
  notificationTicketState,
  parseDisplayTitle,
} from './notification-events.js'
import { RepairRequestStore, openMajorRepairRequests } from './repair-requests.js'
import type { RepairRequestState } from './repair-requests.js'
import type {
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

/**
 * The derived authorization decision of one feature, as the observer reads it
 * (human-friendly-notifications/05).
 *
 * `needed` mirrors the `authorization` need-you row; `request` is the
 * system-written human decision request, present only when `needed`.
 */
export interface NotificationAuthorizationDecision {
  needed: boolean
  request?: HumanDecisionRequest
}

/**
 * The Task operations seam the observer needs for the authorization source.
 *
 * `TaskOperations.authorizationDecision` matches it structurally; a Host test
 * can supply the same shape without constructing the whole Task surface.
 */
export interface NotificationAuthorizationReader {
  authorizationDecision(input: {
    workspace: string
    feature: string
    signal?: AbortSignal
  }): Promise<NotificationAuthorizationDecision | undefined>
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
  /**
   * Durable human decision requests (human-friendly-notifications/02). Only an
   * escalated request whose ticket is `needs-decision` becomes a needs-human
   * event; defaults to the plugin data ledger.
   */
  decisions?: Pick<HumanDecisionStore, 'read'>
  /**
   * The derived authorization decision of one feature
   * (human-friendly-notifications/05). Absent means the observer cannot answer
   * the authorization question at all, and no authorization request notifies.
   */
  authorization?: NotificationAuthorizationReader
  /**
   * Durable repair-request ledger (human-friendly-notifications/06). An open
   * `major` request that carries the controller's written title + four lines is
   * one needs-human event; a routine request, a settled request and a major
   * request without that block produce none. Defaults to the plugin data file.
   */
  repairRequests?: { read(): Promise<RepairRequestState> }
  /**
   * Durable delivery title + summary written by the Domain Lead
   * (human-friendly-notifications/04). Without a record a passing review
   * produces no `run.completed` event at all; defaults to the plugin data file.
   */
  deliverySummaries?: Pick<DeliverySummaryStore, 'read'>
  /** The policy that owns coalescing / buckets / quiet hours / dedupe. */
  policy: Pick<NotificationPolicy, 'submitAll' | 'retractDeferred'>
  /** Open orchestrator-failure rows; defaults to there being none. */
  failures?: () => Promise<readonly NotificationOrchestratorFailureRow[]>
  /**
   * Whether one feature currently carries the archive marker. An archived
   * feature is cold storage: it is skipped before any observation is built, so
   * no ticket is read, no event is detected, no version is seeded and no
   * deferred notification is retracted for it. Defaults to the real marker
   * read (`.scratch/<feature>/.archive.json`), which also covers a legacy
   * marker-only archive that still has live files.
   */
  isArchived?: (workspace: string, feature: string) => Promise<boolean>
  /** Readable warning sink (the Host logger). */
  warn?: (message: string, detail?: unknown) => void
}

/** One item a `batch_advance` call just recorded as passed. */
export interface NotificationBatchAdvanceItem {
  workspace: string
  feature: string
  /** ISO time the item recorded its overall-review pass. */
  reviewPassedAt?: string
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
   */
  buildObservation(
    workspace: string,
    feature: string,
  ): Promise<NotificationObservation>
  /**
   * Observe one feature, detect its events and submit them to the policy.
   * Errors are reported in the result and through `warn`; this never throws.
   */
  observe(
    workspace: string,
    feature: string,
  ): Promise<NotificationObserveResult>
  /**
   * Re-observe the features one `batch_advance` call just passed.
   *
   * The batch advance itself is no longer a notification; the re-observation
   * is what still lets a `run.completed` be detected on that transition.
   */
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
  const decisions = deps.decisions ?? new HumanDecisionStore()
  const repairRequests = deps.repairRequests ?? new RepairRequestStore()
  const deliverySummaries = deps.deliverySummaries ?? new DeliverySummaryStore()
  const isArchived = deps.isArchived ?? isFeatureArchived

  async function runOf(
    state: Awaited<ReturnType<WorkspaceRunStore['read']>>,
    workspace: string,
    feature: string,
  ): Promise<NotificationRunState | undefined> {
    const record = state.runs[workspaceRunStateKey(workspace, feature)]
      ?? Object.values(state.runs).find(candidate => candidate.workspace === workspace
        && candidate.feature === feature)
    if (record === undefined) return undefined
    // Legacy records may predate one or both identity fields; pass only usable
    // strings through so detection falls back to `startedAt` or fails closed.
    const grantId = typeof record.grantId === 'string' && record.grantId.trim() !== ''
      ? record.grantId
      : undefined
    const startedAt = typeof record.startedAt === 'string' && record.startedAt.trim() !== ''
      ? record.startedAt
      : undefined
    return {
      ...(record.status === undefined ? {} : { status: record.status }),
      ...(grantId === undefined ? {} : { grantId }),
      ...(startedAt === undefined ? {} : { startedAt }),
      ...(record.stopReason === undefined ? {} : { stopReason: record.stopReason }),
      ...(record.stopMessage === undefined ? {} : { stopMessage: record.stopMessage }),
      ...(record.updatedAt === undefined ? {} : { updatedAt: record.updatedAt }),
    }
  }

  /**
   * Resolve the feature's derived authorization decision, failing closed.
   *
   * The Task operations apply the same predicates as the `authorization`
   * `need_you` row and write the system-authored request when the feature needs
   * that authorization. A failure here must never suppress a delivery, an
   * orchestrator alert or a `needs-decision` request, so it only warns and
   * leaves the authorization fact absent (which notifies nothing for this
   * source).
   */
  async function readAuthorization(
    workspace: string,
    feature: string,
  ): Promise<NotificationAuthorizationDecision | undefined> {
    const reader = deps.authorization
    if (reader === undefined) return undefined
    try {
      return await reader.authorizationDecision({ workspace, feature })
    } catch (error) {
      warn(
        `superagent-workbench: reading the authorization decision of feature ${feature} failed: `
          + `${errorText(error)}. No authorization notification is produced from this observation.`,
      )
      return undefined
    }
  }

  /**
   * Read the feature's optional display title from the header of its
   * `spec.md` (`**Display title:** text`).
   *
   * The read is display-only and strictly best effort: a missing spec or a
   * missing/blank field is simply "no title" and silent, and any read failure
   * only records a readable warning and returns "no title". It never creates
   * or edits `spec.md`, never throws into the observation and never suppresses
   * or delays a notification.
   */
  async function readDisplayTitle(
    workspace: string,
    feature: string,
  ): Promise<string | undefined> {
    const specPath = join(workspace, '.scratch', feature, 'spec.md')
    try {
      return parseDisplayTitle(await readFile(specPath, 'utf8'))
    } catch (error) {
      // A feature without a spec is the normal case: no title and no warning.
      const code = error !== null && typeof error === 'object'
        ? (error as { code?: unknown }).code
        : undefined
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
      warn(
        `superagent-workbench: reading the display title of feature ${feature} failed: `
          + `${errorText(error)}. The feature is observed without a display title.`,
      )
      return undefined
    }
  }

  async function assembleObservation(
    workspace: string,
    feature: string,
  ): Promise<NotificationObservation> {
    const [listed, runState, reviewState, failureRows, decisionState, repairState, deliveryState, authorization, displayTitle] = await Promise.all([
      deps.tasks.listForProjection({ workspace, feature }),
      deps.runs.read(),
      deps.reviews.read(),
      failures(),
      decisions.read(),
      repairRequests.read(),
      deliverySummaries.read(),
      readAuthorization(workspace, feature),
      readDisplayTitle(workspace, feature),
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
    // The ledger read ran beside the authorization read, which may have just
    // written the system request; merge both by id so the freshest version of
    // the same request wins and neither is duplicated.
    const decisionsById = new Map(
      humanDecisionsForFeature(decisionState, workspace, feature)
        .map(request => [request.id, notificationHumanDecisionState(request)] as const),
    )
    const authorizationRequest = authorization?.needed === true ? authorization.request : undefined
    if (authorizationRequest !== undefined) {
      decisionsById.set(
        authorizationRequest.id,
        notificationHumanDecisionState(authorizationRequest),
      )
    }
    const humanDecisions = [...decisionsById.values()].sort((left, right) => left.id.localeCompare(right.id))
    // Only an open major request with a complete written block becomes a
    // message: the adapter refuses a routine request and never falls back to
    // the ledger's technical fields.
    const majorRepairRequests = openMajorRepairRequests(repairState, workspace)
      .filter(request => request.feature === feature)
      .map(request => notificationRepairRequestState(request))
      .filter((request): request is NonNullable<typeof request> => request !== undefined)
    const delivery = findDeliverySummary(deliveryState, { workspace, feature })
    return {
      workspace,
      feature,
      ...(displayTitle === undefined ? {} : { displayTitle }),
      tickets: listed.tasks.map(view => notificationTicketState(view)),
      ...(humanDecisions.length === 0 ? {} : { humanDecisions }),
      ...(authorization === undefined
        ? {}
        : { authorization: { needed: authorization.needed } }),
      ...(majorRepairRequests.length === 0 ? {} : { majorRepairRequests }),
      ...(delivery === undefined
        ? {}
        : { deliverySummary: { title: delivery.title, summary: delivery.summary } }),
      ...(run === undefined ? {} : { run }),
      ...(reviewFact === undefined ? {} : { review: reviewFact }),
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
   * Assemble one feature's observation, skipping archived features entirely.
   *
   * The archive marker is checked before any durable fact is read: an archived
   * feature (marker-based or legacy marker-only) yields an empty observation
   * with no ticket read, no run/review/decision/repair/delivery read and no
   * authorization read.
   */
  async function buildObservation(
    workspace: string,
    feature: string,
  ): Promise<NotificationObservation> {
    if (await isArchived(workspace, feature)) return { workspace, feature, tickets: [] }
    return await assembleObservation(workspace, feature)
  }

  /**
   * Drop buffered snapshots that the fresh observation no longer produces.
   *
   * Two retractable families travel with their own keep set: `deferred`
   * `run.needs-human` snapshots (a draft was finalised, or its state version
   * changed) and the overall-review `run.lifecycle` `findings` interrupt
   * snapshots buffered by quiet hours or an empty token bucket. The findings
   * keep set is exactly the versions detection produced for this observation:
   * the still-current findings cycle stays, while a pass / `run.completed` /
   * newer findings cycle leaves the old snapshot out so it is dropped before
   * any later tick can send it. Every other pending kind keeps its previous
   * semantics.
   */
  async function retractStaleDeferred(
    workspace: string,
    feature: string,
    events: readonly NotifyEvent[],
  ): Promise<void> {
    const keep = events
      .filter(event => event.kind === 'run.needs-human' && event.deferred === true)
      .map(event => event.stateVersion)
    const keepFindings = events
      .filter(event => event.kind === 'run.lifecycle' && event.lifecycle?.phase === 'findings')
      .map(event => event.stateVersion)
    try {
      await deps.policy.retractDeferred({ workspace, feature, keep, keepFindings })
    } catch (error) {
      warn(`superagent-workbench: retracting stale notifications for feature ${feature} failed: ${errorText(error)}`)
    }
  }

  async function observe(
    workspace: string,
    feature: string,
  ): Promise<NotificationObserveResult> {
    // The archive marker is the first read of an observation: an archived
    // feature never builds an observation, detects an event, submits a
    // notification or retracts a buffered snapshot.
    let archived: boolean
    try {
      archived = await isArchived(workspace, feature)
    } catch (error) {
      const reason = `checking the archive marker of feature ${feature} failed: ${errorText(error)}`
      warn(`superagent-workbench: ${reason}. No notification is produced from this observation.`)
      return {
        observation: { workspace, feature, tickets: [] },
        events: [],
        results: [],
        error: reason,
      }
    }
    if (archived) return { observation: { workspace, feature, tickets: [] }, events: [], results: [] }
    let observation: NotificationObservation
    try {
      observation = await assembleObservation(workspace, feature)
    } catch (error) {
      const reason = `observing the notification state of feature ${feature} failed: ${errorText(error)}`
      warn(`superagent-workbench: ${reason}.`)
      return {
        observation: { workspace, feature, tickets: [] },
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
      // The passed item is not an event: the advance is progress the Domain
      // Lead owns. Re-observing the feature keeps `run.completed` detection on
      // the same transition without any `batch.advanced` message.
      outcomes.push(await observe(item.workspace, item.feature))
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
        const features = await featureNames(root, isArchived, warn, errors)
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
  isArchived: (workspace: string, feature: string) => Promise<boolean>,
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
  const names = entries
    .filter(entry => entry.isDirectory() && !isFeatureArchiveDirectoryName(entry.name))
    .map(entry => entry.name)
    .sort((left, right) => left.localeCompare(right))
  // Check the archive marker while enumerating features, before any
  // observation is built: an archived feature (including a legacy
  // marker-only archive that keeps live files) never enters the reconcile
  // loop, so it reads no ticket, seeds no version, submits nothing and never
  // retracts a buffered notification.
  const active: string[] = []
  for (const name of names) {
    try {
      if (await isArchived(root, name)) continue
    } catch (error) {
      // The archive state is unknown: fail closed and skip the feature rather
      // than risk treating archived storage as live work.
      const reason = `reading the archive marker of feature ${name} in ${root} for the notification reconcile failed: ${errorText(error)}`
      errors.push(reason)
      warn(`superagent-workbench: ${reason}.`)
      continue
    }
    active.push(name)
  }
  return active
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
 * Announce the `newlyPassed` facts recorded by one `batch_advance`.
 *
 * A batch advancing is not a human notification any more
 * (human-friendly-notifications/01); the observer still re-observes the passed
 * features so a delivery completion can be detected on the same transition.
 * An absent observer resolves immediately.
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
