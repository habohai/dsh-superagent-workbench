/**
 * Right-sidebar panel body: the controller's single-entry Workspace area
 * (one path input, Host shape detection, and only the inputs the detected
 * shape needs), the Workspace entry/enter cards, and the fixed
 * initialization-range form and its prompt lifecycle.
 *
 * The panel only renders returned facts and explicit user input. It never
 * reads the filesystem, asks Agent questions, or invents a default range.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { INIT_RANGES, REQUIREMENT_SOURCE_PENDING } from '../init-contract.js'
import type { InitRange, InitStatusResult } from '../init-contract.js'
import { WORKSPACE_REPOSITORIES_CHANGED_EVENT, isWorkspaceRepositoriesRead } from '../repository-state-contract.js'
import type { WorkspaceRepositoryState } from '../repository-state-contract.js'
import {
  WorkspaceClientError,
  isMajorRepairRequestRow,
  needYouKind,
  readControllerFeishuBindingBind,
  readControllerFeishuBindingStatus,
  readControllerFeishuBindingUnbind,
  readControllerSession,
  readDomainLeadBinding,
  readInitClaim,
  readInitSelect,
  readInitStatus,
  readNeedYou,
  readNotifyStatus,
  readPortfolioAuthorityGrant,
  readPortfolioAuthorityRevoke,
  readWorkspaceDetectResult,
  readWorkspaceMigrationApply,
  readWorkspaceMigrationPreview,
  readWorkspacePanelAuthority,
} from './api.js'
import type {
  ControllerFeishuBindingStatusResult,
  DomainLeadBindingView,
  DomainLeadChoice,
  NeedYouKind,
  NeedYouOwner,
  NeedYouResult,
  NeedYouTaskRow,
  NotifyConversationView,
  NotifyStatusResult,
  PortfolioAuthorityFeatureOption,
  PortfolioAuthorityItem,
  PortfolioAuthorityRequest,
  PortfolioAuthorityScope,
  PortfolioAuthorityStatusResult,
  PortfolioAuthorityWorkspaceOption,
  WorkspaceEntryDetection,
  WorkspacePanelAuthorityRead,
  WorkspaceMigrationPreviewView,
  WorkspaceMigrationRow,
  WorkspaceRequest,
  WorkspaceRunStopRequest,
  WorkspaceSummary,
} from './api.js'
import { fallbackTranslator } from './messages.js'
import {
  TicketDraftActions,
  answerNeedYouTaskRequest,
  cancelTicketRequest,
  finaliseTicketRequest,
  needYouAnswerAvailable,
  needYouAnswerKey,
  needYouAnswerKeys,
} from './need-you-actions.js'
import { REPOSITORY_TYPE_GROUPS, RepositoryAddForm } from './repository-add-form.js'
import { RepairRequestActions } from './need-you-actions.js'
import type { WorkspaceOverviewStore } from './overview.js'
import { workspacePanelAuthorityDispatchRows } from '../panel-read-contract.js'
import type {
  WorkspacePanelAuthorityDispatchRow,
  WorkspacePanelAuthoritySummary,
  WorkspacePanelRoleView,
  WorkspacePanelSessionRole,
} from '../panel-read-contract.js'
import {
  FEATURE_SCHEDULABILITY_NEXT_STEPS,
  FEATURE_SCHEDULABILITY_REASONS,
  renderFeatureDependency,
} from '../feature-schedulability.js'
import type { FeatureSchedulability } from '../feature-schedulability.js'
import type { FeatureStateTask } from '../feature-state.js'
import { portfolioShortId, portfolioShortIdWorkspaceTitle } from '../portfolio-short-id.js'
import type { Translator } from './types.js'

export interface WorkspacePanelProps {
  sessionId?: string
  run: (sessionId: string | undefined, request: WorkspaceRequest) => Promise<unknown>
  stopRun?: (sessionId: string | undefined, request: WorkspaceRunStopRequest) => Promise<unknown>
  /** Optional human-only run-authority command bridge for the grant/revoke block. */
  authorityRun?: (sessionId: string | undefined, request: PortfolioAuthorityRequest) => Promise<unknown>
  /**
   * Optional read-only authority reader (the role-scoped authority read
   * route, never a command). Only the recorded controller Session receives
   * the authority status / options, a Domain Lead receives its own
   * Workspace's options plus the read-only run-authority summary for that
   * Workspace, and every other Session reads nothing.
   */
  readAuthority?: (sessionId: string) => Promise<unknown>
  /** Optional read-only repository reader (the repositories read route, never a command). */
  readRepositories?: (sessionId: string) => Promise<unknown>
  overview: WorkspaceOverviewStore
  t?: Translator
  /** Optional Workspace navigation; when absent the need-you rows show a hint. */
  openSession?: (sessionId: string) => void
}

const labelPrimary = 'var(--dsw-alias-label-primary)'
const labelSecondary = 'var(--dsw-alias-label-secondary)'
const danger = 'var(--dsw-alias-label-danger)'
const inputStyle = {
  width: '100%',
  boxSizing: 'border-box' as const,
  padding: '5px 7px',
  color: labelPrimary,
  background: 'var(--dsw-alias-bg-layer-2)',
  border: '1px solid var(--dsw-alias-border-l2)',
  borderRadius: 4,
}
const secondaryButton = {
  padding: '4px 8px',
  color: labelPrimary,
  background: 'var(--dsw-alias-bg-layer-3)',
  border: '1px solid var(--dsw-alias-border-l2)',
  borderRadius: 4,
}
const quietButton = {
  padding: '4px 8px',
  color: labelSecondary,
  background: 'transparent',
  border: '1px solid var(--dsw-alias-border-l2)',
  borderRadius: 4,
}
const featureStateBadge = {
  padding: '0 5px',
  fontSize: 11,
  lineHeight: '16px',
  color: labelSecondary,
  background: 'var(--dsw-alias-bg-layer-3)',
  borderRadius: 8,
  whiteSpace: 'nowrap' as const,
}

type PanelError = { key: string; params?: Record<string, string | number> } | { text: string }

/** The Host's entry detection for the path currently typed in the panel. */
interface EntryDetectionState {
  detection: WorkspaceEntryDetection
  message: string
}

/** The Host's read-only migration preview for the detected old workbench. */
interface MigrationPreviewState {
  /** Target path the preview was requested with; editing it drops the token. */
  target: string
  /** Title the preview was requested with; editing it drops the token. */
  title: string
  preview: WorkspaceMigrationPreviewView
  message: string
  /**
   * The preview's content-bound approval token. It is dropped when the target
   * or title changes, so a stale token is never sent to the Host.
   */
  approvalToken?: string
}

/** The Host's confirmed migration: the new Workspace plus its resolved Domain Lead. */
interface MigrationAppliedState {
  workspace: WorkspaceSummary
  binding?: DomainLeadBindingView
  message: string
}

/**
 * Default migration target: the old directory plus `-v2`, without trailing
 * separators. The human can edit it before previewing the migration.
 * @param source - detected old workbench directory.
 * @returns the default new Workspace path.
 */
function defaultMigrationTarget(source: string): string {
  return `${source.replace(/[/\\]+$/, '')}-v2`
}

/** A migration row cell; the Host may leave the source or branch empty. */
function migrationCell(value: string): string {
  return value === '' ? '-' : value
}

/**
 * The branch cell of one migration row. A row resolved from the old metadata's
 * `integrationBranch` is labelled as such, so the preview never shows the
 * integration branch as if it were the old worktree's current branch.
 * @param row - one recognized repository row.
 * @param t - active translator.
 * @returns the branch text, or `-` when the Host resolved none.
 */
function migrationBranchCell(row: WorkspaceMigrationRow, t: Translator): string {
  if (row.branch === '') return '-'
  if (row.branchSource === 'integration-branch') {
    return t('workspace.migrateIntegrationBranch', { branch: row.branch })
  }
  return row.branch
}

/**
 * Id prefixes of the derived `need-you` rows. An older Host sends no
 * `rowKind`, so the Client classifies those rows by prefix exactly as the Host
 * derives them.
 */
const NEED_YOU_DERIVED_PREFIXES = [
  'run-dispatch-failed:',
  'run-needs-decision:',
  'orchestrator-failure:',
  'orchestrator-report-missing:',
  'contract-tag-missing:',
  'authorization:',
] as const

/**
 * The Host's additive row kind and hint, each validated independently: an
 * older Host sends neither, a newer one may send only one.
 */
function needYouRowAdditions(task: NeedYouTaskRow): Pick<NeedYouTaskRow, 'rowKind' | 'hint'> {
  return {
    ...(task.rowKind === 'derived' || task.rowKind === 'ticket' ? { rowKind: task.rowKind } : {}),
    ...(typeof task.hint === 'string' && task.hint.trim() !== '' ? { hint: task.hint } : {}),
  }
}

/**
 * Localized label for one ticket execution state. `dropped` is a terminal human
 * decision, not a failure, so the panel must not show it as a generic blocked
 * row; an unknown state stays verbatim for forward compatibility.
 * @param execution - the ticket's recorded execution state.
 * @param t - panel translator.
 * @returns the localized label.
 */
function ticketExecutionLabel(execution: string, t: Translator): string {
  return execution === 'dropped' ? t('ticketExecution.dropped') : execution
}

/** Whether one row is derived run / orchestrator state or a ticket row. */
function needYouRowKind(task: NeedYouTaskRow): 'derived' | 'ticket' {
  const explicit = needYouRowAdditions(task).rowKind
  if (explicit !== undefined) return explicit
  return NEED_YOU_DERIVED_PREFIXES.some(prefix => task.id.startsWith(prefix))
    ? 'derived'
    : 'ticket'
}

/**
 * The owner of one need-you row. The Host derives it from the row's kind; an
 * older Host omits the field, and such a row is read as `human` — the same
 * place it was listed before this split. An unknown value also degrades to
 * `human` instead of throwing.
 */
function needYouRowOwner(task: NeedYouTaskRow): NeedYouOwner {
  return task.owner === 'domain-lead' ? 'domain-lead' : 'human'
}

/**
 * The text instruction for one row. A Host-provided `hint` wins; otherwise the
 * Client explains what the person can do, and derived rows say they come from
 * the run record and disappear on a retry or the next run.
 */
function needYouRowHint(
  task: NeedYouTaskRow,
  kind: NeedYouKind,
  rowKind: 'derived' | 'ticket',
  t: Translator,
): { text: string; fromHost: boolean } {
  const explicit = needYouRowAdditions(task).hint
  if (explicit !== undefined) return { text: explicit, fromHost: true }
  if (kind === 'repair-request') return { text: t('needYou.hint.repairRequest'), fromHost: false }
  if (kind === 'authorization') return { text: t('needYou.hint.authorization'), fromHost: false }
  if (rowKind === 'derived') return { text: t('needYou.hint.derived'), fromHost: false }
  if (kind === 'needs-decision') return { text: t('needYou.hint.needsDecision'), fromHost: false }
  if (kind === 'prerequisite-dropped') {
    return { text: t('needYou.hint.prerequisiteDropped'), fromHost: false }
  }
  if (kind === 'failed') return { text: t('needYou.hint.failed'), fromHost: false }
  if (kind === 'review') return { text: t('needYou.hint.review'), fromHost: false }
  return { text: t('needYou.hint.blocked'), fromHost: false }
}

function needYouTicketNumber(id: string): number | undefined {
  const match = /(\d+)$/u.exec(id)
  if (match === null) return undefined
  const value = Number(match[1])
  return Number.isFinite(value) ? value : undefined
}

/**
 * Newest first: the higher numeric ticket number wins. Equal numbers (or ids
 * without one) keep the ascending id order so ties stay deterministic. This
 * is the one ticket order every workbench list uses (need-you ticket rows,
 * the ticket progress board and the orchestrator's ticket progress).
 */
function compareTicketIdsNewestFirst(leftId: string, rightId: string): number {
  const leftNumber = needYouTicketNumber(leftId)
  const rightNumber = needYouTicketNumber(rightId)
  if (leftNumber !== undefined && rightNumber !== undefined && leftNumber !== rightNumber) {
    return rightNumber - leftNumber
  }
  return leftId.localeCompare(rightId)
}

/** Terminal ticket executions sort after every non-terminal one. */
function terminalTicketRank(execution: string): number {
  return execution === 'done' || execution === 'dropped' ? 1 : 0
}

/** Derived rows first, then tickets newest first (highest ticket number on top). */
function compareNeedYouRows(left: NeedYouTaskRow, right: NeedYouTaskRow): number {
  const leftKind = needYouRowKind(left)
  const rightKind = needYouRowKind(right)
  if (leftKind !== rightKind) return leftKind === 'derived' ? -1 : 1
  if (leftKind === 'derived') return left.id.localeCompare(right.id)
  return compareTicketIdsNewestFirst(left.id, right.id)
}

/** One rendered need-you group. */
interface NeedYouGroup {
  key: string
  title: string
  planningSessionId?: string
  rows: NeedYouTaskRow[]
}

/**
 * Group the role-scoped need-you rows. The controller groups by each row's
 * Workspace root (its aggregate carries one root per row), while a Domain Lead
 * groups by feature. Groups sort by name (unchanged); rows sort derived first,
 * then by ticket number descending (newest first). Only non-empty groups exist.
 */
function groupNeedYouTasks(
  tasks: readonly NeedYouTaskRow[],
  by: 'workspace' | 'feature',
  workspaces: readonly WorkspaceSummary[],
  fallbackWorkspace: string,
): NeedYouGroup[] {
  const groups = new Map<string, NeedYouGroup>()
  for (const task of tasks) {
    if (by === 'feature') {
      const existing = groups.get(task.feature)
      if (existing === undefined) {
        groups.set(task.feature, { key: task.feature, title: task.feature, rows: [task] })
      } else {
        existing.rows.push(task)
      }
      continue
    }
    const root = task.workspace ?? fallbackWorkspace
    const workspace = workspaces.find(candidate => candidate.root === root)
    const existing = groups.get(root)
    if (existing === undefined) {
      groups.set(root, {
        key: root,
        // The same title / root fallback as every short id: a missing or
        // duplicated Workspace title falls back to the canonical root.
        title: portfolioShortIdWorkspaceTitle(root, workspaces) ?? root,
        ...(workspace?.planningSessionId === undefined
          ? {}
          : { planningSessionId: workspace.planningSessionId }),
        rows: [task],
      })
    } else {
      existing.rows.push(task)
    }
  }
  const result = [...groups.values()]
  for (const group of result) group.rows.sort(compareNeedYouRows)
  result.sort((left, right) => (
    left.title.localeCompare(right.title) || left.key.localeCompare(right.key)
  ))
  return result
}

/** One ticket row of the panel's 进行中 / 等待中 board. */
interface TicketBoardRow {
  key: string
  workspace: string
  /** Workspace title, when the Host returned one. */
  workspaceTitle: string
  /** Workspace display label: the unique title, else the canonical root. */
  workspaceLabel: string
  feature: string
  task: FeatureStateTask
}

/**
 * Read the ticket rows the Host projection already carries.
 *
 * The Client never derives a stage or a wait condition: it copies every ticket
 * from `featureStates` (controller) or the Domain Lead's own workspace option
 * and only splits the rows by the Host's `stage`. An old Host without `tasks`
 * yields no rows, so the board simply does not render.
 * @param workspaces - the role-scoped Workspace options from the authority read.
 * @returns every returned ticket row, ordered by Workspace then feature (both
 * ascending, as returned), with the newest ticket first inside a feature.
 */
function ticketBoardRows(
  workspaces: readonly PortfolioAuthorityWorkspaceOption[],
): TicketBoardRow[] {
  const rows: TicketBoardRow[] = []
  for (const workspace of workspaces) {
    const workspaceLabel = portfolioShortIdWorkspaceTitle(workspace.root, workspaces) ?? workspace.root
    for (const option of workspace.featureStates ?? []) {
      // An archived feature is not an active requirement: the Host full read
      // already leaves it out of `featureStates` (it only has the separate
      // `archived` list), so this guard keeps an older / hand-built response
      // from putting its tickets back on the board.
      if (Array.isArray(option.flags) && (option.flags as readonly string[]).includes('archived')) continue
      // A malformed / older payload must never crash the panel: only an array
      // of ticket rows is read, and a row without a string id is skipped.
      const tasks = Array.isArray(option.tasks) ? option.tasks : []
      for (const task of tasks) {
        if (typeof task?.id !== 'string' || task.id === '') continue
        rows.push({
          key: `${workspace.root}\u0000${option.name}\u0000${task.id}`,
          workspace: workspace.root,
          workspaceTitle: workspace.title,
          workspaceLabel,
          feature: option.name,
          task,
        })
      }
    }
  }
  rows.sort((left, right) => (
    left.workspaceLabel.localeCompare(right.workspaceLabel)
    || left.feature.localeCompare(right.feature)
    || compareTicketIdsNewestFirst(left.task.id, right.task.id)
  ))
  return rows
}

/**
 * The readable, localized description of one waiting condition. The kind and
 * ref are the Host's structured `waitingOn`; the sentence around them is the
 * Client's zh/en copy, so a waiting row never shows raw JSON.
 * @param task - one waiting ticket row.
 * @param t - panel translator.
 * @returns one sentence naming what the ticket waits for.
 */
function ticketWaitingOnText(task: FeatureStateTask, t: Translator): string {
  const waitingOn = task.waitingOn
  if (waitingOn === undefined) return t('ticketStages.waitingOn.unknown')
  if (waitingOn.kind === 'ticket') return t('ticketStages.waitingOn.ticket', { ref: waitingOn.ref })
  if (waitingOn.kind === 'feature') return t('ticketStages.waitingOn.feature', { ref: waitingOn.ref })
  if (waitingOn.kind === 'slot') return t('ticketStages.waitingOn.slot')
  return t('ticketStages.waitingOn.unknown')
}

/**
 * The 票进度 board: 进行中 / 等待中 / 已取消 / 草稿 tickets, separate from the
 * 待你处理 block.
 *
 * The Host's derived `stage` decides the group and `waitingOn` supplies the
 * readable description. A waiting ticket is shown here only; it is never fed
 * into the human todo, which stays sourced from `need_you`'s person rows.
 * A `draft` ticket is a separate group after the finalised tickets: the human
 * still has to decide whether to finalise, adjust or cancel it.
 * @param props - the ticket rows and the translator.
 * @returns the board, or null when no ticket is working, waiting, dropped or draft.
 */
function TicketStagesSection({ rows, t, onFinaliseDraft, onCancelDraft }: {
  rows: readonly TicketBoardRow[]
  t: Translator
  /** Send the Host 定稿 command for one draft row. */
  onFinaliseDraft: (row: TicketBoardRow) => Promise<void>
  /** Send the Host 取消 command for one draft row with the typed reason. */
  onCancelDraft: (row: TicketBoardRow, reason: string) => Promise<void>
}): ReactNode {
  const working = rows.filter(row => row.task.stage === 'working')
  const waiting = rows.filter(row => row.task.stage === 'waiting')
  // A dropped ticket is a terminal human decision: it is not a person row, but
  // the board shows it under its own group so a cancelled ticket is visibly
  // distinct from a blocked(prerequisite-dropped) person row in the todo.
  const dropped = rows.filter(row => row.task.execution === 'dropped')
  // A draft is `stage: idle` in the Host projection, so it never lands in the
  // working / waiting groups; its own group is keyed on `execution === draft`.
  const draft = rows.filter(row => row.task.execution === 'draft')
  if (working.length === 0 && waiting.length === 0 && dropped.length === 0 && draft.length === 0) return null
  // Only non-empty groups render: an empty waiting group under a populated
  // working group would claim "nothing is waiting", which is a different fact.
  // The draft group stays last: the finalised ticket order is unchanged.
  const groups = [
    { key: 'working', label: t('ticketStages.group.working'), rows: working },
    { key: 'waiting', label: t('ticketStages.group.waiting'), rows: waiting },
    { key: 'dropped', label: t('ticketStages.group.dropped'), rows: dropped },
    { key: 'draft', label: t('ticketStages.group.draft'), rows: draft },
  ].filter(group => group.rows.length > 0)
  return (
    <section
      data-ticket-stages
      style={{ marginBottom: 14, padding: 10, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
    >
      <div style={{ fontWeight: 600, marginBottom: 2 }}>{t('ticketStages.title')}</div>
      <div style={{ color: labelSecondary, fontSize: 11.5, marginBottom: 6 }}>
        {t('ticketStages.hint')}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {groups.map(group => (
          <div
            key={group.key}
            data-ticket-stage-group={group.key}
            style={{ display: 'flex', flexDirection: 'column', gap: 4 }}
          >
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
              <span
                data-ticket-stage-group-title
                style={{ fontWeight: 600, fontSize: 12 }}
              >
                {group.label}
              </span>
              <span data-ticket-stage-group-count style={featureStateBadge}>
                {t('ticketStages.count', { count: group.rows.length })}
              </span>
            </div>
            {group.key === 'draft'
              ? (
                <div
                  data-ticket-draft-next-step=""
                  style={{ color: labelSecondary, fontSize: 11.5, overflowWrap: 'anywhere' }}
                >
                  {t('ticketStages.draft.nextStep')}
                </div>
              )
              : null}
            {group.rows.map(row => (
              <div
                key={row.key}
                data-ticket-stage-row={row.task.id}
                data-ticket-stage={row.task.stage}
                {...(row.task.waitingOn === undefined
                  ? {}
                  : { 'data-waiting-on-kind': row.task.waitingOn.kind })}
                style={{ paddingTop: 4, borderTop: '1px solid var(--dsw-alias-border-l2)' }}
              >
                <div style={{ display: 'flex', gap: 6, alignItems: 'baseline', flexWrap: 'wrap' }}>
                  <span
                    data-ticket-stage-ticket
                    style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12 }}
                  >
                    {row.task.id}
                  </span>
                  <span style={{ fontWeight: 500 }}>{row.task.title}</span>
                  <span style={{ color: labelSecondary, fontSize: 11.5 }}>
                    {t('ticketStages.workspace', { workspace: row.workspaceLabel })}
                  </span>
                </div>
                {row.task.stage === 'waiting'
                  ? (
                    <div
                      data-ticket-waiting-on
                      style={{ color: labelSecondary, fontSize: 11.5, marginTop: 2, overflowWrap: 'anywhere' }}
                    >
                      {ticketWaitingOnText(row.task, t)}
                    </div>
                  )
                  : null}
                {row.task.execution === 'draft'
                  ? (
                    <TicketDraftActions
                      ticketId={row.task.id}
                      feature={row.feature}
                      number={row.task.number}
                      title={row.task.title}
                      t={t}
                      onFinalise={() => onFinaliseDraft(row)}
                      onCancel={reason => onCancelDraft(row, reason)}
                    />
                  )
                  : null}
              </div>
            ))}
          </div>
        ))}
      </div>
    </section>
  )
}

/**
 * The five durable Session roles plus the pre-role `legacy` panel used only
 * when an older Host's overview carries no `role` field at all. `legacy`
 * keeps the old full panel (minus authority, as before) and never reads
 * authority.
 */
type PanelViewRole = WorkspacePanelSessionRole | 'legacy'

/** Root scroll style shared by the role-specific panel returns. */
const panelRootStyle = {
  height: '100%',
  overflowY: 'auto',
  boxSizing: 'border-box',
  padding: 16,
  color: labelPrimary,
  fontSize: 13,
  lineHeight: 1.6,
} as const

/** Internal key separating a Workspace root from its feature name. */
const AUTHORITY_PAIR_SEPARATOR = '\u0000'

function authorityPairKey(item: PortfolioAuthorityItem): string {
  return `${item.workspace}${AUTHORITY_PAIR_SEPARATOR}${item.feature}`
}

function authorityPairFromKey(key: string): PortfolioAuthorityItem {
  const index = key.indexOf(AUTHORITY_PAIR_SEPARATOR)
  return { workspace: key.slice(0, index), feature: key.slice(index + 1) }
}

/** Outcome of the need-you row's feature-scoped revoke command. */
type NeedYouAuthorityRevokeOutcome = 'revoked' | 'removed' | 'none'

/**
 * Read the Host outcome of the feature-scoped revoke: `removed` leaves the
 * record active with the other pairs, `revoked` is the whole record (also
 * when removing the last pair emptied the scope), and `none` is a no-op.
 */
function readNeedYouAuthorityRevokeOutcome(value: unknown): NeedYouAuthorityRevokeOutcome {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const status = (value as { status?: unknown }).status
    if (status === 'revoked' || status === 'removed' || status === 'none') return status
  }
  throw new WorkspaceClientError(
    'Unexpected response from the run authority revoke operation.',
    'unexpectedAuthorityRevoke',
  )
}

/**
 * A feature is complete exactly when the projection says so: `done` (all
 * tickets done and the overall review passed) or `unreviewed` (all tickets
 * done, overall review not recorded yet). Both have no ready ticket and no
 * remaining ticket work a run could start. No ticket is counted again here.
 * Any other stage, an unknown stage, or an older Host response without a
 * projection leaves the row selectable.
 */
function authorityFeatureCompleted(state: PortfolioAuthorityFeatureOption | undefined): boolean {
  return state !== undefined && (state.stage === 'done' || state.stage === 'unreviewed')
}

/**
 * A feature with no spec is exactly the projected `stage === 'empty'`: there
 * is no ticket a run could start. It is folded into its own group and is not
 * a control, like a completed row. Any other stage, an unknown stage, or an
 * older Host response without a projection leaves the row selectable.
 */
function authorityFeatureEmpty(state: PortfolioAuthorityFeatureOption | undefined): boolean {
  return state !== undefined && state.stage === 'empty'
}

/**
 * A feature whose run is already in progress is exactly the projected
 * `stage === 'running' | 'waiting'`. It is folded into its own collapsed
 * group and is not a control: it cannot be newly selected. An existing scope
 * entry is kept and marked. Any other stage, an unknown stage, or an older
 * Host response without a projection leaves the row selectable.
 */
function authorityFeatureInProgress(state: PortfolioAuthorityFeatureOption | undefined): boolean {
  return state !== undefined && (state.stage === 'running' || state.stage === 'waiting')
}

/** The four ways a known feature row is rendered in the authority options. */
type AuthorityFeatureRowKind = 'selectable' | 'completed' | 'empty' | 'in-progress'

function authorityFeatureFlagLabel(flag: string, t: Translator): string {
  if (flag === 'blocked' || flag === 'awaiting-human' || flag === 'repair-request' || flag === 'archived') {
    return t(`activity.flag.${flag}`)
  }
  return flag
}

/**
 * The projection for one feature row. `featureStates` is index-aligned with
 * `features`; an older response without it leaves the row with the name only.
 */
function authorityFeatureStateAt(
  workspace: PortfolioAuthorityWorkspaceOption,
  feature: string,
  index: number,
): PortfolioAuthorityFeatureOption | undefined {
  const state = workspace.featureStates?.[index]
  return state !== undefined && state.name === feature ? state : undefined
}

/**
 * Render the stage, flags and counts verbatim from the feature-state
 * projection. Nothing is counted or derived again here.
 */
function authorityFeatureStateBadges(
  state: Pick<PortfolioAuthorityFeatureOption, 'stage' | 'flags' | 'counts' | 'degraded'>,
  t: Translator,
): ReactNode {
  return (
    <>
      <span
        data-authority-feature-stage={state.stage}
        title={state.degraded}
        style={featureStateBadge}
      >
        {state.stage}
      </span>
      {state.flags.map(flag => (
        <span key={flag} data-authority-feature-flag={flag} style={featureStateBadge}>
          {authorityFeatureFlagLabel(flag, t)}
        </span>
      ))}
      <span data-authority-feature-counts style={featureStateBadge}>
        {t('activity.counts', {
          done: state.counts.done,
          total: state.counts.total,
          blocked: state.counts.blocked,
          ready: state.counts.ready,
        })}
      </span>
      {state.degraded === undefined
        ? null
        : (
          <span data-authority-feature-degraded style={{ fontSize: 11, color: labelSecondary }}>
            {state.degraded}
          </span>
        )}
    </>
  )
}

/**
 * The reason part of one post-grant feedback line. `draft` and `blocked`
 * carry their ticket count from the same feature-state projection; every
 * other token is a plain message key. `unknownDetail` shows the projection's
 * own readable degradation reason instead of a generic line when there is one.
 */
function authorityDispatchReasonText(
  row: WorkspacePanelAuthorityDispatchRow,
  t: Translator,
): string {
  if (row.reason === 'unknown' && row.detail !== undefined && row.detail !== '') {
    return t('authority.dispatch.reason.unknownDetail', { detail: row.detail })
  }
  return t(`authority.dispatch.reason.${row.reason}`, {
    count: row.reason === 'draft'
      ? row.draftCount ?? 0
      : row.counts?.blocked ?? 0,
  })
}

/** One complete feedback line: ready → will be scheduled, otherwise the reason. */
function authorityDispatchRowText(row: WorkspacePanelAuthorityDispatchRow, t: Translator): string {
  const reason = authorityDispatchReasonText(row, t)
  if (row.state === 'ready') return t('authority.dispatch.ready')
  if (row.state === 'unknown') return t('authority.dispatch.unknown', { reason })
  return t('authority.dispatch.noReady', { reason })
}

function errorOf(error: unknown): PanelError {
  if (error instanceof WorkspaceClientError) {
    if (error.hostCode !== undefined) {
      return {
        key: `error.host.${error.hostCode}`,
        params: { message: error.message },
      }
    }
    if (error.code !== undefined) return { key: `error.${error.code}` }
  }
  return { text: error instanceof Error ? error.message : String(error) }
}

/**
 * Render the Host's read-only migration preview: the new Workspace plan, one
 * row per recognized repository (type / source / branch / slot), and the
 * warnings. The apply control lives beside it; applying the preview is still
 * a Host operation, and the panel never changes a binding itself.
 * @param props - the detected preview and the active translator.
 * @returns the preview block.
 */
function MigrationPreviewSection({ preview, t }: {
  preview: WorkspaceMigrationPreviewView
  t: Translator
}): ReactNode {
  return (
    <div data-workspace-migration style={{ marginTop: 10 }}>
      <div style={{ fontWeight: 600, fontSize: 12, marginBottom: 4 }}>{t('workspace.migrateTitle')}</div>
      <div data-workspace-migration-workspace style={{ fontSize: 12, marginBottom: 2, overflowWrap: 'anywhere' }}>
        {t('workspace.migrateWorkspace', {
          title: preview.workspace.title,
          path: preview.workspace.path ?? '',
        })}
      </div>
      {preview.targetExists
        ? (
          <div data-workspace-migration-target-exists style={{ color: danger, fontSize: 12, marginBottom: 4 }}>
            {t('workspace.migrateTargetExists')}
          </div>
        )
        : null}
      <div data-workspace-migration-note style={{ color: labelSecondary, fontSize: 12, marginBottom: 6 }}>
        {t('workspace.migrateNote')}
      </div>
      <div data-workspace-migration-rows style={{ fontSize: 12, marginBottom: 6 }}>
        <div style={{ color: labelSecondary }}>{t('workspace.migrateRows', { count: preview.rows.length })}</div>
        {preview.rows.length === 0
          ? (
            <div data-workspace-migration-empty style={{ color: labelSecondary }}>
              {t('workspace.migrateNoRows')}
            </div>
          )
          : (
            <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: 4 }}>
              <thead>
                <tr style={{ textAlign: 'left', color: labelSecondary }}>
                  <th style={{ fontWeight: 500 }}>{t('workspace.migrateType')}</th>
                  <th style={{ fontWeight: 500 }}>{t('workspace.migrateSource')}</th>
                  <th style={{ fontWeight: 500 }}>{t('workspace.migrateBranch')}</th>
                  <th style={{ fontWeight: 500 }}>{t('workspace.migrateSlot')}</th>
                </tr>
              </thead>
              <tbody>
                {preview.rows.map((row, index) => (
                  <tr
                    key={`${row.slot}:${index}`}
                    data-workspace-migration-row={row.slot}
                    data-workspace-migration-type={row.type}
                  >
                    <td data-workspace-migration-cell="type">{row.type}</td>
                    <td data-workspace-migration-cell="source" style={{ overflowWrap: 'anywhere' }}>
                      {migrationCell(row.source)}
                    </td>
                    <td data-workspace-migration-cell="branch">{migrationBranchCell(row, t)}</td>
                    <td data-workspace-migration-cell="slot">{row.slot}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
      </div>
      {preview.warnings.length === 0
        ? null
        : (
          <div data-workspace-migration-warnings style={{ color: labelSecondary, fontSize: 12 }}>
            <div>{t('workspace.migrateWarnings')}</div>
            <ul style={{ margin: '2px 0 0 16px', padding: 0 }}>
              {preview.warnings.map((warning, index) => <li key={index}>{warning}</li>)}
            </ul>
          </div>
        )}
    </div>
  )
}

/**
 * Render the Domain Lead the Host resolved after a confirmed migration.
 * The panel only displays that resolution; it never writes a binding.
 * @param binding - the Host's binding result.
 * @param t - active translator.
 * @returns one readable line naming the bound Session and any earlier one.
 */
function migrationLeadText(binding: DomainLeadBindingView, t: Translator): string {
  if (binding.status === 'choice-required') {
    return t('workspace.migrateLeadChoice', {
      sessionId: binding.planningSessionId ?? '',
    })
  }
  if (binding.status === 'reused') {
    return t('workspace.migrateLeadReused', { sessionId: binding.planningSessionId ?? '' })
  }
  if (binding.status === 'rebound') {
    return t('workspace.migrateLeadRebound', {
      sessionId: binding.planningSessionId ?? '',
      previous: binding.previousPlanningSessionId ?? '',
    })
  }
  return t('workspace.migrateLeadCreated', { sessionId: binding.planningSessionId ?? '' })
}

/**
 * The read-only workbench status of an orchestrator (its own run) or a Worker
 * (its own ticket). It renders only returned facts: no input, no button and
 * no command path. `view` is undefined when the Host could not build the
 * status; the view degrades to one readable line instead of a blank panel.
 */
function RoleViewSection({
  view,
  t,
}: {
  view: WorkspacePanelRoleView | undefined
  t: Translator
}): ReactNode {
  const sectionStyle = {
    marginBottom: 14,
    padding: 10,
    background: 'var(--dsw-alias-bg-layer-2)',
    border: '1px solid var(--dsw-alias-border-l2)',
    borderRadius: 4,
  } as const
  if (view === undefined) {
    return (
      <div data-role-view-missing style={{ color: labelSecondary, fontSize: 12 }}>
        {t('panel.roleView.unavailable')}
      </div>
    )
  }
  if (view.kind === 'orchestrator') {
    // Non-terminal tickets first, then newest first: the highest ticket number
    // is the top row of each group, without mutating the Host-provided view.
    const tickets = [...view.tickets].sort(
      (left, right) => (
        terminalTicketRank(left.execution) - terminalTicketRank(right.execution)
        || compareTicketIdsNewestFirst(left.id, right.id)
      ),
    )
    return (
      <section
        data-role-view="orchestrator"
        data-role-view-feature={view.feature}
        data-role-view-run-status={view.runStatus}
        data-role-readonly
        style={sectionStyle}
      >
        <div style={{ color: labelSecondary, fontSize: 12, marginBottom: 6 }}>
          {t('panel.roleView.readonly')}
        </div>
        <div data-role-view-feature-line style={{ fontSize: 12 }}>
          <span style={{ color: labelSecondary }}>{t('panel.roleView.feature')}</span>
          {': '}
          <span style={{ fontWeight: 600 }}>{view.feature}</span>
        </div>
        <div data-role-view-run-status-line style={{ fontSize: 12 }}>
          <span style={{ color: labelSecondary }}>{t('panel.roleView.runStatus')}</span>
          {': '}
          <span>{view.runStatus}</span>
        </div>
        {view.stopReason === undefined
          ? null
          : (
            <div data-role-view-stop-reason style={{ color: labelSecondary, fontSize: 11.5 }}>
              {view.stopReason}
            </div>
          )}
        <div data-role-view-progress style={{ fontSize: 12, marginTop: 4 }}>
          {t('panel.roleView.progress', { done: view.progress.done, total: view.progress.total })}
        </div>
        <div style={{ color: labelSecondary, fontSize: 12, marginTop: 8, marginBottom: 4 }}>
          {t('panel.roleView.tickets')}
        </div>
        {tickets.length === 0
          ? (
            <div data-role-view-no-tickets style={{ color: labelSecondary, fontSize: 12 }}>
              {t('panel.roleView.noTickets')}
            </div>
          )
          : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {tickets.map(ticket => (
                <div
                  key={ticket.id}
                  data-role-view-ticket={ticket.id}
                  data-role-view-ticket-execution={ticket.execution}
                  style={{ display: 'flex', gap: 6, alignItems: 'baseline', flexWrap: 'wrap', fontSize: 12 }}
                >
                  <span style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}>{ticket.id}</span>
                  <span style={{ fontWeight: 500 }}>{ticket.title}</span>
                  <span style={featureStateBadge}>{ticketExecutionLabel(ticket.execution, t)}</span>
                </div>
              ))}
            </div>
          )}
      </section>
    )
  }
  const ticket = view.ticket
  return (
    <section
      data-role-view="worker"
      data-role-view-ticket={ticket.id}
      data-role-view-ticket-execution={ticket.execution}
      data-role-readonly
      style={sectionStyle}
    >
      <div style={{ color: labelSecondary, fontSize: 12, marginBottom: 6 }}>
        {t('panel.roleView.readonly')}
      </div>
      <div data-role-view-ticket-line style={{ fontSize: 12 }}>
        <span style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontWeight: 600 }}>
          {ticket.id}
        </span>
        <span style={{ fontWeight: 500 }}>{ticket.title}</span>
      </div>
      <div data-role-view-ticket-status={ticket.execution} style={{ fontSize: 12, marginTop: 4 }}>
        <span style={{ color: labelSecondary }}>{t('panel.roleView.ticketStatus')}</span>
        {': '}
        <span style={featureStateBadge}>{ticketExecutionLabel(ticket.execution, t)}</span>
      </div>
    </section>
  )
}

/**
 * The Host's schedulability verdict, when the response carries a well-formed
 * one. An older Host (or a degraded projection) omits it; the panel then shows
 * the state badges alone instead of inventing a reason.
 * @param state - one feature-state projection.
 * @returns the verdict, or undefined when it is absent or malformed.
 */
function schedulabilityVerdictOf(
  state: { schedulability?: FeatureSchedulability },
): FeatureSchedulability | undefined {
  const verdict = state.schedulability
  if (verdict === undefined) return undefined
  if (!(FEATURE_SCHEDULABILITY_REASONS as readonly string[]).includes(verdict.reason)) return undefined
  if (!(FEATURE_SCHEDULABILITY_NEXT_STEPS as readonly string[]).includes(verdict.nextStep)) return undefined
  return verdict
}

/**
 * Whether a feature-state option still belongs in the schedulability list.
 *
 * `done` is closed (all tickets done and the overall review passed): listing
 * it as "not schedulable" with the "finalise a draft / resolve Blocked by"
 * next step is pure noise. An `archived` feature is no active option either;
 * the Host full read already skips it from `features` / `featureStates`, so
 * this is only a guard for an older or hand-built response. `unreviewed`
 * stays visible with its own "record the overall review" hint instead of the
 * misleading ticket-advance copy.
 * @param state - one feature-state projection.
 * @returns whether the feature gets a schedulability row.
 */
function schedulabilityRowVisible(state: PortfolioAuthorityFeatureOption): boolean {
  return state.stage !== 'done' && !state.flags.includes('archived')
}

/**
 * Whether the schedulability section actually renders a row for this state.
 *
 * It mirrors SchedulabilitySection's row filter exactly: `unreviewed` always
 * has its own review-hint row, while every other stage needs a well-formed
 * Host verdict. The archive section uses this only to decide whether its
 * "go handle" jump has a target; the click still queries the rendered row.
 * @param state - one feature-state projection.
 * @returns whether the schedulability section lists this feature.
 */
function schedulabilityRowAvailable(state: PortfolioAuthorityFeatureOption): boolean {
  return schedulabilityRowVisible(state)
    && (state.stage === 'unreviewed' || schedulabilityVerdictOf(state) !== undefined)
}

/**
 * Scroll the schedulability section's row for one feature into view.
 *
 * This is a pure viewport action: it sends no command, performs no read and
 * changes no React state. A Host without a verdict renders no row — the
 * archive row also hides its button then — so a missing row is a no-op.
 * @param feature - the feature name the schedulability row is keyed by.
 * @param from - the button's own element, whose document is searched.
 */
function scrollToSchedulabilityRow(feature: string, from: HTMLElement): void {
  const row = from.ownerDocument.querySelector<HTMLElement>(`[data-schedulability-row="${feature}"]`)
  row?.scrollIntoView?.({ block: 'center' })
}

/**
 * Render the one schedulability verdict per feature, straight from the Host's
 * projection: the same check and the same copy the Portfolio Controller
 * prints. This is what keeps a migrated / spec-less feature from turning into
 * a silent "nothing to run": the reason and the next step are always shown.
 *
 * Closed (`done`) and archived features are filtered out. The Workspace-level
 * spec summary counts only the features that survived that filter, and is
 * suppressed when every feature was filtered away: a fully closed Workspace
 * is not a spec-less one. `unreviewed` shows only the review hint, never the
 * draft / Blocked-by next step.
 * @param props - the Workspace options the role may read and the translator.
 * @returns the section, or null while the role-scoped read is still loading.
 */
function SchedulabilitySection({ workspaces, loaded, t }: {
  workspaces: readonly PortfolioAuthorityWorkspaceOption[]
  loaded: boolean
  t: Translator
}): ReactNode {
  if (!loaded) return null
  const projected = workspaces.filter(workspace => workspace.featureStates !== undefined)
  if (projected.length === 0) return null
  return (
    <section
      data-schedulability
      style={{ marginBottom: 14, padding: 10, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
    >
      <div style={{ fontWeight: 600, marginBottom: 4 }}>{t('schedulability.title')}</div>
      <div style={{ color: labelSecondary, fontSize: 12, marginBottom: 6 }}>{t('schedulability.hint')}</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {projected.map((workspace) => {
          const states = workspace.featureStates ?? []
          const visible = states.filter(schedulabilityRowVisible)
          const withSpec = visible.filter(state => state.hasSpec).length
          const rows = visible
            .filter(schedulabilityRowAvailable)
            .map(state => ({
              feature: state.name,
              stage: state.stage,
              verdict: state.stage === 'unreviewed' ? undefined : schedulabilityVerdictOf(state),
            }))
          // All features filtered away (only done / archived) is not an empty
          // or spec-less Workspace: suppress the Workspace-level spec summary
          // instead of reporting a misleading reason.
          const allFiltered = states.length > 0 && visible.length === 0
          return (
            <div key={workspace.root} data-schedulability-workspace={workspace.root}>
              <div style={{ fontWeight: 500, fontSize: 12, overflowWrap: 'anywhere' }}>
                {workspace.title}
              </div>
              {states.length === 0
                ? (
                  <div
                    data-schedulability-workspace-empty
                    style={{ fontSize: 12, color: labelSecondary, marginTop: 2, overflowWrap: 'anywhere' }}
                  >
                    {t('schedulability.workspace.empty')}
                  </div>
                )
                : allFiltered || withSpec > 0
                  ? null
                  : (
                    <div
                      data-schedulability-workspace-no-spec
                      style={{ fontSize: 12, color: labelSecondary, marginTop: 2, overflowWrap: 'anywhere' }}
                    >
                      {t('schedulability.workspace.noSpec', { count: visible.length })}
                    </div>
                  )}
              {rows.length === 0
                ? null
                : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}>
                    {rows.map(({ feature, stage, verdict }) => (
                      stage === 'unreviewed'
                        ? (
                          <div
                            key={feature}
                            data-schedulability-row={feature}
                            data-schedulability-stage="unreviewed"
                            style={{ fontSize: 12, overflowWrap: 'anywhere' }}
                          >
                            <span style={{ fontWeight: 500 }}>{feature}</span>
                            {' '}
                            <span data-schedulability-review-hint style={{ color: labelSecondary }}>
                              {t('schedulability.unreviewed.hint')}
                            </span>
                          </div>
                        )
                        : (
                          <div
                            key={feature}
                            data-schedulability-row={feature}
                            data-schedulability-reason={verdict!.reason}
                            style={{ fontSize: 12, overflowWrap: 'anywhere' }}
                          >
                            <span style={{ fontWeight: 500 }}>{feature}</span>
                            {' '}
                            <span
                              data-schedulability-verdict={verdict!.schedulable ? 'schedulable' : 'unschedulable'}
                              style={featureStateBadge}
                            >
                              {t(verdict!.schedulable ? 'schedulability.schedulable' : 'schedulability.notSchedulable')}
                            </span>
                            {' '}
                            <span data-schedulability-reason-label style={{ color: labelSecondary }}>
                              {verdict!.reason === 'runnable'
                                ? t('schedulability.reason.runnable')
                                : t(`schedulability.reason.${verdict!.reason}`)}
                            </span>
                            <div data-schedulability-next-step style={{ color: labelSecondary }}>
                              {t(`schedulability.next.${verdict!.nextStep}`)}
                            </div>
                            {verdict!.dependency === undefined
                              ? null
                              : (
                                <div data-schedulability-dependency style={{ color: labelSecondary }}>
                                  {renderFeatureDependency(verdict!.dependency, t)}
                                </div>
                              )}
                            {verdict!.problems === undefined || verdict!.problems.length === 0
                              ? null
                              : (
                                <div data-schedulability-problems style={{ color: labelSecondary }}>
                                  {t('schedulability.problems', {
                                    problems: verdict!.problems.map(problem => (
                                      t(`schedulability.problem.${problem.code}`, {
                                        ticket: problem.ticket,
                                        detail: problem.detail ?? '',
                                      })
                                    )).join(' '),
                                  })}
                                </div>
                              )}
                          </div>
                        )
                    ))}
                  </div>
                )}
            </div>
          )
        })}
      </div>
    </section>
  )
}

/**
 * The read-only "this Workspace has no verification configured" notice.
 *
 * The data comes straight from the Host's additive `verify` read on each
 * Workspace option (the role-scoped `authority` action for the controller and
 * the Domain Lead). It renders only when the Host says `unconfigured` (neither
 * a Workspace `.scratch/verify-config.json` nor a profile fallback): a
 * configured Workspace — by file or by profile — shows nothing here. The notice
 * is informational only and never blocks a run; it reminds the Domain Lead to
 * probe verification candidates and get the human confirmation first.
 * @param props - the role-visible Workspace options, the read's loaded flag and the translator.
 * @returns the notice section, or null when every Workspace is configured.
 */
function VerifyConfigSection({ workspaces, loaded, t }: {
  workspaces: readonly PortfolioAuthorityWorkspaceOption[]
  loaded: boolean
  t: Translator
}): ReactNode {
  if (!loaded) return null
  const unconfigured = workspaces.filter(workspace => workspace.verify?.unconfigured === true)
  if (unconfigured.length === 0) return null
  return (
    <section
      data-verify-unconfigured-section
      style={{ marginBottom: 14, padding: 10, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {unconfigured.map(workspace => (
          <div key={workspace.root} data-verify-unconfigured={workspace.root}>
            {workspace.title === undefined || workspace.title === ''
              ? null
              : (
                <div
                  data-verify-unconfigured-workspace-title
                  style={{ fontWeight: 500, fontSize: 12, overflowWrap: 'anywhere' }}
                >
                  {workspace.title}
                </div>
              )}
            <div data-verify-unconfigured-title style={{ fontWeight: 600, fontSize: 12 }}>
              {t('verify.unconfigured.title')}
            </div>
            <div
              data-verify-unconfigured-reminder
              style={{ color: labelSecondary, fontSize: 12, overflowWrap: 'anywhere' }}
            >
              {t('verify.unconfigured.reminder')}
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}

/** One Workspace's notification state as the panel's notify-status read returned it. */
interface NotifyWorkspaceState {
  loading: boolean
  read?: NotifyStatusResult
  error?: PanelError
}

/** The notification state is keyed by Session so an old Session never leaks into the next. */
interface NotifyPanelState {
  sessionId: string
  statuses: Record<string, NotifyWorkspaceState>
}

/** The row key of one (workspace, feature) notification toggle. */
function notifyRowKey(workspace: string, feature: string): string {
  return `${workspace}\u0000${feature}`
}

/**
 * Render one conversation target verbatim: the gateway-bot p2p chat id and,
 * when the binding targets a thread, its topic id.
 * @param conversation - the Host-resolved target conversation.
 * @param t - the active translator.
 * @returns the target conversation label.
 */
function notifyTargetLabel(conversation: NotifyConversationView, t: Translator): string {
  return conversation.threadId === undefined || conversation.threadId === ''
    ? conversation.chatId
    : `${conversation.chatId} · ${t('notify.thread', { threadId: conversation.threadId })}`
}

/** One feature's switch values as the notification panel renders them. */
interface NotifyFeatureRowState {
  feature: string
  enabled: boolean
  effective: boolean
}

/**
 * Read one Workspace's feature switches. Current Hosts return
 * `featureSwitches` (with the effective AND judgement); an older Host without
 * that field still renders the authority feature list using the old
 * subscription-presence state.
 * @param read - the Workspace's notify-status result.
 * @param features - the Workspace's feature list as the authority read returned it.
 * @returns one row per feature with its switch values.
 */
function notifyFeatureStates(
  read: NotifyStatusResult,
  features: readonly string[],
): NotifyFeatureRowState[] {
  if (read.featureSwitches !== undefined) {
    // The Host already skips archived features; intersect with the Workspace
    // option's live feature list as a second gate so a stale status read can
    // never bring an archived row back (and unarchiving shows it again).
    const visible = new Set(features)
    return read.featureSwitches
      .filter(entry => visible.has(entry.feature))
      .map(entry => ({
        feature: entry.feature,
        enabled: entry.enabled,
        effective: entry.effective,
      }))
  }
  const subscribed = new Set(read.subscriptions.map(subscription => subscription.feature))
  return features.map((feature) => {
    const enabled = subscribed.has(feature)
    return { feature, enabled, effective: enabled }
  })
}

/**
 * The row key of one Workspace's notification master toggle. It is kept
 * distinct from the per-feature row keys so one busy write never reads as the
 * other one by name.
 */
function notifyWorkspaceRowKey(workspace: string): string {
  return `${workspace}\u0000\u0000workspace`
}

/**
 * The Feishu notification subscription section of both workbenches.
 *
 * It lists the role-scoped Workspace options the panel already holds (the
 * controller sees every Workspace, a Domain Lead only its own), so the rows
 * never widen beyond what the Host returned. Each Workspace starts collapsed
 * into one row: title, master switch, the enabled / total feature count and
 * an expand arrow. Expanding reveals the target conversation once at the top
 * and one bare feature row (name + switch) per feature. The switches send the
 * 01 panel commands; the parent re-reads notify-status afterwards.
 * @param props - the role-visible Workspaces, their notify status and the toggle handlers.
 * @returns the notification section, or null before the role-scoped read lands.
 */
function NotifySubscriptionSection({
  workspaces, loaded, statuses, busy, writeError, onToggle, onToggleWorkspace, t,
}: {
  workspaces: readonly PortfolioAuthorityWorkspaceOption[]
  loaded: boolean
  statuses: Record<string, NotifyWorkspaceState>
  busy: string | undefined
  writeError: { key: string; error: PanelError } | undefined
  onToggle: (workspace: string, feature: string, enabled: boolean) => void
  onToggleWorkspace: (workspace: string, enabled: boolean) => void
  t: Translator
}): ReactNode {
  // Per-Workspace expansion is local presentation state: every Workspace is
  // collapsed on mount and after the visible Workspace set changes.
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const workspaceKey = workspaces.map(workspace => workspace.root).join('\u0001')
  useEffect(() => { setExpanded({}) }, [workspaceKey])
  if (!loaded || workspaces.length === 0) return null
  return (
    <section
      data-notify-subscriptions
      style={{ marginBottom: 14, padding: 10, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
    >
      <div style={{ fontWeight: 600, marginBottom: 4 }}>{t('notify.title')}</div>
      <div style={{ color: labelSecondary, fontSize: 12, marginBottom: 6 }}>{t('notify.hint')}</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {workspaces.map((workspace) => {
          const state = statuses[workspace.root]
          const read = state?.read
          const isExpanded = expanded[workspace.root] === true
          const featureRows = read === undefined ? [] : notifyFeatureStates(read, workspace.features)
          const enabledCount = featureRows.filter(row => row.enabled).length
          const workspaceOn = read?.workspaceSwitch === true
          const masterKey = notifyWorkspaceRowKey(workspace.root)
          return (
            <div key={workspace.root} data-notify-workspace={workspace.root} data-notify-expanded={isExpanded ? 'true' : 'false'}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span style={{ fontWeight: 500, fontSize: 12, overflowWrap: 'anywhere' }}>
                  {workspace.title}
                </span>
                {read === undefined
                  ? null
                  : (
                    <>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={workspaceOn}
                        aria-label={t('notify.workspace.toggleAria', { workspace: workspace.title })}
                        data-notify-workspace-toggle
                        data-notify-toggle="workspace"
                        disabled={busy !== undefined}
                        onClick={() => { onToggleWorkspace(workspace.root, workspaceOn) }}
                        style={workspaceOn ? secondaryButton : quietButton}
                      >
                        {busy === masterKey
                          ? t('notify.saving')
                          : `${t('notify.workspace.label')} · ${t(workspaceOn ? 'notify.on' : 'notify.off')}`}
                      </button>
                      <span data-notify-workspace-count style={{ color: labelSecondary, fontSize: 12 }}>
                        {t('notify.count', { enabled: enabledCount, total: featureRows.length })}
                      </span>
                      <button
                        type="button"
                        data-notify-expand
                        aria-expanded={isExpanded}
                        aria-label={t(isExpanded ? 'notify.collapseAria' : 'notify.expandAria', { workspace: workspace.title })}
                        title={t(isExpanded ? 'notify.collapseAria' : 'notify.expandAria', { workspace: workspace.title })}
                        onClick={() => {
                          setExpanded(current => ({ ...current, [workspace.root]: current[workspace.root] !== true }))
                        }}
                        style={quietButton}
                      >
                        {isExpanded ? '▾' : '▸'}
                      </button>
                    </>
                  )}
              </div>
              {writeError?.key === masterKey
                ? (
                  <div
                    role="alert"
                    data-notify-workspace-error={workspace.root}
                    style={{ color: danger, fontSize: 12, overflowWrap: 'anywhere' }}
                  >
                    {'key' in writeError.error
                      ? t(writeError.error.key, writeError.error.params)
                      : writeError.error.text}
                  </div>
                )
                : null}
              {state?.error !== undefined
                ? (
                  <div
                    role="alert"
                    data-notify-read-error={workspace.root}
                    style={{ color: danger, fontSize: 12, overflowWrap: 'anywhere' }}
                  >
                    {'key' in state.error
                      ? t('notify.readError', { message: t(state.error.key, state.error.params) })
                      : t('notify.readError', { message: state.error.text })}
                  </div>
                )
                : read === undefined
                  ? (
                    <div data-notify-loading style={{ color: labelSecondary, fontSize: 12 }}>
                      {t('notify.loading')}
                    </div>
                  )
                  : isExpanded
                    ? (
                      <div
                        data-notify-details
                        style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}
                      >
                        {read.bound && read.target !== undefined
                          ? (
                            <div
                              data-notify-target
                              style={{ color: labelSecondary, fontSize: 12, overflowWrap: 'anywhere' }}
                            >
                              {t('notify.target', { target: notifyTargetLabel(read.target.conversation, t) })}
                            </div>
                          )
                          : read.bound
                            ? null
                            : (
                              <div
                                data-notify-unbound={workspace.root}
                                style={{ color: labelSecondary, fontSize: 12, overflowWrap: 'anywhere' }}
                              >
                                {read.unboundReason?.message ?? ''}
                              </div>
                            )}
                        {featureRows.length === 0
                          ? (
                            <div data-notify-empty style={{ color: labelSecondary, fontSize: 12 }}>
                              {t('notify.empty')}
                            </div>
                          )
                          : featureRows.map((entry) => {
                            const enabled = entry.enabled
                            const key = notifyRowKey(workspace.root, entry.feature)
                            const rowBusy = busy === key
                            return (
                              <div
                                key={entry.feature}
                                data-notify-row={entry.feature}
                                data-notify-enabled={enabled ? 'true' : 'false'}
                                data-notify-effective={entry.effective ? 'true' : 'false'}
                              >
                                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                                  <span style={{ fontWeight: 500, fontSize: 12, overflowWrap: 'anywhere' }}>
                                    {entry.feature}
                                  </span>
                                  <button
                                    type="button"
                                    role="switch"
                                    aria-checked={enabled}
                                    aria-label={t('notify.toggleAria', { feature: entry.feature })}
                                    data-notify-toggle={entry.feature}
                                    disabled={busy !== undefined}
                                    onClick={() => { onToggle(workspace.root, entry.feature, enabled) }}
                                    style={enabled ? secondaryButton : quietButton}
                                  >
                                    {rowBusy ? t('notify.saving') : t(enabled ? 'notify.on' : 'notify.off')}
                                  </button>
                                </div>
                                {writeError?.key === key
                                  ? (
                                    <div
                                      role="alert"
                                      data-notify-error={entry.feature}
                                      style={{ color: danger, fontSize: 12, overflowWrap: 'anywhere' }}
                                    >
                                      {'key' in writeError.error
                                        ? t(writeError.error.key, writeError.error.params)
                                        : writeError.error.text}
                                    </div>
                                  )
                                  : null}
                              </div>
                            )
                          })}
                      </div>
                    )
                    : null}
            </div>
          )
        })}
      </div>
    </section>
  )
}

/** Global quiet-hours setting as the Host returns it (notify-ui/03). */
interface QuietHoursFormState {
  enabled: boolean
  start: string
  end: string
}

/**
 * Read the `notify-quiet-hours` command answer. An older Host (or one without
 * the command) has no `settings` object, so the panel shows a readable
 * unavailable note instead of inventing defaults over its state.
 */
function readQuietHoursSettings(value: unknown): QuietHoursFormState | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const settings = (value as { settings?: unknown }).settings
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) return undefined
  const record = settings as Record<string, unknown>
  if (typeof record.enabled !== 'boolean') return undefined
  if (typeof record.start !== 'string' || typeof record.end !== 'string') return undefined
  return { enabled: record.enabled, start: record.start, end: record.end }
}

/**
 * Canonical `HH:MM` for a valid 24-hour clock string, else undefined. A
 * one-digit hour is accepted (`8:00`) and padded, matching the Host validator.
 */
function quietHoursClock(value: string): string | undefined {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/u.exec(value.trim())
  if (match === null) return undefined
  return `${String(match[1]).padStart(2, '0')}:${match[2]}`
}

/**
 * The Controller-only global quiet-hours form (notify-ui/03).
 *
 * Reads the saved setting with the `notify-quiet-hours` command and saves with
 * `notify-quiet-hours-set` (`enabled` + `start` + `end`). Validation is local
 * first (HH:MM format and start != end; a start later than the end crosses
 * midnight and is valid); a Host refusal is shown verbatim. Saving takes
 * effect on the next notification submit / tick, so no restart is needed.
 * @param props - the controller Session, the panel command runner and translator.
 * @returns the quiet-hours section.
 */
function QuietHoursSection({ sessionId, run, t }: {
  sessionId: string
  run: WorkspacePanelProps['run']
  t: Translator
}): ReactNode {
  const [form, setForm] = useState<QuietHoursFormState | undefined>()
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<PanelError | undefined>()
  const [notice, setNotice] = useState<string | undefined>()
  const savingRef = useRef(false)

  useEffect(() => {
    let active = true
    setForm(undefined)
    setLoaded(false)
    setError(undefined)
    setNotice(undefined)
    void (async () => {
      try {
        const value = await run(sessionId, { action: 'notify-quiet-hours' })
        if (!active) return
        const settings = readQuietHoursSettings(value)
        if (settings === undefined) setError({ key: 'quietHours.unavailable' })
        else setForm(settings)
      } catch (caught) {
        if (active) setError(errorOf(caught))
      } finally {
        if (active) setLoaded(true)
      }
    })()
    return () => { active = false }
  }, [run, sessionId])

  const save = async (): Promise<void> => {
    if (savingRef.current || form === undefined) return
    const start = quietHoursClock(form.start)
    const end = quietHoursClock(form.end)
    if (start === undefined) {
      setNotice(undefined)
      setError({ key: 'quietHours.error.startFormat' })
      return
    }
    if (end === undefined) {
      setNotice(undefined)
      setError({ key: 'quietHours.error.endFormat' })
      return
    }
    if (start === end) {
      setNotice(undefined)
      setError({ key: 'quietHours.error.same' })
      return
    }
    savingRef.current = true
    setSaving(true)
    setError(undefined)
    setNotice(undefined)
    try {
      const value = await run(sessionId, {
        action: 'notify-quiet-hours-set',
        enabled: form.enabled,
        start,
        end,
      })
      const settings = readQuietHoursSettings(value)
      if (settings === undefined) {
        setError({ key: 'quietHours.unavailable' })
      } else {
        setForm(settings)
        setNotice(t('quietHours.saved'))
      }
    } catch (caught) {
      setError(errorOf(caught))
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const fieldStyle = { ...inputStyle, width: 96 }
  const startPreview = form === undefined ? undefined : quietHoursClock(form.start)
  const endPreview = form === undefined ? undefined : quietHoursClock(form.end)

  return (
    <section
      data-quiet-hours
      style={{ marginBottom: 14, padding: 10, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
    >
      <div style={{ fontWeight: 600, marginBottom: 4 }}>{t('quietHours.title')}</div>
      <div style={{ color: labelSecondary, fontSize: 12, marginBottom: 6 }}>{t('quietHours.hint')}</div>
      {!loaded
        ? <div data-quiet-hours-loading style={{ color: labelSecondary, fontSize: 12 }}>{t('quietHours.loading')}</div>
        : form === undefined
          ? null
          : (
            <div data-quiet-hours-form>
              <label style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 8 }}>
                <input
                  type="checkbox"
                  data-quiet-hours-enabled
                  aria-label={t('quietHours.enabledAria')}
                  checked={form.enabled}
                  disabled={saving}
                  onChange={(event) => {
                    const enabled = event.target.checked
                    setForm(current => current === undefined ? current : { ...current, enabled })
                  }}
                />
                <span>{t('quietHours.enabled')}</span>
              </label>
              <div style={{ display: 'flex', gap: 8, alignItems: 'end', flexWrap: 'wrap', marginBottom: 6 }}>
                <label style={{ fontSize: 12, color: labelSecondary }}>
                  <div style={{ marginBottom: 2 }}>{t('quietHours.start')}</div>
                  <input
                    type="text"
                    inputMode="numeric"
                    placeholder="22:00"
                    data-quiet-hours-start
                    aria-label={t('quietHours.startAria')}
                    value={form.start}
                    disabled={saving}
                    onChange={(event) => {
                      const start = event.target.value
                      setForm(current => current === undefined ? current : { ...current, start })
                    }}
                    style={fieldStyle}
                  />
                </label>
                <label style={{ fontSize: 12, color: labelSecondary }}>
                  <div style={{ marginBottom: 2 }}>{t('quietHours.end')}</div>
                  <input
                    type="text"
                    inputMode="numeric"
                    placeholder="08:00"
                    data-quiet-hours-end
                    aria-label={t('quietHours.endAria')}
                    value={form.end}
                    disabled={saving}
                    onChange={(event) => {
                      const end = event.target.value
                      setForm(current => current === undefined ? current : { ...current, end })
                    }}
                    style={fieldStyle}
                  />
                </label>
                <button
                  type="button"
                  data-quiet-hours-save
                  disabled={saving}
                  onClick={() => { void save() }}
                  style={secondaryButton}
                >
                  {saving ? t('quietHours.saving') : t('quietHours.save')}
                </button>
              </div>
              {startPreview !== undefined && endPreview !== undefined && startPreview > endPreview
                ? (
                  <div data-quiet-hours-midnight style={{ fontSize: 12, color: labelSecondary, marginBottom: 4 }}>
                    {t('quietHours.crossesMidnight', { start: startPreview, end: endPreview })}
                  </div>
                )
                : null}
              <div data-quiet-hours-digest style={{ fontSize: 12, color: labelSecondary, marginBottom: 4 }}>
                {t('quietHours.digestAt', { time: endPreview ?? form.end })}
              </div>
            </div>
          )}
      {error !== undefined
        ? (
          <div role="alert" data-quiet-hours-error style={{ color: danger, fontSize: 12, marginTop: 4, overflowWrap: 'anywhere' }}>
            {'key' in error ? t(error.key, error.params) : error.text}
          </div>
        )
        : null}
      {notice !== undefined
        ? <div data-quiet-hours-notice style={{ color: labelSecondary, fontSize: 12, marginTop: 4 }}>{notice}</div>
        : null}
    </section>
  )
}

/**
 * The Controller-only Feishu channel binding management entry
 * (controller-feishu-channel/04).
 *
 * Uses the three 03 binding-management actions through the existing
 * `superagent-workspace` run bridge only (there is no read route and no second
 * command channel). It reads the current binding plus the dedicated bot's p2p
 * candidates and writes bind / rebind / unbind; every successful write re-reads
 * the status so the section always shows what the Host persisted. The parent
 * mounts it only for the controller Session, so any other role neither renders
 * the section nor sends its status read.
 * @param props - the controller Session, the panel command runner and translator.
 * @returns the controller Feishu channel binding section.
 */
function ControllerFeishuBindingSection({ sessionId, run, t }: {
  sessionId: string
  run: WorkspacePanelProps['run']
  t: Translator
}): ReactNode {
  const [status, setStatus] = useState<ControllerFeishuBindingStatusResult | undefined>()
  const [loaded, setLoaded] = useState(false)
  const [readError, setReadError] = useState<PanelError | undefined>()
  const [writeError, setWriteError] = useState<PanelError | undefined>()
  const [notice, setNotice] = useState<string | undefined>()
  const [busy, setBusy] = useState<'bind' | 'unbind' | 'reload' | undefined>()
  const [selectedChatId, setSelectedChatId] = useState<string | undefined>()
  const busyRef = useRef(false)

  /** Apply one status result and keep the selection on a still-listed candidate. */
  const applyStatus = useCallback((next: ControllerFeishuBindingStatusResult): void => {
    setStatus(next)
    setSelectedChatId((current) => {
      if (current !== undefined && next.candidates.some(candidate => candidate.chatId === current)) {
        return current
      }
      const boundChatId = next.bound ? next.binding?.chatId : undefined
      if (boundChatId !== undefined && next.candidates.some(candidate => candidate.chatId === boundChatId)) {
        return boundChatId
      }
      return next.candidates[0]?.chatId
    })
  }, [])

  const fetchStatus = useCallback(async (): Promise<ControllerFeishuBindingStatusResult> => (
    readControllerFeishuBindingStatus(await run(sessionId, { action: 'controller-feishu-binding-status' }))
  ), [run, sessionId])

  useEffect(() => {
    let active = true
    setStatus(undefined)
    setLoaded(false)
    setReadError(undefined)
    setWriteError(undefined)
    setNotice(undefined)
    setBusy(undefined)
    setSelectedChatId(undefined)
    busyRef.current = false
    void (async () => {
      try {
        const next = await fetchStatus()
        if (!active) return
        applyStatus(next)
        setReadError(undefined)
      } catch (caught) {
        if (active) setReadError(errorOf(caught))
      } finally {
        if (active) setLoaded(true)
      }
    })()
    return () => { active = false }
  }, [applyStatus, fetchStatus])

  /** Re-read the status after a write; a failed refresh keeps the last shown facts. */
  const refreshStatus = async (): Promise<void> => {
    try {
      applyStatus(await fetchStatus())
      setReadError(undefined)
    } catch (caught) {
      setReadError(errorOf(caught))
    }
  }

  const bind = async (): Promise<void> => {
    if (busyRef.current || selectedChatId === undefined) return
    const chatId = selectedChatId
    const rebinding = status?.bound === true
    busyRef.current = true
    setBusy('bind')
    setWriteError(undefined)
    setNotice(undefined)
    try {
      readControllerFeishuBindingBind(
        await run(sessionId, { action: 'controller-feishu-binding-bind', chatId }),
      )
      await refreshStatus()
      setNotice(t(rebinding ? 'feishuBinding.reboundNotice' : 'feishuBinding.boundNotice'))
    } catch (caught) {
      setWriteError(errorOf(caught))
    } finally {
      busyRef.current = false
      setBusy(undefined)
    }
  }

  const unbind = async (): Promise<void> => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy('unbind')
    setWriteError(undefined)
    setNotice(undefined)
    try {
      readControllerFeishuBindingUnbind(
        await run(sessionId, { action: 'controller-feishu-binding-unbind' }),
      )
      await refreshStatus()
      setNotice(t('feishuBinding.unboundNotice'))
    } catch (caught) {
      setWriteError(errorOf(caught))
    } finally {
      busyRef.current = false
      setBusy(undefined)
    }
  }

  const reload = async (): Promise<void> => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy('reload')
    setWriteError(undefined)
    setNotice(undefined)
    try {
      await refreshStatus()
    } finally {
      busyRef.current = false
      setBusy(undefined)
    }
  }

  const errorText = (error: PanelError): string => (
    'key' in error ? t(error.key, error.params) : error.text
  )
  const candidates = status?.candidates ?? []
  const binding = status?.bound === true ? status.binding : undefined
  const selectedCandidate = candidates.some(candidate => candidate.chatId === selectedChatId)
  const disabled = busy !== undefined
  const stateHint = status === undefined || binding !== undefined
    ? undefined
    : status.state === 'unbound'
      ? t('feishuBinding.state.unbound')
      : status.state === 'unset'
        ? t('feishuBinding.state.unset')
        : t('feishuBinding.state.unusable')

  return (
    <section
      data-controller-feishu-binding
      data-controller-feishu-binding-state={status?.state}
      data-controller-feishu-binding-busy={busy}
      style={{ marginBottom: 14, padding: 10, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ fontWeight: 600 }}>{t('feishuBinding.title')}</div>
        <button
          type="button"
          data-controller-feishu-binding-reload
          disabled={disabled || !loaded}
          onClick={() => { void reload() }}
          style={secondaryButton}
        >
          {busy === 'reload' ? t('feishuBinding.reloading') : t('feishuBinding.reload')}
        </button>
      </div>
      <div style={{ color: labelSecondary, fontSize: 12, marginBottom: 6 }}>{t('feishuBinding.hint')}</div>
      {!loaded
        ? (
          <div data-controller-feishu-binding-loading style={{ color: labelSecondary, fontSize: 12 }}>
            {t('feishuBinding.loading')}
          </div>
        )
        : (
          <>
            {readError === undefined
              ? null
              : (
                <div
                  role="alert"
                  data-controller-feishu-binding-read-error
                  style={{ color: danger, fontSize: 12, marginBottom: 6, overflowWrap: 'anywhere' }}
                >
                  {t('feishuBinding.readError', { message: errorText(readError) })}
                </div>
              )}
            {status === undefined
              ? null
              : (
                <div data-controller-feishu-binding-body>
                  <div data-controller-feishu-binding-current style={{ fontSize: 12, marginBottom: 8 }}>
                    <div style={{ fontWeight: 600, marginBottom: 2 }}>{t('feishuBinding.current')}</div>
                    {binding === undefined
                      ? (
                        <div data-controller-feishu-binding-unbound>
                          <div data-controller-feishu-binding-unbound-label style={{ fontWeight: 600 }}>
                            {t('feishuBinding.unbound')}
                          </div>
                          {stateHint === undefined
                            ? null
                            : (
                              <div data-controller-feishu-binding-state-hint style={{ color: labelSecondary }}>
                                {stateHint}
                              </div>
                            )}
                          {status.unboundReason === undefined
                            ? null
                            : (
                              <div
                                data-controller-feishu-binding-reason
                                style={{ color: labelSecondary, overflowWrap: 'anywhere' }}
                              >
                                {t('feishuBinding.reason', { message: status.unboundReason })}
                              </div>
                            )}
                        </div>
                      )
                      : (
                        <div data-controller-feishu-binding-bound>
                          <div data-controller-feishu-binding-chat-id style={{ overflowWrap: 'anywhere' }}>
                            {t('feishuBinding.boundChat', { chatId: binding.chatId })}
                          </div>
                          <div
                            data-controller-feishu-binding-profile
                            style={{ color: labelSecondary, overflowWrap: 'anywhere' }}
                          >
                            {t('feishuBinding.boundProfile', { profile: binding.profile })}
                          </div>
                          <div data-controller-feishu-binding-bound-at style={{ color: labelSecondary }}>
                            {t('feishuBinding.boundAt', {
                              at: binding.boundAt,
                              source: t(`feishuBinding.source.${binding.source}`),
                            })}
                          </div>
                        </div>
                      )}
                  </div>

                  <div data-controller-feishu-binding-candidates-section style={{ fontSize: 12 }}>
                    <div style={{ fontWeight: 600, marginBottom: 2 }}>{t('feishuBinding.candidates')}</div>
                    <div style={{ color: labelSecondary, marginBottom: 4 }}>{t('feishuBinding.candidatesHint')}</div>
                    {status.candidatesError !== undefined
                      ? (
                        <div
                          role="alert"
                          data-controller-feishu-binding-candidates-error
                          style={{ color: danger, overflowWrap: 'anywhere' }}
                        >
                          {t('feishuBinding.candidatesError', { message: status.candidatesError.message })}
                        </div>
                      )
                      : candidates.length === 0
                        ? (
                          <div data-controller-feishu-binding-no-candidates style={{ color: labelSecondary }}>
                            {t('feishuBinding.noCandidates')}
                          </div>
                        )
                        : (
                          <div
                            data-controller-feishu-binding-candidates
                            style={{ display: 'flex', flexDirection: 'column', gap: 4 }}
                          >
                            {candidates.map((candidate) => {
                              const current = binding?.chatId === candidate.chatId
                              return (
                                <label
                                  key={candidate.chatId}
                                  data-controller-feishu-binding-candidate={candidate.chatId}
                                  data-controller-feishu-binding-candidate-current={current ? 'true' : undefined}
                                  style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}
                                >
                                  <input
                                    type="radio"
                                    name={`controller-feishu-binding-candidate-${sessionId}`}
                                    value={candidate.chatId}
                                    checked={selectedChatId === candidate.chatId}
                                    disabled={disabled}
                                    onChange={() => setSelectedChatId(candidate.chatId)}
                                    aria-label={t('feishuBinding.candidateAria', { chatId: candidate.chatId })}
                                  />
                                  <span style={{ overflowWrap: 'anywhere' }}>
                                    {candidate.name === undefined
                                      ? candidate.chatId
                                      : `${candidate.name} · ${candidate.chatId}`}
                                  </span>
                                  {current
                                    ? (
                                      <span data-controller-feishu-binding-current-mark style={featureStateBadge}>
                                        {t('feishuBinding.currentMark')}
                                      </span>
                                    )
                                    : null}
                                </label>
                              )
                            })}
                          </div>
                        )}
                  </div>

                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                    <button
                      type="button"
                      data-controller-feishu-binding-submit
                      data-controller-feishu-binding-submit-action={status.bound ? 'rebind' : 'bind'}
                      disabled={disabled || !selectedCandidate}
                      onClick={() => { void bind() }}
                      style={secondaryButton}
                    >
                      {busy === 'bind'
                        ? t('feishuBinding.binding')
                        : status.bound
                          ? t('feishuBinding.rebind')
                          : t('feishuBinding.bind')}
                    </button>
                    {status.bound
                      ? (
                        <button
                          type="button"
                          data-controller-feishu-binding-unbind
                          disabled={disabled}
                          onClick={() => { void unbind() }}
                          style={quietButton}
                        >
                          {busy === 'unbind' ? t('feishuBinding.unbinding') : t('feishuBinding.unbind')}
                        </button>
                      )
                      : null}
                  </div>
                </div>
              )}
            {writeError === undefined
              ? null
              : (
                <div
                  role="alert"
                  data-controller-feishu-binding-write-error
                  style={{ color: danger, fontSize: 12, marginTop: 4, overflowWrap: 'anywhere' }}
                >
                  {t('feishuBinding.writeError', { message: errorText(writeError) })}
                </div>
              )}
            {notice === undefined
              ? null
              : (
                <div
                  data-controller-feishu-binding-notice
                  style={{ color: labelSecondary, fontSize: 12, marginTop: 4 }}
                >
                  {notice}
                </div>
              )}
          </>
        )}
    </section>
  )
}

/** Local state of one inline 回答 form, keyed by `needYouAnswerKey`. */
interface NeedYouAnswerUiState {
  open: boolean
  draft: string
  submitting: boolean
  error?: string
}

/**
 * Render the 回答 control of one human needs-decision ticket row: a button
 * that opens a text input inside the row, then submits the typed answer.
 * The parent owns the request, the refresh, and the in-flight lock.
 * @param props - the row, its local state, the translator, and the handlers.
 * @returns the closed button or the open inline form.
 */
function NeedYouAnswerControl({
  task,
  state,
  t,
  onOpen,
  onChange,
  onCancel,
  onSubmit,
}: {
  task: NeedYouTaskRow
  state: NeedYouAnswerUiState | undefined
  t: Translator
  onOpen: () => void
  onChange: (value: string) => void
  onCancel: () => void
  onSubmit: () => void
}): ReactNode {
  if (state === undefined || !state.open) {
    return (
      <button
        type="button"
        data-need-you-answer-open={task.id}
        aria-label={t('needYou.answer.openAria', { ticket: task.id })}
        onClick={onOpen}
        style={secondaryButton}
      >
        {t('needYou.answer.open')}
      </button>
    )
  }
  return (
    <div
      data-need-you-answer={task.id}
      data-need-you-answer-submitting={state.submitting ? 'true' : undefined}
      style={{ display: 'flex', flexDirection: 'column', gap: 4, width: '100%' }}
    >
      <label style={{ display: 'block' }}>
        <span style={{ display: 'block', fontSize: 11.5, color: labelSecondary }}>
          {t('needYou.answer.label')}
        </span>
        <input
          type="text"
          data-need-you-answer-input={task.id}
          aria-label={t('needYou.answer.inputAria', { ticket: task.id })}
          placeholder={t('needYou.answer.placeholder')}
          value={state.draft}
          disabled={state.submitting}
          onChange={event => { onChange(event.target.value) }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !state.submitting) {
              event.preventDefault()
              onSubmit()
            }
          }}
          style={inputStyle}
        />
      </label>
      {state.error === undefined
        ? null
        : (
          <div
            role="alert"
            data-need-you-answer-error={task.id}
            style={{ color: danger, fontSize: 11.5, overflowWrap: 'anywhere' }}
          >
            {state.error}
          </div>
        )}
      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        <button
          type="button"
          data-need-you-answer-submit={task.id}
          disabled={state.submitting}
          onClick={onSubmit}
          style={secondaryButton}
        >
          {state.submitting ? t('needYou.answer.submitting') : t('needYou.answer.submit')}
        </button>
        <button
          type="button"
          data-need-you-answer-cancel={task.id}
          disabled={state.submitting}
          onClick={onCancel}
          style={quietButton}
        >
          {t('needYou.answer.cancel')}
        </button>
      </div>
    </div>
  )
}

/**
 * Render the Workspace entry and initialization panel.
 * @param props - session scope, command runner, and shared overview store.
 * @returns the panel content.
 */
export function WorkspacePanel({
  sessionId,
  run,
  stopRun,
  authorityRun,
  readAuthority,
  readRepositories,
  overview,
  t: providedT,
  openSession,
}: WorkspacePanelProps): ReactNode {
  const t = providedT ?? fallbackTranslator
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<PanelError | undefined>()
  const [busy, setBusy] = useState<string | undefined>()
  const [path, setPath] = useState('')
  const [title, setTitle] = useState('')
  // The Host's entry detection for the typed path, plus the read-only
  // migration target and preview of a detected old workbench. The panel only
  // renders what the Host returned; it never derives a shape itself.
  const [entry, setEntry] = useState<EntryDetectionState | undefined>()
  const [migrateTarget, setMigrateTarget] = useState('')
  const [migration, setMigration] = useState<MigrationPreviewState | undefined>()
  // The last confirmed apply's result and the readable reason of a failed
  // one. A failure keeps `migration` as the still-unapplied preview.
  const [migrationApplied, setMigrationApplied] = useState<MigrationAppliedState | undefined>()
  const [migrationError, setMigrationError] = useState<string | undefined>()
  // Set only when the Host answered `choice-required`: the human's reuse / new
  // answer goes back to the Host, which owns the binding change.
  const [bindingChoice, setBindingChoice] = useState<{ planningSessionId?: string } | undefined>()
  const [initTarget, setInitTarget] = useState<string | undefined>()
  const [initState, setInitState] = useState<InitStatusResult | undefined>()
  const [needYou, setNeedYou] = useState<NeedYouResult | undefined>()
  const [needYouError, setNeedYouError] = useState<PanelError | undefined>()
  // Local state of the inline 回答 forms, keyed by `needYouAnswerKey`. The
  // Set is the synchronous double-submit lock: React's disabled attribute
  // only appears after the next render, so it cannot reject the second click
  // of one in-flight answer on its own.
  const [needYouAnswer, setNeedYouAnswer] = useState<Record<string, NeedYouAnswerUiState>>({})
  const needYouAnswerInFlight = useRef<Set<string>>(new Set())
  // Per-row state of the authorization-class controls: which row is
  // submitting (the buttons are disabled while it is), and the last readable
  // inline error / notice for that row.
  const [needYouActionBusy, setNeedYouActionBusy] = useState<
    { key: string; action: 'grant' | 'revoke' } | undefined
  >()
  const [needYouActionError, setNeedYouActionError] = useState<{ key: string; error: PanelError } | undefined>()
  const [needYouActionNotice, setNeedYouActionNotice] = useState<{ key: string; text: string } | undefined>()
  const [formOpen, setFormOpen] = useState(false)
  const [selectedRange, setSelectedRange] = useState<InitRange | undefined>()
  const [requirementSource, setRequirementSource] = useState('')
  const [stopMode, setStopMode] = useState<'soft' | 'hard'>('soft')
  // The controller is not bound to a Workspace: the top-level stop card must
  // name one explicitly. A single known Workspace is selected automatically.
  const [stopWorkspace, setStopWorkspace] = useState('')
  const [stopFeature, setStopFeature] = useState('')
  const [stopBusy, setStopBusy] = useState(false)
  const [stopNotice, setStopNotice] = useState<string | undefined>()
  const [controllerBusy, setControllerBusy] = useState(false)
  // The feature whose archive / restore command is in flight, and the last
  // archive failure (the readable Host message kept verbatim).
  const [archiveBusy, setArchiveBusy] = useState<string | undefined>()
  const [archiveError, setArchiveError] = useState<
    { feature: string; action: 'archive' | 'restore'; message: string } | undefined
  >()
  // The notify-status read of every role-visible Workspace, keyed by Session.
  // The feature toggles send the 01 notify-on / notify-off commands, the
  // master toggle sends notify-workspace, and every write re-reads status.
  const [notifyState, setNotifyState] = useState<NotifyPanelState | undefined>()
  const [notifyBusy, setNotifyBusy] = useState<string | undefined>()
  const [notifyWriteError, setNotifyWriteError] = useState<{ key: string; error: PanelError } | undefined>()
  const notifyBusyRef = useRef(false)
  const [authorityStatus, setAuthorityStatus] = useState<PortfolioAuthorityStatusResult | undefined>()
  const [authorityOptions, setAuthorityOptions] = useState<PortfolioAuthorityWorkspaceOption[]>([])
  const [authorityMode, setAuthorityMode] = useState<'all' | 'selected'>('all')
  const [authorityPairs, setAuthorityPairs] = useState<string[]>([])
  const [authorityBusy, setAuthorityBusy] = useState<'grant' | 'revoke' | undefined>()
  const [authorityNotice, setAuthorityNotice] = useState<string | undefined>()
  // The read-only post-grant readout: one row per (workspace, feature) of the
  // granted scope, computed from the feature-state projection the authority
  // read already returned. Never written back to the authority record.
  const [authorityDispatch, setAuthorityDispatch] = useState<WorkspacePanelAuthorityDispatchRow[] | undefined>()
  const [authorityError, setAuthorityError] = useState<PanelError | undefined>()
  const [authorityLoaded, setAuthorityLoaded] = useState(false)
  // The role comes from the overview read the Host scopes to this Session.
  // It is keyed by sessionId so a previous Session's role never leaks into
  // the next Session while the new overview read is still in flight.
  const [sessionRole, setSessionRole] = useState<{ sessionId: string; role: PanelViewRole } | undefined>()
  // The read-only run / ticket view of an orchestrator or Worker Session,
  // keyed by sessionId for the same reason as the role.
  const [roleView, setRoleView] = useState<{ sessionId: string; view?: WorkspacePanelRoleView } | undefined>()
  // The Domain Lead's own Workspace option (role-scoped read only).
  const [requirementOption, setRequirementOption] = useState<PortfolioAuthorityWorkspaceOption | undefined>()
  // The Domain Lead's read-only summary of the active run authority, already
  // projected onto its own Workspace by the Host. Never shown to the controller.
  const [authoritySummary, setAuthoritySummary] = useState<WorkspacePanelAuthoritySummary | undefined>()
  const [repositoryPanelOpen, setRepositoryPanelOpen] = useState(false)
  const [repositories, setRepositories] = useState<WorkspaceRepositoryState[]>([])
  const [repositoriesLoaded, setRepositoriesLoaded] = useState(false)
  const [repositoryError, setRepositoryError] = useState<PanelError | undefined>()
  const [confirmRemoveRepository, setConfirmRemoveRepository] = useState<string | undefined>()

  useEffect(() => {
    setArchiveBusy(undefined)
    setArchiveError(undefined)
    setNeedYouAnswer({})
    // Never show (or reuse) a previous Session's authority facts while the
    // new Session's overview and role-scoped read are still in flight.
    setSessionRole(undefined)
    setRoleView(undefined)
    setAuthorityStatus(undefined)
    setAuthorityOptions([])
    setRequirementOption(undefined)
    setAuthoritySummary(undefined)
    setAuthorityMode('all')
    setAuthorityPairs([])
    setAuthorityBusy(undefined)
    setAuthorityNotice(undefined)
    setAuthorityError(undefined)
    setAuthorityDispatch(undefined)
    setAuthorityLoaded(false)
    setNeedYouActionBusy(undefined)
    setNeedYouActionError(undefined)
    setNeedYouActionNotice(undefined)
    setNotifyState(undefined)
    setNotifyBusy(undefined)
    setNotifyWriteError(undefined)
    notifyBusyRef.current = false
  }, [sessionId])

  const resetForm = useCallback(() => {
    setSelectedRange(undefined)
    setRequirementSource('')
  }, [])

  const openForm = useCallback(() => {
    resetForm()
    setFormOpen(true)
  }, [resetForm])

  const dismissForm = useCallback(() => {
    setFormOpen(false)
    resetForm()
  }, [resetForm])

  /** Re-read only the need_you rows, after one row's action changed the Host state. */
  const reloadNeedYou = useCallback(async () => {
    if (sessionId === undefined || sessionId === '') return
    try {
      setNeedYou(readNeedYou(await run(sessionId, { action: 'need-you' })))
      setNeedYouError(undefined)
    } catch (caught) {
      setNeedYou(undefined)
      setNeedYouError(errorOf(caught))
    }
  }, [run, sessionId])

  const refresh = useCallback(async (force = false) => {
    if (sessionId === undefined || sessionId === '') {
      setLoaded(true)
      return
    }
    try {
      const value = await overview.load(sessionId, force)
      // An older Host's overview has no `role`: keep the pre-role full panel
      // (still with no authority read). Every current Host reports one of the
      // five durable Session roles.
      const role: PanelViewRole = value.role ?? 'legacy'
      setWorkspaces(value.workspaces)
      setSessionRole({ sessionId, role })
      setRoleView({ sessionId, ...(value.view === undefined ? {} : { view: value.view }) })
      setError(undefined)
      const active = value.workspaces.find(workspace => workspace.planningSessionId === sessionId)
      // The controller's "Needs you" is cross-Workspace; a Domain Lead's is
      // its own bound Workspace only. Every other role reads no need-you.
      const wantsNeedYou = role === 'controller'
        || ((role === 'domain-lead' || role === 'legacy') && active !== undefined)
      if (!wantsNeedYou) {
        setNeedYou(undefined)
        setNeedYouError(undefined)
      } else {
        try {
          const nextNeedYou = readNeedYou(await run(sessionId, { action: 'need-you' }))
          setNeedYou(nextNeedYou)
          // Drop the inline answer state of rows the Host no longer reports
          // (for example a row answered elsewhere or fixed by a rerun).
          const answerKeys = needYouAnswerKeys(nextNeedYou.tasks, nextNeedYou.workspace)
          setNeedYouAnswer(current => {
            const kept = Object.entries(current).filter(([key]) => answerKeys.has(key))
            return kept.length === Object.keys(current).length ? current : Object.fromEntries(kept)
          })
          setNeedYouError(undefined)
        } catch (caught) {
          setNeedYou(undefined)
          setNeedYouError(errorOf(caught))
        }
      }
      // Only the Domain Lead (and the pre-role legacy panel) has an
      // initialization section, so only it reads init status.
      if (role !== 'domain-lead' && role !== 'legacy') {
        setInitState(undefined)
        return
      }
      const target = initTarget !== undefined && value.workspaces.some(workspace => workspace.root === initTarget)
        ? initTarget
        : active?.root
      if (target === undefined) {
        setInitState(undefined)
        return
      }
      let status = value.init
      if (target !== active?.root) {
        try {
          status = readInitStatus(await run(sessionId, { action: 'init-status', path: target }))
        } catch {
          // Initialization UI is optional for the manual Workspace entry flow.
          setInitState(undefined)
          return
        }
      }
      setInitState(status)
      if (initTarget === undefined && status.found && status.init?.autoPrompt === true) {
        try {
          const claimValue = await run(sessionId, { action: 'init-claim', path: target })
          const claim = readInitClaim(claimValue)
          if (claim.init !== undefined) {
            const workspaceInfo = claim.workspace ?? status.workspace
            setInitState({
              found: claim.found,
              ...(workspaceInfo === undefined ? {} : { workspace: workspaceInfo }),
              init: claim.init,
            })
          }
          if (claim.claimed) openForm()
        } catch {
          // A failed claim leaves the list usable; the next read rechecks.
        } finally {
          overview.invalidate(sessionId)
        }
      }
    } catch (caught) {
      setError(errorOf(caught))
    } finally {
      setLoaded(true)
    }
  }, [initTarget, openForm, overview, run, sessionId])

  /**
   * Settle one major repair request from its need-you row's approve / reject
   * control. The accepted / rejected decision and the resolution go through
   * the `settle-repair-request` Host command, which runs the same settle write
   * as the superagent_repair `settle` action. On success the row is dropped
   * locally and the need-you read is refreshed so a settled request can no
   * longer linger; a rejected command throws the readable Host error back to
   * the row.
   */
  const settleRepairRequest = async (
    requestId: string,
    status: 'accepted' | 'rejected',
    resolution: string,
  ): Promise<void> => {
    if (sessionId === undefined || sessionId === '') {
      throw new Error('Open a Session to settle a repair request.')
    }
    await run(sessionId, { action: 'settle-repair-request', requestId, status, resolution })
    setNeedYou(current => current === undefined
      ? current
      : { ...current, tasks: current.tasks.filter(task => task.id !== requestId) })
    await refresh(true)
  }

  useEffect(() => {
    void refresh()
  }, [refresh])

  const activeRole = sessionRole !== undefined && sessionRole.sessionId === sessionId
    ? sessionRole.role
    : undefined

  // The role-scoped Workspace options the notification section lists: every
  // Workspace for the controller, only the bound one for a Domain Lead. The
  // Host re-authorizes every notify command, so this is presentation scope.
  const notifyWorkspaces: readonly PortfolioAuthorityWorkspaceOption[] = activeRole === 'controller'
    ? authorityOptions
    : activeRole === 'domain-lead' && requirementOption !== undefined
      ? [requirementOption]
      : []
  const notifyStatuses = notifyState !== undefined && notifyState.sessionId === sessionId ? notifyState.statuses : {}
  const notifyWorkspaceKey = notifyWorkspaces
    .map(workspace => `${workspace.root}\u0000${workspace.features.join('\u0000')}`)
    .join('\u0001')

  /** Re-read one Workspace's notification state from the 01 notify-status command. */
  const loadNotifyStatus = useCallback(async (workspace: string): Promise<void> => {
    if (sessionId === undefined || sessionId === '') return
    const currentSession = sessionId
    setNotifyState((current) => {
      const previous = current?.sessionId === currentSession ? current.statuses : {}
      return {
        sessionId: currentSession,
        statuses: {
          ...previous,
          [workspace]: { ...(previous[workspace] ?? { loading: false }), loading: true },
        },
      }
    })
    try {
      const read = readNotifyStatus(await run(currentSession, { action: 'notify-status', workspace }))
      setNotifyState((current) => {
        const previous = current?.sessionId === currentSession ? current.statuses : {}
        return { sessionId: currentSession, statuses: { ...previous, [workspace]: { loading: false, read } } }
      })
    } catch (caught) {
      setNotifyState((current) => {
        const previous = current?.sessionId === currentSession ? current.statuses : {}
        return {
          sessionId: currentSession,
          statuses: { ...previous, [workspace]: { loading: false, error: errorOf(caught) } },
        }
      })
    }
  }, [run, sessionId])

  useEffect(() => {
    for (const workspace of notifyWorkspaces) void loadNotifyStatus(workspace.root)
  }, [loadNotifyStatus, notifyWorkspaceKey])

  /**
   * Flip one feature's Feishu subscription through the 01 notify-on /
   * notify-off command, then re-read the Workspace so state, target and the
   * unbound reason always reflect what was written.
   */
  const toggleNotify = async (workspace: string, feature: string, enabled: boolean): Promise<void> => {
    if (sessionId === undefined || sessionId === '' || notifyBusyRef.current) return
    notifyBusyRef.current = true
    const key = notifyRowKey(workspace, feature)
    setNotifyBusy(key)
    setNotifyWriteError(undefined)
    try {
      await run(sessionId, { action: enabled ? 'notify-off' : 'notify-on', workspace, feature })
      await loadNotifyStatus(workspace)
    } catch (caught) {
      setNotifyWriteError({ key, error: errorOf(caught) })
    } finally {
      notifyBusyRef.current = false
      setNotifyBusy(undefined)
    }
  }

  /**
   * Flip one Workspace's notification master switch through the 01
   * notify-workspace action, then re-read that Workspace so the master state,
   * feature counts and target always reflect what was written.
   */
  const toggleNotifyWorkspace = async (workspace: string, enabled: boolean): Promise<void> => {
    if (sessionId === undefined || sessionId === '' || notifyBusyRef.current) return
    notifyBusyRef.current = true
    const key = notifyWorkspaceRowKey(workspace)
    setNotifyBusy(key)
    setNotifyWriteError(undefined)
    try {
      await run(sessionId, { action: 'notify-workspace', workspace, enabled: !enabled })
      await loadNotifyStatus(workspace)
    } catch (caught) {
      setNotifyWriteError({ key, error: errorOf(caught) })
    } finally {
      notifyBusyRef.current = false
      setNotifyBusy(undefined)
    }
  }

  const loadAuthority = useCallback(async (role: PanelViewRole): Promise<WorkspacePanelAuthorityRead | undefined> => {
    // Only the controller and a Domain Lead display or read authority. The
    // orchestrator, Worker, other and legacy panels make not a single request.
    if ((role !== 'controller' && role !== 'domain-lead') || sessionId === undefined || sessionId === '') {
      setAuthorityStatus(undefined)
      setAuthorityOptions([])
      setRequirementOption(undefined)
      setAuthoritySummary(undefined)
      setAuthorityError(undefined)
      setAuthorityLoaded(true)
      return undefined
    }
    if (readAuthority === undefined) {
      setAuthorityStatus(undefined)
      setAuthorityOptions([])
      setRequirementOption(undefined)
      setAuthoritySummary(undefined)
      setAuthorityError({ key: 'authority.unavailable' })
      setAuthorityLoaded(true)
      return undefined
    }
    try {
      const read = readWorkspacePanelAuthority(await readAuthority(sessionId))
      if (read.role !== role) {
        // The Host re-resolves the role on every read; follow its answer so a
        // Session that lost the role stops showing its block on the next render.
        setSessionRole({ sessionId, role: read.role })
      }
      if (read.role === 'controller') {
        setAuthorityStatus(read.status)
        setAuthorityOptions(read.options.workspaces)
        setRequirementOption(undefined)
        setAuthoritySummary(undefined)
        const record = read.status.authority
        if (record === undefined) {
          setAuthorityMode('all')
          setAuthorityPairs([])
        } else {
          setAuthorityMode(record.scope.kind)
          setAuthorityPairs(record.scope.kind === 'selected'
            ? record.scope.items.map(authorityPairKey)
            : [])
        }
      } else if (read.role === 'domain-lead') {
        setAuthorityStatus(undefined)
        setAuthorityOptions([])
        setRequirementOption(read.workspace)
        setAuthoritySummary(read.summary)
      } else {
        setAuthorityStatus(undefined)
        setAuthorityOptions([])
        setRequirementOption(undefined)
        setAuthoritySummary(undefined)
      }
      setAuthorityError(undefined)
      return read
    } catch (caught) {
      setAuthorityStatus(undefined)
      setAuthorityOptions([])
      setRequirementOption(undefined)
      setAuthoritySummary(undefined)
      setAuthorityError(errorOf(caught))
      return undefined
    } finally {
      setAuthorityLoaded(true)
    }
  }, [readAuthority, sessionId])

  useEffect(() => {
    if (activeRole === undefined) return
    void loadAuthority(activeRole)
  }, [activeRole, loadAuthority])

  /**
   * Re-read the two projections the ticket board and the need-you list come
   * from after a draft ticket's Host command changed the ticket: the authority
   * read carries the board rows, the overview refresh carries need-you (a
   * cancellation can cascade a dependent into it).
   */
  const reloadAfterDraftTicketChange = async (): Promise<void> => {
    if (activeRole === 'controller' || activeRole === 'domain-lead') {
      await loadAuthority(activeRole)
    }
    await refresh(true)
  }

  /**
   * 定稿 one draft ticket through the `finalise-ticket` Workspace command —
   * the same `TaskOperations.setExecution(..., 'pending')` path as
   * `superagent_task set_execution`. A Host rejection is thrown back to the
   * row, whose inline error shows the Host message.
   */
  const finaliseDraftTicket = async (row: TicketBoardRow): Promise<void> => {
    if (sessionId === undefined || sessionId === '') {
      throw new Error('Open a Session to finalise a draft ticket.')
    }
    await run(sessionId, finaliseTicketRequest({
      feature: row.feature,
      task: row.task.id,
      workspace: row.workspace,
    }))
    await reloadAfterDraftTicketChange()
  }

  /**
   * 取消 one draft ticket through the `cancel-ticket` Workspace command — the
   * same `TaskOperations.cancel` path as `superagent_task cancel`, including
   * its mandatory reason and prerequisite-dropped cascade.
   */
  const cancelDraftTicket = async (row: TicketBoardRow, reason: string): Promise<void> => {
    if (sessionId === undefined || sessionId === '') {
      throw new Error('Open a Session to cancel a draft ticket.')
    }
    await run(sessionId, cancelTicketRequest({
      feature: row.feature,
      task: row.task.id,
      reason,
      workspace: row.workspace,
    }))
    await reloadAfterDraftTicketChange()
  }

  const loadRepositories = useCallback(async (): Promise<void> => {
    if (sessionId === undefined || sessionId === '') {
      setRepositories([])
      setRepositoriesLoaded(true)
      return
    }
    if (readRepositories === undefined) {
      setRepositories([])
      setRepositoryError({ key: 'repository.unavailable' })
      setRepositoriesLoaded(true)
      return
    }
    try {
      const value = await readRepositories(sessionId)
      setRepositories(isWorkspaceRepositoriesRead(value) ? value.repositories : [])
      setRepositoryError(undefined)
    } catch (caught) {
      setRepositories([])
      setRepositoryError(errorOf(caught))
    } finally {
      setRepositoriesLoaded(true)
    }
  }, [readRepositories, sessionId])

  const repositoryAdded = useCallback(async (): Promise<void> => {
    await refresh(true)
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function'
      && typeof window.Event === 'function') {
      window.dispatchEvent(new window.Event(WORKSPACE_REPOSITORIES_CHANGED_EVENT))
    }
    await loadRepositories()
  }, [loadRepositories, refresh])

  const toggleRepositories = (): void => {
    if (repositoryPanelOpen) {
      setRepositoryPanelOpen(false)
      return
    }
    setRepositoryPanelOpen(true)
    void loadRepositories()
  }

  const removeRepository = async (repo: string): Promise<void> => {
    if (sessionId === undefined || sessionId === '') return
    setBusy(`repository:${repo}`)
    setRepositoryError(undefined)
    try {
      await run(sessionId, { action: 'remove-repository', repo })
      setConfirmRemoveRepository(undefined)
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function'
        && typeof window.Event === 'function') {
        window.dispatchEvent(new window.Event(WORKSPACE_REPOSITORIES_CHANGED_EVENT))
      }
      await loadRepositories()
      await refresh(true)
    } catch (caught) {
      setRepositoryError(errorOf(caught))
    } finally {
      setBusy(undefined)
    }
  }

  /** Clear everything derived from the previously detected path. */
  const clearEntry = useCallback(() => {
    setEntry(undefined)
    setMigrateTarget('')
    setMigration(undefined)
    setMigrationApplied(undefined)
    setMigrationError(undefined)
    setBindingChoice(undefined)
  }, [])

  const perform = async (key: string, request: WorkspaceRequest): Promise<unknown | undefined> => {
    setBusy(key)
    setError(undefined)
    try {
      const value = await run(sessionId, request)
      setInitTarget(undefined)
      await refresh(true)
      return value
    } catch (caught) {
      setError(errorOf(caught))
      return undefined
    } finally {
      setBusy(undefined)
    }
  }

  // The preview is bound to the target and title it was read with. Editing
  // either drops the stored token, so the panel can never send a stale token
  // (the Host would refuse it) and the apply button waits for a fresh preview.
  const migrationTargetValue = migrateTarget.trim()
  const migrationTitleValue = title.trim()
  const migrationMatchesInputs = migration !== undefined
    && migration.target === migrationTargetValue
    && migration.title === migrationTitleValue
  const migrationToken = migration !== undefined && migrationMatchesInputs
    ? migration.approvalToken
    : undefined
  const canApplyMigration = migration !== undefined
    && migrationToken !== undefined
    && !migration.preview.targetExists
    && busy === undefined

  /**
   * Ask the Host to detect the typed path's shape (empty / v2 / v1 / other).
   * Detection is read-only: it creates nothing and changes no binding.
   */
  const detectEntry = async (): Promise<void> => {
    const target = path.trim()
    if (target === '') {
      setError({ key: 'error.workspacePathRequired' })
      return
    }
    setBusy('detect')
    setError(undefined)
    clearEntry()
    try {
      const read = readWorkspaceDetectResult(await run(sessionId, { action: 'detect', path: target }))
      setEntry({ detection: read.entry, message: read.message })
      // A v1 old workbench only migrates to a new Workspace: offer the
      // `<old>-v2` default and let the human edit it before previewing.
      if (read.entry.shape === 'v1') setMigrateTarget(defaultMigrationTarget(read.entry.path))
    } catch (caught) {
      setError(errorOf(caught))
    } finally {
      setBusy(undefined)
    }
  }

  /** Create the Workspace the Host detected as empty (Host scaffolds and binds). */
  const createWorkspace = async (): Promise<void> => {
    if (entry === undefined || entry.detection.shape !== 'empty') return
    const displayTitle = title.trim()
    const value = await perform('create', {
      action: 'create',
      path: entry.detection.path,
      ...(displayTitle === '' ? {} : { title: displayTitle }),
    })
    if (value === undefined) return
    setPath('')
    setTitle('')
    clearEntry()
  }

  /**
   * Reuse the detected v2 Workspace through the Host's `import` action.
   *
   * When the Host answers `choice-required` (a live Domain Lead exists), the
   * panel shows the reuse / new choice and sends the human's answer back; the
   * Host performs the binding and never the panel.
   * @param choice - the human's answer to a `choice-required` resolution.
   */
  const reuseWorkspace = async (choice?: DomainLeadChoice): Promise<void> => {
    if (entry === undefined || entry.detection.shape !== 'v2') return
    const displayTitle = title.trim()
    const value = await perform(choice === undefined ? 'reuse' : `binding:${choice}`, {
      action: 'import',
      path: entry.detection.path,
      ...(displayTitle === '' ? {} : { title: displayTitle }),
      ...(choice === undefined ? {} : { binding: choice }),
    })
    if (value === undefined) return
    const binding = readDomainLeadBinding(value)
    if (choice === undefined && binding?.status === 'choice-required') {
      setBindingChoice({ planningSessionId: binding.planningSessionId })
      return
    }
    // Reusing the live Domain Lead follows the spec's "jump to that Session".
    if (choice === 'reuse' && binding?.planningSessionId !== undefined && openSession !== undefined) {
      openSession(binding.planningSessionId)
    }
    setPath('')
    setTitle('')
    clearEntry()
  }

  /**
   * Preview a migration from the detected v1 old workbench. The preview is
   * read-only; the Host applies the confirmed rows afterwards through the
   * separate apply control, and the panel changes no binding.
   */
  const previewMigration = async (): Promise<void> => {
    if (entry === undefined || entry.detection.shape !== 'v1') return
    const target = migrateTarget.trim()
    if (target === '') {
      setError({ key: 'error.migrationTargetRequired' })
      return
    }
    const displayTitle = title.trim()
    setBusy('migrate')
    setError(undefined)
    setMigration(undefined)
    setMigrationApplied(undefined)
    setMigrationError(undefined)
    try {
      const read = readWorkspaceMigrationPreview(await run(sessionId, {
        action: 'migrate',
        path: entry.detection.path,
        target,
        ...(displayTitle === '' ? {} : { title: displayTitle }),
      }))
      setMigration({
        target,
        title: displayTitle,
        preview: read.preview,
        message: read.message,
        ...(read.preview.approvalToken === undefined ? {} : { approvalToken: read.preview.approvalToken }),
      })
    } catch (caught) {
      setError(errorOf(caught))
    } finally {
      setBusy(undefined)
    }
  }

  /**
   * Apply the previewed migration through the same `migrate` action with
   * `confirmed: true` and the preview's approvalToken. The Host re-recognizes
   * the rows, creates the new Workspace, lands them all-or-nothing, and
   * resolves its Domain Lead; the panel never writes a binding itself.
   */
  const applyMigration = async (): Promise<void> => {
    if (entry === undefined || entry.detection.shape !== 'v1') return
    // One apply at a time: the control is disabled while it runs, and this
    // guard also stops a queued second click from sending another request.
    if (busy !== undefined) return
    if (migration === undefined || migrationToken === undefined) return
    setBusy('migrate-apply')
    setError(undefined)
    setMigrationApplied(undefined)
    setMigrationError(undefined)
    try {
      const read = readWorkspaceMigrationApply(await run(sessionId, {
        action: 'migrate',
        path: entry.detection.path,
        target: migration.target,
        ...(migration.title === '' ? {} : { title: migration.title }),
        confirmed: true,
        approvalToken: migrationToken,
      }))
      setMigrationApplied({
        workspace: read.workspace,
        ...(read.binding === undefined ? {} : { binding: read.binding }),
        message: read.message,
      })
      // The rows are applied now: drop the preview so it can never be shown
      // as pending (or be applied a second time) after the success.
      setMigration(undefined)
      // The new Workspace belongs in the overview (and its Domain Lead in the
      // Workspace list) without waiting for another read.
      await refresh(true)
    } catch (caught) {
      // Nothing was applied. Keep the rows as the preview they still are,
      // drop the token (a retry needs a fresh preview), and show the Host's
      // readable reason verbatim.
      setMigration(current => current === undefined
        ? current
        : { ...current, approvalToken: undefined })
      setMigrationError(
        caught instanceof WorkspaceClientError && caught.code === 'unexpectedMigrateApply'
          ? t('error.unexpectedMigrateApply')
          : caught instanceof Error ? caught.message : String(caught),
      )
    } finally {
      setBusy(undefined)
    }
  }

  /**
   * Archive or restore one feature through the shared `superagent-workspace`
   * command. On success both the role-scoped authority read (the requirement
   * rows and the `已归档 (N)` list) and the overview are refreshed, so the
   * lists agree with what the Host now records. A failure keeps the lists and
   * shows the readable Host reason.
   */
  const changeFeatureArchive = async (
    action: 'archive' | 'restore',
    feature: string,
  ): Promise<void> => {
    if (sessionId === undefined || sessionId === '' || activeRole !== 'domain-lead') return
    setArchiveBusy(feature)
    setArchiveError(undefined)
    try {
      await run(sessionId, {
        action: action === 'archive' ? 'archive-feature' : 'unarchive-feature',
        feature,
      })
      await loadAuthority(activeRole)
      await refresh(true)
    } catch (caught) {
      setArchiveError({
        feature,
        action,
        message: caught instanceof Error ? caught.message : String(caught),
      })
    } finally {
      setArchiveBusy(undefined)
    }
  }

  const openNeedYouAnswer = (key: string): void => {
    setNeedYouAnswer(current => ({
      ...current,
      [key]: { open: true, draft: '', submitting: false },
    }))
  }

  const changeNeedYouAnswer = (key: string, value: string): void => {
    setNeedYouAnswer(current => {
      const state = current[key]
      if (state === undefined) return current
      return { ...current, [key]: { ...state, draft: value, error: undefined } }
    })
  }

  const cancelNeedYouAnswer = (key: string): void => {
    setNeedYouAnswer(current => {
      const state = current[key]
      if (state === undefined || state.submitting) return current
      const next = { ...current }
      delete next[key]
      return next
    })
  }

  /**
   * Submit one inline 回答 through the Host's `answer-task` Workspace command
   * action, which calls the same `TaskOperations.answer` path as the
   * `superagent_task` answer action. A blank answer is rejected in the row
   * before any request; the synchronous in-flight Set refuses a repeat click
   * of one answer even before React renders the disabled submit button. On
   * success the row is dropped and the need-you read reconciles the list; a
   * Host failure keeps the form open and shows the Host message in the row.
   */
  const submitNeedYouAnswer = async (
    key: string,
    task: NeedYouTaskRow,
    workspace: string,
    draft: string,
  ): Promise<void> => {
    if (sessionId === undefined || sessionId === '') return
    if (needYouAnswerInFlight.current.has(key)) return
    if (draft.trim() === '') {
      setNeedYouAnswer(current => current[key] === undefined
        ? current
        : { ...current, [key]: { ...current[key], error: t('needYou.answer.empty') } })
      return
    }
    needYouAnswerInFlight.current.add(key)
    setNeedYouAnswer(current => current[key] === undefined
      ? current
      : { ...current, [key]: { ...current[key], submitting: true, error: undefined } })
    try {
      await run(sessionId, answerNeedYouTaskRequest({ task, answer: draft, workspace }))
      // The answer was recorded and the ticket is pending again, so its
      // needs-decision row no longer belongs in this list. The Host's fresh
      // need-you read below reconciles everything else.
      setNeedYou(current => current === undefined
        ? current
        : {
          ...current,
          tasks: current.tasks.filter(row => needYouAnswerKey(row, current.workspace) !== key),
        })
      setNeedYouAnswer(current => {
        if (current[key] === undefined) return current
        const next = { ...current }
        delete next[key]
        return next
      })
      await refresh(true)
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught)
      setNeedYouAnswer(current => current[key] === undefined
        ? current
        : { ...current, [key]: { ...current[key], submitting: false, error: message } })
    } finally {
      needYouAnswerInFlight.current.delete(key)
      setNeedYouAnswer(current => current[key] === undefined || !current[key].submitting
        ? current
        : { ...current, [key]: { ...current[key], submitting: false } })
    }
  }

  const stopWorkspaceForController = stopWorkspace !== ''
    ? stopWorkspace
    : activeRole === 'controller' && workspaces.length === 1
      ? workspaces[0]!.root
      : ''

  const stopActiveRun = async (): Promise<void> => {
    if (sessionId === undefined || sessionId === '' || stopRun === undefined) return
    if (activeRole === 'controller' && stopWorkspaceForController === '') return
    setStopBusy(true)
    setStopNotice(undefined)
    setError(undefined)
    try {
      const feature = stopFeature.trim()
      const value = await stopRun(sessionId, {
        action: 'stop',
        mode: stopMode,
        ...(activeRole === 'controller'
          ? {
            workspace: stopWorkspaceForController,
            ...(feature === '' ? {} : { feature }),
          }
          : {}),
      })
      const message = value !== null && typeof value === 'object'
        && typeof (value as { message?: unknown }).message === 'string'
        ? (value as { message: string }).message
        : t('run.stopRequested')
      setStopNotice(message)
    } catch (caught) {
      setError(errorOf(caught))
    } finally {
      setStopBusy(false)
    }
  }

  /**
   * Open the one persistent Portfolio Controller Session. `run` reads the
   * recorded Session through the read-only route when one exists, so this
   * navigation leaves no command record in the Session timeline; only the
   * missing-controller branch falls back to the `controller-session` command
   * ensure (write), then the same readControllerSession validation opens it.
   */
  const openController = async (): Promise<void> => {
    if (sessionId === undefined || sessionId === '' || openSession === undefined) return
    setControllerBusy(true)
    setError(undefined)
    try {
      const value = await run(sessionId, { action: 'controller-session' })
      const controller = readControllerSession(value)
      openSession(controller.sessionId)
    } catch (caught) {
      setError(errorOf(caught))
    } finally {
      setControllerBusy(false)
    }
  }

  const toggleAuthorityPair = (key: string): void => {
    setAuthorityPairs(current => (
      current.includes(key) ? current.filter(entry => entry !== key) : [...current, key]
    ))
  }

  const authorityScope = (): PortfolioAuthorityScope => (
    authorityMode === 'all'
      ? { kind: 'all' }
      : { kind: 'selected', items: authorityPairs.map(authorityPairFromKey) }
  )

  const grantAuthority = async (): Promise<void> => {
    if (authorityRun === undefined || sessionId === undefined || sessionId === '' || activeRole === undefined) return
    if (authorityMode === 'selected' && authorityPairs.length === 0) {
      setAuthorityError({ key: 'authority.error.chooseScope' })
      return
    }
    setAuthorityBusy('grant')
    setAuthorityNotice(undefined)
    setAuthorityError(undefined)
    setAuthorityDispatch(undefined)
    try {
      const value = await authorityRun(sessionId, { action: 'grant', scope: authorityScope() })
      const granted = readPortfolioAuthorityGrant(value)
      setAuthorityNotice(t('authority.granted'))
      // Reuse the authority read that already follows a grant: it is the same
      // feature-state projection the options list uses, so the readout adds no
      // query and changes neither the authority record nor any file.
      const refreshed = await loadAuthority(activeRole)
      if (refreshed?.role === 'controller') {
        setAuthorityDispatch(workspacePanelAuthorityDispatchRows(
          refreshed.status.authority?.scope ?? granted.authority.scope,
          refreshed.options.workspaces,
        ))
      }
    } catch (caught) {
      setAuthorityError(errorOf(caught))
    } finally {
      setAuthorityBusy(undefined)
    }
  }

  const revokeAuthority = async (): Promise<void> => {
    if (authorityRun === undefined || sessionId === undefined || sessionId === '' || activeRole === undefined) return
    setAuthorityBusy('revoke')
    setAuthorityNotice(undefined)
    setAuthorityError(undefined)
    setAuthorityDispatch(undefined)
    try {
      const value = await authorityRun(sessionId, { action: 'revoke' })
      readPortfolioAuthorityRevoke(value)
      setAuthorityNotice(t('authority.revokedNotice'))
      await loadAuthority(activeRole)
    } catch (caught) {
      setAuthorityError(errorOf(caught))
    } finally {
      setAuthorityBusy(undefined)
    }
  }

  /**
   * The authorization-class controls of one human need-you row.
   *
   * `grant` unions this (workspace, feature) pair into the recorded run
   * authority's scope (the Host merges it inside the record write lock, so
   * the other selected pairs stay, `all` stays `all`, and an already-covered
   * pair is a no-op). `revoke` removes only this pair from a selected scope;
   * when it was the last pair the Host revokes the whole record, and a pair
   * that is not in the scope is a no-op without an error. Both go through the
   * same human-only /superagent-authority command the authority panel uses,
   * never through a new grant path. A failure stays inline on the row; while
   * submitting, both buttons are disabled.
   */
  const authorizeNeedYouRow = async (
    task: NeedYouTaskRow,
    action: 'grant' | 'revoke',
  ): Promise<void> => {
    if (authorityRun === undefined || sessionId === undefined || sessionId === '') return
    const root = task.workspace ?? needYou?.workspace ?? ''
    const key = `${root}\u0000${task.id}`
    if (needYouActionBusy?.key === key) return
    if (action === 'grant' && root === '') {
      setNeedYouActionError({ key, error: { key: 'error.needYouAuthorizationNoWorkspace' } })
      return
    }
    setNeedYouActionBusy({ key, action })
    setNeedYouActionError(undefined)
    setNeedYouActionNotice(undefined)
    try {
      const rowScope: PortfolioAuthorityScope = {
        kind: 'selected',
        items: [{ workspace: root, feature: task.feature }],
      }
      if (action === 'grant') {
        // Add this pair to the recorded scope. The Host unions it inside the
        // authority record write lock: other selected pairs stay, `all` stays
        // `all`, and an already-covered pair changes nothing.
        const request: PortfolioAuthorityRequest & { mode: 'union' } = {
          action: 'grant',
          scope: rowScope,
          mode: 'union',
        }
        const value = await authorityRun(sessionId, request)
        readPortfolioAuthorityGrant(value)
        setNeedYouActionNotice({ key, text: t('needYou.authorization.granted', { feature: task.feature }) })
      } else {
        // Remove only this feature's pair. The Host removes it from the
        // selected scope, revokes the record when it was the last pair, and
        // treats a pair that is not in the scope as a no-op without error.
        const request: PortfolioAuthorityRequest & { scope: PortfolioAuthorityScope } = {
          action: 'revoke',
          scope: rowScope,
        }
        const outcome = readNeedYouAuthorityRevokeOutcome(await authorityRun(sessionId, request))
        const text = outcome === 'removed'
          ? t('needYou.authorization.removed', { feature: task.feature })
          : outcome === 'revoked'
            ? t('needYou.authorization.revoked', { feature: task.feature })
            : t('needYou.authorization.unchanged', { feature: task.feature })
        setNeedYouActionNotice({ key, text })
      }
      await reloadNeedYou()
      // The controller's authority block and the Domain Lead's read-only
      // summary read the same record; reload it so the union / removal is
      // visible immediately instead of leaving the pre-click scope on screen.
      if (activeRole !== undefined) await loadAuthority(activeRole)
    } catch (caught) {
      setNeedYouActionError({ key, error: errorOf(caught) })
    } finally {
      setNeedYouActionBusy(undefined)
    }
  }

  const enter = (workspace: WorkspaceSummary, takeover: boolean): void => {
    void perform(`enter:${workspace.root}`, {
      action: 'enter',
      path: workspace.root,
      ...(takeover ? { takeover: true } : {}),
    })
  }

  const openInit = async (root: string): Promise<void> => {
    if (sessionId === undefined || sessionId === '') return
    setInitTarget(root)
    setError(undefined)
    try {
      const statusValue = await run(sessionId, { action: 'init-status', path: root })
      const status = readInitStatus(statusValue)
      setInitState(status)
      if (status.found && status.init?.promptShown !== true) {
        try {
          const claimValue = await run(sessionId, { action: 'init-claim', path: root })
          const claim = readInitClaim(claimValue)
          if (claim.init !== undefined) {
            const workspaceInfo = claim.workspace ?? status.workspace
            setInitState({
              found: claim.found,
              ...(workspaceInfo === undefined ? {} : { workspace: workspaceInfo }),
              init: claim.init,
            })
          }
        } finally {
          overview.invalidate(sessionId)
        }
      }
      openForm()
    } catch (caught) {
      setError(errorOf(caught))
    }
  }

  const submitInit = async (): Promise<void> => {
    const root = initState?.workspace?.root
    if (sessionId === undefined || sessionId === '' || root === undefined) {
      setError({ key: 'error.chooseWorkspace' })
      return
    }
    if (selectedRange === undefined) {
      setError({ key: 'error.chooseRange' })
      return
    }
    setBusy('init-select')
    setError(undefined)
    const source = selectedRange === 2 ? requirementSource.trim() : ''
    try {
      const result = await run(sessionId, {
        action: 'init-select',
        path: root,
        range: selectedRange,
        ...(selectedRange === 2 && source !== '' ? { requirementSource: source } : {}),
      })
      readInitSelect(result)
      dismissForm()
      await refresh(true)
    } catch (caught) {
      setError(errorOf(caught))
    } finally {
      setBusy(undefined)
    }
  }

  const init = initState?.found === true ? initState.init : undefined
  const initWorkspace = initState?.found === true ? initState.workspace : undefined
  const initialized = init?.range !== undefined
  const rangeLabel = (range: InitRange): string => t(`range.${range}.label`)
  const rangeDescription = (range: InitRange): string => t(`range.${range}.description`)
  const rangeOptionLabel = (range: InitRange): string => t('range.option', { range, label: rangeLabel(range) })
  const sourceLabel = (source: string | undefined): string => (
    source === undefined || source === '' || source === REQUIREMENT_SOURCE_PENDING
      ? t('common.pending')
      : source
  )

  // The role-scoped Workspace cards: the controller sees every Workspace, a
  // Domain Lead only its own, and the orchestrator / Worker / other views see
  // none (the Host already scopes its overview the same way; the Client
  // filters again so an older Host response can never leak another Workspace).
  const visibleWorkspaces = activeRole === 'controller' || activeRole === 'legacy'
    ? workspaces
    : activeRole === 'domain-lead'
      ? workspaces.filter(workspace => workspace.planningSessionId === sessionId)
      : []
  const boundWorkspace = activeRole === 'domain-lead' || activeRole === 'legacy'
    ? visibleWorkspaces.find(workspace => workspace.planningSessionId === sessionId)
    : undefined
  // A detected v2 Workspace that the controller already knows with a Domain
  // Lead shows the reuse / new choice immediately; otherwise the Host's
  // `choice-required` answer after reuse turns the same choice on. The Client
  // never decides or writes a binding.
  const detectedLeadSessionId = entry === undefined || entry.detection.shape !== 'v2'
    ? undefined
    : workspaces.find(workspace => workspace.root === entry.detection.path
      && workspace.planningSessionId !== undefined)?.planningSessionId
  const pendingBinding = bindingChoice !== undefined
    ? bindingChoice
    : detectedLeadSessionId === undefined
      ? undefined
      : { planningSessionId: detectedLeadSessionId }
  const activeView = roleView !== undefined && roleView.sessionId === sessionId ? roleView.view : undefined
  // The role-graded "Needs you" grouping: the controller groups its
  // cross-Workspace rows by Workspace, a Domain Lead (and the legacy panel) by
  // feature. The Client groups only rows the Host already read: it adds no
  // read, no write path and never creates a Domain Lead.
  const needYouViewMode: 'workspace' | 'feature' = activeRole === 'controller'
    ? 'workspace'
    : 'feature'
  // Split the rows by the Host-derived owner: human decisions stay in the
  // "Needs you" section, the Domain Lead's own work goes to the read-only
  // "Waiting on the Domain Lead" section. An older Host omits `owner`, which
  // reads as `human` (byte-for-byte the prior placement).
  const needYouOwnerSections = needYou === undefined || needYou.tasks.length === 0
    ? []
    : (['human', 'domain-lead'] as const).map(owner => ({
      owner,
      titleKey: owner === 'human' ? 'needYou.owner.human.title' : 'needYou.owner.domainLead.title',
      descriptionKey: owner === 'human'
        ? 'needYou.owner.human.description'
        : 'needYou.owner.domainLead.description',
      groups: groupNeedYouTasks(
        needYou.tasks.filter(task => needYouRowOwner(task) === owner),
        needYouViewMode,
        workspaces,
        needYou.workspace,
      ),
    }))
  // The controller's per-Workspace "open the Domain Lead" controls live in one
  // navigation strip above the two owner sections: a domain-lead section must
  // not render a button at all, and a Workspace with both kinds of rows gets
  // one jump instead of one per section.
  const needYouWorkspaceNav = needYou === undefined || needYou.tasks.length === 0
    || needYouViewMode !== 'workspace'
    ? []
    : groupNeedYouTasks(needYou.tasks, 'workspace', workspaces, needYou.workspace)
  // The ticket-stage board reads only the projection the authority read
  // already returned: every Workspace for the controller, its own Workspace
  // for a Domain Lead. It never re-reads or re-derives a ticket.
  const ticketRows = ticketBoardRows(
    activeRole === 'controller'
      ? authorityOptions
      : requirementOption === undefined
        ? []
        : [requirementOption],
  )
  const roleTitle = activeRole === 'controller'
    ? t('panel.title.controller')
    : activeRole === 'domain-lead'
      ? t('panel.title.domainLead', {
        workspace: boundWorkspace === undefined
          ? ''
          : portfolioShortIdWorkspaceTitle(boundWorkspace.root, workspaces) ?? boundWorkspace.root,
      })
      : activeRole === 'orchestrator'
        ? t('panel.title.orchestrator', {
          feature: activeView?.kind === 'orchestrator' ? activeView.feature : '',
        })
        : activeRole === 'worker'
          ? t('panel.title.worker', {
            ticket: activeView?.kind === 'worker' ? activeView.ticket.id : '',
          })
          : t('panel.title')
  // The Domain Lead's own role-scoped read carries the read-only archive list
  // and the feature-state projection the independent archive section needs.
  // It is a different state from the controller's global scope options and is
  // never consulted there. It adds no extra Host read or command record.
  const boundAuthorityOption = boundWorkspace === undefined || activeRole !== 'domain-lead'
    ? undefined
    : requirementOption !== undefined && requirementOption.root === boundWorkspace.root
      ? requirementOption
      : undefined
  // The read-only archive list of this role-scoped Workspace option. An older
  // Host omits it entirely: the panel then renders no archive control at all.
  const archivedRows = boundAuthorityOption?.archived
  const archiveSupported = archivedRows !== undefined
  // Every active feature whose projected stage is exactly `done` gets an
  // Archive button in the independent requirement-archive section. The Client
  // reads the Host projection verbatim and never counts tickets again.
  const archivableRows: Array<{ feature: string; state: PortfolioAuthorityFeatureOption }> = []
  if (archiveSupported) {
    for (const [index, feature] of (boundAuthorityOption?.features ?? []).entries()) {
      const state = boundAuthorityOption === undefined
        ? undefined
        : authorityFeatureStateAt(boundAuthorityOption, feature, index)
      if (state !== undefined && state.stage === 'done') archivableRows.push({ feature, state })
    }
  }
  // Every other active feature of this Workspace fills the expanded "cannot
  // archive yet" group: not projected `done`, and never carrying the archived
  // flag. The projection is read verbatim (no ticket counting); a feature
  // without a projected state (an older Host) is left out rather than guessed
  // into this group.
  const pendingArchiveRows: Array<{ feature: string; state: PortfolioAuthorityFeatureOption }> = []
  if (archiveSupported) {
    for (const [index, feature] of (boundAuthorityOption?.features ?? []).entries()) {
      const state = boundAuthorityOption === undefined
        ? undefined
        : authorityFeatureStateAt(boundAuthorityOption, feature, index)
      if (state !== undefined && schedulabilityRowVisible(state)) pendingArchiveRows.push({ feature, state })
    }
  }
  const archiveLoading = !authorityLoaded
  const archiveReadError = authorityLoaded && boundAuthorityOption === undefined && authorityError !== undefined
    ? authorityError
    : undefined
  const authorityRecord = authorityStatus?.authority
  // The authorized scope reads as one (workspace, feature) pair per line. A
  // selected scope is a real list (never a ` · `-joined sentence); `all` and
  // an empty selection stay one short fallback line.
  const authorityScopeList = (scope: PortfolioAuthorityScope): ReactNode => {
    // The archived list is the Host's independent read-only projection, so a
    // pair that is still named by an old record (or a half-done archive) is
    // hidden here even when the archive write path did not remove it. Only
    // archived features are filtered; an unknown pair stays visible.
    const archivedPairs = new Set<string>()
    for (const workspace of authorityOptions) {
      for (const state of workspace.archived ?? []) {
        archivedPairs.add(`${workspace.root}\u0000${state.feature}`)
      }
    }
    const items = scope.kind === 'selected'
      ? scope.items.filter(item => !archivedPairs.has(`${item.workspace}\u0000${item.feature}`))
      : []
    if (scope.kind !== 'selected' || items.length === 0) {
      return (
        <div data-authority-scope-fallback>
          {scope.kind === 'all' ? t('authority.scopeAll') : t('authority.scopeEmpty')}
        </div>
      )
    }
    return (
      <ul data-authority-scope-list style={{ margin: '4px 0 0', paddingLeft: 18 }}>
        {items.map((item, index) => (
          <li
            key={`${item.workspace}\u0000${item.feature}\u0000${index}`}
            data-authority-scope-item
          >
            {t('authority.scopePair', { shortId: portfolioShortId(item, authorityOptions) })}
          </li>
        ))}
      </ul>
    )
  }

  const authorityFeatureRow = (
    workspace: PortfolioAuthorityWorkspaceOption,
    feature: string,
    state: PortfolioAuthorityFeatureOption | undefined,
    kind: AuthorityFeatureRowKind,
  ): ReactNode => {
    const key = authorityPairKey({ workspace: workspace.root, feature })
    const inScope = authorityPairs.includes(key)
    const rowStyle = { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', fontSize: 12 } as const
    // Completed, in-progress and empty rows are not controls: they have no
    // checkbox and no checked state. A completed row's fixed mark says
    // "completed"; the in-progress and empty groups show only the projected
    // badges. A separate non-interactive badge tells that an existing
    // selected-scope entry is being kept for any non-selectable kind.
    const content = (
      <>
        {kind === 'completed'
          ? (
            <span data-authority-feature-completed-mark style={featureStateBadge}>
              {t('authority.completedMark')}
            </span>
          )
          : kind === 'selectable'
            ? (
              <input
                type="checkbox"
                data-authority-workspace={workspace.root}
                data-authority-feature={feature}
                checked={inScope}
                aria-label={t('authority.pairAria', {
                  workspace: workspace.title,
                  feature,
                })}
                onChange={() => toggleAuthorityPair(key)}
              />
            )
            : null}
        <span>{feature}</span>
        {state === undefined ? null : authorityFeatureStateBadges(state, t)}
        {kind !== 'selectable' && inScope
          ? (
            <span data-authority-feature-in-scope style={featureStateBadge}>
              {t('authority.inScope')}
            </span>
          )
          : null}
      </>
    )
    return kind === 'selectable'
      ? (
        <label key={key} data-authority-feature-row={feature} style={rowStyle}>
          {content}
        </label>
      )
      : (
        <div
          key={key}
          data-authority-feature-row={feature}
          data-authority-feature-completed-row={kind === 'completed' ? 'true' : undefined}
          data-authority-feature-empty-row={kind === 'empty' ? 'true' : undefined}
          data-authority-feature-in-progress-row={kind === 'in-progress' ? 'true' : undefined}
          style={rowStyle}
        >
          {content}
        </div>
      )
  }

  if (activeRole === 'orchestrator' || activeRole === 'worker') {
    return (
      <div style={panelRootStyle}>
        <div data-panel-title data-panel-role={activeRole} style={{ fontSize: 15, fontWeight: 600, marginBottom: 6 }}>
          {roleTitle}
        </div>
        <RoleViewSection view={activeView} t={t} />
      </div>
    )
  }

  if (activeRole === 'other') {
    return (
      <div style={panelRootStyle}>
        <div data-panel-title data-panel-role="other" style={{ fontSize: 15, fontWeight: 600, marginBottom: 6 }}>
          {roleTitle}
        </div>
        <section
          data-other-view
          style={{ padding: 10, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
        >
          <div data-other-hint style={{ color: labelSecondary, fontSize: 12, marginBottom: 6 }}>
            {t('panel.otherHint')}
          </div>
          {openSession === undefined
            ? <span data-controller-navigation-unavailable>{t('controller.navigationUnavailable')}</span>
            : (
              <button
                type="button"
                aria-label={t('controller.aria.open')}
                disabled={controllerBusy || sessionId === undefined || sessionId === ''}
                onClick={() => { void openController() }}
                style={secondaryButton}
              >
                {controllerBusy ? t('controller.opening') : t('controller.open')}
              </button>
            )}
        </section>
      </div>
    )
  }

  if (activeRole === undefined) {
    return (
      <div style={panelRootStyle}>
        <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 6 }}>{t('panel.title')}</div>
        {error === undefined
          ? (
            <div style={{ color: labelSecondary }}>
              {sessionId === undefined || sessionId === '' ? t('session.openToManage') : t('workspace.loading')}
            </div>
          )
          : (
            <div role="alert" style={{ color: danger, marginBottom: 10, overflowWrap: 'anywhere' }}>
              {'key' in error ? t(error.key, error.params) : error.text}
            </div>
          )}
      </div>
    )
  }

  return (
    <div style={panelRootStyle}>
      <div data-panel-title data-panel-role={activeRole} style={{ fontSize: 15, fontWeight: 600, marginBottom: 6 }}>
        {roleTitle}
      </div>
      {activeRole === 'domain-lead' || activeRole === 'legacy'
        ? (
          <div style={{ color: labelSecondary, marginBottom: 12 }}>
            {t('panel.subtitle')}
          </div>
        )
        : null}

      {activeRole === 'controller' && sessionId !== undefined && sessionId !== ''
        ? (
          <>
            <ControllerFeishuBindingSection
              key={`feishu-binding-${sessionId}`}
              sessionId={sessionId}
              run={run}
              t={t}
            />
            <QuietHoursSection sessionId={sessionId} run={run} t={t} />
          </>
        )
        : null}

      {activeRole === 'domain-lead' || activeRole === 'legacy'
        ? (
      <section
        data-controller-entry
        style={{ marginBottom: 14, padding: 10, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
      >
        <div style={{ fontWeight: 600, marginBottom: 4 }}>{t('controller.title')}</div>
        <div style={{ color: labelSecondary, fontSize: 12, marginBottom: 6 }}>{t('controller.hint')}</div>
        {openSession === undefined
          ? <span data-controller-navigation-unavailable>{t('controller.navigationUnavailable')}</span>
          : (
            <button
              type="button"
              aria-label={t('controller.aria.open')}
              disabled={controllerBusy || sessionId === undefined || sessionId === ''}
              onClick={() => { void openController() }}
              style={secondaryButton}
            >
              {controllerBusy ? t('controller.opening') : t('controller.open')}
            </button>
          )}
      </section>
        )
        : null}

      {activeRole !== 'controller' || authorityRun === undefined || sessionId === undefined || sessionId === ''
        ? null
        : (
          <section
            data-authority
            style={{ marginBottom: 14, padding: 10, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
          >
            <div style={{ fontWeight: 600, marginBottom: 4 }}>{t('authority.title')}</div>
            <div style={{ color: labelSecondary, fontSize: 12, marginBottom: 6 }}>{t('authority.hint')}</div>
            {!authorityLoaded
              ? <div style={{ color: labelSecondary, fontSize: 12 }}>{t('authority.loading')}</div>
              : (
                <>
                  {authorityStatus === undefined && authorityError !== undefined
                    ? null
                    : (
                      <div
                        data-authority-status
                        data-authority-state={authorityRecord?.status ?? 'none'}
                        style={{ fontSize: 12, marginBottom: 8, overflowWrap: 'anywhere' }}
                      >
                        {authorityRecord === undefined
                          ? t('authority.none')
                          : (
                            <>
                              <div>
                                {authorityRecord.status === 'active'
                                  ? t('authority.summary.active', {
                                    by: authorityRecord.grantedBy,
                                    at: authorityRecord.grantedAt,
                                  })
                                  : t('authority.summary.revoked', {
                                    at: authorityRecord.revokedAt === undefined
                                      ? ''
                                      : t('authority.revokedAt', { at: authorityRecord.revokedAt }),
                                    by: authorityRecord.grantedBy,
                                  })}
                              </div>
                              {authorityScopeList(authorityRecord.scope)}
                            </>
                          )}
                      </div>
                    )}

                  <fieldset style={{ border: 'none', padding: 0, margin: '0 0 8px' }}>
                    <legend style={{ fontSize: 12, color: labelSecondary, marginBottom: 4 }}>
                      {t('authority.scopeLegend')}
                    </legend>
                    <label style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 4 }}>
                      <input
                        type="radio"
                        name="superagent-authority-scope"
                        value="all"
                        checked={authorityMode === 'all'}
                        aria-label={t('authority.modeAll')}
                        onChange={() => setAuthorityMode('all')}
                      />
                      <span>{t('authority.modeAll')}</span>
                    </label>
                    <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      <input
                        type="radio"
                        name="superagent-authority-scope"
                        value="selected"
                        checked={authorityMode === 'selected'}
                        aria-label={t('authority.modeSelected')}
                        onChange={() => setAuthorityMode('selected')}
                      />
                      <span>{t('authority.modeSelected')}</span>
                    </label>
                  </fieldset>

                  {authorityMode === 'selected'
                    ? (
                      <div data-authority-options style={{ marginBottom: 8 }}>
                        <div style={{ fontSize: 12, color: labelSecondary, marginBottom: 4 }}>
                          {t('authority.optionsTitle')}
                        </div>
                        {authorityOptions.length === 0
                          ? (
                            <div style={{ fontSize: 12, color: labelSecondary }}>
                              {t('authority.noOptions')}
                            </div>
                          )
                          : authorityOptions.map(workspace => {
                            const rows = workspace.features.map((feature, index) => {
                              const state = authorityFeatureStateAt(workspace, feature, index)
                              const kind: AuthorityFeatureRowKind = authorityFeatureCompleted(state)
                                ? 'completed'
                                : authorityFeatureEmpty(state)
                                  ? 'empty'
                                  : authorityFeatureInProgress(state)
                                    ? 'in-progress'
                                    : 'selectable'
                              return { feature, state, kind }
                            }).filter(row => row.state?.flags.includes('archived') !== true)
                            const selectableRows = rows.filter(row => row.kind === 'selectable')
                            const inProgressRows = rows.filter(row => row.kind === 'in-progress')
                            const emptyRows = rows.filter(row => row.kind === 'empty')
                            const completedRows = rows.filter(row => row.kind === 'completed')
                            return (
                              <fieldset
                                key={workspace.root}
                                data-authority-workspace={workspace.root}
                                style={{ border: 'none', padding: 0, margin: '0 0 6px' }}
                              >
                                <legend style={{ fontSize: 12, color: labelSecondary }}>
                                  {workspace.title}
                                </legend>
                                {workspace.features.length === 0
                                  ? (
                                    <div style={{ fontSize: 11.5, color: labelSecondary }}>
                                      {t('authority.noFeatures')}
                                    </div>
                                  )
                                  : (
                                    <>
                                      {selectableRows.map(row => authorityFeatureRow(workspace, row.feature, row.state, 'selectable'))}
                                      {inProgressRows.length === 0
                                        ? null
                                        : (
                                          <details
                                            data-authority-feature-in-progress
                                            style={{ marginTop: 4 }}
                                          >
                                            <summary
                                              data-authority-feature-in-progress-summary
                                              style={{ fontSize: 12, color: labelSecondary, cursor: 'pointer' }}
                                            >
                                              {t('authority.inProgress', { count: inProgressRows.length })}
                                            </summary>
                                            <div
                                              data-authority-feature-in-progress-note
                                              style={{ fontSize: 11, color: labelSecondary, margin: '2px 0' }}
                                            >
                                              {t('authority.inProgressNote')}
                                            </div>
                                            {inProgressRows.map(row => authorityFeatureRow(workspace, row.feature, row.state, 'in-progress'))}
                                          </details>
                                        )}
                                      {emptyRows.length === 0
                                        ? null
                                        : (
                                          <details
                                            data-authority-feature-empty
                                            style={{ marginTop: 4 }}
                                          >
                                            <summary
                                              data-authority-feature-empty-summary
                                              style={{ fontSize: 12, color: labelSecondary, cursor: 'pointer' }}
                                            >
                                              {t('authority.empty', { count: emptyRows.length })}
                                            </summary>
                                            <div
                                              data-authority-feature-empty-note
                                              style={{ fontSize: 11, color: labelSecondary, margin: '2px 0' }}
                                            >
                                              {t('authority.emptyNote')}
                                            </div>
                                            {emptyRows.map(row => authorityFeatureRow(workspace, row.feature, row.state, 'empty'))}
                                          </details>
                                        )}
                                      {completedRows.length === 0
                                        ? null
                                        : (
                                          <details
                                            data-authority-feature-completed
                                            style={{ marginTop: 4 }}
                                          >
                                            <summary
                                              data-authority-feature-completed-summary
                                              style={{ fontSize: 12, color: labelSecondary, cursor: 'pointer' }}
                                            >
                                              {t('authority.completed', { count: completedRows.length })}
                                            </summary>
                                            <div
                                              data-authority-feature-completed-note
                                              style={{ fontSize: 11, color: labelSecondary, margin: '2px 0' }}
                                            >
                                              {t('authority.completedNote')}
                                            </div>
                                            {completedRows.map(row => authorityFeatureRow(workspace, row.feature, row.state, 'completed'))}
                                          </details>
                                        )}
                                    </>
                                  )}
                              </fieldset>
                            )
                          })}
                      </div>
                    )
                    : null}

                  <div style={{ display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      data-authority-grant
                      disabled={authorityBusy !== undefined}
                      onClick={() => { void grantAuthority() }}
                      style={secondaryButton}
                    >
                      {authorityBusy === 'grant' ? t('authority.granting') : t('authority.grant')}
                    </button>
                    <button
                      type="button"
                      data-authority-revoke
                      disabled={authorityBusy !== undefined || authorityRecord?.status !== 'active'}
                      onClick={() => { void revokeAuthority() }}
                      style={{ ...secondaryButton, color: danger }}
                    >
                      {authorityBusy === 'revoke' ? t('authority.revoking') : t('authority.revoke')}
                    </button>
                  </div>

                  {authorityNotice === undefined
                    ? null
                    : (
                      <div
                        data-authority-notice
                        style={{ color: labelSecondary, fontSize: 12, marginBottom: 6, overflowWrap: 'anywhere' }}
                      >
                        {authorityNotice}
                      </div>
                    )}

                  {authorityDispatch === undefined
                    ? null
                    : (
                      <div
                        data-authority-dispatch
                        style={{ fontSize: 12, marginBottom: 6, overflowWrap: 'anywhere' }}
                      >
                        <div data-authority-dispatch-title style={{ color: labelSecondary, marginBottom: 2 }}>
                          {t('authority.dispatch.title')}
                        </div>
                        {authorityDispatch.length === 0
                          ? (
                            <div data-authority-dispatch-empty style={{ color: labelSecondary }}>
                              {t('authority.dispatch.empty')}
                            </div>
                          )
                          : (
                            <ul data-authority-dispatch-rows style={{ margin: 0, paddingLeft: 18 }}>
                              {authorityDispatch.map(row => (
                                <li
                                  key={`${row.workspace}\u0000${row.feature}`}
                                  data-authority-dispatch-row
                                  data-authority-dispatch-workspace={row.workspace}
                                  data-authority-dispatch-feature={row.feature}
                                  data-authority-dispatch-state={row.state}
                                  data-authority-dispatch-reason={row.reason}
                                >
                                  <span data-authority-dispatch-pair>
                                    {portfolioShortId(row, authorityOptions)}
                                  </span>
                                  {': '}
                                  <span data-authority-dispatch-feedback>
                                    {authorityDispatchRowText(row, t)}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          )}
                      </div>
                    )}

                  {authorityError === undefined
                    ? null
                    : (
                      <div
                        role="alert"
                        data-authority-error
                        style={{ color: danger, fontSize: 12, marginBottom: 6, overflowWrap: 'anywhere' }}
                      >
                        {'key' in authorityError ? t(authorityError.key, authorityError.params) : authorityError.text}
                      </div>
                    )}

                  <div data-authority-pending style={{ fontSize: 11.5, color: labelSecondary }}>
                    {t('authority.pending')}
                  </div>
                </>
              )}
          </section>
        )}

      {boundWorkspace === undefined || activeRole !== 'domain-lead'
        || (authorityLoaded && authoritySummary === undefined)
        ? null
        : (
          <section
            data-authority-summary
            data-authority-summary-workspace={boundWorkspace.root}
            data-authority-summary-state={authoritySummary === undefined
              ? 'loading'
              : authoritySummary.inScope ? 'in-scope' : 'none'}
            style={{ marginBottom: 14, padding: 10, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
          >
            {authoritySummary === undefined
              ? (
                <div data-authority-summary-loading style={{ color: labelSecondary, fontSize: 12 }}>
                  {t('authority.domainLead.loading')}
                </div>
              )
              : (
                <div
                  data-authority-summary-line
                  data-authority-summary-in-scope={authoritySummary.inScope ? 'true' : 'false'}
                  style={{ fontSize: 12, overflowWrap: 'anywhere' }}
                >
                  {authoritySummary.inScope
                    ? (
                      <>
                        <div>
                          {t('authority.domainLead.line', {
                            scope: authoritySummary.scope ?? 'all',
                            by: authoritySummary.grantedBy ?? '',
                            at: authoritySummary.grantedAt ?? '',
                          })}
                        </div>
                        <ul
                          data-authority-domain-lead-scope-list
                          aria-label={t('authority.domainLead.featuresLabel')}
                          style={{ margin: '4px 0 0', paddingLeft: 18 }}
                        >
                          {authoritySummary.features.length === 0
                            ? <li data-authority-domain-lead-scope-item>{t('authority.domainLead.allFeatures')}</li>
                            : authoritySummary.features.map(feature => (
                              <li key={feature} data-authority-domain-lead-scope-item>{feature}</li>
                            ))}
                        </ul>
                      </>
                    )
                    : t('authority.domainLead.none')}
                </div>
              )}
          </section>
        )}

      {boundWorkspace === undefined || activeRole !== 'domain-lead'
        ? null
        : (
          <section
            data-feature-archive-section
            data-feature-archive-workspace={boundWorkspace.root}
            style={{ marginBottom: 14, padding: 10, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
          >
            <div style={{ fontWeight: 600, marginBottom: 4 }}>{t('featureArchive.title')}</div>
            <div style={{ color: labelSecondary, fontSize: 12, marginBottom: 6 }}>{t('featureArchive.hint')}</div>

            {archiveLoading
              ? <div data-feature-archive-loading style={{ color: labelSecondary, fontSize: 12 }}>{t('featureArchive.loading')}</div>
              : (
                <>
                  {archiveReadError === undefined
                    ? null
                    : (
                      <div role="alert" data-feature-archive-load-error style={{ color: danger, fontSize: 12, marginBottom: 6, overflowWrap: 'anywhere' }}>
                        {'key' in archiveReadError
                          ? t(archiveReadError.key, archiveReadError.params)
                          : archiveReadError.text}
                      </div>
                    )}

                  {archiveSupported
                    ? (
                      <>
                        {archivableRows.length === 0
                          ? (
                            <div data-feature-archive-empty style={{ color: labelSecondary, fontSize: 12 }}>
                              {t('featureArchive.empty')}
                            </div>
                          )
                          : (
                            <div data-feature-archive-active style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                              {archivableRows.map(({ feature, state }) => (
                                <div
                                  key={feature}
                                  data-feature-archive-row={feature}
                                  data-feature-archive-stage={state.stage}
                                  style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', fontSize: 12, paddingTop: 4, borderTop: '1px solid var(--dsw-alias-border-l2)' }}
                                >
                                  <span style={{ fontWeight: 500 }}>{feature}</span>
                                  {authorityFeatureStateBadges(state, t)}
                                  <button
                                    type="button"
                                    data-feature-archive-button={feature}
                                    aria-label={t('featureArchive.aria', { feature })}
                                    disabled={archiveBusy !== undefined}
                                    onClick={() => { void changeFeatureArchive('archive', feature) }}
                                    style={secondaryButton}
                                  >
                                    {archiveBusy === feature
                                      ? t('featureArchive.archiving')
                                      : t('featureArchive.action')}
                                  </button>
                                </div>
                              ))}
                            </div>
                          )}

                        {pendingArchiveRows.length === 0
                          ? null
                          : (
                            <div
                              data-feature-archive-pending
                              data-feature-archive-pending-count={pendingArchiveRows.length}
                              style={{ marginTop: 8 }}
                            >
                              <div
                                data-feature-archive-pending-title
                                style={{ fontWeight: 600, fontSize: 12, marginBottom: 4 }}
                              >
                                {t('featureArchive.pending.title', { count: pendingArchiveRows.length })}
                              </div>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                                {pendingArchiveRows.map(({ feature, state }) => {
                                  const verdict = state.stage === 'unreviewed' ? undefined : schedulabilityVerdictOf(state)
                                  return (
                                    <div
                                      key={feature}
                                      data-feature-archive-pending-row={feature}
                                      data-feature-archive-pending-stage={state.stage}
                                      style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', fontSize: 12, paddingTop: 4, borderTop: '1px solid var(--dsw-alias-border-l2)' }}
                                    >
                                      <span style={{ fontWeight: 500 }}>{feature}</span>
                                      {authorityFeatureStateBadges(state, t)}
                                      {schedulabilityRowAvailable(state)
                                        ? (
                                          <button
                                            type="button"
                                            data-feature-archive-pending-action={feature}
                                            aria-label={t('featureArchive.pending.actionAria', { feature })}
                                            onClick={(event) => { scrollToSchedulabilityRow(feature, event.currentTarget) }}
                                            style={secondaryButton}
                                          >
                                            {t('featureArchive.pending.action')}
                                          </button>
                                        )
                                        : null}
                                      <div
                                        data-feature-archive-pending-reason
                                        style={{ color: labelSecondary, flexBasis: '100%', overflowWrap: 'anywhere' }}
                                      >
                                        {state.stage === 'unreviewed'
                                          ? (
                                            <span data-feature-archive-pending-review-hint>
                                              {t('schedulability.unreviewed.hint')}
                                            </span>
                                          )
                                          : verdict !== undefined
                                            ? (
                                              <>
                                                <span data-feature-archive-pending-reason-label>
                                                  {verdict.reason === 'runnable'
                                                    ? t('schedulability.reason.runnable')
                                                    : t(`schedulability.reason.${verdict.reason}`)}
                                                </span>
                                                {' '}
                                                <span data-feature-archive-pending-next-step>
                                                  {t(`schedulability.next.${verdict.nextStep}`)}
                                                </span>
                                              </>
                                            )
                                            : (
                                              <span data-feature-archive-pending-no-verdict>
                                                {t('featureArchive.pending.noVerdict')}
                                              </span>
                                            )}
                                      </div>
                                    </div>
                                  )
                                })}
                              </div>
                            </div>
                          )}

                        {archivedRows !== undefined && archivedRows.length > 0
                          ? (
                            <details
                              data-feature-archive-archived
                              style={{ marginTop: 8 }}
                            >
                              <summary
                                data-feature-archive-archived-summary
                                style={{ fontSize: 12, color: labelSecondary, cursor: 'pointer' }}
                              >
                                {t('featureArchive.archived', { count: archivedRows.length })}
                              </summary>
                              <div
                                data-feature-archive-archived-note
                                style={{ fontSize: 11, color: labelSecondary, margin: '2px 0' }}
                              >
                                {t('featureArchive.archivedNote')}
                              </div>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                                {archivedRows.map(state => (
                                  <div
                                    key={state.feature}
                                    data-feature-archive-archived-row={state.feature}
                                    style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', fontSize: 12, paddingTop: 4, borderTop: '1px solid var(--dsw-alias-border-l2)' }}
                                  >
                                    <span style={{ fontWeight: 500 }}>{state.feature}</span>
                                    {authorityFeatureStateBadges(state, t)}
                                    <button
                                      type="button"
                                      data-feature-archive-restore={state.feature}
                                      aria-label={t('featureArchive.restoreAria', { feature: state.feature })}
                                      disabled={archiveBusy !== undefined}
                                      onClick={() => { void changeFeatureArchive('restore', state.feature) }}
                                      style={secondaryButton}
                                    >
                                      {archiveBusy === state.feature
                                        ? t('featureArchive.restoring')
                                        : t('featureArchive.restore')}
                                    </button>
                                  </div>
                                ))}
                              </div>
                            </details>
                          )
                          : null}
                      </>
                    )
                    : null}

                  {archiveError === undefined
                    ? null
                    : (
                      <div
                        role="alert"
                        data-feature-archive-error={archiveError.feature}
                        style={{ color: danger, fontSize: 12, marginTop: 6, overflowWrap: 'anywhere' }}
                      >
                        {t(
                          archiveError.action === 'archive'
                            ? 'featureArchive.archiveFailed'
                            : 'featureArchive.restoreFailed',
                          { feature: archiveError.feature, message: archiveError.message },
                        )}
                      </div>
                    )}
                </>
              )}
          </section>
        )}

      {activeRole === 'controller' || activeRole === 'domain-lead' || activeRole === 'legacy'
        ? (
          <>
      <TicketStagesSection
        rows={ticketRows}
        t={t}
        onFinaliseDraft={finaliseDraftTicket}
        onCancelDraft={cancelDraftTicket}
      />

      {needYouError !== undefined
        ? (
          <div role="alert" data-need-you-error style={{ color: danger, marginBottom: 10, overflowWrap: 'anywhere' }}>
            {'key' in needYouError ? t(needYouError.key, needYouError.params) : needYouError.text}
          </div>
        )
        : needYou === undefined
          ? null
          : needYou.tasks.length === 0
            ? (
              <div data-need-you data-need-you-empty style={{ color: labelSecondary, marginBottom: 12 }}>
                {t('needYou.empty')}
              </div>
            )
            : (
              <section
                data-need-you
                style={{ marginBottom: 14, padding: 10, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
              >
                {needYouWorkspaceNav.length > 0
                  ? (
                    <div data-need-you-workspace-nav style={{ display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 10 }}>
                      {needYouWorkspaceNav.map((group) => {
                        const planningSessionId = group.planningSessionId
                        const hasDomainLead = planningSessionId !== undefined && planningSessionId !== ''
                        return (
                          <div
                            key={`nav/${group.key}`}
                            data-need-you-workspace-nav-item={group.key}
                            style={{ display: 'flex', gap: 6, alignItems: 'baseline', flexWrap: 'wrap' }}
                          >
                            <span data-need-you-workspace-nav-title style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>
                              {group.title}
                            </span>
                            {hasDomainLead
                              ? (openSession !== undefined
                                ? (
                                  <button
                                    type="button"
                                    data-need-you-open-domain-lead={planningSessionId}
                                    aria-label={t('needYou.group.openAria', { workspace: group.title })}
                                    onClick={() => {
                                      if (planningSessionId !== undefined) openSession(planningSessionId)
                                    }}
                                    style={quietButton}
                                  >
                                    {t('needYou.group.open')}
                                  </button>
                                )
                                : (
                                  <span data-need-you-navigation-unavailable>
                                    {t('needYou.navigationUnavailable')}
                                  </span>
                                ))
                              : (
                                <>
                                  <span
                                    data-need-you-no-domain-lead
                                    style={{ color: labelSecondary, fontSize: 11.5, fontWeight: 400 }}
                                  >
                                    {t('needYou.group.noDomainLead')}
                                  </span>
                                  <span
                                    data-need-you-no-domain-lead-hint
                                    style={{ color: labelSecondary, fontSize: 11.5, overflowWrap: 'anywhere' }}
                                  >
                                    {t('needYou.group.noDomainLeadHint')}
                                  </span>
                                </>
                              )}
                          </div>
                        )
                      })}
                    </div>
                  )
                  : null}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                  {needYouOwnerSections.map((section) => (
                    <section
                      key={section.owner}
                      data-need-you-owner={section.owner}
                      style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
                    >
                      <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span data-need-you-owner-title style={{ fontWeight: 600 }}>{t(section.titleKey)}</span>
                          <span
                            data-need-you-count
                            data-need-you-owner-count
                            style={{ minWidth: 18, padding: '0 5px', textAlign: 'center', fontSize: 11, lineHeight: '16px', color: labelSecondary, background: 'var(--dsw-alias-bg-layer-3)', borderRadius: 8 }}
                          >
                            {section.groups.reduce((count, group) => count + group.rows.length, 0)}
                          </span>
                        </div>
                        <div data-need-you-owner-description style={{ color: labelSecondary, fontSize: 11.5, marginTop: 2, overflowWrap: 'anywhere' }}>
                          {t(section.descriptionKey)}
                        </div>
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                        {section.groups.map((group) => {
                          const isWorkspaceGroup = needYouViewMode === 'workspace'
                          return (
                            <div
                              key={`${section.owner}/${group.key}`}
                              data-need-you-group={group.key}
                              data-need-you-group-kind={needYouViewMode}
                              data-need-you-group-owner={section.owner}
                              style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
                            >
                              <div style={{ display: 'flex', gap: 6, alignItems: 'baseline', flexWrap: 'wrap' }}>
                                <span
                                  data-need-you-group-title
                                  {...(isWorkspaceGroup ? { 'data-need-you-workspace': group.key } : {})}
                                  style={{ fontWeight: 600, overflowWrap: 'anywhere' }}
                                >
                                  {group.title}
                                </span>
                                <span data-need-you-group-count style={featureStateBadge}>
                                  {group.rows.length}
                                </span>
                              </div>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                                {group.rows.map((task, index) => {
                                  const kind = needYouKind(task)
                                  const rowKind = needYouRowKind(task)
                                  const hint = needYouRowHint(task, kind, rowKind, t)
                                  // The Domain Lead gets a text instruction on every row;
                                  // the controller only explains where a derived row came
                                  // from (its group action is the Domain Lead jump).
                                  const showHint = needYouViewMode === 'feature'
                                    || rowKind === 'derived'
                                    || hint.fromHost
                                  // Only a human-owned needs-decision ticket owns the
                                  // 回答 control; every other row renders no such button.
                                  const answerAvailable = needYouAnswerAvailable(task, section.owner, rowKind)
                                  const answerKey = answerAvailable
                                    ? needYouAnswerKey(task, needYou.workspace)
                                    : ''
                                  const answerState = answerAvailable ? needYouAnswer[answerKey] : undefined
                                  const answerWorkspace = task.workspace === undefined || task.workspace === ''
                                    ? needYou.workspace
                                    : task.workspace
                                  // The same key the action handler computed for this row.
                                  const actionRoot = task.workspace ?? needYou?.workspace ?? ''
                                  const actionKey = `${actionRoot}\u0000${task.id}`
                                  const actionBusy = needYouActionBusy?.key === actionKey
                                    ? needYouActionBusy.action
                                    : undefined
                                  const actionError = needYouActionError?.key === actionKey
                                    ? needYouActionError.error
                                    : undefined
                                  const actionNotice = needYouActionNotice?.key === actionKey
                                    ? needYouActionNotice.text
                                    : undefined
                                  return (
                                    <div
                                      key={`${section.owner}/${group.key}/${task.id}/${index}`}
                                      data-need-you-row
                                      data-need-you-kind={kind}
                                      data-need-you-waits-for={task.waitsFor}
                                      data-need-you-row-kind={rowKind}
                                      data-need-you-owner={section.owner}
                                      {...(rowKind === 'derived' ? { 'data-need-you-derived': 'true' } : {})}
                                      style={{ paddingTop: 6, borderTop: '1px solid var(--dsw-alias-border-l2)' }}
                                    >
                                      <div style={{ display: 'flex', gap: 6, alignItems: 'baseline', flexWrap: 'wrap' }}>
                                        <span data-need-you-ticket style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12 }}>
                                          {task.id}
                                        </span>
                                        <span style={{ fontWeight: 500 }}>{task.title}</span>
                                      </div>
                                      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', color: labelSecondary, fontSize: 11.5, marginTop: 2 }}>
                                        <span>
                                          {kind === 'needs-decision'
                                            ? t('needYou.kind.needsDecision')
                                            : kind === 'prerequisite-dropped'
                                              ? t('needYou.kind.prerequisiteDropped')
                                              : kind === 'repair-request'
                                                ? t('needYou.kind.repairRequest')
                                                : t(`needYou.kind.${kind}`)}
                                        </span>
                                        <span>
                                          {kind === 'authorization'
                                            ? t('needYou.waiting.authorization')
                                            : t(`needYou.waiting.${task.waitsFor}`)}
                                        </span>
                                      </div>
                                      {showHint
                                        ? (
                                          <div
                                            data-need-you-hint
                                            style={{ color: labelSecondary, fontSize: 11.5, marginTop: 2, overflowWrap: 'anywhere' }}
                                          >
                                            {hint.text}
                                          </div>
                                        )
                                        : null}
                                      {section.owner === 'human'
                                        ? (
                                          <div
                                            data-need-you-actions
                                            style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginTop: 4 }}
                                          >
                                            {answerAvailable
                                              ? (
                                                <NeedYouAnswerControl
                                                  task={task}
                                                  state={answerState}
                                                  t={t}
                                                  onOpen={() => { openNeedYouAnswer(answerKey) }}
                                                  onChange={value => { changeNeedYouAnswer(answerKey, value) }}
                                                  onCancel={() => { cancelNeedYouAnswer(answerKey) }}
                                                  onSubmit={() => {
                                                    void submitNeedYouAnswer(
                                                      answerKey,
                                                      task,
                                                      answerWorkspace,
                                                      answerState?.draft ?? '',
                                                    )
                                                  }}
                                                />
                                              )
                                              : null}
                                            {isMajorRepairRequestRow(task)
                                              ? (
                                                <RepairRequestActions
                                                  task={task}
                                                  t={t}
                                                  onSettle={(decision, resolution) => (
                                                    settleRepairRequest(task.id, decision, resolution)
                                                  )}
                                                />
                                              )
                                              : null}
                                            {kind === 'authorization' && authorityRun !== undefined
                                              ? (
                                                <>
                                                  <button
                                                    type="button"
                                                    data-need-you-authorization-grant={task.id}
                                                    aria-label={t('needYou.authorization.grantAria', { feature: task.feature })}
                                                    disabled={actionBusy !== undefined}
                                                    onClick={() => { void authorizeNeedYouRow(task, 'grant') }}
                                                    style={secondaryButton}
                                                  >
                                                    {actionBusy === 'grant'
                                                      ? t('needYou.authorization.granting')
                                                      : t('needYou.authorization.grant')}
                                                  </button>
                                                  <button
                                                    type="button"
                                                    data-need-you-authorization-revoke={task.id}
                                                    aria-label={t('needYou.authorization.revokeAria', { feature: task.feature })}
                                                    disabled={actionBusy !== undefined}
                                                    onClick={() => { void authorizeNeedYouRow(task, 'revoke') }}
                                                    style={secondaryButton}
                                                  >
                                                    {actionBusy === 'revoke'
                                                      ? t('needYou.authorization.revoking')
                                                      : t('needYou.authorization.revoke')}
                                                  </button>
                                                </>
                                              )
                                              : null}
                                            {actionError === undefined
                                              ? null
                                              : (
                                                <span
                                                  role="alert"
                                                  data-need-you-action-error={task.id}
                                                  style={{ color: danger, fontSize: 11.5, overflowWrap: 'anywhere' }}
                                                >
                                                  {'key' in actionError
                                                    ? t(actionError.key, actionError.params)
                                                    : actionError.text}
                                                </span>
                                              )}
                                            {actionNotice === undefined
                                              ? null
                                              : (
                                                <span
                                                  role="status"
                                                  data-need-you-action-notice={task.id}
                                                  style={{ color: labelSecondary, fontSize: 11.5, overflowWrap: 'anywhere' }}
                                                >
                                                  {actionNotice}
                                                </span>
                                              )}
                                          </div>
                                        )
                                        : null}
                                    </div>
                                  )
                                })}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </section>
                  ))}
                </div>
              </section>
            )}
          </>
        )
        : null}

      {sessionId === undefined || sessionId === '' || stopRun === undefined
        || (activeRole !== 'controller' && activeRole !== 'legacy')
        ? null
        : (
          <div
            data-run-stop
            style={{ marginBottom: 14, padding: 10, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
          >
            <div style={{ fontWeight: 600, marginBottom: 4 }}>{t('run.stopTitle')}</div>
            <div style={{ color: labelSecondary, fontSize: 12, marginBottom: 6 }}>{t('run.stopHint')}</div>
            {activeRole === 'controller'
              ? (
                <div style={{ marginBottom: 8 }}>
                  <label
                    style={{ display: 'block', fontSize: 12, color: labelSecondary, marginBottom: 4 }}
                  >
                    {t('run.stopWorkspace')}
                    <select
                      data-run-stop-workspace
                      aria-label={t('run.stopWorkspace')}
                      value={stopWorkspaceForController}
                      onChange={event => setStopWorkspace(event.target.value)}
                      style={{ display: 'block', marginTop: 4, maxWidth: '100%' }}
                    >
                      <option value="">{t('run.stopWorkspacePlaceholder')}</option>
                      {workspaces.map(workspace => (
                        <option key={workspace.root} value={workspace.root}>
                          {workspace.title} — {workspace.root}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label
                    style={{ display: 'block', fontSize: 12, color: labelSecondary, marginTop: 8 }}
                  >
                    {t('run.stopFeature')}
                    <input
                      data-run-stop-feature
                      type="text"
                      aria-label={t('run.stopFeature')}
                      value={stopFeature}
                      placeholder={t('run.stopFeaturePlaceholder')}
                      onChange={event => setStopFeature(event.target.value)}
                      style={{ display: 'block', marginTop: 4, maxWidth: '100%' }}
                    />
                  </label>
                  <div style={{ fontSize: 11.5, color: labelSecondary, marginTop: 4 }}>
                    {t('run.stopWorkspaceHint')}
                  </div>
                </div>
              )
              : null}
            <fieldset style={{ border: 'none', padding: 0, margin: '0 0 8px' }}>
              <legend style={{ fontSize: 12, color: labelSecondary, marginBottom: 4 }}>
                {t('run.stopModeLegend')}
              </legend>
              <label style={{ display: 'flex', gap: 6, alignItems: 'flex-start', marginBottom: 4 }}>
                <input
                  type="radio"
                  name="superagent-run-stop-mode"
                  value="soft"
                  checked={stopMode === 'soft'}
                  aria-label={t('run.stopSoft')}
                  onChange={() => setStopMode('soft')}
                />
                <span>{t('run.stopSoft')}</span>
              </label>
              <label style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}>
                <input
                  type="radio"
                  name="superagent-run-stop-mode"
                  value="hard"
                  checked={stopMode === 'hard'}
                  aria-label={t('run.stopHard')}
                  onChange={() => setStopMode('hard')}
                />
                <span>{t('run.stopHard')}</span>
              </label>
            </fieldset>
            <button
              type="button"
              aria-label={t('aria.stopRun')}
              disabled={stopBusy || (activeRole === 'controller' && stopWorkspaceForController === '')}
              onClick={() => { void stopActiveRun() }}
              style={{ ...secondaryButton, color: danger }}
            >
              {stopBusy ? t('run.stopping') : t('run.stopButton')}
            </button>
            {stopNotice === undefined
              ? null
              : (
                <div
                  data-run-stop-notice
                  style={{ color: labelSecondary, fontSize: 12, marginTop: 6, overflowWrap: 'anywhere' }}
                >
                  {stopNotice}
                </div>
              )}
          </div>
        )}

      {activeRole === 'controller' || activeRole === 'legacy'
        ? (
          <section
            data-workspace-create-import
            data-workspace-entry
            style={{ marginBottom: 14, padding: 10, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
          >
            <div style={{ fontWeight: 600, marginBottom: 4 }}>{t('workspace.entryTitle')}</div>
            {sessionId === undefined || sessionId === ''
              ? <div style={{ color: labelSecondary }}>{t('session.openToManage')}</div>
              : (
                <>
                  <div style={{ color: labelSecondary, fontSize: 12, marginBottom: 6 }}>
                    {t('workspace.entryHint')}
                  </div>
                  <label style={{ display: 'block', marginBottom: 6 }}>
                    <span style={{ display: 'block', fontSize: 12, color: labelSecondary }}>{t('workspace.pathLabel')}</span>
                    <input
                      aria-label={t('workspace.pathLabel')}
                      value={path}
                      onChange={event => { setPath(event.target.value); clearEntry(); setError(undefined) }}
                      placeholder={t('workspace.pathPlaceholder')}
                      style={inputStyle}
                    />
                  </label>
                  <label style={{ display: 'block', marginBottom: 8 }}>
                    <span style={{ display: 'block', fontSize: 12, color: labelSecondary }}>{t('workspace.titleLabel')}</span>
                    <input
                      aria-label={t('workspace.titleAria')}
                      value={title}
                      onChange={event => {
                        setTitle(event.target.value)
                        // The preview's token is bound to the title it was read
                        // with, so editing the title drops it (and the Host
                        // would refuse the stale token anyway).
                        setMigration(current => current === undefined
                          ? current
                          : { ...current, approvalToken: undefined })
                        setMigrationApplied(undefined)
                        setMigrationError(undefined)
                      }}
                      style={inputStyle}
                    />
                    <span data-workspace-title-hint style={{ display: 'block', fontSize: 12, color: labelSecondary }}>
                      {t('workspace.titleHint')}
                    </span>
                  </label>
                  <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
                    <button
                      type="button"
                      data-workspace-detect
                      disabled={busy !== undefined}
                      onClick={() => { void detectEntry() }}
                      style={secondaryButton}
                    >
                      {busy === 'detect' ? t('workspace.detecting') : t('workspace.detect')}
                    </button>
                  </div>
                  {entry === undefined
                    ? null
                    : (
                      <div
                        data-workspace-detection
                        data-workspace-shape={entry.detection.shape}
                        style={{ borderTop: '1px solid var(--dsw-alias-border-l2)', paddingTop: 8 }}
                      >
                        <div data-workspace-shape-line style={{ fontWeight: 600, fontSize: 12, marginBottom: 2 }}>
                          {t(`workspace.shape.${entry.detection.shape}`)}
                        </div>
                        <div
                          data-workspace-shape-reason
                          style={{ color: labelSecondary, fontSize: 12, marginBottom: 6, overflowWrap: 'anywhere' }}
                        >
                          {entry.detection.reason}
                        </div>
                        {entry.detection.shape === 'empty'
                          ? (
                            <button
                              type="button"
                              data-workspace-submit="create"
                              disabled={busy !== undefined}
                              onClick={() => { void createWorkspace() }}
                              style={secondaryButton}
                            >
                              {busy === 'create' ? t('action.creating') : t('action.create')}
                            </button>
                          )
                          : null}
                        {entry.detection.shape === 'v2'
                          ? (
                            <div data-workspace-reuse>
                              {pendingBinding === undefined
                                ? (
                                  <button
                                    type="button"
                                    data-workspace-submit="reuse"
                                    disabled={busy !== undefined}
                                    onClick={() => { void reuseWorkspace() }}
                                    style={secondaryButton}
                                  >
                                    {busy === 'reuse' ? t('action.importing') : t('workspace.reuse')}
                                  </button>
                                )
                                : (
                                  <div data-workspace-binding-choice>
                                    <div style={{ fontWeight: 600, fontSize: 12, marginBottom: 2 }}>
                                      {t('workspace.bindingTitle')}
                                    </div>
                                    {pendingBinding.planningSessionId === undefined
                                      ? null
                                      : (
                                        <div data-workspace-binding-lead style={{ fontSize: 12, marginBottom: 2 }}>
                                          {t('workspace.planningSession', { sessionId: pendingBinding.planningSessionId })}
                                        </div>
                                      )}
                                    <div style={{ color: labelSecondary, fontSize: 12, marginBottom: 6 }}>
                                      {t('workspace.bindingHint')}
                                    </div>
                                    <div style={{ display: 'flex', gap: 8 }}>
                                      <button
                                        type="button"
                                        data-workspace-submit="reuse-existing"
                                        disabled={busy !== undefined}
                                        onClick={() => { void reuseWorkspace('reuse') }}
                                        style={secondaryButton}
                                      >
                                        {busy === 'binding:reuse' ? t('workspace.bindingReusing') : t('workspace.bindingReuse')}
                                      </button>
                                      <button
                                        type="button"
                                        data-workspace-submit="new-lead"
                                        disabled={busy !== undefined}
                                        onClick={() => { void reuseWorkspace('new') }}
                                        style={secondaryButton}
                                      >
                                        {busy === 'binding:new' ? t('workspace.bindingCreating') : t('workspace.bindingNew')}
                                      </button>
                                    </div>
                                  </div>
                                )}
                            </div>
                          )
                          : null}
                        {entry.detection.shape === 'v1'
                          ? (
                            <div data-workspace-migrate>
                              <label style={{ display: 'block', marginBottom: 6 }}>
                                <span style={{ display: 'block', fontSize: 12, color: labelSecondary }}>
                                  {t('workspace.migrateTargetLabel')}
                                </span>
                                <input
                                  aria-label={t('workspace.migrateTargetLabel')}
                                  value={migrateTarget}
                                  onChange={event => {
                                    setMigrateTarget(event.target.value)
                                    // Changing the target invalidates the preview's
                                    // token; keep the old rows visible only as an
                                    // obviously stale preview until the human
                                    // previews again.
                                    setMigration(current => current === undefined
                                      ? current
                                      : { ...current, approvalToken: undefined })
                                    setMigrationApplied(undefined)
                                    setMigrationError(undefined)
                                  }}
                                  style={inputStyle}
                                />
                                <span data-workspace-migrate-hint style={{ display: 'block', fontSize: 12, color: labelSecondary }}>
                                  {t('workspace.migrateTargetHint')}
                                </span>
                              </label>
                              <button
                                type="button"
                                data-workspace-submit="migrate-preview"
                                disabled={busy !== undefined}
                                onClick={() => { void previewMigration() }}
                                style={secondaryButton}
                              >
                                {busy === 'migrate' ? t('workspace.migratePreviewing') : t('workspace.migratePreview')}
                              </button>
                              {migration === undefined ? null : <MigrationPreviewSection preview={migration.preview} t={t} />}
                              {migration === undefined
                                ? null
                                : (
                                  <div data-workspace-migrate-actions style={{ marginTop: 8 }}>
                                    {!migrationMatchesInputs
                                      ? (
                                        <div
                                          data-workspace-migrate-stale
                                          style={{ color: labelSecondary, fontSize: 12, marginBottom: 6 }}
                                        >
                                          {t('workspace.migrateStale')}
                                        </div>
                                      )
                                      : migrationToken === undefined
                                        ? (
                                          <div
                                            data-workspace-migrate-stale
                                            style={{ color: labelSecondary, fontSize: 12, marginBottom: 6 }}
                                          >
                                            {t('workspace.migrateRepreview')}
                                          </div>
                                        )
                                        : migration.preview.targetExists
                                          ? (
                                            <div
                                              data-workspace-migrate-stale
                                              style={{ color: danger, fontSize: 12, marginBottom: 6 }}
                                            >
                                              {t('workspace.migrateTargetExistsSubmit')}
                                            </div>
                                          )
                                          : null}
                                    <button
                                      type="button"
                                      data-workspace-migrate-apply
                                      data-workspace-submit="migrate-apply"
                                      disabled={!canApplyMigration}
                                      onClick={() => { void applyMigration() }}
                                      style={secondaryButton}
                                    >
                                      {busy === 'migrate-apply'
                                        ? t('workspace.migrateApplying')
                                        : t('workspace.migrateApply')}
                                    </button>
                                    {busy !== 'migrate-apply'
                                      ? null
                                      : (
                                        <div
                                          data-workspace-migrate-progress
                                          style={{ color: labelSecondary, fontSize: 12, marginTop: 6 }}
                                        >
                                          {t('workspace.migrateProgress')}
                                        </div>
                                      )}
                                  </div>
                                )}
                              {migrationApplied === undefined
                                ? null
                                : (
                                  <div
                                    data-workspace-migrate-result
                                    data-workspace-migrate-result-status="applied"
                                    style={{ marginTop: 10, padding: 8, border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
                                  >
                                    <div data-workspace-migrate-applied style={{ fontSize: 12, fontWeight: 600, overflowWrap: 'anywhere' }}>
                                      {t('workspace.migrateApplied', {
                                        title: migrationApplied.workspace.title,
                                        path: migrationApplied.workspace.root,
                                      })}
                                    </div>
                                    {migrationApplied.binding === undefined
                                      ? null
                                      : (
                                        <div
                                          data-workspace-migrate-lead
                                          data-workspace-migrate-lead-status={migrationApplied.binding.status}
                                          style={{ fontSize: 12, marginTop: 3, overflowWrap: 'anywhere' }}
                                        >
                                          {migrationLeadText(migrationApplied.binding, t)}
                                        </div>
                                      )}
                                    <div style={{ color: labelSecondary, fontSize: 12, marginTop: 3, overflowWrap: 'anywhere' }}>
                                      {migrationApplied.message}
                                    </div>
                                  </div>
                                )}
                              {migrationError === undefined
                                ? null
                                : (
                                  <div
                                    data-workspace-migrate-error
                                    role="alert"
                                    style={{ color: danger, fontSize: 12, marginTop: 8, overflowWrap: 'anywhere' }}
                                  >
                                    {t('workspace.migrateFailed', { message: migrationError })}
                                  </div>
                                )}
                            </div>
                          )
                          : null}
                      </div>
                    )}
                </>
              )}
          </section>
        )
        : null}

      {error === undefined ? null : (
        <div role="alert" style={{ color: danger, marginBottom: 10, overflowWrap: 'anywhere' }}>
          {'key' in error ? t(error.key, error.params) : error.text}
        </div>
      )}

      {initWorkspace === undefined || init === undefined
        || (activeRole !== 'domain-lead' && activeRole !== 'legacy')
        ? null
        : (
          <div
            data-init-section={initWorkspace.root}
            style={{ marginBottom: 14, padding: 10, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
          >
            <div style={{ fontWeight: 600, marginBottom: 4 }}>{t('init.title', { title: initWorkspace.title })}</div>
            {initialized
              ? (
                <div data-init-recent style={{ color: labelSecondary, fontSize: 12 }}>
                  <div>
                    {t('init.recent', {
                      range: init?.range ?? '',
                      label: init?.range === undefined ? '' : rangeLabel(init.range),
                    })}
                  </div>
                  <div>{t('init.selectedAt', { time: init?.selectedAt ?? t('common.unknown') })}</div>
                  {init?.range === 2
                    ? <div>{t('init.requirementSource', { source: sourceLabel(init?.requirementSource) })}</div>
                    : null}
                  {init?.pendingRecord
                    ? <div>{t('init.pendingRecord')}</div>
                    : null}
                </div>
              )
              : (
                <div style={{ color: labelSecondary, fontSize: 12 }}>
                  {init?.pendingRecord
                    ? t('init.noRangeRecorded')
                    : t('init.notInitialized')}
                </div>
              )}

            {init?.selection === undefined
              ? null
              : (init.selection.range !== init.range
                || (init.selection.range === 2
                  && (init.selection.requirementSource ?? '') !== (init.requirementSource ?? '')))
                ? (
                  <div data-init-selection style={{ color: labelSecondary, fontSize: 12, marginTop: 4 }}>
                    {init.selection.range === 2
                      ? t('init.latestSelectionWithSource', {
                        range: init.selection.range,
                        label: rangeLabel(init.selection.range),
                        source: sourceLabel(init.selection.requirementSource),
                      })
                      : t('init.latestSelection', {
                        range: init.selection.range,
                        label: rangeLabel(init.selection.range),
                      })}
                  </div>
                )
                : null}

            {init?.conflict === undefined
              ? null
              : (
                <div
                  role="alert"
                  data-init-conflict
                  style={{ color: danger, marginTop: 6, overflowWrap: 'anywhere' }}
                >
                  {init.conflict.message}
                </div>
              )}

            {formOpen
              ? (
                <form
                  onSubmit={(event) => {
                    event.preventDefault()
                    void submitInit()
                  }}
                  style={{ marginTop: 10 }}
                >
                  <fieldset style={{ border: 'none', padding: 0, margin: '0 0 8px' }}>
                    <legend style={{ fontSize: 12, color: labelSecondary, marginBottom: 4 }}>
                      {t('init.rangeLegend')}
                    </legend>
                    {INIT_RANGES.map(definition => (
                      <label
                        key={definition.id}
                        style={{ display: 'flex', gap: 6, alignItems: 'flex-start', marginBottom: 6 }}
                      >
                        <input
                          type="radio"
                          name="superagent-init-range"
                          value={definition.id}
                          checked={selectedRange === definition.id}
                          aria-label={rangeOptionLabel(definition.id)}
                          onChange={() => {
                            setSelectedRange(definition.id)
                            if (definition.id !== 2) setRequirementSource('')
                          }}
                        />
                        <span>
                          <span style={{ display: 'block' }}>{rangeOptionLabel(definition.id)}</span>
                          <span style={{ display: 'block', color: labelSecondary, fontSize: 11.5 }}>
                            {rangeDescription(definition.id)}
                          </span>
                        </span>
                      </label>
                    ))}
                  </fieldset>

                  {selectedRange === 2
                    ? (
                      <label style={{ display: 'block', marginBottom: 8 }}>
                        <span style={{ display: 'block', fontSize: 12, color: labelSecondary }}>
                          {t('init.requirementSourceLabel')}
                        </span>
                        <input
                          aria-label={t('init.requirementSourceAria')}
                          value={requirementSource}
                          onChange={event => setRequirementSource(event.target.value)}
                          placeholder={t('init.requirementSourcePlaceholder')}
                          style={inputStyle}
                        />
                      </label>
                    )
                    : null}

                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <button
                      type="submit"
                      disabled={selectedRange === undefined || busy !== undefined}
                      style={secondaryButton}
                    >
                      {busy === 'init-select' ? t('action.starting') : t('action.startInitialization')}
                    </button>
                    <button
                      type="button"
                      aria-label={t('action.skipInitialization')}
                      disabled={busy !== undefined}
                      onClick={dismissForm}
                      style={quietButton}
                    >
                      {t('action.skip')}
                    </button>
                    <button
                      type="button"
                      aria-label={t('action.closeInitialization')}
                      disabled={busy !== undefined}
                      onClick={dismissForm}
                      style={quietButton}
                    >
                      {t('action.close')}
                    </button>
                  </div>
                </form>
              )
              : (
                <div style={{ marginTop: 8 }}>
                  <button
                    type="button"
                    aria-label={t(initialized ? 'aria.reinitializeTitle' : 'aria.initializeTitle', { title: initWorkspace.title })}
                    disabled={busy !== undefined}
                    onClick={() => { void openInit(initWorkspace.root) }}
                    style={secondaryButton}
                  >
                    {initialized ? t('action.reinitialize') : t('action.initialize')}
                  </button>
                </div>
              )}
          </div>
        )}

      {boundWorkspace === undefined
        ? null
        : (
          <section
            data-repositories-section={boundWorkspace.root}
            style={{ marginBottom: 14, padding: 10, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <div style={{ fontWeight: 600 }}>{t('repository.title')}</div>
              <button
                type="button"
                data-repositories-toggle
                aria-expanded={repositoryPanelOpen}
                aria-label={t(repositoryPanelOpen ? 'repository.close' : 'repository.open')}
                disabled={busy !== undefined}
                onClick={toggleRepositories}
                style={secondaryButton}
              >
                {t(repositoryPanelOpen ? 'repository.close' : 'repository.open')}
              </button>
            </div>
            {repositoryPanelOpen
              ? (
                <div data-repositories-body>
                  <div style={{ color: labelSecondary, fontSize: 12, marginBottom: 6 }}>
                    {t('repository.hint')}
                  </div>
                  {repositoryError === undefined
                    ? null
                    : (
                      <div
                        role="alert"
                        data-repository-error
                        style={{ color: danger, marginBottom: 6, overflowWrap: 'anywhere' }}
                      >
                        {'key' in repositoryError
                          ? t(repositoryError.key, repositoryError.params)
                          : repositoryError.text}
                      </div>
                    )}
                  {!repositoriesLoaded
                    ? null
                    : (
                      <>
                        {repositories.length === 0
                          ? (
                            <div
                              data-repositories-empty
                              style={{ color: labelSecondary, fontSize: 12, marginBottom: 6 }}
                            >
                              {t('repository.empty')}
                            </div>
                          )
                          : null}
                        <div data-repositories-groups style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                          {REPOSITORY_TYPE_GROUPS.map((group) => {
                            const matching = repositories.filter(repository => repository.type === group.kind)
                            return (
                              <div key={group.kind} data-repository-group={group.kind}>
                                <div data-repository-group-title={group.kind} style={{ fontWeight: 600, fontSize: 12 }}>
                                  {t(group.labelKey)}
                                </div>
                                <div
                                  data-repository-group-hint={group.kind}
                                  style={{ color: labelSecondary, fontSize: 11.5, marginBottom: 4 }}
                                >
                                  {t(group.hintKey)}
                                </div>
                                {matching.length === 0
                                  ? (
                                    <div
                                      data-repository-group-empty={group.kind}
                                      style={{ color: labelSecondary, fontSize: 12 }}
                                    >
                                      {t('repository.group.empty')}
                                    </div>
                                  )
                                  : (
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                                      {matching.map((repository) => {
                                        const confirming = confirmRemoveRepository === repository.repo
                                        const working = busy === `repository:${repository.repo}`
                                        // The group title carries the type; only reference rows are name-only.
                                        const meta: string[] = []
                                        if (repository.type !== 'reference') {
                                          if (repository.branch !== undefined && repository.branch !== '') {
                                            meta.push(t('repository.branch', { value: repository.branch }))
                                          }
                                          if (repository.contract !== undefined && repository.contract !== '') {
                                            meta.push(t('repository.contract', { value: repository.contract }))
                                          }
                                        }
                                        if (repository.type === 'dev') {
                                          meta.push(repository.clean === true
                                            ? t('environment.repo.clean')
                                            : repository.clean === false
                                              ? t('environment.repo.dirty')
                                              : t('environment.repo.unknownState'))
                                        }
                                        return (
                                          <div
                                            key={repository.repo}
                                            data-repository-row={repository.repo}
                                            data-repository-type={repository.type}
                                            style={{ padding: 6, background: 'var(--dsw-alias-bg-layer-3)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
                                          >
                                            <div style={{ fontWeight: 600 }}>{repository.repo}</div>
                                            {meta.length === 0
                                              ? null
                                              : (
                                                <div style={{ color: labelSecondary, fontSize: 11.5, overflowWrap: 'anywhere' }}>
                                                  {meta.join(' · ')}
                                                </div>
                                              )}
                                            {confirming
                                              ? (
                                                <div data-repository-remove-confirm={repository.repo} style={{ marginTop: 4 }}>
                                                  <div style={{ color: danger, fontSize: 12, marginBottom: 4 }}>
                                                    {t('repository.removeConfirm', { repo: repository.repo })}
                                                  </div>
                                                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                                                    <button
                                                      type="button"
                                                      data-repository-remove-confirm-button={repository.repo}
                                                      aria-label={t('repository.removeConfirmAria', { repo: repository.repo })}
                                                      disabled={busy !== undefined}
                                                      onClick={() => { void removeRepository(repository.repo) }}
                                                      style={secondaryButton}
                                                    >
                                                      {working ? t('repository.removing') : t('repository.confirmButton')}
                                                    </button>
                                                    <button
                                                      type="button"
                                                      data-repository-remove-cancel={repository.repo}
                                                      disabled={busy !== undefined}
                                                      onClick={() => setConfirmRemoveRepository(undefined)}
                                                      style={quietButton}
                                                    >
                                                      {t('repository.cancel')}
                                                    </button>
                                                  </div>
                                                </div>
                                              )
                                              : (
                                                <div style={{ marginTop: 4 }}>
                                                  <button
                                                    type="button"
                                                    data-repository-remove={repository.repo}
                                                    aria-label={t('repository.removeAria', { repo: repository.repo })}
                                                    disabled={busy !== undefined}
                                                    onClick={() => setConfirmRemoveRepository(repository.repo)}
                                                    style={quietButton}
                                                  >
                                                    {t('repository.remove')}
                                                  </button>
                                                </div>
                                              )}
                                          </div>
                                        )
                                      })}
                                    </div>
                                  )}
                              </div>
                            )
                          })}
                        </div>
                      </>
                    )}
                  {sessionId === undefined || boundWorkspace === undefined
                    ? null
                    : (
                      <RepositoryAddForm
                        sessionId={sessionId}
                        workspaceRoot={boundWorkspace.root}
                        run={run}
                        t={t}
                        onAdded={repositoryAdded}
                      />
                    )}
                </div>
              )
              : null}
          </section>
        )}

      {activeRole === 'controller' || activeRole === 'domain-lead'
        ? (
          <>
            <VerifyConfigSection
              workspaces={activeRole === 'controller'
                ? authorityOptions
                : requirementOption === undefined ? [] : [requirementOption]}
              loaded={authorityLoaded}
              t={t}
            />
            <SchedulabilitySection
              workspaces={activeRole === 'controller'
                ? authorityOptions
                : requirementOption === undefined ? [] : [requirementOption]}
              loaded={authorityLoaded}
              t={t}
            />
            <NotifySubscriptionSection
              key={sessionId ?? ''}
              workspaces={notifyWorkspaces}
              loaded={authorityLoaded}
              statuses={notifyStatuses}
              busy={notifyBusy}
              writeError={notifyWriteError}
              onToggle={(workspace, feature, enabled) => { void toggleNotify(workspace, feature, enabled) }}
              onToggleWorkspace={(workspace, enabled) => { void toggleNotifyWorkspace(workspace, enabled) }}
              t={t}
            />
          </>
        )
        : null}

      <div style={{ fontSize: 12, color: labelSecondary, marginBottom: 6 }}>
        {loaded ? t('workspace.count', { count: visibleWorkspaces.length }) : t('workspace.loading')}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {visibleWorkspaces.map((workspace) => {
          const currentMain = sessionId !== undefined && workspace.planningSessionId === sessionId
          const otherMain = workspace.planningSessionId !== undefined && !currentMain
          const targetInitialized = initWorkspace?.root === workspace.root && initialized
          return (
            <div
              key={workspace.root}
              data-workspace-root={workspace.root}
              style={{ padding: 8, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
            >
              <div style={{ fontWeight: 600 }}>{workspace.title}</div>
              <div style={{ color: labelSecondary, fontSize: 11.5, overflowWrap: 'anywhere' }}>{workspace.root}</div>
              <div style={{ color: labelSecondary, fontSize: 11.5, marginTop: 2 }}>
                {workspace.initEligible ? t('workspace.newEligible') : t('workspace.existing')}
                {' · '}
                {workspace.planningSessionId === undefined
                  ? t('workspace.noPlanningSession')
                  : currentMain
                    ? t('workspace.planningSessionCurrent')
                    : t('workspace.planningSession', { sessionId: workspace.planningSessionId })}
              </div>
              {activeRole === 'controller'
                ? null
                : (
              <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
                {otherMain
                  ? (
                    <button
                      type="button"
                      aria-label={t('aria.takeOver', { title: workspace.title })}
                      disabled={busy !== undefined}
                      onClick={() => enter(workspace, true)}
                      style={secondaryButton}
                    >
                      {t('action.takeOver')}
                    </button>
                  )
                  : (
                    <button
                      type="button"
                      aria-label={t('aria.enter', { title: workspace.title })}
                      disabled={busy !== undefined || sessionId === undefined}
                      onClick={() => enter(workspace, false)}
                      style={secondaryButton}
                    >
                      {t('action.enter')}
                    </button>
                  )}
                {currentMain
                  ? (
                    <button
                      type="button"
                      aria-label={t('aria.release', { title: workspace.title })}
                      disabled={busy !== undefined}
                      onClick={() => { void perform(`release:${workspace.root}`, { action: 'release', path: workspace.root }) }}
                      style={quietButton}
                    >
                      {t('action.release')}
                    </button>
                  )
                  : null}
                <button
                  type="button"
                  aria-label={t(
                    targetInitialized ? 'aria.reinitializeWorkspace' : 'aria.initializeWorkspace',
                    { title: workspace.title },
                  )}
                  disabled={busy !== undefined || sessionId === undefined}
                  onClick={() => { void openInit(workspace.root) }}
                  style={secondaryButton}
                >
                  {targetInitialized ? t('action.reinitialize') : t('action.initialize')}
                </button>
              </div>
                )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
