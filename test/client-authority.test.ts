import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import type { PortfolioAuthorityFeatureOption } from '../src/client/api.js'
import type { WorkspacePanelAuthoritySummary } from '../src/panel-read-contract.js'

const require = createRequire(import.meta.url)

interface Registration {
  spec: { name: string; key?: string; id?: string }
  component: React.ComponentType<Record<string, unknown>>
}

interface ClientModule {
  name: string
  inject: readonly string[]
  apply(ctx: unknown): void
  messages: { en: Record<string, string>; zh: Record<string, string> }
}

interface AuthorityRecord {
  id: string
  scope:
    | { kind: 'all' }
    | { kind: 'selected'; items: Array<{ workspace: string; feature: string }> }
  grantedBy: string
  grantedAt: string
  updatedAt: string
  status: 'active' | 'revoked'
  revokedAt?: string
  revokedBy?: string
  revokeReason?: string
}

interface AuthorityRequest {
  action: 'status' | 'options' | 'grant' | 'revoke'
  scope?: AuthorityRecord['scope']
  reason?: string
}

type PanelRole = 'controller' | 'domain-lead' | 'other'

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
    if (element instanceof globalThis.HTMLInputElement) {
      element.click()
    } else {
      element.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true }))
    }
  })
  await settle()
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

interface AuthorityHarness {
  requests: AuthorityRequest[]
  record: () => AuthorityRecord | undefined
  authorityRun: (sessionId: string | undefined, request: AuthorityRequest) => Promise<unknown>
  statusValue: () => unknown
  optionsValue: () => unknown
  workspaceOption: (root: string) => { root: string; title: string; features: string[]; featureStates?: PortfolioAuthorityFeatureOption[] } | undefined
}

function createAuthorityHarness(options: {
  initial?: AuthorityRecord
  workspaces?: Array<{ root: string; title: string; features: string[]; featureStates?: PortfolioAuthorityFeatureOption[] }>
} = {}): AuthorityHarness {
  let record = options.initial === undefined ? undefined : structuredClone(options.initial)
  const requests: AuthorityRequest[] = []
  const workspaces = options.workspaces ?? [
    { root: '/w/one', title: 'One', features: ['alpha', 'beta'] },
    { root: '/w/two', title: 'Two', features: ['gamma'] },
  ]
  const statusValue = (): unknown => ({
    ...(record === undefined ? {} : { authority: record }),
    openDecisions: ['command name', 'scope UI', 'granter'],
    message: record === undefined ? 'no authority' : 'authority',
  })
  const optionsValue = (): unknown => ({ workspaces, message: 'options' })
  const authorityRun = async (
    _sessionId: string | undefined,
    request: AuthorityRequest,
  ): Promise<unknown> => {
    requests.push(structuredClone(request))
    if (request.action === 'status') return statusValue()
    if (request.action === 'options') return optionsValue()
    if (request.action === 'grant') {
      record = {
        id: 'authority-1',
        scope: request.scope ?? { kind: 'all' },
        grantedBy: 'human',
        grantedAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z',
        status: 'active',
      }
      return { status: 'granted', authority: record, message: 'granted' }
    }
    if (record === undefined) return { status: 'none', message: 'nothing to revoke' }
    record = {
      ...record,
      status: 'revoked',
      revokedAt: '2026-12-18T01:00:00.000Z',
      revokedBy: 'human',
      updatedAt: '2026-12-18T01:00:00.000Z',
    }
    return { status: 'revoked', authority: record, message: 'revoked' }
  }
  return {
    requests,
    record: () => record,
    authorityRun,
    statusValue,
    optionsValue,
    workspaceOption: root => workspaces.find(workspace => workspace.root === root),
  }
}

/** The read-only summary the real Host projects onto one Domain Lead Workspace. */
function summarizeForDomainLead(
  record: AuthorityRecord | undefined,
  workspace: { root: string; features: string[] },
): WorkspacePanelAuthoritySummary {
  if (record === undefined || record.status !== 'active') return { inScope: false, features: [] }
  if (record.scope.kind === 'all') {
    return {
      inScope: true,
      features: [...workspace.features],
      scope: 'all',
      grantedBy: record.grantedBy,
      grantedAt: record.grantedAt,
    }
  }
  const features = [...new Set(record.scope.items
    .filter(item => item.workspace === workspace.root)
    .map(item => item.feature))]
  if (features.length === 0) return { inScope: false, features: [] }
  return {
    inScope: true,
    features,
    scope: 'selected',
    grantedBy: record.grantedBy,
    grantedAt: record.grantedAt,
  }
}

interface PanelOptions {
  t?: (key: string, params?: Record<string, string | number>) => string
  /** Role the overview read reports for session-1; defaults to controller. */
  role?: PanelRole
  /** Workspace summaries the overview read returns. */
  overviewWorkspaces?: unknown[]
  /** Workspace the Domain Lead's own option is scoped to. */
  domainWorkspaceRoot?: string
  /**
   * The Domain Lead read's `summary` field. By default the fake Host derives
   * the same read-only summary as the real one from the harness record; pass
   * a value to override it, or `'omit'` to simulate an older Host that does
   * not send a summary at all.
   */
  domainLeadSummary?: WorkspacePanelAuthoritySummary | 'omit'
}

async function withPanel(
  harness: AuthorityHarness,
  options: PanelOptions = {},
  run: (context: {
    container: HTMLElement
    requests: AuthorityRequest[]
    reads: ReadCall[]
    harness: AuthorityHarness
  }) => Promise<void>,
) {
  const role: PanelRole = options.role ?? 'controller'
  const reads: ReadCall[] = []
  const fetch: FakeFetch = async (input) => {
    const url = new URL(input)
    const action = url.searchParams.get('action') ?? ''
    // Only the authority read matters here; the other reads fall back to the
    // command mock below, exactly as a base-only Host would.
    if (action !== 'authority') return { ok: false, status: 404, text: async () => '' }
    reads.push({ action, sessionId: url.searchParams.get('sessionId') ?? '' })
    if (role === 'controller') {
      return jsonResponse({
        role: 'controller',
        status: harness.statusValue(),
        options: harness.optionsValue(),
      })
    }
    if (role === 'domain-lead') {
      const workspace = harness.workspaceOption(options.domainWorkspaceRoot ?? '/w/one')
      const summary = options.domainLeadSummary === 'omit' || workspace === undefined
        ? undefined
        : options.domainLeadSummary ?? summarizeForDomainLead(harness.record(), workspace)
      return jsonResponse({
        role: 'domain-lead',
        ...(workspace === undefined ? {} : { workspace }),
        ...(summary === undefined ? {} : { summary }),
      })
    }
    return jsonResponse({ role: 'other' })
  }
  const mod = loadClient({ fetch })
  const registrations: Registration[] = []
  const commandSuccess = (value: unknown) => ({
    ok: true,
    value: { commandId: 'cmd-test', result: { kind: 'success', text: JSON.stringify(value) } },
  })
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
        async execute(agentId: string, line: string) {
          const AUTHORITY_PREFIX = '/superagent-authority '
          if (line.startsWith(AUTHORITY_PREFIX)) {
            const request = JSON.parse(line.slice(AUTHORITY_PREFIX.length)) as AuthorityRequest
            return commandSuccess(await harness.authorityRun(agentId, request))
          }
          const WORKSPACE_PREFIX = '/superagent-workspace '
          if (line.startsWith(WORKSPACE_PREFIX)) {
            const request = JSON.parse(line.slice(WORKSPACE_PREFIX.length)) as { action?: string }
            if (request.action === 'overview') {
              return commandSuccess({
                workspaces: options.overviewWorkspaces ?? [],
                init: { found: false },
                role,
              })
            }
            return commandSuccess({})
          }
          return commandSuccess({})
        },
      },
    },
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
    await run({ container, requests: harness.requests, reads, harness })
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    restore()
  }
}

function authoritySection(container: HTMLElement): HTMLElement {
  const section = container.querySelector<HTMLElement>('[data-authority]')
  assert.ok(section, 'the panel renders a run-authority section')
  return section
}

test('the panel selects a (workspace, feature) pair, grants it, and shows the resulting scope', async () => {
  const harness = createAuthorityHarness()
  await withPanel(harness, {}, async ({ container, requests }) => {
    const section = authoritySection(container)
    assert.match(section.textContent ?? '', /No run authority is recorded/u)

    const selectedRadio = section.querySelector<HTMLInputElement>('input[type="radio"][value="selected"]')
    assert.ok(selectedRadio, 'the panel offers a selected-pairs scope')
    await click(selectedRadio)

    const alpha = section.querySelector<HTMLInputElement>('[data-authority-feature="alpha"]')
    assert.ok(alpha, 'the panel lists the alpha feature as a checkbox')
    await click(alpha)
    assert.equal(alpha.checked, true, 'the pair can be checked')

    const grantButton = section.querySelector<HTMLButtonElement>('[data-authority-grant]')
    assert.ok(grantButton, 'the panel has a grant button')
    await click(grantButton)

    const grantRequest = requests.find(request => request.action === 'grant')
    assert.ok(grantRequest, 'the grant request reached the Host command')
    assert.deepEqual(grantRequest.scope, {
      kind: 'selected',
      items: [{ workspace: '/w/one', feature: 'alpha' }],
    })

    const status = section.querySelector<HTMLElement>('[data-authority-status]')
    assert.ok(status)
    assert.match(status.textContent ?? '', /Active/u)
    assert.match(status.textContent ?? '', /\/w\/one · alpha/u)
    assert.equal(status.getAttribute('data-authority-state'), 'active')
    assert.match(section.textContent ?? '', /Granted the run authority/u)
  })
})

test('the panel shows a scope chosen by the human command and revokes the active authority', async () => {
  const initial: AuthorityRecord = {
    id: 'authority-command',
    scope: { kind: 'selected', items: [{ workspace: '/w/two', feature: 'gamma' }] },
    grantedBy: 'human',
    grantedAt: '2026-12-17T20:00:00.000Z',
    updatedAt: '2026-12-17T20:00:00.000Z',
    status: 'active',
  }
  const harness = createAuthorityHarness({ initial })
  await withPanel(harness, {}, async ({ container, requests }) => {
    const section = authoritySection(container)
    const status = section.querySelector<HTMLElement>('[data-authority-status]')
    assert.ok(status)
    assert.match(status.textContent ?? '', /Active/u)
    assert.match(status.textContent ?? '', /\/w\/two · gamma/u, 'the command-selected scope is visible in the panel')

    // The form is initialized from the record, so the selected pair is checked.
    const selectedRadio = section.querySelector<HTMLInputElement>('input[type="radio"][value="selected"]')
    assert.equal(selectedRadio?.checked, true)
    const gamma = section.querySelector<HTMLInputElement>('[data-authority-feature="gamma"]')
    assert.equal(gamma?.checked, true)

    const revokeButton = section.querySelector<HTMLButtonElement>('[data-authority-revoke]')
    assert.ok(revokeButton, 'the panel has a revoke button')
    assert.equal(revokeButton.disabled, false)
    await click(revokeButton)

    assert.deepEqual(requests.find(request => request.action === 'revoke'), { action: 'revoke' })
    const after = section.querySelector<HTMLElement>('[data-authority-status]')
    assert.equal(after?.getAttribute('data-authority-state'), 'revoked')
    assert.match(after?.textContent ?? '', /Revoked/u)
    assert.match(after?.textContent ?? '', /only new starts are blocked/u)
    assert.equal(revokeButton.disabled, true, 'a revoked authority cannot be revoked again from the panel')
  })
})

test('a completed pair already in the authority scope shows a kept-in-scope badge and stays in the next grant', async () => {
  const states: PortfolioAuthorityFeatureOption[] = [
    {
      name: 'done-one',
      hasSpec: true,
      stage: 'done',
      flags: [],
      counts: { total: 2, done: 2, blocked: 0, ready: 0 },
    },
    {
      name: 'alpha',
      hasSpec: true,
      stage: 'ready',
      flags: [],
      counts: { total: 1, done: 0, blocked: 0, ready: 1 },
    },
  ]
  const initial: AuthorityRecord = {
    id: 'authority-done',
    scope: { kind: 'selected', items: [{ workspace: '/w/one', feature: 'done-one' }] },
    grantedBy: 'human',
    grantedAt: '2026-12-17T20:00:00.000Z',
    updatedAt: '2026-12-17T20:00:00.000Z',
    status: 'active',
  }
  const harness = createAuthorityHarness({
    initial,
    workspaces: [{ root: '/w/one', title: 'One', features: ['done-one', 'alpha'], featureStates: states }],
  })
  await withPanel(harness, {}, async ({ container, requests }) => {
    const section = authoritySection(container)
    const selectedRadio = section.querySelector<HTMLInputElement>('input[type="radio"][value="selected"]')
    assert.equal(selectedRadio?.checked, true)

    const details = section.querySelector<HTMLDetailsElement>('[data-authority-feature-completed]')
    assert.ok(details, 'the completed pair is collapsed into the completed group')
    assert.equal(details.open, false)

    const doneRow = section.querySelector<HTMLElement>('[data-authority-feature-row="done-one"]')
    assert.ok(doneRow, 'the completed pair is listed')
    assert.equal(details.contains(doneRow), true)
    assert.equal(doneRow.querySelector('input'), null, 'the completed pair has no checkbox (not even a disabled one)')
    assert.equal(
      section.querySelector('[data-authority-feature="done-one"]'),
      null,
      'no checkbox is addressed by the completed feature name',
    )
    assert.equal(
      doneRow.querySelector<HTMLElement>('[data-authority-feature-completed-mark]')?.textContent,
      '✓ Completed',
    )

    const kept = doneRow.querySelector<HTMLElement>('[data-authority-feature-in-scope]')
    assert.ok(kept, 'the row discloses that the pair is already in the selected scope')
    assert.equal(kept.textContent, 'Already in the selected scope (kept)')
    assert.equal(kept.tagName, 'SPAN')

    // Clicking the completed row cannot silently drop the existing scope entry.
    await click(doneRow)
    assert.ok(doneRow.querySelector('[data-authority-feature-in-scope]'), 'the scope entry is not cleared by a click')

    const alpha = section.querySelector<HTMLInputElement>('[data-authority-feature="alpha"]')
    assert.ok(alpha, 'the unfinished pair is listed')
    assert.equal(alpha.disabled, false, 'the unfinished pair stays selectable')
    await click(alpha)
    assert.equal(alpha.checked, true)

    const grantButton = section.querySelector<HTMLButtonElement>('[data-authority-grant]')
    assert.ok(grantButton)
    await click(grantButton)
    assert.deepEqual(requests.find(request => request.action === 'grant')?.scope, {
      kind: 'selected',
      items: [
        { workspace: '/w/one', feature: 'done-one' },
        { workspace: '/w/one', feature: 'alpha' },
      ],
    })

    // Reloading the granted record keeps showing the completed pair as kept.
    const doneAfterGrant = section.querySelector<HTMLElement>('[data-authority-feature-row="done-one"]')
    assert.ok(doneAfterGrant)
    assert.equal(doneAfterGrant.querySelector('input'), null)
    assert.ok(doneAfterGrant.querySelector('[data-authority-feature-in-scope]'))
  })
})

test('an empty pair already in the authority scope shows a kept-in-scope badge and stays in the next grant', async () => {
  const states: PortfolioAuthorityFeatureOption[] = [
    {
      name: 'empty-one',
      hasSpec: false,
      stage: 'empty',
      flags: [],
      counts: { total: 0, done: 0, blocked: 0, ready: 0 },
    },
    {
      name: 'alpha',
      hasSpec: true,
      stage: 'ready',
      flags: [],
      counts: { total: 1, done: 0, blocked: 0, ready: 1 },
    },
  ]
  const initial: AuthorityRecord = {
    id: 'authority-empty',
    scope: { kind: 'selected', items: [{ workspace: '/w/one', feature: 'empty-one' }] },
    grantedBy: 'human',
    grantedAt: '2026-12-17T20:00:00.000Z',
    updatedAt: '2026-12-17T20:00:00.000Z',
    status: 'active',
  }
  const harness = createAuthorityHarness({
    initial,
    workspaces: [{ root: '/w/one', title: 'One', features: ['empty-one', 'alpha'], featureStates: states }],
  })
  await withPanel(harness, {}, async ({ container, requests }) => {
    const section = authoritySection(container)
    const selectedRadio = section.querySelector<HTMLInputElement>('input[type="radio"][value="selected"]')
    assert.equal(selectedRadio?.checked, true)

    const details = section.querySelector<HTMLDetailsElement>('[data-authority-feature-empty]')
    assert.ok(details, 'the empty pair is collapsed into the no-spec group')
    assert.equal(details.open, false)

    const emptyRow = section.querySelector<HTMLElement>('[data-authority-feature-row="empty-one"]')
    assert.ok(emptyRow, 'the empty pair is listed')
    assert.equal(details.contains(emptyRow), true)
    assert.equal(emptyRow.querySelector('input'), null, 'the empty pair has no checkbox (not even a disabled one)')
    assert.equal(
      section.querySelector('[data-authority-feature="empty-one"]'),
      null,
      'no checkbox is addressed by the empty feature name',
    )
    assert.equal(emptyRow.querySelector('[data-authority-feature-completed-mark]'), null)
    assert.equal(emptyRow.querySelector<HTMLElement>('[data-authority-feature-stage]')?.textContent, 'empty')

    const kept = emptyRow.querySelector<HTMLElement>('[data-authority-feature-in-scope]')
    assert.ok(kept, 'the row discloses that the pair is already in the selected scope')
    assert.equal(kept.textContent, 'Already in the selected scope (kept)')
    assert.equal(kept.tagName, 'SPAN')

    // Clicking the empty row cannot silently drop the existing scope entry.
    await click(emptyRow)
    assert.ok(emptyRow.querySelector('[data-authority-feature-in-scope]'), 'the scope entry is not cleared by a click')

    const alpha = section.querySelector<HTMLInputElement>('[data-authority-feature="alpha"]')
    assert.ok(alpha, 'the unfinished pair is listed')
    assert.equal(alpha.disabled, false, 'the unfinished pair stays selectable')
    await click(alpha)
    assert.equal(alpha.checked, true)

    const grantButton = section.querySelector<HTMLButtonElement>('[data-authority-grant]')
    assert.ok(grantButton)
    await click(grantButton)
    assert.deepEqual(requests.find(request => request.action === 'grant')?.scope, {
      kind: 'selected',
      items: [
        { workspace: '/w/one', feature: 'empty-one' },
        { workspace: '/w/one', feature: 'alpha' },
      ],
    })

    // Reloading the granted record keeps showing the empty pair as kept.
    const emptyAfterGrant = section.querySelector<HTMLElement>('[data-authority-feature-row="empty-one"]')
    assert.ok(emptyAfterGrant)
    assert.equal(emptyAfterGrant.querySelector('input'), null)
    assert.ok(emptyAfterGrant.querySelector('[data-authority-feature-in-scope]'))
  })
})

test('running and waiting pairs already in the authority scope show a kept-in-scope badge and stay in the next grant', async () => {
  const states: PortfolioAuthorityFeatureOption[] = [
    {
      name: 'running-one',
      hasSpec: true,
      stage: 'running',
      flags: [],
      counts: { total: 1, done: 0, blocked: 0, ready: 0 },
    },
    {
      name: 'waiting-one',
      hasSpec: true,
      stage: 'waiting',
      flags: [],
      counts: { total: 1, done: 1, blocked: 0, ready: 0 },
    },
    {
      name: 'alpha',
      hasSpec: true,
      stage: 'ready',
      flags: [],
      counts: { total: 1, done: 0, blocked: 0, ready: 1 },
    },
  ]
  const initial: AuthorityRecord = {
    id: 'authority-in-progress',
    scope: {
      kind: 'selected',
      items: [
        { workspace: '/w/one', feature: 'running-one' },
        { workspace: '/w/one', feature: 'waiting-one' },
      ],
    },
    grantedBy: 'human',
    grantedAt: '2026-12-17T20:00:00.000Z',
    updatedAt: '2026-12-17T20:00:00.000Z',
    status: 'active',
  }
  const harness = createAuthorityHarness({
    initial,
    workspaces: [{
      root: '/w/one',
      title: 'One',
      features: ['running-one', 'waiting-one', 'alpha'],
      featureStates: states,
    }],
  })
  await withPanel(harness, {}, async ({ container, requests }) => {
    const section = authoritySection(container)
    const selectedRadio = section.querySelector<HTMLInputElement>('input[type="radio"][value="selected"]')
    assert.equal(selectedRadio?.checked, true)

    const details = section.querySelector<HTMLDetailsElement>('[data-authority-feature-in-progress]')
    assert.ok(details, 'the running/waiting pairs are collapsed into the in-progress group')
    assert.equal(details.open, false)

    for (const [feature, stage] of [['running-one', 'running'], ['waiting-one', 'waiting']] as const) {
      const row = section.querySelector<HTMLElement>(`[data-authority-feature-row="${feature}"]`)
      assert.ok(row, `${feature} is listed`)
      assert.equal(details.contains(row), true)
      assert.equal(row.querySelector('input'), null, `${feature} has no checkbox (not even a disabled one)`)
      assert.equal(
        section.querySelector(`[data-authority-feature="${feature}"]`),
        null,
        `no checkbox is addressed by the ${feature} name`,
      )
      assert.equal(
        row.querySelector<HTMLElement>('[data-authority-feature-stage]')?.textContent,
        stage,
      )
      assert.equal(row.querySelector('[data-authority-feature-completed-mark]'), null)

      const kept = row.querySelector<HTMLElement>('[data-authority-feature-in-scope]')
      assert.ok(kept, `${feature} discloses that the pair is already in the selected scope`)
      assert.equal(kept.textContent, 'Already in the selected scope (kept)')
      assert.equal(kept.tagName, 'SPAN')

      // Clicking the row cannot silently drop the existing scope entry.
      await click(row)
      assert.ok(
        row.querySelector('[data-authority-feature-in-scope]'),
        `${feature} scope entry is not cleared by a click`,
      )
    }

    const alpha = section.querySelector<HTMLInputElement>('[data-authority-feature="alpha"]')
    assert.ok(alpha, 'the ready pair is listed')
    assert.equal(alpha.disabled, false, 'the ready pair stays selectable')
    await click(alpha)
    assert.equal(alpha.checked, true)

    const grantButton = section.querySelector<HTMLButtonElement>('[data-authority-grant]')
    assert.ok(grantButton)
    await click(grantButton)
    assert.deepEqual(requests.find(request => request.action === 'grant')?.scope, {
      kind: 'selected',
      items: [
        { workspace: '/w/one', feature: 'running-one' },
        { workspace: '/w/one', feature: 'waiting-one' },
        { workspace: '/w/one', feature: 'alpha' },
      ],
    })

    // Reloading the granted record keeps showing both in-progress pairs as kept.
    for (const feature of ['running-one', 'waiting-one'] as const) {
      const after = section.querySelector<HTMLElement>(`[data-authority-feature-row="${feature}"]`)
      assert.ok(after)
      assert.equal(after.querySelector('input'), null)
      assert.ok(after.querySelector('[data-authority-feature-in-scope]'))
    }
  })
})

test('the panel grants an all-features scope without requiring a selected pair', async () => {
  const harness = createAuthorityHarness()
  await withPanel(harness, {}, async ({ container, requests }) => {
    const section = authoritySection(container)
    const grantButton = section.querySelector<HTMLButtonElement>('[data-authority-grant]')
    assert.ok(grantButton)
    await click(grantButton)
    const grantRequest = requests.find(request => request.action === 'grant')
    assert.deepEqual(grantRequest?.scope, { kind: 'all' })
    assert.match(section.querySelector<HTMLElement>('[data-authority-status]')?.textContent ?? '', /all features/u)
  })
})

test('the run-authority panel text follows the Client zh and en dictionaries', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  const en = translator(mod.messages.en)
  await withPanel(createAuthorityHarness(), { t: zh }, async ({ container }) => {
    const section = authoritySection(container)
    assert.match(section.textContent ?? '', /总控 run 权限/u)
    assert.match(section.textContent ?? '', /授予 run 权限/u)
    assert.match(section.textContent ?? '', /撤销 run 权限/u)
    assert.match(section.textContent ?? '', /spec 仍把最终命令名/u)
  })
  await withPanel(createAuthorityHarness(), { t: en }, async ({ container }) => {
    const section = authoritySection(container)
    assert.match(section.textContent ?? '', /Portfolio Controller run authority/u)
    assert.match(section.textContent ?? '', /Grant run authority/u)
    assert.match(section.textContent ?? '', /Revoke run authority/u)
    assert.match(section.textContent ?? '', /still leaves the final command name/u)
  })
})

test('the controller session reads status and options through the read route, not the command', async () => {
  const harness = createAuthorityHarness()
  await withPanel(harness, { role: 'controller' }, async ({ container, requests, reads }) => {
    const section = authoritySection(container)
    assert.match(section.textContent ?? '', /No run authority is recorded/u)
    assert.deepEqual(reads, [{ action: 'authority', sessionId: 'session-1' }])
    assert.equal(requests.length, 0, 'the panel wrote no status or options command into the timeline')
    assert.equal(container.querySelector('[data-authority-summary]'), null, 'the controller never sees the Domain Lead summary')
  })
})

/** The two Workspace overview rows the Domain Lead tests bind Session 1 to /w/one. */
function domainLeadOverviewWorkspaces(): unknown[] {
  return [
    {
      root: '/w/one',
      title: 'One',
      initEligible: false,
      origin: 'imported',
      planningSessionId: 'session-1',
      registered: true,
    },
    {
      root: '/w/two',
      title: 'Two',
      initEligible: false,
      origin: 'imported',
      planningSessionId: 'another-lead',
      registered: true,
    },
  ]
}

function activeSelectedRecord(items: Array<{ workspace: string; feature: string }>): AuthorityRecord {
  return {
    id: 'authority-lead',
    scope: { kind: 'selected', items },
    grantedBy: 'human',
    grantedAt: '2026-12-20T03:00:00.000Z',
    updatedAt: '2026-12-20T03:00:00.000Z',
    status: 'active',
  }
}

test('the Domain Lead sees a read-only run-authority summary for only its own Workspace features', async () => {
  const harness = createAuthorityHarness({
    initial: activeSelectedRecord([
      { workspace: '/w/one', feature: 'alpha' },
      { workspace: '/w/two', feature: 'gamma' },
    ]),
  })
  await withPanel(harness, {
    role: 'domain-lead',
    domainWorkspaceRoot: '/w/one',
    overviewWorkspaces: domainLeadOverviewWorkspaces(),
  }, async ({ container, requests, reads }) => {
    const summary = container.querySelector<HTMLElement>('[data-authority-summary]')
    assert.ok(summary, 'the Domain Lead sees the read-only run-authority summary')
    assert.equal(summary.getAttribute('data-authority-summary-state'), 'in-scope')
    assert.equal(summary.getAttribute('data-authority-summary-workspace'), '/w/one')
    const line = summary.querySelector<HTMLElement>('[data-authority-summary-line]')
    assert.ok(line)
    assert.match(line.textContent ?? '', /scope selected/u)
    assert.match(line.textContent ?? '', /alpha/u)
    assert.match(line.textContent ?? '', /human/u)
    assert.match(line.textContent ?? '', /2026-12-20T03:00:00\.000Z/u)
    assert.equal(line.textContent?.includes('beta'), false, 'an ungranted feature of this Workspace is not listed as authorised')
    assert.equal(summary.textContent?.includes('gamma'), false, 'another Workspace feature is never shown')
    assert.equal(summary.textContent?.includes('/w/two'), false, 'another Workspace is never named')
    assert.equal(summary.querySelectorAll('input, button, [role="button"]').length, 0, 'the summary has no control')
    assert.equal(container.querySelector('[data-authority]'), null, 'the controller authority block is not shown')
    assert.equal(container.querySelector('[data-authority-grant]'), null, 'no grant control')
    assert.equal(container.querySelector('[data-authority-revoke]'), null, 'no revoke control')
    assert.deepEqual(reads, [{ action: 'authority', sessionId: 'session-1' }], 'the summary comes from the read route only')
    assert.equal(requests.length, 0, 'the Domain Lead summary writes no authority command')
  })
})

test('the Domain Lead summary names every own Workspace feature for an all-features scope', async () => {
  const harness = createAuthorityHarness({
    initial: {
      ...activeSelectedRecord([]),
      scope: { kind: 'all' },
    },
  })
  await withPanel(harness, {
    role: 'domain-lead',
    domainWorkspaceRoot: '/w/one',
    overviewWorkspaces: domainLeadOverviewWorkspaces(),
  }, async ({ container }) => {
    const summary = container.querySelector<HTMLElement>('[data-authority-summary]')
    assert.ok(summary)
    assert.equal(summary.getAttribute('data-authority-summary-state'), 'in-scope')
    const line = summary.querySelector<HTMLElement>('[data-authority-summary-line]')
    assert.ok(line)
    assert.match(line.textContent ?? '', /scope all/u)
    assert.match(line.textContent ?? '', /alpha/u)
    assert.match(line.textContent ?? '', /beta/u)
    assert.equal(summary.textContent?.includes('gamma'), false, 'another Workspace feature is never shown')
  })
})

test('the Domain Lead summary says in zh when no feature of its Workspace is in the run-authority scope', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  await withPanel(createAuthorityHarness(), {
    role: 'domain-lead',
    domainWorkspaceRoot: '/w/one',
    overviewWorkspaces: domainLeadOverviewWorkspaces(),
    t: zh,
  }, async ({ container, requests, reads }) => {
    const summary = container.querySelector<HTMLElement>('[data-authority-summary]')
    assert.ok(summary, 'the Domain Lead sees the read-only run-authority summary')
    assert.equal(summary.getAttribute('data-authority-summary-state'), 'none')
    assert.equal(
      summary.querySelector<HTMLElement>('[data-authority-summary-line]')?.textContent,
      '本 Workspace 当前没有 feature 在 run 权限范围内。',
    )
    assert.equal(summary.querySelectorAll('input, button, [role="button"]').length, 0, 'the summary has no control')
    assert.deepEqual(reads, [{ action: 'authority', sessionId: 'session-1' }])
    assert.equal(requests.length, 0, 'the Domain Lead summary writes no authority command')
  })
})

test('the Domain Lead summary is out of scope for a revoked or other-Workspace-only authority', async () => {
  const revoked = createAuthorityHarness({
    initial: {
      ...activeSelectedRecord([{ workspace: '/w/one', feature: 'alpha' }]),
      status: 'revoked',
      revokedAt: '2026-12-20T04:00:00.000Z',
      revokedBy: 'human',
    },
  })
  await withPanel(revoked, {
    role: 'domain-lead',
    domainWorkspaceRoot: '/w/one',
    overviewWorkspaces: domainLeadOverviewWorkspaces(),
  }, async ({ container }) => {
    const summary = container.querySelector<HTMLElement>('[data-authority-summary]')
    assert.ok(summary)
    assert.equal(summary.getAttribute('data-authority-summary-state'), 'none', 'a revoked authority covers no feature')
    assert.match(
      summary.querySelector<HTMLElement>('[data-authority-summary-line]')?.textContent ?? '',
      /No feature of this Workspace is currently in the run-authority scope/u,
    )
  })

  const otherWorkspaceOnly = createAuthorityHarness({
    initial: activeSelectedRecord([{ workspace: '/w/two', feature: 'gamma' }]),
  })
  await withPanel(otherWorkspaceOnly, {
    role: 'domain-lead',
    domainWorkspaceRoot: '/w/one',
    overviewWorkspaces: domainLeadOverviewWorkspaces(),
  }, async ({ container }) => {
    const summary = container.querySelector<HTMLElement>('[data-authority-summary]')
    assert.ok(summary)
    assert.equal(summary.getAttribute('data-authority-summary-state'), 'none')
    assert.equal(summary.textContent?.includes('gamma'), false, 'another Workspace feature is never shown')
    assert.equal(summary.textContent?.includes('alpha'), false, 'no own feature is authorised by that scope')
  })
})

test('an older Host without a Domain Lead summary keeps the requirement block and renders no summary', async () => {
  await withPanel(createAuthorityHarness(), {
    role: 'domain-lead',
    domainWorkspaceRoot: '/w/one',
    overviewWorkspaces: domainLeadOverviewWorkspaces(),
    domainLeadSummary: 'omit',
  }, async ({ container }) => {
    assert.equal(container.querySelector('[data-authority-summary]'), null)
    const requirement = container.querySelector<HTMLElement>('[data-run-requirement]')
    assert.ok(requirement, 'the Domain Lead requirement block still renders')
    assert.match(requirement.textContent ?? '', /alpha/u)
  })
})

test('the Domain Lead session sees only its own requirements and never the global authority block', async () => {
  const workspaces = [
    { root: '/w/one', title: 'One', features: ['alpha', 'beta'] },
    { root: '/w/two', title: 'Two', features: ['gamma'] },
  ]
  const harness = createAuthorityHarness({ workspaces })
  await withPanel(harness, {
    role: 'domain-lead',
    domainWorkspaceRoot: '/w/one',
    overviewWorkspaces: [
      {
        root: '/w/one',
        title: 'One',
        initEligible: false,
        origin: 'imported',
        planningSessionId: 'session-1',
        registered: true,
      },
      {
        root: '/w/two',
        title: 'Two',
        initEligible: false,
        origin: 'imported',
        planningSessionId: 'another-lead',
        registered: true,
      },
    ],
  }, async ({ container, requests, reads }) => {
    assert.equal(container.querySelector('[data-authority]'), null, 'no global authority block')
    assert.equal(container.querySelector('[data-authority-grant]'), null, 'no grant control')
    assert.equal(container.querySelector('[data-authority-revoke]'), null, 'no revoke control')
    assert.equal(container.querySelector('[data-authority-options]'), null, 'no global scope options')
    assert.equal(container.querySelector('[data-authority-status]'), null, 'no global authority status')

    const requirement = container.querySelector<HTMLElement>('[data-run-requirement]')
    assert.ok(requirement, 'the Domain Lead still sees its own Workspace requirements')
    assert.equal(requirement.getAttribute('data-run-requirement-workspace'), '/w/one')
    assert.match(requirement.textContent ?? '', /alpha/u)
    assert.match(requirement.textContent ?? '', /beta/u)
    assert.equal(requirement.textContent?.includes('gamma'), false, 'another Workspace is out of this scope')
    assert.equal(requirement.textContent?.includes('/w/two'), false, 'another Workspace is out of this scope')

    assert.deepEqual(reads, [{ action: 'authority', sessionId: 'session-1' }], 'only the scoped read route is used')
    assert.equal(requests.length, 0, 'the Domain Lead panel wrote no authority command')
  })
})

test('an ordinary session neither displays nor reads authority', async () => {
  const harness = createAuthorityHarness()
  await withPanel(harness, { role: 'other' }, async ({ container, requests, reads }) => {
    assert.equal(container.querySelector('[data-authority]'), null, 'no authority block')
    assert.equal(container.querySelector('[data-run-requirement]'), null, 'no Domain Lead requirement block')
    assert.equal(reads.length, 0, 'the ordinary session never requests the authority read')
    assert.equal(requests.length, 0, 'the ordinary session never sends an authority command')
  })
})
