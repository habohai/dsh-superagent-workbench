/**
 * Workspace retro ledger and its due read model.
 *
 * The ledger is the one durable record of the human-only `/workspace-retro`
 * flow: the `lastRetroAt` cursor (when the last retro finished) plus every
 * candidate improvement ever proposed, with its fingerprint, evidence,
 * landing and cost, its decision (`accepted` / `rejected` / `open`), the
 * decision reason and the timestamp. It lives at
 * `~/.dsh/data/dsh-superagent-workbench/retro.json` and is the only new file
 * this read model adds.
 *
 * The *read model* is everything the existing read-only status entries expose
 * (`retro: { lastRetroAt, doneSince, hint? }`): the cursor, how many features
 * turned `done` after it (all done features when there is no cursor yet), and
 * the one localized hint sentence, present only when something is due. The
 * same `retroDueHint` wording is reused by every surface; no message, timer or
 * `need_you` row is created here.
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import type { HostLanguage } from './host-language.js'

/** The three allowed candidate decision states, in their fixed order. */
export const RETRO_CANDIDATE_STATUSES = ['accepted', 'rejected', 'open'] as const

/** One candidate decision state. */
export type RetroCandidateStatus = (typeof RETRO_CANDIDATE_STATUSES)[number]

/**
 * One improvement candidate as the ledger stores it.
 *
 * `fingerprint` is `landing + topic`: the dedupe key the retro flow compares
 * across runs. `evidence`, `landing` and `cost` are the three things every
 * candidate must carry before it is written (no landing, no candidate).
 */
export interface RetroCandidate {
  /** Stable candidate id, unique inside the ledger. */
  id: string
  /** Dedupe fingerprint: the landing plus the topic. */
  fingerprint: string
  /** Evidence (ticket numbers / counts across features). */
  evidence: string
  /** Landing (which AGENTS.md section / skill / ticket template / check). */
  landing: string
  /** Cost of the change. */
  cost: string
  status: RetroCandidateStatus
  /** Why the candidate was accepted / rejected, when recorded. */
  reason?: string
  /** ISO timestamp of the last candidate decision. */
  time: string
  /**
   * Concrete instances that raised the candidate: a feature name, or a
   * `feature/ticket` reference such as `alpha/01`. Dedupe compares this set:
   * a decided fingerprint is re-raised only when an instance outside the
   * already-seen set appears. Optional so a ledger written before structured
   * instances stays valid.
   */
  instances?: string[]
  /** The previous candidate this one re-raises after a new instance. */
  reRaisedFrom?: string
}

/** The decision snapshot a re-raised candidate carries from its predecessor. */
export interface RetroPreviousDecision {
  /** Candidate id the decision belongs to. */
  id: string
  status: RetroCandidateStatus
  /** Why the previous candidate was accepted / rejected, when recorded. */
  reason?: string
  /** ISO timestamp of that decision. */
  time: string
}

/** The dedupe verdict when a candidate is offered again. */
export type RetroDedupeOutcome = 'new' | 'open' | 'duplicate' | 're-raise'

/** Pure dedupe verdict for one candidate offer against the current ledger. */
export interface RetroDedupePlan {
  outcome: RetroDedupeOutcome
  /**
   * The still-open candidate to update, or the decided candidate this offer
   * duplicates / re-raises.
   */
  previous?: RetroCandidate
  /** Input instances never seen on a decided candidate with this fingerprint. */
  newInstances: string[]
}

/** Entire plugin-owned retro ledger file. */
export interface RetroLedger {
  version: 1
  /** ISO timestamp of the last finished retro; absent before the first one. */
  lastRetroAt?: string
  candidates: RetroCandidate[]
}

/**
 * The Workspace-level retro read model exposed by the status reads.
 *
 * Additive and optional on the Workspace projection so an older Host response
 * stays valid; this Host always fills it.
 */
export interface WorkspaceRetroRead {
  /** The ledger cursor; `null` when no retro has finished yet. */
  lastRetroAt: string | null
  /**
   * How many features' stage turned `done` after `lastRetroAt`.
   * Without a cursor, every feature whose stage is `done` counts.
   */
  doneSince: number
  /** The localized next-step hint; present exactly when `doneSince > 0`. */
  hint?: string
}

/**
 * The one fact the due count needs per feature: whether its current stage is
 * `done`, and when that stage was reached (the current pass review's
 * `recordedAt`). Derived from existing records; nothing is persisted.
 */
export interface RetroDoneFeatureFact {
  feature: string
  /** The derived feature stage; only `done` counts. */
  stage: string
  /** ISO timestamp the current `done` stage was reached, when known. */
  doneAt?: string
}

/** Typed invalid-ledger failure; the ledger file is never rewritten on it. */
export class RetroLedgerError extends Error {
  constructor(readonly code: 'invalid-ledger', message: string) {
    super(message)
    this.name = 'RetroLedgerError'
  }
}

/**
 * Absolute path of the plugin's retro ledger file.
 * @returns `~/.dsh/data/dsh-superagent-workbench/retro.json`.
 */
export function retroLedgerPath(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'retro.json')
}

/**
 * The value a missing ledger file reads as: no cursor and no candidates.
 * @returns a fresh default ledger.
 */
export function defaultRetroLedger(): RetroLedger {
  return { version: 1, candidates: [] }
}

function optionalInstances(value: unknown, field: string): string[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.length === 0) {
    throw new RetroLedgerError('invalid-ledger', `${field} must be a non-empty array of strings when present.`)
  }
  const seen = new Set<string>()
  const instances: string[] = []
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new RetroLedgerError(
        'invalid-ledger',
        `${field}[${index}] must be a non-empty string.`,
      )
    }
    const trimmed = item.trim()
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    instances.push(trimmed)
  }
  return instances
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function requiredText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RetroLedgerError('invalid-ledger', `${field} must be a non-empty string.`)
  }
  return value
}

function requiredTimestamp(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RetroLedgerError('invalid-ledger', `${field} must be a non-empty ISO timestamp string.`)
  }
  if (!Number.isFinite(Date.parse(value))) {
    throw new RetroLedgerError(
      'invalid-ledger',
      `${field} must be a valid ISO timestamp; received ${JSON.stringify(value)}.`,
    )
  }
  return value
}

/**
 * Validate and normalize one ledger value.
 *
 * Invalid input is rejected (not silently repaired): an unknown version, a
 * non-array candidate list, a candidate missing one of the required fields, a
 * duplicate id, an unknown status or an unparseable timestamp all throw a
 * `RetroLedgerError`. A missing `candidates` list reads as empty; an absent
 * or `null` `lastRetroAt` reads as "no retro yet".
 * @param value - the parsed JSON value, or any candidate state.
 * @returns a fresh normalized ledger.
 */
export function normalizeRetroLedger(value: unknown): RetroLedger {
  if (!isRecord(value)) {
    throw new RetroLedgerError('invalid-ledger', 'The retro ledger must be a JSON object.')
  }
  if (value.version !== 1) {
    throw new RetroLedgerError(
      'invalid-ledger',
      `The retro ledger must have version 1; received ${JSON.stringify(value.version)}.`,
    )
  }
  const lastRetroAt = value.lastRetroAt === undefined || value.lastRetroAt === null
    ? undefined
    : requiredTimestamp(value.lastRetroAt, 'lastRetroAt')
  const rawCandidates = value.candidates === undefined || value.candidates === null
    ? []
    : value.candidates
  if (!Array.isArray(rawCandidates)) {
    throw new RetroLedgerError('invalid-ledger', 'candidates must be an array.')
  }
  const ids = new Set<string>()
  const candidates: RetroCandidate[] = rawCandidates.map((entry, index) => {
    const prefix = `candidates[${index}]`
    if (!isRecord(entry)) {
      throw new RetroLedgerError('invalid-ledger', `${prefix} must be an object.`)
    }
    const id = requiredText(entry.id, `${prefix}.id`)
    if (ids.has(id)) {
      throw new RetroLedgerError('invalid-ledger', `${prefix}.id ${JSON.stringify(id)} is duplicated.`)
    }
    ids.add(id)
    const status = entry.status
    if (typeof status !== 'string'
      || !(RETRO_CANDIDATE_STATUSES as readonly string[]).includes(status)) {
      throw new RetroLedgerError(
        'invalid-ledger',
        `${prefix}.status must be one of ${RETRO_CANDIDATE_STATUSES.join(', ')}; received ${JSON.stringify(status)}.`,
      )
    }
    const reason = entry.reason === undefined || entry.reason === null
      ? undefined
      : requiredText(entry.reason, `${prefix}.reason`)
    const instances = optionalInstances(entry.instances, `${prefix}.instances`)
    const reRaisedFrom = entry.reRaisedFrom === undefined || entry.reRaisedFrom === null
      ? undefined
      : requiredText(entry.reRaisedFrom, `${prefix}.reRaisedFrom`)
    return {
      id,
      fingerprint: requiredText(entry.fingerprint, `${prefix}.fingerprint`),
      evidence: requiredText(entry.evidence, `${prefix}.evidence`),
      landing: requiredText(entry.landing, `${prefix}.landing`),
      cost: requiredText(entry.cost, `${prefix}.cost`),
      status: status as RetroCandidateStatus,
      ...(reason === undefined ? {} : { reason }),
      time: requiredTimestamp(entry.time, `${prefix}.time`),
      ...(instances === undefined ? {} : { instances }),
      ...(reRaisedFrom === undefined ? {} : { reRaisedFrom }),
    }
  })
  return {
    version: 1,
    ...(lastRetroAt === undefined ? {} : { lastRetroAt }),
    candidates,
  }
}

function isEnoent(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
}

/**
 * Serialized, atomic read-modify-write access to the retro ledger.
 *
 * A missing file reads as the default ledger and never creates it. Mutations
 * validate the resulting ledger before an atomic rename, so a callback that
 * throws (or leaves an invalid state) leaves the file byte-identical.
 */
export class RetroLedgerStore {
  private tail = Promise.resolve()

  /** Read the ledger without creating the file. */
  async read(): Promise<RetroLedger> {
    const path = retroLedgerPath()
    let raw: string
    try {
      raw = await readFile(path, 'utf8')
    } catch (error) {
      if (isEnoent(error)) return defaultRetroLedger()
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new RetroLedgerError(
        'invalid-ledger',
        `superagent-workbench: retro ledger at ${path} is not valid JSON`,
      )
    }
    return normalizeRetroLedger(parsed)
  }

  /**
   * Run one ledger mutation exclusively and persist it atomically.
   * @param mutate - receives the loaded ledger; may be async or synchronous.
   * @returns the callback's result.
   */
  run<T>(mutate: (state: RetroLedger) => T | Promise<T>): Promise<T> {
    const task = async (): Promise<T> => {
      const state = await this.read()
      const result = await mutate(state)
      await this.write(normalizeRetroLedger(state))
      return result
    }
    const next = this.tail.then(task, task)
    this.tail = next.then(() => undefined, () => undefined)
    return next
  }

  /** Write the ledger atomically (same-directory temporary file + rename). */
  private async write(state: RetroLedger): Promise<void> {
    const target = retroLedgerPath()
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    try {
      await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
      await rename(temporary, target)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined)
      throw error
    }
  }
}

/**
 * Read the retro ledger with the shared store (convenience for a one-shot
 * read; a writer that must serialize read-modify-write keeps one store).
 * @returns the ledger, or the default when the file is missing.
 */
export async function readRetroLedger(): Promise<RetroLedger> {
  return await new RetroLedgerStore().read()
}

/**
 * The decision summary of one candidate, as returned with a re-raise.
 * @param candidate - the recorded candidate.
 * @returns its id, status, optional reason and time.
 */
export function retroDecisionOf(candidate: RetroCandidate): RetroPreviousDecision {
  return {
    id: candidate.id,
    status: candidate.status,
    ...(candidate.reason === undefined ? {} : { reason: candidate.reason }),
    time: candidate.time,
  }
}

/**
 * Decide what a candidate offer means against the ledger.
 *
 * Pure: it reads no file and changes nothing. The rules are the retro dedupe
 * contract. A still-open candidate with the same fingerprint is updated rather
 * than duplicated; otherwise a decided fingerprint is a duplicate when the
 * offered instances add nothing, and is re-raised as soon as one instance was
 * never seen on a decided candidate with that fingerprint. Without structured
 * instances a decided fingerprint is always a duplicate.
 * @param candidates - every candidate currently in the ledger.
 * @param input - the offered fingerprint and its concrete instances.
 * @returns the outcome plus the previous candidate and the new instances.
 */
export function planRetroCandidate(
  candidates: readonly RetroCandidate[],
  input: { fingerprint: string; instances?: readonly string[] },
): RetroDedupePlan {
  const same = candidates.filter(candidate => candidate.fingerprint === input.fingerprint)
  const offered = input.instances ?? []
  const open = same.find(candidate => candidate.status === 'open')
  const decided = same
    .filter(candidate => candidate.status !== 'open')
    .sort((left, right) => Date.parse(left.time) - Date.parse(right.time))
  const known = new Set<string>(decided.flatMap(candidate => candidate.instances ?? []))
  const newInstances = offered.filter(instance => !known.has(instance))
  if (open !== undefined) {
    return { outcome: 'open', previous: open, newInstances }
  }
  const previous = decided.at(-1)
  if (previous === undefined) {
    return { outcome: 'new', newInstances }
  }
  if (newInstances.length === 0) {
    return { outcome: 'duplicate', previous, newInstances }
  }
  return { outcome: 're-raise', previous, newInstances }
}

/**
 * The one localized hint sentence, shared by every read surface.
 * @param count - how many features are due; non-positive yields no hint.
 * @param language - the Host language (`zh` or `en`).
 * @returns the sentence, or `undefined` when the count is zero.
 */
export function retroDueHint(count: number, language: HostLanguage): string | undefined {
  if (!Number.isInteger(count) || count <= 0) return undefined
  if (language === 'zh') {
    return `自上次 retro 后 ${count} 个 feature done，可 /workspace-retro`
  }
  const plural = count === 1 ? 'feature' : 'features'
  return `Since the last retro, ${count} ${plural} became done; you can run /workspace-retro.`
}

/**
 * Build the Workspace retro read model from the ledger cursor and one fact
 * per feature. Pure: the caller supplies the already-derived stages and the
 * `doneAt` recorded timestamps; nothing is read or written here.
 *
 * A feature is due when its current stage is `done` and its `doneAt` is
 * strictly after `lastRetroAt`. With no cursor every `done` feature is due.
 * @param input - the cursor, the feature facts and the Host language.
 * @returns `{ lastRetroAt, doneSince, hint? }`.
 */
export function retroReadModel(input: {
  lastRetroAt: string | null
  features: readonly RetroDoneFeatureFact[]
  language: HostLanguage
}): WorkspaceRetroRead {
  const cutoff = input.lastRetroAt === null ? undefined : Date.parse(input.lastRetroAt)
  const due = input.features.filter(feature => {
    if (feature.stage !== 'done') return false
    if (cutoff === undefined) return true
    if (!Number.isFinite(cutoff) || feature.doneAt === undefined) return false
    return Date.parse(feature.doneAt) > cutoff
  })
  const hint = retroDueHint(due.length, input.language)
  return {
    lastRetroAt: input.lastRetroAt,
    doneSince: due.length,
    ...(hint === undefined ? {} : { hint }),
  }
}
