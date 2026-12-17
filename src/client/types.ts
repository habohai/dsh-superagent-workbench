/**
 * Narrow structural contracts for the browser half of this bundle.
 *
 * The client artifact is a lazy module-table factory and must not import DSH
 * client packages. These interfaces describe only the members used here; the
 * running Host and Client remain the authority for their behaviour.
 */

import type { ReactNode } from 'react'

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

/** Client plugin context: services declared in the client `inject` list. */
export interface ClientContext {
  readonly slots: ClientSlots
  readonly sidebarRight?: ClientSidebarRight
  readonly sidebarRightTabs?: ClientSidebarRightTabs
  readonly uiWorkspace?: ClientWorkspaceNavigation
  readonly remote?: { readonly commands?: ClientCommandsRemote }
  readonly locale?: ClientLocale
  effect?(callback: () => (() => void) | void, label?: string): void
  get?(name: string): unknown
}
