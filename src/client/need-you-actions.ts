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

import { createElement, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import type { NeedYouTaskRow } from './api.js'
import type { Translator } from './types.js'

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
