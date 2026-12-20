/**
 * Pull-request (merge-request) request building and response parsing for the
 * three trackers the plugin already recognizes: Gitee, GitHub and GitLab.
 *
 * Opening a pull request never advances a branch by itself; the human still
 * reviews and merges it. The target branch may therefore be any branch,
 * including the trunk (`main`, `master`, or the repository's recorded remote
 * HEAD). The trunk boundary only rejects operations that advance the trunk
 * directly (`merge`, `rebase`, `cherry-pick`, `push`).
 *
 * This module is pure: it never performs I/O and never holds a credential
 * beyond the request headers it builds.
 */

import { trackerAuthHeaders } from './issue-tracker.js'
import type {
  IssueTrackerWriteRequest,
  TrackerPlatform,
  TrackerRemote,
} from './issue-tracker.js'

/** Title, body, source branch, and target branch of one pull request. */
export interface PullRequestDraft {
  title: string
  body: string
  /** Branch that carries the proposed change (the pull request's head). */
  source: string
  /** Branch the change is proposed against; any branch, including trunk. */
  target: string
}

/** Identity of the pull request the tracker created. */
export interface PullRequestRef {
  number: string
  url: string
}

function projectSegment(remote: TrackerRemote): string {
  return remote.platform === 'gitlab'
    ? encodeURIComponent(remote.ownerRepo)
    : remote.ownerRepo.split('/').map(segment => encodeURIComponent(segment)).join('/')
}

/**
 * Build the create-pull-request request for one tracker.
 *
 * Gitee and GitHub use `/repos/<owner>/<repo>/pulls`; GitLab uses
 * `/projects/<url-encoded project>/merge_requests`. GitLab calls the branches
 * `source_branch` / `target_branch` and the body `description`; the other two
 * use `head` / `base` and `body`.
 * @param remote - resolved tracker remote.
 * @param token - platform token, placed only in the request header.
 * @param draft - pull request title, body, source and target.
 * @returns the transport request that opens the pull request.
 */
export function pullRequestCreateRequest(
  remote: TrackerRemote,
  token: string,
  draft: PullRequestDraft,
): IssueTrackerWriteRequest {
  const headers = trackerAuthHeaders(remote.platform, token)
  headers['Content-Type'] = 'application/json'
  if (remote.platform === 'gitlab') {
    return {
      method: 'POST',
      url: `${remote.apiBase}/projects/${projectSegment(remote)}/merge_requests`,
      headers,
      body: JSON.stringify({
        title: draft.title,
        description: draft.body,
        source_branch: draft.source,
        target_branch: draft.target,
      }),
    }
  }
  return {
    method: 'POST',
    url: `${remote.apiBase}/repos/${projectSegment(remote)}/pulls`,
    headers,
    body: JSON.stringify({
      title: draft.title,
      body: draft.body,
      head: draft.source,
      base: draft.target,
    }),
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
 * Read the pull request number and browser URL from a create response.
 * GitHub and Gitee return `number` + `html_url`; GitLab returns `iid` + `web_url`.
 * @param platform - tracker that answered.
 * @param payload - parsed JSON response.
 * @returns the pull request identity, or undefined when the response is unusable.
 */
export function parsePullRequestResponse(
  platform: TrackerPlatform,
  payload: unknown,
): PullRequestRef | undefined {
  if (payload === null || typeof payload !== 'object') return undefined
  const record = payload as Record<string, unknown>
  const number = positiveInteger(platform === 'gitlab' ? record.iid : record.number)
  const url = httpUrl(platform === 'gitlab' ? record.web_url : record.html_url)
  if (number === undefined || url === undefined) return undefined
  return { number, url }
}

/**
 * Build a readable failure message for a rejected pull-request create call.
 * The token is redacted from the tracker's response excerpt.
 * @param platform - tracker that answered.
 * @param status - HTTP status.
 * @param remote - target tracker remote.
 * @param bodyText - raw response body.
 * @param token - credential used for the request, redacted from the message.
 * @returns a single-line, human-readable failure reason.
 */
export function pullRequestFailureMessage(
  platform: TrackerPlatform,
  status: number,
  remote: TrackerRemote,
  bodyText: string,
  token?: string,
): string {
  const detail = bodyText
    .split(token === undefined || token === '' ? '\u0000' : token)
    .join('[redacted]')
    .replace(/\s+/gu, ' ')
    .slice(0, 240)
  const label = platform === 'github' ? 'GitHub' : platform === 'gitee' ? 'Gitee' : 'GitLab'
  let reason: string
  if (status === 401) reason = `${label} rejected the credential for ${remote.ownerRepo} (HTTP 401).`
  else if (status === 403) reason = `${label} refused to create a pull request in ${remote.ownerRepo} (HTTP 403).`
  else if (status === 404) reason = `${label} reported ${remote.ownerRepo} as not found (HTTP 404).`
  else if (status === 422) reason = `${label} rejected the pull request payload (HTTP 422); check the source and target branches.`
  else if (status === 429) reason = `${label} rate-limited the request (HTTP 429); retry later.`
  else reason = `${label} returned HTTP ${status} while creating a pull request for ${remote.ownerRepo}.`
  const suffix = ' No pull request was created.'
  return detail === '' ? `${reason}${suffix}` : `${reason} ${label} said: ${detail}.${suffix}`
}
