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

type Role = 'controller' | 'domain-lead' | 'orchestrator' | 'worker' | 'other'

interface NeedYouTask {
  id: string
  feature: string
  title: string
  waitsFor: 'answer' | 'review' | 'blocked'
  execution: string
  /** Host blocked cause, present on a blocked ticket that names one. */
  blockedCause?: 'verification-failed' | 'integration-conflict' | 'prerequisite-dropped'
  workspace?: string
  /** Host structural row kind; absent on an older Host. */
  rowKind?: 'derived' | 'ticket'
  /** Host guidance text; absent on an older Host. */
  hint?: string
}

interface WorkspaceFixture {
  root: string
  title: string
  initEligible: boolean
  origin: string
  planningSessionId?: string
  projectId?: string
  registered: boolean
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

const WORKSPACE_ONE: WorkspaceFixture = {
  root: '/w/one',
  title: 'One',
  initEligible: false,
  origin: 'imported',
  planningSessionId: 'lead-one',
  projectId: 'project-one',
  registered: true,
}

const WORKSPACE_TWO: WorkspaceFixture = {
  root: '/w/two',
  title: 'Two',
  initEligible: false,
  origin: 'imported',
  planningSessionId: 'lead-two',
  projectId: 'project-two',
  registered: true,
}

/** A Workspace with no Domain Lead recorded: its `planningSessionId` is absent. */
const WORKSPACE_THREE: WorkspaceFixture = {
  root: '/w/three',
  title: 'Three',
  initEligible: false,
  origin: 'imported',
  projectId: 'project-three',
  registered: true,
}

function createHarness(options: PanelOptions) {
  const requests: PanelRequest[] = []
  const workspaces = options.workspaces ?? [WORKSPACE_ONE]
  const execute = async (
    agentId: string,
    line: string,
    attachments: readonly unknown[],
  ): Promise<RemoteResult<CommandExecution | undefined>> => {
    requests.push({ agentId, line, attachments: [...attachments] })
    assert.ok(line.startsWith(COMMAND_PREFIX), `unexpected command line ${line}`)
    const request = JSON.parse(line.slice(COMMAND_PREFIX.length))
    if (request.action === 'overview') {
      return commandSuccess({
        workspaces,
        init: { found: false },
        ...(options.role === undefined ? {} : { role: options.role }),
      })
    }
    if (request.action === 'need-you') {
      return commandSuccess({
        workspace: options.needYouWorkspace ?? workspaces[0]?.root ?? '',
        tasks: options.tasks,
      })
    }
    return commandFailure(`Unsupported Workspace action ${request.action}`)
  }
  const parsedRequests = () => requests.map(
    request => JSON.parse(request.line.slice(COMMAND_PREFIX.length)),
  )
  return { execute, requests, parsedRequests }
}

interface PanelOptions {
  tasks: NeedYouTask[]
  role?: Role
  workspaces?: WorkspaceFixture[]
  navigation?: boolean
  needYouWorkspace?: string
  t?: Translator
}

async function withPanel(
  options: PanelOptions,
  run: (context: {
    container: HTMLElement
    rerender: (t: Translator) => Promise<void>
    opened: string[]
    requests: PanelRequest[]
    parsedRequests: () => Array<{ action?: string }>
  }) => Promise<void>,
) {
  const mod = loadClient()
  const harness = createHarness(options)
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
    await run({
      container,
      rerender,
      opened,
      requests: harness.requests,
      parsedRequests: harness.parsedRequests,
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
  return Array.from(container.querySelectorAll<HTMLElement>('[data-need-you-row]'))
}

function rowByTicket(container: HTMLElement, id: string): HTMLElement | undefined {
  return rows(container).find(row => (
    row.querySelector<HTMLElement>('[data-need-you-ticket]')?.textContent?.trim() === id
  ))
}

function groups(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[data-need-you-group]'))
}

function groupByKey(container: HTMLElement, key: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[data-need-you-group="${key}"]`)
}

function ticket(
  feature: string,
  number: string,
  patch: Partial<NeedYouTask> = {},
): NeedYouTask {
  return {
    id: `${feature}/${number}`,
    feature,
    title: `Ticket ${feature}/${number}`,
    waitsFor: 'blocked',
    execution: 'blocked',
    ...patch,
  }
}

test('the need-you block renders one quiet empty line and no count badge when nothing waits', async () => {
  await withPanel({
    tasks: [],
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
  }, async ({ container, requests }) => {
    assert.equal(container.querySelectorAll('[data-need-you-row]').length, 0)
    assert.equal(container.querySelectorAll('[data-need-you-group]').length, 0)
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

test('the controller groups need-you rows by Workspace and opens that Workspace Domain Lead', async () => {
  const tasks: NeedYouTask[] = [
    ticket('customer', '03', { workspace: WORKSPACE_ONE.root }),
    { ...ticket('customer', 'run'), id: 'run-needs-decision:customer', feature: 'customer', execution: 'needs-decision', waitsFor: 'answer', workspace: WORKSPACE_ONE.root },
    ticket('customer', '01', { workspace: WORKSPACE_ONE.root }),
    ticket('billing', '02', { workspace: WORKSPACE_TWO.root }),
  ]
  await withPanel({
    role: 'controller',
    workspaces: [WORKSPACE_ONE, WORKSPACE_TWO],
    tasks,
  }, async ({ container, opened }) => {
    const renderedGroups = groups(container)
    assert.deepEqual(
      renderedGroups.map(group => group.getAttribute('data-need-you-group')),
      [WORKSPACE_ONE.root, WORKSPACE_TWO.root],
      'groups sort by Workspace title and only non-empty groups render',
    )
    assert.deepEqual(
      renderedGroups.map(group => group.getAttribute('data-need-you-group-kind')),
      ['workspace', 'workspace'],
    )
    for (const group of renderedGroups) {
      assert.equal(
        group.querySelector<HTMLElement>('[data-need-you-workspace]')?.textContent?.trim(),
        group.getAttribute('data-need-you-group') === WORKSPACE_ONE.root ? 'One' : 'Two',
        'the group title names its own Workspace',
      )
    }
    assert.equal(
      groupByKey(container, WORKSPACE_ONE.root)!
        .querySelector<HTMLElement>('[data-need-you-group-count]')?.textContent?.trim(),
      '3',
      'the group shows its row count',
    )
    assert.equal(
      groupByKey(container, WORKSPACE_TWO.root)!
        .querySelector<HTMLElement>('[data-need-you-group-count]')?.textContent?.trim(),
      '1',
    )
    assert.equal(container.querySelector<HTMLElement>('[data-need-you-count]')?.textContent?.trim(), '4')

    const leadOneRows = Array.from(
      groupByKey(container, WORKSPACE_ONE.root)!.querySelectorAll<HTMLElement>('[data-need-you-row]'),
    )
    assert.deepEqual(
      leadOneRows.map(row => row.getAttribute('data-need-you-row-kind')),
      ['derived', 'ticket', 'ticket'],
      'a derived row sorts before the ticket rows',
    )
    assert.deepEqual(
      leadOneRows.map(row => row.querySelector<HTMLElement>('[data-need-you-ticket]')?.textContent?.trim()),
      ['run-needs-decision:customer', 'customer/03', 'customer/01'],
      'the derived row stays first and ticket rows sort by ticket number descending (newest first)',
    )
    assert.equal(
      leadOneRows[0]!.getAttribute('data-need-you-derived'),
      'true',
      'the derived row is marked as derived from run state',
    )
    assert.match(
      leadOneRows[0]!.querySelector<HTMLElement>('[data-need-you-hint]')?.textContent ?? '',
      /From the run record/,
      'the derived row says it comes from the run record',
    )
    for (const row of rows(container)) {
      assert.equal(row.querySelectorAll('button').length, 0, 'no row renders a write or jump button')
    }

    const openOne = groupByKey(container, WORKSPACE_ONE.root)!
      .querySelector<HTMLButtonElement>('[data-need-you-open-domain-lead]')
    assert.ok(openOne, 'the group offers the Domain Lead jump')
    assert.equal(openOne!.getAttribute('data-need-you-open-domain-lead'), 'lead-one')
    assert.equal(openOne!.textContent?.trim(), 'Open this Workspace’s Domain Lead')
    await click(openOne!)
    const openTwo = groupByKey(container, WORKSPACE_TWO.root)!
      .querySelector<HTMLButtonElement>('[data-need-you-open-domain-lead]')
    assert.ok(openTwo)
    await click(openTwo!)
    assert.deepEqual(opened, ['lead-one', 'lead-two'], 'each group opens its own Workspace Domain Lead')
  })
})

test('a Workspace with no Domain Lead shows no dead button and points at the Workspace entry', async () => {
  const tasks: NeedYouTask[] = [
    ticket('alpha', '01', { workspace: WORKSPACE_ONE.root }),
    ticket('beta', '01', { workspace: WORKSPACE_THREE.root }),
  ]
  await withPanel({
    role: 'controller',
    workspaces: [WORKSPACE_ONE, WORKSPACE_THREE],
    tasks,
  }, async ({ container, opened, parsedRequests }) => {
    const leadless = groupByKey(container, WORKSPACE_THREE.root)
    assert.ok(leadless, 'the Workspace without a Domain Lead still lists its rows')
    assert.equal(leadless!.querySelector('[data-need-you-open-domain-lead]'), null, 'no dead jump button')
    assert.equal(
      leadless!.querySelector('[data-need-you-no-domain-lead]')?.textContent?.trim(),
      'No Domain Lead yet',
      'the group title marks the missing Domain Lead',
    )
    assert.match(
      leadless!.querySelector('[data-need-you-no-domain-lead-hint]')?.textContent ?? '',
      /Workspace entry above/,
      'the guidance points at the Workspace entry above instead of creating one',
    )
    assert.equal(leadless!.querySelectorAll('[data-need-you-row]').length, 1)
    assert.ok(
      groupByKey(container, WORKSPACE_ONE.root)!.querySelector('[data-need-you-open-domain-lead]'),
      'a Workspace that has a Domain Lead keeps its jump',
    )
    assert.deepEqual(opened, [], 'nothing is opened and no Domain Lead is auto-created')
    assert.deepEqual(
      parsedRequests().map(request => request.action),
      ['overview', 'need-you'],
      'the panel only reads; it never creates a Domain Lead',
    )
  })
})

test('the Domain Lead groups need-you rows by feature with a ticket number and text guidance', async () => {
  const tasks: NeedYouTask[] = [
    ticket('beta', '01', { execution: 'failed', waitsFor: 'blocked' }),
    ticket('alpha', '02', { execution: 'needs-decision', waitsFor: 'answer' }),
    ticket('alpha', '01'),
  ]
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    tasks,
  }, async ({ container }) => {
    const renderedGroups = groups(container)
    assert.deepEqual(
      renderedGroups.map(group => group.getAttribute('data-need-you-group')),
      ['alpha', 'beta'],
      'feature groups sort by name and empty features are hidden',
    )
    assert.deepEqual(
      renderedGroups.map(group => group.getAttribute('data-need-you-group-kind')),
      ['feature', 'feature'],
    )
    assert.equal(container.querySelector(`[data-need-you-group="gamma"]`), null)
    assert.equal(
      renderedGroups[0]!.querySelector<HTMLElement>('[data-need-you-group-title]')?.textContent?.trim(),
      'alpha',
    )
    assert.equal(
      renderedGroups[0]!.querySelector<HTMLElement>('[data-need-you-group-count]')?.textContent?.trim(),
      '2',
    )
    const alphaRows = Array.from(
      renderedGroups[0]!.querySelectorAll<HTMLElement>('[data-need-you-row]'),
    )
    assert.deepEqual(
      alphaRows.map(row => row.querySelector<HTMLElement>('[data-need-you-ticket]')?.textContent?.trim()),
      ['alpha/02', 'alpha/01'],
      'ticket rows sort by ticket number descending, the highest number on top',
    )
    assert.match(
      alphaRows[0]!.querySelector<HTMLElement>('[data-need-you-hint]')?.textContent ?? '',
      /Answer in this conversation/,
      'a needs-decision ticket explains the answer path',
    )
    assert.match(
      alphaRows[0]!.querySelector<HTMLElement>('[data-need-you-hint]')?.textContent ?? '',
      /returns to pending/,
    )
    assert.match(
      alphaRows[1]!.querySelector<HTMLElement>('[data-need-you-hint]')?.textContent ?? '',
      /Resolve it, or change the ticket and rerun/,
      'a blocked ticket explains how to handle it',
    )
    assert.equal(
      container.querySelector('[data-need-you] button'),
      null,
      'the Domain Lead view renders no Open Domain Lead button',
    )
    assert.equal(container.querySelector('[data-need-you-open-domain-lead]'), null)
  })
})

test('derived rows say they come from the run record and sort before ticket rows in their group', async () => {
  const tasks: NeedYouTask[] = [
    ticket('alpha', '03'),
    { ...ticket('alpha', 'run'), id: 'run-dispatch-failed:alpha', execution: 'failed', waitsFor: 'blocked' },
    ticket('alpha', '01'),
    { ...ticket('alpha', 'orchestrator'), id: 'orchestrator-failure:alpha', execution: 'failed', waitsFor: 'blocked' },
    ticket('alpha', '02'),
  ]
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    tasks,
  }, async ({ container }) => {
    const rendered = rows(container)
    assert.deepEqual(
      rendered.map(row => row.querySelector<HTMLElement>('[data-need-you-ticket]')?.textContent?.trim()),
      [
        'orchestrator-failure:alpha',
        'run-dispatch-failed:alpha',
        'alpha/03',
        'alpha/02',
        'alpha/01',
      ],
      'derived rows sort first, then ticket rows by ticket number descending',
    )
    for (const row of rendered.slice(0, 2)) {
      assert.equal(row.getAttribute('data-need-you-derived'), 'true')
      assert.match(
        row.querySelector<HTMLElement>('[data-need-you-hint]')?.textContent ?? '',
        /From the run record; a retry or the next run clears it/,
      )
    }
    for (const row of rendered.slice(2)) {
      assert.equal(row.getAttribute('data-need-you-derived'), null)
    }
  })
})

test('without Workspace navigation the controller group shows a non-clickable hint instead of a dead button', async () => {
  await withPanel({
    role: 'controller',
    workspaces: [WORKSPACE_ONE],
    navigation: false,
    tasks: [ticket('alpha', '01', { workspace: WORKSPACE_ONE.root })],
  }, async ({ container }) => {
    const group = groupByKey(container, WORKSPACE_ONE.root)
    assert.ok(group, 'the group still lists its rows')
    assert.equal(group!.querySelectorAll('button').length, 0, 'no dead action button is rendered')
    assert.equal(
      group!.querySelector('[data-need-you-navigation-unavailable]')?.textContent?.trim(),
      'Domain Lead navigation is unavailable',
    )
  })
})

test('orchestrator, Worker and other roles neither read nor render the need-you section', async () => {
  for (const role of ['orchestrator', 'worker', 'other'] as const) {
    await withPanel({
      role,
      workspaces: [WORKSPACE_ONE],
      tasks: [ticket('alpha', '01', { workspace: WORKSPACE_ONE.root })],
    }, async ({ container, parsedRequests }) => {
      assert.equal(container.querySelector('[data-need-you]'), null, `${role}: no need-you section`)
      assert.equal(container.querySelectorAll('[data-need-you-row]').length, 0, `${role}: no need-you row`)
      assert.equal(
        parsedRequests().some(request => request.action === 'need-you'),
        false,
        `${role}: no need-you read`,
      )
    })
  }
})

test('the role-graded need-you copy follows the Client locale dictionary in both zh and en', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  const en = translator(mod.messages.en)
  await withPanel({
    role: 'controller',
    workspaces: [WORKSPACE_ONE, WORKSPACE_THREE],
    t: zh,
    tasks: [
      ticket('alpha', '01', { workspace: WORKSPACE_ONE.root }),
      ticket('beta', '01', { workspace: WORKSPACE_THREE.root }),
    ],
  }, async ({ container, rerender }) => {
    assert.match(container.textContent ?? '', /待你处理/)
    assert.match(container.textContent ?? '', /打开该 ws 的领域主责/)
    assert.match(container.textContent ?? '', /暂无领域主责/)
    assert.match(container.textContent ?? '', /请在上方 Workspace 入口/)

    await rerender(en)
    assert.match(container.textContent ?? '', /Needs you/)
    assert.match(container.textContent ?? '', /Open this Workspace’s Domain Lead/)
    assert.match(container.textContent ?? '', /No Domain Lead yet/)
    assert.match(container.textContent ?? '', /Workspace entry above/)
    assert.equal(container.textContent?.includes('待你处理'), false, 'the zh copy is gone after switching')
  })

  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    t: zh,
    tasks: [ticket('alpha', '01', { execution: 'needs-decision', waitsFor: 'answer' })],
  }, async ({ container, rerender }) => {
    assert.match(container.textContent ?? '', /在对话里回答即可/)
    assert.match(container.textContent ?? '', /回到 pending/)

    await rerender(en)
    assert.match(container.textContent ?? '', /Answer in this conversation/)
    assert.match(container.textContent ?? '', /returns to pending/)
  })
})

test('the Client prefers the Host rowKind and hint and falls back per field when missing', async () => {
  const tasks: NeedYouTask[] = [
    // The Host says derived even though the id carries no derived prefix.
    { ...ticket('alpha', '09'), id: 'custom-run-row', rowKind: 'derived', hint: 'HOST DERIVED HINT' },
    // The Host hint wins while rowKind falls back to the id prefix.
    { ...ticket('alpha', '08'), id: 'run-dispatch-failed:alpha', hint: 'HOST PREFIXED HINT' },
    // The Host says ticket even though the id carries a derived prefix.
    { ...ticket('alpha', '01'), id: 'run-needs-decision:alpha', rowKind: 'ticket' },
    // Neither field: the Client's own prefix and copy fallback stay as in 25.
    ticket('alpha', '02', { execution: 'needs-decision', waitsFor: 'answer' }),
  ]
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    tasks,
  }, async ({ container }) => {
    const derivedByHost = rowByTicket(container, 'custom-run-row')
    assert.ok(derivedByHost, 'the row without a derived prefix still renders')
    assert.equal(derivedByHost!.getAttribute('data-need-you-row-kind'), 'derived')
    assert.equal(derivedByHost!.getAttribute('data-need-you-derived'), 'true')
    assert.equal(
      derivedByHost!.querySelector<HTMLElement>('[data-need-you-hint]')?.textContent?.trim(),
      'HOST DERIVED HINT',
      'the Host hint wins over the local derived copy',
    )
    assert.doesNotMatch(
      derivedByHost!.querySelector<HTMLElement>('[data-need-you-hint]')?.textContent ?? '',
      /From the run record/,
    )

    const hintOnly = rowByTicket(container, 'run-dispatch-failed:alpha')
    assert.ok(hintOnly)
    assert.equal(hintOnly!.getAttribute('data-need-you-row-kind'), 'derived', 'the id prefix still classifies the row')
    assert.equal(
      hintOnly!.querySelector<HTMLElement>('[data-need-you-hint]')?.textContent?.trim(),
      'HOST PREFIXED HINT',
    )

    const kindOnly = rowByTicket(container, 'run-needs-decision:alpha')
    assert.ok(kindOnly)
    assert.equal(kindOnly!.getAttribute('data-need-you-row-kind'), 'ticket', 'the Host rowKind wins over the prefix')
    assert.equal(kindOnly!.getAttribute('data-need-you-derived'), null)
    assert.match(
      kindOnly!.querySelector<HTMLElement>('[data-need-you-hint]')?.textContent ?? '',
      /Resolve it, or change the ticket and rerun/,
      'a ticket without a Host hint keeps the local blocked copy',
    )

    const localOnly = rowByTicket(container, 'alpha/02')
    assert.ok(localOnly)
    assert.equal(localOnly!.getAttribute('data-need-you-row-kind'), 'ticket')
    assert.match(
      localOnly!.querySelector<HTMLElement>('[data-need-you-hint]')?.textContent ?? '',
      /Answer in this conversation/,
      'an old Host row keeps the local needs-decision copy',
    )
  })
})

test('the controller renders a Host ticket hint that its own local copy would hide', async () => {
  await withPanel({
    role: 'controller',
    workspaces: [WORKSPACE_ONE],
    tasks: [
      ticket('alpha', '01', { workspace: WORKSPACE_ONE.root, hint: 'HOST CONTROLLER HINT' }),
    ],
  }, async ({ container }) => {
    const row = rowByTicket(container, 'alpha/01')
    assert.ok(row)
    assert.equal(
      row!.querySelector<HTMLElement>('[data-need-you-hint]')?.textContent?.trim(),
      'HOST CONTROLLER HINT',
      'a Host hint is rendered even in the controller view',
    )
  })
})

test('the panel distinguishes blocked(prerequisite-dropped) from a generic blocked row in zh and en', async () => {
  const tasks: NeedYouTask[] = [
    ticket('alpha', '01', { execution: 'blocked', waitsFor: 'blocked', blockedCause: 'prerequisite-dropped' }),
    ticket('alpha', '02', { execution: 'blocked', waitsFor: 'blocked' }),
  ]
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    tasks,
  }, async ({ container, rerender }) => {
    const affected = rowByTicket(container, 'alpha/01')
    const generic = rowByTicket(container, 'alpha/02')
    assert.ok(affected)
    assert.ok(generic)
    assert.equal(affected.getAttribute('data-need-you-kind'), 'prerequisite-dropped')
    assert.equal(generic.getAttribute('data-need-you-kind'), 'blocked')
    assert.match(affected.textContent ?? '', /Prerequisite cancelled/u)
    assert.match(
      affected.querySelector<HTMLElement>('[data-need-you-hint]')?.textContent ?? '',
      /redefine the ticket or cancel it too/u,
    )
    assert.doesNotMatch(generic.textContent ?? '', /Prerequisite cancelled/u)

    const mod = loadClient()
    await rerender(translator(mod.messages.zh))
    const zhAffected = rowByTicket(container, 'alpha/01')
    assert.ok(zhAffected)
    assert.match(zhAffected.textContent ?? '', /前置已取消/u)
    assert.match(
      zhAffected.querySelector<HTMLElement>('[data-need-you-hint]')?.textContent ?? '',
      /请重新定义这张票，或一并取消/u,
    )
  })
})
