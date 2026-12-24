import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const require = createRequire(import.meta.url)

interface Registration {
  spec: { name: string; key?: string; id?: string; order?: number; locale?: string }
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
  assert.deepEqual([...mod.inject], ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'remote', 'remote.commands', 'sessions', 'conversation'])

  const tabs: Array<{ id: string; kind: string; guide?: Array<{ icon?: unknown }> }> = []
  const registrations: Registration[] = []
  const dictionaries: Array<{ namespace: string; bundles: Record<string, Record<string, string>> }> = []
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
    locale: {
      register(namespace: string, bundles: Record<string, Record<string, string>>) {
        dictionaries.push({ namespace, bundles })
        return () => {}
      },
      bind() {
        return (key: string) => key
      },
    },
  }

  mod.apply(ctx)

  assert.equal(tabs.length, 1)
  assert.equal(tabs[0]?.id, 'dsh-superagent-workbench')
  assert.equal(tabs[0]?.kind, 'dsh-superagent-workbench')
  assert.equal(registrations.length, 5)
  assert.equal(registrations[0]?.spec.name, 'sidebar.right.pane.tab')
  assert.equal(registrations[0]?.spec.key, 'dsh-superagent-workbench')
  assert.equal(registrations[0]?.spec.locale, 'superagent-workbench')
  assert.equal(registrations[1]?.spec.name, 'sidebar.right.pane.tab.title')
  assert.equal(registrations[1]?.spec.locale, 'superagent-workbench')
  assert.equal(registrations[2]?.spec.name, 'conversation.chat.commandview')
  assert.equal(registrations[2]?.spec.key, 'superagent-workspace')
  assert.equal(registrations[2]?.spec.locale, 'superagent-workbench')
  assert.equal(registrations[3]?.spec.name, 'conversation.chat.commandview')
  assert.equal(registrations[3]?.spec.key, 'superagent-authority')
  assert.equal(registrations[3]?.spec.locale, 'superagent-workbench')
  assert.equal(registrations[4]?.spec.name, 'conversation.session.panel.environment.row')
  assert.equal(registrations[4]?.spec.id, 'superagent.environment.repositories')
  assert.equal(registrations[4]?.spec.order, 10)
  assert.equal(registrations[4]?.spec.locale, 'superagent-workbench')
  assert.equal(dictionaries.length, 1, 'the Client registers one locale namespace')
  assert.equal(dictionaries[0]?.namespace, 'superagent-workbench')
  assert.deepEqual(
    Object.keys(dictionaries[0]?.bundles.zh ?? {}).sort(),
    Object.keys(dictionaries[0]?.bundles.en ?? {}).sort(),
    'the Chinese and English dictionaries carry the same keys',
  )
  assert.equal(dictionaries[0]?.bundles.en['panel.title'], 'Superagent Workbench')
  assert.equal(dictionaries[0]?.bundles.zh['panel.title'], 'Superagent 工作台')

  const Body = registrations[0]?.component as React.ComponentType
  const Title = registrations[1]?.component as React.ComponentType
  assert.match(renderToStaticMarkup(React.createElement(Title)), /Superagent/)
  assert.match(renderToStaticMarkup(React.createElement(Body)), /Superagent Workbench/)
})
