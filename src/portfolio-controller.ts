/**
 * The Portfolio Controller: one persistent, Workspace-unbound Session that
 * only schedules across Workspaces.
 *
 * The controller is a normal (never subagent-origin) Session whose one durable
 * identity lives in plugin data (`portfolio-controller.json`). It is never a
 * Workspace main Session and never resolves a Workspace from its working
 * directory: every cross-Workspace read or delegate names the Workspace root
 * explicitly. It may read need_you / run status across Workspaces and delegate
 * any (workspace, feature) to a fresh Run Orchestrator under its own grant,
 * whose `workspace` is that root and whose `authorizedBy` is the controller.
 *
 * It never defines: it cannot create tickets, change acceptance criteria, write
 * Context authority or change a permission boundary. That boundary is enforced
 * by its exact-Session-id role whitelist in worker-policy (only the read-only
 * tools and `superagent_portfolio`) plus the action whitelist below.
 */

import { mkdir, readdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionPromptRequest } from '@deepseek-ai/dsh-api-session-controller'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolGuardDenial } from '@deepseek-ai/dsh-tools'
import type { TaskOperations } from './task-operations.js'
import { normalizeTaskFeature } from './task-operations.js'
import { WorkspaceOperationError } from './workspace-operations.js'
import type { WorkspaceOperations, WorkspaceSummary } from './workspace-operations.js'
import type {
  WorkspaceRunDelegateResult,
  WorkspaceRunOperations,
  WorkspaceRunTaskPlan,
} from './workspace-run-operations.js'

/** Model-facing tool reserved for the one Portfolio Controller Session. */
export const PORTFOLIO_CONTROLLER_TOOL_NAME = 'superagent_portfolio'

/** The one line the controller uses to name its own role. */
export const PORTFOLIO_CONTROLLER_PROMPT_MARKER = 'Superagent Portfolio Controller'

/** Deterministic Session name of the one Portfolio Controller. */
export const PORTFOLIO_CONTROLLER_SESSION_NAME = 'portfolio-controller'

/** Read-only tools the controller may call in addition to its own tool. */
export const PORTFOLIO_CONTROLLER_READ_ONLY_TOOLS = ['read', 'glob', 'grep'] as const

/** Every tool name a Portfolio Controller Session may call. */
export const PORTFOLIO_CONTROLLER_TOOL_ALLOWLIST = [
  ...PORTFOLIO_CONTROLLER_READ_ONLY_TOOLS,
  PORTFOLIO_CONTROLLER_TOOL_NAME,
] as const

/** `superagent_portfolio` actions that only schedule or read. */
export const PORTFOLIO_CONTROLLER_ACTIONS = [
  'workspaces',
  'need_you',
  'status',
  'delegate',
] as const

/**
 * The initial instruction of the one Portfolio Controller Session.
 * @returns the controller's initial briefing text.
 */
export function portfolioControllerPrompt(): string {
  return [
    `# ${PORTFOLIO_CONTROLLER_PROMPT_MARKER}`,
    '',
    'You are the one persistent Portfolio Controller Session of Superagent Workbench. You are not bound to any Workspace.',
    'You schedule work across Workspaces; you never define it.',
    '',
    'You may use only the read-only tools (read, glob, grep) and `superagent_portfolio`:',
    '- action "workspaces": list the Superagent Workspaces and their roots.',
    '- action "need_you": read the person-stage tickets across Workspaces; optional "workspace" root filter.',
    '- action "status": read run status across Workspaces; optional "workspace" and "feature" filters.',
    '- action "delegate": schedule one (workspace, feature) by naming the explicit Workspace root, the feature and its Task Packet plan. The Host issues your own run grant (authorizedBy = this Session, workspace = that root) and spawns a Run Orchestrator bound to it.',
    '',
    'Always pass the Workspace root explicitly. Never rely on or report a working directory.',
    'Before delegating, read-only verify that the feature has a spec and ready tickets.',
    'Use the acceptance already recorded in the feature spec and tickets; never invent or widen it.',
    '',
    'You cannot create or edit tickets, change acceptance criteria, goals, non-goals or permissions, write Context authority or Context records, or change any permission boundary. Those belong to each Workspace main Session, and over-privileged calls are refused by the Host.',
    'Only schedule what the human has asked for.',
  ].join('\n')
}

/** A guard refusal for one controller Session's model-facing call. */
export interface PortfolioControllerDenial {
  reason: string
  info: { name: string; code: string }
}

/**
 * Role-aware guard for a Portfolio Controller Session's model-facing calls.
 * Every definition-authority tool or action is refused with an explicit error
 * instead of silently disappearing or widening Worker permissions.
 * @param sessionId - calling Session id.
 * @param toolName - model-facing tool name.
 * @param args - validated call arguments.
 * @returns a denial, or undefined when the call stays inside the whitelist.
 */
export function portfolioControllerToolDenial(
  sessionId: string,
  toolName: string,
  args: unknown,
): ToolGuardDenial | undefined {
  if (!portfolioControllerScopes.has(sessionId)) return undefined
  if (!(PORTFOLIO_CONTROLLER_TOOL_ALLOWLIST as readonly string[]).includes(toolName)) {
    return {
      reason: `Tool ${JSON.stringify(toolName)} is not in the Portfolio Controller whitelist `
        + '(superagent_portfolio and read-only tools). The Portfolio Controller schedules only: creating tickets, '
        + 'changing acceptance criteria, writing Context authority and changing permission boundaries belong to '
        + 'each Workspace main Session.',
      info: { name: 'SuperagentError', code: 'PORTFOLIO_CONTROLLER_TOOL_NOT_ALLOWED' },
    }
  }
  if (toolName !== PORTFOLIO_CONTROLLER_TOOL_NAME) return undefined
  const record = args !== null && typeof args === 'object' && !Array.isArray(args)
    ? args as Record<string, unknown>
    : {}
  const action = typeof record.action === 'string' ? record.action : ''
  if (!(PORTFOLIO_CONTROLLER_ACTIONS as readonly string[]).includes(action)) {
    return {
      reason: `Portfolio Controller Sessions may only call superagent_portfolio actions `
        + '"workspaces", "need_you", "status" and "delegate"; action '
        + `${JSON.stringify(action)} is not allowed. The controller schedules only and never defines tickets, `
        + 'acceptance criteria, Context authority or permission boundaries.',
      info: { name: 'SuperagentError', code: 'PORTFOLIO_CONTROLLER_ACTION_FORBIDDEN' },
    }
  }
  return undefined
}

/** Durable identity of the one Portfolio Controller Session. */
export interface PortfolioControllerRecord {
  /** The one controller Session id for this installation/profile. */
  sessionId: string
  /** Deterministic Session name. */
  name: string
  createdAt: string
  updatedAt: string
  /** ISO timestamp after which the initial controller briefing was accepted. */
  promptedAt?: string
}

/** The plugin-owned Portfolio Controller identity file. */
export interface PortfolioControllerState {
  version: 1
  controller?: PortfolioControllerRecord
}

/** Absolute path of the plugin's Portfolio Controller identity file. */
export function portfolioControllerStatePath(): string {
  return dshPath('data', 'dsh-superagent-workbench', 'portfolio-controller.json')
}

/** Working directory of the controller: plugin data, never a Workspace root. */
export function portfolioControllerWorkingDirectory(): string {
  return dshPath('data', 'dsh-superagent-workbench')
}

function emptyControllerState(): PortfolioControllerState {
  return { version: 1 }
}

/** Serialized, atomic access to the Portfolio Controller identity record. */
export class PortfolioControllerStore {
  private tail = Promise.resolve()

  /** Read the state without creating the file. */
  async read(): Promise<PortfolioControllerState> {
    let raw
    try {
      raw = await readFile(portfolioControllerStatePath(), 'utf8')
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return emptyControllerState()
      }
      throw error
    }
    let parsed
    try {
      parsed = JSON.parse(raw) as Partial<PortfolioControllerState> | null
    } catch {
      throw new Error(
        `superagent-workbench: portfolio controller state at ${portfolioControllerStatePath()} is not valid JSON`,
      )
    }
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== 1
      || (parsed.controller !== undefined
        && (parsed.controller === null || typeof parsed.controller !== 'object' || Array.isArray(parsed.controller)
          || typeof parsed.controller.sessionId !== 'string'))) {
      throw new Error(
        `superagent-workbench: portfolio controller state at ${portfolioControllerStatePath()} has an unsupported shape`,
      )
    }
    return {
      version: 1,
      ...(parsed.controller === undefined ? {} : { controller: parsed.controller }),
    }
  }

  /** Run one state mutation exclusively and persist it when the callback settles. */
  run<T>(mutate: (state: PortfolioControllerState) => Promise<T>): Promise<T> {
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

  private async write(state: PortfolioControllerState): Promise<void> {
    const target = portfolioControllerStatePath()
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  }
}

const controllerStore = new PortfolioControllerStore()

/**
 * The exact-Session-id membership of the one Portfolio Controller. Membership
 * is durable (the record in plugin data), not a live-orchestrator style scope:
 * the controller keeps its role across Session resume and Host restart.
 */
export class PortfolioControllerScopes {
  private current: string | undefined

  /** Set the one controller Session id; undefined clears membership. */
  set(sessionId: string | undefined): void {
    this.current = sessionId
  }

  /** The current controller Session id, when one is recorded. */
  sessionId(): string | undefined {
    return this.current
  }

  /** Whether the exact Session id is the recorded Portfolio Controller. */
  has(sessionId: string): boolean {
    return this.current !== undefined && this.current === sessionId
  }

  /** Drop membership (used only when controller creation fails). */
  clear(): void {
    this.current = undefined
  }
}

/** Process-wide controller membership read by the Worker policy guards. */
export const portfolioControllerScopes = new PortfolioControllerScopes()

/**
 * Load the durable controller identity into the in-memory membership.
 * @returns the recorded controller Session id, when any.
 */
export async function refreshPortfolioControllerScopes(): Promise<string | undefined> {
  const state = await controllerStore.read()
  const sessionId = state.controller?.sessionId
  portfolioControllerScopes.set(sessionId)
  return sessionId
}

/** Whether one Session id is the durable Portfolio Controller Session. */
export async function isPortfolioControllerSession(sessionId: string): Promise<boolean> {
  if (portfolioControllerScopes.has(sessionId)) return true
  if (typeof sessionId !== 'string' || sessionId === '') return false
  try {
    const state = await controllerStore.read()
    if (state.controller?.sessionId === sessionId) {
      portfolioControllerScopes.set(sessionId)
      return true
    }
  } catch {
    // An unreadable controller record cannot authorize anything.
  }
  return false
}

/**
 * Make Workspace operations accept the Portfolio Controller with an explicit
 * Workspace root. The controller is never bound to a Workspace: omitting the
 * root is refused, and the root is looked up in the plugin's own Workspace
 * records rather than resolved from the Session's working directory.
 * @param workspace - the controller-aware Workspace operations beneath this layer.
 * @returns Workspace operations with the controller-scope delegation layer.
 */
export function withPortfolioControllerWorkspaceBinding(
  workspace: WorkspaceOperations,
): WorkspaceOperations {
  return {
    ...workspace,
    async requireBoundMain(input): Promise<Awaited<ReturnType<WorkspaceOperations['requireBoundMain']>>> {
      const agentId = String(input.agent.id)
      if (!portfolioControllerScopes.has(agentId)) return workspace.requireBoundMain(input)
      const requested = typeof input.workspace === 'string' ? input.workspace.trim() : ''
      if (requested === '') {
        throw new WorkspaceOperationError(
          'not-main-session',
          'not-main-session: The Portfolio Controller is not bound to any Workspace. '
            + 'Name the explicit Workspace root (the "workspace" field); it never resolves a Workspace from its working directory.',
        )
      }
      let root
      try {
        root = await realpath(requested)
      } catch (error) {
        throw new WorkspaceOperationError(
          'workspace-not-found',
          `workspace-not-found: Workspace directory does not exist: ${requested}`,
          { error: error instanceof Error ? error.message : String(error) },
        )
      }
      const listing = await workspace.list()
      const record = listing.workspaces.find(candidate => candidate.root === root)
      if (record === undefined) {
        throw new WorkspaceOperationError(
          'workspace-not-found',
          `workspace-not-found: ${root} is not a Superagent Workspace known to this plugin.`,
        )
      }
      return { workspace: record }
    },
  }
}

/** One Workspace row the controller can see. */
export interface PortfolioControllerWorkspaceRow {
  root: string
  title: string
  mainSessionId?: string
  registered: boolean
}

/** One person-stage ticket row the controller aggregates across Workspaces. */
export interface PortfolioControllerNeedYouRow {
  workspace: string
  feature: string
  id: string
  title: string
  execution: string
  waitsFor?: string
}

/** One run-status row the controller reads across Workspaces. */
export interface PortfolioControllerRunRow {
  workspace: string
  feature: string
  status: string
  stopReason?: string
  stopTaskId?: string
  stopMessage?: string
  ready: string[]
  running: string[]
  review: string[]
  unfinished: string[]
  message: string
}

/** Result of ensuring the one persistent Portfolio Controller Session. */
export interface PortfolioControllerSessionResult {
  sessionId: string
  name: string
  created: boolean
  prompted: boolean
  workspaceBound: false
  message: string
}

/** Result of the controller's cross-Workspace `workspaces` read. */
export interface PortfolioControllerWorkspacesResult {
  workspaces: PortfolioControllerWorkspaceRow[]
  message: string
}

/** Result of the controller's cross-Workspace `need_you` read. */
export interface PortfolioControllerNeedYouResult {
  tasks: PortfolioControllerNeedYouRow[]
  warnings: string[]
  message: string
}

/** Result of the controller's cross-Workspace `status` read. */
export interface PortfolioControllerStatusResult {
  runs: PortfolioControllerRunRow[]
  warnings: string[]
  message: string
}

/** Operations the controller Session and the panel entry share. */
export interface PortfolioControllerOperations {
  /** Ensure and return the one persistent controller Session; panel entry uses it too. */
  ensure(input: { agent: Agent; signal?: AbortSignal }): Promise<PortfolioControllerSessionResult>
  /** List Workspaces the controller may read or schedule. */
  workspaces(input: { agent: Agent; signal?: AbortSignal }): Promise<PortfolioControllerWorkspacesResult>
  /** Aggregate person-stage tickets across Workspaces (read-only). */
  needYou(input: {
    agent: Agent
    workspace?: string
    signal?: AbortSignal
  }): Promise<PortfolioControllerNeedYouResult>
  /** Read run status across Workspaces (read-only). */
  status(input: {
    agent: Agent
    workspace?: string
    feature?: string
    signal?: AbortSignal
  }): Promise<PortfolioControllerStatusResult>
  /** Schedule one (workspace, feature) through the run delegate operation. */
  delegate(input: {
    agent: Agent
    workspace: string
    feature: string
    plan: WorkspaceRunTaskPlan[]
    signal?: AbortSignal
  }): Promise<WorkspaceRunDelegateResult>
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function signalOption(signal: AbortSignal | undefined): { signal?: AbortSignal } {
  return signal === undefined ? {} : { signal }
}

function assertController(agent: Agent): void {
  if (!portfolioControllerScopes.has(String(agent.id))) {
    throw new WorkspaceOperationError(
      'not-main-session',
      'not-main-session: Only the Portfolio Controller Session may read or schedule across Workspaces through superagent_portfolio.',
    )
  }
}

function isNotFound(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
}

async function listFeatureDirectories(root: string): Promise<string[]> {
  let entries
  try {
    entries = await readdir(join(root, '.scratch'), { withFileTypes: true })
  } catch (error) {
    if (isNotFound(error)) return []
    throw error
  }
  const features: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    try {
      const info = await stat(join(root, '.scratch', entry.name, 'issues'))
      if (info.isDirectory()) features.push(entry.name)
    } catch (error) {
      if (!isNotFound(error)) throw error
    }
  }
  return features.sort((left, right) => left.localeCompare(right))
}

function workspaceRow(workspace: WorkspaceSummary): PortfolioControllerWorkspaceRow {
  return {
    root: workspace.root,
    title: workspace.title,
    ...(workspace.mainSessionId === undefined ? {} : { mainSessionId: workspace.mainSessionId }),
    registered: workspace.registered,
  }
}

/**
 * Create the Portfolio Controller Host operations.
 * @param ctx - real Host context with the Session controller service.
 * @param deps - shared Workspace, Task and run operations.
 * @returns the controller operations shared by the panel entry and the tool.
 */
export function createPortfolioControllerOperations(
  ctx: Context,
  deps: {
    workspace: WorkspaceOperations
    tasks: TaskOperations
    runs: WorkspaceRunOperations
    store?: PortfolioControllerStore
  },
): PortfolioControllerOperations {
  const { workspace, tasks, runs } = deps
  const store = deps.store ?? controllerStore
  let priming: Promise<boolean> | undefined

  async function controllerPayload(record: PortfolioControllerRecord): Promise<PortfolioControllerSessionResult> {
    return {
      sessionId: record.sessionId,
      name: record.name,
      created: false,
      prompted: record.promptedAt !== undefined,
      workspaceBound: false,
      message: `Portfolio Controller Session ${record.sessionId} (${record.name}) is the one persistent controller. `
        + 'It is not bound to a Workspace; every call names the Workspace root explicitly.',
    }
  }

  /**
   * Send the initial controller briefing once. Concurrent ensure calls share
   * one in-flight prompt; a failed prompt is retried by the next ensure.
   */
  async function prime(record: PortfolioControllerRecord, signal: AbortSignal | undefined): Promise<boolean> {
    if (record.promptedAt !== undefined) return false
    if (priming !== undefined) {
      try {
        await priming
      } catch {
        // The next ensure may retry.
      }
      return false
    }
    const attempt = (async () => {
      await ctx.sessionController.prompt({
        requestId: brandString<SessionPromptRequest['requestId']>(randomUUID()),
        sessionId: brandString<SessionPromptRequest['sessionId']>(record.sessionId),
        mode: 'queue',
        content: [{ type: 'text', text: portfolioControllerPrompt() }],
      }, signal ?? new AbortController().signal)
      const at = new Date().toISOString()
      await store.run(async (state) => {
        if (state.controller?.sessionId !== record.sessionId) return
        state.controller.promptedAt = at
        state.controller.updatedAt = at
      })
      return true
    })()
    priming = attempt
    try {
      return await attempt
    } finally {
      if (priming === attempt) priming = undefined
    }
  }

  async function targets(requested: string | undefined): Promise<WorkspaceSummary[]> {
    const listing = await workspace.list()
    if (requested === undefined || requested.trim() === '') return listing.workspaces
    const raw = requested.trim()
    let canonical: string = raw
    try {
      canonical = await realpath(raw)
    } catch {
      // Fall through to the exact stored-root comparison below.
    }
    const record = listing.workspaces.find(candidate => candidate.root === raw || candidate.root === canonical)
    if (record === undefined) {
      throw new WorkspaceOperationError(
        'workspace-not-found',
        `workspace-not-found: ${raw} is not a Superagent Workspace known to this plugin.`,
      )
    }
    return [record]
  }

  return {
    async ensure(input) {
      input.signal?.throwIfAborted()
      const existing = await store.read()
      if (existing.controller !== undefined) {
        portfolioControllerScopes.set(existing.controller.sessionId)
        const prompted = existing.controller.promptedAt === undefined
          ? await prime(existing.controller, input.signal).catch((error) => {
            ctx.logger.warn('superagent: priming the Portfolio Controller failed: %o', error)
            return false
          })
          : false
        return { ...await controllerPayload(existing.controller), prompted }
      }
      const outcome = await store.run(async (state) => {
        if (state.controller !== undefined) {
          portfolioControllerScopes.set(state.controller.sessionId)
          return { record: state.controller, created: false as const }
        }
        const sessionId = String(SessionId(randomUUID()))
        const now = new Date().toISOString()
        // Reserve the exact Session id before creating the Agent so the
        // agent/created policy handler recognizes it immediately.
        portfolioControllerScopes.set(sessionId)
        await mkdir(portfolioControllerWorkingDirectory(), { recursive: true })
        let created
        try {
          created = await ctx.sessionController.create({
            sessionId: SessionId(sessionId),
            cwd: portfolioControllerWorkingDirectory(),
          })
        } catch (error) {
          portfolioControllerScopes.clear()
          throw error
        }
        const actualId = String(created.sessionId)
        const record: PortfolioControllerRecord = {
          sessionId: actualId,
          name: PORTFOLIO_CONTROLLER_SESSION_NAME,
          createdAt: now,
          updatedAt: now,
        }
        state.controller = record
        portfolioControllerScopes.set(actualId)
        return { record, created: true as const }
      })
      let prompted = false
      try {
        prompted = await prime(outcome.record, input.signal)
      } catch (error) {
        ctx.logger.warn('superagent: priming the Portfolio Controller failed: %o', error)
      }
      const payload = await controllerPayload(outcome.record)
      return {
        ...payload,
        created: outcome.created,
        prompted,
        message: outcome.created
          ? `Created the one persistent Portfolio Controller Session ${outcome.record.sessionId} (${outcome.record.name}); it is not bound to a Workspace.`
          : payload.message,
      }
    },

    async workspaces(input) {
      assertController(input.agent)
      input.signal?.throwIfAborted()
      const listing = await workspace.list()
      return {
        workspaces: listing.workspaces.map(workspaceRow),
        message: listing.workspaces.length === 0
          ? 'No Superagent Workspace is known to this plugin.'
          : `${listing.workspaces.length} Workspace(s): ${listing.workspaces.map(row => row.title).join(', ')}.`,
      }
    },

    async needYou(input) {
      assertController(input.agent)
      input.signal?.throwIfAborted()
      const listing = await targets(input.workspace)
      const rows: PortfolioControllerNeedYouRow[] = []
      const warnings: string[] = []
      for (const target of listing) {
        try {
          const result = await tasks.needYou({
            agent: input.agent,
            workspace: target.root,
            ...signalOption(input.signal),
          })
          for (const task of result.tasks) {
            rows.push({
              workspace: target.root,
              feature: task.feature,
              id: task.id,
              title: task.title,
              execution: task.execution,
              ...(task.waitsFor === undefined ? {} : { waitsFor: task.waitsFor }),
            })
          }
        } catch (error) {
          warnings.push(`${target.root}: ${errorText(error)}`)
        }
      }
      return {
        tasks: rows,
        warnings,
        message: rows.length === 0
          ? `No person-stage ticket across ${listing.length} Workspace(s).`
          : `${rows.length} person-stage ticket(s) across ${listing.length} Workspace(s): `
            + rows.map(row => `${row.workspace} ${row.id}`).join(', ') + '.',
      }
    },

    async status(input) {
      assertController(input.agent)
      input.signal?.throwIfAborted()
      const listing = await targets(input.workspace)
      const rows: PortfolioControllerRunRow[] = []
      const warnings: string[] = []
      for (const target of listing) {
        let features: string[]
        if (input.feature !== undefined && input.feature.trim() !== '') {
          features = [normalizeTaskFeature(input.feature)]
        } else {
          try {
            features = await listFeatureDirectories(target.root)
          } catch (error) {
            warnings.push(`${target.root}: ${errorText(error)}`)
            continue
          }
        }
        for (const feature of features) {
          try {
            const result = await runs.status({
              agent: input.agent,
              workspace: target.root,
              feature,
              ...signalOption(input.signal),
            })
            rows.push({
              workspace: result.workspace,
              feature: result.feature,
              status: result.run?.status ?? 'idle',
              ...(result.run?.stopReason === undefined ? {} : { stopReason: result.run.stopReason }),
              ...(result.run?.stopTaskId === undefined ? {} : { stopTaskId: result.run.stopTaskId }),
              ...(result.run?.stopMessage === undefined ? {} : { stopMessage: result.run.stopMessage }),
              ready: result.ready,
              running: result.running,
              review: result.review,
              unfinished: result.unfinished,
              message: result.message,
            })
          } catch (error) {
            warnings.push(`${target.root} ${feature}: ${errorText(error)}`)
          }
        }
      }
      return {
        runs: rows,
        warnings,
        message: rows.length === 0
          ? `No run status across ${listing.length} Workspace(s).`
          : rows.map(row => `${row.workspace} ${row.feature}: ${row.status}`
            + `${row.stopReason === undefined ? '' : ` (${row.stopReason})`}`).join('; '),
      }
    },

    async delegate(input) {
      assertController(input.agent)
      input.signal?.throwIfAborted()
      const requestedRoot = typeof input.workspace === 'string' ? input.workspace.trim() : ''
      if (requestedRoot === '') {
        throw new WorkspaceOperationError(
          'invalid-request',
          'The Portfolio Controller must name an explicit Workspace root for delegate; it has no cwd binding.',
        )
      }
      const bound = await workspace.requireBoundMain({
        agent: input.agent,
        workspace: requestedRoot,
        ...signalOption(input.signal),
      })
      const root = bound.workspace.root
      const feature = normalizeTaskFeature(input.feature ?? '')
      try {
        const spec = await stat(join(root, '.scratch', feature, 'spec.md'))
        if (!spec.isFile()) throw new Error('not a file')
      } catch (error) {
        if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
          throw new WorkspaceOperationError(
            'invalid-request',
            `Feature ${JSON.stringify(feature)} cannot be scheduled: no spec at .scratch/${feature}/spec.md. `
              + 'The Portfolio Controller only schedules a feature that already has a spec.',
          )
        }
        throw error
      }
      const readiness = await tasks.readiness({
        agent: input.agent,
        feature,
        workspace: root,
        ...signalOption(input.signal),
      })
      if (readiness.ready.length === 0) {
        throw new WorkspaceOperationError(
          'invalid-request',
          `Feature ${JSON.stringify(feature)} has no ready Task to schedule; the controller delegates only when the feature has a ready ticket.`,
          { ready: readiness.ready, ineligible: readiness.ineligible },
        )
      }
      return await runs.delegate({
        agent: input.agent,
        workspace: root,
        feature,
        plan: input.plan,
        ...signalOption(input.signal),
      })
    },
  }
}
