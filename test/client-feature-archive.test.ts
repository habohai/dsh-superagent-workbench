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

interface PanelRequest {
  agentId: string
  command: string
  payload: Record<string, unknown>
  line: string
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

interface FakeResponse {
  ok: boolean
  status: number
  text(): Promise<string>
}

type FakeFetch = (input: string, init?: RequestInit) => Promise<FakeResponse>

interface ReadCall {
  action: string
  sessionId: string
}

function jsonResponse(value: unknown, status = 200): FakeResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(value),
  }
}

function loadClient(options: { fetch?: FakeFetch } = {}): ClientModule {
  let factory: ((require: NodeRequire) => ClientModule) | undefined
  let id: string | undefined
  const window = {
    __ModuleLoader__: {
      load(entry: { id: string; factory: (require: NodeRequire) => ClientModule }) {
        id = entry.id
        factory = entry.factory
      },
    },
    ...(options.fetch === undefined ? {} : { location: { origin: 'http://localhost' } }),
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

function commandSuccess(value: unknown): RemoteResult<CommandExecution> {
  return {
    ok: true,
    value: { commandId: 'cmd-test', result: { kind: 'success', text: JSON.stringify(value) } },
  }
}

function commandFailure(code: string, message: string): RemoteResult<CommandExecution> {
  return {
    ok: true,
    value: {
      commandId: 'cmd-test',
      result: { kind: 'error', text: JSON.stringify({ error: { code, message } }) },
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
  root: '/w/feature-archive',
  title: 'Feature Archive Workbench',
  initEligible: false,
  origin: 'imported',
  planningSessionId: 'session-1',
  projectId: 'project-1',
  registered: true,
}

interface FeatureRow {
  feature: string
  hasSpec?: boolean
  stage: string
  flags?: string[]
  counts?: { total: number; done: number; blocked: number; ready: number }
  schedulability?: {
    feature: string
    schedulable: boolean
    reason: string
    nextStep: string
  }
}

interface Scenario {
  workspace?: typeof WORKSPACE
  /** The role the Host's overview reports; defaults to domain-lead for session-1. */
  role?: 'domain-lead' | 'controller' | 'other'
  /** The active feature rows the authority read's role-scoped Workspace option carries. */
  features?: FeatureRow[]
  /** The read-only archive list the same option carries. */
  archived?: FeatureRow[]
  /** Simulate an older Host whose authority Workspace option has no `archived` field. */
  omitArchived?: boolean
  archiveError?: { code: string; message: string }
  unarchiveError?: { code: string; message: string }
}

function defaultCounts(row: FeatureRow) {
  return row.counts ?? {
    total: 1,
    done: row.stage === 'done' ? 1 : 0,
    blocked: 0,
    ready: row.stage === 'ready' ? 1 : 0,
  }
}

function schedulabilityOf(row: FeatureRow) {
  return row.schedulability === undefined ? {} : { schedulability: row.schedulability }
}

function featureStateOf(row: FeatureRow) {
  return {
    feature: row.feature,
    hasSpec: row.hasSpec ?? true,
    stage: row.stage,
    flags: row.flags ?? [],
    counts: defaultCounts(row),
    ...schedulabilityOf(row),
  }
}

function createHarness(scenario: Scenario) {
  const workspace = scenario.workspace ?? WORKSPACE
  const role = scenario.role
    ?? (workspace.planningSessionId === 'session-1' ? 'domain-lead' : 'other')
  // The fake Host owns the current lists: an archive / unarchive command
  // moves one row between them, and the next authority read reflects it.
  const active: FeatureRow[] = (scenario.features ?? []).map(row => ({ ...row }))
  const archived: FeatureRow[] = (scenario.archived ?? []).map(row => ({ ...row }))
  const requests: PanelRequest[] = []

  const workspaceOption = () => ({
    root: workspace.root,
    title: workspace.title,
    features: active.map(row => row.feature),
    featureStates: active.map(row => ({
      name: row.feature,
      hasSpec: row.hasSpec ?? true,
      stage: row.stage,
      flags: row.flags ?? [],
      counts: defaultCounts(row),
      ...schedulabilityOf(row),
    })),
    ...(scenario.omitArchived === true
      ? {}
      : { archived: archived.map(featureStateOf) }),
  })

  const execute = async (
    agentId: string,
    line: string,
    attachments: readonly unknown[],
  ): Promise<RemoteResult<CommandExecution | undefined>> => {
    assert.equal(attachments.length, 0)
    const workspacePrefix = '/superagent-workspace '
    assert.ok(line.startsWith(workspacePrefix), `unexpected command line ${line}`)
    const payload = JSON.parse(line.slice(workspacePrefix.length)) as Record<string, unknown>
    requests.push({ agentId, command: 'superagent-workspace', payload, line })
    if (payload.action === 'overview') {
      return commandSuccess({
        workspaces: [workspace],
        init: { found: false },
        role,
      })
    }
    if (payload.action === 'need-you') {
      return commandSuccess({ workspace: workspace.root, tasks: [] })
    }
    if (payload.action === 'archive-feature') {
      if (scenario.archiveError !== undefined) {
        return commandFailure(scenario.archiveError.code, scenario.archiveError.message)
      }
      const feature = String(payload.feature)
      const index = active.findIndex(row => row.feature === feature)
      if (index < 0) {
        return commandFailure('invalid-request', `Feature ${feature} is not an active feature.`)
      }
      const [row] = active.splice(index, 1)
      archived.push({
        ...row!,
        flags: [...new Set([...(row!.flags ?? []), 'archived'])],
      })
      return commandSuccess({
        workspace,
        feature,
        archived: true,
        archivedAt: '2026-12-20T00:00:00.000Z',
        archivedBy: agentId,
        message: `Archived feature ${feature}`,
      })
    }
    if (payload.action === 'unarchive-feature') {
      if (scenario.unarchiveError !== undefined) {
        return commandFailure(scenario.unarchiveError.code, scenario.unarchiveError.message)
      }
      const feature = String(payload.feature)
      const index = archived.findIndex(row => row.feature === feature)
      if (index < 0) {
        return commandFailure('invalid-request', `Feature ${feature} is not archived.`)
      }
      const [row] = archived.splice(index, 1)
      active.push({
        ...row!,
        flags: (row!.flags ?? []).filter(flag => flag !== 'archived'),
      })
      return commandSuccess({
        workspace,
        feature,
        archived: false,
        message: `Unarchived feature ${feature}`,
      })
    }
    return commandFailure('invalid-request', `Unsupported Workspace action ${String(payload.action)}`)
  }
  return { execute, requests, workspaceOption }
}

interface RenderOptions extends Scenario {
  t?: Translator
}

async function withPanel(
  options: RenderOptions,
  run: (context: {
    container: HTMLElement
    rerender: (t: Translator) => Promise<void>
    parsedRequests: () => PanelRequest[]
    reads: ReadCall[]
  }) => Promise<void>,
) {
  const reads: ReadCall[] = []
  const harness = createHarness(options)
  const role = options.role
    ?? ((options.workspace ?? WORKSPACE).planningSessionId === 'session-1' ? 'domain-lead' : 'other')
  const fetch: FakeFetch = async (input) => {
    const url = new URL(input)
    const action = url.searchParams.get('action') ?? ''
    if (action !== 'authority') return { ok: false, status: 404, text: async () => '' }
    reads.push({ action, sessionId: url.searchParams.get('sessionId') ?? '' })
    if (role === 'controller') {
      return jsonResponse({
        role: 'controller',
        status: { openDecisions: [], message: 'ok' },
        options: { workspaces: [harness.workspaceOption()], message: 'ok' },
      })
    }
    if (role === 'domain-lead') {
      return jsonResponse({ role: 'domain-lead', workspace: harness.workspaceOption() })
    }
    return jsonResponse({ role: 'other' })
  }
  const mod = loadClient({ fetch })
  const registrations: Registration[] = []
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
    get: () => undefined,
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
      parsedRequests: () => harness.requests,
      reads,
    })
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    restore()
  }
}

function archiveButtonOf(container: HTMLElement, feature: string): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(
    `[data-feature-archive-button="${feature}"]`,
  )
  assert.ok(button, `archive button for ${feature} is rendered`)
  return button
}

function restoreButtonOf(container: HTMLElement, feature: string): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(
    `[data-feature-archive-restore="${feature}"]`,
  )
  assert.ok(button, `restore button for ${feature} is rendered`)
  return button
}

function archivedRows(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[data-feature-archive-archived-row]'))
}

function archivedGroup(container: HTMLElement): HTMLDetailsElement | null {
  return container.querySelector<HTMLDetailsElement>('[data-feature-archive-archived]')
}

const DONE_FEATURES: FeatureRow[] = [
  {
    feature: 'done-one',
    stage: 'done',
    flags: ['awaiting-human'],
    counts: { total: 2, done: 2, blocked: 0, ready: 0 },
  },
  {
    feature: 'unreviewed-one',
    stage: 'unreviewed',
    flags: ['repair-request'],
    counts: { total: 3, done: 3, blocked: 0, ready: 0 },
  },
  {
    feature: 'ready-one',
    stage: 'ready',
    counts: { total: 1, done: 0, blocked: 0, ready: 1 },
  },
  {
    feature: 'stalled-one',
    stage: 'stalled',
    flags: ['blocked'],
    counts: { total: 2, done: 0, blocked: 1, ready: 0 },
  },
  {
    feature: 'empty-one',
    hasSpec: false,
    stage: 'empty',
    counts: { total: 0, done: 0, blocked: 0, ready: 0 },
  },
]

const ARCHIVED_ONE: FeatureRow = {
  feature: 'archived-one',
  stage: 'done',
  flags: ['archived'],
  counts: { total: 2, done: 2, blocked: 0, ready: 0 },
}

test('a stage=done feature has the only archive button, which calls archive-feature and refreshes both lists', async () => {
  await withPanel({
    features: DONE_FEATURES,
    archived: [ARCHIVED_ONE],
  }, async ({ container, parsedRequests, reads }) => {
    assert.ok(container.querySelector('[data-feature-archive-section]'), 'the independent archive section renders')
    assert.ok(container.querySelector('[data-feature-archive-row="done-one"]'), 'the done feature is listed in the archive section')
    assert.equal(
      container.querySelector('[data-run-requirement]'),
      null,
      'the archive section no longer depends on the removed Run this requirement block',
    )
    assert.deepEqual(
      Array.from(container.querySelectorAll<HTMLButtonElement>('[data-feature-archive-button]'))
        .map(button => button.getAttribute('data-feature-archive-button')),
      ['done-one'],
      'only the stage=done feature carries an archive button',
    )
    const button = archiveButtonOf(container, 'done-one')
    assert.equal(button.textContent?.trim(), 'Archive')
    assert.equal(button.disabled, false)
    for (const feature of ['unreviewed-one', 'ready-one', 'stalled-one', 'empty-one']) {
      assert.equal(
        container.querySelector(`[data-feature-archive-button="${feature}"]`),
        null,
        `${feature} (not stage=done) has no archive button`,
      )
    }
    // The archive list is collapsed by default and lists the archived feature.
    const before = archivedGroup(container)
    assert.ok(before, 'the archived group is rendered')
    assert.equal(before.open, false, 'the archived group is collapsed by default')
    assert.match(before.querySelector('summary')?.textContent ?? '', /Archived \(1\)/u)
    assert.deepEqual(
      archivedRows(container).map(row => row.getAttribute('data-feature-archive-archived-row')),
      ['archived-one'],
    )
    assert.ok(restoreButtonOf(container, 'archived-one'))
    assert.equal(reads.length, 1, 'only the one role-scoped authority read happened so far')

    await click(button)

    const archiveRequests = parsedRequests().filter(request => request.payload.action === 'archive-feature')
    assert.equal(archiveRequests.length, 1, 'exactly one archive-feature request was sent')
    assert.deepEqual(archiveRequests[0]!.payload, { action: 'archive-feature', feature: 'done-one' })
    assert.equal(archiveRequests[0]!.agentId, 'session-1', 'the Domain Lead is the acting Session')
    assert.equal(
      parsedRequests().some(request => request.payload.action === 'unarchive-feature'),
      false,
      'archiving sends no unarchive-feature request',
    )

    assert.equal(reads.length, 2, 'a successful archive re-reads the role-scoped authority option')
    assert.deepEqual(reads, [
      { action: 'authority', sessionId: 'session-1' },
      { action: 'authority', sessionId: 'session-1' },
    ])

    assert.equal(
      container.querySelector('[data-feature-archive-button="done-one"]'),
      null,
      'the archived feature is no longer an active done-feature row',
    )
    assert.equal(
      container.querySelector('[data-feature-archive-row="done-one"]'),
      null,
      'the archived feature left the active done-feature archive list',
    )
    const after = archivedGroup(container)
    assert.ok(after)
    assert.equal(after!.open, false, 'the refreshed archived group starts collapsed again')
    assert.match(after!.querySelector('summary')?.textContent ?? '', /Archived \(2\)/u)
    assert.deepEqual(
      archivedRows(container).map(row => row.getAttribute('data-feature-archive-archived-row')),
      ['archived-one', 'done-one'],
      'the refreshed archived list includes the feature that was just archived',
    )
    const row = archivedRows(container).find(
      entry => entry.getAttribute('data-feature-archive-archived-row') === 'done-one',
    )
    assert.ok(row)
    assert.match(row!.textContent ?? '', /archived/u, 'the projected archived flag is rendered')
    assert.equal(row!.querySelector('[data-authority-feature-stage="done"]') !== null, true)
    assert.ok(restoreButtonOf(container, 'done-one'))
  })
})

test('the archived group is collapsed by default and Restore calls unarchive-feature and refreshes back to active', async () => {
  await withPanel({
    features: [],
    archived: [
      ARCHIVED_ONE,
      { feature: 'archived-two', stage: 'done', flags: ['archived'] },
    ],
  }, async ({ container, parsedRequests, reads }) => {
    const group = archivedGroup(container)
    assert.ok(group, 'the archived group is rendered')
    assert.equal(group!.open, false, 'the archived group is collapsed by default')
    assert.match(group!.querySelector('summary')?.textContent ?? '', /Archived \(2\)/u)
    assert.deepEqual(
      archivedRows(container).map(row => row.getAttribute('data-feature-archive-archived-row')),
      ['archived-one', 'archived-two'],
      'every archived feature is listed in its own row',
    )
    assert.equal(
      container.querySelector('[data-feature-archive-button]'),
      null,
      'an archived feature is not an active requirement and gets no archive button',
    )

    await click(group!.querySelector('summary')!)
    assert.equal(group!.open, true, 'the summary expands the archived group')

    const restore = restoreButtonOf(container, 'archived-one')
    assert.equal(restore.textContent?.trim(), 'Restore')
    await click(restore)

    const unarchiveRequests = parsedRequests().filter(request => request.payload.action === 'unarchive-feature')
    assert.equal(unarchiveRequests.length, 1, 'exactly one unarchive-feature request was sent')
    assert.deepEqual(unarchiveRequests[0]!.payload, { action: 'unarchive-feature', feature: 'archived-one' })
    assert.equal(unarchiveRequests[0]!.agentId, 'session-1')
    assert.equal(reads.length, 2, 'a successful restore re-reads the role-scoped authority option')

    assert.equal(
      archivedRows(container).some(row => row.getAttribute('data-feature-archive-archived-row') === 'archived-one'),
      false,
      'the restored feature left the archived list',
    )
    assert.deepEqual(
      archivedRows(container).map(row => row.getAttribute('data-feature-archive-archived-row')),
      ['archived-two'],
    )
    assert.match(archivedGroup(container)?.querySelector('summary')?.textContent ?? '', /Archived \(1\)/u)

    const restoredRow = container.querySelector<HTMLElement>(
      '[data-feature-archive-row="archived-one"]',
    )
    assert.ok(restoredRow, 'the restored feature is back in the active done-feature archive list')
    assert.equal(restoredRow!.getAttribute('data-feature-archive-stage'), 'done')
    assert.equal(restoredRow!.querySelector('[data-authority-feature-stage="done"]') !== null, true)
    const archiveButton = archiveButtonOf(container, 'archived-one')
    assert.equal(archiveButton.textContent?.trim(), 'Archive', 'the restored done feature can be archived again')
  })
})

test('only the Domain Lead sees archive controls: controller and other Sessions render none', async () => {
  for (const role of ['controller', 'other'] as const) {
    await withPanel({
      role,
      features: DONE_FEATURES,
      archived: [ARCHIVED_ONE],
    }, async ({ container, parsedRequests, reads }) => {
      assert.equal(container.querySelector('[data-feature-archive-button]'), null, `${role} has no archive button`)
      assert.equal(container.querySelector('[data-feature-archive-archived]'), null, `${role} has no archived group`)
      assert.equal(container.querySelector('[data-feature-archive-restore]'), null, `${role} has no restore button`)
      assert.equal(
        parsedRequests().some(request => request.payload.action === 'archive-feature'),
        false,
      )
      assert.equal(
        parsedRequests().some(request => request.payload.action === 'unarchive-feature'),
        false,
      )
      if (role === 'other') assert.equal(reads.length, 0, 'another Session reads no authority options')
    })
  }
})

test('a Session that is not the bound Domain Lead sees none of the archive controls', async () => {
  await withPanel({
    workspace: { ...WORKSPACE, planningSessionId: 'some-other-session' },
    features: DONE_FEATURES,
    archived: [ARCHIVED_ONE],
  }, async ({ container, parsedRequests, reads }) => {
    assert.equal(container.querySelector('[data-feature-archive-button]'), null)
    assert.equal(container.querySelector('[data-feature-archive-archived]'), null)
    assert.equal(container.querySelector('[data-feature-archive-restore]'), null)
    assert.equal(parsedRequests().some(request => request.payload.action === 'archive-feature'), false)
    assert.equal(reads.length, 0)
  })
})

test('an older Host without the archived option shows no archive controls', async () => {
  await withPanel({
    features: DONE_FEATURES,
    omitArchived: true,
  }, async ({ container, parsedRequests }) => {
    assert.equal(
      container.querySelector('[data-feature-archive-button]'),
      null,
      'without the archive read there is no archive button',
    )
    assert.equal(container.querySelector('[data-feature-archive-archived]'), null)
    assert.equal(container.querySelector('[data-feature-archive-restore]'), null)
    assert.equal(parsedRequests().some(request => request.payload.action === 'archive-feature'), false)
  })
})

test('the zh and en dictionaries carry the archive, archived group and restore copy', async () => {
  const mod = loadClient()
  assert.equal(mod.messages.zh['featureArchive.action'], '归档')
  assert.equal(mod.messages.en['featureArchive.action'], 'Archive')
  assert.equal(mod.messages.zh['featureArchive.archived'], '已归档 ({count})')
  assert.equal(mod.messages.en['featureArchive.archived'], 'Archived ({count})')
  assert.equal(mod.messages.zh['featureArchive.restore'], '恢复')
  assert.equal(mod.messages.en['featureArchive.restore'], 'Restore')
  assert.equal(mod.messages.zh['featureArchive.archiving'], '归档中…')
  assert.equal(mod.messages.en['featureArchive.archiving'], 'Archiving…')
  assert.equal(mod.messages.zh['featureArchive.restoring'], '恢复中…')
  assert.equal(mod.messages.en['featureArchive.restoring'], 'Restoring…')
  assert.match(mod.messages.zh['featureArchive.archiveFailed'] ?? '', /无法归档 \{feature\}：\{message\}/u)
  assert.match(mod.messages.en['featureArchive.archiveFailed'] ?? '', /Could not archive \{feature\}: \{message\}/u)
  assert.match(mod.messages.zh['featureArchive.restoreFailed'] ?? '', /无法恢复 \{feature\}：\{message\}/u)
  assert.match(mod.messages.en['featureArchive.restoreFailed'] ?? '', /Could not restore \{feature\}: \{message\}/u)
  assert.equal(mod.messages.zh['activity.flag.archived'], '已归档')
  assert.equal(mod.messages.en['activity.flag.archived'], 'archived')

  const zh = translator(mod.messages.zh)
  await withPanel({
    features: DONE_FEATURES,
    archived: [ARCHIVED_ONE],
    t: zh,
  }, async ({ container, rerender }) => {
    assert.equal(archiveButtonOf(container, 'done-one').textContent?.trim(), '归档')
    assert.match(
      archivedGroup(container)?.querySelector('summary')?.textContent ?? '',
      /已归档 \(1\)/u,
    )
    assert.equal(restoreButtonOf(container, 'archived-one').textContent?.trim(), '恢复')
    assert.match(archivedGroup(container)?.querySelector('summary')?.textContent ?? '', /已归档/u)
    assert.equal(
      archivedGroup(container)?.querySelector('[data-authority-feature-flag="archived"]')?.textContent?.trim(),
      '已归档',
      'the archived flag label follows the Client zh dictionary',
    )

    const en = translator(mod.messages.en)
    await rerender(en)
    assert.equal(archiveButtonOf(container, 'done-one').textContent?.trim(), 'Archive')
    assert.match(
      archivedGroup(container)?.querySelector('summary')?.textContent ?? '',
      /Archived \(1\)/u,
    )
    assert.equal(restoreButtonOf(container, 'archived-one').textContent?.trim(), 'Restore')
  })
})

test('a failed archive shows the readable Host reason and leaves the button retryable', async () => {
  const message = 'Cannot archive feature "done-one": only a feature in stage "done" can be archived (its current stage is "unreviewed").'
  await withPanel({
    features: DONE_FEATURES,
    archived: [],
    archiveError: { code: 'invalid-request', message },
  }, async ({ container, parsedRequests, reads }) => {
    const button = archiveButtonOf(container, 'done-one')
    await click(button)

    const alert = container.querySelector<HTMLElement>('[data-feature-archive-error="done-one"]')
    assert.ok(alert, 'the archive failure is shown')
    assert.equal(alert!.getAttribute('role'), 'alert')
    assert.match(alert!.textContent ?? '', /Could not archive done-one/u)
    assert.match(alert!.textContent ?? '', /only a feature in stage "done" can be archived/u)
    assert.equal(parsedRequests().filter(request => request.payload.action === 'archive-feature').length, 1)
    assert.equal(reads.length, 1, 'a failed archive does not refresh with a fake success')
    assert.equal(archiveButtonOf(container, 'done-one').disabled, false, 'the failed archive can be retried')
    assert.ok(
      container.querySelector('[data-feature-archive-row="done-one"]'),
      'the failed archive leaves the feature in the active archive list',
    )
    assert.equal(archivedGroup(container), null, 'nothing was added to the archived list')
  })
})

test('a failed restore shows the readable Host reason and leaves the feature in the archived list', async () => {
  const message = 'Only the bound Domain Lead may unarchive a feature.'
  await withPanel({
    features: [],
    archived: [ARCHIVED_ONE],
    unarchiveError: { code: 'not-main-session', message },
  }, async ({ container, reads }) => {
    const group = archivedGroup(container)!
    await click(group.querySelector('summary')!)
    await click(restoreButtonOf(container, 'archived-one'))

    const alert = container.querySelector<HTMLElement>('[data-feature-archive-error="archived-one"]')
    assert.ok(alert)
    assert.equal(alert!.getAttribute('role'), 'alert')
    assert.match(alert!.textContent ?? '', /Could not restore archived-one/u)
    assert.match(alert!.textContent ?? '', /Only the bound Domain Lead may unarchive a feature\./u)
    assert.equal(reads.length, 1, 'a failed restore does not re-read as if it succeeded')
    assert.deepEqual(
      archivedRows(container).map(row => row.getAttribute('data-feature-archive-archived-row')),
      ['archived-one'],
      'the feature stays in the archived list',
    )
    assert.equal(restoreButtonOf(container, 'archived-one').disabled, false)
  })
})


test('the archive section renders the cannot-archive group between the archivable rows and the collapsed archived group', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  await withPanel({
    features: [
      { feature: 'done-one', stage: 'done' },
      { feature: 'review-one', stage: 'unreviewed' },
      {
        feature: 'ready-one',
        stage: 'ready',
        schedulability: { feature: 'ready-one', schedulable: true, reason: 'runnable', nextStep: 'none' },
      },
      { feature: 'flagged-archived-one', stage: 'unreviewed', flags: ['archived'] },
      { feature: 'empty-one', hasSpec: false, stage: 'empty' },
    ],
    archived: [ARCHIVED_ONE],
    t: zh,
  }, async ({ container }) => {
    const section = container.querySelector<HTMLElement>('[data-feature-archive-section]')
    assert.ok(section)
    const order = Array.from(section!.querySelectorAll<HTMLElement>(
      '[data-feature-archive-active], [data-feature-archive-pending], [data-feature-archive-archived]',
    )).map(node => node.hasAttribute('data-feature-archive-active')
      ? 'archivable'
      : node.hasAttribute('data-feature-archive-pending')
        ? 'pending'
        : 'archived')
    assert.deepEqual(order, ['archivable', 'pending', 'archived'], 'three groups in document order')

    const pending = section!.querySelector<HTMLElement>('[data-feature-archive-pending]')
    assert.ok(pending)
    assert.equal(pending!.getAttribute('data-feature-archive-pending-count'), '3')
    assert.equal(
      pending!.querySelector('[data-feature-archive-pending-title]')?.textContent?.trim(),
      '还不能归档 (3)',
    )
    assert.deepEqual(
      Array.from(pending!.querySelectorAll<HTMLElement>('[data-feature-archive-pending-row]'))
        .map(row => row.getAttribute('data-feature-archive-pending-row')),
      ['review-one', 'ready-one', 'empty-one'],
      'every non-done active feature in projection order; done and archived features are excluded',
    )
    assert.equal(
      pending!.querySelector('[data-feature-archive-pending-row="flagged-archived-one"]'),
      null,
      'an archived flag keeps a feature out even when the active list carries it',
    )
    assert.equal(pending!.querySelector('[data-feature-archive-pending-row="done-one"]'), null)
    assert.equal(pending!.querySelector('details'), null, 'the cannot-archive group has no collapse state')
    const archived = archivedGroup(container)
    assert.ok(archived)
    assert.equal(archived!.open, false, 'the archived group stays collapsed by default')
  })
})

test('the cannot-archive group is omitted when no non-done active feature exists', async () => {
  await withPanel({
    features: [{ feature: 'done-one', stage: 'done' }],
    archived: [ARCHIVED_ONE],
  }, async ({ container }) => {
    assert.equal(container.querySelector('[data-feature-archive-pending]'), null)
    assert.equal(container.querySelector('[data-feature-archive-pending-title]'), null)
    assert.equal(container.querySelectorAll('[data-feature-archive-pending-row]').length, 0)
    assert.ok(container.querySelector('[data-feature-archive-row="done-one"]'))
    assert.ok(archivedGroup(container))
  })
})

test('every cannot-archive row shows its feature, stage badge and reason / next-step copy', async () => {
  const mod = loadClient()
  const zh = mod.messages.zh
  const tZh = translator(zh)
  await withPanel({
    features: [
      { feature: 'review-one', stage: 'unreviewed' },
      {
        feature: 'ready-one',
        stage: 'ready',
        schedulability: { feature: 'ready-one', schedulable: true, reason: 'runnable', nextStep: 'none' },
      },
      {
        feature: 'bad-tickets-one',
        stage: 'stalled',
        schedulability: {
          feature: 'bad-tickets-one',
          schedulable: false,
          reason: 'tickets-non-compliant',
          nextStep: 'fix-tickets',
        },
      },
      { feature: 'legacy-one', hasSpec: false, stage: 'empty' },
      { feature: 'done-one', stage: 'done' },
    ],
    archived: [ARCHIVED_ONE],
    t: tZh,
  }, async ({ container }) => {
    const row = (feature: string) => {
      const found = container.querySelector<HTMLElement>(
        `[data-feature-archive-pending-row="${feature}"]`,
      )
      assert.ok(found, `cannot-archive row for ${feature}`)
      return found!
    }

    const review = row('review-one')
    assert.match(review.textContent ?? '', /review-one/u)
    assert.equal(review.getAttribute('data-feature-archive-pending-stage'), 'unreviewed')
    assert.ok(review.querySelector('[data-authority-feature-stage="unreviewed"]'), 'stage badge')
    assert.equal(
      review.querySelector('[data-feature-archive-pending-review-hint]')?.textContent?.trim(),
      zh['schedulability.unreviewed.hint'],
    )
    assert.equal(review.querySelector('[data-feature-archive-pending-reason-label]'), null)
    assert.equal(review.querySelector('[data-feature-archive-pending-next-step]'), null)

    const ready = row('ready-one')
    assert.equal(ready.querySelector('[data-authority-feature-stage="ready"]') !== null, true)
    assert.equal(
      ready.querySelector('[data-feature-archive-pending-reason-label]')?.textContent?.trim(),
      zh['schedulability.reason.runnable'],
    )
    assert.equal(
      ready.querySelector('[data-feature-archive-pending-next-step]')?.textContent?.trim(),
      zh['schedulability.next.none'],
    )
    assert.equal(ready.querySelector('[data-feature-archive-pending-review-hint]'), null)

    const bad = row('bad-tickets-one')
    assert.equal(bad.querySelector('[data-authority-feature-stage="stalled"]') !== null, true)
    assert.equal(
      bad.querySelector('[data-feature-archive-pending-reason-label]')?.textContent?.trim(),
      zh['schedulability.reason.tickets-non-compliant'],
    )
    assert.equal(
      bad.querySelector('[data-feature-archive-pending-next-step]')?.textContent?.trim(),
      zh['schedulability.next.fix-tickets'],
    )

    const legacy = row('legacy-one')
    assert.equal(legacy.querySelector('[data-authority-feature-stage="empty"]') !== null, true)
    assert.equal(
      legacy.querySelector('[data-feature-archive-pending-no-verdict]')?.textContent?.trim(),
      zh['featureArchive.pending.noVerdict'],
    )
    assert.equal(legacy.querySelector('[data-feature-archive-pending-reason-label]'), null)
    assert.equal(legacy.querySelector('[data-feature-archive-pending-next-step]'), null)
    assert.equal(legacy.querySelector('[data-feature-archive-pending-review-hint]'), null)

    assert.equal(container.querySelector('[data-feature-archive-pending-row="done-one"]'), null)
  })
})

test('Go handle scrolls to the schedulability row without changing state and is hidden when that row is absent', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  await withPanel({
    features: [
      { feature: 'review-one', stage: 'unreviewed' },
      {
        feature: 'ready-one',
        stage: 'ready',
        schedulability: { feature: 'ready-one', schedulable: true, reason: 'runnable', nextStep: 'none' },
      },
      { feature: 'legacy-one', hasSpec: false, stage: 'empty' },
    ],
    archived: [],
    t: zh,
  }, async ({ container, reads, parsedRequests }) => {
    const actionFor = (feature: string) => container.querySelector<HTMLButtonElement>(
      `[data-feature-archive-pending-action="${feature}"]`,
    )
    assert.ok(actionFor('review-one'), 'the unreviewed feature has a schedulability row, so it gets the button')
    assert.ok(actionFor('ready-one'), 'a feature with a Host verdict has a schedulability row and the button')
    assert.equal(
      actionFor('legacy-one'),
      null,
      'no verdict means no schedulability row, so no Go handle button is rendered',
    )
    assert.equal(container.querySelector('[data-schedulability-row="legacy-one"]'), null)
    assert.equal(actionFor('review-one')!.textContent?.trim(), '去处理')
    assert.equal(
      actionFor('ready-one')!.getAttribute('aria-label'),
      '去处理 feature ready-one',
    )

    const before = { reads: reads.length, requests: parsedRequests().length }
    const scrolled: HTMLElement[] = []
    const proto = globalThis.HTMLElement.prototype as unknown as Record<string, unknown>
    const original = proto.scrollIntoView
    proto.scrollIntoView = function (this: HTMLElement) { scrolled.push(this) }
    try {
      await click(actionFor('ready-one')!)
      await click(actionFor('review-one')!)
    } finally {
      proto.scrollIntoView = original
    }

    assert.deepEqual(
      scrolled.map(element => element.getAttribute('data-schedulability-row')),
      ['ready-one', 'review-one'],
      'each click scrolls the matching schedulability row into view',
    )
    assert.equal(reads.length, before.reads, 'Go handle performs no authority read')
    assert.equal(parsedRequests().length, before.requests, 'Go handle sends no Host command')
    assert.equal(container.querySelectorAll('[data-feature-archive-pending-row]').length, 3)
    assert.ok(actionFor('ready-one') && actionFor('review-one'), 'the buttons stay in place')
  })
})

test('the cannot-archive title, Go handle button and generic note are localized in zh and en', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  const en = translator(mod.messages.en)
  await withPanel({
    features: [
      { feature: 'review-one', stage: 'unreviewed' },
      { feature: 'legacy-one', hasSpec: false, stage: 'empty' },
    ],
    archived: [ARCHIVED_ONE],
    t: zh,
  }, async ({ container, rerender }) => {
    const title = () => container.querySelector('[data-feature-archive-pending-title]')?.textContent?.trim()
    const action = () => container.querySelector<HTMLButtonElement>(
      '[data-feature-archive-pending-action="review-one"]',
    )
    assert.equal(title(), '还不能归档 (2)')
    assert.equal(action()?.textContent?.trim(), '去处理')
    assert.equal(action()?.getAttribute('aria-label'), '去处理 feature review-one')
    assert.equal(
      container.querySelector('[data-feature-archive-pending-no-verdict]')?.textContent?.trim(),
      mod.messages.zh['featureArchive.pending.noVerdict'],
    )

    await rerender(en)
    assert.equal(title(), 'Cannot archive yet (2)')
    assert.equal(action()?.textContent?.trim(), 'Go handle')
    assert.equal(action()?.getAttribute('aria-label'), 'Go handle feature review-one')
    assert.equal(
      container.querySelector('[data-feature-archive-pending-no-verdict]')?.textContent?.trim(),
      mod.messages.en['featureArchive.pending.noVerdict'],
    )
  })
})
