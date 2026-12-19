import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'

const require = createRequire(import.meta.url)
const COMMAND_PREFIX = '/superagent-workspace '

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

interface NeedYouTask {
  id: string
  feature: string
  title: string
  waitsFor: 'answer' | 'review' | 'blocked'
  execution: string
}

interface PanelRequest {
  agentId: string
  line: string
  attachments: readonly unknown[]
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

function commandFailure(text: string): RemoteResult<CommandExecution> {
  return {
    ok: true,
    value: { commandId: 'cmd-test', result: { kind: 'error', text } },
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
  root: '/w/need',
  title: 'Need Workbench',
  initEligible: false,
  origin: 'imported',
  planningSessionId: 'session-1',
  projectId: 'project-1',
  registered: true,
}

function createHarness(tasks: NeedYouTask[]) {
  const requests: PanelRequest[] = []
  const execute = async (
    agentId: string,
    line: string,
    attachments: readonly unknown[],
  ): Promise<RemoteResult<CommandExecution | undefined>> => {
    requests.push({ agentId, line, attachments: [...attachments] })
    assert.ok(line.startsWith(COMMAND_PREFIX), `unexpected command line ${line}`)
    const request = JSON.parse(line.slice(COMMAND_PREFIX.length))
    if (request.action === 'overview') {
      return commandSuccess({ workspaces: [{ ...WORKSPACE }], init: { found: false } })
    }
    if (request.action === 'need-you') {
      return commandSuccess({ workspace: WORKSPACE.root, tasks })
    }
    return commandFailure(`Unsupported Workspace action ${request.action}`)
  }
  const parsedRequests = () => requests.map(
    request => JSON.parse(request.line.slice(COMMAND_PREFIX.length)),
  )
  return { execute, requests, parsedRequests }
}

interface RenderOptions {
  tasks: NeedYouTask[]
  navigation?: boolean
  t?: Translator
}

async function withPanel(
  options: RenderOptions,
  run: (context: {
    container: HTMLElement
    rerender: (t: Translator) => Promise<void>
    opened: string[]
    requests: PanelRequest[]
  }) => Promise<void>,
) {
  const mod = loadClient()
  const harness = createHarness(options.tasks)
  const registrations: Registration[] = []
  const opened: string[] = []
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
    ...(options.navigation === false
      ? {}
      : {
        get: (name: string) => name === 'uiWorkspace'
          ? { openSession: (sessionId: string) => { opened.push(sessionId) } }
          : undefined,
      }),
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
    await run({ container, rerender, opened, requests: harness.requests })
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    restore()
  }
}

function rows(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[data-need-you-row]'))
}

const FOUR_TASKS: NeedYouTask[] = [
  { id: 'demo/01', feature: 'demo', title: 'Review the landing page', waitsFor: 'review', execution: 'review' },
  { id: 'demo/02', feature: 'demo', title: 'Blocked on a person', waitsFor: 'blocked', execution: 'blocked' },
  { id: 'demo/03', feature: 'demo', title: 'Failed for a person', waitsFor: 'blocked', execution: 'failed' },
  { id: 'demo/04', feature: 'demo', title: 'Answer a question', waitsFor: 'answer', execution: 'needs-decision' },
]

test('the need-you block renders one quiet empty line and no count badge when nothing waits', async () => {
  await withPanel({ tasks: [] }, async ({ container, requests }) => {
    assert.equal(container.querySelectorAll('[data-need-you-row]').length, 0)
    assert.equal(container.querySelector('[data-need-you-count]'), null, 'no count badge for an empty state')
    const empty = container.querySelector<HTMLElement>('[data-need-you-empty]')
    assert.ok(empty, 'the quiet empty line is rendered')
    assert.equal(empty.textContent?.trim(), 'Nothing needs you right now.')
    assert.equal(
      container.querySelector<HTMLElement>('[data-need-you]')?.textContent?.trim(),
      'Nothing needs you right now.',
      'the empty state contains only the one quiet line',
    )
    assert.equal(
      JSON.parse(requests[0]!.line.slice(COMMAND_PREFIX.length)).action,
      'overview',
      'the overview read stays first',
    )
    assert.ok(
      requests.some(request => JSON.parse(request.line.slice(COMMAND_PREFIX.length)).action === 'need-you'),
      'the panel reads the need-you action through the command fallback',
    )
  })
})

test('the need-you block renders the four row kinds and what each waits for', async () => {
  await withPanel({ tasks: FOUR_TASKS }, async ({ container, opened }) => {
    const rendered = rows(container)
    assert.equal(rendered.length, 4)
    assert.deepEqual(
      rendered.map(row => row.getAttribute('data-need-you-kind')),
      ['review', 'blocked', 'failed', 'needs-decision'],
    )
    assert.equal(container.querySelector('[data-need-you-count]')?.textContent?.trim(), '4')
    assert.equal(container.querySelector('[data-need-you-empty]'), null)

    for (const [index, task] of FOUR_TASKS.entries()) {
      const text = rendered[index]!.textContent ?? ''
      assert.ok(text.includes(task.id), `${task.id}: ticket id is shown`)
      assert.ok(text.includes(task.title), `${task.title}: title is shown`)
    }
    assert.match(rendered[0]!.textContent ?? '', /Waiting for review/)
    assert.match(rendered[1]!.textContent ?? '', /Waiting for handling/)
    assert.match(rendered[2]!.textContent ?? '', /Waiting for handling/)
    assert.match(rendered[3]!.textContent ?? '', /Waiting for an answer/)
    assert.equal(
      rendered[1]!.getAttribute('data-need-you-waits-for'),
      'blocked',
      'blocked and failed share waitsFor',
    )
    assert.equal(rendered[2]!.getAttribute('data-need-you-waits-for'), 'blocked')
    assert.notEqual(
      rendered[1]!.getAttribute('data-need-you-kind'),
      rendered[2]!.getAttribute('data-need-you-kind'),
      'execution distinguishes blocked from failed',
    )

    const buttons = Array.from(rendered[0]!.querySelectorAll('button'))
    assert.equal(buttons.length, 1)
    await click(buttons[0]!)
    assert.deepEqual(opened, ['session-1'], 'the row action opens the bound planning Session')

    const failedButtons = Array.from(rendered[2]!.querySelectorAll('button'))
    assert.equal(failedButtons.length, 1)
    await click(failedButtons[0]!)
    assert.deepEqual(opened, ['session-1', 'session-1'])
  })
})

test('the need-you block follows the Client locale dictionary in both zh and en', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  const en = translator(mod.messages.en)
  await withPanel({ tasks: FOUR_TASKS, t: zh }, async ({ container, rerender }) => {
    assert.match(container.textContent ?? '', /待你处理/)
    assert.match(container.textContent ?? '', /等待验收/)
    assert.match(container.textContent ?? '', /等待处置/)
    assert.match(container.textContent ?? '', /等待回答/)
    assert.match(container.textContent ?? '', /打开规划会话/)
    assert.equal(container.querySelector('[data-need-you-count]')?.textContent?.trim(), '4')

    await rerender(en)
    assert.match(container.textContent ?? '', /Needs you/)
    assert.match(container.textContent ?? '', /Waiting for review/)
    assert.match(container.textContent ?? '', /Waiting for handling/)
    assert.match(container.textContent ?? '', /Waiting for an answer/)
    assert.match(container.textContent ?? '', /Open planning Session/)
    assert.equal(container.textContent?.includes('待你处理'), false, 'the zh copy is gone after switching')
    assert.deepEqual(
      Array.from(container.querySelectorAll('[data-need-you-kind]'))
        .map(element => element.getAttribute('data-need-you-kind')),
      ['review', 'blocked', 'failed', 'needs-decision'],
      'row kinds survive the locale switch',
    )
  })
})

test('without Workspace navigation every need-you row shows a non-clickable hint instead of a dead button', async () => {
  await withPanel({ tasks: FOUR_TASKS, navigation: false }, async ({ container }) => {
    const rendered = rows(container)
    assert.equal(rendered.length, 4)
    for (const row of rendered) {
      assert.equal(row.querySelectorAll('button').length, 0, 'no dead action button is rendered')
      assert.equal(
        row.querySelector('[data-need-you-navigation-unavailable]')?.textContent?.trim(),
        'Planning Session navigation is unavailable',
      )
    }
  })
})
