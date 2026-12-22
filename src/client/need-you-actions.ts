/**
 * Client-side helpers for the human action controls on "Needs you" rows.
 *
 * The 回答 control is the needs-decision human ticket action. It asks the
 * Host's `answer-task` Workspace command action, whose handler calls the same
 * `TaskOperations.answer` path as the model-facing `superagent_task` answer
 * action. This module only decides which rows own the control and builds the
 * request; it never records an answer itself.
 */

import { needYouKind } from './api.js'
import type { NeedYouOwner, NeedYouTaskRow, WorkspaceRequest } from './api.js'

/**
 * Which rows own the 回答 control: only a human-owned needs-decision ticket.
 * A derived row, another owner, or another kind renders no answer control.
 * `owner` and `rowKind` are the values the panel already resolved (an older
 * Host's missing fields keep the panel's documented fallbacks).
 * @param task - the need-you row.
 * @param owner - the resolved owner of the row.
 * @param rowKind - whether the row is a real ticket or derived run state.
 * @returns true when the row carries the 回答 control.
 */
export function needYouAnswerAvailable(
  task: NeedYouTaskRow,
  owner: NeedYouOwner,
  rowKind: 'derived' | 'ticket',
): boolean {
  return owner === 'human' && rowKind === 'ticket' && needYouKind(task) === 'needs-decision'
}

/**
 * Stable key of one answer control's local UI state. A controller row can use
 * the same ticket id in two Workspaces, so the Workspace root is part of it.
 * @param task - the need-you row.
 * @param fallbackWorkspace - the need-you read's Workspace root (a Domain Lead
 *   read has no per-row root).
 * @returns the key for this row's open / draft / error state.
 */
export function needYouAnswerKey(task: NeedYouTaskRow, fallbackWorkspace: string): string {
  const workspace = task.workspace !== undefined && task.workspace !== ''
    ? task.workspace
    : fallbackWorkspace
  return `${workspace}\u0000${task.id}`
}

/**
 * The answer-control state keys present in one need-you read. Used to prune
 * modal state for rows the Host no longer reports.
 * @param tasks - the rows of the need-you read.
 * @param fallbackWorkspace - the read's Workspace root.
 * @returns the keys of all answerable-looking rows in the read.
 */
export function needYouAnswerKeys(
  tasks: readonly NeedYouTaskRow[],
  fallbackWorkspace: string,
): Set<string> {
  return new Set(tasks.map(task => needYouAnswerKey(task, fallbackWorkspace)))
}

/** Input for building the 回答 request. */
export interface NeedYouAnswerInput {
  task: NeedYouTaskRow
  /** The human answer text. The Host validates and records it. */
  answer: string
  /**
   * Explicit Workspace root for a controller row; absent on a bound Domain
   * Lead row (its bound Session resolves the root).
   */
  workspace?: string
}

/**
 * Build the `superagent-workspace` command request for one human answer.
 * The fields are exactly the ones the Host's `answer-task` action forwards to
 * `TaskOperations.answer`: feature, ticket id, answer text, and (for the
 * cross-Workspace controller) the explicit Workspace root.
 * @param input - the ticket, the typed answer, and its Workspace.
 * @returns the request to send through the Workspace command bridge.
 */
export function answerNeedYouTaskRequest(input: NeedYouAnswerInput): WorkspaceRequest {
  const workspace = typeof input.workspace === 'string' ? input.workspace.trim() : ''
  return {
    action: 'answer-task',
    feature: input.task.feature,
    task: input.task.id,
    answer: input.answer,
    ...(workspace === '' ? {} : { workspace }),
  }
}
