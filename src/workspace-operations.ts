/**
 * Workspace entry operations shared by the Agent tool and the panel's session
 * command. One implementation owns layout checks, DSH project registration,
 * and plugin-owned Domain Lead bindings. The Host-resolved Agent is always
 * the acting Session; callers never supply a target Session for binding.
 */

import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, realpath, rm, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionPromptRequest } from '@deepseek-ai/dsh-api-session-controller'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-subagent'
import { inspectWorkspaceLayout, parseWorkspaceIndex, scaffoldWorkspace } from './workspace-layout.js'
import type { WorkspaceLayoutReport } from './workspace-layout.js'
import {
  FEATURE_ARCHIVE_MARKER_NAME,
  FEATURE_ARCHIVE_ROOT_DIRECTORY,
  FEATURE_ARCHIVE_SUMMARY_NAME,
  buildFeatureSummary,
  featureArchiveSessionIds,
  hasArchivedFeatureContent,
  latestLegacyOrchestrator,
  moveFeatureContentToArchive,
  readFeatureArchiveMarker,
  removeFeatureArchiveMarker,
  restoreFeatureContentFromArchive,
  sessionDescendantIds,
  writeFeatureArchiveMarker,
  writeFeatureArchiveSummary,
} from './feature-archive.js'
import type { SessionParentLink } from './feature-archive.js'
import { createFeatureStateOperations } from './feature-state.js'
import type { FeatureStateOperations } from './feature-state.js'
import { createTaskOperations, normalizeTaskFeature } from './task-operations.js'
import type { TaskOperations, TaskView } from './task-operations.js'
import { WorkspaceRunStore, workspaceRunStateKey } from './workspace-run.js'
import { RunGrantStore } from './run-grant.js'
import type { RunGrantRecord } from './run-grant.js'
import type { PortfolioRunAuthorityStore } from './portfolio-run-authority.js'
import { removeArchivedFeatureFromPortfolioRunAuthority } from './portfolio-run-authority-operations.js'
import {
  ensureFixedOrchestratorSession,
  fixedOrchestratorKey,
  markFixedOrchestratorSpawned,
  mutateFixedOrchestratorState,
  orchestratorSessionName,
  pinFixedOrchestratorName,
  readFixedOrchestrator,
} from './orchestrator.js'
import type { FixedOrchestratorRecord } from './orchestrator.js'
import { FinalReviewStore, finalReviewStateKey } from './final-review.js'
import { WorkspaceStore } from './workspace-store.js'
import { NOTIFY_OPERATIONS_SERVICE_NAME } from './notify-operations.js'
import type { NotifyOperations } from './notify-operations.js'
import { workspacesBoundToSession } from './domain-lead-binding.js'
import type { WorkspaceOrigin, WorkspaceRecord, WorkspaceState } from './workspace-store.js'
import type { WorkspaceOperationErrorCode } from './workspace-error-contract.js'
import type { GitRunner } from './git-runner.js'
import { RepositoryAddError, addWorkspaceRepositories } from './repository-add.js'
import type { AddWorkspaceRepositoriesResult } from './repository-add.js'
import type { AddedRepository, RepositoryAddRequest } from './repository-add-contract.js'
import {
  canonicalMigrationTargetPath,
  detectWorkspaceEntryShape,
  inspectWorkbenchMigration,
  isWithinMigrationRoot,
  migrationApprovalToken,
  migrationRepositoryRequests,
  renderMigrationPreview,
  renderWorkspaceEntryDetection,
} from './repository-migration.js'
import type { WorkspaceEntryDetection, WorkspaceMigrationPreview } from './repository-migration.js'
import {
  applyWorkspaceVerifyConfigUpdate,
  readWorkspaceVerifyConfig,
  readWorkspaceVerifyConfigAudit,
  workspaceVerifyConfigAuditPath,
  workspaceVerifyConfigPath,
} from './workspace-verify-config.js'
import type {
  WorkspaceVerificationConfig,
  WorkspaceVerifyConfigAuditEntry,
  WorkspaceVerifyConfigRepoUpdate,
} from './workspace-verify-config.js'
import type { VerificationTiming } from './config.js'

export type { WorkspaceOperationErrorCode } from './workspace-error-contract.js'

/** Typed operation failure carrying a stable code for callers. */
export class WorkspaceOperationError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable reason.
   * @param details - optional structured facts, such as the current Domain Lead.
   */
  constructor(
    readonly code: WorkspaceOperationErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'WorkspaceOperationError'
  }
}

/** One Workspace as the panel and Agent tool see it. */
export interface WorkspaceSummary {
  root: string
  title: string
  initEligible: boolean
  origin: WorkspaceOrigin
  planningSessionId?: string
  projectId?: string
  registered: boolean
}

/** Result of a list operation. */
export interface WorkspaceListResult {
  workspaces: WorkspaceSummary[]
}

/** Common input for paths that may be relative to the acting Session. */
export interface WorkspacePathInput {
  path: string
  agent: Agent
  signal?: AbortSignal
}

/** Result of inspecting one layout. */
export interface WorkspaceInspectResult {
  layout: WorkspaceLayoutReport
}

/** Result of classifying one Workspace entry path. */
export interface WorkspaceDetectEntryResult {
  /** Shape, suggested action, matched v1 traits, and a readable reason. */
  entry: WorkspaceEntryDetection
  /** Human-readable summary of the detection. */
  message: string
}

/** First line of the handover prompt queued to a newly bound Domain Lead. */
export const DOMAIN_LEAD_HANDOVER_MARKER = 'SUPERAGENT_DOMAIN_LEAD_HANDOVER'

/**
 * The two answers a caller may pass back when a Workspace already has a live
 * Domain Lead: keep that Session, or create a new one and unbind the old.
 */
export type DomainLeadChoice = 'reuse' | 'new'

/** How the Host resolved the Domain Lead after a lifecycle action. */
export type DomainLeadBindingStatus = 'created' | 'reused' | 'choice-required' | 'rebound'

/** Result of resolving one Workspace's Domain Lead after create / reuse / migrate. */
export interface DomainLeadBinding {
  /** `choice-required` means nothing changed and the caller must pass a `binding`. */
  status: DomainLeadBindingStatus
  /** The Domain Lead bound after this resolution (the live one for `choice-required`). */
  planningSessionId?: string
  /** The live Domain Lead a `new` choice unbound; its history stays readable. */
  previousPlanningSessionId?: string
  /** The answers accepted when `status` is `choice-required`. */
  choices?: DomainLeadChoice[]
  /** Whether the new Domain Lead Session received the queued handover prompt. */
  handoverPrompted?: boolean
}

/** Result of creating, importing, entering, or releasing one Workspace. */
export interface WorkspaceResult {
  workspace: WorkspaceSummary
  /** Present for create / import: how the Host resolved this Workspace's Domain Lead. */
  binding?: DomainLeadBinding
}

/** Input for archiving or restoring one feature of the bound Workspace. */
export interface FeatureArchiveInput {
  agent: Agent
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** Optional explicit Workspace root; must equal the Session's bound root. */
  path?: string
  signal?: AbortSignal
}

/** One Session the Host refused to archive / unarchive while the feature archive still succeeded. */
export interface FeatureArchiveSessionFailure {
  sessionId: string
  message: string
}

/** What the Host Session archive / unarchive sweep did for one feature. */
export interface FeatureArchiveSessionResult {
  /** Every Session id targeted: the fixed orchestrator plus its Worker Sessions. */
  sessionIds: string[]
  /** Session ids the Host accepted for archive (archive-feature) or unarchive (unarchive-feature). */
  appliedSessionIds: string[]
  /** Sessions that could not be processed; the feature archive itself still succeeded. */
  failures: FeatureArchiveSessionFailure[]
}

/** What a successful feature archive closed in the notification state. */
export interface FeatureArchiveNotificationCleanup {
  /** Subscriptions removed for this (workspace, feature); every chat / thread counted. */
  removedSubscriptions: number
  /** Pending notification entries dropped for this (workspace, feature). */
  removedPending: number
  /** Present when the cleanup failed; the feature archive itself still succeeded. */
  error?: string
}

/** Result of archiving or restoring one feature. */
export interface FeatureArchiveResult {
  workspace: WorkspaceSummary
  feature: string
  /** Whether the feature now carries the archive marker. */
  archived: boolean
  /** ISO 8601 archive time from the marker, when one exists. */
  archivedAt?: string
  /** The bound Domain Lead Session id recorded in the marker, when one exists. */
  archivedBy?: string
  /** Host Session archive facts; absent when the feature had no associated Session. */
  sessionArchive?: FeatureArchiveSessionResult
  /** Notification cleanup done by a successful archive; absent when nothing was removed. */
  notificationCleanup?: FeatureArchiveNotificationCleanup
  message: string
}

/** Input that narrows the legacy Session migration to one Workspace and feature. */
export interface LegacySessionMigrationInput {
  /** Explicit Workspace root; omitted scans every recorded Workspace. */
  workspace?: string
  /** Feature directory name; omitted scans every feature with legacy history. */
  feature?: string
}

/** One feature whose fixed orchestrator was adopted from its legacy history. */
export interface LegacyOrchestratorAdoption {
  workspace: string
  feature: string
  sessionId: string
  /** Grant id of the most recent historical grant that named the adopted Session. */
  grantId?: string
}

/** One already-archived feature whose leftover Sessions were backfilled. */
export interface LegacyArchivedSessionBackfill {
  workspace: string
  feature: string
  /** Every Session associated with the feature at migration time. */
  sessionIds: string[]
  /** Session ids newly archived by this run (already archived ids are skipped). */
  archivedSessionIds: string[]
}

/** What one legacy Session migration run did. */
export interface LegacySessionMigrationReport {
  /** Workspace roots examined. */
  workspaces: string[]
  /** Features whose fixed orchestrator was adopted from the most recent legacy Session. */
  adoptedOrchestrators: LegacyOrchestratorAdoption[]
  /** Already-archived features that received a Session backfill this run. */
  backfilledFeatures: LegacyArchivedSessionBackfill[]
  /** Session ids newly archived by this run, across every feature. */
  archivedSessionIds: string[]
  /** Session archive refusals; a later run retries them. */
  failures: FeatureArchiveSessionFailure[]
}

/** Input for creating one new Workspace. */
export interface WorkspaceCreateInput {
  path: string
  title?: string
  agent: Agent
  /** Answers a `choice-required` binding; a new Workspace normally has none. */
  binding?: DomainLeadChoice
  signal?: AbortSignal
}

/** Input for entering one existing Workspace. */
export interface WorkspaceEnterInput extends WorkspacePathInput {
  takeover?: boolean
}

/** Input for adding a batch of repositories to the bound Workspace. */
export interface AddRepositoriesInput {
  agent: Agent
  /** Optional explicit Workspace root; must equal the Session's bound root. */
  path?: string
  /** Bulk form rows: type, URL or local path, optional branch and slot. */
  repositories: readonly RepositoryAddRequest[]
  signal?: AbortSignal
}

/** Result of adding a batch of repositories to one Workspace. */
export interface AddRepositoriesResult {
  workspace: WorkspaceSummary
  /** Rows appended to the repository table, in submission order. */
  repositories: AddedRepository[]
  /** Every repository-table row after the add, in table order. */
  rows: AddWorkspaceRepositoriesResult['rows']
}

/** Input for the read-only migration preview of an old Workbench directory. */
export interface MigratePreviewInput {
  agent: Agent
  /** Old Workbench directory to read; it is never written. */
  path: string
  /** New Workspace path the human chose; echoed only, never created. */
  target?: string
  /** New Workspace title; the old directory name by default. */
  title?: string
  signal?: AbortSignal
}

/** Result of the read-only migration preview. */
export interface MigratePreviewResult {
  /** New Workspace plan plus every recognized repository row. */
  preview: WorkspaceMigrationPreview
  /** Human-readable summary of the preview. */
  message: string
}

/** Input for applying a migration preview the human confirmed. */
export interface MigrateApplyInput {
  agent: Agent
  /** Old Workbench directory that was previewed; it is only read. */
  path: string
  /** New Workspace path the human confirmed. */
  target: string
  /** New Workspace title; the preview's title by default. */
  title?: string
  /** Must be `true`: the human confirmed the previewed rows and path. */
  confirmed?: boolean
  /** Approval token the preview returned; it binds the confirmation to those rows. */
  approvalToken?: string
  /** Answers a `choice-required` binding; a new Workspace normally has none. */
  binding?: DomainLeadChoice
  signal?: AbortSignal
}

/** Result of a confirmed migration apply. */
export interface MigrateApplyResult {
  /** The freshly recognized rows that were landed; its `wrote` is true. */
  preview: WorkspaceMigrationPreview
  /** The newly created and bound Workspace. */
  workspace: WorkspaceSummary
  /** Rows landed through add-repositories, in recognition order. */
  repositories: AddedRepository[]
  /** Every new-Workspace repository-table row after the apply, in table order. */
  rows: AddWorkspaceRepositoriesResult['rows']
  /** Human-readable summary naming the created Workspace and every landed row. */
  message: string
  /** How the Host resolved the new Workspace's Domain Lead. */
  binding: DomainLeadBinding
}

/** Input for reading one Workspace's verification config and audit trail. */
export interface WorkspaceVerifyConfigReadInput {
  agent: Agent
  /** Optional explicit Workspace root; must equal the Session's bound root. */
  path?: string
  signal?: AbortSignal
}

/** What the bound Domain Lead can read back about the Workspace verify config. */
export interface WorkspaceVerifyConfigReadResult {
  workspace: WorkspaceSummary
  status: 'absent' | 'valid' | 'invalid'
  /** The normalized effective config; present only for a valid file. */
  config?: WorkspaceVerificationConfig
  /** The read-path validation problem; present only for an invalid file. */
  error?: string
  /** Human-readable summary plus the full audit trail. */
  message: string
  /** Absolute path of the config file. */
  configPath: string
  /** Absolute path of the append-only audit trail file. */
  auditPath: string
  /** Audit records in write order (oldest first). */
  audit: WorkspaceVerifyConfigAuditEntry[]
  /** Readable problem with the audit trail, when it could not be parsed. */
  auditError?: string
}

/** Input for one Domain Lead write of the Workspace verification config. */
export interface SetWorkspaceVerifyConfigInput {
  agent: Agent
  /** Optional explicit Workspace root; must equal the Session's bound root. */
  path?: string
  /** New verification timing; omitted keeps the current value. */
  timing?: VerificationTiming
  /** Per-slot command rows; omitted keeps every existing slot entry. */
  repos?: readonly WorkspaceVerifyConfigRepoUpdate[]
  /** The human-confirmed reason recorded with who and when in the audit trail. */
  reason: string
  signal?: AbortSignal
}

/** Result of one verification-config write. */
export interface SetWorkspaceVerifyConfigResult {
  workspace: WorkspaceSummary
  /** The normalized config now on disk and immediately visible to the read path. */
  config: WorkspaceVerificationConfig
  /** The normalized config before the write; `null` when no file existed yet. */
  before: WorkspaceVerificationConfig | null
  /** The trimmed human-confirmed reason recorded in the audit trail. */
  reason: string
  /** Session id of the bound Domain Lead that wrote. */
  by: string
  /** ISO 8601 time the write completed. */
  at: string
  /** Absolute path of the config file written. */
  configPath: string
  /** Absolute path of the audit trail the new record was appended to. */
  auditPath: string
  message: string
}

/** Operations exposed to both callers. */
export interface WorkspaceOperations {
  list(): Promise<WorkspaceListResult>
  inspect(input: WorkspacePathInput): Promise<WorkspaceInspectResult>
  /**
   * Classify one entry path as empty / v2 / v1 / other with a suggested action
   * (create / reuse / migrate / reject). Read-only: a missing path is reported
   * as `empty` and never created. The panel command and the Agent tool both
   * call this one implementation, so no second predicate set exists.
   */
  detectEntry(input: WorkspacePathInput): Promise<WorkspaceDetectEntryResult>
  /**
   * Import (reuse) an existing v2 Workspace. A v1 old workbench directory is
   * refused with a readable migration reason before anything is written, so
   * in-place takeover cannot silently degrade its contract/reference rows.
   * The Host then resolves the Domain Lead: no live one is created and bound;
   * a live one is returned as a reuse / new choice point.
   */
  importWorkspace(
    input: WorkspacePathInput & { title?: string; binding?: DomainLeadChoice },
  ): Promise<WorkspaceResult>
  /**
   * Create a new Workspace and bind a new Domain Lead Session. The acting
   * Session is never bound and its working directory is not changed.
   */
  create(input: WorkspaceCreateInput): Promise<WorkspaceResult>
  enter(input: WorkspaceEnterInput): Promise<WorkspaceResult>
  release(input: WorkspacePathInput): Promise<WorkspaceResult>
  /**
   * Require the acting Session to be the bound Domain Lead of the Workspace
   * whose root is its current working directory. Workers are always rejected.
   * A controller-style caller may name the explicit `workspace` root; a normal
   * Domain Lead may repeat its own bound root but never another Workspace's.
   */
  requireBoundMain(input: { agent: Agent; signal?: AbortSignal; workspace?: string }): Promise<WorkspaceResult>
  /**
   * Add a batch of repositories (dev / contract / reference) to the bound
   * Workspace: clone each URL or local path under the Workspace root, then
   * write every row to the repository table. All-or-nothing: any failure
   * leaves the table unchanged and removes every fetched worktree.
   */
  addRepositories(input: AddRepositoriesInput): Promise<AddRepositoriesResult>
  /**
   * Read an old Workbench directory and preview a Workspace migration: recognize
   * dev / contract / reference repositories through the five priority levels and
   * return the new Workspace plan plus one row per repository. Nothing is
   * created, cloned, or written; the old directory stays byte-identical.
   */
  migratePreview(input: MigratePreviewInput): Promise<MigratePreviewResult>
  /**
   * Apply a migration preview the human confirmed: create the new Workspace
   * with the create semantics (missing or empty directory, unique title,
   * outside the old directory), then land every recognized row through
   * add-repositories (same validation and all-or-nothing rollback), and bind a
   * new Domain Lead Session. The acting Session is never bound and its working
   * directory is not changed. Any failure removes the new Workspace again and
   * leaves nothing registered or bound; the old directory is only read and
   * stays byte-identical.
   */
  migrateApply(input: MigrateApplyInput): Promise<MigrateApplyResult>
  /**
   * Archive one feature of the bound Workspace: write the archive marker
   * inside its `.scratch/<feature>/` directory (time + operator). Only the
   * bound Domain Lead may call it, and only a projection with
   * `stage === 'done'` can be archived. Existing directories and files are
   * left where they are.
   */
  archiveFeature(input: FeatureArchiveInput): Promise<FeatureArchiveResult>
  /**
   * Restore one archived feature: remove its archive marker. Only the bound
   * Domain Lead may call it. The feature directory is untouched.
   */
  unarchiveFeature(input: FeatureArchiveInput): Promise<FeatureArchiveResult>
  /**
   * One-off, idempotent legacy Session migration.
   *
   * For every feature with more than one historical orchestrator Session the
   * most recently used one becomes the feature's fixed orchestrator (the
   * record is adopted, not spawned again) and the older orchestrators plus
   * their Worker Sessions are archived through the Host. Leftover
   * orchestrator / Worker Sessions of already-archived features are
   * backfilled into the Host archive set and recorded on the feature marker.
   * Sessions already in the Host archive set are skipped, so repeating the
   * migration archives nothing twice; unrelated features' Sessions are never
   * addressed. The optional input narrows the scan to one Workspace / feature.
   */
  migrateLegacySessions(input?: LegacySessionMigrationInput): Promise<LegacySessionMigrationReport>
  /**
   * Read the bound Workspace's `.scratch/verify-config.json` through the same
   * read path the verification gate uses, together with the append-only audit
   * trail (old -> new, reason, who, when). Only the bound Domain Lead may call.
   */
  readVerifyConfig(input: WorkspaceVerifyConfigReadInput): Promise<WorkspaceVerifyConfigReadResult>
  /**
   * Write or partially update the bound Workspace's `.scratch/verify-config.json`
   * after the human confirmed the candidate. Validated with the same parser and
   * timing values as the read path; every slot must be in the Workspace's
   * `WORKSPACE.md` repository table. Each change is appended to the audit trail
   * with before / after, the human-confirmed reason, the writer Session id and
   * the ISO time. Only the bound Domain Lead may call; every other Session is
   * refused without writing anything.
   */
  setVerifyConfig(input: SetWorkspaceVerifyConfigInput): Promise<SetWorkspaceVerifyConfigResult>
  /**
   * Observe successful Workspace binding changes (create and enter) after the
   * binding is durable. The returned function removes the listener.
   */
  onBound(listener: (agent: Agent) => void | Promise<void>): () => void
  /**
   * Notify binding listeners for a Domain Lead that another plugin path just
   * bound to a Workspace (for example the panel's initialization selection).
   */
  notifyBound(agent: Agent): Promise<void>
  /**
   * Current Domain Lead Session ids derived from the durable Workspace records.
   * A Session with no entry is an ordinary unbound top-level Session.
   */
  domainLeadSessionIds(): Promise<string[]>
  /**
   * Observe durable changes to the set of bound Domain Lead Sessions. The
   * listener re-reads {@link domainLeadSessionIds}; it is not a "newly bound"
   * signal because one transition can demote an old Domain Lead as well.
   * @param listener - called after the binding change is durable.
   * @returns a disposer that removes the listener.
   */
  onDomainLeadChange(listener: () => void | Promise<void>): () => void
  /**
   * Notify membership listeners for a binding write performed outside this
   * operations object (for example the panel's initialization selection).
   */
  notifyDomainLeadChange(): Promise<void>
}

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Distinct orchestrator Session ids named by a feature's run-grant history.
 *
 * The same fixed orchestrator Session can be named by one grant per run, so the
 * ids are de-duplicated; a blank value or the `none` placeholder is skipped.
 * @param grants - grant records for one Workspace feature.
 * @returns orchestrator Session ids in first-seen order.
 */
function orchestratorIdsOf(grants: readonly RunGrantRecord[]): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  for (const grant of grants) {
    const id = typeof grant.orchestrator === 'string' ? grant.orchestrator.trim() : ''
    if (id === '' || id.toLowerCase() === 'none' || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

/**
 * Name the migration row a bulk-add failure came from, so the error the human
 * reads points at one recognized row instead of only an index.
 * @param error - failure thrown by add-repositories or a registration step.
 * @param preview - preview whose rows were being landed.
 * @returns a leading sentence, or an empty string when the row is unknown.
 */
function migrationRowNote(error: unknown, preview: WorkspaceMigrationPreview): string {
  const details = error !== null && typeof error === 'object' && 'details' in error
    ? (error as { details?: Record<string, unknown> }).details
    : undefined
  const row = details?.row
  if (typeof row !== 'number' || !Number.isInteger(row) || row < 1) return ''
  const slot = preview.rows[row - 1]?.slot
  return slot === undefined
    ? `Migration row ${row} failed: `
    : `Migration row ${row} (${JSON.stringify(slot)}) failed: `
}

/**
 * Render the summary of one applied migration.
 * @param preview - preview whose rows were landed.
 * @param root - canonical root of the new Workspace.
 * @param repositories - rows add-repositories landed, in recognition order.
 * @returns the human-readable result message.
 */
function migrationApplyMessage(
  preview: WorkspaceMigrationPreview,
  root: string,
  repositories: readonly AddedRepository[],
): string {
  const head = `Migrated ${preview.sourceRoot} into the new Workspace ${root} (${preview.workspace.title}) by `
    + 'creating the Workspace and landing every recognized row through add-repositories.'
  if (repositories.length === 0) {
    return `${head} No Git repository was recognized, so the new v2 repository table is empty. `
      + 'The old directory was only read and its bytes are unchanged.'
  }
  const landed = repositories
    .map(repository => `${repository.slot} (${repository.type}, ${repository.branch === '' ? 'unknown branch' : repository.branch})`)
    .join(', ')
  return `${head} Landed ${repositories.length} repository row(s): ${landed}. `
    + 'The old directory was only read and its bytes are unchanged. '
    + 'Contract repositories record contract tag "-", so record each one with superagent_contract_tag set; '
    + 'reference rows stay read-only and are never assigned to a write Task.'
}

function summarize(ctx: Context, record: WorkspaceRecord): WorkspaceSummary {
  const project = ctx.workspaceRegistry.list().find(candidate => (
    ctx.workspaceRegistry.environments.mainDirectory(candidate.defaultEnvironmentId) === record.root
  ))
  return {
    root: record.root,
    title: record.title,
    initEligible: record.initEligible,
    origin: record.origin,
    ...(record.planningSessionId === undefined ? {} : { planningSessionId: record.planningSessionId }),
    ...(project === undefined ? {} : { projectId: String(project.id) }),
    registered: project !== undefined,
  }
}

/** Whether one file is missing (ENOENT) rather than unreadable. */
function isMissingFile(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
}

/**
 * Read the spec the archive summary is built from: the live copy first, then
 * the cold copy, so a retried archive after a partial move still compacts.
 */
async function readArchiveSummarySpec(root: string, feature: string): Promise<string | undefined> {
  const candidates = [
    join(root, '.scratch', feature, 'spec.md'),
    join(root, '.scratch', FEATURE_ARCHIVE_ROOT_DIRECTORY, feature, 'spec.md'),
  ]
  for (const path of candidates) {
    try {
      return await readFile(path, 'utf8')
    } catch (error) {
      if (!isMissingFile(error)) throw error
    }
  }
  return undefined
}

/** The overall-review cycle recorded for one feature, or 0 when none exists. */
async function archiveReviewCycles(root: string, feature: string): Promise<number> {
  const state = await new FinalReviewStore().read()
  const record = state.reviews[finalReviewStateKey(root, feature)]
    ?? Object.values(state.reviews).find(candidate => (
      candidate.workspace === root && candidate.feature === feature
    ))
  return record?.cycle ?? 0
}

/** Readable list of what one restore moved back. */
function describeRestored(restored: { spec: boolean; issues: boolean }): string {
  const parts = [
    ...(restored.spec ? ['spec.md'] : []),
    ...(restored.issues ? ['issues/'] : []),
  ]
  return parts.length === 0 ? 'no cold-stored file' : parts.join(' and ')
}

/** Render one verification config as a short readable summary. */
function describeVerifyConfig(config: WorkspaceVerificationConfig): string {
  const slots = Object.entries(config.repos)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([slot, entry]) => {
      const command = entry.command === undefined ? '(no verify command)' : JSON.stringify(entry.command)
      const setup = entry.setup === undefined ? '' : `, setup ${JSON.stringify(entry.setup)}`
      return `${slot} = ${command} (timeoutMs ${entry.timeoutMs}${setup})`
    })
  return `timing ${config.timing}; ${slots.length === 0 ? 'no slot commands' : slots.join('; ')}`
}

/**
 * Create the plugin's Workspace operation surface.
 * @param ctx - real DSH Host context.
 * @param store - plugin-owned binding store shared by all Workspace operations.
 * @param git - git runner shared with the other domains.
 * @param runAuthorityStore - the shared Portfolio Controller run authority
 * store that grant / revoke also write through. `registerWorkspace` passes
 * `shared.runAuthorityStore`; standalone callers that omit it get an isolated
 * store for the archive cleanup.
 * @returns shared Workspace operations.
 */
export function createWorkspaceOperations(
  ctx: Context,
  store: WorkspaceStore,
  git?: GitRunner,
  runAuthorityStore?: Pick<PortfolioRunAuthorityStore, 'run'>,
): WorkspaceOperations {
  const boundListeners = new Set<(agent: Agent) => void | Promise<void>>()
  const domainLeadChangeListeners = new Set<() => void | Promise<void>>()

  async function notifyBoundListeners(agent: Agent): Promise<void> {
    for (const listener of [...boundListeners]) {
      try {
        await listener(agent)
      } catch (error) {
        ctx.logger.warn('superagent: Workspace bound listener failed: %o', error)
      }
    }
  }

  async function notifyDomainLeadChangeListeners(): Promise<void> {
    for (const listener of [...domainLeadChangeListeners]) {
      try {
        await listener()
      } catch (error) {
        ctx.logger.warn('superagent: Domain Lead membership listener failed: %o', error)
      }
    }
  }

  function assertNormalSession(agent: Agent): void {
    if (agent.session.header.origin === 'subagent') {
      throw new WorkspaceOperationError(
        'worker-not-eligible',
        'Worker (subagent-origin) Sessions can never be bound as a Workspace Domain Lead.',
      )
    }
  }

  /**
   * Describe the repository table and contract tags a newly bound Domain Lead
   * needs to see. A read failure degrades to one readable line instead of
   * failing the binding.
   */
  async function handoverRepositoryLines(root: string): Promise<string[]> {
    try {
      const layout = await inspectWorkspaceLayout(root)
      if (layout.repos.length === 0) {
        return ['- (none) No repository worktree is listed in the repository table yet.']
      }
      return layout.repos.map((repo) => {
        const listed = repo.listed ? '' : ' (worktree present but not listed in the table)'
        return `- ${repo.slot}: type ${repo.type ?? 'dev'}, branch ${repo.branch ?? 'unknown'}, `
          + `contract tag ${repo.contract ?? '-'}${listed}`
      })
    } catch (error) {
      ctx.logger.warn('superagent: reading the repository table for the Domain Lead handover failed: %o', error)
      return [`- (unavailable) The repository table could not be read: ${failureMessage(error)}`]
    }
  }

  /**
   * Build the readable handover prompt for a freshly bound Domain Lead.
   * @param input - Workspace facts and how it entered the lifecycle.
   * @returns the queued prompt text.
   */
  function domainLeadHandoverPrompt(input: {
    root: string
    title: string
    origin: 'create' | 'reuse' | 'migrate'
    initEligible: boolean
    repositories: readonly string[]
  }): string {
    const arrived = input.origin === 'create'
      ? 'creating a new Workspace'
      : input.origin === 'migrate'
        ? 'migrating an old Workbench directory into this Workspace'
        : 'reusing this existing Workspace'
    const lines = [
      DOMAIN_LEAD_HANDOVER_MARKER,
      `You are the Domain Lead of the Superagent Workspace "${input.title}" at ${input.root}.`,
      `The Host bound this Session after ${arrived}. The Session that asked for the lifecycle action is not bound `
        + 'and keeps its own working directory.',
      'Repository and contract status:',
      ...input.repositories,
      input.initEligible
        ? 'This Workspace is initialization eligible and no initialization range is recorded yet. Call the '
          + 'superagent_init tool with action "prepare" from this Session to choose the fixed initialization range, '
          + 'then execute only that range.'
        : 'This Workspace is an existing or migrated Workspace and is not initialization eligible; continue from its '
          + 'documents and context ledger.',
      'You serve only this Workspace. Ask the human before changing anything outside it.',
    ]
    return lines.join('\n')
  }

  /**
   * Queue the handover prompt to the new Domain Lead. Delivery is best effort:
   * the durable binding already exists, so a failed prompt is logged instead of
   * failing the lifecycle action.
   */
  async function queueDomainLeadHandover(agent: Agent, text: string): Promise<boolean> {
    try {
      const request: SessionPromptRequest = {
        requestId: brandString<SessionPromptRequest['requestId']>(randomUUID()),
        sessionId: brandString<SessionPromptRequest['sessionId']>(String(agent.session.header.id)),
        mode: 'queue',
        content: [{ type: 'text', text }],
      }
      await ctx.sessionController.prompt(request, new AbortController().signal)
      return true
    } catch (error) {
      ctx.logger.warn('superagent: queuing the Domain Lead handover prompt failed: %o', error)
      return false
    }
  }

  /**
   * Resolve who is the Domain Lead of one Workspace after a lifecycle action.
   *
   * - No record, empty `planningSessionId`, or an id `ctx.agents.get` cannot
   *   find: create a Domain Lead Session, bind it, and queue a handover prompt.
   * - A live Domain Lead and no choice: change nothing and return the choice
   *   point so the caller can ask the human to reuse or create a new one.
   * - A live Domain Lead and `new`: create and bind a new Session; the old id
   *   is no longer in the record, and its history stays readable.
   * - A live Domain Lead and `reuse`: keep it.
   *
   * The acting Session is never written to `planningSessionId`.
   * @param input - Workspace root, lifecycle origin, and the caller's choice.
   * @returns how the binding was resolved.
   */
  async function resolveDomainLead(input: {
    root: string
    origin: 'create' | 'reuse' | 'migrate'
    choice?: DomainLeadChoice
    signal?: AbortSignal
  }): Promise<DomainLeadBinding> {
    if (input.choice !== undefined && input.choice !== 'reuse' && input.choice !== 'new') {
      throw new WorkspaceOperationError('invalid-request', 'binding must be one of "reuse" or "new".')
    }
    const state = await store.read()
    const record = state.workspaces[input.root]
    if (record === undefined) {
      throw new WorkspaceOperationError('workspace-not-found', `Workspace is not known to this plugin: ${input.root}`)
    }
    const recorded = record.planningSessionId
    const live = recorded === undefined ? undefined : ctx.agents.get(SessionId(recorded))
    if (recorded !== undefined && live !== undefined) {
      if (input.choice === undefined) {
        return {
          status: 'choice-required',
          planningSessionId: recorded,
          choices: ['reuse', 'new'],
        }
      }
      if (input.choice === 'reuse') {
        return { status: 'reused', planningSessionId: recorded }
      }
    }
    input.signal?.throwIfAborted()
    const project = ctx.workspaceRegistry.list().find(candidate => (
      ctx.workspaceRegistry.environments.mainDirectory(candidate.defaultEnvironmentId) === input.root
    ))
    if (project === undefined) {
      throw new WorkspaceOperationError(
        'workspace-not-found',
        `Workspace is not registered as a DSH project: ${input.root}`,
      )
    }
    const created = await ctx.sessionController.create({ workspaceId: project.id })
    const planningSessionId = String(created.sessionId)
    const boundRecord = await store.run(async (draft) => {
      const current = draft.workspaces[input.root]
      if (current === undefined) {
        throw new WorkspaceOperationError('workspace-not-found', `Workspace is not known to this plugin: ${input.root}`)
      }
      const now = new Date().toISOString()
      // 1:1: the new Domain Lead is a fresh Session, yet unbind any other
      // Workspace that somehow names it so no write can leave one Session as
      // two Workspaces' Domain Lead.
      for (const other of workspacesBoundToSession(Object.values(draft.workspaces), planningSessionId)) {
        if (other.root === current.root) continue
        delete other.planningSessionId
        other.updatedAt = now
      }
      current.planningSessionId = planningSessionId
      current.updatedAt = now
      return { ...current }
    })
    await notifyDomainLeadChangeListeners()
    const createdAgent = ctx.agents.get(created.sessionId)
    if (createdAgent !== undefined) await notifyBoundListeners(createdAgent)
    const repositories = await handoverRepositoryLines(input.root)
    const handoverPrompted = createdAgent === undefined
      ? false
      : await queueDomainLeadHandover(createdAgent, domainLeadHandoverPrompt({
          root: boundRecord.root,
          title: boundRecord.title,
          origin: input.origin,
          initEligible: boundRecord.initEligible,
          repositories,
        }))
    const previous = recorded !== undefined && live !== undefined ? recorded : undefined
    return {
      status: previous === undefined ? 'created' : 'rebound',
      planningSessionId,
      ...(previous === undefined ? {} : { previousPlanningSessionId: previous }),
      handoverPrompted,
    }
  }

  function requestPath(input: WorkspacePathInput): string {
    const raw = typeof input.path === 'string' ? input.path.trim() : ''
    if (raw === '' || raw.includes('\0')) {
      throw new WorkspaceOperationError('invalid-path', 'Workspace path must be a non-empty filesystem path.')
    }
    if (isAbsolute(raw)) return resolve(raw)
    return resolve(ctx.workingDirectory.get(input.agent.session), raw)
  }

  async function existingDirectory(input: WorkspacePathInput): Promise<string> {
    const target = requestPath(input)
    let info
    try {
      info = await stat(target)
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        throw new WorkspaceOperationError('workspace-not-found', `Workspace directory does not exist: ${target}`)
      }
      throw error
    }
    if (!info.isDirectory()) {
      throw new WorkspaceOperationError('invalid-path', `Workspace path is not a directory: ${target}`)
    }
    return realpath(target)
  }

  function titleOf(inputTitle: unknown, layout: WorkspaceLayoutReport | undefined, root: string): string {
    if (typeof inputTitle === 'string' && inputTitle.trim() !== '') return inputTitle.trim().split(/\r?\n/u)[0]?.trim() ?? inputTitle.trim()
    if (layout?.title !== undefined && layout.title.trim() !== '') return layout.title.trim()
    return basename(root)
  }

  /**
   * Refuse a title that is already used by another known Workspace. This is a
   * write-time constraint only: existing records are never re-validated, so
   * historic duplicates keep working.
   */
  function assertUniqueWorkspaceTitle(state: WorkspaceState, title: string, ownRoot?: string): void {
    const clash = Object.values(state.workspaces)
      .find(record => record.root !== ownRoot && record.title === title)
    if (clash === undefined) return
    throw new WorkspaceOperationError(
      'workspace-title-duplicate',
      `Workspace titles must be unique: "${title}" is already used by ${clash.root}. Rename this Workspace and try again.`,
      { title, root: clash.root },
    )
  }

  const requireBoundMainImpl = async (
    input: { agent: Agent; signal?: AbortSignal; workspace?: string },
  ): Promise<WorkspaceResult> => {
    const agent = input.agent
    assertNormalSession(agent)
    const cwd = ctx.workingDirectory.get(agent.session)
    if (typeof cwd !== 'string' || cwd.trim() === '') {
      throw new WorkspaceOperationError(
        'not-main-session',
        'not-main-session: The current Session has no working directory bound to a Superagent Workspace.',
      )
    }
    let root
    try {
      root = await realpath(cwd)
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        throw new WorkspaceOperationError(
          'workspace-not-found',
          `workspace-not-found: Workspace directory does not exist: ${cwd}`,
        )
      }
      throw error
    }
    const state = await store.read()
    const record = state.workspaces[root]
    if (record === undefined) {
      throw new WorkspaceOperationError(
        'workspace-not-found',
        `workspace-not-found: The current Session working directory is not a Superagent Workspace: ${root}`,
      )
    }
    const sessionId = String(agent.session.header.id)
    if (record.planningSessionId !== sessionId) {
      throw new WorkspaceOperationError(
        'not-main-session',
        `not-main-session: Workspace ${root} is bound to Domain Lead ${record.planningSessionId ?? 'none'}, not ${sessionId}.`,
        { planningSessionId: record.planningSessionId },
      )
    }
    if (typeof input.workspace === 'string' && input.workspace.trim() !== '') {
      let requested
      try {
        requested = await realpath(input.workspace.trim())
      } catch {
        throw new WorkspaceOperationError(
          'workspace-not-found',
          `workspace-not-found: The explicitly named Workspace does not exist: ${input.workspace.trim()}`,
        )
      }
      if (requested !== root) {
        throw new WorkspaceOperationError(
          'not-main-session',
          `not-main-session: The explicitly named Workspace ${requested} is not the bound Workspace of this Session (${root}).`,
          { workspace: requested, boundWorkspace: root },
        )
      }
    }
    return { workspace: summarize(ctx, record) }
  }

  let featureStates: FeatureStateOperations | undefined
  let archiveTaskOperations: TaskOperations | undefined

  /**
   * The ticket reader shared by the archive gate and the summary input. One
   * instance keeps the two reads on the same implementation; the summary needs
   * the full Task views (execution entries), which the projection does not
   * expose.
   */
  function archiveTasks(self: WorkspaceOperations): TaskOperations {
    if (archiveTaskOperations === undefined) {
      archiveTaskOperations = createTaskOperations(ctx, self)
    }
    return archiveTaskOperations
  }

  /**
   * The shared feature-state projection, built lazily only when archive needs
   * the `stage === 'done'` gate. It uses the same derivation (and the same
   * ticket reader) as `superagent_status`, so the gate cannot drift.
   */
  function archiveFeatureStates(self: WorkspaceOperations): FeatureStateOperations {
    if (featureStates === undefined) {
      featureStates = createFeatureStateOperations(ctx, { tasks: archiveTasks(self) })
    }
    return featureStates
  }

  function archiveFeatureName(input: string): string {
    try {
      return normalizeTaskFeature(input)
    } catch (error) {
      throw new WorkspaceOperationError(
        'invalid-request',
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  /**
   * Collect every Session associated with one feature's archive: its fixed
   * orchestrator Session, every legacy orchestrator Session named by its
   * run-grant history, plus every Worker Session known from the tickets
   * (all `## Executions` entries, so historical runs count too), the run
   * record's Worker references and the orchestrators' Session header links and
   * DSH subagent catalogs.
   *
   * The grant-derived orchestrators are the Sessions the legacy migration
   * archived when it retired the non-fixed orchestrators of an active feature:
   * reading them here keeps archive, unarchive and a later re-archive on the
   * same Session set.
   *
   * Reads are best-effort: a missing or malformed auxiliary state file never
   * prevents the existing feature-archive flow from running.
   */
  async function archiveSessionTargets(
    root: string,
    feature: string,
    tasks: readonly TaskView[],
  ): Promise<string[]> {
    let orchestratorId: string | undefined
    try {
      orchestratorId = (await readFixedOrchestrator(root, feature))?.sessionId
    } catch (error) {
      ctx.logger.warn('superagent: reading the fixed orchestrator for %s failed: %o', feature, error)
    }
    const orchestratorIds: string[] = []
    if (orchestratorId !== undefined) orchestratorIds.push(orchestratorId)
    const workerIds: (string | undefined)[] = []
    for (const task of tasks) {
      workerIds.push(task.worker)
      for (const entry of task.executionEntries) workerIds.push(entry.worker)
    }
    try {
      const record = (await new WorkspaceRunStore().read()).runs[workspaceRunStateKey(root, feature)]
      if (record !== undefined) {
        for (const result of Object.values(record.progress?.tasks ?? {})) workerIds.push(result.worker)
        for (const task of Object.values(record.tasks ?? {})) workerIds.push(task.lastWorker)
      }
    } catch (error) {
      ctx.logger.warn('superagent: reading the run record for %s failed while collecting sessions: %o', feature, error)
    }
    try {
      const grants = Object.values((await new RunGrantStore().read()).grants)
        .filter(grant => grant.workspace === root && grant.feature === feature)
      for (const id of orchestratorIdsOf(grants)) {
        if (!orchestratorIds.includes(id)) orchestratorIds.push(id)
        workerIds.push(id)
      }
    } catch (error) {
      ctx.logger.warn('superagent: reading the run grants for %s failed while collecting sessions: %o', feature, error)
    }
    const descendantIds: string[] = []
    if (orchestratorIds.length > 0) {
      // The Session header's `parentSession` chain finds historical Workers
      // even when an orchestrator's subagent catalog is unreadable, exactly
      // like the legacy Session migration.
      try {
        const links = (await ctx.sessionQuery.filterSessions([])).map((record): SessionParentLink => {
          const parent = record.header.parentSession
          return parent === undefined
            ? { sessionId: String(record.header.id) }
            : { sessionId: String(record.header.id), parentSessionId: String(parent) }
        })
        descendantIds.push(...sessionDescendantIds(links, orchestratorIds))
      } catch (error) {
        ctx.logger.warn('superagent: listing sessions for %s failed while collecting descendants: %o', feature, error)
      }
      if (typeof ctx.subagents?.listDescendants === 'function') {
        for (const id of orchestratorIds) {
          try {
            const rows = await ctx.subagents.listDescendants(SessionId(id))
            for (const row of rows) {
              if (row.kind === 'child') descendantIds.push(String(row.id))
            }
          } catch (error) {
            ctx.logger.warn('superagent: listing descendant sessions of orchestrator %s failed: %o', id, error)
          }
        }
      }
    }
    return featureArchiveSessionIds({ orchestratorId, workerIds, descendantIds })
  }

  /**
   * Call the DSH Host's Session archive / unarchive API for every Session of
   * one feature. One refused Session is recorded and the remaining Sessions
   * are still tried; this function never throws, so the feature-archive flow
   * (marker moves, unarchive restore) is never broken by a Session failure.
   */
  async function sweepFeatureSessions(
    feature: string,
    sessionIds: readonly string[],
    direction: 'archive' | 'unarchive',
  ): Promise<FeatureArchiveSessionResult> {
    const appliedSessionIds: string[] = []
    const failures: FeatureArchiveSessionFailure[] = []
    const registry = ctx.workspaceRegistry
    const run = direction === 'archive' ? registry?.archiveSession : registry?.unarchiveSession
    if (typeof run === 'function') {
      for (const sessionId of sessionIds) {
        try {
          if (direction === 'archive') await registry.archiveSession(SessionId(sessionId))
          else await registry.unarchiveSession(SessionId(sessionId))
          appliedSessionIds.push(sessionId)
        } catch (error) {
          failures.push({ sessionId, message: failureMessage(error) })
          ctx.logger.warn(
            'superagent: Host %s session %s for feature %s failed: %o',
            direction, sessionId, feature, error,
          )
        }
      }
    }
    return { sessionIds: [...sessionIds], appliedSessionIds, failures }
  }

  /**
   * Look up the shared notification operations lazily and close one archived
   * feature's subscriptions. The workspace domain is registered before the
   * notification runtime, so the lookup happens at archive time. A missing
   * service or a failed notification write is reported in the result but never
   * turns the already durable feature archive into a failure.
   */
  async function closeArchivedFeatureNotifications(
    root: string,
    feature: string,
  ): Promise<FeatureArchiveNotificationCleanup | undefined> {
    const candidate: unknown = typeof ctx.get === 'function'
      ? ctx.get(NOTIFY_OPERATIONS_SERVICE_NAME)
      : undefined
    const operations = candidate === null || candidate === undefined
      ? undefined
      : candidate as Pick<NotifyOperations, 'clearFeature'>
    try {
      return await clearArchivedFeatureNotifications(operations, root, feature)
    } catch (error) {
      ctx.logger.warn(
        'superagent: clearing notification subscriptions for archived feature %s failed: %o',
        feature, error,
      )
      return { removedSubscriptions: 0, removedPending: 0, error: failureMessage(error) }
    }
  }

  /**
   * Drop one successfully archived feature from the selected Portfolio
   * Controller run authority scope.
   *
   * The archive is the trigger, so no human command record is needed here.
   * The mutation goes through `shared.runAuthorityStore`, the same serialized
   * store instance grant / revoke use, and the existence check happens inside
   * its `run` callback so a concurrent grant or revoke cannot be overwritten.
   * An `all` scope, a missing record, or a record that does not name this pair
   * is not rewritten. A revoked selected record that still names the pair
   * loses the pair but keeps its revoked status and revocation fields. A
   * failure is reported in the archive message instead of turning the already
   * durable archive into a failure.
   * @param root - canonical Workspace root.
   * @param feature - feature directory name under `.scratch/`.
   * @returns one readable note, or the empty string when nothing changed.
   */
  async function clearArchivedFeatureRunAuthority(
    root: string,
    feature: string,
  ): Promise<string> {
    try {
      const removed = await removeArchivedFeatureFromPortfolioRunAuthority(
        runAuthorityStore,
        root,
        feature,
      )
      return removed
        ? 'Removed the archived feature from the Portfolio Controller run authority\'s selected scope; '
          + 'unarchiving does not restore it.'
        : ''
    } catch (error) {
      ctx.logger.warn(
        'superagent: clearing the run authority scope for archived feature %s failed: %o',
        feature, error,
      )
      return `The Portfolio Controller run authority scope could not be cleared: ${failureMessage(error)}.`
    }
  }

  /** One readable sentence describing the notification cleanup of an archive. */
  function featureNotificationCleanupNote(
    cleanup: FeatureArchiveNotificationCleanup | undefined,
  ): string {
    if (cleanup === undefined) return ''
    const parts: string[] = []
    if (cleanup.removedSubscriptions > 0) {
      parts.push(`Closed ${cleanup.removedSubscriptions} Feishu notification subscription(s) for this feature.`)
    }
    if (cleanup.removedPending > 0) {
      parts.push(`Cleared ${cleanup.removedPending} pending notification(s) for this feature.`)
    }
    if (cleanup.error !== undefined) {
      parts.push(`The notification subscriptions could not be cleared: ${cleanup.error}.`)
    }
    return parts.join(' ')
  }

  /**
   * One readable sentence describing a Session archive sweep, appended to the
   * feature archive / unarchive message. Failures are named but never turned
   * into an error: the feature archive itself already succeeded.
   */
  function featureSessionArchiveNote(
    outcome: FeatureArchiveSessionResult,
    verb: 'Archived' | 'Unarchived',
  ): string {
    const parts: string[] = []
    if (outcome.appliedSessionIds.length > 0) {
      parts.push(`${verb} ${outcome.appliedSessionIds.length} associated Session(s) through the Host session archive.`)
    }
    if (outcome.failures.length > 0) {
      parts.push(
        `The Host session archive could not ${verb === 'Archived' ? 'archive' : 'unarchive'} `
        + `${outcome.failures.length} Session(s): `
        + outcome.failures.map(failure => `${failure.sessionId} (${failure.message})`).join('; ') + '.',
      )
    }
    return parts.join(' ')
  }

  /**
   * Collect the Sessions to restore after the cold feature content is back in
   * the live directory. The marker's recorded ids come first, then the Session
   * set re-derived from the restored tickets / orchestrator record; unarchiving
   * an id that is not archived is a Host no-op, so the union is safe.
   */
  async function unarchiveRestoredSessions(
    root: string,
    feature: string,
    input: FeatureArchiveInput,
    recordedSessionIds: readonly string[] = [],
  ): Promise<FeatureArchiveSessionResult> {
    let targets: string[] = []
    try {
      const listing = await archiveTasks(operations).list({
        agent: input.agent,
        feature,
        workspace: root,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      targets = await archiveSessionTargets(root, feature, listing.tasks)
    } catch (error) {
      ctx.logger.warn('superagent: collecting the sessions to unarchive %s failed: %o', feature, error)
    }
    const sessionIds = featureArchiveSessionIds({
      workerIds: [...recordedSessionIds, ...targets],
    })
    return await sweepFeatureSessions(feature, sessionIds, 'unarchive')
  }

  /** The Session ids currently held in the Host registry's global archive set. */
  async function hostArchivedSessionIds(): Promise<Set<string>> {
    const ids = new Set<string>()
    try {
      for (const id of ctx.workspaceRegistry.archivedSessionIds ?? []) ids.add(String(id))
    } catch (error) {
      ctx.logger.warn('superagent: reading the Host archived session set failed: %o', error)
    }
    return ids
  }

  /**
   * One-off, idempotent migration of the pre-fixed-orchestrator Session
   * history and of the leftover Sessions of already-archived features.
   *
   * The Host archive set is the idempotency ledger: a Session already in it is
   * never sent to `archiveSession` again, so a repeated run archives nothing
   * twice. A Session the Host refuses stays out of the set and is retried by a
   * later run. Only Sessions tied to the addressed feature are ever candidates.
   */
  async function migrateLegacySessionsImpl(
    input: LegacySessionMigrationInput = {},
  ): Promise<LegacySessionMigrationReport> {
    const report: LegacySessionMigrationReport = {
      workspaces: [],
      adoptedOrchestrators: [],
      backfilledFeatures: [],
      archivedSessionIds: [],
      failures: [],
    }
    const onlyWorkspace = typeof input.workspace === 'string' ? input.workspace.trim() : ''
    const onlyFeature = typeof input.feature === 'string' ? input.feature.trim() : ''

    const workspaceState = await store.read()
    const grantState = await new RunGrantStore().read()
    const allGrants = Object.values(grantState.grants)
    const roots = new Set<string>(Object.keys(workspaceState.workspaces))
    for (const grant of allGrants) roots.add(grant.workspace)
    if (onlyWorkspace !== '') roots.add(onlyWorkspace)

    const archived = await hostArchivedSessionIds()

    let sessionLinksCache: SessionParentLink[] | undefined
    let sessionLinksUnavailable = false

    /** Session header parent links, loaded once per migration run. */
    async function sessionLinks(): Promise<SessionParentLink[] | undefined> {
      if (sessionLinksCache !== undefined) return sessionLinksCache
      if (sessionLinksUnavailable) return undefined
      try {
        const records = await ctx.sessionQuery.filterSessions([])
        sessionLinksCache = records.map((record) => {
          const parent = record.header.parentSession
          return parent === undefined
            ? { sessionId: String(record.header.id) }
            : { sessionId: String(record.header.id), parentSessionId: String(parent) }
        })
        return sessionLinksCache
      } catch (error) {
        sessionLinksUnavailable = true
        ctx.logger.warn('superagent: listing sessions for the legacy session migration failed: %o', error)
        return undefined
      }
    }

    /**
     * Whether the Session-header listing confirms this id is not a Session.
     * An unavailable listing cannot confirm absence, so it is not treated as
     * missing (the caller then keeps the recorded fixed orchestrator).
     */
    async function sessionMissing(sessionId: string): Promise<boolean> {
      const links = await sessionLinks()
      if (links === undefined) return false
      return !links.some(link => link.sessionId === sessionId)
    }

    /**
     * Every Session below the given roots: header `parentSession` descendants
     * plus the DSH subagent catalog descendants, de-duplicated. The catalog
     * read is best-effort so a missing / corrupt catalog never blocks the
     * header-derived answer.
     */
    async function descendantSessionIds(rootIds: readonly string[]): Promise<string[]> {
      if (rootIds.length === 0) return []
      const links = await sessionLinks()
      const ids = new Set<string>(links === undefined ? [] : sessionDescendantIds(links, rootIds))
      for (const rootId of rootIds) {
        try {
          const rows = await ctx.subagents.listDescendants(SessionId(rootId))
          for (const row of rows) {
            if (row.kind === 'child') ids.add(String(row.id))
          }
        } catch (error) {
          ctx.logger.warn('superagent: listing descendant sessions of %s failed: %o', rootId, error)
        }
      }
      return [...ids]
    }

    /**
     * Archive the candidate Sessions the Host has not archived yet. A
     * Session already in the archive set is skipped (that is the "never
     * archive twice" guarantee); a refusal is reported and retried next run.
     */
    async function archiveLegacySessionTargets(
      feature: string,
      sessionIds: readonly string[],
      archivedSet: Set<string>,
    ): Promise<{ applied: string[]; failures: FeatureArchiveSessionFailure[] }> {
      const applied: string[] = []
      const failures: FeatureArchiveSessionFailure[] = []
      const registry = ctx.workspaceRegistry
      if (typeof registry?.archiveSession !== 'function') return { applied, failures }
      for (const sessionId of sessionIds) {
        if (archivedSet.has(sessionId)) continue
        try {
          await registry.archiveSession(SessionId(sessionId))
          archivedSet.add(sessionId)
          applied.push(sessionId)
        } catch (error) {
          failures.push({ sessionId, message: failureMessage(error) })
          ctx.logger.warn(
            'superagent: legacy session migration could not archive session %s for feature %s: %o',
            sessionId, feature, error,
          )
        }
      }
      return { applied, failures }
    }

    /** Feature directories under `.scratch/` carrying an archive marker. */
    async function archivedFeatureNames(root: string): Promise<string[]> {
      let entries
      try {
        entries = await readdir(join(root, '.scratch'), { withFileTypes: true })
      } catch (error) {
        if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return []
        throw error
      }
      const names: string[] = []
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name === FEATURE_ARCHIVE_ROOT_DIRECTORY) continue
        try {
          if ((await readFeatureArchiveMarker(root, entry.name)) !== undefined) names.push(entry.name)
        } catch (error) {
          ctx.logger.warn('superagent: reading the archive marker of %s failed: %o', entry.name, error)
        }
      }
      return names.sort()
    }

    for (const root of [...roots].sort()) {
      if (onlyWorkspace !== '' && root !== onlyWorkspace) continue
      report.workspaces.push(root)

      let archivedFeatures: string[] = []
      try {
        archivedFeatures = await archivedFeatureNames(root)
      } catch (error) {
        ctx.logger.warn('superagent: listing archived features of %s failed: %o', root, error)
      }
      const archivedFeatureSet = new Set(archivedFeatures)

      const grantsByFeature = new Map<string, RunGrantRecord[]>()
      for (const grant of allGrants) {
        if (grant.workspace !== root) continue
        const bucket = grantsByFeature.get(grant.feature)
        if (bucket === undefined) grantsByFeature.set(grant.feature, [grant])
        else bucket.push(grant)
      }

      const features = new Set<string>([...archivedFeatureSet, ...grantsByFeature.keys()])
      for (const feature of [...features].sort()) {
        if (onlyFeature !== '' && feature !== onlyFeature) continue
        const featureGrants = grantsByFeature.get(feature) ?? []
        const orchestratorIds = orchestratorIdsOf(featureGrants)
        let fixed: FixedOrchestratorRecord | undefined
        let fixedReadFailed = false
        try {
          fixed = await readFixedOrchestrator(root, feature)
        } catch (error) {
          fixedReadFailed = true
          ctx.logger.warn('superagent: reading the fixed orchestrator for %s failed during migration: %o', feature, error)
        }
        if (fixedReadFailed) continue

        if (archivedFeatureSet.has(feature)) {
          // Already-archived feature: archive every leftover orchestrator /
          // Worker Session this feature still has, then record the full set on
          // its marker so unarchiving restores exactly those Sessions.
          const marker = await readFeatureArchiveMarker(root, feature)
          if (marker === undefined) continue
          const workerIds: (string | undefined)[] = []
          for (const id of marker.sessionIds ?? []) workerIds.push(id)
          if (fixed?.sessionId !== undefined) workerIds.push(fixed.sessionId)
          for (const id of orchestratorIds) workerIds.push(id)

          try {
            const listing = await archiveTasks(operations).listForProjection({
              workspace: root,
              feature,
              archived: true,
            })
            for (const task of listing.tasks) {
              workerIds.push(task.worker)
              for (const entry of task.executionEntries) workerIds.push(entry.worker)
            }
          } catch (error) {
            ctx.logger.warn('superagent: reading archived tickets for %s during session migration failed: %o', feature, error)
          }
          try {
            const record = (await new WorkspaceRunStore().read()).runs[workspaceRunStateKey(root, feature)]
            if (record !== undefined) {
              for (const result of Object.values(record.progress?.tasks ?? {})) workerIds.push(result.worker)
              for (const task of Object.values(record.tasks ?? {})) workerIds.push(task.lastWorker)
            }
          } catch (error) {
            ctx.logger.warn('superagent: reading the run record for %s during session migration failed: %o', feature, error)
          }

          const allOrchestratorIds = [...orchestratorIds]
          if (fixed !== undefined && !allOrchestratorIds.includes(fixed.sessionId)) {
            allOrchestratorIds.push(fixed.sessionId)
          }
          const targets = featureArchiveSessionIds({
            orchestratorId: fixed?.sessionId ?? latestLegacyOrchestrator(featureGrants)?.sessionId,
            workerIds,
            descendantIds: await descendantSessionIds(allOrchestratorIds),
          })
          const swept = await archiveLegacySessionTargets(feature, targets, archived)
          report.archivedSessionIds.push(...swept.applied)
          report.failures.push(...swept.failures)

          const recorded = marker.sessionIds ?? []
          const merged = featureArchiveSessionIds({ workerIds: [...recorded, ...targets] })
          const markerChanged = merged.length !== recorded.length
            || merged.some((id, index) => id !== recorded[index])
          if (markerChanged) {
            try {
              await writeFeatureArchiveMarker(root, feature, {
                ...(marker.archivedAt === undefined ? {} : { archivedAt: marker.archivedAt }),
                archivedBy: marker.archivedBy ?? 'session-lifecycle/03-backfill',
                sessionIds: merged,
              })
            } catch (error) {
              ctx.logger.warn('superagent: updating the archive marker Session ids for %s failed: %o', feature, error)
            }
          }
          if (swept.applied.length > 0 || markerChanged) {
            report.backfilledFeatures.push({
              workspace: root,
              feature,
              sessionIds: targets,
              archivedSessionIds: swept.applied,
            })
          }
          continue
        }

        // Active feature: adopt the most recent legacy orchestrator Session as
        // the fixed one (once) and archive every older orchestrator plus the
        // Worker Sessions below it.
        let fixedId = fixed?.sessionId
        const latest = latestLegacyOrchestrator(featureGrants)
        // The most recently used grant orchestrator is the answer whenever one
        // exists. This also replaces a placeholder fixed record (reserved at
        // first finalisation, never materialised) whose id is not one of the
        // feature's real orchestrator Sessions.
        if (latest !== undefined && latest.sessionId !== fixedId) {
          const legacyName = latest.lastGrantId === undefined
            ? undefined
            : orchestratorSessionName(feature, latest.lastGrantId)
          if (fixed === undefined) {
            const ensured = await ensureFixedOrchestratorSession({
              workspace: root,
              feature,
              sessionId: latest.sessionId,
              ...(latest.firstIssuedAt === undefined ? {} : { at: latest.firstIssuedAt }),
            })
            if (ensured.record.sessionId === latest.sessionId) {
              if (legacyName !== undefined) {
                await pinFixedOrchestratorName({
                  workspace: root,
                  feature,
                  sessionId: latest.sessionId,
                  name: legacyName,
                })
              }
              await markFixedOrchestratorSpawned({
                workspace: root,
                feature,
                sessionId: latest.sessionId,
                ...(latest.lastIssuedAt === undefined ? {} : { at: latest.lastIssuedAt }),
              })
              fixedId = latest.sessionId
              report.adoptedOrchestrators.push({
                workspace: root,
                feature,
                sessionId: latest.sessionId,
                ...(latest.lastGrantId === undefined ? {} : { grantId: latest.lastGrantId }),
              })
            } else {
              // A concurrent writer recorded a different fixed Session first.
              fixedId = ensured.record.sessionId
            }
          } else if (fixed.spawnedAt === undefined) {
            // A record already exists. Replace it only when it is still an
            // unmaterialised placeholder: no `spawnedAt` and its Session does
            // not exist (docs/detail/runs.md). A materialised fixed
            // orchestrator is never switched away from by a later legacy grant;
            // that grant's orchestrator stays an old orchestrator to archive.
            const placeholderSessionId = fixed.sessionId
            const replaced = await mutateFixedOrchestratorState(async (state) => {
              const record = state.orchestrators[fixedOrchestratorKey(root, feature)]
              // Re-check inside the singleton's serialized mutation: another
              // writer may have replaced or materialised the placeholder while
              // this migration was waiting for its turn.
              if (record === undefined || record.sessionId !== placeholderSessionId) return false
              if (record.spawnedAt !== undefined) return false
              if (!(await sessionMissing(record.sessionId))) return false
              record.sessionId = latest.sessionId
              if (legacyName !== undefined) record.name = legacyName
              if (latest.firstIssuedAt !== undefined) record.createdAt = latest.firstIssuedAt
              record.spawnedAt = latest.lastIssuedAt ?? new Date().toISOString()
              return true
            })
            if (replaced) {
              fixedId = latest.sessionId
              report.adoptedOrchestrators.push({
                workspace: root,
                feature,
                sessionId: latest.sessionId,
                ...(latest.lastGrantId === undefined ? {} : { grantId: latest.lastGrantId }),
              })
            }
          }
        }

        const olderOrchestratorIds = orchestratorIds.filter(id => id !== fixedId)
        if (olderOrchestratorIds.length === 0) continue
        const targets = featureArchiveSessionIds({
          workerIds: olderOrchestratorIds,
          descendantIds: await descendantSessionIds(olderOrchestratorIds),
        })
        const keep = fixedId === undefined
          ? new Set<string>()
          : new Set<string>([fixedId, ...(await descendantSessionIds([fixedId]))])
        const swept = await archiveLegacySessionTargets(
          feature,
          targets.filter(id => !keep.has(id)),
          archived,
        )
        report.archivedSessionIds.push(...swept.applied)
        report.failures.push(...swept.failures)
      }
    }
    return report
  }

  /**
   * Undo a partially applied migration: forget the plugin record and remove the
   * new Workspace (or empty an existing directory again). The old Workbench
   * directory is never touched and the acting Session's working directory was
   * never changed, so there is nothing to restore there. Failures are collected
   * so the caller can report them.
   * @param options - new Workspace root, target, and whether the target existed.
   * @returns one readable note per cleanup step that failed.
   */
  async function rollbackMigratedWorkspace(options: {
    root: string
    target: string
    existed: boolean
  }): Promise<string[]> {
    const failures: string[] = []
    let removedDomainLead = false
    try {
      await store.run(async (state) => {
        const record = state.workspaces[options.root]
        removedDomainLead = record?.planningSessionId !== undefined && record.planningSessionId !== ''
        delete state.workspaces[options.root]
      })
      // The rollback may remove a Domain Lead written by resolveDomainLead
      // before a later step failed. Recompute the live role masks after the
      // durable deletion so that Session cannot keep the Domain Lead surface.
      if (removedDomainLead) await notifyDomainLeadChangeListeners()
    } catch (error) {
      failures.push(`the plugin Workspace record (${failureMessage(error)})`)
    }
    try {
      if (options.existed) {
        for (const entry of await readdir(options.target)) {
          await rm(join(options.target, entry), { recursive: true, force: true })
        }
      } else {
        await rm(options.target, { recursive: true, force: true })
      }
    } catch (error) {
      failures.push(`the new Workspace at ${options.target} (${failureMessage(error)})`)
    }
    return failures
  }

  const operations: WorkspaceOperations = {
    async list() {
      const state = await store.read()
      const workspaces = Object.values(state.workspaces)
        .map(record => summarize(ctx, record))
        .sort((left, right) => left.title.localeCompare(right.title) || left.root.localeCompare(right.root))
      return { workspaces }
    },

    async inspect(input) {
      const root = await existingDirectory(input)
      const layout = await inspectWorkspaceLayout(root)
      return { layout }
    },

    async detectEntry(input) {
      const target = requestPath(input)
      const entry = await detectWorkspaceEntryShape(target)
      return { entry, message: renderWorkspaceEntryDetection(entry) }
    },

    async importWorkspace(input) {
      const root = await existingDirectory(input)
      const entry = await detectWorkspaceEntryShape(root)
      if (entry.shape === 'v1') {
        throw new WorkspaceOperationError(
          'invalid-request',
          `import refused: ${entry.reason} Nothing was written; the old directory is unchanged.`,
          { shape: entry.shape, traits: entry.traits, suggestedAction: entry.suggestedAction },
        )
      }
      const layout = await inspectWorkspaceLayout(root)
      if (!layout.valid) {
        throw new WorkspaceOperationError(
          'layout-invalid',
          `Workspace layout is incomplete: ${layout.missing.join(', ')}`,
          { missing: layout.missing },
        )
      }
      await store.run(async (state) => {
        const existing = state.workspaces[root]
        const currentTitle = existing?.title ?? titleOf(input.title, layout, root)
        if (existing === undefined) assertUniqueWorkspaceTitle(state, currentTitle)
        await ctx.workspaceRegistry.create(root, currentTitle)
        const now = new Date().toISOString()
        if (existing === undefined) {
          state.workspaces[root] = {
            root,
            title: currentTitle,
            initEligible: false,
            origin: 'imported',
            createdAt: now,
            updatedAt: now,
          }
        }
        return currentTitle
      })
      // Reuse resolves the Domain Lead like create / migrate: the importing
      // Session is never bound. A live Domain Lead turns into the reuse / new
      // choice point instead of being replaced silently.
      const binding = await resolveDomainLead({
        root,
        origin: 'reuse',
        ...(input.binding === undefined ? {} : { choice: input.binding }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      const state = await store.read()
      return { workspace: summarize(ctx, state.workspaces[root]), binding }
    },

    async create(input) {
      const agent = input.agent
      assertNormalSession(agent)
      const target = requestPath(input)
      let existingRoot: string | undefined
      try {
        const info = await stat(target)
        if (!info.isDirectory()) {
          throw new WorkspaceOperationError('invalid-path', `Workspace path is not a directory: ${target}`)
        }
        const entries = await readdir(target)
        if (entries.length > 0) {
          throw new WorkspaceOperationError(
            'workspace-exists',
            `Workspace path already exists and is not empty: ${target}. Import or enter the existing Workspace instead.`,
          )
        }
        existingRoot = await realpath(target)
      } catch (error) {
        if (error instanceof WorkspaceOperationError) throw error
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
          // The directory is created inside the serialized store run, after
          // the title check, so a refused duplicate leaves no empty folder.
        } else {
          throw error
        }
      }
      const created = await store.run(async (state) => {
        let root = existingRoot
        if (root === undefined) {
          assertUniqueWorkspaceTitle(state, titleOf(input.title, undefined, target))
          await mkdir(target, { recursive: true })
          root = await realpath(target)
        }
        if (state.workspaces[root] !== undefined) {
          throw new WorkspaceOperationError('workspace-exists', `Workspace is already known to this plugin: ${root}`)
        }
        const title = titleOf(input.title, undefined, root)
        assertUniqueWorkspaceTitle(state, title, root)
        await scaffoldWorkspace(root, title)
        await ctx.workspaceRegistry.create(root, title)
        const now = new Date().toISOString()
        // The acting Session is only the entry caller. It is not bound here:
        // the Host resolves the Workspace's own Domain Lead after the action,
        // and the caller keeps its working directory.
        state.workspaces[root] = {
          root,
          title,
          initEligible: true,
          origin: 'created',
          createdAt: now,
          updatedAt: now,
        }
        return { root, title }
      })
      const binding = await resolveDomainLead({
        root: created.root,
        origin: 'create',
        ...(input.binding === undefined ? {} : { choice: input.binding }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      const state = await store.read()
      return { workspace: summarize(ctx, state.workspaces[created.root]), binding }
    },

    async enter(input) {
      const agent = input.agent
      assertNormalSession(agent)
      const root = await existingDirectory(input)
      const layout = await inspectWorkspaceLayout(root)
      if (!layout.valid) {
        throw new WorkspaceOperationError(
          'layout-invalid',
          `Workspace layout is incomplete: ${layout.missing.join(', ')}`,
          { missing: layout.missing },
        )
      }
      const sessionId = String(agent.session.header.id)
      let membershipChanged = false
      const result = await store.run(async (state) => {
        const existing = state.workspaces[root]
        const currentMain = existing?.planningSessionId
        if (currentMain !== undefined && currentMain !== sessionId && input.takeover !== true) {
          throw new WorkspaceOperationError(
            'user-action-required',
            `user-action-required: Workspace ${root} is bound to Domain Lead ${currentMain}. `
              + 'Ask the user to use the Superagent Workbench panel\'s Take over control.',
            { planningSessionId: currentMain },
          )
        }
        // 1:1: a Domain Lead Session serves exactly one Workspace. Bind the
        // new Workspace only after the old binding is released; never turn a
        // plain enter / takeover into a silent second binding.
        const otherBindings = workspacesBoundToSession(Object.values(state.workspaces), sessionId)
          .filter(record => record.root !== root)
        if (otherBindings.length > 0) {
          const bound = otherBindings.map(record => record.root).join(', ')
          throw new WorkspaceOperationError(
            'user-action-required',
            `user-action-required: Session ${sessionId} is already the Domain Lead of ${bound}. `
              + 'A Domain Lead Session serves exactly one Workspace. Release that Workspace first '
              + `(superagent_workspace action "release" with path ${JSON.stringify(bound)}), then enter ${root}. `
              + 'Nothing was changed.',
            { planningSessionId: sessionId, boundWorkspace: bound },
          )
        }
        const title = existing?.title ?? titleOf(undefined, layout, root)
        if (existing === undefined) assertUniqueWorkspaceTitle(state, title)
        await ctx.workspaceRegistry.create(root, title)
        await ctx.workingDirectory.set(agent, root, input.signal)
        const now = new Date().toISOString()
        const record: WorkspaceRecord = existing === undefined
          ? {
              root,
              title,
              initEligible: false,
              origin: 'discovered',
              planningSessionId: sessionId,
              createdAt: now,
              updatedAt: now,
            }
          : {
              ...existing,
              planningSessionId: sessionId,
              updatedAt: now,
            }
        state.workspaces[root] = record
        membershipChanged = currentMain !== sessionId
        return { workspace: summarize(ctx, record) }
      })
      if (membershipChanged) await notifyDomainLeadChangeListeners()
      await notifyBoundListeners(agent)
      return result
    },

    async release(input) {
      const agent = input.agent
      const root = await existingDirectory(input)
      const sessionId = String(agent.session.header.id)
      let membershipChanged = false
      const result = await store.run(async (state) => {
        const record = state.workspaces[root]
        if (record === undefined) {
          throw new WorkspaceOperationError('workspace-not-found', `Workspace is not known to this plugin: ${root}`)
        }
        if (record.planningSessionId === undefined) return { workspace: summarize(ctx, record) }
        if (record.planningSessionId !== sessionId) {
          throw new WorkspaceOperationError(
            'not-main-session',
            `Workspace ${root} is bound to Domain Lead ${record.planningSessionId}, not ${sessionId}.`,
            { planningSessionId: record.planningSessionId },
          )
        }
        delete record.planningSessionId
        record.updatedAt = new Date().toISOString()
        membershipChanged = true
        return { workspace: summarize(ctx, record) }
      })
      if (membershipChanged) await notifyDomainLeadChangeListeners()
      return result
    },

    requireBoundMain: requireBoundMainImpl,

    async addRepositories(input) {
      if (git === undefined) {
        throw new WorkspaceOperationError(
          'invalid-request',
          'Repository onboarding requires the shared local Git runner.',
        )
      }
      const binding = await requireBoundMainImpl({
        agent: input.agent,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(input.path === undefined ? {} : { workspace: input.path }),
      })
      const result = await addWorkspaceRepositories({
        workspaceRoot: binding.workspace.root,
        repositories: input.repositories,
        git,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      return {
        workspace: binding.workspace,
        repositories: result.repositories,
        rows: result.rows,
      }
    },

    async migratePreview(input) {
      assertNormalSession(input.agent)
      const source = requestPath({ path: input.path, agent: input.agent })
      const target = typeof input.target === 'string' && input.target.trim() !== ''
        ? requestPath({ path: input.target, agent: input.agent })
        : undefined
      const preview = await inspectWorkbenchMigration({
        root: source,
        ...(target === undefined ? {} : { target }),
        ...(input.title === undefined ? {} : { title: input.title }),
      })
      return { preview, message: renderMigrationPreview(preview) }
    },

    async migrateApply(input) {
      const agent = input.agent
      assertNormalSession(agent)
      if (git === undefined) {
        throw new WorkspaceOperationError(
          'invalid-request',
          'Migration apply requires the shared local Git runner.',
        )
      }
      if (input.confirmed !== true) {
        throw new WorkspaceOperationError(
          'invalid-request',
          'A migration is applied only after the human confirmed the preview. Call migrate with confirmed: true '
            + 'and the approvalToken the preview returned; without confirmation migrate only previews and writes '
            + 'nothing.',
        )
      }
      const source = requestPath({ path: input.path, agent })
      const rawTarget = typeof input.target === 'string' ? input.target.trim() : ''
      if (rawTarget === '') {
        throw new WorkspaceOperationError(
          'invalid-request',
          'target is required to apply a migration: it names the new Workspace path the human confirmed.',
        )
      }
      const target = requestPath({ path: rawTarget, agent })
      // Re-recognize on the Host: the applied rows are always the fresh ones,
      // never rows a caller echoed back from an older preview.
      const preview = await inspectWorkbenchMigration({
        root: source,
        target,
        ...(input.title === undefined ? {} : { title: input.title }),
      })
      const expectedToken = preview.approvalToken
        ?? migrationApprovalToken({
          sourceRoot: preview.sourceRoot,
          workspace: preview.workspace,
          rows: preview.rows,
        })
      const providedToken = typeof input.approvalToken === 'string' ? input.approvalToken.trim() : ''
      if (providedToken === '') {
        throw new WorkspaceOperationError(
          'invalid-request',
          'approvalToken is required to apply a migration: run migrate without confirmed first, show the rows to '
            + 'the human, and pass the approvalToken it returned with the confirmation. Nothing was written.',
        )
      }
      if (providedToken !== expectedToken) {
        throw new WorkspaceOperationError(
          'invalid-request',
          'The migration preview changed since that approvalToken was issued (the old directory, target, title, or '
            + 'a recognized row differs). Run migrate without confirmed again, show the new rows to the human, and '
            + 'apply with the new approvalToken. Nothing was written.',
          { name: 'migration-approval-stale' },
        )
      }
      if (isWithinMigrationRoot(preview.sourceRoot, await canonicalMigrationTargetPath(target))) {
        throw new WorkspaceOperationError(
          'invalid-request',
          `The new Workspace path ${target} is inside the old Workbench directory ${preview.sourceRoot}; choose a `
            + 'path outside it so the old directory stays untouched. Nothing was written.',
        )
      }
      // Every row must already carry the one branch the preview showed. A
      // missing branch is not silently replaced by the source's default
      // branch: that is exactly the preview/checkout divergence this apply
      // must never produce.
      const branchless = preview.rows.filter(row => row.branch === '').map(row => row.slot)
      if (branchless.length > 0) {
        throw new WorkspaceOperationError(
          'invalid-request',
          `The migration preview resolves no branch for ${branchless.map(slot => JSON.stringify(slot)).join(', ')}; `
            + "a migration never falls back to a source's default branch. Check out a branch in the old worktree (or "
            + 'record one in its table / .dsh-workspace.json) and preview the migration again. Nothing was written.',
          { slots: branchless, name: 'migration-branch-unresolved' },
        )
      }
      let existed = false
      try {
        const info = await stat(target)
        if (!info.isDirectory()) {
          throw new WorkspaceOperationError(
            'invalid-path',
            `The new Workspace path is not a directory: ${target}. Nothing was written.`,
          )
        }
        if ((await readdir(target)).length > 0) {
          throw new WorkspaceOperationError(
            'workspace-exists',
            `The new Workspace path already exists and is not empty: ${target}. Choose a missing path or an empty `
              + 'directory. Nothing was written.',
          )
        }
        existed = true
      } catch (error) {
        if (error instanceof WorkspaceOperationError) throw error
        if (!(error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error
      }
      const before = await store.read()
      assertUniqueWorkspaceTitle(before, preview.workspace.title)
      let root = target
      try {
        await scaffoldWorkspace(target, preview.workspace.title)
        root = await realpath(target)
        const added = preview.rows.length === 0
          ? undefined
          : await addWorkspaceRepositories({
              workspaceRoot: root,
              repositories: migrationRepositoryRequests(preview.rows),
              git,
              // The apply carries the preview's resolved branches only; never
              // let a row fall through to the source's default branch.
              requireBranch: true,
              ...(input.signal === undefined ? {} : { signal: input.signal }),
            })
        await store.run(async (state) => {
          if (state.workspaces[root] !== undefined) {
            throw new WorkspaceOperationError(
              'workspace-exists',
              `Workspace is already known to this plugin: ${root}`,
            )
          }
          assertUniqueWorkspaceTitle(state, preview.workspace.title, root)
          const now = new Date().toISOString()
          state.workspaces[root] = {
            root,
            title: preview.workspace.title,
            initEligible: false,
            origin: 'created',
            createdAt: now,
            updatedAt: now,
          }
        })
        await ctx.workspaceRegistry.create(root, preview.workspace.title)
        // The migration is landed; the Host now binds this Workspace's own
        // Domain Lead. The acting Session is never bound and keeps its cwd.
        const binding = await resolveDomainLead({
          root,
          origin: 'migrate',
          ...(input.binding === undefined ? {} : { choice: input.binding }),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        const state = await store.read()
        const repositories = added?.repositories ?? []
        return {
          preview: { ...preview, wrote: true },
          workspace: summarize(ctx, state.workspaces[root]),
          repositories,
          rows: added?.rows ?? [],
          message: migrationApplyMessage(preview, root, repositories),
          binding,
        }
      } catch (error) {
        const cleanup = await rollbackMigratedWorkspace({ root, target, existed })
        const code = error instanceof WorkspaceOperationError
          ? error.code
          : error instanceof RepositoryAddError ? error.code : 'repository-add-failed'
        const cleanupNote = cleanup.length === 0
          ? (existed
              ? `The new Workspace ${target} was emptied again and nothing was registered or bound.`
              : `The new Workspace ${target} was removed and nothing was registered or bound.`)
          : `The new Workspace could not be fully rolled back: ${cleanup.join('; ')}. Nothing was registered or bound.`
        throw new WorkspaceOperationError(
          code,
          `${migrationRowNote(error, preview)}${failureMessage(error)} ${cleanupNote} `
            + 'The old Workbench directory was not modified.',
          error instanceof WorkspaceOperationError ? error.details : {},
        )
      }
    },

    async archiveFeature(input) {
      const binding = await requireBoundMainImpl({
        agent: input.agent,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(input.path === undefined ? {} : { workspace: input.path }),
      })
      const root = binding.workspace.root
      const feature = archiveFeatureName(input.feature)
      const state = await archiveFeatureStates(operations).feature({
        agent: input.agent,
        workspace: root,
        feature,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      if (state.stage !== 'done') {
        throw new WorkspaceOperationError(
          'invalid-request',
          `Cannot archive feature ${JSON.stringify(feature)}: only a feature in stage "done" can be archived `
            + `(its current stage is ${JSON.stringify(state.stage)}). `
            + 'Archiving is for stable features whose tickets are all done with a current pass overall review.',
        )
      }
      const existing = await readFeatureArchiveMarker(root, feature)
      if (existing !== undefined) {
        // The files are already compacted; re-archiving stays an idempotent
        // file no-op, but still retries the Host Session sweep so a Session
        // the Host refused earlier can be archived on a later call.
        let retryTargets: string[] = []
        try {
          retryTargets = await archiveSessionTargets(root, feature, [])
        } catch (error) {
          ctx.logger.warn('superagent: collecting retry sessions for %s failed: %o', feature, error)
        }
        const sessionIds = featureArchiveSessionIds({
          workerIds: [...(existing.sessionIds ?? []), ...retryTargets],
        })
        const sessionArchive = await sweepFeatureSessions(feature, sessionIds, 'archive')
        const sessionNote = featureSessionArchiveNote(sessionArchive, 'Archived')
        const notificationCleanup = await closeArchivedFeatureNotifications(root, feature)
        const notificationNote = featureNotificationCleanupNote(notificationCleanup)
        // Re-archiving is also a write path for the authority consequence: old
        // data or an interrupted earlier archive may still name this pair.
        const authorityNote = await clearArchivedFeatureRunAuthority(root, feature)
        return {
          workspace: binding.workspace,
          feature,
          archived: true,
          ...(existing.archivedAt === undefined ? {} : { archivedAt: existing.archivedAt }),
          ...(existing.archivedBy === undefined ? {} : { archivedBy: existing.archivedBy }),
          ...(sessionIds.length === 0 ? {} : { sessionArchive }),
          ...(notificationCleanup === undefined ? {} : { notificationCleanup }),
          message: `Feature ${JSON.stringify(feature)} is already archived; the archive marker, `
            + `cold-stored specification and ${FEATURE_ARCHIVE_SUMMARY_NAME} were left unchanged.`
            + (sessionNote === '' ? '' : ` ${sessionNote}`)
            + (notificationNote === '' ? '' : ` ${notificationNote}`)
            + (authorityNote === '' ? '' : ` ${authorityNote}`),
        }
      }

      // Read the summary inputs before the move: the spec and the full ticket
      // views (including Execution entries) disappear from the live directory.
      const spec = await readArchiveSummarySpec(root, feature)
      if (spec === undefined) {
        throw new WorkspaceOperationError(
          'invalid-request',
          `Cannot archive feature ${JSON.stringify(feature)}: its spec.md is missing, `
            + 'so there is nothing to compact into a summary.',
        )
      }
      const listing = await archiveTasks(operations).list({
        agent: input.agent,
        feature,
        workspace: root,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      const archivedAt = new Date().toISOString()
      const reworkCount = listing.tasks.reduce(
        (total, task) => total + Math.max(0, task.executionEntries.length - 1),
        0,
      )
      const summary = buildFeatureSummary({
        feature,
        archivedAt,
        spec,
        tasks: listing.tasks.map(task => ({
          id: task.id,
          execution: task.execution,
          executionEntries: task.executionEntries,
        })),
        statistics: {
          ...state.counts,
          reviewCycles: await archiveReviewCycles(root, feature),
          reworkCount,
        },
      })

      // Collect the Sessions while the tickets are still live: their full
      // Execution histories name every historical Worker, and the fixed
      // orchestrator record names the Session whose subagent catalog holds
      // them. Collection is best-effort: it must never block the archive flow.
      let sessionIds: string[] = []
      try {
        sessionIds = await archiveSessionTargets(root, feature, listing.tasks)
      } catch (error) {
        ctx.logger.warn('superagent: collecting the sessions to archive with %s failed: %o', feature, error)
      }

      let moved
      let marker
      try {
        moved = await moveFeatureContentToArchive(root, feature)
        await writeFeatureArchiveSummary(root, feature, summary)
        marker = await writeFeatureArchiveMarker(root, feature, {
          archivedAt,
          archivedBy: String(input.agent.session.header.id),
          sessionIds,
        })
      } catch (error) {
        // A partial move must not leave the live feature looking empty while
        // no marker marks it archived. Put back whatever moved; the summary is
        // derived and is removed by the restore.
        try {
          await restoreFeatureContentFromArchive(root, feature)
        } catch {
          // The original failure is the useful one; keep it.
        }
        throw error
      }

      // Only after the feature is durably archived do we ask the Host to
      // archive its Sessions, so a refused / failed feature archive never
      // archives a Session. A Session failure is reported, not thrown: the
      // existing feature archive already succeeded.
      const sessionArchive = await sweepFeatureSessions(feature, sessionIds, 'archive')
      const sessionNote = featureSessionArchiveNote(sessionArchive, 'Archived')
      // The feature is durably archived at this point; close its notification
      // subscriptions and pending entries so nothing still targets it.
      const notificationCleanup = await closeArchivedFeatureNotifications(root, feature)
      const notificationNote = featureNotificationCleanupNote(notificationCleanup)
      // The feature is durably archived at this point; drop its selected
      // run-authority pair so the effective scope no longer names it.
      const authorityNote = await clearArchivedFeatureRunAuthority(root, feature)
      const movedParts = [
        ...(moved.spec ? ['spec.md'] : []),
        ...(moved.issues ? ['issues/'] : []),
      ]
      return {
        workspace: binding.workspace,
        feature,
        archived: true,
        archivedAt: marker.archivedAt,
        archivedBy: marker.archivedBy,
        ...(sessionIds.length === 0 ? {} : { sessionArchive }),
        ...(notificationCleanup === undefined ? {} : { notificationCleanup }),
        message: `Archived feature ${JSON.stringify(feature)}: compacted it into `
          + `.scratch/${FEATURE_ARCHIVE_ROOT_DIRECTORY}/${feature}/${FEATURE_ARCHIVE_SUMMARY_NAME}`
          + `${movedParts.length === 0 ? '' : `, moved ${movedParts.join(' and ')} there`}`
          + `, and wrote .scratch/${feature}/${FEATURE_ARCHIVE_MARKER_NAME} `
          + `(archivedAt ${marker.archivedAt}, archivedBy ${marker.archivedBy}). `
          + 'The archived content is cold storage: full reads skip it, search still finds it.'
          + (sessionNote === '' ? '' : ` ${sessionNote}`)
          + (notificationNote === '' ? '' : ` ${notificationNote}`)
          + (authorityNote === '' ? '' : ` ${authorityNote}`),
      }
    },

    async unarchiveFeature(input) {
      const binding = await requireBoundMainImpl({
        agent: input.agent,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(input.path === undefined ? {} : { workspace: input.path }),
      })
      const root = binding.workspace.root
      const feature = archiveFeatureName(input.feature)
      const existing = await readFeatureArchiveMarker(root, feature)
      if (existing === undefined) {
        // A complete cold copy without a marker is a half-written archive or a
        // leftover; do not pretend it is active content.
        if (await hasArchivedFeatureContent(root, feature)) {
          const restored = await restoreFeatureContentFromArchive(root, feature)
          const sessionArchive = await unarchiveRestoredSessions(root, feature, input)
          const sessionNote = featureSessionArchiveNote(sessionArchive, 'Unarchived')
          return {
            workspace: binding.workspace,
            feature,
            archived: false,
            ...(sessionArchive.sessionIds.length === 0 ? {} : { sessionArchive }),
            message: `Feature ${JSON.stringify(feature)} had no archive marker but had cold-stored content; `
              + `restored ${describeRestored(restored)}.`
              + (sessionNote === '' ? '' : ` ${sessionNote}`),
          }
        }
        return {
          workspace: binding.workspace,
          feature,
          archived: false,
          message: `Feature ${JSON.stringify(feature)} was not archived; no archive marker was present.`,
        }
      }
      const recordedSessionIds = existing.sessionIds ?? []
      const restored = await restoreFeatureContentFromArchive(root, feature)
      // The marker recorded the Session set at archive time; the restored
      // tickets and the fixed orchestrator record let a legacy marker without
      // that list (and any Session added later) still be restored.
      const sessionArchive = await unarchiveRestoredSessions(root, feature, input, recordedSessionIds)
      await removeFeatureArchiveMarker(root, feature)
      const sessionNote = featureSessionArchiveNote(sessionArchive, 'Unarchived')
      return {
        workspace: binding.workspace,
        feature,
        archived: false,
        ...(sessionArchive.sessionIds.length === 0 ? {} : { sessionArchive }),
        message: `Unarchived feature ${JSON.stringify(feature)}: removed its archive marker`
          + `${restored.spec || restored.issues ? ` and restored ${describeRestored(restored)}` : ''}`
          + `${restored.summary ? `; ${FEATURE_ARCHIVE_SUMMARY_NAME} was removed with the archive directory` : ''}.`
          + (sessionNote === '' ? '' : ` ${sessionNote}`),
      }
    },

    migrateLegacySessions(input = {}) {
      return migrateLegacySessionsImpl(input)
    },

    async readVerifyConfig(input) {
      const binding = await requireBoundMainImpl({
        agent: input.agent,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(input.path === undefined ? {} : { workspace: input.path }),
      })
      const root = binding.workspace.root
      input.signal?.throwIfAborted()
      const read = await readWorkspaceVerifyConfig(root)
      const auditRead = await readWorkspaceVerifyConfigAudit(root)
      const auditPath = workspaceVerifyConfigAuditPath(root)
      const configPath = workspaceVerifyConfigPath(root)
      const lines: string[] = []
      if (read.status === 'absent') {
        lines.push(`Workspace verification config is not set at ${read.path}; the profile verify table is the fallback.`)
      } else if (read.status === 'invalid') {
        lines.push(read.message)
      } else {
        lines.push(`Workspace verification config at ${read.path}: ${describeVerifyConfig(read.config)}.`)
      }
      if (auditRead.status === 'invalid') {
        lines.push(`Verification-config audit trail at ${auditRead.path} is invalid: ${auditRead.error}.`)
      } else if (auditRead.entries.length === 0) {
        lines.push(`No verification-config audit record exists yet at ${auditPath}.`)
      } else {
        lines.push(`Verification-config audit trail (${auditPath}), oldest first:`)
        for (const entry of auditRead.entries) {
          lines.push(
            `- ${entry.at} by ${entry.by}: ${entry.reason}. `
              + `Before: ${entry.before === null ? '(no file)' : JSON.stringify(entry.before)} `
              + `-> After: ${JSON.stringify(entry.after)}`,
          )
        }
      }
      return {
        workspace: binding.workspace,
        status: read.status,
        ...(read.status === 'valid' ? { config: read.config } : {}),
        ...(read.status === 'invalid' ? { error: read.error } : {}),
        message: lines.join('\n'),
        configPath,
        auditPath,
        audit: auditRead.entries,
        ...(auditRead.status === 'invalid' ? { auditError: auditRead.error } : {}),
      }
    },

    async setVerifyConfig(input) {
      const binding = await requireBoundMainImpl({
        agent: input.agent,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(input.path === undefined ? {} : { workspace: input.path }),
      })
      const root = binding.workspace.root
      input.signal?.throwIfAborted()
      let allowedSlots: string[]
      try {
        const index = parseWorkspaceIndex(await readFile(join(root, 'WORKSPACE.md'), 'utf8'))
        if (!index.tablePresent) {
          throw new WorkspaceOperationError(
            'invalid-request',
            `Cannot set the Workspace verification config: ${join(root, 'WORKSPACE.md')} has no repository table.`,
          )
        }
        allowedSlots = index.repos.map(row => row.slot)
      } catch (error) {
        if (error instanceof WorkspaceOperationError) throw error
        throw new WorkspaceOperationError(
          'invalid-request',
          `Cannot set the Workspace verification config: the repository slots could not be read from `
            + `${join(root, 'WORKSPACE.md')} (${failureMessage(error)}).`,
        )
      }
      const by = String(input.agent.session.header.id)
      const updated = await applyWorkspaceVerifyConfigUpdate({
        workspace: root,
        allowedSlots,
        ...(input.timing === undefined ? {} : { timing: input.timing }),
        ...(input.repos === undefined ? {} : { repos: input.repos }),
        reason: input.reason,
        by,
      })
      if (!updated.ok) throw new WorkspaceOperationError('invalid-request', updated.error)
      const { entry } = updated
      return {
        workspace: binding.workspace,
        config: updated.after,
        before: updated.before,
        reason: entry.reason,
        by: entry.by,
        at: entry.at,
        configPath: updated.configPath,
        auditPath: updated.auditPath,
        message: `Updated Workspace verification config at ${updated.configPath} (${describeVerifyConfig(updated.after)}). `
          + `reason: ${entry.reason}; by Domain Lead ${entry.by}; at ${entry.at}. `
          + `Before: ${entry.before === null ? '(no file)' : JSON.stringify(entry.before)}. `
          + `After: ${JSON.stringify(entry.after)}. `
          + `Audit trail: ${updated.auditPath}. The verification read path sees this config immediately.`,
      }
    },

    onBound(listener) {
      boundListeners.add(listener)
      return () => {
        boundListeners.delete(listener)
      }
    },

    async notifyBound(agent) {
      await notifyBoundListeners(agent)
    },

    async domainLeadSessionIds() {
      const state = await store.read()
      return [...new Set(
        Object.values(state.workspaces)
          .map(record => record.planningSessionId)
          .filter((sessionId): sessionId is string => sessionId !== undefined),
      )]
    },

    onDomainLeadChange(listener) {
      domainLeadChangeListeners.add(listener)
      return () => {
        domainLeadChangeListeners.delete(listener)
      }
    },

    async notifyDomainLeadChange() {
      await notifyDomainLeadChangeListeners()
    },
  }
  return operations
}

/**
 * Close one archived feature's notification subscriptions through the shared
 * notification operations service the plugin exposes. `archiveFeature` is the
 * one path behind both the `superagent_workspace archive-feature` tool and the
 * panel command, so both close the same state. A missing service (a stripped
 * test context, or a Host without the notification runtime) is a no-op;
 * `undefined` is returned when nothing was removed so the caller omits the
 * result field.
 * @param operations - the shared notification operations, when available.
 * @param workspace - canonical Workspace root.
 * @param feature - feature directory name under `.scratch/`.
 * @returns the removed counts, or undefined when nothing was removed.
 */
export async function clearArchivedFeatureNotifications(
  operations: Pick<NotifyOperations, 'clearFeature'> | undefined,
  workspace: string,
  feature: string,
): Promise<FeatureArchiveNotificationCleanup | undefined> {
  if (operations === undefined) return undefined
  const cleared = await operations.clearFeature({ workspace, feature })
  if (cleared.removedSubscriptions.length === 0 && cleared.removedPending === 0) return undefined
  return {
    removedSubscriptions: cleared.removedSubscriptions.length,
    removedPending: cleared.removedPending,
  }
}

/**
 * Run the one-off legacy Session migration without holding the shared
 * Workspace operations instance. The plugin's shared operations expose the
 * same `migrateLegacySessions` method; this entry lets tests and one-off
 * callers reach the same implementation.
 * @param ctx - real DSH Host context.
 * @param input - optional Workspace / feature narrowing.
 * @param store - plugin Workspace store (a fresh one by default).
 * @returns what the migration run did.
 */
export async function migrateLegacyFeatureSessions(
  ctx: Context,
  input: LegacySessionMigrationInput = {},
  store: WorkspaceStore = new WorkspaceStore(),
): Promise<LegacySessionMigrationReport> {
  return await createWorkspaceOperations(ctx, store).migrateLegacySessions(input)
}
