import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'

const require = createRequire(import.meta.url)
const COMMAND_PREFIX = '/superagent-workspace '

interface Registration {
  spec: { name: string; key?: string; id?: string }
  component: React.ComponentType<{ sessionId?: string }>
}

interface ClientModule {
  name: string
  inject: readonly string[]
  apply(ctx: unknown): void
  messages: { en: Record<string, string>; zh: Record<string, string> }
}

interface PanelRequest {
  agentId: string
  line: string
  attachments: readonly unknown[]
}

type RemoteResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string } }

interface FakeResponse {
  ok: boolean
  status: number
  text(): Promise<string>
}

type FakeFetch = (input: string, init?: RequestInit) => Promise<FakeResponse>

interface ReadCall {
  action: string
  sessionId: string
}

function jsonResponse(value: unknown, status = 200): FakeResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(value),
  }
}

interface CommandExecution {
  commandId: string
  result:
    | { kind: 'success'; text?: string }
    | { kind: 'error'; text: string }
}

function loadClient(options: { fetch?: FakeFetch } = {}): ClientModule {
  let factory: ((require: NodeRequire) => ClientModule) | undefined
  let id: string | undefined
  const window = {
    __ModuleLoader__: {
      load(entry: { id: string; factory: (require: NodeRequire) => ClientModule }) {
        id = entry.id
        factory = entry.factory
      },
    },
    ...(options.fetch === undefined ? {} : { location: { origin: 'http://localhost' } }),
  }
  const code = readFileSync(new URL('../../lib/client.js', import.meta.url), 'utf8')
  runInNewContext(code, {
    window,
    console,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  }, { filename: 'lib/client.js' })
  assert.equal(id, 'dsh-superagent-workbench')
  assert.ok(factory)
  return factory(require)
}

function commandSuccess(value: unknown): RemoteResult<CommandExecution> {
  return {
    ok: true,
    value: { commandId: 'cmd-test', result: { kind: 'success', text: JSON.stringify(value) } },
  }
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

async function settle() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

async function click(button: HTMLButtonElement) {
  await act(async () => {
    button.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true }))
  })
  await settle()
}

type ControllerSessionAnswer = 'exists' | 'missing' | 'invalid'

function createHarness(
  controllerSessionId: string,
  options: { controllerSession?: ControllerSessionAnswer } = {},
) {
  const requests: PanelRequest[] = []
  const reads: ReadCall[] = []
  const fetch: FakeFetch = async (input) => {
    const url = new URL(input)
    const action = url.searchParams.get('action') ?? ''
    if (action !== 'controller-session' || options.controllerSession === undefined) {
      return { ok: false, status: 404, text: async () => '' }
    }
    reads.push({ action, sessionId: url.searchParams.get('sessionId') ?? '' })
    if (options.controllerSession === 'missing') return jsonResponse(null)
    if (options.controllerSession === 'invalid') return jsonResponse({ sessionId: '' })
    return jsonResponse({
      sessionId: controllerSessionId,
      name: 'portfolio-controller',
      created: false,
      prompted: true,
      workspaceBound: false,
      message: 'recorded',
    })
  }
  const execute = async (
    agentId: string,
    line: string,
    attachments: readonly unknown[],
  ): Promise<RemoteResult<CommandExecution | undefined>> => {
    requests.push({ agentId, line, attachments: [...attachments] })
    assert.ok(line.startsWith(COMMAND_PREFIX), `unexpected command line ${line}`)
    const request = JSON.parse(line.slice(COMMAND_PREFIX.length))
    if (request.action === 'overview') {
      return commandSuccess({ workspaces: [], init: { found: false } })
    }
    if (request.action === 'controller-session') {
      return commandSuccess({
        sessionId: controllerSessionId,
        name: 'portfolio-controller',
        created: true,
        prompted: true,
        workspaceBound: false,
        message: 'created',
      })
    }
    throw new Error(`unexpected request ${JSON.stringify(request)}`)
  }
  return { execute, requests, reads, fetch }
}

async function withPanel(
  options: {
    navigation?: boolean
    t?: (key: string, params?: Record<string, string | number>) => string
    controllerSession?: ControllerSessionAnswer
  },
  run: (context: {
    container: HTMLElement
    opened: string[]
    requests: PanelRequest[]
    reads: ReadCall[]
  }) => Promise<void>,
) {
  const harness = createHarness('controller-session-1', {
    ...(options.controllerSession === undefined ? {} : { controllerSession: options.controllerSession }),
  })
  const mod = loadClient({ fetch: harness.fetch })
  const registrations: Registration[] = []
  const opened: string[] = []
  const ctx = {
    slots: {
      inject(_name: string, register: () => () => void) {
        return register()
      },
      register(spec: Registration['spec'], component: unknown) {
        registrations.push({ spec, component: component as Registration['component'] })
        return () => {}
      },
    },
    sidebarRightTabs: {
      register() {
        return () => {}
      },
    },
    remote: { commands: { execute: harness.execute } },
    ...(options.navigation === false
      ? {}
      : {
        get: (name: string) => name === 'uiWorkspace'
          ? { openSession: (sessionId: string) => { opened.push(sessionId) } }
          : undefined,
      }),
    effect(callback: () => () => void) {
      return callback()
    },
  }
  mod.apply(ctx)
  const Body = registrations.find(registration => registration.spec.name === 'sidebar.right.pane.tab')?.component
  assert.ok(Body, 'panel body is registered')
  const { dom, restore } = installDom()
  const { createRoot } = await import('react-dom/client')
  const container = dom.window.document.createElement('div')
  dom.window.document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(React.createElement(Body, {
        sessionId: 'session-1',
        ...(options.t === undefined ? {} : { t: options.t }),
      }))
    })
    await settle()
    await run({ container, opened, requests: harness.requests, reads: harness.reads })
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    restore()
  }
}

test('the panel controller entry reads an existing controller Session through the read route with no controller-session command', async () => {
  await withPanel({ controllerSession: 'exists' }, async ({ container, opened, requests, reads }) => {
    const entry = container.querySelector<HTMLElement>('[data-controller-entry]')
    assert.ok(entry, 'the panel has a Portfolio Controller entry')
    assert.match(entry.textContent ?? '', /Portfolio Controller/)
    const button = entry.querySelector<HTMLButtonElement>('button')
    assert.ok(button, 'the controller entry is actionable')
    assert.equal(button.getAttribute('aria-label'), 'Open the Portfolio Controller Session')
    assert.deepEqual(reads, [], 'mounting does not read the controller Session')
    const before = requests.length
    await click(button)
    assert.deepEqual(opened, ['controller-session-1'])
    assert.deepEqual(reads, [{ action: 'controller-session', sessionId: 'session-1' }],
      'the existing controller id comes from the read-only route')
    assert.equal(requests.length, before, 'opening an existing controller executes no command at all')
    assert.equal(
      requests.some(request => request.line.includes('"controller-session"')),
      false,
      'no commands.execute carries controller-session',
    )
  })
})

test('the panel controller entry still ensures through the controller-session command when the read route reports no controller', async () => {
  await withPanel({ controllerSession: 'missing' }, async ({ container, opened, requests, reads }) => {
    const entry = container.querySelector<HTMLElement>('[data-controller-entry]')
    assert.ok(entry, 'the panel has a Portfolio Controller entry')
    const button = entry.querySelector<HTMLButtonElement>('button')
    assert.ok(button, 'the controller entry is actionable')
    const before = requests.length
    await click(button)
    assert.deepEqual(opened, ['controller-session-1'])
    assert.deepEqual(reads, [{ action: 'controller-session', sessionId: 'session-1' }],
      'the empty read route answer triggers the command fallback')
    const controllerRequests = requests.slice(before)
      .map(request => JSON.parse(request.line.slice(COMMAND_PREFIX.length)))
      .filter(request => request.action === 'controller-session')
    assert.deepEqual(controllerRequests, [{ action: 'controller-session' }],
      'a missing controller still goes through the ensure command')
  })
})

test('the panel validates the read-route controller sessionId and does not fall back on a malformed value', async () => {
  await withPanel({ controllerSession: 'invalid' }, async ({ container, opened, requests, reads }) => {
    const button = container.querySelector<HTMLButtonElement>('[data-controller-entry] button')
    assert.ok(button, 'the controller entry is actionable')
    const before = requests.length
    await click(button)
    assert.deepEqual(opened, [], 'a malformed sessionId opens nothing')
    assert.deepEqual(reads, [{ action: 'controller-session', sessionId: 'session-1' }])
    assert.equal(requests.length, before, 'a malformed read-route value never falls back to the command')
    assert.match(
      container.textContent ?? '',
      /Unexpected response from the Portfolio Controller session operation\./,
      'readControllerSession rejects the returned sessionId',
    )
  })
})

test('the controller entry shows a non-clickable hint when Session navigation is unavailable', async () => {
  await withPanel({ navigation: false }, async ({ container }) => {
    const entry = container.querySelector<HTMLElement>('[data-controller-entry]')
    assert.ok(entry)
    assert.equal(entry.querySelector('button'), null, 'no dead open button')
    assert.match(entry.textContent ?? '', /navigation is unavailable/i)
  })
})

test('the panel controller entry follows the Client locale dictionary in both zh and en', async () => {
  const mod = loadClient()
  const translator = (dictionary: Record<string, string>) => (
    (key: string, params?: Record<string, string | number>) => {
      const template = dictionary[key] ?? key
      if (params === undefined) return template
      return template.replace(/\{(\w+)\}/g, (match, name: string) => (
        name in params ? String(params[name]) : match
      ))
    }
  )
  await withPanel({ t: translator(mod.messages.zh) }, async ({ container }) => {
    const entry = container.querySelector<HTMLElement>('[data-controller-entry]')
    assert.ok(entry)
    assert.match(entry.textContent ?? '', /总控会话/)
    assert.match(entry.textContent ?? '', /打开总控会话/)
  })
  await withPanel({ t: translator(mod.messages.en) }, async ({ container }) => {
    const entry = container.querySelector<HTMLElement>('[data-controller-entry]')
    assert.ok(entry)
    assert.match(entry.textContent ?? '', /Portfolio Controller/)
    assert.match(entry.textContent ?? '', /Open Portfolio Controller/)
  })
})
