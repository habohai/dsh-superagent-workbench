/**
 * Custom Chat command row for the plugin's retained `superagent-workspace`
 * Session command records.
 *
 * The row is a plain React component: it imports no DSH Client runtime
 * package and reads only the command node's raw args text and outcome text.
 * The recorded protocol stays untouched; this module only formats what the
 * timeline already contains. Other command names keep DSH's generic card
 * because the slot entry is keyed by the command name.
 */

import { useCallback, useId, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { isInitRange } from '../init-contract.js'
import type { InitRange } from '../init-contract.js'
import { decodeWorkspaceCommandError } from '../workspace-error-contract.js'
import { portfolioShortId } from '../portfolio-short-id.js'
import type { PortfolioShortIdWorkspace } from '../portfolio-short-id.js'
import { fallbackTranslator } from './messages.js'
import type {
  ClientCommandNode,
  ClientCommandOutcome,
  ClientCommandViewProps,
  Translator,
} from './types.js'

const WORKSPACE_ACTIONS = [
  'list',
  'overview',
  'inspect',
  'create',
  'import',
  'enter',
  'release',
  'init-status',
  'init-claim',
  'init-select',
  'need-you',
  'controller-session',
  'add-repositories',
  'remove-repository',
  'run-requirement',
] as const

type WorkspaceAction = typeof WORKSPACE_ACTIONS[number]

interface ParsedWorkspaceRequest {
  readonly action: WorkspaceAction
  readonly path?: string
  readonly title?: string
  readonly takeover?: boolean
  readonly range?: InitRange
  readonly repo?: string
  readonly feature?: string
}

type JsonText =
  | { readonly kind: 'empty' }
  | { readonly kind: 'malformed'; readonly text: string }
  | { readonly kind: 'ok'; readonly value: unknown }

type ArgsView =
  | { readonly kind: 'empty' }
  | { readonly kind: 'malformed' }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'ok'; readonly request: ParsedWorkspaceRequest }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isWorkspaceAction(value: unknown): value is WorkspaceAction {
  return typeof value === 'string' && (WORKSPACE_ACTIONS as readonly string[]).includes(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function basenameOf(path: string): string {
  const trimmed = path.replace(/[\\/]+$/u, '')
  const parts = trimmed.split(/[\\/]/u)
  const last = parts[parts.length - 1]
  return last === undefined || last === '' ? path : last
}

function parseJsonText(text: string | null | undefined): JsonText {
  if (text === null || text === undefined) return { kind: 'empty' }
  const trimmed = text.trim()
  if (trimmed === '') return { kind: 'empty' }
  try {
    return { kind: 'ok', value: JSON.parse(trimmed) as unknown }
  } catch {
    return { kind: 'malformed', text: trimmed }
  }
}

function readArgs(parsed: JsonText): ArgsView {
  if (parsed.kind === 'empty') return { kind: 'empty' }
  if (parsed.kind === 'malformed') return { kind: 'malformed' }
  if (!isRecord(parsed.value)) return { kind: 'malformed' }
  const record = parsed.value
  const action = record.action
  if (typeof action !== 'string' || action === '') return { kind: 'malformed' }
  if (!isWorkspaceAction(action)) return { kind: 'unknown' }
  const path = typeof record.path === 'string' ? record.path : undefined
  const title = typeof record.title === 'string' ? record.title : undefined
  const takeover = typeof record.takeover === 'boolean' ? record.takeover : undefined
  const range = isInitRange(record.range) ? record.range : undefined
  const repo = nonEmptyString(record.repo)
  const feature = nonEmptyString(record.feature)
  return {
    kind: 'ok',
    request: {
      action,
      ...(path === undefined ? {} : { path }),
      ...(title === undefined ? {} : { title }),
      ...(takeover === undefined ? {} : { takeover }),
      ...(range === undefined ? {} : { range }),
      ...(repo === undefined ? {} : { repo }),
      ...(feature === undefined ? {} : { feature }),
    },
  }
}

function resultTarget(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  for (const sectionKey of ['workspace', 'layout'] as const) {
    const section = value[sectionKey]
    if (!isRecord(section)) continue
    const title = nonEmptyString(section.title)
    if (title !== undefined) return title
    const root = nonEmptyString(section.root)
    if (root !== undefined) return basenameOf(root)
  }
  return undefined
}

function resolveTarget(request: ParsedWorkspaceRequest, result: JsonText): string | undefined {
  const fromResult = result.kind === 'ok' ? resultTarget(result.value) : undefined
  if (fromResult !== undefined) return fromResult
  if (request.title !== undefined && request.title.trim() !== '') return request.title.trim()
  if (request.path !== undefined && request.path.trim() !== '') return basenameOf(request.path)
  return undefined
}

function resolveRange(request: ParsedWorkspaceRequest, result: JsonText): InitRange | undefined {
  if (request.range !== undefined) return request.range
  if (result.kind !== 'ok' || !isRecord(result.value)) return undefined
  const range = result.value.range
  return isInitRange(range) ? range : undefined
}

function clip(text: string): string {
  const oneLine = text.replace(/\s+/gu, ' ').trim()
  const limit = 180
  return oneLine.length <= limit ? oneLine : `${oneLine.slice(0, limit - 1)}…`
}

function failedSummary(text: string | undefined, t: Translator): string {
  if (text === undefined) return t('command.summary.failed')
  const trimmed = text.trim()
  if (trimmed === '') return t('command.summary.failed')
  const decoded = decodeWorkspaceCommandError(text)
  let reason: string | undefined
  if (decoded !== undefined) {
    reason = decoded.code === undefined
      ? decoded.message
      : t(`error.host.${decoded.code}`, { message: decoded.message })
  } else if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    // Plain text errors stay readable; JSON shapes that are not the plugin's
    // error envelope are left for the expanded detail instead of the summary.
    reason = trimmed.split(/\r?\n/u)[0]
  }
  const readable = reason === undefined ? '' : clip(reason)
  return readable === ''
    ? t('command.summary.failed')
    : t('command.summary.failedReason', { reason: readable })
}

function actionSummary(
  request: ParsedWorkspaceRequest,
  target: string | undefined,
  range: InitRange | undefined,
  t: Translator,
): string {
  const workspace = target ?? t('command.unknownWorkspace')
  switch (request.action) {
    case 'list':
      return t('command.summary.list')
    case 'overview':
      return t('command.summary.overview')
    case 'inspect':
      return t('command.summary.inspect', { workspace })
    case 'create':
      return t('command.summary.create', { workspace })
    case 'import':
      return t('command.summary.import', { workspace })
    case 'enter':
      return t(
        request.takeover === true ? 'command.summary.enterTakeover' : 'command.summary.enter',
        { workspace },
      )
    case 'release':
      return t('command.summary.release', { workspace })
    case 'init-select':
      return range === undefined
        ? t('command.summary.fallback')
        : t('command.summary.initSelect', { workspace, range })
    case 'init-claim':
      return target === undefined
        ? t('command.summary.initClaimNoTarget')
        : t('command.summary.initClaim', { workspace: target })
    case 'init-status':
      return target === undefined
        ? t('command.summary.initStatusNoTarget')
        : t('command.summary.initStatus', { workspace: target })
    case 'need-you':
      return t('command.summary.needYou')
    case 'controller-session':
      return t('command.summary.controllerSession')
    case 'add-repositories':
      return t('command.summary.addRepositories', { workspace })
    case 'remove-repository':
      return t('command.summary.removeRepository', { repo: request.repo ?? '?' })
    case 'run-requirement':
      return t('command.summary.runRequirement', { feature: request.feature ?? '?' })
    default:
      return t('command.summary.fallback')
  }
}

function outcomeSummary(
  node: ClientCommandNode | undefined,
  outcome: ClientCommandOutcome | null,
  t: Translator,
): string {
  if (outcome === null) return t('command.summary.running')
  if (outcome.kind === 'error') return failedSummary(outcome.text, t)
  const args = readArgs(parseJsonText(node?.args))
  if (args.kind === 'malformed') return t('command.summary.malformedArgs')
  if (args.kind !== 'ok') return t('command.summary.fallback')
  const result = parseJsonText(outcome.text)
  return actionSummary(
    args.request,
    resolveTarget(args.request, result),
    resolveRange(args.request, result),
    t,
  )
}

function explanationOf(args: ArgsView, t: Translator): string {
  if (args.kind !== 'ok') return t('command.detail.fallback')
  switch (args.request.action) {
    case 'list':
      return t('command.detail.list')
    case 'overview':
      return t('command.detail.overview')
    case 'inspect':
      return t('command.detail.inspect')
    case 'create':
      return t('command.detail.create')
    case 'import':
      return t('command.detail.import')
    case 'enter':
      return args.request.takeover === true
        ? t('command.detail.enterTakeover')
        : t('command.detail.enter')
    case 'release':
      return t('command.detail.release')
    case 'init-status':
      return t('command.detail.initStatus')
    case 'init-claim':
      return t('command.detail.initClaim')
    case 'init-select':
      return t('command.detail.initSelect')
    case 'need-you':
      return t('command.detail.needYou')
    case 'controller-session':
      return t('command.detail.controllerSession')
    case 'add-repositories':
      return t('command.detail.addRepositories')
    case 'remove-repository':
      return t('command.detail.removeRepository')
    case 'run-requirement':
      return t('command.detail.runRequirement')
    default:
      return t('command.detail.fallback')
  }
}

function prettyJson(
  parsed: JsonText,
  empty: string,
  pretty: (value: unknown) => string | undefined,
): string {
  if (parsed.kind === 'empty') return empty
  if (parsed.kind === 'malformed') return parsed.text
  return pretty(parsed.value) ?? empty
}

function prettyValue(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

const rootStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  minWidth: 0,
}

const toggleStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  width: '100%',
  minWidth: 0,
  padding: '4px 6px',
  color: 'var(--dsw-alias-label-primary)',
  background: 'transparent',
  border: 'none',
  borderRadius: 4,
  cursor: 'pointer',
  font: 'inherit',
  lineHeight: '22px',
  textAlign: 'left',
}

const iconStyle: CSSProperties = {
  display: 'inline-flex',
  flex: 'none',
  color: 'var(--dsw-alias-label-secondary)',
}

const titleStyle: CSSProperties = {
  flex: 'none',
  fontWeight: 500,
  color: 'var(--dsw-alias-label-primary)',
}

const summaryBaseStyle: CSSProperties = {
  flex: '1 1 auto',
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
}

const chevronStyle: CSSProperties = {
  flex: 'none',
  width: 12,
  color: 'var(--dsw-alias-label-secondary)',
  fontSize: 12,
  textAlign: 'center',
}

const detailStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  margin: '2px 0 6px 4px',
  padding: '10px 12px',
  border: '0.5px solid var(--dsw-alias-border-l1)',
  borderRadius: 'var(--dsw-radius-lg, 8px)',
  background: 'var(--dsw-alias-bg-layer-2)',
}

const explanationStyle: CSSProperties = {
  margin: 0,
  color: 'var(--dsw-alias-label-primary)',
  fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
  lineHeight: 1.5,
}

const sectionStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
  minWidth: 0,
}

const labelStyle: CSSProperties = {
  color: 'var(--dsw-alias-label-secondary)',
  fontSize: 12,
  fontWeight: 600,
}

const preStyle: CSSProperties = {
  margin: 0,
  padding: '8px 10px',
  overflowX: 'auto',
  border: '0.5px solid var(--dsw-alias-border-l1)',
  borderRadius: 'var(--dsw-radius-md, 6px)',
  background: 'var(--dsw-alias-markdown-code-block)',
  color: 'var(--dsw-alias-label-primary)',
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
  fontSize: 12,
  lineHeight: 1.5,
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
}

const visuallyHidden: CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: 'hidden',
  clip: 'rect(0, 0, 0, 0)',
  whiteSpace: 'nowrap',
  border: 0,
}

/**
 * Render one retained `superagent-workspace` command record as a localized,
 * expandable summary row.
 * @param props - recorded command node and locale seat.
 * @returns the command row.
 */
export function WorkspaceCommandRow({ node, t: providedT }: ClientCommandViewProps): ReactNode {
  const t = providedT ?? fallbackTranslator
  const [expanded, setExpanded] = useState(false)
  const detailId = useId()
  const toggleExpanded = useCallback(() => { setExpanded(value => !value) }, [])
  const outcome = node?.outcome ?? null
  const state = outcome === null ? 'running' : outcome.kind === 'error' ? 'error' : 'ok'
  const args = readArgs(parseJsonText(node?.args))
  const result = parseJsonText(outcome?.text)
  const summary = outcomeSummary(node, outcome, t)
  const requestText = prettyJson(parseJsonText(node?.args), t('command.detail.noRequest'), prettyValue)
  const resultText = outcome === null
    ? t('command.detail.running')
    : prettyJson(result, t('command.detail.noResult'), prettyValue)
  return (
    <div
      style={rootStyle}
      data-superagent-command=""
      data-state={state}
      aria-busy={state === 'running' || undefined}
    >
      <button
        type="button"
        style={toggleStyle}
        aria-expanded={expanded}
        aria-controls={detailId}
        onClick={toggleExpanded}
      >
        <span style={iconStyle} aria-hidden="true">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
            <path
              d="M3 4.5 6.5 8 3 11.5M8 11.5h5"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
        <span style={titleStyle}>{t('command.title')}</span>
        <span
          style={{
            ...summaryBaseStyle,
            color: state === 'error'
              ? 'var(--dsw-alias-state-error-primary)'
              : 'var(--dsw-alias-label-secondary)',
          }}
          data-error={state === 'error' || undefined}
        >
          {summary}
        </span>
        <span style={chevronStyle} aria-hidden="true">{expanded ? '▾' : '▸'}</span>
        <span style={visuallyHidden}>{expanded ? t('command.collapse') : t('command.expand')}</span>
      </button>
      <div
        id={detailId}
        style={expanded ? detailStyle : { ...detailStyle, display: 'none' }}
        hidden={!expanded}
      >
        {expanded ? (
          <>
            <p style={explanationStyle}>{explanationOf(args, t)}</p>
            <section style={sectionStyle}>
              <div style={labelStyle}>{t('command.detail.request')}</div>
              <pre style={preStyle}>{requestText}</pre>
            </section>
            <section style={sectionStyle}>
              <div style={labelStyle}>{t('command.detail.result')}</div>
              <pre
                style={{
                  ...preStyle,
                  color: state === 'error'
                    ? 'var(--dsw-alias-state-error-primary)'
                    : 'var(--dsw-alias-label-primary)',
                }}
                data-error={state === 'error' || undefined}
              >
                {resultText}
              </pre>
            </section>
          </>
        ) : null}
      </div>
    </div>
  )
}

const AUTHORITY_ACTIONS = ['status', 'options', 'grant', 'revoke'] as const

type AuthorityAction = typeof AUTHORITY_ACTIONS[number]

interface ParsedAuthorityRequest {
  readonly action: AuthorityAction
}

type AuthorityArgsView =
  | { readonly kind: 'empty' }
  | { readonly kind: 'malformed' }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'ok'; readonly request: ParsedAuthorityRequest }

function isAuthorityAction(value: unknown): value is AuthorityAction {
  return typeof value === 'string' && (AUTHORITY_ACTIONS as readonly string[]).includes(value)
}

function readAuthorityArgs(parsed: JsonText): AuthorityArgsView {
  if (parsed.kind === 'empty') return { kind: 'empty' }
  if (parsed.kind === 'malformed') return { kind: 'malformed' }
  if (!isRecord(parsed.value)) return { kind: 'malformed' }
  const action = parsed.value.action
  if (typeof action !== 'string' || action === '') return { kind: 'malformed' }
  if (!isAuthorityAction(action)) return { kind: 'unknown' }
  return { kind: 'ok', request: { action } }
}

/**
 * The known Workspaces an authority result carries for the shared short-id
 * formatter. An older Host result has none: the formatter then falls back to
 * the canonical Workspace root.
 */
function authorityScopeWorkspaces(value: Record<string, unknown>): PortfolioShortIdWorkspace[] {
  if (!Array.isArray(value.workspaces)) return []
  const workspaces: PortfolioShortIdWorkspace[] = []
  for (const workspace of value.workspaces.filter(isRecord)) {
    if (typeof workspace.root !== 'string' || workspace.root === '') continue
    workspaces.push({
      root: workspace.root,
      ...(typeof workspace.title === 'string' ? { title: workspace.title } : {}),
    })
  }
  return workspaces
}

/** One authorized scope formatted for the command summary: a short sentence or a row list. */
type AuthorityScopeSummary =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'list'; readonly items: readonly string[] }

function authorityScopeSummary(value: unknown, t: Translator): AuthorityScopeSummary | undefined {
  if (!isRecord(value)) return undefined
  const authority = isRecord(value.authority) ? value.authority : undefined
  const scope = authority?.scope
  if (!isRecord(scope)) return undefined
  if (scope.kind === 'all') return { kind: 'text', text: t('authority.scopeAll') }
  if (scope.kind !== 'selected' || !Array.isArray(scope.items)) return undefined
  const workspaces = authorityScopeWorkspaces(value)
  const items = scope.items
    .filter(isRecord)
    .map(item => (typeof item.workspace === 'string' && typeof item.feature === 'string'
      ? t('authority.scopePair', {
        shortId: portfolioShortId({ workspace: item.workspace, feature: item.feature }, workspaces),
      })
      : ''))
    .filter(item => item !== '')
  return items.length === 0
    ? { kind: 'text', text: t('authority.scopeEmpty') }
    : { kind: 'list', items }
}

function authorityStateText(value: unknown, t: Translator): string {
  if (isRecord(value) && isRecord(value.authority)) {
    return value.authority.status === 'revoked' ? t('authority.revoked') : t('authority.active')
  }
  return t('authority.none')
}

function authorityOutcomeSummary(
  node: ClientCommandNode | undefined,
  outcome: ClientCommandOutcome | null,
  t: Translator,
): ReactNode {
  if (outcome === null) return t('command.summary.running')
  if (outcome.kind === 'error') return failedSummary(outcome.text, t)
  const args = readAuthorityArgs(parseJsonText(node?.args))
  if (args.kind === 'malformed') return t('command.summary.malformedArgs')
  if (args.kind !== 'ok') return t('authority.command.fallback')
  const result = parseJsonText(outcome.text)
  switch (args.request.action) {
    case 'grant': {
      const scope = result.kind === 'ok' ? authorityScopeSummary(result.value, t) : undefined
      if (scope === undefined) return t('authority.command.fallback')
      if (scope.kind === 'text') return t('authority.command.granted', { scope: scope.text })
      // A selected scope is a list, one (workspace, feature) pair per line.
      // A `<span>` keeps the summary inside the native `<button>` valid HTML;
      // the ARIA list roles keep the rows exposed as a list.
      return (
        <>
          <span style={{ display: 'block' }}>{t('authority.command.grantedList')}</span>
          <span
            role="list"
            data-authority-command-scope-list
            style={{ display: 'block', whiteSpace: 'normal', overflowWrap: 'anywhere' }}
          >
            {scope.items.map((item, index) => (
              <span
                key={`${item}\u0000${index}`}
                role="listitem"
                data-authority-command-scope-item
                style={{ display: 'block' }}
              >
                {item}
              </span>
            ))}
          </span>
        </>
      )
    }
    case 'revoke':
      return result.kind === 'ok' && isRecord(result.value) && result.value.status === 'none'
        ? t('authority.command.revokedNone')
        : t('authority.command.revoked')
    case 'status':
      return t('authority.command.status', {
        state: result.kind === 'ok' ? authorityStateText(result.value, t) : t('authority.none'),
      })
    case 'options':
      return t('authority.command.options')
  }
}

function authorityExplanation(args: AuthorityArgsView, t: Translator): string {
  if (args.kind !== 'ok') return t('authority.command.detail.fallback')
  switch (args.request.action) {
    case 'grant':
      return t('authority.command.detail.grant')
    case 'revoke':
      return t('authority.command.detail.revoke')
    case 'status':
      return t('authority.command.detail.status')
    case 'options':
      return t('authority.command.detail.options')
    default:
      return t('authority.command.detail.fallback')
  }
}

/**
 * Render one retained `superagent-authority` command record as a localized,
 * expandable summary row. The authority command is human-only; this row only
 * formats the already-recorded command node.
 * @param props - recorded command node and locale seat.
 * @returns the command row.
 */
export function AuthorityCommandRow({ node, t: providedT }: ClientCommandViewProps): ReactNode {
  const t = providedT ?? fallbackTranslator
  const [expanded, setExpanded] = useState(false)
  const detailId = useId()
  const toggleExpanded = useCallback(() => { setExpanded(value => !value) }, [])
  const outcome = node?.outcome ?? null
  const state = outcome === null ? 'running' : outcome.kind === 'error' ? 'error' : 'ok'
  const args = readAuthorityArgs(parseJsonText(node?.args))
  const result = parseJsonText(outcome?.text)
  const summary = authorityOutcomeSummary(node, outcome, t)
  const requestText = prettyJson(parseJsonText(node?.args), t('command.detail.noRequest'), prettyValue)
  const resultText = outcome === null
    ? t('command.detail.running')
    : prettyJson(result, t('command.detail.noResult'), prettyValue)
  return (
    <div
      style={rootStyle}
      data-superagent-command=""
      data-superagent-authority-command=""
      data-state={state}
      aria-busy={state === 'running' || undefined}
    >
      <button
        type="button"
        style={toggleStyle}
        aria-expanded={expanded}
        aria-controls={detailId}
        onClick={toggleExpanded}
      >
        <span style={iconStyle} aria-hidden="true">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
            <path
              d="M8 2.5 13 4.5v3.8c0 2.4-1.7 4.2-5 5.2-3.3-1-5-2.8-5-5.2V4.5L8 2.5Z"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinejoin="round"
            />
          </svg>
        </span>
        <span style={titleStyle}>{t('authority.title')}</span>
        <span
          style={{
            ...summaryBaseStyle,
            color: state === 'error'
              ? 'var(--dsw-alias-state-error-primary)'
              : 'var(--dsw-alias-label-secondary)',
          }}
          data-error={state === 'error' || undefined}
        >
          {summary}
        </span>
        <span style={chevronStyle} aria-hidden="true">{expanded ? '▾' : '▸'}</span>
        <span style={visuallyHidden}>{expanded ? t('command.collapse') : t('command.expand')}</span>
      </button>
      <div
        id={detailId}
        style={expanded ? detailStyle : { ...detailStyle, display: 'none' }}
        hidden={!expanded}
      >
        {expanded ? (
          <>
            <p style={explanationStyle}>{authorityExplanation(args, t)}</p>
            <section style={sectionStyle}>
              <div style={labelStyle}>{t('command.detail.request')}</div>
              <pre style={preStyle}>{requestText}</pre>
            </section>
            <section style={sectionStyle}>
              <div style={labelStyle}>{t('command.detail.result')}</div>
              <pre
                style={{
                  ...preStyle,
                  color: state === 'error'
                    ? 'var(--dsw-alias-state-error-primary)'
                    : 'var(--dsw-alias-label-primary)',
                }}
                data-error={state === 'error' || undefined}
              >
                {resultText}
              </pre>
            </section>
          </>
        ) : null}
      </div>
    </div>
  )
}
