/**
 * The human-only `/workspace-repair` command and the read-only repair report
 * behind it.
 *
 * Three blocks, always in this order and always all three:
 * 1. every open Portfolio Controller repair request, grouped by workspace,
 *    feature and ticket;
 * 2. the pending list: the computed `need_you` inventory (blocked and
 *    needs-decision tickets plus every derived row that waits for a person);
 * 3. the most recently settled `accepted`, `rejected` and `stale` request, each
 *    one selected in `settledAt`-descending order.
 *
 * The report is strictly read-only. It writes no ticket, no repair-request
 * record and no run state, and it carries no wall-clock timestamp, so running
 * it twice against the same inputs prints exactly the same text. Reading is
 * one reusable function (`readRepairReport`) plus one pure builder
 * (`buildRepairReport`) and one renderer (`renderRepairReport`); the
 * `/workspace-repair` skill and the `superagent_repair` read action both go
 * through it, so a Domain Lead can read the ledger and the pending list
 * when a human simply asks, not only through the command. The command is the
 * explicit entry, never the only one.
 *
 * The same `superagent_repair` tool also owns the one settle write path: the
 * bound Workspace Domain Lead may move one `open` request to `accepted`,
 * `rejected` or `stale`. That action modifies only the repair-request ledger
 * (plus the settle note and the current Session identity); it changes no
 * ticket, run or batch state, and the Portfolio Controller cannot call it.
 */

import { readFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { SkillRegistration } from '@deepseek-ai/dsh-skill'
import { localizeHostText, registerHostTool } from './host-i18n.js'
import {
  REPAIR_REQUEST_SETTLE_ROLE,
  REPAIR_REQUEST_SETTLED_STATUSES,
  RepairRequestError,
  settleRepairRequest,
} from './repair-requests.js'
import type {
  RepairRequest,
  RepairRequestSettledStatus,
  RepairRequestState,
} from './repair-requests.js'
import { isFeatureArchiveDirectoryName, isFeatureArchived } from './feature-archive.js'
import { isSameWorkspaceFeatureName } from './feature-schedulability.js'
import { stripSkillFrontmatter } from './skills.js'
import type { TaskOperations, TaskView } from './task-operations.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'

/** Human-only slash command that prints the repair report. */
export const WORKSPACE_REPAIR_SKILL_NAME = 'workspace-repair'

/** Model-facing tool that returns the repair report and settles requests. */
export const WORKSPACE_REPAIR_TOOL_NAME = 'superagent_repair'

/** Every action of the `superagent_repair` tool. */
export const WORKSPACE_REPAIR_ACTIONS = ['read', 'settle'] as const

/** One action of the `superagent_repair` tool. */
export type WorkspaceRepairAction = (typeof WORKSPACE_REPAIR_ACTIONS)[number]

/** Heading of the first block: open repair requests by workspace/feature/ticket. */
export const REPAIR_REPORT_OPEN_HEADING = '## Open repair requests'

/** Heading of the second block: blocked / needs-decision tickets and person waits. */
export const REPAIR_REPORT_PENDING_HEADING = '## Pending list'

/** Heading of the third block: the latest accepted, rejected and stale examples. */
export const REPAIR_REPORT_SETTLED_HEADING = '## Recently settled'

const REPAIR_SKILL_DESCRIPTION = 'Human command that prints the read-only repair report for the bound Workspace after the human explicitly invokes /workspace-repair: open Portfolio Controller repair requests grouped by workspace, feature and ticket, the pending list (blocked or needs-decision tickets plus every need_you row that waits for a person), and the most recently settled accepted, rejected and stale requests as examples. It never creates or changes a ticket, repair request or run state.'

/** Chinese text for the `workspace-repair` skill description. */
export const REPAIR_SKILL_DESCRIPTION_ZH = "人类命令：在人类显式调用 /workspace-repair 后，打印已绑定 Workspace 的只读修复报告：按 Workspace、feature 与票分组的 open 修复请求、待办清单（blocked 或 needs-decision 的票，以及每一行等待人的 need_you 行），以及最近结算的 accepted、rejected 与 stale 请求示例。它绝不创建或修改任何票、修复请求或 run 状态。"

const REPAIR_TOOL_DESCRIPTION = 'Read the repair report for the bound Workspace, or settle one open Portfolio Controller repair request. Action "read" (the default) returns the open repair requests grouped by workspace, feature and ticket, the pending list (blocked or needs-decision tickets plus every need_you row that waits for a person), and the most recently settled accepted, rejected and stale requests as examples. Action "settle" moves one open request to accepted, rejected or stale with a required non-empty resolution note and an optional evidence reference; it records settledAt and settledBy from the calling Session and refuses an unknown request, a request owned by another Workspace and any terminal request, because accepted, rejected and stale never reopen or convert to each other. Only the bound Workspace Domain Lead (the owning Domain Lead) may call this tool; Worker and subagent Sessions never receive it, and the Portfolio Controller cannot call it. The read action changes no ticket, request or run state, though it may clean up derived state such as stale orchestrator-failure rows on the need_you read path; the settle action modifies the repair-request ledger and changes no ticket, run or batch state.'

/** Chinese text for the `superagent_repair` tool description. */
export const REPAIR_TOOL_DESCRIPTION_ZH = "读取已绑定 Workspace 的修复报告，或结算一条 open 的总控修复请求。action \"read\"（默认）返回按 Workspace、feature 与票分组的 open 修复请求、待办清单（blocked 或 needs-decision 的票，以及每一行等待人的 need_you 行），以及最近结算的 accepted、rejected 与 stale 请求示例。action \"settle\" 把一条 open 请求结算为 accepted、rejected 或 stale，必须带非空的 resolution 结算说明，可选 reference 证据引用；它用当前 Session 身份写入 settledAt 与 settledBy，并拒绝不存在的请求、属于其它 Workspace 的请求以及任何终态请求（accepted、rejected、stale 绝不重开，也不互相转换）。只有已绑定的 Workspace 领域主责（所属领域主责）可以调用本工具；Worker 与 subagent Session 永远不会获得它，总控也不能调用。read 动作不改票、不改请求、不改 run 状态，但可能清理派生状态（如 need_you 读路径清理过期的 orchestrator-failure 行）；settle 动作会修改修复请求台账，但不改任何票、run 或批次状态。"

/** One open repair request, reduced to the fields the report prints. */
export interface RepairReportOpenRequest {
  workspace: string
  feature: string
  /** Feature-qualified Task id or the exact ticket reference the controller named. */
  task: string
  kind: string
  risk: string
  phenomenon: string
  evidence: string
  suggestion: string
  createdAt: string
}

/** One pending-list row, derived from the computed `need_you` inventory. */
export interface RepairReportPendingRow {
  /** Ticket id (`<feature>/<NN>`) or a derived non-ticket row id. */
  id: string
  feature: string
  /** Recorded execution state (`blocked`, `needs-decision`, `failed`, ...). */
  execution: string
  /** What a person must still do, when the derived row names it. */
  waitsFor?: string
}

/** One settled request used as the "recently settled" example. */
export interface RepairReportSettledExample {
  workspace: string
  feature: string
  task: string
  kind: string
  risk: string
  status: RepairRequestSettledStatus
  settledAt?: string
  resolution?: string
}

/** The three-block repair report. */
export interface RepairReport {
  /** Canonical Workspace root the report is scoped to. */
  workspace: string
  /** Open repair requests, sorted and grouped by workspace/feature/ticket. */
  open: RepairReportOpenRequest[]
  pending: {
    rows: RepairReportPendingRow[]
    /** Rows whose execution is `blocked` or `failed`. */
    blocked: number
    /** Rows whose execution is `needs-decision`. */
    needsDecision: number
    /** Any other person-stage row such as a derived orchestrator failure. */
    other: number
  }
  recent: {
    accepted?: RepairReportSettledExample
    rejected?: RepairReportSettledExample
    stale?: RepairReportSettledExample
  }
}

/** The minimal `need_you` row the report builder consumes. */
export interface RepairReportPendingInput {
  id: string
  feature: string
  execution: string
  waitsFor?: string
}

/** Input for the pure report builder. */
export interface BuildRepairReportInput {
  /** Canonical Workspace root. */
  workspace: string
  /** Computed `need_you` rows for that Workspace. */
  tickets: readonly RepairReportPendingInput[]
  /** Every ledger record; the builder filters by workspace and status. */
  requests: readonly RepairRequest[]
  /**
   * Features that still exist and are unarchived in `workspace`. Only requests
   * whose `feature` is in this set enter the open list and the recently settled
   * examples. Omitted by pure callers that pass only ledger records; the
   * read path always supplies the active set it read from disk.
   */
  activeFeatures?: ReadonlySet<string> | readonly string[]
}

/**
 * Whether one feature is still active for the repair read views: its live
 * `.scratch/<feature>` directory exists and carries no `.archive.json` marker.
 *
 * The archive marker is the sole archive fact: a cold-stored archive (whose
 * marker stays in the live directory while spec/tickets moved to
 * `.scratch/archive/<feature>/`) and a legacy marker-only archive are both
 * inactive. A deleted feature has no live directory. Directory location under
 * `.scratch/archive/` is never used to guess an archive state, and the ledger
 * itself is never touched: this only scopes a read.
 * @param workspaceRoot - canonical Workspace root.
 * @param feature - feature directory name recorded on the request.
 * @returns true only when the feature exists and is not archived.
 */
export async function isActiveRepairFeature(workspaceRoot: string, feature: string): Promise<boolean> {
  if (typeof feature !== 'string' || !isSameWorkspaceFeatureName(feature)) return false
  if (isFeatureArchiveDirectoryName(feature)) return false
  let info
  try {
    info = await stat(join(workspaceRoot, '.scratch', feature))
  } catch {
    return false
  }
  if (!info.isDirectory()) return false
  try {
    return !(await isFeatureArchived(workspaceRoot, feature))
  } catch {
    return false
  }
}

/**
 * Resolve the subset of `features` that is still active in `workspaceRoot`.
 * Only the named features are probed, so a report never scans every feature
 * directory. An unreadable or deleted feature is excluded (fail closed): the
 * read views only show requests whose feature is provably live and unarchived.
 * @param workspaceRoot - canonical Workspace root.
 * @param features - feature names named by ledger records being read.
 * @returns the names that exist and carry no archive marker.
 */
export async function activeRepairFeatures(
  workspaceRoot: string,
  features: Iterable<string>,
): Promise<Set<string>> {
  const active = new Set<string>()
  const unique = [...new Set(features)]
  await Promise.all(unique.map(async (feature) => {
    if (await isActiveRepairFeature(workspaceRoot, feature)) active.add(feature)
  }))
  return active
}

/** Runtime seams the read-only report needs. */
export interface RepairReportDeps {
  /** The same computed `need_you` scan the panel, controller and wake-up use. */
  tasks: Pick<TaskOperations, 'needYou'>
  /** The repair-request ledger; reading never creates the file. */
  repairRequests: { read(): Promise<RepairRequestState> }
}

/** Runtime seams the `superagent_repair` tool needs for both actions. */
export interface WorkspaceRepairDeps extends RepairReportDeps {
  /**
   * The Workspace binding; only the bound Domain Lead may settle. The panel's
   * approve / reject command lists the Workspace records to resolve the owning
   * Domain Lead of a request it is about to settle.
   */
  workspace: Pick<WorkspaceOperations, 'requireBoundMain' | 'list'>
  /** The repair-request ledger; `run` is the settle write seam. */
  repairRequests: {
    read(): Promise<RepairRequestState>
    run<T>(mutate: (state: RepairRequestState) => Promise<T>): Promise<T>
  }
  /**
   * Optional test-only hook called after a settle has been written. It must
   * not throw; even when it does, the settle still succeeds and only a
   * readable warning is logged. Production installs no notifier at all:
   * `SUPERAGENT_REPAIR_SETTLED` is pure information and is never sent, never
   * wakes an Agent and never enters the model context.
   */
  notifySettled?: (request: RepairRequest) => Promise<unknown>
  /** Readable logger for a notification failure that escaped the test hook. */
  warn?: (message: string, detail?: unknown) => void
}

/** Input for one settle write through the `superagent_repair` tool. */
export interface SettleWorkspaceRepairRequestInput {
  /** The calling Agent; it must be the bound Workspace Domain Lead. */
  agent: Agent
  /** Id of the open request to settle. */
  requestId: string
  /** accepted / rejected / stale. */
  status: string
  /** Non-empty resolution note recorded as the settle note. */
  resolution: string
  /** Optional evidence reference (path, commit or link). */
  reference?: string
  signal?: AbortSignal
  now?: number
}

/** Input for one human approve / reject decision submitted from the panel. */
export interface SettleRepairRequestFromPanelInput {
  /** Id of the open request to settle. */
  requestId: string
  /** `accepted` (approve) or `rejected` (reject); only these two are offered. */
  status: string
  /** Non-empty resolution note recorded with the settle. */
  resolution: string
  /** Optional clock seam for deterministic tests. */
  now?: number
}

/** Input for one repair-report read. */
export interface ReadRepairReportInput {
  /** The calling Agent; `need_you` resolves its bound Workspace. */
  agent: Agent
  signal?: AbortSignal
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

function sortedOpenRequests(
  workspace: string,
  requests: readonly RepairRequest[],
): RepairReportOpenRequest[] {
  return requests
    .filter(request => request.status === 'open' && request.workspace === workspace)
    .map((request): RepairReportOpenRequest => ({
      workspace: request.workspace,
      feature: request.feature,
      task: request.task,
      kind: request.kind,
      risk: request.risk,
      phenomenon: request.phenomenon,
      evidence: request.evidence,
      suggestion: request.suggestion,
      createdAt: request.createdAt,
    }))
    .sort((left, right) => (
      left.workspace.localeCompare(right.workspace)
      || left.feature.localeCompare(right.feature)
      || left.task.localeCompare(right.task)
      || left.kind.localeCompare(right.kind)
      || left.createdAt.localeCompare(right.createdAt)
    ))
}

function sortedPendingRows(tickets: readonly RepairReportPendingInput[]): RepairReportPendingRow[] {
  return tickets
    .map((ticket): RepairReportPendingRow => ({
      id: ticket.id,
      feature: ticket.feature,
      execution: ticket.execution,
      ...(ticket.waitsFor === undefined ? {} : { waitsFor: ticket.waitsFor }),
    }))
    .sort((left, right) => (
      left.feature.localeCompare(right.feature) || left.id.localeCompare(right.id)
    ))
}

function settledExample(request: RepairRequest): RepairReportSettledExample {
  if (request.status === 'open') {
    throw new Error(`superagent-workbench: repair request ${request.id} is open and cannot be a settled example`)
  }
  return {
    workspace: request.workspace,
    feature: request.feature,
    task: request.task,
    kind: request.kind,
    risk: request.risk,
    status: request.status,
    ...(request.settledAt === undefined ? {} : { settledAt: request.settledAt }),
    ...(request.resolution === undefined ? {} : { resolution: request.resolution }),
  }
}

/**
 * Select the most recently settled request of one terminal status. Sorting is
 * `settledAt`-descending (ties fall back to the stable request id), so the
 * first row is always the latest and the block never depends on ledger order.
 * @param workspace - canonical Workspace root the report is scoped to.
 * @param requests - every ledger record.
 * @param status - accepted, rejected or stale.
 * @returns the latest settled example, or undefined when none exists.
 */
function latestSettled(
  workspace: string,
  requests: readonly RepairRequest[],
  status: RepairRequestSettledStatus,
): RepairReportSettledExample | undefined {
  const eligible = requests
    .filter(request => request.status === status && request.workspace === workspace)
    .slice()
    .sort((left, right) => {
      const leftTime = left.settledAt ?? left.createdAt
      const rightTime = right.settledAt ?? right.createdAt
      return rightTime.localeCompare(leftTime) || right.id.localeCompare(left.id)
    })
  const latest = eligible[0]
  return latest === undefined ? undefined : settledExample(latest)
}

/**
 * Build the deterministic three-block report from already-read inputs. Pure:
 * it takes no clock, writes nothing and returns a stable order for stable
 * inputs.
 * @param input - the Workspace root, its computed `need_you` rows and the ledger records.
 * @returns the grouped open requests, the pending summary and the settled examples.
 */
export function buildRepairReport(input: BuildRepairReportInput): RepairReport {
  const rows = sortedPendingRows(input.tickets)
  const active = input.activeFeatures === undefined ? undefined : new Set(input.activeFeatures)
  const requests = active === undefined
    ? input.requests
    : input.requests.filter(request => active.has(request.feature))
  const accepted = latestSettled(input.workspace, requests, 'accepted')
  const rejected = latestSettled(input.workspace, requests, 'rejected')
  const stale = latestSettled(input.workspace, requests, 'stale')
  return {
    workspace: input.workspace,
    open: sortedOpenRequests(input.workspace, requests),
    pending: {
      rows,
      blocked: rows.filter(row => row.execution === 'blocked' || row.execution === 'failed').length,
      needsDecision: rows.filter(row => row.execution === 'needs-decision').length,
      other: rows.filter(row => row.execution !== 'blocked'
        && row.execution !== 'failed'
        && row.execution !== 'needs-decision').length,
    },
    recent: {
      ...(accepted === undefined ? {} : { accepted }),
      ...(rejected === undefined ? {} : { rejected }),
      ...(stale === undefined ? {} : { stale }),
    },
  }
}

/**
 * Read the repair ledger and the pending list and build the report. Read-only:
 * the ledger is only read, and the pending list is the same computed `need_you`
 * query every other read path uses.
 * @param deps - the `need_you` scan and the repair-request ledger.
 * @param input - the calling Agent and its cancellation signal.
 * @returns the report for the Agent's bound Workspace.
 */
export async function readRepairReport(
  deps: RepairReportDeps,
  input: ReadRepairReportInput,
): Promise<RepairReport> {
  const [needYou, state] = await Promise.all([
    deps.tasks.needYou({
      agent: input.agent,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    }),
    deps.repairRequests.read(),
  ])
  const requests = Object.values(state.requests)
  // Only requests of features that still exist and carry no archive marker
  // enter the open list or the recently settled examples. Archived and
  // deleted features stay in the ledger untouched; this is a read filter.
  const activeFeatures = await activeRepairFeatures(
    needYou.workspace,
    requests.filter(request => request.workspace === needYou.workspace).map(request => request.feature),
  )
  return buildRepairReport({
    workspace: needYou.workspace,
    tickets: needYou.tasks.map((task: TaskView): RepairReportPendingInput => ({
      id: task.id,
      feature: task.feature,
      execution: task.execution,
      ...(task.waitsFor === undefined ? {} : { waitsFor: task.waitsFor }),
    })),
    requests,
    activeFeatures,
  })
}

/** One resolved settle write: the acting Domain Lead and its Workspace facts. */
interface SettleRepairRequestWrite {
  requestId: string
  status: string
  resolution: string
  reference?: string
  now?: number
  /** Canonical Workspace root the owning Domain Lead is bound to. */
  workspaceRoot: string
  /** The Workspace record's recorded Domain Lead Session id. */
  planningSessionId: string | undefined
  /** Session id recorded as `settledBy`. */
  sessionId: string
}

/**
 * The one settle write: validate the input, move the open request through
 * `settleRepairRequest`, and notify the Portfolio Controller best effort.
 *
 * Both the Domain Lead's `superagent_repair` settle action and the panel's
 * approve / reject command end here, so the two entries write exactly the same
 * ledger transition (accepted / rejected plus the resolution) and emit the
 * same reverse notification.
 * @param deps - the repair-request ledger and the optional notification seam.
 * @param input - the request, terminal status, note and acting Domain Lead.
 * @returns the settled request.
 */
async function settleWorkspaceRepairRequestAs(
  deps: WorkspaceRepairDeps,
  input: SettleRepairRequestWrite,
): Promise<RepairRequest> {
  const id = typeof input.requestId === 'string' ? input.requestId.trim() : ''
  if (id === '') {
    throw new RepairRequestError('invalid-request', 'requestId must be a non-empty repair-request id.')
  }
  const resolution = typeof input.resolution === 'string' ? input.resolution.trim() : ''
  if (resolution === '') {
    throw new RepairRequestError(
      'invalid-request',
      'resolution must be a non-empty settle note; the Domain Lead records why the request was accepted, rejected or marked stale.',
    )
  }
  const settled = await deps.repairRequests.run(async (state) => {
    const existing = state.requests[id]
    if (existing !== undefined && existing.workspace !== input.workspaceRoot) {
      throw new RepairRequestError(
        'wrong-workspace-planning-session',
        `Repair request ${id} belongs to Workspace ${existing.workspace}, not ${input.workspaceRoot}; `
          + 'only the owning Workspace Domain Lead may settle it.',
        { workspace: existing.workspace, boundWorkspace: input.workspaceRoot },
      )
    }
    return settleRepairRequest(state, {
      id,
      status: input.status,
      actor: { role: REPAIR_REQUEST_SETTLE_ROLE, sessionId: input.sessionId },
      workspaceMainSessionId: input.planningSessionId,
      resolution,
      ...(input.reference === undefined ? {} : { reference: input.reference }),
      ...(input.now === undefined ? {} : { now: input.now }),
    })
  })
  // The terminal ledger write above is the settle. Production installs no
  // notification hook: settling is pure information the Host has already
  // handled (no send, no wake, no context). An injected test hook stays best
  // effort and never turns the settled write into a failed tool call.
  if (deps.notifySettled !== undefined) {
    try {
      await deps.notifySettled(settled)
    } catch (error) {
      deps.warn?.(
        `superagent: notifying the Portfolio Controller after settling repair request ${settled.id} failed`,
        error,
      )
    }
  }
  return settled
}

/**
 * Settle one open repair request through the one write path the tool exposes.
 *
 * The caller must be the bound Workspace Domain Lead: `requireBoundMain`
 * resolves the Workspace from the Session's working directory and verifies the
 * record's `planningSessionId`. A request that belongs to a different Workspace is
 * refused even when the same Session id is the Domain Lead elsewhere. The
 * ledger read-modify-write is serialized by `RepairRequestStore.run`, so a
 * refusal leaves the file untouched.
 * @param deps - the Workspace binding and the repair-request ledger.
 * @param input - the caller, the request id, the terminal status and the note.
 * @returns the settled request.
 */
export async function settleWorkspaceRepairRequest(
  deps: WorkspaceRepairDeps,
  input: SettleWorkspaceRepairRequestInput,
): Promise<RepairRequest> {
  const bound = await deps.workspace.requireBoundMain({
    agent: input.agent,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
  return await settleWorkspaceRepairRequestAs(deps, {
    requestId: input.requestId,
    status: input.status,
    resolution: input.resolution,
    ...(input.reference === undefined ? {} : { reference: input.reference }),
    ...(input.now === undefined ? {} : { now: input.now }),
    workspaceRoot: bound.workspace.root,
    planningSessionId: bound.workspace.planningSessionId,
    sessionId: String(input.agent.id),
  })
}

/**
 * Settle one open repair request from the panel's human approve / reject
 * control. It is the same write as the `superagent_repair` settle action —
 * `settleWorkspaceRepairRequestAs` above owns the ledger transition and the
 * reverse notification — but the actor is resolved from the Workspace record
 * of the request rather than from the calling Session's working directory,
 * because the panel may be open in the Portfolio Controller Session (which is
 * never bound to a Workspace) or in the owning Domain Lead Session.
 *
 * Only the panel's two human decisions are accepted here: `accepted` and
 * `rejected`. `stale` stays on the Domain Lead tool. The recorded `settledBy`
 * is the Workspace record's `planningSessionId`, the only actor the ledger
 * calls the owning Domain Lead; a Workspace with no recorded Domain Lead is
 * refused readably. An empty resolution is refused before any ledger write.
 * @param deps - the Workspace listing, repair-request ledger and notifier.
 * @param input - the request id, accepted / rejected decision and note.
 * @returns the settled request.
 */
export async function settleRepairRequestFromPanel(
  deps: WorkspaceRepairDeps,
  input: SettleRepairRequestFromPanelInput,
): Promise<RepairRequest> {
  const id = typeof input.requestId === 'string' ? input.requestId.trim() : ''
  if (id === '') {
    throw new RepairRequestError('invalid-request', 'requestId must be a non-empty repair-request id.')
  }
  const status = typeof input.status === 'string' ? input.status.trim() : ''
  if (status !== 'accepted' && status !== 'rejected') {
    throw new RepairRequestError(
      'invalid-request',
      'The panel approve / reject control settles a repair request only as accepted or rejected; '
        + 'use superagent_repair settle for stale.',
    )
  }
  const resolution = typeof input.resolution === 'string' ? input.resolution.trim() : ''
  if (resolution === '') {
    throw new RepairRequestError(
      'invalid-request',
      'resolution must be a non-empty settle note; the Domain Lead records why the request was accepted, rejected or marked stale.',
    )
  }
  const state = await deps.repairRequests.read()
  const existing = state.requests[id]
  if (existing === undefined) {
    throw new RepairRequestError('request-not-found', `No repair request ${JSON.stringify(id)} is recorded.`)
  }
  const listing = await deps.workspace.list()
  const workspace = listing.workspaces.find(candidate => candidate.root === existing.workspace)
  if (workspace === undefined) {
    throw new RepairRequestError(
      'wrong-workspace-planning-session',
      `Repair request ${id} belongs to Workspace ${existing.workspace}, which is not a known Workspace record; `
        + 'only the owning Workspace Domain Lead may settle it.',
      { workspace: existing.workspace },
    )
  }
  const planningSessionId = typeof workspace.planningSessionId === 'string'
    ? workspace.planningSessionId.trim()
    : ''
  if (planningSessionId === '') {
    throw new RepairRequestError(
      'wrong-workspace-planning-session',
      `Workspace ${existing.workspace} has no recorded Domain Lead Session, so its repair requests cannot be settled.`,
      { workspace: existing.workspace },
    )
  }
  return await settleWorkspaceRepairRequestAs(deps, {
    requestId: id,
    status,
    resolution,
    ...(input.now === undefined ? {} : { now: input.now }),
    workspaceRoot: existing.workspace,
    planningSessionId,
    sessionId: planningSessionId,
  })
}

function settledLine(example: RepairReportSettledExample | undefined): string {
  if (example === undefined) return 'none recorded'
  const settledAt = example.settledAt === undefined || example.settledAt === ''
    ? 'unknown'
    : example.settledAt
  const resolution = example.resolution === undefined || oneLine(example.resolution) === ''
    ? '(no resolution note)'
    : oneLine(example.resolution)
  return `${example.workspace}/${example.task} | ${example.kind} | ${example.risk} | settled ${settledAt} | ${resolution}`
}

/**
 * Render the report as the exact text the command prints. Deterministic: no
 * timestamp, no locale-dependent formatting and one fixed line shape per row.
 * @param report - the built report.
 * @returns the three-block text, newline-terminated.
 */
export function renderRepairReport(report: RepairReport): string {
  const lines: string[] = [`Workspace repair report: ${report.workspace}`, '']

  lines.push(`${REPAIR_REPORT_OPEN_HEADING} (${report.open.length})`, '')
  if (report.open.length === 0) {
    lines.push('No open repair request.')
  } else {
    let workspace = ''
    let feature = ''
    for (const request of report.open) {
      if (request.workspace !== workspace) {
        workspace = request.workspace
        feature = ''
        lines.push(workspace)
      }
      if (request.feature !== feature) {
        feature = request.feature
        lines.push(`  ${feature}`)
      }
      lines.push(`    ${request.task} | ${request.kind} | ${request.risk} | opened ${oneLine(request.createdAt)}`)
      lines.push(`      phenomenon: ${oneLine(request.phenomenon)}`)
      if (oneLine(request.evidence) !== '') lines.push(`      evidence: ${oneLine(request.evidence)}`)
      if (oneLine(request.suggestion) !== '') lines.push(`      suggestion: ${oneLine(request.suggestion)}`)
    }
  }

  lines.push('', `${REPAIR_REPORT_PENDING_HEADING} (${report.pending.rows.length})`, '')
  if (report.pending.rows.length === 0) {
    lines.push('No blocked or needs-decision ticket and no need_you row waits for a person.')
  } else {
    const counts = [
      `${report.pending.blocked} blocked`,
      `${report.pending.needsDecision} needs-decision`,
    ]
    if (report.pending.other > 0) counts.push(`${report.pending.other} other person row(s)`)
    lines.push(`${counts.join(', ')}.`)
    for (const row of report.pending.rows) {
      lines.push(`- ${row.id} (${row.feature}) | ${row.execution} | waits for ${row.waitsFor ?? 'a person'}`)
    }
  }

  lines.push('', REPAIR_REPORT_SETTLED_HEADING, '')
  lines.push(`accepted: ${settledLine(report.recent.accepted)}`)
  lines.push(`rejected: ${settledLine(report.recent.rejected)}`)
  lines.push(`stale: ${settledLine(report.recent.stale)}`)

  return `${lines.join('\n')}\n`
}

/**
 * Build the packaged repair-skill registration from an explicit asset body.
 * The registration is always human-invocable and never model-invocable: the
 * model must not print a repair report on its own, and Workers never receive
 * the skill.
 * @param input - asset path, asset text and the already-localized description.
 * @returns the registration accepted by `ctx.skills.register()`.
 */
export function workspaceRepairSkillRegistration(input: {
  /** Absolute path of the packaged asset. */
  path: string
  /** Raw asset text, frontmatter included. */
  content: string
  /** Description in the activation language. */
  description: string
}): SkillRegistration {
  return {
    name: WORKSPACE_REPAIR_SKILL_NAME,
    description: input.description,
    source: 'runtime',
    provider: 'dsh-superagent-workbench',
    path: input.path,
    resourceBase: { kind: 'directory', path: dirname(input.path) },
    content: stripSkillFrontmatter(input.content).trimEnd(),
    invocation: {
      modelInvocable: false,
      userInvocable: true,
    },
  }
}

/**
 * Register the packaged `workspace-repair` skill for the plugin's lifetime.
 * @param ctx - real DSH Host context carrying the skill registry.
 */
export function registerWorkspaceRepairSkill(ctx: Context): void {
  const path = fileURLToPath(new URL('../assets/skills/workspace-repair.md', import.meta.url))
  ctx.skills.register(workspaceRepairSkillRegistration({
    path,
    content: readFileSync(path, 'utf8'),
    description: localizeHostText(ctx, REPAIR_SKILL_DESCRIPTION, REPAIR_SKILL_DESCRIPTION_ZH),
  }))
}

const REPAIR_SETTLED_REQUEST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    workspace: { type: 'string', required: true },
    feature: { type: 'string', required: true },
    task: { type: 'string', required: true },
    kind: { type: 'string', required: true },
    risk: { type: 'string', required: true },
    status: { type: 'string', required: true },
    phenomenon: { type: 'string', required: true },
    evidence: { type: 'string', required: true },
    suggestion: { type: 'string', required: true },
    createdAt: { type: 'string', required: true },
    requestedBy: { type: 'string', required: true },
    cause: { type: 'string' },
    files: { type: 'array', items: { type: 'string' } },
    convertedTo: { type: 'string' },
    settledAt: { type: 'string' },
    settledBy: { type: 'string' },
    resolution: { type: 'string' },
    reference: { type: 'string' },
  },
} as const

const REPAIR_TOOL_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', required: true, description: 'read or settle.' },
    workspaceRoot: { type: 'string', required: true, description: 'Canonical Workspace root the call is scoped to.' },
    message: { type: 'string', required: true, description: 'Human-readable result of the action.' },
    report: { type: 'string', description: 'The exact three-block report text returned by read.' },
    openRequests: { type: 'integer', description: 'Number of open repair requests in the read report.' },
    pendingRows: { type: 'integer', description: 'Number of pending-list rows in the read report.' },
    request: REPAIR_SETTLED_REQUEST_SCHEMA,
  },
} as const

/**
 * Register the `superagent_repair` tool for the bound Workspace Domain Lead.
 * The read action is the shared read path: a Domain Lead can read the
 * ledger and pending list when a human simply asks, without the explicit
 * command. The settle action is the one write path: it moves an open request to
 * accepted / rejected / stale and is refused for every other role.
 * @param ctx - real DSH Host context.
 * @param deps - the Workspace binding, the `need_you` scan and the ledger.
 */
export function registerWorkspaceRepairTools(ctx: Context, deps: WorkspaceRepairDeps): WorkspaceRepairDeps {
  // Settling is a pure informational change: the Host has already handled it,
  // so production installs no notifier. Nothing is sent, no Agent is woken and
  // nothing enters the model context; the settled ledger stays queryable. The
  // optional `notifySettled` seam remains only as an injected test hook.
  const settleDeps: WorkspaceRepairDeps = { ...deps }
  registerHostTool(ctx, defineTool({
    name: WORKSPACE_REPAIR_TOOL_NAME,
    description: localizeHostText(ctx, REPAIR_TOOL_DESCRIPTION, REPAIR_TOOL_DESCRIPTION_ZH),
    isConcurrencySafe: () => false,
    parameters: {
      action: {
        type: 'string',
        enum: WORKSPACE_REPAIR_ACTIONS,
        description: localizeHostText(ctx, 'Action to perform: "read" (the default) returns the three-block repair report; "settle" closes one open repair request as accepted, rejected or stale.', "要执行的动作：\"read\"（默认）返回三段式修复报告；\"settle\" 把一条 open 修复请求结算为 accepted、rejected 或 stale。"),
      },
      requestId: {
        type: 'string',
        description: localizeHostText(ctx, 'Id of the repair request to settle. Required for the settle action.', "要结算的修复请求 id。settle 动作必填。"),
      },
      status: {
        type: 'string',
        enum: REPAIR_REQUEST_SETTLED_STATUSES,
        description: localizeHostText(ctx, 'Target status for settle: accepted, rejected or stale. A terminal request never reopens or converts to another status.', "settle 的目标状态：accepted、rejected 或 stale。终态请求绝不重开，也不转换为其它状态。"),
      },
      resolution: {
        type: 'string',
        description: localizeHostText(ctx, 'Non-empty resolution note recorded with the settle. Required for the settle action.', "结算时记录的非空说明。settle 动作必填且不能为空。"),
      },
      reference: {
        type: 'string',
        description: localizeHostText(ctx, 'Optional evidence reference (path, commit or link) recorded with the settle note.', "可选证据引用（路径、commit 或链接），随结算说明一起记录。"),
      },
    },
    output: {
      schema: REPAIR_TOOL_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.report ?? value.message }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error('superagent_repair requires the bound Workspace Domain Lead as its caller.')
      }
      const action = args.action ?? 'read'
      if (action === 'settle') {
        const request = await settleWorkspaceRepairRequest(settleDeps, {
          agent: exec.agent,
          requestId: args.requestId ?? '',
          status: args.status ?? '',
          resolution: args.resolution ?? '',
          ...(args.reference === undefined ? {} : { reference: args.reference }),
          ...(exec.signal === undefined ? {} : { signal: exec.signal }),
        })
        return {
          action: 'settle',
          workspaceRoot: request.workspace,
          message: `Settled repair request ${request.id} as ${request.status} with resolution ${JSON.stringify(request.resolution ?? '')}.`,
          request,
        }
      }
      const report = await readRepairReport(deps, { agent: exec.agent, signal: exec.signal })
      return {
        action: 'read',
        workspaceRoot: report.workspace,
        message: `${report.open.length} open repair request(s), ${report.pending.rows.length} pending row(s).`,
        report: renderRepairReport(report),
        openRequests: report.open.length,
        pendingRows: report.pending.rows.length,
      }
    },
  }))

  guardToolFromWorkers(ctx, {
    toolName: WORKSPACE_REPAIR_TOOL_NAME,
    denialReason: 'Worker and subagent Sessions never receive the repair report or the settle action; only the bound Workspace Domain Lead can read and settle repair requests.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_REPAIR_FORBIDDEN' },
  })
  // The effective deps carry the wired reverse notifier. The panel's
  // approve / reject command reuses them, so a human settle notifies the
  // Portfolio Controller through the same notifier and journal as the tool.
  return settleDeps
}
