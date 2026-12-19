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

interface Registration {
  spec: { name: string; key?: string; id?: string; order?: number; label?: () => string }
  component: React.ComponentType<{ sessionId?: string }>
}

interface ClientModule {
  name: string
  inject: readonly string[]
  apply(ctx: unknown): void
}

function loadClient(): ClientModule {
  let factory: ((require: NodeRequire) => ClientModule) | undefined
  let id: string | undefined
  const window = {
    __ModuleLoader__: {
      load(entry: { id: string; factory: (require: NodeRequire) => ClientModule }) {
        id = entry.id
        factory = entry.factory
      },
    },
  }
  const code = readFileSync(new URL('../../lib/client.js', import.meta.url), 'utf8')
  runInNewContext(code, { window, console }, { filename: 'lib/client.js' })
  assert.equal(id, 'dsh-superagent-workbench', 'module id is the package name')
  assert.ok(factory, 'the module loader factory is registered')
  return factory(require)
}

function commandSuccess(value: unknown) {
  return {
    ok: true as const,
    value: {
      commandId: 'cmd-test',
      result: { kind: 'success' as const, text: JSON.stringify(value) },
    },
  }
}

function commandFailure(text: string) {
  return {
    ok: true as const,
    value: { commandId: 'cmd-test', result: { kind: 'error' as const, text } },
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

test('the panel root is a self-scrolling container that keeps padding inside its height', async () => {
  const registrations: Registration[] = []
  const mod = loadClient()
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
    remote: {
      commands: {
        execute: async (_agentId: string, line: string, _attachments: readonly unknown[]) => {
          if (line.startsWith(AUTHORITY_COMMAND_PREFIX)) {
            const request = JSON.parse(line.slice(AUTHORITY_COMMAND_PREFIX.length)) as { action?: string }
            if (request.action === 'status') return commandSuccess({ openDecisions: [], message: 'no run authority' })
            if (request.action === 'options') return commandSuccess({ workspaces: [], message: 'no option' })
            return commandFailure(`unexpected authority action ${request.action}`)
          }
          assert.ok(line.startsWith(COMMAND_PREFIX), `unexpected command line ${line}`)
          const request = JSON.parse(line.slice(COMMAND_PREFIX.length)) as { action?: string }
          if (request.action === 'overview') {
            return commandSuccess({ workspaces: [], init: { found: false } })
          }
          return commandFailure(`unexpected Workspace action ${request.action}`)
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
      root.render(React.createElement(Body, { sessionId: 'session-1' }))
    })
    await settle()

    const panel = container.firstElementChild
    assert.ok(panel !== null, 'the panel renders a root element')
    assert.equal(panel.tagName, 'DIV', 'the panel root is a div')
    const style = (panel as HTMLElement).style
    assert.equal(style.height, '100%', 'the root fills the sidebar height')
    assert.equal(style.overflowY, 'auto', 'the root scrolls itself only when content overflows')
    assert.equal(style.boxSizing, 'border-box', 'the padding is counted inside the 100% height')
    assert.equal(style.padding, '16px', 'the existing panel padding stays on the root')
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    restore()
  }
})
