/**
 * Shared writer for initialization context records.
 *
 * Range 1-3 execution (tickets 06-08) must append one initialization record
 * through this helper so every writer uses the fixed `workspace-init` author
 * and statement convention that the initialization state reconciliation reads.
 * The write goes through the T03 ContextOperations surface, so planning-Session
 * authority, validation, serialization, atomic writes, and supersession rules
 * stay in one place.
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContextLedgerAppendResult } from './context-ledger.js'
import type { ContextOperations } from './context-operations.js'
import type { ContextScopeEntry } from './context-record.js'
import { INIT_AUTHOR, initializationStatement, isInitRange } from './init-contract.js'
import type { InitRange } from './init-contract.js'

/** Input for appending one completed initialization context record. */
export interface InitializationRecordInput {
  /** Bound planning Session that performed/authorized the initialization. */
  agent: Agent
  /** Stable record id, unused in the ledger. */
  id: string
  /** Record date; defaults to the Host's current local date. */
  date?: string
  /** Selected initialization range (1-3; range 4 writes no record). */
  range: InitRange
  /** Requirement source for range 2, when provided. */
  requirementSource?: string
  /** Impact scope entries for the record (for example the generated docs). */
  scope: ContextScopeEntry[]
  /** Open questions carried by the record. */
  openQuestions?: string[]
  /** Links to generated or referenced files and sources. */
  links?: string[]
  /** Existing record ids to supersede atomically under T03 authority rules. */
  supersedes?: string[]
  /** Optional extra statement lines appended after the fixed prefix. */
  details?: string
  signal?: AbortSignal
}

/**
 * Render the Host's current local calendar date in YYYY-MM-DD form.
 * @param date - instant to render; defaults to now.
 * @returns the local date.
 */
export function localDateString(date: Date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * Render the fixed initialization statement, optionally followed by details.
 * @param input - selected range, requirement source, and extra details.
 * @returns the statement text starting with the fixed range/source prefix.
 */
export function renderInitializationStatement(input: {
  range: InitRange
  requirementSource?: string
  details?: string
}): string {
  const prefix = initializationStatement({
    range: input.range,
    requirementSource: input.range === 2 ? input.requirementSource : undefined,
  })
  const details = input.details?.trim()
  return details === undefined || details === '' ? prefix : `${prefix}\n${details}`
}

/**
 * Append one initialization Context record through the T03 ContextOperations
 * surface with the required `workspace-init` author and fixed statement prefix.
 * @param context - the plugin's shared context-record operations.
 * @param input - initialization record fields.
 * @returns the appended record result from the context ledger.
 */
export async function appendInitializationRecord(
  context: Pick<ContextOperations, 'append'>,
  input: InitializationRecordInput,
): Promise<ContextLedgerAppendResult> {
  if (!isInitRange(input.range)) {
    throw new Error('Initialization record range must be one of 1, 2, 3, or 4.')
  }
  if (input.range === 4) {
    throw new Error('Initialization range 4 must not write a context record.')
  }
  if (input.range !== 2
    && input.requirementSource !== undefined
    && input.requirementSource.trim() !== '') {
    throw new Error('Initialization requirementSource is only supported for range 2.')
  }
  const statement = renderInitializationStatement({
    range: input.range,
    ...(input.range === 2 && input.requirementSource !== undefined
      ? { requirementSource: input.requirementSource }
      : {}),
    ...(input.details === undefined ? {} : { details: input.details }),
  })
  return await context.append({
    agent: input.agent,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    record: {
      id: input.id,
      date: input.date ?? localDateString(),
      author: INIT_AUTHOR,
      origin: 'human-confirmed',
      status: 'confirmed',
      scope: input.scope,
      statement,
      ...(input.openQuestions === undefined ? {} : { openQuestions: input.openQuestions }),
      ...(input.supersedes === undefined ? {} : { supersedes: input.supersedes }),
      ...(input.links === undefined ? {} : { links: input.links }),
    },
  })
}
