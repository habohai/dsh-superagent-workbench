/**
 * Persistent scheduling-wake records and mid-run ticket absorption.
 *
 * Responsibility: one durable record per `(workspace, feature)` that any ticket
 * or feature-graph change can bump, the pure derivation of a Task Packet plan
 * from a ticket's own text, the derived-graph snapshot/diff that notices edits
 * no tool made, and the fake-clock-friendly ticker the waiting run loop races
 * against the integration queue.
 *
 * Design notes:
 * - A wake record is keyed by `workspace + feature` and is idempotent: repeated
 *   writes keep exactly one entry and only advance its revision. `consume`
 *   records the revision the live run re-read the graph for, so a Host restart
 *   still sees an unhandled wake (revision > consumedRevision) and re-reads.
 * - Ticket writes made through `superagent_task` call `notifySchedulingWake`
 *   after the ticket file was written. That only records when a live run is
 *   registered for the same key: with no run in flight there is nobody to wake,
 *   and every run start re-derives the graph from the tickets anyway.
 * - Edits made outside the tools (a hand-edited `Blocked by`, a spec
 *   `Depends on`, a deleted ticket) are found by the run's own derived-graph
 *   snapshot, which also records the wake record it noticed.
 * - The store is a durable sidecar (`scheduling-wakes.json`); a corrupt or
 *   unreadable file is a readable error the caller degrades on, never a run
 *   failure. It never routes ticket data into run control.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { parseFeatureDependsOn } from './feature-schedulability.js'
import { parseTicketContent } from './task-tickets.js'
import { readWorkspaceVerifyConfig } from './workspace-verify-config.js'
import type { TaskView } from './task-operations.js'
import type { StopState, WorkspaceRunTaskPlan } from './workspace-run/contracts.js'

/** On-disk schema version of the scheduling-wake sidecar. */
export const SCHEDULING_WAKE_VERSION = 1

/**
 * Default cadence of the waiting run's derived-graph re-read.
 *
 * A live run uses the configured `run.heartbeatIntervalMs` so operators tune
 * one run-loop cadence; this constant is the fallback when that value is not
 * available (unit tests and defensive callers).
 */
export const DEFAULT_SCHEDULING_WAKE_INTERVAL_MS = 2_000

/** One observed change that makes a live run re-read the derived graph. */
export type SchedulingChangeKind =
  | 'ticket-added'
  | 'ticket-removed'
  | 'ticket-finalised'
  | 'ticket-draft'
  | 'ticket-state'
  | 'ticket-cancelled'
  | 'ticket-blockers'
  | 'feature-dependencies'

/** One change recorded on a wake record, readable and idempotent to repeat. */
export interface SchedulingWakeChange {
  kind: SchedulingChangeKind
  /** Feature-qualified ticket id the change belongs to, when it names one. */
  task?: string
  /** One readable sentence saying what changed. */
  detail: string
}

/** The durable wake record of one Workspace feature. */
export interface SchedulingWakeRecord {
  workspace: string
  feature: string
  /** Monotonic revision; every write of the same key advances it by one. */
  revision: number
  /** Highest revision a live run already re-read the derived graph for. */
  consumedRevision: number
  /** ISO time of the latest write. */
  updatedAt: string
  /** Recent changes that produced the current revision, newest last. */
  changes: SchedulingWakeChange[]
}

/** The whole scheduling-wake sidecar. */
export interface SchedulingWakeState {
  version: 1
  /** Wake key -> the one record for that `(workspace, feature)`. */
  wakes: Record<string, SchedulingWakeRecord>
}

/** Absolute path of the scheduling-wake sidecar. */
export function schedulingWakeStatePath(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'scheduling-wakes.json')
}

/**
 * Stable identity of one wake record.
 * @param workspace - absolute Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @returns the JSON tuple used as the map key.
 */
export function schedulingWakeKey(workspace: string, feature: string): string {
  return JSON.stringify([workspace, feature])
}

function emptySchedulingWakeState(): SchedulingWakeState {
  return { version: SCHEDULING_WAKE_VERSION, wakes: {} }
}

function isEnoent(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
}

function copyRecord(record: SchedulingWakeRecord): SchedulingWakeRecord {
  return { ...record, changes: record.changes.map(change => ({ ...change })) }
}

function parseState(parsed: unknown, file: string): SchedulingWakeState {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`superagent-workbench: scheduling-wake state at ${file} must be an object`)
  }
  const record = parsed as Record<string, unknown>
  if (record.version !== SCHEDULING_WAKE_VERSION) {
    throw new Error(
      `superagent-workbench: scheduling-wake state at ${file} has an unsupported version `
        + `${JSON.stringify(record.version)}`,
    )
  }
  const raw = record.wakes
  if (raw === undefined) return emptySchedulingWakeState()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`superagent-workbench: scheduling-wake state at ${file} has a non-object wakes map`)
  }
  const wakes: Record<string, SchedulingWakeRecord> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`superagent-workbench: scheduling-wake record ${key} at ${file} must be an object`)
    }
    const entry = value as Record<string, unknown>
    if (typeof entry.workspace !== 'string' || entry.workspace === '') {
      throw new Error(`superagent-workbench: scheduling-wake record ${key} has no workspace`)
    }
    if (typeof entry.feature !== 'string' || entry.feature === '') {
      throw new Error(`superagent-workbench: scheduling-wake record ${key} has no feature`)
    }
    if (typeof entry.revision !== 'number' || !Number.isFinite(entry.revision)) {
      throw new Error(`superagent-workbench: scheduling-wake record ${key} has no numeric revision`)
    }
    const consumed = entry.consumedRevision
    if (consumed !== undefined && (typeof consumed !== 'number' || !Number.isFinite(consumed))) {
      throw new Error(`superagent-workbench: scheduling-wake record ${key} has a non-numeric consumedRevision`)
    }
    const changes = Array.isArray(entry.changes) ? entry.changes : []
    wakes[key] = {
      workspace: entry.workspace,
      feature: entry.feature,
      revision: entry.revision,
      consumedRevision: typeof consumed === 'number' ? consumed : 0,
      updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : new Date(0).toISOString(),
      changes: changes
        .filter((change): change is Record<string, unknown> => (
          change !== null && typeof change === 'object' && !Array.isArray(change)
        ))
        .map(change => ({
          kind: (typeof change.kind === 'string' ? change.kind : 'ticket-state') as SchedulingChangeKind,
          ...(typeof change.task === 'string' ? { task: change.task } : {}),
          detail: typeof change.detail === 'string' ? change.detail : 'a ticket changed',
        })),
    }
  }
  return { version: SCHEDULING_WAKE_VERSION, wakes }
}

/**
 * Serialized, atomic read-modify-write access to `scheduling-wakes.json`.
 *
 * The path is injectable so unit tests point at a temporary file; production
 * uses the plugin data path. The same convention as the notification store:
 * one process-wide write chain plus a temporary file renamed over the target.
 */
export class SchedulingWakeStore {
  private tail = Promise.resolve()

  /**
   * @param file - absolute sidecar path; defaults to the plugin data file.
   */
  constructor(private readonly file: string = schedulingWakeStatePath()) {}

  /** Absolute path this store reads and writes. */
  path(): string {
    return this.file
  }

  /**
   * Read the state without creating the file. A missing file is the normal
   * "nothing woke yet" state; a malformed file is a readable error.
   * @returns a fresh copy of the state.
   */
  async read(): Promise<SchedulingWakeState> {
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if (isEnoent(error)) return emptySchedulingWakeState()
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      throw new Error(`superagent-workbench: scheduling-wake state at ${this.file} is not valid JSON`)
    }
    return parseState(parsed, this.file)
  }

  /**
   * Run one mutation exclusively and persist it when the callback settles.
   * @param mutate - callback mutating the freshly loaded state.
   * @returns the callback's result.
   */
  run<T>(mutate: (state: SchedulingWakeState) => Promise<T> | T): Promise<T> {
    const task = async (): Promise<T> => {
      const state = await this.read()
      const result = await mutate(state)
      await this.write(state)
      return result
    }
    const next = this.tail.then(task, task)
    this.tail = next.then(() => undefined, () => undefined)
    return next
  }

  /** One record by key, or undefined when the key never woke. */
  async readRecord(key: string): Promise<SchedulingWakeRecord | undefined> {
    const record = (await this.read()).wakes[key]
    return record === undefined ? undefined : copyRecord(record)
  }

  /**
   * Write (or bump) the one record of a key.
   *
   * Idempotent per key: repeated writes keep exactly one entry and advance its
   * revision, so a restart still sees an unhandled wake. The change list keeps
   * the most recent entries so the record stays readable.
   * @param input - key parts, the observed changes and an optional clock.
   * @returns the stored record after the write.
   */
  async record(input: {
    workspace: string
    feature: string
    changes?: readonly SchedulingWakeChange[]
    at?: string
  }): Promise<SchedulingWakeRecord> {
    const key = schedulingWakeKey(input.workspace, input.feature)
    return await this.run((state) => {
      const previous = state.wakes[key]
      const changes = [...(previous?.changes ?? []), ...(input.changes ?? [])].slice(-20)
      const record: SchedulingWakeRecord = {
        workspace: input.workspace,
        feature: input.feature,
        revision: (previous?.revision ?? 0) + 1,
        consumedRevision: previous?.consumedRevision ?? 0,
        updatedAt: input.at ?? new Date().toISOString(),
        changes,
      }
      state.wakes[key] = record
      return copyRecord(record)
    })
  }

  /**
   * Record that a live run re-read the derived graph up to `revision`.
   *
   * Only advances forward; an older acknowledgement never un-consumes a wake.
   * @param key - the wake key.
   * @param revision - revision the run re-read the graph for.
   */
  async consume(key: string, revision: number): Promise<void> {
    if (!Number.isFinite(revision)) return
    await this.run((state) => {
      const record = state.wakes[key]
      if (record === undefined) return
      if (revision > record.consumedRevision) record.consumedRevision = revision
    })
  }

  /** Whether a record has a revision no live run consumed yet. */
  async pending(key: string): Promise<SchedulingWakeRecord | undefined> {
    const record = await this.readRecord(key)
    if (record === undefined) return undefined
    return record.revision > record.consumedRevision ? record : undefined
  }

  /** Write the state atomically through a temporary file and a rename. */
  private async write(state: SchedulingWakeState): Promise<void> {
    const target = this.file
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
}

/**
 * Process-wide serialization for the default-path store.
 *
 * Ticket writes and the waiting run must never interleave a read-modify-write
 * on the same sidecar. Each call resolves the path at call time, so a test that
 * moves `DSH_HOME` between cases still writes where that case expects.
 */
let defaultWakeTail: Promise<unknown> = Promise.resolve()

function withDefaultWakeStore<T>(work: (store: SchedulingWakeStore) => Promise<T>): Promise<T> {
  const task = async (): Promise<T> => await work(new SchedulingWakeStore())
  const next = defaultWakeTail.then(task, task)
  defaultWakeTail = next.then(() => undefined, () => undefined)
  return next
}

/** Write one wake record through the plugin's default sidecar. */
export function recordSchedulingWake(input: {
  workspace: string
  feature: string
  changes?: readonly SchedulingWakeChange[]
  at?: string
}): Promise<SchedulingWakeRecord> {
  return withDefaultWakeStore(store => store.record(input))
}

/** Read one wake record through the plugin's default sidecar. */
export function readSchedulingWake(key: string): Promise<SchedulingWakeRecord | undefined> {
  return withDefaultWakeStore(store => store.readRecord(key))
}

/** Acknowledge one re-read revision through the plugin's default sidecar. */
export function consumeSchedulingWake(key: string, revision: number): Promise<void> {
  return withDefaultWakeStore(store => store.consume(key, revision))
}

/** One live run waiting for changes of its Workspace feature. */
export interface SchedulingWakeWaiter {
  workspace: string
  feature: string
}

/** Live waiters, keyed by `schedulingWakeKey`. */
const wakeWaiters = new Map<string, number>()

/**
 * Register the live run of one Workspace feature.
 *
 * Ticket writes only record a wake while a run is in flight for the same key;
 * with no run there is nobody to wake and the graph is re-derived on start.
 * @param waiter - the Workspace root and feature the run owns.
 * @returns an idempotent unregister function.
 */
export function registerSchedulingWakeWaiter(waiter: SchedulingWakeWaiter): () => void {
  const key = schedulingWakeKey(waiter.workspace, waiter.feature)
  wakeWaiters.set(key, (wakeWaiters.get(key) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const count = (wakeWaiters.get(key) ?? 1) - 1
    if (count <= 0) wakeWaiters.delete(key)
    else wakeWaiters.set(key, count)
  }
}

/** Whether a live run is registered for one key (test and diagnostics seam). */
export function schedulingWakeWaiterCount(workspace: string, feature: string): number {
  return wakeWaiters.get(schedulingWakeKey(workspace, feature)) ?? 0
}

/**
 * Tell the live run of a Workspace feature that a ticket write changed it.
 *
 * Fire-and-forget: the wake record is a hint that makes a waiting run re-read
 * the derived graph, never control data, and a failed write must not fail the
 * ticket operation. With no registered waiter the call is a no-op.
 * @param input - the written ticket and the observed change kind.
 */
export function notifySchedulingWake(input: {
  workspace: string
  feature: string
  task?: string
  change: SchedulingChangeKind
}): void {
  const key = schedulingWakeKey(input.workspace, input.feature)
  if ((wakeWaiters.get(key) ?? 0) === 0) return
  const change: SchedulingWakeChange = {
    kind: input.change,
    ...(input.task === undefined ? {} : { task: input.task }),
    detail: input.task === undefined
      ? `${input.change} was observed in feature ${input.feature}`
      : `${input.task}: ${input.change}`,
  }
  void recordSchedulingWake({
    workspace: input.workspace,
    feature: input.feature,
    changes: [change],
  }).catch(() => {
    // A wake record is an optimisation for the waiting run; its failure must
    // never turn a successful ticket write into a failed operation.
  })
}

/** One ticket's derived-graph contribution. */
export interface SchedulingTicketSnapshot {
  id: string
  execution: string
  blockedBy: string
}

/** The derived scheduling graph of one feature at one instant. */
export interface SchedulingGraphSnapshot {
  tickets: SchedulingTicketSnapshot[]
  /** Same-Workspace feature providers the feature spec declares. */
  dependsOn: string[]
  /** Rejected `Depends on` values, kept so a fixed line counts as a change. */
  dependencyProblems: string[]
}

/**
 * Read the derived scheduling graph: the feature's tickets plus its spec's
 * `Depends on` declarations. Nothing is cached or persisted; the next read
 * reflects an edited ticket or spec.
 * @param input - Workspace root, feature and the current ticket views.
 * @returns the sorted graph snapshot.
 */
export async function readSchedulingGraphSnapshot(input: {
  root: string
  feature: string
  tasks: readonly TaskView[]
}): Promise<SchedulingGraphSnapshot> {
  let spec = ''
  try {
    spec = await readFile(join(input.root, '.scratch', input.feature, 'spec.md'), 'utf8')
  } catch (error) {
    if (!isEnoent(error)) throw error
  }
  const parsed = parseFeatureDependsOn(spec)
  return {
    tickets: input.tasks
      .map(task => ({ id: task.id, execution: task.execution, blockedBy: task.blockedBy.trim() }))
      .sort((left, right) => left.id.localeCompare(right.id)),
    dependsOn: [...parsed.dependsOn].sort((left, right) => left.localeCompare(right)),
    dependencyProblems: parsed.problems.map(problem => problem.raw).sort((left, right) => left.localeCompare(right)),
  }
}

/**
 * Diff two derived-graph snapshots into readable wake reasons.
 *
 * Every ticket state change counts: a new ticket, a removed ticket, a dropped
 * (cancelled) ticket, a draft finalised to pending, a ticket returned to draft,
 * any other execution change, an edited `Blocked by`, and an edited spec
 * `Depends on`.
 * @param previous - the snapshot the live run last saw.
 * @param next - the freshly derived snapshot.
 * @returns the changes; empty means nothing moved and no wake is needed.
 */
export function diffSchedulingSnapshots(
  previous: SchedulingGraphSnapshot,
  next: SchedulingGraphSnapshot,
): SchedulingWakeChange[] {
  const changes: SchedulingWakeChange[] = []
  const before = new Map(previous.tickets.map(ticket => [ticket.id, ticket]))
  const after = new Map(next.tickets.map(ticket => [ticket.id, ticket]))
  for (const ticket of next.tickets) {
    const prior = before.get(ticket.id)
    if (prior === undefined) {
      changes.push({
        kind: 'ticket-added',
        task: ticket.id,
        detail: `${ticket.id} was added to feature ${featureOf(ticket.id)}`,
      })
      continue
    }
    if (prior.execution !== ticket.execution) {
      const kind: SchedulingChangeKind = ticket.execution === 'dropped'
        ? 'ticket-cancelled'
        : ticket.execution === 'draft'
          ? 'ticket-draft'
          : prior.execution === 'draft' && ticket.execution === 'pending'
            ? 'ticket-finalised'
            : 'ticket-state'
      changes.push({
        kind,
        task: ticket.id,
        detail: `${ticket.id} changed execution ${prior.execution} -> ${ticket.execution}`,
      })
    }
    if (prior.blockedBy !== ticket.blockedBy) {
      changes.push({
        kind: 'ticket-blockers',
        task: ticket.id,
        detail: `${ticket.id} changed Blocked by ${JSON.stringify(prior.blockedBy)} -> ${JSON.stringify(ticket.blockedBy)}`,
      })
    }
  }
  for (const ticket of previous.tickets) {
    if (after.has(ticket.id)) continue
    changes.push({
      kind: 'ticket-removed',
      task: ticket.id,
      detail: `${ticket.id} was removed (cancelled) from feature ${featureOf(ticket.id)}`,
    })
  }
  const dependenciesBefore = JSON.stringify([previous.dependsOn, previous.dependencyProblems])
  const dependenciesAfter = JSON.stringify([next.dependsOn, next.dependencyProblems])
  if (dependenciesBefore !== dependenciesAfter) {
    changes.push({
      kind: 'feature-dependencies',
      detail: `the feature dependency graph changed: Depends on ${JSON.stringify(previous.dependsOn)} `
        + `-> ${JSON.stringify(next.dependsOn)}`,
    })
  }
  return changes
}

function featureOf(taskId: string): string {
  const index = taskId.indexOf('/')
  return index === -1 ? taskId : taskId.slice(0, index)
}

/* ------------------------------------------------------------------------- *
 * Plan derivation from the ticket text
 * ------------------------------------------------------------------------- */

/** Why a ticket's own text did not produce a clean Task Packet plan. */
export type SchedulingPlanWaitingReason =
  | 'missing-acceptance'
  | 'missing-write-scope'
  | 'ambiguous-write-scope'
  | 'unreadable-ticket'
  | 'no-write-repository'

/** Result of deriving a Task Packet plan from one ticket. */
export type SchedulingPlanDerivation =
  | { kind: 'plan'; plan: WorkspaceRunTaskPlan }
  | { kind: 'waiting'; reason: SchedulingPlanWaitingReason; message: string }

/** One ticket the run may absorb, with its own text. */
export interface AbsorbableTicket {
  id: string
  title: string
  execution: string
  content: string
  /** True when the delegated plan (or an earlier derivation) already covers it. */
  planned: boolean
}

/** One derived plan the run should dispatch immediately. */
export interface AbsorbedPlan {
  taskId: string
  plan: WorkspaceRunTaskPlan
}

/** One ticket that must wait for a new plan instead of stopping the run. */
export interface AbsorbedWait {
  taskId: string
  reason: SchedulingPlanWaitingReason
  message: string
}

/** Write-scope entries a ticket declares, grouped per repository slot. */
interface MappedWriteScope {
  repo: string
  paths: string[]
}

const WORKER_TOOLS = ['read', 'write', 'bash', 'glob', 'grep', 'edit']

/**
 * Normalize one section label for matching: trim, drop a trailing colon and
 * compare case-insensitively.
 */
function sectionLabel(raw: string): string {
  return raw.trim().replace(/[:：]\s*$/u, '').trim().toLowerCase()
}

/**
 * Extract the items of one section, written either as a `## <heading>` ATX
 * heading or as a bold paragraph label (`**验收**`, `**Acceptance**`).
 *
 * A section opened by a bold label ends at the next heading or bold paragraph
 * label, so the ticket metadata lines that follow (for example
 * `**Docs domain:** ...`) do not bleed into its items. A `## <heading>` section
 * keeps its original end at the next ATX heading. Supports both `- item` /
 * `- [ ] item` bullets and numbered items. Used for the acceptance criteria
 * (`## 验收`, `## Acceptance`, `**验收**`) and optional non-goals.
 * @param content - whole ticket file text.
 * @param headings - accepted section heading spellings.
 * @returns the trimmed item texts in file order.
 */
export function ticketSectionItems(content: string, headings: readonly string[]): string[] {
  const wanted = new Set(headings.map(sectionLabel))
  const items: string[] = []
  let inSection = false
  let boldSection = false
  for (const line of content.split(/\r?\n/u)) {
    const heading = /^##\s+(.+?)\s*#*\s*$/u.exec(line)
    if (heading !== null) {
      inSection = wanted.has(sectionLabel(heading[1] ?? ''))
      boldSection = false
      continue
    }
    const boldHeading = /^\s*\*\*(.+?)\*\*\s*[:：]?\s*(.*)$/u.exec(line)
    if (boldHeading !== null && (boldSection || !inSection)) {
      inSection = wanted.has(sectionLabel(boldHeading[1] ?? ''))
      boldSection = true
      continue
    }
    if (!inSection) continue
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/u.exec(line)
    if (item === null) continue
    const text = (item[1] ?? '')
      .replace(/^\[[ xX]\]\s*/u, '')
      .trim()
    if (text !== '') items.push(text)
  }
  return items
}

/**
 * Extract the `**写范围：**` / `**Write scope:**` backticked path tokens.
 * @param content - whole ticket file text.
 * @returns the path-shaped tokens in file order.
 */
export function ticketWriteScopePaths(content: string): string[] {
  const paths: string[] = []
  const seen = new Set<string>()
  for (const line of content.split(/\r?\n/u)) {
    const match = /^\*\*(?:写范围|Write scope)\s*[:：]?\s*\*\*(.*)$/u.exec(line.trim())
      ?? /^\*\*(?:写范围|Write scope)\*\*\s*[:：]?\s*(.*)$/u.exec(line.trim())
    if (match === null) continue
    const tokenPattern = /`([^`\n]+)`/gu
    let token: RegExpExecArray | null
    while ((token = tokenPattern.exec(match[1] ?? '')) !== null) {
      const text = (token[1] ?? '').trim()
      if (!isRepoRelativePath(text)) continue
      if (seen.has(text)) continue
      seen.add(text)
      paths.push(text)
    }
  }
  return paths
}

function isRepoRelativePath(text: string): boolean {
  if (text === '' || text.includes('\0')) return false
  if (/\s/u.test(text)) return false
  if (text.startsWith('/') || text.startsWith('~') || text.startsWith('.')) return false
  if (/^[A-Za-z]:[\\/]/u.test(text)) return false
  if (text.includes('://')) return false
  if (!text.includes('/')) return false
  return !text.split(/[\\/]/u).includes('..')
}

function mapWriteScope(
  paths: readonly string[],
  repoSlots: readonly string[],
): { mapped: MappedWriteScope[] } | { reason: SchedulingPlanWaitingReason; message: string } {
  if (paths.length === 0) {
    return {
      reason: 'missing-write-scope',
      message: 'the ticket has no **写范围：** / **Write scope:** path to map to a repository slot',
    }
  }
  const byRepo = new Map<string, string[]>()
  for (const path of paths) {
    const slash = path.indexOf('/')
    const head = slash === -1 ? path : path.slice(0, slash)
    let repo: string | undefined
    let relative = path
    if (repoSlots.includes(head)) {
      repo = head
      relative = path.slice(slash + 1)
    } else if (repoSlots.length === 1) {
      repo = repoSlots[0]
    }
    if (repo === undefined || relative === '') {
      return {
        reason: 'ambiguous-write-scope',
        message: `the write-scope path ${JSON.stringify(path)} does not name one of the Workspace repository `
          + `slots (${repoSlots.join(', ') || 'none'}); the write scope cannot be mapped cleanly`,
      }
    }
    const list = byRepo.get(repo) ?? []
    list.push(relative)
    byRepo.set(repo, list)
  }
  if (byRepo.size === 0) {
    return {
      reason: 'no-write-repository',
      message: 'the ticket write scope maps to no writable repository slot',
    }
  }
  return {
    mapped: [...byRepo.entries()].map(([repo, list]) => ({
      repo,
      paths: [...new Set(list)].sort((left, right) => left.localeCompare(right)),
    })),
  }
}

/**
 * Default `testEnvironment` text for one derived repository resource.
 *
 * Without a confirmed environment setup convention this exact string is what
 * the ticket-text derivation has always produced; deriving without setup must
 * stay byte-for-byte identical to that old value.
 */
export const DEFAULT_TASK_TEST_ENVIRONMENT = 'Run the repository\'s configured verification command (for example the package test/build '
  + 'scripts) and record the exact commands and results in the Report.'

/**
 * Build the default `testEnvironment` for one repository whose slot has a
 * confirmed environment setup convention. The convention is only a hint: it
 * says to run it in this task worktree and that a Worker may deviate when the
 * Report explains why.
 * @param setup - the confirmed `repos[slot].setup` text.
 * @returns the setup-aware default text.
 */
export function taskTestEnvironmentForSetup(setup: string): string {
  return `Environment setup convention (run it in this task worktree): ${setup}\n`
    + 'You may deviate from this setup, but explain why in the Report. '
    + DEFAULT_TASK_TEST_ENVIRONMENT
}

/**
 * Read the confirmed per-slot environment setup conventions from a Workspace's
 * `.scratch/verify-config.json`.
 *
 * This is a soft default for Task Packets only: an absent or invalid file
 * yields no conventions and never fails plan derivation or packet validation.
 * @param root - absolute Workspace root.
 * @returns repository slot -> setup text for the slots that record one.
 */
export async function readTaskPacketSetupDefaults(root: string): Promise<Record<string, string>> {
  const read = await readWorkspaceVerifyConfig(root)
  if (read.status !== 'valid') return {}
  const setups: Record<string, string> = {}
  for (const [slot, entry] of Object.entries(read.config.repos)) {
    if (entry.setup !== undefined) setups[slot] = entry.setup
  }
  return setups
}

/**
 * Derive one Task Packet plan from the ticket itself.
 *
 * Goal = title + `What to build`; acceptance = the `## 验收` / `## Acceptance`
 * / `**验收**` items; writes = the `**写范围：**` paths mapped to repository slots. The
 * mapping is deliberately strict: a missing write scope, a path that names no
 * slot in a multi-repository Workspace, or a missing acceptance section is
 * reported as `waiting` instead of guessing. Everything else (non-goals,
 * permissions, per-repository test environment) uses explicit defaults.
 * @param input - the ticket text and the Workspace's writable repository slots.
 * @returns a clean plan, or the readable reason the ticket must wait.
 */
export function deriveTaskPlanFromTicket(input: {
  feature: string
  taskId: string
  title: string
  content: string
  repoSlots: readonly string[]
  /** Optional confirmed environment setup text per repository slot (a soft default). */
  setupByRepo?: Readonly<Record<string, string>>
}): SchedulingPlanDerivation {
  const parsed = parseTicketContent(input.content)
  const title = (parsed.title ?? input.title).trim()
  const whatToBuild = (parsed.whatToBuild ?? '').trim()
  const acceptance = ticketSectionItems(input.content, ['验收', 'Acceptance'])
  if (acceptance.length === 0) {
    return {
      kind: 'waiting',
      reason: 'missing-acceptance',
      message: 'the ticket has no non-empty ## 验收 / ## Acceptance / **验收** item to use as acceptance criteria',
    }
  }
  const scope = mapWriteScope(ticketWriteScopePaths(input.content), input.repoSlots)
  if ('reason' in scope) return { kind: 'waiting', reason: scope.reason, message: scope.message }
  const nonGoals = ticketSectionItems(input.content, ['非目标', 'Non-goals', 'Non-goals:'])
  const goal = whatToBuild === '' ? title : `${title}\n\n${whatToBuild}`
  const repos = scope.mapped.map(resource => {
    const setup = input.setupByRepo !== undefined && Object.hasOwn(input.setupByRepo, resource.repo)
      ? input.setupByRepo[resource.repo]
      : undefined
    return {
      repo: resource.repo,
      writablePaths: resource.paths,
      testEnvironment: setup === undefined
        ? DEFAULT_TASK_TEST_ENVIRONMENT
        : taskTestEnvironmentForSetup(setup),
    }
  })
  const writeBoundary = repos.map(resource => `${resource.repo}: ${resource.writablePaths.join(', ')}`)
  const plan: WorkspaceRunTaskPlan = {
    task: input.taskId,
    goal,
    acceptance,
    nonGoals: nonGoals.length > 0
      ? nonGoals
      : [`Stay inside the write scope of ${input.taskId}; do not edit other tickets, acceptance criteria, or Context authority records.`],
    repos,
    permissions: {
      tools: [...WORKER_TOOLS],
      skills: [],
      readBoundary: [
        `.scratch/${input.feature}/issues`,
        `.scratch/${input.feature}/spec.md`,
        `the ${repos.map(resource => resource.repo).join(', ')} requirement worktree(s)`,
      ],
      writeBoundary,
      whenToReportOrAsk: [
        'Report or ask when a required resource, fact, or instruction is missing.',
        'Ask before widening beyond the ticket write scope or changing another ticket.',
        'Report when an acceptance criterion cannot be met.',
      ],
    },
  }
  return { kind: 'plan', plan }
}

/**
 * Read one ticket file and derive its plan.
 * @param input - Workspace root, feature, ticket view and writable repo slots.
 * @returns the derived plan or the waiting reason.
 */
export async function deriveTaskPlanFromTicketFile(input: {
  root: string
  feature: string
  task: Pick<TaskView, 'id' | 'title' | 'file'>
  repoSlots: readonly string[]
}): Promise<SchedulingPlanDerivation> {
  let content: string
  try {
    content = await readFile(join(input.root, input.task.file), 'utf8')
  } catch (error) {
    return {
      kind: 'waiting',
      reason: 'unreadable-ticket',
      message: `the ticket file ${input.task.file} could not be read: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  return deriveTaskPlanFromTicket({
    feature: input.feature,
    taskId: input.task.id,
    title: input.task.title,
    content,
    repoSlots: input.repoSlots,
    setupByRepo: await readTaskPacketSetupDefaults(input.root),
  })
}

/**
 * Derive plans for every unplanned ticket on the ready frontier.
 *
 * Pure decision: the caller supplies the ticket texts. A clean ticket yields a
 * plan to dispatch immediately; an unclean one yields a readable waiting reason
 * instead of a run stop. Planned tickets are ignored here.
 * @param input - feature, tickets and the Workspace's writable repo slots.
 * @returns the plans to dispatch and the tickets that must wait.
 */
export function absorbTicketFrontier(input: {
  feature: string
  tickets: readonly AbsorbableTicket[]
  repoSlots: readonly string[]
  /** Optional confirmed environment setup text per repository slot (a soft default). */
  setupByRepo?: Readonly<Record<string, string>>
}): { planned: AbsorbedPlan[]; waiting: AbsorbedWait[] } {
  const planned: AbsorbedPlan[] = []
  const waiting: AbsorbedWait[] = []
  for (const ticket of input.tickets) {
    if (ticket.planned) continue
    const derived = deriveTaskPlanFromTicket({
      feature: input.feature,
      taskId: ticket.id,
      title: ticket.title,
      content: ticket.content,
      repoSlots: input.repoSlots,
      ...(input.setupByRepo === undefined ? {} : { setupByRepo: input.setupByRepo }),
    })
    if (derived.kind === 'plan') {
      planned.push({ taskId: ticket.id, plan: derived.plan })
    } else {
      waiting.push({ taskId: ticket.id, reason: derived.reason, message: derived.message })
    }
  }
  return { planned, waiting }
}

/**
 * The stop state when the only unfinished tickets wait for a new plan.
 *
 * This is 33's rule, not the old `plan-required` stop: a ticket that reached the
 * ready frontier without a Task Packet plan and whose write scope cannot be
 * mapped cleanly waits for a new run, and only when **every** unfinished ticket
 * is such a wait does the run stop — with `no-progressable-work` and a message
 * naming each ticket and its mapping reason. That stop intentionally carries no
 * Task id, because absorbing one ticket must never mask the others.
 * @param input - the mapping reason per waiting ticket and every unfinished ticket.
 * @returns the stop state, or undefined while other work can still advance.
 */
export function planWaitingStop(input: {
  waiting: ReadonlyMap<string, string>
  unfinished: readonly Pick<TaskView, 'id' | 'execution'>[]
}): StopState | undefined {
  if (input.unfinished.length === 0) return undefined
  const waiting = input.unfinished.filter(task => input.waiting.has(task.id))
  if (waiting.length === 0 || waiting.length !== input.unfinished.length) return undefined
  const reasons = [...new Set(waiting.map(task => input.waiting.get(task.id) ?? 'unknown reason'))]
  return {
    reason: 'no-progressable-work',
    message: `No progressable work remains: ${waiting
      .map(task => `${task.id} (${task.execution}) waits for a new run with an explicit Task Packet plan`)
      .join('; ')}. Their ticket write scope could not be mapped cleanly: ${reasons.join('; ')}. `
      + 'Start a new run with explicit Task Packet inputs for them; the scene is preserved.',
  }
}

/* ------------------------------------------------------------------------- *
 * Waiting cadence
 * ------------------------------------------------------------------------- */

/** Timer seam so the waiting run's cadence is driven by a fake clock in tests. */
export interface SchedulingWakeClock {
  setTimeout(handler: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

/** The real Host clock; the timer never keeps the process alive by itself. */
export const systemSchedulingWakeClock: SchedulingWakeClock = {
  setTimeout(handler, ms) {
    const handle = setTimeout(handler, ms)
    handle.unref?.()
    return handle
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

/** One wake ticker: a polling promise that settles when a poll absorbs work. */
export interface SchedulingWakeTicker {
  /** Resolves once a poll reports absorbed work; rejects on a poll failure. */
  wake: Promise<'wake'>
  /** Stop polling and clear the pending timer (idempotent). */
  stop(): void
}

/**
 * Poll the derived graph on an interval while the run waits on the queue.
 *
 * The callback re-reads the graph and returns true when it absorbed something
 * (a new ticket, a changed graph). A false result simply schedules the next
 * tick; the queued verification request is never touched, so absorption can
 * never interrupt it. `stop()` is called by the caller when the queue settles
 * or a stop interrupts the wait.
 * @param input - cadence, poll callback and optional clock (tests).
 * @returns the ticker handle.
 */
export function createSchedulingWakeTicker(input: {
  intervalMs: number
  poll: () => Promise<boolean>
  clock?: SchedulingWakeClock
}): SchedulingWakeTicker {
  const clock = input.clock ?? systemSchedulingWakeClock
  const interval = Number.isFinite(input.intervalMs) && input.intervalMs > 0
    ? input.intervalMs
    : DEFAULT_SCHEDULING_WAKE_INTERVAL_MS
  let stopped = false
  let handle: unknown
  let resolveWake: (value: 'wake') => void = () => undefined
  let rejectWake: (error: unknown) => void = () => undefined
  const wake = new Promise<'wake'>((resolve, reject) => {
    resolveWake = resolve
    rejectWake = reject
  })

  const tick = async (): Promise<void> => {
    if (stopped) return
    let absorbed: boolean
    try {
      absorbed = await input.poll()
    } catch (error) {
      if (!stopped) {
        stopped = true
        rejectWake(error)
      }
      return
    }
    if (stopped) return
    if (absorbed) {
      stopped = true
      resolveWake('wake')
      return
    }
    handle = clock.setTimeout(() => {
      void tick()
    }, interval)
  }

  handle = clock.setTimeout(() => {
    void tick()
  }, interval)

  return {
    wake,
    stop() {
      if (stopped) return
      stopped = true
      if (handle !== undefined) clock.clearTimeout(handle)
    },
  }
}
