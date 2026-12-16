/**
 * Browser-side reads through the Host's read-only HTTP route.
 *
 * The panel's automatic-open check and mount read use this channel when the
 * running Web/Desktop Host registered the route. Web pages reach it over
 * HTTP(S); the DSH Desktop application page (`dsh-app://app`) reaches the
 * same-origin route through the Desktop `dsh-app` protocol bridge, which
 * forwards the request to the authenticated Host. Only `overview` and
 * `init-status` are sent here; every write and `init-claim` stays on the
 * session command. A missing route (404/405/503, non-JSON SPA response, or a
 * transport failure) or an unsupported page origin (`file:`, `data:`, etc.)
 * reports `fallback` so the caller can keep the base-only Host and older
 * behavior working. Real route errors (auth failures, invalid requests, a
 * non-live Session) are returned as errors and never fall back.
 */

import {
  isWorkspacePanelReadAction,
  workspacePanelReadUrl,
} from '../panel-read-contract.js'
import type { WorkspacePanelReadRequest } from '../panel-read-contract.js'
import { decodeWorkspaceCommandError } from '../workspace-error-contract.js'
import type { WorkspaceOperationErrorCode } from '../workspace-error-contract.js'

/** Origin of the DSH Desktop application document. */
export const DESKTOP_APP_ORIGIN = 'dsh-app://app'

/**
 * Whether a page origin may use the same-origin read-only route.
 * @param origin - `window.location.origin` of the panel page.
 * @returns true for Web HTTP(S) origins and the DSH Desktop application origin.
 */
export function isWorkspaceReadOriginSupported(origin: string): boolean {
  return /^https?:\/\//u.test(origin) || origin === DESKTOP_APP_ORIGIN
}

/** Same-origin browser transport used for the read-only route. */
export interface WorkspaceReadTransport {
  readonly origin: string
  readonly fetch: (input: string, init?: RequestInit) => Promise<Response>
}

/** Outcome of one read attempt: a value, a command fallback, or a real error. */
export type WorkspaceRemoteReadResult =
  | { kind: 'value'; value: unknown }
  | { kind: 'fallback' }
  | { kind: 'error'; message: string; hostCode?: WorkspaceOperationErrorCode }

/**
 * Build the browser transport when the page has a supported origin
 * (HTTP(S) for Web, or the DSH Desktop application origin `dsh-app://app`
 * whose same-origin requests the `dsh-app` protocol bridge forwards to the
 * Host) and fetch. A base-only embedded page or an unsupported origin
 * (`file:`, `data:`, etc.) simply keeps the command fallback.
 * @returns the transport, or undefined when the route cannot be reached.
 */
export function createBrowserWorkspaceReadTransport(): WorkspaceReadTransport | undefined {
  if (typeof window === 'undefined') return undefined
  const origin = window.location?.origin
  if (typeof origin !== 'string' || !isWorkspaceReadOriginSupported(origin)) return undefined
  const windowFetch = (window as unknown as { fetch?: typeof fetch }).fetch
  const fetchImpl = typeof windowFetch === 'function'
    ? windowFetch.bind(window)
    : typeof fetch === 'function' ? fetch : undefined
  if (fetchImpl === undefined) return undefined
  return {
    origin,
    fetch: (input, init) => fetchImpl(input, init),
  }
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

function isErrorEnvelope(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || !('error' in value)) return false
  const error = (value as { error?: unknown }).error
  return error !== null && typeof error === 'object'
    && typeof (error as { message?: unknown }).message === 'string'
}

function errorFromEnvelope(text: string): WorkspaceRemoteReadResult {
  const hostError = decodeWorkspaceCommandError(text)
  if (hostError !== undefined) {
    return {
      kind: 'error',
      message: hostError.message,
      ...(hostError.code === undefined ? {} : { hostCode: hostError.code }),
    }
  }
  return { kind: 'error', message: 'The Superagent Workbench read route returned an invalid error response.' }
}

function unavailableStatus(status: number): boolean {
  return status === 404 || status === 405 || status === 503
}

/**
 * Send one read to the Host route and classify its response.
 * @param transport - same-origin HTTP transport.
 * @param sessionId - Session the panel belongs to; the Host resolves the Agent.
 * @param request - the read action and its optional explicit Workspace path.
 * @returns the parsed success value, a fallback signal, or a typed error.
 */
export async function readWorkspacePanel(
  transport: WorkspaceReadTransport,
  sessionId: string,
  request: WorkspacePanelReadRequest,
): Promise<WorkspaceRemoteReadResult> {
  if (!isWorkspacePanelReadAction(request.action)) {
    return { kind: 'fallback' }
  }
  if (!isWorkspaceReadOriginSupported(transport.origin)) {
    return { kind: 'fallback' }
  }
  let url: string
  try {
    url = workspacePanelReadUrl(transport.origin, sessionId, request)
  } catch {
    return { kind: 'fallback' }
  }
  let response: Response
  try {
    response = await transport.fetch(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
    })
  } catch {
    return { kind: 'fallback' }
  }
  let text: string
  try {
    text = await response.text()
  } catch {
    return { kind: 'fallback' }
  }
  const parsed = parseJson(text)
  if (response.ok) {
    if (!parsed.ok) return { kind: 'fallback' }
    if (isErrorEnvelope(parsed.value)) return errorFromEnvelope(text)
    return { kind: 'value', value: parsed.value }
  }
  if (parsed.ok && isErrorEnvelope(parsed.value)) return errorFromEnvelope(text)
  if (unavailableStatus(response.status)) return { kind: 'fallback' }
  return {
    kind: 'error',
    message: `The Superagent Workbench read route failed with HTTP ${response.status}.`,
  }
}
