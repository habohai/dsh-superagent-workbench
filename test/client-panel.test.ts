import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import type { WorkspaceRequest } from '../src/client/api.js'
import { WORKSPACE_PANEL_READ_ACTIONS } from '../src/panel-read-contract.js'

const require = createRequire(import.meta.url)
const COMMAND_PREFIX = '/superagent-workspace '
const RUN_COMMAND_PREFIX = '/superagent-run '
const AUTHORITY_COMMAND_PREFIX = '/superagent-authority '

type Translator = (key: string, params?: Record<string, string | number>) => string

interface Registration {
  spec: { name: string; key?: string; id?: string; order?: number; label?: () => string }
  component: React.ComponentType<{ sessionId?: string; t?: Translator }>
}

interface ClientModule {
  name: string
  inject: readonly string[]
  apply(ctx: unknown): void
  messages: { en: Record<string, string>; zh: Record<string, string> }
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

type PanelFetch = (input: string, init?: RequestInit) => Promise<{
  ok: boolean
  status: number
  text(): Promise<string>
}>

function loadClient(options: { fetch?: PanelFetch } = {}): ClientModule {
  let factory: ((require: NodeRequire) => ClientModule) | undefined
  let id: string | undefined
  const window = {
    ...(options.fetch === undefined ? {} : { location: { origin: 'http://localhost' } }),
    __ModuleLoader__: {
      load(entry: { id: string; factory: (require: NodeRequire) => ClientModule }) {
        id = entry.id
        factory = entry.factory
      },
    },
  }
  const code = readFileSync(new URL('../../lib/client.js', import.meta.url), 'utf8')
  runInNewContext(code, {
    window,
    console,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  }, { filename: 'lib/client.js' })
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

function createPanelHarness(
  initial: WorkspaceRecord[],
  options: {
    holdMigrateApply?: boolean
    role?: 'controller' | 'domain-lead' | 'orchestrator' | 'worker' | 'other'
  } = {},
) {
  const requests: PanelRequest[] = []
  let workspaces = initial.map(record => ({ ...record }))
  let releaseMigrateApply: (() => void) | undefined
  const migrateApplyGate = new Promise<void>(resolve => {
    releaseMigrateApply = resolve
  })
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
      return commandSuccess({
        workspaces,
        init: { found: false },
        ...(options.role === undefined ? {} : { role: options.role }),
      })
    }
    if (request.action === 'detect') {
      return commandSuccess(detectEntry(String(request.path)))
    }
    if (request.action === 'migrate') {
      assert.equal(request.path, '/w/old', 'the preview reads the detected old workbench')
      const preview = {
        sourceRoot: '/w/old',
        sourceTitle: 'Old Workbench',
        workspace: {
          path: request.target,
          title: request.title ?? 'Old Workbench',
        },
        targetExists: false,
        rows: [
          {
            slot: 'dev-one',
            type: 'dev',
            source: 'git@example.com:one.git',
            branch: 'feat/one',
            directory: 'dev-one',
            contractTag: '-',
            priority: 1,
            recognizedBy: 'legacy-repository-table',
          },
          {
            slot: 'contract-one',
            type: 'contract',
            source: '/src/contract',
            branch: 'main',
            branchSource: 'integration-branch',
            directory: 'contract-one',
            contractTag: '-',
            priority: 2,
            recognizedBy: 'dsh-workspace-json',
          },
        ],
        warnings: ['The contract tag is unknown in a preview.'],
        wrote: false,
        approvalToken: 'token-1',
      }
      if (request.confirmed === true) {
        assert.equal(request.approvalToken, 'token-1', 'the apply echoes the preview approvalToken')
        if (request.target === '/w/old-fail') {
          return commandFailure(JSON.stringify({
            error: {
              code: 'repository-add-failed',
              message: 'Migration row 2 ("contract-one") failed: could not be fetched. '
                + 'The new Workspace was removed and nothing was registered or bound. '
                + 'The old Workbench directory was not modified.',
            },
          }))
        }
        if (options.holdMigrateApply === true && request.target === '/w/old-slow') {
          await migrateApplyGate
        }
        const workspace: WorkspaceRecord = {
          root: request.target,
          title: request.title ?? 'Old Workbench',
          initEligible: false,
          origin: 'created',
          planningSessionId: 'lead-migrated',
          projectId: `project-${workspaces.length + 1}`,
          registered: true,
        }
        workspaces = [...workspaces, workspace]
        return commandSuccess({
          preview: { ...preview, wrote: true },
          workspace,
          binding: { status: 'created', planningSessionId: 'lead-migrated', handoverPrompted: true },
          message: `Migrated into ${request.target}.`,
        })
      }
      return commandSuccess({ preview, message: 'migration preview' })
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
        planningSessionId: 'lead-created',
        projectId: `project-${workspaces.length + 1}`,
        registered: true,
      }
      workspaces = [...workspaces, workspace]
      return commandSuccess({
        workspace,
        binding: { status: 'created', planningSessionId: 'lead-created', handoverPrompted: true },
      })
    }
    if (request.action === 'import') {
      const existingLead = request.path === '/w/lead' ? 'lead-old' : 'lead-existing'
      // A live Domain Lead answers without a choice first; the second call
      // carries the human's reuse / new answer.
      const binding = request.path === '/w/lead' && request.binding !== undefined
        ? request.binding === 'reuse'
          ? { status: 'reused', planningSessionId: existingLead }
          : { status: 'rebound', planningSessionId: 'lead-new', previousPlanningSessionId: existingLead }
        : request.path === '/w/imported' && request.binding === undefined
          ? { status: 'choice-required', planningSessionId: existingLead, choices: ['reuse', 'new'] }
          : request.binding === 'reuse'
            ? { status: 'reused', planningSessionId: existingLead }
            : request.binding === 'new'
              ? { status: 'rebound', planningSessionId: 'lead-new', previousPlanningSessionId: existingLead }
              : { status: 'created', planningSessionId: 'lead-created' }
      const workspace: WorkspaceRecord = {
        root: request.path,
        title: request.title ?? request.path.split('/').pop(),
        initEligible: false,
        origin: 'imported',
        planningSessionId: binding.planningSessionId,
        projectId: `project-${workspaces.length + 1}`,
        registered: true,
      }
      workspaces = [...workspaces.filter(row => row.root !== request.path), workspace]
      return commandSuccess({ workspace, binding })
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
  return {
    execute,
    requests,
    releaseMigrateApply: () => { releaseMigrateApply?.() },
  }
}

/**
 * The detection the fake Host returns for one path: /w/old is an old
 * workbench, /w/repo is not a Workspace, /w/imported, /w/lead and
 * /w/existing are v2 Workspaces, and everything else is empty.
 */
function detectEntry(path: string): {
  entry: {
    path: string
    exists: boolean
    shape: string
    suggestedAction: string
    traits: string[]
    reason: string
  }
  message: string
} {
  if (path === '/w/old') {
    return {
      entry: {
        path,
        exists: true,
        shape: 'v1',
        suggestedAction: 'migrate',
        traits: ['legacy-repository-table'],
        reason: 'This is an old workbench directory; migrate it to a new Workspace.',
      },
      message: 'old workbench',
    }
  }
  if (path === '/w/repo') {
    return {
      entry: {
        path,
        exists: true,
        shape: 'other',
        suggestedAction: 'reject',
        traits: [],
        reason: 'This path is not a Workspace root.',
      },
      message: 'not a Workspace',
    }
  }
  if (path === '/w/imported' || path === '/w/lead' || path === '/w/existing') {
    return {
      entry: {
        path,
        exists: true,
        shape: 'v2',
        suggestedAction: 'reuse',
        traits: [],
        reason: 'This is an existing v2 Workspace; it can be reused.',
      },
      message: 'v2 Workspace',
    }
  }
  return {
    entry: {
      path,
      exists: false,
      shape: 'empty',
      suggestedAction: 'create',
      traits: [],
      reason: 'The path does not exist; a new Workspace can be created there.',
    },
    message: 'empty path',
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
    HTMLTextAreaElement: globals.HTMLTextAreaElement,
    Event: globals.Event,
    MouseEvent: globals.MouseEvent,
    Node: globals.Node,
    IS_REACT_ACT_ENVIRONMENT: globals.IS_REACT_ACT_ENVIRONMENT,
  }
  globals.window = dom.window
  globals.document = dom.window.document
  globals.HTMLElement = dom.window.HTMLElement
  globals.HTMLInputElement = dom.window.HTMLInputElement
  globals.HTMLTextAreaElement = dom.window.HTMLTextAreaElement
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

/** Type into a controlled textarea through React's input listener. */
async function typeIntoTextarea(element: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(globalThis.HTMLTextAreaElement.prototype, 'value')?.set
  assert.ok(setter, 'HTMLTextAreaElement value setter exists')
  await act(async () => {
    setter.call(element, value)
    element.dispatchEvent(new globalThis.Event('input', { bubbles: true }))
  })
}

type TicketBoardCommandOutcome = { error: string } | { value: unknown }

interface TicketBoardCommandOptions {
  /**
   * Inspect, mutate the board fixture for, fail, or answer one
   * /superagent-workspace request. Return `{ error }` to make the Host answer
   * with that readable error, `{ value }` for a custom success payload, or
   * undefined for the default success payload.
   */
  onCommand?: (request: Record<string, unknown>) =>
    Promise<TicketBoardCommandOutcome | void> | TicketBoardCommandOutcome | void
  /**
   * Answer a read-route URL before the default authority fixture. Return
   * undefined to leave the read unanswered (the fixture's 404 keeps the
   * command fallback), or a value/status to serve it on the read route.
   */
  onRead?: (url: URL) =>
    { value: unknown; status?: number } | undefined | Promise<{ value: unknown; status?: number } | undefined>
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

test('the panel Client uses one Workspace entry: Host detection first, then the shape action', async () => {
  const mod = loadClient()
  assert.deepEqual(
    [...mod.inject],
    ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'remote', 'remote:commands', 'sessions', 'conversation'],
    'the Client declares only the services it uses',
  )

  const harness = createPanelHarness([
    {
      root: '/w/existing',
      title: 'Existing',
      initEligible: false,
      origin: 'imported',
      planningSessionId: 'other-session',
      projectId: 'project-existing',
      registered: true,
    },
    {
      root: '/w/unbound',
      title: 'Unbound',
      initEligible: false,
      origin: 'imported',
      projectId: 'project-unbound',
      registered: true,
    },
    {
      root: '/w/lead',
      title: 'Lead Held',
      initEligible: false,
      origin: 'imported',
      planningSessionId: 'lead-old',
      projectId: 'project-lead',
      registered: true,
    },
  ])
  const parsedRequests = () => harness.requests.map(
    request => JSON.parse(request.line.slice(COMMAND_PREFIX.length)),
  )
  const lastRequestOf = (action: string) => [...parsedRequests()].reverse()
    .find(request => request.action === action)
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

    const entrySection = () => {
      const section = container.querySelector<HTMLElement>('[data-workspace-create-import]')
      assert.ok(section, 'the Workspace entry section is rendered')
      return section
    }
    const pathInput = () => container.querySelector<HTMLInputElement>('input[aria-label="Workspace path"]') as HTMLInputElement
    const titleInput = () => container.querySelector<HTMLInputElement>('input[aria-label="Workspace title"]') as HTMLInputElement
    const entryButtons = () => Array.from(entrySection().querySelectorAll('button'))
      .map(button => button.textContent?.trim())

    // Single entry: one path input, one optional title, and one detect action.
    assert.ok(pathInput(), 'the Workspace path input is present')
    assert.ok(titleInput(), 'the Workspace title input is present')
    assert.deepEqual(entryButtons(), ['Detect'], 'the entry has no separate create / import buttons')

    // empty -> "will create" plus the create submit.
    await typeInto(pathInput(), '/w/new')
    await typeInto(titleInput(), 'New Workbench')
    await click(buttonByText(entrySection(), 'Detect'))
    assert.deepEqual(lastRequestOf('detect'), { action: 'detect', path: '/w/new' })
    assert.ok(entrySection().querySelector('[data-workspace-shape="empty"]'), 'the empty shape is presented')
    assert.match(
      entrySection().querySelector('[data-workspace-shape-line]')?.textContent ?? '',
      /Will create a new Workspace/,
    )
    assert.match(entrySection().querySelector('[data-workspace-shape-reason]')?.textContent ?? '', /does not exist/)
    assert.deepEqual(
      Array.from(entrySection().querySelectorAll('[data-workspace-detection] button'))
        .map(button => button.textContent?.trim()),
      ['Create'],
      'the empty shape offers only the create submit',
    )
    await click(entrySection().querySelector<HTMLButtonElement>('[data-workspace-submit="create"]') as HTMLButtonElement)
    assert.deepEqual(lastRequestOf('create'), {
      action: 'create',
      path: '/w/new',
      title: 'New Workbench',
    })
    assert.match(container.textContent ?? '', /New Workbench/)

    // v2 -> reuse; a live Domain Lead makes the Host return the reuse / new choice.
    await typeInto(pathInput(), '/w/imported')
    await typeInto(titleInput(), 'Imported Workbench')
    await click(buttonByText(entrySection(), 'Detect'))
    assert.ok(entrySection().querySelector('[data-workspace-shape="v2"]'), 'the v2 shape is presented')
    assert.match(
      entrySection().querySelector('[data-workspace-shape-line]')?.textContent ?? '',
      /Will reuse this Workspace/,
    )
    await click(entrySection().querySelector<HTMLButtonElement>('[data-workspace-submit="reuse"]') as HTMLButtonElement)
    const firstReuse = parsedRequests().find(request => request.action === 'import')
    assert.deepEqual(firstReuse, { action: 'import', path: '/w/imported', title: 'Imported Workbench' })
    const choice = entrySection().querySelector<HTMLElement>('[data-workspace-binding-choice]')
    assert.ok(choice, 'the reuse / new choice appears when the Host already has a Domain Lead')
    assert.match(choice.textContent ?? '', /lead-existing/)
    assert.deepEqual(
      Array.from(choice.querySelectorAll('button')).map(button => button.textContent?.trim()),
      ['Reuse the existing Domain Lead', 'Create a new Domain Lead'],
    )
    await click(buttonByText(choice, 'Reuse the existing Domain Lead'))
    const reuseAnswer = parsedRequests().find(request => request.action === 'import' && request.binding === 'reuse')
    assert.deepEqual(reuseAnswer, {
      action: 'import',
      path: '/w/imported',
      title: 'Imported Workbench',
      binding: 'reuse',
    })
    assert.match(container.textContent ?? '', /Imported Workbench/)

    // A v2 Workspace this controller already knows with a Domain Lead offers
    // the two choices right after detection, before any import.
    await typeInto(pathInput(), '/w/lead')
    await click(buttonByText(entrySection(), 'Detect'))
    const immediate = entrySection().querySelector<HTMLElement>('[data-workspace-binding-choice]')
    assert.ok(immediate, 'a known live Domain Lead offers the choice right after detection')
    assert.match(immediate.textContent ?? '', /lead-old/)
    const importsBeforeAnswer = parsedRequests().filter(request => request.action === 'import').length
    await click(buttonByText(immediate, 'Create a new Domain Lead'))
    const newAnswer = parsedRequests().find(request => request.action === 'import' && request.binding === 'new')
    assert.deepEqual(newAnswer, { action: 'import', path: '/w/lead', binding: 'new' })
    assert.equal(
      parsedRequests().filter(request => request.action === 'import').length,
      importsBeforeAnswer + 1,
      'the known-lead choice does not import first',
    )

    // v1 -> editable <old>-v2 target plus a read-only preview with one row per
    // recognized repository (type / source / branch / slot).
    await typeInto(titleInput(), 'Migrated Workbench')
    await typeInto(pathInput(), '/w/old')
    await click(buttonByText(entrySection(), 'Detect'))
    assert.ok(entrySection().querySelector('[data-workspace-shape="v1"]'), 'the v1 shape is presented')
    assert.match(
      entrySection().querySelector('[data-workspace-shape-line]')?.textContent ?? '',
      /Old workbench: migration required/,
    )
    const targetInput = entrySection().querySelector<HTMLInputElement>(
      'input[aria-label="Migration target path"]',
    )
    assert.ok(targetInput, 'the v1 shape asks for a target path')
    assert.equal(targetInput.value, '/w/old-v2', 'the target defaults to <old>-v2')
    assert.equal(
      entrySection().querySelector('[data-workspace-migrate-apply]'),
      null,
      'no apply control exists before any preview',
    )
    await typeInto(targetInput, '/w/old-next')
    await click(
      entrySection().querySelector<HTMLButtonElement>('[data-workspace-submit="migrate-preview"]') as HTMLButtonElement,
    )
    assert.deepEqual(lastRequestOf('migrate'), {
      action: 'migrate',
      path: '/w/old',
      target: '/w/old-next',
      title: 'Migrated Workbench',
    })
    const migrationRows = Array.from(
      entrySection().querySelectorAll<HTMLElement>('[data-workspace-migration-row]'),
    )
    assert.equal(migrationRows.length, 2, 'the preview shows one row per recognized repository')
    assert.deepEqual(
      migrationRows.map(row => ['type', 'source', 'branch', 'slot'].map(
        column => row.querySelector(`[data-workspace-migration-cell="${column}"]`)?.textContent,
      )),
      [
        ['dev', 'git@example.com:one.git', 'feat/one', 'dev-one'],
        ['contract', '/src/contract', 'main (integration branch; will be checked out)', 'contract-one'],
      ],
      'each preview row shows type, source, branch and slot',
    )
    assert.match(
      entrySection().querySelector('[data-workspace-migration-note]')?.textContent ?? '',
      /Host applies the migration/,
    )
    const applyButton = () => entrySection().querySelector<HTMLButtonElement>('[data-workspace-migrate-apply]')
    assert.ok(applyButton(), 'the apply control appears after a successful preview')
    assert.equal(applyButton()?.disabled, false)
    assert.equal(applyButton()?.textContent?.trim(), 'Apply migration')

    // Editing the target drops the token: the old rows stay visible only as a
    // stale preview, the apply control is disabled, and no request goes out.
    const migrateRequests = () => parsedRequests().filter(request => request.action === 'migrate')
    const beforeEdit = migrateRequests().length
    await typeInto(targetInput, '/w/old-other')
    assert.equal(applyButton()?.disabled, true, 'a changed target disables the apply control')
    assert.match(
      entrySection().querySelector('[data-workspace-migrate-stale]')?.textContent ?? '',
      /preview the migration again/i,
    )
    assert.equal(migrateRequests().length, beforeEdit, 'a stale token sends no request')

    await typeInto(targetInput, '/w/old-next')
    assert.equal(applyButton()?.disabled, true, 'the token stays dropped after restoring the target')
    assert.match(
      entrySection().querySelector('[data-workspace-migrate-stale]')?.textContent ?? '',
      /fresh approvalToken/,
    )

    // Editing the title drops it too, even when the title is restored.
    await typeInto(titleInput(), 'Migrated Workbench v2')
    assert.equal(applyButton()?.disabled, true, 'a changed title disables the apply control')
    await typeInto(titleInput(), 'Migrated Workbench')
    assert.equal(applyButton()?.disabled, true, 'the token stays dropped after restoring the title')
    assert.equal(migrateRequests().length, beforeEdit, 'no stale-token request was sent')

    // A fresh preview restores the control; the apply reuses the same migrate
    // action with confirmed: true and the preview's approvalToken.
    await click(
      entrySection().querySelector<HTMLButtonElement>('[data-workspace-submit="migrate-preview"]') as HTMLButtonElement,
    )
    assert.equal(applyButton()?.disabled, false)
    await click(applyButton() as HTMLButtonElement)
    assert.deepEqual(lastRequestOf('migrate'), {
      action: 'migrate',
      path: '/w/old',
      target: '/w/old-next',
      title: 'Migrated Workbench',
      confirmed: true,
      approvalToken: 'token-1',
    })
    const applied = entrySection().querySelector('[data-workspace-migrate-result]')
    assert.ok(applied, 'the apply result is presented')
    assert.match(applied.textContent ?? '', /\/w\/old-next/)
    assert.match(applied.textContent ?? '', /Migrated Workbench/)
    assert.match(applied.textContent ?? '', /lead-migrated/)
    assert.equal(
      entrySection().querySelector('[data-workspace-migration-row]'),
      null,
      'the applied preview rows are no longer shown as a pending preview',
    )
    assert.ok(
      container.querySelector('[data-workspace-root="/w/old-next"]'),
      'the overview was refreshed with the new Workspace',
    )
    assert.equal(
      parsedRequests().some(request =>
        (request.action === 'create' || request.action === 'import') && request.path === '/w/old'),
      false,
      'the panel never creates or reuses the old directory itself',
    )
    for (const request of parsedRequests()) {
      assert.equal(
        'planningSessionId' in request,
        false,
        'the panel never writes a binding itself; the Host resolves it',
      )
    }

    // other -> refusal reason only, no submit entry.
    await typeInto(pathInput(), '/w/repo')
    await click(buttonByText(entrySection(), 'Detect'))
    const other = entrySection().querySelector<HTMLElement>('[data-workspace-shape="other"]')
    assert.ok(other, 'the other shape is presented')
    assert.match(other.textContent ?? '', /not a Workspace root/)
    assert.equal(other.querySelector('button'), null, 'the other shape offers no submit entry')

    // Enter / take over stay on the session command.
    await click(buttonByLabel(container, 'Enter Unbound'))
    assert.deepEqual(lastRequestOf('enter'), { action: 'enter', path: '/w/unbound' })
    await click(buttonByLabel(container, 'Take over Existing'))
    assert.deepEqual(lastRequestOf('enter'), { action: 'enter', path: '/w/existing', takeover: true })

    // A Host failure keeps the readable reason and offers a retry.
    const alertText = () => container.querySelector('[role="alert"]')?.textContent ?? ''
    const detectThenCreate = async (target: string) => {
      await typeInto(pathInput(), target)
      await click(buttonByText(entrySection(), 'Detect'))
      await click(entrySection().querySelector<HTMLButtonElement>('[data-workspace-submit="create"]') as HTMLButtonElement)
    }
    await detectThenCreate('/w/fail-command')
    assert.match(alertText(), /command failed/)
    await detectThenCreate('/w/fail-transport')
    assert.match(alertText(), /access\/denied: denied/)
    await detectThenCreate('/w/fail-missing')
    assert.match(alertText(), /not registered/)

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

test('a failed migration apply shows the Host reason and keeps the rows as an unapplied preview', async () => {
  const mod = loadClient()
  const harness = createPanelHarness([])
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

    const section = () => container.querySelector<HTMLElement>('[data-workspace-create-import]') as HTMLElement
    const pathInput = () => container.querySelector<HTMLInputElement>('input[aria-label="Workspace path"]') as HTMLInputElement
    const titleInput = () => container.querySelector<HTMLInputElement>('input[aria-label="Workspace title"]') as HTMLInputElement
    const confirmedRequests = () => harness.requests
      .map(request => JSON.parse(request.line.slice(COMMAND_PREFIX.length)))
      .filter(request => request.action === 'migrate' && request.confirmed === true)

    await typeInto(titleInput(), 'Migrated Workbench')
    await typeInto(pathInput(), '/w/old')
    await click(buttonByText(section(), 'Detect'))
    const targetInput = section().querySelector<HTMLInputElement>(
      'input[aria-label="Migration target path"]',
    ) as HTMLInputElement
    await typeInto(targetInput, '/w/old-fail')
    await click(section().querySelector<HTMLButtonElement>('[data-workspace-submit="migrate-preview"]') as HTMLButtonElement)
    const apply = () => section().querySelector<HTMLButtonElement>('[data-workspace-migrate-apply]') as HTMLButtonElement
    assert.equal(apply().disabled, false)

    await click(apply())
    assert.equal(confirmedRequests().length, 1)
    assert.deepEqual(confirmedRequests()[0], {
      action: 'migrate',
      path: '/w/old',
      target: '/w/old-fail',
      title: 'Migrated Workbench',
      confirmed: true,
      approvalToken: 'token-1',
    })
    const failure = section().querySelector('[data-workspace-migrate-error]')
    assert.ok(failure, 'the readable Host reason is shown')
    assert.match(failure.textContent ?? '', /could not be fetched/)
    assert.match(failure.textContent ?? '', /old Workbench directory was not modified/)
    assert.equal(section().querySelector('[data-workspace-migrate-result]'), null,
      'a failed apply presents no applied result')
    assert.equal(
      section().querySelectorAll('[data-workspace-migration-row]').length,
      2,
      'the rows stay visible as the preview they still are',
    )
    assert.equal(apply().disabled, true, 'a retry needs a fresh preview after the failure')
    assert.match(
      section().querySelector('[data-workspace-migrate-stale]')?.textContent ?? '',
      /fresh approvalToken/,
    )
    await click(apply())
    assert.equal(confirmedRequests().length, 1, 'no second request is sent with the dropped token')
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    restore()
  }
})

test('the apply control shows loading and blocks duplicate clicks while the Host migrates', async () => {
  const mod = loadClient()
  const harness = createPanelHarness([], { holdMigrateApply: true })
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

    const section = () => container.querySelector<HTMLElement>('[data-workspace-create-import]') as HTMLElement
    const pathInput = () => container.querySelector<HTMLInputElement>('input[aria-label="Workspace path"]') as HTMLInputElement
    const confirmedRequests = () => harness.requests
      .map(request => JSON.parse(request.line.slice(COMMAND_PREFIX.length)))
      .filter(request => request.action === 'migrate' && request.confirmed === true)

    await typeInto(pathInput(), '/w/old')
    await click(buttonByText(section(), 'Detect'))
    const targetInput = section().querySelector<HTMLInputElement>(
      'input[aria-label="Migration target path"]',
    ) as HTMLInputElement
    await typeInto(targetInput, '/w/old-slow')
    await click(section().querySelector<HTMLButtonElement>('[data-workspace-submit="migrate-preview"]') as HTMLButtonElement)
    const apply = () => section().querySelector<HTMLButtonElement>('[data-workspace-migrate-apply]') as HTMLButtonElement

    await click(apply())
    assert.equal(confirmedRequests().length, 1)
    assert.equal(apply().disabled, true, 'the apply control is disabled while the Host works')
    assert.match(apply().textContent ?? '', /Applying/)
    assert.match(
      section().querySelector('[data-workspace-migrate-progress]')?.textContent ?? '',
      /cloning the repositories/,
    )

    // A duplicate click while the first request is in flight sends nothing.
    await click(apply())
    assert.equal(confirmedRequests().length, 1, 'the second click is blocked')

    harness.releaseMigrateApply()
    await settle()
    assert.equal(section().querySelector('[data-workspace-migrate-result]') !== null, true)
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


test('the controller stop entry requires and sends an explicit Workspace', async () => {
  const mod = loadClient()
  const harness = createPanelHarness([{
    root: '/w/existing',
    title: 'Existing',
    initEligible: false,
    origin: 'imported',
    planningSessionId: 'session-1',
    registered: true,
  }, {
    root: '/w/second',
    title: 'Second',
    initEligible: false,
    origin: 'imported',
    planningSessionId: 'session-2',
    registered: true,
  }], { role: 'controller' })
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

    const select = container.querySelector<HTMLSelectElement>('[data-run-stop-workspace]')
    assert.ok(select, 'the controller stop card names a Workspace explicitly')
    const button = buttonByLabel(container, 'Stop the active run')
    assert.equal(select.value, '', 'several Workspaces do not guess which run to stop')
    assert.equal(button.disabled, true, 'the controller cannot stop before choosing a Workspace')

    await act(async () => {
      select.value = '/w/second'
      select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    })
    await settle()
    assert.equal(button.disabled, false, 'choosing a Workspace arms the stop button')
    await click(button)

    const runRequests = () => harness.requests
      .filter(request => request.line.startsWith(RUN_COMMAND_PREFIX))
      .map(request => JSON.parse(request.line.slice(RUN_COMMAND_PREFIX.length)))
    assert.deepEqual(runRequests().at(-1), {
      action: 'stop',
      mode: 'soft',
      workspace: '/w/second',
    })
    assert.match(container.querySelector('[data-run-stop-notice]')?.textContent ?? '', /Soft stop requested/)

    const feature = container.querySelector<HTMLInputElement>('[data-run-stop-feature]')
    assert.ok(feature, 'the controller can name the feature when the Workspace has several active runs')
    await typeInto(feature, 'controller-feishu-channel')
    await settle()
    assert.equal(feature.value, 'controller-feishu-channel')
    const secondButton = buttonByLabel(container, 'Stop the active run')
    assert.equal(secondButton.disabled, false, 'the optional feature does not disable the stop button')
    await click(secondButton)
    assert.equal(runRequests().length, 2, 'the second press sends a second stop request')
    assert.deepEqual(runRequests().at(-1), {
      action: 'stop',
      mode: 'soft',
      workspace: '/w/second',
      feature: 'controller-feishu-channel',
    })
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

interface BoardTask {
  id: string
  number: string
  title: string
  execution: string
  stage: string
  waitingOn?: { kind: string; ref: string }
}

interface BoardFeature {
  name: string
  hasSpec: boolean
  stage: string
  flags: string[]
  counts: { total: number; done: number; blocked: number; ready: number }
  tasks?: BoardTask[]
}

interface BoardVerifyVisibility {
  status: 'configured' | 'unconfigured' | 'invalid'
  source?: 'workspace' | 'profile'
  path: string
  unconfigured: boolean
  reminder?: string
  nextStep?: string
  error?: string
  message?: string
}

interface BoardWorkspaceOption {
  root: string
  title: string
  features: string[]
  archived: unknown[]
  featureStates: BoardFeature[]
  verify?: BoardVerifyVisibility
}

function boardWorkspace(
  root: string,
  title: string,
  featureStates: BoardFeature[],
): BoardWorkspaceOption {
  return { root, title, features: featureStates.map(state => state.name), archived: [], featureStates }
}

function boardFeature(name: string, tasks: BoardTask[]): BoardFeature {
  return {
    name,
    hasSpec: true,
    stage: 'waiting',
    flags: [],
    counts: { total: tasks.length, done: 0, blocked: 0, ready: 0 },
    tasks,
  }
}

function boardTranslator(dictionary: Record<string, string>): Translator {
  return (key, params) => {
    const template = dictionary[key] ?? key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/g, (match, name: string) => (
      name in params ? String(params[name]) : match
    ))
  }
}

/**
 * Render the Workbench panel over a fake read-only authority response, so the
 * ticket-stage board (which reads `featureStates[].tasks`) has real rows and
 * still receives the locale-bound `t` prop, exactly like the Client runtime.
 */
async function withTicketBoard(
  role: 'controller' | 'domain-lead' | 'orchestrator' | 'worker' | 'other',
  workspaces: BoardWorkspaceOption[],
  run: (context: {
    container: HTMLElement
    messages: ClientModule['messages']
    rerender: (t: Translator) => Promise<void>
    requests: Record<string, unknown>[]
    /** Every read-route URL the panel requested, in call order. */
    reads: URL[]
  }) => Promise<void>,
  options: TicketBoardCommandOptions = {},
): Promise<void> {
  const requests: Record<string, unknown>[] = []
  const reads: URL[] = []
  const fetch: PanelFetch = async (input: string) => {
    const url = new URL(input)
    reads.push(url)
    const action = url.searchParams.get('action') ?? ''
    const json = (value: unknown, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(value),
    })
    const read = await options.onRead?.(url)
    if (read !== undefined) return json(read.value, read.status ?? 200)
    if (action !== 'authority') return json({}, 404)
    if (role === 'controller') {
      return json({
        role: 'controller',
        status: { openDecisions: [], message: 'authority' },
        options: { workspaces, message: 'options' },
      })
    }
    return json({
      role: 'domain-lead',
      workspace: workspaces[0],
      summary: { inScope: false, features: [] },
    })
  }
  const mod = loadClient({ fetch })
  const registrations: Registration[] = []
  const ctx = {
    slots: {
      inject(_name: string, register: () => () => void) { return register() },
      register(spec: Registration['spec'], component: unknown) {
        registrations.push({ spec, component: component as Registration['component'] })
        return () => {}
      },
    },
    sidebarRightTabs: { register() { return () => {} } },
    remote: {
      commands: {
        async execute(_agentId: string, line: string) {
          const request = JSON.parse(line.slice('/superagent-workspace '.length)) as Record<string, unknown>
          requests.push(request)
          const outcome = options.onCommand === undefined ? undefined : await options.onCommand(request)
          if (outcome !== undefined) {
            if ('error' in outcome) {
              return {
                ok: true,
                value: { commandId: 'cmd', result: { kind: 'error', text: outcome.error } },
              }
            }
            return {
              ok: true,
              value: { commandId: 'cmd', result: { kind: 'success', text: JSON.stringify(outcome.value) } },
            }
          }
          const root = workspaces[0]?.root ?? '/w/board'
          const value = request.action === 'need-you'
            ? { workspace: root, tasks: [] }
            : { workspaces: [{ root, title: workspaces[0]?.title ?? 'Board' }], init: { found: false }, role }
          return {
            ok: true,
            value: { commandId: 'cmd', result: { kind: 'success', text: JSON.stringify(value) } },
          }
        },
      },
    },
    get: () => undefined,
    effect(callback: () => () => void) { return callback() },
  }
  mod.apply(ctx)
  const Body = registrations.find(registration => registration.spec.name === 'sidebar.right.pane.tab')?.component
  assert.ok(Body, 'the panel body is registered')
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
    await rerender(boardTranslator(mod.messages.zh))
    await run({ container, messages: mod.messages, rerender, requests, reads })
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    restore()
  }
}

test('the ticket progress board groups draft tickets separately after the finalised tickets, with count and the three next steps', async () => {
  const feature = boardFeature('demo', [
    { id: 'demo/09', number: '09', title: 'Working nine', execution: 'running', stage: 'working' },
    { id: 'demo/07', number: '07', title: 'Working seven', execution: 'running', stage: 'working' },
    {
      id: 'demo/06',
      number: '06',
      title: 'Waiting six',
      execution: 'pending',
      stage: 'waiting',
      waitingOn: { kind: 'ticket', ref: 'demo/09' },
    },
    { id: 'demo/05', number: '05', title: 'Dropped five', execution: 'dropped', stage: 'ended' },
    { id: 'demo/03', number: '03', title: 'Draft three', execution: 'draft', stage: 'idle' },
    { id: 'demo/02', number: '02', title: 'Draft two', execution: 'draft', stage: 'idle' },
    { id: 'demo/01', number: '01', title: 'Blocked one', execution: 'blocked', stage: 'person' },
  ])
  await withTicketBoard('domain-lead', [boardWorkspace('/w/board', 'Board', [feature])], async ({ container, messages, rerender }) => {
    const board = container.querySelector<HTMLElement>('[data-ticket-stages]')
    assert.ok(board, 'the ticket board renders')
    const group = (key: string) => board.querySelector<HTMLElement>(`[data-ticket-stage-group="${key}"]`)
    const idsIn = (key: string) => Array.from(
      group(key)?.querySelectorAll('[data-ticket-stage-row]') ?? [],
    ).map(row => row.getAttribute('data-ticket-stage-row'))

    assert.deepEqual(
      Array.from(board.querySelectorAll<HTMLElement>('[data-ticket-stage-group]'))
        .map(node => node.getAttribute('data-ticket-stage-group')),
      ['working', 'waiting', 'dropped', 'draft'],
      'the draft group sits after the finalised groups',
    )
    assert.deepEqual(idsIn('working'), ['demo/09', 'demo/07'], 'the finalised ordering is unchanged: newest first')
    assert.deepEqual(idsIn('waiting'), ['demo/06'])
    assert.deepEqual(idsIn('dropped'), ['demo/05'])
    assert.deepEqual(idsIn('draft'), ['demo/03', 'demo/02'], 'only draft tickets are in the draft group')
    assert.equal(group('working')?.querySelector('[data-ticket-stage-row="demo/03"]'), null)
    assert.equal(group('draft')?.querySelector('[data-ticket-stage-row="demo/01"]'), null, 'a blocked person ticket stays out of the board')
    assert.equal(
      group('draft')?.querySelector('[data-ticket-stage-row="demo/03"]')?.getAttribute('data-ticket-stage'),
      'idle',
      'the Host stage of a draft is copied verbatim',
    )

    assert.equal(group('draft')?.querySelector('[data-ticket-stage-group-title]')?.textContent?.trim(), messages.zh['ticketStages.group.draft'])
    assert.equal(group('draft')?.querySelector('[data-ticket-stage-group-count]')?.textContent?.trim(), '2')
    const nextStep = group('draft')?.querySelector('[data-ticket-draft-next-step]')?.textContent?.trim() ?? ''
    assert.equal(nextStep, messages.zh['ticketStages.draft.nextStep'])
    assert.match(group('draft')?.querySelector('[data-ticket-stage-group-title]')?.textContent ?? '', /草稿 · 等你决定/u)
    assert.match(nextStep, /定稿/u)
    assert.match(nextStep, /调整/u)
    assert.match(nextStep, /不做/u)

    await rerender(boardTranslator(messages.en))
    assert.equal(
      container.querySelector('[data-ticket-stage-group="draft"] [data-ticket-stage-group-title]')?.textContent?.trim(),
      messages.en['ticketStages.group.draft'],
    )
    assert.match(container.querySelector('[data-ticket-draft-next-step]')?.textContent ?? '', /Finalise/u)
    assert.match(container.querySelector('[data-ticket-draft-next-step]')?.textContent ?? '', /Adjust/u)
    assert.match(container.querySelector('[data-ticket-draft-next-step]')?.textContent ?? '', /cancel/u)
    assert.equal(container.querySelector('[data-ticket-stage-group="draft"] [data-ticket-stage-group-count]')?.textContent?.trim(), '2')
  })
})

test('the ticket board renders no empty draft group, and a draft-only feature still shows its draft group', async () => {
  const withoutDrafts = boardFeature('no-drafts', [
    { id: 'no-drafts/02', number: '02', title: 'Working two', execution: 'running', stage: 'working' },
    { id: 'no-drafts/01', number: '01', title: 'Working one', execution: 'running', stage: 'working' },
    { id: 'no-drafts/03', number: '03', title: 'Done three', execution: 'done', stage: 'ended' },
  ])
  await withTicketBoard('controller', [boardWorkspace('/w/board', 'Board', [withoutDrafts])], async ({ container, messages }) => {
    assert.ok(container.querySelector('[data-ticket-stages]'), 'the board still renders its finalised groups')
    assert.equal(container.querySelector('[data-ticket-stage-group="draft"]'), null, 'no drafts means no draft group')
    assert.equal((container.textContent ?? '').includes(messages.zh['ticketStages.group.draft']), false)
    assert.deepEqual(
      Array.from(container.querySelectorAll('[data-ticket-stage-group="working"] [data-ticket-stage-row]'))
        .map(row => row.getAttribute('data-ticket-stage-row')),
      ['no-drafts/02', 'no-drafts/01'],
    )
  })

  const draftOnly = boardFeature('drafts', [
    { id: 'drafts/01', number: '01', title: 'Draft one', execution: 'draft', stage: 'idle' },
  ])
  await withTicketBoard('domain-lead', [boardWorkspace('/w/board', 'Board', [draftOnly])], async ({ container, messages }) => {
    const board = container.querySelector<HTMLElement>('[data-ticket-stages]')
    assert.ok(board, 'a feature with only draft tickets still renders the board')
    assert.deepEqual(
      Array.from(board.querySelectorAll<HTMLElement>('[data-ticket-stage-group]'))
        .map(node => node.getAttribute('data-ticket-stage-group')),
      ['draft'],
    )
    assert.equal(board.querySelector('[data-ticket-stage-group-count]')?.textContent?.trim(), '1')
    assert.equal(board.querySelector('[data-ticket-stage-group-title]')?.textContent?.trim(), messages.zh['ticketStages.group.draft'])
    assert.equal(board.querySelectorAll('[data-ticket-stage-group="draft"] [data-ticket-stage-row]').length, 1)
    assert.equal(board.querySelector('[data-ticket-draft-next-step]')?.textContent?.trim(), messages.zh['ticketStages.draft.nextStep'])
  })

  const noBoard = boardFeature('blocked-only', [
    { id: 'blocked-only/01', number: '01', title: 'Blocked one', execution: 'blocked', stage: 'person' },
  ])
  await withTicketBoard('domain-lead', [boardWorkspace('/w/board', 'Board', [noBoard])], async ({ container }) => {
    assert.equal(container.querySelector('[data-ticket-stages]'), null, 'no working, waiting, dropped or draft ticket means no board')
  })
})

test('draft row actions send real commands: 定稿 sends finalise-ticket and the ticket leaves the draft group; 调整 shows the file path', async () => {
  const feature = boardFeature('demo', [
    { id: 'demo/06', number: '06', title: 'Draft six', execution: 'draft', stage: 'idle' },
  ])
  await withTicketBoard(
    'domain-lead',
    [boardWorkspace('/w/board', 'Board', [feature])],
    async ({ container, messages, rerender, requests }) => {
      const row = container.querySelector<HTMLElement>('[data-ticket-stage-row="demo/06"]')
      assert.ok(row, 'the draft row renders')
      const actions = row.querySelector<HTMLElement>('[data-ticket-draft-actions="demo/06"]')
      assert.ok(actions, 'the draft row carries its three operations')
      assert.equal(actions.querySelectorAll('button').length, 3)
      const labelOf = (selector: string): string => (
        actions.querySelector<HTMLButtonElement>(selector)?.textContent?.trim() ?? ''
      )
      assert.equal(labelOf('[data-ticket-draft-finalise="demo/06"]'), '定稿')
      assert.equal(labelOf('[data-ticket-draft-adjust="demo/06"]'), '调整')
      assert.equal(labelOf('[data-ticket-draft-cancel="demo/06"]'), '取消')

      assert.equal(actions.querySelector('[data-ticket-draft-path]'), null, '调整 starts collapsed')
      await click(actions.querySelector('[data-ticket-draft-adjust="demo/06"]') as HTMLButtonElement)
      const path = actions.querySelector<HTMLElement>('[data-ticket-draft-path="demo/06"]')
      assert.ok(path, '调整 shows the ticket file path')
      assert.equal(path.textContent?.trim(), '.scratch/demo/issues/06-*.md')
      assert.equal(
        actions.querySelector('[data-ticket-draft-adjust-hint="demo/06"]')?.textContent,
        messages.zh['ticketDraft.adjustHint'],
      )
      await click(actions.querySelector('[data-ticket-draft-adjust="demo/06"]') as HTMLButtonElement)
      assert.equal(actions.querySelector('[data-ticket-draft-path]'), null, '调整 toggles the path closed')

      // English labels come from the same dictionary keys.
      await rerender(boardTranslator(messages.en))
      const afterSwitch = container.querySelector<HTMLElement>('[data-ticket-stage-row="demo/06"]')
      assert.ok(afterSwitch)
      assert.equal(
        afterSwitch.querySelector('[data-ticket-draft-finalise="demo/06"]')?.textContent?.trim(),
        'Finalise',
      )
      assert.equal(afterSwitch.querySelector('[data-ticket-draft-adjust="demo/06"]')?.textContent?.trim(), 'Adjust')
      assert.equal(afterSwitch.querySelector('[data-ticket-draft-cancel="demo/06"]')?.textContent?.trim(), 'Cancel')

      await click(afterSwitch.querySelector('[data-ticket-draft-finalise="demo/06"]') as HTMLButtonElement)
      await settle()
      const finaliseRequests = requests.filter(request => request.action === 'finalise-ticket')
      assert.equal(finaliseRequests.length, 1, '定稿 sent exactly one Workspace command')
      assert.deepEqual(finaliseRequests[0], {
        action: 'finalise-ticket',
        feature: 'demo',
        task: 'demo/06',
        workspace: '/w/board',
      })
      assert.equal(
        container.querySelector('[data-ticket-stage-row="demo/06"]'),
        null,
        'the finalised ticket leaves the draft group after the authority re-read',
      )
      assert.equal(
        container.querySelector('[data-ticket-stage-group="draft"]'),
        null,
        'no draft ticket is left, so no empty draft group is rendered',
      )
    },
    {
      onCommand: request => {
        if (request.action === 'finalise-ticket') {
          const task = feature.tasks?.[0]
          assert.ok(task)
          task.execution = 'pending'
          task.stage = 'idle'
        }
      },
    },
  )
})

test('draft row 取消 requires an inline reason, sends cancel-ticket with it, and the dropped ticket enters the 已取消 group', async () => {
  const feature = boardFeature('demo', [
    { id: 'demo/06', number: '06', title: 'Draft six', execution: 'draft', stage: 'idle' },
  ])
  await withTicketBoard(
    'controller',
    [boardWorkspace('/w/board', 'Board', [feature])],
    async ({ container, messages, requests }) => {
      const cancelRequests = () => requests.filter(request => request.action === 'cancel-ticket')
      await click(container.querySelector('[data-ticket-draft-cancel="demo/06"]') as HTMLButtonElement)
      const form = container.querySelector<HTMLElement>('[data-ticket-draft-cancel-form="demo/06"]')
      assert.ok(form, '取消 opens the inline reason form')
      const textarea = form.querySelector<HTMLTextAreaElement>('[data-ticket-draft-cancel-reason="demo/06"]')
      assert.ok(textarea, 'the form carries the reason textarea')

      await click(form.querySelector('[data-ticket-draft-cancel-submit="demo/06"]') as HTMLButtonElement)
      assert.equal(cancelRequests().length, 0, 'a blank reason never sends a command')
      assert.equal(
        container.querySelector('[data-ticket-draft-error="demo/06"]')?.textContent,
        messages.zh['ticketDraft.cancelReasonRequired'],
        'the inline refusal names the missing reason',
      )

      await typeIntoTextarea(textarea, '   ')
      await click(container.querySelector('[data-ticket-draft-cancel-submit="demo/06"]') as HTMLButtonElement)
      assert.equal(cancelRequests().length, 0, 'a whitespace-only reason never sends a command')
      assert.ok(container.querySelector('[data-ticket-draft-error="demo/06"]'))

      await typeIntoTextarea(textarea, 'Not needed any more')
      await click(container.querySelector('[data-ticket-draft-cancel-submit="demo/06"]') as HTMLButtonElement)
      await settle()
      assert.equal(cancelRequests().length, 1, 'the filled reason sends exactly one command')
      assert.deepEqual(cancelRequests()[0], {
        action: 'cancel-ticket',
        feature: 'demo',
        task: 'demo/06',
        reason: 'Not needed any more',
        workspace: '/w/board',
      })
      const droppedGroup = container.querySelector<HTMLElement>('[data-ticket-stage-group="dropped"]')
      assert.ok(droppedGroup, 'the 已取消 group renders')
      assert.ok(
        droppedGroup.querySelector('[data-ticket-stage-row="demo/06"]'),
        'the dropped ticket entered the 已取消 group',
      )
      assert.equal(
        container.querySelector('[data-ticket-stage-group="draft"] [data-ticket-stage-row="demo/06"]'),
        null,
        'the cancelled ticket left the draft group',
      )
    },
    {
      onCommand: request => {
        if (request.action === 'cancel-ticket') {
          const task = feature.tasks?.[0]
          assert.ok(task)
          task.execution = 'dropped'
          task.stage = 'ended'
        }
      },
    },
  )
})

test('a Host failure on a draft ticket operation is shown inline in the ticket board and the row stays', async () => {
  const feature = boardFeature('demo', [
    { id: 'demo/06', number: '06', title: 'Draft six', execution: 'draft', stage: 'idle' },
  ])
  await withTicketBoard(
    'domain-lead',
    [boardWorkspace('/w/board', 'Board', [feature])],
    async ({ container, requests }) => {
      await click(container.querySelector('[data-ticket-draft-finalise="demo/06"]') as HTMLButtonElement)
      assert.equal(requests.filter(request => request.action === 'finalise-ticket').length, 1)
      const error = container.querySelector('[data-ticket-draft-error="demo/06"]')
      assert.ok(error, 'the Host error is shown inline, not swallowed')
      assert.equal(error.getAttribute('role'), 'alert')
      assert.equal(error.textContent, 'Task demo/06 is not draft and cannot be finalised.')
      assert.ok(container.querySelector('[data-ticket-stage-group="draft"] [data-ticket-stage-row="demo/06"]'))
      assert.equal(
        (container.querySelector('[data-ticket-draft-finalise="demo/06"]') as HTMLButtonElement | null)?.disabled,
        false,
        'the control is enabled again after the Host error',
      )

      await click(container.querySelector('[data-ticket-draft-cancel="demo/06"]') as HTMLButtonElement)
      const textarea = container.querySelector<HTMLTextAreaElement>('[data-ticket-draft-cancel-reason="demo/06"]')
      assert.ok(textarea)
      await typeIntoTextarea(textarea, 'Drop it')
      await click(container.querySelector('[data-ticket-draft-cancel-submit="demo/06"]') as HTMLButtonElement)
      assert.equal(requests.filter(request => request.action === 'cancel-ticket').length, 1)
      assert.equal(
        container.querySelector('[data-ticket-draft-error="demo/06"]')?.textContent,
        'Task demo/06 could not be cancelled right now.',
        'the 取消 Host error is shown in the same inline slot',
      )
    },
    {
      onCommand: request => {
        if (request.action === 'finalise-ticket') {
          return { error: 'Task demo/06 is not draft and cannot be finalised.' }
        }
        if (request.action === 'cancel-ticket') {
          return { error: 'Task demo/06 could not be cancelled right now.' }
        }
        return undefined
      },
    },
  )
})

test('an unconfigured Workspace renders the verification notice with zh and en copy plus the Domain Lead reminder', async () => {
  const workspace: BoardWorkspaceOption = {
    ...boardWorkspace('/w/unconfigured', 'No Verify', [boardFeature('demo', [])]),
    verify: {
      status: 'unconfigured',
      path: '/w/unconfigured/.scratch/verify-config.json',
      unconfigured: true,
      reminder: 'Domain Lead: probe candidates and have the human confirm one.',
      nextStep: 'probe-and-confirm',
    },
  }
  await withTicketBoard('domain-lead', [workspace], async ({ container, messages, rerender }) => {
    assert.equal(messages.zh['verify.unconfigured.title'], '本 Workspace 未配置验证')
    assert.match(messages.en['verify.unconfigured.title'], /not configured/i)
    assert.match(messages.zh['verify.unconfigured.reminder'], /领域主责/)
    assert.match(messages.zh['verify.unconfigured.reminder'], /确认/)
    assert.match(messages.en['verify.unconfigured.reminder'], /Domain Lead/)
    assert.match(messages.en['verify.unconfigured.reminder'], /confirm/i)

    const notice = container.querySelector<HTMLElement>('[data-verify-unconfigured="/w/unconfigured"]')
    assert.ok(notice, 'the unconfigured Workspace renders its notice')
    assert.equal(
      notice.querySelector('[data-verify-unconfigured-title]')?.textContent?.trim(),
      '本 Workspace 未配置验证',
    )
    const reminder = notice.querySelector('[data-verify-unconfigured-reminder]')?.textContent ?? ''
    assert.match(reminder, /领域主责/)
    assert.match(reminder, /人确认|经人确认/)
    assert.match(reminder, /不会.*阻断/)
    assert.match(reminder, /verify-config\.json/)

    await rerender(boardTranslator(messages.en))
    assert.equal(
      container.querySelector('[data-verify-unconfigured-title]')?.textContent?.trim(),
      messages.en['verify.unconfigured.title'],
    )
    assert.match(
      container.querySelector('[data-verify-unconfigured-reminder]')?.textContent ?? '',
      /Domain Lead/,
    )
  })
})

test('a configured Workspace — by file or by profile fallback — renders no unconfigured verification notice', async () => {
  const configuredByFile: BoardWorkspaceOption = {
    ...boardWorkspace('/w/file', 'File Config', [boardFeature('file', [])]),
    verify: {
      status: 'configured',
      source: 'workspace',
      path: '/w/file/.scratch/verify-config.json',
      unconfigured: false,
    },
  }
  const configuredByProfile: BoardWorkspaceOption = {
    ...boardWorkspace('/w/profile', 'Profile Fallback', [boardFeature('profile', [])]),
    verify: {
      status: 'configured',
      source: 'profile',
      path: '/w/profile/.scratch/verify-config.json',
      unconfigured: false,
    },
  }
  // An older Host response omits the additive `verify` field entirely.
  const olderHost: BoardWorkspaceOption = boardWorkspace('/w/old', 'Older Host', [boardFeature('old', [])])
  await withTicketBoard('controller', [configuredByFile, configuredByProfile, olderHost], async ({ container, messages }) => {
    assert.equal(container.querySelector('[data-verify-unconfigured-section]'), null)
    assert.equal(container.querySelector('[data-verify-unconfigured]'), null)
    assert.equal(
      (container.textContent ?? '').includes(messages.zh['verify.unconfigured.title']),
      false,
      'the "本 Workspace 未配置验证" line does not appear when any config exists',
    )
  })
})

test('the controller shows the verification notice only for the unconfigured Workspace among several', async () => {
  const configured: BoardWorkspaceOption = {
    ...boardWorkspace('/w/configured', 'Configured', [boardFeature('configured', [])]),
    verify: {
      status: 'configured',
      source: 'workspace',
      path: '/w/configured/.scratch/verify-config.json',
      unconfigured: false,
    },
  }
  const unconfigured: BoardWorkspaceOption = {
    ...boardWorkspace('/w/unconfigured', 'Unconfigured', [boardFeature('unconfigured', [])]),
    verify: {
      status: 'unconfigured',
      path: '/w/unconfigured/.scratch/verify-config.json',
      unconfigured: true,
      reminder: 'Domain Lead: probe candidates and have the human confirm one.',
      nextStep: 'probe-and-confirm',
    },
  }
  await withTicketBoard('controller', [configured, unconfigured], async ({ container }) => {
    const notices = Array.from(container.querySelectorAll<HTMLElement>('[data-verify-unconfigured]'))
    assert.deepEqual(notices.map(node => node.getAttribute('data-verify-unconfigured')), ['/w/unconfigured'])
    assert.equal(container.querySelectorAll('[data-verify-unconfigured-title]').length, 1)
  })
})

interface NotifyFixtureSubscription {
  chatId: string
  threadId?: string
  workspace: string
  feature: string
}

interface NotifyFixtureWorkspace {
  bound: boolean
  targetChatId?: string
  targetThreadId?: string
  unboundReason?: { code?: string; kind?: string; message: string; candidates?: string[] }
  subscriptions: NotifyFixtureSubscription[]
  /** The features under `.scratch/`; defaults to the subscribed features. */
  features?: string[]
  /** Per-feature switches explicitly off; every other feature defaults on. */
  offFeatures?: string[]
  /** The workspace-level master switch; defaults off. */
  workspaceSwitch?: boolean
}

/** Every feature the fixture lists, subscribed or not. */
function notifyFixtureFeatures(fixture: NotifyFixtureWorkspace): string[] {
  return fixture.features ?? [...new Set(fixture.subscriptions.map(subscription => subscription.feature))]
}

/** The notify-status success shape for one fixture Workspace. */
function notifyFixtureStatus(
  workspace: string,
  fixture: NotifyFixtureWorkspace,
): Record<string, unknown> {
  const workspaceSwitch = fixture.workspaceSwitch === true
  const off = new Set(fixture.offFeatures ?? [])
  return {
    action: 'status',
    workspace,
    workspaceSwitch,
    featureSwitches: notifyFixtureFeatures(fixture).map((feature) => {
      const enabled = !off.has(feature)
      return { feature, enabled, effective: workspaceSwitch && enabled }
    }),
    subscriptions: fixture.subscriptions.map(subscription => ({
      ...subscription,
      by: 'human',
      at: '2026-12-24T00:00:00.000Z',
    })),
    lastSent: [],
    bound: fixture.bound,
    ...(fixture.bound
      ? {
        target: {
          sessionId: 'controller-session',
          conversation: {
            chatId: fixture.targetChatId ?? 'oc_controller',
            ...(fixture.targetThreadId === undefined ? {} : { threadId: fixture.targetThreadId }),
          },
        },
      }
      : {
        unboundReason: {
          code: fixture.unboundReason?.code ?? 'notify-conversation-unbound',
          kind: fixture.unboundReason?.kind ?? 'conversation-unbound',
          message: fixture.unboundReason?.message ?? 'The controller has no notification target.',
          sessionId: 'controller-session',
          ...(fixture.unboundReason?.candidates === undefined
            ? {}
            : { candidates: fixture.unboundReason.candidates }),
        },
      }),
    message: 'notification state',
  }
}

/**
 * A tiny in-memory Host for the workspace-switch model's notify actions:
 * status answers the fixture, on / off flip one feature switch (and its
 * subscription record), notify-workspace flips the master switch, and an
 * unbound Workspace refuses the write with the same readable reason its
 * status carries.
 */
function notifyCommandHandler(fixtures: Record<string, NotifyFixtureWorkspace>) {
  return (request: Record<string, unknown>):
    | { value: unknown }
    | { error: string }
    | undefined => {
    const workspace = typeof request.workspace === 'string' ? request.workspace : ''
    const fixture = fixtures[workspace]
    if (fixture === undefined) return undefined
    if (request.action === 'notify-status') {
      return { value: notifyFixtureStatus(workspace, fixture) }
    }
    if (request.action === 'notify-workspace') {
      const enabled = request.enabled === true
      if (enabled && !fixture.bound) return { error: fixture.unboundReason?.message ?? 'No notification target.' }
      fixture.workspaceSwitch = enabled
      return {
        value: {
          action: 'workspace-switch',
          workspace,
          workspaceSwitch: enabled,
          changed: true,
          message: 'workspace switch',
        },
      }
    }
    if (request.action === 'notify-on') {
      if (!fixture.bound) return { error: fixture.unboundReason?.message ?? 'No notification target.' }
      const feature = String(request.feature)
      const features = notifyFixtureFeatures(fixture)
      fixture.features = features.includes(feature) ? features : [...features, feature]
      fixture.offFeatures = (fixture.offFeatures ?? []).filter(name => name !== feature)
      fixture.subscriptions = fixture.subscriptions.filter(subscription => subscription.feature !== feature)
      fixture.subscriptions.push({
        chatId: fixture.targetChatId ?? 'oc_controller',
        ...(fixture.targetThreadId === undefined ? {} : { threadId: fixture.targetThreadId }),
        workspace,
        feature,
      })
      return { value: { action: 'on', created: true, changed: true, enabled: true, workspace, feature, message: 'on' } }
    }
    if (request.action === 'notify-off') {
      const feature = String(request.feature)
      fixture.subscriptions = fixture.subscriptions.filter(subscription => subscription.feature !== feature)
      fixture.offFeatures = [...new Set([...(fixture.offFeatures ?? []), feature])]
      return { value: { action: 'off', changed: true, enabled: false, workspace, feature, removed: [], message: 'off' } }
    }
    return undefined
  }
}

test('the controller workbench collapses every Workspace by default, expands its feature switches and re-reads after every toggle', async () => {
  const workspaces = [
    boardWorkspace('/w/alpha', 'Alpha', [boardFeature('alpha-one', []), boardFeature('alpha-two', [])]),
    boardWorkspace('/w/beta', 'Beta', [boardFeature('beta-one', [])]),
  ]
  const fixtures: Record<string, NotifyFixtureWorkspace> = {
    '/w/alpha': {
      bound: true,
      targetChatId: 'oc_controller',
      targetThreadId: 'topic-1',
      features: ['alpha-one', 'alpha-two'],
      workspaceSwitch: true,
      offFeatures: ['alpha-two'],
      subscriptions: [
        { chatId: 'oc_controller', threadId: 'topic-1', workspace: '/w/alpha', feature: 'alpha-one' },
      ],
    },
    '/w/beta': {
      bound: true,
      targetChatId: 'oc_controller',
      features: ['beta-one'],
      workspaceSwitch: false,
      subscriptions: [],
    },
  }
  await withTicketBoard('controller', workspaces, async ({ container, messages, requests }) => {
    await settle()
    const workspace = (root: string) => {
      const found = container.querySelector<HTMLElement>(`[data-notify-workspace="${root}"]`)
      assert.ok(found, `the ${root} notification Workspace renders`)
      return found
    }
    const master = (root: string) => workspace(root)
      .querySelector<HTMLButtonElement>('[data-notify-workspace-toggle]') as HTMLButtonElement
    const expand = (root: string) => workspace(root)
      .querySelector<HTMLButtonElement>('[data-notify-expand]') as HTMLButtonElement
    const count = (root: string) => workspace(root)
      .querySelector('[data-notify-workspace-count]')?.textContent?.trim()
    const row = (feature: string) => {
      const found = container.querySelector<HTMLElement>(`[data-notify-row="${feature}"]`)
      assert.ok(found, `the ${feature} notification row renders`)
      return found
    }
    const toggle = (feature: string) => row(feature)
      .querySelector<HTMLButtonElement>('[data-notify-toggle]') as HTMLButtonElement
    const expectCount = (root: string, enabled: number, total: number) => {
      assert.equal(
        count(root),
        messages.zh['notify.count'].replace('{enabled}', String(enabled)).replace('{total}', String(total)),
      )
    }

    assert.equal(container.querySelectorAll('[data-notify-workspace]').length, 2)
    assert.equal(container.querySelector('[data-notify-row]'), null, 'every Workspace starts collapsed')
    assert.equal(container.querySelector('[data-notify-target]'), null, 'no target line while collapsed')
    assert.equal(container.querySelector('[data-notify-details]'), null)
    assert.equal(master('/w/alpha').getAttribute('aria-checked'), 'true')
    assert.equal(master('/w/beta').getAttribute('aria-checked'), 'false')
    assert.equal(
      master('/w/alpha').textContent?.trim(),
      `${messages.zh['notify.workspace.label']} · ${messages.zh['notify.on']}`,
    )
    assert.equal(expand('/w/alpha').getAttribute('aria-expanded'), 'false')
    assert.equal(expand('/w/alpha').textContent?.trim(), '▸')
    expectCount('/w/alpha', 1, 2)
    expectCount('/w/beta', 1, 1)
    assert.deepEqual(
      [...new Set(requests.filter(request => request.action === 'notify-status')
        .map(request => request.workspace))].sort(),
      ['/w/alpha', '/w/beta'],
      'the initial read asks notify-status once per visible Workspace',
    )

    // Expanding alpha reveals one target line at the top and bare feature rows.
    await click(expand('/w/alpha'))
    assert.equal(expand('/w/alpha').getAttribute('aria-expanded'), 'true')
    assert.equal(expand('/w/alpha').textContent?.trim(), '▾')
    assert.equal(workspace('/w/alpha').getAttribute('data-notify-expanded'), 'true')
    assert.equal(workspace('/w/beta').getAttribute('data-notify-expanded'), 'false', 'expansion is per Workspace')
    const details = workspace('/w/alpha').querySelector('[data-notify-details]')
    assert.ok(details)
    assert.equal(
      details.firstElementChild?.hasAttribute('data-notify-target'),
      true,
      'the target line is the first line of the expanded area',
    )
    assert.equal(details.querySelectorAll('[data-notify-target]').length, 1)
    assert.match(details.querySelector('[data-notify-target]')?.textContent ?? '', /oc_controller/)
    assert.match(details.querySelector('[data-notify-target]')?.textContent ?? '', /topic-1/)
    assert.deepEqual(
      Array.from(workspace('/w/alpha').querySelectorAll('[data-notify-row]'))
        .map(node => node.getAttribute('data-notify-row')),
      ['alpha-one', 'alpha-two'],
    )
    assert.equal(row('alpha-one').getAttribute('data-notify-enabled'), 'true')
    assert.equal(row('alpha-two').getAttribute('data-notify-enabled'), 'false')
    assert.equal(row('alpha-one').getAttribute('data-notify-effective'), 'true')
    assert.equal(row('alpha-two').getAttribute('data-notify-effective'), 'false')
    assert.equal(toggle('alpha-one').getAttribute('aria-checked'), 'true')
    assert.equal(toggle('alpha-two').getAttribute('aria-checked'), 'false')
    assert.equal(toggle('alpha-two').textContent?.trim(), messages.zh['notify.off'])
    assert.equal(row('alpha-one').querySelector('[data-notify-state]'), null, 'no state badge in a feature row')
    assert.equal(row('alpha-one').querySelector('[data-notify-target]'), null, 'no per-feature target line')
    assert.equal(row('alpha-one').querySelector('[data-notify-unbound]'), null)

    // A feature toggle sends 01's notify-on, then re-reads the Workspace and count.
    let before = requests.length
    await click(toggle('alpha-two'))
    let added = requests.slice(before)
    assert.deepEqual(added.find(request => request.action === 'notify-on'), {
      action: 'notify-on', workspace: '/w/alpha', feature: 'alpha-two',
    })
    assert.equal(
      added.filter(request => request.action === 'notify-status' && request.workspace === '/w/alpha').length,
      1,
      'the state is re-read from notify-status after the on write',
    )
    assert.equal(row('alpha-two').getAttribute('data-notify-enabled'), 'true')
    expectCount('/w/alpha', 2, 2)
    assert.equal(expand('/w/alpha').getAttribute('aria-expanded'), 'true', 'a re-read keeps the Workspace expanded')

    before = requests.length
    await click(toggle('alpha-two'))
    added = requests.slice(before)
    assert.deepEqual(added.find(request => request.action === 'notify-off'), {
      action: 'notify-off', workspace: '/w/alpha', feature: 'alpha-two',
    })
    assert.equal(row('alpha-two').getAttribute('data-notify-enabled'), 'false')
    expectCount('/w/alpha', 1, 2)

    // The master switch uses 01's notify-workspace action and re-reads the Workspace.
    before = requests.length
    await click(master('/w/alpha'))
    added = requests.slice(before)
    assert.deepEqual(added.find(request => request.action === 'notify-workspace'), {
      action: 'notify-workspace', workspace: '/w/alpha', enabled: false,
    })
    assert.equal(
      added.filter(request => request.action === 'notify-status' && request.workspace === '/w/alpha').length,
      1,
      'the state is re-read from notify-status after the master switch write',
    )
    assert.equal(master('/w/alpha').getAttribute('aria-checked'), 'false')
    assert.equal(row('alpha-one').getAttribute('data-notify-enabled'), 'true', 'feature switches keep their own values')
    assert.equal(row('alpha-one').getAttribute('data-notify-effective'), 'false', 'workspace off makes every feature ineffective')
    expectCount('/w/alpha', 1, 2)

    before = requests.length
    await click(master('/w/alpha'))
    added = requests.slice(before)
    assert.deepEqual(added.find(request => request.action === 'notify-workspace'), {
      action: 'notify-workspace', workspace: '/w/alpha', enabled: true,
    })
    assert.equal(master('/w/alpha').getAttribute('aria-checked'), 'true')
    assert.equal(row('alpha-one').getAttribute('data-notify-effective'), 'true')
    expectCount('/w/alpha', 1, 2)

    // Beta stayed collapsed and never received a feature action.
    assert.equal(workspace('/w/beta').querySelector('[data-notify-row]'), null)
    assert.ok(
      requests.filter(request => request.action === 'notify-on' || request.action === 'notify-off')
        .every(request => request.workspace === '/w/alpha'),
    )
  }, { onCommand: notifyCommandHandler(fixtures) })
})

test('the notification section drops feature rows outside the live Workspace feature list', async () => {
  const workspaces = [
    boardWorkspace('/w/alpha', 'Alpha', [boardFeature('alpha-one', [])]),
  ]
  const fixtures: Record<string, NotifyFixtureWorkspace> = {
    '/w/alpha': {
      bound: true,
      targetChatId: 'oc_controller',
      features: ['alpha-one', 'archived-one'],
      workspaceSwitch: true,
      subscriptions: [],
    },
  }
  await withTicketBoard('controller', workspaces, async ({ container, messages }) => {
    await settle()
    const root = container.querySelector<HTMLElement>('[data-notify-workspace="/w/alpha"]')
    assert.ok(root)
    assert.equal(
      root.querySelector('[data-notify-workspace-count]')?.textContent?.trim(),
      messages.zh['notify.count'].replace('{enabled}', '1').replace('{total}', '1'),
      'the archived feature is not counted',
    )
    const expand = root.querySelector<HTMLButtonElement>('[data-notify-expand]')
    assert.ok(expand)
    await click(expand)
    assert.ok(root.querySelector('[data-notify-row="alpha-one"]'), 'the live feature still renders')
    assert.equal(
      root.querySelector('[data-notify-row="archived-one"]'),
      null,
      'a feature outside workspace.features never renders',
    )
  }, { onCommand: notifyCommandHandler(fixtures) })
})

test('the domain-lead workbench collapses its own Workspace, expands its features and toggles both switch levels', async () => {
  const own = boardWorkspace('/w/own', 'Own workspace', [
    boardFeature('own-one', []),
    boardFeature('own-two', []),
  ])
  const other = boardWorkspace('/w/other', 'Other workspace', [boardFeature('other-one', [])])
  const fixtures: Record<string, NotifyFixtureWorkspace> = {
    '/w/own': {
      bound: true,
      targetChatId: 'oc_own',
      features: ['own-one', 'own-two'],
      workspaceSwitch: false,
      subscriptions: [{ chatId: 'oc_own', workspace: '/w/own', feature: 'own-one' }],
    },
    '/w/other': {
      bound: true,
      targetChatId: 'oc_other',
      features: ['other-one'],
      workspaceSwitch: true,
      subscriptions: [{ chatId: 'oc_other', workspace: '/w/other', feature: 'other-one' }],
    },
  }
  await withTicketBoard('domain-lead', [own, other], async ({ container, messages, requests }) => {
    await settle()
    assert.equal(container.querySelectorAll('[data-notify-workspace]').length, 1)
    const section = container.querySelector<HTMLElement>('[data-notify-workspace="/w/own"]')
    assert.ok(section)
    assert.equal(container.querySelector('[data-notify-workspace="/w/other"]'), null)
    assert.equal(container.querySelector('[data-notify-row]'), null, 'the Domain Lead Workspace starts collapsed')
    assert.equal(container.querySelector('[data-notify-target]'), null)
    assert.equal(
      section.querySelector('[data-notify-workspace-count]')?.textContent?.trim(),
      messages.zh['notify.count'].replace('{enabled}', '2').replace('{total}', '2'),
    )
    assert.ok(
      requests.filter(request => request.action === 'notify-status')
        .every(request => request.workspace === '/w/own'),
      'the Domain Lead only reads its own Workspace notification state',
    )

    await click(section.querySelector<HTMLButtonElement>('[data-notify-expand]') as HTMLButtonElement)
    assert.deepEqual(
      Array.from(section.querySelectorAll('[data-notify-row]')).map(node => node.getAttribute('data-notify-row')),
      ['own-one', 'own-two'],
      'only the Domain Lead\'s own Workspace features are listed',
    )
    assert.equal(section.querySelectorAll('[data-notify-target]').length, 1)
    assert.match(section.querySelector('[data-notify-target]')?.textContent ?? '', /oc_own/)
    const ownTwo = () => section.querySelector<HTMLElement>('[data-notify-row="own-two"]') as HTMLElement
    assert.equal(ownTwo().getAttribute('data-notify-enabled'), 'true')
    assert.equal(section.querySelector('[data-notify-row="own-one"]')?.getAttribute('data-notify-enabled'), 'true')

    const beforeFeature = requests.length
    await click(ownTwo().querySelector<HTMLButtonElement>('[data-notify-toggle]') as HTMLButtonElement)
    const featureRequests = requests.slice(beforeFeature)
    assert.deepEqual(featureRequests.find(request => request.action === 'notify-off'), {
      action: 'notify-off', workspace: '/w/own', feature: 'own-two',
    })
    assert.ok(featureRequests.some(request => request.action === 'notify-status' && request.workspace === '/w/own'))
    assert.equal(ownTwo().getAttribute('data-notify-enabled'), 'false')
    assert.equal(ownTwo().querySelector('[data-notify-toggle]')?.getAttribute('aria-checked'), 'false')
    assert.equal(
      section.querySelector('[data-notify-workspace-count]')?.textContent?.trim(),
      messages.zh['notify.count'].replace('{enabled}', '1').replace('{total}', '2'),
    )

    const beforeMaster = requests.length
    await click(section.querySelector<HTMLButtonElement>('[data-notify-workspace-toggle]') as HTMLButtonElement)
    const masterRequests = requests.slice(beforeMaster)
    assert.deepEqual(masterRequests.find(request => request.action === 'notify-workspace'), {
      action: 'notify-workspace', workspace: '/w/own', enabled: true,
    })
    assert.ok(masterRequests.some(request => request.action === 'notify-status' && request.workspace === '/w/own'))
    assert.ok(masterRequests.every(request => request.workspace === '/w/own'))
    assert.equal(
      section.querySelector('[data-notify-workspace-toggle]')?.getAttribute('aria-checked'),
      'true',
    )
    assert.equal(ownTwo().getAttribute('data-notify-enabled'), 'false', 'the feature switch value is unchanged')
    assert.equal(ownTwo().getAttribute('data-notify-effective'), 'false', 'workspace on AND feature off stays off')
    assert.equal(
      section.querySelector('[data-notify-row="own-one"]')?.getAttribute('data-notify-effective'),
      'true',
    )
  }, { onCommand: notifyCommandHandler(fixtures) })
})

test('unbound notification Workspaces show the readable Host reason once in the expanded area, and refused writes show their error', async () => {
  const workspaces = [
    boardWorkspace('/w/unbound', 'Unbound', [boardFeature('unbound-feature', [])]),
    boardWorkspace('/w/many', 'Many', [boardFeature('many-feature', [])]),
  ]
  const unboundMessage = 'The Portfolio Controller Session is not bound to any gateway-bot p2p chat, so notifications cannot be enabled.'
  const ambiguousMessage = 'The Portfolio Controller Session is bound to several gateway-bot p2p conversations (chat a, chat b); name chatId (and threadId) to choose the one to notify.'
  const fixtures: Record<string, NotifyFixtureWorkspace> = {
    '/w/unbound': {
      bound: false,
      unboundReason: { message: unboundMessage },
      features: ['unbound-feature'],
      offFeatures: ['unbound-feature'],
      subscriptions: [],
    },
    '/w/many': {
      bound: false,
      unboundReason: {
        code: 'notify-conversation-ambiguous',
        kind: 'conversation-ambiguous',
        message: ambiguousMessage,
        candidates: ['chat a', 'chat b'],
      },
      features: ['many-feature'],
      offFeatures: ['many-feature'],
      subscriptions: [],
    },
  }
  await withTicketBoard('controller', workspaces, async ({ container, messages, requests }) => {
    await settle()
    assert.equal(container.querySelector('[data-notify-unbound]'), null, 'the reason is not shown while collapsed')
    assert.equal(container.querySelector('[data-notify-row]'), null)

    const unbound = container.querySelector<HTMLElement>('[data-notify-workspace="/w/unbound"]') as HTMLElement
    await click(unbound.querySelector<HTMLButtonElement>('[data-notify-expand]') as HTMLButtonElement)
    const reason = unbound.querySelector('[data-notify-unbound="/w/unbound"]')
    assert.ok(reason)
    assert.equal(reason.textContent?.trim(), unboundMessage)
    assert.equal(unbound.querySelectorAll('[data-notify-unbound]').length, 1, 'the reason appears once, not per feature')
    const unboundRow = unbound.querySelector<HTMLElement>('[data-notify-row="unbound-feature"]')
    assert.ok(unboundRow)
    assert.equal(unboundRow.querySelector('[data-notify-state]'), null)
    assert.equal(unboundRow.querySelector('[data-notify-target]'), null)
    assert.equal(unboundRow.querySelector('[data-notify-unbound]'), null)
    assert.equal(unboundRow.getAttribute('data-notify-enabled'), 'false')
    assert.equal(unboundRow.getAttribute('data-notify-effective'), 'false')
    assert.equal(unbound.querySelector('[data-notify-target]'), null, 'unbound has no target conversation')
    assert.equal(
      unboundRow.querySelector('[data-notify-toggle]')?.textContent?.trim(),
      messages.zh['notify.off'],
    )

    const featureToggle = unboundRow.querySelector<HTMLButtonElement>('[data-notify-toggle]') as HTMLButtonElement
    await click(featureToggle)
    const featureError = unboundRow.querySelector('[data-notify-error="unbound-feature"]')
    assert.ok(featureError, 'a refused feature toggle shows the Host reason instead of a dead click')
    assert.equal(featureError.getAttribute('role'), 'alert')
    assert.equal(featureError.textContent?.trim(), unboundMessage)
    assert.equal(
      (unboundRow.querySelector('[data-notify-toggle]') as HTMLButtonElement).disabled,
      false,
      'the switch is usable again after the refusal',
    )
    assert.equal(
      requests.filter(request => request.action === 'notify-status' && request.workspace === '/w/unbound').length,
      1,
      'a refused write does not pretend a new state was written',
    )
    assert.match(
      unbound.querySelector('[data-notify-unbound="/w/unbound"]')?.textContent ?? '',
      /not bound/,
      'the readable unbound reason stays visible beside the refused switch',
    )

    const beforeMaster = requests.length
    const master = unbound.querySelector<HTMLButtonElement>('[data-notify-workspace-toggle]') as HTMLButtonElement
    await click(master)
    const masterRequests = requests.slice(beforeMaster)
    assert.deepEqual(masterRequests.find(request => request.action === 'notify-workspace'), {
      action: 'notify-workspace', workspace: '/w/unbound', enabled: true,
    })
    assert.equal(
      masterRequests.some(request => request.action === 'notify-status'),
      false,
      'a refused master write does not reload a state that was never written',
    )
    const masterError = unbound.querySelector('[data-notify-workspace-error="/w/unbound"]')
    assert.ok(masterError)
    assert.equal(masterError.getAttribute('role'), 'alert')
    assert.equal(masterError.textContent?.trim(), unboundMessage)
    assert.equal(master.getAttribute('aria-checked'), 'false')

    const many = container.querySelector<HTMLElement>('[data-notify-workspace="/w/many"]') as HTMLElement
    await click(many.querySelector<HTMLButtonElement>('[data-notify-expand]') as HTMLButtonElement)
    assert.equal(
      many.querySelector('[data-notify-unbound="/w/many"]')?.textContent?.trim(),
      ambiguousMessage,
    )
    assert.match(many.querySelector('[data-notify-unbound="/w/many"]')?.textContent ?? '', /chat a/)
    assert.match(many.querySelector('[data-notify-unbound="/w/many"]')?.textContent ?? '', /chat b/)
    assert.equal(many.querySelectorAll('[data-notify-unbound]').length, 1)
    assert.equal(many.querySelector('[data-notify-row="many-feature"] [data-notify-unbound]'), null)
  }, { onCommand: notifyCommandHandler(fixtures) })
})

test('the collapsed notification row and expanded details use the active language', async () => {
  const workspace = boardWorkspace('/w/board', 'Board', [
    boardFeature('demo', []),
    boardFeature('other', []),
  ])
  const fixtures: Record<string, NotifyFixtureWorkspace> = {
    '/w/board': {
      bound: true,
      targetChatId: 'oc_controller',
      features: ['demo', 'other'],
      offFeatures: ['other'],
      subscriptions: [],
    },
  }
  await withTicketBoard('controller', [workspace], async ({ container, messages, rerender }) => {
    await settle()
    const section = () => container.querySelector<HTMLElement>('[data-notify-workspace="/w/board"]') as HTMLElement
    assert.equal(section().querySelector('[data-notify-workspace-count]')?.textContent?.trim(), '已开 1 / 2 个 feature')
    assert.equal(
      section().querySelector('[data-notify-expand]')?.getAttribute('aria-label'),
      messages.zh['notify.expandAria'].replace('{workspace}', 'Board'),
    )

    await rerender(boardTranslator(messages.en))
    assert.equal(section().querySelector('[data-notify-workspace-count]')?.textContent?.trim(), '1 / 2 features on')
    assert.equal(
      section().querySelector('[data-notify-workspace-toggle]')?.textContent?.trim(),
      'Master switch · Off',
    )
    assert.equal(
      section().querySelector('[data-notify-expand]')?.getAttribute('aria-label'),
      'Show features of Board',
    )
    await click(section().querySelector<HTMLButtonElement>('[data-notify-expand]') as HTMLButtonElement)
    assert.equal(
      section().querySelector('[data-notify-target]')?.textContent?.trim(),
      'Target conversation: oc_controller',
    )
    assert.equal(
      section().querySelector('[data-notify-toggle="demo"]')?.getAttribute('aria-label'),
      'Toggle Feishu notifications for demo',
    )
    assert.equal(section().querySelector('[data-notify-toggle="other"]')?.textContent?.trim(), 'Off')
    assert.equal(
      section().querySelector('[data-notify-expand]')?.getAttribute('aria-label'),
      'Hide features of Board',
    )

    await rerender(boardTranslator(messages.zh))
    assert.equal(section().querySelector('[data-notify-target]')?.textContent?.trim(), '目标会话：oc_controller')
    assert.equal(
      section().querySelector('[data-notify-expand]')?.getAttribute('aria-label'),
      messages.zh['notify.collapseAria'].replace('{workspace}', 'Board'),
    )
    assert.equal(section().querySelector('[data-notify-toggle="other"]')?.textContent?.trim(), '关')
  }, { onCommand: notifyCommandHandler(fixtures) })
})

test('a failed notification status read shows a readable error in the section', async () => {
  const workspace = boardWorkspace('/w/board', 'Board', [boardFeature('demo', [])])
  await withTicketBoard(
    'controller',
    [workspace],
    async ({ container, messages }) => {
      await settle()
      const error = container.querySelector('[data-notify-read-error="/w/board"]')
      assert.ok(error)
      assert.equal(error.getAttribute('role'), 'alert')
      assert.match(error.textContent ?? '', /notify-host-down/)
      assert.equal(container.querySelector('[data-notify-toggle]'), null)
      assert.equal(messages.zh['notify.readError'].includes('{message}'), true)
    },
    {
      onCommand: request => request.action === 'notify-status'
        ? { error: 'notify-host-down: notification state is unavailable.' }
        : undefined,
    },
  )
})

test('the controller workbench edits the global quiet-hours setting while the Domain Lead sees no form', async () => {
  let stored = { enabled: true, start: '22:00', end: '08:00' }
  let hostFailure: string | undefined
  const quietRequests: Record<string, unknown>[] = []
  const onCommand = (request: Record<string, unknown>): TicketBoardCommandOutcome | undefined => {
    if (request.action === 'notify-quiet-hours') {
      quietRequests.push(request)
      return {
        value: { action: 'quiet-hours', settings: { ...stored }, digestAt: stored.end, stored: true },
      }
    }
    if (request.action === 'notify-quiet-hours-set') {
      quietRequests.push(request)
      if (hostFailure !== undefined) return { error: hostFailure }
      stored = {
        enabled: request.enabled as boolean,
        start: request.start as string,
        end: request.end as string,
      }
      return {
        value: { action: 'quiet-hours-set', settings: { ...stored }, digestAt: stored.end, stored: true },
      }
    }
    return undefined
  }

  await withTicketBoard(
    'controller',
    [boardWorkspace('/w/board', 'Board', [boardFeature('demo', [])])],
    async ({ container, messages, rerender }) => {
      const section = () => {
        const node = container.querySelector<HTMLElement>('[data-quiet-hours]')
        assert.ok(node, 'the Controller workbench renders the quiet-hours section')
        return node
      }
      const enabledInput = () => section().querySelector<HTMLInputElement>('[data-quiet-hours-enabled]') as HTMLInputElement
      const startInput = () => section().querySelector<HTMLInputElement>('[data-quiet-hours-start]') as HTMLInputElement
      const endInput = () => section().querySelector<HTMLInputElement>('[data-quiet-hours-end]') as HTMLInputElement
      const saveButton = () => section().querySelector<HTMLButtonElement>('[data-quiet-hours-save]') as HTMLButtonElement
      const setRequests = () => quietRequests.filter(request => request.action === 'notify-quiet-hours-set')

      assert.equal(messages.en['quietHours.title'], 'Quiet hours')
      assert.match(messages.zh['quietHours.title'] ?? '', /勿扰时段/u)
      assert.equal(enabledInput().checked, true)
      assert.equal(startInput().value, '22:00')
      assert.equal(endInput().value, '08:00')
      assert.match(
        section().querySelector('[data-quiet-hours-midnight]')?.textContent ?? '',
        /22:00.*08:00/u,
        'the default window is labelled as crossing midnight',
      )
      assert.match(
        section().querySelector('[data-quiet-hours-digest]')?.textContent ?? '',
        /08:00/u,
        'the digest is shown at the end time',
      )

      // enabled off + a cross-midnight window through the form.
      await click(enabledInput() as unknown as HTMLButtonElement)
      assert.equal(enabledInput().checked, false, 'the checkbox is controlled by the form state')
      await typeInto(startInput(), '22:30')
      await typeInto(endInput(), '06:30')
      await click(saveButton())
      assert.equal(quietRequests[0]?.action, 'notify-quiet-hours')
      assert.deepEqual(setRequests().at(-1), {
        action: 'notify-quiet-hours-set',
        enabled: false,
        start: '22:30',
        end: '06:30',
      })
      assert.equal(enabledInput().checked, false)
      assert.equal(startInput().value, '22:30')
      assert.equal(endInput().value, '06:30')
      assert.match(section().querySelector('[data-quiet-hours-notice]')?.textContent ?? '', /已保存勿扰时段/u)
      assert.equal(section().querySelector('[data-quiet-hours-error]'), null)

      // A malformed start / end is refused locally with readable copy and no request.
      const beforeInvalid = setRequests().length
      await typeInto(startInput(), '25:00')
      await click(saveButton())
      assert.equal(
        section().querySelector('[data-quiet-hours-error]')?.textContent?.trim(),
        messages.zh['quietHours.error.startFormat'],
      )
      assert.equal(setRequests().length, beforeInvalid, 'an invalid start never reaches the Host')
      await typeInto(startInput(), '22:00')
      await typeInto(endInput(), '26:00')
      await click(saveButton())
      assert.equal(
        section().querySelector('[data-quiet-hours-error]')?.textContent?.trim(),
        messages.zh['quietHours.error.endFormat'],
      )
      assert.equal(setRequests().length, beforeInvalid, 'an invalid end never reaches the Host')

      // start == end would be an empty window: readable error, no request.
      await typeInto(endInput(), '22:00')
      await click(saveButton())
      assert.equal(
        section().querySelector('[data-quiet-hours-error]')?.textContent?.trim(),
        messages.zh['quietHours.error.same'],
      )
      assert.match(messages.zh['quietHours.error.same'] ?? '', /跨零点/u)
      assert.equal(setRequests().length, beforeInvalid, 'start == end never reaches the Host')

      // A Host refusal is shown verbatim and the form stays editable.
      await typeInto(endInput(), '08:00')
      hostFailure = 'The Host could not save the quiet-hours setting: disk full.'
      await click(saveButton())
      assert.equal(setRequests().length, beforeInvalid + 1)
      assert.equal(
        section().querySelector('[data-quiet-hours-error]')?.textContent?.trim(),
        hostFailure,
      )
      assert.equal(section().querySelector('[data-quiet-hours-notice]'), null)
      assert.equal(endInput().value, '08:00')

      // Retrying after the Host recovers saves and shows the notice.
      hostFailure = undefined
      await click(saveButton())
      assert.match(section().querySelector('[data-quiet-hours-notice]')?.textContent ?? '', /已保存勿扰时段/u)
      assert.equal(section().querySelector('[data-quiet-hours-error]'), null)

      // The English copy is used when the locale changes.
      await rerender(boardTranslator(messages.en))
      const english = container.querySelector<HTMLElement>('[data-quiet-hours]')
      assert.ok(english)
      assert.match(english.textContent ?? '', /Quiet hours/u)
      assert.equal(english.querySelector('[data-quiet-hours-start]')?.getAttribute('aria-label'), 'Quiet-hours start time (HH:MM)')
    },
    { onCommand },
  )

  // Domain Lead never sees the form and never asks for the setting.
  await withTicketBoard(
    'domain-lead',
    [boardWorkspace('/w/board', 'Board', [boardFeature('demo', [])])],
    async ({ container, requests }) => {
      assert.equal(container.querySelector('[data-quiet-hours]'), null)
      assert.equal(
        requests.some(request => String(request.action).startsWith('notify-quiet-hours')),
        false,
        'the Domain Lead sends no quiet-hours command',
      )
    },
  )
})

test('notification reads use the read route while notify writes and quiet-hours saves stay session commands', async () => {
  const workspace = boardWorkspace('/w/board', 'Board', [boardFeature('demo', [])])
  const fixtures: Record<string, NotifyFixtureWorkspace> = {
    '/w/board': {
      bound: true,
      targetChatId: 'oc_controller',
      features: ['demo'],
      offFeatures: ['demo'],
      subscriptions: [],
    },
  }
  let stored = { enabled: true, start: '22:00', end: '08:00' }
  const readCalls: URL[] = []
  const commandHandler = notifyCommandHandler(fixtures)
  const onCommand = (request: Record<string, unknown>): TicketBoardCommandOutcome | undefined => {
    if (request.action === 'notify-quiet-hours-set') {
      stored = {
        enabled: request.enabled as boolean,
        start: request.start as string,
        end: request.end as string,
      }
      return {
        value: {
          action: 'quiet-hours-set',
          settings: { ...stored },
          digestAt: stored.end,
          stored: true,
          message: 'saved',
        },
      }
    }
    return commandHandler(request)
  }

  await withTicketBoard(
    'controller',
    [workspace],
    async ({ container, requests }) => {
      await settle()
      const readsOf = (action: string) => readCalls.filter(url => url.searchParams.get('action') === action)
      const commandsOf = (action: string) => requests.filter(request => request.action === action)

      // Initial reads: notify-status and notify-quiet-hours are served by the
      // read route and never by commands (so no command/run timeline record).
      assert.equal(commandsOf('notify-status').length, 0, 'the status read makes no command')
      assert.equal(commandsOf('notify-quiet-hours').length, 0, 'the quiet-hours read makes no command')
      const statusReads = readsOf('notify-status')
      assert.equal(statusReads.length, 1)
      assert.equal(statusReads[0]?.searchParams.get('sessionId'), 'session-1')
      assert.equal(statusReads[0]?.searchParams.get('workspace'), '/w/board')
      assert.equal(readsOf('notify-quiet-hours').length, 1)
      const expand = container.querySelector<HTMLButtonElement>('[data-notify-expand]')
      assert.ok(expand, 'the collapsed notification row rendered from the read-route status')
      await click(expand!)
      const toggle = container.querySelector<HTMLButtonElement>('[data-notify-toggle="demo"]')
      assert.ok(toggle, 'the expanded feature switch rendered from the read-route status')
      assert.equal(
        container.querySelector('[data-notify-row="demo"]')?.getAttribute('data-notify-enabled'),
        'false',
      )

      // A subscribe write stays on the session command; its status re-read
      // goes back through the read route.
      await click(toggle!)
      await settle()
      assert.equal(commandsOf('notify-on').length, 1, 'notify-on remains a session command')
      assert.deepEqual(commandsOf('notify-on')[0], {
        action: 'notify-on',
        workspace: '/w/board',
        feature: 'demo',
      })
      assert.equal(commandsOf('notify-status').length, 0, 'the post-write re-read is not a command')
      assert.equal(readsOf('notify-status').length, 2, 'the post-write re-read uses the read route')
      assert.equal(
        container.querySelector('[data-notify-row="demo"]')?.getAttribute('data-notify-enabled'),
        'true',
      )

      // The master switch write also stays a session command and re-reads
      // through the read route.
      const beforeMaster = readsOf('notify-status').length
      const master = container.querySelector<HTMLButtonElement>('[data-notify-workspace-toggle]')
      assert.ok(master)
      await click(master!)
      await settle()
      assert.equal(commandsOf('notify-workspace').length, 1, 'notify-workspace remains a session command')
      assert.deepEqual(commandsOf('notify-workspace')[0], {
        action: 'notify-workspace',
        workspace: '/w/board',
        enabled: true,
      })
      assert.equal(commandsOf('notify-status').length, 0, 'the master-switch re-read is not a command')
      assert.equal(readsOf('notify-status').length, beforeMaster + 1)
      assert.equal(
        container.querySelector('[data-notify-workspace-toggle]')?.getAttribute('aria-checked'),
        'true',
      )

      // A quiet-hours save stays a session command; the initial read remains a
      // read-route call and there is no notify-quiet-hours command.
      const start = container.querySelector<HTMLInputElement>('[data-quiet-hours-start]')
      const end = container.querySelector<HTMLInputElement>('[data-quiet-hours-end]')
      const save = container.querySelector<HTMLButtonElement>('[data-quiet-hours-save]')
      assert.ok(start && end && save)
      await typeInto(start!, '23:00')
      await typeInto(end!, '07:00')
      await click(save!)
      assert.deepEqual(commandsOf('notify-quiet-hours-set')[0], {
        action: 'notify-quiet-hours-set',
        enabled: true,
        start: '23:00',
        end: '07:00',
      })
      assert.equal(commandsOf('notify-quiet-hours').length, 0, 'the quiet-hours read never falls back to a command')
      assert.equal(readsOf('notify-quiet-hours').length, 1)
    },
    {
      onRead: url => {
        const action = url.searchParams.get('action')
        if (action !== 'notify-status' && action !== 'notify-quiet-hours') return undefined
        readCalls.push(url)
        if (action === 'notify-status') {
          const root = url.searchParams.get('workspace') ?? ''
          const fixture = fixtures[root]
          return fixture === undefined ? undefined : { value: notifyFixtureStatus(root, fixture) }
        }
        return {
          value: {
            action: 'quiet-hours',
            settings: { ...stored },
            digestAt: stored.end,
            stored: true,
            message: 'quiet hours',
          },
        }
      },
      onCommand,
    },
  )
})

type BindingTestState = 'bound' | 'unbound' | 'unset'

interface BindingTestCandidate {
  chatId: string
  name?: string
}

function bindingTestStatus(input: {
  state: BindingTestState
  chatId?: string
  candidates?: BindingTestCandidate[]
  candidatesError?: { code: string; message: string }
  unboundReason?: string
}): Record<string, unknown> {
  return {
    action: 'controller-feishu-binding-status',
    bound: input.state === 'bound',
    state: input.state,
    ...(input.state === 'bound'
      ? {
        binding: {
          chatId: input.chatId ?? 'oc_one',
          profile: 'free-bot',
          botOpenId: 'ou_dedicated',
          source: 'manual',
          boundAt: '2026-12-30T00:00:00.000Z',
        },
      }
      : { unboundReason: input.unboundReason ?? 'No controller Feishu binding has been saved yet.' }),
    profile: 'free-bot',
    botOpenId: 'ou_dedicated',
    candidates: input.candidates ?? [],
    ...(input.candidatesError === undefined ? {} : { candidatesError: input.candidatesError }),
    message: 'controller Feishu binding status',
  }
}

test('the controller Feishu channel section binds the chosen candidate, rebinds, unbinds and re-reads the status after every write', async () => {
  const candidates: BindingTestCandidate[] = [
    { chatId: 'oc_one', name: 'Owner chat' },
    { chatId: 'oc_two', name: 'Second chat' },
  ]
  let state: BindingTestState = 'bound'
  let chatId = 'oc_one'
  let statusReads = 0
  const bindingRequests: Record<string, unknown>[] = []
  const statusReadActions = (urls: URL[]) => urls
    .filter(url => url.searchParams.get('action') === 'controller-feishu-binding-status')
  // controller-feishu-channel/16: every status read (mount, reload, post-write
  // refresh) goes through the read-only route, so only the three writes are
  // session commands.
  const onRead = (url: URL): { value: unknown } | undefined => {
    if (url.searchParams.get('action') !== 'controller-feishu-binding-status') return undefined
    statusReads += 1
    assert.equal(url.searchParams.get('sessionId'), 'session-1')
    return { value: bindingTestStatus({ state, chatId, candidates }) }
  }
  const onCommand = (request: Record<string, unknown>): TicketBoardCommandOutcome | undefined => {
    if (!String(request.action).startsWith('controller-feishu-binding-')) return undefined
    if (request.action === 'controller-feishu-binding-status') {
      return { error: 'the controller Feishu binding status read must use the read-only route' }
    }
    bindingRequests.push(request)
    if (request.action === 'controller-feishu-binding-bind') {
      assert.ok(candidates.some(candidate => candidate.chatId === request.chatId))
      chatId = String(request.chatId)
      state = 'bound'
      return {
        value: {
          action: 'controller-feishu-binding-bind',
          bound: true,
          state: 'bound',
          binding: {
            chatId,
            profile: 'free-bot',
            botOpenId: 'ou_dedicated',
            source: 'manual',
            boundAt: '2026-12-30T00:01:00.000Z',
          },
          candidates,
          botOpenId: 'ou_dedicated',
          message: 'binding saved',
        },
      }
    }
    if (request.action === 'controller-feishu-binding-unbind') {
      state = 'unbound'
      return {
        value: {
          action: 'controller-feishu-binding-unbind',
          bound: false,
          state: 'unbound',
          unboundAt: '2026-12-30T00:02:00.000Z',
          message: 'binding unbound',
        },
      }
    }
    return { error: `unexpected binding action ${String(request.action)}` }
  }

  await withTicketBoard(
    'controller',
    [boardWorkspace('/w/board', 'Board', [boardFeature('demo', [])])],
    async ({ container, messages, reads }) => {
      const section = (): HTMLElement => {
        const node = container.querySelector<HTMLElement>('[data-controller-feishu-binding]')
        assert.ok(node, 'the controller panel renders the Feishu channel section')
        return node
      }
      const candidateRadio = (id: string): HTMLInputElement => {
        const radio = section().querySelector<HTMLInputElement>(
          `[data-controller-feishu-binding-candidate="${id}"] input[type="radio"]`,
        )
        assert.ok(radio, `candidate ${id} has a radio`)
        return radio
      }
      const submit = (): HTMLButtonElement => {
        const button = section().querySelector<HTMLButtonElement>('[data-controller-feishu-binding-submit]')
        assert.ok(button, 'the bind / rebind button exists')
        return button
      }

      assert.equal(messages.zh['feishuBinding.title'], '飞书通道')
      assert.equal(statusReads, 1, 'the controller reads the status exactly once when mounted')
      assert.equal(
        statusReadActions(reads).length,
        1,
        'the mount read is one controller-feishu-binding-status read-route call',
      )
      assert.equal(bindingRequests.length, 0, 'the mount read produces no session command record')
      assert.match(section().querySelector('[data-controller-feishu-binding-chat-id]')?.textContent ?? '', /oc_one/)
      assert.match(section().querySelector('[data-controller-feishu-binding-profile]')?.textContent ?? '', /free-bot/)
      assert.match(
        section().querySelector('[data-controller-feishu-binding-bound-at]')?.textContent ?? '',
        /2026-12-30T00:00:00\.000Z/,
      )
      assert.equal(
        section().querySelector('[data-controller-feishu-binding-candidate]')
          ?.getAttribute('data-controller-feishu-binding-candidate'),
        'oc_one',
      )
      // The current binding is the pre-selected candidate and the write is a rebind.
      assert.equal(candidateRadio('oc_one').checked, true)
      assert.equal(candidateRadio('oc_two').checked, false)
      assert.equal(submit().textContent?.trim(), '重新绑定')
      assert.equal(submit().getAttribute('data-controller-feishu-binding-submit-action'), 'rebind')
      assert.match(section().textContent ?? '', /专用机器人私聊候选/)
      assert.match(section().textContent ?? '', /Owner chat · oc_one/)
      assert.ok(section().querySelector('[data-controller-feishu-binding-unbind]'), 'the bound state offers unbind')

      // Select the other candidate: bind sends the chosen chatId, then re-reads status.
      await act(async () => {
        candidateRadio('oc_two').dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true }))
      })
      await settle()
      assert.equal(candidateRadio('oc_two').checked, true)

      const readsAfterMount = statusReads
      const routeReadsAfterMount = statusReadActions(reads).length
      await click(submit())
      assert.deepEqual(bindingRequests.at(-1), {
        action: 'controller-feishu-binding-bind',
        chatId: 'oc_two',
      })
      assert.equal(statusReads, readsAfterMount + 1, 'a successful bind re-reads the status')
      assert.equal(
        statusReadActions(reads).length,
        routeReadsAfterMount + 1,
        'the post-bind refresh is another read-route read, not a command',
      )
      assert.match(section().querySelector('[data-controller-feishu-binding-chat-id]')?.textContent ?? '', /oc_two/)
      assert.match(section().querySelector('[data-controller-feishu-binding-notice]')?.textContent ?? '', /已重新绑定/)
      assert.equal(section().querySelector('[data-controller-feishu-binding-write-error]'), null)

      // Unbind persists the explicit unbound marker; after the re-read the
      // section shows 未绑定, hides unbind and offers a plain bind again.
      const readsBeforeUnbind = statusReads
      const routeReadsBeforeUnbind = statusReadActions(reads).length
      const unbindButton = section().querySelector<HTMLButtonElement>('[data-controller-feishu-binding-unbind]')
      assert.ok(unbindButton)
      await click(unbindButton)
      assert.deepEqual(bindingRequests.at(-1), { action: 'controller-feishu-binding-unbind' })
      assert.equal(statusReads, readsBeforeUnbind + 1, 'a successful unbind re-reads the status')
      assert.equal(
        statusReadActions(reads).length,
        routeReadsBeforeUnbind + 1,
        'the post-unbind refresh is another read-route read, not a command',
      )
      assert.ok(section().querySelector('[data-controller-feishu-binding-unbound]'), 'unbound is shown')
      assert.match(
        section().querySelector('[data-controller-feishu-binding-unbound-label]')?.textContent ?? '',
        /未绑定/,
      )
      assert.match(section().textContent ?? '', /已显式解绑/)
      assert.match(
        section().querySelector('[data-controller-feishu-binding-reason]')?.textContent ?? '',
        /No controller Feishu binding/,
      )
      assert.equal(section().querySelector('[data-controller-feishu-binding-unbind]'), null)
      assert.equal(submit().textContent?.trim(), '绑定')
      assert.equal(submit().getAttribute('data-controller-feishu-binding-submit-action'), 'bind')
      assert.match(section().querySelector('[data-controller-feishu-binding-notice]')?.textContent ?? '', /已解绑/)

      // Binding again from the unbound state sends the still-listed candidate.
      const readsBeforeBind = statusReads
      await click(submit())
      assert.deepEqual(bindingRequests.at(-1), {
        action: 'controller-feishu-binding-bind',
        chatId: 'oc_two',
      })
      assert.equal(statusReads, readsBeforeBind + 1)
      assert.match(section().querySelector('[data-controller-feishu-binding-notice]')?.textContent ?? '', /已绑定/)
      assert.match(section().querySelector('[data-controller-feishu-binding-chat-id]')?.textContent ?? '', /oc_two/)
      assert.deepEqual(
        bindingRequests.filter(request => request.action === 'controller-feishu-binding-status'),
        [],
        'no controller-feishu-binding-status ever reaches commands.execute',
      )
    },
    { onCommand, onRead },
  )
})

test('the controller Feishu channel section shows loading, no candidates, candidate errors and read errors in zh and en', async () => {
  let releaseFirstStatus: (() => void) | undefined
  let holdFirstStatus = true
  let outcome: 'no-candidates' | 'candidates-error' | 'read-error' = 'no-candidates'

  // The status read is a read-only route call: the loading hold, the candidate
  // failure and the real read error all come back through that channel.
  const onRead = async (url: URL): Promise<{ value: unknown; status?: number } | undefined> => {
    if (url.searchParams.get('action') !== 'controller-feishu-binding-status') return undefined
    if (holdFirstStatus) {
      holdFirstStatus = false
      await new Promise<void>((resolve) => { releaseFirstStatus = resolve })
    }
    if (outcome === 'read-error') {
      return {
        value: {
          error: {
            code: 'binding-status-failed',
            message: 'binding-status-failed: the Host could not read the binding.',
          },
        },
        status: 403,
      }
    }
    if (outcome === 'candidates-error') {
      return {
        value: bindingTestStatus({
          state: 'unset',
          candidatesError: { code: 'command-failed', message: 'lark-cli exited with code 2.' },
        }),
      }
    }
    return { value: bindingTestStatus({ state: 'unset' }) }
  }
  const onCommand = (request: Record<string, unknown>): TicketBoardCommandOutcome | undefined => {
    if (request.action !== 'controller-feishu-binding-status') return undefined
    return { error: 'the controller Feishu binding status read must use the read-only route' }
  }

  await withTicketBoard(
    'controller',
    [boardWorkspace('/w/board', 'Board', [boardFeature('demo', [])])],
    async ({ container, messages, rerender, reads }) => {
      const section = (): HTMLElement => {
        const node = container.querySelector<HTMLElement>('[data-controller-feishu-binding]')
        assert.ok(node, 'the controller panel renders the Feishu channel section')
        return node
      }
      const loading = (): string => (
        section().querySelector('[data-controller-feishu-binding-loading]')?.textContent?.trim() ?? ''
      )
      const noCandidates = (): string => (
        section().querySelector('[data-controller-feishu-binding-no-candidates]')?.textContent?.trim() ?? ''
      )
      const reloadButton = (): HTMLButtonElement => {
        const button = section().querySelector<HTMLButtonElement>('[data-controller-feishu-binding-reload]')
        assert.ok(button, 'the section always offers a reload')
        return button
      }

      // The first status read is held: only the loading line is shown, in both languages.
      assert.equal(section().querySelector('[data-controller-feishu-binding-body]'), null)
      assert.equal(loading(), messages.zh['feishuBinding.loading'])
      await rerender(boardTranslator(messages.en))
      assert.equal(loading(), messages.en['feishuBinding.loading'])

      releaseFirstStatus?.()
      await settle()

      // No candidates: a readable empty state (en is active after the re-render).
      assert.equal(noCandidates(), messages.en['feishuBinding.noCandidates'])
      await rerender(boardTranslator(messages.zh))
      assert.equal(noCandidates(), messages.zh['feishuBinding.noCandidates'])
      assert.ok(section().querySelector('[data-controller-feishu-binding-unbound]'))
      assert.equal(
        section().querySelector<HTMLButtonElement>('[data-controller-feishu-binding-submit]')?.disabled,
        true,
        'no candidate means no bind submission',
      )

      // Candidate discovery failure is a readable state; the binding block remains.
      outcome = 'candidates-error'
      await click(reloadButton())
      assert.match(
        section().querySelector('[data-controller-feishu-binding-candidates-error]')?.textContent ?? '',
        /读取专用机器人私聊候选失败/,
      )
      assert.match(
        section().querySelector('[data-controller-feishu-binding-candidates-error]')?.textContent ?? '',
        /lark-cli exited with code 2/,
      )
      assert.equal(section().querySelector('[data-controller-feishu-binding-no-candidates]'), null)
      assert.ok(section().querySelector('[data-controller-feishu-binding-unbound]'))
      await rerender(boardTranslator(messages.en))
      assert.match(
        section().querySelector('[data-controller-feishu-binding-candidates-error]')?.textContent ?? '',
        /Could not list the dedicated bot p2p chats/,
      )
      assert.match(
        section().querySelector('[data-controller-feishu-binding-candidates-error]')?.textContent ?? '',
        /lark-cli exited with code 2/,
      )

      // A failed status read is a readable alert in both languages.
      outcome = 'read-error'
      await click(reloadButton())
      const readError = section().querySelector('[data-controller-feishu-binding-read-error]')
      assert.ok(readError)
      assert.equal(readError.getAttribute('role'), 'alert')
      assert.match(readError.textContent ?? '', /Could not read the Feishu channel binding/)
      assert.match(readError.textContent ?? '', /binding-status-failed/)
      await rerender(boardTranslator(messages.zh))
      assert.match(
        section().querySelector('[data-controller-feishu-binding-read-error]')?.textContent ?? '',
        /读取飞书通道绑定失败/,
      )
      assert.match(
        section().querySelector('[data-controller-feishu-binding-read-error]')?.textContent ?? '',
        /binding-status-failed/,
      )

      // Reloading after the Host recovers clears the error and shows the state again.
      outcome = 'no-candidates'
      await click(reloadButton())
      assert.equal(section().querySelector('[data-controller-feishu-binding-read-error]'), null)
      assert.equal(noCandidates(), messages.zh['feishuBinding.noCandidates'])
      // Four status reads (mount, candidates error, read error, recovery) all
      // used the route; none of them reached the session command.
      assert.equal(
        reads.filter(url => url.searchParams.get('action') === 'controller-feishu-binding-status').length,
        4,
        'every status read goes through the read-only route',
      )
    },
    { onCommand, onRead },
  )
})

test('the controller Feishu channel section shows a bind or unbind refusal verbatim in zh and en and keeps the current binding', async () => {
  const candidates: BindingTestCandidate[] = [
    { chatId: 'oc_one', name: 'Owner chat' },
    { chatId: 'oc_two', name: 'Second chat' },
  ]
  const bindFailure = 'candidate-not-found: chatId "oc_two" is not an owner p2p chat of the dedicated bot.'
  const unbindFailure = 'binding-unbind-failed: the Host could not persist the unbound marker.'
  const bindingRequests: Record<string, unknown>[] = []
  const onRead = (url: URL): { value: unknown } | undefined => (
    url.searchParams.get('action') === 'controller-feishu-binding-status'
      ? { value: bindingTestStatus({ state: 'bound', chatId: 'oc_one', candidates }) }
      : undefined
  )
  const onCommand = (request: Record<string, unknown>): TicketBoardCommandOutcome | undefined => {
    if (request.action === 'controller-feishu-binding-status') {
      return { error: 'the controller Feishu binding status read must use the read-only route' }
    }
    if (request.action === 'controller-feishu-binding-bind') {
      bindingRequests.push(request)
      return { error: bindFailure }
    }
    if (request.action === 'controller-feishu-binding-unbind') {
      bindingRequests.push(request)
      return { error: unbindFailure }
    }
    return undefined
  }

  await withTicketBoard(
    'controller',
    [boardWorkspace('/w/board', 'Board', [boardFeature('demo', [])])],
    async ({ container, messages, rerender }) => {
      const section = (): HTMLElement => {
        const node = container.querySelector<HTMLElement>('[data-controller-feishu-binding]')
        assert.ok(node, 'the controller panel renders the Feishu channel section')
        return node
      }
      const writeError = (): Element | null => section().querySelector('[data-controller-feishu-binding-write-error]')
      const submit = (): HTMLButtonElement => {
        const button = section().querySelector<HTMLButtonElement>('[data-controller-feishu-binding-submit]')
        assert.ok(button)
        return button
      }

      await act(async () => {
        section().querySelector<HTMLInputElement>(
          '[data-controller-feishu-binding-candidate="oc_two"] input[type="radio"]',
        )?.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true }))
      })
      await settle()

      await click(submit())
      assert.deepEqual(bindingRequests.at(-1), {
        action: 'controller-feishu-binding-bind',
        chatId: 'oc_two',
      })
      assert.ok(writeError(), 'a bind refusal renders')
      assert.equal(writeError()?.getAttribute('role'), 'alert')
      assert.match(writeError()?.textContent ?? '', /修改飞书通道绑定失败/)
      assert.match(writeError()?.textContent ?? '', /candidate-not-found: chatId "oc_two"/)
      // The failed write keeps the previous status and offers the control again.
      assert.match(section().querySelector('[data-controller-feishu-binding-chat-id]')?.textContent ?? '', /oc_one/)
      assert.equal(section().querySelector('[data-controller-feishu-binding-notice]'), null)
      assert.equal(submit().disabled, false)
      assert.equal(section().querySelector('[data-controller-feishu-binding-read-error]'), null)
      await rerender(boardTranslator(messages.en))
      assert.match(writeError()?.textContent ?? '', /Could not change the Feishu channel binding/)
      assert.match(writeError()?.textContent ?? '', /candidate-not-found: chatId "oc_two"/)

      const unbindButton = section().querySelector<HTMLButtonElement>('[data-controller-feishu-binding-unbind]')
      assert.ok(unbindButton)
      await click(unbindButton)
      assert.deepEqual(bindingRequests.at(-1), { action: 'controller-feishu-binding-unbind' })
      assert.match(writeError()?.textContent ?? '', /binding-unbind-failed/)
      assert.match(section().querySelector('[data-controller-feishu-binding-chat-id]')?.textContent ?? '', /oc_one/)
      await rerender(boardTranslator(messages.zh))
      assert.match(writeError()?.textContent ?? '', /修改飞书通道绑定失败/)
      assert.match(writeError()?.textContent ?? '', /binding-unbind-failed/)
      assert.match(section().querySelector('[data-controller-feishu-binding-chat-id]')?.textContent ?? '', /oc_one/)
      assert.deepEqual(
        bindingRequests,
        [
          { action: 'controller-feishu-binding-bind', chatId: 'oc_two' },
          { action: 'controller-feishu-binding-unbind' },
        ],
        'only the two refused writes are commands; the status read stays on the route',
      )
    },
    { onCommand, onRead },
  )
})

test('non-controller sessions neither render the Feishu channel section nor send a binding read', async () => {
  for (const role of ['domain-lead', 'orchestrator', 'worker', 'other'] as const) {
    await withTicketBoard(
      role,
      [boardWorkspace('/w/board', 'Board', [boardFeature('demo', [])])],
      async ({ container, requests, reads }) => {
        assert.equal(
          container.querySelector('[data-controller-feishu-binding]'),
          null,
          `${role} renders no Feishu channel section`,
        )
        assert.equal(
          requests.some(request => String(request.action).startsWith('controller-feishu-binding-')),
          false,
          `${role} sends no controller-feishu-binding request`,
        )
        assert.equal(
          reads.some(url => url.searchParams.get('action') === 'controller-feishu-binding-status'),
          false,
          `${role} sends no controller-feishu-binding-status read-route call either`,
        )
      },
    )
  }
})

test('the WorkspaceRequest union types the three binding actions and chatId; only the status read is on the read route', () => {
  const requests: WorkspaceRequest[] = [
    { action: 'controller-feishu-binding-status' },
    { action: 'controller-feishu-binding-bind', chatId: 'oc_one' },
    { action: 'controller-feishu-binding-unbind' },
  ]
  assert.equal(requests[1]?.chatId, 'oc_one')
  const readActions: readonly string[] = WORKSPACE_PANEL_READ_ACTIONS
  // controller-feishu-channel/15: the status read joined the read-only route,
  // so opening the panel no longer needs a `superagent-workspace` command. The
  // bind / unbind writes stay on the command bridge, and the route accepts no
  // write action.
  assert.equal(
    readActions.includes('controller-feishu-binding-status'),
    true,
    'controller-feishu-binding-status is a read-only route action',
  )
  for (const writeAction of requests.slice(1).map(request => request.action)) {
    assert.equal(
      readActions.includes(writeAction),
      false,
      `${writeAction} is a write action; bind / unbind use the superagent-workspace command bridge only`,
    )
  }
})
