/**
 * Event-driven wake-up of one Workspace's planning Session.
 *
 * The planning Session is the Workspace record's `mainSessionId`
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
 * A busy planning Session (`agent.status !== 'idle'`) still receives the
 * message, but always in `mode: 'queue'`: the current turn is never interrupted
 * and the summary is not dropped.
 *
 * There is deliberately no periodic tick. The only unconditional scan is the
 * one-shot startup inventory, which re-delivers whatever the Host could not
 * deliver while it was down.
 */

import { createHash, randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionPromptRequest } from '@deepseek-ai/dsh-api-session-controller'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { RepairRequestState } from './repair-requests.js'
import { WorkspaceOperationError } from './workspace-operations.js'
import type { WorkspaceOperations } from './workspace-operations.js'

/** First line marker of a planning-session wake message. */
export const PLANNING_WAKEUP_MARKER = 'SUPERAGENT_REPAIR'

/** Prefix of the machine-readable item line in a planning-session wake message. */
export const PLANNING_WAKEUP_ITEMS_PREFIX = 'SUPERAGENT_REPAIR_ITEMS '

/**
 * Prefix of the machine-readable state line in a planning-session wake message.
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

/** One `need_you` ticket the planning Session should look at. */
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

/** One open controller repair request the planning Session should look at. */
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

/** The part of one `need_you` Task row the wake-up summary needs. */
export interface PlanningWakeupTaskRow {
  id: string
  feature: string
  execution: string
  waitsFor?: string
}

/** Minimal Workspace listing the wake-up needs (the WorkspaceOperations profile). */
export interface PlanningWakeupWorkspaces {
  list(): Promise<{ workspaces: readonly { root: string; mainSessionId?: string }[] }>
}

/** Minimal Task scan the wake-up needs, implemented by `TaskOperations.needYou`. */
export interface PlanningWakeupTasks {
  needYou(input: { agent: Agent; workspace: string; signal?: AbortSignal }): Promise<{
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

/** Dependencies of the planning-session wake-up service. */
export interface PlanningWakeupDeps {
  workspaces: PlanningWakeupWorkspaces
  tasks: PlanningWakeupTasks
  repairRequests: { read(): Promise<RepairRequestState> }
  runtime: PlanningWakeupRuntime
  /** Override the default debounce window (tests use a short one). */
  debounceMs?: number
}

/** One delivered wake. */
export interface PlanningWakeupDelivery {
  workspace: string
  mainSessionId: string
  /** Whether the planning Session was mid-turn when the message was queued. */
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

/** A repair-request write the Host must wake the owning planning Session for. */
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
 * `needYou` normally resolves a bound main Session. The wake-up runs without an
 * Agent of its own and must scan even when the planning Session is cold, so the
 * Host mounts `withPlanningWakeupScanBinding` and only Agents created here are
 * accepted by it. The wrapper still verifies the Workspace record's
 * `mainSessionId`, so one scan Agent can never read another Workspace.
 * @param sessionId - the Workspace record's `mainSessionId`.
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
 *   that root's `mainSessionId` is the Agent's own Session id.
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
      if (record.mainSessionId !== String(input.agent.id)) {
        throw new WorkspaceOperationError(
          'not-main-session',
          `not-main-session: Workspace ${root} is bound to main Session ${record.mainSessionId ?? 'none'}, `
            + `not ${String(input.agent.id)}.`,
          { mainSessionId: record.mainSessionId },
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

function stateValueKey(item: PlanningWakeupItem): string {
  if (item.kind === 'ticket') {
    return JSON.stringify([
      'ticket',
      item.workspace,
      item.feature,
      item.task,
      item.execution,
      item.waitsFor ?? null,
    ])
  }
  return JSON.stringify([
    'request',
    item.workspace,
    item.feature,
    item.task,
    item.requestId,
    item.requestKind,
    item.risk,
    item.status,
  ])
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
  const canonical = items.map(stateValueKey).sort().join('\n')
  return createHash('sha256').update(canonical).digest('hex')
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
    'This is a summary of what needs a person or this planning Session; review it and act, '
      + 'or settle the repair requests. It is not an execution instruction.',
  )
  return `${lines.join('\n')}\n`
}

/**
 * Create the Host's planning-session wake-up service.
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

  function sortedItems(
    tasks: readonly PlanningWakeupTaskRow[],
    state: RepairRequestState,
    workspace: string,
  ): PlanningWakeupItem[] {
    const ticketItems: PlanningWakeupTicketItem[] = tasks.map((task): PlanningWakeupTicketItem => ({
      kind: 'ticket',
      workspace,
      feature: task.feature,
      task: task.id,
      execution: task.execution,
      ...(task.waitsFor === undefined ? {} : { waitsFor: task.waitsFor }),
    })).sort((left, right) => left.task.localeCompare(right.task))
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
    mainSessionId: string,
    result: PlanningWakeupScanResult,
  ): Promise<void> {
    const agent = planningWakeupScanAgent(mainSessionId)
    let state: RepairRequestState
    let needYou: Awaited<ReturnType<PlanningWakeupTasks['needYou']>>
    try {
      state = await deps.repairRequests.read()
      needYou = await deps.tasks.needYou({ agent, workspace })
    } catch (error) {
      deps.runtime.warn(`superagent: scanning need_you for ${workspace} failed`, error)
      result.skipped.push({ workspace, reason: 'scan-failed' })
      return
    }
    const items = sortedItems(needYou.tasks, state, workspace)
    if (items.length === 0) {
      // No empty wake: an empty inventory also clears the snapshot, so the
      // next non-empty inventory counts as a change again.
      snapshots.delete(workspace)
      return
    }
    const signature = inventorySignature(items)
    if (snapshots.get(workspace) === signature) {
      // The list did not change; never call the planning Session again for it.
      return
    }
    const live = deps.runtime.agent(mainSessionId)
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
        sessionId: brandString<SessionPromptRequest['sessionId']>(mainSessionId),
        mode: 'queue',
        content: [{
          type: 'text',
          text: buildPlanningWakeupPrompt({ workspace, items, capturedAt }),
        }],
      }, new AbortController().signal)
    } catch (error) {
      deps.runtime.warn(`superagent: waking the planning Session of ${workspace} failed`, error)
      result.skipped.push({ workspace, reason: 'prompt-failed' })
      return
    }
    // Record the delivered inventory only after a successful delivery: a
    // failed prompt is retried by the next event or startup scan instead of
    // being silently treated as delivered.
    snapshots.set(workspace, signature)
    result.delivered.push({ workspace, mainSessionId, busy, items, version, capturedAt })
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
      if (record.mainSessionId === undefined || record.mainSessionId.trim() === '') {
        result.skipped.push({ workspace: root, reason: 'no-planning-session' })
        continue
      }
      // Re-read the record's Session every time: a rebind to another main
      // Session must wake that Session, never the one remembered earlier.
      await reconcile(root, record.mainSessionId, result)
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
