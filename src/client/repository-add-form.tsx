/**
 * Bulk repository-add form for a bound Workspace.
 *
 * One submit carries every row (type, URL or local path, branch, slot). The
 * Host clones the sources and rewrites the repository table all-or-nothing, so
 * a failed submit shows the Host error and leaves no half-added repository.
 */

import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { RepositoryKind } from '../repository-state-contract.js'
import type { RepositoryAddRequest } from '../repository-add-contract.js'
import { WorkspaceClientError, readAddedRepositories } from './api.js'
import type { WorkspaceRequest } from './api.js'
import type { Translator } from './types.js'

/** One repository type in the shared group order, with its localized copy keys. */
export interface RepositoryTypeGroup {
  readonly kind: RepositoryKind
  readonly labelKey: string
  readonly hintKey: string
}

/**
 * The three repository types in display order. The repository worktree
 * section and the add form's type select both read this list so the labels
 * and their purpose explanations stay in one place.
 */
export const REPOSITORY_TYPE_GROUPS: readonly RepositoryTypeGroup[] = [
  { kind: 'dev', labelKey: 'environment.group.dev', hintKey: 'repository.group.devHint' },
  { kind: 'contract', labelKey: 'environment.group.contract', hintKey: 'repository.group.contractHint' },
  { kind: 'reference', labelKey: 'environment.group.reference', hintKey: 'repository.group.referenceHint' },
]

export interface RepositoryAddFormProps {
  sessionId: string
  workspaceRoot: string
  run: (sessionId: string | undefined, request: WorkspaceRequest) => Promise<unknown>
  t: Translator
  /** Called after a successful bulk add so the panel can refresh its reads. */
  onAdded?: () => void | Promise<void>
}

interface RowDraft {
  id: number
  type: RepositoryKind
  source: string
  branch: string
  slot: string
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

function emptyRow(id: number): RowDraft {
  return { id, type: 'dev', source: '', branch: '', slot: '' }
}

function hostErrorText(caught: unknown, t: Translator): string {
  if (caught instanceof WorkspaceClientError && caught.hostCode !== undefined) {
    return t(`error.host.${caught.hostCode}`, { message: caught.message })
  }
  return caught instanceof Error ? caught.message : String(caught)
}

/**
 * Render the collapsible bulk repository-add form.
 * @param props - bound Session, Workspace root, Host command runner, translator.
 * @returns the form block.
 */
export function RepositoryAddForm({
  sessionId,
  workspaceRoot,
  run,
  t,
  onAdded,
}: RepositoryAddFormProps): ReactNode {
  const [open, setOpen] = useState(false)
  const [rows, setRows] = useState<RowDraft[]>(() => [emptyRow(1)])
  const [nextId, setNextId] = useState(2)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const [notice, setNotice] = useState<string | undefined>()

  // Switching to another Workspace card starts from one clean empty row.
  useEffect(() => {
    setOpen(false)
    setRows([emptyRow(1)])
    setNextId(2)
    setError(undefined)
    setNotice(undefined)
  }, [workspaceRoot])

  const updateRow = useCallback((id: number, patch: Partial<RowDraft>): void => {
    setRows(current => current.map(row => (row.id === id ? { ...row, ...patch } : row)))
  }, [])

  const addRow = useCallback((): void => {
    setRows(current => [...current, emptyRow(nextId)])
    setNextId(current => current + 1)
  }, [nextId])

  const removeRow = useCallback((id: number): void => {
    setRows(current => (current.length <= 1 ? current : current.filter(row => row.id !== id)))
  }, [])

  const submit = async (): Promise<void> => {
    const filled = rows.filter(row => row.source.trim() !== '')
    if (filled.length === 0) {
      setError(t('repoAdd.error.sourceRequired'))
      return
    }
    const repositories: RepositoryAddRequest[] = filled.map((row) => {
      const branch = row.branch.trim()
      const slot = row.slot.trim()
      return {
        type: row.type,
        source: row.source.trim(),
        ...(branch === '' ? {} : { branch }),
        ...(slot === '' ? {} : { slot }),
      }
    })
    setBusy(true)
    setError(undefined)
    setNotice(undefined)
    try {
      const value = await run(sessionId, {
        action: 'add-repositories',
        path: workspaceRoot,
        repositories,
      })
      const added = readAddedRepositories(value)
      setRows([emptyRow(1)])
      setNextId(2)
      setOpen(false)
      setNotice(t('repoAdd.added', {
        count: added.length,
        slots: added.map(repository => repository.slot).join(', '),
      }))
      await onAdded?.()
    } catch (caught) {
      setError(hostErrorText(caught, t))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section
      data-repo-add
      data-repo-add-root={workspaceRoot}
      style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--dsw-alias-border-l2)' }}
    >
      {!open
        ? (
          <button
            type="button"
            data-repo-add-open
            disabled={busy}
            onClick={() => {
              setError(undefined)
              setNotice(undefined)
              setOpen(true)
            }}
            style={secondaryButton}
          >
            {t('repoAdd.open')}
          </button>
        )
        : (
          <form
            data-repo-add-form
            onSubmit={(event) => {
              event.preventDefault()
              void submit()
            }}
          >
            <div style={{ fontWeight: 600, marginBottom: 2 }}>{t('repoAdd.title')}</div>
            <div style={{ color: labelSecondary, fontSize: 11.5, marginBottom: 6 }}>{t('repoAdd.hint')}</div>
            {rows.map((row, index) => (
              <div
                key={row.id}
                data-repo-add-row
                style={{ marginBottom: 8, padding: 6, border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
              >
                <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 4 }}>
                  <span style={{ fontSize: 11.5, color: labelSecondary }}>
                    {t('repoAdd.rowLabel', { index: index + 1 })}
                  </span>
                  {rows.length > 1
                    ? (
                      <button
                        type="button"
                        data-repo-add-remove
                        aria-label={t('repoAdd.removeAria', { index: index + 1 })}
                        disabled={busy}
                        onClick={() => removeRow(row.id)}
                        style={quietButton}
                      >
                        {t('repoAdd.removeRow')}
                      </button>
                    )
                    : null}
                </div>
                <label style={{ display: 'block', marginBottom: 4 }}>
                  <span style={{ display: 'block', fontSize: 11.5, color: labelSecondary }}>
                    {t('repoAdd.typeLabel')}
                  </span>
                  <select
                    data-repo-add-type
                    aria-label={t('repoAdd.typeAria', { index: index + 1 })}
                    value={row.type}
                    onChange={event => updateRow(row.id, { type: event.target.value as RepositoryKind })}
                    style={inputStyle}
                  >
                    {REPOSITORY_TYPE_GROUPS.map(group => (
                      <option key={group.kind} value={group.kind}>
                        {`${t(group.labelKey)}: ${t(group.hintKey)}`}
                      </option>
                    ))}
                  </select>
                </label>
                <label style={{ display: 'block', marginBottom: 4 }}>
                  <span style={{ display: 'block', fontSize: 11.5, color: labelSecondary }}>
                    {t('repoAdd.sourceLabel')}
                  </span>
                  <input
                    data-repo-add-source
                    aria-label={t('repoAdd.sourceAria', { index: index + 1 })}
                    value={row.source}
                    onChange={event => updateRow(row.id, { source: event.target.value })}
                    placeholder={t('repoAdd.sourcePlaceholder')}
                    style={inputStyle}
                  />
                </label>
                <label style={{ display: 'block', marginBottom: 4 }}>
                  <span style={{ display: 'block', fontSize: 11.5, color: labelSecondary }}>
                    {t('repoAdd.branchLabel')}
                  </span>
                  <input
                    data-repo-add-branch
                    aria-label={t('repoAdd.branchAria', { index: index + 1 })}
                    value={row.branch}
                    onChange={event => updateRow(row.id, { branch: event.target.value })}
                    placeholder={t('repoAdd.branchPlaceholder')}
                    style={inputStyle}
                  />
                </label>
                <label style={{ display: 'block' }}>
                  <span style={{ display: 'block', fontSize: 11.5, color: labelSecondary }}>
                    {t('repoAdd.slotLabel')}
                  </span>
                  <input
                    data-repo-add-slot
                    aria-label={t('repoAdd.slotAria', { index: index + 1 })}
                    value={row.slot}
                    onChange={event => updateRow(row.id, { slot: event.target.value })}
                    placeholder={t('repoAdd.slotPlaceholder')}
                    style={inputStyle}
                  />
                </label>
              </div>
            ))}
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
              <button
                type="button"
                data-repo-add-add-row
                disabled={busy}
                onClick={addRow}
                style={quietButton}
              >
                {t('repoAdd.addRow')}
              </button>
              <button
                type="submit"
                data-repo-add-submit
                disabled={busy}
                style={secondaryButton}
              >
                {busy ? t('repoAdd.submitting') : t('repoAdd.submit')}
              </button>
              <button
                type="button"
                data-repo-add-cancel
                disabled={busy}
                onClick={() => setOpen(false)}
                style={quietButton}
              >
                {t('repoAdd.cancel')}
              </button>
            </div>
          </form>
        )}
      {notice === undefined
        ? null
        : <div data-repo-add-notice style={{ color: labelSecondary, fontSize: 12, overflowWrap: 'anywhere' }}>{notice}</div>}
      {error === undefined
        ? null
        : (
          <div
            role="alert"
            data-repo-add-error
            style={{ color: danger, fontSize: 12, overflowWrap: 'anywhere' }}
          >
            {error}
          </div>
        )}
    </section>
  )
}
