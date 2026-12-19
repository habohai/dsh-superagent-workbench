/**
 * Explicit local-bug-ticket -> external issue push.
 *
 * This operation runs only when the planning Session calls it after an explicit
 * human request. It resolves the target repository from the Workspace, reads
 * that repository's Git remote, detects Gitee/GitHub/GitLab, reuses an
 * existing `External` entry as the idempotency key, creates or updates exactly
 * one issue, and writes the resulting link back into the local ticket head.
 *
 * The local ticket remains the single source of truth. No other ticket state
 * changes, no external issue is closed, and no work item API is called.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { GitRunner } from './git-runner.js'
import { inspectWorkspaceLayout } from './workspace-layout.js'
import { createTrackerTokenResolver } from './credential-resolver.js'
import type { TrackerTokenResolver } from './credential-resolver.js'
import { renderExternalIssueDraft } from './external-issue.js'
import {
  TRACKER_LABELS,
  TRACKER_PLATFORMS,
  apiCloseFailureMessage,
  apiFailureMessage,
  issueCloseRequest,
  issueRequest,
  parseIssueResponse,
  parseTrackerRemote,
  sanitizeRemoteUrl,
  trackerIssueLocation,
  trackerCliHint,
  trackerCredentialRefs,
} from './issue-tracker.js'
import type { TrackerPlatform, TrackerRemote } from './issue-tracker.js'
import {
  formatExternalReference,
  isBugKind,
  normalizeNumberKey,
  ticketExternalKey,
} from './task-tickets.js'
import type { TicketExternalReference } from './task-tickets.js'
import type { TaskOperations, TaskView } from './task-operations.js'
import type { WorkspaceOperations } from './workspace-operations.js'

/** Stable failure codes for the explicit push. */
export type ExternalIssueErrorCode =
  | 'not-bug-ticket'
  | 'repo-not-found'
  | 'repo-required'
  | 'remote-not-found'
  | 'remote-unsupported'
  | 'invalid-external'
  | 'invalid-selection'
  | 'missing-credential'
  | 'api-failure'
  | 'write-back-failed'
  | 'workspace-changed'

/** Typed push failure. */
export class ExternalIssueError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable reason naming the missing credential or permission.
   * @param details - optional safe structured facts.
   */
  constructor(
    readonly code: ExternalIssueErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'ExternalIssueError'
  }
}

/** One request the default HTTP transport performs. */
export interface IssueTrackerTransportRequest {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT'
  url: string
  headers: Record<string, string>
  body?: string
  signal?: AbortSignal
}

/** Response returned by a tracker transport. */
export interface IssueTrackerTransportResponse {
  status: number
  body: string
}

/** Transport seam; tests inject a stub so no request reaches the network. */
export type IssueTrackerTransport = (
  request: IssueTrackerTransportRequest,
) => Promise<IssueTrackerTransportResponse>

/** One repository worktree the push may target. */
export interface PushRepository {
  slot: string
  path: string
  isWorktree: boolean
}

/** Input for one explicit push. */
export interface ExternalIssuePushInput {
  agent: Agent
  feature: string
  task: string
  /** Repository worktree slot from `WORKSPACE.md`; optional when unique. */
  repo?: string
  signal?: AbortSignal
}

/** Result of one explicit push. */
export interface ExternalIssuePushResult {
  workspace: string
  feature: string
  task: TaskView
  repo: string
  platform: TrackerPlatform
  ownerRepo: string
  external: TicketExternalReference
  created: boolean
  updated: boolean
  changed: boolean
  credentialSource: string
}

/** One issue the human explicitly selected to close from the review closeout. */
export interface ExternalIssueCloseSelection {
  /** Feature-qualified local ticket id, such as `demo/02`. */
  task: string
  platform: TrackerPlatform
  ownerRepo: string
  number: string
}

/** Input for the explicitly authorized external issue close. */
export interface ExternalIssueCloseInput {
  agent: Agent
  feature: string
  /** Only these human-selected issues are closed; nothing else changes. */
  issues?: readonly ExternalIssueCloseSelection[]
  /** True only when the human explicitly approved the whole closeable batch. */
  closeAllCloseable?: boolean
  signal?: AbortSignal
}

/** Outcome of one requested external issue close. */
export type ExternalIssueCloseStatus = 'closed' | 'already-closed' | 'skipped' | 'failed'

/** Result of one requested external issue close. */
export interface ExternalIssueCloseOutcome {
  /** Feature-qualified local ticket id the issue is attached to. */
  task: string
  /** `<platform>:<owner/repo>#<number>` identity of the external issue. */
  issue: string
  url: string
  status: ExternalIssueCloseStatus
  /** Failure or skip reason; also reports a failed ticket write-back. */
  reason?: string
  /** Whether the result was written back onto the local ticket. */
  writtenBack: boolean
}

/** Result of the explicitly authorized external issue close. */
export interface ExternalIssueCloseResult {
  workspace: string
  feature: string
  /** False means no authorization was given and no external issue was touched. */
  authorized: boolean
  changed: boolean
  outcomes: ExternalIssueCloseOutcome[]
  message: string
}

/** One external issue attached to a locally fixed bug ticket. */
export interface CloseableExternalIssue {
  task: string
  title: string
  platform: TrackerPlatform
  ownerRepo: string
  number: string
  url: string
  /** `<platform>:<owner/repo>#<number>` identity used by the close write-back. */
  key: string
}

/** Operations exposed through the task tool. */
export interface ExternalIssueCloseOperations {
  close(input: ExternalIssueCloseInput): Promise<ExternalIssueCloseResult>
}

/** Operations exposed through the task tool. */
export interface ExternalIssueOperations {
  push(input: ExternalIssuePushInput): Promise<ExternalIssuePushResult>
}

/** Dependencies of the push operations; tests replace the I/O seams. */
export interface ExternalIssueOperationsDependencies {
  workspace: Pick<WorkspaceOperations, 'requireBoundMain'>
  tasks: Pick<TaskOperations, 'read' | 'appendExternal'>
  git: GitRunner
  /** Repository lookup; defaults to the Workspace layout inspection. */
  repositories?: (root: string) => Promise<PushRepository[]>
  /** Token resolver; defaults to DSH credentials/environment/CLI. */
  resolveToken?: TrackerTokenResolver
  /** HTTP transport; defaults to `fetch`. */
  transport?: IssueTrackerTransport
  /** Per-request timeout for the default transport. */
  timeoutMs?: number
}

/** Dependencies of the explicitly authorized close; tests replace the I/O seams. */
export interface ExternalIssueCloseDependencies {
  workspace: Pick<WorkspaceOperations, 'requireBoundMain'>
  tasks: Pick<TaskOperations, 'list' | 'appendReport'>
  /** Token resolver; defaults to DSH credentials/environment/CLI. */
  resolveToken?: TrackerTokenResolver
  /** HTTP transport; defaults to `fetch`. */
  transport?: IssueTrackerTransport
  /** Per-request timeout for the default transport. */
  timeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 20_000

/** Prefix of the ticket Report reference that marks one closed external issue. */
export const EXTERNAL_CLOSE_REFERENCE_PREFIX = 'external-close:'

/** Prefix of the ticket Report reference that records one failed close attempt. */
export const EXTERNAL_CLOSE_FAILED_REFERENCE_PREFIX = 'external-close-failed:'

/**
 * Human-readable and case-insensitive identity of one external issue, such as
 * `gitee:acme/widgets#42`.
 * @param reference - platform, owner/repo, and issue number.
 * @returns the identity string used in messages and ticket references.
 */
export function externalIssueKey(
  reference: Pick<TicketExternalReference, 'platform' | 'ownerRepo' | 'number'>,
): string {
  return `${reference.platform.toLocaleLowerCase()}:`
    + `${reference.ownerRepo.toLocaleLowerCase()}#${normalizeNumberKey(reference.number)}`
}

/**
 * Ticket Report reference that records a successful close.
 * @param reference - closed external issue.
 * @returns the `external-close:` reference.
 */
export function externalIssueCloseReference(
  reference: Pick<TicketExternalReference, 'platform' | 'ownerRepo' | 'number'>,
): string {
  return `${EXTERNAL_CLOSE_REFERENCE_PREFIX}${externalIssueKey(reference)}`
}

/**
 * Ticket Report reference that records a failed close attempt. A failure never
 * uses the success marker, so a later authorized retry still closes the issue.
 * @param reference - external issue whose close failed.
 * @returns the `external-close-failed:` reference.
 */
export function externalIssueCloseFailureReference(
  reference: Pick<TicketExternalReference, 'platform' | 'ownerRepo' | 'number'>,
): string {
  return `${EXTERNAL_CLOSE_FAILED_REFERENCE_PREFIX}${externalIssueKey(reference)}`
}

/**
 * Whether the local ticket already records a successful close of this issue.
 * @param task - local Task ticket.
 * @param reference - external issue recorded on the ticket.
 * @returns true when a `done` Report carries the close reference.
 */
export function isExternalIssueClosedLocally(
  task: TaskView,
  reference: Pick<TicketExternalReference, 'platform' | 'ownerRepo' | 'number'>,
): boolean {
  const marker = externalIssueCloseReference(reference)
  return task.executionEntries.some(entry => entry.status === 'done' && entry.reference === marker)
}

/**
 * List the external issues attached to bug tickets that are fixed locally.
 *
 * A bug ticket counts as fixed locally once its execution is `done`. Issues
 * already recorded as closed are excluded, so the closeout never offers to
 * close the same issue twice.
 * @param tasks - the feature's Task tickets.
 * @returns closeable external issues, in ticket order.
 */
export function listCloseableExternalIssues(
  tasks: readonly TaskView[],
): CloseableExternalIssue[] {
  const closeable: CloseableExternalIssue[] = []
  for (const task of tasks) {
    if (!isBugKind(task.kind) || task.execution !== 'done') continue
    for (const external of task.externals) {
      if (isExternalIssueClosedLocally(task, external)) continue
      closeable.push({
        task: task.id,
        title: task.title,
        platform: external.platform,
        ownerRepo: external.ownerRepo,
        number: external.number,
        url: external.url,
        key: externalIssueKey(external),
      })
    }
  }
  return closeable
}

function isTrackerPlatform(value: unknown): value is TrackerPlatform {
  return typeof value === 'string' && (TRACKER_PLATFORMS as readonly string[]).includes(value)
}

function externalIssueHost(url: string): string | undefined {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    return parsed.port === '' ? parsed.hostname : `${parsed.hostname}:${parsed.port}`
  } catch {
    return undefined
  }
}

async function isGitRepository(path: string): Promise<boolean> {
  try {
    const info = await stat(join(path, '.git'))
    return info.isDirectory() || info.isFile()
  } catch {
    return false
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Default `fetch` transport for tracker requests. It never logs the headers or
 * body, and it turns transport failures into a typed API failure.
 * @param timeoutMs - per-request timeout.
 * @returns a transport backed by the runtime `fetch`.
 */
export function createFetchTransport(timeoutMs: number = DEFAULT_TIMEOUT_MS): IssueTrackerTransport {
  return async (request) => {
    const signals = [AbortSignal.timeout(timeoutMs)]
    if (request.signal !== undefined) signals.push(request.signal)
    let response: Response
    try {
      response = await fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals),
      })
    } catch (error) {
      if (request.signal?.aborted === true) {
        const reason = request.signal.reason
        throw reason instanceof Error ? reason : new Error('The external issue push was cancelled.')
      }
      const origin = (() => {
        try {
          return new URL(request.url).origin
        } catch {
          return 'the tracker'
        }
      })()
      throw new ExternalIssueError(
        'api-failure',
        `Could not reach ${origin}: ${errorMessage(error)}. No external issue was created or changed.`,
      )
    }
    return { status: response.status, body: await response.text() }
  }
}

/**
 * Load the repository worktrees declared by the Workspace layout.
 * Shared with the issue import, which needs the same remote detection.
 * @param root - Workspace root.
 * @returns the repository worktree slots.
 */
export async function loadRepositories(root: string): Promise<PushRepository[]> {
  const layout = await inspectWorkspaceLayout(root)
  return layout.repos.map(repo => ({
    slot: repo.slot,
    path: repo.path,
    isWorktree: repo.isWorktree,
  }))
}

/**
 * Choose the repository worktree whose remote names the tracker.
 * @param root - Workspace root.
 * @param requested - optional repository slot.
 * @param repositories - repository lookup.
 * @returns the chosen repository worktree.
 */
export async function chooseRepository(
  root: string,
  requested: string | undefined,
  repositories: (root: string) => Promise<PushRepository[]>,
): Promise<PushRepository> {
  const available = (await repositories(root)).filter(repo => repo.isWorktree)
  if (requested !== undefined) {
    const match = available.find(repo => repo.slot === requested)
    if (match !== undefined) return match
    throw new ExternalIssueError(
      'repo-not-found',
      `Repository worktree ${JSON.stringify(requested)} was not found in this Workspace. `
        + `Available repositories: ${available.map(repo => repo.slot).join(', ') || 'none'}.`,
      { available: available.map(repo => repo.slot) },
    )
  }
  if (available.length === 1) return available[0]!
  if (available.length === 0) {
    if (await isGitRepository(root)) return { slot: '.', path: root, isWorktree: true }
    throw new ExternalIssueError(
      'repo-required',
      'This Workspace has no repository worktree, so the target tracker remote cannot be detected. '
        + 'Add a repository worktree to WORKSPACE.md and retry.',
    )
  }
  throw new ExternalIssueError(
    'repo-required',
    'This Workspace has several repository worktrees; name the target one with repo. '
      + `Available repositories: ${available.map(repo => repo.slot).join(', ')}.`,
    { available: available.map(repo => repo.slot) },
  )
}

/**
 * Read the origin remote URL, falling back to the first configured remote.
 * @param git - Git runner.
 * @param path - repository worktree.
 * @param signal - optional cancellation signal.
 * @returns the remote URL.
 */
export async function resolveRemoteUrl(
  git: GitRunner,
  path: string,
  signal?: AbortSignal,
): Promise<string> {
  try {
    const origin = await git.run(['remote', 'get-url', 'origin'], {
      cwd: path,
      ...(signal === undefined ? {} : { signal }),
    })
    const url = origin.stdout.trim()
    if (url !== '') return url
  } catch {
    // Fall through to the first configured remote.
  }
  let remotes: string[] = []
  try {
    const listed = await git.run(['remote'], {
      cwd: path,
      ...(signal === undefined ? {} : { signal }),
    })
    remotes = listed.stdout.split(/\r?\n/u).map(line => line.trim()).filter(line => line !== '')
  } catch {
    remotes = []
  }
  const first = remotes[0]
  if (first === undefined) {
    throw new ExternalIssueError(
      'remote-not-found',
      `Repository ${path} has no Git remote, so no issue tracker can be detected. `
        + 'Add an origin remote for Gitee, GitHub, or GitLab and retry.',
    )
  }
  try {
    const resolved = await git.run(['remote', 'get-url', first], {
      cwd: path,
      ...(signal === undefined ? {} : { signal }),
    })
    const url = resolved.stdout.trim()
    if (url !== '') return url
  } catch {
    // Fall through to the typed failure below.
  }
  throw new ExternalIssueError(
    'remote-not-found',
    `Repository ${path} has a remote named ${JSON.stringify(first)} but its URL could not be read.`,
  )
}

function missingCredentialMessage(
  platform: TrackerPlatform,
  host: string,
  ownerRepo: string,
): string {
  const label = TRACKER_LABELS[platform]
  const refs = trackerCredentialRefs(platform).join(', ')
  return `No ${label} credential is available for ${host}. `
    + `Configure one of ${refs} in the DSH credentials store or environment, `
    + `or sign in with the ${trackerCliHint(platform)} login. `
    + `The credential must be allowed to create issues in ${ownerRepo}. `
    + 'No external issue was created or updated.'
}

function missingCloseCredentialMessage(
  platform: TrackerPlatform,
  host: string,
  ownerRepo: string,
): string {
  const label = TRACKER_LABELS[platform]
  const refs = trackerCredentialRefs(platform).join(', ')
  return `No ${label} credential is available for ${host}. `
    + `Configure one of ${refs} in the DSH credentials store or environment, `
    + `or sign in with the ${trackerCliHint(platform)} login. `
    + `The credential must be allowed to close issues in ${ownerRepo}. `
    + 'The external issue was not closed.'
}

function matchingExternal(
  task: TaskView,
  remote: TrackerRemote,
): TicketExternalReference | undefined {
  const matches = task.externals.filter(external => (
    external.platform === remote.platform
    && external.ownerRepo.toLocaleLowerCase() === remote.ownerRepo.toLocaleLowerCase()
  ))
  const numbers = new Set(matches.map(external => external.number))
  if (numbers.size > 1) {
    throw new ExternalIssueError(
      'invalid-external',
      `Ticket ${task.id} records several external issues for ${remote.platform}:${remote.ownerRepo} `
        + `(${[...numbers].join(', ')}). Keep one External entry per repository before pushing again.`,
    )
  }
  return matches[0]
}

interface ResolvedCloseTarget {
  task: TaskView
  external: TicketExternalReference
}

function normalizeCloseSelections(
  selections: readonly ExternalIssueCloseSelection[] | undefined,
): ExternalIssueCloseSelection[] {
  if (selections === undefined) return []
  const unique = new Map<string, ExternalIssueCloseSelection>()
  for (const [index, selection] of selections.entries()) {
    if (selection === null || typeof selection !== 'object' || Array.isArray(selection)) {
      throw new ExternalIssueError('invalid-selection', `issues[${index}] must be an object.`)
    }
    const task = typeof selection.task === 'string' ? selection.task.trim() : ''
    if (task === '') {
      throw new ExternalIssueError(
        'invalid-selection',
        `issues[${index}].task must be the feature-qualified local ticket id shown in the closeout.`,
      )
    }
    if (!isTrackerPlatform(selection.platform)) {
      throw new ExternalIssueError(
        'invalid-selection',
        `issues[${index}].platform must be one of ${TRACKER_PLATFORMS.join(', ')}.`,
      )
    }
    const ownerRepo = typeof selection.ownerRepo === 'string' ? selection.ownerRepo.trim() : ''
    if (ownerRepo === '' || ownerRepo.split('/').length < 2 || /[\s#]/u.test(ownerRepo)) {
      throw new ExternalIssueError(
        'invalid-selection',
        `issues[${index}].ownerRepo must be <owner>/<repo> exactly as the closeout shows it.`,
      )
    }
    const number = typeof selection.number === 'string' ? selection.number.trim() : ''
    if (!/^\d+$/u.test(number) || Number(number) <= 0) {
      throw new ExternalIssueError(
        'invalid-selection',
        `issues[${index}].number must be a positive issue number.`,
      )
    }
    const normalized: ExternalIssueCloseSelection = {
      task,
      platform: selection.platform,
      ownerRepo,
      number,
    }
    unique.set(`${task}\u0000${ticketExternalKey(normalized)}`, normalized)
  }
  return [...unique.values()]
}

function findTicket(tasks: readonly TaskView[], feature: string, wanted: string): TaskView | undefined {
  const value = wanted.trim().toLocaleLowerCase()
  if (value === '') return undefined
  return tasks.find(task => task.id.toLocaleLowerCase() === value)
    ?? tasks.find(task => task.id.toLocaleLowerCase() === `${feature}/${value}`.toLocaleLowerCase())
    ?? tasks.find(task => task.number.toLocaleLowerCase() === value)
}

function skippedOutcome(
  task: string,
  issue: string,
  url: string,
  reason: string,
): ExternalIssueCloseOutcome {
  return { task, issue, url, status: 'skipped', reason, writtenBack: false }
}

function resolveCloseSelection(
  tasks: readonly TaskView[],
  feature: string,
  selection: ExternalIssueCloseSelection,
): { target?: ResolvedCloseTarget; outcome?: ExternalIssueCloseOutcome } {
  const issue = externalIssueKey(selection)
  const task = findTicket(tasks, feature, selection.task)
  if (task === undefined) {
    return {
      outcome: skippedOutcome(
        selection.task,
        issue,
        '',
        `No local Task ticket ${JSON.stringify(selection.task)} exists in feature ${feature}.`,
      ),
    }
  }
  if (!isBugKind(task.kind)) {
    return {
      outcome: skippedOutcome(
        task.id,
        issue,
        '',
        `Ticket ${task.id} is not a bug ticket, so its external issue is not closeable.`,
      ),
    }
  }
  const external = task.externals.find(candidate => ticketExternalKey(candidate) === ticketExternalKey(selection))
  if (external === undefined) {
    return {
      outcome: skippedOutcome(
        task.id,
        issue,
        '',
        `Ticket ${task.id} does not record external issue ${issue}.`,
      ),
    }
  }
  if (task.execution !== 'done') {
    return {
      outcome: skippedOutcome(
        task.id,
        issue,
        external.url,
        `Ticket ${task.id} is ${task.execution}, not done; only issues attached to locally fixed bug tickets are closeable.`,
      ),
    }
  }
  if (isExternalIssueClosedLocally(task, external)) {
    return {
      outcome: {
        task: task.id,
        issue,
        url: external.url,
        status: 'already-closed',
        reason: 'The local ticket already records this issue as closed; no second close was sent.',
        writtenBack: false,
      },
    }
  }
  return { target: { task, external } }
}

function closeBatchTargets(tasks: readonly TaskView[]): ResolvedCloseTarget[] {
  const targets: ResolvedCloseTarget[] = []
  for (const item of listCloseableExternalIssues(tasks)) {
    const task = tasks.find(candidate => candidate.id === item.task)
    if (task === undefined) continue
    const external = task.externals.find(candidate => externalIssueKey(candidate) === item.key)
    if (external === undefined) continue
    targets.push({ task, external })
  }
  return targets
}

function closeResultMessage(input: {
  authorized: boolean
  closeable: readonly CloseableExternalIssue[]
  outcomes: readonly ExternalIssueCloseOutcome[]
}): string {
  if (!input.authorized) {
    const lines = [
      'Nothing was closed: closing external issues requires explicit human authorization.',
    ]
    if (input.closeable.length === 0) {
      lines.push('No external issue is attached to a locally fixed (done) bug ticket.')
    } else {
      lines.push(
        'Closeable external issues (pass the selected ones as issues, or set closeAllCloseable only after the human approves this batch):',
      )
      for (const issue of input.closeable) {
        lines.push(`- ${issue.task} — ${issue.key} ${issue.url}`)
      }
    }
    return lines.join('\n')
  }
  if (input.outcomes.length === 0) {
    return 'No closeable external issue was found; nothing was closed.'
  }
  const closed = input.outcomes.filter(outcome => outcome.status === 'closed').length
  const alreadyClosed = input.outcomes.filter(outcome => outcome.status === 'already-closed').length
  const failed = input.outcomes.filter(outcome => outcome.status === 'failed').length
  const skipped = input.outcomes.filter(outcome => outcome.status === 'skipped').length
  const lines = [
    `External issue close results: ${closed} closed, ${alreadyClosed} already closed, ${failed} failed, ${skipped} skipped.`,
  ]
  for (const outcome of input.outcomes) {
    lines.push(
      `- ${outcome.task} — ${outcome.issue}: ${outcome.status}`
        + `${outcome.reason === undefined ? '' : ` (${outcome.reason})`}`,
    )
  }
  return lines.join('\n')
}

function createCloseRunner(
  dependencies: Pick<ExternalIssueCloseDependencies, 'workspace' | 'tasks'>,
  resolveToken: TrackerTokenResolver,
  transport: IssueTrackerTransport,
): ExternalIssueCloseOperations {
  const queues = new Map<string, Promise<void>>()

  function runExclusive<T>(root: string, task: () => Promise<T>): Promise<T> {
    const previous = queues.get(root) ?? Promise.resolve()
    const next = previous.then(task, task)
    queues.set(root, next.then(() => undefined, () => undefined))
    return next
  }

  async function closeLocked(
    root: string,
    input: ExternalIssueCloseInput,
  ): Promise<ExternalIssueCloseResult> {
    const listed = await dependencies.tasks.list({
      agent: input.agent,
      feature: input.feature,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    const tasksNow = listed.tasks
    const selections = normalizeCloseSelections(input.issues)
    const authorized = selections.length > 0 || input.closeAllCloseable === true
    const closeable = listCloseableExternalIssues(tasksNow)
    if (!authorized) {
      return {
        workspace: root,
        feature: input.feature,
        authorized: false,
        changed: false,
        outcomes: [],
        message: closeResultMessage({ authorized: false, closeable, outcomes: [] }),
      }
    }

    const outcomes: ExternalIssueCloseOutcome[] = []
    const targets: ResolvedCloseTarget[] = []
    if (input.closeAllCloseable === true) {
      targets.push(...closeBatchTargets(tasksNow))
    } else {
      for (const selection of selections) {
        const resolved = resolveCloseSelection(tasksNow, input.feature, selection)
        if (resolved.outcome !== undefined) outcomes.push(resolved.outcome)
        else if (resolved.target !== undefined) targets.push(resolved.target)
      }
    }

    let changed = false
    for (const target of targets) {
      const external = target.external
      const issue = externalIssueKey(external)
      const failure = async (reason: string): Promise<void> => {
        let writtenBack = false
        try {
          const appended = await dependencies.tasks.appendReport({
            agent: input.agent,
            feature: input.feature,
            task: target.task.id,
            status: 'failed',
            worker: 'none',
            summary: `Could not close external issue ${issue}: ${reason}`,
            reference: externalIssueCloseFailureReference(external),
            artifacts: [external.url],
            ...(input.signal === undefined ? {} : { signal: input.signal }),
          })
          changed = changed || appended.changed
          writtenBack = true
        } catch (error) {
          reason = `${reason} Writing this failure back into ticket ${target.task.id} failed: ${errorMessage(error)}.`
        }
        outcomes.push({
          task: target.task.id,
          issue,
          url: external.url,
          status: 'failed',
          reason,
          writtenBack,
        })
      }

      const host = externalIssueHost(external.url)
      if (host === undefined) {
        await failure(`The recorded issue URL ${JSON.stringify(external.url)} is not an http(s) URL.`)
        continue
      }
      let token
      try {
        token = await resolveToken(external.platform, host, input.signal)
      } catch (error) {
        await failure(errorMessage(error))
        continue
      }
      if (token === undefined) {
        await failure(missingCloseCredentialMessage(external.platform, host, external.ownerRepo))
        continue
      }
      const location = trackerIssueLocation(external.platform, host, external.ownerRepo)
      const request = issueCloseRequest(location, token.value, external.number)
      let response: IssueTrackerTransportResponse
      try {
        response = await transport({
          ...request,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
      } catch (error) {
        if (input.signal?.aborted === true) throw error
        await failure(
          `Could not reach ${TRACKER_LABELS[external.platform]}: ${errorMessage(error)}. `
            + 'The external issue was not closed.',
        )
        continue
      }
      if (response.status < 200 || response.status >= 300) {
        await failure(
          apiCloseFailureMessage(
            external.platform,
            response.status,
            location,
            external.number,
            response.body,
            token.value,
          ),
        )
        continue
      }

      let writtenBack = false
      let writeBackReason: string | undefined
      try {
        const appended = await dependencies.tasks.appendReport({
          agent: input.agent,
          feature: input.feature,
          task: target.task.id,
          status: 'done',
          worker: 'none',
          summary: `Closed external issue ${issue} after explicit human authorization.`,
          reference: externalIssueCloseReference(external),
          artifacts: [external.url],
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        changed = changed || appended.changed
        writtenBack = true
      } catch (error) {
        writeBackReason = `the external issue was closed but writing the result back into ticket `
          + `${target.task.id} failed: ${errorMessage(error)}`
      }
      outcomes.push({
        task: target.task.id,
        issue,
        url: external.url,
        status: 'closed',
        ...(writeBackReason === undefined ? {} : { reason: writeBackReason }),
        writtenBack,
      })
    }

    return {
      workspace: root,
      feature: input.feature,
      authorized: true,
      changed,
      outcomes,
      message: closeResultMessage({ authorized: true, closeable, outcomes }),
    }
  }

  return {
    async close(input) {
      const bound = await dependencies.workspace.requireBoundMain({
        agent: input.agent,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      return await runExclusive(bound.workspace.root, async () => {
        const current = await dependencies.workspace.requireBoundMain({
          agent: input.agent,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        if (current.workspace.root !== bound.workspace.root) {
          throw new ExternalIssueError(
            'workspace-changed',
            'The bound Workspace changed while the external issue close was waiting; nothing was closed.',
          )
        }
        return await closeLocked(bound.workspace.root, input)
      })
    },
  }
}

/**
 * Create the explicitly authorized external issue close operations.
 * @param ctx - real Host context, used for the default credential resolver.
 * @param dependencies - shared operations plus replaceable I/O seams.
 * @returns close operations that serialize per Workspace.
 */
export function createExternalIssueCloseOperations(
  ctx: Context,
  dependencies: ExternalIssueCloseDependencies,
): ExternalIssueCloseOperations {
  return createCloseRunner(
    dependencies,
    dependencies.resolveToken ?? createTrackerTokenResolver(ctx),
    dependencies.transport ?? createFetchTransport(dependencies.timeoutMs),
  )
}

/**
 * Create the explicit push operations.
 * @param ctx - real Host context, used for the default credential resolver.
 * @param dependencies - shared operations plus replaceable I/O seams.
 * @returns push operations that serialize per Workspace.
 */
export function createExternalIssueOperations(
  ctx: Context,
  dependencies: ExternalIssueOperationsDependencies,
): ExternalIssueOperations {
  const resolveToken = dependencies.resolveToken ?? createTrackerTokenResolver(ctx)
  const transport = dependencies.transport ?? createFetchTransport(dependencies.timeoutMs)
  const repositories = dependencies.repositories ?? loadRepositories
  const queues = new Map<string, Promise<void>>()

  function runExclusive<T>(root: string, task: () => Promise<T>): Promise<T> {
    const previous = queues.get(root) ?? Promise.resolve()
    const next = previous.then(task, task)
    queues.set(root, next.then(() => undefined, () => undefined))
    return next
  }

  async function pushLocked(
    root: string,
    input: ExternalIssuePushInput,
  ): Promise<ExternalIssuePushResult> {
    const read = await dependencies.tasks.read({
      agent: input.agent,
      feature: input.feature,
      task: input.task,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    if (!isBugKind(read.task.kind)) {
      throw new ExternalIssueError(
        'not-bug-ticket',
        `Ticket ${read.task.id} is not a bug ticket (missing Kind: bug). `
          + 'Only local bug tickets can be pushed to an external issue tracker.',
      )
    }
    const requestedRepo = input.repo?.trim() === '' ? undefined : input.repo?.trim()
    const repository = await chooseRepository(root, requestedRepo, repositories)
    const remoteUrl = await resolveRemoteUrl(
      dependencies.git,
      repository.path,
      input.signal,
    )
    const remote = parseTrackerRemote(remoteUrl)
    if (remote === undefined) {
      throw new ExternalIssueError(
        'remote-unsupported',
        `Repository ${JSON.stringify(repository.slot)} has remote ${JSON.stringify(sanitizeRemoteUrl(remoteUrl))}, `
          + 'which is not a recognized Gitee, GitHub, or GitLab owner/repo remote. '
          + 'Supported forms include git@host:owner/repo.git, ssh://git@host/owner/repo.git, '
          + 'and https://host/owner/repo.git.',
      )
    }
    const existing = matchingExternal(read.task, remote)
    const token = await resolveToken(remote.platform, remote.host, input.signal)
    if (token === undefined) {
      throw new ExternalIssueError(
        'missing-credential',
        missingCredentialMessage(remote.platform, remote.host, remote.ownerRepo),
      )
    }
    const draft = renderExternalIssueDraft({
      id: read.task.id,
      title: read.task.title,
      ...(read.task.phenomenon === undefined ? {} : { phenomenon: read.task.phenomenon }),
      ...(read.task.reproduction === undefined ? {} : { reproduction: read.task.reproduction }),
      ...(read.task.expected === undefined ? {} : { expected: read.task.expected }),
      ...(read.task.actual === undefined ? {} : { actual: read.task.actual }),
      ...(read.task.originatingTask === undefined ? {} : { originatingTask: read.task.originatingTask }),
    }, token.value)
    const request = issueRequest(
      remote,
      token.value,
      draft,
      existing?.number,
    )
    let response: IssueTrackerTransportResponse
    try {
      response = await transport({
        ...request,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
    } catch (error) {
      if (error instanceof ExternalIssueError) throw error
      if (input.signal?.aborted === true) throw error
      throw new ExternalIssueError(
        'api-failure',
        `Could not push to ${TRACKER_LABELS[remote.platform]} (${remote.ownerRepo}): ${errorMessage(error)}. `
          + 'No external issue was created or changed.',
      )
    }
    if (response.status < 200 || response.status >= 300) {
      throw new ExternalIssueError(
        'api-failure',
        apiFailureMessage(remote.platform, response.status, remote, response.body, token.value),
        { status: response.status },
      )
    }
    let payload: unknown
    try {
      payload = JSON.parse(response.body)
    } catch {
      throw new ExternalIssueError(
        'api-failure',
        `${TRACKER_LABELS[remote.platform]} returned a response that was not JSON (HTTP ${response.status}). `
          + 'The external issue state is unknown; check the tracker before retrying.',
      )
    }
    const issue = parseIssueResponse(remote.platform, payload)
    if (issue === undefined) {
      throw new ExternalIssueError(
        'api-failure',
        `${TRACKER_LABELS[remote.platform]} returned no issue number/url (HTTP ${response.status}). `
          + 'The external issue state is unknown; check the tracker before retrying.',
      )
    }
    const external: TicketExternalReference = {
      platform: remote.platform,
      ownerRepo: remote.ownerRepo,
      number: issue.number,
      url: issue.url,
    }
    let appended
    try {
      appended = await dependencies.tasks.appendExternal({
        agent: input.agent,
        feature: input.feature,
        task: read.task.id,
        workspaceRoot: root,
        external,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
    } catch (error) {
      throw new ExternalIssueError(
        'write-back-failed',
        `${existing === undefined ? 'Created' : 'Updated'} ${TRACKER_LABELS[remote.platform]} issue `
          + `${remote.ownerRepo}#${issue.number} at ${issue.url}, but writing the External link back into `
          + `ticket ${read.task.id} failed: ${errorMessage(error)}. `
          + `The external issue exists; add this line to the ticket head manually: ${formatExternalReference(external)}`,
        { external },
      )
    }
    return {
      workspace: read.workspace,
      feature: read.feature,
      task: appended.task,
      repo: repository.slot,
      platform: remote.platform,
      ownerRepo: remote.ownerRepo,
      external,
      created: existing === undefined,
      updated: existing !== undefined,
      changed: appended.changed,
      credentialSource: token.source,
    }
  }

  return {
    async push(input) {
      const bound = await dependencies.workspace.requireBoundMain({
        agent: input.agent,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      return await runExclusive(bound.workspace.root, async () => {
        const current = await dependencies.workspace.requireBoundMain({
          agent: input.agent,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        if (current.workspace.root !== bound.workspace.root) {
          throw new ExternalIssueError(
            'workspace-changed',
            'The bound Workspace changed while the external issue push was waiting; nothing was pushed.',
          )
        }
        return await pushLocked(bound.workspace.root, input)
      })
    },
  }
}
