/**
 * External issue import recognition, read requests, response parsing, verdict
 * validation, and the local wontfix decision record.
 *
 * Importing is read-only against the tracker: this module builds only GET
 * requests, so no label, comment, assignment, or state can change. The local
 * Task ticket or the wontfix record stays the single local record.
 */

import { createHash } from 'node:crypto'
import {
  trackerPlatformForHost,
} from './issue-tracker.js'
import {
  parseExternalReferenceLine,
} from './task-tickets.js'
import type { TrackerPlatform, TrackerRemote } from './issue-tracker.js'
import type { TicketExternalReference } from './task-tickets.js'

/** Verdicts the planning Session may return for one fetched issue. */
export const IMPORT_VERDICTS = ['yes', 'no', 'needs-more-info'] as const

/** One verdict about whether an imported issue is a real problem. */
export type ImportVerdict = (typeof IMPORT_VERDICTS)[number]

/** Maximum issue body characters exposed to the Session. */
export const MAX_ISSUE_BODY_CHARS = 20_000

/** Maximum comment bodies returned when comments are explicitly requested. */
export const MAX_IMPORTED_COMMENTS = 20

/** Maximum characters kept from one comment body. */
export const MAX_COMMENT_BODY_CHARS = 2_000

/** One issue reference resolved to its tracker identity. */
export interface ResolvedIssueReference {
  platform: TrackerPlatform
  /** Tracker hostname, including a non-default port when the URL had one. */
  host: string
  owner: string
  repo: string
  ownerRepo: string
  url: string
  /** Positive issue number, without leading zeros. */
  number: string
}

/** Context used to resolve a short `<owner>/<repo>#<number>` reference. */
export interface IssueReferenceContext {
  /** Repository remote that names the platform and host for a short reference. */
  remote?: TrackerRemote
}

/** One malformed or unsupported issue reference. */
export class IssueReferenceError extends Error {
  /**
   * @param message - clear reason naming what is accepted instead.
   */
  constructor(message: string) {
    super(message)
    this.name = 'IssueReferenceError'
  }
}

/** One author returned by the issue API. */
export interface ImportedIssueAuthor {
  login: string
  name?: string
}

/** One comment returned when comments are explicitly requested. */
export interface ImportedIssueComment {
  author: string
  body: string
  createdAt?: string
}

/** One issue as read from the tracker. */
export interface ImportedIssue {
  number: string
  url: string
  title: string
  body: string
  author: ImportedIssueAuthor
  state?: string
  createdAt?: string
}

function invalid(message: string): never {
  throw new IssueReferenceError(message)
}

function decodedSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

function positiveNumber(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  if (typeof value === 'string' && /^\d+$/u.test(value)) {
    const number = Number(value)
    if (Number.isSafeInteger(number) && number > 0) return String(number)
  }
  return undefined
}

function httpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : undefined
  } catch {
    return undefined
  }
}

function textField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text === '' ? undefined : text
}

function objectField(record: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = record[key]
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function ownerRepoFromSegments(
  segments: string[],
  platform: TrackerPlatform,
): { owner: string; repo: string; ownerRepo: string } | undefined {
  if (segments.length < 2) return undefined
  if (platform !== 'gitlab' && segments.length !== 2) return undefined
  if (segments.some(segment => segment === ''
    || segment === '.'
    || segment === '..'
    || /[\s#]/u.test(segment))) {
    return undefined
  }
  const last = segments[segments.length - 1] ?? ''
  const repo = last.replace(/\.git$/iu, '')
  if (repo === '') return undefined
  const owner = segments.slice(0, -1).join('/')
  return { owner, repo, ownerRepo: `${owner}/${repo}` }
}

function encodeOwnerRepo(ownerRepo: string): string {
  return ownerRepo
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/')
}

/**
 * Canonical browser URL recorded in the ticket's `External` field.
 * @param platform - tracker platform.
 * @param host - tracker hostname, including a non-default port.
 * @param ownerRepo - project path.
 * @param number - issue number.
 * @returns the canonical Gitee/GitHub/GitLab issue URL.
 */
export function canonicalIssueUrl(
  platform: TrackerPlatform,
  host: string,
  ownerRepo: string,
  number: string,
): string {
  const project = encodeOwnerRepo(ownerRepo)
  return platform === 'gitlab'
    ? `https://${host}/${project}/-/issues/${number}`
    : `https://${host}/${project}/issues/${number}`
}

/**
 * Parse one Gitee, GitHub, or GitLab issue URL.
 * @param raw - full issue URL.
 * @returns the resolved reference.
 */
function parseIssueUrl(raw: string): ResolvedIssueReference {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return invalid(
      `Issue URL ${JSON.stringify(raw)} is not a valid URL. `
        + 'Pass a full issue URL such as https://gitee.com/<owner>/<repo>/issues/<number>.',
    )
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    invalid(
      `Issue URL ${JSON.stringify(raw)} must use http or https; `
        + `${url.protocol} URLs are not issue tracker URLs.`,
    )
  }
  const platform = trackerPlatformForHost(url.hostname)
  if (platform === undefined) {
    invalid(
      `Issue host ${JSON.stringify(url.hostname)} is not a recognized Gitee, GitHub, or GitLab host. `
        + 'Use a full issue URL on gitee.com, github.com, gitlab.com, or a self-managed host whose name '
        + 'contains gitee, github, or gitlab.',
    )
  }
  const segments = url.pathname.split('/').filter(segment => segment !== '').map(decodedSegment)
  const issuesIndex = segments.lastIndexOf('issues')
  if (issuesIndex === -1) {
    if (segments.includes('pull')
      || segments.includes('pulls')
      || segments.includes('merge_requests')) {
      invalid(
        `Issue URL ${JSON.stringify(raw)} points to a pull/merge request, not an issue. `
          + 'Pass the issue URL.',
      )
    }
    invalid(
      `Issue URL ${JSON.stringify(raw)} has no /issues/<number> path. `
        + `Expected https://<host>/<owner>/<repo>/issues/<number>`
        + `${platform === 'gitlab' ? ' (or <host>/<group>/<repo>/-/issues/<number>)' : ''}.`,
    )
  }
  const number = positiveNumber(segments[issuesIndex + 1])
  if (number === undefined) {
    invalid(
      `Issue URL ${JSON.stringify(raw)} is missing a positive issue number after /issues/.`,
    )
  }
  if (segments.length > issuesIndex + 2) {
    invalid(
      `Issue URL ${JSON.stringify(raw)} has unexpected path segments after the issue number. `
        + 'Pass the issue URL itself, not a comment or attachment link.',
    )
  }
  let ownerSegments = segments.slice(0, issuesIndex)
  if (platform === 'gitlab' && ownerSegments[ownerSegments.length - 1] === '-') {
    ownerSegments = ownerSegments.slice(0, -1)
  }
  const project = ownerRepoFromSegments(ownerSegments, platform)
  if (project === undefined) {
    invalid(
      `Issue URL ${JSON.stringify(raw)} does not contain a valid <owner>/<repo> before /issues/. `
        + (platform === 'gitlab'
          ? 'GitLab nested groups are allowed; expected <group>/.../<repo>/-/issues/<number>.'
          : 'Expected exactly <owner>/<repo>/issues/<number>.'),
    )
  }
  const host = url.host.toLocaleLowerCase()
  return {
    platform,
    host,
    owner: project.owner,
    repo: project.repo,
    ownerRepo: project.ownerRepo,
    number,
    url: canonicalIssueUrl(platform, host, project.ownerRepo, number),
  }
}

const SHORT_REFERENCE = /^([^\s#]+)#(\d+)$/u

/**
 * Parse one `<owner>/<repo>#<number>` reference relative to a repository remote.
 * @param raw - short reference.
 * @param remote - repository remote that supplies the platform and host.
 * @returns the resolved reference.
 */
function parseShortReference(raw: string, remote?: TrackerRemote): ResolvedIssueReference {
  const match = SHORT_REFERENCE.exec(raw)
  if (match === null) {
    invalid(
      `Issue reference ${JSON.stringify(raw)} is not an issue URL or an <owner>/<repo>#<number> reference. `
        + 'Pass a full Gitee/GitHub/GitLab issue URL, or the short form for a known repository.',
    )
  }
  const number = positiveNumber(match[2])
  if (number === undefined) {
    invalid(`Issue reference ${JSON.stringify(raw)} must end with a positive issue number.`)
  }
  const segments = (match[1] ?? '').split('/').filter(segment => segment !== '')
  if (segments.length < 2) {
    invalid(
      `Issue reference ${JSON.stringify(raw)} does not name an owner and a repository. `
        + 'Use <owner>/<repo>#<number> or a full issue URL.',
    )
  }
  if (remote === undefined) {
    invalid(
      `The short reference ${JSON.stringify(raw)} does not name its platform. `
        + 'Pass a full Gitee/GitHub/GitLab issue URL, or name the repository worktree with repo '
        + 'so the platform can be detected from its Git remote.',
    )
  }
  const project = ownerRepoFromSegments(segments, remote.platform)
  if (project === undefined) {
    invalid(
      `Issue reference ${JSON.stringify(raw)} does not name a valid repository. `
        + (remote.platform === 'gitlab'
          ? 'Use <group>/.../<repo>#<number> for GitLab or <owner>/<repo>#<number>.'
          : 'Use exactly <owner>/<repo>#<number>.'),
    )
  }
  return {
    platform: remote.platform,
    host: remote.host,
    owner: project.owner,
    repo: project.repo,
    ownerRepo: project.ownerRepo,
    number,
    url: canonicalIssueUrl(remote.platform, remote.host, project.ownerRepo, number),
  }
}

/**
 * Resolve an issue URL or `<owner>/<repo>#<number>` reference to the platform,
 * owner/repo, and number used for the API read and the idempotency key.
 * @param input - human-supplied issue URL or short reference.
 * @param context - repository remote used to resolve a short reference.
 * @returns the resolved reference.
 * @throws IssueReferenceError with a clear reason for malformed input.
 */
export function parseIssueReference(
  input: string,
  context: IssueReferenceContext = {},
): ResolvedIssueReference {
  const raw = typeof input === 'string' ? input.trim() : ''
  if (raw === '') {
    invalid(
      'An issue reference is required: pass a Gitee, GitHub, or GitLab issue URL, '
        + 'or <owner>/<repo>#<number>.',
    )
  }
  if (/\s/u.test(raw)) {
    invalid(
      `Issue reference ${JSON.stringify(raw)} contains whitespace. `
        + 'Pass one URL or one <owner>/<repo>#<number> reference.',
    )
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(raw)) return parseIssueUrl(raw)
  return parseShortReference(raw, context.remote)
}

/**
 * Parse the issue title, body, and author metadata from one API response.
 * @param platform - tracker that answered.
 * @param payload - parsed JSON response.
 * @param fallback - number and URL resolved from the input reference.
 * @returns the imported issue, or undefined when the title is unusable.
 */
export function parseIssuePayload(
  platform: TrackerPlatform,
  payload: unknown,
  fallback: { number: string; url: string },
): ImportedIssue | undefined {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return undefined
  const record = payload as Record<string, unknown>
  const title = textField(record, 'title')
  if (title === undefined) return undefined
  const rawBody = platform === 'gitlab' ? record.description : record.body
  const body = typeof rawBody === 'string' ? rawBody : ''
  const user = objectField(record, platform === 'gitlab' ? 'author' : 'user')
  const login = user === undefined
    ? undefined
    : textField(user, 'login') ?? textField(user, 'username')
  const name = user === undefined ? undefined : textField(user, 'name')
  const number = positiveNumber(platform === 'gitlab' ? record.iid : record.number)
  const url = httpUrl(platform === 'gitlab' ? record.web_url : record.html_url)
  const state = textField(record, 'state')
  const createdAt = textField(record, 'created_at')
  return {
    number: number ?? fallback.number,
    url: url ?? fallback.url,
    title,
    body,
    author: {
      login: login ?? 'unknown',
      ...(name === undefined ? {} : { name }),
    },
    ...(state === undefined ? {} : { state }),
    ...(createdAt === undefined ? {} : { createdAt }),
  }
}

/**
 * Parse comment bodies from one comments/notes response. GitLab system notes
 * are skipped, and the count and each body are capped.
 * @param platform - tracker that answered.
 * @param payload - parsed JSON response.
 * @returns the imported comments.
 */
export function parseIssueComments(
  platform: TrackerPlatform,
  payload: unknown,
): ImportedIssueComment[] {
  if (!Array.isArray(payload)) return []
  const comments: ImportedIssueComment[] = []
  for (const item of payload) {
    if (comments.length >= MAX_IMPORTED_COMMENTS) break
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    if (platform === 'gitlab' && record.system === true) continue
    const rawBody = record.body
    if (typeof rawBody !== 'string') continue
    const body = rawBody.trim()
    if (body === '') continue
    const user = objectField(record, platform === 'gitlab' ? 'author' : 'user')
    const login = user === undefined
      ? undefined
      : textField(user, 'login') ?? textField(user, 'username')
    const createdAt = textField(record, 'created_at')
    comments.push({
      author: login ?? 'unknown',
      body: body.length <= MAX_COMMENT_BODY_CHARS
        ? body
        : `${body.slice(0, MAX_COMMENT_BODY_CHARS - 1)}…`,
      ...(createdAt === undefined ? {} : { createdAt }),
    })
  }
  return comments
}

/**
 * Content-bound token returned by the preview and required by the write.
 * A changed title or body invalidates the token, so the human confirmation
 * always refers to the issue content the planning Session actually judged.
 * @param reference - resolved issue reference.
 * @param title - raw issue title.
 * @param body - raw issue body.
 * @returns the approval token.
 */
export function issueApprovalToken(
  reference: ResolvedIssueReference,
  title: string,
  body: string,
): string {
  const digest = createHash('sha256')
    .update([
      reference.platform,
      reference.host,
      reference.ownerRepo,
      reference.number,
      title,
      body,
    ].join('\u0000'))
    .digest('hex')
  return `issue-import:v1:${digest}`
}

/**
 * Truncate an issue body for the Session and the ticket.
 * @param text - issue body text.
 * @param limit - maximum characters kept.
 * @returns the kept text and whether anything was removed.
 */
export function truncateIssueBody(
  text: string,
  limit: number = MAX_ISSUE_BODY_CHARS,
): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false }
  return { text: `${text.slice(0, limit - 1)}…`, truncated: true }
}

/** One normalized verdict from the planning Session. */
export interface IssueVerdict {
  verdict: ImportVerdict
  reasoning: string
  references: string[]
}

/** One invalid or unsupported verdict. */
export class IssueVerdictError extends Error {
  /**
   * @param message - clear reason naming what is missing.
   */
  constructor(message: string) {
    super(message)
    this.name = 'IssueVerdictError'
  }
}

const FILE_REFERENCE = /^(?:[\p{Letter}\p{Number}_.@+-]+\/)*[\p{Letter}\p{Number}_.@+-]+\.[\p{Letter}\p{Number}]+(?:[#:](?:L)?\d+(?:-(?:L)?\d+)?)?$/u
const PATH_REFERENCE = /^(?:[\p{Letter}\p{Number}_.@+-]+\/)+[\p{Letter}\p{Number}_.@+-]+(?::\d+(?:-\d+)?)?$/u

function normalizeReference(value: string): string {
  return value.trim().replace(/^`+|`+$/gu, '').replace(/^\.\//u, '')
}

function isConcreteReference(value: string): boolean {
  if (value === '' || /\s/u.test(value)) return false
  return FILE_REFERENCE.test(value) || PATH_REFERENCE.test(value)
}

function normalizedComparison(text: string): string {
  return text.toLocaleLowerCase().replace(/\s+/gu, ' ').trim()
}

/**
 * Validate the planning Session's verdict. A verdict needs one of the three
 * allowed values, a non-empty reasoning, and at least one concrete code or
 * document reference; a plain restatement of the issue is rejected.
 * @param input - raw tool arguments.
 * @returns the normalized verdict.
 * @throws IssueVerdictError with a clear reason.
 */
export function normalizeIssueVerdict(input: {
  verdict?: unknown
  reasoning?: unknown
  references?: unknown
}): IssueVerdict {
  const verdict = typeof input.verdict === 'string' ? input.verdict.trim() : ''
  if (!(IMPORT_VERDICTS as readonly string[]).includes(verdict)) {
    throw new IssueVerdictError(
      `Verdict must be one of ${IMPORT_VERDICTS.join(', ')}; received ${JSON.stringify(input.verdict)}.`,
    )
  }
  const reasoning = typeof input.reasoning === 'string'
    ? input.reasoning.replace(/\s+/gu, ' ').trim()
    : ''
  if (reasoning === '') {
    throw new IssueVerdictError(
      'Verdict reasoning is required: explain why the issue is or is not a real problem, '
        + 'with evidence instead of restating the issue.',
    )
  }
  if (reasoning.length > 4_000) {
    throw new IssueVerdictError('Verdict reasoning is too long; keep it under 4,000 characters.')
  }
  const rawReferences = Array.isArray(input.references) ? input.references : []
  const references: string[] = []
  for (const item of rawReferences) {
    if (typeof item !== 'string') {
      throw new IssueVerdictError('Verdict references must be strings naming code or document locations.')
    }
    const reference = normalizeReference(item)
    if (reference === '') continue
    if (!isConcreteReference(reference)) {
      throw new IssueVerdictError(
        `Verdict reference ${JSON.stringify(item)} is not a concrete code or document reference. `
          + 'Use a path such as src/task-tools.ts:517 or docs/DETAIL.md.',
      )
    }
    if (!references.includes(reference)) references.push(reference)
  }
  if (references.length === 0) {
    throw new IssueVerdictError(
      'At least one concrete code or document reference is required for the verdict, '
        + 'for example src/task-tools.ts:517 or docs/DETAIL.md. Do not restate the issue.',
    )
  }
  if (references.length > 50) {
    throw new IssueVerdictError('Too many verdict references; keep at most 50.')
  }
  return { verdict: verdict as ImportVerdict, reasoning, references }
}

/**
 * Reject a verdict whose reasoning only copies the issue title or body.
 * @param verdict - normalized verdict.
 * @param issue - fetched issue title and body.
 * @throws IssueVerdictError when the reasoning is a restatement.
 */
export function assertVerdictNotRestatement(
  verdict: IssueVerdict,
  issue: { title: string; body: string },
): void {
  const reasoning = normalizedComparison(verdict.reasoning)
  const title = normalizedComparison(issue.title)
  const body = normalizedComparison(issue.body)
  const combined = [title, body].filter(part => part !== '').join(' ')
  const copiesIssue = reasoning === title
    || (body !== '' && reasoning === body)
    || (combined !== '' && reasoning === combined)
    || (reasoning.length >= 24
      && (title.includes(reasoning) || (body !== '' && body.includes(reasoning))))
  if (copiesIssue) {
    throw new IssueVerdictError(
      'The verdict reasoning only restates the external issue. '
        + 'Explain why it is or is not a real problem and cite concrete code or document locations.',
    )
  }
}

/** One rendered wontfix decision record. */
export interface RenderedWontfixRecord {
  content: string
  fileName: string
  external: TicketExternalReference
}

/** Input for one wontfix decision record. */
export interface WontfixRecordInput {
  reference: ResolvedIssueReference
  title: string
  author: string
  body: string
  reasoning: string
  references: string[]
  decidedAt: string
}

function fileSegment(value: string): string {
  const text = value
    .toLocaleLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^[-.]+|[-.]+$/gu, '')
  return text === '' ? 'issue' : text.slice(0, 80)
}

/**
 * File name for one wontfix decision record. The external key is deterministic
 * so repeating the same decision finds the existing file instead of adding a
 * second record.
 * @param reference - resolved issue reference.
 * @returns the file name under `.scratch/<feature>/wontfix/`.
 */
export function wontfixFileName(reference: ResolvedIssueReference): string {
  return `${reference.platform}-${fileSegment(reference.ownerRepo)}-${reference.number}.md`
}

/**
 * Render one local wontfix decision record. The external issue is not changed;
 * the record keeps the verdict reasoning and the references that justified it.
 * @param input - issue content and the confirmed verdict.
 * @returns the whole record and its recorded External reference.
 */
export function renderWontfixRecord(input: WontfixRecordInput): RenderedWontfixRecord {
  const external: TicketExternalReference = {
    platform: input.reference.platform,
    ownerRepo: input.reference.ownerRepo,
    number: input.reference.number,
    url: input.reference.url,
  }
  const body = input.body.trim() === ''
    ? '(The external issue has no body text.)'
    : input.body
  const content = [
    `# wontfix: ${input.title}`,
    '',
    `**External:** ${external.platform}:${external.ownerRepo}#${external.number} ${external.url}`,
    '**Status:** wontfix',
    '**Verdict:** no',
    `**Decided:** ${input.decidedAt}`,
    `**External issue:** ${input.title}`,
    `**Author:** ${input.author}`,
    `**Reasoning:** ${input.reasoning}`,
    '**Human confirmation:** Confirmed by the human in this Session before this record was written.',
    '**Import note:** The external issue was read only; no label, comment, assignment, or state change was made.',
    '',
    '## References',
    '',
    ...input.references.map(reference => `- ${reference}`),
    '',
    '## External issue body (as read)',
    '',
    body,
    '',
    '## Decision',
    '',
    'This issue is recorded as wontfix. No local bug ticket was created and the external issue was not modified.',
    '',
  ].join('\n')
  return { content, fileName: wontfixFileName(input.reference), external }
}

/** One parsed wontfix decision record. */
export interface ParsedWontfixRecord {
  title: string
  external: TicketExternalReference
  reasoning?: string
  references: string[]
}

/**
 * Parse a wontfix decision record for the idempotency check and reporting.
 * @param content - whole record markdown.
 * @returns the recorded identity and reasoning, or undefined when unusable.
 */
export function parseWontfixRecord(content: string): ParsedWontfixRecord | undefined {
  const lines = content.split(/\r?\n/u)
  let title: string | undefined
  let external: TicketExternalReference | undefined
  let reasoning: string | undefined
  const references: string[] = []
  let inReferences = false
  for (const line of lines) {
    if (title === undefined) {
      const heading = /^#\s+(.+?)\s*$/u.exec(line)
      if (heading !== null) {
        title = (heading[1] ?? '').replace(/^wontfix\s*[:：]\s*/iu, '').trim()
      }
    }
    const parsed = parseExternalReferenceLine(line)
    if (parsed !== undefined && external === undefined) {
      external = parsed
      continue
    }
    const reasoningField = /^\*\*Reasoning:\*\*\s*(.*)$/u.exec(line)
    if (reasoningField !== null) {
      const value = (reasoningField[1] ?? '').trim()
      if (value !== '') reasoning = value
      continue
    }
    if (/^## References\s*$/u.test(line)) {
      inReferences = true
      continue
    }
    if (/^## /u.test(line)) {
      inReferences = false
      continue
    }
    if (inReferences) {
      const item = /^\s*[-*]\s+(.*)$/u.exec(line)
      if (item !== null) {
        const value = (item[1] ?? '').trim()
        if (value !== '') references.push(value)
      }
    }
  }
  if (external === undefined) return undefined
  return {
    title: title === undefined || title === '' ? external.url : title,
    external,
    ...(reasoning === undefined ? {} : { reasoning }),
    references,
  }
}
