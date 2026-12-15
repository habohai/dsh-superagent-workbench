import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const require = createRequire(import.meta.url)

interface Registration {
  spec: { name: string; key?: string; id?: string }
  component: unknown
}

interface ClientModule {
  name: string
  inject: readonly string[]
  apply(ctx: unknown): void
  TAB_ID?: string
}

/** Evaluate the browser artifact's module-loader factory in this test process. */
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

test('client registers an independent tab type and its body/title slots', () => {
  const mod = loadClient()
  assert.equal(mod.name, 'dsh-superagent-workbench')
  assert.deepEqual([...mod.inject], ['slots', 'sidebarRight', 'sidebarRightTabs', 'remote', 'remote.commands'])

  const tabs: Array<{ id: string; kind: string; guide?: Array<{ icon?: unknown }> }> = []
  const registrations: Registration[] = []
  const ctx = {
    slots: {
      inject(_name: string, register: () => () => void) {
        return register()
      },
      register(spec: Registration['spec'], component: unknown) {
        registrations.push({ spec, component })
        return () => {}
      },
    },
    sidebarRightTabs: {
      register(definition: { id: string; kind: string; guide?: Array<{ icon?: unknown }> }) {
        tabs.push(definition)
        return () => {}
      },
    },
  }

  mod.apply(ctx)

  assert.equal(tabs.length, 1)
  assert.equal(tabs[0]?.id, 'dsh-superagent-workbench')
  assert.equal(tabs[0]?.kind, 'dsh-superagent-workbench')
  assert.equal(registrations.length, 2)
  assert.equal(registrations[0]?.spec.name, 'sidebar.right.pane.tab')
  assert.equal(registrations[0]?.spec.key, 'dsh-superagent-workbench')
  assert.equal(registrations[1]?.spec.name, 'sidebar.right.pane.tab.title')

  const Body = registrations[0]?.component as React.ComponentType
  const Title = registrations[1]?.component as React.ComponentType
  assert.match(renderToStaticMarkup(React.createElement(Title)), /Superagent/)
  assert.match(renderToStaticMarkup(React.createElement(Body)), /Superagent Workbench/)
})
