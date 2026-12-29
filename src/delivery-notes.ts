/**
 * Durable delivery summary written by the Domain Lead (human-friendly-notifications/04).
 *
 * A delivery completion message must read like a person wrote it: one
 * human-readable title and one sentence saying what was delivered. The Host
 * never writes, summarizes or polishes that text; only the bound Domain Lead
 * can persist it through the `superagent_workspace` `set-delivery-summary`
 * action, and the delivery notification renders exactly those two values plus
 * two fixed lines (the overall result and that no action is needed).
 *
 * The record is stored in its own plugin data file (`delivery-summaries.json`)
 * with the same `version: 1` shape and serialized read-modify-write +
 * temporary-file-rename convention as `human-decisions.json`. It is keyed by
 * `(workspace, feature)`, so updating the text before the message goes out
 * replaces the pending message's content and a later update never re-sends an
 * already delivered result.
 *
 * Missing record means "no delivery text yet". That is deliberate: detection
 * emits no `run.completed` event at all, so the Host cannot fall back to an
 * internal directory name, a ticket id or an automatic summary.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'

/** Shape version of `delivery-summaries.json`. */
export const DELIVERY_SUMMARY_STATE_VERSION = 1

/** Longest accepted human-readable delivery title. */
export const DELIVERY_SUMMARY_TITLE_LIMIT = 120

/** Longest accepted one-sentence delivery summary. */
export const DELIVERY_SUMMARY_TEXT_LIMIT = 600

/** One persisted delivery summary. */
export interface DeliverySummary {
  /** Absolute Workspace root the feature belongs to. */
  workspace: string
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** Human-readable heading of the delivery message. */
  title: string
  /** One sentence saying what was delivered. */
  summary: string
  /** Domain Lead Session id that wrote the record. */
  by: string
  /** ISO time the record was created. */
  createdAt: string
  /** ISO time of the last change. */
  updatedAt: string
}

/** The complete plugin data file. */
export interface DeliverySummaryState {
  version: typeof DELIVERY_SUMMARY_STATE_VERSION
  /** Records keyed by `(workspace, feature)`. */
  summaries: Record<string, DeliverySummary>
}

/** Stable machine codes for delivery-summary refusals. */
export type DeliverySummaryErrorCode = 'invalid-request' | 'state-invalid'

/** A readable delivery-summary refusal. */
export class DeliverySummaryError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable reason.
   * @param details - optional structured facts.
   */
  constructor(
    readonly code: DeliverySummaryErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'DeliverySummaryError'
  }
}

/** Absolute path of this plugin's delivery-summary file. */
export function deliverySummaryStatePath(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'delivery-summaries.json')
}

/** A fresh file with no summaries. */
export function emptyDeliverySummaryState(): DeliverySummaryState {
  return { version: DELIVERY_SUMMARY_STATE_VERSION, summaries: {} }
}

/** Identity of one delivery summary. */
export interface DeliverySummaryKey {
  workspace: string
  feature: string
}

/** Stable key of one record inside the file. */
export function deliverySummaryKey(key: DeliverySummaryKey): string {
  return `${requireSingleLine(key.workspace, 'workspace', 4096)}\u0000${requireSingleLine(key.feature, 'feature', 200)}`
}

/** Find one record by `(workspace, feature)`. */
export function findDeliverySummary(
  state: DeliverySummaryState,
  key: DeliverySummaryKey,
): DeliverySummary | undefined {
  return state.summaries[deliverySummaryKey(key)]
}

/** What one upsert wrote. */
export interface DeliverySummaryWriteInput extends DeliverySummaryKey {
  title: string
  summary: string
  /** Writer (the bound Domain Lead Session). */
  by: string
  /** Injectable timestamp for tests. */
  at?: string
}

/** Result of one upsert. */
export interface DeliverySummaryWriteResult {
  summary: DeliverySummary
  /** True when no record existed before. */
  created: boolean
  /** True when the title or summary text changed. */
  changed: boolean
}

/**
 * Write or update the delivery title + summary of one feature.
 *
 * Both values must be single-line human text: a delivery notification is three
 * lines on a phone, so a newline would break the layout and a blank value
 * would produce a message with nothing to say. The previous text is replaced
 * in place; the record keeps its identity (`workspace`, `feature`) so the
 * observer reads the latest text on the next observation.
 * @param state - loaded file, mutated in place.
 * @param input - the text, writer and optional clock.
 * @returns the stored record and what changed.
 */
export function upsertDeliverySummary(
  state: DeliverySummaryState,
  input: DeliverySummaryWriteInput,
): DeliverySummaryWriteResult {
  const workspace = requireSingleLine(input.workspace, 'workspace', 4096)
  const feature = requireSingleLine(input.feature, 'feature', 200)
  const title = requireSingleLine(input.title, 'title', DELIVERY_SUMMARY_TITLE_LIMIT)
  const summary = requireSingleLine(input.summary, 'summary', DELIVERY_SUMMARY_TEXT_LIMIT)
  const by = requireSingleLine(input.by, 'by', 200)
  const at = input.at === undefined ? new Date().toISOString() : requireSingleLine(input.at, 'at', 100)
  const key = deliverySummaryKey({ workspace, feature })
  const existing = state.summaries[key]
  if (existing === undefined) {
    const record: DeliverySummary = {
      workspace,
      feature,
      title,
      summary,
      by,
      createdAt: at,
      updatedAt: at,
    }
    state.summaries[key] = record
    return { summary: record, created: true, changed: true }
  }
  const changed = existing.title !== title || existing.summary !== summary
  const record: DeliverySummary = {
    ...existing,
    title,
    summary,
    by,
    updatedAt: changed ? at : existing.updatedAt,
  }
  state.summaries[key] = record
  return { summary: record, created: false, changed }
}

/**
 * Serialized, atomic read-modify-write access to `delivery-summaries.json`.
 *
 * The write queue is shared by every store instance of the same file in this
 * process. The file path is injectable so unit tests can use a temporary file.
 */
export class DeliverySummaryStore {
  /**
   * @param file - absolute file path; defaults to the plugin data file.
   */
  constructor(private readonly file: string = deliverySummaryStatePath()) {}

  /** Absolute path this store reads and writes. */
  path(): string {
    return this.file
  }

  /**
   * Read the file without creating it. A missing file is the normal
   * "no delivery text yet" state; a malformed file is a readable error.
   * @returns a fresh copy of the file.
   */
  async read(): Promise<DeliverySummaryState> {
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if (isEnoent(error)) return emptyDeliverySummaryState()
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      throw stateInvalid(this.file, 'the root is not valid JSON')
    }
    return parseState(parsed, this.file)
  }

  /**
   * Run one mutation exclusively and persist it when the callback settles.
   * A callback that throws leaves the file unchanged.
   * @param mutate - callback that mutates the freshly loaded file.
   * @returns the callback's result.
   */
  run<T>(mutate: (state: DeliverySummaryState) => Promise<T> | T): Promise<T> {
    const task = async (): Promise<T> => {
      const state = await this.read()
      const result = await mutate(state)
      await this.write(state)
      return result
    }
    const previous = writeQueues.get(this.file) ?? Promise.resolve()
    const next = previous.then(task, task)
    writeQueues.set(this.file, next.then(() => undefined, () => undefined))
    return next
  }

  /**
   * Write the Domain Lead's delivery title + summary.
   * @param input - the text, writer and optional clock.
   * @returns the stored record and what changed.
   */
  async upsert(input: DeliverySummaryWriteInput): Promise<DeliverySummaryWriteResult> {
    return await this.run((state) => upsertDeliverySummary(state, input))
  }

  /** One record, or undefined when no delivery text was ever written. */
  async get(key: DeliverySummaryKey): Promise<DeliverySummary | undefined> {
    return findDeliverySummary(await this.read(), key)
  }

  /** Write the file atomically through a temporary file and a rename. */
  private async write(state: DeliverySummaryState): Promise<void> {
    const target = this.file
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
}

/** Per-file write queue shared by every store instance in this process. */
const writeQueues = new Map<string, Promise<unknown>>()

function parseState(parsed: unknown, file: string): DeliverySummaryState {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw stateInvalid(file, 'the root must be an object')
  }
  const record = parsed as Record<string, unknown>
  if (record.version !== DELIVERY_SUMMARY_STATE_VERSION) {
    throw stateInvalid(file, `unsupported version ${JSON.stringify(record.version)}`)
  }
  const rawSummaries = record.summaries
  if (rawSummaries === null || typeof rawSummaries !== 'object' || Array.isArray(rawSummaries)) {
    throw stateInvalid(file, 'summaries must be an object keyed by workspace and feature')
  }
  const summaries: Record<string, DeliverySummary> = {}
  for (const [key, entry] of Object.entries(rawSummaries)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw stateInvalid(file, `summaries[${JSON.stringify(key)}] must be an object`)
    }
    const raw = entry as Record<string, unknown>
    const workspace = requireSingleLine(raw.workspace, `summaries[${JSON.stringify(key)}].workspace`, 4096)
    const feature = requireSingleLine(raw.feature, `summaries[${JSON.stringify(key)}].feature`, 200)
    const title = requireSingleLine(raw.title, `summaries[${JSON.stringify(key)}].title`, DELIVERY_SUMMARY_TITLE_LIMIT)
    const summary = requireSingleLine(raw.summary, `summaries[${JSON.stringify(key)}].summary`, DELIVERY_SUMMARY_TEXT_LIMIT)
    const by = requireSingleLine(raw.by, `summaries[${JSON.stringify(key)}].by`, 200)
    const createdAt = requireSingleLine(raw.createdAt, `summaries[${JSON.stringify(key)}].createdAt`, 100)
    const updatedAt = requireSingleLine(raw.updatedAt, `summaries[${JSON.stringify(key)}].updatedAt`, 100)
    summaries[deliverySummaryKey({ workspace, feature })] = {
      workspace,
      feature,
      title,
      summary,
      by,
      createdAt,
      updatedAt,
    }
  }
  return { version: DELIVERY_SUMMARY_STATE_VERSION, summaries }
}

function requireSingleLine(value: unknown, label: string, limit: number): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') {
    throw new DeliverySummaryError('invalid-request', `The delivery-summary ${label} must be non-empty text.`)
  }
  if (text.length > limit) {
    throw new DeliverySummaryError(
      'invalid-request',
      `The delivery-summary ${label} is ${text.length} characters; the limit is ${limit}. Keep it short.`,
    )
  }
  if (/[\r\n]/u.test(text)) {
    throw new DeliverySummaryError(
      'invalid-request',
      `The delivery-summary ${label} must be a single line; a line break would break the three-line message.`,
    )
  }
  return text
}

function stateInvalid(file: string, detail: string): DeliverySummaryError {
  return new DeliverySummaryError(
    'state-invalid',
    `superagent-workbench: the delivery-summary file at ${file} is invalid: ${detail}.`,
    { path: file },
  )
}

function isEnoent(error: unknown): boolean {
  return error !== null && typeof error === 'object'
    && (error as { code?: unknown }).code === 'ENOENT'
}
