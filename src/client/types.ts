/**
 * Narrow structural contracts for the browser half of this bundle.
 *
 * The client artifact is a lazy module-table factory and must not import DSH
 * client packages. These interfaces describe only the members used here; the
 * running Host and Client remain the authority for their behaviour.
 */

import type { ReactNode } from 'react'
import type { RunActivityStatus } from '../run-activity-contract.js'

/** Translator handed to a slot component through the DSH locale seat. */
export type Translator = (key: string, params?: Record<string, string | number>) => string

/** Locale service subset used by this client bundle. */
export interface ClientLocale {
  register(namespace: string, dictionaries: { zh: object; en: object }): () => void
  bind(namespace: string): Translator
}

/** Read-only observable snapshot owned by an official Client service. */
export interface ClientObservableSnapshot<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

/** Right-sidebar navigation surface. */
export interface ClientSidebarRight {
  openTab(kind: string, options?: { params?: Record<string, unknown> }): void
  /** On-screen Session; changes before React renders the new selection. */
  mounted?: ClientObservableSnapshot<string | undefined>
}

/** One guide row opening a page tab. */
export interface ClientSidebarGuideEntry {
  id: string
  order?: number
  title: () => string
  description: () => string
  icon?: (props: { size?: number }) => ReactNode
}

/** Static declaration of one right-sidebar tab type. */
export interface ClientTabTypeDefinition {
  id: string
  kind: string
  priority?: 'extension' | 'builtin' | 'fallback'
  title?: () => string
  guide?: ClientSidebarGuideEntry[]
}

/** Workspace UI navigation capability used by the need-you row action entries. */
export interface ClientWorkspaceNavigation {
  /** Select one known Session and show its Conversation. */
  openSession(sessionId: string): void
}

/** Right sidebar tab type registry. */
export interface ClientSidebarRightTabs {
  register(definition: ClientTabTypeDefinition): () => void
}

/** Client slot registry. */
export interface ClientSlots {
  inject(name: string, factory: () => () => void): () => void
  register(
    spec: {
      name: string
      key?: string
      id?: string
      order?: number
      label?: () => string
      locale?: string
    },
    component: unknown,
  ): () => void
}

/** One settled command execution as the Client Remote returns it. */
export interface ClientCommandExecution {
  commandId: string
  result:
    | { kind: 'success'; text?: string }
    | { kind: 'error'; text: string }
}

/** Result envelope of one Client-to-Host Remote call. */
export type ClientRemoteResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }

/** Commands Remote face used to call the plugin's Host session command. */
export interface ClientCommandsRemote {
  execute(
    agentId: string,
    line: string,
    attachments: readonly unknown[],
    signal?: AbortSignal,
  ): Promise<ClientRemoteResult<ClientCommandExecution | undefined>>
}

/** Settlement outcome the Chat command node records for one execution. */
export interface ClientCommandOutcome {
  readonly kind: 'success' | 'error'
  readonly text?: string
}

/**
 * One recorded Chat command node, narrowed to the members this Client reads.
 * `args` is the raw text after the command name; `outcome` is null while the
 * command is still running.
 */
export interface ClientCommandNode {
  readonly kind?: string
  readonly name?: string | null
  readonly args?: string | null
  readonly outcome?: ClientCommandOutcome | null
}

/** Owner payload and locale seat of one `conversation.chat.commandview` entry. */
export interface ClientCommandViewProps {
  readonly node?: ClientCommandNode
  readonly t?: Translator
}

/** Optional hover-card details of one Session panel activity item. */
export interface ClientSessionPanelActivityDetails {
  title?: string | null
  statusText?: string
  description?: readonly string[]
}

/** One Session panel activity item (the structural subset this bundle reports). */
export interface ClientSessionPanelActivityItem {
  readonly id: string
  readonly status: RunActivityStatus
  readonly text: string
  readonly time?: number | string | null
  readonly action?: { readonly kind: 'expand' } | { readonly kind: 'goto'; readonly onClick: () => void }
  readonly details?: ClientSessionPanelActivityDetails
  readonly onStop?: () => Promise<boolean | void> | boolean | void
}

/** One activity registered in the DSH Session panel's activities service. */
export interface ClientSessionPanelActivity {
  readonly id: string
  readonly title: () => string
  readonly order?: number
  readonly showOnIsland?: boolean
  readonly observe: (sessionId: string) => ClientObservableSnapshot<readonly ClientSessionPanelActivityItem[]>
}

/** The DSH Session panel's `sessionPanelActivities` service (optional client capability). */
export interface ClientSessionPanelActivities {
  register(activity: ClientSessionPanelActivity): () => void
}

/** Client plugin context: services declared in the client `inject` list. */
/** One Session row subset: origin plus the summary projection values. */
export interface ClientSessionSummary {
  readonly id: string
  readonly origin?: string
  readonly projectionValues?: Readonly<Record<string, unknown>>
}

/** The Session list snapshot subset the composer-block registration reads. */
export interface ClientSessionListSnapshot {
  readonly byId: Readonly<Record<string, ClientSessionSummary>>
}

/** The Session list observable (`ctx.sessions.list`). */
export interface ClientSessionList {
  readonly list: ClientObservableSnapshot<ClientSessionListSnapshot>
}

/** One plugin-raised composer block (the official ComposerBlock contract). */
export interface ClientConversationBlock {
  readonly reason: string
}

/** The composer-block registry (`ctx.conversation.blocks`). */
export interface ClientConversationBlocks {
  set(sessionId: string, block: ClientConversationBlock | undefined): void
}

/** Conversation service subset used to make an internal Session's composer inert. */
export interface ClientConversation {
  readonly blocks: ClientConversationBlocks
}

export interface ClientContext {
  readonly slots: ClientSlots
  readonly sessions?: ClientSessionList
  readonly conversation?: ClientConversation
  readonly sidebarRight?: ClientSidebarRight
  readonly sidebarRightTabs?: ClientSidebarRightTabs
  readonly uiWorkspace?: ClientWorkspaceNavigation
  readonly remote?: { readonly commands?: ClientCommandsRemote }
  readonly locale?: ClientLocale
  readonly sessionPanelActivities?: ClientSessionPanelActivities
  effect?(callback: () => (() => void) | void, label?: string): void
  get?(name: string): unknown
  /**
   * Cordis client scope injection: runs the callback with a child context once
   * the named optional services are available. The callback returns nothing
   * or a disposer; the bundle uses it only to wait for `sessionPanelActivities`.
   */
  inject?(names: readonly string[], callback: (scope: ClientContext) => void | (() => void)): unknown
}
