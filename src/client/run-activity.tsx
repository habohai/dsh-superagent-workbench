/**
 * Session panel run activity section: one row per run, expanding into the
 * run's tickets.
 *
 * `observe(sessionId)` returns an observable snapshot for the DSH
 * `sessionPanelActivities` service. It starts reading the Host's read-only
 * `activity` action only when the snapshot is subscribed, refreshes while that
 * subscription lives, and stops the timer and every further read on
 * unsubscribe. Its reads never write state: the Host read is a GET. The only
 * commands it sends are explicit human actions — the stop action, and the two
 * draft-ticket Workspace actions, finalise-ticket and cancel-ticket.
 *
 * Elapsed time comes from the real records. The run row's `time` uses the
 * run record's `startedAt` while executing and the integration queue
 * request's `startedAt` while the run waits in `waiting-integration`; the
 * conversation dock counts from the same request's `startedAt` while a queue
 * wait is shown, so a verification wait shows its own elapsed time instead of
 * the whole run's.
 */

import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import type { WorkspaceDraftTicketRequest, WorkspaceRunActivityRequest } from './api.js'
import { TicketDraftActions, cancelTicketRequest, finaliseTicketRequest } from './need-you-actions.js'
import { fallbackTranslator } from './messages.js'
import type {
  ClientObservableSnapshot,
  ClientSessionPanelActivityItem,
  Translator,
} from './types.js'
import { readWorkspacePanel } from './remote-read.js'
import type { WorkspaceReadTransport } from './remote-read.js'
import {
  isWorkspaceRunActivityRead,
  runActivityStatusOf,
  ticketActivityStatusOf,
} from '../run-activity-contract.js'
import type {
  RunActivityProgressEntry,
  RunActivityRun,
  RunActivityStatus,
  RunActivityTicket,
  RunActivityWaitingRequest,
  WorkspaceRunActivityRead,
} from '../run-activity-contract.js'

/** Empty list handed out before the first read; one stable reference per center. */
const EMPTY_ITEMS: readonly ClientSessionPanelActivityItem[] = []

/** How often the snapshot re-evaluates elapsed labels and refreshes its read. */
const TICK_MS = 1_000

/** Run record statuses whose run can still be stopped through `superagent_run`. */
const STOPPABLE_RUN_STATUSES = new Set(['running', 'waiting-integration', 'waiting-review'])

/** Options of one client activation's run activity registration. */
export interface RunActivityRegistrationDeps {
  /** Same-origin read transport, when the page origin supports it. */
  readonly transport: WorkspaceReadTransport | undefined
  /**
   * The Client entry's single session-command bridge. It sends a `stop`
   * request to `superagent-run` and the draft-ticket actions to
   * `superagent-workspace` (see `runWorkspaceRunCommand`).
   */
  stopRun(sessionId: string | undefined, request: WorkspaceRunActivityRequest): Promise<unknown>
  /** Locale-bound translator for this plugin's namespace. */
  readonly t: Translator
}

/** Props of the expanded run body slot entry. */
export interface RunActivityContentProps {
  /** Owning Session of the activity item. */
  readonly sessionId?: string
  /** Activity item id (`run:<feature>`) whose tickets are shown. */
  readonly itemId?: string
  /** Locale-bound translator for this plugin's namespace. */
  readonly t?: Translator
}

/** Props the conversation `conversation.input.dock` slot hands to the wait dock entry. */
export interface RunWaitDockProps {
  /** Session the dock is shown for; the standard session slot prop. */
  readonly sessionId?: string
  /** Locale-bound translator for this plugin's namespace. */
  readonly t?: Translator
}

/** The run activity section and expanded body, created for one Client activation. */
export interface RunActivityRegistration {
  /** The `observe` callback registered with `sessionPanelActivities`. */
  readonly observe: (sessionId: string) => ClientObservableSnapshot<readonly ClientSessionPanelActivityItem[]>
  /** Expanded body component for `conversation.session.panel.activity.item.content`. */
  readonly Content: (props: RunActivityContentProps) => ReactNode
  /** Conversation dock entry: one-line status of the owned non-terminal run. */
  readonly WaitDock: (props: RunWaitDockProps) => ReactNode
  /** Stop timers and drop subscriptions. */
  readonly dispose: () => void
}

interface SessionState {
  readonly sessionId: string
  read: WorkspaceRunActivityRead | undefined
  items: readonly ClientSessionPanelActivityItem[]
  signature: string
  revision: number
  /** Monotonic publish counter; drives the dock's once-per-second elapsed label. */
  tick: number
  readonly listeners: Set<() => void>
  timer: ReturnType<typeof setInterval> | undefined
  generation: number
  refreshing: boolean
  readonly stopFunctions: Map<string, () => Promise<boolean>>
  snapshot: ClientObservableSnapshot<readonly ClientSessionPanelActivityItem[]> | undefined
}

/**
 * Create the run activity registration for one Client activation.
 * @param deps - read transport, stop command bridge, and locale translator.
 * @returns the `observe` snapshot factory, the expanded content component and a disposer.
 */
export function createRunActivityRegistration(deps: RunActivityRegistrationDeps): RunActivityRegistration {
  const sessions = new Map<string, SessionState>()

  function stateOf(sessionId: string): SessionState {
    let state = sessions.get(sessionId)
    if (state === undefined) {
      state = {
        sessionId,
        read: undefined,
        items: EMPTY_ITEMS,
        signature: '',
        revision: 0,
        tick: 0,
        listeners: new Set(),
        timer: undefined,
        generation: 0,
        refreshing: false,
        stopFunctions: new Map(),
        snapshot: undefined,
      }
      sessions.set(sessionId, state)
    }
    return state
  }

  function notify(state: SessionState): void {
    for (const listener of [...state.listeners]) listener()
  }

  function publish(state: SessionState): void {
    const next = state.read === undefined ? EMPTY_ITEMS : buildItems(state, state.read, Date.now())
    const signature = itemsSignature(next)
    if (signature !== state.signature) {
      state.signature = signature
      state.items = next
      state.revision += 1
    }
    // The dock's elapsed label advances every second even when the activity
    // item text did not (for example a running run with no Worker yet), so a
    // publish always advances the shared tick and wakes at most one listener
    // pass per second. React's item snapshot keeps its identity while the
    // signature is unchanged, so plain item subscribers do not re-render.
    state.tick += 1
    notify(state)
  }

  async function refresh(state: SessionState): Promise<void> {
    if (deps.transport === undefined || state.refreshing) return
    const generation = state.generation
    state.refreshing = true
    try {
      const result = await readWorkspacePanel(deps.transport, state.sessionId, { action: 'activity' })
      if (generation !== state.generation) return
      state.read = result.kind === 'value' && isWorkspaceRunActivityRead(result.value) ? result.value : undefined
      publish(state)
    } catch {
      if (generation !== state.generation) return
      // A failed read is "no readable activity", never an invented state.
      state.read = undefined
      publish(state)
    } finally {
      if (generation === state.generation) state.refreshing = false
    }
  }

  function start(state: SessionState): void {
    state.generation += 1
    state.refreshing = false
    const generation = state.generation
    void refresh(state)
    state.timer = setInterval(() => {
      if (generation !== state.generation) return
      // Re-evaluate elapsed labels from the last read first, so the row
      // updates every second even before the next read returns.
      publish(state)
      void refresh(state)
    }, TICK_MS)
  }

  function stop(state: SessionState): void {
    state.generation += 1
    state.refreshing = false
    if (state.timer !== undefined) {
      clearInterval(state.timer)
      state.timer = undefined
    }
  }

  function subscribe(sessionId: string, listener: () => void): () => void {
    const state = stateOf(sessionId)
    state.listeners.add(listener)
    if (state.listeners.size === 1) start(state)
    let released = false
    return () => {
      if (released) return
      released = true
      state.listeners.delete(listener)
      if (state.listeners.size === 0) stop(state)
    }
  }

  function observe(sessionId: string): ClientObservableSnapshot<readonly ClientSessionPanelActivityItem[]> {
    const state = stateOf(sessionId)
    if (state.snapshot === undefined) {
      state.snapshot = {
        getSnapshot: () => state.items,
        subscribe: listener => subscribe(sessionId, listener),
      }
    }
    return state.snapshot
  }

  /**
   * Soft stop callback for the panel's built-in two-press stop control. The
   * built-in control owns the confirmation; hard stop is offered explicitly
   * in the expanded body through the same `superagent_run` stop action.
   */
  function stopFunctionOf(
    state: SessionState,
    feature: string,
    workspace: string,
  ): () => Promise<boolean> {
    let stopFunction = state.stopFunctions.get(feature)
    if (stopFunction === undefined) {
      stopFunction = async (): Promise<boolean> => {
        try {
          return stopAccepted(await deps.stopRun(state.sessionId, {
            action: 'stop',
            feature,
            ...(workspace === '' ? {} : { workspace }),
            mode: 'soft',
          }))
        } catch {
          return false
        }
      }
      state.stopFunctions.set(feature, stopFunction)
    }
    return stopFunction
  }

  function buildItems(
    state: SessionState,
    read: WorkspaceRunActivityRead,
    now: number,
  ): readonly ClientSessionPanelActivityItem[] {
    // The Host already omits archived features from the activity list; this
    // guard keeps an older / hand-built read from showing one of their runs.
    return read.runs
      .filter(run => (run.state?.flags ?? []).includes('archived') !== true)
      .map((run): ClientSessionPanelActivityItem => {
        const time = runTimeOf(run)
        return {
          id: run.id,
          status: run.status,
          text: runTextOf(run, now, deps.t),
          ...(time === undefined ? {} : { time }),
          action: { kind: 'expand' },
          details: { description: runDescriptionOf(run, deps.t) },
          ...(STOPPABLE_RUN_STATUSES.has(run.runStatus)
            ? { onStop: stopFunctionOf(state, run.feature, read.workspace) }
            : {}),
        }
      })
  }

  /**
   * Re-read the activity after a draft-ticket command succeeded, then bump the
   * revision even when the item signature is unchanged: the run summary can
   * look the same while a draft row left the group, and the expanded body
   * reads the fresh `read` through this revision store.
   */
  async function refreshAfterDraftCommand(state: SessionState): Promise<void> {
    await refresh(state)
    state.revision += 1
    notify(state)
  }

  function Content(props: RunActivityContentProps): ReactNode {
    const sessionId = props.sessionId
    const itemId = props.itemId
    const subscribeForContent = useCallback((listener: () => void) => (
      sessionId === undefined || sessionId === '' ? () => {} : subscribe(sessionId, listener)
    ), [sessionId])
    const getRevision = useCallback(() => (
      sessionId === undefined || sessionId === '' ? 0 : stateOf(sessionId).revision
    ), [sessionId])
    const runDraftCommand = useCallback(async (request: WorkspaceDraftTicketRequest): Promise<void> => {
      if (sessionId === undefined || sessionId === '') {
        throw new Error('Open a Session to change a draft ticket.')
      }
      await deps.stopRun(sessionId, request)
      await refreshAfterDraftCommand(stateOf(sessionId))
    }, [sessionId])
    useSyncExternalStore(subscribeForContent, getRevision, getRevision)

    if (sessionId === undefined || sessionId === '' || itemId === undefined || itemId === '') return null
    const read = stateOf(sessionId).read
    const run = read?.runs.find(candidate => candidate.id === itemId)
    if (run === undefined) return null
    return (
      <RunActivityBody
        run={run}
        sessionId={sessionId}
        workspace={read?.workspace ?? ''}
        stopRun={deps.stopRun}
        runDraftCommand={runDraftCommand}
        t={props.t ?? deps.t ?? fallbackTranslator}
      />
    )
  }

  function WaitDock(props: RunWaitDockProps): ReactNode {
    const sessionId = props.sessionId
    const subscribeForDock = useCallback((listener: () => void) => (
      sessionId === undefined || sessionId === '' ? () => {} : subscribe(sessionId, listener)
    ), [sessionId])
    const getTick = useCallback(() => (
      sessionId === undefined || sessionId === '' ? 0 : stateOf(sessionId).tick
    ), [sessionId])
    useSyncExternalStore(subscribeForDock, getTick, getTick)

    if (sessionId === undefined || sessionId === '') return null
    const read = stateOf(sessionId).read
    if (read === undefined) return null
    const run = activeOwnedRunOf(read, sessionId)
    if (run === undefined) return null
    return (
      <RunWaitDockView
        key={run.id}
        run={run}
        now={Date.now()}
        t={props.t ?? deps.t ?? fallbackTranslator}
      />
    )
  }

  return {
    observe,
    Content,
    WaitDock,
    dispose() {
      for (const state of sessions.values()) {
        stop(state)
        // The plugin is unloading; drop the subscriptions with the timer so
        // no stale listener can keep the state alive.
        state.listeners.clear()
      }
      sessions.clear()
    },
  }
}

/**
 * A stable textual signature of the item list. `onStop` identities change per
 * refresh only when the run stops being stoppable, so its presence is enough.
 */
function itemsSignature(items: readonly ClientSessionPanelActivityItem[]): string {
  return items.map((item) => {
    const details = item.details
    return [
      item.id,
      item.status,
      item.text,
      String(item.time),
      details?.title ?? '',
      details?.statusText ?? '',
      (details?.description ?? []).join('\u0001'),
      item.onStop === undefined ? '' : 'stop',
    ].join('\u0002')
  }).join('\u0003')
}

function isoMs(value: string | undefined): number | undefined {
  if (typeof value !== 'string' || value === '') return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function secondsSince(value: string | undefined, now: number): number | undefined {
  const at = isoMs(value)
  if (at === undefined) return undefined
  return Math.max(0, Math.floor((now - at) / 1000))
}

/** Prefer the queue request actually running; otherwise the first pending one. */
function pickWaitRequest(run: RunActivityRun): RunActivityWaitingRequest | undefined {
  const requests = run.waiting?.requests ?? []
  return requests.find(request => request.status === 'running')
    ?? requests.find(request => request.status === 'queued' || request.status === undefined)
    ?? requests[0]
}

/**
 * Render one elapsed duration with the panel's localized units. Seconds stay
 * exact below a minute; longer waits use minutes (and hours) so a 20-minute
 * wait does not read as `1200s`.
 * @param seconds - whole seconds elapsed, never negative.
 * @param t - locale-bound translator.
 * @returns the short duration label.
 */
function singleLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

function elapsedLabel(seconds: number, t: Translator): string {
  if (seconds < 60) return t('activity.elapsed.seconds', { seconds })
  if (seconds < 3600) {
    return t('activity.elapsed.minutes', { minutes: Math.floor(seconds / 60), seconds: seconds % 60 })
  }
  return t('activity.elapsed.hours', {
    hours: Math.floor(seconds / 3600),
    minutes: Math.floor((seconds % 3600) / 60),
  })
}

/**
 * Whole seconds as m:ss for a verification wait or its terminal duration.
 * @param seconds - whole seconds elapsed, never negative.
 * @returns the compact m:ss label.
 */
function minuteSecondLabel(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

/** Bounded number of verification output lines the dock renders. */
const VERIFICATION_TAIL_LINES = 20
/** Longest single verification output line the dock renders. */
const VERIFICATION_TAIL_LINE_CHARS = 500

/**
 * The bounded output tail of one verification request, or undefined when the
 * command has produced no output yet. The Host already keeps a bounded tail;
 * this second bound keeps an older or hand-built read from filling the dock.
 * @param request - the waiting verification request.
 * @returns at most the last 20 non-blank lines, or undefined for no output.
 */
function verificationTailOf(request: RunActivityWaitingRequest): string | undefined {
  const raw = request.outputTail
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  const tail = raw
    .replace(/\r\n?/gu, '\n')
    .split('\n')
    .slice(-VERIFICATION_TAIL_LINES)
    .map(line => (
      line.length <= VERIFICATION_TAIL_LINE_CHARS
        ? line
        : `${line.slice(0, VERIFICATION_TAIL_LINE_CHARS - 1)}…`
    ))
  while (tail.length > 0 && (tail[tail.length - 1] ?? '').trim() === '') tail.pop()
  return tail.length === 0 ? undefined : tail.join('\n')
}

/** Whether a queue request kind is a verification request (closeout or retry). */
function isVerificationKind(kind: string | undefined): boolean {
  return kind === 'verify' || kind === 'closeout'
}

/**
 * The verification request the wait dock explains: a running verify request
 * first, then the latest verification recorded for the feature (for example
 * after it settled while the run still waits for the overall review).
 * @param run - the run whose wait dock is rendered.
 * @returns the verification request to show, or undefined when none exists.
 */
function verificationOf(run: RunActivityRun): RunActivityWaitingRequest | undefined {
  const requests = run.waiting?.reason === 'waiting-integration' ? run.waiting.requests : []
  const current = requests.find(request => isVerificationKind(request.kind) && request.status === 'running')
    ?? requests.find(request => isVerificationKind(request.kind)
      && request.status !== 'done' && request.status !== 'failed' && request.status !== 'blocked')
    ?? requests.find(request => isVerificationKind(request.kind))
  if (current !== undefined) return current
  return run.verification !== undefined && isVerificationKind(run.verification.kind)
    ? run.verification
    : undefined
}

/** The elapsed whole seconds a settled verification took, from its own facts. */
function verificationDurationSecondsOf(request: RunActivityWaitingRequest): number | undefined {
  if (typeof request.durationMs === 'number' && Number.isFinite(request.durationMs)) {
    return Math.max(0, Math.round(request.durationMs / 1000))
  }
  const started = isoMs(request.startedAt)
  const finished = isoMs(request.finishedAt)
  if (started !== undefined && finished !== undefined) return Math.max(0, Math.floor((finished - started) / 1000))
  return undefined
}

/** Localized one-line label for a terminal verification outcome. */
function verificationOutcomeLabel(outcome: string, t: Translator): string {
  switch (outcome) {
    case 'passed':
      return t('activity.verification.passed')
    case 'failed':
      return t('activity.verification.failed')
    case 'skipped':
      return t('activity.verification.skipped')
    case 'not-configured':
      return t('activity.verification.notConfigured')
    case 'superseded':
      return t('activity.verification.superseded')
    case 'error':
      return t('activity.verification.error')
    default:
      return t('activity.verification.result', { outcome })
  }
}

/**
 * The expanded dock's verification block: start time and elapsed from the
 * request's own `startedAt`, its command, the bounded live output tail (or the
 * explicit "no output" copy), and once settled its outcome, duration and full
 * workspace-relative log path. It never renders the complete log.
 */
function VerificationProgress({
  request,
  now,
  t,
}: {
  readonly request: RunActivityWaitingRequest
  readonly now: number
  readonly t: Translator
}): ReactNode {
  const startedAt = request.startedAt
  const startedMs = isoMs(startedAt)
  const terminal = request.outcome !== undefined
    || request.status === 'done' || request.status === 'blocked' || request.status === 'failed'
  const elapsedSeconds = terminal
    ? verificationDurationSecondsOf(request)
    : startedMs === undefined ? undefined : Math.max(0, Math.floor((now - startedMs) / 1000))
  const tail = verificationTailOf(request)
  const outcome = request.outcome
  const logPaths = request.logPaths !== undefined && request.logPaths.length > 0
    ? request.logPaths
    : request.logPath === undefined ? [] : [request.logPath]
  const summary = request.summary === undefined ? '' : singleLine(request.summary)
  const command = singleLine(request.detail ?? '')
  return (
    <section
      data-run-wait-dock-verification=""
      data-verification-status={request.status ?? ''}
      data-verification-outcome={outcome ?? ''}
      style={{ minWidth: 0, marginTop: 4, paddingTop: 4, borderTop: '1px solid var(--dsw-alias-border-l2)' }}
    >
      <div data-run-wait-dock-verification-command="" style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>
        {command === ''
          ? t('activity.verification.title')
          : t('activity.verification.command', { command })}
      </div>
      {startedAt === undefined && elapsedSeconds === undefined
        ? null
        : (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {startedAt === undefined
              ? null
              : (
                <time
                  data-run-wait-dock-verification-started=""
                  dateTime={startedAt}
                  title={startedAt}
                  style={{ flex: 'none', fontVariantNumeric: 'tabular-nums' }}
                >
                  {t('activity.verification.started', { clock: progressClock(startedAt) })}
                </time>
              )}
            {elapsedSeconds === undefined
              ? null
              : (
                <span
                  data-run-wait-dock-verification-elapsed=""
                  style={{ flex: 'none', fontVariantNumeric: 'tabular-nums' }}
                >
                  {t(terminal ? 'activity.verification.duration' : 'activity.verification.elapsed', {
                    elapsed: minuteSecondLabel(elapsedSeconds),
                  })}
                </span>
              )}
          </div>
        )}
      {outcome === undefined
        ? null
        : (
          <div
            data-run-wait-dock-verification-result=""
            data-outcome={outcome}
            style={{ fontWeight: 600, overflowWrap: 'anywhere' }}
          >
            {verificationOutcomeLabel(outcome, t)}
          </div>
        )}
      {summary === ''
        ? null
        : <div data-run-wait-dock-verification-summary="" style={{ overflowWrap: 'anywhere' }}>{summary}</div>}
      <div data-run-wait-dock-verification-output="">
        <div style={{ opacity: 0.75 }}>{t('activity.verification.output')}</div>
        {tail === undefined
          ? <div data-run-wait-dock-output-empty="">{t('activity.verification.outputEmpty')}</div>
          : (
            <pre
              data-run-wait-dock-output-tail=""
              style={{
                margin: 0,
                maxHeight: 120,
                overflowY: 'auto',
                whiteSpace: 'pre-wrap',
                overflowWrap: 'anywhere',
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                fontSize: 11,
                lineHeight: '15px',
              }}
            >
              {tail}
            </pre>
          )}
      </div>
      {logPaths.length === 0
        ? (terminal
          ? <div data-run-wait-dock-log-empty="">{t('activity.verification.logMissing')}</div>
          : null)
        : logPaths.map(path => (
          <div
            key={path}
            data-run-wait-dock-verification-log=""
            style={{ overflowWrap: 'anywhere' }}
          >
            {t('activity.verification.log')}{' '}
            <code data-run-wait-dock-log-path="" title={path}>{path}</code>
          </div>
        ))}
    </section>
  )
}

/**
 * Trailing timestamp the DSH panel uses for ordering and its own built-in
 * elapsed/relative rendering. Suspended runs use the waited queue request's
 * `startedAt`, which is also the origin of the elapsed label in the text.
 */
function runTimeOf(run: RunActivityRun): number | undefined {
  if (run.waiting?.reason === 'waiting-integration') {
    const request = pickWaitRequest(run)
    return isoMs(request?.startedAt) ?? isoMs(run.updatedAt) ?? isoMs(run.startedAt)
  }
  if (run.waiting?.reason === 'waiting-review') return isoMs(run.updatedAt) ?? isoMs(run.startedAt)
  if (run.runStatus === 'running') return isoMs(run.startedAt)
  if (run.runStatus === 'stopped' || run.runStatus === 'completed' || run.runStatus === 'needs-decision') {
    return isoMs(run.stoppedAt) ?? isoMs(run.updatedAt)
  }
  return isoMs(run.updatedAt) ?? isoMs(run.startedAt)
}

/** Run record statuses that end a run; every other status keeps the dock visible. */
const TERMINAL_RUN_STATUSES = new Set(['completed', 'stopped', 'needs-decision'])

/**
 * Select the run the conversation dock answers for: a non-terminal run the
 * Session owns (`orchestrator` is that Session id), skipping archived
 * features. This is a terminal denylist rather than an active-status
 * allowlist, so a status added later still inherits the dock. When the Session
 * owns several live runs the newest-updated one wins, matching the order the
 * Host's `activity` read returns.
 * @param read - the same `activity` read the Runs panel consumes.
 * @param sessionId - the Session whose conversation renders the dock.
 * @returns the run to show, or undefined when there is nothing live to show.
 */
function activeOwnedRunOf(
  read: WorkspaceRunActivityRead,
  sessionId: string,
): RunActivityRun | undefined {
  let selected: RunActivityRun | undefined
  for (const run of read.runs) {
    if (run.orchestrator !== sessionId) continue
    if ((run.state?.flags ?? []).includes('archived')) continue
    if (TERMINAL_RUN_STATUSES.has(run.runStatus)) continue
    if (selected === undefined || run.updatedAt > selected.updatedAt) selected = run
  }
  return selected
}

function waitDockStateLabel(runStatus: string, t: Translator): string {
  if (runStatus === 'running') return t('activity.dock.state.running')
  if (runStatus === 'waiting-integration') return t('activity.dock.state.waiting-integration')
  if (runStatus === 'waiting-review') return t('activity.dock.state.waiting-review')
  return t('activity.dock.state.active')
}

interface RunWaitDockViewProps {
  readonly run: RunActivityRun
  readonly now: number
  readonly t: Translator
}

/** Structured display fields of one waiting-progress line (also parsed from older text-only records). */
interface ProgressFields {
  readonly kind?: string | undefined
  readonly task?: string | undefined
  readonly detail?: string | undefined
  readonly output?: string | undefined
  readonly position?: number | undefined
  readonly ahead?: number | undefined
}

/**
 * Best-effort structured view of a record written before the queue recorder
 * stored the fields: parse the known diagnostic line shapes, never its copy.
 * @param entry - a text-only progress entry.
 * @returns whatever structured fields can be read from `text`.
 */
function legacyProgressFieldsOf(entry: RunActivityProgressEntry): ProgressFields {
  const text = singleLine(entry.text).replace(/\s*·\s*\d+s elapsed$/u, '')
  const output = /^\[queue\] (.+?) output: (.*)$/u.exec(text)
  if (output !== null) return { task: output[1], output: output[2] }
  const position = /^\[queue\] (.+?) is at queue position (\d+)(?: \((\d+) ahead\))?$/u.exec(text)
  if (position !== null) {
    return {
      task: position[1],
      position: Number(position[2]),
      ...(position[3] === undefined ? {} : { ahead: Number(position[3]) }),
    }
  }
  const phase = /^\[queue\] (\S+) (.+?) → (\S+)(?: \((.*)\))?$/u.exec(text)
  if (phase !== null) {
    return {
      kind: phase[1],
      task: phase[2],
      ...(phase[4] === undefined ? {} : { detail: phase[4] }),
    }
  }
  return {}
}

function progressFieldsOf(entry: RunActivityProgressEntry): ProgressFields {
  if (
    entry.kind !== undefined || entry.task !== undefined || entry.detail !== undefined
    || entry.output !== undefined || entry.position !== undefined || entry.ahead !== undefined
  ) {
    return entry
  }
  return legacyProgressFieldsOf(entry)
}

/**
 * The localized phrase of one waiting-progress line: time is rendered beside
 * it, the diagnostic `text` never is. Structured fields win; older entries
 * are parsed. An entry that cannot be understood still gets generic localized
 * copy rather than raw diagnostics.
 * @param entry - one recorded waiting-progress line.
 * @param t - locale-bound translator.
 * @returns the localized phrase (without the time).
 */
function progressEntryPhraseOf(entry: RunActivityProgressEntry, t: Translator): string {
  const fields = progressFieldsOf(entry)
  if (fields.output !== undefined) {
    return t('activity.progress.output', { output: singleLine(fields.output) })
  }
  const task = singleLine(fields.task ?? '')
  if (fields.position !== undefined && Number.isFinite(fields.position)) {
    if (task === '') return t('activity.progress.other')
    return fields.ahead !== undefined && fields.ahead > 0
      ? t('activity.progress.positionAhead', { position: fields.position, task, ahead: fields.ahead })
      : t('activity.progress.position', { position: fields.position, task })
  }
  const detail = singleLine(fields.detail ?? '')
  const kind = singleLine(fields.kind ?? '')
  switch (entry.phase) {
    case 'preparing':
      return task === '' || kind === ''
        ? t('activity.progress.other')
        : t('activity.progress.preparing', { task, kind })
    case 'merging':
      return task === '' ? t('activity.progress.other') : t('activity.progress.merging', { task })
    case 'verifying': {
      const subject = detail !== ''
        ? detail
        : kind !== '' && task !== '' ? `${kind} ${task}` : task
      return subject === ''
        ? t('activity.progress.other')
        : t('activity.progress.verifying', { detail: subject })
    }
    case 'cleanup':
      return task === '' ? t('activity.progress.other') : t('activity.progress.cleanup', { task })
    case 'waiting': {
      const subject = detail !== '' ? detail : kind !== '' ? `waiting: ${kind}-in-progress` : task
      return subject === ''
        ? t('activity.progress.other')
        : t('activity.progress.waiting', { detail: subject })
    }
    case 'done':
      return task === '' ? t('activity.progress.other') : t('activity.progress.done', { task })
    default:
      return t('activity.progress.other')
  }
}

/**
 * The stable identity of one waiting-progress record for the shared display
 * list. Only structured fields take part: the clock (`at`) and the raw
 * diagnostic `text` (whose elapsed suffix changes on each recording) never
 * do. Older text-only records are parsed into the same shape first, so a
 * legacy line and its structured successor dedupe alike.
 */
function progressDisplayKeyOf(entry: RunActivityProgressEntry): string {
  const fields = progressFieldsOf(entry)
  return JSON.stringify([
    entry.requestId,
    entry.phase,
    fields.kind ?? '',
    fields.task ?? '',
    fields.detail ?? '',
    fields.output ?? '',
    fields.position ?? null,
    fields.ahead ?? null,
  ])
}

function progressAtMs(entry: RunActivityProgressEntry): number {
  return isoMs(entry.at) ?? 0
}

/**
 * The shared display list both waiting-progress views render: one row per
 * structured record identity, keeping the record with the latest `at` (on a
 * tie, the later record in the read), then newest first. Different request
 * ids never merge, and `at` / `text` are not part of the identity. The input
 * array is not mutated.
 * @param entries - recorded waiting-progress lines, oldest first.
 * @returns the deduplicated display list ordered newest first.
 */
function progressDisplayListOf(entries: readonly RunActivityProgressEntry[]): RunActivityProgressEntry[] {
  const latest = new Map<string, { readonly entry: RunActivityProgressEntry; readonly index: number }>()
  entries.forEach((entry, index) => {
    const key = progressDisplayKeyOf(entry)
    const kept = latest.get(key)
    if (kept === undefined || progressAtMs(entry) >= progressAtMs(kept.entry)) {
      latest.set(key, { entry, index })
    }
  })
  return [...latest.values()]
    .sort((left, right) => (
      progressAtMs(right.entry) - progressAtMs(left.entry) || left.index - right.index
    ))
    .map(item => item.entry)
}

/**
 * The localized "what is it doing now" phrase of one integration queue
 * request, without any elapsed text (the dock has one clock).
 */
function waitRequestPhraseOf(request: RunActivityWaitingRequest, t: Translator): string {
  const running = request.status === 'running'
    || (request.status === undefined && request.phase !== undefined)
  if (running) {
    const task = singleLine(request.task)
    const detail = singleLine(request.detail ?? '')
    switch (request.phase) {
      case 'preparing':
        return t('activity.progress.preparing', { task, kind: request.kind })
      case 'merging':
        return t('activity.progress.merging', { task })
      case 'verifying':
        return t('activity.progress.verifying', {
          detail: detail !== '' ? detail : `${request.kind} ${task}`,
        })
      case 'waiting':
        return t('activity.progress.waiting', {
          detail: detail !== '' ? detail : `waiting: ${request.kind}-in-progress`,
        })
      case 'cleanup':
        return t('activity.progress.cleanup', { task })
      case 'done':
        break
      default:
        return t('activity.dock.what.running', { kind: request.kind, task })
    }
  }
  if (request.status === 'queued') {
    return request.position === undefined
      ? t('activity.summary.queueUnknown')
      : t('activity.summary.queue', { position: request.position })
  }
  return t('activity.summary.queueUnknown')
}

/** The localized "what is it doing now" phrase of the dock line, never a raw activity record. */
function waitDockWhatOf(run: RunActivityRun, t: Translator): string {
  if (run.waiting?.reason === 'waiting-review' || run.runStatus === 'waiting-review') {
    return t('activity.dock.what.review')
  }
  if (run.waiting?.reason === 'waiting-integration' || run.runStatus === 'waiting-integration') {
    const request = pickWaitRequest(run)
    return request === undefined
      ? t('activity.summary.queueUnknown')
      : waitRequestPhraseOf(request, t)
  }
  if (run.runStatus === 'running') {
    const workers = run.tickets.filter(ticket => ticket.execution === 'running').length
    if (workers > 0) return t('activity.summary.workers', { count: workers })
    return t('activity.summary.idle')
  }
  return t('activity.dock.what.default')
}

/**
 * The dock entry above the composer: ONE quiet status line
 * (`state · feature · elapsed — localized activity`) anchored to
 * `run.startedAt`, with no border or background. The whole line is an
 * accessible toggle: it is collapsed by default and expands in place into the
 * shared deduplicated, newest-first localized waiting-progress list (time plus
 * phrase).
 */
function RunWaitDockView({ run, now, t }: RunWaitDockViewProps): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const listId = useId()
  const entries = progressDisplayListOf(run.activity ?? [])
  const verification = verificationOf(run)
  // While a queue request is running, the wait counts from that request's own
  // startedAt (a verification's elapsed time is not the whole run's elapsed).
  const anchor = run.waiting?.reason === 'waiting-integration'
    ? pickWaitRequest(run)?.startedAt ?? run.updatedAt ?? run.startedAt
    : run.startedAt
  const startedAt = isoMs(anchor)
  const seconds = startedAt === undefined ? 0 : Math.max(0, Math.floor((now - startedAt) / 1000))
  const headline = t('activity.dock.headline', {
    state: waitDockStateLabel(run.runStatus, t),
    feature: run.feature,
    elapsed: elapsedLabel(seconds, t),
    activity: waitDockWhatOf(run, t),
    now: t('activity.dock.now', { clock: progressClock(new Date(now).toISOString()) }),
  })
  return (
    <section
      data-run-wait-dock={run.id}
      data-run-wait-dock-state={run.runStatus}
      aria-label={t('activity.dock.aria', { feature: run.feature })}
      style={{
        boxSizing: 'border-box',
        width: 'calc(100% - var(--dsh-composer-side-clearance) - var(--dsh-composer-side-clearance)'
          + ' - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset))',
        maxWidth: 'calc(var(--dsh-composer-card-max-width)'
          + ' - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset))',
        margin: '0 auto 6px',
        padding: '0 var(--dsh-composer-dock-inset)',
        minWidth: 0,
        fontSize: 12,
        lineHeight: '18px',
        color: 'var(--dsw-alias-label-secondary)',
      }}
    >
      <button
        type="button"
        data-run-wait-dock-toggle=""
        aria-expanded={expanded}
        aria-controls={listId}
        title={headline}
        onClick={() => { setExpanded(value => !value) }}
        style={{
          display: 'block',
          boxSizing: 'border-box',
          width: '100%',
          minWidth: 0,
          margin: 0,
          padding: 0,
          border: 'none',
          borderStyle: 'none',
          borderWidth: 0,
          background: 'none',
          backgroundColor: 'transparent',
          appearance: 'none',
          boxShadow: 'none',
          color: 'inherit',
          fontFamily: 'inherit',
          fontSize: 12,
          lineHeight: '18px',
          textAlign: 'left',
          cursor: 'pointer',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        <span
          data-run-wait-dock-headline=""
          style={{
            display: 'block',
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {headline}
        </span>
      </button>
      <div
        id={listId}
        data-run-wait-dock-progress=""
        hidden={!expanded}
        style={{
          minWidth: 0,
          marginTop: 2,
          // The list can contain hundreds of progress entries. Cap it at half
          // of the conversation viewport and scroll inside it, so an expanded
          // dock never takes over the whole conversation box.
          maxHeight: 'calc(var(--dsh-conversation-viewport-height, 100vh) / 2)',
          overflowY: 'auto',
          overscrollBehavior: 'contain',
        }}
      >
        {!expanded
          ? null
          : (
            <>
              {verification === undefined
                ? null
                : <VerificationProgress request={verification} now={now} t={t} />}
              {entries.length === 0
                ? <div data-run-wait-dock-empty="">{t('activity.dock.empty')}</div>
                : (
                  <ol
                    data-run-wait-dock-progress-list=""
                    style={{ listStyle: 'none', margin: 0, padding: 0, minWidth: 0 }}
                  >
                    {entries.map((entry, index) => (
                      <li
                        key={`${entry.requestId}:${entry.at}:${index}`}
                        data-run-wait-dock-progress-entry=""
                        data-progress-phase={entry.phase}
                        style={{ display: 'flex', gap: 6, alignItems: 'baseline', minWidth: 0 }}
                      >
                        <time
                          dateTime={entry.at}
                          title={entry.at}
                          style={{ flex: 'none', fontVariantNumeric: 'tabular-nums', opacity: 0.75 }}
                        >
                          {progressClock(entry.at)}
                        </time>
                        <span
                          data-run-wait-dock-progress-text=""
                          style={{ flex: '1 1 auto', minWidth: 0, overflowWrap: 'anywhere' }}
                        >
                          {progressEntryPhraseOf(entry, t)}
                        </span>
                      </li>
                    ))}
                  </ol>
                )}
            </>
          )}
      </div>
    </section>
  )
}

function runSummaryOf(run: RunActivityRun, now: number, t: Translator): string | undefined {
  if (run.waiting?.reason === 'waiting-review') {
    const seconds = secondsSince(run.updatedAt, now)
    return seconds === undefined
      ? t('activity.wait.review', { seconds: 0 })
      : t('activity.wait.review', { seconds })
  }
  if (run.waiting?.reason === 'waiting-integration') {
    const request = pickWaitRequest(run)
    if (request === undefined) return t('activity.summary.queueUnknown')
    const seconds = secondsSince(request.startedAt, now)
    const elapsed = seconds === undefined ? undefined : elapsedLabel(seconds, t)
    const running = request.status === 'running'
      || (request.status === undefined && request.phase !== undefined)
    if (running) {
      if (request.phase === undefined) {
        // An older queue record has no stage: keep the previous copy that
        // names the request kind and task instead of inventing one.
        return seconds === undefined
          ? t('activity.wait.integrateQueued', { kind: request.kind, task: request.task })
          : t('activity.wait.integrate', { kind: request.kind, task: request.task, seconds })
      }
      switch (request.phase) {
        case 'verifying': {
          const detail = singleLine(request.detail ?? `${request.kind} ${request.task}`)
          // Name when this verification started and its own m:ss elapsed time.
          if (request.startedAt !== undefined && seconds !== undefined) {
            return t('activity.summary.verifyingStarted', {
              detail,
              clock: progressClock(request.startedAt),
              elapsed: minuteSecondLabel(seconds),
            })
          }
          return t('activity.summary.verifying', { detail, elapsed: elapsed ?? '' })
        }
        case 'waiting':
          // The queue detail is already the readable wait reason
          // (for example `waiting: verify-in-progress`); the orchestrator
          // row must say what the merge is waiting for, not just "merging".
          return t('activity.summary.waiting', {
            detail: singleLine(request.detail ?? `waiting: ${request.kind}-in-progress`),
            elapsed: elapsed ?? '',
          })
        case 'merging':
          return t('activity.summary.merging', { task: singleLine(request.task), elapsed: elapsed ?? '' })
        case 'cleanup':
          return t('activity.summary.cleanup', { task: singleLine(request.task), elapsed: elapsed ?? '' })
        case 'preparing':
          return t('activity.summary.preparing', { task: singleLine(request.task), elapsed: elapsed ?? '' })
        case 'done':
          break
        default:
          if (elapsed !== undefined) return t('activity.summary.running', { elapsed })
      }
    }
    if (request.status === 'queued') {
      return request.position === undefined
        ? t('activity.summary.queueUnknown')
        : t('activity.summary.queue', { position: request.position })
    }
    return t('activity.summary.queueUnknown')
  }
  if (run.runStatus === 'running') {
    const workers = run.tickets.filter(ticket => ticket.execution === 'running').length
    if (workers > 0) return t('activity.summary.workers', { count: workers })
    return t('activity.summary.idle')
  }
  return undefined
}

function runTextOf(run: RunActivityRun, now: number, t: Translator): string {
  const head = `${run.feature} · ${t('activity.orchestrator', { orchestrator: run.orchestrator })}`
  const summary = runSummaryOf(run, now, t)
  return summary === undefined ? head : `${head} · ${summary}`
}

function runDescriptionOf(run: RunActivityRun, t: Translator): readonly string[] {
  const lines: string[] = []
  if (run.state !== undefined) {
    lines.push(t('activity.counts', {
      done: run.state.counts.done,
      total: run.state.counts.total,
      blocked: run.state.counts.blocked,
      ready: run.state.counts.ready,
    }))
    if (run.state.flags.length > 0) {
      lines.push(t('activity.flags', { flags: run.state.flags.map(flag => flagLabel(flag, t)).join(', ') }))
    }
  }
  if (run.waiting?.reason === 'waiting-review') lines.push(t('activity.waitReview.reason'))
  if (run.waitReason !== undefined && run.waitReason !== '') lines.push(run.waitReason)
  if (run.stopMessage !== undefined && run.stopMessage !== '') lines.push(run.stopMessage)
  return lines
}

function flagLabel(flag: string, t: Translator): string {
  if (flag === 'blocked' || flag === 'awaiting-human' || flag === 'repair-request' || flag === 'archived') {
    return t(`activity.flag.${flag}`)
  }
  return flag
}

function stopAccepted(value: unknown): boolean {
  if (value !== null && typeof value === 'object') {
    const stopRequested = (value as { stopRequested?: unknown }).stopRequested
    if (stopRequested === false) return false
  }
  return true
}

function stopMessageOf(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const message = (value as { message?: unknown }).message
  return typeof message === 'string' && message.trim() !== '' ? message : undefined
}

interface RunActivityBodyProps {
  readonly run: RunActivityRun
  readonly sessionId: string
  readonly workspace: string
  readonly stopRun: (sessionId: string | undefined, request: WorkspaceRunActivityRequest) => Promise<unknown>
  /** Send one draft-ticket Workspace request, then re-read the activity. */
  readonly runDraftCommand: (request: WorkspaceDraftTicketRequest) => Promise<void>
  readonly t: Translator
}

/** Newest ticket number first; the id breaks ties so the order stays deterministic. */
function compareTicketNumbersNewestFirst(left: RunActivityTicket, right: RunActivityTicket): number {
  return right.number.localeCompare(left.number, undefined, { numeric: true })
    || left.id.localeCompare(right.id)
}

/**
 * Non-terminal tickets first, then newest ticket first inside each group: the
 * highest ticket number is the top row (id breaks ties). `done` / `dropped`
 * are the terminal executions; every other execution is still work.
 *
 * `draft` is deliberately never part of this list: a draft is not finalised or
 * part of the current Task set, so it gets its own group after the finalised
 * tickets (`RunDraftTickets`).
 */
function ticketsNewestFirst(tickets: readonly RunActivityTicket[]): RunActivityTicket[] {
  return [...tickets].sort((left, right) => (
    terminalTicketRank(left.execution) - terminalTicketRank(right.execution)
    || compareTicketNumbersNewestFirst(left, right)
  ))
}

/** Terminal ticket executions sort after every non-terminal one. */
function terminalTicketRank(execution: string): number {
  return execution === 'done' || execution === 'dropped' ? 1 : 0
}

function RunActivityBody({ run, sessionId, workspace, stopRun, runDraftCommand, t }: RunActivityBodyProps): ReactNode {
  const finalised = ticketsNewestFirst(run.tickets.filter(ticket => ticket.execution !== 'draft'))
  const drafts = [...run.tickets]
    .filter(ticket => ticket.execution === 'draft')
    .sort(compareTicketNumbersNewestFirst)
  return (
    <div data-run-activity-content={run.id}>
      {run.tickets.length === 0
        ? <div data-run-activity-tickets-empty="">{t('activity.tickets.empty')}</div>
        : (
          <>
            {finalised.length === 0
              ? null
              : (
                <ul
                  data-run-activity-ticket-list=""
                  data-run-activity-ticket-group="finalised"
                  style={{ listStyle: 'none', margin: 0, padding: 0 }}
                >
                  {finalised.map(ticket => <TicketRow key={ticket.id} ticket={ticket} t={t} />)}
                </ul>
              )}
            {drafts.length === 0
              ? null
              : (
                <RunDraftTickets
                  tickets={drafts}
                  feature={run.feature}
                  workspace={workspace}
                  t={t}
                  runDraftCommand={runDraftCommand}
                />
              )}
          </>
        )}
      {run.verification === undefined
        ? null
        : <VerificationProgress request={run.verification} now={Date.now()} t={t} />}
      {(run.activity?.length ?? 0) > 0
        ? <RunActivityProgress entries={run.activity ?? []} t={t} />
        : null}
      <RunStopControl run={run} sessionId={sessionId} workspace={workspace} stopRun={stopRun} t={t} />
    </div>
  )
}

/**
 * The draft tickets of one run, listed after every finalised ticket and never
 * mixed into that list. A draft awaits the human's decision, so the group
 * names its count and the three routes: finalise (dispatch), adjust (edit the
 * ticket), or cancel it. The group renders only when it has at least one row.
 */
function RunDraftTickets({ tickets, feature, workspace, t, runDraftCommand }: {
  readonly tickets: readonly RunActivityTicket[]
  readonly feature: string
  readonly workspace: string
  readonly t: Translator
  readonly runDraftCommand: (request: WorkspaceDraftTicketRequest) => Promise<void>
}): ReactNode {
  return (
    <section
      data-run-activity-draft-group=""
      data-run-activity-ticket-group="draft"
      aria-label={t('activity.tickets.draft.title', { count: tickets.length })}
      style={{ marginTop: 6, paddingTop: 6, borderTop: '1px solid var(--dsw-alias-border-l2)' }}
    >
      <div data-run-activity-draft-title="" style={{ fontWeight: 600, fontSize: 12 }}>
        {t('activity.tickets.draft.title', { count: tickets.length })}
      </div>
      <div data-run-activity-draft-next-step="" style={{ opacity: 0.8, fontSize: 11.5 }}>
        {t('activity.tickets.draft.nextStep')}
      </div>
      <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {tickets.map(ticket => (
          <Fragment key={ticket.id}>
            <TicketRow ticket={ticket} t={t} />
            <li
              data-run-activity-draft-actions={ticket.id}
              style={{ listStyle: 'none', marginBottom: 6 }}
            >
              <TicketDraftActions
                ticketId={ticket.id}
                feature={feature}
                number={ticket.number}
                title={ticket.title}
                t={t}
                onFinalise={() => runDraftCommand(finaliseTicketRequest({
                  feature,
                  task: ticket.id,
                  workspace,
                }))}
                onCancel={reason => runDraftCommand(cancelTicketRequest({
                  feature,
                  task: ticket.id,
                  reason,
                  workspace,
                }))}
              />
            </li>
          </Fragment>
        ))}
      </ul>
    </section>
  )
}

/** HH:MM:SS of a recorded time in the reader's local clock; the ISO value stays in `title`. */
function progressClock(at: string): string {
  const parsed = isoMs(at)
  if (parsed === undefined) return at
  const date = new Date(parsed)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * The expanded body's bounded waiting-progress log, read from the run record's
 * `progress.activity`: the shared structured-dedupe display list, newest
 * first, each entry a local clock plus a localized phrase (never the
 * diagnostic `text`). The entries stay out of the orchestrator Session event
 * stream, messages and model context.
 */
function RunActivityProgress({
  entries,
  t,
}: {
  readonly entries: readonly RunActivityProgressEntry[]
  readonly t: Translator
}): ReactNode {
  const entriesNewestFirst = progressDisplayListOf(entries)
  return (
    <section
      data-run-activity-progress=""
      aria-label={t('activity.progress.title')}
      style={{ marginTop: 6, paddingTop: 6, borderTop: '1px solid var(--dsw-alias-border-l2)', fontSize: 12 }}
    >
      <div data-run-activity-progress-title="" style={{ fontWeight: 600 }}>
        {t('activity.progress.title')}
      </div>
      <ol data-run-activity-progress-list="" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {entriesNewestFirst.map((entry, index) => (
          <li
            key={`${entry.requestId}:${entry.at}:${index}`}
            data-run-activity-progress-entry=""
            data-progress-phase={entry.phase}
            style={{ display: 'flex', gap: 6, alignItems: 'baseline', minWidth: 0 }}
          >
            <time
              dateTime={entry.at}
              title={entry.at}
              style={{ flex: 'none', fontVariantNumeric: 'tabular-nums', opacity: 0.75 }}
            >
              {progressClock(entry.at)}
            </time>
            <span
              data-run-activity-progress-text=""
              style={{ flex: '1 1 auto', minWidth: 0, overflowWrap: 'anywhere' }}
            >
              {progressEntryPhraseOf(entry, t)}
            </span>
          </li>
        ))}
      </ol>
    </section>
  )
}

/** One 28px ticket row: number, ellipsized title, state icon. Never a Worker name. */
function TicketRow({ ticket, t }: { readonly ticket: RunActivityTicket; readonly t: Translator }): ReactNode {
  return (
    <li
      data-run-activity-ticket={ticket.id}
      data-ticket-state={ticket.state}
      title={`${ticket.number} ${ticket.title}`}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        height: 28,
        minHeight: 28,
        maxHeight: 28,
        overflow: 'hidden',
        lineHeight: '20px',
        fontSize: 12,
      }}
    >
      <span data-run-activity-ticket-number="" style={{ flex: 'none', fontVariantNumeric: 'tabular-nums' }}>
        {ticket.number}
      </span>
      <span
        data-run-activity-ticket-title=""
        style={{ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
      >
        {ticket.title}
      </span>
      <span
        role="img"
        data-run-activity-ticket-state={ticket.state}
        aria-label={t(`activity.ticket.state.${ticket.state}`)}
        style={{ flex: 'none', display: 'inline-flex', alignItems: 'center' }}
      >
        <TicketStateIcon state={ticket.state} />
      </span>
    </li>
  )
}

function TicketStateIcon({ state }: { readonly state: RunActivityStatus }): ReactNode {
  let inner: ReactNode
  switch (state) {
    case 'running':
      inner = <circle cx="8" cy="8" r="3" fill="currentColor" />
      break
    case 'attention':
      inner = (
        <>
          <path d="M8 4.75V8.6" stroke="currentColor" strokeWidth="1.33" strokeLinecap="round" />
          <circle cx="8" cy="10.9" r="0.85" fill="currentColor" />
        </>
      )
      break
    case 'waiting':
      inner = <path d="M8 4.75V8.15L10.35 9.55" stroke="currentColor" strokeWidth="1.33" strokeLinecap="round" strokeLinejoin="round" />
      break
    case 'done':
      inner = <path d="M5.25 8.15L7.1 10L10.95 6.15" stroke="currentColor" strokeWidth="1.33" strokeLinecap="round" strokeLinejoin="round" />
      break
    case 'failed':
      inner = <path d="M5.75 5.75L10.25 10.25M10.25 5.75L5.75 10.25" stroke="currentColor" strokeWidth="1.33" strokeLinecap="round" />
      break
    case 'canceled':
      inner = <path d="M5.4 5.4L10.6 10.6" stroke="currentColor" strokeWidth="1.33" strokeLinecap="round" />
      break
    case 'inactive':
    default:
      inner = <path d="M5.35 8H10.65" stroke="currentColor" strokeWidth="1.33" strokeLinecap="round" />
      break
  }
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      data-ticket-state-icon={state}
      style={{ display: 'block', flex: 'none' }}
    >
      <circle cx="8" cy="8" r="6.333" stroke="currentColor" strokeWidth="1.333" />
      {inner}
    </svg>
  )
}

type StopPhase = 'idle' | 'armed' | 'stopping' | 'requested' | 'failed'

interface RunStopControlProps {
  readonly run: RunActivityRun
  readonly sessionId: string
  readonly workspace: string
  readonly stopRun: (sessionId: string | undefined, request: WorkspaceRunActivityRequest) => Promise<unknown>
  readonly t: Translator
}

/**
 * Explicit stop control of the expanded run body. Two presses are required
 * (the first arms, the second sends); the mode radios reuse `superagent_run`'s
 * soft / hard stop semantics. The panel's own row stop button is the soft
 * stop through the same command.
 */
function RunStopControl({ run, sessionId, workspace, stopRun, t }: RunStopControlProps): ReactNode {
  const [mode, setMode] = useState<'soft' | 'hard'>('soft')
  const [phase, setPhase] = useState<StopPhase>('idle')
  const [notice, setNotice] = useState<string | undefined>(undefined)

  useEffect(() => {
    setPhase('idle')
    setNotice(undefined)
  }, [run.id])

  if (!STOPPABLE_RUN_STATUSES.has(run.runStatus)) return null

  const press = (): void => {
    if (phase === 'stopping') return
    if (phase !== 'armed') {
      setPhase('armed')
      setNotice(undefined)
      return
    }
    setPhase('stopping')
    void (async () => {
      try {
        const value = await stopRun(sessionId, {
          action: 'stop',
          feature: run.feature,
          ...(workspace === '' ? {} : { workspace }),
          mode,
        })
        if (stopAccepted(value)) {
          setPhase('requested')
          setNotice(stopMessageOf(value) ?? t('activity.stop.requested'))
        } else {
          setPhase('failed')
          setNotice(t('activity.stop.failed'))
        }
      } catch (error) {
        setPhase('failed')
        setNotice(error instanceof Error && error.message !== '' ? error.message : t('activity.stop.failed'))
      }
    })()
  }

  return (
    <div
      data-run-activity-stop-control={run.id}
      style={{ marginTop: 6, paddingTop: 6, borderTop: '1px solid var(--dsw-alias-border-l2)', fontSize: 12 }}
    >
      <fieldset style={{ border: 'none', padding: 0, margin: '0 0 6px', display: 'flex', gap: 10, alignItems: 'center' }}>
        <legend style={{ padding: 0, marginRight: 6 }}>{t('activity.stop.mode')}</legend>
        <label style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
          <input
            type="radio"
            name={`run-activity-stop-mode-${run.id}`}
            value="soft"
            checked={mode === 'soft'}
            disabled={phase === 'stopping'}
            onChange={() => { setMode('soft'); setPhase('idle') }}
          />
          <span>{t('activity.stop.soft')}</span>
        </label>
        <label style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
          <input
            type="radio"
            name={`run-activity-stop-mode-${run.id}`}
            value="hard"
            checked={mode === 'hard'}
            disabled={phase === 'stopping'}
            onChange={() => { setMode('hard'); setPhase('idle') }}
          />
          <span>{t('activity.stop.hard')}</span>
        </label>
      </fieldset>
      <button
        type="button"
        data-run-activity-stop=""
        data-stop-state={phase}
        aria-label={t('activity.stop.aria', { feature: run.feature })}
        disabled={phase === 'stopping'}
        onClick={press}
      >
        {phase === 'armed'
          ? t('activity.stop.confirm')
          : phase === 'stopping'
            ? t('activity.stop.stopping')
            : t('activity.stop.button')}
      </button>
      {notice === undefined
        ? null
        : <div data-run-activity-stop-notice="" style={{ marginTop: 4 }}>{notice}</div>}
    </div>
  )
}

/**
 * Re-export the pure status helpers used by this module so tests and the
 * generated declaration keep the same names as the shared contract.
 */
export { runActivityStatusOf, ticketActivityStatusOf }
