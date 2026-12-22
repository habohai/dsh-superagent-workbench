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

function repositoryItems(row: Element): string[] {
  return Array.from(row.querySelectorAll('[data-environment-repository-item]'))
    .map(item => item.textContent ?? '')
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

/** Two repositories of every kind, so dev, contract, and reference all fold. */
const MULTI_REPOSITORIES = [
  { repo: 'api', type: 'dev', branch: 'feat/x', clean: true },
  { repo: 'web', type: 'dev', branch: 'dev', clean: false },
  {
    repo: 'contract',
    type: 'contract',
    contract: 'v1.3.0',
    commit: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0',
    shortCommit: 'a1b2c3d',
  },
  { repo: 'schema', type: 'contract', contract: 'v1.4.0', shortCommit: 'b2c3d4e' },
  { repo: 'upstream', type: 'reference' },
  { repo: 'docs', type: 'reference' },
]

const MULTI_GROUP_ITEMS: Record<string, string[]> = {
  dev: ['api (feat/x, clean)', 'web (dev, dirty)'],
  contract: ['contract (v1.3.0 @ a1b2c3d)', 'schema (v1.4.0 @ b2c3d4e)'],
  reference: ['upstream', 'docs'],
}

const GROUP_TITLES: Record<string, string> = {
  dev: 'Development repositories',
  contract: 'Contract repositories',
  reference: 'Reference repositories',
}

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

    const dev = rows[0]!
    const devText = dev.textContent ?? ''
    assert.match(devText, /Development repositories/)
    assert.match(devText, /api \(feat\/x, clean\)/)
    assert.equal(devText.includes('web (dev, dirty)'), false, 'the dev group starts collapsed to its first repository')
    assert.deepEqual(repositoryItems(dev), ['api (feat/x, clean)'])
    assert.equal(dev.querySelector('[data-environment-repository-count]')?.textContent, '2')
    assert.equal(
      dev.querySelector('button[data-environment-repository-toggle]')?.getAttribute('aria-expanded'),
      'false',
    )

    const contract = rows[1]!
    assert.match(contract.textContent ?? '', /Contract repositories/)
    assert.match(contract.textContent ?? '', /contract \(v1\.3\.0 @ a1b2c3d\)/)
    assert.equal(contract.querySelector('button'), null, 'a single-repository group renders as before, with no expand control')
    assert.deepEqual(repositoryItems(contract), ['contract (v1.3.0 @ a1b2c3d)'])
    assert.equal(contract.querySelector('[data-environment-repository-count]')?.textContent, '1')

    const reference = rows[2]!
    const referenceText = reference.textContent ?? ''
    assert.match(referenceText, /Reference repositories/)
    assert.match(referenceText, /upstream/)
    assert.equal(referenceText.includes('docs'), false, 'the reference group starts collapsed to its first repository')
    assert.equal(referenceText.includes('clean'), false)
    assert.equal(referenceText.includes('v1.3.0'), false)
    assert.deepEqual(repositoryItems(reference), ['upstream'])
    assert.equal(
      reference.querySelector('button[data-environment-repository-toggle]')?.getAttribute('aria-expanded'),
      'false',
    )

    assert.equal(client.commandCalls(), 0, 'the rows never call the superagent-workspace command')
  })
})

test('every multi-repository group expands to one line per repository and collapses again', async () => {
  const mod = loadClient(async () => jsonResponse({ workspace: '/w/remote', repositories: MULTI_REPOSITORIES }))
  const { registration } = environmentRegistration(mod)
  const t = translator(mod.messages.en)
  await renderRows(registration.component, { sessionId: 'session-1', t }, async (container) => {
    const rows = Array.from(container.querySelectorAll('[data-session-panel-row]'))
    assert.deepEqual(
      rows.map(row => row.getAttribute('data-environment-repository-group')),
      ['dev', 'contract', 'reference'],
      'all three kinds are covered, dev included',
    )
    for (const row of rows) {
      const kind = row.getAttribute('data-environment-repository-group') ?? ''
      const expected = MULTI_GROUP_ITEMS[kind]!
      const toggle = row.querySelector<HTMLButtonElement>('button[data-environment-repository-toggle]')
      assert.ok(toggle, `${kind} has an expand button`)
      assert.equal(toggle.tagName, 'BUTTON', 'the control is a native keyboard-focusable button')
      assert.equal(toggle.getAttribute('type'), 'button')
      assert.equal(toggle.getAttribute('aria-expanded'), 'false')
      assert.equal(toggle.getAttribute('aria-label'), `Show all 2 repositories in ${GROUP_TITLES[kind]!}`)
      const controls = toggle.getAttribute('aria-controls')
      assert.ok(controls, 'the button names the detail it controls')
      assert.equal(
        container.ownerDocument.getElementById(controls)?.getAttribute('data-row-part'),
        'detail',
      )
      assert.equal(row.querySelectorAll('[data-environment-repository-item]').length, 1)
      assert.deepEqual(repositoryItems(row), [expected[0]!], `${kind} shows only its first repository by default`)
      assert.equal(row.textContent?.includes(expected[1]!), false, `${kind} does not render the hidden repositories`)

      await act(async () => { toggle.click() })
      assert.equal(toggle.getAttribute('aria-expanded'), 'true')
      assert.equal(row.querySelectorAll('[data-environment-repository-item]').length, expected.length)
      assert.deepEqual(repositoryItems(row), expected, `${kind} shows every repository when expanded`)
      for (const item of Array.from(row.querySelectorAll<HTMLElement>('[data-environment-repository-item]'))) {
        assert.equal(item.style.display, 'block', 'each repository occupies its own line')
      }
      assert.equal(toggle.getAttribute('aria-label'), `Collapse ${GROUP_TITLES[kind]!}`)

      await act(async () => { toggle.click() })
      assert.equal(toggle.getAttribute('aria-expanded'), 'false')
      assert.equal(row.querySelectorAll('[data-environment-repository-item]').length, 1)
      assert.deepEqual(repositoryItems(row), [expected[0]!], `${kind} collapses back to one repository`)
    }
  })
})

test('single-repository groups render their one repository with no expand control', async () => {
  const mod = loadClient(async () => jsonResponse({
    workspace: '/w/remote',
    repositories: [
      { repo: 'solo-dev', type: 'dev', branch: 'main', clean: true },
      { repo: 'solo-contract', type: 'contract', contract: 'v2.0.0', shortCommit: '1234567' },
      { repo: 'solo-reference', type: 'reference' },
    ],
  }))
  const { registration } = environmentRegistration(mod)
  const t = translator(mod.messages.en)
  await renderRows(registration.component, { sessionId: 'session-1', t }, (container) => {
    const rows = Array.from(container.querySelectorAll('[data-session-panel-row]'))
    assert.deepEqual(rows.map(row => row.getAttribute('data-environment-repository-group')), ['dev', 'contract', 'reference'])
    const expected = ['solo-dev (main, clean)', 'solo-contract (v2.0.0 @ 1234567)', 'solo-reference']
    for (const [index, row] of rows.entries()) {
      assert.equal(row.querySelector('button'), null, 'a single-repository group has no expand button')
      assert.equal(row.querySelector('[data-environment-repository-toggle]'), null)
      assert.equal(row.querySelectorAll('[aria-expanded]').length, 0)
      assert.equal(row.querySelector('[data-environment-repository-count]')?.textContent, '1')
      assert.equal(row.querySelector('[data-row-part="trailing"]')?.textContent, '1')
      assert.equal(row.querySelectorAll('[data-environment-repository-item]').length, 1)
      assert.deepEqual(repositoryItems(row), [expected[index]!])
      assert.equal((row.textContent ?? '').includes(expected[index]!), true)
    }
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
  await renderRows(registration.component, { sessionId: 'session-1', t }, async (container) => {
    const rows = Array.from(container.querySelectorAll('[data-session-panel-row]'))
    assert.equal(rows.length, 3)
    assert.match(rows[0]!.textContent ?? '', /开发仓库/)
    assert.match(rows[0]!.textContent ?? '', /api \(feat\/x, 干净\)/)
    assert.equal((rows[0]!.textContent ?? '').includes('web (dev, 脏)'), false)
    const devToggle = rows[0]!.querySelector<HTMLButtonElement>('button[data-environment-repository-toggle]')
    assert.ok(devToggle)
    assert.equal(devToggle.getAttribute('aria-label'), '展开开发仓库的全部 2 个仓库')
    await act(async () => { devToggle.click() })
    assert.equal(devToggle.getAttribute('aria-expanded'), 'true')
    assert.match(rows[0]!.textContent ?? '', /web \(dev, 脏\)/)
    assert.equal(devToggle.getAttribute('aria-label'), '收起开发仓库')
    await act(async () => { devToggle.click() })
    assert.equal(devToggle.getAttribute('aria-expanded'), 'false')

    assert.match(rows[1]!.textContent ?? '', /契约仓库/)
    assert.match(rows[1]!.textContent ?? '', /v1\.3\.0 @ a1b2c3d/)
    assert.equal(rows[1]!.querySelector('button'), null)
    assert.match(rows[2]!.textContent ?? '', /参考仓库/)
    assert.match(rows[2]!.textContent ?? '', /upstream/)
    assert.equal((rows[2]!.textContent ?? '').includes('docs'), false)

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
      'environment.repo.expand',
      'environment.repo.collapse',
    ]) {
      assert.equal(typeof mod.messages.zh[key as keyof typeof mod.messages.zh], 'string', key)
      assert.equal(typeof mod.messages.en[key as keyof typeof mod.messages.en], 'string', key)
    }
  })
})
