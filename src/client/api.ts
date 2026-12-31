/**
 * Browser-side Workspace operations.
 *
 * The panel never reads the filesystem or computes Workspace facts. Writes and
 * `init-claim` send a small JSON request to the Host session command through
 * the official Client `remote.commands` service and parse the command's JSON
 * text result; read-only overview/init-status/need-you requests, including
 * the notification reads notify-status and notify-quiet-hours, may instead use
 * the Host's read-only HTTP route and fall back to that same command. The
 * controller Feishu binding management actions (controller-feishu-binding-*)
 * only ever use that session command: they have no read-only route.
 */

import type { FeatureSchedulability } from '../feature-schedulability.js'
import type { WorkspaceVerifyVisibility } from '../workspace-verify-config.js'
import type { ClientCommandsRemote } from './types.js'
import { readWorkspaceControllerSession, readWorkspacePanel } from './remote-read.js'
import type { WorkspaceReadTransport } from './remote-read.js'
import type { FeatureFlag, FeatureStage, FeatureStateCounts, FeatureStateTask } from '../feature-state.js'
import type {
  InitClaimResult,
  InitRange,
  InitSelectResult,
  InitStatusResult,
} from '../init-contract.js'
import { decodeWorkspaceCommandError } from '../workspace-error-contract.js'
import type { WorkspaceOperationErrorCode } from '../workspace-error-contract.js'
import { isAddedRepository } from '../repository-add-contract.js'
import type { AddedRepository, RepositoryAddRequest } from '../repository-add-contract.js'
import { isRepositoryKind } from '../repository-state-contract.js'
import type { RepositoryKind } from '../repository-state-contract.js'
import { isWorkspacePanelSessionRole } from '../panel-read-contract.js'
import type { PortfolioShortIdWorkspace } from '../portfolio-short-id.js'
import type {
  WorkspacePanelAuthoritySummary,
  WorkspacePanelRoleView,
  WorkspacePanelSessionRole,
  WorkspacePanelTicketRow,
} from '../panel-read-contract.js'

/** Slash command the Host registers for the panel. */
export const WORKSPACE_COMMAND_NAME = 'superagent-workspace'

/** Slash command the panel uses to stop the active run. */
export const WORKSPACE_RUN_COMMAND_NAME = 'superagent-run'

/** Human-only slash command the panel uses to grant or revoke the controller run authority. */
export const PORTFOLIO_AUTHORITY_COMMAND_NAME = 'superagent-authority'

/** Panel request to stop the active run; the mode defaults to soft on the Host. */
export interface WorkspaceRunStopRequest {
  action: 'stop'
  mode?: 'soft' | 'hard'
  feature?: string
  /**
   * Explicit Workspace root. The Portfolio Controller is not bound to a
   * Workspace, so a client acting for it must name the run's Workspace.
   */
  workspace?: string
}

/**
 * A draft-ticket action the run activity sends through its single Session
 * command bridge (`stopRun` in the Client entry). The action picks the Host
 * command: `stop` is run control, while these two are Workspace requests
 * routed to `superagent-workspace`.
 */
export type WorkspaceRunActivityRequest = WorkspaceRunStopRequest | WorkspaceDraftTicketRequest

/** One `(workspace, feature)` pair named by a selected run-authority scope. */
export interface PortfolioAuthorityItem {
  workspace: string
  feature: string
}

/** What the durable run authority covers. */
export type PortfolioAuthorityScope =
  | { kind: 'all' }
  | { kind: 'selected'; items: PortfolioAuthorityItem[] }

/** One durable run-authority record, as the Host stores it. */
export interface PortfolioAuthorityRecord {
  id: string
  scope: PortfolioAuthorityScope
  grantedBy: string
  grantedAt: string
  updatedAt: string
  status: 'active' | 'revoked'
  revokedAt?: string
  revokedBy?: string
  revokeReason?: string
}

/** Read-only result of the run-authority status query. */
export interface PortfolioAuthorityStatusResult {
  authority?: PortfolioAuthorityRecord
  openDecisions: string[]
  /**
   * Known Workspace roots + display titles, additive from the Host. The
   * command row uses them for the shared `{workspaceTitle}.{feature}` short
   * id; an older Host omits it and the row falls back to the root.
   */
  workspaces?: PortfolioShortIdWorkspace[]
  message: string
}

/**
 * One feature option carrying the feature-state projection.
 *
 * The fields are read verbatim from the Host's `options.featureStates`; the
 * Client never counts tickets, derives a stage or builds flags itself.
 * `stage` / `flags` keep their projection types here, while the reader also
 * passes through an unknown value instead of failing the whole response.
 */
export interface PortfolioAuthorityFeatureOption {
  /** Feature directory name under `.scratch/`. */
  name: string
  /** Whether `.scratch/<name>/spec.md` exists, from the projection. */
  hasSpec: boolean
  /** Derived feature stage, the same value `superagent_status` returns. */
  stage: FeatureStage
  /** Independent flags of the projection. */
  flags: FeatureFlag[]
  /** Ticket counts of the projection. */
  counts: FeatureStateCounts
  /**
   * The feature's tickets with their derived stages and wait conditions, read
   * verbatim from the Host projection. Additive and absent on a degraded or
   * older response; the panel's ticket board then renders no rows instead of
   * guessing a stage or a wait.
   */
  tasks?: FeatureStateTask[]
  /** Readable reason when the projection could not be computed. */
  degraded?: string
  /**
   * The one shared schedulability verdict of this feature. Absent only for a
   * degraded projection and for an older Host response; the panel then shows
   * the state badges alone and never guesses a reason.
   */
  schedulability?: FeatureSchedulability
}

/**
 * One archived feature as the Host's read-only archive list returns it.
 *
 * These entries are copied verbatim from the Host's feature-state projection
 * (`FeatureState`: the field is `feature`, not `name`) and carry the
 * `archived` flag. `stage` stays `done`.
 */
export interface PortfolioAuthorityArchivedFeature {
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** Whether `.scratch/<feature>/spec.md` exists, from the projection. */
  hasSpec: boolean
  /** Derived feature stage; an archived feature stays `done`. */
  stage: FeatureStage
  /** Independent flags of the projection (including `archived`). */
  flags: FeatureFlag[]
  /** Ticket counts of the projection. */
  counts: FeatureStateCounts
  /**
   * The feature's tickets with their derived stages and wait conditions, read
   * verbatim from the Host projection. Additive and absent on a degraded or
   * older response; the panel's ticket board then renders no rows instead of
   * guessing a stage or a wait.
   */
  tasks?: FeatureStateTask[]
  /** Readable reason when the projection could not be computed. */
  degraded?: string
  /** The one shared schedulability verdict, when the projection computed one. */
  schedulability?: FeatureSchedulability
}

/** One Workspace and its known feature directories. */
export interface PortfolioAuthorityWorkspaceOption {
  root: string
  title: string
  features: string[]
  /**
   * The additive feature-state projection, index-aligned with `features`.
   * Absent only in an older Host response; the panel then shows names only.
   */
  featureStates?: PortfolioAuthorityFeatureOption[]
  /**
   * The additive read-only archive list: every archived feature projection
   * of this Workspace (with the `archived` flag). An archived feature is
   * skipped from `features` / `featureStates` and appears only here. Absent
   * in an older Host response; the panel then shows no archive controls.
   */
  archived?: PortfolioAuthorityArchivedFeature[]
  /**
   * Whether this Workspace has any verification configured (Workspace file or
   * profile fallback), with the Domain Lead reminder when it has none. Same
   * read as the Workspace feature-state projection exposes; absent from an
   * older Host response, where the panel shows no verification notice.
   */
  verify?: WorkspaceVerifyVisibility
}

/** Read-only result of the scope-option query. */
export interface PortfolioAuthorityOptionsResult {
  workspaces: PortfolioAuthorityWorkspaceOption[]
  message: string
}

/** Panel request to read, grant, or revoke the run authority. */
export type PortfolioAuthorityRequest =
  | { action: 'status' }
  | { action: 'options' }
  | { action: 'grant'; scope: PortfolioAuthorityScope }
  | { action: 'revoke'; reason?: string }

/** Result of a successful grant. */
export interface PortfolioAuthorityGrantResult {
  status: 'granted'
  authority: PortfolioAuthorityRecord
  /** Known Workspace roots + display titles, additive from the Host. */
  workspaces?: PortfolioShortIdWorkspace[]
  message: string
}

/** Result of a revoke, or a no-op when nothing was recorded. */
export interface PortfolioAuthorityRevokeResult {
  status: 'revoked' | 'none'
  authority?: PortfolioAuthorityRecord
  message: string
}

export interface WorkspaceSummary {
  root: string
  title: string
  initEligible: boolean
  origin: string
  planningSessionId?: string
  projectId?: string
  registered: boolean
}

export interface WorkspaceListResult {
  workspaces: WorkspaceSummary[]
}

export interface WorkspaceOverviewResult {
  workspaces: WorkspaceSummary[]
  init: InitStatusResult
  /**
   * Role of this Session for the five-role workbench view. Absent in an older
   * Host response; the Client then keeps the pre-role full panel (with no
   * authority read, as before).
   */
  role?: WorkspacePanelSessionRole
  /**
   * Read-only run / ticket view of an orchestrator or Worker Session. The Host
   * scopes it to this Session's own run or own ticket; absent for every other
   * role.
   */
  view?: WorkspacePanelRoleView
}

export interface WorkspaceResult {
  workspace: WorkspaceSummary
  /**
   * How the Host resolved this Workspace's Domain Lead. Absent in an older
   * Host response; the panel then only refreshes the lists.
   */
  binding?: DomainLeadBindingView
}

/** The two answers a caller may give when a Workspace already has a live Domain Lead. */
export type DomainLeadChoice = 'reuse' | 'new'

/** How the Host resolved one Workspace's Domain Lead after a lifecycle action. */
export type DomainLeadBindingStatus = 'created' | 'reused' | 'choice-required' | 'rebound'

/**
 * The Host's Domain Lead resolution after create / import / migrate.
 *
 * `choice-required` means nothing changed: the panel asks the human to choose
 * `reuse` or `new` and sends that answer back. The Client never writes a
 * binding itself; the Host owns every binding change.
 */
export interface DomainLeadBindingView {
  status: DomainLeadBindingStatus
  /** The Domain Lead bound after this resolution (the live one for `choice-required`). */
  planningSessionId?: string
  /** The live Domain Lead a `new` answer unbound; its history stays readable. */
  previousPlanningSessionId?: string
  /** The answers accepted when `status` is `choice-required`. */
  choices?: DomainLeadChoice[]
  /** Whether the newly created Domain Lead received the queued handover prompt. */
  handoverPrompted?: boolean
}

/** Shape of one Workspace entry path, decided by the Host from disk facts only. */
export type WorkspaceEntryShape = 'empty' | 'v2' | 'v1' | 'other'

/** Action the Host's entry detection suggests for one path. */
export type WorkspaceEntrySuggestedAction = 'create' | 'reuse' | 'migrate' | 'reject'

/** One old-workbench (v1) trait the Host matched. */
export type WorkspaceEntryV1Trait =
  | 'legacy-repository-table'
  | 'workspace-metadata-json'
  | 'legacy-reference-table'
  | 'refs-directory'

/** One read-only entry detection result the panel renders. */
export interface WorkspaceEntryDetection {
  /** Resolved path; canonical when something exists there. */
  path: string
  /** Whether anything exists at the path. */
  exists: boolean
  shape: WorkspaceEntryShape
  suggestedAction: WorkspaceEntrySuggestedAction
  /** Every old-workbench (v1) trait that matched; empty for the other shapes. */
  traits: WorkspaceEntryV1Trait[]
  /** One readable sentence explaining the shape and the suggested action. */
  reason: string
}

/** Result of the read-only `detect` action. */
export interface WorkspaceDetectResult {
  entry: WorkspaceEntryDetection
  message: string
}

/** Where a migration row's checkout branch was resolved from. */
export type WorkspaceMigrationBranchSource =
  | 'worktree'
  | 'metadata-branch'
  | 'v2-table'
  | 'legacy-table'
  | 'integration-branch'

/** One recognized repository row of a migration preview. */
export interface WorkspaceMigrationRow {
  /** Flat slot the new Workspace would use. */
  slot: string
  type: RepositoryKind
  /** Clone source (URL or local path); empty when the old directory has no clue. */
  source: string
  /**
   * The one branch this row is checked out on: the branch the preview shows,
   * the clone receives, and the new WORKSPACE.md records. Empty when unknown.
   */
  branch: string
  /**
   * Where `branch` was resolved from; `integration-branch` means the row will
   * check out the old metadata's integrationBranch and the panel labels it.
   */
  branchSource?: WorkspaceMigrationBranchSource
  /** Path of the repository inside the old directory. */
  directory: string
  /** The contract tag is unknown in a preview, so it is always `-`. */
  contractTag: string
  /** Priority of the recognition source that decided this row's type. */
  priority: 1 | 2 | 3 | 4 | 5
  /** Identifier of the recognition source that decided this row's type. */
  recognizedBy: string
  /** Recorded fixed ref of a reference repository, when the metadata states one. */
  ref?: string
}

/** The new Workspace a migration would create; the preview only echoes it. */
export interface WorkspaceMigrationPlan {
  /** Path the human gave for the new Workspace; absent when none was given. */
  path?: string
  title: string
}

/**
 * Read-only migration preview the panel renders: the new Workspace plan, one
 * row per recognized repository (type / source / branch / slot) and the
 * Host's warnings. Applying a confirmed preview stays a Host operation.
 */
export interface WorkspaceMigrationPreviewView {
  /** Canonical path of the old Workbench directory that was read. */
  sourceRoot: string
  /** Title of the old directory (its WORKSPACE.md heading, else its name). */
  sourceTitle: string
  /** New Workspace the human asked for; it is echoed only, never created. */
  workspace: WorkspaceMigrationPlan
  /** Whether the given new Workspace path already exists on disk. */
  targetExists: boolean
  /** Recognized repository rows, in priority then slot order. */
  rows: WorkspaceMigrationRow[]
  /** Read-compatibility notes the human should check before applying. */
  warnings: string[]
  /** Content-bound token the confirmed apply must echo. */
  approvalToken?: string
  /** Always false for a preview; a confirmed apply reports true. */
  wrote: boolean
}

/** Result of the read-only `migrate` preview action. */
export interface WorkspaceMigrationPreviewResult {
  preview: WorkspaceMigrationPreviewView
  message: string
}

/**
 * Result of the confirmed `migrate` apply: the Host created the new
 * Workspace, landed every recognized row and resolved its Domain Lead.
 * `preview.wrote` is true; the old directory stays read-only.
 */
export interface WorkspaceMigrationApplyResult {
  preview: WorkspaceMigrationPreviewView
  workspace: WorkspaceSummary
  binding?: DomainLeadBindingView
  message: string
}

/** What one person-stage ticket still waits for. */
export type NeedYouWaitingFor = 'answer' | 'review' | 'blocked'

/** Who should act on one need-you row: a person, or the Domain Lead. */
export type NeedYouOwner = 'human' | 'domain-lead'

/** One person-stage ticket or derived row returned by the need-you read. */
export interface NeedYouTaskRow {
  id: string
  feature: string
  title: string
  waitsFor: NeedYouWaitingFor
  execution: string
  /**
   * Why a blocked ticket is blocked, when the Host records it. The panel uses
   * it to distinguish `prerequisite-dropped` (a cancelled prerequisite, so the
   * ticket can never run) from every other blocked row. Older Hosts omit it.
   */
  blockedCause?: 'verification-failed' | 'integration-conflict' | 'prerequisite-dropped'
  /** Workspace root of a controller's cross-Workspace row. Absent for the Domain Lead read. */
  workspace?: string
  /**
   * Structural row kind from the Host: `derived` for the synthetic run /
   * orchestrator rows and `ticket` for a real ticket. An older Host omits it,
   * so the Client falls back to the derived id prefixes.
   */
  rowKind?: 'derived' | 'ticket'
  /**
   * One-sentence "why a person + what to do" guidance from the Host, already
   * in the Host language. An older Host omits it, so the Client falls back to
   * its own localized copy.
   */
  hint?: string
  /**
   * Who should act on the row, derived by the Host from the row's kind:
   * `human` rows go to "Needs you", `domain-lead` rows to the read-only
   * "Waiting on the Domain Lead" section. An older Host omits it, so the
   * Client reads the row as `human` (the same place it appeared before).
   */
  owner?: NeedYouOwner
  /**
   * `repair-request` when this row is derived from an open Portfolio
   * Controller repair request (the row id is then the request id), absent for
   * every ticket / run row. An older Host omits it.
   */
  source?: 'repair-request'
  /**
   * The repair-request kind (`ticket`, `spec`, `docs`, ...), passed through
   * from the Host when `source` is `repair-request`. Kept apart from a ticket's
   * own kind field. An older Host omits it.
   */
  repairKind?: string
  /**
   * The repair request's risk tier. Only a `major` request needs human
   * approval; a `routine` request renders no approve / reject control.
   */
  risk?: 'routine' | 'major'
  /**
   * True when the Host marked this row as human approval state that cannot
   * proceed before a person decides. Additive; absent on an older Host.
   */
  approvalRequired?: boolean
}

/**
 * Whether one need-you row is an open major repair request awaiting human
 * approval. That is the only row kind that carries the panel's approve /
 * reject control: a routine repair request, a ticket and every other derived
 * row do not. Both the source and the risk tier come from the Host; an older
 * Host that omits them renders no control.
 * @param task - one need-you row.
 * @returns true only for a major repair-request row.
 */
export function isMajorRepairRequestRow(
  task: Pick<NeedYouTaskRow, 'source' | 'risk'>,
): boolean {
  return task.source === 'repair-request' && task.risk === 'major'
}

/** Result of the read-only need-you action. */
export interface NeedYouResult {
  workspace: string
  tasks: NeedYouTaskRow[]
}

/** The one persistent Portfolio Controller Session, ensured by the panel entry. */
export interface ControllerSessionResult {
  sessionId: string
  name: string
  created: boolean
  prompted: boolean
  workspaceBound: false
  message: string
}

/** One requirement row the Domain Lead panel lists for its Workspace. */
export interface PlanningRequirementRow {
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** Whether the requirement can start a run now (a ready Task, a reviewed Task awaiting integration, or a verification-retry blocked Task). */
  ready: boolean
  /** Whether the requirement has a spec file (older Hosts may omit it). */
  hasSpec?: boolean
  /** Ready Task ids, when returned. */
  readyTasks?: string[]
  /** Readable reason when the requirement could not be evaluated. */
  degraded?: string
}

/** Result of handing one requirement to the Portfolio Controller from the panel. */
export interface PlanningRequirementRunResult {
  status: 'handed-to-controller'
  workspace: string
  workspaceTitle?: string
  feature: string
  controllerSessionId: string
  message: string
}

/** The person-stage row kinds the panel distinguishes. */
export type NeedYouKind =
  | 'review'
  | 'blocked'
  | 'prerequisite-dropped'
  | 'failed'
  | 'needs-decision'
  | 'repair-request'
  | 'authorization'

/** Id prefix of the Host's derived authorization-class row. */
export const NEED_YOU_AUTHORIZATION_ROW_PREFIX = 'authorization:'

/**
 * Classify one person-stage row. `waitsFor` alone merges blocked and failed;
 * the ticket execution state tells them apart. A major repair-request row is
 * its own kind so the panel can label it and mount its approve / reject
 * control. A derived authorization row is recognized by its id prefix: it has
 * no ticket waitsFor of its own and is neither an answer nor a review.
 * @param task - person-stage row fields.
 * @returns the panel kind for that row.
 */
export function needYouKind(
  task: Pick<NeedYouTaskRow, 'waitsFor' | 'execution' | 'blockedCause' | 'source' | 'risk'> & { id?: string },
): NeedYouKind {
  if (typeof task.id === 'string' && task.id.startsWith(NEED_YOU_AUTHORIZATION_ROW_PREFIX)) {
    return 'authorization'
  }
  if (task.source === 'repair-request' && task.risk === 'major') return 'repair-request'
  if (task.waitsFor === 'answer') return 'needs-decision'
  if (task.waitsFor === 'review') return 'review'
  if (task.execution === 'blocked' && task.blockedCause === 'prerequisite-dropped') {
    return 'prerequisite-dropped'
  }
  return task.execution === 'failed' ? 'failed' : 'blocked'
}

function isNeedYouTaskRow(value: unknown): value is NeedYouTaskRow {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return typeof row.id === 'string'
    && typeof row.feature === 'string'
    && typeof row.title === 'string'
    && (row.waitsFor === 'answer' || row.waitsFor === 'review' || row.waitsFor === 'blocked')
    && typeof row.execution === 'string'
}

/**
 * Read the need-you result shape from one command result.
 * @param value - parsed command result.
 * @returns the current Workspace root and its person-stage rows.
 */
export function readNeedYou(value: unknown): NeedYouResult {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as { workspace?: unknown; tasks?: unknown }
    if (typeof record.workspace === 'string' && Array.isArray(record.tasks)
      && record.tasks.every(isNeedYouTaskRow)) {
      return { workspace: record.workspace, tasks: record.tasks }
    }
  }
  throw new WorkspaceClientError(
    'Unexpected response from the need-you operation.',
    'unexpectedNeedYou',
  )
}

function isNotifyConversationView(value: unknown): value is NotifyConversationView {
  if (!isJsonRecord(value)) return false
  if (typeof value.chatId !== 'string' || value.chatId === '') return false
  return value.threadId === undefined || (typeof value.threadId === 'string' && value.threadId !== '')
}

function isNotifySubscriptionView(value: unknown): value is NotifySubscriptionView {
  if (!isJsonRecord(value)) return false
  return typeof value.chatId === 'string' && value.chatId !== ''
    && typeof value.workspace === 'string' && typeof value.feature === 'string' && value.feature !== ''
    && (value.threadId === undefined || typeof value.threadId === 'string')
}

function isNotifyTargetView(value: unknown): value is NotifyTargetView {
  if (!isJsonRecord(value)) return false
  return isNotifyConversationView(value.conversation)
    && (value.sessionId === undefined || typeof value.sessionId === 'string')
}

function isNotifyFeatureSwitchView(value: unknown): value is NotifyFeatureSwitchView {
  if (!isJsonRecord(value)) return false
  return typeof value.feature === 'string' && value.feature !== ''
    && typeof value.enabled === 'boolean'
    && typeof value.effective === 'boolean'
}

function isNotifyUnboundReasonView(value: unknown): value is NotifyUnboundReasonView {
  if (!isJsonRecord(value)) return false
  return typeof value.code === 'string' && typeof value.kind === 'string'
    && typeof value.message === 'string' && value.message !== ''
    && (value.candidates === undefined
      || (Array.isArray(value.candidates) && value.candidates.every(item => typeof item === 'string')))
}

/**
 * Read the notify-status shape from one command result. The state / target /
 * unbound reason come verbatim from the Host's 01 read command; the Client
 * never resolves a conversation or derives a binding itself.
 * @param value - parsed command result.
 * @returns the current subscription state and its controller p2p target.
 */
export function readNotifyStatus(value: unknown): NotifyStatusResult {
  if (isJsonRecord(value) && value.action === 'status'
    && typeof value.workspace === 'string' && value.workspace !== ''
    && (value.feature === undefined || typeof value.feature === 'string')
    && Array.isArray(value.subscriptions) && value.subscriptions.every(isNotifySubscriptionView)
    && (value.workspaceSwitch === undefined || typeof value.workspaceSwitch === 'boolean')
    && (value.featureSwitches === undefined
      || (Array.isArray(value.featureSwitches) && value.featureSwitches.every(isNotifyFeatureSwitchView)))
    && typeof value.bound === 'boolean'
    && (value.bound ? isNotifyTargetView(value.target) : isNotifyUnboundReasonView(value.unboundReason))) {
    return value as unknown as NotifyStatusResult
  }
  throw new WorkspaceClientError(
    'Unexpected response from the notification status operation.',
    'unexpectedNotifyStatus',
  )
}

/**
 * Read the controller-session shape from one command result.
 * @param value - parsed command result.
 * @returns the one persistent Portfolio Controller Session identity.
 */
export function readControllerSession(value: unknown): ControllerSessionResult {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as { sessionId?: unknown }
    if (typeof record.sessionId === 'string' && record.sessionId !== '') {
      return value as ControllerSessionResult
    }
  }
  throw new WorkspaceClientError(
    'Unexpected response from the Portfolio Controller session operation.',
    'unexpectedController',
  )
}

/**
 * Read the requirement-handoff shape from one command result. Success means
 * only that the Host handed the request to the controller Session, never that
 * the Domain Lead issued a grant.
 * @param value - parsed command result.
 * @returns the handoff result.
 */
export function readPlanningRequirementRun(value: unknown): PlanningRequirementRunResult {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    if (record.status === 'handed-to-controller'
      && typeof record.feature === 'string' && record.feature !== ''
      && typeof record.controllerSessionId === 'string' && record.controllerSessionId !== '') {
      return value as unknown as PlanningRequirementRunResult
    }
  }
  throw new WorkspaceClientError(
    'Unexpected response from the run-requirement operation.',
    'unexpectedRequirementRun',
  )
}

/** A conversation the notification target resolves to (a gateway-bot p2p chat). */
export interface NotifyConversationView {
  chatId: string
  threadId?: string
}

/** The controller Session and its single p2p conversation notifications go to. */
export interface NotifyTargetView {
  sessionId?: string
  conversation: NotifyConversationView
}

/** Why no notification target resolves; the Host sends readable, localized copy. */
export interface NotifyUnboundReasonView {
  code: string
  kind: string
  message: string
  sessionId?: string
  candidates?: string[]
}

/** One stored feature subscription, as the notify-status read returns it. */
export interface NotifySubscriptionView {
  chatId: string
  threadId?: string
  workspace: string
  feature: string
  by?: string
  at?: string
}

/** One per-feature switch value as the notify-status read returns it. */
export interface NotifyFeatureSwitchView {
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** The per-feature switch value (default on). */
  enabled: boolean
  /** Effective judgement: workspace switch AND this feature switch. */
  effective: boolean
}

/** Result of the panel's read-only notify-status command. */
export interface NotifyStatusResult {
  action: 'status'
  workspace: string
  feature?: string
  /** The workspace-level master switch (default off). */
  workspaceSwitch?: boolean
  /** The per-feature switches under `.scratch/` (default on). */
  featureSwitches?: NotifyFeatureSwitchView[]
  /** Recorded delivery targets; presence alone does not mean "on". */
  subscriptions: NotifySubscriptionView[]
  /** True when one conversation can be written to right now. */
  bound: boolean
  /** The resolved target; present when `bound` is true. */
  target?: NotifyTargetView
  /** Why no target resolves; present when `bound` is false. */
  unboundReason?: NotifyUnboundReasonView
  message?: string
}

/* ------------------------------------------------------------------ */
/* Controller Feishu binding management (controller-feishu-channel/04) */
/* ------------------------------------------------------------------ */

/**
 * One dedicated-bot owner p2p chat the controller Feishu binding can select,
 * as the 03 binding-management actions return it.
 */
export interface ControllerFeishuBindingCandidateView {
  /** Feishu p2p chat id (`oc_…`). */
  chatId: string
  /** Chat display name as reported by lark-cli, when present. */
  name?: string
}

/** The persisted controller Feishu binding as the management actions expose it. */
export interface ControllerFeishuBindingView {
  chatId: string
  profile: string
  botOpenId?: string
  source: 'initial' | 'manual'
  boundAt: string
}

/**
 * Result of `controller-feishu-binding-status`: the persisted binding state,
 * the usable binding (when any) and the dedicated bot's owner p2p candidates.
 * A candidate discovery failure is a readable `candidatesError` on the
 * successful result, never a thrown response.
 */
export interface ControllerFeishuBindingStatusResult {
  action: 'controller-feishu-binding-status'
  /** True when a dedicated-bot p2p chat is usable for the configured profile. */
  bound: boolean
  /** The persisted state on disk: bound, explicitly unbound, or never decided. */
  state: 'bound' | 'unbound' | 'unset'
  /** Present when `bound` is true: the chat the binding points at. */
  binding?: ControllerFeishuBindingView
  /** Present when `bound` is false: readable reason from the Host. */
  unboundReason?: string
  /** The configured dedicated-bot profile when non-empty. */
  profile?: string
  /** The dedicated bot's open id, when discovery succeeded. */
  botOpenId?: string
  /** Owner p2p chats of the dedicated bot, sorted by chat id; empty on failure. */
  candidates: ControllerFeishuBindingCandidateView[]
  /** Readable reason when the candidate list could not be discovered. */
  candidatesError?: { code: string; message: string }
  message: string
}

/** Result of `controller-feishu-binding-bind` (a bind or rebind). */
export interface ControllerFeishuBindingBindResult {
  action: 'controller-feishu-binding-bind'
  bound: true
  state: 'bound'
  binding: ControllerFeishuBindingView
  /** The verified candidate list the chosen chatId was checked against. */
  candidates: ControllerFeishuBindingCandidateView[]
  botOpenId: string
  message: string
}

/** Result of `controller-feishu-binding-unbind` (an explicit unbound marker). */
export interface ControllerFeishuBindingUnbindResult {
  action: 'controller-feishu-binding-unbind'
  bound: false
  state: 'unbound'
  unboundAt: string
  message: string
}

function isControllerFeishuBindingCandidateView(value: unknown): value is ControllerFeishuBindingCandidateView {
  return isJsonRecord(value)
    && typeof value.chatId === 'string' && value.chatId !== ''
    && (value.name === undefined || typeof value.name === 'string')
}

function isControllerFeishuBindingView(value: unknown): value is ControllerFeishuBindingView {
  return isJsonRecord(value)
    && typeof value.chatId === 'string' && value.chatId !== ''
    && typeof value.profile === 'string' && value.profile !== ''
    && (value.botOpenId === undefined || typeof value.botOpenId === 'string')
    && (value.source === 'initial' || value.source === 'manual')
    && typeof value.boundAt === 'string' && value.boundAt !== ''
}

/**
 * Read the controller Feishu binding status shape from one command result.
 * @param value - parsed command result.
 * @returns the persisted state, the usable binding and the p2p candidates.
 */
export function readControllerFeishuBindingStatus(value: unknown): ControllerFeishuBindingStatusResult {
  if (isJsonRecord(value)
    && value.action === 'controller-feishu-binding-status'
    && typeof value.bound === 'boolean'
    && (value.state === 'bound' || value.state === 'unbound' || value.state === 'unset')
    && (value.bound ? isControllerFeishuBindingView(value.binding)
      : value.binding === undefined || isControllerFeishuBindingView(value.binding))
    && (value.unboundReason === undefined || typeof value.unboundReason === 'string')
    && (value.profile === undefined || typeof value.profile === 'string')
    && (value.botOpenId === undefined || typeof value.botOpenId === 'string')
    && Array.isArray(value.candidates) && value.candidates.every(isControllerFeishuBindingCandidateView)
    && (value.candidatesError === undefined
      || (isJsonRecord(value.candidatesError)
        && typeof value.candidatesError.code === 'string'
        && typeof value.candidatesError.message === 'string' && value.candidatesError.message !== ''))
    && typeof value.message === 'string') {
    return value as unknown as ControllerFeishuBindingStatusResult
  }
  throw new WorkspaceClientError(
    'Unexpected response from the controller Feishu binding status operation.',
    'unexpectedControllerFeishuBindingStatus',
  )
}

/**
 * Read the controller Feishu binding bind / rebind result shape.
 * @param value - parsed command result.
 * @returns the persisted binding and the verified candidate list.
 */
export function readControllerFeishuBindingBind(value: unknown): ControllerFeishuBindingBindResult {
  if (isJsonRecord(value)
    && value.action === 'controller-feishu-binding-bind'
    && value.bound === true
    && value.state === 'bound'
    && isControllerFeishuBindingView(value.binding)
    && Array.isArray(value.candidates) && value.candidates.every(isControllerFeishuBindingCandidateView)
    && typeof value.botOpenId === 'string' && value.botOpenId !== ''
    && typeof value.message === 'string') {
    return value as unknown as ControllerFeishuBindingBindResult
  }
  throw new WorkspaceClientError(
    'Unexpected response from the controller Feishu binding operation.',
    'unexpectedControllerFeishuBindingBind',
  )
}

/**
 * Read the controller Feishu binding unbind result shape: the explicit
 * unbound marker the Host persisted.
 * @param value - parsed command result.
 * @returns the persisted unbound state and its time.
 */
export function readControllerFeishuBindingUnbind(value: unknown): ControllerFeishuBindingUnbindResult {
  if (isJsonRecord(value)
    && value.action === 'controller-feishu-binding-unbind'
    && value.bound === false
    && value.state === 'unbound'
    && typeof value.unboundAt === 'string' && value.unboundAt !== ''
    && typeof value.message === 'string') {
    return value as unknown as ControllerFeishuBindingUnbindResult
  }
  throw new WorkspaceClientError(
    'Unexpected response from the controller Feishu binding unbind operation.',
    'unexpectedControllerFeishuBindingUnbind',
  )
}

export interface WorkspaceRequest {
  action:
    | 'list'
    | 'overview'
    | 'inspect'
    | 'create'
    | 'import'
    | 'enter'
    | 'release'
    | 'init-status'
    | 'init-claim'
    | 'init-select'
    | 'need-you'
    | 'detect'
    | 'migrate'
    | 'controller-session'
    | 'add-repositories'
    | 'remove-repository'
    | 'run-requirement'
    | 'archive-feature'
    | 'unarchive-feature'
    | 'answer-task'
    | 'finalise-ticket'
    | 'cancel-ticket'
    | 'settle-repair-request'
    | 'notify-status'
    | 'notify-on'
    | 'notify-off'
    | 'notify-workspace'
    | 'notify-quiet-hours'
    | 'notify-quiet-hours-set'
    | 'controller-feishu-binding-status'
    | 'controller-feishu-binding-bind'
    | 'controller-feishu-binding-unbind'
  path?: string
  title?: string
  takeover?: boolean
  range?: InitRange
  requirementSource?: string
  /** Bulk rows for the add-repositories action. */
  repositories?: RepositoryAddRequest[]
  /** Repository slot for remove-repository. */
  repo?: string
  /** New Workspace path for the `migrate` preview and the confirmed apply. */
  target?: string
  /**
   * Set true only after the human confirmed the preview: `migrate` then
   * applies it instead of previewing, and requires `approvalToken`.
   */
  confirmed?: boolean
  /** The preview's content-bound token the confirmed apply must echo. */
  approvalToken?: string
  /** Answer to a `choice-required` Domain Lead resolution for create / import. */
  binding?: DomainLeadChoice
  /** Feature directory name for run-requirement, archive-feature, unarchive-feature and answer-task. */
  feature?: string
  /** Ticket id (`<feature>/<NN>`) for the answer-task action. */
  task?: string
  /** The human answer text for the answer-task action. */
  answer?: string
  /** The mandatory reason recorded by the cancel-ticket action. */
  reason?: string
  /**
   * Explicit Workspace root for an answer-task, finalise-ticket or
   * cancel-ticket sent by the controller, which is never bound to one
   * Workspace. A Domain Lead omits it.
   */
  workspace?: string
  /** Id of the repair request the approve / reject control settles. */
  requestId?: string
  /** Panel decision: accepted (approve) or rejected (reject). */
  status?: 'accepted' | 'rejected'
  /** Non-empty resolution note recorded with the settlement. */
  resolution?: string
  /**
   * Explicit conversation for notify-on / notify-off when the controller has
   * several p2p bindings, or the chosen dedicated-bot p2p chat for
   * controller-feishu-binding-bind.
   */
  chatId?: string
  /** Optional thread/topic inside chatId for the notify actions. */
  threadId?: string
  /** Switch value for the notify-workspace and notify-quiet-hours-set actions. */
  enabled?: boolean
  /** Local HH:MM window start for the notify-quiet-hours-set action. */
  start?: string
  /** Local HH:MM window end for the notify-quiet-hours-set action. */
  end?: string
}

/** The 定稿 Workspace request of one draft ticket. */
export interface FinaliseTicketRequest {
  action: 'finalise-ticket'
  feature: string
  task: string
  workspace?: string
}

/** The 取消 Workspace request of one draft ticket; the reason is mandatory. */
export interface CancelTicketRequest {
  action: 'cancel-ticket'
  feature: string
  task: string
  reason: string
  workspace?: string
}

/** The draft-ticket Workspace requests the run activity's shared bridge can send. */
export type WorkspaceDraftTicketRequest = FinaliseTicketRequest | CancelTicketRequest

/** Failure reported by the Client-side Workspace bridge. */
export type WorkspaceClientErrorCode =
  | 'noSession'
  | 'commandUnavailable'
  | 'commandNotRegistered'
  | 'unexpectedList'
  | 'unexpectedOverview'
  | 'unexpectedStatus'
  | 'unexpectedNeedYou'
  | 'unexpectedNotifyStatus'
  | 'unexpectedController'
  | 'unexpectedClaim'
  | 'unexpectedSelect'
  | 'unexpectedAuthorityStatus'
  | 'unexpectedAuthorityOptions'
  | 'unexpectedAuthorityGrant'
  | 'unexpectedAuthorityRevoke'
  | 'unexpectedAuthorityRead'
  | 'authorityUnavailable'
  | 'unexpectedAddRepositories'
  | 'unexpectedRequirementRun'
  | 'unexpectedDetect'
  | 'unexpectedMigrate'
  | 'unexpectedMigrateApply'
  | 'unexpectedControllerFeishuBindingStatus'
  | 'unexpectedControllerFeishuBindingBind'
  | 'unexpectedControllerFeishuBindingUnbind'

export class WorkspaceClientError extends Error {
  constructor(
    message: string,
    readonly code?: WorkspaceClientErrorCode,
    readonly hostCode?: WorkspaceOperationErrorCode,
  ) {
    super(message)
    this.name = 'WorkspaceClientError'
  }
}

/**
 * Call the plugin's Host session command for the receiving Session.
 * @param commands - Client `remote.commands` face.
 * @param sessionId - Session the panel belongs to; the Host resolves the actor.
 * @param request - explicit operation and its user-provided fields.
 * @returns the command's parsed JSON success value.
 */
async function runHostCommand(
  commands: ClientCommandsRemote | undefined,
  sessionId: string | undefined,
  commandName: string,
  request: unknown,
): Promise<unknown> {
  if (sessionId === undefined || sessionId === '') {
    throw new WorkspaceClientError('Open a Session to use Superagent Workbench.', 'noSession')
  }
  if (commands === undefined) {
    throw new WorkspaceClientError('The Superagent Workbench Host command is unavailable in this Client.', 'commandUnavailable')
  }
  const result = await commands.execute(
    sessionId,
    `/${commandName} ${JSON.stringify(request)}`,
    [],
  )
  if (!result.ok) {
    throw new WorkspaceClientError(`${result.error.code}: ${result.error.message}`)
  }
  if (result.value === undefined) {
    throw new WorkspaceClientError('The Superagent Workbench Host command is not registered.', 'commandNotRegistered')
  }
  if (result.value.result.kind === 'error') {
    const hostError = decodeWorkspaceCommandError(result.value.result.text)
    if (hostError !== undefined) {
      throw new WorkspaceClientError(hostError.message, undefined, hostError.code)
    }
    throw new WorkspaceClientError(result.value.result.text)
  }
  const text = result.value.result.text ?? ''
  if (text === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new WorkspaceClientError(text)
  }
}

/**
 * Call the plugin's Host session command for the receiving Session.
 * @param commands - Client `remote.commands` face.
 * @param sessionId - Session the panel belongs to; the Host resolves the actor.
 * @param request - explicit operation and its user-provided fields.
 * @returns the command's parsed JSON success value.
 */
export async function runWorkspaceCommand(
  commands: ClientCommandsRemote | undefined,
  sessionId: string | undefined,
  request: WorkspaceRequest,
): Promise<unknown> {
  return await runHostCommand(commands, sessionId, WORKSPACE_COMMAND_NAME, request)
}

/**
 * Call the Host command used by the run activity's single Session-command
 * bridge: `superagent-run` for a stop request, or `superagent-workspace` for
 * the two draft-ticket actions (see {@link WorkspaceRunActivityRequest}).
 * @param commands - Client `remote.commands` face.
 * @param sessionId - Session the panel belongs to; the Host resolves the actor.
 * @param request - a stop request, or a draft-ticket Workspace request.
 * @returns the command's parsed JSON success value.
 */
export async function runWorkspaceRunCommand(
  commands: ClientCommandsRemote | undefined,
  sessionId: string | undefined,
  request: WorkspaceRunActivityRequest,
): Promise<unknown> {
  if (request.action === 'finalise-ticket' || request.action === 'cancel-ticket') {
    return await runHostCommand(commands, sessionId, WORKSPACE_COMMAND_NAME, request)
  }
  return await runHostCommand(commands, sessionId, WORKSPACE_RUN_COMMAND_NAME, request)
}

/**
 * Call the human-only Host command that grants or revokes the controller run
 * authority. The command handler additionally verifies the human command
 * record; the panel is one of its human-facing surfaces.
 * @param commands - Client `remote.commands` face.
 * @param sessionId - Session the panel belongs to; the Host resolves the actor.
 * @param request - explicit status, option, grant, or revoke request.
 * @returns the command's parsed JSON success value.
 */
export async function runPortfolioAuthorityCommand(
  commands: ClientCommandsRemote | undefined,
  sessionId: string | undefined,
  request: PortfolioAuthorityRequest,
): Promise<unknown> {
  return await runHostCommand(commands, sessionId, PORTFOLIO_AUTHORITY_COMMAND_NAME, request)
}

/**
 * Run one panel request. Read-only `overview`, `init-status`, `need-you`,
 * `notify-status`, `notify-quiet-hours` and `controller-feishu-binding-status`
 * requests first use the Host's read route when the Client has a transport;
 * every write and `init-claim` never goes through that route.
 * `controller-session` is also read first so opening an existing controller
 * Session leaves no command record: the read route returns its payload, or
 * `null` when no controller exists yet. Only that `null` (or a missing route /
 * unreachable transport) falls back to the same session command, whose
 * `ensure` creates the controller when needed. A real route error is surfaced.
 *
 * `controller-feishu-binding-status` (controller-feishu-channel/16) takes no
 * request field, so the controller panel's automatic binding read - on mount,
 * the manual reload and the post-write refresh - goes through the route and
 * leaves no `Superagent 工作台` command record. A missing route (404/405/503) or
 * an unreachable transport falls back to the same `superagent-workspace`
 * command, while a real route error (a non-controller Session, a Session that
 * is not live on the Host) is thrown for the panel to display, never silently
 * retried as a command. The bind / rebind / unbind writes stay on that command.
 * @param commands - Client `remote.commands` face.
 * @param sessionId - Session the panel belongs to.
 * @param request - explicit operation and its user-provided fields.
 * @param readTransport - optional read-only route transport.
 * @returns the operation's parsed JSON success value.
 */
export async function runWorkspaceRequest(
  commands: ClientCommandsRemote | undefined,
  sessionId: string | undefined,
  request: WorkspaceRequest,
  readTransport?: WorkspaceReadTransport,
): Promise<unknown> {
  if (sessionId === undefined || sessionId === '') {
    throw new WorkspaceClientError('Open a Session to use Superagent Workbench.', 'noSession')
  }
  if (readTransport !== undefined && request.action === 'controller-session') {
    const outcome = await readWorkspaceControllerSession(readTransport, sessionId)
    if (outcome.kind === 'value') {
      // `null` means the Host has recorded no controller yet, so the write
      // command below is the one branch that must ensure (create) it. Any
      // other value goes to the caller's readControllerSession validation.
      if (outcome.value !== null) return outcome.value
    } else if (outcome.kind === 'error') {
      throw new WorkspaceClientError(outcome.message, undefined, outcome.hostCode)
    }
  }
  if (readTransport !== undefined
    && (request.action === 'overview'
      || request.action === 'init-status'
      || request.action === 'need-you'
      || request.action === 'notify-status'
      || request.action === 'notify-quiet-hours')) {
    const outcome = await readWorkspacePanel(readTransport, sessionId, {
      action: request.action,
      ...(request.path === undefined ? {} : { path: request.path }),
      ...(request.workspace === undefined ? {} : { workspace: request.workspace }),
      ...(request.feature === undefined ? {} : { feature: request.feature }),
      ...(request.chatId === undefined ? {} : { chatId: request.chatId }),
      ...(request.threadId === undefined ? {} : { threadId: request.threadId }),
    })
    if (outcome.kind === 'value') return outcome.value
    if (outcome.kind === 'error') {
      throw new WorkspaceClientError(outcome.message, undefined, outcome.hostCode)
    }
  }
  if (readTransport !== undefined && request.action === 'controller-feishu-binding-status') {
    // This route action takes no request field (the Host rejects a `path` or
    // any other field), so only the action is sent even though `chatId` is part
    // of the same action family. The payload still goes to the caller's
    // existing `readControllerFeishuBindingStatus` validation.
    const outcome = await readWorkspacePanel(readTransport, sessionId, { action: request.action })
    if (outcome.kind === 'value') return outcome.value
    if (outcome.kind === 'error') {
      throw new WorkspaceClientError(outcome.message, undefined, outcome.hostCode)
    }
  }
  return await runWorkspaceCommand(commands, sessionId, request)
}

/**
 * Read the list shape from one command result.
 * @param value - parsed command result.
 * @returns the Workspace summaries.
 */
export function readWorkspaceList(value: unknown): WorkspaceSummary[] {
  if (value !== null && typeof value === 'object' && 'workspaces' in value) {
    const workspaces = value.workspaces
    if (Array.isArray(workspaces)) return workspaces as WorkspaceSummary[]
  }
  throw new WorkspaceClientError('Unexpected response from the Workspace list operation.', 'unexpectedList')
}

const WORKSPACE_ENTRY_SHAPES: readonly string[] = ['empty', 'v2', 'v1', 'other']
const WORKSPACE_ENTRY_SUGGESTED_ACTIONS: readonly string[] = ['create', 'reuse', 'migrate', 'reject']
const WORKSPACE_ENTRY_V1_TRAITS: readonly string[] = [
  'legacy-repository-table',
  'workspace-metadata-json',
  'legacy-reference-table',
  'refs-directory',
]

function isWorkspaceEntryDetection(value: unknown): value is WorkspaceEntryDetection {
  return isJsonRecord(value)
    && typeof value.path === 'string' && value.path !== ''
    && typeof value.exists === 'boolean'
    && WORKSPACE_ENTRY_SHAPES.includes(value.shape as string)
    && WORKSPACE_ENTRY_SUGGESTED_ACTIONS.includes(value.suggestedAction as string)
    && Array.isArray(value.traits)
    && value.traits.every(trait => WORKSPACE_ENTRY_V1_TRAITS.includes(trait as string))
    && typeof value.reason === 'string'
}

/**
 * Read the entry detection shape from one `detect` command result.
 * @param value - parsed command result.
 * @returns the detected shape, suggested action, traits, and readable reason.
 */
export function readWorkspaceDetectResult(value: unknown): WorkspaceDetectResult {
  if (isJsonRecord(value)
    && isWorkspaceEntryDetection(value.entry)
    && typeof value.message === 'string') {
    return { entry: value.entry, message: value.message }
  }
  throw new WorkspaceClientError(
    'Unexpected response from the Workspace entry detection operation.',
    'unexpectedDetect',
  )
}

function isWorkspaceMigrationBranchSource(value: unknown): value is WorkspaceMigrationBranchSource {
  return value === 'worktree'
    || value === 'metadata-branch'
    || value === 'v2-table'
    || value === 'legacy-table'
    || value === 'integration-branch'
}

function isWorkspaceMigrationRow(value: unknown): value is WorkspaceMigrationRow {
  return isJsonRecord(value)
    && typeof value.slot === 'string' && value.slot !== ''
    && isRepositoryKind(value.type)
    && typeof value.source === 'string'
    && typeof value.branch === 'string'
    && (value.branchSource === undefined || isWorkspaceMigrationBranchSource(value.branchSource))
    && typeof value.directory === 'string'
    && typeof value.contractTag === 'string'
    && typeof value.priority === 'number' && Number.isInteger(value.priority)
    && value.priority >= 1 && value.priority <= 5
    && typeof value.recognizedBy === 'string' && value.recognizedBy !== ''
    && (value.ref === undefined || typeof value.ref === 'string')
}

function isWorkspaceMigrationPlan(value: unknown): value is WorkspaceMigrationPlan {
  return isJsonRecord(value)
    && (value.path === undefined || typeof value.path === 'string')
    && typeof value.title === 'string'
}

function isWorkspaceMigrationPreviewView(value: unknown): value is WorkspaceMigrationPreviewView {
  return isJsonRecord(value)
    && typeof value.sourceRoot === 'string' && value.sourceRoot !== ''
    && typeof value.sourceTitle === 'string'
    && isWorkspaceMigrationPlan(value.workspace)
    && typeof value.targetExists === 'boolean'
    && Array.isArray(value.rows) && value.rows.every(isWorkspaceMigrationRow)
    && Array.isArray(value.warnings) && value.warnings.every(warning => typeof warning === 'string')
    && (value.approvalToken === undefined || typeof value.approvalToken === 'string')
    && typeof value.wrote === 'boolean'
}

/**
 * Read the read-only migration preview shape from one `migrate` result.
 *
 * The panel renders the plan and one row per recognized repository; applying
 * the preview is a separate Host operation and never happens here.
 * @param value - parsed command result.
 * @returns the preview and its readable summary.
 */
export function readWorkspaceMigrationPreview(value: unknown): WorkspaceMigrationPreviewResult {
  if (isJsonRecord(value)
    && isWorkspaceMigrationPreviewView(value.preview)
    && typeof value.message === 'string') {
    return { preview: value.preview, message: value.message }
  }
  throw new WorkspaceClientError(
    'Unexpected response from the migration preview operation.',
    'unexpectedMigrate',
  )
}

function isWorkspaceSummary(value: unknown): value is WorkspaceSummary {
  return isJsonRecord(value)
    && typeof value.root === 'string' && value.root !== ''
    && typeof value.title === 'string'
    && typeof value.initEligible === 'boolean'
    && typeof value.origin === 'string'
    && (value.planningSessionId === undefined || typeof value.planningSessionId === 'string')
    && (value.projectId === undefined || typeof value.projectId === 'string')
    && typeof value.registered === 'boolean'
}

/**
 * Read the confirmed migration result from one `migrate` apply.
 *
 * The Host re-recognized the rows on its side, created the new Workspace and
 * resolved its Domain Lead. A malformed result fails the action instead of
 * presenting the old preview rows as applied.
 * @param value - parsed command result.
 * @returns the new Workspace, its resolution, and the readable summary.
 */
export function readWorkspaceMigrationApply(value: unknown): WorkspaceMigrationApplyResult {
  if (isJsonRecord(value)
    && isWorkspaceMigrationPreviewView(value.preview)
    && value.preview.wrote === true
    && isWorkspaceSummary(value.workspace)
    && typeof value.message === 'string') {
    const binding = readDomainLeadBinding(value)
    return {
      preview: value.preview,
      workspace: value.workspace,
      ...(binding === undefined ? {} : { binding }),
      message: value.message,
    }
  }
  throw new WorkspaceClientError(
    'Unexpected response from the migration apply operation.',
    'unexpectedMigrateApply',
  )
}

/**
 * Read the optional Domain Lead resolution from a create / import result.
 *
 * An older Host omits `binding`; the panel then only refreshes. A malformed
 * value is treated the same way instead of failing a successful write.
 * @param value - parsed command result.
 * @returns the resolution when the Host reported one.
 */
export function readDomainLeadBinding(value: unknown): DomainLeadBindingView | undefined {
  if (!isJsonRecord(value)) return undefined
  const binding = value.binding
  if (!isJsonRecord(binding)) return undefined
  const status = binding.status
  if (status !== 'created' && status !== 'reused' && status !== 'choice-required' && status !== 'rebound') {
    return undefined
  }
  if (binding.planningSessionId !== undefined
    && (typeof binding.planningSessionId !== 'string' || binding.planningSessionId === '')) return undefined
  if (binding.previousPlanningSessionId !== undefined
    && typeof binding.previousPlanningSessionId !== 'string') return undefined
  if (binding.choices !== undefined
    && (!Array.isArray(binding.choices)
      || !binding.choices.every(choice => choice === 'reuse' || choice === 'new'))) return undefined
  if (binding.handoverPrompted !== undefined && typeof binding.handoverPrompted !== 'boolean') return undefined
  return binding as unknown as DomainLeadBindingView
}

function isWorkspacePanelTicketRow(value: unknown): value is WorkspacePanelTicketRow {
  return isJsonRecord(value)
    && typeof value.id === 'string' && value.id !== ''
    && typeof value.feature === 'string' && value.feature !== ''
    && typeof value.number === 'string' && value.number !== ''
    && typeof value.title === 'string'
    && typeof value.execution === 'string'
    && typeof value.stage === 'string'
}

/**
 * Whether a value is the role-specific read-only workbench view the Host
 * returns for an orchestrator (its own run) or a Worker (its own ticket).
 */
export function isWorkspacePanelRoleView(value: unknown): value is WorkspacePanelRoleView {
  if (!isJsonRecord(value)) return false
  if (value.kind === 'orchestrator') {
    return typeof value.feature === 'string' && value.feature !== ''
      && typeof value.runStatus === 'string'
      && Array.isArray(value.tickets) && value.tickets.every(isWorkspacePanelTicketRow)
      && isJsonRecord(value.progress)
      && isNonNegativeCount(value.progress.total)
      && isNonNegativeCount(value.progress.done)
      && (value.stopReason === undefined || typeof value.stopReason === 'string')
      && (value.waitReason === undefined || typeof value.waitReason === 'string')
  }
  if (value.kind === 'worker') return isWorkspacePanelTicketRow(value.ticket)
  return false
}

/**
 * Read the combined Workspace list and bound-init status shape from one
 * command result.
 * @param value - parsed command result.
 * @returns the Workspace summaries and the bound init status.
 */
export function readWorkspaceOverview(value: unknown): WorkspaceOverviewResult {
  if (value !== null && typeof value === 'object') {
    const record = value as { workspaces?: unknown; init?: unknown; role?: unknown; view?: unknown }
    try {
      return {
        workspaces: readWorkspaceList({ workspaces: record.workspaces }),
        init: readInitStatus(record.init),
        ...(isWorkspacePanelSessionRole(record.role) ? { role: record.role } : {}),
        ...(isWorkspacePanelRoleView(record.view) ? { view: record.view } : {}),
      }
    } catch {
      // Report one stable overview error for either malformed half.
    }
  }
  throw new WorkspaceClientError(
    'Unexpected response from the Workspace overview operation.',
    'unexpectedOverview',
  )
}

/**
 * Read the initialization status shape from one command result.
 * @param value - parsed command result.
 * @returns initialization status.
 */
export function readInitStatus(value: unknown): InitStatusResult {
  if (value !== null && typeof value === 'object' && 'found' in value) {
    const found = (value as { found?: unknown }).found
    if (typeof found === 'boolean') return value as InitStatusResult
  }
  throw new WorkspaceClientError('Unexpected response from the initialization status operation.', 'unexpectedStatus')
}

/**
 * Read the initialization claim shape from one command result.
 * @param value - parsed command result.
 * @returns claim result.
 */
export function readInitClaim(value: unknown): InitClaimResult {
  if (value !== null && typeof value === 'object'
    && typeof (value as { found?: unknown }).found === 'boolean'
    && typeof (value as { claimed?: unknown }).claimed === 'boolean') {
    return value as InitClaimResult
  }
  throw new WorkspaceClientError('Unexpected response from the initialization claim operation.', 'unexpectedClaim')
}

/**
 * Read the initialization selection shape from one command result.
 * @param value - parsed command result.
 * @returns selection result.
 */
export function readInitSelect(value: unknown): InitSelectResult {
  if (value !== null && typeof value === 'object'
    && (value as { status?: unknown }).status === 'selected'
    && typeof (value as { range?: unknown }).range === 'number') {
    return value as InitSelectResult
  }
  throw new WorkspaceClientError('Unexpected response from the initialization selection operation.', 'unexpectedSelect')
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isPortfolioAuthorityItem(value: unknown): value is PortfolioAuthorityItem {
  return isJsonRecord(value)
    && typeof value.workspace === 'string' && value.workspace !== ''
    && typeof value.feature === 'string' && value.feature !== ''
}

function isPortfolioAuthorityScope(value: unknown): value is PortfolioAuthorityScope {
  if (!isJsonRecord(value)) return false
  if (value.kind === 'all') return true
  return value.kind === 'selected'
    && Array.isArray(value.items)
    && value.items.every(isPortfolioAuthorityItem)
}

function isNonNegativeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/**
 * Whether a value carries the shared projected feature-state fields: `hasSpec`,
 * `stage`, `flags`, `counts` and the optional `degraded` reason. The two Host
 * list shapes differ only in the feature name field (`name` for the options,
 * `feature` for the archive list), so the projection fields are checked once.
 */
function isFeatureStateProjectionFields(value: Record<string, unknown>): boolean {
  if (typeof value.hasSpec !== 'boolean'
    || typeof value.stage !== 'string' || value.stage === ''
    || !Array.isArray(value.flags)
    || !value.flags.every(flag => typeof flag === 'string' && flag !== '')
    || !isJsonRecord(value.counts)
    || (value.degraded !== undefined && typeof value.degraded !== 'string')) {
    return false
  }
  return isNonNegativeCount(value.counts.total)
    && isNonNegativeCount(value.counts.done)
    && isNonNegativeCount(value.counts.blocked)
    && isNonNegativeCount(value.counts.ready)
}

function isPortfolioAuthorityFeatureOption(value: unknown): value is PortfolioAuthorityFeatureOption {
  return isJsonRecord(value)
    && typeof value.name === 'string' && value.name !== ''
    && isFeatureStateProjectionFields(value)
}

function isPortfolioAuthorityArchivedFeature(value: unknown): value is PortfolioAuthorityArchivedFeature {
  return isJsonRecord(value)
    && typeof value.feature === 'string' && value.feature !== ''
    && isFeatureStateProjectionFields(value)
}

function isPortfolioAuthorityFeatureStateList(value: unknown): value is PortfolioAuthorityFeatureOption[] {
  return Array.isArray(value) && value.every(isPortfolioAuthorityFeatureOption)
}

function isPortfolioAuthorityArchivedFeatureList(value: unknown): value is PortfolioAuthorityArchivedFeature[] {
  return Array.isArray(value) && value.every(isPortfolioAuthorityArchivedFeature)
}

function isPortfolioAuthorityRecord(value: unknown): value is PortfolioAuthorityRecord {
  return isJsonRecord(value)
    && typeof value.id === 'string' && value.id !== ''
    && isPortfolioAuthorityScope(value.scope)
    && typeof value.grantedBy === 'string'
    && typeof value.grantedAt === 'string'
    && typeof value.updatedAt === 'string'
    && (value.status === 'active' || value.status === 'revoked')
    && (value.revokedAt === undefined || typeof value.revokedAt === 'string')
    && (value.revokedBy === undefined || typeof value.revokedBy === 'string')
    && (value.revokeReason === undefined || typeof value.revokeReason === 'string')
}

/**
 * Read the authority status shape from one command result.
 * @param value - parsed command result.
 * @returns the recorded authority (when any), open decisions, and message.
 */
export function readPortfolioAuthorityStatus(value: unknown): PortfolioAuthorityStatusResult {
  if (isJsonRecord(value)
    && (value.authority === undefined || isPortfolioAuthorityRecord(value.authority))
    && Array.isArray(value.openDecisions)
    && value.openDecisions.every(entry => typeof entry === 'string')
    && typeof value.message === 'string') {
    return value as unknown as PortfolioAuthorityStatusResult
  }
  throw new WorkspaceClientError(
    'Unexpected response from the run authority status operation.',
    'unexpectedAuthorityStatus',
  )
}

/** Whether a value is one Workspace option with its aligned feature projection. */
function isPortfolioAuthorityWorkspaceOption(value: unknown): value is PortfolioAuthorityWorkspaceOption {
  return isJsonRecord(value)
    && typeof value.root === 'string' && value.root !== ''
    // An older Host response may omit the title; the shared short-id formatter
    // then falls back to the root. `readPortfolioAuthorityOptions` normalizes a
    // missing title to '' so the rest of the panel always sees a string.
    && (value.title === undefined || typeof value.title === 'string')
    && Array.isArray(value.features)
    && value.features.every(feature => typeof feature === 'string' && feature !== '')
    && (value.featureStates === undefined
      || isPortfolioAuthorityFeatureStateList(value.featureStates))
    && (value.archived === undefined
      || isPortfolioAuthorityArchivedFeatureList(value.archived))
}

/**
 * Read the scope-option shape from one command result.
 *
 * `featureStates` and `archived` are additive: an older Host response
 * without them is still a valid options result, so the panel keeps showing
 * the plain feature names and no archive controls. When present, each entry
 * must carry the whole projection shape.
 * @param value - parsed command result.
 * @returns Workspaces and their feature directories with the optional projection.
 */
export function readPortfolioAuthorityOptions(value: unknown): PortfolioAuthorityOptionsResult {
  if (isJsonRecord(value) && Array.isArray(value.workspaces)
    && value.workspaces.every(isPortfolioAuthorityWorkspaceOption)) {
    return {
      workspaces: value.workspaces.map(normalizePortfolioAuthorityWorkspaceOption),
      message: typeof value.message === 'string' ? value.message : '',
    }
  }
  throw new WorkspaceClientError(
    'Unexpected response from the run authority option operation.',
    'unexpectedAuthorityOptions',
  )
}

/** Fill an older Host's missing Workspace title with '' (root fallback). */
function normalizePortfolioAuthorityWorkspaceOption(
  workspace: PortfolioAuthorityWorkspaceOption,
): PortfolioAuthorityWorkspaceOption {
  return typeof workspace.title === 'string' ? workspace : { ...workspace, title: '' }
}

/**
 * Result of the role-scoped `authority` read route.
 *
 * - `controller`: the authority status plus every Workspace's scope options.
 * - `domain-lead`: its own Workspace's projected options plus the additive
 *   read-only summary of the active run authority projected onto that
 *   Workspace (no full authority status, no other Workspace). An older Host
 *   omits `summary`; the Client then renders no summary line.
 * - `other`: the role marker alone; the Host reads no authority for it.
 */
export type WorkspacePanelAuthorityRead =
  | {
    role: 'controller'
    status: PortfolioAuthorityStatusResult
    options: PortfolioAuthorityOptionsResult
  }
  | {
    role: 'domain-lead'
    workspace?: PortfolioAuthorityWorkspaceOption
    summary?: WorkspacePanelAuthoritySummary
  }
  | { role: 'other' }

/** Whether a value is the Domain Lead's read-only run-authority summary. */
function isWorkspacePanelAuthoritySummary(value: unknown): value is WorkspacePanelAuthoritySummary {
  if (!isJsonRecord(value)
    || typeof value.inScope !== 'boolean'
    || !Array.isArray(value.features)
    || !value.features.every(feature => typeof feature === 'string' && feature !== '')) {
    return false
  }
  if (value.scope !== undefined && value.scope !== 'all' && value.scope !== 'selected') return false
  if (value.grantedBy !== undefined && typeof value.grantedBy !== 'string') return false
  if (value.grantedAt !== undefined && typeof value.grantedAt !== 'string') return false
  if (!value.inScope) return value.features.length === 0
  return (value.scope === 'all' || (value.scope === 'selected' && value.features.length > 0))
    && typeof value.grantedBy === 'string'
    && typeof value.grantedAt === 'string'
}

/**
 * Read the role-scoped authority response from the read route.
 * @param value - parsed read-route JSON value.
 * @returns the validated role-tagged payload.
 */
export function readWorkspacePanelAuthority(value: unknown): WorkspacePanelAuthorityRead {
  if (isJsonRecord(value)) {
    if (value.role === 'controller') {
      return {
        role: 'controller',
        status: readPortfolioAuthorityStatus(value.status),
        options: readPortfolioAuthorityOptions(value.options),
      }
    }
    if (value.role === 'domain-lead') {
      let summary: WorkspacePanelAuthoritySummary | undefined
      if (value.summary !== undefined && value.summary !== null) {
        if (!isWorkspacePanelAuthoritySummary(value.summary)) {
          throw new WorkspaceClientError(
            'Unexpected response from the run authority read.',
            'unexpectedAuthorityRead',
          )
        }
        summary = value.summary
      }
      if (value.workspace === undefined || value.workspace === null) {
        return { role: 'domain-lead', ...(summary === undefined ? {} : { summary }) }
      }
      if (isPortfolioAuthorityWorkspaceOption(value.workspace)) {
        return {
          role: 'domain-lead',
          workspace: normalizePortfolioAuthorityWorkspaceOption(value.workspace),
          ...(summary === undefined ? {} : { summary }),
        }
      }
    } else if (value.role === 'other') {
      return { role: 'other' }
    }
  }
  throw new WorkspaceClientError(
    'Unexpected response from the run authority read.',
    'unexpectedAuthorityRead',
  )
}

/**
 * Read the grant result shape from one command result.
 * @param value - parsed command result.
 * @returns the stored authority.
 */
export function readPortfolioAuthorityGrant(value: unknown): PortfolioAuthorityGrantResult {
  if (isJsonRecord(value) && value.status === 'granted'
    && isPortfolioAuthorityRecord(value.authority)) {
    return value as unknown as PortfolioAuthorityGrantResult
  }
  throw new WorkspaceClientError(
    'Unexpected response from the run authority grant operation.',
    'unexpectedAuthorityGrant',
  )
}

/**
 * Read the revoke result shape from one command result.
 * @param value - parsed command result.
 * @returns the revoked record, or the no-op status.
 */
export function readPortfolioAuthorityRevoke(value: unknown): PortfolioAuthorityRevokeResult {
  if (isJsonRecord(value)
    && (value.status === 'revoked' || value.status === 'none')
    && (value.authority === undefined || isPortfolioAuthorityRecord(value.authority))
    && typeof value.message === 'string') {
    return value as unknown as PortfolioAuthorityRevokeResult
  }
  throw new WorkspaceClientError(
    'Unexpected response from the run authority revoke operation.',
    'unexpectedAuthorityRevoke',
  )
}


/**
 * Read the added repositories from one add-repositories command result.
 * @param value - parsed command result.
 * @returns the rows the Host appended to the repository table.
 */
export function readAddedRepositories(value: unknown): AddedRepository[] {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as { repositories?: unknown }
    if (Array.isArray(record.repositories) && record.repositories.every(isAddedRepository)) {
      return record.repositories
    }
  }
  throw new WorkspaceClientError(
    'Unexpected response from the add-repositories operation.',
    'unexpectedAddRepositories',
  )
}
