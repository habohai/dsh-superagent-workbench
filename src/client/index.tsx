/**
 * Client half: the independent Superagent Workbench right-sidebar tab.
 *
 * Registration follows the Host's two-stage tab contract: a tab type (which
 * also contributes the guide entry) and a keyed body in
 * `sidebar.right.pane.tab`.
 */

import type { ReactNode } from 'react'
import {
  PORTFOLIO_AUTHORITY_COMMAND_NAME,
  WORKSPACE_COMMAND_NAME,
  WorkspaceClientError,
  runPortfolioAuthorityCommand,
  runWorkspaceRequest,
  runWorkspaceRunCommand,
} from './api.js'
import type { PortfolioAuthorityRequest, WorkspaceRequest, WorkspaceRunStopRequest } from './api.js'
import { AuthorityCommandRow, WorkspaceCommandRow } from './command-view.js'
import { LOCALE_NAMESPACE, fallbackTranslator, messages } from './messages.js'
import { createWorkspaceOverviewStore } from './overview.js'
import type { WorkspaceOverviewStore } from './overview.js'
import { WorkspacePanel } from './panel.js'
import { SettingsPage } from './settings-page.js'
import { SuperagentIcon } from './superagent-icon.js'
import {
  createEnvironmentRepositoriesRow,
  ENVIRONMENT_REPOSITORIES_ORDER,
  ENVIRONMENT_REPOSITORIES_ROW_ID,
} from './environment-rows.js'
import { createRunActivityRegistration } from './run-activity.js'
import { registerInternalSessionComposerBlocks } from './composer-blocks.js'
import { RUN_ACTIVITY_ID, RUN_ACTIVITY_ORDER, RUN_WAIT_DOCK_ID, RUN_WAIT_DOCK_ORDER } from '../run-activity-contract.js'
import { createBrowserWorkspaceReadTransport, readWorkspacePanel } from './remote-read.js'
import type { WorkspaceReadTransport } from './remote-read.js'
import type { ClientContext, ClientWorkspaceNavigation, Translator } from './types.js'

export { LOCALE_NAMESPACE, messages } from './messages.js'

/** Cordis client plugin name. */
export const name = 'dsh-superagent-workbench'

/** Client services the tab needs; the Host drops the tab when they are absent. */
export const inject = ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'remote', 'remote:commands', 'sessions', 'conversation'] as const

/** Tab type id and the key of the body registration. */
export const TAB_ID = 'dsh-superagent-workbench'

/** Settings section id; the navigation icon registers under the same id. */
export const SETTINGS_SECTION_ID = 'superagent'

/**
 * Settings navigation order.  The installed DSH runtime ships account (-10),
 * general (0), models (10), agent presets (20) and remote connection (25),
 * while the installed community plugins use 200 (Jenkins) and 210 (feature
 * workbench); 300 places Superagent after every existing entry.
 */
export const SETTINGS_SECTION_ORDER = 300

/**
 * Settings navigation label.  `Superagent` is the product name in both
 * locales, so it is read from the client dictionary's English baseline
 * `tab.title` entry rather than from the localized workbench tab title
 * (`工作台` in Chinese).  The page copy inside the section follows the active
 * locale through the `settings.*` keys.
 * @returns the section label shown in the Settings navigation.
 */
export function settingsSectionLabel(): string {
  return messages.en['tab.title']
}

/** Re-export the shared node logo for consumers and tests. */
export { SuperagentIcon } from './superagent-icon.js'

/** Tab chip content. */
function TabTitle({ t }: { t?: Translator } = {}): ReactNode {
  const translate = t ?? fallbackTranslator
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
      <SuperagentIcon size={16} />
      <span style={{ lineHeight: '16px', whiteSpace: 'nowrap' }}>{translate('tab.title')}</span>
    </span>
  )
}

/**
 * Register the tab type, its body, and its title for the plugin's lifetime.
 * @param ctx - client plugin context.
 * @param Body - session-scoped panel body driven by the Host command.
 * @returns disposer that removes everything registered here.
 */
function registerPanel(
  ctx: ClientContext,
  Body: React.ComponentType<{ sessionId?: string; t?: Translator }>,
  t: Translator,
): () => void {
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
      title: () => t('tab.title'),
      guide: [{
        id: TAB_ID,
        order: 50,
        title: () => t('tab.title'),
        description: () => t('tab.guide.description'),
        icon: SuperagentIcon,
      }],
    }))
  } catch (error) {
    console.warn('[dsh-superagent-workbench] 页签类型注册失败：', error)
    return () => {}
  }
  try {
    disposers.push(ctx.slots.inject('sidebar.right.pane.tab', () =>
      ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID, locale: LOCALE_NAMESPACE }, Body)))
  } catch (error) {
    console.warn('[dsh-superagent-workbench] 页签正文槽位注册失败：', error)
  }
  try {
    disposers.push(ctx.slots.inject('sidebar.right.pane.tab.title', () =>
      ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_ID, locale: LOCALE_NAMESPACE }, TabTitle)))
  } catch (error) {
    console.warn('[dsh-superagent-workbench] 页签标题槽位注册失败：', error)
  }
  return () => {
    for (const dispose of disposers.reverse()) dispose()
  }
}

/**
 * Register the Superagent Settings section and its dedicated node logo.
 *
 * Both entries use the native DSH `settings.section` / `settings.section.icon`
 * slots and the same id, so the Settings navigation shows the Superagent node
 * logo instead of the shell's generic configuration glyph.  The section body
 * is the Settings page from superagent-settings/03 rendered with this
 * plugin's `superagent-workbench` locale namespace, so its copy follows the
 * active DSH locale.  Registration waits for the optional Settings slots via
 * `ctx.slots.inject`; when the installed Host has no Settings surface the
 * workbench tab and every other registration keep working unchanged.
 * @param ctx - client plugin context.
 * @returns disposer that removes both the section and its icon.
 */
function registerSettingsSection(ctx: ClientContext): () => void {
  const disposers: Array<() => void> = []
  try {
    disposers.push(ctx.slots.inject('settings.section', () =>
      ctx.slots.register({
        name: 'settings.section',
        id: SETTINGS_SECTION_ID,
        order: SETTINGS_SECTION_ORDER,
        label: settingsSectionLabel,
        locale: LOCALE_NAMESPACE,
      }, SettingsPage)))
  } catch (error) {
    console.warn('[dsh-superagent-workbench] Settings 分区槽位注册失败：', error)
  }
  try {
    disposers.push(ctx.slots.inject('settings.section.icon', () =>
      ctx.slots.register({
        name: 'settings.section.icon',
        id: SETTINGS_SECTION_ID,
        locale: LOCALE_NAMESPACE,
      }, SuperagentIcon)))
  } catch (error) {
    console.warn('[dsh-superagent-workbench] Settings 分区图标槽位注册失败：', error)
  }
  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // The plugin is going away; a failing disposer must not mask the rest.
      }
    }
  }
}

/**
 * Open the plugin tab when the on-screen Session belongs to a plugin-created
 * Workspace whose automatic initialization prompt has not been shown.
 * The panel body itself claims the prompt when it renders the form.
 * @param ctx - client plugin context.
 * @param overview - shared overview read used by the panel as well.
 * @returns disposer that stops watching the mounted Session.
 */
function registerAutoOpen(
  ctx: ClientContext,
  overview: WorkspaceOverviewStore,
): () => void {
  const sidebar = ctx.sidebarRight
  const mounted = sidebar?.mounted
  if (sidebar === undefined || mounted === undefined) return () => {}
  let disposed = false
  let current = mounted.getSnapshot()

  const check = async (sessionId: string | undefined): Promise<void> => {
    if (disposed || sessionId === undefined || sessionId === '') return
    let autoPrompt = false
    try {
      const value = await overview.load(sessionId)
      autoPrompt = value.init.found === true && value.init.init?.autoPrompt === true
    } catch {
      return
    }
    if (!autoPrompt || disposed) return
    if (mounted.getSnapshot() !== sessionId) return
    try {
      sidebar.openTab(TAB_ID)
    } catch {
      // No sidebar surface is mounted yet; the next Session change retries.
    }
  }

  const onChange = (): void => {
    const next = mounted.getSnapshot()
    if (next === current) return
    current = next
    void check(next)
  }

  const unsubscribe = mounted.subscribe(onChange)
  void check(current)
  return () => {
    disposed = true
    unsubscribe()
  }
}

/**
 * Register the keyed custom Chat row for the plugin's own command records.
 * Other command names remain with DSH's generic command card.
 * @param ctx - client plugin context.
 * @returns disposer that removes the slot entry.
 */
function registerCommandView(ctx: ClientContext): () => void {
  const disposers: Array<() => void> = []
  try {
    disposers.push(ctx.slots.inject('conversation.chat.commandview', () => {
      const disposeWorkspace = ctx.slots.register({
        name: 'conversation.chat.commandview',
        key: WORKSPACE_COMMAND_NAME,
        locale: LOCALE_NAMESPACE,
      }, WorkspaceCommandRow)
      const disposeAuthority = ctx.slots.register({
        name: 'conversation.chat.commandview',
        key: PORTFOLIO_AUTHORITY_COMMAND_NAME,
        locale: LOCALE_NAMESPACE,
      }, AuthorityCommandRow)
      return () => {
        disposeAuthority()
        disposeWorkspace()
      }
    }))
  } catch (error) {
    console.warn('[dsh-superagent-workbench] 命令行视图槽位注册失败：', error)
  }
  return () => {
    for (const dispose of disposers.reverse()) dispose()
  }
}

/**
 * Register the Session panel Environment rows: the three grouped repository
 * rows (dev / contract / reference) read from the Workspace repository table
 * through the read-only route. The forge rows keep their own slots and are
 * neither replaced nor hidden.
 * @param ctx - client plugin context.
 * @param transport - same-origin read transport, when the page origin supports it.
 * @returns disposer that removes the Environment row entry.
 */
function registerEnvironmentRows(
  ctx: ClientContext,
  transport: WorkspaceReadTransport | undefined,
): () => void {
  const disposers: Array<() => void> = []
  try {
    disposers.push(ctx.slots.inject('conversation.session.panel.environment.row', () =>
      ctx.slots.register({
        name: 'conversation.session.panel.environment.row',
        id: ENVIRONMENT_REPOSITORIES_ROW_ID,
        order: ENVIRONMENT_REPOSITORIES_ORDER,
        locale: LOCALE_NAMESPACE,
      }, createEnvironmentRepositoriesRow(transport))))
  } catch (error) {
    console.warn('[dsh-superagent-workbench] 环境仓库行槽位注册失败：', error)
  }
  return () => {
    for (const dispose of disposers.reverse()) dispose()
  }
}

/**
 * Register the Session panel's run activity section, its expanded ticket
 * body, and the conversation input dock that shows the owned active run's
 * wait progress above the composer. Both entry points share one activity read
 * and one subscription/timer state. The `sessionPanelActivities` service is
 * an optional Client capability provided by the built-in Session panel
 * plugin: wait for it through `ctx.inject` when the Cordis client exposes that
 * hook, and skip silently when the host has no Session panel at all. The
 * conversation dock registers with the same mount so both entry points share
 * one lifecycle and one subscription state.
 * @param ctx - client plugin context.
 * @param transport - same-origin read transport for the `activity` action.
 * @param stopRun - `superagent-run` command bridge reused for the stop action.
 * @param t - locale-bound translator for this plugin's namespace.
 * @returns disposer that removes the activity registration and the slot entries.
 */
function registerRunActivitySection(
  ctx: ClientContext,
  transport: WorkspaceReadTransport | undefined,
  stopRun: (sessionId: string | undefined, request: WorkspaceRunStopRequest) => Promise<unknown>,
  t: Translator,
): () => void {
  const registration = createRunActivityRegistration({ transport, stopRun, t })
  const disposers: Array<() => void> = []
  let mounted = false
  let disposed = false
  const mount = (scope: ClientContext): void => {
    if (disposed || mounted) return
    const service = scope.sessionPanelActivities
    if (service === undefined) return
    mounted = true
    try {
      disposers.push(service.register({
        id: RUN_ACTIVITY_ID,
        title: () => t('activity.title'),
        order: RUN_ACTIVITY_ORDER,
        observe: sessionId => registration.observe(String(sessionId)),
      }))
    } catch (error) {
      console.warn('[dsh-superagent-workbench] 活动分栏注册失败：', error)
    }
    try {
      disposers.push(scope.slots.inject('conversation.session.panel.activity.item.content', () =>
        scope.slots.register({
          name: 'conversation.session.panel.activity.item.content',
          key: RUN_ACTIVITY_ID,
          locale: LOCALE_NAMESPACE,
        }, registration.Content)))
    } catch (error) {
      console.warn('[dsh-superagent-workbench] 活动分栏展开内容槽位注册失败：', error)
    }
    try {
      disposers.push(scope.slots.inject('conversation.input.dock', () =>
        scope.slots.register({
          name: 'conversation.input.dock',
          id: RUN_WAIT_DOCK_ID,
          order: RUN_WAIT_DOCK_ORDER,
          label: () => t('activity.dock.label'),
          locale: LOCALE_NAMESPACE,
        }, registration.WaitDock)))
    } catch (error) {
      console.warn('[dsh-superagent-workbench] 对话输入 dock 槽位注册失败：', error)
    }
  }
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['sessionPanelActivities'], (scope) => { mount(scope) })
    } else if (ctx.sessionPanelActivities !== undefined) {
      mount(ctx)
    }
  } catch (error) {
    console.warn('[dsh-superagent-workbench] 活动分栏服务不可用：', error)
  }
  return () => {
    if (disposed) return
    disposed = true
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // The plugin is going away; a failing disposer must not mask the rest.
      }
    }
    registration.dispose()
  }
}

/**
 * Mount the client half for the plugin's lifetime.
 * @param ctx - client plugin context.
 */
export function apply(ctx: ClientContext): void {
  const locale = ctx.locale
  if (locale !== undefined) {
    const registerDictionaries = () => locale.register(LOCALE_NAMESPACE, messages)
    if (typeof ctx.effect === 'function') ctx.effect(registerDictionaries, 'superagent-workbench: dictionaries')
    else registerDictionaries()
  }
  const t = locale === undefined ? fallbackTranslator : locale.bind(LOCALE_NAMESPACE)
  const commands = ctx.remote?.commands
  const readTransport = createBrowserWorkspaceReadTransport()
  const run = (sessionId: string | undefined, request: WorkspaceRequest) =>
    runWorkspaceRequest(commands, sessionId, request, readTransport)
  const stopRun = (sessionId: string | undefined, request: WorkspaceRunStopRequest) =>
    runWorkspaceRunCommand(commands, sessionId, request)
  const authorityRun = (sessionId: string | undefined, request: PortfolioAuthorityRequest) =>
    runPortfolioAuthorityCommand(commands, sessionId, request)
  const overview = createWorkspaceOverviewStore(run)
  // The repository list stays on the read-only route only (there is no
  // superagent-workspace command for it): the panel's repository management
  // reads through this closure, and never falls back to a command.
  const readRepositories = readTransport === undefined
    ? undefined
    : async (sessionId: string): Promise<unknown> => {
      const outcome = await readWorkspacePanel(readTransport, sessionId, { action: 'repositories' })
      if (outcome.kind === 'value') return outcome.value
      if (outcome.kind === 'error') {
        throw new WorkspaceClientError(outcome.message, undefined, outcome.hostCode)
      }
      return undefined
    }
  // The role-scoped run-authority read is read-route only: a silent fallback
  // to the `/superagent-authority status|options` command would write command
  // lines into this Session's timeline. A missing route is an error instead.
  const readAuthority = readTransport === undefined
    ? undefined
    : async (sessionId: string): Promise<unknown> => {
      const outcome = await readWorkspacePanel(readTransport, sessionId, { action: 'authority' })
      if (outcome.kind === 'value') return outcome.value
      if (outcome.kind === 'error') {
        throw new WorkspaceClientError(outcome.message, undefined, outcome.hostCode)
      }
      throw new WorkspaceClientError(
        'The Superagent Workbench read route is unavailable.',
        'authorityUnavailable',
      )
    }
  // Workspace navigation is an optional Client capability: resolve it without
  // an inject requirement (ctx.get) and re-check per render, so the need-you
  // rows show a hint instead of a dead action button when it is unavailable.
  const resolveNavigation = (): ClientWorkspaceNavigation | undefined => (
    typeof ctx.get === 'function'
      ? ctx.get('uiWorkspace') as ClientWorkspaceNavigation | undefined
      : ctx.uiWorkspace
  )
  const PanelBody = (props: { sessionId?: string; t?: Translator }): ReactNode => {
    const uiWorkspace = resolveNavigation()
    const openSession = uiWorkspace !== undefined && typeof uiWorkspace.openSession === 'function'
      ? (sessionId: string) => uiWorkspace.openSession(sessionId)
      : undefined
    return (
      <WorkspacePanel
        sessionId={props.sessionId}
        t={props.t}
        run={run}
        stopRun={stopRun}
        authorityRun={authorityRun}
        readAuthority={readAuthority}
        readRepositories={readRepositories}
        overview={overview}
        openSession={openSession}
      />
    )
  }
  const register = (): (() => void) => {
    const disposePanel = registerPanel(ctx, PanelBody, t)
    const disposeAutoOpen = registerAutoOpen(ctx, overview)
    const disposeCommandView = registerCommandView(ctx)
    const disposeEnvironmentRows = registerEnvironmentRows(ctx, readTransport)
    const disposeRunActivity = registerRunActivitySection(ctx, readTransport, stopRun, t)
    const disposeComposerBlocks = registerInternalSessionComposerBlocks(ctx, t)
    const disposeSettingsSection = registerSettingsSection(ctx)
    return () => {
      disposeSettingsSection()
      disposeComposerBlocks()
      disposeRunActivity()
      disposeEnvironmentRows()
      disposeCommandView()
      disposeAutoOpen()
      disposePanel()
      overview.invalidate()
    }
  }
  if (typeof ctx.effect === 'function') ctx.effect(register, 'superagent-workbench: panel')
  else register()
}
