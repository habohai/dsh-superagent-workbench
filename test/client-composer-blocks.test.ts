import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const require = createRequire(import.meta.url)

type Translate = (key: string, params?: Record<string, string | number>) => string

interface ClientModule {
  name: string
  inject: readonly string[]
  apply(ctx: unknown): void
  messages: { zh: Record<string, string>; en: Record<string, string> }
}

function loadClient(): ClientModule {
  let factory: ((require: NodeRequire) => ClientModule) | undefined
  const window = {
    __ModuleLoader__: {
      load(entry: { factory: (require: NodeRequire) => ClientModule }) {
        factory = entry.factory
      },
    },
    location: { origin: 'http://host.test' },
  }
  runInNewContext(readFileSync(new URL('../../lib/client.js', import.meta.url), 'utf8'), {
    window,
    console,
    fetch: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    setInterval: () => 1,
    clearInterval: () => {},
    Date,
  }, { filename: 'lib/client.js' })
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

interface BlockCall {
  readonly id: string
  readonly reason?: string
}

interface SessionRow {
  readonly id: string
  readonly origin?: string
  readonly projectionValues?: Readonly<Record<string, unknown>>
}

function subagent(id: string, label: string): SessionRow {
  return {
    id,
    origin: 'subagent',
    projectionValues: { subagent: { mode: 'continuable', label, seq: 0 } },
  }
}

function createHarness(mod: ClientModule, initial: readonly SessionRow[] = [], language: 'zh' | 'en' = 'zh') {
  let byId: Record<string, SessionRow> = Object.fromEntries(initial.map(row => [row.id, row]))
  const listeners = new Set<() => void>()
  const calls: BlockCall[] = []
  const disposers: Array<() => void> = []
  const t = translator(mod.messages[language])
  const ctx: Record<string, unknown> = {
    slots: {
      inject(_name: string, register: () => () => void) {
        return register()
      },
      register() {
        return () => {}
      },
    },
    sidebarRightTabs: { register() { return () => {} } },
    remote: { commands: { execute: async () => ({ ok: true }) } },
    locale: {
      register() { return () => {} },
      bind() { return t },
    },
    effect(callback: () => (() => void) | void) {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    inject() {},
    sessions: {
      list: {
        getSnapshot: () => ({ byId }),
        subscribe(listener: () => void) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      },
    },
    conversation: {
      blocks: {
        set(id: string, block: { reason: string } | undefined) {
          calls.push(block === undefined ? { id } : { id, reason: block.reason })
        },
      },
    },
  }
  mod.apply(ctx)
  return {
    calls,
    setRows(rows: readonly SessionRow[]) {
      byId = Object.fromEntries(rows.map(row => [row.id, row]))
      for (const listener of [...listeners]) listener()
    },
    dispose() {
      for (const dispose of [...disposers].reverse()) dispose()
    },
  }
}

test('the composer block applies only to our orchestrator and Worker subagent Sessions', () => {
  const mod = loadClient()
  const harness = createHarness(mod, [
    subagent('orch-1', '编排者 · demo'),
    subagent('orch-2', 'Orchestrator · demo'),
    subagent('worker-1', 'Worker · demo/01'),
    subagent('foreign-subagent', 'Helper · someone else'),
    { id: 'main-session' },
  ])
  const blocked = harness.calls.filter(call => call.reason !== undefined)
  assert.deepEqual(blocked.map(call => call.id).sort(), ['orch-1', 'orch-2', 'worker-1'])
  assert.equal(
    blocked.every(call => call.reason === mod.messages.zh['composer.block.reason']),
    true,
    'the official ComposerBlock reason is localized',
  )
  assert.equal(harness.calls.some(call => call.id === 'foreign-subagent'), false)
  assert.equal(harness.calls.some(call => call.id === 'main-session'), false)

  harness.setRows([
    subagent('worker-1', 'Worker · demo/01'),
    subagent('worker-2', 'Worker · demo/02'),
    subagent('foreign-subagent', 'Helper · someone else'),
  ])
  const added = harness.calls.filter(call => call.id === 'worker-2' && call.reason !== undefined)
  assert.equal(added.length, 1, 'a new Worker Session gets its composer block')
  const cleared = harness.calls.filter(call => call.id === 'orch-1' && call.reason === undefined)
  assert.equal(cleared.length, 1, 'a Session that stops matching is cleared')

  harness.dispose()
  assert.equal(
    harness.calls.some(call => call.id === 'worker-2' && call.reason === undefined),
    true,
    'disposal clears the blocks this registration raised',
  )
})

test('without the conversation service the composer-block registration is inert', () => {
  const mod = loadClient()
  const listeners = new Set<() => void>()
  const ctx: Record<string, unknown> = {
    slots: { inject: (_name: string, register: () => () => void) => register(), register: () => () => {} },
    sidebarRightTabs: { register: () => () => {} },
    remote: { commands: { execute: async () => ({ ok: true }) } },
    locale: { register: () => () => {}, bind: () => translator(mod.messages.zh) },
    effect(callback: () => (() => void) | void) {
      callback()
    },
    inject() {},
    sessions: {
      list: { getSnapshot: () => ({ byId: {} }), subscribe: (listener: () => void) => { listeners.add(listener); return () => {} } },
    },
  }
  assert.doesNotThrow(() => { mod.apply(ctx) })
})
