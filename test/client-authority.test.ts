import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PortfolioAuthorityFeatureOption } from '../src/client/api.js'
import { WORKSPACE_PANEL_AUTHORITY_DISPATCH_REASONS } from '../src/panel-read-contract.js'
import type { WorkspacePanelAuthoritySummary } from '../src/panel-read-contract.js'
import { en, zh } from '../src/client/messages.js'
import {
  createPortfolioRunAuthorityOperations,
  parsePortfolioAuthorityCommandInput,
  unionPortfolioRunAuthorityScope,
} from '../src/portfolio-run-authority-operations.js'
import { PortfolioRunAuthorityStore } from '../src/portfolio-run-authority.js'

const require = createRequire(import.meta.url)

interface Registration {
  spec: { name: string; key?: string; id?: string }
  component: React.ComponentType<Record<string, unknown>>
}

interface ClientModule {
  name: string
  inject: readonly string[]
  apply(ctx: unknown): void
  messages: { en: Record<string, string>; zh: Record<string, string> }
}

interface AuthorityRecord {
  id: string
  scope:
    | { kind: 'all' }
    | { kind: 'selected'; items: Array<{ workspace: string; feature: string }> }
  grantedBy: string
  grantedAt: string
  updatedAt: string
  status: 'active' | 'revoked'
  revokedAt?: string
  revokedBy?: string
  revokeReason?: string
}

interface AuthorityRequest {
  action: 'status' | 'options' | 'grant' | 'revoke'
  scope?: AuthorityRecord['scope']
  reason?: string
  mode?: 'replace' | 'union'
}

type PanelRole = 'controller' | 'domain-lead' | 'orchestrator' | 'worker' | 'other'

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
    if (element instanceof globalThis.HTMLInputElement) {
      element.click()
    } else {
      element.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true }))
    }
  })
  await settle()
}

function translator(dictionary: Record<string, string>) {
  return (key: string, params?: Record<string, string | number>): string => {
    const template = dictionary[key] ?? key
    if (params === undefined) return template
    return template.replace(/\{(\w+)\}/g, (match, name: string) => (
      name in params ? String(params[name]) : match
    ))
  }
}

interface AuthorityWorkspaceFixture {
  root: string
  title: string
  features: string[]
  featureStates?: PortfolioAuthorityFeatureOption[]
  /** The read-only archive list; an empty list is enough to enable archive controls. */
  archived?: unknown[]
}

interface AuthorityHarness {
  requests: AuthorityRequest[]
  record: () => AuthorityRecord | undefined
  authorityRun: (sessionId: string | undefined, request: AuthorityRequest) => Promise<unknown>
  statusValue: () => unknown
  optionsValue: () => unknown
  workspaceOption: (root: string) => AuthorityWorkspaceFixture | undefined
}

function createAuthorityHarness(options: {
  initial?: AuthorityRecord
  workspaces?: AuthorityWorkspaceFixture[]
} = {}): AuthorityHarness {
  let record = options.initial === undefined ? undefined : structuredClone(options.initial)
  const requests: AuthorityRequest[] = []
  const workspaces = options.workspaces ?? [
    { root: '/w/one', title: 'One', features: ['alpha', 'beta'] },
    { root: '/w/two', title: 'Two', features: ['gamma'] },
  ]
  const statusValue = (): unknown => ({
    ...(record === undefined ? {} : { authority: record }),
    openDecisions: ['command name', 'scope UI', 'granter'],
    message: record === undefined ? 'no authority' : 'authority',
  })
  const optionsValue = (): unknown => ({ workspaces, message: 'options' })
  const authorityRun = async (
    _sessionId: string | undefined,
    request: AuthorityRequest,
  ): Promise<unknown> => {
    requests.push(structuredClone(request))
    if (request.action === 'status') return statusValue()
    if (request.action === 'options') return optionsValue()
    if (request.action === 'grant') {
      const requestedScope = request.scope ?? { kind: 'all' }
      if (request.mode === 'union' && record !== undefined && record.status === 'active') {
        // The real Host unions inside the record write lock; the fake keeps
        // the same union semantics so the Controller / Domain Lead reload
        // reads back exactly the updated record.
        const merged = unionPortfolioRunAuthorityScope(record.scope, requestedScope) as AuthorityRecord['scope']
        if (JSON.stringify(merged) !== JSON.stringify(record.scope)) {
          record = { ...record, scope: merged, updatedAt: '2026-12-18T00:30:00.000Z' }
        }
        return { status: 'granted', authority: record, message: 'granted' }
      }
      record = {
        id: 'authority-1',
        scope: requestedScope,
        grantedBy: 'human',
        grantedAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z',
        status: 'active',
      }
      return { status: 'granted', authority: record, message: 'granted' }
    }
    if (request.action === 'revoke' && request.scope !== undefined) {
      const removeScope = request.scope
      const current = record
      if (current === undefined || current.status !== 'active' || current.scope.kind !== 'selected'
        || removeScope.kind !== 'selected') {
        return {
          status: 'none',
          ...(current === undefined ? {} : { authority: current }),
          message: 'no change',
        }
      }
      const remaining = current.scope.items.filter(item => !removeScope.items.some(
        removed => removed.workspace === item.workspace && removed.feature === item.feature,
      ))
      if (remaining.length === current.scope.items.length) {
        return { status: 'none', authority: current, message: 'no change' }
      }
      if (remaining.length === 0) {
        record = {
          ...current,
          status: 'revoked',
          revokedAt: '2026-12-18T01:00:00.000Z',
          revokedBy: 'human',
          updatedAt: '2026-12-18T01:00:00.000Z',
        }
        return { status: 'revoked', authority: record, message: 'revoked' }
      }
      record = {
        ...current,
        scope: { kind: 'selected', items: remaining },
        updatedAt: '2026-12-18T00:30:00.000Z',
      }
      return { status: 'removed', authority: record, message: 'removed' }
    }
    if (record === undefined) return { status: 'none', message: 'nothing to revoke' }
    record = {
      ...record,
      status: 'revoked',
      revokedAt: '2026-12-18T01:00:00.000Z',
      revokedBy: 'human',
      updatedAt: '2026-12-18T01:00:00.000Z',
    }
    return { status: 'revoked', authority: record, message: 'revoked' }
  }
  return {
    requests,
    record: () => record,
    authorityRun,
    statusValue,
    optionsValue,
    workspaceOption: root => workspaces.find(workspace => workspace.root === root),
  }
}

/** The read-only summary the real Host projects onto one Domain Lead Workspace. */
function summarizeForDomainLead(
  record: AuthorityRecord | undefined,
  workspace: { root: string; features: string[] },
): WorkspacePanelAuthoritySummary {
  if (record === undefined || record.status !== 'active') return { inScope: false, features: [] }
  if (record.scope.kind === 'all') {
    return {
      inScope: true,
      features: [...workspace.features],
      scope: 'all',
      grantedBy: record.grantedBy,
      grantedAt: record.grantedAt,
    }
  }
  const features = [...new Set(record.scope.items
    .filter(item => item.workspace === workspace.root)
    .map(item => item.feature))]
  if (features.length === 0) return { inScope: false, features: [] }
  return {
    inScope: true,
    features,
    scope: 'selected',
    grantedBy: record.grantedBy,
    grantedAt: record.grantedAt,
  }
}

interface PanelOptions {
  t?: (key: string, params?: Record<string, string | number>) => string
  /** Role the overview read reports for session-1; defaults to controller. */
  role?: PanelRole
  /** Workspace summaries the overview read returns. */
  overviewWorkspaces?: unknown[]
  /** Workspace the Domain Lead's own option is scoped to. */
  domainWorkspaceRoot?: string
  /**
   * The Domain Lead read's `summary` field. By default the fake Host derives
   * the same read-only summary as the real one from the harness record; pass
   * a value to override it, or `'omit'` to simulate an older Host that does
   * not send a summary at all.
   */
  domainLeadSummary?: WorkspacePanelAuthoritySummary | 'omit'
  /** The read-only run / ticket view the overview read returns for orchestrator / Worker. */
  view?: unknown
  /** The overview init status; defaults to `{ found: false }`. */
  overviewInit?: unknown
  /** The need-you rows the command mock answers; defaults to an empty list. */
  needYou?: unknown
  /**
   * The read-only `controller-session` answer: `exists` returns the recorded
   * controller Session, `missing` returns `null` (the command ensure fallback);
   * omitted keeps the route unsupported so the command fallback stays default.
   */
  controllerSession?: 'exists' | 'missing'
}

async function withPanel(
  harness: AuthorityHarness,
  options: PanelOptions = {},
  run: (context: {
    container: HTMLElement
    requests: AuthorityRequest[]
    reads: ReadCall[]
    opened: string[]
    workspaceActions: string[]
    harness: AuthorityHarness
  }) => Promise<void>,
) {
  const role: PanelRole = options.role ?? 'controller'
  const reads: ReadCall[] = []
  const opened: string[] = []
  const workspaceActions: string[] = []
  const fetch: FakeFetch = async (input) => {
    const url = new URL(input)
    const action = url.searchParams.get('action') ?? ''
    if (action === 'controller-session') {
      if (options.controllerSession === undefined) {
        return { ok: false, status: 404, text: async () => '' }
      }
      reads.push({ action, sessionId: url.searchParams.get('sessionId') ?? '' })
      if (options.controllerSession === 'missing') return jsonResponse(null)
      return jsonResponse({
        sessionId: 'controller-session-1',
        name: 'portfolio-controller',
        created: false,
        prompted: true,
        workspaceBound: false,
        message: 'recorded',
      })
    }
    // Only the authority read matters here; the other reads fall back to the
    // command mock below, exactly as a base-only Host would.
    if (action !== 'authority') return { ok: false, status: 404, text: async () => '' }
    reads.push({ action, sessionId: url.searchParams.get('sessionId') ?? '' })
    if (role === 'controller') {
      return jsonResponse({
        role: 'controller',
        status: harness.statusValue(),
        options: harness.optionsValue(),
      })
    }
    if (role === 'domain-lead') {
      const workspace = harness.workspaceOption(options.domainWorkspaceRoot ?? '/w/one')
      const summary = options.domainLeadSummary === 'omit' || workspace === undefined
        ? undefined
        : options.domainLeadSummary ?? summarizeForDomainLead(harness.record(), workspace)
      return jsonResponse({
        role: 'domain-lead',
        ...(workspace === undefined ? {} : { workspace }),
        ...(summary === undefined ? {} : { summary }),
      })
    }
    return jsonResponse({ role: 'other' })
  }
  const mod = loadClient({ fetch })
  const registrations: Registration[] = []
  const commandSuccess = (value: unknown) => ({
    ok: true,
    value: { commandId: 'cmd-test', result: { kind: 'success', text: JSON.stringify(value) } },
  })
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
    uiWorkspace: {
      openSession(sessionId: string) { opened.push(sessionId) },
    },
    remote: {
      commands: {
        async execute(agentId: string, line: string) {
          const AUTHORITY_PREFIX = '/superagent-authority '
          if (line.startsWith(AUTHORITY_PREFIX)) {
            const request = JSON.parse(line.slice(AUTHORITY_PREFIX.length)) as AuthorityRequest
            return commandSuccess(await harness.authorityRun(agentId, request))
          }
          const WORKSPACE_PREFIX = '/superagent-workspace '
          if (line.startsWith(WORKSPACE_PREFIX)) {
            const request = JSON.parse(line.slice(WORKSPACE_PREFIX.length)) as { action?: string }
            workspaceActions.push(request.action ?? '')
            if (request.action === 'controller-session') {
              return commandSuccess({
                sessionId: 'controller-session-1',
                name: 'portfolio-controller',
                created: true,
                prompted: true,
                workspaceBound: false,
                message: 'created',
              })
            }
            if (request.action === 'overview') {
              return commandSuccess({
                workspaces: options.overviewWorkspaces ?? [],
                init: options.overviewInit ?? { found: false },
                role,
                ...(options.view === undefined ? {} : { view: options.view }),
              })
            }
            if (request.action === 'need-you') {
              return commandSuccess(options.needYou ?? { workspace: '', tasks: [] })
            }
            return commandSuccess({})
          }
          return commandSuccess({})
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
      root.render(React.createElement(Body, {
        sessionId: 'session-1',
        ...(options.t === undefined ? {} : { t: options.t }),
      }))
    })
    await settle()
    await run({ container, requests: harness.requests, reads, opened, workspaceActions, harness })
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    restore()
  }
}

function authoritySection(container: HTMLElement): HTMLElement {
  const section = container.querySelector<HTMLElement>('[data-authority]')
  assert.ok(section, 'the panel renders a run-authority section')
  return section
}

test('the panel selects a (workspace, feature) pair, grants it, and shows the resulting scope', async () => {
  const harness = createAuthorityHarness()
  await withPanel(harness, {}, async ({ container, requests }) => {
    const section = authoritySection(container)
    assert.match(section.textContent ?? '', /No run authority is recorded/u)

    const selectedRadio = section.querySelector<HTMLInputElement>('input[type="radio"][value="selected"]')
    assert.ok(selectedRadio, 'the panel offers a selected-pairs scope')
    await click(selectedRadio)

    const alpha = section.querySelector<HTMLInputElement>('[data-authority-feature="alpha"]')
    assert.ok(alpha, 'the panel lists the alpha feature as a checkbox')
    await click(alpha)
    assert.equal(alpha.checked, true, 'the pair can be checked')

    const grantButton = section.querySelector<HTMLButtonElement>('[data-authority-grant]')
    assert.ok(grantButton, 'the panel has a grant button')
    await click(grantButton)

    const grantRequest = requests.find(request => request.action === 'grant')
    assert.ok(grantRequest, 'the grant request reached the Host command')
    assert.deepEqual(grantRequest.scope, {
      kind: 'selected',
      items: [{ workspace: '/w/one', feature: 'alpha' }],
    })

    const status = section.querySelector<HTMLElement>('[data-authority-status]')
    assert.ok(status)
    assert.match(status.textContent ?? '', /Active/u)
    assert.match(status.textContent ?? '', /One\.alpha/u)
    assert.equal(status.getAttribute('data-authority-state'), 'active')
    assert.match(section.textContent ?? '', /Granted the run authority/u)
  })
})

test('after a grant every scope pair gets one feedback line: a draft explains why nothing can start', async () => {
  const states: PortfolioAuthorityFeatureOption[] = [
    {
      name: 'alpha',
      hasSpec: true,
      stage: 'stalled',
      flags: [],
      counts: { total: 1, done: 0, blocked: 0, ready: 0 },
      tasks: [{ id: 'alpha/01', number: '01', title: 'Draft ticket', execution: 'draft', stage: 'idle' }],
      schedulability: { feature: 'alpha', schedulable: false, reason: 'no-ready-ticket', nextStep: 'advance-tickets' },
    },
    {
      name: 'beta',
      hasSpec: true,
      stage: 'ready',
      flags: [],
      counts: { total: 1, done: 0, blocked: 0, ready: 1 },
      tasks: [{ id: 'beta/01', number: '01', title: 'Ready ticket', execution: 'pending', stage: 'idle' }],
      schedulability: { feature: 'beta', schedulable: true, reason: 'runnable', nextStep: 'none' },
    },
  ]
  const harness = createAuthorityHarness({
    workspaces: [{ root: '/w/one', title: 'One', features: ['alpha', 'beta'], featureStates: states }],
  })
  await withPanel(harness, {}, async ({ container, requests, reads }) => {
    const section = authoritySection(container)
    const readsBefore = reads.length
    const grantButton = section.querySelector<HTMLButtonElement>('[data-authority-grant]')
    assert.ok(grantButton)
    await click(grantButton)

    assert.deepEqual(requests.map(request => request.action), ['grant'],
      'the grant is the only authority command: no extra status / options command is sent')
    assert.equal(reads.length, readsBefore + 1,
      'the only extra read is the existing authority reload that follows a grant')

    const dispatch = section.querySelector<HTMLElement>('[data-authority-dispatch]')
    assert.ok(dispatch, 'the panel says what this grant will schedule')
    const rows = Array.from(dispatch.querySelectorAll<HTMLElement>('[data-authority-dispatch-row]'))
    assert.equal(rows.length, 2, 'one feedback row per (workspace, feature) in the granted scope')

    const alpha = rows.find(row => row.getAttribute('data-authority-dispatch-feature') === 'alpha')
    assert.ok(alpha)
    assert.equal(alpha.getAttribute('data-authority-dispatch-workspace'), '/w/one')
    assert.equal(
      alpha.querySelector<HTMLElement>('[data-authority-dispatch-pair]')?.textContent,
      'One.alpha',
      'the dispatch feedback pair uses the workspace-dispatch short id, not the root',
    )
    assert.equal(alpha.getAttribute('data-authority-dispatch-state'), 'no-ready')
    assert.equal(alpha.getAttribute('data-authority-dispatch-reason'), 'draft')
    assert.match(alpha.textContent ?? '', /draft/u)
    assert.match(alpha.textContent ?? '', /finalising/u, 'the draft line says finalising it lets automatic scheduling run')

    const beta = rows.find(row => row.getAttribute('data-authority-dispatch-feature') === 'beta')
    assert.ok(beta)
    assert.equal(beta.getAttribute('data-authority-dispatch-state'), 'ready')
    assert.equal(beta.getAttribute('data-authority-dispatch-reason'), 'ready')
    assert.match(beta.textContent ?? '', /automatic scheduling will dispatch/u)
    assert.match(beta.textContent ?? '', /not necessarily immediately/u, 'the copy promises no immediate dispatch')

    // The scope feedback belongs to the granted authority: revoking drops it.
    const revokeButton = section.querySelector<HTMLButtonElement>('[data-authority-revoke]')
    assert.ok(revokeButton)
    await click(revokeButton)
    assert.equal(section.querySelector('[data-authority-dispatch]'), null)
  })
})

test('the post-grant feedback distinguishes draft, blocked, all done and no spec in zh', async () => {
  const states: PortfolioAuthorityFeatureOption[] = [
    {
      name: 'draft-one',
      hasSpec: true,
      stage: 'stalled',
      flags: [],
      counts: { total: 1, done: 0, blocked: 0, ready: 0 },
      tasks: [{ id: 'draft-one/01', number: '01', title: 'Draft', execution: 'draft', stage: 'idle' }],
      schedulability: { feature: 'draft-one', schedulable: false, reason: 'no-ready-ticket', nextStep: 'advance-tickets' },
    },
    {
      name: 'blocked-one',
      hasSpec: true,
      stage: 'stalled',
      flags: ['blocked'],
      counts: { total: 1, done: 0, blocked: 1, ready: 0 },
      schedulability: { feature: 'blocked-one', schedulable: false, reason: 'no-ready-ticket', nextStep: 'advance-tickets' },
    },
    {
      name: 'done-one',
      hasSpec: true,
      stage: 'done',
      flags: [],
      counts: { total: 2, done: 2, blocked: 0, ready: 0 },
      schedulability: { feature: 'done-one', schedulable: false, reason: 'no-ready-ticket', nextStep: 'advance-tickets' },
    },
    {
      name: 'spec-less',
      hasSpec: false,
      stage: 'empty',
      flags: [],
      counts: { total: 0, done: 0, blocked: 0, ready: 0 },
      schedulability: { feature: 'spec-less', schedulable: false, reason: 'spec-missing', nextStep: 'write-spec' },
    },
  ]
  const harness = createAuthorityHarness({
    workspaces: [{
      root: '/w/one',
      title: 'One',
      features: ['draft-one', 'blocked-one', 'done-one', 'spec-less'],
      featureStates: states,
    }],
  })
  await withPanel(harness, { t: translator(zh) }, async ({ container }) => {
    const section = authoritySection(container)
    const grantButton = section.querySelector<HTMLButtonElement>('[data-authority-grant]')
    assert.ok(grantButton)
    await click(grantButton)

    const rows = Array.from(section.querySelectorAll<HTMLElement>('[data-authority-dispatch-row]'))
    assert.equal(rows.length, 4)
    const byFeature = new Map(rows.map(row => [row.getAttribute('data-authority-dispatch-feature'), row]))
    assert.equal(byFeature.get('draft-one')?.getAttribute('data-authority-dispatch-reason'), 'draft')
    assert.equal(byFeature.get('blocked-one')?.getAttribute('data-authority-dispatch-reason'), 'blocked')
    assert.equal(byFeature.get('done-one')?.getAttribute('data-authority-dispatch-reason'), 'all-done')
    assert.equal(byFeature.get('spec-less')?.getAttribute('data-authority-dispatch-reason'), 'spec-missing')
    assert.match(byFeature.get('draft-one')?.textContent ?? '', /仍是 draft 未定稿/u)
    assert.match(byFeature.get('blocked-one')?.textContent ?? '', /张票被 blocked/u)
    assert.match(byFeature.get('done-one')?.textContent ?? '', /票已全部 done/u)
    assert.match(byFeature.get('spec-less')?.textContent ?? '', /还没有 spec\.md/u)
  })
})

test('an older Host without featureStates still gets one unknown-state feedback line per scope pair', async () => {
  const harness = createAuthorityHarness()
  await withPanel(harness, {}, async ({ container }) => {
    const section = authoritySection(container)
    const grantButton = section.querySelector<HTMLButtonElement>('[data-authority-grant]')
    assert.ok(grantButton)
    await click(grantButton)

    const rows = Array.from(section.querySelectorAll<HTMLElement>('[data-authority-dispatch-row]'))
    assert.deepEqual(
      rows.map(row => row.getAttribute('data-authority-dispatch-feature')).sort(),
      ['alpha', 'beta', 'gamma'],
      'the all scope covers every known feature of every Workspace option',
    )
    for (const row of rows) {
      assert.equal(row.getAttribute('data-authority-dispatch-state'), 'unknown')
      assert.equal(row.getAttribute('data-authority-dispatch-reason'), 'unknown')
      assert.match(row.textContent ?? '', /Cannot tell whether it will be scheduled/u)
    }
  })
})

test('the panel shows a scope chosen by the human command and revokes the active authority', async () => {
  const initial: AuthorityRecord = {
    id: 'authority-command',
    scope: { kind: 'selected', items: [{ workspace: '/w/two', feature: 'gamma' }] },
    grantedBy: 'human',
    grantedAt: '2026-12-17T20:00:00.000Z',
    updatedAt: '2026-12-17T20:00:00.000Z',
    status: 'active',
  }
  const harness = createAuthorityHarness({ initial })
  await withPanel(harness, {}, async ({ container, requests }) => {
    const section = authoritySection(container)
    const status = section.querySelector<HTMLElement>('[data-authority-status]')
    assert.ok(status)
    assert.match(status.textContent ?? '', /Active/u)
    assert.match(status.textContent ?? '', /Two\.gamma/u, 'the command-selected scope is visible in the panel')

    // The form is initialized from the record, so the selected pair is checked.
    const selectedRadio = section.querySelector<HTMLInputElement>('input[type="radio"][value="selected"]')
    assert.equal(selectedRadio?.checked, true)
    const gamma = section.querySelector<HTMLInputElement>('[data-authority-feature="gamma"]')
    assert.equal(gamma?.checked, true)

    const revokeButton = section.querySelector<HTMLButtonElement>('[data-authority-revoke]')
    assert.ok(revokeButton, 'the panel has a revoke button')
    assert.equal(revokeButton.disabled, false)
    await click(revokeButton)

    assert.deepEqual(requests.find(request => request.action === 'revoke'), { action: 'revoke' })
    const after = section.querySelector<HTMLElement>('[data-authority-status]')
    assert.equal(after?.getAttribute('data-authority-state'), 'revoked')
    assert.match(after?.textContent ?? '', /Revoked/u)
    assert.match(after?.textContent ?? '', /only new starts are blocked/u)
    assert.equal(revokeButton.disabled, true, 'a revoked authority cannot be revoked again from the panel')
  })
})

test('a completed pair already in the authority scope shows a kept-in-scope badge and stays in the next grant', async () => {
  const states: PortfolioAuthorityFeatureOption[] = [
    {
      name: 'done-one',
      hasSpec: true,
      stage: 'done',
      flags: [],
      counts: { total: 2, done: 2, blocked: 0, ready: 0 },
    },
    {
      name: 'alpha',
      hasSpec: true,
      stage: 'ready',
      flags: [],
      counts: { total: 1, done: 0, blocked: 0, ready: 1 },
    },
  ]
  const initial: AuthorityRecord = {
    id: 'authority-done',
    scope: { kind: 'selected', items: [{ workspace: '/w/one', feature: 'done-one' }] },
    grantedBy: 'human',
    grantedAt: '2026-12-17T20:00:00.000Z',
    updatedAt: '2026-12-17T20:00:00.000Z',
    status: 'active',
  }
  const harness = createAuthorityHarness({
    initial,
    workspaces: [{ root: '/w/one', title: 'One', features: ['done-one', 'alpha'], featureStates: states }],
  })
  await withPanel(harness, {}, async ({ container, requests }) => {
    const section = authoritySection(container)
    const selectedRadio = section.querySelector<HTMLInputElement>('input[type="radio"][value="selected"]')
    assert.equal(selectedRadio?.checked, true)

    const details = section.querySelector<HTMLDetailsElement>('[data-authority-feature-completed]')
    assert.ok(details, 'the completed pair is collapsed into the completed group')
    assert.equal(details.open, false)

    const doneRow = section.querySelector<HTMLElement>('[data-authority-feature-row="done-one"]')
    assert.ok(doneRow, 'the completed pair is listed')
    assert.equal(details.contains(doneRow), true)
    assert.equal(doneRow.querySelector('input'), null, 'the completed pair has no checkbox (not even a disabled one)')
    assert.equal(
      section.querySelector('[data-authority-feature="done-one"]'),
      null,
      'no checkbox is addressed by the completed feature name',
    )
    assert.equal(
      doneRow.querySelector<HTMLElement>('[data-authority-feature-completed-mark]')?.textContent,
      '✓ Completed',
    )

    const kept = doneRow.querySelector<HTMLElement>('[data-authority-feature-in-scope]')
    assert.ok(kept, 'the row discloses that the pair is already in the selected scope')
    assert.equal(kept.textContent, 'Already in the selected scope (kept)')
    assert.equal(kept.tagName, 'SPAN')

    // Clicking the completed row cannot silently drop the existing scope entry.
    await click(doneRow)
    assert.ok(doneRow.querySelector('[data-authority-feature-in-scope]'), 'the scope entry is not cleared by a click')

    const alpha = section.querySelector<HTMLInputElement>('[data-authority-feature="alpha"]')
    assert.ok(alpha, 'the unfinished pair is listed')
    assert.equal(alpha.disabled, false, 'the unfinished pair stays selectable')
    await click(alpha)
    assert.equal(alpha.checked, true)

    const grantButton = section.querySelector<HTMLButtonElement>('[data-authority-grant]')
    assert.ok(grantButton)
    await click(grantButton)
    assert.deepEqual(requests.find(request => request.action === 'grant')?.scope, {
      kind: 'selected',
      items: [
        { workspace: '/w/one', feature: 'done-one' },
        { workspace: '/w/one', feature: 'alpha' },
      ],
    })

    // Reloading the granted record keeps showing the completed pair as kept.
    const doneAfterGrant = section.querySelector<HTMLElement>('[data-authority-feature-row="done-one"]')
    assert.ok(doneAfterGrant)
    assert.equal(doneAfterGrant.querySelector('input'), null)
    assert.ok(doneAfterGrant.querySelector('[data-authority-feature-in-scope]'))
  })
})

test('an empty pair already in the authority scope shows a kept-in-scope badge and stays in the next grant', async () => {
  const states: PortfolioAuthorityFeatureOption[] = [
    {
      name: 'empty-one',
      hasSpec: false,
      stage: 'empty',
      flags: [],
      counts: { total: 0, done: 0, blocked: 0, ready: 0 },
    },
    {
      name: 'alpha',
      hasSpec: true,
      stage: 'ready',
      flags: [],
      counts: { total: 1, done: 0, blocked: 0, ready: 1 },
    },
  ]
  const initial: AuthorityRecord = {
    id: 'authority-empty',
    scope: { kind: 'selected', items: [{ workspace: '/w/one', feature: 'empty-one' }] },
    grantedBy: 'human',
    grantedAt: '2026-12-17T20:00:00.000Z',
    updatedAt: '2026-12-17T20:00:00.000Z',
    status: 'active',
  }
  const harness = createAuthorityHarness({
    initial,
    workspaces: [{ root: '/w/one', title: 'One', features: ['empty-one', 'alpha'], featureStates: states }],
  })
  await withPanel(harness, {}, async ({ container, requests }) => {
    const section = authoritySection(container)
    const selectedRadio = section.querySelector<HTMLInputElement>('input[type="radio"][value="selected"]')
    assert.equal(selectedRadio?.checked, true)

    const details = section.querySelector<HTMLDetailsElement>('[data-authority-feature-empty]')
    assert.ok(details, 'the empty pair is collapsed into the no-spec group')
    assert.equal(details.open, false)

    const emptyRow = section.querySelector<HTMLElement>('[data-authority-feature-row="empty-one"]')
    assert.ok(emptyRow, 'the empty pair is listed')
    assert.equal(details.contains(emptyRow), true)
    assert.equal(emptyRow.querySelector('input'), null, 'the empty pair has no checkbox (not even a disabled one)')
    assert.equal(
      section.querySelector('[data-authority-feature="empty-one"]'),
      null,
      'no checkbox is addressed by the empty feature name',
    )
    assert.equal(emptyRow.querySelector('[data-authority-feature-completed-mark]'), null)
    assert.equal(emptyRow.querySelector<HTMLElement>('[data-authority-feature-stage]')?.textContent, 'empty')

    const kept = emptyRow.querySelector<HTMLElement>('[data-authority-feature-in-scope]')
    assert.ok(kept, 'the row discloses that the pair is already in the selected scope')
    assert.equal(kept.textContent, 'Already in the selected scope (kept)')
    assert.equal(kept.tagName, 'SPAN')

    // Clicking the empty row cannot silently drop the existing scope entry.
    await click(emptyRow)
    assert.ok(emptyRow.querySelector('[data-authority-feature-in-scope]'), 'the scope entry is not cleared by a click')

    const alpha = section.querySelector<HTMLInputElement>('[data-authority-feature="alpha"]')
    assert.ok(alpha, 'the unfinished pair is listed')
    assert.equal(alpha.disabled, false, 'the unfinished pair stays selectable')
    await click(alpha)
    assert.equal(alpha.checked, true)

    const grantButton = section.querySelector<HTMLButtonElement>('[data-authority-grant]')
    assert.ok(grantButton)
    await click(grantButton)
    assert.deepEqual(requests.find(request => request.action === 'grant')?.scope, {
      kind: 'selected',
      items: [
        { workspace: '/w/one', feature: 'empty-one' },
        { workspace: '/w/one', feature: 'alpha' },
      ],
    })

    // Reloading the granted record keeps showing the empty pair as kept.
    const emptyAfterGrant = section.querySelector<HTMLElement>('[data-authority-feature-row="empty-one"]')
    assert.ok(emptyAfterGrant)
    assert.equal(emptyAfterGrant.querySelector('input'), null)
    assert.ok(emptyAfterGrant.querySelector('[data-authority-feature-in-scope]'))
  })
})

test('running and waiting pairs already in the authority scope show a kept-in-scope badge and stay in the next grant', async () => {
  const states: PortfolioAuthorityFeatureOption[] = [
    {
      name: 'running-one',
      hasSpec: true,
      stage: 'running',
      flags: [],
      counts: { total: 1, done: 0, blocked: 0, ready: 0 },
    },
    {
      name: 'waiting-one',
      hasSpec: true,
      stage: 'waiting',
      flags: [],
      counts: { total: 1, done: 1, blocked: 0, ready: 0 },
    },
    {
      name: 'alpha',
      hasSpec: true,
      stage: 'ready',
      flags: [],
      counts: { total: 1, done: 0, blocked: 0, ready: 1 },
    },
  ]
  const initial: AuthorityRecord = {
    id: 'authority-in-progress',
    scope: {
      kind: 'selected',
      items: [
        { workspace: '/w/one', feature: 'running-one' },
        { workspace: '/w/one', feature: 'waiting-one' },
      ],
    },
    grantedBy: 'human',
    grantedAt: '2026-12-17T20:00:00.000Z',
    updatedAt: '2026-12-17T20:00:00.000Z',
    status: 'active',
  }
  const harness = createAuthorityHarness({
    initial,
    workspaces: [{
      root: '/w/one',
      title: 'One',
      features: ['running-one', 'waiting-one', 'alpha'],
      featureStates: states,
    }],
  })
  await withPanel(harness, {}, async ({ container, requests }) => {
    const section = authoritySection(container)
    const selectedRadio = section.querySelector<HTMLInputElement>('input[type="radio"][value="selected"]')
    assert.equal(selectedRadio?.checked, true)

    const details = section.querySelector<HTMLDetailsElement>('[data-authority-feature-in-progress]')
    assert.ok(details, 'the running/waiting pairs are collapsed into the in-progress group')
    assert.equal(details.open, false)

    for (const [feature, stage] of [['running-one', 'running'], ['waiting-one', 'waiting']] as const) {
      const row = section.querySelector<HTMLElement>(`[data-authority-feature-row="${feature}"]`)
      assert.ok(row, `${feature} is listed`)
      assert.equal(details.contains(row), true)
      assert.equal(row.querySelector('input'), null, `${feature} has no checkbox (not even a disabled one)`)
      assert.equal(
        section.querySelector(`[data-authority-feature="${feature}"]`),
        null,
        `no checkbox is addressed by the ${feature} name`,
      )
      assert.equal(
        row.querySelector<HTMLElement>('[data-authority-feature-stage]')?.textContent,
        stage,
      )
      assert.equal(row.querySelector('[data-authority-feature-completed-mark]'), null)

      const kept = row.querySelector<HTMLElement>('[data-authority-feature-in-scope]')
      assert.ok(kept, `${feature} discloses that the pair is already in the selected scope`)
      assert.equal(kept.textContent, 'Already in the selected scope (kept)')
      assert.equal(kept.tagName, 'SPAN')

      // Clicking the row cannot silently drop the existing scope entry.
      await click(row)
      assert.ok(
        row.querySelector('[data-authority-feature-in-scope]'),
        `${feature} scope entry is not cleared by a click`,
      )
    }

    const alpha = section.querySelector<HTMLInputElement>('[data-authority-feature="alpha"]')
    assert.ok(alpha, 'the ready pair is listed')
    assert.equal(alpha.disabled, false, 'the ready pair stays selectable')
    await click(alpha)
    assert.equal(alpha.checked, true)

    const grantButton = section.querySelector<HTMLButtonElement>('[data-authority-grant]')
    assert.ok(grantButton)
    await click(grantButton)
    assert.deepEqual(requests.find(request => request.action === 'grant')?.scope, {
      kind: 'selected',
      items: [
        { workspace: '/w/one', feature: 'running-one' },
        { workspace: '/w/one', feature: 'waiting-one' },
        { workspace: '/w/one', feature: 'alpha' },
      ],
    })

    // Reloading the granted record keeps showing both in-progress pairs as kept.
    for (const feature of ['running-one', 'waiting-one'] as const) {
      const after = section.querySelector<HTMLElement>(`[data-authority-feature-row="${feature}"]`)
      assert.ok(after)
      assert.equal(after.querySelector('input'), null)
      assert.ok(after.querySelector('[data-authority-feature-in-scope]'))
    }
  })
})

test('the panel grants an all-features scope without requiring a selected pair', async () => {
  const harness = createAuthorityHarness()
  await withPanel(harness, {}, async ({ container, requests }) => {
    const section = authoritySection(container)
    const grantButton = section.querySelector<HTMLButtonElement>('[data-authority-grant]')
    assert.ok(grantButton)
    await click(grantButton)
    const grantRequest = requests.find(request => request.action === 'grant')
    assert.deepEqual(grantRequest?.scope, { kind: 'all' })
    assert.match(section.querySelector<HTMLElement>('[data-authority-status]')?.textContent ?? '', /all features/u)
  })
})

test('the run-authority panel text follows the Client zh and en dictionaries', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  const en = translator(mod.messages.en)
  await withPanel(createAuthorityHarness(), { t: zh }, async ({ container }) => {
    const section = authoritySection(container)
    assert.match(section.textContent ?? '', /总控 run 权限/u)
    assert.match(section.textContent ?? '', /授予 run 权限/u)
    assert.match(section.textContent ?? '', /撤销 run 权限/u)
    assert.match(section.textContent ?? '', /spec 仍把最终命令名/u)
  })
  await withPanel(createAuthorityHarness(), { t: en }, async ({ container }) => {
    const section = authoritySection(container)
    assert.match(section.textContent ?? '', /Portfolio Controller run authority/u)
    assert.match(section.textContent ?? '', /Grant run authority/u)
    assert.match(section.textContent ?? '', /Revoke run authority/u)
    assert.match(section.textContent ?? '', /still leaves the final command name/u)
  })
})

test('the controller session reads status and options through the read route, not the command', async () => {
  const harness = createAuthorityHarness()
  await withPanel(harness, { role: 'controller' }, async ({ container, requests, reads }) => {
    const section = authoritySection(container)
    assert.match(section.textContent ?? '', /No run authority is recorded/u)
    assert.deepEqual(reads, [{ action: 'authority', sessionId: 'session-1' }])
    assert.equal(requests.length, 0, 'the panel wrote no status or options command into the timeline')
    assert.equal(container.querySelector('[data-authority-summary]'), null, 'the controller never sees the Domain Lead summary')
  })
})

/** The two Workspace overview rows the Domain Lead tests bind Session 1 to /w/one. */
function domainLeadOverviewWorkspaces(): unknown[] {
  return [
    {
      root: '/w/one',
      title: 'One',
      initEligible: false,
      origin: 'imported',
      planningSessionId: 'session-1',
      registered: true,
    },
    {
      root: '/w/two',
      title: 'Two',
      initEligible: false,
      origin: 'imported',
      planningSessionId: 'another-lead',
      registered: true,
    },
  ]
}

function activeSelectedRecord(items: Array<{ workspace: string; feature: string }>): AuthorityRecord {
  return {
    id: 'authority-lead',
    scope: { kind: 'selected', items },
    grantedBy: 'human',
    grantedAt: '2026-12-20T03:00:00.000Z',
    updatedAt: '2026-12-20T03:00:00.000Z',
    status: 'active',
  }
}

test('the Domain Lead sees a read-only run-authority summary for only its own Workspace features', async () => {
  const harness = createAuthorityHarness({
    initial: activeSelectedRecord([
      { workspace: '/w/one', feature: 'alpha' },
      { workspace: '/w/two', feature: 'gamma' },
    ]),
  })
  await withPanel(harness, {
    role: 'domain-lead',
    domainWorkspaceRoot: '/w/one',
    overviewWorkspaces: domainLeadOverviewWorkspaces(),
  }, async ({ container, requests, reads }) => {
    const summary = container.querySelector<HTMLElement>('[data-authority-summary]')
    assert.ok(summary, 'the Domain Lead sees the read-only run-authority summary')
    assert.equal(summary.getAttribute('data-authority-summary-state'), 'in-scope')
    assert.equal(summary.getAttribute('data-authority-summary-workspace'), '/w/one')
    const line = summary.querySelector<HTMLElement>('[data-authority-summary-line]')
    assert.ok(line)
    assert.match(line.textContent ?? '', /scope selected/u)
    assert.match(line.textContent ?? '', /alpha/u)
    const featureList = line.querySelector<HTMLElement>('[data-authority-domain-lead-scope-list]')
    assert.ok(featureList, 'the Domain Lead scope renders as a list')
    assert.equal(featureList.tagName, 'UL')
    assert.deepEqual(
      Array.from(featureList.querySelectorAll<HTMLElement>('[data-authority-domain-lead-scope-item]'))
        .map(item => item.textContent),
      ['alpha'],
      'the authorised feature reads as its own list item',
    )
    assert.match(line.textContent ?? '', /human/u)
    assert.match(line.textContent ?? '', /2026-12-20T03:00:00\.000Z/u)
    assert.equal(line.textContent?.includes('beta'), false, 'an ungranted feature of this Workspace is not listed as authorised')
    assert.equal(summary.textContent?.includes('gamma'), false, 'another Workspace feature is never shown')
    assert.equal(summary.textContent?.includes('/w/two'), false, 'another Workspace is never named')
    assert.equal(summary.querySelectorAll('input, button, [role="button"]').length, 0, 'the summary has no control')
    assert.equal(container.querySelector('[data-authority]'), null, 'the controller authority block is not shown')
    assert.equal(container.querySelector('[data-authority-grant]'), null, 'no grant control')
    assert.equal(container.querySelector('[data-authority-revoke]'), null, 'no revoke control')
    assert.deepEqual(reads, [{ action: 'authority', sessionId: 'session-1' }], 'the summary comes from the read route only')
    assert.equal(requests.length, 0, 'the Domain Lead summary writes no authority command')
  })
})

test('the Domain Lead summary names every own Workspace feature for an all-features scope', async () => {
  const harness = createAuthorityHarness({
    initial: {
      ...activeSelectedRecord([]),
      scope: { kind: 'all' },
    },
  })
  await withPanel(harness, {
    role: 'domain-lead',
    domainWorkspaceRoot: '/w/one',
    overviewWorkspaces: domainLeadOverviewWorkspaces(),
  }, async ({ container }) => {
    const summary = container.querySelector<HTMLElement>('[data-authority-summary]')
    assert.ok(summary)
    assert.equal(summary.getAttribute('data-authority-summary-state'), 'in-scope')
    const line = summary.querySelector<HTMLElement>('[data-authority-summary-line]')
    assert.ok(line)
    assert.match(line.textContent ?? '', /scope all/u)
    assert.match(line.textContent ?? '', /alpha/u)
    assert.match(line.textContent ?? '', /beta/u)
    assert.deepEqual(
      Array.from(line.querySelectorAll<HTMLElement>('[data-authority-domain-lead-scope-item]'))
        .map(item => item.textContent),
      ['alpha', 'beta'],
      'every own Workspace feature gets its own list item',
    )
    assert.equal(summary.textContent?.includes('gamma'), false, 'another Workspace feature is never shown')
  })
})

test('the Domain Lead summary says in zh when no feature of its Workspace is in the run-authority scope', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  await withPanel(createAuthorityHarness(), {
    role: 'domain-lead',
    domainWorkspaceRoot: '/w/one',
    overviewWorkspaces: domainLeadOverviewWorkspaces(),
    t: zh,
  }, async ({ container, requests, reads }) => {
    const summary = container.querySelector<HTMLElement>('[data-authority-summary]')
    assert.ok(summary, 'the Domain Lead sees the read-only run-authority summary')
    assert.equal(summary.getAttribute('data-authority-summary-state'), 'none')
    assert.equal(
      summary.querySelector<HTMLElement>('[data-authority-summary-line]')?.textContent,
      '本 Workspace 当前没有 feature 在 run 权限范围内。',
    )
    assert.equal(summary.querySelectorAll('input, button, [role="button"]').length, 0, 'the summary has no control')
    assert.deepEqual(reads, [{ action: 'authority', sessionId: 'session-1' }])
    assert.equal(requests.length, 0, 'the Domain Lead summary writes no authority command')
  })
})

test('the Domain Lead summary is out of scope for a revoked or other-Workspace-only authority', async () => {
  const revoked = createAuthorityHarness({
    initial: {
      ...activeSelectedRecord([{ workspace: '/w/one', feature: 'alpha' }]),
      status: 'revoked',
      revokedAt: '2026-12-20T04:00:00.000Z',
      revokedBy: 'human',
    },
  })
  await withPanel(revoked, {
    role: 'domain-lead',
    domainWorkspaceRoot: '/w/one',
    overviewWorkspaces: domainLeadOverviewWorkspaces(),
  }, async ({ container }) => {
    const summary = container.querySelector<HTMLElement>('[data-authority-summary]')
    assert.ok(summary)
    assert.equal(summary.getAttribute('data-authority-summary-state'), 'none', 'a revoked authority covers no feature')
    assert.match(
      summary.querySelector<HTMLElement>('[data-authority-summary-line]')?.textContent ?? '',
      /No feature of this Workspace is currently in the run-authority scope/u,
    )
  })

  const otherWorkspaceOnly = createAuthorityHarness({
    initial: activeSelectedRecord([{ workspace: '/w/two', feature: 'gamma' }]),
  })
  await withPanel(otherWorkspaceOnly, {
    role: 'domain-lead',
    domainWorkspaceRoot: '/w/one',
    overviewWorkspaces: domainLeadOverviewWorkspaces(),
  }, async ({ container }) => {
    const summary = container.querySelector<HTMLElement>('[data-authority-summary]')
    assert.ok(summary)
    assert.equal(summary.getAttribute('data-authority-summary-state'), 'none')
    assert.equal(summary.textContent?.includes('gamma'), false, 'another Workspace feature is never shown')
    assert.equal(summary.textContent?.includes('alpha'), false, 'no own feature is authorised by that scope')
  })
})

test('an older Host without a Domain Lead summary renders no summary and no run-requirement block', async () => {
  await withPanel(createAuthorityHarness(), {
    role: 'domain-lead',
    domainWorkspaceRoot: '/w/one',
    overviewWorkspaces: domainLeadOverviewWorkspaces(),
    domainLeadSummary: 'omit',
  }, async ({ container }) => {
    assert.equal(container.querySelector('[data-authority-summary]'), null)
    assert.equal(container.querySelector('[data-run-requirement]'), null, 'the removed requirement block never returns')
    assert.ok(container.querySelector('[data-feature-archive-section]'), 'the independent archive section still renders')
    assert.equal(container.querySelector('[data-feature-archive-button]'), null, 'the harness has no archived projection')
  })
})

test('the Domain Lead session sees only its own role-scoped data and never the global authority block', async () => {
  const workspaces = [
    { root: '/w/one', title: 'One', features: ['alpha', 'beta'] },
    { root: '/w/two', title: 'Two', features: ['gamma'] },
  ]
  const harness = createAuthorityHarness({ workspaces })
  await withPanel(harness, {
    role: 'domain-lead',
    domainWorkspaceRoot: '/w/one',
    overviewWorkspaces: [
      {
        root: '/w/one',
        title: 'One',
        initEligible: false,
        origin: 'imported',
        planningSessionId: 'session-1',
        registered: true,
      },
      {
        root: '/w/two',
        title: 'Two',
        initEligible: false,
        origin: 'imported',
        planningSessionId: 'another-lead',
        registered: true,
      },
    ],
  }, async ({ container, requests, reads }) => {
    assert.equal(container.querySelector('[data-authority]'), null, 'no global authority block')
    assert.equal(container.querySelector('[data-authority-grant]'), null, 'no grant control')
    assert.equal(container.querySelector('[data-authority-revoke]'), null, 'no revoke control')
    assert.equal(container.querySelector('[data-authority-options]'), null, 'no global scope options')
    assert.equal(container.querySelector('[data-authority-status]'), null, 'no global authority status')
    assert.equal(container.querySelector('[data-run-requirement]'), null, 'the removed requirement block is gone')

    const archive = container.querySelector<HTMLElement>('[data-feature-archive-section]')
    assert.ok(archive, 'the Domain Lead keeps only its own role-scoped archive section')
    assert.equal(archive.getAttribute('data-feature-archive-workspace'), '/w/one')
    assert.equal(archive.textContent?.includes('gamma'), false, 'another Workspace is out of this scope')
    assert.equal(archive.textContent?.includes('/w/two'), false, 'another Workspace is out of this scope')

    assert.deepEqual(reads, [{ action: 'authority', sessionId: 'session-1' }], 'only the scoped read route is used')
    assert.equal(requests.length, 0, 'the Domain Lead panel wrote no authority command')
  })
})

test('the cannot-archive group is role-scoped and Go handle sends no authority command', async () => {
  const states: PortfolioAuthorityFeatureOption[] = [
    {
      name: 'alpha',
      hasSpec: true,
      stage: 'stalled',
      flags: [],
      counts: { total: 1, done: 0, blocked: 0, ready: 0 },
      schedulability: {
        feature: 'alpha',
        schedulable: false,
        reason: 'no-ready-ticket',
        nextStep: 'advance-tickets',
      },
    },
    {
      name: 'beta',
      hasSpec: true,
      stage: 'done',
      flags: [],
      counts: { total: 1, done: 1, blocked: 0, ready: 0 },
    },
  ]
  const harness = createAuthorityHarness({
    workspaces: [
      { root: '/w/one', title: 'One', features: ['alpha', 'beta'], featureStates: states, archived: [] },
      {
        root: '/w/two',
        title: 'Two',
        features: ['gamma'],
        featureStates: [{
          name: 'gamma',
          hasSpec: true,
          stage: 'ready',
          flags: [],
          counts: { total: 1, done: 0, blocked: 0, ready: 1 },
        }],
        archived: [],
      },
    ],
  })
  await withPanel(harness, {
    role: 'domain-lead',
    domainWorkspaceRoot: '/w/one',
    overviewWorkspaces: domainLeadOverviewWorkspaces(),
  }, async ({ container, requests, reads }) => {
    const pending = container.querySelector<HTMLElement>('[data-feature-archive-pending]')
    assert.ok(pending, 'the Domain Lead archive section renders the cannot-archive group')
    assert.deepEqual(
      Array.from(pending!.querySelectorAll<HTMLElement>('[data-feature-archive-pending-row]'))
        .map(row => row.getAttribute('data-feature-archive-pending-row')),
      ['alpha'],
      'only the bound Workspace\'s non-done active feature is listed',
    )
    assert.equal(pending!.textContent?.includes('gamma'), false)
    assert.equal(pending!.textContent?.includes('/w/two'), false)
    const action = pending!.querySelector<HTMLButtonElement>(
      '[data-feature-archive-pending-action="alpha"]',
    )
    assert.ok(action, 'alpha has a schedulability row and gets the Go handle button')
    const schedulabilityRow = container.querySelector<HTMLElement>('[data-schedulability-row="alpha"]')
    assert.ok(schedulabilityRow)
    const before = reads.length
    await click(action!)
    assert.equal(reads.length, before, 'Go handle performs no authority read')
    assert.equal(requests.length, 0, 'Go handle sends no authority command')
    assert.equal(
      container.querySelector('[data-schedulability-row="alpha"]'),
      schedulabilityRow,
      'the schedulability row is still the same rendered row',
    )
  })
})

test('an ordinary session neither displays nor reads authority', async () => {
  const harness = createAuthorityHarness()
  await withPanel(harness, { role: 'other' }, async ({ container, requests, reads }) => {
    assert.equal(container.querySelector('[data-authority]'), null, 'no authority block')
    assert.equal(container.querySelector('[data-run-requirement]'), null, 'no Domain Lead requirement block')
    assert.equal(reads.length, 0, 'the ordinary session never requests the authority read')
    assert.equal(requests.length, 0, 'the ordinary session never sends an authority command')
  })
})


function roleViewTicket(id: string, execution: string, stage: string) {
  const [feature, number] = id.split('/')
  return { id, feature, number, title: `Ticket ${number}`, execution, stage }
}

test('the controller workbench shows only the cross-Workspace scheduling set and its own title', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  const harness = createAuthorityHarness()
  await withPanel(harness, {
    role: 'controller',
    t: zh,
    overviewWorkspaces: domainLeadOverviewWorkspaces(),
    needYou: {
      workspace: '',
      tasks: [
        {
          id: 'demo/02',
          feature: 'demo',
          title: 'Blocked ticket',
          waitsFor: 'blocked',
          execution: 'blocked',
          workspace: '/w/two',
        },
      ],
    },
  }, async ({ container, reads, requests }) => {
    assert.equal(
      container.querySelector<HTMLElement>('[data-panel-title]')?.textContent,
      '总控工作台',
      'the controller has its own title',
    )
    assert.ok(container.querySelector('[data-authority]'), 'the full controller run-authority block')
    assert.ok(container.querySelector('[data-need-you-row]'), 'the cross-Workspace need-you list')
    assert.equal(
      container.querySelector<HTMLElement>('[data-need-you-workspace="/w/two"]')?.textContent,
      'Two',
      'a cross-Workspace need-you row names its own Workspace',
    )
    assert.equal(
      container.querySelectorAll('[data-workspace-root]').length,
      2,
      'the controller sees the cross-Workspace card list',
    )
    assert.ok(container.querySelector('[data-run-stop]'), 'the controller can stop the current run')
    assert.equal(container.querySelector('[data-controller-entry]'), null, 'no controller-session entry for the controller')
    assert.equal(container.querySelector('[data-run-requirement]'), null, 'no run-requirement block')
    assert.equal(container.querySelector('[data-feature-archive-section]'), null, 'no Domain Lead archive section')
    assert.equal(container.querySelector('[data-authority-summary]'), null, 'no Domain Lead summary')
    assert.equal(container.querySelector('[data-repositories-section]'), null, 'no repository worktrees')
    assert.equal(container.querySelector('[data-init-section]'), null, 'no initialization block')
    const createImport = container.querySelector<HTMLElement>('[data-workspace-create-import]')
    assert.ok(createImport, 'the controller now has the create/import Workspace section')
    assert.ok(
      createImport!.querySelector(`input[aria-label="${zh('workspace.pathLabel')}"]`),
      'the Workspace path input',
    )
    assert.ok(
      createImport!.querySelector(`input[aria-label="${zh('workspace.titleAria')}"]`),
      'the Workspace title input',
    )
    assert.deepEqual(
      Array.from(createImport!.querySelectorAll('button')).map(button => button.textContent?.trim()),
      [zh('workspace.detect')],
      'the controller Workspace area is a single entry: one detect action, no separate create / import buttons',
    )
    assert.equal(createImport!.querySelector('[data-workspace-binding-choice]'), null,
      'no reuse / new choice is shown before a v2 detection answers')
    assert.equal(container.querySelector('[data-workspace-root] button'), null, 'controller Workspace cards are read-only')
    assert.deepEqual(reads, [{ action: 'authority', sessionId: 'session-1' }])
    assert.equal(requests.length, 0, 'the controller read writes no authority command')
  })
})

test('the Domain Lead workbench is trimmed to its own local set and only its own Workspace cards', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  const harness = createAuthorityHarness()
  const overviewInit = {
    found: true,
    workspace: {
      root: '/w/one',
      title: 'One',
      initEligible: false,
      origin: 'imported',
      planningSessionId: 'session-1',
      registered: true,
    },
    init: {
      promptShown: true,
      eligible: false,
      autoPrompt: false,
      pendingRecord: false,
      source: 'none',
    },
  }
  await withPanel(harness, {
    role: 'domain-lead',
    t: zh,
    domainWorkspaceRoot: '/w/one',
    overviewWorkspaces: domainLeadOverviewWorkspaces(),
    overviewInit,
    needYou: { workspace: '/w/one', tasks: [] },
  }, async ({ container, reads, requests }) => {
    assert.equal(
      container.querySelector<HTMLElement>('[data-panel-title]')?.textContent,
      '领域主责工作台 · One',
      'the Domain Lead title names its own Workspace',
    )
    assert.ok(container.querySelector('[data-controller-entry]'), 'the controller-session entry')
    assert.equal(container.querySelector('[data-run-stop]'), null, 'the Domain Lead no longer renders stop current run')
    assert.equal(
      container.querySelector(`input[aria-label="${zh('workspace.pathLabel')}"]`),
      null,
      'create/import moved to the controller workbench',
    )
    assert.equal(container.querySelector(`input[aria-label="${zh('workspace.titleAria')}"]`), null)
    assert.equal(container.querySelector('[data-workspace-create-import]'), null, 'no create/import section')
    assert.ok(container.querySelector('[data-init-section]'), 'the initialization block')
    assert.ok(container.querySelector('[data-repositories-section]'), 'the repository worktrees block')
    assert.equal(container.querySelector('[data-run-requirement]'), null, 'the run-requirement block is gone')
    assert.ok(container.querySelector('[data-feature-archive-section]'), 'the independent requirement-archive section')
    assert.ok(container.querySelector('[data-authority-summary]'), 'the read-only run-authority summary')
    assert.equal(container.querySelector('[data-authority]'), null, 'no full controller authority block')
    const cards = Array.from(container.querySelectorAll<HTMLElement>('[data-workspace-root]'))
    assert.deepEqual(
      cards.map(card => card.getAttribute('data-workspace-root')),
      ['/w/one'],
      'only the Domain Lead own Workspace card is listed',
    )
    assert.equal(container.textContent?.includes('/w/two') ?? false, false, 'another Workspace never reaches this view')
    assert.equal(container.textContent?.includes('gamma') ?? false, false, 'another Workspace feature never reaches this view')
    assert.ok(container.querySelector('[data-workspace-root] button'), 'the own Workspace card keeps its controls')
    assert.deepEqual(reads, [{ action: 'authority', sessionId: 'session-1' }])
    assert.equal(requests.length, 0, 'the Domain Lead read writes no authority command')
  })
})

test('the orchestrator workbench is a read-only view of its own run with its own title', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  const harness = createAuthorityHarness()
  const view = {
    kind: 'orchestrator',
    feature: 'demo',
    runStatus: 'running',
    progress: { done: 1, total: 2 },
    tickets: [
      roleViewTicket('demo/01', 'pending', 'idle'),
      roleViewTicket('demo/02', 'running', 'working'),
      roleViewTicket('demo/04', 'done', 'ended'),
      roleViewTicket('demo/05', 'dropped', 'ended'),
    ],
  }
  await withPanel(harness, { role: 'orchestrator', t: zh, view }, async ({ container, reads, requests }) => {
    assert.equal(
      container.querySelector<HTMLElement>('[data-panel-title]')?.textContent,
      'Run · demo',
      'the orchestrator title names its feature',
    )
    const section = container.querySelector<HTMLElement>('[data-role-view="orchestrator"]')
    assert.ok(section, 'the read-only orchestrator view')
    assert.equal(section.getAttribute('data-role-view-feature'), 'demo')
    assert.equal(section.getAttribute('data-role-view-run-status'), 'running')
    assert.match(section.textContent ?? '', /demo\/01/u)
    assert.match(section.textContent ?? '', /demo\/02/u)
    assert.match(section.textContent ?? '', /demo\/04/u)
    assert.match(section.textContent ?? '', /demo\/05/u)
    assert.match(section.textContent ?? '', /已取消/u,
      'a dropped ticket reads as a human cancellation, not as raw English state')
    assert.match(section.textContent ?? '', /Ticket progress: 1\/2|票进度：1\/2/u)
    assert.equal(container.querySelectorAll('[data-role-view-ticket]').length, 4)
    const orderedTickets = Array.from(container.querySelectorAll<HTMLElement>('[data-role-view-ticket]'))
      .map(node => node.getAttribute('data-role-view-ticket'))
    assert.deepEqual(
      orderedTickets,
      ['demo/02', 'demo/01', 'demo/05', 'demo/04'],
      'Run detail ticket progress puts non-terminal tickets first (number descending), then done/dropped (number descending)',
    )
    assert.ok(
      orderedTickets.indexOf('demo/01') < orderedTickets.indexOf('demo/04'),
      'a lower-numbered pending ticket still sorts above a done ticket',
    )
    assert.equal(
      container.querySelectorAll('button, input, select, textarea').length,
      0,
      'the orchestrator view has no management control',
    )
    for (const selector of [
      '[data-authority]',
      '[data-authority-summary]',
      '[data-run-requirement]',
      '[data-feature-archive-section]',
      '[data-workspace-create-import]',
      '[data-controller-entry]',
      '[data-run-stop]',
      '[data-repositories-section]',
      '[data-init-section]',
      '[data-workspace-root]',
      '[data-need-you]',
    ]) {
      assert.equal(container.querySelector(selector), null, `the orchestrator never renders ${selector}`)
    }
    assert.deepEqual(reads, [], 'the orchestrator never reads authority')
    assert.equal(requests.length, 0, 'the orchestrator view writes no command')
  })
})

test('the Worker workbench is a read-only view of its own ticket with its own title', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  const harness = createAuthorityHarness()
  const view = { kind: 'worker', ticket: roleViewTicket('demo/03', 'running', 'working') }
  await withPanel(harness, { role: 'worker', t: zh, view }, async ({ container, reads, requests }) => {
    assert.equal(
      container.querySelector<HTMLElement>('[data-panel-title]')?.textContent,
      '票 · demo/03',
      'the Worker title names its own feature/number',
    )
    const section = container.querySelector<HTMLElement>('[data-role-view="worker"]')
    assert.ok(section, 'the read-only Worker view')
    assert.equal(section.getAttribute('data-role-view-ticket'), 'demo/03')
    assert.equal(section.getAttribute('data-role-view-ticket-execution'), 'running')
    assert.match(section.textContent ?? '', /demo\/03/u)
    assert.match(section.textContent ?? '', /running/u)
    assert.equal(container.querySelectorAll('[data-role-view-ticket]').length, 1, 'only the Worker own ticket')
    assert.equal(
      container.querySelectorAll('button, input, select, textarea').length,
      0,
      'the Worker view has no management control',
    )
    for (const selector of [
      '[data-authority]',
      '[data-authority-summary]',
      '[data-run-requirement]',
      '[data-feature-archive-section]',
      '[data-workspace-create-import]',
      '[data-controller-entry]',
      '[data-run-stop]',
      '[data-repositories-section]',
      '[data-init-section]',
      '[data-workspace-root]',
      '[data-need-you]',
    ]) {
      assert.equal(container.querySelector(selector), null, `a Worker never renders ${selector}`)
    }
    assert.deepEqual(reads, [], 'a Worker never reads authority')
    assert.equal(requests.length, 0, 'the Worker view writes no command')
  })
})

test('the other Session workbench is one hint plus Open Portfolio Controller and nothing else', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  const harness = createAuthorityHarness()
  await withPanel(harness, { role: 'other', t: zh }, async ({ container, reads, requests }) => {
    assert.equal(container.querySelector<HTMLElement>('[data-panel-title]')?.textContent, 'Superagent 工作台')
    assert.ok(container.querySelector('[data-other-view]'), 'the one-hint other view')
    assert.match(container.querySelector<HTMLElement>('[data-other-hint]')?.textContent ?? '', /总控会话/u)
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="打开总控会话"]')
    assert.ok(button, 'Open Portfolio Controller is the only action')
    assert.equal(container.querySelectorAll('button').length, 1)
    assert.equal(container.querySelectorAll('input, select, textarea').length, 0)
    for (const selector of [
      '[data-authority]',
      '[data-authority-summary]',
      '[data-run-requirement]',
      '[data-feature-archive-section]',
      '[data-workspace-create-import]',
      '[data-controller-entry]',
      '[data-run-stop]',
      '[data-repositories-section]',
      '[data-init-section]',
      '[data-workspace-root]',
      '[data-need-you]',
      '[data-role-view]',
    ]) {
      assert.equal(container.querySelector(selector), null, `an ordinary Session never renders ${selector}`)
    }
    assert.deepEqual(reads, [], 'an ordinary Session never reads authority')
    assert.equal(requests.length, 0, 'an ordinary Session writes no authority command')
  })
})

test('the Domain Lead opens an existing controller Session through the read route with no controller-session command', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  const harness = createAuthorityHarness()
  await withPanel(harness, {
    role: 'domain-lead',
    t: zh,
    domainWorkspaceRoot: '/w/one',
    overviewWorkspaces: domainLeadOverviewWorkspaces(),
    controllerSession: 'exists',
  }, async ({ container, reads, opened, workspaceActions }) => {
    const button = container.querySelector<HTMLButtonElement>('[data-controller-entry] button')
    assert.ok(button, 'the Domain Lead has the controller entry button')
    const before = workspaceActions.length
    await click(button)
    assert.deepEqual(opened, ['controller-session-1'], 'the read-route sessionId is opened')
    assert.deepEqual(
      reads.filter(read => read.action === 'controller-session'),
      [{ action: 'controller-session', sessionId: 'session-1' }],
      'the existing controller id comes from the read-only route',
    )
    assert.equal(workspaceActions.length, before, 'opening an existing controller executes no command')
    assert.equal(
      workspaceActions.includes('controller-session'),
      false,
      'no superagent-workspace controller-session command is executed',
    )
  })
})

test('the Domain Lead still falls back to the controller-session command when the read route reports no controller', async () => {
  const mod = loadClient()
  const zh = translator(mod.messages.zh)
  const harness = createAuthorityHarness()
  await withPanel(harness, {
    role: 'domain-lead',
    t: zh,
    domainWorkspaceRoot: '/w/one',
    overviewWorkspaces: domainLeadOverviewWorkspaces(),
    controllerSession: 'missing',
  }, async ({ container, reads, opened, workspaceActions }) => {
    const button = container.querySelector<HTMLButtonElement>('[data-controller-entry] button')
    assert.ok(button, 'the Domain Lead has the controller entry button')
    const before = workspaceActions.length
    await click(button)
    assert.deepEqual(opened, ['controller-session-1'])
    assert.deepEqual(
      reads.filter(read => read.action === 'controller-session'),
      [{ action: 'controller-session', sessionId: 'session-1' }],
      'the read route is tried first even when it finds no controller',
    )
    assert.deepEqual(
      workspaceActions.slice(before),
      ['controller-session'],
      'only the missing-controller branch falls back to the ensure command',
    )
  })
})


test('the post-grant dispatch copy exists in both languages for every reason', () => {
  const enMessages = en as Record<string, string>
  const zhMessages = zh as Record<string, string>
  for (const key of [
    'authority.dispatch.title',
    'authority.dispatch.empty',
    'authority.dispatch.ready',
    'authority.dispatch.noReady',
    'authority.dispatch.unknown',
  ]) {
    assert.ok(enMessages[key], `en has ${key}`)
    assert.ok(zhMessages[key], `zh has ${key}`)
  }
  for (const reason of WORKSPACE_PANEL_AUTHORITY_DISPATCH_REASONS) {
    // A ready pair renders the full `authority.dispatch.ready` sentence, not
    // a bare reason fragment, so it has no `reason.ready` key of its own.
    if (reason === 'ready') continue
    const key = `authority.dispatch.reason.${reason}`
    assert.ok(enMessages[key], `en has ${key}`)
    assert.ok(zhMessages[key], `zh has ${key}`)
  }
  assert.match(enMessages['authority.dispatch.ready'], /automatic scheduling will dispatch/u)
  assert.match(enMessages['authority.dispatch.ready'], /not necessarily immediately/u)
  assert.match(zhMessages['authority.dispatch.ready'], /自动调度派发/u)
  assert.match(zhMessages['authority.dispatch.ready'], /不承诺立即/u)
})

test('an archived featureState is never listed as an authority option, and its tickets stay off the ticket board', async () => {
  const states: PortfolioAuthorityFeatureOption[] = [
    {
      name: 'archived-one',
      hasSpec: true,
      stage: 'done',
      flags: ['archived'],
      counts: { total: 1, done: 1, blocked: 0, ready: 0 },
      tasks: [
        { id: 'archived-one/01', number: '01', title: 'Archived ticket', execution: 'running', stage: 'working' },
      ],
    },
    {
      name: 'alpha',
      hasSpec: true,
      stage: 'ready',
      flags: [],
      counts: { total: 1, done: 0, blocked: 0, ready: 1 },
    },
  ]
  const harness = createAuthorityHarness({
    workspaces: [{ root: '/w/one', title: 'One', features: ['archived-one', 'alpha'], featureStates: states }],
  })
  await withPanel(harness, {}, async ({ container }) => {
    const section = authoritySection(container)
    const selectedRadio = section.querySelector<HTMLInputElement>('input[type="radio"][value="selected"]')
    assert.ok(selectedRadio)
    await click(selectedRadio)

    assert.equal(section.querySelector('[data-authority-feature-row="archived-one"]'), null,
      'an archived feature never appears in the authority feature list')
    assert.equal(section.querySelector('[data-authority-feature="archived-one"]'), null)
    assert.ok(section.querySelector('[data-authority-feature-row="alpha"]'),
      'the active neighbour keeps its normal row')
    assert.equal(container.querySelector('[data-ticket-stage-row="archived-one/01"]'), null,
      'the ticket board skips an archived featureState')
    assert.equal(container.querySelector('[data-schedulability-row="archived-one"]'), null,
      'the schedulability list skips an archived featureState')
  })
})

test('the granted scope renders as a one-pair-per-line list using the workspace-dispatch short id', async () => {
  const root = '/Users/habo.hai/zdtc/code/ai-platform/feat-superagent-v2'
  const initial: AuthorityRecord = {
    id: 'authority-short-id',
    scope: {
      kind: 'selected',
      items: [
        { workspace: root, feature: 'agent-robustness' },
        { workspace: root, feature: 'environment-panel' },
      ],
    },
    grantedBy: 'human',
    grantedAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    status: 'active',
  }
  const harness = createAuthorityHarness({
    initial,
    workspaces: [{
      root,
      title: 'feat-superagent-v2',
      features: ['agent-robustness', 'environment-panel'],
    }],
  })
  await withPanel(harness, {}, async ({ container }) => {
    const status = authoritySection(container).querySelector<HTMLElement>('[data-authority-status]')
    assert.ok(status)
    const text = status.textContent ?? ''
    const list = status.querySelector<HTMLElement>('[data-authority-scope-list]')
    assert.ok(list, 'the granted scope renders as a list')
    assert.equal(list.tagName, 'UL')
    const items = Array.from(list.querySelectorAll<HTMLElement>('[data-authority-scope-item]'))
    assert.deepEqual(
      items.map(item => item.textContent),
      ['feat-superagent-v2.agent-robustness', 'feat-superagent-v2.environment-panel'],
      `each scope pair reads as the same short id /workspace-dispatch accepts: ${text}`,
    )
    assert.equal(items.every(item => item.tagName === 'LI'), true, 'one (workspace, feature) pair per list item')
    assert.equal(
      text.includes('feat-superagent-v2.agent-robustness · feat-superagent-v2.environment-panel'),
      false,
      'the scope is no longer a single ` · `-joined string',
    )
    assert.equal(text.includes(root), false, 'the granted scope no longer repeats the long absolute root')
  })
})

test('a missing Workspace title falls back to the root in the authority scope', async () => {
  const initial: AuthorityRecord = {
    id: 'authority-missing-title',
    scope: { kind: 'selected', items: [{ workspace: '/w/one', feature: 'alpha' }] },
    grantedBy: 'human',
    grantedAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    status: 'active',
  }
  const harness = createAuthorityHarness({
    initial,
    workspaces: [{ root: '/w/one', title: '', features: ['alpha'] }],
  })
  await withPanel(harness, {}, async ({ container }) => {
    const status = authoritySection(container).querySelector<HTMLElement>('[data-authority-status]')
    assert.ok(status)
    assert.ok(
      (status.textContent ?? '').includes('/w/one.alpha'),
      'without a title the pair falls back to the canonical root',
    )
    assert.equal(status.textContent?.includes('One.'), false)
  })
})

test('duplicate Workspace titles fall back to the root in the authority scope and dispatch feedback', async () => {
  const initial: AuthorityRecord = {
    id: 'authority-duplicate-title',
    scope: {
      kind: 'selected',
      items: [
        { workspace: '/w/one', feature: 'alpha' },
        { workspace: '/w/two', feature: 'beta' },
      ],
    },
    grantedBy: 'human',
    grantedAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    status: 'active',
  }
  const harness = createAuthorityHarness({
    initial,
    workspaces: [
      { root: '/w/one', title: 'Same', features: ['alpha'] },
      { root: '/w/two', title: 'Same', features: ['beta'] },
    ],
  })
  await withPanel(harness, {}, async ({ container }) => {
    const section = authoritySection(container)
    const status = section.querySelector<HTMLElement>('[data-authority-status]')
    assert.ok(status)
    const text = status.textContent ?? ''
    const items = Array.from(section.querySelectorAll<HTMLElement>('[data-authority-scope-item]'))
      .map(item => item.textContent)
    assert.deepEqual(items, ['/w/one.alpha', '/w/two.beta'],
      `two same-named Workspaces keep their roots, one list item per pair: ${text}`)
    assert.equal(text.includes('/w/one.alpha · /w/two.beta'), false, 'the roots are not joined into one line')
    assert.equal(text.includes('Same.alpha'), false, 'an ambiguous title is never shown as a short id')

    const grantButton = section.querySelector<HTMLButtonElement>('[data-authority-grant]')
    assert.ok(grantButton)
    await click(grantButton)
    const pairs = Array.from(section.querySelectorAll<HTMLElement>('[data-authority-dispatch-pair]'))
      .map(pair => pair.textContent)
    assert.deepEqual(pairs, ['/w/one.alpha', '/w/two.beta'])
  })
})

test('the schedulability heading shows only the Workspace title, never its root', async () => {
  const harness = createAuthorityHarness({
    workspaces: [{
      root: '/w/one',
      title: 'One',
      features: ['alpha'],
      featureStates: [{
        name: 'alpha',
        hasSpec: true,
        stage: 'ready',
        flags: [],
        counts: { total: 1, done: 0, blocked: 0, ready: 1 },
      }],
    }],
  })
  await withPanel(harness, {}, async ({ container }) => {
    const section = container.querySelector<HTMLElement>('[data-schedulability]')
    assert.ok(section, 'the controller schedulability section renders')
    const workspace = section.querySelector<HTMLElement>('[data-schedulability-workspace="/w/one"]')
    assert.ok(workspace)
    assert.equal(
      workspace.firstElementChild?.textContent?.trim(),
      'One',
      'the schedulability heading is the Workspace title only',
    )
    assert.equal(
      section.textContent?.includes('/w/one') ?? false,
      false,
      'the schedulability section never repeats the Workspace root',
    )
  })
})

test('the known feature directories legend shows only the Workspace title', async () => {
  const harness = createAuthorityHarness()
  await withPanel(harness, {}, async ({ container }) => {
    const section = authoritySection(container)
    const selectedRadio = section.querySelector<HTMLInputElement>('input[type="radio"][value="selected"]')
    assert.ok(selectedRadio)
    await click(selectedRadio)
    const legends = Array.from(section.querySelectorAll<HTMLElement>('fieldset[data-authority-workspace] > legend'))
      .map(legend => legend.textContent?.trim())
    assert.deepEqual(legends, ['One', 'Two'], 'each legend is the Workspace title only')
    assert.equal(
      legends.some(legend => legend?.includes('/w/') ?? false),
      false,
      'the legend never repeats the Workspace root',
    )
  })
})

test('the scope-list copy exists in both languages and the summaries carry no {scope} placeholder', () => {
  const enMessages = en as Record<string, string>
  const zhMessages = zh as Record<string, string>
  for (const key of ['authority.command.grantedList', 'authority.domainLead.featuresLabel']) {
    assert.ok(enMessages[key], `en has ${key}`)
    assert.ok(zhMessages[key], `zh has ${key}`)
  }
  for (const key of ['authority.summary.active', 'authority.summary.revoked']) {
    assert.equal(key in enMessages, true, `en has ${key}`)
    assert.equal(key in zhMessages, true, `zh has ${key}`)
    assert.equal(enMessages[key]?.includes('{scope}') ?? false, false, `en ${key} renders the scope as its own list`)
    assert.equal(zhMessages[key]?.includes('{scope}') ?? false, false, `zh ${key} renders the scope as its own list`)
  }
  for (const key of ['authority.domainLead.line']) {
    assert.equal(enMessages[key]?.includes('{features}') ?? false, false, `en ${key} renders the features as its own list`)
    assert.equal(zhMessages[key]?.includes('{features}') ?? false, false, `zh ${key} renders the features as its own list`)
  }
})


/** One Host-derived authorization need-you row, as the authorizing human sees it. */
function authorityNeedYouRow(feature: string, workspace: string) {
  return {
    id: `authorization:${feature}`,
    feature,
    title: `Feature ${feature} needs a run, but no authorization covers it.`,
    waitsFor: 'blocked',
    execution: 'blocked',
    owner: 'human',
    rowKind: 'derived',
    workspace,
  }
}

test('authorizing a need-you row unions the controller scope and reloads the same record', async () => {
  const harness = createAuthorityHarness({
    initial: activeSelectedRecord([
      { workspace: '/w/one', feature: 'alpha' },
      { workspace: '/w/two', feature: 'gamma' },
    ]),
    workspaces: [
      { root: '/w/one', title: 'One', features: ['alpha', 'beta', 'gamma'] },
      { root: '/w/two', title: 'Two', features: ['gamma'] },
    ],
  })
  await withPanel(harness, {
    role: 'controller',
    needYou: { workspace: '', tasks: [authorityNeedYouRow('gamma', '/w/one')] },
  }, async ({ container, requests, reads }) => {
    const scopeItems = () => Array.from(
      container.querySelectorAll<HTMLElement>('[data-authority-scope-item]'),
    ).map(item => item.textContent?.trim())
    assert.deepEqual(scopeItems(), ['One.alpha', 'Two.gamma'], 'the controller starts with both selected pairs')

    const readsBefore = reads.length
    const grant = container.querySelector<HTMLButtonElement>(
      '[data-need-you-authorization-grant="authorization:gamma"]',
    )
    assert.ok(grant)
    await click(grant!)

    const grantRequest = requests.find(request => request.action === 'grant')
    assert.ok(grantRequest, 'the row authorize reached the authority command')
    assert.equal(grantRequest.mode, 'union', 'the grant must union, not replace the recorded scope')
    assert.deepEqual(grantRequest.scope, {
      kind: 'selected',
      items: [{ workspace: '/w/one', feature: 'gamma' }],
    })
    assert.deepEqual(harness.record()?.scope, {
      kind: 'selected',
      items: [
        { workspace: '/w/one', feature: 'alpha' },
        { workspace: '/w/two', feature: 'gamma' },
        { workspace: '/w/one', feature: 'gamma' },
      ],
    }, 'both existing pairs stay, including the other Workspace, and the clicked pair is appended')
    assert.equal(reads.length, readsBefore + 1, 'the controller reloads the authority record once after the union')
    assert.deepEqual(scopeItems(), ['One.alpha', 'Two.gamma', 'One.gamma'], 'the controller view shows the unioned scope')
  })
})

test('the Domain Lead summary reads the same unioned scope after a need-you row authorize', async () => {
  const harness = createAuthorityHarness({
    initial: activeSelectedRecord([
      { workspace: '/w/one', feature: 'alpha' },
      { workspace: '/w/two', feature: 'gamma' },
    ]),
    workspaces: [
      { root: '/w/one', title: 'One', features: ['alpha', 'beta', 'gamma'] },
      { root: '/w/two', title: 'Two', features: ['gamma'] },
    ],
  })
  await withPanel(harness, {
    role: 'domain-lead',
    domainWorkspaceRoot: '/w/one',
    overviewWorkspaces: domainLeadOverviewWorkspaces(),
    needYou: { workspace: '/w/one', tasks: [authorityNeedYouRow('gamma', '/w/one')] },
  }, async ({ container, requests }) => {
    const summaryItems = () => Array.from(
      container.querySelectorAll<HTMLElement>('[data-authority-domain-lead-scope-item]'),
    ).map(item => item.textContent?.trim())
    assert.deepEqual(summaryItems(), ['alpha'], 'the Domain Lead starts with only its own authorised feature')

    const grant = container.querySelector<HTMLButtonElement>(
      '[data-need-you-authorization-grant="authorization:gamma"]',
    )
    assert.ok(grant)
    await click(grant!)

    const grantRequest = requests.find(request => request.action === 'grant')
    assert.ok(grantRequest)
    assert.equal(grantRequest.mode, 'union')
    assert.deepEqual(harness.record()?.scope, {
      kind: 'selected',
      items: [
        { workspace: '/w/one', feature: 'alpha' },
        { workspace: '/w/two', feature: 'gamma' },
        { workspace: '/w/one', feature: 'gamma' },
      ],
    }, 'the other Workspace pair is also kept in the one shared record')
    assert.deepEqual(summaryItems(), ['alpha', 'gamma'], 'the Domain Lead summary reloads the same unioned record')
    assert.equal(container.querySelector('[data-authority]'), null, 'the Domain Lead still renders no controller block')
  })
})

test('a need-you row authorize does not shrink an all-features controller scope to one pair', async () => {
  const harness = createAuthorityHarness({
    initial: { ...activeSelectedRecord([]), scope: { kind: 'all' } },
    workspaces: [{ root: '/w/one', title: 'One', features: ['alpha', 'beta', 'gamma'] }],
  })
  await withPanel(harness, {
    role: 'controller',
    needYou: { workspace: '', tasks: [authorityNeedYouRow('gamma', '/w/one')] },
  }, async ({ container, requests }) => {
    assert.ok(container.querySelector('[data-authority-scope-fallback]'), 'the controller starts with the all scope')
    const grant = container.querySelector<HTMLButtonElement>(
      '[data-need-you-authorization-grant="authorization:gamma"]',
    )
    assert.ok(grant)
    await click(grant!)
    const grantRequest = requests.find(request => request.action === 'grant')
    assert.ok(grantRequest)
    assert.equal(grantRequest.mode, 'union')
    assert.deepEqual(harness.record()?.scope, { kind: 'all' }, 'the all scope is never shrunk to the clicked pair')
    assert.ok(container.querySelector('[data-authority-scope-fallback]'), 'the controller still renders the all scope')
    assert.equal(container.querySelectorAll('[data-authority-scope-item]').length, 0)
  })
})

test('revoking a need-you row removes only its pair from the controller scope list', async () => {
  const harness = createAuthorityHarness({
    initial: activeSelectedRecord([
      { workspace: '/w/one', feature: 'alpha' },
      { workspace: '/w/one', feature: 'gamma' },
    ]),
    workspaces: [{ root: '/w/one', title: 'One', features: ['alpha', 'beta', 'gamma'] }],
  })
  await withPanel(harness, {
    role: 'controller',
    needYou: { workspace: '', tasks: [authorityNeedYouRow('gamma', '/w/one')] },
  }, async ({ container, requests }) => {
    const scopeItems = () => Array.from(
      container.querySelectorAll<HTMLElement>('[data-authority-scope-item]'),
    ).map(item => item.textContent?.trim())
    assert.deepEqual(scopeItems(), ['One.alpha', 'One.gamma'])

    const revoke = container.querySelector<HTMLButtonElement>(
      '[data-need-you-authorization-revoke="authorization:gamma"]',
    )
    assert.ok(revoke)
    await click(revoke!)

    assert.deepEqual(requests.find(request => request.action === 'revoke'), {
      action: 'revoke',
      scope: { kind: 'selected', items: [{ workspace: '/w/one', feature: 'gamma' }] },
    })
    assert.deepEqual(harness.record()?.scope, {
      kind: 'selected',
      items: [{ workspace: '/w/one', feature: 'alpha' }],
    }, 'alpha stays in the same active record; only gamma was removed')
    assert.equal(harness.record()?.status, 'active')
    assert.deepEqual(scopeItems(), ['One.alpha'], 'the controller reloads the narrowed scope')
    assert.equal(container.querySelector('[data-need-you-action-error]'), null)
    assert.match(container.querySelector('[data-need-you-action-notice]')?.textContent ?? '', /Removed gamma/u)
  })
})

const AUTHORITY_OP_AGENT = { id: 'authority-op-session' } as unknown as Agent

function authorityOpContext(): Context {
  const events = Array.from({ length: 12 }, (_, index) => ({
    type: 'command/run',
    seq: index + 1,
    data: {
      commandId: `cmd-union-${index + 1}`,
      name: 'superagent-authority',
      source: { kind: 'user' },
    },
  }))
  return {
    sessionQuery: {
      async readSession() {
        return { events }
      },
    },
  } as unknown as Context
}

/** Run Host-side authority operations against a throwaway DSH_HOME and Workspace. */
async function withAuthorityOperations(
  run: (
    operations: ReturnType<typeof createPortfolioRunAuthorityOperations>,
    root: string,
  ) => Promise<void>,
): Promise<void> {
  const previousHome = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), 'client-authority-home-'))
  const root = await realpath(await mkdtemp(join(tmpdir(), 'client-authority-workspace-')))
  process.env.DSH_HOME = home
  try {
    const operations = createPortfolioRunAuthorityOperations(authorityOpContext(), {
      workspace: {
        async list() {
          return {
            workspaces: [{
              root,
              title: 'Fixture',
              initEligible: false,
              origin: 'discovered',
              registered: true,
            }],
          }
        },
      },
      store: new PortfolioRunAuthorityStore(),
    })
    await run(operations, root)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
}

test('the Host union grant adds a pair to the active selected scope, is idempotent and keeps all', async () => {
  await withAuthorityOperations(async (operations, root) => {
    const first = await operations.grant({
      agent: AUTHORITY_OP_AGENT,
      commandId: 'cmd-union-1',
      scope: {
        kind: 'selected',
        items: [
          { workspace: root, feature: 'alpha' },
          { workspace: root, feature: 'beta' },
        ],
      },
    })
    assert.deepEqual(first.authority.scope, {
      kind: 'selected',
      items: [
        { workspace: root, feature: 'alpha' },
        { workspace: root, feature: 'beta' },
      ],
    })

    const union = await operations.grant({
      agent: AUTHORITY_OP_AGENT,
      commandId: 'cmd-union-2',
      mode: 'union',
      scope: { kind: 'selected', items: [{ workspace: root, feature: 'gamma' }] },
    })
    assert.deepEqual(union.authority.scope, {
      kind: 'selected',
      items: [
        { workspace: root, feature: 'alpha' },
        { workspace: root, feature: 'beta' },
        { workspace: root, feature: 'gamma' },
      ],
    }, 'the recorded alpha / beta pairs stay and gamma is appended')
    assert.equal(union.authority.status, 'active')
    assert.equal(union.authority.id, first.authority.id, 'union augments the recorded record instead of replacing it')
    assert.equal(union.authority.grantedAt, first.authority.grantedAt)

    const repeated = await operations.grant({
      agent: AUTHORITY_OP_AGENT,
      commandId: 'cmd-union-3',
      mode: 'union',
      scope: { kind: 'selected', items: [{ workspace: root, feature: 'gamma' }] },
    })
    assert.deepEqual(repeated.authority.scope, union.authority.scope, 'the same pair is never appended twice')
    assert.equal(repeated.authority.updatedAt, union.authority.updatedAt, 'an already covered pair is a true no-op')

    const widened = await operations.grant({
      agent: AUTHORITY_OP_AGENT,
      commandId: 'cmd-union-4',
      mode: 'union',
      scope: { kind: 'all' },
    })
    assert.deepEqual(widened.authority.scope, { kind: 'all' }, 'a union with an all request covers all features')

    const stillAll = await operations.grant({
      agent: AUTHORITY_OP_AGENT,
      commandId: 'cmd-union-5',
      mode: 'union',
      scope: { kind: 'selected', items: [{ workspace: root, feature: 'gamma' }] },
    })
    assert.deepEqual(stillAll.authority.scope, { kind: 'all' }, 'an all scope is never shrunk to one pair')
    assert.equal(stillAll.authority.updatedAt, widened.authority.updatedAt)

    const status = await operations.status()
    assert.deepEqual(status.authority?.scope, { kind: 'all' }, 'the read returns the same unioned scope')
  })
})

test('the Host scoped revoke removes only the named pair, ignores a missing pair and revokes on the last pair', async () => {
  await withAuthorityOperations(async (operations, root) => {
    const granted = await operations.grant({
      agent: AUTHORITY_OP_AGENT,
      commandId: 'cmd-union-1',
      scope: {
        kind: 'selected',
        items: [
          { workspace: root, feature: 'alpha' },
          { workspace: root, feature: 'beta' },
          { workspace: root, feature: 'gamma' },
        ],
      },
    })
    const removed = await operations.revoke({
      agent: AUTHORITY_OP_AGENT,
      commandId: 'cmd-union-2',
      scope: { kind: 'selected', items: [{ workspace: root, feature: 'gamma' }] },
    })
    assert.equal(removed.status, 'removed')
    assert.equal(removed.authority?.status, 'active')
    assert.deepEqual(removed.authority?.scope, {
      kind: 'selected',
      items: [
        { workspace: root, feature: 'alpha' },
        { workspace: root, feature: 'beta' },
      ],
    }, 'alpha and beta stay in the selected scope')
    assert.equal(removed.authority?.id, granted.authority.id, 'only the scope changed; the record stays the same grant')

    const missing = await operations.revoke({
      agent: AUTHORITY_OP_AGENT,
      commandId: 'cmd-union-3',
      scope: { kind: 'selected', items: [{ workspace: root, feature: 'gamma' }] },
    })
    assert.equal(missing.status, 'none')
    assert.deepEqual(missing.authority?.scope, {
      kind: 'selected',
      items: [
        { workspace: root, feature: 'alpha' },
        { workspace: root, feature: 'beta' },
      ],
    }, 'a pair that is not in the scope changes nothing')

    const last = await operations.revoke({
      agent: AUTHORITY_OP_AGENT,
      commandId: 'cmd-union-4',
      scope: {
        kind: 'selected',
        items: [
          { workspace: root, feature: 'alpha' },
          { workspace: root, feature: 'beta' },
        ],
      },
    })
    assert.equal(last.status, 'revoked')
    assert.equal(last.authority?.status, 'revoked')
    assert.equal(last.authority?.revokedBy, 'human')
    assert.notEqual(last.authority?.revokedAt, undefined)
  })
})

test('a scoped revoke on an all-features authority is a no-op that keeps all', async () => {
  await withAuthorityOperations(async (operations, root) => {
    const granted = await operations.grant({
      agent: AUTHORITY_OP_AGENT,
      commandId: 'cmd-union-1',
      scope: { kind: 'all' },
    })
    const result = await operations.revoke({
      agent: AUTHORITY_OP_AGENT,
      commandId: 'cmd-union-2',
      scope: { kind: 'selected', items: [{ workspace: root, feature: 'alpha' }] },
    })
    assert.equal(result.status, 'none')
    assert.equal(result.authority?.status, 'active')
    assert.deepEqual(result.authority?.scope, { kind: 'all' })
    assert.equal(result.authority?.updatedAt, granted.authority.updatedAt)
  })
})

test('the authority command grammar accepts a union grant and a scoped revoke but rejects their misuse', () => {
  assert.deepEqual(
    parsePortfolioAuthorityCommandInput('{"action":"grant","scope":{"kind":"all"},"mode":"union"}'),
    { action: 'grant', scope: { kind: 'all' }, mode: 'union' },
  )
  assert.deepEqual(
    parsePortfolioAuthorityCommandInput(JSON.stringify({
      action: 'revoke',
      scope: { kind: 'selected', items: [{ workspace: ' /ws/one ', feature: ' alpha ' }] },
      reason: '  human decision  ',
    })),
    {
      action: 'revoke',
      scope: { kind: 'selected', items: [{ workspace: '/ws/one', feature: 'alpha' }] },
      reason: 'human decision',
    },
  )
  assert.throws(
    () => parsePortfolioAuthorityCommandInput('{"action":"status","mode":"union"}'),
    /mode is only supported for grant/u,
  )
  assert.throws(
    () => parsePortfolioAuthorityCommandInput('{"action":"grant","scope":{"kind":"all"},"mode":"widen"}'),
    /mode must be/u,
  )
  assert.throws(
    () => parsePortfolioAuthorityCommandInput('{"action":"revoke","scope":{"kind":"all"}}'),
    /selected list/u,
  )
  assert.throws(
    () => parsePortfolioAuthorityCommandInput('{"action":"status","scope":{"kind":"all"}}'),
    /scope is only supported for grant or revoke/u,
  )
})


/** One archived feature as the Host's read-only archive list returns it. */
function archivedFeatureOption(feature: string) {
  return {
    feature,
    hasSpec: true,
    stage: 'done',
    flags: ['archived'],
    counts: { total: 1, done: 1, blocked: 0, ready: 0 },
  }
}

test('the effective scope list hides archived features from the read-only archived projection', async () => {
  const harness = createAuthorityHarness({
    initial: activeSelectedRecord([
      { workspace: '/w/one', feature: 'archived-one' },
      { workspace: '/w/one', feature: 'alpha' },
      { workspace: '/w/two', feature: 'archived-two' },
    ]),
    workspaces: [
      {
        root: '/w/one',
        title: 'One',
        features: ['alpha'],
        archived: [archivedFeatureOption('archived-one')],
      },
      {
        root: '/w/two',
        title: 'Two',
        features: [],
        archived: [archivedFeatureOption('archived-two')],
      },
    ],
  })
  await withPanel(harness, {}, async ({ container }) => {
    const status = authoritySection(container).querySelector<HTMLElement>('[data-authority-status]')
    assert.ok(status)
    const items = Array.from(status.querySelectorAll<HTMLElement>('[data-authority-scope-item]'))
      .map(item => item.textContent)
    assert.deepEqual(items, ['One.alpha'],
      'a stale selected scope is shown without its archived (workspace, feature) pairs')
    assert.equal(status.textContent?.includes('archived-one') ?? false, false)
    assert.equal(status.textContent?.includes('archived-two') ?? false, false)
  })
})

test('a selected scope whose pairs are all archived reads as the empty-scope fallback', async () => {
  const harness = createAuthorityHarness({
    initial: activeSelectedRecord([{ workspace: '/w/one', feature: 'archived-one' }]),
    workspaces: [{
      root: '/w/one',
      title: 'One',
      features: [],
      archived: [archivedFeatureOption('archived-one')],
    }],
  })
  await withPanel(harness, {}, async ({ container }) => {
    const section = authoritySection(container)
    assert.equal(section.querySelectorAll('[data-authority-scope-item]').length, 0,
      'no archived pair is rendered as an effective scope item')
    const fallback = section.querySelector<HTMLElement>('[data-authority-scope-fallback]')
    assert.ok(fallback, 'the fully filtered selected scope shows the empty-scope fallback')
    assert.match(fallback.textContent ?? '', /no pair selected/u)
  })
})
