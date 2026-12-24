/**
 * One model-written human sentence for the delivery-complete notifications.
 *
 * `run.completed` and `batch.advanced` are the only events that get a sentence
 * written by a cheap subagent: the Host hands the helper a small facts JSON,
 * the helper returns one line, and the Host splices that line into the template
 * and keeps the send right. `run.needs-human` / `run.failed` /
 * `run.orchestrator-failed` are urgent and
 * never wait for a model.
 *
 * The separation of duties is the point of this module:
 *
 * - the helper has no send path and no subscription write path; it is a
 *   read-only auxiliary child restricted to an empty tool allowlist
 *   ({@link NOTIFICATION_SUMMARY_ALLOWED_TOOLS}), so both the Feishu send tool
 *   and the `superagent_notify` subscription tool are denied to it,
 * - the helper only ever returns text; {@link createNotificationSender} decides
 *   whether, where and how many times a message is sent,
 * - every failure (timeout, throw, empty or over-long text) degrades to the
 *   plain template: a failed polish never suppresses a delivery.
 */

import { randomUUID } from 'node:crypto'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentActivation, SubagentActivationSpec } from '@deepseek-ai/dsh-subagent'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import type { HostLanguage } from './host-language.js'
import type { NotifyEvent } from './notification-events.js'
import type { NotifyEventKind } from './notification-store.js'
import { agentModelOptions } from './agent-model.js'
import { FEISHU_SEND_TOOL_NAME } from './notification-transport.js'
import type { NotificationWarn } from './notification-send.js'
import type { WorkerPolicyRegistry } from './worker-policy.js'

/**
 * Event kinds that get one model-written sentence. Kept as a tuple so a test
 * can assert the exact set and that the urgent kinds are absent.
 */
export const SUMMARY_NOTIFY_EVENT_KINDS = ['run.completed', 'batch.advanced'] as const

/** One event kind that may be summarized. */
export type SummaryNotifyEventKind = (typeof SUMMARY_NOTIFY_EVENT_KINDS)[number]

/** Default wall-clock budget for one summary; the send falls back afterwards. */
export const NOTIFICATION_SUMMARY_TIMEOUT_MS = 8000

/** Hard limit on the accepted sentence; longer text falls back to the template. */
export const NOTIFICATION_SUMMARY_MAX_CHARS = 80

/** Length the helper is asked to stay within (it is not a hard failure). */
export const NOTIFICATION_SUMMARY_PROMPT_MAX_CHARS = 40

/**
 * Tools the summary helper may call: none. The helper receives everything it
 * needs in the facts JSON and answers through `structured_output`, so the
 * allowlist is empty on purpose. The policy registry turns that into a deny
 * list over every tool except `run_code` and `structured_output`.
 */
export const NOTIFICATION_SUMMARY_ALLOWED_TOOLS: readonly string[] = []

/**
 * Tool names the helper must never hold: the subscription write tool and the
 * Feishu send tool. Both live outside this module, so the names are mirrored
 * here and a test asserts they still equal the exported constants.
 */
export const NOTIFICATION_SUMMARY_FORBIDDEN_TOOLS = [
  'superagent_notify',
  FEISHU_SEND_TOOL_NAME,
] as const

/** Mirror of the subscription tool name; asserted against `NOTIFY_TOOL_NAME`. */
export const NOTIFICATION_SUMMARY_SUBSCRIPTION_TOOL = NOTIFICATION_SUMMARY_FORBIDDEN_TOOLS[0]

/** Structure the helper's `structured_output` call must match. */
export const NOTIFICATION_SUMMARY_JSON_SCHEMA: ObjectJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['sentence'],
  properties: {
    sentence: {
      type: 'string',
      description: 'One plain sentence about the delivery, without greeting, promise or emoji.',
    },
  },
}

/** Ticket counts carried by the facts JSON. */
export interface NotificationSummaryTicketFacts {
  total: number
  done: number
  blocked: number
  needsDecision: number
}

/**
 * The only input the helper receives: durable facts about the delivery. It is
 * plain JSON, so the helper never sees the Workspace, the tickets or a tool.
 */
export interface NotificationSummaryFacts {
  event: SummaryNotifyEventKind
  feature: string
  workspace: string
  language: HostLanguage
  tickets: NotificationSummaryTicketFacts
  review?: {
    verdict: 'pass' | 'findings'
    cycle?: number
  }
  batch?: {
    batchId: string
  }
  /** Wall-clock duration the Host knows for this delivery, when it knows one. */
  elapsedMs?: number
}

/** Per-call facts the Host may know beyond the event itself. */
export interface NotificationSummaryInput {
  /** Duration of the run/delivery; omitted when the Host keeps no timing. */
  elapsedMs?: number
}

/** One request handed to a {@link NotificationSummaryRunner}. */
export interface NotificationSummaryRequest {
  facts: NotificationSummaryFacts
  /** The complete helper prompt: the instruction plus the facts JSON. */
  prompt: string
  language: HostLanguage
  /** Cancellation; fires when the timeout expires. */
  signal: AbortSignal
}

/**
 * Run the cheap helper once and return its raw text. Implementations may throw,
 * hang or return junk: the generator turns every outcome into a fallback.
 */
export interface NotificationSummaryRunner {
  run(request: NotificationSummaryRequest): Promise<string | undefined>
}

/**
 * Host-side summarizer used by the sender. It resolves to a single accepted
 * sentence, or `undefined` when the plain template must be used.
 */
export type NotificationSummarizer = (
  event: NotifyEvent,
  language: HostLanguage,
  input?: NotificationSummaryInput,
) => Promise<string | undefined>

/** Dependencies of {@link createNotificationSummaryGenerator}. */
export interface NotificationSummaryGeneratorDeps {
  /** The cheap helper (a subagent in production, a fake in tests). */
  runner: NotificationSummaryRunner
  /** Wall-clock budget; defaults to {@link NOTIFICATION_SUMMARY_TIMEOUT_MS}. */
  timeoutMs?: number
  /** Longest accepted sentence; defaults to {@link NOTIFICATION_SUMMARY_MAX_CHARS}. */
  maxChars?: number
  /** Readable warning sink (the Host logger). */
  warn?: NotificationWarn
}

/**
 * Whether one event kind gets a model-written sentence.
 * @param kind - the detected event kind.
 * @returns true only for `run.completed` and `batch.advanced`.
 */
export function summaryAppliesTo(kind: NotifyEventKind): boolean {
  return (SUMMARY_NOTIFY_EVENT_KINDS as readonly NotifyEventKind[]).includes(kind)
}

/**
 * Build the facts JSON the helper receives.
 *
 * Only durable, human-relevant facts go in: the feature, the ticket counts, the
 * review verdict and cycle, the batch id and — when the Host knows it — the
 * elapsed time. Nothing here grants or describes a capability.
 * @param event - the detected delivery-complete event.
 * @param language - Host output language for the returned sentence.
 * @param input - optional Host-known extras (elapsed time).
 * @returns the facts object (plain JSON).
 */
export function notificationSummaryFacts(
  event: NotifyEvent,
  language: HostLanguage,
  input: NotificationSummaryInput = {},
): NotificationSummaryFacts {
  if (!summaryAppliesTo(event.kind)) {
    throw new TypeError(
      `superagent-workbench: a notification summary is only defined for ${SUMMARY_NOTIFY_EVENT_KINDS.join(' / ')}; `
        + `received ${event.kind}.`,
    )
  }
  const needsDecision = event.tickets.filter(ticket => ticket.execution === 'needs-decision').length
  const done = event.tickets.filter(ticket => ticket.execution === 'done').length
  const blocked = event.tickets.filter(ticket => ticket.execution === 'blocked').length
  const facts: NotificationSummaryFacts = {
    event: event.kind as SummaryNotifyEventKind,
    feature: event.feature,
    workspace: event.workspace,
    language,
    tickets: {
      total: event.tickets.length,
      done,
      blocked,
      needsDecision,
    },
  }
  if (event.review !== undefined) {
    facts.review = {
      verdict: event.review.verdict,
      ...(event.review.cycle === undefined ? {} : { cycle: event.review.cycle }),
    }
  }
  if (event.batch !== undefined) {
    facts.batch = { batchId: event.batch.batchId }
  }
  if (input.elapsedMs !== undefined && Number.isFinite(input.elapsedMs) && input.elapsedMs >= 0) {
    facts.elapsedMs = Math.round(input.elapsedMs)
  }
  return facts
}

/**
 * Build the helper prompt: one short instruction plus the facts JSON.
 * @param facts - the facts JSON.
 * @returns the prompt text.
 */
export function notificationSummaryPrompt(facts: NotificationSummaryFacts): string {
  const zh = facts.language === 'zh'
  const rules = zh
    ? [
        `把这些事实写成一句人话，只写这一句，不超过 ${NOTIFICATION_SUMMARY_PROMPT_MAX_CHARS} 个汉字。`,
        '不要寒暄、不要承诺、不要解释、不要加 emoji、不要加标题或引号，不要编造事实里没有的内容。',
        '只用 structured_output 返回 {"sentence": "..."}，不要调用其他任何工具。',
      ]
    : [
        `Turn these facts into one plain sentence of at most ${NOTIFICATION_SUMMARY_PROMPT_MAX_CHARS} words; write only that sentence.`,
        'No greeting, no promise, no explanation, no emoji, no title or quotes, and never invent a fact that is not below.',
        'Answer only through structured_output as {"sentence": "..."}; call no other tool.',
      ]
  return [...rules, zh ? '事实 JSON：' : 'Facts JSON:', JSON.stringify(facts)].join('\n')
}

/**
 * Accept or reject one helper answer.
 *
 * The sentence is collapsed to a single line, stripped of wrapping quotes and
 * measured in characters; empty and over-long answers are rejected so the
 * template stays the safety net.
 * @param value - the raw helper answer.
 * @param maxChars - longest accepted sentence.
 * @returns the cleaned sentence, or undefined when it must fall back.
 */
export function normalizeNotificationSummary(
  value: unknown,
  maxChars: number = NOTIFICATION_SUMMARY_MAX_CHARS,
): string | undefined {
  if (typeof value !== 'string') return undefined
  const oneLine = value.replace(/\s+/gu, ' ').trim()
  const sentence = stripWrappingQuotes(oneLine).trim()
  if (sentence === '') return undefined
  if (Array.from(sentence).length > maxChars) return undefined
  return sentence
}

/**
 * Build the sender-facing summarizer: one timeout, one error boundary and the
 * empty / over-long fallbacks. The returned function never rejects, so a polish
 * failure can never suppress the message.
 * @param deps - the helper, its budget and the warning sink.
 * @returns the summarizer used by `createNotificationSender`.
 */
export function createNotificationSummaryGenerator(
  deps: NotificationSummaryGeneratorDeps,
): NotificationSummarizer {
  const timeoutMs = deps.timeoutMs ?? NOTIFICATION_SUMMARY_TIMEOUT_MS
  const maxChars = deps.maxChars ?? NOTIFICATION_SUMMARY_MAX_CHARS
  const warn = deps.warn ?? (() => undefined)

  return async (event, language, input) => {
    if (!summaryAppliesTo(event.kind)) return undefined
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      warn(`superagent-workbench: the ${event.kind} summary for feature ${event.feature} has no timeout budget; the plain template is sent.`)
      return undefined
    }
    let facts: NotificationSummaryFacts
    try {
      facts = notificationSummaryFacts(event, language, input)
    } catch (error) {
      warn(`superagent-workbench: the ${event.kind} summary for feature ${event.feature} could not be prepared (${errorText(error)}); the plain template is sent.`)
      return undefined
    }

    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const timedOut = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const reason = `the notification summary timed out after ${timeoutMs}ms`
          controller.abort(new Error(reason))
          reject(new Error(reason))
        }, timeoutMs)
      })
      const pending = deps.runner.run({
        facts,
        prompt: notificationSummaryPrompt(facts),
        language,
        signal: controller.signal,
      })
      // A helper that settles after the timeout must not surface as an
      // unhandled rejection: the send already degraded to the template.
      pending.catch(() => undefined)
      const value = await Promise.race([pending, timedOut])
      const summary = normalizeNotificationSummary(value, maxChars)
      if (summary === undefined) {
        warn(
          `superagent-workbench: the ${event.kind} summary for feature ${event.feature} was empty or longer than `
            + `${maxChars} characters; the plain template is sent.`,
        )
      }
      return summary
    } catch (error) {
      warn(
        `superagent-workbench: the ${event.kind} summary for feature ${event.feature} failed (${errorText(error)}); `
          + 'the plain template is sent.',
      )
      return undefined
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}

/** What the production runner needs from the Host. */
export interface SubagentNotificationSummaryDeps {
  /** The official subagent service (`ctx.subagents`). */
  subagents: Pick<{ startActivation(spec: SubagentActivationSpec): Promise<SubagentActivation> }, 'startActivation'>
  /**
   * The Worker policy registry. The helper is registered as a read-only
   * auxiliary child with {@link NOTIFICATION_SUMMARY_ALLOWED_TOOLS}, so it can
   * see neither the Feishu send tool nor the subscription tool.
   */
  policies: Pick<WorkerPolicyRegistry, 'registerReadOnlyReviewer' | 'discardReadOnlyReviewer'>
  /**
   * Resolve the Host Session that parents the helper. Returning undefined (no
   * live Domain Lead for the Workspace) degrades to the plain template instead
   * of waking another Session.
   */
  parent: (facts: NotificationSummaryFacts) => Agent | undefined | Promise<Agent | undefined>
  /** Working directory of the helper; defaults to the event Workspace. */
  cwd?: (facts: NotificationSummaryFacts) => string
  /** Optional explicit route the Host considers cheap; when absent the parent's current model is carried explicitly. */
  agentOptions?: AgentOptions
  /** Readable warning sink for launch/consumption problems. */
  warn?: NotificationWarn
}

/**
 * The production {@link NotificationSummaryRunner}: one `spawn` child per
 * summary, restricted by the Worker policy registry, asked for one structured
 * sentence. The Host (not the helper) keeps the message and the send right.
 * @param deps - subagent service, policy registry, parent resolution and route.
 * @returns the runner used by the generator.
 */
export function createSubagentNotificationSummaryRunner(
  deps: SubagentNotificationSummaryDeps,
): NotificationSummaryRunner {
  const warn = deps.warn ?? (() => undefined)
  return {
    async run(request) {
      const parent = await deps.parent(request.facts)
      if (parent === undefined) {
        throw new Error('no live Host Session is available to parent the summary helper')
      }
      const childId = SessionId(randomUUID())
      const policyId = String(childId)
      // Carry the parent's current model explicitly; the configured cheap route
      // still wins when a deployment names one.
      const agentOptions = deps.agentOptions ?? agentModelOptions(parent)
      deps.policies.registerReadOnlyReviewer(policyId, NOTIFICATION_SUMMARY_ALLOWED_TOOLS)
      let activation: SubagentActivation
      try {
        activation = await deps.subagents.startActivation({
          provider: 'spawn',
          label: `superagent progress summary ${request.facts.feature}`,
          childId,
          parent,
          signal: request.signal,
          cwd: deps.cwd?.(request.facts) ?? request.facts.workspace,
          prompt: [{ type: 'text', text: request.prompt }] as ContentBlock[],
          outputSchema: NOTIFICATION_SUMMARY_JSON_SCHEMA,
          delivery: 'caller',
          ...(agentOptions === undefined ? {} : { agentOptions }),
        })
      } catch (error) {
        deps.policies.discardReadOnlyReviewer(policyId)
        warn(
          `superagent-workbench: the summary helper for feature ${request.facts.feature} could not be launched: ${errorText(error)}.`,
        )
        throw error
      }
      try {
        const result = await activation.result
        if (result.stopReason !== 'completed') {
          const diagnostic = result.diagnostic === undefined || result.diagnostic === ''
            ? ''
            : `: ${result.diagnostic}`
          throw new Error(`the summary helper stopped with reason ${String(result.stopReason)}${diagnostic}`)
        }
        return sentenceOf(result.structured) ?? contentText(result.output)
      } finally {
        deps.policies.discardReadOnlyReviewer(policyId)
      }
    },
  }
}

function sentenceOf(structured: unknown): string | undefined {
  if (structured === null || typeof structured !== 'object') return undefined
  const sentence = (structured as { sentence?: unknown }).sentence
  return typeof sentence === 'string' ? sentence : undefined
}

function contentText(blocks: readonly ContentBlock[]): string | undefined {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

const QUOTE_CHARS = new Set(['"', "'", '`', '“', '”', '‘', '’'])

function stripWrappingQuotes(text: string): string {
  let start = 0
  let end = text.length
  while (start < end && QUOTE_CHARS.has(text[start])) start += 1
  while (end > start && QUOTE_CHARS.has(text[end - 1])) end -= 1
  return text.slice(start, end)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
