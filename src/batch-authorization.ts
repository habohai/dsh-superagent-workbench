/**
 * Batch authorization records for the Portfolio Controller.
 *
 * One human `/workspace-dispatch` command authorizes a batch of
 * `(workspace, feature)` pairs. The Host records the batch in plugin data
 * (`batches.json`); every item carries its own state, submission time and
 * 24 hour deadline. Only unstarted (`pending`) items expire or can be revoked:
 * once the controller has opened an item (issued its own run grant and spawned
 * the orchestrator) it is `started` and is never touched by expiry or revoke.
 *
 * The record is the durable authorization the controller opens from. One human
 * invocation authorizes exactly one batch command: the consumed sequence is
 * recorded per controller Session so a replay cannot authorize a second batch.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { HarnessError } from '@deepseek-ai/dsh-llm'

/** How long an unstarted batch item stays authorized. */
export const BATCH_ITEM_TTL_MS = 24 * 60 * 60 * 1000

/** Lifecycle state of one authorized batch item. */
export type BatchItemStatus =
  | 'pending'
  | 'started'
  | 'completed'
  | 'stopped'
  | 'failed'
  | 'expired'
  | 'revoked'

/** Every batch item status, for validation and documentation. */
export const BATCH_ITEM_STATUSES: readonly BatchItemStatus[] = [
  'pending',
  'started',
  'completed',
  'stopped',
  'failed',
  'expired',
  'revoked',
]

/** One authorized `(workspace, feature)` pair inside a batch. */
export interface BatchItemRecord {
  /** Stable id of this item within its batch. */
  id: string
  /** Canonical Workspace root the authorization is bound to. */
  workspace: string
  /** Feature directory name under `.scratch/`. */
  feature: string
  status: BatchItemStatus
  /** When the human submitted this item in the authorizing command. */
  submittedAt: string
  /** Deadline after which an unstarted item expires. */
  expiresAt: string
  /** The controller's own run grant issued when the item was opened. */
  grantId?: string
  /** Orchestrator Session the grant is bound to. */
  orchestrator?: string
  /** Deterministic orchestrator Session name. */
  orchestratorName?: string
  startedAt?: string
  finishedAt?: string
  /** When the controller observed this item's overall review verdict pass. */
  reviewPassedAt?: string
  /** State the Host parsed from the Run Orchestrator's final answer. */
  reportState?: 'completed' | 'need-human' | 'waiting' | 'failed'
  /** When the Host parsed that report. */
  reportedAt?: string
  /** Short outcome line once the item is terminal. */
  result?: string
  /** Run stop reason when the run ended `stopped`. */
  stopReason?: string
  /** Human or Host reason for a revoke / failure. */
  reason?: string
  revokedAt?: string
  expiredAt?: string
}

/** One human-authorized batch of `(workspace, feature)` items. */
export interface BatchRecord {
  id: string
  createdAt: string
  updatedAt: string
  /** The Portfolio Controller Session that issued the per-item grants. */
  authorizedBy: string
  /** Human `/workspace-dispatch` invocation sequence consumed by this batch. */
  invocationSeq: number
  /** Whether the items were resolved from the human's "all ready" command. */
  allReady: boolean
  /** Set when a human revoked the batch; only pending items are affected. */
  revokedAt?: string
  /** Set once no pending or started item remains; the batch is over. */
  endedAt?: string
  items: BatchItemRecord[]
}

/** Per-controller consumed `/workspace-dispatch` invocation sequence. */
export interface BatchSessionState {
  consumedInvocationSeq: number
}

/** Entire plugin-owned batch authorization state file. */
export interface BatchAuthorizationState {
  version: 1
  batches: Record<string, BatchRecord>
  sessions: Record<string, BatchSessionState>
}

/** Absolute path of this plugin's batch authorization file. */
export function batchAuthorizationStatePath(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'batches.json')
}

/** Stable batch authorization failure codes. */
export type BatchAuthorizationErrorCode =
  | 'invalid-request'
  | 'batch-not-found'
  | 'batch-item-not-found'
  | 'batch-item-not-authorized'
  | 'batch-item-unavailable'
  | 'human-invocation-required'
  | 'human-invocation-consumed'

/** Typed batch authorization failure. */
export class BatchAuthorizationError extends HarnessError {
  /**
   * @param code - stable machine code.
   * @param message - human-readable reason.
   * @param details - optional structured facts.
   */
  constructor(
    override readonly code: BatchAuthorizationErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(`${message} [${code}]`, code)
    this.name = 'BatchAuthorizationError'
  }
}

/** Input for creating one batch record. */
export interface CreateBatchInput {
  authorizedBy: string
  invocationSeq: number
  allReady?: boolean
  items: readonly { workspace: string; feature: string }[]
  now?: number
}

/**
 * Build a pending batch record: every item gets its own state, submission
 * time and a 24 hour deadline from the same authorizing command.
 * @param input - authorizing controller, invocation and the resolved items.
 * @returns the new batch record (not yet stored).
 */
export function createBatchRecord(input: CreateBatchInput): BatchRecord {
  const now = input.now ?? Date.now()
  const at = new Date(now).toISOString()
  const expiresAt = new Date(now + BATCH_ITEM_TTL_MS).toISOString()
  return {
    id: randomUUID(),
    createdAt: at,
    updatedAt: at,
    authorizedBy: input.authorizedBy,
    invocationSeq: input.invocationSeq,
    allReady: input.allReady === true,
    items: input.items.map(item => ({
      id: randomUUID(),
      workspace: item.workspace,
      feature: item.feature,
      status: 'pending' as const,
      submittedAt: at,
      expiresAt,
    })),
  }
}

/** Find one item in a batch by its exact `(workspace, feature)` pair. */
export function findBatchItem(
  batch: BatchRecord,
  workspace: string,
  feature: string,
): BatchItemRecord | undefined {
  return batch.items.find(item => item.workspace === workspace && item.feature === feature)
}

/**
 * Mark every unstarted item whose deadline has passed as expired.
 * Started and terminal items are never affected: expiry only blocks an item
 * before the controller opens it.
 * @returns the items transitioned by this sweep.
 */
export function sweepExpiredBatchItems(
  state: BatchAuthorizationState,
  now: number = Date.now(),
): BatchItemRecord[] {
  const expired: BatchItemRecord[] = []
  const at = new Date(now).toISOString()
  for (const batch of Object.values(state.batches)) {
    let changed = false
    for (const item of batch.items) {
      if (item.status !== 'pending') continue
      const expiresAt = Date.parse(item.expiresAt)
      if (Number.isFinite(expiresAt) && expiresAt > now) continue
      item.status = 'expired'
      item.expiredAt = at
      item.finishedAt = at
      item.result = 'expired'
      changed = true
      expired.push(item)
    }
    if (changed) batch.updatedAt = at
  }
  return expired
}

/**
 * Revoke every unstarted item of one batch. Items already opened by the
 * controller (or already terminal) are left untouched, so a running run
 * continues to completion.
 * @returns the items transitioned by this revoke.
 */
export function revokeUnstartedBatchItems(
  batch: BatchRecord,
  options: { at?: string; reason?: string } = {},
): BatchItemRecord[] {
  const at = options.at ?? new Date().toISOString()
  const reason = options.reason ?? 'revoked by the human'
  const revoked: BatchItemRecord[] = []
  for (const item of batch.items) {
    if (item.status !== 'pending') continue
    item.status = 'revoked'
    item.revokedAt = at
    item.finishedAt = at
    item.result = 'revoked'
    item.reason = reason
    revoked.push(item)
  }
  batch.revokedAt = at
  batch.updatedAt = at
  return revoked
}

/**
 * Mark every batch that has no pending or started item as ended. The marker
 * is derived from the item states and written once; a repeated call is a
 * no-op, so duplicate settle / advance calls never move `endedAt`.
 * @param state - batch authorization state to update in place.
 * @param now - clock used for the new marker.
 * @returns the batches that became ended in this call.
 */
export function endFinishedBatches(
  state: BatchAuthorizationState,
  now: number = Date.now(),
): BatchRecord[] {
  const at = new Date(now).toISOString()
  const ended: BatchRecord[] = []
  for (const batch of Object.values(state.batches)) {
    if (batch.endedAt !== undefined) continue
    if (batch.items.some(item => item.status === 'pending' || item.status === 'started')) continue
    batch.endedAt = at
    batch.updatedAt = at
    ended.push(batch)
  }
  return ended
}

function emptyState(): BatchAuthorizationState {
  return { version: 1, batches: {}, sessions: {} }
}

/**
 * Serialized, atomic read-modify-write access to the plugin's batch file.
 */
export class BatchStore {
  private tail = Promise.resolve()

  /** Read the state without creating the file. */
  async read(): Promise<BatchAuthorizationState> {
    let raw
    try {
      raw = await readFile(batchAuthorizationStatePath(), 'utf8')
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return emptyState()
      }
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(raw) as Partial<BatchAuthorizationState> | null
    } catch {
      throw new Error(`superagent-workbench: batch state at ${batchAuthorizationStatePath()} is not valid JSON`)
    }
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== 1
      || parsed.batches === null || typeof parsed.batches !== 'object' || Array.isArray(parsed.batches)
      || (parsed.sessions !== undefined
        && (parsed.sessions === null || typeof parsed.sessions !== 'object' || Array.isArray(parsed.sessions)))) {
      throw new Error(`superagent-workbench: batch state at ${batchAuthorizationStatePath()} has an unsupported shape`)
    }
    return {
      version: 1,
      batches: { ...parsed.batches } as Record<string, BatchRecord>,
      sessions: { ...(parsed.sessions ?? {}) } as Record<string, BatchSessionState>,
    }
  }

  /**
   * Run one state mutation exclusively and persist it when the callback
   * settles. A callback that throws leaves the file unchanged.
   */
  run<T>(mutate: (state: BatchAuthorizationState) => Promise<T>): Promise<T> {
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

  /** Write the state atomically. */
  private async write(state: BatchAuthorizationState): Promise<void> {
    const target = batchAuthorizationStatePath()
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
}
