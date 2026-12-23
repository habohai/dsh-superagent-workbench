import { createElement, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { needYouKind } from './api.js'
import type { CancelTicketRequest, FinaliseTicketRequest, NeedYouOwner, NeedYouTaskRow, WorkspaceRequest } from './api.js'
import type { Translator } from './types.js'

/**
 * Client-side helpers for the human action controls on "Needs you" rows.
 *
 * The 回答 control is the needs-decision human ticket action. It asks the
 * Host's `answer-task` Workspace command action, whose handler calls the same
 * `TaskOperations.answer` path as the model-facing `superagent_task` answer
 * action. This module only decides which rows own the control and builds the
 * request; it never records an answer itself.
 */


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

/**
 * In-row action controls for the "Needs you" rows of the panel.
 *
 * This module owns the approve / reject control for one major repair-request
 * row: the row starts with the two buttons, choosing one opens a resolution
 * form, and submitting sends the accepted / rejected decision plus the
 * resolution to the Host command that runs the same settle write as the
 * `superagent_repair` `settle` action. Everything a person needs — the
 * resolution prompt, the inline empty-resolution refusal and a readable Host
 * error — stays inside the row.
 *
 * The file uses `createElement` instead of JSX so it can stay the `.ts` module
 * the task names.
 */


/** The two panel decisions for a major repair request. */
export type RepairRequestDecision = 'accepted' | 'rejected'

/** Props of one major repair-request row's approve / reject control. */
export interface RepairRequestActionsProps {
  /** The need-you row; for a repair request its id is the repair-request id. */
  task: NeedYouTaskRow
  /** Panel translator (the zh / en dictionaries in messages.ts). */
  t: Translator
  /**
   * Send one decision to the Host. The promise resolves once the request is
   * settled and the row has been dropped; a rejection carries the readable
   * Host error that is shown inline.
   */
  onSettle: (decision: RepairRequestDecision, resolution: string) => Promise<void>
}

const actionButton: CSSProperties = {
  padding: '4px 8px',
  color: 'var(--dsw-alias-label-primary)',
  background: 'var(--dsw-alias-bg-layer-3)',
  border: '1px solid var(--dsw-alias-border-l2)',
  borderRadius: 4,
}
const quietButton: CSSProperties = {
  padding: '4px 8px',
  color: 'var(--dsw-alias-label-secondary)',
  background: 'transparent',
  border: '1px solid var(--dsw-alias-border-l2)',
  borderRadius: 4,
}
const danger = 'var(--dsw-alias-label-danger)'
const labelSecondary = 'var(--dsw-alias-label-secondary)'
const labelPrimary = 'var(--dsw-alias-label-primary)'

/**
 * The approve / reject control of one major repair-request need-you row.
 *
 * The initial state shows both buttons. Choosing one swaps them for a
 * resolution form bound to the chosen decision. Submitting with an empty
 * (or whitespace) resolution shows the local inline refusal and never calls
 * the Host. While a submit is in flight every control is disabled and a
 * second submit is refused, so the same request can never be settled twice;
 * a Host failure keeps the row, re-enables the control and shows the Host's
 * message inline.
 * @param props - the row, the translator and the Host settle callback.
 * @returns the row's control.
 */
export function RepairRequestActions({ task, t, onSettle }: RepairRequestActionsProps): ReactNode {
  const [decision, setDecision] = useState<RepairRequestDecision | undefined>()
  const [resolution, setResolution] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>()
  // The ref guards the very same tick: state alone only disables the button
  // after React has re-rendered, so two synthetic clicks in one tick could
  // otherwise both enter submit.
  const inFlight = useRef(false)

  const submit = async (): Promise<void> => {
    if (decision === undefined || busy || inFlight.current) return
    const note = resolution.trim()
    if (note === '') {
      setError(t('needYou.repair.emptyResolution'))
      return
    }
    inFlight.current = true
    setBusy(true)
    setError(undefined)
    try {
      await onSettle(decision, note)
      // The row is normally gone after a successful settle; reset in case a
      // caller keeps it mounted (for example after an older Host response).
      setDecision(undefined)
      setResolution('')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  if (decision === undefined) {
    return createElement(
      'div',
      {
        'data-need-you-repair-actions': task.id,
        style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' },
      } as Record<string, unknown>,
      createElement(
        'button',
        {
          type: 'button',
          'data-need-you-repair-approve': task.id,
          'aria-label': t('needYou.repair.approveAria', { title: task.title }),
          onClick: () => {
            setDecision('accepted')
            setError(undefined)
          },
          style: actionButton,
        } as Record<string, unknown>,
        t('needYou.repair.approve'),
      ),
      createElement(
        'button',
        {
          type: 'button',
          'data-need-you-repair-reject': task.id,
          'aria-label': t('needYou.repair.rejectAria', { title: task.title }),
          onClick: () => {
            setDecision('rejected')
            setError(undefined)
          },
          style: actionButton,
        } as Record<string, unknown>,
        t('needYou.repair.reject'),
      ),
    )
  }

  const action = decision === 'accepted' ? t('needYou.repair.approve') : t('needYou.repair.reject')
  return createElement(
    'div',
    {
      'data-need-you-repair-form': task.id,
      role: 'group',
      'aria-label': t('needYou.repair.formAria', { title: task.title }),
      style: { display: 'flex', flexDirection: 'column', gap: 6, flexBasis: '100%' },
    } as Record<string, unknown>,
    createElement(
      'label',
      { style: { display: 'flex', flexDirection: 'column', gap: 3, fontSize: 12 } },
      createElement('span', null, t('needYou.repair.resolutionLabel')),
      createElement('textarea', {
        'data-need-you-repair-resolution': task.id,
        'aria-label': t('needYou.repair.resolutionAria', { title: task.title }),
        value: resolution,
        rows: 2,
        disabled: busy,
        placeholder: t('needYou.repair.resolutionPlaceholder'),
        onChange: (event: { target: { value: string } }) => { setResolution(event.target.value) },
        style: {
          width: '100%',
          boxSizing: 'border-box',
          padding: '5px 7px',
          color: labelPrimary,
          background: 'var(--dsw-alias-bg-layer-2)',
          border: '1px solid var(--dsw-alias-border-l2)',
          borderRadius: 4,
          resize: 'vertical',
        },
      } as Record<string, unknown>),
    ),
    error === undefined
      ? null
      : createElement(
        'div',
        {
          role: 'alert',
          'data-need-you-repair-error': task.id,
          style: { color: danger, fontSize: 12, overflowWrap: 'anywhere' },
        } as Record<string, unknown>,
        error,
      ),
    createElement(
      'div',
      { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
      createElement(
        'button',
        {
          type: 'button',
          'data-need-you-repair-submit': task.id,
          'aria-label': decision === 'accepted'
            ? t('needYou.repair.submitApprove')
            : t('needYou.repair.submitReject'),
          disabled: busy,
          onClick: () => { void submit() },
          style: actionButton,
        } as Record<string, unknown>,
        busy
          ? t('needYou.repair.submitting')
          : decision === 'accepted'
            ? t('needYou.repair.submitApprove')
            : t('needYou.repair.submitReject'),
      ),
      createElement(
        'button',
        {
          type: 'button',
          'data-need-you-repair-cancel': task.id,
          disabled: busy,
          onClick: () => {
            setDecision(undefined)
            setResolution('')
            setError(undefined)
          },
          style: quietButton,
        } as Record<string, unknown>,
        t('needYou.repair.cancel'),
      ),
      createElement('span', { style: { fontSize: 11.5, color: labelSecondary } }, action),
    ),
  )

}

/* --------------------------------------------------------------------------
 * Draft ticket actions: 定稿 / 调整 / 取消
 *
 * Every draft row of both the ticket-progress board and the run activity gets
 * the same three controls. 定稿 sends the Host's `finalise-ticket` Workspace
 * command (the TaskOperations.setExecution(..., 'pending') path); 取消 first
 * opens an inline required-reason form and sends `cancel-ticket` (the
 * TaskOperations.cancel path); 调整 shows the ticket file path. A Host error
 * is shown inside the row, never swallowed.
 * ------------------------------------------------------------------------ */

/** Where one draft ticket lives; the header of every draft-ticket request. */
export interface DraftTicketTarget {
  /** Feature directory name under `.scratch/`. */
  feature: string
  /** Ticket id `<feature>/<NN>`. */
  task: string
  /** Explicit Workspace root; absent for a bound Domain Lead row. */
  workspace?: string
}

/**
 * The readable ticket file path for a draft row. The Host projection carries
 * no file name (only the number), so the path names the number prefix; the
 * `*.md` glob matches the ticket's slugged file.
 * @param feature - the feature directory name.
 * @param number - the ticket number as written in the ticket (`06`).
 * @returns the path to open in the Workspace.
 */
export function draftTicketPath(feature: string, number: string): string {
  return `.scratch/${feature}/issues/${number}-*.md`
}

/**
 * Build the `superagent-workspace` request for one draft ticket's 定稿.
 * @param input - the ticket and its Workspace.
 * @returns the request sent through the Workspace command bridge.
 */
export function finaliseTicketRequest(input: DraftTicketTarget): FinaliseTicketRequest {
  const workspace = typeof input.workspace === 'string' ? input.workspace.trim() : ''
  return {
    action: 'finalise-ticket',
    feature: input.feature,
    task: input.task,
    ...(workspace === '' ? {} : { workspace }),
  }
}

/** Input for building the 取消 request; the reason is mandatory. */
export interface CancelTicketInput extends DraftTicketTarget {
  /** Why the human decided not to build this ticket. */
  reason: string
}

/**
 * Build the `superagent-workspace` request for one draft ticket's 取消.
 * @param input - the ticket, its Workspace and the typed reason.
 * @returns the request sent through the Workspace command bridge.
 */
export function cancelTicketRequest(input: CancelTicketInput): CancelTicketRequest {
  const workspace = typeof input.workspace === 'string' ? input.workspace.trim() : ''
  return {
    action: 'cancel-ticket',
    feature: input.feature,
    task: input.task,
    reason: input.reason,
    ...(workspace === '' ? {} : { workspace }),
  }
}

/** Props of one draft ticket row's 定稿 / 调整 / 取消 controls. */
export interface TicketDraftActionsProps {
  /** Ticket id `<feature>/<NN>`; also the key of the control's inline state. */
  ticketId: string
  feature: string
  /** Ticket number as written in the ticket (`06`). */
  number: string
  title: string
  t: Translator
  /** Send the Host 定稿 command; a rejection is shown in the row. */
  onFinalise: () => Promise<void>
  /** Send the Host 取消 command with the typed reason; a rejection is shown in the row. */
  onCancel: (reason: string) => Promise<void>
}

/** The two buttons' shared look inside a draft row. */
const draftButton: CSSProperties = {
  padding: '3px 8px',
  fontSize: 12,
  color: 'var(--dsw-alias-label-primary)',
  background: 'var(--dsw-alias-bg-layer-3)',
  border: '1px solid var(--dsw-alias-border-l2)',
  borderRadius: 4,
}

const draftRow: CSSProperties = {
  display: 'flex',
  gap: 6,
  alignItems: 'center',
  flexWrap: 'wrap',
  marginTop: 4,
}

const draftInlineText: CSSProperties = {
  fontSize: 11.5,
  color: 'var(--dsw-alias-label-secondary)',
  overflowWrap: 'anywhere',
}

/**
 * One draft ticket row's real operations: 定稿, 调整 and 取消.
 *
 * 定稿 sends the Host finalise command at once and shows the Host error
 * inline on failure. 取消 opens an inline form and refuses an empty or
 * whitespace reason locally without calling the Host; submitting sends the
 * reason through `onCancel`, disables every control while in flight and puts
 * the Host error inline on rejection. 调整 toggles the ticket's file path and
 * the edit / tell-the-DL hint. The row resets its local state when the ticket
 * leaves the draft group (the parent re-reads and stops rendering it).
 * @param props - the ticket, the translator and the two Host callbacks.
 * @returns the row's control.
 */
export function TicketDraftActions(props: TicketDraftActionsProps): ReactNode {
  const { ticketId, feature, number, title, t, onFinalise, onCancel } = props
  const [mode, setMode] = useState<'idle' | 'adjust' | 'cancel'>('idle')
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState<'finalise' | 'cancel' | undefined>()
  const [error, setError] = useState<string | undefined>()
  // The ref guards the very same tick: state alone only disables the button
  // after React has re-rendered, so two synthetic clicks could both enter.
  const inFlight = useRef(false)

  const finalise = async (): Promise<void> => {
    if (busy !== undefined || inFlight.current) return
    inFlight.current = true
    setBusy('finalise')
    setError(undefined)
    try {
      await onFinalise()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      inFlight.current = false
      setBusy(undefined)
    }
  }

  const submitCancel = async (): Promise<void> => {
    if (busy !== undefined || inFlight.current) return
    const note = reason.trim()
    if (note === '') {
      setError(t('ticketDraft.cancelReasonRequired'))
      return
    }
    inFlight.current = true
    setBusy('cancel')
    setError(undefined)
    try {
      await onCancel(note)
      setMode('idle')
      setReason('')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      inFlight.current = false
      setBusy(undefined)
    }
  }

  const errorBlock = error === undefined
    ? null
    : createElement(
      'div',
      {
        role: 'alert',
        'data-ticket-draft-error': ticketId,
        style: { color: danger, fontSize: 12, overflowWrap: 'anywhere' },
      } as Record<string, unknown>,
      error,
    )

  if (mode === 'cancel') {
    return createElement(
      'div',
      {
        'data-ticket-draft-actions': ticketId,
        style: { display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 },
      } as Record<string, unknown>,
      createElement(
        'div',
        {
          role: 'group',
          'data-ticket-draft-cancel-form': ticketId,
          'aria-label': t('ticketDraft.cancelFormAria', { title }),
          style: { display: 'flex', flexDirection: 'column', gap: 4 },
        } as Record<string, unknown>,
        createElement(
          'label',
          { style: { display: 'flex', flexDirection: 'column', gap: 3, fontSize: 12 } },
          createElement('span', null, t('ticketDraft.cancelReasonLabel')),
          createElement('textarea', {
            'data-ticket-draft-cancel-reason': ticketId,
            'aria-label': t('ticketDraft.cancelReasonAria', { title }),
            value: reason,
            rows: 2,
            disabled: busy !== undefined,
            placeholder: t('ticketDraft.cancelReasonPlaceholder'),
            onChange: (event: { target: { value: string } }) => {
              setReason(event.target.value)
              setError(undefined)
            },
            style: {
              width: '100%',
              boxSizing: 'border-box',
              padding: '5px 7px',
              color: labelPrimary,
              background: 'var(--dsw-alias-bg-layer-2)',
              border: '1px solid var(--dsw-alias-border-l2)',
              borderRadius: 4,
              resize: 'vertical',
            },
          } as Record<string, unknown>),
        ),
        createElement(
          'div',
          { style: draftRow },
          createElement(
            'button',
            {
              type: 'button',
              'data-ticket-draft-cancel-submit': ticketId,
              disabled: busy !== undefined,
              onClick: () => { void submitCancel() },
              style: draftButton,
            } as Record<string, unknown>,
            busy === 'cancel' ? t('ticketDraft.cancelSubmitting') : t('ticketDraft.cancelSubmit'),
          ),
          createElement(
            'button',
            {
              type: 'button',
              'data-ticket-draft-cancel-abort': ticketId,
              disabled: busy !== undefined,
              onClick: () => {
                setMode('idle')
                setReason('')
                setError(undefined)
              },
              style: draftButton,
            } as Record<string, unknown>,
            t('ticketDraft.cancelAbort'),
          ),
        ),
      ),
      errorBlock,
    )
  }

  return createElement(
    'div',
    {
      'data-ticket-draft-actions': ticketId,
      style: { display: 'flex', flexDirection: 'column', gap: 2, marginTop: 4 },
    } as Record<string, unknown>,
    createElement(
      'div',
      { style: draftRow },
      createElement(
        'button',
        {
          type: 'button',
          'data-ticket-draft-finalise': ticketId,
          'aria-label': t('ticketDraft.finaliseAria', { ticket: ticketId }),
          disabled: busy !== undefined,
          onClick: () => { void finalise() },
          style: draftButton,
        } as Record<string, unknown>,
        busy === 'finalise' ? t('ticketDraft.finalising') : t('ticketDraft.finalise'),
      ),
      createElement(
        'button',
        {
          type: 'button',
          'data-ticket-draft-adjust': ticketId,
          'aria-label': t('ticketDraft.adjustAria', { ticket: ticketId }),
          'aria-expanded': mode === 'adjust',
          disabled: busy !== undefined,
          onClick: () => {
            setMode(current => current === 'adjust' ? 'idle' : 'adjust')
            setError(undefined)
          },
          style: draftButton,
        } as Record<string, unknown>,
        t('ticketDraft.adjust'),
      ),
      createElement(
        'button',
        {
          type: 'button',
          'data-ticket-draft-cancel': ticketId,
          'aria-label': t('ticketDraft.cancelAria', { ticket: ticketId }),
          disabled: busy !== undefined,
          onClick: () => {
            setMode('cancel')
            setError(undefined)
          },
          style: draftButton,
        } as Record<string, unknown>,
        t('ticketDraft.cancel'),
      ),
    ),
    errorBlock,
    mode === 'adjust'
      ? createElement(
        'div',
        {
          'data-ticket-draft-adjust-panel': ticketId,
          style: { display: 'flex', flexDirection: 'column', gap: 2 },
        } as Record<string, unknown>,
        createElement(
          'code',
          {
            'data-ticket-draft-path': ticketId,
            style: {
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              fontSize: 11.5,
              overflowWrap: 'anywhere',
              color: labelPrimary,
              userSelect: 'all',
            },
          } as Record<string, unknown>,
          draftTicketPath(feature, number),
        ),
        createElement(
          'div',
          { 'data-ticket-draft-adjust-hint': ticketId, style: draftInlineText } as Record<string, unknown>,
          t('ticketDraft.adjustHint'),
        ),
      )
      : null,
  )
}
