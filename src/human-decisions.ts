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
 * plus a source and optional detail data for a later "see details" view.
 *
 * Two sources share this one record (human-friendly-notifications/07):
 *
 * - `needs-decision`: a Task ticket that is currently `needs-decision`; the id
 *   is derived from `(workspace, feature, task)`, and the request notifies only
 *   while that ticket still waits for the decision.
 * - `conversation`: a question the Domain Lead asks a person directly in the
 *   session ("open a repair ticket?", "change the scope?"). There is no ticket
 *   and no ticket state is touched; the id is derived from
 *   `(workspace, feature, topic)`, where `topic` is the stable handle the
 *   Domain Lead chooses for that question. Only the explicit
 *   `request_human_decision` call creates such a request: ordinary conversation
 *   text is never recognized and never notifies.
 *
 * The notification is rendered from this record alone: the ticket id, the
 * Worker, UUIDs, stack traces and tool names are never part of the message.
 * Writing or updating the record never changes a ticket's `**Execution:**`
 * state, a run or an authorization.
 *
 * Storage is its own plugin data file (`human-decisions.json`) with the same
 * `version: 1` shape and serialized read-modify-write + temporary-file-rename
 * convention as `notifications.json`. An update keeps the id and bumps
 * `version` only when the human-facing text changed; the notification dedupe
 * keys on `id@version`, so re-observing one record is sent once and a real text
 * update is sent once more.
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

/** Source kind of a `needs-decision` Task ticket the Domain Lead escalated. */
export const HUMAN_DECISION_NEEDS_DECISION_KIND = 'needs-decision' as const

/** Source kind of a question the Domain Lead asks a person in the session. */
export const HUMAN_DECISION_CONVERSATION_KIND = 'conversation' as const

/** Source kind of the system-written authorization request (human-friendly-notifications/05). */
export const HUMAN_DECISION_AUTHORIZATION_KIND = 'authorization' as const

/** Original name of the authorization source kind. */
export const AUTHORIZATION_DECISION_SOURCE_KIND = HUMAN_DECISION_AUTHORIZATION_KIND

/** Synthetic task id of the system-written authorization request. */
export const AUTHORIZATION_DECISION_TASK = 'authorization'

/** Every source a human decision request may come from. */
export const HUMAN_DECISION_SOURCE_KINDS = [
  HUMAN_DECISION_NEEDS_DECISION_KIND,
  HUMAN_DECISION_CONVERSATION_KIND,
  HUMAN_DECISION_AUTHORIZATION_KIND,
] as const

/** Original name of the `needs-decision` source kind, kept for imports. */
export const HUMAN_DECISION_SOURCE_KIND = HUMAN_DECISION_NEEDS_DECISION_KIND

/** Longest stable conversation handle accepted for one question. */
export const HUMAN_DECISION_TOPIC_LIMIT = 200

/** The three sources one request may come from. */
export type HumanDecisionSourceKind =
  | typeof HUMAN_DECISION_NEEDS_DECISION_KIND
  | typeof HUMAN_DECISION_CONVERSATION_KIND
  | typeof HUMAN_DECISION_AUTHORIZATION_KIND

/** An escalation of a Task ticket that is currently `needs-decision`. */
export interface NeedsDecisionHumanDecisionSource {
  kind: typeof HUMAN_DECISION_NEEDS_DECISION_KIND
  /** Feature-qualified Task ticket id (`<feature>/<NN>`). */
  task: string
  /** Ticket title at escalation time, for the later detail view. */
  title?: string
}

/**
 * A question the Domain Lead asks a person directly in the session.
 *
 * It belongs to no ticket: nothing about a ticket, a run or a grant is read or
 * written. `topic` is the stable handle of the question, so a later call with
 * the same topic updates this request instead of creating a second one.
 */
export interface ConversationHumanDecisionSource {
  kind: typeof HUMAN_DECISION_CONVERSATION_KIND
  /** Stable conversation handle chosen by the Domain Lead. */
  topic: string
}

/** The system-written authorization request of one feature. */
export interface AuthorizationHumanDecisionSource {
  kind: typeof HUMAN_DECISION_AUTHORIZATION_KIND
  /** Synthetic task id (`authorization`); the decision is about the feature's run scope. */
  task: string
  /** Title recorded at write time, for the later detail view. */
  title?: string
}

/** Where a human decision request came from. */
export type HumanDecisionSource =
  | NeedsDecisionHumanDecisionSource
  | ConversationHumanDecisionSource
  | AuthorizationHumanDecisionSource

/**
 * Detail data captured when the Domain Lead wrote the request.
 *
 * Nothing here is rendered in the notification body; it exists so a later
 * "see details" entry can explain the ticket without re-reading it. It
 * deliberately carries no Worker id, session id or stack trace.
 */
export interface HumanDecisionDetails {
  /**
   * Execution state at escalation time; set only by a `needs-decision`
   * escalation, because a conversation question has no ticket execution.
   */
  execution?: string
  /**
   * Optional one-line supplementary note the Domain Lead wrote for the detail
   * view. It is never part of the notification body.
   */
  note?: string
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
  /** Feature-qualified Task ids the authorization would let run (detail only). */
  scope?: readonly string[]
}

/** One durable human decision request. */
export interface HumanDecisionRequest {
  /** Stable id derived from the ticket id or the conversation topic. */
  id: string
  /** Absolute Workspace root the request belongs to. */
  workspace: string
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** Feature-qualified Task ticket id; present only for a `needs-decision` escalation. */
  task?: string
  /** Stable conversation handle; present only for a conversation question. */
  topic?: string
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
  /** Where the request came from: a needs-decision ticket or a conversation topic. */
  source: HumanDecisionSource
  /** Optional detail data for the details view; never rendered in the message. */
  details?: HumanDecisionDetails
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
  /** Which source the request came from; the detail view labels an authorization scope. */
  kind?: HumanDecisionSourceKind
  /** Feature-qualified ticket number, e.g. `demo/03-decide`; absent for a conversation question. */
  task?: string
  /** Stable conversation handle; present only for a conversation question. */
  topic?: string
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
  const sourceTitle = request.source.kind === HUMAN_DECISION_NEEDS_DECISION_KIND
    ? request.source.title
    : undefined
  const authorization = request.source.kind === HUMAN_DECISION_AUTHORIZATION_KIND
  return {
    title: request.title,
    kind: request.source.kind,
    ...(request.task === undefined
      ? {}
      : { task: authorization ? request.feature : `${request.feature}/${request.task}` }),
    ...(request.topic === undefined ? {} : { topic: request.topic }),
    whyNow: request.whyNow,
    recommendation: request.recommendation,
    howToReply: request.howToReply,
    ...(sourceTitle === undefined ? {} : { sourceTitle }),
    ...(request.details === undefined ? {} : { details: request.details }),
  }
}

/** The system-written title and four lines of one authorization request. */
export interface AuthorizationDecisionText {
  title: string
  decide: string
  whyNow: string
  recommendation: string
  howToReply: string
}

/**
 * The fixed copy of one authorization decision, in the Host language.
 *
 * "Act on the suggestion" of an authorization card is relayed by the callback
 * as one run-authorization handoff to the Portfolio Controller, which still
 * performs the actual grant.
 */
export function authorizationDecisionText(language: HostLanguage): AuthorizationDecisionText {
  if (language === 'zh') {
    return {
      title: '有一项需求需要运行，是否授权？',
      decide: '有一项需求已经准备好，需要运行一次。现在授权吗？',
      whyNow: '它还没有运行授权，所以我不能开始。',
      recommendation: '我的建议：授权这一次运行，让已经准备好的工作开始。',
      howToReply: '点「按建议办」= 授权这一次运行；点「我有其他想法」= 先改范围；点「先放着」= 暂不运行。',
    }
  }
  return {
    title: 'A requirement needs a run — authorize?',
    decide: 'A requirement is ready and needs one run. Authorize it now?',
    whyNow: 'It has no run authorization yet, so I cannot start.',
    recommendation: 'My recommendation: authorize this one run so the ready work starts.',
    howToReply: 'Tap "Act on the suggestion" to authorize this one run; "I have another idea" to change the scope first; "Leave it for now" to hold.',
  }
}

/** Input for the system-written authorization request. */
export interface AuthorizationDecisionInput {
  workspace: string
  feature: string
  language: HostLanguage
  ready?: readonly string[]
  at?: string
}

/**
 * Build the write input of the authorization request for one feature.
 *
 * The id is derived from `(workspace, feature, 'authorization')`, so the same
 * need keeps its id across observations and a repeat write with identical text
 * keeps its version.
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
 * writes a batch item or a run grant and never touches a ticket.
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

/**
 * Identity of one request: the Workspace, the feature, and exactly one of a
 * feature-qualified Task ticket id (`needs-decision`) or a conversation topic.
 */
export interface HumanDecisionKey {
  workspace: string
  feature: string
  /** Feature-qualified Task ticket id of a `needs-decision` escalation. */
  task?: string
  /** Stable handle of a conversation question. */
  topic?: string
}

/**
 * The string one request is keyed by: the ticket id for a `needs-decision`
 * escalation (unchanged from ticket 02, so existing ids keep working), and
 * `conversation:<topic>` for a conversation question.
 */
function humanDecisionSubject(key: { task?: string; topic?: string }): string {
  const task = key.task === undefined
    ? undefined
    : requireSingleLine(key.task, 'task', 200)
  const topic = key.topic === undefined
    ? undefined
    : requireSingleLine(key.topic, 'topic', HUMAN_DECISION_TOPIC_LIMIT)
  if (task === undefined && topic === undefined) {
    throw new HumanDecisionError(
      'invalid-request',
      'A human decision request requires either a needs-decision Task id or a conversation topic.',
    )
  }
  if (task !== undefined && topic !== undefined) {
    throw new HumanDecisionError(
      'invalid-request',
      'A human decision request belongs either to a needs-decision Task or to a conversation topic, not both.',
      { task, topic },
    )
  }
  return task === undefined ? `${HUMAN_DECISION_CONVERSATION_KIND}:${topic}` : task
}

/**
 * Derive the stable id of one request from its identity.
 *
 * The id never depends on the text, so updating the title or the four lines
 * keeps the id (and therefore the later detail link) stable while `version`
 * moves. A `needs-decision` id keeps the exact ticket-based digest it had
 * before conversation questions existed.
 * @param key - Workspace, feature and either a task id or a conversation topic.
 * @returns the stable, file-safe request id.
 */
export function humanDecisionId(key: HumanDecisionKey): string {
  const workspace = requireSingleLine(key.workspace, 'workspace', 4096)
  const feature = requireSingleLine(key.feature, 'feature', 200)
  const digest = createHash('sha256')
    .update(`${workspace}\u0000${feature}\u0000${humanDecisionSubject(key)}`)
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
    .sort((left, right) => requestSubject(left).localeCompare(requestSubject(right))
      || left.id.localeCompare(right.id))
}

/** Input for creating or updating one human decision request. */
export interface HumanDecisionWriteInput {
  workspace: string
  feature: string
  /** Feature-qualified Task ticket id of a `needs-decision` escalation. */
  task?: string
  /** Stable conversation handle of a conversation question. */
  topic?: string
  title: string
  decide: string
  whyNow: string
  recommendation: string
  howToReply: string
  source: HumanDecisionSource
  /** Optional detail data; a conversation question may have none. */
  details?: HumanDecisionDetails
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
  const task = input.task === undefined
    ? undefined
    : requireSingleLine(input.task, 'task', 200)
  const topic = input.topic === undefined
    ? undefined
    : requireSingleLine(input.topic, 'topic', HUMAN_DECISION_TOPIC_LIMIT)
  const title = requireSingleLine(input.title, 'title', HUMAN_DECISION_TITLE_LIMIT)
  const decide = requireSingleLine(input.decide, 'decide', HUMAN_DECISION_LINE_LIMIT)
  const whyNow = requireSingleLine(input.whyNow, 'whyNow', HUMAN_DECISION_LINE_LIMIT)
  const recommendation = requireSingleLine(
    input.recommendation,
    'recommendation',
    HUMAN_DECISION_LINE_LIMIT,
  )
  const howToReply = requireSingleLine(input.howToReply, 'howToReply', HUMAN_DECISION_LINE_LIMIT)
  const source = normalizeSource(input.source, { task, topic })
  const details = input.details === undefined ? undefined : normalizeDetails(input.details)
  const at = input.at === undefined
    ? new Date().toISOString()
    : requireSingleLine(input.at, 'at', 100)

  const id = humanDecisionId({ workspace, feature, task, topic })
  const existing = state.requests[id]
  const text = { title, decide, whyNow, recommendation, howToReply }
  if (existing === undefined) {
    const request: HumanDecisionRequest = {
      id,
      workspace,
      feature,
      ...(task === undefined ? {} : { task }),
      ...(topic === undefined ? {} : { topic }),
      ...text,
      source,
      ...(details === undefined ? {} : { details }),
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
    id,
    workspace,
    feature,
    ...(task === undefined ? {} : { task }),
    ...(topic === undefined ? {} : { topic }),
    ...text,
    source,
    ...(details === undefined ? {} : { details }),
    version: textChanged ? existing.version + 1 : existing.version,
    createdAt: existing.createdAt,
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
   * settles. A callback that throws leaves the file unchanged.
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

/** The identity string of one stored request, for deterministic ordering. */
function requestSubject(request: HumanDecisionRequest): string {
  return request.task ?? request.topic ?? ''
}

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
    const identity = readIdentity(request, file, id)
    const stored: HumanDecisionRequest = {
      id,
      workspace: readText(request.workspace, file, `requests[${JSON.stringify(id)}].workspace`),
      feature: readText(request.feature, file, `requests[${JSON.stringify(id)}].feature`),
      ...identity,
      title: readText(request.title, file, `requests[${JSON.stringify(id)}].title`),
      decide: readText(request.decide, file, `requests[${JSON.stringify(id)}].decide`),
      whyNow: readText(request.whyNow, file, `requests[${JSON.stringify(id)}].whyNow`),
      recommendation: readText(
        request.recommendation,
        file,
        `requests[${JSON.stringify(id)}].recommendation`,
      ),
      howToReply: readText(request.howToReply, file, `requests[${JSON.stringify(id)}].howToReply`),
      source: readSource(request.source, file, id, identity),
      ...(request.details === undefined ? {} : { details: readDetails(request.details, file, id) }),
      version,
      createdAt: readText(request.createdAt, file, `requests[${JSON.stringify(id)}].createdAt`),
      updatedAt: readText(request.updatedAt, file, `requests[${JSON.stringify(id)}].updatedAt`),
    }
    requests[id] = stored
  }
  return { version: HUMAN_DECISION_STATE_VERSION, requests }
}

function readIdentity(
  record: Record<string, unknown>,
  file: string,
  id: string,
): { task?: string; topic?: string } {
  const task = record.task === undefined
    ? undefined
    : readText(record.task, file, `requests[${JSON.stringify(id)}].task`)
  const topic = record.topic === undefined
    ? undefined
    : readText(record.topic, file, `requests[${JSON.stringify(id)}].topic`)
  if (task === undefined && topic === undefined) {
    throw stateInvalid(file, `requests[${JSON.stringify(id)}] must name a task id or a conversation topic`)
  }
  if (task !== undefined && topic !== undefined) {
    throw stateInvalid(file, `requests[${JSON.stringify(id)}] cannot name both a task id and a conversation topic`)
  }
  return {
    ...(task === undefined ? {} : { task }),
    ...(topic === undefined ? {} : { topic }),
  }
}

function readSource(
  value: unknown,
  file: string,
  id: string,
  identity: { task?: string; topic?: string },
): HumanDecisionSource {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw stateInvalid(file, `requests[${JSON.stringify(id)}].source must be an object`)
  }
  const record = value as Record<string, unknown>
  if (record.kind === HUMAN_DECISION_NEEDS_DECISION_KIND) {
    const task = readText(record.task, file, `requests[${JSON.stringify(id)}].source.task`)
    if (identity.task !== task || identity.topic !== undefined) {
      throw stateInvalid(file, `requests[${JSON.stringify(id)}].source.task must match the request's task`)
    }
    const title = record.title === undefined
      ? undefined
      : readText(record.title, file, `requests[${JSON.stringify(id)}].source.title`)
    return {
      kind: HUMAN_DECISION_NEEDS_DECISION_KIND,
      task,
      ...(title === undefined ? {} : { title }),
    }
  }
  if (record.kind === HUMAN_DECISION_AUTHORIZATION_KIND) {
    const task = readText(record.task, file, `requests[${JSON.stringify(id)}].source.task`)
    if (identity.task !== task || identity.topic !== undefined) {
      throw stateInvalid(file, `requests[${JSON.stringify(id)}].source.task must match the request's task`)
    }
    const title = record.title === undefined
      ? undefined
      : readText(record.title, file, `requests[${JSON.stringify(id)}].source.title`)
    return {
      kind: HUMAN_DECISION_AUTHORIZATION_KIND,
      task,
      ...(title === undefined ? {} : { title }),
    }
  }
  if (record.kind === HUMAN_DECISION_CONVERSATION_KIND) {
    const topic = readText(record.topic, file, `requests[${JSON.stringify(id)}].source.topic`)
    if (identity.topic !== topic || identity.task !== undefined) {
      throw stateInvalid(file, `requests[${JSON.stringify(id)}].source.topic must match the request's topic`)
    }
    return { kind: HUMAN_DECISION_CONVERSATION_KIND, topic }
  }
  const authorization = value as AuthorizationHumanDecisionSource
  if (authorization.kind === HUMAN_DECISION_AUTHORIZATION_KIND) {
    if (identity.task === undefined || identity.topic !== undefined) {
      throw new HumanDecisionError(
        'invalid-request',
        'An authorization source requires the request to name the authorization Task and no conversation topic.',
      )
    }
    const sourceTask = requireSingleLine(authorization.task, 'source.task', 200)
    if (sourceTask !== identity.task) {
      throw new HumanDecisionError(
        'invalid-request',
        `The authorization source names task ${JSON.stringify(sourceTask)} but the request is for `
          + `${JSON.stringify(identity.task)}.`,
      )
    }
    const title = authorization.title === undefined
      ? undefined
      : requireSingleLine(authorization.title, 'source.title', 200)
    return {
      kind: HUMAN_DECISION_AUTHORIZATION_KIND,
      task: identity.task,
      ...(title === undefined ? {} : { title }),
    }
  }
  throw stateInvalid(
    file,
    `requests[${JSON.stringify(id)}].source.kind must be one of `
      + `${JSON.stringify(HUMAN_DECISION_NEEDS_DECISION_KIND)}, `
      + `${JSON.stringify(HUMAN_DECISION_CONVERSATION_KIND)} or ${JSON.stringify(HUMAN_DECISION_AUTHORIZATION_KIND)}`,
  )
}

function readDetails(value: unknown, file: string, id: string): HumanDecisionDetails {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw stateInvalid(file, `requests[${JSON.stringify(id)}].details must be an object`)
  }
  const record = value as Record<string, unknown>
  const execution = record.execution === undefined
    ? undefined
    : readText(record.execution, file, `requests[${JSON.stringify(id)}].details.execution`)
  const lastExecution = record.lastExecution
  if (lastExecution !== undefined
    && (typeof lastExecution !== 'number' || !Number.isInteger(lastExecution) || lastExecution < 1)) {
    throw stateInvalid(
      file,
      `requests[${JSON.stringify(id)}].details.lastExecution must be a positive integer`,
    )
  }
  return {
    ...(execution === undefined ? {} : { execution }),
    ...(lastExecution === undefined ? {} : { lastExecution }),
    ...optionalText(record.note, file, `requests[${JSON.stringify(id)}].details.note`),
    ...optionalText(record.lastExecutionStatus, file, `requests[${JSON.stringify(id)}].details.lastExecutionStatus`),
    ...optionalText(record.summary, file, `requests[${JSON.stringify(id)}].details.summary`),
    ...optionalText(record.continuation, file, `requests[${JSON.stringify(id)}].details.continuation`),
    ...optionalList(record.unresolved, file, `requests[${JSON.stringify(id)}].details.unresolved`),
    ...optionalList(record.needs, file, `requests[${JSON.stringify(id)}].details.needs`),
    ...optionalList(record.scope, file, `requests[${JSON.stringify(id)}].details.scope`),
    ...optionalText(record.file, file, `requests[${JSON.stringify(id)}].details.file`),
  }
}

function normalizeSource(
  value: HumanDecisionSource,
  identity: { task?: string; topic?: string },
): HumanDecisionSource {
  if (value === null || typeof value !== 'object') {
    throw new HumanDecisionError(
      'invalid-request',
      'A human decision request requires a source: a needs-decision Ticket or a conversation topic.',
    )
  }
  if (value.kind === HUMAN_DECISION_CONVERSATION_KIND) {
    const topic = requireSingleLine(value.topic, 'source.topic', HUMAN_DECISION_TOPIC_LIMIT)
    if (identity.topic !== topic) {
      throw new HumanDecisionError(
        'invalid-request',
        `The conversation source names topic ${JSON.stringify(topic)} but the request is for `
          + `${JSON.stringify(identity.topic ?? '')}.`,
        { topic, requestTopic: identity.topic },
      )
    }
    if (identity.task !== undefined) {
      throw new HumanDecisionError(
        'invalid-request',
        'A conversation question cannot also belong to a needs-decision Task.',
      )
    }
    return { kind: HUMAN_DECISION_CONVERSATION_KIND, topic }
  }
  if (value.kind === HUMAN_DECISION_AUTHORIZATION_KIND) {
    if (identity.task === undefined || identity.topic !== undefined) {
      throw new HumanDecisionError(
        'invalid-request',
        'An authorization source requires the request to name the authorization Task and no conversation topic.',
      )
    }
    const sourceTask = requireSingleLine(value.task, 'source.task', 200)
    if (sourceTask !== identity.task) {
      throw new HumanDecisionError(
        'invalid-request',
        `The authorization source names task ${JSON.stringify(sourceTask)} but the request is for `
          + `${JSON.stringify(identity.task)}.`,
      )
    }
    const title = value.title === undefined
      ? undefined
      : requireSingleLine(value.title, 'source.title', 200)
    return {
      kind: HUMAN_DECISION_AUTHORIZATION_KIND,
      task: identity.task,
      ...(title === undefined ? {} : { title }),
    }
  }
  if (value.kind !== HUMAN_DECISION_NEEDS_DECISION_KIND) {
    throw new HumanDecisionError(
      'invalid-request',
      `A human decision request can only come from a ${JSON.stringify(HUMAN_DECISION_NEEDS_DECISION_KIND)} `
        + `ticket or an explicit ${JSON.stringify(HUMAN_DECISION_CONVERSATION_KIND)} question.`,
      { source: (value as { kind?: unknown }).kind },
    )
  }
  if (identity.task === undefined) {
    throw new HumanDecisionError(
      'invalid-request',
      'A needs-decision source requires the Task id of the request.',
    )
  }
  const sourceTask = requireSingleLine(value.task, 'source.task', 200)
  if (sourceTask !== identity.task) {
    throw new HumanDecisionError(
      'invalid-request',
      `The human decision source names ticket ${JSON.stringify(sourceTask)} but the request is for `
        + `${JSON.stringify(identity.task)}.`,
      { task: identity.task, sourceTask },
    )
  }
  const title = value.title === undefined
    ? undefined
    : requireSingleLine(value.title, 'source.title', 200)
  return {
    kind: HUMAN_DECISION_NEEDS_DECISION_KIND,
    task: identity.task,
    ...(title === undefined ? {} : { title }),
  }
}

function normalizeDetails(value: HumanDecisionDetails): HumanDecisionDetails {
  if (value === null || typeof value !== 'object') {
    throw new HumanDecisionError('invalid-request', 'A human decision request requires detail data.')
  }
  const execution = value.execution === undefined
    ? undefined
    : requireSingleLine(value.execution, 'details.execution', 100)
  const lastExecution = value.lastExecution
  if (lastExecution !== undefined
    && (typeof lastExecution !== 'number' || !Number.isInteger(lastExecution) || lastExecution < 1)) {
    throw new HumanDecisionError('invalid-request', 'details.lastExecution must be a positive integer.')
  }
  return {
    ...(execution === undefined ? {} : { execution }),
    ...(lastExecution === undefined ? {} : { lastExecution }),
    ...optionalField(value.note, 'details.note'),
    ...optionalField(value.lastExecutionStatus, 'details.lastExecutionStatus'),
    ...optionalField(value.summary, 'details.summary'),
    ...optionalField(value.continuation, 'details.continuation'),
    ...optionalArray(value.unresolved, 'details.unresolved'),
    ...optionalArray(value.needs, 'details.needs'),
    ...optionalArray(value.scope, 'details.scope'),
    ...optionalField(value.file, 'details.file'),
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
