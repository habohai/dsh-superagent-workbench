/**
 * Client half: the independent Superagent Workbench right-sidebar tab.
 *
 * Registration follows the Host's two-stage tab contract: a tab type (which
 * also contributes the guide entry) and a keyed body in
 * `sidebar.right.pane.tab`.
 */

import type { ReactNode } from 'react'
import type { ClientContext } from './types.js'

/** Cordis client plugin name. */
export const name = 'dsh-superagent-workbench'

/** Client services the tab needs; the Host drops the tab when they are absent. */
export const inject = ['slots', 'sidebarRight', 'sidebarRightTabs'] as const

/** Tab type id and the key of the body registration. */
export const TAB_ID = 'dsh-superagent-workbench'

/** Icon shared by the guide entry and the tab chip. */
function SuperagentIcon({ size = 16 }: { size?: number }): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      style={{ display: 'block', flex: 'none' }}
    >
      <rect x="2" y="2" width="20" height="20" rx="5" fill="var(--dsw-alias-bg-layer-3)" />
      <circle cx="8" cy="8" r="2.4" fill="var(--dsw-alias-label-primary)" />
      <circle cx="16" cy="8" r="2.4" fill="var(--dsw-alias-label-primary)" />
      <circle cx="12" cy="16" r="2.4" fill="var(--dsw-alias-label-primary)" />
      <path
        d="M9.6 9.9 10.9 13M14.4 9.9 13.1 13M10.4 8h3.2"
        stroke="var(--dsw-alias-label-primary)"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  )
}

/** Tab chip content. */
function TabTitle(): ReactNode {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
      <SuperagentIcon size={16} />
      <span style={{ lineHeight: '16px', whiteSpace: 'nowrap' }}>Superagent</span>
    </span>
  )
}

/** Placeholder body for the foundation slice; 02/05 fill in Workspace and init flows. */
function PlaceholderBody(): ReactNode {
  return (
    <div
      style={{
        padding: 16,
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 13,
        lineHeight: 1.6,
      }}
    >
      <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 6 }}>Superagent Workbench</div>
      <div style={{ color: 'var(--dsw-alias-label-secondary)' }}>
        Workspace facts, context handoff, and task orchestration.
      </div>
    </div>
  )
}

/**
 * Register the tab type, its body, and its title for the plugin's lifetime.
 * @param ctx - client plugin context.
 * @returns disposer that removes everything registered here.
 */
function registerPanel(ctx: ClientContext): () => void {
  const tabs = ctx.sidebarRightTabs
  if (tabs === undefined) {
    console.warn('[dsh-superagent-workbench] 宿主未提供 sidebarRightTabs，面板注册降级为无')
    return () => {}
  }
  const disposers: Array<() => void> = []
  try {
    disposers.push(tabs.register({
      id: TAB_ID,
      kind: TAB_ID,
      priority: 'extension',
      title: () => 'Superagent',
      guide: [{
        id: TAB_ID,
        order: 50,
        title: () => 'Superagent',
        description: () => 'Workspace facts, context handoff, and task orchestration',
        icon: SuperagentIcon,
      }],
    }))
  } catch (error) {
    console.warn('[dsh-superagent-workbench] 页签类型注册失败：', error)
    return () => {}
  }
  try {
    disposers.push(ctx.slots.inject('sidebar.right.pane.tab', () =>
      ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, PlaceholderBody)))
  } catch (error) {
    console.warn('[dsh-superagent-workbench] 页签正文槽位注册失败：', error)
  }
  try {
    disposers.push(ctx.slots.inject('sidebar.right.pane.tab.title', () =>
      ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_ID }, TabTitle)))
  } catch (error) {
    console.warn('[dsh-superagent-workbench] 页签标题槽位注册失败：', error)
  }
  return () => {
    for (const dispose of disposers.reverse()) dispose()
  }
}

/**
 * Mount the client half for the plugin's lifetime.
 * @param ctx - client plugin context.
 */
export function apply(ctx: ClientContext): void {
  const register = (): (() => void) => registerPanel(ctx)
  if (typeof ctx.effect === 'function') ctx.effect(register, 'superagent-workbench: panel')
  else register()
}
