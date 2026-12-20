import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'

const require = createRequire(import.meta.url)
const COMMAND_PREFIX = '/superagent-workspace '
const RUN_COMMAND_PREFIX = '/superagent-run '
const AUTHORITY_COMMAND_PREFIX = '/superagent-authority '

interface Registration {
  spec: { name: string; key?: string; id?: string; order?: number; label?: () => string }
  component: React.ComponentType<{ sessionId?: string }>
}

interface ClientModule {
  name: string
  inject: readonly string[]
  apply(ctx: unknown): void
}

interface WorkspaceRecord {
  root: string
  title: string
  initEligible: boolean
  origin: string
  planningSessionId?: string
  projectId?: string
  registered: boolean
}

interface PanelRequest {
  agentId: string
  line: string
  attachments: readonly unknown[]
}

type RemoteResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string } }

interface CommandExecution {
  commandId: string
  result:
    | { kind: 'success'; text?: string }
    | { kind: 'error'; text: string }
}

function loadClient(): ClientModule {
  let factory: ((require: NodeRequire) => ClientModule) | undefined
  let id: string | undefined
  const window = {
    __ModuleLoader__: {
      load(entry: { id: string; factory: (require: NodeRequire) => ClientModule }) {
        id = entry.id
        factory = entry.factory
      },
    },
  }
  const code = readFileSync(new URL('../../lib/client.js', import.meta.url), 'utf8')
  runInNewContext(code, { window, console }, { filename: 'lib/client.js' })
  assert.equal(id, 'dsh-superagent-workbench', 'module id is the package name')
  assert.ok(factory, 'the module loader factory is registered')
  return factory(require)
}

function commandSuccess(value: unknown): RemoteResult<CommandExecution> {
  return {
    ok: true,
    value: {
      commandId: 'cmd-test',
      result: { kind: 'success', text: JSON.stringify(value) },
    },
  }
}

function commandFailure(text: string): RemoteResult<CommandExecution> {
  return {
    ok: true,
    value: { commandId: 'cmd-test', result: { kind: 'error', text } },
  }
}

function createPanelHarness(initial: WorkspaceRecord[]) {
  const requests: PanelRequest[] = []
  let workspaces = initial.map(record => ({ ...record }))
  const execute = async (
    agentId: string,
    line: string,
    attachments: readonly unknown[],
  ): Promise<RemoteResult<CommandExecution | undefined>> => {
    if (line.startsWith(AUTHORITY_COMMAND_PREFIX)) {
      const authorityRequest = JSON.parse(line.slice(AUTHORITY_COMMAND_PREFIX.length))
      if (authorityRequest.action === 'status') {
        return commandSuccess({ openDecisions: [], message: 'no run authority' })
      }
      if (authorityRequest.action === 'options') {
        return commandSuccess({ workspaces: [], message: 'no option' })
      }
      return commandFailure(`unexpected authority action ${authorityRequest.action}`)
    }
    requests.push({ agentId, line, attachments: [...attachments] })
    if (line.startsWith(RUN_COMMAND_PREFIX)) {
      const runRequest = JSON.parse(line.slice(RUN_COMMAND_PREFIX.length))
      if (runRequest.action === 'stop') {
        const mode = runRequest.mode ?? 'soft'
        return commandSuccess({
          workspace: '/w/existing',
          feature: 'demo',
          mode,
          stopRequested: true,
          message: `${mode === 'hard' ? 'Hard' : 'Soft'} stop requested for test.`,
        })
      }
      return commandFailure(`Unsupported run action ${runRequest.action}`)
    }
    assert.ok(line.startsWith(COMMAND_PREFIX), `unexpected command line ${line}`)
    const request = JSON.parse(line.slice(COMMAND_PREFIX.length))
    if (request.action === 'list') return commandSuccess({ workspaces })
    if (request.action === 'overview') {
      return commandSuccess({ workspaces, init: { found: false } })
    }
    if (request.action === 'create') {
      if (request.path === '/w/fail-command') return commandFailure('command failed')
      if (request.path === '/w/fail-transport') {
        return { ok: false, error: { code: 'access/denied', message: 'denied' } }
      }
      if (request.path === '/w/fail-missing') return { ok: true, value: undefined }
      const workspace: WorkspaceRecord = {
        root: request.path,
        title: request.title ?? request.path.split('/').pop(),
        initEligible: true,
        origin: 'created',
        planningSessionId: agentId,
        projectId: `project-${workspaces.length + 1}`,
        registered: true,
      }
      workspaces = [...workspaces, workspace]
      return commandSuccess({ workspace })
    }
    if (request.action === 'import') {
      const workspace: WorkspaceRecord = {
        root: request.path,
        title: request.title ?? request.path.split('/').pop(),
        initEligible: false,
        origin: 'imported',
        projectId: `project-${workspaces.length + 1}`,
        registered: true,
      }
      workspaces = [...workspaces, workspace]
      return commandSuccess({ workspace })
    }
    if (request.action === 'enter') {
      const workspace = workspaces.find(row => row.root === request.path)
      if (workspace === undefined) return commandFailure(`Workspace not found: ${request.path}`)
      if (workspace.planningSessionId !== undefined && workspace.planningSessionId !== agentId && request.takeover !== true) {
        return commandFailure(
          `Workspace ${workspace.root} is bound to Domain Lead ${workspace.planningSessionId}; set takeover: true to take it over explicitly.`,
        )
      }
      workspace.planningSessionId = agentId
      return commandSuccess({ workspace })
    }
    if (request.action === 'release') {
      const workspace = workspaces.find(row => row.root === request.path)
      if (workspace === undefined) return commandFailure(`Workspace not found: ${request.path}`)
      delete workspace.planningSessionId
      return commandSuccess({ workspace })
    }
    if (request.action === 'need-you') {
      const workspace = workspaces.find(row => row.planningSessionId === agentId)
      return commandSuccess(workspace === undefined
        ? { workspace: '', tasks: [] }
        : { workspace: workspace.root, tasks: [] })
    }
    if (request.action === 'add-repositories') {
      const workspace = workspaces.find(row => row.root === request.path)
      if (workspace === undefined) return commandFailure(`Workspace not found: ${request.path}`)
      if ((request.repositories ?? []).some((row: { source?: string }) => row.source === '/fail')) {
        return commandFailure(JSON.stringify({
          error: { code: 'repository-add-failed', message: 'fetch failed; rolled back' },
        }))
      }
      const repositories = (request.repositories ?? []).map((row: { slot?: string; type?: string; source?: string; branch?: string }, index: number) => ({
        slot: row.slot ?? `slot-${index + 1}`,
        type: row.type,
        repository: row.source,
        branch: row.branch ?? 'main',
        directory: row.slot ?? `slot-${index + 1}`,
      }))
      return commandSuccess({ action: 'add-repositories', workspace, repositories, rows: [] })
    }
    return commandFailure(`Unsupported Workspace action ${request.action}`)
  }
  return { execute, requests }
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

async function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(globalThis.HTMLInputElement.prototype, 'value')?.set
  assert.ok(setter, 'HTMLInputElement value setter exists')
  await act(async () => {
    setter.call(input, value)
    input.dispatchEvent(new globalThis.Event('input', { bubbles: true }))
    input.dispatchEvent(new globalThis.Event('change', { bubbles: true }))
  })
}

async function click(button: HTMLButtonElement) {
  await act(async () => {
    button.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true }))
  })
  await settle()
}

function buttonByLabel(container: HTMLElement, label: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button'))
    .find(candidate => candidate.getAttribute('aria-label') === label)
  assert.ok(button, `button ${label} exists`)
  return button as HTMLButtonElement
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button'))
    .find(candidate => candidate.textContent?.trim() === text)
  assert.ok(button, `button ${text} exists`)
  return button as HTMLButtonElement
}

test('the panel Client calls the Host session command for create, import, enter, and takeover', async () => {
  const mod = loadClient()
  assert.deepEqual(
    [...mod.inject],
    ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'remote', 'remote.commands'],
    'the Client declares only the services it uses',
  )

  const harness = createPanelHarness([{
    root: '/w/existing',
    title: 'Existing',
    initEligible: false,
    origin: 'imported',
    planningSessionId: 'other-session',
    projectId: 'project-existing',
    registered: true,
  }])
  const parsedRequests = () => harness.requests.map(
    request => JSON.parse(request.line.slice(COMMAND_PREFIX.length)),
  )
  const registrations: Registration[] = []
  const tabs: Array<{ id: string; kind: string; title: (address: string) => string }> = []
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
      register(definition: { id: string; kind: string; title: (address: string) => string }) {
        tabs.push(definition)
        return () => {}
      },
    },
    remote: { commands: { execute: harness.execute } },
    effect(callback: () => () => void) {
      return callback()
    },
  }
  mod.apply(ctx)
  assert.equal(tabs.length, 1)
  const Body = registrations.find(registration => registration.spec.name === 'sidebar.right.pane.tab')?.component
  assert.ok(Body, 'panel body is registered')

  const { dom, restore } = installDom()
  const { createRoot } = await import('react-dom/client')
  const container = dom.window.document.createElement('div')
  dom.window.document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(React.createElement(Body, { sessionId: 'session-1' }))
    })
    await settle()

    assert.match(container.textContent ?? '', /Existing/)
    assert.ok(buttonByLabel(container, 'Take over Existing'))

    await typeInto(container.querySelector<HTMLInputElement>('input[aria-label="Workspace path"]') as HTMLInputElement, '/w/new')
    await typeInto(container.querySelector<HTMLInputElement>('input[aria-label="Workspace title"]') as HTMLInputElement, 'New Workbench')
    await click(buttonByText(container, 'Create'))
    let parsed = parsedRequests().find(request => request.action === 'create')
    assert.deepEqual(parsed, { action: 'create', path: '/w/new', title: 'New Workbench' })
    assert.equal('sessionId' in parsed, false, 'the Client never sends a target Session for binding')
    assert.match(container.textContent ?? '', /New Workbench/)

    await typeInto(container.querySelector<HTMLInputElement>('input[aria-label="Workspace path"]') as HTMLInputElement, '/w/imported')
    await typeInto(container.querySelector<HTMLInputElement>('input[aria-label="Workspace title"]') as HTMLInputElement, 'Imported Workbench')
    await click(buttonByText(container, 'Import'))
    parsed = parsedRequests().find(request => request.action === 'import')
    assert.deepEqual(parsed, { action: 'import', path: '/w/imported', title: 'Imported Workbench' })
    assert.match(container.textContent ?? '', /Imported Workbench/)

    await click(buttonByLabel(container, 'Enter Imported Workbench'))
    parsed = parsedRequests().find(
      request => request.action === 'enter' && request.path === '/w/imported' && request.takeover !== true,
    )
    assert.deepEqual(parsed, { action: 'enter', path: '/w/imported' })

    await click(buttonByLabel(container, 'Take over Existing'))
    parsed = parsedRequests().find(
      request => request.action === 'enter' && request.path === '/w/existing',
    )
    assert.deepEqual(parsed, { action: 'enter', path: '/w/existing', takeover: true })

    const alertText = () => container.querySelector('[role="alert"]')?.textContent ?? ''
    await typeInto(container.querySelector<HTMLInputElement>('input[aria-label="Workspace path"]') as HTMLInputElement, '/w/fail-command')
    await click(buttonByText(container, 'Create'))
    assert.match(alertText(), /command failed/)
    await typeInto(container.querySelector<HTMLInputElement>('input[aria-label="Workspace path"]') as HTMLInputElement, '/w/fail-transport')
    await click(buttonByText(container, 'Create'))
    assert.match(alertText(), /access\/denied: denied/)
    await typeInto(container.querySelector<HTMLInputElement>('input[aria-label="Workspace path"]') as HTMLInputElement, '/w/fail-missing')
    await click(buttonByText(container, 'Create'))
    assert.match(alertText(), /not registered/)
    assert.equal(parsedRequests().some(request => request.path === '/w/fail-command'), true)

    for (const request of harness.requests) {
      assert.equal(request.agentId, 'session-1')
      assert.deepEqual([...request.attachments], [])
    }
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    restore()
  }
})

test('the panel stop entry offers soft and hard explicitly and defaults to soft', async () => {
  const mod = loadClient()
  const harness = createPanelHarness([{
    root: '/w/existing',
    title: 'Existing',
    initEligible: false,
    origin: 'imported',
    planningSessionId: 'session-1',
    registered: true,
  }])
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
      root.render(React.createElement(Body, { sessionId: 'session-1' }))
    })
    await settle()

    const radios = () => Array.from(
      container.querySelectorAll<HTMLInputElement>('input[type="radio"][name="superagent-run-stop-mode"]'),
    )
    const soft = radios().find(radio => radio.value === 'soft')
    const hard = radios().find(radio => radio.value === 'hard')
    assert.ok(soft && hard, 'both stop modes are offered explicitly')
    assert.equal(soft.checked, true, 'soft is the default mode')
    assert.equal(hard.checked, false)
    assert.match(container.textContent ?? '', /Soft stop \(default\)/)
    assert.match(container.textContent ?? '', /Hard stop/)

    const runRequests = () => harness.requests
      .filter(request => request.line.startsWith(RUN_COMMAND_PREFIX))
      .map(request => JSON.parse(request.line.slice(RUN_COMMAND_PREFIX.length)))

    await click(buttonByLabel(container, 'Stop the active run'))
    assert.deepEqual(runRequests().at(-1), { action: 'stop', mode: 'soft' })
    assert.match(container.querySelector('[data-run-stop-notice]')?.textContent ?? '', /Soft stop requested/)

    await act(async () => {
      hard.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true }))
    })
    await settle()
    assert.equal(radios().find(radio => radio.value === 'hard')?.checked, true)
    await click(buttonByLabel(container, 'Stop the active run'))
    assert.deepEqual(runRequests().at(-1), { action: 'stop', mode: 'hard' })
    assert.match(container.querySelector('[data-run-stop-notice]')?.textContent ?? '', /Hard stop requested/)

    for (const request of harness.requests) {
      assert.equal(request.agentId, 'session-1')
    }
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    restore()
  }
})


test('the panel bulk repository form submits multiple rows in one add-repositories command and shows a rollback error', async () => {
  const mod = loadClient()
  const harness = createPanelHarness([{
    root: '/w/active',
    title: 'Active',
    initEligible: false,
    origin: 'created',
    planningSessionId: 'session-1',
    registered: true,
  }])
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
      root.render(React.createElement(Body, { sessionId: 'session-1' }))
    })
    await settle()

    assert.equal(container.querySelector('[data-repo-add]'), null,
      'the add form is not rendered in a Workspace card before the repository section opens')
    const repositoriesSection = container.querySelector('[data-repositories-section]')
    assert.ok(repositoriesSection, 'the bound Session has a repository worktree section')
    await click(container.querySelector<HTMLButtonElement>('[data-repositories-toggle]') as HTMLButtonElement)
    assert.equal(container.querySelectorAll('[data-repo-add]').length, 1,
      'the repository worktree section is the only place that renders the add form')
    assert.ok(repositoriesSection.querySelector('[data-repo-add]'),
      'the repository worktree section carries the add form')
    const workspaceCard = container.querySelector('[data-workspace-root="/w/active"]')
    assert.ok(workspaceCard, 'the bound Workspace card is still rendered')
    assert.equal(workspaceCard.querySelector('[data-repo-add]'), null,
      'the Workspace card no longer carries the add form')
    await click(container.querySelector<HTMLButtonElement>('[data-repo-add-open]') as HTMLButtonElement)
    assert.equal(container.querySelectorAll('[data-repo-add-row]').length, 1)

    await click(container.querySelector<HTMLButtonElement>('[data-repo-add-add-row]') as HTMLButtonElement)
    assert.equal(container.querySelectorAll('[data-repo-add-row]').length, 2)

    const rows = () => Array.from(container.querySelectorAll('[data-repo-add-row]'))
    const rowInputs = (index: number) => {
      const row = rows()[index] as HTMLElement
      return {
        type: row.querySelector<HTMLSelectElement>('[data-repo-add-type]') as HTMLSelectElement,
        source: row.querySelector<HTMLInputElement>('[data-repo-add-source]') as HTMLInputElement,
        branch: row.querySelector<HTMLInputElement>('[data-repo-add-branch]') as HTMLInputElement,
        slot: row.querySelector<HTMLInputElement>('[data-repo-add-slot]') as HTMLInputElement,
      }
    }

    const first = rowInputs(0)
    await typeInto(first.source, '/src/one')
    await typeInto(first.branch, 'feature/one')
    const second = rowInputs(1)
    await act(async () => {
      second.type.value = 'contract'
      second.type.dispatchEvent(new globalThis.Event('change', { bubbles: true }))
    })
    await settle()
    await typeInto(second.source, '/src/two')
    await typeInto(second.slot, 'custom')

    await click(container.querySelector<HTMLButtonElement>('[data-repo-add-submit]') as HTMLButtonElement)

    const addRequests = () => harness.requests
      .map(request => JSON.parse(request.line.slice(COMMAND_PREFIX.length)))
      .filter(request => request.action === 'add-repositories')
    assert.equal(addRequests().length, 1, 'one submit carries the whole batch')
    assert.deepEqual(addRequests()[0], {
      action: 'add-repositories',
      path: '/w/active',
      repositories: [
        { type: 'dev', source: '/src/one', branch: 'feature/one' },
        { type: 'contract', source: '/src/two', slot: 'custom' },
      ],
    })
    assert.match(container.querySelector('[data-repo-add-notice]')?.textContent ?? '', /Added 2 repositories/)
    assert.equal(container.querySelector('[data-repo-add-form]'), null)

    await click(container.querySelector<HTMLButtonElement>('[data-repo-add-open]') as HTMLButtonElement)
    const failing = rowInputs(0)
    await typeInto(failing.source, '/fail')
    await click(container.querySelector<HTMLButtonElement>('[data-repo-add-submit]') as HTMLButtonElement)
    assert.match(container.querySelector('[data-repo-add-error]')?.textContent ?? '', /fetch failed; rolled back/)
    assert.notEqual(container.querySelector('[data-repo-add-form]'), null, 'a failed submit keeps the form open')

    for (const request of harness.requests) {
      assert.equal(request.agentId, 'session-1')
    }
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    restore()
  }
})
