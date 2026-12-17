/**
 * Explicit local-bug-ticket -> external issue push.
 *
 * This operation runs only when the main Session calls it after an explicit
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
  apiFailureMessage,
  issueRequest,
  parseIssueResponse,
  parseTrackerRemote,
  sanitizeRemoteUrl,
  trackerCliHint,
  trackerCredentialRefs,
} from './issue-tracker.js'
import type { TrackerPlatform, TrackerRemote } from './issue-tracker.js'
import { formatExternalReference, isBugKind } from './task-tickets.js'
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

const DEFAULT_TIMEOUT_MS = 20_000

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
  remote: TrackerRemote,
): string {
  const label = TRACKER_LABELS[platform]
  const refs = trackerCredentialRefs(platform).join(', ')
  return `No ${label} credential is available for ${host}. `
    + `Configure one of ${refs} in the DSH credentials store or environment, `
    + `or sign in with the ${trackerCliHint(platform)} login. `
    + `The credential must be allowed to create issues in ${remote.ownerRepo}. `
    + 'No external issue was created or updated.'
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
        missingCredentialMessage(remote.platform, remote.host, remote),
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
