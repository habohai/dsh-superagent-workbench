/**
 * Callback consumer and handler for needs-human Feishu interactive cards
 * (needs-human-notifications/06).
 *
 * The Host keeps one persistent `lark-cli event consume card.action.trigger
 * --as bot` subprocess. stderr must print the ready marker
 * (`[event] ready event_key=card.action.trigger`) before the consumer is
 * considered usable; stdout is NDJSON, one callback per line. When the child
 * exits, the consumer reconnects with exponential backoff; a fatal
 * configuration error ("not subscribed" / "app has no published version")
 * stops the retry loop so the sender can fall back to 04 Markdown.
 *
 * A callback is accepted only when:
 *   - the event type is `card.action.trigger`, the action is a button and
 *     `action_value.kind` is `superagent-needs-human`;
 *   - the actionId exists in the state written after the card was sent, has
 *     not been consumed, is not expired, and its recorded chatId equals the
 *     callback chat_id which is itself in notify.larkCli.chatAllowlist;
 *   - neither its actionId nor its event_id was already consumed.
 *
 * The claim (actionId + event_id + injected/cardUpdated facts) is persisted
 * atomically through NotificationStore.run BEFORE sessionController.prompt is
 * called, so a redelivered callback can never inject twice. The prompt is
 * `mode: 'queue'` into the recorded Portfolio Controller Session and carries
 * the complete choice semantics plus the clicking operator_id for audit. The
 * callback does NOT change any ticket, grant or run state. The delayed card
 * update uses the callback token through
 * `lark-cli api POST /open-apis/interactive/v1/card/update --as bot`; a failed
 * update only logs one warning and never rolls back a successful injection.
 */

import { randomUUID } from 'node:crypto'
import type { Readable, Writable } from 'node:stream'
import {
  invokeLarkCli,
} from './notification-card.js'
import type { FeishuCardJson } from './notification-card.js'
import { NEEDS_HUMAN_CARD_ACTION_KIND } from './notification-card.js'
import { NOTIFICATION_CARD_CHOICES } from './notification-store.js'
import type {
  NotificationCardActionRecord,
  NotificationCardChoice,
  NotificationStore,
} from './notification-store.js'

/** EventKey the persistent consumer subscribes to. */
export const NEEDS_HUMAN_CARD_CALLBACK_EVENT_TYPE = 'card.action.trigger'

/** Host service name of the consumer (`ctx.get(...)`). */
export const NEEDS_HUMAN_CARD_CALLBACK_SERVICE_NAME = 'superagentNotifyCardCallback'

/** stdout NDJSON / stderr ready-marker parsing constants. */
export const NEEDS_HUMAN_CARD_CONSUMER_READY_MARKER = '[event] ready event_key=card.action.trigger'

const CONSUMER_TERMINATION_GRACE_MS = 2_000
const DEFAULT_RECONNECT_BASE_MS = 400
const DEFAULT_RECONNECT_MAX_MS = 30_000
const MAX_RECONNECT_EXPONENT = 8

/** The normalized callback fields one card button click carries. */
export interface NeedsHumanCardCallbackEvent {
  eventId: string
  chatId: string
  operatorId: string
  actionId: string
  choice: NotificationCardChoice
  token?: string
  messageId?: string
  actionTag?: string
  timestamp?: string
}

/** Result of parsing one NDJSON stdout line. */
export type NeedsHumanCardCallbackParseResult =
  | { ok: true; event: NeedsHumanCardCallbackEvent }
  | { ok: false; reason: string }

/**
 * Parse one callback payload (flat lark-cli output or a V2 `{header,event}`
 * envelope) and accept it only when it is a needs-human card button action.
 * This is a pure shape/kind check; actionId / chat validation happens against
 * persisted state in the handler.
 */
export function parseNeedsHumanCardCallback(raw: unknown): NeedsHumanCardCallbackParseResult {
  if (!isRecord(raw)) return { ok: false, reason: 'the callback payload is not an object' }
  const header = isRecord(raw.header) ? raw.header : undefined
  const inner = isRecord(raw.event) ? raw.event : raw
  const type = firstString(inner.type) ?? firstString(header?.event_type) ?? firstString(header?.type)
  if (type !== NEEDS_HUMAN_CARD_CALLBACK_EVENT_TYPE) {
    return { ok: false, reason: 'the callback event type is not card.action.trigger' }
  }
  const eventId = firstString(inner.event_id) ?? firstString(header?.event_id)
  if (eventId === undefined) return { ok: false, reason: 'the callback has no event_id' }
  const operatorId = firstString(inner.operator_id)
    ?? (isRecord(inner.operator) ? firstString(inner.operator.operator_id) ?? firstString(inner.operator.open_id) : undefined)
  if (operatorId === undefined) return { ok: false, reason: 'the callback has no operator_id' }
  const chatId = firstString(inner.chat_id)
  if (chatId === undefined) return { ok: false, reason: 'the callback has no chat_id' }
  const actionTag = firstString(inner.action_tag)
  if (actionTag !== undefined && actionTag !== 'button') {
    return { ok: false, reason: `the callback is a ${actionTag} action, not a button` }
  }
  let value: unknown = inner.action_value
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown
    } catch {
      return { ok: false, reason: 'action_value is not valid JSON' }
    }
  }
  if (!isRecord(value)) return { ok: false, reason: 'the callback has no action_value object' }
  if (value.kind !== NEEDS_HUMAN_CARD_ACTION_KIND) {
    return { ok: false, reason: 'action_value.kind is not superagent-needs-human' }
  }
  const actionId = firstString(value.actionId)
  if (actionId === undefined) return { ok: false, reason: 'action_value has no actionId' }
  const choice = value.choice
  if (typeof choice !== 'string' || !(NOTIFICATION_CARD_CHOICES as readonly string[]).includes(choice)) {
    return { ok: false, reason: 'action_value.choice is not act, decline or hold' }
  }
  const token = firstString(inner.token)
  const messageId = firstString(inner.message_id)
  const timestamp = firstString(inner.timestamp)
  return {
    ok: true,
    event: {
      eventId,
      chatId,
      operatorId,
      actionId,
      choice: choice as NotificationCardChoice,
      ...(token === undefined ? {} : { token }),
      ...(messageId === undefined ? {} : { messageId }),
      ...(actionTag === undefined ? {} : { actionTag }),
      ...(timestamp === undefined ? {} : { timestamp }),
    },
  }
}

/** A minimal queue-mode prompt request (the Host brands the ids at its seam). */
export interface NeedsHumanCardPromptRequest {
  requestId: string
  sessionId: string
  mode: 'queue'
  content: readonly { type: 'text'; text: string }[]
}

/** The structural subset of `ctx.sessionController` the handler uses. */
export interface NeedsHumanCardSessionController {
  prompt(request: NeedsHumanCardPromptRequest, signal: AbortSignal): Promise<unknown>
}

/** Outcome of one delayed card update call. */
export interface NeedsHumanCardUpdateResult {
  updated: boolean
  detail?: string
}

/** Delayed card updater; the Host builds it over lark-cli. */
export type NeedsHumanCardUpdater = (input: {
  token: string
  card: FeishuCardJson
  operatorId: string
}) => Promise<NeedsHumanCardUpdateResult> | NeedsHumanCardUpdateResult

/** Dependencies of the callback handler. */
export interface NeedsHumanCardCallbackHandlerDeps {
  store: NotificationStore
  /** notify.larkCli.chatAllowlist at callback time. */
  chatAllowlist: readonly string[]
  sessionController: NeedsHumanCardSessionController
  /** Resolve the Portfolio Controller Session id at click time. */
  controllerSessionId: () => Promise<string | undefined> | string | undefined
  updateCard: NeedsHumanCardUpdater
  now?: () => number
  warn?: (message: string, detail?: unknown) => void
  /** Injectable request-id factory for tests. */
  newRequestId?: () => string
}

/** What one callback did, for logging and tests. */
export type NeedsHumanCardCallbackOutcome =
  | { outcome: 'ignored'; reason: string; actionId?: string; eventId?: string }
  | { outcome: 'failed'; reason: string; actionId?: string; eventId?: string }
  | {
    outcome: 'injected'
    actionId: string
    eventId: string
    choice: NotificationCardChoice
    cardUpdated: boolean
  }

/** The callback handler the consumer feeds every stdout JSON line to. */
export interface NeedsHumanCardCallbackHandler {
  handleEvent(raw: unknown): Promise<NeedsHumanCardCallbackOutcome>
}

type ClaimResult =
  | { kind: 'claimed'; record: NotificationCardActionRecord }
  | { kind: 'ignored'; reason: string }

/**
 * Build the needs-human card callback handler.
 *
 * The deps are all explicit Host seams: the durable NotificationStore, the
 * real sessionController prompt, the controller-session reader and the
 * lark-cli card updater. `now`, `warn` and `newRequestId` are injectable for
 * tests. The handler never throws.
 */
export function createNeedsHumanCardCallbackHandler(
  deps: NeedsHumanCardCallbackHandlerDeps,
): NeedsHumanCardCallbackHandler {
  const warn = deps.warn ?? (() => undefined)
  const now = deps.now ?? (() => Date.now())
  const allowlist = new Set(
    deps.chatAllowlist
      .filter((entry): entry is string => typeof entry === 'string')
      .map(entry => entry.trim())
      .filter(entry => entry !== ''),
  )

  const ignored = (
    event: NeedsHumanCardCallbackEvent | undefined,
    reason: string,
  ): NeedsHumanCardCallbackOutcome => {
    warn(
      `superagent-workbench: ignored a Feishu card callback (${reason})`
        + `${event === undefined ? '' : ` for action ${event.actionId} event ${event.eventId}`}.`,
    )
    return {
      outcome: 'ignored',
      reason,
      ...(event === undefined ? {} : { actionId: event.actionId, eventId: event.eventId }),
    }
  }

  async function handleEvent(raw: unknown): Promise<NeedsHumanCardCallbackOutcome> {
    try {
      const parsed = parseNeedsHumanCardCallback(raw)
      if (!parsed.ok) return ignored(undefined, parsed.reason)
      const event = parsed.event

      if (!allowlist.has(event.chatId)) return ignored(event, 'chat-not-allowed')

      let claim: ClaimResult
      try {
        claim = await deps.store.run((state): ClaimResult => {
          const record = state.cardActions[event.actionId]
          if (record === undefined) return { kind: 'ignored', reason: 'unknown-action' }
          if (record.consumed !== undefined) return { kind: 'ignored', reason: 'action-already-consumed' }
          if (Object.values(state.cardActions).some(
            other => other.consumed?.eventId === event.eventId,
          )) {
            return { kind: 'ignored', reason: 'event-already-consumed' }
          }
          if (record.chatId !== event.chatId) return { kind: 'ignored', reason: 'chat-does-not-match-action' }
          const expiresAt = Date.parse(record.expiresAt)
          if (!Number.isFinite(expiresAt) || expiresAt <= now()) {
            return { kind: 'ignored', reason: 'expired-action' }
          }
          if (typeof record.choiceSemantics[event.choice] !== 'string') {
            return { kind: 'ignored', reason: 'unknown-choice' }
          }
          record.consumed = {
            eventId: event.eventId,
            choice: event.choice,
            operatorId: event.operatorId,
            at: new Date(now()).toISOString(),
            ...(event.messageId === undefined ? {} : { messageId: event.messageId }),
            injected: false,
            cardUpdated: false,
          }
          return { kind: 'claimed', record: structuredClone(record) }
        })
      } catch (error) {
        warn(`superagent-workbench: claiming a needs-human card callback failed: ${errorText(error)}`)
        return { outcome: 'failed', reason: 'claim-failed', actionId: event.actionId, eventId: event.eventId }
      }
      if (claim.kind === 'ignored') return ignored(event, claim.reason)
      const record = claim.record

      let sessionId: string | undefined
      try {
        sessionId = await deps.controllerSessionId()
      } catch (error) {
        warn(`superagent-workbench: reading the Portfolio Controller Session for a card callback failed: ${errorText(error)}`)
      }
      if (typeof sessionId !== 'string' || sessionId.trim() === '') {
        warn(
          'superagent-workbench: the needs-human card choice was recorded but could not be injected because '
            + 'no Portfolio Controller Session is recorded.',
        )
        return { outcome: 'failed', reason: 'no-controller-session', actionId: event.actionId, eventId: event.eventId }
      }

      const text = buildNeedsHumanCardChoiceMessage(record, event)
      try {
        await deps.sessionController.prompt({
          requestId: deps.newRequestId?.() ?? randomUUID(),
          sessionId: sessionId.trim(),
          mode: 'queue',
          content: [{ type: 'text', text }],
        }, new AbortController().signal)
      } catch (error) {
        warn(
          `superagent-workbench: injecting the needs-human card choice for action ${event.actionId} into the `
            + `Portfolio Controller Session failed: ${errorText(error)}. The action stays consumed.`,
        )
        return { outcome: 'failed', reason: 'injection-failed', actionId: event.actionId, eventId: event.eventId }
      }

      try {
        await deps.store.run((state) => {
          const current = state.cardActions[event.actionId]
          if (current?.consumed?.eventId === event.eventId) current.consumed.injected = true
        })
      } catch (error) {
        warn(
          `superagent-workbench: the needs-human card choice for action ${event.actionId} was injected but `
            + `recording that fact failed: ${errorText(error)}.`,
        )
      }

      let cardUpdated = false
      if (event.token === undefined) {
        warn(
          `superagent-workbench: the card callback for action ${event.actionId} carried no token; the choice was `
            + 'injected but the card was not updated.',
        )
      } else {
        const card = renderNeedsHumanCardSelected(record, {
          choice: event.choice,
          operatorId: event.operatorId,
          at: new Date(now()).toISOString(),
        })
        try {
          const result = await deps.updateCard({ token: event.token, card, operatorId: event.operatorId })
          cardUpdated = result.updated === true
          if (!cardUpdated) {
            warn(
              `superagent-workbench: updating the selected needs-human card for action ${event.actionId} failed: `
                + `${result.detail ?? 'unknown error'}. The choice was already injected.`,
            )
          }
        } catch (error) {
          warn(
            `superagent-workbench: updating the selected needs-human card for action ${event.actionId} threw: `
              + `${errorText(error)}. The choice was already injected.`,
          )
        }
      }
      if (cardUpdated) {
        try {
          await deps.store.run((state) => {
            const current = state.cardActions[event.actionId]
            if (current?.consumed?.eventId === event.eventId) current.consumed.cardUpdated = true
          })
        } catch (error) {
          warn(
            `superagent-workbench: the selected needs-human card was updated but recording that fact failed: `
              + `${errorText(error)}.`,
          )
        }
      }
      return {
        outcome: 'injected',
        actionId: event.actionId,
        eventId: event.eventId,
        choice: event.choice,
        cardUpdated,
      }
    } catch (error) {
      warn(`superagent-workbench: handling a needs-human card callback failed: ${errorText(error)}`)
      return { outcome: 'failed', reason: 'callback-handling-failed' }
    }
  }

  return { handleEvent }
}

/**
 * Build the controller-session user message for one accepted choice.
 *
 * It carries the feature, the ticket / event item, both the choice label and
 * its raw choice key, the COMPLETE recorded semantics and the clicking
 * operator_id. It is phrased as the user's own selection so the controller
 * treats it exactly like a person replying with that option in the session.
 */
export function buildNeedsHumanCardChoiceMessage(
  record: NotificationCardActionRecord,
  event: Pick<NeedsHumanCardCallbackEvent, 'choice' | 'operatorId' | 'eventId' | 'chatId' | 'messageId'>,
): string {
  const zh = record.language === 'zh'
  const label = record.choiceLabels[event.choice]
  const semantics = record.choiceSemantics[event.choice]
  const audit = [
    `operator_id=${event.operatorId}`,
    `event_id=${event.eventId}`,
    `actionId=${record.actionId}`,
    `stateVersion=${record.stateVersion}`,
    `chat_id=${event.chatId}`,
    ...(event.messageId === undefined ? [] : [`message_id=${event.messageId}`]),
  ].join('; ')
  if (zh) {
    const item = record.itemKind === 'ticket'
      ? `票 ${record.ticketId ?? record.itemLabel}`
      : `事件 ${record.itemLabel}`
    return [
      '[Superagent 飞书卡片选择]',
      `我在飞书通知卡片上选择了「${label}」（choice=${event.choice}）。请按这个选择继续处理。`,
      `feature：${record.feature}`,
      `事项：${item}`,
      `选项含义：${semantics}`,
      `审计：${audit}`,
    ].join('\n')
  }
  const item = record.itemKind === 'ticket'
    ? `ticket ${record.ticketId ?? record.itemLabel}`
    : `event ${record.itemLabel}`
  return [
    '[Superagent Feishu card choice]',
    `I chose "${label}" (choice=${event.choice}) on the Feishu notification card. Please continue with this choice.`,
    `feature: ${record.feature}`,
    `item: ${item}`,
    `What this choice means: ${semantics}`,
    `Audit: ${audit}`,
  ].join('\n')
}

/**
 * Render the card update shown after a valid click: the chosen option is
 * named, the recorded semantics are repeated and all three buttons are
 * disabled. `open_ids` (Card 1.0 delayed-update requirement) limits the
 * update to the clicking operator.
 */
export function renderNeedsHumanCardSelected(
  record: NotificationCardActionRecord,
  selection: { choice: NotificationCardChoice; operatorId: string; at: string },
): FeishuCardJson {
  const zh = record.language === 'zh'
  const label = record.choiceLabels[selection.choice]
  const body = zh
    ? `**已选择：** ${label}（${record.itemLabel}）\n${record.choiceSemantics[selection.choice]}\n\n`
      + `operator_id：\`${selection.operatorId}\` · ${selection.at}\n`
      + '这张卡片的按钮已禁用；同一个选择不会重复注入总控会话。'
    : `**Selected:** ${label} (${record.itemLabel})\n${record.choiceSemantics[selection.choice]}\n\n`
      + `operator_id: \`${selection.operatorId}\` · ${selection.at}\n`
      + "This card's buttons are disabled; the same choice will not be injected into the controller session again."
  const actions = NOTIFICATION_CARD_CHOICES.map(choice => ({
    tag: 'button',
    text: {
      tag: 'plain_text',
      content: choice === selection.choice ? `✓ ${record.choiceLabels[choice]}` : record.choiceLabels[choice],
    },
    type: choice === 'act' ? 'primary' : choice === 'decline' ? 'danger' : 'default',
    disabled: true,
    value: { kind: NEEDS_HUMAN_CARD_ACTION_KIND, actionId: record.actionId, choice },
  }))
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: 'grey', title: { tag: 'plain_text', content: record.title } },
    elements: [
      { tag: 'markdown', content: body },
      { tag: 'action', actions },
    ],
    open_ids: [selection.operatorId],
  }
}

/** Dependencies of {@link createLarkCliCardUpdater}. */
export interface LarkCliCardUpdaterDeps {
  subprocess: import('./notification-lark.js').NotifySubprocessRuntime
  command?: string
  profile?: string
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}

/**
 * Build the delayed card updater that runs
 * `lark-cli api POST /open-apis/interactive/v1/card/update --as bot --data -`
 * with `{ token, card }` on stdin. A failed call is a value (`updated:false`),
 * never an exception: the handler logs a warning and keeps the injection.
 */
export function createLarkCliCardUpdater(deps: LarkCliCardUpdaterDeps): NeedsHumanCardUpdater {
  const command = typeof deps.command === 'string' && deps.command.trim() !== ''
    ? deps.command.trim()
    : 'lark-cli'
  const profile = typeof deps.profile === 'string' ? deps.profile.trim() : ''
  return async ({ token, card }) => {
    const outcome = await invokeLarkCli({
      subprocess: deps.subprocess,
      argv: [
        command,
        ...(profile === '' ? [] : ['--profile', profile]),
        'api',
        'POST',
        '/open-apis/interactive/v1/card/update',
        '--as',
        'bot',
        '--data',
        '-',
      ],
      stdin: JSON.stringify({ token, card }),
      ...(deps.cwd === undefined ? {} : { cwd: deps.cwd }),
      ...(deps.env === undefined ? {} : { env: deps.env }),
      ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
    })
    if (outcome.ok) return { updated: true }
    return { updated: false, detail: outcome.detail ?? outcome.code ?? 'the card update call failed' }
  }
}

/* -------------------------------------------------------------------------- */
/* Persistent event consume subprocess                                        */
/* -------------------------------------------------------------------------- */

/** One stdout/stderr-capable handle from `ctx.subprocess.spawn`. */
export interface CardCallbackSubprocessHandle {
  readonly stdout?: Readable | null
  readonly stderr?: Readable | null
  readonly stdin?: Writable | null
  readonly done: Promise<{ exitCode: number | null; signal?: string | null }>
  terminate(): void
}

/** Structural subset of `ctx.subprocess` the persistent consumer needs. */
export interface CardCallbackSubprocessRuntime {
  spawn(spec: {
    argv: readonly string[]
    cwd: string
    stdio: { stdin: 'pipe'; stdout: 'pipe'; stderr: 'pipe' }
    graceMs: number
    signal?: AbortSignal
    env?: NodeJS.ProcessEnv
  }): CardCallbackSubprocessHandle
}

/** Dependencies of the persistent card callback consumer. */
export interface NeedsHumanCardCallbackConsumerDeps {
  subprocess: CardCallbackSubprocessRuntime
  handler: NeedsHumanCardCallbackHandler
  command?: string
  profile?: string
  cwd?: string
  env?: NodeJS.ProcessEnv
  reconnectBaseMs?: number
  reconnectMaxMs?: number
  warn?: (message: string, detail?: unknown) => void
}

/** Observable state of the consumer (tests and diagnostics). */
export interface NeedsHumanCardCallbackConsumerState {
  started: boolean
  stopped: boolean
  ready: boolean
  fatal: boolean
  attempts: number
}

/**
 * The persistent `lark-cli event consume card.action.trigger --as bot`
 * consumer.
 *
 * Readiness is set only after the ready marker arrived on stderr. Every stdout
 * line is parsed as JSON and handed to the callback handler in arrival order
 * (the queue is serialized so two clicks cannot both claim one action). On exit
 * it reconnects with exponential backoff unless stopped or a fatal
 * "not subscribed / app has no published version" message was seen.
 */
export class NeedsHumanCardCallbackConsumer implements NeedsHumanCardCallbackConsumer {
  private readonly subprocess: CardCallbackSubprocessRuntime
  private readonly handler: NeedsHumanCardCallbackHandler
  private readonly command: string
  private readonly profile: string
  private readonly cwd: string
  private readonly env: NodeJS.ProcessEnv | undefined
  private readonly reconnectBaseMs: number
  private readonly reconnectMaxMs: number
  private readonly warn: (message: string, detail?: unknown) => void

  private started = false
  private stopped = false
  private ready = false
  private fatal = false
  private attempts = 0
  private handle: CardCallbackSubprocessHandle | undefined
  private attemptAbort: AbortController | undefined
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private queue: Promise<void> = Promise.resolve()

  /** @param deps - subprocess seam, handler and reconnect settings. */
  constructor(deps: NeedsHumanCardCallbackConsumerDeps) {
    this.subprocess = deps.subprocess
    this.handler = deps.handler
    this.command = typeof deps.command === 'string' && deps.command.trim() !== ''
      ? deps.command.trim()
      : 'lark-cli'
    this.profile = typeof deps.profile === 'string' ? deps.profile.trim() : ''
    this.cwd = deps.cwd ?? process.cwd()
    this.env = deps.env
    this.reconnectBaseMs = positiveMs(deps.reconnectBaseMs, DEFAULT_RECONNECT_BASE_MS)
    this.reconnectMaxMs = positiveMs(deps.reconnectMaxMs, DEFAULT_RECONNECT_MAX_MS)
    this.warn = deps.warn ?? (() => undefined)
  }

  /** Start the first consume attempt (idempotent). */
  start(): void {
    if (this.started || this.stopped) return
    this.started = true
    this.launch()
  }

  /** Stop the child and cancel any pending reconnect; never throws. */
  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.ready = false
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
    const handle = this.handle
    this.handle = undefined
    try {
      this.attemptAbort?.abort()
    } catch {
      // The provider also terminates when the abort listener runs.
    }
    this.attemptAbort = undefined
    try {
      handle?.stdin?.end()
    } catch {
      // Best effort: terminate() below still asks the provider to stop it.
    }
    try {
      handle?.terminate()
    } catch {
      // The child may already be gone.
    }
  }

  /** True only after the current child printed its ready marker. */
  isReady(): boolean {
    return this.ready
  }

  state(): NeedsHumanCardCallbackConsumerState {
    return {
      started: this.started,
      stopped: this.stopped,
      ready: this.ready,
      fatal: this.fatal,
      attempts: this.attempts,
    }
  }

  private commandArgs(): string[] {
    return [
      this.command,
      ...(this.profile === '' ? [] : ['--profile', this.profile]),
      'event',
      'consume',
      NEEDS_HUMAN_CARD_CALLBACK_EVENT_TYPE,
      '--as',
      'bot',
    ]
  }

  private launch(): void {
    if (this.stopped || this.fatal) return
    this.ready = false
    const abort = new AbortController()
    this.attemptAbort = abort
    let handle: CardCallbackSubprocessHandle
    try {
      handle = this.subprocess.spawn({
        argv: this.commandArgs(),
        cwd: this.cwd,
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
        graceMs: CONSUMER_TERMINATION_GRACE_MS,
        signal: abort.signal,
        ...(this.env === undefined ? {} : { env: this.env }),
      })
    } catch (error) {
      this.attemptEnded(`could not start lark-cli event consume: ${errorText(error)}`)
      return
    }
    this.handle = handle

    attachLineReader(handle.stderr, (line) => this.readStderrLine(line))
    attachLineReader(handle.stdout, (line) => this.readStdoutLine(line))
    handle.done.then(
      (outcome) => {
        const detail = outcome.exitCode === null
          ? `signal ${outcome.signal ?? 'unknown'}`
          : `exit code ${outcome.exitCode}`
        this.attemptEnded(`lark-cli event consume exited (${detail})`)
      },
      (error: unknown) => {
        this.attemptEnded(`lark-cli event consume failed: ${errorText(error)}`)
      },
    )
  }

  private readStderrLine(line: string): void {
    if (this.stopped) return
    if (line.includes(NEEDS_HUMAN_CARD_CONSUMER_READY_MARKER)) {
      this.ready = true
      this.attempts = 0
      return
    }
    if (isFatalCallbackError(line) && !this.fatal) {
      // The Feishu console either has not subscribed card.action.trigger or
      // has no published app version. Retrying cannot fix that; stop so the
      // sender takes the 04 Markdown fallback.
      this.fatal = true
      this.ready = false
      this.warn(
        `superagent-workbench: lark-cli event consume card.action.trigger is unavailable: ${line.trim()}. `
          + 'Needs-human notifications fall back to the Markdown text with 1/2/3 options.',
      )
      const handle = this.handle
      try {
        handle?.stdin?.end()
      } catch {
        // The provider's terminate() call below also stops the child.
      }
      try {
        handle?.terminate()
      } catch {
        // The child may already be gone.
      }
    }
  }

  private readStdoutLine(line: string): void {
    if (this.stopped) return
    let payload: unknown
    try {
      payload = JSON.parse(line) as unknown
    } catch {
      this.warn('superagent-workbench: ignored a non-JSON line from lark-cli event consume.')
      return
    }
    this.queue = this.queue.then(async () => {
      if (this.stopped) return
      try {
        await this.handler.handleEvent(payload)
      } catch (error) {
        this.warn(`superagent-workbench: the card callback handler threw: ${errorText(error)}`)
      }
    })
  }

  private attemptEnded(detail: string): void {
    const handle = this.handle
    this.handle = undefined
    this.ready = false
    this.attemptAbort = undefined
    if (this.stopped || this.fatal) return
    this.warn(
      `superagent-workbench: ${detail}; reconnecting the needs-human card callback consumer`
        + (this.attempts === 0 ? '.' : ` (attempt ${this.attempts + 1}).`),
    )
    void handle
    this.scheduleRetry()
  }

  private scheduleRetry(): void {
    if (this.stopped || this.fatal) return
    const exponent = Math.min(this.attempts, MAX_RECONNECT_EXPONENT)
    const delay = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * (2 ** exponent))
    this.attempts += 1
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      this.launch()
    }, delay)
    // A pending reconnect should never keep the Host process alive on its own.
    this.retryTimer.unref?.()
  }
}

/** Build the persistent card callback consumer. */
export function createNeedsHumanCardCallbackConsumer(
  deps: NeedsHumanCardCallbackConsumerDeps,
): NeedsHumanCardCallbackConsumer {
  return new NeedsHumanCardCallbackConsumer(deps)
}

/** A fatal Feishu console configuration error (retrying cannot fix it). */
function isFatalCallbackError(line: string): boolean {
  return /not subscribed/iu.test(line) || /app has no published version/iu.test(line)
}

/** Push complete lines of a Readable to `onLine`; tolerate partial chunks. */
function attachLineReader(stream: Readable | null | undefined, onLine: (line: string) => void): void {
  if (stream === null || stream === undefined) return
  let buffer = ''
  stream.setEncoding('utf8')
  stream.on('data', (chunk: string | Buffer) => {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    for (;;) {
      const index = buffer.indexOf('\n')
      if (index < 0) break
      const line = buffer.slice(0, index).replace(/\r$/u, '')
      buffer = buffer.slice(index + 1)
      if (line.trim() !== '') onLine(line)
    }
  })
  stream.on('end', () => {
    const line = buffer.replace(/\r$/u, '')
    buffer = ''
    if (line.trim() !== '') onLine(line)
  })
}

function positiveMs(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function firstString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
