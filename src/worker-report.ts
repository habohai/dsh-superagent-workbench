/**
 * Structured Worker Report contract.
 *
 * A Worker submits its Report as one JSON object in the final assistant
 * message. The message may wrap that object in natural-language prose or a
 * markdown code fence: the Worker reader takes the LAST syntactically valid
 * top-level JSON object and then applies the same strict schema and business
 * rules. Fields are never relaxed: `status`, `artifacts`, `verification`,
 * `commits` and `needs` must still be valid.
 *
 * The JSON schema describes the Report shape; this module adds the
 * business rules the schema cannot express: `done` requires non-empty
 * verification evidence from checks that actually ran, all-skipped evidence
 * (for example Playwright `8 skipped / 0 passed`) is not a verification pass,
 * and every non-`done` status must explain the reason and completed portion
 * in `continuation`.
 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import { REPORT_NEEDS, REPORT_STATUSES, normalizeReportNeeds } from './task-tickets.js'
import type { ReportNeed, ReportStatus } from './task-tickets.js'
import { conflictingReportNeeds, executionStateForReportStatus } from './task-stage.js'

/** Report fields fixed by the Task Packet delivery contract. */
export const WORKER_REPORT_FIELDS = [
  'status',
  'artifacts',
  'verification',
  'unresolved',
  'continuation',
] as const

/**
 * Optional Report field carrying the commit SHA(s) a write Task produced.
 * Integration requires it for a `done` Report and verifies every SHA against
 * the task branch history; it is optional at the transport level because a
 * read-only Task has no commit.
 */
export const WORKER_REPORT_OPTIONAL_FIELDS = ['commits', 'needs'] as const

/** Validated structured Report returned by a Worker. */
export interface WorkerReport {
  status: ReportStatus
  artifacts: string[]
  verification: string[]
  unresolved: string[]
  continuation: string
  /** Commit SHA(s) produced by a write Task; required for integration of a done Report. */
  commits?: string[]
  /**
   * Structured human needs. answer pairs with a needs-decision Report, review
   * with a done Report, blocked with a blocked or failed Report; the Host
   * rejects any other combination.
   */
  needs?: ReportNeed[]
}

/** Object-rooted JSON Schema of the Worker Report, exported for prompt guidance. */
export const WORKER_REPORT_JSON_SCHEMA: ObjectJsonSchema = {
  type: 'object',
  properties: {
    status: {
      type: 'string',
      enum: [...REPORT_STATUSES],
      description: 'done, blocked, needs-decision, or failed.',
    },
    artifacts: {
      type: 'array',
      items: { type: 'string' },
      description: 'Artifacts produced per repository (paths, commits, or changes).',
    },
    verification: {
      type: 'array',
      items: { type: 'string' },
      description: 'Verification evidence: the actual commands run and their executed pass/fail results. Required and non-empty for a done Report. A run that reports 0 passed with every check skipped (for example Playwright 8 skipped / 0 passed) is not a verification pass: report blocked or needs-decision with the reason each skipped acceptance check could not run and the missing environment or condition.',
    },
    unresolved: {
      type: 'array',
      items: { type: 'string' },
      description: 'Open questions or risks.',
    },
    continuation: {
      type: 'string',
      description: 'Continuation information; a non-done Report must state the reason and what was completed.',
    },
    commits: {
      type: 'array',
      items: { type: 'string' },
      description: 'Commit SHA(s) produced by this Task; a done Report for a write Task must list at least one, and every SHA must be on the task branch after the baseline.',
    },
    needs: {
      type: 'array',
      items: { type: 'string', enum: [...REPORT_NEEDS] },
      description: 'Optional structured human needs: answer with a needs-decision Report, review with a done Report, blocked with a blocked or failed Report. The Host rejects conflicting combinations.',
    },
  },
  required: [...WORKER_REPORT_FIELDS],
  additionalProperties: false,
}

/** Result of validating one captured structured Report. */
export type WorkerReportValidation =
  | { ok: true; report: WorkerReport }
  | { ok: false; reason: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Verification cues that show a run executed no checks: a positive skip count
 * ("8 skipped", "skipped: 8", "8 tests skipped") or an explicit "all ...
 * skipped". The cues are matched after zero counts are stripped so that
 * "0 passed" is never mistaken for a pass.
 */
const SKIPPED_EVIDENCE_PATTERNS = [
  /(?:^|[^0-9])([1-9]\d*)\s+(?:tests?\s+|cases?\s+|checks?\s+|specs?\s+)?(?:skipped|pending)\b/iu,
  /\b(?:skipped|pending)["']?\s*[:=]\s*["']?([1-9]\d*)\b/iu,
  /\b(?:skipped|pending)\s+([1-9]\d*)\b/iu,
  /\b(?:all|everything)\b[^\n]{0,80}\b(?:skipped|pending)\b/iu,
  /(?:^|[^0-9])([1-9]\d*)\s*(?:个)?\s*(?:测试|用例|检查)?\s*(?:被)?(?:跳过|略过)/u,
  /(?:跳过|略过)\s*[:：]?\s*([1-9]\d*)(?!\d)/u,
  /(?:全部|所有|都)(?:被)?(?:跳过|略过)/u,
]

/**
 * Verification cues that show at least one check actually passed or failed.
 * Plain word forms cover "typecheck passed" / "build succeeded" without a
 * numeric count.
 */
const RESULT_EVIDENCE_PATTERNS = [
  /(?:^|[^0-9])([1-9]\d*)\s+(?:tests?\s+|cases?\s+|checks?\s+|specs?\s+)?(?:passed|passing|passes|failed|failing|failures?)\b/iu,
  /\b(?:passed|passing|passes|failed|failing|failures?)["']?\s*[:=]\s*["']?([1-9]\d*)\b/iu,
  /\b(?:all\s+(?:the\s+)?)?(?:tests?|checks?|specs?|suites?|build|typecheck|type-check|lint)\s+(?:have\s+|has\s+)?(?:passed|succeeded|failed|green)\b/iu,
  /\b(?:build|typecheck|type-check|lint)\s+(?:is\s+)?(?:green|passing|successful)\b/iu,
  /\bno\s+(?:test\s+)?(?:failures?|failing\s+tests?)\b/iu,
  /(?:^|[^0-9])([1-9]\d*)\s*(?:个)?\s*(?:测试|用例|检查)?\s*(?:通过|成功|失败)/u,
  /(?:通过|成功|失败)\s*[:：]?\s*([1-9]\d*)/u,
  /(?:测试|检查|构建|类型检查)(?:全部|都)?(?:通过|成功|失败)/u,
]

/**
 * Remove zero-count result phrases so "0 passed" / "0 failed" is never
 * mistaken for a pass or a failure. Common reporter shapes are covered
 * ("0 passed", "passed: 0", "0 个通过", "通过: 0").
 */
function stripZeroCounts(text: string): string {
  return text
    .replace(/\b0\s+(?:tests?\s+|cases?\s+|checks?\s+|specs?\s+)?(?:passed|passing|passes|failed|failing|failures?|skipped|pending)\b/giu, '0')
    .replace(/\b(?:passed|passing|passes|failed|failing|failures?|skipped|pending)["']?\s*[:=]\s*["']?0\b/giu, '0')
    .replace(/\b(?:skipped|pending)\s+0\b/giu, '0')
    .replace(/(?<!\d)0\s*(?:个)?\s*(?:测试|用例|检查)?\s*(?:通过|成功|失败|跳过|略过)/gu, '0')
    .replace(/(?:通过|成功|失败|跳过|略过)\s*[:：]?\s*0(?!\d)/gu, '0')
}

/**
 * Return the verification text when the evidence only reports skipped checks
 * (zero passed and no actual pass or fail result). A command that exits 0
 * with every check skipped is not a verification pass.
 * @param verification - Report verification entries.
 * @returns the joined evidence when the reported results are all skips, or
 *   `undefined` when there is no skip evidence or at least one real pass/fail
 *   result.
 */
export function allSkippedVerificationEvidence(verification: readonly string[]): string | undefined {
  const text = verification
    .filter((entry): entry is string => typeof entry === 'string')
    .map(entry => entry.trim())
    .filter(entry => entry !== '')
    .join('\n')
  if (text === '') return undefined
  const cleaned = stripZeroCounts(text)
  if (!SKIPPED_EVIDENCE_PATTERNS.some(pattern => pattern.test(cleaned))) return undefined
  if (RESULT_EVIDENCE_PATTERNS.some(pattern => pattern.test(cleaned))) return undefined
  return text
}

function normalizeList(field: string, value: unknown): { ok: true; items: string[] } | { ok: false; reason: string } {
  if (!Array.isArray(value)) {
    return { ok: false, reason: `Report ${field} must be an array of strings.` }
  }
  const items: string[] = []
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== 'string') {
      return { ok: false, reason: `Report ${field}[${index}] must be a string.` }
    }
    const text = entry.replace(/\r\n?/gu, '\n').trim()
    if (text === '') {
      return { ok: false, reason: `Report ${field}[${index}] must be a non-empty string.` }
    }
    items.push(text)
  }
  return { ok: true, items }
}

/** Result of reading one JSON value from the final assistant output. */
export type FinalAssistantJson =
  | { ok: true; value: unknown }
  | { ok: false; reason: string }

/**
 * Read a final assistant message whose whole text is one JSON object (or one
 * optional markdown code fence around it). Text blocks are joined in order.
 * This strict reader is what the auxiliary reviewer uses; Worker reports may
 * additionally surround the object with prose and go through
 * `parseWorkerReportOutput`, which extracts the last valid top-level object.
 * @param output - the child's final assistant output blocks.
 * @returns the parsed JSON value or a human-readable invalidity reason.
 */
export function parseFinalAssistantJsonOutput(output: readonly ContentBlock[]): FinalAssistantJson {
  const text = extractTextContent(output, { trim: true }).trim()
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/iu.exec(text)
  const json = (fenced === null ? text : (fenced[1] ?? '')).trim()
  if (json === '') {
    return { ok: false, reason: 'the final assistant message contains no Report JSON.' }
  }
  try {
    return { ok: true, value: JSON.parse(json) as unknown }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { ok: false, reason: `the final assistant message is not valid JSON: ${detail}` }
  }
}

/**
 * One syntactically valid top-level JSON object found in a message.
 * `start` is the offset of its opening brace and `end` the offset just past
 * its closing brace.
 */
interface EmbeddedJsonObject {
  start: number
  end: number
  value: unknown
}

/**
 * Locate the syntactically valid top-level JSON objects in one message.
 *
 * The scan is a string-aware brace walk, not a regular expression, so braces
 * inside JSON strings never end a candidate early. A candidate that parses as
 * JSON and is nested inside another parsed candidate is dropped, leaving only
 * the outer object. Invalid candidates are skipped so a later valid object can
 * still be found. Only `JSON.parse` runs: nothing is evaluated and no source
 * other than the given message text is read.
 * @param text - the Worker's final assistant text.
 * @returns valid top-level objects in document order.
 */
function topLevelJsonObjects(text: string): EmbeddedJsonObject[] {
  const found: EmbeddedJsonObject[] = []
  let cursor = 0
  while (cursor < text.length) {
    const start = text.indexOf('{', cursor)
    if (start === -1) break
    let next = start + 1
    let depth = 0
    let inString = false
    let escaped = false
    for (let index = start; index < text.length; index += 1) {
      const char = text[index]
      if (inString) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') inString = false
        continue
      }
      if (char === '"') {
        inString = true
        continue
      }
      if (char === '{') {
        depth += 1
        continue
      }
      if (char !== '}') continue
      depth -= 1
      if (depth !== 0) continue
      try {
        found.push({ start, end: index + 1, value: JSON.parse(text.slice(start, index + 1)) as unknown })
        // A valid object already covers everything nested inside it.
        next = index + 1
      } catch {
        // Not valid JSON at this position; keep scanning inside and after it.
      }
      break
    }
    cursor = next
  }
  return found.filter(candidate => !found.some(other => (
    other.start <= candidate.start
    && candidate.end <= other.end
    && (other.start < candidate.start || other.end > candidate.end)
  )))
}

/**
 * Parse the Worker Report JSON from the final assistant output and apply the
 * Task Packet Report rules. A pure JSON message (optionally fenced) is parsed
 * exactly as before. Otherwise the LAST syntactically valid top-level JSON
 * object in the message is taken, so a Report may be wrapped in prose or a
 * code fence; that object still goes through the original strict validation.
 * If several top-level objects exist the last one is the Report and is never
 * silently replaced by an earlier one when it fails validation. When no valid
 * object exists the strict reader's readable reason is returned.
 * @param output - the Worker's final assistant output blocks.
 * @returns the normalized Report or a human-readable invalidity reason.
 */
export function parseWorkerReportOutput(output: readonly ContentBlock[]): WorkerReportValidation {
  const parsed = parseFinalAssistantJsonOutput(output)
  if (parsed.ok) return validateWorkerReport(parsed.value)
  const text = extractTextContent(output, { trim: true }).trim()
  const embedded = text === '' ? undefined : topLevelJsonObjects(text).at(-1)
  if (embedded === undefined) return parsed
  return validateWorkerReport(embedded.value)
}

/**
 * Validate a captured structured Report and apply the Task Packet Report rules.
 * @param value - the parsed Report JSON value.
 * @returns the normalized Report or a human-readable invalidity reason.
 */
export function validateWorkerReport(value: unknown): WorkerReportValidation {
  if (!isRecord(value)) {
    return { ok: false, reason: 'the structured Report must be an object.' }
  }
  const allowed = new Set<string>([...WORKER_REPORT_FIELDS, ...WORKER_REPORT_OPTIONAL_FIELDS])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      return { ok: false, reason: `Report has unexpected field ${JSON.stringify(key)}.` }
    }
  }
  const status = value.status
  if (typeof status !== 'string' || !(REPORT_STATUSES as readonly string[]).includes(status)) {
    return {
      ok: false,
      reason: `Report status must be one of ${REPORT_STATUSES.join(', ')}; received ${JSON.stringify(status)}.`,
    }
  }
  const artifacts = normalizeList('artifacts', value.artifacts)
  if (!artifacts.ok) return artifacts
  const verification = normalizeList('verification', value.verification)
  if (!verification.ok) return verification
  const unresolved = normalizeList('unresolved', value.unresolved)
  if (!unresolved.ok) return unresolved
  let commits: string[] | undefined
  if (value.commits !== undefined) {
    const normalized = normalizeList('commits', value.commits)
    if (!normalized.ok) return normalized
    commits = normalized.items
  }
  let needs: ReportNeed[] | undefined
  if (value.needs !== undefined) {
    const normalized = normalizeReportNeeds(value.needs)
    if (!normalized.ok) return normalized
    const conflict = conflictingReportNeeds({
      needs: normalized.needs,
      reportStatus: status as ReportStatus,
      execution: executionStateForReportStatus(status as ReportStatus),
    })
    if (conflict !== undefined) return { ok: false, reason: conflict }
    if (normalized.needs.length > 0) needs = normalized.needs
  }
  if (typeof value.continuation !== 'string') {
    return { ok: false, reason: 'Report continuation must be a string.' }
  }
  const continuation = value.continuation.replace(/\r\n?/gu, '\n').trim()
  if (status === 'done' && verification.items.length === 0) {
    return {
      ok: false,
      reason: 'A done Report requires non-empty verification evidence.',
    }
  }
  if (status === 'done') {
    const allSkipped = allSkippedVerificationEvidence(verification.items)
    if (allSkipped !== undefined) {
      const sample = allSkipped.replace(/\s+/gu, ' ').trim().slice(0, 160)
      return {
        ok: false,
        reason: 'A done Report requires verification evidence from checks that actually executed; '
          + `all-skipped verification is not a verification pass (${JSON.stringify(sample)}). `
          + 'Report blocked or needs-decision with the reason every skipped acceptance check could not run and the missing environment or condition.',
      }
    }
  }
  if (status !== 'done' && continuation === '') {
    return {
      ok: false,
      reason: `A ${status} Report must state the reason and what was already completed in continuation.`,
    }
  }
  return {
    ok: true,
    report: {
      status: status as ReportStatus,
      artifacts: artifacts.items,
      verification: verification.items,
      unresolved: unresolved.items,
      continuation,
      ...(commits === undefined ? {} : { commits }),
      ...(needs === undefined ? {} : { needs }),
    },
  }
}
