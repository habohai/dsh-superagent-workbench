/**
 * Durable "human decision request" model (human-friendly-notifications/02).
 *
 * A Worker reporting `needs-decision` is the Domain Lead's cue to answer the
 * question itself; it is not a human notification. Only when the Domain Lead
 * cannot decide does it escalate through `superagent_task`'s
 * `request_human_decision` action and write this record: one human-readable
 * title plus exactly four lines
 *
 * 1. what you need to decide,
 * 2. why this needs you now,
 * 3. my recommendation,
 * 4. how you can reply,
 *
 * a source reference back to the `needs-decision` ticket, and detail data for a
 * later "see details" view. The notification is rendered from this record
 * alone: the ticket id, the Worker, UUIDs, stack traces and tool names are
 * never part of the message. Writing or updating the record never changes the
 * ticket's `**Execution:**` state; only the Domain Lead can escalate, and only
 * for a ticket that is already `needs-decision`.
 *
 * human-friendly-notifications/05 adds exactly one more source to the same
 * ledger: the derived `authorization` need-you row of a feature that needs a
 * run but has no effective authorization. The system writes that record from
 * the authorization scope (see {@link upsertAuthorizationDecision}); its four
 * lines never name the feature directory, a ticket, a Worker, a UUID, a stack
 * trace or a tool, and writing it grants nothing. The authorization state
 * machine, the batch rows and the run grants are untouched.
 *
 * Storage is its own plugin data file (`human-decisions.json`) with the same
 * `version: 1` shape and serialized read-modify-write + temporary-file-rename
 * convention as `notifications.json`. The id is derived from
 * `(workspace, feature, task)`, so an update keeps the id and bumps `version`;
 * the notification dedupe keys on `id@version`, so re-observing one record is
 * sent once and a real text update is sent once more.
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import type { HostLanguage } from './host-language.js'

/** Shape version of `human-decisions.json`. */
export const HUMAN_DECISION_STATE_VERSION = 1

/** Longest human-readable title accepted for one request. */
export const HUMAN_DECISION_TITLE_LIMIT = 120

/** Longest single line accepted for each of the four body lines. */
export const HUMAN_DECISION_LINE_LIMIT = 600

/**
 * The Domain Lead's escalation of a `needs-decision` Task ticket: the source
 * human-friendly-notifications/02 delivers.
 */
export const HUMAN_DECISION_SOURCE_KIND = 'needs-decision' as const

/**
 * The second source human-friendly-notifications/05 delivers: the derived
 * `authorization` need-you row (owner=human) of a feature that needs a run but
 * has no effective authorization. The system writes its title and four lines
 * from the authorization scope; no Task ticket, grant or batch row changes.
 */
export const AUTHORIZATION_DECISION_SOURCE_KIND = 'authorization' as const

/** Every source a human decision request may come from. */
export const HUMAN_DECISION_SOURCE_KINDS = [
  HUMAN_DECISION_SOURCE_KIND,
  AUTHORIZATION_DECISION_SOURCE_KIND,
] as const

/** Where a human decision request came from. */
export type HumanDecisionSourceKind = (typeof HUMAN_DECISION_SOURCE_KINDS)[number]

/**
 * Synthetic task id of the system-written authorization request.
 *
 * It mirrors the `authorization` row number of `need_you`
 * (`authorization:<feature>`): a request always needs a task id, and the
 * authorization decision is not about a single ticket.
 */
export const AUTHORIZATION_DECISION_TASK = 'authorization'

/** Where a human decision request came from. */
export interface HumanDecisionSource {
  /** The escalation source. */
  kind: HumanDecisionSourceKind
  /** Feature-qualified Task ticket id (`<feature>/<NN>`), or {@link AUTHORIZATION_DECISION_TASK}. */
  task: string
  /** Ticket title at escalation time, for the later detail view. */
  title?: string
}

/**
 * Detail data captured when the Domain Lead escalated.
 *
 * Nothing here is rendered in the notification body; it exists so a later
 * "see details" entry can explain the ticket without re-reading it. It
 * deliberately carries no Worker id, session id or stack trace.
 */
export interface HumanDecisionDetails {
  /** Execution state at escalation time; always `needs-decision`. */
  execution: string
  /** Number of the ticket's latest execution entry at escalation time. */
  lastExecution?: number
  /** Status of that entry. */
  lastExecutionStatus?: string
  /** One-sentence summary of that entry. */
  summary?: string
  /** Continuation guidance of that entry. */
  continuation?: string
  /** Unresolved items of that entry. */
  unresolved?: readonly string[]
  /** Structured human needs of that entry (`answer` / `review` / `blocked`). */
  needs?: readonly string[]
  /** Workspace-relative ticket file, for the later detail view. */
  file?: string
  /**
   * Feature-qualified Task ids the authorization would let run
   * (human-friendly-notifications/05). Present only on an `authorization`
   * request; it is detail data, never part of the four-line message.
   */
  scope?: readonly string[]
}

/** One durable human decision request. */
export interface HumanDecisionRequest {
  /** Stable id derived from `(workspace, feature, task)`. */
  id: string
  /** Absolute Workspace root the request belongs to. */
  workspace: string
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** Feature-qualified Task ticket id. */
  task: string
  /** Human-readable title; the notification heading. */
  title: string
  /** Line 1: what the person must decide. */
  decide: string
  /** Line 2: why this needs the person now. */
  whyNow: string
  /** Line 3: the Domain Lead's recommendation. */
  recommendation: string
  /** Line 4: how the person can reply (at most three options). */
  howToReply: string
  /** Source reference back to the ticket. */
  source: HumanDecisionSource
  /** Detail data for the later details view; never rendered in the message. */
  details: HumanDecisionDetails
  /** Starts at 1 and increments only when the human-facing text changes. */
  version: number
  /** ISO time the record was created. */
  createdAt: string
  /** ISO time the record was last updated. */
  updatedAt: string
}

/** The whole `human-decisions.json` shape. */
export interface HumanDecisionState {
  version: typeof HUMAN_DECISION_STATE_VERSION
  /** Requests keyed by their stable id. */
  requests: Record<string, HumanDecisionRequest>
}

/**
 * The facts the "see details" message of a decision card is rendered from
 * (human-friendly-notifications/03).
 *
 * The main card deliberately carries only the written title and the four
 * lines; the detail view is the one place that names the ticket and repeats
 * the escalation's handling record.
 */
export interface HumanDecisionDetailFacts {
  /** Human-readable title; the detail heading. */
  title: string
  /**
   * Which source the request came from. An `authorization` request names the
   * Workspace/feature scope instead of a ticket, so the detail view labels the
   * line accordingly (human-friendly-notifications/05).
   */
  kind?: HumanDecisionSourceKind
  /** Feature-qualified ticket number (`demo/03-decide`), or the feature of an authorization. */
  task: string
  /** Line 2 of the request: why a person is needed now. */
  whyNow: string
  /** Line 3: the Domain Lead's recommendation. */
  recommendation: string
  /** Line 4: how the person can reply. */
  howToReply: string
  /** Ticket title at escalation time, when it was recorded. */
  sourceTitle?: string
  /** Detail data captured at escalation time, when it is still recorded. */
  details?: HumanDecisionDetails
}

/**
 * Adapt one stored request to the detail-message facts.
 *
 * The ticket number is the feature-qualified one (`<feature>/<task>`), which is
 * what the detail view may name; the notification body never does.
 * @param request - the durable request.
 * @returns the facts `renderHumanDecisionDetail` renders.
 */
export function humanDecisionDetailFacts(
  request: HumanDecisionRequest,
): HumanDecisionDetailFacts {
  const authorization = request.source.kind === AUTHORIZATION_DECISION_SOURCE_KIND
  return {
    title: request.title,
    kind: request.source.kind,
    // An authorization decision is about the feature's run scope, not about one
    // ticket: naming `demo/authorization` as a ticket number would be a lie.
    task: authorization ? request.feature : `${request.feature}/${request.task}`,
    whyNow: request.whyNow,
    recommendation: request.recommendation,
    howToReply: request.howToReply,
    ...(request.source.title === undefined ? {} : { sourceTitle: request.source.title }),
    details: request.details,
  }
}

/**
 * The system-written title and four lines of one authorization request
 * (human-friendly-notifications/05).
 *
 * They are written from the authorization scope, not by a model and not by the
 * Domain Lead: the decision is always "authorize one run for this work". The
 * text never names the feature directory, a ticket id, a Worker, a UUID, a
 * stack trace or a tool. Only a language switch rewrites it, which is what can
 * move the record's version (and therefore send one new message).
 */
export interface AuthorizationDecisionText {
  /** Human-readable heading of the card. */
  title: string
  /** Line 1: what the person must decide. */
  decide: string
  /** Line 2: why this needs the person now. */
  whyNow: string
  /** Line 3: the system recommendation. */
  recommendation: string
  /** Line 4: how the person can reply. */
  howToReply: string
}

/**
 * The fixed copy of one authorization decision, in the Host language.
 *
 * The three reply options of the fourth line are the card's own button labels,
 * so the person can match the sentence to what they see. A click never
 * authorizes anything: the actual grant stays the human-only panel command.
 * @param language - Host output language.
 * @returns the title and the four lines.
 */
export function authorizationDecisionText(language: HostLanguage): AuthorizationDecisionText {
  if (language === 'zh') {
    return {
      title: '需要你授权一次运行',
      decide: '要不要现在给这项工作授权一次运行？',
      whyNow: '这项工作已经准备好，但还没有覆盖它的运行授权，所以我还不能开工。',
      recommendation: '我的建议：授权一次，让已经准备好的工作开始跑。',
      howToReply: '点「按建议办」表示同意（授予动作仍由你在面板确认）；想改范围点「我有其他想法」；想先放着就点「先放着」。',
    }
  }
  return {
    title: 'Run authorization needed',
    decide: 'Should I authorize one run for this work now?',
    whyNow: 'The work is ready, but no run authorization covers it, so I cannot start yet.',
    recommendation: 'My recommendation: authorize one run so the ready work can start.',
    howToReply: 'Tap "Act on the suggestion" to agree (you still confirm the grant in the panel); '
      + '"I have another idea" to change the scope; "Leave it for now" to hold.',
  }
}

/** Input for the system-written authorization request. */
export interface AuthorizationDecisionInput {
  /** Absolute Workspace root. */
  workspace: string
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** Host output language for the four lines. */
  language: HostLanguage
  /**
   * Feature-qualified ids of the Tasks this authorization would let run. They
   * are detail data only (the later "see details" view), never part of the
   * four-line message.
   */
  ready?: readonly string[]
  /** ISO time; the caller's clock keeps tests deterministic. */
  at?: string
}

/**
 * Build the write input of the authorization request for one feature.
 *
 * The id is derived from `(workspace, feature, 'authorization')`, so the same
 * need keeps its id across observations and a repeat write with identical text
 * keeps its version (the notification dedupe then suppresses it).
 * @param input - workspace, feature, Host language and the ready scope.
 * @returns the input {@link upsertHumanDecision} validates and stores.
 */
export function authorizationDecisionInput(
  input: AuthorizationDecisionInput,
): HumanDecisionWriteInput {
  const text = authorizationDecisionText(input.language)
  const ready = (input.ready ?? [])
    .map(id => id.trim())
    .filter(id => id !== '')
  return {
    workspace: input.workspace,
    feature: input.feature,
    task: AUTHORIZATION_DECISION_TASK,
    ...text,
    source: { kind: AUTHORIZATION_DECISION_SOURCE_KIND, task: AUTHORIZATION_DECISION_TASK },
    details: {
      // The synthetic row sits in `blocked` until the person decides; the
      // detail view repeats that state instead of inventing a ticket.
      execution: 'blocked',
      ...(ready.length === 0 ? {} : { scope: ready }),
    },
    ...(input.at === undefined ? {} : { at: input.at }),
  }
}

/**
 * Create or update the system-written authorization request of one feature.
 *
 * Writing this record is the whole side effect: it never grants a run, never
 * writes a batch item or a run grant and never touches a ticket. A repeated
 * observation with the same text keeps the version, so the notification is
 * suppressed; a changed text (for example a Host language switch) bumps it and
 * notifies once more.
 * @param state - loaded ledger, mutated in place.
 * @param input - workspace, feature, Host language and the ready scope.
 * @returns the stored request and what changed.
 */
export function upsertAuthorizationDecision(
  state: HumanDecisionState,
  input: AuthorizationDecisionInput,
): HumanDecisionWriteResult {
  return upsertHumanDecision(state, authorizationDecisionInput(input))
}

/** Stable machine codes for human-decision refusals. */
export type HumanDecisionErrorCode = 'invalid-request' | 'state-invalid'

/** A readable human-decision refusal. */
export class HumanDecisionError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable reason.
   * @param details - optional structured facts.
   */
  constructor(
    readonly code: HumanDecisionErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'HumanDecisionError'
  }
}

/** Absolute path of this plugin's human-decision ledger. */
export function humanDecisionStatePath(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'human-decisions.json')
}

/** A fresh ledger with no requests. */
export function emptyHumanDecisionState(): HumanDecisionState {
  return { version: HUMAN_DECISION_STATE_VERSION, requests: {} }
}

/** Identity of one request; all three parts are required. */
export interface HumanDecisionKey {
  workspace: string
  feature: string
  task: string
}

/**
 * Derive the stable id of one request from its ticket identity.
 *
 * The id never depends on the text, so updating the title or the four lines
 * keeps the id (and therefore the later detail link) stable while `version`
 * moves.
 * @param key - Workspace, feature and feature-qualified task id.
 * @returns the stable, file-safe request id.
 */
export function humanDecisionId(key: HumanDecisionKey): string {
  const workspace = requireSingleLine(key.workspace, 'workspace', 4096)
  const feature = requireSingleLine(key.feature, 'feature', 200)
  const task = requireSingleLine(key.task, 'task', 200)
  const digest = createHash('sha256')
    .update(`${workspace}\u0000${feature}\u0000${task}`)
    .digest('hex')
  return `hd-${digest.slice(0, 24)}`
}

/** Find one request by its ticket identity. */
export function findHumanDecision(
  state: HumanDecisionState,
  key: HumanDecisionKey,
): HumanDecisionRequest | undefined {
  return state.requests[humanDecisionId(key)]
}

/**
 * Every request of one `(workspace, feature)`, sorted by task id.
 *
 * Sorted output keeps detection (and therefore the notification order)
 * deterministic across observations and Host restarts.
 * @param state - loaded ledger.
 * @param workspace - absolute Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @returns the matching requests.
 */
export function humanDecisionsForFeature(
  state: HumanDecisionState,
  workspace: string,
  feature: string,
): HumanDecisionRequest[] {
  return Object.values(state.requests)
    .filter(request => request.workspace === workspace && request.feature === feature)
    .sort((left, right) => left.task.localeCompare(right.task) || left.id.localeCompare(right.id))
}

/** Input for creating or updating one human decision request. */
export interface HumanDecisionWriteInput {
  workspace: string
  feature: string
  task: string
  title: string
  decide: string
  whyNow: string
  recommendation: string
  howToReply: string
  source: HumanDecisionSource
  details: HumanDecisionDetails
  /** ISO time; the caller's clock keeps tests deterministic. */
  at?: string
}

/** Outcome of one create / update. */
export interface HumanDecisionWriteResult {
  request: HumanDecisionRequest
  created: boolean
  /** True when this write moved `version` (the human-facing text changed). */
  versionChanged: boolean
  /** True when anything stored on the record changed. */
  changed: boolean
}

/**
 * Validate and upsert one request on an already-loaded ledger.
 *
 * A repeat call with identical human-facing text keeps the version, so the
 * observer's dedupe suppresses it; a changed title or line bumps the version
 * so the new text is sent once. Detail data may be refreshed without a version
 * bump (it is never part of the message).
 * @param state - loaded ledger, mutated in place.
 * @param input - the text, source, details and optional clock.
 * @returns the stored request and what changed.
 */
export function upsertHumanDecision(
  state: HumanDecisionState,
  input: HumanDecisionWriteInput,
): HumanDecisionWriteResult {
  const workspace = requireSingleLine(input.workspace, 'workspace', 4096)
  const feature = requireSingleLine(input.feature, 'feature', 200)
  const task = requireSingleLine(input.task, 'task', 200)
  const title = requireSingleLine(input.title, 'title', HUMAN_DECISION_TITLE_LIMIT)
  const decide = requireSingleLine(input.decide, 'decide', HUMAN_DECISION_LINE_LIMIT)
  const whyNow = requireSingleLine(input.whyNow, 'whyNow', HUMAN_DECISION_LINE_LIMIT)
  const recommendation = requireSingleLine(
    input.recommendation,
    'recommendation',
    HUMAN_DECISION_LINE_LIMIT,
  )
  const howToReply = requireSingleLine(input.howToReply, 'howToReply', HUMAN_DECISION_LINE_LIMIT)
  const source = normalizeSource(input.source, task)
  const details = normalizeDetails(input.details)
  const at = input.at === undefined
    ? new Date().toISOString()
    : requireSingleLine(input.at, 'at', 100)

  const id = humanDecisionId({ workspace, feature, task })
  const existing = state.requests[id]
  const text = { title, decide, whyNow, recommendation, howToReply }
  if (existing === undefined) {
    const request: HumanDecisionRequest = {
      id,
      workspace,
      feature,
      task,
      ...text,
      source,
      details,
      version: 1,
      createdAt: at,
      updatedAt: at,
    }
    state.requests[id] = request
    return { request, created: true, versionChanged: true, changed: true }
  }

  const textChanged = existing.title !== title
    || existing.decide !== decide
    || existing.whyNow !== whyNow
    || existing.recommendation !== recommendation
    || existing.howToReply !== howToReply
  const sourceChanged = !sameJson(existing.source, source)
  const detailsChanged = !sameJson(existing.details, details)
  const changed = textChanged || sourceChanged || detailsChanged
  const request: HumanDecisionRequest = {
    ...existing,
    ...text,
    source,
    details,
    version: textChanged ? existing.version + 1 : existing.version,
    updatedAt: changed ? at : existing.updatedAt,
  }
  state.requests[id] = request
  return { request, created: false, versionChanged: textChanged, changed }
}

/**
 * Serialized, atomic read-modify-write access to `human-decisions.json`.
 *
 * The write queue is shared by every store instance of the same file in this
 * process (the Task operations are constructed by more than one domain), so
 * two escalations cannot interleave a read-modify-write and lose a record. The
 * file path is injectable so unit tests can use a temporary file.
 */
export class HumanDecisionStore {
  /**
   * @param file - absolute ledger path; defaults to the plugin data file.
   */
  constructor(private readonly file: string = humanDecisionStatePath()) {}

  /** Absolute path this store reads and writes. */
  path(): string {
    return this.file
  }

  /**
   * Read the ledger without creating the file. A missing file is the normal
   * "no request yet" state; a malformed file is a readable error, never a
   * silent reset (which would re-send every request).
   * @returns a fresh copy of the ledger.
   */
  async read(): Promise<HumanDecisionState> {
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if (isEnoent(error)) return emptyHumanDecisionState()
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
   * Run one ledger mutation exclusively and persist it when the callback
   * changed something. A callback that throws leaves the file unchanged, and a
   * mutation that leaves the ledger byte-identical (a repeated observation of
   * the same authorization need, for example) skips the write entirely.
   * @param mutate - callback that mutates the freshly loaded ledger.
   * @returns the callback's result.
   */
  run<T>(mutate: (state: HumanDecisionState) => Promise<T> | T): Promise<T> {
    const task = async (): Promise<T> => {
      const state = await this.read()
      const before = JSON.stringify(state)
      const result = await mutate(state)
      if (JSON.stringify(state) !== before) await this.write(state)
      return result
    }
    const previous = writeQueues.get(this.file) ?? Promise.resolve()
    const next = previous.then(task, task)
    writeQueues.set(this.file, next.then(() => undefined, () => undefined))
    return next
  }

  /** Write the ledger atomically through a temporary file and a rename. */
  private async write(state: HumanDecisionState): Promise<void> {
    const target = this.file
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
}

/** Per-file write queue shared by every store instance in this process. */
const writeQueues = new Map<string, Promise<unknown>>()

function parseState(parsed: unknown, file: string): HumanDecisionState {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw stateInvalid(file, 'the root must be an object')
  }
  const record = parsed as Record<string, unknown>
  if (record.version !== HUMAN_DECISION_STATE_VERSION) {
    throw stateInvalid(file, `unsupported version ${JSON.stringify(record.version)}`)
  }
  const rawRequests = record.requests
  if (rawRequests === null || typeof rawRequests !== 'object' || Array.isArray(rawRequests)) {
    throw stateInvalid(file, 'requests must be an object keyed by id')
  }
  const requests: Record<string, HumanDecisionRequest> = {}
  for (const [id, entry] of Object.entries(rawRequests)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw stateInvalid(file, `requests[${JSON.stringify(id)}] must be an object`)
    }
    const request = entry as Record<string, unknown>
    if (request.id !== id) {
      throw stateInvalid(file, `requests[${JSON.stringify(id)}].id must match its key`)
    }
    const version = request.version
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
      throw stateInvalid(file, `requests[${JSON.stringify(id)}].version must be a positive integer`)
    }
    const stored: HumanDecisionRequest = {
      id,
      workspace: readText(request.workspace, file, `requests[${JSON.stringify(id)}].workspace`),
      feature: readText(request.feature, file, `requests[${JSON.stringify(id)}].feature`),
      task: readText(request.task, file, `requests[${JSON.stringify(id)}].task`),
      title: readText(request.title, file, `requests[${JSON.stringify(id)}].title`),
      decide: readText(request.decide, file, `requests[${JSON.stringify(id)}].decide`),
      whyNow: readText(request.whyNow, file, `requests[${JSON.stringify(id)}].whyNow`),
      recommendation: readText(
        request.recommendation,
        file,
        `requests[${JSON.stringify(id)}].recommendation`,
      ),
      howToReply: readText(request.howToReply, file, `requests[${JSON.stringify(id)}].howToReply`),
      source: readSource(request.source, file, id),
      details: readDetails(request.details, file, id),
      version,
      createdAt: readText(request.createdAt, file, `requests[${JSON.stringify(id)}].createdAt`),
      updatedAt: readText(request.updatedAt, file, `requests[${JSON.stringify(id)}].updatedAt`),
    }
    requests[id] = stored
  }
  return { version: HUMAN_DECISION_STATE_VERSION, requests }
}

function readSource(value: unknown, file: string, id: string): HumanDecisionSource {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw stateInvalid(file, `requests[${JSON.stringify(id)}].source must be an object`)
  }
  const record = value as Record<string, unknown>
  if (!(HUMAN_DECISION_SOURCE_KINDS as readonly unknown[]).includes(record.kind)) {
    throw stateInvalid(
      file,
      `requests[${JSON.stringify(id)}].source.kind must be one of `
        + HUMAN_DECISION_SOURCE_KINDS.map(kind => JSON.stringify(kind)).join(', '),
    )
  }
  const kind = record.kind as HumanDecisionSourceKind
  const task = readText(record.task, file, `requests[${JSON.stringify(id)}].source.task`)
  const title = record.title === undefined
    ? undefined
    : readText(record.title, file, `requests[${JSON.stringify(id)}].source.title`)
  return {
    kind,
    task,
    ...(title === undefined ? {} : { title }),
  }
}

function readDetails(value: unknown, file: string, id: string): HumanDecisionDetails {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw stateInvalid(file, `requests[${JSON.stringify(id)}].details must be an object`)
  }
  const record = value as Record<string, unknown>
  const execution = readText(record.execution, file, `requests[${JSON.stringify(id)}].details.execution`)
  const lastExecution = record.lastExecution
  if (lastExecution !== undefined
    && (typeof lastExecution !== 'number' || !Number.isInteger(lastExecution) || lastExecution < 1)) {
    throw stateInvalid(
      file,
      `requests[${JSON.stringify(id)}].details.lastExecution must be a positive integer`,
    )
  }
  return {
    execution,
    ...(lastExecution === undefined ? {} : { lastExecution }),
    ...optionalText(record.lastExecutionStatus, file, `requests[${JSON.stringify(id)}].details.lastExecutionStatus`),
    ...optionalText(record.summary, file, `requests[${JSON.stringify(id)}].details.summary`),
    ...optionalText(record.continuation, file, `requests[${JSON.stringify(id)}].details.continuation`),
    ...optionalList(record.unresolved, file, `requests[${JSON.stringify(id)}].details.unresolved`),
    ...optionalList(record.needs, file, `requests[${JSON.stringify(id)}].details.needs`),
    ...optionalText(record.file, file, `requests[${JSON.stringify(id)}].details.file`),
    ...optionalList(record.scope, file, `requests[${JSON.stringify(id)}].details.scope`),
  }
}

function normalizeSource(value: HumanDecisionSource, task: string): HumanDecisionSource {
  if (value === null || typeof value !== 'object'
    || !(HUMAN_DECISION_SOURCE_KINDS as readonly string[]).includes(value.kind)) {
    throw new HumanDecisionError(
      'invalid-request',
      'A human decision request can only come from a needs-decision ticket or the derived '
        + 'authorization row.',
      { source: value?.kind },
    )
  }
  const sourceTask = requireSingleLine(value.task, 'source.task', 200)
  if (sourceTask !== task) {
    throw new HumanDecisionError(
      'invalid-request',
      `The human decision source names ticket ${JSON.stringify(sourceTask)} but the request is for `
        + `${JSON.stringify(task)}.`,
      { task, sourceTask },
    )
  }
  const title = value.title === undefined
    ? undefined
    : requireSingleLine(value.title, 'source.title', 200)
  return {
    kind: value.kind,
    task,
    ...(title === undefined ? {} : { title }),
  }
}

function normalizeDetails(value: HumanDecisionDetails): HumanDecisionDetails {
  if (value === null || typeof value !== 'object') {
    throw new HumanDecisionError('invalid-request', 'A human decision request requires detail data.')
  }
  const execution = requireSingleLine(value.execution, 'details.execution', 100)
  const lastExecution = value.lastExecution
  if (lastExecution !== undefined
    && (typeof lastExecution !== 'number' || !Number.isInteger(lastExecution) || lastExecution < 1)) {
    throw new HumanDecisionError('invalid-request', 'details.lastExecution must be a positive integer.')
  }
  return {
    execution,
    ...(lastExecution === undefined ? {} : { lastExecution }),
    ...optionalField(value.lastExecutionStatus, 'details.lastExecutionStatus'),
    ...optionalField(value.summary, 'details.summary'),
    ...optionalField(value.continuation, 'details.continuation'),
    ...optionalArray(value.unresolved, 'details.unresolved'),
    ...optionalArray(value.needs, 'details.needs'),
    ...optionalField(value.file, 'details.file'),
    ...optionalArray(value.scope, 'details.scope'),
  }
}

function optionalField(value: string | undefined, label: string): Record<string, string> {
  if (value === undefined) return {}
  return { [label.slice('details.'.length)]: requireSingleLine(value, label, HUMAN_DECISION_LINE_LIMIT) }
}

function optionalArray(value: readonly string[] | undefined, label: string): Record<string, string[]> {
  if (value === undefined) return {}
  if (!Array.isArray(value)) {
    throw new HumanDecisionError('invalid-request', `${label} must be an array of strings.`)
  }
  const items = value.map(item => requireSingleLine(item, label, HUMAN_DECISION_LINE_LIMIT))
  return { [label.slice('details.'.length)]: items }
}

function requireSingleLine(value: string, label: string, limit: number): string {
  if (typeof value !== 'string') {
    throw new HumanDecisionError('invalid-request', `A human decision request requires a ${label} string.`)
  }
  const text = value.trim()
  if (text === '') {
    throw new HumanDecisionError('invalid-request', `A human decision request requires a non-empty ${label}.`)
  }
  if (/[\r\n]/u.test(text)) {
    throw new HumanDecisionError(
      'invalid-request',
      `The ${label} of a human decision request must be one line; the notification is a title plus four lines.`,
    )
  }
  if (Array.from(text).length > limit) {
    throw new HumanDecisionError(
      'invalid-request',
      `The ${label} of a human decision request is longer than ${limit} characters.`,
      { label, limit },
    )
  }
  return text
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function readText(value: unknown, file: string, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw stateInvalid(file, `${label} must be a non-empty string`)
  }
  return value.trim()
}

function optionalText(value: unknown, file: string, label: string): Record<string, string> {
  if (value === undefined) return {}
  return { [label.slice(label.lastIndexOf('.') + 1)]: readText(value, file, label) }
}

function optionalList(value: unknown, file: string, label: string): Record<string, string[]> {
  if (value === undefined) return {}
  if (!Array.isArray(value)) throw stateInvalid(file, `${label} must be an array`)
  const items = value.map((item, index) => readText(item, file, `${label}[${index}]`))
  return { [label.slice(label.lastIndexOf('.') + 1)]: items }
}

function stateInvalid(file: string, reason: string): HumanDecisionError {
  return new HumanDecisionError(
    'state-invalid',
    `superagent-workbench: human-decision state at ${file} has an unsupported shape: ${reason}.`,
    { path: file, reason },
  )
}

function isEnoent(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
}
