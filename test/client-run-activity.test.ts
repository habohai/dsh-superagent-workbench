import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import type {
  RunActivityRun,
  RunActivityTicket,
  WorkspaceRunActivityRead,
} from '../src/run-activity-contract.js'
import { isWorkspaceRunActivityRead } from '../src/run-activity-contract.js'
import { createWorkspaceRunActivityReader } from '../src/run-activity.js'

const require = createRequire(import.meta.url)

type Translate = (key: string, params?: Record<string, string | number>) => string

interface SlotRegistration {
  spec: { name: string; key?: string; id?: string; order?: number; locale?: string; label?: () => string }
  component: React.ComponentType<Record<string, unknown>>
}

interface ClientActivity {
  id: string
  title: () => string
  order?: number
  showOnIsland?: boolean
  observe(sessionId: string): {
    getSnapshot(): readonly ClientActivityItem[]
    subscribe(listener: () => void): () => void
  }
}

interface ClientActivityItem {
  id: string
  status: string
  text: string
  time?: number | string | null
  action?: { kind: string }
  details?: { title?: string | null; statusText?: string; description?: readonly string[] }
  onStop?: () => Promise<boolean | void> | boolean | void
}

interface ClientModule {
  name: string
  inject: readonly string[]
  apply(ctx: unknown): void
  messages: { zh: Record<string, string>; en: Record<string, string> }
}

type FakeResponse = {
  ok: boolean
  status: number
  text(): Promise<string>
}

type FakeFetch = (input: string, init?: RequestInit) => Promise<FakeResponse>

interface FetchCall {
  url: string
  init?: RequestInit
}

interface Clock {
  readonly Date: DateConstructor
  readonly setInterval: (callback: () => void, ms: number) => number
  readonly clearInterval: (id: number) => void
  readonly now: () => number
  readonly advance: (ms: number) => void
  readonly pending: () => number
}

/** Deterministic clock: timers fire only when `advance` runs them. */
function createClock(start = 1_800_000_000_000): Clock {
  let current = start
  let nextId = 1
  const intervals = new Map<number, { callback: () => void; ms: number }>()
  const RealDate = Date
  class FakeDate extends RealDate {
    constructor(...args: unknown[]) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (args.length === 0) super(current)
      else super(...(args as [string | number | Date]))
    }
    static override now(): number {
      return current
    }
  }
  return {
    Date: FakeDate as unknown as DateConstructor,
    setInterval(callback, ms) {
      const id = nextId++
      intervals.set(id, { callback, ms })
      return id
    },
    clearInterval(id) {
      intervals.delete(id)
    },
    now: () => current,
    advance(ms) {
      current += ms
      for (const entry of [...intervals.values()]) entry.callback()
    },
    pending: () => intervals.size,
  }
}

function iso(at: number): string {
  return new Date(at).toISOString()
}

function clockAt(at: number): string {
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function clockOf(clock: Clock): string {
  return clockAt(clock.now())
}

function jsonResponse(value: unknown, status = 200): FakeResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(value),
  }
}

function loadClient(fetchImpl: FakeFetch, clock: Clock): ClientModule {
  let factory: ((require: NodeRequire) => ClientModule) | undefined
  let id: string | undefined
  const window = {
    __ModuleLoader__: {
      load(entry: { id: string; factory: (require: NodeRequire) => ClientModule }) {
        id = entry.id
        factory = entry.factory
      },
    },
    location: { origin: 'http://host.test' },
  }
  const code = readFileSync(new URL('../../lib/client.js', import.meta.url), 'utf8')
  runInNewContext(code, {
    window,
    console,
    fetch: fetchImpl,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    Date: clock.Date,
  }, { filename: 'lib/client.js' })
  assert.equal(id, 'dsh-superagent-workbench')
  assert.ok(factory)
  return factory(require)
}

function translator(dictionary: Record<string, string>): Translate {
  return (key, params) => {
    const template = dictionary[key] ?? key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/g, (match, name: string) => (
      name in params ? String(params[name]) : match
    ))
  }
}

interface CommandCall {
  agentId: string
  line: string
}

interface Harness {
  activities: ClientActivity[]
  registrations: SlotRegistration[]
  commandCalls: CommandCall[]
  content: SlotRegistration
  dock: SlotRegistration
  activity: ClientActivity
  dispose: () => void
}

interface ClientContextOptions {
  /** Override the command bridge's reply for one `/...` line. */
  onCommand?: (agentId: string, line: string) => unknown
}

function createClientContext(
  mod: ClientModule,
  language: 'en' | 'zh' = 'en',
  options: ClientContextOptions = {},
): Harness {
  const registrations: SlotRegistration[] = []
  const activities: ClientActivity[] = []
  const commandCalls: CommandCall[] = []
  const disposers: Array<() => void> = []
  const t = translator(mod.messages[language])
  const ctx: Record<string, unknown> = {
    slots: {
      inject(_name: string, register: () => () => void) {
        return register()
      },
      register(spec: SlotRegistration['spec'], component: unknown) {
        registrations.push({ spec, component: component as SlotRegistration['component'] })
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
        execute(agentId: string, line: string) {
          commandCalls.push({ agentId, line })
          if (options.onCommand !== undefined) return Promise.resolve(options.onCommand(agentId, line))
          return Promise.resolve({
            ok: true,
            value: {
              commandId: 'command-1',
              result: {
                kind: 'success',
                text: JSON.stringify({ stopRequested: true, message: 'Stop requested.' }),
              },
            },
          })
        },
      },
    },
    locale: {
      register() {
        return () => {}
      },
      bind() {
        return t
      },
    },
    effect(callback: () => (() => void) | void) {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    inject(names: readonly string[], callback: (scope: unknown) => void) {
      if (names.includes('sessionPanelActivities') && ctx.sessionPanelActivities !== undefined) callback(ctx)
    },
    sessionPanelActivities: {
      register(activity: ClientActivity) {
        activities.push(activity)
        return () => {}
      },
    },
  }
  mod.apply(ctx)
  const activity = activities.find(candidate => candidate.id === 'superagent.run')
  assert.ok(activity, 'the run activity section is registered')
  const content = registrations.find(
    registration => registration.spec.name === 'conversation.session.panel.activity.item.content'
      && registration.spec.key === 'superagent.run',
  )
  assert.ok(content, 'the expanded ticket body slot is registered')
  const dock = registrations.find(registration => registration.spec.name === 'conversation.input.dock')
  assert.ok(dock, 'the conversation input dock entry is registered')
  return {
    activities,
    registrations,
    commandCalls,
    content,
    dock,
    activity,
    dispose() {
      for (const dispose of [...disposers].reverse()) dispose()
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
    HTMLTextAreaElement: globals.HTMLTextAreaElement,
    Event: globals.Event,
    Node: globals.Node,
    IS_REACT_ACT_ENVIRONMENT: globals.IS_REACT_ACT_ENVIRONMENT,
  }
  globals.window = dom.window
  globals.document = dom.window.document
  globals.HTMLElement = dom.window.HTMLElement
  globals.HTMLTextAreaElement = dom.window.HTMLTextAreaElement
  globals.Event = dom.window.Event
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

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

/** Dispatch a real click in the jsdom document and let the async chain settle. */
async function click(element: Element | null | undefined): Promise<void> {
  assert.ok(element, 'the clicked element exists')
  await act(async () => {
    ;(element as HTMLElement).click()
  })
  await settle()
}

/** Type into a controlled textarea through React's input listener. */
async function typeIntoTextarea(element: HTMLTextAreaElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(globalThis.HTMLTextAreaElement.prototype, 'value')?.set
  assert.ok(setter, 'HTMLTextAreaElement value setter exists')
  await act(async () => {
    setter.call(element, value)
    element.dispatchEvent(new globalThis.Event('input', { bubbles: true }))
  })
}

/** A successful command result in the shape the Client `remote.commands` face returns. */
function commandSuccess(value: unknown = {}): unknown {
  return {
    ok: true,
    value: { commandId: 'command-1', result: { kind: 'success', text: JSON.stringify(value) } },
  }
}

/** A Host command failure carrying the Host's own readable error text. */
function commandError(text: string): unknown {
  return { ok: true, value: { commandId: 'command-1', result: { kind: 'error', text } } }
}

/** The parsed `/superagent-workspace` request of one recorded command call. */
function workspaceRequest(call: CommandCall): Record<string, unknown> {
  assert.ok(call.line.startsWith('/superagent-workspace '), `expected a workspace command, got ${call.line}`)
  return JSON.parse(call.line.slice('/superagent-workspace '.length)) as Record<string, unknown>
}

interface MountedComponent {
  container: HTMLElement
  unmount: () => Promise<void>
}

async function mountComponent(
  component: React.ComponentType<Record<string, unknown>>,
  props: Record<string, unknown>,
): Promise<MountedComponent> {
  const { restore } = installDom()
  const { createRoot } = await import('react-dom/client')
  const container = globalThis.document.createElement('div')
  globalThis.document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(React.createElement(component, props))
  })
  await settle()
  let unmounted = false
  return {
    container,
    async unmount() {
      if (unmounted) return
      unmounted = true
      await act(async () => {
        root.unmount()
      })
      container.remove()
      restore()
    },
  }
}

async function renderContent(
  harness: Harness,
  props: Record<string, unknown>,
  run: (container: HTMLElement) => void | Promise<void>,
): Promise<void> {
  const mounted = await mountComponent(harness.content.component, props)
  try {
    await run(mounted.container)
  } finally {
    await mounted.unmount()
  }
}

async function renderDock(
  harness: Harness,
  props: Record<string, unknown>,
  run: (container: HTMLElement) => void | Promise<void>,
): Promise<void> {
  const mounted = await mountComponent(harness.dock.component, props)
  try {
    await run(mounted.container)
  } finally {
    await mounted.unmount()
  }
}

function ticket(number: string, title: string, execution: string, state: RunActivityTicket['state']): RunActivityTicket {
  return {
    id: `demo/${number}`,
    number,
    title,
    execution,
    stage: execution === 'done' || execution === 'dropped'
      ? 'ended'
      : execution === 'pending' || execution === 'draft'
        ? 'idle'
        : execution === 'blocked'
          ? 'person'
          : 'working',
    state,
  }
}

function runFixture(overrides: Partial<RunActivityRun> = {}): RunActivityRun {
  return {
    id: 'run:demo',
    feature: 'demo',
    orchestrator: 'orchestrator-session-1',
    state: {
      feature: 'demo',
      hasSpec: true,
      stage: 'running',
      flags: [],
      counts: { total: 3, done: 1, blocked: 0, ready: 1 },
    },
    status: 'running',
    runStatus: 'running',
    startedAt: iso(1_800_000_000_000 - 5_000),
    updatedAt: iso(1_800_000_000_000 - 1_000),
    tickets: [
      ticket('01', 'Ready ticket with a deliberately very long title that must be ellipsized in the row', 'pending', 'inactive'),
      ticket('02', 'Blocked ticket', 'blocked', 'attention'),
      ticket('03', 'Review ticket', 'review', 'waiting'),
      ticket('04', 'Done ticket', 'done', 'done'),
      ticket('05', 'Running ticket', 'running', 'running'),
    ],
    ...overrides,
  }
}

function readFixture(runs: readonly RunActivityRun[], sessionId = 'session-1'): WorkspaceRunActivityRead {
  return { workspace: '/workspace/demo', sessionId, runs: [...runs] }
}

function waitingRun(overrides: Partial<RunActivityRun> = {}): RunActivityRun {
  return runFixture({
    status: 'waiting',
    runStatus: 'waiting-integration',
    state: {
      feature: 'demo',
      hasSpec: true,
      stage: 'waiting',
      flags: [],
      counts: { total: 2, done: 1, blocked: 0, ready: 0 },
    },
    waiting: {
      reason: 'waiting-integration',
      requests: [
        {
          requestId: 'queue-1',
          kind: 'integrate',
          task: '02',
          status: 'running',
          startedAt: iso(1_800_000_000_000 - 7_000),
        },
      ],
    },
    tickets: [
      ticket('01', 'Done ticket', 'done', 'done'),
      ticket('02', 'Ticket waiting for integration', 'review', 'waiting'),
    ],
    ...overrides,
  })
}

test('registers the run activity before subagents and reads lazily only while subscribed', async () => {
  const clock = createClock()
  const calls: FetchCall[] = []
  const mod = loadClient(async (input, init) => {
    calls.push({ url: input, ...(init === undefined ? {} : { init }) })
    return jsonResponse(readFixture([runFixture()]))
  }, clock)
  const harness = createClientContext(mod)

  assert.equal(harness.activity.id, 'superagent.run')
  assert.equal(harness.activity.order, 190)
  assert.equal(harness.activity.order! < 200, true, 'the section sorts before subagents (200)')
  assert.equal(harness.activity.showOnIsland === false, false, 'the section stays on the Session island')
  assert.equal(harness.activity.title(), 'Runs')

  const snapshot = harness.activity.observe('session-1')
  assert.equal(calls.length, 0, 'observe alone reads nothing; only a subscription starts the read')

  let notifications = 0
  const unsubscribe = snapshot.subscribe(() => { notifications += 1 })
  await settle()

  assert.equal(calls.length, 1)
  const url = new URL(calls[0]!.url)
  assert.equal(url.pathname, '/superagent-workbench/api/read')
  assert.equal(url.searchParams.get('action'), 'activity')
  assert.equal(url.searchParams.get('sessionId'), 'session-1')
  assert.equal(calls[0]!.init?.method, 'GET')

  const items = snapshot.getSnapshot()
  assert.equal(items.length, 1, 'one item per run, regardless of how many tickets/Workers the run has')
  assert.equal(items[0]!.id, 'run:demo')
  assert.equal(items[0]!.status, 'running')
  assert.match(items[0]!.text, /demo/)
  assert.match(items[0]!.text, /Orchestrator orchestrator-session-1/)
  assert.equal(items[0]!.action?.kind, 'expand')
  assert.equal(typeof items[0]!.time, 'number')
  assert.match(items[0]!.details?.description?.[0] ?? '', /1\/3 tickets done · 0 blocked · 1 ready/)
  assert.equal(harness.commandCalls.length, 0, 'reading the section never sends a write command')
  assert.equal(notifications, 1)

  // The island counts running/attention items (the DSH island's own rule).
  const islandCount = items.filter(item => item.status === 'running' || item.status === 'attention').length
  assert.equal(islandCount, 1)

  unsubscribe()
  assert.equal(clock.pending(), 0, 'unsubscribe clears the refresh timer')
  const afterUnsubscribe = calls.length
  clock.advance(1_000)
  clock.advance(1_000)
  await settle()
  assert.equal(calls.length, afterUnsubscribe, 'no read starts after unsubscribe')
  assert.equal(notifications, 1)
})

test('waiting-integration shows the queue request kind/task/elapsed and never renders as done', async () => {
  const clock = createClock()
  const mod = loadClient(async () => jsonResponse(readFixture([waitingRun()])), clock)
  const harness = createClientContext(mod, 'zh')
  const snapshot = harness.activity.observe('session-1')
  const unsubscribe = snapshot.subscribe(() => {})
  await settle()

  let item = snapshot.getSnapshot()[0]!
  assert.equal(item.status, 'waiting', 'the DSH state is waiting, not done')
  assert.notEqual(item.status, 'done')
  assert.equal(item.text.includes('· Done ticket'), false)
  assert.match(item.text, /等 integrate 02 · 已运行 7s/, 'the acceptance copy names the real queue request and elapsed time')
  assert.equal(item.time, 1_800_000_000_000 - 7_000, 'the trailing timestamp is the queue request startedAt')
  unsubscribe()
})

test('elapsed time refreshes every second and is anchored to the queue request startedAt', async () => {
  const clock = createClock()
  const startedAt = iso(clock.now() - 7_000)
  const mod = loadClient(async () => jsonResponse(readFixture([waitingRun({
    waiting: {
      reason: 'waiting-integration',
      requests: [{ requestId: 'queue-1', kind: 'integrate', task: '02', status: 'running', startedAt }],
    },
  })])), clock)
  const harness = createClientContext(mod, 'zh')
  const snapshot = harness.activity.observe('session-1')
  const unsubscribe = snapshot.subscribe(() => {})
  await settle()

  let item = snapshot.getSnapshot()[0]!
  assert.match(item.text, /等 integrate 02 · 已运行 7s/)
  assert.equal(item.time, clock.now() - 7_000, 'the trailing timestamp is the queue request startedAt')

  clock.advance(1_000)
  assert.match(snapshot.getSnapshot()[0]!.text, /等 integrate 02 · 已运行 8s/, 'the elapsed label updates after a second')
  await settle()
  clock.advance(1_000)
  assert.match(snapshot.getSnapshot()[0]!.text, /等 integrate 02 · 已运行 9s/)
  await settle()

  unsubscribe()
})

test('the orchestrator row summarizes a verification as one line with its command and elapsed time', async () => {
  const clock = createClock()
  const mod = loadClient(async () => jsonResponse(readFixture([waitingRun({
    waiting: {
      reason: 'waiting-integration',
      requests: [{
        requestId: 'queue-1',
        kind: 'verify',
        task: '02',
        status: 'running',
        startedAt: iso(clock.now() - 80_000),
        phase: 'verifying',
        detail: 'pnpm check',
        heartbeatAt: iso(clock.now() - 1_000),
      }],
    },
  })])), clock)
  const harness = createClientContext(mod, 'zh')
  const snapshot = harness.activity.observe('session-1')
  const unsubscribe = snapshot.subscribe(() => {})
  await settle()

  const item = snapshot.getSnapshot()[0]!
  assert.match(item.text, /验证中 pnpm check · 开始时间 \d{2}:\d{2}:\d{2} · 已运行 1:20/,
    'the row says what it verifies, when it started and its own m:ss elapsed time')
  assert.equal(item.text.includes('\n'), false, 'the row is exactly one line')
  assert.equal(item.text.includes('tests passed'), false, 'the output tail never reaches the panel')
  assert.equal((item.details?.description ?? []).join(' ').includes('tests passed'), false)
  unsubscribe()
})

test('the orchestrator row summarizes merging with the ticket and elapsed time', async () => {
  const clock = createClock()
  const mod = loadClient(async () => jsonResponse(readFixture([waitingRun({
    waiting: {
      reason: 'waiting-integration',
      requests: [{
        requestId: 'queue-1',
        kind: 'integrate',
        task: '02',
        status: 'running',
        startedAt: iso(clock.now() - 7_000),
        phase: 'merging',
      }],
    },
  })])), clock)
  const harness = createClientContext(mod, 'zh')
  const snapshot = harness.activity.observe('session-1')
  const unsubscribe = snapshot.subscribe(() => {})
  await settle()

  assert.match(snapshot.getSnapshot()[0]!.text, /合并中 02 · 7 秒/)
  unsubscribe()
})

test('the orchestrator row shows the readable merge wait reason while verification holds the lock', async () => {
  const clock = createClock()
  const mod = loadClient(async () => jsonResponse(readFixture([waitingRun({
    waiting: {
      reason: 'waiting-integration',
      requests: [{
        requestId: 'queue-1',
        kind: 'integrate',
        task: '02',
        status: 'running',
        startedAt: iso(clock.now() - 7_000),
        phase: 'waiting',
        detail: 'waiting: verify-in-progress',
      }],
    },
  })])), clock)
  const harness = createClientContext(mod, 'zh')
  const snapshot = harness.activity.observe('session-1')
  const unsubscribe = snapshot.subscribe(() => {})
  await settle()

  const text = snapshot.getSnapshot()[0]!.text
  assert.match(text, /waiting: verify-in-progress · 7 秒/,
    'the activity summary names the real wait reason instead of a bare merging row')
  assert.equal(text.includes('\n'), false, 'the wait reason stays on the one summary line')
  unsubscribe()
})

test('the orchestrator row summarizes a queued request by its queue position', async () => {
  const clock = createClock()
  const mod = loadClient(async () => jsonResponse(readFixture([waitingRun({
    waiting: {
      reason: 'waiting-integration',
      requests: [{
        requestId: 'queue-1',
        kind: 'integrate',
        task: '02',
        status: 'queued',
        position: 3,
      }],
    },
  })])), clock)
  const harness = createClientContext(mod, 'zh')
  const snapshot = harness.activity.observe('session-1')
  const unsubscribe = snapshot.subscribe(() => {})
  await settle()

  assert.match(snapshot.getSnapshot()[0]!.text, /等队列 · 第 3 位/)
  unsubscribe()
})

test('the orchestrator row counts in-flight Workers and shows idle without the word waiting', async () => {
  const clock = createClock()
  const busy = runFixture({
    tickets: [
      ticket('01', 'Running one', 'running', 'running'),
      ticket('02', 'Running two', 'running', 'running'),
    ],
  })
  const mod = loadClient(async () => jsonResponse(readFixture([busy])), clock)
  const harness = createClientContext(mod, 'zh')
  const snapshot = harness.activity.observe('session-1')
  const unsubscribe = snapshot.subscribe(() => {})
  await settle()
  assert.match(snapshot.getSnapshot()[0]!.text, /等 Worker · 2 个在跑/)
  unsubscribe()

  const idle = runFixture({
    tickets: [ticket('01', 'Done one', 'done', 'done')],
  })
  const idleMod = loadClient(async () => jsonResponse(readFixture([idle])), clock)
  const idleHarness = createClientContext(idleMod, 'zh')
  const idleSnapshot = idleHarness.activity.observe('session-1')
  const idleUnsubscribe = idleSnapshot.subscribe(() => {})
  await settle()
  const text = idleSnapshot.getSnapshot()[0]!.text
  assert.match(text, /空闲 · 即将结束/)
  assert.equal(/等待|等队列|等 Worker|waiting/i.test(text), false, 'idle copy never says waiting')
  idleUnsubscribe()
})

test('a stale verification summary disappears on the next read', async () => {
  const clock = createClock()
  let current = waitingRun({
    waiting: {
      reason: 'waiting-integration',
      requests: [{
        requestId: 'queue-1',
        kind: 'verify',
        task: '02',
        status: 'running',
        startedAt: iso(clock.now() - 5_000),
        phase: 'verifying',
        detail: 'pnpm check',
      }],
    },
  })
  const mod = loadClient(async () => jsonResponse(readFixture([current])), clock)
  const harness = createClientContext(mod, 'zh')
  const snapshot = harness.activity.observe('session-1')
  const unsubscribe = snapshot.subscribe(() => {})
  await settle()
  assert.match(snapshot.getSnapshot()[0]!.text, /验证中 pnpm check/)

  // The queue settled and the run moved on: the next read must not keep the
  // old "verifying" line (no cache, no sticky copy).
  current = runFixture({ tickets: [ticket('01', 'Running one', 'running', 'running')] })
  clock.advance(1_000)
  await settle()
  const text = snapshot.getSnapshot()[0]!.text
  assert.equal(text.includes('验证中'), false)
  assert.match(text, /等 Worker · 1 个在跑/)
  unsubscribe()
})

test('missing queue/run fields degrade to a readable line without throwing', async () => {
  const clock = createClock()
  const mod = loadClient(async () => jsonResponse(readFixture([waitingRun({
    waiting: {
      reason: 'waiting-integration',
      requests: [{ requestId: 'queue-1', kind: 'integrate', task: '02' }],
    },
  })])), clock)
  const harness = createClientContext(mod, 'zh')
  const snapshot = harness.activity.observe('session-1')
  const unsubscribe = snapshot.subscribe(() => {})
  await settle()

  const item = snapshot.getSnapshot()[0]!
  assert.match(item.text, /等队列/, 'a request without a status still says what it waits for')
  assert.equal(item.status, 'waiting')
  assert.equal(harness.commandCalls.length, 0, 'the degraded read still sent no write command')
  unsubscribe()
})

test('expands into ticket rows: number, ellipsized title, state icon, 28px height, no Worker name', async () => {
  const clock = createClock()
  const mod = loadClient(async () => jsonResponse(readFixture([runFixture()])), clock)
  const harness = createClientContext(mod)
  const snapshot = harness.activity.observe('session-1')
  const unsubscribe = snapshot.subscribe(() => {})
  await settle()
  const item = snapshot.getSnapshot()[0]!
  const t = translator(mod.messages.en)

  await renderContent(harness, { sessionId: 'session-1', itemId: item.id, t }, (container) => {
    const rows = Array.from(container.querySelectorAll('[data-run-activity-ticket]'))
    assert.equal(rows.length, 5)
    assert.deepEqual(
      rows.map(row => row.getAttribute('data-run-activity-ticket')),
      ['demo/05', 'demo/03', 'demo/02', 'demo/01', 'demo/04'],
      'the expanded ticket list puts non-terminal tickets first (number descending), then done/dropped (number descending)',
    )
    assert.deepEqual(rows.map(row => row.getAttribute('data-ticket-state')), [
      'running', 'waiting', 'attention', 'inactive', 'done',
    ])
    assert.ok(
      rows.findIndex(row => row.getAttribute('data-run-activity-ticket') === 'demo/01')
        < rows.findIndex(row => row.getAttribute('data-run-activity-ticket') === 'demo/04'),
      'a lower-numbered pending ticket still sorts above a done ticket',
    )
    const longRow = rows.find(row => row.getAttribute('data-run-activity-ticket') === 'demo/01')
    assert.ok(longRow, 'the pending long-title ticket row is rendered')
    assert.match(longRow!.textContent ?? '', /01/)
    assert.match(longRow!.textContent ?? '', /Ready ticket with a deliberately very long title/)
    for (const row of rows) {
      assert.equal((row as HTMLElement).style.height, '28px', 'every ticket row keeps the 28px height')
      assert.ok(row.querySelector('[data-run-activity-ticket-number]'))
      assert.ok(row.querySelector('[data-run-activity-ticket-title]'))
      const title = row.querySelector('[data-run-activity-ticket-title]') as HTMLElement
      assert.equal(title.style.textOverflow, 'ellipsis')
      assert.equal(title.style.whiteSpace, 'nowrap')
      assert.equal(title.style.overflow, 'hidden')
      const state = row.querySelector('[data-run-activity-ticket-state]')
      assert.ok(state, 'each ticket row carries a state icon')
      assert.ok(row.querySelector('[data-ticket-state-icon]'))
      assert.ok((state!.getAttribute('aria-label') ?? '').length > 0)
    }
    const text = container.textContent ?? ''
    assert.equal(/worker/i.test(text), false, 'no Worker name is rendered in the ticket rows')
    assert.equal(text.includes('orchestrator-session-1'), false)
  })
  unsubscribe()
})

test('draft tickets get their own 草稿 · 等你决定 group after the finalised tickets, with the count and the three next steps', async () => {
  const clock = createClock()
  const mod = loadClient(async () => jsonResponse(readFixture([runFixture({
    tickets: [
      ticket('01', 'Pending ticket', 'pending', 'inactive'),
      ticket('02', 'Done ticket', 'done', 'done'),
      ticket('03', 'Running ticket', 'running', 'running'),
      ticket('04', 'Dropped ticket', 'dropped', 'canceled'),
      ticket('05', 'Review ticket', 'review', 'waiting'),
      ticket('07', 'Draft seven', 'draft', 'inactive'),
      ticket('06', 'Draft six', 'draft', 'inactive'),
    ],
  })])), clock)
  const harness = createClientContext(mod, 'zh')
  const snapshot = harness.activity.observe('session-1')
  const unsubscribe = snapshot.subscribe(() => {})
  await settle()
  const item = snapshot.getSnapshot()[0]!

  for (const language of ['zh', 'en'] as const) {
    const dictionary = mod.messages[language]
    await renderContent(harness, {
      sessionId: 'session-1',
      itemId: item.id,
      t: translator(dictionary),
    }, (container) => {
      const groups = Array.from(container.querySelectorAll<HTMLElement>('[data-run-activity-ticket-group]'))
      assert.deepEqual(
        groups.map(group => group.getAttribute('data-run-activity-ticket-group')),
        ['finalised', 'draft'],
        'the draft group sits after the finalised ticket list',
      )
      const finalised = groups[0]!
      const draft = groups[1]!
      assert.equal(finalised.hasAttribute('data-run-activity-draft-group'), false)
      assert.ok(draft.hasAttribute('data-run-activity-draft-group'))
      assert.deepEqual(
        Array.from(finalised.querySelectorAll('[data-run-activity-ticket]'))
          .map(row => row.getAttribute('data-run-activity-ticket')),
        ['demo/05', 'demo/03', 'demo/01', 'demo/04', 'demo/02'],
        'the finalised ordering is unchanged: non-terminal first, then descending',
      )
      assert.deepEqual(
        Array.from(draft.querySelectorAll('[data-run-activity-ticket]'))
          .map(row => row.getAttribute('data-run-activity-ticket')),
        ['demo/07', 'demo/06'],
        'the draft tickets are only in the draft group, newest first',
      )
      assert.equal(container.querySelectorAll('[data-run-activity-ticket]').length, 7)

      const title = draft.querySelector('[data-run-activity-draft-title]')?.textContent?.trim() ?? ''
      const nextStep = draft.querySelector('[data-run-activity-draft-next-step]')?.textContent?.trim() ?? ''
      assert.equal(
        title,
        dictionary['activity.tickets.draft.title']!.replace('{count}', '2'),
        'the draft group title carries the count',
      )
      assert.equal(nextStep, dictionary['activity.tickets.draft.nextStep'])
      assert.equal(draft.getAttribute('aria-label'), title)
      if (language === 'zh') {
        assert.match(title, /草稿 · 等你决定（2）/u)
        assert.match(nextStep, /定稿/u)
        assert.match(nextStep, /调整/u)
        assert.match(nextStep, /不做/u)
      } else {
        assert.match(title, /Drafts · Awaiting your decision \(2\)/u)
        assert.match(nextStep, /Finalise/u)
        assert.match(nextStep, /Adjust/u)
        assert.match(nextStep, /Don’t do it/u)
        assert.match(nextStep, /cancel/u)
      }
    })
  }
  unsubscribe()
})

test('no draft tickets means no empty draft group; a draft-only run lists the draft group without an empty finalised list', async () => {
  const clock = createClock()

  const noDraftsMod = loadClient(async () => jsonResponse(readFixture([runFixture()])), clock)
  const noDraftsHarness = createClientContext(noDraftsMod, 'zh')
  const noDraftsSnapshot = noDraftsHarness.activity.observe('session-1')
  const noDraftsUnsubscribe = noDraftsSnapshot.subscribe(() => {})
  await settle()
  const noDraftsItem = noDraftsSnapshot.getSnapshot()[0]!
  await renderContent(noDraftsHarness, {
    sessionId: 'session-1',
    itemId: noDraftsItem.id,
    t: translator(noDraftsMod.messages.zh),
  }, (container) => {
    assert.equal(container.querySelector('[data-run-activity-draft-group]'), null, 'no draft means no empty draft group')
    assert.deepEqual(
      Array.from(container.querySelectorAll('[data-run-activity-ticket-group]'))
        .map(group => group.getAttribute('data-run-activity-ticket-group')),
      ['finalised'],
    )
    assert.equal((container.textContent ?? '').includes('等你决定'), false)
  })
  noDraftsUnsubscribe()

  const draftOnlyMod = loadClient(async () => jsonResponse(readFixture([runFixture({
    tickets: [
      ticket('01', 'Draft one', 'draft', 'inactive'),
      ticket('02', 'Draft two', 'draft', 'inactive'),
    ],
  })])), clock)
  const draftOnlyHarness = createClientContext(draftOnlyMod, 'en')
  const draftOnlySnapshot = draftOnlyHarness.activity.observe('session-1')
  const draftOnlyUnsubscribe = draftOnlySnapshot.subscribe(() => {})
  await settle()
  const draftOnlyItem = draftOnlySnapshot.getSnapshot()[0]!
  await renderContent(draftOnlyHarness, {
    sessionId: 'session-1',
    itemId: draftOnlyItem.id,
    t: translator(draftOnlyMod.messages.en),
  }, (container) => {
    assert.equal(container.querySelector('[data-run-activity-ticket-group="finalised"]'), null)
    assert.equal(container.querySelector('[data-run-activity-tickets-empty]'), null, 'a draft is still a ticket')
    const draft = container.querySelector<HTMLElement>('[data-run-activity-draft-group]')
    assert.ok(draft)
    assert.deepEqual(
      Array.from(draft.querySelectorAll('[data-run-activity-ticket]'))
        .map(row => row.getAttribute('data-run-activity-ticket')),
      ['demo/02', 'demo/01'],
    )
    assert.match(draft.querySelector('[data-run-activity-draft-title]')?.textContent ?? '', /Drafts · Awaiting your decision \(2\)/u)
  })
  draftOnlyUnsubscribe()

  const emptyMod = loadClient(async () => jsonResponse(readFixture([runFixture({ tickets: [] })])), clock)
  const emptyHarness = createClientContext(emptyMod, 'en')
  const emptySnapshot = emptyHarness.activity.observe('session-1')
  const emptyUnsubscribe = emptySnapshot.subscribe(() => {})
  await settle()
  const emptyItem = emptySnapshot.getSnapshot()[0]!
  await renderContent(emptyHarness, {
    sessionId: 'session-1',
    itemId: emptyItem.id,
    t: translator(emptyMod.messages.en),
  }, (container) => {
    assert.equal(container.querySelector('[data-run-activity-tickets-empty]')?.textContent?.trim(), 'No tickets')
    assert.equal(container.querySelector('[data-run-activity-ticket-group]'), null)
    assert.equal(container.querySelector('[data-run-activity-draft-group]'), null)
  })
  emptyUnsubscribe()
})

test('each draft ticket row offers 定稿 / 调整 / 取消 controls and 调整 shows the ticket file path', async () => {
  const clock = createClock()
  const mod = loadClient(async () => jsonResponse(readFixture([runFixture({
    tickets: [
      ticket('01', 'Pending one', 'pending', 'inactive'),
      ticket('06', 'Draft six', 'draft', 'inactive'),
    ],
  })])), clock)
  const harness = createClientContext(mod, 'en')
  const snapshot = harness.activity.observe('session-1')
  const unsubscribe = snapshot.subscribe(() => {})
  await settle()
  const item = snapshot.getSnapshot()[0]!

  await renderContent(harness, {
    sessionId: 'session-1',
    itemId: item.id,
    t: translator(mod.messages.en),
  }, async (container) => {
    const draft = container.querySelector<HTMLElement>('[data-run-activity-ticket-group="draft"]')
    const finalised = container.querySelector<HTMLElement>('[data-run-activity-ticket-group="finalised"]')
    assert.ok(draft, 'the draft group renders')
    assert.ok(finalised, 'the finalised group renders')
    assert.equal(finalised.querySelector('[data-ticket-draft-actions]'), null, 'finalised rows carry no draft controls')

    const actions = draft.querySelector<HTMLElement>('[data-ticket-draft-actions="demo/06"]')
    assert.ok(actions, 'the draft row carries its draft actions')
    const buttons = Array.from(actions.querySelectorAll<HTMLButtonElement>('button'))
    assert.equal(buttons.length, 3, '定稿 / 调整 / 取消 are three real buttons')
    const labels = (selector: string): string => (
      actions.querySelector<HTMLButtonElement>(selector)?.textContent?.trim() ?? ''
    )
    assert.equal(labels('[data-ticket-draft-finalise="demo/06"]'), 'Finalise')
    assert.equal(labels('[data-ticket-draft-adjust="demo/06"]'), 'Adjust')
    assert.equal(labels('[data-ticket-draft-cancel="demo/06"]'), 'Cancel')
    assert.match(
      actions.querySelector('[data-ticket-draft-finalise="demo/06"]')?.getAttribute('aria-label') ?? '',
      /Finalise draft ticket demo\/06/u,
    )

    assert.equal(actions.querySelector('[data-ticket-draft-path]'), null, '调整 starts collapsed')
    await click(actions.querySelector('[data-ticket-draft-adjust="demo/06"]'))
    const path = actions.querySelector<HTMLElement>('[data-ticket-draft-path="demo/06"]')
    assert.ok(path, '调整 shows the ticket file path')
    assert.equal(path.textContent?.trim(), '.scratch/demo/issues/06-*.md')
    assert.match(
      actions.querySelector('[data-ticket-draft-adjust-hint="demo/06"]')?.textContent ?? '',
      /Edit this ticket file/u,
    )
    assert.equal(actions.querySelector('[data-ticket-draft-adjust="demo/06"]')?.getAttribute('aria-expanded'), 'true')
    await click(actions.querySelector('[data-ticket-draft-adjust="demo/06"]'))
    assert.equal(actions.querySelector('[data-ticket-draft-path]'), null, '调整 toggles the path panel closed')

    // zh copy on the same buttons.
    const zh = mod.messages.zh
    assert.equal(zh['ticketDraft.finalise'], '定稿')
    assert.equal(zh['ticketDraft.adjust'], '调整')
    assert.equal(zh['ticketDraft.cancel'], '取消')
  })
  assert.equal(harness.commandCalls.length, 0, 'opening 调整 sends no command')
  unsubscribe()
})

test('the draft 定稿 button sends finalise-ticket through superagent-workspace and the refreshed read leaves the draft group', async () => {
  const clock = createClock()
  const pending = ticket('06', 'Draft six', 'pending', 'inactive')
  let current = readFixture([runFixture({
    tickets: [
      ticket('01', 'Pending one', 'pending', 'inactive'),
      ticket('06', 'Draft six', 'draft', 'inactive'),
    ],
  })])
  const mod = loadClient(async () => jsonResponse(current), clock)
  const harness = createClientContext(mod, 'en', {
    onCommand: (_agentId, line) => {
      assert.ok(line.startsWith('/superagent-workspace '), `定稿 goes to the workspace command, got ${line}`)
      const request = JSON.parse(line.slice('/superagent-workspace '.length)) as { action?: string }
      if (request.action === 'finalise-ticket') {
        current = readFixture([runFixture({ tickets: [pending] })])
      }
      return commandSuccess({})
    },
  })
  const snapshot = harness.activity.observe('session-1')
  const unsubscribe = snapshot.subscribe(() => {})
  await settle()
  const item = snapshot.getSnapshot()[0]!

  await renderContent(harness, {
    sessionId: 'session-1',
    itemId: item.id,
    t: translator(mod.messages.en),
  }, async (container) => {
    assert.ok(container.querySelector('[data-run-activity-draft-group]'), 'the draft group renders before 定稿')
    await click(container.querySelector('[data-ticket-draft-finalise="demo/06"]'))
    assert.equal(harness.commandCalls.length, 1, '定稿 sent exactly one command')
    assert.match(harness.commandCalls[0]!.line, /^\/superagent-workspace /u)
    assert.deepEqual(workspaceRequest(harness.commandCalls[0]!), {
      action: 'finalise-ticket',
      feature: 'demo',
      task: 'demo/06',
      workspace: '/workspace/demo',
    })
    assert.equal(container.querySelector('[data-run-activity-draft-group]'), null, 'the finalised ticket leaves the draft group')
    const row = container.querySelector('[data-run-activity-ticket="demo/06"]')
    assert.ok(row, 'the ticket is still listed after it became pending')
    assert.ok(row.closest('[data-run-activity-ticket-group="finalised"]'), 'the finalised list now carries the ticket')
  })
  unsubscribe()
})

test('the draft 取消 form refuses a blank reason, sends cancel-ticket with the reason, and the dropped ticket enters the cancelled list', async () => {
  const clock = createClock()
  const dropped = ticket('06', 'Draft six', 'dropped', 'canceled')
  let current = readFixture([runFixture({
    tickets: [
      ticket('01', 'Pending one', 'pending', 'inactive'),
      ticket('06', 'Draft six', 'draft', 'inactive'),
    ],
  })])
  const mod = loadClient(async () => jsonResponse(current), clock)
  const harness = createClientContext(mod, 'en', {
    onCommand: (_agentId, line) => {
      assert.ok(line.startsWith('/superagent-workspace '), `取消 goes to the workspace command, got ${line}`)
      const request = JSON.parse(line.slice('/superagent-workspace '.length)) as { action?: string }
      if (request.action === 'cancel-ticket') {
        current = readFixture([runFixture({ tickets: [dropped] })])
      }
      return commandSuccess({})
    },
  })
  const snapshot = harness.activity.observe('session-1')
  const unsubscribe = snapshot.subscribe(() => {})
  await settle()
  const item = snapshot.getSnapshot()[0]!

  await renderContent(harness, {
    sessionId: 'session-1',
    itemId: item.id,
    t: translator(mod.messages.en),
  }, async (container) => {
    await click(container.querySelector('[data-ticket-draft-cancel="demo/06"]'))
    const form = container.querySelector<HTMLElement>('[data-ticket-draft-cancel-form="demo/06"]')
    assert.ok(form, '取消 opens the inline reason form')
    assert.ok(form.querySelector('[data-ticket-draft-cancel-reason="demo/06"]'), 'the form carries a reason textarea')

    await click(form.querySelector('[data-ticket-draft-cancel-submit="demo/06"]'))
    assert.equal(harness.commandCalls.length, 0, 'a blank reason never sends a command')
    assert.equal(
      container.querySelector('[data-ticket-draft-error="demo/06"]')?.textContent,
      mod.messages.en['ticketDraft.cancelReasonRequired'],
      'the inline refusal names the missing reason',
    )

    const textarea = container.querySelector<HTMLTextAreaElement>('[data-ticket-draft-cancel-reason="demo/06"]')
    assert.ok(textarea)
    await typeIntoTextarea(textarea, '   ')
    await click(container.querySelector('[data-ticket-draft-cancel-submit="demo/06"]'))
    assert.equal(harness.commandCalls.length, 0, 'a whitespace-only reason still never sends a command')
    assert.ok(container.querySelector('[data-ticket-draft-error="demo/06"]'))

    await typeIntoTextarea(textarea, 'Not needed any more')
    await click(container.querySelector('[data-ticket-draft-cancel-submit="demo/06"]'))
    assert.equal(harness.commandCalls.length, 1, 'the filled reason sends exactly one command')
    assert.deepEqual(workspaceRequest(harness.commandCalls[0]!), {
      action: 'cancel-ticket',
      feature: 'demo',
      task: 'demo/06',
      reason: 'Not needed any more',
      workspace: '/workspace/demo',
    })
    assert.equal(container.querySelector('[data-run-activity-draft-group]'), null, 'the cancelled ticket leaves the draft group')
    const row = container.querySelector('[data-run-activity-ticket="demo/06"]')
    assert.ok(row, 'the cancelled ticket is still listed')
    assert.equal(row.getAttribute('data-ticket-state'), 'canceled')
    assert.ok(row.closest('[data-run-activity-ticket-group="finalised"]'), 'the cancelled ticket is now in the cancelled list')
  })
  unsubscribe()
})

test('a Host failure on a draft operation is shown inline in the run activity and the row stays', async () => {
  const clock = createClock()
  const mod = loadClient(async () => jsonResponse(readFixture([runFixture({
    tickets: [ticket('06', 'Draft six', 'draft', 'inactive')],
  })])), clock)
  const harness = createClientContext(mod, 'en', {
    onCommand: () => commandError('Task demo/06 was not found in feature "demo".'),
  })
  const snapshot = harness.activity.observe('session-1')
  const unsubscribe = snapshot.subscribe(() => {})
  await settle()
  const item = snapshot.getSnapshot()[0]!

  await renderContent(harness, {
    sessionId: 'session-1',
    itemId: item.id,
    t: translator(mod.messages.en),
  }, async (container) => {
    await click(container.querySelector('[data-ticket-draft-finalise="demo/06"]'))
    assert.equal(harness.commandCalls.length, 1)
    const error = container.querySelector('[data-ticket-draft-error="demo/06"]')
    assert.ok(error, 'the Host error is shown inline, not swallowed')
    assert.equal(error.getAttribute('role'), 'alert')
    assert.equal(error.textContent, 'Task demo/06 was not found in feature "demo".')
    assert.ok(container.querySelector('[data-run-activity-draft-group]'), 'the failed finalise leaves the draft row')
    assert.equal(
      (container.querySelector('[data-ticket-draft-finalise="demo/06"]') as HTMLButtonElement | null)?.disabled,
      false,
      'the control is enabled again after the Host error',
    )

    await click(container.querySelector('[data-ticket-draft-cancel="demo/06"]'))
    const textarea = container.querySelector<HTMLTextAreaElement>('[data-ticket-draft-cancel-reason="demo/06"]')
    assert.ok(textarea)
    await typeIntoTextarea(textarea, 'Drop it')
    await click(container.querySelector('[data-ticket-draft-cancel-submit="demo/06"]'))
    assert.equal(harness.commandCalls.length, 2)
    assert.equal(
      container.querySelector('[data-ticket-draft-error="demo/06"]')?.textContent,
      'Task demo/06 was not found in feature "demo".',
      'the 取消 Host error is shown in the same inline slot',
    )
  })
  unsubscribe()
})

test('the expanded Runs body renders every localized progress.activity entry and drops the fallback copy', async () => {
  const clock = createClock()
  const activity: NonNullable<RunActivityRun['activity']> = [
    {
      at: iso(clock.now() - 4_000),
      requestId: 'queue-1',
      phase: 'verifying',
      kind: 'integrate',
      task: '02',
      detail: 'pnpm check',
      text: '[queue] integrate 02 → verifying (pnpm check) · 4s elapsed',
    },
    {
      at: iso(clock.now() - 3_000),
      requestId: 'queue-1',
      phase: 'verifying',
      task: '02',
      output: '✓ 512 tests passed',
      text: '[queue] 02 output: ✓ 512 tests passed · 5s elapsed',
    },
    {
      at: iso(clock.now() - 2_000),
      requestId: 'queue-1',
      phase: 'preparing',
      kind: 'worktree',
      task: '03',
      text: '[queue] worktree 03 → preparing (create task worktree) · 0s elapsed',
    },
  ]
  const newestFirst = [...activity].reverse()
  const mod = loadClient(async () => jsonResponse(readFixture([waitingRun({ activity })])), clock)
  const harness = createClientContext(mod, 'en')
  const snapshot = harness.activity.observe('session-1')
  const unsubscribe = snapshot.subscribe(() => {})
  await settle()
  const item = snapshot.getSnapshot()[0]!
  assert.equal(item.text.includes('✓ 512 tests passed'), false, 'the one-line summary still never names the output tail')

  for (const [language, title, phrases] of [
    [
      'en',
      'Waiting progress',
      ['Preparing the worktree for 03', 'Verification output: ✓ 512 tests passed', 'Verifying pnpm check'],
    ],
    [
      'zh',
      '等待进度',
      ['正在准备 03 的 worktree', '验证输出：✓ 512 tests passed', '正在验证 pnpm check'],
    ],
  ] as const) {
    await renderContent(
      harness,
      { sessionId: 'session-1', itemId: item.id, t: translator(mod.messages[language]) },
      (container) => {
        assert.ok(container.querySelector('[data-run-activity-progress]'), 'the expanded body shows the progress log')
        assert.equal(container.querySelector('[data-run-activity-progress-title]')?.textContent, title)
        assert.equal(
          container.querySelector('[data-run-activity-progress-fallback]'),
          null,
          'the internal fallback note is gone',
        )
        assert.equal(
          /fallback|未写入 Session 事件流|not written to the Session event stream/i.test(container.textContent ?? ''),
          false,
        )
        const entries = Array.from(container.querySelectorAll('[data-run-activity-progress-entry]'))
        assert.equal(entries.length, 3, 'every recorded progress.activity entry is rendered')
        assert.deepEqual(
          entries.map(entry => entry.getAttribute('data-progress-phase')),
          ['preparing', 'verifying', 'verifying'],
          'the newest recorded entry is listed first',
        )
        for (const [index, entry] of entries.entries()) {
          const time = entry.querySelector('time')
          assert.ok(time, 'every progress line has its recorded time')
          assert.equal(time.getAttribute('dateTime'), newestFirst[index]!.at)
          assert.match(time.textContent ?? '', /^\d{2}:\d{2}:\d{2}$/)
          assert.equal(entry.querySelector('[data-run-activity-progress-text]')?.textContent, phrases[index])
        }
        assert.equal(
          /\[queue\]|→|0s elapsed|4s elapsed/.test(container.querySelector('[data-run-activity-progress]')?.textContent ?? ''),
          false,
          'the raw diagnostic text is never rendered',
        )
      },
    )
  }
  unsubscribe()
})

test('the Runs progress block keeps the full list and localizes every queue phase', async () => {
  const clock = createClock()
  const at = (secondsAgo: number): string => iso(clock.now() - secondsAgo * 1_000)
  const activity: NonNullable<RunActivityRun['activity']> = [
    { at: at(9), requestId: 'queue-1', phase: 'preparing', text: '[queue] worktree 04 → preparing (create task worktree) · 0s elapsed' },
    { at: at(8), requestId: 'queue-1', phase: 'merging', task: '04', text: '[queue] integrate 04 → merging · 0s elapsed' },
    { at: at(7), requestId: 'queue-1', phase: 'verifying', detail: 'pnpm check', text: '[queue] verify 04 → verifying (pnpm check) · 0s elapsed' },
    { at: at(6), requestId: 'queue-1', phase: 'cleanup', task: '04', text: '[queue] closeout 04 → cleanup · 0s elapsed' },
    { at: at(5), requestId: 'queue-1', phase: 'waiting', detail: 'waiting: verify-in-progress', text: '[queue] integrate 04 → waiting (waiting: verify-in-progress) · 0s elapsed' },
    { at: at(4), requestId: 'queue-1', phase: 'done', task: '04', text: '[queue] integrate 04 → done · 0s elapsed' },
    { at: at(3), requestId: 'queue-2', phase: 'queued', text: '[queue] integrate 05 is at queue position 2 (1 ahead) · 0s elapsed' },
    { at: at(2), requestId: 'queue-1', phase: 'verifying', output: '✓ 10 passed', text: '[queue] 04 output: ✓ 10 passed · 0s elapsed' },
    { at: at(1), requestId: 'queue-2', phase: 'unrecognized', text: 'unrecognized diagnostic line' },
  ]
  const newestFirst = [...activity].reverse()
  const mod = loadClient(async () => jsonResponse(readFixture([waitingRun({ activity })])), clock)
  const harness = createClientContext(mod, 'en')
  const snapshot = harness.activity.observe('session-1')
  const unsubscribe = snapshot.subscribe(() => {})
  await settle()
  const item = snapshot.getSnapshot()[0]!

  for (const [language, title, phrases] of [
    [
      'en',
      'Waiting progress',
      [
        'Waiting for progress',
        'Verification output: ✓ 10 passed',
        'Queued at position 2 · integrate 05 · 1 ahead',
        'Finished 04',
        'Waiting for waiting: verify-in-progress',
        'Cleaning up 04',
        'Verifying pnpm check',
        'Merging 04',
        'Preparing the worktree for 04',
      ],
    ],
    [
      'zh',
      '等待进度',
      [
        '等待进度',
        '验证输出：✓ 10 passed',
        '排队第 2 位 · integrate 05 · 前面还有 1 个',
        '已完成 04',
        '正在等待 waiting: verify-in-progress',
        '正在清理 04',
        '正在验证 pnpm check',
        '正在合并 04',
        '正在准备 04 的 worktree',
      ],
    ],
  ] as const) {
    await renderContent(
      harness,
      { sessionId: 'session-1', itemId: item.id, t: translator(mod.messages[language]) },
      (container) => {
        const section = container.querySelector('[data-run-activity-progress]')
        const heading = container.querySelector('[data-run-activity-progress-title]')
        assert.ok(section)
        assert.ok(heading)
        assert.equal(heading.textContent, title)
        assert.equal(section.getAttribute('aria-label'), title)
        assert.equal(/fallback|回退显示|未写入 Session 事件流/i.test(section.textContent ?? ''), false)
        const entries = Array.from(container.querySelectorAll('[data-run-activity-progress-entry]'))
        assert.equal(entries.length, activity.length, 'every recorded entry, across both requests, stays in the full list')
        for (const [index, entry] of entries.entries()) {
          const time = entry.querySelector('time')
          assert.ok(time, 'each entry keeps its recorded time')
          assert.equal(time.getAttribute('dateTime'), newestFirst[index]!.at)
          assert.match(time.textContent ?? '', /^\d{2}:\d{2}:\d{2}$/)
          assert.equal(entry.querySelector('[data-run-activity-progress-text]')?.textContent, phrases[index])
        }
        assert.equal(
          /\[queue\]|0s elapsed|fallback|回退显示/.test(section.textContent ?? ''),
          false,
          'the Runs list never renders the recorded diagnostic text',
        )
      },
    )
  }
  unsubscribe()
})

test('both waiting-progress views dedupe by structured fields, keep newest first and parse legacy text-only records', async () => {
  const clock = createClock()
  const at = (secondsAgo: number): string => iso(clock.now() - secondsAgo * 1_000)
  const activity: NonNullable<RunActivityRun['activity']> = [
    // The same structured cleanup record recorded twice with a different
    // elapsed suffix in its text: only the newest `at` survives.
    {
      at: at(60),
      requestId: 'request-15',
      phase: 'cleanup',
      task: '15',
      kind: 'closeout',
      text: '[queue] closeout 15 → cleanup · 0s elapsed',
    },
    {
      at: at(50),
      requestId: 'request-15',
      phase: 'cleanup',
      task: '15',
      kind: 'closeout',
      text: '[queue] closeout 15 → cleanup · 9s elapsed',
    },
    // Queue position 1 for two different tickets: the old phrase was
    // identical ("排队第 1 位"); the task number now names the ticket and the
    // request id keeps the rows apart.
    {
      at: at(49),
      requestId: 'request-15',
      phase: 'queued',
      task: '15',
      position: 1,
      ahead: 1,
      text: '[queue] 15 is at queue position 1 (1 ahead)',
    },
    {
      at: at(40),
      requestId: 'request-17',
      phase: 'queued',
      task: '17',
      position: 1,
      ahead: 1,
      text: '[queue] 17 is at queue position 1 (1 ahead)',
    },
    // The same task / position / ahead under another request id is a
    // different request and must not be folded into the row above.
    {
      at: at(30),
      requestId: 'request-17-retry',
      phase: 'queued',
      task: '17',
      position: 1,
      ahead: 1,
      text: '[queue] 17 is at queue position 1 (1 ahead)',
    },
    // A record written before structured fields existed: the known line shape
    // still parses into the same localized phrase.
    {
      at: at(20),
      requestId: 'request-legacy',
      phase: 'preparing',
      text: '[queue] worktree 16 → preparing (create task worktree) · 0s elapsed',
    },
  ]
  const newestFirst = [activity[5]!, activity[4]!, activity[3]!, activity[2]!, activity[1]!]
  const expectedTimes = newestFirst.map(entry => entry.at)
  const run = waitingRun({ orchestrator: 'session-1', activity })
  const mod = loadClient(async () => jsonResponse(readFixture([run], 'session-1')), clock)
  const harness = createClientContext(mod, 'en')
  const snapshot = harness.activity.observe('session-1')
  const unsubscribe = snapshot.subscribe(() => {})
  await settle()
  const item = snapshot.getSnapshot()[0]!

  const cases = [
    [
      'en',
      [
        'Preparing the worktree for 16',
        'Queued at position 1 · 17 · 1 ahead',
        'Queued at position 1 · 17 · 1 ahead',
        'Queued at position 1 · 15 · 1 ahead',
        'Cleaning up 15',
      ],
    ],
    [
      'zh',
      [
        '正在准备 16 的 worktree',
        '排队第 1 位 · 17 · 前面还有 1 个',
        '排队第 1 位 · 17 · 前面还有 1 个',
        '排队第 1 位 · 15 · 前面还有 1 个',
        '正在清理 15',
      ],
    ],
  ] as const

  const checkEntries = (
    container: HTMLElement,
    entrySelector: string,
    textSelector: string,
    phrases: readonly string[],
  ): void => {
    const entries = Array.from(container.querySelectorAll(entrySelector))
    assert.equal(entries.length, 5, 'the duplicate cleanup row is folded and every request stays separate')
    assert.deepEqual(
      entries.map(entry => entry.querySelector('time')?.getAttribute('dateTime')),
      expectedTimes,
      'both lists show the newest recorded entry first',
    )
    for (const [index, entry] of entries.entries()) {
      assert.equal(entry.querySelector(textSelector)?.textContent, phrases[index])
    }
    assert.equal(
      /\[queue\]|elapsed/.test(container.textContent ?? ''),
      false,
      'the raw diagnostic text (and its elapsed suffix) is never rendered',
    )
  }

  for (const [language, phrases] of cases) {
    await renderContent(
      harness,
      { sessionId: 'session-1', itemId: item.id, t: translator(mod.messages[language]) },
      (container) => {
        checkEntries(
          container,
          '[data-run-activity-progress-entry]',
          '[data-run-activity-progress-text]',
          phrases,
        )
      },
    )
    await renderDock(harness, { sessionId: 'session-1', t: translator(mod.messages[language]) }, async (container) => {
      const button = container.querySelector('[data-run-wait-dock-toggle]') as HTMLButtonElement | null
      assert.ok(button)
      await click(button)
      checkEntries(
        container,
        '[data-run-wait-dock-progress-entry]',
        '[data-run-wait-dock-progress-text]',
        phrases,
      )
    })
  }
  unsubscribe()
})

test('an inactive run has no built-in stop callback; a running run exposes the soft stop through superagent_run', async () => {
  const clock = createClock()
  const mod = loadClient(async () => jsonResponse(readFixture([runFixture()])), clock)
  const harness = createClientContext(mod)
  const snapshot = harness.activity.observe('session-1')
  const unsubscribe = snapshot.subscribe(() => {})
  await settle()

  const item = snapshot.getSnapshot()[0]!
  assert.equal(typeof item.onStop, 'function')
  await item.onStop!()
  assert.equal(harness.commandCalls.length, 1)
  const call = harness.commandCalls[0]!
  assert.equal(call.agentId, 'session-1')
  assert.match(call.line, /^\/superagent-run /)
  const request = JSON.parse(call.line.slice('/superagent-run '.length))
  assert.deepEqual(request, {
    action: 'stop',
    feature: 'demo',
    workspace: '/workspace/demo',
    mode: 'soft',
  })
  unsubscribe()
})

test('expanded stop control confirms twice, then sends the chosen soft or hard stop mode', async () => {
  const clock = createClock()
  const mod = loadClient(async () => jsonResponse(readFixture([runFixture()])), clock)
  const harness = createClientContext(mod)
  const snapshot = harness.activity.observe('session-1')
  const unsubscribe = snapshot.subscribe(() => {})
  await settle()
  const item = snapshot.getSnapshot()[0]!

  await renderContent(harness, { sessionId: 'session-1', itemId: item.id, t: translator(mod.messages.en) }, async (container) => {
    const button = container.querySelector('[data-run-activity-stop]') as HTMLButtonElement
    assert.ok(button, 'an active run offers a stop button in the expanded body')
    assert.match(button.textContent ?? '', /Stop run/)

    await act(async () => { button.click() })
    assert.equal(harness.commandCalls.length, 0, 'the first press only arms the confirmation')
    assert.equal(button.getAttribute('data-stop-state'), 'armed')
    assert.match(button.textContent ?? '', /Press again to stop/)

    await act(async () => { button.click() })
    await settle()
    assert.equal(harness.commandCalls.length, 1)
    let request = JSON.parse(harness.commandCalls[0]!.line.slice('/superagent-run '.length))
    assert.deepEqual(request, {
      action: 'stop',
      feature: 'demo',
      workspace: '/workspace/demo',
      mode: 'soft',
    })
    assert.equal(button.getAttribute('data-stop-state'), 'requested')
    assert.ok(container.querySelector('[data-run-activity-stop-notice]'))

    const hard = container.querySelector('input[type="radio"][value="hard"]') as HTMLInputElement
    await act(async () => { hard.click() })
    await act(async () => { button.click() })
    assert.equal(harness.commandCalls.length, 1, 'switching mode re-arms; the first press still does not send')
    assert.equal(button.getAttribute('data-stop-state'), 'armed')
    await act(async () => { button.click() })
    await settle()
    assert.equal(harness.commandCalls.length, 2)
    request = JSON.parse(harness.commandCalls[1]!.line.slice('/superagent-run '.length))
    assert.deepEqual(request, {
      action: 'stop',
      feature: 'demo',
      workspace: '/workspace/demo',
      mode: 'hard',
    })
  })
  unsubscribe()
})

test('the run activity list omits a run whose featureState is flagged archived', async () => {
  const clock = createClock()
  const archived = runFixture({ state: { ...runFixture().state!, stage: 'done', flags: ['archived'] } })
  const mod = loadClient(async () => jsonResponse(readFixture([archived])), clock)
  const harness = createClientContext(mod)
  const snapshot = harness.activity.observe('session-1')
  const unsubscribe = snapshot.subscribe(() => {})
  await settle()
  assert.equal(snapshot.getSnapshot().length, 0, 'an archived feature keeps no run activity item')
  unsubscribe()
})

test('readTickets orders non-terminal tickets first, then ticket number descending', async () => {
  const workspace = '/w/run-activity-order'
  const state = {
    workspace,
    features: [{
      feature: 'demo',
      hasSpec: true,
      stage: 'running',
      flags: [],
      counts: { total: 8, done: 2, blocked: 1, ready: 1 },
    }],
    archived: [],
  }
  const run = {
    workspace,
    feature: 'demo',
    planningSessionId: 'session-1',
    owner: 'session-1',
    status: 'running',
    startedAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:01:00.000Z',
    maxConcurrent: 1,
    tasks: {},
  }
  const task = (number: string, execution: string) => ({
    id: `demo/${number}`,
    number,
    title: `${execution} ticket`,
    execution,
    stage: 'ended',
  })
  const reader = createWorkspaceRunActivityReader({
    features: { read: async () => state } as never,
    // The shared Task listing is ticket-number ascending; readTickets reorders.
    tasks: {
      list: async () => ({
        workspace,
        feature: 'demo',
        tasks: [
          task('01', 'pending'),
          task('02', 'running'),
          task('03', 'review'),
          task('04', 'blocked'),
          task('05', 'needs-decision'),
          task('06', 'failed'),
          task('07', 'done'),
          task('08', 'dropped'),
        ],
      }),
    } as never,
    runs: {
      read: async () => ({
        version: 1,
        sessions: {},
        leases: {},
        runs: { [`${workspace}\u0000demo`]: run },
      }),
    } as never,
    queue: { read: async () => ({ version: 1, workspaces: {} }) } as never,
  })

  const result = await reader.read({ agent: {} as never, sessionId: 'session-1' })
  const tickets = result.runs[0]?.tickets ?? []
  assert.deepEqual(
    tickets.map(ticket => ticket.id),
    ['demo/06', 'demo/05', 'demo/04', 'demo/03', 'demo/02', 'demo/01', 'demo/08', 'demo/07'],
    'pending/running/review/blocked/needs-decision/failed come first (number descending), then dropped/done (number descending)',
  )
  assert.ok(
    tickets.findIndex(ticket => ticket.id === 'demo/01')
      < tickets.findIndex(ticket => ticket.id === 'demo/07'),
    'a lower-numbered pending ticket still sorts above a done ticket',
  )
})

test('the conversation dock is one localized line that expands in place to the full localized wait progress', async () => {
  const clock = createClock()
  const activity: NonNullable<RunActivityRun['activity']> = [
    {
      at: iso(clock.now() - 5_000),
      requestId: 'queue-1',
      phase: 'verifying',
      kind: 'integrate',
      task: '02',
      detail: 'pnpm check',
      text: '[queue] integrate 02 → verifying (pnpm check) · 5s elapsed',
    },
    {
      at: iso(clock.now() - 4_000),
      requestId: 'queue-1',
      phase: 'verifying',
      task: '02',
      output: '✓ 512 tests passed',
      text: '[queue] 02 output: ✓ 512 tests passed · 4s elapsed',
    },
    {
      at: iso(clock.now() - 3_000),
      requestId: 'queue-1',
      phase: 'preparing',
      kind: 'worktree',
      task: '03',
      text: '[queue] worktree 03 → preparing (create task worktree) · 0s elapsed',
    },
    // A record written before the queue recorder stored structured fields:
    // the known line shape is parsed into the same localized phrase.
    {
      at: iso(clock.now() - 2_000),
      requestId: 'queue-1',
      phase: 'preparing',
      text: '[queue] worktree 04 → preparing (create task worktree) · 0s elapsed',
    },
  ]
  const newestFirst = [...activity].reverse()
  const run = waitingRun({
    orchestrator: 'session-1',
    startedAt: iso(clock.now() - 12_000),
    activity,
    waiting: {
      reason: 'waiting-integration',
      requests: [{
        requestId: 'queue-1',
        kind: 'integrate',
        task: '02',
        status: 'running',
        startedAt: iso(clock.now() - 7_000),
        phase: 'verifying',
        detail: 'pnpm check',
      }],
    },
  })
  const mod = loadClient(async () => jsonResponse(readFixture([run], 'session-1')), clock)
  const harness = createClientContext(mod, 'en')

  assert.equal(harness.dock.spec.name, 'conversation.input.dock')
  assert.equal(harness.dock.spec.id, 'superagent.run.wait')
  assert.equal(harness.dock.spec.order, 30, 'the dock sits after todo / goal / queue')
  assert.equal(harness.dock.spec.locale, 'superagent-workbench')
  assert.equal(harness.dock.spec.label?.(), 'Run wait progress')
  for (const key of ['activity.dock.state.running', 'activity.dock.state.waiting-integration', 'activity.dock.state.waiting-review']) {
    assert.ok(mod.messages.en[key], `en has ${key}`)
    assert.ok(mod.messages.zh[key], `zh has ${key}`)
  }

  for (const [language, headlineCopy, phrases] of [
    [
      'zh',
      // The wait counts from the verify request's own startedAt (7s), not
      // from the whole run's startedAt (12s).
      `等待集成 · demo · 7 秒 — 正在验证 pnpm check · 现在 ${clockOf(clock)}`,
      [
        '正在准备 04 的 worktree',
        '正在准备 03 的 worktree',
        '验证输出：✓ 512 tests passed',
        '正在验证 pnpm check',
      ],
    ],
    [
      'en',
      `Waiting for integration · demo · 7s — Verifying pnpm check · now ${clockOf(clock)}`,
      [
        'Preparing the worktree for 04',
        'Preparing the worktree for 03',
        'Verification output: ✓ 512 tests passed',
        'Verifying pnpm check',
      ],
    ],
  ] as const) {
    await renderDock(harness, { sessionId: 'session-1', t: translator(mod.messages[language]) }, async (container) => {
      const section = container.querySelector<HTMLElement>('[data-run-wait-dock]')
      assert.ok(section, `the dock renders (${language})`)
      assert.equal(section.getAttribute('data-run-wait-dock'), 'run:demo')
      assert.equal(section.getAttribute('data-run-wait-dock-state'), 'waiting-integration')
      const button = section.querySelector<HTMLButtonElement>('[data-run-wait-dock-toggle]')
      assert.ok(button, 'the whole line is a button')
      assert.equal(button.type, 'button')
      assert.equal(button.getAttribute('aria-expanded'), 'false', 'collapsed by default')
      assert.ok(button.getAttribute('aria-controls'), 'the toggle names the list it controls')
      const headline = section.querySelector<HTMLElement>('[data-run-wait-dock-headline]')
      assert.ok(headline)
      assert.equal(headline.textContent, headlineCopy)
      assert.equal(button.getAttribute('title'), headlineCopy, 'the hover tooltip carries the full line')
      assert.equal(headline.style.whiteSpace, 'nowrap')
      assert.equal(headline.style.overflow, 'hidden')
      assert.equal(headline.style.textOverflow, 'ellipsis')
      assert.equal(section.style.fontSize, '12px')
      assert.equal(section.style.color, 'var(--dsw-alias-label-secondary)')
      assert.equal(section.style.border, '', 'the dock has no border')
      assert.equal(section.style.background, '', 'the dock has no background')
      assert.equal(section.style.boxSizing, 'border-box')
      assert.match(section.style.width, /dsh-composer-side-clearance/)
      assert.match(section.style.width, /dsh-composer-dock-inset/)
      assert.match(section.style.maxWidth, /dsh-composer-card-max-width/)
      assert.equal(section.style.padding, '0 var(--dsh-composer-dock-inset)')
      assert.match(section.style.margin, /auto/, 'the dock is centered inside the composer column')
      assert.equal(button.style.borderWidth, '0px', 'the button adds no border')
      assert.equal(button.style.backgroundColor, 'transparent', 'the button adds no background')
      assert.equal(button.style.whiteSpace, 'nowrap')
      assert.equal(button.style.overflow, 'hidden')
      assert.equal(button.style.textOverflow, 'ellipsis')
      assert.equal(section.querySelector('[data-run-wait-dock-activity]'), null, 'no raw activity line is shown')
      assert.equal(section.querySelector('[data-run-wait-dock-history]'), null, 'no earlier-progress fold is shown')
      const collapsedList = section.querySelector<HTMLElement>('[data-run-wait-dock-progress]')
      assert.ok(collapsedList)
      assert.equal(collapsedList.hidden, true, 'the list is collapsed by default')
      assert.equal(section.querySelectorAll('[data-run-wait-dock-progress-entry]').length, 0)
      assert.equal(
        /\[queue\]|→|0s elapsed|更早的等待进度|Earlier waiting progress/.test(section.textContent ?? ''),
        false,
        'the raw diagnostic text never reaches the dock',
      )
      assert.equal(/12s|12 秒/.test(headlineCopy), false, 'elapsed is the verify request\'s, not the whole run\'s')

      await click(button)
      assert.equal(button.getAttribute('aria-expanded'), 'true', 'clicking the line expands it in place')
      const list = section.querySelector<HTMLElement>('[data-run-wait-dock-progress]')
      assert.ok(list, 'the expanded list is in place under the line')
      assert.equal(list.hidden, false, 'the list is now visible')
      assert.equal(list.id, button.getAttribute('aria-controls'), 'aria-controls names the list')
      assert.match(list.style.maxHeight, /dsh-conversation-viewport-height/, 'the expanded list is capped to the conversation viewport')
      assert.match(list.style.maxHeight, /\/ ?2|0\.5/, 'the cap is half of the conversation viewport')
      assert.equal(list.style.overflowY, 'auto', 'a long progress list scrolls inside its cap')
      assert.equal(list.style.overscrollBehavior, 'contain')
      const entries = Array.from(section.querySelectorAll('[data-run-wait-dock-progress-entry]'))
      assert.equal(entries.length, 4, 'every recorded entry is shown, including earlier ones')
      for (const [index, entry] of entries.entries()) {
        const time = entry.querySelector('time')
        assert.ok(time)
        assert.equal(time.getAttribute('dateTime'), newestFirst[index]!.at)
        assert.match(time.textContent ?? '', /^\d{2}:\d{2}:\d{2}$/)
        assert.equal(entry.querySelector('[data-run-wait-dock-progress-text]')?.textContent, phrases[index])
      }
      assert.equal(
        /\[queue\]|→|0s elapsed|更早的等待进度|Earlier waiting progress/.test(list.textContent ?? ''),
        false,
        'the expanded list shows localized phrases, not the raw text',
      )

      await click(button)
      assert.equal(button.getAttribute('aria-expanded'), 'false', 'clicking the line again collapses it')
      assert.equal(list.hidden, true, 'the list is hidden again')
      assert.equal(section.querySelectorAll('[data-run-wait-dock-progress-entry]').length, 0)
    })
  }
  assert.equal(harness.commandCalls.length, 0, 'the dock never sends a Host command')
})

test('the conversation dock renders nothing for a terminal, archived or non-owned run', async () => {
  const clock = createClock()
  const archived = runFixture({
    orchestrator: 'session-1',
    state: { ...runFixture().state!, flags: ['archived'] },
  })
  const cases: Array<[string, readonly RunActivityRun[]]> = [
    ['no run', []],
    ['another Session owns the run', [runFixture({ orchestrator: 'someone-else' })]],
    ['a completed run', [runFixture({ orchestrator: 'session-1', status: 'done', runStatus: 'completed' })]],
    ['a stopped run', [runFixture({
      orchestrator: 'session-1',
      status: 'canceled',
      runStatus: 'stopped',
      stopReason: 'soft-stop',
    })]],
    ['a needs-decision run', [runFixture({
      orchestrator: 'session-1',
      status: 'attention',
      runStatus: 'needs-decision',
    })]],
    ['an archived active run', [archived]],
  ]
  for (const [name, runs] of cases) {
    const mod = loadClient(async () => jsonResponse(readFixture(runs, 'session-1')), clock)
    const harness = createClientContext(mod)
    await renderDock(harness, { sessionId: 'session-1', t: translator(mod.messages.en) }, (container) => {
      assert.equal(container.querySelector('[data-run-wait-dock]'), null, name)
    })
  }
})

test('the conversation dock shows a waiting-review run and anchors elapsed at run.startedAt', async () => {
  const clock = createClock()
  const run = runFixture({
    orchestrator: 'session-1',
    status: 'waiting',
    runStatus: 'waiting-review',
    startedAt: iso(clock.now() - 65_000),
    updatedAt: iso(clock.now() - 1_000),
    waiting: { reason: 'waiting-review', requests: [] },
  })
  const mod = loadClient(async () => jsonResponse(readFixture([run], 'session-1')), clock)
  const harness = createClientContext(mod, 'en')

  for (const [language, copy] of [
    ['zh', `等待验收 · demo · 1 分 5 秒 — 正在等待整体验收 · 现在 ${clockOf(clock)}`],
    ['en', `Waiting for review · demo · 1m 5s — Waiting for the overall review · now ${clockOf(clock)}`],
  ] as const) {
    await renderDock(harness, { sessionId: 'session-1', t: translator(mod.messages[language]) }, (container) => {
      const section = container.querySelector<HTMLElement>('[data-run-wait-dock]')
      assert.ok(section, `the waiting-review dock renders (${language})`)
      assert.equal(section.getAttribute('data-run-wait-dock-state'), 'waiting-review')
      assert.equal(section.querySelector('[data-run-wait-dock-headline]')?.textContent, copy)
      assert.equal(section.querySelector('[data-run-wait-dock-toggle]')?.getAttribute('title'), copy)
    })
  }
  assert.equal(harness.commandCalls.length, 0)
})

test('the conversation dock shows a running owned run as one line with its localized Worker summary', async () => {
  const clock = createClock()
  const run = runFixture({
    orchestrator: 'session-1',
    startedAt: iso(clock.now() - 12_000),
    updatedAt: iso(clock.now() - 1_000),
  })
  const mod = loadClient(async () => jsonResponse(readFixture([run], 'session-1')), clock)
  const harness = createClientContext(mod, 'zh')

  for (const [language, copy, emptyCopy] of [
    ['zh', `运行中 · demo · 12 秒 — 等 Worker · 1 个在跑 · 现在 ${clockOf(clock)}`, '暂无等待进度'],
    ['en', `Running · demo · 12s — Waiting for Workers · 1 running · now ${clockOf(clock)}`, 'No waiting progress yet'],
  ] as const) {
    await renderDock(harness, { sessionId: 'session-1', t: translator(mod.messages[language]) }, async (container) => {
      const section = container.querySelector<HTMLElement>('[data-run-wait-dock]')
      assert.ok(section)
      assert.equal(section.getAttribute('data-run-wait-dock-state'), 'running')
      assert.equal(section.querySelector('[data-run-wait-dock-headline]')?.textContent, copy)
      assert.equal(section.querySelector('[data-run-wait-dock-activity]'), null)
      assert.equal(section.querySelector('[data-run-wait-dock-history]'), null)
      assert.equal(section.querySelector<HTMLElement>('[data-run-wait-dock-progress]')?.hidden, true)
      const button = section.querySelector<HTMLButtonElement>('[data-run-wait-dock-toggle]')
      assert.ok(button)
      await click(button)
      assert.equal(button.getAttribute('aria-expanded'), 'true')
      assert.equal(section.querySelector('[data-run-wait-dock-empty]')?.textContent, emptyCopy)
    })
  }
})

test('the dock reads the shared activity route lazily and its registration disposer clears the timer', async () => {
  const clock = createClock()
  const calls: FetchCall[] = []
  const activity: NonNullable<RunActivityRun['activity']> = [
    {
      at: iso(clock.now() - 2_000),
      requestId: 'queue-1',
      phase: 'verifying',
      kind: 'integrate',
      task: '45',
      detail: 'pnpm check',
      text: '[queue] integrate 45 → verifying',
    },
  ]
  const run = waitingRun({ orchestrator: 'session-1', activity })
  const mod = loadClient(async (input, init) => {
    calls.push({ url: input, ...(init === undefined ? {} : { init }) })
    return jsonResponse(readFixture([run], 'session-1'))
  }, clock)
  const harness = createClientContext(mod)
  assert.equal(calls.length, 0, 'applying the plugin reads nothing by itself')
  assert.equal(clock.pending(), 0, 'applying the plugin starts no timer')

  const mounted = await mountComponent(harness.dock.component, {
    sessionId: 'session-1',
    t: translator(mod.messages.en),
  })
  try {
    assert.equal(calls.length, 1, 'mounting the dock subscribes and reads once')
    const url = new URL(calls[0]!.url)
    assert.equal(url.pathname, '/superagent-workbench/api/read')
    assert.equal(url.searchParams.get('action'), 'activity')
    assert.equal(url.searchParams.get('sessionId'), 'session-1')
    assert.equal(calls[0]!.init?.method, 'GET')
    assert.equal(clock.pending(), 1, 'one shared refresh timer while mounted')
    assert.match(
      mounted.container.querySelector('[data-run-wait-dock-headline]')?.textContent ?? '',
      /7s/,
      'the elapsed label counts from the waiting queue request startedAt',
    )

    await act(async () => {
      clock.advance(1_000)
    })
    await settle()
    assert.match(
      mounted.container.querySelector('[data-run-wait-dock-headline]')?.textContent ?? '',
      /8s/,
      'the shared tick refreshes the elapsed label',
    )
  } finally {
    await mounted.unmount()
  }
  assert.equal(clock.pending(), 0, 'unmount clears the refresh timer')
  const afterUnmount = calls.length
  await act(async () => {
    clock.advance(1_000)
  })
  await settle()
  assert.equal(calls.length, afterUnmount, 'the unmounted dock starts no more reads')

  const mountedAgain = await mountComponent(harness.dock.component, {
    sessionId: 'session-1',
    t: translator(mod.messages.en),
  })
  try {
    assert.equal(clock.pending(), 1)
    harness.dispose()
    assert.equal(clock.pending(), 0, 'the registration disposer stops the mounted dock timer')
    const beforeDispose = calls.length
    await act(async () => {
      clock.advance(1_000)
    })
    await settle()
    assert.equal(calls.length, beforeDispose, 'no read survives the registration disposer')
  } finally {
    await mountedAgain.unmount()
  }
})


test('the wait dock shows a running verification\'s own start time, m:ss elapsed and live tail', async () => {
  const clock = createClock()
  const startedAt = iso(clock.now() - 83_000)
  const run = waitingRun({
    orchestrator: 'session-1',
    // The run began ten minutes ago: its elapsed time must not become the
    // verification's elapsed time.
    startedAt: iso(clock.now() - 600_000),
    waiting: {
      reason: 'waiting-integration',
      requests: [{
        requestId: 'queue-verify',
        kind: 'verify',
        task: '02',
        status: 'running',
        startedAt,
        phase: 'verifying',
        detail: 'pnpm check',
        heartbeatAt: iso(clock.now() - 1_000),
        outputTail: 'line one\nline two\nlast tail line',
      }],
    },
  })
  const mod = loadClient(async () => jsonResponse(readFixture([run], 'session-1')), clock)
  const harness = createClientContext(mod, 'zh')
  await renderDock(harness, { sessionId: 'session-1', t: translator(mod.messages.zh) }, async (container) => {
    assert.match(
      container.querySelector('[data-run-wait-dock-headline]')?.textContent ?? '',
      /等待集成 · demo · 1 分 23 秒 — 正在验证 pnpm check/,
      'the dock elapsed counts from the verify request startedAt, not the 10 minute run',
    )
    const button = container.querySelector<HTMLButtonElement>('[data-run-wait-dock-toggle]')
    assert.ok(button)
    assert.equal(container.querySelector('[data-run-wait-dock-verification]'), null, 'collapsed by default')
    await click(button)
    const block = container.querySelector<HTMLElement>('[data-run-wait-dock-verification]')
    assert.ok(block, 'the expanded dock renders the verification block')
    assert.equal(block.getAttribute('data-verification-status'), 'running')
    assert.equal(block.getAttribute('data-verification-outcome'), '')
    assert.equal(
      block.querySelector('[data-run-wait-dock-verification-command]')?.textContent,
      '验证 · pnpm check',
      'the block names the verification command',
    )
    const started = block.querySelector<HTMLTimeElement>('[data-run-wait-dock-verification-started]')
    assert.ok(started, 'the block shows the verification start time')
    assert.equal(started.getAttribute('dateTime'), startedAt)
    assert.equal(started.textContent, `开始时间 ${clockAt(clock.now() - 83_000)}`)
    assert.equal(
      block.querySelector('[data-run-wait-dock-verification-elapsed]')?.textContent,
      '已运行 1:23',
      'the elapsed label is the request-scoped m:ss time',
    )
    assert.equal(
      block.querySelector('[data-run-wait-dock-output-tail]')?.textContent,
      'line one\nline two\nlast tail line',
      'the live tail shows the newest lines while the command runs',
    )
    assert.equal(block.querySelector('[data-run-wait-dock-output-empty]'), null)
    assert.equal(block.querySelector('[data-run-wait-dock-verification-result]'), null,
      'no result is shown before the verification settles')

    await act(async () => {
      clock.advance(1_000)
    })
    await settle()
    assert.equal(
      container.querySelector('[data-run-wait-dock-verification-elapsed]')?.textContent,
      '已运行 1:24',
      'the m:ss elapsed label advances each second from the verify request startedAt',
    )
    assert.equal(
      container.querySelector('[data-run-wait-dock-output-tail]')?.textContent,
      'line one\nline two\nlast tail line',
      'the tail stays the same until a newer tail arrives',
    )
  })
  assert.equal(harness.commandCalls.length, 0, 'the verification block is read-only')
})

test('the wait dock shows 暂无输出 when a running verification produced no output, and caps a long tail', async () => {
  const clock = createClock()
  const empty = waitingRun({
    orchestrator: 'session-1',
    waiting: {
      reason: 'waiting-integration',
      requests: [{
        requestId: 'queue-verify',
        kind: 'verify',
        task: '02',
        status: 'running',
        startedAt: iso(clock.now() - 5_000),
        phase: 'verifying',
        detail: 'pnpm check',
      }],
    },
  })
  for (const [language, emptyCopy] of [['zh', '暂无输出'], ['en', 'No output yet']] as const) {
    const mod = loadClient(async () => jsonResponse(readFixture([empty], 'session-1')), clock)
    const harness = createClientContext(mod, language)
    await renderDock(harness, { sessionId: 'session-1', t: translator(mod.messages[language]) }, async (container) => {
      await click(container.querySelector('[data-run-wait-dock-toggle]'))
      const block = container.querySelector('[data-run-wait-dock-verification]')
      assert.ok(block)
      assert.equal(block.querySelector('[data-run-wait-dock-output-tail]'), null)
      assert.equal(
        block.querySelector('[data-run-wait-dock-output-empty]')?.textContent,
        emptyCopy,
        'no output is an explicit copy, not an empty block',
      )
    })
  }

  // A hand-built read with an oversized tail is still bounded to the newest
  // 20 lines and 500 characters per line.
  const longTail = [
    ...Array.from({ length: 30 }, (_, index) => `old line ${index}`),
    'x'.repeat(1_000),
  ].join('\n')
  const capped = waitingRun({
    orchestrator: 'session-1',
    waiting: {
      reason: 'waiting-integration',
      requests: [{
        requestId: 'queue-verify',
        kind: 'verify',
        task: '02',
        status: 'running',
        startedAt: iso(clock.now() - 5_000),
        phase: 'verifying',
        detail: 'pnpm check',
        outputTail: longTail,
      }],
    },
  })
  const mod = loadClient(async () => jsonResponse(readFixture([capped], 'session-1')), clock)
  const harness = createClientContext(mod, 'en')
  await renderDock(harness, { sessionId: 'session-1', t: translator(mod.messages.en) }, async (container) => {
    await click(container.querySelector('[data-run-wait-dock-toggle]'))
    const tail = container.querySelector('[data-run-wait-dock-output-tail]')?.textContent ?? ''
    const lines = tail.split('\n')
    assert.equal(lines.length, 20, 'only the newest 20 lines are rendered')
    assert.equal(lines[0], 'old line 11', 'the oldest shown line is the bounded tail start')
    assert.equal(lines.at(-1)?.length, 500, 'one long line is truncated to its length budget')
  })
})

test('the wait dock shows the settled verification result, duration and full log path', async () => {
  const clock = createClock()
  const startedAt = iso(clock.now() - 90_000)
  const finishedAt = iso(clock.now() - 7_000)
  const logPath = '.scratch/demo/verifications/02-2026-12-28T09-00-00-000Z.log'
  const verification = {
    requestId: 'queue-verify',
    kind: 'verify',
    task: '02',
    status: 'done',
    startedAt,
    finishedAt,
    phase: 'done',
    detail: 'pnpm check',
    outcome: 'passed',
    durationMs: 83_000,
    logPath,
    logPaths: [logPath],
    summary: 'Post-integration verification passed for demo/02.',
    outputTail: 'all green',
  }
  // The verify request settled and the run moved on to the overall review:
  // the wait object has no pending request but the verification is still shown.
  const run = waitingRun({
    orchestrator: 'session-1',
    status: 'waiting',
    runStatus: 'waiting-review',
    waiting: { reason: 'waiting-review', requests: [] },
    verification,
  })
  assert.equal(isWorkspaceRunActivityRead(readFixture([run], 'session-1')), true,
    'the contract accepts a run carrying a verification projection')

  const mod = loadClient(async () => jsonResponse(readFixture([run], 'session-1')), clock)
  const harness = createClientContext(mod, 'zh')
  await renderDock(harness, { sessionId: 'session-1', t: translator(mod.messages.zh) }, async (container) => {
    await click(container.querySelector('[data-run-wait-dock-toggle]'))
    const block = container.querySelector<HTMLElement>('[data-run-wait-dock-verification]')
    assert.ok(block, 'the verification result stays after the wait ends')
    assert.equal(block.getAttribute('data-verification-status'), 'done')
    assert.equal(block.getAttribute('data-verification-outcome'), 'passed')
    assert.equal(block.querySelector('[data-run-wait-dock-verification-result]')?.textContent, '验证通过')
    assert.equal(block.querySelector('[data-run-wait-dock-verification-duration]')?.textContent
      ?? block.querySelector('[data-run-wait-dock-verification-elapsed]')?.textContent, '耗时 1:23')
    assert.equal(block.querySelector('[data-run-wait-dock-log-path]')?.textContent, logPath,
      'the complete workspace-relative log path is shown, not a file name')
    assert.equal(
      block.querySelector('[data-run-wait-dock-verification-summary]')?.textContent,
      'Post-integration verification passed for demo/02.',
    )
    assert.equal(block.querySelector('[data-run-wait-dock-verification-started]')
      ?.textContent, `开始时间 ${clockAt(clock.now() - 90_000)}`)
    assert.equal(block.querySelector('[data-run-wait-dock-output-tail]')?.textContent, 'all green')
  })
})

test('the wait dock reads a terminal wait request result and shows a failed verification', async () => {
  const clock = createClock()
  const startedAt = iso(clock.now() - 40_000)
  const finishedAt = iso(clock.now() - 28_000)
  const logPath = '.scratch/demo/verifications/02-2026-12-28T09-02-00-000Z.log'
  const run = waitingRun({
    orchestrator: 'session-1',
    waiting: {
      reason: 'waiting-integration',
      requests: [{
        requestId: 'queue-verify',
        kind: 'verify',
        task: '02',
        status: 'done',
        startedAt,
        finishedAt,
        phase: 'done',
        detail: 'pnpm check',
        outcome: 'failed',
        durationMs: 12_000,
        logPath,
        summary: 'Post-integration verification failed for demo/02: 1 failing test.',
        outputTail: '✖ one failing test',
      }],
    },
  })
  let mod = loadClient(async () => jsonResponse(readFixture([run], 'session-1')), clock)
  let harness = createClientContext(mod, 'zh')
  await renderDock(harness, { sessionId: 'session-1', t: translator(mod.messages.zh) }, async (container) => {
    await click(container.querySelector('[data-run-wait-dock-toggle]'))
    const block = container.querySelector<HTMLElement>('[data-run-wait-dock-verification]')
    assert.ok(block)
    assert.equal(block.getAttribute('data-verification-outcome'), 'failed')
    assert.equal(block.querySelector('[data-run-wait-dock-verification-result]')?.textContent, '验证失败')
    assert.equal(block.querySelector('[data-run-wait-dock-verification-elapsed]')?.textContent, '耗时 0:12')
    assert.equal(block.querySelector('[data-run-wait-dock-log-path]')?.textContent, logPath)
    assert.match(block.querySelector('[data-run-wait-dock-output-tail]')?.textContent ?? '', /one failing test/)
  })

  mod = loadClient(async () => jsonResponse(readFixture([run], 'session-1')), clock)
  harness = createClientContext(mod, 'en')
  await renderDock(harness, { sessionId: 'session-1', t: translator(mod.messages.en) }, async (container) => {
    await click(container.querySelector('[data-run-wait-dock-toggle]'))
    const block = container.querySelector<HTMLElement>('[data-run-wait-dock-verification]')
    assert.ok(block)
    assert.equal(block.querySelector('[data-run-wait-dock-verification-result]')?.textContent, 'Verification failed')
    assert.equal(block.querySelector('[data-run-wait-dock-verification-elapsed]')?.textContent, 'duration 0:12')
  })
})
