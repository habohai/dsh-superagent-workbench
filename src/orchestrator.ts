/**
 * Run Orchestrator Sessions: one child Agent Session per run grant.
 *
 * The Portfolio Controller authorizes one run and delegates it to a fresh
 * child Agent Session (the orchestrator). The
 * orchestrator calls the SAME `superagent_run` Host loop under the grant; the
 * Domain Lead returns immediately and can keep talking to the human.
 *
 * A run orchestrator dispatches Workers, integrates their results and owns this
 * feature's overall review — scheduling belongs to the Portfolio Controller.
 * It holds run / task packet / Worker / review tools and read-only tools. It
 * may use `superagent_review` only for status, record (findings text, never
 * findingTasks) and auxiliary; it never creates tickets, changes acceptance
 * criteria, writes confirmed Context authority, closes external issues, or
 * changes a permission boundary. This module owns the durable identity of
 * that role: its naming rule, its prompt, its tool whitelist, the grant-root
 * Workspace binding it is allowed to use, and the derived `need-you` failure
 * rows.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm/types'
import { SessionId } from '@deepseek-ai/dsh-session'
import { delegationDepthOf } from '@deepseek-ai/dsh-subagent'
import type { ToolGuardDenial } from '@deepseek-ai/dsh-tools'
import { WorkspaceOperationError } from './workspace-operations.js'
import type { WorkspaceOperations, WorkspaceResult } from './workspace-operations.js'
import type { WorkspaceRunTaskPlan } from './workspace-run-operations.js'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { agentModelOptions } from './agent-model.js'
import { orchestratorActivationLabel } from './subagent-labels.js'
import { RunGrantStore } from './run-grant.js'
import type { RunGrantRecord } from './run-grant.js'
import { WorkspaceRunStore } from './workspace-run.js'
import type { WorkspaceRunRecord, WorkspaceRunState } from './workspace-run.js'
import { notifyFeatureChanged } from './notification-observer.js'
import {
  buildSessionNotificationCard,
  createSessionNotificationMessage,
  createSubagentSessionNotificationDeliverer,
  sessionNotificationText,
  SessionNotificationQueue,
} from './session-notifications.js'
import type {
  SessionNotificationCard,
  SessionNotificationDeliverer,
  SessionNotificationDelivery,
  SessionNotificationInput,
  SessionNotificationReadPointer,
  SessionNotificationValue,
} from './session-notifications.js'

/**
 * The Host subagent recursion budget an orchestrator needs: Portfolio Controller
 * (depth 0) -> orchestrator (depth 1) -> Worker (depth 2).
 */
export const ORCHESTRATOR_MIN_SUBAGENT_DEPTH = 2

/** Tools the orchestrator may call in addition to read-only tools. */
export const ORCHESTRATOR_PLUGIN_TOOLS = [
  'superagent_run',
  'superagent_task',
  'superagent_task_packet',
  'superagent_worker',
  'superagent_review',
] as const

/** The complete model-facing tool whitelist of a run orchestrator. */
export const ORCHESTRATOR_READ_ONLY_TOOLS = ['read', 'glob', 'grep'] as const

/** Every tool name an orchestrator session may call. */
export const ORCHESTRATOR_TOOL_ALLOWLIST = [
  ...ORCHESTRATOR_READ_ONLY_TOOLS,
  ...ORCHESTRATOR_PLUGIN_TOOLS,
] as const

/**
 * The workbench-owned DSH agent preset every session this plugin spawns is
 * composed under (the child preset declared in `cordis.patch.yml`).
 *
 * The preset's native tool root filters the model-facing tool list with its
 * `allow` list. CUA is deliberately absent: the CUA provider registers
 * `cua_run_code` for every Agent whose preset does not match, so inheriting
 * the parent's `standard` preset is exactly what leaked it into a child's
 * model request. Keep this id equal to the `config.id` of the
 * `preset-superagent-workbench-subagent` row in the bundle patch.
 */
export const WORKBENCH_SUBAGENT_AGENT_PRESET = 'superagent-workbench-subagent'

/** The small part of DSH's optional `agentPresets` service the workbench uses. */
export interface AgentPresetSelection {
  /** Rebind a live, not-yet-started Agent to another preset. */
  select(agent: Agent, agentPreset: string): Promise<string>
}

/**
 * Read DSH's optional `agentPresets` service without making it a hard
 * dependency: base-backed profiles without a preset roster must keep loading
 * the plugin, and their child spawns simply keep inheriting the parent's
 * composition. The workbench bundle patch enables the registry so the
 * workbench preset is normally always available.
 * @param ctx - Host context that may carry the service.
 * @returns the preset service, or undefined when this Host has none.
 */
export function agentPresetSelection(ctx: Context): AgentPresetSelection | undefined {
  const service = (ctx as unknown as { get(name: string): unknown }).get('agentPresets')
  if (service === null || typeof service !== 'object') return undefined
  if (typeof (service as { select?: unknown }).select !== 'function') return undefined
  return service as AgentPresetSelection
}

/**
 * The agent preset id a workbench child spawn should pass, when this Host can
 * compose presets at all. Without the service the previous inherited
 * composition is kept rather than making the spawn fail outright.
 * @param ctx - Host context.
 * @returns the workbench preset id, or undefined for a preset-less Host.
 */
export function workbenchSubagentAgentPreset(ctx: Context): string | undefined {
  return agentPresetSelection(ctx) === undefined ? undefined : WORKBENCH_SUBAGENT_AGENT_PRESET
}

/**
 * The four states a run orchestrator reports to the Session that authorized
 * it. The report is a state notification, not a new authorization.
 */
export const ORCHESTRATOR_REPORT_STATES = ['completed', 'need-human', 'waiting', 'failed'] as const

/** One of the four states a run orchestrator reports. */
export type OrchestratorReportState = (typeof ORCHESTRATOR_REPORT_STATES)[number]

/** The marker and state that open an orchestrator report message. */
export const ORCHESTRATOR_REPORT_PREFIX = 'SUPERAGENT_REPORT'

/** Plugin-unique message source of one Host-delivered orchestrator report. */
export const ORCHESTRATOR_REPORT_SOURCE_KIND = 'superagent-orchestrator-report' as const

/**
 * Source carried by every Host-delivered orchestrator report.
 *
 * The report is a Host notification card, so the source declares the
 * `notice` context form and a one-line account: DSH renders it as its
 * existing turn-trigger notification row instead of opaque content. `state`
 * and `grantId` stay on the source because the authorizing controller reads
 * the parsed state and grant from there without trusting the card prose.
 */
export interface OrchestratorReportSource {
  readonly kind: 'superagent-orchestrator-report'
  readonly form: 'notice'
  /** One-line account shown by the Host notification row. */
  readonly summary: string
  readonly state: OrchestratorReportState
  readonly grantId: string
}

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'superagent-orchestrator-report': OrchestratorReportSource
  }
}

/** One report parsed from an orchestrator's final answer. */
export interface OrchestratorReport {
  /** The reported state. */
  state: OrchestratorReportState
  /** Everything after the marker line, or an empty string when there is no more text. */
  detail: string
  /** The complete final-answer text the report was parsed from. */
  text: string
}

/**
 * Render the first line of one orchestrator report. The controller reads the
 * state from this line; the rest is free-form detail.
 * @param state - completed, need-human, waiting or failed.
 * @returns the `SUPERAGENT_REPORT <state>` line.
 */
export function orchestratorReportLine(state: OrchestratorReportState): string {
  return `${ORCHESTRATOR_REPORT_PREFIX} ${state}`
}

/** Decorations a model may put around the marker line (bullets, bold, code ticks). */
function cleanReportLine(line: string): string {
  return line
    .trim()
    .replace(/^[-*][ \t]+/u, '')
    .replace(/^\*\*/u, '')
    .replace(/\*\*$/u, '')
    .replace(/^`+/u, '')
    .replace(/`+$/u, '')
    .trim()
}

/**
 * Parse the `SUPERAGENT_REPORT <state>` line from an orchestrator's final
 * answer. The line must name one of `completed`, `need-human`, `waiting` or
 * `failed`; any trailing text on the line and every following line become the
 * free-form detail delivered with the report. A missing or malformed marker
 * returns undefined so the caller can record the need_you fallback.
 * @param text - the orchestrator's final-answer text.
 * @returns the parsed report, or undefined when no valid marker line is present.
 */
export function parseOrchestratorReport(text: string): OrchestratorReport | undefined {
  const normalized = text.replace(/\r\n?/gu, '\n')
  const lines = normalized.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = cleanReportLine(lines[index] ?? '')
    const match = /^SUPERAGENT_REPORT[ \t]+(completed|need-human|waiting|failed)(?:[ \t]+(.*))?$/u.exec(line)
    if (match === null) continue
    const state = match[1] as OrchestratorReportState
    const sameLine = (match[2] ?? '').trim()
    const rest = lines.slice(index + 1).join('\n').trim()
    const detail = [sameLine, rest].filter(part => part !== '').join('\n')
    return { state, detail, text: normalized.trim() }
  }
  return undefined
}

/**
 * Join the text blocks of a terminal assistant output.
 * @param output - the orchestrator's final assistant output.
 * @returns the text content, trimmed; an empty string when there is none.
 */
export function assistantOutputText(output: readonly ContentBlock[] | undefined): string {
  if (output === undefined) return ''
  return output
    .filter(block => block.type === 'text')
    .map(block => (block as { text: string }).text)
    .join('')
    .trim()
}

/**
 * Render the Host-delivered report message. It keeps the marker line first and
 * carries the Workspace, feature and grant so the authorizing Session can route
 * the report without trusting the orchestrator's prose.
 * @param report - the parsed report.
 * @param facts - authorizing run facts.
 * @returns the Host-delivered report text.
 */
export function renderOrchestratorReport(
  report: OrchestratorReport,
  facts: { workspace: string; feature: string; grantId: string },
): string {
  return [
    orchestratorReportLine(report.state),
    `workspace: ${facts.workspace}`,
    `feature: ${facts.feature}`,
    `grant: ${facts.grantId}`,
    report.detail.trim() === '' ? '(no further detail)' : report.detail.trim(),
  ].join('\n')
}

/**
 * Build the Host-delivered report message. It is a normal Host-authored user
 * message with a plugin-unique source, so it wakes the authorizing Session
 * without requiring the orchestrator to hold any messaging tool. The source
 * declares the `notice` form, which is what makes DSH show the row as a Host
 * notification card rather than opaque content.
 * @param text - the compact report card text.
 * @param source - state and grant facts recorded on the message source.
 * @returns a frozen user message carrying the plugin report source.
 */
export function createOrchestratorReportMessage(
  text: string,
  source: Omit<OrchestratorReportSource, 'kind' | 'form' | 'summary'>,
): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: ORCHESTRATOR_REPORT_SOURCE_KIND,
      form: 'notice',
      summary: boundContextSummary(`Host notification: orchestrator report ${source.state}`),
      ...source,
    },
  })
}


/** Notification kind of the fixed orchestrator's pre-grant standby prompt. */
export const ORCHESTRATOR_STANDBY_NOTIFICATION_KIND = 'orchestrator-standby' as const

/** Notification kind of the start instruction that wakes a fixed orchestrator under a grant. */
export const ORCHESTRATOR_START_NOTIFICATION_KIND = 'orchestrator-start' as const

/** Notification kind of the wake that continues a run suspended in waiting-integration. */
export const ORCHESTRATOR_INTEGRATION_WAKE_NOTIFICATION_KIND = 'orchestrator-integration-wake' as const

/** Notification kind of the waiting-review prompt and its post-turn fallback wake. */
export const ORCHESTRATOR_REVIEW_NOTIFICATION_KIND = 'orchestrator-review' as const

/** Notification kind of one Host-parsed orchestrator report. */
export const ORCHESTRATOR_REPORT_NOTIFICATION_KIND = 'orchestrator-report' as const

/** Prefix of the per-feature lane the shared notification queue merges on. */
export const ORCHESTRATOR_NOTIFICATION_LANE_PREFIX = 'orchestrator:' as const

/** The action each orchestrator notification asks of its recipient. */
const ORCHESTRATOR_NOTIFICATION_ACTIONS = {
  standby: 'standby',
  start: 'start',
  integrationWake: 'integration-wake',
  review: 'review',
  report: 'report',
} as const

/**
 * Queue lane of one feature's orchestrator chain.
 *
 * The lane is per feature, so two features never coalesce, while the action
 * and the run grant (the card's decision) keep different wakes apart: a newer
 * version of the SAME decision replaces the queued one, and a different
 * decision or action is never merged.
 * @param workspace - the Workspace root of the run.
 * @param feature - feature directory name under `.scratch/`.
 * @returns the shared notification lane of this feature's orchestrator chain.
 */
export function orchestratorNotificationLane(workspace: string, feature: string): string {
  return `${ORCHESTRATOR_NOTIFICATION_LANE_PREFIX}${workspace}#${feature}`
}

/**
 * Deterministic content fingerprint of the Host state a card was built from.
 * @param values - the state values the card names, in a fixed order.
 * @returns the SHA-256 hex digest carried as the card's `ver`.
 */
export function orchestratorNotificationVersion(
  values: readonly (string | number | boolean)[],
): string {
  return createHash('sha256').update(values.map(value => String(value)).join('\u0000')).digest('hex')
}

/** Read pointer to the run state every orchestrator card names. */
function orchestratorRunReadPointer(workspace: string, feature: string): SessionNotificationReadPointer {
  return { t: 'superagent_run', a: 'status', w: workspace, f: feature }
}

/**
 * Build the standby card of the fixed orchestrator Session.
 *
 * The Session is created at the feature's first finalisation, before any run
 * grant exists. The card is the Session's whole initial matter: it names the
 * role and the workspace, and its next step is the one instruction that
 * matters then — wait, call nothing, start no run.
 * @param input - Workspace and feature identity.
 * @returns the actionable standby notification facts.
 */
export function orchestratorStandbyNotification(input: {
  workspace: string
  feature: string
}): SessionNotificationInput {
  return {
    kind: ORCHESTRATOR_STANDBY_NOTIFICATION_KIND,
    lane: orchestratorNotificationLane(input.workspace, input.feature),
    feature: input.feature,
    action: ORCHESTRATOR_NOTIFICATION_ACTIONS.standby,
    disposition: 'actionable',
    version: orchestratorNotificationVersion(['standby', input.workspace, input.feature]),
    // The card opens with the role marker: it is the Session's whole identity
    // until the first grant arrives, and it is what tells the model (and the
    // Host notification row) which role this Session plays.
    preview: `${ORCHESTRATOR_PROMPT_MARKER}: fixed Session for Superagent feature `
      + `${JSON.stringify(input.feature)} in the Workspace at ${input.workspace}; the feature was just finalised `
      + 'for the first time and no run grant has been issued yet.',
    next: 'Do not call any tool, do not start a run, do not modify tickets and do not review anything: reply with one '
      + 'short acknowledgement and wait for the Portfolio Controller to delegate a run under a run grant.',
    actions: { ws: input.workspace, f: input.feature },
    read: orchestratorRunReadPointer(input.workspace, input.feature),
  }
}

/**
 * The compact standby card of the fixed orchestrator Session, as card text.
 *
 * It replaces the former multi-sentence standby prompt: the pre-grant
 * instruction is one Host notification card whose next step is the whole
 * matter of the turn. The role and report contract travels separately, ahead
 * of this card, in `fixedOrchestratorActivationPrompt`.
 * @param input - Workspace and feature identity.
 * @returns the compact card as JSON text.
 */
export function fixedOrchestratorStandbyPrompt(input: {
  workspace: string
  feature: string
}): string {
  return sessionNotificationText(buildSessionNotificationCard(orchestratorStandbyNotification(input)))
}

/**
 * The whole initial matter of the fixed orchestrator Session created at the
 * feature's first finalisation.
 *
 * The Session is created before any run grant exists, so it cannot start a
 * run yet — but that is exactly where the role and report contract must
 * already be delivered, because no delegate has woken the Session and no later
 * card repeats the contract. The matter is therefore the contract once,
 * followed by the compact standby card that says what to do now: wait, call
 * nothing.
 * @param input - Workspace and feature identity.
 * @returns the initial activation text: the contract, then the standby card.
 */
export function fixedOrchestratorActivationPrompt(input: {
  workspace: string
  feature: string
}): string {
  return [orchestratorRoleContract(input), '', fixedOrchestratorStandbyPrompt(input)].join('\n')
}

/**
 * Build the start card sent to an existing fixed orchestrator Session.
 *
 * The role contract itself is delivered once, as the initial activation
 * instruction that created the Session (`fixedOrchestratorActivationPrompt` or
 * `orchestratorPrompt`); every later delegate only needs the new grant and the
 * one loop action to call, so the wake is a compact card instead of the whole
 * role contract again.
 * @param input - Workspace, feature and the fresh grant the Session must use.
 * @returns the actionable start notification facts.
 */
export function orchestratorStartNotification(input: {
  workspace: string
  feature: string
  grantId: string
  taskCount: number
}): SessionNotificationInput {
  return {
    kind: ORCHESTRATOR_START_NOTIFICATION_KIND,
    lane: orchestratorNotificationLane(input.workspace, input.feature),
    feature: input.feature,
    action: ORCHESTRATOR_NOTIFICATION_ACTIONS.start,
    decision: input.grantId,
    disposition: 'actionable',
    version: orchestratorNotificationVersion(['start', input.grantId, input.taskCount]),
    preview: `Run grant ${input.grantId} for Superagent feature ${JSON.stringify(input.feature)} in the Workspace at `
      + `${input.workspace}: the Portfolio Controller delegated ${input.taskCount} Task Packet input(s) and the plan is fixed.`,
    next: `Call superagent_run with {"action":"start","grantId":${JSON.stringify(input.grantId)}}. Do not pass a plan: `
      + 'the Host already holds the delegated plan. Do not call action "issue" and do not choose a new grant.',
    actions: { g: input.grantId, ws: input.workspace, f: input.feature, tc: input.taskCount },
    read: orchestratorRunReadPointer(input.workspace, input.feature),
  }
}

/**
 * Build the waiting-integration wake card of a suspended run.
 *
 * Both wake sources share this card: one finished integration queue request,
 * and the Host-restart scan that finds every pending request already settled.
 * They ask the same thing under the same grant, so they are the same decision
 * and a newer one replaces an older queued version.
 * @param input - Workspace, feature, grant and the request facts the Host read.
 * @returns the actionable waiting-integration wake notification facts.
 */
export function orchestratorIntegrationWakeNotification(input: {
  workspace: string
  feature: string
  grantId: string
  reason: 'terminal' | 'restart'
  request?: { id: string; task: string; kind: string; status: string; outcome?: string }
  requestIds?: readonly string[]
  version: string
}): SessionNotificationInput {
  const request = input.request
  const requestIds = input.requestIds ?? []
  // The preview keeps the two facts the recipient acts on (the finished
  // request and the suspension) inside the card's bounded length; the grant
  // and the request identity travel in the action fields as well.
  const preview = input.reason === 'restart'
    ? `The Host restarted while feature ${input.feature} was suspended in waiting-integration; `
      + (requestIds.length === 0
        ? 'no integration queue request it waited for is pending any more.'
        : `the request(s) it waited for are no longer pending: ${requestIds.join(', ')}.`)
    : `The integration queue request ${request?.id} for Task ${request?.task} (${request?.kind}) finished with `
      + `status ${request?.status}; feature ${input.feature} is still suspended in waiting-integration.`
  return {
    kind: ORCHESTRATOR_INTEGRATION_WAKE_NOTIFICATION_KIND,
    lane: orchestratorNotificationLane(input.workspace, input.feature),
    feature: input.feature,
    action: ORCHESTRATOR_NOTIFICATION_ACTIONS.integrationWake,
    decision: input.grantId,
    disposition: 'actionable',
    version: input.version,
    preview,
    next: `Call superagent_run with {"action":"start","grantId":${JSON.stringify(input.grantId)}} to continue under `
      + 'that same grant. Do not issue a new grant and do not repeat the integration or dispatch a Worker again.',
    actions: {
      g: input.grantId,
      ws: input.workspace,
      f: input.feature,
      ...(request === undefined
        ? { rq: [...requestIds] }
        : {
            rq: request.id,
            t: request.task,
            k: request.kind,
            st: request.status,
            ...(request.outcome === undefined ? {} : { o: request.outcome }),
          }),
    },
    read: orchestratorRunReadPointer(input.workspace, input.feature),
  }
}

/**
 * Build the waiting-review card of a run whose review is still missing.
 *
 * The same card is used for the same-turn steering prompt and for the
 * post-turn fallback wake: both ask for the one review and neither is a new
 * decision, so a queued newer version replaces an older one.
 * @param input - Workspace, feature, grant and the finalised Task set the gate read.
 * @returns the actionable waiting-review notification facts.
 */
export function orchestratorReviewNotification(input: {
  workspace: string
  feature: string
  grantId: string
  taskIds: readonly string[]
  /** True for the fallback wake sent after the orchestrator's turn ended. */
  afterTurn?: boolean
}): SessionNotificationInput {
  return {
    kind: ORCHESTRATOR_REVIEW_NOTIFICATION_KIND,
    lane: orchestratorNotificationLane(input.workspace, input.feature),
    feature: input.feature,
    action: ORCHESTRATOR_NOTIFICATION_ACTIONS.review,
    decision: input.grantId,
    disposition: 'actionable',
    version: orchestratorNotificationVersion(['review', input.grantId, [...input.taskIds].sort().join(',')]),
    preview: `Every finalised Task of feature ${input.feature} is done and integrated, but the feature has no current `
      + `pass overall review (drafts are not part of the current Task set): ${input.taskIds.join(', ')}.`,
    next: (input.afterTurn === true
      ? 'Perform the overall review now, before anything else. '
      : 'Perform the overall review now, in this same turn, before anything else. ')
      + `Call superagent_review action "status" for feature ${input.feature}, then action "record" with verdict "pass" `
      + '(or verdict "findings" with the findings text) or action "auxiliary" for the official read-only reviewer. '
      + 'Do not final-reply while the run is waiting-review and do not start a new run.',
    actions: { g: input.grantId, ws: input.workspace, f: input.feature, tx: [...input.taskIds] },
    read: { t: 'superagent_review', a: 'status', w: input.workspace, f: input.feature },
  }
}

/**
 * Build the report card delivered to the Session that authorized the run.
 *
 * Only the parsed state, the grant identity and a bounded preview of the
 * orchestrator's own closing text travel in the card; the authoritative run
 * state stays behind the `superagent_run` `status` read pointer.
 * @param input - Workspace, feature, grant and the report the Host parsed.
 * @returns the actionable report notification facts.
 */
export function orchestratorReportNotification(input: {
  workspace: string
  feature: string
  grantId: string
  report: OrchestratorReport
}): SessionNotificationInput {
  const detail = input.report.detail.trim()
  const next = input.report.state === 'completed'
    ? 'Every Task is done and integrated and the overall review passed: record the outcome for the feature and for the '
      + 'batch item; the orchestrator needs nothing further under this grant.'
    : input.report.state === 'need-human'
      ? 'A decision now waits for a person: surface the named Task or question to the human. Other features keep running; '
        + 'do not stop or wait for them.'
      : input.report.state === 'waiting'
        ? 'This is a self-healing wait: no action is needed now and the next run or wake continues. Do not treat it as failed.'
        : 'A real failure stopped the run: a person must re-authorize or retry it. Name the failure when reporting to the human.'
  return {
    kind: ORCHESTRATOR_REPORT_NOTIFICATION_KIND,
    lane: orchestratorNotificationLane(input.workspace, input.feature),
    feature: input.feature,
    action: ORCHESTRATOR_NOTIFICATION_ACTIONS.report,
    decision: input.grantId,
    disposition: 'actionable',
    version: orchestratorNotificationVersion(['report', input.grantId, input.report.state, detail]),
    preview: `${orchestratorReportLine(input.report.state)}: ${detail === '' ? '(no further detail)' : detail}`,
    next,
    actions: { g: input.grantId, ws: input.workspace, f: input.feature, st: input.report.state },
    read: orchestratorRunReadPointer(input.workspace, input.feature),
  }
}

/** Outcome of queueing and delivering one orchestrator Host notification. */
export interface OrchestratorNotificationOutcome {
  /** True when the card was delivered to its target Session. */
  delivered: boolean
  /** Why nothing was delivered (absent when delivered). */
  reason?: 'informational' | 'duplicate' | 'stopped' | 'superseded' | 'stale' | 'failed'
  /** The built compact card when one was built. */
  card?: SessionNotificationCard
  /** The delivery error when `reason` is `failed`. */
  error?: string
}

/**
 * Host notification chain of one Context: the orchestrator Sessions plus the
 * Session that authorized their runs.
 *
 * Both directions share one coalescing queue, so a newer version of the same
 * (lane, feature, action, decision) never delivers twice. Delivery keeps the
 * existing semantics: the authorizing Session is woken through its ordinary
 * Agent inbox (`followup`, which queues the next turn and never steers the
 * current one), and an orchestrator Session through `ctx.subagents.sendMessage`
 * so a settled, cold Session is resumed.
 */
export interface OrchestratorNotificationChain {
  /** Queue and deliver one card to an orchestrator Session. */
  toOrchestrator(input: {
    sender: Agent
    sessionId: string
    notification: SessionNotificationInput
    signal?: AbortSignal
  }): Promise<OrchestratorNotificationOutcome>
  /** Queue and deliver one card to the Session that authorized the run. */
  toAuthorizer(input: {
    sessionId: string
    notification: SessionNotificationInput
    signal?: AbortSignal
  }): Promise<OrchestratorNotificationOutcome>
  /** Cards still waiting for a flush. */
  size(): number
}

/** One chain per Host Context (a Context owns one run operations instance). */
const orchestratorNotificationChains = new WeakMap<Context, OrchestratorNotificationChain>()

/**
 * Read the Host notification chain of one Context.
 * @param ctx - the Host context that owns the run operations.
 * @returns the memoized chain for this Context.
 */
export function orchestratorNotifications(ctx: Context): OrchestratorNotificationChain {
  const cached = orchestratorNotificationChains.get(ctx)
  if (cached !== undefined) return cached
  // The sender of a subagent message must be the live tree root that owns the
  // target Session, so it is recorded per target at enqueue time instead of
  // being captured once when the chain is created.
  const senders = new Map<string, Agent>()
  const queue = new SessionNotificationQueue(async (delivery) => {
    await deliverOrchestratorNotification(ctx, senders, delivery)
  })
  const chain: OrchestratorNotificationChain = {
    toOrchestrator(input) {
      senders.set(input.sessionId, input.sender)
      return deliverOrchestratorQueued(
        queue,
        { sessionId: input.sessionId, kind: 'subagent' },
        input.notification,
        input.signal,
      )
    },
    toAuthorizer(input) {
      return deliverOrchestratorQueued(
        queue,
        { sessionId: input.sessionId, kind: 'agent' },
        input.notification,
        input.signal,
      )
    },
    size: () => queue.size(),
  }
  orchestratorNotificationChains.set(ctx, chain)
  return chain
}

/**
 * Queue one card and flush the chain, reporting what actually happened.
 * @param queue - the chain's coalescing queue.
 * @param target - Session and target kind of the card.
 * @param notification - the notification facts.
 * @param signal - cancellation for the delivery.
 * @returns whether the card was delivered and, when not, why.
 */
async function deliverOrchestratorQueued(
  queue: SessionNotificationQueue,
  target: { sessionId: string; kind: 'agent' | 'subagent' },
  notification: SessionNotificationInput,
  signal: AbortSignal | undefined,
): Promise<OrchestratorNotificationOutcome> {
  const enqueued = queue.enqueue({
    target: { sessionId: target.sessionId, kind: target.kind },
    notification,
    ...(signal === undefined ? {} : { signal }),
  })
  if (!enqueued.queued) {
    return {
      delivered: false,
      reason: enqueued.reason ?? 'stopped',
      ...(enqueued.card === undefined ? {} : { card: enqueued.card }),
    }
  }
  const card = enqueued.card
  const flushed = await queue.flush()
  const delivered = card !== undefined && flushed.delivered.some(entry => (
    entry.target.sessionId === target.sessionId && entry.card.ver === card.ver
  ))
  if (delivered) return { delivered: true, ...(card === undefined ? {} : { card }) }
  const skipped = enqueued.key === undefined
    ? undefined
    : flushed.skipped.find(entry => entry.key === enqueued.key)
  return {
    delivered: false,
    reason: skipped?.reason ?? 'failed',
    ...(card === undefined ? {} : { card }),
    ...(skipped?.error === undefined ? {} : { error: skipped.error }),
  }
}

/**
 * Deliver one queued card through the seam its target kind requires.
 * @param ctx - the Host context.
 * @param senders - the live sender recorded per orchestrator Session.
 * @param delivery - the queued delivery.
 */
async function deliverOrchestratorNotification(
  ctx: Context,
  senders: ReadonlyMap<string, Agent>,
  delivery: SessionNotificationDelivery,
): Promise<void> {
  if (delivery.target.kind === 'subagent') {
    const sender = senders.get(delivery.target.sessionId)
    if (sender === undefined) {
      throw new Error(
        `superagent-workbench: no live sender is known for the Host notification to orchestrator `
          + `${delivery.target.sessionId}`,
      )
    }
    await createSubagentSessionNotificationDeliverer({
      sender,
      sendMessage: (from, targetId, content, options) => ctx.subagents.sendMessage(
        from,
        targetId,
        [...content],
        { signal: options.signal },
      ),
    })(delivery)
    return
  }
  const target = ctx.agents.get(SessionId(delivery.target.sessionId))
  if (target === undefined) {
    throw new Error(
      `superagent-workbench: the Session ${delivery.target.sessionId} that authorized the run is not live`,
    )
  }
  if (delivery.card.k === ORCHESTRATOR_REPORT_NOTIFICATION_KIND) {
    // A report keeps its own plugin source: the authorizing controller reads
    // the parsed state and grant from the message source, which must agree
    // with the card it was built from.
    target.followup(createOrchestratorReportMessage(delivery.text, orchestratorReportSourceOf(delivery.card)))
    return
  }
  target.followup(createSessionNotificationMessage(delivery.card, delivery.notification))
}

/**
 * Read the report state and grant a report card carries.
 * @param card - the compact report card.
 * @returns the source facts recorded on the Host report message.
 */
function orchestratorReportSourceOf(
  card: SessionNotificationCard,
): Omit<OrchestratorReportSource, 'kind' | 'form' | 'summary'> {
  const state = card.a.st
  const grantId = card.a.g
  if (typeof state !== 'string' || !(ORCHESTRATOR_REPORT_STATES as readonly string[]).includes(state)) {
    throw new Error(
      `superagent-workbench: the orchestrator report card carries no valid report state: ${JSON.stringify(state)}`,
    )
  }
  return {
    state: state as OrchestratorReportState,
    grantId: typeof grantId === 'string' ? grantId : '',
  }
}

/** `superagent_task` actions that keep dispatch, integration and review authority but not definition authority. */
const ORCHESTRATOR_TASK_ACTIONS = new Set([
  'list',
  'need_you',
  'readiness',
  'set_execution',
  'append_report',
  'create_worktree',
  'cleanup_worktree',
  'integrate',
])

/**
 * `superagent_run` actions an orchestrator may call (never `issue` or
 * `delegate`). `stop` is its own run: it owns the loop and is the direct
 * ancestor of its Workers.
 */
const ORCHESTRATOR_RUN_ACTIONS = new Set(['start', 'status', 'stop'])

/**
 * `superagent_review` actions an orchestrator may call for the feature's
 * overall review. `close_issues` changes external issue state and stays with
 * the Domain Lead after explicit human authorization; a `record` call that
 * carries `findingTasks` creates tickets and keeps the Domain Lead's
 * definition authority.
 */
const ORCHESTRATOR_REVIEW_ACTIONS = new Set(['status', 'record', 'auxiliary'])

/** The one line an announced orchestrator uses to name its own role. */
export const ORCHESTRATOR_PROMPT_MARKER = 'Superagent Run Orchestrator'

/** In-memory scope of one live orchestrator, registered before it is spawned. */
export interface OrchestratorScope {
  /** Orchestrator Session id (equals the session it drives). */
  sessionId: string
  /** The root carried by the grant: the orchestrator resolves its Workspace this way. */
  workspace: string
  feature: string
  grantId: string
  /** Domain Lead that issued the grant after the human invocation. */
  authorizedBy: string
  name: string
  /** The exact Task Packet plan delegated by the Portfolio Controller. */
  plan: WorkspaceRunTaskPlan[]
  startedAt: string
  /** Whether the orchestrator has actually started its granted run. */
  started: boolean
}

/**
 * The live orchestrator role registry. Membership is by Session id, so only
 * the exact orchestrator Session can use the orchestrator policy; Workers and
 * auxiliary reviewers remain subject to the Worker policy.
 */
export class OrchestratorScopes {
  private readonly scopes = new Map<string, OrchestratorScope>()

  register(scope: OrchestratorScope): void {
    this.scopes.set(scope.sessionId, scope)
  }

  get(sessionId: string): OrchestratorScope | undefined {
    return this.scopes.get(sessionId)
  }

  has(sessionId: string): boolean {
    return this.scopes.has(sessionId)
  }

  markStarted(sessionId: string): void {
    const scope = this.scopes.get(sessionId)
    if (scope !== undefined) scope.started = true
  }

  release(sessionId: string): void {
    this.scopes.delete(sessionId)
  }

  list(): OrchestratorScope[] {
    return [...this.scopes.values()]
  }

  clear(): void {
    this.scopes.clear()
  }
}

/** The process-wide orchestrator role registry read by the Worker policy guards. */
export const orchestratorScopes = new OrchestratorScopes()

/**
 * Build the orchestrator scope a durable grant describes. The grant is the
 * identity predicate: its `orchestrator` field names the exact Session bound
 * at delegation time, while `workspace`, `feature` and `authorizedBy` carry
 * the rest of the role. The run record, when it belongs to this grant and
 * owner, supplies the delegated Task Packet plan and the run start time.
 * @param grant - durable run grant record.
 * @param record - the run record of this grant, when one exists.
 * @returns the rebuilt scope, or undefined for a grant without an orchestrator.
 */
export function orchestratorScopeFromGrant(
  grant: RunGrantRecord,
  record?: WorkspaceRunRecord,
): OrchestratorScope | undefined {
  const sessionId = grant.orchestrator
  if (sessionId === undefined) return undefined
  const own = record !== undefined
    && record.owner === sessionId
    && record.grantId === grant.id
    && record.workspace === grant.workspace
    && record.feature === grant.feature
    ? record
    : undefined
  return {
    sessionId,
    workspace: grant.workspace,
    feature: grant.feature,
    grantId: grant.id,
    authorizedBy: grant.authorizedBy,
    name: orchestratorSessionName(grant.feature, grant.id),
    plan: own?.plan ?? [],
    startedAt: own?.startedAt ?? grant.startedAt ?? grant.issuedAt,
    started: own !== undefined || grant.status === 'started' || grant.startedAt !== undefined,
  }
}

/** Find the run record owned by one orchestrator under its exact grant. */
function orchestratorRunRecord(
  state: WorkspaceRunState,
  grant: RunGrantRecord,
): WorkspaceRunRecord | undefined {
  return Object.values(state.runs).find(record => (
    record.grantId === grant.id
    && record.owner === grant.orchestrator
    && record.workspace === grant.workspace
    && record.feature === grant.feature
  ))
}

/**
 * Pick the grant one orchestrator Session's restored scope is built from.
 *
 * A feature's fixed orchestrator Session is named by many grants over its
 * life (one run, one grant), so `orchestrator` no longer identifies a single
 * grant. The active (`started`, then `issued`) grant is the current run;
 * once every grant is terminal the most recently issued grant keeps the
 * role identity and the latest delegated plan.
 */
function preferredOrchestratorGrant(
  grants: readonly RunGrantRecord[],
  sessionId: string,
): RunGrantRecord | undefined {
  let best: RunGrantRecord | undefined
  let bestRank = -1
  let bestIssuedAt = -Infinity
  for (const grant of grants) {
    if (grant.orchestrator !== sessionId) continue
    const rank = grant.status === 'started' ? 2 : grant.status === 'issued' ? 1 : 0
    const issuedAt = Date.parse(grant.issuedAt)
    const at = Number.isFinite(issuedAt) ? issuedAt : -Infinity
    if (rank > bestRank || (rank === bestRank && at >= bestIssuedAt)) {
      best = grant
      bestRank = rank
      bestIssuedAt = at
    }
  }
  return best
}

/**
 * Rebuild the in-memory scope of one Session from the durable run grants.
 *
 * `orchestratorScopes` is process memory only: a Host restart drops it. The
 * durable `run-grants.json` keeps the exact orchestrator Session id of every
 * delegated run (`orchestrator`), together with its `workspace`, `feature`
 * and `authorizedBy`, so a restored orchestrator Session is still recognised
 * as the orchestrator and keeps its whitelist. A grant record names the role
 * regardless of its lifecycle status: revocation stops a run, it does not
 * turn the Session into an ordinary subagent.
 * @param sessionId - Session id to restore.
 * @returns the restored scope, or undefined when no durable grant names it.
 */
export async function restoreOrchestratorScope(sessionId: string): Promise<OrchestratorScope | undefined> {
  if (sessionId === '') return undefined
  const known = orchestratorScopes.get(sessionId)
  if (known !== undefined) return known
  const grantState = await new RunGrantStore().read()
  const grant = preferredOrchestratorGrant(Object.values(grantState.grants), sessionId)
  if (grant === undefined) return undefined
  let record: WorkspaceRunRecord | undefined
  try {
    record = orchestratorRunRecord(await new WorkspaceRunStore().read(), grant)
  } catch {
    // The whitelist identity still holds without the delegated plan.
  }
  const scope = orchestratorScopeFromGrant(grant, record)
  if (scope === undefined) return undefined
  orchestratorScopes.register(scope)
  return scope
}

/**
 * Restore every orchestrator identity a durable run grant names. Called once
 * when the plugin mounts, before any restored Session can call a tool: the
 * in-memory map died with the previous Host process, while `run-grants.json`
 * kept the exact orchestrator Session ids.
 * @returns the Session ids whose in-memory scope was rebuilt.
 */
export async function refreshOrchestratorScopesFromGrants(): Promise<string[]> {
  const grantState = await new RunGrantStore().read()
  let runState: WorkspaceRunState | undefined
  try {
    runState = await new WorkspaceRunStore().read()
  } catch {
    // Register the whitelist identities; delegated plans stay unknown.
  }
  const restored: string[] = []
  // A fixed orchestrator Session is named by one grant per run: restore it
  // once, from its preferred (active / latest) grant, not once per grant.
  const allGrants = Object.values(grantState.grants)
  const restoredFrom = new Set<string>()
  for (const grant of allGrants) {
    if (grant.orchestrator === undefined) continue
    if (restoredFrom.has(grant.orchestrator)) continue
    restoredFrom.add(grant.orchestrator)
    if (orchestratorScopes.has(grant.orchestrator)) continue
    const preferred = preferredOrchestratorGrant(allGrants, grant.orchestrator)
    if (preferred === undefined) continue
    const record = runState === undefined ? undefined : orchestratorRunRecord(runState, preferred)
    const scope = orchestratorScopeFromGrant(preferred, record)
    if (scope === undefined) continue
    orchestratorScopes.register(scope)
    restored.push(scope.sessionId)
  }
  return restored
}

/**
 * The orchestrator Session naming rule: `orchestrator-<feature-slug>-<id8>`.
 * Lower-case letters, digits and hyphens only, 1–32 characters, starting with
 * a letter, and never `lead`. The suffix is the first 8 characters of the id
 * the name is derived from: the fixed orchestrator's Session id (pinned at
 * first finalisation; stable for every later run of the feature), or the
 * grant id on the grant-derived path.
 * @param feature - feature directory name.
 * @param grantId - the fixed orchestrator Session id (or a grant id on the
 *   grant-derived path).
 * @returns a valid, deterministic orchestrator Session name.
 */
export function orchestratorSessionName(feature: string, grantId: string): string {
  const slug = feature
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 10)
  const suffix = grantId.toLowerCase().replace(/[^a-z0-9]/gu, '').slice(0, 8)
  return `orchestrator-${slug === '' ? 'feature' : slug}-${suffix === '' ? 'run' : suffix}`
}

/**
 * The working directory of one orchestrator Session: the delegated feature's
 * directory under the Workspace root. DSH's agent-instructions chain follows
 * the Session cwd, so starting the orchestrator here lets it load the
 * feature-level `.scratch/<feature>/AGENTS.md` next to the Workspace-level
 * instructions. This is only the Session cwd: the orchestrator still resolves
 * its Workspace from the grant's scope root (withOrchestratorWorkspaceBinding)
 * and the Worker cwd is unchanged.
 * @param workspace - the Workspace root recorded on the run grant.
 * @param feature - feature directory name under `.scratch/`.
 * @returns the absolute feature directory.
 */
export function orchestratorWorkingDirectory(workspace: string, feature: string): string {
  return join(workspace, '.scratch', feature)
}

/**
 * The role and report contract every run orchestrator receives, exactly once.
 *
 * It is deliberately grant-independent. The FIRST activation of a feature's
 * fixed orchestrator Session delivers it on both first-start paths — the spawn
 * at the feature's first finalisation and the delegate's on-demand fallback —
 * as the non-protocol initial activation instruction. Every later wake (the
 * standby card, the delegate start card, the integration wake, the review
 * prompt and the report card) stays a compact Host notification card and never
 * repeats this text.
 * @param input - feature and Workspace identity.
 * @returns the role and report contract text.
 */
export function orchestratorRoleContract(input: {
  feature: string
  workspace: string
}): string {
  return [
    `# ${ORCHESTRATOR_PROMPT_MARKER}`,
    '',
    `You are the run orchestrator for Superagent feature ${JSON.stringify(input.feature)} in the Workspace at ${input.workspace}.`,
    `Your Session working directory is the feature directory ${JSON.stringify(orchestratorWorkingDirectory(input.workspace, input.feature))}: `
      + `DSH's AGENTS.md chain loads the feature-level instructions from here. Your Workspace tools still resolve the Workspace from the grant root, not from this cwd.`,
    '',
    'You dispatch Workers, integrate their results and own this feature\'s overall review. Scheduling belongs to the Portfolio Controller.',
    'You may call superagent_run, superagent_task,',
    'superagent_task_packet, superagent_worker, superagent_review and read-only tools. You cannot create tickets, change acceptance criteria, goals, non-goals, permissions or write boundaries, or write Context authority —',
    'those belong to the Domain Lead.',
    '',
    'The Host enforces the overall review; stating this requirement here is not what makes it happen. A run does',
    'not count as complete while the feature has no current pass overall review. When superagent_run start returns',
    'status "waiting-review", every Task is done and integrated but the review is still missing (or stale): the Host',
    'steers the same turn with a review prompt (its start result and the next step of that turn). Do the overall',
    'review now, in that same turn, before anything else: do not final-reply, do not wait for a later Host wake, and',
    'do not call start again while the run is waiting-review.',
    '',
    'The review is one single overall review of this feature: call superagent_review action "status", then action',
    '"record" (verdict pass, or findings with findings text) or action "auxiliary" for the official read-only auxiliary',
    'reviewer. A pass verdict completes the run; a findings verdict marks the run needs-decision and leaves the',
    'decision to the human, so report it as need-human. You cannot pass findingTasks to record and cannot call',
    'close_issues; report findings and closeable external issues to the Domain Lead or the human instead.',
    '',
    '',
    'When one of these four states is reached, say so in your final answer with this exact marker line',
    '(do not call a messaging tool; the Host reads your final answer):',
    `- "${orchestratorReportLine('completed')}" — every Task is done and integrated and the overall review verdict is pass. Name the review file and say the feature passed review.`,
    `- "${orchestratorReportLine('need-human')}" — a Task or a decision now waits for a person (a person-stage ticket, a blocked or needs-decision Report, or an unanswered question). Name the ticket and what it waits for. Other features keep running: do not stop or wait for them.`,
    `- "${orchestratorReportLine('waiting')}" — a self-healing wait: the run stopped only because the remaining work waits for a condition that will heal by itself, such as no-progressable-work waiting for another Task, feature or Worker slot. Name the stop reason and what it waits for; no human action is required. Report this as waiting, never failed; the next run or wake continues.`,
    `- "${orchestratorReportLine('failed')}" — the run stopped or failed because of a real failure, and a person must re-authorize or retry. Name the stop reason and Task when there is one. Do not use failed for a self-healing wait.`,
    'Put that state line first, followed by the workspace, feature, grant id and a one-line detail.',
    'The Host parses this line from your final answer and delivers the report to the Session that authorized this run;',
    'never choose or address a recipient yourself. Ignore any generic subagent reminder about messaging another agent:',
    'this role has no messaging tool, so do not try to message anyone and do not wait for a tool to be granted. Always',
    'end a terminal turn with one of these lines: a final answer without a valid report line is recorded as a missing',
    'report and surfaced to a person as need-you.',
    'A report is a state notification only: never ask for wider acceptance criteria, permissions or Context authority.',
    'A duplicate report is harmless: the Host and the controller treat the same state for the same feature as a no-op.',
    '',
    'After the report, stop and wait. Do not start another run and do not call superagent_portfolio.',
  ].join('\n')
}

/**
 * The initial matter of an orchestrator Session materialised on demand by the
 * first `delegate` of a legacy feature (the fallback path).
 *
 * It is the role and report contract followed by this run's grant facts and the
 * one loop action: this Session is created with a grant already issued, so the
 * start instruction is part of its activation instead of a later card. The
 * plan stays Host-side so the orchestrator can never rewrite acceptance
 * criteria or permissions.
 * @param input - feature, grant and label facts.
 * @returns the orchestrator's initial matter text.
 */
export function orchestratorPrompt(input: {
  feature: string
  grantId: string
  workspace: string
  taskCount: number
}): string {
  return [
    orchestratorRoleContract(input),
    '',
    `The Portfolio Controller authorized one run under run grant ${input.grantId}.`,
    `The Portfolio Controller delegated ${input.taskCount} Task Packet input(s) to the Host; they are fixed and you cannot change them.`,
    '',
    `Call superagent_run with {"action": "start", "grantId": ${JSON.stringify(input.grantId)}}.`,
    'Do not pass a plan: the Host already holds the plan delegated by the Portfolio Controller. Do not call action "issue".',
    'The call runs the same deterministic Host loop: it computes the ready frontier,',
    'creates task worktrees, validates Task Packets, dispatches Workers, collects Reports, and integrates done Tasks.',
  ].join('\n')
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined'
  if (Array.isArray(value)) return `[${value.map(item => canonical(item)).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`
}

/**
 * Whether a plan presented by an orchestrator is exactly the plan the
 * Portfolio Controller delegated. Only an unchanged copy (or no plan at all) is allowed.
 */
export function sameTaskPlan(
  delegated: readonly WorkspaceRunTaskPlan[],
  provided: readonly WorkspaceRunTaskPlan[],
): boolean {
  return canonical(delegated) === canonical(provided)
}

function normalizedPacketShape(args: Record<string, unknown>): Record<string, unknown> {
  return {
    goal: args.goal,
    acceptance: args.acceptance,
    nonGoals: args.nonGoals,
    readOnly: args.readOnly ?? false,
    repos: args.repos,
    facts: args.facts ?? [],
    permissions: args.permissions,
  }
}

function numericTaskKey(value: string): string {
  const trimmed = value.trim()
  const slash = trimmed.lastIndexOf('/')
  return slash === -1 ? trimmed : trimmed.slice(slash + 1)
}

/**
 * Whether a Task Packet argument still matches the plan the Portfolio Controller
 * delegated. The orchestrator may repeat or validate the delegated packet but
 * may never change its goal, acceptance, non-goals, permissions, repositories,
 * facts, read-only mode, or write boundaries.
 */
function matchesDelegatedPlan(scope: OrchestratorScope, args: Record<string, unknown>): {
  matched: boolean
  taskHit: boolean
} {
  const task = typeof args.task === 'string' ? args.task : ''
  const key = numericTaskKey(task)
  const entry = scope.plan.find(candidate => numericTaskKey(String(candidate.task)) === key)
  if (entry === undefined) return { matched: false, taskHit: false }
  const accepted = canonical(normalizedPacketShape(args))
  const delegated = canonical(normalizedPacketShape(entry as unknown as Record<string, unknown>))
  return { matched: accepted === delegated, taskHit: true }
}

/**
 * Role-aware guard for an orchestrator Session's model-facing calls.
 * Every definition-authority tool or action is refused with an explicit
 * error instead of silently disappearing or widening Worker permissions.
 * @param sessionId - calling Session id.
 * @param toolName - model-facing tool name.
 * @param args - validated call arguments.
 * @returns a denial, or undefined when the call stays inside the whitelist.
 */
export function orchestratorToolDenial(
  sessionId: string,
  toolName: string,
  args: unknown,
): ToolGuardDenial | undefined {
  const scope = orchestratorScopes.get(sessionId)
  if (scope === undefined) return undefined
  if (!(ORCHESTRATOR_TOOL_ALLOWLIST as readonly string[]).includes(toolName)) {
    return {
      reason: `Tool ${JSON.stringify(toolName)} is not in the orchestrator whitelist `
        + '(superagent_run, superagent_task, superagent_task_packet, superagent_worker, superagent_review and the read-only '
        + 'tools read, glob and grep). Use read, glob or grep to inspect the Workspace, or report need-human in your final '
        + 'answer when the work cannot proceed without a tool outside that set. A run orchestrator has dispatch, integration '
        + 'and review authority only; defining tickets, acceptance, Context authority and permission boundaries belongs to '
        + 'the Domain Lead.',
      info: { name: 'SuperagentError', code: 'ORCHESTRATOR_TOOL_NOT_ALLOWED' },
    }
  }
  if (!toolName.startsWith('superagent_')) return undefined
  const record = args !== null && typeof args === 'object' && !Array.isArray(args)
    ? args as Record<string, unknown>
    : {}
  if (toolName === 'superagent_run') {
    const action = typeof record.action === 'string' ? record.action : ''
    if (!ORCHESTRATOR_RUN_ACTIONS.has(action)) {
      return {
        reason: `Run orchestrator Sessions may only call superagent_run actions "start", "status" and "stop"; action ${JSON.stringify(action)} is not allowed. `
          + 'Only the Portfolio Controller issues a run grant. An orchestrator cannot authorize itself.',
        info: { name: 'SuperagentError', code: 'ORCHESTRATOR_RUN_ACTION_FORBIDDEN' },
      }
    }
    return undefined
  }
  if (toolName === 'superagent_task') {
    const action = typeof record.action === 'string' ? record.action : ''
    if (!ORCHESTRATOR_TASK_ACTIONS.has(action)) {
      return {
        reason: `Run orchestrator Sessions cannot call superagent_task action ${JSON.stringify(action)}: creating tickets, `
          + 'importing issues, and pushing issues are definition authority and belong to the Domain Lead.',
        info: { name: 'SuperagentError', code: 'ORCHESTRATOR_DEFINITION_FORBIDDEN' },
      }
    }
    return undefined
  }
  if (toolName === 'superagent_review') {
    const action = typeof record.action === 'string' ? record.action : ''
    if (!ORCHESTRATOR_REVIEW_ACTIONS.has(action)) {
      return {
        reason: `Run orchestrator Sessions cannot call superagent_review action ${JSON.stringify(action)}. `
          + 'An orchestrator may use only "status", "record" (findings text, without findingTasks) and "auxiliary" '
          + 'for this feature\'s overall review. close_issues changes external issue state and stays with the planning '
          + 'Session after explicit human authorization.',
        info: { name: 'SuperagentError', code: 'ORCHESTRATOR_REVIEW_ACTION_FORBIDDEN' },
      }
    }
    if (action === 'record' && record.findingTasks !== undefined) {
      return {
        reason: 'Run orchestrator Sessions cannot call superagent_review record with findingTasks: creating Task '
          + 'tickets is definition authority and belongs to the Domain Lead. Record the findings text and report '
          + 'it to the Domain Lead or the human instead.',
        info: { name: 'SuperagentError', code: 'ORCHESTRATOR_DEFINITION_FORBIDDEN' },
      }
    }
    return undefined
  }
  if (toolName === 'superagent_task_packet' || toolName === 'superagent_worker') {
    const result = matchesDelegatedPlan(scope, record)
    if (!result.taskHit) {
      return {
        reason: `Task ${JSON.stringify(record.task ?? '')} is not in the Task Packet plan the Portfolio Controller delegated. `
          + 'The orchestrator cannot add, widen, or re-scope work outside that plan.',
        info: { name: 'SuperagentError', code: 'ORCHESTRATOR_DEFINITION_FORBIDDEN' },
      }
    }
    if (!result.matched) {
      return {
        reason: 'The orchestrator cannot change the Task Packet definition (goal, acceptance criteria, non-goals, '
          + 'permissions, repositories, facts, read-only mode, or write boundaries). The Portfolio Controller owns the delegated '
          + 'plan; call superagent_run action start to let the Host dispatch it unchanged.',
        info: { name: 'SuperagentError', code: 'ORCHESTRATOR_DEFINITION_FORBIDDEN' },
      }
    }
  }
  return undefined
}

/**
 * A failure of a delegated run that a person must clear. `contract-tag-missing`
 * is recorded when a run start is refused because a referenced contract
 * repository has no existing contract tag; the other kinds are orchestrator
 * failures. All of them surface through the derived need_you query.
 */
export type OrchestratorFailureKind = 'launch-failed' | 'run-start-failed' | 'model-error' | 'report-missing' | 'contract-tag-missing'

/** One durable orchestrator failure shown by the derived `need-you` query. */
export interface OrchestratorFailureRecord {
  workspace: string
  feature: string
  kind: OrchestratorFailureKind
  message: string
  grantId?: string
  orchestrator?: string
  at: string
}

/** The plugin-owned orchestrator failure file. */
export interface OrchestratorFailureState {
  version: 1
  failures: Record<string, OrchestratorFailureRecord>
}

/** Absolute path of the plugin's orchestrator failure file. */
export function orchestratorFailureStatePath(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'orchestrator-failures.json')
}

/** Key for one Workspace feature's latest orchestrator failure. */
export function orchestratorFailureKey(workspace: string, feature: string): string {
  return `${workspace}\u0000${feature}`
}

function emptyFailureState(): OrchestratorFailureState {
  return { version: 1, failures: {} }
}

/**
 * Serialized, atomic read-modify-write access to orchestrator failure rows,
 * using the same temporary-file + rename convention as the run/grant state.
 */
export class OrchestratorFailureStore {
  private tail = Promise.resolve()

  /** Read the state without creating the file. */
  async read(): Promise<OrchestratorFailureState> {
    let raw
    try {
      raw = await readFile(orchestratorFailureStatePath(), 'utf8')
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return emptyFailureState()
      }
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(raw) as Partial<OrchestratorFailureState> | null
    } catch {
      throw new Error(`superagent-workbench: orchestrator failure state at ${orchestratorFailureStatePath()} is not valid JSON`)
    }
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== 1
      || parsed.failures === null || typeof parsed.failures !== 'object') {
      throw new Error(`superagent-workbench: orchestrator failure state at ${orchestratorFailureStatePath()} has an unsupported shape`)
    }
    return { version: 1, failures: { ...parsed.failures } as Record<string, OrchestratorFailureRecord> }
  }

  /** Run one state mutation exclusively and persist it. */
  run<T>(mutate: (state: OrchestratorFailureState) => Promise<T>): Promise<T> {
    const task = async () => {
      const state = await this.read()
      const result = await mutate(state)
      await this.write(state)
      return result
    }
    const next = this.tail.then(task, task)
    this.tail = next.then(() => undefined, () => undefined)
    return next
  }

  private async write(state: OrchestratorFailureState): Promise<void> {
    const target = orchestratorFailureStatePath()
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
}

const failureStore = new OrchestratorFailureStore()

/**
 * Record the latest failure of one orchestrator for a Workspace feature.
 * A feature has at most one open row; a newer failure replaces the older one.
 */
export async function recordOrchestratorFailure(record: OrchestratorFailureRecord): Promise<void> {
  await failureStore.run(async (state) => {
    state.failures[orchestratorFailureKey(record.workspace, record.feature)] = record
  })
  // Every one of the five failure kinds is an event-triggered
  // `run.orchestrator-failed` observation. Observe after the row is durable.
  notifyFeatureChanged(record.workspace, record.feature)
}

/**
 * Clear the open orchestrator-failure row for one feature: a successful run
 * start or completion, or the observation that every ticket of the feature is
 * already done, proves the recorded alarm is stale. Nothing is written when no
 * row is open.
 */
export async function clearOrchestratorFailures(workspace: string, feature: string): Promise<void> {
  const key = orchestratorFailureKey(workspace, feature)
  const current = await failureStore.read()
  if (current.failures[key] === undefined) return
  await failureStore.run(async (state) => {
    delete state.failures[key]
  })
}

/** Read every open orchestrator-failure row, optionally for one Workspace. */
export async function readOrchestratorFailures(workspace?: string): Promise<OrchestratorFailureRecord[]> {
  const state = await failureStore.read()
  const rows = Object.values(state.failures)
  return workspace === undefined ? rows : rows.filter(row => row.workspace === workspace)
}

/**
 * One feature's fixed Run Orchestrator Session.
 *
 * The Session itself is created, named and made observable as a child of the
 * Portfolio Controller when the feature's first ticket is finalised
 * (`draft -> pending`), before any run is delegated. Every later `delegate` /
 * `batch_open` reuses that same Session under a fresh run grant (one run, one
 * grant). A feature whose first ticket was already pending before this hook
 * existed has no Session yet: its first delegate materialises it on demand
 * with the same Session id it records here. The record is keyed by the
 * canonical Workspace root plus the feature directory name, the same tuple the
 * run record uses.
 */
export interface FixedOrchestratorRecord {
  workspace: string
  feature: string
  /** Durable Session id of this feature's fixed orchestrator. */
  sessionId: string
  /** Subagent catalog name, pinned when the Session is first spawned. */
  name?: string
  createdAt: string
  /** Set once the Session has been materialised (at first finalisation or by the delegate fallback). */
  spawnedAt?: string
  /**
   * Earlier fixed-orchestrator Session ids this record rotated away from.
   *
   * Rotation happens only for the agent-preset migration: a Session that
   * already ran a turn under the inherited preset cannot be re-composed
   * (`agent-preset/locked`), so the workbench retires its id from the record
   * and materialises a fresh Session. The old Session and its history stay in
   * the Session store, readable through the normal Session APIs.
   */
  previousSessionIds?: string[]
}

/** Entire plugin-owned fixed-orchestrator state file. */
export interface FixedOrchestratorState {
  version: 1
  orchestrators: Record<string, FixedOrchestratorRecord>
}

/** Absolute path of the plugin's fixed-orchestrator state file. */
export function fixedOrchestratorStatePath(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'fixed-orchestrators.json')
}

/** Key for one Workspace feature's fixed orchestrator record. */
export function fixedOrchestratorKey(workspace: string, feature: string): string {
  return `${workspace}\u0000${feature}`
}

function emptyFixedOrchestratorState(): FixedOrchestratorState {
  return { version: 1, orchestrators: {} }
}

/**
 * Serialized, atomic read-modify-write access to the fixed orchestrator
 * records, using the same temporary-file + rename convention as the run and
 * grant state.
 */
export class FixedOrchestratorStore {
  private tail = Promise.resolve()

  /** Read the state without creating the file. */
  async read(): Promise<FixedOrchestratorState> {
    let raw
    try {
      raw = await readFile(fixedOrchestratorStatePath(), 'utf8')
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return emptyFixedOrchestratorState()
      }
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(raw) as Partial<FixedOrchestratorState> | null
    } catch {
      throw new Error(`superagent-workbench: fixed orchestrator state at ${fixedOrchestratorStatePath()} is not valid JSON`)
    }
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== 1
      || parsed.orchestrators === null || typeof parsed.orchestrators !== 'object'
      || Array.isArray(parsed.orchestrators)) {
      throw new Error(`superagent-workbench: fixed orchestrator state at ${fixedOrchestratorStatePath()} has an unsupported shape`)
    }
    return {
      version: 1,
      orchestrators: { ...parsed.orchestrators } as Record<string, FixedOrchestratorRecord>,
    }
  }

  /** Run one state mutation exclusively and persist it. */
  run<T>(mutate: (state: FixedOrchestratorState) => Promise<T>): Promise<T> {
    const task = async () => {
      const state = await this.read()
      const result = await mutate(state)
      await this.write(state)
      return result
    }
    const next = this.tail.then(task, task)
    this.tail = next.then(() => undefined, () => undefined)
    return next
  }

  private async write(state: FixedOrchestratorState): Promise<void> {
    const target = fixedOrchestratorStatePath()
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
}

const fixedOrchestratorStore = new FixedOrchestratorStore()

/** Read one feature's fixed orchestrator record, when one exists. */
export async function readFixedOrchestrator(
  workspace: string,
  feature: string,
): Promise<FixedOrchestratorRecord | undefined> {
  const state = await fixedOrchestratorStore.read()
  return state.orchestrators[fixedOrchestratorKey(workspace, feature)]
}

/** Read every recorded fixed orchestrator record. */
export async function readFixedOrchestrators(): Promise<FixedOrchestratorRecord[]> {
  return Object.values((await fixedOrchestratorStore.read()).orchestrators)
}

/**
 * Ensure the feature has a fixed orchestrator Session id, recording the
 * supplied candidate only when none is recorded yet (first writer wins).
 *
 * The first-finalisation hook records the id and then actually materialises
 * the Session (see `materialiseFixedOrchestratorAtFinalisation`). Delegates
 * call this too, which is the on-demand fallback for a feature whose first
 * ticket was already pending before this record existed.
 * @param input - feature identity and the candidate Session id.
 * @returns the recorded record and whether this call created it.
 */
export async function ensureFixedOrchestratorSession(input: {
  workspace: string
  feature: string
  sessionId: string
  at?: string
}): Promise<{ record: FixedOrchestratorRecord; created: boolean }> {
  const key = fixedOrchestratorKey(input.workspace, input.feature)
  let created = false
  const record = await fixedOrchestratorStore.run(async (state) => {
    const existing = state.orchestrators[key]
    if (existing !== undefined) return existing
    const record: FixedOrchestratorRecord = {
      workspace: input.workspace,
      feature: input.feature,
      sessionId: input.sessionId,
      createdAt: input.at ?? new Date().toISOString(),
    }
    state.orchestrators[key] = record
    created = true
    return record
  })
  return { record, created }
}

/**
 * Pin the subagent catalog name of the fixed orchestrator once: the name is
 * derived from the first 8 characters of the fixed orchestrator's Session id
 * (pinned at first finalisation) and must stay the same for every later run
 * of this feature.
 * @returns the pinned name (or the supplied one when there is no record).
 */
export async function pinFixedOrchestratorName(input: {
  workspace: string
  feature: string
  sessionId: string
  name: string
}): Promise<string> {
  const key = fixedOrchestratorKey(input.workspace, input.feature)
  return await fixedOrchestratorStore.run(async (state) => {
    const record = state.orchestrators[key]
    if (record === undefined || record.sessionId !== input.sessionId) return input.name
    if (record.name === undefined) record.name = input.name
    return record.name
  })
}

/** Mark the fixed orchestrator Session as materialised (first finalisation or delegate fallback). */
export async function markFixedOrchestratorSpawned(input: {
  workspace: string
  feature: string
  sessionId: string
  at?: string
}): Promise<void> {
  const key = fixedOrchestratorKey(input.workspace, input.feature)
  await fixedOrchestratorStore.run(async (state) => {
    const record = state.orchestrators[key]
    if (record === undefined || record.sessionId !== input.sessionId) return
    if (record.spawnedAt === undefined) record.spawnedAt = input.at ?? new Date().toISOString()
  })
}

/**
 * Run one guarded read-modify-write against the fixed-orchestrator records
 * inside the module-level store's serialised queue.
 *
 * Use this when the decision depends on the record read inside the mutation
 * (for example the legacy migration replacing only an unmaterialised
 * placeholder). Constructing a separate `FixedOrchestratorStore` would have
 * its own queue and could overwrite a concurrent write made through this
 * singleton.
 */
export async function mutateFixedOrchestratorState<T>(
  mutate: (state: FixedOrchestratorState) => Promise<T>,
): Promise<T> {
  return await fixedOrchestratorStore.run(mutate)
}

/**
 * The agent preset a fixed orchestrator Session actually records, read from
 * its durable projection (falling back to the creation header). A Session
 * whose log records no preset returns undefined.
 * @param ctx - Host context carrying the session query service.
 * @param sessionId - fixed orchestrator Session id.
 * @returns the recorded preset id, or undefined when none is recorded or the Session cannot be read.
 */
export async function fixedOrchestratorRecordedPreset(
  ctx: Context,
  sessionId: string,
): Promise<string | undefined> {
  try {
    const observation = await ctx.sessionQuery.observeSession(SessionId(sessionId))
    try {
      const values = observation.projections?.values as unknown as Record<string, unknown> | undefined
      const projected = values?.agentPreset
      if (typeof projected === 'string') return projected
      return observation.header.agentPreset
    } finally {
      observation[Symbol.dispose]()
    }
  } catch {
    return undefined
  }
}

/**
 * Rotate a feature's fixed orchestrator record onto a fresh Session id.
 *
 * Used when the recorded Session cannot be re-composed to the workbench
 * preset in place (it already started a turn under the inherited preset, or a
 * cold Session would have to be resumed just to be re-selected). The old id is
 * kept in `previousSessionIds` for audit and readback; the caller then
 * materialises the new id exactly like a first spawn. The record's `name`
 * follows the new id because DSH catalog names are derived from it.
 * @param input - feature identity and the Session id the record currently names.
 * @returns the updated record, or undefined when no matching record exists.
 */
export async function rotateFixedOrchestratorPresetSession(input: {
  workspace: string
  feature: string
  fromSessionId: string
  at?: string
}): Promise<FixedOrchestratorRecord | undefined> {
  const key = fixedOrchestratorKey(input.workspace, input.feature)
  return await fixedOrchestratorStore.run(async (state) => {
    const record = state.orchestrators[key]
    if (record === undefined || record.sessionId !== input.fromSessionId) return record
    const previous = record.previousSessionIds ?? []
    const sessionId = randomUUID()
    record.previousSessionIds = previous.includes(record.sessionId)
      ? previous
      : [...previous, record.sessionId]
    record.sessionId = sessionId
    record.name = orchestratorSessionName(input.feature, sessionId)
    record.createdAt = input.at ?? new Date().toISOString()
    delete record.spawnedAt
    return record
  })
}

export interface MaterialiseFixedOrchestratorInput {
  /** Host context carrying the subagent runtime. */
  ctx: Context
  workspace: string
  feature: string
  /**
   * The live Portfolio Controller Agent that becomes the child's direct parent.
   * Absent when no Portfolio Controller exists yet: the record is still
   * reserved and named, and the first delegate materialises it later.
   */
  parent?: Agent
  signal?: AbortSignal
}

/**
 * Actually create the feature's fixed orchestrator Session at its first
 * finalisation (`draft -> pending`), before any run is delegated.
 *
 * The Session is spawned through the official `spawn` subagent provider as a
 * named child of the Portfolio Controller, with the feature directory as its
 * cwd. It is therefore observable in the controller catalog from now on.
 * No run grant exists at this point, so the initial activation carries the
 * whole role and report contract (`fixedOrchestratorActivationPrompt`: the
 * contract once, then the compact standby card) and a pre-grant orchestrator
 * scope keeps its role/tool whitelist until the first delegate replaces that
 * scope with the grant-bearing one and wakes the Session with the compact
 * start card through `ctx.subagents.sendMessage`.
 *
 * The call is idempotent: once `spawnedAt` is recorded, or a live scope
 * already exists for the Session, it does nothing. When the Session has never
 * been created (a legacy feature whose first ticket was already pending),
 * `delegate` performs the on-demand spawn with this same Session id.
 * @param input - Host context, feature identity and the live controller parent when one exists.
 * @returns the fixed-orchestrator record and whether this call spawned it.
 */
export async function materialiseFixedOrchestratorAtFinalisation(
  input: MaterialiseFixedOrchestratorInput,
): Promise<{ record: FixedOrchestratorRecord; spawned: boolean }> {
  const { ctx, workspace, feature } = input
  const parent = input.parent
  input.signal?.throwIfAborted()
  const ensured = await ensureFixedOrchestratorSession({
    workspace,
    feature,
    sessionId: randomUUID(),
  })
  let record = ensured.record
  if (record.spawnedAt !== undefined) return { record, spawned: false }

  // The Session is named from its own fixed id, not from a grant: the name is
  // therefore available at first finalisation, before any grant exists, and
  // every later delegate pins and reuses exactly this name.
  const name = await pinFixedOrchestratorName({
    workspace,
    feature,
    sessionId: record.sessionId,
    name: record.name ?? orchestratorSessionName(feature, record.sessionId),
  })
  record = { ...record, name }
  // Without a Portfolio Controller there is no parent to create the Session
  // under yet: the reserved record and its name are kept, and the first
  // delegate (which is called by the controller) materialises it.
  if (parent === undefined) return { record, spawned: false }
  // A scope can only already exist when another path (or a restore from a
  // durable grant) already materialised this Session. Never spawn a duplicate.
  if (orchestratorScopes.has(record.sessionId)) return { record, spawned: false }

  const maxDepth = ctx.subagents.resolveMaxDepth()
  if (typeof maxDepth === 'number' && maxDepth < ORCHESTRATOR_MIN_SUBAGENT_DEPTH) {
    ctx.logger.warn(
      'superagent: the fixed orchestrator Session for %s was not created at first finalisation: '
        + 'Host setting subagent.maxDepth is %s, but an orchestrator needs %s',
      feature,
      String(maxDepth),
      String(ORCHESTRATOR_MIN_SUBAGENT_DEPTH),
    )
    return { record, spawned: false }
  }

  // The orchestrator role (tool whitelist) is decided at agent/created from
  // the scope registry. At finalisation no grant exists yet, so the scope is a
  // pre-grant placeholder: its empty grantId cannot start a run, and the
  // standby card that closes the activation prompt tells the Session not to
  // call any tool. The role and report contract is delivered by that same
  // activation, ahead of the card. The first delegate registers the
  // grant-bearing scope for the same Session and wakes it with the compact
  // start card by sendMessage.
  orchestratorScopes.register({
    sessionId: record.sessionId,
    workspace,
    feature,
    grantId: '',
    authorizedBy: String(parent.id),
    name,
    plan: [],
    startedAt: new Date().toISOString(),
    started: false,
  })
  const modelOptions = agentModelOptions(parent)
  const agentPreset = workbenchSubagentAgentPreset(ctx)
  let activation
  try {
    activation = await ctx.subagents.startActivation({
      provider: 'spawn',
      label: orchestratorActivationLabel(ctx, feature),
      name,
      childId: SessionId(record.sessionId),
      parent,
      signal: input.signal ?? new AbortController().signal,
      cwd: orchestratorWorkingDirectory(workspace, feature),
      prompt: [{ type: 'text', text: fixedOrchestratorActivationPrompt({ workspace, feature }) }],
      delivery: 'caller',
      ...(agentPreset === undefined ? {} : { agentPreset }),
      ...(modelOptions === undefined ? {} : { agentOptions: modelOptions }),
      ...(typeof maxDepth === 'number' ? { maxDepth } : {}),
    })
  } catch (error) {
    orchestratorScopes.release(record.sessionId)
    throw error
  }
  const spawnedAt = new Date().toISOString()
  try {
    await markFixedOrchestratorSpawned({ workspace, feature, sessionId: record.sessionId, at: spawnedAt })
    record = { ...record, spawnedAt }
  } catch (error) {
    ctx.logger.warn(
      'superagent: recording that the fixed orchestrator Session was spawned at first finalisation failed: %o',
      error,
    )
  }
  // Nobody waits for this standby turn. Keep its outcome observable in the log
  // but do not report a run failure: no run has been authorised yet.
  void activation.result.then((result) => {
    if (result.stopReason !== 'completed') {
      ctx.logger.warn(
        'superagent: the fixed orchestrator Session %s created at first finalisation ended with %s before any run was delegated',
        record.sessionId,
        String(result.stopReason),
      )
    }
  }, (error: unknown) => {
    ctx.logger.warn(
      'superagent: the fixed orchestrator Session %s created at first finalisation failed before any run was delegated: %o',
      record.sessionId,
      error,
    )
  })
  return { record, spawned: true }
}

/**
 * Whether a caller is a subagent-origin Session.
 *
 * The Host itself constructs minimal, Agent-shaped principals that carry only
 * `id`: the planning wake-up scan Agent (`planning-wakeup.ts`) and the cold
 * auto-scheduler controller (`portfolio-auto-schedule.ts`). They are Host
 * internal scanners, never subagents, so a missing `session` must delegate to
 * the base Workspace binding instead of being treated as an orchestrator.
 * @param agent - the caller, which may be one of those minimal principals.
 * @returns true only for a real Agent whose Session origin is `subagent`.
 */
function isSubagentSession(agent: Agent): boolean {
  const session = (agent as { session?: Agent['session'] }).session
  return session !== undefined && session.header.origin === 'subagent'
}

/**
 * Make Workspace operations accept a live orchestrator Session through the
 * grant's Workspace root. The orchestrator itself is a subagent-origin Session
 * and is never bound as a Domain Lead; every operation it performs (Task
 * reads, Task Packet validation, Worker dispatch, integration, Context
 * appends) resolves its root from the orchestrator scope registered at
 * delegation time — the same root the grant carries.
 * @param workspace - the original Workspace operations.
 * @returns Workspace operations with the orchestrator-scope delegation layer.
 */
export function withOrchestratorWorkspaceBinding(workspace: WorkspaceOperations): WorkspaceOperations {
  return {
    ...workspace,
    async requireBoundMain(input): Promise<WorkspaceResult> {
      const agent = input.agent
      const sessionId = String(agent.id)
      let scope = orchestratorScopes.get(sessionId)
      if (scope === undefined && isSubagentSession(agent)) {
        // The scope registry is process memory and can legitimately drop while
        // its Session is still alive (a settle race, a suspension boundary, a
        // Host restart). The durable run grant still names the exact Session,
        // so re-derive the role by agent id before concluding it cannot be
        // bound; otherwise a temporary state loss becomes a dispatch failure.
        scope = await restoreOrchestratorScope(sessionId)
        if (scope === undefined) {
          // A genuine Worker sits below the orchestrator depth and keeps the
          // base refusal unchanged. A Session at orchestrator depth without
          // any durable grant is a missing-role state, not a Worker, so it
          // must not reuse the misleading worker-not-eligible wording.
          if (delegationDepthOf(agent) >= ORCHESTRATOR_MIN_SUBAGENT_DEPTH) {
            return workspace.requireBoundMain(input)
          }
          throw new WorkspaceOperationError(
            'orchestrator-scope-missing',
            `orchestrator-scope-missing: Session ${sessionId} is at the orchestrator delegation depth but has `
              + 'neither an in-memory orchestrator scope nor a durable run grant naming it as an orchestrator. '
              + 'The grant was revoked or never issued, so the Portfolio Controller must delegate the run again. '
              + 'No Workspace operation was performed.',
            { sessionId },
          )
        }
      }
      if (scope === undefined) return workspace.requireBoundMain(input)
      return {
        workspace: {
          root: scope.workspace,
          title: scope.feature,
          initEligible: false,
          origin: 'imported',
          planningSessionId: scope.authorizedBy,
          registered: true,
        },
      }
    },
  }
}
