import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'

const require = createRequire(import.meta.url)

type Translate = (key: string, params?: Record<string, string | number>) => string

interface Registration {
  spec: { name: string; key?: string; id?: string; order?: number; locale?: string }
  component: React.ComponentType<{ sessionId?: string; t?: Translate }>
}

interface ClientModule {
  name: string
  inject: readonly string[]
  apply(ctx: unknown): void
  messages: { zh: Record<string, string>; en: Record<string, string> }
}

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

function jsonResponse(value: unknown, status = 200): FakeResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(value),
  }
}

function loadClient(fetchImpl: FakeFetch): ClientModule {
  let factory: ((require: NodeRequire) => ClientModule) | undefined
  let id: string | undefined
  const window = {
    __ModuleLoader__: {
      load(entry: { id: string; factory: (require: NodeRequire) => ClientModule }) {
        id = entry.id
        factory = entry.factory
      },
    },
    location: { origin: 'http://host.test' },
  }
  const code = readFileSync(new URL('../../lib/client.js', import.meta.url), 'utf8')
  runInNewContext(code, { window, console, fetch: fetchImpl }, { filename: 'lib/client.js' })
  assert.equal(id, 'dsh-superagent-workbench')
  assert.ok(factory)
  return factory(require)
}

function createClientContext() {
  const registrations: Registration[] = []
  let commandCalls = 0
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
    remote: {
      commands: {
        execute() {
          commandCalls += 1
          throw new Error('the Environment repository rows must not use the superagent-workspace command protocol')
        },
      },
    },
    effect(callback: () => (() => void) | void) {
      return callback()
    },
  }
  return { ctx, registrations, commandCalls: () => commandCalls }
}

function translator(dictionary: Record<string, string>): Translate {
  return (key, params) => {
    const template = dictionary[key] ?? key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/g, (match, name: string) => (
      name in params ? String(params[name]) : match
    ))
  }
}

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
  const globals = globalThis as unknown as Record<string, unknown>
  const saved = {
    window: globals.window,
    document: globals.document,
    HTMLElement: globals.HTMLElement,
    Event: globals.Event,
    Node: globals.Node,
    IS_REACT_ACT_ENVIRONMENT: globals.IS_REACT_ACT_ENVIRONMENT,
  }
  globals.window = dom.window
  globals.document = dom.window.document
  globals.HTMLElement = dom.window.HTMLElement
  globals.Event = dom.window.Event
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

async function renderRows(
  component: Registration['component'],
  props: { sessionId?: string; t?: Translate },
  run: (container: HTMLElement) => Promise<void> | void,
) {
  const { restore } = installDom()
  const { createRoot } = await import('react-dom/client')
  const container = globalThis.document.createElement('div')
  globalThis.document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(React.createElement(component, props))
    })
    await settle()
    await run(container)
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    restore()
  }
}

function environmentRegistration(mod: ClientModule) {
  const client = createClientContext()
  mod.apply(client.ctx)
  const registration = client.registrations.find(
    candidate => candidate.spec.name === 'conversation.session.panel.environment.row',
  )
  assert.ok(registration, 'the Environment row slot is registered')
  return { client, registration }
}

const REPOSITORIES = [
  { repo: 'api', type: 'dev', branch: 'feat/x', clean: true },
  { repo: 'web', type: 'dev', branch: 'dev', clean: false },
  {
    repo: 'contract',
    type: 'contract',
    contract: 'v1.3.0',
    commit: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0',
    shortCommit: 'a1b2c3d',
  },
  { repo: 'upstream', type: 'reference' },
  { repo: 'docs', type: 'reference' },
]

test('renders the dev, contract, and reference rows from the read-only repositories action', async () => {
  const calls: FetchCall[] = []
  const mod = loadClient(async (input, init) => {
    calls.push({ url: input, ...(init === undefined ? {} : { init }) })
    return jsonResponse({ workspace: '/w/remote', repositories: REPOSITORIES })
  })
  const { client, registration } = environmentRegistration(mod)

  assert.equal(registration.spec.id, 'superagent.environment.repositories')
  assert.equal(registration.spec.order, 10, 'the rows sit after the project row and before the forge rows at 20/30/40')
  assert.equal(registration.spec.locale, 'superagent-workbench')

  const t = translator(mod.messages.en)
  await renderRows(registration.component, { sessionId: 'session-1', t }, (container) => {
    assert.equal(calls.length, 1, 'the component reads the repositories action once on mount')
    const url = new URL(calls[0]!.url)
    assert.equal(url.pathname, '/superagent-workbench/api/read')
    assert.equal(url.searchParams.get('action'), 'repositories')
    assert.equal(url.searchParams.get('sessionId'), 'session-1')
    assert.equal(calls[0]!.init?.method, 'GET')

    const rows = Array.from(container.querySelectorAll('[data-session-panel-row]'))
    assert.deepEqual(
      rows.map(row => row.getAttribute('data-environment-repository-group')),
      ['dev', 'contract', 'reference'],
      'three rows, one per repository kind, in dev/contract/reference order',
    )

    const dev = rows[0]!.textContent ?? ''
    assert.match(dev, /Development repositories/)
    assert.match(dev, /api \(feat\/x, clean\)/)
    assert.match(dev, /web \(dev, dirty\)/)

    const contract = rows[1]!.textContent ?? ''
    assert.match(contract, /Contract repositories/)
    assert.match(contract, /contract \(v1\.3\.0 @ a1b2c3d\)/)

    const reference = rows[2]!.textContent ?? ''
    assert.match(reference, /Reference repositories/)
    assert.match(reference, /upstream · docs/)
    assert.equal(reference.includes('clean'), false)
    assert.equal(reference.includes('v1.3.0'), false)

    assert.equal(client.commandCalls(), 0, 'the rows never call the superagent-workspace command')
  })
})

test('empty, unbound, absent, failed, and malformed responses render no rows and do not throw', async () => {
  const cases: Array<{ name: string; fetch: FakeFetch }> = [
    {
      name: 'empty table',
      fetch: async () => jsonResponse({ workspace: '/w/remote', repositories: [] }),
    },
    {
      name: 'unbound/unknown Workspace',
      fetch: async () => jsonResponse({ workspace: null, repositories: [] }),
    },
    {
      name: 'route unavailable',
      fetch: async () => jsonResponse({ error: { code: 'not-found', message: 'no route' } }, 404),
    },
    {
      name: 'transport failure',
      fetch: async () => {
        throw new Error('connection refused')
      },
    },
    {
      name: 'malformed success body',
      fetch: async () => ({
        ok: true,
        status: 200,
        text: async () => 'not json',
      }),
    },
    {
      name: 'unexpected repository shape',
      fetch: async () => jsonResponse({ workspace: '/w/remote', repositories: [{ repo: 42 }] }),
    },
  ]

  for (const testCase of cases) {
    const mod = loadClient(testCase.fetch)
    const { registration } = environmentRegistration(mod)
    const t = translator(mod.messages.en)
    await renderRows(registration.component, { sessionId: 'session-1', t }, (container) => {
      assert.equal(
        container.querySelectorAll('[data-session-panel-row]').length,
        0,
        `${testCase.name} renders no row`,
      )
      assert.equal(container.textContent, '', `${testCase.name} renders no error copy`)
    })
  }
})

test('only kinds that have repositories render, and absent worktrees/tags stay readable', async () => {
  const mod = loadClient(async () => jsonResponse({
    workspace: '/w/remote',
    repositories: [
      { repo: 'ghost', type: 'dev' },
      { repo: 'contract', type: 'contract', contract: 'v9.9.9' },
    ],
  }))
  const { registration } = environmentRegistration(mod)
  const t = translator(mod.messages.en)
  await renderRows(registration.component, { sessionId: 'session-1', t }, (container) => {
    const rows = Array.from(container.querySelectorAll('[data-session-panel-row]'))
    assert.deepEqual(rows.map(row => row.getAttribute('data-environment-repository-group')), ['dev', 'contract'])
    assert.match(rows[0]!.textContent ?? '', /ghost \(branch unknown, state unknown\)/)
    assert.match(rows[1]!.textContent ?? '', /contract \(v9\.9\.9 @ tag not found\)/)
  })
})

test('Chinese copy comes from the plugin message dictionary', async () => {
  const mod = loadClient(async () => jsonResponse({ workspace: '/w/remote', repositories: REPOSITORIES }))
  const { registration } = environmentRegistration(mod)
  const t = translator(mod.messages.zh)
  await renderRows(registration.component, { sessionId: 'session-1', t }, (container) => {
    const rows = Array.from(container.querySelectorAll('[data-session-panel-row]'))
    assert.equal(rows.length, 3)
    assert.match(rows[0]!.textContent ?? '', /开发仓库/)
    assert.match(rows[0]!.textContent ?? '', /api \(feat\/x, 干净\)/)
    assert.match(rows[0]!.textContent ?? '', /web \(dev, 脏\)/)
    assert.match(rows[1]!.textContent ?? '', /契约仓库/)
    assert.match(rows[1]!.textContent ?? '', /v1\.3\.0 @ a1b2c3d/)
    assert.match(rows[2]!.textContent ?? '', /参考仓库/)
    assert.match(rows[2]!.textContent ?? '', /upstream · docs/)

    for (const key of [
      'environment.group.dev',
      'environment.group.contract',
      'environment.group.reference',
      'environment.repo.clean',
      'environment.repo.dirty',
      'environment.repo.unknownState',
      'environment.repo.unknownBranch',
      'environment.repo.noContractTag',
      'environment.repo.tagMissing',
    ]) {
      assert.equal(typeof mod.messages.zh[key as keyof typeof mod.messages.zh], 'string', key)
      assert.equal(typeof mod.messages.en[key as keyof typeof mod.messages.en], 'string', key)
    }
  })
})
