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
 * `draft` finalisation reminders ride the same card and the same Domain Lead
 * delivery. The Domain Lead often writes ticket files directly, so a bounded
 * periodic Host-side check (`PLANNING_WAKEUP_DRAFT_CHECK_INTERVAL_MS`, no model
 * call) scans the real ticket files of active, unarchived features through
 * `TaskOperations.scanDraftTickets`. When a draft ticket's content version has
 * not been reminded yet, the check only marks that Workspace pending; the
 * ordinary debounced reconcile then builds one card naming the draft tickets
 * alongside any `need_you` / repair items. The card's `a.dr` items carry the
 * ticket id and its next step is the existing finalisation question with
 * `[DL-DECISION]`; the reminder never asks, finalises, edits a ticket, starts a
 * run or grants authority. Reminded versions are persisted per
 * `(workspace, feature, task, content version)` in the plugin data directory, so
 * the same version is reminded once across other events and Host restarts, and
 * a record is pruned once the ticket leaves `draft` or its content changes. The
 * periodic check itself never delivers: an unchanged state marks nothing and
 * sends nothing. `draft` still produces no user / controller notification.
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
 * There is deliberately no periodic `need_you` / repair scan: those stay event
 * driven, and the only unconditional full inventory is the one-shot startup
 * scan, which re-delivers whatever the Host could not deliver while it was down
 * (and picks up draft tickets not reminded yet). The only periodic tick is the
 * bounded, model-free draft-ticket check described above.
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
import { activeRepairFeatures } from './repair-command.js'
import { findDeliverySummary } from './delivery-notes.js'
import type { DeliverySummaryStore } from './delivery-notes.js'
import { scanDraftTickets } from './task-operations.js'
import type { DraftTicketSnapshot } from './task-operations.js'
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

/**
 * Default interval of the bounded Host-side draft ticket check. It only reads
 * real ticket files and compares them with the durable reminder journal; it
 * never calls a model and never delivers directly. Override it through
 * `PlanningWakeupDeps.draftCheckIntervalMs` in tests.
 */
export const PLANNING_WAKEUP_DRAFT_CHECK_INTERVAL_MS = 5_000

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

/** One `draft` ticket that still needs the finalisation question from the Domain Lead. */
export interface PlanningWakeupDraftItem {
  kind: 'draft'
  workspace: string
  feature: string
  /** Feature-qualified Task id (`<feature>/<NN>`). */
  task: string
  /** Content version of the real ticket file when the reminder was built. */
  version: string
}

/** One item of the summarised planning wake-up inventory. */
export type PlanningWakeupItem = PlanningWakeupTicketItem | PlanningWakeupRepairItem | PlanningWakeupDraftItem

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
  /**
   * Override the bounded periodic draft ticket check interval in milliseconds
   * (tests use a short one). Defaults to `PLANNING_WAKEUP_DRAFT_CHECK_INTERVAL_MS`.
   */
  draftCheckIntervalMs?: number
  /**
   * Override the durable draft reminder journal (tests use a temporary file and
   * a second store/instance on the same file models a Host restart).
   */
  draftReminderStore?: DraftFinalisationReminderStore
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
  /** Stop the debounce timer, the periodic draft check and ignore later events. */
  stop(): void
}

/**
 * Absolute path of the durable draft finalisation reminder journal, in the
 * plugin data directory.
 */
export function draftFinalisationReminderStatePath(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'draft-finalisation-reminders.json')
}

/**
 * Stable key of one reminded draft content version:
 * `(workspace, feature, task, content version)`.
 */
export function draftFinalisationReminderKey(
  target: Pick<DraftTicketSnapshot, 'workspace' | 'feature' | 'task' | 'contentVersion'>,
): string {
  return `${target.workspace}\u0000${target.feature}\u0000${target.task}\u0000${target.contentVersion}`
}

/** One durable reminder that a draft content version was delivered. */
export interface DraftFinalisationReminderRecord {
  workspace: string
  feature: string
  task: string
  /** SHA-256 hex digest of the ticket file content at reminder time. */
  version: string
  /** ISO instant the Host delivered the card naming this draft version. */
  remindedAt: string
}

/** The plugin-owned draft finalisation reminder journal. */
export interface DraftFinalisationReminderState {
  version: 1
  reminders: Record<string, DraftFinalisationReminderRecord>
}

function emptyDraftFinalisationReminderState(): DraftFinalisationReminderState {
  return { version: 1, reminders: {} }
}

function assertDraftFinalisationReminderRecord(key: string, value: unknown, target: string): void {
  if (!isPlainRecord(value)
    || typeof value.workspace !== 'string'
    || typeof value.feature !== 'string'
    || typeof value.task !== 'string'
    || typeof value.version !== 'string'
    || typeof value.remindedAt !== 'string') {
    throw new Error(
      `superagent-workbench: draft finalisation reminder state at ${target} has an unsupported shape at ${key}`,
    )
  }
}

/**
 * Serialized, atomic read-modify-write access to the draft finalisation
 * reminder journal, in the same convention as the repair-request ledger. The
 * file path is injectable so a unit test can use a temporary journal (and a
 * second store instance on the same file models a Host restart).
 */
export class DraftFinalisationReminderStore {
  /** Serializes this store's own read-modify-write cycles. */
  private tail = Promise.resolve()

  /**
   * @param file - absolute journal path; defaults to the plugin data file.
   */
  constructor(private readonly file: string = draftFinalisationReminderStatePath()) {}

  /** Absolute path this store reads and writes. */
  path(): string {
    return this.file
  }

  /** Read the journal without creating the file. */
  async read(): Promise<DraftFinalisationReminderState> {
    let raw
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return emptyDraftFinalisationReminderState()
      }
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      throw new Error(`superagent-workbench: draft finalisation reminder state at ${this.file} is not valid JSON`)
    }
    if (!isPlainRecord(parsed) || parsed.version !== 1 || !isPlainRecord(parsed.reminders)) {
      throw new Error(
        `superagent-workbench: draft finalisation reminder state at ${this.file} has an unsupported shape`,
      )
    }
    for (const [key, record] of Object.entries(parsed.reminders)) {
      assertDraftFinalisationReminderRecord(key, record, this.file)
    }
    return {
      version: 1,
      reminders: { ...parsed.reminders } as Record<string, DraftFinalisationReminderRecord>,
    }
  }

  /** Run one state mutation exclusively and persist it when the callback settles. */
  run<T>(mutate: (state: DraftFinalisationReminderState) => Promise<T> | T): Promise<T> {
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

  private async write(state: DraftFinalisationReminderState): Promise<void> {
    const target = this.file
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
}

/**
 * Drop every reminder of one Workspace that no longer matches a current draft
 * ticket: a record is kept only while the exact `(feature, task, version)` is
 * still a draft on disk. A ticket that left `draft`, was archived / deleted or
 * changed content is therefore pruned; a changed version is not considered
 * reminded and may be delivered once more.
 * @param state - the journal state to prune in place.
 * @param workspace - Workspace root the current snapshots belong to.
 * @param drafts - the current real draft snapshots of that Workspace.
 * @returns true when at least one record was removed.
 */
export function pruneDraftFinalisationReminders(
  state: DraftFinalisationReminderState,
  workspace: string,
  drafts: readonly DraftTicketSnapshot[],
): boolean {
  const current = new Map(drafts.map(draft => [
    `${draft.feature}\u0000${draft.task}`,
    draft.contentVersion,
  ]))
  let changed = false
  for (const [key, record] of Object.entries(state.reminders)) {
    if (record.workspace !== workspace) continue
    const currentVersion = current.get(`${record.feature}\u0000${record.task}`)
    if (currentVersion !== record.version) {
      delete state.reminders[key]
      changed = true
    }
  }
  return changed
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

function draftItemKey(item: PlanningWakeupDraftItem): string {
  return `draft\u0000${item.feature}\u0000${item.task}\u0000${item.version}`
}

function itemKey(item: PlanningWakeupItem): string {
  if (item.kind === 'ticket') return ticketItemKey(item)
  if (item.kind === 'draft') return draftItemKey(item)
  return requestItemKey(item)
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
  if (item.kind === 'draft') {
    return [
      'draft',
      item.workspace,
      item.feature,
      item.task,
      item.version,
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
 * payload. Only the necessary ticket / request / draft fields are kept: long
 * phenomenon / evidence / suggestion text stays in Host state behind the
 * `superagent_repair` `read` pointer. A `draft` item adds `a.dr` entries
 * `{ i, f, v }` (ticket id / feature / ticket content version) and appends the
 * existing finalisation-question next step (`[DL-DECISION]`) without changing
 * the card shape, kind, lane, action, version formula or any other field for a
 * card that has no drafts. The preview is truncated by the shared card layer
 * (never model-written) and the state version is carried as `ver` so the
 * recipient can tell whether the card is stale.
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
  const drafts = input.items.filter((item): item is PlanningWakeupDraftItem => item.kind === 'draft')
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
  if (drafts.length > 0) {
    preview.push(
      `Draft tickets awaiting finalisation: ${drafts.map(draft => draft.task).join('; ')} `
        + '(ask the user with a [DL-DECISION] finalisation question).',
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
    ...(drafts.length === 0 ? {} : {
      dr: drafts.map(draft => ({
        i: draft.task,
        f: draft.feature,
        v: draft.version,
      })),
    }),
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
      + 'tickets or settle the open repair requests.'
      + (drafts.length === 0
        ? ''
        : ' For each draft ticket in a.dr, follow the existing finalisation flow: ask the user the '
          + 'finalisation question with the native ask_user_question tool, carrying [DL-DECISION] in '
          + 'its header, listing the pending draft tickets and offering at least a finalise option '
          + 'and a leave-for-now option. Do not finalise, edit any ticket or start a run from this '
          + 'reminder.')
      + ' This card grants no new authority.',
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
  const draftIntervalMs = typeof deps.draftCheckIntervalMs === 'number'
    && Number.isFinite(deps.draftCheckIntervalMs)
    && deps.draftCheckIntervalMs > 0
    ? Math.max(1, Math.trunc(deps.draftCheckIntervalMs))
    : PLANNING_WAKEUP_DRAFT_CHECK_INTERVAL_MS
  const draftReminders = deps.draftReminderStore ?? new DraftFinalisationReminderStore()
  let draftTimer: ReturnType<typeof setInterval> | undefined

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
    const openRequests = Object.values(state.requests)
      .filter(request => request.status === 'open' && request.workspace === workspace)
    // The same active scope as the repair report: an open request of an
    // archived (cold-stored or legacy marker-only) or deleted feature never
    // enters the wake inventory, its action items, or the dedupe signature.
    // The ledger record itself is only read, never changed or removed.
    const activeFeatures = await activeRepairFeatures(workspace, openRequests.map(request => request.feature))
    const requestItems: PlanningWakeupRepairItem[] = openRequests
      .filter(request => activeFeatures.has(request.feature))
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

  function draftItem(draft: DraftTicketSnapshot): PlanningWakeupDraftItem {
    return {
      kind: 'draft',
      workspace: draft.workspace,
      feature: draft.feature,
      task: draft.task,
      version: draft.contentVersion,
    }
  }

  /**
   * Read the durable draft reminder journal and prune records for tickets
   * that left `draft` or changed content. Pruning is persisted only when it
   * actually removed a record, so an unchanged check performs no write.
   */
  async function currentDraftReminderState(
    workspace: string,
    drafts: readonly DraftTicketSnapshot[],
  ): Promise<DraftFinalisationReminderState> {
    const state = await draftReminders.read()
    if (pruneDraftFinalisationReminders(state, workspace, drafts)) {
      await draftReminders.run(async (live) => {
        pruneDraftFinalisationReminders(live, workspace, drafts)
      })
    }
    return state
  }

  /**
   * The periodic Host-side draft check. It reads real ticket files through
   * the read-only scan and compares them with the durable reminder journal;
   * it calls no model and delivers nothing directly. Only a draft content
   * version that was never reminded marks its Workspace pending so the normal
   * debounced reconcile builds and delivers the card. An unchanged state marks
   * nothing, so the check itself never produces another reminder.
   */
  async function checkDraftTickets(): Promise<void> {
    if (stopped) return
    const listing = await deps.workspaces.list()
    for (const record of listing.workspaces) {
      if (stopped) return
      if (record.planningSessionId === undefined || record.planningSessionId.trim() === '') continue
      let drafts: DraftTicketSnapshot[]
      try {
        drafts = await scanDraftTickets(record.root)
      } catch (error) {
        deps.runtime.warn(`superagent: checking draft tickets for ${record.root} failed`, error)
        continue
      }
      let state: DraftFinalisationReminderState
      try {
        state = await currentDraftReminderState(record.root, drafts)
      } catch (error) {
        deps.runtime.warn(`superagent: reading the draft reminder state for ${record.root} failed`, error)
        continue
      }
      if (drafts.some(draft => state.reminders[draftFinalisationReminderKey(draft)] === undefined)) {
        markPending(record.root)
      }
    }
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
    const liveInventory = await liveItems(scanned, state, workspace, agent)
    // Draft finalisation reminders come from the real ticket files, never from
    // a `superagent_task` write signal. The durable journal is consulted in
    // this same reconcile pass; a read failure skips only the draft todo so the
    // existing need_you / repair wake still works.
    let drafts: DraftTicketSnapshot[] = []
    let reminderState: DraftFinalisationReminderState = emptyDraftFinalisationReminderState()
    let draftRemindersAvailable = true
    try {
      drafts = await scanDraftTickets(workspace)
      reminderState = await currentDraftReminderState(workspace, drafts)
    } catch (error) {
      draftRemindersAvailable = false
      deps.runtime.warn(`superagent: scanning draft tickets for ${workspace} failed`, error)
    }
    const unremindedDrafts = draftRemindersAvailable
      ? drafts.filter(draft => reminderState.reminders[draftFinalisationReminderKey(draft)] === undefined)
      : []
    const items: PlanningWakeupItem[] = [...liveInventory, ...unremindedDrafts.map(draftItem)]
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
    const deliveredDrafts = items.filter((item): item is PlanningWakeupDraftItem => item.kind === 'draft')
    let remindersPersisted = true
    if (deliveredDrafts.length > 0) {
      try {
        await draftReminders.run(async (journal) => {
          for (const draft of deliveredDrafts) {
            journal.reminders[draftFinalisationReminderKey({
              workspace: draft.workspace,
              feature: draft.feature,
              task: draft.task,
              contentVersion: draft.version,
            })] = {
              workspace: draft.workspace,
              feature: draft.feature,
              task: draft.task,
              version: draft.version,
              remindedAt: capturedAt,
            }
          }
        })
      } catch (error) {
        remindersPersisted = false
        deps.runtime.warn(`superagent: recording the draft reminder for ${workspace} failed`, error)
      }
    }
    // A delivered draft item is now durably reminded and filtered out of every
    // later inventory. Remember the post-reminder signature (not the one that
    // still contains the draft) so the next unchanged scan is suppressed and
    // finalising the draft does not re-wake the ticket / request items that
    // shared this card. Without a persisted record keep the delivered signature
    // so a journal write failure does not spin the check into repeat cards.
    const remaining = remindersPersisted ? items.filter(item => item.kind !== 'draft') : items
    if (remaining.length === 0) snapshots.delete(workspace)
    else snapshots.set(workspace, inventorySignature(remaining))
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

  if (draftIntervalMs > 0) {
    draftTimer = setInterval(() => {
      if (stopped) return
      void serialize(checkDraftTickets).catch((error: unknown) => {
        deps.runtime.warn('superagent: the planning wake-up draft check failed', error)
      })
    }, draftIntervalMs)
    draftTimer.unref?.()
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
      if (draftTimer !== undefined) {
        clearInterval(draftTimer)
        draftTimer = undefined
      }
      pending.clear()
    },
  }
}

// Legacy repair-settle notifications were removed; settlement state stays in the repair-request ledger.

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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
