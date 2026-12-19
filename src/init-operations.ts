/**
 * Initialization range selection and prompt lifecycle.
 *
 * The panel session command and the Agent tool share this one Host operation:
 * it persists the fixed selection state, owns the fixed user-questions asks,
 * creates or reuses the bound planning Session, and sends the fixed initialization
 * prompt. The Client never reads Workspace files or asks Agent questions.
 */

import { randomUUID } from 'node:crypto'
import { readFile, realpath, rm } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionPromptRequest } from '@deepseek-ai/dsh-api-session-controller'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AskUserQuestionAnswer, AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import { parseContextLedger } from './context-ledger-format.js'
import type { ContextOperations } from './context-operations.js'
import { contextLedgerPath } from './context-record.js'
import {
  INIT_AUTHOR,
  INIT_RANGE_QUESTION_ID,
  INIT_RANGES,
  INIT_SOURCE_QUESTION_ID,
  MAX_REQUIREMENT_SOURCE_LENGTH,
  REQUIREMENT_SOURCE_PENDING,
  initRangeDefinition,
  initRangeOptionLabel,
  initializationPrompt,
  isInitRange,
  parseInitializationStatement,
} from './init-contract.js'
import type {
  InitClaimResult,
  InitConflict,
  InitFileFacts,
  InitRange,
  InitSelectionFacts,
  InitSelectResult,
  InitStateFacts,
  InitStatusResult,
  InitStatusView,
  InitWorkspaceInfo,
} from './init-contract.js'
import { WorkspaceOperationError } from './workspace-operations.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import type { WorkspaceInitState, WorkspaceRecord, WorkspaceStore } from './workspace-store.js'
import { writeCurrentStateNote } from './init-recon.js'
import { appendInitializationRecord, localDateString } from './initialization-record.js'
import type { SlotKey } from './agents-md.js'
import { runRange1Interview } from './range1-interview.js'
import { runRange2Docs } from './init-range2-docs.js'

/** How long a fixed initialization question waits for a human answer. */
export const INIT_QUESTION_TIMEOUT_MS = 10 * 60 * 1000

/** Official user-questions rejection codes that mean no usable answer arrived. */
const NORMAL_NO_ANSWER_CODES: ReadonlySet<string> = new Set([
  'ASK_ABORTED',
  'ASK_CANCELLED',
  'ASK_TIMED_OUT',
])

/** Input shared by status/claim callers. */
export interface InitTargetInput {
  agent: Agent
  /** Workspace root; omitted resolves the bound main Workspace of the acting Session. */
  path?: string
  signal?: AbortSignal
}

/** Input for the panel's range selection. */
export interface InitPanelSelectInput extends InitTargetInput {
  range: InitRange
  requirementSource?: string
}

/** Input for the Agent-tool preparation call. */
export interface InitAgentPrepareInput {
  agent: Agent
  signal?: AbortSignal
}

/** Result of the Agent-tool preparation call. */
export interface InitPrepareResult {
  action: 'prepare'
  outcome: 'selected' | 'skipped'
  workspace: InitWorkspaceInfo
  init: InitStatusView
  message: string
  range?: InitRange
  rangeLabel?: string
  requirementSource?: string
  requirementSourcePending?: boolean
  instruction?: string
  nextSkill?: string
}

/** Result of running the selected range-3 reconnaissance. */
export interface InitReconResult {
  action: 'recon'
  outcome: 'completed'
  workspace: InitWorkspaceInfo
  init: InitStatusView
  range: 3
  rangeLabel: string
  notePath: string
  recordId: string
  links: string[]
  message: string
}

/** Result of executing the selected initialization range from an Agent turn. */
export interface InitExecuteResult {
  action: 'execute'
  outcome: 'executed' | 'pending' | 'skipped' | 'noop'
  workspace: InitWorkspaceInfo
  init: InitStatusView
  message: string
  range?: InitRange
  rangeLabel?: string
  recordId?: string
  recordPath?: string
  asked?: SlotKey[]
  filled?: SlotKey[]
  skipped?: SlotKey[]
  answered?: SlotKey[]
  createdAgents?: boolean
  pending?: boolean
  requirementSource?: string
  requirementSourcePending?: boolean
  generatedDocs?: string[]
  skippedDocs?: string[]
  links?: string[]
}

/** Operations exposed to the init tool and panel command. */
export interface InitOperations {
  status(input: InitTargetInput): Promise<InitStatusResult>
  claimPrompt(input: InitTargetInput): Promise<InitClaimResult>
  selectFromPanel(input: InitPanelSelectInput): Promise<InitSelectResult>
  prepareFromAgent(input: InitAgentPrepareInput): Promise<InitPrepareResult>
  executeFromAgent(input: InitAgentPrepareInput): Promise<InitExecuteResult>
  reconFromAgent(input: InitAgentPrepareInput): Promise<InitReconResult>
}

interface InitializationFacts {
  record?: InitFileFacts
  error?: string
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function localDateOf(iso: string): string | undefined {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return undefined
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function utcDateOf(iso: string): string | undefined {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return undefined
  return date.toISOString().slice(0, 10)
}

function stateFactsOf(init: WorkspaceInitState | undefined): InitStateFacts {
  const state = init ?? { promptShown: false }
  return {
    promptShown: state.promptShown,
    ...(state.promptShownAt === undefined ? {} : { promptShownAt: state.promptShownAt }),
    ...(state.lastRange === undefined ? {} : { lastRange: state.lastRange }),
    ...(state.lastSelectedAt === undefined ? {} : { lastSelectedAt: state.lastSelectedAt }),
    ...(state.requirementSource === undefined ? {} : { requirementSource: state.requirementSource }),
  }
}

function selectionFactsOf(init: WorkspaceInitState | undefined): InitSelectionFacts | undefined {
  if (init?.lastRange === undefined) return undefined
  return {
    range: init.lastRange,
    ...(init.lastRange === 2 && init.requirementSource !== undefined
      ? { requirementSource: init.requirementSource }
      : {}),
    ...(init.lastSelectedAt === undefined ? {} : { selectedAt: init.lastSelectedAt }),
  }
}

function completedSelectionOf(facts: InitializationFacts): InitSelectionFacts | undefined {
  const file = facts.record
  if (file === undefined) return undefined
  return {
    range: file.range,
    ...(file.requirementSource === undefined ? {} : { requirementSource: file.requirementSource }),
    selectedAt: file.date,
  }
}

function markPromptShown(init: WorkspaceInitState | undefined, now: string): WorkspaceInitState {
  const current = init ?? { promptShown: false }
  if (current.promptShown) return { ...current }
  return { ...current, promptShown: true, promptShownAt: now }
}

function selectionState(
  init: WorkspaceInitState | undefined,
  range: InitRange,
  requirementSource: string | undefined,
  now: string,
): WorkspaceInitState {
  const shown = markPromptShown(init, now)
  return {
    promptShown: shown.promptShown,
    ...(shown.promptShownAt === undefined ? {} : { promptShownAt: shown.promptShownAt }),
    lastRange: range,
    lastSelectedAt: now,
    ...(range === 2 && requirementSource !== undefined ? { requirementSource } : {}),
  }
}

function normalizeRequirementSource(range: InitRange, raw: unknown): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') {
    throw new WorkspaceOperationError('invalid-request', 'requirementSource must be a string.')
  }
  const text = raw.trim()
  if (range !== 2) {
    if (text !== '') {
      throw new WorkspaceOperationError(
        'invalid-request',
        'requirementSource is only supported for initialization range 2.',
      )
    }
    return undefined
  }
  if (text.length > MAX_REQUIREMENT_SOURCE_LENGTH) {
    throw new WorkspaceOperationError(
      'invalid-request',
      `requirementSource must be at most ${MAX_REQUIREMENT_SOURCE_LENGTH} characters.`,
    )
  }
  if (text === '' || text === REQUIREMENT_SOURCE_PENDING) return undefined
  return text
}

async function readInitializationFacts(root: string): Promise<InitializationFacts> {
  let content
  try {
    content = await readFile(contextLedgerPath(root), 'utf8')
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return {}
    throw error
  }
  if (content === '') return {}
  let parsed
  try {
    parsed = parseContextLedger(content)
  } catch (error) {
    return { error: `Context ledger is malformed: ${errorMessage(error)}` }
  }
  const initializationRecords = parsed.records.filter(entry => entry.record.author === INIT_AUTHOR)
  if (initializationRecords.length === 0) return {}
  const latest = initializationRecords[initializationRecords.length - 1]?.record
  if (latest === undefined) return {}
  const parsedStatement = parseInitializationStatement(latest.statement)
  if (parsedStatement === undefined) {
    return {
      error: `Latest initialization context record ${latest.id} does not carry the fixed initialization statement.`,
    }
  }
  return {
    record: {
      recordId: latest.id,
      range: parsedStatement.range,
      ...(parsedStatement.requirementSource === undefined
        ? {}
        : { requirementSource: parsedStatement.requirementSource }),
      date: latest.date,
    },
  }
}

async function readContextRecordIds(root: string): Promise<Set<string>> {
  let content
  try {
    content = await readFile(contextLedgerPath(root), 'utf8')
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return new Set()
    throw error
  }
  if (content === '') return new Set()
  return new Set(parseContextLedger(content).records.map(entry => entry.record.id))
}

function conflictOf(
  init: WorkspaceInitState | undefined,
  facts: InitializationFacts,
): InitConflict | undefined {
  const state = stateFactsOf(init)
  if (facts.record !== undefined) {
    const file = facts.record
    const fields: string[] = []
    if (state.lastRange === undefined || state.lastRange !== file.range) fields.push('range')
    if ((state.requirementSource ?? undefined) !== (file.requirementSource ?? undefined)) {
      fields.push('requirementSource')
    }
    const selectedDate = state.lastSelectedAt
    const sameDate = selectedDate !== undefined
      && (localDateOf(selectedDate) === file.date || utcDateOf(selectedDate) === file.date)
    if (!sameDate) {
      fields.push('time')
    }
    if (fields.length === 0) return undefined
    return {
      fields,
      message: `Initialization state conflicts with the latest initialization context record ${file.recordId} on `
        + `${fields.join(', ')}; the Workspace context record is authoritative.`,
    }
  }
  if (facts.error !== undefined) {
    return {
      fields: ['record'],
      message: facts.error,
    }
  }
  return undefined
}

function statusView(record: WorkspaceRecord, facts: InitializationFacts): InitStatusView {
  const state = stateFactsOf(record.init)
  const selection = selectionFactsOf(record.init)
  const file = facts.record
  const conflict = conflictOf(record.init, facts)
  let range: InitRange | undefined
  let requirementSource: string | undefined
  let selectedAt: string | undefined
  let source: InitStatusView['source'] = 'none'
  if (file !== undefined) {
    range = file.range
    requirementSource = file.requirementSource
    selectedAt = file.date
    source = 'file'
  } else if (state.lastRange !== undefined) {
    range = state.lastRange
    requirementSource = state.lastRange === 2 ? state.requirementSource : undefined
    selectedAt = state.lastSelectedAt
    source = 'state'
  }
  const pendingRecord = file === undefined
    && facts.error === undefined
    && state.lastRange !== undefined
    && state.lastRange !== 4
  const autoPrompt = record.initEligible && !state.promptShown && range === undefined
  return {
    promptShown: state.promptShown,
    ...(state.promptShownAt === undefined ? {} : { promptShownAt: state.promptShownAt }),
    eligible: record.initEligible,
    autoPrompt,
    pendingRecord,
    source,
    ...(range === undefined ? {} : { range, rangeLabel: initRangeDefinition(range).label }),
    ...(requirementSource === undefined ? {} : { requirementSource }),
    ...(selectedAt === undefined ? {} : { selectedAt }),
    state,
    ...(file === undefined ? {} : { file }),
    ...(selection === undefined ? {} : { selection }),
    ...(conflict === undefined ? {} : { conflict }),
  }
}

function assertNormalSession(agent: Agent): void {
  if (agent.session.header.origin === 'subagent') {
    throw new WorkspaceOperationError(
      'worker-not-eligible',
      'Worker (subagent-origin) Sessions cannot select or run Workspace initialization.',
    )
  }
}

/**
 * Create the shared initialization operation surface.
 * @param ctx - real DSH Host context with userQuestions, sessionController, and workspaceRegistry.
 * @param store - plugin-owned Workspace state store.
 * @param workspaces - shared Workspace entry operations and planning-Session bindings.
 * @returns initialization operations.
 */
export function createInitOperations(
  ctx: Context,
  store: WorkspaceStore,
  workspaces: WorkspaceOperations,
  context: Pick<ContextOperations, 'append'>,
): InitOperations {
  async function summaryFor(root: string): Promise<InitWorkspaceInfo> {
    const listed = await workspaces.list()
    const found = listed.workspaces.find(workspace => workspace.root === root)
    if (found === undefined) {
      throw new WorkspaceOperationError('workspace-not-found', `Workspace is not known to this plugin: ${root}`)
    }
    return {
      root: found.root,
      title: found.title,
      initEligible: found.initEligible,
      origin: found.origin,
      ...(found.planningSessionId === undefined ? {} : { planningSessionId: found.planningSessionId }),
      ...(found.projectId === undefined ? {} : { projectId: found.projectId }),
      registered: found.registered,
    }
  }

  async function readRecord(root: string): Promise<WorkspaceRecord> {
    const state = await store.read()
    const record = state.workspaces[root]
    if (record === undefined) {
      throw new WorkspaceOperationError('workspace-not-found', `Workspace is not known to this plugin: ${root}`)
    }
    return record
  }

  async function canonicalPath(agent: Agent, raw: string): Promise<string> {
    const text = raw.trim()
    if (text === '' || text.includes('\0')) {
      throw new WorkspaceOperationError('invalid-path', 'Workspace path must be a non-empty filesystem path.')
    }
    const target = isAbsolute(text) ? resolve(text) : resolve(ctx.workingDirectory.get(agent.session), text)
    try {
      return await realpath(target)
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        throw new WorkspaceOperationError('workspace-not-found', `Workspace directory does not exist: ${target}`)
      }
      throw error
    }
  }

  async function targetRoot(input: InitTargetInput): Promise<string | undefined> {
    if (input.path !== undefined) {
      const root = await canonicalPath(input.agent, input.path)
      await readRecord(root)
      return root
    }
    try {
      const { workspace } = await workspaces.requireBoundMain({ agent: input.agent, signal: input.signal })
      return workspace.root
    } catch (error) {
      if (error instanceof WorkspaceOperationError
        && (error.code === 'not-main-session'
          || error.code === 'workspace-not-found'
          || error.code === 'worker-not-eligible')) {
        return undefined
      }
      throw error
    }
  }

  async function askFixed(
    agent: Agent,
    questions: AskUserQuestionItem[],
    signal: AbortSignal | undefined,
  ): Promise<AskUserQuestionAnswer | undefined> {
    const timeout = new AbortController()
    const timer = setTimeout(() => {
      timeout.abort(new Error('Initialization question timed out.'))
    }, INIT_QUESTION_TIMEOUT_MS)
    const combined = signal === undefined ? timeout.signal : AbortSignal.any([signal, timeout.signal])
    try {
      return await ctx.userQuestions.ask({ questions, agent, signal: combined })
    } catch (error) {
      if (error !== null && typeof error === 'object') {
        const candidate = error as { name?: unknown; code?: unknown }
        if (candidate.name === 'UserQuestionError'
          && typeof candidate.code === 'string'
          && NORMAL_NO_ANSWER_CODES.has(candidate.code)) {
          return undefined
        }
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  async function askRange(
    agent: Agent,
    root: string,
    title: string,
    signal: AbortSignal | undefined,
  ): Promise<InitRange | undefined> {
    const result = await askFixed(agent, [{
      id: INIT_RANGE_QUESTION_ID,
      header: 'Initialize Workspace',
      question: `Choose the initialization range for Superagent Workspace "${title}" (${root}). `
        + 'There is no default; nothing is initialized until you choose a range.',
      options: INIT_RANGES.map(definition => ({
        label: initRangeOptionLabel(definition.id),
        description: definition.description,
      })),
    }], signal)
    if (result === undefined) return undefined
    const item = result.answers.find(answer => answer.id === INIT_RANGE_QUESTION_ID)
    if (item === undefined) return undefined
    const labels = new Map(INIT_RANGES.map(definition => [initRangeOptionLabel(definition.id), definition.id]))
    for (const selected of item.selected) {
      const matched = labels.get(selected)
      if (matched !== undefined) return matched
    }
    const custom = item.custom?.trim()
    if (custom === undefined || custom === '') return undefined
    const byLabel = labels.get(custom)
    if (byLabel !== undefined) return byLabel
    const numbered = /^([1-4])(?:\D|$)/u.exec(custom)
    if (numbered !== null) {
      const value = Number(numbered[1])
      if (isInitRange(value)) return value
    }
    return undefined
  }

  async function askRequirementSource(agent: Agent, signal: AbortSignal | undefined): Promise<string | undefined> {
    const result = await askFixed(agent, [{
      id: INIT_SOURCE_QUESTION_ID,
      header: 'Requirement source',
      question: 'Optionally provide the requirement source for the PRD/design draft. '
        + 'Leave it blank to mark it as 待补 (to be filled in later).',
    }], signal)
    if (result === undefined) return undefined
    const item = result.answers.find(answer => answer.id === INIT_SOURCE_QUESTION_ID)
    if (item === undefined) return undefined
    const text = (item.custom ?? item.selected.join(' ')).trim()
    if (text === '' || text === REQUIREMENT_SOURCE_PENDING) return undefined
    return text.slice(0, MAX_REQUIREMENT_SOURCE_LENGTH)
  }

  async function buildStatus(root: string): Promise<InitStatusView> {
    const record = await readRecord(root)
    return statusView(record, await readInitializationFacts(root))
  }

  const operations: InitOperations = {
    async status(input) {
      input.signal?.throwIfAborted()
      if (input.agent.session.header.origin === 'subagent') return { found: false }
      let root
      try {
        root = await targetRoot(input)
      } catch (error) {
        if (input.path !== undefined) throw error
        return { found: false }
      }
      if (root === undefined) return { found: false }
      const workspace = await summaryFor(root)
      const init = await buildStatus(root)
      return { found: true, workspace, init }
    },

    async claimPrompt(input) {
      input.signal?.throwIfAborted()
      if (input.agent.session.header.origin === 'subagent') return { found: false, claimed: false }
      let root
      try {
        root = await targetRoot(input)
      } catch (error) {
        if (input.path !== undefined) throw error
        return { found: false, claimed: false }
      }
      if (root === undefined) return { found: false, claimed: false }
      const now = new Date().toISOString()
      let claimed = false
      await store.run(async (state) => {
        const record = state.workspaces[root]
        if (record === undefined) {
          throw new WorkspaceOperationError('workspace-not-found', `Workspace is not known to this plugin: ${root}`)
        }
        if (record.init?.promptShown !== true) {
          claimed = true
          record.init = markPromptShown(record.init, now)
          record.updatedAt = now
        }
      })
      return {
        found: true,
        claimed,
        workspace: await summaryFor(root),
        init: await buildStatus(root),
      }
    },

    async selectFromPanel(input) {
      input.signal?.throwIfAborted()
      assertNormalSession(input.agent)
      if (!isInitRange(input.range)) {
        throw new WorkspaceOperationError('invalid-request', 'Initialization range must be one of 1, 2, 3, or 4.')
      }
      const range = input.range
      const requirementSource = normalizeRequirementSource(range, input.requirementSource)
      const root = await targetRoot(input)
      if (root === undefined) {
        throw new WorkspaceOperationError(
          'not-main-session',
          'No bound main Workspace is associated with the current Session.',
        )
      }
      const now = new Date().toISOString()
      let planningSessionId: string | undefined
      let newlyBoundAgent: Agent | undefined
      let title = ''
      await store.run(async (state) => {
        const record = state.workspaces[root]
        if (record === undefined) {
          throw new WorkspaceOperationError('workspace-not-found', `Workspace is not known to this plugin: ${root}`)
        }
        title = record.title
        record.init = selectionState(record.init, range, requirementSource, now)
        record.updatedAt = now
        let main = record.planningSessionId
        if (range !== 4 && main === undefined) {
          const project = ctx.workspaceRegistry.list().find(candidate => candidate.path === root)
          if (project === undefined) {
            throw new WorkspaceOperationError(
              'workspace-not-found',
              `Workspace is not registered as a DSH project: ${root}`,
            )
          }
          const created = await ctx.sessionController.create({ workspaceId: project.id })
          main = String(created.sessionId)
          record.planningSessionId = main
          newlyBoundAgent = ctx.agents.get(created.sessionId)
        }
        planningSessionId = main
      })
      if (newlyBoundAgent !== undefined) {
        await workspaces.notifyBound(newlyBoundAgent)
      }
      const instruction = initializationPrompt({
        root,
        title,
        range,
        ...(range === 2 && requirementSource !== undefined ? { requirementSource } : {}),
      })
      let prompted = false
      if (range !== 4 && planningSessionId !== undefined) {
        const signal = input.signal ?? new AbortController().signal
        const request: SessionPromptRequest = {
          requestId: brandString<SessionPromptRequest['requestId']>(randomUUID()),
          sessionId: brandString<SessionPromptRequest['sessionId']>(planningSessionId),
          mode: 'queue',
          content: [{ type: 'text', text: instruction }],
        }
        await ctx.sessionController.prompt(request, signal)
        prompted = true
      }
      const message = range === 4
        ? `Initialization range 4 (No initialization) selected for ${title}; no Workspace files or context record were changed.`
        : `Initialization range ${range} (${initRangeDefinition(range).label}) selected for ${title}; `
          + `sent the fixed initialization prompt to planning Session ${planningSessionId ?? 'none'}.`
      return {
        status: 'selected',
        workspace: await summaryFor(root),
        init: await buildStatus(root),
        range,
        ...(requirementSource === undefined ? {} : { requirementSource }),
        selectedAt: now,
        prompted,
        ...(planningSessionId === undefined ? {} : { planningSessionId }),
        instruction,
        message,
      }
    },

    async prepareFromAgent(input) {
      input.signal?.throwIfAborted()
      assertNormalSession(input.agent)
      const { workspace } = await workspaces.requireBoundMain({ agent: input.agent, signal: input.signal })
      const root = workspace.root
      let record = await readRecord(root)
      let facts = await readInitializationFacts(root)
      let status = statusView(record, facts)
      // Prepare executes the latest user selection. The completed context
      // record is authoritative only while no newer plugin selection exists.
      const latestSelection = status.selection ?? completedSelectionOf(facts)
      let range = latestSelection?.range
      let requirementSource = latestSelection?.range === 2 ? latestSelection.requirementSource : undefined
      if (range === undefined) {
        const shownAt = new Date().toISOString()
        await store.run(async (state) => {
          const current = state.workspaces[root]
          if (current === undefined) {
            throw new WorkspaceOperationError('workspace-not-found', `Workspace is not known to this plugin: ${root}`)
          }
          current.init = markPromptShown(current.init, shownAt)
          current.updatedAt = shownAt
        })
        range = await askRange(input.agent, root, record.title, input.signal)
        if (range === undefined) {
          record = await readRecord(root)
          facts = await readInitializationFacts(root)
          status = statusView(record, facts)
          return {
            action: 'prepare',
            outcome: 'skipped',
            workspace: await summaryFor(root),
            init: status,
            message: `Initialization prompt was skipped or timed out for ${record.title}; no range is selected.`,
          }
        }
        if (range === 2) {
          requirementSource = await askRequirementSource(input.agent, input.signal)
        }
        const selectedRange = range
        const selectedAt = new Date().toISOString()
        await store.run(async (state) => {
          const current = state.workspaces[root]
          if (current === undefined) {
            throw new WorkspaceOperationError('workspace-not-found', `Workspace is not known to this plugin: ${root}`)
          }
          current.init = selectionState(current.init, selectedRange, requirementSource, selectedAt)
          current.updatedAt = selectedAt
        })
        record = await readRecord(root)
        facts = await readInitializationFacts(root)
        status = statusView(record, facts)
      }
      if (range === undefined) {
        return {
          action: 'prepare',
          outcome: 'skipped',
          workspace: await summaryFor(root),
          init: status,
          message: `No initialization range is selected for ${record.title}.`,
        }
      }
      const definition = initRangeDefinition(range)
      const instruction = initializationPrompt({
        root,
        title: record.title,
        range,
        ...(range === 2 && requirementSource !== undefined ? { requirementSource } : {}),
      })
      const conflictMessage = status.conflict === undefined ? '' : ` ${status.conflict.message}`
      return {
        action: 'prepare',
        outcome: 'selected',
        workspace: await summaryFor(root),
        init: status,
        range,
        rangeLabel: definition.label,
        ...(range === 2
          ? {
              requirementSource,
              requirementSourcePending: requirementSource === undefined,
            }
          : {}),
        instruction,
        ...(range === 4 ? {} : { nextSkill: 'workspace-init' }),
        message: range === 4
          ? `Initialization range 4 (No initialization) is selected for ${record.title}; no Workspace files or context record will be changed.${conflictMessage}`
          : `Initialization range ${range} (${definition.label}) is selected for ${record.title}.${conflictMessage}`,
      }
    },

    async executeFromAgent(input) {
      input.signal?.throwIfAborted()
      assertNormalSession(input.agent)
      const prepared = await operations.prepareFromAgent(input)
      if (prepared.outcome === 'skipped' || prepared.range === undefined) {
        return {
          action: 'execute',
          outcome: 'skipped',
          workspace: prepared.workspace,
          init: prepared.init,
          message: prepared.message,
        }
      }
      if (prepared.range === 4) {
        return {
          action: 'execute',
          outcome: 'noop',
          workspace: prepared.workspace,
          init: prepared.init,
          message: `Initialization range 4 (No initialization) for ${prepared.workspace.title}; `
            + 'no Workspace files or context record were changed.',
          range: 4,
          rangeLabel: initRangeDefinition(4).label,
        }
      }
      if (prepared.range === 3) {
        throw new WorkspaceOperationError(
          'invalid-request',
          'Initialization range 3 reconnaissance must be run with action "recon", not action "execute".',
        )
      }
      const root = prepared.workspace.root
      if (prepared.range === 2) {
        const result = await runRange2Docs({
          root,
          title: prepared.workspace.title,
          agent: input.agent,
          context,
          ask: (questions, signal) => askFixed(input.agent, questions, signal),
          ...(prepared.requirementSource === undefined ? {} : { requirementSource: prepared.requirementSource }),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        const record = await readRecord(root)
        const facts = await readInitializationFacts(root)
        const status = statusView(record, facts)
        if (result.pending) {
          return {
            action: 'execute',
            outcome: 'pending',
            workspace: prepared.workspace,
            init: status,
            range: 2,
            rangeLabel: initRangeDefinition(2).label,
            message: `The fixed range 2 requirements interview timed out or was skipped for ${prepared.workspace.title}; `
              + 'no answers were written to AGENTS.md and no PRD/design draft or initialization record was added.',
            asked: result.asked,
            filled: result.filled,
            skipped: result.skipped,
            answered: result.answered,
            createdAgents: result.created,
            pending: true,
            requirementSourcePending: result.requirementSourcePending,
            ...(result.requirementSource === undefined ? {} : { requirementSource: result.requirementSource }),
            generatedDocs: [],
            skippedDocs: [],
            links: [],
          }
        }
        const docsMessage = result.docs
          .map(doc => `${doc.status === 'generated' ? 'generated' : 'skipped existing'} ${doc.path}`)
          .join('; ')
        return {
          action: 'execute',
          outcome: 'executed',
          workspace: prepared.workspace,
          init: status,
          range: 2,
          rangeLabel: initRangeDefinition(2).label,
          message: `Initialization range 2 completed for ${prepared.workspace.title}: asked ${result.asked.length} slot(s), `
            + `filled ${result.filled.length}, skipped ${result.skipped.length}, already answered ${result.answered.length}. `
            + `PRD/design: ${docsMessage}. `
            + `Appended initialization context record ${result.recordId}.`,
          ...(result.recordId === undefined ? {} : { recordId: result.recordId }),
          ...(result.recordPath === undefined ? {} : { recordPath: result.recordPath }),
          asked: result.asked,
          filled: result.filled,
          skipped: result.skipped,
          answered: result.answered,
          createdAgents: result.created,
          ...(result.requirementSource === undefined ? {} : { requirementSource: result.requirementSource }),
          requirementSourcePending: result.requirementSourcePending,
          generatedDocs: result.generatedDocs,
          skippedDocs: result.skippedDocs,
          links: result.links,
        }
      }
      const result = await runRange1Interview({
        root,
        title: prepared.workspace.title,
        agent: input.agent,
        context,
        ask: (questions, signal) => askFixed(input.agent, questions, signal),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      const record = await readRecord(root)
      const facts = await readInitializationFacts(root)
      const status = statusView(record, facts)
      const message = result.pending
        ? `The fixed range 1 requirements interview timed out or was skipped for ${prepared.workspace.title}; no answers were written to AGENTS.md and no initialization record was added.`
        : `Initialization range 1 completed for ${prepared.workspace.title}: asked ${result.asked.length} slot(s), `
          + `filled ${result.filled.length}, skipped ${result.skipped.length}, already answered ${result.answered.length}. `
          + `Appended initialization context record ${result.recordId}.`
      return {
        action: 'execute',
        outcome: result.pending ? 'pending' : 'executed',
        workspace: prepared.workspace,
        init: status,
        message,
        range: 1,
        rangeLabel: initRangeDefinition(1).label,
        ...(result.recordId === undefined ? {} : { recordId: result.recordId }),
        ...(result.recordPath === undefined ? {} : { recordPath: result.recordPath }),
        asked: result.asked,
        filled: result.filled,
        skipped: result.skipped,
        answered: result.answered,
        createdAgents: result.created,
        ...(result.pending ? { pending: true } : {}),
      }
    },

    async reconFromAgent(input) {
      input.signal?.throwIfAborted()
      assertNormalSession(input.agent)
      const { workspace } = await workspaces.requireBoundMain({ agent: input.agent, signal: input.signal })
      const root = workspace.root
      const record = await readRecord(root)
      const facts = await readInitializationFacts(root)
      const status = statusView(record, facts)
      const latestSelection = status.selection ?? completedSelectionOf(facts)
      if (latestSelection?.range !== 3) {
        const selected = latestSelection === undefined
          ? 'No initialization range is selected'
          : `Selected initialization range is ${latestSelection.range}, not range 3`
        throw new WorkspaceOperationError(
          'invalid-request',
          `${selected}; range 3 reconnaissance requires the selected initialization range to be 3.`,
        )
      }
      input.signal?.throwIfAborted()
      const date = localDateString()
      const existingIds = await readContextRecordIds(root)
      const recon = await writeCurrentStateNote(root, record.title, date)
      let idSequence = recon.sequence
      let recordId = idSequence === 1
        ? `init-range3-${date}`
        : `init-range3-${date}-${idSequence}`
      while (existingIds.has(recordId)) {
        idSequence += 1
        recordId = `init-range3-${date}-${idSequence}`
      }
      const links = [
        recon.relativePath,
        ...recon.facts.presentDocs.filter(doc => doc !== recon.relativePath),
      ]
      const scope = [
        { kind: 'doc' as const, value: recon.relativePath },
        ...recon.facts.repos.map(repo => ({ kind: 'repo' as const, value: repo.slot })),
      ]
      let appended
      try {
        appended = await appendInitializationRecord(context, {
          agent: input.agent,
          id: recordId,
          date,
          range: 3,
          scope,
          links,
          details: `Current-state note: ${recon.relativePath}`,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
      } catch (error) {
        await rm(recon.absolutePath, { force: true }).catch(() => undefined)
        throw error
      }
      const rangeLabel = initRangeDefinition(3).label
      return {
        action: 'recon',
        outcome: 'completed',
        workspace: await summaryFor(root),
        init: await buildStatus(root),
        range: 3,
        rangeLabel,
        notePath: recon.relativePath,
        recordId: appended.record.id,
        links,
        message: `Range 3 reconnaissance for ${record.title} wrote ${recon.relativePath} and appended initialization context record ${appended.record.id}. The note keeps its findings agent-inferred; no PRD or design was created or changed.`,
      }
    },
  }
  return operations
}
