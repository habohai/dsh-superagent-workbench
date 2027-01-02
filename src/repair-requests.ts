/**
 * Durable repair-request ledger for the Portfolio Controller.
 *
 * The controller never edits tickets, files or code. When it finds something a
 * Workspace Domain Lead should look at, it leaves one structured request
 * here instead: what it observed, the evidence, a suggested action and a risk
 * tier. The request is a suggestion, not a command.
 *
 * The ledger is its own plugin data file (`repair-requests.json`) next to
 * `runs.json` and `batches.json`, with the same `version: 1` shape and the same
 * serialized read-modify-write + temp-file rename convention.
 *
 * Write authority is split by role:
 * - only a Portfolio Controller Session may create / refresh an `open` request;
 * - only the owning Workspace Domain Lead (the Workspace record's
 *   `planningSessionId`) may move one to `accepted`, `rejected` or `stale`.
 *
 * A `major` request never enters an execution queue. It additionally surfaces
 * as a need_you row marked as needing approval; only a human approval lets the
 * Domain Lead settle it and act on it.
 *
 * A major request may also carry the controller's written human-facing text
 * (human-friendly-notifications/06): one plain-language title plus exactly four
 * lines (what you need to decide / why this needs you now / my recommendation /
 * how you can reply). That is the only thing the human notification of an open
 * major request renders; `phenomenon` / `evidence` are never used as a
 * substitute, so a request without a complete block produces no message at all.
 * The block is optional for every request (a routine request never notifies),
 * and `human.version` bumps only when one of the five written values, any
 * structured option or the recommendation changes (notification-experience/08;
 * a routine request never carries structured options).
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import {
  CauseAttributionError,
  REPAIR_CAUSES,
  UNCLASSIFIED_CAUSE,
  aggregateCauseCounts,
  normalizeCause,
  normalizeCauseFiles,
  normalizeCausePath,
  readCause,
  readCauseFiles,
  recordsByFile,
} from './cause-attribution.js'
import type {
  CauseAggregation,
  CauseAggregationOptions,
  CauseValue,
  RepairCause,
} from './cause-attribution.js'
import {
  HumanDecisionError,
  normalizeHumanDecisionOptions,
} from './human-decisions.js'
import type { HumanDecisionOption, HumanDecisionSelection } from './human-decisions.js'

/** Risk tier of one repair request. */
export const REPAIR_REQUEST_RISKS = ['routine', 'major'] as const

/** Risk tier of one repair request. */
export type RepairRequestRisk = (typeof REPAIR_REQUEST_RISKS)[number]

/**
 * Supported repair-request kinds. The list is intentionally small and stable:
 * the controller names what kind of repair it believes is needed, and the
 * Domain Lead decides whether that is right.
 */
export const REPAIR_REQUEST_KINDS = [
  'ticket',
  'spec',
  'docs',
  'conflict',
  'config',
  'authorization',
  'refactor',
  'branch',
] as const

/** Kind of repair one request asks for. */
export type RepairRequestKind = (typeof REPAIR_REQUEST_KINDS)[number]

/** Lifecycle state of one repair request. */
export const REPAIR_REQUEST_STATUSES = ['open', 'accepted', 'rejected', 'stale'] as const

/** Lifecycle state of one repair request. */
export type RepairRequestStatus = (typeof REPAIR_REQUEST_STATUSES)[number]

/** Every status a Workspace Domain Lead may settle an `open` request to. */
export const REPAIR_REQUEST_SETTLED_STATUSES = ['accepted', 'rejected', 'stale'] as const

/** A status a Workspace Domain Lead may settle an `open` request to. */
export type RepairRequestSettledStatus = (typeof REPAIR_REQUEST_SETTLED_STATUSES)[number]

/** The role that may create / refresh an `open` request. */
export const REPAIR_REQUEST_OPEN_ROLE = 'portfolio-controller' as const

/** The role that may settle a request. */
export const REPAIR_REQUEST_SETTLE_ROLE = 'workspace-planning' as const

/** Who is writing the ledger. */
export interface RepairRequestActor {
  /** The caller's role, never inferred from a free-form string. */
  role: typeof REPAIR_REQUEST_OPEN_ROLE | typeof REPAIR_REQUEST_SETTLE_ROLE
  /** Exact Session id of the acting Host Session. */
  sessionId: string
}

/** Longest plain-language title accepted for one repair request's human text. */
export const REPAIR_REQUEST_HUMAN_TITLE_LIMIT = 120

/** Longest single line accepted for each of the four written lines. */
export const REPAIR_REQUEST_HUMAN_LINE_LIMIT = 600

/**
 * The human-facing text a repair request may carry
 * (human-friendly-notifications/06).
 *
 * It is written by the Portfolio Controller, never derived from `phenomenon` or
 * `evidence`: one plain-language title plus exactly four lines. The title and
 * lines are the entire body of the human notification of an open `major`
 * request, so no internal directory, ticket id, Worker id, UUID, raw error or
 * tool name has to be hidden from them.
 *
 * Since notification-experience/08 it may also carry the structured `options`
 * and `recommendedOptionId` defined by notification-experience/07, beside the
 * title and four lines. They are data for the decision card only: the message
 * body stays the written title and four lines, and a legacy block without them
 * reads and notifies exactly as before.
 */
export interface RepairRequestHumanText {
  /** Human-readable title; the notification heading. */
  title: string
  /** Line 1: what the person must decide. */
  decide: string
  /** Line 2: why this needs the person now. */
  whyNow: string
  /** Line 3: the controller's recommendation. */
  recommendation: string
  /** Line 4: how the person can reply (at most three options). */
  howToReply: string
  /**
   * Optional structured choices (2–3 concrete options, shared 07 shape).
   * Absent on legacy blocks and never inferred for them.
   */
  options?: HumanDecisionOption[]
  /** Optional stable id of the recommended option within `options`. */
  recommendedOptionId?: string
  /**
   * Starts at 1; increments only when one of the five written values, any
   * structured option or the recommendation changes.
   */
  version: number
}

/** One structured repair request. */
export interface RepairRequest {
  /** Stable id, also the key in `requests`. */
  id: string
  /** Canonical Workspace root the request belongs to. */
  workspace: string
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** Feature-qualified Task id (`<feature>/<NN>`) or the exact ticket reference. */
  task: string
  kind: RepairRequestKind
  risk: RepairRequestRisk
  status: RepairRequestStatus
  /** What the controller observed, in its own words. */
  phenomenon: string
  /** Evidence the Domain Lead can check (paths, logs, ticket entries). */
  evidence: string
  /** Suggested action; the Domain Lead decides whether to follow it. */
  suggestion: string
  /** When this request was first created or last refreshed by the controller. */
  createdAt: string
  /** Exact Session id of the Portfolio Controller that requested it. */
  requestedBy: string
  /** When the owning Domain Lead settled it. */
  settledAt?: string
  /** Exact Session id of the owning Domain Lead that settled it. */
  settledBy?: string
  /** Resolution or rejection reason written by the Domain Lead. */
  resolution?: string
  /** Optional evidence reference (path, commit or link) recorded with the settlement. */
  reference?: string
  /**
   * Attribution category. Absent or `''` means unclassified: never inferred and
   * never counted by an aggregation read.
   */
  cause?: CauseValue
  /**
   * Files or modules this request touches, used to find earlier records by
   * write scope. Absent means unknown and is read as an empty list.
   */
  files?: string[]
  /**
   * The controller's written human-facing title and four lines. Absent means
   * the request carries no human text, so an open `major` request produces no
   * human notification (a routine request never does, with or without it).
   */
  human?: RepairRequestHumanText
  /**
   * Ticket id or check name this class of problem was converted into, filled by
   * the Domain Lead when settling. Absent means "not yet governed": any
   * non-empty value retires the whole class from the check-candidate list, it
   * is the `已由 X 修复` clause injection B reads, and it is never inferred.
   */
  convertedTo?: string
}

/** Entire plugin-owned repair-request ledger. */
export interface RepairRequestState {
  version: 1
  requests: Record<string, RepairRequest>
}

/** Absolute path of this plugin's repair-request ledger. */
export function repairRequestStatePath(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'repair-requests.json')
}

/** Stable repair-request failure codes. */
export type RepairRequestErrorCode =
  | 'invalid-request'
  | 'not-controller'
  | 'not-planning-session'
  | 'wrong-workspace-planning-session'
  | 'request-not-found'
  | 'illegal-transition'

/** Typed repair-request failure with a readable reason. */
export class RepairRequestError extends HarnessError {
  /**
   * @param code - stable machine code.
   * @param message - human-readable reason.
   * @param details - optional structured facts.
   */
  constructor(
    override readonly code: RepairRequestErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(`${message} [${code}]`, code)
    this.name = 'RepairRequestError'
  }
}

/**
 * The dedupe key of the ledger: a repeat with the same four facts refreshes the
 * existing `open` request instead of adding a row.
 * @param workspace - canonical Workspace root.
 * @param feature - feature directory name.
 * @param task - ticket the request names.
 * @param kind - repair kind.
 * @returns a stable key for the four facts.
 */
export function repairRequestKey(
  workspace: string,
  feature: string,
  task: string,
  kind: string,
): string {
  return JSON.stringify([workspace, feature, task, kind])
}

function requireText(value: unknown, field: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') {
    throw new RepairRequestError('invalid-request', `${field} must be a non-empty string`)
  }
  return text
}

/**
 * Validate one repair-request kind.
 * @param value - raw kind from a model call.
 * @returns the canonical kind.
 */
export function normalizeRepairRequestKind(value: unknown): RepairRequestKind {
  const kind = requireText(value, 'kind')
  if (!(REPAIR_REQUEST_KINDS as readonly string[]).includes(kind)) {
    throw new RepairRequestError(
      'invalid-request',
      `Unknown repair-request kind ${JSON.stringify(kind)}. Supported kinds: ${REPAIR_REQUEST_KINDS.join(', ')}.`,
      { kinds: [...REPAIR_REQUEST_KINDS] },
    )
  }
  return kind as RepairRequestKind
}

/**
 * Validate one repair-request risk tier.
 * @param value - raw risk from a model call.
 * @returns the canonical risk tier.
 */
export function normalizeRepairRequestRisk(value: unknown): RepairRequestRisk {
  const risk = requireText(value, 'risk')
  if (!(REPAIR_REQUEST_RISKS as readonly string[]).includes(risk)) {
    throw new RepairRequestError(
      'invalid-request',
      `Unknown repair-request risk ${JSON.stringify(risk)}. Supported risks: ${REPAIR_REQUEST_RISKS.join(', ')}.`,
      { risks: [...REPAIR_REQUEST_RISKS] },
    )
  }
  return risk as RepairRequestRisk
}

/** Legal cause values re-exported for callers that render the legal set. */
export { REPAIR_CAUSES }
export type { CauseAggregation, CauseAggregationOptions, CauseValue, RepairCause }

/**
 * Validate a repair-request cause, mapping the shared attribution error onto the
 * repair-request error code. Missing / empty values stay unclassified.
 * @param value - raw cause from a model call.
 * @returns the canonical cause or `''`.
 */
function normalizeRepairCauseInput(value: unknown): CauseValue {
  try {
    return normalizeCause(value)
  } catch (error) {
    if (error instanceof CauseAttributionError) {
      throw new RepairRequestError('invalid-request', error.message, error.details)
    }
    throw error
  }
}

/**
 * Validate a repair-request files list, mapping the shared attribution error
 * onto the repair-request error code.
 * @param value - raw files list from a model call.
 * @returns a de-duplicated path list, never undefined.
 */
function normalizeRepairFilesInput(value: unknown): string[] {
  if (value === undefined) return []
  try {
    return normalizeCauseFiles(value)
  } catch (error) {
    if (error instanceof CauseAttributionError) {
      throw new RepairRequestError('invalid-request', error.message, error.details)
    }
    throw error
  }
}

function normalizeSettledStatus(value: unknown): RepairRequestSettledStatus {
  const status = requireText(value, 'status')
  if (!(REPAIR_REQUEST_SETTLED_STATUSES as readonly string[]).includes(status)) {
    throw new RepairRequestError(
      'invalid-request',
      `A Domain Lead may settle a repair request only as ${REPAIR_REQUEST_SETTLED_STATUSES.join(', ')}; `
        + `got ${JSON.stringify(status)}. The controller creates only open requests.`,
      { statuses: [...REPAIR_REQUEST_SETTLED_STATUSES] },
    )
  }
  return status as RepairRequestSettledStatus
}

/** Input for creating or refreshing one repair request. */
export interface CreateRepairRequestInput {
  workspace: string
  feature: string
  task: string
  kind: string
  risk: string
  phenomenon: string
  evidence?: string
  suggestion?: string
  /**
   * Optional attribution category: environment, definition, code, race, other,
   * or empty for unclassified. Unknown values are rejected.
   */
  cause?: string
  /** Files or modules involved; an explicit empty list is legal. */
  files?: string[]
  /**
   * Optional human-facing title + four lines
   * (human-friendly-notifications/06). The five values are required together
   * and are never inferred from `phenomenon` / `evidence`. Omitting the whole
   * block is legal for every risk tier; only an open `major` request that has
   * it produces a human notification, and a routine request never notifies.
   */
  human?: RepairRequestHumanTextInput
  actor: RepairRequestActor
  now?: number
}

/** Raw written values supplied by the controller for one repair request. */
export interface RepairRequestHumanTextInput {
  /** The five values are all-or-nothing; a missing one is refused readably. */
  title: string | undefined
  decide: string | undefined
  whyNow: string | undefined
  recommendation: string | undefined
  howToReply: string | undefined
  /**
   * Optional structured choices for a major request (notification-experience/08).
   * Validated by the shared 07 rules; omitting them keeps the legacy four-line
   * contract and never invents an option or a recommendation.
   */
  options?: readonly HumanDecisionOption[]
  /** Optional stable id of the recommended option; must name one of `options`. */
  recommendedOptionId?: string
}

/** Result of creating or refreshing one repair request. */
export interface CreateRepairRequestResult {
  request: RepairRequest
  /** True when a new row was added; false when the existing open row was refreshed. */
  created: boolean
}

function assertOpenWriter(actor: RepairRequestActor): void {
  if (actor.role !== REPAIR_REQUEST_OPEN_ROLE) {
    throw new RepairRequestError(
      'not-controller',
      'Only the Portfolio Controller Session may create or refresh an open repair request. '
        + 'A Workspace Domain Lead may only settle one as accepted, rejected or stale.',
    )
  }
  requireText(actor.sessionId, 'requestedBy')
}

/**
 * Validate one written value of a repair request's human notification.
 * @param value - raw value supplied by the caller.
 * @param field - readable field name used in the refusal.
 * @param limit - maximum number of characters.
 * @returns the trimmed single line.
 */
function requireHumanLine(value: unknown, field: string, limit: number): string {
  if (typeof value !== 'string') {
    throw new RepairRequestError(
      'invalid-request',
      `A repair request's human notification requires ${field}: write humanTitle, humanDecide, humanWhyNow, `
        + 'humanRecommendation and humanHowToReply together.',
    )
  }
  const text = value.trim()
  if (text === '') {
    throw new RepairRequestError(
      'invalid-request',
      `A repair request's human notification requires a non-empty ${field}.`,
    )
  }
  if (/[\r\n]/u.test(text)) {
    throw new RepairRequestError(
      'invalid-request',
      `The ${field} of a repair request's human notification must be one line; the message is a title plus `
        + 'four lines.',
    )
  }
  if (Array.from(text).length > limit) {
    throw new RepairRequestError(
      'invalid-request',
      `The ${field} of a repair request's human notification is longer than ${limit} characters.`,
      { field, limit },
    )
  }
  return text
}

/**
 * Validate the optional structured choices of one repair request with the
 * shared 07 rules, mapping the shared refusal onto the repair-request code.
 * @param options - raw structured options, or undefined for the legacy shape.
 * @param recommendedOptionId - raw recommended option id, when provided.
 * @returns the normalized selection fields, empty when no options were given.
 */
function normalizeRepairSelectionInput(
  options: readonly HumanDecisionOption[] | undefined,
  recommendedOptionId: string | undefined,
): HumanDecisionSelection {
  try {
    return normalizeHumanDecisionOptions(options, recommendedOptionId)
  } catch (error) {
    if (error instanceof HumanDecisionError) {
      throw new RepairRequestError('invalid-request', error.message, error.details)
    }
    throw error
  }
}

/** Whether two normalized selections are the same structured choices. */
function sameRepairSelection(
  existing: Pick<RepairRequestHumanText, 'options' | 'recommendedOptionId'>,
  selection: HumanDecisionSelection,
): boolean {
  return JSON.stringify(existing.options ?? null) === JSON.stringify(selection.options ?? null)
    && existing.recommendedOptionId === selection.recommendedOptionId
}

/**
 * Normalize the written title and four lines of one repair request.
 *
 * The version starts at 1 and increments only when one of the five values,
 * any structured option (id, label, role or consequence) or the recommended
 * option changes, so re-writing the same content never re-notifies while a
 * real update notifies exactly once more. Options are optional and validated
 * by the shared 07 rules; omitting them on a legacy block stores no `options`
 * key at all.
 * @param input - the five written values.
 * @param existing - the block already stored on an open request, when there is one.
 * @returns the validated block with its version.
 */
export function normalizeRepairRequestHuman(
  input: RepairRequestHumanTextInput,
  existing?: RepairRequestHumanText,
): RepairRequestHumanText {
  const title = requireHumanLine(input.title, 'humanTitle', REPAIR_REQUEST_HUMAN_TITLE_LIMIT)
  const decide = requireHumanLine(input.decide, 'humanDecide', REPAIR_REQUEST_HUMAN_LINE_LIMIT)
  const whyNow = requireHumanLine(input.whyNow, 'humanWhyNow', REPAIR_REQUEST_HUMAN_LINE_LIMIT)
  const recommendation = requireHumanLine(
    input.recommendation,
    'humanRecommendation',
    REPAIR_REQUEST_HUMAN_LINE_LIMIT,
  )
  const howToReply = requireHumanLine(input.howToReply, 'humanHowToReply', REPAIR_REQUEST_HUMAN_LINE_LIMIT)
  const text = { title, decide, whyNow, recommendation, howToReply }
  const selection = normalizeRepairSelectionInput(input.options, input.recommendedOptionId)
  if (existing === undefined) return { ...text, ...selection, version: 1 }
  const changed = existing.title !== title
    || existing.decide !== decide
    || existing.whyNow !== whyNow
    || existing.recommendation !== recommendation
    || existing.howToReply !== howToReply
    || !sameRepairSelection(existing, selection)
  return { ...text, ...selection, version: changed ? existing.version + 1 : existing.version }
}

/**
 * Read one stored human block without ever throwing.
 *
 * A missing or incomplete block means "no human text": the observation then
 * produces no message at all. A hand-edited short line is therefore dropped
 * instead of being reported with a partial, possibly technical excerpt.
 * @param value - stored value.
 * @returns the complete block, or undefined.
 */
function readStoredHumanText(value: unknown): RepairRequestHumanText | undefined {
  if (!isRecord(value)) return undefined
  const title = storedHumanLine(value.title, REPAIR_REQUEST_HUMAN_TITLE_LIMIT)
  const decide = storedHumanLine(value.decide, REPAIR_REQUEST_HUMAN_LINE_LIMIT)
  const whyNow = storedHumanLine(value.whyNow, REPAIR_REQUEST_HUMAN_LINE_LIMIT)
  const recommendation = storedHumanLine(value.recommendation, REPAIR_REQUEST_HUMAN_LINE_LIMIT)
  const howToReply = storedHumanLine(value.howToReply, REPAIR_REQUEST_HUMAN_LINE_LIMIT)
  const version = value.version
  if (title === undefined
    || decide === undefined
    || whyNow === undefined
    || recommendation === undefined
    || howToReply === undefined
    || typeof version !== 'number'
    || !Number.isInteger(version)
    || version < 1) {
    return undefined
  }
  // Structured options are read through the same shared validation as a write.
  // A hand-edited invalid selection degrades the whole block to "no human
  // text", so it can neither crash the ledger read nor reach the notification
  // adapter with a duplicate role or a dangling recommendation.
  let selection: HumanDecisionSelection
  try {
    selection = normalizeHumanDecisionOptions(
      value.options as readonly HumanDecisionOption[] | undefined,
      value.recommendedOptionId as string | undefined,
    )
  } catch (error) {
    if (error instanceof HumanDecisionError) return undefined
    throw error
  }
  return { title, decide, whyNow, recommendation, howToReply, ...selection, version }
}

function storedHumanLine(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.replace(/\s+/gu, ' ').trim()
  return text === '' || Array.from(text).length > limit ? undefined : text
}

/**
 * The complete human-facing text of one repair request, when it has one.
 *
 * This is the read side the notification observer uses: it never falls back to
 * `phenomenon`, `evidence` or any other technical field, so a `major` request
 * without a written block can never produce a notification with a raw excerpt.
 * @param request - a stored repair request.
 * @returns the written block, or undefined when the request has none.
 */
export function readRepairRequestHuman(request: RepairRequest): RepairRequestHumanText | undefined {
  return readStoredHumanText(request.human)
}

/**
 * Create one open repair request, or refresh the existing open row with the same
 * `(workspace, feature, task, kind)` key. Only the Portfolio Controller may call
 * this.
 * @param state - ledger state mutated in place.
 * @param input - the request facts and the writing controller.
 * @returns the stored request and whether it was newly created.
 */
export function requestRepair(
  state: RepairRequestState,
  input: CreateRepairRequestInput,
): CreateRepairRequestResult {
  assertOpenWriter(input.actor)
  const workspace = requireText(input.workspace, 'workspace')
  const feature = requireText(input.feature, 'feature')
  const task = requireText(input.task, 'task')
  const kind = normalizeRepairRequestKind(input.kind)
  const risk = normalizeRepairRequestRisk(input.risk)
  const phenomenon = requireText(input.phenomenon, 'phenomenon')
  const evidence = typeof input.evidence === 'string' ? input.evidence.trim() : ''
  const suggestion = typeof input.suggestion === 'string' ? input.suggestion.trim() : ''
  const cause = normalizeRepairCauseInput(input.cause)
  const files = normalizeRepairFilesInput(input.files)
  // Structured options are a major-request contract only (notification-
  // experience/08): a routine request never carries them and never notifies,
  // so supplying them is refused readably instead of being silently dropped.
  if (risk === 'routine'
    && (input.human?.options !== undefined || input.human?.recommendedOptionId !== undefined)) {
    throw new RepairRequestError(
      'invalid-request',
      'A routine repair request cannot carry structured options or a recommendedOptionId; '
        + 'options belong to a major request with the written human title and four lines.',
    )
  }
  const at = new Date(input.now ?? Date.now()).toISOString()
  const key = repairRequestKey(workspace, feature, task, kind)
  const existing = Object.values(state.requests).find(request => (
    request.status === 'open' && repairRequestKey(
      request.workspace,
      request.feature,
      request.task,
      request.kind,
    ) === key
  ))
  if (existing !== undefined) {
    existing.phenomenon = phenomenon
    existing.evidence = evidence
    existing.suggestion = suggestion
    existing.createdAt = at
    // Attribution follows the newest observation when it is given. An omitted
    // cause or files list leaves the stored value untouched, so refreshing a
    // request never silently erases a classification a person supplied.
    if (input.cause !== undefined) existing.cause = cause
    if (input.files !== undefined) existing.files = files
    // Human text follows the same rule: an omitted block keeps the stored one
    // (so a routine refresh never erases the title a person is reading), while
    // a supplied block is validated and versioned against what is stored.
    if (input.human !== undefined) {
      existing.human = normalizeRepairRequestHuman(input.human, existing.human)
    }
    // Risk is not part of the dedupe key. Never let a major request be hidden
    // behind an earlier routine row: escalation is safe, downgrade is not.
    if (risk === 'major' && existing.risk === 'routine') existing.risk = 'major'
    return { request: existing, created: false }
  }
  const human = input.human === undefined ? undefined : normalizeRepairRequestHuman(input.human)
  const request: RepairRequest = {
    id: randomUUID(),
    workspace,
    feature,
    task,
    kind,
    risk,
    status: 'open',
    phenomenon,
    evidence,
    suggestion,
    createdAt: at,
    requestedBy: input.actor.sessionId,
    cause,
    files,
    ...(human === undefined ? {} : { human }),
  }
  state.requests[request.id] = request
  return { request, created: true }
}

/** Input for settling one repair request. */
export interface SettleRepairRequestInput {
  /** Id of the request to settle. */
  id: string
  /** accepted / rejected / stale. */
  status: string
  /** The acting Workspace Domain Lead. */
  actor: RepairRequestActor
  /** The owning Workspace record's `planningSessionId`, read by the caller. */
  workspaceMainSessionId: string | undefined
  /** Resolution or rejection reason. */
  resolution?: string
  /** Optional evidence reference (path, commit or link) recorded with the settlement. */
  reference?: string
  /**
   * Optional conversion pointer filled at settlement: the ticket number or
   * check name this class is governed by. An empty string clears it.
   */
  convertedTo?: string
  now?: number
}

/**
 * Validate a conversion pointer. An absent or empty value means "not
 * converted"; anything else must be one single-line ticket reference or check
 * name, so the pointer can never smuggle a second line into a ledger row.
 * @param value - raw `convertedTo` supplied by a caller.
 * @returns the trimmed pointer, or `''` for "not converted".
 */
function normalizeConvertedTo(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') {
    throw new RepairRequestError(
      'invalid-request',
      `convertedTo must be a single-line ticket reference or check name; got ${JSON.stringify(value)}.`,
    )
  }
  const convertedTo = value.trim()
  if (/[\r\n]/u.test(convertedTo)) {
    throw new RepairRequestError(
      'invalid-request',
      `convertedTo must be a single-line ticket reference or check name; got ${JSON.stringify(value)}.`,
    )
  }
  return convertedTo
}

/**
 * Write or clear the conversion pointer on one stored request.
 * @param request - request mutated in place.
 * @param value - raw pointer; empty clears the field.
 */
function applyConvertedTo(request: RepairRequest, value: unknown): void {
  const convertedTo = normalizeConvertedTo(value)
  if (convertedTo === '') delete request.convertedTo
  else request.convertedTo = convertedTo
}

/**
 * Require the acting Session to be the Workspace's recorded Domain Lead. The
 * same authority guards settling a request and recording that its class was
 * converted to a check.
 * @param request - the request being changed, for the readable refusal.
 * @param actor - the acting role and Session id.
 * @param workspaceMainSessionId - the owning Workspace record's plan Session.
 * @returns the acting Session id.
 */
function assertOwningDomainLead(
  request: RepairRequest,
  actor: RepairRequestActor,
  workspaceMainSessionId: string | undefined,
): string {
  if (actor.role !== REPAIR_REQUEST_SETTLE_ROLE) {
    throw new RepairRequestError(
      'not-planning-session',
      'Only the owning Workspace Domain Lead may settle a repair request. '
        + 'The Portfolio Controller creates open requests only.',
    )
  }
  const sessionId = requireText(actor.sessionId, 'settledBy')
  const planningSessionId = typeof workspaceMainSessionId === 'string'
    ? workspaceMainSessionId.trim()
    : ''
  if (planningSessionId === '' || planningSessionId !== sessionId) {
    throw new RepairRequestError(
      'wrong-workspace-planning-session',
      `Workspace ${request.workspace} is planned by Session ${planningSessionId === '' ? 'none' : planningSessionId}, `
        + `not ${sessionId}; only the owning Workspace Domain Lead may settle its repair requests.`,
      { workspace: request.workspace, planningSessionId },
    )
  }
  return sessionId
}

/**
 * Settle one open repair request as accepted / rejected / stale. Only the
 * owning Workspace Domain Lead may call this: the actor must be a
 * Domain Lead role whose exact Session id is the Workspace record's
 * `planningSessionId`. Terminal requests are never reopened.
 * @param state - ledger state mutated in place.
 * @param input - the request id, target status and acting Domain Lead.
 * @returns the settled request.
 */
export function settleRepairRequest(
  state: RepairRequestState,
  input: SettleRepairRequestInput,
): RepairRequest {
  const request = state.requests[input.id]
  if (request === undefined) {
    throw new RepairRequestError('request-not-found', `No repair request ${JSON.stringify(input.id)} is recorded.`)
  }
  const sessionId = assertOwningDomainLead(request, input.actor, input.workspaceMainSessionId)
  const status = normalizeSettledStatus(input.status)
  // Validate the pointer before mutating anything, so a refused settle leaves
  // the in-memory request exactly as it was.
  const convertedTo = input.convertedTo === undefined ? undefined : normalizeConvertedTo(input.convertedTo)
  if (request.status !== 'open') {
    throw new RepairRequestError(
      'illegal-transition',
      `Repair request ${request.id} is already ${request.status}; only open -> accepted / rejected / stale `
        + `is legal, and a terminal request is never reopened.`,
      { from: request.status, to: status },
    )
  }
  request.status = status
  request.settledAt = new Date(input.now ?? Date.now()).toISOString()
  request.settledBy = sessionId
  if (typeof input.resolution === 'string' && input.resolution.trim() !== '') {
    request.resolution = input.resolution.trim()
  }
  if (typeof input.reference === 'string' && input.reference.trim() !== '') {
    request.reference = input.reference.trim()
  }
  if (convertedTo !== undefined) {
    if (convertedTo === '') delete request.convertedTo
    else request.convertedTo = convertedTo
  }
  return request
}

/**
 * Read one stored `convertedTo` value without ever throwing. A missing,
 * blank or non-string value means "not governed"; a multi-line value degrades
 * to one readable line instead of making the ledger unreadable.
 * @param value - stored value.
 * @returns the one-line ticket id or check name, or undefined.
 */
export function readConvertedTo(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.replace(/\s+/gu, ' ').trim()
  return text === '' ? undefined : text
}

/**
 * Every open major request, optionally narrowed to one Workspace. These are the
 * rows a need_you read surfaces as needing human approval; nothing here is an
 * execution instruction.
 * @param state - ledger state.
 * @param workspace - optional canonical Workspace root filter.
 * @returns open major requests in ledger order.
 */
export function openMajorRepairRequests(
  state: RepairRequestState,
  workspace?: string,
): RepairRequest[] {
  return Object.values(state.requests).filter(request => (
    request.status === 'open'
    && request.risk === 'major'
    && (workspace === undefined || request.workspace === workspace)
  ))
}

/**
 * Every request touching one exact file or module path, newest first.
 *
 * This is the read side of "has this write scope been repaired before?"; the
 * lookup is exact after separator normalisation and never guesses.
 * @param requests - ledger records.
 * @param file - file or module path.
 * @returns matching records, newest first.
 */
export function repairRequestsByFile(
  requests: readonly RepairRequest[],
  file: string,
): RepairRequest[] {
  return recordsByFile(requests, file)
    .slice()
    .sort((left, right) => (
      right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id)
    ))
}

/** The same `cause` + identical files must occur this many times to become a check candidate. */
export const CHECK_CANDIDATE_THRESHOLD = 3

/** One repair request that contributed to a check-candidate class. */
export interface CheckCandidateSource {
  /** Id of the contributing repair request. */
  requestId: string
  /** Ticket the request names. */
  ticket: string
  /** Feature directory the request belongs to. */
  feature: string
  /** When that request was first created or last refreshed. */
  at: string
}

/**
 * One read-only "this keeps happening, turn it into a check" row.
 *
 * A row is a class, not a record: it groups every repair request of one
 * Workspace that carries the same `cause` and the same set of files. A class
 * enters the list on its third occurrence and leaves it as soon as any member
 * carries a non-empty `convertedTo`.
 */
export interface CheckCandidate {
  /** Canonical Workspace root; classes never mix across Workspaces. */
  workspace: string
  /** The shared attribution category. */
  cause: RepairCause
  /** The shared files, canonicalised, de-duplicated and sorted. */
  files: string[]
  /** How many requests belong to the class. */
  count: number
  /** The contributing requests, newest first. */
  sources: CheckCandidateSource[]
  /** Newest `createdAt` in the class. */
  latestAt: string
}

/** Optional filters for one check-candidate read. */
export interface CheckCandidateOptions {
  /** Only return rows of this Workspace root. */
  workspace?: string
}

/** Canonical class identity for the files list: normalised, de-duplicated, sorted. */
function canonicalClassFiles(files: readonly string[] | undefined): string[] {
  const canonical = new Set<string>()
  for (const file of readCauseFiles(files)) {
    const path = normalizeCausePath(file)
    if (path !== '') canonical.add(path)
  }
  return [...canonical].sort()
}

interface CheckCandidateGroup {
  workspace: string
  cause: RepairCause
  files: string[]
  count: number
  sources: CheckCandidateSource[]
  latestAt: string
  converted: boolean
}

/**
 * Aggregate repair requests into check candidates.
 *
 * The grouping key is `(workspace, cause, canonical files)`: file order and
 * duplicates do not matter, while a different file set stays a different class
 * even under the same cause. Unclassified requests (empty `cause`) never form a
 * class. A class is returned only when it has at least
 * {@link CHECK_CANDIDATE_THRESHOLD} members and no member carries a non-empty
 * `convertedTo`; filling the conversion pointer on one member therefore retires
 * the whole class.
 *
 * This is a pure read: it neither mutates the records nor writes anything.
 * @param requests - repair requests, typically `Object.values(state.requests)`.
 * @param options - optional Workspace filter.
 * @returns check-candidate rows, largest and newest first.
 */
export function checkCandidates(
  requests: Iterable<RepairRequest>,
  options: CheckCandidateOptions = {},
): CheckCandidate[] {
  const workspaceFilter = typeof options.workspace === 'string' ? options.workspace.trim() : ''
  const groups = new Map<string, CheckCandidateGroup>()
  for (const request of requests) {
    const workspace = typeof request.workspace === 'string' ? request.workspace.trim() : ''
    if (workspace === '') continue
    if (workspaceFilter !== '' && workspace !== workspaceFilter) continue
    const cause = readCause(request.cause)
    if (cause === UNCLASSIFIED_CAUSE) continue
    const files = canonicalClassFiles(request.files)
    const key = JSON.stringify([workspace, cause, files])
    let group = groups.get(key)
    if (group === undefined) {
      group = { workspace, cause, files, count: 0, sources: [], latestAt: '', converted: false }
      groups.set(key, group)
    }
    group.count += 1
    if (readConvertedTo(request.convertedTo) !== undefined) group.converted = true
    const at = typeof request.createdAt === 'string' ? request.createdAt : ''
    group.sources.push({
      requestId: request.id,
      ticket: request.task,
      feature: request.feature,
      at,
    })
    if (at !== '' && (group.latestAt === '' || at > group.latestAt)) group.latestAt = at
  }
  const rows: CheckCandidate[] = []
  for (const group of groups.values()) {
    if (group.converted) continue
    if (group.count < CHECK_CANDIDATE_THRESHOLD) continue
    group.sources.sort((left, right) => (
      right.at.localeCompare(left.at) || left.requestId.localeCompare(right.requestId)
    ))
    rows.push({
      workspace: group.workspace,
      cause: group.cause,
      files: group.files,
      count: group.count,
      sources: group.sources,
      latestAt: group.latestAt,
    })
  }
  rows.sort((left, right) => (
    right.count - left.count
    || right.latestAt.localeCompare(left.latestAt)
    || left.cause.localeCompare(right.cause)
    || left.files.join('\u0000').localeCompare(right.files.join('\u0000'))
    || left.workspace.localeCompare(right.workspace)
  ))
  return rows
}

/** Input for recording that a class of cause has been converted to a check or ticket. */
export interface ConvertRepairRequestInput {
  /** Id of any request in the class. */
  id: string
  /**
   * Ticket number or check name this class is now governed by; an empty string
   * clears the pointer. Must be a single-line value.
   */
  convertedTo: string
  /** The acting Workspace Domain Lead. */
  actor: RepairRequestActor
  /** The owning Workspace record's `planningSessionId`, read by the caller. */
  workspaceMainSessionId: string | undefined
}

/**
 * Record (or clear) the conversion pointer of one repair request.
 *
 * `convertedTo` is the only credential that a recurring `(cause, files)` class
 * has been governed: once any member carries a non-empty value the class leaves
 * the check-candidate list. The pointer may be written on an open or settled
 * request, but only by the owning Workspace Domain Lead, and it never changes
 * the request's status.
 * @param state - ledger state mutated in place.
 * @param input - the request id, the pointer and the acting Domain Lead.
 * @returns the updated request.
 */
export function convertRepairRequest(
  state: RepairRequestState,
  input: ConvertRepairRequestInput,
): RepairRequest {
  const request = state.requests[input.id]
  if (request === undefined) {
    throw new RepairRequestError('request-not-found', `No repair request ${JSON.stringify(input.id)} is recorded.`)
  }
  assertOwningDomainLead(request, input.actor, input.workspaceMainSessionId)
  applyConvertedTo(request, input.convertedTo)
  return request
}

function emptyState(): RepairRequestState {
  return { version: 1, requests: {} }
}

function unsupported(target: string): Error {
  return new Error(`superagent-workbench: repair-request state at ${target} has an unsupported shape`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertStoredRecord(id: string, value: unknown, target: string): void {
  if (!isRecord(value)) throw unsupported(target)
  if (value.id !== id
    || typeof value.workspace !== 'string'
    || typeof value.feature !== 'string'
    || typeof value.task !== 'string'
    || typeof value.kind !== 'string'
    || !(REPAIR_REQUEST_KINDS as readonly string[]).includes(value.kind)
    || typeof value.risk !== 'string'
    || !(REPAIR_REQUEST_RISKS as readonly string[]).includes(value.risk)
    || typeof value.status !== 'string'
    || !(REPAIR_REQUEST_STATUSES as readonly string[]).includes(value.status)
    || typeof value.phenomenon !== 'string'
    || typeof value.evidence !== 'string'
    || typeof value.suggestion !== 'string'
    || typeof value.createdAt !== 'string'
    || typeof value.requestedBy !== 'string') {
    throw unsupported(target)
  }
}

/**
 * Serialized, atomic read-modify-write access to the repair-request ledger.
 */
export class RepairRequestStore {
  private tail = Promise.resolve()

  /** Read the ledger without creating the file. */
  async read(): Promise<RepairRequestState> {
    const target = repairRequestStatePath()
    let raw
    try {
      raw = await readFile(target, 'utf8')
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return emptyState()
      }
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(raw) as Partial<RepairRequestState> | null
    } catch {
      throw new Error(`superagent-workbench: repair-request state at ${target} is not valid JSON`)
    }
    if (!isRecord(parsed)
      || parsed.version !== 1
      || !isRecord(parsed.requests)) {
      throw unsupported(target)
    }
    const requests: Record<string, RepairRequest> = {}
    for (const [id, record] of Object.entries(parsed.requests)) {
      assertStoredRecord(id, record, target)
      // Reading is forgiving on attribution only: a hand-edited or newer
      // ledger may carry an unknown cause, and degrading that one record to
      // unclassified must not make the whole ledger unreadable.
      const stored = record as unknown as Record<string, unknown>
      const request: RepairRequest = {
        ...(record as unknown as RepairRequest),
        cause: readCause(stored.cause),
        files: readCauseFiles(stored.files),
      }
      // Never leave an explicit `undefined` key: the model-facing tool output
      // must stay lossless JSON, the same way an absent field always has.
      const convertedTo = readConvertedTo(stored.convertedTo)
      if (convertedTo === undefined) delete request.convertedTo
      else request.convertedTo = convertedTo
      // The written human block is optional and read forgivingly: an
      // incomplete hand-edited block means "no human text" (so no message is
      // produced) instead of making the whole ledger unreadable.
      const human = readStoredHumanText(stored.human)
      if (human === undefined) delete request.human
      else request.human = human
      requests[id] = request
    }
    return { version: 1, requests }
  }

  /**
   * Read the ledger and aggregate classified records by cause.
   * @param options - optional workspace and files filters.
   * @returns the classified total and non-zero per-cause counts.
   */
  async aggregate(options: CauseAggregationOptions = {}): Promise<CauseAggregation> {
    const state = await this.read()
    return aggregateCauseCounts(Object.values(state.requests), options)
  }

  /**
   * Read the ledger and return every request touching one exact path, newest
   * first.
   * @param file - file or module path.
   * @returns matching records.
   */
  async byFile(file: string): Promise<RepairRequest[]> {
    const state = await this.read()
    return repairRequestsByFile(Object.values(state.requests), file)
  }

  /**
   * Read the ledger and return the check candidates: classes of one Workspace
   * whose `cause` + files recur at least three times and have not been
   * converted. Read-only: it never creates or rewrites the ledger.
   * @param options - optional Workspace filter.
   * @returns check-candidate rows.
   */
  async checkCandidates(options: CheckCandidateOptions = {}): Promise<CheckCandidate[]> {
    const state = await this.read()
    return checkCandidates(Object.values(state.requests), options)
  }

  /**
   * Run one state mutation exclusively and persist it when the callback
   * settles. A callback that throws leaves the file unchanged.
   */
  run<T>(mutate: (state: RepairRequestState) => Promise<T>): Promise<T> {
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

  /** Write the ledger atomically. */
  private async write(state: RepairRequestState): Promise<void> {
    const target = repairRequestStatePath()
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
}
