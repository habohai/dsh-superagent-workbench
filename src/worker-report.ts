/**
 * Structured Worker Report contract.
 *
 * A Worker submits its Report through the official reserved
 * `structured_output` tool. The JSON schema constrains the transport shape;
 * this module adds the business rules the schema cannot express: `done`
 * requires non-empty verification evidence and every non-`done` status must
 * explain the reason and completed portion in `continuation`.
 */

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

/** Raw object-rooted JSON Schema requested from the official subagent runtime. */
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
      description: 'Verification evidence; required and non-empty for a done Report.',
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

/**
 * Validate a captured structured Report and apply the Task Packet Report rules.
 * @param value - the provider-validated `structured` value.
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
