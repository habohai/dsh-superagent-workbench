/**
 * Right-sidebar panel body: Workspace create/import/enter entries plus the
 * fixed initialization-range form and its prompt lifecycle.
 *
 * The panel only renders returned facts and explicit user input. It never
 * reads the filesystem, asks Agent questions, or invents a default range.
 */

import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { INIT_RANGES, initRangeDefinition, initRangeOptionLabel } from '../init-contract.js'
import type { InitRange, InitStatusResult } from '../init-contract.js'
import { readInitClaim, readInitSelect, readInitStatus, readWorkspaceList } from './api.js'
import type { WorkspaceRequest, WorkspaceSummary } from './api.js'

export interface WorkspacePanelProps {
  sessionId?: string
  run: (sessionId: string | undefined, request: WorkspaceRequest) => Promise<unknown>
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

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Render the Workspace entry and initialization panel.
 * @param props - session scope and the command runner supplied by the Client entry.
 * @returns the panel content.
 */
export function WorkspacePanel({ sessionId, run }: WorkspacePanelProps): ReactNode {
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const [busy, setBusy] = useState<string | undefined>()
  const [path, setPath] = useState('')
  const [title, setTitle] = useState('')
  const [initTarget, setInitTarget] = useState<string | undefined>()
  const [initState, setInitState] = useState<InitStatusResult | undefined>()
  const [formOpen, setFormOpen] = useState(false)
  const [selectedRange, setSelectedRange] = useState<InitRange | undefined>()
  const [requirementSource, setRequirementSource] = useState('')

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

  const refresh = useCallback(async () => {
    if (sessionId === undefined || sessionId === '') {
      setLoaded(true)
      return
    }
    try {
      const result = await run(sessionId, { action: 'list' })
      const listed = readWorkspaceList(result)
      setWorkspaces(listed)
      setError(undefined)
      const active = listed.find(workspace => workspace.mainSessionId === sessionId)
      const target = initTarget !== undefined && listed.some(workspace => workspace.root === initTarget)
        ? initTarget
        : active?.root
      if (target === undefined) {
        setInitState(undefined)
        return
      }
      try {
        const statusValue = await run(sessionId, { action: 'init-status', path: target })
        const status = readInitStatus(statusValue)
        setInitState(status)
        if (initTarget === undefined && status.found && status.init?.autoPrompt === true) {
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
        }
      } catch {
        // Initialization UI is optional for the Workspace entry flow; an older
        // Host composition without the init command must not break the panel.
      }
    } catch (caught) {
      setError(messageOf(caught))
    } finally {
      setLoaded(true)
    }
  }, [initTarget, openForm, run, sessionId])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const perform = async (key: string, request: WorkspaceRequest): Promise<void> => {
    setBusy(key)
    setError(undefined)
    try {
      await run(sessionId, request)
      setInitTarget(undefined)
      await refresh()
    } catch (caught) {
      setError(messageOf(caught))
    } finally {
      setBusy(undefined)
    }
  }

  const submitNew = (action: 'create' | 'import'): void => {
    const target = path.trim()
    if (target === '') {
      setError('Workspace path is required.')
      return
    }
    const displayTitle = title.trim()
    void perform(action, {
      action,
      path: target,
      ...(displayTitle === '' ? {} : { title: displayTitle }),
    })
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
      openForm()
    } catch (caught) {
      setError(messageOf(caught))
    }
  }

  const submitInit = async (): Promise<void> => {
    const root = initState?.workspace?.root
    if (sessionId === undefined || sessionId === '' || root === undefined) {
      setError('Choose a Workspace before selecting an initialization range.')
      return
    }
    if (selectedRange === undefined) {
      setError('Choose an initialization range first; there is no default.')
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
      await refresh()
    } catch (caught) {
      setError(messageOf(caught))
    } finally {
      setBusy(undefined)
    }
  }

  const init = initState?.found === true ? initState.init : undefined
  const initWorkspace = initState?.found === true ? initState.workspace : undefined
  const initialized = init?.range !== undefined

  return (
    <div style={{ padding: 16, color: labelPrimary, fontSize: 13, lineHeight: 1.6 }}>
      <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 6 }}>Superagent Workbench</div>
      <div style={{ color: labelSecondary, marginBottom: 12 }}>
        Requirement Workspaces: identify, create, import, enter, and initialize.
      </div>

      {sessionId === undefined || sessionId === ''
        ? <div style={{ color: labelSecondary }}>Open a Session to manage Workspaces.</div>
        : (
          <>
            <label style={{ display: 'block', marginBottom: 6 }}>
              <span style={{ display: 'block', fontSize: 12, color: labelSecondary }}>Workspace path</span>
              <input
                aria-label="Workspace path"
                value={path}
                onChange={event => setPath(event.target.value)}
                placeholder="Absolute path or a path relative to this Session"
                style={inputStyle}
              />
            </label>
            <label style={{ display: 'block', marginBottom: 8 }}>
              <span style={{ display: 'block', fontSize: 12, color: labelSecondary }}>Workspace title (optional)</span>
              <input
                aria-label="Workspace title"
                value={title}
                onChange={event => setTitle(event.target.value)}
                style={inputStyle}
              />
            </label>
            <div style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
              <button
                type="button"
                disabled={busy !== undefined}
                onClick={() => submitNew('create')}
                style={secondaryButton}
              >
                {busy === 'create' ? 'Creating…' : 'Create'}
              </button>
              <button
                type="button"
                disabled={busy !== undefined}
                onClick={() => submitNew('import')}
                style={secondaryButton}
              >
                {busy === 'import' ? 'Importing…' : 'Import'}
              </button>
            </div>
          </>
        )}

      {error === undefined ? null : (
        <div role="alert" style={{ color: danger, marginBottom: 10, overflowWrap: 'anywhere' }}>
          {error}
        </div>
      )}

      {initWorkspace === undefined || init === undefined
        ? null
        : (
          <div
            data-init-section={initWorkspace.root}
            style={{ marginBottom: 14, padding: 10, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
          >
            <div style={{ fontWeight: 600, marginBottom: 4 }}>Initialization · {initWorkspace.title}</div>
            {initialized
              ? (
                <div data-init-recent style={{ color: labelSecondary, fontSize: 12 }}>
                  <div>
                    Recent initialization: Range {init?.range} — {init?.rangeLabel ?? (init?.range === undefined ? '' : initRangeDefinition(init.range).label)}
                  </div>
                  <div>Selected at: {init?.selectedAt ?? 'unknown'}</div>
                  {init?.range === 2
                    ? <div>Requirement source: {init?.requirementSource ?? '待补'}</div>
                    : null}
                  {init?.pendingRecord
                    ? <div>Not yet recorded in docs/notes/context.md.</div>
                    : null}
                </div>
              )
              : (
                <div style={{ color: labelSecondary, fontSize: 12 }}>
                  {init?.pendingRecord
                    ? 'No initialization range has been recorded in docs/notes/context.md yet.'
                    : 'Not initialized yet.'}
                </div>
              )}

            {init?.selection === undefined
              ? null
              : (init.selection.range !== init.range
                || (init.selection.range === 2
                  && (init.selection.requirementSource ?? '') !== (init.requirementSource ?? '')))
                ? (
                  <div data-init-selection style={{ color: labelSecondary, fontSize: 12, marginTop: 4 }}>
                    Latest selection: Range {init.selection.range} — {initRangeDefinition(init.selection.range).label}
                    {init.selection.range === 2
                      ? ` · Requirement source: ${init.selection.requirementSource ?? '待补'}`
                      : ''}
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
                      Initialization range (no default)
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
                          aria-label={initRangeOptionLabel(definition.id)}
                          onChange={() => {
                            setSelectedRange(definition.id)
                            if (definition.id !== 2) setRequirementSource('')
                          }}
                        />
                        <span>
                          <span style={{ display: 'block' }}>{initRangeOptionLabel(definition.id)}</span>
                          <span style={{ display: 'block', color: labelSecondary, fontSize: 11.5 }}>
                            {definition.description}
                          </span>
                        </span>
                      </label>
                    ))}
                  </fieldset>

                  {selectedRange === 2
                    ? (
                      <label style={{ display: 'block', marginBottom: 8 }}>
                        <span style={{ display: 'block', fontSize: 12, color: labelSecondary }}>
                          Requirement source (optional)
                        </span>
                        <input
                          aria-label="Requirement source"
                          value={requirementSource}
                          onChange={event => setRequirementSource(event.target.value)}
                          placeholder="Leave blank to mark 待补"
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
                      {busy === 'init-select' ? 'Starting…' : 'Start initialization'}
                    </button>
                    <button
                      type="button"
                      aria-label="Skip initialization"
                      disabled={busy !== undefined}
                      onClick={dismissForm}
                      style={quietButton}
                    >
                      Skip
                    </button>
                    <button
                      type="button"
                      aria-label="Close initialization"
                      disabled={busy !== undefined}
                      onClick={dismissForm}
                      style={quietButton}
                    >
                      Close
                    </button>
                  </div>
                </form>
              )
              : (
                <div style={{ marginTop: 8 }}>
                  <button
                    type="button"
                    aria-label={`${initialized ? 'Reinitialize' : 'Initialize'} ${initWorkspace.title}`}
                    disabled={busy !== undefined}
                    onClick={() => { void openInit(initWorkspace.root) }}
                    style={secondaryButton}
                  >
                    {initialized ? 'Reinitialize' : 'Initialize'}
                  </button>
                </div>
              )}
          </div>
        )}

      <div style={{ fontSize: 12, color: labelSecondary, marginBottom: 6 }}>
        {loaded ? `${workspaces.length} Workspace(s)` : 'Loading Workspaces…'}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {workspaces.map((workspace) => {
          const currentMain = sessionId !== undefined && workspace.mainSessionId === sessionId
          const otherMain = workspace.mainSessionId !== undefined && !currentMain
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
                {workspace.initEligible ? 'New · initialization eligible' : 'Existing'}
                {' · '}
                {workspace.mainSessionId === undefined
                  ? 'No main Session'
                  : currentMain
                    ? 'Main Session: current Session'
                    : `Main Session: ${workspace.mainSessionId}`}
              </div>
              <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
                {otherMain
                  ? (
                    <button
                      type="button"
                      aria-label={`Take over ${workspace.title}`}
                      disabled={busy !== undefined}
                      onClick={() => enter(workspace, true)}
                      style={secondaryButton}
                    >
                      Take over
                    </button>
                  )
                  : (
                    <button
                      type="button"
                      aria-label={`Enter ${workspace.title}`}
                      disabled={busy !== undefined || sessionId === undefined}
                      onClick={() => enter(workspace, false)}
                      style={secondaryButton}
                    >
                      Enter
                    </button>
                  )}
                {currentMain
                  ? (
                    <button
                      type="button"
                      aria-label={`Release ${workspace.title}`}
                      disabled={busy !== undefined}
                      onClick={() => { void perform(`release:${workspace.root}`, { action: 'release', path: workspace.root }) }}
                      style={quietButton}
                    >
                      Release
                    </button>
                  )
                  : null}
                <button
                  type="button"
                  aria-label={`${targetInitialized ? 'Reinitialize' : 'Initialize'} workspace ${workspace.title}`}
                  disabled={busy !== undefined || sessionId === undefined}
                  onClick={() => { void openInit(workspace.root) }}
                  style={secondaryButton}
                >
                  {targetInitialized ? 'Reinitialize' : 'Initialize'}
                </button>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
