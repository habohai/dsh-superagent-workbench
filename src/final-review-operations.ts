/**
 * Overall code review and human closeout for one completed Superagent feature.
 *
 * The review is allowed only after every Task ticket in the feature is `done`
 * and carries T13's integration record. It runs at most once per completed
 * Task set: the Domain Lead or the feature's run orchestrator may perform it
 * directly and record the result, or dispatch a read-only auxiliary subagent
 * through the official subagent runtime with read-only tool restrictions. The
 * auxiliary reviewer is never a formal Worker and gets no Task ticket. Findings
 * never fake a pass: they become new Task tickets (or stay as unresolved items
 * for the human). This module never writes implementation, opens a PR, pushes,
 * or merges a trunk branch.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type { SessionPromptRequest } from '@deepseek-ai/dsh-api-session-controller'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { agentModelOptions } from './agent-model.js'
import { DeliverySummaryStore } from './delivery-notes.js'
import { FinalReviewStore, finalReviewStateKey } from './final-review.js'
import type {
  FinalReviewRecord,
  FinalReviewVerdict,
  FinalReviewerKind,
} from './final-review.js'
import { createFeatureStateOperations } from './feature-state.js'
import type { RetroLedgerStore } from './retro-ledger.js'
import {
  createExternalIssueCloseOperations,
  listCloseableExternalIssues,
} from './external-issue-operations.js'
import type {
  ExternalIssueCloseOperations,
  ExternalIssueCloseOutcome,
  ExternalIssueCloseSelection,
} from './external-issue-operations.js'
import type { GitRunner } from './git-runner.js'
import type { TrackerPlatform } from './issue-tracker.js'
import { TICKET_DOCS_DOMAINS, isBugKind } from './task-tickets.js'
import { clearOrchestratorFailures, workbenchSubagentAgentPreset } from './orchestrator.js'
import { notifyFeatureChanged } from './notification-observer.js'
import { hostLanguage } from './host-language.js'
import { findLateDependencyHints, partitionFinalisedTasks } from './task-operations.js'
import type { LateDependencyHint, TaskOperations, TaskView } from './task-operations.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import { inspectWorkspaceLayout } from './workspace-layout.js'
import { REVIEWER_READ_ONLY_TOOLS } from './worker-policy.js'
import { parseFinalAssistantJsonOutput } from './worker-report.js'
import type { WorkerPolicyRegistry } from './worker-policy.js'
import { WorkspaceRunStore, workspaceRunStateKey } from './workspace-run.js'
import type { WorkspaceRunRecord } from './workspace-run.js'
import { convergeRunAfterReviewPass, reviewPassConvergesRun } from './workspace-run/run-state.js'
import { RunGrantStore, revokeRunGrant } from './run-grant.js'
import { createDeliverySummaryWake } from './planning-wakeup.js'
import type { DeliverySummaryWake } from './planning-wakeup.js'

/** Stable failure codes before a review can be recorded. */
export type FinalReviewErrorCode =
  | 'invalid-request'
  | 'invalid-feature'
  | 'invalid-review'
  | 'invalid-verdict'
  | 'invalid-reviewer'
  | 'invalid-pr'
  | 'invalid-finding-task'
  | 'no-tasks'
  | 'no-finalised-tasks'
  | 'tasks-not-done'
  | 'task-not-integrated'
  | 'review-already-recorded'
  | 'workspace-changed'

/** Typed overall-review failure. */
export class FinalReviewError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable reason.
   * @param details - optional structured facts.
   */
  constructor(
    readonly code: FinalReviewErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'FinalReviewError'
  }
}

/**
 * One finding-derived Task draft supplied with a review result.
 *
 * A review-generated ticket is a normal Task ticket, so it must carry the
 * same mandatory fields as any other: `docsDomain` (one or more of the six
 * documentation domains), `writeScope` (the repository-relative paths the
 * Task may write, which become the Task Packet's writablePaths) and
 * `acceptance` (the `## 验收` checklist). Missing or malformed values are
 * rejected before anything is written; they are never guessed.
 */
export interface FinalReviewFindingTaskInput {
  title: string
  whatToBuild?: string
  docsDomain: string[]
  writeScope: string[]
  acceptance: string[]
}

/** Input for recording a review performed by the Domain Lead or the run orchestrator. */
export interface FinalReviewRecordInput {
  agent: Agent
  feature: string
  reviewer?: string
  verdict: FinalReviewVerdict
  summary: string
  findings?: string[]
  findingTasks?: FinalReviewFindingTaskInput[]
  pr?: string
  signal?: AbortSignal
}

/** Input for reading the review/closeout state of a feature. */
export interface FinalReviewStatusInput {
  agent: Agent
  feature: string
  signal?: AbortSignal
}

/** Input for dispatching a read-only auxiliary reviewer. */
export interface FinalReviewAuxiliaryInput {
  agent: Agent
  feature: string
  reviewer?: string
  pr?: string
  focus?: string
  signal?: AbortSignal
}

/** Review state exposed to the tool, without internal fields. */
export interface FinalReviewSummary {
  reviewer: string
  reviewerKind: FinalReviewerKind
  verdict: FinalReviewVerdict
  summary: string
  findings: string[]
  findingTaskIds: string[]
  reviewedTaskIds: string[]
  cycle: number
  recordedAt: string
  file: string
  referenceTaskId: string
  referenceExecution?: number
  reviewerSessionId?: string
  pr?: string
}

/** Compact Task facts included in the review/closeout view. */
export interface FinalReviewTaskSummary {
  id: string
  title: string
  execution: string
  file: string
  integrated: boolean
  /** False for a draft: it is not part of the current reviewable Task set. */
  finalised: boolean
}

/** One draft Task excluded from the overall review, listed in the closeout. */
export interface FinalReviewExcludedDraft {
  id: string
  /** The ticket number shown in the file name (`01`, `06`, ...). */
  number: string
  title: string
  file: string
  /** One sentence saying why it was excluded and that it took no part. */
  reason: string
}

/** One still-unrepaired bug ticket listed in the closeout. */
export interface FinalReviewUnrepairedBug {
  id: string
  title: string
  /** Original Task the regression points at, when the ticket records one. */
  regressionOf?: string
}

/** One external issue attached to a locally fixed bug ticket. */
export interface FinalReviewCloseableIssue {
  /** Feature-qualified local ticket id the issue is attached to. */
  task: string
  platform: TrackerPlatform
  ownerRepo: string
  number: string
  url: string
}

/** Human-readable closeout at run end. */
export interface FinalReviewCloseout {
  message: string
  completedTasks: Array<{ id: string; title: string; file: string }>
  unresolved: string[]
  preservedWorktrees: string[]
  preservedBranches: string[]
  nextActions: string[]
  /**
   * Draft (unfinalised) Task tickets excluded from this review, each with its
   * number and a sentence saying it did not take part. Empty when every ticket
   * is finalised. These never block the review, but the closeout must list them.
   */
  excludedDrafts: FinalReviewExcludedDraft[]
  /** Bug tickets of this feature that are not fixed yet; listed once, not nagged per ticket. */
  unrepairedBugs: FinalReviewUnrepairedBug[]
  /** External issues whose local bug ticket is done; closing needs explicit human authorization. */
  closeableExternalIssues: FinalReviewCloseableIssue[]
}

/** Read-only status/closeout result. */
export interface FinalReviewStatusResult {
  workspace: string
  feature: string
  allDone: boolean
  reviewable: boolean
  reviewStale: boolean
  /**
   * Finalised Task ids that are not done or not integrated: the real
   * "unfinished" gate, draft ids never appear here.
   */
  unfinishedTaskIds: string[]
  /** Draft Task ids excluded from this review: the separate "unfinalised" gate. */
  unfinalisedTaskIds: string[]
  tasks: FinalReviewTaskSummary[]
  review?: FinalReviewSummary
  closeout: FinalReviewCloseout
  message: string
}

/** Result of recording a review. */
export interface FinalReviewRecordResult extends FinalReviewStatusResult {
  alreadyRecorded: boolean
  changed: boolean
  createdTaskIds: string[]
  /**
   * Read-only late-dependency reminders for the finding Tasks this record
   * created: one per new ticket that still has unfinished regression/acceptance
   * candidates whose Blocked by does not name it yet. Empty when none; absent
   * from idempotent / failed auxiliary results, which created no ticket.
   */
  lateDependencyHints?: LateDependencyHint[]
}

/** Outcome of an auxiliary-reviewer dispatch. */
export type FinalReviewAuxiliaryOutcome =
  | 'recorded'
  | 'already-recorded'
  | 'invalid-report'
  | 'launch-failed'

/** Result of an auxiliary-reviewer dispatch. */
export interface FinalReviewAuxiliaryResult extends FinalReviewRecordResult {
  outcome: FinalReviewAuxiliaryOutcome
  reviewerSessionId?: string
}

/** Input for the explicitly authorized external issue close. */
export interface FinalReviewCloseIssuesInput {
  agent: Agent
  feature: string
  /** Only these issues, selected by the human from the closeout, are closed. */
  issues?: readonly ExternalIssueCloseSelection[]
  /** True only when the human explicitly approved the whole closeable batch. */
  closeAllCloseable?: boolean
  signal?: AbortSignal
}

/** Result of the explicitly authorized external issue close plus the refreshed closeout. */
export interface FinalReviewCloseIssuesResult extends FinalReviewStatusResult {
  authorized: boolean
  changed: boolean
  externalClose: {
    outcomes: ExternalIssueCloseOutcome[]
    message: string
  }
}

/** Operations exposed through the review tool and reusable by the run loop. */
export interface FinalReviewOperations {
  status(input: FinalReviewStatusInput): Promise<FinalReviewStatusResult>
  record(input: FinalReviewRecordInput): Promise<FinalReviewRecordResult>
  auxiliary(input: FinalReviewAuxiliaryInput): Promise<FinalReviewAuxiliaryResult>
  closeIssues(input: FinalReviewCloseIssuesInput): Promise<FinalReviewCloseIssuesResult>
}

/** Structured result the read-only auxiliary reviewer returns. */
export const AUXILIARY_REVIEW_JSON_SCHEMA: ObjectJsonSchema = {
  type: 'object',
  properties: {
    verdict: {
      type: 'string',
      enum: ['pass', 'findings'],
      description: 'pass only when there are no findings; findings requires at least one finding.',
    },
    summary: {
      type: 'string',
      description: 'Short human-readable review conclusion.',
    },
    findings: {
      type: 'array',
      items: { type: 'string' },
      description: 'Concrete review findings; empty only for a pass.',
    },
    findingTasks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          whatToBuild: { type: 'string' },
          docsDomain: {
            type: 'array',
            items: { type: 'string', enum: [...TICKET_DOCS_DOMAINS] },
            description: 'Required: one or more of runs, tasks, portfolio, verify, repos, client. Written as the ticket **Docs domain:** line.',
          },
          writeScope: {
            type: 'array',
            items: { type: 'string' },
            description: 'Required: repository-relative paths (for example src/client/run-activity.tsx) the Task may write. Written as the ticket **写范围：** line; these become the Task Packet writablePaths.',
          },
          acceptance: {
            type: 'array',
            items: { type: 'string' },
            description: 'Required: the acceptance checklist written as the ticket ## 验收 section.',
          },
        },
        required: ['title', 'docsDomain', 'writeScope', 'acceptance'],
        additionalProperties: false,
      },
      description: 'Optional new Task drafts that turn findings into follow-up Tasks. Each draft must carry docsDomain, writeScope and acceptance; a draft missing them is refused instead of creating an incomplete ticket.',
    },
  },
  required: ['verdict', 'summary', 'findings'],
  additionalProperties: false,
}

interface NormalizedFindingTask {
  title: string
  whatToBuild: string
  docsDomain: string[]
  writeScope: string[]
  acceptance: string[]
}

interface NormalizedReview {
  reviewer: string
  verdict: FinalReviewVerdict
  summary: string
  findings: string[]
  findingTasks: NormalizedFindingTask[]
  pr?: string
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isEnoent(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
}

function normalizeFeature(input: string): string {
  const feature = typeof input === 'string' ? input.trim() : ''
  if (feature === ''
    || feature === '.'
    || feature === '..'
    || feature.startsWith('.')
    || feature.includes('/')
    || feature.includes('\\')
    || feature.includes('\0')) {
    throw new FinalReviewError(
      'invalid-feature',
      `Invalid feature name ${JSON.stringify(input)}. Use the directory name under .scratch/.`,
    )
  }
  return feature
}

function oneLine(value: string): string {
  return value.replace(/\s*\r?\n\s*/gu, ' ').trim()
}

function normalizeSafeToken(value: string, fallback: string, field: string, code: FinalReviewErrorCode): string {
  const raw = typeof value === 'string' ? value.trim() : ''
  const token = raw === '' ? fallback : raw
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,99}$/u.test(token)) {
    throw new FinalReviewError(
      code,
      `${field} ${JSON.stringify(value)} must be a safe single path segment (letters, digits, dot, underscore, hyphen).`,
    )
  }
  return token
}

function normalizeFindings(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    throw new FinalReviewError('invalid-review', 'findings must be an array of strings.')
  }
  return value.map((entry, index) => {
    if (typeof entry !== 'string') {
      throw new FinalReviewError('invalid-review', `findings[${index}] must be a string.`)
    }
    const text = entry.trim()
    if (text === '') {
      throw new FinalReviewError('invalid-review', `findings[${index}] must be a non-empty string.`)
    }
    return text
  })
}

function normalizeFindingDocsDomains(value: unknown, index: number): string[] {
  if (value === undefined) {
    throw new FinalReviewError(
      'invalid-finding-task',
      `findingTasks[${index}].docsDomain is required: list at least one Docs domain (${TICKET_DOCS_DOMAINS.join(', ')}).`,
    )
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new FinalReviewError(
      'invalid-finding-task',
      `findingTasks[${index}].docsDomain must be a non-empty array naming one or more of ${TICKET_DOCS_DOMAINS.join(', ')}.`,
    )
  }
  const domains: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new FinalReviewError(
        'invalid-finding-task',
        `findingTasks[${index}].docsDomain entries must be non-empty strings.`,
      )
    }
    for (const token of entry.split(/[,，;；、/\s]+/u)) {
      const normalized = token.trim().toLowerCase()
      if (normalized === '') continue
      if (!(TICKET_DOCS_DOMAINS as readonly string[]).includes(normalized)) {
        throw new FinalReviewError(
          'invalid-finding-task',
          `findingTasks[${index}].docsDomain names unknown domain ${JSON.stringify(token)}; use one of ${TICKET_DOCS_DOMAINS.join(', ')}.`,
        )
      }
      if (!domains.includes(normalized)) domains.push(normalized)
    }
  }
  if (domains.length === 0) {
    throw new FinalReviewError(
      'invalid-finding-task',
      `findingTasks[${index}].docsDomain must name one or more of ${TICKET_DOCS_DOMAINS.join(', ')}.`,
    )
  }
  return domains
}

/**
 * Normalize one finding-task write-scope path. The value must be a clean
 * repository-relative path the ticket parser will keep: a leading `./` is
 * dropped, but absolute, parent-traversing, whitespace, hidden, glob-shaped
 * and slash-less tokens are rejected so the derived Task Packet never ignores
 * a path silently.
 */
function normalizeFindingWriteScopePath(raw: string): string | undefined {
  let value = raw.trim().replace(/\\/gu, '/')
  while (value.startsWith('./')) value = value.slice(2)
  value = value.replace(/\/{2,}/gu, '/')
  if (value === '' || value === '.' || /\s|\0/u.test(value)) return undefined
  if (value.startsWith('/') || value.startsWith('~') || value.startsWith('.')) return undefined
  if (/^[A-Za-z]:\//u.test(value)) return undefined
  if (value.includes('://') || /[*?[\]{}]/u.test(value)) return undefined
  if (!value.includes('/')) return undefined
  if (value.split('/').includes('..')) return undefined
  return value
}

function normalizeFindingWriteScope(value: unknown, index: number): string[] {
  if (value === undefined) {
    throw new FinalReviewError(
      'invalid-finding-task',
      `findingTasks[${index}].writeScope is required: list at least one repository-relative path so the Task Packet covers the files the ticket mentions.`,
    )
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new FinalReviewError(
      'invalid-finding-task',
      `findingTasks[${index}].writeScope must be a non-empty array of repository-relative paths (for example "src/client/run-activity.tsx").`,
    )
  }
  const paths: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') {
      throw new FinalReviewError(
        'invalid-finding-task',
        `findingTasks[${index}].writeScope entries must be strings.`,
      )
    }
    const path = normalizeFindingWriteScopePath(entry)
    if (path === undefined) {
      throw new FinalReviewError(
        'invalid-finding-task',
        `findingTasks[${index}].writeScope path ${JSON.stringify(entry)} is not a clean repository-relative path (for example "src/client/run-activity.tsx").`,
      )
    }
    if (!paths.includes(path)) paths.push(path)
  }
  return paths
}

function normalizeFindingAcceptance(value: unknown, index: number): string[] {
  if (value === undefined) {
    throw new FinalReviewError(
      'invalid-finding-task',
      `findingTasks[${index}].acceptance is required: list at least one criterion for the ticket's ## 验收 section.`,
    )
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new FinalReviewError(
      'invalid-finding-task',
      `findingTasks[${index}].acceptance must be a non-empty array of acceptance criteria.`,
    )
  }
  const items: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') {
      throw new FinalReviewError(
        'invalid-finding-task',
        `findingTasks[${index}].acceptance entries must be strings.`,
      )
    }
    const text = oneLine(entry)
    if (text === '') {
      throw new FinalReviewError(
        'invalid-finding-task',
        `findingTasks[${index}].acceptance entries must be non-empty strings.`,
      )
    }
    if (!items.includes(text)) items.push(text)
  }
  return items
}

function normalizeFindingTasks(value: unknown): NormalizedFindingTask[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    throw new FinalReviewError('invalid-finding-task', 'findingTasks must be an array of Task drafts.')
  }
  return value.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new FinalReviewError('invalid-finding-task', `findingTasks[${index}] must be an object.`)
    }
    const raw = entry as {
      title?: unknown
      whatToBuild?: unknown
      docsDomain?: unknown
      writeScope?: unknown
      acceptance?: unknown
    }
    const title = typeof raw.title === 'string' ? oneLine(raw.title) : ''
    if (title === '') {
      throw new FinalReviewError('invalid-finding-task', `findingTasks[${index}].title must be a non-empty string.`)
    }
    if (raw.whatToBuild !== undefined && typeof raw.whatToBuild !== 'string') {
      throw new FinalReviewError('invalid-finding-task', `findingTasks[${index}].whatToBuild must be a string when provided.`)
    }
    const whatToBuild = typeof raw.whatToBuild === 'string' && raw.whatToBuild.trim() !== ''
      ? raw.whatToBuild.trim()
      : title
    const docsDomain = normalizeFindingDocsDomains(raw.docsDomain, index)
    const writeScope = normalizeFindingWriteScope(raw.writeScope, index)
    const acceptance = normalizeFindingAcceptance(raw.acceptance, index)
    return { title, whatToBuild, docsDomain, writeScope, acceptance }
  })
}

function normalizeReview(input: {
  reviewer?: unknown
  verdict?: unknown
  summary?: unknown
  findings?: unknown
  findingTasks?: unknown
  pr?: unknown
  defaultReviewer: string
}): NormalizedReview {
  const verdict = input.verdict
  if (verdict !== 'pass' && verdict !== 'findings') {
    throw new FinalReviewError(
      'invalid-verdict',
      'verdict must be "pass" or "findings". A review never claims pass without a verdict.',
    )
  }
  if (typeof input.summary !== 'string' || input.summary.trim() === '') {
    throw new FinalReviewError('invalid-review', 'summary must be a non-empty string.')
  }
  const summary = input.summary.trim()
  const findings = normalizeFindings(input.findings)
  const findingTasks = normalizeFindingTasks(input.findingTasks)
  if (verdict === 'pass' && findings.length > 0) {
    throw new FinalReviewError('invalid-review', 'A pass review cannot carry findings; use verdict "findings".')
  }
  if (verdict === 'findings' && findings.length === 0) {
    throw new FinalReviewError('invalid-review', 'A findings review must list at least one finding; never fake a pass.')
  }
  if (verdict === 'pass' && findingTasks.length > 0) {
    throw new FinalReviewError('invalid-review', 'A pass review cannot create finding Tasks.')
  }
  const reviewer = normalizeSafeToken(
    typeof input.reviewer === 'string' ? input.reviewer : '',
    input.defaultReviewer,
    'reviewer',
    'invalid-reviewer',
  )
  const pr = input.pr === undefined || input.pr === ''
    ? undefined
    : normalizeSafeToken(String(input.pr), '', 'pr', 'invalid-pr')
  return {
    reviewer,
    verdict,
    summary,
    findings,
    findingTasks,
    ...(pr === undefined ? {} : { pr }),
  }
}

function requestFingerprint(review: NormalizedReview): string {
  return JSON.stringify({
    reviewer: review.reviewer,
    verdict: review.verdict,
    summary: review.summary,
    findings: review.findings,
    findingTasks: review.findingTasks.map(task => ({
      title: task.title,
      whatToBuild: task.whatToBuild,
      docsDomain: task.docsDomain,
      writeScope: task.writeScope,
      acceptance: task.acceptance,
    })),
    pr: review.pr ?? null,
  })
}

function isIntegrated(task: TaskView): boolean {
  return task.executionEntries.some(entry => (
    entry.status === 'done' && entry.reference === `integration:${task.id}`
  ))
}

interface TaskReadiness {
  /** The current Task set: every finalised ticket, drafts excluded. */
  finalised: TaskView[]
  /** Draft tickets: visible, listed in the closeout, never blocking the review. */
  drafts: TaskView[]
  allReady: boolean
  nonDone: TaskView[]
  notIntegrated: TaskView[]
}

function taskReadiness(tasks: readonly TaskView[]): TaskReadiness {
  // The overall-review gate agrees with the ready frontier: a draft is not
  // part of the current Task set, so it cannot make the gate "not ready". It
  // stays in `drafts` so the closeout can list it explicitly.
  const { finalised: finalisedAll, drafts } = partitionFinalisedTasks(tasks)
  // A dropped ticket is a human decision to cancel it, not unfinished work:
  // it is no longer part of the current Task set and takes no part in the
  // overall review, exactly like a draft.
  const finalised = finalisedAll.filter(task => task.execution !== 'dropped')
  const nonDone = finalised.filter(task => task.execution !== 'done')
  const notIntegrated = finalised.filter(task => task.execution === 'done' && !isIntegrated(task))
  return {
    finalised,
    drafts,
    allReady: finalised.length > 0 && nonDone.length === 0 && notIntegrated.length === 0,
    nonDone,
    notIntegrated,
  }
}

/**
 * Guidance for finalising drafts, shared by every closeout `nextActions`
 * branch (a leftover draft, every ticket still draft, and review-generated
 * finding Tasks still draft) and the all-draft review refusal. A draft is
 * finalised only through the Domain Lead's marked native `ask_user_question`
 * explicit decision question; finalising moves `draft` to `pending` only and is
 * never run authorization, and persistent human decisions keep their own entry.
 */
function finalisationDecisionGuidance(ticketIds: readonly string[]): string {
  const listed = ticketIds.join(', ')
  return 'use the native ask_user_question explicit decision question whose header carries [DL-DECISION] '
    + '(or an accepted localized marker at the start of the header); the question lists the tickets to finalise this round '
    + `(${listed}) and offers at least the options 「定稿」 and 「先放着」. `
    + 'Only after the human explicitly selects or answers 「定稿」 may the Domain Lead call superagent_task action set_execution with state pending for each listed ticket; '
    + 'choosing 「先放着」, silence, a skip, an unanswered or timed-out question, or time passing is not consent, and until then those tickets stay draft. '
    + 'Finalising only moves draft to pending and is separate from run authorization: the finalisation question never includes /workspace-dispatch, a dispatch choice, or an authorization question, '
    + 'and persistent human decisions still go through superagent_task action request_human_decision or the existing Feishu authorization/decision cards, never through the finalisation question.'
}

function requireReviewReady(tasks: readonly TaskView[], feature: string, readiness: TaskReadiness): void {
  if (tasks.length === 0) {
    throw new FinalReviewError(
      'no-tasks',
      `Feature ${JSON.stringify(feature)} has no Task tickets; the overall review only runs after Tasks are done and integrated.`,
      { feature },
    )
  }
  if (readiness.finalised.length === 0) {
    // Every ticket is still draft: this is "nothing finalised to review", a
    // different refusal from "some Task is unfinished". Saying "unfinished
    // Task" here would contradict draft's own semantics.
    throw new FinalReviewError(
      'no-finalised-tasks',
      `Feature ${JSON.stringify(feature)} has no finalised Task tickets: all ${readiness.drafts.length} ticket(s) are still draft `
        + `(${readiness.drafts.map(task => `${task.id} (${task.execution})`).join(', ')}). `
        + 'A draft is not part of the current Task set and does not take part in the overall review. '
        + `Do not finalise a draft on your own: the Domain Lead must ${finalisationDecisionGuidance(readiness.drafts.map(task => task.id))} `
        + 'Then complete and integrate the finalised Task before requesting the review.',
      { feature, draftTaskIds: readiness.drafts.map(task => task.id) },
    )
  }
  if (readiness.nonDone.length > 0) {
    throw new FinalReviewError(
      'tasks-not-done',
      `The overall review requires every finalised Task in feature ${JSON.stringify(feature)} to be done and integrated. `
        + `Not done: ${readiness.nonDone.map(task => `${task.id} (${task.execution})`).join(', ')}.`,
      { feature, notDone: readiness.nonDone.map(task => task.id) },
    )
  }
  if (readiness.notIntegrated.length > 0) {
    throw new FinalReviewError(
      'task-not-integrated',
      `The overall review requires every done finalised Task in feature ${JSON.stringify(feature)} to carry an integration record. `
        + `Not integrated: ${readiness.notIntegrated.map(task => task.id).join(', ')}.`,
      { feature, notIntegrated: readiness.notIntegrated.map(task => task.id) },
    )
  }
}

function sameIdSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const sortedLeft = [...left].sort()
  const sortedRight = [...right].sort()
  return sortedLeft.every((value, index) => value === sortedRight[index])
}

function reviewSummary(record: FinalReviewRecord): FinalReviewSummary {
  return {
    reviewer: record.reviewer,
    reviewerKind: record.reviewerKind,
    verdict: record.verdict,
    summary: record.summary,
    findings: [...record.findings],
    findingTaskIds: [...record.findingTaskIds],
    reviewedTaskIds: [...record.reviewedTaskIds],
    cycle: record.cycle,
    recordedAt: record.recordedAt,
    file: record.file,
    referenceTaskId: record.referenceTaskId,
    ...(record.referenceExecution === undefined ? {} : { referenceExecution: record.referenceExecution }),
    ...(record.reviewerSessionId === undefined ? {} : { reviewerSessionId: record.reviewerSessionId }),
    ...(record.pr === undefined ? {} : { pr: record.pr }),
  }
}

function taskSummary(task: TaskView): FinalReviewTaskSummary {
  return {
    id: task.id,
    title: task.title,
    execution: task.execution,
    file: task.file,
    integrated: isIntegrated(task),
    finalised: task.execution !== 'draft',
  }
}

function completionTime(task: TaskView): string {
  let latest = ''
  for (const entry of task.executionEntries) {
    if (entry.status !== 'done' || entry.reference !== `integration:${task.id}`) continue
    if (typeof entry.time === 'string' && entry.time > latest) latest = entry.time
  }
  return latest
}

function lastCompletedTask(tasks: readonly TaskView[]): TaskView | undefined {
  const done = tasks.filter(task => task.execution === 'done')
  if (done.length === 0) return undefined
  return [...done].sort((left, right) => {
    const time = completionTime(left).localeCompare(completionTime(right))
    if (time !== 0) return time
    return Number(left.number) - Number(right.number)
  }).at(-1)
}

function taskNumber(fileName: string): number {
  const match = /^(\d+)-/u.exec(fileName)
  return match === null ? 0 : Number(match[1])
}

function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 60)
  return slug === '' ? 'finding' : slug
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (isEnoent(error)) return false
    throw error
  }
}

async function writeAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  await writeFile(temporary, content, 'utf8')
  await rename(temporary, path)
}

function reviewFileRelativePath(feature: string, reviewer: string, pr: string | undefined): string {
  return pr === undefined
    ? `.scratch/${feature}/reviews/${reviewer}.md`
    : `docs/pr/${pr}/review-${reviewer}.md`
}

function reviewSection(input: {
  feature: string
  reviewer: string
  reviewerKind: FinalReviewerKind
  verdict: FinalReviewVerdict
  summary: string
  findings: readonly string[]
  findingTaskIds: readonly string[]
  reviewedTaskIds: readonly string[]
  cycle: number
  recordedAt: string
  reviewerSessionId?: string
}): string {
  const lines = [
    `<!-- superagent-review: feature=${input.feature} cycle=${input.cycle} reviewer=${input.reviewer} -->`,
    '',
    `## Review cycle ${input.cycle} — ${input.recordedAt}`,
    '',
    `- **Feature:** ${input.feature}`,
    `- **Reviewer:** ${input.reviewer}`,
    `- **Reviewer Kind:** ${input.reviewerKind}`,
    `- **Verdict:** ${input.verdict}`,
    `- **Reviewed Tasks:** ${input.reviewedTaskIds.length === 0 ? 'none' : input.reviewedTaskIds.join(', ')}`,
    `- **Findings:** ${input.findings.length === 0 ? 'none' : input.findings.length}`,
    `- **Finding Tasks:** ${input.findingTaskIds.length === 0 ? 'none' : input.findingTaskIds.join(', ')}`,
    ...(input.reviewerSessionId === undefined ? [] : [`- **Reviewer Session:** ${input.reviewerSessionId}`]),
    '',
    input.summary,
    '',
    '### Findings',
    '',
    ...(input.findings.length === 0 ? ['No findings.'] : input.findings.map(finding => `- ${finding}`)),
  ]
  return lines.join('\n')
}

async function appendReviewFile(
  root: string,
  relativePath: string,
  feature: string,
  reviewer: string,
  cycle: number,
  section: string,
): Promise<void> {
  const target = join(root, relativePath)
  let existing: string | undefined
  try {
    existing = await readFile(target, 'utf8')
  } catch (error) {
    if (!isEnoent(error)) throw error
  }
  if (existing !== undefined) {
    if (existing.includes(`<!-- superagent-review: feature=${feature} cycle=${cycle} reviewer=`)) {
      return
    }
    const prefix = existing.endsWith('\n') ? existing : `${existing}\n`
    await writeAtomic(target, `${prefix}\n${section}\n`)
    return
  }
  await writeAtomic(target, `# Final review — ${reviewer}\n\n${section}\n`)
}

async function createFindingTasks(
  root: string,
  feature: string,
  cycle: number,
  drafts: readonly NormalizedFindingTask[],
): Promise<Array<{ id: string; title: string; file: string }>> {
  if (drafts.length === 0) return []
  const directory = join(root, '.scratch', feature, 'issues')
  let entries: string[]
  try {
    entries = await readdir(directory)
  } catch (error) {
    if (isEnoent(error)) entries = []
    else throw error
  }
  let next = entries.reduce((max, name) => Math.max(max, taskNumber(name)), 0) + 1
  const created: Array<{ id: string; title: string; file: string }> = []
  for (const draft of drafts) {
    let fileName = ''
    let number = next
    for (;;) {
      fileName = `${String(number).padStart(2, '0')}-${slugify(draft.title)}.md`
      if (!await fileExists(join(directory, fileName))) break
      number += 1
    }
    next = number + 1
    const label = String(number).padStart(2, '0')
    const writeScope = draft.writeScope.map(path => `\`${path}\``).join('、')
    const content = [
      `# ${label}: ${draft.title}`,
      '',
      `**What to build:** ${draft.whatToBuild}`,
      '',
      `**Docs domain:** ${draft.docsDomain.join(', ')}`,
      '',
      `**写范围：** ${writeScope}`,
      '',
      '**Blocked by:** None (can start immediately)',
      '',
      '**Status:** ready-for-agent',
      '',
      '## 验收',
      '',
      ...draft.acceptance.map(item => `- [ ] ${item}`),
      '',
      `Created from the overall code review (cycle ${cycle}) for feature ${feature}.`,
      '',
    ].join('\n')
    const path = join(directory, fileName)
    await mkdir(directory, { recursive: true })
    await writeFile(path, content, { encoding: 'utf8', flag: 'wx' })
    created.push({
      id: `${feature}/${String(number).padStart(2, '0')}`,
      title: draft.title,
      file: `.scratch/${feature}/issues/${fileName}`,
    })
  }
  return created
}

async function listPreservedWorktrees(root: string, feature: string): Promise<string[]> {
  const directory = join(root, '.scratch', feature, 'worktrees')
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (isEnoent(error)) return []
    throw error
  }
  const paths: string[] = []
  const tasks = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  for (const task of tasks) {
    const taskPath = join(directory, task)
    let children: string[] = []
    try {
      children = (await readdir(taskPath, { withFileTypes: true }))
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name)
        .sort()
    } catch (error) {
      if (!isEnoent(error)) throw error
    }
    if (children.length === 0) {
      paths.push(`.scratch/${feature}/worktrees/${task}`)
    } else {
      for (const child of children) paths.push(`.scratch/${feature}/worktrees/${task}/${child}`)
    }
  }
  return paths
}

async function listPreservedBranches(
  root: string,
  feature: string,
  git: GitRunner,
  signal: AbortSignal | undefined,
  warnings: string[],
): Promise<string[]> {
  let layout
  try {
    layout = await inspectWorkspaceLayout(root)
  } catch (error) {
    warnings.push(`Could not inspect the Workspace layout for preserved branches: ${errorText(error)}`)
    return []
  }
  const branches = new Set<string>()
  for (const repo of layout.repos) {
    if (!repo.listed || !repo.isWorktree) continue
    try {
      const result = await git.run(
        ['branch', '--list', `task/${feature}/*`, '--format=%(refname:short)'],
        { cwd: repo.path, ...(signal === undefined ? {} : { signal }) },
      )
      for (const line of result.stdout.split(/\r?\n/u)) {
        const branch = line.trim()
        if (branch !== '') branches.add(branch)
      }
    } catch (error) {
      warnings.push(`Could not list preserved task branches for repository ${repo.slot}: ${errorText(error)}`)
    }
  }
  return [...branches].sort()
}

interface CloseoutInput {
  workspace: string
  feature: string
  tasks: readonly TaskView[]
  review?: FinalReviewRecord
  runRecord?: WorkspaceRunRecord
  git: GitRunner
  signal?: AbortSignal
  warnings?: string[]
  /**
   * The localized retro due hint, present exactly when the shared Workspace
   * retro read model says `doneSince > 0`. Built by the same helper the
   * status / hygiene reads use; the nextActions entry is that same sentence.
   */
  retroHint?: string
}

async function buildCloseout(input: CloseoutInput): Promise<FinalReviewCloseout> {
  const { workspace: root, feature, tasks, review, runRecord, git } = input
  const warnings = input.warnings ?? []
  const readiness = taskReadiness(tasks)
  const completed = tasks.filter(task => task.execution === 'done')
    .map(task => ({ id: task.id, title: task.title, file: task.file }))
  const unrepairedBugs: FinalReviewUnrepairedBug[] = tasks
    .filter(task => isBugKind(task.kind) && task.execution !== 'done')
    .map(task => ({
      id: task.id,
      title: task.title,
      ...(task.regressionOf === undefined ? {} : { regressionOf: task.regressionOf }),
    }))
  const closeableExternalIssues: FinalReviewCloseableIssue[] = listCloseableExternalIssues(tasks)
    .map(issue => ({
      task: issue.task,
      platform: issue.platform,
      ownerRepo: issue.ownerRepo,
      number: issue.number,
      url: issue.url,
    }))
  // The review's currentness and the ids it covers are the finalised Task set:
  // a draft is not part of it, exactly as on the ready frontier.
  const taskIds = readiness.finalised.map(task => task.id).sort()
  const excludedDrafts: FinalReviewExcludedDraft[] = readiness.drafts.map(task => ({
    id: task.id,
    number: task.number,
    title: task.title,
    file: task.file,
    reason: 'draft; did not take part in this review',
  }))
  const reviewStale = review !== undefined && !sameIdSet(review.reviewedTaskIds, taskIds)
  const preservedWorktrees = await listPreservedWorktrees(root, feature)
  const preservedBranches = await listPreservedBranches(root, feature, git, input.signal, warnings)
  const unresolved: string[] = []
  for (const task of readiness.nonDone) {
    unresolved.push(`${task.id} (${task.title}) is ${task.execution}; the overall review needs every finalised Task done and integrated.`)
  }
  for (const task of readiness.notIntegrated) {
    unresolved.push(`${task.id} is done but has no integration record.`)
  }
  if (review !== undefined) {
    for (const finding of review.findings) unresolved.push(`Review finding: ${finding}`)
    if (reviewStale) {
      const newIds = taskIds.filter(id => !review.reviewedTaskIds.includes(id))
      if (newIds.length > 0) {
        unresolved.push(`Tasks added since the last overall review: ${newIds.join(', ')}.`)
      }
    }
  }
  if (runRecord !== undefined && runRecord.status === 'stopped') {
    const taskPart = runRecord.stopTaskId === undefined ? '' : ` at ${runRecord.stopTaskId}`
    unresolved.push(
      `Last run stopped (${runRecord.stopReason ?? 'unknown'}${taskPart})`
        + `${runRecord.stopMessage === undefined ? '' : `: ${runRecord.stopMessage}`}`,
    )
  }
  if (warnings.length > 0) {
    for (const warning of warnings) unresolved.push(`Warning: ${warning}`)
  }

  const nextActions: string[] = []
  const draftTasks = readiness.drafts
  const draftTaskIds = draftTasks.map(task => task.id)
  const draftAction = draftTasks.length === 0
    ? undefined
    : `Finalise the draft Tasks (${draftTaskIds.join(', ')}) only through the marked explicit decision question: `
      + `the Domain Lead must ${finalisationDecisionGuidance(draftTaskIds)} `
      + 'A draft is outside the current Task set, so it does not take part in the overall review and cannot be dispatched until it is finalised.'
  if (tasks.length === 0) {
    nextActions.push('Create Task tickets and complete them before requesting the overall review.')
  } else if (!readiness.allReady) {
    if (readiness.finalised.length === 0) {
      nextActions.push(
        'The overall review is refused because there are no finalised Task tickets: every ticket is still draft. '
          + `Finalise at least one draft through the marked explicit decision question: the Domain Lead must ${finalisationDecisionGuidance(draftTaskIds)} `
          + 'Then complete and integrate the finalised Task before requesting the review.',
      )
    } else {
      if (draftAction !== undefined) nextActions.push(draftAction)
      const unfinished = readiness.nonDone.map(task => task.id)
        .concat(readiness.notIntegrated.map(task => task.id))
      if (unfinished.length > 0) {
        nextActions.push(
          `Finish or follow up the unfinished Tasks (${unfinished.join(', ')}); `
            + 'the overall review cannot be recorded until every finalised Task is done and integrated.',
        )
      }
    }
    if (review !== undefined && reviewStale) {
      nextActions.push('New Tasks exist since the last overall review; complete them and record a new review cycle.')
    }
  } else {
    // A leftover draft is a next action of its own, even when the finalised
    // Task set itself is ready: the closeout must not hide it.
    if (draftAction !== undefined) nextActions.push(draftAction)
    if (review === undefined) {
      nextActions.push('Perform the single overall code review (Domain Lead, run orchestrator, or read-only auxiliary reviewer) and record it with superagent_review.')
    } else if (reviewStale) {
      nextActions.push('Complete the new Tasks and record the next overall review cycle.')
    } else if (review.verdict === 'findings') {
      nextActions.push(review.findingTaskIds.length > 0
        ? `The new finding Tasks (${review.findingTaskIds.join(', ')}) start as drafts and stay draft until the human explicitly selects or answers 「定稿」 to the marked explicit decision question: the Domain Lead must ${finalisationDecisionGuidance(review.findingTaskIds)} Then complete them and record the next overall review cycle before the final PR/merge.`
        : 'Decide how to resolve the review findings (create Tasks or accept/decline them) before the final PR/merge.')
    } else {
      nextActions.push('The overall review is recorded as pass; decide the final PR and merge yourself.')
    }
  }
  if (preservedWorktrees.length > 0 || preservedBranches.length > 0) {
    nextActions.push('Decide whether to keep or manually clean the preserved worktrees and task branches.')
  }
  if (unrepairedBugs.length > 0) {
    nextActions.push('Decide whether to fix the unrepaired bug tickets listed above.')
  }
  if (closeableExternalIssues.length > 0) {
    nextActions.push(
      'The closeable external issues stay open until you explicitly authorize closing them with superagent_review close_issues '
        + '(selected issues, or the whole closeable batch).',
    )
  }
  if (input.retroHint !== undefined) nextActions.push(input.retroHint)
  nextActions.push('Final PR/merge remains the human\'s decision; the plugin did not open a PR, push, or merge a trunk branch.')

  const convergence = runRecord?.convergence
  const lines = [
    `Closeout for feature ${feature}:`,
    `Completed Tasks (${completed.length}): ${completed.length === 0 ? 'none' : completed.map(task => `${task.id} — ${task.title}`).join('; ')}.`,
    ...(excludedDrafts.length === 0 ? [] : [
      `Excluded draft Tasks (${excludedDrafts.length}; not part of the current Task set, so they did not take part in this review):`,
      ...excludedDrafts.map(draft => `- ${draft.id} (${draft.number}) — ${draft.title}: ${draft.reason}.`),
    ]),
    ...(readiness.finalised.length === 0 ? [
      'Review gate: no finalised Task tickets; the overall review is refused with "no finalised Task tickets", not "unfinished Tasks".',
    ] : []),
    ...(convergence === undefined ? [] : [
      `Run record: converged to completed by the overall review pass in cycle ${convergence.reviewCycle} `
        + `at ${convergence.convergedAt} (previous ${convergence.previousStatus}`
        + `${convergence.previousStopReason === undefined ? '' : `: ${convergence.previousStopReason}`}); `
        + 'the historical failure stays on the Task ticket Executions and is not an open item.',
    ]),
    unresolved.length === 0
      ? 'Unresolved: none.'
      : `Unresolved (${unresolved.length}):\n${unresolved.map(item => `- ${item}`).join('\n')}`,
    `Preserved worktrees: ${preservedWorktrees.length === 0 ? 'none' : preservedWorktrees.join(', ')}.`,
    `Preserved branches: ${preservedBranches.length === 0 ? 'none' : preservedBranches.join(', ')}.`,
    ...(unrepairedBugs.length === 0 ? [] : [
      'Unrepaired bug tickets:',
      ...unrepairedBugs.map(bug => (
        `- ${bug.id} — ${bug.title} (Regression of ${bug.regressionOf ?? 'not recorded'})`
      )),
    ]),
    ...(closeableExternalIssues.length === 0 ? [] : [
      'Closeable external issues (closing requires explicit human authorization; nothing was closed):',
      ...closeableExternalIssues.map(issue => (
        `- ${issue.task} — ${issue.platform}:${issue.ownerRepo}#${issue.number} ${issue.url}`
      )),
    ]),
    `Next actions:\n${nextActions.map(action => `- ${action}`).join('\n')}`,
    'Final PR/merge remains the human\'s decision; no PR was created, nothing was pushed, and no trunk branch was merged.',
  ]
  return {
    message: lines.join('\n'),
    completedTasks: completed,
    unresolved,
    preservedWorktrees,
    preservedBranches,
    nextActions,
    excludedDrafts,
    unrepairedBugs,
    closeableExternalIssues,
  }
}

function validateAuxiliaryOutput(value: unknown, defaultReviewer: string): {
  ok: true
  review: NormalizedReview
} | {
  ok: false
  reason: string
} {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: 'the structured review must be an object.' }
  }
  const raw = value as Record<string, unknown>
  try {
    const review = normalizeReview({
      reviewer: defaultReviewer,
      verdict: raw.verdict,
      summary: raw.summary,
      findings: raw.findings,
      findingTasks: raw.findingTasks,
      defaultReviewer,
    })
    return { ok: true, review }
  } catch (error) {
    return { ok: false, reason: errorText(error) }
  }
}

/**
 * Overall-review criterion: evidence from a command that exited 0 while
 * skipping every check is not a verification pass. It is shared by the
 * read-only auxiliary reviewer prompt and exported so a test can pin it.
 */
export const FINAL_REVIEW_ALL_SKIPPED_VERIFICATION_RULE =
  'Verification evidence must come from checks that actually executed. '
  + 'An exit code of 0 whose output reports every check skipped (for example Playwright "8 skipped / 0 passed") '
  + 'is not a verification pass: report verdict "findings" naming the skipped acceptance checks and the missing '
  + 'evidence instead of a pass. When acceptance-critical checks were skipped, require the missing environment or '
  + 'condition to be named; with real pass/fail evidence the normal review applies.'

/**
 * Render the initial prompt of the read-only auxiliary reviewer.
 * @param root - Workspace root.
 * @param feature - feature name.
 * @param tasksNow - all done and integrated Tasks the review covers.
 * @param focus - optional extra focus for the reviewer.
 * @returns the reviewer prompt.
 */
export function auxiliaryReviewPrompt(
  root: string,
  feature: string,
  tasksNow: readonly TaskView[],
  focus: string | undefined,
): string {
  const lines = [
    '# Read-only auxiliary review',
    '',
    `You are the read-only auxiliary reviewer for feature "${feature}" of Superagent Workbench Workspace "${root}".`,
    'You have no Task ticket and you are not a formal Worker. You must not modify any file, Task ticket, Context record, or implementation.',
    'Only read-only tools are available. Do not request, create, push, or merge a PR, and never merge a trunk branch.',
    'Perform the single overall code review on both axes:',
    '- Standards: the repository coding standards and the Workspace documentation conventions.',
    '- Spec: read the feature spec as the contract and check every completed Task against it.',
    FINAL_REVIEW_ALL_SKIPPED_VERIFICATION_RULE,
    '',
    `Spec contract: .scratch/${feature}/spec.md`,
    'Workspace review convention: docs/agents/review.md',
    `Feature Task list (all done and integrated):`,
    ...tasksNow.map(task => `- ${task.id} — ${task.title} (${task.file})`),
    '',
    focus === undefined || focus.trim() === '' ? '' : `Reviewer focus: ${focus.trim()}`,
    'Finish with the read-only review as your final assistant message: the entire message must be one JSON object with verdict (pass or findings), a non-empty summary, findings (empty only for pass), and optional findingTasks that turn findings into follow-up Task drafts; no surrounding prose or code fence. Do not call a tool to submit the review: the JSON is your final assistant text.',
    'Every findingTasks entry must carry docsDomain (one or more of runs, tasks, portfolio, verify, repos, client), writeScope (every repository-relative path the ticket mentions, for example src/client/run-activity.tsx) and acceptance (the checklist items): they become the ticket **Docs domain:** line, **写范围：** line and ## 验收 section. An entry missing any of these is rejected; omit findingTasks instead of guessing.',
    'If anything is wrong, report verdict "findings"; never claim a pass with findings. Do not edit files to fix anything.',
  ]
  return lines.filter((line, index, all) => !(line === '' && all[index - 1] === '')).join('\n')
}

/**
 * Create the overall-review operations bound to the real Host.
 * @param ctx - real Host context providing the official subagent runtime.
 * @param deps - shared Workspace/Task operations, Git runner, Worker policy registry.
 * @returns review and closeout operations for the bound Domain Lead.
 */
export function createFinalReviewOperations(
  ctx: Context,
  deps: {
    workspace: WorkspaceOperations
    tasks: TaskOperations
    git: GitRunner
    policies: WorkerPolicyRegistry
    store?: FinalReviewStore
    runStore?: WorkspaceRunStore
    grants?: RunGrantStore
    /** Retro ledger reader for the nextActions hint; tests inject a ledger. */
    retro?: Pick<RetroLedgerStore, 'read'>
    /** Explicitly authorized external issue close; defaults to the shared close client. */
    externalIssues?: Pick<ExternalIssueCloseOperations, 'close'>
    /**
     * The Domain Lead wake that asks for a missing delivery summary after a
     * passing review; defaults to the Host wake over the plugin delivery-summary
     * file. Tests inject a recorder so no prompt leaves the process.
     */
    deliveryWake?: DeliverySummaryWake
  },
): FinalReviewOperations {
  const { workspace, tasks, git, policies } = deps
  const store = deps.store ?? new FinalReviewStore()
  const runStore = deps.runStore ?? new WorkspaceRunStore()
  const grants = deps.grants ?? new RunGrantStore()
  const externalIssues = deps.externalIssues
    ?? createExternalIssueCloseOperations(ctx, { workspace, tasks })
  // The delivery-summary wake is built from the real Host seams unless a test
  // injects one. It owns the at-most-once decision (durable journal) and the
  // "only when no summary exists" check, so every review re-entry converges on
  // the same single message.
  const deliveryWake = deps.deliveryWake ?? createDeliverySummaryWake({
    workspaces: workspace,
    summaries: new DeliverySummaryStore(),
    runtime: {
      // A live Domain Lead gets a Host-authored follow-up turn; a cold one is
      // resumed behind the ordinary queued prompt, so the wake is never lost.
      followup: (sessionId, message) => {
        const agent = ctx.agents.get(SessionId(sessionId))
        if (agent === undefined) return false
        agent.followup(message)
        return true
      },
      prompt: (request: SessionPromptRequest, signal: AbortSignal) => ctx.sessionController.prompt(
        request,
        signal,
      ),
      warn: (message, detail) => ctx.logger.warn(message, detail),
    },
  })
  const queues = new Map<string, Promise<void>>()
  // The one shared feature-state derivation also owns the retro read model, so
  // the review hint and the status / hygiene `retro` object cannot diverge.
  const featureStates = createFeatureStateOperations(ctx, {
    tasks,
    reviews: store,
    runs: runStore,
    ...(deps.retro === undefined ? {} : { retro: deps.retro }),
  })

  /**
   * The same sentence `superagent_status` carries as `retro.hint`; absent
   * when the Workspace has no due feature. A read failure degrades to no
   * hint instead of failing the review status read.
   */
  async function retroHintFor(agent: Agent, root: string): Promise<string | undefined> {
    try {
      const state = await featureStates.workspace({ agent, workspace: root })
      return state.retro?.hint
    } catch (error) {
      ctx.logger.warn('superagent: reading the retro read model for the review closeout failed: %o', error)
      return undefined
    }
  }

  function runExclusive<T>(root: string, task: () => Promise<T>): Promise<T> {
    const previous = queues.get(root) ?? Promise.resolve()
    const next = previous.then(task, task)
    queues.set(root, next.then(() => undefined, () => undefined))
    return next
  }

  async function locked<T>(
    input: { agent: Agent; signal?: AbortSignal },
    task: (root: string) => Promise<T>,
  ): Promise<T> {
    const root = (await workspace.requireBoundMain({
      agent: input.agent,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })).workspace.root
    return await runExclusive(root, async () => {
      const current = (await workspace.requireBoundMain({
        agent: input.agent,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })).workspace.root
      if (current !== root) {
        throw new FinalReviewError(
          'workspace-changed',
          `The Session's bound Workspace changed from ${root} to ${current} while the review operation was waiting.`,
        )
      }
      return await task(root)
    })
  }

  /**
   * Close the owning run once a review is recorded, when that run is suspended
   * in `waiting-review` (the Host's hard overall-review check). A `pass`
   * verdict completes the run; `findings` makes it `needs-decision` and leaves
   * the decision to the human. The run grant is revoked only here, at this real
   * terminal state. A run that is still `running` (or `waiting-integration`) is
   * left to its own loop; a `completed` run is never reopened.
   *
   * A run whose failure this pass covers is also converged instead of being
   * left behind: `needs-decision` from an earlier findings verdict
   * (`stopReason: review-findings`) and `stopped` on `verification-failed` or
   * `dispatch-failed`. It becomes `completed` with a `convergence` trace
   * (`by: 'review-pass'` plus the review cycle/file and the previous stop
   * fields) and its stop fields are cleared, so no `run-*` row is derived and
   * the closeout no longer reports the historical failure. The list of
   * convergible stop reasons is explicit in `run-state.ts`: a person-initiated
   * stop is never reinterpreted. An uncovered pass review, a findings verdict,
   * or any other stop reason leaves the record alone.
   */
  async function settleRunAfterReview(
    root: string,
    feature: string,
    record: FinalReviewRecord,
    currentTaskIds: readonly string[],
  ): Promise<void> {
    const settled: { grantId?: string } = {}
    const clearFailures = async (): Promise<void> => {
      // A review-settled run (pass -> completed, findings -> needs-decision)
      // is proof that its orchestrator did start and finish the granted run:
      // a stale orchestrator-failure row recorded while it was in flight must
      // not survive. With the blocking waiting-integration wait there is no
      // later wake-driven `start` to perform this clear. It runs before the
      // terminal status is written so a reader of "completed" sees it done.
      try {
        await clearOrchestratorFailures(root, feature)
      } catch (error) {
        ctx.logger.warn('superagent: clearing the orchestrator failure after a recorded review failed: %o', error)
      }
    }
    try {
      await runStore.run(async (state) => {
        const run = state.runs[workspaceRunStateKey(root, feature)]
        if (run === undefined) return
        const at = new Date().toISOString()
        if (run.status === 'needs-decision' || run.status === 'stopped') {
          // The run already reached a terminal failure: an earlier findings
          // verdict left it in needs-decision, or it stopped on a
          // post-integration verification / dispatch failure. A pass review
          // that covers every current Task supersedes that failure, so the
          // record becomes completed with the trace instead of keeping a
          // `run-*` need_you row and a false closeout Unresolved. A record
          // whose reason this pass does not cover is left untouched.
          const outcome = convergeRunAfterReviewPass(run, record, currentTaskIds, at)
          if (!outcome.converged) return
          await clearFailures()
          if (outcome.grantId !== undefined) settled.grantId = outcome.grantId
          return
        }
        if (run.status !== 'waiting-review') return
        await clearFailures()
        run.updatedAt = at
        if (record.verdict === 'pass') {
          run.status = 'completed'
          delete run.stoppedAt
          delete run.stopReason
          delete run.stopTaskId
          delete run.stopMessage
        } else {
          run.status = 'needs-decision'
          run.stoppedAt = at
          run.stopReason = 'review-findings'
          run.stopMessage = `The overall review for feature ${feature} recorded findings in ${record.file}. `
            + 'The run is not complete and needs a human decision; no Task ticket was created automatically.'
        }
        if (run.grantId !== undefined) settled.grantId = run.grantId
      })
    } catch (error) {
      ctx.logger.warn('superagent: settling the run after a recorded review failed: %o', error)
      return
    }
    if (settled.grantId === undefined) return
    try {
      await grants.run(async (grantState) => {
        revokeRunGrant(grantState, settled.grantId!, {
          at: new Date().toISOString(),
          reason: record.verdict === 'pass' ? 'completed' : 'review-findings',
        })
      })
    } catch (error) {
      ctx.logger.warn('superagent: revoking the run grant after a recorded review failed: %o', error)
    }
  }

  /**
   * Converge a stale terminal failure on the closeout read path.
   *
   * `settleRunAfterReview` runs when a review is recorded, but a `pass` may
   * already be on disk from an older Host (before run records were converged at
   * record time) or from a settlement that crashed. Then the closeout would
   * keep reporting a historical failure as Unresolved while the record can
   * never be settled by another `record` (the review is recorded once per
   * Task set). The predicate and the mutation are the same as the settlement's;
   * only the plugin-owned run record is rewritten, and only when the current
   * pass covers every current ticket, so a genuine open failure is untouched.
   */
  async function reconcileRunAfterRecordedPass(
    root: string,
    feature: string,
    review: FinalReviewRecord | undefined,
    currentTaskIds: readonly string[],
  ): Promise<void> {
    if (review === undefined || review.verdict !== 'pass') return
    const current = await readRunRecord(root, feature)
    if (current === undefined || !reviewPassConvergesRun(current, review, currentTaskIds)) return
    try {
      await runStore.run(async (state) => {
        const run = state.runs[workspaceRunStateKey(root, feature)]
        if (run === undefined) return
        convergeRunAfterReviewPass(run, review, currentTaskIds, new Date().toISOString())
      })
    } catch (error) {
      ctx.logger.warn('superagent: converging a stale run record on the closeout path failed: %o', error)
    }
  }

  async function readRunRecord(root: string, feature: string): Promise<WorkspaceRunRecord | undefined> {
    try {
      const state = await runStore.read()
      return state.runs[workspaceRunStateKey(root, feature)]
    } catch (error) {
      ctx.logger.warn('superagent: reading run state for closeout failed: %o', error)
      return undefined
    }
  }

  /**
   * Ask the Workspace's bound Domain Lead to write a missing delivery summary.
   *
   * A passing overall review means the feature is done, but the delivery
   * completion message renders only the title + one sentence the Domain Lead
   * writes through `superagent_workspace` action `set-delivery-summary`
   * (`delivery-notes.ts`). Without this wake nobody tells the Domain Lead the
   * review passed, so the human never receives the three-line delivery result.
   *
   * The call is made from the review write path only, and it never writes any
   * summary, title or notification: it hands the feature / review cycle to
   * `deliveryWake`, which owns "only when the summary is missing" and the
   * durable at-most-once journal. The review write is already durable when this
   * runs, so a wake failure is logged and never becomes a review failure.
   * @param root - the Workspace root.
   * @param feature - the reviewed feature.
   * @param record - the recorded review cycle to wake for.
   */
  async function wakeMissingDeliverySummary(
    root: string,
    feature: string,
    record: FinalReviewRecord,
  ): Promise<void> {
    if (record.verdict !== 'pass') return
    try {
      const outcome = await deliveryWake.notice({
        workspace: root,
        feature,
        cycle: record.cycle,
        reviewFile: record.file,
      })
      if (outcome.kind === 'skipped' && outcome.reason !== 'no-planning-session') {
        ctx.logger.warn(
          `superagent: the delivery-summary wake for feature ${feature} was skipped: ${outcome.reason}`,
        )
      }
    } catch (error) {
      ctx.logger.warn(
        'superagent: asking the Domain Lead for the missing delivery summary failed: %o',
        error,
      )
    }
  }

  async function statusFor(
    root: string,
    feature: string,
    agent: Agent,
    listedTasks: readonly TaskView[],
    review: FinalReviewRecord | undefined,
    signal: AbortSignal | undefined,
  ): Promise<FinalReviewStatusResult> {
    const readiness = taskReadiness(listedTasks)
    const finalisedTaskIds = readiness.finalised.map(task => task.id).sort()
    const reviewStale = review !== undefined && !sameIdSet(review.reviewedTaskIds, finalisedTaskIds)
    const reviewable = readiness.allReady && (review === undefined || reviewStale)
    // Reconcile before reading the record for the closeout: an already recorded
    // pass that covers every ticket is the same terminal proof the record path
    // uses, so the closeout must not report its historical failure either.
    await reconcileRunAfterRecordedPass(root, feature, review, finalisedTaskIds)
    const runRecord = await readRunRecord(root, feature)
    const retroHint = await retroHintFor(agent, root)
    const closeout = await buildCloseout({
      workspace: root,
      feature,
      tasks: listedTasks,
      ...(review === undefined ? {} : { review }),
      ...(runRecord === undefined ? {} : { runRecord }),
      git,
      ...(signal === undefined ? {} : { signal }),
      ...(retroHint === undefined ? {} : { retroHint }),
    })
    return {
      workspace: root,
      feature,
      allDone: readiness.allReady,
      reviewable,
      reviewStale,
      unfinishedTaskIds: readiness.nonDone.map(task => task.id)
        .concat(readiness.notIntegrated.map(task => task.id)),
      unfinalisedTaskIds: readiness.drafts.map(task => task.id),
      tasks: listedTasks.map(taskSummary),
      ...(review === undefined ? {} : { review: reviewSummary(review) }),
      closeout,
      message: closeout.message,
    }
  }

  async function recordInternal(
    root: string,
    agent: Agent,
    feature: string,
    reviewInput: NormalizedReview,
    options: {
      reviewerKind: FinalReviewerKind
      reviewerSessionId?: string
      signal?: AbortSignal
    },
  ): Promise<FinalReviewRecordResult> {
    const listed = await tasks.list({
      agent,
      feature,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    const tasksNow = listed.tasks
    const readiness = taskReadiness(tasksNow)
    // A draft is outside the current Task set: it neither invalidates a review
    // nor enters `reviewedTaskIds`. Finalising it (draft -> pending) adds its id
    // back here, which makes the old pass stale until a new review cycle.
    const taskIds = readiness.finalised.map(task => task.id).sort()
    const state = await store.read()
    const key = finalReviewStateKey(root, feature)
    const existing = state.reviews[key]
    const fingerprint = requestFingerprint(reviewInput)
    const newIds = existing === undefined
      ? []
      : taskIds.filter(id => !existing.reviewedTaskIds.includes(id))
    const newIdsAllFinding = existing !== undefined
      && newIds.every(id => existing.findingTaskIds.includes(id))

    if (existing !== undefined) {
      const sameInput = existing.requestFingerprint === fingerprint
      const idempotent = sameInput
        && (newIds.length === 0 || (newIdsAllFinding && !readiness.allReady))
      if (idempotent) {
        // A retried record can arrive after a crash between writing the review
        // and closing the owning waiting-review run: settle it here too.
        await settleRunAfterReview(root, feature, existing, taskIds)
        notifyFeatureChanged(root, feature)
        // A retried record can be the first call after a Host restart that
        // recorded the pass but could not deliver the wake: the wake's durable
        // journal keeps a real repeat silent.
        await wakeMissingDeliverySummary(root, feature, existing)
        const status = await statusFor(root, feature, agent, tasksNow, existing, options.signal)
        return {
          ...status,
          alreadyRecorded: true,
          changed: false,
          createdTaskIds: [...existing.findingTaskIds],
          message: `Review cycle ${existing.cycle} for feature ${feature} is already recorded. Re-entry changed nothing.\n\n${status.closeout.message}`,
        }
      }
      if (!sameInput && newIds.length === 0) {
        throw new FinalReviewError(
          'review-already-recorded',
          `Feature ${feature} already has the overall review cycle ${existing.cycle} for this completed Task set; `
            + 'the overall review is recorded only once per Task set. A new Task is required before another review.',
          { feature, cycle: existing.cycle, reviewer: existing.reviewer },
        )
      }
    }

    requireReviewReady(tasksNow, feature, readiness)

    const reviewedTaskIds = [...taskIds]
    const cycle = existing === undefined ? 1 : existing.cycle + 1
    const recordedAt = new Date().toISOString()
    const relativePath = reviewFileRelativePath(feature, reviewInput.reviewer, reviewInput.pr)
    const created = await createFindingTasks(root, feature, cycle, reviewInput.findingTasks)
    const findingTaskIds = created.map(task => task.id)
    const lastTask = lastCompletedTask(tasksNow)
    if (lastTask === undefined) {
      throw new FinalReviewError('no-tasks', `Feature ${feature} has no completed Task to reference the review from.`)
    }
    const reference = `review:${relativePath}`
    const appended = await tasks.appendReport({
      agent,
      feature,
      task: lastTask.id,
      status: 'done',
      worker: 'none',
      summary: `Overall code review recorded (cycle ${cycle}, ${reviewInput.verdict}, reviewer ${reviewInput.reviewer}): ${oneLine(reviewInput.summary)}`,
      reference,
      artifacts: [relativePath, ...findingTaskIds],
      continuation: 'Final PR/merge remains the human decision; no PR, push, or trunk merge was done.',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    const record: FinalReviewRecord = {
      workspace: root,
      feature,
      reviewer: reviewInput.reviewer,
      reviewerKind: options.reviewerKind,
      verdict: reviewInput.verdict,
      summary: reviewInput.summary,
      findings: [...reviewInput.findings],
      findingTaskIds,
      reviewedTaskIds,
      cycle,
      recordedAt,
      file: relativePath,
      referenceTaskId: lastTask.id,
      ...(appended.execution === undefined ? {} : { referenceExecution: appended.execution }),
      requestFingerprint: fingerprint,
      ...(options.reviewerSessionId === undefined ? {} : { reviewerSessionId: options.reviewerSessionId }),
      ...(reviewInput.pr === undefined ? {} : { pr: reviewInput.pr }),
    }
    const section = reviewSection({
      feature,
      reviewer: record.reviewer,
      reviewerKind: record.reviewerKind,
      verdict: record.verdict,
      summary: record.summary,
      findings: record.findings,
      findingTaskIds: record.findingTaskIds,
      reviewedTaskIds: record.reviewedTaskIds,
      cycle: record.cycle,
      recordedAt: record.recordedAt,
      ...(record.reviewerSessionId === undefined ? {} : { reviewerSessionId: record.reviewerSessionId }),
    })
    await appendReviewFile(root, relativePath, feature, record.reviewer, cycle, section)
    await store.run(async (current) => {
      current.reviews[key] = record
    })
    await settleRunAfterReview(root, feature, record, taskIds)
    // The recorded overall review is one of the notification triggers: a pass
    // covering every done Task is the `run.completed` observation; a findings
    // verdict yields no event but is still folded into the same observation.
    notifyFeatureChanged(root, feature)
    // The recorded pass makes the feature done; if the Domain Lead has not
    // written the delivery title + sentence yet, this is the one moment the Host
    // tells it to. A findings verdict asks for nothing.
    await wakeMissingDeliverySummary(root, feature, record)
    const refreshed = await tasks.list({
      agent,
      feature,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    // Same read-only late-dependency check as report_bug: after the finding
    // Task drafts exist and the feature was re-read, name any unfinished
    // regression/acceptance ticket whose Blocked by does not include a new
    // finding Task yet. The helper is pure: it never edits a ticket and adds
    // nothing (empty list, no message text) when there is no candidate.
    const lateDependencyHints = findLateDependencyHints(
      refreshed.tasks,
      findingTaskIds,
      hostLanguage(ctx),
    )
    const status = await statusFor(root, feature, agent, refreshed.tasks, record, options.signal)
    const prefix = `Recorded overall review cycle ${cycle} for feature ${feature} (${record.verdict}, reviewer ${record.reviewer}) in ${relativePath}. `
      + `Referenced from Task ${lastTask.id}.`
    const hintBlock = lateDependencyHints.map(hint => hint.hint).join('\n')
    return {
      ...status,
      alreadyRecorded: false,
      changed: true,
      createdTaskIds: findingTaskIds,
      lateDependencyHints,
      message: hintBlock === ''
        ? `${prefix}\n\n${status.closeout.message}`
        : `${prefix}\n\n${status.closeout.message}\n${hintBlock}`,
    }
  }

  return {
    async status(input) {
      const feature = normalizeFeature(input.feature)
      return await locked(input, async (root) => {
        const listed = await tasks.list({
          agent: input.agent,
          feature,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        const state = await store.read()
        const review = state.reviews[finalReviewStateKey(root, feature)]
        return await statusFor(root, feature, input.agent, listed.tasks, review, input.signal)
      })
    },

    async record(input) {
      const feature = normalizeFeature(input.feature)
      const review = normalizeReview({
        reviewer: input.reviewer,
        verdict: input.verdict,
        summary: input.summary,
        findings: input.findings,
        findingTasks: input.findingTasks,
        pr: input.pr,
        defaultReviewer: 'main-controller',
      })
      return await locked(input, async (root) => {
        return await recordInternal(root, input.agent, feature, review, {
          reviewerKind: 'main-controller',
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
      })
    },

    async auxiliary(input) {
      const feature = normalizeFeature(input.feature)
      const reviewer = normalizeSafeToken(
        typeof input.reviewer === 'string' ? input.reviewer : '',
        'auxiliary-review',
        'reviewer',
        'invalid-reviewer',
      )
      const pr = input.pr === undefined || input.pr === ''
        ? undefined
        : normalizeSafeToken(String(input.pr), '', 'pr', 'invalid-pr')
      const focus = typeof input.focus === 'string' ? input.focus.trim() : undefined
      return await locked(input, async (root) => {
        const listed = await tasks.list({
          agent: input.agent,
          feature,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        const tasksNow = listed.tasks
        const readiness = taskReadiness(tasksNow)
        const taskIds = readiness.finalised.map(task => task.id).sort()
        const state = await store.read()
        const key = finalReviewStateKey(root, feature)
        const existing = state.reviews[key]
        if (existing !== undefined) {
          const newIds = taskIds.filter(id => !existing.reviewedTaskIds.includes(id))
          const newIdsAllFinding = newIds.every(id => existing.findingTaskIds.includes(id))
          if (existing.reviewerKind === 'auxiliary-read-only' && existing.reviewer === reviewer) {
            if (newIds.length === 0 || (newIdsAllFinding && !readiness.allReady)) {
              const status = await statusFor(root, feature, input.agent, tasksNow, existing, input.signal)
              return {
                ...status,
                alreadyRecorded: true,
                changed: false,
                createdTaskIds: [...existing.findingTaskIds],
                outcome: 'already-recorded',
                ...(existing.reviewerSessionId === undefined
                  ? {}
                  : { reviewerSessionId: existing.reviewerSessionId }),
                message: `Auxiliary review cycle ${existing.cycle} is already recorded for feature ${feature}; no second reviewer was started.\n\n${status.closeout.message}`,
              }
            }
          } else if (newIds.length === 0) {
            throw new FinalReviewError(
              'review-already-recorded',
              `Feature ${feature} already has the overall review cycle ${existing.cycle} for this completed Task set; `
                + 'the overall review is recorded only once per Task set. A new Task is required before another review.',
              { feature, cycle: existing.cycle, reviewer: existing.reviewer },
            )
          }
        }
        requireReviewReady(tasksNow, feature, readiness)

        const reviewerSessionId = String(SessionId(randomUUID()))
        const prompt = auxiliaryReviewPrompt(root, feature, readiness.finalised, focus)
        policies.registerReadOnlyReviewer(reviewerSessionId, REVIEWER_READ_ONLY_TOOLS)
        const signal = input.signal ?? new AbortController().signal
        const reviewerModel = agentModelOptions(input.agent)
        const agentPreset = workbenchSubagentAgentPreset(ctx)
        let activation
        try {
          activation = await ctx.subagents.startActivation({
            provider: 'spawn',
            label: `superagent final review ${feature}`,
            childId: SessionId(reviewerSessionId),
            parent: input.agent,
            signal,
            cwd: root,
            prompt: [{ type: 'text', text: prompt }] as ContentBlock[],
            delivery: 'caller',
            ...(agentPreset === undefined ? {} : { agentPreset }),
            ...(reviewerModel === undefined ? {} : { agentOptions: reviewerModel }),
          })
        } catch (error) {
          policies.discardReadOnlyReviewer(reviewerSessionId)
          const reason = errorText(error)
          const status = await statusFor(root, feature, input.agent, tasksNow, existing, input.signal)
          return {
            ...status,
            alreadyRecorded: false,
            changed: false,
            createdTaskIds: [],
            outcome: 'launch-failed' as const,
            reviewerSessionId,
            message: `The read-only auxiliary reviewer could not be launched: ${reason}. No overall review was recorded.\n\n${status.closeout.message}`,
          }
        }

        let result
        try {
          result = await activation.result
        } catch (error) {
          const reason = errorText(error)
          const status = await statusFor(root, feature, input.agent, tasksNow, existing, input.signal)
          return {
            ...status,
            alreadyRecorded: false,
            changed: false,
            createdTaskIds: [],
            outcome: 'invalid-report' as const,
            reviewerSessionId,
            message: `The read-only auxiliary reviewer ended without a valid structured review (${reason}). No overall review was recorded.\n\n${status.closeout.message}`,
          }
        }
        if (result.stopReason !== 'completed') {
          const diagnostic = result.diagnostic === undefined || result.diagnostic === ''
            ? ''
            : `: ${result.diagnostic}`
          const status = await statusFor(root, feature, input.agent, tasksNow, existing, input.signal)
          return {
            ...status,
            alreadyRecorded: false,
            changed: false,
            createdTaskIds: [],
            outcome: 'invalid-report' as const,
            reviewerSessionId,
            message: `The read-only auxiliary reviewer stopped with reason ${String(result.stopReason)}${diagnostic}. No overall review was recorded.\n\n${status.closeout.message}`,
          }
        }
        const parsed = parseFinalAssistantJsonOutput(result.output)
        const validated = parsed.ok
          ? validateAuxiliaryOutput(parsed.value, reviewer)
          : { ok: false as const, reason: parsed.reason }
        if (!validated.ok) {
          const status = await statusFor(root, feature, input.agent, tasksNow, existing, input.signal)
          return {
            ...status,
            alreadyRecorded: false,
            changed: false,
            createdTaskIds: [],
            outcome: 'invalid-report' as const,
            reviewerSessionId,
            message: `The read-only auxiliary reviewer returned an invalid structured review (${validated.reason}). Nothing was recorded; the Domain Lead or run orchestrator must review or re-dispatch.\n\n${status.closeout.message}`,
          }
        }
        const recorded = await recordInternal(root, input.agent, feature, validated.review, {
          reviewerKind: 'auxiliary-read-only',
          reviewerSessionId,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        return {
          ...recorded,
          outcome: recorded.alreadyRecorded ? 'already-recorded' as const : 'recorded' as const,
          reviewerSessionId,
          message: `Auxiliary reviewer ${reviewer} completed the overall review.\n\n${recorded.message}`,
        }
      })
    },

    async closeIssues(input) {
      const feature = normalizeFeature(input.feature)
      return await locked(input, async (root) => {
        const closed = await externalIssues.close({
          agent: input.agent,
          feature,
          ...(input.issues === undefined ? {} : { issues: input.issues }),
          ...(input.closeAllCloseable === undefined ? {} : { closeAllCloseable: input.closeAllCloseable }),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        const listed = await tasks.list({
          agent: input.agent,
          feature,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        const state = await store.read()
        const review = state.reviews[finalReviewStateKey(root, feature)]
        const status = await statusFor(root, feature, input.agent, listed.tasks, review, input.signal)
        return {
          ...status,
          authorized: closed.authorized,
          changed: closed.changed,
          externalClose: {
            outcomes: closed.outcomes,
            message: closed.message,
          },
          message: `${closed.message}\n\n${status.closeout.message}`,
        }
      })
    },
  }
}
