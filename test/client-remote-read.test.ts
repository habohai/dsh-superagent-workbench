import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'

const require = createRequire(import.meta.url)
const COMMAND_PREFIX = '/superagent-workspace '
const AUTHORITY_COMMAND_PREFIX = '/superagent-authority '
const READ_PATH = '/superagent-workbench/api/read'

interface Registration {
  spec: { name: string; key?: string; id?: string }
  component: React.ComponentType<{ sessionId?: string; t?: (key: string, params?: Record<string, string | number>) => string }>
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

interface PanelRequest {
  agentId: string
  line: string
  attachments: readonly unknown[]
}

interface FetchCall {
  url: string
  init?: RequestInit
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

type FakeResponse = {
  ok: boolean
  status: number
  text(): Promise<string>
}

type FakeFetch = (input: string, init?: RequestInit) => Promise<FakeResponse>

function jsonResponse(value: unknown, status = 200): FakeResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(value),
  }
}

function loadClient(options: { fetch?: FakeFetch; origin?: string } = {}) {
  let factory: ((require: NodeRequire) => ClientModule) | undefined
  let id: string | undefined
  const window = {
    __ModuleLoader__: {
      load(entry: { id: string; factory: (require: NodeRequire) => ClientModule }) {
        id = entry.id
        factory = entry.factory
      },
    },
    location: { origin: options.origin ?? 'http://host.test' },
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

function commandError(text: string): RemoteResult<CommandExecution> {
  return {
    ok: true,
    value: { commandId: 'cmd-test', result: { kind: 'error', text } },
  }
}

/**
 * Status payload the fake `controller-feishu-binding-status` command answers.
 * The route fixture below uses a different chatId, so each scenario proves
 * which channel produced the binding the section shows.
 */
const BINDING_STATUS_COMMAND_VALUE = {
  action: 'controller-feishu-binding-status',
  bound: true,
  state: 'bound',
  binding: {
    chatId: 'oc_command',
    profile: 'free-bot',
    botOpenId: 'ou_dedicated',
    source: 'manual',
    boundAt: '2026-12-30T00:00:00.000Z',
  },
  profile: 'free-bot',
  botOpenId: 'ou_dedicated',
  candidates: [{ chatId: 'oc_command', name: 'Owner chat' }],
  message: 'controller Feishu binding status',
}

function initWorkspace(workspace: WorkspaceRecord) {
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

function createHarness(
  initialWorkspaces: WorkspaceRecord[],
  initialStatuses: Record<string, InitStatus>,
) {
  const requests: PanelRequest[] = []
  let workspaces = initialWorkspaces.map(workspace => ({ ...workspace }))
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
    // The panel also reads the unrelated run-authority block; answer it
    // without counting it as a Workspace request under test.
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
    if (request.action === 'overview') {
      return commandSuccess({ workspaces, init: statusResult(agentId) })
    }
    if (request.action === 'init-status') {
      return commandSuccess(statusResult(agentId, request.path))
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
      if (![1, 2, 3, 4].includes(request.range)) {
        return commandError('range is required for init-select.')
      }
      const status = statusFor(workspace.root)
      const label = ['AGENTS basic info only', 'Basic info + PRD/design draft', 'Reconnaissance / current-state notes only', 'No initialization'][request.range - 1]
      status.promptShown = true
      status.autoPrompt = false
      status.pendingRecord = request.range !== 4
      status.source = 'state'
      status.range = request.range
      status.rangeLabel = label
      status.selectedAt = '2026-12-15T12:00:00.000Z'
      status.state = {
        promptShown: true,
        lastRange: request.range,
        lastSelectedAt: status.selectedAt,
      }
      return commandSuccess({
        status: 'selected',
        workspace: initWorkspace(workspace),
        init: status,
        range: request.range,
        selectedAt: status.selectedAt,
        prompted: request.range !== 4,
        ...(workspace.planningSessionId === undefined ? {} : { planningSessionId: workspace.planningSessionId }),
        instruction: 'fixed initialization prompt',
        message: 'selected',
      })
    }
    if (request.action === 'detect') {
      return commandSuccess({
        entry: {
          path: request.path,
          exists: false,
          shape: 'empty',
          suggestedAction: 'create',
          traits: [],
          reason: 'The path does not exist; a new Workspace can be created there.',
        },
        message: 'empty',
      })
    }
    if (request.action === 'create') {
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
      statuses[workspace.root] = {
        promptShown: true,
        promptShownAt: '2026-12-15T00:00:00.000Z',
        eligible: true,
        autoPrompt: false,
        pendingRecord: false,
        source: 'none',
        state: { promptShown: true },
      }
      return commandSuccess({ workspace })
    }
    if (request.action === 'need-you') {
      const workspace = find(undefined, agentId)
      return commandSuccess(workspace === undefined
        ? { workspace: '', tasks: [] }
        : { workspace: workspace.root, tasks: [] })
    }
    if (request.action === 'controller-feishu-binding-status') {
      return commandSuccess(BINDING_STATUS_COMMAND_VALUE)
    }
    return commandError(`Unsupported Workspace action ${request.action}`)
  }
  const parsedRequests = () => requests.map(
    request => JSON.parse(request.line.slice(COMMAND_PREFIX.length)),
  )
  return { execute, requests, parsedRequests, statuses, statusResult, find, list: () => workspaces }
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

async function click(element: HTMLElement) {
  await act(async () => {
    element.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true }))
  })
  await settle()
}

async function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(globalThis.HTMLInputElement.prototype, 'value')?.set
  assert.ok(setter)
  await act(async () => {
    setter.call(input, value)
    input.dispatchEvent(new globalThis.Event('input', { bubbles: true }))
    input.dispatchEvent(new globalThis.Event('change', { bubbles: true }))
  })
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

function createClientContext(
  commands: ReturnType<typeof createHarness>,
  options: { mountedSession?: string } = {},
) {
  const registrations: Registration[] = []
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
      register() {
        return () => {}
      },
    },
    remote: { commands: { execute: commands.execute } },
    effect(callback: () => () => void) {
      return callback()
    },
  }
  return {
    ctx,
    registrations,
    opened,
    setMounted(next: string | undefined) {
      mountedSession = next
      listener?.()
    },
  }
}

function newWorkspace(overrides: Partial<WorkspaceRecord> = {}): WorkspaceRecord {
  return {
    root: '/w/remote',
    title: 'Remote Workbench',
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

function createFetch(
  handler: (url: URL, call: FetchCall) => Promise<FakeResponse>,
  calls: FetchCall[],
): FakeFetch {
  return async (input, init) => {
    const call = { url: input, ...(init === undefined ? {} : { init }) }
    calls.push(call)
    return await handler(new URL(input), call)
  }
}

async function renderPanel(
  mod: ClientModule,
  commands: ReturnType<typeof createHarness>,
  options: { mountedSession?: string } = {},
  run: (container: HTMLElement) => Promise<void>,
) {
  const client = createClientContext(commands, options)
  mod.apply(client.ctx)
  const Body = client.registrations.find(registration => registration.spec.name === 'sidebar.right.pane.tab')?.component
  assert.ok(Body, 'panel body is registered')
  const { restore } = installDom()
  const { createRoot } = await import('react-dom/client')
  const container = globalThis.document.createElement('div')
  globalThis.document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(React.createElement(Body, { sessionId: 'session-1' }))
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
  return client
}

test('auto-open and panel reads use the read route and keep init-claim/init-select on commands', async () => {
  const workspace = newWorkspace()
  const harness = createHarness([workspace], { '/w/remote': initialStatus() })
  const calls: FetchCall[] = []
  const fetch = createFetch(async (url) => {
    const action = url.searchParams.get('action')
    const sessionId = url.searchParams.get('sessionId')
    if (action === 'need-you') {
      assert.equal(sessionId, 'session-1')
      return jsonResponse({ workspace: workspace.root, tasks: [] })
    }
    assert.equal(action, 'overview')
    assert.equal(sessionId, 'session-1')
    return jsonResponse({
      workspaces: harness.list(),
      init: harness.statusResult(sessionId ?? ''),
    })
  }, calls)
  const mod = loadClient({ fetch })
  const client = await renderPanel(mod, harness, { mountedSession: 'session-1' }, async (container) => {
    assert.equal(container.querySelectorAll('form input[type="radio"]').length, 4, 'the prompt form opens')
    assert.equal(calls.length, 2, 'auto-open and panel share one overview read plus one need-you read')
    const url = new URL(calls[0]!.url)
    assert.equal(url.pathname, READ_PATH)
    assert.equal(url.searchParams.get('action'), 'overview')
    assert.equal(url.searchParams.get('sessionId'), 'session-1')
    assert.deepEqual(
      harness.parsedRequests().map(request => request.action),
      ['init-claim'],
      'only the claim uses a session command',
    )

    await click(radioByLabel(container, '1. AGENTS basic info only'))
    await click(buttonByText(container, 'Start initialization'))
    assert.deepEqual(
      harness.parsedRequests().map(request => request.action),
      ['init-claim', 'init-select'],
      'init-select remains a session command',
    )
    assert.equal(calls.length, 4, 'the post-write refresh uses the read route for overview and need-you')
    assert.deepEqual(
      calls.map(call => new URL(call.url).searchParams.get('action')),
      ['overview', 'need-you', 'overview', 'need-you'],
    )
  })
  assert.deepEqual(client.opened, ['dsh-superagent-workbench'], 'the automatic-open check found the prompt')
})

test('the read transport accepts HTTP(S) and the DSH Desktop origin and keeps other origins on commands', async () => {
  const accepted = [
    'http://localhost:3000',
    'https://host.test',
    'dsh-app://app',
  ]
  for (const origin of accepted) {
    const workspace = newWorkspace({ title: `Accepted ${origin}` })
    const harness = createHarness([workspace], {
      '/w/remote': initialStatus({
        promptShown: true,
        autoPrompt: false,
        range: 1,
        rangeLabel: 'AGENTS basic info only',
        selectedAt: '2026-12-15',
        source: 'state',
      }),
    })
    const calls: FetchCall[] = []
    const fetch = createFetch(async (url) => {
      const sessionId = url.searchParams.get('sessionId') ?? ''
      if (url.searchParams.get('action') === 'need-you') {
        return jsonResponse({ workspace: workspace.root, tasks: [] })
      }
      assert.equal(url.searchParams.get('action'), 'overview', origin)
      return jsonResponse({ workspaces: harness.list(), init: harness.statusResult(sessionId) })
    }, calls)
    const mod = loadClient({ origin, fetch })
    await renderPanel(mod, harness, {}, async (container) => {
      assert.ok((container.textContent ?? '').includes(`Accepted ${origin}`), `${origin}: panel rendered`)
      assert.equal(calls.length, 2, `${origin}: overview and need-you use the read route`)
      assert.equal(
        calls[0]!.url,
        `${origin}${READ_PATH}?sessionId=session-1&action=overview`,
        `${origin}: same-origin route URL`,
      )
      assert.equal(
        calls[1]!.url,
        `${origin}${READ_PATH}?sessionId=session-1&action=need-you`,
        `${origin}: same-origin need-you route URL`,
      )
      assert.equal(harness.parsedRequests().length, 0, `${origin}: no read-only command`)
    })
  }

  const rejected = ['file:///tmp/page.html', 'data:text/html,<html></html>', 'null', 'dsh-app://shell']
  for (const origin of rejected) {
    const workspace = newWorkspace({ title: `Rejected ${origin}` })
    const harness = createHarness([workspace], {
      '/w/remote': initialStatus({
        promptShown: true,
        autoPrompt: false,
        range: 1,
        rangeLabel: 'AGENTS basic info only',
        selectedAt: '2026-12-15',
        source: 'state',
      }),
    })
    const calls: FetchCall[] = []
    const fetch = createFetch(async () => {
      throw new Error('an unsupported origin must not fetch the read route')
    }, calls)
    const mod = loadClient({ origin, fetch })
    await renderPanel(mod, harness, {}, async (container) => {
      assert.ok((container.textContent ?? '').includes(`Rejected ${origin}`), `${origin}: panel rendered`)
      assert.equal(calls.length, 0, `${origin}: no read route request`)
      const commands = () => harness.parsedRequests()
        .map(request => request.action)
        .filter(action => action !== 'need-you')
      assert.deepEqual(
        commands(),
        ['overview'],
        `${origin}: overview falls back to the command`,
      )
      assert.equal(
        harness.parsedRequests().filter(request => request.action === 'need-you').length,
        1,
        `${origin}: need-you also falls back to the command`,
      )
      await click(buttonByLabel(container, `Reinitialize Rejected ${origin}`))
      assert.deepEqual(
        commands(),
        ['overview', 'init-status'],
        `${origin}: init-status falls back to the command`,
      )
    })
  }
})

test('Desktop dsh-app auto-open and panel reads use the protocol bridge and keep writes on commands', async () => {
  const workspace = newWorkspace()
  const harness = createHarness([workspace], { '/w/remote': initialStatus() })
  const calls: FetchCall[] = []
  const fetch = createFetch(async (url) => {
    const action = url.searchParams.get('action')
    const sessionId = url.searchParams.get('sessionId')
    assert.equal(url.protocol, 'dsh-app:')
    assert.equal(url.hostname, 'app')
    if (action === 'need-you') {
      assert.equal(sessionId, 'session-1')
      return jsonResponse({ workspace: workspace.root, tasks: [] })
    }
    assert.equal(action, 'overview')
    assert.equal(sessionId, 'session-1')
    return jsonResponse({ workspaces: harness.list(), init: harness.statusResult(sessionId ?? '') })
  }, calls)
  const mod = loadClient({ origin: 'dsh-app://app', fetch })
  const client = await renderPanel(mod, harness, { mountedSession: 'session-1' }, async (container) => {
    assert.equal(container.querySelectorAll('form input[type="radio"]').length, 4, 'the prompt form opens')
    assert.equal(calls.length, 2, 'auto-open and panel share one overview read plus one need-you read')
    const url = new URL(calls[0]!.url)
    assert.equal(url.pathname, READ_PATH)
    assert.equal(url.searchParams.get('action'), 'overview')
    assert.equal(url.searchParams.get('sessionId'), 'session-1')
    assert.deepEqual(
      harness.parsedRequests().map(request => request.action),
      ['init-claim'],
      'only the claim uses a session command',
    )

    await click(radioByLabel(container, '1. AGENTS basic info only'))
    await click(buttonByText(container, 'Start initialization'))
    assert.deepEqual(
      harness.parsedRequests().map(request => request.action),
      ['init-claim', 'init-select'],
      'init-select remains a session command',
    )
    assert.equal(calls.length, 4, 'the post-write refresh uses the protocol bridge for overview and need-you')
    assert.deepEqual(
      calls.map(call => new URL(call.url).searchParams.get('action')),
      ['overview', 'need-you', 'overview', 'need-you'],
    )
    assert.ok(calls.every(call => call.url.startsWith('dsh-app://app/superagent-workbench/api/read?')))
  })
  assert.deepEqual(client.opened, ['dsh-superagent-workbench'], 'the automatic-open check found the prompt')
})

test('Desktop dsh-app panel init-status reads use the protocol bridge without a read-only command', async () => {
  const workspace = newWorkspace({ title: 'Desktop Status' })
  const harness = createHarness([workspace], {
    '/w/remote': initialStatus({
      promptShown: true,
      autoPrompt: false,
      range: 1,
      rangeLabel: 'AGENTS basic info only',
      selectedAt: '2026-12-15',
      source: 'state',
    }),
  })
  const calls: FetchCall[] = []
  const fetch = createFetch(async (url) => {
    const action = url.searchParams.get('action')
    const sessionId = url.searchParams.get('sessionId') ?? ''
    assert.equal(url.protocol, 'dsh-app:')
    assert.equal(url.hostname, 'app')
    if (action === 'overview') {
      return jsonResponse({ workspaces: harness.list(), init: harness.statusResult(sessionId) })
    }
    if (action === 'init-status') {
      return jsonResponse(harness.statusResult(sessionId, url.searchParams.get('path') ?? undefined))
    }
    if (action === 'need-you') {
      return jsonResponse({ workspace: workspace.root, tasks: [] })
    }
    return jsonResponse({ error: { code: 'invalid-request', message: 'unexpected action' } }, 400)
  }, calls)
  const mod = loadClient({ origin: 'dsh-app://app', fetch })
  await renderPanel(mod, harness, {}, async (container) => {
    assert.equal(calls.length, 2)
    assert.equal(new URL(calls[0]!.url).searchParams.get('action'), 'overview')
    await click(buttonByLabel(container, 'Reinitialize Desktop Status'))
    assert.equal(calls.length, 4, 'manual init adds one protocol bridge init-status read and one need-you refresh')
    const statusUrl = new URL(calls[2]!.url)
    assert.equal(statusUrl.pathname, READ_PATH)
    assert.equal(statusUrl.searchParams.get('action'), 'init-status')
    assert.equal(statusUrl.searchParams.get('path'), '/w/remote')
    assert.equal(harness.parsedRequests().length, 0, 'no read-only command is sent')
    assert.equal(container.querySelectorAll('form input[type="radio"]').length, 4)
  })
})

test('panel init-status reads use the read route when only that status is refreshed', async () => {
  const workspace = newWorkspace({ title: 'Status Workbench' })
  const harness = createHarness([workspace], {
    '/w/remote': initialStatus({ promptShown: true, autoPrompt: false, range: 1, rangeLabel: 'AGENTS basic info only', selectedAt: '2026-12-15', source: 'state' }),
  })
  const calls: FetchCall[] = []
  const fetch = createFetch(async (url) => {
    const action = url.searchParams.get('action')
    const sessionId = url.searchParams.get('sessionId') ?? ''
    if (action === 'overview') {
      return jsonResponse({ workspaces: harness.list(), init: harness.statusResult(sessionId) })
    }
    if (action === 'init-status') {
      return jsonResponse(harness.statusResult(sessionId, url.searchParams.get('path') ?? undefined))
    }
    if (action === 'need-you') {
      return jsonResponse({ workspace: workspace.root, tasks: [] })
    }
    return jsonResponse({ error: { code: 'invalid-request', message: 'unexpected action' } }, 400)
  }, calls)
  const mod = loadClient({ fetch })
  await renderPanel(mod, harness, {}, async (container) => {
    assert.equal(calls.length, 2)
    assert.equal(new URL(calls[0]!.url).searchParams.get('action'), 'overview')
    await click(buttonByLabel(container, 'Reinitialize Status Workbench'))
    assert.equal(calls.length, 4, 'manual init adds one remote init-status read and one need-you refresh')
    const statusUrl = new URL(calls[2]!.url)
    assert.equal(statusUrl.pathname, READ_PATH)
    assert.equal(statusUrl.searchParams.get('action'), 'init-status')
    assert.equal(statusUrl.searchParams.get('path'), '/w/remote')
    assert.equal(harness.parsedRequests().length, 0, 'no read-only command is sent')
    assert.equal(container.querySelectorAll('form input[type="radio"]').length, 4)
  })
})

test('a missing or unreachable read route falls back to the existing session commands', async () => {
  const cases: Array<{ name: string; fetch: (url: URL, call: FetchCall) => Promise<FakeResponse> }> = [
    {
      name: '404 route not registered',
      fetch: async () => ({ ok: false, status: 404, text: async () => '' }),
    },
    {
      name: 'SPA HTML response',
      fetch: async () => ({ ok: true, status: 200, text: async () => '<!doctype html><div id="root"></div>' }),
    },
    {
      name: 'transport failure',
      fetch: async () => { throw new Error('network unavailable') },
    },
    {
      name: '503 unavailable',
      fetch: async () => ({ ok: false, status: 503, text: async () => 'unavailable' }),
    },
  ]
  for (const scenario of cases) {
    const workspace = newWorkspace({ title: 'Fallback Workbench' })
    const harness = createHarness([workspace], {
      '/w/remote': initialStatus({ promptShown: true, autoPrompt: false, range: 1, source: 'state' }),
    })
    const calls: FetchCall[] = []
    const fetch = createFetch(scenario.fetch, calls)
    const mod = loadClient({ fetch })
    await renderPanel(mod, harness, {}, async (container) => {
      assert.match(container.textContent ?? '', /Fallback Workbench/, scenario.name)
      const actions = () => harness.parsedRequests().map(request => request.action)
      assert.deepEqual(
        actions().filter(action => action !== 'need-you'),
        ['overview'],
        `${scenario.name}: overview falls back to the command`,
      )
      assert.ok(actions().includes('need-you'), `${scenario.name}: need-you falls back to the command`)
      await click(buttonByLabel(container, 'Reinitialize Fallback Workbench'))
      assert.deepEqual(
        actions().filter(action => action !== 'need-you'),
        ['overview', 'init-status'],
        `${scenario.name}: init-status falls back to the command`,
      )
      assert.ok(calls.length >= 2, `${scenario.name}: both reads tried the route first`)
    })
  }
})

test('a real read-route error is reported and never falls back to a command', async () => {
  const cases: Array<{ name: string; response: FakeResponse; expected: RegExp }> = [
    {
      name: 'typed Host error',
      response: jsonResponse({
        error: {
          code: 'session-not-live',
          message: 'Session session-1 is not live on the Host; it was not found and no Agent was created.',
        },
      }, 404),
      expected: /not live on the Host/,
    },
    {
      name: 'auth rejection',
      response: { ok: false, status: 401, text: async () => '' },
      expected: /HTTP 401/,
    },
  ]
  for (const scenario of cases) {
    const harness = createHarness([], {})
    const calls: FetchCall[] = []
    const fetch = createFetch(async () => scenario.response, calls)
    const mod = loadClient({ fetch })
    await renderPanel(mod, harness, {}, async (container) => {
      const alert = container.querySelector('[role="alert"]')?.textContent ?? ''
      assert.match(alert, scenario.expected, scenario.name)
      assert.equal(harness.parsedRequests().length, 0, `${scenario.name}: no command fallback`)
      assert.equal(calls.length, 1, `${scenario.name}: one remote attempt`)
    })
  }
})

test('write actions stay on the session command while the read route is available', async () => {
  const harness = createHarness([], {})
  const calls: FetchCall[] = []
  const fetch = createFetch(async (url) => {
    const action = url.searchParams.get('action')
    if (action === 'need-you') return jsonResponse({ workspace: '/w/created', tasks: [] })
    assert.equal(action, 'overview')
    const sessionId = url.searchParams.get('sessionId') ?? ''
    return jsonResponse({ workspaces: harness.list(), init: harness.statusResult(sessionId) })
  }, calls)
  const mod = loadClient({ fetch })
  await renderPanel(mod, harness, {}, async (container) => {
    assert.equal(calls.length, 1, 'the initial panel read uses the route')
    await typeInto(
      container.querySelector<HTMLInputElement>('input[aria-label="Workspace path"]') as HTMLInputElement,
      '/w/created',
    )
    await typeInto(
      container.querySelector<HTMLInputElement>('input[aria-label="Workspace title"]') as HTMLInputElement,
      'Created Through Command',
    )
    await click(buttonByText(container, 'Detect'))
    const createButton = container.querySelector<HTMLButtonElement>('[data-workspace-submit="create"]')
    assert.ok(createButton, 'the empty detection offers the create submit')
    await click(createButton!)
    assert.deepEqual(
      harness.parsedRequests().map(request => request.action),
      ['detect', 'create'],
      'detection and the write both stay on the session command',
    )
    assert.equal(calls.length, 3, 'the post-write overview refresh and need-you read use the read route')
    assert.match(container.textContent ?? '', /Created Through Command/)
    assert.equal(
      calls.filter(call => new URL(call.url).searchParams.get('action') === 'overview').length,
      2,
    )
    assert.equal(
      calls.filter(call => new URL(call.url).searchParams.get('action') === 'need-you').length,
      1,
    )
  })
})

test('notify-status and notify-quiet-hours use the read route and fall back to commands when it is unavailable', async () => {
  const workspace = newWorkspace({ title: 'Notify Remote' })
  const harness = createHarness([workspace], {
    '/w/remote': initialStatus({ promptShown: true, autoPrompt: false, range: 1, source: 'state' }),
  })
  const notifyStatus = {
    action: 'status',
    workspace: workspace.root,
    subscriptions: [],
    lastSent: [],
    bound: false,
    unboundReason: {
      code: 'notify-conversation-unbound',
      kind: 'conversation-unbound',
      message: 'The controller has no notification target yet.',
    },
    message: 'notification state',
  }
  const quietHours = {
    action: 'quiet-hours',
    settings: { enabled: true, start: '22:00', end: '08:00' },
    digestAt: '08:00',
    stored: false,
    message: 'defaults',
  }
  const notifyFetch = (notifyAvailable: boolean): FakeFetch =>
    createFetch(async (url) => {
      const action = url.searchParams.get('action')
      const sessionId = url.searchParams.get('sessionId') ?? ''
      if (action === 'overview') {
        return jsonResponse({
          role: 'controller',
          workspaces: harness.list(),
          init: harness.statusResult(sessionId),
        })
      }
      if (action === 'need-you') return jsonResponse({ workspace: '', tasks: [] })
      if (action === 'authority') {
        return jsonResponse({
          role: 'controller',
          status: { openDecisions: [], message: 'authority' },
          options: {
            workspaces: [{ root: workspace.root, title: workspace.title, features: ['demo'] }],
            message: 'options',
          },
        })
      }
      if (notifyAvailable && action === 'notify-status') return jsonResponse(notifyStatus)
      if (notifyAvailable && action === 'notify-quiet-hours') return jsonResponse(quietHours)
      return { ok: false, status: 404, text: async () => '' }
    }, [])

  // With a read transport the two notify reads use the route, not commands.
  const routeCalls: FetchCall[] = []
  const routeFetch = (url: string, init?: RequestInit): Promise<FakeResponse> => {
    routeCalls.push({ url, ...(init === undefined ? {} : { init }) })
    return notifyFetch(true)(url, init)
  }
  const routeMod = loadClient({ fetch: routeFetch })
  await renderPanel(routeMod, harness, {}, async (container) => {
    await settle()
    const actions = routeCalls.map(call => new URL(call.url).searchParams.get('action'))
    assert.ok(actions.includes('notify-status'), 'the panel reads notify-status through the route')
    assert.ok(actions.includes('notify-quiet-hours'), 'the controller reads quiet hours through the route')
    const statusUrl = new URL(routeCalls.find(call => new URL(call.url).searchParams.get('action') === 'notify-status')!.url)
    assert.equal(statusUrl.searchParams.get('sessionId'), 'session-1')
    assert.equal(statusUrl.searchParams.get('workspace'), workspace.root)
    assert.deepEqual(
      harness.parsedRequests().map(request => request.action)
        .filter(action => action === 'notify-status' || action === 'notify-quiet-hours'),
      [],
      'neither read-only notify action reaches commands.execute',
    )
    assert.ok(container.querySelector('[data-notify-toggle]'), 'the route-provided status rendered the switch')
    assert.ok(container.querySelector('[data-quiet-hours]'), 'the route-provided quiet hours rendered the form')
  })

  // Without a usable route (404), the same reads fall back to the session commands.
  const fallbackCalls: FetchCall[] = []
  const fallbackFetch = (url: string, init?: RequestInit): Promise<FakeResponse> => {
    fallbackCalls.push({ url, ...(init === undefined ? {} : { init }) })
    return notifyFetch(false)(url, init)
  }
  const fallbackMod = loadClient({ fetch: fallbackFetch })
  await renderPanel(fallbackMod, harness, {}, async () => {
    await settle()
    const attempted = fallbackCalls.map(call => new URL(call.url).searchParams.get('action'))
    assert.ok(attempted.includes('notify-status'), 'the unavailable route was tried first')
    assert.ok(attempted.includes('notify-quiet-hours'), 'the quiet-hours read was tried first')
    const commands = harness.parsedRequests().map(request => request.action)
    assert.ok(commands.includes('notify-status'), 'a missing route falls back to the notify-status command')
    assert.ok(commands.includes('notify-quiet-hours'), 'a missing route falls back to the quiet-hours command')
  })
})

/**
 * Answer the route reads a controller panel makes around the Feishu channel
 * section, so a binding-status scenario only has to shadow that one action.
 */
function controllerReadResponse(
  url: URL,
  harness: ReturnType<typeof createHarness>,
  workspace: WorkspaceRecord,
): FakeResponse | undefined {
  const action = url.searchParams.get('action')
  const sessionId = url.searchParams.get('sessionId') ?? ''
  if (action === 'overview') {
    return jsonResponse({ role: 'controller', workspaces: harness.list(), init: harness.statusResult(sessionId) })
  }
  if (action === 'need-you') return jsonResponse({ workspace: workspace.root, tasks: [] })
  if (action === 'authority') {
    return jsonResponse({
      role: 'controller',
      status: { openDecisions: [], message: 'no run authority' },
      options: { workspaces: [], message: 'no option' },
    })
  }
  if (action === 'notify-status') {
    return jsonResponse({
      action: 'status',
      workspace: workspace.root,
      subscriptions: [],
      bound: false,
      unboundReason: {
        code: 'notify-conversation-unbound',
        kind: 'conversation-unbound',
        message: 'The controller has no notification target yet.',
      },
      message: 'notification state',
    })
  }
  if (action === 'notify-quiet-hours') {
    return jsonResponse({
      action: 'quiet-hours',
      settings: { enabled: false, start: '22:00', end: '08:00' },
      digestAt: '08:00',
      stored: false,
      message: 'defaults',
    })
  }
  return undefined
}

test('the controller binding status read uses the read route, falls back to its command when the route is missing and surfaces a real route error', async () => {
  const workspace = newWorkspace({ title: 'Binding Remote' })
  const harness = createHarness([workspace], {
    '/w/remote': initialStatus({ promptShown: true, autoPrompt: false, source: 'state' }),
  })
  const routeStatus = {
    action: 'controller-feishu-binding-status',
    bound: true,
    state: 'bound',
    binding: {
      chatId: 'oc_route',
      profile: 'free-bot',
      botOpenId: 'ou_dedicated',
      source: 'manual',
      boundAt: '2026-12-30T00:00:00.000Z',
    },
    profile: 'free-bot',
    botOpenId: 'ou_dedicated',
    candidates: [{ chatId: 'oc_route', name: 'Owner chat' }],
    message: 'controller Feishu binding status',
  }
  const bindingCommandCount = () => harness.parsedRequests()
    .filter(request => request.action === 'controller-feishu-binding-status').length
  const bindingReads = (calls: FetchCall[]) => calls.filter(
    call => new URL(call.url).searchParams.get('action') === 'controller-feishu-binding-status',
  )

  // 1. The route answers: the mount read and the manual reload never reach
  //    commands.execute, so no `Superagent 工作台` command record is produced.
  const routeCalls: FetchCall[] = []
  const routeFetch = createFetch(async (url) => {
    const shared = controllerReadResponse(url, harness, workspace)
    if (shared !== undefined) return shared
    assert.equal(url.searchParams.get('action'), 'controller-feishu-binding-status')
    return jsonResponse(routeStatus)
  }, routeCalls)
  const routeMod = loadClient({ fetch: routeFetch })
  await renderPanel(routeMod, harness, {}, async (container) => {
    const section = container.querySelector<HTMLElement>('[data-controller-feishu-binding]')
    assert.ok(section, 'the controller panel renders the Feishu channel section')
    assert.match(
      section.querySelector('[data-controller-feishu-binding-chat-id]')?.textContent ?? '',
      /oc_route/,
      'the route payload is shown after the existing readControllerFeishuBindingStatus validation',
    )
    assert.equal(bindingCommandCount(), 0, 'the mount read never calls commands.execute')

    const reads = bindingReads(routeCalls)
    assert.equal(reads.length, 1, 'the mount read uses the route exactly once')
    const readUrl = new URL(reads[0]!.url)
    assert.equal(readUrl.pathname, READ_PATH)
    assert.equal(readUrl.searchParams.get('sessionId'), 'session-1')
    assert.equal(readUrl.searchParams.get('path'), null, 'the route read carries no request field')
    assert.equal(readUrl.searchParams.get('chatId'), null, 'the read never sends the write-only chatId')

    await click(buttonByText(section, 'Reload'))
    assert.equal(bindingReads(routeCalls).length, 2, 'the manual reload is another route read')
    assert.equal(bindingCommandCount(), 0, 'the reload never calls commands.execute either')
    assert.match(section.querySelector('[data-controller-feishu-binding-chat-id]')?.textContent ?? '', /oc_route/)
  })

  // 2. The route is not registered (404): the same read falls back to the
  //    existing superagent-workspace command, whose payload is shown.
  const fallbackCalls: FetchCall[] = []
  const fallbackFetch = createFetch(async (url) => {
    if (url.searchParams.get('action') === 'controller-feishu-binding-status') {
      return { ok: false, status: 404, text: async () => '' }
    }
    const shared = controllerReadResponse(url, harness, workspace)
    assert.ok(shared, `unexpected route read ${url.pathname}`)
    return shared
  }, fallbackCalls)
  const fallbackMod = loadClient({ fetch: fallbackFetch })
  await renderPanel(fallbackMod, harness, {}, async (container) => {
    const section = container.querySelector<HTMLElement>('[data-controller-feishu-binding]')
    assert.ok(section, 'the fallback still renders the Feishu channel section')
    assert.equal(bindingReads(fallbackCalls).length, 1, 'the unavailable route was tried first')
    assert.match(
      section.querySelector('[data-controller-feishu-binding-chat-id]')?.textContent ?? '',
      /oc_command/,
      'a missing route falls back to the binding status command payload',
    )
    assert.equal(bindingCommandCount(), 1, 'exactly one binding status command is sent')
  })

  // 3. A real route error (a non-controller Session) is shown and never
  //    silently retried as a command.
  const errorCalls: FetchCall[] = []
  const errorFetch = createFetch(async (url) => {
    if (url.searchParams.get('action') === 'controller-feishu-binding-status') {
      return jsonResponse({
        error: {
          code: 'not-main-session',
          message: 'Only the current Portfolio Controller Session may read the controller Feishu binding.',
        },
      }, 403)
    }
    const shared = controllerReadResponse(url, harness, workspace)
    assert.ok(shared, `unexpected route read ${url.pathname}`)
    return shared
  }, errorCalls)
  const errorMod = loadClient({ fetch: errorFetch })
  await renderPanel(errorMod, harness, {}, async (container) => {
    const section = container.querySelector<HTMLElement>('[data-controller-feishu-binding]')
    assert.ok(section, 'the real error keeps the Feishu channel section')
    const alert = section.querySelector('[data-controller-feishu-binding-read-error]')
    assert.ok(alert, 'a real route error renders the readable read error')
    assert.equal(alert.getAttribute('role'), 'alert')
    assert.match(alert.textContent ?? '', /Only the current Portfolio Controller Session may read/)
    assert.equal(section.querySelector('[data-controller-feishu-binding-body]'), null, 'no binding is fabricated')
    assert.equal(bindingReads(errorCalls).length, 1, 'the route was attempted once')
    assert.equal(bindingCommandCount(), 1, 'a real route error never falls back to the command')
  })

  // 4. A route payload that breaks the existing shape is rejected by the same
  //    readControllerFeishuBindingStatus validation, not rendered.
  const malformedCalls: FetchCall[] = []
  const malformedFetch = createFetch(async (url) => {
    if (url.searchParams.get('action') === 'controller-feishu-binding-status') {
      return jsonResponse({ action: 'controller-feishu-binding-status', state: 'bound', message: 'broken' })
    }
    const shared = controllerReadResponse(url, harness, workspace)
    assert.ok(shared, `unexpected route read ${url.pathname}`)
    return shared
  }, malformedCalls)
  const malformedMod = loadClient({ fetch: malformedFetch })
  await renderPanel(malformedMod, harness, {}, async (container) => {
    const section = container.querySelector<HTMLElement>('[data-controller-feishu-binding]')
    assert.ok(section, 'the section stays mounted for a rejected payload')
    const alert = section.querySelector('[data-controller-feishu-binding-read-error]')
    assert.ok(alert, 'a malformed route payload renders the read error')
    assert.match(
      alert.textContent ?? '',
      /Unexpected response from the controller Feishu binding status operation/,
      'the route payload still goes through readControllerFeishuBindingStatus',
    )
    assert.equal(section.querySelector('[data-controller-feishu-binding-body]'), null)
    assert.equal(bindingCommandCount(), 1, 'a malformed payload does not fall back to the command either')
  })
})
