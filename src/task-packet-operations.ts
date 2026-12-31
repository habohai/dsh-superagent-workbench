/**
 * Task Packet validation and build operations for the bound Domain Lead.
 *
 * A Task Packet is the validated dispatch input. Validation also materializes
 * (or refreshes) the ticket's persistent context subset under
 * `.scratch/<feature>/context/<NN>/`, beside the task worktrees, and points
 * the Packet at those absolute files instead of copying their text. This
 * module validates the five fixed blocks against real Workspace, Task ticket,
 * Task worktree, and Context ledger state and returns the normalized packet
 * plus its Worker-facing markdown. A `Kind: bug` ticket additionally carries
 * the plugin's diagnosis protocol and the regression evidence its done Report
 * must contain. It never creates task worktrees, changes Task execution state,
 * starts a Worker, or writes a packet file.
 *
 * T03 owns the context ledger format and parser, T09 owns Task identity and
 * execution state, T10 owns Task worktree creation/ownership, and T02 owns
 * Workspace layout and Domain Lead binding. All of those are reused here.
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import { readFile } from 'node:fs/promises'
import { createGitRunner } from './git-runner.js'
import type { GitRunner } from './git-runner.js'
import { isAbsolute, join } from 'node:path'
import {
  CONTEXT_RECORD_ID_PATTERN,
  ContextRecordError,
  contextLedgerPath,
} from './context-record.js'
import { classifyContextRecords } from './context-brief.js'
import { parseContextLedger } from './context-ledger-format.js'
import { REPORT_STATUSES, isBugKind } from './task-tickets.js'
import type { TaskOperations, TaskView } from './task-operations.js'
import type { TaskWorktreeOperations } from './task-worktree-operations.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import { inspectWorkspaceLayout } from './workspace-layout.js'
import {
  TaskContextError,
  materializeTaskContext,
  readRepositoryContractTable,
} from './task-context.js'
import { checkContractTags } from './contract-tags.js'
import type { RepositoryContractRow, TaskContextFiles } from './task-context.js'
import {
  DEFAULT_TASK_TEST_ENVIRONMENT,
  readTaskPacketSetupDefaults,
  taskTestEnvironmentForSetup,
} from './scheduling-wake.js'

/** Report fields fixed by the Task Packet delivery contract. */
export const TASK_PACKET_REPORT_FIELDS = [
  'status',
  'artifacts',
  'verification',
  'unresolved',
  'continuation',
  'commits',
  'needs',
] as const

/** Delivery channel of the Worker Report: one JSON object in the final assistant message. */
export const TASK_PACKET_REPORT_CHANNEL = 'final-assistant-message'

/**
 * Prefixes a bug fix Task must use in its done Report verification so the
 * regression evidence is machine-checkable. A Worker records the observed
 * pre-fix failure with the reproduction prefix and the result of the same
 * reproduction steps after the fix with the post-fix prefix.
 */
export const TASK_PACKET_REGRESSION_PREFIXES = {
  reproduction: 'reproduction:',
  postFix: 'post-fix:',
} as const

/**
 * Stable reference to the plugin-owned diagnosis protocol. The same protocol
 * text lives in the report-bug skill asset so reporting and fixing share one
 * definition instead of depending on an external skill.
 */
export const TASK_PACKET_DIAGNOSIS_PROTOCOL_REFERENCE =
  'assets/skills/workspace-report-bug.md#embedded-diagnosis-protocol'

/** Ordered diagnosis protocol steps attached to every Kind: bug Task Packet. */
export const TASK_PACKET_DIAGNOSIS_STEPS = [
  'Reproduce: minimize the reproduction steps and record the exact inputs, environment, and the smallest failing sequence.',
  'Locate layer: classify the likely layer as configuration, contract/spec, implementation, or environment, naming the repository, module, document, or command that points to it.',
  'Root-cause hypothesis: state one falsifiable hypothesis plus the alternatives already excluded and the evidence for each exclusion.',
  'Minimal verification: describe the smallest change or probe that confirms or refutes the hypothesis before fixing anything.',
  'Fix scope: bound the fix to the smallest repository/module/write-path change and name the regression check that proves it.',
] as const

const REPRODUCTION_EVIDENCE_REQUIREMENT =
  'Record at least one done Report verification entry beginning with '
  + `"${TASK_PACKET_REGRESSION_PREFIXES.reproduction}" that shows the reproduction steps `
  + 'and the observed pre-fix result.'

const POST_FIX_RESULT_REQUIREMENT =
  'Record at least one done Report verification entry beginning with '
  + `"${TASK_PACKET_REGRESSION_PREFIXES.postFix}" that shows the result of the same `
  + 'reproduction steps after the fix.'

const REPRODUCTION_EVIDENCE_PATTERN = new RegExp(
  '^\\s*(?:reproduction|reproduce|reproduced|repro|before(?:[- ]the)?[- ]fix|复现(?:步骤|结果)?)'
    // The evidence label may be followed by a short qualifier such as
    // "evidence", "steps", or "result" before the colon.
    + '\\s*(?:evidence|steps|result)?\\s*[:：]',
  'iu',
)

const POST_FIX_EVIDENCE_PATTERN = new RegExp(
  '^\\s*(?:post[- ]?fix|after(?:[- ]the)?[- ]fix|fix(?:ed)?\\s+result|fixed|修复后(?:结果)?|修复结果)'
    + '\\s*(?:result|evidence)?\\s*[:：]',
  'iu',
)

/** Bug-only delivery rules added to the Report contract of a Task Packet. */
const BUG_REPORT_RULES = [
  'This is a bug fix Task: the done Report must include reproduction evidence '
    + `(a verification entry beginning with "${TASK_PACKET_REGRESSION_PREFIXES.reproduction}") `
    + 'and the post-fix result of the same reproduction steps '
    + `(a verification entry beginning with "${TASK_PACKET_REGRESSION_PREFIXES.postFix}"). `
    + 'A Report without both cannot complete the Task.',
  'Bug tickets are created by a human through the plugin only; a Worker that finds another problem '
    + 'must record it in the Report unresolved field and must not create or mutate a Task ticket.',
] as const

/**
 * Return the regression evidence a bug fix Task's done Report is missing.
 * @param verification - Report verification entries.
 * @returns one human-readable description per missing piece of evidence; an
 *   empty array means both reproduction evidence and the post-fix result are
 *   present.
 */
export function missingRegressionEvidence(verification: readonly string[]): string[] {
  const entries = verification
    .filter((entry): entry is string => typeof entry === 'string')
    .map(entry => entry.trim())
    .filter(entry => entry !== '')
  const missing: string[] = []
  if (!entries.some(entry => REPRODUCTION_EVIDENCE_PATTERN.test(entry))) {
    missing.push(`reproduction evidence — ${REPRODUCTION_EVIDENCE_REQUIREMENT}`)
  }
  if (!entries.some(entry => POST_FIX_EVIDENCE_PATTERN.test(entry))) {
    missing.push(`post-fix result — ${POST_FIX_RESULT_REQUIREMENT}`)
  }
  return missing
}

/** Stable failure codes for Task Packet validation. */
export type TaskPacketErrorCode =
  | 'invalid-contract'
  | 'invalid-resources'
  | 'invalid-read-only'
  | 'resource-missing'
  | 'invalid-facts'
  | 'fact-missing'
  | 'fact-not-authoritative'
  | 'invalid-permissions'
  | 'invalid-tools'
  | 'invalid-model-route'
  | 'context-missing'
  | 'context-write-failed'
  | 'workspace-changed'
  | 'contract-tag-missing'

/** Typed Task Packet validation failure. */
export class TaskPacketError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable explanation.
   * @param details - optional structured facts.
   */
  constructor(
    readonly code: TaskPacketErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'TaskPacketError'
  }
}

/** One repository's requested resource assignment. */
export interface TaskPacketResourceInput {
  repo: string
  writablePaths?: string[]
  writableModules?: string[]
  testEnvironment?: string
  testEvidence?: string
}

/** One confirmed context record reference for the Task Packet facts block. */
export interface TaskPacketFactInput {
  id: string
  excerpt?: string
}

/** Optional per-execution model route; no expert profile is created. */
export interface TaskPacketModelRoute {
  provider: string
  model: string
  reasoningEffort?: string
}

/** Permissions and tools block requested for a Worker execution. */
export interface TaskPacketPermissionsInput {
  tools: string[]
  skills: string[]
  readBoundary: string[]
  writeBoundary: string[]
  whenToReportOrAsk: string[]
  modelRoute?: TaskPacketModelRoute
}

/** Input for validating and building one Task Packet. */
export interface TaskPacketInput {
  agent: Agent
  feature: string
  task: string
  goal: string
  acceptance: string[]
  nonGoals: string[]
  readOnly?: boolean
  repos: TaskPacketResourceInput[]
  facts?: TaskPacketFactInput[]
  permissions: TaskPacketPermissionsInput
  signal?: AbortSignal
}

/** Task contract block of a validated Task Packet. */
export interface TaskPacketContract {
  id: string
  title: string
  goal: string
  acceptance: string[]
  nonGoals: string[]
}

/** Absolute file paths of the ticket context subset a Task Packet references. */
export type TaskPacketContextFiles = TaskContextFiles

/** One repository resource in a validated Task Packet. */
export interface TaskPacketRepoResource {
  repo: string
  requirementWorktree: string
  taskWorktree?: string
  branch?: string
  baseline?: string
  /**
   * Validated contract tag of a contract repository (type contract), when the
   * repository table records one. The tag is checked to exist before the
   * Task Packet is built; ordinary dev / reference repositories carry none.
   */
  contractTag?: string
  writablePaths: string[]
  writableModules: string[]
  testEnvironment?: string
  testEvidence?: string
}

/** Resources block of a validated Task Packet. */
export interface TaskPacketResources {
  readOnly: boolean
  repos: TaskPacketRepoResource[]
  /** Absolute paths of the persisted per-ticket context subset. */
  context: TaskPacketContextFiles
}

/** One confirmed fact resolved from the context ledger. */
export interface TaskPacketFact {
  id: string
  text: string
  status: 'confirmed'
  origin: 'human-confirmed'
  date: string
  author: string
}

/**
 * One cited fact as the Task Packet carries it: the record id plus the
 * absolute path of the materialized facts file. The record text itself is
 * only in that file.
 */
export interface TaskPacketFactReference {
  id: string
  path: string
}

/** Permissions and tools block of a validated Task Packet. */
export interface TaskPacketPermissions {
  tools: string[]
  skills: string[]
  readBoundary: string[]
  writeBoundary: string[]
  whenToReportOrAsk: string[]
  modelRoute?: TaskPacketModelRoute
}

/**
 * Bug-only diagnosis protocol and regression verification plan. It is built
 * from the ticket's recorded report so a fix Worker receives the same protocol
 * the human used to file the bug, plus the exact evidence its done Report must
 * carry.
 */
export interface TaskPacketRegressionPlan {
  protocolReference: string
  protocolSteps: string[]
  phenomenon?: string
  reproduction?: string
  expected?: string
  actual?: string
  requirements: {
    reproductionEvidence: string
    postFixResult: string
  }
}

/** Delivery contract block of a validated Task Packet. */
export interface TaskPacketDelivery {
  report: {
    channel: typeof TASK_PACKET_REPORT_CHANNEL
    format: 'json'
    fields: string[]
    statuses: string[]
    rules: string[]
  }
}

/** A validated Task Packet with its five fixed blocks. */
export interface TaskPacket {
  contract: TaskPacketContract
  resources: TaskPacketResources
  /** Absolute context file paths, also reachable through `resources.context`. */
  context: TaskPacketContextFiles
  facts: TaskPacketFactReference[]
  permissions: TaskPacketPermissions
  /** Present only for a Kind: bug ticket; ordinary Tasks carry no plan. */
  regression?: TaskPacketRegressionPlan
  delivery: TaskPacketDelivery
}

/** Result of validating and building one Task Packet. */
export interface TaskPacketResult {
  workspace: string
  feature: string
  taskId: string
  readOnly: boolean
  cwd: string
  /** Absolute paths of the persisted per-ticket context subset. */
  context: TaskPacketContextFiles
  packet: TaskPacket
  markdown: string
}

/** Operations exposed through the Task Packet tool and reused by T12. */
export interface TaskPacketOperations {
  validate(input: TaskPacketInput): Promise<TaskPacketResult>
}

/**
 * Task Packet resources recovered from the canonical Worker-facing markdown
 * recorded in a Worker Session log. This is the actual dispatch input, never
 * re-invented from the ticket or from the current worktree layout.
 */
export interface ParsedTaskPacket {
  taskId: string
  title: string
  readOnly: boolean
  cwd: string
  resources: {
    readOnly: boolean
    repos: TaskPacketRepoResource[]
    /** Present when the recovered packet was written with context references. */
    context?: TaskPacketContextFiles
  }
}

/**
 * Delivery rule that resolves old-template wording which still asks a Worker
 * for a full-suite `pnpm check`. Existing tickets are never rewritten, so the
 * Task Packet must state the two-layer gate precedence: the Worker runs only
 * the tests relevant to this change plus build/typecheck; the Host runs the
 * configured full verification after integration.
 */
export const TASK_PACKET_OLD_FULL_CHECK_RULE =
  'If the ticket acceptance, the delegated plan, or a repository testEnvironment still names a full-suite command such as `pnpm check` (old-template wording), it describes the Host post-integration verification requirement, not a command for you to run: run and record only the tests relevant to this change plus build/typecheck.'

/** Delivery rules shared by every Task Packet; bug-only rules are appended. */
export const TASK_PACKET_REPORT_RULES = [
  'Submit exactly one Report as the final assistant message: the entire final message must be one JSON object with the fields below and no surrounding prose or code fence.',
  'Report JSON field types: status is a string, artifacts/verification/unresolved/commits are arrays of non-empty strings, continuation is a string, and needs is an optional array of the needs values described below.',
  'status must be one of done, blocked, needs-decision, failed.',
  'Run the tests relevant to this change plus build/typecheck, not the full suite unless it is relevant; '
    + 'write the actual commands you ran and their results under Report Verification. '
    + 'The Host does not parse or re-run your commands; after integration it runs the configured full verification itself.',
  TASK_PACKET_OLD_FULL_CHECK_RULE,
  'Verification evidence must show actually executed pass/fail results. A run that reports 0 passed with every check skipped '
    + '(for example Playwright "8 skipped / 0 passed") is not a verification pass, even when the command exited 0: '
    + 'do not submit a done Report for it. Report blocked or needs-decision with the reason every skipped acceptance check '
    + 'could not run and the missing environment or condition.',
  'A done Report must include non-empty verification evidence.',
  'A done Report for a write Task must list at least one commit SHA in commits; every SHA must be on the task branch after the recorded baseline. A done Report without a verifiable commit cannot be integrated.',
  'A non-done Report must state the reason and what was already completed.',
  'List artifacts per repository, commits for write Tasks, verification evidence, unresolved questions or risks, and continuation information.',
  'needs is optional. When a human must still act, set it to an array of answer (a human answer), review (human acceptance), or blocked (human handling); use answer with a needs-decision Report, review with a done Report, and blocked with a blocked or failed Report. A conflicting needs value is rejected by the Host; omit needs when no human action is requested.',
  'If a required resource, fact, or instruction is missing, do not expand scope or context; report it as blocked or needs-decision.',
] as const

function fail(
  code: TaskPacketErrorCode,
  message: string,
  details: Record<string, unknown> = {},
): never {
  throw new TaskPacketError(code, message, details)
}

function requireText(field: string, value: unknown): string {
  if (typeof value !== 'string') {
    fail('invalid-contract', `Task Packet ${field} must be a string.`)
  }
  if (value.includes('\0')) {
    fail('invalid-contract', `Task Packet ${field} must not contain NUL characters.`)
  }
  const text = value.replace(/\r\n?/gu, '\n').trim()
  if (text === '') {
    fail('invalid-contract', `Task Packet ${field} must be a non-empty string.`)
  }
  return text
}

function requireTextList(field: string, value: unknown, code: TaskPacketErrorCode): string[] {
  if (!Array.isArray(value)) {
    fail(code, `Task Packet ${field} must be an array of strings.`)
  }
  return value.map((item, index) => {
    if (typeof item !== 'string') {
      fail(code, `Task Packet ${field}[${index}] must be a string.`)
    }
    if (item.includes('\0')) {
      fail(code, `Task Packet ${field}[${index}] must not contain NUL characters.`)
    }
    const text = item.replace(/\r\n?/gu, '\n').trim()
    if (text === '') {
      fail(code, `Task Packet ${field}[${index}] must be a non-empty string.`)
    }
    return text
  })
}

function optionalText(field: string, value: unknown, code: TaskPacketErrorCode): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    fail(code, `Task Packet ${field} must be a string when provided.`)
  }
  if (value.includes('\0')) {
    fail(code, `Task Packet ${field} must not contain NUL characters.`)
  }
  const text = value.replace(/\r\n?/gu, '\n').trim()
  return text === '' ? undefined : text
}

function normalizeWritablePath(value: unknown, index: number, repo: string): string {
  if (typeof value !== 'string') {
    fail('invalid-resources', `Repository ${JSON.stringify(repo)} writablePaths[${index}] must be a string.`)
  }
  if (value.includes('\0')) {
    fail('invalid-resources', `Repository ${JSON.stringify(repo)} writablePaths[${index}] must not contain NUL characters.`)
  }
  const text = value.trim()
  if (text === '') {
    fail('invalid-resources', `Repository ${JSON.stringify(repo)} writablePaths[${index}] must be non-empty.`)
  }
  if (isAbsolute(text) || /^[A-Za-z]:[\\/]/u.test(text)) {
    fail(
      'invalid-resources',
      `Repository ${JSON.stringify(repo)} writable path ${JSON.stringify(text)} must be relative to the repository worktree.`,
    )
  }
  if (text.split(/[\\/]/u).includes('..')) {
    fail(
      'invalid-resources',
      `Repository ${JSON.stringify(repo)} writable path ${JSON.stringify(text)} must not escape the repository worktree with '..'.`,
    )
  }
  return text
}

interface NormalizedResourceInput {
  repo: string
  writablePaths: string[]
  writableModules: string[]
  testEnvironment?: string
  testEvidence?: string
}

function normalizeResourceInput(raw: unknown, index: number): NormalizedResourceInput {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('invalid-resources', `Task Packet repos[${index}] must be an object.`)
  }
  const candidate = raw as Partial<TaskPacketResourceInput>
  const repo = typeof candidate.repo === 'string' ? candidate.repo.trim() : ''
  if (repo === '' || repo.includes('\0')) {
    fail('invalid-resources', `Task Packet repos[${index}].repo must be a non-empty repository name.`)
  }
  const rawPaths = candidate.writablePaths ?? []
  if (!Array.isArray(rawPaths)) {
    fail('invalid-resources', `Repository ${JSON.stringify(repo)} writablePaths must be an array.`)
  }
  const writablePaths = rawPaths.map((entry, pathIndex) => normalizeWritablePath(entry, pathIndex, repo))
  const rawModules = candidate.writableModules ?? []
  if (!Array.isArray(rawModules)) {
    fail('invalid-resources', `Repository ${JSON.stringify(repo)} writableModules must be an array.`)
  }
  if (rawModules.some(entry => typeof entry !== 'string')) {
    fail('invalid-resources', `Repository ${JSON.stringify(repo)} writableModules must be an array of strings.`)
  }
  const writableModules = rawModules.map((entry, moduleIndex) => {
    const text = (entry as string).trim()
    if (text === '' || text.includes('\0')) {
      fail(
        'invalid-resources',
        `Repository ${JSON.stringify(repo)} writableModules[${moduleIndex}] must be a non-empty string.`,
      )
    }
    return text
  })
  const testEnvironment = optionalText(`repos[${index}].testEnvironment`, candidate.testEnvironment, 'invalid-resources')
  const testEvidence = optionalText(`repos[${index}].testEvidence`, candidate.testEvidence, 'invalid-resources')
  return {
    repo,
    writablePaths,
    writableModules,
    ...(testEnvironment === undefined ? {} : { testEnvironment }),
    ...(testEvidence === undefined ? {} : { testEvidence }),
  }
}

interface NormalizedFactInput {
  id: string
  excerpt?: string
}

function normalizeFactInputs(raw: unknown): NormalizedFactInput[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    fail('invalid-facts', 'Task Packet facts must be an array of context record references.')
  }
  const facts: NormalizedFactInput[] = []
  const seen = new Set<string>()
  for (const [index, entry] of raw.entries()) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      fail('invalid-facts', `Task Packet facts[${index}] must be an object.`)
    }
    const candidate = entry as Partial<TaskPacketFactInput>
    const id = typeof candidate.id === 'string' ? candidate.id.trim() : ''
    if (id === '' || !CONTEXT_RECORD_ID_PATTERN.test(id)) {
      fail(
        'invalid-facts',
        `Invalid context record reference ${JSON.stringify(candidate.id)} in facts[${index}]: ids must match ${CONTEXT_RECORD_ID_PATTERN.source}.`,
      )
    }
    if (seen.has(id)) {
      fail('invalid-facts', `Context record ${JSON.stringify(id)} is referenced more than once in the Task Packet facts.`)
    }
    seen.add(id)
    let excerpt: string | undefined
    if (candidate.excerpt !== undefined) {
      if (typeof candidate.excerpt !== 'string') {
        fail('invalid-facts', `Task Packet facts[${index}].excerpt must be a string when provided.`)
      }
      const text = candidate.excerpt.replace(/\r\n?/gu, '\n').trim()
      if (text === '') {
        fail('invalid-facts', `Task Packet facts[${index}].excerpt must be non-empty when provided.`)
      }
      excerpt = text
    }
    facts.push({ id, ...(excerpt === undefined ? {} : { excerpt }) })
  }
  return facts
}

async function resolveFact(
  workspaceRoot: string,
  input: NormalizedFactInput,
): Promise<TaskPacketFact> {
  let content: string
  try {
    content = await readFile(contextLedgerPath(workspaceRoot), 'utf8')
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      fail(
        'fact-missing',
        `Context record ${JSON.stringify(input.id)} cannot be cited: the Workspace has no docs/notes/context.md ledger.`,
        { id: input.id },
      )
    }
    throw error
  }
  let parsed
  try {
    parsed = parseContextLedger(content)
  } catch (error) {
    if (error instanceof ContextRecordError) {
      fail(
        'invalid-facts',
        `Context ledger docs/notes/context.md cannot be read for Task Packet facts: ${error.message}`,
      )
    }
    throw error
  }
  const stored = parsed.byId.get(input.id)?.record
  if (stored === undefined) {
    fail(
      'fact-missing',
      `Context record ${JSON.stringify(input.id)} does not exist in docs/notes/context.md; refusing the Task Packet fact reference.`,
      { id: input.id },
    )
  }
  // Reuse the context brief's authority classification: a confirmed decision is
  // superseded only by a human-confirmed record. A legacy agent-inferred
  // pending supersession cannot downgrade a human-confirmed record, while the
  // agent-inferred record itself never becomes authoritative.
  const selection = classifyContextRecords(parsed.records.map(entry => entry.record))
  const classified = selection.entries.find(entry => entry.id === input.id)
  if (classified === undefined || classified.status !== 'confirmed' || classified.origin !== 'human-confirmed') {
    const supersededBy = stored.supersededBy === undefined
      ? ''
      : `, superseded by ${JSON.stringify(stored.supersededBy)}`
    fail(
      'fact-not-authoritative',
      `Context record ${JSON.stringify(input.id)} cannot be an authoritative Task Packet fact: `
        + `status=${stored.status}, origin=${stored.origin}${supersededBy}. `
        + 'Only human-confirmed records with status confirmed may be cited; pending, superseded, and agent-inferred records are not authoritative constraints.',
      { id: input.id, status: stored.status, origin: stored.origin },
    )
  }
  let text = stored.statement
  if (input.excerpt !== undefined) {
    if (!stored.statement.includes(input.excerpt)) {
      fail(
        'invalid-facts',
        `Task Packet excerpt for context record ${JSON.stringify(input.id)} does not match that record's confirmed statement.`,
        { id: input.id },
      )
    }
    text = input.excerpt
  }
  return {
    id: stored.id,
    text,
    status: 'confirmed',
    origin: 'human-confirmed',
    date: stored.date,
    author: stored.author,
  }
}

function normalizeModelRoute(raw: unknown): TaskPacketModelRoute | undefined {
  if (raw === undefined) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('invalid-model-route', 'Task Packet permissions.modelRoute must be an object when provided.')
  }
  const candidate = raw as Partial<TaskPacketModelRoute>
  const provider = typeof candidate.provider === 'string' ? candidate.provider.trim() : ''
  const model = typeof candidate.model === 'string' ? candidate.model.trim() : ''
  if (provider === '' || model === '') {
    fail(
      'invalid-model-route',
      'Task Packet permissions.modelRoute must name both a non-empty provider and model.',
    )
  }
  let reasoningEffort: string | undefined
  if (candidate.reasoningEffort !== undefined) {
    if (typeof candidate.reasoningEffort !== 'string' || candidate.reasoningEffort.trim() === '') {
      fail(
        'invalid-model-route',
        'Task Packet permissions.modelRoute.reasoningEffort must be a non-empty string when provided.',
      )
    }
    reasoningEffort = candidate.reasoningEffort.trim()
  }
  return {
    provider,
    model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }
}

/**
 * Tool names that already grant a Worker file-write capability. A write Task
 * whose plan carries one of these may edit files on its task worktree, so the
 * structured `edit` tool is part of that same write capability. Read-only
 * Tasks never receive it, and a plan with none of these tools is not widened.
 */
const FILE_WRITE_CAPABLE_TOOLS: readonly string[] = ['write', 'bash']

/**
 * Normalize the Task Packet tool list without widening permissions.
 *
 * A non-read-only plan that already grants file-write capability (`write` or
 * `bash`) but omits `edit` gets `edit` appended, so the Worker can make local
 * replacements without falling back to shell heredocs. No other tool is added
 * or removed: read-only plans stay untouched, plans without a write-capable
 * tool stay untouched, and unassigned tools are still refused by the
 * `worker-policy` guard.
 * @param tools - validated `permissions.tools` from the submitted plan.
 * @param readOnly - whether the Task Packet is a read-only Task.
 * @returns a new normalized tool list in the submitted order, with `edit`
 * appended only when the rule applies.
 */
export function normalizeTaskPacketTools(tools: readonly string[], readOnly: boolean): string[] {
  const normalized = [...tools]
  if (readOnly) return normalized
  if (normalized.includes('edit')) return normalized
  if (!FILE_WRITE_CAPABLE_TOOLS.some(tool => normalized.includes(tool))) return normalized
  normalized.push('edit')
  return normalized
}

function normalizePermissions(raw: unknown, readOnly: boolean): TaskPacketPermissions {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('invalid-permissions', 'Task Packet permissions must be an object.')
  }
  const candidate = raw as Partial<TaskPacketPermissionsInput>
  const tools = requireTextList('permissions.tools', candidate.tools, 'invalid-tools')
  if (tools.length === 0) {
    fail(
      'invalid-tools',
      'Task Packet permissions.tools must list at least one permitted tool; the allowed tool list cannot be empty.',
    )
  }
  for (const tool of tools) {
    if (tool.startsWith('superagent_')) {
      fail(
        'invalid-tools',
        `Worker cannot be assigned plugin tool ${JSON.stringify(tool)}: Superagent Task/Context/Workspace/init/orchestration tools stay with the Domain Lead.`,
        { tool },
      )
    }
  }
  const skills = candidate.skills === undefined
    ? fail('invalid-permissions', 'Task Packet permissions.skills must be an explicit array of skill ids (it may be empty).')
    : requireTextList('permissions.skills', candidate.skills, 'invalid-permissions')
  const readBoundary = requireTextList('permissions.readBoundary', candidate.readBoundary, 'invalid-permissions')
  if (readBoundary.length === 0) {
    fail('invalid-permissions', 'Task Packet permissions.readBoundary must describe the read boundary.')
  }
  const writeBoundary = requireTextList('permissions.writeBoundary', candidate.writeBoundary, 'invalid-permissions')
  if (writeBoundary.length === 0) {
    fail('invalid-permissions', 'Task Packet permissions.writeBoundary must describe the write boundary.')
  }
  const whenToReportOrAsk = requireTextList(
    'permissions.whenToReportOrAsk',
    candidate.whenToReportOrAsk,
    'invalid-permissions',
  )
  if (whenToReportOrAsk.length === 0) {
    fail(
      'invalid-permissions',
      'Task Packet permissions.whenToReportOrAsk must state when the Worker reports or asks a human.',
    )
  }
  const modelRoute = normalizeModelRoute(candidate.modelRoute)
  return {
    tools: normalizeTaskPacketTools(tools, readOnly),
    skills,
    readBoundary,
    writeBoundary,
    whenToReportOrAsk,
    ...(modelRoute === undefined ? {} : { modelRoute }),
  }
}

function requireTaskIdText(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    fail('invalid-contract', 'Task Packet task must be a feature-qualified task id such as <feature>/<NN>.')
  }
  return value.trim()
}

/**
 * Push one `- Name: value` list field. A value that spans several lines keeps
 * every continuation line indented to the list item's content column so the
 * markdown still reads as the same field instead of leaking bare lines.
 */
function pushTaskPacketTextField(lines: string[], name: string, value: string): void {
  const [first = '', ...continuations] = value.split(/\r\n?|\n/u)
  lines.push(`  - ${name}: ${first}`)
  for (const continuation of continuations) lines.push(`    ${continuation}`)
}

function renderTaskPacketMarkdown(packet: TaskPacket, cwd: string): string {
  const lines: string[] = [
    `# Task Packet ${packet.contract.id} — ${packet.contract.title}`,
    '',
    '## Task contract',
    `- Id: ${packet.contract.id}`,
    `- Title: ${packet.contract.title}`,
    `- Goal: ${packet.contract.goal}`,
    '- Acceptance:',
    ...packet.contract.acceptance.map(item => `  - ${item}`),
    '- Non-goals:',
    ...packet.contract.nonGoals.map(item => `  - ${item}`),
    '',
    '## Assigned resources',
    `- Mode: ${packet.resources.readOnly ? 'read-only Task' : 'write Task'}`,
    `- Working directory: ${cwd}`,
    `- Context directory: ${packet.context.directory}`,
    `- Ticket file: ${packet.context.ticket}`,
    `- Spec excerpt file: ${packet.context.specExcerpt}`,
    `- Facts file: ${packet.context.facts}`,
    `- Contracts file: ${packet.context.contracts}`,
  ]
  if (packet.resources.repos.length === 0) {
    lines.push('- Repositories: (none assigned)')
  }
  for (const repo of packet.resources.repos) {
    lines.push(`- Repository \`${repo.repo}\``)
    lines.push(`  - Requirement worktree: ${repo.requirementWorktree}`)
    if (repo.taskWorktree !== undefined) lines.push(`  - Task worktree: ${repo.taskWorktree}`)
    if (repo.branch !== undefined) lines.push(`  - Branch: ${repo.branch}`)
    if (repo.baseline !== undefined) lines.push(`  - Baseline: ${repo.baseline}`)
    if (repo.contractTag !== undefined) lines.push(`  - Contract tag: ${repo.contractTag}`)
    if (repo.writablePaths.length === 0) {
      lines.push('  - Writable paths: (none)')
    } else {
      lines.push('  - Writable paths:')
      for (const path of repo.writablePaths) lines.push(`    - ${path}`)
    }
    if (repo.writableModules.length === 0) {
      lines.push('  - Writable modules: (none)')
    } else {
      lines.push('  - Writable modules:')
      for (const module of repo.writableModules) lines.push(`    - ${module}`)
    }
    if (repo.testEnvironment !== undefined) {
      pushTaskPacketTextField(lines, 'Test environment', repo.testEnvironment)
      lines.push('  - Test environment note: context for the change-relevant tests you run; the Host runs the configured full verification after integration, so do not run a full-suite command such as `pnpm check` yourself.')
    }
    if (repo.testEvidence !== undefined) pushTaskPacketTextField(lines, 'Test evidence', repo.testEvidence)
  }
  lines.push('', '## Confirmed facts')
  lines.push(`- Facts file: ${packet.context.facts}`)
  if (packet.facts.length === 0) {
    lines.push('- Cited records: (none cited)')
  } else {
    lines.push('- Cited records:')
    for (const fact of packet.facts) lines.push(`  - \`${fact.id}\`: ${fact.path}`)
  }
  if (packet.regression !== undefined) {
    const regression = packet.regression
    lines.push('', '## Bug diagnosis and regression')
    lines.push(`- Diagnosis protocol: ${regression.protocolReference}`)
    lines.push('- Protocol steps:')
    for (const step of regression.protocolSteps) lines.push(`  - ${step}`)
    if (regression.phenomenon !== undefined) lines.push(`- Reported phenomenon: ${regression.phenomenon}`)
    if (regression.reproduction !== undefined) lines.push(`- Reported reproduction: ${regression.reproduction}`)
    if (regression.expected !== undefined) lines.push(`- Expected: ${regression.expected}`)
    if (regression.actual !== undefined) lines.push(`- Actual: ${regression.actual}`)
    lines.push('- Required regression evidence in the done Report:')
    lines.push(`  - Reproduction evidence: ${regression.requirements.reproductionEvidence}`)
    lines.push(`  - Post-fix result: ${regression.requirements.postFixResult}`)
  }
  lines.push('', '## Permissions and tools')
  lines.push(`- Tools: ${packet.permissions.tools.join(', ')}`)
  lines.push(`- Skills: ${packet.permissions.skills.length === 0 ? '(none)' : packet.permissions.skills.join(', ')}`)
  lines.push('- Read boundary:')
  for (const entry of packet.permissions.readBoundary) lines.push(`  - ${entry}`)
  lines.push('- Write boundary:')
  for (const entry of packet.permissions.writeBoundary) lines.push(`  - ${entry}`)
  lines.push('- When to report or ask:')
  for (const entry of packet.permissions.whenToReportOrAsk) lines.push(`  - ${entry}`)
  if (packet.permissions.modelRoute === undefined) {
    lines.push('- Model route: inherit the Domain Lead model')
  } else {
    const effort = packet.permissions.modelRoute.reasoningEffort
    lines.push(
      `- Model route: ${packet.permissions.modelRoute.provider}/${packet.permissions.modelRoute.model}`
        + (effort === undefined ? '' : ` (reasoning effort ${effort})`),
    )
  }
  lines.push('', '## Delivery contract', '- Deliver the Report as the final assistant message: one JSON object with the fields below and nothing else.')
  lines.push(`- Fields: ${packet.delivery.report.fields.join(', ')}`)
  lines.push(`- Statuses: ${packet.delivery.report.statuses.join(', ')}`)
  lines.push('- Rules:')
  for (const rule of packet.delivery.report.rules) lines.push(`  - ${rule}`)
  return lines.join('\n')
}

/**
 * Recover the assigned resources from the Task Packet markdown that T11 writes
 * into the Worker Session log. The markdown is the authoritative dispatch
 * input for integration; this parser never fills missing fields from other
 * sources and rejects incomplete or ambiguous blocks.
 * @param markdown - Worker-facing Task Packet markdown recovered from the log.
 * @returns task identity and the assigned resources block.
 */
export function parseTaskPacketMarkdown(markdown: string): ParsedTaskPacket {
  const lines = markdown.replace(/\r\n?/gu, '\n').split('\n')
  let taskId = ''
  let title = ''
  for (const line of lines) {
    const match = /^# Task Packet (\S+) — (.*)$/u.exec(line)
    if (match !== null) {
      taskId = match[1] ?? ''
      title = (match[2] ?? '').trim()
      break
    }
  }
  if (taskId === '') {
    fail('invalid-contract', 'The Worker Session log has no parseable "# Task Packet <id> — <title>" heading.')
  }
  const headingIndex = lines.findIndex(line => /^## Assigned resources\s*$/u.test(line))
  if (headingIndex === -1) {
    fail('invalid-contract', `Task Packet ${taskId} in the Worker Session log has no "## Assigned resources" block.`)
  }
  let end = lines.length
  for (let index = headingIndex + 1; index < lines.length; index += 1) {
    if (/^## /u.test(lines[index] ?? '')) {
      end = index
      break
    }
  }
  const section = lines.slice(headingIndex + 1, end)
  let readOnly: boolean | undefined
  let cwd: string | undefined
  let contextDirectory: string | undefined
  let contextTicket: string | undefined
  let contextSpecExcerpt: string | undefined
  let contextFacts: string | undefined
  let contextContracts: string | undefined
  const repos: TaskPacketRepoResource[] = []
  interface DraftRepo extends Partial<TaskPacketRepoResource> {
    repo: string
    writablePaths: string[]
    writableModules: string[]
  }
  let current: DraftRepo | undefined
  let listField: 'writablePaths' | 'writableModules' | undefined
  // The free-text fields keep the lines indented to the list item's content
  // column as continuation lines of the same field.
  let textField: 'testEnvironment' | 'testEvidence' | undefined
  const finalize = (): void => {
    if (current === undefined) return
    if (current.requirementWorktree === undefined || current.requirementWorktree.trim() === '') {
      fail('invalid-resources', `Recovered Task Packet repository ${JSON.stringify(current.repo)} has no requirement worktree.`)
    }
    if (readOnly === false && (current.taskWorktree === undefined || current.taskWorktree.trim() === '')) {
      fail('invalid-resources', `Recovered Task Packet repository ${JSON.stringify(current.repo)} has no task worktree.`)
    }
    if (readOnly === false && (current.branch === undefined || current.branch.trim() === '')) {
      fail('invalid-resources', `Recovered Task Packet repository ${JSON.stringify(current.repo)} has no task branch.`)
    }
    if (readOnly === false && (current.baseline === undefined || current.baseline.trim() === '')) {
      fail('invalid-resources', `Recovered Task Packet repository ${JSON.stringify(current.repo)} has no baseline.`)
    }
    repos.push({
      repo: current.repo,
      requirementWorktree: current.requirementWorktree,
      ...(current.taskWorktree === undefined ? {} : { taskWorktree: current.taskWorktree }),
      ...(current.branch === undefined ? {} : { branch: current.branch }),
      ...(current.baseline === undefined ? {} : { baseline: current.baseline }),
      ...(current.contractTag === undefined ? {} : { contractTag: current.contractTag }),
      writablePaths: current.writablePaths,
      writableModules: current.writableModules,
      ...(current.testEnvironment === undefined ? {} : { testEnvironment: current.testEnvironment }),
      ...(current.testEvidence === undefined ? {} : { testEvidence: current.testEvidence }),
    })
    current = undefined
  }
  for (const line of section) {
    if (textField !== undefined) {
      if (current !== undefined && line.startsWith('    ')) {
        current[textField] = `${current[textField] ?? ''}\n${line.slice(4)}`
        continue
      }
      textField = undefined
    }
    if (line.startsWith('- ')) {
      listField = undefined
      const value = line.slice(2).trim()
      if (value.startsWith('Mode:')) {
        const mode = value.slice('Mode:'.length).trim()
        if (mode === 'write Task') readOnly = false
        else if (mode === 'read-only Task') readOnly = true
        else fail('invalid-contract', `Recovered Task Packet has an unknown mode ${JSON.stringify(mode)}.`)
        continue
      }
      if (value.startsWith('Working directory:')) {
        cwd = value.slice('Working directory:'.length).trim()
        continue
      }
      if (value.startsWith('Context directory:')) {
        contextDirectory = value.slice('Context directory:'.length).trim()
        continue
      }
      if (value.startsWith('Ticket file:')) {
        contextTicket = value.slice('Ticket file:'.length).trim()
        continue
      }
      if (value.startsWith('Spec excerpt file:')) {
        contextSpecExcerpt = value.slice('Spec excerpt file:'.length).trim()
        continue
      }
      if (value.startsWith('Facts file:')) {
        contextFacts = value.slice('Facts file:'.length).trim()
        continue
      }
      if (value.startsWith('Contracts file:')) {
        contextContracts = value.slice('Contracts file:'.length).trim()
        continue
      }
      const repoMatch = /^Repository `([^`]+)`$/u.exec(value)
      if (repoMatch !== null) {
        finalize()
        current = { repo: repoMatch[1] ?? '', writablePaths: [], writableModules: [] }
        continue
      }
      // "Repositories: (none)" and any unknown top-level bullet are ignored.
      continue
    }
    if (line.startsWith('    - ')) {
      if (current !== undefined && listField !== undefined) {
        const item = line.slice('    - '.length).trim()
        if (item !== '') current[listField].push(item)
      }
      continue
    }
    if (line.startsWith('  - ')) {
      listField = undefined
      if (current === undefined) continue
      const value = line.slice(4)
      const field = /^([^:]+):(?:[ \t]*(.*))$/u.exec(value)
      if (field === null) continue
      const name = (field[1] ?? '').trim()
      const rawValue = (field[2] ?? '').trim()
      if (name === 'Requirement worktree') current.requirementWorktree = rawValue
      else if (name === 'Task worktree') current.taskWorktree = rawValue
      else if (name === 'Branch') current.branch = rawValue
      else if (name === 'Baseline') current.baseline = rawValue
      else if (name === 'Contract tag') current.contractTag = rawValue
      else if (name === 'Test environment') {
        current.testEnvironment = rawValue
        textField = 'testEnvironment'
      } else if (name === 'Test evidence') {
        current.testEvidence = rawValue
        textField = 'testEvidence'
      }
      else if (name === 'Writable paths') {
        if (rawValue === '') listField = 'writablePaths'
        else if (rawValue === '(none)') current.writablePaths = []
        else if (rawValue !== '') current.writablePaths.push(rawValue)
      } else if (name === 'Writable modules') {
        if (rawValue === '') listField = 'writableModules'
        else if (rawValue === '(none)') current.writableModules = []
        else if (rawValue !== '') current.writableModules.push(rawValue)
      }
      continue
    }
    if (line.trim() !== '') listField = undefined
  }
  finalize()
  if (readOnly === undefined) {
    fail('invalid-contract', `Recovered Task Packet ${taskId} has no Mode line.`)
  }
  if (cwd === undefined || cwd === '') {
    fail('invalid-contract', `Recovered Task Packet ${taskId} has no working directory.`)
  }
  if (!readOnly && repos.length === 0) {
    fail('invalid-resources', `Recovered write Task Packet ${taskId} assigns no repositories.`)
  }
  const seenRepos = new Set<string>()
  for (const repo of repos) {
    if (seenRepos.has(repo.repo)) {
      fail('invalid-resources', `Recovered Task Packet ${taskId} lists repository ${JSON.stringify(repo.repo)} more than once.`)
    }
    seenRepos.add(repo.repo)
    if (readOnly && (repo.writablePaths.length > 0 || repo.writableModules.length > 0)) {
      fail('invalid-resources', `Recovered read-only Task Packet ${taskId} assigns writable paths or modules to ${JSON.stringify(repo.repo)}.`)
    }
  }
  const context = contextDirectory !== undefined
    && contextTicket !== undefined
    && contextSpecExcerpt !== undefined
    && contextFacts !== undefined
    && contextContracts !== undefined
    ? {
      directory: contextDirectory,
      ticket: contextTicket,
      specExcerpt: contextSpecExcerpt,
      facts: contextFacts,
      contracts: contextContracts,
    }
    : undefined
  return {
    taskId,
    title,
    readOnly,
    cwd,
    resources: { readOnly, repos, ...(context === undefined ? {} : { context }) },
  }
}

/**
 * Build the bug-only diagnosis and regression plan from the ticket's recorded
 * bug report. The protocol is attached rather than assumed so the fix Worker
 * receives the same requirements the reporter saw.
 * @param task - the bug ticket view being dispatched.
 * @returns the complete regression plan carried by the Task Packet.
 */
function buildRegressionPlan(task: TaskView): TaskPacketRegressionPlan {
  const phenomenon = task.phenomenon?.trim()
  const reproduction = task.reproduction?.trim()
  const expected = task.expected?.trim()
  const actual = task.actual?.trim()
  return {
    protocolReference: TASK_PACKET_DIAGNOSIS_PROTOCOL_REFERENCE,
    protocolSteps: [...TASK_PACKET_DIAGNOSIS_STEPS],
    ...(phenomenon === undefined || phenomenon === '' ? {} : { phenomenon }),
    ...(reproduction === undefined || reproduction === '' ? {} : { reproduction }),
    ...(expected === undefined || expected === '' ? {} : { expected }),
    ...(actual === undefined || actual === '' ? {} : { actual }),
    requirements: {
      reproductionEvidence: REPRODUCTION_EVIDENCE_REQUIREMENT,
      postFixResult: POST_FIX_RESULT_REQUIREMENT,
    },
  }
}

function deliveryContract(bug: boolean): TaskPacketDelivery {
  return {
    report: {
      channel: TASK_PACKET_REPORT_CHANNEL,
      format: 'json',
      fields: [...TASK_PACKET_REPORT_FIELDS],
      statuses: [...REPORT_STATUSES],
      rules: [...TASK_PACKET_REPORT_RULES, ...(bug ? BUG_REPORT_RULES : [])],
    },
  }
}

/**
 * Create the Task Packet validation/build operation surface.
 * @param deps - shared Workspace, Task, and Task worktree operations.
 * @returns Task Packet operations for the bound Domain Lead.
 */
export function createTaskPacketOperations(deps: {
  workspace: WorkspaceOperations
  tasks: TaskOperations
  worktrees: TaskWorktreeOperations
  /** Shared local Git runner used for contract-tag existence checks. */
  git?: GitRunner
}): TaskPacketOperations {
  const { workspace, tasks, worktrees } = deps
  const git = deps.git ?? createGitRunner({ timeoutMs: 120_000, concurrency: 4 })

  return {
    async validate(input) {
      input.signal?.throwIfAborted()
      const bound = await workspace.requireBoundMain({
        agent: input.agent,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      const root = bound.workspace.root
      input.signal?.throwIfAborted()

      if (input.feature === undefined || input.task === undefined) {
        fail('invalid-contract', 'Task Packet validation requires feature and task id (<feature>/<NN>).')
      }
      const taskId = requireTaskIdText(input.task)
      const read = await tasks.read({
        agent: input.agent,
        feature: input.feature,
        task: taskId,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      if (read.workspace !== root) {
        fail(
          'workspace-changed',
          `The Session's bound Workspace changed from ${root} to ${read.workspace} while validating the Task Packet.`,
        )
      }

      const goal = requireText('goal', input.goal)
      const acceptance = requireTextList('acceptance', input.acceptance, 'invalid-contract')
      if (acceptance.length === 0) {
        fail('invalid-contract', 'Task Packet acceptance must contain at least one acceptance criterion.')
      }
      const nonGoals = requireTextList('nonGoals', input.nonGoals, 'invalid-contract')
      if (nonGoals.length === 0) {
        fail('invalid-contract', 'Task Packet nonGoals must state at least one non-goal.')
      }

      const readOnly = input.readOnly ?? false
      if (typeof readOnly !== 'boolean') {
        fail('invalid-read-only', 'Task Packet readOnly must be a boolean.')
      }
      if (!Array.isArray(input.repos)) {
        fail('invalid-resources', 'Task Packet repos must be an array of per-repository resources.')
      }
      const resources = input.repos.map((entry, index) => normalizeResourceInput(entry, index))
      const seenRepos = new Set<string>()
      for (const resource of resources) {
        if (seenRepos.has(resource.repo)) {
          fail(
            'invalid-resources',
            `Repository ${JSON.stringify(resource.repo)} is listed more than once in the Task Packet resources.`,
          )
        }
        seenRepos.add(resource.repo)
      }

      // An explicit testEnvironment wins. Only an omitted one or the derived
      // plan's default guidance text gives way to the repo slot's confirmed
      // environment setup convention. Without a setup the packet stays exactly
      // as before. This is a hint, never a gate: the Host does not run setup or
      // check for `.venv` / `node_modules`.
      const setupByRepo = await readTaskPacketSetupDefaults(root)
      for (const resource of resources) {
        const setup = Object.hasOwn(setupByRepo, resource.repo) ? setupByRepo[resource.repo] : undefined
        if (setup === undefined) continue
        if (resource.testEnvironment !== undefined && resource.testEnvironment !== DEFAULT_TASK_TEST_ENVIRONMENT) continue
        resource.testEnvironment = taskTestEnvironmentForSetup(setup)
      }
      if (!readOnly && resources.length === 0) {
        fail(
          'invalid-resources',
          'A Task Packet must assign at least one write repository, or be explicitly marked readOnly.',
        )
      }
      if (readOnly) {
        for (const resource of resources) {
          if (resource.writablePaths.length > 0 || resource.writableModules.length > 0) {
            fail(
              'invalid-read-only',
              `A read-only Task Packet cannot assign writable paths or modules (repository ${JSON.stringify(resource.repo)}).`,
            )
          }
        }
      } else {
        for (const resource of resources) {
          if (resource.writablePaths.length === 0 && resource.writableModules.length === 0) {
            fail(
              'invalid-resources',
              `Write repository ${JSON.stringify(resource.repo)} must list at least one allowed writable path or module.`,
              { repo: resource.repo },
            )
          }
          if (resource.testEnvironment === undefined && resource.testEvidence === undefined) {
            fail(
              'invalid-resources',
              `Write repository ${JSON.stringify(resource.repo)} must provide a test environment or test evidence.`,
              { repo: resource.repo },
            )
          }
        }
      }

      const layout = await inspectWorkspaceLayout(root)
      const listed = new Set(layout.repos.filter(candidate => candidate.listed).map(candidate => candidate.slot))
      const rowsBySlot = new Map<string, RepositoryContractRow>()
      for (const row of (await readRepositoryContractTable(root)).rows) {
        listed.add(row.repo)
        rowsBySlot.set(row.repo, row)
      }
      for (const resource of resources) {
        const repo = layout.repos.find(
          candidate => candidate.slot === resource.repo && (candidate.listed || listed.has(candidate.slot)),
        )
        if (repo === undefined) {
          fail(
            'resource-missing',
            `Repository ${JSON.stringify(resource.repo)} is not listed in the Workspace repository table (WORKSPACE.md).`,
            { repo: resource.repo },
          )
        }
        if (!repo.isWorktree) {
          fail(
            'resource-missing',
            `Requirement worktree for repository ${JSON.stringify(resource.repo)} is missing or is not a Git worktree at ${repo.path}.`,
            { repo: resource.repo, path: repo.path },
          )
        }
        const type = repo.type ?? rowsBySlot.get(resource.repo)?.type ?? 'dev'
        if (!readOnly && type === 'reference') {
          fail(
            'invalid-resources',
            `Repository ${JSON.stringify(resource.repo)} is a reference repository (type reference) and is read-only; `
              + 'it cannot be assigned to a write Task. Reference repositories are for reading only.',
            { repo: resource.repo, type },
          )
        }
      }

      const factsInput = normalizeFactInputs(input.facts)
      const permissions = normalizePermissions(input.permissions, readOnly)

      let cwd = root
      const resolvedRepos: TaskPacketRepoResource[] = []
      /** The validated contract tag of a contract row; dev / reference rows carry none. */
      const contractTagOf = (slot: string): string | undefined => {
        const row = rowsBySlot.get(slot)
        return row?.type === 'contract' ? row.contract : undefined
      }
      if (readOnly) {
        for (const resource of resources) {
          const repo = layout.repos.find(
            candidate => candidate.slot === resource.repo && (candidate.listed || listed.has(candidate.slot)),
          )
          const contractTag = contractTagOf(resource.repo)
          resolvedRepos.push({
            repo: resource.repo,
            requirementWorktree: repo?.path ?? '',
            ...(contractTag === undefined ? {} : { contractTag }),
            writablePaths: [],
            writableModules: [],
            ...(resource.testEnvironment === undefined ? {} : { testEnvironment: resource.testEnvironment }),
            ...(resource.testEvidence === undefined ? {} : { testEvidence: resource.testEvidence }),
          })
        }
      } else {
        const inspection = await worktrees.inspect({
          agent: input.agent,
          feature: read.feature,
          task: read.task.id,
          repos: resources.map(resource => resource.repo),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        if (inspection.workspace !== root || inspection.taskId !== read.task.id) {
          fail(
            'workspace-changed',
            `The Task ${read.task.id} changed Workspace while validating the Task Packet.`,
          )
        }
        cwd = inspection.taskRoot
        for (const resource of resources) {
          const repoState = inspection.repos.find(candidate => candidate.repo === resource.repo)
          if (repoState === undefined || !repoState.present) {
            const reason = repoState?.reason ?? 'the task worktree was not reported by the Task worktree inspection'
            fail(
              'resource-missing',
              `Task worktree for repository ${JSON.stringify(resource.repo)} is not created and ready: ${reason}. `
                + 'The Task Packet does not create or expand resources; create the task worktree first.',
              { repo: resource.repo, reason },
            )
          }
          if (repoState.baseline === undefined) {
            fail(
              'resource-missing',
              `Task worktree for repository ${JSON.stringify(resource.repo)} has no baseline commit.`,
              { repo: resource.repo },
            )
          }
          const contractTag = contractTagOf(resource.repo)
          resolvedRepos.push({
            repo: resource.repo,
            requirementWorktree: repoState.requirementPath,
            taskWorktree: repoState.worktreePath,
            branch: repoState.branch,
            baseline: repoState.baseline,
            ...(contractTag === undefined ? {} : { contractTag }),
            writablePaths: resource.writablePaths,
            writableModules: resource.writableModules,
            ...(resource.testEnvironment === undefined ? {} : { testEnvironment: resource.testEnvironment }),
            ...(resource.testEvidence === undefined ? {} : { testEvidence: resource.testEvidence }),
          })
        }
      }

      // A Task Packet may reference several contract repositories, each with
      // its own contract tag recorded in the repository table. Before the
      // Packet (and its contracts.md context) is built, every referenced
      // contract tag must exist in its contract repository; a missing or
      // non-existent tag fails the whole validation and materializes nothing.
      const contractTagCheck = await checkContractTags({
        workspaceRoot: root,
        repos: resolvedRepos.map(repo => repo.repo),
        rows: [...rowsBySlot.values()],
        git,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      if (!contractTagCheck.ok) {
        fail('contract-tag-missing', contractTagCheck.message, {
          problems: contractTagCheck.problems.map(problem => ({
            repo: problem.repo,
            ...(problem.tag === undefined ? {} : { tag: problem.tag }),
            reason: problem.reason,
          })),
        })
      }

      const facts: TaskPacketFact[] = []
      for (const fact of factsInput) {
        facts.push(await resolveFact(root, fact))
      }

      // The context subset is a persisted, per-ticket set of files next to the
      // task worktrees. Refreshing it on every validated packet keeps the
      // files current without appending duplicates; the Task Packet carries
      // only absolute references to them.
      let contextFiles: TaskContextFiles
      try {
        const ticketContent = await readFile(join(root, read.task.file), 'utf8')
        contextFiles = await materializeTaskContext({
          workspaceRoot: root,
          feature: read.feature,
          taskId: read.task.id,
          ticketNumber: read.task.number,
          ticketContent,
          facts,
          repos: resolvedRepos.map(repo => repo.repo),
        })
      } catch (error) {
        if (error instanceof TaskContextError) fail(error.code, error.message, error.details)
        throw error
      }
      const factReferences: TaskPacketFactReference[] = facts.map(fact => ({
        id: fact.id,
        path: contextFiles.facts,
      }))

      // A Kind: bug ticket carries the plugin's diagnosis protocol and the
      // explicit regression evidence its done Report must contain. Ordinary
      // Tasks keep the exact packet shape and delivery rules they had before.
      const regression = isBugKind(read.task.kind) ? buildRegressionPlan(read.task) : undefined
      const packet: TaskPacket = {
        contract: {
          id: read.task.id,
          title: read.task.title,
          goal,
          acceptance,
          nonGoals,
        },
        resources: {
          readOnly,
          repos: resolvedRepos,
          context: contextFiles,
        },
        context: contextFiles,
        facts: factReferences,
        permissions,
        ...(regression === undefined ? {} : { regression }),
        delivery: deliveryContract(regression !== undefined),
      }
      return {
        workspace: root,
        feature: read.feature,
        taskId: read.task.id,
        readOnly,
        cwd,
        context: contextFiles,
        packet,
        markdown: renderTaskPacketMarkdown(packet, cwd),
      }
    },
  }
}
