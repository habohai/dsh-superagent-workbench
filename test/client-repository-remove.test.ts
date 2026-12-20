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
  spec: { name: string; key?: string; id?: string; order?: number; locale?: string }
  component: React.ComponentType<{ sessionId?: string; t?: unknown }>
}

interface ClientModule {
  name: string
  inject: readonly string[]
  apply(ctx: unknown): void
  messages: { zh: Record<string, string>; en: Record<string, string> }
}

interface RepositoryState {
  repo: string
  type: 'dev' | 'contract' | 'reference'
  branch?: string
  clean?: boolean
  contract?: string
  commit?: string
  shortCommit?: string
}

type FakeResponse = {
  ok: boolean
  status: number
  text(): Promise<string>
}

function jsonResponse(value: unknown, status = 200): FakeResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(value),
  }
}

function commandSuccess(value: unknown) {
  return { ok: true as const, value: { commandId: 'cmd-test', result: { kind: 'success' as const, text: JSON.stringify(value) } } }
}

function commandFailure(text: string) {
  return { ok: true as const, value: { commandId: 'cmd-test', result: { kind: 'error' as const, text } } }
}

const WORKSPACE = {
  root: '/w/one',
  title: 'One',
  initEligible: false,
  origin: 'imported',
  planningSessionId: 'session-1',
  registered: true,
}

interface HarnessState {
  repositories: RepositoryState[]
  refuse: Map<string, string>
}

function createHarness(state: HarnessState) {
  const requests: Array<{ agentId: string; line: string }> = []
  const execute = async (agentId: string, line: string) => {
    if (line.startsWith('/superagent-authority ')) {
      const authority = JSON.parse(line.slice('/superagent-authority '.length)) as { action?: string }
      if (authority.action === 'status') return commandSuccess({ openDecisions: [], message: 'no run authority' })
      if (authority.action === 'options') return commandSuccess({ workspaces: [], message: 'no option' })
      return commandFailure(`unexpected authority action ${String(authority.action)}`)
    }
    requests.push({ agentId, line })
    assert.ok(line.startsWith(COMMAND_PREFIX), `unexpected command line ${line}`)
    const request = JSON.parse(line.slice(COMMAND_PREFIX.length)) as Record<string, unknown>
    if (request.action === 'remove-repository') {
      const repo = String(request.repo)
      const refusal = state.refuse.get(repo)
      if (refusal !== undefined) {
        return commandFailure(JSON.stringify({ error: { code: 'repository-referenced', message: refusal } }))
      }
      state.repositories = state.repositories.filter(candidate => candidate.repo !== repo)
      return commandSuccess({
        action: 'remove',
        message: `Removed repository "${repo}".`,
        repo,
        remaining: state.repositories.map(candidate => candidate.repo),
      })
    }
    return commandFailure(`Unsupported Workspace action ${String(request.action)}`)
  }
  return { execute, requests }
}

function loadClient(fetchImpl: (input: string, init?: RequestInit) => Promise<FakeResponse>): ClientModule {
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

async function click(button: Element) {
  await act(async () => {
    button.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true }))
  })
  await settle()
}

async function renderPanel(options: { fetchImpl: (input: string, init?: RequestInit) => Promise<FakeResponse>; state: HarnessState }) {
  const mod = loadClient(options.fetchImpl)
  const harness = createHarness(options.state)
  const registrations: Registration[] = []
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
    sidebarRightTabs: { register() { return () => {} } },
    remote: { commands: { execute: harness.execute } },
    effect(callback: () => (() => void) | void) {
      return callback()
    },
  }
  mod.apply(ctx)
  const Body = registrations.find(registration => registration.spec.name === 'sidebar.right.pane.tab')?.component
  assert.ok(Body, 'the panel body is registered')
  const { dom, restore } = installDom()
  const { createRoot } = await import('react-dom/client')
  const container = dom.window.document.createElement('div')
  dom.window.document.body.appendChild(container)
  const root = createRoot(container)
  const t = (key: string, params?: Record<string, string | number>) => {
    const template = mod.messages.en[key] ?? key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/g, (match, name: string) => (
      name in params ? String(params[name]) : match
    ))
  }
  await act(async () => {
    root.render(React.createElement(Body as React.ComponentType<{ sessionId?: string; t?: unknown }>, { sessionId: 'session-1', t }))
  })
  await settle()
  return {
    mod,
    harness,
    container,
    async cleanup() {
      await act(async () => {
        root.unmount()
      })
      container.remove()
      restore()
    },
  }
}

const REPOSITORIES: RepositoryState[] = [
  { repo: 'api', type: 'dev', branch: 'feat/x', clean: true },
  {
    repo: 'contract',
    type: 'contract',
    branch: 'dev',
    contract: 'v1.3.0',
    commit: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0',
    shortCommit: 'a1b2c3d',
  },
  { repo: 'upstream', type: 'reference', branch: 'main' },
]

test('the panel opens the repository section lazily, confirms, and removes through the shared Host command', async () => {
  const state: HarnessState = { repositories: REPOSITORIES.map(repo => ({ ...repo })), refuse: new Map() }
  const actions: string[] = []
  const fetchImpl = async (input: string) => {
    const url = new URL(input)
    const action = url.searchParams.get('action') ?? ''
    actions.push(action)
    if (action === 'overview') return jsonResponse({ workspaces: [WORKSPACE], init: { found: false } })
    if (action === 'need-you') return jsonResponse({ workspace: WORKSPACE.root, tasks: [] })
    if (action === 'repositories') {
      return jsonResponse({ workspace: WORKSPACE.root, repositories: state.repositories })
    }
    return jsonResponse({ error: { code: 'not-found', message: `unexpected action ${action}` } }, 404)
  }
  const rendered = await renderPanel({ fetchImpl, state })
  try {
    const { container, harness } = rendered
    assert.ok(container.querySelector('[data-repositories-section]'), 'the bound Session gets a repository section')
    assert.equal(container.querySelector('[data-repository-row]'), null, 'the list is not fetched before it is opened')
    assert.equal(actions.includes('repositories'), false, 'mounting the panel does not read repositories')

    const toggle = container.querySelector('[data-repositories-toggle]')
    assert.ok(toggle, 'the repository section has an explicit open control')
    await click(toggle)
    assert.equal(actions.filter(action => action === 'repositories').length, 1)
    const rows = () => Array.from(container.querySelectorAll('[data-repository-row]'))
    assert.deepEqual(rows().map(row => row.getAttribute('data-repository-row')), ['api', 'contract', 'upstream'])
    assert.match(container.textContent ?? '', /api/)
    assert.match(container.textContent ?? '', /v1\.3\.0/)

    const removeApi = container.querySelector('[data-repository-remove="api"]')
    assert.ok(removeApi, 'one remove control per repository')
    await click(removeApi)
    assert.ok(container.querySelector('[data-repository-remove-confirm="api"]'), 'the removal asks for confirmation first')
    assert.equal(harness.requests.length, 0, `opening the confirmation does not send a command yet: ${JSON.stringify(harness.requests.map(request => request.line))}`)

    const confirm = container.querySelector('[data-repository-remove-confirm-button="api"]')
    assert.ok(confirm, 'the confirmation has its own confirm control')
    await click(confirm)
    assert.deepEqual(
      harness.requests.map(request => JSON.parse(request.line.slice(COMMAND_PREFIX.length))),
      [{ action: 'remove-repository', repo: 'api' }],
      'the panel calls the same Host command action as the Agent tool',
    )
    assert.equal(state.repositories.some(repo => repo.repo === 'api'), false)
    assert.deepEqual(rows().map(row => row.getAttribute('data-repository-row')), ['contract', 'upstream'],
      'the removed row disappears and the other rows stay')
    assert.equal(container.querySelector('[data-repository-remove-confirm="api"]'), null)
  } finally {
    await rendered.cleanup()
  }
})

test('the panel shows the shared refusal explanation and keeps the other rows when removal is refused', async () => {
  const state: HarnessState = {
    repositories: REPOSITORIES.map(repo => ({ ...repo })),
    refuse: new Map([['contract', 'Repository "contract" is still referenced by running/review Task(s): demo/10 (running). Refusing to remove it; the worktree and repository-table row are preserved.']]),
  }
  const fetchImpl = async (input: string) => {
    const url = new URL(input)
    const action = url.searchParams.get('action') ?? ''
    if (action === 'overview') return jsonResponse({ workspaces: [WORKSPACE], init: { found: false } })
    if (action === 'need-you') return jsonResponse({ workspace: WORKSPACE.root, tasks: [] })
    if (action === 'repositories') {
      return jsonResponse({ workspace: WORKSPACE.root, repositories: state.repositories })
    }
    return jsonResponse({ error: { code: 'not-found', message: 'unexpected' } }, 404)
  }
  const rendered = await renderPanel({ fetchImpl, state })
  try {
    const { container } = rendered
    await click(container.querySelector('[data-repositories-toggle]') as Element)
    await click(container.querySelector('[data-repository-remove="contract"]') as Element)
    await click(container.querySelector('[data-repository-remove-confirm-button="contract"]') as Element)
    const error = container.querySelector('[data-repository-error]')
    assert.ok(error, 'a refusal is shown in the repository section')
    assert.match(error.textContent ?? '', /referenced by running\/review Task/i)
    assert.match(error.textContent ?? '', /demo\/10/)
    assert.equal(state.repositories.some(repo => repo.repo === 'contract'), true,
      'a refused removal leaves the repository in the table')
    assert.deepEqual(
      Array.from(container.querySelectorAll('[data-repository-row]')).map(row => row.getAttribute('data-repository-row')),
      ['api', 'contract', 'upstream'],
    )
  } finally {
    await rendered.cleanup()
  }
})

function repositoryFetch(state: HarnessState, actions?: string[]) {
  return async (input: string): Promise<FakeResponse> => {
    const url = new URL(input)
    const action = url.searchParams.get('action') ?? ''
    actions?.push(action)
    if (action === 'overview') return jsonResponse({ workspaces: [WORKSPACE], init: { found: false } })
    if (action === 'need-you') return jsonResponse({ workspace: WORKSPACE.root, tasks: [] })
    if (action === 'repositories') {
      return jsonResponse({ workspace: WORKSPACE.root, repositories: state.repositories })
    }
    return jsonResponse({ error: { code: 'not-found', message: `unexpected action ${action}` } }, 404)
  }
}

test('the repository section groups rows by localized type and explains each type', async () => {
  const state: HarnessState = { repositories: REPOSITORIES.map(repo => ({ ...repo })), refuse: new Map() }
  const rendered = await renderPanel({ fetchImpl: repositoryFetch(state), state })
  try {
    const { container, mod } = rendered
    await click(container.querySelector('[data-repositories-toggle]') as Element)

    const groups = () => Array.from(container.querySelectorAll('[data-repository-group]'))
    assert.deepEqual(
      groups().map(group => group.getAttribute('data-repository-group')),
      ['dev', 'contract', 'reference'],
      'the three repository types are rendered in dev / contract / reference order',
    )
    assert.deepEqual(
      Array.from(container.querySelectorAll('[data-repository-group-title]')).map(node => node.textContent),
      [
        mod.messages.en['environment.group.dev'],
        mod.messages.en['environment.group.contract'],
        mod.messages.en['environment.group.reference'],
      ],
      'group titles use the localized environment.group.* labels, not the raw type values',
    )
    for (const kind of ['dev', 'contract', 'reference']) {
      const hint = container.querySelector(`[data-repository-group-hint="${kind}"]`)
      assert.equal(hint?.textContent, mod.messages.en[`repository.group.${kind}Hint`],
        'each group title carries its own purpose description')
    }
    assert.equal(container.querySelector('[data-repository-group-empty]'), null,
      'every group with a repository shows no empty marker')

    const group = (kind: string) => container.querySelector(`[data-repository-group="${kind}"]`) as Element
    assert.deepEqual(
      Array.from(group('dev').querySelectorAll('[data-repository-row]'))
        .map(row => row.getAttribute('data-repository-row')),
      ['api'],
    )
    assert.deepEqual(
      Array.from(group('contract').querySelectorAll('[data-repository-row]'))
        .map(row => row.getAttribute('data-repository-row')),
      ['contract'],
    )
    assert.deepEqual(
      Array.from(group('reference').querySelectorAll('[data-repository-row]'))
        .map(row => row.getAttribute('data-repository-row')),
      ['upstream'],
    )

    const devText = group('dev').querySelector('[data-repository-row="api"]')?.textContent ?? ''
    assert.match(devText, /feat\/x/)
    assert.match(devText, /clean/)
    assert.doesNotMatch(devText, /\bdev\b/, 'the raw type is not repeated as row metadata')
    const referenceText = group('reference').querySelector('[data-repository-row="upstream"]')?.textContent ?? ''
    assert.doesNotMatch(referenceText, /main/, 'a reference row lists the name only, not a branch')
    assert.match(group('contract').querySelector('[data-repository-row="contract"]')?.textContent ?? '', /v1\.3\.0/)
  } finally {
    await rendered.cleanup()
  }
})

test('the repository section keeps all group titles and marks empty groups as (none)', async () => {
  const state: HarnessState = {
    repositories: [{ repo: 'api', type: 'dev', branch: 'feat/x', clean: true }],
    refuse: new Map(),
  }
  const rendered = await renderPanel({ fetchImpl: repositoryFetch(state), state })
  try {
    const { container, mod } = rendered
    await click(container.querySelector('[data-repositories-toggle]') as Element)

    assert.deepEqual(
      Array.from(container.querySelectorAll('[data-repository-group-title]')).map(node => node.textContent),
      [
        mod.messages.en['environment.group.dev'],
        mod.messages.en['environment.group.contract'],
        mod.messages.en['environment.group.reference'],
      ],
      'empty groups still show their title',
    )
    assert.deepEqual(
      Array.from(container.querySelectorAll('[data-repository-group-empty]'))
        .map(node => [node.getAttribute('data-repository-group-empty'), node.textContent]),
      [['contract', '(none)'], ['reference', '(none)']],
      'the empty groups say (none) in the current locale',
    )

    state.repositories = []
    await click(container.querySelector('[data-repositories-toggle]') as Element)
    await click(container.querySelector('[data-repositories-toggle]') as Element)

    assert.deepEqual(
      Array.from(container.querySelectorAll('[data-repository-group-title]')).map(node => node.textContent),
      [
        mod.messages.en['environment.group.dev'],
        mod.messages.en['environment.group.contract'],
        mod.messages.en['environment.group.reference'],
      ],
      'with no repositories the three group titles are still shown',
    )
    assert.deepEqual(
      Array.from(container.querySelectorAll('[data-repository-group-empty]'))
        .map(node => node.getAttribute('data-repository-group-empty')),
      ['dev', 'contract', 'reference'],
      'with no repositories every group says (none)',
    )
    assert.equal(
      container.querySelector('[data-repositories-empty]')?.textContent,
      mod.messages.en['repository.empty'],
      'the old no-repository notice remains when the table is empty',
    )
  } finally {
    await rendered.cleanup()
  }
})

test('the repository worktree section is the single add entry and its type select uses localized labels with descriptions', async () => {
  const state: HarnessState = { repositories: REPOSITORIES.map(repo => ({ ...repo })), refuse: new Map() }
  const rendered = await renderPanel({ fetchImpl: repositoryFetch(state), state })
  try {
    const { container, mod } = rendered
    assert.equal(container.querySelector('[data-repo-add]'), null,
      'the add form is not rendered before the repository section is opened')

    await click(container.querySelector('[data-repositories-toggle]') as Element)
    const section = container.querySelector('[data-repositories-section]')
    assert.ok(section, 'the bound Session has a repository worktree section')
    assert.equal(container.querySelectorAll('[data-repo-add]').length, 1,
      'only one add form is rendered')
    assert.ok(section.querySelector('[data-repo-add]'), 'the add form lives in the repository worktree section')
    const workspaceCard = container.querySelector('[data-workspace-root]')
    assert.ok(workspaceCard)
    assert.equal(workspaceCard.querySelector('[data-repo-add]'), null,
      'the Workspace card no longer carries the add form')

    await click(container.querySelector('[data-repo-add-open]') as Element)
    const options = Array.from(container.querySelectorAll('[data-repo-add-type] option'))
    assert.deepEqual(options.map(option => option.getAttribute('value')), ['dev', 'contract', 'reference'])
    assert.deepEqual(
      options.map(option => option.textContent),
      (['dev', 'contract', 'reference'] as const).map(kind => (
        `${mod.messages.en[`environment.group.${kind}`]}: ${mod.messages.en[`repository.group.${kind}Hint`]}`
      )),
      'each option shows the localized type label plus its purpose description',
    )
    for (const kind of ['dev', 'contract', 'reference'] as const) {
      const zhLabel = mod.messages.zh[`environment.group.${kind}`]
      const zhHint = mod.messages.zh[`repository.group.${kind}Hint`]
      assert.ok(zhLabel !== undefined && zhLabel !== kind, `zh has a localized label for ${kind}`)
      assert.ok(zhHint !== undefined && zhHint.length > 0, `zh has a description for ${kind}`)
    }
  } finally {
    await rendered.cleanup()
  }
})
