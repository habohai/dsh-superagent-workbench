import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import React, { act } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { JSDOM } from 'jsdom'

const require = createRequire(import.meta.url)

type Translator = (key: string, params?: Record<string, string | number>) => string

interface Registration {
  spec: { name: string; key?: string; id?: string; locale?: string }
  component: React.ComponentType<{ node?: CommandNode; t?: Translator }>
  disposed?: boolean
}

interface ClientModule {
  name: string
  inject: readonly string[]
  apply(ctx: unknown): void
  messages: { en: Record<string, string>; zh: Record<string, string> }
}

interface CommandOutcome {
  kind: 'success' | 'error'
  text?: string
}

interface CommandNode {
  args?: string | null
  outcome?: CommandOutcome | null
}

function loadClient(): { mod: ClientModule; code: string } {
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
  return { mod: factory(require), code }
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

function createClientContext() {
  const registrations: Registration[] = []
  const cleanups: Array<() => void> = []
  const injections: string[] = []
  const ctx = {
    slots: {
      inject(name: string, register: () => () => void) {
        injections.push(name)
        const dispose = register()
        return () => { dispose() }
      },
      register(spec: Registration['spec'], component: unknown) {
        const record: Registration = {
          spec,
          component: component as Registration['component'],
        }
        registrations.push(record)
        return () => { record.disposed = true }
      },
    },
    sidebarRightTabs: {
      register(_definition: unknown) {
        return () => {}
      },
    },
    locale: {
      register() {
        return () => {}
      },
      bind() {
        return (key: string) => key
      },
    },
    effect(callback: () => (() => void) | void) {
      const dispose = callback()
      if (typeof dispose === 'function') cleanups.push(dispose)
    },
  }
  return { ctx, registrations, cleanups, injections }
}

function setupClient() {
  const { mod, code } = loadClient()
  const client = createClientContext()
  mod.apply(client.ctx)
  const registration = client.registrations.find(
    candidate => candidate.spec.name === 'conversation.chat.commandview',
  )
  assert.ok(registration, 'the command view registration exists')
  return { mod, Row: registration.component, registration, ...client, code }
}

function success(value: unknown): CommandOutcome {
  return { kind: 'success', text: JSON.stringify(value) }
}

function json(value: unknown): string {
  return JSON.stringify(value)
}

const enterNode: CommandNode = {
  args: json({ action: 'enter', path: '/w/feature' }),
  outcome: success({ workspace: { root: '/w/feature', title: 'feat-superagent-v2' } }),
}

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
  const globals = globalThis as unknown as Record<string, unknown>
  const saved = {
    window: globals.window,
    document: globals.document,
    HTMLElement: globals.HTMLElement,
    Event: globals.Event,
    MouseEvent: globals.MouseEvent,
    Node: globals.Node,
    IS_REACT_ACT_ENVIRONMENT: globals.IS_REACT_ACT_ENVIRONMENT,
  }
  globals.window = dom.window
  globals.document = dom.window.document
  globals.HTMLElement = dom.window.HTMLElement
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

async function click(button: HTMLButtonElement) {
  await act(async () => {
    button.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true }))
  })
}

test('registers only the keyed superagent-workspace command view and disposes it with the plugin', () => {
  const { mod, code, registrations, cleanups, injections } = setupClient()

  const views = registrations.filter(candidate => candidate.spec.name === 'conversation.chat.commandview')
  assert.equal(views.length, 2, 'one keyed command view entry per plugin command name')
  const workspaceView = views.find(candidate => candidate.spec.key === 'superagent-workspace')
  const authorityView = views.find(candidate => candidate.spec.key === 'superagent-authority')
  assert.ok(workspaceView, 'the workspace command view is registered')
  assert.ok(authorityView, 'the authority command view is registered')
  assert.equal(workspaceView.spec.locale, 'superagent-workbench')
  assert.equal(authorityView.spec.locale, 'superagent-workbench')
  assert.equal(workspaceView.spec.id, undefined, 'the entry is keyed, not a global replacement')
  assert.equal(authorityView.spec.id, undefined, 'the authority entry is keyed too')
  assert.equal(injections.includes('conversation.chat.commandview'), true)
  assert.equal(
    registrations.some(candidate => candidate.spec.name === 'conversation.chat.commandview'
      && candidate.spec.key === undefined),
    false,
    'no generic command view entry is registered for other commands',
  )
  assert.deepEqual(
    [...mod.inject],
    ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'remote', 'remote.commands', 'sessions', 'conversation'],
  )
  assert.equal(code.includes('@deepseek-ai/'), false, 'the Client bundle imports no DSH Client runtime package')

  for (const cleanup of cleanups.reverse()) cleanup()
  assert.equal(views.every(view => view.disposed === true), true, 'both command view entries are disposed with the plugin')
})

test('the command row summarizes each action and falls back without raw JSON', () => {
  const { Row, mod } = setupClient()
  const t = translator(mod.messages.en)
  const render = (node: CommandNode) => renderToStaticMarkup(React.createElement(Row, { node, t }))
  const cases: Array<{ name: string; node: CommandNode; expected: string }> = [
    {
      name: 'enter',
      node: enterNode,
      expected: 'Entered Workspace: feat-superagent-v2',
    },
    {
      name: 'enter with separator whitespace in args',
      node: {
        args: ` ${json({ action: 'enter', path: '/w/feature' })}`,
        outcome: success({ workspace: { root: '/w/feature', title: 'feat-superagent-v2' } }),
      },
      expected: 'Entered Workspace: feat-superagent-v2',
    },
    {
      name: 'takeover',
      node: {
        args: json({ action: 'enter', path: '/w/feature', takeover: true }),
        outcome: success({ workspace: { root: '/w/feature', title: 'feat-superagent-v2' } }),
      },
      expected: 'Took over Workspace: feat-superagent-v2',
    },
    {
      name: 'create',
      node: {
        args: json({ action: 'create', path: '/w/new' }),
        outcome: success({ workspace: { root: '/w/new', title: 'New Workbench' } }),
      },
      expected: 'Created Workspace: New Workbench',
    },
    {
      name: 'import',
      node: {
        args: json({ action: 'import', path: '/w/imported' }),
        outcome: success({ workspace: { root: '/w/imported', title: 'Imported Workbench' } }),
      },
      expected: 'Imported Workspace: Imported Workbench',
    },
    {
      name: 'release',
      node: {
        args: json({ action: 'release', path: '/w/feature' }),
        outcome: success({ workspace: { root: '/w/feature', title: 'feat-superagent-v2' } }),
      },
      expected: 'Released Workspace: feat-superagent-v2',
    },
    {
      name: 'init-select',
      node: {
        args: json({ action: 'init-select', path: '/w/feature', range: 2 }),
        outcome: success({
          status: 'selected',
          workspace: { root: '/w/feature', title: 'feat-superagent-v2' },
          range: 2,
        }),
      },
      expected: 'Selected initialization range 2 for feat-superagent-v2',
    },
    {
      name: 'init-claim',
      node: {
        args: json({ action: 'init-claim', path: '/w/feature' }),
        outcome: success({
          found: true,
          claimed: true,
          workspace: { root: '/w/feature', title: 'feat-superagent-v2' },
        }),
      },
      expected: 'Claimed the initialization prompt for feat-superagent-v2',
    },
    {
      name: 'init-status',
      node: {
        args: json({ action: 'init-status', path: '/w/feature' }),
        outcome: success({
          found: true,
          workspace: { root: '/w/feature', title: 'feat-superagent-v2' },
        }),
      },
      expected: 'Read initialization status for feat-superagent-v2',
    },
    {
      name: 'init-status without a path',
      node: {
        args: json({ action: 'init-status' }),
        outcome: success({ found: false }),
      },
      expected: 'Read initialization status',
    },
    {
      name: 'overview',
      node: {
        args: json({ action: 'overview' }),
        outcome: success({ workspaces: [], init: { found: false } }),
      },
      expected: 'Read the Workspace overview',
    },
    {
      name: 'list',
      node: {
        args: json({ action: 'list' }),
        outcome: success({ workspaces: [] }),
      },
      expected: 'Listed Workspaces',
    },
    {
      name: 'inspect',
      node: {
        args: json({ action: 'inspect', path: '/w/feature' }),
        outcome: success({ layout: { root: '/w/feature', title: 'feat-superagent-v2' } }),
      },
      expected: 'Inspected Workspace: feat-superagent-v2',
    },
    {
      name: 'need-you',
      node: {
        args: json({ action: 'need-you' }),
        outcome: success({ workspace: '/w/feature', tasks: [] }),
      },
      expected: 'Read tickets waiting for a person',
    },
    {
      name: 'remove-repository',
      node: {
        args: json({ action: 'remove-repository', repo: 'api' }),
        outcome: success({ action: 'remove', repo: 'api', remaining: ['contract'] }),
      },
      expected: 'Removed repository api from the Workspace',
    },
    {
      name: 'unknown action fallback',
      node: {
        args: json({ action: 'future-action' }),
        outcome: success({}),
      },
      expected: 'Superagent Workbench operation',
    },
    {
      name: 'missing args fallback',
      node: { args: null, outcome: success({}) },
      expected: 'Superagent Workbench operation',
    },
    {
      name: 'init-select without range fallback',
      node: {
        args: json({ action: 'init-select', path: '/w/feature' }),
        outcome: success({ workspace: { root: '/w/feature', title: 'feat-superagent-v2' } }),
      },
      expected: 'Superagent Workbench operation',
    },
    {
      name: 'malformed args fallback',
      node: { args: '{"action":', outcome: success({}) },
      expected: 'Workspace command with unreadable input',
    },
    {
      name: 'malformed result fallback',
      node: {
        args: json({ action: 'enter', path: '/w/feature' }),
        outcome: { kind: 'success', text: 'not json' },
      },
      expected: 'Entered Workspace: feature',
    },
  ]
  for (const entry of cases) {
    const markup = render(entry.node)
    assert.match(markup, /Superagent Workbench/, `${entry.name} keeps the localized title`)
    assert.ok(markup.includes(entry.expected), `${entry.name} summary is ${entry.expected}`)
    assert.equal(markup.includes('action'), false, `${entry.name} hides raw request JSON`)
  }
})

test('running, error, and unreadable records have readable state summaries', () => {
  const { Row, mod } = setupClient()
  const t = translator(mod.messages.en)
  const render = (node: CommandNode) => renderToStaticMarkup(React.createElement(Row, { node, t }))

  const running = render({
    args: json({ action: 'enter', path: '/w/feature' }),
    outcome: null,
  })
  assert.match(running, /Running Workspace operation…/)
  assert.match(running, /data-state="running"/)
  assert.equal(running.includes('action'), false)

  const encodedError = render({
    args: json({ action: 'enter', path: '/w/missing' }),
    outcome: {
      kind: 'error',
      text: json({
        error: { code: 'workspace-not-found', message: 'Workspace is not known to this plugin: /w/missing' },
      }),
    },
  })
  assert.match(encodedError, /Workspace operation failed: Workspace is not known to this plugin: \/w\/missing/)
  assert.match(encodedError, /data-state="error"/)
  assert.equal(encodedError.includes('error'), true, 'the state error marker is present')
  assert.equal(encodedError.includes('workspace-not-found'), false, 'the error envelope is not shown raw')

  const plainError = render({
    args: json({ action: 'release', path: '/w/feature' }),
    outcome: { kind: 'error', text: 'first line\nsecond line' },
  })
  assert.match(plainError, /Workspace operation failed: first line/)
  assert.equal(plainError.includes('second line'), false)

  const foreignJsonError = render({
    args: json({ action: 'release', path: '/w/feature' }),
    outcome: { kind: 'error', text: '{"oops":true}' },
  })
  assert.match(foreignJsonError, /Workspace operation failed/)
  assert.equal(foreignJsonError.includes('oops'), false)

  const emptyError = render({
    args: json({ action: 'release', path: '/w/feature' }),
    outcome: { kind: 'error', text: '' },
  })
  assert.match(emptyError, /Workspace operation failed/)

  const malformedError = render({
    args: '{"action":',
    outcome: { kind: 'error', text: 'Host rejected the request' },
  })
  assert.match(malformedError, /Workspace operation failed: Host rejected the request/)
})

test('English and Chinese copy localize the title, action summaries, and controls', () => {
  const { Row, mod } = setupClient()
  const en = translator(mod.messages.en)
  const zh = translator(mod.messages.zh)
  const render = (node: CommandNode, t: Translator) => renderToStaticMarkup(
    React.createElement(Row, { node, t }),
  )

  const english = render(enterNode, en)
  assert.match(english, /Superagent Workbench/)
  assert.match(english, /Entered Workspace: feat-superagent-v2/)
  assert.match(english, /Expand details/)

  const chinese = render(enterNode, zh)
  assert.match(chinese, /Superagent 工作台/)
  assert.match(chinese, /已进入 Workspace：feat-superagent-v2/)
  assert.match(chinese, /展开详情/)

  const selected = render({
    args: json({ action: 'init-select', path: '/w/feature', range: 2 }),
    outcome: success({ workspace: { root: '/w/feature', title: 'feat-superagent-v2' }, range: 2 }),
  }, zh)
  assert.match(selected, /已为 feat-superagent-v2 选择初始化范围 2/)

  const claimed = render({
    args: json({ action: 'init-claim', path: '/w/feature' }),
    outcome: success({ workspace: { root: '/w/feature', title: 'feat-superagent-v2' } }),
  }, zh)
  assert.match(claimed, /已为 feat-superagent-v2 领取初始化提示/)

  const overview = render({
    args: json({ action: 'overview' }),
    outcome: success({ workspaces: [], init: { found: false } }),
  }, zh)
  assert.match(overview, /已读取 Workspace 概览/)

  const error = render({
    args: json({ action: 'enter', path: '/w/missing' }),
    outcome: {
      kind: 'error',
      text: json({ error: { code: 'workspace-not-found', message: 'Workspace is not known' } }),
    },
  }, zh)
  assert.match(error, /Workspace 操作失败：未找到 Workspace。/)
})

test('the row expands and collapses with an accessible button and pretty JSON', async () => {
  const { Row, mod } = setupClient()
  const { dom, restore } = installDom()
  const { createRoot } = await import('react-dom/client')
  const container = dom.window.document.createElement('div')
  dom.window.document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(React.createElement(Row, { node: enterNode, t: translator(mod.messages.en) }))
    })
    const button = container.querySelector('button') as HTMLButtonElement | null
    assert.ok(button, 'the disclosure control is a button')
    assert.equal(button.tagName, 'BUTTON')
    assert.equal(button.type, 'button')
    assert.equal(button.tabIndex, 0, 'the native button is keyboard focusable')
    assert.equal(button.getAttribute('aria-expanded'), 'false')
    const detailId = button.getAttribute('aria-controls')
    assert.ok(detailId, 'the control names its detail region')
    const detail = dom.window.document.getElementById(detailId) as HTMLElement | null
    assert.ok(detail, 'the detail region exists')
    assert.equal(detail.hidden, true)
    assert.equal(detail.style.display, 'none')
    assert.equal(container.querySelectorAll('pre').length, 0, 'collapsed rows render no raw JSON')
    assert.equal((container.textContent ?? '').includes('action'), false)

    await click(button)
    assert.equal(button.getAttribute('aria-expanded'), 'true')
    assert.equal(detail.hidden, false)
    assert.equal(detail.style.display, 'flex')
    const text = container.textContent ?? ''
    assert.match(text, /Binds the current Session as the Domain Lead of an existing Workspace\./)
    assert.match(text, /Request JSON/)
    assert.match(text, /Result JSON/)
    assert.match(text, /Collapse details/)
    const pres = container.querySelectorAll('pre')
    assert.equal(pres.length, 2)
    assert.equal(pres[0]?.textContent, JSON.stringify({ action: 'enter', path: '/w/feature' }, null, 2))
    assert.equal(
      pres[1]?.textContent,
      JSON.stringify({ workspace: { root: '/w/feature', title: 'feat-superagent-v2' } }, null, 2),
    )
    assert.match(pres[0]?.textContent ?? '', /\n {2}"action": "enter"/)

    await click(button)
    assert.equal(button.getAttribute('aria-expanded'), 'false')
    assert.equal(detail.hidden, true)
    assert.equal(detail.style.display, 'none')
    assert.equal(container.querySelectorAll('pre').length, 0, 'collapsing removes the raw JSON again')
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    restore()
  }
})

test('expanded running, error, and malformed records show readable fallbacks', async () => {
  const { Row, mod } = setupClient()
  const t = translator(mod.messages.en)
  const { dom, restore } = installDom()
  const { createRoot } = await import('react-dom/client')
  const nodes: Array<{ node: CommandNode; request: string; result: string }> = [
    {
      node: { args: json({ action: 'enter', path: '/w/feature' }), outcome: null },
      request: JSON.stringify({ action: 'enter', path: '/w/feature' }, null, 2),
      result: 'Waiting for the result…',
    },
    {
      node: {
        args: '{"action":',
        outcome: { kind: 'error', text: 'Host rejected the request' },
      },
      request: '{"action":',
      result: 'Host rejected the request',
    },
    {
      node: {
        args: json({ action: 'release', path: '/w/feature' }),
        outcome: { kind: 'success', text: 'not json' },
      },
      request: JSON.stringify({ action: 'release', path: '/w/feature' }, null, 2),
      result: 'not json',
    },
  ]
  try {
    for (const entry of nodes) {
      const container = dom.window.document.createElement('div')
      dom.window.document.body.appendChild(container)
      const root = createRoot(container)
      try {
        await act(async () => {
          root.render(React.createElement(Row, { node: entry.node, t }))
        })
        const button = container.querySelector('button') as HTMLButtonElement
        await click(button)
        const pres = container.querySelectorAll('pre')
        assert.equal(pres.length, 2)
        assert.equal(pres[0]?.textContent, entry.request)
        assert.equal(pres[1]?.textContent, entry.result)
        assert.match(container.textContent ?? '', /A Superagent Workbench operation on a Workspace\.|Checks|Binds|Releases|Reads|Creates|Imports|Lists|Records/)
      } finally {
        await act(async () => {
          root.unmount()
        })
        container.remove()
      }
    }
  } finally {
    restore()
  }
})

test('the authority command row summarizes grant, revoke, status and options in zh and en', () => {
  const { mod } = loadClient()
  const client = createClientContext()
  mod.apply(client.ctx)
  const registration = client.registrations.find(
    candidate => candidate.spec.name === 'conversation.chat.commandview'
      && candidate.spec.key === 'superagent-authority',
  )
  assert.ok(registration, 'the authority command view is registered')
  const AuthorityRow = registration.component
  const en = translator(mod.messages.en)
  const zh = translator(mod.messages.zh)
  const render = (node: CommandNode, t: Translator) => (
    renderToStaticMarkup(React.createElement(AuthorityRow, { node, t }))
  )
  const scopeItems = (markup: string) => Array.from(
    new JSDOM(markup).window.document.querySelectorAll<HTMLElement>('[data-authority-command-scope-item]'),
  ).map(item => item.textContent)

  const granted = {
    args: json({ action: 'grant', scope: { kind: 'selected', items: [{ workspace: '/w/one', feature: 'alpha' }] } }),
    outcome: success({
      status: 'granted',
      authority: {
        id: 'authority-1',
        scope: { kind: 'selected', items: [{ workspace: '/w/one', feature: 'alpha' }] },
        grantedBy: 'human',
        grantedAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z',
        status: 'active',
      },
      workspaces: [{ root: '/w/one', title: 'One' }],
      message: 'granted',
    }),
  }
  const grantedEn = render(granted, en)
  assert.match(grantedEn, /Granted the run authority:/u)
  assert.deepEqual(scopeItems(grantedEn), ['One.alpha'], 'a granted selected scope is a one-item list')
  const grantedZh = render(granted, zh)
  assert.match(grantedZh, /已授予 run 权限：/u)
  assert.deepEqual(scopeItems(grantedZh), ['One.alpha'])

  // An older Host result has no Workspace titles: the shared formatter falls
  // back to the canonical root in the same `{root}.{feature}` shape.
  const legacyGrant = {
    args: granted.args,
    outcome: success({
      status: 'granted',
      authority: {
        id: 'authority-1',
        scope: { kind: 'selected', items: [{ workspace: '/w/one', feature: 'alpha' }] },
        grantedBy: 'human',
        grantedAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z',
        status: 'active',
      },
      message: 'granted',
    }),
  }
  const legacyGrantEn = render(legacyGrant, en)
  assert.match(legacyGrantEn, /Granted the run authority:/u)
  assert.deepEqual(scopeItems(legacyGrantEn), ['/w/one.alpha'], 'an older Host without titles still gets a list item')

  // Two Workspaces sharing a title are ambiguous: the row keeps each root.
  const duplicateGrant = {
    args: granted.args,
    outcome: success({
      status: 'granted',
      authority: {
        id: 'authority-1',
        scope: { kind: 'selected', items: [{ workspace: '/w/one', feature: 'alpha' }] },
        grantedBy: 'human',
        grantedAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z',
        status: 'active',
      },
      workspaces: [
        { root: '/w/one', title: 'Same' },
        { root: '/w/two', title: 'Same' },
      ],
      message: 'granted',
    }),
  }
  const duplicateGrantEn = render(duplicateGrant, en)
  assert.match(duplicateGrantEn, /Granted the run authority:/u)
  assert.deepEqual(scopeItems(duplicateGrantEn), ['/w/one.alpha'], 'an ambiguous title still falls back to the root')

  const revoked = {
    args: json({ action: 'revoke' }),
    outcome: success({ status: 'revoked', message: 'revoked' }),
  }
  assert.match(render(revoked, en), /Revoked the run authority/u)
  assert.match(render(revoked, zh), /已撤销 run 权限/u)

  const status = {
    args: json({ action: 'status' }),
    outcome: success({
      authority: {
        id: 'authority-1',
        scope: { kind: 'all' },
        grantedBy: 'human',
        grantedAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z',
        status: 'active',
      },
      openDecisions: [],
      message: 'active',
    }),
  }
  assert.match(render(status, en), /Read the run authority: Active/u)
  assert.match(render(status, zh), /已读取 run 权限：生效/u)

  const options = {
    args: json({ action: 'options' }),
    outcome: success({ workspaces: [], message: 'options' }),
  }
  assert.match(render(options, en), /Read the run authority scope options/u)
  assert.match(render(options, zh), /已读取 run 权限范围选项/u)

  // A failed grant keeps a readable localized error summary, never raw JSON.
  const failed = {
    args: json({ action: 'grant', scope: { kind: 'all' } }),
    outcome: { kind: 'error' as const, text: 'human-command-required: model cannot grant itself run authority' },
  }
  assert.match(render(failed, en), /Workspace operation failed: human-command-required: model cannot grant itself run authority/u)
  assert.match(render(failed, zh), /Workspace 操作失败：human-command-required: model cannot grant itself run authority/u)

  const multiGrant = {
    args: json({
      action: 'grant',
      scope: {
        kind: 'selected',
        items: [
          { workspace: '/w/one', feature: 'alpha' },
          { workspace: '/w/two', feature: 'beta' },
          { workspace: '/w/two', feature: 'gamma' },
        ],
      },
    }),
    outcome: success({
      status: 'granted',
      authority: {
        id: 'authority-1',
        scope: {
          kind: 'selected',
          items: [
            { workspace: '/w/one', feature: 'alpha' },
            { workspace: '/w/two', feature: 'beta' },
            { workspace: '/w/two', feature: 'gamma' },
          ],
        },
        grantedBy: 'human',
        grantedAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z',
        status: 'active',
      },
      workspaces: [
        { root: '/w/one', title: 'One' },
        { root: '/w/two', title: 'Two' },
      ],
      message: 'granted',
    }),
  }
  const multiMarkup = render(multiGrant, en)
  const multiDoc = new JSDOM(multiMarkup).window.document
  const multiItems = Array.from(multiDoc.querySelectorAll<HTMLElement>('[data-authority-command-scope-item]'))
  assert.deepEqual(
    multiItems.map(item => item.textContent),
    ['One.alpha', 'Two.beta', 'Two.gamma'],
    'every granted pair is its own list item',
  )
  assert.equal(
    multiItems.every(item => item.getAttribute('role') === 'listitem' && item.style.display === 'block'),
    true,
    'the pairs use list semantics and one display-block row each',
  )
  assert.equal(
    multiMarkup.includes('One.alpha · Two.beta'),
    false,
    'the selected scope is never a single ` · `-joined string',
  )
})
