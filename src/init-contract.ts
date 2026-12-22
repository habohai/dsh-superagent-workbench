/**
 * Shared initialization vocabulary for the Host and Client halves.
 *
 * The four initialization ranges are fixed, ordered, and have no default. This
 * module is pure so the browser bundle can render the same labels the Host
 * asks for without importing a DSH Client or Node package.
 */

/** The fixed initialization ranges. */
export type InitRange = 1 | 2 | 3 | 4

/** One fixed range option as the panel and fixed question see it. */
export interface InitRangeDefinition {
  readonly id: InitRange
  readonly label: string
  /** One sentence explaining what the range does. */
  readonly description: string
}

/** Fixed range definitions in their fixed order. */
export const INIT_RANGES: readonly InitRangeDefinition[] = [
  {
    id: 1,
    label: 'AGENTS basic info only',
    description: 'Fill only the fixed requirement slots in AGENTS.md; leave PRD and design alone.',
  },
  {
    id: 2,
    label: 'Basic info + PRD/design draft',
    description: 'Fill AGENTS.md and draft docs/prd.md and docs/design.md only when they are missing.',
  },
  {
    id: 3,
    label: 'Reconnaissance / current-state notes only',
    description: 'Read existing repos and docs and write a dated current-state note; do not change PRD or design.',
  },
  {
    id: 4,
    label: 'No initialization',
    description: 'Change no Workspace files and write no context record; only remember the choice.',
  },
] as const

/** Stable question id used for the fixed range question. */
export const INIT_RANGE_QUESTION_ID = 'workspace-init-range'

/** Stable question id used for the fixed optional requirement-source question. */
export const INIT_SOURCE_QUESTION_ID = 'workspace-init-requirement-source'

/** Stable prefix of the per-slot verification-config confirmation question ids. */
export const INIT_VERIFY_QUESTION_PREFIX = 'workspace-init-verify:'

/**
 * Stable question id used to confirm one repository slot's verification command.
 * @param slot - repository slot named by the WORKSPACE.md repository table.
 * @returns the question id for that slot.
 */
export function initVerifyQuestionId(slot: string): string {
  return `${INIT_VERIFY_QUESTION_PREFIX}${slot}`
}

/** Marker that an omitted requirement source is deliberately pending. */
export const REQUIREMENT_SOURCE_PENDING = '待补'

/**
 * Author recorded on initialization context records.
 *
 * Range 1-3 execution (tickets 06-08) must append a context record with this
 * author and a statement rendered by `initializationStatement`, so the panel's
 * state/record consistency check and any later duplicate check can find it.
 */
export const INIT_AUTHOR = 'workspace-init'

/** Maximum accepted length of a requirement source value. */
export const MAX_REQUIREMENT_SOURCE_LENGTH = 2000

/**
 * Whether a value is one of the four fixed ranges.
 * @param value - untrusted candidate.
 * @returns whether it names a fixed range.
 */
export function isInitRange(value: unknown): value is InitRange {
  return value === 1 || value === 2 || value === 3 || value === 4
}

/**
 * Look up one fixed range definition.
 * @param range - fixed range id.
 * @returns the definition.
 */
export function initRangeDefinition(range: InitRange): InitRangeDefinition {
  const definition = INIT_RANGES.find(candidate => candidate.id === range)
  if (definition === undefined) throw new Error(`Unknown initialization range ${String(range)}`)
  return definition
}

/**
 * Render the option label used by the fixed question and the panel.
 * @param range - fixed range id.
 * @returns the exact option label.
 */
export function initRangeOptionLabel(range: InitRange): string {
  return `${range}. ${initRangeDefinition(range).label}`
}

/**
 * Render the fixed statement prefix of an initialization context record.
 * @param input - selected range and optional requirement source.
 * @returns the statement text.
 */
export function initializationStatement(input: { range: InitRange; requirementSource?: string }): string {
  const source = input.requirementSource?.trim() || REQUIREMENT_SOURCE_PENDING
  return `Workspace initialization (range ${input.range}).\nRequirement source: ${source}`
}

/**
 * Parse the fixed prefix of an initialization context record statement.
 * @param statement - whole statement text.
 * @returns range and requirement source, or undefined when not an initialization record.
 */
export function parseInitializationStatement(
  statement: string,
): { range: InitRange; requirementSource?: string } | undefined {
  const match = /^Workspace initialization \(range ([1-4])\)\.(?:\r?\n)Requirement source: ([^\r\n]*)/u.exec(
    statement.trim(),
  )
  if (match === null) return undefined
  const range = Number(match[1]) as InitRange
  const source = (match[2] ?? '').trim()
  const pending = source === '' || source === REQUIREMENT_SOURCE_PENDING || source === `(${REQUIREMENT_SOURCE_PENDING})`
  return {
    range,
    ...(pending ? {} : { requirementSource: source }),
  }
}

/** Fixed initialization prompt fields. */
export interface InitializationPromptInput {
  root: string
  title: string
  range: InitRange
  requirementSource?: string
}

/**
 * Render the fixed initialization prompt for the panel path and Agent-tool path.
 * @param input - Workspace identity and the selected range.
 * @returns the fixed prompt text.
 */
export function initializationPrompt(input: InitializationPromptInput): string {
  const definition = initRangeDefinition(input.range)
  const lines = [
    'Superagent Workbench initialization is ready.',
    `Workspace: ${input.title} (${input.root})`,
    `Selected initialization range: ${input.range} — ${definition.label}`,
  ]
  if (input.range === 2) {
    lines.push(`Requirement source: ${input.requirementSource?.trim() || REQUIREMENT_SOURCE_PENDING}`)
  }
  lines.push(
    'The initialization range is already selected. Do not ask the user for the range or requirement source again.',
    'Follow the workspace-init skill and execute only this selected range.',
  )
  if (input.range === 3) {
    lines.push(
      'Range 3 is reconnaissance only. Call the superagent_init tool with action "recon" to write the dated '
      + 'current-state note and append the range-3 initialization context record; it runs no requirements interview '
      + 'and does not create or change PRD or design. Keep the note findings agent-inferred.',
    )
  }
  if (input.range === 2) {
    lines.push(
      'Range 2 reuses the fixed requirements interview and AGENTS.md completion. Call the superagent_init tool with '
      + 'action "execute"; it then drafts docs/prd.md and docs/design.md only when they are missing, leaves existing '
      + 'files untouched, marks unknown items 待补, and appends the range-2 initialization context record. Do not ask '
      + 'extra requirements questions and do not write the requirement source, PRD, or design yourself.',
    )
  }
  if (input.range === 4) {
    lines.push(
      'Range 4 means no initialization: do not create or modify any Workspace file and do not write a context record.',
    )
  }
  if (input.range === 1 || input.range === 2) {
    lines.push(
      'In the same "execute" call, after the fixed interview, the tool also probes each WORKSPACE.md repository slot '
        + 'for verification-command candidates (package.json scripts, Makefile, CI configuration, README), asks the '
        + 'human to confirm one command for every slot that is not configured yet, and writes .scratch/verify-config.json '
        + 'only after that confirmation. Do not ask those questions yourself and do not write that file yourself.',
    )
  }
  return lines.join('\n')
}

/** Plugin-owned initialization state for one Workspace. */
export interface InitStateFacts {
  promptShown: boolean
  promptShownAt?: string
  lastRange?: InitRange
  lastSelectedAt?: string
  requirementSource?: string
}

/** Latest initialization context record found in the Workspace ledger. */
export interface InitFileFacts {
  recordId: string
  range: InitRange
  requirementSource?: string
  date: string
}

/** Latest plugin-recorded user selection for one Workspace. */
export interface InitSelectionFacts {
  range: InitRange
  requirementSource?: string
  selectedAt?: string
}

/** Difference between own state and the latest initialization record. */
export interface InitConflict {
  /** Conflicting field names: range, time, requirementSource, or record. */
  fields: string[]
  message: string
}

/** Initialization status as the panel and Agent tool display it. */
export interface InitStatusView {
  promptShown: boolean
  promptShownAt?: string
  eligible: boolean
  autoPrompt: boolean
  /** True when a range 1-3 selection has no initialization record yet. */
  pendingRecord: boolean
  /** Where the authoritative range facts came from. */
  source: 'file' | 'state' | 'none'
  range?: InitRange
  rangeLabel?: string
  requirementSource?: string
  /** ISO time from plugin state, or the record date when the file is authoritative. */
  selectedAt?: string
  state: InitStateFacts
  file?: InitFileFacts
  /** Latest user selection, which may be newer than the completed record in `file`. */
  selection?: InitSelectionFacts
  conflict?: InitConflict
}

/** Workspace fields returned alongside initialization status. */
export interface InitWorkspaceInfo {
  root: string
  title: string
  initEligible: boolean
  origin: string
  planningSessionId?: string
  projectId?: string
  registered: boolean
}

/** Result of reading initialization status. */
export interface InitStatusResult {
  found: boolean
  workspace?: InitWorkspaceInfo
  init?: InitStatusView
}

/** Result of claiming (marking shown) the initialization prompt. */
export interface InitClaimResult {
  found: boolean
  /** True only for the caller that transitioned the prompt from unshown to shown. */
  claimed: boolean
  workspace?: InitWorkspaceInfo
  init?: InitStatusView
}

/** Result of selecting a range from the panel. */
export interface InitSelectResult {
  status: 'selected'
  workspace: InitWorkspaceInfo
  init: InitStatusView
  range: InitRange
  requirementSource?: string
  selectedAt: string
  /** Whether a fixed initialization prompt was sent to the Domain Lead. */
  prompted: boolean
  planningSessionId?: string
  instruction?: string
  message: string
}
