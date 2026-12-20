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

interface Scenario {
  workspace?: typeof WORKSPACE
  requirements?: RequirementRow[]
  requirementsError?: { code: string; message: string }
  runRequirement?: (feature: string) => { ok: true; value: unknown } | { ok: false; code: string; message: string }
  /** Simulate an older Host whose authority options carry no featureStates. */
  omitFeatureStates?: boolean
}

function createHarness(scenario: Scenario) {
  const requests: PanelRequest[] = []
  const workspace = scenario.workspace ?? WORKSPACE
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
        init: { found: false },
        role: workspace.planningSessionId === 'session-1' ? 'domain-lead' : 'other',
      })
    }
    if (payload.action === 'need-you') {
      return commandSuccess({ workspace: workspace.root, tasks: [] })
    }
    if (payload.action === 'run-requirement') {
      const outcome = scenario.runRequirement?.(String(payload.feature))
      if (outcome === undefined) {
        return commandFailure('invalid-request', 'run-requirement was not expected')
      }
      if (outcome.ok === false) return commandFailure(outcome.code, outcome.message)
      return commandSuccess(outcome.value)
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
    // The current Host always returns the read-only archive list; this suite
    // has no archived feature, so the archived group stays absent.
    archived: [],
    ...(options.omitFeatureStates === true
      ? {}
      : {
        featureStates: rows.map(row => ({
          name: row.feature,
          hasSpec: row.hasSpec ?? true,
          stage: row.stage ?? (row.ready ? 'ready' : 'empty'),
          flags: row.flags ?? [],
          counts: row.counts ?? { total: 1, done: 0, blocked: 0, ready: row.ready ? 1 : 0 },
        })),
      }),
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
    if (options.requirementsError !== undefined) {
      return jsonResponse({
        error: { code: options.requirementsError.code, message: options.requirementsError.message },
      }, 403)
    }
    // The panel is the Domain Lead of session-1 in this suite: the Host
    // returns only its own Workspace's feature options and no authority data.
    return jsonResponse({ role: 'domain-lead', workspace: workspaceOptionOf(options) })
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

function rows(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[data-run-requirement-row]'))
}

function buttonOf(container: HTMLElement, feature: string): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(
    `[data-run-requirement-button="${feature}"]`,
  )
  assert.ok(button, `button for ${feature} is rendered`)
  return button
}

function rowOf(container: HTMLElement, feature: string): HTMLElement {
  const row = rows(container).find(entry => entry.getAttribute('data-run-requirement-feature') === feature)
  assert.ok(row, `row for ${feature} is rendered`)
  return row
}

function directRows(container: HTMLElement): HTMLElement[] {
  return rows(container).filter(row => row.closest('details') === null)
}

const TWO_REQUIREMENTS: RequirementRow[] = [
  { feature: 'alpha', hasSpec: true, ready: true, readyTasks: ['alpha/01'], stage: 'ready' },
  { feature: 'beta', hasSpec: true, ready: false, readyTasks: [], stage: 'empty' },
]

/**
 * One requirement per feature-state projection stage: done / unreviewed are
 * completed, empty has no spec, running / waiting are in progress. Only the
 * ready row is runnable; stalled / stopped stay directly listed but have no
 * run button.
 */
const ALL_STAGE_REQUIREMENTS: RequirementRow[] = [
  {
    feature: 'done-one',
    ready: false,
    stage: 'done',
    flags: ['awaiting-human'],
    counts: { total: 2, done: 2, blocked: 0, ready: 0 },
  },
  {
    feature: 'ready-one',
    ready: true,
    stage: 'ready',
    counts: { total: 1, done: 0, blocked: 0, ready: 1 },
  },
  {
    feature: 'unreviewed-one',
    ready: false,
    stage: 'unreviewed',
    flags: ['repair-request'],
    counts: { total: 3, done: 3, blocked: 0, ready: 0 },
  },
  {
    feature: 'running-one',
    ready: false,
    stage: 'running',
    counts: { total: 1, done: 0, blocked: 0, ready: 0 },
  },
  {
    feature: 'waiting-one',
    ready: false,
    stage: 'waiting',
    counts: { total: 1, done: 1, blocked: 0, ready: 0 },
  },
  {
    feature: 'stalled-one',
    ready: false,
    stage: 'stalled',
    flags: ['blocked'],
    counts: { total: 2, done: 0, blocked: 1, ready: 0 },
  },
  {
    feature: 'stopped-one',
    ready: false,
    stage: 'stopped',
    counts: { total: 1, done: 0, blocked: 0, ready: 0 },
  },
  {
    feature: 'empty-one',
    ready: false,
    hasSpec: false,
    stage: 'empty',
    counts: { total: 0, done: 0, blocked: 0, ready: 0 },
  },
]

/**
 * A running / waiting feature still counts its pending unblocked tickets in
 * `counts.ready` (`deriveFeatureState` does not clear the count for an
 * in-progress run). The stage alone decides runnability: these rows must stay
 * in the In progress group with no Runnable badge and no run button.
 */
const IN_PROGRESS_WITH_READY_TICKETS: RequirementRow[] = [
  {
    feature: 'running-with-ready',
    ready: true,
    stage: 'running',
    counts: { total: 2, done: 0, blocked: 0, ready: 1 },
  },
  {
    feature: 'waiting-with-ready',
    ready: true,
    stage: 'waiting',
    counts: { total: 2, done: 1, blocked: 0, ready: 1 },
  },
  {
    feature: 'ready-one',
    ready: true,
    stage: 'ready',
    counts: { total: 1, done: 0, blocked: 0, ready: 1 },
  },
]

test('the planning panel lists this Workspace requirements and only a ready row has a run button', async () => {
  await withPanel({ requirements: ALL_STAGE_REQUIREMENTS }, async ({ container, parsedRequests, reads }) => {
    assert.ok(container.querySelector('[data-run-requirement]'), 'the requirement section is visible')
    assert.deepEqual(
      directRows(container).map(row => row.getAttribute('data-run-requirement-feature')),
      ['ready-one', 'stalled-one', 'stopped-one'],
      'only ready / stalled / stopped stay directly listed; the other stages are folded',
    )
    assert.equal(rowOf(container, 'ready-one').getAttribute('data-run-requirement-ready'), 'true')
    assert.match(rowOf(container, 'ready-one').textContent ?? '', /Runnable/)
    for (const feature of ['stalled-one', 'stopped-one']) {
      const row = rowOf(container, feature)
      assert.equal(row.getAttribute('data-run-requirement-ready'), 'false')
      assert.match(row.textContent ?? '', /Not runnable/)
      assert.equal(row.querySelector('[data-run-requirement-button]'), null, `${feature} has no run button`)
      assert.equal(row.querySelector('button'), null, `${feature} has no clickable control`)
    }
    assert.deepEqual(
      Array.from(container.querySelectorAll('[data-run-requirement-button]'))
        .map(button => button.getAttribute('data-run-requirement-button')),
      ['ready-one'],
      'only the ready row carries a run button',
    )
    const button = buttonOf(container, 'ready-one')
    assert.equal(button.disabled, false)
    assert.equal(button.textContent?.trim(), 'Run this requirement')
    assert.deepEqual(
      reads,
      [{ action: 'authority', sessionId: 'session-1' }],
      'the requirement list comes from the scoped read route, not an authority command',
    )
    assert.equal(
      parsedRequests().some(request => request.command === 'superagent-authority'),
      false,
      'no authority status / options command was written into the Domain Lead timeline',
    )
    assert.equal(
      parsedRequests().some(request => request.payload.action === 'run-requirement'),
      false,
      'listing a requirement does not hand it over',
    )
  })
})

test('completed requirements fold into a closed group with only the feature state and no run button', async () => {
  await withPanel({ requirements: ALL_STAGE_REQUIREMENTS }, async ({ container, parsedRequests }) => {
    const group = container.querySelector<HTMLDetailsElement>('[data-run-requirement-completed]')
    assert.ok(group, 'the completed requirement group is rendered')
    assert.equal(group.open, false, 'the completed requirement group is collapsed by default')
    const summary = group.querySelector('summary')
    assert.ok(summary, 'the group has a native expandable summary')
    assert.match(summary.textContent ?? '', /Completed \(2\)/u)
    const note = group.querySelector<HTMLElement>('[data-run-requirement-completed-note]')
    assert.ok(note, 'the group explains why there is no button')
    assert.match(note.textContent ?? '', /no "Run this requirement" button/u)
    for (const feature of ['done-one', 'unreviewed-one']) {
      const row = rowOf(container, feature)
      assert.ok(group.contains(row), `${feature} lives inside the completed group`)
      assert.equal(row.getAttribute('data-run-requirement-completed-row'), 'true')
      assert.equal(row.getAttribute('data-run-requirement-ready'), 'false')
      assert.match(row.textContent ?? '', /Not runnable/u)
      assert.equal(row.querySelector('input'), null, 'no checkbox is rendered')
      assert.equal(row.querySelector('[data-run-requirement-button]'), null, 'no run button is rendered')
    }
    assert.equal(group.querySelectorAll('[data-run-requirement-button]').length, 0)
    for (const feature of ['ready-one', 'running-one', 'empty-one']) {
      assert.equal(group.contains(rowOf(container, feature)), false, `${feature} is not in the completed group`)
    }
    assert.equal(parsedRequests().some(request => request.payload.action === 'run-requirement'), false)
    await click(summary)
    assert.equal(group.open, true, 'the summary expands the completed group')
  })
})

test('running and waiting requirements fold into a closed In progress group with no run button', async () => {
  await withPanel({ requirements: ALL_STAGE_REQUIREMENTS }, async ({ container }) => {
    const group = container.querySelector<HTMLDetailsElement>('[data-run-requirement-in-progress]')
    assert.ok(group, 'the in-progress requirement group is rendered')
    assert.equal(group.open, false, 'the in-progress requirement group is collapsed by default')
    const summary = group.querySelector('summary')
    assert.ok(summary, 'the group has a native expandable summary')
    assert.match(summary.textContent ?? '', /In progress \(2\)/u)
    assert.match(
      group.querySelector<HTMLElement>('[data-run-requirement-in-progress-note]')?.textContent ?? '',
      /no "Run this requirement" button/u,
    )
    for (const feature of ['running-one', 'waiting-one']) {
      const row = rowOf(container, feature)
      assert.ok(group.contains(row), `${feature} lives inside the in-progress group`)
      assert.equal(row.getAttribute('data-run-requirement-in-progress-row'), 'true')
      assert.equal(row.querySelector('[data-run-requirement-button]'), null)
      assert.equal(row.querySelector('button'), null)
    }
    assert.equal(group.querySelectorAll('[data-run-requirement-button]').length, 0)
    for (const feature of ['done-one', 'ready-one', 'stalled-one', 'empty-one']) {
      assert.equal(group.contains(rowOf(container, feature)), false, `${feature} is not in the in-progress group`)
    }
    await click(summary)
    assert.equal(group.open, true, 'the summary expands the in-progress group')
  })
})

test('a running or waiting row with counts.ready > 0 stays in the In progress group without a run button or Runnable badge', async () => {
  await withPanel({ requirements: IN_PROGRESS_WITH_READY_TICKETS }, async ({ container, parsedRequests }) => {
    const group = container.querySelector<HTMLDetailsElement>('[data-run-requirement-in-progress]')
    assert.ok(group, 'the in-progress requirement group is rendered')
    assert.equal(group.open, false, 'the in-progress requirement group is collapsed by default')
    assert.match(group.querySelector('summary')?.textContent ?? '', /In progress \(2\)/u)
    for (const feature of ['running-with-ready', 'waiting-with-ready']) {
      const row = rowOf(container, feature)
      assert.ok(group.contains(row), `${feature} lives inside the in-progress group`)
      assert.equal(row.getAttribute('data-run-requirement-in-progress-row'), 'true')
      assert.equal(
        row.getAttribute('data-run-requirement-ready'),
        'false',
        `${feature} is not runnable despite counts.ready > 0`,
      )
      assert.equal(
        row.querySelector('[data-run-requirement-state]')?.getAttribute('data-run-requirement-state'),
        'not-ready',
      )
      assert.match(row.textContent ?? '', /Not runnable/u)
      assert.equal(
        row.textContent?.includes('Runnable') ?? false,
        false,
        `${feature} has no Runnable badge`,
      )
      assert.equal(row.querySelector('[data-run-requirement-button]'), null, `${feature} has no run button`)
      assert.equal(row.querySelector('button'), null, `${feature} has no clickable control`)
    }
    assert.equal(
      group.querySelectorAll('[data-run-requirement-button]').length,
      0,
      'no button exists anywhere inside the in-progress group',
    )
    assert.equal(group.querySelector('[data-run-requirement-state="ready"]'), null)
    const ready = rowOf(container, 'ready-one')
    assert.equal(group.contains(ready), false, 'the stage=ready row stays directly listed')
    assert.equal(ready.getAttribute('data-run-requirement-ready'), 'true')
    assert.match(ready.textContent ?? '', /Runnable/u)
    assert.deepEqual(
      Array.from(container.querySelectorAll('[data-run-requirement-button]'))
        .map(button => button.getAttribute('data-run-requirement-button')),
      ['ready-one'],
      'only the stage=ready row renders a run button',
    )
    assert.equal(buttonOf(container, 'ready-one').disabled, false)
    assert.equal(parsedRequests().some(request => request.payload.action === 'run-requirement'), false)
  })
})

test('no-spec requirements fold into a closed No spec group with no run button', async () => {
  await withPanel({ requirements: ALL_STAGE_REQUIREMENTS }, async ({ container }) => {
    const group = container.querySelector<HTMLDetailsElement>('[data-run-requirement-empty-group]')
    assert.ok(group, 'the no-spec requirement group is rendered')
    assert.equal(group.open, false, 'the no-spec requirement group is collapsed by default')
    const summary = group.querySelector('summary')
    assert.ok(summary, 'the group has a native expandable summary')
    assert.match(summary.textContent ?? '', /No spec \(1\)/u)
    assert.match(
      group.querySelector<HTMLElement>('[data-run-requirement-empty-group-note]')?.textContent ?? '',
      /no "Run this requirement" button/u,
    )
    const row = rowOf(container, 'empty-one')
    assert.ok(group.contains(row), 'empty-one lives inside the no-spec group')
    assert.equal(row.getAttribute('data-run-requirement-empty-row'), 'true')
    assert.equal(row.getAttribute('data-run-requirement-ready'), 'false')
    assert.equal(row.querySelector('[data-run-requirement-button]'), null)
    assert.equal(row.querySelector('button'), null)
    assert.equal(group.querySelectorAll('[data-run-requirement-button]').length, 0)
    for (const feature of ['done-one', 'ready-one', 'running-one', 'stalled-one']) {
      assert.equal(group.contains(rowOf(container, feature)), false, `${feature} is not in the no-spec group`)
    }
    await click(summary)
    assert.equal(group.open, true, 'the summary expands the no-spec group')
  })
})

test('the requirement group copy follows the Client zh dictionary', async () => {
  const mod = loadClient()
  assert.equal(mod.messages.zh['runRequirement.completed'], '已完成 ({count})')
  assert.equal(mod.messages.zh['runRequirement.emptyGroup'], '无 spec ({count})')
  assert.equal(mod.messages.zh['runRequirement.inProgress'], '进行中 ({count})')
  assert.equal(mod.messages.en['runRequirement.completed'], 'Completed ({count})')
  assert.equal(mod.messages.en['runRequirement.emptyGroup'], 'No spec ({count})')
  assert.equal(mod.messages.en['runRequirement.inProgress'], 'In progress ({count})')
  assert.match(mod.messages.zh['runRequirement.completedNote'] ?? '', /没有「运行此需求」按钮/u)
  assert.match(mod.messages.en['runRequirement.completedNote'] ?? '', /no "Run this requirement" button/u)

  const zh = translator(mod.messages.zh)
  await withPanel({ requirements: ALL_STAGE_REQUIREMENTS, t: zh }, async ({ container }) => {
    assert.match(
      container.querySelector<HTMLElement>('[data-run-requirement-completed] summary')?.textContent ?? '',
      /已完成 \(2\)/u,
    )
    assert.match(
      container.querySelector<HTMLElement>('[data-run-requirement-empty-group] summary')?.textContent ?? '',
      /无 spec \(1\)/u,
    )
    assert.match(
      container.querySelector<HTMLElement>('[data-run-requirement-in-progress] summary')?.textContent ?? '',
      /进行中 \(2\)/u,
    )
    for (const group of ['completed', 'empty-group', 'in-progress']) {
      assert.match(
        container.querySelector<HTMLElement>(`[data-run-requirement-${group}-note]`)?.textContent ?? '',
        /没有「运行此需求」按钮/u,
      )
    }
  })
})

test('clicking Run this requirement hands it to the Host controller and shows the submitted copy', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  await withPanel({
    requirements: TWO_REQUIREMENTS,
    t: zh,
    runRequirement: (feature) => ({
      ok: true,
      value: {
        status: 'handed-to-controller',
        workspace: WORKSPACE.root,
        workspaceTitle: WORKSPACE.title,
        feature,
        controllerSessionId: 'controller-1',
        message: 'handed over',
      },
    }),
  }, async ({ container, parsedRequests }) => {
    assert.match(container.textContent ?? '', /运行此需求/)
    await click(buttonOf(container, 'alpha'))

    const runRequests = parsedRequests().filter(request => request.payload.action === 'run-requirement')
    assert.equal(runRequests.length, 1)
    assert.deepEqual(runRequests[0]!.payload, { action: 'run-requirement', feature: 'alpha' })
    assert.equal(runRequests[0]!.agentId, 'session-1', 'the Domain Lead is the acting Session')

    const alpha = rows(container)[0]!
    assert.match(alpha.textContent ?? '', /已交给总控/)
    assert.equal(buttonOf(container, 'alpha').textContent?.trim(), '已交给总控')
    assert.equal(buttonOf(container, 'alpha').disabled, true, 'a handed-over requirement cannot be handed twice')
    assert.equal(
      container.querySelector('[data-run-requirement-status]')?.textContent?.trim(),
      '已交给总控',
    )
  })
})

test('the zh and en dictionaries carry the button and submitted copy', async () => {
  const mod = loadClient()
  assert.equal(mod.messages.zh['runRequirement.action'], '运行此需求')
  assert.equal(mod.messages.zh['runRequirement.submitted'], '已交给总控')
  assert.equal(mod.messages.en['runRequirement.action'], 'Run this requirement')
  assert.equal(mod.messages.en['runRequirement.submitted'], 'Handed to the Portfolio Controller')

  const zh = translator(mod.messages.zh)
  const en = translator(mod.messages.en)
  await withPanel({
    requirements: TWO_REQUIREMENTS,
    runRequirement: (feature) => ({
      ok: true,
      value: {
        status: 'handed-to-controller',
        workspace: WORKSPACE.root,
        workspaceTitle: WORKSPACE.title,
        feature,
        controllerSessionId: 'controller-1',
        message: 'handed over',
      },
    }),
  }, async ({ container, rerender }) => {
    assert.match(container.textContent ?? '', /Run this requirement/)
    await rerender(zh)
    assert.match(container.textContent ?? '', /运行此需求/)
    await click(buttonOf(container, 'alpha'))
    assert.match(container.textContent ?? '', /已交给总控/)
    await rerender(en)
    assert.match(container.textContent ?? '', /Handed to the Portfolio Controller/)
    assert.equal(container.textContent?.includes('已交给总控'), false)
    assert.match(container.textContent ?? '', /Run this requirement/)
  })
})

test('a failed handoff shows the readable Host reason and leaves the button retryable', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  await withPanel({
    requirements: TWO_REQUIREMENTS,
    t: zh,
    runRequirement: () => ({
      ok: false,
      code: 'requirement-not-runnable',
      message: 'Requirement "alpha" cannot be run: it has no ready Task.',
    }),
  }, async ({ container, parsedRequests }) => {
    await click(buttonOf(container, 'alpha'))
    const alert = container.querySelector<HTMLElement>('[data-run-requirement-error]')
    assert.ok(alert, 'the failure prompt is rendered')
    assert.equal(alert.getAttribute('role'), 'alert')
    assert.match(alert.textContent ?? '', /该需求当前不可运行/)
    assert.match(alert.textContent ?? '', /no ready Task/)
    assert.equal(parsedRequests().filter(request => request.payload.action === 'run-requirement').length, 1)
    assert.equal(buttonOf(container, 'alpha').disabled, false, 'the failed handoff can be retried')
    assert.equal(container.textContent?.includes('已交给总控'), false)
  })
})

test('without any requirement the panel renders an empty line and the reason, but no dead run button', async () => {
  await withPanel({ requirements: [] }, async ({ container }) => {
    assert.ok(container.querySelector('[data-run-requirement]'))
    assert.ok(container.querySelector('[data-run-requirement-empty]'))
    assert.equal(container.querySelector('[data-run-requirement-button]'), null, 'no dead run button is rendered')
    assert.equal(container.querySelector('[data-run-requirement] button'), null)
    const reason = container.querySelector<HTMLElement>('[data-run-requirement-disabled-reason]')
    assert.ok(reason)
    assert.match(reason.textContent ?? '', /No requirement is selectable/)
    assert.equal(rows(container).length, 0)
  })
})

test('when no requirement is runnable the panel shows the reason and renders no run button', async () => {
  await withPanel({
    requirements: [
      {
        feature: 'stalled-one',
        ready: false,
        stage: 'stalled',
        counts: { total: 2, done: 0, blocked: 1, ready: 0 },
      },
      {
        feature: 'empty-one',
        ready: false,
        hasSpec: false,
        stage: 'empty',
        counts: { total: 0, done: 0, blocked: 0, ready: 0 },
      },
    ],
  }, async ({ container }) => {
    assert.equal(rows(container).length, 2)
    assert.equal(container.querySelector('[data-run-requirement-button]'), null, 'no non-runnable row has a button')
    assert.equal(rowOf(container, 'stalled-one').querySelector('button'), null)
    const reason = container.querySelector<HTMLElement>('[data-run-requirement-disabled-reason]')
    assert.ok(reason)
    assert.match(reason.textContent ?? '', /No requirement is runnable now/)
  })
})

test('an older Host without featureStates leaves the rows ungrouped and renders no run button', async () => {
  await withPanel({
    requirements: TWO_REQUIREMENTS,
    omitFeatureStates: true,
  }, async ({ container }) => {
    assert.deepEqual(
      rows(container).map(row => row.getAttribute('data-run-requirement-feature')),
      ['alpha', 'beta'],
    )
    assert.equal(container.querySelector('[data-run-requirement] details'), null, 'no projection means no grouping')
    assert.equal(container.querySelector('[data-run-requirement-button]'), null, 'no projection means no proven-ready row')
    for (const row of rows(container)) {
      assert.equal(row.getAttribute('data-run-requirement-ready'), 'false')
      assert.match(row.textContent ?? '', /Not runnable/u)
    }
  })
})

test('the requirement section is hidden for a Session that is not the Workspace Domain Lead', async () => {
  await withPanel({
    workspace: { ...WORKSPACE, planningSessionId: 'some-other-session' },
    requirements: TWO_REQUIREMENTS,
  }, async ({ container, parsedRequests }) => {
    assert.equal(container.querySelector('[data-run-requirement]'), null)
    assert.equal(parsedRequests().some(request => request.payload.action === 'run-requirement'), false)
  })
})

test('a requirement list failure is shown instead of a silent empty list', async () => {
  await withPanel({
    requirementsError: { code: 'not-main-session', message: 'Only the Domain Lead may list its requirements.' },
  }, async ({ container }) => {
    const alert = container.querySelector<HTMLElement>('[data-run-requirement-list-error]')
    assert.ok(alert)
    assert.match(alert.textContent ?? '', /Only the Domain Lead may list its requirements/)
  })
})
