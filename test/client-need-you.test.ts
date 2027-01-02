import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { unionPortfolioRunAuthorityScope } from '../src/portfolio-run-authority-operations.js'
import type { PortfolioRunAuthorityScope } from '../src/portfolio-run-authority.js'

const require = createRequire(import.meta.url)
const COMMAND_PREFIX = '/superagent-workspace '
const AUTHORITY_COMMAND_PREFIX = '/superagent-authority '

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
  /** Host-derived owner; absent on an older Host (read as human). */
  owner?: 'human' | 'domain-lead'
  /** Host repair-request metadata: only an open major request is a human approval row. */
  source?: 'repair-request'
  repairKind?: string
  risk?: 'routine' | 'major'
  approvalRequired?: boolean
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
    HTMLTextAreaElement: globals.HTMLTextAreaElement,
    Event: globals.Event,
    MouseEvent: globals.MouseEvent,
    Node: globals.Node,
    IS_REACT_ACT_ENVIRONMENT: globals.IS_REACT_ACT_ENVIRONMENT,
  }
  globals.window = dom.window
  globals.document = dom.window.document
  globals.HTMLElement = dom.window.HTMLElement
  globals.HTMLInputElement = dom.window.HTMLInputElement
  globals.HTMLTextAreaElement = dom.window.HTMLTextAreaElement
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

async function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(globalThis.HTMLInputElement.prototype, 'value')?.set
  assert.ok(setter, 'HTMLInputElement value setter exists')
  await act(async () => {
    setter.call(input, value)
    input.dispatchEvent(new globalThis.Event('input', { bubbles: true }))
    input.dispatchEvent(new globalThis.Event('change', { bubbles: true }))
  })
}

/** Type into a controlled textarea through React's input listener. */
async function typeIntoTextarea(element: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    (globalThis as unknown as { HTMLTextAreaElement: typeof HTMLTextAreaElement }).HTMLTextAreaElement.prototype,
    'value',
  )?.set
  assert.ok(setter, 'HTMLTextAreaElement value setter exists')
  await act(async () => {
    setter.call(element, value)
    element.dispatchEvent(new globalThis.Event('input', { bubbles: true }))
  })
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
    if (line.startsWith(AUTHORITY_COMMAND_PREFIX)) {
      const request = JSON.parse(line.slice(AUTHORITY_COMMAND_PREFIX.length)) as Record<string, unknown>
      if (options.authority !== undefined) {
        const result = await options.authority(request)
        if (result !== undefined) return result
      }
      return commandFailure(`Unsupported authority action ${String(request.action)}`)
    }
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
    if (request.action === 'answer-task') {
      if (options.answerTask === undefined) {
        return commandFailure(`Unsupported Workspace action ${request.action}`)
      }
      return await options.answerTask(request)
    }

    if (request.action === 'settle-repair-request') {
      if (options.settle === undefined) return commandFailure('this test provides no repair settle handler')
      return await options.settle(request)
    }
    return commandFailure(`Unsupported Workspace action ${request.action}`)
  }
  const parsedRequests = () => requests.map(request => JSON.parse(
    request.line.startsWith(AUTHORITY_COMMAND_PREFIX)
      ? request.line.slice(AUTHORITY_COMMAND_PREFIX.length)
      : request.line.slice(COMMAND_PREFIX.length),
  ))
  return { execute, requests, parsedRequests }
}

interface AnswerTaskRequest {
  action: 'answer-task'
  feature: string
  task: string
  answer: string
  workspace?: string
}

interface SettleRepairRequest {
  action: 'settle-repair-request'
  requestId: string
  status: 'accepted' | 'rejected'
  resolution: string
}

interface PanelOptions {
  tasks: NeedYouTask[]
  role?: Role
  workspaces?: WorkspaceFixture[]
  navigation?: boolean
  needYouWorkspace?: string
  t?: Translator
  /** Fake Host `answer-task` handler; a test mutates its own ticket list to model pending. */
  answerTask?: (
    request: AnswerTaskRequest,
  ) => RemoteResult<CommandExecution> | Promise<RemoteResult<CommandExecution>>
  /** Answer the panel's settle-repair-request command in a test. */
  settle?: (request: SettleRepairRequest) =>
    | RemoteResult<CommandExecution | undefined>
    | Promise<RemoteResult<CommandExecution | undefined>>
  /**
   * Response of the human-only /superagent-authority command. The test can
   * mutate `tasks` in the same call, as the real Host record would change the
   * next need_you read; a Promise lets a test hold the submission in flight.
   */
  authority?: (
    request: Record<string, unknown>,
  ) => RemoteResult<CommandExecution> | Promise<RemoteResult<CommandExecution>> | undefined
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

/** The top-level need-you section for one owner (human or domain-lead). */
function ownerSection(container: HTMLElement, owner: 'human' | 'domain-lead'): HTMLElement | null {
  return container.querySelector<HTMLElement>(`section[data-need-you-owner="${owner}"]`)
}

/** The controller's per-Workspace navigation item above the owner sections. */
function workspaceNavItem(container: HTMLElement, root: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[data-need-you-workspace-nav-item="${root}"]`)
}

/** The ticket ids in one owner section, in rendered order. */
function ownerRowIds(container: HTMLElement, owner: 'human' | 'domain-lead'): string[] {
  const section = ownerSection(container, owner)
  if (section === null) return []
  return Array.from(section.querySelectorAll<HTMLElement>('[data-need-you-row]')).map(row => (
    row.querySelector<HTMLElement>('[data-need-you-ticket]')?.textContent?.trim() ?? ''
  ))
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

    const openOne = workspaceNavItem(container, WORKSPACE_ONE.root)!
      .querySelector<HTMLButtonElement>('[data-need-you-open-domain-lead]')
    assert.ok(openOne, 'the Workspace navigation offers the Domain Lead jump')
    assert.equal(openOne!.getAttribute('data-need-you-open-domain-lead'), 'lead-one')
    assert.equal(openOne!.textContent?.trim(), 'Open this Workspace’s Domain Lead')
    await click(openOne!)
    const openTwo = workspaceNavItem(container, WORKSPACE_TWO.root)!
      .querySelector<HTMLButtonElement>('[data-need-you-open-domain-lead]')
    assert.ok(openTwo)
    await click(openTwo!)
    assert.deepEqual(opened, ['lead-one', 'lead-two'], 'each Workspace navigation item opens its own Domain Lead')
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
    const leadlessNav = workspaceNavItem(container, WORKSPACE_THREE.root)
    assert.ok(leadlessNav, 'the Workspace without a Domain Lead still has its navigation item')
    assert.equal(leadlessNav!.querySelector('[data-need-you-open-domain-lead]'), null, 'no dead jump button')
    assert.equal(
      leadlessNav!.querySelector('[data-need-you-no-domain-lead]')?.textContent?.trim(),
      'No Domain Lead yet',
      'the navigation item marks the missing Domain Lead',
    )
    assert.match(
      leadlessNav!.querySelector('[data-need-you-no-domain-lead-hint]')?.textContent ?? '',
      /Workspace entry above/,
      'the guidance points at the Workspace entry above instead of creating one',
    )
    assert.equal(leadless!.querySelectorAll('[data-need-you-row]').length, 1)
    assert.ok(
      workspaceNavItem(container, WORKSPACE_ONE.root)!.querySelector('[data-need-you-open-domain-lead]'),
      'a Workspace that has a Domain Lead keeps its jump',
    )
    assert.deepEqual(opened, [], 'nothing is opened and no Domain Lead is auto-created')
    assert.equal(container.querySelector('[data-controller-feishu-binding]'), null, 'no Feishu channel editor is rendered')
    assert.equal(container.querySelector('[data-quiet-hours]'), null, 'no quiet-hours editor is rendered')
    assert.deepEqual(
      parsedRequests().map(request => request.action),
      ['overview', 'need-you'],
      'the panel only reads overview and need-you; it never creates a Domain Lead',
    )
    assert.equal(
      parsedRequests().some(request => (
        String(request.action).startsWith('controller-feishu-binding-')
        || String(request.action).startsWith('notify-quiet-hours')
      )),
      false,
      'the controller workbench sends neither old Feishu binding nor quiet-hours request',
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
    assert.deepEqual(
      Array.from(container.querySelectorAll<HTMLButtonElement>('[data-need-you] button'))
        .map(button => button.getAttribute('data-need-you-answer-open')),
      ['alpha/02'],
      'the only need-you button is the 回答 control of the needs-decision row',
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
      workspaceNavItem(container, WORKSPACE_ONE.root)!
        .querySelector('[data-need-you-navigation-unavailable]')?.textContent?.trim(),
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

test('need-you rows split into the human and domain-lead sections by owner; a missing owner stays human', async () => {
  const tasks: NeedYouTask[] = [
    ticket('alpha', '01', { execution: 'needs-decision', waitsFor: 'answer', owner: 'human' }),
    ticket('alpha', '02', { owner: 'domain-lead' }),
    ticket('alpha', '03', { execution: 'failed', waitsFor: 'blocked', owner: 'domain-lead' }),
    // An older Host sends no owner: the row must keep showing as a human row.
    ticket('alpha', '04'),
  ]
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    tasks,
  }, async ({ container }) => {
    const human = ownerSection(container, 'human')
    const domainLead = ownerSection(container, 'domain-lead')
    assert.ok(human, 'the 待你处理 section renders')
    assert.ok(domainLead, 'the 等领域主责 section renders')
    assert.match(human!.textContent ?? '', /Needs you/u, 'the human section keeps the old name')
    assert.match(domainLead!.textContent ?? '', /Waiting on the Domain Lead/u)
    assert.deepEqual(
      ownerRowIds(container, 'human'),
      // 42's ordering rule: in-flight first, then ticket number descending.
      ['alpha/04', 'alpha/01'],
      'human-owned rows and the owner-less old-Host row are in 待你处理',
    )
    assert.deepEqual(
      ownerRowIds(container, 'domain-lead'),
      ['alpha/03', 'alpha/02'],
      'domain-lead rows are in 等领域主责',
    )
    assert.equal(rowByTicket(container, 'alpha/01')?.getAttribute('data-need-you-owner'), 'human')
    assert.equal(rowByTicket(container, 'alpha/02')?.getAttribute('data-need-you-owner'), 'domain-lead')
    assert.equal(
      rowByTicket(container, 'alpha/04')?.getAttribute('data-need-you-owner'),
      'human',
      'an older Host row without owner is classified as human and does not throw',
    )
    assert.equal(
      human!.querySelector<HTMLElement>('[data-need-you-count]')?.textContent?.trim(),
      '2',
      'the human section counts only its own rows',
    )
    assert.equal(
      domainLead!.querySelector<HTMLElement>('[data-need-you-count]')?.textContent?.trim(),
      '2',
      'the domain-lead section counts only its own rows',
    )
    assert.equal(rows(container).length, 4, 'no row is dropped or duplicated by the split')
  })
})

test('the domain-lead section is read-only and human rows keep their action slot', async () => {
  const tasks: NeedYouTask[] = [
    ticket('alpha', '01', { execution: 'needs-decision', waitsFor: 'answer', owner: 'human' }),
    ticket('alpha', '02', { owner: 'domain-lead' }),
  ]
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    tasks,
  }, async ({ container }) => {
    const human = ownerSection(container, 'human')!
    const domainLead = ownerSection(container, 'domain-lead')!
    const humanRow = rowByTicket(container, 'alpha/01')!
    const leadRow = rowByTicket(container, 'alpha/02')!

    assert.ok(humanRow.querySelector('[data-need-you-actions]'), 'the human row keeps an action slot')
    assert.equal(humanRow.querySelectorAll('button').length, 1, 'the human needs-decision row carries only its 回答 control')
    assert.ok(humanRow.querySelector('[data-need-you-answer-open="alpha/01"]'), 'the 回答 control is the action')
    assert.equal(leadRow.querySelector('[data-need-you-actions]'), null, 'the domain-lead row has no action slot')
    assert.equal(leadRow.querySelectorAll('button').length, 0, 'the domain-lead row has no action button')

    assert.equal(
      domainLead.querySelectorAll('[data-need-you-actions]').length,
      0,
      'the whole 等领域主责 section renders no action slot',
    )
    assert.equal(
      domainLead.querySelectorAll('button').length,
      0,
      'the 等领域主责 section renders no button at all',
    )
    assert.equal(
      human.querySelectorAll('[data-need-you-actions]').length,
      1,
      'only the human row in 待你处理 keeps the action slot',
    )
  })
})

test('both owner sections have zh and en titles and descriptions', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  const en = translator(mod.messages.en)
  const tasks: NeedYouTask[] = [
    ticket('alpha', '01', { execution: 'needs-decision', waitsFor: 'answer', owner: 'human' }),
    ticket('alpha', '02', { owner: 'domain-lead' }),
  ]
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    t: zh,
    tasks,
  }, async ({ container, rerender }) => {
    let human = ownerSection(container, 'human')!
    let domainLead = ownerSection(container, 'domain-lead')!
    assert.equal(human.querySelector('[data-need-you-owner-title]')?.textContent?.trim(), '待你处理')
    assert.equal(domainLead.querySelector('[data-need-you-owner-title]')?.textContent?.trim(), '等领域主责')
    assert.match(
      human.querySelector('[data-need-you-owner-description]')?.textContent ?? '',
      /只有你能决定的事/,
      'the human section explains who owns its rows',
    )
    assert.match(
      domainLead.querySelector('[data-need-you-owner-description]')?.textContent ?? '',
      /领域主责自己能处置的事/,
      'the domain-lead section explains it is read-only',
    )

    await rerender(en)
    human = ownerSection(container, 'human')!
    domainLead = ownerSection(container, 'domain-lead')!
    assert.equal(human.querySelector('[data-need-you-owner-title]')?.textContent?.trim(), 'Needs you')
    assert.equal(domainLead.querySelector('[data-need-you-owner-title]')?.textContent?.trim(), 'Waiting on the Domain Lead')
    assert.match(
      human.querySelector('[data-need-you-owner-description]')?.textContent ?? '',
      /Only you can decide these/u,
      'the English human description exists',
    )
    assert.match(
      domainLead.querySelector('[data-need-you-owner-description]')?.textContent ?? '',
      /read-only/u,
      'the English domain-lead description exists',
    )
    assert.equal(container.textContent?.includes('待你处理'), false, 'the Chinese owner copy is gone after switching')
  })
})

test('in the controller view the domain-lead section renders no button; the Workspace jump is outside it', async () => {
  const tasks: NeedYouTask[] = [
    ticket('alpha', '01', {
      execution: 'needs-decision',
      waitsFor: 'answer',
      owner: 'human',
      workspace: WORKSPACE_ONE.root,
    }),
    ticket('alpha', '02', { owner: 'domain-lead', workspace: WORKSPACE_ONE.root }),
  ]
  await withPanel({
    role: 'controller',
    workspaces: [WORKSPACE_ONE],
    tasks,
  }, async ({ container }) => {
    const human = ownerSection(container, 'human')!
    const domainLead = ownerSection(container, 'domain-lead')!
    assert.deepEqual(ownerRowIds(container, 'human'), ['alpha/01'])
    assert.deepEqual(ownerRowIds(container, 'domain-lead'), ['alpha/02'])
    assert.equal(domainLead.querySelectorAll('button').length, 0, 'the domain-lead section is button-free')
    assert.equal(domainLead.querySelector('[data-need-you-actions]'), null)
    assert.equal(human.querySelector('[data-need-you-actions]') !== null, true)
    const nav = workspaceNavItem(container, WORKSPACE_ONE.root)
    assert.ok(nav, 'the controller keeps one Workspace navigation item')
    assert.ok(
      nav!.querySelector('[data-need-you-open-domain-lead="lead-one"]'),
      'the Workspace jump lives in the navigation strip, outside both owner sections',
    )
    assert.equal(
      nav!.closest('[data-need-you-owner]'),
      null,
      'the navigation strip is not inside either owner section',
    )
    assert.equal(
      container.querySelectorAll('[data-need-you-open-domain-lead]').length,
      1,
      'a Workspace with rows in both sections gets exactly one jump control',
    )
  })
})

test('only a human-owned needs-decision ticket row carries the 回答 control, with zh/en name and copy', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  const tasks: NeedYouTask[] = [
    ticket('alpha', '01', { execution: 'needs-decision', waitsFor: 'answer', owner: 'human' }),
    ticket('alpha', '02', { execution: 'needs-decision', waitsFor: 'answer', owner: 'domain-lead' }),
    ticket('alpha', '03', { execution: 'blocked', waitsFor: 'blocked', owner: 'human' }),
    {
      ...ticket('alpha', '04', { execution: 'needs-decision', waitsFor: 'answer', owner: 'human' }),
      id: 'run-needs-decision:alpha',
      rowKind: 'derived',
    },
  ]
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    t: zh,
    tasks,
  }, async ({ container, rerender }) => {
    const answerable = rowByTicket(container, 'alpha/01')!
    const answerButton = answerable.querySelector<HTMLButtonElement>('[data-need-you-answer-open="alpha/01"]')
    assert.ok(answerButton, 'the human needs-decision ticket row carries the 回答 control')
    assert.equal(answerButton!.textContent?.trim(), '回答')
    assert.equal(answerButton!.getAttribute('aria-label'), '回答票 alpha/01', 'the button has an accessible name')
    assert.equal(answerable.querySelectorAll('button').length, 1, 'the answer control is the only button in the row')

    for (const id of ['alpha/02', 'alpha/03', 'run-needs-decision:alpha']) {
      const row = rowByTicket(container, id)
      assert.ok(row, `${id} is rendered`)
      assert.equal(row!.querySelector('[data-need-you-answer-open]'), null, `${id} has no 回答 control`)
      assert.equal(row!.querySelectorAll('button').length, 0, `${id} renders no button`)
    }
    assert.equal(ownerSection(container, 'domain-lead')!.querySelectorAll('button').length, 0,
      'the domain-lead section stays read-only')

    await rerender(translator(mod.messages.en))
    const englishButton = rowByTicket(container, 'alpha/01')!
      .querySelector<HTMLButtonElement>('[data-need-you-answer-open="alpha/01"]')
    assert.ok(englishButton, 'the answer button survives a locale change')
    assert.equal(englishButton!.textContent?.trim(), 'Answer')
    assert.equal(englishButton!.getAttribute('aria-label'), 'Answer ticket alpha/01')
    assert.match(mod.messages.en['needYou.answer.empty'], /answer/i)
    assert.match(mod.messages.zh['needYou.answer.empty'], /回答/)
  })
})

test('回答 opens an inline input, submits the shared answer-task request, and the pending row disappears', async () => {
  const tasks: NeedYouTask[] = [
    ticket('alpha', '01', {
      execution: 'needs-decision',
      waitsFor: 'answer',
      owner: 'human',
      workspace: WORKSPACE_ONE.root,
    }),
    ticket('alpha', '02', { owner: 'domain-lead', workspace: WORKSPACE_ONE.root }),
  ]
  let execution = 'needs-decision'
  let writes = 0
  await withPanel({
    role: 'controller',
    workspaces: [WORKSPACE_ONE],
    tasks,
    answerTask: async (request) => {
      writes += 1
      assert.equal(request.action, 'answer-task')
      assert.equal(request.feature, 'alpha')
      assert.equal(request.task, 'alpha/01')
      assert.equal(request.answer, 'Use the blue widget')
      assert.equal(request.workspace, WORKSPACE_ONE.root)
      execution = 'pending'
      const index = tasks.findIndex(task => task.id === 'alpha/01')
      if (index >= 0) tasks.splice(index, 1)
      return commandSuccess({
        workspace: WORKSPACE_ONE.root,
        feature: 'alpha',
        task: { id: 'alpha/01', execution: 'pending' },
        changed: true,
        execution: 2,
      })
    },
  }, async ({ container, parsedRequests }) => {
    const row = rowByTicket(container, 'alpha/01')!
    assert.equal(row.querySelector('[data-need-you-answer]'), null, 'the input is collapsed before the click')
    const open = row.querySelector<HTMLButtonElement>('[data-need-you-answer-open="alpha/01"]')
    assert.ok(open, 'the human needs-decision row carries an 回答 button')

    await click(open!)
    const openRow = rowByTicket(container, 'alpha/01')!
    const input = openRow.querySelector<HTMLInputElement>('[data-need-you-answer-input="alpha/01"]')
    assert.ok(input, 'clicking 回答 opens the inline input inside the row')
    assert.equal(openRow.querySelector('[data-need-you-answer-open]'), null, 'the open button becomes the form')
    await typeInto(input!, 'Use the blue widget')
    const submit = openRow.querySelector<HTMLButtonElement>('[data-need-you-answer-submit="alpha/01"]')
    assert.ok(submit, 'the open form has a submit button')
    assert.equal(submit!.getAttribute('aria-label'), null)
    assert.equal(submit!.textContent?.trim(), 'Submit answer')

    await click(submit!)

    assert.equal(writes, 1, 'one answer-task request carried the answer')
    assert.equal(execution, 'pending', 'the Host recorded the answer and moved the ticket back to pending')
    assert.equal(rowByTicket(container, 'alpha/01'), undefined, 'the refreshed need-you read no longer lists the row')
    assert.ok(rowByTicket(container, 'alpha/02'), 'the other rows remain')
    const answers = parsedRequests().filter(request => request.action === 'answer-task')
    assert.equal(answers.length, 1)
    assert.deepEqual(answers[0], {
      action: 'answer-task',
      feature: 'alpha',
      task: 'alpha/01',
      answer: 'Use the blue widget',
      workspace: WORKSPACE_ONE.root,
    })
    assert.equal(
      parsedRequests().filter(request => request.action === 'need-you').length,
      2,
      'the row disappears only after the fresh need-you read following the Host answer',
    )
  })
})

test('an empty answer is rejected inline and never reaches the Host; typing clears the error', async () => {
  const mod = loadClient()
  const tasks: NeedYouTask[] = [
    ticket('alpha', '01', {
      execution: 'needs-decision',
      waitsFor: 'answer',
      owner: 'human',
      workspace: WORKSPACE_ONE.root,
    }),
  ]
  await withPanel({
    role: 'controller',
    workspaces: [WORKSPACE_ONE],
    t: translator(mod.messages.zh),
    tasks,
  }, async ({ container, parsedRequests }) => {
    await click(container.querySelector<HTMLButtonElement>('[data-need-you-answer-open="alpha/01"]')!)
    let submit = container.querySelector<HTMLButtonElement>('[data-need-you-answer-submit="alpha/01"]')
    assert.ok(submit)
    assert.equal(submit!.textContent?.trim(), '提交回答')
    await click(submit!)

    const error = container.querySelector<HTMLElement>('[data-need-you-answer-error="alpha/01"]')
    assert.ok(error, 'the empty answer is rejected inline in the row')
    assert.equal(error!.getAttribute('role'), 'alert')
    assert.equal(error!.textContent?.trim(), '请先填写回答再提交。')
    assert.equal(parsedRequests().some(request => request.action === 'answer-task'), false,
      'the empty answer sends no Host request')

    const input = container.querySelector<HTMLInputElement>('[data-need-you-answer-input="alpha/01"]')!
    await typeInto(input, '   ')
    assert.equal(container.querySelector('[data-need-you-answer-error="alpha/01"]'), null,
      'typing clears the old inline error')
    submit = container.querySelector<HTMLButtonElement>('[data-need-you-answer-submit="alpha/01"]')
    await click(submit!)
    assert.ok(container.querySelector('[data-need-you-answer-error="alpha/01"]'),
      'a whitespace-only answer is rejected too')
    assert.equal(parsedRequests().some(request => request.action === 'answer-task'), false,
      'a whitespace-only answer sends no Host request')

    await typeInto(input, '用蓝色的组件')
    assert.equal(container.querySelector('[data-need-you-answer-error="alpha/01"]'), null)
    assert.equal(container.querySelector<HTMLInputElement>('[data-need-you-answer-input="alpha/01"]')?.value, '用蓝色的组件')
  })
})

test('a Host error is shown readably inside the row and the failed answer stays retryable', async () => {
  const tasks: NeedYouTask[] = [
    ticket('alpha', '01', {
      execution: 'needs-decision',
      waitsFor: 'answer',
      owner: 'human',
      workspace: WORKSPACE_ONE.root,
    }),
  ]
  const hostMessage = 'Task alpha/01 is pending, not needs-decision; only a needs-decision Task can record a human answer and return to pending.'
  await withPanel({
    role: 'controller',
    workspaces: [WORKSPACE_ONE],
    tasks,
    answerTask: () => commandFailure(hostMessage),
  }, async ({ container, parsedRequests }) => {
    await click(container.querySelector<HTMLButtonElement>('[data-need-you-answer-open="alpha/01"]')!)
    await typeInto(
      container.querySelector<HTMLInputElement>('[data-need-you-answer-input="alpha/01"]')!,
      'Use the blue widget',
    )
    await click(container.querySelector<HTMLButtonElement>('[data-need-you-answer-submit="alpha/01"]')!)

    assert.ok(rowByTicket(container, 'alpha/01'), 'the failed row stays in 待你处理')
    const error = container.querySelector<HTMLElement>('[data-need-you-answer-error="alpha/01"]')
    assert.ok(error)
    assert.equal(error!.getAttribute('role'), 'alert')
    assert.equal(error!.textContent?.trim(), hostMessage, 'the Host message is surfaced verbatim in the row')
    const submit = container.querySelector<HTMLButtonElement>('[data-need-you-answer-submit="alpha/01"]')
    assert.ok(submit)
    assert.equal(submit!.disabled, false, 'the failed answer can be retried')
    assert.equal(submit!.textContent?.trim(), 'Submit answer')
    assert.equal(parsedRequests().filter(request => request.action === 'answer-task').length, 1)
  })
})

test('while submitting, repeat clicks are disabled and one answer writes only once', async () => {
  const tasks: NeedYouTask[] = [
    ticket('alpha', '01', {
      execution: 'needs-decision',
      waitsFor: 'answer',
      owner: 'human',
      workspace: WORKSPACE_ONE.root,
    }),
  ]
  let release!: (result: RemoteResult<CommandExecution>) => void
  const gate = new Promise<RemoteResult<CommandExecution>>((resolve) => { release = resolve })
  let answerCalls = 0
  await withPanel({
    role: 'controller',
    workspaces: [WORKSPACE_ONE],
    tasks,
    answerTask: async () => {
      answerCalls += 1
      return await gate
    },
  }, async ({ container }) => {
    await click(container.querySelector<HTMLButtonElement>('[data-need-you-answer-open="alpha/01"]')!)
    await typeInto(
      container.querySelector<HTMLInputElement>('[data-need-you-answer-input="alpha/01"]')!,
      'Use the blue widget',
    )
    await click(container.querySelector<HTMLButtonElement>('[data-need-you-answer-submit="alpha/01"]')!)

    assert.equal(answerCalls, 1, 'the first click starts one answer-task request')
    let submit = container.querySelector<HTMLButtonElement>('[data-need-you-answer-submit="alpha/01"]')
    assert.ok(submit)
    assert.equal(submit!.disabled, true, 'the submit button is disabled while the answer is in flight')
    assert.equal(submit!.textContent?.trim(), 'Submitting…')
    assert.equal(
      container.querySelector<HTMLButtonElement>('[data-need-you-answer-cancel="alpha/01"]')?.disabled,
      true,
      'the cancel button is disabled while submitting',
    )
    assert.equal(
      container.querySelector<HTMLInputElement>('[data-need-you-answer-input="alpha/01"]')?.disabled,
      true,
    )

    await click(submit!)
    await click(submit!)
    assert.equal(answerCalls, 1, 'repeat clicks while submitting send no second answer-task request')

    const index = tasks.findIndex(task => task.id === 'alpha/01')
    if (index >= 0) tasks.splice(index, 1)
    await act(async () => {
      release(commandSuccess({
        workspace: WORKSPACE_ONE.root,
        feature: 'alpha',
        task: { id: 'alpha/01', execution: 'pending' },
        changed: true,
        execution: 2,
      }))
    })
    await settle()
    await settle()

    assert.equal(rowByTicket(container, 'alpha/01'), undefined, 'the successfully answered row is gone')
    assert.equal(answerCalls, 1, 'one answer wrote exactly once')
    submit = container.querySelector<HTMLButtonElement>('[data-need-you-answer-submit="alpha/01"]')
    assert.equal(submit, null, 'the form is gone with its row')
  })
})

/** One major repair-request need-you row as both Host shapes return it. */
function repairRow(overrides: Partial<NeedYouTask> = {}): NeedYouTask {
  return {
    id: 'repair-1',
    feature: 'alpha',
    title: 'The change moves an authorization boundary.',
    waitsFor: 'blocked',
    execution: 'needs-approval',
    rowKind: 'derived',
    owner: 'human',
    source: 'repair-request',
    repairKind: 'authorization',
    risk: 'major',
    approvalRequired: true,
    hint: 'A major repair request needs your approval; approve or reject it here.',
    ...overrides,
  }
}

test('only a major repair-request row renders approve / reject, with zh and en accessible names', async () => {
  const tasks: NeedYouTask[] = [
    repairRow(),
    // A routine repair request must never offer the approval control.
    repairRow({ id: 'repair-routine', risk: 'routine', approvalRequired: false, repairKind: 'ticket' }),
    // Any other kind of human row (or a domain-lead ticket) carries no control.
    ticket('alpha', '02', { waitsFor: 'answer', execution: 'needs-decision', owner: 'human' }),
    ticket('alpha', '03', { owner: 'domain-lead' }),
  ]
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    tasks,
  }, async ({ container, rerender }) => {
    const major = rowByTicket(container, 'repair-1')!
    assert.equal(major.getAttribute('data-need-you-kind'), 'repair-request')
    assert.ok(major.querySelector('[data-need-you-actions] [data-need-you-repair-actions="repair-1"]'))
    const approve = major.querySelector<HTMLButtonElement>('[data-need-you-repair-approve="repair-1"]')
    const reject = major.querySelector<HTMLButtonElement>('[data-need-you-repair-reject="repair-1"]')
    assert.ok(approve, 'a major repair-request row has an approve button')
    assert.ok(reject, 'a major repair-request row has a reject button')
    assert.equal(approve.textContent?.trim(), 'Approve')
    assert.equal(reject.textContent?.trim(), 'Reject')
    assert.equal(
      approve.getAttribute('aria-label'),
      'Approve repair request: The change moves an authorization boundary.',
      'the approve button has an accessible name',
    )
    assert.equal(
      reject.getAttribute('aria-label'),
      'Reject repair request: The change moves an authorization boundary.',
      'the reject button has an accessible name',
    )

    const routine = rowByTicket(container, 'repair-routine')!
    assert.equal(routine.querySelector('[data-need-you-repair-approve]'), null, 'a routine request renders no approve button')
    assert.equal(routine.querySelector('[data-need-you-repair-reject]'), null, 'a routine request renders no reject button')
    assert.equal(routine.querySelector('[data-need-you-repair-actions]'), null)
    assert.equal(routine.querySelectorAll('button').length, 0)

    const answerRow = rowByTicket(container, 'alpha/02')!
    assert.equal(answerRow.querySelector('[data-need-you-repair-approve]'), null, 'another kind renders no approve button')
    // After 02 merged, a human needs-decision row also carries the 回答 control:
    // exactly one button (the answer opener), still no approve / reject.
    assert.equal(answerRow.querySelectorAll('button').length, 1)
    assert.ok(answerRow.querySelector('[data-need-you-answer-open="alpha/02"]'))
    const leadRow = rowByTicket(container, 'alpha/03')!
    assert.equal(leadRow.querySelectorAll('button').length, 0)

    const mod = loadClient()
    await rerender(translator(mod.messages.zh))
    const zhMajor = rowByTicket(container, 'repair-1')!
    const zhApprove = zhMajor.querySelector<HTMLButtonElement>('[data-need-you-repair-approve="repair-1"]')!
    const zhReject = zhMajor.querySelector<HTMLButtonElement>('[data-need-you-repair-reject="repair-1"]')!
    assert.equal(zhApprove.textContent?.trim(), '批准')
    assert.equal(zhReject.textContent?.trim(), '驳回')
    assert.match(zhApprove.getAttribute('aria-label') ?? '', /^批准修复请求：/u)
    assert.match(zhReject.getAttribute('aria-label') ?? '', /^驳回修复请求：/u)
    assert.match(zhMajor.textContent ?? '', /修复请求/u)
  })
})

test('approving a major repair request prompts for a resolution and sends the shared settle command', async () => {
  const tasks: NeedYouTask[] = [repairRow()]
  const sent: SettleRepairRequest[] = []
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    tasks,
    settle: async (request) => {
      sent.push({ ...request })
      const index = tasks.findIndex(task => task.id === request.requestId)
      if (index >= 0) tasks.splice(index, 1)
      return commandSuccess({
        id: request.requestId,
        status: request.status,
        resolution: request.resolution,
      })
    },
  }, async ({ container }) => {
    let row = rowByTicket(container, 'repair-1')!
    await click(row.querySelector<HTMLButtonElement>('[data-need-you-repair-approve="repair-1"]')!)

    row = rowByTicket(container, 'repair-1')!
    const form = row.querySelector<HTMLElement>('[data-need-you-repair-form="repair-1"]')
    assert.ok(form, 'choosing approve opens the resolution form')
    const textarea = form.querySelector<HTMLTextAreaElement>('[data-need-you-repair-resolution="repair-1"]')
    assert.ok(textarea)
    assert.match(textarea.getAttribute('aria-label') ?? '', /Resolution note/u)
    assert.equal(
      form.querySelector<HTMLButtonElement>('[data-need-you-repair-submit="repair-1"]')?.textContent?.trim(),
      'Submit approval',
    )

    await typeIntoTextarea(textarea, 'The spec allows this boundary change.')
    await click(form.querySelector<HTMLButtonElement>('[data-need-you-repair-submit="repair-1"]')!)
    await settle()

    assert.deepEqual(sent, [{
      action: 'settle-repair-request',
      requestId: 'repair-1',
      status: 'accepted',
      resolution: 'The spec allows this boundary change.',
    }], 'the accepted decision and the resolution go to the Host settle command')
    assert.equal(rowByTicket(container, 'repair-1'), undefined, 'the settled row disappears')
    assert.equal(container.querySelectorAll('[data-need-you-row]').length, 0)
  })
})

test('rejecting a major repair request sends rejected with the resolution and drops the row', async () => {
  const tasks: NeedYouTask[] = [repairRow()]
  const sent: SettleRepairRequest[] = []
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    tasks,
    settle: async (request) => {
      sent.push({ ...request })
      const index = tasks.findIndex(task => task.id === request.requestId)
      if (index >= 0) tasks.splice(index, 1)
      return commandSuccess({ id: request.requestId, status: request.status, resolution: request.resolution })
    },
  }, async ({ container }) => {
    const row = rowByTicket(container, 'repair-1')!
    await click(row.querySelector<HTMLButtonElement>('[data-need-you-repair-reject="repair-1"]')!)
    const form = rowByTicket(container, 'repair-1')!.querySelector<HTMLElement>('[data-need-you-repair-form="repair-1"]')!
    const submit = form.querySelector<HTMLButtonElement>('[data-need-you-repair-submit="repair-1"]')!
    assert.equal(submit.textContent?.trim(), 'Submit rejection')
    await typeIntoTextarea(
      form.querySelector<HTMLTextAreaElement>('[data-need-you-repair-resolution="repair-1"]')!,
      'The spec explicitly forbids this change.',
    )
    await click(submit)
    await settle()
    assert.deepEqual(sent, [{
      action: 'settle-repair-request',
      requestId: 'repair-1',
      status: 'rejected',
      resolution: 'The spec explicitly forbids this change.',
    }])
    assert.equal(rowByTicket(container, 'repair-1'), undefined)
  })
})

test('an empty resolution is refused inline and never reaches the Host', async () => {
  const tasks: NeedYouTask[] = [repairRow()]
  const sent: SettleRepairRequest[] = []
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    tasks,
    settle: async (request) => {
      sent.push({ ...request })
      return commandSuccess({})
    },
  }, async ({ container }) => {
    const row = rowByTicket(container, 'repair-1')!
    await click(row.querySelector<HTMLButtonElement>('[data-need-you-repair-approve="repair-1"]')!)
    const submit = rowByTicket(container, 'repair-1')!
      .querySelector<HTMLButtonElement>('[data-need-you-repair-submit="repair-1"]')!
    await click(submit)

    const error = rowByTicket(container, 'repair-1')!
      .querySelector<HTMLElement>('[data-need-you-repair-error="repair-1"]')
    assert.ok(error, 'an empty resolution shows an inline error')
    assert.equal(error.getAttribute('role'), 'alert')
    assert.equal(error.textContent?.trim(), 'Write a resolution note before submitting.')
    assert.equal(sent.length, 0, 'no settle command is sent for an empty resolution')
    assert.ok(rowByTicket(container, 'repair-1'), 'the row stays open')

    // Whitespace-only is empty too: refused without a Host call.
    const textarea = rowByTicket(container, 'repair-1')!
      .querySelector<HTMLTextAreaElement>('[data-need-you-repair-resolution="repair-1"]')!
    await typeIntoTextarea(textarea, '    ')
    await click(submit)
    assert.equal(sent.length, 0)
    assert.ok(
      rowByTicket(container, 'repair-1')!.querySelector('[data-need-you-repair-error="repair-1"]'),
    )

    // Cancel closes the form without writing anything either.
    const cancel = rowByTicket(container, 'repair-1')!
      .querySelector<HTMLButtonElement>('[data-need-you-repair-cancel="repair-1"]')!
    await click(cancel)
    assert.equal(rowByTicket(container, 'repair-1')!.querySelector('[data-need-you-repair-form]'), null)
    assert.ok(rowByTicket(container, 'repair-1')!.querySelector('[data-need-you-repair-approve="repair-1"]'))
    assert.equal(sent.length, 0)
  })
})

test('a Host settle error is readable inline, the row stays, and the control can be submitted again', async () => {
  const tasks: NeedYouTask[] = [repairRow()]
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    tasks,
    settle: async () => commandFailure('Repair request repair-1 is already accepted; only open -> accepted / rejected is legal.'),
  }, async ({ container }) => {
    const row = rowByTicket(container, 'repair-1')!
    await click(row.querySelector<HTMLButtonElement>('[data-need-you-repair-approve="repair-1"]')!)
    const form = rowByTicket(container, 'repair-1')!
      .querySelector<HTMLElement>('[data-need-you-repair-form="repair-1"]')!
    await typeIntoTextarea(
      form.querySelector<HTMLTextAreaElement>('[data-need-you-repair-resolution="repair-1"]')!,
      'Try to settle.',
    )
    await click(form.querySelector<HTMLButtonElement>('[data-need-you-repair-submit="repair-1"]')!)
    await settle()

    const error = rowByTicket(container, 'repair-1')!
      .querySelector<HTMLElement>('[data-need-you-repair-error="repair-1"]')
    assert.ok(error, 'the Host failure is shown inline')
    assert.match(error.textContent ?? '', /already accepted; only open -> accepted \/ rejected is legal/u)
    assert.ok(rowByTicket(container, 'repair-1'), 'the row stays after a refused settle')
    const submit = rowByTicket(container, 'repair-1')!
      .querySelector<HTMLButtonElement>('[data-need-you-repair-submit="repair-1"]')!
    assert.equal(submit.disabled, false, 'the control is enabled again after the failure')
  })
})

test('while a settle is in flight every control is disabled and a second click sends no second decision', async () => {
  const tasks: NeedYouTask[] = [repairRow()]
  const sent: SettleRepairRequest[] = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    tasks,
    settle: async (request) => {
      sent.push({ ...request })
      await gate
      const index = tasks.findIndex(task => task.id === request.requestId)
      if (index >= 0) tasks.splice(index, 1)
      return commandSuccess({ id: request.requestId, status: request.status, resolution: request.resolution })
    },
  }, async ({ container }) => {
    const row = rowByTicket(container, 'repair-1')!
    await click(row.querySelector<HTMLButtonElement>('[data-need-you-repair-approve="repair-1"]')!)
    const textarea = rowByTicket(container, 'repair-1')!
      .querySelector<HTMLTextAreaElement>('[data-need-you-repair-resolution="repair-1"]')!
    await typeIntoTextarea(textarea, 'Approve it.')
    const submit = rowByTicket(container, 'repair-1')!
      .querySelector<HTMLButtonElement>('[data-need-you-repair-submit="repair-1"]')!
    // Two synthetic clicks inside one tick: only the first may enter submit.
    await act(async () => {
      submit.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true }))
      submit.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true }))
    })
    await settle()

    assert.equal(sent.length, 1, 'the first click submits once')
    const pendingSubmit = rowByTicket(container, 'repair-1')!
      .querySelector<HTMLButtonElement>('[data-need-you-repair-submit="repair-1"]')!
    assert.equal(pendingSubmit.disabled, true, 'the submit button is disabled while the settle is in flight')
    assert.equal(
      rowByTicket(container, 'repair-1')!
        .querySelector<HTMLTextAreaElement>('[data-need-you-repair-resolution="repair-1"]')!.disabled,
      true,
      'the resolution field is disabled while the settle is in flight',
    )
    assert.equal(
      rowByTicket(container, 'repair-1')!
        .querySelector<HTMLButtonElement>('[data-need-you-repair-cancel="repair-1"]')!.disabled,
      true,
      'cancel is disabled while the settle is in flight',
    )

    // Even a second dispatched click cannot settle the same request twice.
    await click(pendingSubmit)
    await click(pendingSubmit)
    assert.equal(sent.length, 1, 'a repeated click sends no second decision')

    release()
    await settle()
    await settle()
    assert.equal(sent.length, 1)
    assert.equal(rowByTicket(container, 'repair-1'), undefined, 'the row disappears once the settle completes')
  })
})

/** One derived authorization-class human row, as the Host returns it. */
function authorizationRow(feature = 'alpha'): NeedYouTask {
  return {
    id: `authorization:${feature}`,
    feature,
    title: `Feature ${feature} needs a run, but no authorization covers it. Ready Task(s): ${feature}/01 — Ready ticket (what to build: Do the thing.). Grant or revoke the run authority for this feature. Authorizing adds this feature to the Portfolio Controller’s run-authority scope, so the controller will auto-start a run and dispatch these tickets. You can revoke it at any time; revoking only blocks new starts and does not stop runs already in progress. The row disappears after authorizing.`,
    waitsFor: 'blocked',
    execution: 'blocked',
    owner: 'human',
    rowKind: 'derived',
    hint: 'Authorizing adds this feature to the Portfolio Controller’s run-authority scope, so the controller will auto-start a run and dispatch these tickets. You can revoke it at any time; revoking only blocks new starts and does not stop runs already in progress. The row disappears after authorizing.',
  }
}

function authorityRecord(status: 'active' | 'revoked' = 'active') {
  return {
    id: 'authority-1',
    scope: { kind: 'selected' as const, items: [{ workspace: WORKSPACE_ONE.root, feature: 'alpha' }] },
    grantedBy: 'human',
    grantedAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    status,
  }
}

test('an authorization human row offers grant and revoke through the existing authority command; granting removes the row', async () => {
  const tasks: NeedYouTask[] = [authorizationRow()]
  const authorityRequests: Array<Record<string, unknown>> = []
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    tasks,
    authority: (request) => {
      authorityRequests.push(request)
      // The real Host derives need_you from the freshly written authority
      // record: after the grant it no longer covers the feature with a row.
      tasks.splice(0, tasks.length)
      return commandSuccess({ status: 'granted', authority: authorityRecord(), message: 'Granted.' })
    },
  }, async ({ container }) => {
    const row = rowByTicket(container, 'authorization:alpha')
    assert.ok(row, 'the authorization row renders in Needs you')
    assert.equal(row!.getAttribute('data-need-you-kind'), 'authorization')
    assert.equal(row!.getAttribute('data-need-you-owner'), 'human')
    assert.match(row!.textContent ?? '', /Waiting for an authorization decision/u)
    assert.match(row!.textContent ?? '', /alpha\/01 — Ready ticket/u)
    assert.match(row!.textContent ?? '', /what to build: Do the thing\./u)
    assert.match(row!.textContent ?? '', /auto-start a run/u)
    assert.match(row!.textContent ?? '', /dispatch these tickets/u)
    assert.match(row!.textContent ?? '', /only blocks new starts/u)
    assert.match(row!.textContent ?? '', /does not stop runs already in progress/u)
    const grant = row!.querySelector<HTMLButtonElement>('[data-need-you-authorization-grant]')
    const revoke = row!.querySelector<HTMLButtonElement>('[data-need-you-authorization-revoke]')
    assert.ok(grant, 'the grant control renders')
    assert.ok(revoke, 'the revoke control renders')
    assert.equal(grant!.textContent?.trim(), 'Authorize')
    assert.equal(revoke!.textContent?.trim(), 'Revoke')
    assert.equal(grant!.getAttribute('aria-label'), 'Add alpha to the run-authority scope')
    assert.equal(revoke!.getAttribute('aria-label'), 'Remove alpha from the run-authority scope')
    assert.equal(grant!.disabled, false)

    await click(grant!)
    assert.equal(authorityRequests.length, 1)
    assert.deepEqual(authorityRequests[0], {
      action: 'grant',
      scope: { kind: 'selected', items: [{ workspace: WORKSPACE_ONE.root, feature: 'alpha' }] },
      mode: 'union',
    })
    assert.equal(rowByTicket(container, 'authorization:alpha'), undefined, 'the row disappears after authorizing')
  })
})

test('the authorization row revoke control calls the existing authority revoke and the row disappears', async () => {
  const tasks: NeedYouTask[] = [authorizationRow()]
  const authorityRequests: Array<Record<string, unknown>> = []
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    tasks,
    authority: (request) => {
      authorityRequests.push(request)
      tasks.splice(0, tasks.length)
      return commandSuccess({
        status: 'revoked',
        authority: authorityRecord('revoked'),
        message: 'Revoked.',
      })
    },
  }, async ({ container }) => {
    const revoke = rowByTicket(container, 'authorization:alpha')
      ?.querySelector<HTMLButtonElement>('[data-need-you-authorization-revoke]')
    assert.ok(revoke)
    await click(revoke!)
    assert.deepEqual(authorityRequests[0], {
      action: 'revoke',
      scope: { kind: 'selected', items: [{ workspace: WORKSPACE_ONE.root, feature: 'alpha' }] },
    })
    assert.equal(rowByTicket(container, 'authorization:alpha'), undefined)
  })
})

test('an authorization control failure is shown inline on the row and the buttons become usable again', async () => {
  const tasks: NeedYouTask[] = [authorizationRow()]
  let calls = 0
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    tasks,
    authority: () => {
      calls += 1
      return commandFailure('Grant refused: the human command record was not found.')
    },
  }, async ({ container }) => {
    const grant = rowByTicket(container, 'authorization:alpha')
      ?.querySelector<HTMLButtonElement>('[data-need-you-authorization-grant]')
    assert.ok(grant)
    await click(grant!)
    const row = rowByTicket(container, 'authorization:alpha')
    assert.ok(row, 'the failed row stays visible')
    const error = row!.querySelector<HTMLElement>('[data-need-you-action-error]')
    assert.ok(error, 'the failure is shown inline on the row')
    assert.equal(error!.getAttribute('role'), 'alert')
    assert.match(error!.textContent ?? '', /Grant refused: the human command record was not found\./u)
    assert.equal(calls, 1)
    const again = row!.querySelector<HTMLButtonElement>('[data-need-you-authorization-grant]')
    assert.equal(again!.disabled, false, 'the button is usable again after the failure')
    await click(again!)
    assert.equal(calls, 2, 'a retry after the failure sends the request again')
  })
})

test('submitting an authorization disables both controls and a repeat click sends no second grant', async () => {
  const tasks: NeedYouTask[] = [authorizationRow()]
  let release: (value: RemoteResult<CommandExecution>) => void = () => {}
  const pending = new Promise<RemoteResult<CommandExecution>>((resolve) => { release = resolve })
  let calls = 0
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    tasks,
    authority: () => {
      calls += 1
      return pending
    },
  }, async ({ container }) => {
    const row = rowByTicket(container, 'authorization:alpha')!
    const grant = row.querySelector<HTMLButtonElement>('[data-need-you-authorization-grant]')!
    const revoke = row.querySelector<HTMLButtonElement>('[data-need-you-authorization-revoke]')!
    await click(grant)
    const busyRow = rowByTicket(container, 'authorization:alpha')!
    const busyGrant = busyRow.querySelector<HTMLButtonElement>('[data-need-you-authorization-grant]')!
    const busyRevoke = busyRow.querySelector<HTMLButtonElement>('[data-need-you-authorization-revoke]')!
    assert.equal(busyGrant.disabled, true, 'grant is disabled while submitting')
    assert.equal(busyRevoke.disabled, true, 'revoke is disabled while submitting')
    assert.equal(busyGrant.textContent?.trim(), 'Authorizing…')
    await act(async () => {
      busyGrant.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true }))
    })
    await settle()
    assert.equal(calls, 1, 'a repeat click while submitting sends no second grant')
    await act(async () => {
      release(commandSuccess({ status: 'granted', authority: authorityRecord(), message: 'Granted.' }))
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    await settle()
    const settledRow = rowByTicket(container, 'authorization:alpha')!
    assert.equal(
      settledRow.querySelector<HTMLButtonElement>('[data-need-you-authorization-grant]')!.disabled,
      false,
      'the controls are usable again after the response',
    )
    assert.equal(revoke.disabled, false)
  })
})

test('the authorization controls have zh and en copy and accessible names', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  const tasks: NeedYouTask[] = [authorizationRow()]
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    t: zh,
    tasks,
  }, async ({ container, rerender }) => {
    let row = rowByTicket(container, 'authorization:alpha')!
    assert.equal(row.getAttribute('data-need-you-kind'), 'authorization')
    assert.match(row.textContent ?? '', /授权/u)
    assert.match(row.textContent ?? '', /等待授权决定/u)
    let grant = row.querySelector<HTMLButtonElement>('[data-need-you-authorization-grant]')!
    let revoke = row.querySelector<HTMLButtonElement>('[data-need-you-authorization-revoke]')!
    assert.equal(grant.textContent?.trim(), '授权')
    assert.equal(revoke.textContent?.trim(), '撤销')
    assert.equal(grant.getAttribute('aria-label'), '把 alpha 加入 run 权限范围')
    assert.equal(revoke.getAttribute('aria-label'), '把 alpha 从 run 权限范围移除')

    await rerender(translator(mod.messages.en))
    row = rowByTicket(container, 'authorization:alpha')!
    grant = row.querySelector<HTMLButtonElement>('[data-need-you-authorization-grant]')!
    revoke = row.querySelector<HTMLButtonElement>('[data-need-you-authorization-revoke]')!
    assert.equal(grant.textContent?.trim(), 'Authorize')
    assert.equal(revoke.textContent?.trim(), 'Revoke')
    assert.equal(grant.getAttribute('aria-label'), 'Add alpha to the run-authority scope')
    assert.equal(revoke.getAttribute('aria-label'), 'Remove alpha from the run-authority scope')
  })
})

test('an older Host authorization row without a hint falls back to the zh/en copy that explains authorizing and revoking', async () => {
  const mod = loadClient()
  const tasks: NeedYouTask[] = [{ ...authorizationRow(), hint: undefined }]
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    t: translator(mod.messages.zh),
    tasks,
  }, async ({ container, rerender }) => {
    let row = rowByTicket(container, 'authorization:alpha')!
    assert.ok(
      (row.textContent ?? '').includes(mod.messages.zh['needYou.hint.authorization']),
      'the Chinese fallback hint is rendered',
    )
    assert.match(row.textContent ?? '', /授权会把这个 feature 加进总控 run 权限的所选范围/u)
    assert.match(row.textContent ?? '', /自动开 run 并派发这些票/u)
    assert.match(row.textContent ?? '', /撤销只挡新开工/u)
    assert.match(row.textContent ?? '', /授权后这行会消失/u)

    await rerender(translator(mod.messages.en))
    row = rowByTicket(container, 'authorization:alpha')!
    assert.ok(
      (row.textContent ?? '').includes(mod.messages.en['needYou.hint.authorization']),
      'the English fallback hint is rendered',
    )
    assert.match(row.textContent ?? '', /auto-start a run/u)
    assert.match(row.textContent ?? '', /dispatch these tickets/u)
    assert.match(row.textContent ?? '', /only blocks new starts/u)
    assert.match(row.textContent ?? '', /row disappears after authorizing/u)
    assert.notEqual(mod.messages.zh['needYou.hint.authorization'], mod.messages.en['needYou.hint.authorization'])
  })
})


test('authorizing a need-you row sends a union grant so other selected pairs stay in the scope', async () => {
  const tasks: NeedYouTask[] = [authorizationRow('gamma')]
  let scope: PortfolioRunAuthorityScope = {
    kind: 'selected',
    items: [
      { workspace: WORKSPACE_ONE.root, feature: 'alpha' },
      { workspace: WORKSPACE_ONE.root, feature: 'beta' },
    ],
  }
  const authorityRequests: Array<Record<string, unknown>> = []
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    tasks,
    authority: (request) => {
      authorityRequests.push(request)
      // The real Host unions inside the authority record write lock; mirror
      // that here and return the updated record, like the real command does.
      scope = unionPortfolioRunAuthorityScope(scope, request.scope as PortfolioRunAuthorityScope)
      tasks.splice(0, tasks.length)
      return commandSuccess({
        status: 'granted',
        authority: { ...authorityRecord(), scope },
        message: 'Granted.',
      })
    },
  }, async ({ container }) => {
    const grant = rowByTicket(container, 'authorization:gamma')
      ?.querySelector<HTMLButtonElement>('[data-need-you-authorization-grant]')
    assert.ok(grant)
    await click(grant!)
    assert.equal(authorityRequests.length, 1)
    assert.deepEqual(authorityRequests[0], {
      action: 'grant',
      scope: { kind: 'selected', items: [{ workspace: WORKSPACE_ONE.root, feature: 'gamma' }] },
      mode: 'union',
    })
    assert.deepEqual(scope, {
      kind: 'selected',
      items: [
        { workspace: WORKSPACE_ONE.root, feature: 'alpha' },
        { workspace: WORKSPACE_ONE.root, feature: 'beta' },
        { workspace: WORKSPACE_ONE.root, feature: 'gamma' },
      ],
    }, 'the existing alpha and beta pairs stay and the clicked feature is appended once')
    assert.equal(rowByTicket(container, 'authorization:gamma'), undefined)
  })
})

test('authorizing a need-you row leaves an all-features authority scope as all', async () => {
  const tasks: NeedYouTask[] = [authorizationRow('gamma')]
  let scope: PortfolioRunAuthorityScope = { kind: 'all' }
  const authorityRequests: Array<Record<string, unknown>> = []
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    tasks,
    authority: (request) => {
      authorityRequests.push(request)
      scope = unionPortfolioRunAuthorityScope(scope, request.scope as PortfolioRunAuthorityScope)
      tasks.splice(0, tasks.length)
      return commandSuccess({
        status: 'granted',
        authority: { ...authorityRecord(), scope },
        message: 'Granted.',
      })
    },
  }, async ({ container }) => {
    const grant = rowByTicket(container, 'authorization:gamma')
      ?.querySelector<HTMLButtonElement>('[data-need-you-authorization-grant]')
    assert.ok(grant)
    await click(grant!)
    assert.equal(authorityRequests[0]?.mode, 'union')
    assert.deepEqual(scope, { kind: 'all' }, 'the all-features scope is never shrunk to the one clicked pair')
  })
})

test('revoking a need-you row removes only that feature from a selected scope and keeps the others', async () => {
  const tasks: NeedYouTask[] = [authorizationRow('gamma')]
  let scope: PortfolioRunAuthorityScope = {
    kind: 'selected',
    items: [
      { workspace: WORKSPACE_ONE.root, feature: 'alpha' },
      { workspace: WORKSPACE_ONE.root, feature: 'gamma' },
    ],
  }
  const authorityRequests: Array<Record<string, unknown>> = []
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    tasks,
    authority: (request) => {
      authorityRequests.push(request)
      const removeScope = request.scope as PortfolioRunAuthorityScope
      assert.equal(removeScope.kind, 'selected')
      if (removeScope.kind === 'selected') {
        scope = {
          kind: 'selected',
          items: (scope as { kind: 'selected'; items: Array<{ workspace: string; feature: string }> }).items
            .filter(item => !removeScope.items.some(
              removed => removed.workspace === item.workspace && removed.feature === item.feature,
            )),
        }
      }
      return commandSuccess({
        status: 'removed',
        authority: { ...authorityRecord(), scope },
        message: 'Removed.',
      })
    },
  }, async ({ container }) => {
    const revoke = rowByTicket(container, 'authorization:gamma')
      ?.querySelector<HTMLButtonElement>('[data-need-you-authorization-revoke]')
    assert.ok(revoke)
    await click(revoke!)
    assert.deepEqual(authorityRequests[0], {
      action: 'revoke',
      scope: { kind: 'selected', items: [{ workspace: WORKSPACE_ONE.root, feature: 'gamma' }] },
    })
    assert.deepEqual(scope, {
      kind: 'selected',
      items: [{ workspace: WORKSPACE_ONE.root, feature: 'alpha' }],
    }, 'only gamma is removed; alpha stays in the selected scope')
    const notice = container.querySelector<HTMLElement>('[data-need-you-action-notice]')
    assert.match(notice?.textContent ?? '', /Removed gamma from the run-authority scope/u)
    assert.equal(container.querySelector('[data-need-you-action-error]'), null)
  })
})

test('revoking a feature that is not in the recorded scope is a no-op without an error', async () => {
  const tasks: NeedYouTask[] = [authorizationRow('gamma')]
  const scope: PortfolioRunAuthorityScope = {
    kind: 'selected',
    items: [{ workspace: WORKSPACE_ONE.root, feature: 'alpha' }],
  }
  const authorityRequests: Array<Record<string, unknown>> = []
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    tasks,
    authority: (request) => {
      authorityRequests.push(request)
      return commandSuccess({
        status: 'none',
        authority: { ...authorityRecord(), scope },
        message: 'Nothing changed.',
      })
    },
  }, async ({ container }) => {
    const revoke = rowByTicket(container, 'authorization:gamma')
      ?.querySelector<HTMLButtonElement>('[data-need-you-authorization-revoke]')
    assert.ok(revoke)
    await click(revoke!)
    assert.deepEqual(authorityRequests[0], {
      action: 'revoke',
      scope: { kind: 'selected', items: [{ workspace: WORKSPACE_ONE.root, feature: 'gamma' }] },
    })
    assert.deepEqual(scope, {
      kind: 'selected',
      items: [{ workspace: WORKSPACE_ONE.root, feature: 'alpha' }],
    }, 'the recorded scope is unchanged')
    assert.equal(container.querySelector('[data-need-you-action-error]'), null, 'a missing pair is not an error')
    const notice = container.querySelector<HTMLElement>('[data-need-you-action-notice]')
    assert.match(notice?.textContent ?? '', /No change: gamma is not in the run-authority scope/u)
  })
})

test('revoking the last selected feature revokes the whole authority and says so', async () => {
  const tasks: NeedYouTask[] = [authorizationRow('gamma')]
  let scope: PortfolioRunAuthorityScope = {
    kind: 'selected',
    items: [{ workspace: WORKSPACE_ONE.root, feature: 'gamma' }],
  }
  await withPanel({
    role: 'domain-lead',
    workspaces: [{ ...WORKSPACE_ONE, planningSessionId: 'session-1' }],
    needYouWorkspace: WORKSPACE_ONE.root,
    tasks,
    authority: (request) => {
      assert.equal(request.action, 'revoke')
      scope = { kind: 'selected', items: [] }
      return commandSuccess({
        status: 'revoked',
        authority: { ...authorityRecord('revoked'), scope },
        message: 'Revoked.',
      })
    },
  }, async ({ container }) => {
    const revoke = rowByTicket(container, 'authorization:gamma')
      ?.querySelector<HTMLButtonElement>('[data-need-you-authorization-revoke]')
    assert.ok(revoke)
    await click(revoke!)
    const notice = container.querySelector<HTMLElement>('[data-need-you-action-notice]')
    assert.match(notice?.textContent ?? '', /run-authority scope is now empty, so the run authority is revoked/u)
    assert.equal(container.querySelector('[data-need-you-action-error]'), null)
  })
})
