import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import React, { act } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { JSDOM } from 'jsdom'
import { createTranslator, en, zh } from '../src/client/messages.js'

const require = createRequire(import.meta.url)

type Translate = (key: string, params?: Record<string, string | number>) => string
type FetchImpl = (input: string, init?: RequestInit) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>

interface SlotSpec {
  name: string
  key?: string
  id?: string
  order?: number
  label?: string | (() => string)
  locale?: string
}

interface SlotRegistration {
  spec: SlotSpec
  component: React.ComponentType<Record<string, unknown>>
}

interface TabDefinition {
  id: string
  kind: string
  title?: () => string
  guide?: Array<{
    id: string
    order?: number
    title?: () => string
    description?: () => string
    icon?: React.ComponentType<Record<string, unknown>>
  }>
}

interface ClientModule {
  name: string
  inject: readonly string[]
  apply(ctx: unknown): void
  TAB_ID?: string
  SETTINGS_SECTION_ID?: string
  SETTINGS_SECTION_ORDER?: number
  settingsSectionLabel?: () => string
  SuperagentIcon?: React.ComponentType<Record<string, unknown>>
}

interface FetchCall {
  url: string
  init?: RequestInit
}

/**
 * Evaluate the browser artifact's module-loader factory. The optional fetch
 * global is exposed to the artifact's realm so the registered section can use
 * its default same-origin settings fetch exactly as it does in DSH.
 */
function loadClient(globals: { fetch?: FetchImpl } = {}): ClientModule {
  let factory: ((requireFn: NodeRequire) => ClientModule) | undefined
  let id: string | undefined
  const window = {
    __ModuleLoader__: {
      load(entry: { id: string; factory: (requireFn: NodeRequire) => ClientModule }) {
        id = entry.id
        factory = entry.factory
      },
    },
  }
  const code = readFileSync(new URL('../../lib/client.js', import.meta.url), 'utf8')
  runInNewContext(code, { window, console, ...globals }, { filename: 'lib/client.js' })
  assert.equal(id, 'dsh-superagent-workbench', 'module id is the package name')
  assert.ok(factory, 'the module loader factory is registered')
  return factory(require)
}

/** Minimal in-memory Cordis slot/locale/effect harness for the Client apply. */
function createClientHarness(options: { missingSlots?: readonly string[] } = {}) {
  const registrations: SlotRegistration[] = []
  const slotsByName = new Map<string, SlotRegistration[]>()
  const tabs: TabDefinition[] = []
  const dictionaries: Array<{ namespace: string; bundles: Record<string, Record<string, string>> }> = []
  const effects: Array<{ label?: string; dispose: () => void }> = []
  const disposed: string[] = []
  const missingSlots = new Set(options.missingSlots ?? [])

  const ctx = {
    effect(callback: () => (() => void) | void, label?: string) {
      const dispose = callback()
      if (typeof dispose === 'function') effects.push({ label, dispose })
    },
    slots: {
      inject(name: string, factory: () => () => void) {
        assert.equal(typeof factory, 'function', 'slots.inject receives a factory')
        // A slot that the installed Client composition does not declare stays
        // unavailable, like a pending Cordis injection that never fires.
        if (missingSlots.has(name)) return () => {}
        const release = factory()
        let active = true
        return () => {
          if (!active) return
          active = false
          if (typeof release === 'function') release()
        }
      },
      register(spec: SlotSpec, component: React.ComponentType<Record<string, unknown>>) {
        const entry: SlotRegistration = { spec, component }
        registrations.push(entry)
        const list = slotsByName.get(spec.name) ?? []
        list.push(entry)
        slotsByName.set(spec.name, list)
        return () => {
          disposed.push(`slot:${spec.name}:${spec.id ?? spec.key ?? ''}`)
          const index = registrations.indexOf(entry)
          if (index >= 0) registrations.splice(index, 1)
          const current = slotsByName.get(spec.name)
          if (current !== undefined) {
            const entryIndex = current.indexOf(entry)
            if (entryIndex >= 0) current.splice(entryIndex, 1)
          }
        }
      },
    },
    sidebarRightTabs: {
      register(definition: TabDefinition) {
        tabs.push(definition)
        return () => {
          disposed.push(`tab:${definition.id}`)
          const index = tabs.indexOf(definition)
          if (index >= 0) tabs.splice(index, 1)
        }
      },
    },
    locale: {
      register(namespace: string, bundles: Record<string, Record<string, string>>) {
        const entry = { namespace, bundles }
        dictionaries.push(entry)
        return () => {
          disposed.push(`locale:${namespace}`)
          const index = dictionaries.indexOf(entry)
          if (index >= 0) dictionaries.splice(index, 1)
        }
      },
      bind() {
        return (key: string) => key
      },
    },
  }

  return {
    ctx,
    registrations,
    slotsByName,
    tabs,
    dictionaries,
    effects,
    disposed,
    /** Run every disposer captured through ctx.effect, newest first. */
    unload() {
      for (const effect of [...effects].reverse()) effect.dispose()
    },
  }
}

function entriesNamed(registrations: SlotRegistration[], name: string): SlotRegistration[] {
  return registrations.filter(registration => registration.spec.name === name)
}

function labelOf(spec: SlotSpec): string {
  assert.equal(typeof spec.label, 'function', 'the section label is a locale thunk')
  return (spec.label as () => string)()
}

test('Settings registers the Superagent section and its node-logo icon under one id after every existing entry', () => {
  const mod = loadClient()
  assert.equal(mod.SETTINGS_SECTION_ID, 'superagent')
  assert.equal(mod.SETTINGS_SECTION_ORDER, 300)
  assert.equal(mod.settingsSectionLabel?.(), 'Superagent')
  assert.equal(en['tab.title'], 'Superagent', 'the label comes from the client dictionary')
  assert.equal(mod.settingsSectionLabel?.(), en['tab.title'])

  const harness = createClientHarness()
  mod.apply(harness.ctx)

  const sections = entriesNamed(harness.registrations, 'settings.section')
  const icons = entriesNamed(harness.registrations, 'settings.section.icon')
  assert.equal(sections.length, 1, 'one Settings section is registered')
  assert.equal(icons.length, 1, 'one Settings section icon is registered')

  const section = sections[0]!
  const icon = icons[0]!
  assert.equal(section.spec.id, 'superagent')
  assert.equal(section.spec.id, icon.spec.id, 'section and icon share the same id')
  assert.equal(labelOf(section.spec), 'Superagent')
  assert.equal(section.spec.locale, 'superagent-workbench')
  assert.equal(icon.spec.locale, 'superagent-workbench')

  assert.equal(typeof section.spec.order, 'number')
  assert.equal(section.spec.order, mod.SETTINGS_SECTION_ORDER)
  // Installed DSH 0.4.0-rc.2 ships account (-10), general (0), models (10),
  // agent presets (20), remote connection (25); the installed community
  // plugins use Jenkins 200 and feature workbench 210. Superagent comes last.
  for (const existingOrder of [-10, 0, 10, 20, 25, 200, 210]) {
    assert.ok((section.spec.order ?? 0) > existingOrder, `order ${section.spec.order} sorts after existing entry ${existingOrder}`)
  }

  // The workbench tab keeps its independent registration and uses the very
  // same node logo component the Settings navigation icon uses.
  assert.equal(harness.tabs.length, 1)
  assert.equal(harness.tabs[0]?.id, 'dsh-superagent-workbench')
  const guideIcon = harness.tabs[0]?.guide?.[0]?.icon
  assert.ok(guideIcon, 'the workbench guide entry keeps its icon')
  assert.equal(icon.component, guideIcon, 'Settings and the workbench guide use the same SuperagentIcon')
  assert.equal(icon.component, mod.SuperagentIcon)
  assert.deepEqual(
    harness.slotsByName.get('sidebar.right.pane.tab')?.map(entry => entry.spec.key),
    ['dsh-superagent-workbench'],
    'the workbench tab body slot is still registered',
  )

  // The tab chip still renders the same node logo; its inactive 16px logo is
  // byte-for-byte the icon the Settings shell renders for an unselected row.
  const titleSlot = entriesNamed(harness.registrations, 'sidebar.right.pane.tab.title')[0]
  assert.ok(titleSlot, 'the workbench tab title slot is still registered')
  const titleMarkup = renderToStaticMarkup(React.createElement(titleSlot.component))
  assert.match(titleMarkup, /Superagent/)
  const inactiveIconMarkup = renderToStaticMarkup(React.createElement(icon.component, { size: 16, active: false }))
  assert.ok(titleMarkup.includes(inactiveIconMarkup), 'the tab chip renders the same node logo as the Settings icon')
})

test('the dedicated icon honours size and active and never falls back to the generic settings glyph', () => {
  const mod = loadClient()
  const harness = createClientHarness()
  mod.apply(harness.ctx)
  const icon = entriesNamed(harness.registrations, 'settings.section.icon')[0]!
  const render = (props: Record<string, unknown>) => renderToStaticMarkup(React.createElement(icon.component, props))

  const defaultMarkup = render({})
  assert.match(defaultMarkup, /^<svg /)
  assert.match(defaultMarkup, /width="16"/)
  assert.match(defaultMarkup, /height="16"/)
  assert.match(defaultMarkup, /data-superagent-icon="true"/)
  assert.match(defaultMarkup, /data-superagent-icon-active="false"/)
  // The node logo: a rounded tile with three nodes and the connecting edges.
  assert.ok(defaultMarkup.includes('<rect x="2" y="2" width="20" height="20" rx="5" fill="var(--dsw-alias-bg-layer-3)"></rect>'))
  assert.equal((defaultMarkup.match(/<circle /g) ?? []).length, 3)
  assert.ok(defaultMarkup.includes('<circle cx="8" cy="8" r="2.4" fill="var(--dsw-alias-label-primary)"></circle>'))
  assert.ok(defaultMarkup.includes('<circle cx="16" cy="8" r="2.4" fill="var(--dsw-alias-label-primary)"></circle>'))
  assert.ok(defaultMarkup.includes('<circle cx="12" cy="16" r="2.4" fill="var(--dsw-alias-label-primary)"></circle>'))
  assert.ok(defaultMarkup.includes('d="M9.6 9.9 10.9 13M14.4 9.9 13.1 13M10.4 8h3.2" stroke="var(--dsw-alias-label-primary)"'))

  const selectedMarkup = render({ size: 20, active: true })
  assert.match(selectedMarkup, /width="20"/)
  assert.match(selectedMarkup, /height="20"/)
  assert.match(selectedMarkup, /data-superagent-icon-active="true"/)
  assert.equal((selectedMarkup.match(/--dsw-alias-brand-primary/g) ?? []).length, 4, 'selected nodes and edges use the brand token')
  assert.equal((selectedMarkup.match(/--dsw-alias-label-primary/g) ?? []).length, 0, 'selected logo does not keep the inactive node colour')
  assert.equal((selectedMarkup.match(/<circle /g) ?? []).length, 3, 'active keeps the same node drawing')
  assert.ok(selectedMarkup.includes('d="M9.6 9.9 10.9 13M14.4 9.9 13.1 13M10.4 8h3.2"'))

  const compactMarkup = render({ size: 14, active: false })
  assert.match(compactMarkup, /width="14"/)
  assert.match(compactMarkup, /height="14"/)
  assert.match(compactMarkup, /data-superagent-icon-active="false"/)
})

test('unloading the Client disposes the Settings section and its icon together with the existing registrations', () => {
  const mod = loadClient()
  const harness = createClientHarness()
  mod.apply(harness.ctx)
  const totalRegistrations = harness.registrations.length
  assert.equal(entriesNamed(harness.registrations, 'settings.section').length, 1)
  assert.equal(entriesNamed(harness.registrations, 'settings.section.icon').length, 1)
  assert.equal(harness.effects.length, 2, 'dictionaries and panel each keep an unload disposer')

  harness.unload()

  assert.equal(entriesNamed(harness.registrations, 'settings.section').length, 0, 'the Settings section is removed on unload')
  assert.equal(entriesNamed(harness.registrations, 'settings.section.icon').length, 0, 'the Settings icon is removed on unload')
  assert.equal(harness.registrations.length, 0)
  assert.equal(harness.disposed.filter(entry => entry.startsWith('slot:')).length, totalRegistrations)
  assert.ok(harness.disposed.includes('slot:settings.section:superagent'))
  assert.ok(harness.disposed.includes('slot:settings.section.icon:superagent'))
  assert.equal(harness.tabs.length, 0, 'the workbench tab type is still disposed on unload')
  assert.equal(harness.dictionaries.length, 0, 'the locale dictionaries are still disposed on unload')
})

test('a composition without the Settings slots still registers the workbench and other entries', () => {
  const mod = loadClient()
  const harness = createClientHarness({ missingSlots: ['settings.section', 'settings.section.icon'] })
  mod.apply(harness.ctx)
  assert.equal(entriesNamed(harness.registrations, 'settings.section').length, 0)
  assert.equal(entriesNamed(harness.registrations, 'settings.section.icon').length, 0)
  assert.equal(harness.tabs.length, 1, 'the workbench tab is registered even when Settings is absent')
  assert.equal(entriesNamed(harness.registrations, 'sidebar.right.pane.tab').length, 1)
  assert.equal(entriesNamed(harness.registrations, 'conversation.chat.commandview').length, 2)
  assert.equal(entriesNamed(harness.registrations, 'conversation.session.panel.environment.row').length, 1)
  harness.unload()
  assert.equal(harness.registrations.length, 0)
})

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
  const globals = globalThis as unknown as Record<string, unknown>
  const saved = {
    window: globals.window,
    document: globals.document,
    HTMLElement: globals.HTMLElement,
    HTMLInputElement: globals.HTMLInputElement,
    Event: globals.Event,
    MouseEvent: globals.MouseEvent,
    Node: globals.Node,
    IS_REACT_ACT_ENVIRONMENT: globals.IS_REACT_ACT_ENVIRONMENT,
  }
  globals.window = dom.window
  globals.document = dom.window.document
  globals.HTMLElement = dom.window.HTMLElement
  globals.HTMLInputElement = dom.window.HTMLInputElement
  globals.Event = dom.window.Event
  globals.MouseEvent = dom.window.MouseEvent
  globals.Node = dom.window.Node
  globals.IS_REACT_ACT_ENVIRONMENT = true
  return {
    dom,
    restore() {
      for (const [key, value] of Object.entries(saved)) globals[key] = value
      dom.window.close()
    },
  }
}

async function settle(rounds = 5): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })
  }
}

const SETTINGS_SNAPSHOT = {
  quietHours: {
    action: 'quiet-hours',
    settings: { enabled: true, start: '22:00', end: '08:00' },
    digestAt: '08:00',
    stored: true,
    message: 'The global quiet-hours setting is stored in the plugin data directory.',
  },
  feishuBinding: {
    action: 'controller-feishu-binding-status',
    bound: true,
    state: 'bound',
    binding: {
      chatId: 'oc_owner_p2p',
      profile: 'free-bot',
      botOpenId: 'ou_dedicated_bot',
      source: 'manual',
      boundAt: '2026-12-30T01:02:03.000Z',
    },
    profile: 'free-bot',
    botOpenId: 'ou_dedicated_bot',
    candidates: [{ chatId: 'oc_owner_p2p', name: 'Owner chat' }],
    controllerAvailable: true,
    controllerSessionId: 'controller-session-1',
    message: 'Bound to the controller private chat.',
  },
  deployment: {
    worker: { maxConcurrent: 3, globalMaxConcurrent: 6, timeoutMs: 1_800_000 },
    git: { timeoutMs: 120_000, concurrency: 4 },
    run: { heartbeatIntervalMs: 10_000, heartbeatTimeoutMs: 30_000, outputTailLines: 20 },
    rtk: { enabled: true },
    notify: { coalesce: { windowMs: 600_000, maxEvents: 10 }, bucket: { capacity: 30, refillMs: 120_000 } },
    verify: { timing: 'closeout' },
  },
}

/**
 * Open the section captured from the real Client apply the way the DSH
 * Settings shell does: only the locale-bound translator is passed as a prop,
 * and the page reads through its default same-origin fetch on the realm.
 */
async function openSection(
  t: Translate,
  inspect: (container: HTMLElement, calls: FetchCall[], label: string) => void,
): Promise<void> {
  const calls: FetchCall[] = []
  const fetch: FetchImpl = async (url, init) => {
    calls.push({ url, ...(init === undefined ? {} : { init }) })
    return { ok: true, status: 200, text: async () => JSON.stringify(SETTINGS_SNAPSHOT) }
  }
  const mod = loadClient({ fetch })
  const harness = createClientHarness()
  mod.apply(harness.ctx)
  const section = entriesNamed(harness.registrations, 'settings.section')[0]!
  const label = labelOf(section.spec)
  const { restore } = installDom()
  const { createRoot } = await import('react-dom/client')
  const container = globalThis.document.createElement('div')
  globalThis.document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(React.createElement(section.component, { t }))
    })
    await settle()
    await inspect(container, calls, label)
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    restore()
  }
}

test('opening the Superagent section renders the 03 settings page in English and reads the owner settings route', async () => {
  await openSection(createTranslator(en), (container, calls, label) => {
    assert.equal(label, 'Superagent')
    assert.equal(calls.length, 1, 'the opened section reads the settings route exactly once')
    assert.equal(calls[0]?.url, '/superagent-workbench/api/settings')
    assert.equal(calls[0]?.init?.method, 'GET')
    assert.equal(container.querySelector('[data-settings-loading]'), null, 'loading finished after the read')
    assert.ok(container.querySelector('[data-superagent-settings]'), 'the 03 settings page root is rendered')
    assert.ok(container.querySelector('[data-settings-feishu]'))
    assert.ok(container.querySelector('[data-settings-quiet-hours]'))
    assert.ok(container.querySelector('[data-settings-deployment]'))
    const text = container.textContent ?? ''
    assert.match(text, /Superagent settings/)
    assert.match(text, /Feishu channel/)
    assert.match(text, /Quiet hours/)
    assert.match(text, /Deployment parameters \(read-only\)/)
    // Values come from the Host response read over the settings route.
    assert.match(container.querySelector('[data-settings-feishu-chat-id]')?.textContent ?? '', /^Private chat: oc_owner_p2p$/)
    const quietStart = container.querySelector('[data-settings-quiet-hours-start]') as unknown as { value?: string } | null
    assert.equal(quietStart?.value, '22:00')
    assert.ok(container.querySelector('[data-settings-deployment-item]'), 'the read-only deployment parameters from the response are rendered')
  })
})

test('opening the Superagent section renders the Chinese page copy and loaded settings while keeping the Superagent name', async () => {
  await openSection(createTranslator(zh), (container, calls, label) => {
    assert.equal(label, 'Superagent', 'the navigation name stays the Superagent brand in Chinese')
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.url, '/superagent-workbench/api/settings')
    assert.ok(container.querySelector('[data-superagent-settings]'))
    const text = container.textContent ?? ''
    assert.match(text, /Superagent 设置/)
    assert.match(text, /飞书通道/)
    assert.match(text, /勿扰时段/)
    assert.match(text, /部署参数（只读）/)
    assert.match(container.querySelector('[data-settings-feishu-chat-id]')?.textContent ?? '', /^私聊：oc_owner_p2p$/)
    const quietStart = container.querySelector('[data-settings-quiet-hours-start]') as unknown as { value?: string } | null
    assert.equal(quietStart?.value, '22:00')
  })
})
