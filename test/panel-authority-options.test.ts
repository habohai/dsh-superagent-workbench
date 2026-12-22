import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { readPortfolioAuthorityOptions } from '../src/client/api.js'
import type { PortfolioAuthorityFeatureOption } from '../src/client/api.js'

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
}

interface AuthorityRequest {
  action: 'status' | 'options' | 'grant' | 'revoke'
  scope?: AuthorityRecord['scope']
}

interface FakeResponse {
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

interface WorkspaceOption {
  root: string
  title: string
  features: string[]
  featureStates?: PortfolioAuthorityFeatureOption[]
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
  assert.ok(factory, 'the module loader factory is registered')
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
  authorityRun: (sessionId: string | undefined, request: AuthorityRequest) => Promise<unknown>
  statusValue: () => unknown
  optionsValue: () => unknown
}

function createAuthorityHarness(workspaces: WorkspaceOption[]): AuthorityHarness {
  const requests: AuthorityRequest[] = []
  let record: AuthorityRecord | undefined
  const statusValue = (): unknown => ({
    ...(record === undefined ? {} : { authority: record }),
    openDecisions: [],
    message: record === undefined ? 'no run authority' : 'run authority',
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
        grantedAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:00:00.000Z',
        status: 'active',
      }
      return { status: 'granted', authority: record, message: 'granted' }
    }
    if (record === undefined) return { status: 'none', message: 'nothing to revoke' }
    record = { ...record, status: 'revoked' }
    return { status: 'revoked', authority: record, message: 'revoked' }
  }
  return { requests, authorityRun, statusValue, optionsValue }
}

async function withPanel(
  harness: AuthorityHarness,
  options: { t?: (key: string, params?: Record<string, string | number>) => string },
  run: (context: { container: HTMLElement; requests: AuthorityRequest[] }) => Promise<void>,
) {
  const reads: Array<{ action: string; sessionId: string }> = []
  const fetch: FakeFetch = async (input) => {
    const url = new URL(input)
    const action = url.searchParams.get('action') ?? ''
    if (action !== 'authority') return { ok: false, status: 404, text: async () => '' }
    reads.push({ action, sessionId: url.searchParams.get('sessionId') ?? '' })
    // Every panel in this suite is the controller session.
    return jsonResponse({
      role: 'controller',
      status: harness.statusValue(),
      options: harness.optionsValue(),
    })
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
              return commandSuccess({ workspaces: [], init: { found: false }, role: 'controller' })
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
    await run({ container, requests: harness.requests })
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

async function showSelectedOptions(container: HTMLElement): Promise<HTMLElement> {
  const selected = container.querySelector<HTMLInputElement>('input[type="radio"][value="selected"]')
  assert.ok(selected, 'the panel offers a selected-pairs scope')
  await click(selected)
  return authoritySection(container)
}

function featureRow(container: HTMLElement, feature: string): HTMLElement {
  const row = container.querySelector<HTMLElement>(`[data-authority-feature-row="${feature}"]`)
  assert.ok(row, `feature ${feature} has a row`)
  return row
}

function stageText(row: HTMLElement): string | null {
  return row.querySelector<HTMLElement>('[data-authority-feature-stage]')?.textContent ?? null
}

function flagElements(row: HTMLElement): HTMLElement[] {
  return Array.from(row.querySelectorAll<HTMLElement>('[data-authority-feature-flag]'))
}

function countsText(row: HTMLElement): string | null {
  return row.querySelector<HTMLElement>('[data-authority-feature-counts]')?.textContent ?? null
}

/**
 * Three projected feature rows covering the three flags. The counts are
 * deliberately awkward values: the Client has no ticket list of its own and
 * must print exactly what the projection carried.
 */
const PROJECTED_STATES: PortfolioAuthorityFeatureOption[] = [
  {
    name: 'alpha',
    hasSpec: true,
    stage: 'stalled',
    flags: ['blocked'],
    counts: { total: 5, done: 3, blocked: 2, ready: 0 },
  },
  {
    name: 'beta',
    hasSpec: true,
    stage: 'done',
    flags: ['awaiting-human'],
    counts: { total: 2, done: 2, blocked: 0, ready: 0 },
  },
  {
    name: 'gamma',
    hasSpec: true,
    stage: 'ready',
    flags: ['repair-request'],
    counts: { total: 1, done: 0, blocked: 0, ready: 1 },
  },
]

function projectedHarness(): AuthorityHarness {
  return createAuthorityHarness([{
    root: '/w/one',
    title: 'One',
    features: ['alpha', 'beta', 'gamma'],
    featureStates: PROJECTED_STATES,
  }])
}

/**
 * One feature per projection stage. Completed stages (`done` / `unreviewed`),
 * the in-progress stages (`running` / `waiting`) and the no-spec `empty`
 * stage are folded into their own collapsed, non-interactive groups; only
 * ready / stalled / stopped stay selectable.
 */
const ALL_STAGE_STATES: PortfolioAuthorityFeatureOption[] = [
  {
    name: 'done-one',
    hasSpec: true,
    stage: 'done',
    flags: ['awaiting-human'],
    counts: { total: 2, done: 2, blocked: 0, ready: 0 },
  },
  {
    name: 'ready-one',
    hasSpec: true,
    stage: 'ready',
    flags: [],
    counts: { total: 1, done: 0, blocked: 0, ready: 1 },
  },
  {
    name: 'unreviewed-one',
    hasSpec: true,
    stage: 'unreviewed',
    flags: ['repair-request'],
    counts: { total: 3, done: 3, blocked: 0, ready: 0 },
  },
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
    name: 'stalled-one',
    hasSpec: true,
    stage: 'stalled',
    flags: ['blocked'],
    counts: { total: 2, done: 0, blocked: 1, ready: 0 },
  },
  {
    name: 'stopped-one',
    hasSpec: true,
    stage: 'stopped',
    flags: [],
    counts: { total: 1, done: 0, blocked: 0, ready: 0 },
  },
  {
    name: 'empty-one',
    hasSpec: false,
    stage: 'empty',
    flags: [],
    counts: { total: 0, done: 0, blocked: 0, ready: 0 },
  },
]

const SELECTABLE_STAGES = ['ready-one', 'stalled-one', 'stopped-one']
const IN_PROGRESS_STAGES = ['running-one', 'waiting-one']

function allStagesHarness(): AuthorityHarness {
  return createAuthorityHarness([{
    root: '/w/one',
    title: 'One',
    features: ALL_STAGE_STATES.map(state => state.name),
    featureStates: ALL_STAGE_STATES,
  }])
}

test('readPortfolioAuthorityOptions keeps the projection and accepts an old response without it', () => {
  const options = readPortfolioAuthorityOptions({
    workspaces: [{
      root: '/w/one',
      title: 'One',
      features: ['alpha'],
      featureStates: [PROJECTED_STATES[0]],
    }],
    message: 'options',
  })
  assert.deepEqual(options.workspaces[0]?.featureStates, [PROJECTED_STATES[0]])

  const legacy = readPortfolioAuthorityOptions({
    workspaces: [{ root: '/w/one', title: 'One', features: ['alpha'] }],
    message: 'options',
  })
  assert.deepEqual(legacy.workspaces[0]?.features, ['alpha'])
  assert.equal(legacy.workspaces[0]?.featureStates, undefined)

  // An older Host may omit the Workspace title entirely. It is normalized to
  // '' so the shared short-id formatter shows the root fallback.
  const untitled = readPortfolioAuthorityOptions({
    workspaces: [{ root: '/w/one', features: ['alpha'] }],
    message: 'options',
  })
  assert.equal(untitled.workspaces[0]?.title, '')
  assert.deepEqual(untitled.workspaces[0]?.features, ['alpha'])

  assert.throws(
    () => readPortfolioAuthorityOptions({
      workspaces: [{
        root: '/w/one',
        title: 'One',
        features: ['alpha'],
        featureStates: [{
          name: 'alpha',
          hasSpec: true,
          stage: 'ready',
          flags: [],
          counts: { total: 1, done: 0, blocked: 0 },
        }],
      }],
      message: 'options',
    }),
    /Unexpected response from the run authority option operation/u,
  )
})

test('each authority feature row renders the projected stage, flags and counts verbatim', async () => {
  const harness = projectedHarness()
  await withPanel(harness, {}, async ({ container, requests }) => {
    const section = await showSelectedOptions(container)

    const alpha = featureRow(container, 'alpha')
    assert.match(alpha.textContent ?? '', /alpha/u)
    assert.equal(stageText(alpha), 'stalled')
    assert.equal(
      alpha.querySelector<HTMLElement>('[data-authority-feature-stage]')?.getAttribute('data-authority-feature-stage'),
      'stalled',
    )
    assert.deepEqual(flagElements(alpha).map(element => element.getAttribute('data-authority-feature-flag')), ['blocked'])
    assert.equal(flagElements(alpha)[0]?.textContent, 'blocked')
    assert.equal(countsText(alpha), '3/5 tickets done · 2 blocked · 0 ready')

    const beta = featureRow(container, 'beta')
    assert.equal(stageText(beta), 'done')
    assert.deepEqual(flagElements(beta).map(element => element.getAttribute('data-authority-feature-flag')), ['awaiting-human'])
    assert.equal(flagElements(beta)[0]?.textContent, 'awaiting human')
    assert.equal(countsText(beta), '2/2 tickets done · 0 blocked · 0 ready')

    const gamma = featureRow(container, 'gamma')
    assert.equal(stageText(gamma), 'ready')
    assert.deepEqual(flagElements(gamma).map(element => element.getAttribute('data-authority-feature-flag')), ['repair-request'])
    assert.equal(flagElements(gamma)[0]?.textContent, 'repair request')
    assert.equal(countsText(gamma), '0/1 tickets done · 0 blocked · 1 ready')

    // Checking a row still records the pair by (workspace, feature), with no
    // dependence on the state the row displays.
    const alphaCheckbox = alpha.querySelector<HTMLInputElement>('[data-authority-feature="alpha"]')
    const gammaCheckbox = gamma.querySelector<HTMLInputElement>('[data-authority-feature="gamma"]')
    assert.ok(alphaCheckbox && gammaCheckbox)
    await click(alphaCheckbox)
    await click(gammaCheckbox)
    assert.equal(alphaCheckbox.checked, true)
    assert.equal(gammaCheckbox.checked, true)

    const grantButton = section.querySelector<HTMLButtonElement>('[data-authority-grant]')
    assert.ok(grantButton)
    await click(grantButton)
    assert.deepEqual(requests.find(request => request.action === 'grant')?.scope, {
      kind: 'selected',
      items: [
        { workspace: '/w/one', feature: 'alpha' },
        { workspace: '/w/one', feature: 'gamma' },
      ],
    })
  })
})

test('done and unreviewed rows collapse into a closed Completed group without any checkbox', async () => {
  const harness = allStagesHarness()
  await withPanel(harness, {}, async ({ container, requests }) => {
    const section = await showSelectedOptions(container)

    const details = section.querySelector<HTMLDetailsElement>('[data-authority-feature-completed]')
    assert.ok(details, 'the completed group is rendered')
    assert.equal(details.open, false, 'the completed group is collapsed by default')
    const summary = details.querySelector('summary')
    assert.ok(summary, 'the group has a native expandable summary')
    assert.match(summary.textContent ?? '', /Completed \(2\)/u)
    assert.match(
      details.querySelector<HTMLElement>('[data-authority-feature-completed-note]')?.textContent ?? '',
      /no checkbox/u,
    )

    const done = featureRow(container, 'done-one')
    const unreviewed = featureRow(container, 'unreviewed-one')
    assert.ok(details.contains(done), 'the done row lives inside the completed group')
    assert.ok(details.contains(unreviewed), 'the unreviewed row lives inside the completed group')

    for (const [feature, row] of [['done-one', done], ['unreviewed-one', unreviewed]] as const) {
      // The old disabled empty checkbox looked like an unticked box. A
      // completed row is no longer a control at all.
      assert.equal(row.querySelector('input'), null, `${feature} renders no input, so no checkbox`)
      const mark = row.querySelector<HTMLElement>('[data-authority-feature-completed-mark]')
      assert.ok(mark, `${feature} shows the fixed completed mark`)
      assert.equal(mark.textContent, '✓ Completed')
      assert.equal(mark.tagName, 'SPAN', 'the completed mark is not a checkbox')
      assert.equal(
        row.querySelector('[data-authority-feature-in-scope]'),
        null,
        `${feature} is not in the scope, so there is no kept-in-scope badge`,
      )
      await click(row)
      assert.equal(row.querySelector('input'), null, `${feature} stays non-selectable after a click`)
    }

    // Every selectable stage stays outside the collapsed group and is selectable.
    for (const feature of SELECTABLE_STAGES) {
      const row = featureRow(container, feature)
      assert.equal(details.contains(row), false, `${feature} is not collapsed into the completed group`)
      const checkbox = row.querySelector<HTMLInputElement>('input[type="checkbox"]')
      assert.ok(checkbox, `${feature} renders a checkbox`)
      assert.equal(checkbox.disabled, false, `${feature} stays selectable`)
      assert.equal(checkbox.checked, false)
      await click(checkbox)
      assert.equal(checkbox.checked, true, `${feature} can be checked`)
    }

    // Running / waiting rows stay outside the completed group, in their own
    // collapsed in-progress group, and are not selectable.
    for (const feature of IN_PROGRESS_STAGES) {
      const row = featureRow(container, feature)
      assert.equal(details.contains(row), false, `${feature} is not collapsed into the completed group`)
      assert.equal(row.querySelector('input'), null, `${feature} has no checkbox`)
    }

    // Expanding the group reveals the verbatim projection badges again.
    await click(summary)
    assert.equal(details.open, true, 'the summary expands the completed group')
    assert.equal(details.contains(done), true)
    assert.equal(stageText(done), 'done')
    assert.deepEqual(flagElements(done).map(element => element.getAttribute('data-authority-feature-flag')), ['awaiting-human'])
    assert.equal(countsText(done), '2/2 tickets done · 0 blocked · 0 ready')
    assert.equal(stageText(unreviewed), 'unreviewed')
    assert.deepEqual(flagElements(unreviewed).map(element => element.getAttribute('data-authority-feature-flag')), ['repair-request'])
    assert.equal(countsText(unreviewed), '3/3 tickets done · 0 blocked · 0 ready')

    // The completed pairs never enter the granted scope; no click on them can
    // add them because there is no checkbox to tick.
    const grantButton = section.querySelector<HTMLButtonElement>('[data-authority-grant]')
    assert.ok(grantButton)
    await click(grantButton)
    assert.deepEqual(requests.find(request => request.action === 'grant')?.scope, {
      kind: 'selected',
      items: SELECTABLE_STAGES.map(feature => ({ workspace: '/w/one', feature })),
    })
  })
})

test('empty features fold into a closed No spec group with no checkbox and badge-only rows', async () => {
  const harness = allStagesHarness()
  await withPanel(harness, {}, async ({ container, requests }) => {
    const section = await showSelectedOptions(container)

    const details = section.querySelector<HTMLDetailsElement>('[data-authority-feature-empty]')
    assert.ok(details, 'the no-spec group is rendered')
    assert.equal(details.open, false, 'the no-spec group is collapsed by default')
    const summary = details.querySelector('summary')
    assert.ok(summary, 'the group has a native expandable summary')
    assert.match(summary.textContent ?? '', /No spec \(1\)/u)
    assert.match(
      details.querySelector<HTMLElement>('[data-authority-feature-empty-note]')?.textContent ?? '',
      /no checkbox/u,
    )

    const empty = featureRow(container, 'empty-one')
    assert.ok(details.contains(empty), 'the empty feature lives inside the no-spec group')
    assert.equal(empty.getAttribute('data-authority-feature-empty-row'), 'true')
    // An empty row is not a control at all: no checkbox, no completed mark,
    // only the verbatim stage / flags / counts badges next to the name.
    assert.equal(empty.querySelector('input'), null, 'the empty row renders no input, so no checkbox')
    assert.equal(empty.querySelector('[data-authority-feature-completed-mark]'), null)
    assert.equal(stageText(empty), 'empty')
    assert.equal(countsText(empty), '0/0 tickets done · 0 blocked · 0 ready')
    assert.deepEqual(flagElements(empty), [])
    assert.equal(
      empty.querySelector('[data-authority-feature-in-scope]'),
      null,
      'the empty feature is not in the scope, so there is no kept-in-scope badge',
    )
    await click(empty)
    assert.equal(empty.querySelector('input'), null, 'the empty row stays non-selectable after a click')

    const completed = section.querySelector<HTMLDetailsElement>('[data-authority-feature-completed]')
    assert.ok(completed, 'the completed group is rendered alongside it')
    assert.equal(completed.contains(empty), false, 'the empty feature is not folded into the completed group')

    // Every remaining stage stays outside both groups and is still selectable.
    for (const feature of SELECTABLE_STAGES) {
      const row = featureRow(container, feature)
      assert.equal(details.contains(row), false, `${feature} is not collapsed into the no-spec group`)
      assert.equal(completed.contains(row), false, `${feature} is not collapsed into the completed group`)
      const checkbox = row.querySelector<HTMLInputElement>('input[type="checkbox"]')
      assert.ok(checkbox, `${feature} renders a checkbox`)
      assert.equal(checkbox.disabled, false, `${feature} stays selectable`)
      assert.equal(checkbox.checked, false)
      await click(checkbox)
      assert.equal(checkbox.checked, true, `${feature} can be checked`)
    }

    for (const feature of IN_PROGRESS_STAGES) {
      const row = featureRow(container, feature)
      assert.equal(details.contains(row), false, `${feature} is not collapsed into the no-spec group`)
      assert.equal(row.querySelector('input'), null, `${feature} has no checkbox`)
    }

    await click(summary)
    assert.equal(details.open, true, 'the summary expands the no-spec group')
    assert.equal(stageText(empty), 'empty')
    assert.equal(countsText(empty), '0/0 tickets done · 0 blocked · 0 ready')

    // The empty pair never enters the granted scope; no click can add it
    // because there is no checkbox to tick.
    const grantButton = section.querySelector<HTMLButtonElement>('[data-authority-grant]')
    assert.ok(grantButton)
    await click(grantButton)
    assert.deepEqual(requests.find(request => request.action === 'grant')?.scope, {
      kind: 'selected',
      items: SELECTABLE_STAGES.map(feature => ({ workspace: '/w/one', feature })),
    })
  })
})

test('running and waiting features fold into a closed In progress group with no checkbox and badge-only rows', async () => {
  const harness = allStagesHarness()
  await withPanel(harness, {}, async ({ container, requests }) => {
    const section = await showSelectedOptions(container)

    const details = section.querySelector<HTMLDetailsElement>('[data-authority-feature-in-progress]')
    assert.ok(details, 'the in-progress group is rendered')
    assert.equal(details.open, false, 'the in-progress group is collapsed by default')
    const summary = details.querySelector('summary')
    assert.ok(summary, 'the group has a native expandable summary')
    assert.match(summary.textContent ?? '', /In progress \(2\)/u)
    assert.match(
      details.querySelector<HTMLElement>('[data-authority-feature-in-progress-note]')?.textContent ?? '',
      /no checkbox/u,
    )

    for (const feature of IN_PROGRESS_STAGES) {
      const row = featureRow(container, feature)
      assert.ok(details.contains(row), `${feature} lives inside the in-progress group`)
      assert.equal(row.getAttribute('data-authority-feature-in-progress-row'), 'true')
      // Not a control at all: no checkbox and no extra mark, only the
      // verbatim stage / flags / counts badges next to the name.
      assert.equal(row.querySelector('input'), null, `${feature} renders no input, so no checkbox`)
      assert.equal(row.querySelector('[data-authority-feature-completed-mark]'), null)
      assert.equal(
        section.querySelector(`[data-authority-feature="${feature}"]`),
        null,
        `no checkbox is addressed by the ${feature} name`,
      )
      assert.equal(stageText(row), feature === 'running-one' ? 'running' : 'waiting')
      assert.equal(
        row.querySelector('[data-authority-feature-in-scope]'),
        null,
        `${feature} is not in the scope, so there is no kept-in-scope badge`,
      )
      await click(row)
      assert.equal(row.querySelector('input'), null, `${feature} stays non-selectable after a click`)
    }

    const running = featureRow(container, 'running-one')
    assert.equal(countsText(running), '0/1 tickets done · 0 blocked · 0 ready')
    assert.deepEqual(flagElements(running), [])
    const waiting = featureRow(container, 'waiting-one')
    assert.equal(countsText(waiting), '1/1 tickets done · 0 blocked · 0 ready')
    assert.deepEqual(flagElements(waiting), [])

    const completed = section.querySelector<HTMLDetailsElement>('[data-authority-feature-completed]')
    assert.ok(completed, 'the completed group is rendered alongside it')
    const empty = section.querySelector<HTMLDetailsElement>('[data-authority-feature-empty]')
    assert.ok(empty, 'the no-spec group is rendered alongside it')
    assert.equal(completed.contains(running), false, 'running is not folded into the completed group')
    assert.equal(completed.contains(waiting), false, 'waiting is not folded into the completed group')
    assert.equal(empty.contains(running), false, 'running is not folded into the no-spec group')
    assert.equal(empty.contains(waiting), false, 'waiting is not folded into the no-spec group')

    // Only ready / stalled / stopped stay outside every group and selectable.
    for (const feature of SELECTABLE_STAGES) {
      const row = featureRow(container, feature)
      assert.equal(details.contains(row), false, `${feature} is not collapsed into the in-progress group`)
      assert.equal(completed.contains(row), false, `${feature} is not collapsed into the completed group`)
      assert.equal(empty.contains(row), false, `${feature} is not collapsed into the no-spec group`)
      const checkbox = row.querySelector<HTMLInputElement>('input[type="checkbox"]')
      assert.ok(checkbox, `${feature} renders a checkbox`)
      assert.equal(checkbox.disabled, false, `${feature} stays selectable`)
      assert.equal(checkbox.checked, false)
      await click(checkbox)
      assert.equal(checkbox.checked, true, `${feature} can be checked`)
    }

    await click(summary)
    assert.equal(details.open, true, 'the summary expands the in-progress group')
    assert.equal(stageText(running), 'running')
    assert.equal(stageText(waiting), 'waiting')

    // A click on any running / waiting row cannot add the pair: there is no
    // checkbox to tick, so the granted scope is only the selectable stages.
    const grantButton = section.querySelector<HTMLButtonElement>('[data-authority-grant]')
    assert.ok(grantButton)
    await click(grantButton)
    assert.deepEqual(requests.find(request => request.action === 'grant')?.scope, {
      kind: 'selected',
      items: SELECTABLE_STAGES.map(feature => ({ workspace: '/w/one', feature })),
    })
  })
})

test('an old options response without featureStates shows names only and still grants by pair', async () => {
  const harness = createAuthorityHarness([{
    root: '/w/one',
    title: 'One',
    features: ['alpha', 'beta'],
  }])
  await withPanel(harness, {}, async ({ container, requests }) => {
    const section = await showSelectedOptions(container)
    assert.equal(section.querySelector('[data-authority-error]'), null)

    assert.equal(section.querySelector('[data-authority-feature-completed]'), null, 'no completed group without the projection')

    const alpha = featureRow(container, 'alpha')
    assert.match(alpha.textContent ?? '', /alpha/u)
    assert.equal(alpha.querySelector('[data-authority-feature-stage]'), null)
    assert.equal(alpha.querySelector('[data-authority-feature-flag]'), null)
    assert.equal(alpha.querySelector('[data-authority-feature-counts]'), null)

    const checkbox = alpha.querySelector<HTMLInputElement>('[data-authority-feature="alpha"]')
    assert.ok(checkbox, 'the feature checkbox is still rendered by name')
    assert.equal(checkbox.disabled, false, 'an older Host leaves the row selectable')
    await click(checkbox)
    assert.equal(checkbox.checked, true)

    const grantButton = section.querySelector<HTMLButtonElement>('[data-authority-grant]')
    assert.ok(grantButton)
    await click(grantButton)
    assert.deepEqual(requests.find(request => request.action === 'grant')?.scope, {
      kind: 'selected',
      items: [{ workspace: '/w/one', feature: 'alpha' }],
    })
  })
})

test('the three projected flags and counts follow the Client zh dictionary', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  await withPanel(projectedHarness(), { t: zh }, async ({ container }) => {
    await showSelectedOptions(container)

    const alpha = featureRow(container, 'alpha')
    assert.match(alpha.textContent ?? '', /阻塞/u)
    assert.match(alpha.textContent ?? '', /3\/5 票完成 · 2 阻塞 · 0 就绪/u)

    const beta = featureRow(container, 'beta')
    assert.match(beta.textContent ?? '', /等待人工/u)

    const gamma = featureRow(container, 'gamma')
    assert.match(gamma.textContent ?? '', /修复请求/u)

    const completed = container.querySelector<HTMLElement>('[data-authority-feature-completed] summary')
    assert.match(completed?.textContent ?? '', /已完成 \(1\)/u)
    assert.equal(
      beta.querySelector<HTMLElement>('[data-authority-feature-completed-mark]')?.textContent,
      '✓ 已完成',
    )
    assert.match(
      container.querySelector<HTMLElement>('[data-authority-feature-completed-note]')?.textContent ?? '',
      /没有勾选框/u,
    )
    assert.equal(mod.messages.zh['authority.inScope'], '已在所选范围中（保留）')
    assert.equal(mod.messages.en['authority.inScope'], 'Already in the selected scope (kept)')
  })
})

test('the no-spec group copy follows the Client zh dictionary', async () => {
  const mod = loadClient()
  assert.equal(mod.messages.zh['authority.empty'], '无 spec ({count})')
  assert.equal(mod.messages.en['authority.empty'], 'No spec ({count})')
  assert.match(mod.messages.zh['authority.emptyNote'] ?? '', /没有勾选框/u)
  assert.match(mod.messages.en['authority.emptyNote'] ?? '', /no checkbox/u)

  const zh = translator(mod.messages.zh)
  await withPanel(allStagesHarness(), { t: zh }, async ({ container }) => {
    await showSelectedOptions(container)

    const emptyGroup = container.querySelector<HTMLElement>('[data-authority-feature-empty]')
    assert.match(emptyGroup?.querySelector('summary')?.textContent ?? '', /无 spec \(1\)/u)
    assert.match(
      emptyGroup?.querySelector<HTMLElement>('[data-authority-feature-empty-note]')?.textContent ?? '',
      /没有勾选框/u,
    )
    const emptyRow = featureRow(container, 'empty-one')
    assert.equal(stageText(emptyRow), 'empty')
    assert.equal(emptyRow.querySelector('input'), null)
  })
})

test('the in-progress group copy follows the Client zh dictionary', async () => {
  const mod = loadClient()
  assert.equal(mod.messages.zh['authority.inProgress'], '进行中 ({count})')
  assert.equal(mod.messages.en['authority.inProgress'], 'In progress ({count})')
  assert.match(mod.messages.zh['authority.inProgressNote'] ?? '', /没有勾选框/u)
  assert.match(mod.messages.en['authority.inProgressNote'] ?? '', /no checkbox/u)

  const zh = translator(mod.messages.zh)
  await withPanel(allStagesHarness(), { t: zh }, async ({ container }) => {
    await showSelectedOptions(container)

    const group = container.querySelector<HTMLElement>('[data-authority-feature-in-progress]')
    assert.match(group?.querySelector('summary')?.textContent ?? '', /进行中 \(2\)/u)
    assert.match(
      group?.querySelector<HTMLElement>('[data-authority-feature-in-progress-note]')?.textContent ?? '',
      /没有勾选框/u,
    )
    const runningRow = featureRow(container, 'running-one')
    assert.equal(stageText(runningRow), 'running')
    assert.equal(runningRow.querySelector('input'), null)
  })
})
