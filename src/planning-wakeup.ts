/**
 * Event-driven wake-up of one Workspace's Domain Lead.
 *
 * The Domain Lead is the Workspace record's `planningSessionId`
 * (`workspace-store.ts`), never a new transport: a wake is a non-user Host
 * notification card delivered to the Agent's queue with
 * `sessionController.resolveAgent` + `Agent.followup`, so a cold Session is
 * resumed by that same delivery without steering the current turn.
 *
 * Three kinds of event mark a workspace pending:
 * - a Task Report / execution write moved a ticket to `blocked` or
 *   `needs-decision` (`task-operations.ts` signals after the write);
 * - the Portfolio Controller's `requestRepair` wrote an `open` request
 *   (`portfolio-controller-tools.ts` signals after the ledger write);
 * - a scan of the computed `need_you` inventory differs from the in-process
 *   snapshot. `need_you` is derived from `.scratch`, so it is not a durable
 *   event: every scan compares its item set with the previous snapshot, and the
 *   Host's startup scan rebuilds the snapshot after a restart.
 *
 * Events do not deliver directly. They only mark the workspace pending; one
 * short-delay flush then scans once per workspace and delivers at most one
 * Host notification card for the whole batch. The card is the shared compact
 * JSON shape from `session-notifications.ts`: short keys, the necessary
 * action fields (ticket ids / states and open request ids / risk), the next
 * step, a bounded preview plus its full character count, and a read pointer
 * to `superagent_repair` `read` for the full Host-state details. The old
 * `SUPERAGENT_REPAIR` protocol payload is no longer sent. An unchanged
 * inventory never produces a repeat wake, and an empty inventory never
 * produces a message at all.
 *
 * Stale-entry filtering: the scanned inventory is only a snapshot. Before a
 * single item is delivered, every entry is checked against the real record it
 * came from, in the same reconcile pass and immediately before the card is
 * built: a real ticket is re-read from its ticket file (a ticket that left
 * `blocked` / `needs-decision` / `failed`, or became a self-healing `waiting`
 * row, is dropped), a controller request is re-read from the repair ledger (a
 * request that is no longer `open` is dropped), and a synthetic `run-*` row is
 * re-read from the run state (a run that no longer needs a person is dropped).
 * A scan whose entries all turn out stale delivers nothing at all; it never
 * sends an empty or "expired" wake. The dedupe signature and the state version
 * are computed from the filtered items, so an unchanged filtered inventory is
 * still delivered once and a newly appearing entry is still delivered.
 *
 * Freshness and version: the event payload only names the Workspace. Every
 * state value in the card (a ticket's `execution` / `waitsFor`, an open
 * request's `status` / `risk`) is re-read from the live projection in the same
 * reconcile pass that builds the card, so "event fires -> state changes ->
 * message is delivered" carries the post-change value. The card's `ver` is
 * the content version of exactly that inventory snapshot (`ver` in the card,
 * `planningWakeupStateVersion` here) and its `at` is the time the values were
 * read; a recipient can recompute the version from the current `need_you`
 * inventory / open repair requests and tell whether the card is stale.
 * Re-delivering the same unchanged inventory stays idempotent: the signature
 * match suppresses a repeat wake and the version stays the same.
 *
 * Delivery keeps existing queue semantics: the ordinary Agent `followup` path
 * queues the next turn and never steers the current one, a busy Domain Lead is
 * not interrupted, and a cold Domain Lead is still resolved and resumed. The
 * message source is non-user (`superagent-session-notification`), so DSH
 * renders the existing Host notification card rather than a plain user
 * message. The shared `SessionNotificationQueue` coalesces queued versions
 * per lane / feature / action and re-checks the version right before delivery.
 *
 * There is deliberately no periodic tick. The only unconditional scan is the
 * one-shot startup inventory, which re-delivers whatever the Host could not
 * deliver while it was down.
 */

import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionPromptRequest } from '@deepseek-ai/dsh-api-session-controller'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  RUN_DISPATCH_FAILED_ROW_PREFIX,
  RUN_NEEDS_DECISION_ROW_PREFIX,
} from './task-stage.js'
import type { NeedYouOwner, TaskStage } from './task-stage.js'
import type { RepairRequestState } from './repair-requests.js'
import { findDeliverySummary } from './delivery-notes.js'
import type { DeliverySummaryStore } from './delivery-notes.js'
import { wakeupStateVersion } from './wakeup-state-version.js'
import { WorkspaceOperationError } from './workspace-operations.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import {
  SessionNotificationQueue,
  sessionNotificationKey,
} from './session-notifications.js'
import type {
  SessionNotificationCard,
  SessionNotificationDeliverer,
  SessionNotificationInput,
  SessionNotificationValue,
} from './session-notifications.js'

/** Short notification kind carried in the Host notification card. */
export const PLANNING_WAKEUP_NOTIFICATION_KIND = 'repair-wake'

/** Action the Domain Lead must take after this card. */
export const PLANNING_WAKEUP_ACTION = 'review'

/** Feature key for a whole-workspace wake inventory. */
export const PLANNING_WAKEUP_FEATURE = '*'

/** Prefix of the per-workspace lane the shared notification queue merges on. */
export const PLANNING_WAKEUP_LANE_PREFIX = 'dl-repair:'

/**
 * Short debounce window for one batch of events. It is intentionally short: a
 * person waiting for a blocked Task should be told promptly, while five Tasks
 * turning blocked together must still produce exactly one wake.
 */
export const PLANNING_WAKEUP_DEBOUNCE_MS = 250

/** One `need_you` ticket the Domain Lead should look at. */
export interface PlanningWakeupTicketItem {
  kind: 'ticket'
  workspace: string
  feature: string
  /** Feature-qualified Task id (`<feature>/<NN>`) or a derived row id. */
  task: string
  /** The ticket's recorded execution state. */
  execution: string
  /** What a person must still do, when the ticket is in a person stage. */
  waitsFor?: string
}

/** One open controller repair request the Domain Lead should look at. */
export interface PlanningWakeupRepairItem {
  kind: 'request'
  workspace: string
  feature: string
  /** Ticket id the request names, exactly as the controller recorded it. */
  task: string
  requestId: string
  requestKind: string
  risk: string
  status: string
}

/** One item of the summarised planning wake-up inventory. */
export type PlanningWakeupItem = PlanningWakeupTicketItem | PlanningWakeupRepairItem

/**
 * Ticket executions that still need a person and may enter a wake.
 *
 * This is the wake-up's own copy of the person-stage rule: `done`, `draft`,
 * `pending`, `running`, `review` and every unknown value are not delivered.
 */
export const PLANNING_WAKEUP_TICKET_EXECUTIONS = ['blocked', 'needs-decision', 'failed'] as const

/** The part of one `need_you` Task row the wake-up summary needs. */
export interface PlanningWakeupTaskRow {
  id: string
  feature: string
  execution: string
  waitsFor?: string
  /**
   * Structural row kind written by `TaskOperations.needYou`. A `derived` row is
   * synthetic run / orchestrator state, never a ticket; absent on an older row,
   * where the id prefix decides.
   */
  rowKind?: 'ticket' | 'derived'
  /**
   * Who should act on the row, derived by the Host from its kind. Older Hosts
   * omit it; an owner-filtered scan reads a missing owner as `human`.
   */
  owner?: NeedYouOwner
}

/** The live values of one real ticket, read from its ticket file. */
export interface PlanningWakeupLiveTicket {
  /** The ticket's current `**Execution:**` value. */
  execution: string
  /** What a person must still do, when the live stage is a person stage. */
  waitsFor?: string
  /** The live derived Task stage; when present, only `person` is delivered. */
  stage?: TaskStage
}

/** The live values of one feature's run record. */
export interface PlanningWakeupLiveRun {
  /** Current run status (`running`, `needs-decision`, `stopped`, ...). */
  status: string
  /** Why the run stopped, when it stopped. */
  stopReason?: string
}

/**
 * Real-state reads the wake performs before delivering any item.
 *
 * The scanned inventory is only a snapshot: a ticket can finish, a request can
 * settle, or a run can move on between the scan and the delivery. These reads
 * answer "does this entry still need a person right now?" from the record
 * itself, never from the snapshot.
 */
export interface PlanningWakeupLiveState {
  /**
   * Read one real ticket's current state from its ticket file.
   * @returns the live values, or undefined when the ticket no longer exists.
   */
  ticket(input: {
    agent: Agent
    workspace: string
    feature: string
    task: string
  }): Promise<PlanningWakeupLiveTicket | undefined>
  /**
   * Read one feature's current run record.
   * @returns the live values, or undefined when no run record exists.
   */
  run(input: { workspace: string; feature: string }): Promise<PlanningWakeupLiveRun | undefined>
}

/** Minimal Workspace listing the wake-up needs (the WorkspaceOperations profile). */
export interface PlanningWakeupWorkspaces {
  list(): Promise<{ workspaces: readonly { root: string; planningSessionId?: string }[] }>
}

/** Minimal Task scan the wake-up needs, implemented by `TaskOperations.needYou`. */
export interface PlanningWakeupTasks {
  needYou(input: {
    agent: Agent
    workspace: string
    signal?: AbortSignal
    /** Optional owner filter, forwarded to the Host need_you scan. */
    owner?: NeedYouOwner
  }): Promise<{
    tasks: readonly PlanningWakeupTaskRow[]
  }>
}

/** Runtime seams the wake-up calls, mirroring the auto-scheduler runtime. */
export interface PlanningWakeupRuntime {
  /** The live Agent for a Session id, or undefined for a cold Session. */
  agent(sessionId: string): Agent | undefined
  /**
   * Deliver one Host notification card through the shared card layer. The
   * Host wiring uses `createAgentSessionNotificationDeliverer` (resolveAgent +
   * Agent.followup, keeping queue semantics and a non-user source).
   */
  deliver: SessionNotificationDeliverer
  /** Host logger for a scan or delivery failure. */
  warn(message: string, detail?: unknown): void
}

/** Dependencies of the Domain Lead wake-up service. */
export interface PlanningWakeupDeps {
  workspaces: PlanningWakeupWorkspaces
  tasks: PlanningWakeupTasks
  repairRequests: { read(): Promise<RepairRequestState> }
  /** Real-state reads that drop entries which already terminated. */
  live: PlanningWakeupLiveState
  runtime: PlanningWakeupRuntime
  /** Override the default debounce window (tests use a short one). */
  debounceMs?: number
  /** Override the card build clock (tests). */
  now?: () => Date
  /**
   * Optional owner filter for the need_you scan: when set, only rows of this
   * owner wake the Domain Lead. Omitted (the default) keeps the whole
   * inventory and produces the same items and compact card as before.
   */
  owner?: NeedYouOwner
}

/** One delivered wake. */
export interface PlanningWakeupDelivery {
  workspace: string
  planningSessionId: string
  /** Whether the Domain Lead was mid-turn when the message was queued. */
  busy: boolean
  items: PlanningWakeupItem[]
  /** Content version of `items`, the same value the delivered card carries in `ver`. */
  version: string
  /** ISO 8601 time the live state values were read to generate the card (card `at`). */
  capturedAt: string
  /** The compact Host notification card that was delivered. */
  card: SessionNotificationCard
}

/** One workspace a scan could not deliver for, with a machine-readable reason. */
export interface PlanningWakeupSkip {
  workspace: string
  reason: 'workspace-not-found' | 'no-planning-session' | 'scan-failed' | 'delivery-failed'
}

/** Result of one scan or flush. */
export interface PlanningWakeupScanResult {
  delivered: PlanningWakeupDelivery[]
  skipped: PlanningWakeupSkip[]
}

/** A state change a Task write observed and the Host must wake a planner for. */
export interface TaskPlanningSignal {
  taskStateChanged(input: {
    workspace: string
    feature: string
    task: string
    execution: string
  }): void
}

/** A repair-request write the Host must wake the owning Domain Lead for. */
export interface RepairRequestPlanningSignal {
  repairRequestRecorded(input: { workspace: string; requestId: string }): void
}

/** The public wake-up surface used by the Host wiring and the tests. */
export interface PlanningWakeup {
  /** Mark one workspace pending after a Task write moved a ticket to a person state. */
  taskStateChanged(input: {
    workspace: string
    feature: string
    task: string
    execution: string
  }): void
  /** Mark one workspace pending after the controller wrote an open request. */
  repairRequestRecorded(input: { workspace: string; requestId: string }): void
  /** Scan every pending workspace once and deliver at most one wake each. */
  flush(): Promise<PlanningWakeupScanResult>
  /** One-shot full inventory; rebuilds the snapshot and re-delivers what was missed. */
  scan(): Promise<PlanningWakeupScanResult>
  /** Stop the debounce timer and ignore later events. */
  stop(): void
}

const scanAgents = new WeakSet<object>()

/**
 * Build the scan-only Agent the wake-up passes to `TaskOperations.needYou`.
 *
 * `needYou` normally resolves a bound Domain Lead. The wake-up runs without an
 * Agent of its own and must scan even when the Domain Lead is cold, so the
 * Host mounts `withPlanningWakeupScanBinding` and only Agents created here are
 * accepted by it. The wrapper still verifies the Workspace record's
 * `planningSessionId`, so one scan Agent can never read another Workspace.
 * @param sessionId - the Workspace record's `planningSessionId`.
 * @returns an Agent-shaped value good only for the planning scan binding.
 */
export function planningWakeupScanAgent(sessionId: string): Agent {
  const agent = { id: SessionId(sessionId) } as Agent
  scanAgents.add(agent)
  return agent
}

function isPlanningWakeupScanAgent(agent: Agent): boolean {
  return scanAgents.has(agent)
}

/**
 * Let the wake-up scan an explicit Workspace root through `TaskOperations` even
 * when no planning Agent is live, without weakening the normal binding for any
 * other caller. Only the private scan Agents created by
 * `planningWakeupScanAgent` take this path.
 * @param workspace - the plugin's Workspace operations.
 * @returns a wrapper that resolves the scan Agent's explicit root and verifies
 *   that root's `planningSessionId` is the Agent's own Session id.
 */
export function withPlanningWakeupScanBinding(workspace: WorkspaceOperations): WorkspaceOperations {
  return {
    ...workspace,
    async requireBoundMain(input) {
      if (!isPlanningWakeupScanAgent(input.agent)) return workspace.requireBoundMain(input)
      const requested = typeof input.workspace === 'string' ? input.workspace.trim() : ''
      if (requested === '') {
        throw new WorkspaceOperationError(
          'not-main-session',
          'not-main-session: the planning wake-up scan must name the explicit Workspace root.',
        )
      }
      let root
      try {
        root = await realpath(requested)
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
          throw new WorkspaceOperationError(
            'workspace-not-found',
            `workspace-not-found: Workspace directory does not exist: ${requested}`,
          )
        }
        throw error
      }
      const listing = await workspace.list()
      const record = listing.workspaces.find(candidate => candidate.root === root)
      if (record === undefined) {
        throw new WorkspaceOperationError(
          'workspace-not-found',
          `workspace-not-found: ${root} is not a Superagent Workspace known to this plugin.`,
        )
      }
      if (record.planningSessionId !== String(input.agent.id)) {
        throw new WorkspaceOperationError(
          'not-main-session',
          `not-main-session: Workspace ${root} is bound to Domain Lead ${record.planningSessionId ?? 'none'}, `
            + `not ${String(input.agent.id)}.`,
          { planningSessionId: record.planningSessionId },
        )
      }
      return { workspace: record }
    },
  }
}

function ticketItemKey(item: PlanningWakeupTicketItem): string {
  return `ticket\u0000${item.feature}\u0000${item.task}\u0000${item.execution}\u0000${item.waitsFor ?? ''}`
}

function requestItemKey(item: PlanningWakeupRepairItem): string {
  return `request\u0000${item.requestId}\u0000${item.status}\u0000${item.risk}`
}

function itemKey(item: PlanningWakeupItem): string {
  return item.kind === 'ticket' ? ticketItemKey(item) : requestItemKey(item)
}

function inventorySignature(items: readonly PlanningWakeupItem[]): string {
  return items.map(itemKey).sort().join('\n')
}

function stateValueKey(item: PlanningWakeupItem): unknown[] {
  if (item.kind === 'ticket') {
    return [
      'ticket',
      item.workspace,
      item.feature,
      item.task,
      item.execution,
      item.waitsFor ?? null,
    ]
  }
  return [
    'request',
    item.workspace,
    item.feature,
    item.task,
    item.requestId,
    item.requestKind,
    item.risk,
    item.status,
  ]
}

/**
 * Content version of one live wake inventory snapshot.
 *
 * Deterministic and order-independent: the same state values always produce
 * the same version, and a change of any state value (a ticket `execution` /
 * `waitsFor`, a request `status` / `risk`) produces a different one. It is the
 * value carried in the Host notification card's `ver` field, so a recipient
 * that re-reads the current `need_you` inventory and open repair requests can
 * recompute it with this same function and tell whether the card is stale.
 * @param items - the current wake inventory snapshot.
 * @returns a SHA-256 hex digest of the state values.
 */
export function planningWakeupStateVersion(items: readonly PlanningWakeupItem[]): string {
  return wakeupStateVersion(items.map(stateValueKey))
}

/** Structural kind of one scanned `need_you` row, decided from its id/kind. */
export type PlanningWakeupRowKind = 'ticket' | 'run-needs-decision' | 'run-dispatch-failed' | 'derived'

/**
 * Classify one scanned row without trusting its state values.
 *
 * The id prefix wins over `rowKind`: a synthetic `run-*` row must be re-checked
 * against the run record, never against a ticket file. A row without
 * `rowKind` (an older Host) falls back to the id shape every synthetic row
 * uses (`<prefix>:<feature>`).
 * @param row - one row of the scanned need_you inventory.
 * @returns the row kind the live-state filter uses.
 */
export function planningWakeupRowKind(row: PlanningWakeupTaskRow): PlanningWakeupRowKind {
  if (row.id.startsWith(RUN_NEEDS_DECISION_ROW_PREFIX)) return 'run-needs-decision'
  if (row.id.startsWith(RUN_DISPATCH_FAILED_ROW_PREFIX)) return 'run-dispatch-failed'
  if (row.rowKind === 'derived' || row.id.includes(':')) return 'derived'
  return 'ticket'
}

/**
 * Whether one live ticket execution still needs a person.
 * @param execution - the ticket's current `**Execution:**` value.
 * @returns true for `blocked`, `needs-decision` and `failed` only.
 */
export function isPlanningWakeupTicketExecution(execution: string): boolean {
  return (PLANNING_WAKEUP_TICKET_EXECUTIONS as readonly string[]).includes(execution)
}

/**
 * Whether a run record still derives the scanned synthetic `run-*` row.
 *
 * A run that moved on (a retry ended the `needs-decision` stop, or a new run is
 * `running`) must not be delivered as if a person still had to act on it.
 * @param kind - the scanned run row kind.
 * @param run - the live run record values, or undefined when none exists.
 * @returns true when the row still describes the current run state.
 */
export function planningWakeupRunRowIsLive(
  kind: 'run-needs-decision' | 'run-dispatch-failed',
  run: PlanningWakeupLiveRun | undefined,
): boolean {
  if (run === undefined) return false
  if (kind === 'run-needs-decision') return run.status === 'needs-decision'
  return run.status === 'stopped' && run.stopReason === 'dispatch-failed'
}

/**
 * Build the actionable compact notification for one Workspace inventory.
 *
 * The action fields and the preview are built from the state values passed in
 * (the live projection snapshot the caller just read), never from an event
 * payload. Only the necessary ticket / request fields are kept: long
 * phenomenon / evidence / suggestion text stays in Host state behind the
 * `superagent_repair` `read` pointer. The preview is truncated by the shared
 * card layer (never model-written) and the state version is carried as `ver`
 * so the recipient can tell whether the card is stale.
 * @param input - the workspace root, its non-empty live inventory and the
 *   optional time those state values were read.
 * @returns the notification facts for the shared Host notification card layer.
 */
export function buildPlanningWakeupNotification(input: {
  workspace: string
  items: readonly PlanningWakeupItem[]
  capturedAt?: string
}): SessionNotificationInput {
  if (input.items.length === 0) {
    throw new Error('superagent-workbench: refusing to build an empty planning wake-up notification')
  }
  const tickets = input.items.filter((item): item is PlanningWakeupTicketItem => item.kind === 'ticket')
  const requests = input.items.filter((item): item is PlanningWakeupRepairItem => item.kind === 'request')
  const major = requests.filter(item => item.risk === 'major').length
  const routine = requests.length - major
  const preview: string[] = [
    `Planning wake-up: ${tickets.length} need_you ticket(s) and `
      + `${requests.length} open repair request(s).`,
  ]
  if (tickets.length > 0) {
    preview.push(
      `Need you: ${tickets
        .map(ticket => `${ticket.task} (${ticket.execution}`
          + `${ticket.waitsFor === undefined ? '' : `, waiting for ${ticket.waitsFor}`})`)
        .join('; ')}.`,
    )
  }
  if (requests.length > 0) {
    preview.push(
      `Repair requests: ${requests.length} open (${major} major, ${routine} routine): `
        + `${requests.map(request => `${request.task} ${request.requestKind} (${request.risk})`).join('; ')}.`,
    )
  }
  preview.push(`Workspace: ${input.workspace}.`)
  preview.push('Use superagent_repair read for the full Host state before acting.')
  const actions: Record<string, SessionNotificationValue> = {
    ws: input.workspace,
    tx: tickets.map(ticket => ({
      i: ticket.task,
      f: ticket.feature,
      e: ticket.execution,
      ...(ticket.waitsFor === undefined ? {} : { w: ticket.waitsFor }),
    })),
    rq: requests.map(request => ({
      i: request.requestId,
      f: request.feature,
      t: request.task,
      k: request.requestKind,
      r: request.risk,
    })),
  }
  return {
    kind: PLANNING_WAKEUP_NOTIFICATION_KIND,
    lane: `${PLANNING_WAKEUP_LANE_PREFIX}${input.workspace}`,
    feature: PLANNING_WAKEUP_FEATURE,
    action: PLANNING_WAKEUP_ACTION,
    disposition: 'actionable',
    version: planningWakeupStateVersion(input.items),
    preview: preview.join(' '),
    next: 'Call superagent_repair with action "read" for this workspace, then act on the named '
      + 'tickets or settle the open repair requests. This card grants no new authority.',
    actions,
    read: { t: 'superagent_repair', a: 'read', w: input.workspace },
    ...(input.capturedAt === undefined ? {} : { at: input.capturedAt }),
  }
}

/**
 * Create the Host's Domain Lead wake-up service.
 * @param deps - workspace listing, computed need_you scan, repair ledger and runtime.
 * @returns event marking, a testable flush, the one-shot startup scan, and stop.
 */
export function createPlanningWakeup(deps: PlanningWakeupDeps): PlanningWakeup {
  const debounceMs = deps.debounceMs ?? PLANNING_WAKEUP_DEBOUNCE_MS
  /** Workspaces with an event that has not been flushed yet. */
  const pending = new Set<string>()
  /** Process-internal previous inventory signature per Workspace root. */
  const snapshots = new Map<string, string>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let tail: Promise<unknown> = Promise.resolve()
  const notifications = new SessionNotificationQueue(deps.runtime.deliver, deps.now)

  function schedule(): void {
    if (stopped || timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      void flush().catch((error: unknown) => {
        deps.runtime.warn('superagent: the planning wake-up flush failed', error)
      })
    }, debounceMs)
    timer.unref?.()
  }

  function markPending(workspace: string): void {
    if (stopped) return
    pending.add(workspace)
    schedule()
  }

  function ticketItem(row: PlanningWakeupTaskRow, workspace: string): PlanningWakeupTicketItem {
    return {
      kind: 'ticket',
      workspace,
      feature: row.feature,
      task: row.id,
      execution: row.execution,
      ...(row.waitsFor === undefined ? {} : { waitsFor: row.waitsFor }),
    }
  }

  function liveTicketItem(
    row: PlanningWakeupTaskRow,
    workspace: string,
    live: PlanningWakeupLiveTicket,
  ): PlanningWakeupTicketItem {
    // The delivered value is the live one, not the scanned one: a ticket that
    // moved from blocked to needs-decision in between is named correctly.
    const waitsFor = live.waitsFor ?? (live.execution === 'needs-decision' ? 'answer' : 'blocked')
    return {
      kind: 'ticket',
      workspace,
      feature: row.feature,
      task: row.id,
      execution: live.execution,
      waitsFor,
    }
  }

  async function readLiveTicket(
    row: PlanningWakeupTaskRow,
    workspace: string,
    agent: Agent,
  ): Promise<PlanningWakeupLiveTicket | undefined> {
    try {
      return await deps.live.ticket({
        agent,
        workspace,
        feature: row.feature,
        task: row.id,
      })
    } catch (error) {
      // A failed re-read cannot prove the ticket ended, so keep the scanned row
      // (fail open) and make the failure visible instead of silently dropping a
      // real person row.
      deps.runtime.warn(
        `superagent: re-reading the live state of ${row.id} before the planning wake-up failed`,
        error,
      )
      return {
        execution: row.execution,
        ...(row.waitsFor === undefined ? {} : { waitsFor: row.waitsFor }),
      }
    }
  }

  /**
   * Read one run record for the live-state filter.
   *
   * A successful read that finds no record means the synthetic row is stale
   * (dropped by the caller); a failed read is not proof that the run is over, so
   * the caller keeps the row visible and the failure is logged.
   */
  async function readLiveRun(
    row: PlanningWakeupTaskRow,
    workspace: string,
  ): Promise<{ kind: 'read'; run: PlanningWakeupLiveRun | undefined } | { kind: 'failed' }> {
    try {
      return { kind: 'read', run: await deps.live.run({ workspace, feature: row.feature }) }
    } catch (error) {
      deps.runtime.warn(
        `superagent: re-reading the run for ${row.feature} before the planning wake-up failed`,
        error,
      )
      return { kind: 'failed' }
    }
  }

  /**
   * Build the delivered inventory from the scan, after checking every entry
   * against the real record it came from. Nothing here reads the event payload:
   * tickets are re-read from the ticket file, requests from the freshly read
   * repair ledger, and synthetic `run-*` rows from the run record.
   */
  async function liveItems(
    tasks: readonly PlanningWakeupTaskRow[],
    state: RepairRequestState,
    workspace: string,
    agent: Agent,
  ): Promise<PlanningWakeupItem[]> {
    const ticketItems: PlanningWakeupTicketItem[] = []
    for (const row of tasks) {
      const kind = planningWakeupRowKind(row)
      if (kind === 'run-needs-decision' || kind === 'run-dispatch-failed') {
        const liveRun = await readLiveRun(row, workspace)
        // A read failure is not proof the run is over: the row stays visible.
        if (liveRun.kind === 'read' && !planningWakeupRunRowIsLive(kind, liveRun.run)) continue
        ticketItems.push(ticketItem(row, workspace))
        continue
      }
      if (kind === 'derived') {
        // Orchestrator / contract-tag rows are derived from their own record by
        // needYou; this filter only re-checks real tickets and run rows.
        ticketItems.push(ticketItem(row, workspace))
        continue
      }
      const live = await readLiveTicket(row, workspace, agent)
      if (live === undefined) continue
      if (!isPlanningWakeupTicketExecution(live.execution)) continue
      // A ticket that became a self-healing `waiting` row no longer needs a
      // person even when its execution value still says blocked.
      if (live.stage !== undefined && live.stage !== 'person') continue
      ticketItems.push(liveTicketItem(row, workspace, live))
    }
    ticketItems.sort((left, right) => left.task.localeCompare(right.task))
    const requestItems: PlanningWakeupRepairItem[] = Object.values(state.requests)
      .filter(request => request.status === 'open' && request.workspace === workspace)
      .map((request): PlanningWakeupRepairItem => ({
        kind: 'request',
        workspace,
        feature: request.feature,
        task: request.task,
        requestId: request.id,
        requestKind: request.kind,
        risk: request.risk,
        status: request.status,
      }))
      .sort((left, right) => left.requestId.localeCompare(right.requestId))
    return [...ticketItems, ...requestItems]
  }

  async function reconcile(
    workspace: string,
    planningSessionId: string,
    result: PlanningWakeupScanResult,
  ): Promise<void> {
    const agent = planningWakeupScanAgent(planningSessionId)
    let needYou: Awaited<ReturnType<PlanningWakeupTasks['needYou']>>
    let state: RepairRequestState
    try {
      needYou = await deps.tasks.needYou({
        agent,
        workspace,
        ...(deps.owner === undefined ? {} : { owner: deps.owner }),
      })
      // Read the ledger after the scan so a request settled between the scan
      // and this line is already gone from the delivered inventory.
      state = await deps.repairRequests.read()
    } catch (error) {
      deps.runtime.warn(`superagent: scanning need_you for ${workspace} failed`, error)
      result.skipped.push({ workspace, reason: 'scan-failed' })
      return
    }
    // The scan is only a snapshot. Filter it against the real ticket / request /
    // run state before deciding whether anything is worth delivering at all.
    // An explicit owner filter narrows the scanned rows before that live check;
    // omitting it keeps the exact array and message shape from before.
    const scanned = deps.owner === undefined
      ? needYou.tasks
      : needYou.tasks.filter(row => (row.owner ?? 'human') === deps.owner)
    const items = await liveItems(scanned, state, workspace, agent)
    if (items.length === 0) {
      // No empty wake, and no "everything became stale" wake either: clear the
      // snapshot so the next genuinely new inventory counts as a change again.
      snapshots.delete(workspace)
      return
    }
    const signature = inventorySignature(items)
    if (snapshots.get(workspace) === signature) {
      // The list did not change; never call the Domain Lead again for it.
      return
    }
    const live = deps.runtime.agent(planningSessionId)
    const busy = live !== undefined && live.status !== 'idle'
    // The state values above were read from the projection in this reconcile
    // pass, immediately before the message is built. The version and the
    // capture time describe exactly that live snapshot, never the event that
    // marked the Workspace pending.
    const capturedAt = deps.now?.().toISOString() ?? new Date().toISOString()
    const notification = buildPlanningWakeupNotification({ workspace, items, capturedAt })
    const enqueued = notifications.enqueue({
      target: { sessionId: planningSessionId, kind: 'agent' },
      notification,
    })
    const flushed = enqueued.queued
      ? await notifications.flush()
      : { delivered: [], skipped: [] }
    const delivered = flushed.delivered.find(entry =>
      entry.target.sessionId === planningSessionId && entry.card.ver === notification.version)
    if (delivered === undefined) {
      const skipped = flushed.skipped.find(entry => entry.key === sessionNotificationKey(notification))
      if (skipped?.reason === 'failed') {
        deps.runtime.warn(
          `superagent: waking the Domain Lead of ${workspace} failed: ${skipped.error ?? 'unknown delivery error'}`,
        )
      }
      result.skipped.push({ workspace, reason: 'delivery-failed' })
      return
    }
    // Record the delivered inventory only after a successful delivery: a
    // failed delivery is retried by the next event or startup scan instead of
    // being silently treated as delivered.
    snapshots.set(workspace, signature)
    result.delivered.push({
      workspace,
      planningSessionId,
      busy,
      items,
      version: notification.version,
      capturedAt,
      card: delivered.card,
    })
  }

  async function reconcileWorkspaces(
    roots: Iterable<string>,
    result: PlanningWakeupScanResult,
    listing?: Awaited<ReturnType<PlanningWakeupWorkspaces['list']>>,
  ): Promise<void> {
    const records = listing ?? await deps.workspaces.list()
    const byRoot = new Map(records.workspaces.map(record => [record.root, record]))
    for (const root of roots) {
      const record = byRoot.get(root)
      if (record === undefined) {
        result.skipped.push({ workspace: root, reason: 'workspace-not-found' })
        continue
      }
      if (record.planningSessionId === undefined || record.planningSessionId.trim() === '') {
        result.skipped.push({ workspace: root, reason: 'no-planning-session' })
        continue
      }
      // Re-read the record's Session every time: a rebind to another planning
      // Session must wake that Session, never the one remembered earlier.
      await reconcile(root, record.planningSessionId, result)
    }
  }

  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = tail.then(task, task)
    tail = next.then(() => undefined, () => undefined)
    return next
  }

  async function scanAll(): Promise<PlanningWakeupScanResult> {
    const result: PlanningWakeupScanResult = { delivered: [], skipped: [] }
    const listing = await deps.workspaces.list()
    const live = new Set(listing.workspaces.map(record => record.root))
    for (const root of [...snapshots.keys()]) {
      if (!live.has(root)) snapshots.delete(root)
    }
    await reconcileWorkspaces(live, result, listing)
    return result
  }

  async function flushPending(): Promise<PlanningWakeupScanResult> {
    const result: PlanningWakeupScanResult = { delivered: [], skipped: [] }
    const batch = [...pending]
    pending.clear()
    if (batch.length === 0) return result
    try {
      await reconcileWorkspaces(batch, result)
    } catch (error) {
      // The Workspace listing itself failed (for example an unreadable state
      // file). Keep the batch pending so the next real event retries it instead
      // of silently losing the wake; do not reschedule here, which would spin
      // against a permanently broken state file.
      for (const root of batch) pending.add(root)
      throw error
    }
    return result
  }

  function flush(): Promise<PlanningWakeupScanResult> {
    return serialize(flushPending)
  }

  function scan(): Promise<PlanningWakeupScanResult> {
    return serialize(scanAll)
  }

  return {
    taskStateChanged(input) {
      // Events only mark the Workspace pending. The `execution` / `task` /
      // `feature` values the caller observed at event time are intentionally
      // not remembered: the message re-reads every state value from the live
      // projection when it is generated.
      markPending(input.workspace)
    },
    repairRequestRecorded(input) {
      // Same as above: the recorded request is re-read from the ledger at
      // message-generation time, not captured here.
      markPending(input.workspace)
    },
    flush,
    scan,
    stop() {
      stopped = true
      notifications.stop()
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      pending.clear()
    },
  }
}

// Legacy repair-settle notifications were removed; settlement state stays in the repair-request ledger.

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
