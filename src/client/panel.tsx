/**
 * Right-sidebar panel body: Workspace create/import/enter entries driven by the
 * Host session command. The panel only renders returned facts and explicit
 * user input.
 */

import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { readWorkspaceList } from './api.js'
import type { WorkspaceRequest, WorkspaceSummary } from './api.js'

export interface WorkspacePanelProps {
  sessionId?: string
  run: (sessionId: string | undefined, request: WorkspaceRequest) => Promise<unknown>
}

const labelPrimary = 'var(--dsw-alias-label-primary)'
const labelSecondary = 'var(--dsw-alias-label-secondary)'
const danger = 'var(--dsw-alias-label-danger)'

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Render the Workspace entry panel.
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

  const refresh = useCallback(async () => {
    if (sessionId === undefined || sessionId === '') {
      setLoaded(true)
      return
    }
    try {
      const result = await run(sessionId, { action: 'list' })
      setWorkspaces(readWorkspaceList(result))
      setError(undefined)
    } catch (caught) {
      setError(messageOf(caught))
    } finally {
      setLoaded(true)
    }
  }, [run, sessionId])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const perform = async (key: string, request: WorkspaceRequest): Promise<void> => {
    setBusy(key)
    setError(undefined)
    try {
      await run(sessionId, request)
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

  return (
    <div style={{ padding: 16, color: labelPrimary, fontSize: 13, lineHeight: 1.6 }}>
      <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 6 }}>Superagent Workbench</div>
      <div style={{ color: labelSecondary, marginBottom: 12 }}>
        Requirement Workspaces: identify, create, import, and enter.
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
                style={{ width: '100%', boxSizing: 'border-box', padding: '5px 7px', color: labelPrimary, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
              />
            </label>
            <label style={{ display: 'block', marginBottom: 8 }}>
              <span style={{ display: 'block', fontSize: 12, color: labelSecondary }}>Workspace title (optional)</span>
              <input
                aria-label="Workspace title"
                value={title}
                onChange={event => setTitle(event.target.value)}
                style={{ width: '100%', boxSizing: 'border-box', padding: '5px 7px', color: labelPrimary, background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
              />
            </label>
            <div style={{ display: 'flex', gap: 8, marginBottom: 14 }}>
              <button
                type="button"
                disabled={busy !== undefined}
                onClick={() => submitNew('create')}
                style={{ padding: '5px 10px', color: labelPrimary, background: 'var(--dsw-alias-bg-layer-3)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
              >
                {busy === 'create' ? 'Creating…' : 'Create'}
              </button>
              <button
                type="button"
                disabled={busy !== undefined}
                onClick={() => submitNew('import')}
                style={{ padding: '5px 10px', color: labelPrimary, background: 'var(--dsw-alias-bg-layer-3)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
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

      <div style={{ fontSize: 12, color: labelSecondary, marginBottom: 6 }}>
        {loaded ? `${workspaces.length} Workspace(s)` : 'Loading Workspaces…'}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {workspaces.map((workspace) => {
          const currentMain = sessionId !== undefined && workspace.mainSessionId === sessionId
          const otherMain = workspace.mainSessionId !== undefined && !currentMain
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
                      style={{ padding: '4px 8px', color: labelPrimary, background: 'var(--dsw-alias-bg-layer-3)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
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
                      style={{ padding: '4px 8px', color: labelPrimary, background: 'var(--dsw-alias-bg-layer-3)', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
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
                      style={{ padding: '4px 8px', color: labelSecondary, background: 'transparent', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 4 }}
                    >
                      Release
                    </button>
                  )
                  : null}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
