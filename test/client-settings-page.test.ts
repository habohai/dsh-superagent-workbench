import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { build } from 'esbuild'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { createTranslator, en, zh } from '../src/client/messages.js'

const require = createRequire(import.meta.url)
const SETTINGS_PATH = '/superagent-workbench/api/settings'
const CHAT = 'oc_owner_p2p'
const SECOND_CHAT = 'oc_second_p2p'
const PROFILE = 'free-bot'
const BOUND_AT = '2026-12-30T01:02:03.000Z'
const CONTROLLER = 'controller-session-1'

type Translate = (key: string, params?: Record<string, string | number>) => string

type FakeResponse = {
  ok: boolean
  status: number
  text(): Promise<string>
}

type FakeFetch = (input: string, init?: RequestInit) => Promise<FakeResponse>

interface FetchCall {
  url: string
  init?: RequestInit
}

interface SettingsModule {
  SettingsPage: React.ComponentType<{ t?: Translate; fetch?: FakeFetch }>
  default: React.ComponentType<{ t?: Translate; fetch?: FakeFetch }>
  SETTINGS_ROUTE_PATH: string
}

let modulePromise: Promise<SettingsModule> | undefined

/**
 * Compile and evaluate the TSX source with esbuild.  The test build does not
 * transpile `.tsx` files, so the component under test is loaded through the
 * same bundler the browser artifact uses.
 */
async function loadSettingsModule(): Promise<SettingsModule> {
  if (modulePromise === undefined) {
    modulePromise = (async () => {
      const result = await build({
        entryPoints: [fileURLToPath(new URL('../../src/client/settings-page.tsx', import.meta.url))],
        bundle: true,
        format: 'cjs',
        platform: 'node',
        target: 'node20',
        jsx: 'automatic',
        write: false,
        logLevel: 'silent',
        external: ['react', 'react-dom', 'react/jsx-runtime', 'react-dom/client'],
      })
      const code = result.outputFiles[0]?.text
      assert.ok(code, 'esbuild produced the settings page bundle')
      const loaded = { exports: {} as SettingsModule }
      const evaluate = new Function('require', 'module', 'exports', code) as (
        requireFn: NodeRequire,
        module: { exports: SettingsModule },
        exports: SettingsModule,
      ) => void
      evaluate(require, loaded, loaded.exports)
      return loaded.exports
    })()
  }
  return await modulePromise
}

function jsonResponse(value: unknown, status = 200): FakeResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(value),
  }
}

function textResponse(text: string, status = 200): FakeResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
  }
}

function errorResponse(status: number, code: string, message: string): FakeResponse {
  return jsonResponse({ error: { code, message } }, status)
}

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

async function settle(rounds = 4) {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })
  }
}

async function renderSettings(
  props: { t?: Translate; fetch?: FakeFetch },
  inspect: (container: HTMLElement) => Promise<void> | void,
): Promise<void> {
  const mod = await loadSettingsModule()
  assert.equal(mod.SETTINGS_ROUTE_PATH, SETTINGS_PATH)
  assert.equal(mod.default, mod.SettingsPage, 'the page is both the named and the default export')
  const { restore } = installDom()
  const { createRoot } = await import('react-dom/client')
  const container = globalThis.document.createElement('div')
  globalThis.document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(React.createElement(mod.SettingsPage, props))
    })
    await settle()
    await inspect(container)
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    restore()
  }
}

async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(globalThis.HTMLInputElement.prototype, 'value')?.set
  assert.ok(setter, 'HTMLInputElement value setter exists')
  await act(async () => {
    setter.call(input, value)
    input.dispatchEvent(new globalThis.Event('input', { bubbles: true }))
    input.dispatchEvent(new globalThis.Event('change', { bubbles: true }))
  })
}

async function click(element: Element): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true }))
  })
  await settle()
}

function input(container: ParentNode, selector: string): HTMLInputElement {
  const element = container.querySelector<HTMLInputElement>(selector)
  assert.ok(element, `${selector} exists`)
  return element
}

function button(container: ParentNode, selector: string): HTMLButtonElement {
  const element = container.querySelector<HTMLButtonElement>(selector)
  assert.ok(element, `${selector} exists`)
  return element
}

function quietHoursFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: 'quiet-hours',
    settings: { enabled: true, start: '22:00', end: '08:00' },
    digestAt: '08:00',
    stored: true,
    message: 'The global quiet-hours setting is stored in the plugin data directory.',
    ...overrides,
  }
}

function feishuFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: 'controller-feishu-binding-status',
    bound: false,
    state: 'unset',
    profile: PROFILE,
    botOpenId: 'ou_dedicated_bot',
    candidates: [
      { chatId: CHAT, name: 'Owner chat' },
      { chatId: SECOND_CHAT, name: 'Second bot' },
    ],
    controllerAvailable: true,
    controllerSessionId: CONTROLLER,
    message: 'No binding has been chosen yet.',
    ...overrides,
  }
}

function boundFeishuFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return feishuFixture({
    bound: true,
    state: 'bound',
    binding: {
      chatId: CHAT,
      profile: PROFILE,
      botOpenId: 'ou_dedicated_bot',
      source: 'manual',
      boundAt: BOUND_AT,
    },
    ...overrides,
  })
}

const DEPLOYMENT = {
  worker: { maxConcurrent: 3, globalMaxConcurrent: 6, timeoutMs: 1_800_000 },
  git: { timeoutMs: 120_000, concurrency: 4 },
  run: { heartbeatIntervalMs: 10_000, heartbeatTimeoutMs: 30_000, outputTailLines: 20 },
  rtk: { enabled: true },
  notify: {
    coalesce: { windowMs: 600_000, maxEvents: 10 },
    bucket: { capacity: 30, refillMs: 120_000 },
    quietHours: {
      allow: [],
      timeZone: 'Asia/Shanghai',
      perChat: {
        oc_group: { enabled: false, start: '01:00', end: '02:00', allow: ['completed'] },
      },
    },
    larkCli: {
      transport: 'lark-cli',
      command: '/opt/lark-cli',
      profile: PROFILE,
      chatAllowlist: ['oc_a', 'oc_b'],
      cardCallbacks: true,
    },
  },
  verify: {
    timing: 'closeout',
    repos: {
      api: { command: 'pnpm test', timeoutMs: 300_000 },
      contract: { command: 'pnpm check', timeoutMs: 900_000 },
    },
  },
} as const

function readBody(
  options: {
    quietHours?: Record<string, unknown>
    feishuBinding?: Record<string, unknown>
    deployment?: unknown
  } = {},
): Record<string, unknown> {
  return {
    quietHours: options.quietHours ?? quietHoursFixture(),
    feishuBinding: options.feishuBinding ?? feishuFixture(),
    deployment: options.deployment ?? DEPLOYMENT,
  }
}

function postBody(call: FetchCall): Record<string, unknown> {
  assert.equal(call.init?.method, 'POST')
  assert.equal(typeof call.init?.body, 'string')
  return JSON.parse(String(call.init?.body)) as Record<string, unknown>
}

/** A tiny stateful Host for the settings route: GET returns state, POST mutates it. */
function createSettingsHost(initial: Record<string, unknown>) {
  let state = structuredClone(initial) as Record<string, any>
  const calls: FetchCall[] = []
  const fetchImpl: FakeFetch = async (url, init) => {
    calls.push({ url, ...(init === undefined ? {} : { init }) })
    const method = (init?.method ?? 'GET').toUpperCase()
    if (method === 'GET') return jsonResponse(state)
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>
    if (body.action === 'quiet-hours-set') {
      const settings = { enabled: body.enabled, start: body.start, end: body.end }
      state = {
        ...state,
        quietHours: {
          ...state.quietHours,
          settings,
          digestAt: body.end,
          stored: true,
        },
      }
      return jsonResponse({
        action: 'quiet-hours-set',
        settings,
        digestAt: body.end,
        stored: true,
        message: `Quiet hours saved: ${body.enabled}, ${body.start}–${body.end}.`,
      })
    }
    if (body.action === 'controller-feishu-binding-bind') {
      const binding = {
        chatId: String(body.chatId),
        profile: PROFILE,
        botOpenId: 'ou_dedicated_bot',
        source: 'manual',
        boundAt: BOUND_AT,
      }
      state = {
        ...state,
        feishuBinding: {
          ...state.feishuBinding,
          bound: true,
          state: 'bound',
          binding,
          unboundReason: undefined,
        },
      }
      return jsonResponse({
        action: 'controller-feishu-binding-bind',
        bound: true,
        state: 'bound',
        binding,
        candidates: state.feishuBinding.candidates,
        botOpenId: 'ou_dedicated_bot',
        message: 'Controller Feishu binding saved.',
      })
    }
    if (body.action === 'controller-feishu-binding-unbind') {
      state = {
        ...state,
        feishuBinding: {
          ...state.feishuBinding,
          bound: false,
          state: 'unbound',
          binding: undefined,
          unboundReason: 'the explicit unbound marker is saved',
        },
      }
      return jsonResponse({
        action: 'controller-feishu-binding-unbind',
        bound: false,
        state: 'unbound',
        unboundAt: BOUND_AT,
        message: 'Controller Feishu binding unbound.',
      })
    }
    return errorResponse(400, 'unknown-action', `Unknown settings action ${String(body.action)}`)
  }
  return {
    fetch: fetchImpl,
    calls,
    state: () => state,
    setState(next: Record<string, unknown>) {
      state = structuredClone(next) as Record<string, any>
    },
  }
}

test('the settings page loads GET settings without a Session and renders Feishu, quiet hours, and deployment', async () => {
  const host = createSettingsHost(readBody({
    quietHours: quietHoursFixture({
      settings: { enabled: false, start: '02:00', end: '08:00' },
      digestAt: '08:00',
      stored: false,
    }),
    feishuBinding: boundFeishuFixture(),
  }))
  const t = createTranslator(en)
  await renderSettings({ t, fetch: host.fetch }, async (container) => {
    assert.equal(host.calls.length, 1, 'mount issues exactly one GET')
    assert.equal(host.calls[0]?.url, SETTINGS_PATH, 'the same-origin settings route is called at its exact path')
    assert.equal(host.calls[0]?.url.includes('?'), false, 'no query field or sessionId is appended')
    assert.equal(host.calls[0]?.init?.method, 'GET')
    assert.equal(host.calls[0]?.init?.body, undefined)

    const root = container.querySelector('[data-superagent-settings]')
    assert.ok(root, 'the settings page root is rendered')
    assert.match(root.textContent ?? '', /Superagent settings/)
    const sections = Array.from(root.querySelectorAll('section')).map(section => {
      if (section.hasAttribute('data-settings-feishu')) return 'feishu'
      if (section.hasAttribute('data-settings-quiet-hours')) return 'quiet'
      if (section.hasAttribute('data-settings-deployment')) return 'deployment'
      return 'unknown'
    })
    assert.deepEqual(sections, ['feishu', 'quiet', 'deployment'], 'the three groups render in order')
    assert.equal(container.querySelector('[data-settings-loading]'), null)

    // Feishu channel: current binding and candidates.
    const feishu = root.querySelector('[data-settings-feishu]')!
    assert.equal(feishu.getAttribute('data-settings-feishu-state'), 'bound')
    assert.equal(feishu.getAttribute('data-settings-feishu-controller-available'), 'true')
    assert.match(feishu.querySelector('[data-settings-feishu-chat-id]')?.textContent ?? '', new RegExp(CHAT))
    assert.match(feishu.querySelector('[data-settings-feishu-profile]')?.textContent ?? '', new RegExp(PROFILE))
    const boundAt = feishu.querySelector('[data-settings-feishu-bound-at]')?.textContent ?? ''
    assert.match(boundAt, new RegExp(BOUND_AT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.match(boundAt, /manual binding/)
    const candidateRows = Array.from(feishu.querySelectorAll('[data-settings-feishu-candidate]'))
    assert.deepEqual(candidateRows.map(row => row.getAttribute('data-settings-feishu-candidate')), [CHAT, SECOND_CHAT])
    assert.match(candidateRows[0]?.textContent ?? '', /Owner chat · oc_owner_p2p/)
    assert.ok(candidateRows[0]?.querySelector('[data-settings-feishu-current-mark]'), 'the bound chat is marked current')
    assert.equal(candidateRows[1]?.querySelector('[data-settings-feishu-current-mark]'), null)
    const radios = Array.from(feishu.querySelectorAll<HTMLInputElement>('input[type="radio"]'))
    assert.equal(radios.length, 2)
    assert.equal(radios[0]?.checked, true, 'the bound chat is preselected')
    assert.equal(radios[1]?.checked, false)
    assert.equal(button(feishu, '[data-settings-feishu-submit]').getAttribute('data-settings-feishu-submit-action'), 'rebind')
    assert.equal(button(feishu, '[data-settings-feishu-submit]').textContent?.trim(), 'Rebind')
    assert.ok(feishu.querySelector('[data-settings-feishu-unbind]'))

    // Quiet hours: stored fields and the digest following the end time.
    const quiet = root.querySelector('[data-settings-quiet-hours]')!
    assert.equal(input(quiet, '[data-settings-quiet-hours-enabled]').checked, false)
    assert.equal(input(quiet, '[data-settings-quiet-hours-start]').value, '02:00')
    assert.equal(input(quiet, '[data-settings-quiet-hours-end]').value, '08:00')
    assert.match(quiet.querySelector('[data-settings-quiet-hours-digest]')?.textContent ?? '', /\(08:00\)/)
    assert.equal(quiet.querySelector('[data-settings-quiet-hours-midnight]'), null, '02:00–08:00 does not cross midnight')

    // Deployment parameters are present as read-only groups.
    const deployment = root.querySelector('[data-settings-deployment]')!
    assert.deepEqual(
      Array.from(deployment.querySelectorAll('[data-settings-deployment-group]'))
        .map(group => group.getAttribute('data-settings-deployment-group')),
      ['runtime', 'notification', 'verification'],
    )
    assert.match(deployment.textContent ?? '', /profile Config/)
    assert.match(deployment.textContent ?? '', /cordis\.patch/)
  })
})

test('the settings page shows a readable loading state before the route answers', async () => {
  let release: ((response: FakeResponse) => void) | undefined
  const fetchImpl: FakeFetch = () => new Promise<FakeResponse>((resolve) => { release = resolve })
  const t = createTranslator(en)
  await renderSettings({ t, fetch: fetchImpl }, async (container) => {
    const loading = container.querySelector('[data-settings-loading]')
    assert.ok(loading, 'the loading state is rendered while the GET is pending')
    assert.equal(loading.textContent?.trim(), 'Loading Superagent settings…')
    assert.equal(container.querySelector('[data-settings-feishu]'), null, 'no editable section renders before load')
    assert.equal(container.querySelector('[data-settings-deployment]'), null)
    await act(async () => {
      release?.(jsonResponse(readBody()))
    })
    await settle()
    assert.equal(container.querySelector('[data-settings-loading]'), null)
    assert.ok(container.querySelector('[data-settings-feishu]'))
    assert.ok(container.querySelector('[data-settings-quiet-hours]'))
    assert.ok(container.querySelector('[data-settings-deployment]'))
  })
})

test('quiet hours validate HH:MM and start !== end locally, preview cross-midnight and digestAt, and save only the returned canonical values', async () => {
  const host = createSettingsHost(readBody())
  const t = createTranslator(en)
  await renderSettings({ t, fetch: host.fetch }, async (container) => {
    const quiet = () => container.querySelector('[data-settings-quiet-hours]')!
    const start = () => input(quiet(), '[data-settings-quiet-hours-start]')
    const end = () => input(quiet(), '[data-settings-quiet-hours-end]')
    const enabled = () => input(quiet(), '[data-settings-quiet-hours-enabled]')
    const save = () => button(quiet(), '[data-settings-quiet-hours-save]')

    // 22:00–08:00 crosses midnight and the digest follows the current end.
    assert.match(quiet().querySelector('[data-settings-quiet-hours-midnight]')?.textContent ?? '', /22:00.*08:00/)
    assert.match(quiet().querySelector('[data-settings-quiet-hours-digest]')?.textContent ?? '', /\(08:00\)/)

    await typeInto(end(), '9:30')
    assert.match(quiet().querySelector('[data-settings-quiet-hours-midnight]')?.textContent ?? '', /22:00.*09:30/)
    assert.match(
      quiet().querySelector('[data-settings-quiet-hours-digest]')?.textContent ?? '',
      /\(09:30\)/,
      'digestAt follows the edited end time before saving',
    )
    assert.equal(host.calls.length, 1, 'editing sends no request')

    await typeInto(start(), '24:00')
    await click(save())
    assert.match(
      container.querySelector('[data-settings-quiet-hours-error]')?.textContent ?? '',
      /Start must be a time in HH:MM/,
    )
    assert.equal(host.calls.length, 1, 'an invalid start never POSTs')
    assert.equal(container.querySelector('[data-settings-quiet-hours-notice]'), null)

    await typeInto(start(), '22:00')
    await typeInto(end(), '25:00')
    await click(save())
    assert.match(
      container.querySelector('[data-settings-quiet-hours-error]')?.textContent ?? '',
      /End must be a time in HH:MM/,
    )
    assert.equal(host.calls.length, 1, 'an invalid end never POSTs')

    await typeInto(start(), '08:00')
    await typeInto(end(), '8:00')
    await click(save())
    assert.match(
      container.querySelector('[data-settings-quiet-hours-error]')?.textContent ?? '',
      /Start and end cannot be the same time/,
    )
    assert.equal(host.calls.length, 1, 'start === end never POSTs')

    // Edit to an overnight window, disable it, and save. The one-digit hour is
    // canonicalised before sending, and the returned values replace the form.
    await typeInto(start(), '23:30')
    await typeInto(end(), '7:05')
    await click(enabled())
    assert.equal(enabled().checked, false)
    await click(save())
    assert.equal(host.calls.length, 2, 'a valid save sends exactly one POST and uses the returned values')
    const post = host.calls[1]!
    assert.equal(post.url, SETTINGS_PATH)
    assert.equal(post.init?.method, 'POST')
    assert.deepEqual(postBody(post), {
      action: 'quiet-hours-set',
      enabled: false,
      start: '23:30',
      end: '07:05',
    })
    assert.equal('sessionId' in postBody(post), false)
    assert.equal(start().value, '23:30')
    assert.equal(end().value, '07:05')
    assert.equal(enabled().checked, false)
    assert.equal(container.querySelector('[data-settings-quiet-hours-error]'), null)
    assert.match(
      container.querySelector('[data-settings-quiet-hours-notice]')?.textContent ?? '',
      /Quiet hours saved/,
    )
    assert.match(quiet().querySelector('[data-settings-quiet-hours-midnight]')?.textContent ?? '', /23:30.*07:05/)
    assert.match(quiet().querySelector('[data-settings-quiet-hours-digest]')?.textContent ?? '', /\(07:05\)/)
    assert.deepEqual(host.state().quietHours.settings, { enabled: false, start: '23:30', end: '07:05' })
  })
})

test('saving 23:00–07:00 shows the window only in the editable group; the read-only deployment area keeps only the advanced fields and no controls', async () => {
  const host = createSettingsHost(readBody({
    quietHours: quietHoursFixture({
      settings: { enabled: false, start: '22:00', end: '08:00' },
      digestAt: '08:00',
    }),
  }))
  const t = createTranslator(en)
  await renderSettings({ t, fetch: host.fetch }, async (container) => {
    const quiet = () => container.querySelector('[data-settings-quiet-hours]')!
    const deployment = () => container.querySelector('[data-settings-deployment]')!
    const sourceBefore = deployment().querySelector('[data-settings-deployment-source]')?.textContent ?? ''
    const scopeBefore = deployment().querySelector('[data-settings-deployment-scope-note]')?.textContent ?? ''
    assert.match(sourceBefore, /profile Config/)
    assert.match(sourceBefore, /cordis\.patch/)
    assert.match(sourceBefore, /read-only|never writes/i)

    const enabled = input(quiet(), '[data-settings-quiet-hours-enabled]')
    if (!enabled.checked) await click(enabled)
    await typeInto(input(quiet(), '[data-settings-quiet-hours-start]'), '23:00')
    await typeInto(input(quiet(), '[data-settings-quiet-hours-end]'), '07:00')
    await click(button(quiet(), '[data-settings-quiet-hours-save]'))

    assert.equal(host.calls.length, 2, 'the save is one POST without a re-read')
    assert.deepEqual(postBody(host.calls[1]!), {
      action: 'quiet-hours-set',
      enabled: true,
      start: '23:00',
      end: '07:00',
    })

    // Editable group: the saved window and digestAt following end.
    assert.equal(input(quiet(), '[data-settings-quiet-hours-enabled]').checked, true)
    assert.equal(input(quiet(), '[data-settings-quiet-hours-start]').value, '23:00')
    assert.equal(input(quiet(), '[data-settings-quiet-hours-end]').value, '07:00')
    assert.match(quiet().querySelector('[data-settings-quiet-hours-digest]')?.textContent ?? '', /\(07:00\)/)
    assert.match(quiet().querySelector('[data-settings-quiet-hours-midnight]')?.textContent ?? '', /23:00.*07:00/)
    assert.match(quiet().querySelector('[data-settings-quiet-hours-digest]')?.textContent ?? '', /digest at the end time/)
    assert.match(quiet().querySelector('[data-settings-quiet-hours-notice]')?.textContent ?? '', /Quiet hours saved/)
    assert.deepEqual(host.state().quietHours.settings, { enabled: true, start: '23:00', end: '07:00' })
    assert.equal(host.state().quietHours.digestAt, '07:00')

    // Read-only deployment area: only the advanced snapshot leaves remain.
    const rows: Record<string, string> = {}
    for (const item of Array.from(deployment().querySelectorAll('[data-settings-deployment-item]'))) {
      const path = item.getAttribute('data-settings-deployment-item') ?? ''
      rows[path] = item.querySelector(`[data-settings-deployment-value="${path}"]`)?.textContent?.trim() ?? ''
    }
    const quietHoursRows = Object.fromEntries(
      Object.entries(rows).filter(([path]) => path.startsWith('notify.quietHours.')),
    )
    assert.deepEqual(quietHoursRows, {
      'notify.quietHours.allow': '[]',
      'notify.quietHours.timeZone': 'Asia/Shanghai',
      'notify.quietHours.perChat.oc_group.enabled': 'false',
      'notify.quietHours.perChat.oc_group.start': '01:00',
      'notify.quietHours.perChat.oc_group.end': '02:00',
      'notify.quietHours.perChat.oc_group.allow': '["completed"]',
    })
    for (const removed of ['enabled', 'start', 'end', 'digestAt']) {
      assert.equal(`notify.quietHours.${removed}` in rows, false, `the read-only area renders no ${removed} row`)
      assert.equal(
        deployment().querySelector(`[data-settings-deployment-item="notify.quietHours.${removed}"]`),
        null,
        `the read-only area has no notify.quietHours.${removed} node`,
      )
      assert.equal(deployment().querySelector(`[data-settings-deployment-key="notify.quietHours.${removed}"]`), null)
    }
    const notificationText = deployment().querySelector('[data-settings-deployment-group="notification"]')?.textContent ?? ''
    for (const forbidden of ['notify.quietHours.enabled', 'notify.quietHours.start', 'notify.quietHours.end', 'notify.quietHours.digestAt']) {
      assert.equal(notificationText.includes(forbidden), false, `the notification group never labels ${forbidden}`)
    }
    // Neither the saved 23:00–07:00 window nor the old value appears as an effective value in the read-only area.
    const deploymentText = deployment().textContent ?? ''
    for (const windowTime of ['23:00', '07:00']) {
      assert.equal(deploymentText.includes(windowTime), false, `the read-only area never shows window time ${windowTime}`)
    }
    // No editable control and the source / scope notes are unchanged by the save.
    assert.equal(deployment().querySelectorAll('input, textarea, select, button, [contenteditable]').length, 0)
    assert.equal(deployment().querySelector('[role="textbox"]'), null)
    assert.equal(deployment().querySelector('[data-settings-deployment-source]')?.textContent, sourceBefore)
    assert.equal(deployment().querySelector('[data-settings-deployment-scope-note]')?.textContent, scopeBefore)
    // The advanced-only fixture represents what the Host returns; the same
    // saved values stay readable in the editable group after a reload.
    host.setState(readBody({
      quietHours: quietHoursFixture({ settings: { enabled: true, start: '23:00', end: '07:00' }, digestAt: '07:00' }),
    }))
    await click(button(container.querySelector('[data-settings-feishu]')!, '[data-settings-feishu-reload]'))
    assert.equal(input(quiet(), '[data-settings-quiet-hours-start]').value, '23:00')
    assert.equal(input(quiet(), '[data-settings-quiet-hours-end]').value, '07:00')
    assert.match(quiet().querySelector('[data-settings-quiet-hours-digest]')?.textContent ?? '', /\(07:00\)/)
    assert.equal(deployment().querySelector('[data-settings-deployment-item="notify.quietHours.enabled"]'), null)
    assert.equal(deployment().querySelector('[data-settings-deployment-item="notify.quietHours.start"]'), null)
    assert.equal(deployment().querySelector('[data-settings-deployment-item="notify.quietHours.end"]'), null)
    assert.equal(deployment().querySelector('[data-settings-deployment-item="notify.quietHours.digestAt"]'), null)
  })
})

test('a quiet-hours save refusal shows the readable Host error, keeps the edits, and never falls back to a command', async () => {
  const t = createTranslator(en)
  const calls: FetchCall[] = []
  const fetchImpl: FakeFetch = async (url, init) => {
    calls.push({ url, ...(init === undefined ? {} : { init }) })
    if ((init?.method ?? 'GET') === 'GET') return jsonResponse(readBody())
    return errorResponse(400, 'invalid-time', 'quiet-hours start must be HH:MM')
  }
  await renderSettings({ t, fetch: fetchImpl }, async (container) => {
    await typeInto(input(container, '[data-settings-quiet-hours-start]'), '21:30')
    await click(button(container, '[data-settings-quiet-hours-save]'))
    assert.equal(calls.length, 2)
    assert.equal(calls[1]?.init?.method, 'POST')
    assert.equal(calls[1]?.url, SETTINGS_PATH)
    assert.match(
      container.querySelector('[data-settings-quiet-hours-error]')?.textContent ?? '',
      /Could not save quiet hours: quiet-hours start must be HH:MM/,
    )
    assert.equal(container.querySelector('[data-settings-quiet-hours-notice]'), null, 'a refusal is never shown as saved')
    assert.equal(input(container, '[data-settings-quiet-hours-start]').value, '21:30', 'the edit stays for retry')
    assert.equal(calls.some(call => call.init?.method === 'POST' && call.url !== SETTINGS_PATH), false)
  })
})

test('a malformed quiet-hours success body is an error, not a saved notice', async () => {
  const t = createTranslator(en)
  let posts = 0
  const fetchImpl: FakeFetch = async (_url, init) => {
    if ((init?.method ?? 'GET') === 'GET') return jsonResponse(readBody())
    posts += 1
    return jsonResponse({ action: 'quiet-hours-set', settings: { enabled: 'yes' }, digestAt: 7 })
  }
  await renderSettings({ t, fetch: fetchImpl }, async (container) => {
    await click(button(container, '[data-settings-quiet-hours-save]'))
    assert.equal(posts, 1)
    assert.match(
      container.querySelector('[data-settings-quiet-hours-error]')?.textContent ?? '',
      /Could not save quiet hours: The settings route returned an unexpected response\./,
    )
    assert.equal(container.querySelector('[data-settings-quiet-hours-notice]'), null)
  })
})

test('Feishu binding binds, rebinds, reloads, and unbinds through POSTs and post-write GET re-reads', async () => {
  const host = createSettingsHost(readBody({ feishuBinding: feishuFixture({ state: 'unbound' }) }))
  const t = createTranslator(en)
  await renderSettings({ t, fetch: host.fetch }, async (container) => {
    const section = () => container.querySelector('[data-settings-feishu]')!
    const submit = () => button(section(), '[data-settings-feishu-submit]')
    const radio = (chatId: string) => input(section(), `[data-settings-feishu-candidate="${chatId}"] input`)
    const boundRequest = (index: number) => {
      const call = host.calls[index]!
      assert.equal(call.url, SETTINGS_PATH)
      return postBody(call)
    }

    // Initial unbound state.
    assert.equal(section().getAttribute('data-settings-feishu-state'), 'unbound')
    assert.match(section().querySelector('[data-settings-feishu-unbound-label]')?.textContent ?? '', /Not bound/)
    assert.match(section().querySelector('[data-settings-feishu-state-hint]')?.textContent ?? '', /Explicitly unbound/)
    assert.equal(submit().getAttribute('data-settings-feishu-submit-action'), 'bind')
    assert.equal(submit().textContent?.trim(), 'Bind')
    assert.equal(section().querySelector('[data-settings-feishu-unbind]'), null, 'unbound state offers no unbind')
    assert.equal(radio(CHAT).checked, true, 'the first candidate is preselected')
    assert.equal(radio(SECOND_CHAT).checked, false)

    // Choose the second candidate and bind: POST only, then re-read the Host state.
    await click(radio(SECOND_CHAT))
    assert.equal(radio(SECOND_CHAT).checked, true)
    await click(submit())
    assert.equal(host.calls.length, 3, 'bind is one POST followed by one GET refresh')
    assert.equal(host.calls[1]?.init?.method, 'POST')
    assert.deepEqual(boundRequest(1), { action: 'controller-feishu-binding-bind', chatId: SECOND_CHAT })
    assert.equal(host.calls[2]?.init?.method, 'GET')
    assert.match(section().querySelector('[data-settings-feishu-chat-id]')?.textContent ?? '', new RegExp(SECOND_CHAT))
    assert.match(section().querySelector('[data-settings-feishu-bound-at]')?.textContent ?? '', /manual binding/)
    assert.equal(
      section().querySelector(`[data-settings-feishu-candidate="${SECOND_CHAT}"]`)?.getAttribute('data-settings-feishu-candidate-current'),
      'true',
    )
    assert.equal(submit().getAttribute('data-settings-feishu-submit-action'), 'rebind')
    assert.equal(submit().textContent?.trim(), 'Rebind')
    assert.ok(section().querySelector('[data-settings-feishu-unbind]'))
    assert.match(section().querySelector('[data-settings-feishu-notice]')?.textContent ?? '', /Feishu channel bound\./)
    assert.equal(section().querySelector('[data-settings-feishu-write-error]'), null)

    // Rebind to the first candidate.
    await click(radio(CHAT))
    await click(submit())
    assert.equal(host.calls.length, 5, 'rebind is one POST followed by one GET refresh')
    assert.deepEqual(boundRequest(3), { action: 'controller-feishu-binding-bind', chatId: CHAT })
    assert.match(section().querySelector('[data-settings-feishu-chat-id]')?.textContent ?? '', new RegExp(CHAT))
    assert.match(section().querySelector('[data-settings-feishu-notice]')?.textContent ?? '', /Feishu channel rebound\./)

    // Reload picks up a fresh Host snapshot without any Session command.
    host.setState(readBody({
      quietHours: quietHoursFixture({ settings: { enabled: true, start: '01:00', end: '07:00' }, digestAt: '07:00' }),
      feishuBinding: boundFeishuFixture({
        binding: {
          chatId: CHAT,
          profile: 'rotated-bot',
          botOpenId: 'ou_dedicated_bot',
          source: 'initial',
          boundAt: BOUND_AT,
        },
      }),
    }))
    await click(button(section(), '[data-settings-feishu-reload]'))
    assert.equal(host.calls.length, 6)
    assert.equal(host.calls[5]?.init?.method, 'GET')
    assert.equal(host.calls[5]?.url, SETTINGS_PATH)
    assert.match(section().querySelector('[data-settings-feishu-profile]')?.textContent ?? '', /rotated-bot/)
    assert.match(section().querySelector('[data-settings-feishu-bound-at]')?.textContent ?? '', /initial automatic binding/)
    assert.equal(input(container, '[data-settings-quiet-hours-start]').value, '01:00', 'reload also refreshes quiet hours')
    assert.equal(section().querySelector('[data-settings-feishu-notice]'), null, 'reload clears the old notice')

    // Unbind writes the explicit unbound marker and re-reads.
    await click(button(section(), '[data-settings-feishu-unbind]'))
    assert.equal(host.calls.length, 8, 'unbind is one POST followed by one GET refresh')
    assert.deepEqual(boundRequest(6), { action: 'controller-feishu-binding-unbind' })
    assert.equal(host.calls[7]?.init?.method, 'GET')
    assert.equal(section().getAttribute('data-settings-feishu-state'), 'unbound')
    assert.match(section().querySelector('[data-settings-feishu-unbound-label]')?.textContent ?? '', /Not bound/)
    assert.match(section().querySelector('[data-settings-feishu-reason]')?.textContent ?? '', /explicit unbound marker/)
    assert.equal(section().querySelector('[data-settings-feishu-unbind]'), null)
    assert.equal(submit().getAttribute('data-settings-feishu-submit-action'), 'bind')
    assert.match(section().querySelector('[data-settings-feishu-notice]')?.textContent ?? '', /Feishu channel unbound\./)

    for (const call of host.calls) {
      assert.equal(call.url, SETTINGS_PATH)
      assert.equal(call.url.includes('sessionId'), false)
      if (typeof call.init?.body === 'string') {
        assert.equal(call.init.body.includes('sessionId'), false, 'no settings POST carries a sessionId')
      }
    }
  })
})

test('a persisted bound state stays unbindable when the saved profile is unusable and bound is false', async () => {
  const host = createSettingsHost(readBody({
    feishuBinding: feishuFixture({
      bound: false,
      state: 'bound',
      profile: 'retired-bot',
      unboundReason: 'the saved profile retired-bot is not available',
      message: 'The saved binding cannot be used with the current dedicated-bot profile.',
    }),
  }))
  const t = createTranslator(en)
  await renderSettings({ t, fetch: host.fetch }, async (container) => {
    const section = () => container.querySelector('[data-settings-feishu]')!
    assert.equal(section().getAttribute('data-settings-feishu-state'), 'bound')
    assert.equal(section().querySelector('[data-settings-feishu-bound]'), null, 'no usable binding is claimed')
    assert.ok(section().querySelector('[data-settings-feishu-unbound]'), 'the unbound label is shown for the unusable binding')
    assert.match(
      section().querySelector('[data-settings-feishu-state-hint]')?.textContent ?? '',
      /not usable with the current dedicated-bot profile/,
    )
    assert.match(section().querySelector('[data-settings-feishu-reason]')?.textContent ?? '', /retired-bot is not available/)
    const unbind = button(section(), '[data-settings-feishu-unbind]')
    assert.equal(unbind.disabled, false, 'unbinding depends only on the persisted bound state')
    assert.equal(
      button(section(), '[data-settings-feishu-submit]').getAttribute('data-settings-feishu-submit-action'),
      'bind',
      'the bind / rebind control still follows the Host bound flag',
    )

    await click(unbind)
    assert.equal(host.calls.length, 3, 'unbind is one POST followed by one GET re-read')
    assert.equal(host.calls[1]?.url, SETTINGS_PATH)
    assert.deepEqual(postBody(host.calls[1]!), { action: 'controller-feishu-binding-unbind' })
    assert.equal(host.calls[2]?.url, SETTINGS_PATH)
    assert.equal(host.calls[2]?.init?.method, 'GET')
    assert.equal(host.calls[2]?.init?.body, undefined)
    assert.equal(section().getAttribute('data-settings-feishu-state'), 'unbound')
    assert.match(section().querySelector('[data-settings-feishu-unbound-label]')?.textContent ?? '', /Not bound/)
    assert.match(section().querySelector('[data-settings-feishu-reason]')?.textContent ?? '', /explicit unbound marker/)
    assert.equal(section().querySelector('[data-settings-feishu-unbind]'), null, 'the unbind button disappears after success')
    assert.match(section().querySelector('[data-settings-feishu-notice]')?.textContent ?? '', /Feishu channel unbound\./)
    assert.equal(section().querySelector('[data-settings-feishu-write-error]'), null)
  })
})

test('unbound and unset states offer no unbind, and a busy unbind is disabled and ignores duplicate clicks', async () => {
  const t = createTranslator(en)
  for (const state of ['unset', 'unbound'] as const) {
    const idle = createSettingsHost(readBody({ feishuBinding: feishuFixture({ bound: false, state }) }))
    await renderSettings({ t, fetch: idle.fetch }, (container) => {
      const section = container.querySelector('[data-settings-feishu]')!
      assert.equal(section.getAttribute('data-settings-feishu-state'), state)
      assert.equal(section.querySelector('[data-settings-feishu-unbind]'), null, `${state} offers no unbind button`)
    })
  }

  let releasePost: ((response: FakeResponse) => void) | undefined
  const calls: FetchCall[] = []
  const persistedBound = readBody({
    feishuBinding: feishuFixture({
      bound: false,
      state: 'bound',
      unboundReason: 'the saved profile is unavailable',
    }),
  })
  const unbound = readBody({ feishuBinding: feishuFixture({ bound: false, state: 'unbound' }) })
  const fetchImpl: FakeFetch = async (url, init) => {
    calls.push({ url, ...(init === undefined ? {} : { init }) })
    const method = (init?.method ?? 'GET').toUpperCase()
    if (method === 'GET') return jsonResponse(calls.length === 1 ? persistedBound : unbound)
    return await new Promise<FakeResponse>((resolve) => { releasePost = resolve })
  }
  await renderSettings({ t, fetch: fetchImpl }, async (container) => {
    const section = () => container.querySelector('[data-settings-feishu]')!
    await click(button(section(), '[data-settings-feishu-unbind]'))
    assert.equal(calls.length, 2, 'the first click sends the unbind POST')
    assert.equal(section().getAttribute('data-settings-feishu-busy'), 'unbind')
    const pending = button(section(), '[data-settings-feishu-unbind]')
    assert.equal(pending.disabled, true, 'the unbind button is disabled while busy')
    assert.equal(pending.textContent?.trim(), 'Unbinding…')
    assert.equal(button(section(), '[data-settings-feishu-submit]').disabled, true)
    assert.equal(button(section(), '[data-settings-feishu-reload]').disabled, true)
    await click(pending)
    assert.equal(calls.length, 2, 'a duplicate click while busy sends nothing')

    assert.ok(releasePost, 'the unbind POST is in flight')
    await act(async () => {
      releasePost!(jsonResponse({
        action: 'controller-feishu-binding-unbind',
        bound: false,
        state: 'unbound',
        unboundAt: BOUND_AT,
        message: 'Controller Feishu binding unbound.',
      }))
    })
    await settle()
    assert.equal(calls.length, 3, 'the successful unbind still re-reads the settings snapshot once')
    assert.equal(calls[2]?.init?.method, 'GET')
    assert.equal(section().getAttribute('data-settings-feishu-state'), 'unbound')
    assert.equal(section().querySelector('[data-settings-feishu-unbind]'), null)
    assert.equal(button(section(), '[data-settings-feishu-submit]').disabled, false)
    assert.match(section().querySelector('[data-settings-feishu-notice]')?.textContent ?? '', /Feishu channel unbound\./)
  })
})

test('a lark-cli bind failure is readable and is never shown as a successful bind', async () => {
  const t = createTranslator(en)
  const calls: FetchCall[] = []
  const fetchImpl: FakeFetch = async (url, init) => {
    calls.push({ url, ...(init === undefined ? {} : { init }) })
    if ((init?.method ?? 'GET') === 'GET') return jsonResponse(readBody())
    return errorResponse(502, 'discovery-failed', 'lark-cli exited with code 2: profile free-bot is not logged in')
  }
  await renderSettings({ t, fetch: fetchImpl }, async (container) => {
    const section = () => container.querySelector('[data-settings-feishu]')!
    await click(button(section(), '[data-settings-feishu-submit]'))
    assert.equal(calls.length, 2, 'a refused bind issues no success refresh')
    assert.equal(calls[1]?.init?.method, 'POST')
    assert.equal(calls[1]?.url, SETTINGS_PATH)
    const error = section().querySelector('[data-settings-feishu-write-error]')
    assert.ok(error, 'the write error is rendered')
    assert.equal(error.getAttribute('role'), 'alert')
    assert.match(error.textContent ?? '', /Could not change the Feishu channel binding: lark-cli exited with code 2/)
    assert.equal(section().querySelector('[data-settings-feishu-notice]'), null)
    assert.equal(section().getAttribute('data-settings-feishu-state'), 'unset', 'the displayed binding stays unbound')
    assert.match(section().querySelector('[data-settings-feishu-unbound-label]')?.textContent ?? '', /Not bound/)
    assert.equal(calls.some(call => call.url !== SETTINGS_PATH), false)
  })
})

test('candidate discovery errors and an empty candidate list are shown readably and disable binding', async () => {
  const t = createTranslator(en)
  const withError = createSettingsHost(readBody({
    feishuBinding: feishuFixture({
      candidates: [],
      candidatesError: { code: 'discovery-failed', message: 'lark-cli is not installed or not on PATH' },
    }),
  }))
  await renderSettings({ t, fetch: withError.fetch }, async (container) => {
    const section = container.querySelector('[data-settings-feishu]')!
    const error = section.querySelector('[data-settings-feishu-candidates-error]')
    assert.ok(error, 'the candidate discovery error is rendered')
    assert.equal(error.getAttribute('role'), 'alert')
    assert.match(error.textContent ?? '', /Could not list the dedicated bot p2p chats: lark-cli is not installed/)
    assert.equal(section.querySelectorAll('[data-settings-feishu-candidate]').length, 0)
    const submit = button(section, '[data-settings-feishu-submit]')
    assert.equal(submit.disabled, true, 'no candidate means binding is disabled')
    await click(submit)
    assert.equal(withError.calls.length, 1, 'a disabled bind sends no POST')
    assert.equal(section.querySelector('[data-settings-feishu-notice]'), null, 'a discovery error is never a success')
  })

  const withoutCandidates = createSettingsHost(readBody({
    feishuBinding: feishuFixture({ candidates: [] }),
  }))
  await renderSettings({ t, fetch: withoutCandidates.fetch }, async (container) => {
    const section = container.querySelector('[data-settings-feishu]')!
    assert.match(
      section.querySelector('[data-settings-feishu-no-candidates]')?.textContent ?? '',
      /No dedicated-bot p2p chat was found/,
    )
    assert.equal(button(section, '[data-settings-feishu-submit]').disabled, true)
    assert.equal(section.querySelector('[data-settings-feishu-notice]'), null)
  })
})

test('with no current controller, binding controls are disabled with the reason while unbind stays available', async () => {
  const host = createSettingsHost(readBody({
    feishuBinding: boundFeishuFixture({
      controllerAvailable: false,
      controllerSessionId: undefined,
      message: 'No current Portfolio Controller is recorded.',
    }),
  }))
  const t = createTranslator(en)
  await renderSettings({ t, fetch: host.fetch }, async (container) => {
    const section = container.querySelector('[data-settings-feishu]')!
    assert.equal(section.getAttribute('data-settings-feishu-controller-available'), 'false')
    const reason = section.querySelector('[data-settings-feishu-no-controller]')
    assert.ok(reason, 'the no-controller reason is shown')
    assert.match(reason.textContent ?? '', /No current Portfolio Controller is recorded/)
    assert.match(reason.textContent ?? '', /Binding and rebinding are disabled/)
    const submit = button(section, '[data-settings-feishu-submit]')
    assert.equal(submit.disabled, true, 'bind / rebind is disabled without a current controller')
    assert.equal(submit.getAttribute('data-settings-feishu-submit-action'), 'rebind')
    for (const radio of Array.from(section.querySelectorAll<HTMLInputElement>('input[type="radio"]'))) {
      assert.equal(radio.disabled, true, 'candidate selection is disabled while binding is unavailable')
    }
    const unbind = button(section, '[data-settings-feishu-unbind]')
    assert.equal(unbind.disabled, false, 'unbinding does not need a current controller')
    await click(submit)
    assert.equal(host.calls.length, 1, 'the disabled bind control sends nothing')
    await click(unbind)
    assert.equal(host.calls.length, 3, 'unbind still POSTs and re-reads')
    assert.deepEqual(postBody(host.calls[1]!), { action: 'controller-feishu-binding-unbind' })
    assert.match(section.querySelector('[data-settings-feishu-notice]')?.textContent ?? '', /Feishu channel unbound\./)
  })
})

test('the deployment section renders every snapshot leaf in runtime / notifications / verification groups with no editable control', async () => {
  const host = createSettingsHost(readBody())
  const t = createTranslator(en)
  await renderSettings({ t, fetch: host.fetch }, (container) => {
    const deployment = container.querySelector('[data-settings-deployment]')!
    assert.match(deployment.querySelector('[data-settings-deployment-source]')?.textContent ?? '', /profile Config/)
    assert.match(deployment.querySelector('[data-settings-deployment-source]')?.textContent ?? '', /cordis\.patch/)
    assert.match(deployment.querySelector('[data-settings-deployment-source]')?.textContent ?? '', /read-only|never writes/i)
    assert.match(deployment.querySelector('[data-settings-deployment-scope-note]')?.textContent ?? '', /Workspace/)
    assert.match(deployment.textContent ?? '', /Deployment parameters \(read-only\)/)

    const actual: Record<string, Record<string, string>> = {}
    for (const group of Array.from(deployment.querySelectorAll('[data-settings-deployment-group]'))) {
      const groupId = group.getAttribute('data-settings-deployment-group') ?? ''
      const rows: Record<string, string> = {}
      for (const item of Array.from(group.querySelectorAll('[data-settings-deployment-item]'))) {
        const path = item.getAttribute('data-settings-deployment-item') ?? ''
        const value = item.querySelector(`[data-settings-deployment-value="${path}"]`)?.textContent?.trim() ?? ''
        rows[path] = value
      }
      actual[groupId] = rows
    }
    assert.deepEqual(actual, {
      runtime: {
        'worker.maxConcurrent': '3',
        'worker.globalMaxConcurrent': '6',
        'worker.timeoutMs': '1800000',
        'git.timeoutMs': '120000',
        'git.concurrency': '4',
        'run.heartbeatIntervalMs': '10000',
        'run.heartbeatTimeoutMs': '30000',
        'run.outputTailLines': '20',
        'rtk.enabled': 'true',
      },
      notification: {
        'notify.coalesce.windowMs': '600000',
        'notify.coalesce.maxEvents': '10',
        'notify.bucket.capacity': '30',
        'notify.bucket.refillMs': '120000',
        'notify.quietHours.allow': '[]',
        'notify.quietHours.timeZone': 'Asia/Shanghai',
        'notify.quietHours.perChat.oc_group.enabled': 'false',
        'notify.quietHours.perChat.oc_group.start': '01:00',
        'notify.quietHours.perChat.oc_group.end': '02:00',
        'notify.quietHours.perChat.oc_group.allow': '["completed"]',
        'notify.larkCli.transport': 'lark-cli',
        'notify.larkCli.command': '/opt/lark-cli',
        'notify.larkCli.profile': PROFILE,
        'notify.larkCli.chatAllowlist': '["oc_a","oc_b"]',
        'notify.larkCli.cardCallbacks': 'true',
      },
      verification: {
        'verify.timing': 'closeout',
        'verify.repos.api.command': 'pnpm test',
        'verify.repos.api.timeoutMs': '300000',
        'verify.repos.contract.command': 'pnpm check',
        'verify.repos.contract.timeoutMs': '900000',
      },
    })

    // The overlaid Config window is never rendered as an effective value: the
    // read-only area shows only the snapshot leaves the Host actually returns.
    const notificationRows = actual.notification ?? {}
    for (const removed of ['enabled', 'start', 'end', 'digestAt']) {
      assert.equal(
        `notify.quietHours.${removed}` in notificationRows,
        false,
        `the read-only area renders no notify.quietHours.${removed} row`,
      )
    }
    assert.equal(deployment.querySelector('[data-settings-deployment-item="notify.quietHours.enabled"]'), null)
    assert.equal(deployment.querySelector('[data-settings-deployment-item="notify.quietHours.start"]'), null)
    assert.equal(deployment.querySelector('[data-settings-deployment-item="notify.quietHours.end"]'), null)
    assert.equal(deployment.querySelector('[data-settings-deployment-item="notify.quietHours.digestAt"]'), null)
    const notificationText = deployment.querySelector('[data-settings-deployment-group="notification"]')?.textContent ?? ''
    assert.equal(notificationText.includes('notify.quietHours.enabled'), false)
    assert.equal(notificationText.includes('notify.quietHours.start'), false)
    assert.equal(notificationText.includes('notify.quietHours.end'), false)
    assert.equal(notificationText.includes('notify.quietHours.digestAt'), false)

    assert.equal(
      deployment.querySelectorAll('input, textarea, select, button, [contenteditable]').length,
      0,
      'the read-only deployment area contains no editable control',
    )
    assert.equal(deployment.querySelectorAll('[role="textbox"]').length, 0)
    assert.equal(deployment.querySelectorAll('[data-settings-deployment-group]').length, 3)
    // The three groups appear in runtime → notification → verification order.
    assert.deepEqual(
      Array.from(deployment.querySelectorAll('[data-settings-deployment-group]'))
        .map(group => group.getAttribute('data-settings-deployment-group')),
      ['runtime', 'notification', 'verification'],
    )
  })
})

test('empty strings, lists, and maps in the deployment snapshot are still explicitly shown', async () => {
  const defaults = {
    ...DEPLOYMENT,
    notify: {
      ...DEPLOYMENT.notify,
      quietHours: { ...DEPLOYMENT.notify.quietHours, perChat: {}, allow: [] },
      larkCli: { ...DEPLOYMENT.notify.larkCli, profile: '', chatAllowlist: [], cardCallbacks: false },
    },
    verify: { timing: 'each', repos: {} },
  }
  const t = createTranslator(en)
  await renderSettings({ t, fetch: createSettingsHost(readBody({ deployment: defaults })).fetch }, (container) => {
    const value = (path: string) => container.querySelector(`[data-settings-deployment-value="${path}"]`)?.textContent ?? ''
    assert.equal(value('notify.larkCli.profile'), '(empty)')
    assert.equal(value('notify.larkCli.chatAllowlist'), '[]')
    assert.equal(value('notify.quietHours.allow'), '[]')
    assert.equal(value('notify.quietHours.perChat'), '{}')
    assert.equal(value('verify.repos'), '{}')
    assert.equal(value('notify.larkCli.cardCallbacks'), 'false')
  })
  const tZh = createTranslator(zh)
  await renderSettings({ t: tZh, fetch: createSettingsHost(readBody({ deployment: defaults })).fetch }, (container) => {
    assert.equal(container.querySelector('[data-settings-deployment-value="notify.larkCli.profile"]')?.textContent, '（空）')
    assert.match(container.querySelector('[data-settings-deployment-source]')?.textContent ?? '', /profile Config/)
    assert.match(container.querySelector('[data-settings-deployment-source]')?.textContent ?? '', /cordis\.patch/)
  })
})

test('an unavailable route is readable, renders no settings sections, and recovers on retry', async () => {
  const t = createTranslator(en)
  const calls: FetchCall[] = []
  let first = true
  const fetchImpl: FakeFetch = async (url, init) => {
    calls.push({ url, ...(init === undefined ? {} : { init }) })
    if (first) {
      first = false
      return textResponse('<html><body>Not found</body></html>', 404)
    }
    return jsonResponse(readBody())
  }
  await renderSettings({ t, fetch: fetchImpl }, async (container) => {
    const unavailable = container.querySelector('[data-settings-unavailable]')
    assert.ok(unavailable, 'the unavailable state is rendered')
    assert.equal(unavailable.getAttribute('role'), 'alert')
    assert.match(unavailable.textContent ?? '', /Superagent settings are unavailable from this Host/)
    assert.equal(container.querySelector('[data-settings-feishu]'), null)
    assert.equal(container.querySelector('[data-settings-deployment]'), null)
    assert.equal(calls.length, 1)
    assert.equal(calls[0]?.url, SETTINGS_PATH)
    assert.equal(calls[0]?.init?.method, 'GET')

    await click(button(container, '[data-settings-retry]'))
    assert.equal(calls.length, 2, 'retry issues another GET to the settings route')
    assert.equal(calls[1]?.url, SETTINGS_PATH)
    assert.equal(container.querySelector('[data-settings-unavailable]'), null)
    assert.ok(container.querySelector('[data-settings-feishu]'))
    assert.ok(container.querySelector('[data-settings-deployment]'))
  })
})

test('a transport failure is reported as unavailable with its readable detail', async () => {
  const t = createTranslator(en)
  const fetchImpl: FakeFetch = async () => {
    throw new Error('connection refused')
  }
  await renderSettings({ t, fetch: fetchImpl }, (container) => {
    const unavailable = container.querySelector('[data-settings-unavailable]')
    assert.ok(unavailable)
    assert.match(unavailable.textContent ?? '', /Superagent settings are unavailable from this Host/)
    assert.match(unavailable.querySelector('[data-settings-unavailable-detail]')?.textContent ?? '', /connection refused/)
  })
})

test('a real settings route error is shown readably and is never treated as an empty page', async () => {
  const t = createTranslator(en)
  const fetchImpl: FakeFetch = async () => errorResponse(
    403,
    'owner-required',
    'The Superagent settings route requires the authenticated owner peer.',
  )
  await renderSettings({ t, fetch: fetchImpl }, (container) => {
    const error = container.querySelector('[data-settings-error]')
    assert.ok(error, 'the route error state is rendered')
    assert.equal(error.getAttribute('role'), 'alert')
    assert.match(
      error.textContent ?? '',
      /Could not load Superagent settings: The Superagent settings route requires the authenticated owner peer\./,
    )
    assert.equal(container.querySelector('[data-settings-deployment]'), null)
    assert.equal(container.querySelector('[data-settings-unavailable]'), null)
  })
})

test('a failed reload keeps the already loaded settings and shows a readable refresh error', async () => {
  const t = createTranslator(en)
  let reads = 0
  const fetchImpl: FakeFetch = async (_url, init) => {
    if ((init?.method ?? 'GET') === 'GET') {
      reads += 1
      if (reads === 1) return jsonResponse(readBody({ feishuBinding: boundFeishuFixture() }))
      return errorResponse(503, 'unavailable', 'The settings route is temporarily unavailable.')
    }
    return errorResponse(400, 'unknown-action', 'unexpected write')
  }
  await renderSettings({ t, fetch: fetchImpl }, async (container) => {
    assert.ok(container.querySelector('[data-settings-feishu]'))
    await click(button(container, '[data-settings-feishu-reload]'))
    const refreshError = container.querySelector('[data-settings-refresh-error]')
    assert.ok(refreshError, 'the refresh error is shown')
    assert.equal(refreshError.getAttribute('role'), 'alert')
    assert.match(
      refreshError.textContent ?? '',
      /Could not reload Superagent settings: The settings route is temporarily unavailable\./,
    )
    assert.ok(container.querySelector('[data-settings-feishu-chat-id]'), 'the last loaded binding stays visible')
    assert.ok(container.querySelector('[data-settings-deployment]'), 'the last loaded snapshot stays visible')
  })
})
