/**
 * Human-confirmed import of one external issue into the local bug workflow.
 *
 * The preview is read-only and returns the fetched issue plus a content-bound
 * approval token. The apply writes nothing unless the human confirmed the
 * Domain Lead's verdict and the token still matches the issue content: a
 * `yes` verdict creates one local bug ticket with `Kind: bug` and an
 * `External` reference, a `no` verdict records a local wontfix decision, and
 * `needs-more-info` writes nothing.
 *
 * The external issue is only read (GET). This module never labels, comments,
 * assigns, closes, or otherwise mutates it.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isFeatureArchiveDirectoryName } from './feature-archive.js'
import type { GitRunner } from './git-runner.js'
import { createTrackerTokenResolver } from './credential-resolver.js'
import type { TrackerTokenResolver } from './credential-resolver.js'
import {
  ExternalIssueError,
  chooseRepository,
  createFetchTransport,
  loadRepositories,
  resolveRemoteUrl,
} from './external-issue-operations.js'
import type {
  IssueTrackerTransport,
  PushRepository,
} from './external-issue-operations.js'
import {
  TRACKER_LABELS,
  apiReadFailureMessage,
  issueReadRequest,
  parseTrackerRemote,
  sanitizeRemoteUrl,
  trackerCliHint,
  trackerCredentialRefs,
  trackerIssueLocation,
} from './issue-tracker.js'
import type { TrackerPlatform } from './issue-tracker.js'
import { redactSecret } from './external-issue.js'
import {
  IssueReferenceError,
  IssueVerdictError,
  assertVerdictNotRestatement,
  issueApprovalToken,
  normalizeIssueVerdict,
  parseIssueComments,
  parseIssuePayload,
  parseIssueReference,
  parseWontfixRecord,
  renderWontfixRecord,
  truncateIssueBody,
} from './external-issue-import.js'
import type {
  ImportVerdict,
  ImportedIssueAuthor,
  ImportedIssueComment,
  IssueVerdict,
  ResolvedIssueReference,
} from './external-issue-import.js'
import { ticketExternalKey } from './task-tickets.js'
import type { TicketExternalReference } from './task-tickets.js'
import { normalizeTaskFeature } from './task-operations.js'
import type { TaskExternalMatch, TaskOperations, TaskView } from './task-operations.js'
import type { WorkspaceOperations } from './workspace-operations.js'

/** Stable failure codes for the external issue import. */
export type ExternalIssueImportErrorCode =
  | 'invalid-reference'
  | 'invalid-feature'
  | 'feature-not-found'
  | 'repo-not-found'
  | 'repo-required'
  | 'remote-not-found'
  | 'remote-unsupported'
  | 'missing-credential'
  | 'api-failure'
  | 'invalid-verdict'
  | 'confirmation-required'
  | 'stale-preview'
  | 'wontfix-conflict'
  | 'wontfix-write-failed'
  | 'workspace-changed'

/** Typed import failure. */
export class ExternalIssueImportError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable reason that names the missing credential or input.
   * @param details - optional safe structured facts.
   */
  constructor(
    readonly code: ExternalIssueImportErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'ExternalIssueImportError'
  }
}

/** One local wontfix decision record. */
export interface WontfixRecordSummary {
  feature: string
  file: string
  title: string
  external: TicketExternalReference
  reasoning?: string
}

/** Input for the read-only issue preview. */
export interface ExternalIssueImportPreviewInput {
  agent: Agent
  feature: string
  /** Gitee/GitHub/GitLab issue URL or `<owner>/<repo>#<number>`. */
  issue: string
  /** Repository worktree slot used to resolve a short reference. */
  repo?: string
  /** Fetch comments/notes too; defaults to the first post only. */
  includeComments?: boolean
  signal?: AbortSignal
}

/** Result of the read-only issue preview. Nothing was written. */
export interface ExternalIssueImportPreviewResult {
  status: 'fetched' | 'already-imported'
  workspace: string
  feature: string
  platform: TrackerPlatform
  host: string
  ownerRepo: string
  number: string
  url: string
  external: TicketExternalReference
  approvalToken?: string
  title?: string
  body?: string
  author?: ImportedIssueAuthor
  state?: string
  createdAt?: string
  comments?: ImportedIssueComment[]
  commentsFetched: boolean
  truncated: boolean
  credentialSource?: string
  existingTicket?: TaskExternalMatch
  existingWontfix?: WontfixRecordSummary
}

/** Input for the confirmed import write. */
export interface ExternalIssueImportApplyInput extends ExternalIssueImportPreviewInput {
  verdict: ImportVerdict
  reasoning: string
  references: string[]
  /** Token returned by the preview; required for `yes` and `no`. */
  approvalToken?: string
  /** The human explicitly confirmed this verdict and write. */
  confirmed?: boolean
  /** Originating done Task, or 无 when unknown. Defaults to 无. */
  regressionOf?: string
  /** Discovery source; defaults to the imported external issue. */
  discoverySource?: string
}

/** Outcome of one confirmed import. */
export type ExternalIssueImportOutcome =
  | 'created'
  | 'wontfix'
  | 'already-imported'
  | 'already-wontfix'
  | 'needs-more-info'

/** Result of one confirmed import. */
export interface ExternalIssueImportApplyResult {
  workspace: string
  feature: string
  outcome: ExternalIssueImportOutcome
  platform: TrackerPlatform
  host: string
  ownerRepo: string
  number: string
  url: string
  external: TicketExternalReference
  task?: TaskView
  file?: string
  existingTicket?: TaskExternalMatch
  wontfix?: WontfixRecordSummary
  credentialSource?: string
}

/** Operations exposed through the Task tool. */
export interface ExternalIssueImportOperations {
  preview(input: ExternalIssueImportPreviewInput): Promise<ExternalIssueImportPreviewResult>
  apply(input: ExternalIssueImportApplyInput): Promise<ExternalIssueImportApplyResult>
}

/** Dependencies of the import operations; tests replace the I/O seams. */
export interface ExternalIssueImportOperationsDependencies {
  workspace: Pick<WorkspaceOperations, 'requireBoundMain'>
  tasks: Pick<TaskOperations, 'findExternal' | 'reportBug'>
  git: GitRunner
  /** Repository lookup; defaults to the Workspace layout inspection. */
  repositories?: (root: string) => Promise<PushRepository[]>
  /** Token resolver; defaults to DSH credentials/environment/CLI. */
  resolveToken?: TrackerTokenResolver
  /** HTTP transport; defaults to `fetch`. */
  transport?: IssueTrackerTransport
  /** Per-request timeout for the default transport. */
  timeoutMs?: number
  /** Clock used for the wontfix decision timestamp. */
  now?: () => Date
}

const DEFAULT_TIMEOUT_MS = 20_000

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function looksLikeUrl(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//iu.test(value)
}

function optionalText(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

function isEnoent(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'
}

function isEexist(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'EEXIST'
}

function importCodeFor(error: ExternalIssueError): ExternalIssueImportErrorCode {
  switch (error.code) {
    case 'repo-not-found':
    case 'repo-required':
    case 'remote-not-found':
    case 'remote-unsupported':
    case 'missing-credential':
    case 'api-failure':
    case 'workspace-changed':
      return error.code
    default:
      return 'remote-not-found'
  }
}

function referenceExternal(reference: ResolvedIssueReference): TicketExternalReference {
  return {
    platform: reference.platform,
    ownerRepo: reference.ownerRepo,
    number: reference.number,
    url: reference.url,
  }
}

function missingCredentialMessage(reference: ResolvedIssueReference): string {
  const label = TRACKER_LABELS[reference.platform]
  const refs = trackerCredentialRefs(reference.platform).join(', ')
  return `No ${label} credential is available for ${reference.host}. `
    + `Configure one of ${refs} in the DSH credentials store or environment, `
    + `or sign in with the ${trackerCliHint(reference.platform)} login. `
    + `The credential must be allowed to read issues in ${reference.ownerRepo}. `
    + 'No external issue was fetched and nothing was written locally.'
}

function defaultDiscoverySource(reference: ResolvedIssueReference): string {
  return `External ${TRACKER_LABELS[reference.platform]} issue `
    + `${reference.platform}:${reference.ownerRepo}#${reference.number} (${reference.url}) `
    + 'imported after human confirmation.'
}

interface FetchedIssue {
  issue: {
    title: string
    body: string
    author: ImportedIssueAuthor
    state?: string
    createdAt?: string
    url: string
    number: string
  }
  rawTitle: string
  rawBody: string
  comments: ImportedIssueComment[]
  commentsFetched: boolean
  truncated: boolean
  credentialSource: string
}

async function readJsonResponse(
  response: { status: number; body: string },
  context: {
    label: string
    target: string
    status: number
    failure: string
  },
): Promise<unknown> {
  if (response.status < 200 || response.status >= 300) {
    throw new ExternalIssueImportError('api-failure', context.failure, {
      status: context.status,
    })
  }
  try {
    return JSON.parse(response.body)
  } catch {
    throw new ExternalIssueImportError(
      'api-failure',
      `${context.label} returned a response that was not JSON for ${context.target} `
        + `(HTTP ${response.status}). Nothing was written locally.`,
    )
  }
}

async function fetchIssue(
  reference: ResolvedIssueReference,
  includeComments: boolean,
  resolveToken: TrackerTokenResolver,
  transport: IssueTrackerTransport,
  signal?: AbortSignal,
): Promise<FetchedIssue> {
  const token = await resolveToken(reference.platform, reference.host, signal)
  if (token === undefined) {
    throw new ExternalIssueImportError(
      'missing-credential',
      missingCredentialMessage(reference),
    )
  }
  const label = TRACKER_LABELS[reference.platform]
  const location = trackerIssueLocation(reference.platform, reference.host, reference.ownerRepo)
  const target = `${reference.ownerRepo}#${reference.number}`
  const send = async (request: ReturnType<typeof issueReadRequest>) => {
    try {
      return await transport({
        ...request,
        ...(signal === undefined ? {} : { signal }),
      })
    } catch (error) {
      if (error instanceof ExternalIssueError) throw error
      if (signal?.aborted === true) throw error
      const origin = (() => {
        try {
          return new URL(request.url).origin
        } catch {
          return 'the tracker'
        }
      })()
      throw new ExternalIssueImportError(
        'api-failure',
        `Could not reach ${origin} while reading ${label} issue ${target}: ${errorMessage(error)}. `
          + 'Nothing was written locally.',
      )
    }
  }
  const response = await send(issueReadRequest(location, token.value, reference.number))
  const payload = await readJsonResponse(response, {
    label,
    target,
    status: response.status,
    failure: apiReadFailureMessage(
      reference.platform,
      response.status,
      location,
      reference.number,
      response.body,
      token.value,
    ),
  })
  const parsed = parseIssuePayload(reference.platform, payload, {
    number: reference.number,
    url: reference.url,
  })
  if (parsed === undefined) {
    throw new ExternalIssueImportError(
      'api-failure',
      `${label} returned no usable issue title for ${target} (HTTP ${response.status}). `
        + 'Nothing was written locally.',
    )
  }
  if (parsed.number !== reference.number) {
    throw new ExternalIssueImportError(
      'api-failure',
      `${label} returned issue #${parsed.number} for requested #${reference.number}. `
        + 'The URL points at a different issue; nothing was written locally.',
    )
  }
  const rawTitle = parsed.title
  const rawBody = parsed.body
  let comments: ImportedIssueComment[] = []
  let commentsFetched = false
  if (includeComments) {
    const commentResponse = await send(
      issueReadRequest(location, token.value, reference.number, { comments: true }),
    )
    if (commentResponse.status < 200 || commentResponse.status >= 300) {
      throw new ExternalIssueImportError(
        'api-failure',
        `${label} returned HTTP ${commentResponse.status} while reading comments for ${target}. `
          + 'Nothing was written locally.',
        { status: commentResponse.status },
      )
    }
    let commentPayload: unknown
    try {
      commentPayload = JSON.parse(commentResponse.body)
    } catch {
      throw new ExternalIssueImportError(
        'api-failure',
        `${label} returned comments that were not JSON for ${target} (HTTP ${commentResponse.status}). `
          + 'Nothing was written locally.',
      )
    }
    comments = parseIssueComments(reference.platform, commentPayload)
    commentsFetched = true
  }
  const body = truncateIssueBody(redactSecret(rawBody, token.value))
  const author = {
    login: redactSecret(parsed.author.login, token.value),
    ...(parsed.author.name === undefined
      ? {}
      : { name: redactSecret(parsed.author.name, token.value) }),
  }
  const redactedComments = comments.map(comment => ({
    ...comment,
    author: redactSecret(comment.author, token.value),
    body: redactSecret(comment.body, token.value),
  }))
  return {
    issue: {
      title: redactSecret(rawTitle, token.value),
      body: body.text,
      author,
      ...(parsed.state === undefined ? {} : { state: parsed.state }),
      ...(parsed.createdAt === undefined ? {} : { createdAt: parsed.createdAt }),
      url: parsed.url,
      number: parsed.number,
    },
    rawTitle,
    rawBody,
    comments: redactedComments,
    commentsFetched,
    truncated: body.truncated,
    credentialSource: token.source,
  }
}

async function featureNames(root: string): Promise<string[]> {
  let entries
  try {
    entries = await readdir(join(root, '.scratch'), { withFileTypes: true })
  } catch (error) {
    if (isEnoent(error)) return []
    throw error
  }
  return entries
    .filter(entry => entry.isDirectory() && !isFeatureArchiveDirectoryName(entry.name))
    .map(entry => entry.name)
    .sort((left, right) => left.localeCompare(right))
}

async function findWontfixRecord(
  root: string,
  external: Pick<TicketExternalReference, 'platform' | 'ownerRepo' | 'number'>,
): Promise<WontfixRecordSummary | undefined> {
  const key = ticketExternalKey(external)
  for (const feature of await featureNames(root)) {
    const directory = join(root, '.scratch', feature, 'wontfix')
    let names
    try {
      names = await readdir(directory)
    } catch (error) {
      if (isEnoent(error)) continue
      throw error
    }
    for (const name of names.filter(candidate => candidate.endsWith('.md')).sort()) {
      const content = await readFile(join(directory, name), 'utf8')
      const parsed = parseWontfixRecord(content)
      if (parsed === undefined) continue
      if (ticketExternalKey(parsed.external) !== key) continue
      return {
        feature,
        file: `.scratch/${feature}/wontfix/${name}`,
        title: parsed.title,
        external: parsed.external,
        ...(parsed.reasoning === undefined ? {} : { reasoning: parsed.reasoning }),
      }
    }
  }
  return undefined
}

async function requireFeature(root: string, feature: string): Promise<void> {
  try {
    const info = await stat(join(root, '.scratch', feature))
    if (!info.isDirectory()) throw new Error('not a directory')
  } catch (error) {
    if (isEnoent(error)) {
      throw new ExternalIssueImportError(
        'feature-not-found',
        `Feature ${JSON.stringify(feature)} has no directory under .scratch/. `
          + 'Create the feature tickets first or choose an existing feature.',
      )
    }
    throw new ExternalIssueImportError(
      'feature-not-found',
      `Feature ${JSON.stringify(feature)} could not be read under .scratch/: ${errorMessage(error)}`,
    )
  }
}

async function writeWontfix(
  root: string,
  feature: string,
  reference: ResolvedIssueReference,
  input: {
    title: string
    author: string
    body: string
    reasoning: string
    references: string[]
    decidedAt: string
  },
): Promise<{ summary: WontfixRecordSummary }> {
  const rendered = renderWontfixRecord({
    reference,
    title: input.title,
    author: input.author,
    body: input.body,
    reasoning: input.reasoning,
    references: input.references,
    decidedAt: input.decidedAt,
  })
  const directory = join(root, '.scratch', feature, 'wontfix')
  await mkdir(directory, { recursive: true })
  const path = join(directory, rendered.fileName)
  try {
    await writeFile(path, rendered.content, { encoding: 'utf8', flag: 'wx' })
  } catch (error) {
    if (isEexist(error)) {
      throw new ExternalIssueImportError(
        'wontfix-write-failed',
        `A wontfix record already exists at ${JSON.stringify(`.scratch/${feature}/wontfix/${rendered.fileName}`)}. `
          + 'It was not overwritten; inspect it before deciding again.',
      )
    }
    throw new ExternalIssueImportError(
      'wontfix-write-failed',
      `Could not write the wontfix record at .scratch/${feature}/wontfix/${rendered.fileName}: `
        + `${errorMessage(error)}. Nothing else was written.`,
    )
  }
  return {
    summary: {
      feature,
      file: `.scratch/${feature}/wontfix/${rendered.fileName}`,
      title: input.title,
      external: rendered.external,
      reasoning: input.reasoning,
    },
  }
}

/**
 * Create the external issue import operations.
 * @param ctx - real Host context, used for the default credential resolver.
 * @param dependencies - shared operations plus replaceable I/O seams.
 * @returns preview and confirmed-apply operations.
 */
export function createExternalIssueImportOperations(
  ctx: Context,
  dependencies: ExternalIssueImportOperationsDependencies,
): ExternalIssueImportOperations {
  const resolveToken = dependencies.resolveToken ?? createTrackerTokenResolver(ctx)
  const transport = dependencies.transport ?? createFetchTransport(dependencies.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const repositories = dependencies.repositories ?? loadRepositories
  const now = dependencies.now ?? (() => new Date())
  const queues = new Map<string, Promise<void>>()

  function runExclusive<T>(root: string, task: () => Promise<T>): Promise<T> {
    const previous = queues.get(root) ?? Promise.resolve()
    const next = previous.then(task, task)
    queues.set(root, next.then(() => undefined, () => undefined))
    return next
  }

  async function resolveReference(
    root: string,
    input: ExternalIssueImportPreviewInput,
  ): Promise<ResolvedIssueReference> {
    const raw = typeof input.issue === 'string' ? input.issue.trim() : ''
    try {
      if (looksLikeUrl(raw)) return parseIssueReference(raw)
      // Validate the short form before touching Git so malformed input is
      // reported as a reference error, not as a repository error.
      if (!/^[^\s#]+#\d+$/u.test(raw)) return parseIssueReference(raw)
      let repository: PushRepository
      try {
        repository = await chooseRepository(
          root,
          optionalText(input.repo) === '' ? undefined : optionalText(input.repo),
          repositories,
        )
        const remoteUrl = await resolveRemoteUrl(dependencies.git, repository.path, input.signal)
        const remote = parseTrackerRemote(remoteUrl)
        if (remote === undefined) {
          throw new ExternalIssueImportError(
            'remote-unsupported',
            `Repository ${JSON.stringify(repository.slot)} has remote `
              + `${JSON.stringify(sanitizeRemoteUrl(remoteUrl))}, which is not a recognized `
              + 'Gitee, GitHub, or GitLab owner/repo remote. Pass a full issue URL instead.',
          )
        }
        return parseIssueReference(raw, { remote })
      } catch (error) {
        if (error instanceof ExternalIssueError) {
          throw new ExternalIssueImportError(importCodeFor(error), error.message, error.details)
        }
        throw error
      }
    } catch (error) {
      if (error instanceof IssueReferenceError) {
        throw new ExternalIssueImportError('invalid-reference', error.message)
      }
      throw error
    }
  }

  async function previewIssue(
    input: ExternalIssueImportPreviewInput,
  ): Promise<ExternalIssueImportPreviewResult> {
    const feature = normalizeTaskFeature(input.feature)
    const bound = await dependencies.workspace.requireBoundMain({
      agent: input.agent,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    const root = bound.workspace.root
    const reference = await resolveReference(root, input)
    const external = referenceExternal(reference)
    const existing = await dependencies.tasks.findExternal({
      agent: input.agent,
      external,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    const wontfix = await findWontfixRecord(root, external)
    if (existing.matches.length > 0) {
      const match = existing.matches[0]!
      return {
        status: 'already-imported',
        workspace: root,
        feature,
        platform: reference.platform,
        host: reference.host,
        ownerRepo: reference.ownerRepo,
        number: reference.number,
        url: match.external.url,
        external: match.external,
        commentsFetched: false,
        truncated: false,
        existingTicket: match,
        ...(wontfix === undefined ? {} : { existingWontfix: wontfix }),
      }
    }
    const fetched = await fetchIssue(
      reference,
      input.includeComments === true,
      resolveToken,
      transport,
      input.signal,
    )
    return {
      status: 'fetched',
      workspace: root,
      feature,
      platform: reference.platform,
      host: reference.host,
      ownerRepo: reference.ownerRepo,
      number: reference.number,
      url: fetched.issue.url,
      external: {
        platform: reference.platform,
        ownerRepo: reference.ownerRepo,
        number: reference.number,
        url: fetched.issue.url,
      },
      title: fetched.issue.title,
      body: fetched.issue.body,
      author: fetched.issue.author,
      ...(fetched.issue.state === undefined ? {} : { state: fetched.issue.state }),
      ...(fetched.issue.createdAt === undefined ? {} : { createdAt: fetched.issue.createdAt }),
      comments: fetched.comments,
      commentsFetched: fetched.commentsFetched,
      truncated: fetched.truncated,
      credentialSource: fetched.credentialSource,
      approvalToken: issueApprovalToken(reference, fetched.rawTitle, fetched.rawBody),
      ...(wontfix === undefined ? {} : { existingWontfix: wontfix }),
    }
  }

  async function applyLocked(
    root: string,
    feature: string,
    input: ExternalIssueImportApplyInput,
  ): Promise<ExternalIssueImportApplyResult> {
    let verdict: IssueVerdict
    try {
      verdict = normalizeIssueVerdict(input)
    } catch (error) {
      if (error instanceof IssueVerdictError) {
        throw new ExternalIssueImportError('invalid-verdict', error.message)
      }
      throw error
    }
    const reference = await resolveReference(root, input)
    const external = referenceExternal(reference)
    const base = {
      workspace: root,
      feature,
      platform: reference.platform,
      host: reference.host,
      ownerRepo: reference.ownerRepo,
      number: reference.number,
      url: reference.url,
      external,
    }
    const existing = await dependencies.tasks.findExternal({
      agent: input.agent,
      external,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    if (existing.matches.length > 0) {
      const match = existing.matches[0]!
      return {
        ...base,
        url: match.external.url,
        external: match.external,
        outcome: 'already-imported',
        existingTicket: match,
      }
    }
    const wontfix = await findWontfixRecord(root, external)
    if (verdict.verdict === 'yes' && wontfix !== undefined) {
      throw new ExternalIssueImportError(
        'wontfix-conflict',
        `Issue ${reference.ownerRepo}#${reference.number} is already recorded as wontfix at `
          + `${wontfix.file}. A human must decide to remove or supersede that record before importing `
          + 'it as a bug ticket; nothing was written.',
        { wontfix },
      )
    }
    if (verdict.verdict === 'no' && wontfix !== undefined) {
      return {
        ...base,
        url: wontfix.external.url,
        external: wontfix.external,
        outcome: 'already-wontfix',
        wontfix,
      }
    }
    if (verdict.verdict === 'needs-more-info') {
      return {
        ...base,
        outcome: 'needs-more-info',
        ...(wontfix === undefined ? {} : { wontfix }),
      }
    }
    if (input.confirmed !== true) {
      throw new ExternalIssueImportError(
        'confirmation-required',
        'The human has not confirmed this import. Show the previewed issue and the verdict '
          + '(yes/no/needs-more-info) to the human, ask explicitly, and only then call '
          + 'import_issue_apply with confirmed: true. Nothing was written.',
      )
    }
    const approvalToken = optionalText(input.approvalToken)
    if (approvalToken === '') {
      throw new ExternalIssueImportError(
        'stale-preview',
        'A preview approval token is required before writing. Call import_issue_preview first, '
          + 'review the fetched issue, and pass the returned approvalToken with the human confirmation. '
          + 'Nothing was written.',
      )
    }
    await requireFeature(root, feature)
    const fetched = await fetchIssue(
      reference,
      input.includeComments === true,
      resolveToken,
      transport,
      input.signal,
    )
    const expected = issueApprovalToken(reference, fetched.rawTitle, fetched.rawBody)
    if (expected !== approvalToken) {
      throw new ExternalIssueImportError(
        'stale-preview',
        `The external issue ${reference.ownerRepo}#${reference.number} changed since the preview `
          + '(or the token belongs to another issue). Preview it again and show the new content to the human. '
          + 'Nothing was written.',
      )
    }
    try {
      assertVerdictNotRestatement(verdict, {
        title: fetched.rawTitle,
        body: fetched.rawBody,
      })
    } catch (error) {
      if (error instanceof IssueVerdictError) {
        throw new ExternalIssueImportError('invalid-verdict', error.message)
      }
      throw error
    }
    if (verdict.verdict === 'yes') {
      const regressionOf = optionalText(input.regressionOf) === ''
        ? '无'
        : optionalText(input.regressionOf)
      const discoverySource = optionalText(input.discoverySource) === ''
        ? defaultDiscoverySource(reference)
        : optionalText(input.discoverySource)
      const phenomenon = fetched.issue.body.trim() === ''
        ? `The external issue ${fetched.issue.url} has no body text; see its title and metadata.`
        : fetched.issue.body
      const created = await dependencies.tasks.reportBug({
        agent: input.agent,
        feature,
        title: fetched.issue.title,
        phenomenon,
        reproduction: `Reproduction is described in the external issue ${fetched.issue.url}.`,
        expected: `Expected behavior is described in the external issue ${fetched.issue.url}.`,
        actual: `Reported behavior is described in the external issue ${fetched.issue.url}.`,
        regressionOf,
        discoverySource,
        external: {
          platform: reference.platform,
          ownerRepo: reference.ownerRepo,
          number: reference.number,
          url: fetched.issue.url,
        },
        verdict: {
          verdict: verdict.verdict,
          reasoning: verdict.reasoning,
          references: verdict.references,
        },
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      const recorded = created.task.externals.find(
        candidate => ticketExternalKey(candidate) === ticketExternalKey(external),
      ) ?? created.task.externals[0] ?? external
      return {
        ...base,
        url: recorded.url,
        external: recorded,
        outcome: 'created',
        task: created.task,
        file: created.file,
        credentialSource: fetched.credentialSource,
      }
    }
    const recordedReference: ResolvedIssueReference = { ...reference, url: fetched.issue.url }
    const written = await writeWontfix(root, feature, recordedReference, {
      title: fetched.issue.title,
      author: fetched.issue.author.name ?? fetched.issue.author.login,
      body: fetched.issue.body,
      reasoning: verdict.reasoning,
      references: verdict.references,
      decidedAt: now().toISOString(),
    })
    return {
      ...base,
      url: written.summary.external.url,
      external: written.summary.external,
      outcome: 'wontfix',
      file: written.summary.file,
      wontfix: written.summary,
      credentialSource: fetched.credentialSource,
    }
  }

  return {
    async preview(input) {
      return await previewIssue(input)
    },
    async apply(input) {
      const feature = normalizeTaskFeature(input.feature)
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
          throw new ExternalIssueImportError(
            'workspace-changed',
            'The bound Workspace changed while the issue import was waiting; nothing was written.',
          )
        }
        return await applyLocked(bound.workspace.root, feature, input)
      })
    },
  }
}
