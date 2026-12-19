/**
 * Durable per-run grants for `/workspace-run`.
 *
 * A grant is issued by the bound planning Session after one real human
 * `/workspace-run` (or `/workspace-implement-spec`) invocation and is presented
 * by the run that it authorizes. It is stored in its own plugin data file using
 * the same serialized read-modify-write + temporary-file + rename convention as
 * the run state. The grant never replaces the human invocation: issuance is the
 * only place that consumes an invocation, and run start validates the grant.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'

/** How long a grant may remain unstarted. */
export const RUN_GRANT_TTL_MS = 24 * 60 * 60 * 1000

/** Lifecycle state of one run grant. */
export type RunGrantStatus = 'issued' | 'started' | 'revoked' | 'expired'

/** One issued run grant. */
export interface RunGrantRecord {
  /** Stable id the run presents at start. */
  id: string
  /** Workspace root the grant is bound to. */
  workspace: string
  /** Feature directory name the grant is bound to. */
  feature: string
  /** Planning Session that issued the grant after the human invocation. */
  authorizedBy: string
  /** Optional orchestrator Session the grant is bound to. */
  orchestrator?: string
  issuedAt: string
  expiresAt: string
  status: RunGrantStatus
  /** Human invocation event sequence consumed by this grant, when known. */
  invocationSeq?: number
  startedAt?: string
  startedBy?: string
  revokedAt?: string
  revokedReason?: string
  expiredAt?: string
}

/** Entire plugin-owned grant state file. */
export interface RunGrantState {
  version: 1
  grants: Record<string, RunGrantRecord>
}

/** Absolute path of this plugin's run grant file. */
export function runGrantStatePath(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'run-grants.json')
}

/** Stable grant failure codes shared by issuance and start validation. */
export type RunGrantFailureCode =
  | 'grant-missing'
  | 'grant-expired'
  | 'grant-mismatch'
  | 'grant-revoked'
  | 'grant-already-started'
  | 'grant-duplicate'

/** Machine-readable grant refusal. */
export interface RunGrantFailure {
  ok: false
  code: RunGrantFailureCode
  message: string
  details: Record<string, unknown>
}

function failure(
  code: RunGrantFailureCode,
  message: string,
  details: Record<string, unknown> = {},
): RunGrantFailure {
  return { ok: false, code, message, details }
}

function expiryTime(grant: RunGrantRecord): number {
  return Date.parse(grant.expiresAt)
}

/**
 * Mark every unstarted grant whose deadline has passed as expired.
 * Started grants are never affected: expiry only blocks a run before it starts.
 * @returns the grants transitioned by this sweep.
 */
export function expireRunGrants(state: RunGrantState, now: number = Date.now()): RunGrantRecord[] {
  const expired: RunGrantRecord[] = []
  const at = new Date(now).toISOString()
  for (const grant of Object.values(state.grants)) {
    if (grant.status !== 'issued') continue
    const expiresAt = expiryTime(grant)
    if (Number.isFinite(expiresAt) && expiresAt > now) continue
    grant.status = 'expired'
    grant.expiredAt = at
    expired.push(grant)
  }
  return expired
}

/**
 * Find the single active (issued or started) grant for one feature.
 * Callers should sweep expiry first when they need an exact answer.
 */
export function activeRunGrant(
  state: RunGrantState,
  workspace: string,
  feature: string,
): RunGrantRecord | undefined {
  for (const grant of Object.values(state.grants)) {
    if (grant.workspace !== workspace || grant.feature !== feature) continue
    if (grant.status === 'issued' || grant.status === 'started') return grant
  }
  return undefined
}

/** Input for issuing one grant from an already-verified human invocation. */
export interface IssueRunGrantInput {
  workspace: string
  feature: string
  authorizedBy: string
  orchestrator?: string
  invocationSeq?: number
  /** Injectable clock, used by tests and deterministic callers. */
  now?: number
}

/** Outcome of issuing a grant into a loaded state. */
export type IssueRunGrantOutcome = { ok: true; grant: RunGrantRecord } | RunGrantFailure

/**
 * Issue one grant for a feature into a loaded state.
 * Sweeps expired grants first and refuses a second active grant for the feature.
 */
export function issueRunGrant(state: RunGrantState, input: IssueRunGrantInput): IssueRunGrantOutcome {
  const now = input.now ?? Date.now()
  expireRunGrants(state, now)
  const existing = activeRunGrant(state, input.workspace, input.feature)
  if (existing !== undefined) {
    return failure(
      'grant-duplicate',
      `Feature ${JSON.stringify(input.feature)} already has an active run grant ${existing.id} `
        + `(status ${existing.status}). Only one valid grant per feature is allowed; `
        + 'finish or let it expire before issuing another after a new explicit /workspace-run invocation.',
      {
        workspace: input.workspace,
        feature: input.feature,
        grantId: existing.id,
        status: existing.status,
        expiresAt: existing.expiresAt,
      },
    )
  }
  const grant: RunGrantRecord = {
    id: randomUUID(),
    workspace: input.workspace,
    feature: input.feature,
    authorizedBy: input.authorizedBy,
    ...(input.orchestrator === undefined ? {} : { orchestrator: input.orchestrator }),
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + RUN_GRANT_TTL_MS).toISOString(),
    status: 'issued',
    ...(input.invocationSeq === undefined ? {} : { invocationSeq: input.invocationSeq }),
  }
  state.grants[grant.id] = grant
  return { ok: true, grant }
}

/** Input for validating one grant at run start. */
export interface RunGrantStartInput {
  /** Omitted means the caller supplied no grant at all. */
  grantId?: string
  workspace: string
  feature: string
  /** Calling Session; checked when the grant names an orchestrator. */
  orchestrator?: string
  /**
   * Allow a `started` grant to start again because its run is suspended in
   * `waiting-integration` or `waiting-review` and the same grant resumes the
   * same run. Callers must verify that suspended run record before setting
   * this flag; an ordinary second start (the run is terminal or still active)
   * stays refused.
   */
  allowSuspendedResume?: boolean
  now?: number
}

/** Outcome of validating a grant for a run start. */
export type RunGrantStartValidation = { ok: true; grant: RunGrantRecord } | RunGrantFailure

/**
 * Validate that a grant exists, is unexpired and unrevoked, and matches the
 * Workspace, feature and (when set) orchestrator named by the caller.
 * A started grant is not failed by expiry; it fails because one grant
 * authorizes exactly one run.
 */
export function validateRunGrantStart(
  state: RunGrantState,
  input: RunGrantStartInput,
): RunGrantStartValidation {
  const grantId = typeof input.grantId === 'string' ? input.grantId.trim() : ''
  if (grantId === '') {
    return failure(
      'grant-missing',
      'Run start requires the id of a run grant issued by the planning Session after an explicit '
        + '/workspace-run or /workspace-implement-spec invocation. If the human has just invoked it, '
        + 'call superagent_run with action "issue" for this feature to obtain a grant, then call action '
        + '"start" with its grantId. The model cannot start a run without a grant.',
      { workspace: input.workspace, feature: input.feature },
    )
  }
  const grant = state.grants[grantId]
  if (grant === undefined) {
    return failure(
      'grant-missing',
      `Run grant ${JSON.stringify(grantId)} does not exist. `
        + 'A run starts only with a grant issued after a real explicit /workspace-run or /workspace-implement-spec invocation; '
        + 'use action "issue" to obtain one.',
      { grantId, workspace: input.workspace, feature: input.feature },
    )
  }
  const now = input.now ?? Date.now()
  if (grant.status === 'expired'
    || (grant.status === 'issued' && !(expiryTime(grant) > now))) {
    return failure(
      'grant-expired',
      `Run grant ${grant.id} expired at ${grant.expiresAt} before the run started. `
        + 'A new grant requires a new explicit /workspace-run or /workspace-implement-spec invocation.',
      { grantId: grant.id, workspace: input.workspace, feature: input.feature, expiresAt: grant.expiresAt },
    )
  }
  if (grant.status === 'revoked') {
    return failure(
      'grant-revoked',
      `Run grant ${grant.id} was revoked when its run reached a terminal state. `
        + 'A new grant requires a new explicit /workspace-run or /workspace-implement-spec invocation.',
      { grantId: grant.id, workspace: input.workspace, feature: input.feature, revokedAt: grant.revokedAt },
    )
  }
  if (grant.workspace !== input.workspace) {
    return failure(
      'grant-mismatch',
      `Run grant ${grant.id} was issued for Workspace ${grant.workspace}, not ${input.workspace}.`,
      { grantId: grant.id, expectedWorkspace: grant.workspace, workspace: input.workspace },
    )
  }
  if (grant.feature !== input.feature) {
    return failure(
      'grant-mismatch',
      `Run grant ${grant.id} was issued for feature ${JSON.stringify(grant.feature)}, not ${JSON.stringify(input.feature)}.`,
      { grantId: grant.id, expectedFeature: grant.feature, feature: input.feature },
    )
  }
  if (grant.orchestrator !== undefined && grant.orchestrator !== input.orchestrator) {
    return failure(
      'grant-mismatch',
      `Run grant ${grant.id} is bound to orchestrator Session ${grant.orchestrator}, not ${String(input.orchestrator ?? 'the calling Session')}.`,
      { grantId: grant.id, expectedOrchestrator: grant.orchestrator, orchestrator: input.orchestrator },
    )
  }
  if (grant.status === 'started') {
    if (input.allowSuspendedResume === true) return { ok: true, grant }
    return failure(
      'grant-already-started',
      `Run grant ${grant.id} was already consumed by a started run; one grant authorizes exactly one run. `
        + 'A run suspended in waiting-integration or waiting-review resumes through a Host message and another start with this same grant; '
        + 'otherwise a new explicit /workspace-run invocation and a new grant are required.',
      { grantId: grant.id, workspace: input.workspace, feature: input.feature, startedAt: grant.startedAt },
    )
  }
  if (grant.status !== 'issued') {
    return failure(
      'grant-mismatch',
      `Run grant ${grant.id} is in unsupported status ${JSON.stringify(grant.status)}.`,
      { grantId: grant.id, status: grant.status },
    )
  }
  return { ok: true, grant }
}

/**
 * Revoke a grant because its run reached a terminal state.
 * @returns the revoked record, or undefined when the id is unknown.
 */
export function revokeRunGrant(
  state: RunGrantState,
  grantId: string,
  options: { at?: string; reason?: string } = {},
): RunGrantRecord | undefined {
  const grant = state.grants[grantId]
  if (grant === undefined) return undefined
  if (grant.status === 'revoked') return grant
  grant.status = 'revoked'
  grant.revokedAt = options.at ?? new Date().toISOString()
  if (options.reason !== undefined) grant.revokedReason = options.reason
  return grant
}

function emptyState(): RunGrantState {
  return { version: 1, grants: {} }
}

/**
 * Serialized, atomic read-modify-write access to the plugin's run grant file.
 */
export class RunGrantStore {
  private tail = Promise.resolve()

  /** Read the state without creating the file. */
  async read(): Promise<RunGrantState> {
    let raw
    try {
      raw = await readFile(runGrantStatePath(), 'utf8')
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return emptyState()
      }
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(raw) as Partial<RunGrantState> | null
    } catch {
      throw new Error(`superagent-workbench: run grant state at ${runGrantStatePath()} is not valid JSON`)
    }
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== 1
      || parsed.grants === null || typeof parsed.grants !== 'object') {
      throw new Error(`superagent-workbench: run grant state at ${runGrantStatePath()} has an unsupported shape`)
    }
    return {
      version: 1,
      grants: { ...parsed.grants } as Record<string, RunGrantRecord>,
    }
  }

  /**
   * Run one state mutation exclusively and persist it when the callback settles.
   * A callback that throws leaves the file unchanged.
   */
  run<T>(mutate: (state: RunGrantState) => Promise<T>): Promise<T> {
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
  private async write(state: RunGrantState) {
    const target = runGrantStatePath()
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
}
