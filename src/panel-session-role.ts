/**
 * Resolve one Session's panel role from the Host's durable records.
 *
 * Every role is a durable record, never a Client claim:
 *
 *  - controller: the exact Session id in `portfolio-controller.json`;
 *  - domain-lead: the one Workspace record whose `planningSessionId` is this
 *    Session (the 1:1 binding; an ambiguous legacy state grants no role);
 *  - orchestrator: a `run-grants.json` grant's `orchestrator`;
 *  - worker: a `runs.json` run task's `lastWorker`;
 *  - other: none of the above.
 *
 * The precedence is controller, domain-lead, orchestrator, worker, other: the
 * controller record always wins, and a Session that is both a Domain Lead and
 * a Worker stays a Domain Lead. This reads only the existing records and
 * nothing is written. An unreadable optional role record (a missing or invalid
 * run grant / run state file) never grants a role; the other records still
 * decide.
 */

import type { WorkspacePanelSessionRole } from './panel-read-contract.js'
import { uniqueBoundWorkspace } from './domain-lead-binding.js'
import { isPortfolioControllerSession } from './portfolio-controller.js'
import { RunGrantStore } from './run-grant.js'
import type { RunGrantRecord } from './run-grant.js'
import { WorkspaceRunStore } from './workspace-run.js'
import type { WorkspaceRunRecord, WorkspaceRunTaskState } from './workspace-run.js'

/** The narrow Workspace facts the role decision needs. */
export interface PanelSessionWorkspace {
  readonly planningSessionId?: string
}

/** The durable grant and run record of an orchestrator Session. */
export interface PanelSessionOrchestrator {
  readonly grant: RunGrantRecord
  /** The run record the grant authorized, when the run has been recorded. */
  readonly run?: WorkspaceRunRecord
}

/** The durable run task that names this Session as its last Worker. */
export interface PanelSessionWorker {
  readonly run: WorkspaceRunRecord
  /** The Task view id (`<feature>/<number>`) of the task that ran in this Session. */
  readonly taskId: string
  readonly task: WorkspaceRunTaskState
}

/** The role plus the durable evidence the role-specific workbench view reuses. */
export interface PanelSessionRoleContext {
  readonly role: WorkspacePanelSessionRole
  /** Present when the role is `orchestrator`. */
  readonly orchestrator?: PanelSessionOrchestrator
  /** Present when the role is `worker`. */
  readonly worker?: PanelSessionWorker
}

interface PanelRunGrantState {
  readonly grants: Record<string, RunGrantRecord>
}

interface PanelRunState {
  readonly runs: Record<string, WorkspaceRunRecord>
}

async function readGrants(): Promise<RunGrantRecord[]> {
  try {
    const state = await new RunGrantStore().read() as PanelRunGrantState
    return Object.values(state.grants)
  } catch {
    // An unreadable grant record cannot name an orchestrator.
    return []
  }
}

async function readRuns(): Promise<WorkspaceRunRecord[]> {
  try {
    const state = await new WorkspaceRunStore().read() as PanelRunState
    return Object.values(state.runs)
  } catch {
    // An unreadable run record cannot name a Worker.
    return []
  }
}

function timeOf(value: string | undefined): number {
  const time = typeof value === 'string' ? Date.parse(value) : Number.NaN
  return Number.isFinite(time) ? time : 0
}

/**
 * Pick the grant that best represents an orchestrator Session's current run:
 * a started grant first, then an issued one, then the newest record of any
 * status; ties break by the latest start / issue time.
 */
function pickOrchestratorGrant(grants: readonly RunGrantRecord[]): RunGrantRecord {
  const started = grants.filter(grant => grant.status === 'started')
  const issued = grants.filter(grant => grant.status === 'issued')
  const pool = started.length > 0 ? started : issued.length > 0 ? issued : [...grants]
  return [...pool].sort((left, right) => (
    Math.max(timeOf(right.startedAt), timeOf(right.issuedAt))
      - Math.max(timeOf(left.startedAt), timeOf(left.issuedAt))
  ))[0] as RunGrantRecord
}

/**
 * Find the run record a grant authorized. The grant id is the exact binding
 * when the run record kept it; a legacy record without `grantId` still
 * matches by the grant's Workspace root and feature.
 */
function pickRunForGrant(
  runs: readonly WorkspaceRunRecord[],
  grant: RunGrantRecord,
): WorkspaceRunRecord | undefined {
  const candidates = runs.filter(run => (
    run.workspace === grant.workspace && run.feature === grant.feature
  ))
  const exact = candidates.filter(run => run.grantId === grant.id)
  const pool = exact.length > 0 ? exact : candidates
  return [...pool].sort((left, right) => timeOf(right.updatedAt) - timeOf(left.updatedAt))[0]
}

/**
 * Resolve the role of one Session plus the durable evidence its view needs.
 * @param sessionId - the Session the panel read belongs to.
 * @param workspaces - the known Workspace summaries (their `planningSessionId`).
 * @returns the role and, for an orchestrator / Worker, its durable record.
 */
export async function resolveWorkspacePanelSessionRoleContext(
  sessionId: string,
  workspaces: readonly PanelSessionWorkspace[],
): Promise<PanelSessionRoleContext> {
  if (typeof sessionId !== 'string' || sessionId === '') return { role: 'other' }
  // The durable controller record wins when a Workspace, grant or run record
  // happens to name the same Session: the controller is never Workspace-bound.
  if (await isPortfolioControllerSession(sessionId)) return { role: 'controller' }
  // The Domain Lead role needs the one Workspace the 1:1 invariant binds to
  // this Session. `uniqueBoundWorkspace` never falls back to the first match,
  // so a legacy double binding cannot make the panel show a guessed Workspace.
  if (uniqueBoundWorkspace(workspaces, sessionId) !== undefined) return { role: 'domain-lead' }

  const [grants, runs] = await Promise.all([readGrants(), readRuns()])
  const orchestratorGrants = grants.filter(grant => grant.orchestrator === sessionId)
  if (orchestratorGrants.length > 0) {
    const grant = pickOrchestratorGrant(orchestratorGrants)
    const run = pickRunForGrant(runs, grant)
    return { role: 'orchestrator', orchestrator: { grant, ...(run === undefined ? {} : { run }) } }
  }

  const worker = findWorkerTaskFor(runs, sessionId)
  if (worker !== undefined) return { role: 'worker', worker }
  return { role: 'other' }
}

/** Find the run task whose durable `lastWorker` is exactly this Session. */
function findWorkerTaskFor(
  runs: readonly WorkspaceRunRecord[],
  sessionId: string,
): PanelSessionWorker | undefined {
  const ordered = [...runs].sort((left, right) => timeOf(right.updatedAt) - timeOf(left.updatedAt))
  for (const run of ordered) {
    const entries = Object.entries(run.tasks ?? {})
      .filter(([, task]) => task.lastWorker === sessionId)
      .sort(([left], [right]) => left.localeCompare(right))
    for (const [key, task] of entries) {
      return { run, taskId: task.taskId === '' ? key : task.taskId, task }
    }
  }
  return undefined
}

/**
 * Resolve only the role of one Session for the panel's scoped reads.
 * @param sessionId - the Session the panel read belongs to.
 * @param workspaces - the known Workspace summaries (their `planningSessionId`).
 * @returns the Session's panel role.
 */
export async function resolveWorkspacePanelSessionRole(
  sessionId: string,
  workspaces: readonly PanelSessionWorkspace[],
): Promise<WorkspacePanelSessionRole> {
  return (await resolveWorkspacePanelSessionRoleContext(sessionId, workspaces)).role
}
