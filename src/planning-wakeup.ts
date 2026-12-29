/**
 * Event-driven wake-up of one Workspace's Domain Lead.
 *
 * The Domain Lead is the Workspace record's `planningSessionId`
 * (`workspace-store.ts`), never a new transport: a wake is an ordinary
 * `sessionController.prompt` in the same shape the Portfolio Controller
 * auto-scheduler uses (`portfolio-auto-schedule.ts`), so a cold Session resumes
 * behind the queued prompt.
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
 * short-delay flush then scans once per workspace and sends at most one
 * summarised message for the whole batch. The message starts with
 * `SUPERAGENT_REPAIR` and carries the machine-readable `SUPERAGENT_REPAIR_ITEMS`
 * JSON line plus a human-readable summary naming ticket ids, states and request
 * counts. An unchanged inventory never produces a repeat wake, and an empty
 * inventory never produces a message at all.
 *
 * Stale-entry filtering: the scanned inventory is only a snapshot. Before a
 * single item is delivered, every entry is checked against the real record it
 * came from, in the same reconcile pass and immediately before the message is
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
 * state value in the message (a ticket's `execution` / `waitsFor`, an open
 * request's `status` / `risk`) is re-read from the live projection in the same
 * reconcile pass that builds the message, so "event fires -> state changes ->
 * message is delivered" carries the post-change value. The third line, the
 * `SUPERAGENT_REPAIR_STATE ` line, carries the content version of exactly that
 * inventory snapshot plus the time the values were read; a recipient can
 * recompute the version from the current `need_you` inventory / open repair
 * requests with `planningWakeupStateVersion` and tell whether the message is
 * stale. Re-delivering the same unchanged inventory stays idempotent: the
 * signature match suppresses a repeat wake and the version stays the same.
 *
 * A busy Domain Lead (`agent.status !== 'idle'`) still receives the
 * message, but always in `mode: 'queue'`: the current turn is never interrupted
 * and the summary is not dropped.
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

/** First line marker of a Domain Lead wake message. */
export const PLANNING_WAKEUP_MARKER = 'SUPERAGENT_REPAIR'

/** Prefix of the machine-readable item line in a Domain Lead wake message. */
export const PLANNING_WAKEUP_ITEMS_PREFIX = 'SUPERAGENT_REPAIR_ITEMS '

/**
 * Prefix of the machine-readable state line in a Domain Lead wake message.
 *
 * The line carries the content version of the live inventory the message was
 * generated from plus the time those state values were read. A recipient can
 * re-read the current `need_you` inventory / open repair requests and compare
 * that version with the one in the message: a different version means this
 * message is stale.
 */
export const PLANNING_WAKEUP_STATE_PREFIX = 'SUPERAGENT_REPAIR_STATE '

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
  /** Deliver one prompt through the Host session controller. */
  prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<unknown>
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
  /**
   * Optional owner filter for the need_you scan: when set, only rows of this
   * owner wake the Domain Lead. Omitted (the default) keeps the whole
   * inventory and produces exactly the same items and message as before.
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
  /** Content version of `items`, the same value the delivered message carries. */
  version: string
  /** ISO 8601 time the live state values were read to generate the message. */
  capturedAt: string
}

/** The machine-readable state line a wake message carries. */
export interface PlanningWakeupState {
  /** Content version of the live item snapshot the message carries. */
  version: string
  /** ISO 8601 time the state values were read from the current projection. */
  capturedAt?: string
}

/** One workspace a scan could not deliver for, with a machine-readable reason. */
export interface PlanningWakeupSkip {
  workspace: string
  reason: 'workspace-not-found' | 'no-planning-session' | 'scan-failed' | 'prompt-failed'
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
 * value carried on the wake message's `SUPERAGENT_REPAIR_STATE` line, so a
 * recipient that re-reads the current `need_you` inventory and open repair
 * requests can recompute it with this same function and tell whether the
 * message is stale.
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
 * Build the deterministic wake message for one Workspace inventory.
 *
 * The item JSON and the human-readable summary are built from the state values
 * passed in (the live projection snapshot the caller just read), never from an
 * event payload. The state line carries a comparable version of exactly those
 * values so the recipient can tell whether the message is stale.
 * @param input - the workspace root, its non-empty live inventory and the
 *   optional time those state values were read.
 * @returns the prompt text, with the marker first, the item JSON line second,
 *   the state version line third and a human-readable summary after it.
 */
export function buildPlanningWakeupPrompt(input: {
  workspace: string
  items: readonly PlanningWakeupItem[]
  capturedAt?: string
}): string {
  if (input.items.length === 0) {
    throw new Error('superagent-workbench: refusing to build an empty planning wake-up message')
  }
  const tickets = input.items.filter((item): item is PlanningWakeupTicketItem => item.kind === 'ticket')
  const requests = input.items.filter((item): item is PlanningWakeupRepairItem => item.kind === 'request')
  const major = requests.filter(item => item.risk === 'major').length
  const routine = requests.length - major
  const state: PlanningWakeupState = {
    version: planningWakeupStateVersion(input.items),
    ...(input.capturedAt === undefined ? {} : { capturedAt: input.capturedAt }),
  }
  const lines = [
    PLANNING_WAKEUP_MARKER,
    `${PLANNING_WAKEUP_ITEMS_PREFIX}${JSON.stringify(input.items)}`,
    `${PLANNING_WAKEUP_STATE_PREFIX}${JSON.stringify(state)}`,
    `Planning wake-up for ${input.workspace}: ${tickets.length} need_you ticket(s) and `
      + `${requests.length} open repair request(s).`,
  ]
  if (tickets.length > 0) {
    lines.push(
      `Need you: ${tickets
        .map(ticket => `${ticket.task} (${ticket.execution}`
          + `${ticket.waitsFor === undefined ? '' : `, waiting for ${ticket.waitsFor}`})`)
        .join('; ')}.`,
    )
  }
  if (requests.length > 0) {
    lines.push(
      `Repair requests: ${requests.length} open (${major} major, ${routine} routine): `
        + `${requests.map(request => `${request.task} ${request.requestKind} (${request.risk})`).join('; ')}.`,
    )
  }
  lines.push(
    'This is a summary of what needs a person or this Domain Lead; review it and act, '
      + 'or settle the repair requests. It is not an execution instruction.',
  )
  return `${lines.join('\n')}\n`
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
    const capturedAt = new Date().toISOString()
    const version = planningWakeupStateVersion(items)
    try {
      await deps.runtime.prompt({
        requestId: brandString<SessionPromptRequest['requestId']>(randomUUID()),
        sessionId: brandString<SessionPromptRequest['sessionId']>(planningSessionId),
        mode: 'queue',
        content: [{
          type: 'text',
          text: buildPlanningWakeupPrompt({ workspace, items, capturedAt }),
        }],
      }, new AbortController().signal)
    } catch (error) {
      deps.runtime.warn(`superagent: waking the Domain Lead of ${workspace} failed`, error)
      result.skipped.push({ workspace, reason: 'prompt-failed' })
      return
    }
    // Record the delivered inventory only after a successful delivery: a
    // failed prompt is retried by the next event or startup scan instead of
    // being silently treated as delivered.
    snapshots.set(workspace, signature)
    result.delivered.push({ workspace, planningSessionId, busy, items, version, capturedAt })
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
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      pending.clear()
    },
  }
}

/**
 * Reverse notification: after the owning Workspace Domain Lead settles a
 * repair request, the Host tells the Portfolio Controller Session instead of
 * letting it wait for a person to point at the ledger.
 *
 * The notification is a plain `sessionController.prompt` (`mode: 'queue'`) in
 * the same shape the planning wake-up and auto-scheduler already use. Delivery
 * is deduplicated per `(requestId, terminal status)` by a small durable journal
 * next to the repair-request ledger. A failed prompt never fails the settle:
 * the entry stays undelivered with its readable `lastError`, a readable warning
 * is logged, and the next settle or the Host startup retries it.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import type { RepairRequest } from './repair-requests.js'

/** First line of the reverse settlement notification sent to the controller. */
export const REPAIR_SETTLE_NOTIFICATION_MARKER = 'SUPERAGENT_REPAIR_SETTLED'

/** Prefix of the machine-readable JSON line in that notification. */
export const REPAIR_SETTLE_NOTIFICATION_REQUEST_PREFIX = 'SUPERAGENT_REPAIR_SETTLED_REQUEST '

/** Absolute path of the durable settlement-notification journal. */
export function repairSettleNotificationStatePath(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'repair-settle-notifications.json')
}

/**
 * The one key a settlement notification is deduplicated on: the same request
 * in the same terminal state is notified at most once.
 * @param requestId - the repair-request id.
 * @param status - the terminal status (accepted, rejected or stale).
 * @returns the stable journal key.
 */
export function repairSettleNotificationKey(requestId: string, status: string): string {
  return `${requestId}:${status}`
}

/** One durable reverse-notification entry. */
export interface RepairSettleNotificationRecord {
  requestId: string
  status: string
  workspace: string
  feature: string
  task: string
  resolution: string
  reference?: string
  settledAt?: string
  settledBy?: string
  /** Number of delivery attempts so far. */
  attempts: number
  /** ISO instant of the most recent delivery attempt. */
  lastAttemptAt?: string
  /** ISO instant the Host accepted the prompt; its presence means delivered. */
  notifiedAt?: string
  /** Readable error of the most recent failed attempt. */
  lastError?: string
}

/** The plugin-owned settlement-notification journal. */
export interface RepairSettleNotificationState {
  version: 1
  notifications: Record<string, RepairSettleNotificationRecord>
}

function emptyNotificationState(): RepairSettleNotificationState {
  return { version: 1, notifications: {} }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertNotificationRecord(key: string, value: unknown, target: string): void {
  if (!isPlainRecord(value)
    || typeof value.requestId !== 'string'
    || typeof value.status !== 'string'
    || typeof value.workspace !== 'string'
    || typeof value.feature !== 'string'
    || typeof value.task !== 'string'
    || typeof value.resolution !== 'string'
    || typeof value.attempts !== 'number'
    || (value.reference !== undefined && typeof value.reference !== 'string')
    || (value.settledAt !== undefined && typeof value.settledAt !== 'string')
    || (value.settledBy !== undefined && typeof value.settledBy !== 'string')
    || (value.lastAttemptAt !== undefined && typeof value.lastAttemptAt !== 'string')
    || (value.notifiedAt !== undefined && typeof value.notifiedAt !== 'string')
    || (value.lastError !== undefined && typeof value.lastError !== 'string')) {
    throw new Error(
      `superagent-workbench: repair-settle notification state at ${target} has an unsupported shape at ${key}`,
    )
  }
}

/**
 * Serialized, atomic read-modify-write access to the settlement-notification
 * journal, in the same convention as the repair-request ledger.
 */
export class RepairSettleNotificationStore {
  private tail = Promise.resolve()

  /** Read the journal without creating the file. */
  async read(): Promise<RepairSettleNotificationState> {
    const target = repairSettleNotificationStatePath()
    let raw
    try {
      raw = await readFile(target, 'utf8')
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return emptyNotificationState()
      }
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(raw) as Partial<RepairSettleNotificationState> | null
    } catch {
      throw new Error(`superagent-workbench: repair-settle notification state at ${target} is not valid JSON`)
    }
    if (!isPlainRecord(parsed)
      || parsed.version !== 1
      || !isPlainRecord(parsed.notifications)) {
      throw new Error(`superagent-workbench: repair-settle notification state at ${target} has an unsupported shape`)
    }
    for (const [key, record] of Object.entries(parsed.notifications)) {
      assertNotificationRecord(key, record, target)
    }
    return {
      version: 1,
      notifications: { ...parsed.notifications } as Record<string, RepairSettleNotificationRecord>,
    }
  }

  /** Run one state mutation exclusively and persist it when the callback settles. */
  run<T>(mutate: (state: RepairSettleNotificationState) => Promise<T>): Promise<T> {
    const task = async () => {
      const state = await this.read()
      const result = await mutate(state)
      await this.write(state)
      return result
    }
    const next = this.tail.then(task, task)
    this.tail = next.then(() => undefined, () => undefined)
    return next
  }

  private async write(state: RepairSettleNotificationState): Promise<void> {
    const target = repairSettleNotificationStatePath()
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
}

function oneNotificationLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

/**
 * Build the exact controller message for one settled repair request. The first
 * line is the marker, the second the machine-readable JSON request line, then
 * the short human summary with requestId, feature/task, settled status, the
 * resolution and (when present) the reference.
 * @param record - the settled request's notification facts.
 * @returns the prompt text, newline-terminated.
 */
export function buildRepairSettleNotificationPrompt(
  record: Pick<
    RepairSettleNotificationRecord,
    'requestId' | 'workspace' | 'feature' | 'task' | 'status' | 'resolution'
    | 'reference' | 'settledAt'
  >,
): string {
  const resolution = oneNotificationLine(record.resolution) === ''
    ? '(no resolution note)'
    : oneNotificationLine(record.resolution)
  const payload = {
    requestId: record.requestId,
    workspace: record.workspace,
    feature: record.feature,
    task: record.task,
    status: record.status,
    resolution: record.resolution,
    ...(record.reference === undefined ? {} : { reference: record.reference }),
    ...(record.settledAt === undefined ? {} : { settledAt: record.settledAt }),
  }
  const lines = [
    REPAIR_SETTLE_NOTIFICATION_MARKER,
    `${REPAIR_SETTLE_NOTIFICATION_REQUEST_PREFIX}${JSON.stringify(payload)}`,
    `Repair request ${record.requestId} for ${record.feature} / ${record.task} was settled as ${record.status} `
      + 'by the Workspace Domain Lead.',
    `Resolution: ${resolution}`,
  ]
  if (record.reference !== undefined && oneNotificationLine(record.reference) !== '') {
    lines.push(`Reference: ${oneNotificationLine(record.reference)}`)
  }
  lines.push('This is the Host reverse notification for this terminal state; the request is already settled.')
  return `${lines.join('\n')}\n`
}

/** Runtime seams the reverse notification needs. */
export interface RepairSettleNotificationRuntime {
  /** Read the recorded Portfolio Controller identity. */
  controller: { read(): Promise<{ controller?: { sessionId?: string } }> }
  /** Deliver one prompt through the Host session controller. */
  prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<unknown>
  /** Host logger for a readable notification failure. */
  warn(message: string, detail?: unknown): void
}

/** Dependencies of the reverse settlement notifier. */
export interface RepairSettleNotificationDeps extends RepairSettleNotificationRuntime {
  /** Override the durable journal (tests). */
  store?: RepairSettleNotificationStore
  /** Override the clock (tests). */
  now?: () => number
}

/** Outcome of one reverse-notification attempt; it never throws. */
export interface RepairSettleNotificationOutcome {
  kind: 'notified' | 'duplicate' | 'failed'
  requestId: string
  status: string
  /** The controller Session the message went to, when delivered now. */
  controllerSessionId?: string
  /** Readable failure reason when kind is failed. */
  error?: string
}

/** The reverse-notification service used by the settle path. */
export interface RepairSettlementNotifier {
  /** Notify the controller of one settled request exactly once. Never throws. */
  notifySettled(request: RepairRequest): Promise<RepairSettleNotificationOutcome>
  /** Retry every recorded but undelivered notification once. Never throws. */
  retryPending(): Promise<RepairSettleNotificationOutcome[]>
  /** Stop accepting new work (plugin unload). */
  stop(): void
}

/**
 * Create the Host's repair-settle reverse notifier.
 *
 * Delivery is serialized and deduplicated in the durable journal: an already
 * delivered `(requestId, status)` key is never prompted again, and an attempt
 * records `attempts` / `lastAttemptAt` before prompting so a concurrent caller
 * cannot deliver the same key twice. A prompt failure is recorded in the
 * journal (`lastError`) and logged through `warn`; the caller's settle already
 * succeeded and is not affected. `retryPending` (also called on Host startup
 * and before a later settle's own notification) retries undelivered entries.
 * @param deps - controller identity reader, prompt seam, warn logger and journal.
 * @returns the notifier.
 */
export function createRepairSettlementNotifier(
  deps: RepairSettleNotificationDeps,
): RepairSettlementNotifier {
  const store = deps.store ?? new RepairSettleNotificationStore()
  const clock = deps.now ?? (() => Date.now())
  const stamp = (): string => new Date(clock()).toISOString()
  let stopped = false
  let tail: Promise<unknown> = Promise.resolve()

  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = tail.then(task, task)
    tail = next.then(() => undefined, () => undefined)
    return next
  }

  function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }

  async function deliverLocked(key: string): Promise<RepairSettleNotificationOutcome> {
    const before = await store.read()
    const record = before.notifications[key]
    if (record === undefined) {
      return {
        kind: 'failed',
        requestId: key,
        status: '',
        error: `no repair-settle notification record is stored for ${key}`,
      }
    }
    if (record.notifiedAt !== undefined) {
      return { kind: 'duplicate', requestId: record.requestId, status: record.status }
    }
    const attempts = record.attempts + 1
    const attemptedAt = stamp()
    await store.run(async (state) => {
      const entry = state.notifications[key]
      if (entry === undefined || entry.notifiedAt !== undefined) return
      entry.attempts = attempts
      entry.lastAttemptAt = attemptedAt
      delete entry.lastError
    })
    let controllerSessionId: string
    try {
      const controller = await deps.controller.read()
      const sessionId = controller.controller?.sessionId
      if (sessionId === undefined || sessionId.trim() === '') {
        throw new Error('no Portfolio Controller Session is recorded yet')
      }
      controllerSessionId = sessionId
      await deps.prompt({
        requestId: brandString<SessionPromptRequest['requestId']>(randomUUID()),
        sessionId: brandString<SessionPromptRequest['sessionId']>(sessionId),
        mode: 'queue',
        content: [{ type: 'text', text: buildRepairSettleNotificationPrompt(record) }],
      }, new AbortController().signal)
    } catch (error) {
      const message = errorText(error)
      await store.run(async (state) => {
        const entry = state.notifications[key]
        if (entry === undefined) return
        entry.lastError = message
      }).catch((journalError: unknown) => {
        deps.warn(
          `superagent: recording the failed Portfolio Controller notification for repair request `
            + `${record.requestId} failed`,
          journalError,
        )
      })
      deps.warn(
        `superagent: notifying the Portfolio Controller that repair request ${record.requestId} was settled as `
          + `${record.status} failed: ${message}`,
        error,
      )
      return { kind: 'failed', requestId: record.requestId, status: record.status, error: message }
    }
    const notifiedAt = stamp()
    await store.run(async (state) => {
      const entry = state.notifications[key]
      if (entry === undefined) return
      entry.notifiedAt = notifiedAt
      delete entry.lastError
    })
    return {
      kind: 'notified',
      requestId: record.requestId,
      status: record.status,
      controllerSessionId,
    }
  }

  async function drainLocked(): Promise<RepairSettleNotificationOutcome[]> {
    const state = await store.read()
    const keys = Object.entries(state.notifications)
      .filter(([, record]) => record.notifiedAt === undefined)
      .map(([key]) => key)
      .sort()
    const outcomes: RepairSettleNotificationOutcome[] = []
    for (const key of keys) outcomes.push(await deliverLocked(key))
    return outcomes
  }

  async function notifySettledLocked(request: RepairRequest): Promise<RepairSettleNotificationOutcome> {
    const key = repairSettleNotificationKey(request.id, request.status)
    const state = await store.read()
    if (state.notifications[key]?.notifiedAt !== undefined) {
      return { kind: 'duplicate', requestId: request.id, status: request.status }
    }
    await store.run(async (current) => {
      const prior = current.notifications[key]
      if (prior?.notifiedAt !== undefined) return
      current.notifications[key] = {
        requestId: request.id,
        status: request.status,
        workspace: request.workspace,
        feature: request.feature,
        task: request.task,
        resolution: request.resolution ?? '',
        ...(request.reference === undefined ? {} : { reference: request.reference }),
        ...(request.settledAt === undefined ? {} : { settledAt: request.settledAt }),
        ...(request.settledBy === undefined ? {} : { settledBy: request.settledBy }),
        attempts: prior?.attempts ?? 0,
        ...(prior?.lastAttemptAt === undefined ? {} : { lastAttemptAt: prior.lastAttemptAt }),
        ...(prior?.lastError === undefined ? {} : { lastError: prior.lastError }),
      }
    })
    // Drain every undelivered entry, including earlier failures and this one.
    const outcomes = await drainLocked()
    return outcomes.find(outcome => outcome.requestId === request.id && outcome.status === request.status)
      ?? { kind: 'duplicate', requestId: request.id, status: request.status }
  }

  return {
    async notifySettled(request) {
      if (stopped) {
        return {
          kind: 'failed',
          requestId: request.id,
          status: request.status,
          error: 'the repair-settle notifier is stopped',
        }
      }
      try {
        return await serialize(() => notifySettledLocked(request))
      } catch (error) {
        const message = errorText(error)
        deps.warn(
          `superagent: notifying the Portfolio Controller that repair request ${request.id} was settled as `
            + `${request.status} failed: ${message}`,
          error,
        )
        return { kind: 'failed', requestId: request.id, status: request.status, error: message }
      }
    },
    async retryPending() {
      if (stopped) return []
      try {
        return await serialize(drainLocked)
      } catch (error) {
        deps.warn('superagent: retrying pending Portfolio Controller repair-settle notifications failed', error)
        return []
      }
    },
    stop() {
      stopped = true
    },
  }
}

/**
 * Wake the Domain Lead to write the missing delivery summary after a pass.
 *
 * A feature reaches `done` when its overall review is recorded as `pass`, but
 * the delivery-complete notification renders text only the bound Domain Lead
 * can write (`superagent_workspace` action `set-delivery-summary`, see
 * `delivery-notes.ts`). Before this wake existed the Domain Lead was never told
 * the review passed, so nobody wrote the summary and the human never received
 * the three-line delivery result.
 *
 * This service is the one decision point for that wake:
 * - it never messages the human and never writes a summary or title itself: it
 *   only queues one Host-authored follow-up turn to the Workspace's bound
 *   Domain Lead Session (`planningSessionId`), carrying the plugin's own
 *   `superagent-delivery-wake` message source so it is never read as a human
 *   prompt; a cold Session is resumed behind the same text through the
 *   `sessionController.prompt` (`mode: 'queue'`) path the planning wake-up uses;
 * - it only sends while the feature still has no delivery summary;
 * - it records every delivered wake in its own durable journal
 *   (`delivery-summary-wakes.json`) keyed by `(workspace, feature, review
 *   cycle)`, so a repeated review record, another Host process or a restart
 *   after delivery never prompts again. A later review cycle is a new key and
 *   may wake once more.
 *
 * A delivery failure is logged, not thrown, and is not recorded: the next
 * attempt (a repeated review record, or a later review read) retries it instead
 * of losing the wake.
 */

/** First line marker of the delivery-summary wake message. */
export const DELIVERY_SUMMARY_WAKE_MARKER = 'SUPERAGENT_DELIVERY_SUMMARY'

/** Prefix of the machine-readable feature / cycle line in that message. */
export const DELIVERY_SUMMARY_WAKE_FEATURE_PREFIX = 'SUPERAGENT_DELIVERY_SUMMARY_FEATURE '

/** Absolute path of the durable delivery-summary wake journal. */
export function deliverySummaryWakeStatePath(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'delivery-summary-wakes.json')
}

/** One feature / review cycle the Domain Lead is asked to summarize. */
export interface DeliverySummaryWakeTarget {
  /** Absolute Workspace root the feature belongs to. */
  workspace: string
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** Recorded overall review cycle the wake belongs to. */
  cycle: number
  /** Review file path relative to the Workspace root, quoted in the message. */
  reviewFile: string
}

/** Stable journal key: at most one wake per feature and review cycle. */
export function deliverySummaryWakeKey(
  target: Pick<DeliverySummaryWakeTarget, 'workspace' | 'feature' | 'cycle'>,
): string {
  return `${target.workspace}\u0000${target.feature}\u0000${String(target.cycle)}`
}

/** One durable delivered wake. */
export interface DeliverySummaryWakeRecord extends DeliverySummaryWakeTarget {
  /** The Domain Lead Session the message was queued to. */
  planningSessionId: string
  /** ISO instant the Host accepted the prompt. */
  deliveredAt: string
}

/** The plugin-owned delivery-summary wake journal. */
export interface DeliverySummaryWakeState {
  version: 1
  wakes: Record<string, DeliverySummaryWakeRecord>
}

function emptyDeliverySummaryWakeState(): DeliverySummaryWakeState {
  return { version: 1, wakes: {} }
}

function assertDeliverySummaryWakeRecord(key: string, value: unknown, target: string): void {
  if (!isPlainRecord(value)
    || typeof value.workspace !== 'string'
    || typeof value.feature !== 'string'
    || typeof value.cycle !== 'number'
    || typeof value.reviewFile !== 'string'
    || typeof value.planningSessionId !== 'string'
    || typeof value.deliveredAt !== 'string') {
    throw new Error(
      `superagent-workbench: delivery-summary wake state at ${target} has an unsupported shape at ${key}`,
    )
  }
}

/**
 * Serialized, atomic read-modify-write access to the delivery-summary wake
 * journal, in the same convention as the repair-request ledger. The file path
 * is injectable so a unit test can use a temporary journal (and a second store
 * instance on the same file models a Host restart).
 */
export class DeliverySummaryWakeStore {
  /** Serializes this store's own read-modify-write cycles. */
  private tail = Promise.resolve()

  /**
   * @param file - absolute journal path; defaults to the plugin data file.
   */
  constructor(private readonly file: string = deliverySummaryWakeStatePath()) {}

  /** Absolute path this store reads and writes. */
  path(): string {
    return this.file
  }

  /** Read the journal without creating the file. */
  async read(): Promise<DeliverySummaryWakeState> {
    let raw
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return emptyDeliverySummaryWakeState()
      }
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      throw new Error(`superagent-workbench: delivery-summary wake state at ${this.file} is not valid JSON`)
    }
    if (!isPlainRecord(parsed) || parsed.version !== 1 || !isPlainRecord(parsed.wakes)) {
      throw new Error(
        `superagent-workbench: delivery-summary wake state at ${this.file} has an unsupported shape`,
      )
    }
    for (const [key, record] of Object.entries(parsed.wakes)) {
      assertDeliverySummaryWakeRecord(key, record, this.file)
    }
    return {
      version: 1,
      wakes: { ...parsed.wakes } as Record<string, DeliverySummaryWakeRecord>,
    }
  }

  /** Run one state mutation exclusively and persist it when the callback settles. */
  run<T>(mutate: (state: DeliverySummaryWakeState) => Promise<T>): Promise<T> {
    const task = async () => {
      const state = await this.read()
      const result = await mutate(state)
      await this.write(state)
      return result
    }
    const next = this.tail.then(task, task)
    this.tail = next.then(() => undefined, () => undefined)
    return next
  }

  private async write(state: DeliverySummaryWakeState): Promise<void> {
    const target = this.file
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
}

/**
 * Build the exact Domain Lead message asking for the missing delivery summary.
 *
 * First the marker, then the machine-readable feature / cycle line, then the
 * short human text. It names the one action to call and states that the Host
 * never writes the text, so the Domain Lead does not wait for a generated
 * summary.
 * @param target - the workspace, feature, review cycle and review file.
 * @returns the prompt text, newline-terminated.
 */
export function buildDeliverySummaryWakePrompt(target: DeliverySummaryWakeTarget): string {
  const payload = {
    workspace: target.workspace,
    feature: target.feature,
    cycle: target.cycle,
    reviewFile: target.reviewFile,
  }
  const lines = [
    DELIVERY_SUMMARY_WAKE_MARKER,
    `${DELIVERY_SUMMARY_WAKE_FEATURE_PREFIX}${JSON.stringify(payload)}`,
    `The overall review for feature ${target.feature} passed (cycle ${target.cycle}, ${target.reviewFile}) `
      + 'and every finalised Task is done, but the delivery summary is still missing.',
    `Write it now: call superagent_workspace action set-delivery-summary with feature ${target.feature}, `
      + 'a short human-readable title and one sentence saying what was delivered.',
    'Only the bound Domain Lead can write it; the Host never writes, summarizes or polishes this text. '
      + 'Once it is saved, the existing delivery-complete notification is sent once.',
  ]
  return `${lines.join('\n')}\n`
}

/** Plugin-unique message source of one Host-delivered delivery-summary wake. */
export const DELIVERY_SUMMARY_WAKE_SOURCE_KIND = 'superagent-delivery-wake' as const

/** Source carried by every Host-delivered delivery-summary wake. */
export interface DeliverySummaryWakeSource {
  readonly kind: 'superagent-delivery-wake'
  readonly workspace: string
  readonly feature: string
  readonly cycle: number
}

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'superagent-delivery-wake': DeliverySummaryWakeSource
  }
}

/**
 * Build the model-visible Host message that asks for the delivery summary.
 *
 * The message carries the plugin's own source, so it is a Host-authored turn
 * rather than a human prompt: the transcript and every reader that looks for a
 * human-issued message keep telling them apart.
 * @param target - the workspace, feature, review cycle and review file.
 * @returns the frozen user message delivered to the Domain Lead Session.
 */
export function createDeliverySummaryWakeMessage(target: DeliverySummaryWakeTarget): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text: buildDeliverySummaryWakePrompt(target) }],
    source: {
      kind: DELIVERY_SUMMARY_WAKE_SOURCE_KIND,
      workspace: target.workspace,
      feature: target.feature,
      cycle: target.cycle,
    },
  })
}

/** Runtime seams the delivery-summary wake calls. */
export interface DeliverySummaryWakeRuntime {
  /**
   * Queue the Host message to a live Domain Lead Session as a follow-up turn.
   * @returns false when that Session is not live, so the caller cold-resumes it.
   */
  followup(sessionId: string, message: UserMessage): boolean
  /** Deliver one prompt through the Host session controller (cold resume). */
  prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<unknown>
  /** Host logger for a readable prompt failure. */
  warn(message: string, detail?: unknown): void
}

/** Dependencies of the delivery-summary wake. */
export interface DeliverySummaryWakeDeps {
  /** Workspace listing that resolves the bound Domain Lead Session. */
  workspaces: PlanningWakeupWorkspaces
  /** Durable delivery summaries: a feature that already has one is never woken. */
  summaries: Pick<DeliverySummaryStore, 'read'>
  runtime: DeliverySummaryWakeRuntime
  /** Override the durable journal (tests). */
  store?: DeliverySummaryWakeStore
  /** Override the clock (tests). */
  now?: () => number
}

/** Outcome of one delivery-summary wake attempt. It never throws. */
export type DeliverySummaryWakeOutcome =
  | { kind: 'delivered'; planningSessionId: string }
  /** This feature / review cycle was already woken (in this or an earlier run). */
  | { kind: 'duplicate' }
  /** The feature already has a delivery summary; nothing is needed. */
  | { kind: 'summary-recorded' }
  | {
    kind: 'skipped'
    reason: 'workspace-not-found' | 'no-planning-session' | 'prompt-failed'
  }

/** The delivery-summary wake used by the review record path. */
export interface DeliverySummaryWake {
  /** Wake the bound Domain Lead once for this feature / review cycle. Never throws. */
  notice(target: DeliverySummaryWakeTarget): Promise<DeliverySummaryWakeOutcome>
}

function deliverySummaryWakeErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Create the Host's delivery-summary wake.
 *
 * Every call is serialized, and the durable journal is consulted before the
 * prompt: an already delivered `(workspace, feature, cycle)` key is never
 * prompted again, and the key is written only after the Host accepted the
 * prompt, so a failed attempt is retried by the next call instead of being
 * treated as delivered.
 * @param deps - workspace listing, delivery summaries, prompt seam and journal.
 * @returns the wake surface used by the review record path.
 */
export function createDeliverySummaryWake(deps: DeliverySummaryWakeDeps): DeliverySummaryWake {
  const store = deps.store ?? new DeliverySummaryWakeStore()
  const clock = deps.now ?? (() => Date.now())
  let tail: Promise<unknown> = Promise.resolve()

  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = tail.then(task, task)
    tail = next.then(() => undefined, () => undefined)
    return next
  }

  async function noticeLocked(target: DeliverySummaryWakeTarget): Promise<DeliverySummaryWakeOutcome> {
    const summaries = await deps.summaries.read()
    if (findDeliverySummary(summaries, { workspace: target.workspace, feature: target.feature }) !== undefined) {
      return { kind: 'summary-recorded' }
    }
    const key = deliverySummaryWakeKey(target)
    if ((await store.read()).wakes[key] !== undefined) return { kind: 'duplicate' }
    const listing = await deps.workspaces.list()
    const workspace = listing.workspaces.find(record => record.root === target.workspace)
    if (workspace === undefined) return { kind: 'skipped', reason: 'workspace-not-found' }
    // Only the Session bound to this exact Workspace is prompted; a Domain Lead
    // of another Workspace never receives this feature's delivery request.
    const planningSessionId = workspace.planningSessionId?.trim() ?? ''
    if (planningSessionId === '') return { kind: 'skipped', reason: 'no-planning-session' }
    try {
      // A live Domain Lead receives the Host message as its own turn; a cold one
      // is resumed behind the ordinary queued prompt. Both carry the same text.
      if (!deps.runtime.followup(planningSessionId, createDeliverySummaryWakeMessage(target))) {
        await deps.runtime.prompt({
          requestId: brandString<SessionPromptRequest['requestId']>(randomUUID()),
          sessionId: brandString<SessionPromptRequest['sessionId']>(planningSessionId),
          mode: 'queue',
          content: [{ type: 'text', text: buildDeliverySummaryWakePrompt(target) }],
        }, new AbortController().signal)
      }
    } catch (error) {
      deps.runtime.warn(
        `superagent: waking the Domain Lead of ${target.workspace} for the missing delivery summary failed: `
          + deliverySummaryWakeErrorText(error),
        error,
      )
      return { kind: 'skipped', reason: 'prompt-failed' }
    }
    await store.run(async (state) => {
      state.wakes[key] = {
        ...target,
        planningSessionId,
        deliveredAt: new Date(clock()).toISOString(),
      }
    })
    return { kind: 'delivered', planningSessionId }
  }

  return {
    async notice(target) {
      return await serialize(() => noticeLocked(target))
    },
  }
}
