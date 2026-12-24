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

interface StageTask {
  id: string
  number: string
  title: string
  execution: string
  stage: string
  waitingOn?: { kind: string; ref: string }
}

interface FeatureOption {
  name: string
  hasSpec: boolean
  stage: string
  flags: string[]
  counts: { total: number; done: number; blocked: number; ready: number }
  tasks?: StageTask[]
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
  /** Person rows the need-you read returns; the panel's todo is this list only. */
  needYouTasks?: unknown[]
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

function doneFeature(name: string): FeatureOption {
  return {
    name,
    hasSpec: true,
    stage: 'done',
    flags: [],
    counts: { total: 2, done: 2, blocked: 0, ready: 0 },
    schedulability: { feature: name, schedulable: false, reason: 'no-ready-ticket', nextStep: 'advance-tickets' },
  }
}

function unreviewedFeature(name: string): FeatureOption {
  return {
    name,
    hasSpec: true,
    stage: 'unreviewed',
    flags: [],
    counts: { total: 2, done: 2, blocked: 0, ready: 0 },
    schedulability: { feature: name, schedulable: false, reason: 'no-ready-ticket', nextStep: 'advance-tickets' },
  }
}

function archivedFeature(name: string, tasks?: StageTask[]): FeatureOption {
  return {
    name,
    hasSpec: true,
    stage: 'done',
    flags: ['archived'],
    counts: { total: 1, done: 1, blocked: 0, ready: 0 },
    ...(tasks === undefined ? {} : { tasks }),
    schedulability: { feature: name, schedulable: false, reason: 'archived', nextStep: 'none' },
  }
}

function dependencyWaiting(name: string): FeatureOption {
  return {
    name,
    hasSpec: true,
    stage: 'waiting',
    flags: [],
    counts: { total: 2, done: 1, blocked: 0, ready: 0 },
    schedulability: {
      feature: name,
      schedulable: false,
      reason: 'dependency-waiting',
      nextStep: 'wait',
    },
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
        async execute(_agentId: string, line: string) {
          // The panel's need-you read falls back to the command when the
          // read route is absent, exactly like the overview read.
          const request = JSON.parse(line.slice('/superagent-workspace '.length)) as { action?: string }
          const value = request.action === 'need-you'
            ? { workspace: WORKSPACE.root, tasks: scenario.needYouTasks ?? [] }
            : { workspaces: [WORKSPACE], init: { found: false }, role: scenario.role }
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

test('done and archived features leave the schedulability list; unreviewed gets only the review hint; a filtered-empty Workspace is not reported as spec-less', async () => {
  const mod = loadClient()
  const zh = mod.messages.zh
  const en = mod.messages.en
  await withPanel({
    role: 'controller',
    workspaces: [
      workspaceOption('/w/one', 'One', [
        doneFeature('done-feature'),
        unreviewedFeature('unreviewed-feature'),
        runnable('ready-feature'),
        archivedFeature('archived-feature', [
          { id: 'archived-feature/01', number: '01', title: 'Still working', execution: 'running', stage: 'working' },
        ]),
        dependencyWaiting('waiting-feature'),
      ]),
      workspaceOption('/w/two', 'Two', [doneFeature('done-only')]),
      workspaceOption('/w/three', 'Three', [doneFeature('done-three'), specMissing('empty-three')]),
    ],
  }, async ({ container, rerender }) => {
    assert.equal(container.querySelector('[data-schedulability-row="done-feature"]'), null,
      'a done feature never gets a schedulability row')
    assert.equal(container.querySelector('[data-schedulability-row="done-only"]'), null)
    assert.equal(container.querySelector('[data-schedulability-row="archived-feature"]'), null,
      'an archived featureState is never a schedulability option')

    // Still-schedulable and genuinely waiting features render exactly as before.
    const readyRow = container.querySelector('[data-schedulability-row="ready-feature"]')
    assert.ok(readyRow)
    assert.equal(
      readyRow.querySelector('[data-schedulability-verdict]')?.textContent?.trim(),
      zh['schedulability.schedulable'],
    )
    assert.equal(
      readyRow.querySelector('[data-schedulability-next-step]')?.textContent?.trim(),
      zh['schedulability.next.none'],
    )
    const waitingRow = container.querySelector('[data-schedulability-row="waiting-feature"]')
    assert.ok(waitingRow)
    assert.equal(waitingRow.getAttribute('data-schedulability-reason'), 'dependency-waiting')
    assert.equal(
      waitingRow.querySelector('[data-schedulability-next-step]')?.textContent?.trim(),
      zh['schedulability.next.wait'],
    )

    // Unreviewed: a review hint only — no misleading draft / Blocked-by advice.
    const unreviewedRow = container.querySelector('[data-schedulability-row="unreviewed-feature"]')
    assert.ok(unreviewedRow)
    assert.equal(unreviewedRow.querySelector('[data-schedulability-next-step]'), null)
    assert.equal(
      unreviewedRow.querySelector('[data-schedulability-review-hint]')?.textContent?.trim(),
      zh['schedulability.unreviewed.hint'],
    )
    assert.doesNotMatch(unreviewedRow.textContent ?? '', /定稿 draft 票|解除 Blocked by|superagent_task set_execution/u)
    assert.match(unreviewedRow.textContent ?? '', /评审/u)

    // /w/two had features, but all were filtered away: no false "no spec".
    const closedOnly = container.querySelector('[data-schedulability-workspace="/w/two"]')
    assert.ok(closedOnly, 'the Workspace block stays visible')
    assert.equal(closedOnly.querySelector('[data-schedulability-workspace-no-spec]'), null)
    assert.equal(closedOnly.querySelector('[data-schedulability-workspace-empty]'), null)
    assert.equal(closedOnly.querySelector('[data-schedulability-row]'), null)

    // /w/three still has one visible spec-less feature: count only the visible one.
    const withSpecMissing = container.querySelector('[data-schedulability-workspace="/w/three"]')
    assert.ok(withSpecMissing)
    assert.equal(
      withSpecMissing.querySelector('[data-schedulability-workspace-no-spec]')?.textContent?.trim(),
      zh['schedulability.workspace.noSpec'].replace('{count}', '1'),
    )

    // An archived featureState's tickets do not reappear on the ticket board.
    assert.equal(container.querySelector('[data-ticket-stage-row="archived-feature/01"]'), null)
    assert.equal(container.querySelector('[data-ticket-stages]'), null)

    // zh / en copy from the same dictionary.
    await rerender(translator(en))
    assert.equal(
      container.querySelector('[data-schedulability-review-hint]')?.textContent?.trim(),
      en['schedulability.unreviewed.hint'],
    )
    assert.match(
      container.querySelector('[data-schedulability-row="unreviewed-feature"]')?.textContent ?? '',
      /overall review/iu,
    )
  })
})

test('the panel separates 进行中 / 等待中 / 待你处理 and a waiting ticket is never a person row', async () => {
  const mod = loadClient()
  const en = translator(mod.messages.en)
  const waitingFeature: FeatureOption = {
    name: 'demo',
    hasSpec: true,
    stage: 'waiting',
    flags: [],
    counts: { total: 3, done: 0, blocked: 1, ready: 0 },
    tasks: [
      { id: 'demo/01', number: '01', title: 'Running ticket', execution: 'running', stage: 'working' },
      {
        id: 'demo/02',
        number: '02',
        title: 'Dependent ticket',
        execution: 'pending',
        stage: 'waiting',
        waitingOn: { kind: 'ticket', ref: 'demo/01' },
      },
      { id: 'demo/03', number: '03', title: 'Blocked ticket', execution: 'blocked', stage: 'person' },
      { id: 'demo/04', number: '04', title: 'Cancelled ticket', execution: 'dropped', stage: 'ended' },
    ],
    schedulability: {
      feature: 'demo',
      schedulable: false,
      reason: 'no-ready-ticket',
      nextStep: 'advance-tickets',
    },
  }
  await withPanel({
    role: 'domain-lead',
    workspaces: [workspaceOption(WORKSPACE.root, WORKSPACE.title, [waitingFeature])],
    needYouTasks: [{
      id: 'demo/03',
      feature: 'demo',
      title: 'Blocked ticket',
      waitsFor: 'blocked',
      execution: 'blocked',
      rowKind: 'ticket',
    }],
  }, async ({ container, rerender }) => {
    const board = container.querySelector<HTMLElement>('[data-ticket-stages]')
    assert.ok(board, 'the ticket board renders next to the human todo')
    assert.match(board!.textContent ?? '', /进行中/u)
    assert.match(board!.textContent ?? '', /等待中/u)

    const working = board!.querySelector<HTMLElement>('[data-ticket-stage-group="working"]')
    const waiting = board!.querySelector<HTMLElement>('[data-ticket-stage-group="waiting"]')
    const dropped = board!.querySelector<HTMLElement>('[data-ticket-stage-group="dropped"]')
    assert.ok(working, 'the in-progress group renders')
    assert.ok(waiting, 'the waiting group renders')
    assert.ok(dropped, 'the cancelled group renders separately from blocked person rows')
    assert.match(dropped!.textContent ?? '', /已取消/u)
    assert.equal(dropped!.querySelectorAll('[data-ticket-stage-row]').length, 1)
    assert.equal(
      dropped!.querySelector<HTMLElement>('[data-ticket-stage-row="demo/04"]')?.getAttribute('data-ticket-stage'),
      'ended',
    )
    assert.equal(working!.querySelectorAll('[data-ticket-stage-row]').length, 1)
    assert.equal(
      working!.querySelector<HTMLElement>('[data-ticket-stage-ticket]')?.textContent?.trim(),
      'demo/01',
    )

    // The waiting row names the structured condition in readable zh copy.
    const waitingRow = waiting!.querySelector<HTMLElement>('[data-ticket-stage-row="demo/02"]')
    assert.ok(waitingRow, 'the waiting ticket is a board row')
    assert.equal(waitingRow!.getAttribute('data-ticket-stage'), 'waiting')
    assert.equal(waitingRow!.getAttribute('data-waiting-on-kind'), 'ticket')
    assert.equal(
      waitingRow!.querySelector<HTMLElement>('[data-ticket-waiting-on]')?.textContent?.trim(),
      '等待票 demo/01 完成',
    )

    // waiting is board-only: the human todo still contains exactly the person row.
    const todoTickets = Array.from(
      container.querySelectorAll<HTMLElement>('[data-need-you-row] [data-need-you-ticket]'),
    ).map(node => node.textContent?.trim())
    assert.deepEqual(todoTickets, ['demo/03'])
    assert.equal(
      container.querySelector('[data-need-you] [data-ticket-stage-row="demo/02"]'),
      null,
      'a waiting ticket never appears in the human todo',
    )
    assert.equal(
      board!.querySelector('[data-ticket-stage-row="demo/03"]'),
      null,
      'a person ticket stays in the todo, not on the board',
    )

    // The same board copy follows the Client locale in English.
    await rerender(en)
    assert.match(container.querySelector<HTMLElement>('[data-ticket-stages]')?.textContent ?? '', /In progress/u)
    assert.match(container.querySelector<HTMLElement>('[data-ticket-stages]')?.textContent ?? '', /Waiting/u)
    assert.match(
      container.querySelector<HTMLElement>('[data-ticket-stage-group="dropped"]')?.textContent ?? '',
      /Cancelled/u,
    )
    assert.equal(
      container.querySelector<HTMLElement>('[data-ticket-waiting-on]')?.textContent?.trim(),
      'waiting for ticket demo/01 to finish',
    )
  })
})

test('the ticket progress board lists the newest ticket first inside each Workspace / feature, which keep their ascending order', async () => {
  const task = (feature: string, number: string, stage: 'working' | 'waiting'): StageTask => ({
    id: `${feature}/${number}`,
    number,
    title: `${feature} ticket ${number}`,
    execution: stage === 'working' ? 'running' : 'pending',
    stage,
  })
  const feature = (name: string, tasks: StageTask[]): FeatureOption => ({
    name,
    hasSpec: true,
    stage: 'waiting',
    flags: [],
    counts: { total: tasks.length, done: 0, blocked: 0, ready: 0 },
    tasks,
  })
  await withPanel({
    role: 'controller',
    workspaces: [
      // Listed first as a Workspace option, but its title sorts after "Ann".
      workspaceOption('/w/zed', 'Zed', [
        feature('alpha', [
          task('alpha', '01', 'working'),
          task('alpha', '02', 'waiting'),
          task('alpha', '03', 'working'),
          task('alpha', '04', 'waiting'),
        ]),
        feature('beta', [
          task('beta', '01', 'working'),
          task('beta', '02', 'working'),
        ]),
      ]),
      // Title first; its feature names (zeta) sort after Zed's (alpha, beta).
      workspaceOption('/w/ann', 'Ann', [
        feature('zeta', [
          task('zeta', '01', 'working'),
          task('zeta', '03', 'working'),
        ]),
      ]),
    ],
  }, async ({ container }) => {
    const idsIn = (group: string) => Array.from(
      container.querySelectorAll<HTMLElement>(
        `[data-ticket-stage-group="${group}"] [data-ticket-stage-row]`,
      ),
    ).map(row => row.getAttribute('data-ticket-stage-row'))

    assert.deepEqual(
      idsIn('working'),
      ['zeta/03', 'zeta/01', 'alpha/03', 'alpha/01', 'beta/02', 'beta/01'],
      'Workspace titles (Ann before Zed) and feature names (alpha before beta) stay ascending while each feature lists its newest working ticket first',
    )
    assert.deepEqual(
      idsIn('waiting'),
      ['alpha/04', 'alpha/02'],
      'the waiting group is newest first too',
    )
  })
})

test('a slot-waiting ticket renders on the waiting board with the readable slot copy', async () => {
  const mod = loadClient()
  const slotFeature: FeatureOption = {
    name: 'demo',
    hasSpec: true,
    stage: 'waiting',
    flags: [],
    counts: { total: 1, done: 0, blocked: 0, ready: 0 },
    tasks: [{
      id: 'demo/01',
      number: '01',
      title: 'Queued ticket',
      execution: 'pending',
      stage: 'waiting',
      waitingOn: { kind: 'slot', ref: '' },
    }],
    schedulability: {
      feature: 'demo',
      schedulable: false,
      reason: 'no-ready-ticket',
      nextStep: 'advance-tickets',
    },
  }
  await withPanel({
    role: 'domain-lead',
    workspaces: [workspaceOption(WORKSPACE.root, WORKSPACE.title, [slotFeature])],
    needYouTasks: [],
  }, async ({ container, rerender }) => {
    const row = container.querySelector<HTMLElement>('[data-ticket-stage-row="demo/01"]')
    assert.ok(row, 'the slot-held ticket is a waiting-board row')
    assert.equal(row!.getAttribute('data-ticket-stage'), 'waiting')
    assert.equal(row!.getAttribute('data-waiting-on-kind'), 'slot')
    assert.equal(
      row!.querySelector<HTMLElement>('[data-ticket-waiting-on]')?.textContent?.trim(),
      '等待空闲 Worker 名额',
    )
    assert.equal(
      container.querySelector('[data-need-you] [data-ticket-stage-row="demo/01"]'),
      null,
      'a slot wait is board-only and never a human todo row',
    )

    await rerender(translator(mod.messages.en))
    assert.equal(
      container.querySelector<HTMLElement>('[data-ticket-stage-row="demo/01"] [data-ticket-waiting-on]')?.textContent?.trim(),
      'waiting for a free Worker slot',
    )
  })
})


test('the cannot-archive archive rows reuse the schedulability copy and only offer Go handle for rendered rows', async () => {
  const mod = loadClient()
  const zh = mod.messages.zh
  const legacy = {
    name: 'legacy-feature',
    hasSpec: true,
    stage: 'empty',
    flags: [],
    counts: { total: 0, done: 0, blocked: 0, ready: 0 },
  }
  await withPanel({
    role: 'domain-lead',
    workspaces: [workspaceOption(WORKSPACE.root, WORKSPACE.title, [
      specMissing('missing-spec'),
      nonCompliant('bad-tickets'),
      unreviewedFeature('awaiting-review'),
      legacy,
      doneFeature('closed-one'),
    ])],
  }, async ({ container }) => {
    const pending = container.querySelector<HTMLElement>('[data-feature-archive-pending]')
    assert.ok(pending, 'the cannot-archive group renders in the Domain Lead archive section')
    assert.match(
      pending!.querySelector('[data-feature-archive-pending-title]')?.textContent ?? '',
      /还不能归档 \(4\)/u,
    )
    const rows = Array.from(
      pending!.querySelectorAll<HTMLElement>('[data-feature-archive-pending-row]'),
    )
    assert.deepEqual(
      rows.map(row => row.getAttribute('data-feature-archive-pending-row')),
      ['missing-spec', 'bad-tickets', 'awaiting-review', 'legacy-feature'],
      'all four non-done active features are listed; the done one is excluded',
    )
    const rowFor = (feature: string) => {
      const row = container.querySelector<HTMLElement>(
        `[data-feature-archive-pending-row="${feature}"]`,
      )
      assert.ok(row, `cannot-archive row for ${feature}`)
      return row!
    }

    for (const feature of ['missing-spec', 'bad-tickets']) {
      const archivRow = rowFor(feature)
      const schedulabilityRow = container.querySelector<HTMLElement>(
        `[data-schedulability-row="${feature}"]`,
      )
      assert.ok(schedulabilityRow, `${feature} has a schedulability row`)
      assert.equal(
        archivRow.querySelector('[data-feature-archive-pending-reason-label]')?.textContent?.trim(),
        schedulabilityRow!.querySelector('[data-schedulability-reason-label]')?.textContent?.trim(),
        `${feature} shows the same reason copy in both sections`,
      )
      assert.equal(
        archivRow.querySelector('[data-feature-archive-pending-next-step]')?.textContent?.trim(),
        schedulabilityRow!.querySelector('[data-schedulability-next-step]')?.textContent?.trim(),
        `${feature} shows the same next-step copy in both sections`,
      )
      assert.ok(
        archivRow.querySelector(`[data-feature-archive-pending-action="${feature}"]`),
        `${feature} has a rendered schedulability row to scroll to`,
      )
    }
    assert.equal(
      rowFor('missing-spec').querySelector('[data-feature-archive-pending-reason-label]')?.textContent?.trim(),
      zh['schedulability.reason.spec-missing'],
    )
    assert.equal(
      rowFor('bad-tickets').querySelector('[data-feature-archive-pending-next-step]')?.textContent?.trim(),
      zh['schedulability.next.fix-tickets'],
    )

    const reviewRow = rowFor('awaiting-review')
    const reviewSchedulability = container.querySelector<HTMLElement>(
      '[data-schedulability-row="awaiting-review"]',
    )
    assert.ok(reviewSchedulability, 'the unreviewed feature has its own schedulability row')
    assert.equal(
      reviewRow.querySelector('[data-feature-archive-pending-review-hint]')?.textContent?.trim(),
      zh['schedulability.unreviewed.hint'],
    )
    assert.equal(
      reviewRow.querySelector('[data-feature-archive-pending-review-hint]')?.textContent?.trim(),
      reviewSchedulability!.querySelector('[data-schedulability-review-hint]')?.textContent?.trim(),
      'the unreviewed hint is the same schedulability.unreviewed.hint copy',
    )
    assert.ok(reviewRow.querySelector('[data-feature-archive-pending-action="awaiting-review"]'))

    const legacyRow = rowFor('legacy-feature')
    assert.equal(container.querySelector('[data-schedulability-row="legacy-feature"]'), null)
    assert.equal(
      legacyRow.querySelector('[data-feature-archive-pending-no-verdict]')?.textContent?.trim(),
      zh['featureArchive.pending.noVerdict'],
      'a missing verdict gets a readable generic note instead of a guessed reason',
    )
    assert.equal(
      legacyRow.querySelector('[data-feature-archive-pending-action="legacy-feature"]'),
      null,
      'without a schedulability row the Go handle button is hidden',
    )
    assert.equal(container.querySelector('[data-feature-archive-pending-row="closed-one"]'), null)
  })
})
