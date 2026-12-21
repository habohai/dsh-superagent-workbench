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

type Translator = (key: string, params?: Record<string, string | number>) => string

type FakeFetch = (input: string, init?: RequestInit) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>

function loadClient(options: { fetch?: FakeFetch } = {}): ClientModule {
  let factory: ((require: NodeRequire) => ClientModule) | undefined
  let id: string | undefined
  const window = {
    location: { origin: 'http://localhost' },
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

const WORKSPACE = {
  root: '/w/panel-schedulability',
  title: 'Schedulability Workbench',
  initEligible: false,
  origin: 'imported',
  planningSessionId: 'session-1',
  projectId: 'project-1',
  registered: true,
}

interface FeatureOption {
  name: string
  hasSpec: boolean
  stage: string
  flags: string[]
  counts: { total: number; done: number; blocked: number; ready: number }
  degraded?: string
  schedulability?: {
    feature: string
    schedulable: boolean
    reason: string
    nextStep: string
    problems?: Array<{ ticket: string; code: string; detail?: string }>
  }
}

interface WorkspaceOption {
  root: string
  title: string
  features: string[]
  archived: unknown[]
  featureStates: FeatureOption[]
}

interface Scenario {
  role: 'controller' | 'domain-lead' | 'other'
  workspaces: WorkspaceOption[]
}

function workspaceOption(root: string, title: string, featureStates: FeatureOption[]): WorkspaceOption {
  return { root, title, features: featureStates.map(state => state.name), archived: [], featureStates }
}

function specMissing(name: string): FeatureOption {
  return {
    name,
    hasSpec: false,
    stage: 'empty',
    flags: [],
    counts: { total: 4, done: 0, blocked: 0, ready: 0 },
    schedulability: { feature: name, schedulable: false, reason: 'spec-missing', nextStep: 'write-spec' },
  }
}

function nonCompliant(name: string): FeatureOption {
  return {
    name,
    hasSpec: true,
    stage: 'stalled',
    flags: [],
    counts: { total: 1, done: 0, blocked: 0, ready: 0 },
    schedulability: {
      feature: name,
      schedulable: false,
      reason: 'tickets-non-compliant',
      nextStep: 'fix-tickets',
      problems: [
        { ticket: `${name}/01`, code: 'missing-docs-domain' },
        { ticket: `${name}/01`, code: 'invalid-execution' },
      ],
    },
  }
}

function runnable(name: string): FeatureOption {
  return {
    name,
    hasSpec: true,
    stage: 'ready',
    flags: [],
    counts: { total: 1, done: 0, blocked: 0, ready: 1 },
    schedulability: { feature: name, schedulable: true, reason: 'runnable', nextStep: 'none' },
  }
}

function jsonResponse(value: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(value) }
}

async function withPanel(
  scenario: Scenario,
  run: (context: { container: HTMLElement; rerender: (t: Translator) => Promise<void> }) => Promise<void>,
) {
  const fetch = async (input: string) => {
    const action = new URL(input).searchParams.get('action') ?? ''
    if (action !== 'authority') return jsonResponse({}, 404)
    const option = scenario.workspaces.find(candidate => candidate.root === WORKSPACE.root)
      ?? scenario.workspaces[0]
    if (scenario.role === 'controller') {
      return jsonResponse({
        role: 'controller',
        status: { openDecisions: [], message: 'authority' },
        options: { workspaces: scenario.workspaces, message: 'options' },
      })
    }
    if (scenario.role === 'domain-lead') {
      return jsonResponse({
        role: 'domain-lead',
        workspace: option,
        summary: { inScope: false, features: [] },
      })
    }
    return jsonResponse({ role: 'other' })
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
        async execute() {
          return {
            ok: true,
            value: {
              commandId: 'cmd',
              result: {
                kind: 'success',
                text: JSON.stringify({
                  workspaces: [WORKSPACE],
                  init: { found: false },
                  role: scenario.role,
                }),
              },
            },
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
    const zh = translator(mod.messages.zh)
    await act(async () => {
      root.render(React.createElement(Body, { sessionId: 'session-1', t: zh }))
    })
    await settle()
    await run({ container, rerender })
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    restore()
  }
}

function textOf(container: HTMLElement, selector: string): string {
  return container.querySelector(selector)?.textContent?.trim() ?? ''
}

test('the Domain Lead panel names a migrated feature as missing its spec and offers the next step', async () => {
  const mod = loadClient()
  const zh = mod.messages.zh
  const en = mod.messages.en
  await withPanel({
    role: 'domain-lead',
    workspaces: [workspaceOption(WORKSPACE.root, WORKSPACE.title, [specMissing('demo-feature')])],
  }, async ({ container, rerender }) => {
    const section = container.querySelector('[data-schedulability]')
    assert.ok(section, 'the schedulability section renders for the Domain Lead')
    assert.match(section!.textContent ?? '', /需求可调度性/u)

    const row = container.querySelector('[data-schedulability-row="demo-feature"]')
    assert.ok(row, 'the migrated feature is named instead of silently disappearing')
    assert.equal(row!.getAttribute('data-schedulability-reason'), 'spec-missing')
    assert.equal(row!.querySelector('[data-schedulability-verdict]')?.textContent?.trim(), zh['schedulability.notSchedulable'])
    assert.equal(
      row!.querySelector('[data-schedulability-reason-label]')?.textContent?.trim(),
      zh['schedulability.reason.spec-missing'],
    )
    assert.equal(
      row!.querySelector('[data-schedulability-next-step]')?.textContent?.trim(),
      zh['schedulability.next.write-spec'],
    )
    assert.match(textOf(container, '[data-schedulability-next-step]'), /workspace-to-spec/u)
    // All this Workspace's features lack a spec: say the missing piece is the spec.
    assert.ok(container.querySelector('[data-schedulability-workspace-no-spec]'))
    assert.match(
      textOf(container, '[data-schedulability-workspace-no-spec]'),
      /缺的是 spec，不是票/u,
    )

    // The same verdict renders in English from the same dictionary.
    const tEn = translator(en)
    await rerender(tEn)
    const enRow = container.querySelector('[data-schedulability-row="demo-feature"]')
    assert.equal(
      enRow?.querySelector('[data-schedulability-reason-label]')?.textContent?.trim(),
      en['schedulability.reason.spec-missing'],
    )
    assert.equal(
      enRow?.querySelector('[data-schedulability-next-step]')?.textContent?.trim(),
      en['schedulability.next.write-spec'],
    )
    assert.match(textOf(container, '[data-schedulability-next-step]'), /workspace-to-spec/u)
  })
})

test('an empty Workspace says the missing piece is the spec, not the tickets', async () => {
  const mod = loadClient()
  const zh = mod.messages.zh
  await withPanel({
    role: 'domain-lead',
    workspaces: [workspaceOption(WORKSPACE.root, WORKSPACE.title, [])],
  }, async ({ container }) => {
    const empty = container.querySelector('[data-schedulability-workspace-empty]')
    assert.ok(empty, 'an empty .scratch/ still renders an explanation')
    assert.equal(empty!.textContent?.trim(), zh['schedulability.workspace.empty'])
    assert.match(empty!.textContent ?? '', /缺的是 spec，不是票/u)
    assert.match(empty!.textContent ?? '', /workspace-to-spec/u)
    assert.equal(container.querySelector('[data-schedulability-row]'), null)
  })
})

test('the controller panel renders the same verdicts and the same copy', async () => {
  const mod = loadClient()
  const zh = mod.messages.zh
  await withPanel({
    role: 'controller',
    workspaces: [
      workspaceOption('/w/one', 'One', [specMissing('demo-feature')]),
      workspaceOption('/w/two', 'Two', [nonCompliant('bad-tickets'), runnable('ready-feature')]),
    ],
  }, async ({ container }) => {
    const rows = Array.from(container.querySelectorAll('[data-schedulability-row]'))
    assert.deepEqual(rows.map(row => row.getAttribute('data-schedulability-row')), [
      'demo-feature',
      'bad-tickets',
      'ready-feature',
    ])
    const byFeature = new Map(rows.map(row => [row.getAttribute('data-schedulability-row'), row]))
    assert.equal(
      byFeature.get('demo-feature')?.querySelector('[data-schedulability-reason-label]')?.textContent?.trim(),
      zh['schedulability.reason.spec-missing'],
    )
    assert.equal(
      byFeature.get('bad-tickets')?.querySelector('[data-schedulability-reason-label]')?.textContent?.trim(),
      zh['schedulability.reason.tickets-non-compliant'],
    )
    assert.equal(
      byFeature.get('bad-tickets')?.querySelector('[data-schedulability-next-step]')?.textContent?.trim(),
      zh['schedulability.next.fix-tickets'],
    )
    assert.match(
      byFeature.get('bad-tickets')?.querySelector('[data-schedulability-problems]')?.textContent ?? '',
      /Docs domain/u,
    )
    assert.equal(
      byFeature.get('ready-feature')?.querySelector('[data-schedulability-verdict]')?.textContent?.trim(),
      zh['schedulability.schedulable'],
    )
    assert.equal(
      byFeature.get('ready-feature')?.querySelector('[data-schedulability-next-step]')?.textContent?.trim(),
      zh['schedulability.next.none'],
    )
  })
})

test('an older Host response without a verdict renders no guessed reason', async () => {
  const legacy: FeatureOption = {
    name: 'legacy-feature',
    hasSpec: false,
    stage: 'empty',
    flags: [],
    counts: { total: 2, done: 0, blocked: 0, ready: 0 },
  }
  await withPanel({
    role: 'domain-lead',
    workspaces: [workspaceOption(WORKSPACE.root, WORKSPACE.title, [legacy])],
  }, async ({ container }) => {
    assert.equal(container.querySelector('[data-schedulability-row]'), null)
    // The workspace-level spec note is still honest: no feature has a spec.
    assert.ok(container.querySelector('[data-schedulability-workspace-no-spec]'))
  })
})

test('another Session role renders no schedulability section', async () => {
  await withPanel({
    role: 'other',
    workspaces: [workspaceOption(WORKSPACE.root, WORKSPACE.title, [specMissing('demo-feature')])],
  }, async ({ container }) => {
    assert.ok(container.querySelector('[data-other-view]'))
    assert.equal(container.querySelector('[data-schedulability]'), null)
  })
})
