/**
 * Owner-only Host settings route (superagent-settings/02).
 *
 * The Web/Desktop Host may mount the optional `webServer` service.  When it is
 * present this module registers one exact route,
 * `/superagent-workbench/api/settings`, that carries the plugin-level settings
 * operations of `src/settings-operations.ts` to the Superagent Settings page.
 * When WebServer is absent the plugin still loads and every other capability is
 * unchanged: the injection waits for the optional service and never runs.
 *
 * **No Session in the contract.** Neither the reads nor the writes take a
 * `sessionId` (or any other query field).  The route does not resolve, create
 * or select an Agent and never calls a model tool or an ordinary command.  It
 * only calls the session-free `PluginSettingsOperations` built from the live
 * Host context by `createHostSettingsOperations`.
 *
 * **Owner authorization.** Every request, read or write, must come from an
 * authenticated owner peer (`peer.principal.kind === 'owner'`).  A missing peer
 * or principal, an anonymous caller, a non-owner principal and a subagent
 * principal are all refused with a readable JSON error and no state change.
 * The registration keeps WebServer's default `required` admission, so an
 * unauthenticated HTTP request is already refused before the handler runs; the
 * handler re-checks the admitted peer because an in-process caller can pass an
 * arbitrary peer.
 *
 * **GET** returns `{ quietHours, feishuBinding, deployment }`:
 * - `quietHours` is `PluginQuietHoursView` (the stored `enabled` / `start` /
 *   `end`, `digestAt = end`, `stored` and a readable message);
 * - `feishuBinding` is `ControllerFeishuBindingOwnerStatusResult` (binding
 *   state, candidates or readable `candidatesError`, `controllerAvailable` and
 *   the current controller id when one exists);
 * - `deployment` is a read-only snapshot of the effective plugin `Config` at
 *   apply time: `worker`, `git`, `run`, `rtk.enabled`, `notify` (`coalesce`,
 *   `bucket`, the read-only advanced `quietHours` fields `timeZone` / `allow`
 *   / `perChat`, `larkCli`) and the profile defaults `verify.timing` /
 *   `verify.repos`.  `notify.quietHours` deliberately omits `enabled` /
 *   `start` / `end` / `digestAt`: the runtime overlays the owner's saved
 *   `notification-quiet-hours.json` on those Config values and sets
 *   `digestAt = end`, so the Config window is never the effective one.  The
 *   editable quiet-hours group in Settings shows the effective window instead.
 *   Workspace verification overrides are never read or presented as global
 *   values.  Nothing here writes `cordis.patch`.
 *
 * **POST** accepts exactly three actions in a JSON object body
 * (`content-type: application/json`):
 * - `{ action: 'quiet-hours-set', enabled, start, end }` saves the global quiet
 *   hours and returns `PluginQuietHoursSaveResult`;
 * - `{ action: 'controller-feishu-binding-bind', chatId }` binds / rebinds the
 *   current controller to one verified dedicated-bot p2p candidate and returns
 *   `ControllerFeishuBindingBindResult`; with no current controller it is
 *   refused with `no-current-controller`;
 * - `{ action: 'controller-feishu-binding-unbind' }` writes the explicit
 *   unbound marker and returns `ControllerFeishuBindingUnbindResult`.
 * Unknown actions, unknown fields (including `sessionId`), malformed bodies,
 * wrong methods and invalid values return a stable `{ error: { code, message } }`
 * envelope and change nothing.  The bind / unbind / quiet-hours semantics and
 * files are exactly those of `superagent-settings/01`.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import {
  ControllerFeishuBindingError,
} from './controller-feishu-binding.js'
import type {
  ControllerFeishuBindingBindResult,
  ControllerFeishuBindingOwnerStatusResult,
  ControllerFeishuBindingUnbindResult,
} from './controller-feishu-binding.js'
import type {
  Config,
  NotificationQuietHoursChatConfig,
  NotificationQuietHoursConfig,
} from './config.js'
import { QuietHoursSettingsError } from './notification-quiet-hours.js'
import type {
  PluginQuietHoursSaveResult,
  PluginQuietHoursView,
  PluginSettingsOperations,
} from './settings-operations.js'

/** Exact route path on the optional WebServer. */
export const SUPERAGENT_SETTINGS_PATH = '/superagent-workbench/api/settings'

/** The only POST action that saves the global quiet-hours setting. */
export const SETTINGS_ACTION_QUIET_HOURS_SET = 'quiet-hours-set'
/** The only POST action that binds / rebinds the current controller. */
export const SETTINGS_ACTION_BIND = 'controller-feishu-binding-bind'
/** The only POST action that writes the explicit unbound marker. */
export const SETTINGS_ACTION_UNBIND = 'controller-feishu-binding-unbind'

/** Every accepted POST action, in documentation order. */
export const SETTINGS_POST_ACTIONS = [
  SETTINGS_ACTION_QUIET_HOURS_SET,
  SETTINGS_ACTION_BIND,
  SETTINGS_ACTION_UNBIND,
] as const

/** One accepted POST action. */
export type SettingsPostAction = (typeof SETTINGS_POST_ACTIONS)[number]

/**
 * Read-only advanced quiet-hours fields: the only parts of `notify.quietHours`
 * that still come from profile Config at runtime.
 *
 * The effective window (`enabled` / `start` / `end`) and its `digestAt` are
 * deliberately absent.  The runtime overlays the owner's saved
 * `notification-quiet-hours.json` on those Config values and derives
 * `digestAt` from the saved `end`, so presenting the Config window here would
 * label values that are not in effect.  The editable quiet-hours group in
 * Settings shows the effective window; this snapshot only carries the fields
 * the overlay never replaces.
 */
export interface SettingsDeploymentQuietHours {
  allow: NotificationQuietHoursConfig['allow']
  timeZone: NotificationQuietHoursConfig['timeZone']
  perChat: Record<string, NotificationQuietHoursChatConfig>
}

/**
 * Read-only snapshot of the effective plugin Config, shaped like the matching
 * `Config` blocks except for `notify.quietHours`, which keeps only the
 * advanced fields Config still controls (`timeZone` / `allow` / `perChat`).
 * It is a deep copy: mutating anything the route returned cannot change the
 * live plugin Config or a later snapshot.
 */
export interface SettingsDeploymentSnapshot {
  worker: Config['worker']
  git: Config['git']
  run: Config['run']
  rtk: Config['rtk']
  notify: {
    coalesce: Config['notify']['coalesce']
    bucket: Config['notify']['bucket']
    quietHours: SettingsDeploymentQuietHours
    larkCli: Config['notify']['larkCli']
  }
  verify: Config['verify']
}

/** Successful GET response body. */
export interface SettingsReadResponse {
  quietHours: PluginQuietHoursView
  feishuBinding: ControllerFeishuBindingOwnerStatusResult
  /** Read-only effective plugin Config; never a Workspace override. */
  deployment: SettingsDeploymentSnapshot
}

/** Successful POST response body for one of the three accepted actions. */
export type SettingsWriteResponse =
  | PluginQuietHoursSaveResult
  | ControllerFeishuBindingBindResult
  | ControllerFeishuBindingUnbindResult

function clonePerChat(
  perChat: Readonly<Record<string, NotificationQuietHoursChatConfig>>,
): Record<string, NotificationQuietHoursChatConfig> {
  const copy: Record<string, NotificationQuietHoursChatConfig> = {}
  for (const [chatId, override] of Object.entries(perChat)) {
    copy[chatId] = {
      ...(override.enabled === undefined ? {} : { enabled: override.enabled }),
      ...(override.start === undefined ? {} : { start: override.start }),
      ...(override.end === undefined ? {} : { end: override.end }),
      ...(override.allow === undefined ? {} : { allow: [...override.allow] }),
    }
  }
  return copy
}

function cloneDeployment(source: SettingsDeploymentSnapshot): SettingsDeploymentSnapshot {
  const quietHours = source.notify.quietHours
  return {
    worker: {
      maxConcurrent: source.worker.maxConcurrent,
      globalMaxConcurrent: source.worker.globalMaxConcurrent,
      timeoutMs: source.worker.timeoutMs,
    },
    git: {
      timeoutMs: source.git.timeoutMs,
      concurrency: source.git.concurrency,
    },
    run: {
      heartbeatIntervalMs: source.run.heartbeatIntervalMs,
      heartbeatTimeoutMs: source.run.heartbeatTimeoutMs,
      outputTailLines: source.run.outputTailLines,
    },
    rtk: {
      enabled: source.rtk.enabled,
    },
    notify: {
      coalesce: {
        windowMs: source.notify.coalesce.windowMs,
        maxEvents: source.notify.coalesce.maxEvents,
      },
      bucket: {
        capacity: source.notify.bucket.capacity,
        refillMs: source.notify.bucket.refillMs,
      },
      quietHours: {
        allow: [...quietHours.allow],
        timeZone: quietHours.timeZone,
        perChat: clonePerChat(quietHours.perChat),
      },
      larkCli: {
        transport: source.notify.larkCli.transport,
        command: source.notify.larkCli.command,
        profile: source.notify.larkCli.profile,
        chatAllowlist: [...source.notify.larkCli.chatAllowlist],
        cardCallbacks: source.notify.larkCli.cardCallbacks,
      },
    },
    verify: {
      timing: source.verify.timing,
      repos: Object.fromEntries(
        Object.entries(source.verify.repos).map(([slot, repo]) => [
          slot,
          { command: repo.command, timeoutMs: repo.timeoutMs },
        ]),
      ),
    },
  }
}

/**
 * Build the read-only deployment snapshot from the current effective plugin
 * Config.  Only the profile-level blocks listed in the spec are copied; the
 * Workspace verification overrides live in Workspace records and are not
 * reachable from `Config`, so they can never leak into this snapshot.  The
 * quiet-hours window (`enabled` / `start` / `end` / `digestAt`) is not copied:
 * the saved owner setting overrides it at runtime, and the editable Settings
 * group is its only presentation.
 * @param config - validated effective plugin Config used by this plugin fiber.
 * @returns a deep copy of the profile-level deployment parameters.
 */
export function createSettingsDeploymentSnapshot(config: Config): SettingsDeploymentSnapshot {
  return cloneDeployment({
    worker: config.worker,
    git: config.git,
    run: config.run,
    rtk: config.rtk,
    notify: config.notify,
    verify: config.verify,
  })
}

/** Maximum accepted POST body size; the settings payloads are tiny. */
export const SETTINGS_MAX_BODY_BYTES = 64 * 1024

const JSON_RESPONSE_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
} as const

/** One stable route failure with its HTTP status and optional headers. */
class SettingsRouteError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers?: Record<string, string>,
  ) {
    super(message)
    this.name = 'SettingsRouteError'
  }
}

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_RESPONSE_HEADERS, ...(extraHeaders ?? {}) },
  })
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse(status, { error: { code, message } }, extraHeaders)
}

interface PeerPrincipal {
  readonly kind?: unknown
  readonly origin?: unknown
}

interface SettingsPeerLike {
  readonly principal?: unknown
}

/**
 * Admit only an authenticated owner peer.  A missing peer or principal is an
 * authentication failure; any other principal kind (a share viewer, a
 * subagent, or an unknown kind) is forbidden.  A principal that explicitly
 * carries a subagent origin is refused even when its kind claims to be owner.
 */
function authorizeOwnerPeer(peer: unknown): void {
  if (peer === null || peer === undefined || typeof peer !== 'object') {
    throw new SettingsRouteError(
      401,
      'authentication-required',
      'The Superagent settings route requires an authenticated owner peer.',
    )
  }
  const principal = (peer as SettingsPeerLike).principal
  if (principal === null || principal === undefined || typeof principal !== 'object') {
    throw new SettingsRouteError(
      401,
      'authentication-required',
      'The Superagent settings route requires an authenticated owner peer with a principal.',
    )
  }
  const kind = (principal as PeerPrincipal).kind
  const origin = (principal as PeerPrincipal).origin
  if (origin === 'subagent' || kind === 'subagent') {
    throw new SettingsRouteError(
      403,
      'subagent-refused',
      'The Superagent settings route refuses a subagent source; only the authenticated owner peer may read or change settings.',
    )
  }
  if (kind !== 'owner') {
    throw new SettingsRouteError(
      403,
      'owner-required',
      'The Superagent settings route requires the authenticated owner peer; '
        + `principal kind ${typeof kind === 'string' ? JSON.stringify(kind) : String(kind)} is refused.`,
    )
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertNoUnknownFields(
  record: Record<string, unknown>,
  allowed: readonly string[],
  action: string,
): void {
  const unknown = Object.keys(record).filter(key => !allowed.includes(key)).sort()
  if (unknown.length === 0) return
  throw new SettingsRouteError(
    400,
    'unknown-field',
    `Unknown field${unknown.length === 1 ? '' : 's'} for ${action}: ${unknown.join(', ')}. `
      + `Accepted fields are ${allowed.join(', ')}.`,
  )
}

async function readRequestBodyText(request: Request): Promise<string> {
  const declared = request.headers.get('content-length')
  if (declared !== null) {
    const length = Number(declared)
    if (Number.isFinite(length) && length > SETTINGS_MAX_BODY_BYTES) {
      throw new SettingsRouteError(
        413,
        'payload-too-large',
        `The settings request body is larger than ${SETTINGS_MAX_BODY_BYTES} bytes.`,
      )
    }
  }
  let buffer: ArrayBuffer
  try {
    buffer = await request.arrayBuffer()
  } catch (error) {
    throw new SettingsRouteError(
      400,
      'invalid-request',
      `The settings request body could not be read: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (buffer.byteLength > SETTINGS_MAX_BODY_BYTES) {
    throw new SettingsRouteError(
      413,
      'payload-too-large',
      `The settings request body is larger than ${SETTINGS_MAX_BODY_BYTES} bytes.`,
    )
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    throw new SettingsRouteError(400, 'invalid-request', 'The settings request body is not valid UTF-8.')
  }
}

async function handleRead(
  operations: PluginSettingsOperations,
  deployment: SettingsDeploymentSnapshot,
): Promise<Response> {
  // The quiet-hours read and the binding status read run independently and
  // neither writes.  The deployment snapshot is a fresh deep copy, so a
  // consumer can never mutate the effective Config through a response.
  const [quietHours, feishuBinding] = await Promise.all([
    operations.quietHours.read(),
    operations.feishuBinding.status(),
  ])
  return jsonResponse(200, {
    quietHours,
    feishuBinding,
    deployment: cloneDeployment(deployment),
  } satisfies SettingsReadResponse)
}

async function handleWrite(
  operations: PluginSettingsOperations,
  request: Request,
): Promise<Response> {
  const contentType = request.headers.get('content-type')
  const essence = contentType?.split(';', 1)[0]?.trim().toLowerCase()
  if (essence !== 'application/json') {
    throw new SettingsRouteError(
      415,
      'unsupported-media-type',
      'POST requests to the Superagent settings route require content-type: application/json.',
    )
  }
  const text = await readRequestBodyText(request)
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    throw new SettingsRouteError(400, 'invalid-request', 'The settings request body is not valid JSON.')
  }
  if (!isRecord(parsed)) {
    throw new SettingsRouteError(
      400,
      'invalid-request',
      'The settings request body must be a JSON object with an action.',
    )
  }
  const action = parsed.action
  if (action === undefined) {
    throw new SettingsRouteError(
      400,
      'invalid-request',
      `The settings request requires an action: ${SETTINGS_POST_ACTIONS.join(', ')}.`,
    )
  }
  if (typeof action !== 'string') {
    throw new SettingsRouteError(400, 'invalid-request', 'The settings action must be a string.')
  }

  if (action === SETTINGS_ACTION_QUIET_HOURS_SET) {
    assertNoUnknownFields(parsed, ['action', 'enabled', 'start', 'end'], action)
    // `operations.quietHours.save` validates before writing: a non-boolean
    // enabled, a malformed or missing HH:MM time and start === end all throw
    // the existing QuietHoursSettingsError and leave the file untouched.
    const result = await operations.quietHours.save({
      enabled: parsed.enabled as boolean,
      start: parsed.start as string,
      end: parsed.end as string,
    })
    return jsonResponse(200, result satisfies PluginQuietHoursSaveResult)
  }

  if (action === SETTINGS_ACTION_BIND) {
    assertNoUnknownFields(parsed, ['action', 'chatId'], action)
    if (typeof parsed.chatId !== 'string' || parsed.chatId.trim() === '') {
      throw new SettingsRouteError(
        400,
        'invalid-request',
        'controller-feishu-binding-bind requires a non-empty string chatId.',
      )
    }
    const result = await operations.feishuBinding.bind({ chatId: parsed.chatId })
    return jsonResponse(200, result satisfies ControllerFeishuBindingBindResult)
  }

  if (action === SETTINGS_ACTION_UNBIND) {
    assertNoUnknownFields(parsed, ['action'], action)
    const result = await operations.feishuBinding.unbind()
    return jsonResponse(200, result satisfies ControllerFeishuBindingUnbindResult)
  }

  throw new SettingsRouteError(
    400,
    'unknown-action',
    `Unknown settings action ${JSON.stringify(action)}; accepted actions are `
      + `${SETTINGS_POST_ACTIONS.join(', ')}.`,
  )
}

/**
 * Map any failure to the stable `{ error: { code, message } }` envelope.
 * Unknown failures are reported as `internal-error` without throwing.
 */
function routeErrorResponse(error: unknown): Response {
  if (error instanceof SettingsRouteError) {
    return errorResponse(error.status, error.code, error.message, error.headers)
  }
  if (error instanceof QuietHoursSettingsError) {
    return errorResponse(400, error.code, error.message)
  }
  if (error instanceof ControllerFeishuBindingError) {
    return errorResponse(bindingErrorStatus(error.code), error.code, error.message)
  }
  return errorResponse(
    500,
    'internal-error',
    error instanceof Error ? error.message : String(error),
  )
}

function bindingErrorStatus(code: ControllerFeishuBindingError['code']): number {
  switch (code) {
    case 'invalid-request':
    case 'candidate-not-found':
      return 400
    case 'not-main-session':
    case 'not-human-source':
      return 403
    case 'profile-unconfigured':
    case 'no-current-controller':
      return 409
    case 'discovery-failed':
      return 502
    case 'invalid-state':
    default:
      return 500
  }
}

/**
 * Answer one Fetch-style settings request.  This is the single implementation
 * of the route: the WebServer handler adapts node:http to it and the unit
 * tests call it directly.  It takes no Host context, Agent or Session lookup.
 * @param operations - session-free plugin settings operations.
 * @param deployment - read-only snapshot of the current effective plugin Config.
 * @param request - GET or POST request for the exact settings path.
 * @param peer - the admitted peer; only `principal.kind === 'owner'` is allowed.
 * @returns the JSON success body or the stable typed error envelope.
 */
export async function handleSettingsRequest(
  operations: PluginSettingsOperations,
  deployment: SettingsDeploymentSnapshot,
  request: Request,
  peer?: unknown,
): Promise<Response> {
  try {
    authorizeOwnerPeer(peer)
    let url: URL
    try {
      url = new URL(request.url)
    } catch {
      throw new SettingsRouteError(400, 'invalid-request', 'The settings request URL is invalid.')
    }
    if (url.pathname !== SUPERAGENT_SETTINGS_PATH) {
      throw new SettingsRouteError(404, 'not-found', 'Unknown Superagent settings route.')
    }
    const queryFields = [...new Set(url.searchParams.keys())]
    if (queryFields.length > 0) {
      throw new SettingsRouteError(
        400,
        'unknown-field',
        `The settings route accepts no query fields; got ${queryFields.join(', ')}. `
          + 'Settings reads and writes never take a sessionId or any other field.',
      )
    }
    const method = request.method.toUpperCase()
    if (method === 'GET') return await handleRead(operations, deployment)
    if (method === 'POST') return await handleWrite(operations, request)
    throw new SettingsRouteError(
      405,
      'method-not-allowed',
      `Method ${method} is not allowed on the Superagent settings route; use GET to read settings `
        + `or POST with one of ${SETTINGS_POST_ACTIONS.join(', ')}.`,
      { allow: 'GET, POST' },
    )
  } catch (error) {
    return routeErrorResponse(error)
  }
}

/** Minimal WebServer face used here; the installed package remains the authority. */
interface SettingsWebServer {
  register(route: {
    readonly kind: 'exact'
    readonly path: string
    readonly auth: 'required'
    readonly handler: (
      request: IncomingMessage,
      response: ServerResponse,
      peer?: unknown,
    ) => void | Promise<void>
  }): () => void
}

/** Options of `registerSettingsRoute`. */
export interface RegisterSettingsRouteOptions {
  /** Host-side plugin settings operations (quiet hours + owner Feishu binding). */
  operations: PluginSettingsOperations
  /** The validated effective Config of this plugin fiber. */
  config: Config
}

function readBoundedNodeBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(request.headers['content-length'])
    if (Number.isFinite(declared) && declared > SETTINGS_MAX_BODY_BYTES) {
      request.resume()
      reject(new SettingsRouteError(
        413,
        'payload-too-large',
        `The settings request body is larger than ${SETTINGS_MAX_BODY_BYTES} bytes.`,
      ))
      return
    }
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const onData = (chunk: Buffer | string): void => {
      if (settled) return
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      total += buffer.length
      if (total > SETTINGS_MAX_BODY_BYTES) {
        settled = true
        chunks.length = 0
        request.resume()
        reject(new SettingsRouteError(
          413,
          'payload-too-large',
          `The settings request body is larger than ${SETTINGS_MAX_BODY_BYTES} bytes.`,
        ))
        return
      }
      chunks.push(buffer)
    }
    const onEnd = (): void => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks))
    }
    const onError = (error: Error): void => {
      if (settled) return
      settled = true
      reject(new SettingsRouteError(
        400,
        'invalid-request',
        `The settings request body could not be read: ${error.message}`,
      ))
    }
    request.on('data', onData)
    request.on('end', onEnd)
    request.on('error', onError)
    request.on('aborted', () => onError(new Error('the client aborted the request')))
  })
}

async function nodeRequestToFetch(request: IncomingMessage): Promise<Request> {
  const method = (request.method ?? 'GET').toUpperCase()
  const url = new URL(request.url ?? '/', 'http://settings.invalid')
  const headers = new Headers()
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item)
    } else {
      headers.set(name, value)
    }
  }
  let body: Uint8Array | undefined
  if (method !== 'GET' && method !== 'HEAD') {
    body = await readBoundedNodeBody(request)
  }
  return new Request(url, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
  })
}

async function writeNodeResponse(
  response: ServerResponse,
  result: Response,
  headOnly: boolean,
): Promise<void> {
  const headers: Record<string, string> = {}
  result.headers.forEach((value, name) => {
    headers[name] = value
  })
  response.writeHead(result.status, headers)
  if (headOnly || result.body === null) {
    response.end()
    return
  }
  response.end(Buffer.from(await result.arrayBuffer()))
}

/**
 * Adapt the WebServer's node:http handler signature to the single Fetch-style
 * implementation.  Errors before the core handler (for example an oversized
 * streamed body) still produce the same JSON error envelope.
 * @param operations - session-free plugin settings operations.
 * @param deployment - read-only effective Config snapshot.
 * @param request - incoming node request.
 * @param response - outgoing node response.
 * @param peer - the admitted peer passed by WebServer.
 */
export async function handleSettingsNodeRequest(
  operations: PluginSettingsOperations,
  deployment: SettingsDeploymentSnapshot,
  request: IncomingMessage,
  response: ServerResponse,
  peer?: unknown,
): Promise<void> {
  let result: Response
  try {
    const fetchRequest = await nodeRequestToFetch(request)
    result = await handleSettingsRequest(operations, deployment, fetchRequest, peer)
  } catch (error) {
    result = routeErrorResponse(error)
  }
  await writeNodeResponse(response, result, (request.method ?? 'GET').toUpperCase() === 'HEAD')
}

/**
 * Register the owner settings route when the optional WebServer is present.
 *
 * A Host without WebServer never runs the injection callback: the plugin
 * loads normally and its commands and existing read route are untouched.  The
 * registration keeps the default `required` admission and removes itself with
 * the owning scope's effect cleanup.
 * @param ctx - Host plugin context.
 * @param options - session-free operations and the current effective Config.
 */
export function registerSettingsRoute(ctx: Context, options: RegisterSettingsRouteOptions): void {
  if (typeof ctx.inject !== 'function') return
  const deployment = createSettingsDeploymentSnapshot(options.config)
  ctx.inject(['webServer'], (scope) => {
    const webServer = (scope as unknown as { webServer?: SettingsWebServer }).webServer
    if (webServer === undefined) return
    const route = {
      kind: 'exact' as const,
      path: SUPERAGENT_SETTINGS_PATH,
      auth: 'required' as const,
      handler: (
        request: IncomingMessage,
        response: ServerResponse,
        peer?: unknown,
      ): Promise<void> => handleSettingsNodeRequest(options.operations, deployment, request, response, peer),
    }
    if (typeof scope.effect === 'function') {
      scope.effect(() => webServer.register(route), 'superagent-workbench: owner settings route')
    } else {
      webServer.register(route)
    }
  })
}
