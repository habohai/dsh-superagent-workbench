/**
 * Superagent Settings page (superagent-settings/03).
 *
 * This page is the owner-facing client for the plugin-level settings route
 * `GET/POST /superagent-workbench/api/settings` added by
 * superagent-settings/02.  It is deliberately independent of every Session:
 * the component takes no `sessionId`, imports no command bridge and never
 * calls `remote.commands`.  It reads and writes only through a same-origin
 * `fetch` against the exact settings route, so it works before any Session
 * exists and never writes command records into a conversation timeline.
 *
 * Three groups live in one page:
 * 1. **Feishu channel** — the current binding, the dedicated bot's verified
 *    p2p candidates, bind / rebind / unbind, and a reload of the Host state.
 *    Binding stays targeted at the current Portfolio Controller: when the
 *    status reports `controllerAvailable: false`, bind / rebind is disabled
 *    and the reason is shown; unbind remains available.  The unbind button
 *    depends only on the persisted `feishuBinding.state === 'bound'`; it stays
 *    offered even when the saved profile is unusable or mismatched and the
 *    Host reports `bound: false`, so that saved state can still be cleared.
 *    A missing candidate
 *    list or a lark-cli discovery error is shown as such, never as success.
 * 2. **Quiet hours** — `enabled` / `start` / `end` only, with the same HH:MM
 *    validation, cross-midnight hint, `start !== end` rule and `digestAt`
 *    following `end` as the existing quiet-hours semantics.  A successful
 *    save applies the canonical values the Host returned.
 * 3. **Deployment parameters** — a strictly read-only rendering of the
 *    effective profile Config snapshot (`worker`, `git`, `run`, `rtk`,
 *    `notify`, `verify`), grouped by runtime / notifications / verification.
 *    It states that the values come from profile Config and need
 *    `cordis.patch` to change, renders no editable control, and shows no
 *    Workspace-level setting.
 *
 * Loading, an unavailable route and a real route error are each readable and
 * localised through the `settings.*` dictionary keys.  Styles use only the
 * host theme tokens already used by the workbench panel.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { fallbackTranslator } from './messages.js'
import type { Translator } from './types.js'

/** Exact same-origin settings route; no query field is ever appended. */
export const SETTINGS_ROUTE_PATH = '/superagent-workbench/api/settings'

/** Minimal response face used here; a browser `Response` satisfies it. */
export interface SettingsFetchResponse {
  readonly ok: boolean
  readonly status: number
  text(): Promise<string>
}

/** Same-origin fetch face used by the page (injectable for tests). */
export type SettingsFetch = (input: string, init?: RequestInit) => Promise<SettingsFetchResponse>

/** Props of {@link SettingsPage}. */
export interface SettingsPageProps {
  /** Locale-bound translator for this plugin's `settings.*` keys. */
  t?: Translator
  /**
   * Same-origin fetch implementation.  Defaults to the page's global `fetch`
   * called with the root-relative settings path, which is same-origin on Web
   * and on the DSH Desktop `dsh-app://app` page.
   */
  fetch?: SettingsFetch
}

interface QuietHoursSettings {
  enabled: boolean
  start: string
  end: string
}

interface QuietHoursView {
  settings: QuietHoursSettings
  digestAt: string
  stored: boolean
  message: string
}

interface FeishuCandidate {
  chatId: string
  name?: string
}

interface FeishuBinding {
  chatId: string
  profile: string
  botOpenId?: string
  source: 'initial' | 'manual'
  boundAt: string
}

interface FeishuStatus {
  bound: boolean
  state: 'bound' | 'unbound' | 'unset'
  binding?: FeishuBinding
  unboundReason?: string
  profile?: string
  botOpenId?: string
  candidates: FeishuCandidate[]
  candidatesError?: { code: string; message: string }
  controllerAvailable: boolean
  controllerSessionId?: string
  message: string
}

interface SettingsReadData {
  quietHours: QuietHoursView
  feishuBinding: FeishuStatus
  deployment: Record<string, unknown>
}

type ReadFailure =
  | { kind: 'unavailable'; detail?: string }
  | { kind: 'error'; message?: string; status?: number }

type ReadOutcome =
  | { kind: 'ok'; data: SettingsReadData }
  | ReadFailure

/** One failed settings request with its readable message or HTTP status. */
class SettingsRequestError extends Error {
  readonly status: number | undefined
  readonly invalid: boolean
  readonly hostMessage: boolean

  constructor(
    message: string,
    options: { status?: number; invalid?: boolean; hostMessage?: boolean } = {},
  ) {
    super(message)
    this.name = 'SettingsRequestError'
    this.status = options.status
    this.invalid = options.invalid === true
    this.hostMessage = options.hostMessage === true
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return { ok: false }
  }
}

function readErrorEnvelope(value: unknown): { code?: string; message: string } | undefined {
  if (!isRecord(value)) return undefined
  const error = value.error
  if (!isRecord(error) || typeof error.message !== 'string') return undefined
  return {
    message: error.message,
    ...(typeof error.code === 'string' ? { code: error.code } : {}),
  }
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function resolveSettingsFetch(override: SettingsFetch | undefined): SettingsFetch | undefined {
  if (override !== undefined) return override
  const candidate = (globalThis as { fetch?: unknown }).fetch
  if (typeof candidate !== 'function') return undefined
  return (input, init) => (candidate as typeof fetch)(input, init) as Promise<SettingsFetchResponse>
}

function readQuietHoursSettings(value: unknown): QuietHoursSettings | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.enabled !== 'boolean') return undefined
  if (typeof value.start !== 'string' || typeof value.end !== 'string') return undefined
  return { enabled: value.enabled, start: value.start, end: value.end }
}

function readQuietHoursView(value: unknown): QuietHoursView | undefined {
  if (!isRecord(value)) return undefined
  const settings = readQuietHoursSettings(value.settings)
  if (settings === undefined) return undefined
  if (typeof value.digestAt !== 'string' || typeof value.stored !== 'boolean') return undefined
  if (typeof value.message !== 'string') return undefined
  return { settings, digestAt: value.digestAt, stored: value.stored, message: value.message }
}

function readFeishuCandidate(value: unknown): FeishuCandidate | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.chatId !== 'string' || value.chatId === '') return undefined
  if (value.name !== undefined && typeof value.name !== 'string') return undefined
  return {
    chatId: value.chatId,
    ...(typeof value.name === 'string' ? { name: value.name } : {}),
  }
}

function readFeishuBinding(value: unknown): FeishuBinding | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.chatId !== 'string' || value.chatId === '') return undefined
  if (typeof value.profile !== 'string' || value.profile === '') return undefined
  if (value.botOpenId !== undefined && typeof value.botOpenId !== 'string') return undefined
  if (value.source !== 'initial' && value.source !== 'manual') return undefined
  if (typeof value.boundAt !== 'string' || value.boundAt === '') return undefined
  return {
    chatId: value.chatId,
    profile: value.profile,
    ...(typeof value.botOpenId === 'string' ? { botOpenId: value.botOpenId } : {}),
    source: value.source,
    boundAt: value.boundAt,
  }
}

function readFeishuStatus(value: unknown): FeishuStatus | undefined {
  if (!isRecord(value)) return undefined
  if (value.action !== 'controller-feishu-binding-status') return undefined
  if (typeof value.bound !== 'boolean') return undefined
  if (value.state !== 'bound' && value.state !== 'unbound' && value.state !== 'unset') return undefined
  const binding = value.binding === undefined ? undefined : readFeishuBinding(value.binding)
  if (value.binding !== undefined && binding === undefined) return undefined
  if (value.bound && binding === undefined) return undefined
  if (value.unboundReason !== undefined && typeof value.unboundReason !== 'string') return undefined
  if (value.profile !== undefined && typeof value.profile !== 'string') return undefined
  if (value.botOpenId !== undefined && typeof value.botOpenId !== 'string') return undefined
  if (!Array.isArray(value.candidates)) return undefined
  const candidates: FeishuCandidate[] = []
  for (const item of value.candidates) {
    const candidate = readFeishuCandidate(item)
    if (candidate === undefined) return undefined
    candidates.push(candidate)
  }
  let candidatesError: { code: string; message: string } | undefined
  if (value.candidatesError !== undefined) {
    if (!isRecord(value.candidatesError)) return undefined
    if (typeof value.candidatesError.code !== 'string') return undefined
    if (typeof value.candidatesError.message !== 'string' || value.candidatesError.message === '') return undefined
    candidatesError = { code: value.candidatesError.code, message: value.candidatesError.message }
  }
  if (typeof value.controllerAvailable !== 'boolean') return undefined
  if (value.controllerSessionId !== undefined && typeof value.controllerSessionId !== 'string') return undefined
  if (typeof value.message !== 'string') return undefined
  return {
    bound: value.bound,
    state: value.state,
    ...(binding === undefined ? {} : { binding }),
    ...(typeof value.unboundReason === 'string' ? { unboundReason: value.unboundReason } : {}),
    ...(typeof value.profile === 'string' ? { profile: value.profile } : {}),
    ...(typeof value.botOpenId === 'string' ? { botOpenId: value.botOpenId } : {}),
    candidates,
    ...(candidatesError === undefined ? {} : { candidatesError }),
    controllerAvailable: value.controllerAvailable,
    ...(typeof value.controllerSessionId === 'string' ? { controllerSessionId: value.controllerSessionId } : {}),
    message: value.message,
  }
}

function readDeployment(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined
  for (const key of ['worker', 'git', 'run', 'rtk', 'notify', 'verify']) {
    if (!isRecord(value[key])) return undefined
  }
  return value
}

function readSettingsData(value: unknown): SettingsReadData | undefined {
  if (!isRecord(value)) return undefined
  const quietHours = readQuietHoursView(value.quietHours)
  if (quietHours === undefined) return undefined
  const feishuBinding = readFeishuStatus(value.feishuBinding)
  if (feishuBinding === undefined) return undefined
  const deployment = readDeployment(value.deployment)
  if (deployment === undefined) return undefined
  return { quietHours, feishuBinding, deployment }
}

function unavailableStatus(status: number): boolean {
  return status === 404 || status === 405 || status === 503
}

async function readSettings(
  fetchImpl: SettingsFetch | undefined,
): Promise<ReadOutcome> {
  if (fetchImpl === undefined) {
    return { kind: 'unavailable', detail: 'fetch is unavailable in this page' }
  }
  let response: SettingsFetchResponse
  try {
    response = await fetchImpl(SETTINGS_ROUTE_PATH, {
      method: 'GET',
      headers: { accept: 'application/json' },
    })
  } catch (error) {
    return { kind: 'unavailable', detail: errorDetail(error) }
  }
  let text: string
  try {
    text = await response.text()
  } catch (error) {
    return { kind: 'unavailable', detail: errorDetail(error) }
  }
  const parsed = parseJson(text)
  if (!response.ok) {
    if (parsed.ok) {
      const envelope = readErrorEnvelope(parsed.value)
      if (envelope !== undefined) return { kind: 'error', message: envelope.message, status: response.status }
    }
    if (unavailableStatus(response.status)) return { kind: 'unavailable' }
    return { kind: 'error', status: response.status }
  }
  if (!parsed.ok) return { kind: 'unavailable', detail: 'the settings route did not return JSON' }
  const envelope = readErrorEnvelope(parsed.value)
  if (envelope !== undefined) return { kind: 'error', message: envelope.message, status: response.status }
  const data = readSettingsData(parsed.value)
  if (data === undefined) return { kind: 'unavailable', detail: 'the settings route returned an unexpected response' }
  return { kind: 'ok', data }
}

async function postSettings(
  fetchImpl: SettingsFetch | undefined,
  body: Record<string, unknown>,
): Promise<unknown> {
  if (fetchImpl === undefined) throw new SettingsRequestError('fetch is unavailable in this page')
  let response: SettingsFetchResponse
  try {
    response = await fetchImpl(SETTINGS_ROUTE_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    })
  } catch (error) {
    throw new SettingsRequestError(errorDetail(error))
  }
  let text: string
  try {
    text = await response.text()
  } catch (error) {
    throw new SettingsRequestError(errorDetail(error))
  }
  const parsed = parseJson(text)
  if (!response.ok) {
    if (parsed.ok) {
      const envelope = readErrorEnvelope(parsed.value)
      if (envelope !== undefined) {
        throw new SettingsRequestError(envelope.message, {
          status: response.status,
          hostMessage: true,
        })
      }
    }
    throw new SettingsRequestError('', { status: response.status })
  }
  if (!parsed.ok) throw new SettingsRequestError('', { invalid: true })
  const envelope = readErrorEnvelope(parsed.value)
  if (envelope !== undefined) {
    throw new SettingsRequestError(envelope.message, { status: response.status, hostMessage: true })
  }
  return parsed.value
}

function readQuietSaveResult(
  value: unknown,
): { settings: QuietHoursSettings; digestAt: string } | undefined {
  if (!isRecord(value) || value.action !== 'quiet-hours-set') return undefined
  const settings = readQuietHoursSettings(value.settings)
  if (settings === undefined) return undefined
  if (typeof value.digestAt !== 'string') return undefined
  return { settings, digestAt: value.digestAt }
}

function readBindResult(value: unknown): { binding: FeishuBinding } | undefined {
  if (!isRecord(value) || value.action !== 'controller-feishu-binding-bind') return undefined
  if (value.bound !== true || value.state !== 'bound') return undefined
  const binding = readFeishuBinding(value.binding)
  if (binding === undefined) return undefined
  if (!Array.isArray(value.candidates)) return undefined
  if (!value.candidates.every(item => readFeishuCandidate(item) !== undefined)) return undefined
  if (typeof value.botOpenId !== 'string' || value.botOpenId === '') return undefined
  if (typeof value.message !== 'string') return undefined
  return { binding }
}

function readUnbindResult(value: unknown): { unboundAt: string } | undefined {
  if (!isRecord(value) || value.action !== 'controller-feishu-binding-unbind') return undefined
  if (value.bound !== false || value.state !== 'unbound') return undefined
  if (typeof value.unboundAt !== 'string' || value.unboundAt === '') return undefined
  if (typeof value.message !== 'string') return undefined
  return { unboundAt: value.unboundAt }
}

/**
 * Canonical `HH:MM` for a valid 24-hour clock string, else undefined.  A
 * one-digit hour is accepted (`8:00`) and padded, matching the existing
 * quiet-hours validator.
 */
function quietHoursClock(value: string): string | undefined {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/u.exec(value.trim())
  if (match === null) return undefined
  return `${String(match[1]).padStart(2, '0')}:${match[2]}`
}

function writeErrorText(error: unknown, t: Translator): string {
  if (error instanceof SettingsRequestError) {
    if (error.invalid) return t('settings.invalidResponse')
    if (error.hostMessage) return error.message
    if (error.status !== undefined) return t('settings.httpError', { status: error.status })
    return error.message
  }
  return errorDetail(error)
}

function failureDetail(failure: ReadFailure, t: Translator): string {
  if (failure.kind === 'error') {
    if (failure.message !== undefined && failure.message !== '') return failure.message
    if (failure.status !== undefined) return t('settings.httpError', { status: failure.status })
    return t('settings.invalidResponse')
  }
  return failure.detail ?? t('settings.unavailable')
}

function loadErrorText(failure: ReadFailure, t: Translator): string {
  if (failure.kind === 'error') {
    return t('settings.loadError', { message: failureDetail(failure, t) })
  }
  return t('settings.unavailable')
}

function refreshErrorText(failure: ReadFailure, t: Translator): string {
  if (failure.kind === 'error') {
    return t('settings.refreshError', { message: failureDetail(failure, t) })
  }
  return t('settings.refreshUnavailable')
}

/** Usable candidates: a discovery failure never exposes a stale list as bindable. */
function usableCandidates(status: FeishuStatus): FeishuCandidate[] {
  return status.candidatesError === undefined ? status.candidates : []
}

interface DeploymentRow {
  path: string
  value: string
}

function flattenDeployment(
  value: unknown,
  path: string,
  rows: DeploymentRow[],
  t: Translator,
): void {
  if (Array.isArray(value)) {
    rows.push({ path, value: JSON.stringify(value) })
    return
  }
  if (isRecord(value)) {
    const entries = Object.entries(value)
    if (entries.length === 0) {
      rows.push({ path, value: '{}' })
      return
    }
    for (const [key, child] of entries) flattenDeployment(child, `${path}.${key}`, rows, t)
    return
  }
  if (typeof value === 'string') {
    rows.push({ path, value: value === '' ? t('settings.deployment.emptyString') : value })
    return
  }
  rows.push({ path, value: String(value) })
}

interface DeploymentGroup {
  id: 'runtime' | 'notification' | 'verification'
  titleKey: string
  rows: DeploymentRow[]
}

function deploymentGroups(deployment: Record<string, unknown>, t: Translator): DeploymentGroup[] {
  const runtime: DeploymentRow[] = []
  const notification: DeploymentRow[] = []
  const verification: DeploymentRow[] = []
  for (const [key, value] of Object.entries(deployment)) {
    const rows = key === 'notify' ? notification : key === 'verify' ? verification : runtime
    flattenDeployment(value, key, rows, t)
  }
  return [
    { id: 'runtime', titleKey: 'settings.deployment.group.runtime', rows: runtime },
    { id: 'notification', titleKey: 'settings.deployment.group.notification', rows: notification },
    { id: 'verification', titleKey: 'settings.deployment.group.verification', rows: verification },
  ]
}

const labelPrimary = 'var(--dsw-alias-label-primary)'
const labelSecondary = 'var(--dsw-alias-label-secondary)'
const danger = 'var(--dsw-alias-label-danger)'
const cardStyle = {
  padding: 12,
  background: 'var(--dsw-alias-bg-layer-2)',
  border: '1px solid var(--dsw-alias-border-l2)',
  borderRadius: 6,
} as const
const sectionTitleStyle = { fontWeight: 600, fontSize: 14, marginBottom: 4 } as const
const hintStyle = { color: labelSecondary, fontSize: 12, marginBottom: 8 } as const
const inputStyle = {
  width: '100%',
  boxSizing: 'border-box' as const,
  padding: '5px 7px',
  color: labelPrimary,
  background: 'var(--dsw-alias-bg-layer-2)',
  border: '1px solid var(--dsw-alias-border-l2)',
  borderRadius: 4,
} as const
const secondaryButton = {
  padding: '4px 8px',
  color: labelPrimary,
  background: 'var(--dsw-alias-bg-layer-3)',
  border: '1px solid var(--dsw-alias-border-l2)',
  borderRadius: 4,
} as const
const quietButton = {
  padding: '4px 8px',
  color: labelSecondary,
  background: 'transparent',
  border: '1px solid var(--dsw-alias-border-l2)',
  borderRadius: 4,
} as const
const badgeStyle = {
  padding: '1px 5px',
  borderRadius: 3,
  fontSize: 11,
  color: labelSecondary,
  background: 'var(--dsw-alias-bg-layer-3)',
  border: '1px solid var(--dsw-alias-border-l2)',
} as const
const errorTextStyle = {
  color: danger,
  fontSize: 12,
  marginTop: 6,
  overflowWrap: 'anywhere' as const,
}
const noticeTextStyle = {
  color: labelSecondary,
  fontSize: 12,
  marginTop: 6,
  overflowWrap: 'anywhere' as const,
}

/**
 * The Superagent Settings page.  It loads `GET /superagent-workbench/api/settings`
 * on mount and renders the Feishu channel, quiet-hours and read-only
 * deployment groups.  No Session, controller identity or model tool is needed:
 * only same-origin HTTP(S) fetch to the owner settings route is used.
 * @param props - translator and optional same-origin fetch implementation.
 * @returns the settings page.
 */
export function SettingsPage({ t = fallbackTranslator, fetch: fetchOverride }: SettingsPageProps): ReactNode {
  const [data, setData] = useState<SettingsReadData | undefined>()
  const [loadFailure, setLoadFailure] = useState<ReadFailure | undefined>()
  const [refreshFailure, setRefreshFailure] = useState<ReadFailure | undefined>()
  const [quietForm, setQuietForm] = useState<QuietHoursSettings | undefined>()
  const [quietSaving, setQuietSaving] = useState(false)
  const [quietError, setQuietError] = useState<string | undefined>()
  const [quietNotice, setQuietNotice] = useState<string | undefined>()
  const [selectedChatId, setSelectedChatId] = useState<string | undefined>()
  const [feishuBusy, setFeishuBusy] = useState<'bind' | 'unbind' | 'reload' | undefined>()
  const [feishuWriteError, setFeishuWriteError] = useState<string | undefined>()
  const [feishuNotice, setFeishuNotice] = useState<string | undefined>()
  const aliveRef = useRef(true)
  const loadSeqRef = useRef(0)
  const quietBusyRef = useRef(false)
  const feishuBusyRef = useRef(false)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const fetchImpl = resolveSettingsFetch(fetchOverride)
  const fetchRef = useRef<SettingsFetch | undefined>(fetchImpl)
  fetchRef.current = fetchImpl

  const applySelection = useCallback((status: FeishuStatus): void => {
    const candidates = usableCandidates(status)
    setSelectedChatId((current) => {
      if (current !== undefined && candidates.some(candidate => candidate.chatId === current)) {
        return current
      }
      const boundChatId = status.bound ? status.binding?.chatId : undefined
      if (boundChatId !== undefined && candidates.some(candidate => candidate.chatId === boundChatId)) {
        return boundChatId
      }
      return candidates[0]?.chatId
    })
  }, [])

  const loadInitial = useCallback(async (): Promise<void> => {
    const seq = ++loadSeqRef.current
    setLoadFailure(undefined)
    setRefreshFailure(undefined)
    setQuietError(undefined)
    setQuietNotice(undefined)
    setFeishuWriteError(undefined)
    setFeishuNotice(undefined)
    const outcome = await readSettings(fetchRef.current)
    if (!aliveRef.current || seq !== loadSeqRef.current) return
    if (outcome.kind === 'ok') {
      setData(outcome.data)
      setQuietForm({ ...outcome.data.quietHours.settings })
      applySelection(outcome.data.feishuBinding)
      return
    }
    setData(undefined)
    setLoadFailure(outcome)
  }, [applySelection])

  useEffect(() => {
    void loadInitial()
    return () => {
      loadSeqRef.current += 1
    }
  }, [loadInitial])

  /** Re-read the whole settings snapshot; keep the last facts when it fails. */
  const refresh = async (syncQuietForm: boolean): Promise<void> => {
    const outcome = await readSettings(fetchRef.current)
    if (!aliveRef.current) return
    if (outcome.kind === 'ok') {
      setData(outcome.data)
      if (syncQuietForm) setQuietForm({ ...outcome.data.quietHours.settings })
      applySelection(outcome.data.feishuBinding)
      setRefreshFailure(undefined)
      return
    }
    setRefreshFailure(outcome)
  }

  const saveQuietHours = async (): Promise<void> => {
    if (quietBusyRef.current || quietForm === undefined) return
    const start = quietHoursClock(quietForm.start)
    const end = quietHoursClock(quietForm.end)
    if (start === undefined) {
      setQuietNotice(undefined)
      setQuietError(t('settings.quietHours.error.startFormat'))
      return
    }
    if (end === undefined) {
      setQuietNotice(undefined)
      setQuietError(t('settings.quietHours.error.endFormat'))
      return
    }
    if (start === end) {
      setQuietNotice(undefined)
      setQuietError(t('settings.quietHours.error.same'))
      return
    }
    quietBusyRef.current = true
    setQuietSaving(true)
    setQuietError(undefined)
    setQuietNotice(undefined)
    try {
      const value = await postSettings(fetchRef.current, {
        action: 'quiet-hours-set',
        enabled: quietForm.enabled,
        start,
        end,
      })
      const result = readQuietSaveResult(value)
      if (result === undefined) throw new SettingsRequestError('', { invalid: true })
      if (!aliveRef.current) return
      setQuietForm({ ...result.settings })
      setData(current => current === undefined
        ? current
        : {
          ...current,
          quietHours: {
            ...current.quietHours,
            settings: result.settings,
            digestAt: result.digestAt,
            stored: true,
          },
        })
      setQuietNotice(t('settings.quietHours.saved'))
    } catch (error) {
      if (aliveRef.current) {
        setQuietNotice(undefined)
        setQuietError(t('settings.quietHours.saveError', { message: writeErrorText(error, t) }))
      }
    } finally {
      quietBusyRef.current = false
      if (aliveRef.current) setQuietSaving(false)
    }
  }

  const bind = async (): Promise<void> => {
    if (feishuBusyRef.current || data === undefined) return
    const status = data.feishuBinding
    if (!status.controllerAvailable) return
    const candidates = usableCandidates(status)
    if (selectedChatId === undefined || !candidates.some(candidate => candidate.chatId === selectedChatId)) return
    const chatId = selectedChatId
    const rebinding = status.bound === true
    feishuBusyRef.current = true
    setFeishuBusy('bind')
    setFeishuWriteError(undefined)
    setFeishuNotice(undefined)
    try {
      const value = await postSettings(fetchRef.current, {
        action: 'controller-feishu-binding-bind',
        chatId,
      })
      if (readBindResult(value) === undefined) throw new SettingsRequestError('', { invalid: true })
      if (!aliveRef.current) return
      await refresh(false)
      if (!aliveRef.current) return
      setFeishuNotice(t(rebinding ? 'settings.feishu.reboundNotice' : 'settings.feishu.boundNotice'))
    } catch (error) {
      if (aliveRef.current) {
        setFeishuNotice(undefined)
        setFeishuWriteError(t('settings.feishu.writeError', { message: writeErrorText(error, t) }))
      }
    } finally {
      feishuBusyRef.current = false
      if (aliveRef.current) setFeishuBusy(undefined)
    }
  }

  const unbind = async (): Promise<void> => {
    if (feishuBusyRef.current) return
    feishuBusyRef.current = true
    setFeishuBusy('unbind')
    setFeishuWriteError(undefined)
    setFeishuNotice(undefined)
    try {
      const value = await postSettings(fetchRef.current, {
        action: 'controller-feishu-binding-unbind',
      })
      if (readUnbindResult(value) === undefined) throw new SettingsRequestError('', { invalid: true })
      if (!aliveRef.current) return
      await refresh(false)
      if (!aliveRef.current) return
      setFeishuNotice(t('settings.feishu.unboundNotice'))
    } catch (error) {
      if (aliveRef.current) {
        setFeishuNotice(undefined)
        setFeishuWriteError(t('settings.feishu.writeError', { message: writeErrorText(error, t) }))
      }
    } finally {
      feishuBusyRef.current = false
      if (aliveRef.current) setFeishuBusy(undefined)
    }
  }

  const reload = async (): Promise<void> => {
    if (feishuBusyRef.current) return
    feishuBusyRef.current = true
    setFeishuBusy('reload')
    setFeishuWriteError(undefined)
    setFeishuNotice(undefined)
    try {
      await refresh(true)
    } finally {
      feishuBusyRef.current = false
      if (aliveRef.current) setFeishuBusy(undefined)
    }
  }

  let body: ReactNode
  if (data === undefined) {
    if (loadFailure === undefined) {
      body = (
        <div data-settings-loading role="status" style={{ color: labelSecondary, fontSize: 12 }}>
          {t('settings.loading')}
        </div>
      )
    } else if (loadFailure.kind === 'unavailable') {
      body = (
        <div role="alert" data-settings-unavailable style={{ ...cardStyle, color: labelSecondary, fontSize: 12 }}>
          <div>{loadErrorText(loadFailure, t)}</div>
          {loadFailure.detail === undefined
            ? null
            : <div data-settings-unavailable-detail style={{ marginTop: 4, overflowWrap: 'anywhere' }}>{loadFailure.detail}</div>}
          <div style={{ marginTop: 8 }}>
            <button type="button" data-settings-retry onClick={() => { void loadInitial() }} style={secondaryButton}>
              {t('settings.reload')}
            </button>
          </div>
        </div>
      )
    } else {
      body = (
        <div role="alert" data-settings-error style={{ ...cardStyle, color: danger, fontSize: 12 }}>
          <div>{loadErrorText(loadFailure, t)}</div>
          <div style={{ marginTop: 8 }}>
            <button type="button" data-settings-retry onClick={() => { void loadInitial() }} style={secondaryButton}>
              {t('settings.reload')}
            </button>
          </div>
        </div>
      )
    }
  } else {
    const status = data.feishuBinding
    const candidates = usableCandidates(status)
    const binding = status.bound ? status.binding : undefined
    const selectedCandidate = candidates.some(candidate => candidate.chatId === selectedChatId)
    const controllerAvailable = status.controllerAvailable
    const busy = feishuBusy !== undefined
    const stateHint = binding !== undefined
      ? undefined
      : status.state === 'unbound'
        ? t('settings.feishu.state.unbound')
        : status.state === 'unset'
          ? t('settings.feishu.state.unset')
          : t('settings.feishu.state.unusable')

    const startPreview = quietForm === undefined ? undefined : quietHoursClock(quietForm.start)
    const endPreview = quietForm === undefined ? undefined : quietHoursClock(quietForm.end)
    const groups = deploymentGroups(data.deployment, t)

    body = (
      <>
        {refreshFailure === undefined
          ? null
          : (
            <div role="alert" data-settings-refresh-error style={{ ...cardStyle, color: danger, fontSize: 12, overflowWrap: 'anywhere' }}>
              {refreshErrorText(refreshFailure, t)}
            </div>
          )}

        <section
          data-settings-feishu
          data-settings-feishu-state={status.state}
          data-settings-feishu-busy={feishuBusy}
          data-settings-feishu-controller-available={controllerAvailable ? 'true' : 'false'}
          style={cardStyle}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <h3 style={{ ...sectionTitleStyle, margin: 0 }}>{t('settings.feishu.title')}</h3>
            <button
              type="button"
              data-settings-feishu-reload
              disabled={busy}
              onClick={() => { void reload() }}
              style={secondaryButton}
            >
              {feishuBusy === 'reload' ? t('settings.feishu.reloading') : t('settings.feishu.reload')}
            </button>
          </div>
          <div style={hintStyle}>{t('settings.feishu.hint')}</div>
          {controllerAvailable
            ? null
            : (
              <div role="status" data-settings-feishu-no-controller style={{ color: labelSecondary, fontSize: 12, marginBottom: 8, overflowWrap: 'anywhere' }}>
                {t('settings.feishu.noController')}
              </div>
            )}
          <div data-settings-feishu-current style={{ fontSize: 12, marginBottom: 8 }}>
            <div style={{ fontWeight: 600, marginBottom: 2 }}>{t('settings.feishu.current')}</div>
            {binding === undefined
              ? (
                <div data-settings-feishu-unbound>
                  <div data-settings-feishu-unbound-label style={{ fontWeight: 600 }}>
                    {t('settings.feishu.unbound')}
                  </div>
                  {stateHint === undefined
                    ? null
                    : (
                      <div data-settings-feishu-state-hint style={{ color: labelSecondary }}>
                        {stateHint}
                      </div>
                    )}
                  {status.unboundReason === undefined
                    ? null
                    : (
                      <div data-settings-feishu-reason style={{ color: labelSecondary, overflowWrap: 'anywhere' }}>
                        {t('settings.feishu.reason', { message: status.unboundReason })}
                      </div>
                    )}
                </div>
              )
              : (
                <div data-settings-feishu-bound>
                  <div data-settings-feishu-chat-id style={{ overflowWrap: 'anywhere' }}>
                    {t('settings.feishu.boundChat', { chatId: binding.chatId })}
                  </div>
                  <div data-settings-feishu-profile style={{ color: labelSecondary, overflowWrap: 'anywhere' }}>
                    {t('settings.feishu.boundProfile', { profile: binding.profile })}
                  </div>
                  <div data-settings-feishu-bound-at style={{ color: labelSecondary }}>
                    {t('settings.feishu.boundAt', {
                      at: binding.boundAt,
                      source: t(`settings.feishu.source.${binding.source}`),
                    })}
                  </div>
                </div>
              )}
          </div>

          <div data-settings-feishu-candidates-section style={{ fontSize: 12 }}>
            <div style={{ fontWeight: 600, marginBottom: 2 }}>{t('settings.feishu.candidates')}</div>
            <div style={{ color: labelSecondary, marginBottom: 4 }}>{t('settings.feishu.candidatesHint')}</div>
            {status.candidatesError !== undefined
              ? (
                <div role="alert" data-settings-feishu-candidates-error style={{ color: danger, overflowWrap: 'anywhere' }}>
                  {t('settings.feishu.candidatesError', { message: status.candidatesError.message })}
                </div>
              )
              : candidates.length === 0
                ? (
                  <div data-settings-feishu-no-candidates style={{ color: labelSecondary }}>
                    {t('settings.feishu.noCandidates')}
                  </div>
                )
                : (
                  <div data-settings-feishu-candidates style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {candidates.map((candidate) => {
                      const current = binding?.chatId === candidate.chatId
                      return (
                        <label
                          key={candidate.chatId}
                          data-settings-feishu-candidate={candidate.chatId}
                          data-settings-feishu-candidate-current={current ? 'true' : undefined}
                          style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}
                        >
                          <input
                            type="radio"
                            name="superagent-settings-feishu-candidate"
                            value={candidate.chatId}
                            checked={selectedChatId === candidate.chatId}
                            disabled={busy || !controllerAvailable}
                            onChange={() => setSelectedChatId(candidate.chatId)}
                            aria-label={t('settings.feishu.candidateAria', { chatId: candidate.chatId })}
                          />
                          <span style={{ overflowWrap: 'anywhere' }}>
                            {candidate.name === undefined ? candidate.chatId : `${candidate.name} · ${candidate.chatId}`}
                          </span>
                          {current
                            ? (
                              <span data-settings-feishu-current-mark style={badgeStyle}>
                                {t('settings.feishu.currentMark')}
                              </span>
                            )
                            : null}
                        </label>
                      )
                    })}
                  </div>
                )}
          </div>

          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
            <button
              type="button"
              data-settings-feishu-submit
              data-settings-feishu-submit-action={status.bound ? 'rebind' : 'bind'}
              disabled={busy || !selectedCandidate || !controllerAvailable}
              onClick={() => { void bind() }}
              style={secondaryButton}
            >
              {feishuBusy === 'bind'
                ? t('settings.feishu.binding')
                : status.bound
                  ? t('settings.feishu.rebind')
                  : t('settings.feishu.bind')}
            </button>
            {status.state !== 'bound'
              ? null
              : (
                <button
                  type="button"
                  data-settings-feishu-unbind
                  disabled={busy}
                  onClick={() => { void unbind() }}
                  style={quietButton}
                >
                  {feishuBusy === 'unbind' ? t('settings.feishu.unbinding') : t('settings.feishu.unbind')}
                </button>
              )}
          </div>
          {feishuWriteError === undefined
            ? null
            : (
              <div role="alert" data-settings-feishu-write-error style={errorTextStyle}>
                {feishuWriteError}
              </div>
            )}
          {feishuNotice === undefined
            ? null
            : (
              <div role="status" data-settings-feishu-notice style={noticeTextStyle}>
                {feishuNotice}
              </div>
            )}
        </section>

        <section data-settings-quiet-hours style={cardStyle}>
          <h3 style={{ ...sectionTitleStyle, margin: 0, marginBottom: 4 }}>{t('settings.quietHours.title')}</h3>
          <div style={hintStyle}>{t('settings.quietHours.hint')}</div>
          {quietForm === undefined
            ? null
            : (
              <div data-settings-quiet-hours-form>
                <label style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 8 }}>
                  <input
                    type="checkbox"
                    data-settings-quiet-hours-enabled
                    aria-label={t('settings.quietHours.enabledAria')}
                    checked={quietForm.enabled}
                    disabled={quietSaving}
                    onChange={(event) => {
                      const enabled = event.target.checked
                      setQuietForm(current => current === undefined ? current : { ...current, enabled })
                    }}
                  />
                  <span>{t('settings.quietHours.enabled')}</span>
                </label>
                <div style={{ display: 'flex', gap: 8, alignItems: 'end', flexWrap: 'wrap', marginBottom: 6 }}>
                  <label style={{ fontSize: 12, color: labelSecondary }}>
                    <div style={{ marginBottom: 2 }}>{t('settings.quietHours.start')}</div>
                    <input
                      type="text"
                      inputMode="numeric"
                      placeholder="22:00"
                      data-settings-quiet-hours-start
                      aria-label={t('settings.quietHours.startAria')}
                      value={quietForm.start}
                      disabled={quietSaving}
                      onChange={(event) => {
                        const start = event.target.value
                        setQuietForm(current => current === undefined ? current : { ...current, start })
                      }}
                      style={{ ...inputStyle, width: 96 }}
                    />
                  </label>
                  <label style={{ fontSize: 12, color: labelSecondary }}>
                    <div style={{ marginBottom: 2 }}>{t('settings.quietHours.end')}</div>
                    <input
                      type="text"
                      inputMode="numeric"
                      placeholder="08:00"
                      data-settings-quiet-hours-end
                      aria-label={t('settings.quietHours.endAria')}
                      value={quietForm.end}
                      disabled={quietSaving}
                      onChange={(event) => {
                        const end = event.target.value
                        setQuietForm(current => current === undefined ? current : { ...current, end })
                      }}
                      style={{ ...inputStyle, width: 96 }}
                    />
                  </label>
                  <button
                    type="button"
                    data-settings-quiet-hours-save
                    disabled={quietSaving}
                    onClick={() => { void saveQuietHours() }}
                    style={secondaryButton}
                  >
                    {quietSaving ? t('settings.quietHours.saving') : t('settings.quietHours.save')}
                  </button>
                </div>
                {startPreview !== undefined && endPreview !== undefined && startPreview > endPreview
                  ? (
                    <div data-settings-quiet-hours-midnight style={{ fontSize: 12, color: labelSecondary, marginBottom: 4 }}>
                      {t('settings.quietHours.crossesMidnight', { start: startPreview, end: endPreview })}
                    </div>
                  )
                  : null}
                <div data-settings-quiet-hours-digest style={{ fontSize: 12, color: labelSecondary, marginBottom: 4 }}>
                  {t('settings.quietHours.digestAt', { time: endPreview ?? quietForm.end })}
                </div>
                <div data-settings-quiet-hours-advanced style={{ fontSize: 12, color: labelSecondary }}>
                  {t('settings.quietHours.advancedNote')}
                </div>
              </div>
            )}
          {quietError === undefined
            ? null
            : (
              <div role="alert" data-settings-quiet-hours-error style={errorTextStyle}>
                {quietError}
              </div>
            )}
          {quietNotice === undefined
            ? null
            : (
              <div role="status" data-settings-quiet-hours-notice style={noticeTextStyle}>
                {quietNotice}
              </div>
            )}
        </section>

        <section data-settings-deployment style={cardStyle}>
          <h3 style={{ ...sectionTitleStyle, margin: 0, marginBottom: 4 }}>{t('settings.deployment.title')}</h3>
          <div data-settings-deployment-source style={hintStyle}>{t('settings.deployment.source')}</div>
          <div data-settings-deployment-scope-note style={{ ...hintStyle, marginBottom: 10 }}>
            {t('settings.deployment.scopeNote')}
          </div>
          {groups.map(group => (
            <div key={group.id} data-settings-deployment-group={group.id} style={{ marginBottom: 10 }}>
              <h4 style={{ fontWeight: 600, fontSize: 13, margin: '0 0 4px' }}>{t(group.titleKey)}</h4>
              <dl style={{ margin: 0, display: 'flex', flexDirection: 'column', gap: 3, fontSize: 12 }}>
                {group.rows.map(row => (
                  <div
                    key={row.path}
                    data-settings-deployment-item={row.path}
                    style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'baseline' }}
                  >
                    <dt
                      data-settings-deployment-key={row.path}
                      style={{
                        margin: 0,
                        minWidth: 210,
                        color: labelSecondary,
                        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                        overflowWrap: 'anywhere',
                      }}
                    >
                      {row.path}
                    </dt>
                    <dd
                      data-settings-deployment-value={row.path}
                      style={{ margin: 0, overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}
                    >
                      {row.value}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </section>
      </>
    )
  }

  return (
    <div
      data-superagent-settings
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 14,
        padding: 4,
        boxSizing: 'border-box',
        color: labelPrimary,
        fontSize: 13,
        lineHeight: 1.5,
      }}
    >
      <header>
        <h2 style={{ fontSize: 16, fontWeight: 600, margin: '0 0 4px' }}>{t('settings.title')}</h2>
        <div style={{ color: labelSecondary, fontSize: 12 }}>{t('settings.hint')}</div>
      </header>
      {body}
    </div>
  )
}

export default SettingsPage
