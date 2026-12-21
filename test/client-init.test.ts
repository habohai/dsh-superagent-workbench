import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { encodeWorkspaceCommandError } from '../src/workspace-error-contract.js'

const require = createRequire(import.meta.url)
const COMMAND_PREFIX = '/superagent-workspace '
const AUTHORITY_COMMAND_PREFIX = '/superagent-authority '

interface Registration {
  spec: { name: string; key?: string; id?: string }
  component: React.ComponentType<{ sessionId?: string; t?: (key: string, params?: Record<string, string | number>) => string }>
}

interface ClientModule {
  name: string
  inject: readonly string[]
  apply(ctx: unknown): void
  messages?: { zh: Record<string, string>; en: Record<string, string> }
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

interface InitStatus {
  promptShown: boolean
  promptShownAt?: string
  eligible: boolean
  autoPrompt: boolean
  pendingRecord: boolean
  source: 'file' | 'state' | 'none'
  range?: number
  rangeLabel?: string
  requirementSource?: string
  selectedAt?: string
  state: Record<string, unknown>
}

interface InitWorkspace {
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

function loadClient(): { mod: ClientModule; required: string[] } {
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
  const required: string[] = []
  const recordingRequire = ((moduleId: string) => {
    required.push(moduleId)
    if (moduleId === 'fs' || moduleId === 'node:fs' || moduleId === 'node:fs/promises') {
      throw new Error(`the Client must not read the filesystem (${moduleId})`)
    }
    return require(moduleId)
  }) as NodeRequire
  return { mod: factory(recordingRequire), required }
}

function commandSuccess(value: unknown): RemoteResult<CommandExecution> {
  return {
    ok: true,
    value: { commandId: 'cmd-test', result: { kind: 'success', text: JSON.stringify(value) } },
  }
}

function commandError(text: string): RemoteResult<CommandExecution> {
  return {
    ok: true,
    value: { commandId: 'cmd-test', result: { kind: 'error', text } },
  }
}

function translator(dictionary: Record<string, string>) {
  return (key: string, params?: Record<string, string | number>): string => {
    const template = dictionary[key] ?? key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/g, (match, name: string) => (
      name in params ? String(params[name]) : match
    ))
  }
}

function initWorkspace(workspace: WorkspaceRecord): InitWorkspace {
  return {
    root: workspace.root,
    title: workspace.title,
    initEligible: workspace.initEligible,
    origin: workspace.origin,
    ...(workspace.planningSessionId === undefined ? {} : { planningSessionId: workspace.planningSessionId }),
    ...(workspace.projectId === undefined ? {} : { projectId: workspace.projectId }),
    registered: workspace.registered,
  }
}

function createInitHarness(
  initialWorkspaces: WorkspaceRecord[],
  initialStatuses: Record<string, InitStatus>,
  options: { error?: { action: string; text: string } } = {},
) {
  const requests: PanelRequest[] = []
  const workspaces = initialWorkspaces.map(workspace => ({ ...workspace }))
  const statuses: Record<string, InitStatus> = {}
  for (const [root, status] of Object.entries(initialStatuses)) {
    statuses[root] = { ...status, state: { ...status.state } }
  }
  const find = (root: string | undefined, agentId: string): WorkspaceRecord | undefined => {
    if (root !== undefined) return workspaces.find(workspace => workspace.root === root)
    return workspaces.find(workspace => workspace.planningSessionId === agentId)
  }
  const statusFor = (root: string): InitStatus => {
    const status = statuses[root]
    assert.ok(status, `status exists for ${root}`)
    return status
  }
  const statusResult = (agentId: string, root?: string) => {
    const workspace = find(root, agentId)
    if (workspace === undefined) return { found: false }
    return {
      found: true,
      workspace: initWorkspace(workspace),
      init: statusFor(workspace.root),
    }
  }
  const execute = async (
    agentId: string,
    line: string,
    attachments: readonly unknown[],
  ): Promise<RemoteResult<CommandExecution | undefined>> => {
    // The run-authority block is independent of the initialization flow; answer
    // it without counting it among the Workspace requests under test.
    if (line.startsWith(AUTHORITY_COMMAND_PREFIX)) {
      const authorityRequest = JSON.parse(line.slice(AUTHORITY_COMMAND_PREFIX.length))
      if (authorityRequest.action === 'status') {
        return commandSuccess({ openDecisions: [], message: 'no run authority' })
      }
      if (authorityRequest.action === 'options') {
        return commandSuccess({ workspaces: [], message: 'no option' })
      }
      return commandError(`unexpected authority action ${authorityRequest.action}`)
    }
    requests.push({ agentId, line, attachments: [...attachments] })
    assert.ok(line.startsWith(COMMAND_PREFIX), `unexpected command line ${line}`)
    const request = JSON.parse(line.slice(COMMAND_PREFIX.length))
    if (options.error !== undefined && options.error.action === request.action) {
      return commandError(options.error.text)
    }
    if (request.action === 'list') return commandSuccess({ workspaces })
    if (request.action === 'overview') {
      return commandSuccess({ workspaces, init: statusResult(agentId) })
    }
    if (request.action === 'init-status') return commandSuccess(statusResult(agentId, request.path))
    if (request.action === 'need-you') {
      const workspace = find(undefined, agentId)
      return commandSuccess(workspace === undefined
        ? { workspace: '', tasks: [] }
        : { workspace: workspace.root, tasks: [] })
    }
    if (request.action === 'init-claim') {
      const workspace = find(request.path, agentId)
      if (workspace === undefined) return commandSuccess({ found: false, claimed: false })
      const status = statusFor(workspace.root)
      const claimed = status.promptShown !== true
      if (claimed) {
        status.promptShown = true
        status.autoPrompt = false
        status.promptShownAt = '2026-12-15T00:00:00.000Z'
        status.state.promptShown = true
      }
      return commandSuccess({
        found: true,
        claimed,
        workspace: initWorkspace(workspace),
        init: status,
      })
    }
    if (request.action === 'init-select') {
      const workspace = find(request.path, agentId)
      if (workspace === undefined) return commandSuccess({ found: false })
      const range = request.range
      if (![1, 2, 3, 4].includes(range)) {
        return { ok: true, value: { commandId: 'cmd-test', result: { kind: 'error', text: 'range is required for init-select.' } } }
      }
      if (request.requirementSource !== undefined && range !== 2) {
        return { ok: true, value: { commandId: 'cmd-test', result: { kind: 'error', text: 'requirementSource is only supported for range 2.' } } }
      }
      const status = statusFor(workspace.root)
      const label = ['AGENTS basic info only', 'Basic info + PRD/design draft', 'Reconnaissance / current-state notes only', 'No initialization'][range - 1]
      status.promptShown = true
      status.autoPrompt = false
      status.pendingRecord = range !== 4
      status.source = 'state'
      status.range = range
      status.rangeLabel = label
      status.selectedAt = '2026-12-15T12:00:00.000Z'
      if (range === 2 && request.requirementSource !== undefined) {
        status.requirementSource = request.requirementSource
      } else {
        delete status.requirementSource
      }
      status.state = {
        promptShown: true,
        lastRange: range,
        lastSelectedAt: status.selectedAt,
        ...(status.requirementSource === undefined ? {} : { requirementSource: status.requirementSource }),
      }
      const selectedAt = status.selectedAt
      return commandSuccess({
        status: 'selected',
        workspace: initWorkspace(workspace),
        init: status,
        range,
        ...(status.requirementSource === undefined ? {} : { requirementSource: status.requirementSource }),
        selectedAt,
        prompted: range !== 4,
        ...(workspace.planningSessionId === undefined ? {} : { planningSessionId: workspace.planningSessionId }),
        instruction: 'fixed initialization prompt',
        message: 'selected',
      })
    }
    return { ok: true, value: { commandId: 'cmd-test', result: { kind: 'error', text: `Unsupported Workspace action ${request.action}` } } }
  }
  const parsedRequests = () => requests.map(
    request => JSON.parse(request.line.slice(COMMAND_PREFIX.length)),
  )
  return { execute, requests, parsedRequests, statuses }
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

async function click(element: HTMLElement) {
  await act(async () => {
    element.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true }))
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

function radioByLabel(container: HTMLElement, label: string): HTMLInputElement {
  const radio = Array.from(container.querySelectorAll('input[type="radio"]'))
    .find(candidate => candidate.getAttribute('aria-label') === label)
  assert.ok(radio, `radio ${label} exists`)
  return radio as HTMLInputElement
}

function radios(container: HTMLElement): HTMLInputElement[] {
  return Array.from(container.querySelectorAll('form input[type="radio"]'))
}

function createClientContext(harness: ReturnType<typeof createInitHarness>, options: { mountedSession?: string } = {}) {
  const registrations: Registration[] = []
  const tabs: Array<{ id: string; kind: string }> = []
  const opened: string[] = []
  let listener: (() => void) | undefined
  let mountedSession = options.mountedSession
  const mounted = {
    getSnapshot: () => mountedSession,
    subscribe(next: () => void) {
      listener = next
      return () => { listener = undefined }
    },
  }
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
    sidebarRight: {
      openTab(kind: string) {
        opened.push(kind)
      },
      mounted,
    },
    sidebarRightTabs: {
      register(definition: { id: string; kind: string }) {
        tabs.push(definition)
        return () => {}
      },
    },
    remote: { commands: { execute: harness.execute } },
    effect(callback: () => () => void) {
      return callback()
    },
  }
  return {
    ctx,
    registrations,
    tabs,
    opened,
    setMounted(next: string | undefined) {
      mountedSession = next
      listener?.()
    },
  }
}

function newWorkspace(overrides: Partial<WorkspaceRecord> = {}): WorkspaceRecord {
  return {
    root: '/w/new',
    title: 'New Workbench',
    initEligible: true,
    origin: 'created',
    planningSessionId: 'session-1',
    projectId: 'project-1',
    registered: true,
    ...overrides,
  }
}

function initialStatus(overrides: Partial<InitStatus> = {}): InitStatus {
  return {
    promptShown: false,
    eligible: true,
    autoPrompt: true,
    pendingRecord: false,
    source: 'none',
    state: { promptShown: false },
    ...overrides,
  }
}

async function withPanel(
  harness: ReturnType<typeof createInitHarness>,
  run: (container: HTMLElement) => Promise<void>,
  options: { mountedSession?: string; locale?: 'zh' | 'en' } = {},
) {
  const { mod, required } = loadClient()
  const client = createClientContext(harness, { mountedSession: options.mountedSession })
  mod.apply(client.ctx)
  const Body = client.registrations.find(registration => registration.spec.name === 'sidebar.right.pane.tab')?.component
  assert.ok(Body, 'panel body is registered')
  const dictionary = options.locale === undefined ? undefined : mod.messages?.[options.locale]
  const t = dictionary === undefined ? undefined : translator(dictionary)
  const { dom, restore } = installDom()
  const { createRoot } = await import('react-dom/client')
  const container = dom.window.document.createElement('div')
  dom.window.document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(React.createElement(Body, {
        sessionId: 'session-1',
        ...(t === undefined ? {} : { t }),
      }))
    })
    await settle()
    await run(container)
    for (const request of harness.requests) {
      assert.equal(request.agentId, 'session-1')
      assert.deepEqual([...request.attachments], [])
      assert.match(request.line, /^\/superagent-workspace /)
    }
    for (const action of harness.parsedRequests().map(request => request.action)) {
      assert.ok(
        ['list', 'overview', 'init-status', 'init-claim', 'init-select', 'need-you'].includes(action),
        `unexpected Client action ${action}`,
      )
    }
    assert.equal(
      required.some(moduleId => moduleId === 'fs' || moduleId === 'node:fs' || moduleId === 'node:fs/promises'),
      false,
      'the Client never requires a filesystem module',
    )
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    restore()
  }
}

test('the panel shows the fixed init form with no default range, conditional source field, status, and reinitialize entry', async () => {
  const workspace = newWorkspace()
  const harness = createInitHarness([workspace], { '/w/new': initialStatus() })
  await withPanel(harness, async (container) => {
    const alerts = container.querySelectorAll('[role="alert"]')
    assert.equal(alerts.length, 0)
    assert.equal(container.querySelectorAll('[data-init-section]').length, 1)
    assert.match(container.textContent ?? '', /Initialization · New Workbench/)

    const choiceRadios = radios(container)
    assert.equal(choiceRadios.length, 4, 'four fixed ranges are offered')
    assert.deepEqual(
      choiceRadios.map(radio => radio.getAttribute('aria-label')),
      [
        '1. AGENTS basic info only',
        '2. Basic info + PRD/design draft',
        '3. Reconnaissance / current-state notes only',
        '4. No initialization',
      ],
    )
    assert.equal(choiceRadios.every(radio => radio.checked === false), true, 'there is no default range')
    assert.equal(container.querySelector('input[aria-label="Requirement source"]'), null, 'source is hidden unless range 2 is selected')
    assert.equal(buttonByText(container, 'Start initialization').disabled, true, 'submit waits for an explicit range')
    assert.ok(buttonByLabel(container, 'Skip initialization'))
    assert.ok(buttonByLabel(container, 'Close initialization'))

    await click(radioByLabel(container, '2. Basic info + PRD/design draft'))
    const source = container.querySelector<HTMLInputElement>('input[aria-label="Requirement source"]')
    assert.ok(source, 'range 2 shows the optional requirement source field')
    await typeInto(source, 'https://example.invalid/req')
    assert.equal(buttonByText(container, 'Start initialization').disabled, false)

    await click(radioByLabel(container, '3. Reconnaissance / current-state notes only'))
    assert.equal(container.querySelector('input[aria-label="Requirement source"]'), null, 'source hides again for non-2 ranges')

    await click(radioByLabel(container, '2. Basic info + PRD/design draft'))
    await typeInto(
      container.querySelector<HTMLInputElement>('input[aria-label="Requirement source"]') as HTMLInputElement,
      'https://example.invalid/req',
    )
    await click(buttonByText(container, 'Start initialization'))

    const selected = harness.parsedRequests().find(request => request.action === 'init-select')
    assert.deepEqual(selected, {
      action: 'init-select',
      path: '/w/new',
      range: 2,
      requirementSource: 'https://example.invalid/req',
    })
    assert.equal(harness.parsedRequests().some(request => request.requirementSource === 'not allowed'), false)
    assert.match(container.textContent ?? '', /Recent initialization: Range 2/)
    assert.match(container.textContent ?? '', /Requirement source: https:\/\/example\.invalid\/req/)
    assert.match(container.textContent ?? '', /Selected at: 2026-12-15T12:00:00\.000Z/)
    assert.ok(buttonByLabel(container, 'Reinitialize New Workbench'))
    assert.equal(container.querySelectorAll('form input[type="radio"]').length, 0, 'form closed after selection')

    await click(buttonByLabel(container, 'Reinitialize New Workbench'))
    const reopened = radios(container)
    assert.equal(reopened.length, 4)
    assert.equal(reopened.every(radio => radio.checked === false), true, 'reinitialize also has no default')
    assert.equal(container.querySelector('input[aria-label="Requirement source"]'), null)
  })
})

test('skip and close hide the prompt and a remounted panel does not auto-show it again', async () => {
  for (const label of ['Skip initialization', 'Close initialization']) {
    const workspace = newWorkspace({ root: '/w/skip', title: 'Skip Workbench' })
    const harness = createInitHarness([workspace], { '/w/skip': initialStatus() })
    await withPanel(harness, async (container) => {
      assert.equal(radios(container).length, 4, 'auto prompt is shown on mount')
      await click(buttonByLabel(container, label))
      assert.equal(radios(container).length, 0, `${label} hides the form`)
      assert.equal(harness.statuses['/w/skip']?.promptShown, true)
      assert.equal(harness.statuses['/w/skip']?.autoPrompt, false)
    })
    // A second mount sees promptShown=true, so it offers only the manual entry.
    await withPanel(harness, async (container) => {
      assert.equal(radios(container).length, 0, 'the prompt is not auto-shown a second time')
      assert.ok(buttonByLabel(container, 'Initialize Skip Workbench'))
      await click(buttonByLabel(container, 'Initialize Skip Workbench'))
      assert.equal(radios(container).length, 4, 'manual entry reopens the fixed form')
      assert.equal(radios(container).every(radio => radio.checked === false), true)
    })
    assert.equal(
      harness.parsedRequests().filter(request => request.action === 'init-claim').length,
      1,
      'the prompt is claimed once; reopening the form does not claim again',
    )
  }
})

test('an uninitialized imported Workspace has a manual init entry and never auto-prompts', async () => {
  const workspace = newWorkspace({
    root: '/w/old',
    title: 'Old Workbench',
    initEligible: false,
    origin: 'imported',
    planningSessionId: undefined,
  })
  const harness = createInitHarness([workspace], {
    '/w/old': initialStatus({ eligible: false, autoPrompt: false }),
  })
  await withPanel(harness, async (container) => {
    assert.equal(radios(container).length, 0, 'no automatic form for an existing Workspace')
    assert.equal(container.querySelectorAll('[data-init-section]').length, 0)
    await click(buttonByLabel(container, 'Initialize workspace Old Workbench'))
    assert.equal(radios(container).length, 4, 'manual entry opens the fixed form')
    assert.equal(radios(container).every(radio => radio.checked === false), true)
  })
})

test('the Client auto-opens the plugin tab when the mounted Session needs the initialization prompt', async () => {
  const needing = newWorkspace({ root: '/w/needing', title: 'Needing', planningSessionId: 'session-1' })
  const quiet = newWorkspace({ root: '/w/quiet', title: 'Quiet', planningSessionId: 'session-2' })
  const harness = createInitHarness([needing, quiet], {
    '/w/needing': initialStatus({ promptShown: false, autoPrompt: true }),
    '/w/quiet': initialStatus({ promptShown: true, autoPrompt: false, range: 1, rangeLabel: 'AGENTS basic info only', selectedAt: '2026-12-15', source: 'state' }),
  })
  const { mod } = loadClient()
  const client = createClientContext(harness, { mountedSession: 'session-1' })
  mod.apply(client.ctx)
  await settle()
  assert.deepEqual(client.opened, ['dsh-superagent-workbench'], 'the tab auto-opens for the new Workspace prompt')

  client.setMounted('session-2')
  await settle()
  assert.deepEqual(client.opened, ['dsh-superagent-workbench'], 'an already shown Workspace does not auto-open')

  harness.statuses['/w/needing']!.promptShown = true
  harness.statuses['/w/needing']!.autoPrompt = false
  client.setMounted('session-1')
  await settle()
  assert.equal(client.opened.length, 1, 'a claimed prompt does not auto-open the tab again')
  assert.equal(
    harness.parsedRequests().filter(request => request.action === 'overview').length,
    3,
    'each Session check reads one overview',
  )
})

test('auto-open and panel share one overview read and one initial claim', async () => {
  const workspace = newWorkspace({ root: '/w/shared', title: 'Shared Workbench' })
  const harness = createInitHarness([workspace], { '/w/shared': initialStatus() })
  await withPanel(harness, async (container) => {
    assert.equal(radios(container).length, 4, 'the prompt form opens')
  }, { mountedSession: 'session-1' })
  const actions = harness.parsedRequests().map(request => request.action)
  assert.equal(actions.filter(action => action === 'overview').length, 1)
  assert.equal(actions.filter(action => action === 'init-claim').length, 1)
})

test('the panel follows the Chinese locale through the slot translator', async () => {
  const workspace = newWorkspace({ root: '/w/zh', title: '中文需求' })
  const harness = createInitHarness([workspace], { '/w/zh': initialStatus() })
  await withPanel(harness, async (container) => {
    assert.match(container.textContent ?? '', /Superagent 工作台/)
    assert.match(container.textContent ?? '', /需求 Workspace：识别、创建、导入、进入与初始化。/)
    assert.ok(container.querySelector('input[aria-label="Workspace 路径"]'))
    const entrySection = container.querySelector('[data-workspace-create-import]')
    assert.ok(entrySection, 'the controller Workspace entry is present')
    assert.deepEqual(
      Array.from(entrySection!.querySelectorAll('button')).map(button => button.textContent?.trim()),
      ['判别'],
      'the single entry offers one detect button, not separate create / import buttons',
    )
    assert.deepEqual(
      radios(container).map(radio => radio.getAttribute('aria-label')),
      [
        '1. 只补 AGENTS 基本信息',
        '2. 基本信息 + PRD/design 初稿',
        '3. 仅侦察 / 现状笔记',
        '4. 不初始化',
      ],
    )
    assert.ok(buttonByLabel(container, '跳过初始化'))
    assert.ok(buttonByLabel(container, '关闭初始化'))
    await click(buttonByText(container, '判别'))
    assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /Workspace 路径不能为空。/)
  }, { locale: 'zh' })
})

test('the panel localizes a Host operation error in Chinese and keeps the Host text in English', async () => {
  const message = 'Workspace is already known to this plugin: /w/duplicate'
  const text = encodeWorkspaceCommandError('workspace-exists', message)
  const harnessZh = createInitHarness([], {}, { error: { action: 'overview', text } })
  await withPanel(harnessZh, async (container) => {
    assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /该 Workspace 已存在。/)
  }, { locale: 'zh' })
  const harnessEn = createInitHarness([], {}, { error: { action: 'overview', text } })
  await withPanel(harnessEn, async (container) => {
    const alert = container.querySelector('[role="alert"]')?.textContent ?? ''
    assert.ok(alert.includes(message), `expected the original Host message, got ${alert}`)
  }, { locale: 'en' })
})

test('the panel keeps an unstructured Host error text as-is', async () => {
  const harness = createInitHarness([], {}, {
    error: { action: 'overview', text: 'Host is temporarily unavailable.' },
  })
  await withPanel(harness, async (container) => {
    const alert = container.querySelector('[role="alert"]')?.textContent ?? ''
    assert.ok(alert.includes('Host is temporarily unavailable.'), `expected raw Host text, got ${alert}`)
  }, { locale: 'zh' })
})

test('the panel falls back to the message for an unknown Host error code', async () => {
  const message = 'A future Host error.'
  const text = JSON.stringify({ error: { code: 'future-code', message } })
  const harness = createInitHarness([], {}, { error: { action: 'overview', text } })
  await withPanel(harness, async (container) => {
    const alert = container.querySelector('[role="alert"]')?.textContent ?? ''
    assert.equal(alert, message)
  }, { locale: 'zh' })
})

test('a claimed prompt invalidates the overview cache for the next panel mount', async () => {
  const workspace = newWorkspace({ root: '/w/cache', title: 'Cache Workbench' })
  const harness = createInitHarness([workspace], { '/w/cache': initialStatus() })
  const { mod } = loadClient()
  const client = createClientContext(harness, { mountedSession: 'session-1' })
  mod.apply(client.ctx)
  const Body = client.registrations.find(registration => registration.spec.name === 'sidebar.right.pane.tab')?.component
  assert.ok(Body, 'panel body is registered')
  const { dom, restore } = installDom()
  const { createRoot } = await import('react-dom/client')
  const mount = async () => {
    const container = dom.window.document.createElement('div')
    dom.window.document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(Body, { sessionId: 'session-1' }))
    })
    await settle()
    return { root, container }
  }
  let first: { root: ReturnType<typeof createRoot>; container: HTMLDivElement } | undefined
  let second: { root: ReturnType<typeof createRoot>; container: HTMLDivElement } | undefined
  try {
    first = await mount()
    assert.equal(radios(first.container).length, 4, 'the first mount claims and shows the prompt')
    assert.equal(harness.parsedRequests().filter(request => request.action === 'overview').length, 1)
    assert.equal(harness.parsedRequests().filter(request => request.action === 'init-claim').length, 1)

    await act(async () => {
      first?.root.unmount()
    })
    first?.container.remove()

    second = await mount()
    assert.equal(radios(second.container).length, 0, 'the claimed prompt is not shown again')
    assert.ok(buttonByLabel(second.container, 'Initialize Cache Workbench'))
    assert.equal(harness.parsedRequests().filter(request => request.action === 'overview').length, 2)
    assert.equal(harness.parsedRequests().filter(request => request.action === 'init-claim').length, 1)
  } finally {
    await act(async () => {
      first?.root.unmount()
      second?.root.unmount()
    })
    first?.container.remove()
    second?.container.remove()
    restore()
  }
})
