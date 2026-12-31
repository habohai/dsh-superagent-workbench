import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'

const require = createRequire(import.meta.url)

interface Registration {
  spec: { name: string; key?: string; id?: string; locale?: string }
  component: React.ComponentType<{
    sessionId?: string
    t?: (key: string, params?: Record<string, string | number>) => string
  }>
}

interface ClientModule {
  name: string
  inject: readonly string[]
  apply(ctx: unknown): void
  messages: { en: Record<string, string>; zh: Record<string, string> }
}

interface PanelRequest {
  agentId: string
  command: string
  payload: Record<string, unknown>
  line: string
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

type Translator = (key: string, params?: Record<string, string | number>) => string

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

function translator(dictionary: Record<string, string>): Translator {
  return (key, params) => {
    const template = dictionary[key] ?? key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/g, (match, name: string) => (
      name in params ? String(params[name]) : match
    ))
  }
}

function commandSuccess(value: unknown): RemoteResult<CommandExecution> {
  return {
    ok: true,
    value: { commandId: 'cmd-test', result: { kind: 'success', text: JSON.stringify(value) } },
  }
}

function commandFailure(code: string, message: string): RemoteResult<CommandExecution> {
  return {
    ok: true,
    value: {
      commandId: 'cmd-test',
      result: { kind: 'error', text: JSON.stringify({ error: { code, message } }) },
    },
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

async function click(element: HTMLElement) {
  await act(async () => {
    element.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true }))
  })
  await settle()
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

const WORKSPACE = {
  root: '/w/panel-run',
  title: 'Panel Run Workbench',
  initEligible: false,
  origin: 'imported',
  planningSessionId: 'session-1',
  projectId: 'project-1',
  registered: true,
}

interface RequirementRow {
  feature: string
  ready: boolean
  hasSpec?: boolean
  readyTasks?: string[]
  degraded?: string
  stage?: string
  flags?: string[]
  counts?: { total: number; done: number; blocked: number; ready: number }
}

type PanelRole = 'controller' | 'domain-lead' | 'other'

interface Scenario {
  role?: PanelRole
  workspace?: typeof WORKSPACE
  requirements?: RequirementRow[]
  /** The initialization status the overview read returns. */
  overviewInit?: unknown
  /** The need-you rows the command mock answers; defaults to an empty list. */
  needYou?: unknown
}

function roleOf(options: Scenario): PanelRole {
  return options.role
    ?? ((options.workspace ?? WORKSPACE).planningSessionId === 'session-1' ? 'domain-lead' : 'other')
}

function createHarness(scenario: Scenario) {
  const requests: PanelRequest[] = []
  const workspace = scenario.workspace ?? WORKSPACE
  const role = roleOf(scenario)
  const execute = async (
    agentId: string,
    line: string,
    attachments: readonly unknown[],
  ): Promise<RemoteResult<CommandExecution | undefined>> => {
    assert.equal(attachments.length, 0)
    const workspacePrefix = '/superagent-workspace '
    assert.ok(line.startsWith(workspacePrefix), `unexpected command line ${line}`)
    const payload = JSON.parse(line.slice(workspacePrefix.length)) as Record<string, unknown>
    requests.push({ agentId, command: 'superagent-workspace', payload, line })
    if (payload.action === 'overview') {
      return commandSuccess({
        workspaces: [workspace],
        init: scenario.overviewInit ?? { found: false },
        role,
      })
    }
    if (payload.action === 'need-you') {
      return commandSuccess(scenario.needYou ?? { workspace: workspace.root, tasks: [] })
    }
    if (payload.action === 'detect') {
      const path = String(payload.path)
      const shape = path.includes('imported') ? 'v2' : 'empty'
      return commandSuccess({
        entry: {
          path,
          exists: shape === 'v2',
          shape,
          suggestedAction: shape === 'v2' ? 'reuse' : 'create',
          traits: [],
          reason: shape === 'v2'
            ? 'This is an existing v2 Workspace; it can be reused.'
            : 'The path does not exist; a new Workspace can be created there.',
        },
        message: shape,
      })
    }
    if (payload.action === 'create' || payload.action === 'import') {
      return commandSuccess({
        workspace: {
          ...workspace,
          root: String(payload.path),
          title: payload.title === undefined ? workspace.title : String(payload.title),
        },
      })
    }
    if (payload.action === 'archive-feature' || payload.action === 'unarchive-feature') {
      return commandFailure('invalid-request', 'archive is not expected in this suite')
    }
    return commandFailure('invalid-request', `Unsupported Workspace action ${String(payload.action)}`)
  }
  return { execute, requests }
}

interface RenderOptions extends Scenario {
  t?: Translator
}

function workspaceOptionOf(options: RenderOptions) {
  const workspace = options.workspace ?? WORKSPACE
  const rows = options.requirements ?? []
  return {
    root: workspace.root,
    title: workspace.title,
    features: rows.map(row => row.feature),
    archived: [],
    featureStates: rows.map(row => ({
      name: row.feature,
      hasSpec: row.hasSpec ?? true,
      stage: row.stage ?? (row.ready ? 'ready' : 'empty'),
      flags: row.flags ?? [],
      counts: row.counts ?? { total: 1, done: 0, blocked: 0, ready: row.ready ? 1 : 0 },
    })),
  }
}

async function withPanel(
  options: RenderOptions,
  run: (context: {
    container: HTMLElement
    rerender: (t: Translator) => Promise<void>
    parsedRequests: () => PanelRequest[]
    reads: ReadCall[]
  }) => Promise<void>,
) {
  const reads: ReadCall[] = []
  const fetch: FakeFetch = async (input) => {
    const url = new URL(input)
    const action = url.searchParams.get('action') ?? ''
    if (action !== 'authority') return { ok: false, status: 404, text: async () => '' }
    reads.push({ action, sessionId: url.searchParams.get('sessionId') ?? '' })
    const role = roleOf(options)
    if (role === 'controller') {
      return jsonResponse({
        role: 'controller',
        status: { openDecisions: [], message: 'no authority' },
        options: { workspaces: [workspaceOptionOf(options)], message: 'options' },
      })
    }
    if (role === 'domain-lead') {
      return jsonResponse({
        role: 'domain-lead',
        workspace: workspaceOptionOf(options),
        summary: { inScope: false, features: [] },
      })
    }
    return jsonResponse({ role: 'other' })
  }
  const mod = loadClient({ fetch })
  const harness = createHarness(options)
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
    sidebarRightTabs: {
      register() {
        return () => {}
      },
    },
    remote: { commands: { execute: harness.execute } },
    get: () => undefined,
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
  const rerender = async (t: Translator) => {
    await act(async () => {
      root.render(React.createElement(Body, { sessionId: 'session-1', t }))
    })
    await settle()
  }
  try {
    await act(async () => {
      root.render(React.createElement(Body, {
        sessionId: 'session-1',
        ...(options.t === undefined ? {} : { t: options.t }),
      }))
    })
    await settle()
    await run({
      container,
      rerender,
      parsedRequests: () => harness.requests,
      reads,
    })
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    restore()
  }
}

function overviewInitState(): unknown {
  return {
    found: true,
    workspace: WORKSPACE,
    init: {
      promptShown: true,
      eligible: false,
      autoPrompt: false,
      pendingRecord: false,
      source: 'none',
    },
  }
}

test('the Domain Lead workbench drops run requirement, stop and create/import while keeping its local set', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  await withPanel({
    role: 'domain-lead',
    t: zh,
    requirements: [
      {
        feature: 'done-one',
        ready: false,
        stage: 'done',
        counts: { total: 2, done: 2, blocked: 0, ready: 0 },
      },
    ],
    overviewInit: overviewInitState(),
  }, async ({ container, reads }) => {
    // Removed from the Domain Lead workbench.
    assert.equal(container.querySelector('[data-run-requirement]'), null, 'no Run this requirement section')
    assert.equal(container.querySelector('[data-run-requirement-row]'), null)
    assert.equal(container.querySelector('[data-run-requirement-button]'), null)
    assert.equal(container.querySelector('[data-run-stop]'), null, 'no Stop the active run section')
    assert.equal(
      container.querySelector('[data-workspace-create-import]'),
      null,
      'no create/import Workspace section for the Domain Lead',
    )
    assert.equal(container.querySelector(`input[aria-label="${zh('workspace.pathLabel')}"]`), null)
    assert.equal(container.querySelector(`input[aria-label="${zh('workspace.titleAria')}"]`), null)
    assert.equal(container.querySelector('input'), null, 'no create/import inputs remain')
    assert.equal(container.textContent?.includes('运行需求') ?? false, false)

    // Kept sections.
    assert.ok(container.querySelector('[data-need-you]'), 'the needs-you section stays')
    assert.ok(container.querySelector('[data-authority-summary]'), 'the read-only run-authority summary stays')
    assert.ok(container.querySelector('[data-init-section]'), 'the initialization section stays')
    assert.ok(container.querySelector('[data-repositories-section]'), 'the repository worktrees section stays')
    assert.ok(container.querySelector('[data-workspace-root="/w/panel-run"]'), 'its own Workspace card stays')
    assert.ok(container.querySelector('[data-controller-entry]'), 'the controller-session entry stays')
    assert.equal(container.querySelector('[data-authority]'), null, 'no controller authority block')

    // The independent archive section is not the run-requirement section.
    const archive = container.querySelector<HTMLElement>('[data-feature-archive-section]')
    assert.ok(archive, 'the requirement-archive section stays outside the removed run-requirement section')
    assert.match(archive.textContent ?? '', /需求归档/u)
    assert.ok(container.querySelector('[data-feature-archive-button="done-one"]'), 'the done feature has an Archive button')

    assert.deepEqual(reads, [{ action: 'authority', sessionId: 'session-1' }])
  })
})

test('the controller workbench owns the single-entry Workspace area', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  await withPanel({ role: 'controller', t: zh }, async ({ container, parsedRequests }) => {
    const section = container.querySelector<HTMLElement>('[data-workspace-create-import]')
    assert.ok(section, 'the controller has the Workspace entry section')
    assert.match(section.querySelector('div')?.textContent ?? '', /Workspace 入口/u)
    const pathInput = section.querySelector<HTMLInputElement>(`input[aria-label="${zh('workspace.pathLabel')}"]`)
    const titleInput = section.querySelector<HTMLInputElement>(`input[aria-label="${zh('workspace.titleAria')}"]`)
    assert.ok(pathInput, 'the Workspace path input is present')
    assert.ok(titleInput, 'the Workspace title input is present')
    assert.deepEqual(
      Array.from(section.querySelectorAll('button')).map(button => button.textContent?.trim()),
      [zh('workspace.detect')],
      'the area is a single entry: one detect action, no separate create / import buttons',
    )
    assert.ok(container.querySelector('[data-run-stop]'), 'the controller keeps stop current run')
    assert.equal(
      container.querySelector<HTMLSelectElement>('[data-run-stop-workspace]')?.value,
      WORKSPACE.root,
      'a single known Workspace is selected explicitly for the controller stop',
    )
    assert.equal(container.querySelector('[data-run-requirement]'), null, 'no removed run-requirement block')
    assert.equal(container.querySelector('[data-feature-archive-section]'), null, 'no Domain Lead archive section')
    assert.equal(container.querySelector('[data-authority-summary]'), null)

    await typeInto(pathInput!, '/w/created')
    await typeInto(titleInput!, 'Created Workbench')
    await click(Array.from(section.querySelectorAll('button'))[0]!)
    const createButton = section.querySelector<HTMLButtonElement>('[data-workspace-submit="create"]')
    assert.ok(createButton, 'the empty shape offers the create submit after detection')
    await click(createButton!)
    let createRequest = parsedRequests().find(request => request.payload.action === 'create')
    assert.ok(createRequest, 'clicking Create sends the create command')
    assert.deepEqual(createRequest!.payload, {
      action: 'create',
      path: '/w/created',
      title: 'Created Workbench',
    })
    assert.equal(createRequest!.agentId, 'session-1', 'the current Session is the actor')

    const importPath = container.querySelector<HTMLInputElement>(
      `input[aria-label="${zh('workspace.pathLabel')}"]`,
    )
    assert.ok(importPath, 'the entry stays after the create refresh')
    await typeInto(importPath!, '/w/imported')
    const importTitle = container.querySelector<HTMLInputElement>(
      `input[aria-label="${zh('workspace.titleAria')}"]`,
    )
    await typeInto(importTitle!, 'Imported Workbench')
    await click(Array.from(
      container.querySelector('[data-workspace-create-import]')!.querySelectorAll('button'),
    )[0]!)
    const reuseButton = container.querySelector<HTMLButtonElement>('[data-workspace-submit="reuse"]')
    assert.ok(reuseButton, 'the v2 shape offers the reuse submit after detection')
    await click(reuseButton!)
    const importRequest = parsedRequests().find(request => request.payload.action === 'import')
    assert.ok(importRequest, 'clicking Reuse sends the import command')
    assert.deepEqual(importRequest!.payload, {
      action: 'import',
      path: '/w/imported',
      title: 'Imported Workbench',
    })
    createRequest = parsedRequests().find(
      request => request.payload.action === 'create' && request.payload.path === '/w/imported',
    )
    assert.equal(createRequest, undefined, 'Reuse did not send a create command')
  })
})

test('other Sessions keep the one-hint view and no trimmed management section leaks in', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  await withPanel({ role: 'other', t: zh }, async ({ container, reads }) => {
    assert.ok(container.querySelector('[data-other-view]'), 'the other-Session view')
    assert.equal(container.querySelector('[data-run-requirement]'), null)
    assert.equal(container.querySelector('[data-run-stop]'), null)
    assert.equal(container.querySelector('[data-workspace-create-import]'), null)
    assert.equal(container.querySelector('[data-feature-archive-section]'), null)
    assert.equal(container.querySelector('[data-controller-entry]'), null)
    assert.equal(container.querySelectorAll('input, select, textarea').length, 0)
    assert.deepEqual(reads, [], 'another Session reads no authority')
  })
})


test('the archive section stays available when the removed run-requirement block is gone (zh/en copy)', async () => {
  const mod = loadClient()
  assert.equal(mod.messages.zh['featureArchive.title'], '需求归档')
  assert.equal(mod.messages.en['featureArchive.title'], 'Requirement archive')
  assert.match(mod.messages.zh['featureArchive.hint'] ?? '', /stage/u)
  assert.match(mod.messages.en['featureArchive.hint'] ?? '', /stage/u)

  const zh = translator(mod.messages.zh)
  const en = translator(mod.messages.en)
  await withPanel({
    role: 'domain-lead',
    t: zh,
    requirements: [
      { feature: 'done-one', ready: false, stage: 'done' },
      { feature: 'ready-one', ready: true, stage: 'ready' },
    ],
    overviewInit: overviewInitState(),
  }, async ({ container, rerender }) => {
    assert.equal(container.querySelector('[data-run-requirement]'), null)
    assert.match(
      container.querySelector('[data-feature-archive-section]')?.textContent ?? '',
      /需求归档/u,
    )
    assert.equal(container.querySelector('[data-feature-archive-button="done-one"]')?.textContent?.trim(), '归档')
    assert.equal(container.querySelector('[data-feature-archive-button="ready-one"]'), null)
    const pending = container.querySelector<HTMLElement>('[data-feature-archive-pending]')
    assert.ok(pending, 'the non-done active feature is listed in the cannot-archive group')
    assert.deepEqual(
      Array.from(pending!.querySelectorAll<HTMLElement>('[data-feature-archive-pending-row]'))
        .map(row => row.getAttribute('data-feature-archive-pending-row')),
      ['ready-one'],
    )
    assert.equal(
      pending!.querySelector('[data-feature-archive-pending-title]')?.textContent?.trim(),
      '还不能归档 (1)',
    )
    assert.equal(
      pending!.querySelector('[data-feature-archive-pending-action]'),
      null,
      'no schedulability verdict means no schedulability row and no Go handle button',
    )

    await rerender(en)
    assert.match(
      container.querySelector('[data-feature-archive-section]')?.textContent ?? '',
      /Requirement archive/u,
    )
    assert.equal(container.querySelector('[data-feature-archive-button="done-one"]')?.textContent?.trim(), 'Archive')
    assert.equal(
      container.querySelector('[data-feature-archive-pending-title]')?.textContent?.trim(),
      'Cannot archive yet (1)',
    )
  })
})

test('the remove copy is gone from the zh/en dictionary call sites, but the archive copy remains', async () => {
  const mod = loadClient()
  // The old run-requirement dictionary entries can remain for older Host
  // compatibility text, but the panel no longer renders them.
  assert.equal(mod.messages.zh['featureArchive.action'], '归档')
  assert.equal(mod.messages.en['featureArchive.action'], 'Archive')
  assert.equal(mod.messages.zh['featureArchive.restore'], '恢复')
  assert.equal(mod.messages.en['featureArchive.restore'], 'Restore')
  assert.match(mod.messages.zh['featureArchive.archived'] ?? '', /已归档 \(\{count\}\)/u)
  assert.match(mod.messages.en['featureArchive.archived'] ?? '', /Archived \(\{count\}\)/u)
})
