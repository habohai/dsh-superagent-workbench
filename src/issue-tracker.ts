/**
 * External issue-tracker recognition and request building.
 *
 * The local Task ticket stays the single source of truth. This module only
 * knows how to turn a Git remote into a Gitee, GitHub, or GitLab issue
 * endpoint, and how to build the create/update request and parse the answer.
 * It never performs I/O itself, so every remote form and API shape is testable
 * without a network.
 */

/** Issue trackers the plugin can push a bug ticket to, Gitee first. */
export const TRACKER_PLATFORMS = ['gitee', 'github', 'gitlab'] as const

/** One recognized external issue tracker. */
export type TrackerPlatform = (typeof TRACKER_PLATFORMS)[number]

/** Human-facing platform names used in messages. */
export const TRACKER_LABELS: Record<TrackerPlatform, string> = {
  gitee: 'Gitee',
  github: 'GitHub',
  gitlab: 'GitLab',
}

/** One repository remote resolved to a tracker and its owning project. */
export interface TrackerRemote {
  platform: TrackerPlatform
  /** Remote hostname without the userinfo or port. */
  host: string
  /** Project owner; GitLab nested groups keep their `/`-joined path. */
  owner: string
  /** Repository name without the trailing `.git`. */
  repo: string
  /** `owner/repo` exactly as the ticket's `External` field records it. */
  ownerRepo: string
  /** Remote URL with any userinfo password removed. */
  remoteUrl: string
  /** API root for this platform and host, without a trailing slash. */
  apiBase: string
}

/** Title and body of the external issue. */
export interface IssueDraft {
  title: string
  body: string
}

/** One request the tracker transport must perform. */
export interface IssueTrackerRequest {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT'
  url: string
  headers: Record<string, string>
  body?: string
}

/** One create/update request; writes always carry a JSON body. */
export interface IssueTrackerWriteRequest extends IssueTrackerRequest {
  method: 'POST' | 'PATCH' | 'PUT'
  body: string
}

/** The identity facts an issue API returns. */
export interface IssueTrackerIssue {
  number: string
  url: string
}

/** Credential reference names tried for one platform, in order. */
export function trackerCredentialRefs(platform: TrackerPlatform): readonly string[] {
  switch (platform) {
    case 'gitee': return ['GITEE_TOKEN', 'GITEE_ACCESS_TOKEN', 'GITEE_API_TOKEN']
    case 'github': return ['GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_ACCESS_TOKEN']
    case 'gitlab': return ['GITLAB_TOKEN', 'GLAB_TOKEN', 'GITLAB_ACCESS_TOKEN']
  }
}

/** The local CLI whose existing login can act as a credential fallback. */
export function trackerCliHint(platform: TrackerPlatform): string {
  switch (platform) {
    case 'gitee': return 'gitee (run `gitee auth login`)'
    case 'github': return 'gh (run `gh auth login`)'
    case 'gitlab': return 'glab (run `glab auth login`)'
  }
}

/**
 * Resolve a tracker platform from an issue or Git host.
 * Public hosts and self-managed hosts whose name contains the platform marker
 * are recognized, matching the Git-remote detection used by the push.
 * @param hostname - URL or remote hostname, with or without a port.
 * @returns the tracker platform, or undefined for an unknown host.
 */
export function trackerPlatformForHost(hostname: string): TrackerPlatform | undefined {
  const host = hostname.toLocaleLowerCase()
  if (host === 'gitee.com' || host.endsWith('.gitee.com') || host.includes('gitee')) return 'gitee'
  if (host === 'github.com' || host.endsWith('.github.com') || host.includes('github')) return 'github'
  if (host === 'gitlab.com' || host.endsWith('.gitlab.com') || host.includes('gitlab')) return 'gitlab'
  return undefined
}

/**
 * API root for one tracker host.
 * @param platform - tracker platform.
 * @param hostname - tracker hostname, optionally with a port.
 * @param port - port when the hostname does not already carry one.
 * @returns the API root without a trailing slash.
 */
export function trackerApiBase(
  platform: TrackerPlatform,
  hostname: string,
  port = '',
): string {
  const host = hostname.toLocaleLowerCase()
  const authority = port === '' ? hostname : `${hostname}:${port}`
  switch (platform) {
    case 'gitee':
      return host === 'gitee.com' || host === 'www.gitee.com'
        ? 'https://gitee.com/api/v5'
        : `https://${authority}/api/v5`
    case 'github':
      return host === 'github.com' || host === 'www.github.com'
        ? 'https://api.github.com'
        : `https://${authority}/api/v3`
    case 'gitlab':
      return host === 'gitlab.com' || host === 'www.gitlab.com'
        ? 'https://gitlab.com/api/v4'
        : `https://${authority}/api/v4`
  }
}

/**
 * Authorization and content headers for one tracker request.
 * The token is placed only in the header; it is never part of the URL.
 * @param platform - tracker platform.
 * @param token - resolved platform token.
 * @returns the request headers.
 */
export function trackerAuthHeaders(
  platform: TrackerPlatform,
  token: string,
): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  switch (platform) {
    case 'gitee':
      headers.Authorization = `token ${token}`
      break
    case 'github':
      headers.Authorization = `Bearer ${token}`
      headers.Accept = 'application/vnd.github+json'
      headers['X-GitHub-Api-Version'] = '2022-11-28'
      headers['User-Agent'] = 'dsh-superagent-workbench'
      break
    case 'gitlab':
      headers['PRIVATE-TOKEN'] = token
      break
  }
  return headers
}

/** Remove credentials embedded in an HTTP(S) remote before it is shown. */
export function sanitizeRemoteUrl(raw: string): string {
  const text = raw.trim()
  if (!text.includes('://')) return text
  try {
    const url = new URL(text)
    if (url.username === '' && url.password === '') return text
    url.username = ''
    url.password = ''
    return url.toString()
  } catch {
    return text
  }
}

interface RemoteLocation {
  hostname: string
  port: string
  path: string
}

function locationFromUrl(text: string): RemoteLocation | undefined {
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return undefined
  }
  if (!['ssh:', 'git:', 'git+ssh:', 'http:', 'https:'].includes(url.protocol)) return undefined
  return {
    hostname: url.hostname,
    port: url.port,
    path: decodePath(url.pathname),
  }
}

function decodePath(path: string): string {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

function locationFromScp(text: string): RemoteLocation | undefined {
  const match = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/u.exec(text)
  if (match === null) return undefined
  return {
    hostname: match[1] ?? '',
    port: '',
    path: decodePath(match[2] ?? ''),
  }
}

function remotePathSegments(path: string): string[] {
  return path
    .replace(/^\/+/u, '')
    .replace(/\/+$/u, '')
    .replace(/\.git$/iu, '')
    .split('/')
    .filter(segment => segment !== '')
}

/**
 * Resolve a Git remote URL to a tracker and `owner/repo`.
 *
 * Supports the SSH and HTTPS forms used by Gitee, GitHub, and GitLab,
 * including `git@host:owner/repo.git`, `ssh://git@host:port/owner/repo.git`,
 * and `https://host/group/subgroup/repo.git`. GitLab nested groups are kept
 * as the owner path. An unrecognized host or project shape returns undefined.
 * @param remoteUrl - one Git remote URL.
 * @returns the resolved tracker remote, or undefined when unsupported.
 */
export function parseTrackerRemote(remoteUrl: string): TrackerRemote | undefined {
  const text = remoteUrl.trim()
  if (text === '') return undefined
  const location = text.includes('://')
    ? locationFromUrl(text)
    : locationFromScp(text)
  if (location === undefined) return undefined
  const platform = trackerPlatformForHost(location.hostname)
  if (platform === undefined) return undefined
  const segments = remotePathSegments(location.path)
  if (segments.length < 2) return undefined
  if (platform !== 'gitlab' && segments.length !== 2) return undefined
  if (segments.some(segment => segment === '.' || segment === '..')) return undefined
  if (segments.some(segment => /[\s#]/u.test(segment))) return undefined
  const repo = segments[segments.length - 1] ?? ''
  const owner = segments.slice(0, -1).join('/')
  if (owner === '' || repo === '') return undefined
  return {
    platform,
    host: location.hostname.toLocaleLowerCase(),
    owner,
    repo,
    ownerRepo: `${owner}/${repo}`,
    remoteUrl: sanitizeRemoteUrl(text),
    apiBase: trackerApiBase(platform, location.hostname, location.port),
  }
}

function encodedOwnerRepo(remote: TrackerRemote): string {
  return encodeOwnerRepoPath(remote.ownerRepo)
}

function encodeOwnerRepoPath(ownerRepo: string): string {
  return ownerRepo
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/')
}

function projectSegment(remote: TrackerRemote): string {
  return remote.platform === 'gitlab'
    ? encodeURIComponent(remote.ownerRepo)
    : encodedOwnerRepo(remote)
}

/**
 * Build the create or update request for one issue.
 * @param remote - resolved tracker remote.
 * @param token - platform token; it is placed only in the request header.
 * @param draft - issue title and body.
 * @param existingNumber - update this issue instead of creating a new one.
 * @returns the transport request.
 */
export function issueRequest(
  remote: TrackerRemote,
  token: string,
  draft: IssueDraft,
  existingNumber?: string,
): IssueTrackerWriteRequest {
  const base = `${remote.apiBase}/${remote.platform === 'gitlab' ? 'projects' : 'repos'}/${projectSegment(remote)}/issues`
  const url = existingNumber === undefined ? base : `${base}/${encodeURIComponent(existingNumber)}`
  const headers = trackerAuthHeaders(remote.platform, token)
  headers['Content-Type'] = 'application/json'
  const payload = remote.platform === 'gitlab'
    ? { title: draft.title, description: draft.body }
    : { title: draft.title, body: draft.body }
  return {
    method: existingNumber === undefined
      ? 'POST'
      : remote.platform === 'gitlab' ? 'PUT' : 'PATCH',
    url,
    headers,
    body: JSON.stringify(payload),
  }
}

/** One issue endpoint resolved without a Git remote, for reading an issue. */
export interface TrackerIssueLocation {
  platform: TrackerPlatform
  host: string
  ownerRepo: string
  apiBase: string
}

/**
 * Build the read location for one issue.
 * @param platform - tracker platform.
 * @param host - tracker hostname, optionally with a port.
 * @param ownerRepo - issue project, with GitLab nested groups kept as a path.
 * @returns the location used by the issue read requests.
 */
export function trackerIssueLocation(
  platform: TrackerPlatform,
  host: string,
  ownerRepo: string,
): TrackerIssueLocation {
  return {
    platform,
    host: host.toLocaleLowerCase(),
    ownerRepo,
    apiBase: trackerApiBase(platform, host),
  }
}

/**
 * Build the read-only GET request for one issue or its comments.
 *
 * The import only ever reads: there is no write request in this module for an
 * external issue, so no label, comment, assignment, or state can change.
 * @param location - issue endpoint.
 * @param token - platform token, placed only in the request header.
 * @param number - issue number (`iid` for GitLab).
 * @param options - set `comments` to fetch the comment/note collection.
 * @returns the transport request.
 */
export function issueReadRequest(
  location: TrackerIssueLocation,
  token: string,
  number: string,
  options: { comments?: boolean } = {},
): IssueTrackerRequest {
  const collection = location.platform === 'gitlab' ? 'projects' : 'repos'
  const project = location.platform === 'gitlab'
    ? encodeURIComponent(location.ownerRepo)
    : encodeOwnerRepoPath(location.ownerRepo)
  const issueUrl = `${location.apiBase}/${collection}/${project}/issues/${encodeURIComponent(number)}`
  const url = options.comments === true
    ? `${issueUrl}/${location.platform === 'gitlab' ? 'notes' : 'comments'}?per_page=100`
    : issueUrl
  return {
    method: 'GET',
    url,
    headers: trackerAuthHeaders(location.platform, token),
  }
}

/**
 * Build the close request for one issue.
 *
 * This is the only state-changing request the plugin builds for an existing
 * external issue, and it is sent only after explicit human authorization.
 * The token is placed only in the request header.
 * @param location - issue endpoint.
 * @param token - platform token, placed only in the request header.
 * @param number - issue number (`iid` for GitLab).
 * @returns the transport request that closes the issue.
 */
export function issueCloseRequest(
  location: TrackerIssueLocation,
  token: string,
  number: string,
): IssueTrackerWriteRequest {
  const collection = location.platform === 'gitlab' ? 'projects' : 'repos'
  const project = location.platform === 'gitlab'
    ? encodeURIComponent(location.ownerRepo)
    : encodeOwnerRepoPath(location.ownerRepo)
  const headers = trackerAuthHeaders(location.platform, token)
  headers['Content-Type'] = 'application/json'
  const payload = location.platform === 'gitlab'
    ? { state_event: 'close' }
    : { state: 'closed' }
  return {
    method: location.platform === 'gitlab' ? 'PUT' : 'PATCH',
    url: `${location.apiBase}/${collection}/${project}/issues/${encodeURIComponent(number)}`,
    headers,
    body: JSON.stringify(payload),
  }
}

function positiveInteger(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  if (typeof value === 'string' && /^\d+$/u.test(value) && Number(value) > 0) return String(Number(value))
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

/**
 * Read the issue number and browser URL from a create/update response.
 * @param platform - tracker that answered.
 * @param payload - parsed JSON response.
 * @returns the issue identity, or undefined when the response is unusable.
 */
export function parseIssueResponse(
  platform: TrackerPlatform,
  payload: unknown,
): IssueTrackerIssue | undefined {
  if (payload === null || typeof payload !== 'object') return undefined
  const record = payload as Record<string, unknown>
  const number = positiveInteger(platform === 'gitlab' ? record.iid : record.number)
  const url = httpUrl(platform === 'gitlab' ? record.web_url : record.html_url)
  if (number === undefined || url === undefined) return undefined
  return { number, url }
}

function responseDetail(bodyText: string): string {
  const text = bodyText.trim()
  if (text === '') return ''
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed !== null && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>
      for (const field of ['message', 'error_description', 'error', 'errors']) {
        const value = record[field]
        if (typeof value === 'string' && value.trim() !== '') return value.trim()
        if (Array.isArray(value) && value.length > 0) {
          return value.map(item => (typeof item === 'string' ? item : JSON.stringify(item))).join('; ')
        }
      }
    }
  } catch {
    // A plain-text error body is still useful; fall through to the raw text.
  }
  return text
}

function redact(text: string, token: string | undefined): string {
  if (token === undefined || token === '') return text
  return text.split(token).join('[redacted]')
}

function truncate(text: string, limit: number): string {
  const single = text.replace(/\s*\r?\n\s*/gu, ' ').replace(/\s+/gu, ' ').trim()
  return single.length <= limit ? single : `${single.slice(0, limit - 1)}…`
}

/**
 * Turn a non-2xx tracker response into a message that names the missing
 * credential or permission. The token and any response echo of it are
 * redacted; the message never claims the issue was created.
 * @param platform - tracker that answered.
 * @param status - HTTP status.
 * @param remote - target remote.
 * @param bodyText - raw response body.
 * @param token - credential used for the request, redacted from the message.
 * @returns a single-line, human-readable failure reason.
 */
export function apiFailureMessage(
  platform: TrackerPlatform,
  status: number,
  remote: TrackerRemote,
  bodyText: string,
  token?: string,
): string {
  const label = TRACKER_LABELS[platform]
  const refs = trackerCredentialRefs(platform).join(', ')
  let reason: string
  switch (status) {
    case 401:
      reason = `${label} rejected the credential for ${remote.ownerRepo} (HTTP 401). `
        + `Set ${refs} in the DSH credentials store or environment, or sign in again with ${trackerCliHint(platform)}.`
      break
    case 403:
      reason = `${label} refused to write issues in ${remote.ownerRepo} (HTTP 403). `
        + `The credential lacks the issue-write permission for this repository; grant issues write access `
        + `to ${refs} or the ${trackerCliHint(platform)} login.`
      break
    case 404:
      reason = `${label} reported ${remote.ownerRepo} as not found (HTTP 404). `
        + 'Check the remote owner/repo and that the credential can read the repository.'
      break
    case 422:
      reason = `${label} rejected the issue payload (HTTP 422). The ticket title or body may be invalid.`
      break
    case 429:
      reason = `${label} rate-limited the request (HTTP 429). Retry later; no issue was created or changed.`
      break
    default:
      reason = `${label} returned HTTP ${status} while writing an issue for ${remote.ownerRepo}. `
        + 'No external issue was created or changed.'
  }
  const detail = truncate(redact(responseDetail(bodyText), token), 240)
  return detail === '' ? reason : `${reason} ${label} said: ${detail}`
}

/**
 * Turn a failed issue read into a message that names the missing credential or
 * permission and states that nothing was written locally. The token and any
 * response echo of it are redacted.
 * @param platform - tracker that answered.
 * @param status - HTTP status.
 * @param location - issue endpoint.
 * @param number - requested issue number.
 * @param bodyText - raw response body.
 * @param token - credential used for the request, redacted from the message.
 * @returns a single-line, human-readable failure reason.
 */
export function apiReadFailureMessage(
  platform: TrackerPlatform,
  status: number,
  location: TrackerIssueLocation,
  number: string,
  bodyText: string,
  token?: string,
): string {
  const label = TRACKER_LABELS[platform]
  const refs = trackerCredentialRefs(platform).join(', ')
  const target = `${location.ownerRepo}#${number}`
  const nothingWritten = 'Nothing was fetched and nothing was written locally.'
  let reason: string
  switch (status) {
    case 401:
      reason = `${label} rejected the credential while reading ${target} (HTTP 401). `
        + `Set ${refs} in the DSH credentials store or environment, or sign in again with `
        + `${trackerCliHint(platform)}. ${nothingWritten}`
      break
    case 403:
      reason = `${label} refused to read issue ${target} (HTTP 403). `
        + `The credential lacks issue-read permission for ${location.ownerRepo}; grant read access to `
        + `${refs} or the ${trackerCliHint(platform)} login. ${nothingWritten}`
      break
    case 404:
      reason = `${label} reported issue ${target} as not found (HTTP 404). `
        + `Check the issue URL/number and that the credential can read ${location.ownerRepo}. ${nothingWritten}`
      break
    case 410:
      reason = `${label} reports issue ${target} as deleted (HTTP 410). `
        + `Check the issue URL before importing it. ${nothingWritten}`
      break
    case 429:
      reason = `${label} rate-limited the read of ${target} (HTTP 429). Retry later. ${nothingWritten}`
      break
    default:
      reason = `${label} returned HTTP ${status} while reading ${target}. ${nothingWritten}`
  }
  const detail = truncate(redact(responseDetail(bodyText), token), 240)
  return detail === '' ? reason : `${reason} ${label} said: ${detail}`
}

/**
 * Turn a failed issue close into a message that names the missing credential or
 * permission and states that the external issue was not closed. The token and
 * any response echo of it are redacted.
 * @param platform - tracker that answered.
 * @param status - HTTP status.
 * @param location - issue endpoint.
 * @param number - issue number that was to be closed.
 * @param bodyText - raw response body.
 * @param token - credential used for the request, redacted from the message.
 * @returns a single-line, human-readable failure reason.
 */
export function apiCloseFailureMessage(
  platform: TrackerPlatform,
  status: number,
  location: TrackerIssueLocation,
  number: string,
  bodyText: string,
  token?: string,
): string {
  const label = TRACKER_LABELS[platform]
  const refs = trackerCredentialRefs(platform).join(', ')
  const target = `${location.ownerRepo}#${number}`
  const nothingChanged = 'The external issue was not closed.'
  let reason: string
  switch (status) {
    case 401:
      reason = `${label} rejected the credential while closing ${target} (HTTP 401). `
        + `Set ${refs} in the DSH credentials store or environment, or sign in again with `
        + `${trackerCliHint(platform)}. ${nothingChanged}`
      break
    case 403:
      reason = `${label} refused to close issue ${target} (HTTP 403). `
        + `The credential lacks issue-write permission for ${location.ownerRepo}; grant write access to `
        + `${refs} or the ${trackerCliHint(platform)} login. ${nothingChanged}`
      break
    case 404:
      reason = `${label} reported issue ${target} as not found (HTTP 404). `
        + `Check the issue URL/number and that the credential can read ${location.ownerRepo}. ${nothingChanged}`
      break
    case 410:
      reason = `${label} reports issue ${target} as deleted (HTTP 410). ${nothingChanged}`
      break
    case 429:
      reason = `${label} rate-limited the close of ${target} (HTTP 429). Retry later. ${nothingChanged}`
      break
    default:
      reason = `${label} returned HTTP ${status} while closing ${target}. ${nothingChanged}`
  }
  const detail = truncate(redact(responseDetail(bodyText), token), 240)
  return detail === '' ? reason : `${reason} ${label} said: ${detail}`
}
