/**
 * The Portfolio Controller: one persistent, Workspace-unbound Session that
 * only schedules across Workspaces.
 *
 * The controller is a normal (never subagent-origin) Session whose one durable
 * identity lives in plugin data (`portfolio-controller.json`). It is never a
 * Workspace Domain Lead and never resolves a Workspace from its working
 * directory: every cross-Workspace read or delegate names the Workspace root
 * explicitly. It may read need_you / run status across Workspaces and delegate
 * any (workspace, feature) to a fresh Run Orchestrator under its own grant,
 * whose `workspace` is that root and whose `authorizedBy` is the controller.
 *
 * It never defines: it cannot create tickets, change acceptance criteria, write
 * Context authority or change a permission boundary. That boundary is enforced
 * by its exact-Session-id role whitelist in worker-policy (the read-only tools,
 * `superagent_portfolio` and the `feishu_send_to_chat` notification transport)
 * plus the action whitelist below.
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
import { featureRunIntent, normalizeTaskFeature } from './task-operations.js'
import type { FeatureRunTrigger } from './task-operations.js'
import { needYouOwner, needYouRowHint } from './task-stage.js'
import type { NeedYouOwner, NeedYouRowKind } from './task-stage.js'
import { hostLanguage } from './host-language.js'
import { FEISHU_SEND_TOOL_NAME } from './notification-transport.js'
import { classifyFeatureSchedulability, renderSchedulabilityLine } from './feature-schedulability.js'
import { schedulabilityTickets } from './feature-schedulability-read.js'
import type { FeatureSchedulability } from './feature-schedulability.js'
import type { HostLanguage } from './host-language.js'
import { isFeatureArchiveDirectoryName, isFeatureArchived } from './feature-archive.js'
import { WorkspaceOperationError } from './workspace-operations.js'
import { uniqueBoundWorkspace } from './domain-lead-binding.js'
import type { WorkspaceOperations, WorkspaceSummary } from './workspace-operations.js'
import { WORKSPACE_DISPATCH_SKILL_NAME } from './skills.js'
import { readOrchestratorFailures } from './orchestrator.js'
import { FinalReviewStore, finalReviewStateKey } from './final-review.js'
import type { FinalReviewRecord } from './final-review.js'
import { WorkspaceRunError } from './workspace-run/contracts.js'
import { resolvePlanEntries } from './workspace-run/plan.js'
import { workspaceRunStateKey } from './workspace-run.js'
import type { WorkspaceRunRecord, WorkspaceRunStore } from './workspace-run.js'
import {
  BatchAuthorizationError,
  BatchStore,
  createBatchRecord,
  endFinishedBatches,
  findBatchItem,
  revokeUnstartedBatchItems,
  sweepExpiredBatchItems,
} from './batch-authorization.js'
import type {
  BatchAuthorizationState,
  BatchItemRecord,
  BatchItemStatus,
  BatchRecord,
} from './batch-authorization.js'
import {
  RepairRequestStore,
  openMajorRepairRequests,
  repairRequestStatePath,
  requestRepair as recordRepairRequest,
} from './repair-requests.js'
import type { RepairRequest, RepairRequestHumanTextInput } from './repair-requests.js'
import { notifyFeatureChanged } from './notification-observer.js'
import {
  PORTFOLIO_RUN_AUTHORITY_OPEN_DECISIONS,
  PortfolioRunAuthorityStore,
  describePortfolioRunAuthorityScope,
  resolvePortfolioRunAuthorization,
  runAuthorityCovers,
} from './portfolio-run-authority.js'
import type { PortfolioRunAuthorityRecord } from './portfolio-run-authority.js'
import type {
  WorkspaceRunDelegateResult,
  WorkspaceRunOperations,
  WorkspaceRunTaskPlan,
} from './workspace-run-operations.js'
import type { PortfolioAutoScheduleState } from './portfolio-auto-schedule.js'
import { wakeupStateVersion } from './wakeup-state-version.js'
import {
  SESSION_NOTIFICATION_SOURCE_KIND,
  SessionNotificationQueue,
  createAgentSessionNotificationDeliverer,
} from './session-notifications.js'
import type { SessionNotificationInput } from './session-notifications.js'
import { createFeatureStateOperations } from './feature-state.js'
import type { FeatureStage, FeatureStateOperations } from './feature-state.js'

/** Model-facing tool reserved for the one Portfolio Controller Session. */
export const PORTFOLIO_CONTROLLER_TOOL_NAME = 'superagent_portfolio'

/** The one line the controller uses to name its own role. */
export const PORTFOLIO_CONTROLLER_PROMPT_MARKER = 'Superagent Portfolio Controller'

/** Deterministic Session name of the one Portfolio Controller. */
export const PORTFOLIO_CONTROLLER_SESSION_NAME = 'portfolio-controller'

/**
 * DSH agent preset the Portfolio Controller runs under when it is created.
 * Keep equal to `config.id` of `preset-superagent-portfolio-controller` in
 * `cordis.patch.yml`: its native root `allow` list is the exact
 * {@link PORTFOLIO_CONTROLLER_TOOL_ALLOWLIST}, so the model request of a newly
 * minted controller Session never carries `cua_run_code` or any other tool
 * outside the whitelist. A controller Session persisted before this preset
 * existed keeps the preset it recorded (`standard`); DSH locks a started
 * Session's preset and this plugin never rewrites that record or session log.
 */
export const PORTFOLIO_CONTROLLER_AGENT_PRESET = 'superagent-portfolio-controller'

/**
 * Fixed DSH Workspace title of the Portfolio Controller group.
 * It is never localized.
 */
export const PORTFOLIO_CONTROLLER_WORKSPACE_TITLE = 'SuperAgent Portfolio Control'

/** Read-only tools the controller may call in addition to its own tool. */
export const PORTFOLIO_CONTROLLER_READ_ONLY_TOOLS = ['read', 'glob', 'grep', 'ask_user_question'] as const

/**
 * Every tool name a Portfolio Controller Session may call. The notification
 * transport's `feishu_send_to_chat` is the one non-read-only addition: the
 * Host executes it as the controller Session, so the guard admits it while
 * the tool itself still delivers only to the conversation bound to that
 * Session.
 */
export const PORTFOLIO_CONTROLLER_TOOL_ALLOWLIST = [
  ...PORTFOLIO_CONTROLLER_READ_ONLY_TOOLS,
  PORTFOLIO_CONTROLLER_TOOL_NAME,
  FEISHU_SEND_TOOL_NAME,
] as const

/** `superagent_portfolio` actions that only schedule or read. */
export const PORTFOLIO_CONTROLLER_ACTIONS = [
  'workspaces',
  'dispatch_options',
  'need_you',
  'status',
  'authority_status',
  'requestRepair',
  'delegate',
  'batch_authorize',
  'batch_status',
  'batch_open',
  'batch_revoke',
  'batch_advance',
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
    'You may use only the read-only tools (read, glob, grep, ask_user_question), `superagent_portfolio` and `feishu_send_to_chat` (the notification transport, which sends only to this controller Session\'s bound conversation):',
    '- action "workspaces": list the Superagent Workspaces and their roots.',
    '- action "dispatch_options": read-only choices for the human `/workspace-dispatch` command: every known requirement as {workspace, workspaceTitle, feature, ready} for the multi-select ask_user_question card, or (with shortIds) resolve {workspaceTitle}.{feature} short ids into full Workspace roots — ambiguous ids return every candidate with its full path, unresolved ids are reported, and nothing is authorized.',
    '- action "need_you": read the person-stage tickets across Workspaces; optional "workspace" root filter.',
    '- action "status": read run status across Workspaces; optional "workspace" and "feature" filters.',
    '- action "authority_status": read the durable human-granted run authority: whether it is active or revoked, its scope (all features of every Workspace, or selected (workspace, feature) pairs), who granted it and when. It never expires; only a human revoke ends it. You cannot grant, widen or revoke it.',
    '- action "requestRepair": leave one structured repair request for a Workspace Domain Lead instead of only reporting to the human. Name workspace, feature, task, kind (ticket / spec / docs / conflict / config / authorization / refactor / branch), risk (routine or major), phenomenon, evidence and suggestion. The same (workspace, feature, task, kind) refreshes the existing open request instead of adding a row. A routine request only records open. A major request also produces a need_you row marked as needing approval and never enters any execution queue until a human approves it. For a major request also write the human-facing text with humanTitle, humanDecide, humanWhyNow, humanRecommendation and humanHowToReply: one plain-language title plus the four lines (what you need to decide / why this needs you now / my recommendation / how you can reply), never a directory, ticket id, Worker, UUID, raw error or tool name. That written text is the whole body of the one human notification an open major request produces; without it the request still records but nobody is notified, and a routine request never notifies. Settling or closing the request stops the notification. You may create open only; you may not approve or settle it, and a card click is only a conversation reply for you to act on.',
    '- action "batch_authorize": after the human explicitly invokes `/workspace-dispatch` in this Session, authorize the (workspace, feature) pairs they chose (items) or all ready features across the known Workspaces (allReady: true). The Host writes batches.json: each item has its own pending state, submission time and 24 hour deadline, and one human command authorizes one batch.',
    '- action "batch_open": open the pending items of an authorized batch by batchId, with a Task Packet plan per item. The Host issues each item its own run grant (authorizedBy = this Session, workspace = that item root) and spawns a Run Orchestrator bound to it. Never name an item outside the batch.',
    '- action "batch_status": read all batches, or one with batchId; sweeps unstarted items past their 24 hour deadline to expired and folds each started item terminal run result.',
    '- action "batch_advance": call after an orchestration report says a feature passed its overall review. It records that pass once (a duplicate report is a no-op), returns the newly passed items to report to the human, and names the next pending ready item of that batch — or that the batch ended. Then open the next item with batch_open and its Task Packet plan so the batch continues; if none remains, tell the human the batch ended.',
    '- action "batch_revoke": after the human explicitly invokes `/workspace-dispatch revoke` in this Session, revoke still-pending items of batchId. Started runs continue untouched.',
    '- action "delegate": schedule one (workspace, feature) by naming the explicit Workspace root, the feature and its Task Packet plan. Your run authority to start it is the union of the durable run authority scope and the authorized batch items: a pair inside the active run authority is schedulable on its own (batchId optional), a pair an authorized batch names is schedulable through that batch, and a pair outside both is refused. The Host issues your own run grant (authorizedBy = this Session, workspace = that root) and spawns a Run Orchestrator bound to it.',
    '',
    'Always pass the Workspace root explicitly. Never rely on or report a working directory.',
    'A batch exists only after a human `/workspace-dispatch` invocation in this Session. The run authority is granted and revoked only by a human; you can read it with authority_status but never create, widen or revoke it. Before opening or delegating, read-only verify that the feature has a spec and needs a run: a ready pending ticket, a reviewed ticket awaiting integration, or a verification-failed blocked ticket. The last two need no new Task Packet input, so their plan is empty.',
    'Use the acceptance already recorded in the feature spec and tickets; never invent or widen it.',
    '',
    'While the run authority is active the Host schedules automatically: whenever this Session is idle it sweeps the authorized scope for features with a spec that need a run (a ready Task, a reviewed Task awaiting integration, or a verification-failed blocked Task) and have no active run, and wakes this Session with the "SUPERAGENT_AUTO_SCHEDULE" message naming exactly those pairs and why each one needs a run. Start each named pair with delegate and its Task Packet plan, without waiting for a per-run human command. A named pair may have an empty ready list: its Task is in review waiting for integration or blocked by a failed verification waiting for a verification-only re-run. For such a pair planRequired is empty, so delegate it with an empty plan; do not reset the ticket to pending, do not expect a Worker re-dispatch, and do not expect a second merge. Before calling delegate for a named pair, re-read its CURRENT readiness with superagent_portfolio action "status": the row carries ready plus planRequired (every pending Task that needs a Task Packet input) and runTriggers (why the feature still needs a run). The ready list in the wake message is a snapshot and may be stale — a Task can turn pending after that scan — so build the plan for every Task in planRequired, not only the Tasks the wake named as ready. delegate re-reads that frontier and refuses a plan that misses a pending Task with plan-stale before issuing any grant; on that refusal re-read status and call delegate again with Task Packet inputs for the missing Tasks. Never invent missing acceptance, permissions, repositories or write boundaries. Never add a pair the message did not name, never bypass or raise worker.globalMaxConcurrent, the per-run worker.maxConcurrent, the feature-level lease or the serial integration queue, and never retry a Host refusal. Revoking the authority only stops new starts; runs already in flight keep running to completion.',
    '',
    'You cannot create or edit tickets, change acceptance criteria, goals, non-goals or permissions, write Context authority or Context records, or change any permission boundary. Those belong to each Workspace Domain Lead, and over-privileged calls are refused by the Host.',
    'Only schedule what the human has asked for.',
    '',
    'Run Orchestrators report through their final answer; the Host parses the report and delivers it to you as a Host message that wakes this Session. The first line of the message is "SUPERAGENT_REPORT <state>":',
    '- "completed": the feature finished and its overall review verdict is pass. Confirm with batch_status / batch_advance, report the pass to the human, then continue the batch with the next pending ready item (batch_open with its Task Packet plan). If no next item remains, report that the batch ended and stop.',
    '- "need-human": a feature waits for a person. Keep every other item running — do not stop, revoke or wait for them. Read the ticket with need_you (aggregated across Workspaces; pass workspace to narrow) and surface that need_you item to the human, naming the Workspace, feature, ticket and what it waits for.',
    '- "waiting": a self-healing wait, such as no-progressable-work while a Task waits for another Task, feature or Worker slot. Record the report only: do not notify the human, do not read need_you for it, do not call batch_advance and do not urge anyone. The condition will heal and the next run or wake continues.',
    '- "failed": a run stopped or failed. Report the failure and its stop reason to the human; the other items keep running.',
    '',
    'Repeated reports and repeated advances are idempotent: call batch_status (or batch_advance) before acting, never report the same pass twice, and never open an item that is not pending. batch_open skips non-pending items and the Host refuses an item outside the batch.',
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
        + '(superagent_portfolio, read-only tools and the feishu_send_to_chat notification transport). '
        + 'The Portfolio Controller schedules only: creating tickets, '
        + 'changing acceptance criteria, writing Context authority and changing permission boundaries belong to '
        + 'each Workspace Domain Lead.',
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
        + '"workspaces", "dispatch_options", "need_you", "status", "authority_status", "requestRepair", "delegate", '
        + '"batch_authorize", "batch_status", "batch_open", "batch_revoke" and "batch_advance"; action '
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
  /**
   * DSH Workspace id of the Portfolio Controller's sidebar group, once the
   * controller has been ensured. Absent until the group is created or adopted.
   */
  dshWorkspaceId?: string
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

/** One DSH Workspace projection as the controller grouping needs it. */
export interface PortfolioControllerDshWorkspace {
  readonly workspaceId: string
  readonly path: string
  readonly title: string
  readonly sessionIds: readonly string[]
}

/** DSH workspace controller operations used to group the controller Session. */
export interface PortfolioControllerDshWorkspaceController {
  create(request: { path: string }): Promise<{
    workspace: PortfolioControllerDshWorkspace
    created: boolean
  }>
  rename(request: { workspaceId: string; title: string }): Promise<unknown>
  insertBefore(request: { workspaceId: string; beforeWorkspaceId?: string }): Promise<unknown>
}

/** One DSH workspace registry entity the controller grouping attaches to. */
export interface PortfolioControllerDshWorkspaceEntity {
  readonly id: string
  readonly path: string
  readonly title: string
  readonly sessionIds: readonly string[]
  attachSession(sessionId: string): Promise<void>
}

/** DSH workspace registry reads used by the controller grouping. */
export interface PortfolioControllerDshWorkspaceRegistry {
  list(): readonly PortfolioControllerDshWorkspaceEntity[]
}

/** The DSH workspace services needed to group the controller Session. */
export interface PortfolioControllerDshWorkspaceServices {
  controller: PortfolioControllerDshWorkspaceController
  registry: PortfolioControllerDshWorkspaceRegistry
}

/**
 * Read the optional DSH workspace services. Both are optional for the
 * controller: an installation without them still ensures its Session.
 * @param ctx - Host context.
 * @returns the services, or undefined when either is unavailable.
 */
export function portfolioControllerDshWorkspaceServices(
  ctx: Context,
): PortfolioControllerDshWorkspaceServices | undefined {
  const controller = ctx.get('workspaceController') as unknown as PortfolioControllerDshWorkspaceController | undefined
  const registry = ctx.get('workspaceRegistry') as unknown as PortfolioControllerDshWorkspaceRegistry | undefined
  if (controller === undefined || registry === undefined) return undefined
  return { controller, registry }
}

/**
 * Ensure the Portfolio Controller's DSH Workspace group exists and holds its
 * Session.
 *
 * The first creation/repair (no recorded group, or the recorded one was
 * deleted) creates or reuses the workspace at the controller cwd, titles only
 * a newly created workspace, attaches the Session and moves the workspace to
 * the top. A live recorded group is only repaired for a missing Session
 * attachment: it is never retitled or reordered again, so a user rename or
 * drag sticks. An existing workspace at the cwd that this plugin did not
 * create is reused without renaming it.
 *
 * @param input - controller Session, its cwd, the recorded group id, and DSH services.
 * @returns the DSH workspace id that should be recorded for this controller.
 */
export async function syncPortfolioControllerDshWorkspace(input: {
  sessionId: string
  cwd: string
  recordedWorkspaceId?: string
  controller: PortfolioControllerDshWorkspaceController
  registry: PortfolioControllerDshWorkspaceRegistry
}): Promise<string> {
  const { sessionId, controller, registry } = input
  const workspaces = registry.list()
  const recorded = input.recordedWorkspaceId === undefined
    ? undefined
    : workspaces.find(workspace => String(workspace.id) === input.recordedWorkspaceId)
  if (recorded !== undefined) {
    // The group is still there. Respect later user changes: only repair a
    // missing Session attachment, never retitle or reorder.
    if (!recorded.sessionIds.includes(sessionId)) await recorded.attachSession(sessionId)
    return String(recorded.id)
  }

  // First creation, or the recorded group was deleted: create/reuse the
  // workspace at the controller cwd. `created` is false when someone else
  // already made a workspace there; that title belongs to the user.
  const canonical = await realpath(input.cwd)
  const ensured = await controller.create({ path: canonical })
  const workspaceId = String(ensured.workspace.workspaceId)
  if (ensured.created) {
    await controller.rename({ workspaceId, title: PORTFOLIO_CONTROLLER_WORKSPACE_TITLE })
  }
  const current = registry.list()
  const workspace = current.find(candidate => String(candidate.id) === workspaceId)
  if (workspace === undefined) {
    throw new Error(`the DSH Workspace ${workspaceId} holding the Portfolio Controller is not in the registry`)
  }
  if (!workspace.sessionIds.includes(sessionId)) await workspace.attachSession(sessionId)
  const first = current[0]
  if (first !== undefined && String(first.id) !== workspaceId) {
    await controller.insertBefore({ workspaceId, beforeWorkspaceId: String(first.id) })
  }
  return workspaceId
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

/** Process-wide store for the human-authorized batch records. */
const batchStore = new BatchStore()

/** Process-wide store for the one human-granted controller run authority. */
const runAuthorityStore = new PortfolioRunAuthorityStore()

/** Process-wide store for the durable repair-request ledger. */
const repairRequestStore = new RepairRequestStore()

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
  planningSessionId?: string
  registered: boolean
}

/** One person-stage ticket or open major repair request the controller surfaces. */
export interface PortfolioControllerNeedYouRow {
  workspace: string
  feature: string
  id: string
  title: string
  execution: string
  waitsFor?: string
  /** 'repair-request' only for a derived major-request approval row. */
  source?: 'repair-request'
  /** Repair-request kind, when this row is a repair request. */
  kind?: string
  /** Repair-request risk, when this row is a repair request. */
  risk?: string
  /** True when the row cannot proceed before a human approves it. */
  approvalRequired?: boolean
  /** Whether the row is a real ticket or derived (run / repair-request) state. */
  rowKind: NeedYouRowKind
  /** One-sentence Host guidance, generated in the Host language. */
  hint: string
  /** Who should act on the row, derived from its kind by the one owner map. */
  owner: NeedYouOwner
}

/** The fields the plan-frontier check reads from a Task view or run-status summary. */
export interface PlanFrontierTask {
  id: string
  execution: string
  eligibility: string
}

/** A pending Task id of the current readiness frontier that needs a Task Packet input. */
export function requiredPlanTaskIds(
  tasks: readonly PlanFrontierTask[],
): string[] {
  return tasks
    .filter(task => task.execution === 'pending' && task.eligibility !== 'ineligible')
    .map(task => task.id)
}

/**
 * Pending Tasks the delegated plan has no Task Packet input for.
 *
 * Uses the exact predicate of the run-start `plan-required` gate: a Task needs
 * a plan entry while its execution is `pending` and eligibility is not
 * `ineligible` (this includes Tasks still `waiting` on a blocker — they may
 * become ready during the run). The delegate path re-reads the current
 * frontier and refuses a stale plan with `plan-stale` before any grant is
 * issued, so a ticket that turned pending after the controller's readiness
 * snapshot cannot reach the start gate unplanned.
 * @param tasks - the current readiness Task views.
 * @param planEntries - the resolved plan, keyed by canonical Task id.
 * @returns the missing Task ids, in readiness order.
 */
export function missingPlanTaskIds(
  tasks: readonly PlanFrontierTask[],
  planEntries: ReadonlyMap<string, unknown>,
): string[] {
  return requiredPlanTaskIds(tasks).filter(id => !planEntries.has(id))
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
  /**
   * Why this feature needs a run now (`ready` / `awaiting-integration` /
   * `verification-retry`), from the shared run-entry predicate. Re-read it
   * through `status` before `delegate`; a feature can need a run with an
   * empty `ready` list when a Task is awaiting integration or a
   * verification retry.
   */
  runTriggers: string[]
  /**
   * The one shared schedulability verdict of this feature, from the same check
   * the panel renders: whether a run may start now and, when not, the single
   * reason plus the next step.
   */
  schedulability: FeatureSchedulability
  /**
   * The current `requiredPlanTaskIds` frontier: every pending Task that needs a
   * Task Packet input in a delegate plan. Re-read through `status` before
   * calling `delegate`; the wake message's ready list is only a snapshot.
   */
  planRequired: string[]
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

/** Result of leaving one structured repair request. */
export interface PortfolioControllerRequestRepairResult {
  /** The created or refreshed durable request. */
  request: RepairRequest
  /** True when a new row was added; false when the open row was refreshed. */
  created: boolean
  /** True when the request is major and still needs human approval. */
  approvalRequired: boolean
  /** The need_you row a major request produces; absent for routine. */
  needYou?: PortfolioControllerNeedYouRow
  message: string
}

/** Result of the controller's cross-Workspace `status` read. */
export interface PortfolioControllerStatusResult {
  runs: PortfolioControllerRunRow[]
  warnings: string[]
  /**
   * The Host auto-scheduler's readable wake state, when a scheduler is wired.
   * `awaitingStart: true` means the controller was woken for these candidates
   * but has not delegated them yet.
   */
  autoSchedule?: PortfolioAutoScheduleState
  message: string
}

/** One `(workspace, feature)` pair named by a batch command. */
export interface PortfolioControllerBatchItemInput {
  workspace: string
  feature: string
  /** Task Packet inputs the controller prepared for the item's run. */
  plan?: WorkspaceRunTaskPlan[]
}

/** Result of authorizing, opening or revoking one batch. */
export interface PortfolioControllerBatchResult {
  batch: BatchRecord
  message: string
}

/** Result of reading one or every batch. */
export interface PortfolioControllerBatchesResult {
  batches: BatchRecord[]
  message: string
}

/** One batch item whose feature passed its overall review. */
export interface PortfolioControllerReviewPassedRow {
  itemId: string
  workspace: string
  feature: string
  reviewer: string
  recordedAt: string
}

/** The next pending item of a batch that the controller can open. */
export interface PortfolioControllerNextItem {
  itemId: string
  workspace: string
  feature: string
}

/** Result of recording review passes and reading the next item of a batch. */
export interface PortfolioControllerAdvanceResult {
  batch: BatchRecord
  /** Passes newly recorded by this call; empty for a duplicate report. */
  newlyPassed: PortfolioControllerReviewPassedRow[]
  /** Every item of this batch whose overall review pass is recorded. */
  passed: PortfolioControllerReviewPassedRow[]
  /** Next pending item to open, when one remains. */
  next?: PortfolioControllerNextItem
  /** True once the batch has no pending or started item left. */
  ended: boolean
  warnings: string[]
  message: string
}

/** Result of reading the durable controller run authority. */
export interface PortfolioControllerAuthorityResult {
  /** The stored record, when a human has granted one. */
  authority?: PortfolioRunAuthorityRecord
  /** The spec's still-undecided items, verbatim, so the controller never pretends they are settled. */
  openDecisions: string[]
  /** The Host auto-scheduler's readable wake state, when a scheduler is wired. */
  autoSchedule?: PortfolioAutoScheduleState
  message: string
}

/** One known requirement offered by the read-only `/workspace-dispatch` options read. */
export interface PortfolioControllerDispatchOption {
  /** Full Workspace root path — the value `batch_authorize` takes. */
  workspace: string
  /** Workspace display title — the workspace part of a `{workspace}.{feature}` short id. */
  workspaceTitle: string
  feature: string
  /** Whether the feature has a spec and at least one ready Task. */
  ready: boolean
}

/** One candidate of an ambiguous `{workspace}.{feature}` short id. */
export interface PortfolioControllerDispatchCandidate {
  workspace: string
  workspaceTitle: string
  feature: string
  ready: boolean
}

/** A short id that matched exactly one known (workspace title, feature) pair. */
export interface PortfolioControllerDispatchResolution extends PortfolioControllerDispatchOption {
  shortId: string
}

/** A short id that matched several known Workspaces sharing one title. */
export interface PortfolioControllerDispatchAmbiguity {
  shortId: string
  candidates: PortfolioControllerDispatchCandidate[]
}

/** A short id that matched no known (workspace title, feature) pair. */
export interface PortfolioControllerDispatchUnknown {
  shortId: string
  message: string
}

/** Result of the read-only `/workspace-dispatch` options read and short-id resolution. */
export interface PortfolioControllerDispatchOptionsResult {
  /** Every known requirement, for the multi-select card. */
  options: PortfolioControllerDispatchOption[]
  /** Short ids that matched exactly one known candidate. */
  resolved: PortfolioControllerDispatchResolution[]
  /** Short ids that match several same-named Workspaces; each candidate carries its full root. */
  ambiguous: PortfolioControllerDispatchAmbiguity[]
  /** Short ids that matched no known candidate. */
  unresolved: PortfolioControllerDispatchUnknown[]
  warnings: string[]
  message: string
}

/** One requirement (feature directory) of the bound planning Workspace. */
export interface PlanningRequirementRow {
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** Whether the requirement has a spec file. */
  hasSpec: boolean
  /**
   * Whether the Domain Lead can hand this requirement to the Portfolio
   * Controller now: it has a spec, no run is already running / waiting, and
   * the shared run-entry predicate matched (ready Task, Task awaiting
   * integration, or verification-failed blocked Task).
   */
  ready: boolean
  /** The feature-state projection's stage, when it could be derived. */
  stage?: FeatureStage
  /** Ready Task ids (pending, unblocked Tasks only — unchanged semantics). */
  readyTasks: string[]
  /** Why the feature needs a run; empty when it does not. */
  runTriggers: FeatureRunTrigger[]
  /** Reviewed Task ids the run would integrate. */
  awaitingIntegrationTasks: string[]
  /** Verification-failed blocked Task ids the run would re-verify. */
  verificationRetryTasks: string[]
  /** Readable reason when this requirement could not be evaluated. */
  degraded?: string
}

/** Result of handing one requirement to the Portfolio Controller from the panel. */
export interface PlanningRequirementRunResult {
  status: 'handed-to-controller'
  workspace: string
  workspaceTitle: string
  feature: string
  controllerSessionId: string
  message: string
}

/**
 * Identity of one human click on an authorization card's "follow the
 * recommendation" action. Every click is its own Host evidence: the decision
 * request id, the request version the card was rendered from and the Feishu
 * callback event id all take part in the handoff version and queue key.
 */
export interface AuthorizationCardHandoffClick {
  /** Stable human decision request id (`HumanDecisionRequest.id`). */
  decisionId: string
  /** Human decision request version the clicked card was rendered from. */
  version: number
  /** Feishu callback event id of this one click. */
  eventId: string
}

/** Result of relaying one authorization-card click to the Portfolio Controller. */
export interface AuthorizationCardHandoffResult {
  /** `handed-to-controller` only when the shared handoff queue delivered the Host card. */
  status: 'handed-to-controller' | 'not-delivered'
  /** True only when the Host notification card reached the controller Session. */
  delivered: boolean
  /** The requested Workspace root (the canonical root when known). */
  workspace: string
  /** Canonical Workspace title when the Workspace is known. */
  workspaceTitle?: string
  feature: string
  controllerSessionId: string
  /** Readable outcome; starts with "Not delivered:" when nothing was delivered. */
  message: string
}

/** Operations the controller Session and the panel entry share. */
export interface PortfolioControllerOperations {
  /** Ensure and return the one persistent controller Session; panel entry uses it too. */
  ensure(input: { agent: Agent; signal?: AbortSignal }): Promise<PortfolioControllerSessionResult>
  /**
   * Read the recorded persistent controller Session without creating,
   * priming or writing anything. Returns undefined before the controller has
   * ever been ensured.
   */
  readSession(input: { agent: Agent; signal?: AbortSignal }): Promise<PortfolioControllerSessionResult | undefined>
  /** List Workspaces the controller may read or schedule. */
  workspaces(input: { agent: Agent; signal?: AbortSignal }): Promise<PortfolioControllerWorkspacesResult>
  /**
   * Read-only choices for the human `/workspace-dispatch` command: every known
   * (workspace title, feature) pair, plus optional resolution of
   * `{workspaceTitle}.{feature}` short ids. It never writes a batch; an
   * ambiguous id returns every candidate with its full Workspace root so the
   * human can choose first.
   */
  dispatchOptions(input: {
    agent: Agent
    shortIds?: string[]
    signal?: AbortSignal
  }): Promise<PortfolioControllerDispatchOptionsResult>
  /**
   * Hand one ready requirement to the Portfolio Controller from the Domain
   * Lead Session: the human either pressed "Run this requirement" in the old
   * panel entry or invoked `/workspace-dispatch <feature>` (or the qualified
   * `{workspaceTitle}.{feature}` id). The requirement may be named by its
   * feature directory name or by its bound-Workspace qualified id. The Host
   * relays a `/workspace-dispatch` user message to the controller Session; the
   * Domain Lead itself issues no run grant.
   */
  runRequirement(input: {
    agent: Agent
    feature: string
    signal?: AbortSignal
  }): Promise<PlanningRequirementRunResult>
  /**
   * Relay one confirmed human click on an authorization card's "follow the
   * recommendation" action for exactly one requirement to the already-existing
   * Portfolio Controller Session as a Host `requirement-handoff` notification.
   * It needs no Agent, never ensures or creates the controller Session and
   * writes no run authority, batch, grant, ticket or run record: it only puts
   * this click's card on the shared handoff queue. An unknown Workspace, a
   * refused queue slot or a failed delivery returns a readable
   * `not-delivered` result instead of claiming the card was delivered.
   */
  handoffAuthorizationCardClick(input: {
    workspace: string
    feature: string
    controllerSessionId: string
    decisionId: string
    version: number
    eventId: string
    signal?: AbortSignal
  }): Promise<AuthorizationCardHandoffResult>
  /**
   * Aggregate person-stage tickets across Workspaces (read-only). The optional
   * `owner` filter narrows the aggregate to `human` or `domain-lead` rows;
   * without it every row is returned exactly as before.
   */
  needYou(input: {
    agent: Agent
    workspace?: string
    owner?: NeedYouOwner
    signal?: AbortSignal
  }): Promise<PortfolioControllerNeedYouResult>
  /** Read run status across Workspaces (read-only). */
  status(input: {
    agent: Agent
    workspace?: string
    feature?: string
    signal?: AbortSignal
  }): Promise<PortfolioControllerStatusResult>
  /**
   * Leave one structured repair request for the owning Workspace planning
   * Session. Only the controller may create open; a major request also derives
   * a need_you row marked as needing approval and never enters a queue, and a
   * major request that carries the written human title + four lines also
   * produces one human notification (human-friendly-notifications/06).
   */
  requestRepair(input: {
    agent: Agent
    workspace: string
    feature: string
    task: string
    kind: string
    risk: string
    phenomenon: string
    evidence?: string
    suggestion?: string
    cause?: string
    files?: string[]
    /**
     * Optional written title + four lines for the human notification. The five
     * values are validated together and persisted on the ledger row; omitting
     * the block is legal, and only an open major request that has it notifies.
     */
    human?: RepairRequestHumanTextInput
    signal?: AbortSignal
  }): Promise<PortfolioControllerRequestRepairResult>
  /** Read the durable run authority this controller starts runs from (read-only). */
  authorityStatus(input: { agent: Agent; signal?: AbortSignal }): Promise<PortfolioControllerAuthorityResult>
  /**
   * Authorize one batch after the human explicitly invoked /workspace-dispatch in
   * this Session: the listed items, or all ready features across Workspaces.
   */
  authorizeBatch(input: {
    agent: Agent
    items?: { workspace: string; feature: string }[]
    allReady?: boolean
    signal?: AbortSignal
  }): Promise<PortfolioControllerBatchResult>
  /** Read all batches, or one batch; sweeps expiry and folds terminal results. */
  batchStatus(input: {
    agent: Agent
    batchId?: string
    signal?: AbortSignal
  }): Promise<PortfolioControllerBatchesResult>
  /**
   * Record the overall-review pass of a completed batch item once (a repeated
   * report is a no-op) and read the next pending item — or the ended batch.
   * It never opens an item itself: the controller opens it with batch_open.
   */
  advanceBatch(input: {
    agent: Agent
    batchId: string
    signal?: AbortSignal
  }): Promise<PortfolioControllerAdvanceResult>
  /** Open the pending items of one authorized batch with their Task Packet plans. */
  openBatch(input: {
    agent: Agent
    batchId: string
    items?: PortfolioControllerBatchItemInput[]
    signal?: AbortSignal
  }): Promise<PortfolioControllerBatchResult>
  /** Revoke still-pending items of one batch after a human /workspace-dispatch revoke. */
  revokeBatch(input: {
    agent: Agent
    batchId: string
    reason?: string
    signal?: AbortSignal
  }): Promise<PortfolioControllerBatchResult>
  /** Schedule one pending item of an authorized batch through the run delegate operation. */
  delegate(input: {
    agent: Agent
    workspace: string
    feature: string
    /** The authorized batch the item belongs to; optional when only one names the pair. */
    batchId?: string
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

/**
 * One readable line about a wake that has not turned into a delegation yet.
 * Empty unless the auto-scheduler reports a pending `woken but not started`
 * candidate set, so status text stays unchanged otherwise.
 */
function autoScheduleNote(state: PortfolioAutoScheduleState | undefined): string {
  if (state === undefined) return ''
  // Report the wake state while it waits for the controller, and the
  // unschedulable verdicts even when nothing is waiting: an in-scope feature
  // that cannot start must never be a silent "nothing to run".
  if (state.awaitingStart !== true && state.unschedulable.length === 0) return ''
  return ` Automatic scheduling: ${state.message}`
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

/**
 * Whether one feature is active for the default full reads: its directory
 * under `.scratch/` still exists and carries no archive marker.
 *
 * `.archive.json` is the single archive fact. A modern compacted archive moved
 * its spec and tickets into `.scratch/archive/<feature>/`, while a legacy
 * archive keeps the live spec and tickets next to the marker; both are
 * archived. A ledger record whose feature directory was removed names no
 * existing feature either. Archive and repair data are never modified by this
 * read.
 * @param workspaceRoot - canonical Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @returns true only when the feature directory exists and is not archived.
 */
export async function isActiveFeatureDirectory(
  workspaceRoot: string,
  feature: string,
): Promise<boolean> {
  const name = typeof feature === 'string' ? feature.trim() : ''
  if (name === ''
    || name === '.'
    || name === '..'
    || name.startsWith('.')
    || name.includes('/')
    || name.includes('\\')
    || name.includes('\0')) return false
  try {
    const info = await stat(join(workspaceRoot, '.scratch', name))
    if (!info.isDirectory()) return false
  } catch (error) {
    if (isNotFound(error)) return false
    throw error
  }
  return !(await isFeatureArchived(workspaceRoot, name))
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
    // `.scratch/archive/` holds cold copies, not dispatchable features.
    if (isFeatureArchiveDirectoryName(entry.name)) continue
    // Default full reads skip an archived feature before touching its tickets:
    // the marker is the one archive fact, so a legacy marker-only archive with
    // live spec / tickets is skipped exactly like a compacted cold archive.
    if (await isFeatureArchived(root, entry.name)) continue
    try {
      const info = await stat(join(root, '.scratch', entry.name, 'issues'))
      if (info.isDirectory()) features.push(entry.name)
    } catch (error) {
      if (!isNotFound(error)) throw error
    }
  }
  return features.sort((left, right) => left.localeCompare(right))
}

function messageContentText(content: readonly unknown[]): string {
  const lines: string[] = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const candidate = block as { type?: unknown; text?: unknown }
    if (candidate.type === 'text' && typeof candidate.text === 'string') lines.push(candidate.text)
  }
  return lines.join('')
}

/** Short notification kind of the Domain Lead requirement handoff card. */
export const PORTFOLIO_HANDOFF_NOTIFICATION_KIND = 'requirement-handoff'

/** Action the controller must take after the handoff card (part of the coalescing key). */
export const PORTFOLIO_HANDOFF_ACTION = 'authorize'

/** Prefix of the per-controller handoff lane the shared notification queue merges on. */
export const PORTFOLIO_HANDOFF_LANE_PREFIX = 'controller-handoff:'

/**
 * Validate and trim one authorization-card click identity. The three parts
 * are required: they distinguish this click from every other one.
 * @param click - the human decision id, request version and callback event id.
 * @returns the trimmed identity.
 */
function authorizationCardClickIdentity(click: AuthorizationCardHandoffClick): AuthorizationCardHandoffClick {
  const decisionId = typeof click.decisionId === 'string' ? click.decisionId.trim() : ''
  if (decisionId === '') {
    throw new Error('superagent-workbench: an authorization-card handoff click requires a non-empty decisionId')
  }
  const eventId = typeof click.eventId === 'string' ? click.eventId.trim() : ''
  if (eventId === '') {
    throw new Error('superagent-workbench: an authorization-card handoff click requires a non-empty eventId')
  }
  if (typeof click.version !== 'number' || !Number.isSafeInteger(click.version) || click.version < 1) {
    throw new Error('superagent-workbench: an authorization-card handoff click requires a positive integer version')
  }
  return { decisionId, version: click.version, eventId }
}

/**
 * Build the actionable Host notification card for one requirement handoff.
 *
 * The Domain Lead panel click (or the Domain Lead's own
 * `/workspace-dispatch <feature>`) reaches the Host as the `superagent_workspace`
 * `run-requirement` action; the Host then hands exactly that one requirement to
 * the Portfolio Controller as a non-user Host notification card instead of a
 * plain user message with the old `SUPERAGENT_PANEL_RUN_REQUIREMENT` payload.
 * The card keeps only what `batch_authorize` needs (`ws` / `wt` / `f`), states
 * the next step and points at `superagent_portfolio` `status` for the current
 * `planRequired` frontier and run triggers. The long prose (why the Domain Lead
 * may not grant, the batch flow rules) stays in the controller prime and the
 * `workspace-dispatch` skill instead of the context.
 * @param input - the handed-over requirement, its Workspace and the receiving
 *   controller Session, plus the optional time those values were read.
 * @returns the notification facts for the shared Host notification card layer.
 */
export function buildPortfolioHandoffNotification(input: {
  /** Canonical Workspace root the requirement lives in. */
  workspace: string
  /** Workspace title the Domain Lead and the panel use. */
  workspaceTitle: string
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** Portfolio Controller Session that receives the card. */
  controllerSessionId: string
  capturedAt?: string
  /**
   * The human click on an authorization card's "follow the recommendation"
   * button. When present, the card is the separate `human-authorization-card`
   * source and its version and queue key carry this click identity. When
   * omitted, the Domain Lead handoff card (copy, version and queue key) is
   * exactly the original one.
   */
  click?: AuthorizationCardHandoffClick
}): SessionNotificationInput {
  const item = JSON.stringify([{ workspace: input.workspace, feature: input.feature }])
  if (input.click !== undefined) {
    const click = authorizationCardClickIdentity(input.click)
    return {
      kind: PORTFOLIO_HANDOFF_NOTIFICATION_KIND,
      lane: `${PORTFOLIO_HANDOFF_LANE_PREFIX}${input.controllerSessionId}`,
      feature: input.feature,
      action: PORTFOLIO_HANDOFF_ACTION,
      decision: JSON.stringify([
        'human-authorization-card',
        input.workspace,
        input.feature,
        input.controllerSessionId,
        click.decisionId,
        click.version,
        click.eventId,
      ]),
      disposition: 'actionable',
      version: wakeupStateVersion([
        'handoff',
        'human-authorization-card',
        input.workspace,
        input.feature,
        input.controllerSessionId,
        click.decisionId,
        click.version,
        click.eventId,
      ]),
      preview: 'Human click on the authorization card: equivalent to the human /workspace-dispatch for this exact pair — '
        + `${input.workspaceTitle}.${input.feature} of Workspace ${input.workspace}. No grant issued.`,
      next: 'This is a human click on the authorization card for exactly this pair, equivalent to the human sending '
        + '/workspace-dispatch in the Portfolio Controller Session. '
        + `Authorize only this pair now: superagent_portfolio {"action":"batch_authorize","items":${item}}, `
        + 'then read superagent_portfolio status for the current planRequired list and open the batch with batch_open and the '
        + 'Task Packet plan built from that list. Authorize no other pair, never invent repositories, acceptance criteria, '
        + 'permissions or write boundaries, and never issue a grant outside the ordinary batch flow.',
      actions: { ws: input.workspace, wt: input.workspaceTitle, f: input.feature, by: 'human-authorization-card' },
      read: { t: 'superagent_portfolio', a: 'status', w: input.workspace, f: input.feature },
      ...(input.capturedAt === undefined ? {} : { at: input.capturedAt }),
    }
  }
  return {
    kind: PORTFOLIO_HANDOFF_NOTIFICATION_KIND,
    lane: `${PORTFOLIO_HANDOFF_LANE_PREFIX}${input.controllerSessionId}`,
    feature: input.feature,
    action: PORTFOLIO_HANDOFF_ACTION,
    decision: input.workspace,
    disposition: 'actionable',
    version: wakeupStateVersion(['handoff', input.workspace, input.feature, input.controllerSessionId]),
    preview: `Requirement handoff: ${input.workspaceTitle}.${input.feature} of Workspace ${input.workspace} — `
      + 'the Domain Lead handed this one requirement to the Portfolio Controller and issued no grant.',
    next: `Authorize exactly this pair now: superagent_portfolio {"action":"batch_authorize","items":${item}}, `
      + 'then read its status row for the current planRequired list and open the batch with batch_open and the '
      + 'Task Packet plan built from that list. This card is the relayed human /workspace-dispatch invocation for '
      + 'this pair: authorize no other pair, never invent repositories, acceptance criteria, permissions or write '
      + 'boundaries, and never issue a grant outside the ordinary batch flow.',
    actions: { ws: input.workspace, wt: input.workspaceTitle, f: input.feature, by: 'domain-lead' },
    read: { t: 'superagent_portfolio', a: 'status', w: input.workspace, f: input.feature },
    ...(input.capturedAt === undefined ? {} : { at: input.capturedAt }),
  }
}

/** The recorded `user/message` fields batch authorization reads. */
export interface BatchInvocationMessage {
  source?: { kind?: unknown; name?: unknown; notification?: unknown }
  content?: readonly unknown[]
}

/**
 * Whether one recorded message is `/workspace-dispatch` authorization
 * evidence.
 *
 * Three forms count, and nothing else does:
 * - DSH's own `skill-invocation` injection for the `workspace-dispatch` skill;
 * - a human message whose first line names the skill (`/workspace-dispatch ...`);
 * - the Host-authored requirement handoff card the Domain Lead panel produces
 *   (`superagent-session-notification` with the handoff notification kind).
 *
 * Every other Host notification (the auto-schedule wake, a repair request) and
 * every other message never authorizes a batch.
 * @param message - the recorded `user/message` source and content.
 * @returns true when this message is authorization evidence.
 */
export function isBatchInvocationEvidence(message: BatchInvocationMessage): boolean {
  const source = message.source
  if (source === undefined || source === null || typeof source !== 'object') return false
  if (source.kind === 'skill-invocation' && typeof source.name === 'string') {
    return source.name === WORKSPACE_DISPATCH_SKILL_NAME
  }
  if (source.kind === SESSION_NOTIFICATION_SOURCE_KIND) {
    // The Domain Lead panel handover: the Host relayed the human click as the
    // requirement handoff card, so that card is this pair's authorization
    // evidence. A different Host notification is never authorization.
    return source.notification === PORTFOLIO_HANDOFF_NOTIFICATION_KIND
  }
  if (source.kind !== 'user') return false
  const text = messageContentText(message.content ?? []).trim()
  const firstLine = (text.split(/\r?\n/u)[0] ?? '').trim()
  return firstLine === `/${WORKSPACE_DISPATCH_SKILL_NAME}`
    || firstLine.startsWith(`/${WORKSPACE_DISPATCH_SKILL_NAME} `)
}

/**
 * Sequence of the latest `/workspace-dispatch` authorization evidence in one
 * Session.
 *
 * The command is the authorization evidence. The Host accepts it as a real
 * skill invocation, as a user message whose first line names the skill (a human
 * command), or as the Host-authored requirement handoff card the Domain Lead
 * panel produced. Only that one notification kind counts: every other Host
 * notification (the auto-schedule wake, a repair request) authorizes nothing.
 * @param ctx - real DSH Host context.
 * @param sessionId - the Portfolio Controller Session to read.
 * @returns the sequence of the latest authorization evidence, when there is one.
 */
async function latestBatchInvocationSeq(ctx: Context, sessionId: string): Promise<number | undefined> {
  const snapshot = await ctx.sessionQuery.readSession(SessionId(sessionId))
  let latest: number | undefined
  for (const event of snapshot.events) {
    if (event.type !== 'user/message') continue
    if (!isBatchInvocationEvidence(event.data as BatchInvocationMessage)) continue
    const seq = Number(event.seq)
    if (!Number.isFinite(seq)) continue
    latest = latest === undefined ? seq : Math.max(latest, seq)
  }
  return latest
}

function batchStatusCounts(batch: BatchRecord): string {
  const counts = new Map<BatchItemStatus, number>()
  for (const item of batch.items) counts.set(item.status, (counts.get(item.status) ?? 0) + 1)
  const parts = [...counts.entries()].map(([status, count]) => `${count} ${status}`)
  return parts.length === 0 ? 'no items' : parts.join(', ')
}

function batchSummary(batch: BatchRecord): string {
  return `Batch ${batch.id}${batch.endedAt === undefined ? '' : ` (ended ${batch.endedAt})`}: `
    + `${batch.items.length} item(s) (${batchStatusCounts(batch)}).`
    + batch.items.map(item => `\n- ${item.workspace} ${item.feature}: ${item.status}`
      + `${item.grantId === undefined ? '' : ` grant ${item.grantId}`}`
      + `${item.result === undefined ? '' : ` (${item.result})`}`
      + `${item.reviewPassedAt === undefined ? '' : ` review pass ${item.reviewPassedAt}`}`
      + `${item.reportState === undefined ? '' : ` report ${item.reportState} at ${item.reportedAt ?? 'unknown'}`}`).join('')
}

function workspaceRow(workspace: WorkspaceSummary): PortfolioControllerWorkspaceRow {
  return {
    root: workspace.root,
    title: workspace.title,
    ...(workspace.planningSessionId === undefined ? {} : { planningSessionId: workspace.planningSessionId }),
    registered: workspace.registered,
  }
}

/**
 * Project one open major repair request into the existing need_you shape. The
 * row is derived, never a ticket: it carries `needs-approval` so no scheduler
 * or Domain Lead can mistake it for executable work.
 */
function repairRequestNeedYouRow(
  request: RepairRequest,
  language: HostLanguage,
): PortfolioControllerNeedYouRow {
  return {
    workspace: request.workspace,
    feature: request.feature,
    id: request.id,
    title: request.phenomenon,
    execution: 'needs-approval',
    waitsFor: 'human approval',
    source: 'repair-request',
    kind: request.kind,
    risk: request.risk,
    approvalRequired: true,
    rowKind: 'derived',
    hint: needYouRowHint('repair-request', language),
    owner: needYouOwner('repair-request'),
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
    batches?: BatchStore
    authorities?: PortfolioRunAuthorityStore
    runStore?: WorkspaceRunStore
    /** Plugin-owned overall review state read to confirm a review pass. */
    reviews?: FinalReviewStore
    /** Durable repair-request ledger shared by requestRepair and need_you. */
    repairRequests?: RepairRequestStore
    /**
     * Feature-state projection used by the run-requirement validation. When
     * omitted it is built lazily from the same `tasks` reader and the stores
     * above, so the stage is the shared derivation the panel also reads.
     */
    featureStates?: FeatureStateOperations
    /** Read the Host auto-scheduler's readable wake state for status surfaces. */
    autoSchedule?: () => PortfolioAutoScheduleState | undefined
  },
): PortfolioControllerOperations {
  const { workspace, tasks, runs } = deps
  const store = deps.store ?? controllerStore
  const batches = deps.batches ?? batchStore
  const authorities = deps.authorities ?? runAuthorityStore
  const repairRequests = deps.repairRequests ?? repairRequestStore
  const runStore = deps.runStore
  let priming: Promise<boolean> | undefined
  let planningFeatureStates: FeatureStateOperations | undefined
  // One coalescing queue for the requirement handoffs: the card is delivered
  // through the ordinary Agent inbox (queue semantics, a live turn is never
  // steered, a cold controller is resolved and resumed) and a newer handoff of
  // the same workspace / feature replaces a still-queued older one.
  const handoffNotifications = new SessionNotificationQueue(
    createAgentSessionNotificationDeliverer({
      resolveAgent: sessionId => ctx.sessionController.resolveAgent(sessionId),
    }),
  )

  function planningFeatureStateOperations(): FeatureStateOperations {
    if (planningFeatureStates === undefined) {
      planningFeatureStates = deps.featureStates ?? createFeatureStateOperations(ctx, {
        tasks,
        ...(deps.runStore === undefined ? {} : { runs: deps.runStore }),
        ...(deps.reviews === undefined ? {} : { reviews: deps.reviews }),
        ...(deps.repairRequests === undefined ? {} : { repairs: deps.repairRequests }),
      })
    }
    return planningFeatureStates
  }

  /**
   * The Workspace bound to this Domain Lead, from the plugin's stored
   * planningSessionId (never from a cwd guess). Undefined for every other
   * Session, including the unbound Portfolio Controller.
   */
  async function boundPlanningWorkspace(agent: Agent): Promise<WorkspaceSummary | undefined> {
    const sessionId = String(agent.session.header.id)
    const listing = await workspace.list()
    // 1:1: a Domain Lead Session serves exactly one Workspace. Resolve the
    // unique binding, never the first `find()` match; an ambiguous legacy
    // state names no Workspace and the caller refuses instead of guessing.
    return uniqueBoundWorkspace(listing.workspaces, sessionId)
  }

  /**
   * The requirements under one Workspace root. A row is runnable when the
   * shared run-entry predicate finds a ready Task, a reviewed Task awaiting
   * integration, or a verification-failed blocked Task, and the feature-state
   * projection does not say a run is already running / waiting. A running or
   * waiting feature stays non-runnable even while it still has ready tickets.
   * A feature whose readiness cannot be read is still listed, marked degraded.
   */
  async function planningRequirementRows(
    root: string,
    agent: Agent,
    signal: AbortSignal | undefined,
  ): Promise<PlanningRequirementRow[]> {
    const features = await listFeatureDirectories(root)
    const rows: PlanningRequirementRow[] = []
    for (const feature of features) {
      signal?.throwIfAborted()
      const row: PlanningRequirementRow = {
        feature,
        hasSpec: false,
        ready: false,
        readyTasks: [],
        runTriggers: [],
        awaitingIntegrationTasks: [],
        verificationRetryTasks: [],
      }
      try {
        const spec = await stat(join(root, '.scratch', feature, 'spec.md'))
        row.hasSpec = spec.isFile()
        if (row.hasSpec) {
          const readiness = await tasks.readiness({
            agent,
            feature,
            workspace: root,
            ...signalOption(signal),
          })
          const intent = featureRunIntent(readiness)
          row.readyTasks = [...intent.ready]
          row.runTriggers = [...intent.triggers]
          row.awaitingIntegrationTasks = [...intent.awaitingIntegration]
          row.verificationRetryTasks = [...intent.verificationRetry]
          // The same projection the panel reads still decides whether a run is
          // already in flight: a running / waiting feature must not be started
          // again even when the widened entry predicate matches.
          const state = await planningFeatureStateOperations().feature({
            agent,
            workspace: root,
            feature,
            ...signalOption(signal),
          })
          row.stage = state.stage
          row.ready = intent.needsRun && state.stage !== 'running' && state.stage !== 'waiting'
        }
      } catch (error) {
        row.degraded = errorText(error)
        row.ready = false
      }
      rows.push(row)
    }
    rows.sort((left, right) => left.feature.localeCompare(right.feature))
    return rows
  }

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

  /**
   * Ensure the controller's DSH Workspace group on every ensure (including an
   * existing controller). A missing/unavailable workspace service or any
   * failure is logged and skipped so the controller Session itself is never
   * lost.
   */
  async function groupControllerWorkspace(record: PortfolioControllerRecord): Promise<void> {
    try {
      const services = portfolioControllerDshWorkspaceServices(ctx)
      if (services === undefined) return
      const workspaceId = await syncPortfolioControllerDshWorkspace({
        sessionId: record.sessionId,
        cwd: portfolioControllerWorkingDirectory(),
        ...(record.dshWorkspaceId === undefined ? {} : { recordedWorkspaceId: record.dshWorkspaceId }),
        ...services,
      })
      if (workspaceId === record.dshWorkspaceId) return
      await store.run(async (state) => {
        const controller = state.controller
        if (controller?.sessionId !== record.sessionId) return
        controller.dshWorkspaceId = workspaceId
        controller.updatedAt = new Date().toISOString()
      })
    } catch (error) {
      ctx.logger.warn('superagent: grouping the Portfolio Controller in a DSH Workspace failed: %o', error)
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

  /**
   * Fold the terminal state of a started item's run (or the Host failure that
   * prevented its orchestrator from starting) into the batch record. A
   * `running` run leaves the item `started`.
   */
  async function reconcileBatchState(state: BatchAuthorizationState): Promise<void> {
    if (runStore === undefined) return
    let runState
    try {
      runState = await runStore.read()
    } catch (error) {
      ctx.logger.warn('superagent: reading run state for batch reconciliation failed: %o', error)
      return
    }
    const failuresByWorkspace = new Map<string, Awaited<ReturnType<typeof readOrchestratorFailures>>>()
    for (const batch of Object.values(state.batches)) {
      for (const item of batch.items) {
        if (item.status !== 'started' || item.grantId === undefined) continue
        const record: WorkspaceRunRecord | undefined = runState.runs[workspaceRunStateKey(item.workspace, item.feature)]
        if (record !== undefined && record.grantId === item.grantId) {
          // A run suspended in waiting-integration or waiting-review is not
          // terminal: the grant stays valid and a Host message resumes the same
          // run. Keep the batch item started until the run really completes or
          // stops (a review with findings is `needs-decision` -> stopped).
          if (record.status === 'running'
            || record.status === 'waiting-integration'
            || record.status === 'waiting-review') continue
          item.status = record.status === 'completed' ? 'completed' : 'stopped'
          item.result = record.status === 'completed'
            ? 'completed'
            : record.stopReason === undefined ? 'stopped' : `stopped: ${record.stopReason}`
          if (record.stopReason !== undefined) item.stopReason = record.stopReason
          item.finishedAt = record.stoppedAt ?? record.updatedAt
          batch.updatedAt = item.finishedAt
          continue
        }
        // No run record consumed this grant: an orchestrator may have failed
        // before it could start the run. Fold that Host failure in as well.
        let failures = failuresByWorkspace.get(item.workspace)
        if (failures === undefined) {
          try {
            failures = await readOrchestratorFailures(item.workspace)
          } catch {
            failures = []
          }
          failuresByWorkspace.set(item.workspace, failures)
        }
        const failure = failures.find(row => row.grantId === item.grantId)
        if (failure !== undefined) {
          item.status = 'failed'
          item.result = `failed: ${failure.kind}`
          item.reason = failure.message
          item.finishedAt = failure.at
          batch.updatedAt = failure.at
        }
      }
    }
  }

  /** Sweep expiry and fold terminal run results, persisting both. */
  async function settleBatchState(now: number = Date.now()): Promise<void> {
    await batches.run(async (state) => {
      sweepExpiredBatchItems(state, now)
      await reconcileBatchState(state)
      endFinishedBatches(state, now)
    })
  }

  /**
   * Read-only checks shared by batch_authorize, batch_open and delegate: the
   * Workspace root must be a known Superagent Workspace, the feature must
   * have a spec, and the shared run-entry predicate must find a reason to run
   * it (a ready ticket, a reviewed ticket awaiting integration, or a
   * verification-failed blocked ticket).
   */
  async function requireReadyBatchPair(
    agent: Agent,
    requestedWorkspace: string | undefined,
    requestedFeature: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<{ workspace: string; feature: string }> {
    const requestedRoot = typeof requestedWorkspace === 'string' ? requestedWorkspace.trim() : ''
    if (requestedRoot === '') {
      throw new WorkspaceOperationError(
        'invalid-request',
        'The Portfolio Controller must name an explicit Workspace root; it has no cwd binding.',
      )
    }
    const bound = await workspace.requireBoundMain({
      agent,
      workspace: requestedRoot,
      ...signalOption(signal),
    })
    const root = bound.workspace.root
    const feature = normalizeTaskFeature(requestedFeature ?? '')
    try {
      const spec = await stat(join(root, '.scratch', feature, 'spec.md'))
      if (!spec.isFile()) throw new Error('not a file')
    } catch (error) {
      if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        // The same verdict sentence the panel shows, not a second wording.
        throw new WorkspaceOperationError(
          'invalid-request',
          renderSchedulabilityLine(
            classifyFeatureSchedulability({
              feature,
              hasSpec: false,
              needsRun: false,
              ticketCount: 0,
            }),
            hostLanguage(ctx),
          ),
        )
      }
      throw error
    }
    const readiness = await tasks.readiness({
      agent,
      feature,
      workspace: root,
      ...signalOption(signal),
    })
    const intent = featureRunIntent(readiness)
    if (!intent.needsRun) {
      // Name the one reason: no tickets / non-compliant tickets / no ticket can
      // start now. The panel renders this exact sentence for the same feature.
      throw new WorkspaceOperationError(
        'invalid-request',
        renderSchedulabilityLine(
          classifyFeatureSchedulability({
            feature,
            hasSpec: true,
            needsRun: false,
            ticketCount: readiness.tasks.length,
            tickets: schedulabilityTickets(readiness.tasks),
          }),
          hostLanguage(ctx),
        ),
        {
          ready: readiness.ready,
          ineligible: readiness.ineligible,
          runTriggers: intent.triggers,
        },
      )
    }
    return { workspace: root, feature }
  }

  /**
   * Re-read the CURRENT readiness frontier and refuse a delegate plan built
   * from a stale snapshot before any grant is issued or any batch item is
   * claimed.
   *
   * The controller builds its Task Packet plan from a readiness read (the
   * auto-schedule wake names the ready Tasks at scan time). Between that read
   * and `delegate` a Task can turn pending again — for example a blocked
   * ticket is set back to pending — and is absent from the old ready list.
   * The plan then has no Task Packet input for it, and `start` would refuse
   * the freshly issued grant with `plan-required` and leave a run-start-failed
   * orchestrator behind. Re-reading here turns that stuck outcome into an
   * actionable, side-effect-free refusal: no grant, no run record and no
   * batch item change. The controller re-reads `status.planRequired` and calls
   * `delegate` again with Task Packet inputs for the missing Tasks. The Host
   * never fills plan entries itself and never widens acceptance or
   * permissions.
   */
  async function requirePlanCoversCurrentFrontier(
    agent: Agent,
    workspace: string,
    feature: string,
    plan: readonly WorkspaceRunTaskPlan[],
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const readiness = await tasks.readiness({
      agent,
      feature,
      workspace,
      ...signalOption(signal),
    })
    const planEntries = resolvePlanEntries(plan, feature, readiness.tasks)
    const missing = missingPlanTaskIds(readiness.tasks, planEntries)
    if (missing.length === 0) return
    throw new WorkspaceRunError(
      'plan-stale',
      `The delegate plan is stale against the current readiness frontier: pending Task(s) `
        + `${missing.join(', ')} have no Task Packet input. No run grant was issued and no batch item was changed. `
        + 'Re-read the current readiness with superagent_portfolio action "status" (the planRequired list of the pair) '
        + 'and call delegate again with Task Packet inputs for every pending Task; never invent acceptance, '
        + 'permissions, repositories or write boundaries.',
      {
        missing,
        ready: [...readiness.ready],
        planRequired: requiredPlanTaskIds(readiness.tasks),
      },
    )
  }

  /**
   * Resolve the human's "all ready" command: every known Workspace feature
   * that has a spec and at least one ready ticket. The command's established
   * meaning is pending-ready work only; it deliberately does not pick up
   * review / verification-retry features (the automatic scheduler and the
   * explicit run-requirement handoff do). Features already named by a pending
   * or started batch item are excluded when the batch is written.
   */
  async function allReadyBatchPairs(
    agent: Agent,
    signal: AbortSignal | undefined,
  ): Promise<Array<{ workspace: string; feature: string }>> {
    const listing = await workspace.list()
    const pairs: Array<{ workspace: string; feature: string }> = []
    for (const target of listing.workspaces) {
      signal?.throwIfAborted()
      let features: string[]
      try {
        features = await listFeatureDirectories(target.root)
      } catch (error) {
        ctx.logger.warn(`superagent: listing features of ${target.root} for all-ready failed: %o`, error)
        continue
      }
      for (const feature of features) {
        signal?.throwIfAborted()
        try {
          const spec = await stat(join(target.root, '.scratch', feature, 'spec.md'))
          if (!spec.isFile()) continue
          const readiness = await tasks.readiness({
            agent,
            feature,
            workspace: target.root,
            ...signalOption(signal),
          })
          if (readiness.ready.length > 0) pairs.push({ workspace: target.root, feature })
        } catch (error) {
          ctx.logger.warn(
            `superagent: skipping ${target.root} ${feature} while resolving all-ready: %o`,
            error,
          )
        }
      }
    }
    return pairs
  }

  /** Record one item as started with the controller's own grant. */
  async function markBatchItemStarted(
    batchId: string,
    itemId: string,
    result: WorkspaceRunDelegateResult,
  ): Promise<void> {
    const at = new Date().toISOString()
    await batches.run(async (state) => {
      const batch = state.batches[batchId]
      const item = batch?.items.find(candidate => candidate.id === itemId)
      if (batch === undefined || item === undefined) return
      item.status = 'started'
      item.grantId = result.grantId
      item.orchestrator = result.orchestrator
      item.orchestratorName = result.orchestratorName
      item.startedAt = at
      batch.updatedAt = at
    })
  }

  /** Record a failed attempt to open a pending item, preserving its reason. */
  async function markBatchItemFailed(batchId: string, itemId: string, error: unknown): Promise<void> {
    const at = new Date().toISOString()
    const message = errorText(error)
    try {
      await batches.run(async (state) => {
        const batch = state.batches[batchId]
        const item = batch?.items.find(candidate => candidate.id === itemId)
        if (batch === undefined || item === undefined || item.status !== 'pending') return
        item.status = 'failed'
        item.reason = message
        item.result = `failed: ${message}`
        item.finishedAt = at
        batch.updatedAt = at
      })
    } catch (recordError) {
      ctx.logger.warn('superagent: recording a failed batch item failed: %o', recordError)
    }
  }

  /**
   * Mark completed batch items whose latest overall review is a fresh pass.
   * A pass is fresh only when the review covers exactly the feature's current
   * Tasks (no Task was added after the review). The marker is written once: a
   * duplicate report or advance never reports the same pass again.
   */
  async function markReviewPasses(
    batch: BatchRecord,
    agent: Agent,
    now: string,
    signal: AbortSignal | undefined,
  ): Promise<{
    newlyPassed: PortfolioControllerReviewPassedRow[]
    passed: PortfolioControllerReviewPassedRow[]
  }> {
    if (deps.reviews === undefined) return { newlyPassed: [], passed: [] }
    let reviews: Awaited<ReturnType<FinalReviewStore['read']>>
    try {
      reviews = await deps.reviews.read()
    } catch (error) {
      ctx.logger.warn('superagent: reading the overall review state for batch advance failed: %o', error)
      return { newlyPassed: [], passed: [] }
    }
    const newlyPassed: PortfolioControllerReviewPassedRow[] = []
    const passed: PortfolioControllerReviewPassedRow[] = []
    for (const item of batch.items) {
      const review: FinalReviewRecord | undefined = reviews.reviews[finalReviewStateKey(item.workspace, item.feature)]
      if (item.reviewPassedAt !== undefined) {
        if (review !== undefined) {
          passed.push({
            itemId: item.id,
            workspace: item.workspace,
            feature: item.feature,
            reviewer: review.reviewer,
            recordedAt: review.recordedAt,
          })
        }
        continue
      }
      if (item.status !== 'completed') continue
      if (review === undefined || review.verdict !== 'pass') continue
      let taskIds: string[]
      try {
        const listed = await tasks.list({
          agent,
          feature: item.feature,
          workspace: item.workspace,
          ...signalOption(signal),
        })
        taskIds = listed.tasks.map(task => task.id).sort()
      } catch (error) {
        ctx.logger.warn(
          `superagent: reading Tasks of ${item.workspace} ${item.feature} for batch advance failed: %o`,
          error,
        )
        continue
      }
      const reviewed = [...review.reviewedTaskIds].sort()
      if (reviewed.length !== taskIds.length || reviewed.some((id, index) => id !== taskIds[index])) continue
      item.reviewPassedAt = now
      batch.updatedAt = now
      const row: PortfolioControllerReviewPassedRow = {
        itemId: item.id,
        workspace: item.workspace,
        feature: item.feature,
        reviewer: review.reviewer,
        recordedAt: review.recordedAt,
      }
      newlyPassed.push(row)
      passed.push(row)
    }
    return { newlyPassed, passed }
  }

  /**
   * Claim a pending batch item for one pair when a batch names it, without
   * requiring one. Used when the durable run authority already covers the
   * pair: the union allows the start, and a matching pending batch item is
   * still marked started so the batch bookkeeping stays truthful.
   */
  async function claimOptionalBatchItem(
    pair: { workspace: string; feature: string },
    batchIdInput: string,
    now: number,
  ): Promise<{ batch: BatchRecord; item: BatchItemRecord } | undefined> {
    return batches.run(async (state) => {
      sweepExpiredBatchItems(state, now)
      await reconcileBatchState(state)
      if (batchIdInput !== '') {
        const batch = state.batches[batchIdInput]
        if (batch === undefined) {
          throw new BatchAuthorizationError(
            'batch-not-found',
            `Batch ${JSON.stringify(batchIdInput)} does not exist.`,
            { batchId: batchIdInput },
          )
        }
        const item = findBatchItem(batch, pair.workspace, pair.feature)
        return item !== undefined && item.status === 'pending' ? { batch, item } : undefined
      }
      const pending: Array<{ batch: BatchRecord; item: BatchItemRecord }> = []
      for (const batch of Object.values(state.batches)) {
        const item = findBatchItem(batch, pair.workspace, pair.feature)
        if (item !== undefined && item.status === 'pending') pending.push({ batch, item })
      }
      if (pending.length > 1) {
        throw new BatchAuthorizationError(
          'invalid-request',
          `(${pair.workspace}, ${pair.feature}) is pending in more than one batch; pass batchId to choose.`,
          { batches: pending.map(match => match.batch.id) },
        )
      }
      return pending[0]
    })
  }

  /**
   * Claim the pending batch item that authorizes one pair. This is the batch
   * half of the union: when the durable run authority does not cover the pair,
   * a pending item of an authorized batch is the only way in, and everything
   * outside both sources is refused with one readable reason.
   */
  async function claimRequiredBatchItem(
    pair: { workspace: string; feature: string },
    batchIdInput: string,
    now: number,
    authority: PortfolioRunAuthorityRecord | undefined,
  ): Promise<{ batch: BatchRecord; item: BatchItemRecord }> {
    return batches.run(async (state) => {
      sweepExpiredBatchItems(state, now)
      await reconcileBatchState(state)
      if (batchIdInput !== '') {
        const batch = state.batches[batchIdInput]
        if (batch === undefined) {
          throw new BatchAuthorizationError(
            'batch-not-found',
            `Batch ${JSON.stringify(batchIdInput)} does not exist.`,
            { batchId: batchIdInput },
          )
        }
        const item = findBatchItem(batch, pair.workspace, pair.feature)
        if (item === undefined) {
          throw new BatchAuthorizationError(
            'batch-item-not-authorized',
            `Batch ${batch.id} does not authorize (${pair.workspace}, ${pair.feature}); `
              + 'the controller opens only items of the authorized batch and never crosses outside it.',
            { batchId: batch.id, workspace: pair.workspace, feature: pair.feature },
          )
        }
        if (item.status !== 'pending') {
          throw new BatchAuthorizationError(
            'batch-item-unavailable',
            `Batch ${batch.id} item (${pair.workspace}, ${pair.feature}) is ${item.status}, not pending; `
              + 'only an unstarted, unexpired, unrevoked authorized item can be opened.',
            { batchId: batch.id, status: item.status },
          )
        }
        return { batch, item }
      }
      const matches: Array<{ batch: BatchRecord; item: BatchItemRecord }> = []
      for (const batch of Object.values(state.batches)) {
        const item = findBatchItem(batch, pair.workspace, pair.feature)
        if (item !== undefined) matches.push({ batch, item })
      }
      const pending = matches.filter(match => match.item.status === 'pending')
      if (pending.length === 1) return pending[0]!
      if (pending.length > 1) {
        throw new BatchAuthorizationError(
          'invalid-request',
          `(${pair.workspace}, ${pair.feature}) is pending in more than one batch; pass batchId to choose.`,
          { batches: pending.map(match => match.batch.id) },
        )
      }
      if (matches.length > 0) {
        throw new BatchAuthorizationError(
          'batch-item-unavailable',
          `The authorized item (${pair.workspace}, ${pair.feature}) is not pending `
            + `(${matches.map(match => match.item.status).join(', ')}); `
            + 'only a pending item of an authorized batch can be opened.',
          { statuses: matches.map(match => match.item.status) },
        )
      }
      const resolution = resolvePortfolioRunAuthorization({
        ...(authority === undefined ? {} : { authority }),
        workspace: pair.workspace,
        feature: pair.feature,
        batchAuthorized: false,
      })
      throw new BatchAuthorizationError(
        'batch-item-not-authorized',
        resolution.allowed
          ? `No authorized batch names (${pair.workspace}, ${pair.feature}) and the run authority does not cover it.`
          : resolution.reason,
        { workspace: pair.workspace, feature: pair.feature },
      )
    })
  }

  const operations: PortfolioControllerOperations = {
    async ensure(input) {
      input.signal?.throwIfAborted()
      const existing = await store.read()
      if (existing.controller !== undefined) {
        portfolioControllerScopes.set(existing.controller.sessionId)
        await groupControllerWorkspace(existing.controller)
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
          // Only a newly minted controller Session gets the dedicated preset.
          // An already recorded controller is returned above and is never
          // recreated or rotated here: DSH locks the preset of a started
          // Session, and its durable identity/history stay untouched until a
          // human confirms a migration.
          created = await ctx.sessionController.create({
            sessionId: SessionId(sessionId),
            cwd: portfolioControllerWorkingDirectory(),
            agentPreset: PORTFOLIO_CONTROLLER_AGENT_PRESET,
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
      await groupControllerWorkspace(outcome.record)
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

    async readSession(input) {
      input.signal?.throwIfAborted()
      // A pure read of the durable record: unlike ensure it never groups a
      // Workspace, primes the controller or writes the store.
      const state = await store.read()
      if (state.controller === undefined) return undefined
      return await controllerPayload(state.controller)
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

    async dispatchOptions(input) {
      assertController(input.agent)
      input.signal?.throwIfAborted()
      const shortIds = Array.isArray(input.shortIds)
        ? input.shortIds
          .filter((shortId): shortId is string => typeof shortId === 'string')
          .map(shortId => shortId.trim())
          .filter(shortId => shortId !== '')
        : []
      const listing = await workspace.list()
      const options: PortfolioControllerDispatchOption[] = []
      const warnings: string[] = []
      for (const target of listing.workspaces) {
        input.signal?.throwIfAborted()
        let features: string[]
        try {
          features = await listFeatureDirectories(target.root)
        } catch (error) {
          warnings.push(`${target.root}: ${errorText(error)}`)
          continue
        }
        for (const feature of features) {
          input.signal?.throwIfAborted()
          // Full dispatch read: an archived feature is skipped entirely.
          if (await isFeatureArchived(target.root, feature)) continue
          let ready = false
          try {
            const spec = await stat(join(target.root, '.scratch', feature, 'spec.md'))
            if (spec.isFile()) {
              const readiness = await tasks.readiness({
                agent: input.agent,
                feature,
                workspace: target.root,
                ...signalOption(input.signal),
              })
              ready = readiness.ready.length > 0
            }
          } catch (error) {
            if (!isNotFound(error)) warnings.push(`${target.root} ${feature}: ${errorText(error)}`)
          }
          options.push({ workspace: target.root, workspaceTitle: target.title, feature, ready })
        }
      }
      options.sort((left, right) => (
        left.workspaceTitle.localeCompare(right.workspaceTitle)
          || left.workspace.localeCompare(right.workspace)
          || left.feature.localeCompare(right.feature)
      ))

      const resolved: PortfolioControllerDispatchResolution[] = []
      const ambiguous: PortfolioControllerDispatchAmbiguity[] = []
      const unresolved: PortfolioControllerDispatchUnknown[] = []
      for (const shortId of shortIds) {
        const matches = options.filter(option => `${option.workspaceTitle}.${option.feature}` === shortId)
        if (matches.length === 1) {
          resolved.push({ shortId, ...matches[0] as PortfolioControllerDispatchOption })
        } else if (matches.length > 1) {
          ambiguous.push({
            shortId,
            candidates: matches.map(option => ({
              workspace: option.workspace,
              workspaceTitle: option.workspaceTitle,
              feature: option.feature,
              ready: option.ready,
            })),
          })
        } else {
          unresolved.push({
            shortId,
            message: `No known Workspace title and feature match the short id ${JSON.stringify(shortId)}. `
              + 'A short id uses the Workspace title (not a directory path) and the feature directory name, '
              + 'for example <workspaceTitle>.<feature>. Ask the human rather than guessing a root.',
          })
        }
      }

      const lines: string[] = []
      if (shortIds.length === 0) {
        lines.push(options.length === 0
          ? 'No known Workspace requirement is available to dispatch.'
          : `${options.length} known requirement(s) across ${listing.workspaces.length} Workspace(s) are available to dispatch. `
            + `Show them on one multi-select ask_user_question card: ${options
              .map(option => `${option.workspaceTitle} · ${option.feature} (${option.ready ? 'ready' : 'not ready'} at ${option.workspace})`)
              .join('; ')}.`)
      } else {
        if (resolved.length > 0) {
          lines.push(`Resolved ${resolved.length} short id(s): ${resolved
            .map(item => `${item.shortId} -> ${item.workspace} ${item.feature}`)
            .join('; ')}.`)
        }
        if (ambiguous.length > 0) {
          lines.push(`Ambiguous ${ambiguous.length} short id(s): ${ambiguous
            .map(item => `${item.shortId} matches ${item.candidates
              .map(candidate => `${candidate.workspaceTitle} ${candidate.feature} at ${candidate.workspace}`)
              .join(' | ')}`)
            .join('; ')}. Ask the human to choose the full Workspace root path; do not authorize before the choice.`)
        }
        if (unresolved.length > 0) {
          lines.push(`Unresolved ${unresolved.length} short id(s): ${unresolved
            .map(item => `${item.shortId} (${item.message})`)
            .join('; ')}.`)
        }
      }
      if (warnings.length > 0) lines.push(`Warnings: ${warnings.join('; ')}.`)
      return { options, resolved, ambiguous, unresolved, warnings, message: lines.join(' ') }
    },

    async runRequirement(input) {
      input.signal?.throwIfAborted()
      const bound = await boundPlanningWorkspace(input.agent)
      if (bound === undefined) {
        throw new WorkspaceOperationError(
          'not-main-session',
          'not-main-session: Only the Domain Lead bound to a Workspace can run one of its requirements from the panel.',
        )
      }
      const requested = typeof input.feature === 'string' ? input.feature.trim() : ''
      const requirements = await planningRequirementRows(bound.root, input.agent, input.signal)
      // A Domain Lead may name the requirement by its feature directory name,
      // or by the same `{workspaceTitle}.{feature}` short id the queued
      // /workspace-dispatch line uses. The qualified form is resolved only
      // against THIS bound Workspace title; a directory path or another
      // Workspace's title never matches.
      let row = requirements.find(candidate => candidate.feature === requested)
      if (row === undefined) {
        const qualified = requirements.filter(candidate => `${bound.title}.${candidate.feature}` === requested)
        if (qualified.length === 1) row = qualified[0]
      }
      if (row === undefined) {
        let bareName = true
        try {
          normalizeTaskFeature(requested)
        } catch {
          bareName = false
        }
        throw new WorkspaceOperationError(
          'requirement-not-found',
          bareName
            ? `Requirement ${JSON.stringify(requested)} is not under .scratch/ of Workspace ${JSON.stringify(bound.title)} (${bound.root}), nor the qualified id ${JSON.stringify(`${bound.title}.<feature>`)}.`
            : `Requirement ${JSON.stringify(requested)} is not a feature directory name under .scratch/ of Workspace ${JSON.stringify(bound.title)}.`,
        )
      }
      const feature = row.feature
      if (!row.ready) {
        const inProgress = row.stage === 'running' || row.stage === 'waiting'
        throw new WorkspaceOperationError(
          'requirement-not-runnable',
          row.degraded !== undefined
            ? `Requirement ${JSON.stringify(feature)} cannot be run because its readiness could not be read: ${row.degraded}`
            : !row.hasSpec
              ? `Requirement ${JSON.stringify(feature)} cannot be run: it has no spec at .scratch/${feature}/spec.md.`
              : inProgress
                ? `Requirement ${JSON.stringify(feature)} cannot be run: its stage is ${row.stage}, not ready. A running or waiting feature cannot be started again from the panel even while it still has ready tickets.`
                : `Requirement ${JSON.stringify(feature)} cannot be run: it has no ready Task, no reviewed Task awaiting integration, and no verification-failed blocked Task to retry (a spec and at least one runnable ticket are required).`,
        )
      }
      let controller: PortfolioControllerSessionResult
      try {
        controller = await operations.ensure({ agent: input.agent, signal: input.signal })
      } catch (error) {
        throw new WorkspaceOperationError(
          'requirement-handoff-failed',
          `Could not prepare the Portfolio Controller Session to hand over requirement ${JSON.stringify(feature)}: ${errorText(error)}`,
        )
      }
      // The handoff is one non-user Host notification card: the compact card
      // names the pair and the next step, and its own event is the
      // authorization evidence `batch_authorize` consumes (see
      // `latestBatchInvocationSeq`). The controller alone issues the grant.
      const notification = buildPortfolioHandoffNotification({
        workspace: bound.root,
        workspaceTitle: bound.title,
        feature,
        controllerSessionId: controller.sessionId,
        capturedAt: new Date().toISOString(),
      })
      const enqueued = handoffNotifications.enqueue({
        target: { sessionId: controller.sessionId, kind: 'agent' },
        notification,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      const flushed = enqueued.queued
        ? await handoffNotifications.flush()
        : { delivered: [], skipped: [] }
      const delivered = flushed.delivered.find(entry => (
        entry.target.sessionId === controller.sessionId && entry.card.ver === notification.version
      ))
      if (delivered === undefined) {
        const failure = enqueued.queued
          ? flushed.skipped.find(entry => entry.key === enqueued.key)
          : undefined
        const reason = failure?.reason ?? enqueued.reason ?? 'not-delivered'
        throw new WorkspaceOperationError(
          'requirement-handoff-failed',
          `Could not hand requirement ${JSON.stringify(feature)} to the Portfolio Controller Session ${controller.sessionId}: `
            + `the Host notification card was not delivered (${reason})`
            + `${failure?.error === undefined ? '' : `: ${failure.error}`}.`,
        )
      }
      return {
        status: 'handed-to-controller' as const,
        workspace: bound.root,
        workspaceTitle: bound.title,
        feature,
        controllerSessionId: controller.sessionId,
        message: `Handed requirement ${JSON.stringify(feature)} of Workspace ${JSON.stringify(bound.title)} to the Portfolio Controller Session ${controller.sessionId}. `
          + 'The Domain Lead issued no run grant; the controller authorizes and opens the requirement from its own Session.',
      }
    },

    async handoffAuthorizationCardClick(input) {
      input.signal?.throwIfAborted()
      const requestedRoot = typeof input.workspace === 'string' ? input.workspace.trim() : ''
      const feature = typeof input.feature === 'string' ? input.feature.trim() : ''
      const controllerSessionId = typeof input.controllerSessionId === 'string' ? input.controllerSessionId.trim() : ''
      const notDelivered = (workspaceRoot: string, message: string): AuthorizationCardHandoffResult => ({
        status: 'not-delivered',
        delivered: false,
        workspace: workspaceRoot,
        feature,
        controllerSessionId,
        message,
      })
      if (requestedRoot === '') {
        return notDelivered('', 'Not delivered: an authorization-card handoff requires the Workspace root.')
      }
      if (feature === '') {
        return notDelivered(requestedRoot, 'Not delivered: an authorization-card handoff requires the feature directory name.')
      }
      if (controllerSessionId === '') {
        return notDelivered(
          requestedRoot,
          'Not delivered: an authorization-card handoff requires an existing Portfolio Controller Session id.',
        )
      }
      try {
        const listing = await workspace.list()
        let canonical = requestedRoot
        try {
          canonical = await realpath(requestedRoot)
        } catch {
          // Fall through to the exact stored-root comparison below.
        }
        const record = listing.workspaces.find(candidate => (
          candidate.root === requestedRoot || candidate.root === canonical
        ))
        if (record === undefined) {
          return notDelivered(
            requestedRoot,
            `Not delivered: workspace-not-found: ${requestedRoot} is not a Superagent Workspace known to this plugin.`,
          )
        }
        // The click's one card goes through the same handoff queue as the
        // Domain Lead handover. It is addressed to the already-recorded
        // controller Session; this entry never ensures or creates one, and
        // writes no authority / batch / grant / ticket / run record.
        const notification = buildPortfolioHandoffNotification({
          workspace: record.root,
          workspaceTitle: record.title,
          feature,
          controllerSessionId,
          click: { decisionId: input.decisionId, version: input.version, eventId: input.eventId },
          capturedAt: new Date().toISOString(),
        })
        const enqueued = handoffNotifications.enqueue({
          target: { sessionId: controllerSessionId, kind: 'agent' },
          notification,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        const flushed = enqueued.queued
          ? await handoffNotifications.flush()
          : { delivered: [], skipped: [] }
        const delivered = flushed.delivered.find(entry => (
          entry.target.sessionId === controllerSessionId && entry.card.ver === notification.version
        ))
        if (delivered === undefined) {
          const failure = enqueued.queued
            ? flushed.skipped.find(entry => entry.key === enqueued.key)
            : undefined
          const reason = failure?.reason ?? enqueued.reason ?? 'not-delivered'
          return notDelivered(
            requestedRoot,
            `Not delivered: the authorization-card requirement handoff for ${JSON.stringify(feature)} of Workspace `
              + `${JSON.stringify(record.title)} was not delivered to the Portfolio Controller Session ${controllerSessionId} `
              + `(${reason})${failure?.error === undefined ? '' : `: ${failure.error}`}.`,
          )
        }
        return {
          status: 'handed-to-controller',
          delivered: true,
          workspace: record.root,
          workspaceTitle: record.title,
          feature,
          controllerSessionId,
          message: `Delivered the human authorization-card handoff for requirement ${JSON.stringify(feature)} of Workspace `
            + `${JSON.stringify(record.title)} to the Portfolio Controller Session ${controllerSessionId}. `
            + 'The Host issued no run grant; the controller authorizes and opens the requirement from its own Session.',
        }
      } catch (error) {
        return notDelivered(
          requestedRoot,
          `Not delivered: the authorization-card requirement handoff failed: ${errorText(error)}`,
        )
      }
    },

    async needYou(input) {
      assertController(input.agent)
      input.signal?.throwIfAborted()
      const language = hostLanguage(ctx)
      const listing = await targets(input.workspace)
      const rows: PortfolioControllerNeedYouRow[] = []
      const warnings: string[] = []
      for (const target of listing) {
        try {
          const result = await tasks.needYou({
            agent: input.agent,
            workspace: target.root,
            ...(input.owner === undefined ? {} : { owner: input.owner }),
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
              rowKind: task.rowKind,
              hint: task.hint,
              owner: task.owner,
            })
          }
        } catch (error) {
          warnings.push(`${target.root}: ${errorText(error)}`)
        }
      }
      // need_you is derived, not a stored event: an open major repair request
      // adds its approval row on every read and disappears once settled.
      const ticketRows = rows.length
      let repairRows = 0
      try {
        const ledger = await repairRequests.read()
        for (const target of listing) {
          input.signal?.throwIfAborted()
          for (const request of openMajorRepairRequests(ledger, target.root)) {
            input.signal?.throwIfAborted()
            // Only an existing, unarchived feature surfaces an approval row;
            // the ledger record itself is kept as durable history.
            if (!(await isActiveFeatureDirectory(request.workspace, request.feature))) continue
            const row = repairRequestNeedYouRow(request, language)
            if (input.owner !== undefined && row.owner !== input.owner) continue
            rows.push(row)
            repairRows += 1
          }
        }
      } catch (error) {
        warnings.push(`${repairRequestStatePath()}: ${errorText(error)}`)
      }
      const base = ticketRows === 0
        ? `No person-stage ticket across ${listing.length} Workspace(s).`
        : `${ticketRows} person-stage ticket(s) across ${listing.length} Workspace(s): `
          + rows.slice(0, ticketRows).map(row => `${row.workspace} ${row.id}`).join(', ') + '.'
      return {
        tasks: rows,
        warnings,
        message: repairRows === 0
          ? base
          : `${base} ${repairRows} open major repair request(s) need human approval and are not in any execution queue.`,
      }
    },

    async requestRepair(input) {
      assertController(input.agent)
      input.signal?.throwIfAborted()
      const requestedRoot = typeof input.workspace === 'string' ? input.workspace.trim() : ''
      if (requestedRoot === '') {
        throw new WorkspaceOperationError(
          'invalid-request',
          'requestRepair requires an explicit Workspace root; the Portfolio Controller has no cwd binding.',
        )
      }
      const listing = await targets(requestedRoot)
      const workspaceRoot = listing[0]?.root
      if (workspaceRoot === undefined) {
        throw new WorkspaceOperationError(
          'workspace-not-found',
          `workspace-not-found: ${requestedRoot} is not a Superagent Workspace known to this plugin.`,
        )
      }
      let feature: string
      try {
        feature = normalizeTaskFeature(input.feature)
      } catch (error) {
        throw new WorkspaceOperationError(
          'invalid-request',
          `requestRepair requires a valid feature directory name under .scratch/: ${errorText(error)}`,
        )
      }
      let featureInfo: Awaited<ReturnType<typeof stat>>
      try {
        featureInfo = await stat(join(workspaceRoot, '.scratch', feature))
      } catch (error) {
        if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
          throw new WorkspaceOperationError(
            'invalid-request',
            `Unknown feature ${JSON.stringify(feature)} in ${workspaceRoot}: there is no .scratch/${feature} directory. `
              + 'A repair request names an existing feature; it never invents one.',
          )
        }
        throw error
      }
      if (!featureInfo.isDirectory()) {
        throw new WorkspaceOperationError(
          'invalid-request',
          `Unknown feature ${JSON.stringify(feature)} in ${workspaceRoot}: .scratch/${feature} is not a directory.`,
        )
      }
      const task = typeof input.task === 'string' ? input.task.trim() : ''
      if (task === '') {
        throw new WorkspaceOperationError('invalid-request', 'requestRepair requires a non-empty task.')
      }
      const phenomenon = typeof input.phenomenon === 'string' ? input.phenomenon.trim() : ''
      if (phenomenon === '') {
        throw new WorkspaceOperationError(
          'invalid-request',
          'requestRepair requires a non-empty phenomenon: describe what you observed.',
        )
      }
      const outcome = await repairRequests.run(async (state) => recordRepairRequest(state, {
        workspace: workspaceRoot,
        feature,
        task,
        kind: input.kind,
        risk: input.risk,
        phenomenon,
        ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
        ...(input.suggestion === undefined ? {} : { suggestion: input.suggestion }),
        ...(input.cause === undefined ? {} : { cause: input.cause }),
        ...(input.files === undefined ? {} : { files: input.files }),
        ...(input.human === undefined ? {} : { human: input.human }),
        actor: { role: 'portfolio-controller', sessionId: String(input.agent.id) },
      }))
      // The ledger was written. Tell the installed notification observer so an
      // open major request with written text is notified once; it is
      // fire-and-forget and must never turn a recorded request into a failure.
      notifyFeatureChanged(workspaceRoot, feature)
      const approvalRequired = outcome.request.risk === 'major' && outcome.request.status === 'open'
      const needYou = approvalRequired
        ? repairRequestNeedYouRow(outcome.request, hostLanguage(ctx))
        : undefined
      const action = outcome.created ? 'Recorded' : 'Updated the open'
      const lines = [
        `${action} repair request ${outcome.request.id} for ${workspaceRoot} ${feature} ${task} `
          + `(${outcome.request.kind}, ${outcome.request.risk}, ${outcome.request.status}).`,
        'It is a suggestion for the owning Workspace Domain Lead, never an execution instruction.',
      ]
      if (approvalRequired) {
        lines.push(
          'This is a major request: it also appears as a need_you row marked needs-approval and stays out of '
            + 'every execution queue until a human explicitly approves it.',
        )
      }
      if (approvalRequired && outcome.request.human !== undefined) {
        lines.push(
          `The person is notified once with the written title and four lines (version ${outcome.request.human.version}); `
            + 'a card click is only a conversation reply and never approves or settles the request.',
        )
      } else if (approvalRequired) {
        lines.push(
          'No human notification was produced because the request carries no written title and four lines; '
            + 'rewrite it with humanTitle, humanDecide, humanWhyNow, humanRecommendation and humanHowToReply.',
        )
      }
      return {
        request: outcome.request,
        created: outcome.created,
        approvalRequired,
        ...(needYou === undefined ? {} : { needYou }),
        message: lines.join(' '),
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
              runTriggers: [...result.runTriggers],
              schedulability: result.schedulability,
              planRequired: requiredPlanTaskIds(result.taskSummaries),
              message: result.message,
            })
          } catch (error) {
            warnings.push(`${target.root} ${feature}: ${errorText(error)}`)
          }
        }
      }
      const autoSchedule = deps.autoSchedule?.()
      return {
        runs: rows,
        warnings,
        ...(autoSchedule === undefined ? {} : { autoSchedule }),
        message: (rows.length === 0
          ? `No run status across ${listing.length} Workspace(s).`
          : rows.map(row => `${row.workspace} ${row.feature}: ${row.status}`
            + `${row.stopReason === undefined ? '' : ` (${row.stopReason})`}`
            + (row.schedulability.schedulable
              || row.schedulability.reason === 'run-active'
              || row.schedulability.reason === 'archived'
              ? ''
              : ` — ${renderSchedulabilityLine(row.schedulability, hostLanguage(ctx))}`)).join('; '))
          + autoScheduleNote(autoSchedule),
      }
    },

    async authorityStatus(input) {
      assertController(input.agent)
      input.signal?.throwIfAborted()
      const state = await authorities.read()
      const authority = state.authority
      const autoSchedule = deps.autoSchedule?.()
      if (authority === undefined) {
        return {
          openDecisions: [...PORTFOLIO_RUN_AUTHORITY_OPEN_DECISIONS],
          ...(autoSchedule === undefined ? {} : { autoSchedule }),
          message: 'No Portfolio Controller run authority is recorded. The controller may start a run only for an '
            + 'item an authorized batch names. Granting the durable run authority still needs the human-only entry '
            + 'point, which is pending (command name, scope selection UI and granter are undecided).'
            + autoScheduleNote(autoSchedule),
        }
      }
      const revoked = authority.status === 'revoked'
      // The same short ids the console shows: a missing / duplicate title
      // falls back to the canonical root inside the shared formatter.
      const listing = await workspace.list()
      return {
        authority,
        openDecisions: [...PORTFOLIO_RUN_AUTHORITY_OPEN_DECISIONS],
        ...(autoSchedule === undefined ? {} : { autoSchedule }),
        message: `Portfolio Controller run authority ${authority.id} is ${authority.status}`
          + `${revoked && authority.revokedAt !== undefined ? ` at ${authority.revokedAt}` : ''}, `
          + `granted by ${authority.grantedBy} at ${authority.grantedAt}, covering `
          + `${describePortfolioRunAuthorityScope(authority.scope, listing.workspaces)}; it never expires.`
          + (revoked
            ? ' Revoking it only stops new runs; runs that already started keep running to completion.'
            : ' Inside this scope the controller may start a run without a per-run human command, according to the '
              + 'union with the authorized batch items. While this Session is idle the Host sweeps this scope for '
              + 'features that need a run (ready, awaiting integration, or awaiting a verification retry) with no '
              + 'active run and wakes the Session to schedule them automatically.')
          + autoScheduleNote(autoSchedule),
      }
    },

    async authorizeBatch(input) {
      assertController(input.agent)
      input.signal?.throwIfAborted()
      const sessionId = String(input.agent.id)
      const invocationSeq = await latestBatchInvocationSeq(ctx, sessionId)
      if (invocationSeq === undefined) {
        throw new BatchAuthorizationError(
          'human-invocation-required',
          'A batch is authorized only after the human explicitly invokes /workspace-dispatch in the Portfolio Controller Session. '
            + 'The model cannot authorize a batch on its own; ask the human to issue /workspace-dispatch.',
        )
      }
      const allReady = input.allReady === true
      const rawItems = Array.isArray(input.items) ? input.items : []
      if (allReady && rawItems.length > 0) {
        throw new BatchAuthorizationError('invalid-request', 'Pass either an items list or allReady: true, not both.')
      }
      if (!allReady && rawItems.length === 0) {
        throw new BatchAuthorizationError(
          'invalid-request',
          'A batch needs at least one (workspace, feature) item or allReady: true.',
        )
      }
      let resolved: Array<{ workspace: string; feature: string }>
      if (allReady) {
        resolved = await allReadyBatchPairs(input.agent, input.signal)
        if (resolved.length === 0) {
          throw new BatchAuthorizationError(
            'invalid-request',
            'No ready feature exists across the known Workspaces: none has a spec and a ready ticket.',
          )
        }
      } else {
        resolved = []
        const seen = new Set<string>()
        for (const [index, raw] of rawItems.entries()) {
          if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new BatchAuthorizationError(
              'invalid-request',
              `items[${index}] must be a { workspace, feature } object.`,
            )
          }
          const pair = await requireReadyBatchPair(input.agent, raw.workspace, raw.feature, input.signal)
          const key = `${pair.workspace}\u0000${pair.feature}`
          if (seen.has(key)) {
            throw new BatchAuthorizationError(
              'invalid-request',
              `items lists (${pair.workspace}, ${pair.feature}) more than once; each (workspace, feature) may appear once in a batch.`,
            )
          }
          seen.add(key)
          resolved.push(pair)
        }
      }
      const now = Date.now()
      const batch = await batches.run(async (state) => {
        sweepExpiredBatchItems(state, now)
        const consumed = state.sessions[sessionId]?.consumedInvocationSeq ?? 0
        if (invocationSeq <= consumed) {
          throw new BatchAuthorizationError(
            'human-invocation-consumed',
            'This /workspace-dispatch invocation was already consumed by a batch authorization or revoke. '
              + 'A new batch command needs a new explicit human /workspace-dispatch invocation.',
            { invocationSeq, consumedInvocationSeq: consumed },
          )
        }
        const active = (item: BatchItemRecord) => item.status === 'pending' || item.status === 'started'
        let chosen = resolved
        if (allReady) {
          chosen = resolved.filter(pair => !Object.values(state.batches).some(candidate => (
            candidate.items.some(item => active(item)
              && item.workspace === pair.workspace && item.feature === pair.feature)
          )))
          if (chosen.length === 0) {
            throw new BatchAuthorizationError(
              'invalid-request',
              'Every ready feature is already named by a pending or started batch item; nothing new to authorize.',
            )
          }
        } else {
          for (const pair of chosen) {
            const record = Object.values(state.batches).find(candidate => candidate.items.some(item => (
              active(item) && item.workspace === pair.workspace && item.feature === pair.feature
            )))
            if (record !== undefined) {
              throw new BatchAuthorizationError(
                'invalid-request',
                `(${pair.workspace}, ${pair.feature}) is already authorized by batch ${record.id}; `
                  + 'finish, revoke or let that batch expire before authorizing it again.',
                { batchId: record.id, workspace: pair.workspace, feature: pair.feature },
              )
            }
          }
        }
        const record = createBatchRecord({
          authorizedBy: sessionId,
          invocationSeq,
          allReady,
          items: chosen,
          now,
        })
        state.batches[record.id] = record
        state.sessions[sessionId] = { consumedInvocationSeq: invocationSeq }
        return record
      })
      return {
        batch,
        message: `Authorized batch ${batch.id} with ${batch.items.length} item(s): `
          + `${batch.items.map(item => `${item.workspace} ${item.feature}`).join(', ')}. `
          + 'Each item is pending until the controller opens it or its 24 hour deadline expires.',
      }
    },

    async batchStatus(input) {
      assertController(input.agent)
      input.signal?.throwIfAborted()
      await settleBatchState()
      const state = await batches.read()
      const requested = typeof input.batchId === 'string' ? input.batchId.trim() : ''
      if (requested !== '') {
        const batch = state.batches[requested]
        if (batch === undefined) {
          throw new BatchAuthorizationError(
            'batch-not-found',
            `Batch ${JSON.stringify(requested)} does not exist.`,
            { batchId: requested },
          )
        }
        return { batches: [batch], message: batchSummary(batch) }
      }
      const list = Object.values(state.batches)
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
      return {
        batches: list,
        message: list.length === 0
          ? 'No batch is recorded.'
          : list.map(batch => batchSummary(batch)).join('\n'),
      }
    },

    async advanceBatch(input) {
      assertController(input.agent)
      input.signal?.throwIfAborted()
      const batchId = typeof input.batchId === 'string' ? input.batchId.trim() : ''
      if (batchId === '') {
        throw new BatchAuthorizationError('invalid-request', 'batchId is required for batch_advance.')
      }
      await settleBatchState()
      const warnings: string[] = []
      if (deps.reviews === undefined) {
        warnings.push('The overall review state is unavailable: no review pass can be recorded.')
      }
      const now = new Date().toISOString()
      const outcome = await batches.run(async (state) => {
        const batch = state.batches[batchId]
        if (batch === undefined) {
          throw new BatchAuthorizationError(
            'batch-not-found',
            `Batch ${JSON.stringify(batchId)} does not exist.`,
            { batchId },
          )
        }
        const { newlyPassed, passed } = await markReviewPasses(batch, input.agent, now, input.signal)
        endFinishedBatches(state)
        const nextItem = batch.items.find(item => item.status === 'pending')
        return { batch, newlyPassed, passed, nextItem }
      })
      const next: PortfolioControllerNextItem | undefined = outcome.nextItem === undefined
        ? undefined
        : {
          itemId: outcome.nextItem.id,
          workspace: outcome.nextItem.workspace,
          feature: outcome.nextItem.feature,
        }
      const ended = outcome.batch.endedAt !== undefined
      const lines: string[] = []
      if (outcome.newlyPassed.length > 0) {
        lines.push(`Overall review passed for ${outcome.newlyPassed
          .map(row => `${row.workspace} ${row.feature}`).join(', ')}. Report this pass to the human.`)
      } else {
        lines.push('No newly passed overall review to report (a repeated report or advance changes nothing).')
      }
      if (next !== undefined) {
        lines.push(`Next pending ready item of batch ${batchId}: ${next.workspace} ${next.feature} (item ${next.itemId}). `
          + 'Open it with batch_open and its Task Packet plan to continue the batch.')
      } else if (ended) {
        lines.push(`Batch ${batchId} ended: no pending item remains.`)
      } else {
        lines.push(`Batch ${batchId} has no pending item to advance to.`)
      }
      return {
        batch: outcome.batch,
        newlyPassed: outcome.newlyPassed,
        passed: outcome.passed,
        ...(next === undefined ? {} : { next }),
        ended,
        warnings,
        message: lines.join(' '),
      }
    },

    async revokeBatch(input) {
      assertController(input.agent)
      input.signal?.throwIfAborted()
      const sessionId = String(input.agent.id)
      const batchId = typeof input.batchId === 'string' ? input.batchId.trim() : ''
      if (batchId === '') {
        throw new BatchAuthorizationError('invalid-request', 'batchId is required for batch_revoke.')
      }
      const invocationSeq = await latestBatchInvocationSeq(ctx, sessionId)
      if (invocationSeq === undefined) {
        throw new BatchAuthorizationError(
          'human-invocation-required',
          'A batch revoke needs an explicit human /workspace-dispatch revoke invocation in the Portfolio Controller Session.',
        )
      }
      const now = Date.now()
      const at = new Date(now).toISOString()
      const reason = typeof input.reason === 'string' && input.reason.trim() !== ''
        ? input.reason.trim()
        : 'revoked by the human'
      const outcome = await batches.run(async (state) => {
        sweepExpiredBatchItems(state, now)
        await reconcileBatchState(state)
        const batch = state.batches[batchId]
        if (batch === undefined) {
          throw new BatchAuthorizationError(
            'batch-not-found',
            `Batch ${JSON.stringify(batchId)} does not exist.`,
            { batchId },
          )
        }
        const consumed = state.sessions[sessionId]?.consumedInvocationSeq ?? 0
        if (invocationSeq <= consumed) {
          throw new BatchAuthorizationError(
            'human-invocation-consumed',
            'This /workspace-dispatch invocation was already consumed by a batch authorization or revoke. '
              + 'A new batch command needs a new explicit human /workspace-dispatch invocation.',
            { invocationSeq, consumedInvocationSeq: consumed },
          )
        }
        const revoked = revokeUnstartedBatchItems(batch, { at, reason })
        state.sessions[sessionId] = { consumedInvocationSeq: invocationSeq }
        return { batch, revoked: revoked.length }
      })
      return {
        batch: outcome.batch,
        message: `Revoked ${outcome.revoked} unstarted item(s) of batch ${batchId}; `
          + 'started runs are untouched and continue to completion.',
      }
    },

    async openBatch(input) {
      assertController(input.agent)
      input.signal?.throwIfAborted()
      const batchId = typeof input.batchId === 'string' ? input.batchId.trim() : ''
      if (batchId === '') {
        throw new BatchAuthorizationError('invalid-request', 'batchId is required for batch_open.')
      }
      await settleBatchState()
      const state = await batches.read()
      const batch = state.batches[batchId]
      if (batch === undefined) {
        throw new BatchAuthorizationError(
          'batch-not-found',
          `Batch ${JSON.stringify(batchId)} does not exist.`,
          { batchId },
        )
      }
      const selectors = input.items
      const chosen: Array<{ item: BatchItemRecord; plan: WorkspaceRunTaskPlan[] }> = []
      const skipped: string[] = []
      if (selectors === undefined) {
        for (const item of batch.items) {
          if (item.status === 'pending') chosen.push({ item, plan: [] })
          else skipped.push(`${item.workspace} ${item.feature}: ${item.status}`)
        }
      } else if (!Array.isArray(selectors)) {
        throw new BatchAuthorizationError('invalid-request', 'batch_open items must be an array when provided.')
      } else {
        const seen = new Set<string>()
        for (const selector of selectors) {
          if (selector === null || typeof selector !== 'object' || Array.isArray(selector)) {
            throw new BatchAuthorizationError(
              'invalid-request',
              'Each batch_open item must be a { workspace, feature, plan } object.',
            )
          }
          const requestedWorkspace = typeof selector.workspace === 'string' ? selector.workspace.trim() : ''
          const requestedFeature = typeof selector.feature === 'string' ? selector.feature.trim() : ''
          if (requestedWorkspace === '' || requestedFeature === '') {
            throw new BatchAuthorizationError('invalid-request', 'Each batch_open item needs a workspace and feature.')
          }
          let canonicalRoot = requestedWorkspace
          try {
            canonicalRoot = await realpath(requestedWorkspace)
          } catch {
            // An exact stored root can still match without realpath.
          }
          const item = batch.items.find(candidate => (
            (candidate.workspace === requestedWorkspace || candidate.workspace === canonicalRoot)
            && candidate.feature === requestedFeature
          ))
          if (item === undefined) {
            throw new BatchAuthorizationError(
              'batch-item-not-authorized',
              `(${requestedWorkspace}, ${requestedFeature}) is not an authorized item of batch ${batchId}. `
                + 'The controller opens only the items of the authorized batch and never crosses outside it.',
              { batchId, workspace: requestedWorkspace, feature: requestedFeature },
            )
          }
          if (seen.has(item.id)) {
            throw new BatchAuthorizationError(
              'invalid-request',
              `batch_open lists ${item.workspace} ${item.feature} more than once.`,
            )
          }
          seen.add(item.id)
          if (item.status !== 'pending') {
            skipped.push(`${item.workspace} ${item.feature}: ${item.status}`)
            continue
          }
          chosen.push({ item, plan: Array.isArray(selector.plan) ? selector.plan : [] })
        }
      }
      if (chosen.length === 0) {
        const after = await batches.read()
        return {
          batch: after.batches[batchId] ?? batch,
          message: `Batch ${batchId} has no pending item to open.`
            + (skipped.length === 0 ? '' : ` Skipped: ${skipped.join('; ')}.`),
        }
      }
      const started: string[] = []
      const failed: string[] = []
      for (const entry of chosen) {
        input.signal?.throwIfAborted()
        try {
          const fresh = await batches.read()
          const currentItem = fresh.batches[batchId]?.items.find(candidate => candidate.id === entry.item.id)
          if (currentItem === undefined || currentItem.status !== 'pending') {
            skipped.push(`${entry.item.workspace} ${entry.item.feature}: ${currentItem?.status ?? 'missing'}`)
            continue
          }
          const ready = await requireReadyBatchPair(
            input.agent,
            entry.item.workspace,
            entry.item.feature,
            input.signal,
          )
          const result = await runs.delegate({
            agent: input.agent,
            workspace: ready.workspace,
            feature: ready.feature,
            plan: entry.plan,
            ...signalOption(input.signal),
          })
          await markBatchItemStarted(batchId, entry.item.id, result)
          started.push(`${ready.workspace} ${ready.feature} (grant ${result.grantId})`)
        } catch (error) {
          await markBatchItemFailed(batchId, entry.item.id, error)
          failed.push(`${entry.item.workspace} ${entry.item.feature}: ${errorText(error)}`)
        }
      }
      const after = await batches.read()
      const current = after.batches[batchId] ?? batch
      const lines = [`Batch ${batchId}: started ${started.length} item(s).`]
      if (started.length > 0) lines.push(`Started: ${started.join('; ')}.`)
      if (failed.length > 0) lines.push(`Failed: ${failed.join('; ')}.`)
      if (skipped.length > 0) lines.push(`Skipped: ${skipped.join('; ')}.`)
      return { batch: current, message: lines.join(' ') }
    },

    async delegate(input) {
      assertController(input.agent)
      input.signal?.throwIfAborted()
      const ready = await requireReadyBatchPair(
        input.agent,
        input.workspace,
        input.feature,
        input.signal,
      )
      await requirePlanCoversCurrentFrontier(
        input.agent,
        ready.workspace,
        ready.feature,
        input.plan,
        input.signal,
      )
      const batchIdInput = typeof input.batchId === 'string' ? input.batchId.trim() : ''
      const now = Date.now()
      const authority = (await authorities.read()).authority
      const covered = runAuthorityCovers(authority, ready.workspace, ready.feature)
      // Union of the two authorization sources: the durable run authority may
      // start the run on its own; otherwise the pair must be a pending item of
      // an authorized batch. A matching pending batch item is still recorded
      // as started when both sources cover the pair, so batches stay truthful.
      const claim = covered
        ? await claimOptionalBatchItem(ready, batchIdInput, now)
        : await claimRequiredBatchItem(ready, batchIdInput, now, authority)
      try {
        const result = await runs.delegate({
          agent: input.agent,
          workspace: ready.workspace,
          feature: ready.feature,
          plan: input.plan,
          ...signalOption(input.signal),
        })
        if (claim !== undefined) await markBatchItemStarted(claim.batch.id, claim.item.id, result)
        return result
      } catch (error) {
        if (claim !== undefined) await markBatchItemFailed(claim.batch.id, claim.item.id, error)
        throw error
      }
    }
  }

  return operations
}
