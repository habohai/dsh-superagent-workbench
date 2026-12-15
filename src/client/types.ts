/**
 * Narrow structural contracts for the browser half of this bundle.
 *
 * The client artifact is a lazy module-table factory and must not import DSH
 * client packages. These interfaces describe only the members used here; the
 * running Host and Client remain the authority for their behaviour.
 */

import type { ReactNode } from 'react'

/** Right-sidebar navigation surface. */
export interface ClientSidebarRight {
  openTab(kind: string, options?: { params?: Record<string, unknown> }): void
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
    },
    component: unknown,
  ): () => void
}

/** Client plugin context: services declared in the client `inject` list. */
export interface ClientContext {
  readonly slots: ClientSlots
  readonly sidebarRight?: ClientSidebarRight
  readonly sidebarRightTabs?: ClientSidebarRightTabs
  effect?(callback: () => (() => void) | void, label?: string): void
  get?(name: string): unknown
}
