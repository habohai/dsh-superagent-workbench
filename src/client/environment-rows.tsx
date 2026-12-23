/**
 * The DSH Session panel's built-in Environment section: three grouped rows for
 * the Workspace repository table.
 *
 * One group row per kind: development repositories carry their branch and
 * clean/dirty state, contract repositories carry the latest contract tag and
 * its commit, and reference repositories only list their names. A group with
 * more than one repository starts collapsed to its first repository plus a
 * count, with a native expand / collapse button that reveals every repository
 * on its own line; a single-repository group renders unchanged. The data is
 * the Host's read-only `repositories` route; this
 * module never falls back to the `superagent-workspace` command protocol, so
 * opening or re-rendering the panel never writes a command into the Session
 * timeline. With no repository table (or an unbound/unknown Workspace) the
 * Host returns an empty list and no row is rendered.
 */

import { useEffect, useId, useState, type ReactNode } from 'react'
import {
  WORKSPACE_REPOSITORIES_CHANGED_EVENT,
  isWorkspaceRepositoriesRead,
} from '../repository-state-contract.js'
import type {
  RepositoryKind,
  WorkspaceRepositoriesRead,
  WorkspaceRepositoryState,
} from '../repository-state-contract.js'
import { fallbackTranslator } from './messages.js'
import { readWorkspacePanel } from './remote-read.js'
import type { WorkspaceReadTransport } from './remote-read.js'
import type { Translator } from './types.js'

/** Slot id of the one environment-row entry that draws all three groups. */
export const ENVIRONMENT_REPOSITORIES_ROW_ID = 'superagent.environment.repositories'

/**
 * Order of the repository rows: after the built-in project row (0) and before
 * the forge checkout / local changes / connection rows (20/30/40). The forge
 * rows are untouched and still render in their own slots.
 */
export const ENVIRONMENT_REPOSITORIES_ORDER = 10

/** Props the Session panel hands to the Environment row entry. */
export interface EnvironmentRepositoriesRowProps {
  /** Owning Session; the Host resolves its bound Workspace from this id. */
  sessionId?: string
  /** Locale-bound translator for the plugin namespace. */
  t?: Translator
}

type RepositoryGroupKind = RepositoryKind

/** Static description of one grouped Environment row. */
interface RepositoryGroup {
  readonly kind: RepositoryGroupKind
  readonly titleKey: string
  readonly icon: ReactNode
}

function DevIcon(): ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="4" cy="3.5" r="1.5" stroke="currentColor" />
      <circle cx="4" cy="12.5" r="1.5" stroke="currentColor" />
      <circle cx="12" cy="6" r="1.5" stroke="currentColor" />
      <path d="M4 5v6M12 7.5c0 2-2 2.5-4 2.5H4" stroke="currentColor" />
    </svg>
  )
}

function ContractIcon(): ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M2 8.5 8.5 2H14v5.5L7.5 14 2 8.5Z" stroke="currentColor" />
      <circle cx="11" cy="5" r="1" fill="currentColor" />
    </svg>
  )
}

function ReferenceIcon(): ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M2.5 3.5c2.5-.6 4.3-.2 5.5 1 1.2-1.2 3-1.6 5.5-1v9c-2.5-.6-4.3-.2-5.5 1-1.2-1.2-3-1.6-5.5-1v-9Z" stroke="currentColor" />
      <path d="M8 4.5v9" stroke="currentColor" />
    </svg>
  )
}

const REPOSITORY_GROUPS: readonly RepositoryGroup[] = [
  { kind: 'dev', titleKey: 'environment.group.dev', icon: <DevIcon /> },
  { kind: 'contract', titleKey: 'environment.group.contract', icon: <ContractIcon /> },
  { kind: 'reference', titleKey: 'environment.group.reference', icon: <ReferenceIcon /> },
]

function cleanLabel(repository: WorkspaceRepositoryState, t: Translator): string {
  if (repository.clean === true) return t('environment.repo.clean')
  if (repository.clean === false) return t('environment.repo.dirty')
  return t('environment.repo.unknownState')
}

function devText(repository: WorkspaceRepositoryState, t: Translator): string {
  const branch = repository.branch === undefined || repository.branch === ''
    ? t('environment.repo.unknownBranch')
    : repository.branch
  return `${repository.repo} (${branch}, ${cleanLabel(repository, t)})`
}

function contractText(repository: WorkspaceRepositoryState, t: Translator): string {
  if (repository.contract === undefined || repository.contract === '') {
    return `${repository.repo} (${t('environment.repo.noContractTag')})`
  }
  const commit = repository.shortCommit
    ?? (repository.commit === undefined ? undefined : repository.commit.slice(0, 7))
  if (commit === undefined || commit === '') {
    return `${repository.repo} (${repository.contract} @ ${t('environment.repo.tagMissing')})`
  }
  return `${repository.repo} (${repository.contract} @ ${commit})`
}

function referenceText(repository: WorkspaceRepositoryState): string {
  return repository.repo
}

function repositoryText(
  kind: RepositoryGroupKind,
  repository: WorkspaceRepositoryState,
  t: Translator,
): string {
  if (kind === 'dev') return devText(repository, t)
  if (kind === 'contract') return contractText(repository, t)
  return referenceText(repository)
}

/** One repository per line: the row detail itself clips a single line. */
const repositoryItemStyle = {
  display: 'block',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
} as const

const repositoryToggleStyle = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 2,
  height: 24,
  minWidth: 24,
  margin: -4,
  padding: 0,
  border: 0,
  borderRadius: 'var(--dsw-radius-xs)',
  background: 'transparent',
  color: 'inherit',
  cursor: 'pointer',
  font: 'inherit',
} as const

function RepositoryGroupRow({
  group,
  repositories,
  t,
}: {
  group: RepositoryGroup
  repositories: readonly WorkspaceRepositoryState[]
  t: Translator
}): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const detailId = useId()
  const collapsible = repositories.length > 1
  const visible = collapsible && !expanded ? repositories.slice(0, 1) : repositories
  const items = repositories.map(repository => repositoryText(group.kind, repository, t)).join(' · ')
  return (
    <div
      data-session-panel-row=""
      data-environment-repository-group={group.kind}
      title={items}
    >
      <span data-row-part="body">
        <span data-row-part="icon" aria-hidden="true">{group.icon}</span>
        <span data-row-part="lines">
          <span data-row-part="content">{t(group.titleKey)}</span>
          <span data-row-part="detail" id={detailId} data-environment-repository-detail="">
            {visible.map((repository, index) => (
              <span
                key={`${repository.repo}-${index}`}
                data-environment-repository-item=""
                style={repositoryItemStyle}
              >
                {repositoryText(group.kind, repository, t)}
              </span>
            ))}
          </span>
        </span>
      </span>
      <span data-row-part="trailing">
        {collapsible ? (
          <button
            type="button"
            data-environment-repository-toggle=""
            aria-expanded={expanded}
            aria-controls={detailId}
            aria-label={t(expanded ? 'environment.repo.collapse' : 'environment.repo.expand', {
              count: repositories.length,
              group: t(group.titleKey),
            })}
            onClick={() => setExpanded(value => !value)}
            style={repositoryToggleStyle}
          >
            <span data-environment-repository-count="">{repositories.length}</span>
            <svg
              width="12"
              height="12"
              viewBox="0 0 16 16"
              fill="none"
              aria-hidden="true"
              style={{ transform: expanded ? 'rotate(180deg)' : undefined }}
            >
              <path
                d="m4 6 4 4 4-4"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        ) : (
          <span data-environment-repository-count="">{repositories.length}</span>
        )}
      </span>
    </div>
  )
}

/**
 * Build the Environment row component for one Client activation. The
 * read-only transport is fixed at activation time; an unsupported page origin
 * (no transport) simply renders no row.
 * @param transport - same-origin read transport, when the page origin supports it.
 * @returns the React component registered in
 *   `conversation.session.panel.environment.row`.
 */
export function createEnvironmentRepositoriesRow(
  transport: WorkspaceReadTransport | undefined,
): (props: EnvironmentRepositoriesRowProps) => ReactNode {
  return function EnvironmentRepositoriesRow({
    sessionId,
    t: providedT,
  }: EnvironmentRepositoriesRowProps): ReactNode {
    const t = providedT ?? fallbackTranslator
    const [read, setRead] = useState<WorkspaceRepositoriesRead | undefined>(undefined)

    useEffect(() => {
      if (transport === undefined || sessionId === undefined || sessionId === '') {
        setRead(undefined)
        return
      }
      let cancelled = false
      const load = (): void => {
        void readWorkspacePanel(transport, sessionId, { action: 'repositories' }).then((result) => {
          if (cancelled) return
          // A missing route, an unsupported origin, a transport failure, or an
          // unexpected body all mean the same thing here: no rows, no error.
          setRead(result.kind === 'value' && isWorkspaceRepositoriesRead(result.value) ? result.value : undefined)
        })
      }
      setRead(undefined)
      load()
      // The panel's repository removal dispatches this event after its table
      // row is gone, so the Environment rows never keep showing a removed
      // repository until the Session is remounted.
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener(WORKSPACE_REPOSITORIES_CHANGED_EVENT, load)
      }
      return () => {
        cancelled = true
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener(WORKSPACE_REPOSITORIES_CHANGED_EVENT, load)
        }
      }
    }, [sessionId])

    const repositories = read?.repositories ?? []
    if (repositories.length === 0) return null
    return (
      <>
        {REPOSITORY_GROUPS.map((group) => {
          const matching = repositories.filter(repository => repository.type === group.kind)
          if (matching.length === 0) return null
          return (
            <RepositoryGroupRow
              key={group.kind}
              group={group}
              repositories={matching}
              t={t}
            />
          )
        })}
      </>
    )
  }
}
