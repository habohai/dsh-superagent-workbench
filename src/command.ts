/**
 * Client-callable Host entry point for the panel: one session command whose
 * JSON request envelope calls the same Workspace operation module as the
 * Agent tool. The receiving Agent resolved by the Host is always the actor.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import { localizeHostText } from './host-i18n.js'
import { isInitRange } from './init-contract.js'
import type { InitOperations } from './init-operations.js'
import { WorkspaceOperationError } from './workspace-operations.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import type { DomainLeadChoice } from './workspace-operations.js'
import type { TaskOperations } from './task-operations.js'
import type { PortfolioControllerOperations } from './portfolio-controller.js'
import { PortfolioControllerStore } from './portfolio-controller.js'
import {
  ControllerFeishuBindingError,
  ControllerFeishuBindingStore,
  controllerFeishuBindingHostSettings,
  createControllerFeishuBindingManagement,
} from './controller-feishu-binding.js'
import { RepositoryRemovalError } from './repository-removal.js'
import type { RepositoryRemovalOperations } from './repository-removal.js'
import { encodeWorkspaceCommandError } from './workspace-error-contract.js'
import { isRepositoryKind } from './repository-state-contract.js'
import { REPOSITORY_ADD_MAX_BATCH } from './repository-add-contract.js'
import type { RepositoryAddRequest } from './repository-add-contract.js'
import { RepositoryAddError } from './repository-add.js'
import { readWorkspacePanelOverview } from './panel-overview.js'
import {
  authorizePanelNotifyWorkspace,
  notificationOperationsFor,
  readPanelNeedYou,
  readPanelNotifyStatus,
  readPanelQuietHours,
  requirePanelQuietHoursController,
} from './workspace-read-route.js'
import type { RepairRequest, RepairRequestState } from './repair-requests.js'
import type { SettleRepairRequestFromPanelInput } from './repair-command.js'
import { NotificationQuietHoursStore } from './notification-store.js'
import { NOTIFY_POLICY_SERVICE_NAME } from './notification-policy.js'
import type { NotificationPolicy } from './notification-policy.js'

/** Slash command name used by the panel's Client module. */
export const WORKSPACE_COMMAND_NAME = 'superagent-workspace'

/** Chinese text for the `superagent-workspace` command description. */
export const WORKSPACE_COMMAND_DESCRIPTION_ZH = "查看、创建、导入、进入、释放 Superagent Workspace，批量接入仓库，判别一个入口路径的形态并给出建议动作，只读预览从旧 workbench 目录迁移，把一条可运行需求交给总控，读取 / 开关 feature 的飞书通知订阅开关或 workspace 的通知总开关，设置全局勿扰时段，或查看 / 绑定 / 解绑总控的飞书私聊绑定"

type WorkspaceAction =
  | 'list'
  | 'overview'
  | 'inspect'
  | 'detect'
  | 'create'
  | 'import'
  | 'enter'
  | 'release'
  | 'init-status'
  | 'init-claim'
  | 'init-select'
  | 'need-you'
  | 'answer-task'
  | 'finalise-ticket'
  | 'cancel-ticket'
  | 'controller-session'
  | 'add-repositories'
  | 'migrate'
  | 'remove-repository'
  | 'run-requirement'
  | 'archive-feature'
  | 'unarchive-feature'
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

const ACTIONS: readonly WorkspaceAction[] = [
  'list',
  'overview',
  'inspect',
  'detect',
  'create',
  'import',
  'enter',
  'release',
  'init-status',
  'init-claim',
  'init-select',
  'need-you',
  'answer-task',
  'finalise-ticket',
  'cancel-ticket',
  'controller-session',
  'add-repositories',
  'migrate',
  'remove-repository',
  'run-requirement',
  'archive-feature',
  'unarchive-feature',
  'settle-repair-request',
  'notify-status',
  'notify-on',
  'notify-off',
  'notify-workspace',
  'notify-quiet-hours',
  'notify-quiet-hours-set',
  'controller-feishu-binding-status',
  'controller-feishu-binding-bind',
  'controller-feishu-binding-unbind',
]

const INIT_ACTIONS: ReadonlySet<WorkspaceAction> = new Set(['init-status', 'init-claim', 'init-select'])

const NOTIFY_ACTIONS: ReadonlySet<WorkspaceAction> = new Set(['notify-status', 'notify-on', 'notify-off'])

/** The panel-only workspace master switch action; it never takes a feature. */
const NOTIFY_WORKSPACE_ACTIONS: ReadonlySet<WorkspaceAction> = new Set(['notify-workspace'])

const QUIET_HOURS_ACTIONS: ReadonlySet<WorkspaceAction> = new Set([
  'notify-quiet-hours',
  'notify-quiet-hours-set',
])

/** The controller Feishu binding-management actions; human command only. */
const CONTROLLER_FEISHU_BINDING_ACTIONS: ReadonlySet<WorkspaceAction> = new Set([
  'controller-feishu-binding-status',
  'controller-feishu-binding-bind',
  'controller-feishu-binding-unbind',
])

interface WorkspaceCommandRequest {
  action: WorkspaceAction
  path?: string
  title?: string
  /** Answers a reuse / new Domain Lead choice point for create or import. */
  binding?: DomainLeadChoice
  takeover?: boolean
  range?: 1 | 2 | 3 | 4
  requirementSource?: string
  /** Bulk rows for the add-repositories action. */
  repositories?: RepositoryAddRequest[]
  /** New Workspace path for the migrate preview and the confirmed apply. */
  target?: string
  /** Set true only after the human confirmed the preview: apply, do not preview. */
  confirmed?: boolean
  /** The preview's content-bound token the confirmed apply must echo. */
  approvalToken?: string
  repo?: string
  /** Requirement directory name for run-requirement, archive-feature and answer-task. */
  feature?: string
  /** Ticket id (`<feature>/<NN>`) for the answer-task action. */
  task?: string
  /** The human answer text for the answer-task action. */
  answer?: string
  /** The mandatory cancellation reason for the cancel-ticket action. */
  reason?: string
  /** Explicit Workspace root for an answer-task, finalise-ticket or cancel-ticket sent by the controller. */
  workspace?: string
  /** Explicit conversation for notify-on / notify-off when the controller has several p2p bindings. */
  chatId?: string
  /** Optional thread/topic inside chatId for the notify actions. */
  threadId?: string
  /** Global quiet-hours switch for notify-quiet-hours-set. */
  enabled?: boolean
  /** Local HH:MM start time for notify-quiet-hours-set. */
  start?: string
  /** Local HH:MM end time for notify-quiet-hours-set. */
  end?: string
  /** Repair-request id for settle-repair-request (the need-you row's id). */
  requestId?: string
  /** accepted (approve) or rejected (reject) for settle-repair-request. */
  status?: 'accepted' | 'rejected'
  /** Non-empty resolution note for settle-repair-request. */
  resolution?: string
}

function requestError(message: string): WorkspaceOperationError {
  return new WorkspaceOperationError('invalid-request', message)
}

function parseRepositoryAddRows(value: unknown): RepositoryAddRequest[] {
  if (!Array.isArray(value)) throw requestError('repositories must be an array of repository rows.')
  if (value.length === 0) throw requestError('repositories must contain at least one row.')
  if (value.length > REPOSITORY_ADD_MAX_BATCH) {
    throw requestError(`repositories accepts at most ${REPOSITORY_ADD_MAX_BATCH} rows in one submit.`)
  }
  return value.map((item, index) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw requestError(`repositories[${index}] must be an object.`)
    }
    const row = item as Record<string, unknown>
    const allowedRow = new Set(['type', 'source', 'branch', 'slot'])
    for (const key of Object.keys(row)) {
      if (!allowedRow.has(key)) {
        throw requestError(`Unsupported repositories[${index}] field ${JSON.stringify(key)}.`)
      }
    }
    if (!isRepositoryKind(row.type)) {
      throw requestError(`repositories[${index}].type must be dev, contract, or reference.`)
    }
    if (typeof row.source !== 'string' || row.source.trim() === ''
      || row.source.length > 4096 || row.source.includes('\0')) {
      throw requestError(`repositories[${index}].source must be a non-empty URL or local path of at most 4096 characters.`)
    }
    if (row.branch !== undefined && (typeof row.branch !== 'string' || row.branch.length > 255)) {
      throw requestError(`repositories[${index}].branch must be a string of at most 255 characters.`)
    }
    if (row.slot !== undefined && (typeof row.slot !== 'string' || row.slot.length > 200)) {
      throw requestError(`repositories[${index}].slot must be a string of at most 200 characters.`)
    }
    const branch = typeof row.branch === 'string' ? row.branch.trim() : ''
    const slot = typeof row.slot === 'string' ? row.slot.trim() : ''
    return {
      type: row.type,
      source: row.source.trim(),
      ...(branch === '' ? {} : { branch }),
      ...(slot === '' ? {} : { slot }),
    }
  })
}

/**
 * Validate the command's JSON grammar before any operation runs.
 * @param rawInput - text after the command name.
 * @returns validated request fields.
 */
export function parseWorkspaceCommandInput(rawInput: string): WorkspaceCommandRequest {
  const text = rawInput.trim()
  if (text === '') throw requestError('Expected a JSON Workspace operation after the command.')
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw requestError('Workspace command input must be valid JSON.')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw requestError('Workspace command input must be a JSON object.')
  }
  const record = parsed as Record<string, unknown>
  const allowed = new Set([
    'action', 'path', 'title', 'binding', 'takeover', 'range', 'requirementSource', 'repositories', 'target', 'repo',
    'feature', 'confirmed', 'approvalToken', 'task', 'answer', 'reason', 'workspace', 'requestId', 'status',
    'resolution', 'chatId', 'threadId', 'enabled', 'start', 'end',
  ])
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw requestError(`Unsupported Workspace command field ${JSON.stringify(key)}.`)
  }
  const action = record.action
  if (typeof action !== 'string' || !ACTIONS.includes(action as WorkspaceAction)) {
    throw requestError(`Unsupported Workspace action ${JSON.stringify(action)}.`)
  }
  const typedAction = action as WorkspaceAction
  const path = record.path
  if (path !== undefined && (typeof path !== 'string' || path.length === 0 || path.length > 4096)) {
    throw requestError('path must be a non-empty string of at most 4096 characters.')
  }
  const title = record.title
  if (title !== undefined && (typeof title !== 'string' || title.length > 200)) {
    throw requestError('title must be a string of at most 200 characters.')
  }
  const binding = record.binding
  if (binding !== undefined && binding !== 'reuse' && binding !== 'new') {
    throw requestError('binding must be "reuse" or "new".')
  }
  const takeover = record.takeover
  if (takeover !== undefined && typeof takeover !== 'boolean') {
    throw requestError('takeover must be a boolean.')
  }
  const range = record.range
  if (range !== undefined && !isInitRange(range)) {
    throw requestError('range must be one of the integers 1, 2, 3, or 4.')
  }
  const requirementSource = record.requirementSource
  if (requirementSource !== undefined) {
    if (typeof requirementSource !== 'string' || requirementSource.length > 2000) {
      throw requestError('requirementSource must be a string of at most 2000 characters.')
    }
  }
  const repositories = record.repositories === undefined ? undefined : parseRepositoryAddRows(record.repositories)
  const target = record.target
  if (target !== undefined && (typeof target !== 'string' || target.trim() === '' || target.length > 4096)) {
    throw requestError('target must be a non-empty string of at most 4096 characters.')
  }
  const confirmed = record.confirmed
  if (confirmed !== undefined && typeof confirmed !== 'boolean') {
    throw requestError('confirmed must be a boolean.')
  }
  const approvalToken = record.approvalToken
  if (approvalToken !== undefined
    && (typeof approvalToken !== 'string' || approvalToken.trim() === '' || approvalToken.length > 4096)) {
    throw requestError('approvalToken must be a non-empty string of at most 4096 characters.')
  }
  const repo = record.repo
  if (repo !== undefined && (typeof repo !== 'string' || repo.trim() === '' || repo.length > 200)) {
    throw requestError('repo must be a non-empty string of at most 200 characters.')
  }
  const feature = record.feature
  if (feature !== undefined && (typeof feature !== 'string' || feature.trim() === '' || feature.length > 200)) {
    throw requestError('feature must be a non-empty string of at most 200 characters.')
  }
  const task = record.task
  if (task !== undefined && (typeof task !== 'string' || task.trim() === '' || task.length > 200)) {
    throw requestError('task must be a non-empty string of at most 200 characters.')
  }
  const chatId = record.chatId
  if (chatId !== undefined && (typeof chatId !== 'string' || chatId.trim() === '' || chatId.length > 500)) {
    throw requestError('chatId must be a non-empty string of at most 500 characters.')
  }
  const threadId = record.threadId
  if (threadId !== undefined && (typeof threadId !== 'string' || threadId.trim() === '' || threadId.length > 500)) {
    throw requestError('threadId must be a non-empty string of at most 500 characters.')
  }
  if (threadId !== undefined && chatId === undefined) {
    throw requestError('threadId requires chatId.')
  }
  const quietHoursEnabled = record.enabled
  if (quietHoursEnabled !== undefined && typeof quietHoursEnabled !== 'boolean') {
    throw requestError('enabled must be a boolean for notify-quiet-hours-set.')
  }
  const quietHoursStart = record.start
  if (quietHoursStart !== undefined
    && (typeof quietHoursStart !== 'string' || quietHoursStart.length > 40)) {
    throw requestError('start must be an HH:MM time string for notify-quiet-hours-set.')
  }
  const quietHoursEnd = record.end
  if (quietHoursEnd !== undefined
    && (typeof quietHoursEnd !== 'string' || quietHoursEnd.length > 40)) {
    throw requestError('end must be an HH:MM time string for notify-quiet-hours-set.')
  }
  const answer = record.answer
  if (answer !== undefined && (typeof answer !== 'string' || answer.length > 20000)) {
    throw requestError('answer must be a string of at most 20000 characters.')
  }
  const reason = record.reason
  if (reason !== undefined && (typeof reason !== 'string' || reason.length > 4000)) {
    throw requestError('reason must be a string of at most 4000 characters.')
  }
  const workspace = record.workspace
  if (workspace !== undefined
    && (typeof workspace !== 'string' || workspace.trim() === '' || workspace.length > 4096)) {
    throw requestError('workspace must be a non-empty string of at most 4096 characters.')
  }
  const requestId = record.requestId
  if (requestId !== undefined
    && (typeof requestId !== 'string' || requestId.trim() === '' || requestId.length > 500)) {
    throw requestError('requestId must be a non-empty string of at most 500 characters.')
  }
  const repairStatus = record.status
  if (repairStatus !== undefined && repairStatus !== 'accepted' && repairStatus !== 'rejected') {
    throw requestError('status must be "accepted" or "rejected" for settle-repair-request.')
  }
  const resolution = record.resolution
  if (resolution !== undefined && (typeof resolution !== 'string' || resolution.length > 4000)) {
    throw requestError('resolution must be a string of at most 4000 characters.')
  }
  if (typedAction === 'list' || typedAction === 'overview' || typedAction === 'need-you'
    || typedAction === 'controller-session') {
    if (path !== undefined || title !== undefined || binding !== undefined || takeover !== undefined
      || range !== undefined || requirementSource !== undefined || repositories !== undefined || repo !== undefined
      || feature !== undefined) {
      throw requestError(`The ${typedAction} action accepts no path, title, binding, takeover, range, requirementSource, repositories, repo, or feature.`)
    }
  } else if (typedAction === 'add-repositories') {
    if (repositories === undefined) throw requestError('repositories is required for add-repositories.')
    if (title !== undefined || takeover !== undefined || range !== undefined || requirementSource !== undefined) {
      throw requestError('add-repositories accepts only path and repositories.')
    }
  } else if (typedAction === 'migrate') {
    if (path === undefined) {
      throw requestError('path is required for migrate: it names the old Workbench directory to read.')
    }
    if (takeover !== undefined || range !== undefined || requirementSource !== undefined || repositories !== undefined) {
      throw requestError('migrate accepts only path, target, title, confirmed, and approvalToken.')
    }
    if (confirmed === true && target === undefined) {
      throw requestError(
        'target is required to apply a migration: it names the new Workspace path the human confirmed.',
      )
    }
    if (confirmed === true && approvalToken === undefined) {
      throw requestError(
        'approvalToken is required to apply a migration: run migrate without confirmed first and pass the '
          + 'token its preview returned.',
      )
    }
    if (confirmed !== true && approvalToken !== undefined) {
      throw requestError(
        'approvalToken is only accepted with confirmed: true; without confirmation migrate only previews and '
          + 'writes nothing.',
      )
    }
  } else if (INIT_ACTIONS.has(typedAction)) {
    if (typedAction === 'init-select') {
      if (range === undefined) throw requestError('range is required for init-select.')
      if (requirementSource !== undefined && range !== 2) {
        throw requestError('requirementSource is only supported for init-select with range 2.')
      }
    } else if (range !== undefined || requirementSource !== undefined) {
      throw requestError(`range and requirementSource are only supported for init-select, not ${typedAction}.`)
    }
  } else if (typedAction === 'remove-repository') {
    if (path !== undefined) throw requestError('path is not supported for remove-repository.')
    if (repo === undefined) throw requestError('repo is required for remove-repository.')
  } else if (typedAction === 'run-requirement') {
    if (path !== undefined) throw requestError('path is not supported for run-requirement: it runs a requirement of the bound Workspace.')
    if (feature === undefined) throw requestError('feature is required for run-requirement.')
  } else if (typedAction === 'archive-feature' || typedAction === 'unarchive-feature') {
    if (feature === undefined) throw requestError(`feature is required for ${typedAction}.`)
  } else if (typedAction === 'answer-task') {
    if (feature === undefined) throw requestError('feature is required for answer-task.')
    if (task === undefined) throw requestError('task is required for answer-task.')
    if (answer === undefined) throw requestError('answer is required for answer-task.')
    if (path !== undefined || title !== undefined || binding !== undefined || takeover !== undefined
      || range !== undefined || requirementSource !== undefined || repositories !== undefined
      || repo !== undefined || target !== undefined || confirmed !== undefined || approvalToken !== undefined) {
      throw requestError('answer-task accepts only feature, task, answer, and workspace.')
    }
  } else if (typedAction === 'finalise-ticket') {
    if (feature === undefined) throw requestError('feature is required for finalise-ticket.')
    if (task === undefined) throw requestError('task is required for finalise-ticket.')
    if (path !== undefined || title !== undefined || binding !== undefined || takeover !== undefined
      || range !== undefined || requirementSource !== undefined || repositories !== undefined
      || repo !== undefined || target !== undefined || confirmed !== undefined || approvalToken !== undefined
      || answer !== undefined || requestId !== undefined || repairStatus !== undefined
      || resolution !== undefined || reason !== undefined) {
      throw requestError('finalise-ticket accepts only feature, task, and workspace.')
    }
  } else if (typedAction === 'cancel-ticket') {
    if (feature === undefined) throw requestError('feature is required for cancel-ticket.')
    if (task === undefined) throw requestError('task is required for cancel-ticket.')
    if (reason === undefined || reason.trim() === '') {
      throw requestError('reason is required for cancel-ticket and must be a non-empty string.')
    }
    if (path !== undefined || title !== undefined || binding !== undefined || takeover !== undefined
      || range !== undefined || requirementSource !== undefined || repositories !== undefined
      || repo !== undefined || target !== undefined || confirmed !== undefined || approvalToken !== undefined
      || answer !== undefined || requestId !== undefined || repairStatus !== undefined
      || resolution !== undefined) {
      throw requestError('cancel-ticket accepts only feature, task, reason and workspace.')
    }
  } else if (typedAction === 'settle-repair-request') {
    if (requestId === undefined) throw requestError('requestId is required for settle-repair-request.')
    if (repairStatus === undefined) throw requestError('status is required for settle-repair-request.')
    if (resolution === undefined) throw requestError('resolution is required for settle-repair-request.')
    if (path !== undefined || title !== undefined || binding !== undefined || takeover !== undefined
      || range !== undefined || requirementSource !== undefined || repositories !== undefined
      || repo !== undefined || feature !== undefined || target !== undefined || confirmed !== undefined
      || approvalToken !== undefined) {
      throw requestError('settle-repair-request accepts only requestId, status and resolution.')
    }
  } else if (NOTIFY_ACTIONS.has(typedAction)) {
    if (workspace === undefined) throw requestError(`workspace is required for ${typedAction}.`)
    if (typedAction !== 'notify-status' && feature === undefined) {
      throw requestError(`feature is required for ${typedAction}.`)
    }
    if (path !== undefined || title !== undefined || binding !== undefined || takeover !== undefined
      || range !== undefined || requirementSource !== undefined || repositories !== undefined
      || repo !== undefined || task !== undefined || answer !== undefined || reason !== undefined
      || target !== undefined || confirmed !== undefined || approvalToken !== undefined
      || requestId !== undefined || repairStatus !== undefined || resolution !== undefined) {
      throw requestError(`${typedAction} accepts only workspace, feature, chatId and threadId.`)
    }
  } else if (NOTIFY_WORKSPACE_ACTIONS.has(typedAction)) {
    if (workspace === undefined) throw requestError(`workspace is required for ${typedAction}.`)
    if (quietHoursEnabled === undefined) {
      throw requestError('notify-workspace requires enabled: true or false.')
    }
    if (path !== undefined || title !== undefined || binding !== undefined || takeover !== undefined
      || range !== undefined || requirementSource !== undefined || repositories !== undefined
      || repo !== undefined || feature !== undefined || task !== undefined || answer !== undefined
      || reason !== undefined || target !== undefined || confirmed !== undefined || approvalToken !== undefined
      || requestId !== undefined || repairStatus !== undefined || resolution !== undefined) {
      throw requestError('notify-workspace accepts only workspace, enabled, chatId and threadId.')
    }
  } else if (QUIET_HOURS_ACTIONS.has(typedAction)) {
    // The global quiet-hours setting is not tied to a Workspace: the role
    // check in executeQuietHoursCommand admits only the Portfolio Controller.
    if (path !== undefined) throw requestError(`path is not supported for ${typedAction}.`)
    if (typedAction === 'notify-quiet-hours-set') {
      if (quietHoursEnabled === undefined || quietHoursStart === undefined || quietHoursEnd === undefined) {
        throw requestError('notify-quiet-hours-set requires enabled, start and end.')
      }
    } else if (quietHoursEnabled !== undefined || quietHoursStart !== undefined || quietHoursEnd !== undefined) {
      throw requestError('notify-quiet-hours accepts no request fields.')
    }
  } else if (CONTROLLER_FEISHU_BINDING_ACTIONS.has(typedAction)) {
    // Binding management is global (the controller role, not one Workspace
    // path).  Only bind takes a chatId; every other field stays refused.
    if (typedAction === 'controller-feishu-binding-bind') {
      if (chatId === undefined) throw requestError('chatId is required for controller-feishu-binding-bind.')
    } else if (chatId !== undefined) {
      throw requestError(`chatId is only supported for controller-feishu-binding-bind, not ${typedAction}.`)
    }
    if (path !== undefined || title !== undefined || binding !== undefined || takeover !== undefined
      || range !== undefined || requirementSource !== undefined || repositories !== undefined
      || repo !== undefined || feature !== undefined || task !== undefined || answer !== undefined
      || reason !== undefined || workspace !== undefined || target !== undefined || confirmed !== undefined
      || approvalToken !== undefined || requestId !== undefined || repairStatus !== undefined
      || resolution !== undefined || threadId !== undefined || quietHoursEnabled !== undefined
      || quietHoursStart !== undefined || quietHoursEnd !== undefined) {
      throw requestError(`${typedAction} accepts only chatId for controller-feishu-binding-bind.`)
    }
  } else if (path === undefined) {
    throw requestError(`path is required for ${typedAction}.`)
  }
  if (repo !== undefined && typedAction !== 'remove-repository') {
    throw requestError(`repo is only supported for remove-repository, not ${typedAction}.`)
  }
  if (feature !== undefined
    && typedAction !== 'run-requirement'
    && typedAction !== 'archive-feature'
    && typedAction !== 'unarchive-feature'
    && typedAction !== 'answer-task'
    && typedAction !== 'finalise-ticket'
    && typedAction !== 'cancel-ticket'
    && !NOTIFY_ACTIONS.has(typedAction)) {
    throw requestError(`feature is only supported for run-requirement, archive-feature, unarchive-feature, answer-task, finalise-ticket, cancel-ticket or a notify action, not ${typedAction}.`)
  }
  if (task !== undefined && typedAction !== 'answer-task'
    && typedAction !== 'finalise-ticket' && typedAction !== 'cancel-ticket') {
    throw requestError(`task is only supported for answer-task, finalise-ticket or cancel-ticket, not ${typedAction}.`)
  }
  if (answer !== undefined && typedAction !== 'answer-task') {
    throw requestError(`answer is only supported for answer-task, not ${typedAction}.`)
  }
  if (reason !== undefined && typedAction !== 'cancel-ticket') {
    throw requestError(`reason is only supported for cancel-ticket, not ${typedAction}.`)
  }
  if (workspace !== undefined && typedAction !== 'answer-task'
    && typedAction !== 'finalise-ticket' && typedAction !== 'cancel-ticket'
    && !NOTIFY_ACTIONS.has(typedAction) && !NOTIFY_WORKSPACE_ACTIONS.has(typedAction)) {
    throw requestError(`workspace is only supported for answer-task, finalise-ticket, cancel-ticket or a notify action, not ${typedAction}.`)
  }
  if (chatId !== undefined && !NOTIFY_ACTIONS.has(typedAction) && !NOTIFY_WORKSPACE_ACTIONS.has(typedAction)
    && typedAction !== 'controller-feishu-binding-bind') {
    throw requestError(`chatId is only supported for notify-status, notify-on, notify-off or notify-workspace, not ${typedAction}.`)
  }
  if (threadId !== undefined && !NOTIFY_ACTIONS.has(typedAction) && !NOTIFY_WORKSPACE_ACTIONS.has(typedAction)) {
    throw requestError(`threadId is only supported for notify-status, notify-on, notify-off or notify-workspace, not ${typedAction}.`)
  }
  if (title !== undefined && typedAction !== 'create' && typedAction !== 'import' && typedAction !== 'migrate') {
    throw requestError(`title is only supported for create, import or migrate, not ${typedAction}.`)
  }
  if (takeover !== undefined && typedAction !== 'enter') {
    throw requestError(`takeover is only supported for enter, not ${typedAction}.`)
  }
  if (binding !== undefined && typedAction !== 'create' && typedAction !== 'import') {
    throw requestError(
      `binding is only supported for create or import, not ${typedAction}; a migrate apply resolves the `
        + 'Domain Lead itself.',
    )
  }
  if (range !== undefined && typedAction !== 'init-select') {
    throw requestError(`range is only supported for init-select, not ${typedAction}.`)
  }
  if (requirementSource !== undefined && typedAction !== 'init-select') {
    throw requestError(`requirementSource is only supported for init-select, not ${typedAction}.`)
  }
  if (repositories !== undefined && typedAction !== 'add-repositories') {
    throw requestError(`repositories is only supported for add-repositories, not ${typedAction}.`)
  }
  if (target !== undefined && typedAction !== 'migrate') {
    throw requestError(`target is only supported for migrate, not ${typedAction}.`)
  }
  if (confirmed !== undefined && typedAction !== 'migrate') {
    throw requestError(`confirmed is only supported for migrate, not ${typedAction}.`)
  }
  if (approvalToken !== undefined && typedAction !== 'migrate') {
    throw requestError(`approvalToken is only supported for migrate, not ${typedAction}.`)
  }
  if (requestId !== undefined && typedAction !== 'settle-repair-request') {
    throw requestError(`requestId is only supported for settle-repair-request, not ${typedAction}.`)
  }
  if (repairStatus !== undefined && typedAction !== 'settle-repair-request') {
    throw requestError(`status is only supported for settle-repair-request, not ${typedAction}.`)
  }
  if (resolution !== undefined && typedAction !== 'settle-repair-request') {
    throw requestError(`resolution is only supported for settle-repair-request, not ${typedAction}.`)
  }
  if (quietHoursEnabled !== undefined
    && typedAction !== 'notify-quiet-hours-set'
    && typedAction !== 'notify-workspace') {
    throw requestError(`enabled is only supported for notify-workspace or notify-quiet-hours-set, not ${typedAction}.`)
  }
  if (quietHoursStart !== undefined && typedAction !== 'notify-quiet-hours-set') {
    throw requestError(`start is only supported for notify-quiet-hours-set, not ${typedAction}.`)
  }
  if (quietHoursEnd !== undefined && typedAction !== 'notify-quiet-hours-set') {
    throw requestError(`end is only supported for notify-quiet-hours-set, not ${typedAction}.`)
  }
  return {
    action: typedAction,
    ...(path === undefined ? {} : { path }),
    ...(title === undefined ? {} : { title }),
    ...(binding === undefined ? {} : { binding }),
    ...(takeover === undefined ? {} : { takeover }),
    ...(range === undefined ? {} : { range }),
    ...(requirementSource === undefined ? {} : { requirementSource }),
    ...(repositories === undefined ? {} : { repositories }),
    ...(target === undefined ? {} : { target }),
    ...(confirmed === undefined ? {} : { confirmed }),
    ...(approvalToken === undefined ? {} : { approvalToken }),
    ...(repo === undefined ? {} : { repo }),
    ...(feature === undefined ? {} : { feature }),
    ...(task === undefined ? {} : { task }),
    ...(answer === undefined ? {} : { answer }),
    ...(reason === undefined ? {} : { reason }),
    ...(workspace === undefined ? {} : { workspace }),
    ...(requestId === undefined ? {} : { requestId }),
    ...(repairStatus === undefined ? {} : { status: repairStatus }),
    ...(resolution === undefined ? {} : { resolution }),
    ...(chatId === undefined ? {} : { chatId }),
    ...(threadId === undefined ? {} : { threadId }),
    ...(quietHoursEnabled === undefined ? {} : { enabled: quietHoursEnabled }),
    ...(quietHoursStart === undefined ? {} : { start: quietHoursStart }),
    ...(quietHoursEnd === undefined ? {} : { end: quietHoursEnd }),
  }
}

async function executeRequest(
  ctx: Context,
  operations: WorkspaceOperations,
  initOperations: InitOperations,
  taskOperations: TaskOperations,
  repositoryRemovals: RepositoryRemovalOperations,
  controller: PortfolioControllerOperations,
  repairRequests: { read(): Promise<RepairRequestState> },
  settleRepairRequest: ((input: SettleRepairRequestFromPanelInput) => Promise<RepairRequest>) | undefined,
  agent: Agent,
  request: WorkspaceCommandRequest,
  signal: AbortSignal,
): Promise<unknown> {
  switch (request.action) {
    case 'list':
      return await operations.list()
    case 'overview': {
      // The command fallback reads the same role-scoped overview the route
      // returns, so a base-only Host scopes the workbench view and its
      // Workspace list the same way and never shows another Session's data.
      return await readWorkspacePanelOverview({
        agent,
        sessionId: String(agent.id),
        operations,
        initOperations,
        taskOperations,
        signal,
      })
    }
    case 'inspect':
      return await operations.inspect({ path: request.path ?? '', agent, signal })
    case 'detect':
      return await operations.detectEntry({ path: request.path ?? '', agent, signal })
    case 'create':
      return await operations.create({
        path: request.path ?? '',
        agent,
        signal,
        ...(request.title === undefined ? {} : { title: request.title }),
        ...(request.binding === undefined ? {} : { binding: request.binding }),
      })
    case 'import':
      return await operations.importWorkspace({
        path: request.path ?? '',
        agent,
        signal,
        ...(request.title === undefined ? {} : { title: request.title }),
        ...(request.binding === undefined ? {} : { binding: request.binding }),
      })
    case 'enter':
      return await operations.enter({
        path: request.path ?? '',
        agent,
        signal,
        ...(request.takeover === undefined ? {} : { takeover: request.takeover }),
      })
    case 'release':
      return await operations.release({ path: request.path ?? '', agent, signal })
    case 'init-status':
      return await initOperations.status({
        agent,
        signal,
        ...(request.path === undefined ? {} : { path: request.path }),
      })
    case 'init-claim':
      return await initOperations.claimPrompt({
        agent,
        signal,
        ...(request.path === undefined ? {} : { path: request.path }),
      })
    case 'init-select':
      return await initOperations.selectFromPanel({
        agent,
        signal,
        range: request.range ?? 1,
        ...(request.path === undefined ? {} : { path: request.path }),
        ...(request.requirementSource === undefined ? {} : { requirementSource: request.requirementSource }),
      })
    case 'need-you':
      // The same role-scoped read the HTTP route uses: the controller gets its
      // cross-Workspace aggregate, a Domain Lead its tickets plus its open
      // major repair requests, every other role the empty result.
      return await readPanelNeedYou(ctx, operations, taskOperations, controller, repairRequests, agent, String(agent.id), signal)
    case 'answer-task':
      // The human 回答 control reuses the exact operation behind
      // `superagent_task answer`; it records the answer and returns the
      // needs-decision Task to pending. A controller row names its explicit
      // Workspace root; a bound Domain Lead lets the Session binding resolve it.
      return await taskOperations.answer({
        agent,
        feature: request.feature ?? '',
        task: request.task ?? '',
        answer: request.answer ?? '',
        ...(request.workspace === undefined ? {} : { workspace: request.workspace }),
        signal,
      })
    case 'finalise-ticket':
      // The draft group's 定稿 button: the exact TaskOperations.setExecution
      // path behind `superagent_task set_execution`; draft -> pending is the
      // only transition it adds, and a Host refusal is returned verbatim so
      // the row can show it inline.
      return await taskOperations.setExecution({
        agent,
        feature: request.feature ?? '',
        task: request.task ?? '',
        state: 'pending',
        ...(request.workspace === undefined ? {} : { workspace: request.workspace }),
        signal,
      })
    case 'cancel-ticket':
      // The draft group's 取消 button: the exact TaskOperations.cancel path
      // behind `superagent_task cancel`, including its non-empty-reason rule
      // and prerequisite-dropped cascade.
      return await taskOperations.cancel({
        agent,
        feature: request.feature ?? '',
        task: request.task ?? '',
        reason: request.reason ?? '',
        ...(request.workspace === undefined ? {} : { workspace: request.workspace }),
        signal,
      })
    case 'controller-session':
      return await controller.ensure({ agent, signal })
    case 'add-repositories':
      return await operations.addRepositories({
        agent,
        ...(request.path === undefined ? {} : { path: request.path }),
        repositories: request.repositories ?? [],
        signal,
      })
    case 'migrate':
      if (request.confirmed === true) {
        return await operations.migrateApply({
          agent,
          path: request.path ?? '',
          target: request.target ?? '',
          ...(request.title === undefined ? {} : { title: request.title }),
          ...(request.approvalToken === undefined ? {} : { approvalToken: request.approvalToken }),
          confirmed: true,
          signal,
        })
      }
      return await operations.migratePreview({
        agent,
        path: request.path ?? '',
        ...(request.target === undefined ? {} : { target: request.target }),
        ...(request.title === undefined ? {} : { title: request.title }),
        signal,
      })
    case 'remove-repository':
      return await repositoryRemovals.remove({ agent, repo: request.repo ?? '', signal })
    case 'run-requirement':
      return await controller.runRequirement({ agent, feature: request.feature ?? '', signal })
    case 'archive-feature':
      return await operations.archiveFeature({
        agent,
        feature: request.feature ?? '',
        ...(request.path === undefined ? {} : { path: request.path }),
        signal,
      })
    case 'unarchive-feature':
      return await operations.unarchiveFeature({
        agent,
        feature: request.feature ?? '',
        ...(request.path === undefined ? {} : { path: request.path }),
        signal,
      })
    case 'notify-status':
    case 'notify-on':
    case 'notify-off':
    case 'notify-workspace':
      return await executeNotifyCommand({ ctx, operations, agent, request })
    case 'notify-quiet-hours':
    case 'notify-quiet-hours-set':
      return await executeQuietHoursCommand({ ctx, operations, agent, request })
    case 'controller-feishu-binding-status':
    case 'controller-feishu-binding-bind':
    case 'controller-feishu-binding-unbind':
      return await executeControllerFeishuBindingCommand({ ctx, agent, request })
    case 'settle-repair-request': {
      // The panel's approve / reject control: the same settle write as the
      // superagent_repair settle action. It is a session command, so it is
      // always a human-issued invocation, never a model tool call.
      if (settleRepairRequest === undefined) {
        throw requestError('The repair-request settle path is not available in this Host.')
      }
      return await settleRepairRequest({
        requestId: request.requestId ?? '',
        status: request.status ?? '',
        resolution: request.resolution ?? '',
      })
    }
  }
}

/**
 * Run one panel notification command. The action is a session command, so the
 * Host records the human source itself (`by: 'human'`) and the Client never
 * supplies it; the target conversation always comes from the controller's
 * gateway-bot p2p binding inside `NotifyOperations`.
 */
async function executeNotifyCommand(input: {
  ctx: Context
  operations: WorkspaceOperations
  agent: Agent
  request: WorkspaceCommandRequest
}): Promise<unknown> {
  const { ctx, operations, agent, request } = input
  if (request.action === 'notify-status') {
    // The read payload is shared with the read route so both entries return
    // the same JSON structure and use the same durable-role admission.
    return await readPanelNotifyStatus(ctx, operations, agent, {
      workspace: request.workspace ?? '',
      ...(request.feature === undefined ? {} : { feature: request.feature }),
      ...(request.chatId === undefined ? {} : { chatId: request.chatId }),
      ...(request.threadId === undefined ? {} : { threadId: request.threadId }),
    })
  }
  const notify = notificationOperationsFor(ctx)
  const workspace = await authorizePanelNotifyWorkspace(operations, agent, request.workspace)
  const conversation = request.chatId === undefined
    ? undefined
    : { chatId: request.chatId, ...(request.threadId === undefined ? {} : { threadId: request.threadId }) }
  const sessionId = String(agent.id)
  if (request.action === 'notify-workspace') {
    return await notify.setWorkspaceSwitch({
      sessionId,
      workspace,
      enabled: request.enabled === true,
      by: 'human',
      ...(conversation === undefined ? {} : { conversation }),
      ...(agent.session.header.origin === undefined
        ? {}
        : { callerOrigin: agent.session.header.origin }),
    })
  }
  if (request.action === 'notify-on') {
    return await notify.on({
      sessionId,
      workspace,
      feature: request.feature ?? '',
      by: 'human',
      ...(conversation === undefined ? {} : { conversation }),
    })
  }
  return await notify.off({
    sessionId,
    workspace,
    feature: request.feature ?? '',
    ...(conversation === undefined ? {} : { conversation }),
  })
}

/**
 * Run one controller Feishu binding-management command
 * (controller-feishu-channel/03).  These actions exist only on the
 * `superagent-workspace` human command: no model-facing tool exposes them, and
 * the management layer additionally refuses a subagent-origin Session and any
 * Session that is not the current Portfolio Controller.  The dedicated-bot
 * profile / lark-cli command come from the plugin's validated Config; the
 * default store is the same Workbench-owned file ticket 01 seeded and the
 * notification runtime reads.
 * @param input - Host context, the acting Agent and the parsed request.
 * @returns the status payload, the persisted bind or the explicit unbind.
 */
async function executeControllerFeishuBindingCommand(input: {
  ctx: Context
  agent: Agent
  request: WorkspaceCommandRequest
}): Promise<unknown> {
  const { ctx, agent, request } = input
  const settings = controllerFeishuBindingHostSettings(ctx)
  const subprocess = ctx.get('subprocess')
  const management = createControllerFeishuBindingManagement({
    store: new ControllerFeishuBindingStore(),
    profile: settings.profile,
    ...(settings.command === undefined ? {} : { command: settings.command }),
    ...(subprocess === undefined ? {} : { subprocess }),
    controllerSessionId: async () => (await new PortfolioControllerStore().read()).controller?.sessionId,
  })
  const caller = {
    sessionId: String(agent.id),
    ...(agent.session.header.origin === undefined ? {} : { callerOrigin: agent.session.header.origin }),
  }
  try {
    if (request.action === 'controller-feishu-binding-status') return await management.status(caller)
    if (request.action === 'controller-feishu-binding-bind') {
      return await management.bind({ ...caller, chatId: request.chatId ?? '' })
    }
    return await management.unbind(caller)
  } catch (error) {
    // These two codes are part of the shared Workspace error contract; the
    // remaining binding failures stay readable plain text for the panel.
    if (error instanceof ControllerFeishuBindingError && error.code === 'not-main-session') {
      throw new WorkspaceOperationError('not-main-session', error.message)
    }
    if (error instanceof ControllerFeishuBindingError && error.code === 'invalid-request') {
      throw new WorkspaceOperationError('invalid-request', error.message)
    }
    throw error
  }
}

/**
 * Run one panel quiet-hours command (notify-ui/03). The setting is global and
 * lives in the plugin data directory, not in any Workspace or profile Config.
 * @param input - Host context, shared Workspace operations, the acting Agent and the request.
 * @returns the stored setting plus its `digestAt` (= end) for the form, and
 *   for a successful save the immediate recalculation summary when the policy
 *   service is running.
 */
async function executeQuietHoursCommand(input: {
  ctx: Context
  operations: WorkspaceOperations
  agent: Agent
  request: WorkspaceCommandRequest
}): Promise<unknown> {
  const { ctx, operations, agent, request } = input
  if (request.action === 'notify-quiet-hours') {
    // The read payload and the controller-only admission are shared with the
    // read route; the write below stays a session command.
    return await readPanelQuietHours(operations, agent)
  }
  await requirePanelQuietHoursController(operations, agent)
  const store = new NotificationQuietHoursStore()
  const settings = await store.save({
    enabled: request.enabled,
    start: request.start,
    end: request.end,
  })
  // notification-experience/05: the save takes effect on the running policy
  // at once. Re-judge every entry the old setting held so a message the new
  // window already allows leaves now and one still covered waits for the new
  // end, without waiting for the next scheduler tick. The policy queues this
  // behind any in-flight submit / tick and reports its own failures as a
  // readable `error` instead of throwing, so the saved setting still stands.
  const policy = typeof ctx.get === 'function'
    ? ctx.get(NOTIFY_POLICY_SERVICE_NAME) as NotificationPolicy | undefined
    : undefined
  const recalculated = policy === undefined || typeof policy.recalculate !== 'function'
    ? undefined
    : await policy.recalculate()
  return {
    action: 'quiet-hours-set',
    settings,
    digestAt: settings.end,
    stored: true,
    ...(recalculated === undefined
      ? {}
      : {
        recalculated: {
          sent: recalculated.sent.length,
          digests: recalculated.digests.length,
          pending: recalculated.pending,
          ...(recalculated.error === undefined ? {} : { error: recalculated.error }),
        },
      }),
    message: `Quiet hours saved: ${settings.enabled ? 'enabled' : 'disabled'}, `
      + `${settings.start}–${settings.end}; held notifications were recalculated immediately.`,
  }
}

/**
 * Register the panel's session command for the plugin's lifetime.
 * @param ctx - Host context carrying commands.
 * @param operations - shared Workspace operations.
 * @param initOperations - shared initialization operations.
 * @param taskOperations - shared Task operations for the read-only need-you query.
 * @param repositoryRemovals - shared guarded repository removal operations.
 * @param controller - shared Portfolio Controller operations for the panel entry.
 */
export function registerWorkspaceCommand(
  ctx: Context,
  operations: WorkspaceOperations,
  initOperations: InitOperations,
  taskOperations: TaskOperations,
  repositoryRemovals: RepositoryRemovalOperations,
  controller: PortfolioControllerOperations,
  repairRequests: { read(): Promise<RepairRequestState> },
  settleRepairRequest?: (input: SettleRepairRequestFromPanelInput) => Promise<RepairRequest>,
): void {
  ctx.commands.register({
    name: WORKSPACE_COMMAND_NAME,
    description: localizeHostText(ctx, 'Inspect, create, import, enter, release, or add repositories to Superagent Workspaces, detect the shape of a Workspace entry path with a suggested action, preview a migration from an old Workbench directory (read-only), read / change a feature\'s Feishu notification switch or a Workspace\'s notification master switch, set the global quiet-hours window, or view, bind, or unbind the Portfolio Controller\'s Feishu private-chat binding', WORKSPACE_COMMAND_DESCRIPTION_ZH),
    input: { hint: '<json>' },
    handler: async (invocation): Promise<CommandResult> => {
      try {
        const request = parseWorkspaceCommandInput(invocation.rawInput)
        const value = await executeRequest(
          ctx,
          operations,
          initOperations,
          taskOperations,
          repositoryRemovals,
          controller,
          repairRequests,
          settleRepairRequest,
          invocation.agent,
          request,
          invocation.signal,
        )
        return { kind: 'success', text: JSON.stringify(value) }
      } catch (error) {
        return {
          kind: 'error',
          text: error instanceof WorkspaceOperationError || error instanceof RepositoryAddError
            || error instanceof RepositoryRemovalError
            ? encodeWorkspaceCommandError(error.code, error.message)
            : error instanceof Error ? error.message : String(error),
        }
      }
    },
  })
}
